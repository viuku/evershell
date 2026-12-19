//! Windows Graphics Capture 按 HWND 采集，不能用显示器截图裁剪：窗口被遮住时会把别的程序传出去。
//! 窗口句柄只留在本机。每一次选择都有独立的采集源、关闭通知和首帧状态。

mod frame;
mod helper;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, mpsc};
use std::time::Duration;

use airhand_proto::session::{AppWindow, ApplicationState};
use anyhow::{Context, Result, ensure};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat};
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HWND, LPARAM, LUID, POINT, RECT};
use windows::Win32::Graphics::Direct3D11::{D3D11_TEXTURE2D_DESC, ID3D11Texture2D};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIDevice, IDXGIFactory4};
use windows::Win32::System::Com::CoIncrementMTAUsage;
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_ROOT, GWL_EXSTYLE, GetAncestor, GetForegroundWindow, GetShellWindow,
    GetWindowDisplayAffinity, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, SW_RESTORE, SetForegroundWindow,
    ShowWindowAsync, WS_EX_TOOLWINDOW, WindowFromPoint,
};
use windows::core::{BOOL, IInspectable, Interface, factory};

use super::dxgi::{self, D3dSource, GpuFrame, Rotation};
use super::{CaptureUpdate, Capturer, FramePool};
use crate::host::{desktop, dpi_aware};

pub(crate) use helper::helper_main;

struct Runtime;

impl Runtime {
    fn init() -> Result<Self> {
        // windows-rs 给 IsSupported / CreateFreeThreaded 缓存的敏捷工厂与进程同寿。
        // 两次会话之间即使最后一个采集线程退出，也不能让其所在的 MTA 被拆掉。
        static MTA: LazyLock<windows::core::Result<()>> =
            LazyLock::new(|| unsafe { CoIncrementMTAUsage().map(|_| ()) });
        MTA.clone().context("CoIncrementMTAUsage")?;
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.context("RoInitialize")?;
        Ok(Self)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn probe() -> Result<()> {
    let _runtime = Runtime::init()?;
    ensure!(
        GraphicsCaptureSession::IsSupported().context("GraphicsCaptureSession::IsSupported")?,
        "Windows Graphics Capture is not supported"
    );
    factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .context("IGraphicsCaptureItemInterop")?;
    Ok(())
}

/// 检测和采集必须使用同一种身份。SYSTEM 即便在控制台会话里也可能激活不了 WGC。
pub(crate) fn supported() -> bool {
    let result = if crate::winsvc::is_agent() {
        // Gate 在异步握手中同步调用；等助手时让出运行时的工作线程。
        tokio::task::block_in_place(helper::probe_as_user)
    } else {
        probe()
    };
    result
        .inspect_err(|e| tracing::warn!("window capture is unavailable: {e:#}"))
        .is_ok()
}

pub(super) fn open(target: Arc<Target>) -> Result<Box<dyn Capturer>> {
    if crate::winsvc::is_agent() {
        Ok(Box::new(helper::Capture::open(target)?))
    } else {
        Ok(Box::new(WindowCapture::open(target, None)?))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Window {
    handle: usize,
    pid: u32,
    tid: u32,
}

impl Window {
    fn hwnd(self) -> HWND {
        HWND(self.handle as *mut _)
    }

    fn identify(hwnd: HWND) -> Self {
        let mut pid = 0;
        let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        Self {
            handle: hwnd.0 as usize,
            pid,
            tid,
        }
    }

    fn visible(self) -> bool {
        let hwnd = self.hwnd();
        unsafe {
            let mut cloaked = 0u32;
            let mut affinity = 0u32;
            self.pid != 0
                && Self::identify(hwnd) == self
                && IsWindowVisible(hwnd).as_bool()
                && hwnd != GetShellWindow()
                && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 == 0
                && DwmGetWindowAttribute(
                    hwnd,
                    DWMWA_CLOAKED,
                    (&raw mut cloaked).cast(),
                    size_of::<u32>() as u32,
                )
                .is_ok()
                && cloaked == 0
                && (GetWindowDisplayAffinity(hwnd, &mut affinity).is_err() || affinity == 0)
        }
    }

    /// WGC 给的是可见边框，不包括 GetWindowRect 的透明缩放边缘。
    fn bounds(self) -> Option<RECT> {
        let mut r = RECT::default();
        unsafe {
            if DwmGetWindowAttribute(
                self.hwnd(),
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&raw mut r).cast(),
                size_of::<RECT>() as u32,
            )
            .is_err()
            {
                GetWindowRect(self.hwnd(), &mut r).ok()?;
            }
        }
        (r.right > r.left && r.bottom > r.top).then_some(r)
    }

    pub(crate) fn describe(self, id: u32) -> Option<AppWindow> {
        if !self.visible() {
            return None;
        }
        // 最多 96 × 160 个 UTF-16 码元，最坏情况下 UTF-8 编码后也放得进 64 KiB 控制帧。
        let mut title = [0u16; 161];
        let n = unsafe { GetWindowTextW(self.hwnd(), &mut title) };
        let title = String::from_utf16_lossy(&title[..n as usize])
            .trim()
            .to_owned();
        if title.is_empty() {
            return None;
        }
        let r = self.bounds()?;
        Some(AppWindow {
            id,
            title,
            width: r.right.abs_diff(r.left),
            height: r.bottom.abs_diff(r.top),
            frame: None,
        })
    }

    fn state(self) -> ApplicationState {
        unsafe {
            if IsIconic(self.hwnd()).as_bool() {
                ApplicationState::Minimized
            } else if GetForegroundWindow() == self.hwnd() && IsWindowEnabled(self.hwnd()).as_bool()
            {
                ApplicationState::Active
            } else {
                ApplicationState::Inactive
            }
        }
    }
}

/// EnumWindows 按 Z 序排列。只在已认证的应用会话主动列出窗口时读标题。
pub(crate) fn list() -> Vec<(Window, AppWindow)> {
    unsafe extern "system" fn visit(hwnd: HWND, param: LPARAM) -> BOOL {
        let list = unsafe { &mut *(param.0 as *mut Vec<(Window, AppWindow)>) };
        let window = Window::identify(hwnd);
        // 避免对自己的 GUI 线程做同步 GetWindowTextW（也不提供本机控制台）。
        if window.pid != std::process::id()
            && let Some(info) = window.describe(0)
        {
            list.push((window, info));
        }
        (list.len() < 96).into()
    }
    dpi_aware(|| {
        let mut list = Vec::new();
        if desktop::user_desktop() {
            // EnumWindows 是同步的，回调不保留指针。达到上限提前停止也会返回 false。
            let _ = unsafe { EnumWindows(Some(visit), LPARAM(&raw mut list as isize)) };
        }
        list
    })
}

pub(crate) struct Target {
    pub(crate) source: u64,
    pub(crate) window: Window,
    pub(crate) id: u32,
    ready: AtomicBool,
    closed: AtomicBool,
    failed: AtomicBool,
}

impl Target {
    pub(crate) fn new(window: Window, id: u32) -> Arc<Self> {
        Arc::new(Self {
            source: super::next_source(),
            window,
            id,
            ready: false.into(),
            closed: false.into(),
            failed: false.into(),
        })
    }

    pub(super) fn fail(&self) {
        self.failed.store(true, Ordering::Release);
    }

    pub(crate) fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub(crate) fn state(&self) -> ApplicationState {
        if !desktop::user_desktop() {
            ApplicationState::Locked
        } else if self.closed.load(Ordering::Acquire) || !self.window.visible() {
            ApplicationState::Closed
        } else if self.failed.load(Ordering::Acquire) {
            ApplicationState::Failed
        } else {
            self.window.state()
        }
    }

    /// 仅在用户明确选择、还原或重新激活时尝试，不持续抢占前台。
    pub(crate) fn activate(&self) {
        match self.state() {
            ApplicationState::Minimized => unsafe {
                let _ = ShowWindowAsync(self.window.hwnd(), SW_RESTORE);
            },
            ApplicationState::Inactive => unsafe {
                let _ = SetForegroundWindow(self.window.hwnd());
            },
            _ => {}
        }
    }

    /// 在注入线程上实时换算。遮挡、跨出显示器、落在透明区域时不能点到别的程序。
    pub(crate) fn point(&self, x: f32, y: f32) -> Option<POINT> {
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        let r = self.window.bounds()?;
        let pixel = |start: i32, end: i32, v: f32| {
            start + ((end - start - 1) as f32 * v.clamp(0., 1.)).round() as i32
        };
        let pt = POINT {
            x: pixel(r.left, r.right, x),
            y: pixel(r.top, r.bottom, y),
        };
        let root = unsafe { GetAncestor(WindowFromPoint(pt), GA_ROOT) };
        (root == self.window.hwnd()).then_some(pt)
    }
}

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

/// 助手和被控端的显卡偏好不一定相同。共享纹理必须在同一块显卡上打开。
fn source(luid: Option<u64>) -> Result<Arc<D3dSource>> {
    let dxgi: IDXGIFactory4 = unsafe { CreateDXGIFactory1()? };
    let adapter = match luid {
        Some(id) => unsafe {
            dxgi.EnumAdapterByLuid(LUID {
                LowPart: id as u32,
                HighPart: (id >> 32) as i32,
            })?
        },
        None => unsafe { dxgi.EnumAdapters1(0)? },
    };
    let (device, ctx, _) = dxgi::create_device(&adapter)?;
    Ok(Arc::new(D3dSource::new(device, ctx)?))
}

struct WindowCapture {
    target: Arc<Target>,
    item: GraphicsCaptureItem,
    stream: CaptureStream,
    device: IDirect3DDevice,
    source: Arc<D3dSource>,
    size: SizeInt32,
    closed_token: i64,
    resized: bool,
    _runtime: Runtime,
}

impl WindowCapture {
    fn open(target: Arc<Target>, luid: Option<u64>) -> Result<Self> {
        let runtime = Runtime::init()?;
        let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .context("IGraphicsCaptureItemInterop")?;
        ensure!(
            desktop::user_desktop() && target.window.visible(),
            "window is unavailable"
        );
        let item: GraphicsCaptureItem =
            unsafe { factory.CreateForWindow(target.window.hwnd()) }.context("CreateForWindow")?;
        let size = item.Size()?;
        check_size(size)?;
        let source = source(luid)?;
        let device: IDirect3DDevice = unsafe {
            CreateDirect3D11DeviceFromDXGIDevice(&source.device().cast::<IDXGIDevice>()?)?.cast()?
        };
        let closed = target.clone();
        let closed_token =
            item.Closed(&TypedEventHandler::<_, IInspectable>::new(move |_, _| {
                closed.closed.store(true, Ordering::Release);
                Ok(())
            }))?;
        let stream = CaptureStream::start(&device, &item, size)?;
        Ok(Self {
            target,
            item,
            stream,
            device,
            source,
            size,
            closed_token,
            resized: false,
            _runtime: runtime,
        })
    }
}

struct CaptureStream {
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    arrived: mpsc::Receiver<()>,
    frame_token: i64,
}

impl CaptureStream {
    fn start(
        device: &IDirect3DDevice,
        item: &GraphicsCaptureItem,
        size: SizeInt32,
    ) -> Result<Self> {
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(device, FORMAT, 2, size)?;
        let (tx, arrived) = mpsc::sync_channel(2);
        let frame_token =
            pool.FrameArrived(&TypedEventHandler::<_, IInspectable>::new(move |_, _| {
                let _ = tx.try_send(());
                Ok(())
            }))?;
        let session = pool.CreateCaptureSession(item)?;
        // 保留系统的采集边框。光标由控制端本地显示。
        let _ = session.SetIsCursorCaptureEnabled(false);
        let stream = Self {
            session,
            pool,
            arrived,
            frame_token,
        };
        stream.session.StartCapture().context("StartCapture")?;
        Ok(stream)
    }
}

fn check_size(size: SizeInt32) -> Result<()> {
    ensure!(
        (1..=16384).contains(&size.Width)
            && (1..=16384).contains(&size.Height)
            && size.Width * size.Height <= 8192 * 4320,
        "invalid window dimensions"
    );
    Ok(())
}

impl WindowCapture {
    /// 在还持有 WGC 帧时直接复制到本地帧池或给被控端的共享纹理。
    fn copy_next<T>(
        &mut self,
        timeout: Duration,
        copy: impl FnOnce(&Arc<D3dSource>, &ID3D11Texture2D, u32, u32) -> Result<T>,
    ) -> Result<Option<T>> {
        if self.stream.arrived.recv_timeout(timeout).is_err() {
            // 静止的窗口可能只在调整大小时更新那一帧（它被旧纹理截断了），
            // Recreate 之后不再更新。只在这种情况下重启同一 item 的采集，得到完整首帧。
            if self.resized {
                self.resized = false;
                self.stream = CaptureStream::start(&self.device, &self.item, self.size)?;
            }
            return Ok(None);
        }
        // 事件可能合并，也可能在 Recreate 之后才到。只取最新帧。
        let Ok(mut frame) = self.stream.pool.TryGetNextFrame() else {
            return Ok(None);
        };
        if self.stream.arrived.try_recv().is_ok()
            && let Ok(new) = self.stream.pool.TryGetNextFrame()
        {
            frame = new;
        }
        let size = frame.ContentSize()?;
        let state = self.target.state();
        if size.Width <= 0 || size.Height <= 0 || state == ApplicationState::Minimized {
            return Ok(None);
        }
        ensure!(
            matches!(state, ApplicationState::Active | ApplicationState::Inactive),
            "window is unavailable"
        );
        if size != self.size {
            check_size(size)?;
            frame.Close()?;
            self.stream.pool.Recreate(&self.device, FORMAT, 2, size)?;
            self.size = size;
            self.resized = true;
            return Ok(None);
        }
        let (w, h) = (size.Width as u32, size.Height as u32);
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let tex: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { tex.GetDesc(&mut desc) };
        ensure!(
            (desc.Width, desc.Height) == (w, h),
            "unexpected capture texture size"
        );
        self.resized = false;
        copy(&self.source, &tex, w, h).map(Some)
    }
}

fn copy_frame(
    pool: &mut FramePool,
    source: &Arc<D3dSource>,
    tex: &ID3D11Texture2D,
    w: u32,
    h: u32,
) -> Result<Arc<super::Frame>> {
    let mut output = pool.checkout_with(w, h, |f| {
        Arc::ptr_eq(f.d3d(), source) && f.texture_size() == (w, h)
    });
    let f = Arc::get_mut(&mut output).expect("checked out");
    if f.gpu.is_none() {
        f.gpu = Some(GpuFrame::new(source.clone(), w, h, Rotation::None)?);
    }
    unsafe {
        source
            .context()
            .CopyResource(f.gpu.as_ref().unwrap().texture(), tex)
    };
    pool.keep(&output);
    Ok(output)
}

impl Capturer for WindowCapture {
    fn next(&mut self, timeout: Duration, pool: &mut FramePool, _: bool) -> Result<CaptureUpdate> {
        let frame = self.copy_next(timeout, |src, tex, w, h| copy_frame(pool, src, tex, w, h))?;
        if frame.is_some() {
            self.target.ready.store(true, Ordering::Release);
        }
        Ok(CaptureUpdate {
            frame,
            ..Default::default()
        })
    }
}

impl Drop for WindowCapture {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.closed_token);
    }
}

impl Drop for CaptureStream {
    fn drop(&mut self) {
        let _ = self.pool.RemoveFrameArrived(self.frame_token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::capture::{Frame, Source};
    use crate::host::user_process::test_child;
    use std::time::Instant;
    use windows::Win32::Graphics::Gdi::{
        BLACKNESS, GetDC, PatBlt, ReleaseDC, UpdateWindow, WHITENESS,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, DispatchMessageW, HWND_TOP, MSG, PM_REMOVE, PeekMessageW,
        SWP_NOACTIVATE, SetWindowPos, WINDOW_STYLE, WS_EX_NOACTIVATE, WS_POPUP, WS_VISIBLE,
    };
    use windows::core::w;

    #[test]
    fn capture_dimensions_are_bounded_before_allocating() {
        let valid = |w, h| {
            check_size(SizeInt32 {
                Width: w,
                Height: h,
            })
            .is_ok()
        };
        assert!(valid(801, 603));
        assert!(valid(3840, 2160));
        assert!(!valid(-1, 600));
        assert!(!valid(800, 0));
        assert!(!valid(16384, 16384));
        assert!(!valid(i32::MAX, i32::MAX));
    }

    /// 每次握手可能在不同线程，期间没有采集线程保持 WinRT 运行。
    #[test]
    #[ignore]
    fn window_capture_can_probe_between_sessions() {
        for _ in 0..3 {
            assert!(std::thread::spawn(supported).join().unwrap());
        }
    }

    struct TestWindow(HWND);
    impl TestWindow {
        fn new(style: u32) -> Self {
            unsafe {
                let hwnd = CreateWindowExW(
                    WS_EX_NOACTIVATE,
                    w!("STATIC"),
                    w!("Airhand capture test"),
                    WS_POPUP | WS_VISIBLE | WINDOW_STYLE(style | 0x100), // SS_NOTIFY：接受鼠标命中
                    50,
                    50,
                    320,
                    240,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap();
                let _ = UpdateWindow(hwnd);
                Self(hwnd)
            }
        }

        fn repaint(&self, white: bool) {
            unsafe {
                let dc = GetDC(Some(self.0));
                let color = if white { WHITENESS } else { BLACKNESS };
                let ok = PatBlt(dc, 0, 0, 320, 240, color);
                ReleaseDC(Some(self.0), dc);
                assert!(ok.as_bool());
            }
        }
    }
    impl Drop for TestWindow {
        fn drop(&mut self) {
            let _ = unsafe { DestroyWindow(self.0) };
        }
    }

    /// 只操作测试自己的普通标题栏窗口，不移动指针、不发送按键。
    #[test]
    #[ignore]
    fn window_capture_native_caption_and_resize() {
        use windows::Win32::UI::WindowsAndMessaging::WS_OVERLAPPEDWINDOW;

        dpi_aware(|| {
            // STATIC 控件自己处理 WM_NCHITTEST，不使用默认的标题栏命中测试。
            let test = TestWindow(unsafe {
                CreateWindowExW(
                    WS_EX_NOACTIVATE,
                    w!("#32770"),
                    w!("Airhand caption test"),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    50,
                    50,
                    800,
                    560,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap()
            });
            let window = Window::identify(test.0);
            let target = Target::new(window, 1);
            let listed = window.describe(1).unwrap();
            assert!(listed.frame.is_none());
            let info = window.selected(&listed, target.state()).unwrap();
            let frame = info.frame.as_ref().unwrap();
            assert!(frame.resizable && !frame.maximized);
            assert!(
                frame.drag.iter().any(|&[l, r]| l <= 200 && r > 200),
                "{info:?}"
            );
            assert!(frame.drag.iter().all(|&[_, r]| r < info.width - 20));

            target.resize([640, 400]);
            assert_eq!(window.describe(1).unwrap(), listed, "no first frame yet");
            target.ready.store(true, Ordering::Release);
            target.resize([640, 400]);
            let resized = window.selected(&info, target.state()).unwrap();
            assert_eq!((resized.width, resized.height), (640, 400));
            target.closed.store(true, Ordering::Release);
            target.resize([700, 460]);
            assert_eq!(window.selected(&resized, target.state()).unwrap(), resized);
        });
    }

    /// 需要已解锁的 Windows 桌面。只采集本测试的白色窗口，另一个黑色窗口完全挡住它，不注入输入。
    #[test]
    #[ignore]
    fn window_capture_survives_occlusion_and_resize() {
        dpi_aware(|| {
            check_capture(|target| {
                let sub = Source::Window(target).subscribe(30, 0, false);
                let mut seq = 0;
                move || {
                    sub.slot()
                        .wait_change(seq, 0, Duration::from_millis(25), false);
                    let (s, f) = sub.slot().try_newer(seq, false)?;
                    seq = s;
                    Some(f)
                }
            });
        });
    }

    /// AIRHAND_TEST_EXE 指向刚构建的 airhand.exe。与上面相同的检查，但跨真实进程和两台 D3D 设备。
    #[test]
    #[ignore]
    fn window_capture_helper_survives_occlusion_and_resize() {
        helper::check_probe(test_child("--capture-window probe").unwrap()).unwrap();
        let mut process = None;
        dpi_aware(|| {
            check_capture(|target| {
                let child = test_child("--capture-window").unwrap();
                process = Some(crate::host::user_process::Owned(unsafe {
                    OpenProcess(
                        PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        GetProcessId(child.process.0),
                    )
                    .unwrap()
                }));
                let mut cap = helper::Capture::start(target, child).unwrap();
                let mut pool = FramePool::default();
                move || {
                    cap.next(Duration::from_millis(25), &mut pool, false)
                        .unwrap()
                        .frame
                }
            });
        });
        // 断开不会留下助手，也不应靠强制终止才能退出。
        let process = process.unwrap();
        let mut code = 0;
        unsafe {
            assert_eq!(WaitForSingleObject(process.0, 1000).0, 0);
            GetExitCodeProcess(process.0, &mut code).unwrap();
        }
        assert_eq!(code, 0);
    }

    #[test]
    #[ignore]
    fn window_capture_helper_rejects_a_different_window_identity() {
        let white = TestWindow::new(6);
        let mut window = Window::identify(white.0);
        window.tid = window.tid.wrapping_add(1);
        let target = Target::new(window, 1);
        let child = test_child("--capture-window").unwrap();
        let mut cap = helper::Capture::start(target.clone(), child).unwrap();
        let mut pool = FramePool::default();
        let limit = Instant::now() + Duration::from_secs(5);
        while let Ok(update) = cap.next(Duration::from_millis(50), &mut pool, false) {
            assert!(update.frame.is_none() && Instant::now() < limit);
        }
        assert!(!target.ready());
    }

    fn check_capture<F: FnMut() -> Option<Arc<Frame>>>(start: impl FnOnce(Arc<Target>) -> F) {
        assert!(supported() && desktop::user_desktop());
        let white = TestWindow::new(6); // SS_WHITERECT
        let black = TestWindow::new(4); // SS_BLACKRECT
        let target = Target::new(Window::identify(white.0), 1);
        assert!(
            target.point(0.5, 0.5).is_none(),
            "do not click the window on top"
        );
        let mut next = start(target.clone());
        let mut check = |width, height, white: bool| {
            let limit = Instant::now() + Duration::from_secs(5);
            loop {
                unsafe {
                    let mut msg = MSG::default();
                    while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                        DispatchMessageW(&msg);
                    }
                }
                assert!(
                    Instant::now() < limit,
                    "no {width}x{height} frame (white={white}), state: {:?}, bounds: {:?}",
                    target.state(),
                    target.window.bounds()
                );
                if let Some(f) = next() {
                    assert!(target.ready() && f.gpu.is_some());
                    if (f.width, f.height) != (width, height) {
                        continue;
                    }
                    let pos = ((height / 2 * width + width / 2) * 4) as usize;
                    let center = &f.pixels().unwrap()[pos..pos + 3];
                    if center
                        .iter()
                        .all(|v| if white { *v > 230 } else { *v < 25 })
                    {
                        return f;
                    }
                }
            }
        };
        let first = check(320, 240, true);
        drop(black);
        // 尺寸不变时复用共享纹理；编码器还在用的帧不能被覆盖。
        white.repaint(false);
        check(320, 240, false);
        let pos = (120 * 320 + 160) * 4;
        assert!(
            first.uncached().pixels().unwrap()[pos..pos + 3]
                .iter()
                .all(|v| *v > 230)
        );
        white.repaint(true);
        unsafe {
            SetWindowPos(white.0, Some(HWND_TOP), 50, 50, 400, 280, SWP_NOACTIVATE).unwrap();
            let _ = UpdateWindow(white.0);
        }
        check(400, 280, true);
        assert_eq!(target.point(0.25, 0.75), Some(POINT { x: 150, y: 259 }));
        drop(white);
        assert_eq!(target.state(), ApplicationState::Closed);
    }
}
