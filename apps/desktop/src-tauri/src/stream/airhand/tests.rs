//! 高性能会话（airhand 协议那一头）的测试：显示、发给对方的命令都换成假的，不连真机器。
//! 推给界面的 JSON 字段名在 session/tests.rs 的 `json_field_names_match_the_frontend` 里核对。

use std::sync::atomic::AtomicU32;

use serde_json::json;

use super::*;
use crate::stream::session::Screen;
use crate::stream::video::{EncodedFrame, Submit, VideoEvent};

// ---------------------------------------------------------------- 假的显示和对方

#[derive(Default)]
struct FakeScreen {
    video_starts: AtomicU32,
    submitted: Mutex<Vec<(bool, u32, usize)>>,
    refuse: AtomicBool,
    audio_spf: Mutex<Option<u32>>,
    audio: Mutex<Vec<Option<usize>>>,
    stopped: AtomicU32,
    placed: Mutex<Vec<bool>>,
}

impl Screen for FakeScreen {
    fn start_video(&self, _events: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<(), String> {
        self.video_starts.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn submit(&self, f: EncodedFrame) -> Submit {
        lock(&self.submitted).push((f.keyframe, f.number, f.data.len()));
        if self.refuse.load(Ordering::SeqCst) { Submit::NeedKeyframe } else { Submit::Queued }
    }
    fn start_audio(&self, spf: u32) {
        *lock(&self.audio_spf) = Some(spf);
    }
    fn audio(&self, p: Option<&[u8]>) {
        lock(&self.audio).push(p.map(<[u8]>::len));
    }
    fn presented(&self) -> u64 {
        lock(&self.submitted).len() as u64
    }
    fn place(&self, _rect: Rect, visible: bool) {
        lock(&self.placed).push(visible);
    }
    fn stop(&self) {
        self.stopped.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct FakeLink {
    log: Mutex<Vec<String>>,
    inputs: Mutex<Vec<Input>>,
    clipboard: Mutex<Vec<String>>,
    images: Mutex<Vec<Bytes>>,
    files: Mutex<Vec<Vec<PathBuf>>>,
    /// 公告文件时一直不兑现（很慢的磁盘）
    slow_files: AtomicBool,
    settings: Mutex<Vec<Options>>,
}

impl FakeLink {
    fn log(&self) -> Vec<String> {
        lock(&self.log).clone()
    }
    fn inputs(&self) -> Vec<Input> {
        lock(&self.inputs).clone()
    }
}

impl Link for FakeLink {
    fn ack(&self, stream: u8, seq: u32) {
        lock(&self.log).push(format!("ack {stream} {seq}"));
    }
    fn request_keyframe(&self, stream: u8) {
        lock(&self.log).push(format!("key {stream}"));
    }
    fn input(&self, events: Vec<Input>) {
        lock(&self.inputs).extend(events);
    }
    fn clipboard(&self, text: String) {
        lock(&self.clipboard).push(text);
    }
    fn clipboard_image(&self, png: Bytes) -> bool {
        if png.is_empty() {
            return false;
        }
        lock(&self.images).push(png);
        true
    }
    fn clipboard_files(&self, paths: Vec<PathBuf>) -> BoxFut<'static, usize> {
        if self.slow_files.load(Ordering::SeqCst) {
            return Box::pin(std::future::pending());
        }
        let n = paths.len();
        lock(&self.files).push(paths);
        Box::pin(std::future::ready(n))
    }
    fn clear_clipboard_files(&self) {
        lock(&self.log).push("clear files".into());
    }
    fn clipboard_images(&self, on: bool) {
        lock(&self.log).push(format!("images {on}"));
    }
    fn stop_clipboard(&self) {
        lock(&self.log).push("stop clipboard".into());
    }
    fn settings(&self, options: &Options) {
        lock(&self.settings).push(options.clone());
    }
    fn disconnect(&self) {
        lock(&self.log).push("disconnect".into());
    }
}

/// 假的「写进本机剪贴板」：记下写了什么，按 `fail` 报成功或失败，马上调 done
#[derive(Default)]
struct FakeImages {
    written: Mutex<Vec<(u32, u32, usize)>>,
    fail: AtomicBool,
}

impl ImageSink for FakeImages {
    fn write(&self, image: RemoteImage, done: Box<dyn FnOnce(bool) + Send>) {
        lock(&self.written).push((image.width, image.height, image.png().len()));
        drop(image);
        done(!self.fail.load(Ordering::SeqCst));
    }
}

struct Rig {
    screen: Arc<FakeScreen>,
    link: Arc<FakeLink>,
    images: Arc<FakeImages>,
    core: Arc<Core>,
    shared: Arc<Shared>,
    events: Arc<Mutex<Vec<Event>>>,
    pump: Pump,
}

fn rig() -> Rig {
    let screen = Arc::new(FakeScreen::default());
    let link = Arc::new(FakeLink::default());
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let core = Core::new(screen.clone(), Box::new(move |e| lock(&sink).push(e)));
    let shared = Arc::new(Shared::default());
    let images = Arc::new(FakeImages::default());
    let pump = Pump::new(core.clone(), link.clone(), shared.clone(), images.clone(), 60);
    Rig { screen, link, images, core, shared, events, pump }
}

impl Rig {
    fn events(&self) -> Vec<Event> {
        lock(&self.events).clone()
    }
    fn pointers(&self) -> Vec<Pointer> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                Event::Pointer(p) => Some(p),
                _ => None,
            })
            .collect()
    }
}

/// 媒体包的头（airhand_proto::media 的布局：种类、标志、编码或槽位、头长 24、序号、宽、高、路、采集时间）
fn header(kind: u8, flags: u8, third: u8, seq: u32, w: u16, h: u16, stream: u8) -> Vec<u8> {
    let mut p = vec![kind, flags, third, 24];
    p.extend_from_slice(&seq.to_le_bytes());
    p.extend_from_slice(&w.to_le_bytes());
    p.extend_from_slice(&h.to_le_bytes());
    p.extend_from_slice(&[stream, 0, 0, 0]);
    p.extend_from_slice(&0u64.to_le_bytes());
    p
}

fn packet(p: Vec<u8>) -> AirEvent {
    match airhand_ctl::packet::parse(p).expect("合格的包") {
        airhand_ctl::Packet::Video(v) => AirEvent::Video(v),
        airhand_ctl::Packet::Cursor(c) => AirEvent::Cursor(c),
        airhand_ctl::Packet::Audio(a) => AirEvent::Audio(a),
    }
}

/// 一帧画面（codec 0 是 H.264、1 是 HEVC、2 是 AV1）
fn video(seq: u32, key: bool, codec: u8, stream: u8, w: u16, h: u16) -> AirEvent {
    let mut p = header(1, u8::from(key), codec, seq, w, h, stream);
    p.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88]);
    packet(p)
}

fn audio(seq: u32, start: bool) -> AirEvent {
    let mut p = header(3, u8::from(start), 0, seq, 0, 0, 0);
    p.extend_from_slice(&[0xfc, 1, 2]);
    packet(p)
}

fn cursor_new(slot: u8, w: u16, h: u16) -> AirEvent {
    // 可见 + 新形状
    let mut p = header(2, 1 | 2, slot, 0, w, h, 0);
    p[12..16].copy_from_slice(&[1, 0, 2, 0]);
    p.extend(std::iter::repeat_n(0x80, usize::from(w) * usize::from(h) * 4));
    packet(p)
}

fn cursor_flags(flags: u8, slot: u8) -> AirEvent {
    packet(header(2, flags, slot, 0, 0, 0, 0))
}

fn conn_opts(v: serde_json::Value) -> ConnectOpts {
    let mut base = json!({"host":"pc","credential":"","width":null,"height":null,"fps":60,"bitrateKbps":null,"audio":true,"lockOnDisconnect":false});
    for (k, val) in v.as_object().unwrap() {
        base[k] = val.clone();
    }
    serde_json::from_value(base).unwrap()
}

// ---------------------------------------------------------------- 画质

#[test]
fn quality_settings_map_to_airhand() {
    // 默认：原画的 30 Mbps 上限、不缩小、自动调码率、H.264、指针不画进视频
    let (o, kbps) = options(&conn_opts(json!({})));
    assert_eq!((o.fps, o.bitrate_kbps, o.max_short, kbps), (60, DEFAULT_BITRATE_KBPS, 0, DEFAULT_BITRATE_KBPS));
    assert!(o.adaptive && !o.draw_cursor && o.audio);
    assert_eq!(o.codec, CodecPreference::H264);
    // 剪贴板同步跟「与本机共享剪贴板」走
    assert!(!o.clipboard);
    assert!(options(&conn_opts(json!({"clipboard": true}))).0.clipboard);
    // 帧率超过 120 按 120；码率照给的值，限在 0.1～100 Mbps
    let (o, kbps) = options(&conn_opts(json!({"fps": 240, "bitrateKbps": 150_000, "audio": false})));
    assert_eq!((o.fps, o.bitrate_kbps, kbps, o.audio), (120, 100_000, 100_000, false));
    let (o, _) = options(&conn_opts(json!({"bitrateKbps": 15_000})));
    assert_eq!(o.bitrate_kbps, 15_000);
    // 固定分辨率：高度当短边上限
    let (o, _) = options(&conn_opts(json!({"width": 1920, "height": 1080})));
    assert_eq!(o.max_short, 1080);
    // 只给一项按「与远程显示器相同」
    let (o, _) = options(&conn_opts(json!({"width": 1920})));
    assert_eq!(o.max_short, 0);
}

// ---------------------------------------------------------------- 键盘鼠标

fn conv(e: serde_json::Value, size: (u32, u32)) -> Vec<Input> {
    let mut out = Vec::new();
    convert_input(serde_json::from_value(e).unwrap(), size, &mut out);
    out
}

#[test]
fn input_maps_to_airhand_events() {
    let size = (2000, 1000);
    // 按键名原样发；认不出的写法丢掉
    assert_eq!(conv(json!({"t":"key","code":"KeyA","down":true}), size), vec![Input::Key { code: "KeyA".into(), down: true }]);
    assert_eq!(conv(json!({"t":"key","code":"MetaLeft","down":false}), size), vec![Input::Key { code: "MetaLeft".into(), down: false }]);
    assert!(conv(json!({"t":"key","code":"","down":true}), size).is_empty());
    assert!(conv(json!({"t":"key","code":"Key A","down":true}), size).is_empty());
    assert!(conv(json!({"t":"key","code":"x".repeat(33),"down":true}), size).is_empty());
    // 坐标按画面大小归一，取像素中心，限在 0～1
    assert_eq!(conv(json!({"t":"move","x":999.5,"y":499.5}), size), vec![Input::MouseMove { x: 0.5, y: 0.5, stream: 0 }]);
    assert_eq!(conv(json!({"t":"move","x":-50,"y":5000}), size), vec![Input::MouseMove { x: 0.0, y: 1.0, stream: 0 }]);
    // 画面大小还不知道时不发位置
    assert!(conv(json!({"t":"move","x":1,"y":1}), (0, 0)).is_empty());
    // 鼠标键：先移到那里再按；0 左、1 中、2 右、3 后退、4 前进
    let out = conv(json!({"t":"button","button":2,"down":true,"x":0,"y":0}), size);
    assert_eq!(out[1], Input::MouseButton { button: MouseButton::Right, down: true });
    assert!(matches!(out[0], Input::MouseMove { .. }));
    for (b, want) in [(0, MouseButton::Left), (1, MouseButton::Middle), (3, MouseButton::Back), (4, MouseButton::Forward)] {
        let out = conv(json!({"t":"button","button":b,"down":false,"x":0,"y":0}), size);
        assert_eq!(out[1], Input::MouseButton { button: want, down: false });
    }
    assert!(conv(json!({"t":"button","button":7,"down":true,"x":0,"y":0}), size).is_empty());
    // 滚轮：界面向下为正，airhand 向上为正；横向不变；0 不发
    let out = conv(json!({"t":"wheel","dx":-120,"dy":240,"x":0,"y":0}), size);
    assert_eq!(out[1], Input::Wheel { dx: -120, dy: -240 });
    assert!(conv(json!({"t":"wheel","dx":0,"dy":0,"x":0,"y":0}), size).is_empty());
    let out = conv(json!({"t":"wheel","dx":0,"dy":1e9,"x":0,"y":0}), size);
    assert_eq!(out[1], Input::Wheel { dx: 0, dy: -i16::MAX });
    // 锁定键同步不发；松开所有键用 airhand 自己的；相对移动
    assert!(conv(json!({"t":"sync","caps":true,"num":false,"scroll":false}), size).is_empty());
    assert_eq!(conv(json!({"t":"releaseAll"}), size), vec![Input::ReleaseAll]);
    assert_eq!(conv(json!({"t":"moveBy","dx":3,"dy":-4}), size), vec![Input::MouseDelta { dx: 3, dy: -4 }]);
    assert!(conv(json!({"t":"moveBy","dx":0,"dy":0}), size).is_empty());
}

#[test]
fn typed_text_presses_enter_and_tab() {
    let key = |c: &str, down| Input::Key { code: c.into(), down };
    let text = |t: &str| Input::Text { text: t.into() };
    assert_eq!(
        text_input("你好\r\nb\tc\u{7}\n"),
        vec![text("你好"), key("Enter", true), key("Enter", false), text("b"), key("Tab", true), key("Tab", false), text("c"), key("Enter", true), key("Enter", false)]
    );
    assert!(text_input("").is_empty());
}

#[test]
fn lock_and_newlines() {
    let keys = lock_keys();
    assert_eq!(keys[0], Input::ReleaseAll);
    assert_eq!(keys[1], Input::Key { code: "MetaLeft".into(), down: true });
    assert_eq!(keys[4], Input::Key { code: "MetaLeft".into(), down: false });
    assert_eq!(windows_newlines("a\nb\r\nc\n"), "a\r\nb\r\nc\r\n");
}

// ---------------------------------------------------------------- 指针

#[test]
fn cursor_shapes_are_cached_by_slot() {
    let img = |w: u16| CursorImage { width: w, height: w, hot_x: 1, hot_y: 2, rgba: vec![1; usize::from(w) * usize::from(w) * 4] };
    let mut c = CursorState::default();
    // 还没收到过指针包
    assert_eq!(c.pointer(1.0), None);
    // 显示着但没有形状：默认箭头
    c.update(CursorUpdate { visibility: CursorVisibility::Shown, shape: CursorShape::Unchanged });
    assert_eq!(c.pointer(1.0), Some(Pointer::Default));
    c.update(CursorUpdate { visibility: CursorVisibility::Shown, shape: CursorShape::New { slot: 3, image: img(2) } });
    let Some(Pointer::Bitmap { w, h, hot_x, hot_y, rgba, scale }) = c.pointer(0.5) else { panic!() };
    assert_eq!((w, h, hot_x, hot_y, scale), (2, 2, 1, 2, 0.5));
    assert_eq!(STANDARD.decode(rgba).unwrap(), vec![1; 16]);
    c.update(CursorUpdate { visibility: CursorVisibility::Shown, shape: CursorShape::New { slot: 4, image: img(3) } });
    // 换回缓存里的槽位
    c.update(CursorUpdate { visibility: CursorVisibility::Shown, shape: CursorShape::Cached { slot: 3 } });
    assert!(matches!(c.pointer(1.0), Some(Pointer::Bitmap { w: 2, .. })));
    // 超出槽位的不理
    c.update(CursorUpdate { visibility: CursorVisibility::Shown, shape: CursorShape::Cached { slot: 200 } });
    assert!(matches!(c.pointer(1.0), Some(Pointer::Bitmap { w: 2, .. })));
    // 藏起、画在画面里
    c.update(CursorUpdate { visibility: CursorVisibility::Hidden, shape: CursorShape::Unchanged });
    assert_eq!(c.pointer(1.0), Some(Pointer::Hidden));
    c.update(CursorUpdate { visibility: CursorVisibility::InFrame, shape: CursorShape::Unchanged });
    assert_eq!(c.pointer(1.0), Some(Pointer::InFrame));
}

#[test]
fn pointer_scale_follows_downscaled_video() {
    assert_eq!(pointer_scale(1080, Some(1440)), 0.75);
    assert_eq!(pointer_scale(1440, Some(1440)), 1.0);
    assert_eq!(pointer_scale(1080, None), 1.0);
    assert_eq!(pointer_scale(0, Some(1440)), 1.0);
    assert_eq!(pointer_scale(10, Some(60000)), 0.05);
}

// ---------------------------------------------------------------- 结束、报错

#[test]
fn closed_maps_to_exit() {
    let e = exit_of(&Problem::HostUnresponsive, true, false);
    assert_eq!((e.kind, e.message.as_deref(), e.retry), (ExitKind::Network, Some("远程计算机长时间无响应"), true));
    let e = exit_of(&Problem::ServerLost { detail: "地址".into() }, true, false);
    assert_eq!(e.kind, ExitKind::Network);
    assert!(!e.message.unwrap().contains("地址"), "不带 airhand 的原文");
    let e = exit_of(&Problem::HostEnded, false, false);
    assert_eq!((e.kind, e.retry), (ExitKind::Host, false));
    // 对方说能重连，但这类要使用者决定：不自动重连
    for p in [Problem::Kicked, Problem::HostKeyChanged, Problem::CodeChanged] {
        assert!(!exit_of(&p, true, false).retry, "{p:?}");
    }
    // 本机断开的一律 closed
    let e = exit_of(&Problem::HostEnded, true, true);
    assert_eq!((e.kind, e.message, e.retry), (ExitKind::Closed, None, false));
    // 不认识的不编原因
    assert_eq!(exit_of(&Problem::Failed { detail: "x".into() }, true, false).message, None);
}

#[test]
fn problem_kinds_carry_no_addresses() {
    assert_eq!(problem_kind(&Problem::ServerUnreachable { detail: "10.0.0.1".into() }), "连不上中继");
    assert_eq!(error_kind(&airhand_ctl::Error::Problem(Problem::ServerLost { detail: "10.0.0.1:33895".into() })), "与中继的连接断开");
}

// ---------------------------------------------------------------- 收事件

#[tokio::test]
async fn frames_are_acked_then_decoded() {
    let mut r = rig();
    r.pump.handle(video(1, true, 0, 0, 1920, 1080));
    assert_eq!(r.link.log(), vec!["ack 0 1"]);
    assert_eq!(r.screen.video_starts.load(Ordering::SeqCst), 1);
    assert_eq!(*lock(&r.screen.submitted), vec![(true, 1, 6)]);
    assert_eq!(r.core.size(), (1920, 1080));
    r.core.wait_first_frame(Duration::from_millis(10), StreamError::other("x")).await.unwrap();
    assert!(r.core.is_running());
    // 同一种编码不再重建解码器；别的路确认但不解；AV1 确认但不解
    r.pump.handle(video(2, false, 0, 0, 1920, 1080));
    r.pump.handle(video(9, true, 0, 1, 1920, 1080));
    r.pump.handle(video(3, false, 2, 0, 1920, 1080));
    assert_eq!(r.screen.video_starts.load(Ordering::SeqCst), 1);
    assert_eq!(lock(&r.screen.submitted).len(), 2);
    assert_eq!(r.link.log(), vec!["ack 0 1", "ack 0 2", "ack 1 9", "ack 0 3"]);
    // 换了编码：重建解码器
    r.pump.handle(video(4, true, 1, 0, 1920, 1080));
    assert_eq!(r.screen.video_starts.load(Ordering::SeqCst), 2);
    assert!(r.shared.stats().bytes > 0);
}

#[tokio::test]
async fn keyframe_requests_are_throttled() {
    let mut r = rig();
    r.screen.refuse.store(true, Ordering::SeqCst);
    r.pump.handle(video(1, false, 0, 0, 640, 480));
    r.pump.handle(video(2, false, 0, 0, 640, 480));
    let keys = r.link.log().iter().filter(|l| l.starts_with("key")).count();
    assert_eq!(keys, 1, "{:?}", r.link.log());
    // 先确认再要关键帧
    assert_eq!(r.link.log()[0], "ack 0 1");
    tokio::time::sleep(KEYFRAME_GAP + Duration::from_millis(20)).await;
    r.pump.handle(video(3, false, 0, 0, 640, 480));
    assert_eq!(r.link.log().iter().filter(|l| l.starts_with("key")).count(), 2);
}

#[test]
fn audio_starts_once_and_fills_gaps() {
    let mut r = rig();
    r.pump.handle(audio(10, true));
    r.pump.handle(audio(11, false));
    // 丢了 12、13
    r.pump.handle(audio(14, false));
    // 静音后重新开始：不补
    r.pump.handle(audio(40, true));
    assert_eq!(*lock(&r.screen.audio_spf), Some(960));
    assert_eq!(*lock(&r.screen.audio), vec![Some(3), Some(3), None, None, Some(3), Some(3)]);
}

#[test]
fn pointer_is_pushed_only_when_it_changes() {
    let mut r = rig();
    r.pump.handle(cursor_new(0, 2, 2));
    r.pump.handle(cursor_flags(1, 0));
    assert_eq!(r.pointers().len(), 1, "可见性、形状都没变时不重发");
    let Pointer::Bitmap { w, hot_x, hot_y, scale, .. } = &r.pointers()[0] else { panic!() };
    assert_eq!((*w, *hot_x, *hot_y, *scale), (2, 1, 1, 1.0));
    // 藏起来、换回来
    r.pump.handle(cursor_flags(0, 0));
    r.pump.handle(cursor_flags(1 | 4, 0));
    assert_eq!(r.pointers()[1], Pointer::Hidden);
    assert!(matches!(r.pointers()[2], Pointer::Bitmap { .. }));
    // 画在画面里
    r.pump.handle(cursor_flags(1 | 8, 0));
    assert_eq!(r.pointers()[3], Pointer::InFrame);
    // 视频按短边上限缩小了：指针跟着缩
    r.pump.handle(cursor_flags(1, 0));
    r.pump.handle(AirEvent::Hello {
        os: "windows".into(),
        version: "0.5.1".into(),
        displays: vec![airhand_ctl::Display { index: 0, name: "1".into(), width: 2560, height: 1440, primary: true }],
        current: 0,
        codecs: vec![],
    });
    r.pump.handle(video(1, true, 0, 0, 1920, 1080));
    let Some(Pointer::Bitmap { scale, .. }) = r.pointers().last().cloned() else { panic!() };
    assert_eq!(scale, 0.75);
}

#[test]
fn clipboard_only_when_shared() {
    let mut r = rig();
    r.pump.handle(AirEvent::Clipboard("一".into()));
    assert!(r.events().is_empty());
    r.shared.clipboard.store(true, Ordering::SeqCst);
    r.pump.handle(AirEvent::Clipboard("二".into()));
    assert_eq!(r.events(), vec![Event::Clipboard("二".into())]);
}

/// 远程来的图片：没开共享时丢掉；开了交给写剪贴板的，写成了才告诉界面
#[test]
fn remote_image_written_only_when_shared() {
    let mut r = rig();
    let img = || RemoteImage::detached(3, 2, Bytes::from_static(b"png"));
    r.pump.handle(AirEvent::ClipboardImage(img()));
    assert!(lock(&r.images.written).is_empty());
    r.shared.clipboard.store(true, Ordering::SeqCst);
    r.pump.handle(AirEvent::ClipboardImage(img()));
    assert_eq!(*lock(&r.images.written), vec![(3, 2, 3)]);
    assert_eq!(r.events(), vec![Event::ClipboardImage { width: 3, height: 2 }]);
    // 写失败：不告诉界面
    r.images.fail.store(true, Ordering::SeqCst);
    r.pump.handle(AirEvent::ClipboardImage(img()));
    assert_eq!(lock(&r.images.written).len(), 2);
    assert_eq!(r.events().len(), 1);
}

/// 文件：没开共享时不公告；一项都没有时报错；磁盘很慢时不一直挡着后面的按键；断开以后什么都不做
#[tokio::test(start_paused = true)]
async fn files_are_offered_only_when_shared() {
    let r = rig();
    let (s, _done) = session(&r, false);
    let paths = vec![PathBuf::from("/tmp/a"), PathBuf::from("/tmp/b")];
    assert!(s.set_clipboard_files(paths.clone()).await.is_err());
    assert!(lock(&r.link.files).is_empty());
    r.shared.clipboard.store(true, Ordering::SeqCst);
    s.set_clipboard_files(paths.clone()).await.unwrap();
    assert_eq!(*lock(&r.link.files), vec![paths.clone()]);
    assert!(s.set_clipboard_files(Vec::new()).await.is_err());
    s.clear_clipboard_files();
    assert_eq!(r.link.log(), vec!["clear files"]);
    r.link.slow_files.store(true, Ordering::SeqCst);
    let begin = tokio::time::Instant::now();
    s.set_clipboard_files(paths.clone()).await.unwrap();
    assert_eq!(begin.elapsed(), FILES_OFFER_WAIT);
    r.link.slow_files.store(false, Ordering::SeqCst);
    s.abandon(false);
    lock(&r.link.files).clear();
    s.set_clipboard_files(paths).await.unwrap();
    s.clear_clipboard_files();
    assert!(lock(&r.link.files).is_empty());
    assert_eq!(r.link.log(), vec!["clear files", "disconnect"]);
}

/// 关掉「与本机共享剪贴板」：连接那一头停掉一次；之后本机的不发、远程的不收，文件出错也不提示
#[tokio::test]
async fn stopping_the_clipboard_takes_effect_at_once() {
    let mut r = rig();
    r.shared.clipboard.store(true, Ordering::SeqCst);
    let (s, _done) = session(&r, false);
    s.receive_clipboard_images(true);
    s.receive_clipboard_images(false);
    s.stop_clipboard();
    s.stop_clipboard();
    assert_eq!(r.link.log(), vec!["images true", "images false", "stop clipboard"]);
    assert!(s.set_clipboard("a".into()).is_err());
    assert!(s.set_clipboard_image(Bytes::from_static(b"png"), 1, 1).is_err());
    assert!(s.set_clipboard_files(vec![PathBuf::from("/tmp/a")]).await.is_err());
    assert!(lock(&r.link.clipboard).is_empty() && lock(&r.link.images).is_empty() && lock(&r.link.files).is_empty());
    r.pump.handle(AirEvent::Clipboard("一".into()));
    r.pump.handle(AirEvent::ClipboardImage(RemoteImage::detached(3, 2, Bytes::from_static(b"png"))));
    r.pump.handle(AirEvent::ClipboardFileError { name: "a.txt".into(), reason: FileFailure::Expired });
    assert!(lock(&r.images.written).is_empty());
    assert!(r.events().is_empty());
}

/// 文件传不了：交给界面提示，只在开了共享时
#[test]
fn file_errors_reach_the_ui() {
    let mut r = rig();
    let failed = || AirEvent::ClipboardFileError { name: "a.txt".into(), reason: FileFailure::Denied };
    r.pump.handle(failed());
    assert!(r.events().is_empty());
    r.shared.clipboard.store(true, Ordering::SeqCst);
    r.pump.handle(failed());
    assert_eq!(r.events(), vec![Event::ClipboardFileError { name: "a.txt".into(), reason: FileErrorReason::Denied }]);
}

#[tokio::test]
async fn closing_before_first_frame_fails_the_connect() {
    let mut r = rig();
    r.pump.handle(AirEvent::Closed { reason: Problem::HostEnded, retry: false });
    let e = r.core.wait_first_frame(Duration::from_secs(1), StreamError::other("超时")).await.unwrap_err();
    assert_eq!(e.message, "远程计算机已结束会话");
    // 连接途中结束不报 exit
    assert!(r.events().iter().all(|e| !matches!(e, Event::Exit(_))));
    assert!(r.screen.stopped.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn no_first_frame_times_out() {
    let r = rig();
    let e = r.core.wait_first_frame(Duration::from_millis(20), StreamError::other("30 秒内未收到远程计算机的画面")).await.unwrap_err();
    assert_eq!(e.message, "30 秒内未收到远程计算机的画面");
}

#[tokio::test]
async fn exit_after_connected_is_reported_once() {
    let mut r = rig();
    r.pump.handle(video(1, true, 0, 0, 800, 600));
    r.core.wait_first_frame(Duration::from_millis(10), StreamError::other("x")).await.unwrap();
    r.pump.handle(AirEvent::Closed { reason: Problem::HostUnresponsive, retry: true });
    // 收事件的任务结束时还会再报一次「没有原因」：只算第一次
    r.pump.closed(None);
    let exits: Vec<Event> = r.events().into_iter().filter(|e| matches!(e, Event::Exit(_))).collect();
    assert_eq!(exits, vec![Event::Exit(Exit { kind: ExitKind::Network, message: Some("远程计算机长时间无响应".into()), retry: true })]);
    // 结束以后不再推指针
    r.pump.handle(cursor_new(0, 1, 1));
    assert!(r.pointers().is_empty());
}

// ---------------------------------------------------------------- 会话

fn session(r: &Rig, lock_on_disconnect: bool) -> (AirSession, tokio::sync::watch::Sender<bool>) {
    let (tx, rx) = tokio::sync::watch::channel(false);
    let s = AirSession::new("h1".into(), "main".into(), r.core.clone(), r.link.clone(), r.shared.clone(), lock_on_disconnect, rx);
    (s, tx)
}

#[tokio::test]
async fn session_sends_input_text_and_clipboard() {
    let mut r = rig();
    r.pump.handle(video(1, true, 0, 0, 1000, 500));
    let (s, _done) = session(&r, false);
    s.input(vec![json!({"t":"move","x":499.5,"y":249.5}), json!({"t":"bogus"}), json!({"t":"key","code":"KeyA","down":true})]);
    assert_eq!(r.link.inputs(), vec![Input::MouseMove { x: 0.5, y: 0.5, stream: 0 }, Input::Key { code: "KeyA".into(), down: true }]);
    // 文字的限制同远程桌面
    assert!(s.type_text("").is_err());
    assert!(s.type_text(&"字".repeat(1001)).is_err());
    s.type_text("ok").unwrap();
    assert_eq!(r.link.inputs().last(), Some(&Input::Text { text: "ok".into() }));
    // 没开共享文字时不发
    assert!(s.set_clipboard_image(Bytes::from_static(b"png"), 1, 1).is_err());
    assert!(s.set_clipboard("a".into()).is_err());
    r.shared.clipboard.store(true, Ordering::SeqCst);
    s.set_clipboard("a\nb".into()).unwrap();
    assert_eq!(*lock(&r.link.clipboard), vec!["a\r\nb".to_string()]);
    // 图片：交给连接；连接不收（超限）时报错
    s.set_clipboard_image(Bytes::from_static(b"png"), 1, 1).unwrap();
    assert_eq!(*lock(&r.link.images), vec![Bytes::from_static(b"png")]);
    assert!(s.set_clipboard_image(Bytes::new(), 1, 1).is_err());
    // 统计：收到的字节、上屏帧数
    let st = s.stats();
    assert_eq!((st.frames, st.latency_ms), (1, None));
    r.pump.handle(AirEvent::Stats(airhand_ctl::Stats {
        fps: 60.0,
        kbps: 1.0,
        rtt_ms: Some(16.4),
        jitter_ms: None,
        stall_pct: 0.0,
        width: 1000,
        height: 500,
        frames: 1,
        direct: true,
        route: String::new(),
        relay_ms: None,
        direct_ms: None,
    }));
    assert_eq!(s.stats().latency_ms, Some(16));
    // 摆放视频
    s.set_view(ViewRect { x: 0.0, y: 0.0, width: 10.0, height: 10.0, visible: true });
    assert_eq!(*lock(&r.screen.placed), vec![true]);
}

#[tokio::test]
async fn close_locks_then_disconnects_once() {
    let r = rig();
    let (s, done) = session(&r, true);
    let closing = s.close(false);
    // 收事件的任务在断开后结束
    let _ = done.send(true);
    closing.await;
    assert_eq!(r.link.inputs(), lock_keys());
    assert_eq!(r.link.log(), vec!["disconnect"]);
    assert!(r.screen.stopped.load(Ordering::SeqCst) >= 1);
    // 再关一次、关了以后的输入：都不做
    s.close(false).await;
    s.abandon(false);
    s.input(vec![json!({"t":"releaseAll"})]);
    assert_eq!(r.link.log(), vec!["disconnect"]);
    assert_eq!(r.link.inputs().len(), lock_keys().len());
    assert!(s.type_text("x").is_err());
}

/// 被控端已经答应自己锁屏：断开、应用退出都不再发 Win+L；设的是不锁时，不管被控端接没接手都不发
#[tokio::test]
async fn no_lock_keys_when_the_host_takes_over() {
    for (lock, host_locked, keys) in [(true, true, false), (true, false, true), (false, false, false), (false, true, false)] {
        for quit in [false, true] {
            let r = rig();
            let (s, done) = session(&r, lock);
            let _ = done.send(true);
            if quit {
                s.abandon(host_locked);
            } else {
                s.close(host_locked).await;
            }
            let sent = r.link.inputs();
            assert_eq!(sent, if keys { lock_keys() } else { Vec::new() }, "设置 {lock}，被控端接手 {host_locked}，退出应用 {quit}");
            assert_eq!(r.link.log(), vec!["disconnect"]);
        }
    }
}

#[tokio::test]
async fn local_close_reports_closed() {
    let mut r = rig();
    r.pump.handle(video(1, true, 0, 0, 800, 600));
    r.core.wait_first_frame(Duration::from_millis(10), StreamError::other("x")).await.unwrap();
    let (s, _done) = session(&r, false);
    s.abandon(false);
    r.pump.handle(AirEvent::Closed { reason: Problem::SessionEnded, retry: false });
    assert!(r.events().contains(&Event::Exit(Exit { kind: ExitKind::Closed, message: None, retry: false })));
}

// ---------------------------------------------------------------- 连着改设置

#[tokio::test]
async fn settings_change_without_reconnecting() {
    let r = rig();
    let (o, _) = options(&conn_opts(json!({"clipboard": true})));
    *lock(&r.shared.options) = Some(o);
    let (s, _done) = session(&r, false);
    // 固定 1080：高度当短边上限；帧率超过 120 按 120；声音沿用连接时的
    let kbps = s.apply_settings(json!({"width":1920,"height":1080,"fps":240,"bitrateKbps":15000})).unwrap();
    assert_eq!(kbps, 15_000);
    let sent = lock(&r.link.settings).clone();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].fps, sent[0].bitrate_kbps, sent[0].max_short, sent[0].audio, sent[0].draw_cursor), (120, 15_000, 1080, true, false));
    // 剪贴板开关也沿用连接时的
    assert!(lock(&r.shared.options).as_ref().unwrap().clipboard);
    // 与远程显示器相同、默认码率
    assert_eq!(s.apply_settings(json!({"width":null,"height":null,"fps":60,"bitrateKbps":null})).unwrap(), DEFAULT_BITRATE_KBPS);
    assert_eq!(lock(&r.link.settings)[1].max_short, 0);
    // 写错的、断开以后的不发
    assert!(s.apply_settings(json!({"fps":"x"})).is_err());
    assert!(s.apply_settings(json!({"fps":0,"bitrateKbps":null})).is_err());
    s.abandon(false);
    assert!(s.apply_settings(json!({"fps":60,"bitrateKbps":null})).is_err());
    assert_eq!(lock(&r.link.settings).len(), 2);
}
