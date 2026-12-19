//! [airhand-dock](https://github.com/sqlpxc/airhand-dock) 的 [`Dock`]：整个进程一个，控制端的手柄（见 [`super::gamepad`]）
//! 和 Windows 上的键鼠、麦克风（见 `super::input`、`super::mic`）都插在它上面：一个本机回环的 USB/IP 服务器，一套线程。
//!
//! 第一次插设备时打开（Windows 上会顺便拔掉之前崩溃的进程留下的设备），之后一直留着；打不开（例如还没装 usbip-win2）
//! 就不留，下次再试。打开会阻塞：只在插拔设备的线程上调用。

use std::sync::Mutex;

use airhand_dock::Dock;
use tracing::info;

static DOCK: Mutex<Option<Dock>> = Mutex::new(None);

/// 这个进程的 [`Dock`]，还没有就打开它
pub(crate) fn get() -> airhand_dock::Result<Dock> {
    let mut dock = DOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(d) = &*dock {
        return Ok(d.clone());
    }
    let d = Dock::new()?;
    info!(backend = %d.backend(), "opened the virtual device dock");
    *dock = Some(d.clone());
    Ok(d)
}
