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
    // 和服务器上 uname -s 的结果一致（以前写死了 Darwin，只在连本机 test-sshd 时成立）
    let uname = conn.exec("uname -s").await.unwrap().stdout_lossy();
    assert_eq!(info.kernel, uname.trim(), "{info:?}");
    manager.write(&id, b"echo still_$((1+1))\r".to_vec()).unwrap();
    read_until(&mut rx, "still_2").await;

    manager.close(&id).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(rx.recv().await, Some(ShellEvent::Exit { .. }) | None) {}
    })
    .await
    .expect("关闭后应收到 Exit");

    // 会话结束后从表里移除，再操作应报会话不存在。
    // 要等表里没了这一项：write 在操作队列关掉时就报 NotFound，这时转发事件的任务可能还没来得及移除
    // （2026-12-09 在 CentOS 7 容器上碰到过）
    let removed = tokio::time::timeout(Duration::from_secs(2), async {
        while manager.connection(&id).is_ok() {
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
    assert!(matches!(err, Error::Ssh(ssh_core::Error::Connect(_))), "{err}");
    assert!(err.to_string().starts_with("无法建立网络连接：服务器拒绝连接"), "{err}");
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

/// 经会话管理层跑 `yes`，按批回执（和界面一样），Ctrl-C 后 1 秒内停。
/// 设 `EVERSHELL_YES_CMD` 可换命令：CentOS 7、Alpine 自带的 `yes` 一行写一次，服务器拆成几十万个小包，
/// Ctrl-C 后要 1–2 秒才停（docs/handbook/compatibility.md 的问题清单），兼容性矩阵在这些服务器上用 `yes | cat`
#[tokio::test(flavor = "multi_thread")]
async fn yes_then_ctrl_c_through_session_manager() {
    let Some(params) = e2e_params().await else { return };
    let cmd = std::env::var("EVERSHELL_YES_CMD").unwrap_or_else(|_| "yes".into());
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

    manager.write(&id, format!("stty -echoctl; {cmd}\r").into_bytes()).unwrap();
    drain(&mut rx, "", Duration::from_secs(3)).await;
    manager.write(&id, b"\x03".to_vec()).unwrap();
    let pressed = Instant::now();
    manager.write(&id, b"echo FLOW_$((40+2))_DONE\r".to_vec()).unwrap();
    assert!(drain(&mut rx, "FLOW_42_DONE", Duration::from_secs(30)).await, "没看到 Ctrl-C 后的标记");
    let latency = pressed.elapsed();
    eprintln!("经会话管理层（{cmd}）：Ctrl-C 后 {latency:?} 停下");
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

/// 测试服务器上的临时目录（本机测试服务器以当前用户登录，远程路径就是本机路径；不碰家目录里的文件）
fn remote_tmp(tag: &str) -> (std::path::PathBuf, String) {
    let dir = std::env::temp_dir().join(format!("evershell-ai-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let s = dir.to_str().unwrap().trim_end_matches('/').to_string();
    (dir, s)
}

/// 「AI 接入」的文件工具在拿到连接以后的部分：读一段、写、上传目标、下载
#[tokio::test(flavor = "multi_thread")]
async fn ai_file_tools_over_sftp() {
    use evershell_desktop_lib::ai_files::{self as files, DownloadArgs, FileRequest, ReadArgs, UploadArgs, WriteArgs};
    use serde_json::json;

    let Some(params) = e2e_params().await else { return };
    let manager = SessionManager::new();
    let id = manager.connect(params, |_| {}).await.unwrap().id;
    let sftp = manager.connection(&id).unwrap().sftp().await.unwrap();
    let (dir, d) = remote_tmp("files");
    let read = |path: String, offset: u64, max_bytes: u64| ReadArgs { path, offset, max_bytes };

    // 读：整个文件、一段、偏移、截断点落在多字节字符中间
    std::fs::write(dir.join("a.txt"), "hello 世界\n").unwrap();
    assert_eq!(files::read_file(&sftp, &read(format!("{d}/a.txt"), 0, 100)).await.unwrap(), "hello 世界\n");
    let part = files::read_file(&sftp, &read(format!("{d}/a.txt"), 0, 7)).await.unwrap();
    assert_eq!(part, "[文件共 13 字节，本次返回第 0–6 字节]\nhello ");
    let part = files::read_file(&sftp, &read(format!("{d}/a.txt"), 6, 3)).await.unwrap();
    assert_eq!(part, "[文件共 13 字节，本次返回第 6–9 字节]\n世");
    let tail = files::read_file(&sftp, &read(format!("{d}/a.txt"), 9, 100)).await.unwrap();
    assert_eq!(tail, "[文件共 13 字节，本次返回第 9–13 字节]\n界\n");
    // 含 NUL、空文件、目录、不存在
    std::fs::write(dir.join("bin"), b"ab\0cd").unwrap();
    assert_eq!(
        files::read_file(&sftp, &read(format!("{d}/bin"), 0, 100)).await.unwrap_err(),
        "读取失败：该文件不是文本文件，请用 download_file 下载"
    );
    std::fs::write(dir.join("empty"), b"").unwrap();
    assert_eq!(files::read_file(&sftp, &read(format!("{d}/empty"), 0, 100)).await.unwrap(), "[空文件]");
    assert!(files::read_file(&sftp, &read(d.clone(), 0, 100)).await.unwrap_err().contains("目录"));
    assert_eq!(files::read_file(&sftp, &read(format!("{d}/nope"), 0, 100)).await.unwrap_err(), "读取失败：文件或目录不存在");
    // 相对路径在参数检查时就拦下；~ 换成家目录（只算路径，不在家目录里读写）
    let err = FileRequest::parse("read_file", &json!({ "path": "a.txt" })).unwrap().err().unwrap();
    assert_eq!(err, "读取失败：远程路径须为绝对路径，或以 ~/ 开头");
    let home = sftp.home_dir().await.unwrap();
    assert_eq!(files::expand_remote(&sftp, "~/x/y").await.unwrap(), format!("{}/x/y", home.trim_end_matches('/')));
    assert_eq!(files::expand_remote(&sftp, "~").await.unwrap(), home.trim_end_matches('/'));
    assert_eq!(files::expand_remote(&sftp, "/abs").await.unwrap(), "/abs");

    // 写：新建、替换，读回；上级目录不存在
    let write = |path: String, content: &str| WriteArgs { path, content: content.into() };
    let msg = files::write_file(&sftp, &write(format!("{d}/w.txt"), "第一版\n")).await.unwrap();
    assert_eq!(msg, format!("已写入 {d}/w.txt（10 B）"));
    files::write_file(&sftp, &write(format!("{d}/w.txt"), "v2")).await.unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("w.txt")).unwrap(), "v2");
    assert!(files::write_file(&sftp, &write(format!("{d}/no/w.txt"), "x")).await.unwrap_err().starts_with("写入失败："));

    // 上传的目标：以 / 结尾、已有的目录、完整路径
    let up = |remote_path: String| UploadArgs { remote_path, size: 3, name: "local.txt".into() };
    assert_eq!(files::upload_target(&sftp, &up(format!("{d}/"))).await.unwrap(), format!("{d}/local.txt"));
    assert_eq!(files::upload_target(&sftp, &up(d.clone())).await.unwrap(), format!("{d}/local.txt"));
    assert_eq!(files::upload_target(&sftp, &up(format!("{d}/renamed.txt"))).await.unwrap(), format!("{d}/renamed.txt"));
    let target = files::upload_target(&sftp, &up(format!("{d}/"))).await.unwrap();
    let msg = files::upload(&sftp, &target, "local.txt", 3, &b"abc"[..], |_| {}).await.unwrap();
    assert_eq!(msg, format!("已上传 local.txt 到 {d}/local.txt（3 B）"));
    assert_eq!(std::fs::read(dir.join("local.txt")).unwrap(), b"abc");

    // 下载：先查大小和名字，再正好写那么多字节
    let plan = files::download_plan(&sftp, &DownloadArgs { remote_path: format!("{d}/a.txt") }).await.unwrap();
    assert_eq!((plan.size, plan.name.as_str()), (13, "a.txt"));
    let mut buf = Vec::new();
    files::download(&sftp, &plan, &mut buf, |_| {}).await.unwrap();
    assert_eq!(buf, "hello 世界\n".as_bytes());
    let err = files::download_plan(&sftp, &DownloadArgs { remote_path: d.clone() }).await.unwrap_err();
    assert_eq!(err, "下载失败：只支持下载单个文件，不支持文件夹");
    // 查过大小以后文件变长了：不多给
    std::fs::write(dir.join("a.txt"), "hello 世界\nmore").unwrap();
    assert!(files::download(&sftp, &plan, &mut Vec::new(), |_| {}).await.is_err());

    std::fs::remove_dir_all(&dir).unwrap();
    manager.close(&id).unwrap();
}

/// 走本机套接字的完整一趟（前端换成直接放行）：读、上传、下载；上传中途转接程序断开时服务器上不留临时文件、原文件不坏
#[tokio::test(flavor = "multi_thread")]
async fn ai_file_tools_through_the_socket() {
    use std::sync::Arc;

    use evershell_desktop_lib::ai_channel::{AiReply, Dispatch, Sessions, SocketPath, listen_with};
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    async fn open(path: &std::path::Path, tool: &str, args: Value) -> BufReader<UnixStream> {
        let mut s = UnixStream::connect(path).await.unwrap();
        let line = json!({ "v": 1, "client": "test", "tool": tool, "args": args }).to_string() + "\n";
        s.write_all(line.as_bytes()).await.unwrap();
        BufReader::new(s)
    }
    async fn line(rd: &mut BufReader<UnixStream>) -> Value {
        let mut l = String::new();
        rd.read_line(&mut l).await.unwrap();
        serde_json::from_str(&l).unwrap_or_else(|_| panic!("不是 JSON：{l:?}"))
    }

    let Some(params) = e2e_params().await else { return };
    let manager = Arc::new(SessionManager::new());
    let id = manager.connect(params, |_| {}).await.unwrap().id;
    let (dir, d) = remote_tmp("sock");
    let sock = SocketPath { path: format!("/tmp/es-ait-{}.sock", std::process::id()).into(), private_dir: false };
    let grant_id = id.clone();
    let dispatch: Dispatch = Arc::new(move |_| {
        let id = grant_id.clone();
        Box::pin(async move { AiReply::grant(id) })
    });
    let m = manager.clone();
    let sessions: Sessions = Arc::new(move |sid: &str| m.connection(sid).ok());
    let listening = listen_with(&sock, dispatch, sessions).await.unwrap();

    // read_file：一行去一行回
    std::fs::write(dir.join("r.txt"), "abc").unwrap();
    let mut rd = open(&sock.path, "read_file", json!({ "server": "x", "path": format!("{d}/r.txt") })).await;
    assert_eq!(line(&mut rd).await, json!({ "ok": true, "text": "abc" }));

    // upload_file：等 go，再发数据，最后一行是结果
    let data: Vec<u8> = (0..3 * 1024 * 1024 + 5u32).map(|i| (i % 249) as u8).collect();
    let args = json!({ "server": "x", "remote_path": format!("{d}/"), "size": data.len(), "name": "big.bin" });
    let mut rd = open(&sock.path, "upload_file", args).await;
    assert_eq!(line(&mut rd).await, json!({ "ok": true, "go": true }));
    rd.get_mut().write_all(&data).await.unwrap();
    let done = line(&mut rd).await;
    assert_eq!(done["text"], format!("已上传 big.bin 到 {d}/big.bin（3.0 MB）"));
    assert_eq!(std::fs::read(dir.join("big.bin")).unwrap(), data);

    // 上传到一半转接程序断开：原文件一字不差，不留 .evershell-part
    let args = json!({ "server": "x", "remote_path": format!("{d}/big.bin"), "size": data.len(), "name": "big.bin" });
    let mut rd = open(&sock.path, "upload_file", args).await;
    assert_eq!(line(&mut rd).await["go"], true);
    rd.get_mut().write_all(&vec![7u8; 1024 * 1024]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(rd);
    let names = || -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    };
    let cleaned = tokio::time::timeout(Duration::from_secs(5), async {
        while names().iter().any(|n| n.ends_with(".evershell-part")) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(cleaned.is_ok() && !names().iter().any(|n| n.ends_with(".evershell-part")), "{:?}", names());
    assert_eq!(std::fs::read(dir.join("big.bin")).unwrap(), data, "原文件应不动");

    // download_file：go 带大小和名字，接着是字节，最后一行 {"ok":true}
    let mut rd = open(&sock.path, "download_file", json!({ "server": "x", "remote_path": format!("{d}/big.bin") })).await;
    let go = line(&mut rd).await;
    assert_eq!((go["go"].as_bool(), go["size"].as_u64(), go["name"].as_str()), (Some(true), Some(data.len() as u64), Some("big.bin")));
    let mut got = vec![0u8; data.len()];
    rd.read_exact(&mut got).await.unwrap();
    assert_eq!(got, data);
    assert_eq!(line(&mut rd).await, json!({ "ok": true }));

    // 应用这头不接受本机路径
    let mut rd = open(&sock.path, "download_file", json!({ "remote_path": "/x", "local_path": "/tmp/x" })).await;
    assert_eq!(line(&mut rd).await["ok"], false);

    listening.close().await;
    std::fs::remove_dir_all(&dir).unwrap();
    manager.close(&id).unwrap();
}

/// 两头真正对接：转接进程处理 tools/call 的代码（mcp::handle_line_via，和 `EverShell mcp` 走同一条路）
/// ↔ 应用的本机套接字（listen_with）↔ test-sshd。前端换成：远程路径里带 deny 的拒绝，其余放行
#[tokio::test(flavor = "multi_thread")]
async fn relay_and_app_talk_to_each_other() {
    use std::sync::Arc;

    use evershell_desktop_lib::ai_channel::{AiReply, Dispatch, Sessions, SocketPath, listen_with};
    use evershell_desktop_lib::mcp::{Server, handle_line_via};
    use serde_json::{Value, json};

    let Some(params) = e2e_params().await else { return };
    let manager = Arc::new(SessionManager::new());
    let id = manager.connect(params, |_| {}).await.unwrap().id;
    let (remote, r) = remote_tmp("relay-remote");
    let (local, _) = remote_tmp("relay-local");
    // macOS 的临时目录路径很长，套接字路径有长度上限，放 /tmp 下
    let sock = SocketPath { path: format!("/tmp/es-air-{}.sock", std::process::id()).into(), private_dir: false };
    let grant_id = id.clone();
    let dispatch: Dispatch = Arc::new(move |req| {
        let id = grant_id.clone();
        let deny = req.args.to_string().contains("deny");
        Box::pin(async move { if deny { AiReply::err("该服务器不允许 AI 使用") } else { AiReply::grant(id) } })
    });
    let m = manager.clone();
    let sessions: Sessions = Arc::new(move |sid: &str| m.connection(sid).ok());
    let listening = listen_with(&sock, dispatch, sessions).await.unwrap();

    // 转接进程那头是同步代码，放到阻塞线程里跑；返回 (是否出错, 文字)
    let server = Arc::new(Server::new());
    let path = sock.path.clone();
    let call = move |seq: u32, tool: &str, args: Value| {
        let (server, path) = (server.clone(), path.clone());
        let line = json!({ "jsonrpc": "2.0", "id": seq, "method": "tools/call", "params": { "name": tool, "arguments": args } }).to_string();
        async move {
            let v = tokio::task::spawn_blocking(move || handle_line_via(&server, &path, &line)).await.unwrap().unwrap();
            let text = v["result"]["content"][0]["text"].as_str().unwrap_or_else(|| panic!("{v}")).to_string();
            (v["result"]["isError"] == true, text)
        }
    };

    // write_file → read_file 读回一致
    let content = "第一行\nsecond line\n".repeat(100);
    let (err, text) = call(1, "write_file", json!({ "server": "x", "path": format!("{r}/w.txt"), "content": content })).await;
    assert!(!err, "{text}");
    let (err, text) = call(2, "read_file", json!({ "server": "x", "path": format!("{r}/w.txt") })).await;
    assert!(!err, "{text}");
    assert_eq!(text, content);

    // upload_file 几 MB 的本机文件 → 服务器，再 download_file 回本机另一个路径，两边字节一致
    let data: Vec<u8> = (0..5 * 1024 * 1024 + 17u32).map(|i| (i.wrapping_mul(31) % 253) as u8).collect();
    let src = local.join("src.bin");
    std::fs::write(&src, &data).unwrap();
    let (err, text) = call(3, "upload_file", json!({ "server": "x", "local_path": src, "remote_path": format!("{r}/") })).await;
    assert!(!err, "{text}");
    assert_eq!(text, format!("已上传 src.bin 到 {r}/src.bin（5.0 MB）"));
    assert_eq!(std::fs::read(remote.join("src.bin")).unwrap(), data);
    let back = local.join("back.bin");
    let (err, text) = call(4, "download_file", json!({ "server": "x", "remote_path": format!("{r}/src.bin"), "local_path": back })).await;
    assert!(!err, "{text}");
    assert_eq!(text, format!("已下载到 {}（5.0 MB）", back.display()));
    assert_eq!(std::fs::read(&back).unwrap(), data);

    // 下载到本机目录：用远程文件名
    let into = local.join("into");
    std::fs::create_dir(&into).unwrap();
    let (err, text) = call(5, "download_file", json!({ "server": "x", "remote_path": format!("{r}/w.txt"), "local_path": into })).await;
    assert!(!err, "{text}");
    assert_eq!(std::fs::read_to_string(into.join("w.txt")).unwrap(), content);

    // 目标已存在、没给 overwrite：报错，本机文件不动
    std::fs::write(&back, b"keep me").unwrap();
    let (err, text) = call(6, "download_file", json!({ "server": "x", "remote_path": format!("{r}/src.bin"), "local_path": back })).await;
    assert!(err);
    assert_eq!(text, "下载失败：本机已存在同名文件，如需覆盖请将 overwrite 设为 true");
    assert_eq!(std::fs::read(&back).unwrap(), b"keep me");
    // 给了 overwrite：替换
    let args = json!({ "server": "x", "remote_path": format!("{r}/src.bin"), "local_path": back, "overwrite": true });
    let (err, text) = call(7, "download_file", args).await;
    assert!(!err, "{text}");
    assert_eq!(std::fs::read(&back).unwrap(), data);

    // 前端拒绝：上传不发数据，答复就是那句错误，服务器上什么都没有
    let (err, text) = call(8, "upload_file", json!({ "server": "x", "local_path": src, "remote_path": format!("{r}/deny.bin") })).await;
    assert!(err);
    assert_eq!(text, "该服务器不允许 AI 使用");
    assert!(!remote.join("deny.bin").exists());
    assert!(!std::fs::read_dir(&remote).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".evershell-part")));
    // 本机这头也没留临时文件
    assert!(!std::fs::read_dir(&local).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".evershell-part")));

    listening.close().await;
    std::fs::remove_dir_all(&remote).unwrap();
    std::fs::remove_dir_all(&local).unwrap();
    manager.close(&id).unwrap();
}
