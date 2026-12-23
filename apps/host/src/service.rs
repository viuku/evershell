//! `--service`：系统服务（LocalSystem，会话 0）。由服务管理器启动，`evershell-host install` 注册。
//!
//! - 跑 hp-host 的 `HostCore`：内嵌中继 + 登记服务，监听 `[::]:端口`；已配对列表、身份私钥、中继密钥和证书
//!   在状态目录里（见 vault.rs、secure.rs）。
//! - 在当前控制台会话里以系统身份启动会话进程（`--agent`，见 agent.rs），交给它凭据和已配对的公钥（匿名管道，
//!   见 ipc.rs）；控制台会话变了（切换用户、注销回到登录界面）就把它挪过去；它意外退出就按退避
//!   （1 → 30 秒，运行超过一分钟从头算）重新启动。做法照 airhand v0.5.1 的 `winsvc/service.rs`。
//! - 命名管道 [`ipc::CONTROL_PIPE`]（只许系统和管理员）上回答命令行的 `status`、`paired`、`revoke`。
//! - 把远程桌面会话接到屏幕上以后，等不到主控端连上来就让会话进程锁屏，锁不了就自己断开那个会话（规则在 hp-host 的
//!   `Guard`；状态放在这里，会话进程重启不影响；服务自己崩溃了靠状态目录里的标记接着办）。
//! - 有新的主控端登记成功、撤销了谁，马上推给会话进程。

use std::fs::File;
use std::os::windows::io::FromRawHandle;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use hp_host::{HostConfig, HostCore, PairedGate};
use tokio::sync::Notify;
use tracing::{error, info, warn};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_CALL_NOT_IMPLEMENTED, HANDLE, HANDLE_FLAG_INHERIT, NO_ERROR, SetHandleInformation,
    WAIT_OBJECT_0,
};
use windows::Win32::Security::{
    DuplicateTokenEx, SECURITY_ATTRIBUTES, SecurityImpersonation, SetTokenInformation,
    TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ALL_ACCESS, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DUPLICATE, TOKEN_QUERY, TokenPrimary, TokenSessionId,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::RemoteDesktop::WTSGetActiveConsoleSessionId;
use windows::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SERVICE_ACCEPT_SESSIONCHANGE, SERVICE_ACCEPT_SHUTDOWN,
    SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SESSIONCHANGE,
    SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING,
    SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE, SERVICE_STOP_PENDING,
    SERVICE_STOPPED, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS, SetServiceStatus,
    StartServiceCtrlDispatcherW,
};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{HSTRING, PWSTR};

use crate::ipc::{self, FromAgent, PairedRow, Request, Response, ToAgent};
use crate::stats::{AgentStats, StatsLayer};
use crate::vault::{DpapiHostKey, Vault};
use crate::{common, install, pipeserve, secure};

pub use crate::trayipc::SERVICE_NAME;

struct SendHandle(SERVICE_STATUS_HANDLE);
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

static STATUS: OnceLock<SendHandle> = OnceLock::new();
static STOPPING: AtomicBool = AtomicBool::new(false);
static WAKE: OnceLock<Arc<Notify>> = OnceLock::new();
static SESSION_CHANGED: AtomicBool = AtomicBool::new(false);

/// 由服务管理器启动时的入口
pub fn main() -> i32 {
    let mut name: Vec<u16> = SERVICE_NAME.encode_utf16().chain([0]).collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    match unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("--service 只能由服务管理器启动（{e}）。安装请用 evershell-host install");
            1
        }
    }
}

fn report(state: SERVICE_STATUS_CURRENT_STATE, exit: u32, wait_hint: Duration) {
    static CHECKPOINT: AtomicU32 = AtomicU32::new(1);
    let Some(h) = STATUS.get() else { return };
    let pending = state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING;
    let st = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE
        } else {
            0
        },
        dwWin32ExitCode: exit,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: if pending {
            CHECKPOINT.fetch_add(1, Ordering::Relaxed)
        } else {
            0
        },
        dwWaitHint: wait_hint.as_millis() as u32,
    };
    unsafe {
        let _ = SetServiceStatus(h.0, &st);
    }
}

unsafe extern "system" fn handler(
    control: u32,
    _event: u32,
    _data: *mut core::ffi::c_void,
    _ctx: *mut core::ffi::c_void,
) -> u32 {
    match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            report(SERVICE_STOP_PENDING, NO_ERROR.0, Duration::from_secs(15));
            STOPPING.store(true, Ordering::Release);
            if let Some(w) = WAKE.get() {
                w.notify_waiters();
            }
            NO_ERROR.0
        }
        SERVICE_CONTROL_SESSIONCHANGE => {
            SESSION_CHANGED.store(true, Ordering::Release);
            NO_ERROR.0
        }
        SERVICE_CONTROL_INTERROGATE => NO_ERROR.0,
        _ => ERROR_CALL_NOT_IMPLEMENTED.0,
    }
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
    let status = match unsafe {
        RegisterServiceCtrlHandlerExW(&HSTRING::from(SERVICE_NAME), Some(handler), None)
    } {
        Ok(s) => s,
        Err(_) => return,
    };
    let _ = STATUS.set(SendHandle(status));
    let _ = WAKE.set(Arc::new(Notify::new()));
    report(SERVICE_START_PENDING, NO_ERROR.0, Duration::from_secs(30));
    // 1066 = ERROR_SERVICE_SPECIFIC_ERROR 之外的通用失败码：服务管理器按恢复策略重启
    let code = match run() {
        Ok(()) => NO_ERROR.0,
        Err(e) => {
            error!("服务启动失败：{e:#}");
            event_log(&format!("服务启动失败：{e:#}"));
            1064 // ERROR_EXCEPTION_IN_SERVICE
        }
    };
    report(SERVICE_STOPPED, code, Duration::ZERO);
}

/// 记一条错误到 Windows 的「应用程序」事件日志。服务启动失败时用：状态目录不可信时我们自己的日志没有地方写
fn event_log(text: &str) {
    use windows::Win32::System::EventLog::{
        DeregisterEventSource, EVENTLOG_ERROR_TYPE, RegisterEventSourceW, ReportEventW,
    };
    let text = HSTRING::from(text);
    unsafe {
        if let Ok(h) = RegisterEventSourceW(None, &HSTRING::from(SERVICE_NAME)) {
            let _ = ReportEventW(h, EVENTLOG_ERROR_TYPE, 0, 1, None, 0, Some(&[windows::core::PCWSTR(text.as_ptr())]), None);
            let _ = DeregisterEventSource(h);
        }
    }
}

/// 当前会话进程，和服务的其余部分共用
struct AgentShared {
    writer: Mutex<Option<File>>,
    stats: Mutex<AgentStats>,
    info: Mutex<Option<(u32, u32, Instant)>>, // (会话, 进程号, 启动时间)
    /// 起好了（报过第一次状态）的会话进程的进程号，0 是没有
    ready: AtomicU32,
    /// 转给会话进程、还在等回答的请求（显示设置、断开时锁屏）
    pending: Mutex<std::collections::HashMap<u64, tokio::sync::oneshot::Sender<hp_control::Response>>>,
    next_id: std::sync::atomic::AtomicU64,
    /// 接到屏幕上的桌面由谁锁
    guard: hp_host::Guard,
}

impl AgentShared {
    /// `dir`：状态目录
    fn new(dir: std::path::PathBuf) -> Self {
        Self {
            writer: Mutex::default(),
            stats: Mutex::default(),
            info: Mutex::default(),
            ready: AtomicU32::default(),
            pending: Mutex::default(),
            next_id: Default::default(),
            guard: hp_host::Guard::open(dir),
        }
    }

    /// 起好了的会话进程在哪个会话里
    fn ready_session(&self) -> Option<u32> {
        let (session, pid, _) = (*self.info.lock().unwrap())?;
        (self.ready.load(Ordering::Acquire) == pid).then_some(session)
    }

    fn send(&self, msg: &ToAgent) {
        let mut w = self.writer.lock().unwrap();
        if let Some(f) = w.as_mut()
            && ipc::write_frame(f, msg).is_err()
        {
            *w = None;
        }
    }
}

fn run() -> Result<()> {
    let dir = secure::state_dir()?;
    // 里面的已配对列表决定谁能控制这台电脑：先核对目录是不是安装时建的那个，不是就不启动（这时日志也不往里写，
    // 只记进 Windows 的事件日志）。一直占着它，直到服务停止
    let _held = crate::statedir::Place::system()?.hold()?;
    let service_stats: crate::stats::Shared = Arc::default();
    crate::logging::init(&dir.join("logs"), "service.log", false, Some(StatsLayer(service_stats.clone())))
        .context("无法打开日志")?;
    info!(version = hp_host::PROGRAM_VERSION, "服务启动");
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("无法创建异步运行时")?;
    let agent = Arc::new(AgentShared::new(dir.clone()));
    let r = rt.block_on(serve(Vault { dir }, service_stats, agent.clone()));
    if let Err(e) = &r {
        error!("服务退出：{e:#}");
        // 没能启动（例如端口被占）：上次留下的、没锁的桌面这一次也没有会话进程来锁，服务自己断开它
        agent.guard.rescue(&Screen(agent.clone()));
    }
    rt.shutdown_timeout(Duration::from_secs(5));
    info!("服务已停止");
    r
}

async fn serve(vault: Vault, service_stats: crate::stats::Shared, agent: Arc<AgentShared>) -> Result<()> {
    let config = vault.config()?;
    let paired = Arc::new(hp_host::FilePairedStore::open(
        vault.path("paired.json"),
        hp_host::paired::DEFAULT_LIMIT,
    )?);
    let mut cfg = HostConfig::new(
        vault.certificate()?,
        common::LazyWindowsAuth::factory(),
        paired,
        Arc::new(DpapiHostKey(vault.path("identity.bin"))),
    );
    cfg.listen = (std::net::Ipv6Addr::UNSPECIFIED, config.port).into();
    cfg.server_key = Some(vault.server_key()?);
    // 控制通道的处理函数要用到 HostCore（撤销）和会话进程：起来以后再放进去
    let core_cell: Arc<OnceLock<Arc<HostCore>>> = Arc::default();
    cfg.control = Some(control_handler(core_cell.clone(), agent.clone()));
    let core = Arc::new(HostCore::start(cfg).context("无法启动内嵌中继")?);
    let _ = core_cell.set(core.clone());
    info!(port = core.local_addr().port(), paired = core.paired().len(), "内嵌中继和登记服务已启动");
    report(SERVICE_RUNNING, NO_ERROR.0, Duration::ZERO);
    // 已经有人登录的会话里还没有图标程序的（刚安装、刚升级）：以该用户的身份拉起来（见 tray_launch.rs）
    crate::tray_launch::spawn();

    let hello = {
        let core = core.clone();
        let actions = config.device_actions.clone();
        Arc::new(move || hello(&core, &actions)) as Arc<dyn Fn() -> ToAgent + Send + Sync>
    };
    {
        let agent = agent.clone();
        std::thread::Builder::new()
            .name("evershell-guard".into())
            .spawn(move || guard_desktop(&agent, &agent.guard))
            .context("无法创建线程")?;
    }
    let sup = {
        let agent = agent.clone();
        tokio::task::spawn_blocking(move || supervise(&agent, &*hello))
    };

    // 登记成功一台，就把新列表推给会话进程
    let mut enrolled = core.subscribe_enrolled();
    let gate = core.gate();
    let agent2 = agent.clone();
    let push = tokio::spawn(async move {
        while enrolled.recv().await.is_ok() {
            agent2.send(&ToAgent::Paired(keys(&gate)));
        }
    });

    // 防火墙规则自检（PowerShell 要几秒，放在会话进程启动之后、不挡它）：缺了只记日志（不自己加，免得服务悄悄改防火墙），
    // status 里能看到
    let exe = std::env::current_exe()?;
    let port = config.port;
    tokio::spawn(async move {
        let fw = tokio::task::spawn_blocking(move || install::firewall_check(port, &exe))
            .await
            .unwrap_or_else(|_| "无法检查".into());
        if fw != "齐全" {
            warn!(firewall = %fw, "防火墙规则不齐全，外面可能连不进来；重新执行 evershell-host install 可以补上");
        }
    });

    let control = tokio::spawn(control_server(core.clone(), agent.clone(), service_stats, config.port));
    let tray = tokio::spawn(tray_server(core.clone(), agent.clone()));
    let wake = WAKE.get().cloned().unwrap_or_default();
    while !STOPPING.load(Ordering::Acquire) {
        let _ = tokio::time::timeout(Duration::from_secs(1), wake.notified()).await;
    }
    info!("服务正在停止");
    control.abort();
    tray.abort();
    push.abort();
    let _ = sup.await;
    if let Ok(core) = Arc::try_unwrap(core) {
        core.shutdown().await;
    }
    Ok(())
}

fn keys(gate: &PairedGate) -> Vec<String> {
    gate.store()
        .list()
        .iter()
        .map(|e| airhand_link::secure::hex(&e.key))
        .collect()
}

fn hello(core: &HostCore, actions: &[String]) -> ToAgent {
    let cred = core.credential();
    let gate = core.gate();
    ToAgent::Hello {
        port: core.local_addr().port(),
        fingerprint: core.fingerprint().to_string(),
        credential_code: cred.code,
        credential_secret: airhand_link::secure::hex(&cred.secret),
        identity: airhand_link::secure::hex(airhand_link::host::Gate::identity(&*gate).private()),
        paired: keys(&gate),
        device_actions: actions.to_vec(),
        // 由 spawn_agent 按它所在的会话填
        unattended: false,
    }
}

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
unsafe impl Send for Owned {}

struct Agent {
    process: Owned,
    session: u32,
    started: Instant,
}

impl Agent {
    fn exited(&self) -> bool {
        unsafe { WaitForSingleObject(self.process.0, 0) == WAIT_OBJECT_0 }
    }

    /// 关掉给它的管道（它读到结束就退出），等 5 秒，还不退出就强制结束
    fn stop(self, shared: &AgentShared) {
        *shared.writer.lock().unwrap() = None;
        unsafe {
            if WaitForSingleObject(self.process.0, 5000) != WAIT_OBJECT_0 {
                warn!("会话进程没有按时退出，强制结束");
                let _ = TerminateProcess(self.process.0, 1);
                WaitForSingleObject(self.process.0, 2000);
            }
        }
        *shared.info.lock().unwrap() = None;
    }
}

const NO_SESSION: u32 = 0xFFFF_FFFF;

fn supervise(shared: &Arc<AgentShared>, hello: &(dyn Fn() -> ToAgent + Send + Sync)) {
    let mut agent: Option<Agent> = None;
    let mut backoff = Duration::from_secs(1);
    let mut next_try = Instant::now();
    loop {
        if STOPPING.load(Ordering::Acquire) {
            break;
        }
        let _ = SESSION_CHANGED.swap(false, Ordering::AcqRel);
        // 0xFFFFFFFF：正在切换会话；会话 0 没有桌面
        let console = unsafe { WTSGetActiveConsoleSessionId() };
        if let Some(a) = &agent {
            if a.exited() {
                let ran = a.started.elapsed();
                warn!(session = a.session, secs = ran.as_secs(), "会话进程退出了");
                if ran > Duration::from_secs(60) {
                    backoff = Duration::from_secs(1);
                }
                next_try = Instant::now() + backoff;
                backoff = (backoff * 2).min(Duration::from_secs(30));
                *shared.writer.lock().unwrap() = None;
                *shared.info.lock().unwrap() = None;
                agent = None;
            } else if console != NO_SESSION && console != 0 && a.session != console {
                info!(from = a.session, to = console, "控制台会话变了，把会话进程挪过去");
                if let Some(a) = agent.take() {
                    a.stop(shared);
                }
                next_try = Instant::now();
            }
        }
        if agent.is_none() && console != NO_SESSION && console != 0 && Instant::now() >= next_try {
            match spawn_agent(console, shared, hello) {
                Ok(a) => {
                    info!(session = console, "会话进程已启动");
                    agent = Some(a);
                }
                Err(e) => {
                    warn!(session = console, "无法启动会话进程：{e:#}");
                    next_try = Instant::now() + backoff;
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                }
            }
        }
        match &agent {
            Some(a) => unsafe {
                WaitForSingleObject(a.process.0, 500);
            },
            None => std::thread::sleep(Duration::from_millis(500)),
        }
    }
    // 从这里起不再接受新的接管；已经接过来、还没有着落的，服务自己断开它。断不开时下面停会话进程，它退出之前还会锁一次
    shared.guard.stop(&Screen(shared.clone()));
    if let Some(a) = agent {
        info!("停止会话进程");
        a.stop(shared);
    }
}

/// 接管以后的兜底（hp-host 的 `Guard`）要的系统接口，和会话进程那一头
struct Screen(Arc<AgentShared>);

impl hp_host::guard::Desktop for Screen {
    fn console(&self) -> Option<u32> {
        let c = unsafe { WTSGetActiveConsoleSessionId() };
        (c != NO_SESSION && c != 0).then_some(c)
    }
    fn locked(&self, session: u32) -> Option<bool> {
        crate::handover::locked(session)
    }
    fn logon_time(&self, session: u32) -> Option<i64> {
        crate::handover::logon_time(session)
    }
    fn agent(&self) -> Option<(u32, bool)> {
        let session = self.0.ready_session()?;
        Some((session, self.0.stats.lock().unwrap().attended))
    }
    fn ask_lock(&self) {
        self.tell(ToAgent::NobodyCame);
    }
    fn stop_waiting(&self) {
        self.tell(ToAgent::StopWaiting);
    }
    fn disconnect(&self, session: u32) -> Result<(), String> {
        crate::handover::disconnect(session)
    }
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn unix_now(&self) -> u64 {
        common::unix_now()
    }
    /// 只在服务停止时用：每次都告诉服务管理器还在停，不然它会当作卡住了
    fn pause(&self, d: Duration) {
        report(SERVICE_STOP_PENDING, NO_ERROR.0, Duration::from_secs(15));
        std::thread::sleep(d);
    }
}

impl Screen {
    /// 另起线程发：会话进程卡住、不读管道时写会一直等，不能把看着桌面的线程拖住
    fn tell(&self, msg: ToAgent) {
        let shared = self.0.clone();
        let _ = std::thread::Builder::new()
            .name("evershell-tell-agent".into())
            .spawn(move || shared.send(&msg));
    }
}

/// 接管以后没有着落的桌面，每半秒看一次。单独一个线程，不受起停会话进程的影响
fn guard_desktop(shared: &Arc<AgentShared>, guard: &hp_host::Guard) {
    let screen = Screen(shared.clone());
    while !STOPPING.load(Ordering::Acquire) {
        guard.watch(&screen);
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// 一条匿名管道：`child` 那一端给会话进程继承，`parent` 那一端留在服务里（不可继承）
fn pipe(child_reads: bool) -> Result<(Owned, Owned)> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: true.into(),
    };
    let (mut r, mut w) = (HANDLE::default(), HANDLE::default());
    unsafe {
        CreatePipe(&mut r, &mut w, Some(&sa), 0).context("CreatePipe")?;
    }
    let (child, parent) = if child_reads {
        (Owned(r), Owned(w))
    } else {
        (Owned(w), Owned(r))
    };
    unsafe {
        SetHandleInformation(parent.0, HANDLE_FLAG_INHERIT.0, Default::default())
            .context("SetHandleInformation")?;
    }
    Ok((child, parent))
}

/// 以系统身份（复制服务自己的令牌，改成目标会话）在 `session` 的 `winsta0\default` 桌面上运行 `--agent`。
/// 它只继承两条管道的句柄（`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`），别的句柄一个都不给
fn spawn_agent(
    session: u32,
    shared: &Arc<AgentShared>,
    hello: &(dyn Fn() -> ToAgent + Send + Sync),
) -> Result<Agent> {
    let (child_in, to_agent) = pipe(true)?;
    let (child_out, from_agent) = pipe(false)?;
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID,
            &mut token,
        )
        .context("OpenProcessToken")?;
        let token = Owned(token);
        let mut primary = HANDLE::default();
        DuplicateTokenEx(token.0, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenPrimary, &mut primary)
            .context("DuplicateTokenEx")?;
        let primary = Owned(primary);
        SetTokenInformation(
            primary.0,
            TokenSessionId,
            &session as *const u32 as *const core::ffi::c_void,
            size_of::<u32>() as u32,
        )
        .context("SetTokenInformation(TokenSessionId)")?;

        let mut size = 0usize;
        let _ = InitializeProcThreadAttributeList(None, 1, None, &mut size);
        let mut attr_buf = vec![0u8; size];
        let attrs = LPPROC_THREAD_ATTRIBUTE_LIST(attr_buf.as_mut_ptr().cast());
        InitializeProcThreadAttributeList(Some(attrs), 1, None, &mut size)
            .context("InitializeProcThreadAttributeList")?;
        let handles = [child_in.0, child_out.0];
        let updated = UpdateProcThreadAttribute(
            attrs,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(handles.as_ptr().cast()),
            size_of_val(&handles),
            None,
            None,
        );
        if let Err(e) = updated {
            DeleteProcThreadAttributeList(attrs);
            return Err(e).context("UpdateProcThreadAttribute");
        }

        let exe = std::env::current_exe()?;
        let dir = exe.parent().context("程序没有上级目录")?.to_path_buf();
        let mut cmd: Vec<u16> = format!("\"{}\" --agent", exe.display())
            .encode_utf16()
            .chain([0])
            .collect();
        let mut desktop: Vec<u16> = "winsta0\\default".encode_utf16().chain([0]).collect();
        let si = STARTUPINFOEXW {
            StartupInfo: STARTUPINFOW {
                cb: size_of::<STARTUPINFOEXW>() as u32,
                lpDesktop: PWSTR(desktop.as_mut_ptr()),
                dwFlags: STARTF_USESTDHANDLES,
                hStdInput: child_in.0,
                hStdOutput: child_out.0,
                hStdError: HANDLE::default(),
                ..Default::default()
            },
            lpAttributeList: attrs,
        };
        let mut pi = PROCESS_INFORMATION::default();
        let created = CreateProcessAsUserW(
            Some(primary.0),
            &HSTRING::from(exe.as_os_str()),
            Some(PWSTR(cmd.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            None,
            &HSTRING::from(dir.as_os_str()),
            &si.StartupInfo,
            &mut pi,
        );
        DeleteProcThreadAttributeList(attrs);
        created.context("CreateProcessAsUser")?;
        let _ = CloseHandle(pi.hThread);
        drop(child_in);
        drop(child_out);

        let mut writer = File::from_raw_handle(to_agent.0.0);
        std::mem::forget(to_agent);
        let mut first = hello();
        if let ToAgent::Hello { unattended, .. } = &mut first {
            *unattended = shared.guard.waiting(session);
        }
        ipc::write_frame(&mut writer, &first).context("无法把启动信息交给会话进程")?;
        *shared.writer.lock().unwrap() = Some(writer);
        *shared.info.lock().unwrap() = Some((session, pi.dwProcessId, Instant::now()));
        *shared.stats.lock().unwrap() = AgentStats::default();
        shared.ready.store(0, Ordering::Release);
        let pid = pi.dwProcessId;

        // 会话进程的回报
        let mut reader = File::from_raw_handle(from_agent.0.0);
        std::mem::forget(from_agent);
        let s = shared.clone();
        std::thread::Builder::new()
            .name("evershell-agent-status".into())
            .spawn(move || {
                while let Ok(m) = ipc::read_frame::<FromAgent>(&mut reader) {
                    match m {
                        FromAgent::Status(st) => {
                            s.ready.store(pid, Ordering::Release);
                            let mut cur = s.stats.lock().unwrap();
                            // 只看「刚说了锁不锁」这一下：接管之前说过的不算
                            if st.settled && !cur.settled {
                                s.guard.settled(session);
                            }
                            // 「谁在控制本机」变了：记一笔（图标程序的变色就是跟着它）
                            if cur.active != st.active {
                                info!(
                                    count = st.active.len(),
                                    keys = ?st.active.iter().map(|k| k.get(..8).unwrap_or("")).collect::<Vec<_>>(),
                                    "正在控制本机的设备变了"
                                );
                            }
                            *cur = st;
                        }
                        FromAgent::DisplayReply { id, response } => {
                            if let Some(tx) = s.pending.lock().unwrap().remove(&id) {
                                let _ = tx.send(response);
                            }
                        }
                    }
                }
            })
            .ok();
        Ok(Agent {
            process: Owned(pi.hProcess),
            session,
            started: Instant::now(),
        })
    }
}

/// 控制通道（hp-control）的请求：状态、撤销、交接在服务里答，其余（显示设置、断开时锁屏）转给会话进程
fn control_handler(core: Arc<OnceLock<Arc<HostCore>>>, agent: Arc<AgentShared>) -> hp_host::ControlHandler {
    use hp_control::{Request, Response, codes};
    let desk: Arc<hp_host::handover::Desk> = Arc::default();
    Arc::new(move |hp_host::Caller { key, conn }, req| {
        let (core, agent, desk) = (core.clone(), agent.clone(), desk.clone());
        Box::pin(async move {
            let Some(core) = core.get().cloned() else {
                return Response::error(codes::UNAVAILABLE, "服务还没准备好");
            };
            let hex = airhand_link::secure::hex(&key);
            match req {
                Request::Status => Response::Status {
                    program_version: hp_host::PROGRAM_VERSION.into(),
                    airhand_version: hp_enroll::AIRHAND_VERSION.into(),
                    session_active: agent.stats.lock().unwrap().active.contains(&hex),
                    features: Response::all_features(),
                },
                Request::RevokeSelf => match core.revoke(&key) {
                    Ok(_) => {
                        agent.send(&ToAgent::Revoke(hex));
                        warn!(key = %common::short(&key), "主控端撤销了自己的授权");
                        Response::Done
                    }
                    Err(e) => Response::error(codes::FAILED, e.to_string()),
                },
                Request::HandOver { token } => hand_over(core, agent, &desk, key, token).await,
                request => {
                    let id = agent.next_id.fetch_add(1, Ordering::Relaxed);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    agent.pending.lock().unwrap().insert(id, tx);
                    if agent.writer.lock().unwrap().is_none() {
                        agent.pending.lock().unwrap().remove(&id);
                        return Response::error(codes::UNAVAILABLE, "会话进程没有在运行");
                    }
                    agent.send(&ToAgent::Display { id, key: hex, conn, request });
                    match tokio::time::timeout(Duration::from_secs(15), rx).await {
                        Ok(Ok(r)) => r,
                        _ => {
                            agent.pending.lock().unwrap().remove(&id);
                            Response::error(codes::UNAVAILABLE, "会话进程没有回答")
                        }
                    }
                }
            }
        })
    })
}

/// 把这台主控端正连着的远程桌面会话接到屏幕上。规则在 hp-host 的 `handover`，系统接口在 handover.rs。
/// 主控端中途走了，这个 future 会被丢掉（见 hp-host 的 `handle_control`）：还没接管的就不接了，已经接了的只再等
/// 一小会儿就锁屏（见 hp-host 的 `HURRY`）
async fn hand_over(
    core: Arc<HostCore>,
    agent: Arc<AgentShared>,
    desk: &Arc<hp_host::handover::Desk>,
    key: [u8; 32],
    token: hp_control::HandoverToken,
) -> hp_control::Response {
    use hp_control::{Response, codes};
    use hp_host::handover::{self, Refusal};

    /// `cancelled`：不要再接管。`gone`：发请求的那条连接断了；超时不算，那时主控端收得到回答，马上会来连
    #[derive(Default)]
    struct OnDrop {
        cancelled: Arc<AtomicBool>,
        gone: Arc<AtomicBool>,
        answered: bool,
    }
    impl Drop for OnDrop {
        fn drop(&mut self) {
            self.cancelled.store(true, Ordering::Release);
            if !self.answered {
                self.gone.store(true, Ordering::Release);
            }
        }
    }

    let who = common::short(&key);
    let result = match desk.begin(&key, Instant::now()) {
        Err(r) => Err(r),
        Ok(ticket) => {
            let mut request = OnDrop::default();
            let (cancelled, gone) = (request.cancelled.clone(), request.gone.clone());
            let (a, b) = (agent.clone(), agent.clone());
            let mut sys = crate::handover::Windows {
                who: who.clone(),
                agent: move || agent.ready_session(),
                watch: move |t: &handover::Target| a.guard.begin(t.session, t.logon_time, gone.clone(), &Screen(a.clone())),
                returned: move |session| b.guard.connect_returned(session, Instant::now()),
            };
            let work = tokio::task::spawn_blocking(move || {
                // 干活的线程拿着名额：这边等不及先回答了，在它做完之前也不接下一个
                let _ticket = ticket;
                let sid = || core.paired().into_iter().find(|e| e.key == key).and_then(|e| e.sid);
                let stop = || cancelled.load(Ordering::Acquire) || STOPPING.load(Ordering::Acquire);
                handover::run(&mut sys, &token, &sid, &stop)
            });
            let result = match tokio::time::timeout(hp_control::HANDOVER_HOST_LIMIT, work).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => Err(Refusal::new(codes::UNAVAILABLE, "处理时出错")),
                Err(_) => Err(Refusal::new(codes::UNAVAILABLE, "超时")),
            };
            request.answered = true;
            result
        }
    };
    match result {
        Ok(t) => {
            info!(key = %who, session = t.session, "已把远程桌面会话接到屏幕上");
            Response::Done
        }
        Err(r) => {
            warn!(key = %who, code = r.code, "没有把远程桌面会话接到屏幕上：{}", r.message);
            r.into()
        }
    }
}

/// 通知区域图标程序的请求（见 trayipc.rs）：只回答当前控制台会话里的人，别的会话的不读它发来的东西
///
/// 管道的访问控制见 pipesec.rs：交互式登录的用户（IU）能连，只能读写数据、不能再建实例。名字被别人占着时持续重试，
/// 连接数、长度、时间都有上限（见 pipeserve.rs）
async fn tray_server(core: Arc<HostCore>, agent: Arc<AgentShared>) {
    use crate::pipesec;
    use crate::trayipc::{self, TrayRequest, TrayResponse};
    let refused = || TrayResponse::Error("只有登录在这台电脑前的用户可以操作".into());
    let o = pipeserve::Options {
        what: "图标程序的管道",
        retry: pipeserve::RETRY,
        max: pipeserve::MAX_CONNECTIONS,
        // 只有一句固定的话，不会编不出来
        refusal: pipeserve::frame(&refused()).unwrap_or_default(),
    };
    let create = |first| pipesec::create(trayipc::TRAY_PIPE, first);
    pipeserve::serve(o, create, at_console, move |mut pipe| {
        let (core, agent) = (core.clone(), agent.clone());
        async move {
            let Ok(req) =
                pipeserve::read_request::<TrayRequest>(&mut pipe, trayipc::MAX_REQUEST, pipeserve::IO_WAIT).await
            else {
                return;
            };
            // 等它说话的这几秒里可能切换了用户：再核对一次
            let resp = if at_console(&pipe) { answer_tray(req, &core, &agent) } else { refused() };
            let _ = pipeserve::write_reply(&mut pipe, &resp, pipeserve::IO_WAIT).await;
        }
    })
    .await;
}

/// 对面的进程在不在当前控制台会话里。取不到会话号、正在切换会话时都不算
fn at_console(pipe: &tokio::net::windows::named_pipe::NamedPipeServer) -> bool {
    use crate::clippipe::os;
    os::accept_session(os::client_session(pipe), unsafe { WTSGetActiveConsoleSessionId() })
}

fn answer_tray(
    req: crate::trayipc::TrayRequest,
    core: &HostCore,
    agent: &AgentShared,
) -> crate::trayipc::TrayResponse {
    use crate::trayipc::{Device, TrayRequest, TrayResponse};
    match req {
        TrayRequest::Status => {
            let active = agent.stats.lock().unwrap().active.clone();
            let paired = core.paired();
            let devices: Vec<Device> = paired
                .iter()
                .map(|e| Device {
                    id: airhand_link::secure::hex(&e.key[..6]),
                    name: e.device.clone(),
                    account: e.account.clone(),
                    enrolled_at: e.enrolled_at,
                })
                .collect();
            let controlling = paired
                .iter()
                .zip(&devices)
                .filter(|(e, _)| active.contains(&airhand_link::secure::hex(&e.key)))
                .map(|(_, d)| d.clone())
                .collect();
            TrayResponse::Status { controlling, devices }
        }
        TrayRequest::Disconnect => {
            agent.send(&ToAgent::KickAll);
            info!("电脑前的人断开了所有会话");
            TrayResponse::Done
        }
        TrayRequest::Revoke(id) => {
            let id = id.to_ascii_lowercase();
            let hit: Vec<[u8; 32]> = core
                .paired()
                .into_iter()
                .filter(|e| id.len() >= 8 && airhand_link::secure::hex(&e.key).starts_with(&id))
                .map(|e| e.key)
                .collect();
            let [key] = hit[..] else {
                return TrayResponse::Error("找不到这台设备".into());
            };
            match core.revoke(&key) {
                Ok(_) => {
                    agent.send(&ToAgent::Revoke(airhand_link::secure::hex(&key)));
                    warn!(key = %common::short(&key), "电脑前的人撤销了一台设备的授权");
                    TrayResponse::Done
                }
                Err(e) => TrayResponse::Error(e.to_string()),
            }
        }
        TrayRequest::Stop => {
            warn!("电脑前的人要求停止被控端");
            STOPPING.store(true, Ordering::Release);
            report(SERVICE_STOP_PENDING, NO_ERROR.0, Duration::from_secs(15));
            if let Some(w) = WAKE.get() {
                w.notify_waiters();
            }
            TrayResponse::Done
        }
    }
}

/// 命令行的 `status`、`paired`、`revoke`。ACL 只许系统和管理员，不用再核对是谁
async fn control_server(
    core: Arc<HostCore>,
    agent: Arc<AgentShared>,
    service_stats: crate::stats::Shared,
    port: u16,
) {
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    let create = |first: bool| -> std::io::Result<NamedPipeServer> {
        let attrs = secure::security_attrs("D:P(A;;GA;;;SY)(A;;GA;;;BA)").map_err(std::io::Error::other)?;
        let mut sa = attrs.attrs;
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(ipc::CONTROL_PIPE, &mut sa as *mut _ as *mut _)
        }
    };
    let o = pipeserve::Options {
        what: "命令行的控制管道",
        retry: pipeserve::RETRY,
        max: pipeserve::MAX_CONNECTIONS,
        refusal: Vec::new(),
    };
    pipeserve::serve(o, create, |_| true, move |mut pipe| {
        let (core, agent, stats) = (core.clone(), agent.clone(), service_stats.clone());
        async move {
            let Ok(req) = pipeserve::read_request::<Request>(&mut pipe, ipc::MAX_REQUEST, pipeserve::IO_WAIT).await
            else {
                return;
            };
            let resp = answer(req, &core, &agent, &stats, port).await;
            let _ = pipeserve::write_reply(&mut pipe, &resp, pipeserve::IO_WAIT).await;
        }
    })
    .await;
}

async fn answer(
    req: Request,
    core: &HostCore,
    agent: &AgentShared,
    service_stats: &crate::stats::Shared,
    port: u16,
) -> Response {
    match req {
        Request::Paired => Response::Paired(
            core.paired()
                .into_iter()
                .map(|e| PairedRow {
                    device: e.device,
                    account: e.account,
                    enrolled_at: e.enrolled_at,
                    key_prefix: airhand_link::secure::hex(&e.key[..6]),
                })
                .collect(),
        ),
        Request::Revoke(which) => {
            let all = core.paired();
            let which = which.trim().to_ascii_lowercase();
            let targets: Vec<[u8; 32]> = if which == "all" {
                all.iter().map(|e| e.key).collect()
            } else if which.len() < 8 || !which.chars().all(|c| c.is_ascii_hexdigit()) {
                return Response::Error("公钥前缀至少要 8 位十六进制，或者写 all".into());
            } else {
                let m: Vec<[u8; 32]> = all
                    .iter()
                    .filter(|e| airhand_link::secure::hex(&e.key).starts_with(&which))
                    .map(|e| e.key)
                    .collect();
                if m.len() > 1 {
                    return Response::Error("这个前缀对应不止一台主控端，请多写几位".into());
                }
                m
            };
            let mut done = Vec::new();
            for k in targets {
                match core.revoke(&k) {
                    Ok(true) => {
                        agent.send(&ToAgent::Revoke(airhand_link::secure::hex(&k)));
                        warn!(key = %common::short(&k), "按命令行的要求撤销了一台主控端");
                        done.push(airhand_link::secure::hex(&k[..6]));
                    }
                    Ok(false) => {}
                    Err(e) => return Response::Error(format!("撤销失败：{e}")),
                }
            }
            Response::Revoked(done)
        }
        Request::Status => {
            let exe = std::env::current_exe().unwrap_or_default();
            let fw = tokio::task::spawn_blocking(move || install::firewall_check(port, &exe))
                .await
                .unwrap_or_else(|_| "无法检查".into());
            let st = agent.stats.lock().unwrap().clone();
            let info = *agent.info.lock().unwrap();
            let mut v = vec![
                ("服务进程".into(), format!("运行中（进程号 {}）", std::process::id())),
                ("监听".into(), format!("UDP {}", core.local_addr())),
                ("中继证书指纹".into(), core.fingerprint().to_string()),
                (
                    "会话进程".into(),
                    match info {
                        Some((s, pid, t)) => format!(
                            "运行中（会话 {s}，进程号 {pid}，已运行 {} 秒）",
                            t.elapsed().as_secs()
                        ),
                        None => "未运行".into(),
                    },
                ),
                ("已配对设备".into(), core.paired().len().to_string()),
                ("正在进行的会话".into(), st.sessions.to_string()),
                (
                    "正在控制本机".into(),
                    if st.active.is_empty() {
                        "无".into()
                    } else {
                        core.paired()
                            .into_iter()
                            .filter(|e| st.active.contains(&airhand_link::secure::hex(&e.key)))
                            .map(|e| e.device)
                            .collect::<Vec<_>>()
                            .join("、")
                    },
                ),
                ("编码器".into(), st.encoder.clone().unwrap_or_else(|| "（还没有会话用过）".into())),
                ("采集方式".into(), st.capture.clone().unwrap_or_else(|| "（还没有会话用过）".into())),
                ("防火墙规则".into(), fw),
                ("Ctrl+Alt+Del".into(), install::sas_status()),
            ];
            let last = [st.last_error.clone(), service_stats.lock().ok().and_then(|s| s.last_error.clone())];
            v.push((
                "最近一次错误".into(),
                last.into_iter().flatten().collect::<Vec<_>>().join(" | ").chars().take(600).collect::<String>(),
            ));
            if v.last().is_some_and(|(_, x)| x.is_empty()) {
                v.last_mut().unwrap().1 = "无".into();
            }
            Response::Status(v)
        }
    }
}
