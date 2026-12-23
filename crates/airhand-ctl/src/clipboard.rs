//! 剪贴板的转接口（docs/specs/stream-clipboard.md「主控端改用 Frontend::Desktop，只当转接口」）。
//!
//! airhand 的 `Frontend::Browser` 没有公开「发图片公告」的接口，`Frontend::Desktop` 有：库每
//! [`CLIPBOARD_POLL`](airhand_link::controller::CLIPBOARD_POLL) 调一次 [`ClipboardSync::poll`]，返回图片就公告给被控端；
//! 被控端复制的文字、图片、文件经 `apply`、`apply_files` 交回来。这里实现这个接口，但**不碰系统剪贴板**：
//!
//! - `poll`：只从 [`Outbox`] 取桌面端交过来的图片（[`crate::SessionHandle::set_clipboard_image`]），没有就 `None`。
//!   上游的做法是每 300 毫秒在后台读系统剪贴板，会撞上 macOS 的剪贴板隐私询问，也和我们「在画面上操作时才看」
//!   的做法冲突。同一时刻只留最新的一张：两次 poll 之间复制了两张，只公告后一张；之后又发了文字就把没公告的图片
//!   丢掉，不让旧图片在文字后面公告出去、盖掉更新的文字。
//! - `apply(text)`：变成 [`Event::Clipboard`]（和 Browser 模式时一样清理、限长）。
//! - `apply_files(offer)`：图片公告就取回、按上限解码、由我们重新编码（[`crate::clip_image::sanitize_remote`]），
//!   变成 [`Event::ClipboardImage`]；文件公告（Windows → Mac，第 3 步的另一半）现在直接 `ready()` 丢掉。
//! - 本机复制的**文件不走这里**：`poll` 返回 `Clip::Files` 的话公告就撤不掉，见 [`crate::clip_files`]。
//!
//! **被控端不可信，能连续不断地发**：文字和图片排同一个队（[`Inbox`]），一次只处理一样，等着的只留最新的一样，处理完一样
//! 隔一会儿（[`TEXT_GAP`]、[`IMAGE_GAP`]）才处理下一样。标签没显示时不收图片（[`crate::SessionHandle::set_clipboard_images`]；
//! 文字由界面在写之前判断）；关掉剪贴板共享以后什么都不收。
//!
//! **`ready()` 一定会调，而且只调一次**：图片事件里带着 [`RemoteImage`]，调用方写完本机剪贴板（成功、失败都算）
//! 把它丢掉时才调；取回失败、解码失败、被更新的内容取代、会话结束（事件没人取，跟着队列一起丢掉）时也调；
//! 调用方一直不丢的话，[`READY_TIMEOUT`] 之后照样调。`apply_files` 是库在会话任务里同步调的，里面不阻塞，取回在
//! 会话的运行时上另起任务。

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use airhand_link::controller::{Clip, ClipboardSync};
use airhand_link::files::{RemoteFile, RemoteOffer};
use bytes::Bytes;
use tokio::runtime::Handle;
use tokio::sync::{Notify, watch};
use tokio::time::Instant;

use crate::clip_image::{self, MAX_PNG_BYTES};
use crate::{Event, Ui, clipboard_text};

/// 收到图片公告以后最多等调用方这么久，过了就替它告诉被控端「放好了」（大图在慢网络上取回加写入也该够了）
pub const READY_TIMEOUT: Duration = Duration::from_secs(60);
/// 取回图片时一次读最多等多久（同被控端）
const READ_WAIT: Duration = Duration::from_secs(30);

/// 处理完一段远程的文字，隔这么久才处理下一样。人连着复制两次比这慢；晚到的不丢，只是晚一点写
const TEXT_GAP: Duration = Duration::from_millis(250);
/// 图片同上，从写完本机剪贴板算起。一张最大的图片解码加编码要占满一个核一秒左右，隔开以后对方没法让它一直占着
const IMAGE_GAP: Duration = Duration::from_secs(1);

/// 桌面端交过来、等着公告的本机图片（只留最新的一张）
#[derive(Default)]
pub(crate) struct Outbox(Mutex<Option<Bytes>>);

impl Outbox {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Bytes>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// 本机复制了图片（已经是被控端认的 PNG）。空的、超过上限的不收
    pub(crate) fn put(&self, png: Bytes) -> bool {
        if !(1..=MAX_PNG_BYTES).contains(&png.len()) {
            return false;
        }
        *self.lock() = Some(png);
        true
    }

    /// 之后发了文字、切了观看权限：还没公告的图片不要了
    pub(crate) fn clear(&self) {
        self.lock().take();
    }

    fn take(&self) -> Option<Bytes> {
        self.lock().take()
    }
}

/// 被控端的一个公告（真的是 airhand 的 [`RemoteOffer`]，测试里换成假的）
pub(crate) trait Offer: Send + Sync + 'static {
    /// 是图片公告（不是文件）
    fn is_image(&self) -> bool;
    /// 还是被控端剪贴板里最新的东西
    fn is_current(&self) -> bool;
    /// 告诉被控端放好了
    fn ready(&self);
    /// 取回图片的 PNG（只取一次）；失败为 `None`
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send>>;
    fn runtime(&self) -> Handle;
}

struct Airhand {
    offer: RemoteOffer,
    file: Mutex<Option<RemoteFile>>,
}

impl Offer for Airhand {
    fn is_image(&self) -> bool {
        self.file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }
    fn is_current(&self) -> bool {
        self.offer.is_current()
    }
    fn ready(&self) {
        self.offer.ready();
    }
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send>> {
        let file = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        Box::pin(async move { read_png(file?).await })
    }
    fn runtime(&self) -> Handle {
        self.offer.runtime().clone()
    }
}

/// 把图片整个读回来。大小是对方声称的（库已按协议上限筛过），这里再按我们的上限查一遍
async fn read_png(mut file: RemoteFile) -> Option<Vec<u8>> {
    let len = usize::try_from(file.size()).ok()?;
    if !(1..=MAX_PNG_BYTES).contains(&len) {
        return None;
    }
    let mut data = vec![0; len];
    let mut pos = 0;
    while pos < len {
        match tokio::time::timeout(READ_WAIT, file.read(&mut data[pos..])).await {
            Ok(Ok(n)) if n > 0 => pos += n,
            _ => return None,
        }
    }
    Some(data)
}

/// 只调一次 `ready()`
struct ReadyOnce {
    offer: Arc<dyn Offer>,
    done: watch::Sender<bool>,
}

impl ReadyOnce {
    fn new(offer: Arc<dyn Offer>) -> Arc<Self> {
        Arc::new(Self {
            offer,
            done: watch::Sender::new(false),
        })
    }

    fn fire(&self) {
        if !self.done.send_replace(true) {
            self.offer.ready();
        }
    }

    /// 等到调过了
    async fn fired(&self) {
        let _ = self.done.subscribe().wait_for(|d| *d).await;
    }
}

/// 丢掉时告诉被控端「放好了」
struct ReadyOnDrop(Arc<ReadyOnce>);

impl Drop for ReadyOnDrop {
    fn drop(&mut self) {
        self.0.fire();
    }
}

/// 被控端复制的一样东西
enum Arrival {
    Text(String),
    Image(ReadyOnDrop),
}

/// 被控端复制的东西在这里排队（见模块说明）
#[derive(Default)]
pub(crate) struct Inbox {
    state: Mutex<InboxState>,
    /// 有更新的、不收了：正在取回的图片不用取完
    changed: Notify,
}

#[derive(Default)]
struct InboxState {
    /// 等着处理的，只留最新的一样
    waiting: Option<Arrival>,
    /// 处理的任务在跑（`waiting` 有东西时一定在跑）
    running: bool,
    /// 这之前不处理下一样
    not_before: Option<Instant>,
    /// 收图片（标签正显示着）
    images: bool,
    /// 什么都不收了（关掉了剪贴板共享、会话结束）
    closed: bool,
}

impl Inbox {
    fn lock(&self) -> std::sync::MutexGuard<'_, InboxState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// 标签显示着才收图片。不显示了：等着的、正在取的都不要了，不攒到再显示时写
    pub(crate) fn set_images(&self, on: bool) {
        let dropped = {
            let mut s = self.lock();
            s.images = on;
            match s.waiting {
                Some(Arrival::Image(_)) if !on => s.waiting.take(),
                _ => None,
            }
        };
        drop(dropped);
        self.changed.notify_one();
    }

    /// 以后什么都不收，等着的、正在取的也不要了
    pub(crate) fn close(&self) {
        let dropped = {
            let mut s = self.lock();
            s.closed = true;
            s.waiting.take()
        };
        drop(dropped);
        self.changed.notify_one();
    }

    fn takes_images(&self) -> bool {
        let s = self.lock();
        s.images && !s.closed
    }

    fn put(self: &Arc<Self>, arrival: Arrival, rt: &Handle, ui: &Weak<Ui>) {
        let (dropped, start) = {
            let mut s = self.lock();
            if s.closed || (matches!(arrival, Arrival::Image(_)) && !s.images) {
                (Some(arrival), false)
            } else {
                let start = !std::mem::replace(&mut s.running, true);
                (s.waiting.replace(arrival), start)
            }
        };
        // 锁外丢：丢图片会给被控端发消息
        drop(dropped);
        self.changed.notify_one();
        if start {
            rt.spawn(self.clone().run(ui.clone()));
        }
    }

    /// 一样一样地处理，没有了就结束
    async fn run(self: Arc<Self>, ui: Weak<Ui>) {
        loop {
            let not_before = self.lock().not_before;
            if let Some(t) = not_before {
                tokio::time::sleep_until(t).await;
            }
            let arrival = {
                let mut s = self.lock();
                match s.waiting.take() {
                    Some(a) => a,
                    None => {
                        s.running = false;
                        return;
                    }
                }
            };
            let gap = match arrival {
                Arrival::Text(text) => {
                    if let Some(text) = clipboard_text(&text)
                        && let Some(ui) = ui.upgrade()
                    {
                        let bytes = text.len();
                        ui.push_or_drop(Event::Clipboard(text), bytes);
                    }
                    Some(TEXT_GAP)
                }
                Arrival::Image(guard) => self.image(guard, &ui).await.then_some(IMAGE_GAP),
            };
            if let Some(gap) = gap {
                self.lock().not_before = Some(Instant::now() + gap);
            }
        }
    }

    /// 等到正在处理的图片不用要了
    async fn superseded(&self) {
        loop {
            {
                let s = self.lock();
                if s.waiting.is_some() || s.closed || !s.images {
                    return;
                }
            }
            self.changed.notified().await;
        }
    }

    /// 取回、解码、交出去，等调用方写完。返回解过码没有（没解过的不用隔开）。
    /// 中途 return：guard 跟着丢掉，告诉对方放好了
    async fn image(self: &Arc<Self>, guard: ReadyOnDrop, ui: &Weak<Ui>) -> bool {
        let once = guard.0.clone();
        let offer = &once.offer;
        if !offer.is_current() {
            return false;
        }
        let data = tokio::select! {
            biased;
            () = self.superseded() => return false,
            d = offer.fetch() => d,
        };
        let Some(data) = data else {
            log::info!("剪贴板：取回远程复制的图片失败");
            return false;
        };
        if !offer.is_current() {
            return false;
        }
        // 解码开始以后停不下来，所以一次只解一张
        let cleaned = tokio::task::spawn_blocking(move || clip_image::sanitize_remote(&data)).await;
        let (image, png) = match cleaned {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                log::info!("剪贴板：远程复制的图片不同步：{e}");
                return true;
            }
            Err(_) => return true,
        };
        if !offer.is_current() || !self.takes_images() {
            return true;
        }
        let Some(ui) = ui.upgrade() else { return true };
        let bytes = png.len();
        let event = Event::ClipboardImage(RemoteImage {
            width: image.width,
            height: image.height,
            png: Bytes::from(png),
            inbox: Some(self.clone()),
            _ready: Some(guard),
        });
        // 排不下、关了：事件连同 guard 一起丢掉
        ui.push_or_drop(event, bytes);
        drop(ui);
        once.fired().await;
        true
    }
}

/// 被控端复制的一张图片（[`Event::ClipboardImage`]）：已按上限解码、由我们重新编码成 8 位 RGBA 的 PNG。
/// **写完本机剪贴板（成功、失败都算）以后把它丢掉**：丢掉时才告诉被控端放好了
pub struct RemoteImage {
    pub width: u32,
    pub height: u32,
    png: Bytes,
    /// 测试造的没有
    inbox: Option<Arc<Inbox>>,
    _ready: Option<ReadyOnDrop>,
}

impl RemoteImage {
    /// 我们重新编码的 PNG
    pub fn png(&self) -> &Bytes {
        &self.png
    }

    /// 现在还要不要写进本机剪贴板：交出来以后标签可能不显示了、剪贴板共享可能关掉了。写之前再问一次
    pub fn wanted(&self) -> bool {
        self.inbox.as_ref().is_none_or(|i| i.takes_images())
    }

    /// 不连着任何公告的图片，给调用方的测试用（丢掉时什么都不做）
    #[doc(hidden)]
    pub fn detached(width: u32, height: u32, png: Bytes) -> Self {
        Self {
            width,
            height,
            png,
            inbox: None,
            _ready: None,
        }
    }
}

impl std::fmt::Debug for RemoteImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteImage")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// 交给 airhand 的 [`ClipboardSync`]
pub(crate) struct Bridge {
    outbox: Arc<Outbox>,
    inbox: Arc<Inbox>,
    /// 事件队列。弱引用：库的会话结束、把 `Ui` 丢掉以后，还在取图片的任务不拖住 [`crate::Session::recv`] 的结束
    ui: Weak<Ui>,
    /// 见 [`READY_TIMEOUT`]（测试里改短）
    ready_timeout: Duration,
}

impl Bridge {
    pub(crate) fn new(outbox: Arc<Outbox>, inbox: Arc<Inbox>, ui: Weak<Ui>) -> Self {
        Self {
            outbox,
            inbox,
            ui,
            ready_timeout: READY_TIMEOUT,
        }
    }

    /// 被控端的公告（`apply_files` 的实体，测试直接喂假的公告）
    pub(crate) fn incoming(&self, offer: Arc<dyn Offer>) {
        if !offer.is_image() {
            // 文件：第 3 步的另一半才接（docs/specs/stream-clipboard.md），现在告诉对方放好了，不放进本机剪贴板
            log::debug!("剪贴板：被控端复制了文件，暂不支持，已忽略");
            offer.ready();
            return;
        }
        if !self.inbox.takes_images() {
            log::debug!("剪贴板：标签未显示，丢弃远程复制的图片");
            offer.ready();
            return;
        }
        let rt = offer.runtime();
        let once = ReadyOnce::new(offer);
        {
            let once = once.clone();
            let wait = self.ready_timeout;
            // 调过了就结束：对方连着发很多个时不攒着等到时
            rt.spawn(async move {
                let _ = tokio::time::timeout(wait, once.fired()).await;
                once.fire();
            });
        }
        self.inbox
            .put(Arrival::Image(ReadyOnDrop(once)), &rt, &self.ui);
    }
}

impl ClipboardSync for Bridge {
    fn reset(&mut self) {
        self.outbox.clear();
    }

    fn poll(&mut self) -> Option<Clip> {
        // pixel_hash 只给上游自己的客户端抑制回声用，库不看
        self.outbox
            .take()
            .map(|png| Clip::Image { png, pixel_hash: 0 })
    }

    fn apply(&self, text: String) {
        // 库在会话任务里调，一定有运行时
        if let Ok(rt) = Handle::try_current() {
            self.inbox.put(Arrival::Text(text), &rt, &self.ui);
        }
    }

    fn apply_files(&self, offer: RemoteOffer) {
        let file = offer.image();
        self.incoming(Arc::new(Airhand {
            offer,
            file: Mutex::new(file),
        }));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};

    use tokio::sync::mpsc;

    use super::*;
    use crate::clip_image::{Rgba, encode};

    struct FakeOffer {
        image: bool,
        current: AtomicBool,
        ready: AtomicU32,
        data: Mutex<Option<Vec<u8>>>,
        /// 取回要等多久
        delay: Duration,
    }

    impl FakeOffer {
        fn new(image: bool, data: Option<Vec<u8>>) -> Arc<Self> {
            Arc::new(Self {
                image,
                current: AtomicBool::new(true),
                ready: AtomicU32::new(0),
                data: Mutex::new(data),
                delay: Duration::ZERO,
            })
        }
        fn readies(&self) -> u32 {
            self.ready.load(Ordering::SeqCst)
        }
        async fn wait_ready(&self) {
            tokio::time::timeout(Duration::from_secs(10), async {
                while self.readies() == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
        }
    }

    impl Offer for FakeOffer {
        fn is_image(&self) -> bool {
            self.image
        }
        fn is_current(&self) -> bool {
            self.current.load(Ordering::SeqCst)
        }
        fn ready(&self) {
            self.ready.fetch_add(1, Ordering::SeqCst);
        }
        fn fetch(&self) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send>> {
            let data = self.data.lock().unwrap().take();
            let delay = self.delay;
            Box::pin(async move {
                tokio::time::sleep(delay).await;
                data
            })
        }
        fn runtime(&self) -> Handle {
            Handle::current()
        }
    }

    fn ui() -> (Arc<Ui>, mpsc::UnboundedReceiver<crate::Item>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Arc::new(Ui {
                tx,
                queued: Arc::new(AtomicUsize::new(0)),
            }),
            rx,
        )
    }

    /// 标签显示着的转接口
    fn shown(ui: &Arc<Ui>) -> Bridge {
        let bridge = Bridge::new(Arc::default(), Arc::default(), Arc::downgrade(ui));
        bridge.inbox.set_images(true);
        bridge
    }

    fn png(w: u32, h: u32) -> Vec<u8> {
        encode(&Rgba {
            width: w,
            height: h,
            pixels: vec![200; (w * h * 4) as usize],
        })
        .unwrap()
    }

    async fn next(rx: &mut mpsc::UnboundedReceiver<crate::Item>) -> Event {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .event
            .unwrap()
    }

    /// 等后台任务跑完（取回、解码在别的任务和阻塞线程上）
    async fn settle() {
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn poll_gives_latest_image_once_and_text_drops_pending() {
        let outbox = Arc::new(Outbox::default());
        let mut bridge = Bridge::new(outbox.clone(), Arc::default(), Weak::new());
        assert_eq!(bridge.poll(), None);
        assert!(outbox.put(Bytes::from_static(b"one")));
        assert!(outbox.put(Bytes::from_static(b"two")));
        // 两次 poll 之间放了两张：只公告后一张，取过就没了
        assert_eq!(
            bridge.poll(),
            Some(Clip::Image {
                png: Bytes::from_static(b"two"),
                pixel_hash: 0
            })
        );
        assert_eq!(bridge.poll(), None);
        // 之后发了文字（SessionHandle::set_clipboard 会清掉）：没公告的图片不再公告
        outbox.put(Bytes::from_static(b"three"));
        outbox.clear();
        assert_eq!(bridge.poll(), None);
        // 切观看权限
        outbox.put(Bytes::from_static(b"four"));
        bridge.reset();
        assert_eq!(bridge.poll(), None);
        // 空的、超限的不收
        assert!(!outbox.put(Bytes::new()));
        assert!(!outbox.put(Bytes::from(vec![0; MAX_PNG_BYTES + 1])));
        assert_eq!(bridge.poll(), None);
    }

    #[tokio::test]
    async fn remote_text_still_becomes_clipboard_event() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        bridge.apply("a\r\nb".into());
        let Event::Clipboard(t) = next(&mut rx).await else {
            panic!()
        };
        assert_eq!(t, "a\nb");
    }

    /// 文件公告：马上 ready，不出事件
    #[tokio::test]
    async fn file_offer_is_readied_and_dropped() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let offer = FakeOffer::new(false, None);
        bridge.incoming(offer.clone());
        assert_eq!(offer.readies(), 1);
        settle().await;
        assert!(rx.try_recv().is_err());
    }

    /// 图片：事件交出去时还没 ready，事件丢掉（写完本机剪贴板）才 ready，只一次
    #[tokio::test]
    async fn image_is_readied_after_the_event_is_handled() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let offer = FakeOffer::new(true, Some(png(3, 2)));
        bridge.incoming(offer.clone());
        let Event::ClipboardImage(img) = next(&mut rx).await else {
            panic!()
        };
        assert_eq!((img.width, img.height), (3, 2));
        // 交出去的是我们重新编码的、被控端认的 PNG
        let back = clip_image::decode_remote(img.png()).unwrap();
        assert_eq!(back.pixels, vec![200; 24]);
        assert_eq!(offer.readies(), 0);
        drop(img);
        assert_eq!(offer.readies(), 1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(offer.readies(), 1);
    }

    /// 取回失败、格式不对、超限、被新内容取代：不出事件，但一定 ready
    #[tokio::test]
    async fn failures_still_ready() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let failed = FakeOffer::new(true, None);
        let bad = FakeOffer::new(true, Some(b"not a png".to_vec()));
        let rgb = {
            let mut out = Vec::new();
            let mut e = png::Encoder::new(&mut out, 1, 1);
            e.set_color(png::ColorType::Rgb);
            let mut w = e.write_header().unwrap();
            w.write_image_data(&[1, 2, 3]).unwrap();
            w.finish().unwrap();
            FakeOffer::new(true, Some(out))
        };
        let huge = {
            // 头里说 20000 像素高：超过单边上限
            let mut out = Vec::new();
            let mut e = png::Encoder::new(&mut out, 1, 20_000);
            e.set_color(png::ColorType::Rgba);
            let mut w = e.write_header().unwrap();
            w.write_image_data(&vec![0; 80_000]).unwrap();
            w.finish().unwrap();
            FakeOffer::new(true, Some(out))
        };
        let stale = FakeOffer::new(true, Some(png(1, 1)));
        stale.current.store(false, Ordering::SeqCst);
        // 一张一张来：等着的只留最新一张，一起发的话中间几张不会去取
        for o in [&failed, &bad, &rgb, &huge, &stale] {
            bridge.incoming(o.clone());
            o.wait_ready().await;
        }
        settle().await;
        assert!(rx.try_recv().is_err());
        for o in [&failed, &bad, &rgb, &huge, &stale] {
            assert_eq!(o.readies(), 1);
        }
    }

    /// 会话结束（事件队列关了、Ui 没了）：一定 ready
    #[tokio::test]
    async fn session_end_still_readies() {
        let (ui, rx) = ui();
        let bridge = shown(&ui);
        // 队列关了：推不进去，事件连同 guard 丢掉
        drop(rx);
        let a = FakeOffer::new(true, Some(png(2, 2)));
        bridge.incoming(a.clone());
        settle().await;
        assert_eq!(a.readies(), 1);
        // Ui 本身没了
        drop(ui);
        let b = FakeOffer::new(true, Some(png(2, 2)));
        bridge.incoming(b.clone());
        settle().await;
        assert_eq!(b.readies(), 1);
        // 事件取出来了但没人处理就丢了（会话收尾时队列里剩下的）
        let (ui, mut rx) = self::ui();
        let bridge = shown(&ui);
        let c = FakeOffer::new(true, Some(png(2, 2)));
        bridge.incoming(c.clone());
        let e = next(&mut rx).await;
        assert_eq!(c.readies(), 0);
        drop(e);
        drop(rx);
        assert_eq!(c.readies(), 1);
    }

    /// 调用方一直拿着不丢：超时后照样 ready，之后丢掉也不再调第二次
    #[tokio::test]
    async fn ready_times_out() {
        let (ui, mut rx) = ui();
        let mut bridge = shown(&ui);
        bridge.ready_timeout = Duration::from_millis(300);
        let offer = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(offer.clone());
        let held = next(&mut rx).await;
        assert_eq!(offer.readies(), 0);
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(offer.readies(), 1);
        drop(held);
        assert_eq!(offer.readies(), 1);
    }

    async fn image(rx: &mut mpsc::UnboundedReceiver<crate::Item>) -> RemoteImage {
        match next(rx).await {
            Event::ClipboardImage(i) => i,
            e => panic!("{e:?}"),
        }
    }

    /// 连着来很多张：一次只处理一张，等着的只留最新的，被取代的马上 ready、不去取；下一张至少隔 IMAGE_GAP
    #[tokio::test]
    async fn a_burst_of_images_is_handled_one_at_a_time() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let first = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(first.clone());
        let held = image(&mut rx).await;
        let more: Vec<_> = (2..=20)
            .map(|w| FakeOffer::new(true, Some(png(w, 1))))
            .collect();
        for o in &more {
            bridge.incoming(o.clone());
        }
        let (last, dropped) = more.split_last().unwrap();
        for o in dropped {
            assert_eq!(o.readies(), 1);
            assert!(o.data.lock().unwrap().is_some(), "被取代的不该去取");
        }
        // 前一张还没写完：不处理下一张
        settle().await;
        assert!(rx.try_recv().is_err());
        assert!(last.data.lock().unwrap().is_some());
        let written = Instant::now();
        drop(held);
        assert_eq!(first.readies(), 1);
        let img = image(&mut rx).await;
        assert!(written.elapsed() >= IMAGE_GAP);
        assert_eq!(img.width, 20);
        drop(img);
        assert_eq!(last.readies(), 1);
    }

    /// 正在取的图片被更新的取代：不等它取完（对方可以一直拖着）
    #[tokio::test]
    async fn a_newer_copy_stops_the_fetch_in_progress() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let mut slow = FakeOffer::new(true, Some(png(1, 1)));
        Arc::get_mut(&mut slow).unwrap().delay = Duration::from_secs(3600);
        bridge.incoming(slow.clone());
        settle().await;
        assert_eq!(slow.readies(), 0);
        bridge.apply("新的".into());
        assert!(matches!(next(&mut rx).await, Event::Clipboard(t) if t == "新的"));
        assert_eq!(slow.readies(), 1);
    }

    /// 文字也只留最新的，两段之间至少隔 TEXT_GAP；最后一段一定送到
    #[tokio::test]
    async fn a_burst_of_text_is_throttled() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let begin = Instant::now();
        bridge.apply("0".into());
        assert!(matches!(next(&mut rx).await, Event::Clipboard(t) if t == "0"));
        for i in 1..=100 {
            bridge.apply(i.to_string());
        }
        assert!(matches!(next(&mut rx).await, Event::Clipboard(t) if t == "100"));
        assert!(begin.elapsed() >= TEXT_GAP);
        settle().await;
        assert!(rx.try_recv().is_err());
    }

    /// 标签没显示：马上 ready，不取、不留着等显示了再写；文字不受影响（由界面判断）
    #[tokio::test]
    async fn images_are_dropped_while_the_tab_is_hidden() {
        let (ui, mut rx) = ui();
        let bridge = Bridge::new(Arc::default(), Arc::default(), Arc::downgrade(&ui));
        let a = FakeOffer::new(true, Some(png(1, 1)));
        // 还没说过显示着：不收
        bridge.incoming(a.clone());
        assert_eq!(a.readies(), 1);
        assert!(a.data.lock().unwrap().is_some());
        bridge.apply("文字".into());
        assert!(matches!(next(&mut rx).await, Event::Clipboard(_)));

        // 取的途中切走
        bridge.inbox.set_images(true);
        let mut b = FakeOffer::new(true, Some(png(1, 1)));
        Arc::get_mut(&mut b).unwrap().delay = Duration::from_secs(3600);
        bridge.incoming(b.clone());
        settle().await;
        bridge.inbox.set_images(false);
        settle().await;
        assert_eq!(b.readies(), 1);

        // 交出去以后切走：写之前问得出来；切回来不会补写
        bridge.inbox.set_images(true);
        let c = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(c.clone());
        let img = image(&mut rx).await;
        assert!(img.wanted());
        bridge.inbox.set_images(false);
        assert!(!img.wanted());
        drop(img);
        bridge.inbox.set_images(true);
        settle().await;
        assert!(rx.try_recv().is_err());
    }

    /// 关掉剪贴板共享：正在处理的停下，之后的文字、图片都不收
    #[tokio::test]
    async fn nothing_arrives_after_close() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let a = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(a.clone());
        let held = image(&mut rx).await;
        let b = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(b.clone());
        bridge.inbox.close();
        assert_eq!(b.readies(), 1);
        assert!(!held.wanted());
        drop(held);
        let c = FakeOffer::new(true, Some(png(1, 1)));
        bridge.incoming(c.clone());
        bridge.apply("文字".into());
        assert_eq!(c.readies(), 1);
        tokio::time::sleep(IMAGE_GAP + Duration::from_millis(200)).await;
        assert!(rx.try_recv().is_err());
    }

    /// 图片算进事件队列的上限；排不下的丢掉、照样 ready，不结束会话，也不多占额度
    #[tokio::test]
    async fn images_count_towards_the_queue_limit() {
        let (ui, mut rx) = ui();
        let bridge = shown(&ui);
        let a = FakeOffer::new(true, Some(png(4, 4)));
        bridge.incoming(a.clone());
        let item = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let Ok(Event::ClipboardImage(img)) = item.event else {
            panic!()
        };
        assert_eq!(item.bytes, img.png().len());
        assert_eq!(ui.queued.load(Ordering::SeqCst), item.bytes);
        ui.queued.store(crate::MAX_QUEUED_BYTES, Ordering::SeqCst);
        drop(img);
        let b = FakeOffer::new(true, Some(png(4, 4)));
        bridge.incoming(b.clone());
        b.wait_ready().await;
        assert!(rx.try_recv().is_err());
        assert_eq!(ui.queued.load(Ordering::SeqCst), crate::MAX_QUEUED_BYTES);
    }

    #[test]
    fn debug_has_no_image() {
        let once = ReadyOnce::new(FakeOffer::new(true, None));
        let img = RemoteImage {
            width: 1,
            height: 2,
            png: Bytes::from_static(b"secret"),
            inbox: None,
            _ready: Some(ReadyOnDrop(once)),
        };
        assert!(!format!("{img:?}").contains("secret"));
    }
}
