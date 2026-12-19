//! 替身：上游的 `host/annotation/`（控制端在本机屏幕上画标注：一个盖在桌面上的透明窗口）。
//!
//! 第一版不做：[`Annotations::update`] 永远不提供（不发 `HostMsg::Annotation`），主控端就不显示标注工具，
//! 收到的标注请求丢掉。

use airhand_proto::session::{Annotation, DisplayInfo, HostMsg, StreamView};

#[derive(Default)]
pub(crate) struct Annotations(());

impl Annotations {
    pub fn update(&mut self, _allowed: bool, _reset: bool) -> Option<HostMsg> {
        None
    }

    pub fn apply(
        &mut self,
        _generation: u32,
        _action: Annotation,
        _displays: &[DisplayInfo],
        _view: &[StreamView],
    ) {
    }
}
