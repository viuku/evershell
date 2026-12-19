//! 远程桌面会话：连接（先比对证书，再发密码）和连上之后的收发循环。
//!
//! 运行时无关：TCP 和 TLS 由宿主给（桌面端 tokio + tokio-rustls，以后网页端经中转），这里只用
//! futures 的 `select`、`Stream`，不调 tokio，所以同一份代码也能编成 WASM。
//!
//! 流程对照 IronRDP 的 `ironrdp-client`（`connect`、`active_session`）和 meatshell 的 `rdp_live.rs`，
//! 只借流程，代码按本仓库的约定写。

use std::convert::Infallible;
use std::fmt;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::future::{Either, FutureExt as _, select};
use futures_util::stream::{Stream, StreamExt as _};
use ironrdp_async::{Framed, FramedRead, FramedWrite, NetworkClient, StreamWrapper};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_cliprdr::pdu::ClipboardFormatId;
use ironrdp_connector::connection_activation::{ConnectionActivationFactory, ConnectionActivationState};
use ironrdp_connector::credssp::{CredsspAuth, CredsspSequence};
use ironrdp_connector::sspi::credssp::NStatusCode;
use ironrdp_connector::sspi::generator::NetworkRequest;
use ironrdp_connector::{
    AudioPlaybackMode, ClientConnector, ClientConnectorState, Config, ConnectionOutcome, ConnectorError, ConnectorErrorKind,
    ConnectorResult, Credentials, DesktopSize, ServerName,
};
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_displaycontrol::pdu::{DeviceScaleFactor, DisplayControlMonitorLayout, MonitorLayoutEntry, MonitorOrientation};
use ironrdp_dvc::DrdynvcClient;
use ironrdp_egfx::CHANNEL_NAME as GRAPHICS_CHANNEL;
use ironrdp_egfx::client::{BitmapUpdate, GraphicsPipelineClient, GraphicsPipelineHandler};
use ironrdp_egfx::decode::H264Decoder;
use ironrdp_egfx::pdu::{
    CapabilitiesV8Flags, CapabilitiesV81Flags, CapabilitiesV104Flags, CapabilitiesV107Flags,
    CapabilitySet as GraphicsCapabilitySet, Codec1Type,
};
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_graphics::pointer::DecodedPointer;
use ironrdp_pdu::Action;
use ironrdp_pdu::gcc::{self, ConnectionType, KeyboardType};
use ironrdp_pdu::input::fast_path::FastPathInputEvent;
use ironrdp_pdu::nego::FailureCode;
use ironrdp_pdu::rdp::capability_sets::{MajorPlatformType, RailSupportLevel};
use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp_pdu::write_buf::WriteBuf;
use ironrdp_rdpsnd::client::{DVC_CHANNEL_NAME, NoopRdpsndBackend, Rdpsnd, RdpsndDvcState};
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStage, ActiveStageBuilder, ActiveStageOutput, SessionError};
use ironrdp_svc::{SvcMessage, SvcProcessorMessages};
use zeroize::Zeroizing;

use crate::audio::{self, Player};
use crate::cert::{self, CertInfo};
use crate::clipboard::{self, TextClipboard};
use crate::drive::{DriveChannel, DriveEvent, DriveFiles};
use crate::exit::{self, Exit, ExitKind};
use crate::frames::{Frames, Rect};
use crate::input::{Input, InputEvent, TypeTextError};
use crate::known::{self, CertCheck};
use crate::probe;
use crate::untrusted;

/// 报错里夹带的英文细节最多留这么多个字符
const DETAIL_MAX: usize = 300;

/// 一次最多连着处理这么多个已经到了的 PDU 再出画面：攒成一批少发碎块，又不至于让输入等太久
const BATCH_MAX: usize = 64;

/// 指针图像最大边长。Windows 开了“大指针”也不超过 384
const POINTER_MAX: u16 = 384;

/// RDP 协议里的计算机名最多 15 个字符
const CLIENT_NAME_MAX: usize = 15;

/// 屏幕缩放比例（百分比）的有效范围，MS-RDPBCGR 和 MS-RDPEDISP 都规定超出时服务器忽略
const SCALE_MIN: u32 = 100;
const SCALE_MAX: u32 = 500;

/// 造一个 H.264 解码器；造不出来返回 None。解码要用各平台系统自带的（自带解码库有专利和体积问题），所以由宿主给
pub type H264Factory = Arc<dyn Fn() -> Option<Box<dyn H264Decoder>> + Send + Sync>;

/// 会话跑起来以后的累计数，宿主随时可以读，隔一会儿读一次就能算出速率
#[derive(Debug, Default)]
pub struct Stats {
    bytes: AtomicU64,
    frames: AtomicU64,
    video_frames: AtomicU64,
}

impl Stats {
    /// 收到的字节数（TLS 解密后的）
    pub fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }

    /// 交给宿主的画面批数：一批是同一时刻画上去的，宿主那里就是一帧
    pub fn frames(&self) -> u64 {
        self.frames.load(Ordering::Relaxed)
    }

    /// 服务器用 H.264 发来的画面数
    pub fn video_frames(&self) -> u64 {
        self.video_frames.load(Ordering::Relaxed)
    }

    fn add(counter: &AtomicU64, n: usize) {
        counter.fetch_add(n as u64, Ordering::Relaxed);
    }
}

/// 连接参数。不实现 Debug：里面有密码
pub struct Options {
    /// 主机名或 IP，和连接记录里填的一样：证书记录、CredSSP 的服务器名都用它
    pub server_name: String,
    /// 端口，证书记录按 `[主机]:端口` 记
    pub port: u16,
    pub user: String,
    pub password: Zeroizing<String>,
    /// 域；空串和 None 一样
    pub domain: Option<String>,
    /// 想要的桌面大小（物理像素），服务器可能调整（宽度会取偶数、限在 200～8192）
    pub width: u16,
    pub height: u16,
    /// 本机屏幕的缩放比例（百分比，界面的 devicePixelRatio × 100，Mac 的 Retina 屏是 200）。
    /// 告诉 Windows 按这个比例放大文字和界面，不然按物理像素要的分辨率下字只有本机的一半大。
    /// 不在 100～500 之间时按 100
    pub scale: u32,
    /// 开剪贴板通道（只传文字）
    pub clipboard: bool,
    /// 开声音通道，在本机播放
    pub audio: bool,
    /// 挂上设备重定向通道，以后可以用 [`Command::DriveShare`] 公布虚拟盘（[`crate::drive`]）。
    /// 只挂通道、只报“支持驱动器”，不公布任何设备
    pub drive: bool,
    /// known_hosts 全文，证书比对用
    pub known_hosts: String,
    /// 用户选了“仅本次接受”的证书指纹（`SHA256:…`），不写进记录
    pub trust_once: Option<String>,
    /// 有它才向服务器报支持 H.264
    pub h264: Option<H264Factory>,
    /// 告诉服务器的本机名，超过 15 个字符截断
    pub client_name: String,
}

/// TLS 由宿主做（桌面端 tokio-rustls，用 [`crate::tls::client_config`]）。`S` 是明文的流（如 `TcpStream`）
pub trait TlsUpgrade<S> {
    /// 加密后的流，包成 ironrdp-async 能读写的类型（tokio 下是 `TokioStream<TlsStream<TcpStream>>`）
    type Output: StreamWrapper + FramedRead + FramedWrite;

    /// 握手。`server_name` 是 [`Options::server_name`]，IP 时宿主自己处理（不发 SNI）
    fn upgrade(
        self,
        stream: S,
        server_name: &str,
    ) -> impl Future<Output = io::Result<Upgraded<<Self::Output as StreamWrapper>::InnerStream>>>;
}

/// 握手完成的 TLS 流和服务器证书
pub struct Upgraded<T> {
    pub stream: T,
    /// 服务器证书链的第一张（DER）
    pub cert_der: Vec<u8>,
    /// 给界面看的版本名，如 `TLSv1.3`
    pub tls_version: String,
}

/// 连接失败的原因。消息文字是中文，服务器给的部分已清洗，不含密码
#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    /// 证书没记过或变了，还没发出任何身份验证数据
    #[error("服务器证书未通过校验")]
    Cert { check: CertCheck, info: CertInfo },
    /// 用户名或密码不正确
    #[error("用户名或密码不正确")]
    Auth,
    #[error("{0}")]
    Network(String),
    #[error("{0}")]
    Protocol(String),
}

/// 连好的会话，交给 [`run`]
pub struct Connected<T> {
    pub cert: CertInfo,
    pub tls_version: String,
    /// 是否经过网络级别身份验证（NLA / CredSSP）。xrdp 一般没有
    pub nla: bool,
    /// 服务器定下的桌面大小
    pub width: u16,
    pub height: u16,
    /// 连接时告诉服务器的缩放比例（已按 [`desktop_scale`] 规整）
    scale: u32,
    framed: Framed<T>,
    stage: ActiveStage,
    factory: ConnectionActivationFactory,
    audio: Option<audio::Queue>,
    pub stats: Arc<Stats>,
}

/// 宿主发给会话的指令
#[derive(Clone, PartialEq, Eq)]
pub enum Command {
    Input(Vec<InputEvent>),
    /// 以键盘方式输入一段文字（常用来输密码），最多 1000 个字符
    TypeText(String),
    /// 窗口大小或屏幕缩放比例变了（`scale` 同 [`Options::scale`]）；服务器开了调分辨率通道才生效，
    /// 没开就忽略（界面退回缩放）
    Resize { width: u16, height: u16, scale: u32 },
    /// 本机剪贴板有新文字
    Clipboard(String),
    /// 把这些文件放进虚拟盘并向 Windows 公布（`\\tsclient\EverShell`）；已经公布着的换掉内容。
    /// 结果经 [`Event::Drive`] 报回：接受、拒绝，或这次连接没开虚拟盘
    DriveShare(DriveFiles),
    /// 虚拟盘用完了：清空内容，设备留着（[`crate::drive`] 说了为什么不撤）
    DrivePark,
    /// 撤掉虚拟盘，清空内容
    DriveUnshare,
    /// 宿主画完了这么多字节的画面（[`Event::Frame`] 的 `rgba` 长度之和）
    Ack(usize),
    /// 换了接收画面的宿主（会话搬到别的窗口），要从头画：之前发出去的画面不再等回执，压着没发的作废，
    /// 先发 [`Event::Resized`]（当前大小，没变也发），再发一幅盖住整个桌面的 [`Event::Frame`]。
    /// 回压从这一幅重新算，之后的回执只算新宿主的
    Refresh,
    /// 取画面上一块矩形的摘要（[`crate::probe::summarize`]，坐标是远程桌面的像素），经 [`Event::Probe`] 带着同一个 `id` 报回。
    /// 自动安装用它确认「运行」窗口打开了再输入命令
    Probe { id: u64, x: u16, y: u16, w: u16, h: u16 },
    Close,
}

/// 手写 Debug：输入的文字和剪贴板内容常常是密码，不进日志
impl fmt::Debug for Command {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Input(events) => f.debug_tuple("Input").field(&events.len()).finish(),
            Self::TypeText(text) => write!(f, "TypeText(<{} 个字符>)", text.chars().count()),
            Self::Resize { width, height, scale } => write!(f, "Resize({width} × {height}, {scale}%)"),
            Self::Clipboard(text) => write!(f, "Clipboard(<{} 个字符>)", text.chars().count()),
            Self::DriveShare(files) => write!(f, "DriveShare(<{} 个文件>)", files.len()),
            Self::DriveUnshare => f.write_str("DriveUnshare"),
            Self::DrivePark => f.write_str("DrivePark"),
            Self::Ack(bytes) => write!(f, "Ack({bytes})"),
            Self::Refresh => f.write_str("Refresh"),
            Self::Probe { id, x, y, w, h } => write!(f, "Probe({id}: {x},{y} {w} × {h})"),
            Self::Close => f.write_str("Close"),
        }
    }
}

/// 会话发给宿主的事件
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// 画面的一块，RGBA、不透明、行间无填充。宿主画完后回 [`Command::Ack`]
    Frame { x: u16, y: u16, w: u16, h: u16, rgba: Vec<u8> },
    /// 桌面大小变了（或宿主发了 [`Command::Refresh`]），之后的第一块画面是整幅
    Resized { width: u16, height: u16 },
    Pointer(Pointer),
    /// 远程复制的文字，已去掉控制字符、换行统一成 `\n`
    Clipboard(String),
    /// 一段声音，交错的 16 位 PCM
    Audio { rate: u32, channels: u8, pcm: Vec<i16> },
    TypeTextError(TypeTextError),
    /// 虚拟盘的状态和进度文件（进度是原始字节、不可信，见 [`DriveEvent::Progress`]）
    Drive(DriveEvent),
    /// [`Command::Probe`] 的结果
    Probe { id: u64, summary: Vec<u8> },
}

/// 远程的鼠标指针
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pointer {
    Default,
    Hidden,
    /// RGBA（非预乘）、行间无填充，`hot_x`、`hot_y` 是热点
    Bitmap { w: u16, h: u16, hot_x: u16, hot_y: u16, rgba: Vec<u8> },
}

/// 连接：协商 → TLS（宿主做）→ 比对证书 → CredSSP（NLA）→ 能力交换。
///
/// 证书不通过时返回 [`ConnectError::Cert`]，**此时还没发出任何身份验证数据**；
/// 服务器不走 NLA 时（xrdp），密码在证书通过之后随登录信息发出。
pub async fn connect<S, U>(framed: Framed<S>, upgrade: U, opts: Options) -> Result<Connected<U::Output>, ConnectError>
where
    S: StreamWrapper + FramedRead + FramedWrite,
    U: TlsUpgrade<S::InnerStream>,
{
    let mut framed = framed;
    let audio = opts.audio.then(audio::Queue::default);
    let stats = Arc::new(Stats::default());
    let mut connector = channels(
        ClientConnector::new(connector_config(&opts, &opts.password), SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)),
        opts.clipboard,
        audio.as_ref(),
        opts.drive.then(|| opts.client_name.chars().take(CLIENT_NAME_MAX).collect()),
        Graphics { h264: opts.h264.clone(), stats: stats.clone() },
    );

    let should_upgrade = ironrdp_async::connect_begin(&mut framed, &mut connector).await.map_err(|e| connect_error(&e))?;
    // 协商阶段服务器只回一个确认，后面紧跟的应该是 TLS 握手；缓冲里多出来的字节说明对方不对劲
    let (stream, leftover) = framed.into_inner();
    if !leftover.is_empty() {
        return Err(ConnectError::Protocol("连接失败：服务器在协商后发来多余数据".into()));
    }

    let upgraded = upgrade.upgrade(stream, &opts.server_name).await.map_err(|e| tls_error(&e))?;
    let info = cert::inspect(&upgraded.cert_der);
    if opts.trust_once.as_deref() != Some(info.fingerprint.as_str()) {
        match known::check(&opts.known_hosts, &opts.server_name, opts.port, &info) {
            CertCheck::Trusted => {}
            check => return Err(ConnectError::Cert { check, info }),
        }
    }
    let public_key = cert::server_public_key(&upgraded.cert_der)
        .ok_or_else(|| ConnectError::Protocol("连接失败：无法读取服务器证书中的公钥".into()))?;

    let marker = ironrdp_async::mark_as_upgraded(should_upgrade, &mut connector);
    let mut framed = Framed::<U::Output>::new(upgraded.stream);
    let nla = connector.should_perform_credssp();
    if nla {
        credssp(&mut connector, &mut framed, &opts.server_name, public_key.clone()).await?;
    }
    let outcome = ironrdp_async::connect_finalize(
        marker,
        connector,
        &mut framed,
        &mut NoNetwork,
        ServerName::new(opts.server_name.clone()),
        public_key,
        None,
    )
    .await
    .map_err(|e| connect_error(&e))?;
    let result = match outcome {
        ConnectionOutcome::Connected(result) => result,
        ConnectionOutcome::Redirected(_) => {
            return Err(ConnectError::Protocol("连接失败：服务器要求转到其他计算机（负载均衡重定向），暂不支持".into()));
        }
    };

    // 分辨率变化时的重新激活要用连接配置；IronRDP 自带的那份里有密码，换一份没有密码的
    let factory = ConnectionActivationFactory::new(
        connector_config(&opts, ""),
        result.io_channel_id,
        result.user_channel_id,
    );
    let stage = ActiveStageBuilder {
        static_channels: result.static_channels,
        user_channel_id: result.user_channel_id,
        io_channel_id: result.io_channel_id,
        message_channel_id: result.message_channel_id,
        share_id: result.share_id,
        compression_type: result.compression_type,
        enable_server_pointer: result.enable_server_pointer,
        pointer_software_rendering: result.pointer_software_rendering,
    }
    .build();
    Ok(Connected {
        cert: info,
        tls_version: upgraded.tls_version,
        nla,
        width: result.desktop_size.width,
        height: result.desktop_size.height,
        scale: desktop_scale(opts.scale),
        framed,
        stage,
        factory,
        audio,
        stats,
    })
}

/// 收发循环，直到会话结束。`commands` 结束和 [`Command::Close`] 一样；`sink` 收事件，不要在里面阻塞
pub async fn run<T, C, F>(conn: Connected<T>, commands: C, sink: F) -> Exit
where
    T: FramedRead + FramedWrite,
    C: Stream<Item = Command> + Unpin,
    F: FnMut(Event),
{
    let image = DecodedImage::new(PixelFormat::RgbA32, conn.width, conn.height);
    let mut session = Session {
        framed: conn.framed,
        stage: conn.stage,
        image,
        factory: conn.factory,
        input: Input::new(),
        frames: Frames::default(),
        dirty: Vec::new(),
        audio: conn.audio,
        stats: conn.stats,
        sink,
        size: (conn.width, conn.height),
        wanted: None,
        sent: Some((u32::from(conn.width), u32::from(conn.height), conn.scale)),
        closing: false,
    };
    match session.drive(commands).await {
        Ok(never) => match never {},
        Err(exit) => exit,
    }
}

struct Session<T, F> {
    framed: Framed<T>,
    stage: ActiveStage,
    image: DecodedImage,
    factory: ConnectionActivationFactory,
    input: Input,
    frames: Frames,
    /// 这一批画面更新的脏区，批末一起切块发出
    dirty: Vec<Rect>,
    audio: Option<audio::Queue>,
    stats: Arc<Stats>,
    sink: F,
    /// 宿主知道的桌面大小
    size: (u16, u16),
    /// 宿主最近要的窗口大小和缩放比例，等调分辨率通道就绪后发
    wanted: Option<(u16, u16, u32)>,
    /// 上次发给服务器的桌面大小和缩放比例（已规整），同样的不重复发
    sent: Option<(u32, u32, u32)>,
    closing: bool,
}

impl<T, F> Session<T, F>
where
    T: FramedRead + FramedWrite,
    F: FnMut(Event),
{
    async fn drive<C>(&mut self, mut commands: C) -> Result<Infallible, Exit>
    where
        C: Stream<Item = Command> + Unpin,
    {
        // 不先发整幅黑图：宿主按 Connected 的宽高建画布，服务器连上后自己会把整个桌面画一遍
        loop {
            // 指令放前面：两边都就绪时先处理输入，服务器狂发画面时键盘鼠标也不卡。
            // read_pdu 可以安全地中途放弃（没读完的字节留在缓冲里），所以能放进 select
            let next = {
                let pdu = pin!(self.framed.read_pdu());
                match select(commands.next(), pdu).await {
                    Either::Left((command, _)) => Either::Left(command),
                    Either::Right((pdu, _)) => Either::Right(pdu),
                }
            };
            match next {
                Either::Left(None) | Either::Left(Some(Command::Close)) => return Err(self.close().await),
                Either::Left(Some(command)) => self.command(command).await?,
                Either::Right(pdu) => {
                    let (action, frame) = pdu.map_err(|e| exit::from_io(&e))?;
                    self.pdu(action, &frame).await?;
                    // 已经到了的接着处理完，攒成一批再出画面
                    for _ in 0..BATCH_MAX {
                        let Some(pdu) = self.framed.read_pdu().now_or_never() else { break };
                        let (action, frame) = pdu.map_err(|e| exit::from_io(&e))?;
                        self.pdu(action, &frame).await?;
                    }
                }
            }
            self.after_batch().await?;
        }
    }

    async fn command(&mut self, command: Command) -> Result<(), Exit> {
        match command {
            Command::Input(events) => {
                let events = self.input.apply(&events);
                self.send_input(&events).await?;
            }
            Command::TypeText(text) => match self.input.type_text(&text) {
                Ok(events) => self.send_input(&events).await?,
                Err(e) => (self.sink)(Event::TypeTextError(e)),
            },
            Command::Resize { width, height, scale } => self.wanted = Some((width, height, scale)),
            Command::Clipboard(text) => {
                if let Some(backend) = self
                    .stage
                    .get_svc_processor_mut::<CliprdrClient>()
                    .and_then(|c| c.downcast_backend_mut::<TextClipboard>())
                {
                    backend.set_local(text);
                }
            }
            Command::DriveShare(files) => self.with_drive(|channel| channel.share(files)).await?,
            Command::DriveUnshare => self.with_drive(DriveChannel::unshare).await?,
            Command::DrivePark => {
                self.with_drive(|channel| {
                    channel.park();
                    Vec::new()
                })
                .await?;
            }
            Command::Ack(bytes) => {
                let (w, h) = (self.image.width(), self.image.height());
                if let Some((r, rgba)) = self.frames.ack(bytes, self.image.data(), w, h) {
                    Stats::add(&self.stats.frames, 1);
                    (self.sink)(Event::Frame { x: r.x, y: r.y, w: r.w, h: r.h, rgba });
                }
            }
            Command::Refresh => self.refresh(),
            Command::Probe { id, x, y, w, h } => {
                let summary = probe::summarize(self.image.data(), self.image.width(), self.image.height(), x, y, w, h);
                (self.sink)(Event::Probe { id, summary });
            }
            Command::Close => return Err(self.close().await),
        }
        Ok(())
    }

    async fn send_input(&mut self, events: &[FastPathInputEvent]) -> Result<(), Exit> {
        if events.is_empty() {
            return Ok(());
        }
        let outputs = self.stage.process_fastpath_input(&mut self.image, events).map_err(|e| session_error(&e))?;
        self.take_damage();
        self.outputs(outputs).await
    }

    async fn pdu(&mut self, action: Action, frame: &[u8]) -> Result<(), Exit> {
        Stats::add(&self.stats.bytes, frame.len());
        let received_at = self.framed.last_read_at();
        let outputs = self
            .stage
            .process(&mut self.image, action, frame, received_at)
            .map_err(|e| session_error(&e))?;
        self.take_damage();
        self.outputs(outputs).await
    }

    /// 记下这次处理改了哪些块。不用 [`ActiveStageOutput::GraphicsUpdate`]：图形通道的一帧只报一个外接矩形，
    /// 左上角和右下角各变一点就成了整屏
    fn take_damage(&mut self) {
        let regions = self.stage.take_damage_regions();
        self.dirty.extend(regions.iter().map(|r| Rect::inclusive(r.left, r.top, r.right, r.bottom)));
    }

    async fn outputs(&mut self, outputs: Vec<ActiveStageOutput>) -> Result<(), Exit> {
        for output in outputs {
            match output {
                ActiveStageOutput::ResponseFrame(bytes) => self.write(&bytes).await?,
                ActiveStageOutput::PointerDefault => (self.sink)(Event::Pointer(Pointer::Default)),
                ActiveStageOutput::PointerHidden => (self.sink)(Event::Pointer(Pointer::Hidden)),
                ActiveStageOutput::PointerBitmap(p) => (self.sink)(Event::Pointer(pointer(&p))),
                ActiveStageOutput::Terminate(reason) => return Err(exit::from_disconnect(&reason, self.closing)),
                ActiveStageOutput::DeactivateAll => self.reactivate().await?,
                ActiveStageOutput::ServerRedirection(_) => {
                    return Err(Exit {
                        kind: ExitKind::Protocol,
                        message: Some("服务器要求转到其他计算机（负载均衡重定向），暂不支持".into()),
                    });
                }
                // 其余（画面更新已由 take_damage 记下；服务器移动指针、会话信息、自动重连票据、网络探测结果等）用不上
                _ => {}
            }
        }
        Ok(())
    }

    /// 服务器换了桌面大小（调分辨率之后）会先停用再重新激活：跑完激活序列，换一幅新的整图
    async fn reactivate(&mut self) -> Result<(), Exit> {
        let mut sequence = self.factory.create();
        let mut buf = WriteBuf::new();
        loop {
            ironrdp_async::single_sequence_step(&mut self.framed, &mut sequence, &mut buf)
                .await
                .map_err(|e| connector_exit(&e))?;
            match sequence.connection_activation_state() {
                ConnectionActivationState::Finalized {
                    desktop_size,
                    share_id,
                    enable_server_pointer,
                    pointer_software_rendering,
                    static_channel_chunk_size,
                    ..
                } => {
                    if !self.stage.reactivate(
                        sequence.io_channel_id(),
                        sequence.user_channel_id(),
                        share_id,
                        enable_server_pointer,
                        pointer_software_rendering,
                        static_channel_chunk_size,
                    ) {
                        return Err(protocol_exit("服务器在重新激活时给出无效的通道参数".into()));
                    }
                    self.image = DecodedImage::new(PixelFormat::RgbA32, desktop_size.width, desktop_size.height);
                    self.frames.resized();
                    self.dirty.clear();
                    self.dirty.push(self.full_rect());
                    self.size = (desktop_size.width, desktop_size.height);
                    (self.sink)(Event::Resized { width: desktop_size.width, height: desktop_size.height });
                    return Ok(());
                }
                ConnectionActivationState::Redirected { .. } => {
                    return Err(protocol_exit("服务器要求转到其他计算机（负载均衡重定向），暂不支持".into()));
                }
                _ => {}
            }
        }
    }

    /// 宿主要从头画（[`Command::Refresh`]）：解码后的整幅图一直是最新的，直接报大小、发整幅。
    /// 这一批还没发的脏区已经包含在整幅里
    fn refresh(&mut self) {
        let (width, height) = (self.image.width(), self.image.height());
        self.dirty.clear();
        self.size = (width, height);
        (self.sink)(Event::Resized { width, height });
        if let Some((r, rgba)) = self.frames.refresh(self.image.data(), width, height) {
            (self.sink)(Event::Frame { x: r.x, y: r.y, w: r.w, h: r.h, rgba });
        }
    }

    /// 对虚拟盘通道做一件事，发出它要发的消息。这次连接没开虚拟盘时报 [`DriveEvent::Unavailable`]
    async fn with_drive(&mut self, f: impl FnOnce(&mut DriveChannel) -> Vec<SvcMessage>) -> Result<(), Exit> {
        let Some(channel) = self.stage.get_svc_processor_mut::<DriveChannel>() else {
            (self.sink)(Event::Drive(DriveEvent::Unavailable));
            return Ok(());
        };
        let messages = f(channel);
        if !messages.is_empty() {
            let bytes = self
                .stage
                .process_svc_processor_messages(SvcProcessorMessages::<DriveChannel>::new(messages))
                .map_err(|e| session_error(&e))?;
            self.write(&bytes).await?;
        }
        Ok(())
    }

    /// 一批处理完：剪贴板、虚拟盘、声音、调分辨率，最后出画面
    async fn after_batch(&mut self) -> Result<(), Exit> {
        self.clipboard().await?;
        if let Some(channel) = self.stage.get_svc_processor_mut::<DriveChannel>() {
            for event in channel.take_events() {
                (self.sink)(Event::Drive(event));
            }
        }
        if let Some(queue) = &self.audio {
            for chunk in audio::drain(queue) {
                (self.sink)(Event::Audio { rate: chunk.rate, channels: chunk.channels, pcm: chunk.pcm });
            }
        }
        self.resize().await?;
        // 走图形通道时，换桌面大小不停用会话，只在通道里重置一下，整幅图跟着变了大小
        let size = (self.image.width(), self.image.height());
        if size != self.size {
            self.size = size;
            self.frames.resized();
            (self.sink)(Event::Resized { width: size.0, height: size.1 });
        }
        if !self.dirty.is_empty() {
            let dirty = std::mem::take(&mut self.dirty);
            let (w, h) = (self.image.width(), self.image.height());
            let blocks = self.frames.flush(self.image.data(), w, h, &dirty);
            if !blocks.is_empty() {
                Stats::add(&self.stats.frames, 1);
            }
            for (r, rgba) in blocks {
                (self.sink)(Event::Frame { x: r.x, y: r.y, w: r.w, h: r.h, rgba });
            }
        }
        Ok(())
    }

    /// 把剪贴板后端记下的事做掉。剪贴板出错不影响会话，忽略
    async fn clipboard(&mut self) -> Result<(), Exit> {
        let Some(cliprdr) = self.stage.get_svc_processor_mut::<CliprdrClient>() else {
            return Ok(());
        };
        let Some((actions, formats)) =
            cliprdr.downcast_backend_mut::<TextClipboard>().map(|b| (b.take_actions(), b.formats()))
        else {
            return Ok(());
        };
        let mut messages = Vec::new();
        let mut texts = Vec::new();
        for action in actions {
            let message = match action {
                clipboard::Action::Advertise => cliprdr.initiate_copy(&formats).ok(),
                clipboard::Action::Paste if cliprdr.is_ready() => {
                    cliprdr.initiate_paste(ClipboardFormatId::CF_UNICODETEXT).ok()
                }
                clipboard::Action::Paste => None,
                clipboard::Action::Reply(reply) => cliprdr.submit_format_data(reply).ok(),
                clipboard::Action::Remote(text) => {
                    texts.push(text);
                    None
                }
            };
            messages.extend(message);
        }
        for text in texts {
            (self.sink)(Event::Clipboard(text));
        }
        for message in messages {
            let bytes = self.stage.process_svc_processor_messages(message).map_err(|e| session_error(&e))?;
            self.write(&bytes).await?;
        }
        Ok(())
    }

    /// 调分辨率（连同缩放比例）：通道就绪才发；服务器没开这个通道就丢掉请求（界面退回缩放）
    async fn resize(&mut self) -> Result<(), Exit> {
        let Some((width, height, scale)) = self.wanted else {
            return Ok(());
        };
        match self.stage.display_control_ready() {
            None => {
                self.wanted = None;
                return Ok(());
            }
            Some(false) => return Ok(()),
            Some(true) => self.wanted = None,
        }
        let (width, height) = MonitorLayoutEntry::adjust_display_size(u32::from(width), u32::from(height));
        let scale = desktop_scale(scale);
        if self.sent == Some((width, height, scale)) {
            return Ok(());
        }
        // 发不出去（布局不合法之类）不影响会话，下次再要别的大小时重试
        let Ok(layout) = monitor_layout(width, height, scale) else {
            return Ok(());
        };
        if let Some(Ok(bytes)) = self.stage.encode_monitor_layout(&layout) {
            self.write(&bytes).await?;
            self.sent = Some((width, height, scale));
        }
        Ok(())
    }

    /// 用户关闭：告诉服务器要断开（不等回复，也不在乎发没发出去），会话照常保留在服务器上
    async fn close(&mut self) -> Exit {
        self.closing = true;
        if let Ok(outputs) = self.stage.graceful_shutdown() {
            for output in outputs {
                if let ActiveStageOutput::ResponseFrame(bytes) = output {
                    let _ = self.framed.write_all(&bytes).await;
                }
            }
        }
        Exit { kind: ExitKind::Closed, message: None }
    }

    async fn write(&mut self, bytes: &[u8]) -> Result<(), Exit> {
        if bytes.is_empty() {
            return Ok(());
        }
        self.framed.write_all(bytes).await.map_err(|e| exit::from_io(&e))
    }

    fn full_rect(&self) -> Rect {
        Rect { x: 0, y: 0, w: self.image.width(), h: self.image.height() }
    }
}

/// 连接参数换成 IronRDP 的配置。`password` 单独传：重新激活用的那份传空串
#[expect(deprecated, reason = "Config 没有 Default，旧字段 enable_audio_playback 也得填；声音去向以 audio_playback_mode 为准")]
fn connector_config(opts: &Options, password: &str) -> Config {
    let (width, height) = MonitorLayoutEntry::adjust_display_size(u32::from(opts.width), u32::from(opts.height));
    Config {
        desktop_size: DesktopSize {
            width: u16::try_from(width).unwrap_or(u16::MAX),
            height: u16::try_from(height).unwrap_or(u16::MAX),
        },
        monitor_layout: None,
        desktop_scale_factor: desktop_scale(opts.scale),
        // 屏幕的实际尺寸（毫米）浏览器拿不到，不报（发 0，服务器忽略）；缩放比例不依赖它
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: Some(device_scale(desktop_scale(opts.scale)).value()),
        monitor_extended_layout: None,
        relative_mouse_input: false,
        // TLS 和 NLA 都报上：Windows 选 NLA，没有 NLA 的 xrdp 选 TLS。旧式 RDP 安全层 IronRDP 没实现，不报
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword { username: opts.user.clone(), password: password.to_owned() },
        domain: opts.domain.clone().filter(|d| !d.is_empty()),
        client_build: 0,
        client_name: opts.client_name.chars().take(CLIENT_NAME_MAX).collect(),
        keyboard_type: KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        // 扫描码按美式键盘发，键盘布局由服务器上的设置决定
        keyboard_layout: 0,
        connection_type: ConnectionType::Lan,
        ime_file_name: String::new(),
        bitmap: None,
        dig_product_id: String::new(),
        client_dir: String::new(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: RailSupportLevel::empty(),
        platform: platform(),
        hardware_id: None,
        request_data: None,
        // 没有 NLA 的服务器（xrdp）不在握手时验密码：不带上的话，连上会停在服务器自己的登录界面
        autologon: true,
        enable_audio_playback: opts.audio,
        // 声音放在本机，或者哪儿都不放（不留在远程计算机上）
        audio_playback_mode: Some(if opts.audio { AudioPlaybackMode::Client } else { AudioPlaybackMode::Disabled }),
        enable_audio_capture: false,
        // 默认值会关掉菜单动画和“拖动时显示窗口内容”。有了图形通道，这些动起来也不费多少流量
        performance_flags: PerformanceFlags::ENABLE_FONT_SMOOTHING | PerformanceFlags::ENABLE_DESKTOP_COMPOSITION,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        // 批量压缩不开：xrdp 压缩后的数据 IronRDP 解不对（meatshell 踩过），局域网也用不着
        compression_type: None,
        // 指针由本机画（宿主用 CSS 光标），画面里不带指针
        enable_server_pointer: true,
        pointer_software_rendering: false,
        multitransport_flags: None,
        // 图形通道（EGFX）。不报的话 Windows 当成 RDP 7.1 以前的老客户端，退回一小块一小块的无损位图
        support_dyn_vc_gfx_protocol: true,
        // 报 RDP 5 以上（IronRDP 0.12 及以前的固定值）；相对鼠标不开，用不着报更高的版本
        rdp_version: gcc::RdpVersion::V5_PLUS,
    }
}

/// 告诉服务器的缩放比例：100～500 原样，其他（界面没量到、给错了）按 100，即不缩放
fn desktop_scale(scale: u32) -> u32 {
    if (SCALE_MIN..=SCALE_MAX).contains(&scale) { scale } else { SCALE_MIN }
}

/// 设备缩放比例：MS-RDPBCGR（客户端核心数据的 deviceScaleFactor）和 MS-RDPEDISP 只认 100、140、180，
/// 取离桌面缩放比例最近的一个，正好在中间的取大的（120 → 140，160 → 180）。
/// 连接和调分辨率用同一张表（ironrdp-displaycontrol 自带的推导按“够不够得着”分档，125 会归到 100，不用它）
fn device_scale(desktop_scale: u32) -> DeviceScaleFactor {
    match desktop_scale {
        ..120 => DeviceScaleFactor::Scale100Percent,
        120..160 => DeviceScaleFactor::Scale140Percent,
        _ => DeviceScaleFactor::Scale180Percent,
    }
}

/// 调分辨率时发的显示器布局：一台主显示器，带缩放比例；实际尺寸不报（同连接时）
fn monitor_layout(width: u32, height: u32, scale: u32) -> ironrdp_pdu::EncodeResult<DisplayControlMonitorLayout> {
    let orientation = if width < height { MonitorOrientation::Portrait } else { MonitorOrientation::Landscape };
    let entry = MonitorLayoutEntry::new_primary(width, height)?
        .with_orientation(orientation)
        .with_desktop_scale_factor(scale)?
        .with_device_scale_factor(device_scale(scale));
    DisplayControlMonitorLayout::new(&[entry])
}

fn platform() -> MajorPlatformType {
    if cfg!(target_os = "macos") {
        MajorPlatformType::MACINTOSH
    } else if cfg!(windows) {
        MajorPlatformType::WINDOWS
    } else {
        MajorPlatformType::UNIX
    }
}

/// 挂上通道：动态通道（调分辨率、声音）、剪贴板、声音的静态通道，和虚拟盘（`drive` 是告诉服务器的本机名）
fn channels(
    connector: ClientConnector,
    clipboard: bool,
    audio: Option<&audio::Queue>,
    drive: Option<String>,
    graphics: Graphics,
) -> ClientConnector {
    let mut drdynvc = DrdynvcClient::new()
        .with_dynamic_channel(DisplayControlClient::new(|_| Ok(Vec::new())))
        // 服务器可能关掉再开（重新激活、登录前后），每次从头来
        .with_dynamic_channel_factory(GRAPHICS_CHANNEL, move || graphics.client());
    let mut connector = connector;
    if let Some(queue) = audio {
        // Windows 8 起先试动态通道，不行再走静态的 RDPSND；两个都挂上，共用一个队列
        let state = RdpsndDvcState::new(Box::new(Player::new(queue.clone())));
        drdynvc = drdynvc.with_dynamic_channel_factory(DVC_CHANNEL_NAME, move || state.channel());
        connector = connector.with_static_channel(Rdpsnd::new(Box::new(Player::new(queue.clone()))));
    }
    connector = connector.with_static_channel(drdynvc);
    if clipboard {
        connector = connector.with_static_channel(CliprdrClient::new(Box::new(TextClipboard::default())));
    }
    if let Some(computer_name) = drive {
        // Windows 只在客户端也报了静态声音通道 RDPSND 时才在设备重定向通道上说话（MS-RDPEFS 附录 A <1>）。
        // 没开声音时挂一个什么都不放的：声音去向报的是“不放”，服务器也不会发声音过来
        if audio.is_none() {
            connector = connector.with_static_channel(Rdpsnd::new(Box::new(NoopRdpsndBackend)));
        }
        connector = connector.with_static_channel(DriveChannel::new(computer_name));
    }
    connector
}

/// 图形通道。解出来的画面由 ironrdp-session 合成到整幅图上，这里管报能力、记视频帧数
#[derive(Clone)]
struct Graphics {
    h264: Option<H264Factory>,
    stats: Arc<Stats>,
}

impl Graphics {
    /// 通道每次打开都从头来。每个绘图面各用一个解码器：它们是各自独立的 H.264 流
    fn client(&self) -> GraphicsPipelineClient {
        let handler = Box::new(self.clone());
        let Some(h264) = self.h264.clone() else {
            return GraphicsPipelineClient::new(handler, None);
        };
        GraphicsPipelineClient::new(handler, h264()).with_h264_decoder_factory(Box::new(move || h264()))
    }
}

impl GraphicsPipelineHandler for Graphics {
    /// 从新到旧都报上，服务器挑它认识的最新的。要 H.264 的那几个，没有解码器时 ironrdp-egfx 会自己去掉，
    /// 剩下的由 Windows 用 RemoteFX 渐进编码和 ClearCodec 发。都不报“小缓存”：缓存 100 MB，滚动、切换窗口时旧内容不用重传
    fn capabilities(&self) -> Vec<GraphicsCapabilitySet> {
        let v81 = if self.h264.is_some() { CapabilitiesV81Flags::AVC420_ENABLED } else { CapabilitiesV81Flags::empty() };
        vec![
            GraphicsCapabilitySet::V10_7 { flags: CapabilitiesV107Flags::empty() },
            GraphicsCapabilitySet::V10_6 { flags: CapabilitiesV104Flags::empty() },
            GraphicsCapabilitySet::V10_5 { flags: CapabilitiesV104Flags::empty() },
            GraphicsCapabilitySet::V10_4 { flags: CapabilitiesV104Flags::empty() },
            GraphicsCapabilitySet::V8_1 { flags: v81 },
            GraphicsCapabilitySet::V8 { flags: CapabilitiesV8Flags::empty() },
        ]
    }

    fn on_bitmap_updated(&mut self, update: &BitmapUpdate) {
        if matches!(update.codec_id, Codec1Type::Avc420 | Codec1Type::Avc444 | Codec1Type::Avc444v2) {
            Stats::add(&self.stats.video_frames, 1);
        }
    }
}

/// NLA：自己跑 CredSSP（而不是交给 connect_finalize），这样这一段的错误能单独归类
async fn credssp<T>(
    connector: &mut ClientConnector,
    framed: &mut Framed<T>,
    server_name: &str,
    public_key: Vec<u8>,
) -> Result<(), ConnectError>
where
    T: FramedRead + FramedWrite,
{
    let ClientConnectorState::Credssp { selected_protocol, .. } = connector.state else {
        return Err(ConnectError::Protocol("连接失败：连接状态不正确".into()));
    };
    // 只用 NTLM，不开 Kerberos（要连域控，也不想引入 sspi 的网络客户端）
    let (sequence, request) = CredsspSequence::init(
        connector.config.credentials.clone(),
        connector.config.domain.as_deref(),
        selected_protocol,
        ServerName::new(server_name.to_owned()),
        public_key,
        CredsspAuth::Ntlm,
    )
    .map_err(|e| credssp_error(&e))?;
    let mut buf = WriteBuf::new();
    ironrdp_async::perform_credssp(framed, &mut NoNetwork, &mut buf, sequence, request)
        .await
        .map_err(|e| credssp_error(&e))?;
    connector.mark_credssp_as_done();
    Ok(())
}

/// 不开 Kerberos，CredSSP 用不到网络请求
struct NoNetwork;

impl NetworkClient for NoNetwork {
    fn send(&mut self, _request: &NetworkRequest) -> impl Future<Output = ConnectorResult<Vec<u8>>> {
        std::future::ready(Err(ConnectorError::new("Kerberos", ConnectorErrorKind::General)))
    }
}

/// 错误链里的 I/O 错误
fn io_error<'a>(err: &'a (dyn std::error::Error + 'static)) -> Option<&'a io::Error> {
    let mut current = Some(err);
    while let Some(e) = current {
        if let Some(io) = e.downcast_ref::<io::Error>() {
            return Some(io);
        }
        current = e.source();
    }
    None
}

fn detail(text: &str) -> String {
    untrusted(text, DETAIL_MAX)
}

/// 协商和能力交换阶段的错误
fn connect_error(err: &ConnectorError) -> ConnectError {
    match err.kind() {
        ConnectorErrorKind::Negotiation(failure) => ConnectError::Protocol(negotiation_text(failure.code())),
        ConnectorErrorKind::Credssp(_) | ConnectorErrorKind::AccessDenied => credssp_error(err),
        _ => match io_error(err) {
            Some(io) => ConnectError::Network(format!("连接中断：{}", detail(&io.to_string()))),
            None => ConnectError::Protocol(format!("连接失败：{}", detail(&err.report().to_string()))),
        },
    }
}

fn negotiation_text(code: FailureCode) -> String {
    if code == FailureCode::SSL_NOT_ALLOWED_BY_SERVER {
        "连接失败：服务器只允许旧式 RDP 安全层，请在服务器上启用 TLS 或网络级别身份验证".into()
    } else if code == FailureCode::SSL_CERT_NOT_ON_SERVER {
        "连接失败：服务器没有可用的证书，无法建立加密连接".into()
    } else if code == FailureCode::SSL_WITH_USER_AUTH_REQUIRED_BY_SERVER {
        "连接失败：服务器要求客户端证书，暂不支持".into()
    } else if code == FailureCode::ENTRA_AUTH_REQUIRED_BY_SERVER {
        "连接失败：服务器要求 Microsoft Entra ID 登录，暂不支持".into()
    } else {
        format!("连接失败：服务器拒绝安全协议协商（{}）", detail(&format!("{code:?}")))
    }
}

/// CredSSP 阶段的错误。只有服务器明说密码错（WRONG_PASSWORD、LOGON_FAILURE）才算 [`ConnectError::Auth`]：
/// 账户停用、锁定、密码过期，重输密码没用
fn credssp_error(err: &ConnectorError) -> ConnectError {
    let status = match err.kind() {
        ConnectorErrorKind::AccessDenied => return ConnectError::Protocol("身份验证失败：该用户无权远程登录此计算机".into()),
        ConnectorErrorKind::Credssp(e) => e.nstatus,
        _ => None,
    };
    let text = match status {
        Some(NStatusCode::WRONG_PASSWORD | NStatusCode::LOGON_FAILURE) => return ConnectError::Auth,
        Some(NStatusCode::ACCOUNT_RESTRICTION) => "账户受限，无法远程登录（空密码的账户默认不允许远程登录）".into(),
        Some(NStatusCode::PASSWORD_EXPIRED | NStatusCode::PASSWORD_MUST_CHANGE) => {
            "密码已过期，请先在该计算机上修改密码".into()
        }
        Some(NStatusCode::ACCOUNT_DISABLED) => "账户已停用".into(),
        Some(NStatusCode::ACCOUNT_LOCKED_OUT) => "账户已锁定，请稍后重试或联系管理员".into(),
        Some(NStatusCode::INVALID_LOGON_HOURS) => "当前时段不允许该账户登录".into(),
        Some(NStatusCode::LOGON_TYPE_NOT_GRANTED | NStatusCode::LOGON_NOT_GRANTED) => "该账户无权远程登录".into(),
        Some(code) => detail(code.name().unwrap_or("未知状态码")),
        None => match io_error(err).map(io::Error::kind) {
            // 较旧的服务器密码不对时直接断开，不给状态码
            Some(io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted) => {
                "服务器在验证过程中断开连接，可能是用户名或密码不正确".into()
            }
            Some(_) => {
                let io = io_error(err).map(ToString::to_string).unwrap_or_default();
                return ConnectError::Network(format!("身份验证失败：网络连接中断：{}", detail(&io)));
            }
            None => detail(&err.report().to_string()),
        },
    };
    ConnectError::Protocol(format!("身份验证失败：{text}"))
}

/// TLS 握手的错误。证书签名对不上（冒充）、协议版本不合，rustls 报的是 InvalidData
fn tls_error(err: &io::Error) -> ConnectError {
    let rustls_error = err.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>());
    let text = format!("TLS 握手失败：{}", detail(&err.to_string()));
    if let Some(rustls::Error::PeerIncompatible(_) | rustls::Error::AlertReceived(rustls::AlertDescription::ProtocolVersion)) =
        rustls_error
    {
        // 多半是 Windows 7 / Server 2008 R2 这类默认只开 TLS 1.0 的系统（rustls 不支持 1.0 / 1.1）
        return ConnectError::Protocol(format!(
            "{text}。服务器的加密设置可能过旧（只支持 TLS 1.0 / 1.1），请在服务器上启用 TLS 1.2"
        ));
    }
    if err.kind() == io::ErrorKind::InvalidData || rustls_error.is_some() {
        ConnectError::Protocol(text)
    } else {
        ConnectError::Network(text)
    }
}

fn session_error(err: &SessionError) -> Exit {
    protocol_exit(format!("无法处理服务器发来的数据：{}", detail(&err.report().to_string())))
}

fn connector_exit(err: &ConnectorError) -> Exit {
    match io_error(err) {
        Some(io) => exit::from_io(io),
        None => protocol_exit(format!("重新激活会话失败：{}", detail(&err.report().to_string()))),
    }
}

fn protocol_exit(message: String) -> Exit {
    Exit { kind: ExitKind::Protocol, message: Some(message) }
}

/// 服务器给的指针图像，尺寸不合理或数据长度对不上时退回默认指针
fn pointer(p: &DecodedPointer) -> Pointer {
    let (w, h) = (p.width, p.height);
    let len = usize::from(w) * usize::from(h) * 4;
    if w == 0 || h == 0 || w > POINTER_MAX || h > POINTER_MAX || p.bitmap_data.len() != len {
        return Pointer::Default;
    }
    Pointer::Bitmap {
        w,
        h,
        hot_x: p.hotspot_x.min(w - 1),
        hot_y: p.hotspot_y.min(h - 1),
        rgba: p.bitmap_data.clone(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use ironrdp_async::bytes::BytesMut;
    use ironrdp_pdu::nego::{ConnectionConfirm, ResponseFlags, SecurityProtocol};
    use ironrdp_pdu::x224::X224;

    use super::*;

    /// 内存里的流：读的是事先准备好的字节，读完就是 EOF；写的都记下来
    #[derive(Default)]
    struct Mem {
        incoming: Vec<u8>,
        written: Arc<Mutex<Vec<u8>>>,
    }

    struct MemWrapper(Mem);

    impl StreamWrapper for MemWrapper {
        type InnerStream = Mem;

        fn from_inner(stream: Mem) -> Self {
            Self(stream)
        }

        fn into_inner(self) -> Mem {
            self.0
        }

        fn get_inner(&self) -> &Mem {
            &self.0
        }

        fn get_inner_mut(&mut self) -> &mut Mem {
            &mut self.0
        }
    }

    impl FramedRead for MemWrapper {
        type ReadFut<'read> = std::future::Ready<io::Result<usize>>;

        fn read<'a>(&'a mut self, buf: &'a mut BytesMut) -> Self::ReadFut<'a> {
            let data = std::mem::take(&mut self.0.incoming);
            buf.extend_from_slice(&data);
            std::future::ready(Ok(data.len()))
        }
    }

    impl FramedWrite for MemWrapper {
        type WriteAllFut<'write> = std::future::Ready<io::Result<()>>;

        fn write_all<'a>(&'a mut self, buf: &'a [u8]) -> Self::WriteAllFut<'a> {
            self.0.written.lock().unwrap().extend_from_slice(buf);
            std::future::ready(Ok(()))
        }
    }

    /// 假的 TLS：直接给出事先准备的证书，加密后的流也是内存流
    struct FakeTls {
        cert: Vec<u8>,
        written: Arc<Mutex<Vec<u8>>>,
    }

    impl TlsUpgrade<Mem> for FakeTls {
        type Output = MemWrapper;

        async fn upgrade(self, _stream: Mem, _server_name: &str) -> io::Result<Upgraded<Mem>> {
            Ok(Upgraded {
                stream: Mem { incoming: Vec::new(), written: self.written },
                cert_der: self.cert,
                tls_version: "TLSv1.3".into(),
            })
        }
    }

    fn options(known_hosts: &str, trust_once: Option<String>) -> Options {
        Options {
            server_name: "win-test.local".into(),
            port: 3389,
            user: "tester".into(),
            password: Zeroizing::new("test-password".into()),
            domain: None,
            width: 1280,
            height: 800,
            scale: 200,
            clipboard: true,
            audio: true,
            drive: true,
            known_hosts: known_hosts.into(),
            trust_once,
            h264: None,
            client_name: "evershell-test".into(),
        }
    }

    fn test_cert() -> Vec<u8> {
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["win-test.local".to_string()]).unwrap();
        params.self_signed(&key).unwrap().der().to_vec()
    }

    /// 服务器的协商确认：选了 NLA（HYBRID）
    fn nla_confirm() -> Vec<u8> {
        let confirm = ConnectionConfirm::Response { flags: ResponseFlags::empty(), protocol: SecurityProtocol::HYBRID };
        ironrdp_pdu::encode_vec(&X224(confirm)).unwrap()
    }

    /// 跑一次连接，返回结果和 TLS 之后写出的字节
    fn try_connect(cert: &[u8], opts: Options) -> (Result<Connected<MemWrapper>, ConnectError>, Vec<u8>) {
        let tls_written = Arc::new(Mutex::new(Vec::new()));
        let framed = Framed::<MemWrapper>::new(Mem { incoming: nla_confirm(), written: Arc::default() });
        let tls = FakeTls { cert: cert.to_vec(), written: tls_written.clone() };
        let result = futures_util::FutureExt::now_or_never(connect(framed, tls, opts)).expect("内存流不会挂起");
        let written = tls_written.lock().unwrap().clone();
        (result, written)
    }

    #[test]
    fn unknown_cert_stops_before_credssp() {
        let cert = test_cert();
        let (result, written) = try_connect(&cert, options("", None));
        let Err(ConnectError::Cert { check, info }) = result else { panic!("应当是证书错误") };
        assert_eq!(check, CertCheck::Unknown);
        assert_eq!(info, cert::inspect(&cert));
        assert!(written.is_empty(), "证书没通过之前不能发出任何身份验证数据");
    }

    #[test]
    fn changed_cert_stops_before_credssp() {
        let old = test_cert();
        let line = known::line("win-test.local", 3389, &cert::inspect(&old));
        let (result, written) = try_connect(&test_cert(), options(&line, None));
        assert!(matches!(result, Err(ConnectError::Cert { check: CertCheck::Changed { .. }, .. })));
        assert!(written.is_empty());
    }

    #[test]
    fn trusted_cert_goes_on_to_credssp() {
        let cert = test_cert();
        let line = known::line("win-test.local", 3389, &cert::inspect(&cert));
        for opts in [options(&line, None), options("", Some(cert::inspect(&cert).fingerprint))] {
            let (result, written) = try_connect(&cert, opts);
            // 证书过了才开始 CredSSP；内存流随后 EOF，按“验证中被断开”报
            assert!(!written.is_empty());
            let Err(ConnectError::Protocol(message)) = result else { panic!("应当在 CredSSP 中断") };
            assert!(message.starts_with("身份验证失败："), "{message}");
            assert!(!message.contains("test-password"));
        }
    }

    #[test]
    fn eof_before_negotiation_is_network_error() {
        let framed = Framed::<MemWrapper>::new(Mem::default());
        let tls = FakeTls { cert: test_cert(), written: Arc::default() };
        let result = futures_util::FutureExt::now_or_never(connect(framed, tls, options("", None))).unwrap();
        assert!(matches!(result, Err(ConnectError::Network(_))));
    }

    fn credssp_failure(status: NStatusCode) -> ConnectorError {
        let sspi = ironrdp_connector::sspi::Error::new_with_nstatus(
            ironrdp_connector::sspi::ErrorKind::InvalidToken,
            "CredSSP server returned an error status",
            status,
        );
        ConnectorError::new("CredSSP", ConnectorErrorKind::Credssp(sspi))
    }

    #[test]
    fn only_wrong_password_is_auth() {
        for status in [NStatusCode::WRONG_PASSWORD, NStatusCode::LOGON_FAILURE] {
            assert!(matches!(credssp_error(&credssp_failure(status)), ConnectError::Auth));
        }
        let ConnectError::Protocol(locked) = credssp_error(&credssp_failure(NStatusCode::ACCOUNT_LOCKED_OUT)) else {
            panic!()
        };
        assert_eq!(locked, "身份验证失败：账户已锁定，请稍后重试或联系管理员");
        let denied = ConnectorError::new("CredSSP", ConnectorErrorKind::AccessDenied);
        assert!(matches!(credssp_error(&denied), ConnectError::Protocol(_)));
    }

    #[test]
    fn tls_errors_split_into_protocol_and_network() {
        let impostor = io::Error::new(
            io::ErrorKind::InvalidData,
            rustls::Error::InvalidCertificate(rustls::CertificateError::BadSignature),
        );
        assert!(matches!(tls_error(&impostor), ConnectError::Protocol(m) if m.starts_with("TLS 握手失败：")));
        let old = io::Error::new(
            io::ErrorKind::InvalidData,
            rustls::Error::AlertReceived(rustls::AlertDescription::ProtocolVersion),
        );
        assert!(matches!(tls_error(&old), ConnectError::Protocol(m) if m.contains("TLS 1.2")));
        assert!(matches!(tls_error(&io::Error::from(io::ErrorKind::ConnectionReset)), ConnectError::Network(_)));
    }

    /// 缩放比例：100～500 原样，范围外（含界面没量到的 0）按 100
    #[test]
    fn desktop_scale_is_limited_to_100_to_500() {
        for (given, sent) in [(0, 100), (99, 100), (100, 100), (125, 125), (200, 200), (500, 500), (501, 100), (u32::MAX, 100)] {
            assert_eq!(desktop_scale(given), sent, "{given}");
        }
    }

    /// 设备缩放比例只能是 100、140、180，取最近的，正好在中间的取大的
    #[test]
    fn device_scale_is_the_nearest_of_three() {
        for (desktop, device) in [
            (100, 100),
            (119, 100),
            (120, 140),
            (125, 140),
            (140, 140),
            (150, 140),
            (159, 140),
            (160, 180),
            (175, 180),
            (200, 180),
            (300, 180),
            (500, 180),
        ] {
            assert_eq!(device_scale(desktop).value(), device, "{desktop}");
        }
    }

    /// 连接时把缩放比例填进客户端核心数据
    #[test]
    fn connector_config_carries_scale() {
        let config = connector_config(&options("", None), "");
        assert_eq!((config.desktop_scale_factor, config.device_scale_factor), (200, Some(180)));
        let config = connector_config(&Options { scale: 0, ..options("", None) }, "");
        assert_eq!((config.desktop_scale_factor, config.device_scale_factor), (100, Some(100)));
        assert_eq!(config.desktop_physical_size, None);
    }

    /// 调分辨率的布局：一台主显示器，带两种缩放比例，不报实际尺寸
    #[test]
    fn monitor_layout_carries_scale() {
        let layout = monitor_layout(2560, 1600, 200).unwrap();
        let [monitor] = layout.monitors() else { panic!("应只有一台显示器") };
        assert!(monitor.is_primary());
        assert_eq!(monitor.dimensions(), (2560, 1600));
        assert_eq!(monitor.orientation(), Some(MonitorOrientation::Landscape));
        assert_eq!(monitor.desktop_scale_factor(), Some(200));
        assert_eq!(monitor.device_scale_factor(), Some(DeviceScaleFactor::Scale180Percent));
        assert_eq!(monitor.physical_dimensions(), None);
        let tall = monitor_layout(800, 1200, 125).unwrap();
        assert_eq!(tall.monitors()[0].orientation(), Some(MonitorOrientation::Portrait));
        assert_eq!(tall.monitors()[0].device_scale_factor(), Some(DeviceScaleFactor::Scale140Percent));
    }

    #[test]
    fn command_debug_hides_text() {
        let text = format!("{:?}", Command::TypeText("hunter2".into()));
        assert!(!text.contains("hunter2"), "{text}");
        let text = format!("{:?}", Command::Clipboard("hunter2".into()));
        assert!(!text.contains("hunter2"), "{text}");
        assert_eq!(format!("{:?}", Command::Refresh), "Refresh");
        let files = DriveFiles::new(vec![("install.ps1".into(), b"hunter2".to_vec())]).unwrap();
        let text = format!("{:?}", Command::DriveShare(files));
        assert!(!text.contains("hunter2"), "{text}");
    }

    /// 没挂虚拟盘通道的会话收到公布指令时报“不可用”，不出错、不断开
    #[test]
    fn drive_share_without_channel_is_unavailable() {
        let files = DriveFiles::new(vec![("install.ps1".into(), b"x".to_vec())]).unwrap();
        let mut events = Vec::new();
        let commands = futures_util::stream::iter([Command::DriveShare(files), Command::DriveUnshare, Command::Close]);
        let exit = run(connected(16, 16), commands, |event| events.push(event)).now_or_never().expect("内存流不会挂起");
        assert_eq!(exit.kind, ExitKind::Closed);
        assert_eq!(events, [Event::Drive(DriveEvent::Unavailable), Event::Drive(DriveEvent::Unavailable)]);
    }

    /// 开了虚拟盘时挂上设备重定向通道；没开声音也要挂一个静态声音通道（Windows 要求）
    #[test]
    fn drive_option_adds_rdpdr_and_rdpsnd() {
        let names = |drive: bool, audio: bool| {
            let opts = Options { drive, audio, ..options("", None) };
            let queue = audio.then(audio::Queue::default);
            let client_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);
            let graphics = Graphics { h264: None, stats: Arc::default() };
            let connector = channels(
                ClientConnector::new(connector_config(&opts, ""), client_addr),
                false,
                queue.as_ref(),
                drive.then(|| "evershell-test".to_owned()),
                graphics,
            );
            let mut names: Vec<String> = connector
                .static_channels
                .values()
                .map(|c| String::from_utf8_lossy(c.channel_name().as_bytes()).trim_end_matches('\0').to_owned())
                .collect();
            names.sort();
            names
        };
        assert_eq!(names(false, false), ["drdynvc"]);
        assert_eq!(names(true, false), ["drdynvc", "rdpdr", "rdpsnd"]);
        assert_eq!(names(true, true), ["drdynvc", "rdpdr", "rdpsnd"]);
    }

    /// 不走连接流程，直接搭一个连好的会话：读的是空的内存流，写出的字节丢掉
    fn connected(width: u16, height: u16) -> Connected<MemWrapper> {
        let opts = options("", None);
        let (io_channel_id, user_channel_id) = (1003, 1007);
        let client_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);
        let stage = ActiveStageBuilder {
            static_channels: ClientConnector::new(connector_config(&opts, ""), client_addr).static_channels,
            user_channel_id,
            io_channel_id,
            message_channel_id: None,
            share_id: 0x0001_03EA,
            compression_type: None,
            enable_server_pointer: true,
            pointer_software_rendering: false,
        }
        .build();
        Connected {
            cert: cert::inspect(&test_cert()),
            tls_version: "TLSv1.3".into(),
            nla: true,
            width,
            height,
            scale: 100,
            framed: Framed::new(Mem::default()),
            stage,
            factory: ConnectionActivationFactory::new(connector_config(&opts, ""), io_channel_id, user_channel_id),
            audio: None,
            stats: Arc::default(),
        }
    }

    /// 会话搬到别的窗口后宿主要整幅：先报当前大小，再给一幅盖住整个桌面的图；按整幅回执后不再多发
    #[test]
    fn refresh_sends_resized_then_full_frame() {
        let (w, h) = (64u16, 48u16);
        let full = usize::from(w) * usize::from(h) * 4;
        let mut events = Vec::new();
        let commands = futures_util::stream::iter([Command::Refresh, Command::Ack(full), Command::Close]);
        let exit = run(connected(w, h), commands, |event| events.push(event))
            .now_or_never()
            .expect("内存流不会挂起");
        assert_eq!(exit.kind, ExitKind::Closed);
        // 服务器还没画过，整幅是黑的（alpha 补成不透明）
        let black = [0, 0, 0, 0xFF].repeat(usize::from(w) * usize::from(h));
        assert_eq!(
            events,
            vec![Event::Resized { width: w, height: h }, Event::Frame { x: 0, y: 0, w, h, rgba: black }]
        );
    }

    #[test]
    fn odd_pointers_fall_back_to_default() {
        let ok = DecodedPointer { width: 2, height: 1, hotspot_x: 5, hotspot_y: 0, bitmap_data: vec![0; 8] };
        assert_eq!(
            pointer(&ok),
            Pointer::Bitmap { w: 2, h: 1, hot_x: 1, hot_y: 0, rgba: vec![0; 8] }
        );
        let short = DecodedPointer { bitmap_data: vec![0; 7], ..ok };
        assert_eq!(pointer(&short), Pointer::Default);
        let huge = DecodedPointer { width: 400, height: 1, hotspot_x: 0, hotspot_y: 0, bitmap_data: vec![0; 1600] };
        assert_eq!(pointer(&huge), Pointer::Default);
    }

    fn assert_send<T: Send>(_: &T) {}

    /// 宿主要把连接和会话放进 tokio 的多线程任务里，两个 future 都得能跨线程
    #[test]
    fn futures_are_send() {
        let framed = Framed::<MemWrapper>::new(Mem::default());
        let tls = FakeTls { cert: Vec::new(), written: Arc::default() };
        assert_send(&connect(framed, tls, options("", None)));
        let _ = run_is_send;
    }

    fn run_is_send(conn: Connected<MemWrapper>) {
        assert_send(&run(conn, futures_util::stream::pending::<Command>(), |_event| {}));
    }
}
