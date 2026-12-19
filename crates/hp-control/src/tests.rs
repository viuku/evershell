use super::*;
use tokio::io::duplex;

const BIND: [u8; 32] = [0x42; 32];

fn key(b: u8) -> [u8; 32] {
    [b; 32]
}

async fn run(
    client_private: [u8; 32],
    host_private: [u8; 32],
    host_key_pinned: PublicKey,
    client_binding: [u8; 32],
    server_binding: [u8; 32],
    paired: Vec<PublicKey>,
) -> (Result<(), Error>, Result<PublicKey, Error>) {
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move {
        server_handshake(&mut b, &server_binding, &host_private, |k| paired.contains(k)).await
    });
    let c = client_handshake(&mut a, &client_binding, &client_private, &host_key_pinned).await;
    drop(a);
    (c, server.await.unwrap())
}

#[tokio::test]
async fn paired_client_is_admitted_and_verifies_the_host() {
    let (c, h) = (key(1), key(2));
    let (cr, sr) = run(c, h, public_key(&h), BIND, BIND, vec![public_key(&c)]).await;
    assert_eq!(cr, Ok(()));
    assert_eq!(sr, Ok(public_key(&c)));
}

#[tokio::test]
async fn unpaired_client_is_denied() {
    let (c, h) = (key(1), key(2));
    let (cr, sr) = run(c, h, public_key(&h), BIND, BIND, vec![public_key(&key(9))]).await;
    assert_eq!(cr, Err(Error::Denied));
    assert_eq!(sr, Err(Error::Denied));
}

/// 通道绑定不同（有人在中间终结 TLS、或者把证明挪到另一条连接上）：失败
#[tokio::test]
async fn different_binding_fails() {
    let (c, h) = (key(1), key(2));
    let (cr, sr) = run(c, h, public_key(&h), BIND, [0x43; 32], vec![public_key(&c)]).await;
    assert_eq!(cr, Err(Error::Denied));
    assert_eq!(sr, Err(Error::Denied));
}

/// 主控端钉住的不是这台被控端的公钥：主控端算出的证明对不上，被控端拒绝
#[tokio::test]
async fn wrong_pinned_host_key_fails() {
    let (c, h) = (key(1), key(2));
    let (cr, _) = run(c, h, public_key(&key(3)), BIND, BIND, vec![public_key(&c)]).await;
    assert_eq!(cr, Err(Error::Denied));
}

/// 冒充主控端：知道主控端的公钥但没有私钥，算不出证明
#[tokio::test]
async fn knowing_only_the_public_key_is_not_enough() {
    let (c, h) = (key(1), key(2));
    let victim = public_key(&c);
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move {
        server_handshake(&mut b, &BIND, &h, |k| *k == victim).await
    });
    write_frame(&mut a, &Hello::Client { magic: *MAGIC, version: VERSION, key: victim, nonce: [7; 32] })
        .await
        .unwrap();
    let _: Hello = read_frame(&mut a).await.unwrap();
    write_frame(&mut a, &Hello::Proof([0; 32])).await.unwrap();
    assert_eq!(server.await.unwrap(), Err(Error::Denied));
}

/// 重放：抄下一次成功握手里的证明，下一条连接（新的 Ns）用不了
#[tokio::test]
async fn replayed_proof_is_rejected() {
    let (c, h) = (key(1), key(2));
    let me = public_key(&c);
    let host = public_key(&h);
    // 第一次：正常握手，记下证明
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &h, |k| *k == me).await });
    let nc = [5u8; 32];
    write_frame(&mut a, &Hello::Client { magic: *MAGIC, version: VERSION, key: me, nonce: nc }).await.unwrap();
    let Hello::Server { nonce: ns, .. } = read_frame::<Hello>(&mut a).await.unwrap() else { panic!() };
    let ss = dh(&c, &host).unwrap();
    let proof = proofs(&ss, &BIND, &me, &host, &nc, &ns).client;
    write_frame(&mut a, &Hello::Proof(proof)).await.unwrap();
    assert!(matches!(read_frame::<Hello>(&mut a).await.unwrap(), Hello::Welcome(_)));
    assert_eq!(server.await.unwrap(), Ok(me));
    // 第二次：同样的 Nc 和证明
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &h, |k| *k == me).await });
    write_frame(&mut a, &Hello::Client { magic: *MAGIC, version: VERSION, key: me, nonce: nc }).await.unwrap();
    let _: Hello = read_frame(&mut a).await.unwrap();
    write_frame(&mut a, &Hello::Proof(proof)).await.unwrap();
    assert_eq!(server.await.unwrap(), Err(Error::Denied));
}

/// 小阶点（全 0 公钥）：DH 结果全 0，拒绝
#[tokio::test]
async fn low_order_client_key_is_rejected() {
    let h = key(2);
    let zero = [0u8; 32];
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &h, |_| true).await });
    write_frame(&mut a, &Hello::Client { magic: *MAGIC, version: VERSION, key: zero, nonce: [1; 32] })
        .await
        .unwrap();
    let _: Hello = read_frame(&mut a).await.unwrap();
    write_frame(&mut a, &Hello::Proof([0; 32])).await.unwrap();
    assert_eq!(server.await.unwrap(), Err(Error::Denied));
}

#[tokio::test]
async fn version_mismatch_is_reported() {
    let h = key(2);
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &h, |_| true).await });
    write_frame(&mut a, &Hello::Client { magic: *MAGIC, version: 99, key: [1; 32], nonce: [1; 32] })
        .await
        .unwrap();
    assert!(matches!(read_frame::<Hello>(&mut a).await.unwrap(), Hello::Server { version: VERSION, .. }));
    assert_eq!(server.await.unwrap(), Err(Error::Version(99)));
}

#[tokio::test]
async fn garbage_and_oversized_frames_are_protocol_errors() {
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &key(2), |_| true).await });
    a.write_all(&(MAX_FRAME as u32 + 1).to_be_bytes()).await.unwrap();
    assert_eq!(server.await.unwrap(), Err(Error::Protocol));
    let (mut a, mut b) = duplex(64 * 1024);
    let server = tokio::spawn(async move { server_handshake(&mut b, &BIND, &key(2), |_| true).await });
    a.write_all(&3u32.to_be_bytes()).await.unwrap();
    a.write_all(b"xyz").await.unwrap();
    assert_eq!(server.await.unwrap(), Err(Error::Protocol));
}

#[test]
fn requests_and_responses_round_trip() {
    let reqs = [
        Request::Status,
        Request::Displays,
        Request::SetMode { display: "0:1:0".into(), width: 1920, height: 1080 },
        Request::SetScale { display: "0:1:0".into(), percent: 150 },
        Request::Restore,
        Request::RevokeSelf,
    ];
    for r in reqs {
        let s = serde_json::to_vec(&r).unwrap();
        assert_eq!(serde_json::from_slice::<Request>(&s).unwrap(), r);
    }
    let d = Response::Displays(vec![Display {
        id: "x".into(),
        name: "屏幕".into(),
        primary: true,
        current: Mode { width: 2560, height: 1440, hz: 60 },
        modes: vec![Mode { width: 1920, height: 1080, hz: 60 }],
        scale: Some(Scale { current: 100, recommended: 100, options: vec![100, 125, 150] }),
        changed: false,
    }]);
    let s = serde_json::to_vec(&d).unwrap();
    assert_eq!(serde_json::from_slice::<Response>(&s).unwrap(), d);
}
