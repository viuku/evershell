//! AI 接入的本机通道（docs/specs/ai-channel.md）：`EverShell mcp`（转接模式，`mcp.rs`）经 Unix 套接字连进来，
//! 这里把请求原样转给主窗口（`ai-request` 事件），等前端用 `ai_reply` 答复后写回去。
//!
//! **只转交**：闸门（总开关、逐台开关、首次确认）、连接清单、终端都在前端的 `core/ai-channel.ts`，
//! 这里不读连接清单、不碰保险箱。日志只记工具名和成败，不记参数和答复（里面是命令和服务器输出）。
//!
//! 套接字上一行一条 JSON：转接程序写 `{"v":1,"client":…,"tool":…,"args":{…}}`，应用回一行 [`AiReply`] 后关闭。
//! 一条连接只处理一个请求。转接程序发完请求**不关写的一头**：这边把读到结尾当作转接程序已经退出（AI 客户端取消了调用），
//! 不再等前端的答复，并发 `ai-cancel` 事件告诉主窗口这次调用作废（等答复超时同样）：前端在写进终端之前都能拦下，
//! 开着的首次确认框一并关掉。
//!
//! 文件工具（`ai_files.rs`）：前端只过闸门，回 `{ ok: true, grant: { session } }`，这边用那条会话的连接做 SFTP，
//! 文件内容不经过前端。`read_file`、`write_file` 仍是一行去一行回。上传、下载要在套接字上搬原始字节：
//! - `upload_file`：请求的 `args` 是 `{ server, remote_path, size, name }`。过了闸门回一行 `{"ok":true,"go":true}`，
//!   转接程序这才写 `size` 个字节，这边边收边写到服务器，写完回最后一行答复。闸门没过直接回错误，转接程序不发数据。
//! - `download_file`：`args` 是 `{ server, remote_path }`。过了闸门、stat 到大小后回一行
//!   `{"ok":true,"go":true,"size":N,"name":"<远程文件名>"}`，接着写 `N` 个字节，最后一行 `{"ok":true}` 表示完整。
//!   中途出错就直接断开，不写最后一行，转接程序据此删掉临时文件。
//!
//! 应用这头不接受任何本机路径；`grant.session` 只用来找连接。
//! 监听本身（[`listen`]）不依赖 Tauri，单元测试直接在临时目录里跑；Tauri 那层只是把请求发成事件。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use tokio::sync::oneshot;

/// 应用标识，**要和 `tauri.conf.json` 的 `identifier` 一致**（单元测试会核对）。
/// 转接模式不启动 Tauri，自己按它算应用数据目录，两边才找得到同一个套接字
pub const APP_IDENTIFIER: &str = "dev.evershell.desktop";
/// 开发和测试时把套接字指到别处（调试版只有设了它才监听）
pub const SOCKET_ENV: &str = "EVERSHELL_AI_SOCKET";
/// 转接程序和应用之间的格式版本，两边不一致时让用户重启 EverShell
pub const WIRE_VERSION: u64 = 1;
/// 主窗口收请求的事件名（apps/desktop/src/tauri-backend.ts）
const REQUEST_EVENT: &str = "ai-request";
/// 请求作废（转接程序断开、等答复超时）时发给主窗口的事件名，负载 `{ id }`：前端不再往终端里写，开着的确认框关掉
const CANCEL_EVENT: &str = "ai-cancel";

pub const UNSUPPORTED: &str = "当前系统暂不支持 AI 接入";
pub const VERSION_MISMATCH: &str = "EverShell 与转接程序版本不一致，请重新启动 EverShell";
const ANOTHER_INSTANCE: &str = "另一个 EverShell 正在提供 AI 接入";
const CLOSED: &str = "AI 接入已关闭";
const NO_MAIN_WINDOW: &str = "EverShell 主窗口未打开";
const REPLY_TIMEOUT_MSG: &str = "等待 EverShell 处理超时";
const TOO_MANY: &str = "请求过多，请稍后重试";
/// 前端答复的种类和工具对不上（文件工具没回 grant，或别的工具回了 grant）
pub const BAD_REPLY: &str = "EverShell 内部答复不正确，请重试";
/// grant 里的会话已经没了
pub const TAB_CLOSED: &str = "AI 标签页已关闭，请重新调用";

/// 一行请求最多多少字节（`write_file` 的内容在请求里，最多 1 MiB，转义后会变长）
pub const MAX_REQUEST: usize = 2 << 20;

/// 给 AI 的答复，形状和前端 `types.ts` 的 `AiReply` 一样：`{ ok: true, text }`、`{ ok: false, error }`，
/// 或文件工具过了闸门时的 `{ ok: true, grant: { session } }`（`grant` 只在前端和这里之间，不写到套接字上）。
/// 里面是命令输出，不派生 `Debug`，免得被顺手打进日志
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct AiReply {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<Grant>,
}

/// 前端放行了一次文件工具调用：用这条会话（`SshSession.ref`，即 `ssh_connect` 回的会话编号）的连接去做
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Grant {
    pub session: String,
}

impl AiReply {
    pub fn ok(text: impl Into<String>) -> Self {
        Self { ok: true, text: Some(text.into()), error: None, grant: None }
    }

    pub fn err(error: impl Into<String>) -> Self {
        Self { ok: false, text: None, error: Some(error.into()), grant: None }
    }

    pub fn grant(session: impl Into<String>) -> Self {
        Self { ok: true, text: None, error: None, grant: Some(Grant { session: session.into() }) }
    }

    /// 写到套接字上的一行
    pub fn to_line(&self) -> Vec<u8> {
        let mut line = serde_json::to_vec(self).unwrap_or_else(|_| r#"{"ok":false,"error":"答复无法编码"}"#.as_bytes().to_vec());
        line.push(b'\n');
        line
    }
}

/// 转接程序发来、检查过的一次请求
pub struct Incoming {
    /// MCP 客户端自报的名字，已清掉控制字符并限长
    pub client: String,
    /// 只含 `[a-z_]`
    pub tool: String,
    /// 一定是 JSON 对象
    pub args: Value,
}

/// 客户端名的上限（字符）
const CLIENT_MAX: usize = 40;
/// 工具名的上限（字符）
const TOOL_MAX: usize = 64;

/// 客户端名是对方自报的，只用于显示：控制字符和改变文字方向的字符转义（`ssh_core::untrusted`），
/// 限到 40 个字符（截断时最后一个字符是「…」），空的写成 `unknown`
pub fn clean_client(name: &str) -> String {
    let cleaned = ssh_core::untrusted(name.trim(), CLIENT_MAX);
    // 转义会把一个控制字符变成好几个字符，再按结果截一次
    let cleaned = if cleaned.chars().count() > CLIENT_MAX {
        let mut s: String = cleaned.chars().take(CLIENT_MAX - 1).collect();
        s.push('…');
        s
    } else {
        cleaned
    };
    if cleaned.is_empty() { "unknown".into() } else { cleaned }
}

fn valid_tool(tool: &str) -> bool {
    !tool.is_empty() && tool.len() <= TOOL_MAX && tool.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

/// 检查一行请求。错误是要回给转接程序的文字
pub fn parse_request(line: &[u8]) -> Result<Incoming, String> {
    let Ok(Value::Object(mut obj)) = serde_json::from_slice::<Value>(line) else {
        return Err("请求格式不正确".into());
    };
    if obj.get("v").and_then(Value::as_u64) != Some(WIRE_VERSION) {
        return Err(VERSION_MISMATCH.into());
    }
    let client = clean_client(obj.get("client").and_then(Value::as_str).unwrap_or(""));
    let tool = obj.get("tool").and_then(Value::as_str).unwrap_or("");
    if !valid_tool(tool) {
        return Err("工具名不正确".into());
    }
    let tool = tool.to_string();
    let args = match obj.remove("args") {
        Some(Value::Object(map)) => Value::Object(map),
        _ => Value::Object(Default::default()),
    };
    Ok(Incoming { client, tool, args })
}

/// 一个请求作废时通知前端（参数是编号）
type Abandoned = Arc<dyn Fn(&str) + Send + Sync>;

/// 还在等前端答复的请求：编号 → 交还答复的 oneshot
#[derive(Default)]
pub struct Pending {
    waiting: Mutex<HashMap<String, oneshot::Sender<AiReply>>>,
    seq: AtomicU64,
    abandoned: Mutex<Option<Abandoned>>,
}

/// 登记的一项；丢掉（答复到了、超时、连接断了、通道关了）时把登记清掉
pub struct PendingGuard {
    pending: Arc<Pending>,
    id: String,
}

impl PendingGuard {
    pub fn id(&self) -> &str {
        &self.id
    }
}

impl Drop for PendingGuard {
    /// 还没答复就丢掉了（转接程序已断开、超时）：这次调用作废，告诉前端，免得前端照样去执行
    ///（比如首次确认框还开着，所有者之后点了「允许」）。答复到了、关通道时统一回了错误的不通知
    fn drop(&mut self) {
        let unanswered = self.pending.lock().remove(&self.id).is_some();
        if unanswered {
            let notify = self.pending.abandoned.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(notify) = notify {
                notify(&self.id);
            }
        }
    }
}

impl Pending {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<AiReply>>> {
        self.waiting.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 请求没等到答复就作废时调 `f`（参数是编号）
    pub fn on_abandoned(&self, f: impl Fn(&str) + Send + Sync + 'static) {
        *self.abandoned.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(f));
    }

    /// 登记一个新请求，返回编号（在守卫里）和收答复的一头
    pub fn register(self: &Arc<Self>) -> (PendingGuard, oneshot::Receiver<AiReply>) {
        let id = format!("ai-{}", self.seq.fetch_add(1, Ordering::Relaxed) + 1);
        let (tx, rx) = oneshot::channel();
        self.lock().insert(id.clone(), tx);
        (PendingGuard { pending: self.clone(), id }, rx)
    }

    /// 前端答复了。编号不认识（已超时、已断开）返回 false
    pub fn resolve(&self, id: &str, reply: AiReply) -> bool {
        match self.lock().remove(id) {
            Some(tx) => tx.send(reply).is_ok(),
            None => false,
        }
    }

    /// 所有还在等的都回同一句（关掉通道时）
    pub fn fail_all(&self, error: &str) {
        for (_, tx) in self.lock().drain() {
            let _ = tx.send(AiReply::err(error));
        }
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(unix)]
pub use unix::*;

#[cfg(unix)]
mod unix {
    use std::ffi::OsString;
    use std::future::Future;
    use std::io;
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::pin::Pin;
    use std::sync::Arc;
    use std::time::Duration;

    use std::sync::atomic::{AtomicU64, Ordering};

    use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::sync::watch;
    use tokio::task::{JoinHandle, JoinSet};

    use super::*;
    use crate::transfer::{CancelToken, CancelWriter};

    /// 同时处理的连接数上限
    pub const MAX_CONNECTIONS: usize = 16;
    /// 等前端答复的上限：前端自己的命令时限最长 10 分钟，多留 1 分钟
    pub const REPLY_TIMEOUT: Duration = Duration::from_secs(11 * 60);
    /// 连上以后多久没把请求发完就断开，免得空连接占着名额
    const READ_TIMEOUT: Duration = Duration::from_secs(10);
    /// 写答复的上限（对方不读时）
    const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
    /// 关通道时给各连接多久回完「AI 接入已关闭」，过了就直接断开
    const CLOSE_GRACE: Duration = Duration::from_secs(2);

    /// 系统对套接字路径（`sun_path`）的长度上限，含结尾的 0
    #[cfg(target_os = "linux")]
    const SUN_PATH_MAX: usize = 108;
    #[cfg(not(target_os = "linux"))]
    const SUN_PATH_MAX: usize = 104;

    /// 套接字放在哪
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SocketPath {
        pub path: PathBuf,
        /// 所在目录是 EverShell 自己的（应用数据目录下的 `ai/`、临时目录下的 `evershell-<uid>/`）：
        /// 建成 `0700`，已存在也改成 `0700`。用环境变量指定的路径不动它所在目录的权限，只在目录不存在时建成 `0700`
        pub private_dir: bool,
    }

    /// 算套接字路径要用的环境，单独拿出来方便测试
    #[derive(Debug, Default, Clone)]
    pub struct PathEnv {
        pub socket_override: Option<OsString>,
        pub home: Option<PathBuf>,
        pub xdg_data_home: Option<PathBuf>,
        pub tmpdir: Option<PathBuf>,
        /// 当前用户的编号，只有退到临时目录时用得到
        pub uid: Option<u32>,
    }

    impl PathEnv {
        pub fn current() -> Self {
            let non_empty = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty());
            let home = non_empty("HOME").map(PathBuf::from);
            // 不为一个 getuid 加依赖：用 $HOME 的所有者
            let uid = home.as_deref().and_then(|h| std::fs::metadata(h).ok()).map(|m| m.uid());
            Self {
                socket_override: non_empty(SOCKET_ENV),
                home,
                xdg_data_home: non_empty("XDG_DATA_HOME").map(PathBuf::from),
                tmpdir: non_empty("TMPDIR").map(PathBuf::from),
                uid,
            }
        }
    }

    /// 应用数据目录，和 Tauri 的 `app_data_dir()` 算法一样（启动时调试版会核对）：
    /// macOS `$HOME/Library/Application Support/<标识>`，其他 `${XDG_DATA_HOME:-$HOME/.local/share}/<标识>`
    pub fn app_data_dir_in(env: &PathEnv) -> Option<PathBuf> {
        let base = if cfg!(target_os = "macos") {
            env.home.as_ref()?.join("Library/Application Support")
        } else {
            match &env.xdg_data_home {
                Some(x) if x.is_absolute() => x.clone(),
                _ => env.home.as_ref()?.join(".local/share"),
            }
        };
        Some(base.join(APP_IDENTIFIER))
    }

    pub fn app_data_dir() -> Option<PathBuf> {
        app_data_dir_in(&PathEnv::current())
    }

    fn fits(path: &Path) -> bool {
        path.as_os_str().len() < SUN_PATH_MAX
    }

    /// 套接字路径：环境变量优先；否则 `<应用数据目录>/ai/ai.sock`；太长时退到 `${TMPDIR:-/tmp}/evershell-<uid>/ai.sock`
    pub fn socket_path_in(env: &PathEnv) -> Result<SocketPath, String> {
        if let Some(p) = &env.socket_override {
            return Ok(SocketPath { path: PathBuf::from(p), private_dir: false });
        }
        let missing = || "无法确定 AI 接入的套接字位置：未设置 HOME".to_string();
        let path = app_data_dir_in(env).ok_or_else(missing)?.join("ai").join("ai.sock");
        if fits(&path) {
            return Ok(SocketPath { path, private_dir: true });
        }
        let uid = env.uid.ok_or_else(missing)?;
        let tmp = env.tmpdir.clone().unwrap_or_else(|| PathBuf::from("/tmp"));
        let path = tmp.join(format!("evershell-{uid}")).join("ai.sock");
        if fits(&path) {
            Ok(SocketPath { path, private_dir: true })
        } else {
            Err("无法开启 AI 接入：套接字路径过长".into())
        }
    }

    pub fn socket_path() -> Result<SocketPath, String> {
        socket_path_in(&PathEnv::current())
    }

    fn io_error(what: &str, e: &io::Error) -> String {
        format!("{what}：{}", ssh_core::describe_local_io(e))
    }

    /// 建好套接字所在的目录。EverShell 自己的目录一律 `0700`；它必须是真目录（不是符号链接），
    /// 而且改得了权限（说明是自己的，别人在临时目录里抢先建的改不了）
    fn prepare_dir(dir: &Path, private: bool) -> Result<(), String> {
        let fail = |e: &io::Error| io_error("无法开启 AI 接入", e);
        if std::fs::symlink_metadata(dir).is_err() {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| fail(&e))?;
        }
        if !private {
            return Ok(());
        }
        let meta = std::fs::symlink_metadata(dir).map_err(|e| fail(&e))?;
        if !meta.is_dir() {
            return Err("无法开启 AI 接入：套接字所在位置不是文件夹".into());
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| fail(&e))
    }

    /// 处理一次请求：返回答复。丢掉这个 future 就是不再等了（连接断了、超时、通道关了）
    pub type Dispatch = Arc<dyn Fn(Incoming) -> Pin<Box<dyn Future<Output = AiReply> + Send>> + Send + Sync>;

    /// 按会话编号（前端 grant 里的）找那条会话的连接；找不到返回 None
    pub type Sessions = Arc<dyn Fn(&str) -> Option<Arc<ssh_core::Connection>> + Send + Sync>;

    /// 正在监听
    pub struct Listening {
        path: PathBuf,
        shutdown: watch::Sender<bool>,
        task: JoinHandle<()>,
    }

    impl Listening {
        pub fn path(&self) -> &Path {
            &self.path
        }

        /// 停止监听：不再接新连接，正在等答复的回「AI 接入已关闭」，回不完的直接断开，删掉套接字文件
        pub async fn close(mut self) {
            let _ = self.shutdown.send(true);
            if tokio::time::timeout(CLOSE_GRACE + Duration::from_secs(1), &mut self.task).await.is_err() {
                self.task.abort();
            }
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// 同 [`listen_with`]，没有会话可用（文件工具过了闸门也只会回「AI 标签页已关闭」）
    pub async fn listen(sock: &SocketPath, dispatch: Dispatch) -> Result<Listening, String> {
        listen_with(sock, dispatch, Arc::new(|_: &str| None)).await
    }

    /// 在给定路径上监听，每个请求交给 `dispatch`；文件工具过了闸门后用 `sessions` 找连接。
    /// 路径上已有套接字时：连得上说明另一个 EverShell 在听，报错；连不上是上次没删掉的，删掉重建。必须在 tokio 运行时里调
    pub async fn listen_with(sock: &SocketPath, dispatch: Dispatch, sessions: Sessions) -> Result<Listening, String> {
        let path = sock.path.clone();
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            prepare_dir(dir, sock.private_dir)?;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_socket() => {
                if UnixStream::connect(&path).await.is_ok() {
                    return Err(ANOTHER_INSTANCE.into());
                }
                std::fs::remove_file(&path).map_err(|e| io_error("无法开启 AI 接入", &e))?;
            }
            Ok(_) => return Err("无法开启 AI 接入：套接字路径已被其他文件占用".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error("无法开启 AI 接入", &e)),
        }
        let listener = UnixListener::bind(&path).map_err(|e| io_error("无法开启 AI 接入", &e))?;
        if let Err(e) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)) {
            drop(listener);
            let _ = std::fs::remove_file(&path);
            return Err(io_error("无法开启 AI 接入", &e));
        }
        let (shutdown, rx) = watch::channel(false);
        let task = tokio::spawn(accept_loop(listener, dispatch, sessions, rx));
        Ok(Listening { path, shutdown, task })
    }

    async fn accept_loop(listener: UnixListener, dispatch: Dispatch, sessions: Sessions, mut shutdown: watch::Receiver<bool>) {
        // 丢掉 JoinSet 会中止里面所有的连接
        let mut conns = JoinSet::new();
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                Some(_) = conns.join_next(), if !conns.is_empty() => {}
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => {
                        if conns.len() >= MAX_CONNECTIONS {
                            // 新连接的发送缓冲是空的，一行短文字不会写不进去
                            let _ = stream.try_write(&AiReply::err(TOO_MANY).to_line());
                            log::warn!("AI 接入：同时连接过多，拒绝一个新连接");
                            continue;
                        }
                        conns.spawn(handle_conn(stream, dispatch.clone(), sessions.clone(), shutdown.clone()));
                    }
                    Err(e) => {
                        // 比如打开的文件太多：歇一下，别空转
                        log::warn!("AI 接入：接受连接失败：{e}");
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                },
            }
        }
        drop(listener);
        let _ = tokio::time::timeout(CLOSE_GRACE, async { while conns.join_next().await.is_some() {} }).await;
    }

    type Reader = BufReader<OwnedReadHalf>;

    async fn handle_conn(stream: UnixStream, dispatch: Dispatch, sessions: Sessions, mut shutdown: watch::Receiver<bool>) {
        let (rd, mut wr) = stream.into_split();
        let mut rd = BufReader::new(rd);
        let reply = match tokio::time::timeout(READ_TIMEOUT, read_request(&mut rd)).await {
            Err(_) => AiReply::err("读取请求超时"),
            Ok(Err(msg)) => {
                log::info!("AI 接入：拒绝一个请求：{msg}");
                AiReply::err(msg)
            }
            Ok(Ok(incoming)) => match serve(incoming, &dispatch, &sessions, &mut rd, &mut wr, &mut shutdown).await {
                Some(reply) => reply,
                // 转接程序走了，或下载中途出错：直接断开，不写答复
                None => return,
            },
        };
        let _ = tokio::time::timeout(WRITE_TIMEOUT, async {
            wr.write_all(&reply.to_line()).await?;
            wr.shutdown().await
        })
        .await;
    }

    /// 处理一个检查过的请求，返回要写的最后一行；None 表示直接断开
    async fn serve(
        incoming: Incoming,
        dispatch: &Dispatch,
        sessions: &Sessions,
        rd: &mut Reader,
        wr: &mut OwnedWriteHalf,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Option<AiReply> {
        use crate::ai_files::FileRequest;
        let tool = incoming.tool.clone();
        // 文件工具先在这头查参数，不对的不去打扰前端（免得为一个坏请求弹确认框）
        let file = match FileRequest::parse(&tool, &incoming.args) {
            None => None,
            Some(Ok(req)) => Some(req),
            Some(Err(msg)) => {
                log::info!("AI 请求 {tool}：参数不正确");
                return Some(AiReply::err(msg));
            }
        };
        let upload = matches!(file, Some(FileRequest::Upload(_)));
        let mut reply = tokio::select! {
            r = tokio::time::timeout(REPLY_TIMEOUT, dispatch(incoming)) => {
                r.unwrap_or_else(|_| AiReply::err(REPLY_TIMEOUT_MSG))
            }
            gone = watch_peer(rd, !upload) => match gone {
                Peer::Gone => {
                    log::info!("AI 请求 {tool}：转接程序已断开");
                    return None;
                }
                // 上传的数据要等 go 才能发
                Peer::EarlyData => AiReply::err("请求格式不正确：未收到确认就发送了数据"),
            },
            _ = shutdown.changed() => AiReply::err(CLOSED),
        };
        let grant = reply.grant.take();
        let reply = match (file, grant) {
            (None, None) => reply,
            (None, Some(_)) => AiReply::err(BAD_REPLY),
            (Some(_), None) if reply.ok => AiReply::err(BAD_REPLY),
            (Some(_), None) => reply,
            (Some(req), Some(grant)) => run_file(req, &grant.session, sessions, rd, wr, shutdown).await?,
        };
        log::info!("AI 请求 {tool}：{}", if reply.ok { "成功" } else { "失败" });
        Some(reply)
    }

    /// 前端放行以后，用那条会话的连接做文件操作。None：下载中途出错，直接断开
    async fn run_file(
        req: crate::ai_files::FileRequest,
        session: &str,
        sessions: &Sessions,
        rd: &mut Reader,
        wr: &mut OwnedWriteHalf,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Option<AiReply> {
        use crate::ai_files::{self as files, Ended, FileRequest};
        let tool = req.tool();
        let Some(conn) = sessions(session) else {
            return Some(AiReply::err(TAB_CLOSED));
        };
        let sftp = match conn.sftp().await {
            Ok(s) => s,
            Err(e) => return Some(AiReply::err(files::failure(tool, &e.to_string()))),
        };
        let into_reply = |r: Result<String, String>| match r {
            Ok(text) => AiReply::ok(text),
            Err(e) => AiReply::err(e),
        };
        let stalled = || files::failure(tool, &format!("超过 {} 秒没有进展，已中断", files::TRANSFER_IDLE.as_secs()));
        match req {
            FileRequest::Read(a) => Some(tokio::select! {
                r = files::read_file(&sftp, &a) => into_reply(r),
                _ = shutdown.changed() => AiReply::err(CLOSED),
            }),
            // 不在中途丢掉：内核的上传被丢掉时来不及清理服务器上的临时文件
            FileRequest::Write(a) => Some(into_reply(files::write_file(&sftp, &a).await)),
            FileRequest::Upload(a) => {
                let target = match files::upload_target(&sftp, &a).await {
                    Ok(t) => t,
                    Err(e) => return Some(AiReply::err(e)),
                };
                write_line(wr, &serde_json::json!({ "ok": true, "go": true })).await.ok()?;
                let token = CancelToken::default();
                let activity = AtomicU64::new(0);
                let reader = files::ExactReader::new(&mut *rd, a.size, token.clone());
                let work = files::upload(&sftp, &target, &a.name, a.size, reader, |_| {
                    activity.fetch_add(1, Ordering::Relaxed);
                });
                let reply = match files::supervise(work, &activity, &token, files::TRANSFER_IDLE, shutdown.changed()).await {
                    Ended::Done(r) => into_reply(r),
                    Ended::Stalled => AiReply::err(stalled()),
                    Ended::Stopped => AiReply::err(CLOSED),
                };
                if reply.ok {
                    log::info!("AI 请求 {tool}：已传 {}", files::format_size(a.size));
                }
                Some(reply)
            }
            FileRequest::Download(a) => {
                let plan = match files::download_plan(&sftp, &a).await {
                    Ok(p) => p,
                    Err(e) => return Some(AiReply::err(e)),
                };
                let go = serde_json::json!({ "ok": true, "go": true, "size": plan.size, "name": plan.name });
                write_line(wr, &go).await.ok()?;
                let token = CancelToken::default();
                let activity = AtomicU64::new(0);
                let writer = CancelWriter::new(&mut *wr, token.clone());
                let work = files::download(&sftp, &plan, writer, |_| {
                    activity.fetch_add(1, Ordering::Relaxed);
                });
                match files::supervise(work, &activity, &token, files::TRANSFER_IDLE, shutdown.changed()).await {
                    Ended::Done(Ok(())) => {
                        log::info!("AI 请求 {tool}：已传 {}", files::format_size(plan.size));
                        // 最后一行：转接程序收满字节后看到它才算完整
                        Some(AiReply { ok: true, text: None, error: None, grant: None })
                    }
                    _ => {
                        log::info!("AI 请求 {tool}：传输中途失败");
                        None
                    }
                }
            }
        }
    }

    async fn write_line(wr: &mut OwnedWriteHalf, v: &Value) -> io::Result<()> {
        let mut line = v.to_string().into_bytes();
        line.push(b'\n');
        tokio::time::timeout(WRITE_TIMEOUT, wr.write_all(&line))
            .await
            .unwrap_or_else(|_| Err(io::Error::from(io::ErrorKind::TimedOut)))
    }

    /// 读一行请求（上限 [`MAX_REQUEST`] 字节，不含换行）
    async fn read_request<R: AsyncBufRead + Unpin>(rd: &mut R) -> Result<Incoming, String> {
        let mut buf = Vec::new();
        (&mut *rd)
            .take(MAX_REQUEST as u64 + 1)
            .read_until(b'\n', &mut buf)
            .await
            .map_err(|e| io_error("读取请求失败", &e))?;
        if buf.last() == Some(&b'\n') {
            buf.pop();
        } else if buf.len() > MAX_REQUEST {
            return Err("请求过大".into());
        }
        if buf.is_empty() {
            return Err("请求为空".into());
        }
        parse_request(&buf)
    }

    enum Peer {
        /// 对方关掉了连接（读到结尾或出错）
        Gone,
        /// 对方在不该发数据的时候发了（只在 `discard` 为 false 时）
        EarlyData,
    }

    /// 等前端答复期间盯着转接程序，读到结尾就是它走了（AI 客户端取消了调用）。
    /// `discard` 为 true 时请求之后多发的字节丢掉；为 false 时（上传：数据要等 go 才能发）不读走，报 [`Peer::EarlyData`]
    async fn watch_peer<R: AsyncBufRead + Unpin>(rd: &mut R, discard: bool) -> Peer {
        loop {
            let n = match rd.fill_buf().await {
                Ok([]) | Err(_) => return Peer::Gone,
                Ok(buf) => buf.len(),
            };
            if !discard {
                return Peer::EarlyData;
            }
            rd.consume(n);
        }
    }
}

/// 托管在 Tauri 里的状态
#[derive(Default)]
pub struct AiChannel {
    pending: Arc<Pending>,
    #[cfg(unix)]
    running: tokio::sync::Mutex<Option<Listening>>,
    /// 正在监听的套接字文件，退出时同步删掉（拿不了上面的异步锁）
    active_path: Mutex<Option<std::path::PathBuf>>,
}

impl AiChannel {
    /// 应用退出时调：尽力删掉套接字文件
    pub fn cleanup(&self) {
        if let Some(path) = self.active_path.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 把请求发给主窗口，等 `ai_reply`
#[cfg(unix)]
fn tauri_dispatch(app: AppHandle, pending: Arc<Pending>) -> Dispatch {
    use tauri::{Emitter, Manager};
    Arc::new(move |req: Incoming| {
        let app = app.clone();
        let pending = pending.clone();
        Box::pin(async move {
            if app.get_webview_window(crate::windows::MAIN).is_none() {
                return AiReply::err(NO_MAIN_WINDOW);
            }
            // 守卫一直活到答复到达；这个 future 被丢掉时（超时、断开、关闭）登记跟着清掉
            let (guard, rx) = pending.register();
            let payload = serde_json::json!({ "id": guard.id(), "client": req.client, "tool": req.tool, "args": req.args });
            if app.emit_to(crate::windows::MAIN, REQUEST_EVENT, payload).is_err() {
                return AiReply::err(NO_MAIN_WINDOW);
            }
            let reply = rx.await.unwrap_or_else(|_| AiReply::err(CLOSED));
            drop(guard);
            reply
        })
    })
}

/// 文件工具过了闸门以后，按前端给的会话编号找连接（和界面的终端、文件面板是同一条连接）
#[cfg(unix)]
fn tauri_sessions(app: AppHandle) -> Sessions {
    use tauri::Manager;
    Arc::new(move |id: &str| app.state::<crate::session::SessionManager>().connection(id).ok())
}

/// 只认主窗口：AI 的控制器、确认框的答复都在主窗口（会话小窗里的确认经主窗口转回来，docs/specs/tab-windows.md），
/// 别的窗口（会话小窗、编辑器、连接管理器、AI 接入窗口）调这些命令一律拒绝。应用自己的命令不受 capabilities 的限制，只能在这里查
fn from_main(window: &tauri::WebviewWindow) -> bool {
    window.label() == crate::windows::MAIN
}

/// 开或关本机监听。重复开、重复关都算成功
#[tauri::command]
pub async fn ai_channel_set_enabled(window: tauri::WebviewWindow, app: AppHandle, state: State<'_, AiChannel>, enabled: bool) -> Result<(), String> {
    if !from_main(&window) {
        return Err("无法更改 AI 接入设置：只能在主窗口中操作".into());
    }
    #[cfg(not(unix))]
    {
        let _ = (app, state);
        return if enabled { Err(UNSUPPORTED.into()) } else { Ok(()) };
    }
    #[cfg(unix)]
    {
        let mut running = state.running.lock().await;
        if enabled {
            if running.is_some() {
                return Ok(());
            }
            // 调试版和正式版共用数据目录，不能抢正式版的套接字（CLAUDE.md「调试版只看不动」）
            if cfg!(debug_assertions) && std::env::var_os(SOCKET_ENV).is_none_or(|v| v.is_empty()) {
                log::info!("调试版不开启 AI 接入监听；要测试请设置 {SOCKET_ENV} 指到别的路径");
                return Ok(());
            }
            let sock = socket_path()?;
            let notify = app.clone();
            state.pending.on_abandoned(move |id| {
                use tauri::Emitter;
                let _ = notify.emit_to(crate::windows::MAIN, CANCEL_EVENT, serde_json::json!({ "id": id }));
            });
            let listening = listen_with(&sock, tauri_dispatch(app.clone(), state.pending.clone()), tauri_sessions(app)).await?;
            *state.active_path.lock().unwrap_or_else(|e| e.into_inner()) = Some(listening.path().to_path_buf());
            *running = Some(listening);
            log::info!("AI 接入已开启");
        } else if let Some(listening) = running.take() {
            state.pending.fail_all(CLOSED);
            listening.close().await;
            state.active_path.lock().unwrap_or_else(|e| e.into_inner()).take();
            log::info!("AI 接入已关闭");
        }
        Ok(())
    }
}

/// 前端的答复。编号不认识（已超时、连接已断）就忽略；不是主窗口发来的也忽略
#[tauri::command]
pub fn ai_reply(window: tauri::WebviewWindow, state: State<'_, AiChannel>, id: String, reply: AiReply) {
    if !from_main(&window) {
        log::warn!("忽略了非主窗口发来的 AI 答复");
        return;
    }
    state.pending.resolve(&id, reply);
}

/// 「接入方法」里显示的可执行文件完整路径（转接模式用的是同一个文件）
#[tauri::command]
pub fn ai_helper_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径：{e}"))?;
    exe.into_os_string().into_string().map_err(|_| "无法获取程序路径：路径含无法识别的字符".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_matches_tauri_conf() {
        let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"].as_str(), Some(APP_IDENTIFIER));
    }

    #[test]
    fn parses_requests() {
        let r = parse_request(br#"{"v":1,"client":"Claude Code","tool":"run_command","args":{"server":"a"}}"#).unwrap();
        assert_eq!(r.client, "Claude Code");
        assert_eq!(r.tool, "run_command");
        assert_eq!(r.args, serde_json::json!({ "server": "a" }));

        // 参数不是对象就当空对象；没给客户端名写成 unknown
        let r = parse_request(br#"{"v":1,"tool":"list_servers","args":[1]}"#).unwrap();
        assert_eq!(r.client, "unknown");
        assert_eq!(r.args, serde_json::json!({}));

        assert_eq!(parse_request(br#"{"v":2,"tool":"list_servers"}"#).err().as_deref(), Some(VERSION_MISMATCH));
        assert_eq!(parse_request(br#"{"tool":"list_servers"}"#).err().as_deref(), Some(VERSION_MISMATCH));
        assert!(parse_request(br#"{"v":1,"tool":"Run"}"#).is_err());
        assert!(parse_request(br#"{"v":1,"tool":"run-command"}"#).is_err());
        assert!(parse_request(br#"{"v":1,"tool":""}"#).is_err());
        assert!(parse_request(format!(r#"{{"v":1,"tool":"{}"}}"#, "a".repeat(65)).as_bytes()).is_err());
        assert!(parse_request(format!(r#"{{"v":1,"tool":"{}"}}"#, "a".repeat(64)).as_bytes()).is_ok());
        assert!(parse_request(b"not json").is_err());
        assert!(parse_request(b"[1]").is_err());
    }

    #[test]
    fn cleans_client_names() {
        assert_eq!(clean_client("  "), "unknown");
        assert_eq!(clean_client("evil\nname\u{1b}[31m"), "evil\\nname\\u{1b}[31m");
        assert_eq!(clean_client("a\u{202E}b"), "a\\u{202e}b");
        let long = clean_client(&"x".repeat(100));
        assert_eq!(long.chars().count(), 40);
        assert!(long.ends_with('…'));
        // 转义变长以后也不超过 40 个字符
        assert!(clean_client(&"\u{7}".repeat(30)).chars().count() <= 40);
        assert!(!clean_client("\u{0}\u{7}x").chars().any(char::is_control));
    }

    #[test]
    fn pending_registry() {
        let pending = Arc::new(Pending::default());
        let (g1, rx1) = pending.register();
        let (g2, mut rx2) = pending.register();
        assert_ne!(g1.id(), g2.id());
        assert!(pending.resolve(g1.id(), AiReply::ok("hi")));
        assert!(rx1.blocking_recv().unwrap() == AiReply::ok("hi"));
        assert!(!pending.resolve("ai-999", AiReply::ok("x")));
        // 守卫丢掉后登记就没了
        let id2 = g2.id().to_string();
        drop(g2);
        assert!(!pending.resolve(&id2, AiReply::ok("late")));
        assert!(rx2.try_recv().is_err());
        assert!(pending.is_empty());
        drop(g1);

        let (_g3, rx3) = pending.register();
        pending.fail_all(CLOSED);
        assert!(rx3.blocking_recv().unwrap() == AiReply::err(CLOSED));
    }

    /// 没等到答复就丢掉的才通知前端作废；答复到了的、关通道时统一回了错误的不通知
    #[test]
    fn abandoned_requests_are_reported() {
        let pending = Arc::new(Pending::default());
        let gone = Arc::new(Mutex::new(Vec::<String>::new()));
        let g = gone.clone();
        pending.on_abandoned(move |id| g.lock().unwrap().push(id.to_string()));

        let (answered, _rx) = pending.register();
        assert!(pending.resolve(answered.id(), AiReply::ok("x")));
        drop(answered);
        let (closed, _rx) = pending.register();
        pending.fail_all(CLOSED);
        drop(closed);
        assert!(gone.lock().unwrap().is_empty());

        let (dropped, _rx) = pending.register();
        let id = dropped.id().to_string();
        drop(dropped);
        assert_eq!(*gone.lock().unwrap(), vec![id.clone()]);
        // 作废以后前端晚到的答复不认
        assert!(!pending.resolve(&id, AiReply::ok("late")));
    }

    #[test]
    fn reply_json_shape() {
        assert_eq!(String::from_utf8(AiReply::ok("x").to_line()).unwrap(), "{\"ok\":true,\"text\":\"x\"}\n");
        assert_eq!(String::from_utf8(AiReply::err("y").to_line()).unwrap(), "{\"ok\":false,\"error\":\"y\"}\n");
        let r: AiReply = serde_json::from_str(r#"{"ok":false,"error":"z"}"#).unwrap();
        assert!(r == AiReply::err("z"));
        // 前端放行文件工具时的答复（types.ts 的 AiReply 第二种）
        let r: AiReply = serde_json::from_str(r#"{"ok":true,"grant":{"session":"s3"}}"#).unwrap();
        assert!(r == AiReply::grant("s3"));
    }

    #[cfg(unix)]
    mod unix_tests {
        use std::os::unix::fs::PermissionsExt;
        use std::path::{Path, PathBuf};
        use std::time::Duration;

        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixStream;

        use super::super::*;

        /// 测试用的临时目录。路径要短：macOS 的 TMPDIR 很长，套接字路径有长度上限
        struct TempDir(PathBuf);

        impl TempDir {
            fn new(tag: &str) -> Self {
                let p = PathBuf::from(format!("/tmp/es-ai-{}-{tag}", std::process::id()));
                let _ = std::fs::remove_dir_all(&p);
                std::fs::create_dir_all(&p).unwrap();
                Self(p)
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        fn echo() -> Dispatch {
            Arc::new(|req: Incoming| {
                Box::pin(async move { AiReply::ok(format!("{}|{}|{}", req.client, req.tool, req.args)) })
            })
        }

        async fn call(path: &Path, line: &[u8]) -> String {
            let mut s = UnixStream::connect(path).await.unwrap();
            s.write_all(line).await.unwrap();
            let mut out = String::new();
            BufReader::new(s).read_line(&mut out).await.unwrap();
            out
        }

        fn private(path: PathBuf) -> SocketPath {
            SocketPath { path, private_dir: true }
        }

        #[tokio::test]
        async fn round_trip_and_permissions() {
            let tmp = TempDir::new("rt");
            let dir = tmp.0.join("ai");
            std::fs::create_dir(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            let sock = private(dir.join("ai.sock"));
            let l = listen(&sock, echo()).await.unwrap();

            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir), 0o700, "已存在的目录也改成 0700");
            assert_eq!(mode(&sock.path), 0o600);

            let out = call(&sock.path, b"{\"v\":1,\"client\":\"cc\\u0007\",\"tool\":\"list_servers\",\"args\":{}}\n").await;
            let reply: AiReply = serde_json::from_str(&out).unwrap();
            assert!(reply.ok);
            assert_eq!(reply.text.as_deref(), Some("cc\\u{7}|list_servers|{}"));

            let out = call(&sock.path, b"{\"v\":9,\"tool\":\"list_servers\"}\n").await;
            assert_eq!(serde_json::from_str::<AiReply>(&out).unwrap().error.as_deref(), Some(VERSION_MISMATCH));

            // 第二个监听占不了同一个路径
            assert_eq!(listen(&sock, echo()).await.err().as_deref(), Some(ANOTHER_INSTANCE));

            l.close().await;
            assert!(!sock.path.exists(), "关掉以后套接字文件要删掉");
            assert!(UnixStream::connect(&sock.path).await.is_err());
        }

        #[tokio::test]
        async fn creates_private_dir() {
            let tmp = TempDir::new("mk");
            let sock = private(tmp.0.join("a/b/ai.sock"));
            let l = listen(&sock, echo()).await.unwrap();
            let mode = std::fs::metadata(tmp.0.join("a/b")).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
            l.close().await;
        }

        #[tokio::test]
        async fn removes_stale_socket() {
            let tmp = TempDir::new("stale");
            let path = tmp.0.join("ai.sock");
            // 上次没删掉的：文件在，没人听
            drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
            assert!(path.exists());
            let l = listen(&private(path.clone()), echo()).await.unwrap();
            assert!(call(&path, b"{\"v\":1,\"tool\":\"ping\"}\n").await.contains("\"ok\":true"));
            l.close().await;

            // 不是套接字的文件不删
            std::fs::write(&path, b"x").unwrap();
            assert!(listen(&private(path.clone()), echo()).await.is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"x");
        }

        #[tokio::test]
        async fn rejects_oversized_line() {
            let tmp = TempDir::new("big");
            let sock = private(tmp.0.join("ai.sock"));
            let l = listen(&sock, echo()).await.unwrap();
            let mut s = UnixStream::connect(&sock.path).await.unwrap();
            let big = vec![b'a'; MAX_REQUEST + 10];
            // 对方读到上限就回错误、断开，后面的字节可能写不进去
            let _ = s.write_all(&big).await;
            let mut out = String::new();
            BufReader::new(s).read_line(&mut out).await.unwrap();
            assert_eq!(serde_json::from_str::<AiReply>(&out).unwrap().error.as_deref(), Some("请求过大"));
            l.close().await;
        }

        #[tokio::test]
        async fn close_answers_waiting_requests() {
            let tmp = TempDir::new("close");
            let sock = private(tmp.0.join("ai.sock"));
            // 永远不答复
            let never: Dispatch = Arc::new(|_| Box::pin(std::future::pending::<AiReply>()));
            let l = listen(&sock, never).await.unwrap();
            let mut s = UnixStream::connect(&sock.path).await.unwrap();
            s.write_all(b"{\"v\":1,\"tool\":\"run_command\"}\n").await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            l.close().await;
            let mut out = String::new();
            BufReader::new(s).read_line(&mut out).await.unwrap();
            assert_eq!(serde_json::from_str::<AiReply>(&out).unwrap().error.as_deref(), Some(CLOSED));
        }

        #[tokio::test]
        async fn peer_disconnect_drops_registration() {
            let tmp = TempDir::new("gone");
            let sock = private(tmp.0.join("ai.sock"));
            let pending = Arc::new(Pending::default());
            let p = pending.clone();
            let dispatch: Dispatch = Arc::new(move |_| {
                let p = p.clone();
                Box::pin(async move {
                    let (_guard, rx) = p.register();
                    rx.await.unwrap_or_else(|_| AiReply::err(CLOSED))
                })
            });
            let l = listen(&sock, dispatch).await.unwrap();
            let mut s = UnixStream::connect(&sock.path).await.unwrap();
            s.write_all(b"{\"v\":1,\"tool\":\"run_command\"}\n").await.unwrap();
            for _ in 0..50 {
                if pending.len() == 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(pending.len(), 1);
            drop(s);
            for _ in 0..50 {
                if pending.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(pending.is_empty(), "转接程序断开后登记要清掉");
            l.close().await;
        }

        /// 转接程序断开（AI 取消了调用、退出了）：通知前端这次调用作废，编号和发给前端的一致
        #[tokio::test]
        async fn peer_disconnect_notifies_frontend() {
            let tmp = TempDir::new("cancel");
            let sock = private(tmp.0.join("ai.sock"));
            let pending = Arc::new(Pending::default());
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
            pending.on_abandoned(move |id| {
                let _ = tx.send(format!("cancel {id}"));
            });
            let (sent_tx, mut sent_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
            let p = pending.clone();
            let dispatch: Dispatch = Arc::new(move |_| {
                let (p, sent_tx) = (p.clone(), sent_tx.clone());
                Box::pin(async move {
                    let (guard, rx) = p.register();
                    // 相当于发 ai-request 给前端
                    let _ = sent_tx.send(format!("request {}", guard.id()));
                    let reply = rx.await.unwrap_or_else(|_| AiReply::err(CLOSED));
                    drop(guard);
                    reply
                })
            });
            let l = listen(&sock, dispatch).await.unwrap();

            // 答复了的不通知
            let out = {
                let mut s = UnixStream::connect(&sock.path).await.unwrap();
                s.write_all(b"{\"v\":1,\"tool\":\"list_servers\"}\n").await.unwrap();
                let req = tokio::time::timeout(Duration::from_secs(5), sent_rx.recv()).await.unwrap().unwrap();
                assert!(pending.resolve(req.trim_start_matches("request "), AiReply::ok("ok")));
                let mut out = String::new();
                BufReader::new(s).read_line(&mut out).await.unwrap();
                out
            };
            assert!(out.contains("\"ok\":true"));

            // 等答复的时候断开
            let mut s = UnixStream::connect(&sock.path).await.unwrap();
            s.write_all(b"{\"v\":1,\"tool\":\"run_command\"}\n").await.unwrap();
            let req = tokio::time::timeout(Duration::from_secs(5), sent_rx.recv()).await.unwrap().unwrap();
            drop(s);
            let cancel = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
            assert_eq!(cancel.trim_start_matches("cancel "), req.trim_start_matches("request "));
            assert!(rx.try_recv().is_err(), "只通知一次，答复过的那个不通知");
            l.close().await;
        }

        /// 前端固定回 `reply`，并数一数被问了几次
        fn fixed(reply: AiReply, asked: Arc<std::sync::atomic::AtomicUsize>) -> Dispatch {
            Arc::new(move |_| {
                asked.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let reply = reply.clone();
                Box::pin(async move { reply })
            })
        }

        fn error_of(line: &str) -> Option<String> {
            serde_json::from_str::<AiReply>(line).unwrap().error
        }

        /// 文件工具和前端答复的种类对不上；grant 的会话已没了；参数不对的不去问前端
        #[tokio::test]
        async fn grant_must_match_the_tool() {
            let tmp = TempDir::new("grant");
            let sock = private(tmp.0.join("ai.sock"));
            let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));

            // 非文件工具回了 grant
            let l = listen(&sock, fixed(AiReply::grant("s1"), asked.clone())).await.unwrap();
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"run_command\",\"args\":{}}\n").await;
            assert_eq!(error_of(&out).as_deref(), Some(BAD_REPLY));
            // 文件工具拿到 grant，但没有这条会话
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"read_file\",\"args\":{\"server\":\"a\",\"path\":\"/x\"}}\n").await;
            assert_eq!(error_of(&out).as_deref(), Some(TAB_CLOSED));
            l.close().await;

            // 文件工具回了文字
            let l = listen(&sock, fixed(AiReply::ok("hi"), asked.clone())).await.unwrap();
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"read_file\",\"args\":{\"server\":\"a\",\"path\":\"/x\"}}\n").await;
            assert_eq!(error_of(&out).as_deref(), Some(BAD_REPLY));
            l.close().await;

            // 闸门的错误原样回；参数不对的不问前端
            let l = listen(&sock, fixed(AiReply::err("该服务器不允许 AI 使用"), asked.clone())).await.unwrap();
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"write_file\",\"args\":{\"server\":\"a\",\"path\":\"/x\",\"content\":\"\"}}\n").await;
            assert_eq!(error_of(&out).as_deref(), Some("该服务器不允许 AI 使用"));
            let before = asked.load(std::sync::atomic::Ordering::Relaxed);
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"read_file\",\"args\":{\"path\":\"etc/passwd\"}}\n").await;
            assert_eq!(error_of(&out).as_deref(), Some("读取失败：远程路径须为绝对路径，或以 ~/ 开头"));
            let out = call(&sock.path, b"{\"v\":1,\"tool\":\"download_file\",\"args\":{\"remote_path\":\"/x\",\"local_path\":\"/etc/x\"}}\n").await;
            assert!(error_of(&out).unwrap().starts_with("下载失败："), "应用不接受本机路径");
            assert_eq!(asked.load(std::sync::atomic::Ordering::Relaxed), before);
            l.close().await;
        }

        /// 上传：闸门没过直接回错误、不回 go；没等 go 就发数据的按格式错误处理
        #[tokio::test]
        async fn upload_handshake() {
            let tmp = TempDir::new("go");
            let sock = private(tmp.0.join("ai.sock"));
            let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let l = listen(&sock, fixed(AiReply::err("用户拒绝"), asked.clone())).await.unwrap();
            let req = b"{\"v\":1,\"tool\":\"upload_file\",\"args\":{\"server\":\"a\",\"remote_path\":\"/x\",\"size\":3,\"name\":\"a\"}}\n";
            let out = call(&sock.path, req).await;
            assert_eq!(error_of(&out).as_deref(), Some("用户拒绝"));
            l.close().await;

            // 前端一直不答复，转接程序抢先发了数据
            let never: Dispatch = Arc::new(|_| Box::pin(std::future::pending::<AiReply>()));
            let l = listen(&sock, never).await.unwrap();
            let mut s = UnixStream::connect(&sock.path).await.unwrap();
            s.write_all(req).await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            s.write_all(b"abc").await.unwrap();
            let mut out = String::new();
            BufReader::new(s).read_line(&mut out).await.unwrap();
            assert!(error_of(&out).unwrap().contains("未收到确认"), "{out}");
            l.close().await;
        }

        /// 一行请求可以到 2 MiB（write_file 的内容在里面）
        #[tokio::test]
        async fn accepts_lines_up_to_the_limit() {
            let tmp = TempDir::new("2m");
            let sock = private(tmp.0.join("ai.sock"));
            let l = listen(&sock, echo()).await.unwrap();
            let pad = "a".repeat(MAX_REQUEST - 100);
            let line = format!("{{\"v\":1,\"tool\":\"ping\",\"args\":{{\"p\":\"{pad}\"}}}}\n");
            assert!(line.len() > 1 << 20 && line.len() <= MAX_REQUEST + 1);
            let out = call(&sock.path, line.as_bytes()).await;
            assert!(serde_json::from_str::<AiReply>(&out).unwrap().ok);
            l.close().await;
        }

        #[test]
        fn path_rules() {
            let env = PathEnv {
                home: Some("/Users/me".into()),
                uid: Some(501),
                ..Default::default()
            };
            let p = socket_path_in(&env).unwrap();
            assert!(p.private_dir);
            if cfg!(target_os = "macos") {
                assert_eq!(p.path, PathBuf::from("/Users/me/Library/Application Support/dev.evershell.desktop/ai/ai.sock"));
            } else {
                assert_eq!(p.path, PathBuf::from("/Users/me/.local/share/dev.evershell.desktop/ai/ai.sock"));
            }

            // 环境变量优先
            let p = socket_path_in(&PathEnv { socket_override: Some("/x/y.sock".into()), ..env.clone() }).unwrap();
            assert_eq!(p, SocketPath { path: "/x/y.sock".into(), private_dir: false });

            // 太长时退到临时目录
            let long = PathEnv { home: Some(format!("/{}", "h".repeat(120)).into()), ..env.clone() };
            assert_eq!(socket_path_in(&long).unwrap().path, PathBuf::from("/tmp/evershell-501/ai.sock"));
            let long_tmp = PathEnv { tmpdir: Some("/var/t".into()), ..long.clone() };
            assert_eq!(socket_path_in(&long_tmp).unwrap().path, PathBuf::from("/var/t/evershell-501/ai.sock"));
            let too_long = PathEnv { tmpdir: Some(format!("/{}", "t".repeat(120)).into()), ..long };
            assert!(socket_path_in(&too_long).is_err());

            assert!(socket_path_in(&PathEnv::default()).is_err());
        }

        #[cfg(not(target_os = "macos"))]
        #[test]
        fn xdg_data_home() {
            let env = PathEnv { home: Some("/home/me".into()), xdg_data_home: Some("/data".into()), ..Default::default() };
            assert_eq!(app_data_dir_in(&env), Some(PathBuf::from("/data/dev.evershell.desktop")));
        }
    }
}
