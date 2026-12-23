//! 替身：上游的 `config.rs`（约 3000 行：config.toml 的读写、中转服务器、我的设备、界面语言、更新偏好……）。
//!
//! 被控端代码只读其中几项，这里写死成我们要的值，不读写任何配置文件：
//! - `lock_on_end`（远程控制结束后锁屏）：关，也不要打开。我们的「断开时锁屏」是每台主控端各自的设置，
//!   由 hp-host 的 `EndLock` 决定（上游这一项是整个程序一个开关，为什么不用见那里的说明）；两边都开会锁两次；
//! - `prevent_sleep`（不自动睡眠）：只有 macOS 用，关；
//! - `VERSION`：报给主控端的被控端程序版本（HostHello），用我们自己的版本号（hp-host 的 `PROGRAM_VERSION`）。

/// 被控端程序的版本（`HostHello::version`）。和登记时报的是同一个
pub const VERSION: &str = hp_host::PROGRAM_VERSION;

/// 上游 `config::Settings` 里被控端代码读的那几项
pub struct Settings {
    pub lock_on_end: bool,
    pub prevent_sleep: bool,
}

static SETTINGS: Settings = Settings {
    lock_on_end: false,
    prevent_sleep: false,
};

pub fn settings() -> &'static Settings {
    &SETTINGS
}

/// 已配对的主控端可以请求的设备操作（服务按 `config.json` 交给会话进程，见 vault.rs）。没设过时只有锁屏
static DEVICE_ACTIONS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

pub fn set_device_actions(actions: &[String]) {
    let _ = DEVICE_ACTIONS.set(actions.to_vec());
}

/// 这项设备操作（`lock`、`restart`、`shutdown`）允许不允许
pub fn device_action_allowed(name: &str) -> bool {
    match DEVICE_ACTIONS.get() {
        Some(list) => list.iter().any(|a| a == name),
        None => name == "lock",
    }
}
