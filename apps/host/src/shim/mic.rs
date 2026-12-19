//! 替身：上游的 `host/mic/`（控制端的麦克风插成本机的虚拟 USB 麦克风，经 airhand-dock + usbip-win2）。
//!
//! 我们不带：[`supported`] 是 false，会话不收控制端的麦克风声音，回答「不支持」，主控端就不显示麦克风开关。

use std::sync::Arc;

use airhand_link::host::MicSink;
use airhand_proto::session::MicState;
use tokio::sync::watch;

/// 告诉控制端的状态：状态和技术信息
pub type Status = (MicState, Option<String>);

/// 读任务交过来的声音包放进这里：不支持，丢掉
#[derive(Default)]
pub struct MicInput(());

impl MicSink for MicInput {
    fn packet(&self, _packet: Vec<u8>) {}
}

pub(crate) fn supported() -> bool {
    false
}

static OWNER: std::sync::LazyLock<watch::Sender<Option<u64>>> =
    std::sync::LazyLock::new(|| watch::Sender::new(None));

pub fn owner_changed() -> watch::Receiver<Option<u64>> {
    OWNER.subscribe()
}

pub async fn probe(_session_id: u64) -> Status {
    (MicState::Unsupported, None)
}

pub fn open(_session_id: u64, _input: &Arc<MicInput>) -> Result<MicLease, MicState> {
    Err(MicState::Unsupported)
}

/// 一个会话在用麦克风：[`open`] 永远失败，不会有
pub enum MicLease {}

impl MicLease {
    pub fn status(&self) -> Status {
        match *self {}
    }

    pub async fn changed(&mut self) -> Status {
        match *self {}
    }
}

pub struct MicSession(());

impl MicSession {
    pub fn new(_session_id: u64) -> Self {
        Self(())
    }
}

pub fn ended(_session_id: u64, _normal: bool) {}
