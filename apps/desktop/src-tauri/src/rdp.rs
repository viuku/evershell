//! 远程桌面（docs/specs/remote-desktop.md）：开 TCP、做 TLS，交给 `rdp-core` 跑协议，再包成 Tauri 命令。
//! 参数、回复、推送的格式和 apps/desktop/src/tauri-backend.ts 的远程桌面部分对应。
//!
//! - TLS 用 rustls（只开 ring），配置来自 `rdp_core::tls::client_config()`：证书链不按证书机构验，
//!   改由 rdp-core 在发出密码之前比对指纹；握手签名照常验，拿着公开证书的冒充者握手就失败。
//!   不用 ironrdp-tls（原因见 docs/handbook/pitfalls.md）。
//! - 每个会话一个任务跑 `rdp_core::run`，界面的指令经无界队列按到达顺序送进去（前端已经把 invoke 串成一条链）；
//!   回执也走这条队列，rdp-core 在等网络时照样收指令，不会互等。
//! - 密码只在连接参数里，进来就包成 `Zeroizing`，不进日志、报错和推送；参数类型不实现 Debug。
//!
//! 会话管理（[`RdpManager`]）不依赖 Tauri 的窗口，可以单独测试（tests/rdp.rs）。

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ironrdp_tokio::{TokioFramed, TokioStream};
use rdp_core::{
    CertCheck, Command, ConnectError, DriveError, DriveEvent, DriveFiles, Event, Exit, ExitKind, InputEvent, Pointer, Stats,
    TlsUpgrade, Upgraded,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{State, WebviewWindow};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls::ProtocolVersion;
use tokio_rustls::rustls::pki_types::ServerName;
use zeroize::Zeroizing;

use crate::outlet::{self, Outlet, Outlets};
use crate::transfer::RecentKeys;

/// 协商、TLS、NLA、能力交换合起来最多等多久（TCP 那一步另有时限，见 ssh_core::connect_tcp）
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 用户关闭后，给会话这么久发断开请求；服务器不收数据时写会卡住，到时直接丢掉连接
const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// 告诉服务器的本机名（Windows 的会话信息里看得到）。不用 Mac 的电脑名，免得把它带到服务器上
const CLIENT_NAME: &str = "EverShell";
/// 按下 Win+R 后最多等这么久看「运行」窗口出现
const RUN_DIALOG_WAIT: Duration = Duration::from_millis(3000);
/// 等窗口出现时隔多久看一次画面
const RUN_DIALOG_POLL: Duration = Duration::from_millis(250);
/// 两次看画面之间隔多久判断画面是否稳定
const RUN_DIALOG_SETTLE: Duration = Duration::from_millis(300);
/// 「运行」窗口固定出现在画面左下角。100% 缩放时看左下角这么大一块，缩放比例更大时按比例放大
const RUN_DIALOG_AREA: (u32, u32) = (520, 320);
/// 按下 Win+R 后左下角至少变这么多（百分比）才算窗口打开了。2026-12-18 真机上打开时变 18%～37%，没打开几乎不变
const RUN_DIALOG_OPENED: u32 = 8;
/// 前后两次看左下角变化不超过这么多（百分比）才算画面稳定：在播放视频、动画时分不清是不是「运行」窗口
const RUN_DIALOG_STABLE: u32 = 2;
/// 取一次画面摘要最多等这么久
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// 命令键入完、按回车之前再等一会儿（文字是一批键盘事件，Windows 按顺序处理，这里只是留余量）
const RUN_BEFORE_ENTER: Duration = Duration::from_millis(500);
/// 以键盘方式输入文字时，每批之间停多久。一批 20 个按键事件，Windows 卡住 0.2 秒以内也不会把缓冲区写满
const TYPE_BATCH_GAP: Duration = Duration::from_millis(50);
/// 「运行」窗口最多能输入的字符数（UTF-16 单元，MAX_PATH − 1）
const RUN_COMMAND_MAX: usize = 259;

/// 推给界面的原始字节，首字节区分种类：画面 `[1][x][y][w][h][RGBA…]`（u16 小端），
/// 声音 `[2][采样率 u32 小端][声道数 u8][PCM i16 小端…]`
const FRAME: u8 = 1;
const AUDIO: u8 = 2;
const FRAME_HEADER: usize = 9;
const AUDIO_HEADER: usize = 6;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("会话不存在或已关闭")]
    NotFound,
    #[error("无法放入虚拟盘：{0}")]
    Drive(#[from] DriveError),
    #[error("无法输入命令：命令为空")]
    EmptyCommand,
    #[error("无法输入命令：超过「运行」窗口的 259 个字符上限")]
    CommandTooLong,
    #[error("无法输入命令：命令中不能包含换行等控制字符")]
    CommandControlChar,
    #[error("未检测到「运行」窗口，未输入任何内容。可能的原因：有全屏程序、屏幕已锁定，或「运行」窗口已被禁用。")]
    RunDialogNotOpened,
    #[error("无法输入命令：远程桌面画面左下角一直在变化，无法确认「运行」窗口是否打开，未输入任何内容。请关闭全屏程序或正在播放的视频后重试")]
    ScreenBusy,
}

/// 虚拟盘报给宿主的事（还没有界面，暂只在后端内部用，见 [`RdpManager::drive_share`]）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DriveUpdate {
    /// Windows 接受了，`\\tsclient\EverShell` 可以用了
    Accepted,
    /// Windows 拒绝了驱动器重定向（组策略或远程桌面设置关掉了），盘已撤掉
    Rejected,
    /// 这次连接没开虚拟盘通道
    Unavailable,
    /// 进度文件的内容，已按不可信文字清洗（rdp_core::drive::progress_lines）
    Progress { lines: Vec<String> },
}

/// 收虚拟盘消息的回调
type DriveSink = Arc<dyn Fn(DriveUpdate) + Send + Sync>;
/// 会话任务和 [`RdpManager`] 共用：有值时虚拟盘的事交给它，没有就丢掉（不推给界面）
type DriveSlot = Arc<Mutex<Option<DriveSink>>>;
/// 等画面摘要的（[`Command::Probe`]），键是请求编号
type ProbeSlot = Arc<Mutex<HashMap<u64, oneshot::Sender<Vec<u8>>>>>;
/// 桌面现在的宽、高和缩放比例（百分比），看「运行」窗口时按它定区域
type SizeSlot = Arc<Mutex<(u16, u16, u32)>>;

/// rdp_connect 的参数（camelCase）。域为空时界面传 null；`trust_once` 是界面 `rdpCertLine` 生成的一整行
/// （「仅本次接受」），只在这次连接里当作已记录；`scale` 是 Windows 的缩放（百分比）；`video` 允许服务器用 H.264 发画面。
/// 不实现 Debug：里面有密码
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectOpts {
    host: String,
    port: u16,
    user: String,
    password: String,
    domain: Option<String>,
    width: u16,
    height: u16,
    scale: u32,
    pub video: bool,
    clipboard: bool,
    audio: bool,
    known_hosts: String,
    trust_once: Option<String>,
}

/// rdp_connect 的回复（camelCase）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectReply {
    pub id: String,
    /// `SHA256:` 开头
    pub fingerprint: String,
    /// 证书上的名字，已清洗
    pub subject: String,
    /// 证书到期日 `YYYY-MM-DD`
    pub not_after: Option<String>,
    /// 如 `TLS 1.3`
    pub tls_version: String,
    /// 经过了网络级别身份验证（NLA）
    pub nla: bool,
    /// 服务器定下的桌面大小
    pub width: u16,
    pub height: u16,
}

/// rdp_connect 失败。界面按 `kind` 分（tauri-backend.ts 的 rdpConnectError）：
/// `cert` 证书没通过（此时还没发出密码），`auth` 用户名或密码不对，`message` 其他（文字直接给用户看）
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RdpConnectError {
    Cert {
        check: CertProblem,
        fingerprint: String,
        subject: String,
        not_after: Option<String>,
        /// changed 时记录里原证书的到期日
        recorded_not_after: Option<String>,
    },
    Auth,
    Message {
        message: String,
    },
}

/// 证书没通过的两种情况：没记过这台、记过但变了
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CertProblem {
    Unknown,
    Changed,
}

impl RdpConnectError {
    fn message(text: impl Into<String>) -> Self {
        Self::Message { message: text.into() }
    }

    fn cancelled() -> Self {
        Self::message("连接已取消")
    }
}

impl From<ConnectError> for RdpConnectError {
    fn from(e: ConnectError) -> Self {
        match e {
            ConnectError::Cert { check, info } => {
                let (check, recorded_not_after) = match check {
                    CertCheck::Unknown => (CertProblem::Unknown, None),
                    CertCheck::Changed { recorded_not_after } => (CertProblem::Changed, recorded_not_after),
                    // rdp-core 只在没通过时报 Cert，不会走到这里
                    CertCheck::Trusted => return Self::message("连接失败：证书校验状态不正确"),
                };
                Self::Cert {
                    check,
                    fingerprint: info.fingerprint,
                    subject: info.subject,
                    not_after: info.not_after,
                    recorded_not_after,
                }
            }
            ConnectError::Auth => Self::Auth,
            ConnectError::Network(message) | ConnectError::Protocol(message) => Self::Message { message },
        }
    }
}

/// rdp_stats 的回复（camelCase）：连上以来的累计数，界面隔一秒取一次算速率
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpStats {
    pub bytes: u64,
    pub frames: u64,
    pub video_frames: u64,
    /// 网络往返时间；系统给不出时为 None
    pub latency_ms: Option<u32>,
}

/// 这条 TCP 连接的往返时间，问系统要：RDP 自己的测量由服务器发起，Windows 默认不开。
/// 拿着套接字的一个副本，所以必须和会话一起丢掉，不然连接关不掉
struct Latency(#[cfg(target_os = "macos")] Option<std::os::fd::OwnedFd>);

#[cfg(target_os = "macos")]
impl Latency {
    fn of(tcp: &TcpStream) -> Self {
        use std::os::fd::AsFd as _;
        Self(tcp.as_fd().try_clone_to_owned().ok())
    }

    fn millis(&self) -> Option<u32> {
        use std::os::fd::AsRawFd as _;
        let fd = self.0.as_ref()?.as_raw_fd();
        // SAFETY: 这个结构体全是整数，全零是合法值
        let mut info: libc::tcp_connection_info = unsafe { std::mem::zeroed() };
        let mut len = size_of::<libc::tcp_connection_info>() as libc::socklen_t;
        // SAFETY: fd 在 self 里还开着；缓冲区是上面的 info，长度如实给出，系统写入不会超过它
        let ok = unsafe { libc::getsockopt(fd, libc::IPPROTO_TCP, libc::TCP_CONNECTION_INFO, (&raw mut info).cast(), &mut len) };
        (ok == 0 && info.tcpi_srtt > 0).then_some(info.tcpi_srtt)
    }
}

#[cfg(not(target_os = "macos"))]
impl Latency {
    fn of(_tcp: &TcpStream) -> Self {
        Self()
    }

    fn millis(&self) -> Option<u32> {
        None
    }
}

/// 系统自带的 H.264 解码器；没有的平台返回 None，不向服务器报支持
fn h264_factory() -> Option<rdp_core::H264Factory> {
    #[cfg(target_os = "macos")]
    return Some(Arc::new(crate::h264::decoder));
    #[cfg(not(target_os = "macos"))]
    None
}

struct Entry {
    commands: mpsc::UnboundedSender<Command>,
    stats: Arc<Stats>,
    latency: Latency,
    /// 用户要关闭了：会话任务据此开始计 [`CLOSE_GRACE`]
    closing: Arc<Notify>,
    drive: DriveSlot,
    typing: Typing,
    probes: ProbeSlot,
    size: SizeSlot,
}

/// 同一个会话一次只输入一段文字，后来的排队，免得两段混在一起
type Typing = Arc<tokio::sync::Mutex<()>>;

/// 分批输入一段文字，每批之间停一下，让 Windows 把键盘缓冲区里的取走（rdp_core::input::type_batches）。
/// 会话关了就停下
async fn type_paced(commands: &mpsc::UnboundedSender<Command>, typing: &Typing, text: &str) -> Result<(), Error> {
    let _turn = typing.lock().await;
    type_batches(commands, text).await
}

/// 同 [`type_paced`]，调用方已经拿着输入的锁
async fn type_batches(commands: &mpsc::UnboundedSender<Command>, text: &str) -> Result<(), Error> {
    for batch in rdp_core::input::type_batches(text) {
        commands.send(Command::TypeText(batch)).map_err(|_| Error::NotFound)?;
        tokio::time::sleep(TYPE_BATCH_GAP).await;
    }
    Ok(())
}

/// 远程桌面的会话表和可取消的连接表（照 `session::SessionManager`）
#[derive(Default)]
pub struct RdpManager {
    sessions: Arc<Mutex<HashMap<String, Entry>>>,
    next_id: AtomicU64,
    /// 正在连接、可以取消的（键由前端给）
    pending: Mutex<HashMap<String, oneshot::Sender<()>>>,
    /// 取消比连接请求先到的（两次 invoke 的到达顺序没有保证）
    cancelled_early: RecentKeys,
}

impl RdpManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// 连接：TCP → 协商 → TLS → 比对证书 → NLA → 能力交换，连上后在后台跑会话。画面、指针、剪贴板、声音、
    /// 退出经 `on_event` 推出（格式见 [`encode`]），退出之后不再有推送。`key` 有值时可以用
    /// [`Self::cancel_connect`] 中途取消。内部会 spawn 任务，必须在 tokio 运行时里调用
    pub async fn connect<F>(&self, key: Option<&str>, opts: RdpConnectOpts, on_event: F) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
    {
        let on_event = Arc::new(on_event);
        let on_exit = on_event.clone();
        self.connect_with(key, opts, move |body| on_event(body), move |body| on_exit(body)).await
    }

    /// 同 [`Self::connect`]，推送经出口 `outlet`（会话事件 push、退出 finish），标签换窗口时能换 Channel（outlet.rs）
    pub async fn connect_outlet(
        &self,
        key: Option<&str>,
        opts: RdpConnectOpts,
        outlet: Arc<Outlet<InvokeResponseBody>>,
    ) -> Result<RdpConnectReply, RdpConnectError> {
        let on_exit = outlet.clone();
        self.connect_with(key, opts, move |body| outlet.push(body), move |body| on_exit.finish(body)).await
    }

    /// 会话事件交给 `on_event`，最后的退出交给 `on_exit`
    async fn connect_with<F, G>(
        &self,
        key: Option<&str>,
        opts: RdpConnectOpts,
        on_event: F,
        on_exit: G,
    ) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
        G: FnOnce(InvokeResponseBody) + Send + 'static,
    {
        let Some(key) = key else {
            return self.open(opts, on_event, on_exit).await;
        };
        if self.cancelled_early.take(key) {
            return Err(RdpConnectError::cancelled());
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(key.to_string(), tx);
        let result = tokio::select! {
            // 连接先完成就以它为准：会话已经在跑了，界面拿到后发现取消了会自己关
            biased;
            r = self.open(opts, on_event, on_exit) => r,
            Ok(()) = rx => Err(RdpConnectError::cancelled()),
        };
        self.pending.lock().unwrap().remove(key);
        result
    }

    /// 取消 `key` 那次连接。已经连上的不管（界面拿到会话后自己关）；还没开始的记下，开始时直接取消
    pub fn cancel_connect(&self, key: &str) {
        match self.pending.lock().unwrap().remove(key) {
            Some(tx) => {
                let _ = tx.send(());
            }
            None => self.cancelled_early.push(key),
        }
    }

    async fn open<F, G>(&self, opts: RdpConnectOpts, on_event: F, on_exit: G) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
        G: FnOnce(InvokeResponseBody) + Send + 'static,
    {
        let RdpConnectOpts { host, port, user, password, domain, width, height, scale, video, clipboard, audio, known_hosts, trust_once } =
            opts;
        let options = rdp_core::Options {
            server_name: host.clone(),
            port,
            user,
            // 从这里起密码只在这一份里，用完清零
            password: Zeroizing::new(password),
            domain: domain.filter(|d| !d.is_empty()),
            width,
            height,
            scale,
            clipboard,
            audio,
            // 通道一直挂着，但不公布任何设备，要装高性能组件时才经 drive_share 公布
            drive: true,
            known_hosts: with_trust_once(known_hosts, trust_once.as_deref()),
            trust_once: None,
            client_name: CLIENT_NAME.into(),
            h264: video.then(h264_factory).flatten(),
        };
        let tcp = ssh_core::connect_tcp(&host, port).await.map_err(|e| RdpConnectError::message(e.to_string()))?;
        let latency = Latency::of(&tcp);
        let tls = Tls(TlsConnector::from(rdp_core::tls::client_config()));
        let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, rdp_core::connect(TokioFramed::new(tcp), tls, options)).await {
            Ok(result) => result?,
            Err(_) => return Err(RdpConnectError::message("连接失败：服务器在 30 秒内未完成加密协商和身份验证")),
        };

        let id = format!("r{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let reply = RdpConnectReply {
            id: id.clone(),
            fingerprint: conn.cert.fingerprint.clone(),
            subject: conn.cert.subject.clone(),
            not_after: conn.cert.not_after.clone(),
            tls_version: conn.tls_version.clone(),
            nla: conn.nla,
            width: conn.width,
            height: conn.height,
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let closing = Arc::new(Notify::new());
        let stats = conn.stats.clone();
        let drive = DriveSlot::default();
        let probes = ProbeSlot::default();
        let size: SizeSlot = Arc::new(Mutex::new((conn.width, conn.height, scale)));
        let entry = Entry {
            commands: tx,
            stats: stats.clone(),
            latency,
            closing: closing.clone(),
            drive: drive.clone(),
            typing: Typing::default(),
            probes: probes.clone(),
            size: size.clone(),
        };
        self.sessions.lock().unwrap().insert(id.clone(), entry);

        // 会话结束后从表里移除，再推 exit：界面收到 exit 以后的调用一律报会话不存在
        let sessions = self.sessions.clone();
        let task_id = id.clone();
        tokio::spawn(async move {
            let commands = futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx));
            let exit = {
                // 虚拟盘的事不推给界面，交给 drive_share 给的回调
                let run = rdp_core::run(conn, commands, |event| match event {
                    Event::Drive(event) => drive_update(&drive, event),
                    // 画面摘要只给等它的 type_run_command，不推给界面
                    Event::Probe { id, summary } => {
                        if let Some(reply) = probes.lock().unwrap().remove(&id) {
                            let _ = reply.send(summary);
                        }
                    }
                    event => {
                        if let Event::Resized { width, height } = event {
                            let mut size = size.lock().unwrap();
                            (size.0, size.1) = (width, height);
                        }
                        on_event(encode(event))
                    }
                });
                until_closed(run, &closing, CLOSE_GRACE).await
            };
            sessions.lock().unwrap().remove(&task_id);
            log::info!(
                "[{task_id}] 远程桌面会话结束：{:?} {:?}；收到 {} 字节，画出 {} 帧，其中 H.264 画面 {}",
                exit.kind,
                exit.message,
                stats.bytes(),
                stats.frames(),
                stats.video_frames()
            );
            on_exit(exit_body(&exit));
        });

        log::info!("[{id}] 远程桌面已连接 {host:?}:{port}");
        Ok(reply)
    }

    /// 界面的键盘、鼠标事件（JSON 同 rdp-core 的 `InputEvent`）。认不出的单个事件丢掉，不连累同一批的其他事件：
    /// 一批里常有松开按键，整批丢了 Windows 那边会以为键一直按着
    pub fn input(&self, id: &str, events: Vec<serde_json::Value>) -> Result<(), Error> {
        self.send(id, Command::Input(parse_input(events)))
    }

    /// 以键盘方式输入一段文字，超过 1000 个字符或为空时推 `typeTextError`。分批发（[`type_paced`]），立即返回
    pub fn type_text(&self, id: &str, text: String) -> Result<(), Error> {
        let (commands, typing) = self.typist(id)?;
        tauri::async_runtime::spawn(async move { type_paced(&commands, &typing, &text).await });
        Ok(())
    }

    fn typist(&self, id: &str) -> Result<(mpsc::UnboundedSender<Command>, Typing), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        Ok((entry.commands.clone(), entry.typing.clone()))
    }

    /// 改远程分辨率和缩放比例（百分比，同连接参数的 `scale`）
    pub fn resize(&self, id: &str, width: u16, height: u16, scale: u32) -> Result<(), Error> {
        if let Some(entry) = self.sessions.lock().unwrap().get(id) {
            entry.size.lock().unwrap().2 = scale;
        }
        self.send(id, Command::Resize { width, height, scale })
    }

    /// 本机剪贴板的新文字
    pub fn clipboard(&self, id: &str, text: String) -> Result<(), Error> {
        self.send(id, Command::Clipboard(text))
    }

    /// 界面画完了这么多字节的画面
    pub fn ack(&self, id: &str, bytes: usize) -> Result<(), Error> {
        self.send(id, Command::Ack(bytes))
    }

    /// 性能信息用的累计数
    pub fn stats(&self, id: &str) -> Result<RdpStats, Error> {
        let sessions = self.sessions.lock().unwrap();
        let Entry { stats, latency, .. } = sessions.get(id).ok_or(Error::NotFound)?;
        Ok(RdpStats {
            bytes: stats.bytes(),
            frames: stats.frames(),
            video_frames: stats.video_frames(),
            latency_ms: latency.millis(),
        })
    }

    /// 换了接收画面的窗口（session_attach）：先推当前大小，再推一整幅画面
    pub fn refresh(&self, id: &str) -> Result<(), Error> {
        self.send(id, Command::Refresh)
    }

    /// 断开。之后推一次 `{"exit":{"kind":"closed","message":null}}`
    pub fn close(&self, id: &str) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.commands.send(Command::Close).map_err(|_| Error::NotFound)?;
        entry.closing.notify_one();
        Ok(())
    }

    /// 把文件放进虚拟盘并向 Windows 公布（`\\tsclient\EverShell`），之后虚拟盘的状态和进度文件的更新交给 `on_update`。
    /// 已经公布着的换掉文件内容和回调。还没有界面，先不做成 Tauri 命令
    pub fn drive_share<F>(&self, id: &str, files: Vec<(String, Vec<u8>)>, on_update: F) -> Result<(), Error>
    where
        F: Fn(DriveUpdate) + Send + Sync + 'static,
    {
        let files = DriveFiles::new(files)?;
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        *entry.drive.lock().unwrap() = Some(Arc::new(on_update));
        entry.commands.send(Command::DriveShare(files)).map_err(|_| Error::NotFound)
    }

    /// 换掉虚拟盘里的文件（撤掉任务文件、放取消标记），回调不变。没公布过时同 [`Self::drive_share`] 但不回调
    pub fn drive_replace(&self, id: &str, files: Vec<(String, Vec<u8>)>) -> Result<(), Error> {
        let files = DriveFiles::new(files)?;
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.commands.send(Command::DriveShare(files)).map_err(|_| Error::NotFound)
    }

    /// 不再回调，盘上的文件留着（高性能模式取消后，取消标记要留到下一次任务）
    pub fn drive_release(&self, id: &str) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        *entry.drive.lock().unwrap() = None;
        Ok(())
    }

    /// 虚拟盘用完了：清空内容、不再回调，设备留到连接断开（撤掉再公布在真机上会让 Windows 卡住，见 rdp_core::drive）
    pub fn drive_park(&self, id: &str) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        *entry.drive.lock().unwrap() = None;
        entry.commands.send(Command::DrivePark).map_err(|_| Error::NotFound)
    }

    /// 撤掉虚拟盘，之后不再回调
    pub fn drive_unshare(&self, id: &str) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        *entry.drive.lock().unwrap() = None;
        entry.commands.send(Command::DriveUnshare).map_err(|_| Error::NotFound)
    }

    /// 在远程桌面里打开「运行」窗口并执行一条命令：Win+R，**确认窗口真的打开了**，键入 `command`，回车。
    /// 命令不能为空、不能有控制字符、不超过 259 个字符（「运行」窗口的上限）。
    ///
    /// 「运行」窗口固定出现在画面左下角：按下前看一眼左下角（[`RUN_DIALOG_AREA`]，按缩放比例放大），
    /// 按下后左下角变了至少 [`RUN_DIALOG_OPENED`]% 并且停稳了才输入；没打开（锁屏、有全屏程序挡着）就一个字都不输入、
    /// 报 [`Error::RunDialogNotOpened`]，免得命令打进当时在最前面的程序里。按下前画面就在变（播放视频）时分不清，
    /// 报 [`Error::ScreenBusy`]、不按 Win+R。整个过程拿着输入的锁，别的文字插不进来。还没有界面，先不做成 Tauri 命令
    pub async fn type_run_command(&self, id: &str, command: &str) -> Result<(), Error> {
        check_run_command(command)?;
        let (commands, typing) = self.typist(id)?;
        let _turn = typing.lock().await;
        let area = self.run_dialog_area(id)?;
        let before = self.probe(id, area).await?;
        tokio::time::sleep(RUN_DIALOG_SETTLE).await;
        let still = self.probe(id, area).await?;
        if rdp_core::probe::changed_percent(&before, &still) > RUN_DIALOG_STABLE {
            return Err(Error::ScreenBusy);
        }
        let key = |code: &str, down| InputEvent::Key { code: code.into(), down };
        self.send(
            id,
            Command::Input(vec![
                InputEvent::ReleaseAll,
                key("MetaLeft", true),
                key("KeyR", true),
                key("KeyR", false),
                key("MetaLeft", false),
            ]),
        )?;
        if !self.run_dialog_opened(id, area, &still).await? {
            return Err(Error::RunDialogNotOpened);
        }
        type_batches(&commands, command).await?;
        tokio::time::sleep(RUN_BEFORE_ENTER).await;
        self.send(id, Command::Input(vec![key("Enter", true), key("Enter", false)]))
    }

    /// 等「运行」窗口出现：左下角比按下前变了足够多，并且隔一会儿再看没再变（窗口停稳了）
    async fn run_dialog_opened(&self, id: &str, area: (u16, u16, u16, u16), before: &[u8]) -> Result<bool, Error> {
        let started = tokio::time::Instant::now();
        while started.elapsed() < RUN_DIALOG_WAIT {
            tokio::time::sleep(RUN_DIALOG_POLL).await;
            let now = self.probe(id, area).await?;
            if rdp_core::probe::changed_percent(before, &now) < RUN_DIALOG_OPENED {
                continue;
            }
            tokio::time::sleep(RUN_DIALOG_SETTLE).await;
            let settled = self.probe(id, area).await?;
            if rdp_core::probe::changed_percent(&now, &settled) <= RUN_DIALOG_STABLE
                && rdp_core::probe::changed_percent(before, &settled) >= RUN_DIALOG_OPENED
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// 左下角要看的那块（远程桌面的像素）：宽高按缩放比例放大，不超出桌面
    fn run_dialog_area(&self, id: &str) -> Result<(u16, u16, u16, u16), Error> {
        let sessions = self.sessions.lock().unwrap();
        let (width, height, scale) = *sessions.get(id).ok_or(Error::NotFound)?.size.lock().unwrap();
        let scale = scale.clamp(100, 500);
        let w = (RUN_DIALOG_AREA.0 * scale / 100).min(u32::from(width)) as u16;
        let h = (RUN_DIALOG_AREA.1 * scale / 100).min(u32::from(height)) as u16;
        Ok((0, height - h, w, h))
    }

    /// 取画面上一块的摘要（rdp_core::probe）。会话没了报 [`Error::NotFound`]
    async fn probe(&self, id: &str, (x, y, w, h): (u16, u16, u16, u16)) -> Result<Vec<u8>, Error> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let probe_id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let sessions = self.sessions.lock().unwrap();
            let entry = sessions.get(id).ok_or(Error::NotFound)?;
            entry.probes.lock().unwrap().insert(probe_id, tx);
            entry.commands.send(Command::Probe { id: probe_id, x, y, w, h }).map_err(|_| Error::NotFound)?;
        }
        match tokio::time::timeout(PROBE_TIMEOUT, rx).await {
            Ok(Ok(summary)) => Ok(summary),
            _ => {
                if let Some(entry) = self.sessions.lock().unwrap().get(id) {
                    entry.probes.lock().unwrap().remove(&probe_id);
                }
                Err(Error::NotFound)
            }
        }
    }

    fn send(&self, id: &str, command: Command) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.commands.send(command).map_err(|_| Error::NotFound)
    }
}

/// 「运行」窗口的命令：非空、没有控制字符（换行会提前回车）、不超过 [`RUN_COMMAND_MAX`] 个 UTF-16 单元
fn check_run_command(command: &str) -> Result<(), Error> {
    if command.trim().is_empty() {
        return Err(Error::EmptyCommand);
    }
    if command.chars().any(char::is_control) {
        return Err(Error::CommandControlChar);
    }
    if command.encode_utf16().count() > RUN_COMMAND_MAX {
        return Err(Error::CommandTooLong);
    }
    Ok(())
}

/// 虚拟盘的事交给 drive_share 给的回调；进度文件是 Windows 那边写的，不可信，清洗后再交出去
fn drive_update(slot: &DriveSlot, event: DriveEvent) {
    log::debug!(
        "虚拟盘事件：{}，{}",
        match &event {
            DriveEvent::Accepted => "已接受",
            DriveEvent::Rejected => "被拒绝",
            DriveEvent::Unavailable => "没有通道",
            DriveEvent::Progress(_) => "进度",
        },
        if slot.lock().unwrap().is_some() { "有人在等" } else { "没有人在等，丢掉" }
    );
    let Some(sink) = slot.lock().unwrap().clone() else { return };
    sink(match event {
        DriveEvent::Accepted => DriveUpdate::Accepted,
        DriveEvent::Rejected => DriveUpdate::Rejected,
        DriveEvent::Unavailable => DriveUpdate::Unavailable,
        DriveEvent::Progress(bytes) => DriveUpdate::Progress { lines: rdp_core::drive::progress_lines(&bytes) },
    });
}

/// 跑到会话结束；用户要求关闭后最多再等 `grace`，到时按关闭处理（丢掉会话，连接随之关掉）
async fn until_closed(run: impl Future<Output = Exit>, closing: &Notify, grace: Duration) -> Exit {
    let mut run = pin!(run);
    tokio::select! {
        biased;
        exit = &mut run => exit,
        () = closing.notified() => tokio::time::timeout(grace, run)
            .await
            .unwrap_or(Exit { kind: ExitKind::Closed, message: None }),
    }
}

/// 「仅本次接受」的那一行接在记录后面交给 rdp-core 比对，不写进保险箱。只认第一行
fn with_trust_once(mut known_hosts: String, trust_once: Option<&str>) -> String {
    let Some(line) = trust_once.and_then(|t| t.lines().next()).map(str::trim).filter(|l| !l.is_empty()) else {
        return known_hosts;
    };
    if !known_hosts.is_empty() && !known_hosts.ends_with('\n') {
        known_hosts.push('\n');
    }
    known_hosts.push_str(line);
    known_hosts.push('\n');
    known_hosts
}

fn parse_input(events: Vec<serde_json::Value>) -> Vec<InputEvent> {
    let total = events.len();
    let parsed: Vec<InputEvent> = events.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
    if parsed.len() < total {
        // 只记个数：按键是用户输入，不进日志
        log::debug!("丢掉 {} 个无法识别的远程桌面输入事件", total - parsed.len());
    }
    parsed
}

/// 会话事件换成推给界面的格式：画面、声音是原始字节（界面拿到 ArrayBuffer），其余是一条 JSON
fn encode(event: Event) -> InvokeResponseBody {
    match event {
        Event::Frame { x, y, w, h, rgba } => {
            let mut out = Vec::with_capacity(FRAME_HEADER + rgba.len());
            out.push(FRAME);
            for v in [x, y, w, h] {
                out.extend_from_slice(&v.to_le_bytes());
            }
            out.extend_from_slice(&rgba);
            InvokeResponseBody::Raw(out)
        }
        Event::Audio { rate, channels, pcm } => {
            let mut out = Vec::with_capacity(AUDIO_HEADER + pcm.len() * 2);
            out.push(AUDIO);
            out.extend_from_slice(&rate.to_le_bytes());
            out.push(channels);
            for sample in pcm {
                out.extend_from_slice(&sample.to_le_bytes());
            }
            InvokeResponseBody::Raw(out)
        }
        Event::Resized { width, height } => json_body(json!({ "resized": { "width": width, "height": height } })),
        Event::Pointer(Pointer::Default) => json_body(json!({ "pointer": { "kind": "default" } })),
        Event::Pointer(Pointer::Hidden) => json_body(json!({ "pointer": { "kind": "hidden" } })),
        Event::Pointer(Pointer::Bitmap { w, h, hot_x, hot_y, rgba }) => json_body(json!({
            "pointer": { "kind": "bitmap", "w": w, "h": h, "hotX": hot_x, "hotY": hot_y, "rgba": STANDARD.encode(rgba) }
        })),
        // 远程的文字 rdp-core 已去掉控制字符、限长；界面只当纯文本写进剪贴板
        Event::Clipboard(text) => {
            log::info!("剪贴板：收到远程复制的文字，交给界面");
            json_body(json!({ "clipboard": text }))
        }
        Event::TypeTextError(e) => json_body(json!({ "typeTextError": e })),
        // 不会走到：会话任务已把虚拟盘的事分给 drive_update。真走到了也只推一个界面会忽略的空对象，不带进度内容
        Event::Drive(_) | Event::Probe { .. } => json_body(json!({})),
    }
}

fn exit_body(exit: &Exit) -> InvokeResponseBody {
    json_body(json!({ "exit": exit }))
}

fn json_body(value: serde_json::Value) -> InvokeResponseBody {
    InvokeResponseBody::Json(value.to_string())
}

/// 在 TCP 上做 TLS（rustls + ring），握手后取服务器证书交给 rdp-core 比对
struct Tls(TlsConnector);

impl TlsUpgrade<TcpStream> for Tls {
    type Output = TokioStream<TlsStream<TcpStream>>;

    async fn upgrade(self, stream: TcpStream, server_name: &str) -> io::Result<Upgraded<TlsStream<TcpStream>>> {
        // IP 地址不发 SNI；主机名不合 DNS 写法（比如带下划线的计算机名）时也按 IP 处理。
        // 证书只认指纹，名字是什么不影响校验
        let name = match ServerName::try_from(server_name) {
            Ok(name) => name.to_owned(),
            Err(_) => ServerName::IpAddress(stream.peer_addr()?.ip().into()),
        };
        let stream = self.0.connect(name, stream).await?;
        let (_, session) = stream.get_ref();
        let cert_der = session
            .peer_certificates()
            .and_then(|chain| chain.first())
            .map(|cert| cert.to_vec())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "服务器未出示证书"))?;
        let tls_version = tls_version(session.protocol_version());
        Ok(Upgraded { stream, cert_der, tls_version })
    }
}

fn tls_version(version: Option<ProtocolVersion>) -> String {
    match version {
        Some(ProtocolVersion::TLSv1_3) => "TLS 1.3".into(),
        Some(ProtocolVersion::TLSv1_2) => "TLS 1.2".into(),
        Some(other) => format!("{other:?}"),
        None => String::new(),
    }
}

// ---------- Tauri 命令 ----------

/// 连接。`connect_id` 有值时可以用 rdp_connect_cancel 中途取消（关掉还在连接的标签）。
/// 推送经出口送到发起连接的窗口，标签换窗口时由 session_detach / session_attach 换 Channel（outlet.rs）
#[tauri::command]
pub async fn rdp_connect(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    opts: RdpConnectOpts,
    connect_id: Option<String>,
    on_event: Channel<InvokeResponseBody>,
) -> Result<RdpConnectReply, RdpConnectError> {
    let outlet = outlet::rdp_outlet(window.label(), outlet::channel_sink(on_event));
    let reply = state.connect_outlet(connect_id.as_deref(), opts, outlet.clone()).await?;
    outlets.insert(&reply.id, outlet);
    Ok(reply)
}

/// 取消 rdp_connect 里带同一个 `connect_id` 的那次连接
#[tauri::command]
pub fn rdp_connect_cancel(state: State<'_, RdpManager>, connect_id: String) {
    state.cancel_connect(&connect_id);
}

// 输入、改分辨率、剪贴板、关闭只认会话现在所在的窗口：标签搬走以后旧窗口晚到的不算数（Outlets::as_owner）

#[tauri::command]
pub fn rdp_input(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    events: Vec<serde_json::Value>,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.input(&id, events))
}

#[tauri::command]
pub fn rdp_type_text(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    text: String,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.type_text(&id, text))
}

#[tauri::command]
pub fn rdp_resize(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    width: u16,
    height: u16,
    scale: u32,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.resize(&id, width, height, scale))
}

#[tauri::command]
pub fn rdp_clipboard(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    text: String,
) -> Result<(), String> {
    let result = outlets.as_owner(&id, window.label(), || state.clipboard(&id, text));
    match &result {
        Ok(()) => log::info!("[{id}] 剪贴板：本机复制的文字已交给远程桌面连接发往远程"),
        Err(e) => log::warn!("[{id}] 剪贴板：本机复制的文字没有发往远程：{e}"),
    }
    result
}

/// 回执画完的画面字节数，不和输入排队（画面积压时 rdp-core 正等着它）。不核对窗口：都是真实画完的字节
#[tauri::command]
pub fn rdp_ack(state: State<'_, RdpManager>, id: String, bytes: usize) -> Result<(), String> {
    state.ack(&id, bytes).map_err(|e| e.to_string())
}

/// 性能信息。不核对窗口：只读几个数
#[tauri::command]
pub fn rdp_stats(state: State<'_, RdpManager>, id: String) -> Result<RdpStats, String> {
    state.stats(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rdp_close(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.close(&id))
}

#[cfg(test)]
mod tests {
    use rdp_core::{CertInfo, TypeTextError};
    use serde_json::Value;

    use super::*;

    fn raw(body: InvokeResponseBody) -> Vec<u8> {
        match body {
            InvokeResponseBody::Raw(bytes) => bytes,
            InvokeResponseBody::Json(text) => panic!("应是原始字节：{text}"),
        }
    }

    fn json(body: InvokeResponseBody) -> Value {
        match body {
            InvokeResponseBody::Json(text) => serde_json::from_str(&text).unwrap(),
            InvokeResponseBody::Raw(_) => panic!("应是 JSON"),
        }
    }

    /// 和 tauri-backend.ts 的 rdpRaw 对应：首字节 1，坐标宽高 u16 小端，后面紧跟 RGBA
    #[test]
    fn frame_layout() {
        let rgba: Vec<u8> = (0..2 * 3 * 4).collect();
        let bytes = raw(encode(Event::Frame { x: 0x0102, y: 3, w: 2, h: 3, rgba: rgba.clone() }));
        assert_eq!(&bytes[..FRAME_HEADER], [1, 0x02, 0x01, 3, 0, 2, 0, 3, 0]);
        assert_eq!(&bytes[FRAME_HEADER..], rgba);
    }

    #[test]
    fn audio_layout() {
        let bytes = raw(encode(Event::Audio { rate: 44100, channels: 2, pcm: vec![1, -2, i16::MAX] }));
        assert_eq!(&bytes[..AUDIO_HEADER], [2, 0x44, 0xAC, 0, 0, 2]);
        assert_eq!(&bytes[AUDIO_HEADER..], [1, 0, 0xFE, 0xFF, 0xFF, 0x7F]);
    }

    #[test]
    fn json_events() {
        assert_eq!(json(encode(Event::Resized { width: 1280, height: 720 })), serde_json::json!({ "resized": { "width": 1280, "height": 720 } }));
        assert_eq!(json(encode(Event::Pointer(Pointer::Default))), serde_json::json!({ "pointer": { "kind": "default" } }));
        assert_eq!(json(encode(Event::Pointer(Pointer::Hidden))), serde_json::json!({ "pointer": { "kind": "hidden" } }));
        let bitmap = Pointer::Bitmap { w: 1, h: 1, hot_x: 0, hot_y: 0, rgba: vec![255, 0, 0, 128] };
        assert_eq!(
            json(encode(Event::Pointer(bitmap))),
            serde_json::json!({ "pointer": { "kind": "bitmap", "w": 1, "h": 1, "hotX": 0, "hotY": 0, "rgba": "/wAAgA==" } })
        );
        assert_eq!(json(encode(Event::Clipboard("a\nb".into()))), serde_json::json!({ "clipboard": "a\nb" }));
        assert_eq!(json(encode(Event::TypeTextError(TypeTextError::TooLong))), serde_json::json!({ "typeTextError": "tooLong" }));
        assert_eq!(json(encode(Event::TypeTextError(TypeTextError::Empty))), serde_json::json!({ "typeTextError": "empty" }));
        assert_eq!(
            json(exit_body(&Exit { kind: ExitKind::Network, message: Some("网络连接中断".into()) })),
            serde_json::json!({ "exit": { "kind": "network", "message": "网络连接中断" } })
        );
    }

    fn info() -> CertInfo {
        CertInfo { fingerprint: "SHA256:abc".into(), subject: "WIN-TEST".into(), not_after: Some("2027-06-09".into()) }
    }

    /// 和 tauri-backend.ts 的 rdpConnectError 对应
    #[test]
    fn connect_errors_as_json() {
        let unknown = RdpConnectError::from(ConnectError::Cert { check: CertCheck::Unknown, info: info() });
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            serde_json::json!({ "kind": "cert", "check": "unknown", "fingerprint": "SHA256:abc", "subject": "WIN-TEST", "notAfter": "2027-06-09", "recordedNotAfter": null })
        );
        let changed = RdpConnectError::from(ConnectError::Cert {
            check: CertCheck::Changed { recorded_not_after: Some("2026-12-08".into()) },
            info: info(),
        });
        let changed = serde_json::to_value(&changed).unwrap();
        assert_eq!((&changed["check"], &changed["recordedNotAfter"]), (&serde_json::json!("changed"), &serde_json::json!("2026-12-08")));
        assert_eq!(serde_json::to_value(RdpConnectError::from(ConnectError::Auth)).unwrap(), serde_json::json!({ "kind": "auth" }));
        for e in [ConnectError::Network("连接中断：x".into()), ConnectError::Protocol("TLS 握手失败：x".into())] {
            let text = e.to_string();
            assert_eq!(serde_json::to_value(RdpConnectError::from(e)).unwrap(), serde_json::json!({ "kind": "message", "message": text }));
        }
        assert_eq!(serde_json::to_value(RdpConnectError::cancelled()).unwrap()["message"], "连接已取消");
    }

    #[test]
    fn trust_once_is_appended_as_one_line() {
        let line = "[win-test]:3389 x-rdp-cert-sha256 AAAA 2027-06-09";
        assert_eq!(with_trust_once(String::new(), Some(line)), format!("{line}\n"));
        assert_eq!(with_trust_once("ssh line".into(), Some(line)), format!("ssh line\n{line}\n"));
        assert_eq!(with_trust_once("ssh line\n".into(), Some(&format!("{line}\nextra"))), format!("ssh line\n{line}\n"));
        assert_eq!(with_trust_once("ssh line".into(), None), "ssh line");
        assert_eq!(with_trust_once("ssh line".into(), Some("  ")), "ssh line");
    }

    /// 坏掉的单个事件丢掉，同一批里的松开按键照样送到
    #[test]
    fn bad_input_events_do_not_drop_the_batch() {
        let events = vec![
            serde_json::json!({ "t": "wheel", "dx": 0, "dy": 99999, "x": 0, "y": 0 }),
            serde_json::json!({ "t": "key", "code": "ControlLeft", "down": false }),
            serde_json::json!({ "t": "nope" }),
            serde_json::json!({ "t": "releaseAll" }),
        ];
        assert_eq!(
            parse_input(events),
            [InputEvent::Key { code: "ControlLeft".into(), down: false }, InputEvent::ReleaseAll]
        );
    }

    #[test]
    fn run_command_limits() {
        assert!(check_run_command(r"powershell -File \\tsclient\EverShell\install.ps1").is_ok());
        assert!(matches!(check_run_command(""), Err(Error::EmptyCommand)));
        assert!(matches!(check_run_command("   "), Err(Error::EmptyCommand)));
        assert!(matches!(check_run_command("cmd\nexit"), Err(Error::CommandControlChar)));
        assert!(matches!(check_run_command("a\tb"), Err(Error::CommandControlChar)));
        assert!(check_run_command(&"a".repeat(RUN_COMMAND_MAX)).is_ok());
        assert!(matches!(check_run_command(&"a".repeat(RUN_COMMAND_MAX + 1)), Err(Error::CommandTooLong)));
        // 按 UTF-16 单元数：一个表情占两个
        assert!(matches!(check_run_command(&"😀".repeat(130)), Err(Error::CommandTooLong)));
    }

    #[test]
    fn drive_updates_are_sanitized_and_dropped_without_sink() {
        let slot = DriveSlot::default();
        drive_update(&slot, DriveEvent::Accepted);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        *slot.lock().unwrap() = Some(Arc::new(move |u| sink.lock().unwrap().push(u)));
        drive_update(&slot, DriveEvent::Progress(b"50%\r\n\x1b[2Jdone".to_vec()));
        assert_eq!(*seen.lock().unwrap(), [DriveUpdate::Progress { lines: vec!["50%".into(), "\\u{1b}[2Jdone".into()] }]);
        assert_eq!(
            serde_json::to_value(DriveUpdate::Progress { lines: vec!["a".into()] }).unwrap(),
            serde_json::json!({ "kind": "progress", "lines": ["a"] })
        );
    }

    #[test]
    fn tls_version_names() {
        assert_eq!(tls_version(Some(ProtocolVersion::TLSv1_3)), "TLS 1.3");
        assert_eq!(tls_version(Some(ProtocolVersion::TLSv1_2)), "TLS 1.2");
    }

    /// 服务器不收数据、会话卡在写上时，关闭也要按时结束
    #[tokio::test]
    async fn close_does_not_wait_forever() {
        let closing = Notify::new();
        closing.notify_one();
        let exit = tokio::time::timeout(
            Duration::from_secs(2),
            until_closed(std::future::pending(), &closing, Duration::from_millis(50)),
        )
        .await
        .expect("关闭后应在宽限时间内结束");
        assert_eq!(exit, Exit { kind: ExitKind::Closed, message: None });
        // 会话自己结束的照原样
        let done = Exit { kind: ExitKind::Server, message: None };
        assert_eq!(until_closed(std::future::ready(done.clone()), &Notify::new(), CLOSE_GRACE).await, done);
    }
}
