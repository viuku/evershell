//! 连中转用的 UDP socket：quinn 照常用它收发；打洞也用**同一个** socket。即使本地端口不变，
//! NAT 分给直连的公网端口也可能不同于中转看到的端口。两端在这里认出本轮的打洞包，学习实际来源。
//!
//! socket 是双栈的（IPv6，同时收发 IPv4）：中转走哪种地址都行，直连也能两种地址都试（见 [`super::candidates`]）。
//! 系统不让开双栈的（关掉了 IPv6）退回按中转的地址族开。收发缓冲区调大了（见 [`crate::udp`]）。

use std::collections::HashMap;
use std::io::{self, IoSliceMut};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll, ready};
use std::time::Duration;

use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, Runtime, UdpPoller};
use tokio::sync::mpsc;

/// 不是 QUIC 包。带随机标记也只有 20 字节，短于 QUIC 无状态重置的最小长度。
const PUNCH: [u8; 4] = [0, b'a', b'h', b'p'];
type Token = [u8; 16];
const TAGGED_LEN: usize = PUNCH.len() + size_of::<Token>();
/// 每轮至多额外尝试两个实际收到打洞包的端口，不猜端口。
const MAX_LEARNED: usize = 2;

/// 标记经加密控制通道交给对方，但会明文出现在 UDP 包里。只接受对方已公告的 IP，
/// 不让重放把 QUIC 握手引向任意地址；连接仍须通过证书指纹校验。
#[derive(Debug)]
struct Listener {
    known: Vec<SocketAddr>,
    heard: bool,
    remaining: usize,
    tx: mpsc::Sender<SocketAddr>,
}

impl Listener {
    fn observe(&mut self, from: SocketAddr) {
        let from = super::canonical(from);
        if from.port() == 0 || !self.known.iter().any(|a| a.ip() == from.ip()) {
            return;
        }
        // 即使端口没变，也是区分“没收到打洞包”和“QUIC 握手失败”的证据。
        self.heard = true;
        if self.remaining == 0 || self.known.contains(&from) {
            return;
        }
        self.known.push(from);
        self.remaining -= 1;
        let _ = self.tx.try_send(from);
    }
}

/// 每个会话每轮一个。选中连接、超时、新一轮或会话取消时立即注销。
pub(super) struct Listening<'a> {
    socket: &'a PunchSocket,
    pub token: Token,
    pub learned: mpsc::Receiver<SocketAddr>,
}

impl Listening<'_> {
    pub fn heard(&self) -> bool {
        self.socket.listeners.lock().unwrap()[&self.token].heard
    }
}

impl Drop for Listening<'_> {
    fn drop(&mut self) {
        self.socket.listeners.lock().unwrap().remove(&self.token);
    }
}

/// 包了一层的 socket：除了打洞，什么都原样交给 quinn 自己的实现
#[derive(Debug)]
struct PunchSocket {
    inner: Arc<dyn AsyncUdpSocket>,
    listeners: Mutex<HashMap<Token, Listener>>,
    observer: OnceLock<crate::net::Observer>,
    /// 测试用：只往这个地址发，发给别处的悄悄丢掉（模拟直连断了）
    #[cfg(feature = "test-hooks")]
    only_to: Mutex<Option<SocketAddr>>,
}

impl PunchSocket {
    fn inspect(&self, buf: &[u8], meta: &RecvMeta) {
        // 通常只有一个数据报。GRO 可能把同一来源的多个包合在一起，最后一个还可能短一些。
        if meta.len != TAGGED_LEN && meta.len <= meta.stride {
            return;
        }
        for packet in buf[..meta.len].chunks(meta.stride.max(1)) {
            if packet.len() == TAGGED_LEN && packet.starts_with(&PUNCH) {
                let token = &packet[PUNCH.len()..];
                if let Some(l) = self.listeners.lock().unwrap().get_mut(token) {
                    l.observe(meta.addr);
                }
            }
        }
    }
}

impl AsyncUdpSocket for PunchSocket {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        self.inner.clone().create_io_poller()
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        #[cfg(feature = "test-hooks")]
        if self
            .only_to
            .lock()
            .unwrap()
            .is_some_and(|a| super::canonical(a) != super::canonical(transmit.destination))
        {
            return Ok(());
        }
        self.inner.try_send(transmit)
    }

    fn poll_recv(
        &self,
        cx: &mut Context,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        let n = ready!(self.inner.poll_recv(cx, bufs, meta))?;
        for (buf, m) in bufs.iter().zip(meta.iter()).take(n) {
            self.inspect(buf, m);
        }
        // 不另开读任务，也不改 quinn 的批次、分段和其他包。quinn 会丢掉这些短包。
        Poll::Ready(Ok(n))
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.inner.local_addr()
    }

    fn max_transmit_segments(&self) -> usize {
        self.inner.max_transmit_segments()
    }

    fn max_receive_segments(&self) -> usize {
        self.inner.max_receive_segments()
    }

    fn may_fragment(&self) -> bool {
        self.inner.may_fragment()
    }
}

/// 从连中转的那个 socket 发打洞包
#[derive(Clone, Debug)]
pub struct Punch(Arc<PunchSocket>);

impl Punch {
    pub(crate) fn set_observer(&self, observer: crate::net::Observer) {
        let _ = self.0.observer.set(observer);
    }

    pub(super) async fn mapped(&self, endpoint: &quinn::Endpoint) -> Option<SocketAddr> {
        self.0.observer.get()?.mapped(endpoint).await
    }

    /// 先登记再回答候选，以免错过比握手更早到达的打洞包。
    pub(super) fn listen(&self, addrs: &[SocketAddr]) -> Listening<'_> {
        self.listen_with(rand::random(), addrs)
    }

    /// 被控端先把随机标记放进提议。收到加密回答后才知道哪些来源 IP 可以接受。
    pub(super) fn listen_with(&self, token: Token, addrs: &[SocketAddr]) -> Listening<'_> {
        let (tx, learned) = mpsc::channel(MAX_LEARNED);
        self.0.listeners.lock().unwrap().insert(
            token,
            Listener {
                known: addrs.to_vec(),
                heard: false,
                remaining: MAX_LEARNED,
                tx,
            },
        );
        Listening {
            socket: &self.0,
            token,
            learned,
        }
    }

    pub(super) fn shots(&self, addrs: &[SocketAddr], token: Option<Token>) -> Shots<'_> {
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        Shots {
            socket: self,
            addrs: addrs.to_vec(),
            token,
            tick,
            left: 30,
        }
    }

    /// 往 `to` 发一个打洞包（打开本端 NAT 上通往它的映射）。发不出去就算了：过一会儿还会再发
    pub(super) fn send(&self, to: SocketAddr, token: Option<Token>) {
        // 双栈的 socket 只认 IPv6 的地址（IPv4 写成映射地址），quinn 自己发的包也是这样
        let to = match (to, self.0.local_addr()) {
            (SocketAddr::V4(v4), Ok(SocketAddr::V6(_))) => {
                SocketAddr::new(v4.ip().to_ipv6_mapped().into(), v4.port())
            }
            _ => to,
        };
        let mut tagged = [0; TAGGED_LEN];
        let contents = if let Some(token) = token {
            tagged[..PUNCH.len()].copy_from_slice(&PUNCH);
            tagged[PUNCH.len()..].copy_from_slice(&token);
            &tagged[..]
        } else {
            &PUNCH[..]
        };
        let _ = self.0.try_send(&Transmit {
            destination: to,
            ecn: None,
            contents,
            segment_size: None,
            src_ip: None,
        });
    }

    /// 测试用：这个 socket 只往 `addr` 发包（`None`：恢复正常），发给别处的悄悄丢掉。
    /// 让被控端只能和中转说话，就模拟出直连突然断了
    #[cfg(feature = "test-hooks")]
    pub fn only_to(&self, addr: Option<SocketAddr>) {
        *self.0.only_to.lock().unwrap() = addr;
    }
}

/// 两端各发 30 轮；发现新端口立即向它回打，控制端还会向它发起带指纹校验的 QUIC。
/// 到时只停止定时发包，仍可学习端口。外层会话统一限制这轮的总时长。
pub(super) struct Shots<'a> {
    socket: &'a Punch,
    addrs: Vec<SocketAddr>,
    token: Option<Token>,
    tick: tokio::time::Interval,
    left: u8,
}

impl Shots<'_> {
    pub async fn next(&mut self, learned: &mut mpsc::Receiver<SocketAddr>) -> SocketAddr {
        loop {
            tokio::select! {
                _ = self.tick.tick(), if self.left > 0 => {
                    self.left -= 1;
                    for &addr in &self.addrs {
                        self.socket.send(addr, self.token);
                    }
                }
                Some(addr) = learned.recv() => {
                    self.socket.send(addr, self.token);
                    self.addrs.push(addr);
                    return addr;
                }
                else => std::future::pending().await,
            }
        }
    }
}

/// [`bind`] 的结果：交给 quinn 的 socket、打洞用的句柄、quinn 的运行时
pub(crate) type Bound = (Arc<dyn AsyncUdpSocket>, Punch, Arc<dyn Runtime>);

/// 绑定一个给 quinn 用、也能打洞的 UDP socket：双栈的；开不了双栈时按 `peer`（要连的服务器）的地址族开
pub(crate) fn bind(peer: SocketAddr) -> io::Result<Bound> {
    let runtime =
        quinn::default_runtime().ok_or_else(|| io::Error::other("no async runtime found"))?;
    let socket = crate::udp::bind((Ipv6Addr::UNSPECIFIED, 0).into(), true).or_else(|_| {
        let any: SocketAddr = if peer.is_ipv6() {
            (Ipv6Addr::UNSPECIFIED, 0).into()
        } else {
            (Ipv4Addr::UNSPECIFIED, 0).into()
        };
        crate::udp::bind(any, false)
    })?;
    let socket = Arc::new(PunchSocket {
        inner: runtime.wrap_udp_socket(socket)?,
        listeners: Mutex::default(),
        observer: OnceLock::new(),
        #[cfg(feature = "test-hooks")]
        only_to: Default::default(),
    });
    Ok((socket.clone(), Punch(socket), runtime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_this_rounds_tag_and_offered_ips_can_add_bounded_candidates() {
        let addr = |port| SocketAddr::from(([192, 0, 2, 1], port));
        let (_, punch, _) = bind(addr(5000)).unwrap();
        let expired = punch.listen(&[addr(5000)]).token;
        assert!(punch.0.listeners.lock().unwrap().is_empty());
        let mut round = punch.listen(&[addr(5000)]);
        let other = punch.listen(&[addr(5000)]);
        let inspect = |from, buf: &[u8]| {
            punch.0.inspect(
                buf,
                &RecvMeta {
                    addr: from,
                    len: buf.len(),
                    stride: TAGGED_LEN,
                    ..Default::default()
                },
            );
        };
        let packet = |token: Token| [&PUNCH[..], &token].concat();
        let valid = packet(round.token);
        inspect(addr(5001), &packet(expired));
        inspect(addr(5001), &packet(other.token));
        inspect(addr(5001), &PUNCH);
        inspect(addr(5001), &[0; TAGGED_LEN]);
        inspect(addr(0), &valid);
        inspect("192.0.2.2:5001".parse().unwrap(), &valid);
        assert!(!round.heard());
        inspect(addr(5000), &valid);
        assert!(round.heard());
        assert!(round.learned.is_empty());

        // 合并的 UDP 数据报要逐包检查。映射地址和 IPv4 的同一端口只算一个。
        inspect(
            "[::ffff:192.0.2.1]:5001".parse().unwrap(),
            &[packet(expired), valid.clone()].concat(),
        );
        assert_eq!(round.learned.try_recv().unwrap(), addr(5001));
        for port in 5001..5010 {
            inspect(addr(port), &valid);
        }
        assert_eq!(round.learned.try_recv().unwrap(), addr(5002));
        assert!(round.learned.is_empty());
    }
}
