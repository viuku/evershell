//! 命令行：`install`、`uninstall`、`status`、`paired`、`revoke`，以及服务和命令行共用的防火墙检查。
//!
//! - **install**（要管理员）：把自己复制到 `%ProgramFiles%\EverShell Host\`（目录只许管理员和系统写），注册服务
//!   （自动启动、失败后重启）、加防火墙规则、启动服务。已经装过时就是升级：停服务、换文件、改设置、起服务，状态保留。
//! - **uninstall**（要管理员）：停止并删除服务、删防火墙规则和程序目录，默认连状态目录一起删（`--keep-state` 保留），
//!   最后核对一遍有没有残留。
//! - **status / paired / revoke**（要管理员）：经命名管道问服务（见 ipc.rs）。
//!
//! **防火墙**（规则都在「EverShell Host」组里，只放行本程序）：
//! - 入站 UDP 端口（默认 33895），只在「专用」和「域」网络上；
//! - 同一端口，只在名为 Tailscale 的网卡上（Tailscale 的网卡常被 Windows 归为「公用」网络，上一条管不到它）。装的时候
//!   没有这张网卡就不加，`status` 里会写明。
//! - 不另开「会话进程任意端口」的规则：直连那一路由会话进程先往外发包打洞，Windows 防火墙对回来的包按连接状态放行；
//!   2026-12-19 实测只开这一个端口时，Tailscale 上照样建起了直连。这样对外开的口子最小。

use std::fs;


use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService, CreateServiceW,
    DeleteService, ENUM_SERVICE_TYPE, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_ACTION,
    SC_ACTION_RESTART, SC_HANDLE, SC_MANAGER_ALL_ACCESS, SC_STATUS_PROCESS_INFO,
    SERVICE_ALL_ACCESS, SERVICE_AUTO_START, SERVICE_CONFIG_DESCRIPTION,
    SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONTROL_STOP, SERVICE_DESCRIPTIONW,
    SERVICE_ERROR_NORMAL, SERVICE_FAILURE_ACTIONSW, SERVICE_NO_CHANGE, SERVICE_RUNNING,
    SERVICE_STATUS, SERVICE_STATUS_PROCESS, SERVICE_STOPPED,
    SERVICE_WIN32_OWN_PROCESS, StartServiceW,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

use crate::ipc::{self, Request, Response};
use crate::secure;
use crate::service::SERVICE_NAME;
use crate::vault::Vault;

const DISPLAY_NAME: &str = "EverShell 被控端";
const DESCRIPTION: &str = "为 EverShell 的高性能模式提供屏幕共享和远程控制。停止后，EverShell 将无法以高性能模式连接此计算机。";
const FW_GROUP: &str = "EverShell Host";
const EXE_NAME: &str = "evershell-host.exe";
const TRAY_EXE: &str = "evershell-host-tray.exe";
/// 登录时启动图标程序的 Run 项（HKLM，对所有用户）
const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "EverShellHostTray";

pub const USAGE: &str = "\
用法（都要以管理员身份运行）：
  evershell-host install [--port 端口]     安装或升级被控端服务（默认端口 33895）
  evershell-host uninstall [--keep-state]  卸载；--keep-state 保留已配对设备和本机身份
  evershell-host status                    显示诊断信息
  evershell-host paired                    列出已配对的设备
  evershell-host revoke <公钥前缀|all>      撤销已配对的设备，正在进行的会话立即结束
";

struct Scm(SC_HANDLE);
impl Drop for Scm {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseServiceHandle(self.0);
        }
    }
}

fn scm() -> Result<Scm> {
    Ok(Scm(unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ALL_ACCESS) }
        .context("无法打开服务管理器")?))
}

fn open_service(m: &Scm) -> Option<Scm> {
    unsafe { OpenServiceW(m.0, &HSTRING::from(SERVICE_NAME), SERVICE_ALL_ACCESS) }
        .ok()
        .map(Scm)
}

/// 服务的状态和进程号
fn query(s: &Scm) -> Option<SERVICE_STATUS_PROCESS> {
    let mut st = SERVICE_STATUS_PROCESS::default();
    let mut needed = 0u32;
    unsafe {
        QueryServiceStatusEx(
            s.0,
            SC_STATUS_PROCESS_INFO,
            Some(std::slice::from_raw_parts_mut(
                &mut st as *mut _ as *mut u8,
                size_of::<SERVICE_STATUS_PROCESS>(),
            )),
            &mut needed,
        )
        .ok()?;
    }
    Some(st)
}

fn wait_state(s: &Scm, want: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if query(s).is_some_and(|st| st.dwCurrentState.0 == want) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

fn stop_service(s: &Scm) {
    let mut st = SERVICE_STATUS::default();
    unsafe {
        let _ = ControlService(s.0, SERVICE_CONTROL_STOP, &mut st);
    }
    wait_state(s, SERVICE_STOPPED.0, Duration::from_secs(20));
}

fn require_admin() -> Result<()> {
    if !secure::elevated() {
        bail!("请以管理员身份运行（在「以管理员身份运行」的终端里执行）");
    }
    Ok(())
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// 安装、卸载失败的种类（其他错误的退出码是 1）。命令行和安装包（`EverShellHostSetup.exe`）的退出码就是 [`Kind::code`]，
/// 安装包按它给出人能看懂的说明（表在 docs/specs/high-performance-v2.md「安装包」）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Usage,
    NotAdmin,
    Dirs,
    Files,
    Service,
    Firewall,
    Start,
    Register,
    Uninstall,
}

impl Kind {
    pub fn code(self) -> i32 {
        match self {
            Self::Usage => 2,
            Self::NotAdmin => 3,
            Self::Dirs => 10,
            Self::Files => 11,
            Self::Service => 12,
            Self::Firewall => 13,
            Self::Start => 14,
            Self::Register => 15,
            Self::Uninstall => 20,
        }
    }
}

#[derive(Debug)]
pub struct Failed {
    pub kind: Kind,
    pub error: anyhow::Error,
}

impl std::fmt::Display for Failed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#}", self.error)
    }
}

trait KindExt<T> {
    fn kind(self, k: Kind) -> Result<T, Failed>;
}

impl<T, E: Into<anyhow::Error>> KindExt<T> for Result<T, E> {
    fn kind(self, kind: Kind) -> Result<T, Failed> {
        self.map_err(|e| Failed { kind, error: e.into() })
    }
}

/// 测试用：`EVERSHELL_INSTALL_FAIL_AT=<步骤名>` 让安装在这一步假装失败，验证回滚（不影响正常使用）
fn fail_at(step: &str) -> Result<()> {
    if std::env::var("EVERSHELL_INSTALL_FAIL_AT").is_ok_and(|s| s.eq_ignore_ascii_case(step)) {
        bail!("（测试）在「{step}」这一步假装失败");
    }
    Ok(())
}

/// 「设置 → 应用」里的条目
const ARP_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\EverShellHost";
const SETUP_EXE: &str = "EverShellHostSetup.exe";

/// 安装前的样子：失败时照它回滚
struct Before {
    program_existed: bool,
    state_existed: bool,
    service_existed: bool,
    service_was_running: bool,
    config: Option<Vec<u8>>,
    run_value: Option<String>,
    arp_existed: bool,
}

/// 已经做了、失败时要撤回的事
#[derive(Default)]
struct Done {
    /// (目标, 旧文件的备份；None：原来没有)
    files: Vec<(PathBuf, Option<PathBuf>)>,
    service_created: bool,
    firewall: bool,
    run: bool,
    arp: bool,
}

pub fn install(args: &[String]) -> Result<(), Failed> {
    let mut port: Option<u16> = None;
    let mut setup: Option<PathBuf> = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--port" => {
                port = Some(
                    it.next()
                        .and_then(|v| v.parse().ok())
                        .filter(|p| *p != 0)
                        .context("端口不正确")
                        .kind(Kind::Usage)?,
                )
            }
            // 安装包把自己（解出到临时目录的那份）交给这里，复制进程序目录，「应用」里的卸载命令用它
            "--setup" => setup = Some(PathBuf::from(it.next().context("--setup 后面缺少路径").kind(Kind::Usage)?)),
            other => return Err(anyhow::anyhow!("不认识的参数：{other}")).kind(Kind::Usage),
        }
    }
    require_admin().kind(Kind::NotAdmin)?;
    let program = secure::program_dir().kind(Kind::Dirs)?;
    let state = secure::state_dir().kind(Kind::Dirs)?;
    let m = scm().kind(Kind::Service)?;
    let existing = open_service(&m);
    let before = Before {
        program_existed: program.exists(),
        state_existed: state.exists(),
        service_existed: existing.is_some(),
        service_was_running: existing
            .as_ref()
            .and_then(query)
            .is_some_and(|st| st.dwCurrentState == SERVICE_RUNNING),
        config: fs::read(state.join("config.json")).ok(),
        run_value: winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .open_subkey(RUN_KEY)
            .and_then(|k| k.get_value::<String, _>(RUN_VALUE))
            .ok(),
        arp_existed: winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(ARP_KEY).is_ok(),
    };
    let old_port = before
        .config
        .as_deref()
        .and_then(|b| crate::vault::Config::parse(b).ok())
        .map(|c| c.port);
    let mut done = Done::default();
    let r = install_steps(&m, existing, &program, &state, port, setup.as_deref(), &mut done);
    match r {
        Ok(port) => {
            // 成功：删掉旧文件的备份
            for (_, bak) in &done.files {
                if let Some(b) = bak {
                    let _ = fs::remove_file(b);
                }
            }
            println!("安装完成：服务已启动，端口 UDP {port}。");
            println!("程序目录：{}", program.display());
            println!("状态目录：{}", state.display());
            println!("防火墙规则：{}", firewall_check(port, &program.join(EXE_NAME)));
            Ok(())
        }
        Err(f) => {
            println!("安装失败：{f}");
            println!("正在恢复到安装之前的状态…");
            rollback(&m, &before, done, &program, &state, old_port);
            Err(f)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn install_steps(
    m: &Scm,
    existing: Option<Scm>,
    program: &Path,
    state: &Path,
    port: Option<u16>,
    setup: Option<&Path>,
    done: &mut Done,
) -> Result<u16, Failed> {
    secure::ensure_dir(program, secure::PROGRAM_SDDL).kind(Kind::Dirs)?;
    secure::ensure_dir(state, secure::STATE_SDDL).kind(Kind::Dirs)?;
    let vault = Vault { dir: state.to_path_buf() };
    let mut config = vault.config().kind(Kind::Dirs)?;
    if let Some(p) = port {
        config.port = p;
    }
    vault.save_config(&config).kind(Kind::Dirs)?;
    fail_at("dirs").kind(Kind::Dirs)?;

    if let Some(s) = &existing {
        println!("已安装，正在升级：停止服务…");
        stop_service(s);
    }
    // 旧的图标程序可能正在运行（占着文件）：先结束它们，装好后由 Run 项在下次登录时启动
    let _ = powershell(&format!(
        "Get-Process -Name evershell-host-tray -ErrorAction SilentlyContinue | ? {{ $_.Path -like '{}*' }} | Stop-Process -Force",
        program.display()
    ));
    let me = std::env::current_exe().kind(Kind::Files)?;
    let target = program.join(EXE_NAME);
    let tray_target = program.join(TRAY_EXE);
    let mut copies = vec![(me.clone(), target.clone())];
    let tray_src = me.with_file_name(TRAY_EXE);
    if tray_src.exists() {
        copies.push((tray_src, tray_target.clone()));
    }
    if let Some(s) = setup {
        copies.push((s.to_path_buf(), program.join(SETUP_EXE)));
    }
    for (src, dst) in copies {
        if same_file(&src, &dst) {
            continue;
        }
        install_file(&src, &dst, done).kind(Kind::Files)?;
    }
    fail_at("files").kind(Kind::Files)?;

    let bin = format!("\"{}\" --service", target.display());
    let service = match existing {
        Some(s) => {
            unsafe {
                ChangeServiceConfigW(
                    s.0,
                    ENUM_SERVICE_TYPE(SERVICE_NO_CHANGE),
                    SERVICE_AUTO_START,
                    windows::Win32::System::Services::SERVICE_ERROR(SERVICE_NO_CHANGE),
                    &HSTRING::from(bin.as_str()),
                    PCWSTR::null(),
                    None,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    &HSTRING::from(DISPLAY_NAME),
                )
                .context("无法修改服务设置")
                .kind(Kind::Service)?;
            }
            s
        }
        None => {
            let s = Scm(unsafe {
                CreateServiceW(
                    m.0,
                    &HSTRING::from(SERVICE_NAME),
                    &HSTRING::from(DISPLAY_NAME),
                    SERVICE_ALL_ACCESS,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    &HSTRING::from(bin.as_str()),
                    PCWSTR::null(),
                    None,
                    PCWSTR::null(),
                    PCWSTR::null(), // LocalSystem
                    PCWSTR::null(),
                )
            }
            .context("无法注册服务")
            .kind(Kind::Service)?);
            done.service_created = true;
            s
        }
    };
    set_description_and_recovery(&service).kind(Kind::Service)?;
    fail_at("service").kind(Kind::Service)?;
    done.firewall = true;
    firewall_add(config.port, &target).kind(Kind::Firewall)?;
    fail_at("firewall").kind(Kind::Firewall)?;
    unsafe { StartServiceW(service.0, None) }
        .context("无法启动服务")
        .kind(Kind::Start)?;
    if !wait_state(&service, SERVICE_RUNNING.0, Duration::from_secs(30)) {
        return Err(anyhow::anyhow!(
            "服务没有在 30 秒内启动，详情见 {}",
            state.join("logs").join("service.log").display()
        ))
        .kind(Kind::Start);
    }
    fail_at("start").kind(Kind::Start)?;
    if tray_target.exists() {
        done.run = true;
        winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .create_subkey(RUN_KEY)
            .and_then(|(k, _)| k.set_value(RUN_VALUE, &format!("\"{}\"", tray_target.display())))
            .context("无法登记图标程序的开机启动")
            .kind(Kind::Register)?;
    }
    done.arp = true;
    write_arp(program).kind(Kind::Register)?;
    fail_at("register").kind(Kind::Register)?;
    Ok(config.port)
}

/// 装一个文件：原来有的先改名成 `.bak`（失败时换回来），新文件先写临时文件再改名
fn install_file(src: &Path, dst: &Path, done: &mut Done) -> Result<()> {
    let tmp = dst.with_extension("exe.new");
    fs::copy(src, &tmp).with_context(|| format!("无法复制到 {}", tmp.display()))?;
    let bak = if dst.exists() {
        let bak = dst.with_extension("exe.bak");
        let _ = fs::remove_file(&bak);
        replace(dst, &bak)?;
        Some(bak)
    } else {
        None
    };
    done.files.push((dst.to_path_buf(), bak));
    replace(&tmp, dst)
}

/// 「设置 → 应用」里的「EverShell 高性能组件」
fn write_arp(program: &Path) -> Result<()> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let (k, _) = winreg::RegKey::predef(HKEY_LOCAL_MACHINE)
        .create_subkey(ARP_KEY)
        .context("无法登记到「应用」列表")?;
    let zh = unsafe { windows::Win32::Globalization::GetSystemDefaultUILanguage() } & 0x3ff == 0x04;
    let name = if zh { "EverShell 高性能组件" } else { "EverShell high-performance component" };
    let setup = program.join(SETUP_EXE);
    let (uninstall, quiet) = if setup.exists() {
        (
            format!("\"{}\" /uninstall", setup.display()),
            format!("\"{}\" /uninstall /quiet", setup.display()),
        )
    } else {
        let host = program.join(EXE_NAME);
        (format!("\"{}\" uninstall", host.display()), format!("\"{}\" uninstall", host.display()))
    };
    let size_kb: u64 = fs::read_dir(program)
        .map(|d| d.flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum::<u64>() / 1024)
        .unwrap_or(0);
    k.set_value("DisplayName", &name)?;
    k.set_value("DisplayVersion", &hp_host::PROGRAM_VERSION)?;
    k.set_value("Publisher", &"EverShell")?;
    k.set_value("InstallLocation", &program.display().to_string())?;
    k.set_value("DisplayIcon", &format!("{},0", program.join(EXE_NAME).display()))?;
    k.set_value("UninstallString", &uninstall)?;
    k.set_value("QuietUninstallString", &quiet)?;
    k.set_value("EstimatedSize", &(size_kb.min(u64::from(u32::MAX)) as u32))?;
    k.set_value("NoModify", &1u32)?;
    k.set_value("NoRepair", &1u32)?;
    Ok(())
}

/// 安装中途失败：照 `before` 恢复。尽力而为，每一步失败只打印，不中断别的步骤
fn rollback(m: &Scm, before: &Before, done: Done, program: &Path, state: &Path, old_port: Option<u16>) {
    let say = |what: &str, r: Result<()>| match r {
        Ok(()) => println!("  已恢复：{what}"),
        Err(e) => println!("  恢复失败：{what}（{e:#}）"),
    };
    if let Some(s) = open_service(m) {
        stop_service(&s);
    }
    if done.arp && !before.arp_existed {
        let _ = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).delete_subkey_all(ARP_KEY);
        println!("  已恢复：「应用」列表里的条目");
    }
    if done.run {
        let k = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(RUN_KEY, winreg::enums::KEY_SET_VALUE);
        if let Ok(k) = k {
            let _ = match &before.run_value {
                Some(v) => k.set_value(RUN_VALUE, v),
                None => k.delete_value(RUN_VALUE),
            };
        }
        println!("  已恢复：图标程序的开机启动");
    }
    if done.firewall {
        say(
            "防火墙规则",
            match (before.service_existed, old_port) {
                (true, Some(p)) => firewall_add(p, &program.join(EXE_NAME)),
                _ => firewall_remove(),
            },
        );
    }
    if done.service_created
        && let Some(s) = open_service(m)
    {
        say("服务", unsafe { DeleteService(s.0) }.context("DeleteService"));
    }
    for (dst, bak) in done.files.iter().rev() {
        let r = match bak {
            Some(b) => replace(b, dst),
            None => fs::remove_file(dst).map_err(Into::into),
        };
        say(&format!("文件 {}", dst.display()), r);
    }
    let cfg = state.join("config.json");
    let _ = match &before.config {
        Some(b) => crate::vault::write_atomic(&cfg, b),
        None => fs::remove_file(&cfg),
    };
    if !before.state_existed {
        let _ = fs::remove_dir_all(state);
        if let Some(p) = state.parent() {
            let _ = fs::remove_dir(p);
        }
    }
    if !before.program_existed {
        let _ = fs::remove_dir_all(program);
    }
    if before.service_was_running
        && let Some(s) = open_service(m)
    {
        say("原来的服务重新启动", unsafe { StartServiceW(s.0, None) }.context("StartService"));
    }
    println!("已恢复到安装之前的状态。");
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// 用新文件换掉旧文件。旧文件可能还被刚停下的进程占着一会儿：重试几秒
fn replace(new: &Path, target: &Path) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match fs::rename(new, target) {
            Ok(()) => return Ok(()),
            Err(e) if Instant::now() < deadline => {
                let _ = e;
                std::thread::sleep(Duration::from_millis(300));
            }
            Err(e) => return Err(e).with_context(|| format!("无法替换 {}", target.display())),
        }
    }
}

fn set_description_and_recovery(s: &Scm) -> Result<()> {
    let mut desc = wide(DESCRIPTION);
    let d = SERVICE_DESCRIPTIONW {
        lpDescription: PWSTR(desc.as_mut_ptr()),
    };
    // 失败（进程意外退出）后：5 秒、10 秒、30 秒后重启；一天内没再失败就从头算
    let mut actions = [
        SC_ACTION { Type: SC_ACTION_RESTART, Delay: 5_000 },
        SC_ACTION { Type: SC_ACTION_RESTART, Delay: 10_000 },
        SC_ACTION { Type: SC_ACTION_RESTART, Delay: 30_000 },
    ];
    let f = SERVICE_FAILURE_ACTIONSW {
        dwResetPeriod: 86_400,
        lpRebootMsg: PWSTR::null(),
        lpCommand: PWSTR::null(),
        cActions: actions.len() as u32,
        lpsaActions: actions.as_mut_ptr(),
    };
    unsafe {
        ChangeServiceConfig2W(s.0, SERVICE_CONFIG_DESCRIPTION, Some(&d as *const _ as *const _))
            .context("无法设置服务说明")?;
        ChangeServiceConfig2W(s.0, SERVICE_CONFIG_FAILURE_ACTIONS, Some(&f as *const _ as *const _))
            .context("无法设置服务的恢复策略")?;
    }
    Ok(())
}

pub fn uninstall(args: &[String]) -> Result<(), Failed> {
    let keep_state = match args {
        [] => false,
        [a] if a == "--keep-state" => true,
        _ => return Err(anyhow::anyhow!("不认识的参数")).kind(Kind::Usage),
    };
    require_admin().kind(Kind::NotAdmin)?;
    let program = secure::program_dir().kind(Kind::Dirs)?;
    let state = secure::state_dir().kind(Kind::Dirs)?;
    let m = scm().kind(Kind::Service)?;
    if let Some(s) = open_service(&m) {
        println!("停止服务…");
        stop_service(&s);
        unsafe { DeleteService(s.0) }.context("无法删除服务").kind(Kind::Uninstall)?;
    }
    drop(m);
    firewall_remove().kind(Kind::Uninstall)?;
    if let Ok(k) = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(RUN_KEY, winreg::enums::KEY_SET_VALUE)
    {
        let _ = k.delete_value(RUN_VALUE);
    }
    let _ = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).delete_subkey_all(ARP_KEY);
    // 万一还有会话进程（服务被强制结束时）、图标程序：按程序路径找出来结束掉
    kill_strays(&program);
    // 程序目录：删不掉的（正在运行的程序，例如从「应用」里卸载时程序目录里的安装包自己）等它们退出后再删
    let mut deferred = false;
    if program.exists() && fs::remove_dir_all(&program).is_err() {
        delete_after_exit(&program);
        deferred = true;
    }
    if !keep_state && state.exists() {
        fs::remove_dir_all(&state)
            .with_context(|| format!("无法删除 {}", state.display()))
            .kind(Kind::Uninstall)?;
        if let Some(parent) = state.parent() {
            let _ = fs::remove_dir(parent); // 空了才删得掉
        }
    }
    // 核对
    let m = scm().kind(Kind::Service)?;
    let service_left = open_service(&m).is_some();
    let rules = powershell(&format!(
        "@(Get-NetFirewallRule -Group '{FW_GROUP}' -ErrorAction SilentlyContinue).Count"
    ))
    .unwrap_or_default();
    let procs = powershell(&format!(
        "@(Get-Process -Name evershell-host,evershell-host-tray -ErrorAction SilentlyContinue | ? {{ $_.Path -like '{}*' }}).Count",
        program.display()
    ))
    .unwrap_or_default();
    let run_left = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey(RUN_KEY)
        .and_then(|k| k.get_value::<String, _>(RUN_VALUE))
        .is_ok();
    let arp_left = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(ARP_KEY).is_ok();
    println!("卸载完成，核对结果：");
    println!("  服务：{}", if service_left { "仍存在" } else { "已删除" });
    println!("  防火墙规则：剩余 {}", rules.trim());
    println!(
        "  程序目录：{}",
        if deferred {
            "正在使用中，将在退出后删除"
        } else if program.exists() {
            "仍存在"
        } else {
            "已删除"
        }
    );
    println!("  被控端进程（含图标程序）：剩余 {}", procs.trim());
    println!("  图标程序的开机启动：{}", if run_left { "仍存在" } else { "已删除" });
    println!("  「应用」列表里的条目：{}", if arp_left { "仍存在" } else { "已删除" });
    println!(
        "  状态目录：{}",
        if keep_state { "按要求保留" } else if state.exists() { "仍存在" } else { "已删除" }
    );
    if service_left || run_left || arp_left || rules.trim() != "0" {
        return Err(anyhow::anyhow!("有残留，见上面的核对结果")).kind(Kind::Uninstall);
    }
    Ok(())
}

fn kill_strays(program: &Path) {
    let _ = powershell(&format!(
        "Get-Process -Name evershell-host,evershell-host-tray -ErrorAction SilentlyContinue | ? {{ $_.Path -like '{}*' }} | Stop-Process -Force",
        program.display()
    ));
}

/// 目录里有正在运行的程序：另起一个命令行，每秒试一次删目录，最多 30 秒
fn delete_after_exit(dir: &Path) {
    use std::os::windows::process::CommandExt;
    let cmd = system_dir().join("cmd.exe");
    // 不能让它继承本进程的标准输入输出：安装包在等被控端的输出读完，命令行拿着那条管道的话，要等它结束安装包才退出，
    // 安装包自己一直占着文件，目录就永远删不掉（2026-12-19 实测踩到）。Rust 起子进程总是「继承可继承的句柄」，
    // 只把子进程的标准输入输出设成空的不够，要先把本进程这三个句柄改成不可继承
    unsafe {
        use windows::Win32::Foundation::{HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation};
        use windows::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        for h in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            if let Ok(h) = GetStdHandle(h)
                && !h.is_invalid()
                && !h.0.is_null()
            {
                let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));
            }
        }
    }
    let _ = Command::new(cmd)
        .raw_arg(format!(
            "/q /c for /l %i in (1,1,30) do (if exist \"{0}\" (ping -n 2 127.0.0.1 >nul & rmdir /s /q \"{0}\" 2>nul))",
            dir.display()
        ))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000 | 0x0000_0008) // CREATE_NO_WINDOW | DETACHED_PROCESS
        .spawn();
}

fn system_dir() -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut dir = [0u16; 260];
    let n = unsafe { GetSystemDirectoryW(Some(&mut dir)) } as usize;
    PathBuf::from(OsString::from_wide(&dir[..n.min(dir.len())]))
}

/// 跑一段 PowerShell，返回标准输出（UTF-8）
pub fn powershell(script: &str) -> Result<String> {
    use std::os::windows::process::CommandExt;
    let full = format!("[Console]::OutputEncoding=[Text.Encoding]::UTF8\n$ProgressPreference='SilentlyContinue'\n{script}");
    let utf16: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let enc = base64(&utf16);
    let out = Command::new(system_dir().join(r"WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &enc])
        .creation_flags(0x0800_0000)
        .output()
        .context("无法运行 PowerShell")?;
    if !out.status.success() {
        bail!(
            "PowerShell 出错：{}",
            String::from_utf8_lossy(&out.stderr).chars().take(400).collect::<String>()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn base64(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                s.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn firewall_add(port: u16, exe: &Path) -> Result<()> {
    let exe = ps_quote(&exe.display().to_string());
    let script = format!(
        r#"
$ErrorActionPreference = 'Stop'
Get-NetFirewallRule -Group '{FW_GROUP}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -Name 'EverShellHost-UDP-Private' -Group '{FW_GROUP}' -DisplayName 'EverShell 被控端（UDP {port}，专用和域网络）' -Direction Inbound -Protocol UDP -LocalPort {port} -Program {exe} -Profile Domain,Private -Action Allow | Out-Null
if (Get-NetAdapter -Name 'Tailscale' -ErrorAction SilentlyContinue) {{
  New-NetFirewallRule -Name 'EverShellHost-UDP-Tailscale' -Group '{FW_GROUP}' -DisplayName 'EverShell 被控端（UDP {port}，Tailscale）' -Direction Inbound -Protocol UDP -LocalPort {port} -Program {exe} -InterfaceAlias 'Tailscale' -Profile Any -Action Allow | Out-Null
}}
"#
    );
    powershell(&script).context("无法添加防火墙规则")?;
    Ok(())
}

fn firewall_remove() -> Result<()> {
    powershell(&format!(
        "Get-NetFirewallRule -Group '{FW_GROUP}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule"
    ))
    .context("无法删除防火墙规则")?;
    Ok(())
}

/// 防火墙规则齐不齐：「齐全」或者缺了什么
pub fn firewall_check(port: u16, exe: &Path) -> String {
    let exe = ps_quote(&exe.display().to_string());
    let script = format!(
        r#"
$missing = @()
function Ok($name) {{
  $r = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
  if (-not $r -or $r.Enabled -ne 'True' -or $r.Action -ne 'Allow') {{ return $false }}
  $p = $r | Get-NetFirewallPortFilter
  $a = $r | Get-NetFirewallApplicationFilter
  return ($p.Protocol -eq 'UDP' -and "$($p.LocalPort)" -eq '{port}' -and $a.Program -eq {exe})
}}
if (-not (Ok 'EverShellHost-UDP-Private')) {{ $missing += '专用和域网络的规则' }}
if (Get-NetAdapter -Name 'Tailscale' -ErrorAction SilentlyContinue) {{
  if (-not (Ok 'EverShellHost-UDP-Tailscale')) {{ $missing += 'Tailscale 网卡的规则' }}
}}
if ($missing.Count -eq 0) {{ '齐全' }} else {{ '缺少：' + ($missing -join '、') }}
"#
    );
    match powershell(&script) {
        Ok(s) => s.trim().to_string(),
        Err(e) => format!("无法检查（{e}）"),
    }
}

/// 服务能不能代发 Ctrl+Alt+Del（`SendSAS`）：要组策略「禁用或启用软件安全注意序列」放行服务（只读，不改它）
pub fn sas_status() -> String {
    let v = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System")
        .and_then(|k| k.get_value::<u32, _>("SoftwareSASGeneration"));
    match v {
        Ok(1) | Ok(3) => "可用（策略允许服务发送）".into(),
        Ok(x) => format!("不可用（策略 SoftwareSASGeneration = {x}，不允许服务发送）"),
        Err(_) => "不可用（策略 SoftwareSASGeneration 未设置，默认不允许服务发送）".into(),
    }
}

/// 经命名管道问服务。连上后核对对面的进程就是服务（别的程序抢先占了管道名字时不和它说话）
fn ask(req: &Request) -> Result<Response> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::System::Pipes::GetNamedPipeServerProcessId;
    let m = scm()?;
    let s = open_service(&m).context("服务没有安装")?;
    let st = query(&s).context("无法查询服务状态")?;
    if st.dwCurrentState != SERVICE_RUNNING {
        bail!("服务没有在运行");
    }
    let mut pipe = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(ipc::CONTROL_PIPE)
        .context("无法连接服务的控制管道")?;
    let mut pid = 0u32;
    unsafe {
        GetNamedPipeServerProcessId(
            windows::Win32::Foundation::HANDLE(pipe.as_raw_handle()),
            &mut pid,
        )
        .context("GetNamedPipeServerProcessId")?;
    }
    if pid != st.dwProcessId {
        bail!("控制管道的另一端不是被控端服务（进程号 {pid}），拒绝通信");
    }
    ipc::write_frame(&mut pipe, req)?;
    Ok(ipc::read_frame(&mut pipe)?)
}

pub fn status() -> Result<()> {
    require_admin()?;
    let m = scm()?;
    let svc = open_service(&m);
    println!("版本: {}", hp_host::PROGRAM_VERSION);
    let state = match svc.as_ref().and_then(query) {
        None if svc.is_none() => "未安装".to_string(),
        None => "无法查询".into(),
        Some(st) if st.dwCurrentState == SERVICE_RUNNING => "运行中".into(),
        Some(st) if st.dwCurrentState == SERVICE_STOPPED => "已停止".into(),
        Some(st) => format!("状态 {}", st.dwCurrentState.0),
    };
    println!("服务: {state}");
    if svc.is_none() {
        return Ok(());
    }
    match ask(&Request::Status) {
        Ok(Response::Status(lines)) => {
            for (k, v) in lines {
                println!("{k}: {v}");
            }
        }
        Ok(_) => println!("错误: 服务的回答不对"),
        Err(e) => {
            println!("服务详情: 无法获取（{e:#}）");
            let state_dir = secure::state_dir()?;
            let port = Vault { dir: state_dir }.config().map(|c| c.port).unwrap_or(hp_enroll::DEFAULT_PORT);
            println!("防火墙规则: {}", firewall_check(port, &secure::program_dir()?.join(EXE_NAME)));
            println!("Ctrl+Alt+Del: {}", sas_status());
        }
    }
    Ok(())
}

pub fn paired() -> Result<()> {
    require_admin()?;
    match ask(&Request::Paired)? {
        Response::Paired(rows) if rows.is_empty() => println!("暂无已配对的设备。"),
        Response::Paired(rows) => {
            println!("共 {} 台：", rows.len());
            for r in rows {
                println!(
                    "  {}…  {}  账户 {}  登记于 {}",
                    r.key_prefix,
                    r.device,
                    r.account,
                    format_time(r.enrolled_at)
                );
            }
        }
        Response::Error(e) => bail!("{e}"),
        _ => bail!("服务的回答不对"),
    }
    Ok(())
}

pub fn revoke(args: &[String]) -> Result<()> {
    require_admin()?;
    let [which] = args else {
        bail!("用法：evershell-host revoke <公钥前缀|all>");
    };
    match ask(&Request::Revoke(which.clone()))? {
        Response::Revoked(v) if v.is_empty() => println!("没有找到对应的设备。"),
        Response::Revoked(v) => {
            println!("已撤销 {} 台：{}", v.len(), v.iter().map(|k| format!("{k}…")).collect::<Vec<_>>().join("、"));
        }
        Response::Error(e) => bail!("{e}"),
        _ => bail!("服务的回答不对"),
    }
    Ok(())
}

/// Unix 秒 → 「年-月-日 时:分 UTC」
fn format_time(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let (y, m, d) = civil(days);
    let t = secs % 86_400;
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02} UTC", t / 3600, t / 60 % 60)
}

fn civil(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

