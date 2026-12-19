//! 高性能组件的探测、登记、连接，对着进程内的假被控端跑（只用本机回环地址；账户和密码都是明显的假值）。
//! 假被控端的写法同 crates/hp-host/tests/chain.rs：`HostCore`（内存证书、hp-enroll 的测试账户表冒充 Windows、内存里的已配对列表），
//! 加一个假会话进程（airhand-link 的被控端一侧，带固定凭据登记，准入用 `PairedGate`，会话开始发 Hello）。

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use airhand_ctl::Event as AirEvent;
use airhand_link::LinkConfig;
use airhand_link::host::{self, Acks, Admitted, HostEvents, Incoming, Platform, Request, Senders, Start, serve};
use airhand_proto::handshake::PublicKey;
use airhand_proto::session::{ByeReason, Codec, DeviceActionStatus, DisplayInfo, HostHello, HostMsg, Platform as Os};
use airhand_proto::signal::Reclaim;
use hp_enroll::test_auth::{NtlmTestAuthenticator, TestAccount};
use hp_host::{AuthenticatorFactory, HostConfig, HostCore, MemoryHostKeyStore, MemoryPairedStore, PairedGate};
use hp_relay::CertStore;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::*;

const USER: &str = "tester";
const GOOD_PW: &str = "fake-Password-1";
const WRONG_PW: &str = "fake-Wrong-9";
const DEVICE: &str = "测试用的 Mac";

// ---------- 假被控端 ----------

fn start_core() -> HostCore {
    let mut not_allowed = TestAccount::new("plainuser", "fake-Plain-2");
    not_allowed.allowed = false;
    // 同一个用户名在域 PC 下的账户（单独填域的登记用）
    let mut in_domain = TestAccount::new(USER, GOOD_PW);
    in_domain.domain = Some("PC".into());
    let accounts = Arc::new(vec![TestAccount::new(USER, GOOD_PW), not_allowed, in_domain]);
    let counter = Arc::new(AtomicUsize::new(0));
    let authenticator: AuthenticatorFactory = Arc::new(move || Box::new(NtlmTestAuthenticator::new(accounts.clone(), counter.clone())));
    let mut cfg = HostConfig::new(CertStore::Memory, authenticator, Arc::new(MemoryPairedStore::default()), Arc::new(MemoryHostKeyStore::default()));
    cfg.listen = (Ipv4Addr::LOCALHOST, 0).into();
    HostCore::start(cfg).unwrap()
}

struct NoAcks;
impl Acks for NoAcks {
    fn ack(&self, _: u8, _: u32, _: u64) {}
}

/// 最小的平台：会话开始时发 Hello；自己的主控端被撤销时结束会话
struct FakePlatform {
    senders: Senders,
    gate: Arc<PairedGate>,
    key: PublicKey,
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
            version: hp_host::PROGRAM_VERSION.into(),
            displays: vec![DisplayInfo { index: 0, name: "screen".into(), x: 0, y: 0, width: 640, height: 480, primary: true }],
            current_display: 0,
            codecs: vec![Codec::H264],
            platform: Os::Windows,
            touch: false,
            actions: Vec::new(),
            shown: vec![0],
            streams: 1,
        };
        self.senders.out.send(&HostMsg::Hello(hello)).map_err(|e| anyhow::anyhow!("{e}"))
    }

    async fn request(&mut self, _req: Request) -> anyhow::Result<()> {
        Ok(())
    }

    async fn next_event(&mut self) {
        self.gate.wait_revoked(self.key).await
    }

    async fn event(&mut self, _: ()) -> anyhow::Result<Option<ByeReason>> {
        Ok(Some(ByeReason::Kicked))
    }

    async fn stop(self) {}
}

struct Events(mpsc::UnboundedSender<u32>);

impl HostEvents for Events {
    fn server(&self, _: airhand_link::ServerState) {}
    async fn registered(&self, code: Reclaim, _changed: bool) {
        let _ = self.0.send(code.code);
    }
    async fn released(&self) {}
    fn ended(&self, _: u64) {}
    fn offline(&self) {}
}

/// 起假会话进程（连本机回环上的中继，带固定凭据登记），等它登记上。任务中止就是进程退出
async fn start_session_process(core: &HostCore) -> JoinHandle<()> {
    let relay: SocketAddr = (Ipv4Addr::LOCALHOST, core.local_addr().port()).into();
    let link = Arc::new(LinkConfig::new(relay.to_string(), core.fingerprint(), "fake-host", "test").unwrap());
    let reclaim = Some(core.credential().reclaim());
    let gate = core.gate();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (cmds_tx, cmds) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let _cmds_tx = cmds_tx;
        host::run(
            link,
            false,
            reclaim,
            Arc::new(Events(tx)),
            move |inc: Incoming| {
                let gate = gate.clone();
                async move {
                    let g = gate.clone();
                    let _ = serve(
                        inc,
                        &*gate,
                        2,
                        16,
                        |_, _| async { DeviceActionStatus::Unavailable },
                        move |a: &Admitted, senders| FakePlatform { senders, gate: g, key: a.key },
                    )
                    .await;
                }
            },
            cmds,
        )
        .await;
    });
    let code = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.expect("会话进程没登记上").unwrap();
    assert_eq!(code, hp_host::FIXED_CODE);
    task
}

// ---------- 主控端 ----------

fn args(port: u16, user: &str, password: &str) -> EnrollArgs {
    EnrollArgs { host: "127.0.0.1".into(), port, user: user.into(), domain: String::new(), password: password.into() }
}

async fn enroll_as(port: u16, user: &str, password: &str, existing: Option<&str>) -> Result<Credential, EnrollError> {
    enroll(&args(port, user, password), existing, DEVICE, 1_766_100_000_000).await
}

/// 等到 Hello，返回对方报的程序版本
async fn hello(session: &mut airhand_ctl::Session) -> String {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match session.recv().await {
                Some(AirEvent::Hello { version, .. }) => break version,
                Some(AirEvent::Closed { reason, .. }) => panic!("会话结束了：{reason}"),
                Some(_) => continue,
                None => panic!("会话结束了"),
            }
        }
    })
    .await
    .expect("没等到 Hello")
}

/// 期望连接失败，返回错误（会话没有 Debug，不能用 unwrap_err）
async fn connect_err(hub: &HostHub, host: &str, c: &Credential) -> StreamError {
    match hub.connect(host, c, &Options::default()).await {
        Ok(_) => panic!("连上了"),
        Err(e) => e,
    }
}

// ---------- 探测 ----------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn probe_tells_our_host_from_others_and_silence() {
    // 远程桌面端口：本机开一个 TCP 监听，算「主机可达」
    let rdp = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let reach = rdp.local_addr().unwrap().port();

    // 有我们的被控端（不用会话进程也算：探测只看登记通道）
    let core = start_core();
    let port = core.local_addr().port();
    assert_eq!(probe("127.0.0.1", port, reach, PROBE_WAIT).await, ProbeState::Present);
    // 探测不占登记的限速名额：连着探测十次，之后照样能登记
    for _ in 0..10 {
        assert_eq!(probe("127.0.0.1", port, reach, PROBE_WAIT).await, ProbeState::Present);
    }
    enroll_as(port, USER, GOOD_PW, None).await.expect("探测之后登记失败");
    core.shutdown().await;

    // 端口上是 airhand 原版的中转（不声明登记的 ALPN）
    let relay = hp_relay::EmbeddedRelay::start(hp_relay::Config {
        listen: (Ipv4Addr::LOCALHOST, 0).into(),
        certificate: CertStore::Memory,
        code: hp_host::FIXED_CODE,
        server_key: None,
        limits: hp_relay::Limits::default(),
        protocols: Vec::new(),
    })
    .unwrap();
    assert_eq!(probe("127.0.0.1", relay.local_addr().port(), reach, PROBE_WAIT).await, ProbeState::Other);
    relay.shutdown().await;

    // 端口上没人回应（占着一个 UDP 端口但不读），远程桌面端口通：主机可达、没有被控端
    let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let silent_port = silent.local_addr().unwrap().port();
    let started = std::time::Instant::now();
    assert_eq!(probe("127.0.0.1", silent_port, reach, Duration::from_millis(800)).await, ProbeState::Absent);
    assert!(started.elapsed() < Duration::from_secs(3), "探测没按时限结束：{:?}", started.elapsed());

    // 两个端口都没有回应：主机不可达。本机回环上关掉的 TCP 端口会回 RST（算可达），文档专用的地址在有的网络里
    // 会被代理软件接住回 RST，都不可靠；这里用解析不了的地址
    drop(rdp);
    assert_eq!(probe("no-such-host.invalid", silent_port, reach, Duration::from_millis(800)).await, ProbeState::Unreachable);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn probe_and_enroll_can_be_cancelled() {
    let hub = HostHub::default();
    let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = silent.local_addr().unwrap().port();

    // 取消比请求先到
    hub.cancel_job("p1");
    assert_eq!(hub.probe("127.0.0.1", port, 9, Some("p1".into())).await, None);
    hub.cancel_job("e1");
    let e = hub.enroll(&args(port, USER, GOOD_PW), None, DEVICE, 0, Some("e1".into())).await.unwrap_err();
    assert_eq!(e.kind, EnrollKind::Cancelled);

    // 进行中取消：马上返回，不等握手超时
    let started = std::time::Instant::now();
    let a = args(port, USER, GOOD_PW);
    let (r, ()) = tokio::join!(hub.enroll(&a, None, DEVICE, 0, Some("e2".into())), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        hub.cancel_job("e2");
    });
    assert_eq!(r.unwrap_err().kind, EnrollKind::Cancelled);
    let (p, ()) = tokio::join!(hub.probe("127.0.0.1", port, 9, Some("p2".into())), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        hub.cancel_job("p2");
    });
    assert_eq!(p, None);
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    // 用完的编号都拿掉了，取消记录也没有留下没用的
    assert!(lock(&hub.jobs).running.is_empty());
}

// ---------- 登记 ----------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enrolling_gives_a_credential_with_what_the_host_sent() {
    let core = start_core();
    let port = core.local_addr().port();
    let c = enroll_as(port, USER, GOOD_PW, None).await.unwrap();
    assert_eq!(c.v, credential::VERSION);
    assert_eq!(c.engine, credential::ENGINE);
    assert_eq!(c.port, port);
    assert_eq!(c.code, hp_host::FIXED_CODE.to_string());
    assert_eq!(c.relay_fingerprint, core.fingerprint());
    assert_eq!(c.host_key, airhand_link::secure::hex(&core.gate().public_key()));
    assert_eq!(c.account, USER);
    assert_eq!(c.enrolled_at, 1_766_100_000_000);
    assert_eq!(c.host_version, hp_host::PROGRAM_VERSION);
    assert_eq!(c.airhand_version, airhand_ctl::AIRHAND_VERSION);
    // 存进保险箱的原文读得回来
    assert_eq!(Credential::parse(&c.to_json()).as_ref(), Some(&c));
    // 被控端记下的就是凭据里的身份
    let paired = core.paired();
    assert_eq!(paired.len(), 1);
    let public = Identity::from_private_hex(&c.identity).unwrap().public_hex();
    assert_eq!(airhand_link::secure::hex(&paired[0].key), public);
    assert_eq!(paired[0].device, DEVICE);

    // 重新验证（带着现有的凭据）：沿用同一把身份，被控端那边还是一条
    let again = enroll_as(port, USER, GOOD_PW, Some(&c.to_json())).await.unwrap();
    assert_eq!(again.identity, c.identity);
    assert_eq!(core.paired().len(), 1);
    // 现有的是旧做法留下的凭据（"v": 1）或坏的：生成新的身份
    let fresh = enroll_as(port, USER, GOOD_PW, Some(r#"{"v":1,"clientName":"EverShell-x","portBase":47989}"#)).await.unwrap();
    assert_ne!(fresh.identity, c.identity);
    assert_eq!(core.paired().len(), 2);

    // 单独填了域：账户写成「域\用户名」（测试账户表不看域）
    let mut a = args(port, USER, GOOD_PW);
    a.domain = " PC ".into();
    let with_domain = enroll(&a, None, DEVICE, 0).await.unwrap();
    assert_eq!(with_domain.account, r"PC\tester");
    core.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enroll_failures_are_structured() {
    let core = start_core();
    let port = core.local_addr().port();

    let denied = enroll_as(port, USER, WRONG_PW, None).await.unwrap_err();
    assert_eq!(denied, EnrollError::new(EnrollKind::Denied));
    assert_eq!(serde_json::to_value(&denied).unwrap(), serde_json::json!({ "kind": "denied" }));
    // 密码对了、账户不在允许的组：单独的种类
    let not_allowed = enroll_as(port, "plainuser", "fake-Plain-2", None).await.unwrap_err();
    assert_eq!(not_allowed.kind, EnrollKind::NotAllowed);
    assert_eq!(serde_json::to_value(&not_allowed).unwrap(), serde_json::json!({ "kind": "notAllowed" }));
    // 空密码不发出去
    assert_eq!(enroll_as(port, USER, "", None).await.unwrap_err().kind, EnrollKind::Denied);
    // 参数不合规矩
    assert_eq!(enroll_as(port, "", GOOD_PW, None).await.unwrap_err().kind, EnrollKind::Other);
    assert_eq!(enroll_as(port, "a\u{7}b", GOOD_PW, None).await.unwrap_err().kind, EnrollKind::Other);
    assert_eq!(enroll_as(0, USER, GOOD_PW, None).await.unwrap_err().kind, EnrollKind::Other);

    // 连错 3 次以后（上面已经错了 2 次，空密码不算）被限速，附等待秒数
    assert_eq!(enroll_as(port, USER, WRONG_PW, None).await.unwrap_err().kind, EnrollKind::Denied);
    let limited = enroll_as(port, USER, GOOD_PW, None).await.unwrap_err();
    assert_eq!(limited.kind, EnrollKind::RateLimited);
    let secs = limited.retry_after_secs.unwrap();
    assert!(secs >= 1, "{secs}");
    let json = serde_json::to_value(&limited).unwrap();
    assert_eq!(json["kind"], "rateLimited");
    assert_eq!(json["retryAfterSecs"], secs);
    assert!(core.paired().is_empty());
    core.shutdown().await;

    // 对方不支持登记
    let relay = hp_relay::EmbeddedRelay::start(hp_relay::Config {
        listen: (Ipv4Addr::LOCALHOST, 0).into(),
        certificate: CertStore::Memory,
        code: hp_host::FIXED_CODE,
        server_key: None,
        limits: hp_relay::Limits::default(),
        protocols: Vec::new(),
    })
    .unwrap();
    assert_eq!(enroll_as(relay.local_addr().port(), USER, GOOD_PW, None).await.unwrap_err().kind, EnrollKind::NotSupported);
    relay.shutdown().await;
}

#[test]
fn every_enroll_failure_maps_to_a_kind() {
    use EnrollFailure as F;
    let cases = [
        (F::InvalidInput("密码"), EnrollKind::Other),
        (F::Unreachable("x".into()), EnrollKind::Unreachable),
        (F::NotSupported, EnrollKind::NotSupported),
        (F::VersionMismatch { peer: 9 }, EnrollKind::Mismatch),
        (F::Denied, EnrollKind::Denied),
        (F::NotAllowed, EnrollKind::NotAllowed),
        (F::Full, EnrollKind::Full),
        (F::RateLimited { retry_after: Duration::from_millis(1500) }, EnrollKind::RateLimited),
        (F::PeerNotVerified, EnrollKind::Unverified),
        (F::Protocol, EnrollKind::Other),
        (F::Unavailable, EnrollKind::Unavailable),
        (F::Interrupted, EnrollKind::Unreachable),
        (F::Timeout, EnrollKind::Timeout),
        (F::Local, EnrollKind::Other),
    ];
    for (f, kind) in cases {
        let e = enroll_error(&f);
        assert_eq!(e.kind, kind, "{f:?}");
        // 不带对方的原文
        let json = serde_json::to_string(&e).unwrap();
        assert!(!json.contains("x\""), "{json}");
    }
    assert_eq!(enroll_error(&F::RateLimited { retry_after: Duration::from_millis(1500) }).retry_after_secs, Some(2), "向上取整");
    assert_eq!(enroll_error(&F::RateLimited { retry_after: Duration::ZERO }).retry_after_secs, Some(1));
    let m = serde_json::to_value(enroll_error(&F::VersionMismatch { peer: 9 })).unwrap();
    assert_eq!(m, serde_json::json!({ "kind": "mismatch", "versions": { "host": null, "ours": OUR_VERSION } }));
}

#[test]
fn passwords_stay_out_of_debug_output() {
    let a = args(1, USER, GOOD_PW);
    let text = format!("{a:?}");
    assert!(!text.contains(GOOD_PW) && !text.contains(USER), "{text}");
}

#[test]
fn device_label_is_short_and_clean() {
    assert_eq!(device_label("  某人的 MacBook\u{7} "), "某人的 MacBook");
    assert_eq!(device_label(""), "EverShell");
    assert_eq!(device_label(&"长".repeat(100)).chars().count(), 64);
}

#[test]
fn relay_addresses() {
    assert_eq!(relay_address("pc.example", 33895).as_deref(), Some("pc.example:33895"));
    assert_eq!(relay_address(" [fd7a::1] ", 33895).as_deref(), Some("[fd7a::1]:33895"));
    assert_eq!(relay_address("fd7a::1", 1).as_deref(), Some("[fd7a::1]:1"));
    assert_eq!(relay_address("", 1), None);
    assert_eq!(relay_address("a b", 1), None);
    assert_eq!(relay_address("a\nb", 1), None);
}

// ---------- 连接 ----------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connect_with_the_credential_then_revoked_and_reverified() {
    let core = start_core();
    let _session_process = start_session_process(&core).await;
    let port = core.local_addr().port();
    let c = enroll_as(port, USER, GOOD_PW, None).await.unwrap();
    let hub = HostHub::default();

    // 只凭「连接的主机地址 + 凭据」连上，收到 Hello
    let mut s = hub.connect("127.0.0.1", &c, &Options::default()).await.expect("连不上");
    assert_eq!(s.info().host_key, c.host_key);
    assert_eq!(hello(&mut s).await, hp_host::PROGRAM_VERSION);
    s.disconnect();
    drop(s);
    // 再连一次（带着这次运行里记下的重连凭证）
    let mut s = hub.connect("127.0.0.1", &c, &Options::default()).await.expect("第二次连不上");
    hello(&mut s).await;
    s.disconnect();
    drop(s);

    // 被控端撤销本机：连接得到「授权已被撤销」
    let public = airhand_link::secure::unhex32(&Identity::from_private_hex(&c.identity).unwrap().public_hex()).unwrap();
    assert!(core.revoke(&public).unwrap());
    let e = connect_err(&hub, "127.0.0.1", &c).await;
    assert_eq!(e.reason, Reason::Revoked, "{e:?}");
    assert_eq!(serde_json::to_value(&e).unwrap()["reason"], "revoked");

    // 重新验证（沿用同一把身份）后又能连
    let again = enroll_as(port, USER, GOOD_PW, Some(&c.to_json())).await.unwrap();
    let mut s = hub.connect("127.0.0.1", &again, &Options::default()).await.expect("重新验证后连不上");
    hello(&mut s).await;
    core.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connect_reports_host_changed_and_version_mismatch() {
    let core = start_core();
    let _session_process = start_session_process(&core).await;
    let port = core.local_addr().port();
    let c = enroll_as(port, USER, GOOD_PW, None).await.unwrap();
    let hub = HostHub::default();

    // 中继证书的指纹不对（被控端重装过，或有人冒充）
    let mut wrong_cert = c.clone();
    wrong_cert.relay_fingerprint = "00".repeat(32);
    let e = connect_err(&hub, "127.0.0.1", &wrong_cert).await;
    assert_eq!(e.reason, Reason::HostChanged, "{e:?}");

    // 被控端公钥不对
    let mut wrong_key = c.clone();
    wrong_key.host_key = airhand_ctl::Identity::generate().public_hex();
    let e = connect_err(&hub, "127.0.0.1", &wrong_key).await;
    assert_eq!(e.reason, Reason::HostChanged, "{e:?}");

    // 登记时记下的协议版本和本机不同：不连，报版本不一致并带双方版本
    let mut old = c.clone();
    old.airhand_version = "0.4.0".into();
    old.host_version = "0.0.9".into();
    let e = connect_err(&hub, "127.0.0.1", &old).await;
    assert_eq!(e.reason, Reason::Mismatch);
    let json = serde_json::to_value(&e).unwrap();
    assert_eq!(json["reason"], "mismatch");
    assert_eq!(json["versions"], serde_json::json!({ "host": "0.0.9", "ours": OUR_VERSION }));

    // 别的错误不带 versions
    assert!(serde_json::to_value(StreamError::other("x")).unwrap().get("versions").is_none());
    // 原来的凭据照样能连（上面失败的几次没有弄坏缓存）
    let mut s = hub.connect("127.0.0.1", &c, &Options::default()).await.expect("连不上");
    hello(&mut s).await;
    core.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connect_waits_a_little_for_the_host_to_come_online() {
    let core = start_core();
    let port = core.local_addr().port();
    let c = enroll_as(port, USER, GOOD_PW, None).await.unwrap();
    let hub = HostHub::default();
    // 会话进程 1.5 秒后才起来（被控端服务刚启动）：连接等它
    let connecting = async {
        let mut s = hub.connect("127.0.0.1", &c, &Options::default()).await.expect("会话进程起来后没连上");
        hello(&mut s).await;
    };
    let later = async {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        drop(start_session_process(&core).await);
    };
    tokio::join!(connecting, later);
    core.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connect_to_a_silent_port_is_unreachable() {
    let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut c = credential::tests::sample();
    c.port = silent.local_addr().unwrap().port();
    c.airhand_version = airhand_ctl::AIRHAND_VERSION.into();
    let hub = HostHub::default();
    let e = connect_err(&hub, "127.0.0.1", &c).await;
    assert_eq!(e.reason, Reason::Unreachable, "{e:?}");
    // 坏地址
    assert_eq!(connect_err(&hub, "a b", &c).await.reason, Reason::Other);
}

// ---------- 和界面的契约 ----------

/// 命令的结构化返回和 packages/ui/src/types.ts、apps/desktop/src/tauri-backend.ts 用的名字一致
#[test]
fn names_match_the_ui_contract() {
    let types = include_str!("../../../../../../packages/ui/src/types.ts");
    let backend = include_str!("../../../../src/tauri-backend.ts");
    let quoted = |v: serde_json::Value| v.as_str().unwrap().to_string();
    for s in [ProbeState::Present, ProbeState::Other, ProbeState::Absent, ProbeState::Unreachable] {
        let name = quoted(serde_json::to_value(s).unwrap());
        assert!(types.contains(&format!("'{name}'")), "types.ts 的 StreamHostProbe 没有 {name}");
        assert!(backend.contains(&format!("'{name}'")), "tauri-backend.ts 没有认 {name}");
    }
    let kinds = [
        EnrollKind::Denied,
        EnrollKind::NotAllowed,
        EnrollKind::Full,
        EnrollKind::RateLimited,
        EnrollKind::NotSupported,
        EnrollKind::Mismatch,
        EnrollKind::Unreachable,
        EnrollKind::Timeout,
        EnrollKind::Unavailable,
        EnrollKind::Unverified,
        EnrollKind::Cancelled,
        EnrollKind::Other,
    ];
    for k in kinds {
        let name = quoted(serde_json::to_value(k).unwrap());
        assert!(types.contains(&format!("'{name}'")), "types.ts 的 StreamEnrollFailure 没有 {name}");
        assert!(backend.contains(&format!("'{name}'")), "tauri-backend.ts 没有认 {name}");
    }
    for r in [Reason::Revoked, Reason::HostChanged, Reason::Mismatch] {
        let name = quoted(serde_json::to_value(r).unwrap());
        assert!(types.contains(&format!("'{name}'")), "types.ts 的 StreamErrorReason 没有 {name}");
        assert!(backend.contains(&format!("'{name}'")), "tauri-backend.ts 的 STREAM_REASONS 没有 {name}");
    }
    let e = EnrollError { retry_after_secs: Some(3), ..EnrollError::mismatch(Some("1".into())) };
    for key in serde_json::to_value(&e).unwrap().as_object().unwrap().keys() {
        assert!(backend.contains(key.as_str()), "tauri-backend.ts 没有读 {key}");
    }
    assert!(types.contains("host: string | null") && types.contains("ours: string"), "StreamVersions 的字段");
    assert_eq!(serde_json::to_value(super::super::session::Waiting::FirstFrame).unwrap(), "firstFrame");
    assert!(types.contains("'firstFrame'") && backend.contains("'waiting' in msg"), "StreamWaiting");
    // 界面里的默认端口和这里一致
    assert!(types.contains(&format!("STREAM_HOST_PORT = {}", hp_enroll::DEFAULT_PORT)), "types.ts 的 STREAM_HOST_PORT");
    // 命令的参数名（Tauri 把 snake_case 换成 camelCase）
    for arg in ["reachPort", "probeId", "enrollId", "existing", "request"] {
        assert!(backend.contains(arg), "tauri-backend.ts 没有传 {arg}");
    }
    for cmd in ["stream_probe", "stream_probe_cancel", "stream_enroll", "stream_enroll_cancel"] {
        assert!(backend.contains(&format!("'{cmd}'")), "tauri-backend.ts 没有调 {cmd}");
    }
}

// ---------- 控制通道：查、改显示设置，撤销授权 ----------

mod control {
    use std::sync::{Mutex, OnceLock};

    use airhand_ctl::control::{Display, Mode, Request, Response, Scale, codes};
    use hp_host::ControlHandler;

    use super::super::remote::{self, RemoteDisplayChange, Size};
    use super::*;

    /// 假被控端那台显示器
    struct Screen {
        mode: Mode,
        scale: u32,
        changed: bool,
        /// 头几次改动回 no-session（会话刚建立）
        no_session: u32,
    }

    fn display(s: &Screen) -> Display {
        Display {
            id: "gpu0-src0".into(),
            name: "screen".into(),
            primary: true,
            current: s.mode.clone(),
            modes: vec![Mode { width: 2560, height: 1440, hz: 60 }, Mode { width: 1920, height: 1080, hz: 60 }],
            scale: Some(Scale { current: s.scale, recommended: 100, options: vec![100, 125, 150] }),
            changed: s.changed,
        }
    }

    /// 带控制通道的假被控端（处理函数要用到 HostCore 本身来撤销，起来以后再放进去）
    fn start_with_control(no_session: u32) -> (Arc<HostCore>, Arc<Mutex<Screen>>) {
        let accounts = Arc::new(vec![TestAccount::new(USER, GOOD_PW)]);
        let counter = Arc::new(AtomicUsize::new(0));
        let authenticator: AuthenticatorFactory = Arc::new(move || Box::new(NtlmTestAuthenticator::new(accounts.clone(), counter.clone())));
        let mut cfg = HostConfig::new(CertStore::Memory, authenticator, Arc::new(MemoryPairedStore::default()), Arc::new(MemoryHostKeyStore::default()));
        cfg.listen = (Ipv4Addr::LOCALHOST, 0).into();
        let screen = Arc::new(Mutex::new(Screen { mode: Mode { width: 2560, height: 1440, hz: 60 }, scale: 100, changed: false, no_session }));
        let cell: Arc<OnceLock<Arc<HostCore>>> = Arc::default();
        let (sc, cc) = (screen.clone(), cell.clone());
        let handler: ControlHandler = Arc::new(move |key, req| {
            let (sc, cc) = (sc.clone(), cc.clone());
            Box::pin(async move {
                let mut s = sc.lock().unwrap();
                let busy = |s: &mut Screen| {
                    if s.no_session > 0 {
                        s.no_session -= 1;
                        true
                    } else {
                        false
                    }
                };
                match req {
                    Request::Status => Response::Status {
                        program_version: hp_host::PROGRAM_VERSION.into(),
                        airhand_version: hp_enroll::AIRHAND_VERSION.into(),
                        session_active: true,
                    },
                    Request::Displays => Response::Displays(vec![display(&s)]),
                    Request::SetScale { .. } | Request::SetMode { .. } if busy(&mut s) => Response::error(codes::NO_SESSION, "还没有会话"),
                    Request::SetScale { display, percent } => {
                        if display != "gpu0-src0" {
                            Response::error(codes::NO_DISPLAY, "x")
                        } else if ![100, 125, 150].contains(&percent) {
                            Response::error(codes::UNSUPPORTED, "x")
                        } else {
                            s.scale = percent;
                            s.changed = true;
                            Response::Done
                        }
                    }
                    Request::SetMode { width, height, .. } => {
                        if (width, height) == (2560, 1440) || (width, height) == (1920, 1080) {
                            s.mode = Mode { width, height, hz: 60 };
                            s.changed = true;
                            Response::Done
                        } else {
                            Response::error(codes::UNSUPPORTED, "x")
                        }
                    }
                    Request::Restore => {
                        s.mode = Mode { width: 2560, height: 1440, hz: 60 };
                        s.scale = 100;
                        s.changed = false;
                        Response::Done
                    }
                    Request::RevokeSelf => {
                        let _ = cc.get().unwrap().revoke(&key);
                        Response::Done
                    }
                }
            })
        });
        cfg.control = Some(handler);
        let core = Arc::new(HostCore::start(cfg).unwrap());
        let _ = cell.set(core.clone());
        (core, screen)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn remote_display_reads_and_changes_scale_and_resolution() {
        // 头两次改动回 no-session：会话刚建立时的样子，自动重试后成功
        let (core, screen) = start_with_control(2);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert!(hub.remote("h1").is_some());

        let d = r.remote_display().await.unwrap();
        assert_eq!((d.scale, d.width, d.height), (100, 2560, 1440));
        assert_eq!(d.scales, [100, 125, 150]);
        assert_eq!(d.native, Size { width: 2560, height: 1440 });

        let d = r.set_remote_display(&RemoteDisplayChange { scale: Some(125), resolution: None }).await.unwrap();
        assert_eq!(d.scale, 125);
        assert_eq!(screen.lock().unwrap().no_session, 0, "no-session 时重试过");

        let d = r.set_remote_display(&RemoteDisplayChange { scale: None, resolution: Some(Some(Size { width: 1920, height: 1080 })) }).await.unwrap();
        assert_eq!((d.width, d.height, d.scale), (1920, 1080, 125));
        assert_eq!(d.native, Size { width: 2560, height: 1440 }, "原来的分辨率记着");
        // 还原分辨率（null）：改回连接前的
        let d = r.set_remote_display(&RemoteDisplayChange { scale: None, resolution: Some(None) }).await.unwrap();
        assert_eq!((d.width, d.height), (2560, 1440));

        // 对方不支持的、不合理的
        let e = r.set_remote_display(&RemoteDisplayChange { scale: Some(150), resolution: Some(Some(Size { width: 1234, height: 567 })) }).await.unwrap_err();
        assert_eq!(e, remote::code_text(codes::UNSUPPORTED));
        assert_eq!(r.set_remote_display(&RemoteDisplayChange { scale: Some(50), resolution: None }).await.unwrap_err(), "缩放不正确");
        assert_eq!(
            r.set_remote_display(&RemoteDisplayChange { scale: None, resolution: Some(Some(Size { width: 10, height: 10 })) }).await.unwrap_err(),
            "分辨率不正确"
        );

        // 会话结束：拿掉
        hub.detach_remote("h1");
        assert!(hub.remote("h1").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn no_session_for_too_long_is_reported() {
        let (core, _screen) = start_with_control(10);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        let e = r.set_remote_display(&RemoteDisplayChange { scale: Some(125), resolution: None }).await.unwrap_err();
        assert_eq!(e, remote::code_text(codes::NO_SESSION));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn revoke_self_removes_this_mac_only() {
        let (core, _screen) = start_with_control(0);
        let port = core.local_addr().port();
        let c = enroll_as(port, USER, GOOD_PW, None).await.unwrap();
        let other = enroll_as(port, USER, GOOD_PW, Some(r#"{"v":1}"#)).await.unwrap();
        assert_eq!(core.paired().len(), 2);
        remote::revoke_self("127.0.0.1", &c).await.expect("撤销失败");
        let left = core.paired();
        assert_eq!(left.len(), 1);
        assert_eq!(airhand_link::secure::hex(&left[0].key), Identity::from_private_hex(&other.identity).unwrap().public_hex());
        // 再撤销一次：对方已经不认识本机，结果一样，算成功
        remote::revoke_self("127.0.0.1", &c).await.expect("第二次撤销");
        // 撤销后控制通道也用不了
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert_eq!(r.remote_display().await.unwrap_err(), remote::failure_text(&airhand_ctl::ControlFailure::Denied));

        // 指纹不对（对面不是登记时那台）、连不上：报错（本机凭据由界面删）
        let mut wrong = other.clone();
        wrong.relay_fingerprint = "00".repeat(32);
        assert!(remote::revoke_self("127.0.0.1", &wrong).await.is_err());
        assert_eq!(core.paired().len(), 1);
        let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut gone = other.clone();
        gone.port = silent.local_addr().unwrap().port();
        assert_eq!(
            remote::revoke_self("127.0.0.1", &gone).await.unwrap_err(),
            remote::failure_text(&airhand_ctl::ControlFailure::Timeout)
        );
    }

    #[test]
    fn remote_display_json_matches_the_ui_contract() {
        let d = remote::RemoteDisplay { scale: 125, scales: vec![100, 125], width: 1920, height: 1080, native: Size { width: 2560, height: 1440 } };
        assert_eq!(
            serde_json::to_value(&d).unwrap(),
            serde_json::json!({ "scale": 125, "scales": [100, 125], "width": 1920, "height": 1080, "native": { "width": 2560, "height": 1440 } })
        );
        let types = include_str!("../../../../../../packages/ui/src/types.ts");
        for f in ["scale: number;", "scales: number[];", "native: { width: number; height: number };", "resolution?: { width: number; height: number } | null;"] {
            assert!(types.contains(f), "types.ts 里没有 {f}");
        }
        let parse = |v: serde_json::Value| serde_json::from_value::<RemoteDisplayChange>(v).unwrap();
        assert_eq!(parse(serde_json::json!({})), RemoteDisplayChange { scale: None, resolution: None });
        assert_eq!(parse(serde_json::json!({ "resolution": null })), RemoteDisplayChange { scale: None, resolution: Some(None) });
        assert_eq!(
            parse(serde_json::json!({ "scale": 150, "resolution": { "width": 1920, "height": 1080 } })),
            RemoteDisplayChange { scale: Some(150), resolution: Some(Some(Size { width: 1920, height: 1080 })) }
        );
        let backend = include_str!("../../../../src/tauri-backend.ts");
        for cmd in ["'stream_remote_display'", "'stream_set_remote_display'", "'stream_revoke_self'"] {
            assert!(backend.contains(cmd), "tauri-backend.ts 没有调 {cmd}");
        }
        assert!(backend.contains("remoteDisplay"), "tauri-backend.ts 没有读 ConnectReply.remoteDisplay");
    }
}
