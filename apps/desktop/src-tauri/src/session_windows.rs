//! 会话小窗（docs/specs/tab-windows.md）：主窗口的标签移出来以后放进的独立窗口，标签名 `session-<序号>`，
//! 每个只放一个会话，加载和主窗口同一个页面（前端按标签名渲染小窗的界面）。
//!
//! 这里只管窗口和「包」的转交，不碰连接：连接换窗口靠 outlet.rs（`session_detach` / `session_attach`）。
//! - **移到新窗口**：主窗口打包后调 `session_window_open`，包存在这里，小窗加载好后 `session_window_take` 取走。
//!   拖出时窗口先建、包后给（标签拖出）：`session_window_give` 存下，再给小窗发 `session-pack` 提醒它来取。
//!   小窗接上（或没接上）后经收件箱告诉主窗口；主窗口等不到、或小窗报没接上，调 `session_window_reclaim` 收回：
//!   删掉没取走的包，按出口定归属（outlet.rs 的 `reclaim`），小窗还没接上就销毁它，主窗口用自己留着的包原位接回。
//! - **放回主窗口**：小窗调 `session_window_return`，包存在这里，经主窗口的收件箱发 `{ kind: "return", token, from, slot }`
//!   （只有 Rust 发得出，from 是 Rust 记的发起窗口；口令是 128 位随机数）；主窗口凭口令 `session_return_take` 取包，
//!   接上（或没接上）后 `session_return_done` 答复。主窗口 10 秒没来取包，报「主窗口未响应」并删掉包；取走了还没答复的
//!   再等一轮，还没答复就按出口定归属：已经归主窗口算放回成功，没有就留给小窗（主窗口晚到的接上不认），小窗原位接回。
//! - **包里有连接参数**（可能含密码、私钥）：只经 invoke 的请求和回复传，事件里不带；存着时用 `Zeroizing`，取走即删；
//!   不进日志、不落盘；小窗销毁时删掉它名下没取走的。Rust 不解析包。
//! - **小窗没了**：经主窗口的收件箱发 `{ kind: "gone", label }`（window_msg.rs；其余窗口间消息也经收件箱，由 Rust
//!   标明发送方）；归它的会话由 lib.rs 关掉（`commands::close_owned`）。
//! - **关主窗口**等于退出：确认后小窗（含备用的）一起销毁，见 windows.rs 的 `on_main_close_requested`。
//!
//! **备用小窗**：现建一个窗口要启动网页进程、加载界面代码，实测卡约 0.2 秒。主窗口启动后由它的前端调
//! `session_window_preload` 预先建一个藏着的（同连接管理器的预先建，底色用界面当前的），移到新窗口、拖出时
//! 直接拿来用（`spare_take`），用掉后过 3 秒再补一个。备用的不算小窗：不进统计、不能被切到前面、销毁时不发「没了」。

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::Deserialize;
use tauri::ipc::InvokeResponseBody;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, State, WebviewWindow};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use crate::outlet::{MoveError, Outlets};
use crate::window_msg::{self, Mail};
use crate::windows::{self, MAIN};

/// 小窗的标签名前缀，后面接序号
pub const PREFIX: &str = "session-";
/// 小窗的默认大小、最小大小（逻辑点）
const SIZE: (f64, f64) = (900.0, 600.0);
const MIN: (f64, f64) = (520.0, 360.0);
/// 小窗顶上标题栏的高度：和主窗口标签栏第一行一样（packages/ui/src/styles/app.css 的 `.tabbar`）
const TITLE_BAR: f64 = 38.0;
/// 没给位置时，比上一个窗口往右下错开多少点
const CASCADE: f64 = 28.0;
/// 放回时等主窗口来取包多久
const RETURN_TIMEOUT: Duration = Duration::from_secs(10);
/// 备用小窗用掉后过多久再补：别和刚亮出来的小窗抢主线程
const SPARE_DELAY: Duration = Duration::from_secs(3);
/// 备用小窗换上会话标题之前的标题（藏着，看不见）
const SPARE_TITLE: &str = "EverShell";
/// 给小窗：包到了，来取（不带内容）
const PACK_EVENT: &str = "session-pack";

const NO_REPLY: &str = "主窗口未响应";
const GONE: &str = "无法打开会话窗口：该窗口已关闭";
const NOT_MAIN: &str = "无法打开会话窗口：只能由主窗口打开";
const ONLY_MAIN: &str = "该操作只能由主窗口执行";
const NOT_SESSION: &str = "该窗口不是会话窗口";

/// 屏幕上的一点：逻辑坐标，主屏左上角为原点（和 tao 设窗口位置、网页的 screenX/screenY 一样）
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// 屏幕上的一块区域，逻辑坐标
#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// 经主窗口收件箱发的放回请求：没有包，主窗口凭口令另取
fn return_mail(token: &str, from: &str, slot: Option<usize>) -> Mail {
    Mail::Return { token: token.to_string(), from: from.to_string(), slot }
}

/// 放回请求的口令：128 位系统随机数，十六进制。猜不到，别的网页冒充不了主窗口去取包
fn random_token() -> Result<String, String> {
    use std::fmt::Write as _;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("无法放回主窗口：系统随机数生成器不可用（{e}）"))?;
    let mut token = String::with_capacity(32);
    for b in bytes {
        let _ = write!(token, "{b:02x}");
    }
    Ok(token)
}

/// 一个等主窗口答复的放回请求
struct Return {
    from: String,
    /// 主窗口取走后为 None
    pack: Option<Zeroizing<String>>,
    reply: oneshot::Sender<bool>,
}

#[derive(Default)]
pub struct SessionWindows {
    /// 小窗标签名的序号
    seq: AtomicU64,
    /// 小窗标签名 → 给它的、还没取走的包
    packs: Mutex<HashMap<String, Zeroizing<String>>>,
    /// 口令 → 等主窗口答复的放回请求
    returns: Mutex<HashMap<String, Return>>,
    /// 藏着的备用小窗的标签名
    spare: Mutex<Option<String>>,
    /// 正在建备用小窗（同时只建一个）
    filling: AtomicBool,
    /// 主窗口要关了：不再建备用小窗，不然藏着的窗口让应用退不出去
    closing: AtomicBool,
    /// 最近亮出来的小窗，下一个没给位置的从它错开
    last: Mutex<Option<String>>,
}

impl SessionWindows {
    fn next(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn next_label(&self) -> String {
        format!("{PREFIX}{}", self.next())
    }

    /// 存下给 `label` 窗口的包；之前没取走的作废
    fn put_pack(&self, label: &str, pack: Zeroizing<String>) {
        self.packs.lock().unwrap().insert(label.to_string(), pack);
    }

    /// 取走给 `label` 窗口的包，取走即删
    fn take_pack(&self, label: &str) -> Option<String> {
        // 搬出来而不是复制，这里不留副本
        self.packs.lock().unwrap().remove(label).map(|mut pack| std::mem::take(&mut *pack))
    }

    /// 删掉给 `label` 窗口、还没取走的包（主窗口收回时），内存随之清零
    fn drop_pack(&self, label: &str) {
        self.packs.lock().unwrap().remove(label);
    }

    /// 拿走备用小窗的标签名，拿走以后它就是普通小窗；没有时为 None
    fn take_spare(&self) -> Option<String> {
        self.spare.lock().unwrap().take()
    }

    /// 是不是藏着的备用小窗（它不算小窗：不进统计、不能切到前面）
    pub(crate) fn is_spare(&self, label: &str) -> bool {
        self.spare.lock().unwrap().as_deref() == Some(label)
    }

    /// 窗口没了：删掉它名下没取走的包、它发起的放回请求（等着的那一头随即结束）。返回它是不是备用小窗
    fn forget(&self, label: &str) -> bool {
        self.packs.lock().unwrap().remove(label);
        self.returns.lock().unwrap().retain(|_, r| r.from != label);
        {
            let mut last = self.last.lock().unwrap();
            if last.as_deref() == Some(label) {
                *last = None;
            }
        }
        let mut spare = self.spare.lock().unwrap();
        let was_spare = spare.as_deref() == Some(label);
        if was_spare {
            *spare = None;
        }
        was_spare
    }

    /// 登记一个放回请求，返回口令（随机）和等答复的一头
    fn begin_return(&self, from: &str, pack: Zeroizing<String>) -> Result<(String, oneshot::Receiver<bool>), String> {
        let token = random_token()?;
        let (reply, rx) = oneshot::channel();
        self.returns.lock().unwrap().insert(token.clone(), Return { from: from.to_string(), pack: Some(pack), reply });
        Ok((token, rx))
    }

    /// 主窗口凭口令取包，只能取一次；请求还在，等它答复
    fn take_return(&self, token: &str) -> Option<String> {
        let mut returns = self.returns.lock().unwrap();
        returns.get_mut(token)?.pack.take().map(|mut pack| std::mem::take(&mut *pack))
    }

    /// 主窗口答复：接上了（true）或没接上（false）。请求随之清掉，口令不对的不管
    fn finish_return(&self, token: &str, ok: bool) {
        if let Some(r) = self.returns.lock().unwrap().remove(token) {
            let _ = r.reply.send(ok);
        }
    }

    /// 等主窗口答复。`limit` 内没来取包就算没响应；取走了包是在接了，再等一轮。放弃时删掉请求和包，
    /// 再问 `main_has_it`：主窗口可能已经接上、只是没来得及答复，这时算放回成功（它在出口的锁里定归属，
    /// 没归主窗口就留给小窗，之后主窗口接不上）。小窗没了（请求被撤）不问
    async fn wait_return(
        &self,
        token: &str,
        mut rx: oneshot::Receiver<bool>,
        limit: Duration,
        main_has_it: impl FnOnce() -> bool,
    ) -> Result<bool, String> {
        for round in 0..2 {
            match tokio::time::timeout(limit, &mut rx).await {
                // 收不到：请求被撤掉了（小窗没了）
                Ok(answer) => return answer.map_err(|_| NO_REPLY.to_string()),
                Err(_) if round == 0 && self.return_taken(token) => {}
                Err(_) => break,
            }
        }
        // 先撤掉请求（之后的答复进不来），再看撤之前答复到了没有
        self.returns.lock().unwrap().remove(token);
        match rx.try_recv() {
            Ok(answer) => Ok(answer),
            Err(_) if main_has_it() => Ok(true),
            Err(_) => Err(NO_REPLY.to_string()),
        }
    }

    /// 主窗口已经取走了包
    fn return_taken(&self, token: &str) -> bool {
        self.returns.lock().unwrap().get(token).is_some_and(|r| r.pack.is_none())
    }
}

/// 给了指针位置：小窗标题栏的中点对准它，返回窗口左上角（标签拖出时 tearoff.rs 也用它让小窗跟着指针走）
pub(crate) fn centered_at(at: Point) -> (f64, f64) {
    (at.x - SIZE.0 / 2.0, at.y - TITLE_BAR / 2.0)
}

/// 没给位置：从 `base`（上一个还开着的小窗，没有就是主窗口）往右下错开；超出它所在屏幕的可用区域，
/// 就从主窗口错开，还放不下就挪进主窗口那块屏幕的可用区域。返回窗口左上角
fn cascade(base: (f64, f64), base_area: Rect, main: (f64, f64), main_area: Rect) -> (f64, f64) {
    let step = |(x, y): (f64, f64)| (x + CASCADE, y + CASCADE);
    let first = step(base);
    let fits = first.0 >= base_area.x
        && first.1 >= base_area.y
        && first.0 + SIZE.0 <= base_area.x + base_area.width
        && first.1 + SIZE.1 <= base_area.y + base_area.height;
    if fits {
        return first;
    }
    let (x, y) = step(main);
    let a = main_area;
    (x.min(a.x + a.width - SIZE.0).max(a.x), y.min(a.y + a.height - SIZE.1).max(a.y))
}

/// 窗口左上角的屏幕逻辑坐标
fn origin(w: &WebviewWindow) -> Option<(f64, f64)> {
    let s = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?;
    Some((f64::from(p.x) / s, f64::from(p.y) / s))
}

/// 窗口所在屏幕的可用区域（去掉菜单栏、程序坞），逻辑坐标
fn work_area(w: &WebviewWindow) -> Option<Rect> {
    let m = w.current_monitor().ok().flatten()?;
    let s = m.scale_factor();
    let a = m.work_area();
    Some(Rect {
        x: f64::from(a.position.x) / s,
        y: f64::from(a.position.y) / s,
        width: f64::from(a.size.width) / s,
        height: f64::from(a.size.height) / s,
    })
}

/// 没给位置时小窗放哪（见 `cascade`）；读不到窗口位置时为 None
fn default_position(app: &AppHandle, state: &SessionWindows) -> Option<(f64, f64)> {
    let main = app.get_webview_window(MAIN)?;
    let last = state.last.lock().unwrap().clone();
    let base = last
        .and_then(|label| app.get_webview_window(&label))
        .filter(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true));
    let base = base.as_ref().unwrap_or(&main);
    Some(cascade(origin(base)?, work_area(base)?, origin(&main)?, work_area(&main)?))
}

/// 建一个藏着的小窗（还没放包）。
/// 第一下单击就交给网页（`accept_first_mouse`）：小窗的标题栏是网页画的拖动区域，不设的话小窗在后面时第一下按住只是把它
/// 切到前面、拖不动，要按第二次才能拖回主窗口（实验小窗设了它，拖回实验时没遇到）。代价是小窗在后面时，单击内容区的第一下
/// 也直接起作用（选中文件、按下按钮），不只是把它切到前面
fn build(app: &AppHandle, label: &str, title: &str, background: Option<&str>) -> Result<WebviewWindow, String> {
    windows::builder(app, label, title, SIZE, MIN, background)
        .accept_first_mouse(true)
        .visible(false)
        .build()
        .map_err(|e| format!("无法打开会话窗口：{e}"))
}

/// 拿走备用小窗；没有、或者它已经没了时为 None。拿走以后它就是普通小窗（标签拖出、移到新窗口都先用它）
pub fn spare_take(app: &AppHandle, state: &SessionWindows) -> Option<WebviewWindow> {
    app.get_webview_window(&state.take_spare()?)
}

/// 没有备用小窗就建一个藏着的。会等主线程建窗口，不要在主线程上调
pub(crate) fn spare_fill(app: &AppHandle, background: Option<&str>) {
    let state = app.state::<SessionWindows>();
    if state.closing.load(Ordering::SeqCst) || app.get_webview_window(MAIN).is_none() {
        return;
    }
    let current = state.spare.lock().unwrap().clone();
    if current.is_some_and(|label| app.get_webview_window(&label).is_some()) {
        return;
    }
    if state.filling.swap(true, Ordering::SeqCst) {
        return;
    }
    let label = state.next_label();
    match build(app, &label, SPARE_TITLE, background) {
        // 建的时候主窗口关了：不留
        Ok(w) if state.closing.load(Ordering::SeqCst) => {
            let _ = w.destroy();
        }
        Ok(_) => *state.spare.lock().unwrap() = Some(label),
        Err(e) => log::warn!("备用小窗：{e}"),
    }
    state.filling.store(false, Ordering::SeqCst);
}

/// 过一会儿补一个备用小窗（在普通线程里等）
pub(crate) fn spare_fill_later(app: &AppHandle, background: Option<String>) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(SPARE_DELAY);
        spare_fill(&app, background.as_deref());
    });
}

/// 拿一个藏着的小窗来用：有备用的用备用的，没有就现建；换上标题和底色，记成最近的小窗。还没亮出来、没放包
pub(crate) fn claim(
    app: &AppHandle,
    state: &SessionWindows,
    title: &str,
    background: Option<&str>,
) -> Result<WebviewWindow, String> {
    let w = match spare_take(app, state) {
        Some(w) => w,
        None => build(app, &state.next_label(), title, background)?,
    };
    let _ = w.set_title(title);
    // 网页画出来之前露出的颜色：备用小窗建的时候界面可能是另一种深浅色（Mac 上只改得了窗口这一层）
    if let Some(color) = background.and_then(windows::parse_color) {
        let _ = w.set_background_color(Some(color));
    }
    *state.last.lock().unwrap() = Some(w.label().to_string());
    Ok(w)
}

/// 亮出一个小窗并存下包，返回标签名；用掉了备用小窗就过一会儿再补一个
pub(crate) fn open(
    app: &AppHandle,
    state: &SessionWindows,
    pack: Option<Zeroizing<String>>,
    title: &str,
    background: Option<String>,
    at: Option<Point>,
) -> Result<String, String> {
    // 先算位置：claim 会把新窗口记成「最近的小窗」
    let position = at.map(centered_at).or_else(|| default_position(app, state));
    let w = claim(app, state, title, background.as_deref())?;
    let label = w.label().to_string();
    match position {
        Some((x, y)) => {
            let _ = w.set_position(LogicalPosition::new(x, y));
        }
        None => {
            let _ = w.center();
        }
    }
    let has_pack = pack.is_some();
    if let Some(pack) = pack {
        state.put_pack(&label, pack);
    }
    windows::reveal(&w);
    if has_pack {
        // 备用小窗早就加载好、取过一次（那时没有），等这个提醒；现建的加载好会自己来取
        let _ = app.emit_to(label.as_str(), PACK_EVENT, ());
    }
    spare_fill_later(app, background);
    Ok(label)
}

/// 主窗口关闭（已确认）：小窗连同备用的一起销毁，之后也不再补备用的。归小窗的会话随窗口销毁关掉
pub fn close_all(app: &AppHandle) {
    app.state::<SessionWindows>().closing.store(true, Ordering::SeqCst);
    for (label, w) in app.webview_windows() {
        if label.starts_with(PREFIX) {
            let _ = w.destroy();
        }
    }
}

/// 小窗销毁了：删掉它名下的包和放回请求，经主窗口的收件箱告诉它这个小窗没了（备用的主窗口不认识，不发）。
/// 只有 Rust 发得出 gone，小窗冒充不了别的小窗「没了」
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if app.state::<SessionWindows>().forget(label) {
        return;
    }
    window_msg::deliver(app, MAIN, Mail::Gone { label: label.to_string() });
}

/// 开一个小窗（900 × 600，最小 520 × 360，标题栏和其他独立窗口一样）并存下包，返回标签名。
/// `at` 是屏幕逻辑坐标 `{ x, y }`，小窗标题栏中点对准它；不给时从上一个小窗（没有就是主窗口）往右下错开 28 点。
/// `pack` 不给的话之后用 `session_window_give` 给。只认主窗口
#[tauri::command]
pub async fn session_window_open(
    window: WebviewWindow,
    state: State<'_, SessionWindows>,
    pack: Option<String>,
    title: String,
    background: Option<String>,
    at: Option<Point>,
) -> Result<String, String> {
    let pack = pack.map(Zeroizing::new);
    if window.label() != MAIN {
        return Err(NOT_MAIN.into());
    }
    open(window.app_handle(), &state, pack, &title, background, at)
}

/// 之后再给包（拖出时窗口先建）：存下，给该窗口发 `session-pack`（不带内容）。只认主窗口
#[tauri::command]
pub fn session_window_give(
    window: WebviewWindow,
    state: State<'_, SessionWindows>,
    label: String,
    pack: String,
) -> Result<(), String> {
    let pack = Zeroizing::new(pack);
    if window.label() != MAIN {
        return Err(NOT_MAIN.into());
    }
    let app = window.app_handle();
    // 同步命令和窗口销毁都在主线程上，查完到存下之间窗口不会没
    if !label.starts_with(PREFIX) || state.is_spare(&label) || app.get_webview_window(&label).is_none() {
        return Err(GONE.into());
    }
    state.put_pack(&label, pack);
    let _ = app.emit_to(label.as_str(), PACK_EVENT, ());
    Ok(())
}

/// 小窗取给它的包，取走即删；还没有时为 null（等 `session-pack`）
#[tauri::command]
pub fn session_window_take(window: WebviewWindow, state: State<'_, SessionWindows>) -> Option<String> {
    state.take_pack(window.label())
}

/// 小窗要把会话放回主窗口：存下包，经主窗口的收件箱发 `{ kind: "return", token, from, slot }`，等它答复。
/// `id` 是会话在后端的编号（没连着为 null），主窗口没答复时按它定归属。
/// true：主窗口接上了（小窗随后关掉）；false：没接上。主窗口 10 秒没来取包报「主窗口未响应」，包删掉
#[tauri::command]
pub async fn session_window_return(
    window: WebviewWindow,
    state: State<'_, SessionWindows>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    pack: String,
    slot: Option<usize>,
    id: Option<String>,
) -> Result<bool, String> {
    let pack = Zeroizing::new(pack);
    let from = window.label();
    if !from.starts_with(PREFIX) {
        return Err(NOT_SESSION.into());
    }
    let (token, rx) = state.begin_return(from, pack)?;
    if let Err(e) = window_msg::try_deliver(window.app_handle(), MAIN, return_mail(&token, from, slot)) {
        log::warn!("无法通知主窗口接回会话：{e}");
        state.returns.lock().unwrap().remove(&token);
        return Err(NO_REPLY.into());
    }
    // 只收回本窗口暂停的会话（outlet.rs 的 reclaim 核对暂停它的窗口），给了别的会话的编号也动不了它
    let main_has_it = || id.is_some_and(|id| outlets.get(&id).and_then(|o| o.reclaim(from, MAIN)) == Ok(false));
    state.wait_return(&token, rx, RETURN_TIMEOUT, main_has_it).await
}

/// 移到新窗口后小窗迟迟没报接上（或报了没接上）：主窗口收回。删掉还没取走的包；`id` 是会话在后端的编号（没连着为 null），
/// 按出口在锁里定归属：小窗已经接上了返回 false（会话留在小窗，主窗口照常等它上报）；还没接上就留给主窗口、销毁小窗，
/// 返回 true，主窗口用自己留着的包原位接回。会话已经没了（暂停超时）也返回 true，原位接回时显示断开。只认主窗口
#[tauri::command]
pub fn session_window_reclaim(
    window: WebviewWindow,
    state: State<'_, SessionWindows>,
    outlets: State<'_, Outlets<InvokeResponseBody>>,
    label: String,
    id: Option<String>,
) -> Result<bool, String> {
    if window.label() != MAIN {
        return Err(ONLY_MAIN.into());
    }
    if !label.starts_with(PREFIX) {
        return Err(NOT_SESSION.into());
    }
    state.drop_pack(&label);
    if let Some(id) = id {
        match outlets.get(&id).and_then(|o| o.reclaim(MAIN, &label)) {
            Ok(false) => return Ok(false),
            Ok(true) | Err(MoveError::NotFound) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    // 同步命令和窗口销毁都在主线程上：查完到销毁之间备用小窗不会换人
    if !state.is_spare(&label)
        && let Some(w) = window.app_handle().get_webview_window(&label)
    {
        let _ = w.destroy();
    }
    Ok(true)
}

/// 主窗口收到放回请求后凭口令取包，只能取一次；口令不对、已经超时的为 null。只认主窗口
#[tauri::command]
pub fn session_return_take(window: WebviewWindow, state: State<'_, SessionWindows>, token: String) -> Option<String> {
    if window.label() != MAIN {
        return None;
    }
    state.take_return(&token)
}

/// 主窗口答复放回请求：`ok` 为 true 表示已经接上。只认主窗口
#[tauri::command]
pub fn session_return_done(window: WebviewWindow, state: State<'_, SessionWindows>, token: String, ok: bool) {
    if window.label() == MAIN {
        state.finish_return(&token, ok);
    }
}

/// 把某个小窗切到前面（最小化的、藏起来的也亮出来），如 AI 的确认框在小窗里弹时。只认小窗，备用的不理
#[tauri::command]
pub fn session_window_focus(app: AppHandle, state: State<'_, SessionWindows>, label: String) {
    if !label.starts_with(PREFIX) || state.is_spare(&label) {
        return;
    }
    if let Some(w) = app.get_webview_window(&label) {
        windows::reveal(&w);
    }
}

/// 主窗口启动后调：预先建好一个藏着的备用小窗，`background` 是界面现在的底色。已经有了就不建。只认主窗口
#[tauri::command]
pub async fn session_window_preload(window: WebviewWindow, background: Option<String>) {
    if window.label() == MAIN {
        spare_fill(window.app_handle(), background.as_deref());
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use super::*;

    const PACK: &str = r#"{"v":1,"connect":{"password":"secret"}}"#;

    fn z(s: &str) -> Zeroizing<String> {
        Zeroizing::new(s.to_string())
    }

    #[test]
    fn labels_are_unique_and_prefixed() {
        let state = SessionWindows::default();
        let a = state.next_label();
        let b = state.next_label();
        assert!(a.starts_with(PREFIX) && b.starts_with(PREFIX));
        assert_ne!(a, b);
    }

    /// 包只给它那个窗口，取一次就没了
    #[test]
    fn pack_is_taken_once_and_only_by_its_window() {
        let state = SessionWindows::default();
        state.put_pack("session-1", z(PACK));
        assert_eq!(state.take_pack("session-2"), None);
        assert_eq!(state.take_pack("main"), None);
        assert_eq!(state.take_pack("session-1").as_deref(), Some(PACK));
        assert_eq!(state.take_pack("session-1"), None);
        // 后给的包盖过还没取的
        state.put_pack("session-1", z("a"));
        state.put_pack("session-1", z("b"));
        assert_eq!(state.take_pack("session-1").as_deref(), Some("b"));
    }

    /// 小窗销毁：它名下没取走的包、它发起的放回请求都删掉，别的窗口的不动
    #[tokio::test]
    async fn destroyed_window_drops_its_packs_and_returns() {
        let state = SessionWindows::default();
        state.put_pack("session-1", z(PACK));
        state.put_pack("session-2", z(PACK));
        let (mine, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        let (other, _rx2) = state.begin_return("session-2", z(PACK)).unwrap();

        assert!(!state.forget("session-1"), "不是备用小窗");
        assert_eq!(state.take_pack("session-1"), None);
        assert_eq!(state.take_return(&mine), None);
        // 等着的那一头马上结束，不用等到超时
        let t0 = Instant::now();
        assert_eq!(state.wait_return(&mine, rx, Duration::from_secs(5), || false).await, Err(NO_REPLY.into()));
        assert!(t0.elapsed() < Duration::from_secs(1));

        assert_eq!(state.take_pack("session-2").as_deref(), Some(PACK));
        assert_eq!(state.take_return(&other).as_deref(), Some(PACK));
    }

    /// 备用小窗：认得出来；销毁时报「是备用的」（主窗口不认识它，不发「没了」），之后就不再是备用的
    #[test]
    fn spare_is_recognized_and_forgotten() {
        let state = SessionWindows::default();
        *state.spare.lock().unwrap() = Some("session-3".into());
        assert!(state.is_spare("session-3"));
        assert!(!state.is_spare("session-4"));
        assert!(state.forget("session-3"));
        assert!(!state.is_spare("session-3"));
        assert!(!state.forget("session-3"));
    }

    /// 备用小窗只能拿走一次，拿走后再拿为 None；拿走前它不算小窗（不进统计、不能切到前面、给不了包、销毁时不发「没了」），
    /// 拿走后就是普通小窗。统计（commands.rs 的 session_stats）按 `is_spare` 跳过备用小窗
    #[test]
    fn spare_is_taken_once_and_counts_only_after() {
        let state = SessionWindows::default();
        assert_eq!(state.take_spare(), None);
        *state.spare.lock().unwrap() = Some("session-5".into());
        assert!(state.is_spare("session-5"));
        assert_eq!(state.take_spare().as_deref(), Some("session-5"));
        assert_eq!(state.take_spare(), None);
        assert!(!state.is_spare("session-5"));
        // 拿走以后销毁要告诉主窗口「没了」
        assert!(!state.forget("session-5"));
    }

    /// 主窗口不理：到时报「主窗口未响应」，存着的包删掉
    #[tokio::test]
    async fn return_times_out_and_drops_the_pack() {
        let state = SessionWindows::default();
        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        let t0 = Instant::now();
        let got = state.wait_return(&token, rx, Duration::from_millis(100), || false).await;
        assert_eq!(got, Err(NO_REPLY.into()));
        assert!(t0.elapsed() >= Duration::from_millis(100));
        assert_eq!(state.take_return(&token), None);
        assert!(state.returns.lock().unwrap().is_empty());
    }

    /// 口令不对取不到；对的只能取一次
    #[test]
    fn return_take_needs_the_right_token_and_works_once() {
        let state = SessionWindows::default();
        let (token, _rx) = state.begin_return("session-1", z(PACK)).unwrap();
        let (token2, _rx2) = state.begin_return("session-2", z("other")).unwrap();
        assert_ne!(token, token2);
        assert_eq!(state.take_return("nope"), None);
        assert_eq!(state.take_return(""), None);
        assert_eq!(state.take_return(&token).as_deref(), Some(PACK));
        assert_eq!(state.take_return(&token), None);
        assert_eq!(state.take_return(&token2).as_deref(), Some("other"));
    }

    /// 主窗口答复了：小窗拿到答复，请求清掉；口令不对的答复没用
    #[tokio::test]
    async fn return_done_delivers_the_answer() {
        let state = SessionWindows::default();
        for ok in [true, false] {
            let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
            assert!(state.take_return(&token).is_some());
            state.finish_return("nope", !ok);
            state.finish_return(&token, ok);
            assert_eq!(state.wait_return(&token, rx, Duration::from_secs(5), || false).await, Ok(ok));
            assert!(state.returns.lock().unwrap().is_empty());
        }
        // 没取包就答「没接上」：包删掉
        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        state.finish_return(&token, false);
        assert_eq!(state.wait_return(&token, rx, Duration::from_secs(5), || false).await, Ok(false));
        assert_eq!(state.take_return(&token), None);
    }

    /// 主窗口取走了包就是在接了：时限到了再等一轮，免得它接上了、小窗却以为失败又在原处接一遍
    #[tokio::test]
    async fn return_waits_again_once_main_took_the_pack() {
        let state = Arc::new(SessionWindows::default());
        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        assert!(state.take_return(&token).is_some());
        let answer = {
            let (state, token) = (state.clone(), token.clone());
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                state.finish_return(&token, true);
            })
        };
        let t0 = Instant::now();
        assert_eq!(state.wait_return(&token, rx, Duration::from_millis(200), || false).await, Ok(true));
        assert!(t0.elapsed() >= Duration::from_millis(200));
        answer.await.unwrap();

        // 取走了、两轮都没答复：也放弃
        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        assert!(state.take_return(&token).is_some());
        assert_eq!(state.wait_return(&token, rx, Duration::from_millis(50), || false).await, Err(NO_REPLY.into()));
        assert!(state.returns.lock().unwrap().is_empty());
    }

    /// 两轮都没答复：按会话的实际归属定，已经归主窗口算放回成功，没有就报「主窗口未响应」；
    /// 小窗没了（请求被撤）不问，免得把会话留给一个已经没了的窗口
    #[tokio::test]
    async fn return_timeout_asks_who_has_the_session() {
        let state = SessionWindows::default();
        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        assert!(state.take_return(&token).is_some());
        assert_eq!(state.wait_return(&token, rx, Duration::from_millis(30), || true).await, Ok(true));
        assert!(state.returns.lock().unwrap().is_empty());

        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        assert_eq!(state.wait_return(&token, rx, Duration::from_millis(30), || false).await, Err(NO_REPLY.into()));

        let (token, rx) = state.begin_return("session-1", z(PACK)).unwrap();
        state.forget("session-1");
        let asked = AtomicBool::new(false);
        let got = state
            .wait_return(&token, rx, Duration::from_secs(5), || {
                asked.store(true, Ordering::SeqCst);
                true
            })
            .await;
        assert_eq!(got, Err(NO_REPLY.into()));
        assert!(!asked.load(Ordering::SeqCst));
    }

    /// 发给主窗口的放回请求经收件箱送（只有 Rust 发得出，from 是 Rust 记的发起窗口），只有口令、来源、位置，没有包
    #[test]
    fn return_mail_carries_no_pack() {
        let state = SessionWindows::default();
        let (token, _rx) = state.begin_return("session-1", z(PACK)).unwrap();
        let mail = return_mail(&token, "session-1", Some(2));
        let wire = serde_json::to_value(&mail).unwrap();
        assert_eq!(wire, serde_json::json!({ "kind": "return", "token": token, "from": "session-1", "slot": 2 }));
        assert!(!wire.to_string().contains("secret"));
        let wire = serde_json::to_value(return_mail(&token, "session-1", None)).unwrap();
        assert_eq!(wire["slot"], serde_json::Value::Null);
    }

    /// 口令是 128 位随机数（32 个十六进制字符），不是序号：猜不到别的小窗的口令
    #[test]
    fn return_tokens_are_random() {
        let state = SessionWindows::default();
        let (a, _ra) = state.begin_return("session-1", z(PACK)).unwrap();
        let label = state.next_label();
        let (b, _rb) = state.begin_return("session-2", z(PACK)).unwrap();
        for t in [&a, &b] {
            assert_eq!(t.len(), 32, "{t}");
            assert!(t.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{t}");
        }
        assert_ne!(a, b);
        assert!(!label.ends_with(&a) && !label.ends_with(&b));
        assert_eq!(state.take_return(&a).as_deref(), Some(PACK));
    }

    /// 主窗口收回：小窗还没取走的包删掉，之后小窗取不到
    #[test]
    fn reclaim_drops_untaken_pack() {
        let state = SessionWindows::default();
        state.put_pack("session-1", z(PACK));
        state.put_pack("session-2", z("other"));
        state.drop_pack("session-1");
        assert_eq!(state.take_pack("session-1"), None);
        assert_eq!(state.take_pack("session-2").as_deref(), Some("other"));
    }

    /// 给了指针位置：标题栏中点对准它。前端传的是 { x, y }（types.ts 的 SessionWindowOptions.at）
    #[test]
    fn window_centers_title_bar_on_pointer() {
        let at: Point = serde_json::from_str(r#"{"x":1000,"y":300}"#).unwrap();
        assert_eq!(centered_at(at), (1000.0 - SIZE.0 / 2.0, 300.0 - TITLE_BAR / 2.0));
        // 副屏在主屏左边、上边时坐标是负的
        assert_eq!(centered_at(Point { x: -500.0, y: -100.0 }), (-500.0 - SIZE.0 / 2.0, -100.0 - TITLE_BAR / 2.0));
    }

    /// 没给位置：从上一个小窗（没有就是主窗口）往右下错开 28 点；放不下就从主窗口错开；还放不下就挪进屏幕
    #[test]
    fn default_position_cascades_and_stays_in_work_area() {
        let area = Rect { x: 0.0, y: 25.0, width: 1440.0, height: 875.0 };
        let main = (100.0, 60.0);
        assert_eq!(cascade(main, area, main, area), (128.0, 88.0));
        assert_eq!(cascade((128.0, 88.0), area, main, area), (156.0, 116.0));
        // 上一个小窗已经靠右下，再错开就出屏幕：回到主窗口错开
        assert_eq!(cascade((520.0, 270.0), area, main, area), (128.0, 88.0));
        // 主窗口也靠右下：挪进可用区域
        let low = (900.0, 500.0);
        assert_eq!(cascade(low, area, low, area), (1440.0 - SIZE.0, 25.0 + 875.0 - SIZE.1));
        // 上一个小窗在副屏（主屏左边）：在副屏上错开
        let left = Rect { x: -1920.0, y: 0.0, width: 1920.0, height: 1080.0 };
        assert_eq!(cascade((-1800.0, 40.0), left, main, area), (-1772.0, 68.0));
        // 副屏上放不下：回到主窗口那块屏幕
        assert_eq!(cascade((-500.0, 40.0), left, main, area), (128.0, 88.0));
    }

    /// 小窗的权限只列它的前端实际调用的核心接口（apps/desktop/src/tauri-backend.ts），不用 core:default：
    /// 那里面有菜单（能替换整个菜单栏）、托盘、向指定窗口发事件，小窗都用不到。前端多调了一种核心接口，要在这里和
    /// capabilities/session.json 里一起加
    #[test]
    fn session_capability_lists_only_what_small_window_uses() {
        let cap: serde_json::Value = serde_json::from_str(include_str!("../capabilities/session.json")).unwrap();
        assert_eq!(cap["windows"], serde_json::json!(["session-*"]));
        let mut got: Vec<&str> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect();
        got.sort_unstable();
        let mut want = vec![
            // 收「包到了」提醒、关窗前询问、全屏状态（窗口大小变化）、本地数据同步
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            // 本地数据同步（storageSync.publish）
            "core:event:allow-emit",
            // 隐藏了系统标题栏：按住空白处拖动、双击缩放（data-tauri-drag-region）
            "core:window:allow-start-dragging",
            "core:window:allow-internal-toggle-maximize",
            "core:window:allow-set-title",
            // 远程桌面全屏
            "core:window:allow-is-fullscreen",
            "core:window:allow-set-fullscreen",
            // 关闭前先问，问完自己销毁（不调 close）
            "core:window:allow-destroy",
        ];
        want.sort_unstable();
        assert_eq!(got, want);
    }
}
