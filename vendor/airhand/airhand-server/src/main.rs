//! Airhand 中转服务器。
//!
//! 环境变量：
//! * `AIRHAND_LISTEN`        监听地址，默认 `[::]:4433`（UDP 双栈，不可用时回退 IPv4）
//! * `AIRHAND_CERT`          证书路径，默认 `data/cert.pem`，`data` 是服务端程序旁边的文件夹（不存在则自动创建，证书不存在则自动生成）
//! * `AIRHAND_KEY`           私钥路径，默认 `data/key.pem`（同上）
//! * `AIRHAND_DB`            SQLite 数据库（固定控制码的绑定表、作废了的控制码，见 [`codes`]），默认和证书放在同一个目录（默认 `data/airhand.db`）
//! * `AIRHAND_CERT_NAMES`    自动生成证书时的 SAN，逗号分隔，默认 `airhand,localhost`
//! * `AIRHAND_MAX_SESSIONS`  每台被控端最多同时被几个控制端连接，默认 4
//! * `AIRHAND_MAX_CONNS_PER_IP` 同一个来源（IPv4 地址 / IPv6 的 /64）最多同时有几条连接，默认 128
//!   （网页控制台每个标签页一条；公司出口 IP 后面可能有很多台被控端）
//! * `AIRHAND_NEW_CODES_PER_IP` 同一个来源（IPv4 地址 / IPv6 的 /48）10 分钟内最多分配几个新控制码，默认 30
//!   （取回原来的控制码不算）
//! * `AIRHAND_CONNECTS_PER_MINUTE` 同一个来源（IPv4 地址 / IPv6 的 /64）一分钟内最多向同一台被控端发起几个会话，默认 6
//!   （不低于 `AIRHAND_MAX_SESSIONS`；带重连凭证的也算）
//! * `AIRHAND_MAX_FILE_SIZE` 剪贴板传文件时一次粘贴经中转最多传多少，默认 `50MiB`（可以写 `512KiB`、`2GiB`、字节数；
//!   `0`：中转不传文件，只能走直连；`unlimited`：不限）。直连通着时不受它限制（见 `airhand_proto::files`）
//! * `RUST_LOG`              日志级别，默认 `info`

// EverShell：模块挪进了库入口（lib.rs），这里从库里取
use airhand_server::{bind_relay, broker, format_size, server_config, tls};

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use quinn::{Endpoint, EndpointConfig, VarInt};
use tracing::info;

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default.to_string())
}

/// 服务端程序旁边的 `data` 文件夹：证书、私钥和数据库默认都放在这里，不放在系统目录里。
/// 这里只算出路径，文件夹在真正要写文件时才创建（见 `tls::load_or_generate` 和 `codes`），
/// 所以三个路径都用环境变量指到别处时，程序旁边不会多出一个空文件夹。
/// 取不到程序自己的路径时退回当前目录下的 `data`。
fn default_data_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("data")))
        .unwrap_or_else(|| PathBuf::from("data"))
}

/// 和 [`env_or`] 一样（没设置、或者只有空白就用默认值），但是给路径用的
fn env_path(key: &str, default: PathBuf) -> PathBuf {
    std::env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or(default)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let data_dir = default_data_dir();
    let cert_path = env_path("AIRHAND_CERT", data_dir.join("cert.pem"));
    let key_path = env_path("AIRHAND_KEY", data_dir.join("key.pem"));
    let db_path = match std::env::var("AIRHAND_DB") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => cert_path
            .parent()
            .map(|d| d.join("airhand.db"))
            .unwrap_or_else(|| PathBuf::from("airhand.db")),
    };
    let names: Vec<String> = env_or("AIRHAND_CERT_NAMES", "airhand,localhost")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let max_sessions: usize = env_or("AIRHAND_MAX_SESSIONS", "4")
        .parse()
        .unwrap_or(4)
        .max(1);
    let number = |key: &str, default: usize| -> usize {
        env_or(key, &default.to_string())
            .parse()
            .unwrap_or(default)
            .max(1)
    };
    let max_conns_per_ip = number(
        "AIRHAND_MAX_CONNS_PER_IP",
        broker::Config::DEFAULT_MAX_CONNS_PER_IP,
    );
    let new_codes_per_ip = number(
        "AIRHAND_NEW_CODES_PER_IP",
        broker::Config::DEFAULT_NEW_CODES_PER_IP,
    );
    // 不低于每台被控端的会话数：不然同一个出口 IP 后面的人坐不满一台被控端
    let connects_per_minute = number(
        "AIRHAND_CONNECTS_PER_MINUTE",
        broker::Config::DEFAULT_CONNECTS_PER_MINUTE,
    )
    .max(max_sessions);
    let file_limit = match std::env::var("AIRHAND_MAX_FILE_SIZE") {
        Ok(v) if !v.trim().is_empty() => {
            parse_size(&v).with_context(|| format!("invalid AIRHAND_MAX_FILE_SIZE: {v:?}"))?
        }
        _ => Some(broker::Config::DEFAULT_FILE_LIMIT),
    };

    let cert = tls::load_or_generate(&cert_path, &key_path, &names)?;
    info!("Certificate SHA-256 fingerprint: {}", cert.fingerprint);
    info!(
        "(to enable certificate pinning, set AIRHAND_SERVER_FP to this fingerprint when building the clients and when starting the web console; installed desktop clients can also set it in the console's server panel or as server_fp in config.toml, and Android in Settings)"
    );

    // 收发缓冲区调大了的 socket（见 airhand_link::udp；Linux 上还要在宿主机上调大 net.core.rmem_max / wmem_max）
    let socket = bind_relay(&env_or("AIRHAND_LISTEN", ""), 4433)?;
    let listen = socket.local_addr()?;
    let runtime = quinn::default_runtime().context("no async runtime")?;
    let endpoint = Endpoint::new(
        EndpointConfig::default(),
        Some(server_config(cert.chain, cert.key)?),
        socket,
        runtime,
    )
    .with_context(|| format!("can't listen on {listen}"))?;
    info!("Airhand server started on udp://{listen}, up to {max_sessions} sessions per host");
    match file_limit {
        None => info!("clipboard files: no limit on what the relay carries"),
        Some(0) => info!("clipboard files: not relayed (direct connections only)"),
        Some(n) => info!(
            "clipboard files: up to {} per paste through the relay (no limit on direct connections)",
            format_size(n)
        ),
    }

    let broker = broker::Broker::new(broker::Config {
        max_sessions_per_host: max_sessions,
        db: Some(db_path),
        max_conns_per_ip,
        new_codes_per_ip,
        connects_per_minute,
        file_limit,
    })?;
    tokio::spawn(broker.clone().janitor());
    {
        let broker = broker.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(300));
            tick.tick().await;
            loop {
                tick.tick().await;
                let st = broker.stats();
                info!(
                    "status: {} host(s) online, {} session(s) ({} still starting), {} fixed control code(s), \
                     {} retired control code(s), {} of clipboard files relayed since startup",
                    st.hosts,
                    st.sessions,
                    st.starting,
                    st.fixed,
                    st.retired,
                    format_size(broker.relayed_file_bytes())
                );
            }
        });
    }

    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                tokio::spawn(broker.clone().handle_incoming(incoming));
            }
            _ = &mut shutdown => {
                info!("shutting down…");
                break;
            }
        }
    }
    endpoint.close(VarInt::from_u32(0), b"server shutdown");
    let _ = tokio::time::timeout(Duration::from_secs(3), endpoint.wait_idle()).await;
    broker.flush_bindings().await;
    Ok(())
}

/// 解析大小：字节数，或者带单位（`KiB` / `MiB` / `GiB`，`K` / `KB` / `M` / `MB` / `G` / `GB` 也按 1024 算，不分大小写）。
/// `unlimited` / `none` 是不限（`None`）
fn parse_size(s: &str) -> Result<Option<u64>> {
    let s = s.trim().to_ascii_lowercase();
    if s == "unlimited" || s == "none" {
        return Ok(None);
    }
    let split = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let (digits, unit) = s.split_at(split);
    let n: u64 = digits.parse().context("not a number")?;
    let shift = match unit.trim() {
        "" | "b" => 0,
        "k" | "kb" | "kib" => 10,
        "m" | "mb" | "mib" => 20,
        "g" | "gb" | "gib" => 30,
        "t" | "tb" | "tib" => 40,
        other => anyhow::bail!("unknown unit {other:?}"),
    };
    let n = n.checked_mul(1 << shift).context("too large")?;
    Ok(Some(n))
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("signal");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = term.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // EverShell：bind_relay 挪进了库，main.rs 不再引入它
    use std::net::Ipv4Addr;

    #[test]
    fn explicit_relay_bindings_are_respected() {
        let socket = bind_relay("127.0.0.1:0", 4433).unwrap();
        assert_eq!(socket.local_addr().unwrap().ip(), Ipv4Addr::LOCALHOST);
        assert!(bind_relay("not an address", 0).is_err());
        let socket = bind_relay("", 0).unwrap();
        assert!(socket.local_addr().unwrap().ip().is_unspecified());
    }

    #[test]
    fn sizes() {
        assert_eq!(parse_size("50MiB").unwrap(), Some(50 << 20));
        assert_eq!(parse_size(" 512 kb ").unwrap(), Some(512 << 10));
        assert_eq!(parse_size("2G").unwrap(), Some(2 << 30));
        assert_eq!(parse_size("1048576").unwrap(), Some(1 << 20));
        assert_eq!(parse_size("0").unwrap(), Some(0));
        assert_eq!(parse_size("Unlimited").unwrap(), None);
        assert!(parse_size("lots").is_err());
        assert!(parse_size("5 parsecs").is_err());
        assert!(parse_size("99999999999999999999").is_err());
        assert_eq!(format_size(50 << 20), "50.0 MiB");
        assert_eq!(format_size(12), "12 B");
    }
}
