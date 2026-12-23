//! 把远程桌面的会话接到那台电脑的屏幕上（`Request::HandOver`）：能不能接、接哪个。规格见 docs/specs/stream-handover.md。
//!
//! 真正接管的是 Windows 的 `WTSConnectSessionW`：系统身份调用时不核对那个会话的密码。**这也是已知的攻击手法**
//! （MITRE ATT&CK T1563.002），所以规则是「拿不准就拒绝」：读不到的、不认识的、和刚才不一样的都不接，主控端退回
//! 输密码的老流程。只有下面全部成立才接：
//!
//! 1. 发请求的主控端的配对记录里有登记时验证过的账户 SID；
//! 2. 屏幕（控制台会话）上没有登录的用户；
//! 3. 那个账户**正好有一个**活动的、协议是远程桌面的会话，而且明确没有锁定；
//! 4. 在那个会话里、以那个用户的身份，从远程桌面连接自带的虚拟盘读到的口令和请求里的一致；
//! 5. 屏幕上的会话进程是起好的：它连现在都起不来，接过去以后多半也起不来，既连不上、也没有人能锁屏；
//! 6. 接管之前重新查一遍，前三条和上一条仍然成立，而且还是**同一次登录、同一条远程桌面连接**（登录时刻、连接时刻都没变）。
//!    只比会话号不够：核对期间别的电脑可能用同一个账户把这个会话接走，会话号和账户都不变。
//!
//! 这里不碰系统接口：会话清单、读口令、接管都由 [`System`] 给（Windows 上是 `apps/host/src/handover.rs`，测试里是假的），
//! 整个流程（[`run`]）在 Mac 上就能测。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use airhand_proto::handshake::PublicKey;
use hp_control::{HandoverToken, Response, codes};
use hp_enroll::policy::Sid;

/// `WTSActive`：有客户端连着、有人在用
const STATE_ACTIVE: i32 = 0;
/// `WTSClientProtocolType` 的 2：远程桌面（0 是控制台）
const PROTOCOL_RDP: u16 = 2;
/// `WTSINFOEX_LEVEL1.SessionFlags`：0 锁定、1 未锁定、0xFFFFFFFF 不知道
const FLAG_LOCKED: i32 = 0;
const FLAG_UNLOCKED: i32 = 1;
/// 会话锁着没有（`WTSINFOEX_LEVEL1.SessionFlags`）。不认识的值当作不知道
pub fn is_locked(flags: i32) -> Option<bool> {
    match flags {
        FLAG_LOCKED => Some(true),
        FLAG_UNLOCKED => Some(false),
        _ => None,
    }
}

/// `WTSGetActiveConsoleSessionId` 在切换会话的那一刻给的值
const NO_CONSOLE: u32 = u32::MAX;

/// 从开始接管算起，最多等多久（屏幕换过来、会话进程起好）
pub const READY_LIMIT: Duration = Duration::from_secs(30);
const READY_POLL: Duration = Duration::from_millis(200);

/// 限速：这么长时间里，同一台主控端、所有主控端合计各最多几次（成功失败都算）
pub const LIMIT_WINDOW: Duration = Duration::from_secs(5 * 60);
pub const LIMIT_PER_CONTROLLER: usize = 6;
pub const LIMIT_TOTAL: usize = 12;

/// 为什么不接。`message` 只给日志，不带账户名、SID、口令
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<Refusal> for Response {
    fn from(r: Refusal) -> Self {
        Response::error(r.code, r.message)
    }
}

/// 会话里登录的是谁
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum User {
    Is(Sid),
    /// 确定没有人登录
    Nobody,
    /// 读不到
    Unknown,
}

/// 一个会话。数字都是系统给的原值，读不到的是 `None`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub id: u32,
    pub state: Option<i32>,
    /// 下面几项只有活动的会话才需要查
    pub protocol: Option<u16>,
    pub user: User,
    pub flags: Option<i32>,
    /// 登录时刻、最近一次有客户端连上的时刻（1601 年起的 100 纳秒数，0 是不知道）
    pub logon_time: i64,
    pub connect_time: i64,
}

/// 某一刻的会话清单
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    /// 屏幕上的会话号
    pub console: u32,
    pub console_user: User,
    pub sessions: Vec<Session>,
}

/// 选中的会话。两次选出来的要完全一样才接
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub session: u32,
    pub console: u32,
    pub logon_time: i64,
    pub connect_time: i64,
}

/// 配对记录里的 SID：只认登记时写进去的那种写法（`S-1-` 加十进制数，没有空白、前导 0；`S` 的大小写不计），
/// 而且要是账户的 SID（本机和域账户 S-1-5-21-…、Entra 账户 S-1-12-1-…）。系统、服务、组、匿名的一律不认
pub fn account_sid(text: &str) -> Option<Sid> {
    let (head, rest) = text.split_at_checked(4)?;
    if !head.eq_ignore_ascii_case("S-1-") {
        return None;
    }
    let mut parts = rest.split('-');
    let authority = parts.next()?.parse().ok()?;
    let subs = parts.map(|p| p.parse().ok()).collect::<Option<Vec<u32>>>()?;
    let sid = Sid { authority, subs };
    // 写回去要和原文一样：挡掉「+5」「005」这类能解析但不规范的写法
    if !sid.to_string().eq_ignore_ascii_case(text) {
        return None;
    }
    let account = matches!(
        (sid.authority, sid.subs.as_slice()),
        (5, [21, _, _, _, _]) | (12, [1, _, _, _, _])
    );
    account.then_some(sid)
}

/// 接不接、接哪个
pub fn decide(owner: &Sid, now: &Snapshot) -> Result<Target, Refusal> {
    let unsure = |why: &str| Refusal::new(codes::UNAVAILABLE, why);
    if now.console == NO_CONSOLE || now.console == 0 {
        return Err(unsure("屏幕上的会话正在切换"));
    }
    match &now.console_user {
        User::Nobody => {}
        User::Unknown => return Err(unsure("无法确认屏幕上有没有登录的用户")),
        User::Is(u) if u == owner => {
            return Err(Refusal::new(codes::NOT_FOUND, "该账户已经登录在那台电脑的屏幕上"));
        }
        User::Is(_) => return Err(Refusal::new(codes::BUSY, "屏幕上登录着别的用户")),
    }
    let mut found: Option<&Session> = None;
    for s in now.sessions.iter().filter(|s| s.id != 0 && s.id != now.console) {
        match s.state {
            Some(STATE_ACTIVE) => {}
            // 已断开的、监听的……绝不接
            Some(_) => continue,
            None => return Err(unsure("无法确认某个会话的状态")),
        }
        match s.protocol {
            Some(PROTOCOL_RDP) => {}
            Some(_) => continue,
            None => return Err(unsure("无法确认某个会话的协议")),
        }
        match &s.user {
            User::Is(u) if u == owner => {}
            User::Is(_) | User::Nobody => continue,
            // 可能正是这个账户的第二个会话
            User::Unknown => return Err(unsure("无法确认某个远程桌面会话的用户")),
        }
        if found.replace(s).is_some() {
            return Err(Refusal::new(codes::BUSY, "符合条件的会话不止一个"));
        }
    }
    let Some(s) = found else {
        return Err(Refusal::new(codes::NOT_FOUND, "没有该账户正在使用的远程桌面会话"));
    };
    match s.flags {
        Some(FLAG_UNLOCKED) => {}
        Some(FLAG_LOCKED) => return Err(Refusal::new(codes::LOCKED, "会话已锁定")),
        _ => return Err(unsure("无法确认会话有没有锁定")),
    }
    if s.logon_time <= 0 || s.connect_time <= 0 {
        return Err(unsure("读不到会话的登录时刻或连接时刻"));
    }
    Ok(Target {
        session: s.id,
        console: now.console,
        logon_time: s.logon_time,
        connect_time: s.connect_time,
    })
}

/// 系统那一侧。报错的文字只给日志，不能带账户名、口令
pub trait System {
    fn snapshot(&mut self) -> Result<Snapshot, String>;
    /// 在目标会话里、以 `owner` 的身份读虚拟盘上的口令文件，原样交回（最多比口令多一个字节）。自己负责超时
    fn read_token(
        &mut self,
        target: &Target,
        owner: &Sid,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, String>;
    /// 马上要接了：先让没人连上时锁屏的兜底看着它（见 [`crate::unattended`]），并写下待锁标记（见 [`crate::pending`]）。
    /// 办不到（服务正在停止、标记写不进去）就不接
    fn watch(&mut self, target: &Target) -> Result<(), String>;
    /// 把 `target.session` 接到 `target.console` 上。只在全部核对通过之后调一次
    fn connect(&mut self, target: &Target) -> Result<(), String>;
    /// 接管那一步返回了，成功失败都告诉兜底
    fn connect_returned(&mut self, target: &Target);
    /// 屏幕上现在的会话号
    fn console(&mut self) -> u32;
    /// 已经起好的会话进程在哪个会话里
    fn agent_session(&mut self) -> Option<u32>;
    fn now(&mut self) -> Instant;
    fn pause(&mut self, d: Duration);
}

/// 处理一个请求。`paired_sid` 查这台主控端现在的配对记录里的 SID（查两次：核对期间可能被撤销），`cancelled` 为真时
/// （主控端走了、超时了、服务要停）不再接管
pub fn run(
    sys: &mut impl System,
    token: &HandoverToken,
    paired_sid: &dyn Fn() -> Option<String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Target, Refusal> {
    let unsure = |why: String| Refusal::new(codes::UNAVAILABLE, why);
    let stop = |step: &str| match cancelled() {
        true => Err(unsure(format!("请求已取消（{step}）"))),
        false => Ok(()),
    };
    let no_sid = || Refusal::new(codes::DENIED, "配对记录里没有可用的账户标识");

    let sid_text = paired_sid().ok_or_else(no_sid)?;
    let owner = account_sid(&sid_text).ok_or_else(no_sid)?;
    let target = decide(&owner, &sys.snapshot().map_err(unsure)?)?;
    let ready = |agent: Option<u32>| match agent == Some(target.console) {
        true => Ok(()),
        false => Err(unsure("会话进程没有就绪".into())),
    };
    ready(sys.agent_session())?;

    stop("读口令之前")?;
    let read = zeroize::Zeroizing::new(sys.read_token(&target, &owner, cancelled).map_err(unsure)?);
    if HandoverToken::parse(&read).as_ref() != Some(token) {
        return Err(Refusal::new(codes::DENIED, "虚拟盘里的口令和请求里的不一致"));
    }

    // 从这里到接管之间越短越好：先查不花时间的，最后重新枚举会话，马上接
    if paired_sid().as_deref() != Some(sid_text.as_str()) {
        return Err(Refusal::new(codes::DENIED, "核对期间配对记录变了"));
    }
    let again = decide(&owner, &sys.snapshot().map_err(unsure)?)?;
    if again != target {
        return Err(unsure("核对期间会话变了".into()));
    }
    ready(sys.agent_session())?;
    stop("接管之前")?;
    sys.watch(&target).map_err(unsure)?;
    let began = sys.now();
    let connected = sys.connect(&target);
    sys.connect_returned(&target);
    connected.map_err(unsure)?;

    loop {
        if sys.console() == target.session && sys.agent_session() == Some(target.session) {
            return Ok(target);
        }
        if sys.now().saturating_duration_since(began) >= READY_LIMIT {
            return Err(unsure("已发起接管，但屏幕或会话进程没有按时就绪".into()));
        }
        sys.pause(READY_POLL);
    }
}

/// 限速和「同一时刻只处理一个」
#[derive(Default)]
pub struct Desk {
    taken: Mutex<Taken>,
    working: AtomicBool,
}

#[derive(Default)]
struct Taken {
    all: VecDeque<Instant>,
    each: HashMap<PublicKey, VecDeque<Instant>>,
}

/// 正在处理的那一个。丢掉时让出位置：要交给真正干活的线程拿着，不能跟着等结果的那一头走
pub struct Ticket(Arc<Desk>);

impl Drop for Ticket {
    fn drop(&mut self) {
        self.0.working.store(false, Ordering::Release);
    }
}

impl Desk {
    /// 占一个名额。超过次数的不再计数；正在处理别人的请求时这一次也算
    pub fn begin(self: &Arc<Self>, key: &PublicKey, now: Instant) -> Result<Ticket, Refusal> {
        {
            let mut guard = self.taken.lock().unwrap_or_else(|e| e.into_inner());
            let taken = &mut *guard;
            let fresh = |q: &mut VecDeque<Instant>| {
                while q
                    .front()
                    .is_some_and(|t| now.saturating_duration_since(*t) >= LIMIT_WINDOW)
                {
                    q.pop_front();
                }
            };
            fresh(&mut taken.all);
            taken.each.retain(|_, q| {
                fresh(q);
                !q.is_empty()
            });
            let mine = taken.each.get(key).map_or(0, VecDeque::len);
            if taken.all.len() >= LIMIT_TOTAL || mine >= LIMIT_PER_CONTROLLER {
                return Err(Refusal::new(codes::RATE_LIMITED, "请求过于频繁"));
            }
            taken.all.push_back(now);
            taken.each.entry(*key).or_default().push_back(now);
        }
        if self.working.swap(true, Ordering::AcqRel) {
            return Err(Refusal::new(codes::RATE_LIMITED, "正在处理另一个交接请求"));
        }
        Ok(Ticket(self.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const OWNER: &str = "S-1-5-21-1000-2000-3000-1001";
    const OTHER: &str = "S-1-5-21-1000-2000-3000-1002";
    const DISCONNECTED: i32 = 4;
    const LISTEN: i32 = 6;

    fn sid(s: &str) -> Sid {
        account_sid(s).unwrap()
    }
    fn is(s: &str) -> User {
        User::Is(sid(s))
    }

    /// 符合全部条件的会话
    fn good(id: u32) -> Session {
        Session {
            id,
            state: Some(STATE_ACTIVE),
            protocol: Some(PROTOCOL_RDP),
            user: is(OWNER),
            flags: Some(FLAG_UNLOCKED),
            logon_time: 100,
            connect_time: 200,
        }
    }
    /// 登录界面在会话 2 上，远程桌面在会话 1 里，另有服务会话和监听会话
    fn snap(sessions: Vec<Session>) -> Snapshot {
        let idle = |id, state| Session {
            id,
            state: Some(state),
            protocol: None,
            user: User::Unknown,
            flags: None,
            logon_time: 0,
            connect_time: 0,
        };
        let mut all = vec![idle(0, DISCONNECTED), idle(2, 1), idle(65536, LISTEN)];
        all.extend(sessions);
        Snapshot {
            console: 2,
            console_user: User::Nobody,
            sessions: all,
        }
    }
    fn code(s: &Snapshot) -> &'static str {
        decide(&sid(OWNER), s).unwrap_err().code
    }
    fn with(f: impl FnOnce(&mut Session)) -> Snapshot {
        let mut s = good(1);
        f(&mut s);
        snap(vec![s])
    }

    #[test]
    fn the_only_accepted_case() {
        let target = Target { session: 1, console: 2, logon_time: 100, connect_time: 200 };
        assert_eq!(decide(&sid(OWNER), &snap(vec![good(1)])), Ok(target));
        // 不相干的会话不碍事：别人的远程桌面（哪怕锁着）、同账户已断开的、不是远程桌面的、还没登录的远程桌面
        let others = vec![
            good(1),
            Session { user: is(OTHER), flags: Some(FLAG_LOCKED), ..good(3) },
            Session { state: Some(DISCONNECTED), ..good(4) },
            Session { protocol: Some(0), ..good(5) },
            Session { user: User::Nobody, ..good(6) },
        ];
        assert_eq!(decide(&sid(OWNER), &snap(others)), Ok(target));
    }

    #[test]
    fn sessions_that_do_not_qualify() {
        assert_eq!(code(&snap(vec![])), codes::NOT_FOUND);
        assert_eq!(code(&with(|s| s.user = is(OTHER))), codes::NOT_FOUND, "别人的会话");
        assert_eq!(code(&with(|s| s.user = User::Nobody)), codes::NOT_FOUND);
        // 除了「活动」，哪一种状态都不接
        for state in (1..=9).chain([-1, 10]) {
            assert_eq!(code(&with(|s| s.state = Some(state))), codes::NOT_FOUND, "状态 {state}");
        }
        for protocol in [0, 1, 3, u16::MAX] {
            assert_eq!(code(&with(|s| s.protocol = Some(protocol))), codes::NOT_FOUND);
        }
        // 会话 0、屏幕上的会话自己不算
        assert_eq!(code(&snap(vec![good(0)])), codes::NOT_FOUND);
        assert_eq!(code(&snap(vec![good(2)])), codes::NOT_FOUND);
        // 同一个账户两个活动的远程桌面会话，锁没锁都算
        assert_eq!(code(&snap(vec![good(1), good(3)])), codes::BUSY);
        let locked = Session { flags: Some(FLAG_LOCKED), ..good(3) };
        assert_eq!(code(&snap(vec![good(1), locked])), codes::BUSY);
        assert_eq!(code(&snap(vec![good(1), good(1)])), codes::BUSY);
    }

    #[test]
    fn locked_or_unsure_is_refused() {
        assert_eq!(code(&with(|s| s.flags = Some(FLAG_LOCKED))), codes::LOCKED);
        for flags in [None, Some(-1), Some(2), Some(i32::MAX)] {
            assert_eq!(code(&with(|s| s.flags = flags)), codes::UNAVAILABLE, "{flags:?}");
        }
        assert_eq!(code(&with(|s| s.state = None)), codes::UNAVAILABLE);
        assert_eq!(code(&with(|s| s.protocol = None)), codes::UNAVAILABLE);
        assert_eq!(code(&with(|s| s.logon_time = 0)), codes::UNAVAILABLE);
        assert_eq!(code(&with(|s| s.connect_time = 0)), codes::UNAVAILABLE);
        // 另一个远程桌面会话读不到是谁：可能正是第二个
        let unknown = Session { user: User::Unknown, ..good(3) };
        assert_eq!(code(&snap(vec![good(1), unknown])), codes::UNAVAILABLE);
    }

    #[test]
    fn someone_at_the_screen_is_refused() {
        let at = |console, console_user| Snapshot { console, console_user, ..snap(vec![good(1)]) };
        assert_eq!(code(&at(2, is(OTHER))), codes::BUSY);
        assert_eq!(code(&at(2, User::Unknown)), codes::UNAVAILABLE);
        // 自己已经登录在屏幕上：不用接，也不谎称接好了
        assert_eq!(code(&at(2, is(OWNER))), codes::NOT_FOUND);
        assert_eq!(code(&at(NO_CONSOLE, User::Nobody)), codes::UNAVAILABLE);
        assert_eq!(code(&at(0, User::Nobody)), codes::UNAVAILABLE);
    }

    #[test]
    fn only_canonical_account_sids_count() {
        assert_eq!(account_sid(OWNER), account_sid(&OWNER.to_lowercase()));
        assert!(account_sid("S-1-12-1-1-2-3-4").is_some());
        assert_ne!(sid(OWNER), sid(OTHER));
        let bad = [
            "", "S", "S-1-", "S-1-5", "S-1-5-18", "S-1-5-7", "S-1-5-32-544", "S-1-1-0", "S-1-5-80-1-2-3-4",
            "S-2-5-21-1000-2000-3000-1001", "S-1-5-21-1000-2000-3000", "S-1-5-21-1000-2000-3000-1001-1",
            " S-1-5-21-1000-2000-3000-1001", "S-1-5-21-1000-2000-3000-1001 ", "S-1-5-21-1000-2000-3000-01001",
            "S-1-5-21-1000-2000-3000-+1001", "S-1-5-21-1000-2000-3000--1001", "S-1-0x5-21-1000-2000-3000-1001",
            "S-1-5-21-1000-2000-3000-4294968297", "账户名", "PC\\tester",
        ];
        for b in bad {
            assert_eq!(account_sid(b), None, "{b:?}");
        }
    }

    /// 假系统：每次枚举依次给一份清单（用完了一直给最后一份）
    struct Fake {
        snaps: Vec<Result<Snapshot, String>>,
        token: Result<Vec<u8>, String>,
        connect: Result<(), String>,
        /// 接管后多久屏幕换过来、会话进程起好
        console_after: Duration,
        agent_after: Duration,
        connected: Option<(Target, Instant)>,
        /// 接管之前会话进程在哪个会话里（依次给，用完了一直给最后一份）
        agent_before: Vec<Option<u32>>,
        /// 兜底接不接受，看着哪个会话
        watch: bool,
        watched: Option<u32>,
        /// 告诉过兜底接管返回了几次
        returned: usize,
        reads: usize,
        clock: Instant,
    }

    impl Fake {
        fn new(token: &HandoverToken) -> Self {
            Self {
                snaps: vec![Ok(snap(vec![good(1)]))],
                token: Ok(token.text().into_bytes()),
                connect: Ok(()),
                console_after: Duration::from_secs(1),
                agent_after: Duration::from_secs(3),
                connected: None,
                agent_before: vec![Some(2)],
                watch: true,
                watched: None,
                returned: 0,
                reads: 0,
                clock: Instant::now(),
            }
        }
        fn passed(&self) -> Option<Duration> {
            self.connected.map(|(_, at)| self.clock - at)
        }
    }

    impl System for Fake {
        fn snapshot(&mut self) -> Result<Snapshot, String> {
            assert!(self.connected.is_none());
            match self.snaps.len() {
                1 => self.snaps[0].clone(),
                _ => self.snaps.remove(0),
            }
        }
        fn read_token(&mut self, target: &Target, owner: &Sid, _: &dyn Fn() -> bool) -> Result<Vec<u8>, String> {
            assert_eq!((target.session, owner), (1, &sid(OWNER)));
            self.reads += 1;
            self.token.clone()
        }
        fn watch(&mut self, target: &Target) -> Result<(), String> {
            assert!(self.connected.is_none());
            self.watched = self.watch.then_some(target.session);
            self.watched.map(|_| ()).ok_or("服务正在停止".into())
        }
        fn connect_returned(&mut self, target: &Target) {
            assert_eq!(self.connected.map(|(t, _)| t), Some(*target));
            self.returned += 1;
        }
        fn connect(&mut self, target: &Target) -> Result<(), String> {
            assert!(self.connected.is_none(), "只接一次");
            assert_eq!(self.watched, Some(target.session), "接之前兜底要先看着");
            self.connected = Some((*target, self.clock));
            self.connect.clone()
        }
        fn console(&mut self) -> u32 {
            if self.passed().unwrap() >= self.console_after { 1 } else { u32::MAX }
        }
        fn agent_session(&mut self) -> Option<u32> {
            if self.connected.is_none() {
                return match self.agent_before.len() {
                    1 => self.agent_before[0],
                    _ => self.agent_before.remove(0),
                };
            }
            Some(if self.passed().unwrap() >= self.agent_after { 1 } else { 2 })
        }
        fn now(&mut self) -> Instant {
            self.clock
        }
        fn pause(&mut self, d: Duration) {
            self.clock += d;
        }
    }

    fn paired() -> Option<String> {
        Some(OWNER.into())
    }
    fn go(sys: &mut Fake, token: &HandoverToken) -> Result<Target, Refusal> {
        run(sys, token, &paired, &|| false)
    }

    #[test]
    fn takes_over_and_waits_for_the_agent() {
        let t = HandoverToken::generate();
        let mut sys = Fake::new(&t);
        assert_eq!(go(&mut sys, &t).unwrap().session, 1);
        let passed = sys.passed().unwrap();
        assert!(passed >= Duration::from_secs(3) && passed < Duration::from_secs(4));
        // 起不来：等满就回，不会一直等
        for (console, agent) in [(1000, 1), (1, 1000)] {
            let mut sys = Fake::new(&t);
            sys.console_after = Duration::from_secs(console);
            sys.agent_after = Duration::from_secs(agent);
            assert_eq!(go(&mut sys, &t).unwrap_err().code, codes::UNAVAILABLE);
            assert!(sys.passed().unwrap() < READY_LIMIT + Duration::from_secs(1));
        }
        let mut sys = Fake::new(&t);
        sys.connect = Err("系统接口出错".into());
        assert_eq!(go(&mut sys, &t).unwrap_err().code, codes::UNAVAILABLE);
    }

    /// 接管前先让兜底看着：没按时就绪、接口报错时它也已经在看着；服务正在停止就不接
    #[test]
    fn the_fallback_watches_before_connecting() {
        let t = HandoverToken::generate();
        let mut sys = Fake::new(&t);
        sys.watch = false;
        assert_eq!(go(&mut sys, &t).unwrap_err().code, codes::UNAVAILABLE);
        assert!(sys.connected.is_none());
        let mut late = Fake::new(&t);
        late.agent_after = Duration::from_secs(1000);
        let mut failed = Fake::new(&t);
        failed.connect = Err("系统接口出错".into());
        for mut sys in [late, failed] {
            assert_eq!(go(&mut sys, &t).unwrap_err().code, codes::UNAVAILABLE);
            assert_eq!(sys.watched, Some(1));
            assert_eq!(sys.returned, 1, "成功失败都要告诉兜底");
        }
        // 核对没过的不看着
        let mut sys = Fake::new(&t);
        sys.token = Ok(vec![]);
        assert!(go(&mut sys, &t).is_err());
        assert_eq!(sys.watched, None);
    }

    /// 现在就没有起好的会话进程（被人搅得起不来、正在换会话）：不接。读口令之前、接管之前各看一次
    #[test]
    fn without_a_ready_agent_nothing_is_taken_over() {
        let t = HandoverToken::generate();
        for (before, reads) in [
            (vec![None], 0),
            (vec![Some(1)], 0),
            (vec![Some(2), None], 1),
            (vec![Some(2), Some(7)], 1),
        ] {
            let mut sys = Fake::new(&t);
            sys.agent_before = before;
            assert_eq!(go(&mut sys, &t).unwrap_err().code, codes::UNAVAILABLE);
            assert_eq!((sys.reads, sys.watched, sys.connected), (reads, None, None));
        }
    }

    #[test]
    fn lock_flags() {
        assert_eq!([0, 1, -1, 2].map(is_locked), [Some(true), Some(false), None, None]);
    }

    /// 第二道核对不过，一律不接
    #[test]
    fn a_wrong_or_missing_token_never_connects() {
        let t = HandoverToken::generate();
        let text = t.text();
        let cases: Vec<(Result<Vec<u8>, String>, &str)> = vec![
            (Err("超时".into()), codes::UNAVAILABLE),
            (Ok(vec![]), codes::DENIED),
            (Ok(HandoverToken::generate().text().into_bytes()), codes::DENIED),
            (Ok(text.as_bytes()[..63].to_vec()), codes::DENIED),
            (Ok(format!("{text}\n").into_bytes()), codes::DENIED),
            (Ok(text.to_uppercase().into_bytes()), codes::DENIED),
        ];
        for (read, want) in cases {
            // 随机口令全是数字时大写和原文一样，跳过
            if read.as_deref() == Ok(text.as_bytes()) {
                continue;
            }
            let mut sys = Fake::new(&t);
            sys.token = read;
            assert_eq!(go(&mut sys, &t).unwrap_err().code, want);
            assert!(sys.connected.is_none());
        }
    }

    /// 第一道核对不过，连口令都不去读
    #[test]
    fn without_a_matching_session_nothing_is_started() {
        let t = HandoverToken::generate();
        for sid in [None, Some(String::new()), Some("S-1-5-18".into())] {
            let mut sys = Fake::new(&t);
            let r = run(&mut sys, &t, &|| sid.clone(), &|| false);
            assert_eq!(r.unwrap_err().code, codes::DENIED);
            assert_eq!((sys.reads, sys.connected), (0, None));
        }
        for first in [Err("枚举失败".into()), Ok(snap(vec![])), Ok(with(|s| s.flags = Some(FLAG_LOCKED)))] {
            let mut sys = Fake::new(&t);
            sys.snaps = vec![first];
            assert!(go(&mut sys, &t).is_err());
            assert_eq!((sys.reads, sys.connected), (0, None));
        }
    }

    /// 核对通过以后、接管之前情况变了
    #[test]
    fn changes_during_the_check_are_refused() {
        let t = HandoverToken::generate();
        let screen_taken = Snapshot { console_user: is(OTHER), ..snap(vec![good(1)]) };
        let changed = [
            (Err("枚举失败".into()), codes::UNAVAILABLE),
            (Ok(snap(vec![])), codes::NOT_FOUND),
            (Ok(with(|s| s.state = Some(DISCONNECTED))), codes::NOT_FOUND),
            (Ok(with(|s| s.user = is(OTHER))), codes::NOT_FOUND),
            (Ok(with(|s| s.flags = Some(FLAG_LOCKED))), codes::LOCKED),
            (Ok(snap(vec![good(1), good(3)])), codes::BUSY),
            (Ok(screen_taken), codes::BUSY),
            // 换成了另一个会话；同一个会话被别的电脑接走又活动了；会话号被重新用上
            (Ok(snap(vec![good(7)])), codes::UNAVAILABLE),
            (Ok(with(|s| s.connect_time += 1)), codes::UNAVAILABLE),
            (Ok(with(|s| s.logon_time += 1)), codes::UNAVAILABLE),
            (Ok(Snapshot { console: 5, ..snap(vec![good(1)]) }), codes::UNAVAILABLE),
        ];
        for (second, want) in changed {
            let mut sys = Fake::new(&t);
            sys.snaps = vec![Ok(snap(vec![good(1)])), second.clone()];
            assert_eq!(go(&mut sys, &t).unwrap_err().code, want, "{second:?}");
            assert_eq!((sys.reads, sys.connected), (1, None));
        }
    }

    #[test]
    fn revoked_or_cancelled_in_the_middle_never_connects() {
        let t = HandoverToken::generate();
        // 第二次查时已被撤销、换了账户重新登记
        for later in [None, Some(OTHER.to_string())] {
            let mut sys = Fake::new(&t);
            let asked = Cell::new(0);
            let lookup = || {
                asked.set(asked.get() + 1);
                if asked.get() == 1 { paired() } else { later.clone() }
            };
            assert_eq!(run(&mut sys, &t, &lookup, &|| false).unwrap_err().code, codes::DENIED);
            assert_eq!((asked.get(), sys.connected), (2, None));
        }
        // 主控端走了：读口令之前、接管之前各看一次
        for (at, reads) in [(1, 0), (2, 1)] {
            let mut sys = Fake::new(&t);
            let asked = Cell::new(0);
            let gone = || {
                asked.set(asked.get() + 1);
                asked.get() >= at
            };
            assert_eq!(run(&mut sys, &t, &paired, &gone).unwrap_err().code, codes::UNAVAILABLE);
            assert_eq!((sys.reads, sys.connected), (reads, None));
        }
    }

    #[test]
    fn messages_carry_no_account_or_token() {
        let t = HandoverToken::generate();
        let mut sys = Fake::new(&t);
        sys.token = Ok(HandoverToken::generate().text().into_bytes());
        let r = go(&mut sys, &t).unwrap_err();
        for secret in [OWNER, &t.text()] {
            assert!(!r.message.contains(secret));
        }
        let resp = Response::from(r.clone());
        assert_eq!(resp, Response::Error { code: "denied".into(), message: r.message });
    }

    #[test]
    fn rate_limits() {
        let start = Instant::now();
        let desk = Arc::new(Desk::default());
        for i in 0..LIMIT_PER_CONTROLLER as u64 {
            drop(desk.begin(&[1; 32], start + Duration::from_secs(i)).ok().unwrap());
        }
        let late = start + Duration::from_secs(10);
        assert_eq!(desk.begin(&[1; 32], late).err().unwrap().code, codes::RATE_LIMITED);
        // 别的主控端还能用，直到总数用完
        for _ in 0..LIMIT_TOTAL - LIMIT_PER_CONTROLLER {
            drop(desk.begin(&[2; 32], late).ok().unwrap());
        }
        assert!(desk.begin(&[3; 32], late).is_err());
        // 最早的一次过期了，空出一个；被限住的那几次没有计数
        let next = start + LIMIT_WINDOW;
        drop(desk.begin(&[1; 32], next).ok().unwrap());
        assert!(desk.begin(&[1; 32], next).is_err());
        // 全过期以后不留记录
        drop(desk.begin(&[9; 32], next + LIMIT_WINDOW * 2).ok().unwrap());
        assert_eq!(desk.taken.lock().unwrap().each.len(), 1);
    }

    #[test]
    fn one_at_a_time() {
        let desk = Arc::new(Desk::default());
        let now = Instant::now();
        let ticket = desk.begin(&[1; 32], now).ok().unwrap();
        assert_eq!(desk.begin(&[2; 32], now).err().unwrap().code, codes::RATE_LIMITED);
        drop(ticket);
        assert!(desk.begin(&[2; 32], now).is_ok());
    }
}
