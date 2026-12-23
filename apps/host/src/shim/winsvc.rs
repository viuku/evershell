//! 替身：上游的 `winsvc/`（airhand 自己的系统服务、`--agent` 会话进程、托盘和服务之间的命名管道）。
//!
//! 被控端代码只问「我是不是系统服务里的被控端」（[`is_agent`]）：是的话剪贴板里的**文件**交给图标程序以登录用户的身份
//! 读写（[`clip`]，实现在 `crate::clippipe`）。系统服务、会话进程是我们自己写的（service.rs、agent.rs），不用上游那一套。
//!
//! `is_agent()` 为真时上游代码里变的只有剪贴板文件这一块（2026-12-20 逐个核对过调用点）：
//! - `clipboard.rs` 的 `get_files`：本机复制了哪些文件，请图标程序读。没有图标程序时会话进程自己看一眼剪贴板，但只看
//!   路径清单（多半是空的，系统身份看不到资源管理器复制的文件），不读文件的内容，也不公告给主控端（下面的 `clip_provider`
//!   没有图标程序时一律不给）；
//! - `clipfiles/mod.rs` 的 `apply`、`withdraw`：对方复制的文件交给图标程序放进剪贴板；
//! - `shim/host_fns.rs` 的 `clip_provider`：本机的文件交给图标程序读，不以系统身份读；
//! - `host/capture/window.rs` 的 `supported`、`open`（单窗口采集改走登录用户身份的助手）：只有远程应用用到，
//!   我们的远程应用是替身（握手时就拒绝），所以碰不到。
//!
//! 桌面采集、键鼠、文字和图片剪贴板都不看它。
//!
//! 这个文件会话进程（evershell-host.exe）和图标程序（evershell-host-tray.exe）都编进去：vendor 的 `clipboard`、
//! `clipfiles` 两个程序都用，它们按 crate 根找 `winsvc`。图标程序里 `is_agent()` 永远是 false。

use std::sync::atomic::{AtomicBool, Ordering};

static AGENT: AtomicBool = AtomicBool::new(false);

/// 是不是系统服务以 SYSTEM 身份启动的会话进程（`--agent`）。`--run`、命令行、图标程序都不是
pub fn is_agent() -> bool {
    AGENT.load(Ordering::Acquire)
}

/// 会话进程启动时调一次（在被控端代码开始干活之前）
#[allow(dead_code)] // 图标程序不调
pub fn mark_agent() {
    AGENT.store(true, Ordering::Release);
}

/// 上游的 `winsvc::clip`：会话进程经图标程序读写剪贴板里的文件。`is_agent()` 为 false 时一个都不会被调用
pub mod clip {
    // `provider` 只有被控端程序的 shim/host_fns.rs 用，图标程序里用不到
    #[allow(unused_imports)]
    pub use crate::clippipe::agent::{copied_files, place, provider, withdraw};
}
