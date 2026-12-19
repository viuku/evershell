//! 被控端的准入（airhand 的 [`Gate`]）和身份密钥。
//!
//! - [`PairedGate`]：只放行已配对列表里的公钥。**不提供配对码模式**：主控端的握手里带配对码时 airhand 回
//!   「现在不接受配对」，这一步和 Windows 密码无关，不占登记的失败次数（那是 hp-enroll 自己的限速器）。
//!   远程终端、单独窗口、扩展屏用 `Gate` 的默认值（不提供）。
//! - 撤销：[`PairedGate::revoke`] 从列表删掉并通知；会话里用 [`PairedGate::wait_revoked`] 等到自己的主控端被撤销
//!   时结束会话（发 Bye）。airhand 自带的「断开所有控制端」「更换控制码」在内嵌中继的固定凭据下不能用
//!   （会换密钥、换控制码，见 crates/hp-relay），踢人只能靠撤销配对。
//! - 身份密钥（airhand 的 host key）经 [`HostKeyStore`] 保存，生产上由 Windows 那边用 DPAPI 实现。

use std::sync::{Arc, Mutex};

use airhand_link::host::Gate;
use airhand_link::secure::{Identity, PairingAttempt};
use airhand_proto::handshake::PublicKey;
use tokio::sync::watch;
use zeroize::Zeroizing;

use crate::paired::{PairedStore, StoreError};

/// 只放行已配对列表里的主控端
pub struct PairedGate {
    identity: Identity,
    store: Arc<dyn PairedStore>,
    /// 列表每变一次加一（撤销时会话据此重新检查自己还在不在列表里）
    changes: watch::Sender<u64>,
}

impl PairedGate {
    pub fn new(identity: Identity, store: Arc<dyn PairedStore>) -> Self {
        Self {
            identity,
            store,
            changes: watch::Sender::new(0),
        }
    }

    pub fn store(&self) -> &Arc<dyn PairedStore> {
        &self.store
    }

    /// 本机的 airhand 公钥
    pub fn public_key(&self) -> PublicKey {
        *self.identity.public()
    }

    /// 撤销一台主控端：从列表删掉，并让它正在进行的会话结束（见 [`PairedGate::wait_revoked`]）。
    /// 之后它再连，端到端握手就被拒绝，要重新用 Windows 账户登记。返回原来有没有它
    pub fn revoke(&self, key: &PublicKey) -> Result<bool, StoreError> {
        let removed = self.store.remove(key)?;
        self.notify();
        if removed {
            log::info!("已撤销一台主控端的配对");
        }
        Ok(removed)
    }

    /// 列表在别处变了（例如会话进程收到服务转来的新列表）时调用，让会话重新检查
    pub fn notify(&self) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// 等到 `key` 不在已配对列表里（被撤销）才返回。可以随时取消（会话的 `Platform::next_event` 里等它）
    pub async fn wait_revoked(&self, key: PublicKey) {
        let mut rx = self.changes.subscribe();
        loop {
            if !self.store.contains(&key) {
                return;
            }
            if rx.changed().await.is_err() {
                // 发送端在 self 里，self 活着就不会关；保险起见永远等下去
                std::future::pending::<()>().await;
            }
        }
    }
}

impl Gate for PairedGate {
    fn identity(&self) -> Identity {
        self.identity.clone()
    }

    /// 不接受配对码：第一次连接要先用 Windows 账户登记（hp-enroll）
    fn begin_pairing(&self) -> Option<Box<dyn PairingAttempt + '_>> {
        None
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        self.store.contains(key)
    }
}

/// 被控端身份私钥（airhand 的 host key，32 字节）存在哪。生产上 Windows 那边用 DPAPI（本机范围）加密后存，
/// 文件只许系统和管理员读；测试用 [`MemoryHostKeyStore`]
pub trait HostKeyStore: Send + Sync {
    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError>;
    fn save(&self, private: &[u8; 32]) -> Result<(), StoreError>;
}

/// 只在内存里（测试用）
#[derive(Default)]
pub struct MemoryHostKeyStore(Mutex<Option<Zeroizing<[u8; 32]>>>);

impl HostKeyStore for MemoryHostKeyStore {
    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, private: &[u8; 32]) -> Result<(), StoreError> {
        *self.0.lock().unwrap() = Some(Zeroizing::new(*private));
        Ok(())
    }
}

/// 取出保存的身份；没有就生成一把并保存（保存失败就报错，不用一把下次就丢的身份：
/// 那样主控端钉住的公钥下次启动就对不上了）
pub fn load_or_create_identity(store: &dyn HostKeyStore) -> Result<Identity, StoreError> {
    if let Some(k) = store.load()? {
        return Ok(Identity::from_private(*k));
    }
    let id = Identity::generate();
    store.save(id.private())?;
    log::info!("已生成被控端身份密钥");
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paired::{MemoryPairedStore, PairedEntry};

    fn entry(k: u8) -> PairedEntry {
        PairedEntry {
            key: [k; 32],
            device: "测试设备".into(),
            account: "TESTPC\\tester".into(),
            sid: None,
            enrolled_at: 0,
        }
    }

    #[tokio::test]
    async fn gate_only_knows_paired_keys_and_never_pairs() {
        let store = Arc::new(MemoryPairedStore::default());
        store.add(entry(1)).unwrap();
        let gate = Arc::new(PairedGate::new(Identity::generate(), store.clone()));
        assert!(gate.is_known(&[1; 32]));
        assert!(!gate.is_known(&[2; 32]));
        assert!(gate.begin_pairing().is_none());
        assert!(!gate.terminal() && !gate.application() && !gate.extension());

        // 撤销：等着的会话醒来；没被撤销的不醒
        let g = gate.clone();
        let waiting = tokio::spawn(async move { g.wait_revoked([1; 32]).await });
        store.add(entry(2)).unwrap();
        let g = gate.clone();
        let other = tokio::spawn(async move { g.wait_revoked([2; 32]).await });
        tokio::task::yield_now().await;
        assert!(gate.revoke(&[1; 32]).unwrap());
        tokio::time::timeout(std::time::Duration::from_secs(1), waiting)
            .await
            .expect("撤销后没有醒来")
            .unwrap();
        assert!(!gate.is_known(&[1; 32]));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!other.is_finished());
        other.abort();
        assert!(!gate.revoke(&[1; 32]).unwrap());
    }

    #[test]
    fn identity_is_created_once_and_reused() {
        let store = MemoryHostKeyStore::default();
        let a = load_or_create_identity(&store).unwrap();
        let b = load_or_create_identity(&store).unwrap();
        assert_eq!(a.public(), b.public());
    }
}
