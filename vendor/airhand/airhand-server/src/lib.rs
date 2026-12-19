//! EverShell 加的库入口：把中转服务器当库用（内嵌中继，见 crates/hp-relay 和 vendor/README.md）。
//! 模块原样来自上游的 `main.rs`；`transport_config`、`server_config`、`bind_relay` 挪到了 [`quic`]，
//! `format_size` 挪到了这里（broker 和服务器程序都用）。

pub mod broker;
mod codes;
pub mod quic;
pub mod tls;

pub use quic::{bind_relay, server_config, server_config_with_alpn, transport_config};

/// 日志里的大小（二进制单位，一位小数）
pub fn format_size(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut v = n as f64;
    let mut unit = 0;
    while v >= 1024.0 && unit < UNITS.len() - 1 {
        v /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", UNITS[unit])
    }
}

