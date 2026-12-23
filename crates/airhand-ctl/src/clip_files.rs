//! 本机复制的文件公告给被控端（docs/specs/stream-clipboard.md 第 3 步，Mac → Windows）。
//!
//! 公告、列目录、按段读取、不跟随链接、核对大小和修改时间都由 airhand-link 做（`files::LocalFs`）。这里只加一样它没有的：
//! **撤销**。库最多留着最近两个公告，整个连接期间对方都能来取；它的 `withdraw`（`Command::ClipboardCleared`）只是不再等
//! 对方放好，不拦读取。所以不走 `ClipboardSync::poll` 返回 `Clip::Files` 那条路（那条路里 `LocalFs` 由库自己建，插不进手），
//! 改用 `ControllerService::offer_files`：交给它的 [`Provider`] 是包了一层的 [`Leased`]，本机剪贴板换成别的东西以后
//! 就不再给。
//!
//! 被控端是不可信的一方，所以撤销要有绝对的终点（[`Lease`]）：撤销那一刻正在传的文件可以传完，最多到 [`REVOKE_GRACE`]，
//! 读取不续期；别的文件不再给开，也不再列目录。代价是撤销会打断正在粘贴的文件夹：资源管理器一个一个来取，还没轮到的取不到，
//! 界面照文件出错提示使用者重新复制。
//!
//! 另外两样也在这一层做：列目录限并发和频率（[`Listing`]，库里没有限制）；文件夹里的链接不列出去（库会带上它指向的
//! 完整路径，里面有用户名和目录结构；被控端本来就跳过链接）。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use airhand_link::files::{LocalFs, Provider};
use airhand_proto::files::{FileEntry, FileError, FileKind};

/// 撤销以后，已经在传的文件最多还能传这么久（从撤销那一刻算，不续期）。100 Mbps 时大约够传 3.7 GB；再长的话，
/// 使用者以为已经收回的文件暴露得太久
pub const REVOKE_GRACE: Duration = Duration::from_secs(5 * 60);
/// 撤销之前这么久以内有人列过、读过，就当作有粘贴被打断，要告诉使用者。更早的不算：对方剪贴板里还留着那几项，
/// 它自己的程序来看一眼不该弹提示
const PASTE_RECENT: Duration = Duration::from_secs(10);

/// 取现在的时刻（测试里换成假的）
type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;
/// 有粘贴因为撤销断在半路：给出文件名（是对方请求里写的，不可信）。一个公告最多报一次
pub(crate) type Interrupted = Arc<dyn Fn(&str) + Send + Sync>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------------------------------------------------------------- 撤销

/// 一个公告还给不给
struct Lease {
    state: Mutex<LeaseState>,
    clock: Clock,
    interrupted: Interrupted,
}

#[derive(Default)]
struct LeaseState {
    /// 正在传的文件：路径 → 几条流（库限制同时最多 8 条）
    active: HashMap<Vec<String>, usize>,
    /// 上一次列目录、读内容
    last_used: Option<Instant>,
    revoked: Option<Revoked>,
}

struct Revoked {
    deadline: Instant,
    /// 撤销那一刻正在传的：流断了可以重新打开，从断点接着传
    resumable: HashSet<Vec<String>>,
    /// 有粘贴被打断时要告诉使用者（报过就清掉）
    report: bool,
}

impl Lease {
    fn new(clock: Clock, interrupted: Interrupted) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            clock,
            interrupted,
        })
    }

    fn revoke(&self) {
        let now = (self.clock)();
        let mut s = lock(&self.state);
        if s.revoked.is_some() {
            return;
        }
        s.revoked = Some(Revoked {
            deadline: now + REVOKE_GRACE,
            resumable: s.active.keys().cloned().collect(),
            report: !s.active.is_empty()
                || s.last_used
                    .is_some_and(|t| now.saturating_duration_since(t) <= PASTE_RECENT),
        });
    }

    /// 能不能列目录：撤销以后一律不能
    fn check_list(&self, path: &[String]) -> Result<(), FileError> {
        let now = (self.clock)();
        let mut s = lock(&self.state);
        if s.revoked.is_none() {
            s.last_used = Some(now);
            return Ok(());
        }
        self.report(s, path);
        Err(FileError::Expired)
    }

    fn may_open(&self, s: &LeaseState, path: &[String]) -> Result<(), FileError> {
        match &s.revoked {
            Some(r) if (self.clock)() >= r.deadline || !r.resumable.contains(path) => {
                // 库会把打不开的文件报给界面，这里不用报
                Err(FileError::Expired)
            }
            _ => Ok(()),
        }
    }

    fn check_open(&self, path: &[String]) -> Result<(), FileError> {
        self.may_open(&lock(&self.state), path)
    }

    /// 文件打开了，登记成正在传的。打开期间撤销了的不算数
    fn opened(self: &Arc<Self>, path: &[String]) -> Result<Transfer, FileError> {
        let mut s = lock(&self.state);
        self.may_open(&s, path)?;
        *s.active.entry(path.to_vec()).or_default() += 1;
        s.last_used = Some((self.clock)());
        Ok(Transfer {
            lease: self.clone(),
            path: path.to_vec(),
        })
    }

    fn check_read(&self, path: &[String]) -> std::io::Result<()> {
        let now = (self.clock)();
        let mut s = lock(&self.state);
        s.last_used = Some(now);
        if s.revoked.as_ref().is_some_and(|r| now >= r.deadline) {
            self.report(s, path);
            return Err(std::io::Error::other("the offer was withdrawn"));
        }
        Ok(())
    }

    fn report(&self, mut s: MutexGuard<'_, LeaseState>, path: &[String]) {
        let report = s
            .revoked
            .as_mut()
            .is_some_and(|r| std::mem::take(&mut r.report));
        drop(s);
        if report {
            (self.interrupted)(path.last().map_or("", String::as_str));
        }
    }
}

/// 正在传的一条流；丢掉时销掉登记
struct Transfer {
    lease: Arc<Lease>,
    path: Vec<String>,
}

impl Drop for Transfer {
    fn drop(&mut self) {
        let mut s = lock(&self.lease.state);
        if let Some(n) = s.active.get_mut(&self.path) {
            *n -= 1;
            if *n == 0 {
                s.active.remove(&self.path);
            }
        }
    }
}

// ---------------------------------------------------------------- 列目录的限制

/// 列目录的上限。正常的粘贴一项一项地列，一棵树最多十万项（协议的 `MAX_TREE`），碰不到这些
#[derive(Clone, Copy)]
struct ListLimits {
    /// 同时列几个目录
    running: usize,
    /// 再多几个排队等；还多的直接回忙。每个都占着一条阻塞线程，不能让对方占光
    waiting: usize,
    /// 排队最多等多久（磁盘卡住时）
    wait: Duration,
    /// 一共能先列多少项，用掉以后每秒补多少项
    burst: f64,
    per_sec: f64,
}

/// 40 万项是四棵最大的树；每秒 4000 项大约只占一个核的百分之几
const LIST_LIMITS: ListLimits = ListLimits {
    running: 2,
    waiting: 14,
    wait: Duration::from_secs(5),
    burst: 400_000.0,
    per_sec: 4_000.0,
};

/// 一个公告的列目录限制
struct Listing {
    limits: ListLimits,
    clock: Clock,
    state: Mutex<ListState>,
    changed: Condvar,
}

struct ListState {
    running: usize,
    /// 排队的，先来先列
    queue: VecDeque<u64>,
    next: u64,
    /// 还能列多少项。列完才知道有几项，所以会欠账，补回来之前都回忙
    budget: f64,
    refilled: Instant,
}

impl Listing {
    fn new(limits: ListLimits, clock: Clock) -> Self {
        let refilled = clock();
        Self {
            limits,
            clock,
            state: Mutex::new(ListState {
                running: 0,
                queue: VecDeque::new(),
                next: 0,
                budget: limits.burst,
                refilled,
            }),
            changed: Condvar::new(),
        }
    }

    /// 阻塞（最多 `limits.wait`）
    fn enter(&self) -> Result<ListSlot<'_>, FileError> {
        let now = (self.clock)();
        let mut s = lock(&self.state);
        let gained = now.saturating_duration_since(s.refilled).as_secs_f64() * self.limits.per_sec;
        s.budget = (s.budget + gained).min(self.limits.burst);
        s.refilled = now;
        let full = s.running >= self.limits.running;
        if s.budget <= 0.0 || (full && s.queue.len() >= self.limits.waiting) {
            return Err(FileError::Busy);
        }
        let me = s.next;
        s.next += 1;
        s.queue.push_back(me);
        let (mut s, _) = self
            .changed
            .wait_timeout_while(s, self.limits.wait, |s| {
                s.running >= self.limits.running || s.queue.front() != Some(&me)
            })
            .unwrap_or_else(PoisonError::into_inner);
        let ours = s.running < self.limits.running && s.queue.front() == Some(&me);
        s.queue.retain(|t| *t != me);
        if ours {
            s.running += 1;
        }
        drop(s);
        self.changed.notify_all();
        if ours {
            Ok(ListSlot(self))
        } else {
            Err(FileError::Busy)
        }
    }
}

/// 正在列一个目录
struct ListSlot<'a>(&'a Listing);

impl ListSlot<'_> {
    fn charge(&self, entries: usize) {
        lock(&self.0.state).budget -= entries as f64 + 1.0;
    }
}

impl Drop for ListSlot<'_> {
    fn drop(&mut self) {
        lock(&self.0.state).running -= 1;
        self.0.changed.notify_all();
    }
}

// ---------------------------------------------------------------- 交给库的 Provider

/// 能撤销、列目录有限制、不列链接的 [`Provider`]
struct Leased<P> {
    inner: P,
    lease: Arc<Lease>,
    listing: Listing,
}

impl<P: Provider> Provider for Leased<P> {
    fn items(&self) -> Vec<FileEntry> {
        self.inner.items()
    }

    fn read_dir(&self, path: &[String]) -> Result<Vec<FileEntry>, FileError> {
        let slot = self.listing.enter()?;
        self.lease.check_list(path)?;
        let listed = self.inner.read_dir(path);
        slot.charge(listed.as_ref().map_or(0, Vec::len));
        drop(slot);
        let mut entries = listed?;
        // 列的时候撤销了：结果也不给
        self.lease.check_list(path)?;
        // 整项去掉，不是只清掉目标：链接的名字对方也用不上
        entries.retain(|e| e.kind != FileKind::Link && e.target.is_none());
        Ok(entries)
    }

    fn open(
        &self,
        path: &[String],
        offset: u64,
    ) -> Result<(Box<dyn Read + Send>, FileEntry), FileError> {
        self.lease.check_open(path)?;
        let (reader, entry) = self.inner.open(path, offset)?;
        let transfer = self.lease.opened(path)?;
        Ok((Box::new(LeasedReader { reader, transfer }), entry))
    }
}

struct LeasedReader {
    reader: Box<dyn Read + Send>,
    transfer: Transfer,
}

impl Read for LeasedReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.transfer.lease.check_read(&self.transfer.path)?;
        self.reader.read(buf)
    }
}

// ---------------------------------------------------------------- 一个会话的公告

/// 一个会话里本机文件的公告：同一时刻只有最新的一个有效
pub(crate) struct Offers {
    state: Mutex<OfferState>,
    clock: Clock,
    interrupted: Interrupted,
}

#[derive(Default)]
struct OfferState {
    /// 每次公告、撤销都加一：准备公告要查文件（可能很慢），准备好时已经不是最新的就不公告
    generation: u64,
    current: Option<Arc<Lease>>,
    /// 不再公告了（关掉了剪贴板共享、会话结束）
    closed: bool,
}

impl Offers {
    pub(crate) fn new(interrupted: Interrupted) -> Self {
        Self {
            state: Mutex::default(),
            clock: Arc::new(Instant::now),
            interrupted,
        }
    }

    /// 撤销现在的公告，返回新的编号（接着要公告的话交给 [`Offers::offer`]）
    pub(crate) fn revoke(&self) -> u64 {
        Self::revoke_in(&mut lock(&self.state))
    }

    fn revoke_in(s: &mut OfferState) -> u64 {
        if let Some(l) = s.current.take() {
            l.revoke();
        }
        s.generation += 1;
        s.generation
    }

    /// 撤销，以后也不再公告
    pub(crate) fn close(&self) {
        let mut s = lock(&self.state);
        s.closed = true;
        Self::revoke_in(&mut s);
    }

    /// 查这些文件、公告出去。返回公告了几项：不存在的、重名的不算；已经有更新的内容、一项都没有时为 0。
    /// 阻塞（查文件的大小和修改时间），在阻塞线程上调。`send` 真的公告（拿着锁调：之后的撤销一定拦得住它）
    pub(crate) fn offer(
        &self,
        generation: u64,
        paths: &[PathBuf],
        send: impl FnOnce(Arc<dyn Provider>) -> bool,
    ) -> usize {
        let inner = LocalFs::new(paths);
        let count = inner.items().len();
        if count == 0 {
            return 0;
        }
        let lease = Lease::new(self.clock.clone(), self.interrupted.clone());
        let provider = Arc::new(Leased {
            inner,
            lease: lease.clone(),
            listing: Listing::new(LIST_LIMITS, self.clock.clone()),
        });
        let mut s = lock(&self.state);
        if s.closed || s.generation != generation || !send(provider) {
            return 0;
        }
        s.current = Some(lease);
        count
    }
}

/// 剪贴板里的文件为什么传不了（[`crate::Event::ClipboardFileError`]）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileFailure {
    /// 被删了、改名了
    NotFound,
    /// 没有读取权限
    Denied,
    /// 复制以后文件变了
    Changed,
    /// 读的时候出错
    Io,
    /// 只能走中继，又超过了中继允许的大小
    TooLarge,
    /// 本机剪贴板已经换成了别的内容
    Expired,
    Other,
}

impl From<FileError> for FileFailure {
    fn from(e: FileError) -> Self {
        match e {
            FileError::NotFound => Self::NotFound,
            FileError::Denied => Self::Denied,
            FileError::Changed => Self::Changed,
            FileError::Io => Self::Io,
            FileError::TooLarge => Self::TooLarge,
            FileError::Expired => Self::Expired,
            _ => Self::Other,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    /// 临时目录（测试结束时删掉）
    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("airhand-ctl-files-{}-{n}", std::process::id()));
            std::fs::create_dir_all(dir.join("folder")).unwrap();
            std::fs::write(dir.join("folder/a.txt"), b"aaaa").unwrap();
            std::fs::write(dir.join("folder/b.txt"), b"bbbb").unwrap();
            Self(dir)
        }
        fn folder(&self) -> Vec<PathBuf> {
            vec![self.0.join("folder")]
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn p(s: &[&str]) -> Vec<String> {
        s.iter().map(|s| s.to_string()).collect()
    }

    /// 假时钟
    #[derive(Clone)]
    struct Time(Arc<Mutex<Instant>>);

    impl Time {
        fn new() -> Self {
            Self(Arc::new(Mutex::new(Instant::now())))
        }
        fn pass(&self, d: Duration) {
            *lock(&self.0) += d;
        }
        fn clock(&self) -> Clock {
            let t = self.0.clone();
            Arc::new(move || *lock(&t))
        }
    }

    struct Rig {
        offers: Offers,
        time: Time,
        /// 报给界面的「粘贴被打断」
        interrupted: Arc<Mutex<Vec<String>>>,
    }

    fn rig() -> Rig {
        let time = Time::new();
        let interrupted = Arc::new(Mutex::new(Vec::new()));
        let sink = interrupted.clone();
        let mut offers = Offers::new(Arc::new(move |n| lock(&sink).push(n.to_string())));
        offers.clock = time.clock();
        Rig {
            offers,
            time,
            interrupted,
        }
    }

    /// 公告出去，拿到交给库的那个 Provider
    fn offered(offers: &Offers, paths: &[PathBuf]) -> Arc<dyn Provider> {
        let mut got = None;
        let generation = offers.revoke();
        assert_eq!(
            offers.offer(generation, paths, |p| {
                got = Some(p);
                true
            }),
            paths.len()
        );
        got.unwrap()
    }

    fn refused(files: &Arc<dyn Provider>, path: &[&str]) -> bool {
        files.open(&p(path), 0).err() == Some(FileError::Expired)
    }

    #[test]
    fn revoked_offer_gives_nothing() {
        let t = Temp::new();
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        assert_eq!(files.read_dir(&p(&["folder"])).unwrap().len(), 2);
        r.offers.revoke();
        assert_eq!(files.read_dir(&p(&["folder"])), Err(FileError::Expired));
        assert!(refused(&files, &["folder", "a.txt"]));
        // 新的公告不会让旧的活过来
        let newer = offered(&r.offers, &t.folder());
        assert!(newer.open(&p(&["folder", "a.txt"]), 0).is_ok());
        assert!(refused(&files, &["folder", "a.txt"]));
    }

    /// 撤销时正在传的读得完，断了也能从断点重开；别的文件（传完了的也算）、撤销后新放进去的、列目录都不给
    #[test]
    fn only_transfers_in_progress_survive_a_revoke() {
        let t = Temp::new();
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        drop(files.open(&p(&["folder", "b.txt"]), 0).unwrap());
        let (mut a, _) = files.open(&p(&["folder", "a.txt"]), 0).unwrap();
        a.read_exact(&mut [0; 1]).unwrap();
        r.offers.revoke();
        std::fs::write(t.0.join("folder/new.txt"), b"new").unwrap();
        assert!(refused(&files, &["folder", "b.txt"]));
        assert!(refused(&files, &["folder", "new.txt"]));
        assert_eq!(files.read_dir(&p(&["folder"])), Err(FileError::Expired));
        let mut rest = Vec::new();
        a.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"aaa");
        drop(a);
        assert!(files.open(&p(&["folder", "a.txt"]), 2).is_ok());
    }

    /// 截止时间从撤销那一刻算，一直不停地读、再撤销一次都不续期
    #[test]
    fn reading_does_not_extend_the_deadline() {
        let t = Temp::new();
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        let (mut a, _) = files.open(&p(&["folder", "a.txt"]), 0).unwrap();
        r.time.pass(REVOKE_GRACE * 10);
        r.offers.revoke();
        let step = REVOKE_GRACE / 4;
        for _ in 0..3 {
            r.time.pass(step);
            a.read_exact(&mut [0; 1]).unwrap();
            r.offers.revoke();
        }
        r.time.pass(step);
        // 还剩一个字节也不给
        assert!(a.read(&mut [0; 1]).is_err());
        assert!(refused(&files, &["folder", "a.txt"]));
    }

    /// 打断了粘贴：报给界面一次。没有人在粘贴时，对方来看剩下的那几项不报
    #[test]
    fn interrupted_paste_is_reported_once() {
        let t = Temp::new();
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        files.read_dir(&p(&["folder"])).unwrap();
        r.offers.revoke();
        for _ in 0..3 {
            assert!(files.read_dir(&p(&["folder"])).is_err());
        }
        assert_eq!(*lock(&r.interrupted), ["folder"]);

        let files = offered(&r.offers, &t.folder());
        files.read_dir(&p(&["folder"])).unwrap();
        r.time.pass(PASTE_RECENT + Duration::from_secs(1));
        r.offers.revoke();
        assert!(files.read_dir(&p(&["folder"])).is_err());
        assert_eq!(lock(&r.interrupted).len(), 1);

        // 传到截止时间还没传完
        let files = offered(&r.offers, &t.folder());
        let (mut a, _) = files.open(&p(&["folder", "a.txt"]), 0).unwrap();
        r.offers.revoke();
        r.time.pass(REVOKE_GRACE);
        assert!(a.read(&mut [0; 1]).is_err());
        assert_eq!(*lock(&r.interrupted), ["folder", "a.txt"]);
    }

    /// 要不存在的文件不算正在传，撤销后不能靠它接着读
    #[test]
    fn failed_open_is_not_a_paste() {
        let t = Temp::new();
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        assert_eq!(
            files.open(&p(&["folder", "missing"]), 0).err(),
            Some(FileError::NotFound)
        );
        r.offers.revoke();
        std::fs::write(t.0.join("folder/missing"), b"x").unwrap();
        assert!(refused(&files, &["folder", "missing"]));
        assert!(refused(&files, &["folder", "a.txt"]));
    }

    /// 查文件期间剪贴板又变了：不公告；都不存在、库没收：0 项；关掉以后不再公告，已有的撤销
    #[test]
    fn stale_or_empty_offers_are_not_sent() {
        let t = Temp::new();
        let offers = rig().offers;
        let old = offers.revoke();
        let newer = offers.revoke();
        assert_eq!(offers.offer(old, &t.folder(), |_| panic!("不该公告")), 0);
        let missing = [t.0.join("missing")];
        assert_eq!(offers.offer(newer, &missing, |_| panic!("不该公告")), 0);
        assert_eq!(offers.offer(newer, &t.folder(), |_| false), 0);
        let some = [t.0.join("folder"), t.0.join("missing")];
        assert_eq!(offers.offer(newer, &some, |_| true), 1);

        let files = offered(&offers, &t.folder());
        offers.close();
        assert!(refused(&files, &["folder", "a.txt"]));
        let after = offers.revoke();
        assert_eq!(offers.offer(after, &t.folder(), |_| panic!("不该公告")), 0);
    }

    /// 文件夹里的链接整项不列：名字、指向的路径都不出去，也打不开
    #[cfg(unix)]
    #[test]
    fn links_are_not_listed() {
        let t = Temp::new();
        std::os::unix::fs::symlink("/etc/hosts", t.0.join("folder/link")).unwrap();
        std::os::unix::fs::symlink("/etc", t.0.join("folder/dirlink")).unwrap();
        // 库自己会带上目标（这一条不成立了，说明库改了，可以不用这层）
        let raw = LocalFs::new(&t.folder()).read_dir(&p(&["folder"])).unwrap();
        assert!(
            raw.iter()
                .any(|e| e.target.as_deref() == Some("/etc/hosts"))
        );
        let r = rig();
        let files = offered(&r.offers, &t.folder());
        let names: Vec<_> = files
            .read_dir(&p(&["folder"]))
            .unwrap()
            .iter()
            .map(|e| e.name().to_string())
            .collect();
        assert_eq!(names, ["a.txt", "b.txt"]);
        assert!(files.open(&p(&["folder", "link"]), 0).is_err());
    }

    /// 列目录要等放行的假 Provider，记下同时有几个在列
    #[derive(Default)]
    struct Slow {
        gate: Mutex<bool>,
        opened: Condvar,
        now: AtomicU32,
        most: AtomicU32,
        entries: usize,
    }

    struct SlowFs(Arc<Slow>);

    impl Provider for SlowFs {
        fn items(&self) -> Vec<FileEntry> {
            Vec::new()
        }
        fn read_dir(&self, _: &[String]) -> Result<Vec<FileEntry>, FileError> {
            let n = self.0.now.fetch_add(1, Ordering::SeqCst) + 1;
            self.0.most.fetch_max(n, Ordering::SeqCst);
            drop(
                self.0
                    .opened
                    .wait_while(lock(&self.0.gate), |open| !*open)
                    .unwrap(),
            );
            self.0.now.fetch_sub(1, Ordering::SeqCst);
            let entry = FileEntry {
                path: vec!["x".into()],
                kind: FileKind::File,
                size: 0,
                mtime: None,
                target: None,
            };
            Ok(vec![entry; self.0.entries])
        }
        fn open(
            &self,
            _: &[String],
            _: u64,
        ) -> Result<(Box<dyn Read + Send>, FileEntry), FileError> {
            Err(FileError::NotFound)
        }
    }

    fn limited(slow: &Arc<Slow>, limits: ListLimits, time: &Time) -> Arc<Leased<SlowFs>> {
        Arc::new(Leased {
            inner: SlowFs(slow.clone()),
            lease: Lease::new(time.clock(), Arc::new(|_| {})),
            listing: Listing::new(limits, time.clock()),
        })
    }

    #[test]
    fn concurrent_listings_are_limited() {
        let slow = Arc::new(Slow::default());
        let limits = ListLimits {
            running: 2,
            waiting: 3,
            wait: Duration::from_secs(20),
            ..LIST_LIMITS
        };
        let files = limited(&slow, limits, &Time::new());
        let threads: Vec<_> = (0..5)
            .map(|_| {
                let files = files.clone();
                std::thread::spawn(move || files.read_dir(&p(&["d"])).is_ok())
            })
            .collect();
        // 等两个在列、三个在排队
        let begin = Instant::now();
        while lock(&files.listing.state).queue.len() < 3 || slow.now.load(Ordering::SeqCst) < 2 {
            assert!(begin.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(5));
        }
        // 再来的马上回忙
        assert_eq!(files.read_dir(&p(&["d"])), Err(FileError::Busy));
        *lock(&slow.gate) = true;
        slow.opened.notify_all();
        assert!(threads.into_iter().all(|t| t.join().unwrap()));
        assert_eq!(slow.most.load(Ordering::SeqCst), 2);
        assert!(files.read_dir(&p(&["d"])).is_ok());
    }

    #[test]
    fn listing_rate_is_limited() {
        let slow = Arc::new(Slow {
            gate: Mutex::new(true),
            entries: 9,
            ..Slow::default()
        });
        let limits = ListLimits {
            burst: 25.0,
            per_sec: 1.0,
            ..LIST_LIMITS
        };
        let time = Time::new();
        let files = limited(&slow, limits, &time);
        // 每次 10（9 项加目录自己）：三次以后欠 5
        for _ in 0..3 {
            assert!(files.read_dir(&p(&["d"])).is_ok());
        }
        assert_eq!(files.read_dir(&p(&["d"])), Err(FileError::Busy));
        time.pass(Duration::from_secs(4));
        assert_eq!(files.read_dir(&p(&["d"])), Err(FileError::Busy));
        time.pass(Duration::from_secs(2));
        assert!(files.read_dir(&p(&["d"])).is_ok());
        assert_eq!(files.read_dir(&p(&["d"])), Err(FileError::Busy));
    }
}
