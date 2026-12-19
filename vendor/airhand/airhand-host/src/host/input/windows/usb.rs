//! 整个控制台会话共用一套 USB 键鼠。插拔可能阻塞好几秒，另起线程做；插好之前走兼容路径，
//! 不把这几秒的输入积起来重放。最后一个注入器走了，发送端随之关闭，线程拔掉设备、退出。

use std::sync::LazyLock;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use tracing::{info, warn};
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
use windows::Win32::System::Threading::GetCurrentProcessId;

use super::KeyboardMouse;
use crate::host::{dock, virtual_display};

/// USB 硬件总是送到物理控制台，不能把 RDP、已切走的用户或打不开的桌面的输入送过去。
/// 防窥钩子也分不清 USB 键鼠和本机的硬件；这时只用带记号的 SendInput。
pub(super) fn allowed(on_desktop: bool) -> bool {
    on_desktop && !virtual_display::blocking_input() && active_console()
}

pub(super) fn active_console() -> bool {
    static SESSION: LazyLock<Option<u32>> = LazyLock::new(|| {
        let mut session = 0;
        unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) }.ok()?;
        Some(session)
    });
    SESSION.is_some_and(|id| id != u32::MAX && id == unsafe { WTSGetActiveConsoleSessionId() })
}

pub(super) fn start(device: KeyboardMouse) -> Sender<()> {
    let (tx, rx) = mpsc::channel();
    if let Err(e) = std::thread::Builder::new()
        .name("airhand-usb-input".into())
        .spawn(move || run(device, rx))
    {
        warn!("can't start the USB input thread, using SendInput: {e}");
    }
    tx
}

fn run(device: KeyboardMouse, stop: Receiver<()>) {
    let mut warned = false;
    loop {
        match dock::get().and_then(|dock| dock.plug(&device)) {
            Ok(plugged) => {
                info!(?plugged, "plugged the USB keyboard and mouse");
                warned = false;
                while plugged.is_connected() {
                    if !matches!(
                        stop.recv_timeout(Duration::from_secs(1)),
                        Err(RecvTimeoutError::Timeout)
                    ) {
                        device.release_all();
                        device.wait_idle(Duration::from_millis(50));
                        return;
                    }
                }
                warn!("the USB keyboard and mouse disconnected, using SendInput");
            }
            Err(e) if !warned => {
                info!("USB keyboard and mouse unavailable, using SendInput: {e}");
                warned = true;
            }
            Err(_) => {}
        }
        // 没装驱动、或者被拔掉了：会话中装好也能用。
        if !matches!(
            stop.recv_timeout(Duration::from_secs(15)),
            Err(RecvTimeoutError::Timeout)
        ) {
            return;
        }
    }
}
