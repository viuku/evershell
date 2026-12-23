//! 高性能模式的会话管理和 Tauri 命令（界面在 apps/desktop/src/tauri-backend.ts 的 `stream` 里接）。
//! 会话的公共部分在 `session.rs`，协议那一头在 `airhand.rs`，连哪台、凭据、登记在 `host`；这里是显示的真实现
//! （video.rs、view.rs、audio.rs 组成的 [`ViewScreen`]）、会话表和 Tauri 命令。
//!
//! - **只有主窗口能用**（界面契约里小窗不提供高性能模式），每个命令都核对调用的窗口是会话的主人。
//! - **同一时间只有一路**：有一路在连接或连着时，再连报 `busy`（原生视图、声音输出各只有一份）。断开时先把会话从表里拿掉，
//!   新的连接等上一路收完尾（`stopping` 锁）再开始。
//! - **原生视图每个窗口一个，反复开关时复用**：`StreamView::attach` 每次都会给窗口留一个销毁监听，Tauri 没有移除接口。
//!   第一次挂上时网页这一层的底色设成透明（Mac 上 wry 设过底色就关掉 WKWebView 自己的白底，没有公开接口改回去），
//!   之后不还原：界面的 `.app` 自己铺满底色，平时看不出区别（docs/handbook/pitfalls.md）。
//! - **收尾**：断开（`stream_close`）、标签关闭（界面调 close）、窗口销毁（[`on_window_destroyed`]）都走
//!   [`Active::close`]；应用退出（[`StreamManager::shutdown`]）不等收尾，只发断开。要锁屏的，断开之前先请被控端锁
//!   （`RemoteControl::leave`，最多等 0.5 秒），它没接手才发 Win+L。对方结束、网络断开由收事件的任务收尾
//!   （`session.rs` 的 `Core::on_closed`），再从表里拿掉。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::Notify;
use zeroize::Zeroizing;

use super::airhand;
use super::audio::AudioPlayer;
use super::host::{self, Credential, HostHub};
use super::session::{Active, ConnectOpts, ConnectReply, Core, Event, Reason, Screen, StatsReply, StreamError, ViewRect};
use super::video::{EncodedFrame, Submit, VideoDecoder, VideoEvent};
use super::view::{self, DisplayWatch, LocalDisplay, Rect, StreamView};
use crate::windows::MAIN;

/// 远程复制的图片写进本机剪贴板（`crate::clipboard`，主线程上）。写完才丢掉图片，那时 airhand-ctl 告诉对方放好了
struct ClipboardImages(AppHandle);

impl airhand::ImageSink for ClipboardImages {
    fn write(&self, image: airhand_ctl::RemoteImage, done: Box<dyn FnOnce(bool) + Send>) {
        let app = self.0.clone();
        tauri::async_runtime::spawn(async move {
            let ok = crate::clipboard::write_remote_image(&app, &image).await;
            drop(image);
            done(ok);
        });
    }
}

/// 新的连接等上一路收尾最多等多久
const STOPPING_WAIT: Duration = Duration::from_secs(15);
/// 应用退出时，正在收尾的那一路最多再等多久（关掉主窗口就退出应用时，窗口销毁那里刚开始收尾）
const EXIT_WAIT: Duration = Duration::from_secs(1);
/// 取消比连接先到时记下的编号，最多留几个
const EARLY_CANCELS: usize = 64;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------------------------------------------------------------- 显示：video.rs + view.rs + audio.rs

/// 一个窗口上的原生视图（反复开关时复用）。StreamView 只能 Send，用锁包一层才能在线程间共用
type SharedView = Arc<Mutex<StreamView>>;

/// 一路会话的画面和声音去处
pub struct ViewScreen {
    view: SharedView,
    decoder: Mutex<Option<VideoDecoder>>,
    audio: Mutex<Option<AudioPlayer>>,
    /// 视图是复用的：上屏帧数从这一路开始时算起
    base: u64,
    audio_on: bool,
    stopped: AtomicBool,
}

impl ViewScreen {
    fn new(view: SharedView, audio_on: bool) -> Self {
        let base = lock(&view).stats().presented;
        Self { view, decoder: Mutex::new(None), audio: Mutex::new(None), base, audio_on, stopped: AtomicBool::new(false) }
    }
}

impl Screen for ViewScreen {
    fn start_video(&self, events: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<(), String> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err("会话已结束".into());
        }
        let sink = lock(&self.view).sink();
        let decoder = VideoDecoder::start(sink, events).map_err(|e| e.to_string())?;
        // 先取出旧的再放下：丢掉解码器要等它的线程结束，不能拿着锁等
        let old = lock(&self.decoder).replace(decoder);
        drop(old);
        Ok(())
    }

    fn submit(&self, frame: EncodedFrame) -> Submit {
        match lock(&self.decoder).as_ref() {
            Some(d) => d.submit(frame),
            None => Submit::NeedKeyframe,
        }
    }

    fn start_audio(&self, samples_per_frame: u32) {
        if !self.audio_on || self.stopped.load(Ordering::SeqCst) {
            return;
        }
        match AudioPlayer::new(samples_per_frame) {
            Ok(player) => {
                let old = lock(&self.audio).replace(player);
                drop(old);
            }
            Err(e) => log::warn!("高性能模式的声音无法播放：{e}"),
        }
    }

    fn audio(&self, packet: Option<&[u8]>) {
        if let Some(p) = lock(&self.audio).as_ref() {
            p.push(packet);
        }
    }

    fn presented(&self) -> u64 {
        lock(&self.view).stats().presented.saturating_sub(self.base)
    }

    fn place(&self, rect: Rect, visible: bool) {
        if !self.stopped.load(Ordering::SeqCst) {
            lock(&self.view).set_rect(rect, visible);
        }
    }

    fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let decoder = lock(&self.decoder).take();
        let audio = lock(&self.audio).take();
        drop(decoder);
        drop(audio);
        lock(&self.view).set_rect(Rect::default(), false);
    }
}

// ---------------------------------------------------------------- 管理

/// 取消信号（界面 abort 时置上）
#[derive(Default)]
struct Cancel {
    flag: AtomicBool,
    notify: Notify,
}

impl Cancel {
    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.flag.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Default)]
struct Book {
    sessions: HashMap<String, Arc<dyn Active>>,
    /// 正在连接的：连接编号 → (窗口, 取消)
    connecting: HashMap<String, (String, Arc<Cancel>)>,
    /// 有一次连接正在进行（不论带不带编号）
    claimed: bool,
    /// 取消比连接请求先到的编号
    early_cancels: VecDeque<String>,
    /// 各窗口的原生视图
    views: HashMap<String, SharedView>,
    /// 屏幕变化的通知：编号 → (窗口, 监听)
    watches: HashMap<u64, (String, DisplayWatch)>,
}

impl Book {
    fn busy(&self) -> bool {
        self.claimed || !self.sessions.is_empty()
    }

    fn take_early_cancel(&mut self, id: &str) -> bool {
        match self.early_cancels.iter().position(|x| x == id) {
            Some(i) => {
                self.early_cancels.remove(i);
                true
            }
            None => false,
        }
    }

    fn note_early_cancel(&mut self, id: String) {
        self.early_cancels.push_back(id);
        while self.early_cancels.len() > EARLY_CANCELS {
            self.early_cancels.pop_front();
        }
    }
}

struct Inner {
    state: Mutex<Book>,
    /// 断开时拿着，收完尾才放；新的连接开始前等它
    stopping: Arc<tokio::sync::Mutex<()>>,
    seq: AtomicU64,
    /// 中继连接、重连凭证，正在进行的探测、登记、安装（stream/host）
    host: HostHub,
}

/// Tauri 的状态（lib.rs 里 manage）
#[derive(Clone)]
pub struct StreamManager(Arc<Inner>);

impl Default for StreamManager {
    fn default() -> Self {
        Self(Arc::new(Inner { state: Mutex::default(), stopping: Arc::default(), seq: AtomicU64::new(1), host: HostHub::default() }))
    }
}

/// 连接失败或取消时放开名额、拿掉取消编号
struct Claim {
    manager: StreamManager,
    connect_id: Option<String>,
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut st = lock(&self.manager.0.state);
        st.claimed = false;
        if let Some(id) = &self.connect_id {
            st.connecting.remove(id);
        }
    }
}

/// 连接的 future 被丢掉（取消）时停掉解码器、声音，藏起视频
struct ShutdownOnDrop(Option<Arc<Core>>);

impl Drop for ShutdownOnDrop {
    fn drop(&mut self) {
        if let Some(core) = self.0.take() {
            core.shutdown();
        }
    }
}

impl StreamManager {
    fn state(&self) -> MutexGuard<'_, Book> {
        lock(&self.0.state)
    }

    /// 探测、登记、连接、安装
    pub fn host(&self) -> &HostHub {
        &self.0.host
    }

    /// 会话 `id` 的控制通道（只认会话的主人）
    pub fn remote_for(&self, id: &str, label: &str) -> Result<Arc<host::remote::RemoteControl>, String> {
        self.session(id, label)?;
        self.0.host.remote(id).ok_or_else(|| "该会话不支持调整显示设置".to_string())
    }

    /// 只认会话的主人
    fn session(&self, id: &str, label: &str) -> Result<Arc<dyn Active>, String> {
        let st = self.state();
        let s = st.sessions.get(id).ok_or("会话不存在或已关闭")?;
        if s.owner() != label {
            return Err("无权操作该会话".into());
        }
        Ok(s.clone())
    }

    /// 窗口的原生视图：有就复用，没有就挂一个（不能在主线程上挂，放到阻塞线程里）
    async fn view(&self, window: &WebviewWindow) -> Result<SharedView, StreamError> {
        if let Some(v) = self.state().views.get(window.label()) {
            return Ok(v.clone());
        }
        let w = window.clone();
        let view = tokio::task::spawn_blocking(move || StreamView::attach(&w))
            .await
            .map_err(|_| {
                log::info!("高性能模式的画面无法挂到窗口 {}：挂载线程异常退出", window.label());
                StreamError::other("无法显示画面")
            })?
            .map_err(|e| {
                log::info!("高性能模式的画面无法挂到窗口 {}：{e}", window.label());
                StreamError::other(e.to_string())
            })?;
        log::info!("高性能模式的画面已挂到窗口 {}", window.label());
        let view: SharedView = Arc::new(Mutex::new(view));
        self.state().views.insert(window.label().to_string(), view.clone());
        Ok(view)
    }

    pub async fn connect(
        &self,
        window: WebviewWindow,
        opts: ConnectOpts,
        connect_id: Option<String>,
        channel: Channel<Event>,
    ) -> Result<ConnectReply, StreamError> {
        let cancel = Arc::new(Cancel::default());
        {
            let mut st = self.state();
            if let Some(id) = &connect_id
                && st.take_early_cancel(id)
            {
                return Err(StreamError::cancelled());
            }
            if st.busy() {
                return Err(StreamError::new(Reason::Busy, "同一时间仅支持一个高性能会话"));
            }
            st.claimed = true;
            if let Some(id) = &connect_id {
                st.connecting.insert(id.clone(), (window.label().to_string(), cancel.clone()));
            }
        }
        let claim = Claim { manager: self.clone(), connect_id };
        // 会话号开始连接时就定，日志从头到尾用同一个
        let id = format!("h{}", self.0.seq.fetch_add(1, Ordering::Relaxed));
        let started = Instant::now();
        log::info!("[{id}] 开始高性能连接 {:?}（窗口 {}）", opts.host, window.label());
        let result = tokio::select! {
            r = self.connect_host(&id, &window, &opts, &channel) => r,
            () = cancel.wait() => Err(StreamError::cancelled()),
        };
        let (session, reply) = match result {
            Ok(r) => r,
            Err(e) => {
                log::info!("[{id}] 高性能连接失败（{:?}，用时 {} 毫秒）：{:?}", e.reason, started.elapsed().as_millis(), e.message);
                return Err(e);
            }
        };
        // 登记好以后再放开名额（之间不会有别的连接插进来）
        {
            let mut st = self.state();
            st.sessions.insert(session.id().to_string(), session.clone());
        }
        drop(claim);
        // 登记之前对方就已经结束了：结束时的清理没找到它，这里补上
        if session.is_done() {
            log::info!("[{id}] 连上后、登记前会话已结束");
            self.state().sessions.remove(session.id());
            self.0.host.detach_remote(session.id());
        }
        Ok(reply)
    }

    /// 读凭据，连凭据里的被控端（地址取连接的主机），等第一帧（stream/host、stream/airhand.rs）
    async fn connect_host(
        &self,
        id: &str,
        window: &WebviewWindow,
        opts: &ConnectOpts,
        channel: &Channel<Event>,
    ) -> Result<(Arc<dyn Active>, ConnectReply), StreamError> {
        let started = Instant::now();
        // 读不出来（没有、旧做法留下的、坏了）：界面先登记再连，正常走不到这里
        let cred: Credential = Credential::parse(&opts.credential).ok_or_else(|| StreamError::new(Reason::Revoked, "尚未授权本机使用该计算机的高性能模式，需要重新验证"))?;
        let _ = tokio::time::timeout(STOPPING_WAIT, self.0.stopping.lock()).await;
        let (options, bitrate_kbps) = airhand::options(opts);
        // 先连上被控端，再挂视图、建解码器：连不上（授权被撤销、版本不一致）时不动窗口
        let session = self.0.host.connect(&opts.host, &cred, &options).await?;
        let view = self.view(window).await?;
        let screen = Arc::new(ViewScreen::new(view, opts.audio));
        let events = channel.clone();
        let core = Core::new(screen, Box::new(move |e| drop(events.send(e))));
        core.set_tag(id);
        let mut guard = ShutdownOnDrop(Some(core.clone()));
        let images = Arc::new(ClipboardImages(window.app_handle().clone()));
        let (session, mut reply) = airhand::run(session, core.clone(), opts, options, bitrate_kbps, id, window.label(), images).await?;
        let session: Arc<dyn Active> = session;
        // 控制通道（查、改那台显示器的缩放和分辨率）：已经收到第一帧，被控端那边这台设备的会话已在进行
        let remote = self.0.host.attach_remote(id, &opts.host, &cred);
        reply.remote_display = remote.is_some();
        if let Some(remote) = remote {
            // 后台做，不拖慢连接。自动重连也是界面重新调一次 stream_connect，同样走到这里
            tauri::async_runtime::spawn(introduce(remote, core.clone(), opts.lock_on_disconnect));
        }
        log::info!(
            "[{id}] 高性能已连接：{} × {}，码率上限 {} kbps，{}，用时 {} 毫秒",
            reply.width,
            reply.height,
            reply.bitrate_kbps,
            core.codec_name(),
            started.elapsed().as_millis(),
        );
        let manager = self.clone();
        let done_id = id.to_string();
        core.on_finished(move || {
            manager.state().sessions.remove(&done_id);
            manager.0.host.detach_remote(&done_id);
        });
        guard.0 = None;
        Ok((session, reply))
    }

    pub fn cancel_connect(&self, connect_id: &str) {
        let mut st = self.state();
        match st.connecting.get(connect_id) {
            Some((_, c)) => c.cancel(),
            None => st.note_early_cancel(connect_id.to_string()),
        }
    }

    /// 断开一路：先从表里拿掉，收尾期间新的连接等着
    pub async fn close(&self, id: &str, label: &str) -> Result<(), String> {
        let session = self.session(id, label)?;
        log::info!("[{id}] 界面请求断开高性能会话");
        self.close_session(session).await;
        Ok(())
    }

    async fn close_session(&self, session: Arc<dyn Active>) {
        let _stopping = self.0.stopping.lock().await;
        // 已经不在表里：自己结束了，或者应用正在退出、那边在断开它
        if self.state().sessions.remove(session.id()).is_none() {
            return;
        }
        // 先说一声再关控制通道
        let host_locked = match self.0.host.remote(session.id()) {
            Some(r) => r.leave().await,
            None => false,
        };
        self.0.host.detach_remote(session.id());
        session.close(host_locked).await;
    }

    /// 窗口没了：关掉它的会话、取消它正在进行的连接，放掉它的视图和屏幕通知
    pub fn window_destroyed(&self, label: &str) {
        let (sessions, views, watches) = {
            let mut st = self.state();
            let sessions: Vec<Arc<dyn Active>> = st.sessions.values().filter(|s| s.owner() == label).cloned().collect();
            for (owner, c) in st.connecting.values() {
                if owner == label {
                    c.cancel();
                }
            }
            let views = st.views.remove(label);
            let ids: Vec<u64> = st.watches.iter().filter(|(_, (owner, _))| owner == label).map(|(id, _)| *id).collect();
            let watches: Vec<_> = ids.into_iter().filter_map(|id| st.watches.remove(&id)).collect();
            (sessions, views, watches)
        };
        for s in sessions {
            log::info!("[{}] 所在的窗口已关闭，断开高性能会话", s.id());
            let manager = self.clone();
            tauri::async_runtime::spawn(async move { manager.close_session(s).await });
        }
        // 锁外放掉：视图停绘制线程、监听要回主线程注销
        drop(views);
        drop(watches);
    }

    /// 应用退出：不等收尾，只发断开（需要时先请被控端锁屏，它没接手的发 Win+L）
    pub fn shutdown(&self) {
        let sessions: Vec<Arc<dyn Active>> = {
            let mut st = self.state();
            for (_, c) in st.connecting.values() {
                c.cancel();
            }
            st.sessions.drain().map(|(_, s)| s).collect()
        };
        for s in sessions {
            log::info!("[{}] 应用退出，断开高性能会话", s.id());
            let host_locked = self.0.host.remote(s.id()).and_then(|r| block_aside(async move { r.leave().await })).unwrap_or(false);
            s.abandon(host_locked);
        }
        // 窗口销毁时开始的收尾已经把会话从表里拿走了：等它把该说的说完，不然进程一退就断在半路
        let stopping = self.0.stopping.clone();
        block_aside(async move { drop(tokio::time::timeout(EXIT_WAIT, stopping.lock()).await) });
    }

    /// 测试里直接放一路假会话进来
    #[cfg(test)]
    pub fn insert(&self, session: Arc<dyn Active>) {
        self.state().sessions.insert(session.id().to_string(), session);
    }
}

/// 连上以后经控制通道要说、要问的：对方能不能粘贴本机复制的文件（告诉界面）；断开时要不要锁屏（不锁也要说，
/// 重连时被控端会沿用断线前的设置）
pub async fn introduce(remote: Arc<host::remote::RemoteControl>, core: Arc<Core>, lock_on_disconnect: bool) {
    if let Some(supported) = remote.clipboard_files().await {
        log::info!("[{}] 剪贴板：远程计算机的组件{}粘贴本机复制的文件", core.tag(), if supported { "支持" } else { "不支持" });
        core.emit(Event::ClipboardFiles(supported));
    }
    remote.set_lock_on_disconnect(lock_on_disconnect).await;
}

/// 同步的地方等一个异步的结果：另起一个线程等。当前线程可能就是 tokio 的线程，在那里直接 block_on 会崩溃
fn block_aside<T: Send + 'static>(f: impl Future<Output = T> + Send + 'static) -> Option<T> {
    let thread = std::thread::Builder::new().spawn(move || tauri::async_runtime::block_on(f)).ok()?;
    thread.join().ok()
}

/// lib.rs 的窗口销毁事件里调
pub fn on_window_destroyed(app: &AppHandle, label: &str) {
    if let Some(m) = app.try_state::<StreamManager>() {
        m.window_destroyed(label);
    }
}

// ---------------------------------------------------------------- Tauri 命令

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN { Ok(()) } else { Err("高性能模式仅在主窗口中可用".into()) }
}

/// 连接。`connect_id` 有值时可以用 [`stream_connect_cancel`] 取消；推送（画面大小、指针、剪贴板、结束）经 `on_event`
#[tauri::command]
pub async fn stream_connect(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    opts: ConnectOpts,
    connect_id: Option<String>,
    on_event: Channel<Event>,
) -> Result<ConnectReply, StreamError> {
    main_only(&window).map_err(StreamError::other)?;
    manager.connect(window, opts, connect_id, on_event).await
}

/// 取消带同一个 `connect_id` 的那次连接（可能比连接请求先到，会记下）
#[tauri::command]
pub fn stream_connect_cancel(manager: State<'_, StreamManager>, connect_id: String) {
    log::info!("界面取消了一次高性能连接");
    manager.cancel_connect(&connect_id);
}

/// 键盘鼠标。同步命令：在主线程上按到达顺序发出（界面把 invoke 串成一条链）
#[tauri::command]
pub fn stream_input(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    id: String,
    events: Vec<serde_json::Value>,
) -> Result<(), String> {
    manager.session(&id, window.label())?.input(events);
    Ok(())
}

#[tauri::command]
pub fn stream_type_text(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, text: String) -> Result<(), String> {
    let text = Zeroizing::new(text);
    manager.session(&id, window.label())?.type_text(&text)
}

/// 连着改画质：返回定下的码率
#[tauri::command]
pub fn stream_apply_settings(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    id: String,
    settings: serde_json::Value,
) -> Result<u32, String> {
    manager.session(&id, window.label())?.apply_settings(settings)
}

/// 本机复制了文字，交给远程（防止来回同步的判断在界面）
#[tauri::command]
pub fn stream_set_clipboard(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, text: String) -> Result<(), String> {
    let text = Zeroizing::new(text);
    let result = manager.session(&id, window.label()).and_then(|s| s.set_clipboard(text.to_string()));
    match &result {
        Ok(()) => log::info!("[{id}] 剪贴板：本机复制的文字已交给高性能连接发往远程"),
        Err(e) => log::warn!("[{id}] 剪贴板：本机复制的文字没有发往远程：{e}"),
    }
    result
}

/// 本机复制了图片，交给远程：`token` 是界面从 clipboard_read 拿到的凭据（变更计数），图片从后台的缓存里取，不经网页。
/// 剪贴板已经又变了（凭据过时）时报错，界面下次读到新内容再发。防止来回同步的判断在界面
#[tauri::command]
pub fn stream_set_clipboard_image(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, token: i64) -> Result<(), String> {
    let result = manager.session(&id, window.label()).and_then(|s| {
        let (png, width, height) = crate::clipboard::cached_image(token).ok_or_else(|| "本机剪贴板的内容已变化".to_string())?;
        s.set_clipboard_image(png, width, height)
    });
    if let Err(e) = &result {
        log::warn!("[{id}] 剪贴板：本机复制的图片没有发往远程：{e}");
    }
    result
}

/// 本机复制了文件，公告给远程：`token` 同上，路径从后台的缓存里取，不经网页。只发名称、大小、修改时间，远程粘贴时才来取内容
#[tauri::command]
pub async fn stream_set_clipboard_files(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, token: i64) -> Result<(), String> {
    let result = async {
        let session = manager.session(&id, window.label())?;
        let paths = crate::clipboard::cached_files(token).ok_or_else(|| "本机剪贴板的内容已变化".to_string())?;
        session.set_clipboard_files(paths).await
    }
    .await;
    if let Err(e) = &result {
        log::warn!("[{id}] 剪贴板：本机复制的文件没有公告给远程：{e}");
    }
    result
}

/// 本机剪贴板不再是公告过的那些文件：不再给远程读
#[tauri::command]
pub fn stream_clear_clipboard_files(window: WebviewWindow, manager: State<'_, StreamManager>, id: String) -> Result<(), String> {
    manager.session(&id, window.label())?.clear_clipboard_files();
    Ok(())
}

/// 会话的标签显示着没有：显示着才把远程复制的图片写进本机剪贴板（文字由界面写，它自己判断）
#[tauri::command]
pub fn stream_receive_clipboard_images(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, on: bool) -> Result<(), String> {
    manager.session(&id, window.label())?.receive_clipboard_images(on);
    Ok(())
}

/// 使用者关掉了「与本机共享剪贴板」：这一路马上停止同步，撤销公告过的文件
#[tauri::command]
pub fn stream_stop_clipboard(window: WebviewWindow, manager: State<'_, StreamManager>, id: String) -> Result<(), String> {
    manager.session(&id, window.label())?.stop_clipboard();
    Ok(())
}

#[tauri::command]
pub fn stream_set_view(window: WebviewWindow, manager: State<'_, StreamManager>, id: String, rect: ViewRect) -> Result<(), String> {
    manager.session(&id, window.label())?.set_view(rect);
    Ok(())
}

/// 性能信息。只读几个数
#[tauri::command]
pub fn stream_stats(window: WebviewWindow, manager: State<'_, StreamManager>, id: String) -> Result<StatsReply, String> {
    Ok(manager.session(&id, window.label())?.stats())
}

#[tauri::command]
pub async fn stream_close(window: WebviewWindow, manager: State<'_, StreamManager>, id: String) -> Result<(), String> {
    manager.close(&id, window.label()).await
}

/// 本机窗口所在屏幕的刷新率和物理像素
#[tauri::command]
pub fn stream_local_display(window: WebviewWindow) -> Result<LocalDisplay, String> {
    main_only(&window)?;
    view::local_display(&window).map_err(|e| e.to_string())
}

/// 屏幕换了、刷新率变了时经 `on_change` 通知；返回编号，用 [`stream_display_unwatch`] 停止
#[tauri::command]
pub fn stream_display_watch(window: WebviewWindow, manager: State<'_, StreamManager>, on_change: Channel<()>) -> Result<u64, String> {
    main_only(&window)?;
    let watch = view::watch_display(&window, move || drop(on_change.send(()))).map_err(|e| e.to_string())?;
    let id = manager.0.seq.fetch_add(1, Ordering::Relaxed);
    manager.state().watches.insert(id, (window.label().to_string(), watch));
    Ok(id)
}

#[tauri::command]
pub fn stream_display_unwatch(window: WebviewWindow, manager: State<'_, StreamManager>, id: u64) {
    let removed = {
        let mut st = manager.state();
        match st.watches.get(&id) {
            Some((owner, _)) if owner == window.label() => st.watches.remove(&id),
            _ => None,
        }
    };
    drop(removed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_and_early_cancel_bookkeeping() {
        let mut st = Book::default();
        assert!(!st.busy());
        st.claimed = true;
        assert!(st.busy());
        st.note_early_cancel("c1".into());
        assert!(st.take_early_cancel("c1"));
        assert!(!st.take_early_cancel("c1"), "只用一次");
        for i in 0..100 {
            st.note_early_cancel(format!("x{i}"));
        }
        assert_eq!(st.early_cancels.len(), EARLY_CANCELS);
    }

    #[tokio::test]
    async fn cancel_waits_until_cancelled() {
        let c = Arc::new(Cancel::default());
        let c2 = c.clone();
        let t = tokio::spawn(async move { c2.wait().await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(!t.is_finished());
        c.cancel();
        t.await.unwrap();
        // 已经取消的马上返回
        c.wait().await;
    }
}
