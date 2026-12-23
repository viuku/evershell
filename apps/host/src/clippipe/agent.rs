//! 会话进程（`--agent`，SYSTEM）一侧：在本会话的管道上等图标程序，经它放、读剪贴板里的文件。
//! 借自 airhand v0.5.1 `winsvc/clip.rs` 的「被控端一侧」，来源和差异见 `super` 的说明。

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use airhand_link::files::{Provider, RemoteFile, RemoteOffer};
use airhand_proto::files::{FileEntry, FileError};
use tracing::{debug, info, warn};

use super::{
    COPIED_WAIT, Conn, CopiedError, Frame, KEEP_OFFERS, LIST_WAIT, Limits, Msg, READ_CHUNK, READ_WAIT, os, pump,
};
use crate::throttle::Throttle;

/// 建不成管道（或者下一个实例）时隔多久再试
const RETRY: Duration = Duration::from_secs(2);
/// 一条连接上同时打开的对方的文件最多几个。粘贴时一个一个读，读完就关
const MAX_FILES: usize = 64;

#[derive(Default)]
pub(super) struct AgentSide {
    conn: Mutex<Option<Arc<Conn>>>,
    /// 放进剪贴板的公告（图标程序按 key 来取）
    offers: Mutex<Vec<Placed>>,
}

struct Placed {
    key: u64,
    offer: RemoteOffer,
    /// 已经告诉主控端放好了：只说一次，图标程序那边重复说的不转
    ready: bool,
}

/// 一条连接上图标程序在读的对方的文件。编号是图标程序自己选的，每条连接各记各的
type Files = Mutex<HashMap<u64, Arc<tokio::sync::Mutex<RemoteFile>>>>;

impl AgentSide {
    /// 新连上来的图标程序：之后只认它，之前那条连接关掉
    pub(super) fn attach(&self, conn: Arc<Conn>) {
        if let Some(old) = self.conn.lock().unwrap().replace(conn) {
            old.shutdown();
        }
    }

    /// 一条连接断了：还是当前这条才清掉（后连上来的那个不受影响）。返回清没清
    pub(super) fn detach(&self, conn: &Arc<Conn>) -> bool {
        let mut current = self.conn.lock().unwrap();
        if current.as_ref().is_some_and(|x| Arc::ptr_eq(x, conn)) {
            *current = None;
            return true;
        }
        false
    }

    fn current(&self) -> Option<Arc<Conn>> {
        self.conn.lock().unwrap().clone()
    }

    fn is_current(&self, conn: &Arc<Conn>) -> bool {
        self.conn.lock().unwrap().as_ref().is_some_and(|x| Arc::ptr_eq(x, conn))
    }
}

fn agent() -> &'static Arc<AgentSide> {
    static A: OnceLock<Arc<AgentSide>> = OnceLock::new();
    A.get_or_init(Arc::default)
}

fn tray() -> Option<Arc<Conn>> {
    agent().current()
}

/// 主控端复制的文件：交给图标程序放进剪贴板（见模块说明）。没有图标程序时不放（告诉主控端放好了，别让它等）
pub fn place(offer: RemoteOffer) {
    let key = offer.key();
    let Some(conn) = tray() else {
        debug!("没有图标程序，主控端复制的文件不放进剪贴板");
        return offer.ready();
    };
    let items = offer.items().to_vec();
    {
        let mut offers = agent().offers.lock().unwrap();
        offers.retain(|p| p.key != key);
        offers.push(Placed {
            key,
            offer: offer.clone(),
            ready: false,
        });
        while offers.len() > KEEP_OFFERS {
            offers.remove(0);
        }
    }
    if !conn.send(Msg::Place { key, items }, Vec::new()) {
        offer.ready();
    }
}

/// 剪贴板里还是公告 `key` 的话拿掉
pub fn withdraw(key: u64) {
    if let Some(conn) = tray() {
        conn.send(Msg::Withdraw { key }, Vec::new());
    }
    agent().offers.lock().unwrap().retain(|p| p.key != key);
}

/// 本机剪贴板里复制的文件：请图标程序以登录的用户的身份读（见模块说明）。阻塞的。没有图标程序时是 `None`
/// （调用的一方以系统身份看一眼剪贴板里有没有路径清单；只看清单，不读文件的内容，也不会公告：读本机文件一定要经图标程序，
/// 见 [`provider`]）。图标程序一直不回答（[`COPIED_WAIT`]）当作没有复制文件
pub fn copied_files() -> Option<Result<Option<Vec<PathBuf>>, arboard::Error>> {
    let conn = tray()?;
    let Some(f) = conn.call(|req| Msg::ReadCopied { req }, COPIED_WAIT) else {
        static SILENT: Throttle = Throttle::new();
        if let Some(n) = SILENT.note() {
            warn!("图标程序没有回答剪贴板里复制了哪些文件{n}");
        }
        return Some(Ok(None));
    };
    Some(match f.msg {
        Msg::Copied { error: Some(e), .. } => Err(copied_error(e)),
        Msg::Copied { paths, .. } => Ok((!paths.is_empty()).then_some(paths)),
        _ => Ok(None),
    })
}

/// 图标程序说读不了：上游会把这个错误写进日志、`status` 也看得到，所以说明文字一律是我们自己的
fn copied_error(e: CopiedError) -> arboard::Error {
    match e {
        CopiedError::Occupied => arboard::Error::ClipboardOccupied,
        CopiedError::Other => arboard::Error::Unknown {
            description: "图标程序无法读取剪贴板".into(),
        },
    }
}

/// 本机复制的这些路径：交给图标程序读（见模块说明）。没有图标程序、一个都不在了时是 `None`（不公告）
pub async fn provider(paths: Vec<PathBuf>) -> Option<Arc<dyn Provider>> {
    let Some(conn) = tray() else {
        info!("没有图标程序，本机复制的文件不公告");
        return None;
    };
    tokio::task::spawn_blocking(move || {
        let id = conn.id();
        let f = conn.call(|req| Msg::Local { req, id, paths }, LIST_WAIT)?;
        let Msg::Items { items, .. } = f.msg else {
            return None;
        };
        if items.is_empty() {
            conn.send(Msg::LocalDrop { id }, Vec::new());
            return None;
        }
        Some(Arc::new(TrayFs { conn, id, items }) as Arc<dyn Provider>)
    })
    .await
    .ok()
    .flatten()
}

/// 图标程序读的本机文件（见模块说明）
pub(super) struct TrayFs {
    pub(super) conn: Arc<Conn>,
    pub(super) id: u64,
    pub(super) items: Vec<FileEntry>,
}

impl Provider for TrayFs {
    fn items(&self) -> Vec<FileEntry> {
        self.items.clone()
    }

    fn read_dir(&self, path: &[String]) -> Result<Vec<FileEntry>, FileError> {
        let id = self.id;
        let path = path.to_vec();
        let f = self
            .conn
            .call(|req| Msg::LocalList { req, id, path }, LIST_WAIT)
            .ok_or(FileError::Io)?;
        match f.msg {
            Msg::Listed { error: Some(e), .. } => Err(e),
            Msg::Listed { entries, .. } => Ok(entries),
            _ => Err(FileError::Io),
        }
    }

    fn open(&self, path: &[String], offset: u64) -> Result<(Box<dyn Read + Send>, FileEntry), FileError> {
        let (id, file) = (self.id, self.conn.id());
        let path = path.to_vec();
        let f = self
            .conn
            .call(
                |req| Msg::LocalOpen {
                    req,
                    id,
                    file,
                    path,
                    offset,
                },
                READ_WAIT,
            )
            .ok_or(FileError::Io)?;
        match f.msg {
            Msg::Opened { entry: Some(entry), .. } => Ok((
                Box::new(TrayReader {
                    conn: self.conn.clone(),
                    file,
                    eof: false,
                }),
                entry,
            )),
            Msg::Opened { error, .. } => Err(error.unwrap_or(FileError::Io)),
            _ => Err(FileError::Io),
        }
    }
}

impl Drop for TrayFs {
    fn drop(&mut self) {
        self.conn.send(Msg::LocalDrop { id: self.id }, Vec::new());
    }
}

/// 图标程序打开的一个本机文件
struct TrayReader {
    conn: Arc<Conn>,
    file: u64,
    eof: bool,
}

impl Read for TrayReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.eof || buf.is_empty() {
            return Ok(0);
        }
        let (file, len) = (self.file, buf.len().min(READ_CHUNK) as u32);
        let f = self
            .conn
            .call(|req| Msg::LocalRead { req, file, len }, READ_WAIT)
            .ok_or_else(|| std::io::Error::other("图标程序已经断开"))?;
        match f.msg {
            Msg::Data { error: None, eof, .. } => {
                let n = f.data.len().min(buf.len());
                buf[..n].copy_from_slice(&f.data[..n]);
                self.eof = eof;
                Ok(n)
            }
            Msg::Data {
                error: Some(FileError::Denied),
                ..
            } => Err(std::io::ErrorKind::PermissionDenied.into()),
            _ => Err(std::io::Error::other("经图标程序读文件失败")),
        }
    }
}

impl Drop for TrayReader {
    fn drop(&mut self) {
        self.conn.send(Msg::LocalClose { file: self.file }, Vec::new());
    }
}

/// 会话进程：在本会话的管道上等图标程序（同一时刻只认最近连上的那个）。一直跑到进程退出
pub async fn serve() {
    let session = os::my_session();
    serve_on(agent(), &os::pipe_name(session), session, RETRY).await;
}

async fn serve_on(side: &Arc<AgentSide>, name: &str, session: u32, retry: Duration) {
    // 下面几种事同一台电脑上的程序都能反复引起，所以限频（见 throttle.rs）
    let (no_next, refused) = (Throttle::new(), Throttle::new());
    let (joined, left) = (Throttle::new(), Arc::new(Throttle::new()));
    // 名字被占着时一直重试（见 os.rs 第 2 条）。会话进程刚重启时，上一个会话进程可能还没退干净，它的
    // 管道关掉以后才建得成；图标程序手里那个客户端句柄不碍事
    let mut server = crate::pipesec::first("剪贴板文件的管道", retry, || os::create(name, true)).await;
    info!(session, "剪贴板文件的管道已建立，等待图标程序连接");
    loop {
        // 先开好下一个实例给后面的图标程序，再处理这一个
        let failed = |e| {
            if let Some(n) = no_next.note() {
                warn!("无法建立剪贴板文件管道的下一个实例，稍后重试：{e}{n}");
            }
        };
        let next = || os::create(name, false);
        let Some(client) = crate::pipesec::accept(&mut server, next, retry, failed).await else {
            // 对方连上又马上走了，或者被断开了
            tokio::task::yield_now().await;
            continue;
        };
        // 只收本会话里的进程（见 os.rs 第 3 条）
        let client_session = os::client_session(&client);
        if !os::accept_session(client_session, session) {
            if let Some(n) = refused.note() {
                warn!(?client_session, "拒绝了别的会话连到剪贴板文件的管道{n}");
            }
            continue;
        }
        if let Some(n) = joined.note() {
            info!("图标程序已连接，剪贴板里的文件经它传送{n}");
        }
        let (conn, rx) = Conn::new(Limits::SMALL);
        side.attach(conn.clone());
        let (side, left) = (side.clone(), left.clone());
        tokio::spawn(async move {
            let (s, c, files) = (side.clone(), conn.clone(), Files::default());
            pump(client, conn.clone(), rx, move |f| from_tray(&s, &c, &files, f)).await;
            if side.detach(&conn)
                && let Some(n) = left.note()
            {
                info!("图标程序已断开，剪贴板里的文件暂不传送{n}");
            }
        });
    }
}

/// 图标程序发来的（回答之外的）
fn from_tray(side: &AgentSide, conn: &Arc<Conn>, files: &Files, f: Frame) {
    // 已经被后连上来的图标程序顶掉的连接（正在关）：不再替它取对方的文件
    if !side.is_current(conn) {
        return;
    }
    let offer = |key: u64| {
        let offers = side.offers.lock().unwrap();
        offers.iter().find(|p| p.key == key).map(|p| p.offer.clone())
    };
    match f.msg {
        Msg::Ready { key } => {
            let mut offers = side.offers.lock().unwrap();
            if let Some(p) = offers.iter_mut().find(|p| p.key == key)
                && !std::mem::replace(&mut p.ready, true)
            {
                p.offer.ready();
            }
        }
        Msg::RemoteList {
            req,
            key,
            path,
            recursive,
        } => {
            let Some(permit) = begin(conn) else { return };
            let conn = conn.clone();
            let offer = offer(key);
            tokio::spawn(async move {
                let list = async {
                    match offer {
                        Some(o) => o.list(&path, recursive).await,
                        None => Err(FileError::Expired),
                    }
                };
                let Some(r) = conn.until_closed(list).await else { return };
                let (entries, error) = match r {
                    Ok(e) => (e, None),
                    Err(e) => (Vec::new(), Some(e)),
                };
                conn.answer(permit, Msg::Listed { req, entries, error }, Vec::new());
            });
        }
        Msg::RemoteRead {
            req,
            key,
            file,
            path,
            size,
            mtime,
            offset,
            len,
        } => {
            let Some(permit) = begin(conn) else { return };
            let opened = {
                let mut files = files.lock().unwrap();
                match files.get(&file) {
                    Some(f) => Ok(f.clone()),
                    None if files.len() >= MAX_FILES => Err(FileError::Busy),
                    None => offer(key).ok_or(FileError::Expired).map(|o| {
                        let f = Arc::new(tokio::sync::Mutex::new(o.open(path, size, mtime)));
                        files.insert(file, f.clone());
                        f
                    }),
                }
            };
            let conn = conn.clone();
            tokio::spawn(async move {
                let read = async {
                    match opened {
                        Ok(f) => read_at(&f, offset, len).await,
                        Err(e) => (Vec::new(), Some(e), true),
                    }
                };
                let Some((data, error, eof)) = conn.until_closed(read).await else { return };
                conn.answer(permit, Msg::Data { req, error, eof }, data);
            });
        }
        Msg::RemoteClose { file } => {
            files.lock().unwrap().remove(&file);
        }
        _ => debug!("图标程序发来了不该由它发的消息"),
    }
}

/// 要替图标程序取东西：拿一个名额。我们的图标程序一件一件来，到不了上限；到了就是别的程序，断开它
fn begin(conn: &Conn) -> Option<tokio::sync::OwnedSemaphorePermit> {
    let permit = conn.begin();
    if permit.is_none() {
        static TOO_MANY: Throttle = Throttle::new();
        if let Some(n) = TOO_MANY.note() {
            warn!("剪贴板文件的管道上未完成的请求过多，已断开{n}");
        }
        conn.shutdown();
    }
    permit
}

/// 从 `offset` 开始读最多 `len` 字节：(数据, 错误, 到末尾了)
async fn read_at(f: &tokio::sync::Mutex<RemoteFile>, offset: u64, len: u32) -> (Vec<u8>, Option<FileError>, bool) {
    let mut f = f.lock().await;
    f.seek(offset);
    let mut buf = vec![0u8; (len as usize).min(READ_CHUNK)];
    let mut got = 0;
    let mut error = None;
    while got < buf.len() {
        match f.read(&mut buf[got..]).await {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) => {
                error = Some(e);
                break;
            }
        }
    }
    buf.truncate(got);
    let eof = f.position() >= f.size();
    (buf, error, eof)
}

/// 测试用：把一条（内存里的）连接当作连上来的图标程序，返回撤掉它的函数
#[cfg(test)]
pub(super) fn tests_attach(conn: Arc<Conn>) -> impl FnOnce() {
    agent().attach(conn.clone());
    move || {
        agent().detach(&conn);
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

    use super::super::{MAX_SERVING, encode_head, read_frame, write_frame};
    use super::*;

    const WAIT: Duration = Duration::from_secs(5);
    const TEST_RETRY: Duration = Duration::from_millis(50);

    /// 同一时刻只认最近连上的图标程序：先连上的那条随即关掉，它断开时不能把后连上的那条清掉
    #[test]
    fn only_the_latest_tray_counts() {
        let side = AgentSide::default();
        let (first, _rx1) = Conn::new(Limits::SMALL);
        let (second, _rx2) = Conn::new(Limits::SMALL);
        side.attach(first.clone());
        assert!(!*first.closed.borrow());
        side.attach(second.clone());
        assert!(*first.closed.borrow(), "旧连接应当关掉");
        assert!(!*second.closed.borrow());
        assert!(Arc::ptr_eq(&side.current().unwrap(), &second));
        assert!(!side.is_current(&first));
        assert!(!side.detach(&first), "旧连接断开不影响新连接");
        assert!(Arc::ptr_eq(&side.current().unwrap(), &second));
        assert!(side.detach(&second));
        assert!(side.current().is_none());
    }

    /// 图标程序说读不了：写进日志、状态的错误里只有我们自己的话
    #[test]
    fn copied_errors_carry_no_text_from_the_peer() {
        assert!(matches!(copied_error(CopiedError::Occupied), arboard::Error::ClipboardOccupied));
        assert!(copied_error(CopiedError::Other).to_string().contains("图标程序无法读取剪贴板"));
    }

    fn list(req: u64) -> Frame {
        Frame {
            msg: Msg::RemoteList {
                req,
                key: 1,
                path: vec!["x".into()],
                recursive: true,
            },
            data: vec![],
        }
    }

    /// 只发请求、不读回答：到了上限就断开，不在内存里堆积
    #[tokio::test]
    async fn a_client_that_floods_requests_is_dropped() {
        let side = Arc::new(AgentSide::default());
        // 我们写出去的只装得下一点点
        let (ours, theirs) = tokio::io::duplex(16);
        let (conn, rx) = Conn::new(Limits::SMALL);
        side.attach(conn.clone());
        let (s, c, files) = (side.clone(), conn.clone(), Files::default());
        let pumping = tokio::spawn(pump(ours, conn, rx, move |f| from_tray(&s, &c, &files, f)));
        let (_unread, mut w) = tokio::io::split(theirs);
        let flood = async {
            for req in 0..1000 {
                if write_frame(&mut w, &list(req)).await.is_err() {
                    return req;
                }
            }
            1000
        };
        let sent = tokio::time::timeout(WAIT, flood).await.unwrap();
        assert!(sent <= MAX_SERVING as u64 + 2, "{sent}");
        tokio::time::timeout(WAIT, pumping).await.unwrap().unwrap();
    }

    /// 读回答的照常服务，多少个都行（没有这个公告：回「已失效」）
    #[tokio::test]
    async fn requests_one_after_another_are_all_answered() {
        let side = Arc::new(AgentSide::default());
        let (ours, mut theirs) = tokio::io::duplex(1 << 10);
        let (conn, rx) = Conn::new(Limits::SMALL);
        side.attach(conn.clone());
        let (s, c, files) = (side.clone(), conn.clone(), Files::default());
        tokio::spawn(pump(ours, conn, rx, move |f| from_tray(&s, &c, &files, f)));
        for req in 0..MAX_SERVING as u64 * 5 {
            write_frame(&mut theirs, &list(req)).await.unwrap();
            let f = read_frame(&mut theirs, || Limits::FULL).await.unwrap().unwrap();
            assert!(matches!(f.msg, Msg::Listed { req: r, error: Some(FileError::Expired), .. } if r == req));
        }
    }

    async fn connect(name: &str) -> NamedPipeClient {
        for _ in 0..200 {
            if let Ok(c) = ClientOptions::new().open(name) {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("连不上");
    }

    async fn closed(c: &mut NamedPipeClient) -> bool {
        let mut b = [0u8; 1];
        matches!(tokio::time::timeout(WAIT, c.read(&mut b)).await, Ok(Ok(0) | Err(_)))
    }

    /// 真管道：名字先被占着时重试，空出来就恢复；后连上的顶掉先连上的，先连上的管道随即关掉；
    /// 报的长度超过上限的马上断开
    #[tokio::test]
    async fn a_real_pipe_recovers_and_keeps_one_client() {
        let name = format!(r"\\.\pipe\evershell-host-clip-test-{}", rand::random::<u32>());
        let squatter = os::create(&name, true).unwrap();
        let side = Arc::new(AgentSide::default());
        let (s, n) = (side.clone(), name.clone());
        let server = tokio::spawn(async move { serve_on(&s, &n, os::my_session(), TEST_RETRY).await });
        tokio::time::sleep(TEST_RETRY * 3).await;
        assert!(!server.is_finished());
        drop(squatter);

        let mut first = connect(&name).await;
        while side.current().is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let mut second = connect(&name).await;
        assert!(closed(&mut first).await, "被顶掉的应当关掉");
        write_frame(&mut second, &list(3)).await.unwrap();
        let f = read_frame(&mut second, || Limits::FULL).await.unwrap().unwrap();
        assert!(matches!(f.msg, Msg::Listed { req: 3, .. }));

        // 没在等回答：几兆的 JSON、任何数据都不收
        second.write_all(&encode_head(4 << 20, 0).unwrap()).await.unwrap();
        assert!(closed(&mut second).await);
        let mut third = connect(&name).await;
        third.write_all(&encode_head(2, 1).unwrap()).await.unwrap();
        assert!(closed(&mut third).await);
        server.abort();
    }

    /// 真管道：不是本会话的（这里把「本会话」写成别的号）不读、直接断开，也不算连上
    #[tokio::test]
    async fn other_sessions_are_dropped_unread() {
        let name = format!(r"\\.\pipe\evershell-host-clip-test-{}", rand::random::<u32>());
        let side = Arc::new(AgentSide::default());
        let (s, n) = (side.clone(), name.clone());
        let server = tokio::spawn(async move { serve_on(&s, &n, os::my_session() + 1000, TEST_RETRY).await });
        for _ in 0..20 {
            assert!(closed(&mut connect(&name).await).await);
            assert!(side.current().is_none());
        }
        server.abort();
    }
}
