//! 替身：上游的 `host/application.rs`（远程应用：只采集一个程序窗口，Windows Graphics Capture）。
//!
//! 第一版不做。准入的 `application()` 是 false，握手时就拒绝，[`Application`] 不会被建出来。

use std::net::IpAddr;
use std::sync::Arc;

use airhand_link::host::{Acks, Admitted, Platform, Request, Senders, Start};
use airhand_proto::session::ByeReason;

use super::gate::DesktopGate;
use super::terminal::NoAcks;
use crate::host::ending;

pub struct Application(());

impl Application {
    pub fn new(
        _session_id: u64,
        _senders: Senders,
        _slot: ending::Slot,
        _identity: (Arc<DesktopGate>, IpAddr, Admitted),
    ) -> Self {
        Self(())
    }
}

impl Platform for Application {
    type Event = ();

    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(NoAcks)
    }

    async fn start(&mut self, _start: Start) -> anyhow::Result<()> {
        anyhow::bail!("本机不提供远程应用")
    }

    async fn request(&mut self, _req: Request) -> anyhow::Result<()> {
        Ok(())
    }

    async fn next_event(&mut self) {
        std::future::pending().await
    }

    async fn event(&mut self, _event: ()) -> anyhow::Result<Option<ByeReason>> {
        Ok(None)
    }

    async fn stop(self) {}
}
