//! W3C `KeyboardEvent.code` → USB HID usage 和兼容路径的 PC/AT Set-1 扫描码。
//! 两条路径都按物理键，布局和输入法由被控端决定。

use airhand_dock::HidKey;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Key {
    pub hid: Option<HidKey>,
    pub win: WinKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WinKey {
    /// (扫描码, 是否 E0 扩展)
    Scan(u16, bool),
    /// 没有稳定扫描码的按键（Pause）
    Vk(u16),
}

pub fn lookup(code: &str) -> Option<Key> {
    use HidKey::{Consumer, Keyboard};
    use WinKey::{Scan, Vk};
    let key = |usage, scan| Key {
        hid: Some(Keyboard(usage)),
        win: Scan(scan, false),
    };
    let ext = |usage, scan| Key {
        hid: Some(Keyboard(usage)),
        win: Scan(scan, true),
    };
    let media = |usage, scan| Key {
        hid: Some(Consumer(usage)),
        win: Scan(scan, true),
    };
    let system = |scan| Key {
        hid: None,
        win: Scan(scan, true),
    };
    Some(match code {
        "KeyA" => key(0x04, 0x1e),
        "KeyB" => key(0x05, 0x30),
        "KeyC" => key(0x06, 0x2e),
        "KeyD" => key(0x07, 0x20),
        "KeyE" => key(0x08, 0x12),
        "KeyF" => key(0x09, 0x21),
        "KeyG" => key(0x0a, 0x22),
        "KeyH" => key(0x0b, 0x23),
        "KeyI" => key(0x0c, 0x17),
        "KeyJ" => key(0x0d, 0x24),
        "KeyK" => key(0x0e, 0x25),
        "KeyL" => key(0x0f, 0x26),
        "KeyM" => key(0x10, 0x32),
        "KeyN" => key(0x11, 0x31),
        "KeyO" => key(0x12, 0x18),
        "KeyP" => key(0x13, 0x19),
        "KeyQ" => key(0x14, 0x10),
        "KeyR" => key(0x15, 0x13),
        "KeyS" => key(0x16, 0x1f),
        "KeyT" => key(0x17, 0x14),
        "KeyU" => key(0x18, 0x16),
        "KeyV" => key(0x19, 0x2f),
        "KeyW" => key(0x1a, 0x11),
        "KeyX" => key(0x1b, 0x2d),
        "KeyY" => key(0x1c, 0x15),
        "KeyZ" => key(0x1d, 0x2c),
        "Digit1" => key(0x1e, 0x02),
        "Digit2" => key(0x1f, 0x03),
        "Digit3" => key(0x20, 0x04),
        "Digit4" => key(0x21, 0x05),
        "Digit5" => key(0x22, 0x06),
        "Digit6" => key(0x23, 0x07),
        "Digit7" => key(0x24, 0x08),
        "Digit8" => key(0x25, 0x09),
        "Digit9" => key(0x26, 0x0a),
        "Digit0" => key(0x27, 0x0b),
        "Enter" => key(0x28, 0x1c),
        "Escape" => key(0x29, 0x01),
        "Backspace" => key(0x2a, 0x0e),
        "Tab" => key(0x2b, 0x0f),
        "Space" => key(0x2c, 0x39),
        "Minus" => key(0x2d, 0x0c),
        "Equal" => key(0x2e, 0x0d),
        "BracketLeft" => key(0x2f, 0x1a),
        "BracketRight" => key(0x30, 0x1b),
        "Backslash" => key(0x31, 0x2b),
        "Semicolon" => key(0x33, 0x27),
        "Quote" => key(0x34, 0x28),
        "Backquote" => key(0x35, 0x29),
        "Comma" => key(0x36, 0x33),
        "Period" => key(0x37, 0x34),
        "Slash" => key(0x38, 0x35),
        "CapsLock" => key(0x39, 0x3a),
        "F1" => key(0x3a, 0x3b),
        "F2" => key(0x3b, 0x3c),
        "F3" => key(0x3c, 0x3d),
        "F4" => key(0x3d, 0x3e),
        "F5" => key(0x3e, 0x3f),
        "F6" => key(0x3f, 0x40),
        "F7" => key(0x40, 0x41),
        "F8" => key(0x41, 0x42),
        "F9" => key(0x42, 0x43),
        "F10" => key(0x43, 0x44),
        "F11" => key(0x44, 0x57),
        "F12" => key(0x45, 0x58),
        "PrintScreen" => ext(0x46, 0x37),
        "ScrollLock" => key(0x47, 0x46),
        "Pause" => Key {
            hid: Some(Keyboard(0x48)),
            win: Vk(0x13),
        },
        "Insert" => ext(0x49, 0x52),
        "Home" => ext(0x4a, 0x47),
        "PageUp" => ext(0x4b, 0x49),
        "Delete" => ext(0x4c, 0x53),
        "End" => ext(0x4d, 0x4f),
        "PageDown" => ext(0x4e, 0x51),
        "ArrowRight" => ext(0x4f, 0x4d),
        "ArrowLeft" => ext(0x50, 0x4b),
        "ArrowDown" => ext(0x51, 0x50),
        "ArrowUp" => ext(0x52, 0x48),
        "NumLock" => ext(0x53, 0x45),
        "NumpadDivide" => ext(0x54, 0x35),
        "NumpadMultiply" => key(0x55, 0x37),
        "NumpadSubtract" => key(0x56, 0x4a),
        "NumpadAdd" => key(0x57, 0x4e),
        "NumpadEnter" => ext(0x58, 0x1c),
        "Numpad1" => key(0x59, 0x4f),
        "Numpad2" => key(0x5a, 0x50),
        "Numpad3" => key(0x5b, 0x51),
        "Numpad4" => key(0x5c, 0x4b),
        "Numpad5" => key(0x5d, 0x4c),
        "Numpad6" => key(0x5e, 0x4d),
        "Numpad7" => key(0x5f, 0x47),
        "Numpad8" => key(0x60, 0x48),
        "Numpad9" => key(0x61, 0x49),
        "Numpad0" => key(0x62, 0x52),
        "NumpadDecimal" => key(0x63, 0x53),
        "IntlBackslash" => key(0x64, 0x56),
        "ContextMenu" => ext(0x65, 0x5d),
        "NumpadEqual" => key(0x67, 0x59),
        "F13" => key(0x68, 0x64),
        "F14" => key(0x69, 0x65),
        "F15" => key(0x6a, 0x66),
        "F16" => key(0x6b, 0x67),
        "F17" => key(0x6c, 0x68),
        "F18" => key(0x6d, 0x69),
        "F19" => key(0x6e, 0x6a),
        "F20" => key(0x6f, 0x6b),
        "F21" => key(0x70, 0x6c),
        "F22" => key(0x71, 0x6d),
        "F23" => key(0x72, 0x6e),
        "F24" => key(0x73, 0x76),
        "NumpadComma" => key(0x85, 0x7e),
        "IntlRo" => key(0x87, 0x73),
        "KanaMode" => key(0x88, 0x70),
        "IntlYen" => key(0x89, 0x7d),
        "Convert" => key(0x8a, 0x79),
        "NonConvert" => key(0x8b, 0x7b),
        "Lang1" => key(0x90, 0xf2),
        "Lang2" => key(0x91, 0xf1),
        "ControlLeft" => key(0xe0, 0x1d),
        "ShiftLeft" => key(0xe1, 0x2a),
        "AltLeft" => key(0xe2, 0x38),
        "MetaLeft" | "OSLeft" => ext(0xe3, 0x5b),
        "ControlRight" => ext(0xe4, 0x1d),
        "ShiftRight" => key(0xe5, 0x36),
        "AltRight" => ext(0xe6, 0x38),
        "MetaRight" | "OSRight" => ext(0xe7, 0x5c),
        "MediaTrackPrevious" => media(0xb6, 0x10),
        "MediaTrackNext" => media(0xb5, 0x19),
        "AudioVolumeMute" => media(0xe2, 0x20),
        "LaunchApp2" => media(0x192, 0x21),
        "MediaPlayPause" => media(0xcd, 0x22),
        "MediaStop" => media(0xb7, 0x24),
        "AudioVolumeDown" => media(0xea, 0x2e),
        "AudioVolumeUp" => media(0xe9, 0x30),
        "BrowserHome" => media(0x223, 0x32),
        "BrowserSearch" => media(0x221, 0x65),
        "BrowserFavorites" => media(0x22a, 0x66),
        "BrowserRefresh" => media(0x227, 0x67),
        "BrowserStop" => media(0x226, 0x68),
        "BrowserForward" => media(0x225, 0x69),
        "BrowserBack" => media(0x224, 0x6a),
        "LaunchApp1" => media(0x194, 0x6b),
        "LaunchMail" => media(0x18a, 0x6c),
        "MediaSelect" => media(0x183, 0x6d),
        // 保留旧语义，不另挂一个电源管理设备。
        "Power" => system(0x5e),
        "Sleep" => system(0x5f),
        "WakeUp" => system(0x63),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_keys_keep_their_location_and_aliases() {
        use HidKey::{Consumer, Keyboard};
        let hid = |code| lookup(code).unwrap().hid;
        assert_eq!(hid("KeyA"), Some(Keyboard(4)));
        assert_eq!(hid("Enter"), Some(Keyboard(0x28)));
        assert_eq!(hid("NumpadEnter"), Some(Keyboard(0x58)));
        assert_eq!(hid("ControlRight"), Some(Keyboard(0xe4)));
        assert_eq!(lookup("OSLeft"), lookup("MetaLeft"));
        assert_eq!(hid("MediaPlayPause"), Some(Consumer(0xcd)));
        assert_eq!(hid("Power"), None);
        assert!(lookup("Unidentified").is_none());
    }
}
