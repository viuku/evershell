//! 网页端 SSH：ssh-core 跑在浏览器里，中转服务只负责 WebSocket ↔ TCP 字节转发，
//! 所以密码和私钥不会经过中转。完整备份的加解密（`backupSeal` / `backupOpen`）也在这里导出。
#![cfg(target_arch = "wasm32")]

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::io;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use js_sys::{Function, Uint8Array};
use serde::Serialize;
use ssh_core::{
    Auth, Charset, ConnectConfig, Connection, HostKeyCheck, KbdAnswers, KbdRequest, MonitorDetail, MonitorHandle,
    OutputAck, PermScope, Prompter, Sftp, ShellEvent, TransferProgress,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::sync::{mpsc, oneshot};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::{BinaryType, CloseEvent, MessageEvent, WebSocket};
use zeroize::Zeroizing;

enum Cmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

/// 一条已登录、已打开 shell 的会话；监控和 SFTP 在同一条连接上走各自的 channel。
#[wasm_bindgen]
pub struct WebSession {
    cmds: mpsc::UnboundedSender<Cmd>,
    output: OutputAck,
    conn: Arc<Connection>,
    fingerprint: Option<String>,
    /// 这次连接用到的旧算法（docs/specs/legacy-algorithms.md）
    legacy: Vec<ssh_core::LegacyAlgorithm>,
    monitor: RefCell<Option<MonitorHandle>>,
    /// 采样时顺带多取哪些数据；记在会话上，重新开始采样时带上
    detail: Cell<MonitorDetail>,
}

#[wasm_bindgen]
impl WebSession {
    /// `relay_url` 是完整的中转地址（含目标主机和令牌）。
    /// `private_key` 有值时用私钥认证，否则用 `password`；两个都给时，服务器认可私钥后还要密码（多重认证）就接着用 `password`。
    /// 中转握手限时 [`RELAY_TIMEOUT`]，SSH 握手、认证的时限见 `ssh_core::ConnectConfig`。
    /// `on_data(bytes)` 收到的输出显示完要调 [`WebSession::ack`] 回执；`on_exit(code, reason)` 见 ShellEvent::Exit。
    /// `host`、`port` 是 SSH 服务器（查 known_hosts 用），`known_hosts` 是 OpenSSH 格式的指纹记录。
    /// 指纹没通过时抛出 `{ kind: 'hostKey', problem }`（problem 见 types.ts 的 HostKeyProblem），其它错误抛 Error。
    ///
    /// 后面几个可以不给（docs/specs/advanced-options.md）：`term` 是 TERM（只接受 ssh_core::TERM_TYPES 里的），
    /// `encoding` 是服务器的字符编码（UTF-8、GBK、Big5），`keepalive_secs` 是心跳间隔（0 不发）。
    /// `on_keyboard_interactive(request)` 在键盘交互认证（二次验证）要问用户时调，request 见 types.ts 的
    /// KeyboardInteractiveRequest，返回 Promise：字符串数组是回答，null、别的值或者出错都算取消
    /// （docs/specs/keyboard-interactive.md）。`legacy_algorithms` 是「允许旧加密算法」（docs/specs/legacy-algorithms.md）；
    /// 没允许、服务器又只支持旧算法时抛出 `{ kind: 'legacyAlgorithms', message, algorithmKind, offered }`
    #[allow(clippy::too_many_arguments)]
    pub async fn connect(
        relay_url: String,
        host: String,
        port: u16,
        known_hosts: String,
        user: String,
        password: Option<String>,
        private_key: Option<String>,
        passphrase: Option<String>,
        cols: u32,
        rows: u32,
        on_data: Function,
        on_exit: Function,
        term: Option<String>,
        encoding: Option<String>,
        keepalive_secs: Option<u32>,
        on_keyboard_interactive: Option<Function>,
        legacy_algorithms: Option<bool>,
    ) -> Result<WebSession, JsValue> {
        console_error_panic_hook::set_once();

        let term = ssh_core::term_type(term.as_deref().unwrap_or(ssh_core::TERM_TYPES[0])).map_err(js_err)?;
        let charset = match encoding.as_deref() {
            None => Charset::Utf8,
            Some(label) => Charset::from_label(label)
                .ok_or_else(|| JsError::new(&format!("不支持的字符编码：{}", ssh_core::untrusted(label, 40))))?,
        };
        let stream = open_relay(&relay_url).await?;
        let auth = match private_key {
            Some(pem) => Auth::PrivateKey { pem, passphrase, password },
            None => Auth::Password(password.unwrap_or_default()),
        };
        let mut cfg = ConnectConfig::new(HostKeyCheck::KnownHosts { host, port, known_hosts });
        if let Some(secs) = keepalive_secs {
            cfg.set_keepalive_secs(secs);
        }
        cfg.legacy_algorithms = legacy_algorithms.unwrap_or(false);
        if let Some(ask) = on_keyboard_interactive {
            // JS 函数不能跨线程，放在本地任务里调；连接结束（cfg 丢掉）后通道关闭，任务跟着结束
            let (prompter, mut questions) = Prompter::new();
            cfg.prompter = Some(prompter);
            spawn_local(async move {
                while let Some(q) = questions.recv().await {
                    let answers = ask_js(&ask, &q.request).await;
                    let _ = q.reply.send(answers);
                }
            });
        }
        let conn = match Connection::connect(stream, &user, auth, &cfg).await {
            Ok(c) => Arc::new(c),
            Err(ssh_core::Error::HostKey(problem)) => {
                #[derive(Serialize)]
                struct HostKeyThrow {
                    kind: &'static str,
                    problem: ssh_core::HostKeyProblem,
                }
                return Err(to_js(&HostKeyThrow { kind: "hostKey", problem: *problem })?);
            }
            Err(e @ ssh_core::Error::LegacyAlgorithms { .. }) => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct LegacyThrow {
                    kind: &'static str,
                    message: String,
                    algorithm_kind: ssh_core::LegacyKind,
                    offered: Vec<String>,
                }
                let message = e.to_string();
                let ssh_core::Error::LegacyAlgorithms { kind, offered } = e else { unreachable!() };
                return Err(to_js(&LegacyThrow { kind: "legacyAlgorithms", message, algorithm_kind: kind, offered })?);
            }
            Err(e) => return Err(js_err(e).into()),
        };
        drop(cfg);
        let fingerprint = conn.host_key_fingerprint().map(str::to_owned);
        let legacy = conn.legacy_algorithms();
        let (shell, mut events) = conn
            .open_shell_with(term, charset, cols, rows)
            .await
            .map_err(js_err)?;
        let output = shell.output_ack();

        spawn_local(async move {
            while let Some(event) = events.recv().await {
                match event {
                    ShellEvent::Data(data) => {
                        let _ = on_data.call1(&JsValue::NULL, &Uint8Array::from(&data[..]));
                    }
                    ShellEvent::Exit { code, reason } => {
                        let code = code.map_or(JsValue::NULL, JsValue::from);
                        let reason = reason.map_or(JsValue::NULL, JsValue::from);
                        let _ = on_exit.call2(&JsValue::NULL, &code, &reason);
                    }
                }
            }
        });

        // 所有终端写操作排进同一个队列，保证按键顺序与调用顺序一致
        let (cmds, mut rx) = mpsc::unbounded_channel();
        let queue_conn = conn.clone();
        spawn_local(async move {
            while let Some(cmd) = rx.recv().await {
                let result = match cmd {
                    Cmd::Data(data) => shell.write(&data).await,
                    Cmd::Resize(cols, rows) => shell.resize(cols, rows).await,
                    Cmd::Close => {
                        let _ = queue_conn.disconnect().await;
                        break;
                    }
                };
                if result.is_err() {
                    let _ = queue_conn.disconnect().await;
                    break;
                }
            }
        });

        Ok(WebSession {
            cmds,
            output,
            conn,
            fingerprint,
            legacy,
            monitor: RefCell::new(None),
            detail: Cell::new(MonitorDetail::default()),
        })
    }

    #[wasm_bindgen(getter, js_name = hostKeyFingerprint)]
    pub fn host_key_fingerprint(&self) -> Option<String> {
        self.fingerprint.clone()
    }

    /// 这次连接用到的旧算法：`[{ kind, name }]`，kind 是 kex、hostKey、cipher、mac；没用到是空数组
    #[wasm_bindgen(getter, js_name = legacyAlgorithms)]
    pub fn legacy_algorithms(&self) -> Result<JsValue, JsError> {
        to_js(&self.legacy)
    }

    pub fn write(&self, data: &[u8]) {
        let _ = self.cmds.send(Cmd::Data(data.to_vec()));
    }

    pub fn resize(&self, cols: u32, rows: u32) {
        let _ = self.cmds.send(Cmd::Resize(cols, rows));
    }

    /// 界面显示完了 `bytes` 字节输出（见 ssh_core::OutputAck）
    pub fn ack(&self, bytes: u32) {
        self.output.ack(bytes as usize);
    }

    /// 断开整条连接
    pub fn close(&self) {
        *self.monitor.borrow_mut() = None;
        // 输出暂停着的时候 russh 处理不了断开请求，先放开
        self.output.release();
        let _ = self.cmds.send(Cmd::Close);
    }

    /// 开始监控采样，每份快照（见 types.ts 的 MonitorSnapshot）调一次 `on_snapshot`。
    /// 再次调用会替换掉之前的采样。
    #[wasm_bindgen(js_name = startMonitor)]
    pub fn start_monitor(&self, interval_ms: u32, on_snapshot: Function) {
        let interval = Duration::from_millis(interval_ms.max(500) as u64);
        let (handle, mut rx) = self.conn.watch_monitor(interval, self.detail.get());
        *self.monitor.borrow_mut() = Some(handle);
        spawn_local(async move {
            while let Some(snap) = rx.recv().await {
                if let Ok(v) = to_js(&snap) {
                    let _ = on_snapshot.call1(&JsValue::NULL, &v);
                }
            }
        });
    }

    #[wasm_bindgen(js_name = stopMonitor)]
    pub fn stop_monitor(&self) {
        *self.monitor.borrow_mut() = None;
    }

    /// 采样时顺带多取哪些数据（见 types.ts 的 MonitorDetail），在跑的采样马上按新的采一次；
    /// 没在采样时只记下，下次 startMonitor 时用
    #[wasm_bindgen(js_name = setMonitorDetail)]
    pub fn set_monitor_detail(&self, procs: bool, sockets: bool) {
        let detail = MonitorDetail { procs, sockets };
        self.detail.set(detail);
        if let Some(monitor) = self.monitor.borrow().as_ref() {
            monitor.set_detail(detail);
        }
    }

    /// 取一次系统信息，返回 SystemInfo（见 types.ts）
    #[wasm_bindgen(js_name = systemInfo)]
    pub async fn system_info(&self) -> Result<JsValue, JsError> {
        let info = self.conn.system_info().await.map_err(js_err)?;
        to_js(&info)
    }

    #[wasm_bindgen(js_name = homeDir)]
    pub async fn home_dir(&self) -> Result<String, JsError> {
        self.sftp().await?.home_dir().await.map_err(js_err)
    }

    /// 返回 FileEntry 数组（见 types.ts）
    #[wasm_bindgen(js_name = listDir)]
    pub async fn list_dir(&self, path: String) -> Result<JsValue, JsError> {
        let entries = self.sftp().await?.list_dir(&path).await.map_err(js_err)?;
        to_js(&entries)
    }

    pub async fn mkdir(&self, path: String) -> Result<(), JsError> {
        self.sftp().await?.mkdir(&path).await.map_err(js_err)
    }

    pub async fn remove(&self, path: String, is_dir: bool) -> Result<(), JsError> {
        self.sftp().await?.remove(&path, is_dir).await.map_err(js_err)
    }

    pub async fn rename(&self, from: String, to: String) -> Result<(), JsError> {
        self.sftp().await?.rename(&from, &to).await.map_err(js_err)
    }

    /// 改权限；scope 是 "self" / "all" / "dirs" / "files"（见 types.ts 的 PermScope）
    pub async fn chmod(&self, path: String, mode: u32, scope: String) -> Result<(), JsError> {
        let scope = match scope.as_str() {
            "self" => PermScope::Target,
            "all" => PermScope::All,
            "dirs" => PermScope::Dirs,
            "files" => PermScope::Files,
            _ => return Err(JsError::new("权限的应用范围不正确")),
        };
        self.sftp().await?.chmod(&path, mode, scope).await.map_err(js_err)
    }

    /// 快速删除：服务器上执行一条 rm -rf（命令在内核里拼，路径加引号）
    #[wasm_bindgen(js_name = removeFast)]
    pub async fn remove_fast(&self, paths: Vec<String>) -> Result<(), JsError> {
        self.conn.remove_fast(&paths).await.map_err(js_err)
    }

    /// 复制：服务器上执行 cp -R -P -p，`froms[i]` 复制成 `tos[i]`（两个数组一一对应）。目标已存在时停下报错、不覆盖
    pub async fn copy(&self, froms: Vec<String>, tos: Vec<String>) -> Result<(), JsError> {
        if froms.len() != tos.len() {
            return Err(JsError::new("复制的源和目标数量不一致"));
        }
        let pairs: Vec<(String, String)> = froms.into_iter().zip(tos).collect();
        self.conn.copy(&pairs).await.map_err(js_err)
    }

    /// 返回 FileEntry（见 types.ts），跟着符号链接走
    pub async fn stat(&self, path: String) -> Result<JsValue, JsError> {
        let entry = self.sftp().await?.stat(&path).await.map_err(js_err)?;
        to_js(&entry)
    }

    /// 整个文件读进内存（Uint8Array），超过 `max_bytes` 报错。给编辑器用；`on_progress` 每次收到 `{ done, total }`
    #[wasm_bindgen(js_name = readFile)]
    pub async fn read_file(
        &self,
        path: String,
        max_bytes: u64,
        on_progress: Option<Function>,
    ) -> Result<Vec<u8>, JsError> {
        self.sftp()
            .await?
            .read_file(&path, max_bytes, |p| report(&on_progress, p))
            .await
            .map_err(js_err)
    }

    /// `on_progress` 每次收到 `{ done, total }`。`cancelled()` 返回 true 时停下：
    /// 服务器上写了一半的临时文件删掉，原来的同名文件不动（ssh-core 的 upload）
    pub async fn upload(
        &self,
        path: String,
        data: Vec<u8>,
        on_progress: Option<Function>,
        cancelled: Option<Function>,
    ) -> Result<(), JsError> {
        let sftp = self.sftp().await?;
        let total = data.len() as u64;
        let src = Stoppable { inner: &data[..], cancelled: &cancelled, what: "上传已取消" };
        sftp.upload(&path, src, total, |p| report(&on_progress, p))
            .await
            .map_err(js_err)
    }

    /// 返回文件内容（Uint8Array）。`cancelled()` 返回 true 时停下，服务器上的文件句柄照常关掉
    pub async fn download(
        &self,
        path: String,
        on_progress: Option<Function>,
        cancelled: Option<Function>,
    ) -> Result<Vec<u8>, JsError> {
        let sftp = self.sftp().await?;
        let mut buf = Vec::new();
        let dest = Stoppable { inner: &mut buf, cancelled: &cancelled, what: "下载已取消" };
        sftp.download(&path, dest, |p| report(&on_progress, p))
            .await
            .map_err(js_err)?;
        Ok(buf)
    }
}

/// 每读写一块之前问一下 JS 要不要停（`cancelled()` 返回真值）。停了就报错，ssh-core 随之收尾
struct Stoppable<'a, T> {
    inner: T,
    cancelled: &'a Option<Function>,
    what: &'static str,
}

impl<T> Stoppable<'_, T> {
    fn check(&self) -> io::Result<()> {
        let stop = self
            .cancelled
            .as_ref()
            .and_then(|f| f.call0(&JsValue::NULL).ok())
            .is_some_and(|v| v.is_truthy());
        if stop { Err(io::Error::other(self.what)) } else { Ok(()) }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Stoppable<'_, T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.check()?;
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Stoppable<'_, T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        self.check()?;
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl WebSession {
    async fn sftp(&self) -> Result<Sftp, JsError> {
        self.conn.sftp().await.map_err(js_err)
    }
}

/// 加密完整备份（docs/specs/backup.md），返回文件内容。网页端没有保险箱，备份里不带机密。
/// 口令由前端先做 NFC 规范化；派生要占住主线程 1～3 秒
#[wasm_bindgen(js_name = backupSeal)]
pub fn backup_seal(passphrase: String, created_at: String, app: String, data: String) -> Result<String, JsError> {
    let passphrase = Zeroizing::new(passphrase);
    let contents = vault::backup::Contents {
        app,
        data,
        secrets: BTreeMap::new(),
    };
    vault::backup::seal(&passphrase, &created_at, &contents).map_err(|e| JsError::new(&e.to_string()))
}

/// 解密完整备份，返回 `{ createdAt, app, data, secretIds }`（types.ts 的 BackupOpenResult）。
/// 网页端现在不保存密码和私钥，导回时跳过：用 `open_ids` 只取编号，机密的值不解码、不复制，
/// WASM 内存里除了解密出来、用完清零的那份明文，不留别的副本（见 vault::backup 开头的已知残留）
#[wasm_bindgen(js_name = backupOpen)]
pub fn backup_open(passphrase: String, file: String) -> Result<JsValue, JsError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Opened {
        created_at: String,
        app: String,
        data: String,
        secret_ids: Vec<String>,
    }
    let passphrase = Zeroizing::new(passphrase);
    let opened = vault::backup::open_ids(&passphrase, &file).map_err(|e| JsError::new(&e.to_string()))?;
    to_js(&Opened {
        created_at: opened.created_at,
        app: opened.app,
        data: opened.data,
        secret_ids: opened.secret_ids,
    })
}

/// 调界面给的函数问用户，等它返回的 Promise。不是字符串数组（null、取消）、出错都算取消
async fn ask_js(ask: &Function, request: &KbdRequest) -> Option<KbdAnswers> {
    let request = to_js(request).ok()?;
    let returned = ask.call1(&JsValue::NULL, &request).ok()?;
    let value = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&returned)).await.ok()?;
    let list = value.dyn_into::<js_sys::Array>().ok()?;
    // 先整个包成 KbdAnswers：中途发现不是字符串而放弃时，已经取出来的也会清零
    let answers = KbdAnswers::new(list.iter().map(|v| v.as_string().unwrap_or_default()).collect());
    list.iter().all(|v| v.is_string()).then_some(answers)
}

fn report(on_progress: &Option<Function>, p: TransferProgress) {
    if let (Some(f), Ok(v)) = (on_progress, to_js(&p)) {
        let _ = f.call1(&JsValue::NULL, &v);
    }
}

/// 序列化成普通 JS 对象：None 变 null、u64 变 number，与 types.ts 的声明一致
fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&e.to_string()))
}

fn js_err(e: ssh_core::Error) -> JsError {
    JsError::new(&e.to_string())
}

/// 连中转服务器（WebSocket 握手）最多等多久
const RELAY_TIMEOUT: Duration = Duration::from_secs(15);

/// 打开到中转服务的 WebSocket，并把它桥接成 ssh-core 需要的字节流。
///
/// 浏览器的 WebSocket 不是 `Send`，不能直接交给 russh，
/// 所以中间放一个内存管道（DuplexStream 是 `Send` 的），两头各用一个本地任务搬运数据。
async fn open_relay(url: &str) -> Result<DuplexStream, JsError> {
    let ws = WebSocket::new(url).map_err(|_| JsError::new("中转地址无效"))?;
    ws.set_binary_type(BinaryType::Arraybuffer);

    let (incoming_tx, mut incoming_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let incoming_tx = Rc::new(RefCell::new(Some(incoming_tx)));
    let (opened_tx, opened_rx) = oneshot::channel::<Result<(), String>>();
    let opened_tx = Rc::new(RefCell::new(Some(opened_tx)));

    let on_open = Closure::<dyn FnMut()>::new({
        let opened_tx = opened_tx.clone();
        move || {
            if let Some(tx) = opened_tx.borrow_mut().take() {
                let _ = tx.send(Ok(()));
            }
        }
    });
    let on_message = Closure::<dyn FnMut(MessageEvent)>::new({
        let incoming_tx = incoming_tx.clone();
        move |e: MessageEvent| {
            if let (Ok(buf), Some(tx)) = (
                e.data().dyn_into::<js_sys::ArrayBuffer>(),
                incoming_tx.borrow().as_ref(),
            ) {
                let _ = tx.send(Uint8Array::new(&buf).to_vec());
            }
        }
    });
    let on_close = Closure::<dyn FnMut(CloseEvent)>::new({
        let opened_tx = opened_tx.clone();
        move |e: CloseEvent| {
            // 断开发送端，管道另一头读到 EOF，SSH 会话随之结束
            incoming_tx.borrow_mut().take();
            if let Some(tx) = opened_tx.borrow_mut().take() {
                // 中转拒绝握手（如令牌错误）时浏览器拿不到 HTTP 状态码，只会给 1006
                let reason = match e.reason() {
                    r if !r.is_empty() => format!("中转连接失败：{r}"),
                    _ if e.code() == 1006 => {
                        "无法连接中转服务器：地址有误、中转服务未启动或令牌错误".to_string()
                    }
                    _ => format!("中转连接失败（错误代码 {}）", e.code()),
                };
                let _ = tx.send(Err(reason));
            }
        }
    });
    ws.set_onopen(Some(on_open.as_ref().unchecked_ref()));
    ws.set_onmessage(Some(on_message.as_ref().unchecked_ref()));
    ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));

    // 计时走内核的函数（浏览器的定时器），见 docs/handbook/architecture.md 的运行时约定
    let failed = match ssh_core::timeout(RELAY_TIMEOUT, opened_rx).await {
        Some(Ok(Ok(()))) => None,
        Some(Ok(Err(reason))) => Some(reason),
        Some(Err(_)) => Some("中转连接失败".to_string()),
        None => Some(format!("连接中转服务器超时：{} 秒内未完成握手", RELAY_TIMEOUT.as_secs())),
    };
    if let Some(reason) = failed {
        // 回调闭包随本函数返回释放，先摘掉，免得浏览器之后再调已经释放的闭包
        ws.set_onopen(None);
        ws.set_onmessage(None);
        ws.set_onclose(None);
        let _ = ws.close();
        return Err(JsError::new(&reason));
    }

    let (ssh_side, bridge) = tokio::io::duplex(256 * 1024);
    let (mut bridge_read, mut bridge_write) = tokio::io::split(bridge);

    spawn_local(async move {
        while let Some(chunk) = incoming_rx.recv().await {
            if bridge_write.write_all(&chunk).await.is_err() {
                break;
            }
        }
        let _ = bridge_write.shutdown().await;
    });

    spawn_local(async move {
        // 回调闭包要和连接活得一样久，放进这个任务里持有
        let _callbacks = (on_open, on_message, on_close);
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            match bridge_read.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws.send_with_u8_array(&buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
        // 浏览器会在 close() 之后异步触发 onclose，那时闭包已随本任务释放，先摘掉回调
        ws.set_onopen(None);
        ws.set_onmessage(None);
        ws.set_onclose(None);
        let _ = ws.close();
    });

    Ok(ssh_side)
}
