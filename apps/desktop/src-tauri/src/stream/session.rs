//! 一路高性能会话的公共部分（docs/specs/high-performance-v2.md「Mac 端要做的」）：和界面对应的类型、画面声音的去向（[`Core`]）、
//! 会话表里的一路（[`Active`]）。不碰 Tauri 和系统界面，显示（[`Screen`]）是接口，测试里换成假的；协议那一头在 `airhand.rs`，
//! 真的显示和 Tauri 命令在 `manager.rs`。
//!
//! **线程**
//! - 连接在 Tauri 的异步线程上跑，整个 future 可以随时丢掉（取消）。
//! - 画面、声音在收事件的任务上交给 [`Core`] 的 `on_*`，只做计时、交给解码队列和播放器，不等待；
//!   解码在 `video.rs` 的解码线程，显示在 `view.rs` 的绘制线程。
//!
//! **收尾**：不论谁先结束（自己断开、对方结束、网络断开、窗口关掉、应用退出），[`Core::on_closed`] 停掉解码器、声音，
//! 藏起视频，并且只在连上以后发一次 `exit` 给界面。连接途中失败或取消不发 `exit`（界面拿到的是报错），由调用方 [`Core::shutdown`]。

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::video::{Codec, EncodedFrame, MAX_FRAME_BYTES, Submit, VideoEvent};
use super::view::Rect;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 以键盘方式输入的文字最多多少个字符（同远程桌面）
pub const TYPE_TEXT_MAX: usize = 1000;
/// 发 Win+L 以后等一会儿再断开：按键还在发送队列里，马上断开会被丢掉
pub const LOCK_GRACE: Duration = Duration::from_millis(150);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------------------------------------------------------------- 和界面对应的类型（packages/ui/src/types.ts「高性能模式」）

/// stream_connect 的参数。不实现 Debug：凭据里有私钥
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectOpts {
    pub host: String,
    pub credential: String,
    /// 要多大的画面（像素）。两项都给时把高度当短边上限（[`requested_size`]）；都为 null（或缺一项）时和远程显示器一样大。
    /// 收 f64：网页的数可能带小数
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    pub fps: u32,
    pub bitrate_kbps: Option<u32>,
    pub audio: bool,
    pub lock_on_disconnect: bool,
    /// 与本机共享剪贴板（远程桌面的同名设置）
    #[serde(default)]
    pub clipboard: bool,
}

/// stream_connect 的回复
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectReply {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub bitrate_kbps: u32,
    /// 这一路能同步文字剪贴板（连接时开了共享文字）：界面才调 stream_set_clipboard
    pub clipboard: bool,
    /// 这一路能经控制通道查、改那台电脑显示器的缩放和分辨率：界面调 stream_remote_display、stream_set_remote_display
    pub remote_display: bool,
}

/// 界面的 `StreamErrorReason`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// 连不上那台电脑上的高性能组件
    Unreachable,
    /// 本机已有一路高性能会话
    Busy,
    /// 高性能组件不认识本机公钥（授权已被撤销），需要重新验证
    Revoked,
    /// 高性能组件的身份（公钥、中继证书）和登记时记下的不同（重装过，或有人冒充），需要重新验证
    HostChanged,
    /// 高性能组件和本机的版本不一致，附双方版本（[`StreamError::versions`]）
    Mismatch,
    Other,
}

/// 版本不一致时双方的版本（界面的 `StreamVersions`）：对方的不知道时为 None
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Versions {
    pub host: Option<String>,
    pub ours: String,
}

/// 连接失败：界面还原成 `StreamError(reason, message)`，文字直接给用户看
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct StreamError {
    pub reason: Reason,
    pub message: String,
    /// 只有 `Mismatch` 带
    #[serde(skip_serializing_if = "Option::is_none")]
    pub versions: Option<Versions>,
}

impl StreamError {
    pub fn new(reason: Reason, message: impl Into<String>) -> Self {
        Self { reason, message: message.into(), versions: None }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(Reason::Other, message)
    }

    pub fn cancelled() -> Self {
        Self::other("连接已取消")
    }
}

/// 界面的 `StreamExit['kind']`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExitKind {
    Closed,
    Host,
    Network,
}

/// 界面的 `StreamExit`
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Exit {
    pub kind: ExitKind,
    /// 知道的具体原因（给用户看的话）；不知道时为 None，界面不拿别的话顶替
    pub message: Option<String>,
    /// 值不值得自动重连：对方让用户决定的几种（被踢、身份变了）、本机无法解码，重连也没用
    pub retry: bool,
}

/// 推给界面的事件（Channel 上一条一个 JSON）：`{"resized":{…}}`、`{"exit":{…}}`、`{"pointer":{…}}`、`{"clipboard":"…"}`、
/// `{"clipboardFileError":{…}}`、`{"clipboardFiles":true}`、`{"waiting":"firstFrame"}`
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    Resized { width: u32, height: u32 },
    Exit(Exit),
    /// 远程指针的样子（界面的 `StreamPointer`）：本机按它画指针，不画进视频
    Pointer(Pointer),
    /// 远程复制了文字（已清掉控制字符、限长），界面写进本机剪贴板
    Clipboard(String),
    /// 远程复制的图片已由后台写进本机剪贴板（`{"clipboardImage":{"width":…,"height":…}}`）。界面据此知道两边的剪贴板
    /// 现在都不是文字了（core/rdp/clipboard-sync.ts），图片本身不经界面
    ClipboardImage { width: u32, height: u32 },
    /// 剪贴板里的一个文件传不了（`{"clipboardFileError":{"name":"…","reason":"changed"}}`）。`name` 可能是远程请求里写的，
    /// 不可信（airhand-ctl 清洗过），界面只当纯文本显示
    ClipboardFileError { name: String, reason: FileErrorReason },
    /// 被控端能不能粘贴本机公告的文件（`{"clipboardFiles":true}`）：连上以后问过控制通道才知道，比连接兑现晚一点。
    /// 问不到时不发，界面在收到 true 之前一律当作不能
    ClipboardFiles(bool),
    /// 连接还没完成、在等什么（界面的 `StreamWaiting`）：`{"waiting":"firstFrame"}` 是已连上高性能组件、在等第一帧。
    /// 连接兑现之前就发（界面不等会话建好就处理这一种）。以后高性能组件能说清在等什么（唤醒屏幕……）时在这里加
    Waiting(Waiting),
}

/// 界面的 `StreamFileErrorReason`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileErrorReason {
    NotFound,
    Denied,
    Changed,
    Io,
    TooLarge,
    Expired,
    Other,
}

/// 界面的 `StreamWaiting`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Waiting {
    FirstFrame,
}

/// 界面的 `StreamPointer`：`{"kind":"default"}`、`{"kind":"hidden"}`、`{"kind":"inFrame"}`、
/// `{"kind":"bitmap","w":…,"h":…,"hotX":…,"hotY":…,"rgba":"base64","scale":…}`
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Pointer {
    /// 对方显示着指针，但形状还没收到：本机用默认箭头
    Default,
    /// 对方藏起了指针（游戏、全屏视频）。以后在这时改发相对移动（docs/todo.md）
    Hidden,
    /// 指针已画在画面里（对方的软件光标）：本机不画
    InFrame,
    Bitmap {
        w: u32,
        h: u32,
        #[serde(rename = "hotX")]
        hot_x: u32,
        #[serde(rename = "hotY")]
        hot_y: u32,
        /// RGBA，非预乘，base64
        rgba: String,
        /// 视频里一个像素对应指针图像的几个像素（视频比远程显示器小时小于 1），界面按它和画面缩放一起换算大小
        scale: f64,
    },
}

/// stream_stats 的回复（界面的 `StreamStats`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsReply {
    pub bytes: u64,
    /// 真正显示到屏幕上的帧数
    pub frames: u64,
    pub latency_ms: Option<u32>,
}

/// 视频在网页里的位置（界面的 `StreamViewRect`）
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct ViewRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

/// 界面的 `StreamInputEvent`（和远程桌面共用的那几种，加上 moveBy）
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum InputEvent {
    Key { code: String, down: bool },
    Move { x: f64, y: f64 },
    Button { button: u8, down: bool, x: f64, y: f64 },
    Wheel { dx: f64, dy: f64, x: f64, y: f64 },
    Sync {},
    ReleaseAll,
    MoveBy { dx: f64, dy: f64 },
}

// ---------------------------------------------------------------- 接口：显示

/// 一路会话的累计数
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LiveStats {
    /// 收到的画面和声音数据（字节）
    pub bytes: u64,
    /// 收到的完整画面帧
    pub frames: u64,
    /// 往返时间
    pub rtt: Option<Duration>,
}

/// 画面格式定了（交给解码器之前）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoSetup {
    pub codec: Codec,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

/// 交出一帧以后要不要请对方发关键帧
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameAction {
    Ok,
    NeedKeyframe,
}

/// 画面和声音的去处（真的是 video.rs 的解码器 + view.rs 的原生视图 + audio.rs 的播放器）
pub trait Screen: Send + Sync {
    /// 准备解码器。解出的画面交给显示，`events` 在解码线程上调
    fn start_video(&self, events: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<(), String>;
    fn submit(&self, frame: EncodedFrame) -> Submit;
    /// 准备播放（不播放声音时什么都不做）。失败不影响画面
    fn start_audio(&self, samples_per_frame: u32);
    /// 一包声音；None 表示这里丢了一包
    fn audio(&self, packet: Option<&[u8]>);
    /// 这一路开始以来真正上屏的帧数
    fn presented(&self) -> u64;
    fn place(&self, rect: Rect, visible: bool);
    /// 停掉解码器和声音、藏起视频。重复调用无害
    fn stop(&self);
}

/// 解码器要关键帧时的回调（见 [`Core::set_keyframe_request`]）
type KeyframeRequest = Box<dyn Fn() + Send + Sync>;

// ---------------------------------------------------------------- 回调的落点

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// 正在连接：结束了也不报 exit（连接那边报错）
    Starting,
    /// 已连上：结束时报 exit
    Running,
    /// 结束了
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Progress {
    Waiting,
    FirstFrame,
    /// 在第一帧之前就结束了：连接那边报这个错
    Failed(StreamError),
}

/// 一路会话的回调落点和共享状态
pub struct Core {
    screen: Arc<dyn Screen>,
    notify: Box<dyn Fn(Event) + Send + Sync>,
    /// 日志里的编号（会话号），manager 开始连接时定
    tag: Mutex<String>,
    codec: Mutex<Option<Codec>>,
    /// 对方确定的帧率
    fps: AtomicU32,
    /// 连上（第一帧）的时刻，收尾时算时长
    running_since: Mutex<Option<Instant>>,
    /// 收到的画面帧（交给解码器之前数）
    frames_in: AtomicU64,
    need_key: AtomicBool,
    /// 解码器要关键帧时找它
    keyframe: Mutex<Option<KeyframeRequest>>,
    size: Mutex<(u32, u32)>,
    stage: Mutex<Stage>,
    progress: tokio::sync::watch::Sender<Progress>,
    /// 结束后要做的事（从会话表里拿掉）
    finished: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Core {
    pub fn new(screen: Arc<dyn Screen>, notify: Box<dyn Fn(Event) + Send + Sync>) -> Arc<Self> {
        Arc::new(Self {
            screen,
            notify,
            tag: Mutex::new("高性能".into()),
            codec: Mutex::new(None),
            fps: AtomicU32::new(0),
            running_since: Mutex::new(None),
            frames_in: AtomicU64::new(0),
            need_key: AtomicBool::new(false),
            keyframe: Mutex::new(None),
            size: Mutex::new((0, 0)),
            stage: Mutex::new(Stage::Starting),
            progress: tokio::sync::watch::channel(Progress::Waiting).0,
            finished: Mutex::new(None),
        })
    }

    /// 日志里的编号
    pub fn set_tag(&self, tag: &str) {
        *lock(&self.tag) = tag.to_string();
    }

    /// 日志里的编号
    pub fn tag(&self) -> String {
        lock(&self.tag).clone()
    }

    /// 画面编码（日志用）
    pub fn codec_name(&self) -> &'static str {
        match *lock(&self.codec) {
            Some(Codec::H264) => "H.264",
            Some(Codec::Hevc) => "HEVC",
            None => "未知",
        }
    }

    /// 对方确定的帧率（还没定时为 0）
    pub fn fps(&self) -> u32 {
        self.fps.load(Ordering::Relaxed)
    }

    /// 解码器要关键帧时调它
    pub fn set_keyframe_request(&self, f: impl Fn() + Send + Sync + 'static) {
        *lock(&self.keyframe) = Some(Box::new(f));
    }

    /// 推一条事件给界面。结束以后的不推
    pub fn emit(&self, event: Event) {
        if *lock(&self.stage) != Stage::Done {
            (self.notify)(event);
        }
    }

    /// 这一路开始以来真正上屏的帧数
    pub fn presented(&self) -> u64 {
        self.screen.presented()
    }

    /// 摆放视频（看不见时藏起来）
    pub fn place(&self, rect: Rect, visible: bool) {
        self.screen.place(rect, visible);
    }

    /// 已连上（收到过第一帧、还没结束）
    pub fn is_running(&self) -> bool {
        *lock(&self.stage) == Stage::Running
    }

    /// 结束时（连上以后）要做的事
    pub fn on_finished(&self, f: impl FnOnce() + Send + 'static) {
        *lock(&self.finished) = Some(Box::new(f));
    }

    /// 已经结束
    pub fn is_done(&self) -> bool {
        *lock(&self.stage) == Stage::Done
    }

    pub fn size(&self) -> (u32, u32) {
        *lock(&self.size)
    }

    /// 画面格式定了：准备解码器
    pub fn on_video_setup(self: &Arc<Self>, setup: VideoSetup) -> bool {
        *lock(&self.codec) = Some(setup.codec);
        *lock(&self.size) = (setup.width, setup.height);
        self.fps.store(setup.fps, Ordering::Relaxed);
        let weak = Arc::downgrade(self);
        let events = Box::new(move |event: VideoEvent| {
            if let Some(core) = weak.upgrade() {
                core.on_decoder(event);
            }
        });
        match self.screen.start_video(events) {
            Ok(()) => true,
            Err(e) => {
                log::warn!("高性能模式的画面无法解码：{e}");
                false
            }
        }
    }

    fn on_decoder(&self, event: VideoEvent) {
        match event {
            VideoEvent::NeedKeyframe => {
                self.need_key.store(true, Ordering::SeqCst);
                if let Some(f) = lock(&self.keyframe).as_ref() {
                    f();
                }
            }
            VideoEvent::Resized { width, height } => {
                let (width, height) = (width.max(0) as u32, height.max(0) as u32);
                let changed = {
                    let mut size = lock(&self.size);
                    let changed = *size != (width, height);
                    *size = (width, height);
                    changed
                };
                if changed && *lock(&self.stage) == Stage::Running {
                    (self.notify)(Event::Resized { width, height });
                }
            }
        }
    }

    /// 一帧画面。返回要不要请对方发关键帧
    pub fn on_video_frame(self: &Arc<Self>, data: Vec<u8>, keyframe: bool, number: u32, received: Instant) -> FrameAction {
        self.frames_in.fetch_add(1, Ordering::Relaxed);
        if *self.progress.borrow() == Progress::Waiting {
            self.progress.send_replace(Progress::FirstFrame);
        }
        let Some(codec) = *lock(&self.codec) else { return FrameAction::NeedKeyframe };
        if data.len() > MAX_FRAME_BYTES {
            return FrameAction::NeedKeyframe;
        }
        let submitted = self.screen.submit(EncodedFrame { codec, data, keyframe, number, received });
        let need = self.need_key.swap(false, Ordering::SeqCst);
        if submitted == Submit::NeedKeyframe || need { FrameAction::NeedKeyframe } else { FrameAction::Ok }
    }

    /// 声音开始了（Opus 48 kHz 立体声）。播放器准备不了也让连接继续（只是没有声音）
    pub fn on_audio_setup(&self, samples_per_frame: u32) {
        self.screen.start_audio(samples_per_frame);
    }

    /// 一包声音；空的表示这里丢了一包
    pub fn on_audio_packet(&self, packet: &[u8]) {
        self.screen.audio(if packet.is_empty() { None } else { Some(packet) });
    }

    /// 会话结束了：`text` 写进日志，`exit` 连上以后报给界面，`early` 是还在连接时连接那边报的错。
    /// 重复调用只算第一次
    pub fn on_closed(&self, text: &str, exit: Exit, early: StreamError, stats: LiveStats) {
        let (report, was) = {
            let mut stage = lock(&self.stage);
            let was = *stage;
            if was == Stage::Done {
                return;
            }
            *stage = Stage::Done;
            (was == Stage::Running, was)
        };
        // 收尾日志：原因、时长、收到多少、上屏多少（不含画面内容）。连接途中结束的由连接那边报错，这里也记一笔
        let secs = lock(&self.running_since).map_or(0.0, |t| t.elapsed().as_secs_f64());
        log::info!(
            "[{}] 高性能会话已结束（{}）：{}，时长 {secs:.1} 秒，收到 {} 字节、{} 帧（交给解码 {} 帧），上屏 {} 帧",
            self.tag(),
            if was == Stage::Running { "连上以后" } else { "连接途中" },
            text,
            stats.bytes,
            stats.frames,
            self.frames_in.load(Ordering::Relaxed),
            self.screen.presented(),
        );
        self.progress.send_replace(Progress::Failed(early));
        self.shutdown();
        if report {
            (self.notify)(Event::Exit(exit));
            if let Some(f) = lock(&self.finished).take() {
                f();
            }
        }
    }

    /// 停掉解码器、声音，藏起视频。重复调用无害
    pub fn shutdown(&self) {
        self.screen.stop();
    }

    /// 等第一帧画面，最多 `timeout`：等到了算连上（之后结束时报 exit）；先结束了返回结束的原因；超时返回 `timed_out`
    pub async fn wait_first_frame(&self, timeout: Duration, timed_out: StreamError) -> Result<(), StreamError> {
        let early = |p: &Progress| match p {
            Progress::Failed(e) => Some(e.clone()),
            _ => None,
        };
        let mut progress = self.progress.subscribe();
        // 取出来就放掉读锁（拿着它时回调线程改不了进度）
        let outcome = match tokio::time::timeout(timeout, progress.wait_for(|p| *p != Progress::Waiting)).await {
            Ok(Ok(p)) => (*p).clone(),
            _ => Progress::Waiting,
        };
        let mut stage = lock(&self.stage);
        match outcome {
            Progress::FirstFrame if *stage == Stage::Starting => {
                *stage = Stage::Running;
                *lock(&self.running_since) = Some(Instant::now());
                Ok(())
            }
            ref p if early(p).is_some() => Err(early(p).unwrap_or(timed_out)),
            _ => Err(early(&self.progress.borrow()).unwrap_or(timed_out)),
        }
    }
}

// ---------------------------------------------------------------- 画面大小、文字

/// 界面指定的画面大小（「画面」菜单的「固定」）：两项都给、都是正的有限数才算，四舍五入后每边限在 320～8192、取偶数
/// （编码器要求偶数，8192 是解码器的上限）。缺一项、不合理时返回 None，和远程显示器一样大
pub fn requested_size(width: Option<f64>, height: Option<f64>) -> Option<(u32, u32)> {
    let edge = |v: Option<f64>| {
        let v = v.filter(|v| v.is_finite() && *v > 0.0)?;
        Some((v.round().clamp(320.0, 8192.0) as u32 & !1).max(320))
    };
    Some((edge(width)?, edge(height)?))
}

/// 键盘输入一段文字的检查（同远程桌面的文字和限制）
pub fn check_text(text: &str) -> Result<(), String> {
    let n = text.chars().take(TYPE_TEXT_MAX + 1).count();
    if n == 0 {
        Err("剪贴板中没有文字".into())
    } else if n > TYPE_TEXT_MAX {
        Err("剪贴板文字超过 1000 个字符，未输入".into())
    } else {
        Ok(())
    }
}

// ---------------------------------------------------------------- 连上以后的一路

/// 会话表里的一路（`airhand.rs` 的 `AirSession`）：Tauri 命令只经过它
pub trait Active: Send + Sync {
    fn id(&self) -> &str;
    /// 哪个窗口开的（只有主窗口能用）
    fn owner(&self) -> &str;
    /// 界面的输入事件，按顺序发出。认不出的事件丢掉
    fn input(&self, events: Vec<serde_json::Value>);
    /// 以键盘方式输入一段文字
    fn type_text(&self, text: &str) -> Result<(), String>;
    /// 本机复制了文字，交给远程。没开共享文字时报错
    fn set_clipboard(&self, text: String) -> Result<(), String>;
    /// 本机复制了图片（`crate::clipboard` 缓存里的、已是被控端认的 PNG），交给远程。没开共享文字、过大时报错
    fn set_clipboard_image(&self, png: airhand_ctl::Bytes, width: u32, height: u32) -> Result<(), String>;
    /// 本机复制了文件（`crate::clipboard` 核对过的路径），公告给远程，对方粘贴时才来取内容。没开共享文字、文件都不在了时报错
    fn set_clipboard_files(&self, paths: Vec<PathBuf>) -> BoxFut<'_, Result<(), String>>;
    /// 本机剪贴板不再是公告过的那些文件：不再给远程读
    fn clear_clipboard_files(&self);
    /// 远程复制的图片要不要写进本机剪贴板：界面在标签显示、不显示时说。没说过时不写
    fn receive_clipboard_images(&self, on: bool);
    /// 使用者关掉了「与本机共享剪贴板」：马上停止两个方向的同步，撤销公告过的文件。这一路会话里不能再打开
    fn stop_clipboard(&self);
    fn set_view(&self, rect: ViewRect);
    /// 连着改画质（帧率、码率、分辨率），不重连；返回定下的码率（kbps）
    fn apply_settings(&self, settings: serde_json::Value) -> Result<u32, String>;
    fn stats(&self) -> StatsReply;
    /// 自己断开，等收尾。重复调用只做一次。`host_locked`：被控端已经答应自己锁屏，不用再发 Win+L
    fn close(&self, host_locked: bool) -> BoxFut<'_, ()>;
    /// 应用退出：不等收尾。`host_locked` 同上
    fn abandon(&self, host_locked: bool);
    fn is_done(&self) -> bool;
}

#[cfg(test)]
mod tests;
