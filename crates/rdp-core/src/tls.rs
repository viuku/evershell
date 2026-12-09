//! 远程桌面的 TLS 客户端配置。
//!
//! 证书靠指纹首次信任（[`crate::known`]），所以证书链不按证书机构那套验；但**握手签名照常验**：
//! 服务器得拿得出证书对应的私钥，光拿到一份公开的证书冒充不了。TLS 本身由宿主跑
//! （桌面端 tokio-rustls），这里只给配置，两边用同一份。

use std::sync::Arc;

use rustls::client::Resumption;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::time_provider::TimeProvider;
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};

/// 连远程桌面用的 TLS 配置：ring 后端、TLS 1.2 和 1.3、不恢复会话、不写会话密钥、不设 ALPN
pub fn client_config() -> Arc<ClientConfig> {
    let provider = Arc::new(ring_provider());
    let mut config = ClientConfig::builder_with_details(provider.clone(), Arc::new(WallClock))
        .with_safe_default_protocol_versions()
        .expect("ring 支持 TLS 1.2 和 1.3")
        .dangerous()
        .with_custom_certificate_verifier(verifier(provider))
        .with_no_client_auth();
    // 会话恢复关掉：恢复时不再出示证书，指纹比对就落空了（meatshell 踩过）。
    // key_log 保持默认（不写），不像 ironrdp-tls 那样按 SSLKEYLOGFILE 把会话密钥写到文件里
    config.resumption = Resumption::disabled();
    Arc::new(config)
}

/// rustls 0.23.48 起把 ring 的 provider 标成弃用，理由是没有抗量子的密钥交换。
/// 仍用它：aws-lc-rs 编不出 WASM；Windows 的远程桌面服务也不支持抗量子密钥交换，用不上
#[allow(deprecated)]
fn ring_provider() -> CryptoProvider {
    rustls::crypto::ring::default_provider()
}

fn verifier(provider: Arc<CryptoProvider>) -> Arc<dyn ServerCertVerifier> {
    Arc::new(FingerprintVerifier { provider })
}

/// 证书链一律放行（之后由 [`crate::known`] 按指纹把关），握手签名照常校验
#[derive(Debug)]
struct FingerprintVerifier {
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for FingerprintVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    // 下面两个是防冒充的关键：服务器得用证书对应的私钥签握手，光拿到证书本身不行
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// TLS 要当前时间；std 的时钟在浏览器里会 panic，web-time 在原生下就是 std
#[derive(Debug)]
struct WallClock;

impl TimeProvider for WallClock {
    fn current_time(&self) -> Option<UnixTime> {
        let since_epoch = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).ok()?;
        Some(UnixTime::since_unix_epoch(since_epoch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::sign::CertifiedKey;
    use rustls::{ClientConnection, ServerConfig, ServerConnection};

    #[test]
    fn config_uses_ring_without_resumption_or_keylog() {
        let config = client_config();
        let provider = format!("{:?}", config.crypto_provider());
        assert!(provider.contains("Ring"), "{provider}");
        assert!(!provider.contains("AwsLc"), "{provider}");
        assert_eq!(format!("{:?}", config.key_log), "NoKeyLog");
        let resumption = format!("{:?}", config.resumption);
        assert!(resumption.contains("NoClientSessionStorage"), "{resumption}");
        assert!(resumption.contains("Disabled"), "{resumption}");
        assert!(config.alpn_protocols.is_empty());
    }

    /// 测试服务器出示的证书和签名用的私钥可以不配对，用来模拟“拿着真证书、没有私钥”的冒充者
    #[derive(Debug)]
    struct FixedCert(Arc<CertifiedKey>);

    impl ResolvesServerCert for FixedCert {
        fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            Some(self.0.clone())
        }
    }

    struct TestCert {
        der: CertificateDer<'static>,
        key: rcgen::KeyPair,
    }

    fn test_cert(alg: &'static rcgen::SignatureAlgorithm) -> TestCert {
        let key = rcgen::KeyPair::generate_for(alg).unwrap();
        let params = rcgen::CertificateParams::new(vec!["win-test.local".to_string()]).unwrap();
        let der = params.self_signed(&key).unwrap().der().clone();
        TestCert { der, key }
    }

    fn server(cert: &CertificateDer<'static>, key: &rcgen::KeyPair) -> ServerConnection {
        let provider = Arc::new(ring_provider());
        let der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
        let signer = provider.key_provider.load_private_key(der).unwrap();
        let certified = Arc::new(CertifiedKey::new(vec![cert.clone()], signer));
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(FixedCert(certified)));
        ServerConnection::new(Arc::new(config)).unwrap()
    }

    /// 在内存里来回倒字节跑完握手；客户端出错就返回客户端的错误
    fn handshake(client: &mut ClientConnection, server: &mut ServerConnection) -> Result<(), rustls::Error> {
        for _ in 0..20 {
            let mut buf = Vec::new();
            while client.wants_write() {
                client.write_tls(&mut buf).unwrap();
            }
            if !buf.is_empty() {
                server.read_tls(&mut buf.as_slice()).unwrap();
                server.process_new_packets().expect("测试服务器这一侧不该出错");
            }
            let mut buf = Vec::new();
            while server.wants_write() {
                server.write_tls(&mut buf).unwrap();
            }
            if !buf.is_empty() {
                client.read_tls(&mut buf.as_slice()).unwrap();
                client.process_new_packets()?;
            }
            if !client.is_handshaking() && !server.is_handshaking() {
                return Ok(());
            }
        }
        panic!("握手没有结束");
    }

    fn client(config: Arc<ClientConfig>) -> ClientConnection {
        ClientConnection::new(config, ServerName::try_from("win-test.local").unwrap()).unwrap()
    }

    /// 只开某个 TLS 版本的客户端配置（其余照 client_config 的做法），两个版本的签名校验走的是不同函数
    fn client_only(version: &'static rustls::SupportedProtocolVersion) -> Arc<ClientConfig> {
        let base = client_config();
        let mut config = ClientConfig::builder_with_provider(base.crypto_provider().clone())
            .with_protocol_versions(&[version])
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(verifier(base.crypto_provider().clone()))
            .with_no_client_auth();
        config.resumption = rustls::client::Resumption::disabled();
        Arc::new(config)
    }

    #[test]
    fn accepts_any_self_signed_cert_with_matching_key() {
        // ring 生成不了 RSA 密钥，这里只测 ECDSA 和 Ed25519；RSA 走的是同一个校验函数
        for alg in [&rcgen::PKCS_ECDSA_P256_SHA256, &rcgen::PKCS_ECDSA_P384_SHA384, &rcgen::PKCS_ED25519] {
            let cert = test_cert(alg);
            let mut s = server(&cert.der, &cert.key);
            let mut c = client(client_config());
            handshake(&mut c, &mut s).unwrap();
            assert_eq!(c.peer_certificates().unwrap()[0], cert.der);
        }
    }

    #[test]
    fn rejects_impostor_without_private_key_tls13_and_tls12() {
        let real = test_cert(&rcgen::PKCS_ECDSA_P256_SHA256);
        let impostor = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
        for version in [&rustls::version::TLS13, &rustls::version::TLS12] {
            let mut s = server(&real.der, &impostor);
            let mut c = client(client_only(version));
            let err = handshake(&mut c, &mut s).unwrap_err();
            assert!(
                matches!(err, rustls::Error::InvalidCertificate(rustls::CertificateError::BadSignature)),
                "{version:?}: {err:?}"
            );
        }
    }

    #[test]
    fn both_versions_work_with_matching_key() {
        let real = test_cert(&rcgen::PKCS_ECDSA_P256_SHA256);
        for version in [&rustls::version::TLS13, &rustls::version::TLS12] {
            let mut s = server(&real.der, &real.key);
            let mut c = client(client_only(version));
            handshake(&mut c, &mut s).unwrap();
            assert_eq!(c.protocol_version(), Some(version.version));
        }
    }
}
