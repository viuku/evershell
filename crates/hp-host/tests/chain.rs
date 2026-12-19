//! 整条链路的集成测试（进程内，只用本机回环地址，账户和密码都是明显的假值）：
//!
//! - 被控端：`HostCore`（内存证书、hp-enroll 的测试账户表冒充 Windows、内存里的已配对列表和身份密钥），
//!   加一个假会话进程（airhand-link 的被控端一侧，带固定凭据登记，准入用 `PairedGate`，会话开始发 Hello，
//!   自己的主控端被撤销时结束会话）。
//! - 主控端：只给「127.0.0.1:端口 + 用户名 + 密码」→ `airhand_ctl::enroll` 登记 → 用得到的指纹、控制码、公钥
//!   经 `airhand_ctl::Controller` 连接 → 收到 Hello。

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use airhand_ctl::{
    Controller, EnrollFailure, EnrollRequest, Enrollment, Event, Options, Problem, RelayConfig,
    Target, VersionCheck,
};
use airhand_link::LinkConfig;
use airhand_link::host::{
    self, Acks, Admitted, HostEvents, Incoming, Platform, Request, Senders, Start, serve,
};
use airhand_proto::handshake::PublicKey;
use airhand_proto::session::{
    ByeReason, Codec, DeviceActionStatus, DisplayInfo, HostHello, HostMsg, Platform as Os,
};
use airhand_proto::signal::Reclaim;
use hp_enroll::test_auth::{NtlmTestAuthenticator, TestAccount};
use hp_host::{
    AuthenticatorFactory, HostConfig, HostCore, MemoryHostKeyStore, MemoryPairedStore, PairedGate,
};
use hp_relay::CertStore;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const USER: &str = "tester";
const GOOD_PW: &str = "fake-Password-1";
const WRONG_PW: &str = "fake-Wrong-9";
const DEVICE: &str = "测试用的 Mac";

// ---------- 被控端 ----------

struct Host {
    core: HostCore,
    /// 走到「核对密码」这一步的次数
    verifications: Arc<AtomicUsize>,
}

fn accounts() -> Arc<Vec<TestAccount>> {
    let mut not_allowed = TestAccount::new("plainuser", "fake-Plain-2");
    not_allowed.allowed = false;
    Arc::new(vec![TestAccount::new(USER, GOOD_PW), not_allowed])
}

fn start_core() -> Host {
    let verifications = Arc::new(AtomicUsize::new(0));
    let (acc, ver) = (accounts(), verifications.clone());
    let authenticator: AuthenticatorFactory =
        Arc::new(move || Box::new(NtlmTestAuthenticator::new(acc.clone(), ver.clone())));
    let mut cfg = HostConfig::new(
        CertStore::Memory,
        authenticator,
        Arc::new(MemoryPairedStore::default()),
        Arc::new(MemoryHostKeyStore::default()),
    );
    cfg.listen = (Ipv4Addr::LOCALHOST, 0).into();
    Host {
        core: HostCore::start(cfg).unwrap(),
        verifications,
    }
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
    let link = Arc::new(
        LinkConfig::new(relay.to_string(), core.fingerprint(), "fake-host", "test").unwrap(),
    );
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
                        move |a: &Admitted, senders| FakePlatform {
                            senders,
                            gate: g,
                            key: a.key,
                        },
                    )
                    .await;
                }
            },
            cmds,
        )
        .await;
    });
    let code = tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("会话进程没登记上")
        .unwrap();
    assert_eq!(code, hp_host::FIXED_CODE);
    task
}

// ---------- 主控端 ----------

async fn enroll_as(
    port: u16,
    id: &airhand_ctl::Identity,
    user: &str,
    pw: &str,
) -> Result<Enrollment, EnrollFailure> {
    airhand_ctl::enroll(&EnrollRequest {
        host: "127.0.0.1",
        port,
        username: user,
        domain: None,
        password: pw,
        identity: id,
        device_name: DEVICE,
        timeout: Duration::from_secs(20),
    })
    .await
}

async fn controller(e: &Enrollment, id: &airhand_ctl::Identity) -> Controller {
    let ctl = Controller::start(
        &RelayConfig {
            address: e.address.to_string(),
            fingerprint: e.relay_fingerprint.clone(),
            name: "test-controller".into(),
        },
        id,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    ctl.wait_connected(Duration::from_secs(10)).await.unwrap();
    ctl
}

fn target(e: &Enrollment) -> Target {
    Target {
        code: e.code.clone(),
        host_key: Some(e.host_key.clone()),
        pairing: None,
        resume: None,
    }
}

/// 等到 Hello，返回对方报的程序版本
async fn hello(session: &mut airhand_ctl::Session) -> String {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match session.recv().await {
                Some(Event::Hello { version, .. }) => break version,
                Some(Event::Closed { reason, .. }) => panic!("会话结束了：{reason}"),
                Some(_) => continue,
                None => panic!("会话结束了"),
            }
        }
    })
    .await
    .expect("没等到 Hello")
}

async fn connect_hello(ctl: &Controller, t: &Target) -> airhand_ctl::Session {
    let mut s = ctl
        .connect_when_online(t, &Options::default(), Duration::from_secs(15))
        .await
        .expect("连不上");
    hello(&mut s).await;
    s
}

/// 期望连接被被控端的端到端握手拒绝（没配对、被撤销）
async fn assert_refused(ctl: &Controller, t: &Target, what: &str) {
    match ctl
        .connect_when_online(t, &Options::default(), Duration::from_secs(15))
        .await
    {
        Err(airhand_ctl::Error::Problem(Problem::PairingRequired)) => {}
        Err(e) => panic!("{what}：被拒的原因不对：{e}"),
        Ok(_) => panic!("{what}：连上了"),
    }
}

// ---------- 测试 ----------

/// 只凭「地址 + 用户名 + 密码」登记，然后连上收到 Hello；第二次不带密码直接连
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn address_and_windows_password_are_enough() {
    let host = start_core();
    let _session_process = start_session_process(&host.core).await;
    let port = host.core.local_addr().port();
    let id = airhand_ctl::Identity::generate();

    let e = enroll_as(port, &id, USER, GOOD_PW).await.expect("登记失败");
    // 拿到的就是被控端的那几样
    assert_eq!(e.relay_fingerprint, host.core.fingerprint());
    assert_eq!(
        e.host_key,
        airhand_link::secure::hex(&host.core.gate().public_key())
    );
    assert_eq!(e.code, hp_host::FIXED_CODE.to_string());
    assert_eq!(e.airhand_version, hp_enroll::AIRHAND_VERSION);
    assert_eq!(
        e.version_check(hp_host::PROGRAM_VERSION),
        VersionCheck::Compatible
    );
    // 被控端记下了这台主控端
    let paired = host.core.paired();
    assert_eq!(paired.len(), 1);
    assert_eq!(airhand_link::secure::hex(&paired[0].key), id.public_hex());
    assert_eq!(paired[0].device, DEVICE);
    assert_eq!(paired[0].account, USER);

    let ctl = controller(&e, &id).await;
    let mut s = ctl
        .connect_when_online(&target(&e), &Options::default(), Duration::from_secs(15))
        .await
        .unwrap();
    assert_eq!(s.info().host_key, e.host_key);
    let version = hello(&mut s).await;
    assert_eq!(
        airhand_ctl::check_versions(None, &version, hp_host::PROGRAM_VERSION),
        VersionCheck::Compatible
    );
    s.disconnect();
    drop(s);
    drop(ctl);

    // 第二次：新的主控端服务（相当于重开应用），只用存下的指纹、控制码、公钥，不碰密码
    let before = host.verifications.load(Ordering::SeqCst);
    let ctl = controller(&e, &id).await;
    connect_hello(&ctl, &target(&e)).await;
    assert_eq!(host.verifications.load(Ordering::SeqCst), before);
    host.core.shutdown().await;
}

/// 错密码登记失败，之后用那把没登记上的公钥连接被拒；账户不在允许的组里也登记不了；
/// 带配对码的连接被拒，而且不占登记的失败次数
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrong_password_or_group_does_not_pair() {
    let host = start_core();
    let _session_process = start_session_process(&host.core).await;
    let port = host.core.local_addr().port();
    let id = airhand_ctl::Identity::generate();

    assert_eq!(
        enroll_as(port, &id, USER, WRONG_PW).await.unwrap_err(),
        EnrollFailure::Denied
    );
    // 密码对了、账户不在允许的组：单独的种类（2026-12-19 起）
    assert_eq!(
        enroll_as(port, &id, "plainuser", "fake-Plain-2")
            .await
            .unwrap_err(),
        EnrollFailure::NotAllowed
    );
    assert!(host.core.paired().is_empty());
    let verified = host.verifications.load(Ordering::SeqCst);
    assert_eq!(verified, 2);

    // 主控端从别处知道了被控端的指纹、公钥、控制码（这些不是机密），也连不进去
    let e = Enrollment {
        address: host.core.local_addr(),
        host_key: airhand_link::secure::hex(&host.core.gate().public_key()),
        relay_fingerprint: host.core.fingerprint().to_string(),
        code: hp_host::FIXED_CODE.to_string(),
        program_version: hp_host::PROGRAM_VERSION.into(),
        airhand_version: hp_enroll::AIRHAND_VERSION.into(),
    };
    let ctl = controller(&e, &id).await;
    assert_refused(&ctl, &target(&e), "错密码之后").await;

    // 带配对码：被控端不接受配对，且这一步不碰 Windows 验证
    for code in ["123456", "000000", "654321"] {
        let t = Target {
            pairing: Some(code.into()),
            host_key: None,
            ..target(&e)
        };
        match ctl.connect(&t, &Options::default()).await {
            Err(airhand_ctl::Error::Problem(Problem::PairingUnavailable)) => {}
            Err(e) => panic!("带配对码被拒的原因不对：{e}"),
            Ok(_) => panic!("带配对码连上了"),
        }
    }
    assert_eq!(host.verifications.load(Ordering::SeqCst), verified);
    // 配对码试过之后，正确的密码照样能登记（没被算进登记的失败次数）
    enroll_as(port, &id, USER, GOOD_PW).await.expect("登记失败");
    connect_hello(&ctl, &target(&e)).await;
    host.core.shutdown().await;
}

/// 被控端撤销一台主控端：它正在进行的会话结束，再连被拒，重新登记后才能连
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_a_controller_kicks_it_and_requires_enrolling_again() {
    let host = start_core();
    let _session_process = start_session_process(&host.core).await;
    let port = host.core.local_addr().port();
    let id = airhand_ctl::Identity::generate();
    let other = airhand_ctl::Identity::generate();

    let e = enroll_as(port, &id, USER, GOOD_PW).await.unwrap();
    enroll_as(port, &other, USER, GOOD_PW).await.unwrap();
    assert_eq!(host.core.paired().len(), 2);
    let ctl = controller(&e, &id).await;
    let other_ctl = controller(&e, &other).await;
    let mut s = connect_hello(&ctl, &target(&e)).await;
    let mut other_s = connect_hello(&other_ctl, &target(&e)).await;

    let key = airhand_link::secure::unhex32(&id.public_hex()).unwrap();
    assert!(host.core.revoke(&key).unwrap());
    // 被撤销的会话结束
    let closed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match s.recv().await {
                Some(Event::Closed { reason, retry }) => break Some((reason, retry)),
                Some(_) => continue,
                None => break None,
            }
        }
    })
    .await
    .expect("撤销后会话没有结束");
    // 结束原因不一定是「被踢」：被控端发的 Bye 有时赶不上流先被关掉，主控端看到的是「连接出错、可以重连」
    // （见 pitfalls.md）。可以重连也无妨：下面验证了重连会被端到端握手拒绝
    eprintln!("撤销后会话结束：{closed:?}");
    // 没被撤销的那台不受影响
    tokio::time::sleep(Duration::from_millis(300)).await;
    other_s.input(Vec::new());
    assert!(
        matches!(
            tokio::time::timeout(Duration::from_millis(200), other_s.recv()).await,
            Err(_) | Ok(Some(Event::Stats(_) | Event::Other(_)))
        ),
        "没被撤销的会话也结束了"
    );

    assert_refused(&ctl, &target(&e), "撤销之后").await;
    // 重新登记就又能连
    enroll_as(port, &id, USER, GOOD_PW).await.unwrap();
    connect_hello(&ctl, &target(&e)).await;
    host.core.shutdown().await;
}

/// 连续错密码触发限速：限速期间正确密码也不放行；已配对的主控端不受影响，照常连接
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rate_limit_blocks_enrolling_but_not_paired_controllers() {
    let host = start_core();
    let _session_process = start_session_process(&host.core).await;
    let port = host.core.local_addr().port();
    let paired = airhand_ctl::Identity::generate();
    let e = enroll_as(port, &paired, USER, GOOD_PW).await.unwrap();

    let attacker = airhand_ctl::Identity::generate();
    for _ in 0..3 {
        assert_eq!(
            enroll_as(port, &attacker, USER, WRONG_PW)
                .await
                .unwrap_err(),
            EnrollFailure::Denied
        );
    }
    let verified = host.verifications.load(Ordering::SeqCst);
    match enroll_as(port, &attacker, USER, GOOD_PW).await {
        Err(EnrollFailure::RateLimited { retry_after }) => {
            assert!(retry_after >= Duration::from_secs(1), "{retry_after:?}")
        }
        other => panic!("限速期间正确密码：{other:?}"),
    }
    // 被限速的那次没走到核对密码
    assert_eq!(host.verifications.load(Ordering::SeqCst), verified);
    assert_eq!(host.core.paired().len(), 1);

    let ctl = controller(&e, &paired).await;
    connect_hello(&ctl, &target(&e)).await;
    host.core.shutdown().await;
}

/// 会话进程重启（中继不重启）：主控端等到它上线后自动重连
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn controller_waits_for_the_session_process_to_come_back() {
    let host = start_core();
    let session_process = start_session_process(&host.core).await;
    let port = host.core.local_addr().port();
    let id = airhand_ctl::Identity::generate();
    let e = enroll_as(port, &id, USER, GOOD_PW).await.unwrap();
    let ctl = controller(&e, &id).await;
    let s = connect_hello(&ctl, &target(&e)).await;
    let resume = s.info().resume;
    drop(s);

    session_process.abort();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while host.core.relay_stats().hosts != 0 {
        assert!(tokio::time::Instant::now() < deadline, "会话进程没下线");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 先开始等（带重连凭证，中转会在对方上线时通知），1.5 秒后会话进程才重新起来
    let mut t = target(&e);
    t.resume = Some(resume);
    let mut online = ctl.host_online();
    let waiting = {
        let t = t.clone();
        async move {
            let mut s = ctl
                .connect_when_online(&t, &Options::default(), Duration::from_secs(20))
                .await
                .expect("会话进程回来后没连上");
            hello(&mut s).await;
        }
    };
    let restart = async {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        // 返回的任务句柄丢掉也不会停下它（测试结束时随运行时一起停）
        drop(start_session_process(&host.core).await);
    };
    tokio::join!(waiting, restart);
    // 中转发了上线通知
    let code = tokio::time::timeout(Duration::from_secs(1), online.recv())
        .await
        .expect("没收到上线通知")
        .unwrap();
    assert_eq!(code, hp_host::FIXED_CODE);
    host.core.shutdown().await;
}

/// 对方没有登记通道（例如 airhand 原版的中转）：报「不支持」，不是「连不上」
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plain_airhand_relay_reports_not_supported() {
    let relay = hp_relay::EmbeddedRelay::start(hp_relay::Config {
        listen: (Ipv4Addr::LOCALHOST, 0).into(),
        certificate: CertStore::Memory,
        code: hp_host::FIXED_CODE,
        server_key: None,
        limits: hp_relay::Limits::default(),
        protocols: Vec::new(),
    })
    .unwrap();
    let id = airhand_ctl::Identity::generate();
    assert_eq!(
        enroll_as(relay.local_addr().port(), &id, USER, GOOD_PW)
            .await
            .unwrap_err(),
        EnrollFailure::NotSupported
    );
    relay.shutdown().await;
}

// ---------- 中间人 ----------

/// 测试里的中间人：自己出一张证书终结 TLS（主控端第一次连接本来就不校验证书），
/// 另开一条连真被控端的连接，内层的字节原样转发。它看不懂也改不了登记的内容，只是把两段 TLS 拼起来
mod mitm {
    use super::*;
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
    use rustls::{DigitallySignedStruct, SignatureScheme};

    #[derive(Debug)]
    struct AcceptAll;
    impl ServerCertVerifier for AcceptAll {
        fn verify_server_cert(
            &self,
            _: &CertificateDer<'_>,
            _: &[CertificateDer<'_>],
            _: &ServerName<'_>,
            _: &[u8],
            _: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            Ok(ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn verify_tls13_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            #[allow(deprecated)]
            rustls::crypto::ring::default_provider()
                .signature_verification_algorithms
                .supported_schemes()
        }
    }

    /// 起代理，返回它的地址
    pub async fn start(upstream: SocketAddr) -> (SocketAddr, JoinHandle<()>) {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let ck = rcgen::generate_simple_self_signed(vec!["airhand".to_string()]).unwrap();
        let cert = ck.cert.der().clone();
        let key = PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der());
        let mut server_tls = rustls::ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key.into())
            .unwrap();
        server_tls.alpn_protocols = vec![hp_enroll::ALPN.to_vec()];
        let server_cfg = quinn::ServerConfig::with_crypto(Arc::new(
            quinn::crypto::rustls::QuicServerConfig::try_from(server_tls).unwrap(),
        ));
        let mut client_tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAll))
            .with_no_client_auth();
        client_tls.alpn_protocols = vec![hp_enroll::ALPN.to_vec()];
        let client_cfg = quinn::ClientConfig::new(Arc::new(
            quinn::crypto::rustls::QuicClientConfig::try_from(client_tls).unwrap(),
        ));

        let ep = quinn::Endpoint::server(server_cfg, (Ipv4Addr::LOCALHOST, 0).into()).unwrap();
        let addr = ep.local_addr().unwrap();
        let task = tokio::spawn(async move {
            while let Some(inc) = ep.accept().await {
                let client_cfg = client_cfg.clone();
                tokio::spawn(async move {
                    let Ok(down) = inc.await else { return };
                    let up_ep = quinn::Endpoint::client((Ipv4Addr::LOCALHOST, 0).into()).unwrap();
                    let Ok(connecting) = up_ep.connect_with(client_cfg, upstream, "airhand") else {
                        return;
                    };
                    let Ok(up) = connecting.await else { return };
                    let Ok((mut d_send, mut d_recv)) = down.accept_bi().await else {
                        return;
                    };
                    let Ok((mut u_send, mut u_recv)) = up.open_bi().await else {
                        return;
                    };
                    let c2s = async {
                        let _ = tokio::io::copy(&mut d_recv, &mut u_send).await;
                        let _ = u_send.finish();
                    };
                    let s2c = async {
                        let _ = tokio::io::copy(&mut u_recv, &mut d_send).await;
                        let _ = d_send.finish();
                    };
                    tokio::join!(c2s, s2c);
                    let _ = down.closed().await;
                    up.close(0u32.into(), b"");
                });
            }
        });
        (addr, task)
    }
}

/// 中间人终结 TLS、转发内层消息：两边的通道绑定不同，密码对也登记不上，被控端不记下任何主控端
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tls_terminating_proxy_cannot_enroll() {
    let host = start_core();
    let (proxy, task) = mitm::start(host.core.local_addr()).await;
    let id = airhand_ctl::Identity::generate();
    let r = enroll_as(proxy.port(), &id, USER, GOOD_PW).await;
    assert_eq!(r.unwrap_err(), EnrollFailure::Denied);
    assert!(host.core.paired().is_empty());
    // 确实走到了被控端（不是代理自己出了错）
    assert_eq!(host.verifications.load(Ordering::SeqCst), 1);
    // 直连同一个被控端就成功
    enroll_as(host.core.local_addr().port(), &id, USER, GOOD_PW)
        .await
        .expect("直连登记失败");
    task.abort();
    host.core.shutdown().await;
}
