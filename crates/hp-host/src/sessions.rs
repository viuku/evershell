//! 会话和主控端公钥的对应：撤销一把公钥时，立刻结束它正在进行的会话。
//!
//! airhand 的桌面会话（`host/session.rs`）里没有地方等撤销，所以由会话外面结束：每个会话开始时 [`Sessions::begin`]
//! 领一个「被撤销了」的信号，和会话放进同一个 `select!`；会话通过端到端握手、主控端确认之后 [`Sessions::admitted`]
//! 记下它的公钥；撤销时 [`Sessions::revoke`] 给这把公钥的会话发信号，会话的 future 被丢掉（连接随之断开）。
//!
//! **撤销那一刻正在握手**：握手时准入只看了一次「公钥在不在已配对列表里」，看完、记下公钥之前被撤销的话，
//! `revoke` 扫不到它。所以 `admitted` 先记下公钥、再核对一次列表（在同一把锁里）；调用方撤销时先改列表、再 `revoke`。
//! 两边的先后不管怎么交错，被撤销的会话都会收到信号（见测试）。

use std::collections::HashMap;
use std::sync::Mutex;

use airhand_proto::handshake::PublicKey;
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<u64, Slot>>,
}

struct Slot {
    key: Option<PublicKey>,
    kill: Option<oneshot::Sender<()>>,
}

/// 会话被撤销的信号：`await` 它，撤销时返回。[`Sessions::end`] 之后永远不会返回
pub struct Revoked(oneshot::Receiver<()>);

impl Revoked {
    pub async fn wait(self) {
        if self.0.await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl Sessions {
    /// 会话开始（握手之前）
    pub fn begin(&self, session_id: u64) -> Revoked {
        let (tx, rx) = oneshot::channel();
        self.map.lock().unwrap().insert(
            session_id,
            Slot {
                key: None,
                kill: Some(tx),
            },
        );
        Revoked(rx)
    }

    /// 会话的主控端通过了握手（公钥 `key`）。`still_paired` 查它现在还在不在已配对列表里：
    /// 不在了（握手之后、这之前被撤销）就马上发撤销信号。返回是否发了信号
    pub fn admitted(
        &self,
        session_id: u64,
        key: PublicKey,
        still_paired: impl Fn(&PublicKey) -> bool,
    ) -> bool {
        let mut map = self.map.lock().unwrap();
        let Some(slot) = map.get_mut(&session_id) else {
            return false;
        };
        slot.key = Some(key);
        if still_paired(&key) {
            return false;
        }
        slot.kill.take().map(|k| k.send(())).is_some()
    }

    /// 撤销 `key`：给它所有正在进行的会话发信号。调用之前先把它从已配对列表里删掉。返回发了几个
    pub fn revoke(&self, key: &PublicKey) -> usize {
        let mut map = self.map.lock().unwrap();
        map.values_mut()
            .filter(|s| s.key.as_ref() == Some(key))
            .filter_map(|s| s.kill.take())
            .map(|k| {
                let _ = k.send(());
            })
            .count()
    }

    /// 结束所有正在进行的会话（坐在电脑前的人点了「断开」）。不改已配对列表，主控端还能再连。返回发了几个
    pub fn kick_all(&self) -> usize {
        let mut map = self.map.lock().unwrap();
        map.values_mut()
            .filter_map(|s| s.kill.take())
            .map(|k| {
                let _ = k.send(());
            })
            .count()
    }

    /// 已经确认了握手、还没结束的会话的主控端公钥（去重）
    pub fn active_keys(&self) -> Vec<PublicKey> {
        let mut keys: Vec<PublicKey> = self
            .map
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.kill.is_some())
            .filter_map(|s| s.key)
            .collect();
        keys.sort();
        keys.dedup();
        keys
    }

    /// 这把公钥现在有没有正在进行的会话
    pub fn has_key(&self, key: &PublicKey) -> bool {
        self.map
            .lock()
            .unwrap()
            .values()
            .any(|s| s.kill.is_some() && s.key.as_ref() == Some(key))
    }

    /// 会话结束了
    pub fn end(&self, session_id: u64) {
        self.map.lock().unwrap().remove(&session_id);
    }

    /// 正在进行的会话数
    pub fn len(&self) -> usize {
        self.map.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::Arc;
    use std::time::Duration;

    async fn fired(r: Revoked) -> bool {
        tokio::time::timeout(Duration::from_millis(100), r.wait())
            .await
            .is_ok()
    }

    #[tokio::test]
    async fn revoking_a_key_ends_only_its_sessions() {
        let s = Sessions::default();
        let a = s.begin(1);
        let b = s.begin(2);
        assert!(!s.admitted(1, [1; 32], |_| true));
        assert!(!s.admitted(2, [2; 32], |_| true));
        assert_eq!(s.revoke(&[1; 32]), 1);
        assert!(fired(a).await);
        assert!(!fired(b).await);
        // 再撤销一次不重复发
        assert_eq!(s.revoke(&[1; 32]), 0);
        s.end(1);
        s.end(2);
        assert!(s.is_empty());
    }

    /// 撤销发生在握手看过列表之后、`admitted` 之前：`revoke` 扫不到它（还没有公钥），
    /// `admitted` 再核对列表时发现不在了，马上结束
    #[tokio::test]
    async fn revoked_during_handshake_is_caught_by_admitted() {
        let s = Sessions::default();
        let r = s.begin(7);
        let paired = Mutex::new(HashSet::from([[9u8; 32]]));
        // 握手：准入看了一次，在列表里
        assert!(paired.lock().unwrap().contains(&[9; 32]));
        // 这时被撤销：先改列表，再 revoke（这个会话还没有公钥，扫不到）
        paired.lock().unwrap().remove(&[9; 32]);
        assert_eq!(s.revoke(&[9; 32]), 0);
        // 主控端确认握手
        assert!(s.admitted(7, [9; 32], |k| paired.lock().unwrap().contains(k)));
        assert!(fired(r).await);
    }

    /// `admitted` 看列表时还在、紧接着被撤销：`revoke` 能扫到已经记下的公钥
    #[tokio::test]
    async fn revoked_right_after_admitted_is_caught_by_revoke() {
        let s = Sessions::default();
        let r = s.begin(8);
        assert!(!s.admitted(8, [3; 32], |_| true));
        assert_eq!(s.revoke(&[3; 32]), 1);
        assert!(fired(r).await);
    }

    /// 两边在不同线程上反复交错：被撤销的会话一个都不漏
    #[test]
    fn concurrent_revoke_and_admit_never_miss() {
        for round in 0..200u64 {
            let s = Arc::new(Sessions::default());
            let paired = Arc::new(Mutex::new(true));
            let r = s.begin(round);
            let (s2, p2) = (s.clone(), paired.clone());
            let revoker = std::thread::spawn(move || {
                *p2.lock().unwrap() = false;
                s2.revoke(&[5; 32]);
            });
            let p3 = paired.clone();
            s.admitted(round, [5; 32], move |_| *p3.lock().unwrap());
            revoker.join().unwrap();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap();
            assert!(rt.block_on(fired(r)), "第 {round} 轮漏掉了撤销");
        }
    }

    #[tokio::test]
    async fn kick_all_ends_every_session_and_active_keys_follow() {
        let s = Sessions::default();
        let a = s.begin(1);
        let b = s.begin(2);
        let _c = s.begin(3); // 还没确认握手
        s.admitted(1, [1; 32], |_| true);
        s.admitted(2, [1; 32], |_| true);
        assert_eq!(s.active_keys(), vec![[1; 32]]);
        assert!(s.has_key(&[1; 32]));
        assert!(!s.has_key(&[2; 32]));
        assert_eq!(s.kick_all(), 3);
        assert!(fired(a).await && fired(b).await);
        // 已经发过信号的不算「正在进行」
        assert!(s.active_keys().is_empty());
        assert!(!s.has_key(&[1; 32]));
    }

    #[tokio::test]
    async fn ended_sessions_never_fire() {
        let s = Sessions::default();
        let r = s.begin(1);
        s.end(1);
        assert!(!s.admitted(1, [1; 32], |_| false));
        assert!(!fired(r).await);
    }
}
