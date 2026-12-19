//! 上游 `host/mod.rs` 里除了 `HostService` 以外、被别的模块调用的几个函数。
//! `dpi_aware`、`clip_provider` 照抄（v0.5.1），其余是 Windows 上的取值写死。

use std::sync::Arc;

use airhand_link::files::LocalFs;

/// 在「每显示器 DPI 感知」上下文中执行（线程级）。照抄上游：
/// DXGI 返回的是物理像素坐标，而 DPI 未感知的线程调用 `GetSystemMetrics` 等 API 会得到
/// 缩放后的逻辑坐标，两者混用会导致鼠标位置错位。所有涉及坐标的调用都包在这里面。
pub(crate) fn dpi_aware<T>(f: impl FnOnce() -> T) -> T {
    use windows::Win32::UI::HiDpi::{
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext,
    };
    unsafe {
        let old = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let r = f();
        if !old.is_invalid() {
            SetThreadDpiAwarenessContext(old);
        }
        r
    }
}

/// 缺少的系统权限 `(屏幕录制, 辅助功能)`：只有 macOS 有，Windows 上总是都不缺
pub(crate) fn missing_permissions() -> (bool, bool) {
    (false, false)
}

/// 采集失败是不是因为缺少系统权限：只有 macOS 有
pub(crate) fn missing_permission(_e: &anyhow::Error) -> bool {
    false
}

/// 走 Wi-Fi、AWDL 开着：只有 macOS 有
pub(crate) fn awdl_hint() -> bool {
    false
}

/// 键鼠走虚拟 USB 设备（airhand-dock + usbip-win2）：我们不带，走 SendInput（上游 config 的 `usb_keyboard_mouse`）
pub(crate) fn usb_keyboard_mouse() -> bool {
    false
}

/// 本机复制的文件交给谁读（公告给控制端，它粘贴时来取）。照抄上游
pub(crate) async fn clip_provider(
    paths: Vec<std::path::PathBuf>,
) -> Option<Arc<dyn airhand_link::files::Provider>> {
    if crate::winsvc::is_agent() {
        return crate::winsvc::clip::provider(paths).await;
    }
    let local = tokio::task::spawn_blocking(move || LocalFs::new(&paths))
        .await
        .ok()?;
    (!local.is_empty()).then(|| Arc::new(local) as Arc<dyn airhand_link::files::Provider>)
}
