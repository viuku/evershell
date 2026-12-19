//! 串流画面的显示：插在 WKWebView 下面的原生视图（CAMetalLayer），网页那块透明、视频从下面透上来。
//! 网页的 `requestAnimationFrame` 固定每秒 60 次，画在网页里到不了高帧率（docs/specs/high-performance-v2.md「显示：解码和 120 帧上屏」）。
//!
//! **摆放**：界面用 CSS 坐标（相对网页左上角）调 [`StreamView::set_rect`]；这里换成窗口坐标再换成网页父视图的坐标。
//! 网页左上角在窗口里哪儿：界面报过（`pointer::Origins`，指针移动时量的）就用它；没报过时，标题栏透明的窗口
//! （EverShell 的主窗口和小窗都是）网页从外框顶边开始，标题栏不透明的窗口从 `contentLayoutRect` 的上边开始
//! （hfr-lab 试验里直接拿视图坐标换算，整体偏了 32 点）。画面等比缩放、四周黑边，按窗口的 Retina 倍数画。
//!
//! **什么时候画**：不用 display link 按屏幕刷新去取，而是「解完就画，但同一时刻最多有 2～3 帧在等上屏」
//! （`Pacer`）。2026-12-18 在所有者的 M4 Pro（120 Hz）上量过（hfr-lab 的 lab2.m，窗口在网页下面、2560×1440）：
//!
//! | 做法 | 每秒上屏 | 解完到上屏（中位数） |
//! |---|---|---|
//! | 解完立刻画（原试验，3 个 drawable） | 120 | 25～47 毫秒，每轮不同 |
//! | display link 取最新一帧（原试验） | 120 | 28 毫秒 |
//! | CAMetalDisplayLink（`preferredFrameLatency` 1 或 2） | 120 | 45 毫秒（系统把目标时刻排在 5 帧以后） |
//! | 解完就画，最多 3 帧在途 | 120 | 20 毫秒，帧间隔全是 8.33 毫秒 |
//! | 同上，每秒只来 20 帧（量「立刻画」本身要多久） | 20 | 20 毫秒 |
//!
//! 原来忽高忽低的原因：喂帧和屏幕刷新同频时，排在系统里等上屏的帧一旦多出来就再也消不掉（来一帧走一帧），
//! 多排几帧就多几个刷新周期。限住「在途」的帧数（交给系统、还没收到上屏通知的），多出来的新帧顶掉还没画的旧帧，
//! 就不会排队；在途上限按「上屏至少要多久 ÷ 刷新周期」取整（120 Hz 时 3，60 Hz 时 2）。窗口模式下系统合成
//! 本身要约 2.4 个刷新周期（20 毫秒），这一段省不掉，所以目标是「不比立刻画慢」。
//!
//! 帧率高于屏幕刷新率时（比如 180 帧放在 120 Hz 屏上），改成不等垂直同步交给系统（`displaySyncEnabled = NO`）：
//! 合成器每次只取最新的一帧，多出来的自然被顶掉。同一台机器上量到中位数 8 毫秒（同步时 29 毫秒），不会撕裂，
//! 因为窗口模式下系统总要合成。帧率不高于屏幕时仍用同步：不同步虽然中位数也低，但一会儿 8 毫秒一会儿 20 毫秒，
//! 有约 15% 的帧重复或跳过，画面不匀。[`PresentMode`] 可以强制选一种。
//!
//! **上屏计数**：每帧挂 `addPresentedHandler`，系统给出真正显示的时刻才算一帧（`presentedTime` 为 0 是被顶掉了）。
//!
//! 所有 AppKit 调用都在主线程；Metal 的绘制在自己的线程。窗口关掉时停止绘制，视图随 [`StreamView`] 释放。

use std::collections::VecDeque;

use serde::Serialize;

/// 本机窗口所在屏幕：刷新率（每秒多少次）和像素（按 Retina 倍数算的实际像素，界面要的 `LocalDisplay`）
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDisplay {
    pub refresh_rate: f64,
    pub width: u32,
    pub height: u32,
}

/// 矩形。CSS 坐标时原点在左上角，窗口坐标时原点在左下角（AppKit 的习惯）
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 网页里的矩形（CSS 像素，相对网页左上角）换成窗口坐标（点，原点在窗口外框左下角）。
/// `page_offset` 是网页左上角相对窗口外框左上角的偏移（往右、往下为正），`frame_height` 是窗口外框的高
pub fn css_to_window(css: Rect, page_offset: (f64, f64), frame_height: f64) -> Rect {
    Rect {
        x: page_offset.0 + css.x,
        y: frame_height - (page_offset.1 + css.y) - css.height,
        width: css.width,
        height: css.height,
    }
}

/// 网页给的矩形是否能用：有限的数、不是负的大小、不离谱地大
pub fn sane_rect(css: Rect) -> bool {
    const LIMIT: f64 = 100_000.0;
    [css.x, css.y, css.width, css.height].iter().all(|v| v.is_finite() && v.abs() <= LIMIT) && css.width >= 0.0 && css.height >= 0.0
}

/// 交给系统的方式
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PresentMode {
    /// 帧率高于屏幕刷新率时不等垂直同步，否则等（默认）
    #[default]
    Auto,
    /// 总是等垂直同步：画面最匀
    Smooth,
    /// 总是不等：延迟最低，画面可能不匀
    LowLatency,
}

/// 「上屏至少要多久」没量到之前按 20 毫秒算（见模块说明里的表）
const DEFAULT_FLOOR: f64 = 0.020;
/// 只看最近这么久的上屏耗时
const FLOOR_WINDOW: f64 = 2.0;
/// CAMetalLayer 最多 3 个 drawable，在途的帧不会超过它
const MAX_IN_FLIGHT: usize = 3;

/// 决定画不画、怎么交给系统。不碰系统接口，单独测试
pub struct Pacer {
    mode: PresentMode,
    /// 刷新周期（秒）
    refresh: f64,
    last_arrival: Option<f64>,
    /// 解出画面的平均间隔（指数平均），用来判断帧率是否高于屏幕
    interval: Option<f64>,
    fast: bool,
    /// 最近的「交给系统 → 上屏」耗时
    presented: VecDeque<(f64, f64)>,
}

impl Pacer {
    pub fn new(refresh_rate: f64) -> Self {
        let mut pacer = Self { mode: PresentMode::Auto, refresh: 1.0 / 60.0, last_arrival: None, interval: None, fast: false, presented: VecDeque::new() };
        pacer.set_refresh_rate(refresh_rate);
        pacer
    }

    /// 屏幕刷新率变了（换了屏幕）。不合理的值按 60
    pub fn set_refresh_rate(&mut self, hz: f64) {
        let hz = if hz.is_finite() && (20.0..=1000.0).contains(&hz) { hz } else { 60.0 };
        self.refresh = 1.0 / hz;
        // 换了刷新率，原来量的耗时不作数
        self.presented.clear();
        self.update_fast();
    }

    pub fn set_mode(&mut self, mode: PresentMode) {
        self.mode = mode;
    }

    /// 解出一帧（`now` 是 `host_seconds`）
    pub fn on_frame(&mut self, now: f64) {
        if let Some(prev) = self.last_arrival {
            let gap = now - prev;
            // 停顿超过 0.1 秒的间隔不算进平均：那是网络或画面静止，不是帧率
            if gap > 0.0 && gap < 0.1 {
                self.interval = Some(self.interval.map_or(gap, |avg| avg + (gap - avg) * 0.1));
            }
        }
        self.last_arrival = Some(now);
        self.update_fast();
    }

    fn update_fast(&mut self) {
        // 留一段回差，免得帧率刚好在屏幕刷新率附近时来回切
        if let Some(avg) = self.interval {
            if !self.fast && avg < 0.9 * self.refresh {
                self.fast = true;
            } else if self.fast && avg > 0.97 * self.refresh {
                self.fast = false;
            }
        }
    }

    /// 交给系统时等不等垂直同步
    pub fn display_sync(&self) -> bool {
        match self.mode {
            PresentMode::Smooth => true,
            PresentMode::LowLatency => false,
            PresentMode::Auto => !self.fast,
        }
    }

    /// 一帧上屏了：从交给系统到上屏用了 `latency` 秒
    pub fn on_presented(&mut self, now: f64, latency: f64) {
        if !(latency.is_finite() && latency > 0.0 && latency < 1.0) {
            return;
        }
        self.presented.push_back((now, latency));
        while self.presented.front().is_some_and(|&(at, _)| now - at > FLOOR_WINDOW) || self.presented.len() > 1024 {
            self.presented.pop_front();
        }
    }

    /// 同一时刻最多几帧在途：上屏至少要几个刷新周期就放几帧，2～3
    pub fn in_flight_limit(&self) -> usize {
        let floor = self.presented.iter().map(|&(_, latency)| latency).fold(f64::INFINITY, f64::min);
        let floor = if floor.is_finite() { floor } else { DEFAULT_FLOOR };
        ((floor / self.refresh - 0.05).ceil() as usize).clamp(2, MAX_IN_FLIGHT)
    }
}

/// 最近一段的耗时，取中位数
#[derive(Default)]
pub struct Latencies(VecDeque<f64>);

impl Latencies {
    const KEEP: usize = 240;

    pub fn push(&mut self, seconds: f64) {
        if seconds.is_finite() && (0.0..10.0).contains(&seconds) {
            self.0.push_back(seconds);
            if self.0.len() > Self::KEEP {
                self.0.pop_front();
            }
        }
    }

    /// 中位数，毫秒
    pub fn median_ms(&self) -> Option<f64> {
        if self.0.is_empty() {
            return None;
        }
        let mut sorted: Vec<f64> = self.0.iter().copied().collect();
        sorted.sort_by(f64::total_cmp);
        Some(sorted[sorted.len() / 2] * 1000.0)
    }
}

/// 显示的累计计数
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ViewStats {
    /// 真正显示到屏幕上的帧数
    pub presented: u64,
    /// 画了、交给系统的帧数
    pub rendered: u64,
    /// 还没画就被更新的一帧顶掉的（帧率高于屏幕、或者看不见时）
    pub replaced: u64,
    /// 交给系统了却没显示的（被后面的一帧顶掉）
    pub skipped: u64,
    /// 最近一段的中位数：解完 → 上屏、收齐数据 → 上屏（毫秒）
    pub decode_to_present_ms: Option<f64>,
    pub receive_to_present_ms: Option<f64>,
    /// 现在是不是不等垂直同步
    pub low_latency: bool,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ViewError {
    #[error("本机不支持高性能模式的画面显示")]
    Unsupported,
    #[error("无法显示画面：{0}")]
    Window(String),
    #[error("无法显示画面：显卡初始化失败（{0}）")]
    Metal(String),
}

#[cfg(target_os = "macos")]
pub use mac::{DisplayWatch, StreamView, local_display, watch_display};

#[cfg(not(target_os = "macos"))]
mod unsupported {
    use std::sync::Arc;

    use tauri::WebviewWindow;

    use super::{LocalDisplay, PresentMode, Rect, ViewError, ViewStats};
    use crate::stream::video::{DecodedFrame, FrameSink};

    /// 其他平台的占位：原生视图只做了 Mac 版
    pub struct StreamView {
        _private: (),
    }

    struct Discard;

    impl FrameSink for Discard {
        fn frame(&self, _frame: DecodedFrame) {}
    }

    impl StreamView {
        pub fn attach(_window: &WebviewWindow) -> Result<Self, ViewError> {
            Err(ViewError::Unsupported)
        }

        pub fn set_rect(&self, _css: Rect, _visible: bool) {}

        pub fn set_mode(&self, _mode: PresentMode) {}

        pub fn sink(&self) -> Arc<dyn FrameSink> {
            Arc::new(Discard)
        }

        pub fn stats(&self) -> ViewStats {
            ViewStats::default()
        }
    }

    pub struct DisplayWatch {
        _private: (),
    }

    pub fn local_display(_window: &WebviewWindow) -> Result<LocalDisplay, ViewError> {
        Err(ViewError::Unsupported)
    }

    pub fn watch_display(_window: &WebviewWindow, _changed: impl Fn() + Send + Sync + 'static) -> Result<DisplayWatch, ViewError> {
        Err(ViewError::Unsupported)
    }
}
#[cfg(not(target_os = "macos"))]
pub use unsupported::{DisplayWatch, StreamView, local_display, watch_display};

#[cfg(target_os = "macos")]
mod mac {
    use std::collections::VecDeque;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, mpsc};
    use std::thread::JoinHandle;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSApplicationDidChangeScreenParametersNotification, NSView, NSWindow,
        NSWindowDidChangeBackingPropertiesNotification, NSWindowDidChangeScreenNotification, NSWindowOrderingMode,
    };
    use objc2_core_foundation::{CFRetained, CGSize};
    use objc2_core_graphics::{CGColor, CGColorSpace, kCGColorBlack, kCGColorSpaceSRGB};
    use objc2_core_video::{
        CVMetalTexture, CVMetalTextureCache, CVMetalTextureGetTexture, CVPixelBufferGetHeight,
        CVPixelBufferGetHeightOfPlane, CVPixelBufferGetPlaneCount, CVPixelBufferGetWidth, CVPixelBufferGetWidthOfPlane,
        kCVReturnSuccess,
    };
    use objc2_foundation::{
        NSAlignmentOptions, NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue, NSPoint, NSRect,
        NSSize, NSString,
    };
    use objc2_metal::{
        MTLCommandBuffer, MTLCommandEncoder, MTLCommandQueue, MTLCreateSystemDefaultDevice, MTLDevice, MTLDrawable,
        MTLLibrary, MTLLoadAction, MTLPixelFormat, MTLPrimitiveType, MTLRenderCommandEncoder, MTLRenderPassDescriptor,
        MTLRenderPipelineDescriptor, MTLRenderPipelineState, MTLStoreAction,
    };
    use objc2_quartz_core::{CAMetalDrawable, CAMetalLayer, CATransaction, kCAGravityResizeAspect};
    use tauri::{Manager, WebviewWindow, WindowEvent};

    use super::{Latencies, LocalDisplay, Pacer, PresentMode, Rect, ViewError, ViewStats, css_to_window, sane_rect};
    use crate::stream::host_seconds;
    use crate::stream::video::{DecodedFrame, FrameSink};

    /// 主线程等多久算没响应
    const MAIN_TIMEOUT: Duration = Duration::from_secs(5);
    /// 交给系统后这么久还没收到上屏通知（窗口被挡住、最小化时系统可能一直不通知），就不再算它在途
    const IN_FLIGHT_EXPIRY: f64 = 0.25;

    /// 只能在主线程上碰的东西，借 Send 的名义带到别的线程去再带回主线程用。从不在别的线程上解引用或释放
    struct MainOnly<T>(T);
    // SAFETY: 只在主线程上（经 run_on_main_thread、with_webview 的闭包，且核对过 MainThreadMarker）访问和释放里面的值
    unsafe impl<T> Send for MainOnly<T> {}

    /// 绘制线程独占的 Metal 对象。CAMetalLayer 的 nextDrawable、drawableSize、displaySyncEnabled 按文档可以在绘制线程上用
    struct SendBox<T>(T);
    // SAFETY: 见上；设备、命令队列、管线、纹理缓存本身就是线程安全的
    unsafe impl<T> Send for SendBox<T> {}

    /// 在主线程上做一件事并等它做完。已经在主线程上就直接做
    fn on_main<R: Send + 'static>(
        window: &WebviewWindow,
        f: impl FnOnce(MainThreadMarker) -> R + Send + 'static,
    ) -> Result<R, ViewError> {
        if let Some(mtm) = MainThreadMarker::new() {
            return Ok(f(mtm));
        }
        let (tx, rx) = mpsc::sync_channel(1);
        window
            .run_on_main_thread(move || {
                if let Some(mtm) = MainThreadMarker::new() {
                    let _ = tx.send(f(mtm));
                }
            })
            .map_err(|e| ViewError::Window(e.to_string()))?;
        rx.recv_timeout(MAIN_TIMEOUT).map_err(|_| ViewError::Window("主线程没有响应".into()))
    }

    // ------------------------------------------------------------ 本机屏幕

    fn display_of(window: &NSWindow) -> Option<LocalDisplay> {
        let screen = window.screen()?;
        let scale = screen.backingScaleFactor();
        let size = screen.frame().size;
        Some(LocalDisplay {
            refresh_rate: screen.maximumFramesPerSecond() as f64,
            width: (size.width * scale).round() as u32,
            height: (size.height * scale).round() as u32,
        })
    }

    fn ns_window(window: &WebviewWindow, _mtm: MainThreadMarker) -> Option<&NSWindow> {
        let ptr = window.ns_window().ok()?;
        // SAFETY: 在主线程上（有 MainThreadMarker）；ns_window 是这个窗口还活着的 NSWindow，借用不超过本次调用
        unsafe { ptr.cast::<NSWindow>().as_ref() }
    }

    /// 窗口所在屏幕的刷新率和像素。不能在主线程上调用之外的限制：哪个线程都行
    pub fn local_display(window: &WebviewWindow) -> Result<LocalDisplay, ViewError> {
        let w = window.clone();
        on_main(window, move |mtm| ns_window(&w, mtm).and_then(display_of))?
            .ok_or_else(|| ViewError::Window("窗口不在任何屏幕上".into()))
    }

    type Observer = Retained<ProtocolObject<dyn NSObjectProtocol>>;

    /// 屏幕变化的通知：窗口换了屏幕、Retina 倍数变了、显示器设置（分辨率、刷新率）变了。丢掉即停止
    pub struct DisplayWatch {
        observers: Option<MainOnly<Vec<Observer>>>,
        window: WebviewWindow,
    }

    /// 屏幕变了时在主线程上调 `changed`。界面拿到通知后再调 [`local_display`] 取新的值
    pub fn watch_display(window: &WebviewWindow, changed: impl Fn() + Send + Sync + 'static) -> Result<DisplayWatch, ViewError> {
        let w = window.clone();
        let changed = Arc::new(changed);
        let observers = on_main(window, move |mtm| {
            let ns = ns_window(&w, mtm)?;
            let center = NSNotificationCenter::defaultCenter();
            let queue = NSOperationQueue::mainQueue();
            let mut observers = Vec::new();
            // SAFETY: 系统提供的通知名常量
            let names = unsafe {
                [
                    (NSWindowDidChangeScreenNotification, true),
                    (NSWindowDidChangeBackingPropertiesNotification, true),
                    (NSApplicationDidChangeScreenParametersNotification, false),
                ]
            };
            for (name, own_window) in names {
                let changed = changed.clone();
                let block = RcBlock::new(move |_note: NonNull<NSNotification>| changed());
                let object = own_window.then(|| ns as &objc2::runtime::AnyObject);
                // SAFETY: 名字、对象、队列、回调都有效；回调只调用 Send + Sync 的闭包
                let observer = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), object, Some(&queue), &block) };
                observers.push(observer);
            }
            Some(MainOnly(observers))
        })?
        .ok_or_else(|| ViewError::Window("窗口已关闭".into()))?;
        Ok(DisplayWatch { observers: Some(observers), window: window.clone() })
    }

    impl Drop for DisplayWatch {
        fn drop(&mut self) {
            let Some(observers) = self.observers.take() else { return };
            let remove = move || {
                let observers = observers;
                let center = NSNotificationCenter::defaultCenter();
                for observer in &observers.0 {
                    let observer: &objc2::runtime::AnyObject = observer.as_ref();
                    // SAFETY: 观察者是 addObserverForName 返回的那个
                    unsafe { center.removeObserver(observer) };
                }
            };
            if MainThreadMarker::new().is_some() {
                remove();
            } else if let Err(e) = self.window.run_on_main_thread(remove) {
                // 应用正在退出，主线程不再接活：观察者随进程结束
                log::debug!("无法移除屏幕变化的通知：{e}");
            }
        }
    }

    // ------------------------------------------------------------ 视图

    struct State {
        /// 解出来、还没画的最新一帧
        pending: Option<DecodedFrame>,
        visible: bool,
        closed: bool,
        stop: bool,
        pacer: Pacer,
        /// 交给系统、还没收到上屏通知的帧：编号、交出的时刻
        in_flight: VecDeque<(u64, f64)>,
        next_id: u64,
        decode_to_present: Latencies,
        receive_to_present: Latencies,
        low_latency: bool,
    }

    struct Shared {
        state: Mutex<State>,
        wake: Condvar,
        presented: AtomicU64,
        rendered: AtomicU64,
        replaced: AtomicU64,
        skipped: AtomicU64,
        /// 上一次摆放失败了（只在失败、恢复时各记一笔日志）
        place_failed: AtomicBool,
    }

    impl Shared {
        fn state(&self) -> MutexGuard<'_, State> {
            self.state.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    struct Sink(Arc<Shared>);

    impl FrameSink for Sink {
        fn frame(&self, frame: DecodedFrame) {
            let mut state = self.0.state();
            state.pacer.on_frame(host_seconds());
            if state.pending.replace(frame).is_some() {
                self.0.replaced.fetch_add(1, Ordering::Relaxed);
            }
            drop(state);
            self.0.wake.notify_one();
        }
    }

    /// 一个窗口上的串流画面。丢掉时停止绘制、从窗口上拿掉视图
    pub struct StreamView {
        shared: Arc<Shared>,
        window: WebviewWindow,
        view: Option<MainOnly<Retained<NSView>>>,
        thread: Option<JoinHandle<()>>,
        _watch: Option<DisplayWatch>,
    }

    impl StreamView {
        /// 在 `window` 上建视图，插在网页下面，先藏着，等 [`set_rect`](Self::set_rect) 给位置。
        /// 网页的底色设成透明（Tauri 公开的 `set_background_color`），网页里视频那块要界面自己做成透明。
        /// 不能在主线程上调用（要等主线程建视图）
        pub fn attach(window: &WebviewWindow) -> Result<Self, ViewError> {
            if MainThreadMarker::new().is_some() {
                return Err(ViewError::Window("不能在主线程上创建串流画面".into()));
            }
            let device = MTLCreateSystemDefaultDevice().ok_or_else(|| ViewError::Metal("没有可用的显卡".into()))?;
            let renderer = Renderer::new(device)?;
            let device = SendBox(renderer.device.clone());

            // 网页透明：只改网页这一层，窗口的底色不动（网页没画出来之前露出的还是界面的底色）
            window
                .as_ref()
                .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
                .map_err(|e| ViewError::Window(e.to_string()))?;

            let (tx, rx) = mpsc::sync_channel(1);
            window
                .with_webview(move |webview| {
                    let result = MainThreadMarker::new()
                        .ok_or_else(|| ViewError::Window("不在主线程上".into()))
                        .and_then(|mtm| {
                            // SAFETY: inner() 是这个窗口还活着的 WKWebView（NSView 的子类），借用不超过本闭包
                            let web = unsafe { webview.inner().cast::<NSView>().as_ref() }
                                .ok_or_else(|| ViewError::Window("找不到网页视图".into()))?;
                            insert_view(mtm, web, &device.0)
                        });
                    let _ = tx.send(result);
                })
                .map_err(|e| ViewError::Window(e.to_string()))?;
            let (view, layer, refresh) = rx.recv_timeout(MAIN_TIMEOUT).map_err(|_| ViewError::Window("主线程没有响应".into()))??;

            let shared = Arc::new(Shared {
                state: Mutex::new(State {
                    pending: None,
                    visible: false,
                    closed: false,
                    stop: false,
                    pacer: Pacer::new(refresh),
                    in_flight: VecDeque::new(),
                    next_id: 0,
                    decode_to_present: Latencies::default(),
                    receive_to_present: Latencies::default(),
                    low_latency: false,
                }),
                wake: Condvar::new(),
                presented: AtomicU64::new(0),
                rendered: AtomicU64::new(0),
                replaced: AtomicU64::new(0),
                skipped: AtomicU64::new(0),
                place_failed: AtomicBool::new(false),
            });

            // 窗口关了就不再画（视图跟着窗口没了，再画只会一直等不到上屏）
            let weak = Arc::downgrade(&shared);
            window.on_window_event(move |event| {
                if let (WindowEvent::Destroyed, Some(shared)) = (event, weak.upgrade()) {
                    shared.state().closed = true;
                    shared.wake.notify_all();
                }
            });
            // 换了屏幕：刷新率跟着变
            let weak = Arc::downgrade(&shared);
            let w = window.clone();
            let watch = watch_display(window, move || {
                let Some(shared) = weak.upgrade() else { return };
                let Some(mtm) = MainThreadMarker::new() else { return };
                if let Some(display) = ns_window(&w, mtm).and_then(display_of) {
                    shared.state().pacer.set_refresh_rate(display.refresh_rate);
                }
            })
            .map_err(|e| log::debug!("无法监听屏幕变化：{e}"))
            .ok();

            let worker = shared.clone();
            let parts = SendBox((renderer, layer.0));
            let thread = std::thread::Builder::new()
                .name("stream-view".into())
                .spawn(move || {
                    // 先整体取出，免得闭包按字段捕获、绕过 SendBox
                    let parts = parts;
                    let (renderer, layer) = parts.0;
                    render_loop(&worker, renderer, layer);
                })
                .map_err(|e| ViewError::Metal(format!("无法启动绘制线程：{e}")))?;
            Ok(Self { shared, window: window.clone(), view: Some(view), thread: Some(thread), _watch: watch })
        }

        /// 交给解码器的出口：只留最新一帧，立刻返回
        pub fn sink(&self) -> Arc<dyn FrameSink> {
            Arc::new(Sink(self.shared.clone()))
        }

        /// 摆放视频（CSS 坐标，相对网页左上角）。`visible` 为 false 时藏起来、停止绘制（只留最新一帧，再显示时马上画）。
        /// 哪个线程都能调，按调用顺序在主线程上生效
        pub fn set_rect(&self, css: Rect, visible: bool) {
            let visible = visible && sane_rect(css) && css.width >= 1.0 && css.height >= 1.0;
            {
                let mut state = self.shared.state();
                state.visible = visible;
            }
            self.shared.wake.notify_one();
            let Some(view) = self.view.as_ref() else { return };
            let view = MainOnly(view.0.clone());
            let window = self.window.clone();
            let shared = self.shared.clone();
            let place = move || {
                let Some(mtm) = MainThreadMarker::new() else { return };
                let view = view;
                let offset = page_offset(&window, mtm);
                let placed = place_view(&view.0, css, visible, offset);
                // 视图不在窗口里了（被摘下）或窗口拿不到屏幕信息：记一笔，恢复时再记一笔
                let failed = placed.is_none();
                if let Some(display) = placed {
                    shared.state().pacer.set_refresh_rate(display.refresh_rate);
                }
                if shared.place_failed.swap(failed, Ordering::Relaxed) != failed {
                    if failed {
                        log::info!("串流画面摆放失败：视图不在窗口中或无法取得所在屏幕（窗口 {}）", window.label());
                    } else {
                        log::info!("串流画面摆放已恢复（窗口 {}）", window.label());
                    }
                }
            };
            if let Err(e) = self.window.run_on_main_thread(place) {
                log::info!("无法摆放串流画面：{e}");
            }
        }

        pub fn set_mode(&self, mode: PresentMode) {
            self.shared.state().pacer.set_mode(mode);
        }

        pub fn stats(&self) -> ViewStats {
            let state = self.shared.state();
            ViewStats {
                presented: self.shared.presented.load(Ordering::Relaxed),
                rendered: self.shared.rendered.load(Ordering::Relaxed),
                replaced: self.shared.replaced.load(Ordering::Relaxed),
                skipped: self.shared.skipped.load(Ordering::Relaxed),
                decode_to_present_ms: state.decode_to_present.median_ms(),
                receive_to_present_ms: state.receive_to_present.median_ms(),
                low_latency: state.low_latency,
            }
        }
    }

    impl Drop for StreamView {
        fn drop(&mut self) {
            {
                let mut state = self.shared.state();
                state.stop = true;
                state.pending = None;
            }
            self.shared.wake.notify_all();
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
            let Some(view) = self.view.take() else { return };
            let remove = move || {
                let view = view;
                view.0.removeFromSuperview();
            };
            if let Err(e) = self.window.run_on_main_thread(remove) {
                // 应用正在退出、主线程不再接活：视图随窗口一起没了。闭包已被丢弃，里面的视图引用不会在这里释放
                log::debug!("无法移除串流画面：{e}");
            }
        }
    }

    /// 建好的视图、图层，和所在屏幕的刷新率
    type Inserted = (MainOnly<Retained<NSView>>, SendBox<Retained<CAMetalLayer>>, f64);

    /// 建视图和图层，插到网页下面。主线程
    fn insert_view(mtm: MainThreadMarker, web: &NSView, device: &ProtocolObject<dyn MTLDevice>) -> Result<Inserted, ViewError> {
        // SAFETY: 在主线程上
        let parent = unsafe { web.superview() }.ok_or_else(|| ViewError::Window("网页视图不在窗口里".into()))?;
        let window = web.window().ok_or_else(|| ViewError::Window("网页视图不在窗口里".into()))?;

        let layer = CAMetalLayer::new();
        layer.setDevice(Some(device));
        layer.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        layer.setFramebufferOnly(true);
        layer.setMaximumDrawableCount(3);
        layer.setDisplaySyncEnabled(true);
        layer.setOpaque(true);
        // SAFETY: 系统提供的常量
        layer.setContentsGravity(unsafe { kCAGravityResizeAspect });
        // SAFETY: 系统提供的常量
        let black = CGColor::constant_color(Some(unsafe { kCGColorBlack }));
        layer.setBackgroundColor(black.as_deref());
        // 着色器算出的是 BT.601 / 709 的 RGB，按 sRGB 交给系统做色彩管理（P3 屏上不会过饱和）
        // SAFETY: 系统提供的常量
        let srgb: Option<CFRetained<CGColorSpace>> = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }));
        layer.setColorspace(srgb.as_deref());
        layer.setContentsScale(window.backingScaleFactor());
        layer.setDrawableSize(CGSize { width: 16.0, height: 16.0 });

        let view = NSView::initWithFrame(NSView::alloc(mtm), NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(0.0, 0.0)));
        // 先给图层再开 wantsLayer：视图托管这个图层，不让 AppKit 自己画
        view.setLayer(Some(&layer));
        view.setWantsLayer(true);
        view.setHidden(true);
        // 插在网页下面：键盘鼠标仍由网页收，网页的菜单、工具栏盖在视频上面
        parent.addSubview_positioned_relativeTo(&view, NSWindowOrderingMode::Below, Some(web));
        let refresh = display_of(&window).map_or(60.0, |d| d.refresh_rate);
        Ok((MainOnly(view), SendBox(layer), refresh))
    }

    /// 网页左上角相对窗口外框左上角的偏移（点）。主线程
    fn page_offset(window: &WebviewWindow, mtm: MainThreadMarker) -> (f64, f64) {
        // 界面报过（指针移动时量的）就以它为准
        if let Some(origins) = window.app_handle().try_state::<crate::pointer::Origins>() {
            let reported = origins.get(window.label());
            if reported != (0.0, 0.0) {
                return reported;
            }
        }
        let Some(ns) = ns_window(window, mtm) else { return (0.0, 0.0) };
        if ns.titlebarAppearsTransparent() {
            // 隐藏了系统标题栏（EverShell 的主窗口、小窗）：网页从外框顶边开始
            return (0.0, 0.0);
        }
        // 有标题栏：网页内容从标题栏下面开始
        let frame = ns.frame();
        let layout = ns.contentLayoutRect();
        (layout.origin.x, (frame.size.height - (layout.origin.y + layout.size.height)).max(0.0))
    }

    /// 摆放视图，返回所在屏幕（刷新率可能变了）。主线程
    fn place_view(view: &NSView, css: Rect, visible: bool, offset: (f64, f64)) -> Option<LocalDisplay> {
        let parent = {
            // SAFETY: 在主线程上
            unsafe { view.superview() }?
        };
        let window = view.window()?;
        if visible {
            let frame = window.frame();
            let r = css_to_window(css, offset, frame.size.height);
            let in_window = NSRect::new(NSPoint::new(r.x, r.y), NSSize::new(r.width, r.height));
            let in_parent = parent.convertRect_fromView(in_window, None);
            // 对齐到物理像素，边上不发虚
            let aligned = parent.backingAlignedRect_options(in_parent, NSAlignmentOptions::AlignAllEdgesNearest);
            view.setFrame(aligned);
            if let Some(layer) = view.layer() {
                layer.setContentsScale(window.backingScaleFactor());
            }
        }
        view.setHidden(!visible);
        display_of(&window)
    }

    // ------------------------------------------------------------ 绘制

    const SHADER: &str = r"
#include <metal_stdlib>
using namespace metal;
struct VertexOut { float4 position [[position]]; float2 uv; };
// 一个盖满画面的大三角形，不用顶点缓冲
vertex VertexOut stream_vertex(uint id [[vertex_id]]) {
    float2 p = float2((id << 1) & 2, id & 2);
    VertexOut out;
    out.position = float4(p * 2.0 - 1.0, 0.0, 1.0);
    out.uv = float2(p.x, 1.0 - p.y);
    return out;
}
// 三行仿射变换（YCbCr → RGB，见 video.rs 的 ColorInfo::rgb_transform），外加画面在纹理里占的比例（解码器可能按 16 对齐多出几行）
struct Csc { float4 r; float4 g; float4 b; float4 uv_scale; };
fragment float4 stream_fragment(VertexOut in [[stage_in]],
                                texture2d<float> luma [[texture(0)]],
                                texture2d<float> chroma [[texture(1)]],
                                constant Csc &m [[buffer(0)]]) {
    constexpr sampler s(filter::linear, address::clamp_to_edge);
    float2 uv = in.uv * m.uv_scale.xy;
    float4 v = float4(luma.sample(s, uv).r, chroma.sample(s, uv).rg, 1.0);
    return float4(saturate(float3(dot(m.r, v), dot(m.g, v), dot(m.b, v))), 1.0);
}
";

    #[repr(C)]
    struct Csc {
        rows: [[f32; 4]; 3],
        uv_scale: [f32; 4],
    }

    struct Renderer {
        device: Retained<ProtocolObject<dyn MTLDevice>>,
        queue: Retained<ProtocolObject<dyn objc2_metal::MTLCommandQueue>>,
        pipeline: Retained<ProtocolObject<dyn MTLRenderPipelineState>>,
        cache: CFRetained<CVMetalTextureCache>,
        drawable_size: (usize, usize),
        display_sync: bool,
    }

    impl Renderer {
        fn new(device: Retained<ProtocolObject<dyn MTLDevice>>) -> Result<Self, ViewError> {
            let queue = device.newCommandQueue().ok_or_else(|| ViewError::Metal("无法创建命令队列".into()))?;
            let library = device
                .newLibraryWithSource_options_error(&NSString::from_str(SHADER), None)
                .map_err(|e| ViewError::Metal(e.localizedDescription().to_string()))?;
            let function = |name: &str| {
                library.newFunctionWithName(&NSString::from_str(name)).ok_or_else(|| ViewError::Metal(format!("着色器缺少 {name}")))
            };
            let descriptor = MTLRenderPipelineDescriptor::new();
            let (vertex, fragment) = (function("stream_vertex")?, function("stream_fragment")?);
            descriptor.setVertexFunction(Some(&vertex));
            descriptor.setFragmentFunction(Some(&fragment));
            // SAFETY: 下标 0 一定存在
            unsafe { descriptor.colorAttachments().objectAtIndexedSubscript(0) }.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
            let pipeline = device
                .newRenderPipelineStateWithDescriptor_error(&descriptor)
                .map_err(|e| ViewError::Metal(e.localizedDescription().to_string()))?;
            let mut raw: *mut CVMetalTextureCache = std::ptr::null_mut();
            // SAFETY: 设备有效，输出指针指向本地变量
            let status = unsafe { CVMetalTextureCache::create(None, None, &device, None, NonNull::from(&mut raw)) };
            let cache = NonNull::new(raw)
                .filter(|_| status == kCVReturnSuccess)
                .ok_or_else(|| ViewError::Metal(format!("无法创建纹理缓存（CVReturn {status}）")))?;
            // SAFETY: Create 成功时交出一个 +1 的引用
            let cache = unsafe { CFRetained::from_raw(cache) };
            Ok(Self { device, queue, pipeline, cache, drawable_size: (0, 0), display_sync: true })
        }

        /// 解码器输出的一个平面做成纹理（零拷贝，共用同一块 IOSurface）
        fn plane_texture(&self, frame: &DecodedFrame, plane: usize, format: MTLPixelFormat) -> Option<CFRetained<CVMetalTexture>> {
            let buffer = frame.picture.buffer();
            let (width, height) = (CVPixelBufferGetWidthOfPlane(buffer, plane), CVPixelBufferGetHeightOfPlane(buffer, plane));
            let mut raw: *mut CVMetalTexture = std::ptr::null_mut();
            // SAFETY: 缓存和缓冲区有效，平面号已核对（plane_count），输出指针指向本地变量
            let status = unsafe {
                CVMetalTextureCache::create_texture_from_image(
                    None,
                    &self.cache,
                    buffer,
                    None,
                    format,
                    width,
                    height,
                    plane,
                    NonNull::from(&mut raw),
                )
            };
            // SAFETY: 成功时交出一个 +1 的引用
            NonNull::new(raw).filter(|_| status == kCVReturnSuccess).map(|t| unsafe { CFRetained::from_raw(t) })
        }

        fn render(&mut self, layer: &CAMetalLayer, frame: DecodedFrame, id: u64, shared: &Arc<Shared>, display_sync: bool) -> Result<(), String> {
            let buffer = frame.picture.buffer();
            if CVPixelBufferGetPlaneCount(buffer) != 2 {
                return Err("画面不是 NV12".into());
            }
            let size = (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer));
            if size != self.drawable_size || display_sync != self.display_sync {
                // 绘制线程没有 run loop，显式提交事务，属性才会生效
                CATransaction::begin();
                CATransaction::setDisableActions(true);
                if size != self.drawable_size {
                    layer.setDrawableSize(CGSize { width: size.0 as f64, height: size.1 as f64 });
                    self.cache.flush(0);
                }
                layer.setDisplaySyncEnabled(display_sync);
                CATransaction::commit();
                self.drawable_size = size;
                self.display_sync = display_sync;
            }
            let (Some(luma), Some(chroma)) = (
                self.plane_texture(&frame, 0, MTLPixelFormat::R8Unorm),
                self.plane_texture(&frame, 1, MTLPixelFormat::RG8Unorm),
            ) else {
                return Err("无法把画面做成纹理".into());
            };
            let (Some(luma_tex), Some(chroma_tex)) = (CVMetalTextureGetTexture(&luma), CVMetalTextureGetTexture(&chroma)) else {
                return Err("无法把画面做成纹理".into());
            };
            let plane_width = CVPixelBufferGetWidthOfPlane(buffer, 0).max(1) as f32;
            let plane_height = CVPixelBufferGetHeightOfPlane(buffer, 0).max(1) as f32;
            let csc = Csc {
                rows: frame.color.rgb_transform(),
                uv_scale: [(size.0 as f32 / plane_width).min(1.0), (size.1 as f32 / plane_height).min(1.0), 0.0, 0.0],
            };

            // 最多等 1 秒（系统默认）；在途帧数受限，正常不会等
            let drawable = layer.nextDrawable().ok_or("拿不到可画的缓冲区")?;
            let command = self.queue.commandBuffer().ok_or("无法创建命令")?;
            let pass = MTLRenderPassDescriptor::renderPassDescriptor();
            // SAFETY: 下标 0 一定存在
            let attachment = unsafe { pass.colorAttachments().objectAtIndexedSubscript(0) };
            attachment.setTexture(Some(&drawable.texture()));
            attachment.setLoadAction(MTLLoadAction::DontCare);
            attachment.setStoreAction(MTLStoreAction::Store);
            let encoder = command.renderCommandEncoderWithDescriptor(&pass).ok_or("无法开始绘制")?;
            encoder.setRenderPipelineState(&self.pipeline);
            // SAFETY: 纹理和参数在命令完成前有效（纹理由完成回调持有；参数按值拷进命令）；布局和着色器里的 Csc 一致
            unsafe {
                encoder.setFragmentTexture_atIndex(Some(&luma_tex), 0);
                encoder.setFragmentTexture_atIndex(Some(&chroma_tex), 1);
                encoder.setFragmentBytes_length_atIndex(NonNull::from(&csc).cast(), size_of::<Csc>(), 0);
                encoder.drawPrimitives_vertexStart_vertexCount(MTLPrimitiveType::Triangle, 0, 3);
            }
            encoder.endEncoding();

            let (decoded, received) = (frame.decoded, frame.received);
            let presented_shared = shared.clone();
            let on_presented = RcBlock::new(move |drawable: NonNull<ProtocolObject<dyn MTLDrawable>>| {
                // SAFETY: 系统在回调期间保证 drawable 有效
                let at = unsafe { drawable.as_ref() }.presentedTime();
                on_presented(&presented_shared, id, at, decoded, received);
            });
            // SAFETY: 回调只读共享状态；系统会复制、持有这个 block
            unsafe { drawable.addPresentedHandler(RcBlock::as_ptr(&on_presented)) };
            // 纹理和解码器的缓冲区要留到显卡用完：交给完成回调，block 释放时一起释放
            let keep = SendBox((luma, chroma, frame));
            let on_completed = RcBlock::new(move |_command: NonNull<ProtocolObject<dyn MTLCommandBuffer>>| {
                let _ = &keep;
            });
            // SAFETY: 同上
            unsafe { command.addCompletedHandler(RcBlock::as_ptr(&on_completed)) };
            command.presentDrawable(ProtocolObject::from_ref(&*drawable));
            command.commit();
            Ok(())
        }
    }

    /// 系统报一帧上屏（或被顶掉、`at` 为 0）。在系统的线程上
    fn on_presented(shared: &Shared, id: u64, at: f64, decoded: f64, received: f64) {
        let mut state = shared.state();
        let submitted = state.in_flight.iter().position(|&(i, _)| i == id).and_then(|index| state.in_flight.remove(index)).map(|(_, t)| t);
        if at > 0.0 {
            shared.presented.fetch_add(1, Ordering::Relaxed);
            if let Some(submitted) = submitted {
                state.pacer.on_presented(at, at - submitted);
            }
            state.decode_to_present.push(at - decoded);
            state.receive_to_present.push(at - received);
        } else {
            shared.skipped.fetch_add(1, Ordering::Relaxed);
        }
        drop(state);
        shared.wake.notify_one();
    }

    fn render_loop(shared: &Arc<Shared>, mut renderer: Renderer, layer: Retained<CAMetalLayer>) {
        // 绘制在关键路径上：和系统的界面线程同一优先级
        // SAFETY: 只改当前线程的 QoS
        unsafe { libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0) };
        loop {
            let (frame, id, display_sync) = {
                let mut state = shared.state();
                loop {
                    if state.stop {
                        return;
                    }
                    let now = host_seconds();
                    // 窗口被挡住、最小化时系统可能迟迟不通知上屏，过期的不再算在途
                    while state.in_flight.front().is_some_and(|&(_, at)| now - at > IN_FLIGHT_EXPIRY) {
                        state.in_flight.pop_front();
                    }
                    let ready = state.visible && !state.closed && state.pending.is_some();
                    if ready && state.in_flight.len() < state.pacer.in_flight_limit() {
                        break;
                    }
                    state = shared.wake.wait_timeout(state, Duration::from_millis(50)).unwrap_or_else(PoisonError::into_inner).0;
                }
                let Some(frame) = state.pending.take() else { continue };
                let id = state.next_id;
                state.next_id += 1;
                state.in_flight.push_back((id, host_seconds()));
                let display_sync = state.pacer.display_sync();
                state.low_latency = !display_sync;
                (frame, id, display_sync)
            };
            let result = objc2::rc::autoreleasepool(|_| renderer.render(&layer, frame, id, shared, display_sync));
            match result {
                Ok(()) => {
                    shared.rendered.fetch_add(1, Ordering::Relaxed);
                }
                Err(e) => {
                    log::debug!("串流画面绘制失败：{e}");
                    let mut state = shared.state();
                    state.in_flight.retain(|&(i, _)| i != id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_css_to_window_coordinates() {
        let css = Rect { x: 0.0, y: 40.0, width: 1280.0, height: 664.0 };
        // EverShell 的窗口：网页从外框顶边开始。窗口 760 高，视频在网页里 y = 40，下边留 56
        assert_eq!(css_to_window(css, (0.0, 0.0), 760.0), Rect { x: 0.0, y: 56.0, width: 1280.0, height: 664.0 });
        // 有标题栏的窗口（hfr-lab）：网页从 32 点以下开始，视频整体再往下 32 点
        assert_eq!(css_to_window(css, (0.0, 32.0), 760.0), Rect { x: 0.0, y: 24.0, width: 1280.0, height: 664.0 });
        // 横向偏移照加
        let r = css_to_window(Rect { x: 10.5, y: 0.0, width: 100.0, height: 50.0 }, (3.0, 0.0), 200.0);
        assert_eq!(r, Rect { x: 13.5, y: 150.0, width: 100.0, height: 50.0 });
        assert!(sane_rect(css));
        assert!(!sane_rect(Rect { x: f64::NAN, ..css }));
        assert!(!sane_rect(Rect { width: -1.0, ..css }));
        assert!(!sane_rect(Rect { height: f64::INFINITY, ..css }));
        assert!(!sane_rect(Rect { x: 1e9, ..css }));
    }

    #[test]
    fn pacer_limits_frames_in_flight_by_refresh_rate() {
        let mut p = Pacer::new(120.0);
        // 还没量过：按 20 毫秒算，120 Hz 时 3 帧
        assert_eq!(p.in_flight_limit(), 3);
        p.set_refresh_rate(60.0);
        assert_eq!(p.in_flight_limit(), 2);
        // 量到的耗时：取最近 2 秒里最短的
        p.set_refresh_rate(120.0);
        p.on_presented(10.0, 0.0302);
        p.on_presented(10.5, 0.0203);
        p.on_presented(11.0, 0.0251);
        assert_eq!(p.in_flight_limit(), 3);
        // 不等垂直同步时上屏快（约 8 毫秒），在途 2 帧就够
        p.on_presented(11.2, 0.0085);
        assert_eq!(p.in_flight_limit(), 2);
        // 2 秒以前的不算
        p.on_presented(13.5, 0.0204);
        assert_eq!(p.in_flight_limit(), 3);
        // 离谱的值不收
        p.on_presented(13.6, -1.0);
        p.on_presented(13.6, f64::NAN);
        assert_eq!(p.in_flight_limit(), 3);
        // 不合理的刷新率按 60
        p.set_refresh_rate(0.0);
        assert_eq!(p.in_flight_limit(), 2);
    }

    fn feed(p: &mut Pacer, start: f64, fps: f64, frames: usize) -> f64 {
        let mut t = start;
        for _ in 0..frames {
            t += 1.0 / fps;
            p.on_frame(t);
        }
        t
    }

    #[test]
    fn pacer_turns_off_vsync_only_when_frames_outpace_the_screen() {
        let mut p = Pacer::new(120.0);
        assert!(p.display_sync());
        let t = feed(&mut p, 0.0, 60.0, 100);
        assert!(p.display_sync());
        let t = feed(&mut p, t, 120.0, 200);
        assert!(p.display_sync(), "和屏幕同频时仍然同步");
        let t = feed(&mut p, t, 180.0, 100);
        assert!(!p.display_sync(), "高于屏幕时不等垂直同步");
        // 停顿（网络卡、画面静止）不影响判断
        let t = feed(&mut p, t + 2.0, 180.0, 1);
        assert!(!p.display_sync());
        // 回到 120 帧：回差以内先不切，稳定后切回同步
        let t = feed(&mut p, t, 125.0, 5);
        assert!(!p.display_sync());
        feed(&mut p, t, 120.0, 200);
        assert!(p.display_sync());
        // 强制模式
        p.set_mode(PresentMode::LowLatency);
        assert!(!p.display_sync());
        p.set_mode(PresentMode::Smooth);
        let t = feed(&mut p, 100.0, 240.0, 200);
        assert!(p.display_sync());
        p.set_mode(PresentMode::Auto);
        assert!(!p.display_sync());
        // 换到 240 Hz 的屏幕：240 帧不再算高于屏幕
        p.set_refresh_rate(240.0);
        feed(&mut p, t, 240.0, 200);
        assert!(p.display_sync());
    }

    #[test]
    fn latency_median() {
        let mut l = Latencies::default();
        assert_eq!(l.median_ms(), None);
        for v in [0.030, 0.010, 0.020, f64::NAN, -1.0] {
            l.push(v);
        }
        assert_eq!(l.median_ms(), Some(20.0));
        for _ in 0..1000 {
            l.push(0.005);
        }
        assert_eq!(l.median_ms(), Some(5.0));
    }

    #[test]
    fn local_display_serializes_for_the_frontend() {
        let json = serde_json::to_value(LocalDisplay { refresh_rate: 120.0, width: 3024, height: 1964 }).unwrap();
        assert_eq!(json, serde_json::json!({ "refreshRate": 120.0, "width": 3024, "height": 1964 }));
    }
}
