//! 高性能模式的主控端（docs/specs/high-performance-v2.md）：把 airhand 的主控端服务
//! （`airhand_link::controller::ControllerService`，在 vendor/airhand）包成 EverShell 好用的形状。
//!
//! - **连接**：[`Controller::start`] 连中转（只认配置的证书指纹），[`Controller::connect`] 按控制码连被控端。
//!   本机身份（[`Identity`]）、记下的被控端公钥、配对码由调用方提供和保存，这里不碰磁盘。
//! - **事件**：[`Session::recv`] 交出解析、检查过的画面帧、光标、声音包和会话事件（[`Event`]）。
//! - **命令**：确认帧（[`Session::ack`]，越早越好，直接影响对方的码率控制）、要关键帧、键鼠输入、断开。
//!
//! **服务器给的一切都当不可信输入**：媒体包在 [`packet`] 里按我们的上限检查；对方报来的文字（电脑名、
//! 显示器名、编码器名、提示里的说明）截短并去掉控制字符。不合格的画面包不交出去，这里替调用方确认它、
//! 要一个关键帧，不然对方的在途窗口会停住。
//!
//! airhand 用 `tracing` 打日志，这里用 `log`；两者都不记画面、按键和密钥。

pub mod control;
pub mod enroll;
pub mod packet;
pub mod stats;

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use airhand_link::controller::{
    Command, ConnectOptions, ControllerService, Frontend, SessionEvent, SessionUi, UiClosed,
};
use airhand_link::{LinkConfig, ServerState};
use airhand_proto::session::{Codec, InputEvent, MouseButton as WireButton, QualitySettings};
use tokio::runtime::Handle;
use tokio::sync::{broadcast, mpsc, watch};

pub use airhand_link::Problem;
pub use airhand_proto::handshake::RoutePolicy;
/// 本机用的 airhand 版本（协议）：被控端必须完全相同（[`check_versions`]）
pub const AIRHAND_VERSION: &str = hp_enroll::AIRHAND_VERSION;
/// 被控端的默认端口（UDP，登记、控制、airhand 共用）
pub const DEFAULT_PORT: u16 = hp_enroll::DEFAULT_PORT;
pub use control::{ControlClient, ControlFailure};
pub use enroll::{
    EnrollFailure, EnrollRequest, Enrollment, Probe, VersionCheck, check_versions, enroll, probe,
};
pub use packet::{
    AudioPacket, CursorImage, CursorShape, CursorUpdate, CursorVisibility, Packet, VideoCodec,
    VideoFrame,
};

/// 交给调用方、还没取走的媒体包最多这么多字节。对方的在途帧控制本来就限制着没确认的画面，
/// 超过它只可能是调用方卡住了：结束会话，不无限占内存
const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;
/// 对方报来的文字最多保留这么多个字符
const MAX_TEXT: usize = 128;
/// 对方报来的显示器最多保留这么多个
const MAX_DISPLAYS: usize = 16;
/// 剪贴板文字上限（UTF-8 字节，两个方向都是）。airhand 协议自己的上限也是 1 MiB
pub const MAX_CLIPBOARD_TEXT: usize = airhand_proto::session::MAX_CLIPBOARD_TEXT;

/// 出错
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// 配置不对（地址、指纹、控制码的格式）
    #[error("配置不正确：{0}")]
    Config(String),
    /// airhand 报的问题（连不上中转、要配对码、配对码不对、版本不一致……）
    #[error("{0}")]
    Problem(#[from] Problem),
    #[error("等待中转连接超时")]
    Timeout,
}

/// 本机身份（端到端握手里的静态密钥）：被控端据此认出配对过的主控端。私钥是机密，调用方存进保险箱
pub struct Identity(airhand_link::secure::Identity);

impl Identity {
    pub fn generate() -> Self {
        Self(airhand_link::secure::Identity::generate())
    }

    /// 从保存的私钥（64 位十六进制）恢复
    pub fn from_private_hex(hex: &str) -> Result<Self, Error> {
        let key = airhand_link::secure::unhex32(hex.trim())
            .ok_or_else(|| Error::Config("身份私钥不是 64 位十六进制".into()))?;
        Ok(Self(airhand_link::secure::Identity::from_private(key)))
    }

    /// 私钥（64 位十六进制），用来保存。不要打进日志
    pub fn private_hex(&self) -> String {
        airhand_link::secure::hex(self.0.private())
    }

    /// 公钥（64 位十六进制）
    pub fn public_hex(&self) -> String {
        airhand_link::secure::hex(self.0.public())
    }

    fn clone_inner(&self) -> airhand_link::secure::Identity {
        airhand_link::secure::Identity::from_private(*self.0.private())
    }
}

impl fmt::Debug for Identity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Identity")
            .field("public", &self.public_hex())
            .finish_non_exhaustive()
    }
}

/// 连哪个中转
#[derive(Clone)]
pub struct RelayConfig {
    /// `主机:端口`（UDP）
    pub address: String,
    /// 中转证书的 SHA-256 指纹（64 位十六进制，可带 `:`）。必须给：不用「第一次连上时记下」
    pub fingerprint: String,
    /// 告诉对方的本机名称（对方托盘里显示「谁在控制」）
    pub name: String,
}

impl fmt::Debug for RelayConfig {
    // 地址和指纹不进日志
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelayConfig")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// 中转连接的状态
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayState {
    Connecting,
    Connected,
    Disconnected(String),
}

/// 主控端服务：连着中转（掉线自动重连），可以开多个会话。丢掉时断开所有会话和连接
pub struct Controller {
    service: Arc<ControllerService>,
    state: watch::Receiver<RelayState>,
    /// 中转通知「在等的被控端上线了」（控制码）
    online: broadcast::Sender<u32>,
}

/// [`Controller::connect_when_online`] 每次没等到上线通知时，最多隔多久再试一次。
/// 中转只在「重连时对方不在线」（[`Problem::HostOffline`]）之后才通知，别的情况（控制码还没登记过、
/// 中转连接刚断过）收不到通知，靠这个兜底
const ONLINE_POLL: Duration = Duration::from_secs(1);

impl Controller {
    /// 在 `rt` 上启动，开始连中转
    pub fn start(relay: &RelayConfig, identity: &Identity, rt: Handle) -> Result<Self, Error> {
        let fp = airhand_link::net::parse_fingerprint(&relay.fingerprint)
            .map_err(|e| Error::Config(e.to_string()))?
            .ok_or_else(|| Error::Config("没有中转证书指纹".into()))?;
        let cfg = LinkConfig::new(
            relay.address.clone(),
            &airhand_link::net::format_fingerprint(&fp),
            clean(&relay.name),
            std::env::consts::OS,
        )
        .map_err(|e| Error::Config(e.to_string()))?;
        let (tx, state) = watch::channel(RelayState::Connecting);
        let report: airhand_link::net::Report = Arc::new(move |s: ServerState| {
            let s = match s {
                ServerState::Connecting => RelayState::Connecting,
                ServerState::Connected => RelayState::Connected,
                ServerState::Disconnected { reason } => {
                    RelayState::Disconnected(reason.to_string())
                }
            };
            log::debug!("中转连接：{s:?}");
            let _ = tx.send(s);
        });
        let (online, _) = broadcast::channel(16);
        let notify = online.clone();
        let service = ControllerService::start(
            Arc::new(cfg),
            rt,
            report,
            Arc::new(move |code| {
                log::debug!("中转通知：在等的被控端上线了");
                let _ = notify.send(code);
            }),
            identity.clone_inner(),
        );
        Ok(Self {
            service: Arc::new(service),
            state,
            online,
        })
    }

    /// 订阅「在等的被控端上线了」（控制码）。中转在主控端重连时发现对方不在线（[`Problem::HostOffline`]）
    /// 之后，对方一上线就通知一次
    pub fn host_online(&self) -> broadcast::Receiver<u32> {
        self.online.subscribe()
    }

    /// 连被控端；对方暂时不在线（会话进程在重启、中转还没连上……）就等它上线再连，最多等 `total`。
    /// 等不到时返回最后一次的错误。会话被拒（没配对、被撤销）、版本不一致这类等也没用的错误立即返回
    pub async fn connect_when_online(
        &self,
        target: &Target,
        options: &Options,
        total: Duration,
    ) -> Result<Session, Error> {
        let deadline = tokio::time::Instant::now() + total;
        let mut online = self.host_online();
        loop {
            let err = match self.connect(target, options).await {
                Ok(s) => return Ok(s),
                Err(Error::Problem(p)) if worth_waiting(&p) => Error::Problem(p),
                Err(e) => return Err(e),
            };
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err(err);
            }
            let wait = (deadline - now).min(ONLINE_POLL);
            tokio::select! {
                // 哪个控制码上线都再试一次（只连一台时就是它；多台时多试一次也无妨）
                r = online.recv() => if let Err(broadcast::error::RecvError::Closed) = r {
                    tokio::time::sleep(wait).await;
                },
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    pub fn relay_state(&self) -> RelayState {
        self.state.borrow().clone()
    }

    /// 等中转连上，最多 `timeout`
    pub async fn wait_connected(&self, timeout: Duration) -> Result<(), Error> {
        let mut rx = self.state.clone();
        let wait = rx.wait_for(|s| *s == RelayState::Connected);
        match tokio::time::timeout(timeout, wait).await {
            Ok(Ok(_)) => Ok(()),
            _ => match self.relay_state() {
                RelayState::Disconnected(why) => {
                    Err(Error::Problem(Problem::ServerUnreachable { detail: why }))
                }
                _ => Err(Error::Timeout),
            },
        }
    }

    /// 连被控端。成功时返回会话；`info().host_key` 是对方的公钥，调用方第一次连上时保存，以后放进
    /// [`Target::host_key`]
    pub async fn connect(&self, target: &Target, options: &Options) -> Result<Session, Error> {
        let (tx, rx) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let ui = Arc::new(Ui {
            tx,
            queued: queued.clone(),
        });
        let opts = ConnectOptions {
            route: options.route,
            host_key: target.host_key.clone(),
            pairing: target.pairing.clone(),
            resume: target.resume,
            settings: options.quality(),
            audio: options.audio,
            ..Default::default()
        };
        let info = self
            .service
            .connect(&target.code, opts, ui, Frontend::Browser)
            .await?;
        Ok(Session {
            sid: info.sid,
            info: SessionInfo {
                host_name: clean(&info.host_name),
                host_os: clean(&info.host_os),
                host_key: info.host_key,
                safety: info.safety,
                resume: info.resume,
            },
            service: self.service.clone(),
            rx,
            queued,
            rejected: 0,
        })
    }
}

/// 等一会儿再连可能就好了的错误
fn worth_waiting(p: &Problem) -> bool {
    matches!(
        p,
        Problem::NotConnected
            | Problem::CodeNotFound
            | Problem::HostOffline
            | Problem::ServerTimeout
            | Problem::ServerUnreachable { .. }
            | Problem::ServerLost { .. }
    )
}

/// 连哪台被控端、凭什么
#[derive(Clone, Default)]
pub struct Target {
    /// 控制码（6 位数字）
    pub code: String,
    /// 之前记下的被控端公钥（64 位十六进制）：只认它
    pub host_key: Option<String>,
    /// 配对码（6 位数字）。**对方连续 5 次没配对成功就锁住，要对方的用户到电脑前解锁**：
    /// 只在确实要配对时带上（先不带它连一次，得到 `Problem::PairingRequired` 再带）
    pub pairing: Option<String>,
    /// 重连凭证（上次连上时 [`SessionInfo::resume`] 给的）。带着它重连不会被中转当成猜控制码而限速；
    /// 作废了时 `connect` 返回 `Problem::Kicked`
    pub resume: Option<ResumeToken>,
}

/// 重连凭证（16 字节）。不要打进日志
pub type ResumeToken = airhand_proto::signal::ResumeToken;

impl fmt::Debug for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Target")
            .field("host_key", &self.host_key.is_some())
            .field("pairing", &self.pairing.is_some())
            .field("resume", &self.resume.is_some())
            .finish_non_exhaustive()
    }
}

/// 想要的编码格式（对方不支持时它自己退回 H.264）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodecPreference {
    H264,
    Hevc,
}

/// 开始时的画质和声音
#[derive(Clone, Debug)]
pub struct Options {
    /// 最大帧率（1～120）
    pub fps: u8,
    /// 目标码率（kbps）
    pub bitrate_kbps: u32,
    /// 画面短边上限（0 = 不限）
    pub max_short: u16,
    /// 按网络状况自动调码率
    pub adaptive: bool,
    pub codec: CodecPreference,
    /// 请对方把指针画进画面（指针单独动也出新的一帧）。平时不要：指针由本机按形状画，跟手
    pub draw_cursor: bool,
    pub audio: bool,
    pub route: RoutePolicy,
}

impl Default for Options {
    /// airhand 界面里「原画」一档的设置
    fn default() -> Self {
        Self {
            fps: 60,
            bitrate_kbps: 30_000,
            max_short: 0,
            adaptive: true,
            codec: CodecPreference::H264,
            draw_cursor: false,
            audio: true,
            route: RoutePolicy::Auto,
        }
    }
}

impl Options {
    fn quality(&self) -> QualitySettings {
        QualitySettings {
            fps: self.fps,
            bitrate_kbps: self.bitrate_kbps,
            max_short: self.max_short,
            adaptive: self.adaptive,
            codec: match self.codec {
                CodecPreference::H264 => Codec::H264,
                CodecPreference::Hevc => Codec::H265,
            },
            draw_cursor: self.draw_cursor,
            video_paused: false,
        }
        .sanitized()
    }
}

/// 会话的基本信息
#[derive(Clone)]
pub struct SessionInfo {
    pub host_name: String,
    pub host_os: String,
    /// 对方的公钥（64 位十六进制）
    pub host_key: String,
    /// 安全码（两边显示的一样，第一次连接时可以对一下）
    pub safety: String,
    /// 重连凭证：会话断了以后重连时放进 [`Target::resume`]
    pub resume: ResumeToken,
}

impl fmt::Debug for SessionInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionInfo")
            .field("host_os", &self.host_os)
            .finish_non_exhaustive()
    }
}

/// 鼠标键
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
    Back,
    Forward,
}

/// 键鼠输入
#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    /// 移到画面上的这个位置：0..=1 的比例坐标，相对第 `stream` 路画面
    MouseMove {
        x: f32,
        y: f32,
        stream: u8,
    },
    /// 相对移动（对方藏起指针时）
    MouseDelta {
        dx: i32,
        dy: i32,
    },
    MouseButton {
        button: MouseButton,
        down: bool,
    },
    /// 滚轮，120 = 一格
    Wheel {
        dx: i16,
        dy: i16,
    },
    /// 物理按键，W3C `KeyboardEvent.code` 的名字（如 `KeyA`、`ControlLeft`）
    Key {
        code: String,
        down: bool,
    },
    /// 直接输入一段文字（对方按 Unicode 字符注入，不经键盘布局）
    Text {
        text: String,
    },
    /// 松开所有按着的键
    ReleaseAll,
}

impl Input {
    fn wire(self) -> InputEvent {
        match self {
            Input::MouseMove { x, y, stream } => InputEvent::MouseMove {
                x: finite01(x),
                y: finite01(y),
                stream: stream.min(packet::MAX_STREAMS - 1),
            },
            Input::MouseDelta { dx, dy } => InputEvent::MouseDelta { dx, dy },
            Input::MouseButton { button, down } => InputEvent::MouseButton {
                button: match button {
                    MouseButton::Left => WireButton::Left,
                    MouseButton::Right => WireButton::Right,
                    MouseButton::Middle => WireButton::Middle,
                    MouseButton::Back => WireButton::Back,
                    MouseButton::Forward => WireButton::Forward,
                },
                down,
            },
            Input::Wheel { dx, dy } => InputEvent::Wheel { dx, dy },
            Input::Key { code, down } => InputEvent::Key { code, down },
            Input::Text { text } => InputEvent::Text { text },
            Input::ReleaseAll => InputEvent::ReleaseAll,
        }
    }
}

fn finite01(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.5
    }
}

/// 被控端的一个显示器
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Display {
    pub index: u8,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

/// 每秒一次的统计（airhand 算的）
#[derive(Clone, Debug, PartialEq)]
pub struct Stats {
    pub fps: f32,
    pub kbps: f32,
    pub rtt_ms: Option<f32>,
    pub jitter_ms: Option<f32>,
    /// 最近的画面里受丢包影响的占百分之几
    pub stall_pct: f32,
    pub width: u16,
    pub height: u16,
    /// 一共收到了几帧
    pub frames: u64,
    /// 画面、声音走的是直连（否则经中转）
    pub direct: bool,
    /// 直连的状态（调试用的文字）
    pub route: String,
    pub relay_ms: Option<f32>,
    pub direct_ms: Option<f32>,
}

/// 会话里发生的事
#[derive(Debug)]
pub enum Event {
    Video(VideoFrame),
    Cursor(CursorUpdate),
    Audio(AudioPacket),
    /// 会话开始：对方的系统、版本、显示器、支持的编码格式
    Hello {
        os: String,
        version: String,
        displays: Vec<Display>,
        current: u8,
        codecs: Vec<VideoCodec>,
    },
    /// 第 `stream` 路画面的编码器（重新）建好了
    Encoder {
        stream: u8,
        codec: VideoCodec,
        name: String,
        hardware: bool,
        width: u32,
        height: u32,
    },
    Displays {
        displays: Vec<Display>,
        current: u8,
    },
    Stats(Stats),
    /// 对方的提示（调试用的文字）
    Notice(String),
    /// 被控端复制了文字（已去掉控制字符，换行统一成 `\n`；超过 [`MAX_CLIPBOARD_TEXT`] 字节的不交出来）
    Clipboard(String),
    /// 会话结束了。`retry`：对方没有主动断开，可以重连（[`Problem::is_final`] 的那些仍不该自动重连）。
    /// `reason` 的 `Display` 是英文，给日志看；给用户看的话由调用方按种类自己写
    Closed {
        reason: Problem,
        retry: bool,
    },
    /// 这一层不处理的事件（名字）
    Other(&'static str),
}

/// 一个会话
pub struct Session {
    sid: u32,
    info: SessionInfo,
    service: Arc<ControllerService>,
    rx: mpsc::UnboundedReceiver<Item>,
    queued: Arc<AtomicUsize>,
    rejected: u64,
}

impl Session {
    pub fn info(&self) -> &SessionInfo {
        &self.info
    }

    /// 下一个事件。会话结束后先给一个 [`Event::Closed`]（对方说了原因的话），之后是 `None`
    pub async fn recv(&mut self) -> Option<Event> {
        loop {
            let item = self.rx.recv().await?;
            self.queued.fetch_sub(item.bytes, Ordering::Relaxed);
            match item.event {
                Ok(e) => return Some(e),
                Err(r) => {
                    // 不合格的画面包：替调用方确认、要关键帧（后面的增量帧缺了它也解不了）
                    self.rejected += 1;
                    log::warn!("丢掉不合格的媒体包：{}", r.error);
                    if let Some(v) = r.video {
                        self.ack(v.stream, v.seq);
                        self.request_keyframe(v.stream);
                    }
                }
            }
        }
    }

    /// 丢掉的不合格媒体包个数
    pub fn rejected(&self) -> u64 {
        self.rejected
    }

    /// 发命令用的句柄：可以复制、交给别的线程，和收事件的 [`Session`] 分开（收事件要 `&mut`）。
    /// 句柄丢掉不断开会话，[`Session`] 丢掉才断开
    pub fn handle(&self) -> SessionHandle {
        SessionHandle {
            sid: self.sid,
            service: self.service.clone(),
        }
    }

    /// 确认收到了第 `stream` 路的第 `seq` 帧（累积）。收到就确认，越早越好
    pub fn ack(&self, stream: u8, seq: u32) {
        self.handle().ack(stream, seq);
    }

    /// 请对方马上给第 `stream` 路编一个关键帧（解码出错时）
    pub fn request_keyframe(&self, stream: u8) {
        self.handle().request_keyframe(stream);
    }

    pub fn input(&self, events: Vec<Input>) {
        self.handle().input(events);
    }

    pub fn set_audio(&self, enabled: bool) {
        self.handle().set_audio(enabled);
    }

    /// 断开（先松开所有按着的键）。之后 [`Session::recv`] 很快返回 `None`
    pub fn disconnect(&self) {
        self.service.disconnect(self.sid);
    }
}

/// 一个会话的命令句柄（[`Session::handle`]）
#[derive(Clone)]
pub struct SessionHandle {
    sid: u32,
    service: Arc<ControllerService>,
}

impl fmt::Debug for SessionHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionHandle")
            .field("sid", &self.sid)
            .finish()
    }
}

impl SessionHandle {
    /// 确认收到了第 `stream` 路的第 `seq` 帧（累积）
    pub fn ack(&self, stream: u8, seq: u32) {
        let _ = self.service.ack(self.sid, stream, seq);
    }

    /// 请对方马上给第 `stream` 路编一个关键帧
    pub fn request_keyframe(&self, stream: u8) {
        let _ = self.service.command(Command::Keyframe {
            sid: self.sid,
            stream,
        });
    }

    pub fn input(&self, events: Vec<Input>) {
        if events.is_empty() {
            return;
        }
        let events = events.into_iter().map(Input::wire).collect();
        let _ = self.service.command(Command::Input {
            sid: self.sid,
            events,
        });
    }

    /// 把本机复制的文字发给被控端（放进它的剪贴板）。空的、超过 [`MAX_CLIPBOARD_TEXT`] 的不发；
    /// 网络慢、前面还排着好几次时 airhand 丢掉这一次
    pub fn set_clipboard(&self, text: String) {
        if text.is_empty() || text.len() > MAX_CLIPBOARD_TEXT {
            return;
        }
        let _ = self.service.command(Command::Clipboard {
            sid: self.sid,
            text,
        });
    }

    pub fn set_audio(&self, enabled: bool) {
        let _ = self.service.command(Command::Audio {
            sid: self.sid,
            enabled,
        });
    }

    /// 连着改画质：帧率、码率、短边上限、编码、要不要把指针画进画面（`options` 里的声音、选路不在这里改）。
    /// 对方的管线收到后马上按新设置编码，不用重连
    pub fn set_quality(&self, options: &Options) {
        let _ = self.service.command(Command::Settings {
            sid: self.sid,
            settings: options.quality(),
        });
    }

    /// 断开（airhand 先替我们松开所有按着的键）
    pub fn disconnect(&self) {
        self.service.disconnect(self.sid);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.service.disconnect(self.sid);
    }
}

struct Item {
    event: Result<Event, packet::Rejected>,
    bytes: usize,
}

/// airhand 的会话交东西给「界面」的地方：解析、检查，放进队列
struct Ui {
    tx: mpsc::UnboundedSender<Item>,
    queued: Arc<AtomicUsize>,
}

impl Ui {
    fn push(&self, event: Result<Event, packet::Rejected>, bytes: usize) -> Result<(), UiClosed> {
        if self.queued.fetch_add(bytes, Ordering::Relaxed) + bytes > MAX_QUEUED_BYTES {
            log::warn!("调用方取得太慢，排着的媒体包超过上限，结束会话");
            return Err(UiClosed);
        }
        self.tx.send(Item { event, bytes }).map_err(|_| UiClosed)
    }
}

impl SessionUi for Ui {
    fn packet(&self, packet: Vec<u8>) -> Result<(), UiClosed> {
        let bytes = packet.len();
        let event = packet::parse(packet).map(|p| match p {
            Packet::Video(v) => Event::Video(v),
            Packet::Cursor(c) => Event::Cursor(c),
            Packet::Audio(a) => Event::Audio(a),
        });
        self.push(event, bytes)
    }

    fn event(&self, event: SessionEvent) -> Result<(), UiClosed> {
        self.push(Ok(convert(event)), 0)
    }
}

fn codec(c: Codec) -> VideoCodec {
    match c {
        Codec::H264 => VideoCodec::H264,
        Codec::H265 => VideoCodec::Hevc,
        Codec::AV1 => VideoCodec::Av1,
        Codec::Unknown(n) => VideoCodec::Unknown(n.min(255) as u8),
    }
}

fn displays(list: Vec<airhand_proto::session::DisplayInfo>) -> Vec<Display> {
    list.into_iter()
        .take(MAX_DISPLAYS)
        .map(|d| Display {
            index: d.index,
            name: clean(&d.name),
            width: d.width,
            height: d.height,
            primary: d.primary,
        })
        .collect()
}

fn convert(e: SessionEvent) -> Event {
    match e {
        SessionEvent::Hello {
            os,
            version,
            displays: d,
            current,
            codecs,
            ..
        } => Event::Hello {
            os: clean(&os),
            version: clean(&version),
            displays: displays(d),
            current,
            codecs: codecs.into_iter().take(8).map(codec).collect(),
        },
        SessionEvent::Encoder {
            stream,
            codec: c,
            name,
            hardware,
            width,
            height,
        } => Event::Encoder {
            stream,
            codec: codec(c),
            name: clean(&name),
            hardware,
            width,
            height,
        },
        SessionEvent::Displays {
            displays: d,
            current,
            ..
        } => Event::Displays {
            displays: displays(d),
            current,
        },
        SessionEvent::Stats {
            fps,
            kbps,
            rtt_ms,
            jitter_ms,
            stall_pct,
            width,
            height,
            frames,
            direct,
            route,
        } => Event::Stats(Stats {
            fps,
            kbps,
            rtt_ms,
            jitter_ms,
            stall_pct,
            width,
            height,
            frames,
            direct,
            route: format!("{:?}", route.state),
            relay_ms: route.relay_ms,
            direct_ms: route.direct_ms,
        }),
        SessionEvent::Notice { notice } => Event::Notice(clean(&format!("{notice:?}"))),
        SessionEvent::Closed { reason, retry } => Event::Closed { reason, retry },
        SessionEvent::Clipboard { text } => match clipboard_text(&text) {
            Some(t) => Event::Clipboard(t),
            None => Event::Other("clipboard"),
        },
        SessionEvent::ClipboardFiles { .. } => Event::Other("clipboardFiles"),
        SessionEvent::FileError { .. } => Event::Other("fileError"),
        SessionEvent::Mic { .. } => Event::Other("mic"),
        SessionEvent::Camera { .. } => Event::Other("camera"),
        SessionEvent::Privacy { .. } => Event::Other("privacy"),
        SessionEvent::HostMute { .. } => Event::Other("hostMute"),
        SessionEvent::Annotation { .. } => Event::Other("annotation"),
        SessionEvent::ViewOnly { .. } => Event::Other("viewOnly"),
        SessionEvent::VirtualDisplay { .. } => Event::Other("virtualDisplay"),
        SessionEvent::Extension { .. } => Event::Other("extension"),
        SessionEvent::Applications { .. } => Event::Other("applications"),
        SessionEvent::Gamepad { .. } => Event::Other("gamepad"),
        SessionEvent::Rumble { .. } => Event::Other("rumble"),
        SessionEvent::TerminalAvailable { .. }
        | SessionEvent::TerminalOpened { .. }
        | SessionEvent::TerminalOutput { .. }
        | SessionEvent::TerminalExited { .. }
        | SessionEvent::TerminalFailed { .. } => Event::Other("terminal"),
    }
}

/// 对方报来的文字：去掉控制字符，最多 [`MAX_TEXT`] 个字符
fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(MAX_TEXT)
        .collect()
}

/// 对方复制的文字：去掉控制字符（换行、制表符留着，`\r\n` 换成 `\n`），过长的不要
fn clipboard_text(text: &str) -> Option<String> {
    if text.len() > MAX_CLIPBOARD_TEXT {
        log::info!("被控端复制的文字超过 {MAX_CLIPBOARD_TEXT} 字节，不同步");
        return None;
    }
    let t: String = text
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    (!t.is_empty()).then_some(t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_clipboard_text_is_cleaned() {
        assert_eq!(
            clipboard_text("a\r\nb\tc\u{1b}d").as_deref(),
            Some("a\nb\tcd")
        );
        assert_eq!(clipboard_text("\r\u{7}"), None);
        assert_eq!(clipboard_text(&"x".repeat(MAX_CLIPBOARD_TEXT + 1)), None);
        let Event::Clipboard(t) = convert(SessionEvent::Clipboard {
            text: "好\r\n".into(),
        }) else {
            panic!()
        };
        assert_eq!(t, "好\n");
    }

    #[test]
    fn text_input_maps_to_wire() {
        assert_eq!(
            Input::Text {
                text: "你好".into()
            }
            .wire(),
            InputEvent::Text {
                text: "你好".into()
            }
        );
    }

    #[test]
    fn cleans_remote_text() {
        assert_eq!(clean("PC\u{1b}[31m\n名字"), "PC[31m名字");
        assert_eq!(clean(&"a".repeat(1000)).len(), MAX_TEXT);
    }

    #[test]
    fn input_coordinates_are_clamped() {
        let InputEvent::MouseMove { x, y, stream } = (Input::MouseMove {
            x: f32::NAN,
            y: 7.0,
            stream: 99,
        })
        .wire() else {
            panic!()
        };
        assert_eq!((x, y, stream), (0.5, 1.0, packet::MAX_STREAMS - 1));
    }

    #[test]
    fn identity_round_trip() {
        let id = Identity::generate();
        let back = Identity::from_private_hex(&id.private_hex()).unwrap();
        assert_eq!(back.public_hex(), id.public_hex());
        assert!(Identity::from_private_hex("zz").is_err());
        assert!(!format!("{id:?}").contains(&id.private_hex()));
    }

    /// 不合格的画面包交给调用方之前被拦下；排着的字节数有上限
    #[test]
    fn ui_queue_limits() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let ui = Ui {
            tx,
            queued: queued.clone(),
        };
        ui.packet(vec![1, 0, 0, 24]).unwrap();
        let item = rx.try_recv().unwrap();
        assert!(item.event.is_err());
        assert_eq!(queued.load(Ordering::Relaxed), 4);
        queued.store(MAX_QUEUED_BYTES, Ordering::Relaxed);
        assert!(ui.packet(vec![0; 30]).is_err());
    }
}
