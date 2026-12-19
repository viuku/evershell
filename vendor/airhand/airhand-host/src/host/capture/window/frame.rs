//! 只查询和调整已经选中的窗口。采集、标题栏和输入都使用 DWM 可见边界的物理像素。

use std::time::{Duration, Instant};

use airhand_proto::session::{AppFrame, AppWindow, ApplicationState};
use windows::Win32::Foundation::{LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GWL_STYLE, GetWindowLongW, GetWindowRect, HTCAPTION, IsZoomed, SM_CXPADDEDBORDER, SM_CYCAPTION,
    SM_CYSIZEFRAME, SMTO_ABORTIFHUNG, SMTO_BLOCK, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOZORDER,
    SendMessageTimeoutW, SetWindowPos, WM_NCHITTEST, WS_THICKFRAME,
};

use super::{Target, Window, dpi_aware};

impl Window {
    fn resizable(self) -> bool {
        unsafe { GetWindowLongW(self.hwnd(), GWL_STYLE) as u32 & WS_THICKFRAME.0 != 0 }
    }

    /// Chrome 等窗口把标签页也放在标题栏里，不能把顶部整条当成拖动区。
    /// 只在选择、换标题或改变大小时向目标询问，限制次数和总等待时间，超时宁可少报。
    fn frame(self, r: RECT, maximized: bool) -> AppFrame {
        let hwnd = self.hwnd();
        let dpi = unsafe { GetDpiForWindow(hwnd) }.clamp(96, 480);
        let metric = |index| unsafe { GetSystemMetricsForDpi(index, dpi) };
        let height =
            (metric(SM_CYCAPTION) + metric(SM_CYSIZEFRAME) + metric(SM_CXPADDEDBORDER)).max(1);
        let mut drag: Vec<[u32; 2]> = Vec::new();
        let width = r.right.abs_diff(r.left);
        let step = (dpi / 8).max(width.div_ceil(128));
        let deadline = Instant::now() + Duration::from_millis(16);
        let y = r.top + height / 2;
        for x in (0..width).step_by(step as usize) {
            if Instant::now() >= deadline {
                break;
            }
            let screen_x = r.left + x as i32;
            let point = (screen_x as u16 as u32) | ((y as u16 as u32) << 16);
            let mut hit = 0;
            let ok = unsafe {
                SendMessageTimeoutW(
                    hwnd,
                    WM_NCHITTEST,
                    WPARAM(0),
                    LPARAM(point as isize),
                    SMTO_BLOCK | SMTO_ABORTIFHUNG,
                    8,
                    Some(&mut hit),
                )
            };
            if ok.0 == 0 {
                break;
            }
            if hit == HTCAPTION as usize {
                // 只取连续命中的样点之间，宁可在控件旁留一点空隙。
                if let Some([_, end]) = drag.last_mut()
                    && *end + step == x
                {
                    *end = x;
                } else {
                    drag.push([x, x]);
                }
            }
        }
        drag.retain(|[left, right]| right > left);
        AppFrame {
            resizable: self.resizable(),
            maximized,
            caption_height: height as u32,
            drag,
        }
    }

    pub(crate) fn selected(
        self,
        previous: &AppWindow,
        state: ApplicationState,
    ) -> Option<AppWindow> {
        // 最小化时 Windows 会给出任务栏占位尺寸，不能用它调整控制端的窗口。
        if state == ApplicationState::Minimized {
            return Some(previous.clone());
        }
        dpi_aware(|| {
            let mut info = self.describe(previous.id)?;
            let maximized = unsafe { IsZoomed(self.hwnd()).as_bool() };
            info.frame = if info.width == previous.width
                && info.height == previous.height
                && info.title == previous.title
                && previous
                    .frame
                    .as_ref()
                    .is_some_and(|f| f.maximized == maximized)
            {
                previous.frame.clone()
            } else {
                let r = self.bounds()?;
                Some(tokio::task::block_in_place(|| self.frame(r, maximized)))
            };
            Some(info)
        })
    }
}

/// 尽可能按请求的尺寸重排；大于工作区时等比限制，确保按钮仍可用鼠标命中。
fn placement(visible: RECT, work: RECT, [width, height]: [u32; 2]) -> Option<RECT> {
    if !(64..=16384).contains(&width) || !(64..=16384).contains(&height) {
        return None;
    }
    let scale = 1f64
        .min(f64::from(work.right - work.left) / f64::from(width))
        .min(f64::from(work.bottom - work.top) / f64::from(height));
    let w = (f64::from(width) * scale).round() as i32;
    let h = (f64::from(height) * scale).round() as i32;
    if w < 64 || h < 64 || w * h > 8192 * 4320 {
        return None;
    }
    let left = visible.left.clamp(work.left, work.right - w);
    let top = visible.top.clamp(work.top, work.bottom - h);
    Some(RECT {
        left,
        top,
        right: left + w,
        bottom: top + h,
    })
}

impl Target {
    pub(crate) fn resize(&self, size: [u32; 2]) {
        if !self.ready()
            || !matches!(
                self.state(),
                ApplicationState::Active | ApplicationState::Inactive
            )
        {
            return;
        }
        dpi_aware(|| unsafe {
            let hwnd = self.window.hwnd();
            if !self.window.resizable()
                || !IsWindowEnabled(hwnd).as_bool()
                || IsZoomed(hwnd).as_bool()
            {
                return;
            }
            let mut monitor = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let mut outer = RECT::default();
            if !GetMonitorInfoW(
                MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
                &mut monitor,
            )
            .as_bool()
                || GetWindowRect(hwnd, &mut outer).is_err()
            {
                return;
            }
            let Some(r) = self.window.bounds() else {
                return;
            };
            let Some(to) = placement(r, monitor.rcWork, size) else {
                return;
            };
            if to == r
                || !matches!(
                    self.state(),
                    ApplicationState::Active | ApplicationState::Inactive
                )
            {
                return;
            }
            // SetWindowPos 要求包含不可见缩放边框的尺寸。不给控制端指定位置、Z 序或激活其他窗口的能力。
            let _ = SetWindowPos(
                hwnd,
                None,
                to.left + outer.left - r.left,
                to.top + outer.top - r.top,
                to.right - to.left + (outer.right - outer.left) - (r.right - r.left),
                to.bottom - to.top + (outer.bottom - outer.top) - (r.bottom - r.top),
                SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOZORDER,
            );
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resize_stays_on_the_targets_monitor_and_rejects_invalid_sizes() {
        let work = RECT {
            left: -1920,
            top: 40,
            right: 0,
            bottom: 1120,
        };
        let window = RECT {
            left: -500,
            top: 20,
            right: -100,
            bottom: 420,
        };
        assert_eq!(
            placement(window, work, [800, 600]),
            Some(RECT {
                left: -800,
                top: 40,
                right: 0,
                bottom: 640
            })
        );
        assert_eq!(placement(window, work, [3840, 2160]), Some(work));
        assert!(placement(window, work, [0, 200]).is_none());
        assert!(placement(window, work, [u32::MAX, 600]).is_none());
    }
}
