//! 浏览器的按键位置（`KeyboardEvent.code`）换成 RDP 要的 PC/AT set-1 扫描码。
//!
//! 发的是按键的物理位置，不管 Mac 上用的是什么输入法和键盘布局，字符由 Windows 那边按它自己的布局出。
//! 对照表借 IronRDP `ironrdp-viewer` 的 `keymap.rs` 和网页端 `scancodes.ts` 的映射关系，
//! 那边单独处理的修饰键（Shift、Ctrl、Alt、Win）这里一并放进表里。
//! 来源：IronRDP（https://github.com/Devolutions/IronRDP），对照时没记提交号，对应我们钉的发布版
//! ironrdp-input 0.9.0 的提交 0bd400f97fe01ef417e94aab846af84474ad88fb；MIT OR Apache-2.0，按 MIT 用；
//! 版权人 Devolutions Inc.（docs/handbook/licensing.md「借来的代码」）。

/// `KeyboardEvent.code` → 扫描码。扩展键（方向键、右 Ctrl、Win 键这类）带 `0xE000`，
/// 和 `ironrdp_input::Scancode::from_u16` 的写法一致。认不出的返回 None，调用方直接丢掉这个按键。
///
/// Pause 不在表里：它要发一组带 `EXTENDED1` 的四个事件，单个扫描码表示不了（Mac 键盘也没有这个键）
pub fn scancode(code: &str) -> Option<u16> {
    let sc = match code {
        "Escape" => 0x01,
        "Digit1" => 0x02,
        "Digit2" => 0x03,
        "Digit3" => 0x04,
        "Digit4" => 0x05,
        "Digit5" => 0x06,
        "Digit6" => 0x07,
        "Digit7" => 0x08,
        "Digit8" => 0x09,
        "Digit9" => 0x0A,
        "Digit0" => 0x0B,
        "Minus" => 0x0C,
        "Equal" => 0x0D,
        "Backspace" => 0x0E,
        "Tab" => 0x0F,
        "KeyQ" => 0x10,
        "KeyW" => 0x11,
        "KeyE" => 0x12,
        "KeyR" => 0x13,
        "KeyT" => 0x14,
        "KeyY" => 0x15,
        "KeyU" => 0x16,
        "KeyI" => 0x17,
        "KeyO" => 0x18,
        "KeyP" => 0x19,
        "BracketLeft" => 0x1A,
        "BracketRight" => 0x1B,
        "Enter" => 0x1C,
        "ControlLeft" => 0x1D,
        "KeyA" => 0x1E,
        "KeyS" => 0x1F,
        "KeyD" => 0x20,
        "KeyF" => 0x21,
        "KeyG" => 0x22,
        "KeyH" => 0x23,
        "KeyJ" => 0x24,
        "KeyK" => 0x25,
        "KeyL" => 0x26,
        "Semicolon" => 0x27,
        "Quote" => 0x28,
        "Backquote" => 0x29,
        "ShiftLeft" => 0x2A,
        "Backslash" => 0x2B,
        "KeyZ" => 0x2C,
        "KeyX" => 0x2D,
        "KeyC" => 0x2E,
        "KeyV" => 0x2F,
        "KeyB" => 0x30,
        "KeyN" => 0x31,
        "KeyM" => 0x32,
        "Comma" => 0x33,
        "Period" => 0x34,
        "Slash" => 0x35,
        "ShiftRight" => 0x36,
        "NumpadMultiply" => 0x37,
        "AltLeft" => 0x38,
        "Space" => 0x39,
        "CapsLock" => 0x3A,
        "F1" => 0x3B,
        "F2" => 0x3C,
        "F3" => 0x3D,
        "F4" => 0x3E,
        "F5" => 0x3F,
        "F6" => 0x40,
        "F7" => 0x41,
        "F8" => 0x42,
        "F9" => 0x43,
        "F10" => 0x44,
        // 数字锁定在 set-1 里不是扩展键（Windows 的 MapVirtualKey 报成 0xE045，那是另一回事）
        "NumLock" => 0x45,
        "ScrollLock" => 0x46,
        "Numpad7" => 0x47,
        "Numpad8" => 0x48,
        "Numpad9" => 0x49,
        "NumpadSubtract" => 0x4A,
        "Numpad4" => 0x4B,
        "Numpad5" => 0x4C,
        "Numpad6" => 0x4D,
        "NumpadAdd" => 0x4E,
        "Numpad1" => 0x4F,
        "Numpad2" => 0x50,
        "Numpad3" => 0x51,
        "Numpad0" => 0x52,
        "NumpadDecimal" => 0x53,
        "IntlBackslash" => 0x56,
        "F11" => 0x57,
        "F12" => 0x58,
        "NumpadEqual" => 0x59,
        "F13" => 0x64,
        "F14" => 0x65,
        "F15" => 0x66,
        "F16" => 0x67,
        "F17" => 0x68,
        "F18" => 0x69,
        "F19" => 0x6A,
        "F20" => 0x6B,
        "F21" => 0x6C,
        "F22" => 0x6D,
        "F23" => 0x6E,
        "KanaMode" => 0x70,
        // Mac 日文键盘上的「英数」「かな」
        "Lang2" => 0x71,
        "Lang1" => 0x72,
        "IntlRo" => 0x73,
        "F24" => 0x76,
        "Lang4" => 0x77,
        "Lang3" => 0x78,
        "Convert" => 0x79,
        "NonConvert" => 0x7B,
        "IntlYen" => 0x7D,
        "NumpadComma" => 0x7E,
        "Undo" => 0xE008,
        "Paste" => 0xE00A,
        "MediaTrackPrevious" => 0xE010,
        "Cut" => 0xE017,
        "Copy" => 0xE018,
        "MediaTrackNext" => 0xE019,
        "NumpadEnter" => 0xE01C,
        "ControlRight" => 0xE01D,
        // 音量键：Firefox 实际报的是 VolumeMute、VolumeDown、VolumeUp，和文档写的不一样
        "AudioVolumeMute" | "VolumeMute" => 0xE020,
        "LaunchApp2" => 0xE021,
        "MediaPlayPause" => 0xE022,
        "MediaStop" => 0xE024,
        "Eject" => 0xE02C,
        "AudioVolumeDown" | "VolumeDown" => 0xE02E,
        "AudioVolumeUp" | "VolumeUp" => 0xE030,
        "BrowserHome" => 0xE032,
        "NumpadDivide" => 0xE035,
        "PrintScreen" => 0xE037,
        "AltRight" => 0xE038,
        "Help" => 0xE03B,
        "Home" => 0xE047,
        "ArrowUp" => 0xE048,
        "PageUp" => 0xE049,
        "ArrowLeft" => 0xE04B,
        "ArrowRight" => 0xE04D,
        "End" => 0xE04F,
        "ArrowDown" => 0xE050,
        "PageDown" => 0xE051,
        "Insert" => 0xE052,
        "Delete" => 0xE053,
        // Win 键；OSLeft、OSRight 是老版本 Firefox 的叫法
        "MetaLeft" | "OSLeft" => 0xE05B,
        "MetaRight" | "OSRight" => 0xE05C,
        "ContextMenu" => 0xE05D,
        "Power" => 0xE05E,
        "Sleep" => 0xE05F,
        "WakeUp" => 0xE063,
        "BrowserSearch" => 0xE065,
        "BrowserFavorites" => 0xE066,
        "BrowserRefresh" => 0xE067,
        "BrowserStop" => 0xE068,
        "BrowserForward" => 0xE069,
        "BrowserBack" => 0xE06A,
        "LaunchApp1" => 0xE06B,
        "LaunchMail" => 0xE06C,
        "MediaSelect" => 0xE06D,
        _ => return None,
    };
    Some(sc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_keys() {
        assert_eq!(scancode("KeyA"), Some(0x1E));
        assert_eq!(scancode("Enter"), Some(0x1C));
        assert_eq!(scancode("ArrowLeft"), Some(0xE04B));
        assert_eq!(scancode("MetaLeft"), Some(0xE05B));
        assert_eq!(scancode("ControlRight"), Some(0xE01D));
        assert_eq!(scancode("ControlLeft"), Some(0x1D));
        assert_eq!(scancode("AltLeft"), Some(0x38));
        assert_eq!(scancode("AltRight"), Some(0xE038));
        assert_eq!(scancode("ShiftLeft"), Some(0x2A));
        assert_eq!(scancode("ShiftRight"), Some(0x36));
        assert_eq!(scancode("MetaRight"), Some(0xE05C));
        assert_eq!(scancode("Delete"), Some(0xE053));
        assert_eq!(scancode("Backspace"), Some(0x0E));
        assert_eq!(scancode("Tab"), Some(0x0F));
        assert_eq!(scancode("Escape"), Some(0x01));
        assert_eq!(scancode("NumpadEnter"), Some(0xE01C));
        assert_eq!(scancode("F12"), Some(0x58));
    }

    #[test]
    fn unknown_codes() {
        assert_eq!(scancode("Fn"), None);
        assert_eq!(scancode("Pause"), None);
        assert_eq!(scancode(""), None);
        assert_eq!(scancode("keya"), None);
    }

    /// 两个按键不能换成同一个扫描码（抄表时最容易出的错）
    #[test]
    fn no_duplicate_scancodes() {
        let mut seen = std::collections::BTreeMap::new();
        for code in ALL_CODES {
            let sc = scancode(code).unwrap_or_else(|| panic!("{code} 没有扫描码"));
            if let Some(prev) = seen.insert(sc, *code) {
                // 老版本 Firefox 的别名，和新名字是同一个键
                let alias = matches!((prev, *code), ("MetaLeft", "OSLeft") | ("MetaRight", "OSRight"))
                    || matches!(
                        (prev, *code),
                        ("AudioVolumeMute", "VolumeMute") | ("AudioVolumeDown", "VolumeDown") | ("AudioVolumeUp", "VolumeUp")
                    );
                assert!(alias, "{prev} 和 {code} 都是 {sc:#06x}");
            }
        }
    }

    /// 表里所有的名字（测试用，和 scancode 的 match 对照）
    const ALL_CODES: &[&str] = &[
        "Escape", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9", "Digit0",
        "Minus", "Equal", "Backspace", "Tab", "KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY", "KeyU", "KeyI", "KeyO",
        "KeyP", "BracketLeft", "BracketRight", "Enter", "ControlLeft", "KeyA", "KeyS", "KeyD", "KeyF", "KeyG", "KeyH",
        "KeyJ", "KeyK", "KeyL", "Semicolon", "Quote", "Backquote", "ShiftLeft", "Backslash", "KeyZ", "KeyX", "KeyC",
        "KeyV", "KeyB", "KeyN", "KeyM", "Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space",
        "CapsLock", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "NumLock", "ScrollLock", "Numpad7",
        "Numpad8", "Numpad9", "NumpadSubtract", "Numpad4", "Numpad5", "Numpad6", "NumpadAdd", "Numpad1", "Numpad2",
        "Numpad3", "Numpad0", "NumpadDecimal", "IntlBackslash", "F11", "F12", "NumpadEqual", "F13", "F14", "F15", "F16",
        "F17", "F18", "F19", "F20", "F21", "F22", "F23", "KanaMode", "Lang2", "Lang1", "IntlRo", "F24", "Lang4", "Lang3",
        "Convert", "NonConvert", "IntlYen", "NumpadComma", "Undo", "Paste", "MediaTrackPrevious", "Cut", "Copy",
        "MediaTrackNext", "NumpadEnter", "ControlRight", "AudioVolumeMute", "VolumeMute", "LaunchApp2", "MediaPlayPause",
        "MediaStop", "Eject", "AudioVolumeDown", "VolumeDown", "AudioVolumeUp", "VolumeUp", "BrowserHome", "NumpadDivide",
        "PrintScreen", "AltRight", "Help", "Home", "ArrowUp", "PageUp", "ArrowLeft", "ArrowRight", "End", "ArrowDown",
        "PageDown", "Insert", "Delete", "MetaLeft", "OSLeft", "MetaRight", "OSRight", "ContextMenu", "Power", "Sleep",
        "WakeUp", "BrowserSearch", "BrowserFavorites", "BrowserRefresh", "BrowserStop", "BrowserForward", "BrowserBack",
        "LaunchApp1", "LaunchMail", "MediaSelect",
    ];
}
