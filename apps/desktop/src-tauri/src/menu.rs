//! 系统菜单栏（Mac）：整套中文菜单（docs/specs/tab-windows.md「菜单栏」）。只在 Mac 上挂（lib.rs 带 cfg）：
//! 以后的 Windows 版窗口没有系统菜单栏，同一张表放进界面里的「≡」菜单，所以各项的 id、文字、可用状态都在界面层算
//! （packages/ui/src/core/app-menu.ts），这里只管把它摆进系统菜单栏。
//!
//! - **两种项**：系统的（撤销到全选、服务、隐藏、最小化、缩放、前置全部窗口、关于）用 Tauri 的预置项，只把文字换成中文；
//!   我们的每项一个 id（清单和界面共用 `packages/ui/src/core/app-menu-ids.json`，测试逐个比对），单击后经当前在前面的
//!   窗口的收件箱送 `{ kind: "menu", id }`（window_msg.rs），由那个窗口的界面执行。不用事件：事件谁都能发，
//!   被攻破的网页能伪造一条「单击了某项」。
//! - **可用状态**：各窗口用 `menu_state` 报自己这些项的可用、勾选、文字，这里按窗口记着；哪个窗口在前面（lib.rs 在
//!   `WindowEvent::Focused(true)` 时调 `on_focus`）就套用哪个的。报过的窗口没提到的项不可用；没报过的窗口（编辑器、
//!   连接管理器、AI 接入）在前面时我们的项都不可用，只有「关闭窗口」可用，由这里直接关那个窗口（连接管理器关闭时是藏起来，
//!   见 windows.rs）。
//! - **不看窗口的三项**由这里自己办，任何窗口在前面都可用：「退出 EverShell」把主窗口切到前面、像点了它的关闭按钮一样
//!   走关主窗口的确认（windows.rs 的 `on_main_close_requested`；不用 Tauri 预置的退出项，它直接结束程序、不问）；
//!   「更新日志」「报告问题…」用 macOS 自带的 `open` 打开仓库的固定网址。
//! - **快捷键**照表配在菜单项上（写法以 packages/ui/src/core/platform.ts 为准）。菜单和网页的 keydown 会不会都收到同一个键，
//!   由界面处理（app-menu.ts 的 `menuOwnsKey`），这里不管。
//! - 窗口菜单、帮助菜单用 Tauri 约定的 id（`WINDOW_SUBMENU_ID`、`HELP_SUBMENU_ID`），Tauri 据此登记给系统：
//!   系统才会往窗口菜单里列出各个窗口、往帮助菜单里加搜索框。
//! - 调试版的拖动实验（lab.rs）在这套菜单后面再加一个「实验」菜单，id 不重，两边的事件处理互不干扰。

// 只在 Mac 上挂菜单，其他系统上建菜单、处理单击的函数用不到
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};

use serde::Deserialize;
use tauri::menu::{
    AboutMetadata, CheckMenuItem, HELP_SUBMENU_ID, Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Manager, State, WebviewWindow, Wry};

use crate::window_msg::{self, Mail};
use crate::windows::{self, MAIN};

/// 帮助菜单打开的网址（写死，不拼任何输入）
const CHANGELOG_URL: &str = "https://github.com/viuku/evershell/blob/main/CHANGELOG.md";
const REPORT_URL: &str = "https://github.com/viuku/evershell/issues/new";
/// 我们的项里由这里自己办、不看窗口的
const QUIT: &str = "quit";
const CHANGELOG: &str = "changelog";
const REPORT: &str = "report";
const GLOBAL: [&str; 3] = [QUIT, CHANGELOG, REPORT];
/// 关闭标签；没报过状态的窗口在前面时文字换成「关闭窗口」，由这里直接关
const CLOSE: &str = "close";
const CLOSE_WINDOW: &str = "关闭窗口";

/// 菜单里的一项
enum Entry {
    /// 我们的：id、文字、Mac 上的快捷键（muda 的写法）
    Ours(&'static str, &'static str, Option<&'static str>),
    /// 我们的，带勾
    Check(&'static str, &'static str),
    /// 系统的预置项
    Sys(Sys),
    Sep,
    /// 下一级菜单：标题、里面的项
    Sub(&'static str, &'static [Entry]),
}

/// 用到的系统预置项。快捷键由系统配（⌘H、⌥⌘H、⌘Z、⇧⌘Z、⌘X、⌘C、⌘V、⌘A、⌘M）
#[derive(Clone, Copy)]
enum Sys {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Zoom,
    BringAllToFront,
}

/// 菜单栏上的一个菜单。id 只有窗口、帮助两个要给（系统据此认出它们）
struct Top {
    title: &'static str,
    id: Option<&'static str>,
    entries: &'static [Entry],
}

use Entry::{Check, Ours, Sep, Sub};

/// 整套菜单（和规格、施工计划任务 11 的表一一对应，给所有者对照用）
const LAYOUT: &[Top] = &[
    Top {
        title: "EverShell",
        id: None,
        entries: &[
            Entry::Sys(Sys::About),
            Sep,
            Ours("sync", "云同步…", None),
            Ours("ai-access", "AI 接入…", None),
            Sep,
            Entry::Sys(Sys::Services),
            Sep,
            Entry::Sys(Sys::Hide),
            Entry::Sys(Sys::HideOthers),
            Entry::Sys(Sys::ShowAll),
            Sep,
            Ours(QUIT, "退出 EverShell", Some("Cmd+Q")),
        ],
    },
    Top {
        title: "文件",
        id: None,
        entries: &[
            Ours("new-tab", "新标签页", Some("Cmd+T")),
            Ours("manager", "连接管理器…", Some("Cmd+O")),
            Sep,
            Ours("import", "导入连接…", None),
            Ours("export", "导出连接…", None),
            Ours("backup", "备份与恢复…", None),
            Sep,
            Ours(CLOSE, "关闭标签", Some("Cmd+W")),
        ],
    },
    Top {
        title: "编辑",
        id: None,
        entries: &[
            Entry::Sys(Sys::Undo),
            Entry::Sys(Sys::Redo),
            Sep,
            Entry::Sys(Sys::Cut),
            Entry::Sys(Sys::Copy),
            Entry::Sys(Sys::Paste),
            Entry::Sys(Sys::SelectAll),
            Sep,
            Ours("find", "查找…", Some("Cmd+F")),
            Ours("clear", "清空终端内容", Some("Cmd+K")),
        ],
    },
    Top {
        title: "显示",
        id: None,
        entries: &[
            // 显示、隐藏两种文字由窗口报上来，这里先放「显示…」
            Ours("sidebar", "显示状态栏", None),
            Ours("bottom", "显示文件区", None),
            Sep,
            Ours("look", "终端外观…", None),
            Sub(
                "外观",
                &[
                    Check("appearance-system", "跟随系统"),
                    Check("appearance-light", "浅色"),
                    Check("appearance-dark", "深色"),
                ],
            ),
            Sep,
            Ours("fullscreen", "进入全屏", Some("Ctrl+Cmd+F")),
        ],
    },
    Top {
        title: "会话",
        id: None,
        entries: &[
            Ours("reconnect", "重新连接", None),
            Ours("disconnect", "断开连接", None),
            Sep,
            Ours("duplicate", "复制当前会话", Some("Shift+Cmd+D")),
            Ours("edit-connection", "编辑连接…", None),
            Sep,
            Ours("ctrl-alt-del", "发送 Ctrl+Alt+Del", None),
            Ours("type-clipboard", "以键盘方式输入剪贴板文字", None),
        ],
    },
    Top {
        title: "窗口",
        id: Some(WINDOW_SUBMENU_ID),
        entries: &[
            Entry::Sys(Sys::Minimize),
            Entry::Sys(Sys::Zoom),
            Sep,
            Ours("move-out", "移到新窗口", None),
            Ours("put-back", "放回主窗口", None),
            Sep,
            // 终端分屏（docs/specs/split-view.md）
            Ours("split", "并排显示…", None),
            Ours("split-swap", "交换左右位置", None),
            Ours("split-off", "取消并排", None),
            Sep,
            Ours("prev-tab", "上一个标签", Some("Shift+Cmd+[")),
            Ours("next-tab", "下一个标签", Some("Shift+Cmd+]")),
            Sep,
            // 下面由系统列出各个窗口
            Entry::Sys(Sys::BringAllToFront),
        ],
    },
    Top {
        title: "帮助",
        id: Some(HELP_SUBMENU_ID),
        entries: &[Ours(CHANGELOG, "更新日志", None), Ours(REPORT, "报告问题…", None)],
    },
];

/// 我们的一项（从 LAYOUT 里按顺序摊平）
#[derive(Debug)]
struct Our {
    id: &'static str,
    label: &'static str,
    check: bool,
}

static OURS: LazyLock<Vec<Our>> = LazyLock::new(|| {
    fn walk(entries: &'static [Entry], out: &mut Vec<Our>) {
        for e in entries {
            match e {
                Ours(id, label, _) => out.push(Our { id, label, check: false }),
                Check(id, label) => out.push(Our { id, label, check: true }),
                Sub(_, children) => walk(children, out),
                Entry::Sys(_) | Sep => {}
            }
        }
    }
    let mut out = Vec::new();
    for top in LAYOUT {
        walk(top.entries, &mut out);
    }
    out
});

fn our(id: &str) -> Option<&'static Our> {
    OURS.iter().find(|o| o.id == id)
}

/// 某个窗口报上来的一项的状态，没给的字段不变
#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
pub struct ItemState {
    enabled: Option<bool>,
    checked: Option<bool>,
    label: Option<String>,
}

/// 一项最后显示成什么样
#[derive(Debug, Clone, PartialEq)]
struct Resolved {
    enabled: bool,
    checked: bool,
    label: String,
}

/// 系统菜单里我们那些项的句柄
#[derive(Clone)]
enum Handle {
    Plain(MenuItem<Wry>),
    Check(CheckMenuItem<Wry>),
}

impl Handle {
    /// 只改有变化的地方（`old` 为 None 时全部设一遍）
    fn apply(&self, old: Option<&Resolved>, new: &Resolved) {
        let enabled = old.is_none_or(|o| o.enabled != new.enabled);
        let label = old.is_none_or(|o| o.label != new.label);
        match self {
            Handle::Plain(item) => {
                if enabled {
                    let _ = item.set_enabled(new.enabled);
                }
                if label {
                    let _ = item.set_text(&new.label);
                }
            }
            Handle::Check(item) => {
                if enabled {
                    let _ = item.set_enabled(new.enabled);
                }
                if label {
                    let _ = item.set_text(&new.label);
                }
                if old.is_none_or(|o| o.checked != new.checked) {
                    let _ = item.set_checked(new.checked);
                }
            }
        }
    }
}

/// 单击了我们的一项以后做什么
#[derive(Debug, PartialEq)]
enum Route {
    /// 经这个窗口的收件箱送过去
    Deliver(String),
    /// 没报过状态的窗口按了「关闭窗口」：直接关它
    Close(String),
    Quit,
    Open(&'static str),
    Ignore,
}

#[derive(Default)]
struct Inner {
    /// 在前面的窗口；还没收到过焦点变化时当作主窗口
    front: Option<String>,
    /// 各窗口报上来的状态（只存认识的 id）
    windows: HashMap<String, HashMap<&'static str, ItemState>>,
    /// 菜单上现在显示的，用来只改有变化的项
    shown: HashMap<&'static str, Resolved>,
    handles: HashMap<&'static str, Handle>,
}

impl Inner {
    fn front(&self) -> &str {
        self.front.as_deref().unwrap_or(MAIN)
    }

    fn merge(&mut self, label: &str, patch: HashMap<String, ItemState>) {
        // 空的也记下：这个窗口报过了，没提到的项不可用
        let states = self.windows.entry(label.to_string()).or_default();
        for (id, s) in patch {
            let Some(o) = our(&id) else {
                log::debug!("菜单状态里有不认识的项：{id}");
                continue;
            };
            let slot = states.entry(o.id).or_default();
            if s.enabled.is_some() {
                slot.enabled = s.enabled;
            }
            if s.checked.is_some() {
                slot.checked = s.checked;
            }
            if s.label.is_some() {
                slot.label = s.label;
            }
        }
    }

    /// 在前面的窗口看来，这一项该显示成什么样
    fn resolve(&self, o: &Our) -> Resolved {
        let front = self.front();
        let global = GLOBAL.contains(&o.id);
        let mut r = Resolved { enabled: global, checked: false, label: o.label.to_string() };
        match self.windows.get(front) {
            Some(states) => {
                let s = states.get(o.id);
                r.enabled = s.and_then(|s| s.enabled).unwrap_or(global || s.is_some());
                if let Some(s) = s {
                    r.checked = s.checked.unwrap_or(false);
                    if let Some(label) = &s.label {
                        r.label.clone_from(label);
                    }
                }
            }
            // 没报过的窗口：主窗口是还没加载好，等它报；其他是编辑器这类独立窗口，只能关掉
            None if o.id == CLOSE && front != MAIN => {
                r.enabled = true;
                r.label = CLOSE_WINDOW.to_string();
            }
            None => {}
        }
        r
    }

    /// 和菜单上现在显示的比，变了的项：（id、原来的、现在的）。顺手记成已显示
    fn take_changes(&mut self) -> Vec<(&'static str, Option<Resolved>, Resolved)> {
        let mut changes = Vec::new();
        for o in OURS.iter() {
            let new = self.resolve(o);
            let old = self.shown.get(o.id);
            if old != Some(&new) {
                changes.push((o.id, old.cloned(), new.clone()));
                self.shown.insert(o.id, new);
            }
        }
        changes
    }

    fn route(&self, id: &str) -> Route {
        match id {
            QUIT => return Route::Quit,
            CHANGELOG => return Route::Open(CHANGELOG_URL),
            REPORT => return Route::Open(REPORT_URL),
            _ => {}
        }
        // 预置项、实验菜单的项不归这里
        let Some(o) = our(id) else { return Route::Ignore };
        // 菜单上显示可用才算：窗口刚报了不可用、菜单还没来得及变灰时按的快捷键不发
        if !self.resolve(o).enabled {
            return Route::Ignore;
        }
        let front = self.front().to_string();
        if self.windows.contains_key(&front) { Route::Deliver(front) } else { Route::Close(front) }
    }
}

/// 各窗口报上来的菜单状态和菜单项的句柄（lib.rs 里 manage）
#[derive(Default)]
pub struct MenuStates {
    inner: Mutex<Inner>,
}

impl MenuStates {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 把在前面的窗口的状态套到菜单上，只改有变化的项。调菜单项的方法时不拿着锁（它们要到主线程上执行）
fn refresh(app: &AppHandle) {
    let Some(state) = app.try_state::<MenuStates>() else { return };
    let work: Vec<(Handle, Option<Resolved>, Resolved)> = {
        let mut inner = state.lock();
        let changes = inner.take_changes();
        changes
            .into_iter()
            .filter_map(|(id, old, new)| inner.handles.get(id).map(|h| (h.clone(), old, new)))
            .collect()
    };
    for (handle, old, new) in work {
        handle.apply(old.as_ref(), &new);
    }
}

impl Sys {
    fn make(self, app: &AppHandle) -> tauri::Result<PredefinedMenuItem<Wry>> {
        match self {
            Sys::About => {
                // 和 Tauri 默认菜单给的一样，只是文字换成中文
                let pkg = app.package_info();
                let bundle = &app.config().bundle;
                let about = AboutMetadata {
                    name: Some(pkg.name.clone()),
                    version: Some(pkg.version.to_string()),
                    copyright: bundle.copyright.clone(),
                    authors: bundle.publisher.clone().map(|p| vec![p]),
                    ..Default::default()
                };
                PredefinedMenuItem::about(app, Some("关于 EverShell"), Some(about))
            }
            Sys::Services => PredefinedMenuItem::services(app, Some("服务")),
            Sys::Hide => PredefinedMenuItem::hide(app, Some("隐藏 EverShell")),
            Sys::HideOthers => PredefinedMenuItem::hide_others(app, Some("隐藏其他")),
            Sys::ShowAll => PredefinedMenuItem::show_all(app, Some("全部显示")),
            Sys::Undo => PredefinedMenuItem::undo(app, Some("撤销")),
            Sys::Redo => PredefinedMenuItem::redo(app, Some("重做")),
            Sys::Cut => PredefinedMenuItem::cut(app, Some("剪切")),
            Sys::Copy => PredefinedMenuItem::copy(app, Some("拷贝")),
            Sys::Paste => PredefinedMenuItem::paste(app, Some("粘贴")),
            Sys::SelectAll => PredefinedMenuItem::select_all(app, Some("全选")),
            Sys::Minimize => PredefinedMenuItem::minimize(app, Some("最小化")),
            // Mac 上「缩放」就是预置的 maximize（performZoom:）
            Sys::Zoom => PredefinedMenuItem::maximize(app, Some("缩放")),
            Sys::BringAllToFront => PredefinedMenuItem::bring_all_to_front(app, Some("前置全部窗口")),
        }
    }
}

fn fill(
    app: &AppHandle,
    menu: &Submenu<Wry>,
    entries: &'static [Entry],
    handles: &mut HashMap<&'static str, Handle>,
) -> tauri::Result<()> {
    for e in entries {
        match e {
            Ours(id, label, accel) => {
                // 先不可用，建完按主窗口（还没报）的状态套一遍
                let item = MenuItem::with_id(app, *id, *label, false, *accel)?;
                menu.append(&item)?;
                handles.insert(*id, Handle::Plain(item));
            }
            Check(id, label) => {
                let item = CheckMenuItem::with_id(app, *id, *label, false, false, None::<&str>)?;
                menu.append(&item)?;
                handles.insert(*id, Handle::Check(item));
            }
            Entry::Sys(sys) => menu.append(&sys.make(app)?)?,
            Sep => menu.append(&PredefinedMenuItem::separator(app)?)?,
            Sub(title, children) => {
                let sub = Submenu::new(app, *title, true)?;
                fill(app, &sub, children, handles)?;
                menu.append(&sub)?;
            }
        }
    }
    Ok(())
}

/// 建整套菜单（lib.rs 的 `.menu(menu::build)`，只在 Mac 上）
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    let mut handles = HashMap::new();
    for top in LAYOUT {
        let sub = match top.id {
            Some(id) => Submenu::with_id(app, id, top.title, true)?,
            None => Submenu::new(app, top.title, true)?,
        };
        fill(app, &sub, top.entries, &mut handles)?;
        menu.append(&sub)?;
    }
    match app.try_state::<MenuStates>() {
        Some(state) => {
            let mut inner = state.lock();
            inner.handles = handles;
            inner.shown.clear();
        }
        None => log::warn!("菜单状态没有托管，菜单项的可用状态不会更新"),
    }
    refresh(app);
    Ok(menu)
}

/// 某个窗口报它的菜单状态：按窗口记着，它在前面就马上套到菜单上。同步命令，在主线程上执行
#[tauri::command]
pub fn menu_state(window: WebviewWindow, app: AppHandle, state: State<'_, MenuStates>, patch: HashMap<String, ItemState>) {
    let front = {
        let mut inner = state.lock();
        inner.merge(window.label(), patch);
        inner.front() == window.label()
    };
    if front {
        refresh(&app);
    }
}

/// 窗口切到前面（lib.rs 在 `WindowEvent::Focused(true)` 时调）：菜单换成它的状态
pub fn on_focus(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<MenuStates>() else { return };
    state.lock().front = Some(label.to_string());
    refresh(app);
}

/// 窗口没了：忘掉它报的状态。它正在前面的话先按主窗口的套，等下一个窗口切到前面
pub fn on_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<MenuStates>() else { return };
    let was_front = {
        let mut inner = state.lock();
        inner.windows.remove(label);
        let was_front = inner.front.as_deref() == Some(label);
        if was_front {
            inner.front = None;
        }
        was_front
    };
    if was_front {
        refresh(app);
    }
}

/// 单击了菜单项（lib.rs 的 `.on_menu_event`）。预置项、实验菜单的项不归这里，直接忽略
pub fn on_event(app: &AppHandle, id: &str) {
    let Some(state) = app.try_state::<MenuStates>() else { return };
    let route = {
        let mut inner = state.lock();
        // 带勾的项单击时系统自己切了勾：忘掉显示的，下面按窗口报的状态改回来，等界面换了外观再报新的
        if our(id).is_some_and(|o| o.check) {
            inner.shown.remove(id);
        }
        inner.route(id)
    };
    match route {
        Route::Deliver(label) => window_msg::deliver(app, &label, Mail::Menu { id: id.to_string() }),
        Route::Close(label) => {
            // 和点红点一样：编辑器有没保存的会先问，连接管理器是藏起来（windows.rs）
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.close();
            }
        }
        Route::Quit => quit(app),
        Route::Open(url) => open_url(url),
        Route::Ignore => {}
    }
    refresh(app);
}

/// 退出 EverShell：把主窗口切到前面，像点了它的关闭按钮一样问「确定要关闭窗口吗」，确定后由 windows.rs 关掉全部窗口
fn quit(app: &AppHandle) {
    match app.get_webview_window(MAIN) {
        Some(main) => {
            windows::reveal(&main);
            let _ = main.close();
        }
        None => app.exit(0),
    }
}

/// 用系统浏览器打开写死的网址。不加依赖，用 macOS 自带的 open；在另一个线程等它结束，免得留下僵尸进程
fn open_url(url: &'static str) {
    #[cfg(target_os = "macos")]
    std::thread::spawn(move || {
        if let Err(e) = std::process::Command::new("/usr/bin/open").arg(url).status() {
            log::warn!("无法打开网页：{e}");
        }
    });
    #[cfg(not(target_os = "macos"))]
    log::warn!("这个系统上还不能从菜单打开网页：{url}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> Vec<&'static str> {
        OURS.iter().map(|o| o.id).collect()
    }

    fn patch(items: &[(&str, ItemState)]) -> HashMap<String, ItemState> {
        items.iter().map(|(id, s)| (id.to_string(), s.clone())).collect()
    }

    fn on(enabled: bool) -> ItemState {
        ItemState { enabled: Some(enabled), ..Default::default() }
    }

    fn resolved(inner: &Inner, id: &str) -> Resolved {
        inner.resolve(our(id).unwrap())
    }

    #[test]
    fn our_ids_are_unique() {
        let ids = ids();
        let mut seen = std::collections::HashSet::new();
        for id in &ids {
            assert!(seen.insert(*id), "菜单里的 id 重复：{id}");
        }
        // 窗口、帮助菜单的 id 是给系统认的，不能和我们的项重
        assert!(!ids.contains(&WINDOW_SUBMENU_ID) && !ids.contains(&HELP_SUBMENU_ID));
    }

    /// 和界面共用的 id 清单逐个对得上（顺序也一样）。界面那边由 core/app-menu.ts 的测试比对同一个文件
    #[test]
    fn our_ids_match_the_shared_list() {
        let json = include_str!("../../../../packages/ui/src/core/app-menu-ids.json");
        let shared: Vec<String> = serde_json::from_str(json).expect("app-menu-ids.json 不是字符串数组");
        assert_eq!(ids(), shared, "menu.rs 的 LAYOUT 和 packages/ui/src/core/app-menu-ids.json 不一致");
    }

    #[test]
    fn window_and_help_menus_are_registered_for_the_system() {
        let id = |title: &str| LAYOUT.iter().find(|t| t.title == title).and_then(|t| t.id);
        assert_eq!(id("窗口"), Some(WINDOW_SUBMENU_ID));
        assert_eq!(id("帮助"), Some(HELP_SUBMENU_ID));
        assert_eq!(LAYOUT.iter().filter(|t| t.id.is_some()).count(), 2);
    }

    /// 产品文案：省略号用全角的「…」；不带 &（Tauri 会把它当成助记符吃掉）
    #[test]
    fn labels_follow_the_copy_rules() {
        let mut labels: Vec<&str> = OURS.iter().map(|o| o.label).collect();
        fn subs(entries: &[Entry], out: &mut Vec<&'static str>) {
            for e in entries {
                if let Sub(title, children) = e {
                    out.push(*title);
                    subs(children, out);
                }
            }
        }
        for top in LAYOUT {
            labels.push(top.title);
            subs(top.entries, &mut labels);
        }
        labels.push(CLOSE_WINDOW);
        for label in labels {
            assert!(!label.is_empty());
            assert!(!label.contains("..."), "省略号要用「…」：{label}");
            assert!(!label.contains('&'), "文字里不能有 &：{label}");
        }
    }

    /// 快捷键照 packages/ui/src/core/platform.ts（Mac 的写法），写法要是 muda 认得的（认不出的 Tauri 会悄悄丢掉）
    #[test]
    fn shortcuts_follow_platform_ts() {
        let expected = [
            (QUIT, "Cmd+Q"),
            ("new-tab", "Cmd+T"),          // isAppShortcut(e, 't')
            ("manager", "Cmd+O"),          // isAppShortcut(e, 'o')
            (CLOSE, "Cmd+W"),              // isAppShortcut(e, 'w')
            ("find", "Cmd+F"),             // isAppShortcut(e, 'f')
            ("clear", "Cmd+K"),            // isClearTerminalKey
            ("fullscreen", "Ctrl+Cmd+F"),  // isFullscreenKey
            ("duplicate", "Shift+Cmd+D"),  // tabKeyAction 的 duplicate
            ("prev-tab", "Shift+Cmd+["),   // tabKeyAction 的 prev
            ("next-tab", "Shift+Cmd+]"),   // tabKeyAction 的 next
        ];
        fn accels(entries: &[Entry], out: &mut Vec<(&'static str, Option<&'static str>)>) {
            for e in entries {
                match e {
                    Ours(id, _, accel) => out.push((id, *accel)),
                    Check(id, _) => out.push((id, None)),
                    Sub(_, children) => accels(children, out),
                    Entry::Sys(_) | Sep => {}
                }
            }
        }
        let mut all = Vec::new();
        for top in LAYOUT {
            accels(top.entries, &mut all);
        }
        assert_eq!(all.len(), OURS.len());
        for (id, accel) in all {
            let want = expected.iter().find(|(e, _)| *e == id).map(|(_, a)| *a);
            assert_eq!(accel, want, "{id} 的快捷键");
        }
        // muda 的写法：修饰键 Shift / Ctrl / Alt / Cmd，键是一个大写字母或方括号（muda 的 parse_modifier、parse_named_code）
        for (_, accel) in expected {
            let mut parts: Vec<&str> = accel.split('+').collect();
            let key = parts.pop().unwrap();
            assert!(parts.iter().all(|m| matches!(*m, "Shift" | "Ctrl" | "Alt" | "Cmd")), "{accel}");
            assert!(key.len() == 1 && (key.chars().all(|c| c.is_ascii_uppercase()) || key == "[" || key == "]"), "{accel}");
        }
        // 不和系统预置项（⌘H ⌥⌘H ⌘Z ⇧⌘Z ⌘X ⌘C ⌘V ⌘A ⌘M）、实验菜单（⌘J）的快捷键重，自己也不重
        let taken = ["Cmd+H", "Alt+Cmd+H", "Cmd+Z", "Shift+Cmd+Z", "Cmd+X", "Cmd+C", "Cmd+V", "Cmd+A", "Cmd+M", "Cmd+J"];
        let mut seen = std::collections::HashSet::new();
        for (id, accel) in expected {
            assert!(!taken.contains(&accel) && seen.insert(accel), "{id} 的快捷键 {accel} 重了");
        }
    }

    /// ItemState 套到对应的项上：只动报了的那一项、报了的那个字段
    #[test]
    fn reported_state_applies_to_its_items() {
        let mut inner = Inner::default();
        inner.merge(
            MAIN,
            patch(&[
                ("new-tab", ItemState::default()),
                ("duplicate", on(false)),
                ("sidebar", ItemState { label: Some("隐藏状态栏".into()), ..Default::default() }),
                ("appearance-dark", ItemState { checked: Some(true), ..Default::default() }),
                ("appearance-light", ItemState { enabled: Some(true), checked: Some(false), label: None }),
            ]),
        );
        // 报了、没给 enabled 的算可用；给了的照给的
        assert_eq!(resolved(&inner, "new-tab"), Resolved { enabled: true, checked: false, label: "新标签页".into() });
        assert!(!resolved(&inner, "duplicate").enabled);
        assert_eq!(resolved(&inner, "sidebar"), Resolved { enabled: true, checked: false, label: "隐藏状态栏".into() });
        assert_eq!(resolved(&inner, "appearance-dark"), Resolved { enabled: true, checked: true, label: "深色".into() });
        assert_eq!(resolved(&inner, "appearance-light"), Resolved { enabled: true, checked: false, label: "浅色".into() });
        // 没报的项不可用，文字是默认的；不看窗口的三项照样可用
        assert_eq!(resolved(&inner, "bottom"), Resolved { enabled: false, checked: false, label: "显示文件区".into() });
        assert!(!resolved(&inner, "appearance-system").enabled);
        for id in GLOBAL {
            assert!(resolved(&inner, id).enabled, "{id}");
        }
        // 再报一次只改给了的字段，其余保留
        inner.merge(MAIN, patch(&[("sidebar", on(false))]));
        assert_eq!(resolved(&inner, "sidebar"), Resolved { enabled: false, checked: false, label: "隐藏状态栏".into() });
        // 窗口也能明说不看窗口的项不可用
        inner.merge(MAIN, patch(&[(REPORT, on(false))]));
        assert!(!resolved(&inner, REPORT).enabled);
        // 不认识的 id 不存
        inner.merge(MAIN, patch(&[("no-such-item", on(true)), ("lab-key-j", on(true))]));
        assert!(!inner.windows[MAIN].contains_key("no-such-item") && !inner.windows[MAIN].contains_key("lab-key-j"));
    }

    #[test]
    fn unreported_windows_only_allow_close_and_global_items() {
        let mut inner = Inner::default();
        // 主窗口还没报：只有不看窗口的三项，「关闭标签」也不可用（不能把主窗口关了）
        for o in OURS.iter() {
            let r = inner.resolve(o);
            assert_eq!(r.enabled, GLOBAL.contains(&o.id), "{}", o.id);
            assert_eq!(r.label, o.label);
        }
        // 编辑器这类没报过的独立窗口在前面：再加上「关闭窗口」
        inner.front = Some(windows::EDITOR.into());
        for o in OURS.iter() {
            let r = inner.resolve(o);
            assert_eq!(r.enabled, GLOBAL.contains(&o.id) || o.id == CLOSE, "{}", o.id);
        }
        assert_eq!(resolved(&inner, CLOSE).label, CLOSE_WINDOW);
        // 主窗口报的状态不套给编辑器
        inner.merge(MAIN, patch(&[("new-tab", on(true))]));
        assert!(!resolved(&inner, "new-tab").enabled);
    }

    #[test]
    fn front_window_decides_and_forgets_destroyed_windows() {
        let mut inner = Inner::default();
        inner.merge(MAIN, patch(&[("new-tab", on(true)), (CLOSE, ItemState::default())]));
        inner.merge("session-1", patch(&[("put-back", on(true)), (CLOSE, ItemState { label: Some(CLOSE_WINDOW.into()), ..Default::default() })]));
        // 还没收到过焦点变化：按主窗口
        assert!(resolved(&inner, "new-tab").enabled && !resolved(&inner, "put-back").enabled);
        assert_eq!(resolved(&inner, CLOSE).label, "关闭标签");
        inner.front = Some("session-1".into());
        assert!(!resolved(&inner, "new-tab").enabled && resolved(&inner, "put-back").enabled);
        assert_eq!(resolved(&inner, CLOSE).label, CLOSE_WINDOW);
        // 小窗没了：它报的状态一起忘掉（on_destroyed 做的事）
        inner.windows.remove("session-1");
        assert!(!resolved(&inner, "put-back").enabled);
    }

    #[test]
    fn actions_go_to_the_front_window() {
        let mut inner = Inner::default();
        inner.merge(MAIN, patch(&[("new-tab", on(true)), ("duplicate", on(false)), (CLOSE, on(true))]));
        assert_eq!(inner.route("new-tab"), Route::Deliver(MAIN.into()));
        assert_eq!(inner.route(CLOSE), Route::Deliver(MAIN.into()));
        // 不可用的、没报的、不认识的（预置项、实验菜单）都不发
        assert_eq!(inner.route("duplicate"), Route::Ignore);
        assert_eq!(inner.route("find"), Route::Ignore);
        assert_eq!(inner.route("lab-key-j"), Route::Ignore);
        // 不看窗口的三项由 Rust 自己办
        assert_eq!(inner.route(QUIT), Route::Quit);
        assert_eq!(inner.route(CHANGELOG), Route::Open(CHANGELOG_URL));
        assert_eq!(inner.route(REPORT), Route::Open(REPORT_URL));
        // 小窗报过：发给小窗
        inner.merge("session-2", patch(&[("put-back", on(true)), (CLOSE, on(true))]));
        inner.front = Some("session-2".into());
        assert_eq!(inner.route("put-back"), Route::Deliver("session-2".into()));
        assert_eq!(inner.route(CLOSE), Route::Deliver("session-2".into()));
        assert_eq!(inner.route("new-tab"), Route::Ignore);
        // 没报过的独立窗口：「关闭窗口」由 Rust 关，别的不发；退出照旧
        inner.front = Some(windows::MANAGER.into());
        assert_eq!(inner.route(CLOSE), Route::Close(windows::MANAGER.into()));
        assert_eq!(inner.route("new-tab"), Route::Ignore);
        assert_eq!(inner.route(QUIT), Route::Quit);
        // 主窗口还没报时「关闭标签」不能把主窗口关了
        inner.windows.clear();
        inner.front = None;
        assert_eq!(inner.route(CLOSE), Route::Ignore);
    }

    #[test]
    fn only_changed_items_are_reapplied() {
        let mut inner = Inner::default();
        // 第一次全部设一遍
        let first = inner.take_changes();
        assert_eq!(first.len(), OURS.len());
        assert!(first.iter().all(|(_, old, _)| old.is_none()));
        assert!(inner.take_changes().is_empty());
        // 报了一项：只改这一项
        inner.merge(MAIN, patch(&[("sidebar", ItemState { enabled: Some(true), checked: None, label: Some("隐藏状态栏".into()) })]));
        let changes = inner.take_changes();
        assert_eq!(changes.len(), 1);
        let (id, old, new) = &changes[0];
        assert_eq!(*id, "sidebar");
        assert_eq!(old.as_ref().map(|o| o.label.as_str()), Some("显示状态栏"));
        assert_eq!(new.label, "隐藏状态栏");
        // 带勾的项被单击后忘掉显示的（on_event 做的事）：下一次按记着的状态再设一遍
        inner.shown.remove("appearance-system");
        let changes = inner.take_changes();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].0, "appearance-system");
        assert!(changes[0].1.is_none());
    }
}
