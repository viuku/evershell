//! airhand-dock 的替身：只提供 airhand 被控端键鼠注入用到的类型，全部是「不可用」。
//!
//! 用到它的地方（vendor/airhand/airhand-host 里，按上游 v0.5.1）：
//! - `host/input/keymap.rs`：[`HidKey`]（按键的 USB HID 用法码，和扫描码一起记在键表里）；
//! - `host/input/windows.rs`、`host/input/windows/usb.rs`：[`KeyboardMouse`]（虚拟 USB 键鼠）；
//! - `host/dock.rs`：[`Dock`]（插设备的地方）。
//!
//! 被控端的配置里「USB 键鼠」是关的（`crate::host::usb_keyboard_mouse` 返回 false），[`KeyboardMouse::new`]
//! 不会被调用；即使被调用，设备也永远不就绪，注入照常走 SendInput。

use std::fmt;
use std::time::Duration;

/// 一个按键的 USB HID 用法码：键盘页或消费类控制页（媒体键）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HidKey {
    Keyboard(u16),
    Consumer(u16),
}

/// 打不开的原因（替身只有一种）
#[derive(Debug, Clone)]
pub struct Error;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("virtual USB devices are not available in this build")
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

/// 插设备的地方。替身永远打不开
#[derive(Debug, Clone)]
pub struct Dock(());

impl Dock {
    pub fn new() -> Result<Self> {
        Err(Error)
    }

    pub fn backend(&self) -> &'static str {
        "none"
    }

    pub fn plug<D>(&self, _device: &D) -> Result<Plugged> {
        Err(Error)
    }
}

/// 插好的设备（替身里不会出现）
#[derive(Debug)]
pub struct Plugged(());

impl Plugged {
    pub fn is_connected(&self) -> bool {
        false
    }
}

/// 虚拟 USB 键鼠。替身永远不就绪：每个方法都返回 false（没有经它送出），调用方改用 SendInput
#[derive(Debug, Clone, Default)]
pub struct KeyboardMouse(());

impl KeyboardMouse {
    pub fn new() -> Self {
        Self(())
    }

    pub fn is_ready(&self) -> bool {
        false
    }

    pub fn key(&self, _key: HidKey, _down: bool) -> bool {
        false
    }

    pub fn button(&self, _button: u8, _down: bool) -> bool {
        false
    }

    pub fn move_absolute<T>(&self, _x: T, _y: T) -> bool {
        false
    }

    pub fn move_relative(&self, _dx: i16, _dy: i16) -> bool {
        false
    }

    pub fn scroll<T>(&self, _dx: T, _dy: T) -> bool {
        false
    }

    pub fn release_all(&self) {}

    pub fn wait_idle(&self, _timeout: Duration) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_is_unavailable() {
        assert!(Dock::new().is_err());
        let k = KeyboardMouse::new();
        assert!(!k.is_ready());
        assert!(!k.key(HidKey::Keyboard(4), true));
        assert!(!k.move_absolute(1u16, 1u16));
        assert!(!k.move_relative(1, 1));
        assert!(!k.scroll(1i16, 1i16));
    }
}
