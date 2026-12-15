//! 拖动实验（标签拖成独立窗口之前的风险实验，docs/specs/tab-windows.md「拖动」；施工计划任务 1，任务 11 整个删掉）。
//! 只在 Mac 的调试版里有：lib.rs、windows.rs 里用到它的地方都带 `cfg(all(debug_assertions, target_os = "macos"))`，
//! 窗口权限也是调试版启动时才加（`register`），不写进 capabilities/，正式版里一行都没有。
//!
//! 三件事，所有者各试一下：
//! - ① 方式 J：网页里按住色块拖出窗口，网页每收到一次移动就让 Rust 挪小窗（`lab_probe_open`、`lab_probe_move`、`lab_probe_stop`）。
//!   另起一个线程每 8 毫秒读指针和鼠标键，看指针在动时小窗有没有跟上、Rust 能不能读到松手。
//! - ② 方式 R：不靠网页事件，Rust 自己每 8 毫秒读指针和鼠标键，在主线程挪小窗，左键松开就停（`lab_follow_start`）。
//! - ③ 用系统的拖动（小窗顶上的拖动区域）拖小窗：Rust 每 16 毫秒读指针，在假标签栏上时通知实验窗口、把小窗调成半透明，
//!   看这些在按着的时候能不能送到、松手能不能马上知道（`lab_q3_arm`，备用的启动点是 `on_moved`）。
//!
//! 第 2 版计划补的两件（施工计划任务 1 的 ⑤⑥）：
//! - ⑤ 指针下面最上层是我们的哪个窗口（`NSWindow` 的 `windowNumberAtPoint`，要在主线程上调），被别的应用的窗口挡住时
//!   认不认得出「不是我们的」。色块 ⑤ 按下就每 8 毫秒查一次、松手停（`lab_point_start`），指针在实验小窗上时给小窗发事件，
//!   小窗边框变蓝；② 跟着指针挪小窗时也每轮顺带查一次小窗下面是谁。实验窗口打开时在旁边先开一个实验小窗。
//! - ⑥ 菜单项配了快捷键时，菜单和网页的 keydown 谁先收到（`add_menu`、`lab_key`）。只在 `EVERSHELL_OPEN=lab` 时
//!   在默认菜单后面加「实验」菜单，里面一项配 ⌘J。
//!
//! 结果显示在实验窗口的结果板上，同时追加写进临时目录的 `evershell-lab.log`。只记时间、次数、坐标、我们自己的窗口名，
//! 不记任何用户数据（别的应用的窗口只记成「其他」）。
//!
//! 坐标一律用「逻辑点、全局、主屏左上角为原点」，和 tao 设置窗口位置、WKWebView 的 screenX/screenY 一样。
//! NSEvent 给的指针位置以主屏左下角为原点，用主屏高度翻过来（tao 也是这样翻的）。
//! 实验线程里只读 NSEvent（不经过主线程），挪窗口、改透明度交给主线程，并记下交过去到真的执行隔了多久。

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSWindow};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{MenuItem, Submenu};
use tauri::window::Color;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 「拖动实验」窗口
pub const LAB: &str = "lab";
const LAB_SIZE: (f64, f64) = (860.0, 520.0);
/// 实验小窗：每次新建一个，标签名后面接序号，免得旧窗口还没销毁完就重名
pub const PROBE_PREFIX: &str = "lab-probe-";
const PROBE_SIZE: (f64, f64) = (420.0, 260.0);
/// ⑤ 指针下面不是我们的窗口（别的应用的窗口、桌面）。别的应用叫什么不记
const OTHER: &str = "其他";
/// ⑥ 「实验」菜单里那一项
const MENU_KEY: &str = "lab-key-j";
/// ⑥ 菜单事件和网页的 keydown 在这段时间里先后到的，算同一次按键
const KEY_ROUND: Duration = Duration::from_millis(300);
/// 小窗跟着指针走时，指针落在小窗里的这个位置：顶上拖动条里、红绿灯右边
const GRIP: (f64, f64) = (120.0, 20.0);
/// 和所有者平时用的深色一样的底色，网页画出来之前不白一下
const BACKGROUND: Color = Color(0x1c, 0x1c, 0x1e, 255);

#[derive(Default)]
pub struct Lab {
    log: Mutex<()>,
    seq: AtomicU32,
    /// 现在的小窗标签名
    probe: Mutex<Option<String>>,
    /// 假标签栏在实验窗口网页里的位置（CSS 像素，相对网页左上角）
    zone: Mutex<Option<Zone>>,
    /// 网页左上角（CSS 的 0,0）离窗口外框左上角多远（点），网页用指针事件的 screenX - clientX 量出来报上来。
    /// 有标题栏的窗口上，网页视图本身从外框顶边开始，系统再把网页内容往下让出标题栏，这个只有网页自己量得准
    inset: Mutex<Option<(f64, f64)>>,
    /// 最近开始的一次实验。线程各自拿着自己那次的 Arc，结束时自己收尾
    run: Mutex<Option<Arc<Run>>>,
    /// 最近一次按下色块时，网页给的指针坐标和 Rust 从 NSEvent 读到的差多少点（这时指针没动，差的就是坐标换算的误差）
    coord_diff: Mutex<Option<f64>>,
    /// ⑤ 最近一次按色块 ⑤ 起的轮询。和上面的 run 分开放，不影响 ①②③
    point: Mutex<Option<Arc<Run>>>,
    /// ⑥ 按键实验
    keys: Mutex<Keys>,
}

/// 实验窗口报上来的假标签栏
#[derive(Deserialize, Clone)]
pub struct Zone {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// 各个假标签的左边缘，最后再加上最后一个标签的右边缘；相对假标签栏左边
    edges: Vec<f64>,
}

/// 假标签栏换成全局坐标（逻辑点）
#[derive(Clone)]
struct GlobalZone {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    edges: Vec<f64>,
}

#[derive(Serialize, Clone, Copy)]
struct Hit {
    /// 指针下面是第几个假标签（从 0 数），在空白处为 None
    cell: Option<usize>,
    /// 松手的话插到第几位（从 0 数）：中线在指针左边的标签有几个
    insert: usize,
    /// 指针离假标签栏左边多远（点），网页在这里画个小三角，看是不是正好在指针下面
    x: f64,
}

impl GlobalZone {
    fn hit(&self, (px, py): (f64, f64)) -> Option<Hit> {
        if px < self.x || px >= self.x + self.width || py < self.y || py >= self.y + self.height {
            return None;
        }
        let rel = px - self.x;
        let cell = self.edges.windows(2).position(|e| rel >= e[0] && rel < e[1]);
        let insert = self.edges.windows(2).filter(|e| (e[0] + e[1]) / 2.0 < rel).count();
        Some(Hit { cell, insert, x: rel })
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// ① 网页带着挪
    J,
    /// ② Rust 自己跟着指针挪
    R,
    /// ③ 系统拖动
    Drag,
    /// ⑤ 色块 ⑤：只查指针下面是哪个窗口，不建窗口、不挪窗口
    Point,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::J => "j",
            Kind::R => "r",
            Kind::Drag => "drag",
            Kind::Point => "point",
        }
    }
}

struct Run {
    kind: Kind,
    started: Instant,
    /// 主屏高度（点），把 NSEvent 的坐标翻成左上角为原点
    screen_h: f64,
    probe: Mutex<Option<WebviewWindow>>,
    zone: Option<GlobalZone>,
    /// 松手了（线程读到的，或者超时），这次拖动结束
    released: AtomicBool,
    /// 网页收到了 pointerup（方式 R）
    web_up: AtomicBool,
    /// 已经写过结果
    finished: AtomicBool,
    /// 方式 R：主线程上还有一次挪窗口没执行，新位置只更新 target，不再排一次
    pending: AtomicBool,
    target: Mutex<(f64, f64)>,
    /// ①：网页交来的结果，等看门线程读到松手后一起写
    report: Mutex<Option<JReport>>,
    stats: Mutex<Stats>,
}

impl Run {
    fn new(kind: Kind, screen_h: f64, zone: Option<GlobalZone>) -> Self {
        Self {
            kind,
            started: Instant::now(),
            screen_h,
            probe: Mutex::new(None),
            zone,
            released: AtomicBool::new(false),
            web_up: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            pending: AtomicBool::new(false),
            target: Mutex::new((0.0, 0.0)),
            report: Mutex::new(None),
            stats: Mutex::new(Stats::default()),
        }
    }

    fn probe(&self) -> Option<WebviewWindow> {
        lock(&self.probe).clone()
    }
}

#[derive(Default)]
struct Stats {
    // 挪窗口（① ②）：主线程真的执行挪窗口的次数、相邻两次最长隔多久、执行时指针离要去的位置多远
    moves: u32,
    last_move: Option<Instant>,
    max_move_gap: f64,
    lag_sum: f64,
    lag_max: f64,
    /// ①：小窗还没建好时来的挪窗口请求
    early: u32,
    open_ms: f64,
    // 线程：读了几次、相邻两次最长隔多久
    last_tick: Option<Instant>,
    max_tick_gap: f64,
    /// 线程读到过左键按着（读不到说明从线程里读鼠标键不行）
    seen_pressed: bool,
    released_at: Option<Instant>,
    web_up_at: Option<Instant>,
    // ②：交给主线程到真的执行
    main_n: u32,
    main_sum: f64,
    main_max: f64,
    skipped: u32,
    // ①：指针在动、却超过 50 毫秒没挪窗口
    stalls: u32,
    stalling: bool,
    stall_max: f64,
    // ③
    started_by: &'static str,
    moved_during: u32,
    moved_after: u32,
    first_moved: Option<f64>,
    hovers: u32,
    alpha: Vec<Alpha>,
    after_release_main: Option<f64>,
    travel: f64,
    // ⑤（② 和色块 ⑤ 都记）
    under: Under,
    /// 色块 ⑤：现在边框是蓝的那个实验小窗，给小窗发过几次「变蓝」，开始时有没有实验小窗
    hot: Option<String>,
    hot_sent: u32,
    no_probe: bool,
}

/// ⑤ 查「指针下面是哪个窗口」攒下的数
#[derive(Default)]
struct Under {
    n: u32,
    /// windowNumberAtPoint 本身
    query_sum: f64,
    query_max: f64,
    /// 连同和我们各个窗口的窗口号比对
    total_sum: f64,
    total_max: f64,
    /// 指针在我们某个窗口的范围里、最上层却是别的窗口（被挡住）的次数，和被挡住的是哪几个
    covered: u32,
    covered_names: Vec<&'static str>,
    /// 认出的窗口名随时间的变化：（开始后几秒，名字），只留前 TRAIL_MAX 次
    trail: Vec<(f64, &'static str)>,
    last: Option<&'static str>,
    changes: u32,
}

const TRAIL_MAX: usize = 16;

impl Under {
    /// 记一次查询，返回认出的窗口是不是和上一次不同
    fn record(&mut self, at: f64, f: &Found) -> bool {
        self.n += 1;
        self.query_sum += f.query;
        self.query_max = self.query_max.max(f.query);
        self.total_sum += f.total;
        self.total_max = self.total_max.max(f.total);
        if f.name == OTHER && !f.covered.is_empty() {
            self.covered += 1;
            for name in &f.covered {
                if !self.covered_names.contains(name) {
                    self.covered_names.push(name);
                }
            }
        }
        if self.last == Some(f.name) {
            return false;
        }
        self.last = Some(f.name);
        self.changes += 1;
        if self.trail.len() < TRAIL_MAX {
            self.trail.push((at, f.name));
        }
        true
    }

    fn summary(&self) -> String {
        if self.n == 0 {
            return "一次也没查".into();
        }
        let n = f64::from(self.n);
        let trail: Vec<String> = self.trail.iter().map(|(t, name)| format!("{name}（{t:.1} 秒）")).collect();
        let more = if self.changes as usize > self.trail.len() { format!(" → …，共变了 {} 次", self.changes) } else { String::new() };
        let covered = if self.covered == 0 {
            "没遇到指针在我们的窗口范围里、上面却盖着别的窗口".to_string()
        } else {
            format!(
                "指针在{}的范围里、上面盖着别的窗口 {} 次，这时认出的是「{OTHER}」",
                self.covered_names.join("、"),
                self.covered
            )
        };
        format!(
            "查 {} 次，windowNumberAtPoint 平均 {:.3}、最长 {:.3} 毫秒，连同比对我们的窗口平均 {:.3}、最长 {:.3} 毫秒；经过：{}{more}；{covered}",
            self.n,
            self.query_sum / n,
            self.query_max,
            self.total_sum / n,
            self.total_max,
            trail.join(" → ")
        )
    }
}

/// ⑤ 一次查询的结果
struct Found {
    /// 认出的窗口名，不是我们的就是 OTHER
    name: &'static str,
    /// 是我们的窗口时，它的标签名
    label: Option<String>,
    /// 指针在这些我们的窗口的范围里，但最上层不是它们
    covered: Vec<&'static str>,
    /// windowNumberAtPoint 本身，毫秒
    query: f64,
    /// 连同比对窗口号，毫秒
    total: f64,
}

fn window_name(label: &str) -> &'static str {
    if label == LAB {
        "拖动实验"
    } else if label.starts_with(PROBE_PREFIX) {
        "实验小窗"
    } else if label == "main" {
        "主窗口"
    } else {
        "EverShell 的其他窗口"
    }
}

/// 窗口号，和指针（NSEvent 的坐标，主屏左下角为原点）在不在这个窗口的范围里：看得见、在当前桌面上的才算。只能在主线程上调
fn window_info(w: &WebviewWindow, (px, py): (f64, f64)) -> Option<(isize, bool)> {
    let ptr = w.ns_window().ok()?;
    // SAFETY: 在主线程上；ns_window 是这个窗口还活着的 NSWindow
    let ns: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
    let f = ns.frame();
    let inside = ns.isVisible()
        && ns.isOnActiveSpace()
        && px >= f.origin.x
        && px < f.origin.x + f.size.width
        && py >= f.origin.y
        && py < f.origin.y + f.size.height;
    Some((ns.windowNumber(), inside))
}

/// ⑤ 指针下面最上层是哪个窗口。windowNumberAtPoint 要主线程，所以只能在主线程上调。
/// 给了 below 时从这个窗口下面开始找：② 里跳过跟着指针走的小窗本身，看它下面是谁
fn window_under(app: &AppHandle, mtm: MainThreadMarker, below: Option<&WebviewWindow>) -> Found {
    let p = NSEvent::mouseLocation();
    let point = (p.x, p.y);
    let below = below.and_then(|w| window_info(w, point)).map_or(0, |(n, _)| n);
    let t0 = Instant::now();
    let number = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(p, below, mtm);
    let query = ms(t0.elapsed());
    let mut label = None;
    let mut inside = Vec::new();
    for (l, w) in app.webview_windows() {
        let Some((n, ins)) = window_info(&w, point) else { continue };
        if n == number {
            label = Some(l);
        } else if ins && n != below {
            inside.push(window_name(&l));
        }
    }
    let total = ms(t0.elapsed());
    let name = label.as_deref().map_or(OTHER, window_name);
    Found { name, label, covered: inside, query, total }
}

/// ⑥ 按键实验
#[derive(Default)]
struct Keys {
    /// 网页那边「keydown 里 preventDefault」开着没有
    prevent: bool,
    round: Option<KeyRound>,
    n: u32,
    menu_total: usize,
    web_total: usize,
}

/// ⑥ 一次按键（KEY_ROUND 之内先后到的菜单事件和 keydown）
struct KeyRound {
    prevent: bool,
    /// 菜单事件到 Rust 时（epoch 毫秒），和那时拖动实验窗口在不在最前面
    menu: Vec<(f64, bool)>,
    /// 网页 keydown 处理函数里读的时刻（epoch 毫秒，网页的钟）
    web: Vec<f64>,
}

struct Alpha {
    /// 要求设透明度到主线程真的设上，毫秒
    delay: f64,
    /// 设上的时候还按着（没松手）
    while_pressed: bool,
}

impl Stats {
    fn tick(&mut self, now: Instant) {
        if let Some(t) = self.last_tick {
            self.max_tick_gap = self.max_tick_gap.max(ms(now - t));
        }
        self.last_tick = Some(now);
    }

    fn moved(&mut self, now: Instant, lag: f64) {
        if let Some(t) = self.last_move {
            self.max_move_gap = self.max_move_gap.max(ms(now - t));
        }
        self.last_move = Some(now);
        self.moves += 1;
        self.lag_sum += lag;
        self.lag_max = self.lag_max.max(lag);
        self.stalling = false;
    }

    fn lag_avg(&self) -> f64 {
        if self.moves == 0 { 0.0 } else { self.lag_sum / f64::from(self.moves) }
    }

    /// Rust 读到松手和网页收到松手哪个先
    fn release_part(&self) -> String {
        match (self.released_at, self.web_up_at) {
            (Some(r), Some(w)) if r <= w => format!("Rust 读到松手：是，比网页早 {:.0} 毫秒", ms(w - r)),
            (Some(r), Some(w)) => format!("Rust 读到松手：是，比网页晚 {:.0} 毫秒", ms(r - w)),
            (Some(_), None) => "Rust 读到松手：是".into(),
            (None, _) => "Rust 没读到松手".into(),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn epoch_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

fn secs_since(t: Instant) -> f64 {
    t.elapsed().as_secs_f64()
}

/// ⑤ 结果板上实时显示指针下面是哪个窗口；name 为 None 是这次结束了。below：② 里查的是小窗下面
fn emit_under(app: &AppHandle, name: Option<&str>, below: bool) {
    let _ = app.emit_to(LAB, "lab-under", serde_json::json!({ "name": name, "below": below }));
}

fn dist(a: (f64, f64), b: (f64, f64)) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

/// 指针位置（逻辑点，全局，主屏左上角为原点）和左键是否按着。不经过主线程，哪个线程都能调
fn pointer(screen_h: f64) -> ((f64, f64), bool) {
    let p = NSEvent::mouseLocation();
    let left = NSEvent::pressedMouseButtons() & 1 == 1;
    ((p.x, screen_h - p.y), left)
}

/// 主屏（带菜单栏那块）的高度，单位点。不在主线程上调会等主线程，实验线程里别调
fn find_webview(view: &objc2_app_kit::NSView) -> Option<objc2::rc::Retained<objc2_app_kit::NSView>> {
    for sub in view.subviews().iter() {
        if sub.class().name().to_string_lossy().contains("WebView") {
            return Some(sub);
        }
        if let Some(found) = find_webview(&sub) {
            return Some(found);
        }
    }
    None
}

/// 窗口里网页视图（WKWebView）左上角的屏幕坐标（点，左上角为原点，和 NSEvent 换算后的指针坐标同一套）。在主线程上调
fn webview_origin(w: &WebviewWindow, screen_h: f64) -> Option<(f64, f64)> {
    let ptr = w.ns_window().ok()?;
    // SAFETY: 在主线程上；ns_window 是这个窗口还活着的 NSWindow
    let ns: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
    let content = ns.contentView()?;
    // 网页视图不一定是 contentView 的直接子视图（wry 可能还套一层），一层层往下找类名带 WebView 的
    let web = find_webview(&content)?;
    let r = ns.convertRectToScreen(web.convertRect_toView(web.bounds(), None));
    Some((r.origin.x, screen_h - (r.origin.y + r.size.height)))
}

fn screen_height(app: &AppHandle) -> f64 {
    app.primary_monitor().ok().flatten().map(|m| f64::from(m.size().height) / m.scale_factor()).unwrap_or(0.0)
}

pub fn log_path() -> PathBuf {
    std::env::temp_dir().join("evershell-lab.log")
}

impl Lab {
    fn write(&self, line: &str) {
        let _guard = lock(&self.log);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path()) {
            let _ = writeln!(f, "{:.0} {line}", epoch_ms());
        }
    }

    fn current(&self) -> Option<Arc<Run>> {
        lock(&self.run).clone()
    }

    /// 还按着、没松手的那次实验
    fn active(&self) -> Option<Arc<Run>> {
        self.current().filter(|r| !r.released.load(Ordering::SeqCst))
    }
}

/// 写日志，再显示到结果板上
fn result(app: &AppHandle, line: &str) {
    app.state::<Lab>().write(line);
    let _ = app.emit_to(LAB, "lab-result", serde_json::json!({ "line": line }));
}

/// 调试版启动时调：管理实验的状态，给两种实验窗口加权限（读事件、用拖动区域拖窗口）
pub fn register(app: &tauri::App) -> tauri::Result<()> {
    app.manage(Lab::default());
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok(LAB)
        && let Err(e) = add_menu(app)
    {
        log::warn!("无法加「实验」菜单：{e}");
    }
    app.add_capability(
        CapabilityBuilder::new("lab")
            .windows([LAB, "lab-probe-*"])
            .permission("core:default")
            .permission("core:window:allow-start-dragging"),
    )
}

/// ⑥ 在默认菜单（Tauri 在 setup 之前就建好了）后面加一个「实验」菜单，里面一项配 ⌘J
fn add_menu(app: &tauri::App) -> tauri::Result<()> {
    let Some(menu) = app.menu() else {
        log::warn!("没有默认菜单，「实验」菜单没加");
        return Ok(());
    };
    let item = MenuItem::with_id(app, MENU_KEY, "⑥ 快捷键实验", true, Some("CmdOrCtrl+J"))?;
    let sub = Submenu::with_items(app, "实验", true, &[&item])?;
    menu.append(&sub)?;
    app.on_menu_event(|app, event| {
        if event.id() == MENU_KEY {
            on_menu_key(app);
        }
    });
    Ok(())
}

/// 显示器的排列，副屏的问题要靠它看。不记显示器名字
fn monitors(app: &AppHandle) -> String {
    let list = app.available_monitors().unwrap_or_default();
    let items: Vec<String> = list
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let p = m.position();
            let z = m.size();
            format!(
                "[({:.0},{:.0}) {:.0}×{:.0} 缩放 {s}]",
                f64::from(p.x) / s,
                f64::from(p.y) / s,
                f64::from(z.width) / s,
                f64::from(z.height) / s
            )
        })
        .collect();
    format!("显示器 {} 块：{}；主屏高 {:.0}", list.len(), items.join(" "), screen_height(app))
}

/// `EVERSHELL_OPEN=lab` 时启动 4 秒后调（windows.rs 的 open_from_env），在普通线程里
pub fn open(app: &AppHandle) {
    app.state::<Lab>().write(&format!("=== 拖动实验开始；{}", monitors(app)));
    // 实验窗口和 ⑤ 要用的实验小窗左右并排、一起放在主屏中间
    let (screen_w, screen_h) = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let s = m.scale_factor();
            (f64::from(m.size().width) / s, f64::from(m.size().height) / s)
        })
        .unwrap_or((1440.0, 900.0));
    let gap = 16.0;
    let x = ((screen_w - LAB_SIZE.0 - gap - PROBE_SIZE.0) / 2.0).max(0.0);
    let y = ((screen_h - LAB_SIZE.1) / 2.0).max(40.0);
    let built = WebviewWindowBuilder::new(app, LAB, WebviewUrl::App("index.html".into()))
        .title("拖动实验")
        .inner_size(LAB_SIZE.0, LAB_SIZE.1)
        .min_inner_size(760.0, 480.0)
        .position(x, y)
        .background_color(BACKGROUND)
        .disable_drag_drop_handler()
        .build();
    if let Err(e) = built {
        log::warn!("无法打开拖动实验窗口：{e}");
        return;
    }
    // ⑤ 要把指针拖到实验小窗上，先开一个（② 会关掉它、换新的）
    let at = (x + LAB_SIZE.0 + gap + GRIP.0, y + 60.0 + GRIP.1);
    if let Err(e) = new_probe(app, &app.state::<Lab>(), at) {
        log::warn!("{e}");
    }
}

/// 主窗口关掉时一起关
pub fn close_all(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label == LAB || label.starts_with(PROBE_PREFIX) {
            let _ = w.destroy();
        }
    }
}

/// 在指针处新建一个小窗（关掉上一个）。和主窗口一样隐藏系统标题栏；不抢焦点；
/// 第一下点击就交给网页（不然没激活的窗口第一下只是激活，拖动区域按不动）
fn new_probe(app: &AppHandle, lab: &Lab, at: (f64, f64)) -> Result<WebviewWindow, String> {
    if let Some(w) = lock(&lab.probe).take().and_then(|old| app.get_webview_window(&old)) {
        let _ = w.destroy();
    }
    let label = format!("{PROBE_PREFIX}{}", lab.seq.fetch_add(1, Ordering::SeqCst) + 1);
    let w = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("实验小窗")
        .inner_size(PROBE_SIZE.0, PROBE_SIZE.1)
        .resizable(false)
        .position(at.0 - GRIP.0, at.1 - GRIP.1)
        .focused(false)
        .accept_first_mouse(true)
        .background_color(BACKGROUND)
        .disable_drag_drop_handler()
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(14.0, 14.0))
        .build()
        .map_err(|e| format!("无法打开实验小窗：{e}"))?;
    *lock(&lab.probe) = Some(label);
    Ok(w)
}

fn scales(app: &AppHandle, run: &Run) -> String {
    let probe = run.probe().and_then(|w| w.scale_factor().ok());
    let lab = app.get_webview_window(LAB).and_then(|w| w.scale_factor().ok());
    let show = |s: Option<f64>| s.map_or_else(|| "?".into(), |s| s.to_string());
    format!("小窗缩放 {}，实验窗缩放 {}", show(probe), show(lab))
}

fn coord_part(lab: &Lab) -> String {
    match *lock(&lab.coord_diff) {
        Some(d) => format!("按下时网页和 Rust 的坐标差 {d:.1} 点"),
        None => "按下时没对坐标".into(),
    }
}

// ───────────── 实验窗口 ─────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    log_path: String,
}

#[tauri::command]
pub fn lab_info() -> Info {
    Info { log_path: log_path().display().to_string() }
}

/// 实验窗口挂载、改大小时报假标签栏的位置
#[tauri::command]
pub fn lab_zone(app: AppHandle, lab: State<'_, Lab>, zone: Zone) {
    // 同步命令在主线程上跑：顺带记一下窗口外框和网页视图的位置差，确认假标签栏换算用的是网页视图
    if let Some(w) = app.get_webview_window(LAB) {
        let s = w.scale_factor().unwrap_or(1.0);
        let outer = w.outer_position().map(|p| f64::from(p.y) / s).unwrap_or(f64::NAN);
        if let Some((_, top)) = webview_origin(&w, screen_height(&app)) {
            lab.write(&format!("假标签栏位置：窗口外框顶边 y = {outer:.1} 点，网页视图顶边 y = {top:.1} 点，假标签栏在网页里 y = {:.1} 点", zone.y));
        }
    }
    *lock(&lab.zone) = Some(zone);
}

/// 网页在指针移动时量出自己左上角的屏幕坐标（screenX - clientX、screenY - clientY）。换成相对外框的偏移存下：窗口挪了也还对
#[tauri::command]
pub fn lab_origin(app: AppHandle, lab: State<'_, Lab>, x: f64, y: f64) {
    let Some(w) = app.get_webview_window(LAB) else { return };
    let (Ok(s), Ok(o)) = (w.scale_factor(), w.outer_position()) else { return };
    let inset = (x - f64::from(o.x) / s, y - f64::from(o.y) / s);
    let mut cur = lock(&lab.inset);
    if cur.is_none_or(|c| (c.0 - inset.0).abs() > 0.5 || (c.1 - inset.1).abs() > 0.5) {
        lab.write(&format!("网页左上角离窗口外框：横 {:.1} 点、竖 {:.1} 点（网页自己量的）", inset.0, inset.1));
        *cur = Some(inset);
    }
}

/// 网页自己量的结果（③ 网页这一头）写进日志
#[tauri::command]
pub fn lab_log(lab: State<'_, Lab>, line: String) {
    lab.write(&line);
}

/// 按下色块时：网页给的指针坐标（screenX/screenY）和 Rust 读到的对一对。同步命令，在主线程上
#[tauri::command]
pub fn lab_coord(app: AppHandle, lab: State<'_, Lab>, x: f64, y: f64) {
    let (p, _) = pointer(screen_height(&app));
    let d = dist(p, (x, y));
    *lock(&lab.coord_diff) = Some(d);
    lab.write(&format!("按下：网页 ({x:.1},{y:.1})，Rust ({:.1},{:.1})，差 {d:.1} 点", p.0, p.1));
}

// ───────────── ① 方式 J ─────────────

/// 网页那一头量的
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JReport {
    /// 收到了 pointerup
    up: bool,
    /// 指针在窗口外时收到的移动事件
    outside_moves: u32,
    /// 拖出后相邻两次移动事件最长隔多久（含指针停着不动的时候）
    max_gap: f64,
    /// 同上，只算两次之间指针挪了 4 点以上的（指针确实在动）
    max_gap_moving: f64,
    /// 从网页要求建小窗到建好
    open_ms: f64,
    /// 建小窗前后（要求建 ~ 建好后 0.5 秒）相邻两次移动事件最长隔多久
    open_gap: f64,
    /// 小窗建好以后又收到几次移动事件
    moves_after_open: u32,
    /// 松手前丢了指针捕获
    lost_capture: bool,
}

/// 指针离开色块 20 像素：在指针处建小窗，开始方式 J
#[tauri::command]
pub async fn lab_probe_open(app: AppHandle, lab: State<'_, Lab>, x: f64, y: f64) -> Result<(), String> {
    let run = Arc::new(Run::new(Kind::J, screen_height(&app), None));
    *lock(&lab.run) = Some(run.clone());
    {
        let (app, run) = (app.clone(), run.clone());
        std::thread::spawn(move || watch_j(app, run));
    }
    let t0 = Instant::now();
    let probe = new_probe(&app, &lab, (x, y))?;
    lock(&run.stats).open_ms = ms(t0.elapsed());
    *lock(&run.probe) = Some(probe);
    Ok(())
}

/// 网页每帧最多一次：把小窗挪到指针处。同步命令，在主线程上直接挪
#[tauri::command]
pub fn lab_probe_move(lab: State<'_, Lab>, x: f64, y: f64) {
    let Some(run) = lab.current().filter(|r| r.kind == Kind::J && !r.finished.load(Ordering::SeqCst)) else {
        return;
    };
    let Some(probe) = run.probe() else {
        lock(&run.stats).early += 1;
        return;
    };
    let now = Instant::now();
    let (p, _) = pointer(run.screen_h);
    let _ = probe.set_position(LogicalPosition::new(x - GRIP.0, y - GRIP.1));
    lock(&run.stats).moved(now, dist(p, (x, y)));
}

/// 网页收到松手（或等不到松手）时交结果。先存着，看门线程读到松手后一起写，好比一比谁先知道松手
#[tauri::command]
pub fn lab_probe_stop(lab: State<'_, Lab>, report: JReport) {
    let Some(run) = lab.current().filter(|r| r.kind == Kind::J) else {
        return;
    };
    if report.up {
        lock(&run.stats).web_up_at.get_or_insert_with(Instant::now);
    }
    *lock(&run.report) = Some(report);
}

/// 方式 J 的看门线程：每 8 毫秒读指针和鼠标键，记下指针在动、小窗却没跟上的时候；读到松手告诉网页，
/// 等网页交结果，3 秒没交就自己写。网页说松手 1 秒后还没读到松手，就当 Rust 读不到
fn watch_j(app: AppHandle, run: Arc<Run>) {
    let mut last_pos = None;
    loop {
        std::thread::sleep(Duration::from_millis(8));
        let now = Instant::now();
        let (pos, left) = pointer(run.screen_h);
        let moving = last_pos.is_some_and(|p| dist(p, pos) > 0.5);
        last_pos = Some(pos);
        let mut s = lock(&run.stats);
        s.tick(now);
        s.seen_pressed |= left;
        if let (true, Some(t)) = (moving, s.last_move) {
            let since = ms(now - t);
            if since > 50.0 {
                if !s.stalling {
                    s.stalls += 1;
                    s.stalling = true;
                }
                s.stall_max = s.stall_max.max(since);
            }
        }
        let released = s.seen_pressed && !left;
        let web_gave_up = s.web_up_at.is_some_and(|t| now - t > Duration::from_secs(1));
        if released || web_gave_up || now - run.started > Duration::from_secs(60) {
            if released {
                s.released_at = Some(now);
            }
            drop(s);
            run.released.store(true, Ordering::SeqCst);
            let _ = app.emit_to(LAB, "lab-released", serde_json::json!({ "kind": Kind::J.name(), "sentAt": epoch_ms() }));
            break;
        }
    }
    let until = Instant::now() + Duration::from_secs(3);
    while lock(&run.report).is_none() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    let report = lock(&run.report).take();
    finish_j(&app, &run, report);
}

fn finish_j(app: &AppHandle, run: &Run, report: Option<JReport>) {
    if run.finished.swap(true, Ordering::SeqCst) {
        return;
    }
    let lab = app.state::<Lab>();
    let mut parts = Vec::new();
    match report {
        Some(r) => {
            parts.push(format!(
                "窗口外收到移动 {} 次，指针在动时最长间隔 {:.0} 毫秒（含停顿 {:.0} 毫秒）",
                r.outside_moves, r.max_gap_moving, r.max_gap
            ));
            parts.push(format!(
                "建小窗 {:.0} 毫秒，前后最长间隔 {:.0} 毫秒，之后又收到移动 {} 次",
                r.open_ms, r.open_gap, r.moves_after_open
            ));
            let lost = if r.lost_capture { "（松手前丢了指针捕获）" } else { "" };
            parts.push(format!("网页收到松手：{}{lost}", if r.up { "是" } else { "否" }));
        }
        None => parts.push("网页 3 秒内没交结果".into()),
    }
    let s = lock(&run.stats);
    parts.push(format!(
        "Rust 挪窗口 {} 次，最长间隔 {:.0} 毫秒，执行时指针已跑开平均 {:.0}、最远 {:.0} 点",
        s.moves,
        s.max_move_gap,
        s.lag_avg(),
        s.lag_max
    ));
    parts.push(format!("指针在动却超过 50 毫秒没挪窗口 {} 回，最长 {:.0} 毫秒", s.stalls, s.stall_max));
    if s.early > 0 {
        parts.push(format!("小窗建好前来了 {} 次挪窗口请求", s.early));
    }
    parts.push(format!("Rust 建小窗 {:.0} 毫秒", s.open_ms));
    parts.push(s.release_part());
    drop(s);
    parts.push(coord_part(&lab));
    parts.push(scales(app, run));
    result(app, &format!("① 方式 J：{}", parts.join("；")));
}

// ───────────── ② 方式 R ─────────────

/// 指针离开色块 20 像素：Rust 在指针处建小窗，之后自己跟着指针挪
#[tauri::command]
pub async fn lab_follow_start(app: AppHandle, lab: State<'_, Lab>) -> Result<(), String> {
    let run = Arc::new(Run::new(Kind::R, screen_height(&app), None));
    *lock(&lab.run) = Some(run.clone());
    let (at, _) = pointer(run.screen_h);
    let t0 = Instant::now();
    let probe = new_probe(&app, &lab, at)?;
    lock(&run.stats).open_ms = ms(t0.elapsed());
    *lock(&run.probe) = Some(probe);
    std::thread::spawn(move || follow(app, run));
    Ok(())
}

/// 网页收到了松手（方式 R 只拿来和 Rust 读到的比一比；Rust 读不到鼠标键时靠它停）
#[tauri::command]
pub fn lab_follow_up(lab: State<'_, Lab>) {
    if let Some(run) = lab.current().filter(|r| r.kind == Kind::R) {
        lock(&run.stats).web_up_at.get_or_insert_with(Instant::now);
        run.web_up.store(true, Ordering::SeqCst);
    }
}

fn follow(app: AppHandle, run: Arc<Run>) {
    loop {
        std::thread::sleep(Duration::from_millis(8));
        let now = Instant::now();
        let (pos, left) = pointer(run.screen_h);
        let mut s = lock(&run.stats);
        s.tick(now);
        s.seen_pressed |= left;
        let released = s.seen_pressed && !left;
        // 从线程里读不到按键时（一直是松开，或者网页说松手 1 秒后还读到按着），只能按网页说的停
        let web_up = run.web_up.load(Ordering::SeqCst)
            && (!s.seen_pressed || s.web_up_at.is_some_and(|t| now - t > Duration::from_secs(1)));
        if released || web_up || now - run.started > Duration::from_secs(60) {
            if released {
                s.released_at = Some(now);
            }
            break;
        }
        *lock(&run.target) = pos;
        if run.pending.swap(true, Ordering::SeqCst) {
            s.skipped += 1;
            continue;
        }
        drop(s);
        let asked = Instant::now();
        let r = run.clone();
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            let exec = Instant::now();
            r.pending.store(false, Ordering::SeqCst);
            let target = *lock(&r.target);
            let (p, _) = pointer(r.screen_h);
            let probe = r.probe();
            if let Some(w) = &probe {
                let _ = w.set_position(LogicalPosition::new(target.0 - GRIP.0, target.1 - GRIP.1));
            }
            // ⑤ 顺带查一次：小窗下面是谁（跳过小窗本身）
            let found = MainThreadMarker::new().map(|mtm| window_under(&a, mtm, probe.as_ref()));
            let mut s = lock(&r.stats);
            let delay = ms(exec - asked);
            s.main_n += 1;
            s.main_sum += delay;
            s.main_max = s.main_max.max(delay);
            s.moved(exec, dist(p, target));
            let changed = found.as_ref().is_some_and(|f| s.under.record(secs_since(r.started), f));
            drop(s);
            if let (true, Some(f)) = (changed, &found) {
                emit_under(&a, Some(f.name), true);
            }
        });
    }
    run.released.store(true, Ordering::SeqCst);
    // 等网页的松手、还排在主线程上的那次挪窗口
    std::thread::sleep(Duration::from_millis(500));
    if run.finished.swap(true, Ordering::SeqCst) {
        return;
    }
    let lab = app.state::<Lab>();
    let s = lock(&run.stats);
    let main_avg = if s.main_n == 0 { 0.0 } else { s.main_sum / f64::from(s.main_n) };
    let mut parts = vec![
        format!("挪窗口 {} 次，最长间隔 {:.0} 毫秒", s.moves, s.max_move_gap),
        format!("线程读指针最长间隔 {:.0} 毫秒", s.max_tick_gap),
        format!(
            "交给主线程到执行平均 {main_avg:.1}、最长 {:.0} 毫秒，合并掉 {} 次",
            s.main_max, s.skipped
        ),
        format!("执行时指针已跑开平均 {:.0}、最远 {:.0} 点", s.lag_avg(), s.lag_max),
        format!("建小窗 {:.0} 毫秒", s.open_ms),
        format!("线程读鼠标键：{}", if s.seen_pressed { "正常" } else { "一直读到松开" }),
        format!("网页收到松手：{}", if s.web_up_at.is_some() { "是" } else { "否" }),
        s.release_part(),
        format!("⑤ 小窗下面：{}", s.under.summary()),
    ];
    drop(s);
    emit_under(&app, None, true);
    parts.push(coord_part(&lab));
    parts.push(scales(&app, &run));
    result(&app, &format!("② 方式 R：{}", parts.join("；")));
}

// ───────────── ③ 系统拖动 ─────────────

/// 小窗网页在拖动区域按下时调（在系统接手拖动之前到）：开始盯着指针
#[tauri::command]
pub fn lab_q3_arm(app: AppHandle, window: WebviewWindow, lab: State<'_, Lab>) {
    start_drag(&app, &lab, window, "按下拖动区域时");
}

/// 小窗挪了（lib.rs 的 on_window_event 转过来，在主线程上）。数一数系统拖动期间这个事件来了几次；
/// 网页没报按下、但左键按着，说明系统拖动开始了，从这里开始盯（备用）
pub fn on_moved(window: &tauri::Window) {
    let app = window.app_handle();
    let lab = app.state::<Lab>();
    match lab.current() {
        Some(run) if run.kind == Kind::Drag && !run.finished.load(Ordering::SeqCst) => {
            let mut s = lock(&run.stats);
            if run.released.load(Ordering::SeqCst) {
                s.moved_after += 1;
            } else {
                s.moved_during += 1;
                s.first_moved.get_or_insert_with(|| ms(run.started.elapsed()));
            }
        }
        Some(run) if !run.released.load(Ordering::SeqCst) => {}
        _ => {
            if let Some(w) = app.get_webview_window(window.label()).filter(|_| NSEvent::pressedMouseButtons() & 1 == 1) {
                start_drag(app, &lab, w, "Moved 事件里");
                if let Some(run) = lab.current() {
                    lock(&run.stats).moved_during += 1;
                }
            }
        }
    }
}

/// 在主线程上调（同步命令或窗口事件里）
fn start_drag(app: &AppHandle, lab: &Lab, probe: WebviewWindow, by: &'static str) {
    if lab.active().is_some() {
        return;
    }
    let zone = lock(&lab.zone).clone();
    let global = zone.zip(app.get_webview_window(LAB)).and_then(|(z, w)| {
        let s = w.scale_factor().ok()?;
        // 网页左上角的屏幕坐标。不用 inner_position，也不能只看网页视图的位置：所有者 2026-12-16 试出假标签栏的范围整体高了一个标题栏。
        // 有标题栏的窗口上网页视图从外框顶边开始，系统再把网页内容往下让出标题栏，只有网页自己量得准（lab_origin）
        let o = w.outer_position().ok()?;
        let Some((dx, dy)) = *lock(&lab.inset) else {
            lab.write("③ 网页还没量过自己的位置（指针没在拖动实验窗口上移动过），这次按没有标题栏算");
            return Some(GlobalZone { x: f64::from(o.x) / s + z.x, y: f64::from(o.y) / s + z.y, width: z.width, height: z.height, edges: z.edges });
        };
        let (left, top) = (f64::from(o.x) / s + dx, f64::from(o.y) / s + dy);
        Some(GlobalZone {
            x: left + z.x,
            y: top + z.y,
            width: z.width,
            height: z.height,
            edges: z.edges,
        })
    });
    let run = Arc::new(Run::new(Kind::Drag, screen_height(app), global));
    *lock(&run.probe) = Some(probe);
    lock(&run.stats).started_by = by;
    *lock(&lab.run) = Some(run.clone());
    let app = app.clone();
    std::thread::spawn(move || track_drag(app, run));
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HoverMsg {
    inside: bool,
    hit: Option<Hit>,
    sent_at: f64,
}

/// 把小窗的透明度交给主线程去设，记下隔了多久才真的设上
fn request_alpha(app: &AppHandle, run: &Arc<Run>, alpha: f64) {
    let asked = Instant::now();
    let r = run.clone();
    let _ = app.run_on_main_thread(move || {
        let delay = ms(asked.elapsed());
        if let Some(ptr) = r.probe().and_then(|w| w.ns_window().ok()) {
            // SAFETY: 在主线程上；ns_window 是这个窗口还活着的 NSWindow
            let ns: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
            ns.setAlphaValue(alpha);
        }
        let while_pressed = !r.released.load(Ordering::SeqCst);
        lock(&r.stats).alpha.push(Alpha { delay, while_pressed });
    });
}

fn track_drag(app: AppHandle, run: Arc<Run>) {
    let mut inside = false;
    let mut last_pos = None;
    // 松手时指针在哪
    let pos = loop {
        std::thread::sleep(Duration::from_millis(16));
        let now = Instant::now();
        let (pos, left) = pointer(run.screen_h);
        let mut s = lock(&run.stats);
        s.tick(now);
        s.seen_pressed |= left;
        if let Some(lp) = last_pos {
            s.travel += dist(lp, pos);
        }
        last_pos = Some(pos);
        let elapsed = now - run.started;
        let released = s.seen_pressed && !left;
        if released || (!s.seen_pressed && elapsed > Duration::from_secs(2)) || elapsed > Duration::from_secs(60) {
            if released {
                s.released_at = Some(now);
            }
            break pos;
        }
        let hit = run.zone.as_ref().and_then(|z| z.hit(pos));
        if hit.is_some() || inside {
            if hit.is_some() {
                s.hovers += 1;
            }
            drop(s);
            let msg = HoverMsg { inside: hit.is_some(), hit, sent_at: epoch_ms() };
            let _ = app.emit_to(LAB, "lab-hover", &msg);
            if hit.is_some() != inside {
                inside = hit.is_some();
                request_alpha(&app, &run, if inside { 0.55 } else { 1.0 });
            }
        }
    };
    run.released.store(true, Ordering::SeqCst);
    let hit = run.zone.as_ref().and_then(|z| z.hit(pos));
    let _ = app.emit_to(
        LAB,
        "lab-released",
        serde_json::json!({ "kind": Kind::Drag.name(), "sentAt": epoch_ms(), "hit": hit }),
    );
    if inside {
        request_alpha(&app, &run, 1.0);
    }
    // 松手以后主线程多久能响应
    {
        let asked = Instant::now();
        let r = run.clone();
        let _ = app.run_on_main_thread(move || {
            lock(&r.stats).after_release_main = Some(ms(asked.elapsed()));
        });
    }
    // 等松手前排在主线程上的事（挪窗口事件、设透明度）都到齐
    std::thread::sleep(Duration::from_millis(600));
    run.finished.store(true, Ordering::SeqCst);
    let s = lock(&run.stats);
    let counted = s.travel >= 5.0 || s.moved_during + s.moved_after > 0;
    let line = if !counted {
        "③ 只按了一下，没有拖动，不计".to_string()
    } else {
        let held = match s.released_at {
            Some(t) => format!("按住 {:.1} 秒", (t - run.started).as_secs_f64()),
            None => "没读到松手（2 秒内没读到按着，或者超过 60 秒）".into(),
        };
        let first = s.first_moved.map_or_else(|| "没有".into(), |t| format!("{t:.0} 毫秒"));
        let asked = &s.alpha;
        let in_drag = asked.iter().filter(|a| a.while_pressed).count();
        let (alpha_avg, alpha_max) = if asked.is_empty() {
            (0.0, 0.0)
        } else {
            (
                asked.iter().map(|a| a.delay).sum::<f64>() / asked.len() as f64,
                asked.iter().map(|a| a.delay).fold(0.0, f64::max),
            )
        };
        let after = s.after_release_main.map_or_else(|| "没响应".into(), |t| format!("{t:.0} 毫秒后响应"));
        let mut parts = vec![
            format!("{}开始，{held}", s.started_by),
            format!(
                "拖动中 Moved 事件 {} 次（第一次在开始后 {first}），松手后又来 {} 次",
                s.moved_during, s.moved_after
            ),
            format!("位置通知发出 {} 次", s.hovers),
            format!(
                "半透明：要求 {} 次（含松手后设回），按着时设上了 {in_drag} 次，要求到设上平均 {alpha_avg:.0}、最长 {alpha_max:.0} 毫秒",
                asked.len()
            ),
            format!("松手后主线程 {after}"),
            format!("线程读指针最长间隔 {:.0} 毫秒", s.max_tick_gap),
        ];
        if run.zone.is_none() {
            parts.push("实验窗口没报假标签栏位置".into());
        }
        drop(s);
        parts.push(scales(&app, &run));
        format!("③ 系统拖动：{}", parts.join("；"))
    };
    app.state::<Lab>().write(&line);
    let _ = app.emit_to(LAB, "lab-drop", serde_json::json!({ "line": line, "counted": counted, "hit": hit }));
}

// ───────────── ⑤ 指针下面是哪个窗口 ─────────────

/// 色块 ⑤ 按下：开始每 8 毫秒查一次指针下面是哪个窗口，左键松开就停。不建窗口、不挪窗口
#[tauri::command]
pub fn lab_point_start(app: AppHandle, lab: State<'_, Lab>) {
    if lock(&lab.point).as_ref().is_some_and(|r| !r.released.load(Ordering::SeqCst)) {
        return;
    }
    let run = Arc::new(Run::new(Kind::Point, 0.0, None));
    lock(&run.stats).no_probe = !app.webview_windows().keys().any(|l| l.starts_with(PROBE_PREFIX));
    *lock(&lab.point) = Some(run.clone());
    std::thread::spawn(move || track_point(app, run));
}

/// 网页收到了松手（只拿来和 Rust 读到的比一比；Rust 读不到鼠标键时靠它停）
#[tauri::command]
pub fn lab_point_up(lab: State<'_, Lab>) {
    if let Some(run) = lock(&lab.point).clone() {
        lock(&run.stats).web_up_at.get_or_insert_with(Instant::now);
        run.web_up.store(true, Ordering::SeqCst);
    }
}

/// 让实验小窗的边框变蓝或变回来
fn set_hot(app: &AppHandle, label: &str, hot: bool) {
    let _ = app.emit_to(label, "lab-hot", serde_json::json!({ "hot": hot }));
}

fn track_point(app: AppHandle, run: Arc<Run>) {
    loop {
        std::thread::sleep(Duration::from_millis(8));
        let now = Instant::now();
        let left = NSEvent::pressedMouseButtons() & 1 == 1;
        let mut s = lock(&run.stats);
        s.tick(now);
        s.seen_pressed |= left;
        let released = s.seen_pressed && !left;
        let web_up = run.web_up.load(Ordering::SeqCst)
            && (!s.seen_pressed || s.web_up_at.is_some_and(|t| now - t > Duration::from_secs(1)));
        if released || web_up || now - run.started > Duration::from_secs(60) {
            if released {
                s.released_at = Some(now);
            }
            break;
        }
        // windowNumberAtPoint 要主线程：交过去查，上一次还没查完就跳过这一轮
        if run.pending.swap(true, Ordering::SeqCst) {
            s.skipped += 1;
            continue;
        }
        drop(s);
        let asked = Instant::now();
        let (a, r) = (app.clone(), run.clone());
        let _ = app.run_on_main_thread(move || {
            let delay = ms(asked.elapsed());
            r.pending.store(false, Ordering::SeqCst);
            let Some(mtm) = MainThreadMarker::new() else { return };
            let found = window_under(&a, mtm, None);
            let hot = found.label.clone().filter(|l| l.starts_with(PROBE_PREFIX));
            let mut s = lock(&r.stats);
            s.main_n += 1;
            s.main_sum += delay;
            s.main_max = s.main_max.max(delay);
            let changed = s.under.record(secs_since(r.started), &found);
            let old_hot = (s.hot != hot).then(|| std::mem::replace(&mut s.hot, hot.clone()));
            if old_hot.is_some() && hot.is_some() {
                s.hot_sent += 1;
            }
            drop(s);
            if changed {
                emit_under(&a, Some(found.name), false);
            }
            if let Some(old) = old_hot {
                if let Some(l) = old {
                    set_hot(&a, &l, false);
                }
                if let Some(l) = &hot {
                    set_hot(&a, l, true);
                }
            }
        });
    }
    run.released.store(true, Ordering::SeqCst);
    // 等还排在主线程上的那次查询
    std::thread::sleep(Duration::from_millis(300));
    let hot = lock(&run.stats).hot.take();
    if let Some(l) = hot {
        set_hot(&app, &l, false);
    }
    emit_under(&app, None, false);
    let s = lock(&run.stats);
    let main_avg = if s.main_n == 0 { 0.0 } else { s.main_sum / f64::from(s.main_n) };
    let held = match s.released_at {
        Some(t) => format!("按住 {:.1} 秒", (t - run.started).as_secs_f64()),
        None => "没读到松手".into(),
    };
    let parts = [
        format!("{held}{}", if s.no_probe { "（开始时没有实验小窗）" } else { "" }),
        s.under.summary(),
        format!("交给主线程到执行平均 {main_avg:.1}、最长 {:.0} 毫秒，合并掉 {} 次", s.main_max, s.skipped),
        format!("线程读指针最长间隔 {:.0} 毫秒", s.max_tick_gap),
        format!("给实验小窗发「变蓝」{} 次", s.hot_sent),
        s.release_part(),
    ];
    drop(s);
    result(&app, &format!("⑤ 指针下面：{}", parts.join("；")));
}

// ───────────── ⑥ 菜单快捷键和网页 keydown ─────────────

/// 「实验」菜单那一项被触发（按 ⌘J 或单击菜单），在主线程上
fn on_menu_key(app: &AppHandle) {
    let at = epoch_ms();
    let front = app.get_webview_window(LAB).and_then(|w| w.is_focused().ok()).unwrap_or(false);
    key_event(app, |r| r.menu.push((at, front)));
}

/// 网页（拖动实验窗口）在捕获阶段收到 ⌘J 的 keydown。at 是网页的钟（epoch 毫秒），prevented：这次 preventDefault 了
#[tauri::command]
pub fn lab_key(app: AppHandle, lab: State<'_, Lab>, at: f64, prevented: bool) {
    lock(&lab.keys).prevent = prevented;
    key_event(&app, |r| r.web.push(at));
}

/// 结果板上的开关：keydown 里 preventDefault 开没开（网页没收到 keydown 时，结果里也要写清当时开没开）
#[tauri::command]
pub fn lab_key_mode(lab: State<'_, Lab>, prevent: bool) {
    lock(&lab.keys).prevent = prevent;
}

/// 记进这一次按键；是这次的第一个事件就过 KEY_ROUND 再出结果
fn key_event(app: &AppHandle, add: impl FnOnce(&mut KeyRound)) {
    let lab = app.state::<Lab>();
    let mut k = lock(&lab.keys);
    let first = k.round.is_none();
    let prevent = k.prevent;
    add(k.round.get_or_insert_with(|| KeyRound { prevent, menu: Vec::new(), web: Vec::new() }));
    drop(k);
    if first {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(KEY_ROUND);
            finish_key(&app);
        });
    }
}

fn finish_key(app: &AppHandle) {
    let lab = app.state::<Lab>();
    let mut k = lock(&lab.keys);
    let Some(r) = k.round.take() else { return };
    k.n += 1;
    k.menu_total += r.menu.len();
    k.web_total += r.web.len();
    let order = match (r.menu.first(), r.web.first()) {
        (Some(&(m, _)), Some(&w)) if m <= w => format!("菜单先到，比网页早 {:.1} 毫秒", w - m),
        (Some(&(m, _)), Some(&w)) => format!("网页先到，比菜单早 {:.1} 毫秒", m - w),
        (Some(_), None) => "只有菜单收到".into(),
        (None, Some(_)) => "只有网页收到".into(),
        (None, None) => "都没收到".into(),
    };
    let back = if r.menu.iter().any(|&(_, front)| !front) { "（菜单收到时拖动实验窗口不在最前面，这次不算）" } else { "" };
    let line = format!(
        "⑥ 第 {} 次 ⌘J（keydown 里 preventDefault：{}）：菜单收到 {} 次、网页 keydown 收到 {} 次，{order}{back}；累计菜单 {} 次、网页 {} 次",
        k.n,
        if r.prevent { "开" } else { "关" },
        r.menu.len(),
        r.web.len(),
        k.menu_total,
        k.web_total
    );
    drop(k);
    result(app, &line);
}
