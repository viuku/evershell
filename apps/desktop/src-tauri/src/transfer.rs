//! 文件传输里和本机打交道的部分：分块上传（前端一块一块送字节、这边边收边写到服务器），
//! 取消下载（[`Cancels`]），下载文件夹时在本机建文件和文件夹（本机磁盘不区分大小写时不互相覆盖），
//! 在访达中显示前检查路径在「下载」文件夹里（[`inside_downloads`]）。
//! 不依赖 Tauri，可以单独测试（tests/session.rs）。

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use serde::Serialize;
use ssh_core::{Sftp, TransferProgress, describe_local_io};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;

use crate::unpack;

/// 前端每块送多少字节（apps/desktop/src/tauri-backend.ts 的 UPLOAD_CHUNK 要一样大，这里只用来说明内存占用）：
/// 内存里最多有前端正在读的一块、通道里的 [`QUEUED_CHUNKS`] 块、SFTP 在途的 16 × 32KB
pub const CHUNK_HINT: usize = 1024 * 1024;
/// 通道里最多排几块，满了前端的下一块就等着（回压）
const QUEUED_CHUNKS: usize = 4;
/// 前端这么久没送来下一块，当作页面没了（刷新、崩溃），放弃这次上传、清掉服务器上的临时文件
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// 正在进行的分块上传
#[derive(Default)]
pub struct Uploads {
    next: AtomicU64,
    jobs: Mutex<HashMap<u64, Job>>,
}

struct Job {
    tx: mpsc::Sender<Vec<u8>>,
    cancelled: Arc<AtomicBool>,
    task: JoinHandle<Result<(), String>>,
}

impl Uploads {
    /// 开始一次上传：在后台调 [`Sftp::upload`]，内容从之后的 [`Self::chunk`] 来。返回上传编号。
    /// 要在 tokio 运行时里调用
    pub fn begin(
        &self,
        sftp: Sftp,
        path: String,
        total: u64,
        on_progress: impl FnMut(TransferProgress) + Send + 'static,
    ) -> u64 {
        let (tx, rx) = mpsc::channel(QUEUED_CHUNKS);
        let cancelled = Arc::new(AtomicBool::new(false));
        let reader = ChunkReader::new(rx, cancelled.clone());
        let task = tokio::spawn(async move { sftp.upload(&path, reader, total, on_progress).await.map_err(|e| e.to_string()) });
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.jobs.lock().unwrap().insert(id, Job { tx, cancelled, task });
        id
    }

    /// 送一块内容。通道满了就等（服务器写得慢时前端跟着慢下来）。
    /// 上传已经因为别的原因失败了（服务器报错、连接断了），返回那个错误
    pub async fn chunk(&self, id: u64, data: Vec<u8>) -> Result<(), String> {
        let tx = self.jobs.lock().unwrap().get(&id).map(|j| j.tx.clone()).ok_or(NOT_FOUND)?;
        if tx.send(data).await.is_ok() {
            return Ok(());
        }
        drop(tx);
        Err(self.finish(id).await.err().unwrap_or_else(|| "上传已中断".into()))
    }

    /// 内容送完了：等服务器上写完、改好名
    pub async fn finish(&self, id: u64) -> Result<(), String> {
        let job = self.jobs.lock().unwrap().remove(&id).ok_or(NOT_FOUND)?;
        drop(job.tx);
        job.task.await.map_err(|e| format!("上传任务异常结束：{e}"))?
    }

    /// 放弃（前端读文件失败、用户取消）：服务器上写了一半的临时文件由 [`Sftp::upload`] 清掉，原文件不动
    pub async fn abort(&self, id: u64) {
        let Some(job) = self.jobs.lock().unwrap().remove(&id) else { return };
        job.cancelled.store(true, Ordering::Release);
        drop(job.tx);
        let _ = job.task.await;
    }
}

const NOT_FOUND: &str = "上传任务不存在或已结束";

/// 把通道里收到的一块块内容当成一个 AsyncRead 交给 [`Sftp::upload`]。
/// 通道关了算读完；被取消、太久没收到下一块算读取失败，上传随之清掉临时文件
struct ChunkReader {
    rx: mpsc::Receiver<Vec<u8>>,
    cancelled: Arc<AtomicBool>,
    current: Vec<u8>,
    pos: usize,
    idle: Pin<Box<tokio::time::Sleep>>,
}

impl ChunkReader {
    fn new(rx: mpsc::Receiver<Vec<u8>>, cancelled: Arc<AtomicBool>) -> Self {
        Self { rx, cancelled, current: Vec::new(), pos: 0, idle: Box::pin(tokio::time::sleep(IDLE_TIMEOUT)) }
    }
}

impl AsyncRead for ChunkReader {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        loop {
            // 取消了马上停，通道里排着的几块不再写到服务器上
            if self.cancelled.load(Ordering::Acquire) {
                return Poll::Ready(Err(io::Error::other(UPLOAD_CANCELLED)));
            }
            if self.pos < self.current.len() {
                let n = (self.current.len() - self.pos).min(buf.remaining());
                let at = self.pos;
                buf.put_slice(&self.current[at..at + n]);
                self.pos += n;
                return Poll::Ready(Ok(()));
            }
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some(chunk)) => {
                    self.current = chunk;
                    self.pos = 0;
                    let deadline = tokio::time::Instant::now() + IDLE_TIMEOUT;
                    self.idle.as_mut().reset(deadline);
                }
                Poll::Ready(None) if self.cancelled.load(Ordering::Acquire) => {
                    return Poll::Ready(Err(io::Error::other(UPLOAD_CANCELLED)));
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => {
                    if self.idle.as_mut().poll(cx).is_ready() {
                        let msg = format!("超过 {} 秒未收到数据，上传已中断", IDLE_TIMEOUT.as_secs());
                        return Poll::Ready(Err(io::Error::other(msg)));
                    }
                    return Poll::Pending;
                }
            }
        }
    }
}

const UPLOAD_CANCELLED: &str = "上传已取消";
/// 取消下载时的报错（前端按 AbortSignal 认出是取消，不看这句）
pub const DOWNLOAD_CANCELLED: &str = "下载已取消";

/// 一次能取消的传输的取消信号。可以复制，复制出来的是同一个
#[derive(Clone, Default)]
pub struct CancelToken(Arc<CancelFlag>);

#[derive(Default)]
struct CancelFlag {
    set: AtomicBool,
    notify: Notify,
}

impl CancelToken {
    pub fn cancel(&self) {
        self.0.set.store(true, Ordering::Release);
        self.0.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.set.load(Ordering::Acquire)
    }

    /// 取消时结束；一直没取消就一直等
    pub async fn cancelled(&self) {
        loop {
            // 先登记再看标志：Notified 一建出来就能收到之后的 notify_waiters，中间取消的不会漏掉
            let notified = self.0.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

/// 正在进行、可以取消的下载（键由前端给，见 tauri-backend.ts 的 cancellable）
#[derive(Default)]
pub struct Cancels {
    pending: Mutex<HashMap<String, CancelToken>>,
    /// 取消比下载请求先到的（两次 invoke 的到达顺序没有保证）
    early: RecentKeys,
}

/// [`Cancels::register`] 登记的一次传输，丢掉时从登记里拿掉
pub struct Registered<'a> {
    cancels: &'a Cancels,
    key: Option<String>,
    pub token: CancelToken,
}

impl Cancels {
    /// 登记一次能取消的传输。`key` 为 None（前端没给）时返回的信号不会被取消；
    /// 取消已经先到了的，返回的信号已是取消状态
    pub fn register(&self, key: Option<&str>) -> Registered<'_> {
        let token = CancelToken::default();
        let key = key.map(str::to_string);
        if let Some(k) = &key {
            if self.early.take(k) {
                token.cancel();
            } else {
                self.pending.lock().unwrap().insert(k.clone(), token.clone());
            }
        }
        Registered { cancels: self, key, token }
    }

    /// 取消 `key` 那次传输；还没开始的记下，开始时直接取消
    pub fn cancel(&self, key: &str) {
        let found = self.pending.lock().unwrap().remove(key);
        match found {
            Some(token) => token.cancel(),
            None => self.early.push(key),
        }
    }
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        if let Some(k) = &self.key {
            self.cancels.pending.lock().unwrap().remove(k);
        }
    }
}

/// 取消后给正在下载的那一下多少时间自己收尾：写入端报错后，SFTP 照常关掉服务器上的文件句柄。
/// 服务器不说话时到时直接丢掉
pub const CANCEL_GRACE: Duration = Duration::from_secs(2);

/// 跑 `fut`，取消了就返回 None：先给它 `grace` 自己收尾，还不结束就直接丢掉。
/// 没取消时返回它的结果
pub async fn until_cancelled<F: Future>(token: &CancelToken, fut: F, grace: Duration) -> Option<F::Output> {
    let mut fut = std::pin::pin!(fut);
    tokio::select! {
        r = &mut fut => {
            if !token.is_cancelled() {
                return Some(r);
            }
        }
        () = token.cancelled() => {
            let _ = tokio::time::timeout(grace, fut).await;
        }
    }
    None
}

/// 写入前看一眼取消了没有：取消了就报错，下载随之停下（ssh-core 的 download 照常关掉服务器上的文件句柄）
pub struct CancelWriter<W> {
    inner: W,
    token: CancelToken,
}

impl<W> CancelWriter<W> {
    pub fn new(inner: W, token: CancelToken) -> Self {
        Self { inner, token }
    }

    pub fn into_inner(self) -> W {
        self.inner
    }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for CancelWriter<W> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if self.token.is_cancelled() {
            return Poll::Ready(Err(io::Error::other(DOWNLOAD_CANCELLED)));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 在访达中显示只接受「下载」文件夹里的东西
pub const NOT_IN_DOWNLOADS: &str = "只能显示「下载」文件夹中的文件";

/// `path` 规范化（解开 `..` 和符号链接）以后在 `downloads` 里面（不能是它本身）就返回规范化的路径，
/// 否则报错。在访达中显示前用它挡住别处的路径，免得这个命令被拿去定位任意文件
pub fn inside_downloads(downloads: &Path, path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(NOT_IN_DOWNLOADS.into());
    }
    let root = std::fs::canonicalize(downloads).map_err(|_| "未找到本机的下载目录".to_string())?;
    let target = std::fs::canonicalize(path).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => "文件不存在，可能已被移动或删除".to_string(),
        _ => format!("无法读取该文件：{}", describe_local_io(&e)),
    })?;
    if target != root && target.starts_with(&root) {
        Ok(target)
    } else {
        Err(NOT_IN_DOWNLOADS.into())
    }
}

/// 下载文件夹时，本机上改了名的一项（服务器上的名字在本机和已有的撞了，比如不区分大小写的磁盘上的 README 和 readme）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Renamed {
    /// 服务器上的相对路径（`/` 分隔）
    pub remote: String,
    /// 本机实际用的相对路径（`/` 分隔）
    pub local: String,
}

/// 下载文件夹时在本机建文件和文件夹。每一项都新建，名字撞了（本机磁盘不区分大小写、
/// Unicode 写法不同但显示一样）就给后来的加编号：`readme (1)`、`a (1).txt`。不覆盖、不合并
pub struct LocalTree {
    root: PathBuf,
    /// 服务器上的相对路径（文件夹）→ 本机实际建出来的路径；父文件夹被跳过的，里面的也跳过
    dirs: HashMap<String, PathBuf>,
    renamed: Vec<Renamed>,
}

impl LocalTree {
    /// `root` 是已经建好的（空）文件夹
    pub fn new(root: PathBuf) -> Self {
        Self { root, dirs: HashMap::new(), renamed: Vec::new() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 改过名的项
    pub fn renamed(self) -> Vec<Renamed> {
        self.renamed
    }

    /// 建 `rel`（服务器上的相对路径）这个文件夹。名字不正常、父文件夹被跳过时返回 None
    pub async fn dir(&mut self, rel: &str) -> Result<Option<PathBuf>, String> {
        let Some((parent, name)) = self.place(rel) else { return Ok(None) };
        let path = unique(&parent, &name, false, |p| async move { tokio::fs::create_dir(&p).await.map(|_| p) })
            .await
            .map_err(|e| format!("无法在下载目录创建文件夹：{}", describe_local_io(&e)))?;
        self.note(rel, &path);
        self.dirs.insert(rel.to_string(), path.clone());
        Ok(Some(path))
    }

    /// 新建 `rel` 这个文件，返回本机路径和打开的文件。名字不正常、父文件夹被跳过时返回 None
    pub async fn file(&mut self, rel: &str) -> Result<Option<(PathBuf, tokio::fs::File)>, String> {
        let Some((parent, name)) = self.place(rel) else { return Ok(None) };
        let (path, file) = unique(&parent, &name, true, |p| async move {
            tokio::fs::OpenOptions::new().write(true).create_new(true).open(&p).await.map(|f| (p, f))
        })
        .await
        .map_err(|e| format!("无法在下载目录创建文件：{}", describe_local_io(&e)))?;
        self.note(rel, &path);
        Ok(Some((path, file)))
    }

    /// 本机的父文件夹和名字
    fn place(&self, rel: &str) -> Option<(PathBuf, String)> {
        let (parent_rel, name) = match rel.rsplit_once('/') {
            Some((p, n)) => (Some(p), n),
            None => (None, rel),
        };
        // 名字必须是一段普通的名字（不是 `..`、Windows 上不含 `\` `:` 等）
        unpack::local_relative(name).filter(|p| p.components().count() == 1)?;
        let parent = match parent_rel {
            Some(p) => self.dirs.get(p)?.clone(),
            None => self.root.clone(),
        };
        Some((parent, name.to_string()))
    }

    /// 名字变了就记下。父文件夹改了名、里面的跟着变的不记，只记改名的那一层
    fn note(&mut self, rel: &str, local: &Path) {
        let wanted = rel.rsplit('/').next().unwrap_or(rel);
        let got = local.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if got != wanted {
            let local_rel = local.strip_prefix(&self.root).unwrap_or(local);
            let local_rel = local_rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
            self.renamed.push(Renamed { remote: rel.to_string(), local: local_rel });
        }
    }
}

/// 在 `dir` 下用 `name` 新建，已存在就试 `name (1)`、`name (2)`…（文件的序号加在扩展名前面）。
/// `create` 必须是“已存在就报 AlreadyExists”的新建
pub async fn unique<T, F, Fut>(dir: &Path, name: &str, is_file: bool, create: F) -> io::Result<T>
where
    F: Fn(PathBuf) -> Fut,
    Fut: std::future::Future<Output = io::Result<T>>,
{
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if is_file && !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    for n in 0u32..10_000 {
        let candidate = if n == 0 { dir.join(name) } else { dir.join(format!("{stem} ({n}){ext}")) };
        match create(candidate).await {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            // 不区分大小写的磁盘上，同名的文件夹已存在时建文件、同名文件已存在时建文件夹，有的系统报别的错
            Err(e) if n == 0 && matches!(e.kind(), io::ErrorKind::IsADirectory | io::ErrorKind::NotADirectory) => continue,
            r => return r,
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "同名项目过多"))
}

/// 最近取消过、还没开始的连接（取消可能比连接请求先到）。只留最近几个，免得越攒越多
#[derive(Default)]
pub struct RecentKeys(Mutex<VecDeque<String>>);

impl RecentKeys {
    const KEEP: usize = 32;

    pub fn push(&self, key: &str) {
        let mut keys = self.0.lock().unwrap();
        if keys.len() == Self::KEEP {
            keys.pop_front();
        }
        keys.push_back(key.to_string());
    }

    /// 有就拿掉并返回 true
    pub fn take(&self, key: &str) -> bool {
        let mut keys = self.0.lock().unwrap();
        match keys.iter().position(|k| k == key) {
            Some(i) => {
                keys.remove(i);
                true
            }
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("evershell-tree-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 本机磁盘是不是不区分大小写（Mac 默认）
    fn case_insensitive(dir: &Path) -> bool {
        let probe = dir.join("CaseProbe");
        std::fs::write(&probe, b"").unwrap();
        let yes = dir.join("caseprobe").exists();
        std::fs::remove_file(probe).unwrap();
        yes
    }

    #[tokio::test]
    async fn names_differing_in_case_do_not_overwrite() {
        let root = temp_root("case");
        let insensitive = case_insensitive(&root);
        let mut tree = LocalTree::new(root.clone());
        use tokio::io::AsyncWriteExt;
        let (_, mut f) = tree.file("README").await.unwrap().unwrap();
        f.write_all(b"upper").await.unwrap();
        let (_, mut f) = tree.file("readme").await.unwrap().unwrap();
        f.write_all(b"lower").await.unwrap();
        tree.dir("A").await.unwrap().unwrap();
        tree.file("A/x.txt").await.unwrap().unwrap();
        // 文件夹 A 已在，文件 a 不能把下载弄停
        tree.file("a").await.unwrap().unwrap();
        tree.dir("b").await.unwrap().unwrap();
        tree.dir("B").await.unwrap().unwrap();
        tree.file("B/y.txt").await.unwrap().unwrap();
        // 不正常的名字跳过
        assert!(tree.file("..").await.unwrap().is_none());
        assert!(tree.file("nope/inside").await.unwrap().is_none(), "父文件夹没建的跳过");
        let renamed = tree.renamed();

        assert_eq!(std::fs::read(root.join("README")).unwrap(), b"upper", "先来的不被覆盖");
        if insensitive {
            assert_eq!(std::fs::read(root.join("readme (1)")).unwrap(), b"lower");
            assert!(root.join("a (1)").is_file());
            assert!(root.join("B (1)/y.txt").is_file(), "后来的文件夹改名，里面的跟着进去");
            assert_eq!(
                renamed,
                vec![
                    Renamed { remote: "readme".into(), local: "readme (1)".into() },
                    Renamed { remote: "a".into(), local: "a (1)".into() },
                    Renamed { remote: "B".into(), local: "B (1)".into() },
                ]
            );
        } else {
            assert!(renamed.is_empty(), "{renamed:?}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn file_numbers_go_before_extension() {
        let root = temp_root("ext");
        std::fs::write(root.join("a.txt"), b"").unwrap();
        let mut tree = LocalTree::new(root.clone());
        let (path, _) = tree.file("a.txt").await.unwrap().unwrap();
        assert_eq!(path, root.join("a (1).txt"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn cancel_before_and_during() {
        let cancels = Cancels::default();
        // 取消先到：登记时已是取消状态
        cancels.cancel("t1");
        assert!(cancels.register(Some("t1")).token.is_cancelled());
        // 登记以后取消：等着的马上醒
        let reg = cancels.register(Some("t2"));
        let token = reg.token.clone();
        let waiting = tokio::spawn(async move { token.cancelled().await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        cancels.cancel("t2");
        tokio::time::timeout(Duration::from_secs(1), waiting).await.expect("取消后应马上醒").unwrap();
        // 结束后拿掉登记
        drop(reg);
        assert!(cancels.pending.lock().unwrap().is_empty());
        // 前端没给编号的不能取消
        assert!(!cancels.register(None).token.is_cancelled());
    }

    #[tokio::test]
    async fn until_cancelled_lets_it_wind_down_then_drops() {
        let token = CancelToken::default();
        // 没取消：照常返回结果
        assert_eq!(until_cancelled(&token, async { 7 }, CANCEL_GRACE).await, Some(7));
        // 取消后它自己很快结束：等它结束
        let t = token.clone();
        let finished = Arc::new(AtomicBool::new(false));
        let f = finished.clone();
        let fut = async move {
            t.cancelled().await;
            f.store(true, Ordering::Release);
            1
        };
        let canceller = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            canceller.cancel();
        });
        assert_eq!(until_cancelled(&token, fut, CANCEL_GRACE).await, None);
        assert!(finished.load(Ordering::Acquire), "收尾的机会给到了");
        // 取消后一直不结束：到时直接丢掉
        let started = std::time::Instant::now();
        assert_eq!(until_cancelled(&token, std::future::pending::<()>(), Duration::from_millis(50)).await, None);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn cancel_writer_stops_writing() {
        use tokio::io::AsyncWriteExt;
        let token = CancelToken::default();
        let mut w = CancelWriter::new(Vec::new(), token.clone());
        w.write_all(b"abc").await.unwrap();
        token.cancel();
        let err = w.write_all(b"def").await.unwrap_err();
        assert_eq!(err.to_string(), DOWNLOAD_CANCELLED);
        assert_eq!(w.into_inner(), b"abc");
    }

    #[tokio::test]
    async fn chunk_reader_stops_at_once_when_cancelled() {
        use tokio::io::AsyncReadExt;
        let (tx, rx) = mpsc::channel(QUEUED_CHUNKS);
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut reader = ChunkReader::new(rx, cancelled.clone());
        tx.send(vec![1; 10]).await.unwrap();
        tx.send(vec![2; 10]).await.unwrap();
        let mut buf = [0u8; 4];
        reader.read_exact(&mut buf).await.unwrap();
        cancelled.store(true, Ordering::Release);
        let err = reader.read(&mut buf).await.unwrap_err();
        assert_eq!(err.to_string(), UPLOAD_CANCELLED, "排着的块不再交出去");
    }

    #[test]
    fn reveal_only_inside_downloads() {
        let root = temp_root("reveal");
        let downloads = root.join("Downloads");
        std::fs::create_dir_all(downloads.join("nginx")).unwrap();
        std::fs::write(downloads.join("a.txt"), b"").unwrap();
        std::fs::write(root.join("secret.txt"), b"").unwrap();
        // 下载文件夹里的文件、文件夹可以
        assert!(inside_downloads(&downloads, &downloads.join("a.txt")).is_ok());
        assert!(inside_downloads(&downloads, &downloads.join("nginx")).is_ok());
        // 用 .. 绕出去、下载文件夹本身、外面的都不行
        let escapes = [
            downloads.join("..").join("secret.txt"),
            downloads.join("nginx").join("..").join("..").join("secret.txt"),
            downloads.clone(),
            root.join("secret.txt"),
        ];
        for bad in escapes {
            assert_eq!(inside_downloads(&downloads, &bad).unwrap_err(), NOT_IN_DOWNLOADS, "{bad:?}");
        }
        // 相对路径不行
        assert_eq!(inside_downloads(&downloads, Path::new("a.txt")).unwrap_err(), NOT_IN_DOWNLOADS);
        // 名字像下载文件夹的兄弟目录不算在里面
        std::fs::create_dir_all(root.join("Downloads2")).unwrap();
        std::fs::write(root.join("Downloads2").join("x"), b"").unwrap();
        assert_eq!(inside_downloads(&downloads, &root.join("Downloads2").join("x")).unwrap_err(), NOT_IN_DOWNLOADS);
        // 指到外面的符号链接不行
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("secret.txt"), downloads.join("link")).unwrap();
            assert_eq!(inside_downloads(&downloads, &downloads.join("link")).unwrap_err(), NOT_IN_DOWNLOADS);
        }
        // 不存在的
        assert!(inside_downloads(&downloads, &downloads.join("gone.txt")).unwrap_err().contains("不存在"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn recent_keys_are_bounded() {
        let keys = RecentKeys::default();
        for i in 0..100 {
            keys.push(&format!("k{i}"));
        }
        assert!(!keys.take("k0"), "旧的已被挤掉");
        assert!(keys.take("k99"));
        assert!(!keys.take("k99"), "拿过一次就没了");
    }
}
