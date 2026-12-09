//! 本机剪贴板的文字，远程桌面和 Windows 共享剪贴板用（docs/specs/remote-desktop.md「剪贴板」）。
//!
//! 网页里的 `navigator.clipboard.readText()` 在 WKWebView 中会先弹一个「粘贴」小按钮，不是用户操作引起的读取
//! 可能直接被拒绝；远程桌面每次回到画面都要读一次，所以桌面端由应用自己读写系统剪贴板（Mac 是 NSPasteboard），
//! 前端经 `SshBackend.clipboard` 调这里（docs/handbook/pitfalls.md）。
//!
//! 新版 macOS 的剪贴板隐私：应用不经用户操作读取通用剪贴板时，系统可能弹窗询问（「询问」状态下每次读都问，
//! 用户可以在系统设置中改成始终允许）。所以记下上次读取时剪贴板的变更计数（changeCount，不碰内容），
//! 没变就直接给上次的结果，不再读；自己写进去的文字也记下，读回来时不用再问系统。
//!
//! 剪贴板的内容不进日志、不拼进报错。

use tauri::AppHandle;

/// 读到的文字最多多少字节（UTF-8），超了当作没有文字。和远程桌面内核的剪贴板上限一样大
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;

/// 超过上限的文字当作没有
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn within_limit(utf8_len: usize) -> bool {
    utf8_len <= MAX_TEXT_BYTES
}

/// 上次读取或写入时剪贴板的样子。内容可能是用户复制的密码，不实现 Debug
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Last {
    /// 当时的变更计数，任何程序改了剪贴板都会变
    count: isize,
    /// 当时的文字；没有文字、超过上限、系统不让读时为 None
    text: Option<String>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Last {
    /// 剪贴板从那以后没变过，就用当时的结果
    fn reuse(&self, count: isize) -> Option<Option<String>> {
        (self.count == count).then(|| self.text.clone())
    }
}

/// 读本机剪贴板里的文字；没有文字（或超过 8 MiB、系统不让读）时返回 None
#[tauri::command]
pub async fn clipboard_read_text(app: AppHandle) -> Result<Option<String>, String> {
    on_main_thread(&app, platform::read_text).await
}

/// 把文字写进本机剪贴板，替换原来的内容。不限长：Windows 那边的文字远程桌面内核已经限过
#[tauri::command]
pub async fn clipboard_write_text(app: AppHandle, text: String) -> Result<(), String> {
    on_main_thread(&app, move || platform::write_text(text)).await
}

/// AppKit 的东西在主线程上用（同 commands.rs 的 local_pick_key_file），这里等它做完
async fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("无法访问剪贴板：{e}"))?;
    rx.await.map_err(|_| "无法访问剪贴板：主线程未响应".to_string())?
}

#[cfg(target_os = "macos")]
mod platform {
    use std::cell::RefCell;

    use objc2::MainThreadMarker;
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;

    use super::{Last, within_limit};

    const NOT_MAIN: &str = "无法访问剪贴板：只能在主线程访问";

    thread_local! {
        /// 只在主线程上读写（read_text、write_text 都先确认在主线程）
        static LAST: RefCell<Option<Last>> = const { RefCell::new(None) };
    }

    pub fn read_text() -> Result<Option<String>, String> {
        MainThreadMarker::new().ok_or(NOT_MAIN)?;
        Ok(autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            let count = board.changeCount();
            if let Some(same) = LAST.with_borrow(|last| last.as_ref().and_then(|l| l.reuse(count))) {
                return same;
            }
            // SAFETY: AppKit 导出的常量，进程运行期间一直有效
            let kind = unsafe { NSPasteboardTypeString };
            // 新版 macOS 在这一步可能弹窗问用户；不让读时得到的是 None
            let text = board.stringForType(kind).filter(|s| within_limit(s.len())).map(|s| s.to_string());
            // 读的过程中剪贴板又变了的话，计数对不上，下次会重新读
            LAST.set(Some(Last { count, text: text.clone() }));
            text
        }))
    }

    pub fn write_text(text: String) -> Result<(), String> {
        MainThreadMarker::new().ok_or(NOT_MAIN)?;
        autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            // SAFETY: 同 read_text
            let kind = unsafe { NSPasteboardTypeString };
            if !board.setString_forType(&NSString::from_str(&text), kind) {
                LAST.set(None);
                return Err("写入剪贴板失败".to_string());
            }
            let count = board.changeCount();
            LAST.set(Some(Last { count, text: within_limit(text.len()).then_some(text) }));
            Ok(())
        })
    }
}

/// Windows、Linux 以后再做（Windows 打算走系统的剪贴板接口）
#[cfg(not(target_os = "macos"))]
mod platform {
    const UNSUPPORTED: &str = "当前系统暂不支持直接读写剪贴板";

    pub fn read_text() -> Result<Option<String>, String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn write_text(_text: String) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(test)]
mod tests {
    // 只测纯逻辑：真去读写系统剪贴板会动到所有者正在用的剪贴板
    use super::*;

    #[test]
    fn text_over_8_mib_counts_as_none() {
        assert!(within_limit(0));
        assert!(within_limit(8 * 1024 * 1024));
        assert!(!within_limit(8 * 1024 * 1024 + 1));
    }

    #[test]
    fn reuses_last_result_only_while_count_unchanged() {
        let last = Last { count: 7, text: Some("ipconfig".into()) };
        assert_eq!(last.reuse(7), Some(Some("ipconfig".to_string())));
        assert_eq!(last.reuse(8), None);
        // 上次没有文字（或者系统不让读）也照用，免得每次回到画面都再问一遍
        let empty = Last { count: 3, text: None };
        assert_eq!(empty.reuse(3), Some(None));
        assert_eq!(empty.reuse(4), None);
    }
}
