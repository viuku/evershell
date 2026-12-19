//! 高性能组件的安装包：随应用附带的资源（`resources/host/EverShellHostSetup.exe` 和 `host-version.txt`，
//! 资源配置在 tauri.macos.conf.json），「获取安装包」（存进「下载」文件夹），经已连着的远程桌面安装、更新、卸载。
//!
//! **资源不存在**（开发时、安装包还没做出来时）：编译和测试照常；这几项功能报「此功能尚未提供。」，组件版本为空。
//!
//! **经远程桌面做**（[`run_host_job`]）：用标准模式远程桌面的虚拟盘和「运行」窗口（`drive.rs` 的
//! [`DriveHost`]；虚拟盘公布一次留到断开、用完清空，「运行」窗口确认出现了才输入，见 docs/handbook/pitfalls.md）。
//! 盘上放启动器 `host-setup.ps1`、安装包、任务和本次编号，在「运行」窗口里启动启动器（不提升）。启动器把安装包复制到临时目录、
//! 核对 SHA-256，请求提升（使用者在「用户账户控制」里单击一次「是」）后以 `/quiet` 运行安装包（卸载：`/uninstall /quiet`），
//! 之后不会再有要他点的窗口。进度一行一个 JSON 写回虚拟盘。装完从本机探测端口，等组件开始应答；更新还核对程序文件确实换了；
//! 卸载等端口不再应答。超时、取消时在盘上放取消标记：还没确认的，之后才单击「是」也什么都不执行。

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::mpsc;

use super::drive::{CANCEL_FILE, DriveHost, RUN_FILE};
use super::{JobCancel, PROBE_WAIT, main_only};
use crate::rdp::{DriveUpdate, RdpManager};
use crate::stream::manager::StreamManager;

/// 安装包的文件名（资源和虚拟盘上都是它）
pub const SETUP_FILE: &str = "EverShellHostSetup.exe";
/// 安装包版本（一行）
pub const VERSION_FILE: &str = "host-version.txt";
/// 资源里放安装包的目录（相对资源目录）
pub const RESOURCE_DIR: &str = "host";
/// 虚拟盘上的启动器和任务
pub const LAUNCHER_FILE: &str = "host-setup.ps1";
pub const JOB_FILE: &str = "host-job.txt";
/// 在「运行」窗口里输入的命令（不超过 259 个字符）。前面的 conhost：Windows 11 默认用「终端」开命令行窗口，它不认最小化，
/// 会在画面中间开一个大黑窗口；指定用老的控制台窗口才能最小化。窗口最小化：不打扰操作，又看得见；
/// 藏起来的命令行容易被安全软件当成可疑程序
pub const RUN_COMMAND: &str = r"conhost powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File \\tsclient\EverShell\host-setup.ps1";
/// 资源不存在时
pub const NOT_PROVIDED: &str = "此功能尚未提供。";
/// 虚拟盘上一个文件最大多少（rdp-core 的上限）
pub const FILE_MAX: usize = rdp_core::drive::FILE_MAX;

/// 启动器（编进程序）。带 UTF-8 BOM：Windows PowerShell 5.1 用 -File 运行时才按 UTF-8 读，没有 BOM 时按系统代码页读、中文会乱
pub fn launcher() -> Vec<u8> {
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(include_bytes!("host-setup.ps1"));
    bytes
}

// ---------------------------------------------------------------- 资源

/// 资源目录里的 host/。开发构建里资源目录（target/debug）没有时用源码里的目录
pub fn resource_dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resolve(RESOURCE_DIR, tauri::path::BaseDirectory::Resource).ok();
    if dir.as_ref().is_some_and(|d| d.join(SETUP_FILE).is_file()) {
        return dir;
    }
    if cfg!(debug_assertions) {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join(RESOURCE_DIR);
        if src.join(SETUP_FILE).is_file() {
            return Some(src);
        }
    }
    dir
}

/// 随应用附带的安装包
pub struct Installer {
    pub bytes: Vec<u8>,
    /// SHA-256，小写十六进制
    pub sha256: String,
}

/// 读安装包。没有、是空文件时报「此功能尚未提供」；不像 Windows 程序、超过虚拟盘上限时报错
pub fn load(dir: Option<&Path>) -> Result<Installer, String> {
    let Some(dir) = dir else { return Err(NOT_PROVIDED.into()) };
    let bytes = match std::fs::read(dir.join(SETUP_FILE)) {
        Ok(b) if !b.is_empty() => b,
        Ok(_) => return Err(NOT_PROVIDED.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(NOT_PROVIDED.into()),
        Err(e) => {
            log::warn!("高性能组件的安装包无法读取（{}）", e.kind());
            return Err("无法读取高性能组件的安装包".into());
        }
    };
    if !bytes.starts_with(b"MZ") {
        return Err("高性能组件的安装包已损坏".into());
    }
    let sha256 = hex(&Sha256::digest(&bytes));
    Ok(Installer { bytes, sha256 })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 安装包的版本（`host-version.txt` 第一行）。没有、不像版本号时为 None
pub fn version(dir: Option<&Path>) -> Option<String> {
    let text = std::fs::read_to_string(dir?.join(VERSION_FILE)).ok()?;
    let v = text.lines().next()?.trim();
    (!v.is_empty() && v.len() <= 64 && v.bytes().all(|b| (0x21..0x7f).contains(&b))).then(|| v.to_string())
}

/// 把安装包复制进 `downloads`：重名时不覆盖，照访达的习惯加序号（「EverShellHostSetup 2.exe」），兑现完整路径
pub fn save_to(dir: Option<&Path>, downloads: &Path) -> Result<PathBuf, String> {
    let installer = load(dir)?;
    let (stem, ext) = SETUP_FILE.rsplit_once('.').unwrap_or((SETUP_FILE, ""));
    for n in 1..1000 {
        let name = if n == 1 { SETUP_FILE.to_string() } else { format!("{stem} {n}.{ext}") };
        let path = downloads.join(name);
        let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path);
        match file {
            Ok(mut f) => {
                use std::io::Write;
                if let Err(e) = f.write_all(&installer.bytes).and_then(|()| f.sync_all()) {
                    drop(f);
                    let _ = std::fs::remove_file(&path);
                    log::warn!("安装包无法写入「下载」文件夹（{}）", e.kind());
                    return Err("无法将安装包存入「下载」文件夹".into());
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                log::warn!("安装包无法存入「下载」文件夹（{}）", e.kind());
                return Err("无法将安装包存入「下载」文件夹".into());
            }
        }
    }
    Err("「下载」文件夹中同名的文件过多，请清理后重试".into())
}

// ---------------------------------------------------------------- 经远程桌面安装、更新、卸载

/// 界面的 `StreamHostJob`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostJob {
    Install,
    Update,
    Uninstall,
}

impl HostJob {
    fn action(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Update => "update",
            Self::Uninstall => "uninstall",
        }
    }
}

/// 界面的 `StreamHostStep`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HostStep {
    Launch,
    Confirm,
    Install,
}

/// 各段等多久（测试里改短）
#[derive(Debug, Clone, Copy)]
pub struct Timings {
    /// Windows 接受虚拟盘
    pub drive: Duration,
    /// 启动器开始报进度（输入命令以后）
    pub hello: Duration,
    /// 等使用者在「用户账户控制」里确认
    pub confirm: Duration,
    /// 确认以后安装程序跑完
    pub install: Duration,
    /// 装完以后等组件应答（卸完以后等它不再应答）
    pub ready: Duration,
    /// 探测的间隔
    pub poll: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            drive: Duration::from_secs(20),
            hello: Duration::from_secs(30),
            confirm: Duration::from_secs(180),
            install: Duration::from_secs(300),
            ready: Duration::from_secs(60),
            poll: Duration::from_secs(1),
        }
    }
}

/// 组件在不在应答（真的是从本机探测被控端端口，测试里换成假的）
pub type PresentFn<'a> = &'a (dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync);

/// 文案（单元测试也按它对）
pub mod text {
    pub const CANCELLED: &str = "已取消";
    pub const DRIVE_REJECTED: &str = "Windows 拒绝了 EverShell 的虚拟盘，无法传递安装程序。请检查该计算机是否禁用了远程桌面的驱动器重定向";
    pub const DRIVE_UNAVAILABLE: &str = "本次远程桌面连接未启用虚拟盘通道，无法传递安装程序。请断开后重新连接";
    pub const DRIVE_TIMEOUT: &str = "20 秒内 Windows 未响应 EverShell 的虚拟盘。请断开远程桌面后重新连接，然后重试";
    pub const DISCONNECTED: &str = "远程桌面已断开，无法获知操作结果";
    pub const NOT_STARTED: &str = "未能在该计算机上启动安装程序。请确认远程桌面画面未被其他窗口遮挡后重试";
    pub const DENIED: &str = "已在「用户账户控制」中取消，未做任何更改";
    pub const CONFIRM_TIMEOUT: &str = "3 分钟内未在「用户账户控制」中确认，操作已取消。如稍后单击「是」，将不会执行任何操作";
    pub const INSTALL_TIMEOUT: &str = "安装程序在 5 分钟内未完成";
    pub const HASH: &str = "安装包校验失败，未做任何更改";
    pub const COPY: &str = "无法将安装包复制到该计算机";
    pub const LAUNCH: &str = "无法启动安装程序";
    pub const TOO_LARGE: &str = "安装包过大，无法经远程桌面传递";
    pub const NOT_READY: &str = "安装已完成，但高性能组件未在 60 秒内开始响应";
    pub const STILL_THERE: &str = "卸载已完成，但高性能组件仍在响应";
    pub const NOT_UPDATED: &str = "更新未生效：该计算机上的高性能组件没有变化";

    pub fn failed(job: super::HostJob, code: i64) -> String {
        match job {
            super::HostJob::Uninstall => format!("卸载程序未能完成（退出码 {code}）"),
            _ => format!("安装程序未能完成（退出码 {code}）"),
        }
    }
}

/// 启动器报的一行
#[derive(Debug, Clone, PartialEq, Eq)]
enum Line {
    Hello,
    Confirm,
    Installing,
    Before(String),
    After(String),
    Result(i64),
    Denied,
    Error(String),
    Cancelled,
}

/// 解析启动器的一行（不可信）：不是本次编号的、认不出的丢掉
fn parse_line(line: &str, run_id: &str) -> Option<Line> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    if v.get("r")?.as_str()? != run_id {
        return None;
    }
    let hash = |k: &str| {
        v.get(k)
            .and_then(|h| h.as_str())
            .filter(|h| h.is_empty() || (h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())))
            .map(str::to_string)
    };
    Some(match v.get("t")?.as_str()? {
        "hello" => Line::Hello,
        "confirm" => Line::Confirm,
        "installing" => Line::Installing,
        "before" => Line::Before(hash("h")?),
        "after" => Line::After(hash("h")?),
        "result" => Line::Result(v.get("code")?.as_i64()?),
        "denied" => Line::Denied,
        "cancelled" => Line::Cancelled,
        "error" => Line::Error(v.get("code").and_then(|c| c.as_str()).filter(|c| c.len() <= 16).unwrap_or("").to_string()),
        _ => return None,
    })
}

fn error_text(code: &str) -> &'static str {
    match code {
        "hash" => text::HASH,
        "copy" => text::COPY,
        "timeout" => text::INSTALL_TIMEOUT,
        _ => text::LAUNCH,
    }
}

/// 本次编号：16 个随机字节的十六进制
pub fn new_run_id() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("系统随机数不可用");
    hex(&b)
}

/// 盘上的文件
fn files(installer: Option<&Installer>, job: HostJob, run_id: &str, cancelled: bool) -> Vec<(String, Vec<u8>)> {
    let mut f = vec![(LAUNCHER_FILE.to_string(), launcher()), (RUN_FILE.to_string(), run_id.as_bytes().to_vec())];
    if let Some(i) = installer {
        f.push((SETUP_FILE.to_string(), i.bytes.clone()));
        f.push((JOB_FILE.to_string(), format!("action={}\nsha256={}\n", job.action(), i.sha256).into_bytes()));
    }
    if cancelled {
        f.push((CANCEL_FILE.to_string(), run_id.as_bytes().to_vec()));
    }
    f
}

/// 安装、更新、卸载的一次。成功时那台电脑上的组件已经在应答（卸载：已经不再应答）
#[allow(clippy::too_many_arguments)]
pub async fn run_host_job<D: DriveHost>(
    drive: &D,
    job: HostJob,
    installer: &Installer,
    run_id: &str,
    on_step: &(dyn Fn(HostStep) + Send + Sync),
    cancel: &JobCancel,
    timings: &Timings,
    present: PresentFn<'_>,
) -> Result<(), String> {
    if installer.bytes.len() > FILE_MAX {
        return Err(text::TOO_LARGE.into());
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    drive.begin(files(Some(installer), job, run_id, false), Box::new(move |u| drop(tx.send(u))))?;
    // 取消、超时：撤掉安装包，放取消标记，不再收消息（标记留到下一次任务）
    let withdraw = || {
        let _ = drive.replace(files(None, job, run_id, true));
        drive.release();
    };

    // 1. Windows 接受虚拟盘
    let accepted = tokio::select! {
        r = tokio::time::timeout(timings.drive, async {
            loop {
                match rx.recv().await {
                    Some(DriveUpdate::Accepted) => return Ok(()),
                    Some(DriveUpdate::Rejected) => return Err(text::DRIVE_REJECTED),
                    Some(DriveUpdate::Unavailable) => return Err(text::DRIVE_UNAVAILABLE),
                    Some(DriveUpdate::Progress { .. }) => {}
                    None => return Err(text::DISCONNECTED),
                }
            }
        }) => r,
        () = cancel.wait() => {
            drive.park();
            return Err(text::CANCELLED.into());
        }
    };
    match accepted {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            drive.park();
            return Err(e.into());
        }
        Err(_) => {
            drive.park();
            return Err(text::DRIVE_TIMEOUT.into());
        }
    }

    // 2. 「运行」窗口里输入命令（这几秒界面不转发本机键鼠）
    on_step(HostStep::Launch);
    let typed: Result<(), String> = tokio::select! {
        r = drive.type_run_command(RUN_COMMAND) => r,
        () = cancel.wait() => {
            drive.park();
            return Err(text::CANCELLED.into());
        }
    };
    if let Err(e) = typed {
        drive.park();
        return Err(e);
    }

    // 3. 跟着启动器的进度走
    let mut seen = 0usize;
    let mut hello = false;
    let mut stage = HostStep::Launch;
    let mut before: Option<String> = None;
    let mut after: Option<String> = None;
    let started = tokio::time::Instant::now();
    let mut stage_since = started;
    let code = loop {
        let limit = match (hello, stage) {
            (false, _) => timings.hello,
            (true, HostStep::Install) => timings.install,
            (true, _) => timings.confirm,
        };
        let deadline = stage_since + limit;
        let update = tokio::select! {
            u = tokio::time::timeout_at(deadline, rx.recv()) => u,
            () = cancel.wait() => {
                withdraw();
                return Err(text::CANCELLED.into());
            }
        };
        let lines = match update {
            Err(_) => {
                withdraw();
                return Err(match (hello, stage) {
                    (false, _) => text::NOT_STARTED.into(),
                    (true, HostStep::Install) => text::INSTALL_TIMEOUT.into(),
                    (true, _) => text::CONFIRM_TIMEOUT.into(),
                });
            }
            Ok(None) => return Err(text::DISCONNECTED.into()),
            Ok(Some(DriveUpdate::Progress { lines })) => lines,
            Ok(Some(DriveUpdate::Rejected | DriveUpdate::Unavailable)) => return Err(text::DISCONNECTED.into()),
            Ok(Some(DriveUpdate::Accepted)) => continue,
        };
        // 进度文件每次给全文：只看新的几行
        let fresh: Vec<Line> = lines.iter().skip(seen).filter_map(|l| parse_line(l, run_id)).collect();
        seen = seen.max(lines.len());
        let mut done = None;
        for l in fresh {
            match l {
                Line::Hello => {
                    if !hello {
                        hello = true;
                        stage_since = tokio::time::Instant::now();
                    }
                }
                Line::Confirm => {
                    hello = true;
                    if stage == HostStep::Launch {
                        stage = HostStep::Confirm;
                        stage_since = tokio::time::Instant::now();
                        on_step(HostStep::Confirm);
                    }
                }
                Line::Installing => {
                    hello = true;
                    if stage != HostStep::Install {
                        stage = HostStep::Install;
                        stage_since = tokio::time::Instant::now();
                        on_step(HostStep::Install);
                    }
                }
                Line::Before(h) => before = Some(h),
                Line::After(h) => after = Some(h),
                Line::Result(c) => done = Some(Ok(c)),
                Line::Denied => done = Some(Err(text::DENIED.to_string())),
                Line::Cancelled => done = Some(Err(text::CANCELLED.to_string())),
                Line::Error(c) => done = Some(Err(error_text(&c).to_string())),
            }
        }
        match done {
            Some(Ok(c)) => break c,
            Some(Err(e)) => {
                drive.park();
                return Err(e);
            }
            None => {}
        }
    };
    // 用完了：清空盘上的文件
    drive.park();
    if code != 0 {
        return Err(text::failed(job, code));
    }
    if job == HostJob::Update
        && let (Some(b), Some(a)) = (&before, &after)
        && !b.is_empty()
        && b == a
    {
        return Err(text::NOT_UPDATED.into());
    }

    // 4. 从本机看组件应答没有（卸载：不再应答）
    let want = job != HostJob::Uninstall;
    let deadline = tokio::time::Instant::now() + timings.ready;
    loop {
        let now = tokio::select! {
            p = present() => p,
            () = cancel.wait() => return Err(text::CANCELLED.into()),
        };
        if now == want {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(if want { text::NOT_READY } else { text::STILL_THERE }.into());
        }
        tokio::select! {
            () = tokio::time::sleep(timings.poll) => {}
            () = cancel.wait() => return Err(text::CANCELLED.into()),
        }
    }
}

// ---------------------------------------------------------------- Tauri 命令

/// 界面的 `StreamVia`：这里只接受远程桌面
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HostVia {
    Rdp {
        #[serde(rename = "ref")]
        id: String,
    },
    Ssh {},
}

/// 本机附带的组件版本（界面的 `StreamPlatform.hostVersion`）；没有安装包资源时为 null
#[tauri::command]
pub async fn stream_host_version(app: AppHandle) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        let dir = resource_dir(&app);
        // 只有安装包在时版本才有意义
        load(dir.as_deref()).ok()?;
        version(dir.as_deref())
    })
    .await
    .ok()
    .flatten()
}

/// 把安装包存进「下载」文件夹（界面的 `StreamPlatform.saveInstaller`），兑现完整路径
#[tauri::command]
pub async fn stream_save_installer(app: AppHandle, window: WebviewWindow) -> Result<String, String> {
    main_only(&window)?;
    let downloads = app.path().download_dir().map_err(|_| "找不到「下载」文件夹".to_string())?;
    tokio::task::spawn_blocking(move || {
        let dir = resource_dir(&app);
        save_to(dir.as_deref(), &downloads).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|_| "无法将安装包存入「下载」文件夹".to_string())?
}

/// 经已连着的远程桌面在那台电脑上安装、更新、卸载高性能组件（界面的 `StreamPlatform.hostJob`）。
/// `job_id` 有值时可以用 [`stream_host_job_cancel`] 取消（可能比请求先到）
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn stream_host_job(
    app: AppHandle,
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    rdp: State<'_, RdpManager>,
    outlets: State<'_, crate::outlet::Outlets<tauri::ipc::InvokeResponseBody>>,
    host: String,
    via: HostVia,
    job: HostJob,
    job_id: Option<String>,
    on_step: Channel<HostStep>,
) -> Result<(), String> {
    let hub = manager.host();
    let Some((cancel, _job)) = hub.begin_job(job_id) else {
        return Err(text::CANCELLED.into());
    };
    main_only(&window)?;
    let HostVia::Rdp { id } = via else {
        return Err("请先在标准模式下连接该计算机".into());
    };
    outlets.guard(&id, window.label()).map_err(|e| e.to_string())?;
    if super::relay_address(&host, 1).is_none() {
        return Err("地址不正确".into());
    }
    let Some(_busy) = hub.claim_host_job(&id) else {
        return Err("该连接正在执行另一项操作，请稍候".into());
    };
    let dir = resource_dir(&app);
    let installer = tokio::task::spawn_blocking(move || load(dir.as_deref())).await.map_err(|_| NOT_PROVIDED.to_string())??;
    let drive = super::drive::RdpDrive { manager: &rdp, id };
    let run_id = new_run_id();
    let on_step = move |s: HostStep| drop(on_step.send(s));
    let host2 = host.clone();
    let present = move || -> Pin<Box<dyn Future<Output = bool> + Send>> {
        let host = host2.clone();
        Box::pin(async move {
            matches!(
                airhand_ctl::probe(super::bare_host(&host), hp_port(), PROBE_WAIT.min(Duration::from_secs(3))).await,
                Ok(airhand_ctl::Probe::Present)
            )
        })
    };
    log::info!("高性能组件：经远程桌面{}开始", match job {
        HostJob::Install => "安装",
        HostJob::Update => "更新",
        HostJob::Uninstall => "卸载",
    });
    let r = run_host_job(&drive, job, &installer, &run_id, &on_step, &cancel, &Timings::default(), &present).await;
    match &r {
        Ok(()) => log::info!("高性能组件：经远程桌面的操作已完成"),
        Err(e) => log::info!("高性能组件：经远程桌面的操作没有完成：{e}"),
    }
    r
}

/// 组件的端口（安装包装的是默认端口）
fn hp_port() -> u16 {
    super::DEFAULT_PORT
}

#[tauri::command]
pub fn stream_host_job_cancel(manager: State<'_, StreamManager>, job_id: String) {
    manager.host().cancel_job(&job_id);
}

#[cfg(test)]
mod tests;
