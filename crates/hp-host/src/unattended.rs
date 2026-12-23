//! 接管之后没有人来的兜底：把远程桌面会话接到屏幕上（见 [`crate::handover`]）以后，屏幕上是没锁的桌面。主控端本该马上连
//! 高性能模式，要是它恰好断网、崩溃了，没有人会来锁屏。这里负责等，等不到就锁，锁不上就让系统把这个会话从屏幕上断开。
//!
//! | 接管之后 | 做什么 |
//! |---|---|
//! | 有主控端连上来、并且说过断开时锁不锁（[`Unattended::settled`]） | 结束，之后归「断开时锁屏」（[`crate::EndLock`]）管 |
//! | 有主控端连上来、还没说（[`Seen::held`]） | 先不锁，接着看；它断开了按「要锁」办（见 `EndLock`），这里也不撤 |
//! | [`WAIT`] 内没有人连上来 | 让会话进程锁屏；[`RETRY`] 后看着还没锁上就再来，最多 [`ATTEMPTS`] 次 |
//! | 发起交接的那条连接在回答之前断了 | 时间缩短到 [`HURRY`] |
//! | 到了时间，会话进程 [`AGENT_LIMIT`] 都没起好；或者锁了几次都没锁上 | **退路**：服务直接断开这个会话（[`Step::Disconnect`]），只做一次 |
//! | 那个桌面不在屏幕上了（被远程桌面接走、切换用户、注销），连续 [`SETTLE`] | 结束，不锁 |
//! | 屏幕上已经锁着 | 不理会，到时间照样锁一次：系统刚切换会话时给的标志可能是旧的，多锁一次没有坏处 |
//! | 会话进程重启 | 接着原来的计时 |
//! | 服务停止 | 等接管那一步返回，然后马上断开这个会话（[`Unattended::stopping`]） |
//!
//! **为什么要有退路**：锁屏只能由会话进程执行（`LockWorkStation` 锁的是调用者所在的会话）。它起不来、锁不上时，服务自己能做
//! 的是 `WTSDisconnectSession`：屏幕回到登录界面，程序都还在，重新登录要密码，效果和锁屏一样。
//!
//! **状态放在服务里**：会话进程随屏幕上的会话切换而重启，接管本身就会让它重启一次。服务自己崩溃时，靠状态目录里的标记
//! 接着办（[`crate::pending`]）。
//!
//! 这里不碰系统接口、不计时：服务每半秒左右调一次 [`Unattended::tick`]，时刻和看到的情况由它给。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 桌面出现在屏幕上以后，等主控端连上来的时间。正常几秒就连上；会话进程迟迟没起好时，主控端最晚在接管后约 30 秒收到
/// 回答再去连，60 秒还给它留了一半。再长，没锁的桌面就在屏幕上多亮一会儿
pub const WAIT: Duration = Duration::from_secs(60);
/// 发起交接的那条连接断了（使用者取消了、断网了）以后只等这么久：多半没有人会来了。留 10 秒而不是马上锁，是因为主控端取消
/// 之后可能照旧去连高性能（退回老流程），正常几秒就连上
pub const HURRY: Duration = Duration::from_secs(10);
/// 连续这么久都不在屏幕上、都看到锁着，才当真：刚切换会话的那一下，系统给的会话号和锁定标志可能还在变
pub const SETTLE: Duration = Duration::from_secs(3);
/// 让会话进程锁屏以后，过这么久还没看到锁上就再来一次
pub const RETRY: Duration = Duration::from_secs(5);
pub const ATTEMPTS: u32 = 3;
/// 到了时间，会话进程没起好的，最多再等这么久。它正常一两秒就起好；第一次没起来时服务 1 秒、2 秒后各再试一次，也赶得上
pub const AGENT_LIMIT: Duration = Duration::from_secs(10);
/// 断开会话以后，过这么久它还在屏幕上，当作没断开
pub const CONFIRM: Duration = Duration::from_secs(10);
/// 服务停止时，最多等接管那一步（`WTSConnectSessionW`，有人反映要约 30 秒）这么久。Windows 的服务管理界面最多等 125 秒
pub const STOP_LIMIT: Duration = Duration::from_secs(60);
/// 服务停止时，接管那一步返回以后，最多等桌面出现在屏幕上这么久
pub const ARRIVE: Duration = Duration::from_secs(3);

/// 服务看到的情况
#[derive(Debug, Clone, Copy)]
pub struct Seen {
    /// 屏幕上的会话号，正在切换时是 `None`
    pub console: Option<u32>,
    /// 屏幕上的会话锁着没有，读不到是 `None`
    pub locked: Option<bool>,
    /// 起好了的会话进程在哪个会话里
    pub agent: Option<u32>,
    /// 那个会话进程里有主控端连着（或者刚断线、`EndLock` 正在等它回来），还没说过断开时锁不锁
    pub held: bool,
}

/// 为什么不等了
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cancel {
    /// 桌面不在屏幕上了
    LeftScreen,
    /// 一直没有接过来（接管失败）
    NeverArrived,
}

/// 为什么走退路
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fallback {
    /// 会话进程一直没起好
    NoAgent,
    /// 会话进程锁了 [`ATTEMPTS`] 次都没看到锁上
    NotLocked,
}

/// 看过一次之后要做的事
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Nothing,
    /// 桌面出现在屏幕上了，开始计时
    Started,
    /// 发起交接的那条连接断了，时间缩短了
    Hurried,
    /// 不用锁，结束
    Cancelled(Cancel),
    /// 让会话进程锁屏（第几次）
    Lock(u32),
    /// 看到锁上了，结束
    Locked,
    /// 服务直接断开这个会话。只会有一次
    Disconnect(Fallback),
    /// 断开以后它离开屏幕了，结束
    Disconnected,
    /// 断开了也没用，它还在屏幕上，结束
    Failed,
}

/// 服务停止时要做的事（[`Unattended::stopping`]）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AtStop {
    /// 没有要管的
    Idle,
    /// 接管还没返回，或者桌面可能马上就到：过一会儿再问
    Wait,
    /// 桌面在屏幕上，现在就断开这个会话
    Disconnect(u32),
    /// 桌面不在屏幕上，不用锁
    Elsewhere,
    /// 等到头了还说不准（接管没有返回、屏幕还在切换）：标记留着，服务下次启动时接着办
    Unsure,
}

struct Watch {
    session: u32,
    /// 接管那一步返回的时刻，还没返回是 `None`
    returned: Option<Instant>,
    /// 第一次看到桌面在屏幕上的时刻，从它开始计时
    arrived: Option<Instant>,
    /// 等多久
    wait: Duration,
    /// 发起交接的那条连接断了没有（由处理请求的那一头设），和第一次看到它断了的时刻
    gone: Arc<AtomicBool>,
    hurried: Option<Instant>,
    away_since: Option<Instant>,
    /// 让会话进程锁过以后，从什么时候起一直看着是锁着的
    locked_since: Option<Instant>,
    /// 到了时间以后，第一次看到会话进程没起好的时刻。它时有时无的也从第一次算起
    missing_since: Option<Instant>,
    /// 让会话进程锁过几次、最近一次的时刻
    asked: Option<(u32, Instant)>,
    /// 走退路的时刻
    fallback: Option<Instant>,
}

impl Watch {
    fn new(session: u32, gone: Arc<AtomicBool>) -> Self {
        Self {
            session,
            returned: None,
            arrived: None,
            wait: WAIT,
            gone,
            hurried: None,
            away_since: None,
            locked_since: None,
            missing_since: None,
            asked: None,
            fallback: None,
        }
    }
}

#[derive(Default)]
struct State {
    watch: Option<Watch>,
    closed: bool,
}

#[derive(Default)]
pub struct Unattended(Mutex<State>);

impl Unattended {
    /// 马上要把 `session` 接到屏幕上了。要在接管之前调：接管那一步可能很慢、可能报错却其实接过去了，都要有人看着。
    /// `gone` 由调用方在「发请求的那条连接断了」时设成真。返回 `false` 是服务正在停止，不能再接
    #[must_use]
    pub fn begin(&self, session: u32, gone: Arc<AtomicBool>) -> bool {
        let mut st = self.0.lock().unwrap();
        if st.closed {
            return false;
        }
        st.watch = Some(Watch::new(session, gone));
        true
    }

    /// 接管那一步返回了（成功失败都算）。在这之前不会断定「没有接过来」
    pub fn connect_returned(&self, session: u32, now: Instant) {
        if let Some(w) = self.0.lock().unwrap().watch.as_mut().filter(|w| w.session == session) {
            w.returned = Some(now);
        }
    }

    /// 服务重新启动时，上次没办完的接着办（见 [`crate::pending`]）：桌面已经在屏幕上了，不再给时间，会话进程起好就锁
    pub fn resume(&self, session: u32, now: Instant) {
        self.0.lock().unwrap().watch = Some(Watch {
            returned: Some(now),
            arrived: Some(now),
            wait: Duration::ZERO,
            ..Watch::new(session, Arc::default())
        });
    }

    /// `session` 里的会话进程报告：有主控端连上来，并且说过断开时锁不锁了。返回是否因此结束了
    pub fn settled(&self, session: u32) -> bool {
        self.forget(session)
    }

    /// 不看着 `session` 了
    pub fn forget(&self, session: u32) -> bool {
        self.0.lock().unwrap().watch.take_if(|w| w.session == session).is_some()
    }

    /// 是不是还在看着 `session`（启动会话进程时告诉它）
    pub fn waiting(&self, session: u32) -> bool {
        self.watching() == Some(session)
    }

    /// 正在看着哪个会话
    pub fn watching(&self) -> Option<u32> {
        self.0.lock().unwrap().watch.as_ref().map(|w| w.session)
    }

    /// 服务要停止了：不再接受新的接管。之后反复问 [`Unattended::stopping`]
    pub fn close(&self) {
        self.0.lock().unwrap().closed = true;
    }

    /// 服务停止时该做什么。`began` 是开始停止的时刻
    pub fn stopping(&self, began: Instant, now: Instant, console: Option<u32>) -> AtStop {
        let st = self.0.lock().unwrap();
        let Some(w) = &st.watch else {
            return AtStop::Idle;
        };
        let on_screen = console == Some(w.session);
        match w.returned {
            // 接管到一半去断开它，结果说不准：先等它返回
            None if now.saturating_duration_since(began) < STOP_LIMIT => AtStop::Wait,
            _ if on_screen => AtStop::Disconnect(w.session),
            None => AtStop::Unsure,
            Some(at) if now.saturating_duration_since(at.max(began)) < ARRIVE => AtStop::Wait,
            Some(_) if console.is_none() => AtStop::Unsure,
            Some(_) => AtStop::Elsewhere,
        }
    }

    /// 定时调
    pub fn tick(&self, now: Instant, seen: Seen) -> Step {
        let mut st = self.0.lock().unwrap();
        let Some(w) = st.watch.as_mut() else {
            return Step::Nothing;
        };
        let step = w.look(now, seen);
        if matches!(step, Step::Cancelled(_) | Step::Locked | Step::Disconnected | Step::Failed) {
            st.watch = None;
        }
        step
    }
}

impl Watch {
    fn look(&mut self, now: Instant, seen: Seen) -> Step {
        let since = |t: Instant| now.saturating_duration_since(t);
        if seen.console != Some(self.session) {
            self.locked_since = None;
            return match (self.arrived, seen.console) {
                (None, _) if self.returned.is_some_and(|t| since(t) >= WAIT) => Step::Cancelled(Cancel::NeverArrived),
                (Some(_), Some(_)) if since(*self.away_since.get_or_insert(now)) >= SETTLE => match self.fallback {
                    Some(_) => Step::Disconnected,
                    None => Step::Cancelled(Cancel::LeftScreen),
                },
                // 还没接过来、屏幕正在切换、刚离开屏幕：下一次再看
                _ => Step::Nothing,
            };
        }
        self.away_since = None;
        let Some(arrived) = self.arrived else {
            self.arrived = Some(now);
            return Step::Started;
        };
        if self.hurried.is_none() && self.gone.load(Ordering::Acquire) {
            self.hurried = Some(now);
            return Step::Hurried;
        }

        // 锁过以后才看锁定标志：没锁过就看到锁着，可能是旧的标志
        if self.asked.is_some() || self.fallback.is_some() {
            if seen.locked != Some(true) {
                self.locked_since = None;
            } else if since(*self.locked_since.get_or_insert(now)) >= SETTLE {
                return Step::Locked;
            } else {
                return Step::Nothing;
            }
        }
        if let Some(at) = self.fallback {
            return if since(at) >= CONFIRM { Step::Failed } else { Step::Nothing };
        }

        let due = match self.hurried {
            Some(t) => (arrived + self.wait).min(t + HURRY),
            None => arrived + self.wait,
        };
        if seen.held {
            self.missing_since = None;
            return Step::Nothing;
        }
        if now < due {
            return Step::Nothing;
        }
        if seen.agent != Some(self.session) {
            if since(*self.missing_since.get_or_insert(now)) < AGENT_LIMIT {
                return Step::Nothing;
            }
            self.fallback = Some(now);
            return Step::Disconnect(Fallback::NoAgent);
        }
        let count = match self.asked {
            Some((_, at)) if since(at) < RETRY => return Step::Nothing,
            Some((ATTEMPTS, _)) => {
                self.fallback = Some(now);
                return Step::Disconnect(Fallback::NotLocked);
            }
            Some((n, _)) => n,
            None => 0,
        };
        self.asked = Some((count + 1, now));
        Step::Lock(count + 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 接过来的会话、原来在屏幕上的登录界面
    const DESK: u32 = 1;
    const LOGIN: u32 = 2;
    const OK: Seen = Seen { console: Some(DESK), locked: Some(false), agent: Some(DESK), held: false };
    const BEFORE: Seen = Seen { console: Some(LOGIN), agent: Some(LOGIN), ..OK };
    const LOCKED: Seen = Seen { locked: Some(true), ..OK };
    const NO_AGENT: Seen = Seen { agent: None, ..OK };
    const HELD: Seen = Seen { held: true, ..OK };

    /// 假时钟：每秒看一次，记下每一步是第几秒
    struct Service {
        un: Unattended,
        gone: Arc<AtomicBool>,
        t0: Instant,
        steps: Vec<(u64, Step)>,
    }

    impl Service {
        /// 第 0 秒开始接管，那一步马上返回
        fn new() -> Self {
            let s = Self::connecting();
            s.un.connect_returned(DESK, s.t0);
            s
        }
        /// 第 0 秒开始接管，那一步还没返回
        fn connecting() -> Self {
            let s = Self { un: Unattended::default(), gone: Arc::default(), t0: Instant::now(), steps: vec![] };
            assert!(s.un.begin(DESK, s.gone.clone()));
            s
        }
        fn at(&self, secs: u64) -> Instant {
            self.t0 + Duration::from_secs(secs)
        }
        fn run(&mut self, from: u64, to: u64, seen: Seen) {
            for s in from..=to {
                let step = self.un.tick(self.at(s), seen);
                if step != Step::Nothing {
                    self.steps.push((s, step));
                }
            }
        }
        fn last(&self) -> (u64, Step) {
            *self.steps.last().unwrap()
        }
    }

    #[test]
    fn nobody_comes_so_it_locks() {
        let mut s = Service::new();
        s.run(0, 1, BEFORE);
        s.run(2, 3, Seen { console: None, ..OK });
        s.run(4, 63, OK);
        assert_eq!(s.steps, [(4, Step::Started)]);
        // 从桌面出现在屏幕上算起 60 秒；锁着连续 3 秒才算锁上了
        s.run(64, 65, OK);
        s.run(66, 200, LOCKED);
        assert_eq!(s.steps, [(4, Step::Started), (64, Step::Lock(1)), (69, Step::Locked)]);
        assert_eq!(s.un.watching(), None);
    }

    #[test]
    fn a_controller_that_said_what_it_wants_ends_the_wait() {
        let mut s = Service::new();
        s.run(0, 59, OK);
        assert!(!s.un.settled(LOGIN), "别的会话里的不算");
        assert!(s.un.waiting(DESK) && !s.un.waiting(LOGIN));
        assert!(s.un.settled(DESK));
        assert!(!s.un.settled(DESK), "只结束一次");
        // 它后来断开了也不归这里管（见 ending.rs 的测试）
        s.run(60, 500, OK);
        assert_eq!(s.steps, [(0, Step::Started)]);
        assert!(!s.un.waiting(DESK));
    }

    /// 连上了但还没说锁不锁：不锁正在用的人，也不撤；它走了、过了时间就锁
    #[test]
    fn a_controller_that_has_not_said_yet_only_holds_it() {
        let mut s = Service::new();
        s.run(0, 20, OK);
        s.run(21, 300, HELD);
        assert_eq!(s.steps, [(0, Step::Started)]);
        assert!(s.un.waiting(DESK));
        s.run(301, 301, OK);
        assert_eq!(s.last(), (301, Step::Lock(1)));
        // 没到时间就走了：到时间照样锁
        let mut s = Service::new();
        s.run(0, 5, HELD);
        s.run(6, 60, OK);
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1))]);
        // 连着的时候会话进程崩溃、马上又起来：不因为以前缺过就直接走退路
        let mut s = Service::new();
        s.run(0, 60, HELD);
        s.run(61, 62, NO_AGENT);
        s.run(63, 100, HELD);
        s.run(101, 110, NO_AGENT);
        s.run(111, 111, NO_AGENT);
        assert_eq!(s.steps, [(0, Step::Started), (111, Step::Disconnect(Fallback::NoAgent))]);
    }

    /// 和会话进程里的 `EndLock` 连起来：说过锁不锁以后只剩它管，断开后只锁一次；没说过就断开的两边都会锁
    #[test]
    fn hands_over_to_the_end_lock() {
        use crate::{EndLock, Why};
        use hp_control::Request;
        let locked: Arc<Mutex<Vec<Why>>> = Arc::default();
        // 会话进程启动时，服务告诉它还在不在等
        let agent = |un: &Unattended| {
            let l = locked.clone();
            let end = EndLock::new(
                true,
                Box::new(move |w| {
                    l.lock().unwrap().push(w);
                    true
                }),
            );
            end.unattended(un.waiting(DESK));
            end
        };
        let key = [1; 32];
        let mut s = Service::new();
        s.run(0, 10, OK);
        drop(agent(&s.un));
        let end = agent(&s.un);
        s.run(11, 20, OK);
        end.joined(1, key);
        assert!(end.attended() && !end.settled(), "光连上不算");
        end.request(&key, 7, &Request::LockOnDisconnect { lock: true });
        assert!(end.settled() && s.un.settled(DESK));
        end.ended(1, s.at(25), |_| true);
        for t in 21..=300 {
            s.run(t, t, OK);
            end.tick(s.at(t));
        }
        end.stopping();
        assert_eq!(s.steps, [(0, Step::Started)]);
        assert_eq!(*locked.lock().unwrap(), [Why::Lost]);

        // 连上了、还没说就断了：30 秒后会话进程锁；服务也没有撤，到时间再锁一次
        locked.lock().unwrap().clear();
        let mut s = Service::new();
        let end = agent(&s.un);
        for t in 0..=60 {
            match t {
                3 => end.joined(1, key),
                5 => end.ended(1, s.at(5), |_| true),
                _ => {}
            }
            end.tick(s.at(t));
            assert_eq!(locked.lock().unwrap().is_empty(), t < 35, "第 {t} 秒");
            s.run(t, t, Seen { held: end.attended(), ..OK });
        }
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1))]);
        assert!(end.nobody_came());
        assert_eq!(*locked.lock().unwrap(), [Why::Lost, Why::Unattended]);

        // 没有人来、会话进程要退出：它自己先锁
        let s = Service::new();
        agent(&s.un).stopping();
        assert_eq!(locked.lock().unwrap().last(), Some(&Why::Stopping));
    }

    #[test]
    fn a_desktop_that_left_the_screen_is_not_locked() {
        for at in [10, 60, 62] {
            let mut s = Service::new();
            s.run(0, at - 1, OK);
            s.run(at, 300, Seen { console: Some(3), ..OK });
            // 后来又回到屏幕上（自己输密码登录的），也不锁
            s.run(301, 500, OK);
            assert_eq!(s.last(), (at + 3, Step::Cancelled(Cancel::LeftScreen)));
        }
        // 只闪了一下又回来了：接着等，不会因此漏锁
        let mut s = Service::new();
        s.run(0, 5, OK);
        s.run(6, 7, Seen { console: Some(LOGIN), ..OK });
        s.run(8, 60, OK);
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1))]);
        // 屏幕正在切换的那一刻：先不下结论，也不锁
        let mut s = Service::new();
        s.run(0, 50, OK);
        s.run(51, 70, Seen { console: None, ..OK });
        assert_eq!(s.steps, [(0, Step::Started)]);
        s.run(71, 71, OK);
        assert_eq!(s.last(), (71, Step::Lock(1)));
    }

    /// 看着已经锁着：不取消，到时间照样锁一次。锁过以后看到的才算数，而且要连续几秒
    #[test]
    fn an_already_locked_desktop_is_locked_anyway() {
        let mut s = Service::new();
        s.run(0, 300, LOCKED);
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1)), (64, Step::Locked)]);
        // 到时间之前标志是锁着，其实没锁
        let mut s = Service::new();
        s.run(0, 60, LOCKED);
        s.run(61, 65, OK);
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1)), (65, Step::Lock(2))]);
        // 锁过以后标志闪了一下：不算锁上
        s.run(66, 67, LOCKED);
        s.run(68, 70, OK);
        assert_eq!(s.last(), (70, Step::Lock(3)));
    }

    /// 会话进程重启：计时不丢、不重新开始；到时候没起好就等它一会儿
    #[test]
    fn restarting_the_agent_keeps_the_timer() {
        let mut s = Service::new();
        s.run(0, 20, OK);
        s.run(21, 40, NO_AGENT);
        assert!(s.un.waiting(DESK), "新起的会话进程要知道还没有人来");
        s.run(41, 60, OK);
        assert_eq!(s.steps, [(0, Step::Started), (60, Step::Lock(1))]);

        let mut s = Service::new();
        s.run(0, 50, OK);
        s.run(51, 64, NO_AGENT);
        s.run(65, 68, Seen { agent: Some(LOGIN), ..OK });
        s.run(69, 69, OK);
        assert_eq!(s.steps, [(0, Step::Started), (69, Step::Lock(1))]);
    }

    /// 会话进程起不来：到时间再过 10 秒走退路，只走一次；之后又起来了也不再锁
    #[test]
    fn without_an_agent_the_service_disconnects_the_session() {
        for agent in [None, Some(LOGIN)] {
            let mut s = Service::new();
            s.run(0, 70, Seen { agent, ..OK });
            assert_eq!(s.steps, [(0, Step::Started), (70, Step::Disconnect(Fallback::NoAgent))]);
            s.run(71, 72, OK);
            s.run(73, 300, Seen { console: Some(5), ..OK });
            assert_eq!(s.steps[2..], [(76, Step::Disconnected)]);
        }
        // 时有时无：上限从第一次缺的时候算起，拖不住
        let mut s = Service::new();
        s.run(0, 60, NO_AGENT);
        s.run(61, 61, OK);
        s.run(62, 70, NO_AGENT);
        assert_eq!(s.steps, [(0, Step::Started), (61, Step::Lock(1)), (70, Step::Disconnect(Fallback::NoAgent))]);
    }

    /// 锁了几次都没锁上（读不到锁定标志的也算）：走退路，只走一次；断开了还在屏幕上就报失败
    #[test]
    fn when_locking_fails_the_service_disconnects_the_session() {
        for locked in [Some(false), None] {
            let mut s = Service::new();
            s.run(0, 300, Seen { locked, ..OK });
            let want = [
                (0, Step::Started),
                (60, Step::Lock(1)),
                (65, Step::Lock(2)),
                (70, Step::Lock(3)),
                (75, Step::Disconnect(Fallback::NotLocked)),
                (85, Step::Failed),
            ];
            assert_eq!(s.steps, want);
            assert_eq!(s.un.watching(), None);
        }
        // 退路之后看到锁上了，也行
        let mut s = Service::new();
        s.run(0, 75, OK);
        s.run(76, 100, LOCKED);
        assert_eq!(s.last(), (79, Step::Locked));
    }

    /// 接管报了错又确实没接过来：到时间就算了，之后本人登录进来不会被锁
    #[test]
    fn a_takeover_that_never_arrives_is_dropped() {
        let mut s = Service::new();
        s.run(0, 100, BEFORE);
        s.run(101, 300, OK);
        assert_eq!(s.steps, [(60, Step::Cancelled(Cancel::NeverArrived))]);
    }

    /// 接管那一步很慢：没返回之前不断定没接过来，返回以后再给 60 秒
    #[test]
    fn a_slow_takeover_is_still_watched() {
        let mut s = Service::connecting();
        s.run(0, 200, BEFORE);
        assert!(s.steps.is_empty() && s.un.waiting(DESK));
        s.run(201, 261, OK);
        assert_eq!(s.steps, [(201, Step::Started), (261, Step::Lock(1))]);

        let mut s = Service::connecting();
        s.run(0, 90, BEFORE);
        s.un.connect_returned(LOGIN, s.at(10));
        s.un.connect_returned(DESK, s.at(90));
        s.run(91, 300, BEFORE);
        assert_eq!(s.steps, [(150, Step::Cancelled(Cancel::NeverArrived))]);
    }

    /// 发请求的那条连接断了：缩短到 10 秒。之后主控端连上来照样可以结束它；本来就快到时间的不会因此变长
    #[test]
    fn a_cancelled_request_shortens_the_wait() {
        let mut s = Service::new();
        s.run(0, 4, OK);
        s.gone.store(true, Ordering::Release);
        s.run(5, 15, OK);
        assert_eq!(s.steps, [(0, Step::Started), (5, Step::Hurried), (15, Step::Lock(1))]);
        // 桌面还没出现时就取消了：从出现算起
        let mut s = Service::connecting();
        s.gone.store(true, Ordering::Release);
        s.run(0, 30, BEFORE);
        s.run(31, 42, OK);
        assert_eq!(s.steps, [(31, Step::Started), (32, Step::Hurried), (42, Step::Lock(1))]);
        let mut s = Service::new();
        s.run(0, 55, OK);
        s.gone.store(true, Ordering::Release);
        s.run(56, 60, OK);
        assert_eq!(s.last(), (60, Step::Lock(1)));
        // 取消以后还是连上来了
        let mut s = Service::new();
        s.gone.store(true, Ordering::Release);
        s.run(0, 8, OK);
        s.run(9, 40, HELD);
        assert!(s.un.settled(DESK));
        assert_eq!(s.steps, [(0, Step::Started), (1, Step::Hurried)]);
    }

    #[test]
    fn stopping_refuses_new_takeovers_and_disconnects_the_current_one() {
        let s = Service::new();
        s.un.close();
        assert!(!s.un.begin(5, Arc::default()));
        assert_eq!(s.un.watching(), Some(DESK));
        assert_eq!(s.un.stopping(s.t0, s.t0, Some(DESK)), AtStop::Disconnect(DESK));
        // 不在屏幕上：给它几秒，还不来就不管了；屏幕还在切换的说不准
        assert_eq!(s.un.stopping(s.t0, s.at(2), Some(LOGIN)), AtStop::Wait);
        assert_eq!(s.un.stopping(s.t0, s.at(3), Some(LOGIN)), AtStop::Elsewhere);
        assert_eq!(s.un.stopping(s.t0, s.at(3), None), AtStop::Unsure);
        assert!(s.un.settled(DESK));
        assert_eq!(s.un.stopping(s.t0, s.t0, Some(DESK)), AtStop::Idle);
    }

    /// 接管还没返回时服务停止：等它返回再决定，等到头了标记留着
    #[test]
    fn stopping_waits_for_the_takeover_to_return() {
        let s = Service::connecting();
        let stop = s.at(10);
        s.un.close();
        for t in [10, 40, 69] {
            for console in [None, Some(LOGIN), Some(DESK)] {
                assert_eq!(s.un.stopping(stop, s.at(t), console), AtStop::Wait);
            }
        }
        assert_eq!(s.un.stopping(stop, s.at(70), Some(LOGIN)), AtStop::Unsure);
        assert_eq!(s.un.stopping(stop, s.at(70), Some(DESK)), AtStop::Disconnect(DESK));
        s.un.connect_returned(DESK, s.at(40));
        assert_eq!(s.un.stopping(stop, s.at(42), Some(LOGIN)), AtStop::Wait, "返回了，桌面可能马上就到");
        assert_eq!(s.un.stopping(stop, s.at(42), Some(DESK)), AtStop::Disconnect(DESK));
        assert_eq!(s.un.stopping(stop, s.at(43), Some(LOGIN)), AtStop::Elsewhere);
    }

    /// 服务重新启动后接着办：不再给时间，会话进程起好就锁，起不来就走退路；恰好有主控端连着的先不锁
    #[test]
    fn resuming_locks_without_waiting() {
        let resumed = || {
            let s = Service { un: Unattended::default(), gone: Arc::default(), t0: Instant::now(), steps: vec![] };
            s.un.resume(DESK, s.t0);
            s
        };
        let mut s = resumed();
        s.run(0, 2, NO_AGENT);
        s.run(3, 3, OK);
        assert_eq!(s.steps, [(3, Step::Lock(1))]);
        let mut s = resumed();
        s.run(0, 50, NO_AGENT);
        assert_eq!(s.steps[0], (10, Step::Disconnect(Fallback::NoAgent)));
        let mut s = resumed();
        s.run(0, 50, HELD);
        assert!(s.steps.is_empty());
        assert!(s.un.settled(DESK));
    }

    #[test]
    fn a_second_takeover_starts_over() {
        let mut s = Service::new();
        s.run(0, 50, OK);
        assert!(s.un.begin(DESK, Arc::default()));
        s.run(51, 110, OK);
        assert_eq!(s.steps, [(0, Step::Started), (51, Step::Started)]);
        s.run(111, 111, OK);
        assert_eq!(s.last(), (111, Step::Lock(1)));
    }
}
