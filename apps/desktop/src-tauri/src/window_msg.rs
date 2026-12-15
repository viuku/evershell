//! 窗口之间的消息（docs/specs/tab-windows.md）：由 Rust 转发，由 Rust 标明真实的发送方。
//!
//! Tauri 的事件谁都能发：任何一个网页都能 `emit`/`emitTo` 一条同名事件、在负载里自称来自主窗口。主窗口要把 AI 的
//! 工具调用、确认框转给小窗，小窗要交回答案，这条路不能让被攻破的网页（比如服务器输出触发的漏洞）冒充别的窗口。
//! 所以窗口间消息不走事件，走这里：
//! - **收件箱**：每个窗口启动时把一个 `Channel` 交给 Rust（`window_msg_inbox`），按窗口的标签名记着；窗口销毁时删掉
//!   （lib.rs 的 `Destroyed` 调 [`on_destroyed`]）。Channel 只能送回登记它的那个网页，别的网页往里塞不了东西。
//! - **发消息**：`window_msg_send({ to, message })`。Rust 取调用方窗口的真实标签名作为 `from`，包成
//!   `{ kind: "msg", from, message }` 经对方的收件箱送过去；对方不在（没登记、已销毁）就报错。消息里自称的来源不看。
//!   只许主窗口和小窗互发（[`allowed`]），其余组合报错。
//! - **Rust 自己发的**：小窗没了 `{ kind: "gone", label }`、小窗要放回会话 `{ kind: "return", token, from, slot }`
//!   （都发给主窗口，见 session_windows.rs）、菜单栏单击 `{ kind: "menu", id }`（发给在前面的窗口，见 menu.rs）、
//!   拖动里的几种（小窗拖回 `tearoffHover`、`tearoffDrop`，见 tearoff.rs；跨窗口拖文件 `fileDragOver`、`fileDragLeave`、
//!   `fileDragDrop`、`fileDragEnd`，见 file_drag.rs）。网页经 `window_msg_send` 发的一律是 `msg`，这几种只有 Rust 发得出。
//!
//! 收件人怎么核对 `from` 由界面定（packages/ui/src/core/session-registry.ts、session-agent.ts）：小窗只认主窗口发来的；
//! 主窗口只认它当初转去的那个窗口交回的答案和口令。消息里不放连接参数和文件内容（包走 session_windows.rs 的 invoke）。
//! `session-pack` 只提醒小窗「去 Rust 那里取」，仍是事件：取的时候按窗口核对，伪造了也取不到。
//!
//! 收件箱不依赖 Tauri 的窗口，窗口在这里只是一个名字（标签名），可以单独测试；命令在本文件末尾。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::session_windows;
use crate::windows::MAIN;

/// 收件箱里的一条（和 apps/desktop/src/tauri-backend.ts 的 `Mail` 对应）
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Mail {
    /// 别的窗口发来的：`from` 是 Rust 取的发送方窗口的真实标签名
    Msg { from: String, message: Value },
    /// 小窗没了（Rust 发给主窗口）
    Gone { label: String },
    /// 小窗要把会话放回来（Rust 发给主窗口）：`from` 是 Rust 记的发起窗口，主窗口凭 `token` 另取包；`slot` 是插入位置
    Return { token: String, from: String, slot: Option<usize> },
    /// 菜单栏单击了我们的某一项（Rust 发给在前面的窗口）
    Menu { id: String },
    /// 小窗拖回中，指针对着的插入位置变了（进出标签栏也算；None 是不在标签栏上，拖回结束时也发一次）。发给主窗口，见 tearoff.rs
    TearoffHover { slot: Option<usize> },
    /// 小窗拖到主窗口标签栏上松了手，`slot` 是插入位置。发给被拖的小窗，它随后走放回流程
    TearoffDrop { slot: usize },
    /// 别的窗口拖着文件经过：`x`、`y` 是收信窗口网页里的坐标，`label` 是指针旁显示的文字。发给指针下面的窗口，见 file_drag.rs
    FileDragOver { x: f64, y: f64, label: String },
    /// 拖着的文件离开了本窗口（到了别的窗口、别的应用的窗口上，或拖动结束）。发给刚才收过 FileDragOver 的窗口
    FileDragLeave,
    /// 拖着的文件在本窗口松了手：随后调 `file_drag_take` 取内容（内容不在消息里）。发给松手时指针下面的窗口
    FileDragDrop { x: f64, y: f64 },
    /// 本窗口拖出去的文件拖完了（松手、取消、超时），`dropped` 是有没有窗口接。发给来源窗口，每次拖动只发一次
    FileDragEnd { dropped: bool },
}

/// 送信的去处：一个窗口的 Channel（测试里是一个列表）。送不到时返回原因
pub type Sink = Box<dyn Fn(Mail) -> Result<(), String> + Send + Sync>;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MailError {
    #[error("无法发送消息：目标窗口不存在")]
    NoInbox,
    #[error("无法发送消息：不允许发给该窗口")]
    NotAllowed,
    #[error("无法发送消息：{0}")]
    Failed(String),
}

/// 哪些窗口之间可以互发：只有主窗口和小窗（`session-` 开头）之间
pub fn allowed(from: &str, to: &str) -> bool {
    let session = |label: &str| label.starts_with(session_windows::PREFIX);
    (from == MAIN && session(to)) || (session(from) && to == MAIN)
}

/// 各窗口的收件箱，按标签名记（lib.rs 里 manage）
#[derive(Default)]
pub struct Mailboxes {
    inboxes: Mutex<HashMap<String, Arc<Sink>>>,
}

impl Mailboxes {
    /// 登记 `label` 窗口的收件箱；同一窗口再登记（页面重新加载）换成新的
    pub fn register(&self, label: &str, sink: Sink) {
        self.inboxes.lock().unwrap().insert(label.to_string(), Arc::new(sink));
    }

    /// 窗口没了：删掉它的收件箱
    pub fn remove(&self, label: &str) {
        self.inboxes.lock().unwrap().remove(label);
    }

    /// `from` 窗口发给 `to` 窗口。`from` 由调用方给真实的标签名（命令里取自调用的窗口），不看消息里自称的
    pub fn send(&self, from: &str, to: &str, message: Value) -> Result<(), MailError> {
        if !allowed(from, to) {
            return Err(MailError::NotAllowed);
        }
        self.deliver(to, Mail::Msg { from: from.to_string(), message })
    }

    /// Rust 自己发给 `to` 窗口（小窗没了、菜单栏单击）
    pub fn deliver(&self, to: &str, mail: Mail) -> Result<(), MailError> {
        // 送信时不拿着锁：Channel 要让网页执行一段脚本
        let sink = self.inboxes.lock().unwrap().get(to).cloned().ok_or(MailError::NoInbox)?;
        sink(mail).map_err(MailError::Failed)
    }
}

/// Channel 包成送信的去处
fn channel_sink(channel: Channel<Mail>) -> Sink {
    Box::new(move |mail| channel.send(mail).map_err(|e| e.to_string()))
}

/// Rust 自己发给某个窗口；送不到只记一笔（对方没登记收件箱或已经没了，和事件没人收一样）
pub fn deliver(app: &AppHandle, to: &str, mail: Mail) {
    if let Err(e) = try_deliver(app, to, mail) {
        log::debug!("给窗口 {to} 的消息没送到：{e}");
    }
}

/// Rust 自己发给某个窗口，送不到报错（要等对方答复的，如放回请求）
pub fn try_deliver(app: &AppHandle, to: &str, mail: Mail) -> Result<(), MailError> {
    app.try_state::<Mailboxes>().ok_or(MailError::NoInbox)?.deliver(to, mail)
}

/// 窗口销毁（lib.rs 的 `Destroyed`）：删掉它的收件箱，之后发给它的报「目标窗口不存在」
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if let Some(boxes) = app.try_state::<Mailboxes>() {
        boxes.remove(label);
    }
}

/// 本窗口登记收件箱：之后别的窗口发来的消息、Rust 发来的通知都经 `inbox` 送到。窗口启动时调一次；
/// 页面重新加载后再调，换成新的。同步命令（主线程），和窗口销毁不会交错
#[tauri::command]
pub fn window_msg_inbox(window: WebviewWindow, state: State<'_, Mailboxes>, inbox: Channel<Mail>) {
    state.register(window.label(), channel_sink(inbox));
}

/// 发消息给另一个窗口：Rust 用调用方窗口的真实标签名作为 `from`。对方不在、或者不是主窗口和小窗之间的，报错。
/// 同步命令（主线程）
#[tauri::command]
pub fn window_msg_send(window: WebviewWindow, state: State<'_, Mailboxes>, to: String, message: Value) -> Result<(), String> {
    state.send(window.label(), &to, message).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 一个假收件箱：收到的都记下
    fn inbox() -> (Sink, Arc<Mutex<Vec<Mail>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let log = got.clone();
        let sink: Sink = Box::new(move |m| {
            log.lock().unwrap().push(m);
            Ok(())
        });
        (sink, got)
    }

    fn take(got: &Arc<Mutex<Vec<Mail>>>) -> Vec<Mail> {
        std::mem::take(&mut *got.lock().unwrap())
    }

    /// from 取的是调用方窗口的标签名：消息里自称来自主窗口的，收件人看到的仍是真实的发送方
    #[test]
    fn from_is_the_callers_label_not_what_the_message_claims() {
        let boxes = Mailboxes::default();
        let (main, main_got) = inbox();
        let (s1, s1_got) = inbox();
        boxes.register(MAIN, main);
        boxes.register("session-1", s1);

        let forged = json!({ "from": "main", "rpc": "call", "id": "x", "method": "ai.runStart" });
        boxes.send("session-1", MAIN, forged.clone()).unwrap();
        assert_eq!(take(&main_got), vec![Mail::Msg { from: "session-1".into(), message: forged }]);

        boxes.send(MAIN, "session-1", json!({ "rpc": "ack", "id": "x" })).unwrap();
        assert_eq!(take(&s1_got), vec![Mail::Msg { from: MAIN.into(), message: json!({ "rpc": "ack", "id": "x" }) }]);
    }

    /// 网页发的一律是 msg：消息内容长得像 Rust 的通知也只是 msg 里的内容
    #[test]
    fn window_messages_are_always_msg_kind() {
        let boxes = Mailboxes::default();
        let (main, main_got) = inbox();
        boxes.register(MAIN, main);
        boxes.send("session-1", MAIN, json!({ "kind": "gone", "label": "session-2" })).unwrap();
        let got = take(&main_got);
        let wire = serde_json::to_value(&got[0]).unwrap();
        assert_eq!(wire, json!({ "kind": "msg", "from": "session-1", "message": { "kind": "gone", "label": "session-2" } }));
        // Rust 自己发的两种
        let gone = serde_json::to_value(Mail::Gone { label: "session-2".into() }).unwrap();
        assert_eq!(gone, json!({ "kind": "gone", "label": "session-2" }));
        let menu = serde_json::to_value(Mail::Menu { id: "put-back".into() }).unwrap();
        assert_eq!(menu, json!({ "kind": "menu", "id": "put-back" }));
        let ret = serde_json::to_value(Mail::Return { token: "ab".into(), from: "session-2".into(), slot: None }).unwrap();
        assert_eq!(ret, json!({ "kind": "return", "token": "ab", "from": "session-2", "slot": null }));
    }

    /// 发给没登记收件箱的窗口：报错
    #[test]
    fn sending_to_a_missing_window_fails() {
        let boxes = Mailboxes::default();
        let (main, main_got) = inbox();
        boxes.register(MAIN, main);
        assert_eq!(boxes.send(MAIN, "session-9", json!(1)), Err(MailError::NoInbox));
        assert_eq!(boxes.deliver("session-9", Mail::Menu { id: "close".into() }), Err(MailError::NoInbox));
        assert!(take(&main_got).is_empty());
    }

    /// 窗口销毁后收件箱删掉，发给它报错；别的窗口不受影响
    #[test]
    fn destroyed_window_loses_its_inbox() {
        let boxes = Mailboxes::default();
        let (main, main_got) = inbox();
        let (s1, s1_got) = inbox();
        boxes.register(MAIN, main);
        boxes.register("session-1", s1);
        boxes.send(MAIN, "session-1", json!(1)).unwrap();
        assert_eq!(take(&s1_got).len(), 1);

        boxes.remove("session-1");
        assert_eq!(boxes.send(MAIN, "session-1", json!(2)), Err(MailError::NoInbox));
        assert_eq!(boxes.deliver("session-1", Mail::Menu { id: "close".into() }), Err(MailError::NoInbox));
        assert!(take(&s1_got).is_empty());
        // 主窗口照常收
        boxes.deliver(MAIN, Mail::Gone { label: "session-1".into() }).unwrap();
        assert_eq!(take(&main_got), vec![Mail::Gone { label: "session-1".into() }]);
    }

    /// 只许主窗口和小窗互发：编辑器这类窗口、小窗之间、发给自己都不行
    #[test]
    fn only_main_and_session_windows_talk() {
        assert!(allowed(MAIN, "session-1"));
        assert!(allowed("session-1", MAIN));
        assert!(!allowed("session-1", "session-2"));
        assert!(!allowed(MAIN, MAIN));
        assert!(!allowed("editor", "session-1"));
        assert!(!allowed("editor", MAIN));
        assert!(!allowed(MAIN, "editor"));
        assert!(!allowed("lab", MAIN));

        let boxes = Mailboxes::default();
        let (s1, s1_got) = inbox();
        let (s2, _) = inbox();
        boxes.register("session-1", s1);
        boxes.register("session-2", s2);
        assert_eq!(boxes.send("editor", "session-1", json!(1)), Err(MailError::NotAllowed));
        assert_eq!(boxes.send("session-2", "session-1", json!(1)), Err(MailError::NotAllowed));
        assert!(take(&s1_got).is_empty());
    }

    /// 同一窗口再登记（页面重新加载）：换成新的收件箱，旧的不再收
    #[test]
    fn reregistering_replaces_the_inbox() {
        let boxes = Mailboxes::default();
        let (old, old_got) = inbox();
        let (new, new_got) = inbox();
        boxes.register("session-1", old);
        boxes.register("session-1", new);
        boxes.send(MAIN, "session-1", json!(1)).unwrap();
        assert!(take(&old_got).is_empty());
        assert_eq!(take(&new_got).len(), 1);
    }

    /// 拖动的几种（tearoff.rs、file_drag.rs 发）：网页按 kind 和字段名认，和施工计划任务 16 的接口表逐个对上
    #[test]
    fn drag_mails_match_the_frontend() {
        let wire = |m: Mail| serde_json::to_value(m).unwrap();
        assert_eq!(wire(Mail::TearoffHover { slot: Some(3) }), json!({ "kind": "tearoffHover", "slot": 3 }));
        assert_eq!(wire(Mail::TearoffHover { slot: None }), json!({ "kind": "tearoffHover", "slot": null }));
        assert_eq!(wire(Mail::TearoffDrop { slot: 0 }), json!({ "kind": "tearoffDrop", "slot": 0 }));
        assert_eq!(
            wire(Mail::FileDragOver { x: 12.5, y: 40.0, label: "复制 3 项".into() }),
            json!({ "kind": "fileDragOver", "x": 12.5, "y": 40.0, "label": "复制 3 项" })
        );
        assert_eq!(wire(Mail::FileDragLeave), json!({ "kind": "fileDragLeave" }));
        assert_eq!(wire(Mail::FileDragDrop { x: 1.0, y: 2.0 }), json!({ "kind": "fileDragDrop", "x": 1.0, "y": 2.0 }));
        assert_eq!(wire(Mail::FileDragEnd { dropped: true }), json!({ "kind": "fileDragEnd", "dropped": true }));
        assert_eq!(wire(Mail::FileDragEnd { dropped: false }), json!({ "kind": "fileDragEnd", "dropped": false }));
    }

    /// 收件箱送不到（网页已经没了）：报错，不当成送到了
    #[test]
    fn delivery_failure_is_reported() {
        let boxes = Mailboxes::default();
        boxes.register(MAIN, Box::new(|_| Err("网页已关闭".into())));
        assert_eq!(boxes.send("session-1", MAIN, json!(1)), Err(MailError::Failed("网页已关闭".into())));
    }
}
