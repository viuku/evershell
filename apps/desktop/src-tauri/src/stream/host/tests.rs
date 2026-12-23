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

    use airhand_ctl::control::{Display, HANDOVER_DRIVE, HANDOVER_FILE, HANDOVER_TEXT_LEN, HandoverToken, Mode, Request, Response, Scale, codes};
    use hp_host::ControlHandler;

    use super::super::drive::{DriveHost, DriveSink};
    use super::super::handover;
    use super::super::remote::{self, HandOver, Refused, RemoteDisplayChange, Size};
    use crate::rdp::DriveUpdate;
    use crate::stream::manager::{StreamManager, introduce};
    use crate::stream::session::{Active, BoxFut, Core, Event, Screen as Screen_, StatsReply, ViewRect};
    use crate::stream::video::{EncodedFrame, Submit, VideoEvent};
    use crate::stream::view::Rect;
    use super::*;

    /// 假被控端那台显示器
    struct Screen {
        mode: Mode,
        scale: u32,
        changed: bool,
        /// 头几次改动回 no-session（会话刚建立）
        no_session: u32,
        /// 会哪些后来加的事（旧版组件是空的）
        features: Vec<String>,
        /// 收到的「断开时锁屏」请求
        lock_requests: Vec<Request>,
        /// 收到「要走了」时怎么回答
        leaving_reply: Response,
        /// 收到「要走了」、交接时不回答
        mute: bool,
        /// 收到的交接口令，和给它的回答
        handovers: Vec<HandoverToken>,
        handover_reply: Response,
        /// 有值时照真的被控端做第二道核对：从远程桌面的虚拟盘读口令文件，和请求里的一样才按 `handover_reply` 回答
        handover_drive: Option<FakeDrive>,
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
        let screen = Arc::new(Mutex::new(Screen { mode: Mode { width: 2560, height: 1440, hz: 60 }, scale: 100, changed: false, no_session, features: Response::all_features(), lock_requests: Vec::new(), leaving_reply: Response::Left { locked: true }, mute: false, handovers: Vec::new(), handover_reply: Response::Done, handover_drive: None }));
        let cell: Arc<OnceLock<Arc<HostCore>>> = Arc::default();
        let (sc, cc) = (screen.clone(), cell.clone());
        let handler: ControlHandler = Arc::new(move |hp_host::Caller { key, .. }, req| {
            let (sc, cc) = (sc.clone(), cc.clone());
            Box::pin(async move {
                if matches!(req, Request::Leaving | Request::HandOver { .. }) && sc.lock().unwrap().mute {
                    std::future::pending::<()>().await;
                }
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
                        features: s.features.clone(),
                    },
                    Request::Displays => Response::Displays(vec![display(&s)]),
                    Request::SetScale { .. } | Request::SetMode { .. } | Request::LockOnDisconnect { .. } if busy(&mut s) => Response::error(codes::NO_SESSION, "还没有会话"),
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
                    Request::LockOnDisconnect { .. } => {
                        s.lock_requests.push(req);
                        Response::Done
                    }
                    Request::Leaving => {
                        s.lock_requests.push(req);
                        s.leaving_reply.clone()
                    }
                    Request::HandOver { token } => {
                        let matches = s.handover_drive.as_ref().is_none_or(|d| d.file(HANDOVER_FILE).as_deref().and_then(HandoverToken::parse).as_ref() == Some(&token));
                        s.handovers.push(token);
                        if matches { s.handover_reply.clone() } else { Response::error(codes::DENIED, "x") }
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

    /// 断开时锁屏：设置遇到 no-session 会重试；断开前说一声，被控端接受了就不用发 Win+L
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_host_takes_over_locking() {
        let (core, screen) = start_with_control(2);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert!(!r.leave().await, "还没设过：照旧发 Win+L");
        assert!(r.set_lock_on_disconnect(true).await);
        assert!(r.leave().await);
        assert_eq!(screen.lock().unwrap().lock_requests, [Request::LockOnDisconnect { lock: true }, Request::Leaving]);
        assert!(!r.leave().await, "只说一次");
        r.close().await;

        // 设的是不锁：也告诉被控端（重连时它会沿用原来的），断开前不用说
        let r = hub.attach_remote("h2", "127.0.0.1", &c).unwrap();
        assert!(r.set_lock_on_disconnect(false).await);
        assert!(!r.leave().await);
        assert_eq!(screen.lock().unwrap().lock_requests.last(), Some(&Request::LockOnDisconnect { lock: false }));
    }

    /// 只有对方明确说锁上了才不发 Win+L：说没锁、没有会话、含糊的「完成」都照旧发
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn only_an_explicit_locked_answer_replaces_the_lock_keys() {
        let (core, screen) = start_with_control(0);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let cases = [
            (Response::Left { locked: true }, true),
            (Response::Left { locked: false }, false),
            (Response::Done, false),
            (Response::error(codes::NO_SESSION, "x"), false),
        ];
        for (reply, want) in cases {
            screen.lock().unwrap().leaving_reply = reply.clone();
            let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
            assert!(r.set_lock_on_disconnect(true).await);
            assert_eq!(r.leave().await, want, "{reply:?}");
            r.close().await;
        }
    }

    /// 旧版组件不会：不发它不认识的请求，控制通道照常能用，调用方退回发 Win+L
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_old_host_falls_back_to_lock_keys() {
        let (core, screen) = start_with_control(0);
        screen.lock().unwrap().features.clear();
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert!(!r.set_lock_on_disconnect(true).await);
        assert!(!r.leave().await);
        assert!(screen.lock().unwrap().lock_requests.is_empty());
        assert!(r.remote_display().await.is_ok());
    }

    /// 能不能粘贴本机公告的文件按 `features` 说的；同一次连接只问一次，重新连接以后重新问；控制通道连不上时不知道
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn clipboard_files_follow_the_host_features() {
        let (core, screen) = start_with_control(0);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert_eq!(r.clipboard_files().await, Some(true));
        // 只会锁屏的那一版
        screen.lock().unwrap().features = vec![Response::LOCK_ON_DISCONNECT.into()];
        assert_eq!(r.clipboard_files().await, Some(true), "这次连接问过了");
        let r = hub.attach_remote("h2", "127.0.0.1", &c).unwrap();
        assert_eq!(r.clipboard_files().await, Some(false));
        assert!(r.set_lock_on_disconnect(true).await);
        // 会话结束以后，后台没做完的不再把控制通道连回来
        r.close().await;
        assert!(r.remote_display().await.is_err());
        let r = hub.attach_remote("h3", "127.0.0.1", &c).unwrap();
        r.close().await;
        assert_eq!(r.clipboard_files().await, None);
    }

    /// 只记下断开时被控端接没接手的假会话
    struct FakeSession {
        id: String,
        /// close、abandon 各收到的 `host_locked`
        ended: Arc<Mutex<Vec<(&'static str, bool)>>>,
    }

    impl Active for FakeSession {
        fn id(&self) -> &str {
            &self.id
        }
        fn owner(&self) -> &str {
            "main"
        }
        fn input(&self, _: Vec<serde_json::Value>) {}
        fn type_text(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn set_clipboard(&self, _: String) -> Result<(), String> {
            Ok(())
        }
        fn set_clipboard_image(&self, _: airhand_ctl::Bytes, _: u32, _: u32) -> Result<(), String> {
            Ok(())
        }
        fn set_clipboard_files(&self, _: Vec<std::path::PathBuf>) -> BoxFut<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn clear_clipboard_files(&self) {}
        fn receive_clipboard_images(&self, _: bool) {}
        fn stop_clipboard(&self) {}
        fn set_view(&self, _: ViewRect) {}
        fn apply_settings(&self, _: serde_json::Value) -> Result<u32, String> {
            Ok(0)
        }
        fn stats(&self) -> StatsReply {
            StatsReply { bytes: 0, frames: 0, latency_ms: None }
        }
        fn close(&self, host_locked: bool) -> BoxFut<'_, ()> {
            self.ended.lock().unwrap().push(("close", host_locked));
            Box::pin(async {})
        }
        fn abandon(&self, host_locked: bool) {
            self.ended.lock().unwrap().push(("abandon", host_locked));
        }
        fn is_done(&self) -> bool {
            false
        }
    }

    struct NoScreen;

    impl Screen_ for NoScreen {
        fn start_video(&self, _: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<(), String> {
            Ok(())
        }
        fn submit(&self, _: EncodedFrame) -> Submit {
            Submit::NeedKeyframe
        }
        fn start_audio(&self, _: u32) {}
        fn audio(&self, _: Option<&[u8]>) {}
        fn presented(&self) -> u64 {
            0
        }
        fn place(&self, _: Rect, _: bool) {}
        fn stop(&self) {}
    }

    /// 连上以后该说的说了、该问的问了；断开和退出应用之前都先请被控端锁屏，它接手了会话就不再发 Win+L。
    /// 旧版组件、设的是不锁时，会话那边照自己的设置办
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_manager_asks_the_host_before_disconnecting() {
        // (组件会的, 设置, 被控端接手, 界面收到的「能粘贴文件」, 被控端收到的请求)
        let lock = |lock| Request::LockOnDisconnect { lock };
        let cases = [
            (Response::all_features(), true, true, true, vec![lock(true), Request::Leaving]),
            (Response::all_features(), false, false, true, vec![lock(false)]),
            (Vec::new(), true, false, false, vec![]),
            (Vec::new(), false, false, false, vec![]),
        ];
        for (features, want_lock, host_locked, files, requests) in cases {
            for quit in [false, true] {
                let (core, screen) = start_with_control(0);
                screen.lock().unwrap().features = features.clone();
                let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
                let manager = StreamManager::default();
                let ended = Arc::new(Mutex::new(Vec::new()));
                manager.insert(Arc::new(FakeSession { id: "h1".into(), ended: ended.clone() }));
                let remote = manager.host().attach_remote("h1", "127.0.0.1", &c).unwrap();
                let events = Arc::new(Mutex::new(Vec::new()));
                let sink = events.clone();
                let ui = Core::new(Arc::new(NoScreen), Box::new(move |e| sink.lock().unwrap().push(e)));
                introduce(remote, ui, want_lock).await;
                assert_eq!(*events.lock().unwrap(), [Event::ClipboardFiles(files)]);
                if quit {
                    // 在 tokio 的线程上调也不崩溃
                    manager.shutdown();
                } else {
                    manager.close("h1", "main").await.unwrap();
                }
                assert_eq!(*ended.lock().unwrap(), [(if quit { "abandon" } else { "close" }, host_locked)]);
                assert_eq!(screen.lock().unwrap().lock_requests, requests);
            }
        }
    }

    /// 控制通道不通：照旧由会话发 Win+L，界面收不到「能粘贴文件」
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_unreachable_control_channel_changes_nothing() {
        let (core, _screen) = start_with_control(0);
        let mut c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        c.relay_fingerprint = "00".repeat(32);
        let manager = StreamManager::default();
        let ended = Arc::new(Mutex::new(Vec::new()));
        manager.insert(Arc::new(FakeSession { id: "h1".into(), ended: ended.clone() }));
        let remote = manager.host().attach_remote("h1", "127.0.0.1", &c).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let ui = Core::new(Arc::new(NoScreen), Box::new(move |e| sink.lock().unwrap().push(e)));
        introduce(remote, ui, true).await;
        assert!(events.lock().unwrap().is_empty());
        manager.close("h1", "main").await.unwrap();
        assert_eq!(*ended.lock().unwrap(), [("close", false)]);
    }

    /// 被控端没有回音：断开不被拖住
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn leaving_does_not_hold_up_the_disconnect() {
        let (core, screen) = start_with_control(0);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let hub = HostHub::default();
        let r = hub.attach_remote("h1", "127.0.0.1", &c).unwrap();
        assert!(r.set_lock_on_disconnect(true).await);
        screen.lock().unwrap().mute = true;
        let began = std::time::Instant::now();
        assert!(!r.leave().await);
        assert!(began.elapsed() < Duration::from_secs(2));
    }

    /// 交接：口令原样送到，各种原因分得开，同一条通道之后照常能用
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn hand_over_reports_what_the_host_said() {
        let (core, screen) = start_with_control(0);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        // 高性能会话还没有连：临时的一个
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        let token = HandoverToken::generate();
        assert_eq!(r.hand_over(&token).await, HandOver::Done);
        assert_eq!(screen.lock().unwrap().handovers, std::slice::from_ref(&token));
        let cases = [
            (codes::NOT_FOUND, Refused::NotFound),
            (codes::LOCKED, Refused::Locked),
            (codes::BUSY, Refused::Busy),
            (codes::DENIED, Refused::Denied),
            (codes::UNAVAILABLE, Refused::Unavailable),
            (codes::RATE_LIMITED, Refused::RateLimited),
            ("something-new", Refused::Other),
        ];
        for (code, want) in cases {
            screen.lock().unwrap().handover_reply = Response::error(code, "x");
            assert_eq!(r.hand_over(&token).await, HandOver::Refused(want));
        }
        assert!(r.remote_display().await.is_ok());
        // 已经结束的不再连
        r.close().await;
        let before = screen.lock().unwrap().handovers.len();
        assert_eq!(r.hand_over(&token).await, HandOver::Unreachable);
        assert_eq!(screen.lock().unwrap().handovers.len(), before);
    }

    /// 旧版组件不会：不发请求。控制通道连不上：说连不上
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn hand_over_is_not_sent_to_an_old_host() {
        let (core, screen) = start_with_control(0);
        screen.lock().unwrap().features = vec![Response::LOCK_ON_DISCONNECT.into(), Response::CLIPBOARD_FILES.into()];
        let mut c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        let token = HandoverToken::generate();
        assert_eq!(r.hand_over(&token).await, HandOver::Unsupported);
        assert!(screen.lock().unwrap().handovers.is_empty());
        // 组件更新以后同一个对象也认得出来
        screen.lock().unwrap().features = Response::all_features();
        assert_eq!(r.hand_over(&token).await, HandOver::Done);

        c.relay_fingerprint = "00".repeat(32);
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        assert_eq!(r.hand_over(&token).await, HandOver::Unreachable);
    }

    /// 等的时候取消：通道不再留着，之后重新连
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn hand_over_can_be_cancelled() {
        let (core, screen) = start_with_control(0);
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        screen.lock().unwrap().mute = true;
        let token = HandoverToken::generate();
        assert!(tokio::time::timeout(Duration::from_secs(1), r.hand_over(&token)).await.is_err());
        screen.lock().unwrap().mute = false;
        assert_eq!(r.hand_over(&token).await, HandOver::Done);
        assert_eq!(screen.lock().unwrap().handovers.len(), 1);
    }

    // ---------- 交接的整个流程（handover.rs） ----------

    /// 公布虚拟盘以后 Windows 怎么回
    #[derive(Clone, Copy, PartialEq)]
    enum Answer {
        Accept,
        Reject,
        /// 没有任何回音（禁用了驱动器重定向时可能这样）
        Silent,
        /// 远程桌面随即断开：回调被丢掉
        Disconnect,
        /// 远程桌面已经不在了：放不上去
        Gone,
    }

    #[derive(Default)]
    struct DriveState {
        files: Vec<(String, Vec<u8>)>,
        sink: Option<Arc<DriveSink>>,
        begun: usize,
        parked: usize,
    }

    #[derive(Clone)]
    struct FakeDrive {
        answer: Answer,
        st: Arc<Mutex<DriveState>>,
    }

    impl FakeDrive {
        fn new(answer: Answer) -> Self {
            Self { answer, st: Arc::default() }
        }

        fn file(&self, name: &str) -> Option<Vec<u8>> {
            self.st.lock().unwrap().files.iter().find(|(n, _)| n == name).map(|(_, d)| d.clone())
        }

        /// 放过一次口令，并且已经拿掉了
        fn withdrawn(&self) -> bool {
            let st = self.st.lock().unwrap();
            st.begun == 1 && st.parked == 1 && st.files.is_empty() && st.sink.is_none()
        }
    }

    impl DriveHost for FakeDrive {
        fn begin(&self, files: Vec<(String, Vec<u8>)>, sink: DriveSink) -> Result<(), String> {
            let sink = Arc::new(sink);
            {
                let mut st = self.st.lock().unwrap();
                st.begun += 1;
                if self.answer == Answer::Gone {
                    return Err("会话不存在或已关闭".into());
                }
                st.files = files;
                st.sink = (self.answer != Answer::Disconnect).then(|| sink.clone());
            }
            match self.answer {
                // 先来一条无关的进度：不能当成已接受
                Answer::Accept => {
                    sink(DriveUpdate::Progress { lines: Vec::new() });
                    sink(DriveUpdate::Accepted);
                }
                Answer::Reject => sink(DriveUpdate::Rejected),
                Answer::Silent | Answer::Disconnect | Answer::Gone => {}
            }
            Ok(())
        }

        fn replace(&self, _: Vec<(String, Vec<u8>)>) -> Result<(), String> {
            unreachable!("交接不换文件")
        }

        fn release(&self) {
            unreachable!("交接不留文件")
        }

        fn park(&self) {
            let mut st = self.st.lock().unwrap();
            st.files.clear();
            st.sink = None;
            st.parked += 1;
        }

        fn type_run_command(&self, _: &'static str) -> std::pin::Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
            unreachable!("交接不输入命令")
        }
    }

    /// 把运行记录收下来，核对口令没有写进去。整个测试进程只能装一个，别的测试的记录也会进来
    struct LogTrap(Mutex<Vec<String>>);

    impl log::Log for LogTrap {
        fn enabled(&self, m: &log::Metadata<'_>) -> bool {
            m.target().starts_with("evershell")
        }
        fn log(&self, r: &log::Record<'_>) {
            if self.enabled(r.metadata()) {
                self.0.lock().unwrap().push(r.args().to_string());
            }
        }
        fn flush(&self) {}
    }

    static LOGS: LogTrap = LogTrap(Mutex::new(Vec::new()));

    /// 会话号是 `tag` 的那几行
    fn logs_of(tag: &str) -> Vec<String> {
        LOGS.0.lock().unwrap().iter().filter(|l| l.starts_with(&format!("[{tag}]"))).cloned().collect()
    }

    fn trap_logs() {
        if log::set_logger(&LOGS).is_ok() {
            log::set_max_level(log::LevelFilter::Trace);
        }
    }

    const DRIVE_WAIT: Duration = Duration::from_millis(300);

    /// 起假被控端、登记好，备好临时的控制通道；被控端照着 `drive` 核对口令
    async fn ready_to_hand_over(drive: &FakeDrive) -> (Arc<HostCore>, Arc<Mutex<Screen>>, remote::RemoteControl) {
        trap_logs();
        let (core, screen) = start_with_control(0);
        screen.lock().unwrap().handover_drive = Some(drive.clone());
        let c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        (core, screen, r)
    }

    /// 接成了：被控端从虚拟盘读到的和请求里的一样；之后口令从盘上拿掉，临时通道关掉；口令不在运行记录里
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn handing_over_puts_the_token_on_the_drive_and_takes_it_away() {
        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        let hub = HostHub::default();
        assert!(handover::hand_over_exclusive(&hub, &drive, &r, "ho-ok", &JobCancel::new(), DRIVE_WAIT).await);
        assert!(drive.withdrawn());
        let token = screen.lock().unwrap().handovers[0].text();
        assert!(r.remote_display().await.is_err(), "临时通道已经关掉，不再连");
        let logs = logs_of("ho-ok");
        for step in ["开始交接", "口令已放到虚拟盘", "对方已接受虚拟盘", "被控端：已接管"] {
            assert!(logs.iter().any(|l| l.contains(step)), "运行记录里没有「{step}」：{logs:?}");
        }
        assert!(!LOGS.0.lock().unwrap().iter().any(|l| l.contains(&token)), "口令进了运行记录");
        // 虚拟盘放开了，之后能安装组件
        assert!(hub.claim_host_job("ho-ok").is_some());
    }

    /// 每次的口令都是新的
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn every_hand_over_uses_a_new_token() {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let drive = FakeDrive::new(Answer::Accept);
            let (_core, screen, r) = ready_to_hand_over(&drive).await;
            assert!(handover::hand_over(&drive, &r, "ho-new", &JobCancel::new(), DRIVE_WAIT).await);
            seen.push(screen.lock().unwrap().handovers[0].clone());
        }
        assert!(seen[0] != seen[1]);
    }

    /// 虚拟盘被拒、没有回音、远程桌面断了、放不上去：退回，不发请求，口令不留在盘上
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn no_request_is_sent_unless_windows_accepts_the_drive() {
        let cases = [
            (Answer::Reject, "ho-reject", "对方未接受虚拟盘（被拒绝），退回"),
            (Answer::Silent, "ho-silent", "对方未接受虚拟盘（没有回音），退回"),
            (Answer::Disconnect, "ho-cut", "对方未接受虚拟盘（远程桌面已断开），退回"),
            (Answer::Gone, "ho-gone", "口令无法放到虚拟盘，退回"),
        ];
        for (answer, tag, line) in cases {
            let drive = FakeDrive::new(answer);
            let (_core, screen, r) = ready_to_hand_over(&drive).await;
            let began = std::time::Instant::now();
            assert!(!handover::hand_over(&drive, &r, tag, &JobCancel::new(), DRIVE_WAIT).await);
            assert!(began.elapsed() < Duration::from_secs(3), "{tag} 等得太久");
            assert!(screen.lock().unwrap().handovers.is_empty(), "{tag} 发了请求");
            assert!(drive.withdrawn(), "{tag} 口令还在盘上");
            assert!(logs_of(tag).iter().any(|l| l.contains(line)), "{:?}", logs_of(tag));
        }
    }

    /// 被控端拒绝、不会、连不上：退回，只问一次，口令照样拿掉
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn refusals_fall_back_and_still_take_the_token_away() {
        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        screen.lock().unwrap().handover_reply = Response::error(codes::LOCKED, "x");
        assert!(!handover::hand_over(&drive, &r, "ho-locked", &JobCancel::new(), DRIVE_WAIT).await);
        assert_eq!(screen.lock().unwrap().handovers.len(), 1, "不重发");
        assert!(drive.withdrawn());
        assert!(logs_of("ho-locked").iter().any(|l| l.contains("拒绝（locked）")));

        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        screen.lock().unwrap().features = vec![Response::LOCK_ON_DISCONNECT.into()];
        assert!(!handover::hand_over(&drive, &r, "ho-old", &JobCancel::new(), DRIVE_WAIT).await);
        assert!(screen.lock().unwrap().handovers.is_empty());
        assert!(drive.withdrawn());
        assert!(logs_of("ho-old").iter().any(|l| l.contains("不支持")));

        let drive = FakeDrive::new(Answer::Accept);
        let (core, _screen, _) = ready_to_hand_over(&drive).await;
        let mut c = enroll_as(core.local_addr().port(), USER, GOOD_PW, None).await.unwrap();
        c.relay_fingerprint = "00".repeat(32);
        let r = remote::RemoteControl::new("127.0.0.1", &c, String::new(), remote::Natives::default());
        assert!(!handover::hand_over(&drive, &r, "ho-down", &JobCancel::new(), DRIVE_WAIT).await);
        assert!(drive.withdrawn());
        assert!(logs_of("ho-down").iter().any(|l| l.contains("不通")));
    }

    /// 虚拟盘正给安装组件用着：直接退回，盘上的东西一点不动
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_busy_drive_is_left_alone() {
        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        let hub = HostHub::default();
        let installing = hub.claim_host_job("ho-busy").unwrap();
        assert!(!handover::hand_over_exclusive(&hub, &drive, &r, "ho-busy", &JobCancel::new(), DRIVE_WAIT).await);
        assert!(screen.lock().unwrap().handovers.is_empty());
        {
            let st = drive.st.lock().unwrap();
            assert_eq!((st.begun, st.parked), (0, 0));
        }
        drop(installing);
        assert!(handover::hand_over_exclusive(&hub, &drive, &r, "ho-busy", &JobCancel::new(), DRIVE_WAIT).await);
    }

    /// 取消：等被控端回答时、等虚拟盘时、一开始就取消的，都马上返回；口令不留在盘上
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn cancelling_takes_the_token_away_at_once() {
        // 等被控端回答时
        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        screen.lock().unwrap().mute = true;
        let cancel = JobCancel::new();
        let (d2, c2) = (drive.clone(), cancel.clone());
        let task = tokio::spawn(async move { handover::hand_over(&d2, &r, "ho-cancel", &c2, DRIVE_WAIT).await });
        let waiting = async {
            while !logs_of("ho-cancel").iter().any(|l| l.contains("正在请求被控端")) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap();
        assert!(drive.file(HANDOVER_FILE).is_some(), "等回答期间口令要留在盘上");
        cancel.cancel();
        assert!(!tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap());
        assert!(drive.withdrawn());

        // 等虚拟盘时
        let drive = FakeDrive::new(Answer::Silent);
        let (_core, _screen, r) = ready_to_hand_over(&drive).await;
        let cancel = JobCancel::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            c2.cancel();
        });
        let run = handover::hand_over(&drive, &r, "ho-cancel2", &cancel, Duration::from_secs(60));
        assert!(!tokio::time::timeout(Duration::from_secs(2), run).await.unwrap());
        assert!(drive.withdrawn());

        // 一开始就取消：口令根本没放上去
        let drive = FakeDrive::new(Answer::Accept);
        let (_core, screen, r) = ready_to_hand_over(&drive).await;
        assert!(!handover::hand_over(&drive, &r, "ho-cancel3", &cancel, DRIVE_WAIT).await);
        assert_eq!(drive.st.lock().unwrap().begun, 0);
        assert!(screen.lock().unwrap().handovers.is_empty());
    }

    /// 命令的名字、参数两边一致
    #[test]
    fn hand_over_names_match_the_ui_contract() {
        let types = include_str!("../../../../../../packages/ui/src/types.ts");
        assert!(types.contains("handOver?(host: string, via: StreamVia, credential: string, signal?: AbortSignal): Promise<boolean>;"));
        let backend = include_str!("../../../../src/tauri-backend.ts");
        for text in ["'stream_hand_over'", "'stream_hand_over_cancel'", "handOverId"] {
            assert!(backend.contains(text), "tauri-backend.ts 里没有 {text}");
        }
    }

    /// 口令文件放得进虚拟盘，盘名两边一致
    #[test]
    fn the_handover_file_fits_the_virtual_drive() {
        use rdp_core::drive::{DRIVE_NAME, DriveFiles};
        assert_eq!(HANDOVER_DRIVE, DRIVE_NAME);
        let text = HandoverToken::generate().text().into_bytes();
        assert_eq!(text.len(), HANDOVER_TEXT_LEN);
        assert!(DriveFiles::new(vec![(HANDOVER_FILE.into(), text)]).is_ok());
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
