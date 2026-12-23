//! 替身：上游的 `host/gate.rs`（`DesktopGate`：身份密钥、6 位配对码、配对过的控制端都存在 config.toml，托盘里显示）。
//!
//! 我们的准入是 hp-host 的 [`PairedGate`]：只放行已配对列表里的公钥（第一次连接用 Windows 账户登记，见 hp-enroll），
//! 不接受配对码；远程终端、远程应用、扩展屏一律不提供。这里包一层，给上游会话代码（`host/session.rs`）
//! 用到的两个方法：`admitted`（上游用来更新托盘里的「谁在控制本机」，我们用来记下「会话 → 公钥」，撤销时结束会话，
//! 见 hp-host 的 `Sessions`；还告诉「断开时锁屏」，见 hp-host 的 `EndLock`）和 `mode_changed`。会话结束时由
//! `common::session_loop` 调 [`DesktopGate::ended`]。

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Instant;

use airhand_link::host::{Admitted, Gate};
use airhand_link::secure::{Identity, PairingAttempt};
use airhand_proto::handshake::PublicKey;
use hp_host::{EndLock, PairedGate, Sessions};
use tracing::{info, warn};

pub struct DesktopGate {
    inner: Arc<PairedGate>,
    sessions: Arc<Sessions>,
    ending: Arc<EndLock>,
}

impl DesktopGate {
    pub fn new(inner: Arc<PairedGate>, sessions: Arc<Sessions>, ending: Arc<EndLock>) -> Arc<Self> {
        Arc::new(Self { inner, sessions, ending })
    }

    /// 会话结束了（不管怎么结束的；没确认过握手的也可以调）
    pub fn ended(&self, session_id: u64) {
        self.sessions.end(session_id);
        self.ending
            .ended(session_id, Instant::now(), |k| self.inner.is_known(k));
    }

    /// 控制端确认了握手（上游：加进托盘的「正在控制本机」）。记下这个会话的公钥；握手之后才被撤销的，
    /// 这里马上结束它。不记对方报的设备名、地址
    pub fn admitted(&self, session_id: u64, _ip: IpAddr, a: &Admitted) {
        let inner = self.inner.clone();
        if self
            .sessions
            .admitted(session_id, a.key, |k| inner.is_known(k))
        {
            warn!(session_id, "主控端在握手期间被撤销了配对，结束会话");
        } else {
            // 只有放行了的才算有主控端连上来（接管后无人连上时锁屏，也看这个）
            self.ending.joined(session_id, a.key);
            info!(session_id, mode = ?a.mode, "已配对的主控端开始会话");
        }
    }

    /// 在「仅观看」和「控制」之间切换了（上游：托盘里跟着变）
    pub fn mode_changed(&self, session_id: u64, view_only: bool) {
        info!(session_id, view_only, "会话的控制方式变了");
    }
}

impl Gate for DesktopGate {
    fn identity(&self) -> Identity {
        self.inner.identity()
    }

    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        None
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        self.inner.is_known(key)
    }
}
