//! 会话公共部分的测试：显示换成假的（session.rs 的接口），不连真机器。收事件、发命令那一头在 airhand/tests.rs。
//! 界面读的 JSON 字段名逐个核对（docs/handbook/quality.md「什么必须有测试」）。

use std::sync::atomic::AtomicU64;

use serde_json::json;

use super::*;

// ---------------------------------------------------------------- 假的显示

type DecoderEvents = Box<dyn Fn(VideoEvent) + Send + Sync>;

#[derive(Default)]
struct FakeScreen {
    submitted: AtomicU64,
    stopped: AtomicU64,
    /// submit 返回「要关键帧」
    refuse: AtomicBool,
    events: Mutex<Option<DecoderEvents>>,
}

impl Screen for FakeScreen {
    fn start_video(&self, events: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<(), String> {
        *lock(&self.events) = Some(events);
        Ok(())
    }
    fn submit(&self, _frame: EncodedFrame) -> Submit {
        self.submitted.fetch_add(1, Ordering::SeqCst);
        if self.refuse.load(Ordering::SeqCst) { Submit::NeedKeyframe } else { Submit::Queued }
    }
    fn start_audio(&self, _spf: u32) {}
    fn audio(&self, _packet: Option<&[u8]>) {}
    fn presented(&self) -> u64 {
        self.submitted.load(Ordering::SeqCst)
    }
    fn place(&self, _rect: Rect, _visible: bool) {}
    fn stop(&self) {
        self.stopped.fetch_add(1, Ordering::SeqCst);
        lock(&self.events).take();
    }
}

struct Harness {
    screen: Arc<FakeScreen>,
    core: Arc<Core>,
    events: Arc<Mutex<Vec<Event>>>,
}

fn harness() -> Harness {
    let screen = Arc::new(FakeScreen::default());
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let core = Core::new(screen.clone(), Box::new(move |e| lock(&sink).push(e)));
    Harness { screen, core, events }
}

impl Harness {
    fn events(&self) -> Vec<Event> {
        lock(&self.events).clone()
    }
    fn exits(&self) -> Vec<Exit> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                Event::Exit(x) => Some(x),
                _ => None,
            })
            .collect()
    }
    fn setup(&self) {
        assert!(self.core.on_video_setup(VideoSetup { codec: Codec::H264, width: 2560, height: 1440, fps: 60 }));
    }
}

fn exit(kind: ExitKind) -> Exit {
    Exit { kind, message: Some("说明".into()), retry: true }
}

// ---------------------------------------------------------------- 连接、收尾

#[tokio::test]
async fn first_frame_connects_and_exit_is_reported_once() {
    let h = harness();
    h.setup();
    assert_eq!(h.core.on_video_frame(vec![1], true, 1, Instant::now()), FrameAction::Ok);
    h.core.wait_first_frame(Duration::from_secs(1), StreamError::other("超时")).await.unwrap();
    assert!(h.core.is_running());
    let finished = Arc::new(AtomicBool::new(false));
    let f = finished.clone();
    h.core.on_finished(move || f.store(true, Ordering::SeqCst));
    h.core.on_closed("对方结束", exit(ExitKind::Host), StreamError::other("x"), LiveStats::default());
    h.core.on_closed("又一次", exit(ExitKind::Network), StreamError::other("x"), LiveStats::default());
    assert_eq!(h.exits(), vec![exit(ExitKind::Host)]);
    assert!(finished.load(Ordering::SeqCst));
    assert!(h.core.is_done());
    assert_eq!(h.screen.stopped.load(Ordering::SeqCst), 1);
    // 结束以后的事件不推
    h.core.emit(Event::Clipboard("x".into()));
    assert_eq!(h.events().len(), 1);
}

#[tokio::test]
async fn ending_before_the_first_frame_fails_the_connect_without_exit() {
    let h = harness();
    h.core.on_closed("对方结束", exit(ExitKind::Host), StreamError::other("远程计算机已结束会话"), LiveStats::default());
    let e = h.core.wait_first_frame(Duration::from_secs(1), StreamError::other("超时")).await.unwrap_err();
    assert_eq!(e.message, "远程计算机已结束会话");
    assert!(h.exits().is_empty());
}

#[tokio::test(start_paused = true)]
async fn no_frame_times_out() {
    let h = harness();
    let e = h.core.wait_first_frame(Duration::from_secs(30), StreamError::other("30 秒内未收到远程计算机的画面")).await.unwrap_err();
    assert_eq!(e.message, "30 秒内未收到远程计算机的画面");
    assert!(!h.core.is_running());
}

#[tokio::test]
async fn decoder_events_request_keyframes_and_report_size() {
    let h = harness();
    let asked = Arc::new(AtomicU64::new(0));
    let a = asked.clone();
    h.core.set_keyframe_request(move || {
        a.fetch_add(1, Ordering::SeqCst);
    });
    h.setup();
    h.core.on_video_frame(vec![1], true, 1, Instant::now());
    h.core.wait_first_frame(Duration::from_secs(1), StreamError::other("超时")).await.unwrap();
    let events = lock(&h.screen.events).take().unwrap();
    events(VideoEvent::NeedKeyframe);
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    // 下一帧也回「要关键帧」，交给调用方再请求一次（它自己限频）
    assert_eq!(h.core.on_video_frame(vec![1], false, 2, Instant::now()), FrameAction::NeedKeyframe);
    assert_eq!(h.core.on_video_frame(vec![1], false, 3, Instant::now()), FrameAction::Ok);
    h.screen.refuse.store(true, Ordering::SeqCst);
    assert_eq!(h.core.on_video_frame(vec![1], false, 4, Instant::now()), FrameAction::NeedKeyframe);
    // 超过上限的帧不交给解码器
    h.screen.refuse.store(false, Ordering::SeqCst);
    assert_eq!(h.core.on_video_frame(vec![0; MAX_FRAME_BYTES + 1], false, 5, Instant::now()), FrameAction::NeedKeyframe);
    // 尺寸变了才报
    events(VideoEvent::Resized { width: 2560, height: 1440 });
    events(VideoEvent::Resized { width: 1920, height: 1080 });
    let resized: Vec<_> = h.events().into_iter().filter(|e| matches!(e, Event::Resized { .. })).collect();
    assert_eq!(resized, vec![Event::Resized { width: 1920, height: 1080 }]);
    assert_eq!(h.core.size(), (1920, 1080));
    assert_eq!(h.core.codec_name(), "H.264");
    assert_eq!(h.core.fps(), 60);
}

// ---------------------------------------------------------------- 画面大小、文字

#[test]
fn requested_size_is_even_and_clamped() {
    assert_eq!(requested_size(Some(1920.0), Some(1080.0)), Some((1920, 1080)));
    assert_eq!(requested_size(Some(1921.0), Some(1081.4)), Some((1920, 1080)), "取偶数");
    assert_eq!(requested_size(Some(1279.6), Some(719.5)), Some((1280, 720)), "先四舍五入");
    assert_eq!(requested_size(Some(100.0), Some(20_000.0)), Some((320, 8192)), "每边限在 320～8192");
    assert_eq!(requested_size(Some(8191.0), Some(321.0)), Some((8190, 320)));
    assert_eq!(requested_size(None, None), None, "都为 null：和远程显示器一样大");
    assert_eq!(requested_size(Some(1920.0), None), None, "缺一项当作没给");
    assert_eq!(requested_size(Some(0.0), Some(1080.0)), None);
    assert_eq!(requested_size(Some(-1920.0), Some(1080.0)), None);
    assert_eq!(requested_size(Some(f64::NAN), Some(1080.0)), None);
    assert_eq!(requested_size(Some(f64::INFINITY), Some(1080.0)), None);
}

#[test]
fn typed_text_is_limited() {
    assert_eq!(check_text(""), Err("剪贴板中没有文字".into()));
    assert_eq!(check_text(&"字".repeat(1001)), Err("剪贴板文字超过 1000 个字符，未输入".into()));
    assert_eq!(check_text(&"字".repeat(1000)), Ok(()));
}

// ---------------------------------------------------------------- 界面读的 JSON 字段名

#[test]
fn json_field_names_match_the_frontend() {
    let reply = serde_json::to_value(ConnectReply { id: "h1".into(), width: 2560, height: 1440, bitrate_kbps: 30_000, clipboard: false, remote_display: true }).unwrap();
    assert_eq!(reply, json!({"id":"h1","width":2560,"height":1440,"bitrateKbps":30000,"clipboard":false,"remoteDisplay":true}));

    for (reason, text) in [
        (Reason::Unreachable, "unreachable"),
        (Reason::Busy, "busy"),
        (Reason::Revoked, "revoked"),
        (Reason::HostChanged, "hostChanged"),
        (Reason::Other, "other"),
    ] {
        let v = serde_json::to_value(StreamError::new(reason, "说明")).unwrap();
        assert_eq!(v, json!({"reason": text, "message": "说明"}));
    }
    let mut e = StreamError::new(Reason::Mismatch, "说明");
    e.versions = Some(Versions { host: Some("0.1.0".into()), ours: "0.2.0".into() });
    assert_eq!(serde_json::to_value(e).unwrap(), json!({"reason":"mismatch","message":"说明","versions":{"host":"0.1.0","ours":"0.2.0"}}));

    assert_eq!(serde_json::to_value(Event::Resized { width: 1, height: 2 }).unwrap(), json!({"resized":{"width":1,"height":2}}));
    for (kind, text) in [(ExitKind::Closed, "closed"), (ExitKind::Host, "host"), (ExitKind::Network, "network")] {
        assert_eq!(
            serde_json::to_value(Event::Exit(Exit { kind, message: None, retry: true })).unwrap(),
            json!({"exit":{"kind":text,"message":null,"retry":true}})
        );
    }
    // 指针、剪贴板、等第一帧（types.ts 的 StreamPointer、StreamWaiting，tauri-backend.ts 的 StreamEvent）
    for (p, v) in [
        (Pointer::Default, json!({"kind":"default"})),
        (Pointer::Hidden, json!({"kind":"hidden"})),
        (Pointer::InFrame, json!({"kind":"inFrame"})),
        (
            Pointer::Bitmap { w: 1, h: 2, hot_x: 0, hot_y: 1, rgba: "AAAA".into(), scale: 0.75 },
            json!({"kind":"bitmap","w":1,"h":2,"hotX":0,"hotY":1,"rgba":"AAAA","scale":0.75}),
        ),
    ] {
        assert_eq!(serde_json::to_value(Event::Pointer(p)).unwrap(), json!({ "pointer": v }));
    }
    assert_eq!(serde_json::to_value(Event::Clipboard("好".into())).unwrap(), json!({"clipboard":"好"}));
    assert_eq!(
        serde_json::to_value(Event::ClipboardImage { width: 3, height: 4 }).unwrap(),
        json!({"clipboardImage":{"width":3,"height":4}})
    );
    for (reason, text) in [
        (FileErrorReason::NotFound, "notFound"),
        (FileErrorReason::Denied, "denied"),
        (FileErrorReason::Changed, "changed"),
        (FileErrorReason::Io, "io"),
        (FileErrorReason::TooLarge, "tooLarge"),
        (FileErrorReason::Expired, "expired"),
        (FileErrorReason::Other, "other"),
    ] {
        assert_eq!(
            serde_json::to_value(Event::ClipboardFileError { name: "a.txt".into(), reason }).unwrap(),
            json!({"clipboardFileError":{"name":"a.txt","reason":text}})
        );
    }
    assert_eq!(serde_json::to_value(Event::ClipboardFiles(true)).unwrap(), json!({"clipboardFiles":true}));
    assert_eq!(serde_json::to_value(Event::Waiting(Waiting::FirstFrame)).unwrap(), json!({"waiting":"firstFrame"}));
    assert_eq!(
        serde_json::to_value(StatsReply { bytes: 1, frames: 2, latency_ms: None }).unwrap(),
        json!({"bytes":1,"frames":2,"latencyMs":null})
    );

    let opts: ConnectOpts = serde_json::from_value(json!({
        "host":"win.lan","credential":"{}","width":null,"height":null,"fps":120,"bitrateKbps":null,"audio":true,"lockOnDisconnect":false
    }))
    .unwrap();
    assert_eq!((opts.fps, opts.bitrate_kbps, opts.audio, opts.lock_on_disconnect), (120, None, true, false));
    // 不带 clipboard 时为 false
    assert!(!opts.clipboard);
    assert_eq!((opts.width, opts.height), (None, None));
    let opts: ConnectOpts = serde_json::from_value(json!({
        "host":"win.lan","credential":"{}","width":1920,"height":1080,"fps":60,"bitrateKbps":20000,"audio":false,"lockOnDisconnect":true,"clipboard":true
    }))
    .unwrap();
    assert!(opts.clipboard);
    assert_eq!(requested_size(opts.width, opts.height), Some((1920, 1080)));
    // 不带宽高也能连
    let opts: ConnectOpts = serde_json::from_value(
        json!({"host":"win.lan","credential":"{}","fps":120,"bitrateKbps":null,"audio":true,"lockOnDisconnect":false}),
    )
    .unwrap();
    assert_eq!((opts.width, opts.height), (None, None));
    let rect: ViewRect = serde_json::from_value(json!({"x":1.5,"y":2,"width":3,"height":4,"visible":false})).unwrap();
    assert_eq!(rect, ViewRect { x: 1.5, y: 2.0, width: 3.0, height: 4.0, visible: false });
    // 输入事件的写法和 types.ts 一致
    for e in [
        json!({"t":"key","code":"KeyA","down":true}),
        json!({"t":"move","x":1,"y":2}),
        json!({"t":"button","button":0,"down":true,"x":1,"y":2}),
        json!({"t":"wheel","dx":0,"dy":120,"x":1,"y":2}),
        json!({"t":"sync","caps":true,"num":false,"scroll":false}),
        json!({"t":"releaseAll"}),
        json!({"t":"moveBy","dx":1,"dy":-1}),
    ] {
        assert!(serde_json::from_value::<InputEvent>(e.clone()).is_ok(), "{e}");
    }
}
