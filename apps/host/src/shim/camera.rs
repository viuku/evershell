//! 替身：上游的 `host/camera.rs`（控制端的摄像头插成本机的虚拟 USB 摄像头，经 airhand-dock + usbip-win2）。
//!
//! 我们不带：[`SUPPORTED`] 是 false，会话不提供，主控端就不显示摄像头开关。

use airhand_proto::session::CameraState;
use bytes::Bytes;

pub(crate) const SUPPORTED: bool = false;

/// 造不出来的类型：[`Camera`] 里放一个，它就不会有
pub(crate) enum Never {}

/// 插好的摄像头：[`Camera::webcam`] 永远失败，不会有。`generation` 是上游会话代码要读的字段
pub(crate) struct Camera {
    pub generation: u32,
    never: Never,
}

impl Camera {
    pub fn push(&self, _data: Bytes) {
        match self.never {}
    }

    pub async fn changed(&mut self) -> CameraState {
        match self.never {}
    }

    pub fn webcam(_generation: u32) -> Result<Self, CameraState> {
        Err(CameraState::Unsupported)
    }
}

/// 照上游：没插摄像头时一直等下去
pub async fn changed(device: &mut Option<Camera>) -> CameraState {
    match device {
        Some(camera) => camera.changed().await,
        None => std::future::pending().await,
    }
}
