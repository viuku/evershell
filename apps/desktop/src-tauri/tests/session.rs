//! 通过会话管理层连真实的 OpenSSH。默认跳过，设置环境变量后运行：
//! SSH_E2E_ADDR=127.0.0.1:2222 SSH_E2E_USER=me SSH_E2E_KEY=/path/to/key cargo test -p evershell-desktop --test session

use std::time::{Duration, Instant};

use evershell_desktop_lib::session::{ConnectParams, Error, SessionManager, SessionOptions};
use ssh_core::{
    Auth, Charset, HostKeyProblem, MonitorDetail, OUTPUT_ACK_BATCH, OUTPUT_HIGH_WATER, ShellEvent, known_hosts,
};
use tokio::sync::mpsc::{self, UnboundedReceiver};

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

#[tokio::test(flavor = "multi_thread")]
async fn real_openssh_through_session_manager() {
    let (Ok(addr), Ok(user), Ok(key)) = (
        std::env::var("SSH_E2E_ADDR"),
        std::env::var("SSH_E2E_USER"),
        std::env::var("SSH_E2E_KEY"),
    ) else {
        eprintln!("跳过：未设置 SSH_E2E_ADDR / SSH_E2E_USER / SSH_E2E_KEY");
        return;
    };
    let (host, port) = addr.rsplit_once(':').unwrap();
    let pem = std::fs::read_to_string(key).unwrap();

    let manager = SessionManager::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = |known_hosts: String| ConnectParams {
        host: host.into(),
        port: port.parse().unwrap(),
        user: user.clone(),
        auth: Auth::PrivateKey { pem: pem.clone(), passphrase: None, password: None },
        cols: 80,
        rows: 24,
        known_hosts,
        options: Default::default(),
    };

    // 没记过这台服务器：连接在认证之前停下，带回服务器的指纹
    let err = manager.connect(params(String::new()), |_| {}).await.err().expect("没记过的服务器不能直接连上");
    let Error::Ssh(ssh_core::Error::HostKey(problem)) = err else { panic!("应是指纹问题：{err}") };
    let HostKeyProblem::Unknown { host: h, port: p, key, .. } = *problem else {
        panic!("应是首次连接：{problem}");
    };
    assert!(key.fingerprint.starts_with("SHA256:"), "{key:?}");
    let known = known_hosts::line_for(&h, p, &key);

    let connected = manager
        .connect(params(known), move |ev| {
            let _ = tx.send(ev);
        })
        .await
        .unwrap();
    let id = connected.id.clone();
    let fp = connected.fingerprint.expect("应返回服务器指纹");
    assert_eq!(fp, key.fingerprint);

    manager.write(&id, b"echo M0_$((40+2))\r".to_vec()).unwrap();
    read_until(&mut rx, "M0_42").await;

    // 一条命令逐字节连续投递，中间不等待；顺序一乱 shell 就算不出这个结果
    let cmd = b"echo ORDER_$((1+1))_$((2+2))_$((3+3))_$((4+4))_end\r";
    for byte in cmd {
        manager.write(&id, vec![*byte]).unwrap();
    }
    read_until(&mut rx, "ORDER_2_4_6_8_end").await;

    // resize 和紧随其后的 write 也要保持先后
    manager.resize(&id, 100, 30).unwrap();
    manager.write(&id, b"stty size\r".to_vec()).unwrap();
    read_until(&mut rx, "30 100").await;

    // 监控和 SFTP 走同一条连接上的独立 channel，不影响终端
    let conn = manager.connection(&id).unwrap();
    assert_eq!(conn.exec("echo via_manager").await.unwrap().stdout_lossy(), "via_manager\n");
    assert!(conn.sftp().await.unwrap().home_dir().await.unwrap().starts_with('/'));
    let (snap_tx, mut snap_rx) = mpsc::unbounded_channel();
    manager
        .start_monitor(&id, Duration::from_millis(300), move |s| {
            let _ = snap_tx.send(s);
        })
        .await
        .unwrap();
    let snap = tokio::time::timeout(Duration::from_secs(10), snap_rx.recv()).await.unwrap().unwrap();
    assert!(snap.latency_ms.is_some(), "{snap:?}");
    manager.stop_monitor(&id).unwrap();

    // 进程、网络标签页要的详情：先于开始采样到达也不丢（前端两次 invoke 的到达顺序没有保证）；
    // 采样中改了马上采一次，不等下一个周期；没变就不多采
    manager.set_monitor_detail(&id, MonitorDetail { procs: true, sockets: true }).unwrap();
    let (snap_tx, mut snap_rx) = mpsc::unbounded_channel();
    manager
        .start_monitor(&id, Duration::from_secs(60), move |s| {
            let _ = snap_tx.send(s);
        })
        .await
        .unwrap();
    let first = tokio::time::timeout(Duration::from_secs(10), snap_rx.recv()).await.unwrap().unwrap();
    manager.set_monitor_detail(&id, MonitorDetail { procs: false, sockets: true }).unwrap();
    let second = tokio::time::timeout(Duration::from_secs(10), snap_rx.recv())
        .await
        .expect("改了详情应马上采一次，不等 60 秒")
        .unwrap();
    if first.supported {
        assert!(first.all_procs.as_ref().is_some_and(|p| !p.is_empty()) && first.sockets.is_some(), "{first:?}");
        assert!(second.all_procs.is_none() && second.sockets.is_some(), "{second:?}");
    } else {
        eprintln!("服务器不是 Linux（本机 OpenSSH），只能验证改详情会马上重采");
        assert!(first.all_procs.is_none() && second.sockets.is_none());
    }
    manager.set_monitor_detail(&id, MonitorDetail { procs: false, sockets: true }).unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(1500), snap_rx.recv()).await.is_err(),
        "详情没变不应多采一次"
    );
    manager.stop_monitor(&id).unwrap();

    // 系统信息：本机 OpenSSH 上只有 uname 那几项
    let info = manager.system_info(&id).await.unwrap();
    eprintln!("系统信息: {info:?}");
    assert!(!info.kernel.is_empty() && !info.kernel_release.is_empty(), "{info:?}");
    assert!(!info.arch.is_empty() && !info.hostname.is_empty(), "{info:?}");
    if cfg!(target_os = "macos") {
        assert_eq!(info.kernel, "Darwin");
    }
    manager.write(&id, b"echo still_$((1+1))\r".to_vec()).unwrap();
    read_until(&mut rx, "still_2").await;

    manager.close(&id).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(rx.recv().await, Some(ShellEvent::Exit { .. }) | None) {}
    })
    .await
    .expect("关闭后应收到 Exit");

    // 会话结束后从表里移除，再操作应报会话不存在
    let removed = tokio::time::timeout(Duration::from_secs(2), async {
        while !matches!(manager.write(&id, Vec::new()), Err(Error::NotFound)) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(removed.is_ok(), "会话结束后应被移除");
    assert!(matches!(manager.connection(&id), Err(Error::NotFound)));
    assert!(matches!(manager.stop_monitor(&id), Err(Error::NotFound)));
    assert!(matches!(manager.set_monitor_detail(&id, MonitorDetail::default()), Err(Error::NotFound)));
    assert!(matches!(manager.system_info(&id).await, Err(Error::NotFound)));
}

/// 连接“高级”页的设置经会话管理层到了服务器：TERM 按设置发出；GBK 时服务器的输出转成 UTF-8，
/// 键盘输入转成 GBK 再发
#[tokio::test(flavor = "multi_thread")]
async fn advanced_settings_reach_the_server() {
    let Some(mut params) = e2e_params().await else { return };
    params.options = SessionOptions {
        keepalive_secs: Some(0),
        term: Some("vt100".into()),
        charset: Charset::Gbk,
        on_question: None,
    };
    let manager = SessionManager::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = manager
        .connect(params, move |ev| {
            let _ = tx.send(ev);
        })
        .await
        .unwrap()
        .id;

    // 「你好」的 GBK 是 C4 E3 BA C3（八进制 304 343 272 303）
    manager.write(&id, b"printf 'T=%s G=\\304\\343\\272\\303\\n' \"$TERM\"\r".to_vec()).unwrap();
    read_until(&mut rx, "T=vt100 G=你好").await;

    // od 从终端读字节：界面写的是 UTF-8，服务器收到的应是 GBK
    manager.write(&id, b"od -An -tx1 | tr -s ' '\r".to_vec()).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    manager.write(&id, "你好\r\x04".as_bytes().to_vec()).unwrap();
    read_until(&mut rx, "c4 e3 ba c3").await;
    manager.close(&id).unwrap();

    // 不认识的终端类型在连接之前就拦下
    let Some(mut params) = e2e_params().await else { return };
    params.options.term = Some("xterm\r\nevil".into());
    let err = manager.connect(params, |_| {}).await.err().unwrap();
    assert!(err.to_string().starts_with("不支持的终端类型"), "{err}");
}

/// 连不上的地址要把 ssh-core 的中文错误原样带出来
#[tokio::test(flavor = "multi_thread")]
async fn connect_refused_reports_chinese_error() {
    // 本机的 1 号端口没人监听；刚放掉的随机端口可能被并行的测试拿去
    let port = 1;

    let manager = SessionManager::new();
    let params = ConnectParams {
        host: "127.0.0.1".into(),
        port,
        user: "nobody".into(),
        auth: Auth::Password("x".into()),
        cols: 80,
        rows: 24,
        known_hosts: String::new(),
        options: Default::default(),
    };
    let err = manager.connect(params, |_| {}).await.err().unwrap();
    assert!(matches!(err, Error::Ssh(ssh_core::Error::Io(_))), "{err}");
    assert!(err.to_string().starts_with("服务器拒绝连接"), "{err}");
}

/// 连本机测试服务器的参数，指纹记录里已经有它（先探一次拿到指纹）
async fn e2e_params() -> Option<ConnectParams> {
    let (Ok(addr), Ok(user), Ok(key)) = (
        std::env::var("SSH_E2E_ADDR"),
        std::env::var("SSH_E2E_USER"),
        std::env::var("SSH_E2E_KEY"),
    ) else {
        eprintln!("跳过：未设置 SSH_E2E_ADDR / SSH_E2E_USER / SSH_E2E_KEY");
        return None;
    };
    let (host, port) = addr.rsplit_once(':').unwrap();
    let mut params = ConnectParams {
        host: host.into(),
        port: port.parse().unwrap(),
        user,
        auth: Auth::PrivateKey { pem: std::fs::read_to_string(key).unwrap(), passphrase: None, password: None },
        cols: 80,
        rows: 24,
        known_hosts: String::new(),
        options: Default::default(),
    };
    let probe = ConnectParams { auth: Auth::Password(String::new()), ..clone_params(&params) };
    match SessionManager::new().connect(probe, |_| {}).await {
        Err(Error::Ssh(ssh_core::Error::HostKey(problem))) => match *problem {
            HostKeyProblem::Unknown { host, port, key, .. } => params.known_hosts = known_hosts::line_for(&host, port, &key),
            p => panic!("探指纹时应得到首次连接，实际 {p}"),
        },
        other => panic!("探指纹时应得到首次连接，实际 {:?}", other.err().map(|e| e.to_string())),
    }
    Some(params)
}

fn clone_params(p: &ConnectParams) -> ConnectParams {
    ConnectParams {
        host: p.host.clone(),
        port: p.port,
        user: p.user.clone(),
        auth: Auth::Password(String::new()),
        cols: p.cols,
        rows: p.rows,
        known_hosts: p.known_hosts.clone(),
        options: Default::default(),
    }
}

/// 界面不回执时输出停在水位线附近；这时关掉会话也不能卡住（关之前要放开限速）
#[tokio::test(flavor = "multi_thread")]
async fn unacked_output_pauses_and_close_still_works() {
    let Some(params) = e2e_params().await else { return };
    let manager = SessionManager::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = manager
        .connect(params, move |ev| {
            let _ = tx.send(ev);
        })
        .await
        .unwrap()
        .id;
    manager.write(&id, b"yes\r".to_vec()).unwrap();

    let mut got = 0;
    while let Ok(Some(ShellEvent::Data(d))) = tokio::time::timeout(Duration::from_millis(800), rx.recv()).await {
        got += d.len();
    }
    assert!(got >= OUTPUT_HIGH_WATER / 2, "应该先收到一批输出，实际 {got}");
    assert!(got <= OUTPUT_HIGH_WATER + 64 * 1024, "不回执时不应一直收，实际 {got}");

    // 回执之后接着来
    manager.ack(&id, got).unwrap();
    let more = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap();
    assert!(matches!(more, Some(ShellEvent::Data(_))), "{more:?}");

    manager.close(&id).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(rx.recv().await, Some(ShellEvent::Exit { .. }) | None) {}
    })
    .await
    .expect("输出暂停时关闭不应卡住");
}

/// 经会话管理层跑 `yes`，按批回执（和界面一样），Ctrl-C 后 1 秒内停
#[tokio::test(flavor = "multi_thread")]
async fn yes_then_ctrl_c_through_session_manager() {
    let Some(params) = e2e_params().await else { return };
    let manager = SessionManager::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = manager
        .connect(params, move |ev| {
            let _ = tx.send(ev);
        })
        .await
        .unwrap()
        .id;

    let mut pending = 0;
    let mut drain = async |rx: &mut UnboundedReceiver<ShellEvent>, needle: &str, limit: Duration| {
        let deadline = Instant::now() + limit;
        let mut tail = String::new();
        while Instant::now() < deadline {
            let Ok(Some(ShellEvent::Data(d))) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await else {
                continue;
            };
            pending += d.len();
            if pending >= OUTPUT_ACK_BATCH {
                manager.ack(&id, pending).unwrap();
                pending = 0;
            }
            tail.push_str(&String::from_utf8_lossy(&d));
            if !needle.is_empty() && tail.contains(needle) {
                return true;
            }
            if tail.len() > 4096 {
                tail = tail.split_off(tail.len() - 64);
            }
        }
        needle.is_empty()
    };

    manager.write(&id, b"stty -echoctl; yes\r".to_vec()).unwrap();
    drain(&mut rx, "", Duration::from_secs(3)).await;
    manager.write(&id, b"\x03".to_vec()).unwrap();
    let pressed = Instant::now();
    manager.write(&id, b"echo FLOW_$((40+2))_DONE\r".to_vec()).unwrap();
    assert!(drain(&mut rx, "FLOW_42_DONE", Duration::from_secs(30)).await, "没看到 Ctrl-C 后的标记");
    let latency = pressed.elapsed();
    eprintln!("经会话管理层：Ctrl-C 后 {latency:?} 停下");
    assert!(latency < Duration::from_secs(1), "Ctrl-C 后 {latency:?} 才停");
    manager.close(&id).unwrap();
}

/// 关掉还在连接的标签：取消后马上返回「连接已取消」，不用等超时；取消比连接请求先到也算数
#[tokio::test(flavor = "multi_thread")]
async fn connect_can_be_cancelled() {
    // 只收不回的服务端：连接会一直停在 SSH 握手
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            let closed_tx = closed_tx.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut buf = [0u8; 1024];
                while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {}
                let _ = closed_tx.send(());
            });
        }
    });
    let params = move || ConnectParams {
        host: "127.0.0.1".into(),
        port,
        user: "nobody".into(),
        auth: Auth::Password("x".into()),
        cols: 80,
        rows: 24,
        known_hosts: String::new(),
        options: Default::default(),
    };

    let manager = std::sync::Arc::new(SessionManager::new());
    let m = manager.clone();
    let connecting = tokio::spawn(async move { m.connect_cancellable(Some("c1"), params(), |_| {}).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = Instant::now();
    manager.cancel_connect("c1");
    let err = tokio::time::timeout(Duration::from_secs(2), connecting).await.expect("取消后应马上返回").unwrap().err().unwrap();
    assert!(matches!(err, Error::Cancelled), "{err}");
    assert_eq!(err.to_string(), "连接已取消");
    assert!(started.elapsed() < Duration::from_secs(1));
    tokio::time::timeout(Duration::from_secs(2), closed_rx.recv()).await.expect("取消后 TCP 连接应已关掉");

    // 取消先到
    manager.cancel_connect("c2");
    let err = manager.connect_cancellable(Some("c2"), params(), |_| {}).await.err().unwrap();
    assert!(matches!(err, Error::Cancelled), "{err}");
}

/// 分块上传：内容一块一块送，边收边写到服务器；中途放弃时原文件不动、临时文件清掉
#[tokio::test(flavor = "multi_thread")]
async fn chunked_upload_streams_and_abort_keeps_original() {
    use evershell_desktop_lib::transfer::Uploads;

    let Some(params) = e2e_params().await else { return };
    let manager = SessionManager::new();
    let id = manager.connect(params, |_| {}).await.unwrap().id;
    let sftp = manager.connection(&id).unwrap().sftp().await.unwrap();
    let dir = std::env::temp_dir().join(format!("evershell-chunked-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("big.bin");
    let remote = file.to_str().unwrap().to_string();

    // 3 MB + 一点，分成 1 MB 一块
    let data: Vec<u8> = (0..3 * 1024 * 1024 + 123u32).map(|i| (i % 251) as u8).collect();
    let uploads = Uploads::default();
    let (tx, mut progress) = mpsc::unbounded_channel();
    let up = uploads.begin(sftp.clone(), remote.clone(), data.len() as u64, move |p| {
        let _ = tx.send(p);
    });
    for chunk in data.chunks(1024 * 1024) {
        uploads.chunk(up, chunk.to_vec()).await.unwrap();
    }
    // 还没说送完，进度已经在走
    let first = tokio::time::timeout(Duration::from_secs(5), progress.recv()).await.unwrap().unwrap();
    assert_eq!(first.total, data.len() as u64);
    uploads.finish(up).await.unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), data);
    assert!(uploads.finish(up).await.is_err(), "结束后编号就没了");

    // 放弃：原文件一字不差，不留 .evershell-part
    let up = uploads.begin(sftp.clone(), remote.clone(), 10 * 1024 * 1024, |_| {});
    uploads.chunk(up, vec![7u8; 1024 * 1024]).await.unwrap();
    uploads.abort(up).await;
    assert_eq!(std::fs::read(&file).unwrap(), data, "放弃后原文件应不动");
    let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names, ["big.bin"], "不应留下临时文件");

    // 服务器那头出错（目标是文件夹）：送块或收尾时拿到错误原因
    let up = uploads.begin(sftp, dir.to_str().unwrap().to_string(), 1, |_| {});
    let chunk = uploads.chunk(up, vec![1]).await;
    let err = match chunk {
        Err(e) => e,
        Ok(()) => uploads.finish(up).await.err().unwrap(),
    };
    assert!(err.contains("目录"), "{err}");

    std::fs::remove_dir_all(&dir).unwrap();
    manager.close(&id).unwrap();
}

/// 取消下载：写入端报错，下载马上停下、服务器上的文件句柄照常关掉，同一个 SFTP 会话接着能用
#[tokio::test(flavor = "multi_thread")]
async fn cancelled_download_stops_and_session_keeps_working() {
    use evershell_desktop_lib::transfer::{CANCEL_GRACE, CancelToken, CancelWriter, until_cancelled};

    let Some(params) = e2e_params().await else { return };
    let manager = SessionManager::new();
    let id = manager.connect(params, |_| {}).await.unwrap().id;
    let sftp = manager.connection(&id).unwrap().sftp().await.unwrap();
    let dir = std::env::temp_dir().join(format!("evershell-cancel-dl-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("big.bin");
    let data: Vec<u8> = (0..8 * 1024 * 1024u32).map(|i| (i % 253) as u8).collect();
    std::fs::write(&file, &data).unwrap();
    let remote = file.to_str().unwrap().to_string();

    // 一开始报进度时就取消：第一块都写不进去
    let token = CancelToken::default();
    let mut out = CancelWriter::new(Vec::new(), token.clone());
    let started = Instant::now();
    let t = token.clone();
    let got = until_cancelled(&token, sftp.download(&remote, &mut out, move |_| t.cancel()), CANCEL_GRACE).await;
    assert!(got.is_none(), "取消了应返回 None");
    assert!(started.elapsed() < Duration::from_secs(2), "写入端报错后应马上停下");
    assert!(out.into_inner().is_empty());

    // 同一个会话接着下载，内容完整
    let mut buf = Vec::new();
    let n = sftp.download(&remote, &mut buf, |_| {}).await.unwrap();
    assert_eq!(n, data.len() as u64);
    assert_eq!(buf, data);

    std::fs::remove_dir_all(&dir).unwrap();
    manager.close(&id).unwrap();
}
