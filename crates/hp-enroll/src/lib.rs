//! 高性能模式的「登记」：第一次连接时用 Windows 账户（用户名和密码）代替 airhand 的 6 位配对码，
//! 交换双方的 airhand 公钥。规格见 docs/specs/high-performance-v2.md「登记」一段，威胁分析见
//! docs/handbook/security.md「高性能模式的登记」。
//!
//! ```text
//! 主控端（Mac，sspi）                                  被控端（Windows 服务，系统 SSPI）
//!  ClientHello{魔数, 版本, 随机数 Nc, NTLM NEGOTIATE} ──▶  （先看来源在不在退避中）
//!                                                   ◀── ServerChallenge{版本, 随机数 Ns, NTLM CHALLENGE}
//!  ClientAuth{NTLM AUTHENTICATE,                     ──▶  （占限速名额 → 调 Windows 核对密码、查组
//!             封装[c2s,0]{主控端公钥, 设备名}}              → 会话密钥 → 派生钥匙 → 打开记录 → 记为已配对）
//!                                                   ◀── ServerFinish{封装[s2c,0]{被控端公钥, 中继指纹, 控制码, 版本}}
//!  任何一步失败：对方只收到 Error{Denied / RateLimited / VersionMismatch / Protocol / Unavailable}
//! ```
//!
//! 和传输无关：任何可靠的双向字节流（`AsyncRead + AsyncWrite`）都行，由调用方提供。
//! 密码不离开主控端；中间人不知道密码就算不出 NTLM 的会话密钥，打不开、也伪造不了两条封装记录。

/// 登记通道的 ALPN：和 airhand 的中继共用被控端那一个 UDP 端口（QUIC），按 ALPN 分流（见 crates/hp-relay）。
/// 被控端没声明它（例如 airhand 的试用版）时 TLS 握手就失败，主控端据此判断「对方不支持登记」
pub const ALPN: &[u8] = b"evershell-enroll/1";

/// 被控端默认监听的 UDP 端口（中继和登记共用），可配置。
///
/// 选择依据（2026-12-18 查 IANA 的端口登记表）：33891～34248 整段「未分配」，33895 在其中；
/// 避开常见游戏串流服务的 47984～48010、RustDesk 的 21115～21119；不在 Windows 默认的动态端口段（49152～65535）里，
/// 不会和系统临时分配的端口撞上；数字靠近远程桌面的 3389，好记。
/// 注意 Linux 的默认临时端口段是 32768～60999，覆盖了它：将来被控端跑在 Linux 上时要么改端口、要么接受偶尔被占
pub const DEFAULT_PORT: u16 = 33895;

/// 两端共用的 airhand 版本（vendor/airhand 钉的那一版）。airhand 的协议要求两端版本相同、不协商，
/// 登记时被控端把它报给主控端核对。升级 vendor/airhand 时一起改（有测试核对它和 vendor 里的版本号一致）
pub const AIRHAND_VERSION: &str = "0.5.1";

pub mod client;
mod crypto;
pub mod limiter;
pub mod policy;
pub mod server;
pub mod wire;

#[cfg(any(test, feature = "test-util"))]
pub mod test_auth;

#[cfg(windows)]
pub mod windows;

#[cfg(test)]
mod tests;

pub use client::{EnrollError, Enrolled, enroll, enroll_with_timeout};
pub use crypto::{BINDING_LEN, ClientRecord, HostRecord, KEY_LEN, MAX_DEVICE_NAME};
pub use limiter::{LimitConfig, Limited, RateLimiter};
pub use server::{
    Account, AuthFailure, Authenticated, Authenticator, DenyReason, EnrolledClient, Rejection,
    ServeError, ServerConfig, Step, serve,
};

#[cfg(test)]
mod constant_tests {
    /// AIRHAND_VERSION 要和 vendor/airhand 里实际放着的版本一致
    #[test]
    fn airhand_version_matches_vendor() {
        let toml = include_str!("../../../vendor/airhand/airhand-link/Cargo.toml");
        let line = toml
            .lines()
            .find(|l| l.starts_with("version = "))
            .expect("airhand-link 的 Cargo.toml 里没有 version");
        assert_eq!(line, format!("version = \"{}\"", super::AIRHAND_VERSION));
    }
}
