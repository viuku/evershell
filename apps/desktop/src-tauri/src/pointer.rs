//! 指针和网页在屏幕上的位置：拖出标签、小窗拖回主窗口、跨窗口拖文件共用（docs/specs/tab-windows.md「拖动」）。
//!
//! 坐标一律是「逻辑点、全局、主屏左上角为原点」，和 tao 设窗口位置、网页的 `screenX`/`screenY` 一样。
//!
//! - **网页左上角在屏幕上哪里**：不能用 `inner_position`。有标题栏的窗口上网页视图从外框顶边开始，系统再把网页内容往下
//!   让出标题栏，`inner_position`、网页视图的位置都量不出这一段（拖动实验 ③，2026-12-16 所有者试出来的）。所以由网页在
//!   指针移动时量 `screenX - clientX`、`screenY - clientY` 报上来（`window_origin`），这里存成「相对窗口外框左上角的偏移」
//!   （按窗口标签名，窗口销毁时删），之后一律 `outer_position + 偏移`，窗口挪了也对。没报过按 0：主窗口、小窗都隐藏了
//!   系统标题栏，网页本来就从外框顶边开始。
//! - **Mac 上读指针、鼠标键，挪窗口、改透明度、认指针下面的窗口**在 [`mac`] 里，照拖动实验（2026-12，docs/handbook/pitfalls.md
//!   「桌面端（Tauri）」）在所有者的 Mac 上验证过的写法：读指针和鼠标键哪个线程都能调；其余的只能在主线程上调。

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::session_windows;
use crate::windows::MAIN;

/// 屏幕上（或网页里）的一点，逻辑点
pub type Pt = (f64, f64);

/// 各窗口网页左上角相对窗口外框左上角的偏移，按窗口标签名记（lib.rs 里 manage）
#[derive(Default)]
pub struct Origins {
    offsets: Mutex<HashMap<String, Pt>>,
}

impl Origins {
    fn set(&self, label: &str, offset: Pt) {
        self.offsets.lock().unwrap().insert(label.to_string(), offset);
    }

    /// 没报过按 0
    pub fn get(&self, label: &str) -> Pt {
        self.offsets.lock().unwrap().get(label).copied().unwrap_or((0.0, 0.0))
    }

    fn remove(&self, label: &str) {
        self.offsets.lock().unwrap().remove(label);
    }
}

/// 网页报的自己左上角（屏幕坐标）换成相对窗口外框左上角的偏移
pub fn offset_of(page: Pt, outer: Pt) -> Pt {
    (page.0 - outer.0, page.1 - outer.1)
}

/// 窗口外框左上角加上偏移：网页左上角的屏幕坐标
pub fn page_at(outer: Pt, offset: Pt) -> Pt {
    (outer.0 + offset.0, outer.1 + offset.1)
}

/// 屏幕上的一点换成网页里的坐标（CSS 像素，相对网页左上角）
pub fn to_page(screen: Pt, page_origin: Pt) -> Pt {
    (screen.0 - page_origin.0, screen.1 - page_origin.1)
}

/// 认「某点下面是哪个窗口」时用的点：夹进窗口外框 `frame`（左、上或下、宽、高，和点同一个坐标系）里，离边至少 1 点。
/// 拖回时标签栏上方放宽的那几点在主窗口外框以外，夹进来才查得到主窗口
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn clamp_into(p: Pt, frame: (f64, f64, f64, f64)) -> Pt {
    const EDGE: f64 = 1.0;
    let (left, top, width, height) = frame;
    // 不用 f64::clamp：窗口窄到 2 点以内时下限比上限大，clamp 会 panic
    let fit = |v: f64, lo: f64, len: f64| v.max(lo + EDGE).min(lo + len - EDGE);
    (fit(p.0, left, width), fit(p.1, top, height))
}

/// 会报位置、能当拖动目标的窗口：主窗口和小窗
pub fn is_session_or_main(label: &str) -> bool {
    label == MAIN || label.starts_with(session_windows::PREFIX)
}

/// 窗口外框左上角的屏幕坐标。在主线程上调是直接读；在别的线程上调会等主线程
pub(crate) fn outer_origin(w: &WebviewWindow) -> Option<Pt> {
    let s = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?;
    Some((f64::from(p.x) / s, f64::from(p.y) / s))
}

/// 网页左上角的屏幕坐标：外框左上角加上网页报过的偏移
pub(crate) fn page_origin(w: &WebviewWindow, origins: &Origins) -> Option<Pt> {
    Some(page_at(outer_origin(w)?, origins.get(w.label())))
}

/// 网页报自己左上角的屏幕坐标（指针事件的 `screenX - clientX`、`screenY - clientY`）。只认主窗口和小窗，别的窗口报了不理。
/// 同步命令（主线程），读窗口位置不用等
#[tauri::command]
pub fn window_origin(window: WebviewWindow, state: State<'_, Origins>, x: f64, y: f64) {
    let label = window.label();
    if !is_session_or_main(label) || !x.is_finite() || !y.is_finite() {
        return;
    }
    if let Some(outer) = outer_origin(&window) {
        state.set(label, offset_of((x, y), outer));
    }
}

/// 窗口销毁（lib.rs 的 `Destroyed`）：忘掉它报的偏移
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<Origins>() {
        state.remove(label);
    }
}

/// Mac 上的系统调用（照拖动实验验证过的写法）。NSEvent 的指针坐标以主屏左下角为原点，用主屏高度翻成左上角为原点（tao 也这样翻）
#[cfg(target_os = "macos")]
pub(crate) mod mac {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSWindow};
    use tauri::{AppHandle, Manager, WebviewWindow};

    use super::Pt;

    /// 主屏（带菜单栏那块）的高度，单位点。不在主线程上调会等主线程，轮询线程里别调
    pub fn screen_height(app: &AppHandle) -> f64 {
        app.primary_monitor().ok().flatten().map(|m| f64::from(m.size().height) / m.scale_factor()).unwrap_or(0.0)
    }

    /// 指针位置（屏幕坐标）和左键是否按着。不经过主线程，哪个线程都能调
    pub fn pointer(screen_h: f64) -> (Pt, bool) {
        let p = NSEvent::mouseLocation();
        ((p.x, screen_h - p.y), left_pressed())
    }

    /// 左键现在是不是按着。哪个线程都能调
    pub fn left_pressed() -> bool {
        NSEvent::pressedMouseButtons() & 1 == 1
    }

    /// 拿窗口的 NSWindow 做点事。只在主线程上做，别的线程上什么也不做、返回 None
    fn with_ns<R>(w: &WebviewWindow, f: impl FnOnce(&NSWindow) -> R) -> Option<R> {
        MainThreadMarker::new()?;
        let ptr = w.ns_window().ok()?;
        // SAFETY: 在主线程上（上面核对过）；ns_window 是这个窗口还活着的 NSWindow
        let ns: &NSWindow = unsafe { &*ptr.cast::<NSWindow>() };
        Some(f(ns))
    }

    /// 改窗口透明度（1 是不透明）。主线程
    pub fn set_alpha(w: &WebviewWindow, alpha: f64) {
        with_ns(w, |ns| ns.setAlphaValue(alpha));
    }

    /// 亮出窗口、放到最前，但不让它得到焦点（tao 的 show 会让它变成主窗口，拖出时会打断主窗口里的拖动）。主线程
    pub fn order_front(w: &WebviewWindow) {
        with_ns(w, |ns| ns.orderFront(None));
    }

    /// 窗口看得见：没藏、没最小化、在当前桌面上。主线程
    pub fn showing(w: &WebviewWindow) -> bool {
        with_ns(w, |ns| ns.isVisible() && !ns.isMiniaturized() && ns.isOnActiveSpace()).unwrap_or(false)
    }

    /// 指针现在的位置（屏幕坐标），和指针下面最上层的窗口是不是我们的、是哪个（标签名）。别的应用的窗口挡在上面、
    /// 指针在桌面上时为 None。`windowNumberAtPoint` 要主线程（实验 ⑤：每次 0.1～0.3 毫秒）
    pub fn window_under(app: &AppHandle, mtm: MainThreadMarker, screen_h: f64) -> (Pt, Option<String>) {
        let p = NSEvent::mouseLocation();
        let at = (p.x, screen_h - p.y);
        let number = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(p, 0, mtm);
        let label = app
            .webview_windows()
            .into_iter()
            .find(|(_, w)| with_ns(w, |ns| ns.isVisible() && ns.windowNumber() == number).unwrap_or(false))
            .map(|(label, _)| label);
        (at, label)
    }

    /// 指针处（夹进 `target` 的外框里，见 [`super::clamp_into`]）、`above` 下面最上层的窗口是不是 `target`。
    /// 拖回时用：`above` 是被拖的小窗，`target` 是主窗口；主窗口的标签栏被别的窗口（另一个小窗、别的应用）挡着时为 false。
    /// 写法同实验 ⑤（`windowNumberAtPoint` 带 below）。主线程
    pub fn top_below(above: &WebviewWindow, target: &WebviewWindow, mtm: MainThreadMarker) -> bool {
        let Some(below) = with_ns(above, |ns| ns.windowNumber()) else { return false };
        let Some((number, f)) = with_ns(target, |ns| (ns.windowNumber(), ns.frame())) else { return false };
        // 系统的坐标（主屏左下角为原点）里夹，不用翻；点的类型直接用读到的指针位置改
        let mut p = NSEvent::mouseLocation();
        (p.x, p.y) = super::clamp_into((p.x, p.y), (f.origin.x, f.origin.y, f.size.width, f.size.height));
        NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(p, below, mtm) == number
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 网页左上角：窗口不在原点、带标题栏时，存的偏移换算回来正确；窗口挪了以后用新的外框位置照样对
    #[test]
    fn page_origin_follows_the_window() {
        // 外框在 (200, 100)，网页自己量出左上角在 (200, 132)：系统让出了 32 点的标题栏
        let offset = offset_of((200.0, 132.0), (200.0, 100.0));
        assert_eq!(offset, (0.0, 32.0));
        assert_eq!(page_at((200.0, 100.0), offset), (200.0, 132.0));
        // 窗口挪到 (500, 300)：不用重新量
        let page = page_at((500.0, 300.0), offset);
        assert_eq!(page, (500.0, 332.0));
        // 指针在屏幕 (600, 400)，网页里是 (100, 68)
        assert_eq!(to_page((600.0, 400.0), page), (100.0, 68.0));
        // 副屏在主屏左边、上边时坐标是负的
        assert_eq!(to_page((-1500.0, -20.0), page_at((-1800.0, -100.0), (0.0, 0.0))), (300.0, 80.0));
    }

    /// 没报过偏移按 0；报过的按窗口分开记；窗口没了就忘掉
    #[test]
    fn offsets_are_per_window_and_default_to_zero() {
        let state = Origins::default();
        assert_eq!(state.get(MAIN), (0.0, 0.0));
        state.set("session-1", (0.0, 32.0));
        assert_eq!(state.get("session-1"), (0.0, 32.0));
        assert_eq!(state.get(MAIN), (0.0, 0.0));
        state.remove("session-1");
        assert_eq!(state.get("session-1"), (0.0, 0.0));
    }

    /// 拖回时认主窗口有没有被挡住：指针在主窗口外框上方（标签栏上方放宽的那几点）时夹到外框顶边往里 1 点，
    /// 别的方向同理；外框里面的点不动
    #[test]
    fn probe_point_is_clamped_into_the_frame() {
        let frame = (100.0, 50.0, 800.0, 600.0);
        assert_eq!(clamp_into((300.0, 200.0), frame), (300.0, 200.0));
        assert_eq!(clamp_into((300.0, 40.0), frame), (300.0, 51.0));
        assert_eq!(clamp_into((300.0, 50.0), frame), (300.0, 51.0));
        assert_eq!(clamp_into((300.0, 700.0), frame), (300.0, 649.0));
        assert_eq!(clamp_into((40.0, 200.0), frame), (101.0, 200.0));
        assert_eq!(clamp_into((950.0, 30.0), frame), (899.0, 51.0));
        // 副屏在左边、上边时坐标是负的
        assert_eq!(clamp_into((-1500.0, -820.0), (-1600.0, -800.0, 1200.0, 780.0)), (-1500.0, -799.0));
    }

    #[test]
    fn only_main_and_session_windows_count() {
        assert!(is_session_or_main(MAIN));
        assert!(is_session_or_main("session-3"));
        assert!(!is_session_or_main("editor"));
        assert!(!is_session_or_main("manager"));
        assert!(!is_session_or_main("lab-probe-1"));
    }
}
