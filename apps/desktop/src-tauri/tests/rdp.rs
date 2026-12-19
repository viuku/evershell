//! 远程桌面（src/rdp.rs）走真实连接路径：TCP → TLS（rustls，ring）→ 比对证书 → CredSSP（NLA）→ 收发。
//! 不用外部服务器，测试里在 127.0.0.1 的随机端口起一个本机 RDP 服务器，账号密码是下面写死的测试值。
//!
//! 测试服务器用 IronRDP 的服务端状态机（ironrdp-acceptor，和 rdp-core 同一批版本）跑协商、CredSSP、能力交换，
//! 连上以后的部分自己写：发一块位图、收键盘事件、按要求断开；另外记下客户端核心数据里的屏幕缩放比例。没用现成的 ironrdp-server：它最新版依赖旧一批的
//! IronRDP，和我们钉死的版本解不到一起（docs/handbook/pitfalls.md）。TLS 也是测试自己做的，所以能直接数
//! “TLS 之后服务器收到了多少字节”，证书没通过时这个数必须是 0，也就是一个字节的 CredSSP 都没发出去（审查重点 1）。
//!
//! 图形通道（EGFX，Windows 8 以后的画面都走它）由 `start_graphics` 起的服务器打开，用 ironrdp-egfx 的服务端；
//! `start` 起的不开，走老式位图，相当于 xrdp。`start_drive` 起的另外开设备重定向通道（ironrdp-rdpdr 的服务端），
//! 测虚拟盘：服务器像 Windows 那样打开、读、写盘上的文件。
//!
//! 这里不测的：剪贴板、声音、远程指针、调分辨率。测试服务器没有实现这些通道；rdp-core 的单元测试覆盖了
//! 它们的数据处理，推给界面的格式由 src/rdp.rs 的单元测试覆盖。TLS + NLA 的 30 秒总时限也不在这里等。

use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use evershell_desktop_lib::outlet::{self, Body, MoveError, Outlets};
use evershell_desktop_lib::rdp::{DriveUpdate, RdpConnectError, RdpConnectOpts, RdpConnectReply, RdpManager};
use ironrdp_acceptor::{Acceptor, AcceptorResult, BeginResult, DesktopSize};
use ironrdp_connector::sspi::generator::NetworkRequest;
use ironrdp_connector::{ConnectorError, ConnectorErrorKind, ConnectorResult, ServerName};
use ironrdp_dvc::{DrdynvcServer, encode_dvc_messages};
use ironrdp_egfx::pdu::{Avc420Region, CapabilitiesAdvertisePdu, CapabilitySet as GfxCapabilitySet};
use ironrdp_egfx::server::{GraphicsPipelineHandler, GraphicsPipelineServer};
use ironrdp_pdu::bitmap::{BitmapData, BitmapUpdateData, Compression};
use ironrdp_pdu::fast_path::{EncryptionFlags, FastPathHeader, FastPathUpdatePdu, Fragmentation, UpdateCode};
use ironrdp_pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};
use ironrdp_pdu::input::fast_path::{FastPathInput, FastPathInputEvent, KeyboardFlags};
use ironrdp_pdu::mcs::{ConnectInitial, SendDataIndication, SendDataRequest};
use ironrdp_pdu::nego::SecurityProtocol;
use ironrdp_pdu::rdp::capability_sets::{self, CapabilitySet};
use ironrdp_pdu::rdp::client_info::{CompressionType, Credentials};
use ironrdp_pdu::rdp::headers::{CompressionFlags, ShareControlHeader, ShareControlPdu, ShareDataHeader, ShareDataPdu, StreamPriority};
use ironrdp_pdu::rdp::server_error_info::{ErrorInfo, ProtocolIndependentCode, ServerSetErrorInfoPdu};
use ironrdp_pdu::x224::{X224, X224Data};
use ironrdp_pdu::{Action, Encode as _, WriteCursor, decode, encode_vec, impl_as_any};
use ironrdp_rdpdr::pdu::efs::{
    ClientDriveLockControlResponse, ClientDriveNotifyChangeDirectoryResponse, ClientDriveQueryDirectoryResponse,
    ClientDriveQueryInformationResponse, ClientDriveQuerySecurityResponse, ClientDriveQueryVolumeInformationResponse,
    ClientDriveSetInformationResponse, ClientDriveSetSecurityResponse, CreateDisposition, CreateOptions, DesiredAccess,
    DeviceAnnounceHeader, DeviceCloseResponse, DeviceControlResponse, DeviceCreateResponse, DeviceFlushBuffersResponse,
    DeviceReadResponse, DeviceWriteResponse,
};
use ironrdp_rdpdr::server::{RdpdrServer, RdpdrServerBackend};
use ironrdp_svc::{ChannelFlags, StaticChannelSet, SvcMessage, SvcProcessor as _, server_encode_svc_messages};
use ironrdp_tokio::bytes::BytesMut;
use ironrdp_tokio::{FramedWrite, NetworkClient, TokioFramed};
use rdp_core::{cert, known};
use serde_json::{Value, json};
use tauri::ipc::InvokeResponseBody;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::crypto::CryptoProvider;
use tokio_rustls::rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio_rustls::rustls::server::{ClientHello, ResolvesServerCert};
use tokio_rustls::rustls::sign::CertifiedKey;
use tokio_rustls::rustls::{ServerConfig, SupportedProtocolVersion, version};

/// 测试账号，只在本机测试服务器上有效
const USER: &str = "tester";
const PASSWORD: &str = "evershell-test-password";
/// 测试服务器的桌面大小，和客户端请求的一样（服务器不调整）
const WIDTH: u16 = 1024;
const HEIGHT: u16 = 768;
/// 客户端告诉服务器的屏幕缩放比例（Mac 的 Retina 屏），对应的设备缩放比例取 180
const SCALE: u32 = 200;
/// 连上以后服务器发的那块位图：16 × 16，纯色
const TILE: u16 = 16;
/// 位图的颜色，线上是 BGRX，界面收到的是 RGBA
const TILE_RGBA: [u8; 4] = [0x10, 0x20, 0x30, 0xFF];
/// 一帧 H.264：320 × 192 的关键帧，左边 64 列 (Y,U,V) = (10,40,230)，中间 (60,90,160)，右边 64 列 (245,220,30)（见 src/h264.rs 的测试）
const VIDEO: (u16, u16) = (320, 192);
const VIDEO_STREAM: &[u8] = include_bytes!("../src/h264_testdata/full.h264");
/// 图形通道里画的那块放在这里（不在原点，顺带验坐标）
const GFX_AT: (u16, u16) = (128, 64);
/// 等服务器、等推送最多这么久
const WAIT: Duration = Duration::from_secs(10);

// ---------- 测试服务器 ----------

/// 一张测试证书和它的私钥
struct TestCert {
    der: Vec<u8>,
    key: rcgen::KeyPair,
}

impl TestCert {
    fn new() -> Self {
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["win-test.local".to_string()]).unwrap();
        let der = params.self_signed(&key).unwrap().der().to_vec();
        Self { der, key }
    }

    fn info(&self) -> cert::CertInfo {
        cert::inspect(&self.der)
    }

    /// 本机测试服务器 `127.0.0.1:port` 记录这张证书的那一行（界面那头的 rdpCertLine 生成同样的格式）
    fn line(&self, port: u16) -> String {
        known::line("127.0.0.1", port, &self.info())
    }
}

#[allow(deprecated)] // rustls 0.23.48 把 ring 标成弃用（没有抗量子密钥交换），见 docs/handbook/pitfalls.md
fn ring() -> Arc<CryptoProvider> {
    Arc::new(tokio_rustls::rustls::crypto::ring::default_provider())
}

/// 握手时出示 `cert`、用 `signer` 签名。两者可以不配对：冒充者手里有公开的证书，但没有它的私钥
#[derive(Debug)]
struct FixedCert(Arc<CertifiedKey>);

impl ResolvesServerCert for FixedCert {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.clone())
    }
}

fn tls_config(cert: &TestCert, signer: &rcgen::KeyPair, versions: &[&'static SupportedProtocolVersion]) -> Arc<ServerConfig> {
    let provider = ring();
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signer.serialize_der()));
    let signing_key = provider.key_provider.load_private_key(key).unwrap();
    // CertifiedKey::new 不检查证书和私钥配不配对（with_single_cert 会查），冒充测试正要这样
    let certified = CertifiedKey::new(vec![cert.der.clone().into()], signing_key);
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(versions)
        .unwrap()
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(FixedCert(Arc::new(certified))));
    // 客户端不恢复会话，票据用不上；不发也免得客户端关掉连接后票据撞上 RST
    config.send_tls13_tickets = 0;
    Arc::new(config)
}

/// 测试服务器看到的事
#[derive(Debug)]
enum Seen {
    /// TLS 握手没成（冒充测试里客户端验签失败、中止握手）
    TlsFailed(String),
    /// 连接流程走完，进入会话。`scale` 是客户端核心数据里的（桌面缩放比例，设备缩放比例）
    Connected { scale: (Option<u32>, Option<u32>) },
    Key { code: u8, released: bool },
    /// 客户端以 Unicode 方式输入了一个字（以键盘方式输入文字走这条）
    Unicode { released: bool },
    /// 客户端接了图形通道，能力已谈妥
    Graphics { h264: bool },
    /// 一次连接结束。`app_bytes` 是 TLS 握手之后从客户端收到的字节数（解密后的，CredSSP 是最先发的）
    Ended { app_bytes: usize, error: Option<String> },
    /// 客户端公布了这些设备（设备号，盘名）；初始化时公布的空表也报
    DriveAnnounce(Vec<(u32, String)>),
    /// 客户端撤掉了这些设备
    DriveRemoved(Vec<u32>),
    /// 服务器发出的文件请求的回复。`status` 是 NTSTATUS
    DriveCreated { status: u32, file_id: u32 },
    DriveRead { status: u32, data: Vec<u8> },
    DriveWrote { status: u32, length: u32 },
    DriveClosed { status: u32 },
}

/// 让测试服务器做的事
enum Control {
    /// 告诉客户端“会话已被管理员断开”（Set Error Info PDU），然后关掉连接
    Disconnect,
    /// 再画一次左上角那块
    Tile,
    /// 在左下角画一大块（模拟「运行」窗口弹出来）
    Corner,
    /// 图形通道换桌面大小（Windows 调分辨率时不停用会话，只发这个），再画一块
    GraphicsResize(u16, u16),
    /// 图形通道用 H.264 画一帧，盖住左上角 [`VIDEO`] 那么大
    Video,
    /// 对客户端的虚拟盘发一个文件请求
    Drive(DriveOp),
}

/// 测试服务器对虚拟盘做的事（设备号固定是客户端公布的 1）
enum DriveOp {
    Open { path: &'static str, write: bool, disposition: CreateDisposition },
    Read { file_id: u32, length: u32, offset: u64 },
    Write { file_id: u32, data: Vec<u8>, offset: u64 },
    Close { file_id: u32 },
}

/// 测试服务器开哪些通道
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// 只走老式位图（相当于 xrdp）
    Bitmap,
    /// 打开图形通道
    Graphics,
    /// 打开设备重定向通道
    Drive,
}

struct TestServer {
    port: u16,
    seen: UnboundedReceiver<Seen>,
    control: UnboundedSender<Control>,
}

impl TestServer {
    /// 正常的服务器：出示 `cert`，用它自己的私钥签名，TLS 1.2 和 1.3 都开
    fn start(cert: &TestCert) -> Self {
        Self::start_with(cert, tls_config(cert, &cert.key, &[&version::TLS13, &version::TLS12]))
    }

    /// 同 [`Self::start`]，另外像 Windows 那样打开图形通道，画面只从那里发
    fn start_graphics(cert: &TestCert) -> Self {
        Self::launch(cert, tls_config(cert, &cert.key, &[&version::TLS13]), Mode::Graphics)
    }

    /// 同 [`Self::start`]，另外打开设备重定向通道
    fn start_drive(cert: &TestCert) -> Self {
        Self::launch(cert, tls_config(cert, &cert.key, &[&version::TLS13]), Mode::Drive)
    }

    /// 服务器在自己的线程、自己的单线程运行时里跑：IronRDP 的服务端状态机不保证能跨线程
    fn start_with(cert: &TestCert, tls: Arc<ServerConfig>) -> Self {
        Self::launch(cert, tls, Mode::Bitmap)
    }

    fn launch(cert: &TestCert, tls: Arc<ServerConfig>, mode: Mode) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let public_key = cert::server_public_key(&cert.der).unwrap();
        let (seen_tx, seen) = mpsc::unbounded_channel();
        let (control, control_rx) = mpsc::unbounded_channel();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(serve(listener, TlsAcceptor::from(tls), public_key, mode, seen_tx, control_rx));
        });
        Self { port, seen, control }
    }

    async fn next(&mut self) -> Seen {
        tokio::time::timeout(WAIT, self.seen.recv()).await.expect("等测试服务器超时").expect("测试服务器已退出")
    }

    /// 等虚拟盘的下一件事，其余的（按键、连上）跳过
    async fn next_drive(&mut self) -> Seen {
        loop {
            match self.next().await {
                seen @ (Seen::DriveAnnounce(_)
                | Seen::DriveRemoved(_)
                | Seen::DriveCreated { .. }
                | Seen::DriveRead { .. }
                | Seen::DriveWrote { .. }
                | Seen::DriveClosed { .. }) => return seen,
                Seen::Ended { error, .. } => panic!("连接意外结束：{error:?}"),
                _ => {}
            }
        }
    }

    /// 让服务器对虚拟盘做一件事，等回复
    async fn drive(&mut self, op: DriveOp) -> Seen {
        assert!(self.control.send(Control::Drive(op)).is_ok());
        self.next_drive().await
    }

    /// 等一次连接结束，返回 TLS 之后收到的字节数
    async fn ended(&mut self) -> usize {
        loop {
            match self.next().await {
                Seen::Ended { app_bytes, error } => {
                    eprintln!("测试服务器：连接结束，TLS 之后收到 {app_bytes} 字节，{error:?}");
                    return app_bytes;
                }
                Seen::TlsFailed(e) => panic!("TLS 不应失败：{e}"),
                _ => {}
            }
        }
    }
}

async fn serve(
    listener: std::net::TcpListener,
    tls: TlsAcceptor,
    public_key: Vec<u8>,
    mode: Mode,
    seen: UnboundedSender<Seen>,
    mut control: UnboundedReceiver<Control>,
) {
    let listener = tokio::net::TcpListener::from_std(listener).unwrap();
    loop {
        let Ok((tcp, _)) = listener.accept().await else { return };
        let read = Arc::new(AtomicUsize::new(0));
        let result = serve_one(tcp, &tls, &public_key, mode, &read, &seen, &mut control).await;
        let error = match result {
            Ok(()) => None,
            Err(ServeError::Tls(e)) => {
                let _ = seen.send(Seen::TlsFailed(e));
                continue;
            }
            Err(ServeError::Other(e)) => Some(e),
        };
        let _ = seen.send(Seen::Ended { app_bytes: read.load(Ordering::SeqCst), error });
    }
}

enum ServeError {
    Tls(String),
    Other(String),
}

fn other(e: impl std::fmt::Display) -> ServeError {
    ServeError::Other(e.to_string())
}

async fn serve_one(
    tcp: tokio::net::TcpStream,
    tls: &TlsAcceptor,
    public_key: &[u8],
    mode: Mode,
    read: &Arc<AtomicUsize>,
    seen: &UnboundedSender<Seen>,
    control: &mut UnboundedReceiver<Control>,
) -> Result<(), ServeError> {
    let credentials = Credentials { username: USER.into(), password: PASSWORD.into(), domain: None };
    let size = DesktopSize { width: WIDTH, height: HEIGHT };
    let mut acceptor = Acceptor::new(
        SecurityProtocol::HYBRID | SecurityProtocol::HYBRID_EX,
        size,
        capabilities(size),
        Some(credentials),
    );
    if mode == Mode::Drive {
        acceptor.attach_static_channel(RdpdrServer::new(Box::new(DriveSeen(seen.clone()))));
    }
    if mode == Mode::Graphics {
        let gfx = GraphicsPipelineServer::new(Box::new(GfxReady(seen.clone())));
        acceptor.set_graphics_pipeline_offer(true);
        acceptor.attach_static_channel(DrdynvcServer::new().with_dynamic_channel(gfx));
    }
    let BeginResult::ShouldUpgrade(tcp) = ironrdp_acceptor::accept_begin(TokioFramed::new(tcp), &mut acceptor)
        .await
        .map_err(other)?
    else {
        return Err(other("客户端没有选 TLS"));
    };
    let stream = tls.accept(tcp).await.map_err(|e| ServeError::Tls(e.to_string()))?;
    let mut framed: ServerFramed = TokioFramed::new(Counted { inner: stream, read: read.clone() });
    acceptor.mark_security_upgrade_as_done();
    ironrdp_acceptor::accept_credssp(
        &mut framed,
        &mut acceptor,
        &mut NoNetwork,
        ServerName::new("evershell-test"),
        public_key.to_vec(),
        None,
    )
    .await
    .map_err(other)?;
    let (framed, scale) = peek_scale(framed).await.map_err(other)?;
    let (mut framed, mut result) = ironrdp_acceptor::accept_finalize(framed, &mut acceptor).await.map_err(other)?;
    let _ = seen.send(Seen::Connected { scale });
    for raw in &result.input_events {
        report_input(raw, seen);
    }
    let user_channel_id = result.user_channel_id;
    let (mut gfx, mut drive) = match (result.static_channels.take(), mode) {
        (Some(channels), Mode::Graphics) => (Some(Gfx { channels, user_channel_id, drawn: false }), None),
        (Some(channels), Mode::Drive) => (None, Some(DriveServer { channels, user_channel_id })),
        _ => (None, None),
    };
    match &mut gfx {
        Some(gfx) => gfx.start(&mut framed).await.map_err(other)?,
        None => send_tile(&mut framed).await.map_err(other)?,
    }
    if let Some(drive) = &mut drive {
        drive.start(&mut framed).await.map_err(other)?;
    }
    loop {
        let next = tokio::select! {
            pdu = framed.read_pdu() => Ok(pdu),
            c = control.recv() => Err(c),
        };
        match next {
            Ok(pdu) => {
                let (action, bytes) = pdu.map_err(other)?;
                if action == Action::FastPath {
                    report_input(&bytes, seen);
                } else if let Some(gfx) = &mut gfx {
                    gfx.receive(&bytes, &mut framed).await.map_err(other)?;
                } else if let Some(drive) = &mut drive {
                    drive.receive(&bytes, &mut framed).await.map_err(other)?;
                }
                // 其余（关闭请求、刷新区域之类）不用管
            }
            Err(Some(Control::Disconnect)) => {
                send_disconnect(&mut framed, &result).await.map_err(other)?;
                return Ok(());
            }
            Err(Some(Control::Tile)) => send_tile(&mut framed).await.map_err(other)?,
            Err(Some(Control::Corner)) => {
                // 320 × 256，占左下角要看的那块（1024 × 640）的 12.5%；一块 64 × 64 一个 PDU，免得超过快速路径的长度上限
                for top in (HEIGHT - 256..HEIGHT).step_by(64) {
                    for left in (0..320).step_by(64) {
                        send_block(&mut framed, left, top, 64, 64, [0xF0, 0xF0, 0xF0, 0xFF]).await.map_err(other)?;
                    }
                }
            }
            Err(Some(Control::GraphicsResize(width, height))) => {
                let gfx = gfx.as_mut().ok_or_else(|| other("没开图形通道"))?;
                gfx.draw(width, height, &mut framed).await.map_err(other)?;
            }
            Err(Some(Control::Video)) => {
                let gfx = gfx.as_mut().ok_or_else(|| other("没开图形通道"))?;
                gfx.video(&mut framed).await.map_err(other)?;
            }
            Err(Some(Control::Drive(op))) => {
                let drive = drive.as_mut().ok_or_else(|| other("没开设备重定向通道"))?;
                drive.request(op, &mut framed).await.map_err(other)?;
            }
            Err(None) => return Ok(()),
        }
    }
}

/// 图形通道谈妥能力时报一声
struct GfxReady(UnboundedSender<Seen>);

impl GraphicsPipelineHandler for GfxReady {
    fn capabilities_advertise(&mut self, _pdu: &CapabilitiesAdvertisePdu) {}

    /// 客户端没有解码器时，要 H.264 的 10 以上版本都不会报，最多谈成 8.1
    fn on_ready(&mut self, negotiated: &GfxCapabilitySet) {
        let h264 = matches!(negotiated, GfxCapabilitySet::V10_7 { .. });
        let _ = self.0.send(Seen::Graphics { h264 });
    }
}

/// 图形通道的服务端：动态通道挂在 drdynvc 这条静态通道上，收发都经它转
struct Gfx {
    channels: StaticChannelSet,
    user_channel_id: u16,
    drawn: bool,
}

impl Gfx {
    fn channel_id(&self) -> u16 {
        self.channels.get_channel_id_by_type::<DrdynvcServer>().expect("客户端没有开动态通道")
    }

    async fn send(&self, messages: Vec<SvcMessage>, framed: &mut ServerFramed) -> io::Result<()> {
        let bytes = server_encode_svc_messages(messages, self.channel_id(), self.user_channel_id).map_err(io::Error::other)?;
        framed.write_all(&bytes).await
    }

    async fn start(&mut self, framed: &mut ServerFramed) -> io::Result<()> {
        let messages = self.channels.get_by_type_mut::<DrdynvcServer>().unwrap().start().map_err(io::Error::other)?;
        self.send(messages, framed).await
    }

    /// 收到一帧：是动态通道的就交给它；图形通道一谈妥就画第一块
    async fn receive(&mut self, bytes: &[u8], framed: &mut ServerFramed) -> io::Result<()> {
        let Ok(X224(request)) = decode::<X224<SendDataRequest<'_>>>(bytes) else { return Ok(()) };
        if request.channel_id != self.channel_id() {
            return Ok(());
        }
        let drdynvc = self.channels.get_by_type_mut::<DrdynvcServer>().unwrap();
        let replies = drdynvc.process(&request.user_data).map_err(io::Error::other)?;
        self.send(replies, framed).await?;
        if !self.drawn && self.ready() {
            self.drawn = true;
            self.draw(WIDTH, HEIGHT, framed).await?;
        }
        Ok(())
    }

    fn ready(&mut self) -> bool {
        self.with_server(|_, server| server.is_ready()).unwrap_or(false)
    }

    fn with_server<R>(&mut self, f: impl FnOnce(u32, &mut GraphicsPipelineServer) -> R) -> Option<R> {
        let drdynvc = self.channels.get_by_type_mut::<DrdynvcServer>()?.channel_processor_downcast_mut::<DrdynvcServer>()?;
        let id = drdynvc.get_channel_id_by_type::<GraphicsPipelineServer>()?;
        let mut channel = drdynvc.dvc_by_id_mut::<GraphicsPipelineServer>(id)?;
        Some(f(id, channel.processor_mut()))
    }

    /// 桌面设成 `width × height`，在 [`GFX_AT`] 画一块 16 × 16 的纯色
    async fn draw(&mut self, width: u16, height: u16, framed: &mut ServerFramed) -> io::Result<()> {
        let [r, g, b, _] = TILE_RGBA;
        let pixels = [b, g, r, 0].repeat(usize::from(TILE) * usize::from(TILE));
        let (left, top) = GFX_AT;
        let region = ExclusiveRectangle { left, top, right: left + TILE, bottom: top + TILE };
        let messages = self
            .with_server(|id, server| {
                server.resize(width, height);
                let surface = server.create_surface(width, height).unwrap();
                assert!(server.map_surface_to_output(surface, 0, 0));
                server.try_send_uncompressed_region(surface, &pixels, region, 0).unwrap();
                encode_dvc_messages(id, server.drain_output(), ChannelFlags::empty()).unwrap()
            })
            .expect("图形通道没打开");
        self.send(messages, framed).await
    }

    async fn video(&mut self, framed: &mut ServerFramed) -> io::Result<()> {
        // 码流里有好几帧，按 AUD（类型 9 的单元）切出第一帧
        let end = VIDEO_STREAM.windows(4).skip(4).position(|w| w == [0, 0, 1, 9]).unwrap() + 4;
        let messages = self
            .with_server(|id, server| {
                let surface = server.surface_ids().next().unwrap();
                let region = Avc420Region::full_frame(VIDEO.0, VIDEO.1, 22);
                server.try_send_avc420_frame(surface, &VIDEO_STREAM[..end], &[region], 0).unwrap();
                encode_dvc_messages(id, server.drain_output(), ChannelFlags::empty()).unwrap()
            })
            .expect("图形通道没打开");
        self.send(messages, framed).await
    }
}

/// 设备重定向通道的服务端：客户端公布的设备全部接受，文件请求的回复报给测试
struct DriveServer {
    channels: StaticChannelSet,
    user_channel_id: u16,
}

impl DriveServer {
    fn channel_id(&self) -> u16 {
        self.channels.get_channel_id_by_type::<RdpdrServer>().expect("客户端没有开设备重定向通道")
    }

    fn server(&mut self) -> &mut RdpdrServer {
        self.channels.get_by_type_mut::<RdpdrServer>().and_then(|c| c.channel_processor_downcast_mut()).unwrap()
    }

    async fn send(&self, messages: Vec<SvcMessage>, framed: &mut ServerFramed) -> io::Result<()> {
        let bytes = server_encode_svc_messages(messages, self.channel_id(), self.user_channel_id).map_err(io::Error::other)?;
        framed.write_all(&bytes).await
    }

    /// 像 Windows 那样先发 Server Announce，初始化由此开始
    async fn start(&mut self, framed: &mut ServerFramed) -> io::Result<()> {
        let messages = self.server().start().map_err(io::Error::other)?;
        self.send(messages, framed).await
    }

    async fn receive(&mut self, bytes: &[u8], framed: &mut ServerFramed) -> io::Result<()> {
        let Ok(X224(request)) = decode::<X224<SendDataRequest<'_>>>(bytes) else { return Ok(()) };
        if request.channel_id != self.channel_id() {
            return Ok(());
        }
        let channel = self.channels.get_by_type_mut::<RdpdrServer>().unwrap();
        let replies = channel.process(&request.user_data).map_err(io::Error::other)?;
        self.send(replies, framed).await
    }

    async fn request(&mut self, op: DriveOp, framed: &mut ServerFramed) -> io::Result<()> {
        const DEVICE: u32 = 1;
        let server = self.server();
        let messages = match op {
            DriveOp::Open { path, write, disposition } => {
                let access = if write { DesiredAccess::GENERIC_WRITE } else { DesiredAccess::GENERIC_READ };
                server.drive_create(DEVICE, path, access, disposition, CreateOptions::FILE_NON_DIRECTORY_FILE)
            }
            DriveOp::Read { file_id, length, offset } => server.drive_read(DEVICE, file_id, length, offset),
            DriveOp::Write { file_id, data, offset } => server.drive_write(DEVICE, file_id, data, offset),
            DriveOp::Close { file_id } => server.drive_close(DEVICE, file_id),
        }
        .map_err(io::Error::other)?;
        self.send(messages, framed).await
    }
}

/// 设备重定向服务端的回调：报给测试
#[derive(Debug)]
struct DriveSeen(UnboundedSender<Seen>);

impl_as_any!(DriveSeen);

impl RdpdrServerBackend for DriveSeen {
    fn on_device_announce(&mut self, devices: &[DeviceAnnounceHeader]) -> Vec<(u32, bool)> {
        let named = devices
            .iter()
            .map(|d| (d.device_id(), String::from_utf8_lossy(d.device_data()).trim_end_matches('\0').to_owned()))
            .collect();
        let _ = self.0.send(Seen::DriveAnnounce(named));
        devices.iter().map(|d| (d.device_id(), true)).collect()
    }

    fn on_device_remove(&mut self, device_ids: &[u32]) {
        let _ = self.0.send(Seen::DriveRemoved(device_ids.to_vec()));
    }

    fn on_client_name(&mut self, _computer_name: &str) {}

    fn on_create_complete(&mut self, r: &DeviceCreateResponse) -> ironrdp_pdu::PduResult<()> {
        let _ = self.0.send(Seen::DriveCreated { status: r.device_io_reply.io_status.into(), file_id: r.file_id });
        Ok(())
    }

    fn on_close_complete(&mut self, r: &DeviceCloseResponse) -> ironrdp_pdu::PduResult<()> {
        let _ = self.0.send(Seen::DriveClosed { status: r.device_io_response.io_status.into() });
        Ok(())
    }

    fn on_read_complete(&mut self, r: &DeviceReadResponse) -> ironrdp_pdu::PduResult<()> {
        let _ = self.0.send(Seen::DriveRead { status: r.device_io_reply.io_status.into(), data: r.read_data.clone() });
        Ok(())
    }

    fn on_write_complete(&mut self, r: &DeviceWriteResponse) -> ironrdp_pdu::PduResult<()> {
        let _ = self.0.send(Seen::DriveWrote { status: r.device_io_reply.io_status.into(), length: r.length });
        Ok(())
    }

    fn on_flush_buffers_complete(&mut self, _r: &DeviceFlushBuffersResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_device_control_complete(&mut self, _r: &DeviceControlResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_query_information_complete(&mut self, _r: &ClientDriveQueryInformationResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_set_information_complete(&mut self, _r: &ClientDriveSetInformationResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_query_directory_complete(&mut self, _r: &ClientDriveQueryDirectoryResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_notify_change_directory_complete(&mut self, _r: &ClientDriveNotifyChangeDirectoryResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_query_volume_information_complete(&mut self, _r: &ClientDriveQueryVolumeInformationResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_lock_control_complete(&mut self, _r: &ClientDriveLockControlResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_query_security_complete(&mut self, _r: &ClientDriveQuerySecurityResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }

    fn on_set_security_complete(&mut self, _r: &ClientDriveSetSecurityResponse) -> ironrdp_pdu::PduResult<()> {
        Ok(())
    }
}

/// TLS 之后的帧
type ServerFramed = TokioFramed<Counted<tokio_rustls::server::TlsStream<tokio::net::TcpStream>>>;

/// CredSSP 之后客户端发的第一帧是 MCS Connect Initial，里面有客户端核心数据。ironrdp-acceptor 不交出其中的
/// 缩放比例，这里先读出这一帧取出来，再原样放回缓冲，交给 accept_finalize 照常处理
async fn peek_scale(mut framed: ServerFramed) -> io::Result<(ServerFramed, (Option<u32>, Option<u32>))> {
    let (_, pdu) = framed.read_pdu().await?;
    let scale = decode::<X224<X224Data<'_>>>(&pdu)
        .ok()
        .and_then(|x224| decode::<ConnectInitial>(x224.0.data.as_ref()).ok())
        .map(|initial| {
            let core = &initial.conference_create_request.gcc_blocks().core.optional_data;
            (core.desktop_scale_factor, core.device_scale_factor)
        })
        .unwrap_or_default();
    let (stream, leftover) = framed.into_inner();
    let mut buf = BytesMut::from(&pdu[..]);
    buf.extend_from_slice(&leftover);
    Ok((TokioFramed::new_with_leftover(stream, buf), scale))
}

fn capabilities(size: DesktopSize) -> Vec<CapabilitySet> {
    use capability_sets::*;
    vec![
        CapabilitySet::General(General { extra_flags: GeneralExtraFlags::FASTPATH_OUTPUT_SUPPORTED, ..Default::default() }),
        CapabilitySet::Bitmap(Bitmap {
            pref_bits_per_pix: 32,
            desktop_width: size.width,
            desktop_height: size.height,
            desktop_resize_flag: true,
            drawing_flags: BitmapDrawingFlags::empty(),
        }),
        CapabilitySet::Order(Order::new(OrderFlags::empty(), OrderSupportExFlags::empty(), 2048, 224)),
        CapabilitySet::Pointer(Pointer { color_pointer_cache_size: 2048, pointer_cache_size: 2048 }),
        CapabilitySet::Input(Input {
            input_flags: InputFlags::SCANCODES
                | InputFlags::MOUSEX
                | InputFlags::FASTPATH_INPUT
                | InputFlags::UNICODE
                | InputFlags::FASTPATH_INPUT_2,
            keyboard_layout: 0,
            keyboard_type: None,
            keyboard_subtype: 0,
            keyboard_function_key: 128,
            keyboard_ime_filename: String::new(),
        }),
        CapabilitySet::VirtualChannel(VirtualChannel { flags: VirtualChannelFlags::NO_COMPRESSION, chunk_size: None }),
        CapabilitySet::MultiFragmentUpdate(MultifragmentUpdate { max_request_size: 8 * 1024 * 1024 }),
    ]
}

/// 快速路径输入里的键盘事件交给测试
fn report_input(raw: &[u8], seen: &UnboundedSender<Seen>) {
    let Ok(input) = decode::<FastPathInput>(raw) else { return };
    for event in input.input_events() {
        match event {
            FastPathInputEvent::KeyboardEvent(flags, code) => {
                let _ = seen.send(Seen::Key { code: *code, released: flags.contains(KeyboardFlags::RELEASE) });
            }
            FastPathInputEvent::UnicodeKeyboardEvent(flags, _) => {
                let _ = seen.send(Seen::Unicode { released: flags.contains(KeyboardFlags::RELEASE) });
            }
            _ => {}
        }
    }
}

/// 在左上角画一块纯色
async fn send_tile<S: FramedWrite>(framed: &mut ironrdp_tokio::Framed<S>) -> io::Result<()> {
    send_block(framed, 0, 0, TILE, TILE, TILE_RGBA).await
}

/// 画一块纯色：未压缩的 32 位位图，行从下往上、像素按 BGRX 排
async fn send_block<S: FramedWrite>(framed: &mut ironrdp_tokio::Framed<S>, left: u16, top: u16, w: u16, h: u16, rgba: [u8; 4]) -> io::Result<()> {
    let [r, g, b, _] = rgba;
    let pixels: Vec<u8> = [b, g, r, 0].repeat(usize::from(w) * usize::from(h));
    let bitmap = BitmapUpdateData {
        rectangles: vec![BitmapData {
            rectangle: InclusiveRectangle { left, top, right: left + w - 1, bottom: top + h - 1 },
            width: w,
            height: h,
            bits_per_pixel: 32,
            compression_flags: Compression::empty(),
            compressed_data_header: None,
            bitmap_data: &pixels,
        }],
    };
    let data = encode_vec(&bitmap).map_err(io::Error::other)?;
    let update = FastPathUpdatePdu {
        fragmentation: Fragmentation::Single,
        update_code: UpdateCode::Bitmap,
        compression_flags: None,
        compression_type: None,
        data: &data,
    };
    let header = FastPathHeader::new(EncryptionFlags::empty(), update.size());
    let mut buf = vec![0; header.size() + update.size()];
    let mut cursor = WriteCursor::new(&mut buf);
    header.encode(&mut cursor).map_err(io::Error::other)?;
    update.encode(&mut cursor).map_err(io::Error::other)?;
    framed.write_all(&buf).await
}

/// 服务器主动断开：Set Error Info PDU 带上“管理员断开”的原因码（Windows 上被踢、被注销时也是这样）
async fn send_disconnect<S: FramedWrite>(framed: &mut ironrdp_tokio::Framed<S>, result: &AcceptorResult) -> io::Result<()> {
    let info = ShareControlHeader {
        share_id: 0,
        pdu_source: result.io_channel_id,
        share_control_pdu: ShareControlPdu::Data(ShareDataHeader {
            share_data_pdu: ShareDataPdu::ServerSetErrorInfo(ServerSetErrorInfoPdu(ErrorInfo::ProtocolIndependentCode(
                ProtocolIndependentCode::RpcInitiatedDisconnect,
            ))),
            stream_priority: StreamPriority::Undefined,
            compression_flags: CompressionFlags::empty(),
            compression_type: CompressionType::K8,
        }),
    };
    let pdu = SendDataIndication {
        initiator_id: result.user_channel_id,
        channel_id: result.io_channel_id,
        user_data: encode_vec(&info).map_err(io::Error::other)?.into(),
    };
    framed.write_all(&encode_vec(&X224(pdu)).map_err(io::Error::other)?).await
}

/// 不开 Kerberos，CredSSP 用不到网络
struct NoNetwork;

impl NetworkClient for NoNetwork {
    fn send(&mut self, _request: &NetworkRequest) -> impl Future<Output = ConnectorResult<Vec<u8>>> {
        std::future::ready(Err(ConnectorError::new("Kerberos", ConnectorErrorKind::General)))
    }
}

/// TLS 之后的流，数着从客户端读到了多少字节
struct Counted<S> {
    inner: S,
    read: Arc<AtomicUsize>,
}

impl<S: AsyncRead + Unpin> AsyncRead for Counted<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        let n = buf.filled().len() - before;
        self.read.fetch_add(n, Ordering::SeqCst);
        polled
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Counted<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// ---------- 客户端这头 ----------

/// 连接参数，字段和界面那头（apps/desktop/src/tauri-backend.ts 的 rdp.connect）发的一样：域为空时是 null
fn opts(port: u16, password: &str, known_hosts: &str, trust_once: Option<&str>) -> RdpConnectOpts {
    serde_json::from_value(json!({
        "host": "127.0.0.1",
        "port": port,
        "user": USER,
        "password": password,
        "domain": null,
        "width": WIDTH,
        "height": HEIGHT,
        "scale": SCALE,
        "video": true,
        "clipboard": true,
        "audio": true,
        "knownHosts": known_hosts,
        "trustOnce": trust_once,
    }))
    .unwrap()
}

/// Channel 上的一条推送
#[derive(Debug)]
enum Push {
    /// 首字节 1：`[1][x][y][w][h][RGBA…]`，坐标和宽高是 u16 小端
    Frame { x: u16, y: u16, w: u16, h: u16, rgba: Vec<u8> },
    Json(Value),
}

/// 收推送的回调，和 Tauri 命令里接 Channel 的那个一样只是转一手
fn pushes() -> (impl Fn(InvokeResponseBody) + Send + Sync + 'static, UnboundedReceiver<Push>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let on_event = move |body: InvokeResponseBody| {
        let push = match body {
            InvokeResponseBody::Raw(bytes) => {
                assert_eq!(bytes[0], 1, "测试服务器只发画面，没有声音");
                let at = |i: usize| u16::from_le_bytes([bytes[i], bytes[i + 1]]);
                Push::Frame { x: at(1), y: at(3), w: at(5), h: at(7), rgba: bytes[9..].to_vec() }
            }
            InvokeResponseBody::Json(text) => Push::Json(serde_json::from_str(&text).unwrap()),
        };
        let _ = tx.send(push);
    };
    (on_event, rx)
}

async fn next_push(rx: &mut UnboundedReceiver<Push>) -> Push {
    tokio::time::timeout(WAIT, rx.recv()).await.expect("等推送超时").expect("推送通道已关")
}

/// 一直收，直到出现 exit；返回 exit 的内容
async fn wait_exit(rx: &mut UnboundedReceiver<Push>) -> Value {
    loop {
        if let Push::Json(v) = next_push(rx).await
            && let Some(exit) = v.get("exit")
        {
            return exit.clone();
        }
    }
}

fn error_json(err: &RdpConnectError) -> Value {
    serde_json::to_value(err).unwrap()
}

fn reply_json(reply: &RdpConnectReply) -> Value {
    serde_json::to_value(reply).unwrap()
}

/// 连上一个正常的测试服务器，返回会话号和推送
async fn connect_ok(manager: &RdpManager, server: &mut TestServer, line: &str) -> (String, Value, UnboundedReceiver<Push>) {
    let (on_event, rx) = pushes();
    let reply = manager.connect(None, opts(server.port, PASSWORD, line, None), on_event).await.unwrap();
    // 屏幕缩放比例填进了客户端核心数据：桌面 200%，设备取 100 / 140 / 180 中最近的 180
    match server.next().await {
        Seen::Connected { scale } => assert_eq!(scale, (Some(SCALE), Some(180))),
        other => panic!("应已连上：{other:?}"),
    }
    let json = reply_json(&reply);
    (json["id"].as_str().unwrap().to_string(), json, rx)
}

// ---------- 测试 ----------

/// ① 没记过 → cert/unknown；③ 记的是别的证书 → cert/changed；两种情况服务器在 TLS 之后一个字节都没收到（没有 CredSSP）。
/// ② 记过（或“仅本次接受”）→ 连上，回复里的指纹和记录的一致
#[tokio::test(flavor = "multi_thread")]
async fn certificate_is_checked_before_any_credentials_are_sent() {
    let cert = TestCert::new();
    let info = cert.info();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();

    // ① 没记过
    let (on_event, _rx) = pushes();
    let err = manager.connect(None, opts(server.port, PASSWORD, "", None), on_event).await.unwrap_err();
    assert_eq!(
        error_json(&err),
        json!({
            "kind": "cert",
            "check": "unknown",
            "fingerprint": info.fingerprint,
            "subject": info.subject,
            "notAfter": info.not_after,
            "recordedNotAfter": null,
        })
    );
    assert_eq!(server.ended().await, 0, "证书没通过时不能发出任何 CredSSP 数据");

    // ③ 记录里是另一张证书（Windows 换了证书，或者有人冒充）
    let old = TestCert::new();
    let ssh_line = "[127.0.0.1]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    let known_hosts = format!("{ssh_line}\n{}\n", old.line(server.port));
    let (on_event, _rx) = pushes();
    let err = manager.connect(None, opts(server.port, PASSWORD, &known_hosts, None), on_event).await.unwrap_err();
    let json = error_json(&err);
    assert_eq!(json["kind"], "cert");
    assert_eq!(json["check"], "changed");
    assert_eq!(json["fingerprint"], info.fingerprint.as_str());
    assert_eq!(json["recordedNotAfter"], json!(old.info().not_after));
    assert_eq!(server.ended().await, 0, "证书变了也不能发出任何 CredSSP 数据");

    // ② 记过：SSH 的行混在里面也认得出
    let known_hosts = format!("{ssh_line}\n{}\n", cert.line(server.port));
    let (on_event, _rx) = pushes();
    let reply = manager.connect(None, opts(server.port, PASSWORD, &known_hosts, None), on_event).await.unwrap();
    let json = reply_json(&reply);
    assert_eq!(json["fingerprint"], info.fingerprint.as_str());
    assert_eq!(json["subject"], info.subject.as_str());
    assert_eq!(json["notAfter"], json!(info.not_after));
    assert_eq!(json["tlsVersion"], "TLS 1.3");
    assert_eq!(json["nla"], true);
    assert_eq!((json["width"].as_u64(), json["height"].as_u64()), (Some(u64::from(WIDTH)), Some(u64::from(HEIGHT))));
    assert!(json["id"].as_str().is_some_and(|id| !id.is_empty()));
    assert!(matches!(server.next().await, Seen::Connected { .. }));
    manager.close(json["id"].as_str().unwrap()).unwrap();
    assert!(server.ended().await > 0);

    // ②“仅本次接受”：trustOnce 是界面生成的一整行，不在 knownHosts 里也放行
    let (on_event, _rx) = pushes();
    let line = cert.line(server.port);
    let reply = manager.connect(None, opts(server.port, PASSWORD, "", Some(&line)), on_event).await.unwrap();
    assert_eq!(reply_json(&reply)["fingerprint"], info.fingerprint.as_str());
    assert!(matches!(server.next().await, Seen::Connected { .. }));
}

/// ④ 密码不对 → auth（界面据此弹密码框，不自动重连）
#[tokio::test(flavor = "multi_thread")]
async fn wrong_password_is_auth() {
    let cert = TestCert::new();
    let server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let (on_event, _rx) = pushes();
    let known_hosts = cert.line(server.port);
    let err = manager.connect(None, opts(server.port, "not-the-password", &known_hosts, None), on_event).await.unwrap_err();
    assert_eq!(error_json(&err), json!({ "kind": "auth" }));
    let text = format!("{err:?}");
    assert!(!text.contains("not-the-password") && !text.contains(PASSWORD), "报错里不能有密码：{text}");
}

/// ⑤ 连上后收到画面推送（首字节 1，内容是服务器画的那块）；⑥ 发 KeyA 按下、松开，服务器收到扫描码 0x1E；
/// 关闭后推一次 exit closed，之后的操作报会话不存在
#[tokio::test(flavor = "multi_thread")]
async fn frames_input_and_close() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, mut rx) = connect_ok(&manager, &mut server, &line).await;

    // ⑤ 画面
    let frame = loop {
        if let Push::Frame { x, y, w, h, rgba } = next_push(&mut rx).await {
            break (x, y, w, h, rgba);
        }
    };
    let (x, y, w, h, rgba) = frame;
    assert_eq!((x, y, w, h), (0, 0, TILE, TILE));
    assert_eq!(rgba.len(), usize::from(TILE) * usize::from(TILE) * 4);
    assert!(rgba.chunks(4).all(|px| px == TILE_RGBA), "画面颜色不对：{:?}", &rgba[..8]);
    manager.ack(&id, rgba.len()).unwrap();

    // ⑥ 按键，JSON 和界面发的一样
    manager
        .input(&id, vec![json!({ "t": "key", "code": "KeyA", "down": true }), json!({ "t": "key", "code": "KeyA", "down": false })])
        .unwrap();
    let mut keys = Vec::new();
    while keys.len() < 2 {
        if let Seen::Key { code, released } = server.next().await {
            keys.push((code, released));
        }
    }
    assert_eq!(keys, [(0x1E, false), (0x1E, true)]);

    // 调分辨率连同缩放比例：测试服务器没开调分辨率通道，请求留着不发，会话照常
    manager.resize(&id, 1280, 720, 150).unwrap();
    manager.input(&id, vec![json!({ "t": "key", "code": "KeyB", "down": true })]).unwrap();
    loop {
        if let Seen::Key { code, released } = server.next().await {
            assert_eq!((code, released), (0x30, false));
            break;
        }
    }

    // 关闭：推一次 exit closed
    manager.close(&id).unwrap();
    assert_eq!(wait_exit(&mut rx).await, json!({ "kind": "closed", "message": null }));
    // 取延迟用的套接字副本跟着会话一起丢掉，服务器才看得到连接关了
    server.ended().await;
    assert!(manager.stats(&id).is_err());
    assert!(manager.input(&id, vec![json!({ "t": "releaseAll" })]).is_err(), "关闭后会话应已移除");
    assert!(manager.close(&id).is_err());
    assert!(manager.resize(&id, 1280, 720, 200).is_err());
}

/// Windows 打开图形通道时要接住：不接的话它退回老式位图，整屏一小块一小块地传（2026-12-17 真机上的问题）。
/// 通道里换桌面大小不经过停用、重新激活，也要报给界面，后面的画面按新大小来
#[tokio::test(flavor = "multi_thread")]
async fn graphics_channel_draws_and_resizes() {
    let cert = TestCert::new();
    let mut server = TestServer::start_graphics(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, mut rx) = connect_ok(&manager, &mut server, &line).await;
    assert!(matches!(server.next().await, Seen::Graphics { .. }));

    // 图形通道重置后的第一块画面是整幅；颜色和位置都对
    let check = |frame: (u16, u16, u16, u16, Vec<u8>), width: u16, height: u16| {
        let (x, y, w, h, rgba) = frame;
        assert_eq!((x, y, w, h), (0, 0, width, height));
        let pixel = |x: u16, y: u16| {
            let at = (usize::from(y) * usize::from(width) + usize::from(x)) * 4;
            <[u8; 4]>::try_from(&rgba[at..at + 4]).unwrap()
        };
        let (left, top) = GFX_AT;
        assert_eq!(pixel(left, top), TILE_RGBA);
        assert_eq!(pixel(left + TILE - 1, top + TILE - 1), TILE_RGBA);
        assert_eq!(pixel(left + TILE, top), [0, 0, 0, 0xFF]);
        rgba.len()
    };
    let frame = loop {
        if let Push::Frame { x, y, w, h, rgba } = next_push(&mut rx).await {
            break (x, y, w, h, rgba);
        }
    };
    let bytes = check(frame, WIDTH, HEIGHT);
    manager.ack(&id, bytes).unwrap();

    // 性能信息：收到了字节、画了一帧，测试服务器发的不是 H.264；本机回环的往返时间可能不到 1 毫秒，只看取得出来
    let stats = manager.stats(&id).unwrap();
    assert!(stats.bytes > u64::from(TILE) * u64::from(TILE) * 4, "{stats:?}");
    assert_eq!((stats.frames, stats.video_frames), (1, 0));

    server.control.send(Control::GraphicsResize(1280, 720)).unwrap();
    let mut resized = None;
    let frame = loop {
        match next_push(&mut rx).await {
            Push::Json(v) if v.get("resized").is_some() => resized = Some(v["resized"].clone()),
            Push::Json(_) => {}
            Push::Frame { x, y, w, h, rgba } => break (x, y, w, h, rgba),
        }
    };
    assert_eq!(resized, Some(json!({ "width": 1280, "height": 720 })), "大小变了要先报，再给画面");
    check(frame, 1280, 720);
    manager.close(&id).unwrap();
}

/// 服务器用 H.264 发画面：向它报了支持，系统解码器解出来，颜色和位置都对，算进视频帧数。
/// 「画质优先」（video 为 false）时不报支持
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn graphics_channel_decodes_h264() {
    let cert = TestCert::new();
    let mut server = TestServer::start_graphics(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, mut rx) = connect_ok(&manager, &mut server, &line).await;
    assert!(matches!(server.next().await, Seen::Graphics { h264: true }));
    server.control.send(Control::Video).unwrap();

    let (x, y, w, h, rgba) = loop {
        if let Push::Frame { x, y, w, h, rgba } = next_push(&mut rx).await {
            manager.ack(&id, rgba.len()).unwrap();
            // 第一块是图形通道重置后的整幅，后面那块才是视频
            if (w, h) == VIDEO {
                break (x, y, w, h, rgba);
            }
        }
    };
    assert_eq!((x, y), (0, 0));
    // 全范围 BT.709：R = Y + 1.5748(V-128)，B = Y + 1.8556(U-128)
    for (px, want) in [(10usize, [171, 0, 0]), (160, [110, 52, 0]), (310, [91, 255, 255])] {
        let at = (100 * usize::from(w) + px) * 4;
        let got = &rgba[at..at + 4];
        assert!(got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 8), "第 {px} 列是 {got:?}，应为 {want:?}");
    }
    assert_eq!(usize::from(h) * usize::from(w) * 4, rgba.len());
    assert_eq!(manager.stats(&id).unwrap().video_frames, 1);
    manager.close(&id).unwrap();

    let (on_event, _rx) = pushes();
    let mut no_video = opts(server.port, PASSWORD, &line, None);
    no_video.video = false;
    manager.connect(None, no_video, on_event).await.unwrap();
    loop {
        if let Seen::Graphics { h264 } = server.next().await {
            assert!(!h264);
            break;
        }
    }
}

/// ⑦ 服务器断开 → 收到 exit，类型是 server（不自动重连），带中文原因
#[tokio::test(flavor = "multi_thread")]
async fn server_disconnect_reports_exit() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, mut rx) = connect_ok(&manager, &mut server, &line).await;
    server.control.send(Control::Disconnect).unwrap();
    assert_eq!(wait_exit(&mut rx).await, json!({ "kind": "server", "message": "会话已被管理员断开" }));
    assert!(manager.ack(&id, 1).is_err(), "断开后会话应已移除");
}

/// ⑧ 关掉还在连接的标签：rdp_connect_cancel 后马上返回「连接已取消」，TCP 连接关掉；取消比连接请求先到也算数
#[tokio::test(flavor = "multi_thread")]
async fn connect_can_be_cancelled() {
    // 只收不回的服务端：连接会一直停在协商这一步
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            let closed_tx = closed_tx.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut buf = [0u8; 1024];
                while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {}
                let _ = closed_tx.send(());
            });
        }
    });

    let manager = Arc::new(RdpManager::new());
    let m = manager.clone();
    let connecting = tokio::spawn(async move {
        let (on_event, _rx) = pushes();
        m.connect(Some("c1"), opts(port, PASSWORD, "", None), on_event).await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = Instant::now();
    manager.cancel_connect("c1");
    let err = tokio::time::timeout(Duration::from_secs(2), connecting).await.expect("取消后应马上返回").unwrap().unwrap_err();
    assert_eq!(error_json(&err), json!({ "kind": "message", "message": "连接已取消" }));
    assert!(started.elapsed() < Duration::from_secs(1));
    tokio::time::timeout(Duration::from_secs(2), closed_rx.recv()).await.expect("取消后 TCP 连接应已关掉");

    // 取消先到
    manager.cancel_connect("c2");
    let (on_event, _rx) = pushes();
    let err = manager.connect(Some("c2"), opts(port, PASSWORD, "", None), on_event).await.unwrap_err();
    assert_eq!(error_json(&err), json!({ "kind": "message", "message": "连接已取消" }));
}

/// ⑨ 冒充：服务器出示已经记录过的证书 A，但手里没有 A 的私钥，握手用另一把私钥 B 签名。
/// 证书 A 在记录里（指纹比对会放行），所以必须由 TLS 的握手签名校验拦下：报 message，服务器连 TLS 都没建成，
/// 更收不到 CredSSP。TLS 1.2 和 1.3 的签名在不同的地方校验，两个都测
#[tokio::test(flavor = "multi_thread")]
async fn impostor_with_recorded_certificate_fails_in_tls() {
    let real = TestCert::new();
    let impostor_key = rcgen::KeyPair::generate().unwrap();
    for (name, v) in [("TLS 1.3", &version::TLS13), ("TLS 1.2", &version::TLS12)] {
        let mut server = TestServer::start_with(&real, tls_config(&real, &impostor_key, &[v]));
        let manager = RdpManager::new();
        let (on_event, _rx) = pushes();
        let known_hosts = real.line(server.port);
        let err = manager.connect(None, opts(server.port, PASSWORD, &known_hosts, None), on_event).await.unwrap_err();
        let json = error_json(&err);
        eprintln!("{name} 冒充者：{json}");
        assert_eq!(json["kind"], "message", "{name}：{json}");
        assert!(json["message"].as_str().unwrap().starts_with("TLS 握手失败"), "{name}：{json}");
        match server.next().await {
            Seen::TlsFailed(_) => {}
            other => panic!("{name}：冒充者不应建成 TLS：{other:?}"),
        }
    }
}

// ---------- 标签换窗口：出口、暂停、接上（docs/specs/tab-windows.md，src/outlet.rs） ----------

/// 照 rdp_connect 的做法连接：推送经出口送到 `owner` 窗口
async fn connect_in(
    manager: &RdpManager,
    outlets: &Outlets<Body>,
    server: &mut TestServer,
    line: &str,
    owner: &str,
) -> (String, UnboundedReceiver<Push>) {
    let (on_event, rx) = pushes();
    let outlet = outlet::rdp_outlet(owner, Box::new(on_event));
    let reply = manager.connect_outlet(None, opts(server.port, PASSWORD, line, None), outlet.clone()).await.unwrap();
    assert!(matches!(server.next().await, Seen::Connected { .. }));
    outlets.insert(&reply.id, outlet);
    (reply.id, rx)
}

/// 收到连上后的那块画面并回执
async fn first_tile(manager: &RdpManager, id: &str, rx: &mut UnboundedReceiver<Push>) {
    loop {
        if let Push::Frame { x, y, w, h, rgba } = next_push(rx).await {
            assert_eq!((x, y, w, h), (0, 0, TILE, TILE));
            manager.ack(id, rgba.len()).unwrap();
            return;
        }
    }
}

/// 暂停：旧窗口一直收到暂停标记为止，标记之后再不该有画面
async fn detach(outlets: &Outlets<Body>, id: &str, owner: &str, rx: &mut UnboundedReceiver<Push>) {
    outlets.detach(id, owner, outlet::detached_marker(), outlet::DETACH_TIMEOUT, || {}).unwrap();
    loop {
        if let Push::Json(v) = next_push(rx).await
            && v == json!({ "detached": true })
        {
            return;
        }
    }
}

/// 换到新窗口：接上后先推当前大小，再推一整幅画面（session_attach 接上后发 Command::Refresh）。
/// 暂停期间什么画面都没留，新窗口收到的第一幅就是整幅
#[tokio::test(flavor = "multi_thread")]
async fn attach_sends_resized_then_full_frame() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let outlets = Outlets::default();
    let line = cert.line(server.port);
    let (id, mut a) = connect_in(&manager, &outlets, &mut server, &line, "main").await;
    first_tile(&manager, &id, &mut a).await;
    detach(&outlets, &id, "main", &mut a).await;

    let (on_event, mut b) = pushes();
    assert_eq!(outlets.get(&id).unwrap().attach("session-1", Box::new(on_event)), Ok(false));
    manager.refresh(&id).unwrap();
    let resized = loop {
        match next_push(&mut b).await {
            Push::Json(v) if v.get("resized").is_some() => break v,
            Push::Json(_) => {}
            Push::Frame { .. } => panic!("大小之前不该先来画面"),
        }
    };
    assert_eq!(resized, json!({ "resized": { "width": WIDTH, "height": HEIGHT } }));
    let Push::Frame { x, y, w, h, rgba } = next_push(&mut b).await else { panic!("大小之后应紧跟一整幅画面") };
    assert_eq!((x, y, w, h), (0, 0, WIDTH, HEIGHT));
    assert_eq!(rgba.len(), usize::from(WIDTH) * usize::from(HEIGHT) * 4);
    let px = |col: usize, row: usize| &rgba[(row * usize::from(WIDTH) + col) * 4..][..4];
    assert_eq!(px(0, 0), TILE_RGBA, "整幅里应有之前画的那块");
    assert_eq!(px(usize::from(TILE) - 1, usize::from(TILE) - 1), TILE_RGBA);
    manager.ack(&id, rgba.len()).unwrap();

    // 接上以后的新画面照常推给新窗口
    server.control.send(Control::Tile).unwrap();
    loop {
        if let Push::Frame { w, h, .. } = next_push(&mut b).await {
            assert_eq!((w, h), (TILE, TILE));
            break;
        }
    }
    assert!(a.try_recv().is_err(), "暂停标记之后旧窗口不该再收到东西");
    manager.close(&id).unwrap();
    assert_eq!(wait_exit(&mut b).await, json!({ "kind": "closed", "message": null }));
}

/// 审查重点 4：暂停期间画面直接丢掉（不占内存），小消息和最后的退出留着，接上后送到新窗口
#[tokio::test(flavor = "multi_thread")]
async fn frames_are_dropped_while_detached() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let outlets = Outlets::default();
    let line = cert.line(server.port);
    let (id, mut a) = connect_in(&manager, &outlets, &mut server, &line, "main").await;
    first_tile(&manager, &id, &mut a).await;
    detach(&outlets, &id, "main", &mut a).await;

    // 服务器先画一块、再断开：同一条连接按序到，退出排进出口时那块画面已经处理过了
    server.control.send(Control::Tile).unwrap();
    server.control.send(Control::Disconnect).unwrap();
    let ended = tokio::time::timeout(WAIT, async {
        while manager.ack(&id, 0).is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(ended.is_ok(), "服务器断开后会话应结束");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let outlet = outlets.get(&id).unwrap();
    assert_eq!(outlet.queued(), 1, "暂停期间只该留下退出，画面要丢掉");

    let (on_event, mut b) = pushes();
    assert_eq!(outlet.attach("session-1", Box::new(on_event)), Ok(true));
    match next_push(&mut b).await {
        Push::Json(v) => assert_eq!(v, json!({ "exit": { "kind": "server", "message": "会话已被管理员断开" } })),
        Push::Frame { .. } => panic!("暂停期间的画面应丢掉"),
    }
    assert!(b.try_recv().is_err());
    assert!(a.try_recv().is_err());
}

/// 审查重点 3：会话搬到新窗口后，旧窗口晚到的关闭、输入不认（rdp_close、rdp_input 先核对归属），
/// 会话照常；新窗口的关闭才算数，退出推给新窗口
#[tokio::test(flavor = "multi_thread")]
async fn close_from_old_owner_is_ignored() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let outlets = Outlets::default();
    let line = cert.line(server.port);
    let (id, mut a) = connect_in(&manager, &outlets, &mut server, &line, "main").await;
    first_tile(&manager, &id, &mut a).await;
    detach(&outlets, &id, "main", &mut a).await;
    // 移动中谁的都不认
    assert_eq!(outlets.as_owner(&id, "main", || manager.close(&id)), Err("会话已移到其他窗口".to_string()));
    let (on_event, mut b) = pushes();
    outlets.get(&id).unwrap().attach("session-1", Box::new(on_event)).unwrap();
    manager.refresh(&id).unwrap();

    let key = |code: &str, down: bool| vec![json!({ "t": "key", "code": code, "down": down })];
    assert_eq!(outlets.as_owner(&id, "main", || manager.close(&id)), Err("会话已移到其他窗口".to_string()));
    assert_eq!(outlets.as_owner(&id, "main", || manager.input(&id, key("KeyB", true))), Err("会话已移到其他窗口".to_string()));
    assert_eq!(outlets.guard(&id, "main"), Err(MoveError::NotOwner));

    // 会话还在：新窗口的按键送到服务器，旧窗口那个没送
    outlets.as_owner(&id, "session-1", || manager.input(&id, key("KeyA", true))).unwrap();
    loop {
        if let Seen::Key { code, released } = server.next().await {
            assert_eq!((code, released), (0x1E, false), "只该收到新窗口的按键");
            break;
        }
    }
    outlets.as_owner(&id, "session-1", || manager.input(&id, key("KeyA", false))).unwrap();
    outlets.as_owner(&id, "session-1", || manager.close(&id)).unwrap();
    assert_eq!(wait_exit(&mut b).await, json!({ "kind": "closed", "message": null }));
    assert!(a.try_recv().is_err(), "旧窗口在标记之后什么都收不到");
}

/// 虚拟盘端到端：默认不公布任何设备 → 宿主公布 → 服务器打开并读到文件内容 → 白名单外的路径被拒绝 →
/// 服务器写进度文件 → 宿主收到清洗过的进度 → 宿主撤掉，服务器收到设备移除
#[tokio::test(flavor = "multi_thread")]
async fn virtual_drive_share_read_progress_unshare() {
    const SCRIPT: &[u8] = b"Write-Output 'EverShell test'\r\n";
    let cert = TestCert::new();
    let mut server = TestServer::start_drive(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, _rx) = connect_ok(&manager, &mut server, &line).await;

    // 初始化时的设备表是空的：没要求就不公布
    assert!(matches!(server.next_drive().await, Seen::DriveAnnounce(devices) if devices.is_empty()));

    let (tx, mut updates) = mpsc::unbounded_channel();
    manager.drive_share(&id, vec![("install.ps1".into(), SCRIPT.to_vec())], move |u| drop(tx.send(u))).unwrap();
    match server.next_drive().await {
        Seen::DriveAnnounce(devices) => assert_eq!(devices, [(1, "EverShell".to_string())]),
        other => panic!("应公布虚拟盘：{other:?}"),
    }
    let next_update = async |updates: &mut UnboundedReceiver<DriveUpdate>| {
        tokio::time::timeout(WAIT, updates.recv()).await.expect("等虚拟盘消息超时").expect("回调已丢")
    };
    assert_eq!(next_update(&mut updates).await, DriveUpdate::Accepted);

    // 读安装脚本
    let open = |path, write, disposition| DriveOp::Open { path, write, disposition };
    let Seen::DriveCreated { status: 0, file_id } = server.drive(open("\\install.ps1", false, CreateDisposition::FILE_OPEN)).await
    else {
        panic!("应能打开安装脚本");
    };
    match server.drive(DriveOp::Read { file_id, length: 64 * 1024, offset: 0 }).await {
        Seen::DriveRead { status: 0, data } => assert_eq!(data, SCRIPT),
        other => panic!("应读到脚本：{other:?}"),
    }
    assert!(matches!(server.drive(DriveOp::Close { file_id }).await, Seen::DriveClosed { status: 0 }));

    // 白名单外的一律拒绝：路径穿越、新建文件、写只读文件
    let refused = [
        open("\\..\\secret.txt", false, CreateDisposition::FILE_OPEN),
        open("\\new.ps1", true, CreateDisposition::FILE_CREATE),
        open("\\install.ps1", true, CreateDisposition::FILE_OVERWRITE_IF),
    ];
    for op in refused {
        assert!(matches!(server.drive(op).await, Seen::DriveCreated { status, file_id: 0 } if status != 0));
    }

    // 写进度
    let Seen::DriveCreated { status: 0, file_id } =
        server.drive(open("\\progress.txt", true, CreateDisposition::FILE_OVERWRITE_IF)).await
    else {
        panic!("应能打开进度文件");
    };
    let progress = b"step 1/3\r\n\x1b[2J50%\r\n".to_vec();
    match server.drive(DriveOp::Write { file_id, data: progress.clone(), offset: 0 }).await {
        Seen::DriveWrote { status: 0, length } => assert_eq!(length as usize, progress.len()),
        other => panic!("应能写进度：{other:?}"),
    }
    // 写超上限被拒绝
    let huge = vec![b'x'; 64 * 1024];
    assert!(matches!(server.drive(DriveOp::Write { file_id, data: huge, offset: 1 }).await, Seen::DriveWrote { status, length: 0 } if status != 0));
    assert!(matches!(server.drive(DriveOp::Close { file_id }).await, Seen::DriveClosed { status: 0 }));
    // 覆盖打开时先清空（报一次空的），写入后报内容；控制字符已转义
    let lines = loop {
        if let DriveUpdate::Progress { lines } = next_update(&mut updates).await
            && !lines.is_empty()
        {
            break lines;
        }
    };
    assert_eq!(lines, ["step 1/3", "\\u{1b}[2J50%"]);

    // 脚本报到后宿主换文件（撤掉任务文件）：Windows 正开着的进度文件照样能写（真机上作废它会让脚本卡死），不重新公布
    let Seen::DriveCreated { status: 0, file_id } = server.drive(open("\\progress.txt", true, CreateDisposition::FILE_OPEN_IF)).await
    else {
        panic!("应能打开进度文件");
    };
    let (tx2, mut updates2) = mpsc::unbounded_channel();
    manager.drive_share(&id, vec![("install.ps1".into(), SCRIPT.to_vec())], move |u| drop(tx2.send(u))).unwrap();
    assert!(matches!(
        server.drive(DriveOp::Write { file_id, data: b"more\r\n".to_vec(), offset: u64::MAX }).await,
        Seen::DriveWrote { status: 0, length: 6 }
    ));
    assert!(matches!(server.drive(DriveOp::Close { file_id }).await, Seen::DriveClosed { status: 0 }));
    // 已经接受过的盘再放文件：马上再报一次「已接受」，之后才是进度
    assert_eq!(next_update(&mut updates2).await, DriveUpdate::Accepted);
    assert!(matches!(next_update(&mut updates2).await, DriveUpdate::Progress { lines } if lines.last().map(String::as_str) == Some("more")));

    // 一件事做完只清空、不撤掉（真机上撤掉再公布，`\\tsclient\EverShell` 仍指着撤掉的那个，访问它的程序卡死）
    manager.drive_park(&id).unwrap();
    assert!(matches!(
        server.drive(open("\\install.ps1", false, CreateDisposition::FILE_OPEN)).await,
        Seen::DriveCreated { status, file_id: 0 } if status != 0
    ));
    // 下一件事：不重新公布，马上报「已接受」，新文件读得到，进度从头来
    let (tx3, mut updates3) = mpsc::unbounded_channel();
    manager.drive_share(&id, vec![("setup.ps1".into(), SCRIPT.to_vec())], move |u| drop(tx3.send(u))).unwrap();
    assert_eq!(next_update(&mut updates3).await, DriveUpdate::Accepted);
    let Seen::DriveCreated { status: 0, file_id } = server.drive(open("\\setup.ps1", false, CreateDisposition::FILE_OPEN)).await else {
        panic!("应能打开新放的脚本");
    };
    assert!(matches!(server.drive(DriveOp::Read { file_id, length: 4096, offset: 0 }).await, Seen::DriveRead { status: 0, data } if data == SCRIPT));
    assert!(matches!(server.drive(DriveOp::Close { file_id }).await, Seen::DriveClosed { status: 0 }));

    // 撤掉（被拒绝、出错时的清理路径）
    manager.drive_unshare(&id).unwrap();
    assert!(matches!(server.next_drive().await, Seen::DriveRemoved(ids) if ids == [1]));
    manager.close(&id).unwrap();
    assert!(server.ended().await > 0);
}

/// 高性能模式的自动安装：按下 Win+R 后左下角没有变（「运行」窗口没打开），一个字都不输入、不按回车，报错
#[tokio::test(flavor = "multi_thread")]
async fn run_command_types_nothing_when_the_run_dialog_does_not_open() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, _rx) = connect_ok(&manager, &mut server, &line).await;

    let err = manager.type_run_command(&id, r"powershell -File \\tsclient\EverShell\setup.ps1").await.unwrap_err();
    assert_eq!(err.to_string(), "未检测到「运行」窗口，未输入任何内容。可能的原因：有全屏程序、屏幕已锁定，或「运行」窗口已被禁用。");
    // 服务器只看到 Win+R 按下、松开，之后什么都没有
    let mut keys = Vec::new();
    while let Ok(Some(seen)) = tokio::time::timeout(Duration::from_millis(800), server.seen.recv()).await {
        match seen {
            Seen::Key { code, released } => keys.push((code, released)),
            Seen::Unicode { .. } => panic!("「运行」窗口没打开时不能输入文字"),
            _ => {}
        }
    }
    assert_eq!(keys, [(0x5B, false), (0x13, false), (0x13, true), (0x5B, true)]);
}

/// 左下角出现一大块（「运行」窗口打开了）以后才输入命令、按回车
#[tokio::test(flavor = "multi_thread")]
async fn run_command_types_after_the_run_dialog_opens() {
    let cert = TestCert::new();
    let mut server = TestServer::start(&cert);
    let manager = RdpManager::new();
    let line = cert.line(server.port);
    let (id, _, _rx) = connect_ok(&manager, &mut server, &line).await;
    let command = "cmd /c exit";

    let typing = manager.type_run_command(&id, command);
    let watch = async {
        let mut painted = false;
        let mut typed_before_paint = 0;
        let mut typed = 0;
        let mut enter = Vec::new();
        loop {
            match server.next().await {
                Seen::Key { code: 0x13, released: true } if !painted => {
                    // Win+R 到了：「运行」窗口弹出来
                    assert!(server.control.send(Control::Corner).is_ok());
                    painted = true;
                }
                Seen::Unicode { released: false } if !painted => typed_before_paint += 1,
                Seen::Unicode { released: false } => typed += 1,
                Seen::Key { code: 0x1C, released } => {
                    enter.push(released);
                    if released {
                        return (typed_before_paint, typed, enter);
                    }
                }
                _ => {}
            }
        }
    };
    let (result, (before, typed, enter)) = tokio::join!(typing, watch);
    result.unwrap();
    assert_eq!(before, 0, "窗口出现之前不能输入");
    assert_eq!(typed, command.chars().count());
    assert_eq!(enter, [false, true]);
}

