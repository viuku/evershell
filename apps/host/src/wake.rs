//! 会话开始时把这台电脑的显示器叫醒（第三步第 ⑤ 块，docs/specs/high-performance-v2.md「唤醒屏幕和第一帧」）。
//!
//! 上游在会话期间已经做了的：`PowerCreateRequest` + `PowerSetRequest`（显示器、系统都别因为空闲关掉），会话开始时
//! `SetThreadExecutionState(ES_DISPLAY_REQUIRED)`（只重置空闲计时，屏幕已经关了的话**点不亮**）。这里补上点亮：
//!
//! 显示器开着时什么都不做。关着、变暗或者状态未知时：
//!
//! 1. 在当前输入桌面上注入一次 0 位移的鼠标移动：等于有人碰了一下鼠标，系统重置空闲计时并点亮显示器；
//!    位移是 0，指针不会动（实测会话开始前后指针位置一样，日志里有 `moved=false`）。
//! 2. 300 毫秒后显示器还是关着（或者变暗）的话，向**自己的**隐藏窗口发 `WM_SYSCOMMAND SC_MONITORPOWER -1`
//!    （由系统的默认窗口过程处理）。不广播给所有顶层窗口：别的程序的窗口卡住时广播会一起卡住。
//!
//! 显示器现在开着还是关着，由隐藏窗口订阅的 `GUID_CONSOLE_DISPLAY_STATE` 通知得知（订阅时系统马上发一次当前状态），
//! 变化写进日志。不改任何系统设置：会话结束后上游放开电源请求，显示器照电源设置的时间关掉。

use std::sync::atomic::{AtomicIsize, AtomicU8, Ordering};
use std::time::{Duration, Instant};

use tracing::{info, warn};
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Power::{POWERBROADCAST_SETTING, RegisterPowerSettingNotification};
use windows::Win32::System::SystemServices::GUID_CONSOLE_DISPLAY_STATE;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_MOVE, MOUSEINPUT, SendInput,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DEVICE_NOTIFY_WINDOW_HANDLE, DefWindowProcW, DispatchMessageW, GetCursorPos,
    GetMessageW, MSG, PBT_POWERSETTINGCHANGE, RegisterClassW, SC_MONITORPOWER,
    SMTO_ABORTIFHUNG, SendMessageTimeoutW, WINDOW_EX_STYLE, WINDOW_STYLE, WM_POWERBROADCAST,
    WM_SYSCOMMAND, WNDCLASSW,
};
use windows::core::w;

/// 显示器的状态（`GUID_CONSOLE_DISPLAY_STATE` 的值）：0 关、1 开、2 变暗；还不知道时是 [`UNKNOWN`]
static DISPLAY: AtomicU8 = AtomicU8::new(UNKNOWN);
const UNKNOWN: u8 = u8::MAX;
/// 隐藏窗口（0：还没建好或者建不了）
static WINDOW: AtomicIsize = AtomicIsize::new(0);

fn state_name(s: u8) -> &'static str {
    match s {
        0 => "关",
        1 => "开",
        2 => "变暗",
        _ => "未知",
    }
}

/// 现在显示器的状态（日志用）
pub fn display_state() -> &'static str {
    state_name(DISPLAY.load(Ordering::Acquire))
}

/// 起隐藏窗口的线程（进程启动时调用一次）
pub fn start_monitor() {
    let r = std::thread::Builder::new()
        .name("evershell-display".into())
        .spawn(monitor_thread);
    if let Err(e) = r {
        warn!("无法启动显示器状态线程：{e}");
    }
}

fn monitor_thread() {
    unsafe {
        let Ok(module) = GetModuleHandleW(None) else {
            return;
        };
        let class = w!("EverShellHostDisplay");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: module.into(),
            lpszClassName: class,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            warn!("无法注册显示器状态窗口类");
            return;
        }
        // 顶层窗口、不显示（不用消息专用窗口：SC_MONITORPOWER 要由顶层窗口的默认窗口过程处理）
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("EverShell host display"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            None,
            None,
            Some(module.into()),
            None,
        ) {
            Ok(h) => h,
            Err(e) => {
                warn!("无法创建显示器状态窗口：{e}");
                return;
            }
        };
        if let Err(e) = RegisterPowerSettingNotification(
            HANDLE(hwnd.0),
            &GUID_CONSOLE_DISPLAY_STATE,
            DEVICE_NOTIFY_WINDOW_HANDLE,
        ) {
            warn!("无法订阅显示器状态：{e}");
        }
        WINDOW.store(hwnd.0 as isize, Ordering::Release);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_POWERBROADCAST && wp.0 == PBT_POWERSETTINGCHANGE as usize && lp.0 != 0 {
        let setting = unsafe { &*(lp.0 as *const POWERBROADCAST_SETTING) };
        if setting.PowerSetting == GUID_CONSOLE_DISPLAY_STATE && setting.DataLength >= 1 {
            let value = setting.Data[0];
            let old = DISPLAY.swap(value, Ordering::AcqRel);
            if old != value {
                info!(
                    from = state_name(old),
                    to = state_name(value),
                    "显示器状态变了"
                );
            }
        }
        return LRESULT(1);
    }
    unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
}

/// 会话开始时叫醒显示器（见模块说明）。会阻塞最多约半秒，放在阻塞线程里调用，不等它就可以开始会话
pub fn wake() {
    let began = Instant::now();
    let before = DISPLAY.load(Ordering::Acquire);
    // 显示器开着就什么都不做（上游已经重置了空闲计时），不多注入一次输入
    if before == 1 {
        return;
    }
    let idle_before = crate::common::idle_secs();
    let (sent, moved) = zero_move();
    // 显示器亮起来要一会儿：最多等 300 毫秒，还没亮再用 SC_MONITORPOWER
    let mut monitor_power = false;
    {
        let deadline = Instant::now() + Duration::from_millis(300);
        while DISPLAY.load(Ordering::Acquire) != 1 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let hwnd = WINDOW.load(Ordering::Acquire);
        if DISPLAY.load(Ordering::Acquire) != 1 && hwnd != 0 {
            monitor_power = true;
            unsafe {
                SendMessageTimeoutW(
                    HWND(hwnd as *mut _),
                    WM_SYSCOMMAND,
                    WPARAM(SC_MONITORPOWER as usize),
                    LPARAM(-1),
                    SMTO_ABORTIFHUNG,
                    200,
                    None,
                );
            }
        }
    }
    info!(
        display_before = state_name(before),
        display_after = display_state(),
        idle_before,
        sent,
        moved,
        monitor_power,
        took_ms = began.elapsed().as_millis() as u64,
        "会话开始：已叫醒显示器"
    );
}

/// 注入一次 0 位移的鼠标移动（在当前输入桌面上）。返回（送出的事件数，指针位置变没变）
fn zero_move() -> (u32, bool) {
    // 注入要在输入桌面上：用专门的线程切过去（线程上有窗口就切不了，所以不在显示器状态线程上做）
    std::thread::Builder::new()
        .name("evershell-wake".into())
        .spawn(|| {
            crate::host::desktop::follow();
            let input = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            unsafe {
                let (mut a, mut b) = Default::default();
                let _ = GetCursorPos(&mut a);
                let n = SendInput(&[input], size_of::<INPUT>() as i32);
                let _ = GetCursorPos(&mut b);
                let (a, b): (windows::Win32::Foundation::POINT, windows::Win32::Foundation::POINT) =
                    (a, b);
                (n, (a.x, a.y) != (b.x, b.y))
            }
        })
        .ok()
        .and_then(|t| t.join().ok())
        .unwrap_or((0, false))
}
