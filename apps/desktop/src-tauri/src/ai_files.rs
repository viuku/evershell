//! 「AI 接入」的四个文件工具（docs/specs/ai-channel.md「交给 AI 的工具」第二步）：
//! `read_file`、`write_file`、`upload_file`、`download_file`，走 AI 标签页那条连接的 SFTP，不经过终端。
//!
//! 分工：**本机这头的文件由转接进程（`mcp.rs`）读写**，应用只管服务器那一头，不替 AI 读写本机文件。
//! 这里放两头共用的参数检查、答复文字，以及应用这头“拿到连接以后”的操作（不依赖 Tauri，tests/session.rs 用本机测试服务器测）。
//!
//! 远程路径只交给 SFTP，**绝不拼进 shell 命令**。服务器给的文字（路径、文件名、报错）回显前过 `ssh_core::untrusted`。
//! 这里不写日志：路径是用户数据，文件内容更不能进日志。

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use serde_json::Value;
use ssh_core::{FileKind, Sftp, TransferProgress, untrusted};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::transfer::CancelToken;

pub const READ_FILE: &str = "read_file";
pub const WRITE_FILE: &str = "write_file";
pub const UPLOAD_FILE: &str = "upload_file";
pub const DOWNLOAD_FILE: &str = "download_file";

/// `read_file` 默认读多少字节
pub const READ_DEFAULT: u64 = 64 * 1024;
/// `read_file` 一次最多读多少字节
pub const READ_MAX: u64 = 1 << 20;
/// `write_file` 的内容上限（UTF-8 字节）
pub const WRITE_MAX: usize = 1 << 20;
/// 上传、下载单个文件的上限
pub const TRANSFER_MAX: u64 = 2 << 30;
/// 远程路径的长度上限（字节）
pub const PATH_MAX: usize = 4096;
/// 文件名的长度上限（字节）
pub const NAME_MAX: usize = 255;
/// 传输阶段多久没有任何进展就放弃（不设总时限）
pub const TRANSFER_IDLE: Duration = Duration::from_secs(120);
/// 下载到本机时先写的临时文件后缀（和内核上传用的一样）
pub const PART_SUFFIX: &str = ".evershell-part";

const BAD_REMOTE_PATH: &str = "远程路径须为绝对路径，或以 ~/ 开头";
pub const NOT_TEXT: &str = "该文件不是文本文件，请用 download_file 下载";
const CHANGED: &str = "文件在下载过程中发生了变化";
const PEER_LEFT: &str = "转接程序在传输完成前断开了连接";
const CANCELLED: &str = "传输已中断";

pub fn is_file_tool(tool: &str) -> bool {
    matches!(tool, READ_FILE | WRITE_FILE | UPLOAD_FILE | DOWNLOAD_FILE)
}

/// 出错时的整句：`读取失败：原因` 这样，按工具换动词
pub fn failure(tool: &str, reason: &str) -> String {
    let verb = match tool {
        READ_FILE => "读取失败",
        WRITE_FILE => "写入失败",
        UPLOAD_FILE => "上传失败",
        DOWNLOAD_FILE => "下载失败",
        _ => "操作失败",
    };
    format!("{verb}：{reason}")
}

/// 易读的大小：`512 B`、`1.2 MB`、`120 KB`（和界面 `core/format.ts` 的 formatBytesLong 一样）
pub fn format_size(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    const UNITS: [&str; 5] = ["KB", "MB", "GB", "TB", "PB"];
    let mut v = n as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if v >= 100.0 { format!("{v:.0} {}", UNITS[i]) } else { format!("{v:.1} {}", UNITS[i]) }
}

/// 远程路径的格式：绝对路径，或 `~`、`~/…`（家目录）。不含 NUL，不超过 [`PATH_MAX`] 字节
pub fn check_remote_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("远程路径不能为空".into());
    }
    if path.contains('\0') {
        return Err("远程路径中含有 NUL 字符".into());
    }
    if path.len() > PATH_MAX {
        return Err(format!("远程路径超过 {PATH_MAX} 字节的上限"));
    }
    if path.starts_with('/') || path == "~" || path.starts_with("~/") {
        Ok(())
    } else {
        Err(BAD_REMOTE_PATH.into())
    }
}

/// 文件名像不像一段正常的名字：不为空，不是 `.` `..`，不含 `/` 和 NUL，不超过 [`NAME_MAX`] 字节。
/// 远程文件名是不可信输入，拼本机路径前要过这一关
pub fn safe_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\0']) && name.len() <= NAME_MAX
}

/// `~`、`~/x` 换成 SFTP 的家目录；绝对路径原样。调用前已经过 [`check_remote_path`]
pub async fn expand_remote(sftp: &Sftp, path: &str) -> Result<String, String> {
    let rest = match path.strip_prefix('~') {
        Some(rest) => rest,
        None => return Ok(path.to_string()),
    };
    let home = sftp.home_dir().await.map_err(|e| e.to_string())?;
    if !home.starts_with('/') {
        return Err("服务器返回的用户主目录不是绝对路径".into());
    }
    let home = home.trim_end_matches('/');
    Ok(match rest {
        "" if home.is_empty() => "/".to_string(),
        "" => home.to_string(),
        // rest 以 / 开头
        rest => format!("{home}{rest}"),
    })
}

pub(crate) fn str_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    match args.get(key) {
        None | Some(Value::Null) => Err(format!("缺少参数 {key}")),
        Some(Value::String(s)) => Ok(s),
        Some(_) => Err(format!("参数 {key} 须为字符串")),
    }
}

fn uint_arg(args: &Value, key: &str, default: u64) -> Result<u64, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v.as_u64().ok_or_else(|| format!("参数 {key} 须为非负整数")),
    }
}

/// `read_file` 的参数
#[derive(Debug, Clone, PartialEq)]
pub struct ReadArgs {
    pub path: String,
    pub offset: u64,
    pub max_bytes: u64,
}

impl ReadArgs {
    /// 检查参数，错误是原因（不带「读取失败：」）
    pub fn parse(args: &Value) -> Result<Self, String> {
        let path = str_arg(args, "path")?;
        check_remote_path(path)?;
        let offset = uint_arg(args, "offset", 0)?;
        let max_bytes = uint_arg(args, "max_bytes", READ_DEFAULT)?;
        if !(1..=READ_MAX).contains(&max_bytes) {
            return Err(format!("参数 max_bytes 须在 1 到 {READ_MAX} 之间"));
        }
        Ok(Self { path: path.to_string(), offset, max_bytes })
    }
}

/// `write_file` 的参数。内容不派生 `Debug`，免得被顺手打进日志
pub struct WriteArgs {
    pub path: String,
    pub content: String,
}

impl WriteArgs {
    pub fn parse(args: &Value) -> Result<Self, String> {
        let path = str_arg(args, "path")?;
        check_remote_path(path)?;
        let content = str_arg(args, "content")?;
        if content.len() > WRITE_MAX {
            return Err(format!("内容为 {}，超过 {} 的上限", format_size(content.len() as u64), format_size(WRITE_MAX as u64)));
        }
        Ok(Self { path: path.to_string(), content: content.to_string() })
    }
}

/// 太大的文件的报错原因
pub fn too_large(size: u64) -> String {
    format!("文件大小为 {}，超过 {} 的上限", format_size(size), format_size(TRANSFER_MAX))
}

/// 套接字上 `upload_file` 的参数（转接进程已经检查过本机文件，换成了大小和文件名）
#[derive(Debug, Clone, PartialEq)]
pub struct UploadArgs {
    pub remote_path: String,
    pub size: u64,
    pub name: String,
}

impl UploadArgs {
    pub fn parse(args: &Value) -> Result<Self, String> {
        no_local_path(args)?;
        let remote_path = str_arg(args, "remote_path")?;
        check_remote_path(remote_path)?;
        let size = args.get("size").and_then(Value::as_u64).ok_or("参数 size 须为非负整数")?;
        if size > TRANSFER_MAX {
            return Err(too_large(size));
        }
        let name = str_arg(args, "name")?;
        if !safe_name(name) {
            return Err("文件名不正确".into());
        }
        Ok(Self { remote_path: remote_path.to_string(), size, name: name.to_string() })
    }
}

/// 套接字上 `download_file` 的参数
#[derive(Debug, Clone, PartialEq)]
pub struct DownloadArgs {
    pub remote_path: String,
}

impl DownloadArgs {
    pub fn parse(args: &Value) -> Result<Self, String> {
        no_local_path(args)?;
        let remote_path = str_arg(args, "remote_path")?;
        check_remote_path(remote_path)?;
        Ok(Self { remote_path: remote_path.to_string() })
    }
}

/// 应用不接受任何本机路径：本机文件只由转接进程读写
fn no_local_path(args: &Value) -> Result<(), String> {
    if args.get("local_path").is_some() { Err("请求格式不正确".into()) } else { Ok(()) }
}

/// 应用这头一次文件工具请求，参数已检查
pub enum FileRequest {
    Read(ReadArgs),
    Write(WriteArgs),
    Upload(UploadArgs),
    Download(DownloadArgs),
}

impl FileRequest {
    /// 不是文件工具返回 None；参数不对返回整句报错（带「读取失败：」这类前缀）
    pub fn parse(tool: &str, args: &Value) -> Option<Result<Self, String>> {
        let parsed = match tool {
            READ_FILE => ReadArgs::parse(args).map(Self::Read),
            WRITE_FILE => WriteArgs::parse(args).map(Self::Write),
            UPLOAD_FILE => UploadArgs::parse(args).map(Self::Upload),
            DOWNLOAD_FILE => DownloadArgs::parse(args).map(Self::Download),
            _ => return None,
        };
        Some(parsed.map_err(|r| failure(tool, &r)))
    }

    pub fn tool(&self) -> &'static str {
        match self {
            Self::Read(_) => READ_FILE,
            Self::Write(_) => WRITE_FILE,
            Self::Upload(_) => UPLOAD_FILE,
            Self::Download(_) => DOWNLOAD_FILE,
        }
    }
}

/// 末尾不完整的那个 UTF-8 字符占了几个字节（截断点落在一个多字节字符中间时退回去）
fn incomplete_tail(data: &[u8]) -> usize {
    let n = data.len();
    for back in 1..=n.min(3) {
        let b = data[n - back];
        if b & 0xC0 == 0x80 {
            continue;
        }
        let need = match b {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => 1,
        };
        return if need > back { back } else { 0 };
    }
    0
}

/// 把读到的一段拼成给 AI 的文字。`data` 是从 `offset` 起最多读 `max + 1` 字节的结果（多读一字节用来判断后面还有没有），
/// `size` 是 stat 到的大小。错误是原因（不带前缀）
pub fn render_read(mut data: Vec<u8>, offset: u64, max: u64, size: Option<u64>) -> Result<String, String> {
    let eof = data.len() as u64 <= max;
    if !eof {
        data.truncate(max as usize);
    }
    if data.contains(&0) {
        return Err(NOT_TEXT.into());
    }
    let raw_len = data.len() as u64;
    if data.is_empty() {
        return Ok(if offset == 0 {
            "[空文件]".into()
        } else {
            format!("[文件共 {} 字节，起始位置已超出文件末尾]", size.unwrap_or(0))
        });
    }
    if !eof {
        let cut = incomplete_tail(&data);
        // 整段就是半个字符时（max_bytes 很小）照原样给，替换成 U+FFFD
        if cut < data.len() {
            data.truncate(data.len() - cut);
        }
    }
    let total = if eof { offset + raw_len } else { size.unwrap_or(0).max(offset + max + 1) };
    let end = offset + data.len() as u64;
    let text = String::from_utf8_lossy(&data);
    if offset == 0 && eof {
        Ok(text.into_owned())
    } else {
        Ok(format!("[文件共 {total} 字节，本次返回第 {offset}–{end} 字节]\n{text}"))
    }
}

/// `read_file`：返回给 AI 的文字，错误是整句
pub async fn read_file(sftp: &Sftp, a: &ReadArgs) -> Result<String, String> {
    let fail = |r: String| failure(READ_FILE, &r);
    let path = expand_remote(sftp, &a.path).await.map_err(fail)?;
    let (data, size) = sftp.read_range(&path, a.offset, a.max_bytes + 1).await.map_err(|e| fail(e.to_string()))?;
    render_read(data, a.offset, a.max_bytes, size).map_err(fail)
}

/// `write_file`：走内核的上传（先写临时文件再改名，不毁原文件）
pub async fn write_file(sftp: &Sftp, a: &WriteArgs) -> Result<String, String> {
    let fail = |r: String| failure(WRITE_FILE, &r);
    let path = expand_remote(sftp, &a.path).await.map_err(fail)?;
    let bytes = a.content.as_bytes();
    sftp.upload(&path, bytes, bytes.len() as u64, |_| {}).await.map_err(|e| fail(e.to_string()))?;
    Ok(format!("已写入 {}（{}）", untrusted(&path, PATH_MAX), format_size(bytes.len() as u64)))
}

/// 上传的目标完整路径：以 `/` 结尾或是服务器上已有的目录 → 目录下用本机文件名；否则就是它
pub async fn upload_target(sftp: &Sftp, a: &UploadArgs) -> Result<String, String> {
    let path = expand_remote(sftp, &a.remote_path).await.map_err(|r| failure(UPLOAD_FILE, &r))?;
    if path.ends_with('/') {
        return Ok(format!("{path}{}", a.name));
    }
    match sftp.stat(&path).await {
        Ok(entry) if entry.kind == FileKind::Dir => Ok(format!("{path}/{}", a.name)),
        _ => Ok(path),
    }
}

/// 把 `src` 的 `size` 字节写到服务器上的 `target`（内核先写临时文件再改名；`src` 出错时清掉临时文件，原文件不动）
pub async fn upload<R: AsyncRead + Unpin>(
    sftp: &Sftp,
    target: &str,
    name: &str,
    size: u64,
    src: R,
    on_progress: impl FnMut(TransferProgress),
) -> Result<String, String> {
    sftp.upload(target, src, size, on_progress).await.map_err(|e| failure(UPLOAD_FILE, &e.to_string()))?;
    Ok(format!("已上传 {} 到 {}（{}）", untrusted(name, NAME_MAX), untrusted(target, PATH_MAX), format_size(size)))
}

/// 下载前查到的：远程完整路径、大小、文件名（路径最后一段）
#[derive(Debug, Clone, PartialEq)]
pub struct DownloadPlan {
    pub path: String,
    pub size: u64,
    pub name: String,
}

pub async fn download_plan(sftp: &Sftp, a: &DownloadArgs) -> Result<DownloadPlan, String> {
    let fail = |r: String| failure(DOWNLOAD_FILE, &r);
    let path = expand_remote(sftp, &a.remote_path).await.map_err(fail)?;
    let entry = sftp.stat(&path).await.map_err(|e| fail(e.to_string()))?;
    if entry.kind == FileKind::Dir {
        return Err(fail("只支持下载单个文件，不支持文件夹".into()));
    }
    if entry.size > TRANSFER_MAX {
        return Err(fail(too_large(entry.size)));
    }
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
    Ok(DownloadPlan { path, size: entry.size, name })
}

/// 把 `plan` 的文件流式写进 `dest`，正好 `plan.size` 字节。文件在中途变长、变短都报错
pub async fn download<W: AsyncWrite + Unpin>(
    sftp: &Sftp,
    plan: &DownloadPlan,
    dest: W,
    on_progress: impl FnMut(TransferProgress),
) -> Result<(), String> {
    let mut dest = ExactWriter { inner: dest, remaining: plan.size };
    let n = sftp.download(&plan.path, &mut dest, on_progress).await.map_err(|e| failure(DOWNLOAD_FILE, &e.to_string()))?;
    if n != plan.size {
        return Err(failure(DOWNLOAD_FILE, CHANGED));
    }
    Ok(())
}

/// 最多收 `remaining` 字节，多了就报错（文件在下载途中变长了，不能多写给转接进程）
struct ExactWriter<W> {
    inner: W,
    remaining: u64,
}

impl<W: AsyncWrite + Unpin> AsyncWrite for ExactWriter<W> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if buf.len() as u64 > self.remaining {
            return Poll::Ready(Err(io::Error::other(CHANGED)));
        }
        let r = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &r {
            self.remaining -= *n as u64;
        }
        r
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 从套接字上正好读 `remaining` 字节交给内核上传：读够了算结束，不多读；
/// 不够就断了算出错（内核随之清掉服务器上的临时文件）；`token` 取消了也算出错
pub struct ExactReader<R> {
    inner: R,
    remaining: u64,
    token: CancelToken,
}

impl<R> ExactReader<R> {
    pub fn new(inner: R, size: u64, token: CancelToken) -> Self {
        Self { inner, remaining: size, token }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for ExactReader<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if self.token.is_cancelled() {
            return Poll::Ready(Err(io::Error::other(CANCELLED)));
        }
        if self.remaining == 0 || buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        let room = (buf.remaining() as u64).min(self.remaining) as usize;
        let mut limited = ReadBuf::new(buf.initialize_unfilled_to(room));
        match Pin::new(&mut self.inner).poll_read(cx, &mut limited) {
            Poll::Ready(Ok(())) => {
                let n = limited.filled().len();
                if n == 0 {
                    return Poll::Ready(Err(io::Error::new(io::ErrorKind::UnexpectedEof, PEER_LEFT)));
                }
                buf.advance(n);
                self.remaining -= n as u64;
                Poll::Ready(Ok(()))
            }
            other => other,
        }
    }
}

/// 一次传输是怎么结束的
#[derive(Debug, PartialEq)]
pub enum Ended<T> {
    Done(T),
    /// `idle` 这么久没有任何进展
    Stalled,
    /// `stop` 先到了（通道关了）
    Stopped,
}

/// 盯着一次传输：`activity` 每有进展加一；超过 `idle` 没变或 `stop` 先到，就取消 `token`，
/// 给传输 [`crate::transfer::CANCEL_GRACE`] 自己收尾（内核清掉服务器上的临时文件），还不结束就丢掉
pub async fn supervise<F: Future, S: Future>(
    fut: F,
    activity: &AtomicU64,
    token: &CancelToken,
    idle: Duration,
    stop: S,
) -> Ended<F::Output> {
    let mut fut = std::pin::pin!(fut);
    let mut stop = std::pin::pin!(stop);
    let tick = (idle / 4).max(Duration::from_millis(10));
    let mut seen = activity.load(Ordering::Relaxed);
    let mut since = tokio::time::Instant::now();
    let ended = loop {
        tokio::select! {
            r = &mut fut => return Ended::Done(r),
            _ = &mut stop => break Ended::Stopped,
            _ = tokio::time::sleep(tick) => {
                let now = activity.load(Ordering::Relaxed);
                if now != seen {
                    seen = now;
                    since = tokio::time::Instant::now();
                } else if since.elapsed() >= idle {
                    break Ended::Stalled;
                }
            }
        }
    };
    token.cancel();
    let _ = tokio::time::timeout(crate::transfer::CANCEL_GRACE, fut).await;
    ended
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sizes_read_like_the_ui() {
        assert_eq!(format_size(0), "0 B");
        assert_eq!(format_size(1023), "1023 B");
        assert_eq!(format_size(1024), "1.0 KB");
        assert_eq!(format_size(1_258_291), "1.2 MB");
        assert_eq!(format_size(150 * 1024), "150 KB");
        assert_eq!(format_size(TRANSFER_MAX), "2.0 GB");
    }

    #[test]
    fn remote_path_rules() {
        assert!(check_remote_path("/etc/nginx.conf").is_ok());
        assert!(check_remote_path("~/a.txt").is_ok());
        assert!(check_remote_path("~").is_ok());
        assert_eq!(check_remote_path("a.txt").unwrap_err(), BAD_REMOTE_PATH);
        assert_eq!(check_remote_path("~root/a").unwrap_err(), BAD_REMOTE_PATH);
        assert_eq!(check_remote_path("./a").unwrap_err(), BAD_REMOTE_PATH);
        assert!(check_remote_path("").is_err());
        assert!(check_remote_path("/a\0b").unwrap_err().contains("NUL"));
        assert!(check_remote_path(&format!("/{}", "a".repeat(PATH_MAX))).is_err());
        assert!(check_remote_path(&format!("/{}", "a".repeat(PATH_MAX - 1))).is_ok());
    }

    #[test]
    fn names_from_the_server_are_checked() {
        assert!(safe_name("a.txt"));
        assert!(safe_name("..a"));
        for bad in ["", ".", "..", "../x", "a/b", "a\0b", "/"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
        assert!(!safe_name(&"a".repeat(256)));
    }

    #[test]
    fn args_are_checked() {
        let r = ReadArgs::parse(&json!({ "server": "a", "path": "/x" })).unwrap();
        assert_eq!(r, ReadArgs { path: "/x".into(), offset: 0, max_bytes: READ_DEFAULT });
        assert!(ReadArgs::parse(&json!({ "path": "/x", "max_bytes": 0 })).is_err());
        assert!(ReadArgs::parse(&json!({ "path": "/x", "max_bytes": READ_MAX + 1 })).is_err());
        assert!(ReadArgs::parse(&json!({ "path": "/x", "offset": -1 })).is_err());
        assert_eq!(ReadArgs::parse(&json!({ "path": "x" })).unwrap_err(), BAD_REMOTE_PATH);
        assert_eq!(ReadArgs::parse(&json!({})).unwrap_err(), "缺少参数 path");

        assert!(WriteArgs::parse(&json!({ "path": "/x", "content": "a".repeat(WRITE_MAX) })).is_ok());
        assert!(WriteArgs::parse(&json!({ "path": "/x", "content": "a".repeat(WRITE_MAX + 1) })).err().unwrap().contains("上限"));
        assert!(WriteArgs::parse(&json!({ "path": "/x", "content": 1 })).is_err());

        let u = UploadArgs::parse(&json!({ "remote_path": "~/", "size": 3, "name": "a.txt" })).unwrap();
        assert_eq!(u.size, 3);
        assert!(UploadArgs::parse(&json!({ "remote_path": "/x", "size": TRANSFER_MAX + 1, "name": "a" })).unwrap_err().contains("上限"));
        assert!(UploadArgs::parse(&json!({ "remote_path": "/x", "size": 1, "name": "../a" })).is_err());
        // 应用不接受本机路径
        let with_local = json!({ "remote_path": "/x", "size": 1, "name": "a", "local_path": "/etc/passwd" });
        assert!(UploadArgs::parse(&with_local).is_err());
        assert!(DownloadArgs::parse(&json!({ "remote_path": "/x", "local_path": "/tmp/x" })).is_err());

        assert!(FileRequest::parse("run_command", &json!({})).is_none());
        let err = FileRequest::parse(READ_FILE, &json!({ "path": "rel" })).unwrap().err().unwrap();
        assert_eq!(err, format!("读取失败：{BAD_REMOTE_PATH}"));
    }

    #[test]
    fn rendering_reads() {
        // 整个文件
        assert_eq!(render_read(b"hello\n".to_vec(), 0, 100, Some(6)).unwrap(), "hello\n");
        assert_eq!(render_read(Vec::new(), 0, 100, Some(0)).unwrap(), "[空文件]");
        assert_eq!(render_read(Vec::new(), 50, 100, Some(6)).unwrap(), "[文件共 6 字节，起始位置已超出文件末尾]");
        // 只返回了一部分：多读的那一字节说明后面还有
        assert_eq!(render_read(b"abcdef".to_vec(), 0, 5, Some(20)).unwrap(), "[文件共 20 字节，本次返回第 0–5 字节]\nabcde");
        // 从中间读到结尾
        assert_eq!(render_read(b"def".to_vec(), 3, 10, Some(6)).unwrap(), "[文件共 6 字节，本次返回第 3–6 字节]\ndef");
        // 截断点落在「中」（E4 B8 AD）中间：退回不完整的两个字节
        let mut data = b"ab".to_vec();
        data.extend_from_slice("中".as_bytes());
        data.push(b'x');
        assert_eq!(render_read(data.clone(), 0, 4, Some(6)).unwrap(), "[文件共 6 字节，本次返回第 0–2 字节]\nab");
        assert_eq!(render_read(data, 0, 5, Some(6)).unwrap(), "[文件共 6 字节，本次返回第 0–5 字节]\nab中");
        // 中间不合法的字节换成 U+FFFD
        assert_eq!(render_read(vec![b'a', 0xFF, b'b'], 0, 10, None).unwrap(), "a\u{FFFD}b");
        // 含 NUL：不是文本
        assert_eq!(render_read(vec![b'a', 0, b'b'], 0, 10, None).unwrap_err(), NOT_TEXT);
        // 整段就是半个字符：照原样给
        assert_eq!(render_read("中".as_bytes().to_vec(), 0, 1, Some(3)).unwrap(), "[文件共 3 字节，本次返回第 0–1 字节]\n\u{FFFD}");
    }

    #[test]
    fn utf8_tail() {
        assert_eq!(incomplete_tail(b"abc"), 0);
        assert_eq!(incomplete_tail(&"中".as_bytes()[..1]), 1);
        assert_eq!(incomplete_tail(&"中".as_bytes()[..2]), 2);
        assert_eq!(incomplete_tail("中".as_bytes()), 0);
        assert_eq!(incomplete_tail(&"😀".as_bytes()[..3]), 3);
        assert_eq!(incomplete_tail(b""), 0);
    }

    #[tokio::test]
    async fn exact_reader_and_writer() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // 读够就停，后面的不读
        let src: &[u8] = b"abcdefgh";
        let mut r = ExactReader::new(src, 5, CancelToken::default());
        let mut out = Vec::new();
        r.read_to_end(&mut out).await.unwrap();
        assert_eq!(out, b"abcde");
        // 不够就断了：出错
        let src: &[u8] = b"abc";
        let mut r = ExactReader::new(src, 5, CancelToken::default());
        let err = r.read_to_end(&mut Vec::new()).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
        // 取消了：出错
        let token = CancelToken::default();
        token.cancel();
        let src: &[u8] = b"abc";
        assert!(ExactReader::new(src, 3, token).read_to_end(&mut Vec::new()).await.is_err());

        let mut w = ExactWriter { inner: Vec::new(), remaining: 4 };
        w.write_all(b"abc").await.unwrap();
        assert!(w.write_all(b"de").await.is_err(), "多了要报错");
        w.write_all(b"d").await.unwrap();
        assert_eq!(w.inner, b"abcd");
    }

    #[tokio::test]
    async fn supervise_gives_up_when_idle() {
        let activity = AtomicU64::new(0);
        let token = CancelToken::default();
        // 一直有进展：等它做完
        let work = async {
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(20)).await;
                activity.fetch_add(1, Ordering::Relaxed);
            }
            7
        };
        let r = supervise(work, &activity, &token, Duration::from_millis(100), std::future::pending::<()>()).await;
        assert_eq!(r, Ended::Done(7));
        assert!(!token.is_cancelled());

        // 没有进展：取消，给它收尾的机会
        let t = token.clone();
        let stuck = async move {
            t.cancelled().await;
            1
        };
        let r = supervise(stuck, &activity, &token, Duration::from_millis(80), std::future::pending::<()>()).await;
        assert_eq!(r, Ended::Stalled);
        assert!(token.is_cancelled());

        // 通道关了
        let token = CancelToken::default();
        let t = token.clone();
        let r = supervise(async move { t.cancelled().await }, &activity, &token, Duration::from_secs(60), async {}).await;
        assert_eq!(r, Ended::Stopped);
        assert!(token.is_cancelled());
    }
}
