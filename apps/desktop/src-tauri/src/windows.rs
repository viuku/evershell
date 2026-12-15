//! 主窗口以外的独立窗口：编辑器（docs/specs/remote-edit.md）、连接管理器（docs/specs/manager-window.md）、
//! AI 接入（docs/specs/ai-channel.md）。标签移出来的会话小窗（docs/specs/tab-windows.md）可以有好几个，
//! 在 session_windows.rs；建窗口的写法（`builder`）和这里共用，关主窗口、窗口销毁时也经过这里。
//!
//! 各自同一时刻只有一个。文件读写、连接、AI 接入的控制器都在主窗口，独立窗口和主窗口用 `editor-msg`、`manager-msg`、
//! `ai-msg` 事件收发消息；这里只管开窗口，以及关窗口时别把编辑器里没保存的修改丢了。
//!
//! 连接管理器在启动后就悄悄建好、藏着（`manager_window_preload`），点开时只是亮出来，关闭也只是藏起来：
//! 新建一个窗口要启动一个网页、把界面代码加载一遍，要等一会儿，所有者嫌慢（2026-10-23）。
//! AI 接入窗口不常开，不值得常驻一个网页进程：不预先建，关掉就销毁。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::window::Color;
use tauri::{AppHandle, CloseRequestApi, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};

use crate::session_windows;

pub const MAIN: &str = "main";
pub const EDITOR: &str = "editor";
pub const MANAGER: &str = "manager";
pub const AI: &str = "ai";
/// 独立窗口和主窗口之间的消息，内容由前端定（packages/ui/src/core/remote-edit.ts、manager-link.ts、ai-link.ts）
const EDITOR_MSG: &str = "editor-msg";
const MANAGER_MSG: &str = "manager-msg";
const AI_MSG: &str = "ai-msg";
/// 要关主窗口时，编辑窗口里还有没保存的：让它问一下
const QUIT_EVENT: &str = "editor-quit-requested";
/// 点了主窗口的关闭按钮：让主窗口先问“确定关闭窗口吗”（照 FinalShell，所有者 2026-10-23 要的）
const MAIN_CLOSE_EVENT: &str = "main-close-requested";

#[derive(Default)]
pub struct EditorState {
    /// 编辑窗口里有没保存的修改（编辑窗口自己报上来）
    dirty: AtomicBool,
    /// 用户已经在编辑窗口里选了保存或不保存，接下来的关闭不再拦
    quitting: AtomicBool,
    /// 用户在主窗口的“确定关闭窗口吗”里点了关闭，这一次关闭不再问
    close_confirmed: AtomicBool,
}

/// `#rrggbb` → 颜色；格式不对返回 None
pub(crate) fn parse_color(hex: &str) -> Option<Color> {
    let hex = hex.trim().strip_prefix('#')?;
    if hex.len() != 6 || !hex.is_ascii() {
        return None;
    }
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some(Color(byte(0)?, byte(2)?, byte(4)?, 255))
}

/// 一个独立窗口长什么样
struct Spec {
    label: &'static str,
    title: &'static str,
    size: (f64, f64),
    min: (f64, f64),
}

const EDITOR_SPEC: Spec = Spec { label: EDITOR, title: "编辑器", size: (980.0, 680.0), min: (520.0, 360.0) };
const MANAGER_SPEC: Spec = Spec { label: MANAGER, title: "连接管理器", size: (940.0, 640.0), min: (640.0, 400.0) };
const AI_SPEC: Spec = Spec { label: AI, title: "AI 接入", size: (600.0, 680.0), min: (520.0, 480.0) };

pub(crate) fn reveal(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// 独立窗口共同的建法（这里的几个和会话小窗都用）：和主窗口加载同一个页面，前端按窗口标签决定显示哪个界面。
/// `background` 是界面现在的底色：网页还没画出来时系统默认铺白底，深色模式下一开窗口会白一下，
/// 设了底色就露出这个颜色，看不出来。调用方再定藏不藏、放在哪，然后 build
pub(crate) fn builder<'a>(
    app: &'a AppHandle,
    label: &str,
    title: &str,
    size: (f64, f64),
    min: (f64, f64),
    background: Option<&str>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(size.0, size.1)
        .min_inner_size(min.0, min.1)
        // 拖进窗口的文件交给网页处理（导入连接的拖放区），见 docs/handbook/pitfalls.md
        .disable_drag_drop_handler();
    let builder = match background.and_then(parse_color) {
        Some(color) => builder.background_color(color),
        None => builder,
    };
    // 和主窗口一样隐藏系统标题栏（tauri.macos.conf.json），顶上那条和主窗口标签栏一样高，红绿灯叠在左边
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 21.0));
    builder
}

/// 打开某个独立窗口，已经有了（开着或藏着）就亮出来、切到前面。`visible` 为 false 时只建好、先藏着
fn open_window(app: &AppHandle, spec: &Spec, background: Option<String>, visible: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(spec.label) {
        if visible {
            reveal(&w);
        }
        return Ok(());
    }
    builder(app, spec.label, spec.title, spec.size, spec.min, background.as_deref())
        .visible(visible)
        .build()
        .map_err(|e| format!("无法打开「{}」窗口：{e}", spec.title))?;
    Ok(())
}

/// 打开编辑窗口，已经开着就切到前面
#[tauri::command]
pub async fn editor_window_open(app: AppHandle, background: Option<String>) -> Result<(), String> {
    open_window(&app, &EDITOR_SPEC, background, true)
}

/// 打开连接管理器窗口：预先建好的话直接亮出来
#[tauri::command]
pub async fn manager_window_open(app: AppHandle, background: Option<String>) -> Result<(), String> {
    open_window(&app, &MANAGER_SPEC, background, true)
}

/// 主窗口启动后调：把连接管理器窗口先建好、藏着，点开时不用再等它加载
#[tauri::command]
pub async fn manager_window_preload(app: AppHandle, background: Option<String>) -> Result<(), String> {
    open_window(&app, &MANAGER_SPEC, background, false)
}

/// 打开「AI 接入」窗口，已经开着就切到前面。不预先建，关掉（红点、关闭快捷键）就销毁，下次打开重新建
#[tauri::command]
pub async fn ai_window_open(app: AppHandle, background: Option<String>) -> Result<(), String> {
    open_window(&app, &AI_SPEC, background, true)
}

/// 连接管理器“关掉”时其实是藏起来，下次打开就不用再加载
#[tauri::command]
pub fn window_hide(window: WebviewWindow) {
    let _ = window.hide();
}

/// 点了连接管理器的关闭按钮（红点）：藏起来，不真的关
pub fn on_manager_close_requested(window: &tauri::Window, api: &CloseRequestApi) {
    api.prevent_close();
    let _ = window.hide();
}

/// 把主窗口切到前面（在连接管理器里点了连接，连接是在主窗口里开的；AI 要所有者确认时），最小化或藏起来的也亮出来
#[tauri::command]
pub fn main_window_focus(app: AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        reveal(&w);
    }
}

#[tauri::command]
pub fn editor_set_dirty(state: State<'_, EditorState>, dirty: bool) {
    state.dirty.store(dirty, Ordering::Relaxed);
}

/// 编辑窗口里选了保存或不保存之后调：关掉编辑窗口，再关主窗口
#[tauri::command]
pub fn editor_quit(app: AppHandle, state: State<'_, EditorState>) {
    state.quitting.store(true, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window(EDITOR) {
        let _ = w.destroy();
    }
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.close();
    }
}

/// 主窗口里点了“确定关闭”：再关一次，这次不问
#[tauri::command]
pub fn main_close_confirmed(app: AppHandle, state: State<'_, EditorState>) {
    state.close_confirmed.store(true, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.close();
    }
}

/// 要关主窗口了。先让主窗口问一句“确定关闭窗口吗”（有会话小窗时连小窗一起问，只问这一次）；点了关闭以后，
/// 编辑窗口有没保存的就再让编辑窗口问；都没问题就把独立窗口、会话小窗（含藏着的备用小窗）一起关掉。
/// 主窗口一关等于退出：会话都要断，独立窗口留着也没用，藏着的窗口还会让应用退不出去
pub fn on_main_close_requested(app: &AppHandle, api: &CloseRequestApi) {
    let state = app.state::<EditorState>();
    // 编辑窗口问完、选了保存或不保存再来关的，不用再问一遍
    let confirmed = state.close_confirmed.swap(false, Ordering::Relaxed) || state.quitting.load(Ordering::Relaxed);
    if !confirmed {
        api.prevent_close();
        let _ = app.emit_to(MAIN, MAIN_CLOSE_EVENT, ());
        return;
    }
    if let Some(editor) = app.get_webview_window(EDITOR) {
        if state.dirty.load(Ordering::Relaxed) && !state.quitting.load(Ordering::Relaxed) {
            api.prevent_close();
            let _ = editor.unminimize();
            let _ = editor.set_focus();
            let _ = editor.emit_to(EDITOR, QUIT_EVENT, ());
            return;
        }
        let _ = editor.destroy();
    }
    for label in [MANAGER, AI] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.destroy();
        }
    }
    // 小窗自己的「确定要关闭该窗口吗」不再问：destroy 不经过关闭请求。归小窗的会话随窗口销毁关掉（lib.rs）
    session_windows::close_all(app);
    #[cfg(all(debug_assertions, target_os = "macos"))]
    crate::lab::close_all(app);
}

/// 独立窗口没了：告诉主窗口，它攒着的消息、记着的文档都可以忘了。会话小窗的见 session_windows.rs
pub fn on_window_destroyed(app: &AppHandle, label: &str) {
    if label.starts_with(session_windows::PREFIX) {
        session_windows::on_destroyed(app, label);
        return;
    }
    let event = match label {
        // 平常主窗口经 on_main_close_requested 关，小窗已经一起销毁；万一主窗口是别的路子没的，也不留小窗
        MAIN => {
            session_windows::close_all(app);
            return;
        }
        EDITOR => {
            app.state::<EditorState>().dirty.store(false, Ordering::Relaxed);
            EDITOR_MSG
        }
        MANAGER => MANAGER_MSG,
        AI => AI_MSG,
        _ => return,
    };
    let _ = app.emit_to(MAIN, event, serde_json::json!({ "type": "gone" }));
}

/// 调试版用，给 scripts/mac-preview.sh 截图看样子（不用点界面）：
/// - `EVERSHELL_OPEN=manager`：启动 4 秒后（主窗口已经把它预先建好了）把连接管理器亮出来，也能看出预先建好的窗口是不是一亮就有内容
/// - `EVERSHELL_OPEN=ai`：启动 4 秒后打开「AI 接入」窗口（不预先建，现建）
/// - `EVERSHELL_OPEN=close`：启动 4 秒后像点了主窗口的关闭按钮一样，看“确定关闭窗口吗”
/// - `EVERSHELL_OPEN=session`：启动 1 秒后像主窗口那样预先建好备用小窗，4 秒后像「移到新窗口」那样把它亮出来，
///   标题「会话窗口」，不带包（小窗里是「该窗口中没有会话」）。看小窗的标题栏、红绿灯、底色
/// - `EVERSHELL_OPEN=lab`：启动 4 秒后打开「拖动实验」窗口和旁边一个实验小窗，菜单栏多一个「实验」菜单
///   （Mac，src/lab.rs，标签拖成独立窗口的风险实验，用完删）
#[cfg(debug_assertions)]
pub fn open_from_env(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok(crate::lab::LAB) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(4));
            crate::lab::open(&app);
        });
    }
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok("close") {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(4));
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.close();
            }
        });
    }
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok("session") {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(1));
            session_windows::spare_fill(&app, Some("#1c1c1e"));
            std::thread::sleep(std::time::Duration::from_secs(3));
            let state = app.state::<session_windows::SessionWindows>();
            if let Err(e) = session_windows::open(&app, &state, None, "会话窗口", Some("#1c1c1e".into()), None) {
                log::warn!("{e}");
            }
        });
    }
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok(MANAGER) {
        let app = app.clone();
        // 桌面端没开 tokio 的计时功能，用一个普通线程等
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(4));
            tauri::async_runtime::block_on(async {
                // 和所有者平时用的深色一样的底色
                let _ = manager_window_open(app, Some("#1c1c1e".into())).await;
            });
        });
    }
    if std::env::var("EVERSHELL_OPEN").as_deref() == Ok(AI) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(4));
            tauri::async_runtime::block_on(async {
                let _ = ai_window_open(app, Some("#1c1c1e".into())).await;
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_colors() {
        assert_eq!(parse_color("#1c1c1e"), Some(Color(0x1c, 0x1c, 0x1e, 255)));
        assert_eq!(parse_color(" #FFFFFF "), Some(Color(255, 255, 255, 255)));
        assert_eq!(parse_color("1c1c1e"), None);
        assert_eq!(parse_color("#fff"), None);
        assert_eq!(parse_color("#gggggg"), None);
        assert_eq!(parse_color("#中文字"), None);
    }
}
