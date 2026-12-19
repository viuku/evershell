//! 通知区域的图标程序（`evershell-host-tray.exe`）：以登录用户的身份运行，直接用 Win32，不带界面框架。
//!
//! 所有者定的样子（规格「所有者看过设计稿后定的」）：不弹通知。平时一个单色小图标（跟随任务栏深浅）；有人正在远程控制
//! 时图标换成强调蓝底、白色图形。右键（或左键）菜单：第一行谁在控制、「断开」「撤销该设备的授权…」「已授权的设备」
//! （每台可以撤销）、「退出」（停止高性能组件）。没人连着时第一行写「当前无人连接」，前两项置灰，「退出」直接退出不确认。
//! 将指针悬停在图标上时提示「EverShell 高性能组件」，被控时「EverShell 高性能组件：「设备名」正在远程控制」。
//! 文字跟随系统语言，先只有中文和英文（其余用英文）。
//!
//! 每秒经命名管道问一次服务（见 trayipc.rs）。服务没在运行时图标照常在，菜单只剩「退出」。

use std::sync::Mutex;

use windows::Win32::Foundation::{FILETIME, HWND, LPARAM, LRESULT, POINT, SYSTEMTIME, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Shell::{
    NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
    Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreateIconFromResourceEx, CreatePopupMenu, CreateWindowExW, DefWindowProcW,
    DestroyIcon, DestroyMenu, DispatchMessageW, GetCursorPos, GetMessageW, HICON, HMENU, IDYES,
    KillTimer, LR_DEFAULTCOLOR, MB_ICONWARNING, MB_OK, MB_YESNO, MF_GRAYED, MF_POPUP, MF_SEPARATOR,
    MF_STRING, MSG, MessageBoxW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
    SetForegroundWindow, SetTimer, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_APP, WM_CONTEXTMENU, WM_DESTROY, WM_LBUTTONUP, WM_RBUTTONUP, WM_TIMER,
    WNDCLASSW,
};
use windows::core::{HSTRING, PCWSTR, w};

use crate::trayipc::{self, Device, TrayRequest, TrayResponse};

const CALLBACK: u32 = WM_APP + 1;
const TIMER: usize = 1;
const CMD_DISCONNECT: u32 = 2;
const CMD_REVOKE_CURRENT: u32 = 3;
const CMD_EXIT: u32 = 9;
const CMD_DEVICE: u32 = 100;

const ICON_IDLE_DARK: &[u8] = include_bytes!("../assets/tray-idle-dark.ico");
const ICON_IDLE_LIGHT: &[u8] = include_bytes!("../assets/tray-idle-light.ico");
const ICON_ACTIVE: &[u8] = include_bytes!("../assets/tray-active.ico");

/// 文字（中文、英文）
struct Texts {
    zh: bool,
}

impl Texts {
    fn tip(&self, controlling: &[Device], running: bool) -> String {
        match (running, controlling.first()) {
            (false, _) if self.zh => "EverShell 高性能组件（未运行）".into(),
            (false, _) => "EverShell high-performance component (not running)".into(),
            (true, None) if self.zh => "EverShell 高性能组件".into(),
            (true, None) => "EverShell high-performance component".into(),
            (true, Some(d)) if self.zh => {
                format!("EverShell 高性能组件：「{}」正在远程控制", d.name)
            }
            (true, Some(d)) => format!(
                "EverShell high-performance component: “{}” is controlling this computer",
                d.name
            ),
        }
    }
    fn header(&self, controlling: &[Device], running: bool) -> String {
        match (running, controlling) {
            (false, _) if self.zh => "高性能组件未运行".into(),
            (false, _) => "The component is not running".into(),
            (true, []) if self.zh => "当前无人连接".into(),
            (true, []) => "No one is connected".into(),
            (true, [d]) if self.zh => format!("「{}」正在远程控制", d.name),
            (true, [d]) => format!("“{}” is controlling this computer", d.name),
            (true, [d, ..]) if self.zh => {
                format!("「{}」等 {} 台设备正在远程控制", d.name, controlling.len())
            }
            (true, [d, ..]) => format!(
                "“{}” and {} more are controlling this computer",
                d.name,
                controlling.len() - 1
            ),
        }
    }
    fn disconnect(&self) -> &'static str {
        if self.zh { "断开" } else { "Disconnect" }
    }
    fn revoke_current(&self) -> &'static str {
        if self.zh {
            "撤销该设备的授权…"
        } else {
            "Revoke this device's access…"
        }
    }
    fn devices(&self) -> &'static str {
        if self.zh {
            "已授权的设备"
        } else {
            "Authorized devices"
        }
    }
    fn no_devices(&self) -> &'static str {
        if self.zh {
            "暂无已授权的设备"
        } else {
            "No authorized devices"
        }
    }
    fn device_item(&self, d: &Device) -> String {
        let date = local_date(d.enrolled_at);
        if self.zh {
            format!("{}（{}，{}）", d.name, d.account, date)
        } else {
            format!("{} ({}, {})", d.name, d.account, date)
        }
    }
    fn exit(&self) -> &'static str {
        if self.zh { "退出" } else { "Exit" }
    }
    fn revoke_title(&self) -> &'static str {
        if self.zh {
            "撤销授权"
        } else {
            "Revoke access"
        }
    }
    fn revoke_confirm(&self, d: &Device) -> String {
        if self.zh {
            format!(
                "确定要撤销「{}」的授权吗？\n撤销后，该设备正在进行的远程控制将立即结束，再次连接需要重新输入 Windows 账户密码。",
                d.name
            )
        } else {
            format!(
                "Revoke access for “{}”?\nAny remote control by this device ends immediately. It will need the Windows account password to connect again.",
                d.name
            )
        }
    }
    fn exit_title(&self) -> &'static str {
        if self.zh {
            "退出高性能组件"
        } else {
            "Exit the high-performance component"
        }
    }
    fn exit_confirm(&self, controlling: &[Device]) -> String {
        let name = controlling
            .first()
            .map(|d| d.name.as_str())
            .unwrap_or_default();
        if self.zh {
            format!(
                "确定要退出吗？\n「{name}」的远程控制将立即结束。退出后，在下次开机或手动启动之前，将无法以高性能模式连接此计算机。"
            )
        } else {
            format!(
                "Exit?\nThe remote control by “{name}” ends immediately. High-performance mode cannot connect to this computer until the component starts again (at the next startup or when started manually)."
            )
        }
    }
    fn failed(&self, e: &str) -> String {
        if self.zh {
            format!("操作失败：{e}")
        } else {
            format!("The operation failed: {e}")
        }
    }
    fn title(&self) -> &'static str {
        if self.zh {
            "EverShell 高性能组件"
        } else {
            "EverShell high-performance component"
        }
    }
}

#[derive(Default)]
struct State {
    running: bool,
    controlling: Vec<Device>,
    devices: Vec<Device>,
    shown: Option<(bool, String)>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
static TASKBAR_CREATED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn texts() -> Texts {
    use windows::Win32::Globalization::GetUserDefaultUILanguage;
    // 主语言 ID：LANG_CHINESE = 0x04
    Texts {
        zh: unsafe { GetUserDefaultUILanguage() } & 0x3ff == 0x04,
    }
}

fn local_date(unix: u64) -> String {
    // Unix 秒 → FILETIME（1601 年起的 100 纳秒）
    let ft = (unix + 11_644_473_600) * 10_000_000;
    let ft = FILETIME {
        dwLowDateTime: ft as u32,
        dwHighDateTime: (ft >> 32) as u32,
    };
    unsafe {
        let mut utc = SYSTEMTIME::default();
        let mut local = SYSTEMTIME::default();
        if FileTimeToSystemTime(&ft, &mut utc).is_err()
            || SystemTimeToTzSpecificLocalTime(None, &utc, &mut local).is_err()
        {
            return "-".into();
        }
        format!("{:04}-{:02}-{:02}", local.wYear, local.wMonth, local.wDay)
    }
}

/// 任务栏是浅色的吗（HKCU 的 SystemUsesLightTheme）
fn light_taskbar() -> bool {
    winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|k| k.get_value::<u32, _>("SystemUsesLightTheme"))
        .is_ok_and(|v| v == 1)
}

/// 从 .ico 文件里挑一个最接近 `size` 的尺寸建图标
fn load_icon(ico: &[u8], size: u32) -> Option<HICON> {
    let count = u16::from_le_bytes([*ico.get(4)?, *ico.get(5)?]) as usize;
    let mut best: Option<(u32, usize, usize)> = None;
    for i in 0..count {
        let e = ico.get(6 + 16 * i..6 + 16 * (i + 1))?;
        let w = if e[0] == 0 { 256 } else { u32::from(e[0]) };
        let len = u32::from_le_bytes([e[8], e[9], e[10], e[11]]) as usize;
        let off = u32::from_le_bytes([e[12], e[13], e[14], e[15]]) as usize;
        let score = if w >= size { w - size } else { (size - w) * 4 };
        if best.is_none_or(|(s, _, _)| score < s) {
            best = Some((score, off, len));
        }
    }
    let (_, off, len) = best?;
    let data = ico.get(off..off + len)?;
    unsafe {
        CreateIconFromResourceEx(
            data,
            true,
            0x0003_0000,
            size as i32,
            size as i32,
            LR_DEFAULTCOLOR,
        )
        .ok()
    }
}

fn notify_data(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        uCallbackMessage: CALLBACK,
        ..Default::default()
    }
}

/// 按状态更新图标和提示文字（和上次一样就不动）
fn refresh(hwnd: HWND, add: bool) {
    let t = texts();
    let (active, tip) = {
        let st = STATE.lock().unwrap();
        let st = st.as_ref().expect("已初始化");
        (
            st.running && !st.controlling.is_empty(),
            t.tip(&st.controlling, st.running),
        )
    };
    let light = light_taskbar();
    {
        let mut st = STATE.lock().unwrap();
        let st = st.as_mut().expect("已初始化");
        let key = (active, format!("{tip}{light}"));
        if !add && st.shown.as_ref() == Some(&key) {
            return;
        }
        st.shown = Some(key);
    }
    let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96);
    let size = 16 * dpi / 96;
    let ico = if active {
        ICON_ACTIVE
    } else if light {
        ICON_IDLE_LIGHT
    } else {
        ICON_IDLE_DARK
    };
    let icon = load_icon(ico, size).unwrap_or_default();
    let mut nid = notify_data(hwnd);
    nid.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE;
    nid.hIcon = icon;
    let tip16: Vec<u16> = tip.encode_utf16().take(nid.szTip.len() - 1).collect();
    nid.szTip[..tip16.len()].copy_from_slice(&tip16);
    unsafe {
        // 改不了（图标还没加过、资源管理器重启过）就加
        if add || !Shell_NotifyIconW(NIM_MODIFY, &nid).as_bool() {
            let _ = Shell_NotifyIconW(NIM_ADD, &nid);
        }
        if !icon.is_invalid() {
            let _ = DestroyIcon(icon);
        }
    }
}

fn poll() {
    let (running, controlling, devices) = match trayipc::ask(&TrayRequest::Status) {
        Ok(TrayResponse::Status {
            controlling,
            devices,
        }) => (true, controlling, devices),
        // 不是控制台会话里的人：服务在运行，但不告诉它细节
        Ok(_) => (true, Vec::new(), Vec::new()),
        Err(_) => (false, Vec::new(), Vec::new()),
    };
    let mut st = STATE.lock().unwrap();
    let st = st.as_mut().expect("已初始化");
    st.running = running;
    st.controlling = controlling;
    st.devices = devices;
}

fn message(hwnd: HWND, text: &str, title: &str, yes_no: bool) -> bool {
    let flags = if yes_no {
        MB_YESNO | MB_ICONWARNING
    } else {
        MB_OK | MB_ICONWARNING
    };
    unsafe {
        MessageBoxW(
            Some(hwnd),
            &HSTRING::from(text),
            &HSTRING::from(title),
            flags,
        ) == IDYES
    }
}

fn act(hwnd: HWND, req: TrayRequest) {
    let t = texts();
    match trayipc::ask(&req) {
        Ok(TrayResponse::Done) => {}
        Ok(TrayResponse::Error(e)) => {
            message(hwnd, &t.failed(&e), t.title(), false);
        }
        Ok(_) => {}
        Err(e) => {
            message(hwnd, &t.failed(&e.to_string()), t.title(), false);
        }
    }
}

fn show_menu(hwnd: HWND) {
    poll();
    let t = texts();
    let (running, controlling, devices) = {
        let st = STATE.lock().unwrap();
        let st = st.as_ref().expect("已初始化");
        (st.running, st.controlling.clone(), st.devices.clone())
    };
    unsafe {
        let Ok(menu) = CreatePopupMenu() else { return };
        let add = |m: HMENU, flags, id: u32, text: &str| {
            let _ = AppendMenuW(m, flags, id as usize, &HSTRING::from(text));
        };
        add(
            menu,
            MF_STRING | MF_GRAYED,
            1,
            &t.header(&controlling, running),
        );
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        if running {
            let grey = if controlling.is_empty() {
                MF_GRAYED
            } else {
                MF_STRING
            };
            add(menu, MF_STRING | grey, CMD_DISCONNECT, t.disconnect());
            add(
                menu,
                MF_STRING | grey,
                CMD_REVOKE_CURRENT,
                t.revoke_current(),
            );
            if let Ok(sub) = CreatePopupMenu() {
                if devices.is_empty() {
                    add(sub, MF_STRING | MF_GRAYED, 0, t.no_devices());
                }
                for (i, d) in devices.iter().enumerate() {
                    add(sub, MF_STRING, CMD_DEVICE + i as u32, &t.device_item(d));
                }
                let _ = AppendMenuW(menu, MF_POPUP, sub.0 as usize, &HSTRING::from(t.devices()));
            }
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        }
        add(menu, MF_STRING, CMD_EXIT, t.exit());
        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        // 不先把窗口提到前台的话，点菜单外面菜单不会消失
        let _ = SetForegroundWindow(hwnd);
        let cmd = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            Some(0),
            hwnd,
            None,
        );
        let _ = DestroyMenu(menu);
        let cmd = cmd.0 as u32;
        match cmd {
            CMD_DISCONNECT => act(hwnd, TrayRequest::Disconnect),
            CMD_REVOKE_CURRENT => {
                for d in &controlling {
                    if message(hwnd, &t.revoke_confirm(d), t.revoke_title(), true) {
                        act(hwnd, TrayRequest::Revoke(d.id.clone()));
                    }
                }
            }
            CMD_EXIT => {
                if running
                    && !controlling.is_empty()
                    && !message(hwnd, &t.exit_confirm(&controlling), t.exit_title(), true)
                {
                    return;
                }
                if running {
                    act(hwnd, TrayRequest::Stop);
                }
                let nid = notify_data(hwnd);
                let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
                let _ = KillTimer(Some(hwnd), TIMER);
                PostQuitMessage(0);
            }
            c if c >= CMD_DEVICE => {
                if let Some(d) = devices.get((c - CMD_DEVICE) as usize)
                    && message(hwnd, &t.revoke_confirm(d), t.revoke_title(), true)
                {
                    act(hwnd, TrayRequest::Revoke(d.id.clone()));
                }
            }
            _ => {}
        }
    }
    poll();
    refresh(hwnd, false);
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TIMER => {
            poll();
            refresh(hwnd, false);
            LRESULT(0)
        }
        CALLBACK => {
            let ev = (lp.0 & 0xffff) as u32;
            if ev == WM_RBUTTONUP || ev == WM_LBUTTONUP || ev == WM_CONTEXTMENU {
                show_menu(hwnd);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            let nid = notify_data(hwnd);
            unsafe {
                let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
                PostQuitMessage(0);
            }
            LRESULT(0)
        }
        m if m != 0 && m == TASKBAR_CREATED.load(std::sync::atomic::Ordering::Relaxed) => {
            // 资源管理器重启了：图标要重新加
            refresh(hwnd, true);
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    }
}

pub fn main() -> i32 {
    // 每个登录会话一个
    let Some(_single) = single_instance() else {
        return 0;
    };
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    *STATE.lock().unwrap() = Some(State::default());
    unsafe {
        let Ok(module) = GetModuleHandleW(None) else {
            return 1;
        };
        let class = w!("EverShellHostTray");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: module.into(),
            lpszClassName: class,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return 1;
        }
        let Ok(hwnd) = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("EverShell host tray"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            None,
            None,
            Some(module.into()),
            None,
        ) else {
            return 1;
        };
        TASKBAR_CREATED.store(
            RegisterWindowMessageW(w!("TaskbarCreated")),
            std::sync::atomic::Ordering::Relaxed,
        );
        poll();
        refresh(hwnd, true);
        SetTimer(Some(hwnd), TIMER, 1000, None);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            DispatchMessageW(&msg);
        }
    }
    0
}

struct Instance(windows::Win32::Foundation::HANDLE);

impl Drop for Instance {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

fn single_instance() -> Option<Instance> {
    use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
    use windows::Win32::System::Threading::CreateMutexW;
    unsafe {
        let h = CreateMutexW(None, true, w!("Local\\EverShellHost.Tray")).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = windows::Win32::Foundation::CloseHandle(h);
            return None;
        }
        Some(Instance(h))
    }
}
