//! EverShell：从 `main.rs` 原样挪过来的 QUIC 参数和监听（[`transport_config`]、[`server_config`]、[`bind_relay`]），
//! 库入口（`lib.rs`）和服务器程序共用；另加了 [`server_config_with_alpn`]。见 vendor/README.md。

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Duration;

use airhand_proto::ALPN;
use anyhow::{Context, Result};
use quinn::crypto::rustls::QuicServerConfig;
use quinn::{ServerConfig, TransportConfig, VarInt};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};

/// 针对实时画面优化的传输参数（客户端见 `crates/airhand-link/src/net.rs`）。
///
/// QUIC 的空闲超时取两端中较短的一个：客户端设置的更短（10 秒，2 秒保活），掉线检测以客户端为准；
/// 这里的值兜底那些不发保活的连接。
pub fn transport_config() -> TransportConfig {
    let mut t = TransportConfig::default();
    // 双向流只有信令流；会话的通道是单向流，控制和大块通道每端各一条，
    // 画面每帧一条（每个会话每端同时开着的不超过 MAX_FRAME_STREAMS 条）
    t.max_concurrent_bidi_streams(VarInt::from_u32(1));
    t.max_concurrent_uni_streams(VarInt::from_u32(1024));
    t.max_idle_timeout(Some(Duration::from_secs(20).try_into().unwrap()));
    t.keep_alive_interval(Some(Duration::from_secs(4)));
    // 服务器只转发：收到就转出去，窗口只要盖住一段链路的带宽时延积（100 Mbps × 300 ms ≈ 3.75 MB）。
    // 窗口就是服务器肯替一条连接缓存多少：不读数据的一方（或者故意这样做的攻击者）最多让服务器缓存
    // 接收 16 MiB + 发送 16 MiB，而不是几百 MiB。在途的画面由应用层 ACK 控制，不靠这里的窗口：
    // 每个会话最多 码率 × (RTT + 50 ms)、不超过 4 MiB（airhand_link::flow），画面占不满发送窗口，
    // 同一连接上的 Bye 还写得进去
    t.stream_receive_window(VarInt::from_u32(4 * 1024 * 1024));
    t.receive_window(VarInt::from_u32(16 * 1024 * 1024));
    t.send_window(16 * 1024 * 1024);
    // 多会话共享一条连接。限制声音及控制数据报的缓存，满时优先发新包。
    t.datagram_receive_buffer_size(Some(256 * 1024));
    t.datagram_send_buffer_size(256 * 1024);
    // BBR：在有随机丢包的网络（Wi-Fi/跨境）上比 Cubic 更能维持吞吐，且排队延迟更低
    t.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    t
}

pub fn server_config(
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
) -> Result<ServerConfig> {
    server_config_with_alpn(chain, key, vec![ALPN.to_vec()])
}

/// EverShell 加的：同 [`server_config`]，但同一个端口上声明多个 ALPN（内嵌中继按协商出的 ALPN 分流，
/// 见 crates/hp-relay）。`alpn` 里要有 [`ALPN`]，中继才认得出 airhand 的客户端
pub fn server_config_with_alpn(
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
    alpn: Vec<Vec<u8>>,
) -> Result<ServerConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .context("the certificate and private key don't match")?;
    tls.alpn_protocols = alpn;
    tls.max_early_data_size = 0;

    let mut cfg = ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(tls)?));
    cfg.transport_config(Arc::new(transport_config()));
    Ok(cfg)
}

/// 两个地址族共用一个 QUIC 端点和一份控制码登记。显式指定的地址绝不改绑到别处。
pub fn bind_relay(configured: &str, default_port: u16) -> Result<UdpSocket> {
    use airhand_link::udp::bind;
    if !configured.is_empty() {
        let addr: SocketAddr = configured.parse().context("invalid AIRHAND_LISTEN")?;
        return bind(addr, addr.is_ipv6() && addr.ip().is_unspecified())
            .with_context(|| format!("can't listen on {addr}"));
    }
    bind((Ipv6Addr::UNSPECIFIED, default_port).into(), true)
        .or_else(|e| {
            tracing::warn!("dual-stack UDP is unavailable ({e}), trying IPv4");
            bind((Ipv4Addr::UNSPECIFIED, default_port).into(), false)
        })
        .with_context(|| format!("can't listen on UDP port {default_port}"))
}
