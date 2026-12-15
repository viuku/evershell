//! 标签拖成小窗、小窗拖回主窗口（docs/specs/tab-windows.md「拖动」；命令和收件箱消息的格式见施工计划任务 16 的接口）。
//!
//! 两种做法都是拖动实验在所有者的 Mac 上试过达标的（实验 ② ③，2026-12-10；结论见 docs/handbook/pitfalls.md「桌面端（Tauri）」）：
//! - **拖出：Rust 跟随**。主窗口的网页在标签上按下、指针离开标签栏上下超过 20 像素时调 `tearoff_begin`：拿备用小窗
//!   （没有就现建，session_windows.rs 的 `claim`），挪到指针处亮出来但不抢焦点，起一个线程每 8 毫秒读指针和鼠标键、
//!   交给主线程挪窗口，左键松开就停（`tearoff_end`、窗口销毁、60 秒也停）。指针一直在主窗口网页的捕获里，松手由主窗口的
//!   网页决定：`tearoff_end` 留下（让它得到焦点，再用 `session_window_give` 给包）或销毁。
//! - **拖回：系统拖动 + Rust 轮询**。小窗的标题栏是系统拖动区域；小窗挪动时（lib.rs 转来 `WindowEvent::Moved`）左键按着、
//!   这个窗口还没在轮询，就起一个线程每 16 毫秒读指针，和主窗口报的标签栏范围（`tearoff_zone`）比：上下各放宽 12 点，
//!   横向取最近的插入位置（[`slot_at`]）。插入位置变了就经收件箱给主窗口发 `tearoffHover`；在范围里时小窗半透明（0.55），
//!   离开设回 1；左键松开时还在范围里就给小窗发 `tearoffDrop`，小窗走放回流程。结束时透明度一定设回 1、给主窗口发
//!   `tearoffHover`（null）。
//!   - 指针在范围里时，交给主线程用 `windowNumberAtPoint`（跳过被拖的小窗，点夹进主窗口外框）认下面最上层的窗口，
//!     是主窗口才算（实验 ⑤ 的写法）：标签栏被另一个小窗、别的应用的窗口挡着时不画蓝线、不合并。
//!   - 开始时就对着标签栏的不算，要先离开一次（[`BackTrack`]）：从主窗口错开放的小窗，标题栏本来就压在标签栏的范围里，
//!     按住挪一下就会起轮询。
//!   - 跟随线程自己挪小窗时也会来 Moved（这时左键也按着），不算拖回。
//!   - 拉小窗的上边、左边改大小时也会来 Moved：tao 在 windowDidResize 里先发 Resized、紧接着发 Moved。这种不算拖动，
//!     不然从主窗口错开放的小窗（顶边正好落在主窗口标签栏的范围里）拉一下顶边就被并回去了。
//!
//! 屏幕坐标的换算（网页左上角 = 窗口外框左上角 + 网页报的偏移）在 pointer.rs。只在 Mac 上有：读指针、鼠标键，挪窗口、
//! 改透明度的系统调用都在 `cfg(target_os = "macos")` 里；别的系统上命令照样注册，`tearoff_begin` 报「当前系统不支持」，
//! 拖回不起轮询。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::pointer::Pt;
use crate::session_windows::{self, SessionWindows};
use crate::windows::{self, MAIN};

/// 拖回时标签栏上下各放宽多少点
const SLACK: f64 = 12.0;
/// 拖回时指针在标签栏范围里，小窗的透明度
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const HOVER_ALPHA: f64 = 0.55;

const ONLY_MAIN: &str = "该操作只能由主窗口执行";
#[cfg(not(target_os = "macos"))]
const UNSUPPORTED: &str = "无法拖出标签：当前系统不支持";

/// 主窗口的标签栏：网页里的范围（CSS 像素，相对网页左上角）和各插入位置的横坐标（同一坐标系，从左到右）
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct DropZone {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub slots: Vec<f64>,
}

impl DropZone {
    /// 数都是有限的、宽高不为负
    fn valid(&self) -> bool {
        [self.x, self.y, self.width, self.height].iter().all(|v| v.is_finite())
            && self.width >= 0.0
            && self.height >= 0.0
            && self.slots.iter().all(|v| v.is_finite())
    }
}

/// 指针落在哪个插入位置（`zone.slots` 的下标）：`origin` 是主窗口网页左上角的屏幕坐标，`cursor` 是指针的屏幕坐标。
/// 纵向在标签栏上下各放宽 12 点（正好 12 点算，再远不算），横向要在标签栏左右边之间，取横坐标最近的插入位置，
/// 两个一样近取左边的。没有插入位置、不在范围里为 None
pub fn slot_at(zone: &DropZone, origin: Pt, cursor: Pt) -> Option<usize> {
    let (left, top) = (origin.0 + zone.x, origin.1 + zone.y);
    let (x, y) = cursor;
    if x < left || x > left + zone.width || y < top - SLACK || y > top + zone.height + SLACK {
        return None;
    }
    let mut best: Option<(usize, f64)> = None;
    // 插入位置和标签栏同一个坐标系（相对网页左上角），不是相对标签栏左边
    for (i, slot) in zone.slots.iter().enumerate() {
        let d = (origin.0 + slot - x).abs();
        // 严格小于：一样近的留着前面（左边）那个
        if best.is_none_or(|(_, b)| d < b) {
            best = Some((i, d));
        }
    }
    best.map(|(i, _)| i)
}

/// 一次拖回轮询里怎么判断（不碰窗口，单独测）。`over` 是这一轮指针对着的插入位置：指针在标签栏范围里、且被拖小窗下面
/// 最上层的窗口是主窗口才有（标签栏被别的窗口挡着不算）。
///
/// 开始时就对着标签栏的不算拖回：从主窗口错开放的小窗，标题栏本来就压在主窗口标签栏的范围里，按住标题栏挪一下、手抖一下
/// 都会起轮询。要等 `over` 先变成 None 一次（指针离开过范围、或者被挡住过）才算，蓝线、半透明也照这个
#[derive(Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct BackTrack {
    /// 离开过标签栏范围，之后对着标签栏才算拖回
    armed: bool,
    /// 上次告诉主窗口的插入位置
    hover: Option<usize>,
    /// 小窗现在是半透明的
    faded: bool,
}

/// 按着拖动的一轮要做的事
#[derive(Debug, Default, PartialEq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct BackStep {
    /// 告诉主窗口新的插入位置（`Some(None)` 是撤掉蓝线）
    hover: Option<Option<usize>>,
    /// 改小窗的透明度：true 半透明，false 不透明
    fade: Option<bool>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl BackTrack {
    /// 这一轮算数的插入位置：还没离开过范围时为 None
    fn effective(&mut self, over: Option<usize>) -> Option<usize> {
        if over.is_none() {
            self.armed = true;
        }
        over.filter(|_| self.armed)
    }

    /// 按着拖动的一轮
    fn moved(&mut self, over: Option<usize>) -> BackStep {
        let slot = self.effective(over);
        let mut step = BackStep::default();
        if slot != self.hover {
            self.hover = slot;
            step.hover = Some(slot);
        }
        if slot.is_some() != self.faded {
            self.faded = slot.is_some();
            step.fade = Some(self.faded);
        }
        step
    }

    /// 松手：放回哪个插入位置，None 不放
    fn released(&mut self, over: Option<usize>) -> Option<usize> {
        self.effective(over)
    }
}

/// 拖出中的小窗
struct Out {
    label: String,
    /// 不再跟随了（松手、`tearoff_end`、窗口没了、超时、又开始了新的拖出）
    done: Arc<AtomicBool>,
    /// 拖完补备用小窗时用的底色
    background: Option<String>,
}

/// 一个小窗的拖回轮询
#[derive(Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Back {
    /// 窗口没了
    stop: AtomicBool,
    /// 这次是在改大小，不是拖动
    resize: AtomicBool,
}

/// 拖出、拖回的状态（lib.rs 里 manage）
#[derive(Default)]
pub struct Tearoff {
    /// 主窗口报的标签栏；None 是现在不接受拖回（全屏的远程桌面、有模态窗）
    zone: Mutex<Option<DropZone>>,
    /// 正在拖出的小窗（同一时间只有一个）
    out: Mutex<Option<Out>>,
    /// 正在轮询拖回的小窗
    back: Mutex<HashMap<String, Arc<Back>>>,
    /// 刚收到 Resized、还没等到紧跟的 Moved 的小窗
    resized: Mutex<HashSet<String>>,
}

impl Tearoff {
    /// 主窗口报标签栏；数不对的当成 None
    fn set_zone(&self, zone: Option<DropZone>) {
        *self.zone.lock().unwrap() = zone.filter(DropZone::valid);
    }

    /// 指针现在对着的插入位置；没报标签栏时为 None
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn slot(&self, origin: Pt, cursor: Pt) -> Option<usize> {
        self.zone.lock().unwrap().as_ref().and_then(|zone| slot_at(zone, origin, cursor))
    }

    /// 开始拖出 `label`：之前的拖出不再跟随。返回这次的「不再跟随」标记，跟随线程拿着
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn start_out(&self, label: &str, background: Option<String>) -> Arc<AtomicBool> {
        let done = Arc::new(AtomicBool::new(false));
        let old = self.out.lock().unwrap().replace(Out { label: label.to_string(), done: done.clone(), background });
        if let Some(old) = old {
            old.done.store(true, Ordering::SeqCst);
        }
        done
    }

    /// `label` 正被跟随线程带着走
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn following(&self, label: &str) -> bool {
        self.out.lock().unwrap().as_ref().is_some_and(|o| o.label == label && !o.done.load(Ordering::SeqCst))
    }

    /// 拖出结束（`tearoff_end`）：不再跟随。`label` 正是这次拖出的小窗时返回补备用小窗用的底色
    fn end_out(&self, label: &str) -> Option<Option<String>> {
        let mut out = self.out.lock().unwrap();
        if out.as_ref().is_none_or(|o| o.label != label) {
            return None;
        }
        let o = out.take()?;
        o.done.store(true, Ordering::SeqCst);
        Some(o.background)
    }

    /// 给 `label` 起拖回轮询：已经在轮询、或者正被跟随线程带着走（拖出中）时为 None
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn begin_back(&self, label: &str) -> Option<Arc<Back>> {
        if self.following(label) {
            return None;
        }
        let mut back = self.back.lock().unwrap();
        if back.contains_key(label) {
            return None;
        }
        let poll = Arc::new(Back::default());
        back.insert(label.to_string(), poll.clone());
        Some(poll)
    }

    /// 轮询结束：删掉记录（同一窗口已经换了新的轮询就不动）
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn end_back(&self, label: &str, poll: &Arc<Back>) {
        let mut back = self.back.lock().unwrap();
        if back.get(label).is_some_and(|p| Arc::ptr_eq(p, poll)) {
            back.remove(label);
        }
    }

    /// 小窗改了大小：紧跟着来的 Moved 不算拖动；正在轮询的这次也不算
    fn resized(&self, label: &str) {
        self.resized.lock().unwrap().insert(label.to_string());
        if let Some(poll) = self.back.lock().unwrap().get(label) {
            poll.resize.store(true, Ordering::SeqCst);
        }
    }

    /// 这次 Moved 是不是改大小带出来的（看过就清掉）
    fn take_resized(&self, label: &str) -> bool {
        self.resized.lock().unwrap().remove(label)
    }

    /// 窗口没了：不再跟随它、停掉它的轮询。拖出的记录留着，`tearoff_end` 来时照样补备用小窗
    fn forget(&self, label: &str) {
        if let Some(o) = self.out.lock().unwrap().as_ref().filter(|o| o.label == label) {
            o.done.store(true, Ordering::SeqCst);
        }
        if let Some(poll) = self.back.lock().unwrap().get(label) {
            poll.stop.store(true, Ordering::SeqCst);
        }
        self.resized.lock().unwrap().remove(label);
    }
}

/// 主窗口报标签栏的位置（布局变了就报）；`null` 表示现在不接受拖回。只认主窗口，别的窗口报了不理
#[tauri::command]
pub fn tearoff_zone(window: WebviewWindow, state: State<'_, Tearoff>, zone: Option<DropZone>) {
    if window.label() == MAIN {
        state.set_zone(zone);
    }
}

/// 开始拖出一个标签：拿备用小窗（没有就现建），标题、底色换好，标题栏中点对准指针亮出来（不抢焦点），之后跟着指针走，
/// 左键松开就停。返回小窗的标签名。只认主窗口。建窗口要等主线程，所以是 async
#[tauri::command]
pub async fn tearoff_begin(
    window: WebviewWindow,
    sessions: State<'_, SessionWindows>,
    tearoff: State<'_, Tearoff>,
    title: String,
    background: Option<String>,
) -> Result<String, String> {
    if window.label() != MAIN {
        return Err(ONLY_MAIN.into());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (sessions, tearoff, title, background);
        return Err(UNSUPPORTED.into());
    }
    #[cfg(target_os = "macos")]
    mac::begin(window.app_handle(), &sessions, &tearoff, &title, background)
}

/// 拖出结束：不再跟随。`keep` 为 false 销毁小窗；true 让它得到焦点（之后主窗口用 `session_window_give` 给包）。
/// 拖出用掉了备用小窗的，过一会儿再补一个。只认主窗口；只动小窗，备用的不动
#[tauri::command]
pub async fn tearoff_end(
    window: WebviewWindow,
    sessions: State<'_, SessionWindows>,
    tearoff: State<'_, Tearoff>,
    label: String,
    keep: bool,
) -> Result<(), String> {
    if window.label() != MAIN {
        return Err(ONLY_MAIN.into());
    }
    let app = window.app_handle();
    let ended = tearoff.end_out(&label);
    if label.starts_with(session_windows::PREFIX)
        && !sessions.is_spare(&label)
        && let Some(w) = app.get_webview_window(&label)
    {
        if keep {
            windows::reveal(&w);
        } else {
            let _ = w.destroy();
        }
    }
    // claim 拿走备用小窗时不补（拖动途中建窗口会卡主线程约 0.2 秒），拖完再补
    if let Some(background) = ended {
        session_windows::spare_fill_later(app, background);
    }
    Ok(())
}

/// 小窗挪了（lib.rs 的 `WindowEvent::Moved`，主线程）：左键按着、不是在改大小、不是拖出中跟着指针走、还没在轮询，
/// 就起拖回轮询
pub fn on_moved(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<Tearoff>() else { return };
    if state.take_resized(label) {
        return;
    }
    #[cfg(target_os = "macos")]
    mac::watch_back(app, &state, label);
}

/// 小窗改了大小（lib.rs 的 `WindowEvent::Resized`，主线程）：紧跟着来的 Moved 不算拖动
pub fn on_resized(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<Tearoff>() {
        state.resized(label);
    }
}

/// 窗口销毁（lib.rs 的 `Destroyed`）：停掉跟着它的线程和它的拖回轮询（轮询结束时透明度设回、主窗口的蓝线撤掉）
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<Tearoff>() {
        state.forget(label);
    }
}

/// Mac 上的跟随线程和拖回轮询（照拖动实验 ② ③ 的写法）。读指针、鼠标键在线程里；挪窗口、改透明度交给主线程
#[cfg(target_os = "macos")]
mod mac {
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use objc2::MainThreadMarker;
    use tauri::LogicalPosition;

    use super::*;
    use crate::pointer::{self, Origins, mac as sys};
    use crate::window_msg::{self, Mail};

    /// 拖出时多久读一次指针、挪一次窗口（实验 ②：挪窗口最长间隔 14～17 毫秒，跟手）
    const FOLLOW_TICK: Duration = Duration::from_millis(8);
    /// 拖回时多久读一次指针（实验 ③）
    const BACK_TICK: Duration = Duration::from_millis(16);
    /// 拖出开始后这么久还没读到左键按着：网页的松手早就到了，不跟了
    const NEVER_PRESSED: Duration = Duration::from_millis(500);
    /// 按住超过这么久不管了（线程要能收尾）
    const LIMIT: Duration = Duration::from_secs(60);
    /// 拖回时等主线程认窗口最多多久
    const MAIN_WAIT: Duration = Duration::from_millis(250);

    pub(super) fn begin(
        app: &AppHandle,
        sessions: &SessionWindows,
        tearoff: &Tearoff,
        title: &str,
        background: Option<String>,
    ) -> Result<String, String> {
        let screen_h = sys::screen_height(app);
        let w = session_windows::claim(app, sessions, title, background.as_deref())?;
        let label = w.label().to_string();
        // 先记下「正在跟随」再挪窗口：挪窗口会来 Moved，那时左键按着，不能当成拖回
        let done = tearoff.start_out(&label, background);
        let (at, _) = sys::pointer(screen_h);
        place(&w, at);
        let shown = w.clone();
        let _ = app.run_on_main_thread(move || sys::order_front(&shown));
        let app = app.clone();
        thread::spawn(move || follow(&app, &w, &done, screen_h));
        Ok(label)
    }

    /// 小窗标题栏的中点对准指针（和 `session_window_open` 给了位置时一样）
    fn place(w: &WebviewWindow, at: Pt) {
        let (x, y) = session_windows::centered_at(session_windows::Point { x: at.0, y: at.1 });
        let _ = w.set_position(LogicalPosition::new(x, y));
    }

    /// 跟随线程：每 8 毫秒读指针和鼠标键，交给主线程挪窗口（上一次还没挪完就只更新目标，不再排一次）
    fn follow(app: &AppHandle, w: &WebviewWindow, done: &Arc<AtomicBool>, screen_h: f64) {
        let started = Instant::now();
        let target = Arc::new(Mutex::new((0.0, 0.0)));
        let pending = Arc::new(AtomicBool::new(false));
        let mut seen = false;
        loop {
            thread::sleep(FOLLOW_TICK);
            if done.load(Ordering::SeqCst) {
                return;
            }
            let (pos, left) = sys::pointer(screen_h);
            seen |= left;
            let released = seen && !left;
            let elapsed = started.elapsed();
            if released || (!seen && elapsed > NEVER_PRESSED) || elapsed > LIMIT {
                if released {
                    // 停在松手的地方
                    let w = w.clone();
                    let _ = app.run_on_main_thread(move || place(&w, pos));
                }
                break;
            }
            if !left {
                continue;
            }
            *target.lock().unwrap() = pos;
            if pending.swap(true, Ordering::SeqCst) {
                continue;
            }
            let (w, target, pending, done) = (w.clone(), target.clone(), pending.clone(), done.clone());
            let _ = app.run_on_main_thread(move || {
                pending.store(false, Ordering::SeqCst);
                if !done.load(Ordering::SeqCst) {
                    place(&w, *target.lock().unwrap());
                }
            });
        }
        done.store(true, Ordering::SeqCst);
    }

    /// 小窗挪了（主线程）：看要不要起拖回轮询
    pub(super) fn watch_back(app: &AppHandle, state: &Tearoff, label: &str) {
        if !sys::left_pressed() || app.state::<SessionWindows>().is_spare(label) {
            return;
        }
        // 还藏着的小窗（刚建好、拖出前正在摆位置）挪了不算
        if !app.get_webview_window(label).is_some_and(|w| sys::showing(&w)) {
            return;
        }
        // 主窗口看不见（最小化、藏着、在别的桌面）就不接受拖回
        let Some(main) = app.get_webview_window(MAIN).filter(sys::showing) else { return };
        let Some(origin) = pointer::page_origin(&main, &app.state::<Origins>()) else { return };
        let Some(poll) = state.begin_back(label) else { return };
        let screen_h = sys::screen_height(app);
        let (app, label) = (app.clone(), label.to_string());
        thread::spawn(move || track_back(&app, &label, &poll, origin, screen_h));
    }

    /// 拖回轮询：每 16 毫秒读指针，对着的插入位置变了告诉主窗口，进出标签栏时改小窗的透明度，松手时还在标签栏上就告诉小窗。
    /// 指针在标签栏范围里时再交给主线程认一次被拖小窗下面最上层的窗口，是主窗口才算（标签栏被挡着不算）；
    /// 开始时就对着标签栏的要先离开一次才算（[`BackTrack`]）
    fn track_back(app: &AppHandle, label: &str, poll: &Arc<Back>, origin: Pt, screen_h: f64) {
        let state = app.state::<Tearoff>();
        let started = Instant::now();
        let mut track = BackTrack::default();
        let dropped = loop {
            thread::sleep(BACK_TICK);
            // 窗口没了；或者轮询起来以后才知道它是拖出中被跟随线程带着走的（拖出的记录晚了一步）
            if poll.stop.load(Ordering::SeqCst) || state.following(label) || started.elapsed() > LIMIT {
                break None;
            }
            let (pos, left) = sys::pointer(screen_h);
            let over = if poll.resize.load(Ordering::SeqCst) {
                None
            } else {
                state.slot(origin, pos).filter(|_| main_on_top(app, label))
            };
            if !left {
                break track.released(over);
            }
            let step = track.moved(over);
            if let Some(slot) = step.hover {
                window_msg::deliver(app, MAIN, Mail::TearoffHover { slot });
            }
            if let Some(faded) = step.fade {
                fade(app, label, if faded { HOVER_ALPHA } else { 1.0 });
            }
        };
        // 不管怎么结束的：透明度设回 1，主窗口的蓝线撤掉
        fade(app, label, 1.0);
        window_msg::deliver(app, MAIN, Mail::TearoffHover { slot: None });
        if let Some(slot) = dropped
            && !poll.stop.load(Ordering::SeqCst)
        {
            window_msg::deliver(app, label, Mail::TearoffDrop { slot });
        }
        state.end_back(label, poll);
    }

    /// 交给主线程查（`windowNumberAtPoint` 要主线程，实验 ⑤ 每次 0.1～0.3 毫秒）并等结果：被拖小窗 `label` 下面、
    /// 指针处最上层的是不是主窗口。主线程 0.25 秒没答复（正在建备用小窗这类）当成不是
    fn main_on_top(app: &AppHandle, label: &str) -> bool {
        let (tx, rx) = mpsc::channel();
        let (a, label) = (app.clone(), label.to_string());
        let asked = app.run_on_main_thread(move || {
            let on_top = MainThreadMarker::new().is_some_and(|mtm| {
                match (a.get_webview_window(&label), a.get_webview_window(MAIN)) {
                    (Some(dragged), Some(main)) => sys::top_below(&dragged, &main, mtm),
                    _ => false,
                }
            });
            let _ = tx.send(on_top);
        });
        asked.is_ok() && rx.recv_timeout(MAIN_WAIT).unwrap_or(false)
    }

    /// 交给主线程改小窗的透明度；窗口已经没了就算了
    fn fade(app: &AppHandle, label: &str, alpha: f64) {
        let (a, label) = (app.clone(), label.to_string());
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = a.get_webview_window(&label) {
                sys::set_alpha(&w, alpha);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 标签栏在网页里 (10, 0)，宽 600、高 38；插入位置在 10、110、210、310
    fn zone() -> DropZone {
        DropZone { x: 10.0, y: 0.0, width: 600.0, height: 38.0, slots: vec![10.0, 110.0, 210.0, 310.0] }
    }

    /// 上下各放宽 12 点：正好 12 点算，13 点不算
    #[test]
    fn slot_at_takes_12_points_above_and_below() {
        let z = zone();
        let o = (0.0, 0.0);
        assert_eq!(slot_at(&z, o, (120.0, 20.0)), Some(1));
        assert_eq!(slot_at(&z, o, (120.0, -12.0)), Some(1));
        assert_eq!(slot_at(&z, o, (120.0, -13.0)), None);
        assert_eq!(slot_at(&z, o, (120.0, 38.0 + 12.0)), Some(1));
        assert_eq!(slot_at(&z, o, (120.0, 38.0 + 13.0)), None);
        // 横向不放宽：标签栏左右两边之外不算
        assert_eq!(slot_at(&z, o, (9.0, 20.0)), None);
        assert_eq!(slot_at(&z, o, (10.0, 20.0)), Some(0));
        assert_eq!(slot_at(&z, o, (610.0, 20.0)), Some(3));
        assert_eq!(slot_at(&z, o, (611.0, 20.0)), None);
    }

    /// 横向取最近的插入位置；两个位置正中间取左边
    #[test]
    fn slot_at_picks_the_nearest_and_left_on_a_tie() {
        let z = zone();
        let o = (0.0, 0.0);
        assert_eq!(slot_at(&z, o, (59.0, 20.0)), Some(0));
        assert_eq!(slot_at(&z, o, (60.0, 20.0)), Some(0));
        assert_eq!(slot_at(&z, o, (61.0, 20.0)), Some(1));
        assert_eq!(slot_at(&z, o, (260.0, 20.0)), Some(2));
        // 最后一个之后的空白都归最后一个
        assert_eq!(slot_at(&z, o, (580.0, 20.0)), Some(3));
    }

    #[test]
    fn slot_at_without_slots_is_none() {
        let z = DropZone { slots: vec![], ..zone() };
        assert_eq!(slot_at(&z, (0.0, 0.0), (120.0, 20.0)), None);
    }

    /// 主窗口不在原点：网页左上角 = 外框左上角 + 网页报的偏移，标签栏按它换到屏幕上
    #[test]
    fn slot_at_converts_from_the_window_origin() {
        use crate::pointer::{offset_of, page_at};
        let z = zone();
        // 外框在 (300, 200)；网页报左上角在 (300, 200)（主窗口隐藏了系统标题栏，偏移为 0）
        let origin = page_at((300.0, 200.0), offset_of((300.0, 200.0), (300.0, 200.0)));
        assert_eq!(slot_at(&z, origin, (300.0 + 215.0, 200.0 + 20.0)), Some(2));
        assert_eq!(slot_at(&z, origin, (300.0 + 215.0, 200.0 - 12.0)), Some(2));
        assert_eq!(slot_at(&z, origin, (300.0 + 215.0, 200.0 - 13.0)), None);
        // 网页比外框低 32 点（带标题栏的窗口）：范围跟着往下挪
        let origin = page_at((300.0, 200.0), (0.0, 32.0));
        assert_eq!(slot_at(&z, origin, (300.0 + 215.0, 232.0 + 38.0 + 12.0)), Some(2));
        assert_eq!(slot_at(&z, origin, (300.0 + 215.0, 232.0 - 13.0)), None);
        // 屏幕原点在窗口右边（主窗口在副屏，坐标是负的）
        let origin = (-1600.0, 40.0);
        assert_eq!(slot_at(&z, origin, (-1600.0 + 115.0, 50.0)), Some(1));
    }

    /// 网页传来的 JSON 照接口表：{ x, y, width, height, slots }；null 表示不接受拖回；数不对的当成 null
    #[test]
    fn zone_comes_from_the_page_and_bad_numbers_are_dropped() {
        let z: Option<DropZone> =
            serde_json::from_str(r#"{"x":10,"y":0,"width":600,"height":38,"slots":[10,110,210,310]}"#).unwrap();
        assert_eq!(z, Some(zone()));
        let none: Option<DropZone> = serde_json::from_str("null").unwrap();
        assert_eq!(none, None);

        let state = Tearoff::default();
        state.set_zone(Some(zone()));
        assert_eq!(state.slot((0.0, 0.0), (120.0, 20.0)), Some(1));
        state.set_zone(Some(DropZone { width: f64::NAN, ..zone() }));
        assert_eq!(state.slot((0.0, 0.0), (120.0, 20.0)), None);
        state.set_zone(Some(DropZone { slots: vec![10.0, f64::INFINITY], ..zone() }));
        assert_eq!(state.slot((0.0, 0.0), (120.0, 20.0)), None);
        state.set_zone(Some(zone()));
        state.set_zone(None);
        assert_eq!(state.slot((0.0, 0.0), (120.0, 20.0)), None);
    }

    /// 小窗本来就压在主窗口的标签栏上（从主窗口错开放的第一个小窗），按住标题栏挪一下：开始时就对着标签栏，不算拖回，
    /// 不画蓝线、不变半透明，原地松手不放回；先离开范围一次再回来才算
    #[test]
    fn drag_back_starting_on_the_tab_bar_needs_to_leave_first() {
        let mut t = BackTrack::default();
        assert_eq!(t.moved(Some(1)), BackStep::default());
        assert_eq!(t.moved(Some(2)), BackStep::default());
        assert_eq!(t.released(Some(2)), None, "原地松手不放回");

        let mut t = BackTrack::default();
        assert_eq!(t.moved(Some(1)), BackStep::default());
        assert_eq!(t.moved(None), BackStep::default(), "离开范围：蓝线、透明度本来就没动");
        assert_eq!(t.moved(Some(2)), BackStep { hover: Some(Some(2)), fade: Some(true) });
        assert_eq!(t.released(Some(2)), Some(2));

        // 一上来就在范围里松手（只是单击了一下标题栏）
        let mut t = BackTrack::default();
        assert_eq!(t.released(Some(0)), None);
    }

    /// 从范围外拖进来：插入位置变了告诉主窗口，进出范围时改透明度；离开范围再松手不放回
    #[test]
    fn drag_back_from_outside_tracks_the_slot() {
        let mut t = BackTrack::default();
        assert_eq!(t.moved(None), BackStep::default());
        assert_eq!(t.moved(Some(0)), BackStep { hover: Some(Some(0)), fade: Some(true) });
        assert_eq!(t.moved(Some(0)), BackStep::default(), "没变不重发");
        assert_eq!(t.moved(Some(1)), BackStep { hover: Some(Some(1)), fade: None });
        assert_eq!(t.moved(None), BackStep { hover: Some(None), fade: Some(false) });
        assert_eq!(t.released(None), None);

        let mut t = BackTrack::default();
        t.moved(None);
        t.moved(Some(3));
        assert_eq!(t.released(Some(3)), Some(3));
    }

    /// 每个小窗同一时间只有一个拖回轮询；拖出中被跟随线程带着走时不起；拖出结束后可以起
    #[test]
    fn drag_back_is_one_per_window_and_not_while_following() {
        let state = Tearoff::default();
        let first = state.begin_back("session-1").unwrap();
        assert!(state.begin_back("session-1").is_none());
        assert!(state.begin_back("session-2").is_some());
        state.end_back("session-1", &first);
        assert!(state.begin_back("session-1").is_some());

        let done = state.start_out("session-3", None);
        assert!(state.following("session-3"));
        assert!(state.begin_back("session-3").is_none());
        // 跟随线程停了（松手）：之后再拖标题栏就是拖回
        done.store(true, Ordering::SeqCst);
        assert!(!state.following("session-3"));
        assert!(state.begin_back("session-3").is_some());
    }

    /// 同一时间只有一个拖出：新的开始时旧的不再跟随；`tearoff_end` 只认这次拖出的小窗，认得的交回补备用小窗用的底色
    #[test]
    fn only_one_tear_off_at_a_time() {
        let state = Tearoff::default();
        let a = state.start_out("session-1", Some("#1c1c1e".into()));
        let b = state.start_out("session-2", None);
        assert!(a.load(Ordering::SeqCst));
        assert!(!b.load(Ordering::SeqCst));
        assert!(!state.following("session-1"));
        assert!(state.following("session-2"));
        assert_eq!(state.end_out("session-1"), None);
        assert_eq!(state.end_out("session-2"), Some(None));
        assert!(b.load(Ordering::SeqCst));
        assert_eq!(state.end_out("session-2"), None);

        let c = state.start_out("session-4", Some("#ffffff".into()));
        assert_eq!(state.end_out("session-4"), Some(Some("#ffffff".into())));
        assert!(c.load(Ordering::SeqCst));
    }

    /// 改大小带出来的 Moved 不算拖动；正在轮询的那次改了大小也不算；窗口没了停掉轮询、不再跟随
    #[test]
    fn resizing_is_not_dragging_and_destroy_stops_everything() {
        let state = Tearoff::default();
        state.resized("session-1");
        assert!(state.take_resized("session-1"));
        assert!(!state.take_resized("session-1"));

        let poll = state.begin_back("session-1").unwrap();
        state.resized("session-1");
        assert!(poll.resize.load(Ordering::SeqCst));

        let other = state.begin_back("session-2").unwrap();
        let done = state.start_out("session-3", None);
        state.forget("session-2");
        state.forget("session-3");
        assert!(other.stop.load(Ordering::SeqCst));
        assert!(!poll.stop.load(Ordering::SeqCst));
        assert!(done.load(Ordering::SeqCst));
        // 拖出的记录留着：tearoff_end 晚到时照样补备用小窗
        assert_eq!(state.end_out("session-3"), Some(None));
    }
}
