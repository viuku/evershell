//! 控制通道（hp-control）接在 HostCore 上：登记过的主控端能连、能问；没登记的、被撤销的被拒；
//! 撤销之后同一条连接上的请求不再处理。只用本机回环地址，账户和密码都是明显的假值。

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use airhand_ctl::{ControlClient, ControlFailure, EnrollRequest, Enrollment};
use hp_control::{Request, Response};
use hp_enroll::test_auth::{NtlmTestAuthenticator, TestAccount};
use hp_host::{
    AuthenticatorFactory, Caller, ControlHandler, HostConfig, HostCore, MemoryHostKeyStore,
    MemoryPairedStore,
};
use hp_relay::CertStore;

const USER: &str = "tester";
const PW: &str = "fake-Password-1";
const T: Duration = Duration::from_secs(5);

/// 处理交接的函数被丢掉了几次
static DROPPED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
struct Dropped;
impl Drop for Dropped {
    fn drop(&mut self) {
        DROPPED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn start() -> Arc<HostCore> {
    start_with_limit(hp_host::paired::DEFAULT_LIMIT)
}

fn start_with_limit(limit: usize) -> Arc<HostCore> {
    let accounts = Arc::new(vec![TestAccount::new(USER, PW)]);
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let auth: AuthenticatorFactory =
        Arc::new(move || Box::new(NtlmTestAuthenticator::new(accounts.clone(), count.clone())));
    let mut cfg = HostConfig::new(
        CertStore::Memory,
        auth,
        Arc::new(MemoryPairedStore::new(limit)),
        Arc::new(MemoryHostKeyStore::default()),
    );
    cfg.listen = (Ipv4Addr::LOCALHOST, 0).into();
    // 处理函数要用到 HostCore 本身（撤销）：起来以后再放进去
    let core_cell: Arc<OnceLock<Arc<HostCore>>> = Arc::default();
    let cc = core_cell.clone();
    let handler: ControlHandler = Arc::new(move |Caller { key, conn }, req| {
        let cc = cc.clone();
        Box::pin(async move {
            match req {
                Request::Status => Response::Status {
                    program_version: hp_host::PROGRAM_VERSION.into(),
                    airhand_version: hp_enroll::AIRHAND_VERSION.into(),
                    session_active: false,
                    features: Response::all_features(),
                },
                Request::RevokeSelf => {
                    let _ = cc.get().unwrap().revoke(&key);
                    Response::Done
                }
                Request::HandOver { .. } => {
                    let _dropped = Dropped;
                    std::future::pending().await
                }
                // 借这个请求报出是哪一条控制连接
                Request::Leaving => Response::error(&conn.to_string(), "测试"),
                _ => Response::error(hp_control::codes::NO_SESSION, "测试里没有会话"),
            }
        })
    });
    cfg.control = Some(handler);
    let core = Arc::new(HostCore::start(cfg).unwrap());
    let _ = core_cell.set(core.clone());
    core
}

async fn enroll(core: &HostCore, id: &airhand_ctl::Identity) -> Enrollment {
    airhand_ctl::enroll(&EnrollRequest {
        host: "127.0.0.1",
        port: core.local_addr().port(),
        username: USER,
        domain: None,
        password: PW,
        identity: id,
        device_name: "测试用的 Mac",
        timeout: Duration::from_secs(20),
    })
    .await
    .expect("登记失败")
}

fn addr(core: &HostCore) -> SocketAddr {
    (Ipv4Addr::LOCALHOST, core.local_addr().port()).into()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enrolled_controller_can_ask_and_revoke_itself() {
    let core = start();
    let id = airhand_ctl::Identity::generate();
    let e = enroll(&core, &id).await;
    let mut c = ControlClient::connect(addr(&core), &e.relay_fingerprint, &e.host_key, &id)
        .await
        .expect("控制通道连不上");
    let r = c.call(&Request::Status, T).await.unwrap();
    assert!(
        matches!(r, Response::Status { ref airhand_version, .. } if airhand_version == hp_enroll::AIRHAND_VERSION)
    );
    assert_eq!(
        c.call(&Request::RevokeSelf, T).await.unwrap(),
        Response::Done
    );
    assert!(core.paired().is_empty());
    // 撤销之后同一条连接上的请求不再处理（连接被关掉）
    assert!(c.call(&Request::Status, T).await.is_err());
    // 再连被拒
    let again = ControlClient::connect(addr(&core), &e.relay_fingerprint, &e.host_key, &id).await;
    assert!(
        matches!(again, Err(ControlFailure::Denied)),
        "{:?}",
        again.err()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unenrolled_identity_is_denied() {
    let core = start();
    let id = airhand_ctl::Identity::generate();
    let e = enroll(&core, &id).await;
    let stranger = airhand_ctl::Identity::generate();
    let r = ControlClient::connect(addr(&core), &e.relay_fingerprint, &e.host_key, &stranger).await;
    assert!(matches!(r, Err(ControlFailure::Denied)), "{:?}", r.err());
}

/// 钉住的证书指纹不对（对面不是登记时那台）：TLS 就断了，不会走到鉴权
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrong_pinned_fingerprint_fails_before_auth() {
    let core = start();
    let id = airhand_ctl::Identity::generate();
    let e = enroll(&core, &id).await;
    let wrong = "00".repeat(32);
    let r = ControlClient::connect(addr(&core), &wrong, &e.host_key, &id).await;
    assert!(
        matches!(
            r,
            Err(ControlFailure::PeerNotVerified) | Err(ControlFailure::Unreachable(_))
        ),
        "{:?}",
        r.err()
    );
}

/// 已授权的设备满了：被控端单独回「已满」，主控端看到 `EnrollFailure::Full`，新的那台没有被记下
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_list_rejects_a_new_device() {
    let core = start_with_limit(1);
    let first = airhand_ctl::Identity::generate();
    enroll(&core, &first).await;
    let second = airhand_ctl::Identity::generate();
    let r = airhand_ctl::enroll(&EnrollRequest {
        host: "127.0.0.1",
        port: core.local_addr().port(),
        username: USER,
        domain: None,
        password: PW,
        identity: &second,
        device_name: "第二台",
        timeout: Duration::from_secs(20),
    })
    .await;
    assert_eq!(r.unwrap_err(), airhand_ctl::EnrollFailure::Full);
    assert_eq!(core.paired().len(), 1);
}

/// 交接要做很久：主控端等不及关掉连接时，被控端的处理函数随之丢掉（它据此不再接管）
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handover_stops_when_the_controller_goes_away() {
    let core = start();
    let id = airhand_ctl::Identity::generate();
    let e = enroll(&core, &id).await;
    let mut c = ControlClient::connect(addr(&core), &e.relay_fingerprint, &e.host_key, &id)
        .await
        .expect("控制通道连不上");
    let token = hp_control::HandoverToken::generate();
    let r = c.call(&Request::HandOver { token }, Duration::from_millis(500)).await;
    assert_eq!(r.unwrap_err(), ControlFailure::Timeout);
    let count = || DROPPED.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(count(), 0, "连接还在，处理函数还在跑");
    c.close().await;
    for _ in 0..50 {
        if count() == 1 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("连接关了，处理函数还在跑");
}

/// 同一台主控端的两条控制连接分得开，同一条上的几次请求是同一个编号
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn control_connections_of_one_controller_are_told_apart() {
    let core = start();
    let id = airhand_ctl::Identity::generate();
    let e = enroll(&core, &id).await;
    let mut seen = Vec::new();
    for _ in 0..2 {
        let mut c = ControlClient::connect(addr(&core), &e.relay_fingerprint, &e.host_key, &id)
            .await
            .expect("控制通道连不上");
        let first = c.call(&Request::Leaving, T).await.unwrap();
        assert_eq!(c.call(&Request::Leaving, T).await.unwrap(), first);
        seen.push(first);
    }
    assert_ne!(seen[0], seen[1]);
}
