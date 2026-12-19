//! 替身：上游的 `host/gamepad.rs`（控制端的手柄插成本机的虚拟 Xbox 360 手柄，经 airhand-dock + usbip-win2）。
//!
//! 我们不带虚拟 USB 设备：永远回答「不支持」，主控端就不显示手柄。手柄的输入事件丢掉。

use airhand_proto::session::{GamepadSupport, InputEvent};
use tokio::sync::watch;

/// 这台电脑能不能接手柄，以及出错时的技术信息
pub type Status = (GamepadSupport, Option<String>);

/// 控制端的身份（端到端握手里的公钥）
pub type Controller = [u8; 32];

static STATUS: std::sync::LazyLock<watch::Sender<Status>> =
    std::sync::LazyLock::new(|| watch::Sender::new((GamepadSupport::Unsupported, None)));

pub fn status_changes() -> watch::Receiver<Status> {
    STATUS.subscribe()
}

pub fn status() -> Status {
    STATUS.borrow().clone()
}

pub fn probe() -> Status {
    status()
}

/// 这个状态是不是缺了什么（驱动、权限）：「不支持」不是，会话不会定时再看
pub fn missing(s: &Status) -> bool {
    matches!(s.0, GamepadSupport::NoDriver | GamepadSupport::NoPermission)
}

pub struct Gamepads(());

impl Gamepads {
    pub fn new(_controller: Controller, _session_id: u64, _out: airhand_link::host::Outbox) -> Self {
        Self(())
    }

    pub fn confirmed(&mut self) {}

    pub fn handle(&mut self, _events: &[InputEvent]) {}
}

pub fn ended(_session_id: u64, _normal: bool) {}

/// 照抄上游：这批输入里有没有手柄的事件（有的话会话先交给 [`Gamepads`]，再把手柄事件去掉交给注入线程）
pub fn involves_gamepads(events: &[InputEvent]) -> bool {
    events.iter().any(|e| {
        matches!(
            e,
            InputEvent::Gamepad { .. } | InputEvent::GamepadRemoved { .. } | InputEvent::ReleaseAll
        )
    })
}
