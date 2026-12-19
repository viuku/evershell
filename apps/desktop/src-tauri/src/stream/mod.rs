//! 高性能模式（docs/specs/high-performance-v2.md）的桌面端部分。
//!
//! - `video`：收 Annex B 的 H.264 / HEVC 帧，用 VideoToolbox 硬解成 NV12 的 CVPixelBuffer，交给显示
//! - `view`：插在 WKWebView 下面的 CAMetalLayer 原生视图，摆放、缩放、上屏计数；本机屏幕的刷新率和变化通知
//! - `audio`：Opus 解码（AudioToolbox）、抖动缓冲、低延迟播放
//!
//! - `session`：一路会话的公共部分（和界面对应的类型、画面声音的去向、收尾），显示是接口
//! - `airhand`：airhand 协议的会话（画面、声音、指针、键鼠、剪贴板、连着改画质），接在 `session` 的 `Core`、`Active` 后面
//! - `host`：那台电脑上的高性能组件（我们自己的被控端）：凭据、探测、登记、按凭据连接、控制通道、经远程桌面安装
//! - `manager`：显示的真实现、会话表、Tauri 命令
//!
//! 三个显示模块的 Mac 实现都用系统框架，非 macOS 平台编译成「不支持」的占位（跨平台守则第 3 条）。

pub mod airhand;
pub mod audio;
pub mod host;
pub mod manager;
pub mod session;
pub mod video;
pub mod view;

/// 本机单调时钟，秒。Mac 上和 `CACurrentMediaTime`、Metal 的 `presentedTime` 同一个时基（mach 绝对时间），
/// 解码完成、上屏的时刻都用它记，才能直接相减
#[cfg(target_os = "macos")]
pub(crate) fn host_seconds() -> f64 {
    objc2_quartz_core::CACurrentMediaTime()
}

/// `Instant` 换成 `host_seconds` 的时基：两者在 Mac 上都基于 mach 时钟，按「距现在多久」换算
#[cfg(target_os = "macos")]
pub(crate) fn instant_to_host(at: std::time::Instant) -> f64 {
    let now = std::time::Instant::now();
    let host_now = host_seconds();
    match now.checked_duration_since(at) {
        Some(ago) => host_now - ago.as_secs_f64(),
        None => host_now + at.duration_since(now).as_secs_f64(),
    }
}
