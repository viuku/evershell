//! `--run`（开发模式）和 `--agent`（服务启动的会话进程）共用的部分：会话循环、Windows 验证器、几个小工具。

use std::sync::Arc;
use std::time::Instant;

use airhand_link::LinkConfig;
use airhand_link::ServerState;
use airhand_link::host::{HostCmd, HostEvents, Incoming};
use airhand_proto::signal::Reclaim;
use hp_enroll::{AuthFailure, Authenticator, Step};
use hp_host::Sessions;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::shim::gate::DesktopGate;

/// 会话进程这一侧：带固定凭据连本机回环上的内嵌中继，一直连着（断了自动重连），每个会话交给上游的
/// `host::session::run`。会话和撤销信号放进同一个 `select!`：主控端被撤销时会话的 future 被丢掉（连接随之断开）
pub async fn session_loop(
    link: Arc<LinkConfig>,
    reclaim: Reclaim,
    gate: Arc<DesktopGate>,
    sessions: Arc<Sessions>,
) {
    // 本机用户的命令（踢人、换控制码）：内嵌中继的固定凭据下不能用（见 crates/hp-relay），不发
    let (_cmds_tx, cmds) = mpsc::unbounded_channel::<HostCmd>();
    airhand_link::host::run(
        link,
        false,
        Some(reclaim),
        Arc::new(Events),
        move |inc: Incoming| {
            let gate = gate.clone();
            let sessions = sessions.clone();
            async move {
                let session_id = inc.session_id;
                info!(
                    session_id,
                    idle_secs = idle_secs(),
                    display = crate::wake::display_state(),
                    "收到会话请求"
                );
                // 叫醒显示器（见 wake.rs），不等它：会话同时开始
                tokio::task::spawn_blocking(crate::wake::wake);
                let revoked = sessions.begin(session_id);
                // 会话的任务被中止（和内嵌中继的连接断了）时下面的代码跑不完：靠它收尾
                let _ended = Ended { session_id, gate: gate.clone() };
                let began = Instant::now();
                tokio::select! {
                    result = crate::host::session::run(inc, gate) => {
                        info!(session_id, secs = began.elapsed().as_secs(), ok = result.is_ok(), "会话结束");
                        if let Err(e) = result {
                            info!(session_id, "会话结束的原因：{e:#}");
                        }
                    }
                    () = revoked.wait() => {
                        warn!(session_id, "主控端的配对已被撤销，结束会话");
                    }
                }
            }
        },
        cmds,
    )
    .await;
}

/// 丢掉时报告会话结束（见 [`DesktopGate::ended`]）
struct Ended {
    session_id: u64,
    gate: Arc<DesktopGate>,
}

impl Drop for Ended {
    fn drop(&mut self) {
        self.gate.ended(self.session_id);
    }
}

/// 会话进程向中继登记的状态。不记控制码、密钥
struct Events;

impl HostEvents for Events {
    fn server(&self, state: ServerState) {
        match state {
            ServerState::Connected => info!("已向内嵌中继登记"),
            ServerState::Connecting => {}
            ServerState::Disconnected { reason } => warn!(?reason, "和内嵌中继的连接断开"),
        }
    }
    async fn registered(&self, _code: Reclaim, _changed: bool) {}
    async fn released(&self) {}
    fn ended(&self, session_id: u64) {
        info!(session_id, "中继报告会话结束");
    }
    fn offline(&self) {}
}

/// 每条登记连接一个 Windows 验证器，第一次用到时才建（建不了就当作系统接口出错，对方收到「暂时无法完成」）
pub struct LazyWindowsAuth(Option<hp_enroll::windows::WindowsAuthenticator>);

impl LazyWindowsAuth {
    pub fn factory() -> hp_host::AuthenticatorFactory {
        Arc::new(|| Box::new(LazyWindowsAuth(None)) as Box<dyn Authenticator>)
    }
}

impl Authenticator for LazyWindowsAuth {
    fn step(&mut self, input: &[u8]) -> Result<Step, AuthFailure> {
        if self.0.is_none() {
            self.0 = Some(hp_enroll::windows::WindowsAuthenticator::new()?);
        }
        self.0.as_mut().expect("刚建好").step(input)
    }
}

/// 公钥的前 4 字节（日志里用，不写全文）
pub fn short(key: &[u8; 32]) -> String {
    airhand_link::secure::hex(&key[..4])
}

pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// 本机多久没有键鼠输入（秒）
pub fn idle_secs() -> u64 {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        if !GetLastInputInfo(&mut info).as_bool() {
            return 0;
        }
        u64::from(GetTickCount().wrapping_sub(info.dwTime)) / 1000
    }
}

/// 照上游：每显示器 DPI 感知
pub fn enable_dpi_awareness() {
    use windows::Win32::UI::HiDpi::{
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
    };
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// 会话进程开工前的准备（`--run` 和 `--agent` 一样）
pub fn prepare_capture() {
    enable_dpi_awareness();
    // 双显卡电脑上桌面复制要找对显卡：在用到 DXGI 之前（照上游 --agent 的做法）
    crate::host::capture::ignore_gpu_preference();
    crate::host::clock::init();
    crate::wake::start_monitor();
}

/// 命名的互斥体：同名的已经有了就返回 `None`。只给开发模式（`--run`）用：同一个会话里的程序都能先占住这个名字，
/// 服务和会话进程不能靠它（见 agent.rs）
pub fn single_instance(name: &str) -> Option<Instance> {
    use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::core::HSTRING;
    unsafe {
        let h = CreateMutexW(None, true, &HSTRING::from(name)).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = windows::Win32::Foundation::CloseHandle(h);
            return None;
        }
        Some(Instance(h))
    }
}

pub struct Instance(windows::Win32::Foundation::HANDLE);

impl Drop for Instance {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// 设备名、账户名用的「本机」（自测和日志不写电脑名）
pub fn link_config(port: u16, fingerprint: &str) -> anyhow::Result<Arc<LinkConfig>> {
    let relay = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    let (hostname, os) = crate::sysinfo::host_identity();
    Ok(Arc::new(LinkConfig::new(
        relay.to_string(),
        fingerprint,
        hostname,
        os,
    )?))
}
