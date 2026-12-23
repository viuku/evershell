//! 主控端一侧的控制通道（hp-control）：已登记的 Mac 经被控端的同一个端口查询状态、临时改显示分辨率和缩放、
//! 撤销本机的授权。TLS 只认登记时钉住的中继证书指纹，里面再用本机的 airhand 身份密钥证明自己（见 hp-control）。
//!
//! 一条连接可以发多条请求；空闲 20 秒（QUIC 的空闲时限，每 4 秒保活）以内不会断。

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

pub use hp_control::{
    Display, HANDOVER_CALL_WAIT, HANDOVER_DRIVE, HANDOVER_FILE, HANDOVER_TEXT_LEN, HandoverToken, Mode, Request,
    Response, Scale, codes,
};
use quinn::crypto::rustls::QuicClientConfig;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};

use crate::Identity;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ControlFailure {
    #[error("参数不正确：{0}")]
    InvalidInput(&'static str),
    #[error("无法连接：{0}")]
    Unreachable(String),
    /// 对方没有控制通道（旧版被控端）
    #[error("对方不支持控制通道")]
    NotSupported,
    /// 对方不认识本机（授权已被撤销），或者证明不对
    #[error("对方拒绝：本机的授权可能已被撤销")]
    Denied,
    /// 对方证书或身份和登记时的不一样
    #[error("无法确认对方是登记时的那台计算机")]
    PeerNotVerified,
    #[error("控制协议版本不一致（对方 {0}）")]
    Version(u16),
    #[error("对方发来的数据不合规")]
    Protocol,
    #[error("连接中断")]
    Interrupted,
    #[error("超时")]
    Timeout,
}

impl From<hp_control::Error> for ControlFailure {
    fn from(e: hp_control::Error) -> Self {
        use hp_control::Error as E;
        match e {
            E::Io(_) => Self::Interrupted,
            E::Protocol => Self::Protocol,
            E::Version(v) => Self::Version(v),
            E::Denied => Self::Denied,
            E::PeerNotVerified => Self::PeerNotVerified,
            E::Timeout => Self::Timeout,
        }
    }
}

/// 一条已经鉴权的控制连接
pub struct ControlClient {
    endpoint: quinn::Endpoint,
    conn: quinn::Connection,
    stream: tokio::io::Join<quinn::RecvStream, quinn::SendStream>,
}

impl ControlClient {
    /// 连 `addr`（被控端的地址和端口），按 `fingerprint`（登记时拿到的中继证书指纹，64 位十六进制）钉住证书，
    /// 用 `identity` 证明本机，核对对方持有 `host_key`（登记时拿到的被控端公钥）的私钥
    pub async fn connect(
        addr: SocketAddr,
        fingerprint: &str,
        host_key: &str,
        identity: &Identity,
    ) -> Result<Self, ControlFailure> {
        let pinned = airhand_link::secure::unhex32(fingerprint)
            .ok_or(ControlFailure::InvalidInput("证书指纹"))?;
        let host = airhand_link::secure::unhex32(host_key)
            .ok_or(ControlFailure::InvalidInput("被控端公钥"))?;
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let verifier = Arc::new(PinnedVerifier {
            provider: provider.clone(),
            pinned,
        });
        let mut tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|_| ControlFailure::Protocol)?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        tls.alpn_protocols = vec![hp_control::ALPN.to_vec()];
        let quic = QuicClientConfig::try_from(tls).map_err(|_| ControlFailure::Protocol)?;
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
            .map_err(|e| ControlFailure::Unreachable(e.kind().to_string()))?;
        let connecting = endpoint
            .connect_with(cfg, addr, "airhand")
            .map_err(|e| ControlFailure::Unreachable(e.to_string()))?;
        let conn = match tokio::time::timeout(Duration::from_secs(8), connecting).await {
            Ok(Ok(c)) => c,
            Ok(Err(quinn::ConnectionError::ConnectionClosed(close)))
                if close.error_code == quinn::TransportErrorCode::crypto(120) =>
            {
                return Err(ControlFailure::NotSupported);
            }
            Ok(Err(quinn::ConnectionError::TransportError(e)))
                if e.code == quinn::TransportErrorCode::crypto(42)
                    || e.code == quinn::TransportErrorCode::crypto(46) =>
            {
                return Err(ControlFailure::PeerNotVerified);
            }
            Ok(Err(e)) => return Err(ControlFailure::Unreachable(e.to_string())),
            Err(_) => return Err(ControlFailure::Timeout),
        };
        let (send, recv) = conn
            .open_bi()
            .await
            .map_err(|_| ControlFailure::Interrupted)?;
        let mut stream = tokio::io::join(recv, send);
        hp_control::client_handshake(&mut stream, &pinned, identity.0.private(), &host).await?;
        Ok(Self {
            endpoint,
            conn,
            stream,
        })
    }

    /// 发一条请求，最多等 `timeout`
    pub async fn call(
        &mut self,
        req: &Request,
        timeout: Duration,
    ) -> Result<Response, ControlFailure> {
        Ok(hp_control::call(&mut self.stream, req, timeout).await?)
    }

    /// 关掉连接
    pub async fn close(self) {
        let Self {
            endpoint,
            conn,
            stream,
        } = self;
        let (_, mut send) = stream.into_inner();
        let _ = send.finish();
        conn.close(0u32.into(), b"bye");
        let _ = tokio::time::timeout(Duration::from_secs(1), endpoint.wait_idle()).await;
    }
}

/// 只认登记时钉住的那张证书，并照常校验 TLS 1.3 的握手签名
#[derive(Debug)]
struct PinnedVerifier {
    provider: Arc<CryptoProvider>,
    pinned: [u8; 32],
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fp: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        if fp == self.pinned {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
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
