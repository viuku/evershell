//! 高性能模式的被控端一侧，与平台无关的组装（docs/specs/high-performance-v2.md「整条链路」）。
//!
//! ```text
//!                 一个 UDP 端口（默认 hp_enroll::DEFAULT_PORT），QUIC，按 ALPN 分流
//!                 ┌───────────────────────────────────────────────┐
//!  主控端 ──QUIC──▶ airhand/1          → 内嵌中继（hp-relay）  ◀── 同机的会话进程（固定凭据登记，只认回环）
//!                 │ evershell-enroll/1 → 登记（hp-enroll 服务端）──▶ 已配对列表（PairedStore）
//!                 └───────────────────────────────────────────────┘           │
//!                                     会话进程的端到端握手：PairedGate 只放行列表里的公钥
//! ```
//!
//! [`HostCore::start`] 起内嵌中继，在 [`hp_enroll::ALPN`] 上挂登记服务。登记用的通道绑定是本机中继证书的
//! SHA-256 指纹（发给主控端钉住的也是它）。Windows 的身份验证（[`hp_enroll::Authenticator`]）、已配对列表、
//! 身份密钥都由调用方注入：生产上是 hp-enroll 的 Windows 实现、文件、DPAPI；测试里是内存账户表和内存存储。
//!
//! 会话进程那一侧（`airhand_link::host::run`）不在这里跑：生产上它在另一个进程里，用
//! [`HostCore::credential`] 和 [`HostCore::gate`] 同样的数据（经本机通道转过去）。

pub mod ending;
pub mod gate;
pub mod guard;
pub mod handover;
pub mod paired;
pub mod pending;
pub mod sessions;
pub mod unattended;

use std::net::{Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use airhand_link::host::Gate;
use airhand_link::secure::unhex32;
use hp_enroll::{Authenticator, HostRecord, LimitConfig, RateLimiter, ServerConfig};
use hp_relay::{CertStore, EmbeddedRelay, HostCredential, Limits, Protocol, ServerKey, quinn};
use tokio::sync::broadcast;

pub use ending::{EndLock, Why};
pub use gate::{HostKeyStore, MemoryHostKeyStore, PairedGate, load_or_create_identity};
pub use guard::Guard;
pub use paired::{FilePairedStore, MemoryPairedStore, PairedEntry, PairedStore, StoreError};
pub use sessions::{Revoked, Sessions};
pub use unattended::Unattended;

/// 内嵌中继的固定控制码。主控端不需要写死它：登记时被控端把它交给主控端
pub const FIXED_CODE: u32 = 271_828;
/// 被控端程序的版本（登记时报给主控端）
pub const PROGRAM_VERSION: &str = env!("CARGO_PKG_VERSION");
/// 登记连接建立后等主控端开流的时间
const STREAM_WAIT: Duration = Duration::from_secs(10);
/// 登记完成后等主控端读完、关连接的时间
const LINGER: Duration = Duration::from_secs(5);

/// 给宿主进程的日志过滤设置（`env_logger` 和 `tracing_subscriber::EnvFilter` 都认这种写法）：
/// `base` 是默认级别（例如 `info`），airhand 的三个库压到 `error`。它们在 info、warn 里会写控制码、
/// 对方报的电脑名、来源地址，错消息时还可能带出登记密钥（见 hp-relay 的 `QUIET_LOG_TARGETS`）
pub fn log_directives(base: &str) -> String {
    let mut s = base.to_owned();
    for t in hp_relay::QUIET_LOG_TARGETS {
        s.push(',');
        s.push_str(t);
        s.push_str("=error");
    }
    s
}

/// 每条登记连接新建一个验证器（Windows 上是系统 SSPI 的 NTLM，测试里是 hp-enroll 的 `test_auth`）
pub type AuthenticatorFactory = Arc<dyn Fn() -> Box<dyn Authenticator> + Send + Sync>;

/// 控制通道的请求是谁发来的
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Caller {
    /// 已经鉴权的主控端公钥
    pub key: hp_control::PublicKey,
    /// 哪一条控制连接（同一把公钥可能有几条）。只在这次运行里不重复
    pub conn: u64,
}

/// 控制通道（hp-control）的请求交给谁
pub type ControlHandler = Arc<
    dyn Fn(
            Caller,
            hp_control::Request,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = hp_control::Response> + Send>>
        + Send
        + Sync,
>;

/// 启动参数
pub struct HostConfig {
    /// 监听地址。默认 `[::]:DEFAULT_PORT`（同时收 IPv4 和 IPv6）
    pub listen: SocketAddr,
    pub certificate: CertStore,
    /// 中继的服务器密钥；`None` 时生成一把，从 [`HostCore::server_key`] 取出保存
    pub server_key: Option<ServerKey>,
    /// 固定控制码，默认 [`FIXED_CODE`]
    pub code: u32,
    pub relay_limits: Limits,
    /// 登记的限速（在调 Windows 验证之前），默认值见 hp-enroll
    pub enroll_limits: LimitConfig,
    /// 一次登记最多多久，默认 30 秒
    pub enroll_timeout: Duration,
    pub program_version: String,
    pub authenticator: AuthenticatorFactory,
    pub paired: Arc<dyn PairedStore>,
    pub host_key: Arc<dyn HostKeyStore>,
    /// 控制通道（同一端口上的 ALPN [`hp_control::ALPN`]）。`None`：不开
    pub control: Option<ControlHandler>,
}

impl HostConfig {
    /// 其余用默认值
    pub fn new(
        certificate: CertStore,
        authenticator: AuthenticatorFactory,
        paired: Arc<dyn PairedStore>,
        host_key: Arc<dyn HostKeyStore>,
    ) -> Self {
        Self {
            listen: (Ipv6Addr::UNSPECIFIED, hp_enroll::DEFAULT_PORT).into(),
            certificate,
            server_key: None,
            code: FIXED_CODE,
            relay_limits: Limits::default(),
            enroll_limits: LimitConfig::default(),
            enroll_timeout: Duration::from_secs(30),
            program_version: PROGRAM_VERSION.into(),
            authenticator,
            paired,
            host_key,
            control: None,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("内嵌中继：{0}")]
    Relay(#[from] hp_relay::Error),
    #[error("{0}")]
    Store(#[from] StoreError),
    #[error("配置不正确：{0}")]
    Config(String),
}

/// 登记通道处理一条连接要用的东西（中继起来、知道证书指纹之后才齐）
struct EnrollCtx {
    cfg: ServerConfig,
    binding: [u8; 32],
    authenticator: AuthenticatorFactory,
    limiter: Arc<RateLimiter>,
    gate: Arc<PairedGate>,
    enrolled: broadcast::Sender<PairedEntry>,
}

/// 控制通道处理一条连接要用的东西
struct ControlCtx {
    binding: [u8; 32],
    gate: Arc<PairedGate>,
    handler: ControlHandler,
}

/// 运行中的被控端核心：内嵌中继 + 登记服务
pub struct HostCore {
    relay: EmbeddedRelay,
    gate: Arc<PairedGate>,
    enrolled: broadcast::Sender<PairedEntry>,
}

impl std::fmt::Debug for HostCore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostCore")
            .field("local_addr", &self.relay.local_addr())
            .finish_non_exhaustive()
    }
}

impl HostCore {
    /// 取出（或生成）身份密钥，起内嵌中继，挂上登记服务。要在 tokio 运行时里调用
    pub fn start(config: HostConfig) -> Result<Self, Error> {
        let identity = load_or_create_identity(&*config.host_key)?;
        let gate = Arc::new(PairedGate::new(identity, config.paired.clone()));
        let (enrolled, _) = broadcast::channel(16);

        let cell: Arc<OnceLock<EnrollCtx>> = Arc::default();
        let control_cell: Arc<OnceLock<ControlCtx>> = Arc::default();
        let handler_cell = cell.clone();
        let handler: hp_relay::Handler = Arc::new(move |conn: quinn::Connection| {
            let cell = handler_cell.clone();
            Box::pin(async move {
                match cell.get() {
                    Some(ctx) => handle_enroll(ctx, conn).await,
                    // 中继刚起来、登记还没准备好的那一瞬间
                    None => conn.close(0u32.into(), b"not ready"),
                }
            })
        });
        let mut protocols = vec![Protocol {
            alpn: hp_enroll::ALPN.to_vec(),
            handler,
        }];
        if config.control.is_some() {
            let cc = control_cell.clone();
            let handler: hp_relay::Handler = Arc::new(move |conn: quinn::Connection| {
                let cc = cc.clone();
                Box::pin(async move {
                    match cc.get() {
                        Some(ctx) => handle_control(ctx, conn).await,
                        None => conn.close(0u32.into(), b"not ready"),
                    }
                })
            });
            protocols.push(Protocol {
                alpn: hp_control::ALPN.to_vec(),
                handler,
            });
        }
        let relay = EmbeddedRelay::start(hp_relay::Config {
            listen: config.listen,
            certificate: config.certificate,
            code: config.code,
            server_key: config.server_key,
            limits: config.relay_limits,
            protocols,
        })?;
        let binding = unhex32(relay.fingerprint())
            .ok_or_else(|| Error::Config("中继证书指纹不是 64 位十六进制".into()))?;
        let host = HostRecord {
            host_key: gate.public_key(),
            relay_fp: binding,
            code: config.code.to_string(),
            program_version: config.program_version,
            airhand_version: hp_enroll::AIRHAND_VERSION.into(),
        };
        let mut cfg = ServerConfig::new(host);
        cfg.timeout = config.enroll_timeout;
        if let Some(handler) = config.control {
            let _ = control_cell.set(ControlCtx {
                binding,
                gate: gate.clone(),
                handler,
            });
        }
        let _ = cell.set(EnrollCtx {
            cfg,
            binding,
            authenticator: config.authenticator,
            limiter: Arc::new(RateLimiter::new(config.enroll_limits)),
            gate: gate.clone(),
            enrolled: enrolled.clone(),
        });
        Ok(Self {
            relay,
            gate,
            enrolled,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.relay.local_addr()
    }

    /// 中继证书的 SHA-256 指纹（64 位小写十六进制），也是登记的通道绑定
    pub fn fingerprint(&self) -> &str {
        self.relay.fingerprint()
    }

    pub fn server_key(&self) -> &ServerKey {
        self.relay.server_key()
    }

    /// 同机会话进程向中继登记用的凭据（交给 `airhand_link::host::run` 的 `reclaim`）
    pub fn credential(&self) -> HostCredential {
        self.relay.credential()
    }

    /// 会话进程的准入（同一进程里直接用；分进程时把同样的身份和列表转过去）
    pub fn gate(&self) -> Arc<PairedGate> {
        self.gate.clone()
    }

    pub fn paired(&self) -> Vec<PairedEntry> {
        self.gate.store().list()
    }

    /// 撤销一台主控端（见 [`PairedGate::revoke`]）
    pub fn revoke(&self, key: &[u8; 32]) -> Result<bool, StoreError> {
        self.gate.revoke(key)
    }

    /// 每登记成功一台就收到一条（托盘提示之类）
    pub fn subscribe_enrolled(&self) -> broadcast::Receiver<PairedEntry> {
        self.enrolled.subscribe()
    }

    pub fn relay_stats(&self) -> hp_relay::RelayStats {
        self.relay.stats()
    }

    /// 停下中继（最多等 3 秒收尾）
    pub async fn shutdown(self) {
        self.relay.shutdown().await;
    }
}

/// 一条控制连接：鉴权（只认已配对的公钥），然后一问一答，直到对方关流。每条请求之前再核对一次它还在不在列表里
/// （撤销之后同一条连接上的请求也不再处理）
async fn handle_control(ctx: &ControlCtx, conn: quinn::Connection) {
    let (send, recv) = match tokio::time::timeout(STREAM_WAIT, conn.accept_bi()).await {
        Ok(Ok(s)) => s,
        _ => {
            conn.close(0u32.into(), b"no stream");
            return;
        }
    };
    let mut stream = tokio::io::join(recv, send);
    let identity = ctx.gate.identity();
    let store = ctx.gate.store().clone();
    let key =
        match hp_control::server_handshake(&mut stream, &ctx.binding, identity.private(), |k| {
            store.contains(k)
        })
        .await
        {
            Ok(k) => k,
            Err(e) => {
                log::warn!("控制通道：鉴权失败（{}）：{e}", conn.remote_address().ip());
                // 让对方读到「拒绝」再关（直接关的话还没送出去的那一帧会被丢掉）
                let (_, mut send) = stream.into_inner();
                let _ = send.finish();
                let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
                conn.close(0u32.into(), b"denied");
                return;
            }
        };
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let caller = Caller {
        key,
        conn: NEXT.fetch_add(1, Ordering::Relaxed),
    };
    log::info!("控制通道：已授权的主控端连上了");
    loop {
        let req: hp_control::Request = match hp_control::read_frame(&mut stream).await {
            Ok(r) => r,
            Err(_) => break,
        };
        if !store.contains(&key) {
            break;
        }
        let resp = if matches!(req, hp_control::Request::HandOver { .. }) {
            // 要做很久、做成了会把桌面亮在屏幕上：主控端中途走了就丢掉处理函数，它据此不再接管；已经接了的缩短兜底的时间。
            // 先看连接：同时发生的话当作走了，回答反正送不到
            tokio::select! {
                biased;
                _ = conn.closed() => break,
                resp = (ctx.handler)(caller, req) => resp,
            }
        } else {
            (ctx.handler)(caller, req).await
        };
        if hp_control::write_frame(&mut stream, &resp).await.is_err() {
            break;
        }
    }
    let (_, mut send) = stream.into_inner();
    let _ = send.finish();
    let _ = tokio::time::timeout(LINGER, conn.closed()).await;
}

/// 一条登记连接：接受主控端开的那一条双向流，跑 hp-enroll 的服务端
async fn handle_enroll(ctx: &EnrollCtx, conn: quinn::Connection) {
    let peer = conn.remote_address().ip().to_canonical();
    let (send, recv) = match tokio::time::timeout(STREAM_WAIT, conn.accept_bi()).await {
        Ok(Ok(s)) => s,
        _ => {
            conn.close(0u32.into(), b"no stream");
            return;
        }
    };
    let mut stream = tokio::io::join(recv, send);
    let result = hp_enroll::serve(
        &mut stream,
        peer,
        &ctx.binding,
        (ctx.authenticator)(),
        &ctx.cfg,
        &ctx.limiter,
        |c| {
            let entry = PairedEntry::from_enrolled(c);
            ctx.gate.store().add(entry.clone()).map_err(|e| match e {
                StoreError::Full(n) => {
                    log::warn!("登记：已授权的设备已满（{n} 台），没有记下新的");
                    hp_enroll::Rejection::Full
                }
                e => {
                    log::error!("登记：保存配对失败：{e}");
                    hp_enroll::Rejection::Failed
                }
            })?;
            ctx.gate.notify();
            let _ = ctx.enrolled.send(entry);
            Ok(())
        },
    )
    .await;
    let (_, mut send) = stream.into_inner();
    let _ = send.finish();
    // 等主控端读完回复、自己关掉连接；不等的话最后一条消息可能还没送到连接就关了
    let _ = tokio::time::timeout(LINGER, conn.closed()).await;
    if result.is_err() {
        conn.close(0u32.into(), b"enroll failed");
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn log_directives_quiet_airhand() {
        assert_eq!(
            super::log_directives("info"),
            "info,airhand_server=error,airhand_link=error,airhand_proto=error"
        );
    }
}
