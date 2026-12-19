//! 键盘、鼠标输入：界面发来的事件换成 RDP 的快速路径输入事件。
//!
//! 按着哪些键由 `ironrdp_input::Database` 记着：重复的松开不会发出去，失去焦点时能把按着的全部松开，
//! 免得 Windows 那边以为 Ctrl 一直按着（审查重点 3）。按键是用户输入，和终端数据一样永不进日志。

use ironrdp_input::{Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use ironrdp_pdu::input::fast_path::FastPathInputEvent;
use serde::{Deserialize, Serialize};

use crate::keymap;

/// 「以键盘方式输入剪贴板文字」一次最多输入这么多个字符
pub const TYPE_TEXT_MAX: usize = 1000;

/// 一批最多输入这么多个字符（每个字符两个按键事件），批与批之间由宿主停一下，见 [`type_batches`]
pub const TYPE_BATCH: usize = 10;

/// 把要输入的文字切成几批，宿主隔一会儿发一批。Windows 的键盘缓冲区只放得下 100 个按键事件，一口气发得更多时，
/// 后面的会盖掉前面的（2026-12-18 真机：第 7～32 个字符变成了第 57～82 个）。内核没有时钟，停顿由宿主做。
/// 过长、为空的原样放在一批里，由 [`Input::type_text`] 报错；`\r\n` 不会切开
pub fn type_batches(text: &str) -> Vec<String> {
    if text.chars().count() > TYPE_TEXT_MAX || text.chars().all(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t')) {
        return vec![text.to_owned()];
    }
    // 先去掉会被丢掉的控制字符，免得有一批全是它们，被当成空文字报错
    let kept: Vec<char> = text.replace("\r\n", "\n").chars().filter(|c| !c.is_control() || matches!(c, '\r' | '\n' | '\t')).collect();
    kept.chunks(TYPE_BATCH).map(|c| c.iter().collect()).collect()
}

/// 界面发来的一个输入事件，JSON 形如 `{"t":"key","code":"KeyA","down":true}`、`{"t":"releaseAll"}`。
/// 坐标是远程画面上的像素，界面负责取整、限在画面范围内
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum InputEvent {
    /// 按键按下或松开，`code` 是浏览器的 `KeyboardEvent.code`（按键的物理位置），认不出的丢掉
    Key { code: String, down: bool },
    /// 鼠标移动，不带按键状态（xrdp 会把带按键状态的移动当成松开，拖一下就断，借鉴 meatshell）
    Move { x: u16, y: u16 },
    /// 鼠标键按下或松开：0 左、1 中、2 右（同浏览器 `MouseEvent.button`）；3、4 是侧键（后退、前进）
    Button { button: u8, down: bool, x: u16, y: u16 },
    /// 滚轮。`dx`、`dy` 和浏览器 `WheelEvent` 的 `deltaX`、`deltaY` 同向（正数是向右、向下），
    /// 单位是 RDP 的滚轮刻度（滚轮一格是 120），像素、行的换算由界面做；超出协议范围的截到 -256～255
    Wheel { dx: i16, dy: i16, x: u16, y: u16 },
    /// 把本机大小写、数字、滚动锁定的状态告诉 Windows（得到焦点时发，借鉴 RustDesk）
    Sync { caps: bool, num: bool, scroll: bool },
    /// 松开所有按着的键和鼠标键（失去焦点、切标签、窗口失活时发）
    ReleaseAll,
}

/// 「以键盘方式输入剪贴板文字」不能输入的原因。序列化成 `"tooLong"`、`"empty"` 给界面
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
pub enum TypeTextError {
    #[error("剪贴板文字超过 1000 个字符，未输入")]
    TooLong,
    #[error("剪贴板中没有文字")]
    Empty,
}

const ALT_LEFT: Scancode = Scancode::from_u16(0x38);
const ALT_RIGHT: Scancode = Scancode::from_u16(0xE038);
const ENTER: Scancode = Scancode::from_u16(0x1C);
const TAB: Scancode = Scancode::from_u16(0x0F);

/// 一个远程桌面会话的输入状态
#[derive(Default)]
pub struct Input {
    db: Database,
    /// Alt 按下以后还没按过别的键。这时单独松开 Alt，Windows 会当成按了一下 Alt、激活菜单
    alt_alone: bool,
}

impl Input {
    pub fn new() -> Self {
        Self::default()
    }

    /// 处理一批界面事件，返回要发给服务器的输入事件（可能为空；一个 PDU 最多 255 个事件，由发送方分批）
    pub fn apply(&mut self, events: &[InputEvent]) -> Vec<FastPathInputEvent> {
        let mut out = Vec::new();
        for ev in events {
            match ev {
                InputEvent::Key { code, down } => {
                    let Some(sc) = keymap::scancode(code).map(Scancode::from_u16) else { continue };
                    if *down {
                        if sc == ALT_LEFT || sc == ALT_RIGHT {
                            if !self.db.is_key_pressed(sc) {
                                self.alt_alone = true;
                            }
                        } else {
                            self.alt_alone = false;
                        }
                        out.extend(self.db.apply([Operation::KeyPressed(sc)]));
                    } else {
                        out.extend(self.db.apply([Operation::KeyReleased(sc)]));
                    }
                }
                InputEvent::Move { x, y } => out.extend(self.db.apply([move_to(*x, *y)])),
                InputEvent::Button { button, down, x, y } => {
                    // 先挪到按下的位置，不认识的键只挪不按
                    out.extend(self.db.apply([move_to(*x, *y)]));
                    if let Some(b) = MouseButton::from_web_button(*button) {
                        let op = if *down { Operation::MouseButtonPressed(b) } else { Operation::MouseButtonReleased(b) };
                        out.extend(self.db.apply([op]));
                    }
                }
                InputEvent::Wheel { dx, dy, x, y } => {
                    out.extend(self.db.apply([move_to(*x, *y)]));
                    // RDP 里正数是向上、向左滚，和浏览器相反（照 IronRDP 网页端，两个方向都取反；横向真机核对过再改）
                    for (is_vertical, delta) in [(true, *dy), (false, *dx)] {
                        if delta != 0 {
                            let rotation_units = delta.saturating_neg();
                            out.extend(self.db.apply([Operation::WheelRotations(WheelRotations { is_vertical, rotation_units })]));
                        }
                    }
                }
                InputEvent::Sync { caps, num, scroll } => {
                    out.push(ironrdp_input::synchronize_event(*scroll, *num, *caps, false));
                }
                InputEvent::ReleaseAll => out.extend(self.release_all()),
            }
        }
        out
    }

    /// 把文字当成键盘输入打进 Windows：`\n`（含 `\r\n`、单独的 `\r`）按 Enter、`\t` 按 Tab，
    /// 其他字符用 Unicode 键盘事件按下再松开；别的控制字符丢掉。锁屏界面这类不能粘贴的地方也能用
    pub fn type_text(&mut self, text: &str) -> Result<Vec<FastPathInputEvent>, TypeTextError> {
        if text.chars().count() > TYPE_TEXT_MAX {
            return Err(TypeTextError::TooLong);
        }
        let mut ops = Vec::new();
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\r' | '\n' => {
                    if c == '\r' && chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    ops.extend([Operation::KeyPressed(ENTER), Operation::KeyReleased(ENTER)]);
                }
                '\t' => ops.extend([Operation::KeyPressed(TAB), Operation::KeyReleased(TAB)]),
                c if c.is_control() => {}
                c => ops.extend([Operation::UnicodeKeyPressed(c), Operation::UnicodeKeyReleased(c)]),
            }
        }
        if ops.is_empty() {
            return Err(TypeTextError::Empty);
        }
        // 按着的键（比如 Ctrl）先松开，不然和后面的字组合成 Windows 的快捷键
        let mut out = self.release_all();
        out.extend(self.db.apply(ops));
        Ok(out)
    }

    /// 松开所有按着的键和鼠标键。单独按着的 Alt 松开后补按一次再松开，把松开时激活的菜单关掉（借鉴 RustDesk）
    fn release_all(&mut self) -> Vec<FastPathInputEvent> {
        let held_alt = [ALT_LEFT, ALT_RIGHT].into_iter().find(|&sc| self.db.is_key_pressed(sc));
        let mut out = self.db.release_all().into_vec();
        if let Some(alt) = held_alt
            && self.alt_alone
        {
            out.extend(self.db.apply([Operation::KeyPressed(alt), Operation::KeyReleased(alt)]));
        }
        self.alt_alone = false;
        out
    }
}

fn move_to(x: u16, y: u16) -> Operation {
    Operation::MouseMove(MousePosition { x, y })
}

#[cfg(test)]
mod tests {
    use ironrdp_pdu::input::MousePdu;
    use ironrdp_pdu::input::fast_path::{KeyboardFlags, SynchronizeFlags};
    use ironrdp_pdu::input::mouse::PointerFlags;

    use super::*;

    const ALT: u8 = 0x38;
    const CTRL: u8 = 0x1D;
    const ENTER: u8 = 0x1C;
    const TAB: u8 = 0x0F;

    fn key(code: &str, down: bool) -> InputEvent {
        InputEvent::Key { code: code.into(), down }
    }
    fn press(sc: u8) -> FastPathInputEvent {
        FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), sc)
    }
    fn release(sc: u8) -> FastPathInputEvent {
        FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, sc)
    }
    fn uni(c: char) -> [FastPathInputEvent; 2] {
        let u = u16::try_from(u32::from(c)).unwrap();
        [
            FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::empty(), u),
            FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::RELEASE, u),
        ]
    }
    fn mouse(flags: PointerFlags, units: i16, x: u16, y: u16) -> FastPathInputEvent {
        FastPathInputEvent::MouseEvent(MousePdu { flags, number_of_wheel_rotation_units: units, x_position: x, y_position: y })
    }

    #[test]
    fn keys_press_and_release() {
        let mut input = Input::new();
        assert_eq!(input.apply(&[key("KeyA", true), key("KeyA", false)]), [press(0x1E), release(0x1E)]);
        // 扩展键带 EXTENDED
        assert_eq!(
            input.apply(&[key("ArrowLeft", true)]),
            [FastPathInputEvent::KeyboardEvent(KeyboardFlags::EXTENDED, 0x4B)]
        );
        // 没按着的键松开不发；认不出的键丢掉
        assert_eq!(input.apply(&[key("KeyB", false), key("Fn", true), key("Nonsense", false)]), []);
    }

    #[test]
    fn release_all_releases_ctrl() {
        let mut input = Input::new();
        assert_eq!(input.apply(&[key("ControlLeft", true)]), [press(CTRL)]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [release(CTRL)]);
        // 已经松开了，再来一次不发任何东西
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), []);
        assert_eq!(input.apply(&[key("ControlLeft", false)]), []);
    }

    /// 单独按着 Alt 时直接松开，Windows 会当成按了一下 Alt、激活菜单；松开后再补按一次 Alt 把菜单关掉（借鉴 RustDesk）
    #[test]
    fn release_all_taps_lone_alt() {
        let mut input = Input::new();
        input.apply(&[key("AltLeft", true)]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [release(ALT), press(ALT), release(ALT)]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), []);

        // 右 Alt 也一样，补按的是同一个键
        let ext = KeyboardFlags::EXTENDED;
        input.apply(&[key("AltRight", true)]);
        assert_eq!(
            input.apply(&[InputEvent::ReleaseAll]),
            [
                FastPathInputEvent::KeyboardEvent(ext | KeyboardFlags::RELEASE, ALT),
                FastPathInputEvent::KeyboardEvent(ext, ALT),
                FastPathInputEvent::KeyboardEvent(ext | KeyboardFlags::RELEASE, ALT),
            ]
        );
    }

    /// Alt 按着期间按过别的键（Alt+Tab 这类组合），松开 Alt 不会激活菜单，不能补按，补了反而会激活
    #[test]
    fn release_all_skips_tap_after_combo() {
        let mut input = Input::new();
        input.apply(&[key("AltLeft", true), key("Tab", true), key("Tab", false)]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [release(ALT)]);

        // 按 Alt 之前按着的键不算
        input.apply(&[key("ShiftLeft", true), key("AltLeft", true)]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [release(0x2A), release(ALT), press(ALT), release(ALT)]);
    }

    #[test]
    fn release_all_releases_mouse_buttons() {
        let mut input = Input::new();
        input.apply(&[InputEvent::Button { button: 0, down: true, x: 5, y: 6 }]);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [mouse(PointerFlags::LEFT_BUTTON, 0, 5, 6)]);
    }

    #[test]
    fn mouse_moves_then_clicks() {
        let mut input = Input::new();
        assert_eq!(
            input.apply(&[InputEvent::Button { button: 0, down: true, x: 10, y: 20 }]),
            [mouse(PointerFlags::MOVE, 0, 10, 20), mouse(PointerFlags::DOWN | PointerFlags::LEFT_BUTTON, 0, 10, 20)]
        );
        // 移动只带 MOVE，不带按键状态
        assert_eq!(input.apply(&[InputEvent::Move { x: 11, y: 20 }]), [mouse(PointerFlags::MOVE, 0, 11, 20)]);
        assert_eq!(
            input.apply(&[InputEvent::Button { button: 0, down: false, x: 11, y: 20 }]),
            [mouse(PointerFlags::LEFT_BUTTON, 0, 11, 20)]
        );
        assert_eq!(
            input.apply(&[InputEvent::Button { button: 2, down: true, x: 11, y: 20 }]),
            [mouse(PointerFlags::DOWN | PointerFlags::RIGHT_BUTTON, 0, 11, 20)]
        );
        // 不认识的鼠标键丢掉，但位置照样更新
        assert_eq!(
            input.apply(&[InputEvent::Button { button: 9, down: true, x: 1, y: 2 }]),
            [mouse(PointerFlags::MOVE, 0, 1, 2)]
        );
    }

    #[test]
    fn wheel_direction_and_clamp() {
        let mut input = Input::new();
        // 浏览器向下滚（deltaY 为正）在 RDP 里是负数
        assert_eq!(
            input.apply(&[InputEvent::Wheel { dx: 0, dy: 120, x: 3, y: 4 }]),
            [mouse(PointerFlags::MOVE, 0, 3, 4), mouse(PointerFlags::VERTICAL_WHEEL, -120, 3, 4)]
        );
        assert_eq!(
            input.apply(&[InputEvent::Wheel { dx: -60, dy: 0, x: 3, y: 4 }]),
            [mouse(PointerFlags::HORIZONTAL_WHEEL, 60, 3, 4)]
        );
        assert_eq!(
            input.apply(&[InputEvent::Wheel { dx: 0, dy: i16::MIN, x: 3, y: 4 }]),
            [mouse(PointerFlags::VERTICAL_WHEEL, 255, 3, 4)]
        );
        assert_eq!(input.apply(&[InputEvent::Wheel { dx: 0, dy: 0, x: 3, y: 4 }]), []);
    }

    /// 一批不超过 Windows 键盘缓冲区的一小半；拼回去一个字不少；该报错的原样交出去
    #[test]
    fn type_batches_fit_the_keyboard_buffer() {
        let text = r"powershell -NoProfile -ExecutionPolicy Bypass -File \\tsclient\EverShell\check.ps1";
        let batches = type_batches(text);
        assert_eq!(batches.concat(), text);
        let mut input = Input::new();
        for b in &batches {
            assert!(input.type_text(b).unwrap().len() <= 2 * TYPE_BATCH);
        }
        assert_eq!(type_batches("a\r\nb"), ["a\nb"]);
        assert_eq!(type_batches(&"\u{1b}".repeat(30)), ["\u{1b}".repeat(30)]);
        assert_eq!(type_batches(&format!("{}ab", "\u{1b}".repeat(30))), ["ab"]);
        assert_eq!(type_batches(""), [""]);
        let long = "a".repeat(TYPE_TEXT_MAX + 1);
        assert_eq!(type_batches(&long).concat(), long);
        assert_eq!(type_batches(&long).len(), 1);
        assert_eq!(type_batches(&"a".repeat(TYPE_TEXT_MAX)).len(), TYPE_TEXT_MAX / TYPE_BATCH);
    }

    #[test]
    fn sync_lock_keys() {
        let mut input = Input::new();
        assert_eq!(
            input.apply(&[InputEvent::Sync { caps: true, num: false, scroll: true }]),
            [FastPathInputEvent::SyncEvent(SynchronizeFlags::CAPS_LOCK | SynchronizeFlags::SCROLL_LOCK)]
        );
    }

    #[test]
    fn events_from_ui_json() {
        let json = r#"[
            {"t":"key","code":"KeyA","down":true},
            {"t":"move","x":1,"y":2},
            {"t":"button","button":0,"down":true,"x":1,"y":2},
            {"t":"wheel","dx":0,"dy":-120,"x":1,"y":2},
            {"t":"sync","caps":false,"num":true,"scroll":false},
            {"t":"releaseAll"}
        ]"#;
        let events: Vec<InputEvent> = serde_json::from_str(json).unwrap();
        assert_eq!(
            events,
            [
                key("KeyA", true),
                InputEvent::Move { x: 1, y: 2 },
                InputEvent::Button { button: 0, down: true, x: 1, y: 2 },
                InputEvent::Wheel { dx: 0, dy: -120, x: 1, y: 2 },
                InputEvent::Sync { caps: false, num: true, scroll: false },
                InputEvent::ReleaseAll,
            ]
        );
        assert_eq!(serde_json::to_string(&TypeTextError::TooLong).unwrap(), r#""tooLong""#);
        assert_eq!(serde_json::to_string(&TypeTextError::Empty).unwrap(), r#""empty""#);
    }

    #[test]
    fn type_text_letters_and_enter() {
        let mut input = Input::new();
        let mut want = Vec::new();
        want.extend(uni('a'));
        want.extend([press(ENTER), release(ENTER)]);
        want.extend(uni('b'));
        assert_eq!(input.type_text("a\nb").unwrap(), want);
    }

    #[test]
    fn type_text_crlf_tab_and_controls() {
        let mut input = Input::new();
        let mut want = Vec::new();
        want.extend([press(ENTER), release(ENTER)]);
        want.extend([press(TAB), release(TAB)]);
        want.extend([press(ENTER), release(ENTER)]);
        want.extend(uni('中'));
        // \r\n 算一个换行，单独的 \r 也是换行，其他控制字符丢掉
        assert_eq!(input.type_text("\r\n\t\r\x1b\x07中").unwrap(), want);

        // BMP 以外的字符按 UTF-16 的两个代理项发
        let out = input.type_text("😀").unwrap();
        assert_eq!(
            out,
            [
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::empty(), 0xD83D),
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::empty(), 0xDE00),
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::RELEASE, 0xD83D),
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::RELEASE, 0xDE00),
            ]
        );
    }

    #[test]
    fn type_text_limits() {
        let mut input = Input::new();
        assert_eq!(input.type_text(&"x".repeat(1001)), Err(TypeTextError::TooLong));
        assert_eq!(input.type_text(&"中".repeat(1001)), Err(TypeTextError::TooLong));
        assert_eq!(input.type_text(&"x".repeat(1000)).unwrap().len(), 2000);
        assert_eq!(input.type_text(""), Err(TypeTextError::Empty));
        assert_eq!(input.type_text("\x1b\x07"), Err(TypeTextError::Empty));
    }

    /// 打字前按着的键（比如 Ctrl）先松开，不然和字母组合成 Windows 的快捷键
    #[test]
    fn type_text_releases_held_keys_first() {
        let mut input = Input::new();
        input.apply(&[key("ControlLeft", true)]);
        let mut want = vec![release(CTRL)];
        want.extend(uni('w'));
        assert_eq!(input.type_text("w").unwrap(), want);
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), []);

        // 出错时不动按键状态
        input.apply(&[key("ControlLeft", true)]);
        assert_eq!(input.type_text(""), Err(TypeTextError::Empty));
        assert_eq!(input.apply(&[InputEvent::ReleaseAll]), [release(CTRL)]);
    }
}
