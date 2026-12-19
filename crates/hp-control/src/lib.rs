//! 控制通道：已授权（已配对）的主控端经被控端的同一个端口（QUIC，ALPN [`ALPN`]）查询状态、临时改显示设置、
//! 撤销自己的授权。
//!
//! ## 鉴权
//!
//! 主控端和被控端各有一把 airhand 身份密钥（X25519，Noise 握手用的那把），被控端记着已配对的主控端公钥，主控端
//! 登记时钉住了被控端的公钥和中继证书指纹。外层 TLS：主控端只认钉住的那张证书（调用方负责），所以对面一定是
//! 那台被控端；里面再做一次只有双方私钥才算得出的证明：
//!
//! ```text
//! 主控端 → ClientHello { 魔数、版本、主控端公钥 C、随机数 Nc }
//! 被控端 → ServerHello { 随机数 Ns }                 （不管 C 认不认识都回，看不出谁已授权）
//! 双方：ss = X25519(自己的私钥, 对方的公钥)            （静态对静态，只有两把私钥之一才算得出）
//!       k  = HKDF-SHA256(盐 = "evershell-control/1" ‖ 通道绑定, 输入 = ss,
//!                        info = "auth" ‖ C ‖ H ‖ Nc ‖ Ns)       H = 被控端公钥
//! 主控端 → ClientProof { HMAC(k, "client") }
//! 被控端：C 在已配对列表里、ss 不是全 0（小阶点）、证明对 → Welcome { HMAC(k, "server") }，否则 Denied
//! 主控端：核对 Welcome 里的证明
//! ```
//!
//! - **防重放**：Ns 每条连接新取，证明里有它；抄下一次的证明换一条连接用不了。
//! - **防挪用**：证明里有通道绑定（这条连接外层 TLS 证书的 SHA-256 指纹）、双方公钥；拿到别的被控端或别的连接上
//!   都对不上。中间人拿不到被控端证书的私钥（TLS 1.3 的握手签名），也算不出 ss。
//! - 被控端的回证明让主控端在 TLS 钉住之外再确认一次对方持有被控端的身份私钥。
//!
//! 之后每条请求一个 [`Request`]、一个 [`Response`]（长度前缀的 JSON），走在已经鉴权的 TLS 流上。

use std::time::Duration;

use curve25519_dalek::montgomery::MontgomeryPoint;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::Sha256;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

/// 和内嵌中继、登记同一个端口，按 ALPN 分流
pub const ALPN: &[u8] = b"evershell-control/1";
/// 控制协议的版本（两端不同时拒绝）
pub const VERSION: u16 = 1;
const MAGIC: &[u8; 8] = b"EVSHCTL1";
/// 一帧最大多少字节
pub const MAX_FRAME: usize = 256 * 1024;
/// 握手最多多久
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

pub type PublicKey = [u8; 32];

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum Error {
    #[error("连接出错：{0}")]
    Io(String),
    #[error("对方发来的数据不合规")]
    Protocol,
    #[error("控制协议版本不一致（对方 {0}）")]
    Version(u16),
    #[error("对方不认识本机，或者证明不对")]
    Denied,
    #[error("无法确认对方是登记时的那台计算机")]
    PeerNotVerified,
    #[error("超时")]
    Timeout,
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.kind().to_string())
    }
}

/// 主控端的请求
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum Request {
    /// 被控端的版本和状态
    Status,
    /// 显示器、当前和可选的分辨率、缩放
    Displays,
    /// 连接期间把这块显示器临时改成这个分辨率（刷新率不变）。只有它的会话在进行时才接受
    SetMode { display: String, width: u32, height: u32 },
    /// 连接期间把这块显示器的缩放临时改成这个百分比
    SetScale { display: String, percent: u32 },
    /// 还原本机改过的显示设置
    Restore,
    /// 撤销本机的授权：被控端从已配对列表里删掉本机，正在进行的会话结束
    RevokeSelf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Mode {
    pub width: u32,
    pub height: u32,
    pub hz: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Scale {
    pub current: u32,
    pub recommended: u32,
    pub options: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Display {
    /// 稳定的标识（显卡和源的编号），请求里用它，不用序号
    pub id: String,
    pub name: String,
    pub primary: bool,
    pub current: Mode,
    /// 显示器支持的模式（去重，和当前模式同一刷新率的排在前面）
    pub modes: Vec<Mode>,
    /// 读不到缩放（例如停在登录界面）时为空
    pub scale: Option<Scale>,
    /// 当前的分辨率、缩放是不是我们临时改的（断开后会还原）
    pub changed: bool,
}

/// 被控端的回答
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum Response {
    Status {
        program_version: String,
        airhand_version: String,
        /// 本机的会话是不是正在进行
        session_active: bool,
    },
    Displays(Vec<Display>),
    Done,
    /// `code` 是给程序判断的种类（见 [`codes`]），`message` 给日志
    Error { code: String, message: String },
}

/// [`Response::Error`] 的种类
pub mod codes {
    /// 本机没有正在进行的会话（改显示设置只在连接期间接受）
    pub const NO_SESSION: &str = "no-session";
    /// 显示器不支持这个模式、这个缩放
    pub const UNSUPPORTED: &str = "unsupported";
    /// 找不到这块显示器
    pub const NO_DISPLAY: &str = "no-display";
    /// 没有登录用户（停在登录界面），缩放做不了
    pub const NO_USER: &str = "no-user";
    /// 系统接口出错
    pub const FAILED: &str = "failed";
    /// 被控端暂时做不了（会话进程不在等）
    pub const UNAVAILABLE: &str = "unavailable";
}

impl Response {
    pub fn error(code: &str, message: impl Into<String>) -> Self {
        Self::Error {
            code: code.into(),
            message: message.into(),
        }
    }
}

// ───────────────────────── 帧 ─────────────────────────

#[derive(Serialize, Deserialize)]
enum Hello {
    Client {
        magic: [u8; 8],
        version: u16,
        key: PublicKey,
        nonce: [u8; 32],
    },
    Server {
        version: u16,
        nonce: [u8; 32],
    },
    Proof([u8; 32]),
    Welcome([u8; 32]),
    Denied,
}

pub async fn write_frame<T: Serialize>(
    w: &mut (impl AsyncWrite + Unpin),
    msg: &T,
) -> Result<(), Error> {
    let body = serde_json::to_vec(msg).map_err(|_| Error::Protocol)?;
    if body.len() > MAX_FRAME {
        return Err(Error::Protocol);
    }
    w.write_all(&(body.len() as u32).to_be_bytes()).await?;
    w.write_all(&body).await?;
    w.flush().await?;
    Ok(())
}

pub async fn read_frame<T: DeserializeOwned>(r: &mut (impl AsyncRead + Unpin)) -> Result<T, Error> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(Error::Protocol);
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;
    serde_json::from_slice(&body).map_err(|_| Error::Protocol)
}

// ───────────────────────── 鉴权 ─────────────────────────

fn nonce() -> [u8; 32] {
    let mut n = [0u8; 32];
    getrandom::fill(&mut n).expect("系统随机数");
    n
}

/// X25519(私钥, 对方公钥)；结果全 0（对方给的是小阶点）时拒绝
fn dh(private: &[u8; 32], peer: &PublicKey) -> Option<Zeroizing<[u8; 32]>> {
    let ss = Zeroizing::new(MontgomeryPoint(*peer).mul_clamped(*private).to_bytes());
    (*ss != [0u8; 32]).then_some(ss)
}

/// X25519 公钥（给测试和调用方核对用）
pub fn public_key(private: &[u8; 32]) -> PublicKey {
    MontgomeryPoint::mul_base_clamped(*private).to_bytes()
}

struct Proofs {
    client: [u8; 32],
    server: [u8; 32],
}

fn proofs(
    ss: &[u8; 32],
    binding: &[u8; 32],
    client: &PublicKey,
    host: &PublicKey,
    nc: &[u8; 32],
    ns: &[u8; 32],
) -> Proofs {
    let mut salt = Vec::with_capacity(ALPN.len() + 32);
    salt.extend_from_slice(ALPN);
    salt.extend_from_slice(binding);
    let mut info = Vec::with_capacity(4 + 128);
    info.extend_from_slice(b"auth");
    for part in [client, host, nc, ns] {
        info.extend_from_slice(part);
    }
    let mut k = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&salt), ss)
        .expand(&info, &mut *k)
        .expect("32 字节在 HKDF 的范围内");
    let mac = |label: &[u8]| {
        let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(&*k).expect("任意长度的钥匙");
        m.update(label);
        let out: [u8; 32] = m.finalize().into_bytes().into();
        out
    };
    Proofs {
        client: mac(b"client"),
        server: mac(b"server"),
    }
}

/// 常数时间比较
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// 主控端：在一条已经连上（外层 TLS 已钉住被控端证书）的流上鉴权。
/// `binding` 是这条连接里实际看到的对端证书的 SHA-256；`host_key` 是登记时钉住的被控端公钥
pub async fn client_handshake(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    binding: &[u8; 32],
    private: &[u8; 32],
    host_key: &PublicKey,
) -> Result<(), Error> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let me = public_key(private);
        let nc = nonce();
        write_frame(
            stream,
            &Hello::Client {
                magic: *MAGIC,
                version: VERSION,
                key: me,
                nonce: nc,
            },
        )
        .await?;
        let ns = match read_frame::<Hello>(stream).await? {
            Hello::Server { version, nonce } if version == VERSION => nonce,
            Hello::Server { version, .. } => return Err(Error::Version(version)),
            Hello::Denied => return Err(Error::Denied),
            _ => return Err(Error::Protocol),
        };
        let ss = dh(private, host_key).ok_or(Error::PeerNotVerified)?;
        let p = proofs(&ss, binding, &me, host_key, &nc, &ns);
        write_frame(stream, &Hello::Proof(p.client)).await?;
        match read_frame::<Hello>(stream).await? {
            Hello::Welcome(w) if same(&w, &p.server) => Ok(()),
            Hello::Welcome(_) => Err(Error::PeerNotVerified),
            Hello::Denied => Err(Error::Denied),
            _ => Err(Error::Protocol),
        }
    })
    .await
    .map_err(|_| Error::Timeout)?
}

/// 被控端：鉴权。`is_paired` 查主控端公钥在不在已配对列表里。成功返回主控端公钥
pub async fn server_handshake(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    binding: &[u8; 32],
    private: &[u8; 32],
    is_paired: impl Fn(&PublicKey) -> bool,
) -> Result<PublicKey, Error> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (client, nc) = match read_frame::<Hello>(stream).await? {
            Hello::Client {
                magic,
                version,
                key,
                nonce,
            } if magic == *MAGIC => {
                if version != VERSION {
                    // 告诉对方本机的版本
                    write_frame(stream, &Hello::Server { version: VERSION, nonce: [0; 32] }).await?;
                    return Err(Error::Version(version));
                }
                (key, nonce)
            }
            _ => return Err(Error::Protocol),
        };
        let ns = nonce();
        write_frame(stream, &Hello::Server { version: VERSION, nonce: ns }).await?;
        let proof = match read_frame::<Hello>(stream).await? {
            Hello::Proof(p) => p,
            _ => return Err(Error::Protocol),
        };
        let host = public_key(private);
        // 认不认识这把公钥、证明对不对，对方看到的都是同一个 Denied
        let welcome = if is_paired(&client) {
            dh(private, &client).and_then(|ss| {
                let p = proofs(&ss, binding, &client, &host, &nc, &ns);
                same(&proof, &p.client).then_some(p)
            })
        } else {
            None
        };
        let Some(p) = welcome else {
            let _ = write_frame(stream, &Hello::Denied).await;
            return Err(Error::Denied);
        };
        write_frame(stream, &Hello::Welcome(p.server)).await?;
        Ok(client)
    })
    .await
    .map_err(|_| Error::Timeout)?
}

/// 主控端：发一条请求、等回答
pub async fn call(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    req: &Request,
    timeout: Duration,
) -> Result<Response, Error> {
    tokio::time::timeout(timeout, async {
        write_frame(stream, req).await?;
        read_frame(stream).await
    })
    .await
    .map_err(|_| Error::Timeout)?
}

#[cfg(test)]
mod tests;
