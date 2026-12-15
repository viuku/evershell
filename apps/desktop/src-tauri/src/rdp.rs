//! 远程桌面（docs/specs/remote-desktop.md）：开 TCP、做 TLS，交给 `rdp-core` 跑协议，再包成 Tauri 命令。
//! 参数、回复、推送的格式和 apps/desktop/src/tauri-backend.ts 的远程桌面部分对应。
//!
//! - TLS 用 rustls（只开 ring），配置来自 `rdp_core::tls::client_config()`：证书链不按证书机构验，
//!   改由 rdp-core 在发出密码之前比对指纹；握手签名照常验，拿着公开证书的冒充者握手就失败。
//!   不用 ironrdp-tls（原因见 docs/handbook/pitfalls.md）。
//! - 每个会话一个任务跑 `rdp_core::run`，界面的指令经无界队列按到达顺序送进去（前端已经把 invoke 串成一条链）；
//!   回执也走这条队列，rdp-core 在等网络时照样收指令，不会互等。
//! - 密码只在连接参数里，进来就包成 `Zeroizing`，不进日志、报错和推送；参数类型不实现 Debug。
//!
//! 会话管理（[`RdpManager`]）不依赖 Tauri 的窗口，可以单独测试（tests/rdp.rs）。

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ironrdp_tokio::{TokioFramed, TokioStream};
use rdp_core::{CertCheck, Command, ConnectError, Event, Exit, ExitKind, InputEvent, Pointer, TlsUpgrade, Upgraded};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{State, WebviewWindow};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls::ProtocolVersion;
use tokio_rustls::rustls::pki_types::ServerName;
use zeroize::Zeroizing;

use crate::outlet::{self, Outlet, Outlets};
use crate::transfer::RecentKeys;

/// 协商、TLS、NLA、能力交换合起来最多等多久（TCP 那一步另有时限，见 ssh_core::connect_tcp）
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 用户关闭后，给会话这么久发断开请求；服务器不收数据时写会卡住，到时直接丢掉连接
const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// 告诉服务器的本机名（Windows 的会话信息里看得到）。不用 Mac 的电脑名，免得把它带到服务器上
const CLIENT_NAME: &str = "EverShell";

/// 推给界面的原始字节，首字节区分种类：画面 `[1][x][y][w][h][RGBA…]`（u16 小端），
/// 声音 `[2][采样率 u32 小端][声道数 u8][PCM i16 小端…]`
const FRAME: u8 = 1;
const AUDIO: u8 = 2;
const FRAME_HEADER: usize = 9;
const AUDIO_HEADER: usize = 6;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("会话不存在或已关闭")]
    NotFound,
}

/// rdp_connect 的参数（camelCase）。域为空时界面传 null；`trust_once` 是界面 `rdpCertLine` 生成的一整行
/// （「仅本次接受」），只在这次连接里当作已记录；`scale` 是屏幕缩放比例（百分比，devicePixelRatio × 100）。
/// 不实现 Debug：里面有密码
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectOpts {
    host: String,
    port: u16,
    user: String,
    password: String,
    domain: Option<String>,
    width: u16,
    height: u16,
    scale: u32,
    clipboard: bool,
    audio: bool,
    known_hosts: String,
    trust_once: Option<String>,
}

/// rdp_connect 的回复（camelCase）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectReply {
    pub id: String,
    /// `SHA256:` 开头
    pub fingerprint: String,
    /// 证书上的名字，已清洗
    pub subject: String,
    /// 证书到期日 `YYYY-MM-DD`
    pub not_after: Option<String>,
    /// 如 `TLS 1.3`
    pub tls_version: String,
    /// 经过了网络级别身份验证（NLA）
    pub nla: bool,
    /// 服务器定下的桌面大小
    pub width: u16,
    pub height: u16,
}

/// rdp_connect 失败。界面按 `kind` 分（tauri-backend.ts 的 rdpConnectError）：
/// `cert` 证书没通过（此时还没发出密码），`auth` 用户名或密码不对，`message` 其他（文字直接给用户看）
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RdpConnectError {
    Cert {
        check: CertProblem,
        fingerprint: String,
        subject: String,
        not_after: Option<String>,
        /// changed 时记录里原证书的到期日
        recorded_not_after: Option<String>,
    },
    Auth,
    Message {
        message: String,
    },
}

/// 证书没通过的两种情况：没记过这台、记过但变了
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CertProblem {
    Unknown,
    Changed,
}

impl RdpConnectError {
    fn message(text: impl Into<String>) -> Self {
        Self::Message { message: text.into() }
    }

    fn cancelled() -> Self {
        Self::message("连接已取消")
    }
}

impl From<ConnectError> for RdpConnectError {
    fn from(e: ConnectError) -> Self {
        match e {
            ConnectError::Cert { check, info } => {
                let (check, recorded_not_after) = match check {
                    CertCheck::Unknown => (CertProblem::Unknown, None),
                    CertCheck::Changed { recorded_not_after } => (CertProblem::Changed, recorded_not_after),
                    // rdp-core 只在没通过时报 Cert，不会走到这里
                    CertCheck::Trusted => return Self::message("连接失败：证书校验状态不正确"),
                };
                Self::Cert {
                    check,
                    fingerprint: info.fingerprint,
                    subject: info.subject,
                    not_after: info.not_after,
                    recorded_not_after,
                }
            }
            ConnectError::Auth => Self::Auth,
            ConnectError::Network(message) | ConnectError::Protocol(message) => Self::Message { message },
        }
    }
}

struct Entry {
    commands: mpsc::UnboundedSender<Command>,
    /// 用户要关闭了：会话任务据此开始计 [`CLOSE_GRACE`]
    closing: Arc<Notify>,
}

/// 远程桌面的会话表和可取消的连接表（照 `session::SessionManager`）
#[derive(Default)]
pub struct RdpManager {
    sessions: Arc<Mutex<HashMap<String, Entry>>>,
    next_id: AtomicU64,
    /// 正在连接、可以取消的（键由前端给）
    pending: Mutex<HashMap<String, oneshot::Sender<()>>>,
    /// 取消比连接请求先到的（两次 invoke 的到达顺序没有保证）
    cancelled_early: RecentKeys,
}

impl RdpManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// 连接：TCP → 协商 → TLS → 比对证书 → NLA → 能力交换，连上后在后台跑会话。画面、指针、剪贴板、声音、
    /// 退出经 `on_event` 推出（格式见 [`encode`]），退出之后不再有推送。`key` 有值时可以用
    /// [`Self::cancel_connect`] 中途取消。内部会 spawn 任务，必须在 tokio 运行时里调用
    pub async fn connect<F>(&self, key: Option<&str>, opts: RdpConnectOpts, on_event: F) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
    {
        let on_event = Arc::new(on_event);
        let on_exit = on_event.clone();
        self.connect_with(key, opts, move |body| on_event(body), move |body| on_exit(body)).await
    }

    /// 同 [`Self::connect`]，推送经出口 `outlet`（会话事件 push、退出 finish），标签换窗口时能换 Channel（outlet.rs）
    pub async fn connect_outlet(
        &self,
        key: Option<&str>,
        opts: RdpConnectOpts,
        outlet: Arc<Outlet<InvokeResponseBody>>,
    ) -> Result<RdpConnectReply, RdpConnectError> {
        let on_exit = outlet.clone();
        self.connect_with(key, opts, move |body| outlet.push(body), move |body| on_exit.finish(body)).await
    }

    /// 会话事件交给 `on_event`，最后的退出交给 `on_exit`
    async fn connect_with<F, G>(
        &self,
        key: Option<&str>,
        opts: RdpConnectOpts,
        on_event: F,
        on_exit: G,
    ) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
        G: FnOnce(InvokeResponseBody) + Send + 'static,
    {
        let Some(key) = key else {
            return self.open(opts, on_event, on_exit).await;
        };
        if self.cancelled_early.take(key) {
            return Err(RdpConnectError::cancelled());
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(key.to_string(), tx);
        let result = tokio::select! {
            // 连接先完成就以它为准：会话已经在跑了，界面拿到后发现取消了会自己关
            biased;
            r = self.open(opts, on_event, on_exit) => r,
            Ok(()) = rx => Err(RdpConnectError::cancelled()),
        };
        self.pending.lock().unwrap().remove(key);
        result
    }

    /// 取消 `key` 那次连接。已经连上的不管（界面拿到会话后自己关）；还没开始的记下，开始时直接取消
    pub fn cancel_connect(&self, key: &str) {
        match self.pending.lock().unwrap().remove(key) {
            Some(tx) => {
                let _ = tx.send(());
            }
            None => self.cancelled_early.push(key),
        }
    }

    async fn open<F, G>(&self, opts: RdpConnectOpts, on_event: F, on_exit: G) -> Result<RdpConnectReply, RdpConnectError>
    where
        F: Fn(InvokeResponseBody) + Send + Sync + 'static,
        G: FnOnce(InvokeResponseBody) + Send + 'static,
    {
        let RdpConnectOpts { host, port, user, password, domain, width, height, scale, clipboard, audio, known_hosts, trust_once } =
            opts;
        let options = rdp_core::Options {
            server_name: host.clone(),
            port,
            user,
            // 从这里起密码只在这一份里，用完清零
            password: Zeroizing::new(password),
            domain: domain.filter(|d| !d.is_empty()),
            width,
            height,
            scale,
            clipboard,
            audio,
            known_hosts: with_trust_once(known_hosts, trust_once.as_deref()),
            trust_once: None,
            client_name: CLIENT_NAME.into(),
        };
        let tcp = ssh_core::connect_tcp(&host, port).await.map_err(|e| RdpConnectError::message(e.to_string()))?;
        let tls = Tls(TlsConnector::from(rdp_core::tls::client_config()));
        let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, rdp_core::connect(TokioFramed::new(tcp), tls, options)).await {
            Ok(result) => result?,
            Err(_) => return Err(RdpConnectError::message("连接失败：服务器在 30 秒内未完成加密协商和身份验证")),
        };

        let id = format!("r{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let reply = RdpConnectReply {
            id: id.clone(),
            fingerprint: conn.cert.fingerprint.clone(),
            subject: conn.cert.subject.clone(),
            not_after: conn.cert.not_after.clone(),
            tls_version: conn.tls_version.clone(),
            nla: conn.nla,
            width: conn.width,
            height: conn.height,
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let closing = Arc::new(Notify::new());
        self.sessions.lock().unwrap().insert(id.clone(), Entry { commands: tx, closing: closing.clone() });

        // 会话结束后从表里移除，再推 exit：界面收到 exit 以后的调用一律报会话不存在
        let sessions = self.sessions.clone();
        let task_id = id.clone();
        tokio::spawn(async move {
            let commands = futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx));
            let exit = {
                let run = rdp_core::run(conn, commands, |event| on_event(encode(event)));
                until_closed(run, &closing, CLOSE_GRACE).await
            };
            sessions.lock().unwrap().remove(&task_id);
            log::info!("[{task_id}] 远程桌面会话结束：{:?} {:?}", exit.kind, exit.message);
            on_exit(exit_body(&exit));
        });

        log::info!("[{id}] 远程桌面已连接 {host:?}:{port}");
        Ok(reply)
    }

    /// 界面的键盘、鼠标事件（JSON 同 rdp-core 的 `InputEvent`）。认不出的单个事件丢掉，不连累同一批的其他事件：
    /// 一批里常有松开按键，整批丢了 Windows 那边会以为键一直按着
    pub fn input(&self, id: &str, events: Vec<serde_json::Value>) -> Result<(), Error> {
        self.send(id, Command::Input(parse_input(events)))
    }

    /// 以键盘方式输入一段文字，超过 1000 个字符或为空时推 `typeTextError`
    pub fn type_text(&self, id: &str, text: String) -> Result<(), Error> {
        self.send(id, Command::TypeText(text))
    }

    /// 改远程分辨率和缩放比例（百分比，同连接参数的 `scale`）
    pub fn resize(&self, id: &str, width: u16, height: u16, scale: u32) -> Result<(), Error> {
        self.send(id, Command::Resize { width, height, scale })
    }

    /// 本机剪贴板的新文字
    pub fn clipboard(&self, id: &str, text: String) -> Result<(), Error> {
        self.send(id, Command::Clipboard(text))
    }

    /// 界面画完了这么多字节的画面
    pub fn ack(&self, id: &str, bytes: usize) -> Result<(), Error> {
        self.send(id, Command::Ack(bytes))
    }

    /// 换了接收画面的窗口（session_attach）：先推当前大小，再推一整幅画面
    pub fn refresh(&self, id: &str) -> Result<(), Error> {
        self.send(id, Command::Refresh)
    }

    /// 断开。之后推一次 `{"exit":{"kind":"closed","message":null}}`
    pub fn close(&self, id: &str) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.commands.send(Command::Close).map_err(|_| Error::NotFound)?;
        entry.closing.notify_one();
        Ok(())
    }

    fn send(&self, id: &str, command: Command) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.commands.send(command).map_err(|_| Error::NotFound)
    }
}

/// 跑到会话结束；用户要求关闭后最多再等 `grace`，到时按关闭处理（丢掉会话，连接随之关掉）
async fn until_closed(run: impl Future<Output = Exit>, closing: &Notify, grace: Duration) -> Exit {
    let mut run = pin!(run);
    tokio::select! {
        biased;
        exit = &mut run => exit,
        () = closing.notified() => tokio::time::timeout(grace, run)
            .await
            .unwrap_or(Exit { kind: ExitKind::Closed, message: None }),
    }
}

/// 「仅本次接受」的那一行接在记录后面交给 rdp-core 比对，不写进保险箱。只认第一行
fn with_trust_once(mut known_hosts: String, trust_once: Option<&str>) -> String {
    let Some(line) = trust_once.and_then(|t| t.lines().next()).map(str::trim).filter(|l| !l.is_empty()) else {
        return known_hosts;
    };
    if !known_hosts.is_empty() && !known_hosts.ends_with('\n') {
        known_hosts.push('\n');
    }
    known_hosts.push_str(line);
    known_hosts.push('\n');
    known_hosts
}

fn parse_input(events: Vec<serde_json::Value>) -> Vec<InputEvent> {
    let total = events.len();
    let parsed: Vec<InputEvent> = events.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
    if parsed.len() < total {
        // 只记个数：按键是用户输入，不进日志
        log::debug!("丢掉 {} 个无法识别的远程桌面输入事件", total - parsed.len());
    }
    parsed
}

/// 会话事件换成推给界面的格式：画面、声音是原始字节（界面拿到 ArrayBuffer），其余是一条 JSON
fn encode(event: Event) -> InvokeResponseBody {
    match event {
        Event::Frame { x, y, w, h, rgba } => {
            let mut out = Vec::with_capacity(FRAME_HEADER + rgba.len());
            out.push(FRAME);
            for v in [x, y, w, h] {
                out.extend_from_slice(&v.to_le_bytes());
            }
            out.extend_from_slice(&rgba);
            InvokeResponseBody::Raw(out)
        }
        Event::Audio { rate, channels, pcm } => {
            let mut out = Vec::with_capacity(AUDIO_HEADER + pcm.len() * 2);
            out.push(AUDIO);
            out.extend_from_slice(&rate.to_le_bytes());
            out.push(channels);
            for sample in pcm {
                out.extend_from_slice(&sample.to_le_bytes());
            }
            InvokeResponseBody::Raw(out)
        }
        Event::Resized { width, height } => json_body(json!({ "resized": { "width": width, "height": height } })),
        Event::Pointer(Pointer::Default) => json_body(json!({ "pointer": { "kind": "default" } })),
        Event::Pointer(Pointer::Hidden) => json_body(json!({ "pointer": { "kind": "hidden" } })),
        Event::Pointer(Pointer::Bitmap { w, h, hot_x, hot_y, rgba }) => json_body(json!({
            "pointer": { "kind": "bitmap", "w": w, "h": h, "hotX": hot_x, "hotY": hot_y, "rgba": STANDARD.encode(rgba) }
        })),
        // 远程的文字 rdp-core 已去掉控制字符、限长；界面只当纯文本写进剪贴板
        Event::Clipboard(text) => json_body(json!({ "clipboard": text })),
        Event::TypeTextError(e) => json_body(json!({ "typeTextError": e })),
    }
}

fn exit_body(exit: &Exit) -> InvokeResponseBody {
    json_body(json!({ "exit": exit }))
}

fn json_body(value: serde_json::Value) -> InvokeResponseBody {
    InvokeResponseBody::Json(value.to_string())
}

/// 在 TCP 上做 TLS（rustls + ring），握手后取服务器证书交给 rdp-core 比对
struct Tls(TlsConnector);

impl TlsUpgrade<TcpStream> for Tls {
    type Output = TokioStream<TlsStream<TcpStream>>;

    async fn upgrade(self, stream: TcpStream, server_name: &str) -> io::Result<Upgraded<TlsStream<TcpStream>>> {
        // IP 地址不发 SNI；主机名不合 DNS 写法（比如带下划线的计算机名）时也按 IP 处理。
        // 证书只认指纹，名字是什么不影响校验
        let name = match ServerName::try_from(server_name) {
            Ok(name) => name.to_owned(),
            Err(_) => ServerName::IpAddress(stream.peer_addr()?.ip().into()),
        };
        let stream = self.0.connect(name, stream).await?;
        let (_, session) = stream.get_ref();
        let cert_der = session
            .peer_certificates()
            .and_then(|chain| chain.first())
            .map(|cert| cert.to_vec())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "服务器未出示证书"))?;
        let tls_version = tls_version(session.protocol_version());
        Ok(Upgraded { stream, cert_der, tls_version })
    }
}

fn tls_version(version: Option<ProtocolVersion>) -> String {
    match version {
        Some(ProtocolVersion::TLSv1_3) => "TLS 1.3".into(),
        Some(ProtocolVersion::TLSv1_2) => "TLS 1.2".into(),
        Some(other) => format!("{other:?}"),
        None => String::new(),
    }
}

// ---------- Tauri 命令 ----------

/// 连接。`connect_id` 有值时可以用 rdp_connect_cancel 中途取消（关掉还在连接的标签）。
/// 推送经出口送到发起连接的窗口，标签换窗口时由 session_detach / session_attach 换 Channel（outlet.rs）
#[tauri::command]
pub async fn rdp_connect(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    opts: RdpConnectOpts,
    connect_id: Option<String>,
    on_event: Channel<InvokeResponseBody>,
) -> Result<RdpConnectReply, RdpConnectError> {
    let outlet = outlet::rdp_outlet(window.label(), outlet::channel_sink(on_event));
    let reply = state.connect_outlet(connect_id.as_deref(), opts, outlet.clone()).await?;
    outlets.insert(&reply.id, outlet);
    Ok(reply)
}

/// 取消 rdp_connect 里带同一个 `connect_id` 的那次连接
#[tauri::command]
pub fn rdp_connect_cancel(state: State<'_, RdpManager>, connect_id: String) {
    state.cancel_connect(&connect_id);
}

// 输入、改分辨率、剪贴板、关闭只认会话现在所在的窗口：标签搬走以后旧窗口晚到的不算数（Outlets::as_owner）

#[tauri::command]
pub fn rdp_input(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    events: Vec<serde_json::Value>,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.input(&id, events))
}

#[tauri::command]
pub fn rdp_type_text(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    text: String,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.type_text(&id, text))
}

#[tauri::command]
pub fn rdp_resize(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    width: u16,
    height: u16,
    scale: u32,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.resize(&id, width, height, scale))
}

#[tauri::command]
pub fn rdp_clipboard(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
    text: String,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.clipboard(&id, text))
}

/// 回执画完的画面字节数，不和输入排队（画面积压时 rdp-core 正等着它）。不核对窗口：都是真实画完的字节
#[tauri::command]
pub fn rdp_ack(state: State<'_, RdpManager>, id: String, bytes: usize) -> Result<(), String> {
    state.ack(&id, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rdp_close(
    window: WebviewWindow,
    state: State<'_, RdpManager>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    id: String,
) -> Result<(), String> {
    outlets.as_owner(&id, window.label(), || state.close(&id))
}

#[cfg(test)]
mod tests {
    use rdp_core::{CertInfo, TypeTextError};
    use serde_json::Value;

    use super::*;

    fn raw(body: InvokeResponseBody) -> Vec<u8> {
        match body {
            InvokeResponseBody::Raw(bytes) => bytes,
            InvokeResponseBody::Json(text) => panic!("应是原始字节：{text}"),
        }
    }

    fn json(body: InvokeResponseBody) -> Value {
        match body {
            InvokeResponseBody::Json(text) => serde_json::from_str(&text).unwrap(),
            InvokeResponseBody::Raw(_) => panic!("应是 JSON"),
        }
    }

    /// 和 tauri-backend.ts 的 rdpRaw 对应：首字节 1，坐标宽高 u16 小端，后面紧跟 RGBA
    #[test]
    fn frame_layout() {
        let rgba: Vec<u8> = (0..2 * 3 * 4).collect();
        let bytes = raw(encode(Event::Frame { x: 0x0102, y: 3, w: 2, h: 3, rgba: rgba.clone() }));
        assert_eq!(&bytes[..FRAME_HEADER], [1, 0x02, 0x01, 3, 0, 2, 0, 3, 0]);
        assert_eq!(&bytes[FRAME_HEADER..], rgba);
    }

    #[test]
    fn audio_layout() {
        let bytes = raw(encode(Event::Audio { rate: 44100, channels: 2, pcm: vec![1, -2, i16::MAX] }));
        assert_eq!(&bytes[..AUDIO_HEADER], [2, 0x44, 0xAC, 0, 0, 2]);
        assert_eq!(&bytes[AUDIO_HEADER..], [1, 0, 0xFE, 0xFF, 0xFF, 0x7F]);
    }

    #[test]
    fn json_events() {
        assert_eq!(json(encode(Event::Resized { width: 1280, height: 720 })), serde_json::json!({ "resized": { "width": 1280, "height": 720 } }));
        assert_eq!(json(encode(Event::Pointer(Pointer::Default))), serde_json::json!({ "pointer": { "kind": "default" } }));
        assert_eq!(json(encode(Event::Pointer(Pointer::Hidden))), serde_json::json!({ "pointer": { "kind": "hidden" } }));
        let bitmap = Pointer::Bitmap { w: 1, h: 1, hot_x: 0, hot_y: 0, rgba: vec![255, 0, 0, 128] };
        assert_eq!(
            json(encode(Event::Pointer(bitmap))),
            serde_json::json!({ "pointer": { "kind": "bitmap", "w": 1, "h": 1, "hotX": 0, "hotY": 0, "rgba": "/wAAgA==" } })
        );
        assert_eq!(json(encode(Event::Clipboard("a\nb".into()))), serde_json::json!({ "clipboard": "a\nb" }));
        assert_eq!(json(encode(Event::TypeTextError(TypeTextError::TooLong))), serde_json::json!({ "typeTextError": "tooLong" }));
        assert_eq!(json(encode(Event::TypeTextError(TypeTextError::Empty))), serde_json::json!({ "typeTextError": "empty" }));
        assert_eq!(
            json(exit_body(&Exit { kind: ExitKind::Network, message: Some("网络连接中断".into()) })),
            serde_json::json!({ "exit": { "kind": "network", "message": "网络连接中断" } })
        );
    }

    fn info() -> CertInfo {
        CertInfo { fingerprint: "SHA256:abc".into(), subject: "WIN-TEST".into(), not_after: Some("2027-06-09".into()) }
    }

    /// 和 tauri-backend.ts 的 rdpConnectError 对应
    #[test]
    fn connect_errors_as_json() {
        let unknown = RdpConnectError::from(ConnectError::Cert { check: CertCheck::Unknown, info: info() });
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            serde_json::json!({ "kind": "cert", "check": "unknown", "fingerprint": "SHA256:abc", "subject": "WIN-TEST", "notAfter": "2027-06-09", "recordedNotAfter": null })
        );
        let changed = RdpConnectError::from(ConnectError::Cert {
            check: CertCheck::Changed { recorded_not_after: Some("2026-12-08".into()) },
            info: info(),
        });
        let changed = serde_json::to_value(&changed).unwrap();
        assert_eq!((&changed["check"], &changed["recordedNotAfter"]), (&serde_json::json!("changed"), &serde_json::json!("2026-12-08")));
        assert_eq!(serde_json::to_value(RdpConnectError::from(ConnectError::Auth)).unwrap(), serde_json::json!({ "kind": "auth" }));
        for e in [ConnectError::Network("连接中断：x".into()), ConnectError::Protocol("TLS 握手失败：x".into())] {
            let text = e.to_string();
            assert_eq!(serde_json::to_value(RdpConnectError::from(e)).unwrap(), serde_json::json!({ "kind": "message", "message": text }));
        }
        assert_eq!(serde_json::to_value(RdpConnectError::cancelled()).unwrap()["message"], "连接已取消");
    }

    #[test]
    fn trust_once_is_appended_as_one_line() {
        let line = "[win-test]:3389 x-rdp-cert-sha256 AAAA 2027-06-09";
        assert_eq!(with_trust_once(String::new(), Some(line)), format!("{line}\n"));
        assert_eq!(with_trust_once("ssh line".into(), Some(line)), format!("ssh line\n{line}\n"));
        assert_eq!(with_trust_once("ssh line\n".into(), Some(&format!("{line}\nextra"))), format!("ssh line\n{line}\n"));
        assert_eq!(with_trust_once("ssh line".into(), None), "ssh line");
        assert_eq!(with_trust_once("ssh line".into(), Some("  ")), "ssh line");
    }

    /// 坏掉的单个事件丢掉，同一批里的松开按键照样送到
    #[test]
    fn bad_input_events_do_not_drop_the_batch() {
        let events = vec![
            serde_json::json!({ "t": "wheel", "dx": 0, "dy": 99999, "x": 0, "y": 0 }),
            serde_json::json!({ "t": "key", "code": "ControlLeft", "down": false }),
            serde_json::json!({ "t": "nope" }),
            serde_json::json!({ "t": "releaseAll" }),
        ];
        assert_eq!(
            parse_input(events),
            [InputEvent::Key { code: "ControlLeft".into(), down: false }, InputEvent::ReleaseAll]
        );
    }

    #[test]
    fn tls_version_names() {
        assert_eq!(tls_version(Some(ProtocolVersion::TLSv1_3)), "TLS 1.3");
        assert_eq!(tls_version(Some(ProtocolVersion::TLSv1_2)), "TLS 1.2");
    }

    /// 服务器不收数据、会话卡在写上时，关闭也要按时结束
    #[tokio::test]
    async fn close_does_not_wait_forever() {
        let closing = Notify::new();
        closing.notify_one();
        let exit = tokio::time::timeout(
            Duration::from_secs(2),
            until_closed(std::future::pending(), &closing, Duration::from_millis(50)),
        )
        .await
        .expect("关闭后应在宽限时间内结束");
        assert_eq!(exit, Exit { kind: ExitKind::Closed, message: None });
        // 会话自己结束的照原样
        let done = Exit { kind: ExitKind::Server, message: None };
        assert_eq!(until_closed(std::future::ready(done.clone()), &Notify::new(), CLOSE_GRACE).await, done);
    }
}
