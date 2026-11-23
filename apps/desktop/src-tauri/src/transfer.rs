//! 文件传输里和本机打交道的部分：分块上传（前端一块一块送字节、这边边收边写到服务器），
//! 下载文件夹时在本机建文件和文件夹（本机磁盘不区分大小写时不互相覆盖）。
//! 不依赖 Tauri，可以单独测试（tests/session.rs）。

use std::collections::{HashMap, VecDeque};
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use serde::Serialize;
use ssh_core::{Sftp, TransferProgress, describe_local_io};
use tokio::io::{AsyncRead, ReadBuf};
use tokio::sync::mpsc;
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
                    return Poll::Ready(Err(io::Error::other("上传已取消")));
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
