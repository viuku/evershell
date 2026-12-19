//! 内嵌中继的集成测试（进程内，只用本机回环地址）：
//!
//! - 假被控端用 airhand-link 的被控端一侧（`host::run` + `serve`，实现一个最小的 `Platform`：完成握手、发 Hello，
//!   不出画面）带着固定凭据登记；
//! - 主控端用 `crates/airhand-ctl`，按「地址 + 固定控制码 + 已配对的公钥」连上，收到 Hello；
//! - 会话进程重启（中继不重启）、连续快速重连、外面来的登记、服务重启（同一把服务器密钥）、同端口上的另一种 ALPN。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use airhand_ctl::{Controller, Event, Options, RelayConfig, Target};
use airhand_link::LinkConfig;
use airhand_link::host::{
    self, Acks, Gate, HostEvents, Incoming, Platform, Request, Senders, Start, serve,
};
use airhand_link::secure::{self, Identity};
use airhand_proto::handshake::PublicKey;
use airhand_proto::session::{
    ByeReason, Codec, DeviceActionStatus, DisplayInfo, HostHello, HostMsg, Platform as Os,
};
use airhand_proto::signal::Reclaim;
use hp_relay::{CertStore, Config, EmbeddedRelay, Limits, Protocol, ServerKey};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// 测试用的固定控制码
const CODE: u32 = 246_810;

fn config(listen: SocketAddr, certificate: CertStore, key: Option<ServerKey>) -> Config {
    Config {
        listen,
        certificate,
        code: CODE,
        server_key: key,
        limits: Limits::default(),
        protocols: Vec::new(),
    }
}

fn localhost() -> SocketAddr {
    (Ipv4Addr::LOCALHOST, 0).into()
}

// ---------- 假被控端 ----------

/// 只认一个配对过的主控端公钥
struct PairedGate {
    me: Identity,
    paired: PublicKey,
}

impl Gate for PairedGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }
    fn is_known(&self, key: &PublicKey) -> bool {
        *key == self.paired
    }
}

struct NoAcks;
impl Acks for NoAcks {
    fn ack(&self, _: u8, _: u32, _: u64) {}
}

/// 最小的平台：会话开始时发 Hello，别的什么都不做
struct FakePlatform {
    senders: Senders,
}

impl Platform for FakePlatform {
    type Event = ();

    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(NoAcks)
    }

    async fn start(&mut self, _start: Start) -> anyhow::Result<()> {
        let hello = HostHello {
            hostname: "fake-host".into(),
            os: "test".into(),
            version: "0".into(),
            displays: vec![DisplayInfo {
                index: 0,
                name: "screen".into(),
                x: 0,
                y: 0,
                width: 640,
                height: 480,
                primary: true,
            }],
            current_display: 0,
            codecs: vec![Codec::H264],
            platform: Os::Windows,
            touch: false,
            actions: Vec::new(),
            shown: vec![0],
            streams: 1,
        };
        self.senders
            .out
            .send(&HostMsg::Hello(hello))
            .map_err(|e| anyhow::anyhow!("{e}"))
    }

    async fn request(&mut self, _req: Request) -> anyhow::Result<()> {
        Ok(())
    }

    async fn next_event(&mut self) {
        std::future::pending::<()>().await
    }

    async fn event(&mut self, _: ()) -> anyhow::Result<Option<ByeReason>> {
        Ok(None)
    }

    async fn stop(self) {}
}

/// 被控端服务发生的事
#[derive(Debug, PartialEq, Eq)]
enum HostEv {
    Registered(u32),
    Offline,
}

struct Events(mpsc::UnboundedSender<HostEv>);

impl HostEvents for Events {
    fn server(&self, _: airhand_link::ServerState) {}
    async fn registered(&self, code: Reclaim, _changed: bool) {
        let _ = self.0.send(HostEv::Registered(code.code));
    }
    async fn released(&self) {}
    fn ended(&self, _: u64) {}
    fn offline(&self) {
        let _ = self.0.send(HostEv::Offline);
    }
}

/// 起一个假被控端（模拟会话进程）：连 `relay`，带着 `reclaim` 登记。任务中止就是进程退出
fn start_host(
    relay: SocketAddr,
    fingerprint: &str,
    reclaim: Option<Reclaim>,
    gate: Arc<PairedGate>,
) -> (JoinHandle<()>, mpsc::UnboundedReceiver<HostEv>) {
    let link =
        Arc::new(LinkConfig::new(relay.to_string(), fingerprint, "fake-host", "test").unwrap());
    let (tx, rx) = mpsc::unbounded_channel();
    let (_cmds_tx, cmds) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        // 命令通道一直开着（本机用户不会断开所有控制端、换控制码）
        let _cmds_tx = _cmds_tx;
        host::run(
            link,
            false,
            reclaim,
            Arc::new(Events(tx)),
            move |inc: Incoming| {
                let gate = gate.clone();
                async move {
                    let _ = serve(
                        inc,
                        &*gate,
                        2,
                        16,
                        |_, _| async { DeviceActionStatus::Unavailable },
                        |_, senders| FakePlatform { senders },
                    )
                    .await;
                }
            },
            cmds,
        )
        .await;
    });
    (task, rx)
}

/// 等被控端登记上，返回拿到的控制码
async fn registered(rx: &mut mpsc::UnboundedReceiver<HostEv>) -> u32 {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some(HostEv::Registered(code))) => return code,
            Ok(Some(_)) => continue,
            other => panic!("被控端没登记上：{other:?}"),
        }
    }
}

// ---------- 主控端 ----------

/// 一对配对好的身份：主控端（airhand-ctl）、被控端的闸门
fn paired() -> (airhand_ctl::Identity, Arc<PairedGate>) {
    let ctl = airhand_ctl::Identity::generate();
    let paired = secure::unhex32(&ctl.public_hex()).unwrap();
    let gate = Arc::new(PairedGate {
        me: Identity::generate(),
        paired,
    });
    (ctl, gate)
}

fn host_key(gate: &PairedGate) -> String {
    secure::hex(gate.me.public())
}

async fn controller(relay: &EmbeddedRelay, id: &airhand_ctl::Identity) -> Controller {
    controller_at(relay.local_addr(), relay.fingerprint(), id).await
}

async fn controller_at(addr: SocketAddr, fp: &str, id: &airhand_ctl::Identity) -> Controller {
    let ctl = Controller::start(
        &RelayConfig {
            address: addr.to_string(),
            fingerprint: fp.to_string(),
            name: "test-controller".into(),
        },
        id,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    ctl.wait_connected(Duration::from_secs(10)).await.unwrap();
    ctl
}

/// 连上并等到 Hello。被控端还没准备好（不在线）时重试，最多 10 秒
async fn connect_until_hello(ctl: &Controller, target: &Target) -> airhand_ctl::Session {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut session = loop {
        match ctl.connect(target, &Options::default()).await {
            Ok(s) => break s,
            Err(airhand_ctl::Error::Problem(
                airhand_ctl::Problem::CodeNotFound
                | airhand_ctl::Problem::HostOffline
                | airhand_ctl::Problem::NotConnected,
            )) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => panic!("连不上：{e}"),
        }
    };
    let got = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match session.recv().await {
                Some(Event::Hello { os, displays, .. }) => break (os, displays.len()),
                Some(Event::Closed { reason, .. }) => panic!("会话结束了：{reason}"),
                Some(_) => continue,
                None => panic!("会话结束了"),
            }
        }
    })
    .await
    .expect("没等到 Hello");
    assert_eq!(got, ("test".to_string(), 1));
    session
}

fn target(gate: &PairedGate) -> Target {
    Target {
        code: CODE.to_string(),
        host_key: Some(host_key(gate)),
        pairing: None,
        resume: None,
    }
}

async fn wait_until(what: &str, f: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(Instant::now() < deadline, "等不到：{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// ---------- 测试 ----------

/// 被控端带着固定凭据登记，拿到的就是固定控制码；主控端按地址 + 控制码 + 已配对的公钥连上，收到 Hello
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn controller_reaches_the_local_host_by_the_fixed_code() {
    let relay = EmbeddedRelay::start(config(localhost(), CertStore::Memory, None)).unwrap();
    let (ctl_id, gate) = paired();
    let (_host, mut events) = start_host(
        relay.local_addr(),
        relay.fingerprint(),
        Some(relay.credential().reclaim()),
        gate.clone(),
    );
    assert_eq!(registered(&mut events).await, CODE);
    assert_eq!(relay.stats().hosts, 1);

    let ctl = controller(&relay, &ctl_id).await;
    let session = connect_until_hello(&ctl, &target(&gate)).await;
    assert_eq!(session.info().host_key, host_key(&gate));

    // 没配对过的主控端：中继放它到被控端，被控端的端到端握手拒绝
    let stranger = controller(&relay, &airhand_ctl::Identity::generate()).await;
    drop(session);
    wait_until("会话收尾", || relay.stats().sessions == 0).await;
    let refused = stranger.connect(&target(&gate), &Options::default()).await;
    assert!(refused.is_err(), "没配对过的主控端连上了");
    // 被控端的握手一拒绝，中继就归还槽位：没配对的主控端占不住会话名额
    let t = Instant::now();
    wait_until("拒绝后归还槽位", || relay.stats().sessions == 0).await;
    assert!(
        t.elapsed() < Duration::from_secs(2),
        "拒绝后 {:?} 才归还槽位",
        t.elapsed()
    );
    relay.shutdown().await;
}

/// 会话进程重启（中继不重启）：主控端带着重连凭证等它上线，收到上线通知后重连成功
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_restart_notifies_the_waiting_controller() {
    use airhand_link::controller::{
        ConnectOptions, ControllerService, Frontend, SessionEvent, SessionUi, UiClosed,
    };
    struct NoUi;
    impl SessionUi for NoUi {
        fn packet(&self, _: Vec<u8>) -> Result<(), UiClosed> {
            Ok(())
        }
        fn event(&self, _: SessionEvent) -> Result<(), UiClosed> {
            Ok(())
        }
    }

    let relay = EmbeddedRelay::start(config(localhost(), CertStore::Memory, None)).unwrap();
    let (ctl_id, gate) = paired();
    let cred = relay.credential().reclaim();
    let (host, mut events) = start_host(
        relay.local_addr(),
        relay.fingerprint(),
        Some(cred),
        gate.clone(),
    );
    registered(&mut events).await;

    // 这里直接用 airhand-ctl 包着的 airhand-link 主控端服务看通知（写这个测试时 airhand-ctl 还不往外交通知；
    // 现在有了 Controller::host_online，整条链路的测试在 crates/hp-host/tests/chain.rs）；重连成功用 airhand-ctl 再验一遍
    let (online_tx, mut online) = mpsc::unbounded_channel();
    let link = LinkConfig::new(
        relay.local_addr().to_string(),
        relay.fingerprint(),
        "test-controller",
        "test",
    )
    .unwrap();
    let svc = ControllerService::start(
        Arc::new(link),
        tokio::runtime::Handle::current(),
        Arc::new(|_| {}),
        Arc::new(move |code| {
            let _ = online_tx.send(code);
        }),
        Identity::from_private(secure::unhex32(&ctl_id.private_hex()).unwrap()),
    );
    let code_text = CODE.to_string();
    let connect = |resume| {
        svc.connect(
            &code_text,
            ConnectOptions {
                resume,
                host_key: Some(host_key(&gate)),
                ..Default::default()
            },
            Arc::new(NoUi),
            Frontend::Browser,
        )
    };
    let first = loop {
        match connect(None).await {
            Err(airhand_link::Problem::NotConnected) => {
                tokio::time::sleep(Duration::from_millis(20)).await
            }
            r => break r.expect("第一次连接失败"),
        }
    };
    let resume = first.resume;
    svc.disconnect(first.sid);

    // 会话进程退出
    host.abort();
    wait_until("被控端下线", || relay.stats().hosts == 0).await;
    assert_eq!(
        connect(Some(resume)).await.unwrap_err(),
        airhand_link::Problem::HostOffline
    );

    // 会话进程重新起来，用同一份凭据登记，拿回同一个控制码
    let (_host, mut events) = start_host(
        relay.local_addr(),
        relay.fingerprint(),
        Some(cred),
        gate.clone(),
    );
    assert_eq!(registered(&mut events).await, CODE);
    let code = tokio::time::timeout(Duration::from_secs(10), online.recv())
        .await
        .expect("没收到上线通知")
        .unwrap();
    assert_eq!(code, CODE);
    connect(Some(resume)).await.expect("上线后重连失败");

    // airhand-ctl 带着同一个重连凭证也连得上
    let ctl = controller(&relay, &ctl_id).await;
    let mut t = target(&gate);
    t.resume = Some(resume);
    connect_until_hello(&ctl, &t).await;
    relay.shutdown().await;
}

/// 连续快速重连 20 次不被限速（上游的默认值一分钟只许 6 次）
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rapid_reconnects_are_not_rate_limited() {
    let relay = EmbeddedRelay::start(config(localhost(), CertStore::Memory, None)).unwrap();
    let (ctl_id, gate) = paired();
    let (_host, mut events) = start_host(
        relay.local_addr(),
        relay.fingerprint(),
        Some(relay.credential().reclaim()),
        gate.clone(),
    );
    registered(&mut events).await;
    let ctl = controller(&relay, &ctl_id).await;
    let started = Instant::now();
    let mut resume = None;
    for i in 0..20 {
        // 一半带重连凭证、一半不带（两种上游都算进「一分钟向同一台被控端发起几个会话」）
        let mut t = target(&gate);
        if i % 2 == 1 {
            t.resume = resume;
        }
        let session = connect_until_hello(&ctl, &t).await;
        resume = Some(session.info().resume);
        session.disconnect();
        drop(session);
    }
    let s = relay.stats();
    assert_eq!((s.refused_rate, s.refused_full), (0, 0));
    eprintln!(
        "20 次连接（每次等到 Hello 再断开）共 {:?}",
        started.elapsed()
    );
    relay.shutdown().await;
}

/// 本机的一个非回环地址（没有就是 None）。只是选路由，不发包
fn lan_address() -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

/// 本机的非回环地址能不能自己连自己（有的沙箱、防火墙不放行）
async fn lan_reachable(ip: IpAddr) -> bool {
    let r = tokio::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .unwrap();
    let port = r.local_addr().unwrap().port();
    let c = tokio::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .unwrap();
    let _ = c.send_to(b"x", (ip, port)).await;
    let mut buf = [0u8; 4];
    matches!(
        tokio::time::timeout(Duration::from_secs(1), r.recv_from(&mut buf)).await,
        Ok(Ok((_, from))) if !from.ip().is_loopback()
    )
}

/// 起一个带 `reclaim` 的假被控端，确认它登记不上，并且是中继的过滤拒绝的（拒绝次数加一）
async fn assert_refused(
    relay: &EmbeddedRelay,
    addr: SocketAddr,
    reclaim: Option<Reclaim>,
    gate: Arc<PairedGate>,
    what: &str,
) {
    let before = relay.stats().refused_hosts;
    let (task, mut events) = start_host(addr, relay.fingerprint(), reclaim, gate);
    let got = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match events.recv().await {
                Some(HostEv::Registered(code)) => break Some(code),
                Some(HostEv::Offline) => continue,
                None => break None,
            }
        }
    })
    .await;
    task.abort();
    assert!(!matches!(got, Ok(Some(_))), "{what}：登记成功了");
    assert!(
        relay.stats().refused_hosts > before,
        "{what}：不是中继拒绝的（可能根本没连上）"
    );
}

/// 只接受本机回环地址来的、带对凭据的登记；外面来的 Register 被拒绝（主控端从哪里来都可以）
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_local_host_can_register() {
    let relay = EmbeddedRelay::start(config(
        (Ipv4Addr::UNSPECIFIED, 0).into(),
        CertStore::Memory,
        None,
    ))
    .unwrap();
    let port = relay.local_addr().port();
    let loopback: SocketAddr = (Ipv4Addr::LOCALHOST, port).into();
    let (ctl_id, gate) = paired();
    let cred = relay.credential();

    // 本机来的，凭据不对、不带凭据、控制码不对
    let wrong = Reclaim {
        code: CODE,
        secret: [9; 16],
    };
    assert_refused(&relay, loopback, Some(wrong), gate.clone(), "错的密钥").await;
    assert_refused(&relay, loopback, None, gate.clone(), "不带凭据").await;
    let other_code = Reclaim {
        code: CODE + 1,
        secret: cred.secret,
    };
    assert_refused(
        &relay,
        loopback,
        Some(other_code),
        gate.clone(),
        "别的控制码",
    )
    .await;
    assert_eq!(relay.stats().hosts, 0);

    // 外面来的（本机的局域网地址），凭据对也不行
    let lan = match lan_address() {
        Some(ip) if lan_reachable(ip).await => Some(ip),
        Some(_) => {
            eprintln!("本机的局域网地址连不通（沙箱或防火墙），跳过「外面来的登记」，只靠单元测试");
            None
        }
        None => {
            eprintln!("这台机器没有非回环地址，跳过「外面来的登记」，只靠单元测试");
            None
        }
    };
    if let Some(ip) = lan {
        let from_lan = (ip, port).into();
        assert_refused(
            &relay,
            from_lan,
            Some(cred.reclaim()),
            gate.clone(),
            "外面来的登记",
        )
        .await;
        assert_eq!(relay.stats().hosts, 0);
    }

    // 本机回环、凭据对：登记成功
    let (_host, mut events) = start_host(
        loopback,
        relay.fingerprint(),
        Some(cred.reclaim()),
        gate.clone(),
    );
    assert_eq!(registered(&mut events).await, CODE);

    // 主控端从非回环地址来可以
    if let Some(ip) = lan {
        let ctl = controller_at((ip, port).into(), relay.fingerprint(), &ctl_id).await;
        connect_until_hello(&ctl, &target(&gate)).await;
    }
    relay.shutdown().await;
}

/// 服务重启（同一把服务器密钥、同一个证书目录、同一个端口）：同一份凭据照样登记到同一个控制码，
/// 指纹不变，主控端手里的重连凭证也还认
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_with_the_same_key_keeps_code_and_credential() {
    let dir = tempfile::tempdir().unwrap();
    let first =
        EmbeddedRelay::start(config(localhost(), CertStore::Dir(dir.path().into()), None)).unwrap();
    let addr = first.local_addr();
    let key = first.server_key().clone();
    let fp = first.fingerprint().to_string();
    let cred = first.credential();
    assert!(dir.path().join("cert.pem").exists() && dir.path().join("key.pem").exists());

    let (ctl_id, gate) = paired();
    let (host, mut events) = start_host(addr, &fp, Some(cred.reclaim()), gate.clone());
    registered(&mut events).await;
    let resume = {
        let ctl = controller(&first, &ctl_id).await;
        let s = connect_until_hello(&ctl, &target(&gate)).await;
        s.info().resume
    };
    host.abort();
    first.shutdown().await;

    // 同一个端口可能要等一下才放开
    let deadline = Instant::now() + Duration::from_secs(5);
    let second = loop {
        match EmbeddedRelay::start(config(
            addr,
            CertStore::Dir(dir.path().into()),
            Some(key.clone()),
        )) {
            Ok(r) => break r,
            Err(hp_relay::Error::Bind { .. }) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await
            }
            Err(e) => panic!("{e}"),
        }
    };
    assert_eq!(second.fingerprint(), fp);
    assert_eq!(second.credential(), cred);

    let (_host, mut events) = start_host(addr, &fp, Some(cred.reclaim()), gate.clone());
    assert_eq!(registered(&mut events).await, CODE);
    let ctl = controller(&second, &ctl_id).await;
    let mut t = target(&gate);
    t.resume = Some(resume);
    connect_until_hello(&ctl, &t).await;

    // 换了服务器密钥：凭据随之改变（旧凭据作废）
    let other = EmbeddedRelay::start(config(localhost(), CertStore::Memory, None)).unwrap();
    assert_ne!(other.credential(), cred);
    second.shutdown().await;
}

/// 同一个端口上另一种 ALPN 交给调用方的处理函数；airhand 的照常交给中继
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn other_alpn_goes_to_the_registered_handler() {
    const ENROLL: &[u8] = b"evershell-test/1";
    let handler: hp_relay::Handler = Arc::new(|conn: quinn::Connection| {
        Box::pin(async move {
            // 回显第一条双向流
            if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let data = recv.read_to_end(1024).await.unwrap_or_default();
                let _ = send.write_all(&data).await;
                let _ = send.finish();
                let _ = conn.closed().await;
            }
        })
    });
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(localhost(), CertStore::Dir(dir.path().into()), None);
    cfg.protocols = vec![Protocol {
        alpn: ENROLL.to_vec(),
        handler,
    }];
    let relay = EmbeddedRelay::start(cfg).unwrap();

    // 客户端只信这张自签名证书
    let pem = std::fs::read(dir.path().join("cert.pem")).unwrap();
    use rustls::pki_types::pem::PemObject;
    let cert = rustls::pki_types::CertificateDer::from_pem_slice(&pem).unwrap();
    let client = |alpn: &[u8]| {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert.clone()).unwrap();
        // 和 airhand 两端用的一样（rustls 0.23.48 起标了弃用：不带后量子算法）
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        tls.alpn_protocols = vec![alpn.to_vec()];
        let quic = quinn::crypto::rustls::QuicClientConfig::try_from(tls).unwrap();
        let mut ep = quinn::Endpoint::client(localhost()).unwrap();
        ep.set_default_client_config(quinn::ClientConfig::new(Arc::new(quic)));
        ep
    };

    let ep = client(ENROLL);
    let conn = ep
        .connect(relay.local_addr(), "localhost")
        .unwrap()
        .await
        .unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"hello enroll").await.unwrap();
    send.finish().unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(1024))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(echoed, b"hello enroll");
    assert!(relay.stats().connections >= 1);
    conn.close(0u32.into(), b"");

    // 没声明过的 ALPN：握手失败
    let bad = client(b"nobody/1");
    let refused = bad.connect(relay.local_addr(), "localhost").unwrap().await;
    assert!(refused.is_err());

    // 同一个端口上 airhand 的照常工作
    let (ctl_id, gate) = paired();
    let (_host, mut events) = start_host(
        relay.local_addr(),
        relay.fingerprint(),
        Some(relay.credential().reclaim()),
        gate.clone(),
    );
    registered(&mut events).await;
    let ctl = controller(&relay, &ctl_id).await;
    connect_until_hello(&ctl, &target(&gate)).await;
    relay.shutdown().await;
}
