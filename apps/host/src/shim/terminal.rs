//! 替身：上游的 `host/terminal/`（远程终端：ConPTY，服务里以登录用户的身份开助手进程）。
//!
//! 我们不提供远程终端（EverShell 自己就是 SSH 客户端）。准入（[`super::gate::DesktopGate`]）的 `terminal()`
//! 是 false，airhand-link 在握手时就拒绝终端会话，[`TerminalSession`] 不会被建出来；这里只为让上游的
//! `host/session.rs` 编得过。

use std::net::IpAddr;
use std::sync::Arc;

use airhand_link::host::{Acks, Admitted, Outbox, Platform, Request, Start};
use airhand_proto::session::ByeReason;

use super::gate::DesktopGate;

pub struct TerminalSession(());

impl TerminalSession {
    pub fn new(
        _session_id: u64,
        _out: Outbox,
        _identity: (Arc<DesktopGate>, IpAddr, Admitted),
    ) -> Self {
        Self(())
    }
}

pub(crate) struct NoAcks;

impl Acks for NoAcks {
    fn ack(&self, _stream: u8, _seq: u32, _bytes: u64) {}
}

impl Platform for TerminalSession {
    type Event = ();

    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(NoAcks)
    }

    async fn start(&mut self, _start: Start) -> anyhow::Result<()> {
        anyhow::bail!("本机不提供远程终端")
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
