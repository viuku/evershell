//! 应用会话只用同步的 SendInput，不把事件交给可能在切换焦点后才执行的 USB 队列。
//! 焦点和命中测试是防误操作，不是沙箱：程序和本机用户仍共用一个 Windows 桌面。

use std::collections::HashSet;
use std::sync::Arc;

use airhand_proto::session::{ApplicationState as State, DisplayInfo, InputEvent};
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, SendInput,
};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

use super::{Control, keybd, keymap, mouse};
use crate::host::capture::window::Target;
use crate::host::input::thread::Inject;

pub(crate) struct WindowInput {
    target: Arc<Target>,
    held: HashSet<Control>,
    position: Option<(f32, f32)>,
}

fn send(batch: &[INPUT]) {
    if !batch.is_empty() {
        unsafe { SendInput(batch, size_of::<INPUT>() as i32) };
    }
}

impl WindowInput {
    pub(crate) fn new(target: Arc<Target>) -> Self {
        Self {
            target,
            held: HashSet::new(),
            position: None,
        }
    }

    fn change(&mut self, control: Control, down: bool) {
        if down {
            self.held.insert(control);
        } else if !self.held.remove(&control) {
            return;
        }
        send(&[control.fallback(down)]);
    }

    fn held_key(&self, code: &str) -> bool {
        keymap::lookup(code).is_some_and(|key| self.held.contains(&Control::Key(key)))
    }

    fn shortcut(&self, code: &str) -> bool {
        let alt = self.held_key("AltLeft") || self.held_key("AltRight");
        let ctrl = self.held_key("ControlLeft") || self.held_key("ControlRight");
        matches!(
            code,
            "MetaLeft" | "MetaRight" | "PrintScreen" | "Sleep" | "Power"
        ) || code.starts_with("Audio")
            || code.starts_with("Media")
            || code.starts_with("Launch")
            || (alt && matches!(code, "Tab" | "Escape" | "Space"))
            || (ctrl && code == "Escape")
            || (ctrl && alt && code == "Delete")
    }

    fn move_to_target(&self) -> bool {
        let Some((x, y)) = self.position else {
            return false;
        };
        let Some(pt) = self.target.point(x, y) else {
            return false;
        };
        let mut actual = POINT::default();
        unsafe {
            SetCursorPos(pt.x, pt.y).is_ok()
                && GetCursorPos(&mut actual).is_ok()
                && actual == pt
                && self.target.point(x, y) == Some(pt)
        }
    }

    fn event(&mut self, event: &InputEvent) {
        if matches!(event, InputEvent::ReleaseAll) || !self.target.ready() {
            self.release_all();
            return;
        }
        let state = self.target.state();
        if !matches!(state, State::Active | State::Inactive) {
            self.release_all();
            return;
        }
        if state != State::Active {
            self.release_keys();
        }
        match event {
            InputEvent::MouseMove { stream: 0, x, y } => {
                self.position = Some((*x, *y));
                if state == State::Active {
                    self.move_to_target();
                }
            }
            InputEvent::MouseButton { button, down } if button.is_known() => {
                if *down {
                    if state == State::Inactive {
                        self.target.activate();
                    }
                    // Windows 可能拒绝切到前台。此时只允许点在目标可见的部分来激活它。
                    if !self.move_to_target() {
                        return;
                    }
                }
                self.change(Control::Button(*button), *down);
            }
            InputEvent::Wheel { dx, dy } if state == State::Active && self.move_to_target() => {
                for (value, flag) in [(*dy, MOUSEEVENTF_WHEEL), (*dx, MOUSEEVENTF_HWHEEL)] {
                    if value != 0 {
                        send(&[mouse(flag, 0, 0, value as i32 as u32)]);
                    }
                }
            }
            InputEvent::Key { code, down } if state == State::Active => {
                if (!*down || !self.shortcut(code))
                    && let Some(key) = keymap::lookup(code)
                {
                    self.change(Control::Key(key), *down);
                }
            }
            InputEvent::Text { text } if state == State::Active => {
                let mut batch = Vec::new();
                for unit in text.encode_utf16() {
                    batch.push(keybd(0, unit, KEYEVENTF_UNICODE));
                    batch.push(keybd(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
                send(&batch);
            }
            // 不转发相对鼠标、手柄、系统操作等桌面级输入。
            _ => {}
        }
    }

    fn release_keys(&mut self) {
        for control in self.held.drain() {
            send(&[control.fallback(false)]);
        }
    }
}

impl Inject for WindowInput {
    fn handle(&mut self, events: &[InputEvent], _: &DisplayInfo) {
        crate::host::dpi_aware(|| {
            for event in events {
                self.event(event);
            }
        });
    }

    fn release_all(&mut self) {
        self.release_keys();
        self.position = None;
    }
}
