//! 高性能模式的会话：airhand 协议的那一头（docs/specs/high-performance-v2.md「Mac 端要做的」）。协议在 crates/airhand-ctl，
//! 这里把它接到会话的公共部分后面：画面、声音、收尾都交给 `session.rs` 的 [`Core`]（解码器、原生视图、Opus 播放、
//! 推给界面的事件），Tauri 命令经 [`Active`]。连哪台、带什么凭据在 `host` 模块（[`run`] 拿到的是已经连上的会话）。
//!
//! - **画面**：H.264 / HEVC（连接时不要 AV1），一收到就确认（越早确认，对方的码率控制越准）；解码出错、队列满了要关键帧
//!   （每路最多每 [`KEYFRAME_GAP`] 一次）。等第一帧最多 [`FIRST_FRAME_WAIT`]，之前一直是「正在等待画面」。
//! - **指针**：对方单独发形状和可见性（[`CursorState`]），推给界面设成本机指针；不请对方把指针画进视频。
//! - **键鼠**：界面的输入事件不变，这里换成 airhand 要的：W3C 按键名原样、坐标按画面大小归一、滚轮 120 一格（纵向正数向上）。
//! - **剪贴板**：文字和图片，两个方向（docs/specs/stream-clipboard.md）。文字防止来回同步的逻辑在界面（`core/rdp/clipboard-sync.ts`），
//!   和标准模式一样；图片不经网页：本机的由 `crate::clipboard` 读好、缓存，界面按凭据让这里发（[`Active::set_clipboard_image`]），
//!   远程来的由 [`ImageSink`] 直接写进本机剪贴板，写完才告诉对方放好了。文件只有本机 → 远程，路径同样不经网页
//!   （[`Active::set_clipboard_files`]），本机剪贴板换成别的以后撤销（[`Active::clear_clipboard_files`]）。
//! - **改设置**：画质、帧率、分辨率用 airhand 的设置命令在现有会话上改（[`AirSession`] 的 `apply_settings`），不重连。
//! - **断线**：对方的 `Closed { reason, retry }` 换成界面的 [`Exit`]；重连凭证记在 `host::HostHub`，下次连接带上。
//!
//! 来自对方的一切当不可信输入：媒体包、文字在 airhand-ctl 里检查过；这里再限指针的缩放、剪贴板的长度。
//! 控制码、中继地址、身份私钥不进日志。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use airhand_ctl::{
    Bytes, CodecPreference, CursorImage, CursorShape, CursorUpdate, CursorVisibility, Event as AirEvent, FileFailure, Input, MouseButton, Options,
    Problem, RemoteImage, RoutePolicy, SessionHandle, VideoCodec as AirCodec,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use super::session::{
    Active, BoxFut, ConnectOpts, ConnectReply, Core, Event, Exit, ExitKind, FileErrorReason, FrameAction, InputEvent, LOCK_GRACE, LiveStats, Pointer,
    StatsReply, StreamError, VideoSetup, ViewRect, Waiting, check_text, requested_size,
};
use super::video::Codec;
use super::view::Rect;

/// 连上以后等第一帧最多多久。我们的被控端补了「画面静止时采集占着显卡设备的锁」之后，第一帧多在 0.5 秒内到
/// （docs/specs/high-performance-v2.md「唤醒屏幕和第一帧」）；这里只是兜底
pub const FIRST_FRAME_WAIT: Duration = Duration::from_secs(30);
/// 同一路画面两次要关键帧至少隔多久：关键帧到之前每个增量帧都会被解码器拒掉，不用每帧都要
pub const KEYFRAME_GAP: Duration = Duration::from_millis(250);
/// 断开以后等会话收尾最多多久
const CLOSE_WAIT: Duration = Duration::from_secs(3);
/// 「自动」画质的码率：airhand 界面里「原画」一档的上限（kbps），网络差时它自己往下调
pub const DEFAULT_BITRATE_KBPS: u32 = 30_000;
/// airhand 的帧率上限
pub const FPS_MAX: u32 = 120;
/// 声音：Opus 48 kHz 立体声，每包 20 毫秒
const AUDIO_SAMPLES_PER_PACKET: u32 = 960;
/// 一次补的丢包最多几个（序号跳得太多时只补这么多静音）
const AUDIO_GAP_MAX: u32 = 5;
/// 按键名最长多少（W3C 的名字都很短）
const KEY_CODE_MAX: usize = 32;
/// 公告本机文件时最多等多久。命令排在界面的输入链里，后面的按键等着它；文件在很慢的磁盘上时不能一直挡着
const FILES_OFFER_WAIT: Duration = Duration::from_secs(1);
/// 一次输入最多几个事件（界面每帧合并一次，正常远小于它）
const INPUT_MAX: usize = 4096;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------------------------------------------------------------- 发给对方的命令（接口，测试里换成假的）

/// 一个会话的命令（真的是 airhand-ctl 的 [`SessionHandle`]）
pub trait Link: Send + Sync {
    fn ack(&self, stream: u8, seq: u32);
    fn request_keyframe(&self, stream: u8);
    fn input(&self, events: Vec<Input>);
    fn clipboard(&self, text: String);
    /// 本机复制的图片（已是被控端认的 PNG）。超限、空的不收，返回 false
    fn clipboard_image(&self, png: Bytes) -> bool;
    /// 公告本机复制的文件，兑现公告了几项。之前的公告在调用时就撤销；中途不等了也会做完
    fn clipboard_files(&self, paths: Vec<PathBuf>) -> BoxFut<'static, usize>;
    /// 撤销公告过的文件
    fn clear_clipboard_files(&self);
    /// 远程复制的图片收不收（标签显示着才收）
    fn clipboard_images(&self, on: bool);
    /// 关掉剪贴板共享：两个方向都不再收发，公告过的文件撤销
    fn stop_clipboard(&self);
    /// 连着改画质
    fn settings(&self, options: &Options);
    fn disconnect(&self);
}

impl Link for SessionHandle {
    fn ack(&self, stream: u8, seq: u32) {
        SessionHandle::ack(self, stream, seq);
    }
    fn request_keyframe(&self, stream: u8) {
        SessionHandle::request_keyframe(self, stream);
    }
    fn input(&self, events: Vec<Input>) {
        SessionHandle::input(self, events);
    }
    fn clipboard(&self, text: String) {
        SessionHandle::set_clipboard(self, text);
    }
    fn clipboard_image(&self, png: Bytes) -> bool {
        SessionHandle::set_clipboard_image(self, png)
    }
    fn clipboard_files(&self, paths: Vec<PathBuf>) -> BoxFut<'static, usize> {
        SessionHandle::set_clipboard_files(self, paths)
    }
    fn clear_clipboard_files(&self) {
        SessionHandle::clear_clipboard_files(self);
    }
    fn clipboard_images(&self, on: bool) {
        SessionHandle::set_clipboard_images(self, on);
    }
    fn stop_clipboard(&self) {
        SessionHandle::stop_clipboard(self);
    }
    fn settings(&self, options: &Options) {
        SessionHandle::set_quality(self, options);
    }
    fn disconnect(&self) {
        SessionHandle::disconnect(self);
    }
}

// ---------------------------------------------------------------- 画质：界面的设置 → airhand 的 QualitySettings

/// 界面的画质、帧率、分辨率换成 airhand 的设置（docs/specs/high-performance-v2.md「第二步」的映射表）：
/// - 帧率：界面算好的（跟随本机显示器或自定义），超过 [`FPS_MAX`] 按上限；
/// - 码率：「默认」用 [`DEFAULT_BITRATE_KBPS`]，其余照界面给的值，限在 airhand 的 0.1～100 Mbps；都开着自动调码率，
///   给的值是上限，网络差时 airhand 往下调；
/// - 分辨率：airhand 不能改远程显示器的分辨率，只能按比例缩小（短边上限）。「固定」时把高度当短边上限，
///   「与远程显示器相同」时不缩小（能经控制通道改那台显示器的分辨率时，界面另外调 `stream_set_remote_display`）；
/// - 编码：H.264（第一步实测 HEVC 码率低，但往返时延和受丢包影响的帧都多一些），不要 AV1（我们的解码器不支持）；
/// - 指针不画进视频，本机按形状画。
///
/// 返回 airhand 的设置和告诉界面的码率
pub fn options(opts: &ConnectOpts) -> (Options, u32) {
    let q = SettingsUpdate { width: opts.width, height: opts.height, fps: opts.fps, bitrate_kbps: opts.bitrate_kbps };
    let (mut o, kbps) = quality(&q, opts.audio);
    // 剪贴板（文字、图片、文件）跟「与本机共享剪贴板」走
    o.clipboard = opts.clipboard;
    (o, kbps)
}

/// 连着改的画质（界面的 `StreamSettings`，stream_apply_settings 的参数）：写法同连接参数里的这几项
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdate {
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    pub fps: u32,
    pub bitrate_kbps: Option<u32>,
}

/// 画质 → airhand 的设置（映射见 [`options`]）
pub fn quality(q: &SettingsUpdate, audio: bool) -> (Options, u32) {
    let fps = q.fps.clamp(1, FPS_MAX) as u8;
    let bitrate_kbps = q.bitrate_kbps.unwrap_or(DEFAULT_BITRATE_KBPS).clamp(100, 100_000);
    let max_short = requested_size(q.width, q.height).map_or(0, |(_, h)| h.min(u32::from(u16::MAX)) as u16);
    let o = Options {
        fps,
        bitrate_kbps,
        max_short,
        adaptive: true,
        codec: CodecPreference::H264,
        draw_cursor: false,
        audio,
        route: RoutePolicy::Auto,
        // 连着改画质时不动（见 apply_settings），连接时由 options 定
        clipboard: false,
    };
    (o, bitrate_kbps)
}

// ---------------------------------------------------------------- 键盘鼠标

/// 按键名：W3C `KeyboardEvent.code` 都是字母数字，长度有限。别的丢掉
fn key_code_ok(code: &str) -> bool {
    !code.is_empty() && code.len() <= KEY_CODE_MAX && code.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// 远程画面上的像素坐标换成 0～1 的比例（取像素中心）；不是有限数时为 None
fn norm(v: f64, size: u32) -> Option<f32> {
    (v.is_finite() && size > 0).then(|| ((v + 0.5) / f64::from(size)).clamp(0.0, 1.0) as f32)
}

fn wheel_steps(v: f64) -> Option<i16> {
    v.is_finite().then(|| v.round().clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16)
}

fn move_to(x: f64, y: f64, size: (u32, u32), out: &mut Vec<Input>) {
    if let (Some(x), Some(y)) = (norm(x, size.0), norm(y, size.1)) {
        out.push(Input::MouseMove { x, y, stream: 0 });
    }
}

/// 界面的一个输入事件换成 airhand 的。`size` 是远程画面的大小（界面坐标的参考平面）
pub fn convert_input(event: InputEvent, size: (u32, u32), out: &mut Vec<Input>) {
    match event {
        InputEvent::Key { code, down } => {
            if key_code_ok(&code) {
                out.push(Input::Key { code, down });
            }
        }
        InputEvent::Move { x, y } => move_to(x, y, size, out),
        InputEvent::Button { button, down, x, y } => {
            let button = match button {
                0 => MouseButton::Left,
                1 => MouseButton::Middle,
                2 => MouseButton::Right,
                3 => MouseButton::Back,
                4 => MouseButton::Forward,
                _ => return,
            };
            move_to(x, y, size, out);
            out.push(Input::MouseButton { button, down });
        }
        InputEvent::Wheel { dx, dy, x, y } => {
            let (Some(dx), Some(dy)) = (wheel_steps(dx), wheel_steps(dy)) else { return };
            if dx == 0 && dy == 0 {
                return;
            }
            move_to(x, y, size, out);
            // 界面同 WheelEvent（正数向右、向下）；airhand 的纵向正数向上（它自己的界面也是对 deltaY 取反），横向正数向右
            out.push(Input::Wheel { dx, dy: dy.saturating_neg() });
        }
        // 锁定键：airhand 没有同步锁定键状态的消息，按一下去对齐又可能弄反，不处理
        InputEvent::Sync {} => {}
        InputEvent::ReleaseAll => out.push(Input::ReleaseAll),
        // 相对移动：对方藏起指针时用。指针锁定这一步还没做（docs/todo.md），界面现在不发
        InputEvent::MoveBy { dx, dy } => {
            let int = |v: f64| v.is_finite().then(|| v.round().clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32);
            if let (Some(dx), Some(dy)) = (int(dx), int(dy))
                && (dx != 0 || dy != 0)
            {
                out.push(Input::MouseDelta { dx, dy });
            }
        }
    }
}

fn tap(code: &str, out: &mut Vec<Input>) {
    out.push(Input::Key { code: code.into(), down: true });
    out.push(Input::Key { code: code.into(), down: false });
}

/// 「以键盘方式输入剪贴板文字」：换行按 Enter、制表符按 Tab（同远程桌面），其余按 Unicode 字符直接输入
pub fn text_input(text: &str) -> Vec<Input> {
    let mut out = Vec::new();
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut Vec<Input>| {
        if !run.is_empty() {
            out.push(Input::Text { text: std::mem::take(run) });
        }
    };
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' | '\n' => {
                if c == '\r' && chars.peek() == Some(&'\n') {
                    chars.next();
                }
                flush(&mut run, &mut out);
                tap("Enter", &mut out);
            }
            '\t' => {
                flush(&mut run, &mut out);
                tap("Tab", &mut out);
            }
            c if c.is_control() => {}
            c => run.push(c),
        }
    }
    flush(&mut run, &mut out);
    out
}

/// 断开时锁定那台电脑：松开所有键后按 Win+L。【待实测】airhand 用 SendInput 注入，Windows 可能不响应注入的 Win+L
fn lock_keys() -> Vec<Input> {
    let key = |code: &str, down| Input::Key { code: code.into(), down };
    vec![Input::ReleaseAll, key("MetaLeft", true), key("KeyL", true), key("KeyL", false), key("MetaLeft", false)]
}

/// 本机复制的文字发给 Windows：换行统一成 `\r\n`（Windows 的习惯，和远程桌面一样）
fn windows_newlines(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 16);
    let mut prev = '\0';
    for c in text.chars() {
        if c == '\n' && prev != '\r' {
            out.push('\r');
        }
        out.push(c);
        prev = c;
    }
    out
}

// ---------------------------------------------------------------- 指针

/// 远程指针的状态：形状按槽位缓存（同一个会话里对方只发一次形状，之后只说用第几个槽位），可见性跟着最新的包
pub struct CursorState {
    slots: Vec<Option<CursorImage>>,
    visibility: Option<CursorVisibility>,
    slot: Option<u8>,
    /// 当前槽位的形状换过几次（同一个槽位换了新形状也要重发）
    generation: u64,
}

impl Default for CursorState {
    fn default() -> Self {
        Self { slots: vec![None; usize::from(airhand_ctl::packet::CURSOR_SLOTS)], visibility: None, slot: None, generation: 0 }
    }
}

/// 推给界面的指针「是哪一个」：没变就不推
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PointerKey {
    visibility: Option<CursorVisibility>,
    slot: Option<u8>,
    generation: u64,
    /// 缩放（千分之）
    scale: u32,
}

impl CursorState {
    pub fn update(&mut self, u: CursorUpdate) {
        self.visibility = Some(u.visibility);
        match u.shape {
            CursorShape::Unchanged => {}
            CursorShape::Cached { slot } => {
                if usize::from(slot) < self.slots.len() {
                    self.slot = Some(slot);
                }
            }
            CursorShape::New { slot, image } => {
                if let Some(s) = self.slots.get_mut(usize::from(slot)) {
                    *s = Some(image);
                    self.slot = Some(slot);
                    self.generation += 1;
                }
            }
        }
    }

    fn key(&self, scale: f64) -> PointerKey {
        PointerKey { visibility: self.visibility, slot: self.slot, generation: self.generation, scale: (scale * 1000.0).round() as u32 }
    }

    /// 现在的指针；还没收到过指针包时为 None（界面用默认箭头）
    pub fn pointer(&self, scale: f64) -> Option<Pointer> {
        Some(match self.visibility? {
            CursorVisibility::Hidden => Pointer::Hidden,
            CursorVisibility::InFrame => Pointer::InFrame,
            CursorVisibility::Shown => match self.slot.and_then(|s| self.slots.get(usize::from(s))?.as_ref()) {
                Some(img) => Pointer::Bitmap {
                    w: u32::from(img.width),
                    h: u32::from(img.height),
                    hot_x: u32::from(img.hot_x),
                    hot_y: u32::from(img.hot_y),
                    rgba: STANDARD.encode(&img.rgba),
                    scale,
                },
                None => Pointer::Default,
            },
        })
    }
}

/// 视频一个像素对应指针图像几个像素：视频按短边上限缩小时小于 1。不知道显示器大小时按 1；限在 0.05～4
pub fn pointer_scale(video_height: u32, display_height: Option<u32>) -> f64 {
    match display_height {
        Some(d) if d > 0 && video_height > 0 => {
            let s = f64::from(video_height) / f64::from(d);
            ((s * 1000.0).round() / 1000.0).clamp(0.05, 4.0)
        }
        _ => 1.0,
    }
}

// ---------------------------------------------------------------- 结束、报错的文字

/// 会话结束 → 界面的 exit。`closing`：是本机断开的
pub fn exit_of(problem: &Problem, retry: bool, closing: bool) -> Exit {
    if closing {
        return Exit { kind: ExitKind::Closed, message: None, retry: false };
    }
    let retry = retry && !problem.is_final();
    let (kind, message) = match problem {
        Problem::HostEnded => (ExitKind::Host, Some("远程计算机已结束会话")),
        Problem::HostUnresponsive => (ExitKind::Network, Some("远程计算机长时间无响应")),
        Problem::ServerLost { .. } | Problem::ServerUnreachable { .. } | Problem::ServerTimeout => (ExitKind::Network, Some("与远程计算机的连接已断开")),
        Problem::HostOffline => (ExitKind::Network, Some("远程计算机已离线")),
        Problem::Kicked => (ExitKind::Host, Some("远程计算机上的用户已断开所有连接")),
        Problem::CodeChanged => (ExitKind::Host, Some("远程计算机上的高性能组件已更改设置")),
        Problem::HostKeyChanged => (ExitKind::Host, Some("远程计算机的身份已改变")),
        _ => (ExitKind::Host, None),
    };
    Exit { kind, message: message.map(str::to_string), retry }
}

/// 写进日志的问题种类。不用 airhand 的原文：里面可能带着中继的地址
pub fn problem_kind(p: &Problem) -> &'static str {
    match p {
        Problem::ServerUnreachable { .. } => "连不上中继",
        Problem::CertMismatch => "中继证书指纹不符",
        Problem::Incompatible { .. } => "与中继的协议版本不一致",
        Problem::ServerLost { .. } => "与中继的连接断开",
        Problem::NotConnected => "还没连上中继",
        Problem::InvalidCode => "控制码格式不对",
        Problem::CodeNotFound => "控制码不存在或对方不在线",
        Problem::RateLimited => "尝试过于频繁",
        Problem::HostBusy => "对方会话数已满",
        Problem::ServerTimeout => "中继没有及时回应",
        Problem::HostOffline => "对方不在线",
        Problem::HostKeyChanged => "对方身份变了",
        Problem::PairingRequired => "对方不认识本机",
        Problem::PairingFailed => "对方拒绝了本机",
        Problem::PairingUnavailable => "对方暂不接受新设备",
        Problem::PeerIncompatible { .. } => "与对方的协议不兼容",
        Problem::TerminalUnavailable | Problem::ApplicationUnavailable | Problem::ExtensionUnavailable => "对方不提供该功能",
        Problem::HostEnded => "对方结束了会话",
        Problem::HostUnresponsive => "对方长时间无响应",
        Problem::Kicked => "对方断开了所有控制端",
        Problem::CodeChanged => "对方更换了控制码",
        Problem::SessionEnded => "会话已结束",
        Problem::NoSession => "会话不存在",
        Problem::NoClipboardText => "本机剪贴板没有文字",
        Problem::Failed { .. } => "其他错误",
    }
}

pub fn error_kind(e: &airhand_ctl::Error) -> &'static str {
    match e {
        airhand_ctl::Error::Config(_) => "配置不正确",
        airhand_ctl::Error::Timeout => "等中继超时",
        airhand_ctl::Error::Problem(p) => problem_kind(p),
    }
}

fn file_error(e: FileFailure) -> FileErrorReason {
    match e {
        FileFailure::NotFound => FileErrorReason::NotFound,
        FileFailure::Denied => FileErrorReason::Denied,
        FileFailure::Changed => FileErrorReason::Changed,
        FileFailure::Io => FileErrorReason::Io,
        FileFailure::TooLarge => FileErrorReason::TooLarge,
        FileFailure::Expired => FileErrorReason::Expired,
        FileFailure::Other => FileErrorReason::Other,
    }
}

// ---------------------------------------------------------------- 远程来的图片

/// 把远程复制的图片写进本机剪贴板（真的在 manager.rs，经 `crate::clipboard`；测试里换成假的）
pub trait ImageSink: Send + Sync {
    /// 不阻塞：另起任务写，写完（成功或失败）以后丢掉 `image`（这时才告诉对方放好了），再调 `done(写成了没有)`。
    /// 动手写的那一刻再看一次 `RemoteImage::wanted`：标签可能刚切走、共享可能刚关掉，不要了就不写
    fn write(&self, image: RemoteImage, done: Box<dyn FnOnce(bool) + Send>);
}

// ---------------------------------------------------------------- 收事件

/// 会话事件的落点：在收事件的任务上一条一条处理（测试里直接喂事件）
pub struct Pump {
    core: Arc<Core>,
    link: Arc<dyn Link>,
    shared: Arc<Shared>,
    images: Arc<dyn ImageSink>,
    fps: u32,
    codec: Option<AirCodec>,
    decoder_failed: bool,
    last_keyframe: [Option<Instant>; airhand_ctl::packet::MAX_STREAMS as usize],
    audio_started: bool,
    audio_seq: Option<u32>,
    cursor: CursorState,
    sent_pointer: Option<PointerKey>,
    /// 视频的高度、远程显示器的高度（指针的缩放用）
    video_height: u32,
    display_height: Option<u32>,
}

/// 会话和收事件的任务共用的
#[derive(Default)]
pub struct Shared {
    /// 收到的画面和声音（字节）
    bytes: AtomicU64,
    frames: AtomicU64,
    /// 往返时延（毫秒 × 10），0 表示还不知道
    rtt_x10: AtomicU64,
    /// 本机断开了
    closing: AtomicBool,
    clipboard: AtomicBool,
    /// 现在用的画质（连着改设置时在它上面改）
    options: Mutex<Option<Options>>,
}

impl Shared {
    fn stats(&self) -> LiveStats {
        let rtt = self.rtt_x10.load(Ordering::Relaxed);
        LiveStats {
            bytes: self.bytes.load(Ordering::Relaxed),
            frames: self.frames.load(Ordering::Relaxed),
            rtt: (rtt > 0).then(|| Duration::from_micros(rtt * 100)),
        }
    }
}

impl Pump {
    pub fn new(core: Arc<Core>, link: Arc<dyn Link>, shared: Arc<Shared>, images: Arc<dyn ImageSink>, fps: u32) -> Self {
        Self {
            core,
            link,
            shared,
            images,
            fps,
            codec: None,
            decoder_failed: false,
            last_keyframe: [None; airhand_ctl::packet::MAX_STREAMS as usize],
            audio_started: false,
            audio_seq: None,
            cursor: CursorState::default(),
            sent_pointer: None,
            video_height: 0,
            display_height: None,
        }
    }

    fn keyframe(&mut self, stream: u8) {
        let now = Instant::now();
        let slot = &mut self.last_keyframe[usize::from(stream.min(airhand_ctl::packet::MAX_STREAMS - 1))];
        if slot.is_some_and(|t| now.duration_since(t) < KEYFRAME_GAP) {
            return;
        }
        *slot = Some(now);
        self.link.request_keyframe(stream);
    }

    pub fn handle(&mut self, event: AirEvent) {
        match event {
            AirEvent::Video(v) => {
                self.shared.bytes.fetch_add(v.bitstream().len() as u64, Ordering::Relaxed);
                // 收到就确认，再交给解码器
                self.link.ack(v.stream, v.seq);
                // 只要了一路画面（主显示器）
                if v.stream != 0 || self.decoder_failed {
                    return;
                }
                self.shared.frames.fetch_add(1, Ordering::Relaxed);
                let codec = match v.codec {
                    AirCodec::H264 => Codec::H264,
                    AirCodec::Hevc => Codec::Hevc,
                    other => {
                        log::warn!("[{}] 收到不支持的画面编码 {other}，已丢弃", self.tag());
                        return;
                    }
                };
                if self.codec != Some(v.codec) {
                    self.codec = Some(v.codec);
                    let setup = VideoSetup { codec, width: u32::from(v.width), height: u32::from(v.height), fps: self.fps };
                    if !self.core.on_video_setup(setup) {
                        self.decoder_failed = true;
                        let exit = Exit { kind: ExitKind::Host, message: Some("本机无法解码远程计算机的画面".into()), retry: false };
                        self.core.on_closed("本机无法解码", exit, StreamError::other("本机无法解码远程计算机的画面"), self.shared.stats());
                        self.link.disconnect();
                        return;
                    }
                }
                if u32::from(v.height) != self.video_height {
                    self.video_height = u32::from(v.height);
                    self.push_pointer();
                }
                let (key, seq, stream) = (v.key, v.seq, v.stream);
                if self.core.on_video_frame(v.into_bitstream(), key, seq, Instant::now()) == FrameAction::NeedKeyframe {
                    self.keyframe(stream);
                }
            }
            AirEvent::Audio(p) => {
                self.shared.bytes.fetch_add(p.opus.len() as u64, Ordering::Relaxed);
                if !self.audio_started {
                    self.audio_started = true;
                    self.core.on_audio_setup(AUDIO_SAMPLES_PER_PACKET);
                }
                // 序号跳了：中间丢的补静音（静音之后重新开始的那包不算）
                if let Some(last) = self.audio_seq
                    && !p.start
                {
                    let gap = p.seq.wrapping_sub(last).wrapping_sub(1);
                    if gap > 0 && gap < 1000 {
                        for _ in 0..gap.min(AUDIO_GAP_MAX) {
                            self.core.on_audio_packet(&[]);
                        }
                    }
                }
                self.audio_seq = Some(p.seq);
                self.core.on_audio_packet(&p.opus);
            }
            AirEvent::Cursor(c) => {
                self.cursor.update(c);
                self.push_pointer();
            }
            AirEvent::Clipboard(text) => {
                if self.shared.clipboard.load(Ordering::Relaxed) {
                    log::info!("[{}] 剪贴板：收到远程复制的文字，交给界面", self.tag());
                    self.core.emit(Event::Clipboard(text));
                } else {
                    log::info!("[{}] 剪贴板：收到远程复制的文字，未开启与本机共享剪贴板，丢弃", self.tag());
                }
            }
            AirEvent::ClipboardImage(image) => {
                let (width, height) = (image.width, image.height);
                if !self.shared.clipboard.load(Ordering::Relaxed) {
                    // 丢掉时 airhand-ctl 告诉对方放好了
                    log::info!("[{}] 剪贴板：收到远程复制的图片，未开启与本机共享剪贴板，丢弃", self.tag());
                    return;
                }
                log::info!("[{}] 剪贴板：收到远程复制的图片（{width} × {height}），写进本机剪贴板", self.tag());
                let core = self.core.clone();
                self.images.write(
                    image,
                    Box::new(move |ok| {
                        if ok {
                            core.emit(Event::ClipboardImage { width, height });
                        }
                    }),
                );
            }
            AirEvent::ClipboardFileError { name, reason } => {
                // 文件名不进记录。一次粘贴里可能有很多个文件都失败，逐个记在 debug 级别；界面只提示一次
                log::debug!("[{}] 剪贴板：一个文件传不了（{reason:?}）", self.tag());
                if self.shared.clipboard.load(Ordering::Relaxed) {
                    self.core.emit(Event::ClipboardFileError { name, reason: file_error(reason) });
                }
            }
            AirEvent::Hello { os, version, displays, current, codecs } => {
                log::info!("[{}] 远程计算机：{os}，被控端版本 {version}，{} 个显示器，编码 {codecs:?}", self.tag(), displays.len());
                self.set_displays(displays, current);
            }
            AirEvent::Displays { displays, current } => self.set_displays(displays, current),
            AirEvent::Encoder { stream, codec, name, hardware, width, height } => {
                log::info!("[{}] 第 {stream} 路画面的编码器：{codec} {width} × {height}，{}（{name}）", self.tag(), if hardware { "硬件" } else { "软件" });
            }
            AirEvent::Stats(s) => {
                log::debug!("[{}] 对方的统计：{:.0} 帧/秒，{:.0} kbps，{} × {}", self.tag(), s.fps, s.kbps, s.width, s.height);
                if let Some(rtt) = s.rtt_ms.filter(|r| r.is_finite() && *r >= 0.0) {
                    self.shared.rtt_x10.store(((rtt * 10.0).round() as u64).max(1), Ordering::Relaxed);
                }
            }
            AirEvent::Notice(n) => log::info!("[{}] 远程计算机的提示：{n}", self.tag()),
            AirEvent::Closed { reason, retry } => self.closed(Some((reason, retry))),
            AirEvent::Other(_) => {}
        }
    }

    /// 会话结束（`None`：事件没了，对方没说原因）
    pub fn closed(&mut self, reason: Option<(Problem, bool)>) {
        let closing = self.shared.closing.load(Ordering::SeqCst);
        let (problem, retry) = reason.unwrap_or((Problem::SessionEnded, true));
        let exit = exit_of(&problem, retry, closing);
        let early = if closing {
            StreamError::cancelled()
        } else {
            StreamError::other(exit.message.clone().unwrap_or_else(|| "远程计算机已结束会话".into()))
        };
        let text = format!("{}，可重连 {}", problem_kind(&problem), exit.retry);
        self.core.on_closed(&text, exit, early, self.shared.stats());
    }

    fn tag(&self) -> String {
        self.core.tag()
    }

    fn set_displays(&mut self, displays: Vec<airhand_ctl::Display>, current: u8) {
        let d = displays.iter().find(|d| d.index == current).or_else(|| displays.iter().find(|d| d.primary));
        let h = d.map(|d| d.height).filter(|h| *h > 0);
        if h != self.display_height {
            self.display_height = h;
            self.push_pointer();
        }
    }

    /// 指针变了（形状、可见性、缩放）才推给界面
    fn push_pointer(&mut self) {
        let scale = pointer_scale(self.video_height, self.display_height);
        let key = self.cursor.key(scale);
        if self.sent_pointer == Some(key) {
            return;
        }
        if let Some(p) = self.cursor.pointer(scale) {
            self.sent_pointer = Some(key);
            self.core.emit(Event::Pointer(p));
        }
    }
}

// ---------------------------------------------------------------- 连上以后的一路

pub struct AirSession {
    id: String,
    owner: String,
    core: Arc<Core>,
    link: Arc<dyn Link>,
    shared: Arc<Shared>,
    lock_on_disconnect: bool,
    /// 收事件的任务结束了
    done: tokio::sync::watch::Receiver<bool>,
}

impl AirSession {
    pub fn new(
        id: String,
        owner: String,
        core: Arc<Core>,
        link: Arc<dyn Link>,
        shared: Arc<Shared>,
        lock_on_disconnect: bool,
        done: tokio::sync::watch::Receiver<bool>,
    ) -> Self {
        Self { id, owner, core, link, shared, lock_on_disconnect, done }
    }

    fn closing(&self) -> bool {
        self.shared.closing.load(Ordering::SeqCst)
    }

    /// 标记成本机断开；之前已经标过返回 false
    fn begin_close(&self) -> bool {
        !self.shared.closing.swap(true, Ordering::SeqCst)
    }
}

impl Active for AirSession {
    fn id(&self) -> &str {
        &self.id
    }

    fn owner(&self) -> &str {
        &self.owner
    }

    fn input(&self, events: Vec<serde_json::Value>) {
        if self.closing() {
            return;
        }
        let size = self.core.size();
        let mut out = Vec::new();
        for value in events.into_iter().take(INPUT_MAX) {
            if let Ok(event) = serde_json::from_value::<InputEvent>(value) {
                convert_input(event, size, &mut out);
            }
        }
        self.link.input(out);
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        check_text(text)?;
        if self.closing() || self.core.is_done() {
            return Err("无法输入文字：连接已断开".into());
        }
        self.link.input(text_input(text));
        Ok(())
    }

    fn set_clipboard(&self, text: String) -> Result<(), String> {
        if !self.shared.clipboard.load(Ordering::Relaxed) {
            return Err("未开启与本机共享剪贴板".into());
        }
        if self.closing() || self.core.is_done() {
            return Ok(());
        }
        let text = windows_newlines(&text);
        if text.len() > airhand_ctl::MAX_CLIPBOARD_TEXT {
            log::info!("[{}] 本机复制的文字超过 {} 字节，不同步", self.id, airhand_ctl::MAX_CLIPBOARD_TEXT);
            return Ok(());
        }
        self.link.clipboard(text);
        Ok(())
    }

    fn set_clipboard_image(&self, png: Bytes, width: u32, height: u32) -> Result<(), String> {
        if !self.shared.clipboard.load(Ordering::Relaxed) {
            return Err("未开启与本机共享剪贴板".into());
        }
        if self.closing() || self.core.is_done() {
            return Ok(());
        }
        if !self.link.clipboard_image(png) {
            return Err("图片过大".into());
        }
        log::info!("[{}] 剪贴板：本机复制的图片（{width} × {height}）已交给高性能连接发往远程", self.id);
        Ok(())
    }

    fn set_clipboard_files(&self, paths: Vec<PathBuf>) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async move {
            if !self.shared.clipboard.load(Ordering::Relaxed) {
                return Err("未开启与本机共享剪贴板".into());
            }
            if self.closing() || self.core.is_done() {
                return Ok(());
            }
            let asked = paths.len();
            match tokio::time::timeout(FILES_OFFER_WAIT, self.link.clipboard_files(paths)).await {
                Ok(0) => return Err("文件已不存在，或本机剪贴板又变了".into()),
                Ok(n) if n < asked => log::info!("[{}] 剪贴板：本机复制的文件（{asked} 项）已公告给远程 {n} 项，其余的不在了或重名", self.id),
                Ok(n) => log::info!("[{}] 剪贴板：本机复制的文件（{n} 项）已公告给远程", self.id),
                Err(_) => log::info!("[{}] 剪贴板：读取本机复制的文件（{asked} 项）的信息较慢，读完再公告给远程", self.id),
            }
            Ok(())
        })
    }

    fn clear_clipboard_files(&self) {
        if self.closing() || self.core.is_done() {
            return;
        }
        self.link.clear_clipboard_files();
        log::info!("[{}] 剪贴板：本机剪贴板不再是之前的文件，已撤销公告", self.id);
    }

    fn receive_clipboard_images(&self, on: bool) {
        self.link.clipboard_images(on);
    }

    fn stop_clipboard(&self) {
        // 先关这一层：正排着的、之后来的命令和事件都不再放行
        if self.shared.clipboard.swap(false, Ordering::SeqCst) {
            self.link.stop_clipboard();
            log::info!("[{}] 剪贴板：已关闭与本机共享剪贴板，不再同步，公告过的文件已撤销", self.id);
        }
    }

    fn set_view(&self, rect: ViewRect) {
        let r = Rect { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        self.core.place(r, rect.visible && !self.closing());
    }

    fn apply_settings(&self, settings: serde_json::Value) -> Result<u32, String> {
        let q: SettingsUpdate = serde_json::from_value(settings).map_err(|_| "画质设置不正确".to_string())?;
        if !(1..=10_000).contains(&q.fps) {
            return Err("帧率不正确".into());
        }
        if self.closing() || self.core.is_done() {
            return Err("连接已断开".into());
        }
        let mut current = lock(&self.shared.options);
        let audio = current.as_ref().is_some_and(|o| o.audio);
        let (mut next, bitrate_kbps) = quality(&q, audio);
        next.clipboard = current.as_ref().is_some_and(|o| o.clipboard);
        log::info!(
            "[{}] 连着改画质：{} 帧/秒，码率上限 {bitrate_kbps} kbps，短边上限 {}",
            self.id,
            next.fps,
            if next.max_short == 0 { "不限".to_string() } else { next.max_short.to_string() }
        );
        self.link.settings(&next);
        *current = Some(next);
        Ok(bitrate_kbps)
    }

    fn stats(&self) -> StatsReply {
        let s = self.shared.stats();
        StatsReply {
            bytes: s.bytes,
            frames: self.core.presented(),
            latency_ms: s.rtt.map(|d| d.as_millis().min(u128::from(u32::MAX)) as u32),
        }
    }

    fn close(&self, host_locked: bool) -> BoxFut<'_, ()> {
        Box::pin(async move {
            if !self.begin_close() {
                return;
            }
            if self.lock_on_disconnect && !host_locked {
                self.link.input(lock_keys());
                tokio::time::sleep(LOCK_GRACE).await;
            }
            self.link.disconnect();
            let mut done = self.done.clone();
            let _ = tokio::time::timeout(CLOSE_WAIT, done.wait_for(|d| *d)).await;
            self.core.shutdown();
        })
    }

    fn abandon(&self, host_locked: bool) {
        if !self.begin_close() {
            return;
        }
        if self.lock_on_disconnect && !host_locked {
            self.link.input(lock_keys());
            std::thread::sleep(LOCK_GRACE);
        }
        self.link.disconnect();
        self.core.shutdown();
    }

    fn is_done(&self) -> bool {
        self.core.is_done()
    }
}

/// 连接途中被取消（future 被丢掉）或失败时断开会话
struct DisconnectOnDrop(Option<Arc<dyn Link>>);

impl Drop for DisconnectOnDrop {
    fn drop(&mut self) {
        if let Some(link) = self.0.take() {
            link.disconnect();
        }
    }
}

/// 已连上高性能组件的会话：开始收事件、等第一帧。失败时会话已断开（调用方再 [`Core::shutdown`]）
#[allow(clippy::too_many_arguments)]
pub async fn run(
    session: airhand_ctl::Session,
    core: Arc<Core>,
    opts: &ConnectOpts,
    options: Options,
    bitrate_kbps: u32,
    id: &str,
    owner: &str,
    images: Arc<dyn ImageSink>,
) -> Result<(Arc<AirSession>, ConnectReply), StreamError> {
    log::info!("[{id}] 已连上高性能组件（{}），等待第一帧画面", session.info().host_os);
    core.emit(Event::Waiting(Waiting::FirstFrame));
    let link: Arc<dyn Link> = Arc::new(session.handle());
    let mut guard = DisconnectOnDrop(Some(link.clone()));
    {
        let link = link.clone();
        core.set_keyframe_request(move || link.request_keyframe(0));
    }
    let shared = Arc::new(Shared::default());
    shared.clipboard.store(opts.clipboard, Ordering::Relaxed);
    *lock(&shared.options) = Some(options.clone());
    let (done_tx, done_rx) = tokio::sync::watch::channel(false);
    let mut pump = Pump::new(core.clone(), link.clone(), shared.clone(), images, u32::from(options.fps));
    tokio::spawn(async move {
        let mut session = session;
        let mut closed = false;
        while let Some(e) = session.recv().await {
            closed |= matches!(e, AirEvent::Closed { .. });
            pump.handle(e);
        }
        if !closed {
            pump.closed(None);
        }
        drop(session);
        let _ = done_tx.send(true);
    });
    core.wait_first_frame(FIRST_FRAME_WAIT, StreamError::other("30 秒内未收到远程计算机的画面")).await?;
    guard.0 = None;
    let (width, height) = core.size();
    let reply = ConnectReply { id: id.to_string(), width, height, bitrate_kbps, clipboard: opts.clipboard, remote_display: false };
    let session = Arc::new(AirSession::new(id.to_string(), owner.to_string(), core, link, shared, opts.lock_on_disconnect, done_rx));
    Ok((session, reply))
}

#[cfg(test)]
mod tests;
