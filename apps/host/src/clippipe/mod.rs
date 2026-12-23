//! 剪贴板里的文件（见 `airhand_link::files`、`crate::clipfiles`）经图标程序读写：会话进程是 SYSTEM，交给图标程序做。
//!
//! 借来的代码：airhand（https://github.com/sqlpxc/airhand）`client/src-tauri/src/winsvc/clip.rs`，
//! 提交 204c9062115f535e7d7d46c4a91c0de7c02cccda（v0.5.1），MIT，Copyright (c) sqlpxc。
//! 拆成了三个文件：这里是两边共用的消息、帧和连接，`agent.rs` 是会话进程一侧，`tray.rs` 是图标程序（上游的托盘）一侧；
//! 管道的建立、打开和各项核对换成我们自己的 `os.rs`（上游用它的 `winsvc/ipc.rs`）。和上游的差异见 vendor/README.md
//! 「airhand 的被控端」里「借来改写的文件」。
//!
//! * 主控端复制的文件要放进剪贴板，成为资源管理器（登录的用户）粘贴得了的虚拟文件：SYSTEM 进程里的数据对象
//!   资源管理器调不了，所以由图标程序放（[`agent::place`]），粘贴时图标程序经管道向会话进程列目录、读文件
//!   （会话进程再向主控端取）；
//! * 本机复制的文件要以登录的用户的身份读（不然主控端能借 SYSTEM 读到这个用户读不了的文件）：会话进程公告给主控端的
//!   是 `TrayFs`，主控端来取时经管道请图标程序读（[`agent::provider`]）；
//! * 剪贴板里复制了哪些文件也请图标程序读（[`agent::copied_files`]）：资源管理器复制的文件 SYSTEM 进程在剪贴板里看不到
//!   （文字看得到，`CF_HDROP` 这些格式看不到）。
//!
//! 管道 `\\.\pipe\evershell-host-clip-<会话>`，安全上的核对见 `os.rs`。会话进程是服务端，同一时刻只认最近连上的那个
//! 图标程序，先连的那条随即关掉。每条消息是 `u32 JSON 长度 | u32 数据长度 | JSON | 数据`（小端；数据是文件的内容）。请求带编号（`req`），
//! 回答带同一个编号。没有图标程序（没人登录、图标程序退出了）时：主控端复制的文件不放，本机复制的文件不公告，
//! 文字和图片照常（不经这条管道）。
//!
//! **会话进程不信对面**（同一个会话里的任何程序都能连上来，见 `os.rs`）：
//! - 收多长的消息看自己在等什么（[`Limits`]）：平时只收很短的，问了目录、文件清单、数据时才放宽到那种回答用得到的大小；
//!   内存随收到的内容增长，不按对方在帧头里报的长度分配；
//! - 替对方做的事同时最多 [`MAX_SERVING`] 件（回答写出去才算做完），排队等发的消息最多 [`MAX_QUEUE`] 条，超过就断开；
//! - 对方给的文字不进日志、不进状态。

pub mod agent;
pub mod os;
pub mod tray;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airhand_proto::files::{FileEntry, FileError};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tracing::debug;

/// 一条消息的 JSON、数据最多这么长（读到更长的直接断开，不分配）
const MAX_JSON: usize = 16 << 20;
const MAX_DATA: usize = 2 << 20;
/// 一次最多读这么多
const READ_CHUNK: usize = 1 << 20;
/// 等列目录的回答最多这么久（对方的目录可能很大、网络可能很慢）
const LIST_WAIT: Duration = Duration::from_secs(120);
/// 等一块数据最多这么久
const READ_WAIT: Duration = Duration::from_secs(120);
/// 等图标程序说剪贴板里复制了哪些文件最多这么久：系统等复制它的程序现做数据最多 30 秒，比它长一点，
/// 图标程序总会在这之前回答（不然是它出了问题）。慢不要紧：剪贴板换了内容就不等它了（见 `crate::clipboard`）
const COPIED_WAIT: Duration = Duration::from_secs(35);
/// 最多记着这么多个放进剪贴板的公告
const KEEP_OFFERS: usize = 4;
/// 不是在等的回答时，JSON 最多这么长。最长的是图标程序请求读一个文件时带的路径（最多 64 段、每段 1 KiB，协议的上限）
const SMALL_JSON: usize = 128 << 10;
/// 「复制了哪些文件」「这些文件的清单」的回答：一次公告最多 1 万项（协议的上限），一项按 800 字节算。
/// 图标程序保证不超过它，多出来的不要（见 [`fit`]）
const ITEMS_JSON: usize = 8 << 20;
/// 替对方做的事（列目录、读文件）同时最多几件。资源管理器粘贴时一件一件来，平时只有一件
const MAX_SERVING: usize = 8;
/// 在等回答的请求最多几个（等不到、已经放弃的也算，直到回答来了）。主控端同时最多取 8 个文件，用不到这么多
const MAX_CALLS: usize = 64;
/// 排着队等发的消息最多几条：到了这个数，说明对方不读了
const MAX_QUEUE: usize = 256;

/// 管道上的消息（见模块说明）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Msg {
    // ── 会话进程 → 图标程序 ──
    /// 主控端复制的文件：放进剪贴板（`key` 认它）
    Place { key: u64, items: Vec<FileEntry> },
    /// 剪贴板里还是它的话拿掉
    Withdraw { key: u64 },
    /// 本机复制的这些路径：图标程序建一个 `LocalFs`（编号 `id`），回答 `Items`
    Local { req: u64, id: u64, paths: Vec<PathBuf> },
    LocalList { req: u64, id: u64, path: Vec<String> },
    /// 打开一个文件（编号 `file`，从 `offset` 开始读），回答 `Opened`
    LocalOpen {
        req: u64,
        id: u64,
        file: u64,
        path: Vec<String>,
        offset: u64,
    },
    /// 从打开的文件接着读最多 `len` 字节，回答 `Data`
    LocalRead { req: u64, file: u64, len: u32 },
    LocalClose { file: u64 },
    LocalDrop { id: u64 },
    /// 本机剪贴板里复制了哪些文件（图标程序读，见模块说明），回答 `Copied`
    ReadCopied { req: u64 },

    // ── 图标程序 → 会话进程 ──
    /// 放进剪贴板了（放不了也说）
    Ready { key: u64 },
    Items { req: u64, items: Vec<FileEntry> },
    /// 剪贴板里复制的文件（没有、是自己放的对方的文件：空的）；`error`：读不了
    Copied {
        req: u64,
        paths: Vec<PathBuf>,
        error: Option<CopiedError>,
    },
    Opened {
        req: u64,
        entry: Option<FileEntry>,
        error: Option<FileError>,
    },
    RemoteList {
        req: u64,
        key: u64,
        path: Vec<String>,
        recursive: bool,
    },
    /// 从 `offset` 开始读对方的文件最多 `len` 字节（`file`：图标程序选的编号，会话进程开着它、接着读），回答 `Data`
    RemoteRead {
        req: u64,
        key: u64,
        file: u64,
        path: Vec<String>,
        size: u64,
        mtime: Option<u64>,
        offset: u64,
        len: u32,
    },
    RemoteClose { file: u64 },

    // ── 两个方向的回答 ──
    Listed {
        req: u64,
        entries: Vec<FileEntry>,
        error: Option<FileError>,
    },
    /// 数据在后面；`eof`：到末尾了
    Data {
        req: u64,
        error: Option<FileError>,
        eof: bool,
    },
}

/// 图标程序为什么读不了剪贴板。只有种类、没有说明文字：会话进程会把它写进日志，文字由对方给的话能冒充别的记录
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum CopiedError {
    /// 别的程序正开着剪贴板
    Occupied,
    Other,
}

/// 一条消息最多收多长
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Limits {
    json: usize,
    data: usize,
}

impl Limits {
    /// 图标程序收会话进程的消息：对面是核对过所有者的系统进程，只防出错
    const FULL: Self = Self {
        json: MAX_JSON,
        data: MAX_DATA,
    };
    /// 会话进程没在等什么时
    const SMALL: Self = Self {
        json: SMALL_JSON,
        data: 0,
    };

    /// 对请求 `msg` 的回答
    fn reply_to(msg: &Msg) -> Self {
        match msg {
            Msg::ReadCopied { .. } | Msg::Local { .. } => Self {
                json: ITEMS_JSON,
                data: 0,
            },
            // 一个目录里能有几万项
            Msg::LocalList { .. } | Msg::RemoteList { .. } => Self {
                json: MAX_JSON,
                data: 0,
            },
            Msg::LocalRead { len, .. } | Msg::RemoteRead { len, .. } => Self {
                json: SMALL_JSON,
                data: (*len as usize).min(READ_CHUNK),
            },
            _ => Self::SMALL,
        }
    }

    fn or(self, other: Self) -> Self {
        Self {
            json: self.json.max(other.json),
            data: self.data.max(other.data),
        }
    }
}

/// 开头的这些项写成 JSON 不超过 `max` 字节、也不超过协议允许的项数；多出来的不要（不然对面嫌太长会断开）
fn fit<T: Serialize>(mut items: Vec<T>, max: usize) -> Vec<T> {
    items.truncate(airhand_proto::files::MAX_OFFER);
    let mut size = 0;
    let keep = items
        .iter()
        .take_while(|x| {
            size += serde_json::to_vec(x).map_or(max, |j| j.len() + 1);
            size <= max
        })
        .count();
    items.truncate(keep);
    items
}

impl Msg {
    /// 回答的是哪个请求
    fn reply_to(&self) -> Option<u64> {
        match self {
            Msg::Items { req, .. }
            | Msg::Copied { req, .. }
            | Msg::Opened { req, .. }
            | Msg::Listed { req, .. }
            | Msg::Data { req, .. } => Some(*req),
            _ => None,
        }
    }
}

struct Frame {
    msg: Msg,
    data: Vec<u8>,
}

/// 帧头：JSON 长度、数据长度（各 4 字节小端）。超过上限的拒绝（纯函数，读之前先判断，不按对方说的长度分配）
fn parse_head(head: [u8; 8], max: Limits) -> Result<(usize, usize)> {
    let json_len = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
    let data_len = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
    if json_len > max.json || data_len > max.data {
        bail!("剪贴板管道上的一条消息过大");
    }
    Ok((json_len, data_len))
}

fn encode_head(json_len: usize, data_len: usize) -> Result<[u8; 8]> {
    if json_len > MAX_JSON || data_len > MAX_DATA {
        bail!("剪贴板管道上的一条消息过大");
    }
    let mut head = [0u8; 8];
    head[..4].copy_from_slice(&(json_len as u32).to_le_bytes());
    head[4..].copy_from_slice(&(data_len as u32).to_le_bytes());
    Ok(head)
}

async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, f: &Frame) -> Result<()> {
    let json = serde_json::to_vec(&f.msg)?;
    let head = encode_head(json.len(), f.data.len())?;
    w.write_all(&head).await?;
    w.write_all(&json).await?;
    w.write_all(&f.data).await?;
    Ok(())
}

/// 读 `len` 字节。内存随收到的内容增长：对方只报一个长度、不发内容，占不了内存
async fn read_bytes<R: AsyncRead + Unpin>(r: &mut R, len: usize) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(len.min(64 << 10));
    r.take(len as u64).read_to_end(&mut out).await?;
    if out.len() != len {
        bail!("剪贴板管道在一条消息的中间断开");
    }
    Ok(out)
}

/// 读一帧。`max`：读到帧头以后才问，这时最多收多长。对方正常断开（在帧与帧之间）时是 `None`。
/// 错误里不带对方给的文字（JSON 的解析错误会引用原文）
async fn read_frame<R: AsyncRead + Unpin>(r: &mut R, max: impl Fn() -> Limits) -> Result<Option<Frame>> {
    let mut head = [0u8; 8];
    match r.read_exact(&mut head).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let (json_len, data_len) = parse_head(head, max())?;
    let json = read_bytes(r, json_len).await?;
    let data = read_bytes(r, data_len).await?;
    Ok(Some(Frame {
        msg: serde_json::from_slice(&json)
            .ok()
            .context("剪贴板管道上的消息格式不正确")?,
        data,
    }))
}

/// 管道上是 JSON：不是 Unicode 的路径发不了（`LocalFs` 也不要名字不是 Unicode 的），去掉
fn json_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter(|p| p.to_str().is_some()).collect()
}

/// 等发的一条，和（是回答时）它占着的名额：写出去以后才放
type Queued = (Frame, Option<OwnedSemaphorePermit>);

/// 在等的一个回答
struct Waiting {
    limits: Limits,
    /// 等的人放弃了以后是 `None`：回答晚到时仍按它的大小收，收到丢掉
    tx: Option<std::sync::mpsc::Sender<Frame>>,
}

/// 一条管道连接：发消息，发请求、等回答（阻塞地等：在平台、`spawn_blocking` 的线程上）
struct Conn {
    tx: mpsc::Sender<Queued>,
    next: AtomicU64,
    replies: Mutex<HashMap<u64, Waiting>>,
    /// 没在等回答时最多收多长
    base: Limits,
    /// 替对方做的事的名额（见 [`MAX_SERVING`]）
    serving: Arc<Semaphore>,
    closed: watch::Sender<bool>,
}

impl Conn {
    /// `base`：没在等回答时最多收多长。返回的另一半交给 [`pump`]
    fn new(base: Limits) -> (Arc<Self>, mpsc::Receiver<Queued>) {
        let (tx, rx) = mpsc::channel(MAX_QUEUE);
        let conn = Arc::new(Self {
            tx,
            next: AtomicU64::new(1),
            replies: Mutex::default(),
            base,
            serving: Arc::new(Semaphore::new(MAX_SERVING)),
            closed: watch::Sender::new(false),
        });
        (conn, rx)
    }

    fn id(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    /// 发一条。连接断了、对方一直不读（队伍满了，随即断开）时是 `false`
    fn send(&self, msg: Msg, data: Vec<u8>) -> bool {
        self.queue(msg, data, None)
    }

    /// 回答对方的一个请求，名额等写出去以后才放
    fn answer(&self, permit: OwnedSemaphorePermit, msg: Msg, data: Vec<u8>) -> bool {
        self.queue(msg, data, Some(permit))
    }

    fn queue(&self, msg: Msg, data: Vec<u8>, permit: Option<OwnedSemaphorePermit>) -> bool {
        match self.tx.try_send((Frame { msg, data }, permit)) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.shutdown();
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    /// 要替对方做一件事：拿一个名额。已经满了是 `None`
    fn begin(&self) -> Option<OwnedSemaphorePermit> {
        self.serving.clone().try_acquire_owned().ok()
    }

    /// 发请求 `make(编号)`，等回答（最多 `wait`）。连接断了、等不到是 `None`
    fn call(&self, make: impl FnOnce(u64) -> Msg, wait: Duration) -> Option<Frame> {
        let req = self.id();
        let msg = make(req);
        let (tx, rx) = std::sync::mpsc::channel();
        {
            let mut replies = self.replies.lock().unwrap();
            if replies.len() >= MAX_CALLS {
                drop(replies);
                // 这么多都没有回答：对方出了问题，断开重来
                self.shutdown();
                return None;
            }
            let limits = Limits::reply_to(&msg);
            replies.insert(req, Waiting { limits, tx: Some(tx) });
        }
        if !self.send(msg, Vec::new()) {
            self.replies.lock().unwrap().remove(&req);
            return None;
        }
        let got = rx.recv_timeout(wait).ok();
        if got.is_none()
            && let Some(w) = self.replies.lock().unwrap().get_mut(&req)
        {
            w.tx = None;
        }
        got
    }

    /// 现在最多收多长：没在等什么时是 `base`，在等的回答可能更长
    fn limits(&self) -> Limits {
        self.replies.lock().unwrap().values().fold(self.base, |l, w| l.or(w.limits))
    }

    /// 一个回答到了：交给在等它的（没人在等的丢掉）
    fn reply(&self, f: Frame) {
        let Some(req) = f.msg.reply_to() else { return };
        if let Some(tx) = self.replies.lock().unwrap().remove(&req).and_then(|w| w.tx) {
            let _ = tx.send(f);
        }
    }

    /// 让 [`pump`] 停下、关掉管道
    fn shutdown(&self) {
        self.closed.send_replace(true);
    }

    async fn wait_closed(&self) {
        let _ = self.closed.subscribe().wait_for(|c| *c).await;
    }

    /// 做 `work`，做到一半连接断了就不做了
    async fn until_closed<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            () = self.wait_closed() => None,
            v = work => Some(v),
        }
    }

    /// 连接断了：在等的都不用等了，替对方做的都停下
    fn close(&self) {
        self.shutdown();
        self.replies.lock().unwrap().clear();
    }
}

/// 读写一条管道，直到断开或者 [`Conn::shutdown`]：`handle` 处理收到的每一条（回答已经交给了在等的）
async fn pump<P, H>(pipe: P, conn: Arc<Conn>, mut rx: mpsc::Receiver<Queued>, handle: H)
where
    P: AsyncRead + AsyncWrite + Unpin,
    H: Fn(Frame),
{
    let (mut r, mut w) = tokio::io::split(pipe);
    let writer = async {
        while let Some((f, permit)) = rx.recv().await {
            if let Err(e) = write_frame(&mut w, &f).await {
                debug!("剪贴板管道写入失败：{e:#}");
                break;
            }
            drop(permit);
        }
    };
    let reader = async {
        loop {
            match read_frame(&mut r, || conn.limits()).await {
                Ok(Some(f)) if f.msg.reply_to().is_some() => conn.reply(f),
                Ok(Some(f)) => handle(f),
                Ok(None) => break,
                Err(e) => {
                    debug!("剪贴板管道读取失败：{e:#}");
                    break;
                }
            }
        }
    };
    tokio::select! {
        () = conn.wait_closed() => {}
        () = writer => {}
        () = reader => {}
    }
    drop(rx);
    conn.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 消息经管道的格式往返（数据原样）；在帧与帧之间断开是正常结束
    #[tokio::test]
    async fn frames_roundtrip() {
        let (mut a, mut b) = tokio::io::duplex(1 << 20);
        let f = Frame {
            msg: Msg::Data {
                req: 7,
                error: Some(FileError::Denied),
                eof: true,
            },
            data: vec![1, 2, 3],
        };
        write_frame(&mut a, &f).await.unwrap();
        let back = read_frame(&mut b, || Limits::FULL).await.unwrap().unwrap();
        assert!(matches!(
            back.msg,
            Msg::Data {
                req: 7,
                error: Some(FileError::Denied),
                eof: true
            }
        ));
        assert_eq!(back.data, [1, 2, 3]);
        drop(a);
        assert!(read_frame(&mut b, || Limits::FULL).await.unwrap().is_none());
    }

    /// 帧头的格式：JSON 长度、数据长度，各 4 字节小端；超过上限的读之前就拒绝
    #[test]
    fn frame_heads_are_bounded() {
        let head = encode_head(5, 3).unwrap();
        assert_eq!(head, [5, 0, 0, 0, 3, 0, 0, 0]);
        assert_eq!(parse_head(head, Limits::FULL).unwrap(), (5, 3));
        assert_eq!(parse_head(encode_head(MAX_JSON, MAX_DATA).unwrap(), Limits::FULL).unwrap(), (MAX_JSON, MAX_DATA));
        let mut big = [0u8; 8];
        big[..4].copy_from_slice(&(MAX_JSON as u32 + 1).to_le_bytes());
        assert!(parse_head(big, Limits::FULL).is_err());
        let mut big = [0u8; 8];
        big[4..].copy_from_slice(&(MAX_DATA as u32 + 1).to_le_bytes());
        assert!(parse_head(big, Limits::FULL).is_err());
        assert!(parse_head([0xff; 8], Limits::FULL).is_err());
        assert!(encode_head(0, MAX_DATA + 1).is_err());
    }

    /// 对方说的长度超过上限：不分配、直接报错（连接随之断开）
    #[tokio::test]
    async fn oversized_frames_are_rejected() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&[0xff; 8]).await.unwrap();
        assert!(read_frame(&mut b, || Limits::FULL).await.is_err());
    }

    /// 帧中间断开、JSON 不对、不认识的消息：都是错误，不是「正常结束」
    #[tokio::test]
    async fn broken_frames_are_errors() {
        // 头说有 10 字节 JSON，只给了 2 字节就断开
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&encode_head(10, 0).unwrap()).await.unwrap();
        a.write_all(b"{}").await.unwrap();
        drop(a);
        assert!(read_frame(&mut b, || Limits::FULL).await.is_err());

        for json in [&b"not json"[..], br#"{"t":"bogus"}"#, br#"{"t":"ready"}"#] {
            let (mut a, mut b) = tokio::io::duplex(64);
            a.write_all(&encode_head(json.len(), 0).unwrap()).await.unwrap();
            a.write_all(json).await.unwrap();
            assert!(read_frame(&mut b, || Limits::FULL).await.is_err(), "{}", String::from_utf8_lossy(json));
        }
    }

    /// 消息的 JSON 形状（两个程序版本不同时也要对得上：同一次安装里两个程序总是一起换，这里只是钉住格式）
    #[test]
    fn message_json_shape() {
        let j = serde_json::to_string(&Msg::Ready { key: 3 }).unwrap();
        assert_eq!(j, r#"{"t":"ready","key":3}"#);
        let j = serde_json::to_string(&Msg::ReadCopied { req: 9 }).unwrap();
        assert_eq!(j, r#"{"t":"readCopied","req":9}"#);
        let m: Msg = serde_json::from_str(r#"{"t":"localRead","req":1,"file":2,"len":3}"#).unwrap();
        assert!(matches!(m, Msg::LocalRead { req: 1, file: 2, len: 3 }));
        assert_eq!(m.reply_to(), None);
        let m: Msg = serde_json::from_str(r#"{"t":"copied","req":4,"paths":[],"error":null}"#).unwrap();
        assert_eq!(m.reply_to(), Some(4));
        // 读不了的原因只有种类：对方塞进来的文字连消息都解析不了
        let m: Msg = serde_json::from_str(r#"{"t":"copied","req":4,"paths":[],"error":"occupied"}"#).unwrap();
        assert!(matches!(m, Msg::Copied { error: Some(CopiedError::Occupied), .. }));
        assert!(serde_json::from_str::<Msg>(r#"{"t":"copied","req":4,"paths":[],"error":"x\nforged"}"#).is_err());
    }

    /// 不是 Unicode 的路径发不了，去掉
    #[test]
    fn non_unicode_paths_are_dropped() {
        use std::os::windows::ffi::OsStringExt;
        let bad = PathBuf::from(std::ffi::OsString::from_wide(&[0x61, 0xD800, 0x62]));
        let good = PathBuf::from(r"C:\Users\a\复制的.txt");
        assert_eq!(json_paths(vec![bad, good.clone()]), vec![good]);
    }

    /// 等回答：编号对上的交给在等的；连接断了在等的马上返回
    #[test]
    fn calls_get_their_own_reply() {
        let (conn, mut rx) = Conn::new(Limits::SMALL);
        let c = conn.clone();
        let t = std::thread::spawn(move || c.call(|req| Msg::ReadCopied { req }, Duration::from_secs(5)));
        let sent = rx.blocking_recv().unwrap();
        let Msg::ReadCopied { req } = sent.0.msg else { panic!() };
        // 别的编号的回答不交给它
        conn.reply(Frame {
            msg: Msg::Copied {
                req: req + 100,
                paths: vec![],
                error: None,
            },
            data: vec![],
        });
        conn.reply(Frame {
            msg: Msg::Copied {
                req,
                paths: vec![PathBuf::from("x")],
                error: None,
            },
            data: vec![],
        });
        let got = t.join().unwrap().unwrap();
        assert!(matches!(got.msg, Msg::Copied { paths, .. } if paths == [PathBuf::from("x")]));

        let c = conn.clone();
        let t = std::thread::spawn(move || c.call(|req| Msg::ReadCopied { req }, Duration::from_secs(30)));
        let _ = rx.blocking_recv().unwrap();
        let started = std::time::Instant::now();
        conn.close();
        assert!(t.join().unwrap().is_none());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    fn copied(req: u64) -> Msg {
        Msg::Copied {
            req,
            paths: vec![],
            error: None,
        }
    }

    /// 会话进程没在等什么时只收短消息、不收数据；在等的回答按它的种类放宽，收到以后收回；等的人放弃了，晚到的照样收得下
    #[test]
    fn limits_follow_what_is_being_waited_for() {
        let (conn, mut rx) = Conn::new(Limits::SMALL);
        assert_eq!(conn.limits(), Limits { json: SMALL_JSON, data: 0 });
        assert!(parse_head(encode_head(SMALL_JSON + 1, 0).unwrap(), conn.limits()).is_err());
        assert!(parse_head(encode_head(10, 1).unwrap(), conn.limits()).is_err());

        let got = conn.call(|req| Msg::LocalRead { req, file: 1, len: 500 }, Duration::from_millis(1));
        assert!(got.is_none());
        assert_eq!(conn.limits(), Limits { json: SMALL_JSON, data: 500 }, "放弃了也还收得下晚到的");
        assert!(conn.call(|req| Msg::ReadCopied { req }, Duration::from_millis(1)).is_none());
        assert_eq!(conn.limits(), Limits { json: ITEMS_JSON, data: 500 });
        for _ in 0..2 {
            let req = match rx.try_recv().unwrap().0.msg {
                Msg::LocalRead { req, .. } | Msg::ReadCopied { req } => req,
                _ => panic!(),
            };
            conn.reply(Frame { msg: copied(req), data: vec![] });
        }
        assert_eq!(conn.limits(), Limits::SMALL);

        // 要得再多，数据也不超过一块
        let big = Limits::reply_to(&Msg::LocalRead { req: 1, file: 1, len: u32::MAX });
        assert_eq!(big.data, READ_CHUNK);
        // 上限都没有超过以前的
        for l in [Limits::SMALL, big, Limits::reply_to(&Msg::ReadCopied { req: 1 })] {
            assert!(l.json <= Limits::FULL.json && l.data <= Limits::FULL.data);
        }
    }

    /// 协议允许的最长路径放得进短消息
    #[test]
    fn the_longest_path_fits_a_small_message() {
        use airhand_proto::files::{MAX_DEPTH, MAX_NAME};
        let msg = Msg::RemoteRead {
            req: u64::MAX,
            key: u64::MAX,
            file: u64::MAX,
            path: vec!["n".repeat(MAX_NAME); MAX_DEPTH],
            size: u64::MAX,
            mtime: Some(u64::MAX),
            offset: u64::MAX,
            len: u32::MAX,
        };
        assert!(serde_json::to_vec(&msg).unwrap().len() <= SMALL_JSON);
    }

    /// 只报一个很大的长度、不发内容：不按报的长度占内存；内容不够就断开的是错误
    #[tokio::test]
    async fn memory_follows_the_content_not_the_header() {
        let (mut a, mut b) = tokio::io::duplex(1 << 10);
        a.write_all(b"abc").await.unwrap();
        drop(a);
        assert!(read_bytes(&mut b, MAX_JSON).await.is_err());
        let (mut a, mut b) = tokio::io::duplex(1 << 20);
        let data = vec![7u8; 300_000];
        a.write_all(&data).await.unwrap();
        a.write_all(b"next").await.unwrap();
        assert_eq!(read_bytes(&mut b, data.len()).await.unwrap(), data);
        assert_eq!(read_bytes(&mut b, 4).await.unwrap(), b"next");
    }

    /// 解析不了的消息，错误里不带对方给的文字
    #[tokio::test]
    async fn parse_errors_do_not_quote_the_peer() {
        let json = br#"{"t":"forged record"}"#;
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&encode_head(json.len(), 0).unwrap()).await.unwrap();
        a.write_all(json).await.unwrap();
        let e = read_frame(&mut b, || Limits::SMALL).await.err().unwrap();
        assert!(!format!("{e:#}{e:?}").contains("forged"));
    }

    /// 清单按项数、按大小截断
    #[test]
    fn long_lists_are_cut_to_fit() {
        assert_eq!(fit(vec!["abc"; 10], 1000).len(), 10);
        // 一项 5 字节加一个逗号
        assert_eq!(fit(vec!["abc"; 10], 18).len(), 3);
        assert_eq!(fit(vec![0u8; airhand_proto::files::MAX_OFFER + 5], ITEMS_JSON).len(), airhand_proto::files::MAX_OFFER);
        assert!(fit(Vec::<u8>::new(), 0).is_empty());
    }

    /// 对方不读：排队的到了上限就断开，不无限堆积；等不到回答的请求太多也断开
    #[test]
    fn a_peer_that_never_reads_is_dropped() {
        let (conn, _rx) = Conn::new(Limits::SMALL);
        for _ in 0..MAX_QUEUE {
            assert!(conn.send(Msg::Withdraw { key: 1 }, vec![]));
        }
        assert!(!*conn.closed.borrow());
        assert!(!conn.send(Msg::Withdraw { key: 1 }, vec![]));
        assert!(*conn.closed.borrow());

        let (conn, mut rx) = Conn::new(Limits::SMALL);
        for _ in 0..MAX_CALLS {
            assert!(conn.call(|req| Msg::ReadCopied { req }, Duration::ZERO).is_none());
            rx.try_recv().unwrap();
        }
        assert!(!*conn.closed.borrow());
        assert!(conn.call(|req| Msg::ReadCopied { req }, Duration::from_secs(60)).is_none());
        assert!(*conn.closed.borrow());
    }

    /// 关掉一条连接：管道马上断开（对方读到结束），正在替它做的事停下，在等的马上返回
    #[tokio::test]
    async fn shutting_down_closes_the_pipe_and_stops_the_work() {
        let (ours, mut theirs) = tokio::io::duplex(1 << 10);
        let (conn, rx) = Conn::new(Limits::SMALL);
        let pumping = tokio::spawn(pump(ours, conn.clone(), rx, |_| {}));
        let c = conn.clone();
        let work = tokio::spawn(async move { c.until_closed(std::future::pending::<()>()).await });
        let c = conn.clone();
        let call = tokio::task::spawn_blocking(move || c.call(|req| Msg::ReadCopied { req }, Duration::from_secs(60)));
        assert!(read_frame(&mut theirs, || Limits::FULL).await.unwrap().is_some());
        conn.shutdown();
        let wait = Duration::from_secs(5);
        tokio::time::timeout(wait, pumping).await.unwrap().unwrap();
        assert!(tokio::time::timeout(wait, work).await.unwrap().unwrap().is_none());
        assert!(tokio::time::timeout(wait, call).await.unwrap().unwrap().is_none());
        assert!(read_frame(&mut theirs, || Limits::FULL).await.unwrap().is_none());
        assert!(!conn.send(Msg::Withdraw { key: 1 }, vec![]));
    }
}
