//! 两台服务器之间直接复制（docs/specs/tab-windows.md「在两台服务器之间复制」）。
//!
//! 源服务器的 SFTP 下载（[`Sftp::download`]）经一条内存管道接到目标服务器的 SFTP 上传（[`Sftp::upload`]），
//! 两头在同一个 future 里同时跑，不起后台任务、不落本机磁盘。内存里最多是 1 MiB 的管道加两头各 16 个在途请求：
//! 源读得比目标写得快时，管道满了源就等着。写入沿用上传的做法（先写 `<文件名>.evershell-part`，写完改名），
//! 所以出错、取消都不会在目标上留下写了一半的文件。
//!
//! 一头出错或取消时，另一头的下一次读写马上报错（[`Pipe`]），各自照常收尾：下载关掉源文件的句柄，
//! 上传关掉并删掉临时文件。收尾最多等 [`WIND_DOWN`]，服务器不回话就直接丢掉。
//! 整个 future 被调用方丢掉时，[`PartGuard`] 在后台删掉目标上的临时文件。

use std::future::Future;
use std::io;
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, ready};
use std::time::Duration;

use futures_util::FutureExt;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};

use crate::sftp::{FileKind, PART_SUFFIX, Sftp, TransferProgress};
use crate::{Error, Result, untrusted};

/// 管道缓冲：源读得比目标写得快时最多先攒这么多，满了源就等着
const PIPE_BUFFER: usize = 1024 * 1024;
/// 一头出错或取消以后，等另一头自己收尾（关文件句柄、删临时文件）的时间，到时直接丢掉
const WIND_DOWN: Duration = Duration::from_secs(2);
/// 取消时的报错
pub const COPY_CANCELLED: &str = "复制已取消";
/// 一头停下后另一头读写管道时的报错，只在内部用，不给用户看（报的是先出事的那一头）
const STOPPED: &str = "复制已停止";

/// 把 `src` 上的文件 `from` 复制成 `dst` 上的 `to`，返回复制的字节数。`from` 是符号链接时复制它指向的文件。
/// `to` 已存在则覆盖：沿用 [`Sftp::upload`] 的临时文件加改名，权限位、所有者照原文件。
/// 进度的 done 是目标服务器确认写入的字节数，total 是源文件的大小（读到的比它多时跟着 done 走）。
///
/// `cancel` 完成就取消：两头停下、关掉文件句柄、删掉临时文件，报 [`COPY_CANCELLED`]；不取消传
/// `std::future::pending()`。也可以直接丢掉这个 future（临时文件在后台删），只是两头的文件句柄要到
/// SFTP 会话关掉时才释放，所以取消请用 `cancel`。
///
/// 报错分清是哪一头：「无法读取源文件：…」「无法写入目标文件：…」
pub async fn copy_file(
    src: &Sftp,
    from: &str,
    dst: &Sftp,
    to: &str,
    cancel: impl Future<Output = ()>,
    mut on_progress: impl FnMut(TransferProgress),
) -> Result<u64> {
    let cancel = pin!(cancel);
    let mut cancel = Cancel::new(cancel);
    let fail = |f: Failure| f.into_error(None);
    let entry = cancel.until(src.stat(from)).await.map_err(fail)?.map_err(|e| fail(Failure::Source(e)))?;
    if entry.kind == FileKind::Dir {
        return Err(fail(Failure::Source(Error::Sftp("该路径是目录".into()))));
    }
    relay(src, from, dst, to, entry.size, &mut cancel, &mut on_progress).await.map_err(fail)
}

/// 把 `src` 上的文件夹 `from` 整个复制成 `dst` 上的 `to`，返回复制的字节数。
/// 先列全（[`Sftp::walk`]）、算出总大小，这期间进度的 total 为 0；再在目标上一层层建文件夹
/// （已有的直接用，同名文件夹合并），一个个文件照 [`copy_file`] 复制（同名文件覆盖）。
/// 符号链接照「下载文件夹」的规矩不复制。进度是整个文件夹的累计。
///
/// 一项出错就停下，报错里带上那一项的相对路径（「无法写入目标文件「a/b.txt」：…」），已经复制完的留着。
/// 取消同 [`copy_file`]：正在复制的那个文件不留半个
pub async fn copy_tree(
    src: &Sftp,
    from: &str,
    dst: &Sftp,
    to: &str,
    cancel: impl Future<Output = ()>,
    mut on_progress: impl FnMut(TransferProgress),
) -> Result<u64> {
    let cancel = pin!(cancel);
    let mut cancel = Cancel::new(cancel);
    let cancelled = |f: Failure| f.into_error(None);
    let mkdir_failed = |rel: &str, e: Error| Error::Sftp(format!("无法创建目标文件夹「{}」：{e}", untrusted(rel, 300)));

    on_progress(TransferProgress { done: 0, total: 0 });
    let entries = cancel
        .until(src.walk(from))
        .await
        .map_err(cancelled)?
        .map_err(|e| Error::Sftp(format!("无法读取源文件夹：{e}")))?;
    let total: u64 = entries.iter().filter(|(_, e)| e.kind == FileKind::File).map(|(_, e)| e.size).sum();
    on_progress(TransferProgress { done: 0, total });

    let (base_from, base_to) = (from.trim_end_matches('/'), to.trim_end_matches('/'));
    let root = if base_to.is_empty() { "/" } else { base_to };
    let root_name = root.rsplit('/').find(|s| !s.is_empty()).unwrap_or("/");
    cancel.until(ensure_dir(dst, root)).await.map_err(cancelled)?.map_err(|e| mkdir_failed(root_name, e))?;

    let mut done = 0u64;
    for (rel, entry) in entries {
        let (from, to) = (format!("{base_from}/{rel}"), format!("{base_to}/{rel}"));
        match entry.kind {
            FileKind::Dir => {
                cancel.until(ensure_dir(dst, &to)).await.map_err(cancelled)?.map_err(|e| mkdir_failed(&rel, e))?;
            }
            FileKind::File => {
                let before = done;
                let mut progress = |p: TransferProgress| {
                    let done = before + p.done;
                    on_progress(TransferProgress { done, total: total.max(done) });
                };
                done += relay(src, &from, dst, &to, entry.size, &mut cancel, &mut progress)
                    .await
                    .map_err(|f| f.into_error(Some(&rel)))?;
            }
            FileKind::Link => {}
        }
    }
    on_progress(TransferProgress { done, total: total.max(done) });
    Ok(done)
}

/// 建文件夹；已经有同名的文件夹时直接用（同界面上传文件夹时的 `ensureDir`）
async fn ensure_dir(dst: &Sftp, path: &str) -> Result<()> {
    let Err(e) = dst.mkdir(path).await else { return Ok(()) };
    match dst.stat(path).await {
        Ok(entry) if entry.kind == FileKind::Dir => Ok(()),
        Ok(_) => Err(Error::Sftp("目标位置已存在同名文件".into())),
        Err(_) => Err(e),
    }
}

/// 一个文件没复制成的原因
enum Failure {
    Source(Error),
    Target(Error),
    Cancelled,
}

impl Failure {
    /// 给用户看的报错，分清是哪一头。`rel`：复制文件夹时这个文件在文件夹里的相对路径
    fn into_error(self, rel: Option<&str>) -> Error {
        let at = rel.map(|r| format!("「{}」", untrusted(r, 300))).unwrap_or_default();
        Error::Sftp(match self {
            Failure::Source(e) => format!("无法读取源文件{at}：{e}"),
            Failure::Target(e) => format!("无法写入目标文件{at}：{e}"),
            Failure::Cancelled => COPY_CANCELLED.into(),
        })
    }
}

/// 调用方给的取消信号。可以反复等；完成过一次以后一直算已取消，不再去 poll 它
struct Cancel<'a, C> {
    signal: Pin<&'a mut C>,
    fired: bool,
}

impl<'a, C: Future<Output = ()>> Cancel<'a, C> {
    fn new(signal: Pin<&'a mut C>) -> Self {
        Self { signal, fired: false }
    }

    /// 不等，看一眼取消了没有
    fn check(&mut self) -> bool {
        if !self.fired && self.signal.as_mut().now_or_never().is_some() {
            self.fired = true;
        }
        self.fired
    }

    /// 等到取消
    async fn wait(&mut self) {
        if !self.fired {
            self.signal.as_mut().await;
            self.fired = true;
        }
    }

    /// 跑 `fut`，取消了就不等它。只用于列目录、建文件夹、stat 这类不用收尾的
    async fn until<T>(&mut self, fut: impl Future<Output = T>) -> std::result::Result<T, Failure> {
        if self.check() {
            return Err(Failure::Cancelled);
        }
        tokio::select! {
            biased;
            () = self.wait() => Err(Failure::Cancelled),
            v = fut => Ok(v),
        }
    }
}

/// 先出事的是哪一头
#[derive(Clone, Copy, PartialEq)]
enum Cause {
    Source,
    Target,
    Cancel,
}

/// 复制一个文件：下载写进管道，上传从管道读，两头同时跑。`total` 是源文件的大小，只用于进度
async fn relay<C: Future<Output = ()>>(
    src: &Sftp,
    from: &str,
    dst: &Sftp,
    to: &str,
    total: u64,
    cancel: &mut Cancel<'_, C>,
    on_progress: &mut impl FnMut(TransferProgress),
) -> std::result::Result<u64, Failure> {
    if cancel.check() {
        return Err(Failure::Cancelled);
    }
    // 声明的先后决定丢掉的先后：两头的 future 先丢，PartGuard 后丢，管道最后
    let pipe = Pipe::default();
    let (tx, rx) = tokio::io::duplex(PIPE_BUFFER);
    let mut writer = PipeWriter { inner: tx, pipe: &pipe };
    let mut reader = PipeReader { inner: rx, pipe: &pipe };
    let mut guard = PartGuard { dst, to, pipe: &pipe, armed: true };

    let read = async {
        let n = src.download(from, &mut writer, |_| {}).await?;
        pipe.source_done.store(true, Ordering::Release);
        // 关上写端，上传读空管道就知道到了结尾
        let _ = writer.shutdown().await;
        Ok::<_, Error>(n)
    };
    let write = dst.upload(to, &mut reader, total, |p| {
        on_progress(TransferProgress { done: p.done, total: total.max(p.done) });
    });
    let mut read = pin!(read);
    let mut write = pin!(write);
    let (mut read_out, mut write_out) = (None, None);

    // 两头同时跑，直到都完成，或者有一头出错、取消
    let mut cause = None;
    while read_out.is_none() || write_out.is_none() {
        let waiting = !cancel.fired;
        tokio::select! {
            r = &mut read, if read_out.is_none() => read_out = Some(r),
            w = &mut write, if write_out.is_none() => write_out = Some(w),
            () = cancel.wait(), if waiting => {}
        }
        cause = if matches!(read_out, Some(Err(_))) {
            Some(Cause::Source)
        } else if matches!(write_out, Some(Err(_))) {
            Some(Cause::Target)
        } else if cancel.fired {
            Some(Cause::Cancel)
        } else {
            None
        };
        if cause.is_some() {
            break;
        }
    }

    if cause.is_some() {
        // 另一头的下一次读写报错，让它自己收尾；服务器不回话就不等了
        pipe.stopped.store(true, Ordering::Release);
        let rest = async {
            let r = async {
                if read_out.is_none() {
                    read_out = Some(read.as_mut().await);
                }
            };
            let w = async {
                if write_out.is_none() {
                    write_out = Some(write.as_mut().await);
                }
            };
            tokio::join!(r, w);
        };
        if crate::timeout(WIND_DOWN, rest).await.is_none() {
            log::warn!("服务器间复制停下后等待收尾超时，已放弃");
        }
    }

    // 上传结束了就是自己收过尾：成功时已改好名，失败时已删掉临时文件
    if write_out.is_some() {
        guard.armed = false;
    }
    match (read_out, write_out, cause) {
        // 取消来得太晚，已经写完、改好名，算完成
        (Some(Ok(n)), Some(Ok(())), _) => Ok(n),
        (Some(Err(e)), _, Some(Cause::Source)) => Err(Failure::Source(e)),
        (_, Some(Err(e)), Some(Cause::Target)) => Err(Failure::Target(e)),
        _ => Err(Failure::Cancelled),
    }
}

/// 管道两头共用的状态
#[derive(Default)]
struct Pipe {
    /// 源读完了，写端已经关上：管道读空就是文件结尾
    source_done: AtomicBool,
    /// 有一头出错或取消了：两头的下一次读写都报错
    stopped: AtomicBool,
    /// 上传已经读到结尾，正在落盘、改名
    drained: AtomicBool,
}

/// 管道里下载往里写的一头
struct PipeWriter<'a> {
    inner: DuplexStream,
    pipe: &'a Pipe,
}

impl AsyncWrite for PipeWriter<'_> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if self.pipe.stopped.load(Ordering::Acquire) {
            return Poll::Ready(Err(io::Error::other(STOPPED)));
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

/// 管道里上传从中读的一头
struct PipeReader<'a> {
    inner: DuplexStream,
    pipe: &'a Pipe,
}

impl AsyncRead for PipeReader<'_> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if self.pipe.stopped.load(Ordering::Acquire) {
            return Poll::Ready(Err(io::Error::other(STOPPED)));
        }
        let (before, room) = (buf.filled().len(), buf.remaining() > 0);
        ready!(Pin::new(&mut self.inner).poll_read(cx, buf))?;
        if room && buf.filled().len() == before {
            // 写端关了、管道读空了。源确实读完了才算结尾，否则上传会把半个文件当成整个改名过去
            if !self.pipe.source_done.load(Ordering::Acquire) {
                return Poll::Ready(Err(io::Error::other(STOPPED)));
            }
            self.pipe.drained.store(true, Ordering::Release);
        }
        Poll::Ready(Ok(()))
    }
}

/// 复制没走完、上传也没自己收尾（整个 future 被丢掉，或者收尾超时）时，在后台删掉目标上的临时文件
struct PartGuard<'a> {
    dst: &'a Sftp,
    to: &'a str,
    pipe: &'a Pipe,
    armed: bool,
}

impl Drop for PartGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        // 上传读到结尾以后可能正在改名。服务器支持 posix-rename 时改名是原子的，删临时文件伤不到目标；
        // 不支持时上传是先删目标再改名，这时临时文件里是唯一一份新内容，留着它
        if self.pipe.drained.load(Ordering::Acquire) && !self.dst.replaces_atomically() {
            return;
        }
        let (sftp, part) = (self.dst.clone(), format!("{}{PART_SUFFIX}", self.to));
        crate::spawn_cleanup(async move {
            let _ = sftp.remove(&part, false).await;
        });
    }
}
