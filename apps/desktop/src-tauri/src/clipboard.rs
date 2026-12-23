//! 本机剪贴板，远程桌面和 Windows 共享剪贴板用（docs/specs/remote-desktop.md「剪贴板」、docs/specs/stream-clipboard.md）。
//!
//! 网页里的 `navigator.clipboard.readText()` 在 WKWebView 中会先弹一个「粘贴」小按钮，不是用户操作引起的读取
//! 可能直接被拒绝；远程桌面每次回到画面都要读一次，所以桌面端由应用自己读写系统剪贴板（Mac 是 NSPasteboard），
//! 前端经 `SshBackend.clipboard` 调这里（docs/handbook/pitfalls.md）。
//!
//! 新版 macOS 的剪贴板隐私：应用不经用户操作读取通用剪贴板时，系统可能弹窗询问（「询问」状态下每次读都问，
//! 用户可以在系统设置中改成始终允许）。所以记下上次读取时剪贴板的变更计数（changeCount，不碰内容），
//! 没变就直接给上次的结果，不再读；自己写进去的文字、图片也记下，读回来时不用再问系统。
//!
//! **文件**（只有高性能模式用，[`clipboard_read`]，而且远程计算机能粘贴文件时才认，由界面说）：剪贴板里有本机文件的 URL
//! 就按文件（[`pick`]），不看同时有的文件名文字和图标图片。不认文件时当作没有文件，照旧按文字、图片。同一次复制可能先按
//! 「不认」读过、后来按「认」读（连上以后稍晚才知道对方能不能），反过来也有（重新连接以后），所以三份缓存（文字、图片、文件）
//! 各记各的：一种读法不把结果写进另一种读法要看的缓存。路径留在 Rust 里（[`cached_files`]），界面只拿到个数和凭据，再用 `stream_set_clipboard_files` 让后台公告给某一路
//! 高性能连接。路径和文件名不进日志，记录只写有几项。
//!
//! **图片**（同上）：
//! - 同一次复制里有纯文本就按文字，只有图片才按图片（[`pick`]）。
//! - 本机的 `public.png` 用 Rust 的 `png` 库解；只有 `public.tiff` 时请系统（NSBitmapImageRep）先转成 PNG——本机剪贴板
//!   是可信的一方。都统一转成被控端认的 8 位 RGBA PNG（airhand-ctl 的 `clip_image`），超过上限的不发、告诉界面。
//!   转换在阻塞线程上做，不卡主线程。
//! - 图片留在 Rust 里（[`cached_image`]），不经网页：界面只拿到「文字 / 图片（宽高）/ 没有」的描述和一个凭据
//!   （变更计数），再用 `stream_set_clipboard_image` 让后台把缓存里的图片发给某一路高性能连接。
//! - 远程来的图片（[`write_remote_image`]）是 airhand-ctl 解码后重新编码的 PNG，不把对方的字节交给系统解析；
//!   写进去以后记下变更计数，读回来时告诉界面「这是远程来的」，不再发回去。
//!
//! 剪贴板的内容不进日志、不拼进报错。

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use airhand_ctl::{Bytes, RemoteImage};
use airhand_ctl::clip_image::{self, ImageError, Rgba};
use serde::Serialize;
use tauri::AppHandle;

/// 读到的文字最多多少字节（UTF-8），超了当作没有文字。和远程桌面内核的剪贴板上限一样大
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// 本机剪贴板里的图片数据（PNG、TIFF 原样）最多拷出来这么多字节，再大直接当作过大，不拷。
/// 未压缩的 TIFF 大约是 RGBA 像素数据的一到两倍（16 位色时），比转换后的上限（64 MiB 像素）宽一些
const MAX_RAW_IMAGE_BYTES: usize = 160 * 1024 * 1024;

/// 一次最多认多少个文件（airhand 的公告也最多这么多项，`airhand_proto::files::MAX_OFFER`）
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MAX_FILES: usize = 10_000;
/// 核对文件还在不在最多等多久：文件在断开的网络磁盘上时，系统可能很久不回答
const FILES_WAIT: Duration = Duration::from_secs(5);

/// 超过上限的文字当作没有
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn within_limit(utf8_len: usize) -> bool {
    utf8_len <= MAX_TEXT_BYTES
}

/// 同一次复制里有什么时按什么处理
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum Pick {
    Files,
    Text,
    Image,
    Nothing,
}

/// 认文件（`accept_files`，远程计算机能粘贴文件）时有文件就按文件（在访达里复制文件时，剪贴板里同时有文件名文字和图标图片），
/// 不认时当作没有文件；有纯文本就按文字（从表格、文稿里复制一段内容时，
/// 附带的图片只是它的样子）；只有图片才按图片（docs/specs/stream-clipboard.md，实测后可以调，只改这里）
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn pick(accept_files: bool, has_files: bool, has_text: bool, has_image: bool) -> Pick {
    match (accept_files && has_files, has_text, has_image) {
        (true, _, _) => Pick::Files,
        (false, true, _) => Pick::Text,
        (false, false, true) => Pick::Image,
        (false, false, false) => Pick::Nothing,
    }
}

/// 上次读取或写入时剪贴板的文字。内容可能是用户复制的密码，不实现 Debug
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

// ---------------------------------------------------------------- 图片的缓存（任何线程都能看）

/// 某个变更计数时剪贴板里的图片
#[derive(Clone)]
enum ImageState {
    /// 没有图片（有文字，或者什么都没有）
    None,
    /// 已转成被控端认的 PNG
    Ready { png: Bytes, width: u32, height: u32 },
    /// 超过上限；知道尺寸时带上
    TooLarge { size: Option<(u32, u32)> },
    /// 有图片但转换失败（格式不认识、数据坏了）
    Unreadable,
}

#[derive(Clone)]
struct CachedImage {
    count: isize,
    state: ImageState,
    /// 是我们写进去的远程图片
    remote: bool,
}

static IMAGE: Mutex<Option<CachedImage>> = Mutex::new(None);
/// 读剪贴板（带图片）一次只做一个：转换要一会儿，同时来的第二次等第一次转完，直接用缓存
static READ: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn image_cache() -> MutexGuard<'static, Option<CachedImage>> {
    IMAGE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn cached_for(count: isize) -> Option<CachedImage> {
    image_cache().as_ref().filter(|c| c.count == count).cloned()
}

/// 记下某个变更计数时的图片。变更计数只增不减：比缓存里旧的不记——转换要一会儿，转换期间远程的图片可能已经写进来了，
/// 旧的结果盖掉它的话，读回来就认不出那是远程来的，会把它发回去
fn set_cached(c: CachedImage) {
    let mut cache = image_cache();
    if cache.as_ref().is_none_or(|old| old.count <= c.count) {
        *cache = Some(c);
    }
}

/// 剪贴板现在是文件：以前那次复制的图片用不着了，不再占着内存。同一个变更计数的留着（不认文件时按它读过，之后可能还要）。
/// 只在主线程上、拿着 [`READ`] 时调：没有正在转换的旧图片，清掉不会让它晚到以后盖掉新的
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn forget_older_image(count: isize) {
    let mut cache = image_cache();
    if cache.as_ref().is_some_and(|c| c.count < count) {
        *cache = None;
    }
}

/// 界面给的凭据（变更计数）还对得上缓存、是本机复制的、转好了的图片：交给高性能连接发往远程。
/// 返回 PNG 和尺寸；剪贴板已经变了（凭据过时）、是远程来的、过大、读不了时为 None
pub fn cached_image(token: i64) -> Option<(Bytes, u32, u32)> {
    let c = image_cache().clone()?;
    if c.count as i64 != token || c.remote {
        return None;
    }
    match c.state {
        ImageState::Ready { png, width, height } => Some((png, width, height)),
        _ => None,
    }
}

// ---------------------------------------------------------------- 文件的缓存

/// 某个变更计数时剪贴板里的文件。路径是使用者的隐私，不实现 Debug
#[derive(Clone)]
struct CachedFiles {
    count: isize,
    /// 核对过的本机路径；空的表示这个变更计数时没有（能用的）文件
    paths: Vec<PathBuf>,
    /// 是我们写进去的远程文件（Windows → Mac 还没做，现在一直是 false）：不再公告回去
    remote: bool,
}

static FILES: Mutex<Option<CachedFiles>> = Mutex::new(None);

fn files_cache() -> MutexGuard<'static, Option<CachedFiles>> {
    FILES.lock().unwrap_or_else(PoisonError::into_inner)
}

fn files_for(count: isize) -> Option<CachedFiles> {
    files_cache().as_ref().filter(|c| c.count == count).cloned()
}

/// 同 [`set_cached`]：比缓存里旧的不记
fn set_files(c: CachedFiles) {
    let mut cache = files_cache();
    if cache.as_ref().is_none_or(|old| old.count <= c.count) {
        *cache = Some(c);
    }
}

/// 界面给的凭据（变更计数）还对得上缓存、是本机复制的文件：公告给高性能连接。剪贴板已经变了、是远程来的时为 None
pub fn cached_files(token: i64) -> Option<Vec<PathBuf>> {
    let c = files_cache().clone()?;
    (c.count as i64 == token && !c.remote && !c.paths.is_empty()).then_some(c.paths)
}

// ---------------------------------------------------------------- 给界面的描述

/// 读本机剪贴板的结果（界面的 `LocalClip`）：`{"kind":"text","token":…,"text":…}`、`{"kind":"image","image":{…}}`、
/// `{"kind":"files","files":{…}}`、`{"kind":"none","token":…}`。`token` 是变更计数：同一次复制按「不认文件」「认文件」各读一次时，
/// 界面靠它知道是同一份内容
#[derive(Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LocalClip {
    Text { token: i64, text: String },
    Image { image: ImageInfo },
    Files { files: FilesInfo },
    None { token: i64 },
}

/// 界面的 `LocalClipFiles`：不含路径和文件名
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilesInfo {
    /// 凭据（变更计数）：stream_set_clipboard_files 带上它，后台按它认缓存里的路径
    pub token: i64,
    /// 选中了几项（文件夹算一项）
    pub count: usize,
    /// 是远程复制过来、我们写进去的
    pub from_remote: bool,
}

/// 缓存里的文件换成给界面的描述；没有文件时为 None
fn describe_files(c: &CachedFiles) -> Option<FilesInfo> {
    (!c.paths.is_empty()).then_some(FilesInfo { token: c.count as i64, count: c.paths.len(), from_remote: c.remote })
}

/// 界面的 `LocalClipImage`
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageInfo {
    /// 凭据（变更计数）：stream_set_clipboard_image 带上它，后台按它认缓存里的图片
    pub token: i64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 是远程复制过来、我们写进去的
    pub from_remote: bool,
    pub status: ImageStatus,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ImageStatus {
    Ready,
    TooLarge,
    Unreadable,
}

/// 缓存里的图片换成给界面的描述；没有图片时为 None
fn describe(c: &CachedImage) -> Option<ImageInfo> {
    let (size, status) = match &c.state {
        ImageState::None => return None,
        ImageState::Ready { width, height, .. } => (Some((*width, *height)), ImageStatus::Ready),
        ImageState::TooLarge { size } => (*size, ImageStatus::TooLarge),
        ImageState::Unreadable => (None, ImageStatus::Unreadable),
    };
    Some(ImageInfo {
        token: c.count as i64,
        width: size.map(|s| s.0),
        height: size.map(|s| s.1),
        from_remote: c.remote,
        status,
    })
}

// ---------------------------------------------------------------- 图片的转换（阻塞线程上）

/// 从本机剪贴板拷出来、还没转换的图片
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum RawImage {
    Png(Vec<u8>),
    Tiff(Vec<u8>),
    /// 数据超过 [`MAX_RAW_IMAGE_BYTES`]，没拷
    TooLarge,
}

/// 转成被控端认的 PNG
fn convert(raw: RawImage) -> ImageState {
    let decoded = match raw {
        RawImage::Png(data) => clip_image::decode_local(&data),
        RawImage::Tiff(data) => platform::tiff_to_png(&data).and_then(|png| clip_image::decode_local(&png)),
        RawImage::TooLarge => Err(ImageError::TooLarge),
    };
    from_decoded(decoded)
}

fn from_decoded(decoded: Result<Rgba, ImageError>) -> ImageState {
    let image = match decoded {
        Ok(i) => i,
        Err(ImageError::TooLarge) => return ImageState::TooLarge { size: None },
        Err(ImageError::Invalid) => return ImageState::Unreadable,
    };
    let (width, height) = (image.width, image.height);
    match clip_image::encode(&image) {
        Ok(png) => ImageState::Ready { png: Bytes::from(png), width, height },
        Err(ImageError::TooLarge) => ImageState::TooLarge { size: Some((width, height)) },
        Err(ImageError::Invalid) => ImageState::Unreadable,
    }
}

// ---------------------------------------------------------------- 命令

/// 读本机剪贴板里的文字；没有文字（或超过 8 MiB、系统不让读）时返回 None
///
/// `reason`：界面是在什么时机来读的（`packages/ui/src/core/rdp/clipboard-watch.ts`），只用来写运行记录。
/// 界面在窗口在前台期间每秒来看一次，所以只在剪贴板真的变了（重新读了内容）时记一条：是哪个时机发现的、
/// 有没有文字。不记内容和长度。排查「复制了却没同步」时靠它知道断在哪一环
#[tauri::command]
pub async fn clipboard_read_text(app: AppHandle, reason: Option<String>) -> Result<Option<String>, String> {
    let label = reason_label(reason.as_deref());
    match on_main_thread(&app, platform::read_text).await {
        Ok(read) => {
            if read.fresh {
                let found = if read.text.is_some() { "有文字" } else { "没有文字（或系统不让读）" };
                log::info!("剪贴板：本机剪贴板变了（{label}时发现），{found}");
            }
            Ok(read.text)
        }
        Err(e) => {
            log_read_failure(reason.as_deref(), label, &e);
            Err(e)
        }
    }
}

/// 读本机剪贴板：文字，或者图片、文件的描述（高性能模式用，图片数据和文件路径留在后台）。`reason` 同 [`clipboard_read_text`]。
/// 剪贴板变了才去读内容；图片转换好以后缓存起来，同一个变更计数不再转。
/// `files`：要不要认文件（远程计算机能粘贴文件时才认）；不给时不认
#[tauri::command]
pub async fn clipboard_read(app: AppHandle, reason: Option<String>, files: Option<bool>) -> Result<LocalClip, String> {
    let label = reason_label(reason.as_deref());
    let accept_files = files.unwrap_or(false);
    let _one = READ.lock().await;
    read_clip(accept_files, label, || on_main_thread(&app, move || platform::snapshot(accept_files)))
        .await
        .inspect_err(|e| log_read_failure(reason.as_deref(), label, e))
}

/// [`clipboard_read`] 去掉系统剪贴板的部分：`read` 取一份现状。拿着 [`READ`] 时调
async fn read_clip<F: Future<Output = Result<Snapshot, String>>>(accept_files: bool, label: &str, read: impl Fn() -> F) -> Result<LocalClip, String> {
    let mut snap = read().await?;
    if !snap.file_urls.is_empty() {
        let (count, urls) = (snap.count, std::mem::take(&mut snap.file_urls));
        let checking = tokio::task::spawn_blocking(move || urls.iter().filter_map(|u| platform::local_file(u)).collect::<Vec<_>>());
        let paths = match tokio::time::timeout(FILES_WAIT, checking).await {
            Ok(r) => r.unwrap_or_default(),
            Err(_) => {
                log::info!("剪贴板：核对本机复制的文件超时，不按文件同步");
                Vec::new()
            }
        };
        let found = paths.len();
        set_files(CachedFiles { count, paths, remote: false });
        if found > 0 {
            log::info!("剪贴板：本机剪贴板变了（{label}时发现），有文件（{found} 项）");
        } else {
            // 都不是能用的本机文件：再看文字和图片（这个变更计数的文件已经查过，不会再走到这里）
            snap = read().await?;
        }
    }
    if accept_files
        && let Some(files) = files_for(snap.count).as_ref().and_then(describe_files)
    {
        return Ok(LocalClip::Files { files });
    }
    if let Some(text) = snap.text {
        if snap.fresh {
            log::info!("剪贴板：本机剪贴板变了（{label}时发现），有文字");
        }
        return Ok(LocalClip::Text { token: snap.count as i64, text });
    }
    if let Some(raw) = snap.raw {
        let state = tokio::task::spawn_blocking(move || convert(raw)).await.unwrap_or(ImageState::Unreadable);
        let what = match &state {
            ImageState::Ready { width, height, .. } => format!("有图片（{width} × {height}）"),
            ImageState::TooLarge { size: Some((w, h)) } => format!("有图片（{w} × {h}），超过上限，不同步"),
            ImageState::TooLarge { size: None } => "有图片，超过上限，不同步".to_string(),
            ImageState::Unreadable => "有图片，但无法读取".to_string(),
            ImageState::None => "没有文字和图片".to_string(),
        };
        log::info!("剪贴板：本机剪贴板变了（{label}时发现），{what}");
        set_cached(CachedImage { count: snap.count, state, remote: false });
    } else if snap.fresh && cached_for(snap.count).is_some_and(|c| matches!(c.state, ImageState::None)) {
        log::info!("剪贴板：本机剪贴板变了（{label}时发现），没有文字和图片（或系统不让读）");
    }
    Ok(match cached_for(snap.count).as_ref().and_then(describe) {
        Some(image) => LocalClip::Image { image },
        None => LocalClip::None { token: snap.count as i64 },
    })
}

fn log_read_failure(reason: Option<&str>, label: &str, e: &str) {
    // 定时和操作时的读取很频繁，失败了不逐条记
    if !matches!(reason, Some("poll" | "input")) {
        log::warn!("剪贴板：读本机剪贴板失败（{label}）：{e}");
    }
}

/// 一次读取文字的结果
struct Read {
    text: Option<String>,
    /// 剪贴板自上次读取后变过，这次重新读了内容；没变、沿用上次结果时为 false
    fresh: bool,
}

/// 一次读取（带图片）的结果
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Snapshot {
    count: isize,
    fresh: bool,
    text: Option<String>,
    /// 这个变更计数的图片还没转换过：拷出来的原始数据
    raw: Option<RawImage>,
    /// 这个变更计数的文件还没核对过：剪贴板里的文件 URL 原样。不为空时没有去读文字和图片
    file_urls: Vec<String>,
}

/// 界面给的读取时机换成记录里的说法。界面给的是不可信输入：只认约定的几个值，别的一律写成「读取」，不照抄
fn reason_label(reason: Option<&str>) -> &'static str {
    match reason {
        Some("mount") => "打开画面",
        Some("focus") => "画面得到焦点",
        Some("window") => "窗口回到前台",
        Some("input") => "在画面上操作",
        Some("poll") => "定时查看",
        _ => "读取",
    }
}

/// 把文字写进本机剪贴板，替换原来的内容。不限长：Windows 那边的文字远程桌面内核已经限过
#[tauri::command]
pub async fn clipboard_write_text(app: AppHandle, text: String) -> Result<(), String> {
    let result = on_main_thread(&app, move || platform::write_text(text)).await;
    match &result {
        Ok(()) => log::info!("剪贴板：远程复制的文字已写进本机剪贴板"),
        Err(e) => log::warn!("剪贴板：写进本机剪贴板失败：{e}"),
    }
    result
}

/// 把远程复制的图片写进本机剪贴板，替换原来的内容。`png` 必须是 airhand-ctl 重新编码过的（不是对方原样的字节）。
/// 写好以后记下变更计数：之后读到的还是它，就告诉界面是远程来的。
/// 动手写之前再看一次还要不要（标签切走了、共享关掉了就不写）。返回写成了没有
pub async fn write_remote_image(app: &AppHandle, image: &RemoteImage) -> bool {
    let (width, height) = (image.width, image.height);
    if !image.wanted() {
        log::info!("剪贴板：标签未显示或共享已关闭，远程复制的图片（{width} × {height}）不写进本机剪贴板");
        return false;
    }
    let png = image.png().clone();
    match on_main_thread(app, move || platform::write_png(png, width, height)).await {
        Ok(()) => {
            log::info!("剪贴板：远程复制的图片（{width} × {height}）已写进本机剪贴板");
            true
        }
        Err(e) => {
            log::warn!("剪贴板：远程复制的图片写进本机剪贴板失败：{e}");
            false
        }
    }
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
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG,
        NSPasteboardTypeString, NSPasteboardTypeTIFF,
    };
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSString, NSURL};

    use super::{
        Bytes, CachedFiles, CachedImage, ImageError, ImageState, Last, MAX_FILES, MAX_RAW_IMAGE_BYTES, PathBuf, Pick, RawImage, Read, Snapshot,
        cached_for, files_for, forget_older_image, pick, set_cached, set_files, within_limit,
    };

    const NOT_MAIN: &str = "无法访问剪贴板：只能在主线程访问";

    thread_local! {
        /// 只在主线程上读写（read_text、write_text 都先确认在主线程）
        static LAST: RefCell<Option<Last>> = const { RefCell::new(None) };
    }

    /// 文字：变更计数没变就用上次的
    fn text_of(board: &NSPasteboard, count: isize) -> (Option<String>, bool) {
        if let Some(same) = LAST.with_borrow(|last| last.as_ref().and_then(|l| l.reuse(count))) {
            return (same, false);
        }
        // SAFETY: AppKit 导出的常量，进程运行期间一直有效
        let kind = unsafe { NSPasteboardTypeString };
        // 新版 macOS 在这一步可能弹窗问用户；不让读时得到的是 None
        let text = board.stringForType(kind).filter(|s| within_limit(s.len())).map(|s| s.to_string());
        // 读的过程中剪贴板又变了的话，计数对不上，下次会重新读
        LAST.set(Some(Last { count, text: text.clone() }));
        (text, true)
    }

    pub fn read_text() -> Result<Read, String> {
        MainThreadMarker::new().ok_or(NOT_MAIN)?;
        Ok(autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            let count = board.changeCount();
            let (text, fresh) = text_of(&board, count);
            Read { text, fresh }
        }))
    }

    /// 剪贴板里的文件 URL，原样（可能是 `file:///.file/id=…` 这种引用）。没有这种类型时不读内容
    fn file_urls(board: &NSPasteboard) -> Vec<String> {
        // SAFETY: 同 text_of
        let kind = unsafe { NSPasteboardTypeFileURL };
        if board.availableTypeFromArray(&NSArray::from_slice(&[kind])).is_none() {
            return Vec::new();
        }
        let Some(items) = board.pasteboardItems() else { return Vec::new() };
        items.iter().filter_map(|i| i.stringForType(kind)).map(|s| s.to_string()).take(MAX_FILES).collect()
    }

    /// 文件 URL 换成本机路径：只认本机的（没有主机名，或是 localhost）、还在的文件或文件夹。
    /// 要问文件系统，在阻塞线程上调（NSURL 不限主线程）
    pub fn local_file(url: &str) -> Option<PathBuf> {
        autoreleasepool(|_| {
            let url = NSURL::URLWithString(&NSString::from_str(url))?;
            if !url.isFileURL() || url.host().is_some_and(|h| !matches!(h.to_string().as_str(), "" | "localhost")) {
                return None;
            }
            // 引用形式的先换成普通路径，不然文件名会是 id=…
            let path = url.filePathURL()?.to_file_path()?;
            let meta = std::fs::metadata(&path).ok()?;
            (meta.is_file() || meta.is_dir()).then_some(path)
        })
    }

    /// 还没核对过的文件的 URL；没有文件时是文字，或者这个变更计数还没转换过的图片的原始数据（PNG 优先，没有再要 TIFF）
    pub fn snapshot(accept_files: bool) -> Result<Snapshot, String> {
        MainThreadMarker::new().ok_or(NOT_MAIN)?;
        Ok(snapshot_of(&NSPasteboard::generalPasteboard(), accept_files))
    }

    /// 不认文件时完全不看文件：不查有没有，也不碰文件的缓存（之后按「认文件」读同一次复制时要能重新判断）
    pub fn snapshot_of(board: &NSPasteboard, accept_files: bool) -> Snapshot {
        autoreleasepool(|_| {
            let count = board.changeCount();
            let mut snap = Snapshot { count, fresh: false, text: None, raw: None, file_urls: Vec::new() };
            let urls = match files_for(count) {
                _ if !accept_files => Vec::new(),
                Some(c) if !c.paths.is_empty() => return snap,
                Some(_) => Vec::new(),
                None => file_urls(board),
            };
            let has_files = !urls.is_empty();
            // 有文件时不去读文字（那只是文件名）
            let (text, fresh) = if has_files { (None, false) } else { text_of(board, count) };
            snap.fresh = fresh;
            if !has_files {
                if accept_files {
                    set_files(CachedFiles { count, paths: Vec::new(), remote: false });
                }
                if cached_for(count).is_some() && text.is_none() {
                    return snap;
                }
            }
            // SAFETY: 同上
            let (png_type, tiff_type) = unsafe { (NSPasteboardTypePNG, NSPasteboardTypeTIFF) };
            // 有文件、文字时不去拷图片数据（判断只看有没有这种类型，不读内容）
            let has_image = !has_files && text.is_none() && board.availableTypeFromArray(&NSArray::from_slice(&[png_type, tiff_type])).is_some();
            match pick(accept_files, has_files, text.is_some(), has_image) {
                Pick::Files => {
                    snap.file_urls = urls;
                    // 不把这个变更计数记成「没有图片」：文件都用不了、或者下次不认文件时，还要再看图片
                    forget_older_image(count);
                }
                Pick::Text => snap.text = text,
                Pick::Nothing => set_cached(CachedImage { count, state: ImageState::None, remote: false }),
                Pick::Image => {
                    let raw = match board.dataForType(png_type) {
                        Some(d) => copy(&d, RawImage::Png),
                        None => match board.dataForType(tiff_type) {
                            Some(d) => copy(&d, RawImage::Tiff),
                            None => None,
                        },
                    };
                    match raw {
                        Some(r) => snap.raw = Some(r),
                        // 类型在、数据拿不到（系统不让读，或提供数据的程序没给）
                        None => set_cached(CachedImage { count, state: ImageState::Unreadable, remote: false }),
                    }
                }
            }
            snap
        })
    }

    fn copy(data: &NSData, kind: fn(Vec<u8>) -> RawImage) -> Option<RawImage> {
        if data.is_empty() {
            return None;
        }
        Some(if data.len() > MAX_RAW_IMAGE_BYTES { RawImage::TooLarge } else { kind(data.to_vec()) })
    }

    /// 本机剪贴板里的 TIFF 请系统转成 PNG（可信的一方；阻塞线程上调，NSBitmapImageRep 不限主线程）。
    /// 先看尺寸，超过上限的不转
    pub fn tiff_to_png(tiff: &[u8]) -> Result<Vec<u8>, ImageError> {
        autoreleasepool(|_| {
            let data = NSData::with_bytes(tiff);
            let rep = NSBitmapImageRep::imageRepWithData(&data).ok_or(ImageError::Invalid)?;
            let (w, h) = (rep.pixelsWide(), rep.pixelsHigh());
            let (Ok(w), Ok(h)) = (u32::try_from(w), u32::try_from(h)) else { return Err(ImageError::Invalid) };
            airhand_ctl::clip_image::rgba_len(w, h).ok_or(ImageError::TooLarge)?;
            let props: objc2::rc::Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
            // SAFETY: 属性字典是空的，类型符合
            let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }.ok_or(ImageError::Invalid)?;
            Ok(png.to_vec())
        })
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
            set_files(CachedFiles { count, paths: Vec::new(), remote: false });
            Ok(())
        })
    }

    /// 写进我们自己编的 PNG（`public.png`）
    pub fn write_png(png: Bytes, width: u32, height: u32) -> Result<(), String> {
        MainThreadMarker::new().ok_or(NOT_MAIN)?;
        autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            // SAFETY: 同 read_text
            let kind = unsafe { NSPasteboardTypePNG };
            if !board.setData_forType(Some(&NSData::with_bytes(&png)), kind) {
                LAST.set(None);
                return Err("写入剪贴板失败".to_string());
            }
            let count = board.changeCount();
            LAST.set(Some(Last { count, text: None }));
            set_files(CachedFiles { count, paths: Vec::new(), remote: false });
            set_cached(CachedImage { count, state: ImageState::Ready { png, width, height }, remote: true });
            Ok(())
        })
    }
}

/// Windows、Linux 以后再做（Windows 打算走系统的剪贴板接口）
#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{Bytes, ImageError};

    const UNSUPPORTED: &str = "当前系统暂不支持直接读写剪贴板";

    pub fn read_text() -> Result<super::Read, String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn snapshot(_accept_files: bool) -> Result<super::Snapshot, String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn local_file(_url: &str) -> Option<std::path::PathBuf> {
        None
    }

    pub fn tiff_to_png(_tiff: &[u8]) -> Result<Vec<u8>, ImageError> {
        Err(ImageError::Invalid)
    }

    pub fn write_text(_text: String) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn write_png(_png: Bytes, _width: u32, _height: u32) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(test)]
mod tests {
    // 不碰系统的通用剪贴板（所有者正在用）：只测纯逻辑，或者用自己新建的、名字唯一的剪贴板
    use super::*;

    /// 用到 IMAGE、FILES 这两份全局缓存的测试一次只跑一个
    static CACHES: Mutex<()> = Mutex::new(());

    fn own_caches() -> MutexGuard<'static, ()> {
        let guard = CACHES.lock().unwrap_or_else(PoisonError::into_inner);
        *image_cache() = None;
        *files_cache() = None;
        guard
    }

    #[test]
    fn read_reason_is_never_echoed_into_the_log() {
        assert_eq!(reason_label(Some("input")), "在画面上操作");
        assert_eq!(reason_label(Some("window")), "窗口回到前台");
        assert_eq!(reason_label(None), "读取");
        // 界面给的值不可信：不认识的不照抄进记录
        assert_eq!(reason_label(Some("x\n[伪造的一行记录]")), "读取");
    }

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

    #[test]
    fn files_win_over_text_and_text_over_image() {
        // 在访达里复制文件：同时有文件名文字和图标图片
        assert_eq!(pick(true, true, true, true), Pick::Files);
        assert_eq!(pick(true, true, false, false), Pick::Files);
        // 远程计算机不能粘贴文件：同一次复制照旧按文件名文字，没有文字时按图标图片
        assert_eq!(pick(false, true, true, true), Pick::Text);
        assert_eq!(pick(false, true, false, true), Pick::Image);
        assert_eq!(pick(false, true, false, false), Pick::Nothing);
        // 没有文件时两种一样
        for accept in [true, false] {
            assert_eq!(pick(accept, false, true, true), Pick::Text);
            assert_eq!(pick(accept, false, true, false), Pick::Text);
            assert_eq!(pick(accept, false, false, true), Pick::Image);
            assert_eq!(pick(accept, false, false, false), Pick::Nothing);
        }
    }

    /// 同一次复制（变更计数没变）先按「不认文件」读、能力到了再按「认文件」读，以及反过来：每次都按当时的读法重新判断。
    /// 用名字唯一的新剪贴板，不碰通用剪贴板
    #[cfg(target_os = "macos")]
    #[tokio::test]
    // 全局缓存的锁要拿到测完；单线程运行时，没有别的任务等它
    #[allow(clippy::await_holding_lock)]
    async fn same_copy_is_judged_again_when_the_ability_changes() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeString};
        use objc2_foundation::{NSData, NSString};
        let _own = own_caches();
        let dir = std::env::temp_dir().join(format!("evershell-clip-again-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        let board = NSPasteboard::pasteboardWithUniqueName();
        // SAFETY: AppKit 导出的常量
        let (url_type, text_type, png_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypeString, NSPasteboardTypePNG) };
        let icon = png_of(png::ColorType::Rgba, 1, 1, &[1, 2, 3, 4]);
        let copy = |url: &str, name: Option<&str>| {
            board.clearContents();
            assert!(board.setString_forType(&NSString::from_str(url), url_type));
            if let Some(name) = name {
                assert!(board.setString_forType(&NSString::from_str(name), text_type));
            }
            assert!(board.setData_forType(Some(&NSData::with_bytes(&icon)), png_type));
            board.changeCount() as i64
        };
        let read = async |accept: bool| read_clip(accept, "测试", || std::future::ready(Ok(platform::snapshot_of(&board, accept)))).await.unwrap();
        let url = format!("file://{}", file.display());

        // 访达里复制一个文件：文件 URL、文件名文字、图标都有
        let token = copy(&url, Some("a.txt"));
        let name = LocalClip::Text { token, text: "a.txt".into() };
        let files = LocalClip::Files { files: FilesInfo { token, count: 1, from_remote: false } };
        assert!(read(false).await == name);
        assert!(cached_files(token).is_none(), "不认文件时不记路径");
        assert!(read(true).await == files);
        assert_eq!(cached_files(token), Some(vec![file.clone()]));
        assert!(read(true).await == files);
        // 重新连接后还不知道对方能不能：又按文字
        assert!(read(false).await == name);
        assert!(read(true).await == files);

        // 没有文件名文字、只有图标的：先认文件再不认，图片照样读得到
        let token = copy(&url, None);
        assert!(matches!(read(true).await, LocalClip::Files { .. }));
        let LocalClip::Image { image } = read(false).await else { panic!("应当按图片") };
        assert_eq!((image.token, image.status), (token, ImageStatus::Ready));
        assert!(cached_image(token).is_some());
        assert!(matches!(read(true).await, LocalClip::Files { .. }));

        // 认文件、但文件已经不在：按文字、图片
        copy(&format!("file://{}/missing", dir.display()), None);
        assert!(matches!(read(true).await, LocalClip::Image { .. }));
        let token = copy(&format!("file://{}/missing", dir.display()), Some("missing"));
        assert!(read(true).await == LocalClip::Text { token, text: "missing".into() });

        board.clearContents();
        let token = board.changeCount() as i64;
        assert!(read(true).await == LocalClip::None { token });
        assert!(read(false).await == LocalClip::None { token });
        // SAFETY: NSPasteboard 的方法，没有参数和返回值；绑定里没有这一个
        let () = unsafe { objc2::msg_send![&*board, releaseGlobally] };
        let _ = std::fs::remove_dir_all(&dir);
        *image_cache() = None;
        *files_cache() = None;
    }

    /// 只在 Mac 上：文件 URL 换成路径（不碰剪贴板，只用 NSURL 和临时目录）
    #[cfg(target_os = "macos")]
    #[test]
    fn only_existing_local_files_count() {
        use objc2_foundation::{NSString, NSURL};
        let dir = std::env::temp_dir().join(format!("evershell-clip-files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 临时目录的路径里有符号链接（/var → /private/var），先展开再比
        let root = dir.canonicalize().unwrap();
        let file = root.join("报告 1%.txt");
        std::fs::write(&file, b"x").unwrap();
        let plain = NSURL::fileURLWithPath(&NSString::from_str(file.to_str().unwrap()));
        let text = |u: &NSURL| u.absoluteString().unwrap().to_string();
        let real = |u: &str| platform::local_file(u).map(|p| p.canonicalize().unwrap());
        assert_eq!(real(&text(&plain)), Some(file.clone()));
        // 引用形式：换回真正的文件名
        let reference = text(&plain.fileReferenceURL().unwrap());
        assert!(reference.contains("/.file/id="), "{reference}");
        assert_eq!(real(&reference), Some(file.clone()));
        // 文件夹、写明本机的
        assert_eq!(real(&format!("file://{}", root.display())), Some(root.clone()));
        assert_eq!(real(&format!("file://localhost{}", root.display())), Some(root.clone()));
        // 别的机器上的、网址、不存在的、不是文件也不是文件夹的、写坏的
        assert_eq!(platform::local_file(&format!("file://nas.lan{}", root.display())), None);
        assert_eq!(platform::local_file("https://example.com/a.txt"), None);
        assert_eq!(platform::local_file(&format!("file://{}/missing", root.display())), None);
        assert_eq!(platform::local_file("file:///dev/null"), None);
        assert_eq!(platform::local_file(""), None);
        std::fs::remove_file(&file).unwrap();
        assert_eq!(platform::local_file(&reference), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 凭据对得上、本机复制的才公告；给界面的描述里没有路径
    #[test]
    fn cached_files_check_token_and_origin() {
        let _own = own_caches();
        let paths = vec![PathBuf::from("/tmp/私密.txt"), PathBuf::from("/tmp/b")];
        set_files(CachedFiles { count: 11, paths: paths.clone(), remote: false });
        assert_eq!(cached_files(11), Some(paths.clone()));
        assert_eq!(cached_files(10), None);
        let shown = serde_json::to_value(LocalClip::Files { files: describe_files(&files_for(11).unwrap()).unwrap() }).unwrap();
        assert_eq!(shown, serde_json::json!({"kind":"files","files":{"token":11,"count":2,"fromRemote":false}}));
        // 远程来的不发回去
        set_files(CachedFiles { count: 12, paths, remote: true });
        assert_eq!(cached_files(12), None);
        assert!(describe_files(&files_for(12).unwrap()).unwrap().from_remote);
        // 换成了别的内容：旧凭据作废；晚到的旧结果不盖掉新的
        set_files(CachedFiles { count: 13, paths: Vec::new(), remote: false });
        set_files(CachedFiles { count: 12, paths: vec![PathBuf::from("/tmp/a")], remote: false });
        assert_eq!((cached_files(12), cached_files(13)), (None, None));
        assert!(describe_files(&files_for(13).unwrap()).is_none());
        *files_cache() = None;
    }

    fn png_of(color: png::ColorType, w: u32, h: u32, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, w, h);
        e.set_color(color);
        let mut wr = e.write_header().unwrap();
        wr.write_image_data(data).unwrap();
        wr.finish().unwrap();
        out
    }

    /// 本机的 PNG（任何颜色类型）转成被控端认的 RGBA8 PNG
    #[test]
    fn local_png_becomes_rgba8() {
        let rgb = png_of(png::ColorType::Rgb, 2, 1, &[1, 2, 3, 4, 5, 6]);
        let ImageState::Ready { png, width, height } = convert(RawImage::Png(rgb)) else { panic!() };
        assert_eq!((width, height), (2, 1));
        let back = clip_image::decode_remote(&png).unwrap();
        assert_eq!(back.pixels, vec![1, 2, 3, 255, 4, 5, 6, 255]);
    }

    #[test]
    fn oversized_and_broken_images() {
        assert!(matches!(convert(RawImage::TooLarge), ImageState::TooLarge { size: None }));
        assert!(matches!(convert(RawImage::Png(b"junk".to_vec())), ImageState::Unreadable));
        // 头里的尺寸超过单边上限
        let tall = png_of(png::ColorType::Grayscale, 1, 20_000, &vec![0; 20_000]);
        assert!(matches!(convert(RawImage::Png(tall)), ImageState::TooLarge { .. }));
        // 编码以后超过 32 MiB：在 from_decoded 里判断（随机像素压不下去）
        let (w, h) = (3000u32, 3000u32);
        let mut x: u32 = 1;
        let pixels: Vec<u8> = (0..w * h * 4)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                x as u8
            })
            .collect();
        let state = from_decoded(Ok(Rgba { width: w, height: h, pixels }));
        assert!(matches!(state, ImageState::TooLarge { size: Some((3000, 3000)) }));
    }

    /// 只在 Mac 上：系统把 TIFF 转成 PNG（不碰剪贴板，只用 NSBitmapImageRep 编解码内存里的数据）
    #[cfg(target_os = "macos")]
    #[test]
    fn tiff_converts_via_system() {
        use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey};
        use objc2_foundation::{NSData, NSDictionary};
        // 用系统把一张 PNG 转成 TIFF，再走 TIFF 的路径
        let src = png_of(png::ColorType::Rgba, 3, 2, &[9; 24]);
        let tiff = objc2::rc::autoreleasepool(|_| {
            let rep = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(&src)).unwrap();
            let props: objc2::rc::Retained<NSDictionary<NSBitmapImageRepPropertyKey, objc2::runtime::AnyObject>> = NSDictionary::new();
            unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::TIFF, &props) }.unwrap().to_vec()
        });
        let ImageState::Ready { png, width, height } = convert(RawImage::Tiff(tiff)) else { panic!() };
        assert_eq!((width, height), (3, 2));
        assert_eq!(clip_image::decode_remote(&png).unwrap().pixels, vec![9; 24]);
        assert!(matches!(convert(RawImage::Tiff(b"junk".to_vec())), ImageState::Unreadable));
    }

    /// 凭据对得上、本机复制、转好了才发；远程来的不发回去
    #[test]
    fn cached_image_checks_token_and_origin() {
        let _own = own_caches();
        let png = Bytes::from_static(b"png");
        let ready = ImageState::Ready { png: png.clone(), width: 1, height: 1 };
        set_cached(CachedImage { count: 41, state: ready.clone(), remote: false });
        assert_eq!(cached_image(41), Some((png.clone(), 1, 1)));
        assert_eq!(cached_image(40), None);
        set_cached(CachedImage { count: 41, state: ready, remote: true });
        assert_eq!(cached_image(41), None);
        set_cached(CachedImage { count: 42, state: ImageState::TooLarge { size: None }, remote: false });
        assert_eq!(cached_image(42), None);
        // 远程图片写进来以后，旧的转换结果才回来：不盖掉
        set_cached(CachedImage { count: 50, state: ImageState::Ready { png: png.clone(), width: 1, height: 1 }, remote: true });
        set_cached(CachedImage { count: 49, state: ImageState::Ready { png, width: 1, height: 1 }, remote: false });
        assert!(cached_for(50).is_some_and(|c| c.remote));
        assert!(cached_for(49).is_none());
        *image_cache() = None;
    }

    #[test]
    fn describes_images_for_the_ui() {
        let c = CachedImage { count: 5, state: ImageState::TooLarge { size: Some((20_000, 10)) }, remote: false };
        assert_eq!(
            serde_json::to_value(LocalClip::Image { image: describe(&c).unwrap() }).unwrap(),
            serde_json::json!({"kind":"image","image":{"token":5,"width":20000,"height":10,"fromRemote":false,"status":"tooLarge"}})
        );
        assert!(describe(&CachedImage { count: 1, state: ImageState::None, remote: false }).is_none());
        assert_eq!(serde_json::to_value(LocalClip::None { token: 6 }).unwrap(), serde_json::json!({"kind":"none","token":6}));
        assert_eq!(
            serde_json::to_value(LocalClip::Text { token: 7, text: "a".into() }).unwrap(),
            serde_json::json!({"kind":"text","token":7,"text":"a"})
        );
    }
}
