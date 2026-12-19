//! 第一次连接一台 Windows：用 Windows 账户登记（docs/specs/high-performance-v2.md「整条链路」）。
//!
//! 只要「地址 + 用户名 + 密码」：连被控端那个 UDP 端口的登记 ALPN（[`hp_enroll::ALPN`]），TLS 层先不校验证书
//! （还不认识它），但记下对端证书的 SHA-256 指纹、并照常校验 TLS 1.3 的握手签名（证明对方确实持有这张证书的私钥）；
//! 这个指纹作为通道绑定混进登记协议的握手摘要和钥匙。有人在中间终结 TLS 时两边的绑定不同，登记失败。
//! 成功后得到被控端的公钥、中继证书指纹、控制码：之后连 airhand 中继时按指纹钉住（[`crate::RelayConfig`]），
//! 按公钥认被控端（[`crate::Target::host_key`]），不再碰密码。
//!
//! 取消：丢掉 [`enroll`] 返回的 future 即可（连接随之关闭；被控端那边算一次中途断开）。

use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quinn::crypto::rustls::QuicClientConfig;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};

use crate::Identity;

/// 每个地址等 QUIC 握手多久
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// TLS 的 no_application_protocol 告警（RFC 8446）：对方没声明登记的 ALPN
const ALERT_NO_APPLICATION_PROTOCOL: u8 = 120;

/// 登记要的参数
pub struct EnrollRequest<'a> {
    /// 被控端的主机名或 IP（不带端口）
    pub host: &'a str,
    /// UDP 端口，一般是 [`hp_enroll::DEFAULT_PORT`]
    pub port: u16,
    /// 「用户名」「域\用户名」或邮箱（微软账户）
    pub username: &'a str,
    /// 单独填的域，空的不用
    pub domain: Option<&'a str>,
    /// 不能为空。只借用，调用方负责清零
    pub password: &'a str,
    /// 本机身份：登记成功后被控端记住它的公钥
    pub identity: &'a Identity,
    /// 给被控端看的本机名字（1～64 个字符）
    pub device_name: &'a str,
    /// 整个登记（解析地址、连接、验证）最多多久
    pub timeout: Duration,
}

impl fmt::Debug for EnrollRequest<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnrollRequest")
            .field("port", &self.port)
            .field("device_name", &self.device_name)
            .finish_non_exhaustive()
    }
}

/// 登记成功的结果。调用方把公钥、指纹、控制码和连接设置存在一起（不是机密，但要防篡改：被改了就会连到别人那里）
#[derive(Clone, PartialEq, Eq)]
pub struct Enrollment {
    /// 实际连上的地址；之后连 airhand 中继用同一个地址和端口
    pub address: SocketAddr,
    /// 被控端的 airhand 公钥（64 位十六进制），放进 [`crate::Target::host_key`]
    pub host_key: String,
    /// 中继证书指纹（64 位十六进制），放进 [`crate::RelayConfig::fingerprint`]
    pub relay_fingerprint: String,
    /// 固定控制码，放进 [`crate::Target::code`]
    pub code: String,
    pub program_version: String,
    pub airhand_version: String,
}

impl fmt::Debug for Enrollment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Enrollment")
            .field("host_key", &self.host_key)
            .field("program_version", &self.program_version)
            .field("airhand_version", &self.airhand_version)
            .finish_non_exhaustive()
    }
}

impl Enrollment {
    /// 和本机的版本比较（见 [`check_versions`]）
    pub fn version_check(&self, our_program: &str) -> VersionCheck {
        check_versions(
            Some(&self.airhand_version),
            &self.program_version,
            our_program,
        )
    }
}

/// 登记失败的种类。给界面的中文文案由调用方按种类写
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EnrollFailure {
    /// 本机给的参数不对（空密码、用户名过长……），没有发起连接
    #[error("参数不正确：{0}")]
    InvalidInput(&'static str),
    /// 解析不了地址、连不上（被控端没开、防火墙、网络不通）
    #[error("无法连接：{0}")]
    Unreachable(String),
    /// 连上了，但对方不支持登记（没声明登记的 ALPN：可能是 airhand 原版、旧版被控端或者别的程序）
    #[error("对方不支持用 Windows 账户登记")]
    NotSupported,
    #[error("登记协议版本不一致（对方 {peer}）")]
    VersionMismatch { peer: u16 },
    /// 用户名或密码不正确（被控端不细分这两种，不泄露账户是否存在）
    #[error("验证未通过")]
    Denied,
    /// 密码正确，但账户不在允许远程登录的组（管理员组、「远程桌面用户」组）
    #[error("账户不允许远程登录")]
    NotAllowed,
    /// 被控端已授权的设备已达上限，要先在那台电脑上撤销不用的。
    /// 登记协议还没有单独的错误码（现在报的是 `Unavailable`）；被控端加上以后在下面的映射里接到这里
    #[error("已授权的设备已达上限")]
    Full,
    /// 尝试过于频繁，要等这么久
    #[error("尝试过于频繁，请 {} 秒后重试", retry_after.as_secs())]
    RateLimited { retry_after: Duration },
    /// 对方证明不了身份：可能有中间人
    #[error("无法验证对方身份")]
    PeerNotVerified,
    #[error("对方发来的数据不合规")]
    Protocol,
    /// 对方内部出错（已配对的主控端满了、存不下）
    #[error("对方暂时无法完成登记")]
    Unavailable,
    /// 连上之后中途断了
    #[error("连接中断")]
    Interrupted,
    #[error("登记超时")]
    Timeout,
    /// 本机出错（NTLM、TLS 配置）
    #[error("本机出错")]
    Local,
}

impl From<hp_enroll::EnrollError> for EnrollFailure {
    fn from(e: hp_enroll::EnrollError) -> Self {
        use hp_enroll::EnrollError as E;
        match e {
            E::Denied => Self::Denied,
            // 「密码对了、账户不在允许的组」（hp-enroll 2026-12-19 起单独回）
            E::NotAllowed => Self::NotAllowed,
            // 「已授权的设备已满」（2026-12-19 起单独回）
            E::Full => Self::Full,
            E::RateLimited { retry_after } => Self::RateLimited { retry_after },
            E::VersionMismatch { peer } => Self::VersionMismatch { peer },
            E::PeerNotVerified => Self::PeerNotVerified,
            E::Protocol => Self::Protocol,
            E::Unavailable => Self::Unavailable,
            E::Timeout => Self::Timeout,
            E::Io(_) => Self::Interrupted,
            E::InvalidInput(w) => Self::InvalidInput(w),
            E::Ntlm => Self::Local,
        }
    }
}

/// 版本核对的结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VersionCheck {
    Compatible,
    /// 协议（airhand 版本）一致，被控端程序版本不同：能用，提示更新
    ProgramDiffers {
        host: String,
        ours: String,
    },
    /// airhand 版本不同：协议不协商，连不了，要更新被控端（或本机）
    Incompatible {
        host: String,
        ours: String,
    },
}

/// 版本核对：airhand 版本（协议）精确匹配，程序版本只提示。`host_airhand` 是登记结果里的；
/// 只有 HostHello（它只带程序版本）时给 `None`，只比程序版本
pub fn check_versions(
    host_airhand: Option<&str>,
    host_program: &str,
    our_program: &str,
) -> VersionCheck {
    if let Some(h) = host_airhand
        && h != hp_enroll::AIRHAND_VERSION
    {
        return VersionCheck::Incompatible {
            host: h.to_owned(),
            ours: hp_enroll::AIRHAND_VERSION.to_owned(),
        };
    }
    if host_program != our_program {
        return VersionCheck::ProgramDiffers {
            host: host_program.to_owned(),
            ours: our_program.to_owned(),
        };
    }
    VersionCheck::Compatible
}

/// 用 Windows 账户登记一次（一次只试一次，失败由界面决定是否重试）
pub async fn enroll(req: &EnrollRequest<'_>) -> Result<Enrollment, EnrollFailure> {
    match tokio::time::timeout(req.timeout, run(req)).await {
        Ok(r) => r,
        Err(_) => Err(EnrollFailure::Timeout),
    }
}

/// 探测的结果：这个地址和端口上有没有我们的被控端（[`probe`]）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    /// 有：登记的 ALPN 握手成功（只做到 TLS 握手，不开流、不碰密码，被控端不算一次登记失败）
    Present,
    /// 有程序在这个端口上说 QUIC，但不接受登记的 ALPN（airhand 原版、旧版被控端或别的程序）
    Other,
    /// 没有回应：没装、服务没运行、防火墙没放行，或者整台主机不可达，单凭这一步分不出来
    NoAnswer,
}

/// 看 `host:port` 上有没有我们的被控端，最多 `timeout`。只做 QUIC/TLS 握手、核对 ALPN，然后立即关掉：
/// 不开登记的流，被控端那边只记一次「没有流」的连接，不占登记的限速名额；拿不到对方的程序版本
/// （版本只在登记成功的 `ServerFinish` 里，要先验证账户）。取消：丢掉 future
pub async fn probe(host: &str, port: u16, timeout: Duration) -> Result<Probe, EnrollFailure> {
    if host.is_empty() || host.len() > 253 || host.chars().any(char::is_control) {
        return Err(EnrollFailure::InvalidInput("地址"));
    }
    let deadline = tokio::time::Instant::now() + timeout;
    let addrs: Vec<SocketAddr> =
        match tokio::time::timeout_at(deadline, tokio::net::lookup_host((host, port))).await {
            Ok(Ok(a)) => a.collect(),
            Ok(Err(e)) => {
                return Err(EnrollFailure::Unreachable(format!(
                    "无法解析地址：{}",
                    e.kind()
                )));
            }
            Err(_) => return Err(EnrollFailure::Timeout),
        };
    if addrs.is_empty() {
        return Err(EnrollFailure::Unreachable("无法解析地址".into()));
    }
    for addr in addrs {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            break;
        }
        match connect(addr, Arc::new(Mutex::new(None)), left).await {
            Ok((endpoint, conn)) => {
                conn.close(0u32.into(), b"probe");
                let _ =
                    tokio::time::timeout(Duration::from_millis(500), endpoint.wait_idle()).await;
                return Ok(Probe::Present);
            }
            Err(EnrollFailure::NotSupported) => return Ok(Probe::Other),
            Err(EnrollFailure::Local) => return Err(EnrollFailure::Local),
            Err(_) => continue,
        }
    }
    Ok(Probe::NoAnswer)
}

async fn run(req: &EnrollRequest<'_>) -> Result<Enrollment, EnrollFailure> {
    let client_key =
        airhand_link::secure::unhex32(&req.identity.public_hex()).ok_or(EnrollFailure::Local)?;
    // 参数先在本机检查一遍，免得连上了才发现（hp-enroll 里还会再查）
    if req.password.is_empty() {
        return Err(EnrollFailure::InvalidInput("密码"));
    }
    if req.host.is_empty() || req.host.len() > 253 || req.host.chars().any(char::is_control) {
        return Err(EnrollFailure::InvalidInput("地址"));
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((req.host, req.port))
        .await
        .map_err(|e| EnrollFailure::Unreachable(format!("无法解析地址：{}", e.kind())))?
        .collect();
    if addrs.is_empty() {
        return Err(EnrollFailure::Unreachable("无法解析地址".into()));
    }

    let mut last = EnrollFailure::Unreachable("无法连接".into());
    for addr in addrs {
        let seen = Arc::new(Mutex::new(None));
        let (endpoint, conn) = match connect(addr, seen.clone(), CONNECT_TIMEOUT).await {
            Ok(c) => c,
            Err(e @ EnrollFailure::NotSupported) => return Err(e),
            Err(e) => {
                last = e;
                continue;
            }
        };
        let binding: [u8; 32] = seen.lock().unwrap().take().ok_or(EnrollFailure::Local)?;
        let result = enroll_on(&conn, &binding, req, client_key).await;
        conn.close(0u32.into(), b"done");
        // 等关闭帧发出去（最多 1 秒），被控端就不用干等超时
        let _ = tokio::time::timeout(Duration::from_secs(1), endpoint.wait_idle()).await;
        let host = result?;
        return Ok(Enrollment {
            address: addr,
            host_key: airhand_link::secure::hex(&host.host_key),
            relay_fingerprint: airhand_link::secure::hex(&host.relay_fp),
            code: host.code.clone(),
            program_version: host.program_version.clone(),
            airhand_version: host.airhand_version.clone(),
        });
    }
    Err(last)
}

async fn enroll_on(
    conn: &quinn::Connection,
    binding: &[u8; 32],
    req: &EnrollRequest<'_>,
    client_key: [u8; 32],
) -> Result<hp_enroll::HostRecord, EnrollFailure> {
    let (send, recv) = conn
        .open_bi()
        .await
        .map_err(|_| EnrollFailure::Interrupted)?;
    let mut stream = tokio::io::join(recv, send);
    // 超时由外层管，这里给一个比它长的值
    let r = hp_enroll::enroll_with_timeout(
        &mut stream,
        binding,
        req.username,
        req.domain,
        req.password,
        client_key,
        req.device_name,
        req.timeout + Duration::from_secs(1),
    )
    .await;
    Ok(r?)
}

async fn connect(
    addr: SocketAddr,
    seen: Arc<Mutex<Option<[u8; 32]>>>,
    wait: Duration,
) -> Result<(quinn::Endpoint, quinn::Connection), EnrollFailure> {
    // 和 airhand 两端用的一样（rustls 0.23.48 起标了弃用：不带后量子算法）
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(RecordingVerifier {
        provider: provider.clone(),
        seen,
    });
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|_| EnrollFailure::Local)?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    tls.alpn_protocols = vec![hp_enroll::ALPN.to_vec()];
    let quic = QuicClientConfig::try_from(tls).map_err(|_| EnrollFailure::Local)?;
    let mut cfg = quinn::ClientConfig::new(Arc::new(quic));
    let mut transport = quinn::TransportConfig::default();
    transport.max_idle_timeout(Some(
        quinn::IdleTimeout::try_from(Duration::from_secs(20)).expect("20 秒在范围内"),
    ));
    transport.keep_alive_interval(Some(Duration::from_secs(4)));
    cfg.transport_config(Arc::new(transport));

    let bind: SocketAddr = if addr.is_ipv6() {
        (Ipv6Addr::UNSPECIFIED, 0).into()
    } else {
        (Ipv4Addr::UNSPECIFIED, 0).into()
    };
    let endpoint = quinn::Endpoint::client(bind)
        .map_err(|e| EnrollFailure::Unreachable(format!("无法打开本机端口：{}", e.kind())))?;
    // 证书上的名字不核对（自签名、只认指纹），这里随便给一个合法的
    let connecting = endpoint
        .connect_with(cfg, addr, "airhand")
        .map_err(|e| EnrollFailure::Unreachable(e.to_string()))?;
    let conn = match tokio::time::timeout(wait, connecting).await {
        Ok(Ok(c)) => c,
        Ok(Err(quinn::ConnectionError::ConnectionClosed(close)))
            if close.error_code
                == quinn::TransportErrorCode::crypto(ALERT_NO_APPLICATION_PROTOCOL) =>
        {
            return Err(EnrollFailure::NotSupported);
        }
        Ok(Err(e)) => return Err(EnrollFailure::Unreachable(e.to_string())),
        Err(_) => return Err(EnrollFailure::Unreachable("连接超时".into())),
    };
    Ok((endpoint, conn))
}

/// 第一次连接时用：任何证书都接受，但记下指纹、照常校验 TLS 1.3 的握手签名
/// （对方必须持有这张证书的私钥，否则拿别人的证书冒充就能让两边的通道绑定一样）
#[derive(Debug)]
struct RecordingVerifier {
    provider: Arc<CryptoProvider>,
    seen: Arc<Mutex<Option<[u8; 32]>>>,
}

impl ServerCertVerifier for RecordingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fp: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        *self.seen.lock().unwrap() = Some(fp);
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        // 只开了 TLS 1.3（QUIC 也只有 1.3）
        Err(rustls::Error::General("TLS 1.2 不支持".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_protocol_exact_program_hint() {
        let ours = hp_enroll::AIRHAND_VERSION;
        assert_eq!(
            check_versions(Some(ours), "1.0", "1.0"),
            VersionCheck::Compatible
        );
        assert_eq!(
            check_versions(Some(ours), "0.9", "1.0"),
            VersionCheck::ProgramDiffers {
                host: "0.9".into(),
                ours: "1.0".into()
            }
        );
        assert!(matches!(
            check_versions(Some("9.9.9"), "1.0", "1.0"),
            VersionCheck::Incompatible { .. }
        ));
        // 只有 HostHello 时只比程序版本
        assert_eq!(check_versions(None, "1.0", "1.0"), VersionCheck::Compatible);
    }

    #[tokio::test]
    async fn bad_input_and_unreachable_hosts_fail_cleanly() {
        let id = Identity::generate();
        let mut req = EnrollRequest {
            host: "127.0.0.1",
            port: 9,
            username: "tester",
            domain: None,
            password: "",
            identity: &id,
            device_name: "测试用的 Mac",
            timeout: Duration::from_secs(3),
        };
        assert_eq!(
            enroll(&req).await.unwrap_err(),
            EnrollFailure::InvalidInput("密码")
        );
        req.password = "fake-Password-1";
        // 没人监听的端口：连不上或超时，不会挂住
        let e = enroll(&req).await.unwrap_err();
        assert!(
            matches!(e, EnrollFailure::Unreachable(_) | EnrollFailure::Timeout),
            "{e:?}"
        );
    }
}
