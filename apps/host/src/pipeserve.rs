//! 服务里一问一答的命名管道（图标程序的通道、命令行的控制管道）共用的服务端：建管道、接连接、限制读写。
//!
//! 图标程序的通道任何登录的用户都能连，所以：
//! - **建不成就一直重试**（[`RETRY`]）：名字可能被别的账户暂时占着（先建了同名管道），它一放手就恢复。占得住的只有
//!   服务端的句柄，光攥着一个客户端句柄占不住（见 pitfalls.md）。不会和占名字的共用：第一个实例总是带着「必须是第一个」去建；
//! - **先核对是谁、再读它发来的东西**：核对不过的回一句现成的话就关掉，不读、不占名额；
//! - **同时处理的连接有上限**，超出的直接关；读请求、写回答都限时，请求的长度按这条通道实际要用的定。

use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use serde::{Serialize, de::DeserializeOwned};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tracing::warn;

use crate::pipesec;
use crate::throttle::Throttle;

/// 建不成管道（或者下一个实例）时隔多久再试
pub const RETRY: Duration = Duration::from_secs(2);
/// 同时处理几条连接。图标程序每秒问一次、问完就关，平时最多一两条
pub const MAX_CONNECTIONS: usize = 8;
/// 读完一个请求、写完一个回答各最多这么久。两头都在本机，正常是几毫秒
pub const IO_WAIT: Duration = Duration::from_secs(3);
/// 给核对不过的那句话最多等这么久（管道的缓冲是空的，正常立刻写完）
const REFUSE_WAIT: Duration = Duration::from_millis(200);

pub struct Options {
    /// 日志里怎么叫这条管道
    pub what: &'static str,
    pub retry: Duration,
    pub max: usize,
    /// 核对不过时回的一帧（见 [`frame`]）
    pub refusal: Vec<u8>,
}

/// 一直跑，直到任务被取消。`create`：建一个实例（参数：是不是第一个）；`admit`：对面的人能不能用（在读它发来的任何东西
/// 之前调）；`handle`：处理一条连接
pub async fn serve<C, A, H, F>(o: Options, create: C, admit: A, handle: H)
where
    C: Fn(bool) -> io::Result<NamedPipeServer>,
    A: Fn(&NamedPipeServer) -> bool,
    H: Fn(NamedPipeServer) -> F,
    F: Future<Output = ()> + Send + 'static,
{
    let (no_next, full) = (Throttle::new(), Throttle::new());
    let mut listening = pipesec::first(o.what, o.retry, || create(true)).await;
    let slots = Arc::new(Semaphore::new(o.max));
    loop {
        let failed = |e| {
            if let Some(n) = no_next.note() {
                warn!("无法建立{}的下一个实例，稍后重试：{e}{n}", o.what);
            }
        };
        let Some(client) = pipesec::accept(&mut listening, || create(false), o.retry, failed).await else {
            // 对方连上又马上走了，或者被断开了
            tokio::task::yield_now().await;
            continue;
        };
        if !admit(&client) {
            let mut client = client;
            let _ = timeout(REFUSE_WAIT, client.write_all(&o.refusal)).await;
            continue;
        }
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            if let Some(n) = full.note() {
                warn!("{}的连接过多，已关闭新的连接{n}", o.what);
            }
            continue;
        };
        let work = handle(client);
        tokio::spawn(async move {
            work.await;
            drop(slot);
        });
    }
}

/// 一帧：4 字节小端长度 + JSON
pub fn frame<T: Serialize>(msg: &T) -> io::Result<Vec<u8>> {
    let body = serde_json::to_vec(msg).map_err(io::Error::other)?;
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// 读一个请求：最多 `max` 字节（更长的不分配、直接报错），最多等 `wait`
pub async fn read_request<T: DeserializeOwned>(
    r: &mut (impl AsyncRead + Unpin),
    max: usize,
    wait: Duration,
) -> io::Result<T> {
    timeout(wait, async {
        let mut len = [0u8; 4];
        r.read_exact(&mut len).await?;
        let len = u32::from_le_bytes(len) as usize;
        if len > max {
            return Err(io::Error::other("帧过大"));
        }
        let mut body = vec![0u8; len];
        r.read_exact(&mut body).await?;
        serde_json::from_slice(&body).map_err(io::Error::other)
    })
    .await?
}

/// 写一个回答，最多等 `wait`（对方不读时不一直等）
pub async fn write_reply<T: Serialize>(
    w: &mut (impl AsyncWrite + Unpin),
    msg: &T,
    wait: Duration,
) -> io::Result<()> {
    let bytes = frame(msg)?;
    timeout(wait, async {
        w.write_all(&bytes).await?;
        w.flush().await
    })
    .await?
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

    use super::*;

    const TEST_RETRY: Duration = Duration::from_millis(50);

    fn name() -> String {
        format!(r"\\.\pipe\evershell-host-serve-test-{}", rand::random::<u32>())
    }

    fn options(max: usize) -> Options {
        Options {
            what: "测试管道",
            retry: TEST_RETRY,
            max,
            refusal: frame(&"no").unwrap(),
        }
    }

    /// 服务端还没建好、正在换下一个实例时再试几次
    async fn connect(name: &str) -> NamedPipeClient {
        for _ in 0..200 {
            if let Ok(c) = ClientOptions::new().open(name) {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("连不上");
    }

    async fn echo(mut s: NamedPipeServer) {
        if let Ok(m) = read_request::<String>(&mut s, 64, Duration::from_millis(300)).await {
            let _ = write_reply(&mut s, &m, IO_WAIT).await;
        }
    }

    async fn ask(c: &mut NamedPipeClient, text: &str) -> io::Result<String> {
        c.write_all(&frame(&text)?).await?;
        read_request(c, 1024, Duration::from_secs(5)).await
    }

    /// 名字被别人占着时一直重试，不和它共用；名字空出来以后恢复
    #[tokio::test]
    async fn a_taken_name_is_retried_until_free() {
        let name = name();
        let squatter = pipesec::create(&name, true).unwrap();
        let tries = Arc::new(AtomicUsize::new(0));
        let (n, t) = (name.clone(), tries.clone());
        let server = tokio::spawn(serve(
            options(4),
            move |first| {
                t.fetch_add(1, Ordering::SeqCst);
                pipesec::create(&n, first)
            },
            |_| true,
            echo,
        ));
        while tries.load(Ordering::SeqCst) < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!server.is_finished());
        drop(squatter);
        assert_eq!(ask(&mut connect(&name).await, "hi").await.unwrap(), "hi");
        server.abort();
    }

    /// 服务上一次运行时连上的客户端一直不关，占不住名字：不用等它放手，照样建得成、照常服务
    #[tokio::test]
    async fn a_leftover_client_handle_does_not_block() {
        let name = name();
        let old = pipesec::create(&name, true).unwrap();
        let leftover = ClientOptions::new().open(&name).unwrap();
        old.connect().await.unwrap();
        drop(old);
        let n = name.clone();
        let server = tokio::spawn(serve(options(4), move |first| pipesec::create(&n, first), |_| true, echo));
        for _ in 0..3 {
            assert_eq!(ask(&mut connect(&name).await, "hi").await.unwrap(), "hi");
        }
        drop(leftover);
        server.abort();
    }

    /// 下一个实例一时建不成：断开这一个、过一会儿接着服务，不退出，名字也不空出来；断开的那个发来的请求不会算到
    /// 后来的人头上
    #[tokio::test]
    async fn failing_to_create_the_next_instance_is_not_fatal() {
        let name = name();
        let broken = Arc::new(AtomicBool::new(false));
        let (n, b) = (name.clone(), broken.clone());
        let server = tokio::spawn(serve(
            options(4),
            move |first| {
                if b.load(Ordering::SeqCst) {
                    return Err(io::Error::other("测试"));
                }
                pipesec::create(&n, first)
            },
            |_| true,
            echo,
        ));
        assert_eq!(ask(&mut connect(&name).await, "1").await.unwrap(), "1");
        broken.store(true, Ordering::SeqCst);
        assert!(ask(&mut connect(&name).await, "2").await.is_err());
        assert!(pipesec::create(&name, true).is_err(), "名字还在我们手里");
        broken.store(false, Ordering::SeqCst);
        assert_eq!(ask(&mut connect(&name).await, "3").await.unwrap(), "3");
        server.abort();
    }

    /// 核对不过的：不读、不交给处理的一方、不占名额，只回那句现成的话
    #[tokio::test]
    async fn refused_clients_are_never_read() {
        let name = name();
        let allow = Arc::new(AtomicBool::new(false));
        let handled = Arc::new(AtomicUsize::new(0));
        let (n, a, h) = (name.clone(), allow.clone(), handled.clone());
        let server = tokio::spawn(serve(
            options(1),
            move |first| pipesec::create(&n, first),
            move |_| a.load(Ordering::SeqCst),
            move |s| {
                h.fetch_add(1, Ordering::SeqCst);
                echo(s)
            },
        ));
        let mut held = Vec::new();
        for _ in 0..20 {
            // 什么都没发，也收得到拒绝
            let mut c = connect(&name).await;
            let said: String = read_request(&mut c, 64, Duration::from_secs(5)).await.unwrap();
            assert_eq!(said, "no");
            held.push(c);
        }
        assert_eq!(handled.load(Ordering::SeqCst), 0);
        // 被拒绝的一直不关，也不影响能用的人
        allow.store(true, Ordering::SeqCst);
        assert_eq!(ask(&mut connect(&name).await, "hi").await.unwrap(), "hi");
        assert_eq!(handled.load(Ordering::SeqCst), 1);
        server.abort();
    }

    /// 同时处理的有上限，超出的直接关；连上不说话的到时间就关，名额还回来
    #[tokio::test]
    async fn connections_are_capped_and_time_out() {
        let name = name();
        let n = name.clone();
        // 等得比 `echo` 久：第三个连上来时，前两个一定还占着名额，电脑忙的时候也一样
        let wait = Duration::from_secs(2);
        let slow = move |mut s: NamedPipeServer| async move {
            if let Ok(m) = read_request::<String>(&mut s, 64, wait).await {
                let _ = write_reply(&mut s, &m, IO_WAIT).await;
            }
        };
        let server = tokio::spawn(serve(options(2), move |first| pipesec::create(&n, first), |_| true, slow));
        let mut silent = [connect(&name).await, connect(&name).await];
        // 只发帧头，不发内容
        silent[0].write_all(&10u32.to_le_bytes()).await.unwrap();
        let mut third = connect(&name).await;
        let began = std::time::Instant::now();
        assert!(ask(&mut third, "3").await.is_err());
        assert!(began.elapsed() < wait / 2, "超出的应当马上关掉");
        for c in &mut silent {
            let mut b = [0u8; 1];
            let r = timeout(Duration::from_secs(5), c.read(&mut b)).await.expect("应当超时关闭");
            assert!(matches!(r, Ok(0) | Err(_)));
        }
        assert_eq!(ask(&mut connect(&name).await, "4").await.unwrap(), "4");
        server.abort();
    }

    /// 超过上限的长度读之前就拒绝；对方不说完就限时
    #[tokio::test]
    async fn requests_are_bounded_in_size_and_time() {
        let wait = Duration::from_millis(100);
        let (mut a, mut b) = tokio::io::duplex(1024);
        a.write_all(&65u32.to_le_bytes()).await.unwrap();
        let e = read_request::<String>(&mut b, 64, Duration::from_secs(60)).await.unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::Other);
        let (_a, mut b) = tokio::io::duplex(1024);
        let e = read_request::<String>(&mut b, 64, wait).await.unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::TimedOut);
        let (mut a, _b) = tokio::io::duplex(8);
        let e = write_reply(&mut a, &"x".repeat(100), wait).await.unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::TimedOut);
    }
}
