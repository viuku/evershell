//! 高性能模式的内嵌中继（docs/specs/high-performance-v2.md「第三步的施工图」）。
//!
//! airhand 的主控端只会「连中继、报控制码」。我们不让使用者接触中继和控制码：被控端程序自己带一个中继
//! （[`EmbeddedRelay`]），在一个固定的 UDP 端口上监听；同一台电脑上的被控端会话进程用**固定的**控制码和
//! [`HostCredential`] 向它登记；EverShell 只填地址，控制码是写死的常量。
//!
//! 中继本身是 airhand 的中转服务器原样当库用（vendor/airhand/airhand-server，补丁见 vendor/README.md），
//! 这一层只做内嵌要的几件事：
//!
//! - **登记只认本机的那一个被控端**：被控端发来的信令先过 [`host_message_allowed`]，只有来自本机回环地址、
//!   带着本中继的固定控制码和 [`HostCredential`] 的注册才放行；别的（外面来的注册、换控制码、换密钥）
//!   一律拒绝并断开。主控端从哪里来都可以，它们能不能进被控端由端到端握手（已配对的公钥）决定。
//! - **固定控制码**：登记密钥由服务器密钥（[`ServerKey`]，调用方保存）和控制码算出，同一把密钥、同一个控制码
//!   永远是同一份凭据。服务重启、会话进程重启都用同一份，控制码不变，主控端手里的重连凭证也继续有效。
//! - **限速按「主控端都来自少数几个地址」重调**（[`Limits`]）：控制码是公开的常量，「猜控制码」的限速
//!   没有意义，关掉；仍然防资源耗尽（同时连接数、每秒新连接数、每台被控端的会话数）。
//! - **同一个端口按 ALPN 分流**（[`Protocol`]）：airhand 的 ALPN 交给中继，调用方注册的别的 ALPN 交给
//!   调用方的处理函数（拿到一条握手完成的 QUIC 连接）。
//!
//! **日志**：airhand 的中转在 info 级别写控制码、对方报的电脑名、来源地址，warn 里可能带出登记密钥
//! （见 [`QUIET_LOG_TARGETS`]）。这一层自己的日志不写控制码、密钥、电脑名。

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use airhand_proto::signal::{ClientMsg, Reclaim};
use airhand_proto::{ALPN, CODE_MAX, CODE_MIN};
use airhand_server::broker::{Broker, Config as BrokerConfig, Embed};
use quinn::{Endpoint, EndpointConfig, VarInt};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::sync::{Semaphore, oneshot};
use tokio::task::JoinHandle;
use zeroize::Zeroize;

/// 调用方的处理函数要用同一个版本的 quinn
pub use quinn;

/// airhand 自己的 ALPN（`airhand/1`）：协商出它的连接交给中继
pub const AIRHAND_ALPN: &[u8] = ALPN;

/// airhand 中转、链路、协议库的日志 target。它们在 info 级别写控制码、对方报的电脑名、来源地址，
/// warn 里可能带出登记密钥（被控端发错消息时整条消息原样记下）。宿主进程的日志设置里把这些 target 设成
/// `error`（它们没有 error 级别的日志，等于关掉），或者至少 `warn` 且接受上面的风险。
/// 它们用 `tracing`；没装 tracing 订阅者时经 `log` 转出来，target 名字一样
pub const QUIET_LOG_TARGETS: &[&str] = &["airhand_server", "airhand_link", "airhand_proto"];

/// 握手（QUIC + TLS）最多等这么久，和上游服务器一样
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// 算登记密钥用的固定随机数（见 [`HostCredential`]）。登记密钥本来就是「随机数 | 签名」，随机数是公开的那一半
const CREDENTIAL_NONCE: [u8; 8] = *b"evershel";

/// 自动生成证书时写进去的名字。airhand 的主控端只认证书指纹、不查名字（地址是 IP 时用 `airhand` 作 SNI）
const CERT_NAMES: [&str; 2] = ["airhand", "localhost"];

/// 出错
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("配置不正确：{0}")]
    Config(String),
    #[error("证书或私钥无法读取或生成：{0}")]
    Certificate(String),
    #[error("无法监听 {addr}：{source}")]
    Bind {
        addr: SocketAddr,
        source: std::io::Error,
    },
    #[error("中继启动失败：{0}")]
    Start(String),
}

/// 服务器密钥：给登记密钥、重连凭证签名。调用方保存（Windows 上只许系统和管理员读），每次启动带上；
/// 换了它，同机被控端的登记凭据和主控端手里的重连凭证随之作废（控制码不变，被控端下次启动用新凭据）
#[derive(Clone)]
pub struct ServerKey([u8; 32]);

impl ServerKey {
    pub fn generate() -> Self {
        Self(rand::random())
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// 用来保存。不要打进日志
    pub fn to_bytes(&self) -> [u8; 32] {
        self.0
    }
}

impl Drop for ServerKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for ServerKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ServerKey(..)")
    }
}

/// 同机的被控端向中继登记用的凭据：第一次连就带着它注册（airhand 的「取回控制码」，
/// `airhand_link::host::run` 的 `reclaim`）。由服务器密钥和控制码算出，同一把密钥、同一个控制码总是同一份
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct HostCredential {
    pub code: u32,
    pub secret: [u8; 16],
}

impl HostCredential {
    pub fn reclaim(&self) -> Reclaim {
        Reclaim {
            code: self.code,
            secret: self.secret,
        }
    }
}

impl fmt::Debug for HostCredential {
    // 控制码虽然是常量，也不进日志：airhand 那边的日志里有它，留着好分辨是谁写的
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HostCredential(..)")
    }
}

/// 中继证书放在哪
#[derive(Clone)]
pub enum CertStore {
    /// 这个目录下的 `cert.pem`、`key.pem`；没有就生成一张自签名证书写进去（目录不存在会创建）。
    /// **目录和私钥文件的权限由调用方保证**（Mac、Linux 上私钥文件会设成 600，Windows 上不设）
    Dir(PathBuf),
    /// 每次启动生成一张、只在内存里（指纹每次都变，测试用）
    Memory,
    /// 调用方给的证书和私钥（DER；私钥是 PKCS#8）。调用方自己保存（例如 Windows 被控端用 DPAPI 加密后存盘），
    /// 第一次用 [`generate_certificate`] 生成
    Der {
        cert: Vec<u8>,
        key: zeroize::Zeroizing<Vec<u8>>,
    },
}

impl fmt::Debug for CertStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Dir(d) => f.debug_tuple("Dir").field(d).finish(),
            Self::Memory => f.write_str("Memory"),
            Self::Der { .. } => f.write_str("Der(..)"),
        }
    }
}

/// 生成一张中继用的自签名证书：返回（证书 DER，私钥 PKCS#8 DER）。和 [`CertStore::Dir`] 首次生成的是同一种
pub fn generate_certificate() -> Result<(Vec<u8>, zeroize::Zeroizing<Vec<u8>>), Error> {
    let names: Vec<String> = CERT_NAMES.iter().map(|s| s.to_string()).collect();
    let ck = rcgen::generate_simple_self_signed(names).map_err(|e| Error::Certificate(e.to_string()))?;
    Ok((
        ck.cert.der().to_vec(),
        zeroize::Zeroizing::new(ck.signing_key.serialize_der()),
    ))
}

/// 限速和上限。默认值按「主控端都来自少数几个地址（一个人的几台设备）」定，依据写在每一项上
#[derive(Clone, Debug)]
pub struct Limits {
    /// 同时最多这么多条 QUIC 连接（airhand 的和别的 ALPN 的一起算），满了新来的直接拒绝。
    /// 默认 64：一个主控端进程只开一条连中继的连接（会话都走它），被控端一条，加上登记通道，一个人用不到十条
    pub max_connections: usize,
    /// 每秒最多接受这么多条新连接（令牌桶的速率），默认 10
    pub new_connections_per_second: u32,
    /// 令牌桶的容量（一下子最多接受这么多条新连接），默认 20
    pub new_connections_burst: u32,
    /// 同一个来源（IPv4 地址、IPv6 的 /64）最多同时有几条连接，默认 16（上游 128：给公司出口后面的很多台设备）
    pub max_conns_per_source: usize,
    /// 被控端最多同时有几个会话（中继上的名额），默认 8（上游 4）。断开的会话要等控制通道结束才归还
    /// （本机测约 20 毫秒），紧挨着重连时前几个还没收尾，4 个偶尔会满（实测撞上过「会话数已满」）。
    /// 没配对的主控端占不住名额：被控端的端到端握手一拒绝，名额就归还
    pub max_sessions: usize,
    /// 同一个来源一分钟内最多向被控端发起几个会话，默认 60。上游是 6，针对公网上知道控制码的人反复发起连接
    /// 占满槽位；我们实测连续重连几次就会撞上。这里的门槛是端到端握手（已配对的公钥），发起一次只让被控端
    /// 做一次很便宜的握手，所以放宽到平均每秒一次，只防失控的重连循环
    pub connects_per_minute: usize,
    /// 剪贴板里的文件经中继一次最多传多少（`None` 不限，默认不限）。上游限 50 MiB 是为了公网中转的流量；
    /// 内嵌中继就在被控端本机，经中继和直连走的是同一台电脑的网络
    pub file_limit: Option<u64>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_connections: 64,
            new_connections_per_second: 10,
            new_connections_burst: 20,
            max_conns_per_source: 16,
            max_sessions: 8,
            connects_per_minute: 60,
            file_limit: None,
        }
    }
}

/// 别的 ALPN 的处理函数：拿到一条握手完成的连接，处理完返回。连接占着 [`Limits::max_connections`] 的一个名额，
/// 直到返回为止。传输参数和 airhand 的一样（同时只能开 1 条双向流，空闲 20 秒断开，见
/// `airhand_server::transport_config`）
pub type Handler =
    Arc<dyn Fn(quinn::Connection) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// 同一个端口上的另一种协议
#[derive(Clone)]
pub struct Protocol {
    pub alpn: Vec<u8>,
    pub handler: Handler,
}

impl fmt::Debug for Protocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Protocol")
            .field("alpn", &String::from_utf8_lossy(&self.alpn))
            .finish_non_exhaustive()
    }
}

/// 启动参数
#[derive(Clone, Debug)]
pub struct Config {
    /// 监听的地址和端口。`[::]:端口` 同时收 IPv4 和 IPv6；端口给 0 由系统挑（测试用）
    pub listen: SocketAddr,
    pub certificate: CertStore,
    /// 固定控制码（6 位数字，100000～999999）。EverShell 和被控端各写死同一个
    pub code: u32,
    /// `None`：生成一把新的，从 [`EmbeddedRelay::server_key`] 取出来保存
    pub server_key: Option<ServerKey>,
    pub limits: Limits,
    /// 同一个端口上的别的协议（ALPN 不能和 airhand 的重复）
    pub protocols: Vec<Protocol>,
}

/// 统计
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RelayStats {
    /// 登记着的被控端（0 或 1；正在登记、正在断开的也算）
    pub hosts: usize,
    /// 会话（经中继的，以及只是经中继建立、画面走直连的）
    pub sessions: usize,
    /// 现在的连接数（各种 ALPN 一起）
    pub connections: usize,
    /// 启动以来因为每秒新连接数超限拒绝的
    pub refused_rate: u64,
    /// 启动以来因为同时连接数满了拒绝的
    pub refused_full: u64,
    /// 启动以来拒绝的被控端登记（不是本机来的、凭据不对、要换控制码或密钥，见 [`host_message_allowed`]）
    pub refused_hosts: u64,
}

/// 被控端发来的这条信令放不放行（[`Embed::host_filter`]）：只放行来自本机回环地址、带着 `credential`
/// （控制码和密钥都对上）、不要求换密钥的注册。换控制码（`Release`）、换密钥（`Rekey`、注册时 `rekey`）都不放行：
/// 内嵌中继的凭据必须一直不变，服务和会话进程重启后才能用同一份登记
pub fn host_message_allowed(
    peer: SocketAddr,
    msg: &ClientMsg,
    credential: &HostCredential,
) -> bool {
    match msg {
        ClientMsg::Register {
            reclaim: Some(r),
            rekey: false,
            ..
        } => {
            peer.ip().to_canonical().is_loopback()
                && r.code == credential.code
                && ct_eq(&r.secret, &credential.secret)
        }
        _ => false,
    }
}

/// 用时和内容无关的比较
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// 每秒新连接数的令牌桶
struct RateGate {
    tokens: f64,
    last: Instant,
    rate: f64,
    burst: f64,
}

impl RateGate {
    fn new(rate: u32, burst: u32) -> Self {
        let burst = f64::from(burst.max(1));
        Self {
            tokens: burst,
            last: Instant::now(),
            rate: f64::from(rate.max(1)),
            burst,
        }
    }

    fn take(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * self.rate).min(self.burst);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

#[derive(Default)]
struct Counters {
    refused_rate: AtomicU64,
    refused_full: AtomicU64,
    refused_hosts: AtomicU64,
}

/// 运行中的内嵌中继。丢掉时立即关掉（不等连接收尾）；要等收尾用 [`EmbeddedRelay::shutdown`]
pub struct EmbeddedRelay {
    local_addr: SocketAddr,
    fingerprint: String,
    server_key: ServerKey,
    credential: HostCredential,
    broker: Arc<Broker>,
    endpoint: Endpoint,
    slots: Arc<Semaphore>,
    max_connections: usize,
    counters: Arc<Counters>,
    stop: Option<oneshot::Sender<()>>,
    tasks: Vec<JoinHandle<()>>,
}

impl fmt::Debug for EmbeddedRelay {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EmbeddedRelay")
            .field("local_addr", &self.local_addr)
            .finish_non_exhaustive()
    }
}

impl EmbeddedRelay {
    /// 绑定端口、加载或生成证书，开始接受连接。要在 tokio 运行时里调用
    pub fn start(config: Config) -> Result<Self, Error> {
        let Config {
            listen,
            certificate,
            code,
            server_key,
            limits,
            protocols,
        } = config;
        if !(CODE_MIN..=CODE_MAX).contains(&code) {
            return Err(Error::Config(format!(
                "控制码要在 {CODE_MIN}～{CODE_MAX} 之间"
            )));
        }
        let mut handlers: HashMap<Vec<u8>, Handler> = HashMap::new();
        let mut alpn = vec![ALPN.to_vec()];
        for p in protocols {
            if p.alpn.is_empty() || p.alpn.len() > 255 {
                return Err(Error::Config("ALPN 的长度要在 1～255 字节之间".into()));
            }
            if alpn.contains(&p.alpn) {
                return Err(Error::Config(format!(
                    "ALPN 重复：{}",
                    String::from_utf8_lossy(&p.alpn)
                )));
            }
            alpn.push(p.alpn.clone());
            handlers.insert(p.alpn, p.handler);
        }
        let runtime = quinn::default_runtime()
            .ok_or_else(|| Error::Start("没有在 tokio 运行时里调用".into()))?;

        let (chain, key, fingerprint) = load_certificate(&certificate)?;
        let server_config = airhand_server::server_config_with_alpn(chain, key, alpn)
            .map_err(|e| Error::Certificate(format!("{e:#}")))?;

        let server_key = server_key.unwrap_or_else(ServerKey::generate);
        let counters = Arc::new(Counters::default());
        let filter_counters = counters.clone();
        // 先建 broker 才能算凭据，而过滤函数要用凭据：用一个先空着、建好之后再填的格子
        let credential_cell: Arc<std::sync::OnceLock<HostCredential>> = Arc::default();
        let filter_cell = credential_cell.clone();
        let embed = Embed {
            server_key: Some(server_key.to_bytes()),
            // 控制码是公开的常量，「猜控制码」的限速没有意义（见 Limits::connects_per_minute 的说明）
            fail_limit: usize::MAX,
            host_filter: Some(Box::new(move |_broker, peer, msg| {
                let allowed = filter_cell
                    .get()
                    .is_some_and(|c| host_message_allowed(peer, msg, c));
                if !allowed {
                    filter_counters
                        .refused_hosts
                        .fetch_add(1, Ordering::Relaxed);
                    log::warn!("内嵌中继拒绝了一次被控端登记（不是本机，或者凭据不对）");
                }
                allowed
            })),
        };
        let broker = Broker::with_embed(
            BrokerConfig {
                max_sessions_per_host: limits.max_sessions.max(1),
                db: None,
                max_conns_per_ip: limits.max_conns_per_source.max(1),
                // 只有固定控制码能登记（过滤函数），不会分配新的控制码
                new_codes_per_ip: 1,
                connects_per_minute: limits.connects_per_minute.max(limits.max_sessions).max(1),
                file_limit: limits.file_limit,
            },
            embed,
        )
        .map_err(|e| Error::Start(format!("{e:#}")))?;
        let credential = HostCredential {
            code,
            secret: broker.issue_secret_with_nonce(code, CREDENTIAL_NONCE),
        };
        let _ = credential_cell.set(credential);

        // 和上游一样：IPv6 的未指定地址开成双栈
        let socket =
            airhand_link::udp::bind(listen, listen.is_ipv6() && listen.ip().is_unspecified())
                .map_err(|source| Error::Bind {
                    addr: listen,
                    source,
                })?;
        let endpoint = Endpoint::new(
            EndpointConfig::default(),
            Some(server_config),
            socket,
            runtime,
        )
        .map_err(|source| Error::Bind {
            addr: listen,
            source,
        })?;
        let local_addr = endpoint.local_addr().map_err(|source| Error::Bind {
            addr: listen,
            source,
        })?;

        let max_connections = limits.max_connections.max(1);
        let slots = Arc::new(Semaphore::new(max_connections));
        let (stop, stopped) = oneshot::channel();
        let janitor = tokio::spawn(broker.clone().janitor());
        let accept = tokio::spawn(accept_loop(
            endpoint.clone(),
            broker.clone(),
            Arc::new(handlers),
            RateGate::new(
                limits.new_connections_per_second,
                limits.new_connections_burst,
            ),
            slots.clone(),
            counters.clone(),
            stopped,
        ));
        log::info!("内嵌中继已启动，监听 {local_addr}");
        Ok(Self {
            local_addr,
            fingerprint,
            server_key,
            credential,
            broker,
            endpoint,
            slots,
            max_connections,
            counters,
            stop: Some(stop),
            tasks: vec![janitor, accept],
        })
    }

    /// 实际监听的地址（端口给 0 时看这里）
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// 中继证书的 SHA-256 指纹（64 位小写十六进制）。主控端只认它
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    /// 服务器密钥（启动时没给就是新生成的）。调用方保存，下次启动带上
    pub fn server_key(&self) -> &ServerKey {
        &self.server_key
    }

    /// 同机被控端登记用的凭据
    pub fn credential(&self) -> HostCredential {
        self.credential
    }

    pub fn stats(&self) -> RelayStats {
        let s = self.broker.stats();
        RelayStats {
            hosts: s.hosts,
            sessions: s.sessions,
            connections: self.max_connections - self.slots.available_permits(),
            refused_rate: self.counters.refused_rate.load(Ordering::Relaxed),
            refused_full: self.counters.refused_full.load(Ordering::Relaxed),
            refused_hosts: self.counters.refused_hosts.load(Ordering::Relaxed),
        }
    }

    /// 优雅关停：不再接受新连接，通知所有连接关闭，最多等 3 秒让它们收尾
    pub async fn shutdown(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.endpoint.close(VarInt::from_u32(0), b"server shutdown");
        let _ = tokio::time::timeout(Duration::from_secs(3), self.endpoint.wait_idle()).await;
        log::info!("内嵌中继已停止");
    }
}

impl Drop for EmbeddedRelay {
    fn drop(&mut self) {
        self.endpoint.close(VarInt::from_u32(0), b"server shutdown");
        for t in &self.tasks {
            t.abort();
        }
    }
}

fn load_certificate(
    store: &CertStore,
) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>, String), Error> {
    match store {
        CertStore::Dir(dir) => {
            let names: Vec<String> = CERT_NAMES.iter().map(|s| s.to_string()).collect();
            let c = airhand_server::tls::load_or_generate(
                &dir.join("cert.pem"),
                &dir.join("key.pem"),
                &names,
            )
            .map_err(|e| Error::Certificate(format!("{e:#}")))?;
            Ok((c.chain, c.key, c.fingerprint))
        }
        CertStore::Memory => {
            let names: Vec<String> = CERT_NAMES.iter().map(|s| s.to_string()).collect();
            let ck = rcgen::generate_simple_self_signed(names)
                .map_err(|e| Error::Certificate(e.to_string()))?;
            let cert = ck.cert.der().clone();
            let key = PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der()).into();
            let fingerprint = airhand_server::tls::fingerprint(&cert);
            Ok((vec![cert], key, fingerprint))
        }
        CertStore::Der { cert, key } => {
            let cert = CertificateDer::from(cert.clone());
            let key = PrivatePkcs8KeyDer::from(key.to_vec()).into();
            let fingerprint = airhand_server::tls::fingerprint(&cert);
            Ok((vec![cert], key, fingerprint))
        }
    }
}

/// 接受连接：先过每秒新连接数和同时连接数，握手完成后按 ALPN 交给中继或调用方
async fn accept_loop(
    endpoint: Endpoint,
    broker: Arc<Broker>,
    handlers: Arc<HashMap<Vec<u8>, Handler>>,
    mut rate: RateGate,
    slots: Arc<Semaphore>,
    counters: Arc<Counters>,
    mut stop: oneshot::Receiver<()>,
) {
    loop {
        let incoming = tokio::select! {
            biased;
            _ = &mut stop => break,
            incoming = endpoint.accept() => match incoming {
                Some(i) => i,
                None => break,
            },
        };
        if !rate.take(Instant::now()) {
            counters.refused_rate.fetch_add(1, Ordering::Relaxed);
            log::debug!("新连接过多，拒绝一次");
            incoming.refuse();
            continue;
        }
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            counters.refused_full.fetch_add(1, Ordering::Relaxed);
            log::debug!("同时连接数已满，拒绝一次");
            incoming.refuse();
            continue;
        };
        let broker = broker.clone();
        let handlers = handlers.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
                Ok(Ok(c)) => c,
                _ => return,
            };
            match negotiated_alpn(&conn) {
                Some(p) if p == ALPN => broker.handle_connection(conn).await,
                Some(p) => match handlers.get(&p) {
                    Some(h) => h(conn).await,
                    // 服务器只声明了这几种，TLS 握手时就会拒绝别的；走到这里说明对不上，直接关
                    None => conn.close(VarInt::from_u32(0), b"unknown protocol"),
                },
                None => conn.close(VarInt::from_u32(0), b"no protocol"),
            }
        });
    }
}

/// 握手协商出的 ALPN
fn negotiated_alpn(conn: &quinn::Connection) -> Option<Vec<u8>> {
    conn.handshake_data()?
        .downcast::<quinn::crypto::rustls::HandshakeData>()
        .ok()?
        .protocol
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cred() -> HostCredential {
        HostCredential {
            code: 123_456,
            secret: [7; 16],
        }
    }

    fn register(code: u32, secret: [u8; 16], rekey: bool) -> ClientMsg {
        ClientMsg::Register {
            reclaim: Some(Reclaim { code, secret }),
            keep: false,
            rekey,
        }
    }

    #[test]
    fn only_local_registrations_with_the_credential_are_allowed() {
        let c = cred();
        let local: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let local6: SocketAddr = "[::1]:5000".parse().unwrap();
        let mapped: SocketAddr = "[::ffff:127.0.0.1]:5000".parse().unwrap();
        let lan: SocketAddr = "192.168.1.20:5000".parse().unwrap();
        let tailnet: SocketAddr = "100.64.0.9:5000".parse().unwrap();
        let ok = register(c.code, c.secret, false);
        assert!(host_message_allowed(local, &ok, &c));
        assert!(host_message_allowed(local6, &ok, &c));
        assert!(host_message_allowed(mapped, &ok, &c));
        // 外面来的，凭据对也不行
        assert!(!host_message_allowed(lan, &ok, &c));
        assert!(!host_message_allowed(tailnet, &ok, &c));
        // 本机来的，凭据不对、控制码不对、要换密钥、不带凭据
        assert!(!host_message_allowed(
            local,
            &register(c.code, [8; 16], false),
            &c
        ));
        assert!(!host_message_allowed(
            local,
            &register(654_321, c.secret, false),
            &c
        ));
        assert!(!host_message_allowed(
            local,
            &register(c.code, c.secret, true),
            &c
        ));
        let fresh = ClientMsg::Register {
            reclaim: None,
            keep: false,
            rekey: false,
        };
        assert!(!host_message_allowed(local, &fresh, &c));
        // 换控制码、换密钥
        assert!(!host_message_allowed(local, &ClientMsg::Release, &c));
        assert!(!host_message_allowed(
            local,
            &ClientMsg::Rekey { secret: c.secret },
            &c
        ));
    }

    #[test]
    fn rate_gate_refills() {
        let t0 = Instant::now();
        let mut g = RateGate::new(10, 3);
        assert!(g.take(t0) && g.take(t0) && g.take(t0));
        assert!(!g.take(t0));
        // 0.1 秒补一个
        assert!(g.take(t0 + Duration::from_millis(110)));
        assert!(!g.take(t0 + Duration::from_millis(110)));
        // 补满也不超过容量
        let later = t0 + Duration::from_secs(60);
        assert!(g.take(later) && g.take(later) && g.take(later));
        assert!(!g.take(later));
    }

    /// 调用方保存的证书（DER）：同一份证书每次加载出来的指纹一样，Debug 不打出私钥
    #[test]
    fn provided_der_certificate_keeps_its_fingerprint() {
        let (cert, key) = generate_certificate().unwrap();
        let store = CertStore::Der {
            cert: cert.clone(),
            key: key.clone(),
        };
        let (_, _, a) = load_certificate(&store).unwrap();
        let (_, _, b) = load_certificate(&store).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        let (other, okey) = generate_certificate().unwrap();
        let (_, _, c) = load_certificate(&CertStore::Der {
            cert: other,
            key: okey,
        })
        .unwrap();
        assert_ne!(a, c);
        assert_eq!(format!("{store:?}"), "Der(..)");
    }

    #[test]
    fn secrets_do_not_leak_through_debug() {
        let k = ServerKey::from_bytes([0xab; 32]);
        assert!(!format!("{k:?}").contains("ab"));
        assert!(!format!("{:?}", cred()).contains("123456"));
    }

    #[tokio::test]
    async fn rejects_bad_config() {
        let base = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            certificate: CertStore::Memory,
            code: 99,
            server_key: None,
            limits: Limits::default(),
            protocols: Vec::new(),
        };
        assert!(matches!(
            EmbeddedRelay::start(base.clone()),
            Err(Error::Config(_))
        ));
        let handler: Handler = Arc::new(|_| Box::pin(async {}));
        let dup = Config {
            code: 123_456,
            protocols: vec![Protocol {
                alpn: ALPN.to_vec(),
                handler,
            }],
            ..base
        };
        assert!(matches!(EmbeddedRelay::start(dup), Err(Error::Config(_))));
    }

    /// 同一把服务器密钥、同一个控制码总是同一份凭据（服务重启后会话进程拿旧的也能登记）
    #[tokio::test]
    async fn credential_is_stable_for_a_key() {
        let key = ServerKey::generate();
        let start = |key: Option<ServerKey>| {
            EmbeddedRelay::start(Config {
                listen: "127.0.0.1:0".parse().unwrap(),
                certificate: CertStore::Memory,
                code: 123_456,
                server_key: key,
                limits: Limits::default(),
                protocols: Vec::new(),
            })
            .unwrap()
        };
        let a = start(Some(key.clone()));
        let b = start(Some(key.clone()));
        let c = start(None);
        assert_eq!(a.credential(), b.credential());
        assert_ne!(a.credential(), c.credential());
        assert_eq!(a.server_key().to_bytes(), key.to_bytes());
    }
}
