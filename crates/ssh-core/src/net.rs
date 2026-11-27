//! 建连接这一段：桌面端直连的 TCP（每个地址有时限），和握手中途放弃时能让 russh 的后台任务一起结束的字节流。

use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

const ARMED: u8 = 0;
const DISARMED: u8 = 1;
const KILLED: u8 = 2;

#[derive(Default)]
struct Switch {
    state: AtomicU8,
    /// 读、写两头正在等的任务，开关拨下时叫醒它们
    wakers: Mutex<[Option<Waker>; 2]>,
    /// 一共从对方读到多少字节。握手失败时据此分清是还没收到 SSH 标识，还是已经在协商加密方式
    received: AtomicU64,
}

/// 包一层的字节流。握手和认证期间 [`KillOnDrop`] 被丢弃（超时、取消、出错）时，读写一律报错。
///
/// russh 在握手一开始就把会话放进后台任务，任务里拿着这条流；密钥交换卡住时心跳还没开始，
/// 任务会一直等下去。光丢掉 `connect` 的 future 停不了它，要靠这里让它读写失败、自己退出
pub(crate) struct Abortable<S> {
    inner: S,
    switch: Arc<Switch>,
}

/// 见 [`Abortable`]。连接成功后调 [`KillOnDrop::disarm`]，之后不再起作用
pub(crate) struct KillOnDrop(Arc<Switch>);

pub(crate) fn abortable<S>(inner: S) -> (Abortable<S>, KillOnDrop) {
    let switch = Arc::new(Switch::default());
    (Abortable { inner, switch: switch.clone() }, KillOnDrop(switch))
}

impl KillOnDrop {
    /// 到现在为止从对方读到的字节数
    pub(crate) fn received(&self) -> u64 {
        self.0.received.load(Ordering::Acquire)
    }

    pub(crate) fn disarm(self) {
        if self.0.state.compare_exchange(ARMED, DISARMED, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            *self.0.wakers.lock().unwrap() = [None, None];
        }
    }
}

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if self.0.state.compare_exchange(ARMED, KILLED, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            let wakers = std::mem::take(&mut *self.0.wakers.lock().unwrap());
            for w in wakers.into_iter().flatten() {
                w.wake();
            }
        }
    }
}

impl<S> Abortable<S> {
    /// 开关已拨下就返回错误；还在握手期间就记下谁在等，拨下时叫醒
    fn killed(&self, cx: &Context<'_>, slot: usize) -> Option<io::Error> {
        let aborted = || io::Error::new(io::ErrorKind::ConnectionAborted, "连接已放弃");
        match self.switch.state.load(Ordering::Acquire) {
            KILLED => Some(aborted()),
            ARMED => {
                {
                    let mut wakers = self.switch.wakers.lock().unwrap();
                    if !wakers[slot].as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
                        wakers[slot] = Some(cx.waker().clone());
                    }
                }
                // 记下之后再看一眼，免得拨下发生在两步之间而没叫醒
                (self.switch.state.load(Ordering::Acquire) == KILLED).then(aborted)
            }
            _ => None,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Abortable<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if let Some(e) = self.killed(cx, 0) {
            return Poll::Ready(Err(e));
        }
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        let got = buf.filled().len().saturating_sub(before);
        if got > 0 {
            self.switch.received.fetch_add(got as u64, Ordering::AcqRel);
        }
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Abortable<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if let Some(e) = self.killed(cx, 1) {
            return Poll::Ready(Err(e));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        if let Some(e) = self.killed(cx, 1) {
            return Poll::Ready(Err(e));
        }
        Pin::new(&mut self.inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Some(e) = self.killed(cx, 1) {
            return Poll::Ready(Err(e));
        }
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.switch.state.load(Ordering::Acquire) == KILLED {
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use tcp::connect_tcp;

#[cfg(not(target_arch = "wasm32"))]
mod tcp {
    use std::io;
    use std::net::SocketAddr;
    use std::time::Duration;

    use futures_util::StreamExt;
    use futures_util::stream::FuturesUnordered;
    use tokio::net::TcpStream;

    use crate::text::untrusted;
    use crate::{Error, Result};

    /// 解析域名最多等多久
    const DNS_TIMEOUT: Duration = Duration::from_secs(10);
    /// 每个地址的 TCP 连接最多等多久。不设的话丢包的地址（常见的是 IPv6 不通）要等系统的约 75 秒
    pub(crate) const TCP_TIMEOUT: Duration = Duration::from_secs(10);
    /// 前一个地址这么久还没连上，就同时试下一个（RFC 8305 Happy Eyeballs 的建议值）
    const STAGGER: Duration = Duration::from_millis(250);

    /// 桌面端直连：解析出全部地址，IPv6、IPv4 交替着试，先连上的用；每个地址最多等 [`TCP_TIMEOUT`]。
    /// 建好后交给 [`crate::Connection::connect`]
    pub async fn connect_tcp(host: &str, port: u16) -> Result<TcpStream> {
        let shown = untrusted(host, 100);
        let addrs: Vec<SocketAddr> = match crate::timeout(DNS_TIMEOUT, tokio::net::lookup_host((host, port))).await {
            Some(Ok(addrs)) => addrs.collect(),
            Some(Err(e)) => {
                log::info!("解析 {shown:?} 失败：{e}");
                Vec::new()
            }
            None => return Err(Error::Connect(format!("解析主机名「{shown}」超时，请检查本机的网络和 DNS 设置"))),
        };
        if addrs.is_empty() {
            return Err(Error::Connect(format!("无法解析主机名「{shown}」，请检查地址是否正确")));
        }
        let stream = race(interleave(addrs)).await.map_err(network_step)?;
        // 终端按键是小包，关掉 Nagle 才不会有输入延迟
        stream.set_nodelay(true).map_err(|e| network_step(Error::Io(e)))?;
        Ok(stream)
    }

    /// TCP 这一步的错误前面加上「无法建立网络连接：」，和后面握手、认证两步的报错分开。
    /// 不常见的系统错误 [`crate::text`] 写成「网络错误：原文」，这里去掉重复的「网络错误」
    fn network_step(e: Error) -> Error {
        let text = e.to_string();
        let text = text.strip_prefix("网络错误：").unwrap_or(&text);
        Error::Connect(format!("{NETWORK_STEP}{text}"))
    }

    const NETWORK_STEP: &str = "无法建立网络连接：";

    /// 按系统给的顺序，IPv6 和 IPv4 交替排
    fn interleave(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
        let (mut a, mut b): (Vec<_>, Vec<_>) = addrs.iter().partition(|x| x.is_ipv6() == addrs[0].is_ipv6());
        let mut out = Vec::with_capacity(addrs.len());
        a.reverse();
        b.reverse();
        while let Some(x) = a.pop() {
            out.push(x);
            if let Some(y) = b.pop() {
                out.push(y);
            }
        }
        out.extend(b.into_iter().rev());
        out
    }

    async fn race(addrs: Vec<SocketAddr>) -> Result<TcpStream> {
        let attempt = |addr: SocketAddr| async move {
            match crate::timeout(TCP_TIMEOUT, TcpStream::connect(addr)).await {
                Some(r) => r,
                None => Err(io::Error::from(io::ErrorKind::TimedOut)),
            }
        };
        let mut queue = addrs.into_iter();
        let mut running = FuturesUnordered::new();
        let mut errors = Vec::new();
        running.extend(queue.next().map(attempt));
        while !running.is_empty() {
            let more = queue.len() > 0;
            let stagger = async move {
                if more {
                    crate::sleep(STAGGER).await
                } else {
                    std::future::pending().await
                }
            };
            tokio::select! {
                Some(r) = running.next() => match r {
                    Ok(stream) => return Ok(stream),
                    // 失败了马上试下一个，不等错开的时间
                    Err(e) => {
                        errors.push(e);
                        running.extend(queue.next().map(attempt));
                    }
                },
                _ = stagger => running.extend(queue.next().map(attempt)),
            }
        }
        // 有一个地址明确拒绝，说明主机在、端口没开，比超时更有用
        let pick = errors
            .iter()
            .position(|e| e.kind() == io::ErrorKind::ConnectionRefused)
            .or_else(|| errors.iter().position(|e| e.kind() != io::ErrorKind::TimedOut))
            .unwrap_or(0);
        Err(match errors.into_iter().nth(pick) {
            Some(e) if e.kind() == io::ErrorKind::TimedOut => Error::Connect(format!(
                "连接超时，服务器在 {} 秒内无响应，请检查地址、端口和网络",
                TCP_TIMEOUT.as_secs()
            )),
            Some(e) => Error::Io(e),
            None => Error::Connect("未找到可连接的地址".into()),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn interleaves_families() {
            let v6: SocketAddr = "[::1]:22".parse().unwrap();
            let v6b: SocketAddr = "[::2]:22".parse().unwrap();
            let v4: SocketAddr = "127.0.0.1:22".parse().unwrap();
            let v4b: SocketAddr = "127.0.0.2:22".parse().unwrap();
            assert_eq!(interleave(vec![v6, v6b, v4, v4b]), vec![v6, v4, v6b, v4b]);
            assert_eq!(interleave(vec![v4, v6, v6b]), vec![v4, v6, v6b]);
            assert_eq!(interleave(vec![v4]), vec![v4]);
        }

        /// 拒绝连接报中文；第一个地址被拒绝时马上换下一个，不等错开的时间。
        /// 拒绝用本机的 1 号端口造：刚放掉的随机端口会被并行的测试拿去监听。
        /// 域名解析失败没法在测试里稳定地造出来：开着代理软件（fake-ip）时什么域名都能解析出地址
        #[tokio::test]
        async fn refused_in_chinese_and_falls_through() {
            let open = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let live = open.local_addr().unwrap();
            let dead: SocketAddr = "127.0.0.1:1".parse().unwrap();

            let err = connect_tcp("127.0.0.1", dead.port()).await.err().unwrap();
            assert!(matches!(err, Error::Connect(_)), "{err}");
            assert!(err.to_string().starts_with("无法建立网络连接：服务器拒绝连接，该端口可能未开放 SSH 服务"), "{err}");

            let started = crate::now();
            let stream = race(vec![dead, live]).await.unwrap();
            assert_eq!(stream.peer_addr().unwrap(), live);
            assert!(started.elapsed() < STAGGER, "{:?}", started.elapsed());
        }
    }
}
