//! 会话推送的「出口」：标签移到别的窗口时，连接留在 Rust 里不动，只换推送的 Channel（docs/specs/tab-windows.md）。
//!
//! 每条 SSH、远程桌面会话的推送（终端输出、画面、退出）都经一个出口送到界面。出口记着会话现在归哪个窗口：
//! - 接着的时候直接转给那个窗口的 Channel，不多拷贝、不排队；
//! - 标签要搬走时先暂停（[`Outlet::detach`]）：在锁里经旧 Channel 发一条「已暂停」标记，之后的推送排着；
//! - 目标窗口接上（[`Outlet::attach`]）：在锁里按序补发排着的，再换成新 Channel。
//!
//! 推送、暂停、接上用的是同一把锁，所以旧窗口在标记之前收到的、新窗口收到的，拼起来不缺、不重、不乱序。
//! 暂停期间内存有上限：SSH 什么都留，靠内核的输出回压（没人回执就停读，见 ssh_core::OutputAck）；
//! 远程桌面丢掉画面和声音（接上后 rdp-core 补一整幅），只留小消息，最多 [`RDP_QUEUE_CAP`] 条。
//! 暂停超过 [`DETACH_TIMEOUT`] 没人接，关掉这条会话（[`Outlets::detach`]）。
//! 目标窗口迟迟没接上时，暂停它的窗口可以收回（[`Outlet::reclaim`]）：在锁里看目标接上了没有，没接上就只留给自己，
//! 目标晚到的接上一律不认。这样「目标接上」和「源窗口原位接回」只会有一个成立，不会两边都有这条会话。
//!
//! 出口不依赖 Tauri 的窗口，窗口在这里只是一个名字（标签名），可以单独测试；命令在 commands.rs。

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ssh_core::ShellEvent;
use tauri::ipc::{Channel, InvokeResponseBody};

/// 推给界面的一条：原始字节（终端输出、画面、声音）或一条 JSON
pub type Body = InvokeResponseBody;

/// 推送的去处：一个窗口的 Channel（测试里是一条通道）
pub type Sink<T> = Box<dyn Fn(T) + Send + Sync>;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MoveError {
    #[error("会话不存在或已关闭")]
    NotFound,
    #[error("会话已移到其他窗口")]
    NotOwner,
    #[error("会话不在移动中")]
    NotDetached,
}

/// 暂停后最多等多久有窗口接上，到时关掉这条会话，不留没人管的连接
pub const DETACH_TIMEOUT: Duration = Duration::from_secs(30);

/// 远程桌面暂停期间最多留几条小消息（指针、剪贴板、大小变化），超出丢最旧的；退出那条不算在内
pub const RDP_QUEUE_CAP: usize = 64;

enum Route<T> {
    Attached { owner: String, sink: Sink<T> },
    /// `round`：第几次暂停，计时任务据此认出还是不是自己那一次；`by`：暂停它的窗口；
    /// `kept_for`：被收回后只有这个窗口接得上（[`Outlet::reclaim`]），没收回为 None
    Detached { queue: VecDeque<T>, round: u64, by: String, kept_for: Option<String> },
}

struct Inner<T> {
    route: Route<T>,
    /// 最后一条（退出）已经来了
    ended: bool,
    /// 最后一条已经交给了窗口
    end_delivered: bool,
    /// 暂停超时、会话已被关掉，不能再接上
    expired: bool,
    rounds: u64,
}

/// 一条会话的出口
pub struct Outlet<T> {
    inner: Mutex<Inner<T>>,
    keep: fn(&T) -> bool,
    cap: usize,
}

impl<T: Send + 'static> Outlet<T> {
    /// 新出口，接在 `owner` 窗口的 `sink` 上。`keep`：暂停期间这条要不要留；`cap`：暂停期间最多留几条，
    /// 超出丢最旧的（SSH 传 usize::MAX）
    pub fn new(owner: &str, sink: Sink<T>, keep: fn(&T) -> bool, cap: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                route: Route::Attached { owner: owner.to_string(), sink },
                ended: false,
                end_delivered: false,
                expired: false,
                rounds: 0,
            }),
            keep,
            cap,
        })
    }

    /// 一条推送：接着时直接交给窗口，暂停时按 `keep`、`cap` 排着
    pub fn push(&self, item: T) {
        let mut inner = self.inner.lock().unwrap();
        // 结束以后不该再有推送；暂停超时、会话已关的，没人会来取
        if inner.ended || inner.expired {
            return;
        }
        match &mut inner.route {
            Route::Attached { sink, .. } => sink(item),
            Route::Detached { queue, .. } => {
                if (self.keep)(&item) {
                    queue.push_back(item);
                    // 最后一条来了以后就不再 push，这里丢的不会是它
                    while queue.len() > self.cap {
                        queue.pop_front();
                    }
                }
            }
        }
    }

    /// 最后一条（退出）：照常送或排队，并标记已结束；暂停期间它不受 `keep`、`cap` 限制
    pub fn finish(&self, item: T) {
        let mut guard = self.inner.lock().unwrap();
        let inner = &mut *guard;
        if inner.ended || inner.expired {
            return;
        }
        inner.ended = true;
        match &mut inner.route {
            Route::Attached { sink, .. } => {
                sink(item);
                inner.end_delivered = true;
            }
            Route::Detached { queue, .. } => queue.push_back(item),
        }
    }

    /// 暂停：在锁里先把 `marker` 经旧 sink 发出去，再转成排队。只认现在接着的窗口
    pub fn detach(&self, owner: &str, marker: T) -> Result<(), MoveError> {
        self.pause(owner, marker).map(drop)
    }

    /// 接上：在锁里按序补发排着的，再换成新 sink。返回会话是否已经结束。被收回的只有收回的窗口接得上
    pub fn attach(&self, owner: &str, sink: Sink<T>) -> Result<bool, MoveError> {
        let mut guard = self.inner.lock().unwrap();
        let inner = &mut *guard;
        if inner.expired {
            return Err(MoveError::NotFound);
        }
        let Route::Detached { queue, kept_for, .. } = &mut inner.route else {
            return Err(MoveError::NotDetached);
        };
        if kept_for.as_deref().is_some_and(|k| k != owner) {
            return Err(MoveError::NotOwner);
        }
        for item in queue.drain(..) {
            sink(item);
        }
        if inner.ended {
            inner.end_delivered = true;
        }
        inner.route = Route::Attached { owner: owner.to_string(), sink };
        Ok(inner.ended)
    }

    /// 收回：`by` 暂停了这条会话、交给 `target` 窗口，`target` 迟迟没报接上。在锁里定归属：
    /// `target` 已经接上了返回 false（会话归它，什么都不动）；还没接上就只留给 `by`（之后 `target` 接不上），返回 true。
    /// 只认暂停它的那个窗口；已经超时作废的报不存在
    pub fn reclaim(&self, by: &str, target: &str) -> Result<bool, MoveError> {
        let mut guard = self.inner.lock().unwrap();
        let inner = &mut *guard;
        if inner.expired {
            return Err(MoveError::NotFound);
        }
        match &mut inner.route {
            Route::Attached { owner, .. } if owner == target => Ok(false),
            Route::Attached { .. } => Err(MoveError::NotDetached),
            Route::Detached { by: paused_by, kept_for, .. } if paused_by == by => {
                *kept_for = Some(by.to_string());
                Ok(true)
            }
            Route::Detached { .. } => Err(MoveError::NotOwner),
        }
    }

    /// 现在归哪个窗口；暂停中为 None
    pub fn owner(&self) -> Option<String> {
        match &self.inner.lock().unwrap().route {
            Route::Attached { owner, .. } => Some(owner.clone()),
            Route::Detached { .. } => None,
        }
    }

    /// 暂停期间排着几条
    pub fn queued(&self) -> usize {
        match &self.inner.lock().unwrap().route {
            Route::Attached { .. } => 0,
            Route::Detached { queue, .. } => queue.len(),
        }
    }

    /// 返回这是第几次暂停
    fn pause(&self, owner: &str, marker: T) -> Result<u64, MoveError> {
        let mut guard = self.inner.lock().unwrap();
        let inner = &mut *guard;
        match &inner.route {
            Route::Attached { owner: current, sink } if current == owner => sink(marker),
            _ => return Err(MoveError::NotOwner),
        }
        inner.rounds += 1;
        inner.route = Route::Detached { queue: VecDeque::new(), round: inner.rounds, by: owner.to_string(), kept_for: None };
        Ok(inner.rounds)
    }

    /// 计时到了：还停在第 `round` 次暂停（没人接）就作废、丢掉排着的，返回 true
    fn expire(&self, round: u64) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let inner = &mut *guard;
        match &mut inner.route {
            Route::Detached { queue, round: r, .. } if *r == round => {
                queue.clear();
                inner.expired = true;
                true
            }
            _ => false,
        }
    }

    /// (现在归哪个窗口, 会话是否已结束)
    fn status(&self) -> (Option<String>, bool) {
        let inner = self.inner.lock().unwrap();
        let owner = match &inner.route {
            Route::Attached { owner, .. } => Some(owner.clone()),
            Route::Detached { .. } => None,
        };
        (owner, inner.ended || inner.expired)
    }

    /// 已经结束、退出也送到了窗口：表里可以删掉
    fn done(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.end_delivered && matches!(inner.route, Route::Attached { .. })
    }
}

/// 所有会话的出口，键是会话号（SSH 的 `s…`、远程桌面的 `r…` 共用一张表）
pub struct Outlets<T> {
    map: Arc<Mutex<HashMap<String, Arc<Outlet<T>>>>>,
}

impl<T> Default for Outlets<T> {
    fn default() -> Self {
        Self { map: Arc::default() }
    }
}

impl<T: Send + 'static> Outlets<T> {
    /// 登记一条会话的出口；顺手清掉已经结束、退出也送到了窗口的
    pub fn insert(&self, id: &str, outlet: Arc<Outlet<T>>) {
        let mut map = self.map.lock().unwrap();
        map.retain(|_, o| !o.done());
        map.insert(id.to_string(), outlet);
    }

    pub fn get(&self, id: &str) -> Result<Arc<Outlet<T>>, MoveError> {
        self.map.lock().unwrap().get(id).cloned().ok_or(MoveError::NotFound)
    }

    /// `label` 窗口能不能操作这条会话：只认会话现在所在的窗口，暂停中谁都不认
    pub fn guard(&self, id: &str, label: &str) -> Result<(), MoveError> {
        match self.get(id)?.owner() {
            Some(owner) if owner == label => Ok(()),
            _ => Err(MoveError::NotOwner),
        }
    }

    /// 只认会话现在所在的窗口：`label` 是它才做 `op`，不是报「会话已移到其他窗口」。
    /// 关闭、写入、改大小、监控、远程桌面输入这些命令都经它，旧窗口晚到的操作伤不到新窗口
    pub fn as_owner<R, E: std::fmt::Display>(
        &self,
        id: &str,
        label: &str,
        op: impl FnOnce() -> Result<R, E>,
    ) -> Result<R, String> {
        self.guard(id, label).map_err(|e| e.to_string())?;
        op().map_err(|e| e.to_string())
    }

    /// 归 `label` 窗口、还没结束的会话（窗口销毁时关掉它们）
    pub fn owned_by(&self, label: &str) -> Vec<String> {
        self.live()
            .into_iter()
            .filter(|(_, owner)| owner.as_deref() == Some(label))
            .map(|(id, _)| id)
            .collect()
    }

    /// 不归 `label` 窗口、还没结束的会话有几条（含移动中的）
    pub fn count_outside(&self, label: &str) -> usize {
        self.live().into_iter().filter(|(_, owner)| owner.as_deref() != Some(label)).count()
    }

    pub fn remove(&self, id: &str) {
        self.map.lock().unwrap().remove(id);
    }

    /// 暂停 `id`（同 [`Outlet::detach`]），并起一个计时任务：`timeout` 后这次暂停还没被接上，就从表里删掉
    /// 并调 `expire`（关掉会话）。之后再接上报「会话不存在或已关闭」。要在 tokio 运行时里调
    pub fn detach(
        &self,
        id: &str,
        owner: &str,
        marker: T,
        timeout: Duration,
        expire: impl FnOnce() + Send + 'static,
    ) -> Result<(), MoveError> {
        let outlet = self.get(id)?;
        let round = outlet.pause(owner, marker)?;
        let map = self.map.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(timeout).await;
            if !outlet.expire(round) {
                return;
            }
            {
                let mut map = map.lock().unwrap();
                if map.get(&id).is_some_and(|o| Arc::ptr_eq(o, &outlet)) {
                    map.remove(&id);
                }
            }
            log::info!("[{id}] 暂停 {} 秒无窗口接手，关闭会话", timeout.as_secs_f32());
            expire();
        });
        Ok(())
    }

    /// 还没结束的会话和它现在归哪个窗口。先取出出口再逐个看，不在拿着表锁时等出口的锁
    fn live(&self) -> Vec<(String, Option<String>)> {
        let all: Vec<(String, Arc<Outlet<T>>)> =
            self.map.lock().unwrap().iter().map(|(id, o)| (id.clone(), o.clone())).collect();
        all.into_iter()
            .filter_map(|(id, o)| {
                let (owner, ended) = o.status();
                (!ended).then_some((id, owner))
            })
            .collect()
    }
}

// ---------- SSH、远程桌面的出口 ----------

/// 暂停时经旧 Channel 发的标记。界面等到它才开始打包：invoke 的回复和 Channel 的消息谁先到没有保证
pub fn detached_marker() -> Body {
    Body::Json(r#"{"detached":true}"#.into())
}

/// 推给一个窗口的 Channel
pub fn channel_sink(channel: Channel<Body>) -> Sink<Body> {
    Box::new(move |body| {
        if let Err(e) = channel.send(body) {
            log::debug!("前端已不在，丢弃推送: {e}");
        }
    })
}

/// SSH 会话的出口：什么都留，暂停期间靠内核的输出回压限住大小（没人回执就停读）
pub fn ssh_outlet(owner: &str, sink: Sink<Body>) -> Arc<Outlet<Body>> {
    Outlet::new(owner, sink, |_| true, usize::MAX)
}

/// 交给 `SessionManager::connect` 的事件回调：输出走原始字节（前端拿到 ArrayBuffer），退出是一条小 JSON，是最后一条
pub fn ssh_events(outlet: Arc<Outlet<Body>>) -> impl Fn(ShellEvent) + Send + Sync + 'static {
    move |ev| match ev {
        ShellEvent::Data(bytes) => outlet.push(Body::Raw(bytes)),
        ShellEvent::Exit { code, reason } => {
            outlet.finish(Body::Json(serde_json::json!({ "exit": code, "reason": reason }).to_string()))
        }
    }
}

/// 远程桌面的出口：画面和声音（原始字节）暂停期间丢掉，接上后由 rdp-core 补一整幅；JSON 小消息留最近的
/// [`RDP_QUEUE_CAP`] 条
pub fn rdp_outlet(owner: &str, sink: Sink<Body>) -> Arc<Outlet<Body>> {
    Outlet::new(owner, sink, |body| matches!(body, Body::Json(_)), RDP_QUEUE_CAP)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    const MARKER: i64 = -1;
    const END: i64 = -2;

    /// 收到的推送记在一个 Vec 里
    fn sink() -> (Sink<i64>, Arc<Mutex<Vec<i64>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        (Box::new(move |v| g.lock().unwrap().push(v)), got)
    }

    fn all(_: &i64) -> bool {
        true
    }

    fn odd(v: &i64) -> bool {
        v % 2 != 0
    }

    fn taken(got: &Arc<Mutex<Vec<i64>>>) -> Vec<i64> {
        std::mem::take(&mut *got.lock().unwrap())
    }

    #[test]
    fn attached_push_goes_straight_to_sink() {
        let (s, got) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.push(1);
        outlet.push(2);
        assert_eq!(taken(&got), [1, 2]);
        assert_eq!(outlet.owner().as_deref(), Some("main"));
        assert_eq!(outlet.queued(), 0);
        outlet.finish(END);
        assert_eq!(taken(&got), [END]);
    }

    /// 标记经旧 sink 发出，是旧窗口收到的最后一条；之后的推送排着，旧 sink 再也收不到
    #[test]
    fn detach_sends_marker_last_then_queues() {
        let (s, old) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.push(1);
        outlet.detach("main", MARKER).unwrap();
        outlet.push(2);
        outlet.push(3);
        assert_eq!(taken(&old), [1, MARKER]);
        assert_eq!(outlet.owner(), None);
        assert_eq!(outlet.queued(), 2);
        let (s, new) = sink();
        assert_eq!(outlet.attach("session-1", s), Ok(false));
        outlet.push(4);
        assert_eq!(taken(&new), [2, 3, 4]);
        assert!(taken(&old).is_empty());
        assert_eq!(outlet.owner().as_deref(), Some("session-1"));
        assert_eq!(outlet.queued(), 0);
    }

    /// 另一个线程不停推送，中途暂停、再接到新 sink：旧的（去掉标记）接上新的，严格递增、不缺不重
    #[test]
    fn attach_flushes_in_order_before_new_items() {
        const N: i64 = 200_000;
        let (s, old) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        let started = Arc::new(AtomicBool::new(false));
        let pusher = {
            let (outlet, started) = (outlet.clone(), started.clone());
            std::thread::spawn(move || {
                for i in 0..N {
                    outlet.push(i);
                    if i == 1000 {
                        started.store(true, Ordering::SeqCst);
                    }
                }
            })
        };
        while !started.load(Ordering::SeqCst) {
            std::thread::yield_now();
        }
        outlet.detach("main", MARKER).unwrap();
        std::thread::sleep(Duration::from_millis(2));
        let (s, new) = sink();
        assert_eq!(outlet.attach("session-1", s), Ok(false));
        pusher.join().unwrap();

        let old = taken(&old);
        assert_eq!(old.last(), Some(&MARKER), "标记应是旧窗口收到的最后一条");
        let mut joined: Vec<i64> = old[..old.len() - 1].to_vec();
        assert!(joined.len() > 1000, "暂停前应已收到一部分");
        joined.extend(taken(&new));
        assert_eq!(joined, (0..N).collect::<Vec<_>>());
    }

    #[test]
    fn detach_by_non_owner_is_rejected() {
        let (s, got) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        assert_eq!(outlet.detach("session-1", MARKER), Err(MoveError::NotOwner));
        outlet.push(1);
        assert_eq!(taken(&got), [1], "拒绝后照常推送，不发标记");
        outlet.detach("main", MARKER).unwrap();
        assert_eq!(outlet.detach("main", MARKER), Err(MoveError::NotOwner), "暂停中再暂停也不认");
        assert_eq!(MoveError::NotOwner.to_string(), "会话已移到其他窗口");
    }

    #[test]
    fn attach_when_not_detached_is_rejected() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        let (s, got) = sink();
        assert_eq!(outlet.attach("session-1", s), Err(MoveError::NotDetached));
        outlet.push(1);
        assert!(taken(&got).is_empty(), "没接上的 sink 收不到东西");
        assert_eq!(outlet.owner().as_deref(), Some("main"));
        assert_eq!(MoveError::NotDetached.to_string(), "会话不在移动中");
    }

    /// 搬到一半目标没接：源窗口在原位重新接上，排着的照样补过来
    #[test]
    fn source_can_reattach_after_failed_move() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.detach("main", MARKER).unwrap();
        outlet.push(1);
        let (s, got) = sink();
        assert_eq!(outlet.attach("main", s), Ok(false));
        outlet.push(2);
        assert_eq!(taken(&got), [1, 2]);
        assert_eq!(outlet.owner().as_deref(), Some("main"));
    }

    /// 目标窗口迟迟没接上，暂停它的窗口收回：之后只有收回的一方接得上，目标晚到的接上报「已移到其他窗口」
    #[test]
    fn reclaim_before_target_attaches_keeps_it_for_the_source() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.detach("main", MARKER).unwrap();
        outlet.push(1);
        assert_eq!(outlet.reclaim("main", "session-1"), Ok(true));
        let (s, late) = sink();
        assert_eq!(outlet.attach("session-1", s), Err(MoveError::NotOwner));
        assert!(taken(&late).is_empty());
        assert_eq!(outlet.queued(), 1, "接不上的不能把排着的拿走");
        let (s, got) = sink();
        assert_eq!(outlet.attach("main", s), Ok(false));
        assert_eq!(taken(&got), [1]);
        // 接回以后再搬一次，收回的限制不跟着
        outlet.detach("main", MARKER).unwrap();
        let (s, _) = sink();
        assert_eq!(outlet.attach("session-2", s), Ok(false));
    }

    /// 收回时目标已经接上了：会话归目标，收回的一方什么都不动
    #[test]
    fn reclaim_after_target_attached_leaves_it_there() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.detach("main", MARKER).unwrap();
        let (s, got) = sink();
        outlet.attach("session-1", s).unwrap();
        assert_eq!(outlet.reclaim("main", "session-1"), Ok(false));
        outlet.push(2);
        assert_eq!(taken(&got), [2]);
        assert_eq!(outlet.owner().as_deref(), Some("session-1"));
        // 接上的是别的窗口：不是这次搬家，不认
        assert_eq!(outlet.reclaim("main", "session-9"), Err(MoveError::NotDetached));
    }

    /// 只有暂停它的那个窗口能收回；超时作废的报不存在
    #[test]
    fn reclaim_only_by_the_window_that_paused_it() {
        let (s, _) = sink();
        let outlet = Outlet::new("session-1", s, all, usize::MAX);
        outlet.detach("session-1", MARKER).unwrap();
        assert_eq!(outlet.reclaim("main", "session-1"), Err(MoveError::NotOwner));
        assert_eq!(outlet.reclaim("session-2", "main"), Err(MoveError::NotOwner));
        let (s, _) = sink();
        assert_eq!(outlet.attach("main", s), Ok(false), "没被收回，目标照常接得上");

        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        let round = outlet.pause("main", MARKER).unwrap();
        assert!(outlet.expire(round));
        assert_eq!(outlet.reclaim("main", "session-1"), Err(MoveError::NotFound));
    }

    #[test]
    fn finish_while_detached_is_delivered_on_attach_and_reports_ended() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlet.detach("main", MARKER).unwrap();
        outlet.push(1);
        outlet.finish(END);
        outlet.push(3);
        assert_eq!(outlet.queued(), 2, "结束以后的推送不要");
        let (s, got) = sink();
        assert_eq!(outlet.attach("session-1", s), Ok(true));
        assert_eq!(taken(&got), [1, END]);
    }

    /// 暂停期间 keep 不要的丢掉，超过 cap 丢最旧的，最后一条（退出）不受 keep、cap 限制
    #[test]
    fn keep_filter_and_cap_drop_oldest_but_never_the_final_item() {
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, odd, 3);
        outlet.detach("main", MARKER).unwrap();
        for i in 1..=10 {
            outlet.push(i);
        }
        assert_eq!(outlet.queued(), 3);
        outlet.finish(END);
        assert_eq!(outlet.queued(), 4);
        let (s, got) = sink();
        assert_eq!(outlet.attach("session-1", s), Ok(true));
        assert_eq!(taken(&got), [5, 7, 9, END]);

        // 接着的时候 keep 不管事，什么都送
        let (s, got) = sink();
        let outlet = Outlet::new("main", s, odd, 3);
        outlet.push(2);
        assert_eq!(taken(&got), [2]);
    }

    /// 搬走以后旧窗口的操作一律不认；移动中谁都不认；不存在的报不存在
    #[test]
    fn guard_rejects_old_owner_after_move() {
        let outlets = Outlets::default();
        let (s, _) = sink();
        let outlet = Outlet::new("main", s, all, usize::MAX);
        outlets.insert("s1", outlet.clone());
        assert_eq!(outlets.guard("s1", "main"), Ok(()));
        assert_eq!(outlets.guard("s1", "session-1"), Err(MoveError::NotOwner));
        outlet.detach("main", MARKER).unwrap();
        assert_eq!(outlets.guard("s1", "main"), Err(MoveError::NotOwner));
        assert_eq!(outlets.guard("s1", "session-1"), Err(MoveError::NotOwner));
        let (s, _) = sink();
        outlets.get("s1").unwrap().attach("session-1", s).unwrap();
        assert_eq!(outlets.guard("s1", "main"), Err(MoveError::NotOwner));
        assert_eq!(outlets.guard("s1", "session-1"), Ok(()));
        assert_eq!(outlets.guard("s9", "main"), Err(MoveError::NotFound));
        assert_eq!(outlets.get("s9").err(), Some(MoveError::NotFound));
    }

    #[test]
    fn owned_by_and_count_outside() {
        let outlets = Outlets::default();
        let add = |id: &str, owner: &str| {
            let (s, _) = sink();
            let outlet = Outlet::new(owner, s, all, usize::MAX);
            outlets.insert(id, outlet.clone());
            outlet
        };
        add("s1", "main");
        add("s2", "session-1");
        let moving = add("r3", "main");
        let ended = add("s4", "session-1");
        let ended_away = add("s5", "session-2");
        moving.detach("main", MARKER).unwrap();
        ended.finish(END);
        ended_away.detach("session-2", MARKER).unwrap();
        ended_away.finish(END);

        assert_eq!(outlets.owned_by("main"), ["s1"]);
        assert_eq!(outlets.owned_by("session-1"), ["s2"], "已结束的不用关");
        assert!(outlets.owned_by("session-9").is_empty());
        // 主窗口外：s2，加移动中的 r3；结束了的不算
        assert_eq!(outlets.count_outside("main"), 2);
        assert_eq!(outlets.count_outside("session-1"), 2);

        // 再登记一条时清掉结束且送到了的（s4）；移动中结束的（s5）还没送到，留着等接上
        add("s6", "main");
        assert_eq!(outlets.get("s4").err(), Some(MoveError::NotFound));
        assert!(outlets.get("s5").is_ok());
        outlets.remove("s1");
        assert_eq!(outlets.owned_by("main"), ["s6"]);
    }

    /// 暂停超时：还是那一次暂停就删掉、调 expire，再接上报不存在；接上过又暂停的，旧计时不管事
    #[tokio::test]
    async fn timeout_closes_only_the_same_detach() {
        let outlets = Outlets::default();
        let (s, _) = sink();
        outlets.insert("s1", Outlet::new("main", s, all, usize::MAX));
        let (expired_tx, mut expired) = tokio::sync::mpsc::unbounded_channel();

        // 第一次暂停 100 毫秒，马上接上，又暂停（这次 300 毫秒）
        let tx = expired_tx.clone();
        outlets.detach("s1", "main", MARKER, Duration::from_millis(100), move || tx.send(1).unwrap()).unwrap();
        let (s, _) = sink();
        outlets.get("s1").unwrap().attach("session-1", s).unwrap();
        let tx = expired_tx.clone();
        outlets.detach("s1", "session-1", MARKER, Duration::from_millis(300), move || tx.send(2).unwrap()).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(expired.try_recv().is_err(), "第一次的计时不该关掉第二次暂停");
        assert!(outlets.get("s1").is_ok());

        let which = tokio::time::timeout(Duration::from_secs(2), expired.recv()).await.unwrap();
        assert_eq!(which, Some(2));
        assert_eq!(outlets.get("s1").err(), Some(MoveError::NotFound));

        // 计时到了之前拿到的出口也接不上了
        let (s, _) = sink();
        outlets.insert("s2", Outlet::new("main", s, all, usize::MAX));
        let outlet = outlets.get("s2").unwrap();
        outlets.detach("s2", "main", MARKER, Duration::from_millis(50), || {}).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (s, _) = sink();
        assert_eq!(outlet.attach("session-1", s), Err(MoveError::NotFound));
    }
}
