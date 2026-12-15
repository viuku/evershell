//! 用 russh 自带的服务端起一个回显 shell，验证 ssh-core 的握手、认证、PTY、收发、exec、
//! 心跳断线检测和终端输出回压。

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use russh::keys::ssh_key::LineEnding;
use russh::keys::ssh_key::private::{KeypairData, RsaKeypair};
use russh::keys::{Algorithm, PrivateKey, PublicKey};
use russh::server::{self, Msg, Server as _, Session};
use russh::{Channel, ChannelId, MethodKind, MethodSet, Pty};
use ssh_core::{
    Auth, Charset, ConnectConfig, Connection, Error, HostKey, HostKeyCheck, HostKeyProblem, KbdAnswers, KbdPrompt,
    KbdRequest, LegacyAlgorithm, LegacyKind, OUTPUT_ACK_BATCH, OUTPUT_HIGH_WATER, OutputAck, Prompter, Shell, ShellEvent,
    connect_tcp, known_hosts,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::oneshot;

/// 测试密钥在运行时现场生成，仓库里不放私钥
struct TestKeys {
    host: PrivateKey,
    ed25519: PrivateKey,
    rsa: PrivateKey,
}

fn keys() -> &'static TestKeys {
    static KEYS: OnceLock<TestKeys> = OnceLock::new();
    KEYS.get_or_init(|| {
        let mut rng = rand::rng();
        let rsa = RsaKeypair::random(&mut rng, 2048).unwrap();
        TestKeys {
            host: PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap(),
            ed25519: PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap(),
            rsa: PrivateKey::new(KeypairData::from(rsa), "test").unwrap(),
        }
    })
}

fn pem(key: &PrivateKey) -> String {
    key.to_openssh(LineEnding::LF).unwrap().to_string()
}

/// 服务端收到过哪些认证请求（只记方式，不记密码），按到达顺序
#[derive(Clone, Default)]
struct AuthLog(Arc<Mutex<Vec<&'static str>>>);

impl AuthLog {
    fn push(&self, method: &'static str) {
        self.0.lock().unwrap().push(method);
    }

    fn methods(&self) -> Vec<&'static str> {
        self.0.lock().unwrap().clone()
    }
}

/// 账号：tester 要密码 secret 或测试私钥；nopass 没设密码，
/// 像开了 PermitEmptyPasswords 的 OpenSSH 一样，在 none 这一步就放行
#[derive(Clone)]
struct EchoServer {
    allowed_keys: Vec<PublicKey>,
    /// 收到 Ctrl-C 时置位，让 flood 停下
    interrupted: Arc<AtomicBool>,
    auth_log: AuthLog,
}

impl server::Server for EchoServer {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for EchoServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<server::Auth, Self::Error> {
        self.auth_log.push("none");
        if user == "nopass" {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<server::Auth, Self::Error> {
        self.auth_log.push("password");
        if user == "tester" && password == "secret" {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn auth_publickey(&mut self, _: &str, key: server::VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        let key = key.public_key;
        if self.allowed_keys.iter().any(|k| k.key_data() == key.key_data()) {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.data(channel, format!("pty {term} {cols}x{rows}\r\n").into_bytes())?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.data(channel, format!("resize {cols}x{rows}\r\n").into_bytes())?;
        Ok(())
    }

    /// exec：把命令原样回显到 stdout，"ERR" 回显到 stderr，退出码 5
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, data.to_vec())?;
        session.extended_data(channel, 1, b"ERR".to_vec())?;
        session.exit_status_request(channel, 5)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    /// 像 OpenSSH 一样，对不认识的子系统回 failure
    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        _: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_failure(channel)?;
        Ok(())
    }

    async fn data(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        if data == b"exit\r" {
            session.exit_status_request(channel, 7)?;
            session.close(channel)?;
            return Ok(());
        }
        // 像 `yes` 一样不停地输出，窗口用完就等客户端补窗口；收到 Ctrl-C 停下并打印 STOPPED
        if data == b"flood\r" {
            let handle = session.handle();
            let interrupted = self.interrupted.clone();
            interrupted.store(false, Ordering::SeqCst);
            tokio::spawn(async move {
                let chunk = "y\r\n".repeat(4096).into_bytes();
                while !interrupted.load(Ordering::SeqCst) {
                    if handle.data(channel, chunk.clone()).await.is_err() {
                        return;
                    }
                }
                let _ = handle.data(channel, b"^C\r\nSTOPPED\r\n".to_vec()).await;
            });
            return Ok(());
        }
        if data == b"\x03" {
            self.interrupted.store(true, Ordering::SeqCst);
            return Ok(());
        }
        // 扮成 GBK 的服务器：「你好」的 GBK 是 C4 E3 BA C3，故意拆成两条消息发，第一个字被拆开
        if data == b"say-gbk\r" {
            session.data(channel, b"\xc4".to_vec())?;
            session.data(channel, b"\xe3\xba\xc3\r\n".to_vec())?;
            return Ok(());
        }
        if data == b"\xc4\xe3\xba\xc3" {
            session.data(channel, b"GOT-GBK\r\n".to_vec())?;
            return Ok(());
        }
        session.data(channel, data.to_vec())?;
        Ok(())
    }
}

async fn start_server() -> u16 {
    start_server_logged().await.0
}

/// 同 [`start_server`]，另外返回服务端收到的认证请求记录
async fn start_server_logged() -> (u16, AuthLog) {
    let config = Arc::new(server::Config {
        keys: vec![keys().host.clone()],
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let auth_log = AuthLog::default();
    let mut server = EchoServer {
        allowed_keys: vec![keys().ed25519.public_key().clone(), keys().rsa.public_key().clone()],
        interrupted: Arc::new(AtomicBool::new(false)),
        auth_log: auth_log.clone(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await });
    (port, auth_log)
}

/// 一直读，直到累计输出里出现 `needle`
async fn read_until(rx: &mut UnboundedReceiver<ShellEvent>, needle: &str) -> String {
    let mut out = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !out.contains(needle) {
            match rx.recv().await {
                Some(ShellEvent::Data(d)) => out.push_str(&String::from_utf8_lossy(&d)),
                other => panic!("在收到 {needle:?} 之前遇到 {other:?}，已收到: {out:?}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("等待 {needle:?} 超时，已收到: {out:?}"));
    out
}

fn accept_any() -> ConnectConfig {
    ConnectConfig::new(HostKeyCheck::AcceptAny)
}

async fn connect(port: u16, auth: Auth) -> ssh_core::Result<Connection> {
    connect_as(port, "tester", auth).await
}

async fn connect_as(port: u16, user: &str, auth: Auth) -> ssh_core::Result<Connection> {
    let stream = connect_tcp("127.0.0.1", port).await?;
    Connection::connect(stream, user, auth, &ConnectConfig::new(HostKeyCheck::AcceptAny)).await
}

async fn open_shell(conn: &Connection) -> (Shell, UnboundedReceiver<ShellEvent>) {
    conn.open_shell("xterm-256color", 80, 24).await.unwrap()
}

#[tokio::test]
async fn password_login_echo_resize_and_exit() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();

    let fp = conn.host_key_fingerprint().expect("应记录服务器指纹");
    assert!(fp.starts_with("SHA256:"), "{fp}");

    let (shell, mut rx) = open_shell(&conn).await;
    read_until(&mut rx, "pty xterm-256color 80x24").await;

    shell.write(b"hello").await.unwrap();
    read_until(&mut rx, "hello").await;

    shell.resize(120, 40).await.unwrap();
    read_until(&mut rx, "resize 120x40").await;

    shell.write(b"exit\r").await.unwrap();
    let exit = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(ShellEvent::Exit { code, .. }) = rx.recv().await {
                return code;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(exit, Some(7));

    // shell 结束了，连接还在，还能继续执行命令
    let out = conn.exec("after").await.unwrap();
    assert_eq!(out.stdout_lossy(), "after");
    conn.disconnect().await.unwrap();
}

#[tokio::test]
async fn wrong_password_is_auth_failed() {
    let (port, log) = start_server_logged().await;
    let err = connect(port, Auth::Password("nope".into())).await.err().unwrap();
    assert!(matches!(err, Error::AuthFailed(_)), "{err}");
    // 和 OpenSSH 一样先问一句要不要认证，再发密码
    assert_eq!(log.methods(), ["none", "password"]);
}

/// 密码留空，服务器不要密码：直接进去
#[tokio::test]
async fn empty_password_logs_in_when_server_needs_none() {
    let (port, log) = start_server_logged().await;
    let conn = connect_as(port, "nopass", Auth::Password(String::new())).await.unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    shell.write(b"no password").await.unwrap();
    read_until(&mut rx, "no password").await;
    assert_eq!(log.methods(), ["none"]);
    conn.disconnect().await.unwrap();
}

/// 服务器不要密码时，保存过的密码也不会发出去
#[tokio::test]
async fn saved_password_is_not_sent_when_server_needs_none() {
    let (port, log) = start_server_logged().await;
    connect_as(port, "nopass", Auth::Password("leftover".into())).await.unwrap();
    assert_eq!(log.methods(), ["none"]);
}

/// 密码留空，服务器要密码：认证失败，而且空密码不会真的发出去。
/// 发了的话服务器日志里会多一条密码错误，fail2ban 这类工具会算进封禁次数
#[tokio::test]
async fn empty_password_is_not_sent_to_server_that_needs_one() {
    let (port, log) = start_server_logged().await;
    let err = connect(port, Auth::Password(String::new())).await.err().unwrap();
    assert!(matches!(err, Error::AuthFailed(_)), "{err}");
    assert_eq!(log.methods(), ["none"]);
}

#[tokio::test]
async fn ed25519_and_rsa_key_login() {
    let port = start_server().await;
    for pem in [pem(&keys().ed25519), pem(&keys().rsa)] {
        let auth = Auth::PrivateKey { pem, passphrase: None, password: None };
        let conn = connect(port, auth).await.unwrap();
        let (shell, mut rx) = open_shell(&conn).await;
        shell.write(b"ping").await.unwrap();
        read_until(&mut rx, "ping").await;
        conn.disconnect().await.unwrap();
    }
}

#[tokio::test]
async fn exec_collects_stdout_stderr_and_exit_code() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let out = conn.exec("echo hi").await.unwrap();
    assert_eq!(out.stdout_lossy(), "echo hi");
    assert_eq!(out.stderr, b"ERR");
    assert_eq!(out.exit_code, Some(5));

    // 同一条连接上 shell 和 exec 可以并存
    let (shell, mut rx) = open_shell(&conn).await;
    let out = conn.exec("again").await.unwrap();
    assert_eq!(out.stdout_lossy(), "again");
    shell.write(b"still alive").await.unwrap();
    read_until(&mut rx, "still alive").await;

    // 延迟测的是开 channel 的往返，回环网络上应该很小但非负
    let ms = conn.ping().await.unwrap();
    assert!((0.0..1000.0).contains(&ms), "{ms}");

    // 关掉 shell channel 后收到 Exit，连接仍可用
    shell.close().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(rx.recv().await, Some(ShellEvent::Exit { .. }) | None) {}
    })
    .await
    .unwrap();
    assert_eq!(conn.exec("x").await.unwrap().exit_code, Some(5));
}

/// 回显服务端没有 sftp 子系统，应立刻报错而不是等超时
#[tokio::test]
async fn sftp_on_server_without_subsystem_fails_fast() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let err = tokio::time::timeout(Duration::from_secs(3), conn.sftp())
        .await
        .expect("不应等到超时")
        .err()
        .unwrap();
    assert!(err.to_string().contains("不支持 SFTP"), "{err}");
}

/// 连真实的 OpenSSH。默认跳过，设置环境变量后运行：
/// SSH_E2E_ADDR=127.0.0.1:2222 SSH_E2E_USER=me SSH_E2E_KEY=/path/to/key cargo test -p ssh-core real_openssh
#[tokio::test]
async fn real_openssh() {
    let (Ok(addr), Ok(user), Ok(key)) = (
        std::env::var("SSH_E2E_ADDR"),
        std::env::var("SSH_E2E_USER"),
        std::env::var("SSH_E2E_KEY"),
    ) else {
        eprintln!("跳过：未设置 SSH_E2E_ADDR / SSH_E2E_USER / SSH_E2E_KEY");
        return;
    };
    let (host, port) = addr.rsplit_once(':').unwrap();
    let stream = connect_tcp(host, port.parse().unwrap()).await.unwrap();
    let pem = std::fs::read_to_string(key).unwrap();
    let conn = Connection::connect(stream, &user, Auth::PrivateKey { pem, passphrase: None, password: None }, &accept_any())
        .await
        .unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    shell.write(b"stty size; echo M0_$((40+2))\r").await.unwrap();
    let out = read_until(&mut rx, "M0_42").await;
    assert!(out.contains("24 80"), "PTY 尺寸应为 24x80: {out:?}");
    shell.write(b"exit\r").await.unwrap();
}

// ---------- 心跳 ----------

/// 在客户端和服务器之间转发字节。`cut` 置位后两个方向的数据都扔掉、但连接不关，
/// 就像换 Wi-Fi、合盖睡眠、NAT 超时后那样：没有任何报错，只是再也收不到东西
async fn start_blackhole_proxy(target: u16) -> (u16, Arc<AtomicBool>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let cut = Arc::new(AtomicBool::new(false));
    let cut2 = cut.clone();
    tokio::spawn(async move {
        let (client, _) = listener.accept().await.unwrap();
        let server = TcpStream::connect(("127.0.0.1", target)).await.unwrap();
        let (cr, cw) = client.into_split();
        let (sr, sw) = server.into_split();
        tokio::spawn(pipe(cr, sw, cut2.clone()));
        tokio::spawn(pipe(sr, cw, cut2));
    });
    (port, cut)
}

async fn pipe(mut from: OwnedReadHalf, mut to: OwnedWriteHalf, cut: Arc<AtomicBool>) {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = match from.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        if cut.load(Ordering::SeqCst) {
            continue;
        }
        if to.write_all(&buf[..n]).await.is_err() {
            return;
        }
    }
}

#[tokio::test]
async fn keepalive_detects_silent_dead_link() {
    let port = start_server().await;
    let (proxy, cut) = start_blackhole_proxy(port).await;
    let stream = connect_tcp("127.0.0.1", proxy).await.unwrap();
    let cfg = ConnectConfig {
        keepalive_interval: Some(Duration::from_millis(200)),
        keepalive_max: 2,
        ..accept_any()
    };
    let conn = Connection::connect(stream, "tester", Auth::Password("secret".into()), &cfg)
        .await
        .unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    read_until(&mut rx, "pty").await;

    // 网络正常时服务器会回应心跳，空闲再久也不会误判断线
    tokio::time::sleep(Duration::from_millis(1500)).await;
    shell.write(b"still here").await.unwrap();
    read_until(&mut rx, "still here").await;

    cut.store(true, Ordering::SeqCst);
    let cut_at = Instant::now();
    let (code, reason) = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Some(ShellEvent::Exit { code, reason }) => return (code, reason),
                Some(ShellEvent::Data(_)) => {}
                None => panic!("没收到 Exit 就结束了"),
            }
        }
    })
    .await
    .expect("网络断了应该判定断线，而不是一直挂着");
    let elapsed = cut_at.elapsed();

    assert_eq!(code, None);
    let reason = reason.expect("断线要带原因");
    assert!(reason.contains("未收到服务器响应"), "{reason}");
    // 静默 200ms 发一次心跳，两次没回应、第三次到点判死：约 600ms
    assert!((Duration::from_millis(400)..Duration::from_secs(2)).contains(&elapsed), "{elapsed:?}");
}

#[tokio::test]
async fn closing_normally_has_no_reason() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    shell.write(b"exit\r").await.unwrap();
    let reason = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(ShellEvent::Exit { reason, .. }) = rx.recv().await {
                return reason;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(reason, None, "正常退出不应显示断线原因");

    // 自己断开整条连接也不算异常
    let (_shell, mut rx) = open_shell(&conn).await;
    conn.disconnect().await.unwrap();
    let reason = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Some(ShellEvent::Exit { reason, .. }) => return reason,
                Some(_) => {}
                None => return None,
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(reason, None);
}

// ---------- 回压 ----------

/// 模拟界面：按 `bytes_per_sec` 的速度“画”收到的输出，和前端一样攒够一批再回执。
/// 顺便记下排队等着画的消息最多有几条
struct SlowTerminal {
    ack: OutputAck,
    bytes_per_sec: f64,
    pending_ack: usize,
    max_queued: usize,
    /// 收到过几条输出（每条是服务器发来的一个 SSH 数据包）
    chunks: usize,
    /// 欠下的“画字时间”。OpenSSH 每条消息只有一两 KB，逐条 sleep 会被定时器的 1ms 精度拖成龟速，
    /// 攒够几毫秒再睡一次，平均速度才准
    owed: Duration,
}

impl SlowTerminal {
    fn new(ack: OutputAck, bytes_per_sec: f64) -> Self {
        Self { ack, bytes_per_sec, pending_ack: 0, max_queued: 0, chunks: 0, owed: Duration::ZERO }
    }

    async fn take(&mut self, data: &[u8]) {
        self.owed += Duration::from_secs_f64(data.len() as f64 / self.bytes_per_sec);
        if self.owed >= Duration::from_millis(5) {
            let started = Instant::now();
            tokio::time::sleep(self.owed).await;
            self.owed = self.owed.saturating_sub(started.elapsed());
        }
        self.pending_ack += data.len();
        if self.pending_ack >= OUTPUT_ACK_BATCH {
            self.ack.ack(self.pending_ack);
            self.pending_ack = 0;
        }
    }

    /// 一直收，直到输出里出现 `needle`（或 `limit` 到时），返回收到的字节数
    async fn until(&mut self, rx: &mut UnboundedReceiver<ShellEvent>, needle: &str, limit: Duration) -> usize {
        let mut tail = String::new();
        let mut total = 0;
        let deadline = Instant::now() + limit;
        loop {
            // 数据源源不断时 timeout(0, recv) 也会立刻拿到数据，得自己看钟
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                assert!(needle.is_empty(), "等 {needle:?} 超时");
                return total;
            }
            self.max_queued = self.max_queued.max(rx.len());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Some(ShellEvent::Data(d))) => {
                    total += d.len();
                    self.chunks += 1;
                    self.take(&d).await;
                    tail.push_str(&String::from_utf8_lossy(&d));
                    if !needle.is_empty() && tail.contains(needle) {
                        return total;
                    }
                    // 只留末尾一点，够匹配就行
                    if tail.len() > 4096 {
                        tail = tail.split_off(tail.len() - 64);
                    }
                }
                Ok(other) => panic!("意外的事件 {other:?}"),
                Err(_) => {
                    assert!(needle.is_empty(), "等 {needle:?} 超时");
                    return total;
                }
            }
        }
    }
}

#[tokio::test]
async fn unacked_output_pauses_reading() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    read_until(&mut rx, "pty").await;

    shell.write(b"flood\r").await.unwrap();
    // 一直不回执：收到的量停在水位线附近，不会无限涨
    let mut got = 0;
    while let Ok(Some(ShellEvent::Data(d))) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
        got += d.len();
    }
    assert!(
        (OUTPUT_HIGH_WATER..=OUTPUT_HIGH_WATER + 64 * 1024).contains(&got),
        "不回执时应停在 {OUTPUT_HIGH_WATER} 字节附近，实际 {got}"
    );

    // 一回执就继续
    shell.output_ack().ack(got);
    let more = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap();
    assert!(matches!(more, Some(ShellEvent::Data(_))), "{more:?}");

    // 暂停着也能正常关掉（关之前放开限速）
    shell.output_ack().release();
    conn.disconnect().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(rx.recv().await, Some(ShellEvent::Exit { .. }) | None) {}
    })
    .await
    .expect("暂停时关闭不应卡住");
}

#[tokio::test]
async fn ctrl_c_stops_flood_quickly_with_slow_terminal() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    read_until(&mut rx, "pty").await;

    // 界面每秒只画 10 MB（xterm.js 的保守速度）
    let mut term = SlowTerminal::new(shell.output_ack(), 10e6);
    shell.write(b"flood\r").await.unwrap();
    term.until(&mut rx, "", Duration::from_secs(2)).await;

    shell.write(b"\x03").await.unwrap();
    let pressed = Instant::now();
    term.until(&mut rx, "STOPPED", Duration::from_secs(10)).await;
    let latency = pressed.elapsed();

    assert!(latency < Duration::from_secs(1), "Ctrl-C 后 {latency:?} 才停");
    // 每条最多 16 KB，水位线 256 KB：排队的不该超过二十来条
    assert!(term.max_queued <= OUTPUT_HIGH_WATER / (12 * 1024) + 4, "排队 {} 条", term.max_queued);
}

/// 连本机 OpenSSH 跑真的 `yes`：界面按 10 MB/s 画、按批回执，跑 10 秒后按 Ctrl-C，1 秒内要停。
/// 设置 SSH_E2E_* 后运行（见 real_openssh）。EVERSHELL_NO_FLOW=1 时不限速，用来对比改之前的表现；
/// EVERSHELL_YES_CMD 换掉 `yes`（比如 `yes | cat`，兼容性矩阵拿它对比一行一写和整块写，见 docs/handbook/compatibility.md）
#[tokio::test]
async fn real_openssh_yes_then_ctrl_c() {
    let (Ok(addr), Ok(user), Ok(key)) = (
        std::env::var("SSH_E2E_ADDR"),
        std::env::var("SSH_E2E_USER"),
        std::env::var("SSH_E2E_KEY"),
    ) else {
        eprintln!("跳过：未设置 SSH_E2E_ADDR / SSH_E2E_USER / SSH_E2E_KEY");
        return;
    };
    let secs: u64 = std::env::var("EVERSHELL_YES_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(10);
    let no_flow = std::env::var("EVERSHELL_NO_FLOW").is_ok();
    let cmd = std::env::var("EVERSHELL_YES_CMD").unwrap_or_else(|_| "yes".into());
    let (host, port) = addr.rsplit_once(':').unwrap();
    let stream = connect_tcp(host, port.parse().unwrap()).await.unwrap();
    let pem = std::fs::read_to_string(key).unwrap();
    let conn = Connection::connect(stream, &user, Auth::PrivateKey { pem, passphrase: None, password: None }, &accept_any())
        .await
        .unwrap();
    let (shell, mut rx) = open_shell(&conn).await;
    if no_flow {
        shell.output_ack().release();
    }
    let mut term = SlowTerminal::new(shell.output_ack(), 10e6);
    shell.write(format!("stty -echoctl; {cmd}\r").as_bytes()).await.unwrap();
    let during = term.until(&mut rx, "", Duration::from_secs(secs)).await;
    let chunks_during = term.chunks;

    // Ctrl-C 之后马上打一行标记，看到标记就说明 yes 已经停了、积压的输出也画完了
    shell.write(b"\x03").await.unwrap();
    let pressed = Instant::now();
    shell.write(b"echo FLOW_$((40+2))_DONE\r").await.unwrap();
    let after = term.until(&mut rx, "FLOW_42_DONE", Duration::from_secs(120)).await;
    let latency = pressed.elapsed();
    let chunks_after = term.chunks - chunks_during;
    eprintln!(
        "{cmd} {secs} 秒：期间画了 {:.1} MB（平均每条 {} 字节），按 Ctrl-C 后又画了 {:.1} MB（{chunks_after} 条）、\
         用了 {latency:?}；最多排队 {} 条{}",
        during as f64 / 1e6,
        during / chunks_during.max(1),
        after as f64 / 1e6,
        term.max_queued,
        if no_flow { "（未限速）" } else { "" }
    );
    shell.write(b"exit\r").await.unwrap();
    if !no_flow {
        assert!(latency < Duration::from_secs(1), "Ctrl-C 后 {latency:?} 才停");
    }
}

// ---------- 指纹校验 ----------

async fn connect_checked(port: u16, known_hosts: &str) -> ssh_core::Result<Connection> {
    let stream = connect_tcp("127.0.0.1", port).await?;
    let cfg = ConnectConfig::new(HostKeyCheck::KnownHosts {
        host: "127.0.0.1".into(),
        port,
        known_hosts: known_hosts.into(),
    });
    Connection::connect(stream, "tester", Auth::Password("secret".into()), &cfg).await
}

fn server_host_key() -> HostKey {
    HostKey::from_public_key(keys().host.public_key())
}

#[tokio::test]
async fn unknown_server_stops_before_password_is_sent() {
    let (port, log) = start_server_logged().await;
    let err = connect_checked(port, "").await.err().expect("没记过的服务器不能直接连上");
    let Error::HostKey(problem) = err else { panic!("应是指纹问题：{err}") };
    let HostKeyProblem::Unknown { host, port: p, key, other_types } = *problem else {
        panic!("应是首次连接：{problem}");
    };
    assert_eq!((host.as_str(), p), ("127.0.0.1", port));
    assert_eq!(key, server_host_key());
    assert!(other_types.is_empty());
    assert_eq!(log.methods().iter().filter(|m| **m == "password").count(), 0, "指纹没确认之前不能把密码发出去");

    // 记下以后就能连上，密码这时才发出去
    let line = known_hosts::line_for("127.0.0.1", port, &key);
    let conn = connect_checked(port, &format!("# 别的记录\nother.example {}\n{line}\n", key.openssh)).await.unwrap();
    assert_eq!(conn.host_key_fingerprint(), Some(key.fingerprint.as_str()));
    assert_eq!(log.methods().iter().filter(|m| **m == "password").count(), 1);
}

#[tokio::test]
async fn changed_or_revoked_key_is_blocked() {
    let (port, log) = start_server_logged().await;
    // 记录里同一台服务器是另一把 Ed25519：指纹变了
    let other = HostKey::from_public_key(keys().ed25519.public_key());
    let recorded = known_hosts::line_for("127.0.0.1", port, &other);
    let Error::HostKey(problem) = connect_checked(port, &recorded).await.err().unwrap() else {
        panic!("应是指纹问题");
    };
    match *problem {
        HostKeyProblem::Changed { key, recorded: r, .. } => {
            assert_eq!(key, server_host_key());
            assert_eq!(r.len(), 1);
            assert_eq!(r[0].key, other);
            assert_eq!(r[0].line, recorded);
            assert!(r[0].exact);
        }
        e => panic!("应是指纹变了：{e}"),
    }

    // 吊销：哪怕同时也记着它，也不能连
    let host = server_host_key();
    let kh = format!("{}\n@revoked * {}\n", known_hosts::line_for("127.0.0.1", port, &host), host.openssh);
    let err = connect_checked(port, &kh).await.err().unwrap();
    assert!(matches!(&err, Error::HostKey(p) if matches!(**p, HostKeyProblem::Revoked { .. })), "{err}");
    assert_eq!(log.methods().iter().filter(|m| **m == "password").count(), 0, "被拦下时不能发出密码");
}

#[test]
fn host_key_problem_serializes_for_the_ui() {
    let key = server_host_key();
    let json = serde_json::to_value(HostKeyProblem::Unknown {
        host: "h".into(),
        port: 22,
        key: key.clone(),
        other_types: vec![],
    })
    .unwrap();
    assert_eq!(json["kind"], "unknown");
    assert_eq!(json["key"]["fingerprint"], key.fingerprint.as_str());
    assert_eq!(json["otherTypes"], serde_json::json!([]));
}

// ---------- 认证方式、报错文字 ----------

/// 键盘交互（RFC 4256）时服务器怎么问。答对是指：密码 secret、验证码 123456
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Kbd {
    /// 不接受键盘交互
    #[default]
    Reject,
    /// 走 PAM、只用键盘交互问一次密码
    Password,
    /// 问一次验证码
    Otp,
    /// 先问密码、再问验证码（两轮）
    PasswordThenOtp,
    /// 先来一轮没有提示的，再一轮问两项：回显的用户代码 alice、不回显的 PIN 0000
    TwoPrompts,
    /// 名称、说明、提示里带控制字符和改变文字方向的字符，答 1
    Nasty,
    /// pam_oath 那种「One-time password」，答 654321（不能拿登录密码去答）
    Oath,
}

/// 认证方式受限的服务端：只接受 `methods` 里的方式。`after_key` 不为空时私钥只算过一半，
/// 还要密码 secret（OpenSSH 的 `AuthenticationMethods publickey,password`）或键盘交互
/// （`publickey,keyboard-interactive`）
#[derive(Clone)]
struct GateServer {
    after_key: Option<MethodKind>,
    key_ok: bool,
    kbd: Kbd,
    /// 这次键盘交互问到第几轮
    kbd_round: usize,
    auth_log: AuthLog,
}

impl GateServer {
    /// 这一步过了：私钥之后才轮到它、私钥还没过的，算没过
    fn pass(&self, method: MethodKind) -> server::Auth {
        if self.after_key == Some(method) && !self.key_ok {
            return server::Auth::reject();
        }
        server::Auth::Accept
    }
}

fn ask(name: &'static str, instructions: &'static str, prompts: &[(&'static str, bool)]) -> server::Auth {
    server::Auth::Partial {
        name: name.into(),
        instructions: instructions.into(),
        prompts: Cow::Owned(prompts.iter().map(|&(p, echo)| (Cow::Borrowed(p), echo)).collect()),
    }
}

impl server::Server for GateServer {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for GateServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        self.auth_log.push("none");
        Ok(server::Auth::reject())
    }

    async fn auth_password(&mut self, _: &str, password: &str) -> Result<server::Auth, Self::Error> {
        self.auth_log.push("password");
        // 和 OpenSSH 一样，密码不对时仍列出密码，可以再试
        Ok(match self.pass(MethodKind::Password) {
            server::Auth::Accept if password == "secret" => server::Auth::Accept,
            _ => server::Auth::Reject {
                proceed_with_methods: Some(MethodSet::from(&[MethodKind::Password][..])),
                partial_success: false,
            },
        })
    }

    async fn auth_publickey(&mut self, _: &str, key: server::VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        let key = key.public_key;
        self.auth_log.push("publickey");
        if key.key_data() != keys().ed25519.public_key().key_data() {
            return Ok(server::Auth::reject());
        }
        if let Some(next) = self.after_key {
            self.key_ok = true;
            return Ok(server::Auth::Reject {
                proceed_with_methods: Some(MethodSet::from(&[next][..])),
                partial_success: true,
            });
        }
        Ok(server::Auth::Accept)
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _: &str,
        _: &str,
        response: Option<server::Response<'a>>,
    ) -> Result<server::Auth, Self::Error> {
        let answers: Option<Vec<String>> = response.map(|r| r.map(|b| String::from_utf8_lossy(&b).into_owned()).collect());
        if answers.is_none() {
            self.kbd_round = 0;
            self.auth_log.push("keyboard-interactive");
        }
        let round = self.kbd_round;
        self.kbd_round += 1;
        let answers: Vec<&str> = answers.iter().flatten().map(String::as_str).collect();
        let done = self.pass(MethodKind::KeyboardInteractive);
        Ok(match (self.kbd, round, answers.as_slice()) {
            (Kbd::Password | Kbd::PasswordThenOtp, 0, _) => ask("", "", &[("Password: ", false)]),
            (Kbd::Password, 1, ["secret"]) => done,
            (Kbd::Otp, 0, _) => ask("Two-factor authentication", "Open the app to get a code.", &[("Verification code: ", false)]),
            (Kbd::Otp, 1, ["123456"]) => done,
            (Kbd::PasswordThenOtp, 1, ["secret"]) => ask("", "", &[("Verification code: ", false)]),
            (Kbd::PasswordThenOtp, 2, ["123456"]) => done,
            (Kbd::TwoPrompts, 0, _) => ask("", "", &[]),
            (Kbd::TwoPrompts, 1, []) => ask("", "", &[("User code: ", true), ("PIN: ", false)]),
            (Kbd::TwoPrompts, 2, ["alice", "0000"]) => done,
            (Kbd::Nasty, 0, _) => ask("\x1b]0;pwned\x07Login", "line1\r\nline2\x1b[2J\u{202E}end", &[("Code:\x07 ", false)]),
            (Kbd::Nasty, 1, ["1"]) => done,
            (Kbd::Oath, 0, _) => ask("", "", &[("One-time password (OATH) for `tester': ", false)]),
            (Kbd::Oath, 1, ["654321"]) => done,
            _ => server::Auth::reject(),
        })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }
}

async fn start_gate(methods: &[MethodKind], after_key: Option<MethodKind>, kbd: Kbd) -> (u16, AuthLog) {
    let config = Arc::new(server::Config {
        keys: vec![keys().host.clone()],
        methods: MethodSet::from(methods),
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let auth_log = AuthLog::default();
    let mut server = GateServer { after_key, key_ok: false, kbd, kbd_round: 0, auth_log: auth_log.clone() };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await });
    (port, auth_log)
}

fn key_auth(password: Option<&str>) -> Auth {
    Auth::PrivateKey { pem: pem(&keys().ed25519), passphrase: None, password: password.map(str::to_owned) }
}

/// 密码不对、私钥不对的报错以「认证失败」开头（界面据此弹框要密码）
#[tokio::test]
async fn wrong_credentials_say_which() {
    let port = start_server().await;
    let err = connect(port, Auth::Password("nope".into())).await.err().unwrap();
    assert_eq!(err.to_string(), "认证失败：用户名或密码不正确");
    let stranger = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let auth = Auth::PrivateKey { pem: pem(&stranger), passphrase: None, password: None };
    let err = connect(port, auth).await.err().unwrap();
    assert_eq!(err.to_string(), "认证失败：服务器不接受该私钥，或用户名不正确");
}

/// 服务器不接受密码：说清楚它接受什么，密码不发出去；不带密码时也不能报「认证失败」，否则界面会白问一遍密码
#[tokio::test]
async fn server_that_only_takes_keys_is_explained() {
    let (port, log) = start_gate(&[MethodKind::PublicKey], None, Kbd::Reject).await;
    for auth in [Auth::Password("secret".into()), Auth::Password(String::new())] {
        let err = connect(port, auth).await.err().unwrap();
        assert!(matches!(err, Error::AuthUnsupported(_)), "{err}");
        assert_eq!(err.to_string(), "服务器不接受密码登录，仅允许：公钥");
    }
    assert_eq!(log.methods(), ["none", "none"], "密码不应发出去");
}

/// 用户选了私钥、服务器不接受私钥：说明它接受什么，不自动改走键盘交互
#[tokio::test]
async fn key_not_accepted_does_not_fall_back_to_keyboard_interactive() {
    let (port, log) = start_gate(&[MethodKind::Password, MethodKind::KeyboardInteractive], None, Kbd::Password).await;
    let err = connect(port, key_auth(None)).await.err().unwrap();
    assert_eq!(err.to_string(), "服务器不接受私钥登录，仅允许：密码、键盘交互");
    assert_eq!(log.methods(), ["none"]);
}

/// 私钥过了、服务器还要密码：有密码就接着用密码，没有就让界面问密码
#[tokio::test]
async fn key_then_password() {
    let (port, log) = start_gate(&[MethodKind::PublicKey], Some(MethodKind::Password), Kbd::Reject).await;
    let conn = connect(port, key_auth(Some("secret"))).await.unwrap();
    conn.disconnect().await.unwrap();
    assert_eq!(log.methods(), ["none", "publickey", "password"]);

    let err = connect(port, key_auth(None)).await.err().unwrap();
    assert!(matches!(err, Error::KeyNeedsPassword), "{err}");
    assert_eq!(err.to_string(), "私钥已通过验证，服务器还要求输入密码");
    let err = connect(port, key_auth(Some("nope"))).await.err().unwrap();
    assert_eq!(err.to_string(), "认证失败：用户名或密码不正确");
}

// ---------- 键盘交互（二次验证） ----------

/// 扮演界面：收到提问记下来，过 `delay` 按 `answer` 回答（None 表示点了取消）
fn fake_user(
    delay: Duration,
    answer: impl Fn(&KbdRequest) -> Option<Vec<&'static str>> + Send + 'static,
) -> (Prompter, Arc<Mutex<Vec<KbdRequest>>>) {
    let (prompter, mut questions) = Prompter::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Some(q) = questions.recv().await {
            log.lock().unwrap().push(q.request.clone());
            let reply = answer(&q.request).map(|a| KbdAnswers::new(a.into_iter().map(str::to_owned).collect()));
            tokio::time::sleep(delay).await;
            let _ = q.reply.send(reply);
        }
    });
    (prompter, seen)
}

async fn connect_kbd(port: u16, auth: Auth, prompter: Option<Prompter>) -> ssh_core::Result<Connection> {
    let cfg = ConnectConfig { prompter, ..accept_any() };
    let stream = connect_tcp("127.0.0.1", port).await?;
    Connection::connect(stream, "tester", auth, &cfg).await
}

fn otp_user() -> (Prompter, Arc<Mutex<Vec<KbdRequest>>>) {
    fake_user(Duration::ZERO, |_| Some(vec!["123456"]))
}

/// 只用键盘交互问密码的服务器（走 PAM、关了密码认证）：用保存的密码自动回答，不打扰用户
#[tokio::test]
async fn keyboard_interactive_password_is_answered_with_saved_password() {
    let (port, log) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::Password).await;
    let (prompter, seen) = otp_user();
    let conn = connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.unwrap();
    conn.disconnect().await.unwrap();
    assert!(seen.lock().unwrap().is_empty(), "不应问用户");
    assert_eq!(log.methods(), ["none", "keyboard-interactive"]);

    // 密码不对：和密码认证一样报「用户名或密码不正确」，只试一次
    let err = connect_kbd(port, Auth::Password("nope".into()), None).await.err().unwrap();
    assert_eq!(err.to_string(), "认证失败：用户名或密码不正确");

    // 没带密码：交给界面照“要密码”的流程问（能记住密码），不弹二次验证框
    let (prompter, seen) = otp_user();
    let err = connect_kbd(port, Auth::Password(String::new()), Some(prompter)).await.err().unwrap();
    assert_eq!(err.to_string(), "认证失败：服务器要求输入密码");
    assert!(seen.lock().unwrap().is_empty());
}

/// 问验证码：交给界面，答对连上；答错、取消、没接界面各有说明
#[tokio::test]
async fn keyboard_interactive_code_goes_to_the_user() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::Otp).await;
    let (prompter, seen) = otp_user();
    connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.unwrap();
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        [KbdRequest {
            name: "Two-factor authentication".into(),
            instructions: "Open the app to get a code.".into(),
            prompts: vec![KbdPrompt { prompt: "Verification code: ".into(), echo: false }],
        }]
    );

    // 不带密码也一样问（验证码不是密码）
    let (prompter, _) = otp_user();
    connect_kbd(port, Auth::Password(String::new()), Some(prompter)).await.unwrap();

    let (prompter, _) = fake_user(Duration::ZERO, |_| Some(vec!["000000"]));
    let err = connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.err().unwrap();
    assert!(matches!(err, Error::AuthFailed(_)), "{err}");
    assert_eq!(err.to_string(), "认证失败：验证信息不正确");

    let (prompter, _) = fake_user(Duration::ZERO, |_| None);
    let err = connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.err().unwrap();
    assert!(matches!(err, Error::AuthCancelled), "{err}");
    assert_eq!(err.to_string(), "已取消验证");

    let err = connect_kbd(port, Auth::Password("secret".into()), None).await.err().unwrap();
    assert_eq!(err.to_string(), "服务器要求键盘交互认证（常用于二次验证），当前连接无法输入验证信息");

    // 回答的个数不对
    let (prompter, _) = fake_user(Duration::ZERO, |_| Some(vec!["1", "2"]));
    let err = connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.err().unwrap();
    assert!(err.to_string().starts_with("回答的数量与服务器的提示不一致"), "{err}");
}

/// 先问密码再问验证码：密码自动答，只有验证码问用户
#[tokio::test]
async fn keyboard_interactive_password_then_code() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::PasswordThenOtp).await;
    let (prompter, seen) = otp_user();
    connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].prompts[0].prompt, "Verification code: ");
}

/// 没有提示的一轮自动回空；一轮问两项，回显的标出来
#[tokio::test]
async fn keyboard_interactive_empty_round_and_two_prompts() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::TwoPrompts).await;
    let (prompter, seen) = fake_user(Duration::ZERO, |_| Some(vec!["alice", "0000"]));
    connect_kbd(port, Auth::Password(String::new()), Some(prompter)).await.unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1, "没有提示的那一轮不该问用户");
    let echoes: Vec<bool> = seen[0].prompts.iter().map(|p| p.echo).collect();
    assert_eq!(echoes, [true, false]);
}

/// 服务器给的文字是不可信的：控制字符、改变文字方向的字符删掉，换行留着
#[tokio::test]
async fn keyboard_interactive_text_is_cleaned() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::Nasty).await;
    let (prompter, seen) = fake_user(Duration::ZERO, |_| Some(vec!["1"]));
    connect_kbd(port, Auth::Password(String::new()), Some(prompter)).await.unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].name, "]0;pwnedLogin");
    assert_eq!(seen[0].instructions, "line1\nline2[2Jend");
    assert_eq!(seen[0].prompts[0].prompt, "Code: ");
}

/// 一次性密码的提示不拿登录密码去答
#[tokio::test]
async fn one_time_password_prompt_is_not_the_login_password() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::Oath).await;
    let (prompter, seen) = fake_user(Duration::ZERO, |_| Some(vec!["654321"]));
    connect_kbd(port, Auth::Password("secret".into()), Some(prompter)).await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// 私钥之后问验证码（最常见的二次验证）；私钥之后键盘交互问密码，没带密码时让界面问密码
#[tokio::test]
async fn key_then_keyboard_interactive() {
    let (port, log) = start_gate(&[MethodKind::PublicKey], Some(MethodKind::KeyboardInteractive), Kbd::Otp).await;
    let (prompter, seen) = otp_user();
    connect_kbd(port, key_auth(None), Some(prompter)).await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(log.methods(), ["none", "publickey", "keyboard-interactive"]);

    let (port, _) = start_gate(&[MethodKind::PublicKey], Some(MethodKind::KeyboardInteractive), Kbd::Password).await;
    let err = connect_kbd(port, key_auth(None), None).await.err().unwrap();
    assert!(matches!(err, Error::KeyNeedsPassword), "{err}");
    connect_kbd(port, key_auth(Some("secret")), None).await.unwrap();
}

/// 等用户输入不算进认证的时限；每次提问最多等 prompt_timeout
#[tokio::test]
async fn keyboard_interactive_time_limits() {
    let (port, _) = start_gate(&[MethodKind::KeyboardInteractive], None, Kbd::Otp).await;
    let (prompter, _) = fake_user(Duration::from_millis(600), |_| Some(vec!["123456"]));
    let cfg = ConnectConfig { prompter: Some(prompter), auth_timeout: Duration::from_millis(400), ..accept_any() };
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    Connection::connect(stream, "tester", Auth::Password(String::new()), &cfg).await.unwrap();

    // 一直不回答：问题拿着不放
    let (prompter, mut questions) = Prompter::new();
    let held = tokio::spawn(async move {
        let q = questions.recv().await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        drop(q);
    });
    let cfg = ConnectConfig { prompter: Some(prompter), prompt_timeout: Duration::from_millis(300), ..accept_any() };
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    let started = Instant::now();
    let err = Connection::connect(stream, "tester", Auth::Password(String::new()), &cfg).await.err().unwrap();
    assert!(matches!(err, Error::Timeout(_)), "{err}");
    assert!(err.to_string().ends_with("内未输入验证信息，已取消连接"), "{err}");
    assert!(started.elapsed() < Duration::from_secs(3));
    held.abort();
}

// ---------- 终端类型、字符编码 ----------

/// TERM 按设置发给服务器；GBK 的服务器：输出（字被拆在两条消息里）转成 UTF-8，输入转成 GBK 再发
#[tokio::test]
async fn term_type_and_gbk_charset() {
    let port = start_server().await;
    let conn = connect(port, Auth::Password("secret".into())).await.unwrap();
    let (shell, mut rx) = conn.open_shell_with("vt100", Charset::Gbk, 80, 24).await.unwrap();
    read_until(&mut rx, "pty vt100 80x24").await;

    shell.write(b"say-gbk\r").await.unwrap();
    read_until(&mut rx, "你好\r\n").await;

    // 服务器收到的是 GBK 的「你好」才回 GOT-GBK
    shell.write("你好".as_bytes()).await.unwrap();
    read_until(&mut rx, "GOT-GBK").await;

    // UTF-8 时原样收发：服务器发的 GBK 字节终端会显示成乱码，不该被“修好”
    let (shell, mut rx) = conn.open_shell_with("xterm", Charset::Utf8, 80, 24).await.unwrap();
    read_until(&mut rx, "pty xterm 80x24").await;
    shell.write(b"say-gbk\r").await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !raw.ends_with(b"\r\n") {
            match rx.recv().await {
                Some(ShellEvent::Data(d)) => raw.extend_from_slice(&d),
                other => panic!("{other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(raw, b"\xc4\xe3\xba\xc3\r\n");
}

#[test]
fn keepalive_and_term_settings() {
    let mut cfg = accept_any();
    cfg.set_keepalive_secs(0);
    assert_eq!(cfg.keepalive_interval, None);
    cfg.set_keepalive_secs(30);
    assert_eq!(cfg.keepalive_interval, Some(Duration::from_secs(30)));
    cfg.set_keepalive_secs(1_000_000);
    assert_eq!(cfg.keepalive_interval, Some(Duration::from_secs(u64::from(ssh_core::MAX_KEEPALIVE_SECS))));
    assert_eq!(cfg.keepalive_max, 3, "判断断线的次数不变");

    for t in ssh_core::TERM_TYPES {
        assert_eq!(ssh_core::term_type(t).unwrap(), t);
    }
    let err = ssh_core::term_type("xterm\r\nevil").err().unwrap();
    assert_eq!(err.to_string(), "不支持的终端类型：xterm\\r\\nevil");
}

/// 私钥要口令、口令不对：用私钥库里那套中文说明，不带英文原文
#[tokio::test]
async fn locked_key_errors_in_chinese() {
    let port = start_server().await;
    let locked = keys().ed25519.encrypt(&mut rand::rng(), "pw").unwrap();
    let locked = pem(&locked);
    let with = |passphrase: Option<&str>| Auth::PrivateKey {
        pem: locked.clone(),
        passphrase: passphrase.map(str::to_owned),
        password: None,
    };
    let err = connect(port, with(None)).await.err().unwrap();
    assert_eq!(err.to_string(), "无法使用私钥：该私钥已设置口令，请输入口令");
    let err = connect(port, with(Some("wrong"))).await.err().unwrap();
    assert_eq!(err.to_string(), "无法使用私钥：口令不正确");
    connect(port, with(Some("pw"))).await.unwrap().disconnect().await.unwrap();
}

// ---------- 连接超时、取消 ----------

/// 一个只收不回的服务端：`hello` 不为空时先发这一行（假装回了 SSH 版本信息），之后一直读，
/// 读到连接被关掉时通过返回的接收端报告
async fn start_silent(hello: &'static [u8]) -> (u16, oneshot::Receiver<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (closed_tx, closed_rx) = oneshot::channel();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        sock.write_all(hello).await.unwrap();
        let mut buf = [0u8; 4096];
        while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {}
        let _ = closed_tx.send(());
    });
    (port, closed_rx)
}

fn quick_handshake() -> ConnectConfig {
    let mut cfg = accept_any();
    cfg.handshake_timeout = Duration::from_millis(300);
    cfg
}

/// 端口通但不回 SSH 版本信息：在时限内报错，不会一直停在「正在连接」
#[tokio::test]
async fn silent_server_times_out() {
    let (port, closed) = start_silent(b"").await;
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    let started = Instant::now();
    let err = Connection::connect(stream, "tester", Auth::Password("x".into()), &quick_handshake()).await.err().unwrap();
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    assert!(err.to_string().ends_with("秒内未发送 SSH 标识，对方可能不是 SSH 服务，或网络不稳定"), "{err}");
    tokio::time::timeout(Duration::from_secs(2), closed).await.expect("超时后连接应已关掉").unwrap();
}

/// 回了版本信息、密钥交换卡住：russh 已经把会话放进后台任务，超时后它也要结束、把连接关掉
#[tokio::test]
async fn stalled_key_exchange_leaves_nothing_behind() {
    let (port, closed) = start_silent(b"SSH-2.0-Stall_1.0\r\n").await;
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    let err = Connection::connect(stream, "tester", Auth::Password("x".into()), &quick_handshake()).await.err().unwrap();
    assert!(err.to_string().ends_with("秒内未完成加密方式的协商，网络可能不稳定"), "{err}");
    tokio::time::timeout(Duration::from_secs(2), closed).await.expect("后台的会话任务应已结束、关掉连接").unwrap();
}

/// 连接中途取消（关掉还在连接的标签）：丢掉 connect 的 future，后台任务一样结束
#[tokio::test]
async fn dropped_connect_leaves_nothing_behind() {
    let (port, closed) = start_silent(b"SSH-2.0-Stall_1.0\r\n").await;
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    let cfg = accept_any();
    let connecting = Connection::connect(stream, "tester", Auth::Password("x".into()), &cfg);
    assert!(tokio::time::timeout(Duration::from_millis(300), connecting).await.is_err());
    tokio::time::timeout(Duration::from_secs(2), closed).await.expect("取消后连接应已关掉").unwrap();
}

// ---------- 报错写明断在哪一步 ----------

/// 服务端怎么断开
#[derive(Clone, Copy)]
enum Hangup {
    /// 正常关闭（发 FIN），之后把客户端发来的读完，免得系统因为有没读的数据改发 RST
    Close,
    /// 读到客户端的版本行后直接重置（SO_LINGER 0）
    Reset,
}

/// 接受连接，`hello` 不为空时先发这一行，然后按 `how` 断开
async fn start_hangup(hello: &'static [u8], how: Hangup) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        sock.write_all(hello).await.unwrap();
        let mut buf = [0u8; 4096];
        match how {
            Hangup::Close => {
                sock.shutdown().await.unwrap();
                while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {}
            }
            Hangup::Reset => {
                let _ = tokio::time::timeout(Duration::from_millis(500), sock.read(&mut buf)).await;
                #[allow(deprecated)]
                sock.set_linger(Some(Duration::ZERO)).unwrap();
                drop(sock);
            }
        }
    });
    port
}

async fn connect_to(port: u16) -> ssh_core::Result<Connection> {
    let stream = connect_tcp("127.0.0.1", port).await?;
    Connection::connect(stream, "tester", Auth::Password("secret".into()), &accept_any()).await
}

/// 没发 SSH 标识就断开：说明还没到认证，与密码无关
#[tokio::test]
async fn closed_before_banner_says_so() {
    let err = connect_to(start_hangup(b"", Hangup::Close).await).await.err().unwrap();
    assert!(matches!(err, Error::Connect(_)), "{err}");
    assert_eq!(
        err.to_string(),
        "服务器在发送 SSH 标识前关闭了连接。此时尚未进行认证，与密码或私钥无关；\
         可能是服务器限制了连接来源或连接数，或该端口不是 SSH 服务"
    );
    let err = connect_to(start_hangup(b"", Hangup::Reset).await).await.err().unwrap();
    assert!(
        err.to_string().starts_with("服务器在发送 SSH 标识前重置了连接。此时尚未进行认证，与密码或私钥无关；"),
        "{err}"
    );
}

/// 发了版本行再断开：断在协商加密方式
#[tokio::test]
async fn closed_during_key_exchange_says_so() {
    let err = connect_to(start_hangup(b"SSH-2.0-Bye_1.0\r\n", Hangup::Close).await).await.err().unwrap();
    assert!(matches!(err, Error::Connect(_)), "{err}");
    assert_eq!(err.to_string(), "协商加密方式时连接被服务器关闭。此时尚未进行认证，与密码或私钥无关");
    // 这时客户端正在写密钥交换的报文，系统报的是写不进去（EPIPE）而不是被重置，所以只认步骤
    let err = connect_to(start_hangup(b"SSH-2.0-Bye_1.0\r\n", Hangup::Reset).await).await.err().unwrap();
    assert!(err.to_string().starts_with("协商加密方式时连接被服务器"), "{err}");
    assert!(err.to_string().ends_with("此时尚未进行认证，与密码或私钥无关"), "{err}");
}

/// 收到密码就断开的服务端（像超过尝试次数、被安全策略拒绝时那样）
#[derive(Clone)]
struct HangupOnAuth;

impl server::Server for HangupOnAuth {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for HangupOnAuth {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::reject())
    }

    async fn auth_password(&mut self, _: &str, _: &str) -> Result<server::Auth, Self::Error> {
        Err(russh::Error::HUP)
    }
}

#[tokio::test]
async fn closed_during_auth_says_so() {
    let config = Arc::new(server::Config {
        keys: vec![keys().host.clone()],
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { HangupOnAuth.run_on_socket(config, &listener).await });
    let err = connect_to(port).await.err().unwrap();
    assert!(matches!(err, Error::Connect(_)), "{err}");
    assert_eq!(err.to_string(), "认证过程中连接被服务器关闭，可能是尝试次数过多，或被服务器的安全策略拒绝");
}

/// 没人监听的端口：断在建立网络连接这一步
#[tokio::test]
async fn refused_port_is_the_network_step() {
    // 本机的 1 号端口没人监听；刚放掉的随机端口可能被并行的测试拿去
    let err = connect_tcp("127.0.0.1", 1).await.err().unwrap();
    assert!(matches!(err, Error::Connect(_)), "{err}");
    assert_eq!(err.to_string(), "无法建立网络连接：服务器拒绝连接，该端口可能未开放 SSH 服务，或被防火墙拦截");
}

// ---------- 旧算法（docs/specs/legacy-algorithms.md） ----------

/// 服务端只开 `preferred` 里的算法，主机密钥用 `host`
async fn start_legacy_server(preferred: russh::Preferred, host: PrivateKey) -> u16 {
    let config = Arc::new(server::Config {
        keys: vec![host],
        preferred,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let mut server = EchoServer {
        allowed_keys: vec![],
        interrupted: Arc::new(AtomicBool::new(false)),
        auth_log: AuthLog::default(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await });
    port
}

async fn connect_legacy(port: u16, check: HostKeyCheck, allow: bool) -> ssh_core::Result<Connection> {
    let stream = connect_tcp("127.0.0.1", port).await?;
    let mut cfg = ConnectConfig::new(check);
    cfg.legacy_algorithms = allow;
    Connection::connect(stream, "tester", Auth::Password("secret".into()), &cfg).await
}

fn legacy(kind: LegacyKind, name: &str) -> LegacyAlgorithm {
    LegacyAlgorithm { kind, name: name.into() }
}

/// 老交换机的典型配置：密钥交换、加密、校验都只有旧的
#[tokio::test]
async fn legacy_only_server_needs_the_switch() {
    let only_old = russh::Preferred {
        kex: Cow::Borrowed(&[russh::kex::DH_G14_SHA1]),
        cipher: Cow::Borrowed(&[russh::cipher::AES_128_CBC]),
        mac: Cow::Borrowed(&[russh::mac::HMAC_SHA1]),
        ..Default::default()
    };
    let port = start_legacy_server(only_old, keys().host.clone()).await;

    // 没开开关：认出“开了就能连”，报专门的错，不发密码
    let err = connect_legacy(port, HostKeyCheck::AcceptAny, false).await.err().expect("没开开关不该连上");
    assert_eq!(err.to_string(), "无法与服务器协商密钥交换算法：服务器仅支持旧加密算法（diffie-hellman-group14-sha1）");
    let Error::LegacyAlgorithms { kind, offered } = err else { panic!("应是旧算法的错") };
    assert_eq!((kind, offered), (LegacyKind::Kex, vec!["diffie-hellman-group14-sha1".to_string()]));

    // 开了：能连上，报出用了哪些旧算法，终端照常收发
    let conn = connect_legacy(port, HostKeyCheck::AcceptAny, true).await.unwrap();
    assert_eq!(
        conn.legacy_algorithms(),
        vec![
            legacy(LegacyKind::Kex, "diffie-hellman-group14-sha1"),
            legacy(LegacyKind::Cipher, "aes128-cbc"),
            legacy(LegacyKind::Mac, "hmac-sha1"),
        ]
    );
    let (shell, mut rx) = open_shell(&conn).await;
    shell.write(b"hello legacy").await.unwrap();
    read_until(&mut rx, "hello legacy").await;
}

/// 只有加密是旧的（3DES）：只报这一类；校验用的是新的 hmac-sha2，不算
#[tokio::test]
async fn only_the_old_category_is_reported() {
    let port = start_legacy_server(
        russh::Preferred { cipher: Cow::Borrowed(&[russh::cipher::TRIPLE_DES_CBC]), ..Default::default() },
        keys().host.clone(),
    )
    .await;
    let err = connect_legacy(port, HostKeyCheck::AcceptAny, false).await.err().expect("没开开关不该连上");
    assert!(matches!(&err, Error::LegacyAlgorithms { kind: LegacyKind::Cipher, offered } if offered == &["3des-cbc"]), "{err}");
    let conn = connect_legacy(port, HostKeyCheck::AcceptAny, true).await.unwrap();
    assert_eq!(conn.legacy_algorithms(), vec![legacy(LegacyKind::Cipher, "3des-cbc")]);
}

/// 服务器新旧都支持：开着开关也选新算法，什么都不标
#[tokio::test]
async fn new_algorithms_still_win_with_the_switch_on() {
    let mut both = russh::Preferred::default();
    // 服务端把旧的排前面也没用：协商按客户端的顺序
    both.kex = [&[russh::kex::DH_G14_SHA1][..], &both.kex[..]].concat().into();
    both.cipher = [&[russh::cipher::AES_128_CBC][..], &both.cipher[..]].concat().into();
    let port = start_legacy_server(both, keys().host.clone()).await;
    let conn = connect_legacy(port, HostKeyCheck::AcceptAny, true).await.unwrap();
    assert_eq!(conn.legacy_algorithms(), vec![]);
}

/// 只有 ECDH 密钥交换：要开开关才连得上，但 ECDH 不算弱算法，连上后不标
#[tokio::test]
async fn ecdh_needs_the_switch_but_is_not_marked() {
    let port = start_legacy_server(
        russh::Preferred { kex: Cow::Borrowed(&[russh::kex::ECDH_SHA2_NISTP256]), ..Default::default() },
        keys().host.clone(),
    )
    .await;
    let err = connect_legacy(port, HostKeyCheck::AcceptAny, false).await.err().expect("没开开关不该连上");
    assert!(matches!(&err, Error::LegacyAlgorithms { kind: LegacyKind::Kex, offered } if offered == &["ecdh-sha2-nistp256"]), "{err}");
    let conn = connect_legacy(port, HostKeyCheck::AcceptAny, true).await.unwrap();
    assert_eq!(conn.legacy_algorithms(), vec![]);
}

/// 只有 DSA 主机密钥：开了开关能连，主机密钥照常走“尚未记录”的流程，记下后能连
#[tokio::test]
async fn dsa_host_key_goes_through_known_hosts() {
    let dsa = PrivateKey::random(&mut rand::rng(), Algorithm::Dsa).unwrap();
    let port = start_legacy_server(
        russh::Preferred { key: Cow::Borrowed(&[Algorithm::Dsa]), ..Default::default() },
        dsa.clone(),
    )
    .await;
    let check = |known_hosts: &str| HostKeyCheck::KnownHosts { host: "127.0.0.1".into(), port, known_hosts: known_hosts.into() };
    let err = connect_legacy(port, check(""), false).await.err().expect("没开开关不该连上");
    assert!(matches!(&err, Error::LegacyAlgorithms { kind: LegacyKind::HostKey, offered } if offered == &["ssh-dss"]), "{err}");

    let err = connect_legacy(port, check(""), true).await.err().expect("没记过的服务器不能直接连上");
    let Error::HostKey(problem) = err else { panic!("应是指纹问题：{err}") };
    let HostKeyProblem::Unknown { key, .. } = *problem else { panic!("应是首次连接：{problem}") };
    assert_eq!(key.algorithm, "ssh-dss");
    assert_eq!(key, HostKey::from_public_key(dsa.public_key()));

    let line = known_hosts::line_for("127.0.0.1", port, &key);
    let conn = connect_legacy(port, check(&line), true).await.unwrap();
    assert_eq!(conn.legacy_algorithms(), vec![legacy(LegacyKind::HostKey, "ssh-dss")]);
}
