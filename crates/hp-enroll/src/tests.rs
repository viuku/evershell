//! 整个登记流程的测试：主控端用真的 sspi NTLM 客户端，被控端用 sspi 的 NTLM 服务端一侧加内存账户表
//! （`test_auth`），中间用内存里的双向管道。账户和密码都是明显的假值。

use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncWriteExt, DuplexStream, duplex};

use crate::client::{EnrollError, NtlmClient, enroll, enroll_with_timeout};
use crate::crypto::HostRecord;
use crate::limiter::{LimitConfig, RateLimiter};
use crate::server::{
    AuthFailure, Authenticator, DenyReason, EnrolledClient, Rejection, ServeError, ServerConfig,
    Step, serve,
};
use crate::test_auth::{NtlmTestAuthenticator, TestAccount};
use crate::wire::{ErrorCode, Message, NONCE_LEN, VERSION, read_message, write_message};

const PEER: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10));
const CLIENT_KEY: [u8; 32] = [0xc1; 32];
const DEVICE: &str = "测试用的 Mac";
const GOOD_PW: &str = "fake-Password-1";
/// 测试里的通道绑定：就是被控端发给主控端的中继证书指纹（`host().relay_fp`）
const BIND: [u8; 32] = [0xf9; 32];

fn host() -> HostRecord {
    HostRecord {
        host_key: [0x5e; 32],
        relay_fp: [0xf9; 32],
        code: "TEST-CODE-0000".into(),
        program_version: "0.0.1-test".into(),
        airhand_version: "0.5.1".into(),
    }
}

fn accounts() -> Arc<Vec<TestAccount>> {
    let mut not_allowed = TestAccount::new("plainuser", "fake-Plain-2");
    not_allowed.allowed = false;
    let mut domain_user = TestAccount::new("domuser", "fake-Domain-3");
    domain_user.domain = Some("EXAMPLE".into());
    Arc::new(vec![
        TestAccount::new("tester", GOOD_PW),
        not_allowed,
        TestAccount::new("blank", ""),
        TestAccount::new("someone@example.com", "fake-Msa-4"),
        domain_user,
    ])
}

struct Fixture {
    accounts: Arc<Vec<TestAccount>>,
    verifications: Arc<AtomicUsize>,
    limiter: Arc<RateLimiter>,
    cfg: ServerConfig,
    enrolled: Arc<Mutex<Vec<EnrolledClient>>>,
    /// 登记回调怎么回答：`None` 记下，`Some` 拒绝
    callback: Option<Rejection>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_limits(LimitConfig {
            global_failures: 1000,
            ..LimitConfig::default()
        })
    }

    fn with_limits(limits: LimitConfig) -> Self {
        Self {
            accounts: accounts(),
            verifications: Arc::new(AtomicUsize::new(0)),
            limiter: Arc::new(RateLimiter::new(limits)),
            cfg: ServerConfig::new(host()),
            enrolled: Arc::new(Mutex::new(Vec::new())),
            callback: None,
        }
    }

    fn authenticator(&self) -> Box<dyn Authenticator> {
        Box::new(NtlmTestAuthenticator::new(
            self.accounts.clone(),
            self.verifications.clone(),
        ))
    }

    /// 在后台跑被控端，返回连向它的一端和它的结果
    fn spawn_server(
        &self,
    ) -> (
        DuplexStream,
        tokio::task::JoinHandle<Result<EnrolledClient, ServeError>>,
    ) {
        let (a, b) = duplex(64 * 1024);
        let auth = self.authenticator();
        let limiter = self.limiter.clone();
        let cfg = self.cfg.clone();
        let enrolled = self.enrolled.clone();
        let ok = self.callback;
        let task = tokio::spawn(async move {
            serve(b, PEER, &BIND, auth, &cfg, &limiter, |c| match ok {
                None => {
                    enrolled.lock().unwrap().push(c.clone());
                    Ok(())
                }
                Some(r) => Err(r),
            })
            .await
        });
        (a, task)
    }

    async fn enroll(
        &self,
        user: &str,
        domain: Option<&str>,
        pw: &str,
    ) -> (
        Result<HostRecord, EnrollError>,
        Result<EnrolledClient, ServeError>,
    ) {
        let (stream, task) = self.spawn_server();
        let c = enroll(stream, &BIND, user, domain, pw, CLIENT_KEY, DEVICE).await;
        let s = task.await.unwrap();
        (c, s)
    }
}

fn denied(r: &Result<EnrolledClient, ServeError>) -> Option<DenyReason> {
    match r {
        Err(ServeError::Denied(d)) => Some(*d),
        _ => None,
    }
}

// ---------- 正常流程 ----------

#[tokio::test]
async fn correct_password_enrolls_and_both_sides_get_the_other_key() {
    let f = Fixture::new();
    let (c, s) = f.enroll("tester", None, GOOD_PW).await;
    let got = c.unwrap();
    assert_eq!(got, host());
    let s = s.unwrap();
    assert_eq!(s.client_key, CLIENT_KEY);
    assert_eq!(s.device_name, DEVICE);
    assert_eq!(s.account.name, "tester");
    assert_eq!(f.enrolled.lock().unwrap().as_slice(), &[s]);
}

// ---------- 通道绑定 ----------

/// 两边的通道绑定（外层 TLS 证书指纹）不同 = 有人在中间终结了 TLS：密码对也登记不上，配对不记下
#[tokio::test]
async fn different_channel_binding_fails_even_with_the_right_password() {
    let f = Fixture::new();
    let (stream, task) = f.spawn_server();
    let proxy_cert = [0xaa; 32];
    let c = enroll(
        stream,
        &proxy_cert,
        "tester",
        None,
        GOOD_PW,
        CLIENT_KEY,
        DEVICE,
    )
    .await;
    let s = task.await.unwrap();
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));
    assert!(f.enrolled.lock().unwrap().is_empty());
    // 算一次失败（走到了核对密码）
    assert_eq!(f.verifications.load(Ordering::SeqCst), 1);

    // 同一个 Fixture，绑定相同就成功
    let (c, s) = f.enroll("tester", None, GOOD_PW).await;
    assert_eq!(c.unwrap().relay_fp, BIND);
    assert!(s.is_ok());
}

/// 被控端配置错了（通道绑定不是发给对方的那个指纹）：不登记，对方收到「暂时无法完成」
#[tokio::test]
async fn host_refuses_when_its_binding_does_not_match_the_advertised_fingerprint() {
    let f = Fixture::new();
    let (a, b) = duplex(64 * 1024);
    let auth = f.authenticator();
    let limiter = f.limiter.clone();
    let cfg = f.cfg.clone();
    let task =
        tokio::spawn(
            async move { serve(b, PEER, &[0x11; 32], auth, &cfg, &limiter, |_| Ok(())).await },
        );
    let c = enroll(a, &BIND, "tester", None, GOOD_PW, CLIENT_KEY, DEVICE).await;
    assert_eq!(c.unwrap_err(), EnrollError::Unavailable);
    assert!(matches!(task.await.unwrap(), Err(ServeError::Internal)));
    assert_eq!(f.verifications.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn username_case_does_not_matter_like_windows() {
    let f = Fixture::new();
    let (c, _) = f.enroll("TESTER", None, GOOD_PW).await;
    assert!(c.is_ok());
}

#[tokio::test]
async fn microsoft_account_email_is_passed_through_as_is() {
    let f = Fixture::new();
    let (c, s) = f.enroll("someone@example.com", None, "fake-Msa-4").await;
    assert!(c.is_ok(), "{c:?}");
    assert_eq!(s.unwrap().account.name, "someone@example.com");
}

#[tokio::test]
async fn separate_domain_field_is_used() {
    let f = Fixture::new();
    let (c, s) = f.enroll("domuser", Some("EXAMPLE"), "fake-Domain-3").await;
    assert!(c.is_ok(), "{c:?}");
    assert_eq!(s.unwrap().account.name, "EXAMPLE\\domuser");
    // 「域\用户名」写在一起也一样
    let (c, _) = f.enroll("EXAMPLE\\domuser", None, "fake-Domain-3").await;
    assert!(c.is_ok(), "{c:?}");
    // 域不对
    let (c, _) = f.enroll("domuser", Some("OTHER"), "fake-Domain-3").await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
}

// ---------- 拒绝 ----------

#[tokio::test]
async fn wrong_password_and_unknown_user_look_the_same_to_the_client() {
    let f = Fixture::new();
    let (c1, s1) = f.enroll("tester", None, "fake-Wrong-9").await;
    let (c2, s2) = f.enroll("nobody", None, "fake-Wrong-9").await;
    assert_eq!(c1.as_ref().unwrap_err(), &EnrollError::Denied);
    assert_eq!(c1, c2);
    assert_eq!(
        denied(&s1),
        Some(DenyReason::Auth(AuthFailure::BadCredentials))
    );
    assert_eq!(
        denied(&s2),
        Some(DenyReason::Auth(AuthFailure::BadCredentials))
    );
    assert!(f.enrolled.lock().unwrap().is_empty());
}

/// 密码对了、账户不在允许的组：单独回「账户不被允许」（2026-12-19 所有者定）；同一个账户密码错时仍然是 Denied，
/// 和用户不存在一样
#[tokio::test]
async fn account_not_in_allowed_groups_gets_its_own_reason() {
    let f = Fixture::new();
    let (c, s) = f.enroll("plainuser", None, "fake-Plain-2").await;
    assert_eq!(c.unwrap_err(), EnrollError::NotAllowed);
    assert_eq!(denied(&s), Some(DenyReason::Auth(AuthFailure::NotAllowed)));
    assert!(f.enrolled.lock().unwrap().is_empty());
    let (c, _) = f.enroll("plainuser", None, "fake-Wrong-0").await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
}

#[tokio::test]
async fn empty_password_is_never_sent_and_is_refused_by_the_server() {
    // 主控端：不发起
    let (a, _b) = duplex(1024);
    let r = enroll(a, &BIND, "blank", None, "", CLIENT_KEY, DEVICE).await;
    assert_eq!(r.unwrap_err(), EnrollError::InvalidInput("密码"));

    // 被控端：别人的客户端硬发空密码，也拒绝
    let f = Fixture::new();
    let mut client = NtlmClient::unchecked("blank", None, "").unwrap();
    let mut server = f.authenticator();
    let neg = client.negotiate().unwrap();
    let Ok(Step::Continue(chal)) = server.step(&neg) else {
        panic!()
    };
    let (auth, _) = client.authenticate(&chal).unwrap();
    assert!(matches!(
        server.step(&auth),
        Err(AuthFailure::BadCredentials)
    ));
}

#[tokio::test]
async fn bad_local_input_does_not_connect() {
    for (user, pw, dev) in [
        ("", GOOD_PW, DEVICE),
        ("tester", GOOD_PW, ""),
        ("tester", GOOD_PW, "带\n换行"),
        ("te\u{0}ster", GOOD_PW, DEVICE),
    ] {
        let (a, mut b) = duplex(1024);
        let r = enroll(a, &BIND, user, None, pw, CLIENT_KEY, dev).await;
        assert!(
            matches!(r, Err(EnrollError::InvalidInput(_))),
            "{user:?} {dev:?}: {r:?}"
        );
        // 什么都没发出去
        let mut buf = [0u8; 1];
        assert_eq!(
            tokio::io::AsyncReadExt::read(&mut b, &mut buf)
                .await
                .unwrap(),
            0
        );
    }
}

#[tokio::test]
async fn callback_failure_is_reported_without_details() {
    let mut f = Fixture::new();
    f.callback = Some(Rejection::Failed);
    let (c, s) = f.enroll("tester", None, GOOD_PW).await;
    assert_eq!(c.unwrap_err(), EnrollError::Unavailable);
    assert!(matches!(s, Err(ServeError::CallbackFailed)));
}

/// 已授权的设备满了：单独回「已满」（验证通过、记录打开之后才说）；密码错时仍是 Denied
#[tokio::test]
async fn full_list_gets_its_own_reason() {
    let mut f = Fixture::new();
    f.callback = Some(Rejection::Full);
    let (c, s) = f.enroll("tester", None, GOOD_PW).await;
    assert_eq!(c.unwrap_err(), EnrollError::Full);
    assert!(matches!(s, Err(ServeError::Full)));
    let (c, _) = f.enroll("tester", None, "fake-Wrong-0").await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
}

// ---------- 中间人 ----------

type Rewrite = Box<dyn FnMut(Message) -> Message + Send>;

/// 夹在两端中间、能改消息的转发者。它看得到所有消息，但不知道密码
async fn run_with_mitm(
    f: &Fixture,
    user: &str,
    pw: &str,
    mut c2s: Rewrite,
    mut s2c: Rewrite,
) -> (
    Result<HostRecord, EnrollError>,
    Result<EnrolledClient, ServeError>,
) {
    let (mut to_server, task) = f.spawn_server();
    let (client_side, mut from_client) = duplex(64 * 1024);
    let proxy = tokio::spawn(async move {
        loop {
            let Ok(m) = read_message(&mut from_client).await else {
                break;
            };
            if write_message(&mut to_server, &c2s(m)).await.is_err() {
                break;
            }
            let Ok(m) = read_message(&mut to_server).await else {
                break;
            };
            if write_message(&mut from_client, &s2c(m)).await.is_err() {
                break;
            }
        }
    });
    let c = enroll(client_side, &BIND, user, None, pw, CLIENT_KEY, DEVICE).await;
    let s = task.await.unwrap();
    proxy.abort();
    (c, s)
}

fn keep() -> Rewrite {
    Box::new(|m| m)
}

/// 中间人自己造的「封装记录」：它没有会话密钥，只能用自己的钥匙
fn forged_record(len: usize) -> Vec<u8> {
    let mut v = vec![0u8; len];
    getrandom::fill(&mut v).unwrap();
    v
}

#[tokio::test]
async fn mitm_cannot_replace_the_client_key() {
    let f = Fixture::new();
    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(|m| match m {
            Message::ClientAuth { token, record } => Message::ClientAuth {
                token,
                record: forged_record(record.len()),
            },
            m => m,
        }),
        keep(),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));
    assert!(f.enrolled.lock().unwrap().is_empty());
}

#[tokio::test]
async fn mitm_cannot_replace_the_host_key() {
    let f = Fixture::new();
    let (c, _s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        keep(),
        Box::new(|m| match m {
            Message::ServerFinish { record } => Message::ServerFinish {
                record: forged_record(record.len()),
            },
            m => m,
        }),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::PeerNotVerified);
}

#[tokio::test]
async fn mitm_changing_nonces_breaks_the_keys() {
    let f = Fixture::new();
    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        keep(),
        Box::new(|m| match m {
            Message::ServerChallenge { version, token, .. } => Message::ServerChallenge {
                version,
                server_nonce: [0x42; NONCE_LEN],
                token,
            },
            m => m,
        }),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));

    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(|m| match m {
            Message::ClientHello { version, token, .. } => Message::ClientHello {
                version,
                client_nonce: [0x43; NONCE_LEN],
                token,
            },
            m => m,
        }),
        keep(),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));
}

#[tokio::test]
async fn mitm_tampering_with_ntlm_messages_fails() {
    let f = Fixture::new();
    // 改 AUTHENTICATE 末尾一个字节（用户名或应答里）：NTLM 本身不过
    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(|m| match m {
            Message::ClientAuth { mut token, record } => {
                let n = token.len() - 1;
                token[n] ^= 1;
                Message::ClientAuth { token, record }
            }
            m => m,
        }),
        keep(),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert!(denied(&s).is_some(), "{s:?}");
}

#[tokio::test]
async fn reflected_client_record_is_rejected_by_the_client() {
    // 中间人把主控端自己的记录当成被控端的回复发回去
    let (client_side, mut fake) = duplex(64 * 1024);
    let fake_server = tokio::spawn(async move {
        // 自己当被控端：用真服务端的 NTLM 一侧（不知道密码）应付第一步
        let mut auth = Fixture::new().authenticator();
        let Ok(Message::ClientHello { token, .. }) = read_message(&mut fake).await else {
            panic!()
        };
        let Ok(Step::Continue(chal)) = auth.step(&token) else {
            panic!()
        };
        write_message(
            &mut fake,
            &Message::ServerChallenge {
                version: VERSION,
                server_nonce: [1; NONCE_LEN],
                token: chal,
            },
        )
        .await
        .unwrap();
        let Ok(Message::ClientAuth { record, .. }) = read_message(&mut fake).await else {
            panic!()
        };
        write_message(&mut fake, &Message::ServerFinish { record })
            .await
            .unwrap();
    });
    let c = enroll(
        client_side,
        &BIND,
        "tester",
        None,
        GOOD_PW,
        CLIENT_KEY,
        DEVICE,
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::PeerNotVerified);
    fake_server.await.unwrap();
}

#[tokio::test]
async fn replayed_records_from_another_session_are_rejected() {
    let f = Fixture::new();
    // 先录下一次成功登记的两条封装记录
    let recorded: Arc<Mutex<(Option<Message>, Option<Message>)>> = Arc::default();
    let (r1, r2) = (recorded.clone(), recorded.clone());
    let (c, _) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(move |m| {
            if matches!(m, Message::ClientAuth { .. }) {
                r1.lock().unwrap().0 = Some(m.clone());
            }
            m
        }),
        Box::new(move |m| {
            if matches!(m, Message::ServerFinish { .. }) {
                r2.lock().unwrap().1 = Some(m.clone());
            }
            m
        }),
    )
    .await;
    assert!(c.is_ok());
    let (old_auth, old_finish) = recorded.lock().unwrap().clone();
    let (
        Some(Message::ClientAuth {
            token: old_token,
            record: old_record,
        }),
        Some(old_finish),
    ) = (old_auth, old_finish)
    else {
        panic!()
    };

    // 重放整条 ClientAuth（旧的 NTLM 应答 + 旧记录）：质询变了，NTLM 不过
    let replay = Message::ClientAuth {
        token: old_token,
        record: old_record.clone(),
    };
    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(move |m| {
            if matches!(m, Message::ClientAuth { .. }) {
                replay.clone()
            } else {
                m
            }
        }),
        keep(),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert!(denied(&s).is_some());

    // 只换记录（NTLM 是新的）：记录打不开
    let (c, s) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(move |m| match m {
            Message::ClientAuth { token, .. } => Message::ClientAuth {
                token,
                record: old_record.clone(),
            },
            m => m,
        }),
        keep(),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::Denied);
    assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));

    // 把旧的 ServerFinish 回给主控端：打不开
    let (c, _) = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        keep(),
        Box::new(move |m| {
            if matches!(m, Message::ServerFinish { .. }) {
                old_finish.clone()
            } else {
                m
            }
        }),
    )
    .await;
    assert_eq!(c.unwrap_err(), EnrollError::PeerNotVerified);
}

#[tokio::test]
async fn tampered_or_truncated_records_are_rejected() {
    let f = Fixture::new();
    for cut in [false, true] {
        let (c, s) = run_with_mitm(
            &f,
            "tester",
            GOOD_PW,
            Box::new(move |m| match m {
                Message::ClientAuth { token, mut record } => {
                    if cut {
                        record.truncate(record.len() - 1);
                    } else {
                        record[3] ^= 0x80;
                    }
                    Message::ClientAuth { token, record }
                }
                m => m,
            }),
            keep(),
        )
        .await;
        assert_eq!(c.unwrap_err(), EnrollError::Denied);
        assert_eq!(denied(&s), Some(DenyReason::RecordMismatch));

        let (c, _) = run_with_mitm(
            &f,
            "tester",
            GOOD_PW,
            keep(),
            Box::new(move |m| match m {
                Message::ServerFinish { mut record } => {
                    if cut {
                        record.truncate(10);
                    } else {
                        let n = record.len() - 1;
                        record[n] ^= 1;
                    }
                    Message::ServerFinish { record }
                }
                m => m,
            }),
        )
        .await;
        assert_eq!(c.unwrap_err(), EnrollError::PeerNotVerified);
    }
}

// ---------- 乱序、垃圾、超长、半开、超时 ----------

#[tokio::test]
async fn out_of_order_messages_are_protocol_errors() {
    // 主控端一上来就发 ClientAuth
    let f = Fixture::new();
    let (mut s, task) = f.spawn_server();
    write_message(
        &mut s,
        &Message::ClientAuth {
            token: vec![1],
            record: vec![2],
        },
    )
    .await
    .unwrap();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Protocol)));
    assert_eq!(
        read_message(&mut s).await.unwrap(),
        Message::Error(ErrorCode::Protocol)
    );
    assert_eq!(f.verifications.load(Ordering::SeqCst), 0);

    // 被控端跳过质询直接发 ServerFinish
    let (a, mut b) = duplex(64 * 1024);
    let fake = tokio::spawn(async move {
        let _ = read_message(&mut b).await;
        write_message(
            &mut b,
            &Message::ServerFinish {
                record: vec![0; 40],
            },
        )
        .await
        .unwrap();
        b
    });
    let r = enroll(a, &BIND, "tester", None, GOOD_PW, CLIENT_KEY, DEVICE).await;
    assert_eq!(r.unwrap_err(), EnrollError::Protocol);
    drop(fake.await);
}

#[tokio::test]
async fn garbage_and_oversized_frames_are_rejected_without_verification() {
    let f = Fixture::new();
    let (mut s, task) = f.spawn_server();
    s.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        .await
        .unwrap();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Protocol)));

    let (mut s, task) = f.spawn_server();
    // 声称 1 GiB 的 ClientHello
    s.write_all(&[1, 0x40, 0, 0, 0]).await.unwrap();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Protocol)));

    // 魔数不对
    let (mut s, task) = f.spawn_server();
    let mut frame = Message::ClientHello {
        version: VERSION,
        client_nonce: [0; NONCE_LEN],
        token: vec![1],
    }
    .encode()
    .unwrap();
    frame[5] = b'X';
    s.write_all(&frame).await.unwrap();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Protocol)));

    // NEGOTIATE 是垃圾
    let (mut s, task) = f.spawn_server();
    write_message(
        &mut s,
        &Message::ClientHello {
            version: VERSION,
            client_nonce: [0; NONCE_LEN],
            token: vec![9; 64],
        },
    )
    .await
    .unwrap();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Protocol)));
    assert_eq!(f.verifications.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn version_mismatch_is_reported_both_ways() {
    let f = Fixture::new();
    let (mut s, task) = f.spawn_server();
    write_message(
        &mut s,
        &Message::ClientHello {
            version: VERSION + 1,
            client_nonce: [0; NONCE_LEN],
            token: vec![1],
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(task.await.unwrap(), Err(ServeError::VersionMismatch { peer }) if peer == VERSION + 1)
    );
    assert_eq!(
        read_message(&mut s).await.unwrap(),
        Message::Error(ErrorCode::VersionMismatch { version: VERSION })
    );

    let (a, mut b) = duplex(64 * 1024);
    let fake = tokio::spawn(async move {
        let _ = read_message(&mut b).await;
        write_message(
            &mut b,
            &Message::Error(ErrorCode::VersionMismatch { version: 9 }),
        )
        .await
        .unwrap();
        b
    });
    let r = enroll(a, &BIND, "tester", None, GOOD_PW, CLIENT_KEY, DEVICE).await;
    assert_eq!(r.unwrap_err(), EnrollError::VersionMismatch { peer: 9 });
    drop(fake.await);
}

#[tokio::test]
async fn half_open_connections_time_out_on_both_sides() {
    // 主控端连上不说话
    let mut f = Fixture::new();
    f.cfg.timeout = Duration::from_millis(200);
    let (s, task) = f.spawn_server();
    assert!(matches!(task.await.unwrap(), Err(ServeError::Timeout)));
    drop(s);

    // 说完第一句不再说话：占了限速名额之前就超时，不算一次失败
    let (mut s, task) = f.spawn_server();
    let mut client = NtlmClient::unchecked("tester", None, GOOD_PW).unwrap();
    let neg = client.negotiate().unwrap();
    write_message(
        &mut s,
        &Message::ClientHello {
            version: VERSION,
            client_nonce: [0; NONCE_LEN],
            token: neg,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        read_message(&mut s).await.unwrap(),
        Message::ServerChallenge { .. }
    ));
    assert!(matches!(task.await.unwrap(), Err(ServeError::Timeout)));

    // 被控端收了不回
    let (a, b) = duplex(64 * 1024);
    let r = enroll_with_timeout(
        a,
        &BIND,
        "tester",
        None,
        GOOD_PW,
        CLIENT_KEY,
        DEVICE,
        Duration::from_millis(200),
    )
    .await;
    assert_eq!(r.unwrap_err(), EnrollError::Timeout);
    drop(b);

    // 被控端中途断开
    let (a, mut b) = duplex(64 * 1024);
    let fake = tokio::spawn(async move {
        let _ = read_message(&mut b).await;
    });
    let r = enroll(a, &BIND, "tester", None, GOOD_PW, CLIENT_KEY, DEVICE).await;
    assert!(matches!(r, Err(EnrollError::Io(_))), "{r:?}");
    fake.await.unwrap();
}

// ---------- 限速 ----------

#[tokio::test]
async fn rate_limit_kicks_in_before_verification() {
    let f = Fixture::new();
    for _ in 0..3 {
        let (c, _) = f.enroll("tester", None, "fake-Wrong-9").await;
        assert_eq!(c.unwrap_err(), EnrollError::Denied);
    }
    assert_eq!(f.verifications.load(Ordering::SeqCst), 3);
    // 第 4 次：连正确的密码也不放，而且根本没走到核对密码
    let (c, s) = f.enroll("tester", None, GOOD_PW).await;
    assert_eq!(
        c.unwrap_err(),
        EnrollError::RateLimited {
            retry_after: Duration::from_secs(60)
        }
    );
    assert!(matches!(s, Err(ServeError::RateLimited)));
    assert_eq!(f.verifications.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn global_failure_budget_protects_windows_lockout() {
    let f = Fixture::with_limits(LimitConfig {
        global_failures: 2,
        ..LimitConfig::default()
    });
    for _ in 0..2 {
        let _ = f.enroll("tester", None, "fake-Wrong-9").await;
    }
    let (c, _) = f.enroll("tester", None, GOOD_PW).await;
    assert!(matches!(c, Err(EnrollError::RateLimited { .. })), "{c:?}");
    assert_eq!(f.verifications.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn mitm_failures_count_against_the_limit() {
    // 记录打不开也算一次失败
    let f = Fixture::with_limits(LimitConfig {
        free_failures: 1,
        global_failures: 1000,
        ..LimitConfig::default()
    });
    let _ = run_with_mitm(
        &f,
        "tester",
        GOOD_PW,
        Box::new(|m| match m {
            Message::ClientAuth { token, record } => Message::ClientAuth {
                token,
                record: forged_record(record.len()),
            },
            m => m,
        }),
        keep(),
    )
    .await;
    let (c, _) = f.enroll("tester", None, GOOD_PW).await;
    assert!(matches!(c, Err(EnrollError::RateLimited { .. })), "{c:?}");
}

// ---------- 机密不外露 ----------

#[tokio::test]
async fn errors_and_debug_output_do_not_contain_secrets() {
    let f = Fixture::new();
    let (c, s) = f.enroll("tester", None, "fake-Wrong-9").await;
    for text in [
        format!("{c:?}"),
        format!("{s:?}"),
        format!("{}", c.unwrap_err()),
        format!("{}", s.unwrap_err()),
    ] {
        assert!(!text.contains("fake-Wrong-9"), "{text}");
        assert!(!text.contains("tester"), "{text}");
    }
    let (_, s) = f.enroll("tester", None, GOOD_PW).await;
    let text = format!("{:?}", s.unwrap());
    assert!(!text.contains(GOOD_PW), "{text}");
}

#[test]
fn client_negotiates_key_exchange_so_the_session_key_is_random() {
    // AUTHENTICATE 的协商标志在偏移 60（MS-NLMP 2.2.1.3），KEY_EXCH = 0x40000000
    let f = Fixture::new();
    let mut client = NtlmClient::unchecked("tester", None, GOOD_PW).unwrap();
    let mut server = f.authenticator();
    let neg = client.negotiate().unwrap();
    let Ok(Step::Continue(chal)) = server.step(&neg) else {
        panic!()
    };
    let (auth, key1) = client.authenticate(&chal).unwrap();
    let flags = u32::from_le_bytes(auth[60..64].try_into().unwrap());
    assert_ne!(flags & 0x4000_0000, 0, "没有协商 KEY_EXCH");
    let Ok(Step::Done(done)) = server.step(&auth) else {
        panic!()
    };
    assert_eq!(&done.session_key[..], &key1[..]);
    assert_eq!(key1.len(), 16);
}
