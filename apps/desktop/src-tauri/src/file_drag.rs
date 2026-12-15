//! 跨窗口拖文件（docs/specs/tab-windows.md「在两台服务器之间复制」的「跨窗口的拖动」；命令和收件箱消息的格式见施工计划
//! 任务 16 的接口）。
//!
//! 文件区的拖动是网页用指针事件自己做的，按住鼠标时别的窗口收不到指针事件。所以指针一离开来源窗口，网页就调
//! `file_drag_begin`，把「拖的是什么」（界面的 `FileDragPayload`，Rust 不解析）交给 Rust，由 Rust 接手：
//! - 起一个线程每 16 毫秒读鼠标键，交给主线程用 `windowNumberAtPoint` 认指针下面最上层的窗口（实验 ⑤ 的写法）：
//!   是我们的主窗口或小窗、且不是来源窗口才算；别的应用的窗口挡在上面、指针在桌面上都算不在我们的窗口上。认出来的窗口
//!   经收件箱收到 `fileDragOver`（指针在它网页里的坐标），指针离开它时收到 `fileDragLeave`。
//! - 左键松开时指针下面有这样的窗口：内容记成「给它的」，给它发 `fileDragDrop`（不带内容），它随后用 `file_drag_take`
//!   取，只有它取得到、取一次就没了；它收过 `fileDragOver` 的话随后再收一条 `fileDragLeave`。它随后切到前面、得到焦点
//!   （同名提示框弹在它里面，键盘、第一下单击都落在它上面）。来源窗口收到 `fileDragEnd { dropped }`。来源窗口 `file_drag_cancel`（指针回到本窗口、按了 Esc）、来源窗口没了、60 秒没松手，
//!   都算拖完、没放下。每次拖动 `fileDragEnd` 只发一次。
//! - 同一时间只有一个拖动：新的开始时，旧的按取消收尾；上一次放下了没人取的内容作废。
//! - **内容不进日志、不进事件**：只经 invoke 的请求（来源窗口交来）和回复（目标窗口取走）传，收件箱的消息里也没有；
//!   序列化后超过 256 KB 的不收。
//!
//! 拖动的状态（谁在拖、指针在谁上面、放给了谁、要发哪些消息）是 [`FileDragState`]，不依赖 Tauri，可以单独测试。
//! 读鼠标键、认窗口只在 Mac 上有（pointer.rs 的 `mac`），别的系统上 `file_drag_begin` 报「当前系统不支持」。

use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::pointer::{Pt, is_session_or_main};
use crate::window_msg::{self, Mail};

/// 拖的内容序列化后最多多大
pub const MAX_PAYLOAD: usize = 256 * 1024;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DragError {
    #[error("无法跨窗口拖动：选中的项目过多")]
    TooLarge,
    #[error("无法跨窗口拖动：只能从主窗口或会话窗口拖出")]
    NotAllowed,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    #[error("无法跨窗口拖动：当前系统不支持")]
    Unsupported,
}

/// 要发的消息：（收信窗口的标签名，消息）。拿着锁算好，放开锁再发
pub type Outbox = Vec<(String, Mail)>;

/// 一次拖动。没有 Debug：内容不能被打印出来
struct Drag {
    id: u64,
    source: String,
    /// 指针旁显示的文字
    label: String,
    payload: Value,
    /// 收过 fileDragOver、还没收 fileDragLeave 的窗口
    over: Option<String>,
    /// 上次发给它的坐标，没动就不再发
    at: Option<Pt>,
}

impl Drag {
    /// 拖完：刚才收过 fileDragOver 的窗口收 fileDragLeave，来源窗口收 fileDragEnd
    fn finish(self, dropped: bool, out: &mut Outbox) {
        if let Some(over) = self.over {
            out.push((over, Mail::FileDragLeave));
        }
        out.push((self.source, Mail::FileDragEnd { dropped }));
    }
}

#[derive(Default)]
struct Inner {
    seq: u64,
    /// 正在拖的（同一时间只有一个）
    drag: Option<Drag>,
    /// 松了手、等目标窗口来取的：（目标窗口，内容）
    dropped: Option<(String, Value)>,
}

/// 跨窗口拖文件的状态（lib.rs 里 manage）
#[derive(Default)]
pub struct FileDragState {
    inner: Mutex<Inner>,
}

/// 指针下面的窗口算不算放的目标：主窗口或小窗，且不是来源窗口
fn target<'a>(under: Option<(&'a str, Pt)>, source: &str) -> Option<(&'a str, Pt)> {
    under.filter(|(label, _)| is_session_or_main(label) && *label != source)
}

impl FileDragState {
    /// `source` 窗口开始拖：记下内容，之前的拖动按取消收尾。返回这次的编号（轮询线程拿着）和要发的消息
    pub fn begin(&self, source: &str, payload: Value, label: String) -> Result<(u64, Outbox), DragError> {
        if !is_session_or_main(source) {
            return Err(DragError::NotAllowed);
        }
        if !serde_json::to_vec(&payload).is_ok_and(|bytes| bytes.len() <= MAX_PAYLOAD) {
            return Err(DragError::TooLarge);
        }
        let mut inner = self.inner.lock().unwrap();
        let mut out = Vec::new();
        if let Some(old) = inner.drag.take() {
            old.finish(false, &mut out);
        }
        inner.dropped = None;
        inner.seq += 1;
        let id = inner.seq;
        inner.drag = Some(Drag { id, source: source.to_string(), label, payload, over: None, at: None });
        Ok((id, out))
    }

    /// 编号为 `id` 的拖动还在（没松手、没取消、没被新的顶掉）
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn is_current(&self, id: u64) -> bool {
        self.inner.lock().unwrap().drag.as_ref().is_some_and(|d| d.id == id)
    }

    /// 指针现在在 `under` 窗口上（窗口标签名、指针在它网页里的坐标；不在我们的窗口上为 None）
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn hover(&self, id: u64, under: Option<(&str, Pt)>) -> Outbox {
        let mut inner = self.inner.lock().unwrap();
        let Some(drag) = inner.drag.as_mut().filter(|d| d.id == id) else { return Vec::new() };
        let mut out = Vec::new();
        let now = target(under, &drag.source);
        if drag.over.as_deref() != now.map(|(label, _)| label) {
            if let Some(old) = drag.over.take() {
                out.push((old, Mail::FileDragLeave));
            }
            drag.at = None;
        }
        if let Some((label, at)) = now
            && drag.at != Some(at)
        {
            drag.over = Some(label.to_string());
            drag.at = Some(at);
            out.push((label.to_string(), Mail::FileDragOver { x: at.0, y: at.1, label: drag.label.clone() }));
        }
        out
    }

    /// 左键松开时指针在 `under` 上：是别的主窗口、小窗就放给它
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn release(&self, id: u64, under: Option<(&str, Pt)>) -> Outbox {
        let mut inner = self.inner.lock().unwrap();
        let Some(mut drag) = inner.drag.take_if(|d| d.id == id) else { return Vec::new() };
        let mut out = Vec::new();
        let dropped = match target(under, &drag.source) {
            Some((label, at)) => {
                out.push((label.to_string(), Mail::FileDragDrop { x: at.0, y: at.1 }));
                inner.dropped = Some((label.to_string(), std::mem::take(&mut drag.payload)));
                true
            }
            None => false,
        };
        drag.finish(dropped, &mut out);
        out
    }

    /// 来源窗口不拖了（指针回到本窗口、按了 Esc）。别的窗口调没用
    pub fn cancel(&self, caller: &str) -> Outbox {
        self.end_if(|d| d.source == caller)
    }

    /// 超时：按取消收尾
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn expire(&self, id: u64) -> Outbox {
        self.end_if(|d| d.id == id)
    }

    /// 正在拖的满足条件就按没放下收尾
    fn end_if(&self, matches: impl FnOnce(&Drag) -> bool) -> Outbox {
        let mut out = Vec::new();
        if let Some(drag) = self.inner.lock().unwrap().drag.take_if(|d| matches(d)) {
            drag.finish(false, &mut out);
        }
        out
    }

    /// 目标窗口取内容：只有刚收到 fileDragDrop 的那个窗口取得到，取走即删
    pub fn take(&self, caller: &str) -> Option<Value> {
        self.inner.lock().unwrap().dropped.take_if(|(to, _)| to == caller).map(|(_, payload)| payload)
    }

    /// 窗口没了：它是来源就按取消收尾；它是指针下面的窗口就不再给它发离开；放给它、还没取的内容删掉
    pub fn forget(&self, label: &str) -> Outbox {
        let mut inner = self.inner.lock().unwrap();
        inner.dropped.take_if(|(to, _)| to == label);
        let mut out = Vec::new();
        if let Some(drag) = inner.drag.take_if(|d| d.source == label) {
            drag.finish(false, &mut out);
        } else if let Some(drag) = inner.drag.as_mut().filter(|d| d.over.as_deref() == Some(label)) {
            drag.over = None;
            drag.at = None;
        }
        out
    }
}

/// 松手时放给了哪个窗口（这批消息里收 fileDragDrop 的那个）：它随后切到前面、得到焦点，同名提示框弹在它里面
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn drop_target(out: &Outbox) -> Option<&str> {
    out.iter().find(|(_, m)| matches!(m, Mail::FileDragDrop { .. })).map(|(to, _)| to.as_str())
}

fn send(app: &AppHandle, out: Outbox) {
    for (to, mail) in out {
        window_msg::deliver(app, &to, mail);
    }
}

/// 指针拖出了本窗口：交来拖的内容（Rust 不解析，序列化后超过 256 KB 拒收）和指针旁显示的文字，Rust 接着跟踪指针。
/// 只认主窗口和小窗。同步命令（主线程）
#[tauri::command]
pub fn file_drag_begin(
    window: WebviewWindow,
    state: State<'_, FileDragState>,
    payload: Value,
    label: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, state, payload, label);
        return Err(DragError::Unsupported.to_string());
    }
    #[cfg(target_os = "macos")]
    {
        let app = window.app_handle();
        let (id, out) = state.begin(window.label(), payload, label).map_err(|e| e.to_string())?;
        send(app, out);
        mac::track(app, id);
        Ok(())
    }
}

/// 来源窗口不拖了（指针回到本窗口、按了 Esc）：指针下面的窗口收到离开，来源窗口收到 `fileDragEnd { dropped: false }`。
/// 只认发起这次拖动的窗口
#[tauri::command]
pub fn file_drag_cancel(window: WebviewWindow, state: State<'_, FileDragState>) {
    send(window.app_handle(), state.cancel(window.label()));
}

/// 收到 `fileDragDrop` 的窗口取拖来的内容，取走即删；别的窗口、取过的为 null
#[tauri::command]
pub fn file_drag_take(window: WebviewWindow, state: State<'_, FileDragState>) -> Option<Value> {
    state.take(window.label())
}

/// 窗口销毁（lib.rs 的 `Destroyed`）
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<FileDragState>() {
        let out = state.forget(label);
        send(app, out);
    }
}

/// Mac 上的轮询线程：读鼠标键在线程里，认指针下面的窗口、发消息在主线程上（`windowNumberAtPoint` 要主线程）
#[cfg(target_os = "macos")]
mod mac {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    use std::time::{Duration, Instant};

    use objc2::MainThreadMarker;

    use super::*;
    use crate::pointer::{self, Origins, mac as sys};
    use crate::windows;

    /// 多久看一次指针
    const TICK: Duration = Duration::from_millis(16);
    /// 按住超过这么久不管了（线程要能收尾）
    const LIMIT: Duration = Duration::from_secs(60);

    /// 起轮询线程。在主线程上调（读主屏高度不用等）
    pub(super) fn track(app: &AppHandle, id: u64) {
        let screen_h = sys::screen_height(app);
        let app = app.clone();
        thread::spawn(move || run(&app, id, screen_h));
    }

    fn run(app: &AppHandle, id: u64, screen_h: f64) {
        let state = app.state::<FileDragState>();
        let started = Instant::now();
        let pending = Arc::new(AtomicBool::new(false));
        loop {
            thread::sleep(TICK);
            // 取消了、换了新的、来源窗口没了：收尾的那一头已经发过消息
            if !state.is_current(id) {
                return;
            }
            if !sys::left_pressed() {
                on_main(app, screen_h, move |state, under| state.release(id, under));
                return;
            }
            if started.elapsed() > LIMIT {
                send(app, state.expire(id));
                return;
            }
            // 上一次还没在主线程上查完就跳过这一轮
            if pending.swap(true, Ordering::SeqCst) {
                continue;
            }
            let pending = pending.clone();
            on_main(app, screen_h, move |state, under| {
                pending.store(false, Ordering::SeqCst);
                state.hover(id, under)
            });
        }
    }

    /// 交给主线程：认指针下面的窗口、把指针换成它网页里的坐标，交给 `f` 算出要发的消息，发出去。
    /// 松手放给了某个窗口时把它切到前面、给它焦点：同名提示框弹在它里面，按键、第一下单击都落在它上面
    fn on_main(
        app: &AppHandle,
        screen_h: f64,
        f: impl FnOnce(&FileDragState, Option<(&str, Pt)>) -> Outbox + Send + 'static,
    ) {
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else { return };
            let (at, label) = sys::window_under(&a, mtm, screen_h);
            let local = label.as_deref().and_then(|l| {
                let w = a.get_webview_window(l)?;
                let origin = pointer::page_origin(&w, &a.state::<Origins>())?;
                Some((l, pointer::to_page(at, origin)))
            });
            let out = f(&a.state::<FileDragState>(), local);
            let target = drop_target(&out).and_then(|to| a.get_webview_window(to));
            send(&a, out);
            if let Some(w) = target {
                windows::reveal(&w);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn payload() -> Value {
        json!({ "ref": "s1", "server": "web-01", "hostKey": "10.0.0.1:22:root", "dir": "/srv", "entries": [{ "name": "a.txt" }] })
    }

    fn over(x: f64, y: f64) -> Mail {
        Mail::FileDragOver { x, y, label: "复制 1 项".into() }
    }

    fn mail(to: &str, m: Mail) -> (String, Mail) {
        (to.to_string(), m)
    }

    /// 经过别的窗口时它收到 fileDragOver（它网页里的坐标），离开时收到 fileDragLeave；来源窗口、编辑器这类窗口不发；
    /// 指针没动不重发
    #[test]
    fn hover_tells_the_window_under_the_pointer() {
        let state = FileDragState::default();
        let (id, out) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        assert!(out.is_empty());
        assert!(state.is_current(id));

        assert!(state.hover(id, Some(("main", (5.0, 5.0)))).is_empty(), "来源窗口不发");
        assert!(state.hover(id, Some(("editor", (5.0, 5.0)))).is_empty(), "编辑器不算");
        assert_eq!(state.hover(id, Some(("session-1", (10.0, 20.0)))), vec![mail("session-1", over(10.0, 20.0))]);
        assert!(state.hover(id, Some(("session-1", (10.0, 20.0)))).is_empty(), "没动不重发");
        assert_eq!(state.hover(id, Some(("session-1", (11.0, 20.0)))), vec![mail("session-1", over(11.0, 20.0))]);
        // 换到另一个小窗：先给原来的发离开
        assert_eq!(
            state.hover(id, Some(("session-2", (1.0, 2.0)))),
            vec![mail("session-1", Mail::FileDragLeave), mail("session-2", over(1.0, 2.0))]
        );
        // 到了别的应用的窗口上（或回到来源窗口）：离开
        assert_eq!(state.hover(id, None), vec![mail("session-2", Mail::FileDragLeave)]);
        assert!(state.hover(id, None).is_empty());
        assert_eq!(state.hover(id, Some(("session-2", (1.0, 2.0)))), vec![mail("session-2", over(1.0, 2.0))]);
        assert_eq!(state.hover(id, Some(("main", (1.0, 2.0)))), vec![mail("session-2", Mail::FileDragLeave)]);
        // 过时的编号不起作用
        assert!(state.hover(id + 1, Some(("session-1", (1.0, 2.0)))).is_empty());
    }

    /// 在别的窗口上松手：它收到 fileDragDrop（再收离开），来源窗口收到 fileDragEnd { dropped: true }；
    /// 只有它取得到内容，只能取一次
    #[test]
    fn take_works_once_and_only_for_the_drop_target() {
        let state = FileDragState::default();
        let (id, _) = state.begin("session-1", payload(), "复制 1 项".into()).unwrap();
        state.hover(id, Some(("main", (40.0, 300.0))));
        let out = state.release(id, Some(("main", (42.0, 301.0))));
        assert_eq!(
            out,
            vec![
                mail("main", Mail::FileDragDrop { x: 42.0, y: 301.0 }),
                mail("main", Mail::FileDragLeave),
                mail("session-1", Mail::FileDragEnd { dropped: true }),
            ]
        );
        assert_eq!(drop_target(&out), Some("main"), "放给的窗口随后切到前面");
        assert!(!state.is_current(id));
        assert_eq!(state.take("session-1"), None, "来源窗口取不到");
        assert_eq!(state.take("session-2"), None, "别的小窗取不到");
        assert_eq!(state.take("main"), Some(payload()));
        assert_eq!(state.take("main"), None, "只能取一次");
        // 拖完了：再松手、取消、超时都不再发 fileDragEnd
        assert!(state.release(id, Some(("main", (1.0, 1.0)))).is_empty());
        assert!(state.cancel("session-1").is_empty());
        assert!(state.expire(id).is_empty());
    }

    /// 松手时不在别的窗口上（别的应用、桌面、来源窗口自己）：没放下，谁也取不到
    #[test]
    fn release_elsewhere_drops_nothing() {
        let state = FileDragState::default();
        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        state.hover(id, Some(("session-1", (1.0, 1.0))));
        let out = state.release(id, None);
        assert_eq!(out, vec![mail("session-1", Mail::FileDragLeave), mail("main", Mail::FileDragEnd { dropped: false })]);
        assert_eq!(drop_target(&out), None, "没放下：哪个窗口都不切到前面");
        assert_eq!(state.take("session-1"), None);

        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        let out = state.release(id, Some(("main", (1.0, 1.0))));
        assert_eq!(out, vec![mail("main", Mail::FileDragEnd { dropped: false })]);
        assert_eq!(drop_target(&out), None);
        assert_eq!(state.take("main"), None);
    }

    /// 序列化后超过 256 KB 的拒收，正好 256 KB 的收；只能从主窗口和小窗拖出
    #[test]
    fn oversized_payload_is_refused() {
        let state = FileDragState::default();
        // 字符串序列化后多一对引号
        let exact = Value::String("x".repeat(MAX_PAYLOAD - 2));
        assert_eq!(serde_json::to_vec(&exact).unwrap().len(), MAX_PAYLOAD);
        assert!(state.begin("main", exact, "复制".into()).is_ok());
        let over = Value::String("x".repeat(MAX_PAYLOAD - 1));
        assert_eq!(state.begin("main", over, "复制".into()).err(), Some(DragError::TooLarge));
        assert_eq!(state.begin("editor", payload(), "复制".into()).err(), Some(DragError::NotAllowed));
        assert_eq!(state.begin("manager", payload(), "复制".into()).err(), Some(DragError::NotAllowed));
    }

    /// 只有来源窗口取消得了；取消、超时都只发一次 fileDragEnd { dropped: false }
    #[test]
    fn cancel_is_only_for_the_source_and_ends_once() {
        let state = FileDragState::default();
        let (id, _) = state.begin("session-2", payload(), "复制 1 项".into()).unwrap();
        state.hover(id, Some(("main", (3.0, 4.0))));
        assert!(state.cancel("main").is_empty());
        assert!(state.cancel("session-1").is_empty());
        assert_eq!(
            state.cancel("session-2"),
            vec![mail("main", Mail::FileDragLeave), mail("session-2", Mail::FileDragEnd { dropped: false })]
        );
        assert!(state.cancel("session-2").is_empty());
        assert!(state.release(id, Some(("main", (1.0, 1.0)))).is_empty());
        assert_eq!(state.take("main"), None);

        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        assert_eq!(state.expire(id), vec![mail("main", Mail::FileDragEnd { dropped: false })]);
        assert!(state.expire(id).is_empty());
    }

    /// 同一时间只有一个拖动：新的开始时旧的按取消收尾；上一次放下了没人取的作废
    #[test]
    fn a_new_drag_ends_the_old_one() {
        let state = FileDragState::default();
        let (old, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        state.hover(old, Some(("session-1", (1.0, 1.0))));
        let (new, out) = state.begin("session-3", payload(), "复制 2 项".into()).unwrap();
        assert_ne!(old, new);
        assert_eq!(out, vec![mail("session-1", Mail::FileDragLeave), mail("main", Mail::FileDragEnd { dropped: false })]);
        assert!(!state.is_current(old));
        assert!(state.hover(old, Some(("session-1", (2.0, 2.0)))).is_empty());

        state.release(new, Some(("main", (1.0, 1.0))));
        let (_, out) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        assert!(out.is_empty());
        assert_eq!(state.take("main"), None, "放下了没人取的作废");
    }

    /// 窗口没了：来源窗口没了按取消收尾；指针下面的窗口没了不再给它发离开；放给它、还没取的内容删掉
    #[test]
    fn destroyed_windows_are_forgotten() {
        let state = FileDragState::default();
        let (id, _) = state.begin("session-1", payload(), "复制 1 项".into()).unwrap();
        state.hover(id, Some(("main", (1.0, 1.0))));
        assert_eq!(
            state.forget("session-1"),
            vec![mail("main", Mail::FileDragLeave), mail("session-1", Mail::FileDragEnd { dropped: false })]
        );
        assert!(!state.is_current(id));

        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        state.hover(id, Some(("session-2", (1.0, 1.0))));
        assert!(state.forget("session-2").is_empty());
        assert!(state.is_current(id));
        assert_eq!(state.release(id, None), vec![mail("main", Mail::FileDragEnd { dropped: false })]);

        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        state.release(id, Some(("session-2", (1.0, 1.0))));
        assert!(state.forget("session-2").is_empty());
        assert_eq!(state.take("session-2"), None);
    }

    /// 发出去的消息里没有拖的内容（内容只经 invoke 的回复交给目标窗口）
    #[test]
    fn mails_never_carry_the_payload() {
        let state = FileDragState::default();
        let (id, _) = state.begin("main", payload(), "复制 1 项".into()).unwrap();
        let mut all = state.hover(id, Some(("session-1", (1.0, 1.0))));
        all.extend(state.release(id, Some(("session-1", (2.0, 2.0)))));
        for (_, m) in all {
            let wire = serde_json::to_string(&m).unwrap();
            assert!(!wire.contains("web-01") && !wire.contains("/srv") && !wire.contains("a.txt"), "{wire}");
        }
    }
}
