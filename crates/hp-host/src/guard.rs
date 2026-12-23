//! 接管后的桌面由谁锁：把计时（[`crate::Unattended`]）、待锁标记（[`crate::pending`]）和系统接口（[`Desktop`]，由服务给）
//! 接在一起。标记和计时同生同灭：接管之前先写下标记，有了着落才删；没有着落的（退路也失败了、服务停止时说不准）留着，
//! 服务下次启动时接着办。
//!
//! 服务里有四处用它：处理交接请求的线程（[`Guard::begin`]、[`Guard::connect_returned`]）、收会话进程状态的线程
//! （[`Guard::settled`]）、每半秒看一次的线程（[`Guard::watch`]，不和起停会话进程的那个线程共用：那边可能被卡住的会话进程
//! 拖住）、服务停止时（[`Guard::stop`]）。

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::pending::{Marker, Recovery};
use crate::unattended::{AtStop, Cancel, Fallback, HURRY, Seen, Step, Unattended, WAIT};

/// 服务停止时多久看一次
const POLL: Duration = Duration::from_millis(200);
/// 服务停止时，断开会话以后最多等它离开屏幕这么久
const GONE_LIMIT: Duration = Duration::from_secs(5);

/// 系统那一侧，和会话进程那一头
pub trait Desktop {
    /// 屏幕上的会话号，正在切换时是 `None`
    fn console(&self) -> Option<u32>;
    /// 会话锁着没有，读不到是 `None`
    fn locked(&self, session: u32) -> Option<bool>;
    /// 会话的登录时刻，会话没了、读不到是 `None`
    fn logon_time(&self, session: u32) -> Option<i64>;
    /// 起好了的会话进程在哪个会话里，以及里面有没有主控端连着
    fn agent(&self) -> Option<(u32, bool)>;
    /// 让会话进程锁屏。不能阻塞
    fn ask_lock(&self);
    /// 告诉会话进程不用等了。不能阻塞
    fn stop_waiting(&self);
    /// 断开会话（屏幕回到登录界面）。它不在屏幕上时不能断：那是有人正用远程桌面连着
    fn disconnect(&self, session: u32) -> Result<(), String>;
    fn now(&self) -> Instant;
    /// Unix 秒
    fn unix_now(&self) -> u64;
    fn pause(&self, d: Duration);
}

/// 状态目录里的标记
enum Disk {
    Empty,
    /// 是正在看着的那个桌面的
    Ours,
    /// 上次服务没办完留下的，还没定下来怎么办
    Left(Marker),
}

pub struct Guard {
    dir: PathBuf,
    unattended: Unattended,
    /// 写标记、删标记、开始计时都拿着它，三件事不会交错
    disk: Mutex<Disk>,
}

impl Guard {
    /// `dir`：状态目录（只许系统和管理员访问）。上次留下的标记在这里读出来，之后由 [`Guard::watch`] 接着办
    pub fn open(dir: PathBuf) -> Self {
        let left = match Marker::read(&dir) {
            Ok(None) => Disk::Empty,
            Ok(Some(m)) => {
                log::warn!("接管后无人连上：上次服务停止时会话 {} 还没有着落，接着处理", m.session);
                Disk::Left(m)
            }
            Err(e) => {
                log::warn!("接管后无人连上：无法读取待锁标记，删掉：{e}");
                let _ = Marker::remove(&dir);
                Disk::Empty
            }
        };
        Self {
            dir,
            unattended: Unattended::default(),
            disk: Mutex::new(left),
        }
    }

    /// 马上要接管 `session` 了：开始看着它、写下标记。失败就不能接。`gone` 见 [`Unattended::begin`]
    pub fn begin(&self, session: u32, logon_time: i64, gone: Arc<AtomicBool>, d: &impl Desktop) -> Result<(), String> {
        let mut disk = self.disk.lock().unwrap();
        if !self.unattended.begin(session, gone) {
            return Err("服务正在停止".into());
        }
        if let Err(e) = Marker::new(session, logon_time, d.unix_now()).write(&self.dir) {
            self.unattended.forget(session);
            return Err(format!("无法写入待锁标记：{e}"));
        }
        *disk = Disk::Ours;
        Ok(())
    }

    /// 见 [`Unattended::connect_returned`]
    pub fn connect_returned(&self, session: u32, now: Instant) {
        self.unattended.connect_returned(session, now);
    }

    /// 见 [`Unattended::settled`]。标记由下一次 [`Guard::watch`] 删
    pub fn settled(&self, session: u32) {
        if self.unattended.settled(session) {
            log::info!("接管后无人连上：取消计时，会话 {session}（主控端已连上，断开时是否锁屏由它的设置决定）");
        }
    }

    /// `session` 是不是还没有着落（启动会话进程时告诉它）。上次留下、还没定下来的也算：会话进程可能赶在前面起来
    pub fn waiting(&self, session: u32) -> bool {
        let disk = self.disk.lock().unwrap();
        matches!(&*disk, Disk::Left(m) if m.session == session) || self.unattended.waiting(session)
    }

    /// 每半秒左右看一次
    pub fn watch(&self, d: &impl Desktop) {
        self.recover(d);
        let mut keep = false;
        if let Some(session) = self.unattended.watching() {
            keep = self.look(session, d) == Step::Failed;
        }
        let mut disk = self.disk.lock().unwrap();
        if matches!(*disk, Disk::Ours) && self.unattended.watching().is_none() {
            *disk = Disk::Empty;
            // 锁不上也断不开的，标记留着：服务下次启动时再试
            if !keep {
                self.erase();
            }
        }
    }

    /// 上次留下的标记怎么办
    fn recover(&self, d: &impl Desktop) {
        let mut disk = self.disk.lock().unwrap();
        let Disk::Left(m) = &*disk else { return };
        match m.recover(d.unix_now(), d.console(), d.logon_time(m.session)) {
            Recovery::Wait => {}
            Recovery::Resume => {
                log::warn!("接管后无人连上：会话 {} 仍在屏幕上，现在锁屏", m.session);
                self.unattended.resume(m.session, d.now());
                *disk = Disk::Ours;
            }
            Recovery::Discard(why) => {
                log::info!("接管后无人连上：会话 {} 不用处理了（{why}），删除待锁标记", m.session);
                self.erase();
                *disk = Disk::Empty;
                d.stop_waiting();
            }
        }
    }

    fn erase(&self) {
        if let Err(e) = Marker::remove(&self.dir) {
            log::warn!("接管后无人连上：无法删除待锁标记：{e}");
        }
    }

    fn look(&self, session: u32, d: &impl Desktop) -> Step {
        let console = d.console();
        let agent = d.agent();
        let seen = Seen {
            console,
            locked: (console == Some(session)).then(|| d.locked(session)).flatten(),
            agent: agent.map(|(s, _)| s),
            held: agent == Some((session, true)),
        };
        let step = self.unattended.tick(d.now(), seen);
        const TAG: &str = "接管后无人连上";
        match step {
            Step::Nothing => {}
            Step::Started => log::info!("{TAG}：会话 {session} 已在屏幕上，开始计时，{} 秒内没有主控端连上来就锁屏", WAIT.as_secs()),
            Step::Hurried => log::warn!("{TAG}：发起交接的连接已断开，最多再等 {} 秒，会话 {session}", HURRY.as_secs()),
            Step::Lock(n) => {
                log::warn!("{TAG}：时间到，锁屏（第 {n} 次），会话 {session}");
                d.ask_lock();
            }
            Step::Locked => log::info!("{TAG}：已看到锁定，会话 {session}"),
            Step::Disconnect(why) => {
                let why = match why {
                    Fallback::NoAgent => "会话进程没有就绪",
                    Fallback::NotLocked => "多次锁屏仍未锁定",
                };
                log::error!("{TAG}：{why}，改为断开会话 {session}，屏幕回到登录界面");
                if let Err(e) = d.disconnect(session) {
                    log::error!("{TAG}：无法断开会话 {session}：{e}");
                }
            }
            Step::Disconnected => log::warn!("{TAG}：会话 {session} 已断开"),
            Step::Failed => log::error!("{TAG}：断开后会话 {session} 仍在屏幕上，桌面可能没有锁定"),
            Step::Cancelled(why) => {
                let why = match why {
                    Cancel::LeftScreen => "该桌面已不在屏幕上",
                    Cancel::NeverArrived => "桌面没有接过来",
                };
                log::info!("{TAG}：取消计时（{why}），会话 {session}");
            }
        }
        // 失败的不说：会话进程记着「还没有着落」，它退出时会再锁一次
        if matches!(step, Step::Locked | Step::Disconnected | Step::Cancelled(_)) {
            d.stop_waiting();
        }
        step
    }

    /// 服务要停止了：不再接受新的接管；接过来的桌面还没有着落的，服务自己断开它。在停下会话进程之前调。
    /// 最久是 [`crate::unattended::STOP_LIMIT`] 加几秒
    pub fn stop(&self, d: &impl Desktop) {
        const TAG: &str = "接管后无人连上";
        self.unattended.close();
        let began = d.now();
        loop {
            match self.unattended.stopping(began, d.now(), d.console()) {
                AtStop::Wait => d.pause(POLL),
                AtStop::Idle => break,
                AtStop::Elsewhere => {
                    log::info!("{TAG}：服务停止时该桌面不在屏幕上，不锁");
                    break;
                }
                AtStop::Unsure => {
                    log::error!("{TAG}：服务停止时接管仍未完成，留下待锁标记，下次启动时处理");
                    return;
                }
                AtStop::Disconnect(session) => {
                    log::warn!("{TAG}：服务停止，断开会话 {session}，屏幕回到登录界面");
                    if self.disconnect_and_wait(session, d) {
                        break;
                    }
                    // 会话进程这时还在的话，它退出之前会再锁一次
                    log::error!("{TAG}：服务停止时会话 {session} 仍在屏幕上，桌面可能没有锁定");
                    return;
                }
            }
        }
        let mut disk = self.disk.lock().unwrap();
        if matches!(*disk, Disk::Ours) {
            self.erase();
            *disk = Disk::Empty;
        }
    }

    fn disconnect_and_wait(&self, session: u32, d: &impl Desktop) -> bool {
        if let Err(e) = d.disconnect(session) {
            log::error!("接管后无人连上：无法断开会话 {session}：{e}");
        }
        let until = d.now() + GONE_LIMIT;
        while d.console() == Some(session) {
            if d.now() >= until {
                return false;
            }
            d.pause(POLL);
        }
        true
    }

    /// 服务没能启动（端口被占之类），不会有会话进程、也不会有人定时看：上次留下的桌面还在屏幕上，就直接断开它
    pub fn rescue(&self, d: &impl Desktop) {
        self.recover(d);
        self.stop(d);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const DESK: u32 = 1;
    const LOGIN: u32 = 2;
    const LOGON: i64 = 500;

    /// 假系统。`disconnects`、`asks` 记下断开、让会话进程锁的次数
    struct Fake {
        console: Cell<Option<u32>>,
        locked: Cell<bool>,
        logon: Cell<Option<i64>>,
        agent: Cell<Option<(u32, bool)>>,
        /// 会话进程锁不锁得上、断不断得开
        can_lock: bool,
        can_disconnect: bool,
        asks: Cell<u32>,
        told: Cell<u32>,
        disconnects: RefCell<Vec<u32>>,
        clock: Cell<Instant>,
        unix: Cell<u64>,
        /// 等到这一刻桌面才到屏幕上
        arrives: Cell<Option<Instant>>,
    }

    impl Fake {
        fn new() -> Self {
            Self {
                console: Cell::new(Some(DESK)),
                locked: Cell::new(false),
                logon: Cell::new(Some(LOGON)),
                agent: Cell::new(Some((DESK, false))),
                can_lock: true,
                can_disconnect: true,
                asks: Cell::new(0),
                told: Cell::new(0),
                disconnects: RefCell::default(),
                clock: Cell::new(Instant::now()),
                unix: Cell::new(1_000_000),
                arrives: Cell::new(None),
            }
        }
    }

    impl Desktop for Fake {
        fn console(&self) -> Option<u32> {
            if self.arrives.get().is_some_and(|t| self.clock.get() >= t) {
                self.arrives.set(None);
                self.console.set(Some(DESK));
            }
            self.console.get()
        }
        fn locked(&self, session: u32) -> Option<bool> {
            assert_eq!(session, DESK);
            Some(self.locked.get())
        }
        fn logon_time(&self, session: u32) -> Option<i64> {
            assert_eq!(session, DESK);
            self.logon.get()
        }
        fn agent(&self) -> Option<(u32, bool)> {
            self.agent.get()
        }
        fn ask_lock(&self) {
            self.asks.set(self.asks.get() + 1);
            self.locked.set(self.can_lock);
        }
        fn stop_waiting(&self) {
            self.told.set(self.told.get() + 1);
        }
        fn disconnect(&self, session: u32) -> Result<(), String> {
            assert_eq!(self.console.get(), Some(session), "只断开屏幕上的");
            self.disconnects.borrow_mut().push(session);
            if !self.can_disconnect {
                return Err("拒绝访问".into());
            }
            self.console.set(Some(7));
            Ok(())
        }
        fn now(&self) -> Instant {
            self.clock.get()
        }
        fn unix_now(&self) -> u64 {
            self.unix.get()
        }
        fn pause(&self, d: Duration) {
            self.clock.set(self.clock.get() + d);
        }
    }

    struct Rig {
        dir: tempfile::TempDir,
        g: Guard,
        d: Fake,
    }

    impl Rig {
        /// 刚接过来，接管那一步已经返回
        fn taken(d: Fake) -> Self {
            let r = Self::fresh(d);
            r.begin(Arc::default()).unwrap();
            assert!(r.marked(), "接管之前标记已经在盘上");
            r.g.connect_returned(DESK, r.d.now());
            r
        }
        fn fresh(d: Fake) -> Self {
            let dir = tempfile::tempdir().unwrap();
            Self { g: Guard::open(dir.path().into()), dir, d }
        }
        /// 服务重新启动：内存里的没了，盘上的还在
        fn restart(self, d: Fake) -> Self {
            Self { g: Guard::open(self.dir.path().into()), dir: self.dir, d }
        }
        fn begin(&self, gone: Arc<AtomicBool>) -> Result<(), String> {
            self.g.begin(DESK, LOGON, gone, &self.d)
        }
        fn marked(&self) -> bool {
            Marker::read(self.dir.path()).unwrap().is_some()
        }
        /// 过 `secs` 秒，每秒看一次
        fn pass(&self, secs: u64) {
            for _ in 0..secs {
                self.g.watch(&self.d);
                self.d.pause(Duration::from_secs(1));
                self.d.unix.set(self.d.unix.get() + 1);
            }
        }
    }

    #[test]
    fn the_marker_lives_until_the_desktop_is_locked() {
        let r = Rig::taken(Fake::new());
        r.pass(60);
        assert!(r.marked() && r.g.waiting(DESK));
        assert_eq!(r.d.asks.get(), 0);
        r.pass(10);
        assert!(!r.marked() && !r.g.waiting(DESK));
        assert_eq!((r.d.asks.get(), r.d.told.get()), (1, 1));
        assert!(r.d.disconnects.borrow().is_empty());
    }

    #[test]
    fn the_marker_goes_away_once_a_controller_takes_charge() {
        let r = Rig::taken(Fake::new());
        r.pass(3);
        r.d.agent.set(Some((DESK, true)));
        r.pass(100);
        assert!(r.marked(), "连上了还没说锁不锁：不算有着落");
        r.g.settled(LOGIN);
        assert!(r.g.waiting(DESK));
        r.g.settled(DESK);
        r.pass(100);
        assert!(!r.marked());
        assert_eq!(r.d.asks.get(), 0);
        // 离开了屏幕也一样删
        let r = Rig::taken(Fake::new());
        r.pass(3);
        r.d.console.set(Some(LOGIN));
        r.pass(10);
        assert!(!r.marked());
    }

    #[test]
    fn the_fallback_disconnects_once_and_the_marker_stays_if_that_fails() {
        for (can_disconnect, marked) in [(true, false), (false, true)] {
            let r = Rig::taken(Fake { can_disconnect, agent: Cell::new(None), ..Fake::new() });
            r.pass(300);
            assert_eq!(*r.d.disconnects.borrow(), [DESK]);
            assert_eq!(r.marked(), marked);
            assert_eq!(r.d.told.get(), u32::from(can_disconnect), "没断开的不告诉会话进程「不用等了」");
        }
        let r = Rig::taken(Fake { can_lock: false, ..Fake::new() });
        r.pass(300);
        assert_eq!((r.d.asks.get(), r.d.disconnects.borrow().len()), (3, 1));
    }

    /// 标记写不进去、服务正在停止：不接，也不留着计时
    #[test]
    fn no_marker_no_takeover() {
        let r = Rig::fresh(Fake::new());
        let gone = Guard::open(r.dir.path().join("没有这个目录"));
        assert!(gone.begin(DESK, LOGON, Arc::default(), &r.d).is_err());
        assert!(!gone.waiting(DESK));
        r.g.stop(&r.d);
        assert!(r.begin(Arc::default()).is_err());
        assert!(!r.marked());
        assert!(r.d.disconnects.borrow().is_empty());
    }

    /// 服务停止：直接断开，不用会话进程
    #[test]
    fn stopping_disconnects_without_an_agent() {
        let r = Rig::taken(Fake { agent: Cell::new(None), ..Fake::new() });
        r.pass(3);
        r.g.stop(&r.d);
        assert_eq!(*r.d.disconnects.borrow(), [DESK]);
        assert!(!r.marked());
        // 断不开：标记留着
        let r = Rig::taken(Fake { can_disconnect: false, ..Fake::new() });
        r.g.stop(&r.d);
        assert!(r.marked());
        // 有着落的不动
        let r = Rig::taken(Fake::new());
        r.pass(1);
        r.g.settled(DESK);
        r.g.stop(&r.d);
        assert!(r.d.disconnects.borrow().is_empty() && !r.marked());
    }

    /// 接管还没返回时服务停止：等它；一直不返回就留下标记，下次启动时接着办
    #[test]
    fn stopping_in_the_middle_of_a_takeover() {
        // 刚返回、过一会儿桌面才到
        let r = Rig::fresh(Fake { console: Cell::new(Some(LOGIN)), ..Fake::new() });
        r.begin(Arc::default()).unwrap();
        r.g.connect_returned(DESK, r.d.now());
        r.d.arrives.set(Some(r.d.now() + Duration::from_secs(2)));
        r.g.stop(&r.d);
        assert_eq!(*r.d.disconnects.borrow(), [DESK]);
        assert!(!r.marked());

        let r = Rig::fresh(Fake { console: Cell::new(Some(LOGIN)), ..Fake::new() });
        r.begin(Arc::default()).unwrap();
        let began = r.d.now();
        r.g.stop(&r.d);
        let took = r.d.now() - began;
        assert!(took >= crate::unattended::STOP_LIMIT && took < Duration::from_secs(62));
        assert!(r.marked() && r.d.disconnects.borrow().is_empty());
        // 服务重新启动时桌面已经到了
        let unix = r.d.unix.get();
        let r = r.restart(Fake { unix: Cell::new(unix + 70), ..Fake::new() });
        r.pass(10);
        assert_eq!(r.d.asks.get(), 1);
        assert!(!r.marked());
    }

    /// 服务崩溃后重新启动：各种残留
    #[test]
    fn a_leftover_marker_is_acted_on_at_startup() {
        let restart = |later: u64, d: Fake| {
            let r = Rig::taken(Fake::new());
            r.pass(2);
            let unix = r.d.unix.get() + later;
            d.unix.set(unix);
            r.restart(d)
        };
        // 还在屏幕上：会话进程起好就锁；起不来就断开
        let r = restart(5, Fake { agent: Cell::new(None), ..Fake::new() });
        assert!(r.g.waiting(DESK), "会话进程赶在第一次查看之前起来也要知道");
        r.pass(3);
        assert!(r.marked() && r.g.waiting(DESK), "新起的会话进程要知道还没有着落");
        r.d.agent.set(Some((DESK, false)));
        r.pass(10);
        assert_eq!(r.d.asks.get(), 1);
        assert!(!r.marked());
        let r = restart(5, Fake { agent: Cell::new(None), ..Fake::new() });
        r.pass(20);
        assert_eq!(*r.d.disconnects.borrow(), [DESK]);
        assert!(!r.marked());
        // 主控端已经连回来了：不锁，等它说
        let r = restart(5, Fake { agent: Cell::new(Some((DESK, true))), ..Fake::new() });
        r.pass(50);
        r.g.settled(DESK);
        r.pass(1);
        assert_eq!(r.d.asks.get(), 0);
        assert!(!r.marked());
        // 崩溃时接管还没做完：等桌面到了再锁
        let r = restart(5, Fake { console: Cell::new(Some(LOGIN)), agent: Cell::new(Some((LOGIN, false))), ..Fake::new() });
        r.pass(30);
        assert!(r.marked());
        r.d.console.set(Some(DESK));
        r.d.agent.set(Some((DESK, false)));
        r.pass(10);
        assert_eq!(r.d.asks.get(), 1);
        // 过旧、电脑重新启动过（会话号一样，不是那次登录）、桌面不在了：只删
        let stale = [
            restart(3600, Fake::new()),
            restart(60, Fake { logon: Cell::new(Some(LOGON + 1)), ..Fake::new() }),
            restart(200, Fake { console: Cell::new(Some(LOGIN)), logon: Cell::new(None), ..Fake::new() }),
        ];
        for r in stale {
            r.pass(100);
            assert!(!r.marked());
            assert_eq!((r.d.asks.get(), r.d.disconnects.borrow().len()), (0, 0));
            assert!(r.d.told.get() == 1 && !r.g.waiting(DESK));
        }
        // 读不懂的删掉
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(crate::pending::FILE), "x").unwrap();
        Guard::open(dir.path().into());
        assert_eq!(Marker::read(dir.path()).unwrap(), None);
    }

    /// 服务起不来：残留的桌面直接断开；没有残留的什么也不做
    #[test]
    fn a_service_that_cannot_start_still_disconnects() {
        let r = Rig::taken(Fake::new()).restart(Fake::new());
        r.g.rescue(&r.d);
        assert_eq!(*r.d.disconnects.borrow(), [DESK]);
        assert!(!r.marked());
        let r = Rig::fresh(Fake::new());
        r.g.rescue(&r.d);
        assert!(r.d.disconnects.borrow().is_empty());
        // 现在说不准的留给下一次
        let r = Rig::taken(Fake::new()).restart(Fake { console: Cell::new(None), ..Fake::new() });
        r.g.rescue(&r.d);
        assert!(r.marked());
    }

    /// 发请求的那条连接断了：10 秒就锁
    #[test]
    fn a_cancelled_request_is_locked_sooner() {
        let r = Rig::fresh(Fake::new());
        let gone = Arc::new(AtomicBool::new(false));
        r.begin(gone.clone()).unwrap();
        r.g.connect_returned(DESK, r.d.now());
        r.pass(5);
        gone.store(true, std::sync::atomic::Ordering::Release);
        r.pass(10);
        assert_eq!(r.d.asks.get(), 0);
        r.pass(1);
        assert_eq!(r.d.asks.get(), 1);
    }
}
