//! 替身：上游的 `host/virtual_display/`（约 6000 行：本机显示器关了电源时补一块虚拟显示器、防窥模式、
//! 无线扩展屏、虚拟显示器的分辨率和缩放；要装 Virtual Display Driver 驱动，防窥要挡本机键鼠的低级钩子）。
//!
//! 第一版不做（规格「安装」：第一版不装虚拟显示器）。这里的回答等于上游在「没有驱动、平台没有防窥」时的样子：
//! 不补屏、没有防窥、没有扩展屏，主控端就不显示这几个开关。会话的「控制端确认了握手」照样登记进
//! `host::ending`（结束远程后的处理靠它），和上游 `Lease::confirm_desktop` 一致。

use std::sync::LazyLock;
use std::time::Duration;

use airhand_proto::handshake::ExtensionResolution;
use airhand_proto::session::{
    DisplayInfo, ExtensionState, PrivacyState, VirtualDisplaySettings, VirtualDisplayStatus,
};
use tokio::sync::watch;

use crate::host::ending;

/// 会话开始时没有显示器：最多等虚拟显示器这么久（上游的值；我们不补屏，`can_fill_in` 是 false，用不到）
pub const APPEAR_WAIT: Duration = Duration::from_secs(15);

/// 防窥模式现在怎么样
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Privacy {
    pub state: PrivacyState,
    pub detail: Option<String>,
}

/// 补屏、扩展屏的虚拟显示器叫什么（和 `DisplayInfo::name` 比）：没有
#[derive(Default)]
pub struct VirtualScreen {
    pub fill_in: Option<String>,
    pub extension: Option<String>,
}

/// 防窥状态、显示设置变了的通知：不会变，发送端一直留着（会话 `select!` 里等它们，不能一订阅就报「关了」）
static PRIVACY: LazyLock<watch::Sender<Privacy>> = LazyLock::new(|| {
    watch::Sender::new(Privacy {
        state: PrivacyState::Off,
        detail: None,
    })
});
static DISPLAYS: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::Sender::new(0));

/// 一个会话对虚拟显示器的需要
pub struct Lease {
    session_id: u64,
}

pub fn join(session_id: u64) -> Lease {
    Lease { session_id }
}

impl Lease {
    /// 握手确认之前要不要先别叫醒显示器（上游：要防窥时不叫）。我们没有防窥，照常叫
    pub(crate) fn defer_wake(&self, _requested: bool) -> bool {
        false
    }

    /// 控制端确认了握手：登记进 `ending`（和上游一致，普通桌面会话算 `desktop`）
    pub(crate) fn confirm_desktop(&self, presence: &ending::Slot, _requested: bool) {
        presence.confirmed(self.session_id, true);
    }

    pub(crate) fn release_control(&self) {}

    pub fn set_privacy(&self, _on: bool) {}

    pub fn set_extension(&self, _on: bool, _size: Option<ExtensionResolution>) {}

    pub fn extension_shared(&self) -> bool {
        false
    }

    pub fn orient_extension(&self, _landscape: bool) -> Option<ExtensionResolution> {
        None
    }

    /// 扩展屏的状态：这台被控端没有扩展屏（`None`，主控端不显示）
    pub fn extension(&self, _ready: bool) -> Option<ExtensionState> {
        None
    }

    /// 防窥模式的状态：这台被控端没有防窥模式（`None`，主控端不显示）
    pub fn privacy(&self) -> Option<Privacy> {
        None
    }

    pub fn privacy_changes(&self) -> watch::Receiver<Privacy> {
        PRIVACY.subscribe()
    }

    pub fn display_changes(&self) -> watch::Receiver<u64> {
        DISPLAYS.subscribe()
    }

    pub fn can_fill_in(&self) -> bool {
        false
    }

    pub(crate) fn report_displays(&self, _displays: Option<&[DisplayInfo]>, _fill_in: Option<&str>) {}

    /// 虚拟显示器的设置：没有虚拟显示器（`None`，主控端不显示）
    pub fn virtual_display(&self, _extension: bool) -> Option<VirtualDisplayStatus> {
        None
    }

    pub fn configure_virtual_display(&self, _extension: bool, _settings: VirtualDisplaySettings) {}
}

pub fn virtual_screen() -> VirtualScreen {
    VirtualScreen::default()
}

pub fn release_privacy() {}

/// 防窥模式在挡本机的键鼠：没有防窥模式
pub(crate) fn blocking_input() -> bool {
    false
}
