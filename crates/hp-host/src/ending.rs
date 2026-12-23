//! 断开时锁屏：主控端的连接结束以后，要不要、什么时候锁被控端的屏幕。
//!
//! 设置由主控端连上以后经控制通道给（`Request::LockOnDisconnect`），按公钥记在内存里，只对这一次连接有效。规则：
//!
//! | 怎么结束的 | 做什么 |
//! |---|---|
//! | 主控端先说了要走（`Request::Leaving`） | 马上锁，回答里说清锁上了没有 |
//! | 别的情况（断网、合盖、被强行退出、本机的人点了「断开」） | 等 [`RECONNECT`]，同一台没有重新连上才锁 |
//! | 它的配对被撤销了（回不来了） | 马上锁 |
//! | 会话进程要退出了（服务停止、更新） | 还连着、在等的都不等了，马上锁（[`EndLock::stopping`]） |
//! | 没设过、设的是不锁 | 什么也不做；**桌面刚从远程桌面接过来时，没设过的按「要锁」办**（见下） |
//! | 该锁的那一刻还有别的主控端连着 | 不锁，以后也不补 |
//!
//! **桌面刚从远程桌面接到屏幕上时**（服务说还在等，[`EndLock::unattended`]）：主控端连上来以后要过一会儿（第一帧之后）才设
//! 锁不锁，中间断线的话没有人管。所以这段时间里没设过就断开的按「要锁」办；有一台设过了，这段时间就结束
//! （[`EndLock::settled`]，服务据此不再计时，见 [`crate::unattended`]），之后只看上面这张表。
//!
//! **同一把公钥可能有几路连接**（断线重连时新旧重叠；两台 Mac 共用一份凭据）：设置按控制连接分开记，任何一路要锁就锁，
//! 一路关不掉另一路设的「锁」。断线后等到它重新连上的，沿用原来的设置，它再发一次就换掉。
//!
//! **为什么不用上游的 `host/ending.rs`**（airhand 自带「断线等 30 秒再锁屏」）：它的开关是整个程序一个，分不开是谁的
//! 设置；它按「会话的流是不是正常收尾」区分主动断开，而 quinn 丢掉一条发送流就会自动收尾，主控端那边自己出错、
//! 放弃这个会话时看起来也是正常收尾，会在自动重连之前就锁掉；它自己开线程睡 30 秒，也喂不进假时钟。
//! 真正锁的那一下仍然用它的 `lock_now`。
//!
//! 这里不碰系统接口、不计时：时刻由调用方给（会话进程每秒调一次 [`EndLock::tick`]），锁屏是注入的函数。

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use airhand_proto::handshake::PublicKey;
use hp_control::{Request, Response, codes};

/// 异常断开以后等同一台主控端重新连上的时间
pub const RECONNECT: Duration = Duration::from_secs(30);

/// 为什么锁（给日志）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// 主控端主动断开
    Left,
    /// 异常断开，等满了没有回来
    Lost,
    /// 主控端的配对被撤销了
    Revoked,
    /// 会话进程要退出了
    Stopping,
    /// 桌面接到屏幕上以后，一直没有主控端连上来
    Unattended,
}

/// 真正锁屏的函数，返回看到锁上了没有。[`Why::Left`] 时要等到有结果（主控端据此决定要不要补发锁屏键），别的不能阻塞很久
/// （会话的任务里会调），返回值不看
pub type LockFn = Box<dyn Fn(Why) -> bool + Send + Sync>;

/// 一台主控端
#[derive(Default)]
struct Controller {
    /// 每条控制连接设的锁不锁
    wishes: HashMap<u64, bool>,
    /// 断线前定下来的，沿用到它再设一次为止
    kept: Option<bool>,
    /// 正在进行的会话。断线重连时新的可能先到、旧的后结束，所以会有不止一个
    live: HashSet<u64>,
    /// 异常断开了，在等它回来：到这个时刻为止。有它的一定要锁
    deadline: Option<Instant>,
    /// 说过要走了，剩下的会话不算连着
    left: bool,
}

impl Controller {
    /// 断开时要不要锁。`unset`：没设过时按哪样办
    fn wants(&self, unset: bool) -> bool {
        if self.kept.is_none() && self.wishes.is_empty() {
            return unset;
        }
        self.kept == Some(true) || self.wishes.values().any(|w| *w)
    }

    fn connected(&self) -> bool {
        !self.live.is_empty() && !self.left
    }

    /// 这一轮结束了：设置作废。还没结束的会话留着，免得同一把公钥的另一路从此设不了
    fn finish(&mut self) {
        *self = Self {
            live: std::mem::take(&mut self.live),
            left: true,
            ..Self::default()
        };
    }
}

#[derive(Default)]
struct State {
    map: HashMap<PublicKey, Controller>,
    /// 桌面刚从远程桌面接到屏幕上，还没有主控端说过断开时锁不锁
    unattended: bool,
    /// 这个会话进程起来以后，有没有主控端说过断开时锁不锁
    settled: bool,
}

impl State {
    /// 有一台该锁了：没有别的主控端连着才锁。锁了以后，还在等的那些也不用等了
    fn fire(&mut self) -> bool {
        if self.map.values().any(Controller::connected) {
            return false;
        }
        self.map.retain(|_, c| {
            c.finish();
            !c.live.is_empty()
        });
        true
    }

    /// 有主控端连着，或者刚断线、在等它回来
    fn attended(&self) -> bool {
        self.map.values().any(|c| c.connected() || c.deadline.is_some())
    }
}

pub struct EndLock {
    state: Mutex<State>,
    allowed: bool,
    lock: LockFn,
}

impl EndLock {
    /// `allowed`：这台电脑允不允许主控端让它锁屏（不允许时拒绝设成「锁」）
    pub fn new(allowed: bool, lock: LockFn) -> Self {
        Self {
            state: Mutex::default(),
            allowed,
            lock,
        }
    }

    /// 会话的主控端确认了握手。同一台在等重连的不等了，设置沿用
    pub fn joined(&self, session_id: u64, key: PublicKey) {
        let mut st = self.state.lock().unwrap();
        let c = st.map.entry(key).or_default();
        c.live.insert(session_id);
        c.deadline = None;
        c.left = false;
    }

    /// 会话结束了。`can_return` 查这台主控端还在不在已配对列表里
    pub fn ended(&self, session_id: u64, now: Instant, can_return: impl Fn(&PublicKey) -> bool) {
        let fire = {
            let mut st = self.state.lock().unwrap();
            let unset = st.unattended;
            // 找不到：没确认过握手
            let Some((key, c)) = st.map.iter_mut().find(|(_, c)| c.live.contains(&session_id)) else {
                return;
            };
            let key = *key;
            c.live.remove(&session_id);
            if !c.live.is_empty() {
                return;
            }
            // 说过要走的（那时已经锁过、或者不用锁）不再管
            let lock = !c.left && c.wants(unset);
            if lock && can_return(&key) {
                c.wishes.clear();
                c.kept = Some(true);
                c.deadline = Some(now + RECONNECT);
                return;
            }
            st.map.remove(&key);
            lock && st.fire()
        };
        if fire {
            (self.lock)(Why::Revoked);
        }
    }

    /// 控制通道来的请求，`conn` 是哪一条控制连接。不归这里管的返回 `None`。[`Request::Leaving`] 会等到锁屏有结果，
    /// 不要在不能阻塞的地方调
    pub fn request(&self, key: &PublicKey, conn: u64, req: &Request) -> Option<Response> {
        match req {
            Request::LockOnDisconnect { lock } => Some(self.set(key, conn, *lock)),
            Request::Leaving => Some(self.leaving(key)),
            _ => None,
        }
    }

    fn set(&self, key: &PublicKey, conn: u64, lock: bool) -> Response {
        if lock && !self.allowed {
            return Response::error(codes::UNAVAILABLE, "这台电脑不允许主控端锁屏");
        }
        let mut guard = self.state.lock().unwrap();
        let st = &mut *guard;
        let Some(c) = st.map.get_mut(key).filter(|c| !c.live.is_empty()) else {
            return Response::error(codes::NO_SESSION, "这台设备没有正在进行的会话");
        };
        c.left = false;
        c.kept = None;
        c.wishes.insert(conn, lock);
        st.settled = true;
        st.unattended = false;
        let text = |lock| if lock { "锁" } else { "不锁" };
        if c.wants(false) == lock {
            log::info!("断开时锁屏：主控端设为{}", text(lock));
        } else {
            log::warn!("断开时锁屏：同一台主控端的另一路连接要求锁，这一路设的{}不生效", text(lock));
        }
        Response::Done
    }

    /// 主控端要走了：它的会话从现在起不算连着（真正结束时 [`EndLock::ended`] 什么也不做）
    fn leaving(&self, key: &PublicKey) -> Response {
        let fire = {
            let mut st = self.state.lock().unwrap();
            let unset = st.unattended;
            // 有记录的不是连着，就是刚断线、还在等它回来：一样算主动断开
            let Some(c) = st.map.get_mut(key) else {
                return Response::error(codes::NO_SESSION, "这台设备没有正在进行的会话");
            };
            let lock = c.wants(unset);
            c.finish();
            if c.live.is_empty() {
                st.map.remove(key);
            }
            lock && st.fire()
        };
        Response::Left {
            locked: fire && (self.lock)(Why::Left),
        }
    }

    /// 定时调：等满了还没回来的，锁屏
    pub fn tick(&self, now: Instant) {
        let fire = {
            let mut st = self.state.lock().unwrap();
            let before = st.map.len();
            st.map.retain(|_, c| c.deadline.is_none_or(|d| now < d));
            st.map.len() != before && st.fire()
        };
        if fire {
            (self.lock)(Why::Lost);
        }
    }

    /// 桌面接到屏幕上以后，有没有主控端连着（或者刚断线、在等它回来）。服务据此先不锁正在用的人
    pub fn attended(&self) -> bool {
        self.state.lock().unwrap().attended()
    }

    /// 有没有主控端说过断开时锁不锁。说过了，服务就不再计时
    pub fn settled(&self) -> bool {
        self.state.lock().unwrap().settled
    }

    /// 服务说：桌面刚接到屏幕上，还在等（`true`）或者不用等了（`false`）。等的时候会话进程要退出就锁屏
    pub fn unattended(&self, waiting: bool) {
        let mut st = self.state.lock().unwrap();
        st.unattended = waiting && !st.settled;
    }

    /// 服务等满了：锁屏。它还没来得及知道的那一刻有人连着、已经说过锁不锁了，就不锁。返回锁了没有
    ///
    /// 不看 `allowed`：那是管主控端能不能让这台电脑锁屏的，这里是这台电脑自己要锁
    pub fn nobody_came(&self) -> bool {
        {
            let st = self.state.lock().unwrap();
            if !st.unattended || st.attended() {
                return false;
            }
        }
        (self.lock)(Why::Unattended);
        true
    }

    /// 会话进程要退出了，之后没有人替它们锁屏：还有要锁的（连着的、在等的）、桌面接过来还没有着落的，就现在锁
    pub fn stopping(&self) {
        let fire = {
            let mut st = self.state.lock().unwrap();
            let waiting = std::mem::take(&mut st.unattended);
            std::mem::take(&mut st.map).values().any(|c| c.wants(false)) || waiting
        };
        if fire {
            (self.lock)(Why::Stopping);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const A: PublicKey = [1; 32];
    const B: PublicKey = [2; 32];

    /// 假的锁屏（记下每次为什么锁）和假时钟
    struct Host {
        end: EndLock,
        locked: Arc<Mutex<Vec<Why>>>,
        t0: Instant,
    }

    impl Host {
        fn new() -> Self {
            Self::with(true)
        }

        fn with(allowed: bool) -> Self {
            let locked: Arc<Mutex<Vec<Why>>> = Arc::default();
            let l = locked.clone();
            Self {
                end: EndLock::new(
                    allowed,
                    Box::new(move |w| {
                        l.lock().unwrap().push(w);
                        true
                    }),
                ),
                locked,
                t0: Instant::now(),
            }
        }

        fn at(&self, secs: u64) -> Instant {
            self.t0 + Duration::from_secs(secs)
        }

        fn set(&self, key: PublicKey, lock: bool) -> Response {
            self.set_from(1, key, lock)
        }

        /// 经第 `conn` 条控制连接设
        fn set_from(&self, conn: u64, key: PublicKey, lock: bool) -> Response {
            self.end.request(&key, conn, &Request::LockOnDisconnect { lock }).unwrap()
        }

        fn connect(&self, id: u64, key: PublicKey, lock: bool) {
            self.end.joined(id, key);
            assert_eq!(self.set(key, lock), Response::Done);
        }

        fn leaving(&self, key: PublicKey) -> Response {
            self.end.request(&key, 1, &Request::Leaving).unwrap()
        }

        /// 会话结束，配对还在
        fn drop_at(&self, id: u64, secs: u64) {
            self.end.ended(id, self.at(secs), |_| true);
        }

        /// 从 `from` 到 `to` 每秒看一次，和会话进程一样
        fn ticks(&self, from: u64, to: u64) {
            for s in from..=to {
                self.end.tick(self.at(s));
            }
        }

        fn locked(&self) -> Vec<Why> {
            self.locked.lock().unwrap().clone()
        }
    }

    const LOCKED: Response = Response::Left { locked: true };
    const NOT_LOCKED: Response = Response::Left { locked: false };

    fn code(r: &Response) -> &str {
        match r {
            Response::Error { code, .. } => code,
            _ => "",
        }
    }

    #[test]
    fn leaving_locks_at_once_and_only_once() {
        let h = Host::new();
        h.connect(1, A, true);
        assert_eq!(h.leaving(A), LOCKED);
        assert_eq!(h.locked(), [Why::Left]);
        // 会话随后真的结束，不再锁一次
        h.drop_at(1, 6);
        h.ticks(6, 60);
        assert_eq!(h.locked(), [Why::Left]);
    }

    #[test]
    fn a_lost_connection_locks_after_thirty_seconds() {
        let h = Host::new();
        h.connect(1, A, true);
        h.ticks(0, 100);
        assert!(h.locked().is_empty(), "连着的时候不锁");
        h.drop_at(1, 100);
        h.ticks(100, 129);
        assert!(h.locked().is_empty());
        h.ticks(130, 200);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    #[test]
    fn reconnecting_in_time_cancels_the_lock_and_keeps_the_setting() {
        let h = Host::new();
        h.connect(1, A, true);
        h.drop_at(1, 0);
        h.ticks(0, 29);
        h.end.joined(2, A);
        h.ticks(29, 100);
        assert!(h.locked().is_empty());
        // 还没来得及再发设置又断了：沿用，从这次断开重新等 30 秒
        h.drop_at(2, 100);
        h.ticks(100, 129);
        assert!(h.locked().is_empty());
        h.ticks(130, 130);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    /// 断线重连时新会话先到，旧会话过一会儿才被发现断了
    #[test]
    fn the_new_session_may_arrive_before_the_old_one_ends() {
        let h = Host::new();
        h.connect(1, A, true);
        h.end.joined(2, A);
        h.drop_at(1, 10);
        h.ticks(10, 100);
        assert!(h.locked().is_empty());
        assert_eq!(h.leaving(A), LOCKED);
        assert_eq!(h.locked(), [Why::Left]);
    }

    /// 旧会话还没被发现断了，主控端就在新会话上主动断开：旧的那个不能算「还连着」
    #[test]
    fn leaving_covers_all_sessions_of_the_same_controller() {
        let h = Host::new();
        h.connect(1, A, true);
        h.end.joined(2, A);
        h.leaving(A);
        assert_eq!(h.locked(), [Why::Left]);
        h.drop_at(2, 3);
        h.drop_at(1, 10);
        h.ticks(3, 60);
        assert_eq!(h.locked(), [Why::Left]);
    }

    #[test]
    fn leaving_while_already_waiting_locks_at_once() {
        let h = Host::new();
        h.connect(1, A, true);
        h.drop_at(1, 0);
        h.leaving(A);
        assert_eq!(h.locked(), [Why::Left]);
        h.ticks(2, 60);
        assert_eq!(h.locked(), [Why::Left]);
    }

    /// 设的是不锁、或者从来没设过（旧版主控端）：什么也不做
    #[test]
    fn off_or_never_set_does_nothing() {
        let h = Host::new();
        h.connect(1, A, false);
        assert_eq!(h.leaving(A), NOT_LOCKED);
        h.drop_at(1, 1);
        h.connect(2, A, false);
        h.drop_at(2, 2);
        h.end.joined(3, B);
        h.drop_at(3, 3);
        h.end.joined(4, B);
        h.end.ended(4, h.at(4), |_| false);
        h.end.joined(5, B);
        h.end.stopping();
        h.ticks(0, 100);
        assert!(h.locked().is_empty());
    }

    /// 连着的时候可以改，以最后一次为准；一次连接结束以后设置不留给下一次
    #[test]
    fn the_last_setting_wins_and_does_not_outlive_the_connection() {
        let h = Host::new();
        h.connect(1, A, true);
        h.set(A, false);
        h.drop_at(1, 0);
        h.ticks(0, 60);
        assert!(h.locked().is_empty());
        h.connect(2, A, true);
        h.leaving(A);
        assert_eq!(h.locked().len(), 1);
        h.end.joined(3, A);
        h.drop_at(3, 70);
        h.ticks(70, 200);
        assert_eq!(h.locked().len(), 1);
    }

    #[test]
    fn another_connected_controller_prevents_the_lock() {
        let h = Host::new();
        h.connect(1, A, true);
        h.connect(2, B, false);
        assert_eq!(h.leaving(A), NOT_LOCKED, "如实说没锁");
        h.connect(3, A, true);
        h.drop_at(3, 1);
        h.ticks(1, 60);
        assert!(h.locked().is_empty());
        // 最后走的那台设的是不锁：不补前面那台的
        h.leaving(B);
        h.ticks(61, 200);
        assert!(h.locked().is_empty());
    }

    /// 一台断线在等，另一台中途来过又走了：到时候没有人连着，照样锁
    #[test]
    fn a_visitor_during_the_wait_does_not_cancel_it() {
        let h = Host::new();
        h.connect(1, A, true);
        h.drop_at(1, 0);
        h.end.joined(2, B);
        h.drop_at(2, 20);
        h.ticks(0, 60);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    /// 两台先后断线：第一台到时间就锁，第二台不再锁一次
    #[test]
    fn two_lost_controllers_lock_once() {
        let h = Host::new();
        h.connect(1, A, true);
        h.connect(2, B, true);
        h.drop_at(1, 0);
        h.drop_at(2, 10);
        h.ticks(0, 100);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    /// 撤销了配对就回不来了，不等
    #[test]
    fn a_revoked_controller_is_not_waited_for() {
        let h = Host::new();
        h.connect(1, A, true);
        h.end.ended(1, h.t0, |k| *k != A);
        assert_eq!(h.locked(), [Why::Revoked]);
        let h = Host::new();
        h.connect(1, A, true);
        h.connect(2, B, true);
        h.end.ended(1, h.t0, |k| *k != A);
        assert!(h.locked().is_empty(), "别的主控端还连着");
    }

    #[test]
    fn stopping_locks_for_connected_and_waiting_controllers() {
        let h = Host::new();
        h.connect(1, A, true);
        h.end.stopping();
        assert_eq!(h.locked(), [Why::Stopping]);
        h.drop_at(1, 1);
        h.ticks(1, 60);
        h.end.stopping();
        assert_eq!(h.locked().len(), 1);
        let h = Host::new();
        h.connect(1, A, true);
        h.drop_at(1, 0);
        h.end.stopping();
        assert_eq!(h.locked(), [Why::Stopping]);
    }

    /// 只有正在连着的主控端能设，只影响自己那一路
    #[test]
    fn only_a_connected_controller_can_set_and_only_for_itself() {
        let h = Host::new();
        assert_eq!(code(&h.set(A, true)), codes::NO_SESSION);
        assert_eq!(code(&h.leaving(A)), codes::NO_SESSION);
        h.connect(1, A, false);
        assert_eq!(code(&h.set(B, true)), codes::NO_SESSION);
        assert_eq!(code(&h.leaving(B)), codes::NO_SESSION);
        h.drop_at(1, 0);
        h.ticks(0, 60);
        assert!(h.locked().is_empty());
    }

    #[test]
    fn a_host_that_forbids_locking_refuses_the_setting() {
        let h = Host::with(false);
        h.end.joined(1, A);
        assert_eq!(code(&h.set(A, true)), codes::UNAVAILABLE);
        assert_eq!(h.set(A, false), Response::Done);
        h.leaving(A);
        assert!(h.locked().is_empty());
    }

    /// 桌面接过来以后没有人来：服务说到时候了就锁，只按服务说的次数锁
    #[test]
    fn nobody_came_after_a_takeover() {
        // 不允许主控端锁屏的电脑也一样锁
        for allowed in [true, false] {
            let h = Host::with(allowed);
            h.end.unattended(true);
            h.ticks(0, 500);
            assert!(h.locked().is_empty(), "计时在服务里，这里不自己锁");
            assert!(h.end.nobody_came());
            assert_eq!(h.locked(), [Why::Unattended]);
        }
    }

    /// 有主控端说过锁不锁：服务那边的计时不再起作用，之后断开由这里的规则管
    #[test]
    fn once_settled_only_the_controllers_setting_counts() {
        let h = Host::new();
        h.end.unattended(true);
        assert!(!h.end.attended() && !h.end.settled());
        h.connect(1, A, true);
        assert!(h.end.attended() && h.end.settled());
        assert!(!h.end.nobody_came(), "服务还没知道有人连上了");
        h.drop_at(1, 10);
        // 断开了也算说过
        assert!(!h.end.nobody_came());
        h.end.unattended(true);
        h.ticks(10, 39);
        assert!(h.locked().is_empty());
        h.ticks(40, 200);
        assert_eq!(h.locked(), [Why::Lost]);
        h.end.stopping();
        assert_eq!(h.locked(), [Why::Lost]);

        // 设的是不锁：照它的设置，不锁
        let h = Host::new();
        h.end.unattended(true);
        h.connect(1, A, false);
        assert_eq!(h.leaving(A), NOT_LOCKED);
        assert!(!h.end.nobody_came());
        h.end.stopping();
        h.ticks(0, 200);
        assert!(h.locked().is_empty());
    }

    /// 桌面接过来以后，连上了还没说锁不锁就断开的，按要锁办；平时不经交接的不受影响
    #[test]
    fn leaving_before_saying_anything_locks_only_after_a_takeover() {
        for (takeover, want) in [(true, vec![Why::Lost]), (false, vec![])] {
            let h = Host::new();
            h.end.unattended(takeover);
            h.end.joined(1, A);
            assert!(h.end.attended() && !h.end.settled());
            assert!(!h.end.nobody_came(), "有人在用，不锁");
            h.drop_at(1, 10);
            assert_eq!(h.end.attended(), takeover, "等它回来的时候也算有人");
            h.ticks(10, 39);
            assert!(h.locked().is_empty());
            h.ticks(40, 200);
            assert_eq!(h.locked(), want);
        }
        // 回来了、说了不锁：照它说的
        let h = Host::new();
        h.end.unattended(true);
        h.end.joined(1, A);
        h.drop_at(1, 0);
        h.connect(2, A, false);
        h.drop_at(2, 20);
        h.ticks(20, 200);
        assert!(h.locked().is_empty());
        // 回来了、又没说就断了
        let h = Host::new();
        h.end.unattended(true);
        h.end.joined(1, A);
        h.drop_at(1, 0);
        h.end.joined(2, A);
        h.drop_at(2, 20);
        h.ticks(20, 200);
        assert_eq!(h.locked(), [Why::Lost]);
        // 主动断开、配对被撤销：马上锁
        let h = Host::new();
        h.end.unattended(true);
        h.end.joined(1, A);
        assert_eq!(h.leaving(A), LOCKED);
        let h = Host::new();
        h.end.unattended(true);
        h.end.joined(1, A);
        h.end.ended(1, h.t0, |_| false);
        assert_eq!(h.locked(), [Why::Revoked]);
    }

    /// 不允许主控端让它锁屏的电脑：设「锁」被拒绝不算说过，断开时照样按要锁办
    #[test]
    fn a_refused_setting_does_not_settle_it() {
        let h = Host::with(false);
        h.end.unattended(true);
        h.end.joined(1, A);
        assert_eq!(code(&h.set(A, true)), codes::UNAVAILABLE);
        assert!(!h.end.settled());
        h.drop_at(1, 0);
        h.ticks(0, 30);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    /// 服务不等了（桌面离开了屏幕）：回到平时的规则
    #[test]
    fn when_the_service_stops_waiting_the_usual_rules_apply() {
        let h = Host::new();
        h.end.unattended(true);
        h.end.joined(1, A);
        h.end.unattended(false);
        h.drop_at(1, 0);
        h.ticks(0, 60);
        assert!(!h.end.nobody_came());
        assert!(h.locked().is_empty());
    }

    /// 同一把公钥有几路连接：任何一路要锁就锁，另一路关不掉
    #[test]
    fn any_connection_of_the_same_key_can_demand_the_lock() {
        // 另一条控制连接设「不锁」，不管它自己有没有会话
        for second in [None, Some(2)] {
            let h = Host::new();
            h.connect(1, A, true);
            if let Some(id) = second {
                h.end.joined(id, A);
            }
            assert_eq!(h.set_from(2, A, false), Response::Done);
            h.drop_at(1, 0);
            if let Some(id) = second {
                h.drop_at(id, 0);
            }
            h.ticks(0, 60);
            assert_eq!(h.locked(), [Why::Lost]);
        }
        // 反过来，后来的一路要锁也算
        let h = Host::new();
        h.connect(1, A, false);
        h.set_from(2, A, true);
        assert_eq!(h.leaving(A), LOCKED);
        // 自己那一路可以改主意
        let h = Host::new();
        h.connect(1, A, true);
        h.set_from(1, A, false);
        assert_eq!(h.leaving(A), NOT_LOCKED);
        // 断线后重新连上，换了一条控制连接：以新设的为准
        let h = Host::new();
        h.connect(1, A, true);
        h.drop_at(1, 0);
        h.end.joined(2, A);
        h.set_from(2, A, false);
        h.drop_at(2, 10);
        h.ticks(0, 100);
        assert!(h.locked().is_empty());
    }

    /// 另一路抢先说「要走了」，不会让还连着的这一路从此设不了
    #[test]
    fn leaving_on_one_connection_does_not_disable_the_other() {
        let h = Host::new();
        h.end.joined(1, A);
        assert_eq!(h.leaving(A), NOT_LOCKED);
        assert_eq!(h.set(A, true), Response::Done);
        h.drop_at(1, 0);
        h.ticks(0, 60);
        assert_eq!(h.locked(), [Why::Lost]);
    }

    /// 锁屏没有成功：如实说没锁，主控端会补发锁屏键
    #[test]
    fn a_failed_lock_is_not_reported_as_locked() {
        let end = EndLock::new(true, Box::new(|_| false));
        end.joined(1, A);
        end.request(&A, 1, &Request::LockOnDisconnect { lock: true });
        assert_eq!(end.request(&A, 1, &Request::Leaving), Some(NOT_LOCKED));
    }

    /// 还在等的时候会话进程要退出（服务停止、崩溃）：马上锁。服务说不用等了就不锁
    #[test]
    fn stopping_while_nobody_has_come() {
        let h = Host::new();
        h.end.unattended(true);
        h.end.stopping();
        h.end.stopping();
        assert_eq!(h.locked(), [Why::Stopping]);
        let h = Host::new();
        h.end.unattended(true);
        h.end.unattended(false);
        h.end.stopping();
        assert!(h.locked().is_empty());
    }

    #[test]
    fn other_requests_and_unknown_sessions_are_ignored() {
        let h = Host::new();
        assert_eq!(h.end.request(&A, 1, &Request::Displays), None);
        h.drop_at(99, 0);
        h.ticks(0, 60);
        assert!(h.locked().is_empty());
    }
}
