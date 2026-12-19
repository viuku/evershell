//! 控制端发给被控端的命令队列（有界），建在 [`crate::queue`] 上（和被控端的 `Outbox` 一样）。
//!
//! * 只关心最新值的画质设置不排队：它占一个槽位，只留最新的一个，写任务**先发它**，再按顺序发排着队的
//!   输入和其它命令。Ping、画面确认不在这里：它们是控制数据报（见 `super::session::Feedback`），不排在输入后面；
//! * 连续的绝对移动只留最后一个，连续的相对移动加起来；移动只和紧挨着的移动合并，
//!   不会越过点击、按键（松开按键不会被合并掉）。手柄也一样：同一个手柄连续几个按钮没变的状态只留最后一个；
//! * 排着的输入太旧了（网络卡了一阵子，[`INPUT_MAX_AGE`]），或者队列满了：丢掉排着的输入、
//!   补发一个"释放所有按键"（丢掉的里面可能有松开按键），会话照常继续——不在网络恢复时把一串过时的远程操作补发出去，
//!   也不因为网络卡了一下就断开重连。真正失联由会话的超时处理。
//!   丢掉输入之后还是放不下（例如排满了不能丢的命令）才算会话失败（[`Sender::failed`]）。
//!   手柄不一样：它的状态只在变了的时候发，按着不动的被放回原位之后就没人再告诉被控端了，所以另外记着、补上（见 [`Pads`]）。
//!
//! 这里只管得了还在队列里的输入：断网时往 QUIC 里写不会阻塞，写出去的输入进了 QUIC 的发送缓冲，
//! 网络恢复后照样发出去。所以输入还带着排进队列的时刻（[`ControllerMsg::Input`] 的 `t`），
//! 被控端丢掉晚到太久的（见 `airhand_proto::session` 的"过时的输入"）。
use crate::Problem;
use crate::clock::now_us;
use crate::queue::{Item, Limit, Mail, Mailbox};
use crate::transport::Frames;
use airhand_proto::{
    framing,
    session::{ControllerMsg, INPUT_MAX_AGE, InputEvent, MAX_GAMEPADS},
};
use bytes::Bytes;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::warn;

const LIMIT: Limit = Limit {
    messages: 128,
    bytes: 2 * 1024 * 1024,
};

/// 排队的东西是什么
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    /// 其它输入（点击、按键、文字……）
    Input,
    /// 只有绝对移动：只留最后一个
    Move,
    /// 只有相对移动：加起来
    Delta,
    /// 只有第几个手柄、按着哪些按钮的状态：按钮一样的只留最后一个（只是摇杆、扳机动了）
    Pad(u8, u16),
    /// 可靠的整笔标注，只有收回控制权时才丢弃。
    Annotation,
    /// 不是输入的命令（切换显示器、请求关键帧、剪贴板……）：不会过时，不丢
    Command,
}

impl Kind {
    fn is_input(self) -> bool {
        !matches!(self, Kind::Command | Kind::Annotation)
    }
}

/// 排着的一条命令的来历（合并、丢掉过时的输入时用）
struct Meta {
    kind: Kind,
    /// 相对移动的总量（合并时用）
    delta: (i32, i32),
    at: Instant,
    /// 输入里的 `t`（合并相对移动时用最早的那一个）
    t: u64,
    /// 这条输入拔掉了哪几个手柄（第 `i` 位是第 `i` 个）：丢掉它时要另外告诉被控端（见 [`drop_input`]）
    removed: u8,
}

/// 按着的手柄隔这么久再告诉被控端一次（见 [`Pads`]）：网络卡过之后，最多这么久被控端就又知道它按着了
pub(super) const PAD_REFRESH: Duration = Duration::from_millis(500);

/// 界面最近说的每个手柄现在的样子（`InputEvent::Gamepad`；没有、拔掉了的是 `None`）。
///
/// 手柄的状态只在变了的时候发。被控端把手柄放回原位之后——这里丢掉了排着的输入，或者被控端丢掉了晚到的输入，
/// 两种都换成了"释放所有按键"——按着不动的扳机、按钮、推到头的摇杆就再也没人告诉它了（赛车游戏的油门）。所以：
///
/// * 这里丢掉输入时，补的"释放所有按键"后面跟着丢掉的"拔掉了"和每个手柄现在的样子（[`drop_input`]），一条消息；
/// * 被控端丢掉的这里不知道：不在原位的手柄每 [`PAD_REFRESH`] 再说一次（[`Sender::refresh_pads`]）。
///   在原位的不说：被控端放回原位本来就是原位；同一个控制端的另一个会话连着同一台被控端、正在用这几个手柄时
///   （被控端的手柄按控制端算，几个会话共用），不在用的这个会话也不会每隔一会儿把它们拉回原位——界面不再把手柄交给
///   一个会话之前，先让它把手柄放回原位（控制台的 `GamepadHub.release`、手机上的 `Gamepads`）。
///
/// 界面的"释放所有按键"同样把这里记着的放回原位（被控端也是这么做的），之后界面再说现在的样子。
#[derive(Default)]
struct Pads([Option<InputEvent>; MAX_GAMEPADS as usize]);

impl Pads {
    /// 界面发了这些输入
    fn saw(&mut self, events: &[InputEvent]) {
        for e in events {
            match *e {
                InputEvent::Gamepad { pad, .. } if pad < MAX_GAMEPADS => {
                    self.0[pad as usize] = Some(e.clone());
                }
                InputEvent::GamepadRemoved { pad } if pad < MAX_GAMEPADS => {
                    self.0[pad as usize] = None
                }
                InputEvent::ReleaseAll => {
                    for (pad, s) in (0..).zip(&mut self.0) {
                        if s.is_some() {
                            *s = Some(at_rest(pad));
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// 不在原位的手柄（[`Sender::refresh_pads`] 再说一次的）
    fn held(&self) -> impl Iterator<Item = &InputEvent> {
        self.0
            .iter()
            .zip(0..)
            .filter_map(|(s, pad)| s.as_ref().filter(|s| **s != at_rest(pad)))
    }
}

/// 第 `pad` 个手柄在原位：什么也没按，摇杆在正中
fn at_rest(pad: u8) -> InputEvent {
    InputEvent::Gamepad {
        pad,
        buttons: 0,
        left_trigger: 0,
        right_trigger: 0,
        left_x: 0,
        left_y: 0,
        right_x: 0,
        right_y: 0,
    }
}

/// 这批输入拔掉了哪几个手柄（[`Meta::removed`]）
fn removed_pads(events: &[InputEvent]) -> u8 {
    events.iter().fold(0, |r, e| match *e {
        InputEvent::GamepadRemoved { pad } if pad < MAX_GAMEPADS => r | (1 << pad),
        _ => r,
    })
}

/// 只留最新值的槽位：画质设置
const SETTINGS: usize = 0;
const SLOTS: usize = 1;

struct Shared {
    mail: Mailbox<Meta>,
    /// 排满了不能丢的命令：会话失败
    failed: AtomicBool,
    view_only: AtomicBool,
    resume_requested: AtomicBool,
    /// 界面说的每个手柄现在的样子。排进 `mail` 时才记（拿着它的锁，[`Sender::queue`]），所以总是队列里最后说的；
    /// 和 `mail` 一起锁时先锁 `mail`
    pads: Mutex<Pads>,
}

#[derive(Clone)]
pub(super) struct Sender(Arc<Shared>);
pub(super) struct Receiver(Arc<Shared>);

pub(super) fn channel() -> (Sender, Receiver) {
    let shared = Arc::new(Shared {
        mail: Mailbox::new(SLOTS),
        failed: AtomicBool::new(false),
        view_only: AtomicBool::new(false),
        resume_requested: AtomicBool::new(false),
        pads: Mutex::default(),
    });
    (Sender(shared.clone()), Receiver(shared))
}

/// 编码（明文，带长度前缀）；写任务加密时在后面追加认证标签，这里先留好位置
fn encode(msg: &ControllerMsg) -> Result<Bytes, Problem> {
    let bytes = framing::encode_with_spare(msg, airhand_proto::handshake::SEAL_OVERHEAD);
    if msg.lane() != airhand_proto::SessionLane::Control
        || bytes.len() - framing::PREFIX + airhand_proto::handshake::SEAL_OVERHEAD
            > airhand_proto::MAX_CONTROL_MSG
    {
        return Err(Problem::failed(
            "controller message exceeds its lane budget",
        ));
    }
    Ok(Bytes::from(bytes))
}

/// 一批输入，`t` 是现在（界面的输入都从这里进来）
pub(super) fn input(events: Vec<InputEvent>) -> ControllerMsg {
    ControllerMsg::Input {
        t: now_us(),
        events,
    }
}

fn delta_msg(t: u64, (dx, dy): (i32, i32)) -> ControllerMsg {
    ControllerMsg::Input {
        t,
        events: vec![InputEvent::MouseDelta { dx, dy }],
    }
}

/// 丢掉排着的输入，补一个"释放所有按键"排在最前面。返回丢掉了几条（没有可丢的就什么也不做）。
///
/// 被控端释放所有按键时把手柄也放回原位，所以同一条消息里接着补上手柄（见 [`Pads`]）：先是丢掉的输入里拔掉的手柄
/// （不说的话被控端会一直插着它），再是每个手柄现在的样子（之后又插上的手柄也在里面）。这条消息也是输入，
/// 它也丢掉的话（网络还没好）下一条照样补上：拔掉的记在它的 [`Meta::removed`] 里
fn drop_input(m: &mut Mail<Meta>, pads: &Mutex<Pads>) -> usize {
    let removed = m
        .items()
        .filter(|i| i.meta.kind.is_input())
        .fold(0, |r, i| r | i.meta.removed);
    let dropped = m.retain(|i| !i.meta.kind.is_input());
    if dropped > 0 {
        let mut events = vec![InputEvent::ReleaseAll];
        events.extend(
            (0..MAX_GAMEPADS)
                .filter(|pad| removed & (1 << pad) != 0)
                .map(|pad| InputEvent::GamepadRemoved { pad }),
        );
        events.extend(pads.lock().unwrap().0.iter().flatten().cloned());
        // 现在的时刻：被控端不会把它当成过时的输入
        let t = now_us();
        let release = encode(&ControllerMsg::Input { t, events })
            .expect("releasing keys and at most every gamepad fits the control lane");
        m.push_front(
            release,
            Meta {
                kind: Kind::Input,
                delta: (0, 0),
                at: Instant::now(),
                t,
                removed,
            },
        );
    }
    dropped
}

// CBOR 的固定开销按上限估计，给消息外层和 AEAD 标签留空间。
const INPUT_BUDGET: usize = airhand_proto::MAX_CONTROL_MSG - 128;
fn input_cost(event: &InputEvent) -> usize {
    64 + match event {
        InputEvent::Text { text } => text.len(),
        InputEvent::Key { code, .. } => code.len(),
        _ => 0,
    }
}

impl Sender {
    /// 进入仅观看后，对方不能单方面恢复本机的输入、剪贴板等。只有本机明确请求过才接受授权。
    pub fn set_view_only(&self, on: bool) -> bool {
        let mut m = self.0.mail.lock();
        let requested = self.0.resume_requested.swap(false, Ordering::Relaxed);
        let on = on || (self.view_only() && !requested);
        self.0.view_only.store(on, Ordering::Relaxed);
        if on {
            m.retain(|i| i.meta.kind == Kind::Command);
            *self.0.pads.lock().unwrap() = Pads::default();
        }
        on
    }

    pub fn view_only(&self) -> bool {
        self.0.view_only.load(Ordering::Relaxed)
    }

    pub fn send(&self, msg: ControllerMsg) -> Result<(), Problem> {
        let ControllerMsg::Input { t, mut events } = msg else {
            return self.send_one(msg);
        };
        InputEvent::coalesce(&mut events);
        if events.is_empty() {
            return Ok(());
        }
        if events.iter().map(input_cost).sum::<usize>() <= INPUT_BUDGET {
            return self.send_one(ControllerMsg::Input { t, events });
        }
        let mut batch = Vec::new();
        let mut size = 0;
        let mut push = |event: InputEvent| -> Result<(), Problem> {
            let cost = input_cost(&event);
            if cost > INPUT_BUDGET {
                return Err(Problem::failed(
                    "input event exceeds the control lane budget",
                ));
            }
            if size + cost > INPUT_BUDGET {
                self.send_one(ControllerMsg::Input {
                    t,
                    events: std::mem::take(&mut batch),
                })?;
                size = 0;
            }
            size += cost;
            batch.push(event);
            Ok(())
        };
        for event in events {
            match event {
                InputEvent::Text { text } if text.len() + 64 > INPUT_BUDGET => {
                    let mut rest = text.as_str();
                    while !rest.is_empty() {
                        let mut end = rest.len().min(INPUT_BUDGET - 64);
                        while !rest.is_char_boundary(end) {
                            end -= 1;
                        }
                        push(InputEvent::Text {
                            text: rest[..end].to_owned(),
                        })?;
                        rest = &rest[end..];
                    }
                }
                event => push(event)?,
            }
        }
        if !batch.is_empty() {
            self.send_one(ControllerMsg::Input { t, events: batch })?;
        }
        Ok(())
    }

    /// 队列失败了（排满了不能丢的命令）
    pub fn failed(&self) -> bool {
        self.0.failed.load(Ordering::Relaxed)
    }

    /// 不在原位的手柄再告诉被控端一次（见 [`Pads`]）。会话每 [`PAD_REFRESH`] 调用一次。
    /// 一个手柄一条：和排着的、同一个手柄按钮一样的状态合并，网络卡着的时候不会越积越多。
    ///
    /// 读记着的样子和排进队列在同一把锁里：记着的总是队列里最后说的（[`Sender::queue`] 排进去时才记），
    /// 这里排的就是最新的。分开的话，界面刚松开的扳机可能排在这里读到的"按着"前面，被控端就一直按着了
    /// （松开的手柄不会再说）
    pub fn refresh_pads(&self) -> Result<(), Problem> {
        let mail = &self.0.mail;
        let mut m = mail.lock();
        let held: Vec<InputEvent> = self.0.pads.lock().unwrap().held().cloned().collect();
        let mut result = Ok(());
        for e in held {
            let msg = input(vec![e]);
            result = encode(&msg).and_then(|bytes| self.queue(&mut m, &msg, bytes));
            if result.is_err() {
                break;
            }
        }
        drop(m);
        mail.wake();
        result
    }

    fn send_one(&self, msg: ControllerMsg) -> Result<(), Problem> {
        // 编码不拿着锁
        let bytes = encode(&msg)?;
        let mail = &self.0.mail;
        let mut m = mail.lock();
        let result = self.queue(&mut m, &msg, bytes);
        drop(m);
        mail.wake();
        result
    }

    /// 把编好的 `msg` 排进队列（拿着队列的锁）。界面说的手柄的样子在这时记下（[`Pads`]）：和队列里的先后一致
    fn queue(
        &self,
        m: &mut Mail<Meta>,
        msg: &ControllerMsg,
        mut bytes: Bytes,
    ) -> Result<(), Problem> {
        if m.closed {
            return Err(Problem::SessionEnded);
        }
        if self.view_only()
            && matches!(
                msg,
                ControllerMsg::Input { .. } | ControllerMsg::Annotate { .. }
            )
        {
            return Ok(());
        }
        if let ControllerMsg::ViewOnly { on } = msg {
            self.0.resume_requested.store(!on, Ordering::Relaxed);
        }
        if matches!(msg, ControllerMsg::Settings(_)) {
            m.set(SETTINGS, bytes);
            return Ok(());
        }
        let (kind, delta, t) = match msg {
            ControllerMsg::Input { t, events } => match events[..] {
                [InputEvent::MouseMove { .. }] => (Kind::Move, (0, 0), *t),
                [InputEvent::MouseDelta { dx, dy }] => (Kind::Delta, (dx, dy), *t),
                [InputEvent::Gamepad { pad, buttons, .. }] => (Kind::Pad(pad, buttons), (0, 0), *t),
                _ => (Kind::Input, (0, 0), *t),
            },
            ControllerMsg::Annotate { .. } => (Kind::Annotation, (0, 0), 0),
            _ => (Kind::Command, (0, 0), 0),
        };
        let removed = match msg {
            ControllerMsg::Input { events, .. } => removed_pads(events),
            _ => 0,
        };
        let mut meta = Meta {
            kind,
            delta,
            at: Instant::now(),
            t,
            removed,
        };
        // 移动只和紧挨着的移动合并（队尾只会是输入或命令，确认这类状态不在队列里）；手柄只和紧挨着的、
        // 同一个手柄按钮一样的状态合并
        if matches!(kind, Kind::Move | Kind::Delta | Kind::Pad(..))
            && m.back().is_some_and(|i| i.meta.kind == kind)
        {
            let old = m.pop_back().expect("checked above").meta;
            if kind == Kind::Delta {
                meta.delta = (
                    old.delta.0.saturating_add(delta.0),
                    old.delta.1.saturating_add(delta.1),
                );
                // 合并之后的移动从最早的那一部分算起，过时了一起丢（这里和被控端都是）
                meta.at = old.at;
                meta.t = old.t;
                bytes = encode(&delta_msg(meta.t, meta.delta))?;
            }
        }
        if m.full(LIMIT, bytes.len()) {
            // 网络卡住了：排着的输入已经没有意义，丢掉它们再放这一条
            let dropped = drop_input(m, &self.0.pads);
            warn!(
                dropped,
                "controller command queue full, dropped the queued input"
            );
            if m.full(LIMIT, bytes.len()) {
                self.0.failed.store(true, Ordering::Relaxed);
                m.close();
                return Err(Problem::failed("controller command queue overflow"));
            }
        }
        m.push_back(Item {
            bytes,
            before: None,
            meta,
        });
        if let ControllerMsg::Input { events, .. } = msg {
            self.0.pads.lock().unwrap().saw(events);
        }
        Ok(())
    }
}

impl Receiver {
    /// 写任务要发的下一帧；队列失败了、会话结束了时为 `None`
    pub async fn recv(&mut self) -> Option<Bytes> {
        self.0
            .mail
            .recv(|m| {
                // 最早的输入已经过时：排着的输入全都丢掉（后面的也是在网络卡住时攒下的）
                if m.items()
                    .find(|i| i.meta.kind.is_input())
                    .is_some_and(|i| i.meta.at.elapsed() > INPUT_MAX_AGE)
                {
                    let dropped = drop_input(m, &self.0.pads);
                    warn!(
                        dropped,
                        "dropped stale input queued for more than {INPUT_MAX_AGE:?}"
                    );
                }
            })
            .await
    }
}

impl Frames for Receiver {
    async fn next(&mut self) -> Option<Bytes> {
        self.recv().await
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.0.mail.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use airhand_proto::session::{MouseButton, QualitySettings};
    use std::time::Duration;

    fn decode(b: &Bytes) -> ControllerMsg {
        framing::decode_known(&b[4..]).unwrap()
    }

    fn queued(tx: &Sender) -> Vec<ControllerMsg> {
        tx.0.mail.lock().items().map(|i| decode(&i.bytes)).collect()
    }

    /// 输入里的事件（不是输入时为空）
    fn events(m: &ControllerMsg) -> &[InputEvent] {
        match m {
            ControllerMsg::Input { events, .. } => events,
            _ => &[],
        }
    }

    fn is_release(m: &ControllerMsg) -> bool {
        events(m) == [InputEvent::ReleaseAll]
    }

    fn settings(fps: u8) -> ControllerMsg {
        ControllerMsg::Settings(QualitySettings {
            fps,
            ..QualitySettings::default()
        })
    }

    const KEYFRAME: ControllerMsg = ControllerMsg::RequestKeyframe {
        after: 0,
        stream: 0,
    };

    #[test]
    fn large_text_batches_keep_order_and_fit_the_control_lane() {
        let (tx, _rx) = channel();
        let text = "😀汉字".repeat(20_000);
        tx.send(ControllerMsg::Input {
            t: 42,
            events: vec![
                InputEvent::Key {
                    code: "ShiftLeft".into(),
                    down: true,
                },
                InputEvent::Text { text: text.clone() },
                InputEvent::ReleaseAll,
            ],
        })
        .unwrap();
        let messages = queued(&tx);
        assert!(messages.len() > 1);
        let mut joined = String::new();
        let mut nontext = Vec::new();
        for m in messages {
            let wire = encode(&m).unwrap();
            assert!(
                wire.len() - 4 + airhand_proto::handshake::SEAL_OVERHEAD
                    <= airhand_proto::MAX_CONTROL_MSG
            );
            let ControllerMsg::Input { t, events } = m else {
                panic!()
            };
            assert_eq!(t, 42);
            for e in events {
                match e {
                    InputEvent::Text { text } => joined.push_str(&text),
                    e => nontext.push(e),
                }
            }
        }
        assert_eq!(joined, text);
        assert_eq!(
            nontext,
            [
                InputEvent::Key {
                    code: "ShiftLeft".into(),
                    down: true
                },
                InputEvent::ReleaseAll
            ]
        );
    }

    #[test]
    fn movement_coalesces_without_crossing_key_release() {
        let (tx, _rx) = channel();
        for _ in 0..1000 {
            tx.send(input(vec![InputEvent::MouseMove {
                x: 0.5,
                y: 0.5,
                stream: 0,
            }]))
            .unwrap();
        }
        tx.send(input(vec![InputEvent::ReleaseAll])).unwrap();
        tx.send(input(vec![InputEvent::MouseMove {
            x: 1.0,
            y: 1.0,
            stream: 0,
        }]))
        .unwrap();
        assert_eq!(queued(&tx).len(), 3);
    }

    /// 画质设置夹在鼠标移动中间：移动照样合并，设置只留最新的一个
    #[test]
    fn settings_do_not_break_movement_coalescing() {
        let (tx, _rx) = channel();
        for fps in 0..50 {
            tx.send(input(vec![InputEvent::MouseMove {
                x: 0.5,
                y: 0.5,
                stream: 0,
            }]))
            .unwrap();
            tx.send(settings(fps)).unwrap();
            tx.send(input(vec![InputEvent::MouseDelta { dx: 1, dy: 0 }]))
                .unwrap();
        }
        // 绝对移动和相对移动交替，各不合并；但设置不在队列里
        assert_eq!(queued(&tx).len(), 100);
        let (tx, _rx) = channel();
        for fps in 0..50 {
            tx.send(input(vec![InputEvent::MouseMove {
                x: 0.5,
                y: 0.5,
                stream: 0,
            }]))
            .unwrap();
            tx.send(settings(fps)).unwrap();
        }
        assert_eq!(queued(&tx).len(), 1);
    }

    /// 写任务先发画质设置（只留最新的），再按顺序发排着的输入和命令
    #[tokio::test]
    async fn settings_go_first_and_keep_only_the_latest() {
        let (tx, mut rx) = channel();
        let click = InputEvent::MouseButton {
            button: MouseButton::Left,
            down: true,
        };
        tx.send(input(vec![click.clone()])).unwrap();
        tx.send(KEYFRAME).unwrap();
        tx.send(settings(30)).unwrap();
        tx.send(settings(60)).unwrap();
        let mut out = Vec::new();
        for _ in 0..3 {
            out.push(decode(&rx.recv().await.unwrap()));
        }
        assert!(matches!(out[0], ControllerMsg::Settings(s) if s.fps == 60));
        assert_eq!(events(&out[1]), [click]);
        assert!(matches!(out[2], ControllerMsg::RequestKeyframe { .. }));
        assert!(
            tokio::time::timeout(Duration::from_millis(10), rx.recv())
                .await
                .is_err()
        );
    }

    #[test]
    fn relative_movement_adds_up() {
        let (tx, _rx) = channel();
        for _ in 0..500 {
            tx.send(input(vec![
                InputEvent::MouseDelta { dx: 1, dy: -2 },
                InputEvent::MouseDelta { dx: 1, dy: 0 },
            ]))
            .unwrap();
        }
        let up = InputEvent::MouseButton {
            button: MouseButton::Right,
            down: false,
        };
        tx.send(input(vec![up.clone()])).unwrap();
        tx.send(input(vec![InputEvent::MouseDelta { dx: 5, dy: 5 }]))
            .unwrap();
        let q = queued(&tx);
        assert_eq!(q.len(), 3);
        assert_eq!(
            events(&q[0]),
            [InputEvent::MouseDelta {
                dx: 1000,
                dy: -1000
            }]
        );
        assert_eq!(events(&q[1]), [up]);
        assert_eq!(events(&q[2]), [InputEvent::MouseDelta { dx: 5, dy: 5 }]);
        // 绝对移动和相对移动不互相合并
        tx.send(input(vec![InputEvent::MouseMove {
            x: 0.1,
            y: 0.1,
            stream: 0,
        }]))
        .unwrap();
        tx.send(input(vec![InputEvent::MouseDelta { dx: 1, dy: 1 }]))
            .unwrap();
        assert_eq!(queued(&tx).len(), 5);
    }

    /// 手柄：网络慢、排着的时候，只有摇杆、扳机变了的状态只留最新的；按钮变了的、别的手柄的不合并
    #[test]
    fn gamepad_states_coalesce_until_a_button_changes() {
        let (tx, _rx) = channel();
        let pad = |pad, buttons, left_x| {
            input(vec![InputEvent::Gamepad {
                pad,
                buttons,
                left_trigger: 0,
                right_trigger: 0,
                left_x,
                left_y: 0,
                right_x: 0,
                right_y: 0,
            }])
        };
        for x in 0..100 {
            tx.send(pad(0, 0, x)).unwrap();
        }
        tx.send(pad(0, 0x1000, 100)).unwrap();
        tx.send(pad(0, 0, 101)).unwrap();
        tx.send(pad(1, 0, 102)).unwrap();
        tx.send(pad(0, 0, 103)).unwrap();
        let x = |m: &ControllerMsg| match events(m) {
            [InputEvent::Gamepad { left_x, .. }] => *left_x,
            other => panic!("{other:?}"),
        };
        let q = queued(&tx);
        assert_eq!(
            q.iter().map(x).collect::<Vec<_>>(),
            [99, 100, 101, 102, 103]
        );
    }

    fn gamepad(pad: u8, buttons: u16, left_x: i16) -> InputEvent {
        InputEvent::Gamepad {
            pad,
            buttons,
            left_trigger: 0,
            right_trigger: 0,
            left_x,
            left_y: 0,
            right_x: 0,
            right_y: 0,
        }
    }

    /// 丢掉排着的输入时，补的"释放所有按键"后面跟着丢掉的"拔掉了"和每个手柄现在的样子：被控端放回原位之后，
    /// 按着不动的没人会再说。补的这条也丢掉的话下一条照样补上；界面让释放所有按键之后，补的是原位
    #[tokio::test]
    async fn dropping_input_restores_the_gamepads() {
        let (tx, mut rx) = channel();
        tx.send(input(vec![gamepad(0, 0x1000, 100)])).unwrap();
        tx.send(input(vec![gamepad(1, 0, 0)])).unwrap();
        tx.send(input(vec![gamepad(2, 0, 5)])).unwrap();
        // 拔掉了、又插上一个：被控端要先拔掉旧的
        tx.send(input(vec![InputEvent::GamepadRemoved { pad: 2 }]))
            .unwrap();
        tx.send(input(vec![gamepad(2, 0x2000, 0)])).unwrap();
        let restore = [
            InputEvent::ReleaseAll,
            InputEvent::GamepadRemoved { pad: 2 },
            gamepad(0, 0x1000, 100),
            gamepad(1, 0, 0),
            gamepad(2, 0x2000, 0),
        ];
        assert_eq!(drop_input(&mut tx.0.mail.lock(), &tx.0.pads), 5);
        assert_eq!(events(&queued(&tx)[0]), restore);
        // 网络还没好，补的这条也丢掉了：下一条一样（拔掉的也在）
        assert_eq!(drop_input(&mut tx.0.mail.lock(), &tx.0.pads), 1);
        assert_eq!(events(&queued(&tx)[0]), restore);
        assert_eq!(events(&decode(&rx.recv().await.unwrap())), restore);

        // 界面让释放所有按键：记着的都在原位（被控端也是），之后界面再说现在的样子
        tx.send(input(vec![InputEvent::ReleaseAll])).unwrap();
        drop_input(&mut tx.0.mail.lock(), &tx.0.pads);
        assert_eq!(
            events(&queued(&tx)[0]),
            [
                InputEvent::ReleaseAll,
                gamepad(0, 0, 0),
                gamepad(1, 0, 0),
                gamepad(2, 0, 0)
            ]
        );
        // 没有手柄的会话：和以前一样只有"释放所有按键"
        let (tx, _rx) = channel();
        tx.send(input(vec![InputEvent::Key {
            code: "KeyA".into(),
            down: true,
        }]))
        .unwrap();
        drop_input(&mut tx.0.mail.lock(), &tx.0.pads);
        assert!(is_release(&queued(&tx)[0]));
    }

    /// 不在原位的手柄每隔一会儿再说一次（被控端丢掉了晚到的输入、把它们放回了原位的话，这样就又按上了），
    /// 和排着的同一个手柄的状态合并；在原位的、拔掉了的、界面让释放所有按键之后的不说
    #[test]
    fn held_gamepads_are_refreshed() {
        let (tx, _rx) = channel();
        tx.send(input(vec![gamepad(0, 0x1000, 0), gamepad(1, 0, 0)]))
            .unwrap();
        tx.refresh_pads().unwrap();
        let q = queued(&tx);
        assert_eq!(q.len(), 2);
        assert_eq!(events(&q[1]), [gamepad(0, 0x1000, 0)]);
        tx.refresh_pads().unwrap();
        assert_eq!(queued(&tx).len(), 2, "merged with the queued state");
        tx.send(input(vec![InputEvent::ReleaseAll])).unwrap();
        tx.refresh_pads().unwrap();
        assert_eq!(queued(&tx).len(), 3, "at rest after releasing all");
        tx.send(input(vec![gamepad(1, 0, -300)])).unwrap();
        tx.refresh_pads().unwrap();
        let q = queued(&tx);
        assert_eq!(q.len(), 4);
        assert_eq!(events(&q[3]), [gamepad(1, 0, -300)]);
        // 松开了：最后排着的是原位，这里不会再把它推回去
        tx.send(input(vec![gamepad(1, 0, 0)])).unwrap();
        tx.refresh_pads().unwrap();
        assert_eq!(events(queued(&tx).last().unwrap()), [gamepad(1, 0, 0)]);
        tx.send(input(vec![InputEvent::GamepadRemoved { pad: 1 }]))
            .unwrap();
        let n = queued(&tx).len();
        tx.refresh_pads().unwrap();
        assert_eq!(queued(&tx).len(), n, "unplugged");
    }

    #[test]
    fn view_only_clears_pending_input_and_held_gamepads_but_keeps_media() {
        let (tx, _rx) = channel();
        let mark = ControllerMsg::Annotate {
            generation: 1,
            action: airhand_proto::session::Annotation::Undo,
        };
        tx.send(input(vec![gamepad(0, 1, 0)])).unwrap();
        tx.send(mark.clone()).unwrap();
        tx.send(ControllerMsg::Audio { enabled: true }).unwrap();
        tx.set_view_only(true);
        tx.send(mark).unwrap();
        tx.send(input(vec![gamepad(1, 2, 0)])).unwrap();
        assert!(tx.set_view_only(false), "unsolicited grant");
        tx.refresh_pads().unwrap();
        assert!(matches!(
            queued(&tx)[..],
            [ControllerMsg::Audio { enabled: true }]
        ));
        tx.send(ControllerMsg::ViewOnly { on: false }).unwrap();
        assert!(tx.view_only());
        assert!(!tx.set_view_only(false));
    }

    /// 界面松开手柄的同时会话在补发按着的：补发的不会排到松开后面（不然被控端就一直按着了，松开的不会再说）
    #[test]
    fn refreshing_never_overtakes_a_release() {
        for _ in 0..20 {
            let (tx, _rx) = channel();
            let refresher = tx.clone();
            let done = Arc::new(AtomicBool::new(false));
            let stop = done.clone();
            let t = std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    refresher.refresh_pads().unwrap();
                }
            });
            for x in 0..200 {
                tx.send(input(vec![gamepad(0, 0x1000, x)])).unwrap();
                tx.send(input(vec![gamepad(0, 0, 0)])).unwrap();
            }
            done.store(true, Ordering::Relaxed);
            t.join().unwrap();
            let last = queued(&tx)
                .iter()
                .flat_map(|m| events(m).to_vec())
                .rfind(|e| matches!(e, InputEvent::Gamepad { pad: 0, .. }));
            assert_eq!(last, Some(gamepad(0, 0, 0)));
        }
    }

    /// 输入过时了：丢掉排着的输入、补一个"释放所有按键"，其它命令照发，会话继续
    #[tokio::test]
    async fn stale_input_is_dropped_and_keys_released() {
        let (tx, mut rx) = channel();
        let key = |down| {
            input(vec![InputEvent::Key {
                code: "KeyA".into(),
                down,
            }])
        };
        tx.send(key(true)).unwrap();
        tx.send(ControllerMsg::SelectDisplay { index: 1 }).unwrap();
        tx.send(key(false)).unwrap();
        for i in tx.0.mail.lock().items_mut() {
            i.meta.at = Instant::now() - INPUT_MAX_AGE - Duration::from_millis(1);
        }
        assert!(is_release(&decode(&rx.recv().await.unwrap())));
        assert!(matches!(
            decode(&rx.recv().await.unwrap()),
            ControllerMsg::SelectDisplay { index: 1 }
        ));
        // 之后的输入照常发
        tx.send(key(true)).unwrap();
        assert!(matches!(
            decode(&rx.recv().await.unwrap()),
            ControllerMsg::Input { .. }
        ));
        assert!(queued(&tx).is_empty());
    }

    /// 输入带着排进队列的时刻：合并的相对移动用最早的那个（被控端据此判断过没过时），
    /// 丢掉过时输入时补的"释放所有按键"用现在
    #[test]
    fn input_carries_the_time_it_was_queued() {
        let (tx, _rx) = channel();
        let delta = |t, dx| ControllerMsg::Input {
            t,
            events: vec![InputEvent::MouseDelta { dx, dy: 0 }],
        };
        tx.send(delta(100, 1)).unwrap();
        tx.send(delta(200, 2)).unwrap();
        assert!(matches!(
            &queued(&tx)[..],
            [ControllerMsg::Input { t: 100, events }] if events[..] == [InputEvent::MouseDelta { dx: 3, dy: 0 }]
        ));
        let before = now_us();
        assert_eq!(drop_input(&mut tx.0.mail.lock(), &tx.0.pads), 1);
        let q = queued(&tx);
        assert!(is_release(&q[0]));
        assert!(matches!(q[0], ControllerMsg::Input { t, .. } if t >= before));
        assert!(matches!(input(vec![]), ControllerMsg::Input { t, .. } if t >= before));
    }

    #[tokio::test]
    async fn overflow_drops_input_and_only_fails_without_input_to_drop() {
        let (tx, mut rx) = channel();
        for i in 0..LIMIT.messages * 2 {
            tx.send(input(vec![InputEvent::Key {
                code: "KeyA".into(),
                down: i % 2 == 0,
            }]))
            .unwrap();
        }
        let q = queued(&tx);
        assert!(q.len() <= LIMIT.messages);
        assert!(q.iter().any(is_release));
        assert!(is_release(&decode(&rx.recv().await.unwrap())));
        assert!(!tx.failed());

        // 排满了不能丢的命令：会话失败
        let (tx, mut rx) = channel();
        for _ in 0..LIMIT.messages {
            tx.send(KEYFRAME).unwrap();
        }
        assert!(tx.send(KEYFRAME).is_err());
        assert!(tx.failed());
        assert!(rx.recv().await.is_none());
        assert!(tx.send(settings(1)).is_err());
    }
}
