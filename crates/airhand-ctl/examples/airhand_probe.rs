//! 开发用的试验程序：不带界面地连我们自己的被控端（evershell-host，内嵌中继），收几秒画面，打印数字
//! （docs/specs/high-performance-v2.md「被控端骨架施工结果」起的真机实测都用它）。不解码、不保存任何画面。
//! 默认不发任何键鼠；加 `--wiggle` 才在画面中间小幅晃动鼠标（让画面动起来好量帧率），不点击、不按键。
//! 指针是单独传的，只晃鼠标画面不变；量帧率时再加 `--draw-cursor`，请对方把指针画进画面。
//!
//! 用法：
//!   cargo run -p airhand-ctl --example airhand_probe -- (--host-info 文件 | --enroll 用户名) [--state 目录] [--seconds 秒]
//!       [--wiggle] [--codec h264|hevc] [--fps 帧率] [--bitrate kbps] [--max-short 像素] [--no-audio] [--relay-only]
//!       [--draw-cursor] [--keyframe] [--repeat 次数] [--print-identity]
//!
//! 地址取环境变量 `EVERSHELL_HOST`（只写主机，不带端口），不写进命令行。连接需要的端口、中继证书指纹、被控端公钥二选一：
//!
//! - `--host-info 文件`：读被控端写的 host-info.txt（端口、中继证书指纹、被控端公钥），不经登记。控制码取 `AIRHAND_CODE`，
//!   没设就用内嵌中继的固定控制码 271828（hp-host 的 `FIXED_CODE`）。被控端那边要先 `--trust` 本机的公钥（只在调试构建里有）：
//!   `--state 目录 --print-identity` 打印它（没有身份就先生成并保存）。
//! - `--enroll 用户名`：先用 Windows 账户登记（hp-enroll，密码只从标准输入读第一行），成功后用登记拿到的公钥、
//!   证书指纹、控制码连接（端口 `--port`，默认 33895）；有 `--state` 时顺便写一份 host-info.txt，之后可以不带密码再连。
//!
//! `--ctl 步骤`：会话连着的时候经控制通道（hp-control）做几件事，步骤用分号隔开：`status`、`displays`、
//! `mode=宽x高`、`scale=百分比`、`restore`、`revoke-self`、`sleep=秒`（这期间照常收画面，画面分辨率变了会打出来）。
//! 改分辨率、缩放对的是主显示器。加 `--ctl-only` 时不开会话，只走控制通道。
//!
//! `--watch 秒`：连上以后盯这么久；会话断了（例如被控端的会话进程被结束、服务把它拉起来）就等被控端重新上线、
//! 自动重连，记下从断开到重新连上、到第一帧各用了多久。被撤销授权时记下结果，不重连。
//!
//! `--repeat 次数`：第一轮结束、断开以后立刻再连这么多次，每次只等第一帧（最多 30 秒），记下握手和第一帧的用时
//! （「断开后马上再连，第一帧很慢」的问题，见 docs/handbook/pitfalls.md）。`--gap 秒` 每次重连之前先等这么久。
//!
//! `--state 目录`：本机身份（identity.key，私钥）存在这里，权限 600；没有就现生成。不给的话每次都是新身份，
//! 只能配合 `--enroll` 用（没登记过的身份会被被控端拒绝）。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use airhand_ctl::stats::Distribution;
use airhand_ctl::{
    CodecPreference, Controller, CursorShape, Error, Event, Identity, Input, Options, Problem,
    RelayConfig, RoutePolicy, Session, Target,
};

struct Args {
    state: Option<PathBuf>,
    seconds: u64,
    wiggle: bool,
    /// 会话一开始就要一个关键帧（看静止画面时第一帧来得快不快）
    keyframe: bool,
    /// 我们自己的被控端写的 host-info.txt
    host_info: Option<PathBuf>,
    /// 第一轮之后再断开重连几次
    repeat: u32,
    /// 每次重连之前等几秒（0：断开后立刻重连）
    gap: u64,
    /// 盯着会话这么多秒，断了自动重连
    watch: u64,
    /// 会话连着时经控制通道做的事
    ctl: Option<String>,
    /// 只走控制通道，不开 airhand 会话（看没有会话、没登记时的回答）
    ctl_only: bool,
    print_identity: bool,
    /// 先用这个 Windows 账户登记
    enroll: Option<String>,
    port: u16,
    options: Options,
}

fn args() -> Args {
    let mut a = Args {
        state: None,
        seconds: 15,
        wiggle: false,
        keyframe: false,
        host_info: None,
        repeat: 0,
        gap: 0,
        watch: 0,
        ctl: None,
        ctl_only: false,
        print_identity: false,
        enroll: None,
        port: 33895,
        options: Options::default(),
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = || it.next().unwrap_or_else(|| panic!("{arg} 后面缺值"));
        match arg.as_str() {
            "--state" => a.state = Some(PathBuf::from(val())),
            "--seconds" => a.seconds = val().parse().expect("秒数"),
            "--wiggle" => a.wiggle = true,
            "--codec" => {
                a.options.codec = match val().as_str() {
                    "hevc" | "h265" => CodecPreference::Hevc,
                    _ => CodecPreference::H264,
                }
            }
            "--fps" => a.options.fps = val().parse().expect("帧率"),
            "--bitrate" => a.options.bitrate_kbps = val().parse().expect("码率"),
            "--max-short" => a.options.max_short = val().parse().expect("短边"),
            "--no-audio" => a.options.audio = false,
            "--draw-cursor" => a.options.draw_cursor = true,
            "--keyframe" => a.keyframe = true,
            "--relay-only" => a.options.route = RoutePolicy::RelayOnly,
            "--host-info" => a.host_info = Some(PathBuf::from(val())),
            "--repeat" => a.repeat = val().parse().expect("次数"),
            "--gap" => a.gap = val().parse().expect("秒数"),
            "--watch" => a.watch = val().parse().expect("秒数"),
            "--ctl" => a.ctl = Some(val()),
            "--ctl-only" => a.ctl_only = true,
            "--print-identity" => a.print_identity = true,
            "--enroll" => a.enroll = Some(val()),
            "--port" => a.port = val().parse().expect("端口"),
            other => panic!("不认识的参数 {other}"),
        }
    }
    a
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("没设环境变量 {name}"))
}

/// 写机密文件（权限 600）
fn write_secret(path: &Path, text: &str) {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .expect("写不了状态文件");
    f.write_all(text.as_bytes()).unwrap();
}

fn read(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tokio::main]
async fn main() {
    let a = args();
    let t0 = Instant::now();
    let say = |t: String| println!("[{:6.2}s] {t}", t0.elapsed().as_secs_f32());

    // 本机身份
    let identity = match &a.state {
        Some(dir) => {
            std::fs::create_dir_all(dir).unwrap();
            let path = dir.join("identity.key");
            match read(&path) {
                Some(hex) => {
                    say("用保存的本机身份".into());
                    Identity::from_private_hex(&hex).expect("身份文件坏了")
                }
                None => {
                    let id = Identity::generate();
                    write_secret(&path, &id.private_hex());
                    say("生成了新的本机身份并保存".into());
                    id
                }
            }
        }
        None => Identity::generate(),
    };
    if a.print_identity {
        println!("{}", identity.public_hex());
        return;
    }
    // 先用 Windows 账户登记：拿到的端口、指纹、公钥当作 host-info
    let enrolled = match &a.enroll {
        Some(user) => {
            let mut pw = String::new();
            std::io::stdin().read_line(&mut pw).expect("读不了标准输入");
            let pw = pw.trim_end_matches(['\r', '\n']).to_string();
            let host = env("EVERSHELL_HOST");
            let req = airhand_ctl::EnrollRequest {
                host: &host,
                port: a.port,
                username: user,
                domain: None,
                password: &pw,
                identity: &identity,
                device_name: "EverShell probe",
                timeout: Duration::from_secs(30),
            };
            let began = Instant::now();
            let r = airhand_ctl::enroll(&req).await;
            drop(pw);
            match r {
                Ok(e) => {
                    say(format!(
                        "登记成功，用 {:.0} 毫秒（被控端程序 {}，airhand {}）",
                        began.elapsed().as_secs_f64() * 1000.0,
                        e.program_version,
                        e.airhand_version
                    ));
                    // 存一份 host-info.txt，之后不带密码再连（--host-info）用
                    if let Some(dir) = &a.state {
                        let _ = std::fs::write(
                            dir.join("host-info.txt"),
                            format!(
                                "port={}\nfingerprint={}\nhost_key={}\n",
                                e.address.port(),
                                e.relay_fingerprint,
                                e.host_key
                            ),
                        );
                    }
                    Some((
                        e.address.port().to_string(),
                        e.relay_fingerprint,
                        e.host_key,
                        e.code,
                    ))
                }
                Err(e) => {
                    say(format!("登记失败：{e}（{e:?}）"));
                    return;
                }
            }
        }
        None => None,
    };
    // 我们自己的被控端：地址 + host-info.txt 里的端口、指纹、公钥，固定控制码
    let ours = enrolled
        .as_ref()
        .map(|(p, f, k, _)| (p.clone(), f.clone(), k.clone()))
        .or_else(|| {
            a.host_info.as_deref().map(|p| {
                let text = std::fs::read_to_string(p).expect("读不了 host-info 文件");
                let field = |k: &str| {
                    text.lines()
                        .find_map(|l| l.strip_prefix(&format!("{k}=")))
                        .map(|v| v.trim().to_string())
                        .unwrap_or_else(|| panic!("host-info 文件里没有 {k}"))
                };
                (field("port"), field("fingerprint"), field("host_key"))
            })
        });
    let Some((port, fp, host_key)) = &ours else {
        panic!("要给 --host-info 或 --enroll");
    };
    let relay = RelayConfig {
        address: format!("{}:{port}", env("EVERSHELL_HOST")),
        fingerprint: fp.clone(),
        name: "EverShell probe".into(),
    };
    if a.ctl_only {
        let Some(script) = &a.ctl else {
            panic!("--ctl-only 要和 --ctl 一起用");
        };
        let addr: std::net::SocketAddr =
            tokio::net::lookup_host(format!("{}:{port}", env("EVERSHELL_HOST")))
                .await
                .expect("解析不了地址")
                .next()
                .expect("没有地址");
        run_ctl(addr, fp, host_key, &identity, script, t0).await;
        return;
    }
    let controller =
        Controller::start(&relay, &identity, tokio::runtime::Handle::current()).expect("配置");
    let began = Instant::now();
    if let Err(e) = controller.wait_connected(Duration::from_secs(15)).await {
        say(format!("连不上内嵌中继：{e}"));
        return;
    }
    say(format!(
        "内嵌中继连上，用 {:.0} 毫秒",
        began.elapsed().as_secs_f64() * 1000.0
    ));

    let code = match (&enrolled, std::env::var("AIRHAND_CODE")) {
        (Some(e), _) => e.3.clone(),
        (None, Ok(c)) => c,
        (None, Err(_)) => "271828".into(),
    };
    let target = Target {
        code,
        host_key: Some(host_key.clone()),
        pairing: None,
        resume: None,
    };
    say("连被控端（只认登记时拿到的公钥）".into());
    let began = Instant::now();
    let result = controller.connect(&target, &a.options).await;
    let took = began.elapsed();
    if let Err(Error::Problem(Problem::PairingRequired)) = &result {
        say(format!(
            "被控端不认识本机（用 {:.0} 毫秒得到回答）：本机身份没登记过，或授权已被撤销",
            took.as_secs_f64() * 1000.0
        ));
        return;
    }
    let mut session = match result {
        Ok(s) => s,
        Err(e) => {
            say(format!("连接失败：{e}"));
            return;
        }
    };
    say(format!(
        "会话建立：握手 {:.0} 毫秒，对方 {}，安全码已得到",
        took.as_secs_f64() * 1000.0,
        session.info().host_os
    ));
    if a.keyframe {
        session.request_keyframe(0);
        say("要了一个关键帧".into());
    }
    if let Some(script) = &a.ctl {
        let addr: std::net::SocketAddr =
            tokio::net::lookup_host(format!("{}:{port}", env("EVERSHELL_HOST")))
                .await
                .expect("解析不了地址")
                .next()
                .expect("没有地址");
        let script = script.clone();
        let (fp, host_key) = (fp.clone(), host_key.clone());
        let id = Identity::from_private_hex(&identity.private_hex()).expect("身份");
        let t0c = t0;
        let ctl =
            tokio::spawn(async move { run_ctl(addr, &fp, &host_key, &id, &script, t0c).await });
        let mut last: Option<(u16, u16)> = None;
        tokio::pin!(ctl);
        loop {
            tokio::select! {
                _ = &mut ctl => break,
                e = session.recv() => match e {
                    Some(Event::Video(v)) => {
                        session.ack(v.stream, v.seq);
                        if last != Some((v.width, v.height)) {
                            last = Some((v.width, v.height));
                            say(format!("画面 {}×{}", v.width, v.height));
                        }
                    }
                    Some(Event::Closed { reason, retry }) => {
                        say(format!("会话断开：{reason}（可重连 {retry}）"));
                        let _ = (&mut ctl).await;
                        break;
                    }
                    Some(_) => {}
                    None => {
                        say("会话结束".into());
                        let _ = (&mut ctl).await;
                        break;
                    }
                }
            }
        }
        session.disconnect();
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(session);
        drop(controller);
        return;
    }
    if a.watch > 0 {
        let deadline = Instant::now() + Duration::from_secs(a.watch);
        let mut frames = 0u64;
        while Instant::now() < deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, session.recv()).await {
                Err(_) => break,
                Ok(Some(Event::Video(v))) => {
                    session.ack(v.stream, v.seq);
                    frames += 1;
                }
                Ok(Some(Event::Closed { reason, retry })) => {
                    say(format!(
                        "会话断开：{reason}（可重连 {retry}），之前收到 {frames} 帧"
                    ));
                    if !retry {
                        break;
                    }
                    let lost = Instant::now();
                    match controller
                        .connect_when_online(&target, &a.options, Duration::from_secs(90))
                        .await
                    {
                        Ok(s) => {
                            session = s;
                            say(format!(
                                "重新连上，用 {:.0} 毫秒",
                                lost.elapsed().as_secs_f64() * 1000.0
                            ));
                            loop {
                                match tokio::time::timeout(Duration::from_secs(30), session.recv())
                                    .await
                                {
                                    Ok(Some(Event::Video(v))) => {
                                        session.ack(v.stream, v.seq);
                                        say(format!(
                                            "重连后的第一帧：从断开算 {:.0} 毫秒",
                                            lost.elapsed().as_secs_f64() * 1000.0
                                        ));
                                        break;
                                    }
                                    Ok(Some(_)) => {}
                                    _ => {
                                        say("重连后 30 秒内没有画面".into());
                                        break;
                                    }
                                }
                            }
                            frames = 0;
                        }
                        Err(e) => {
                            say(format!("重连失败：{e}"));
                            break;
                        }
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => {
                    say(format!("会话结束（事件流关闭），之前收到 {frames} 帧"));
                    break;
                }
            }
        }
        session.disconnect();
        drop(session);
        drop(controller);
        return;
    }
    let report = run(&mut session, Duration::from_secs(a.seconds), a.wiggle).await;
    report.print(a.seconds);

    // 断开，等会话收尾
    let began = Instant::now();
    session.disconnect();
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(e) = session.recv().await {
            if let Event::Closed { reason, retry } = e {
                println!("  断开时的事件：{reason}（可重连 {retry}）");
            }
        }
    })
    .await
    .is_ok();
    say(format!(
        "{}（{:.0} 毫秒）",
        if ended {
            "已断开，会话正常结束"
        } else {
            "断开后 5 秒会话仍未结束"
        },
        began.elapsed().as_secs_f64() * 1000.0
    ));
    drop(session);

    // 断开后马上再连：每次只等第一帧
    for i in 1..=a.repeat {
        if a.gap > 0 {
            tokio::time::sleep(Duration::from_secs(a.gap)).await;
        }
        let began = Instant::now();
        let mut s = match controller.connect(&target, &a.options).await {
            Ok(s) => s,
            Err(e) => {
                say(format!("重连第 {i} 次失败：{e}"));
                continue;
            }
        };
        let handshake = began.elapsed();
        let first = tokio::time::timeout(Duration::from_secs(30), async {
            let mut phase = 0.0f32;
            let mut tick = tokio::time::interval(Duration::from_millis(16));
            loop {
                tokio::select! {
                    _ = tick.tick(), if a.wiggle => {
                        phase += 0.12;
                        s.input(vec![Input::MouseMove { x: 0.5 + 0.03 * phase.cos(), y: 0.5 + 0.03 * phase.sin(), stream: 0 }]);
                    }
                    e = s.recv() => match e {
                        Some(Event::Video(v)) => {
                            s.ack(v.stream, v.seq);
                            return Some((v.width, v.height, v.key));
                        }
                        Some(_) => {}
                        None => return None,
                    }
                }
            }
        })
        .await;
        match first {
            Ok(Some((w, h, key))) => say(format!(
                "重连第 {i} 次：握手 {:.0} 毫秒，第一帧在开始连接后 {:.0} 毫秒（{w}×{h}，关键帧 {key}）",
                handshake.as_secs_f64() * 1000.0,
                began.elapsed().as_secs_f64() * 1000.0
            )),
            Ok(None) => say(format!("重连第 {i} 次：会话在第一帧之前结束")),
            Err(_) => say(format!(
                "重连第 {i} 次：握手 {:.0} 毫秒，30 秒内没有第一帧",
                handshake.as_secs_f64() * 1000.0
            )),
        }
        s.disconnect();
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            while s.recv().await.is_some() {}
        })
        .await;
    }
    drop(controller);
}

#[derive(Default)]
struct Report {
    hello: Option<String>,
    encoders: Vec<String>,
    frames: u64,
    keyframes: u64,
    bytes: u64,
    sizes: std::collections::BTreeSet<(u16, u16)>,
    codecs: std::collections::BTreeSet<String>,
    /// 帧到达的间隔
    arrival: Distribution,
    /// 采集时间的间隔（对方的时钟）
    capture: Distribution,
    /// 到达时刻减采集时刻，减去其中最小的：排队、网络抖动带来的额外延迟
    transit: Vec<f64>,
    seq_gaps: u64,
    /// 头里带参考帧扩展的帧（头长 30，不是 24）
    with_reference: u64,
    first_frame_ms: Option<f64>,
    cursors: u64,
    cursor_shapes: u64,
    audio: u64,
    audio_bytes: u64,
    rtt: Distribution,
    kbps: Distribution,
    fps: Vec<f32>,
    stall_max: f32,
    direct: Vec<bool>,
    route: String,
    relay_ms: Option<f32>,
    direct_ms: Option<f32>,
    notices: Vec<String>,
    other: std::collections::BTreeMap<&'static str, u32>,
    closed: Option<String>,
    rejected: u64,
}

async fn run(session: &mut Session, length: Duration, wiggle: bool) -> Report {
    let mut r = Report::default();
    let start = Instant::now();
    let deadline = tokio::time::Instant::now() + length;
    let mut tick = tokio::time::interval(Duration::from_millis(16));
    let mut last_arrival: Option<Instant> = None;
    let mut last_capture: Option<u64> = None;
    let mut last_seq: Option<u32> = None;
    let mut phase = 0.0f32;
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break,
            _ = tick.tick(), if wiggle => {
                phase += 0.12;
                session.input(vec![Input::MouseMove { x: 0.5 + 0.03 * phase.cos(), y: 0.5 + 0.03 * phase.sin(), stream: 0 }]);
            }
            e = session.recv() => {
                let Some(e) = e else { r.closed.get_or_insert_with(|| "会话结束".into()); break };
                match e {
                    Event::Video(v) => {
                        let now = Instant::now();
                        // 收到就确认（越早越好，对方的码率控制按它算）
                        session.ack(v.stream, v.seq);
                        r.frames += 1;
                        r.keyframes += u64::from(v.key);
                        r.with_reference += u64::from(v.reference.is_some());
                        r.bytes += v.bitstream().len() as u64;
                        r.sizes.insert((v.width, v.height));
                        r.codecs.insert(v.codec.to_string());
                        r.first_frame_ms.get_or_insert(start.elapsed().as_secs_f64() * 1000.0);
                        if let Some(t) = last_arrival { r.arrival.push(now - t); }
                        if let Some(c) = last_capture { r.capture.push_ms(v.capture_us.saturating_sub(c) as f64 / 1000.0); }
                        if let Some(s) = last_seq && v.seq.wrapping_sub(s) != 1 { r.seq_gaps += 1; }
                        r.transit.push(now.duration_since(start).as_secs_f64() * 1000.0 - v.capture_us as f64 / 1000.0);
                        last_arrival = Some(now);
                        last_capture = Some(v.capture_us);
                        last_seq = Some(v.seq);
                    }
                    Event::Cursor(c) => {
                        r.cursors += 1;
                        r.cursor_shapes += u64::from(matches!(c.shape, CursorShape::New { .. }));
                    }
                    Event::Audio(p) => {
                        r.audio += 1;
                        r.audio_bytes += p.opus.len() as u64;
                    }
                    Event::Hello { os, version, displays, current, codecs } => {
                        let d: Vec<String> = displays.iter().map(|d| format!("#{} {}×{}{}", d.index, d.width, d.height, if d.primary { " 主" } else { "" })).collect();
                        r.hello = Some(format!("系统 {os}，版本 {version}，显示器 [{}]，看第 {current} 个，支持 {:?}", d.join("，"), codecs));
                    }
                    Event::Encoder { stream, codec, name, hardware, width, height } => {
                        r.encoders.push(format!("第 {stream} 路 {codec} {width}×{height} {}（{name}）", if hardware { "硬件" } else { "软件" }));
                    }
                    Event::Stats(s) => {
                        if let Some(rtt) = s.rtt_ms { r.rtt.push_ms(rtt as f64); }
                        if s.frames > 0 { r.kbps.push_ms(s.kbps as f64); r.fps.push(s.fps); }
                        r.stall_max = r.stall_max.max(s.stall_pct);
                        r.direct.push(s.direct);
                        r.route = s.route;
                        r.relay_ms = s.relay_ms.or(r.relay_ms);
                        r.direct_ms = s.direct_ms.or(r.direct_ms);
                    }
                    Event::Displays { .. } => *r.other.entry("displays").or_default() += 1,
                    Event::Notice(n) => r.notices.push(n),
                    Event::Closed { reason, retry } => { r.closed = Some(format!("{reason}（可重连 {retry}）")); }
                    Event::Clipboard(_) => *r.other.entry("clipboard").or_default() += 1,
                    Event::ClipboardImage(_) => *r.other.entry("clipboardImage").or_default() += 1,
                    Event::Other(name) => *r.other.entry(name).or_default() += 1,
                    Event::ClipboardFileError { .. } => {
                        *r.other.entry("clipboardFileError").or_default() += 1
                    }
                }
            }
        }
    }
    r.rejected = session.rejected();
    r
}

impl Report {
    fn print(&self, seconds: u64) {
        println!("—— 结果（{seconds} 秒）——");
        println!(
            "  对方：{}",
            self.hello.as_deref().unwrap_or("（没收到 Hello）")
        );
        for e in &self.encoders {
            println!("  编码器：{e}");
        }
        println!(
            "  画面：{} 帧（关键帧 {}），{:.2} MB，平均 {:.1} 帧/秒，分辨率 {:?}，编码 {:?}，第一帧在会话开始后 {:.0} 毫秒",
            self.frames,
            self.keyframes,
            self.bytes as f64 / 1e6,
            self.frames as f64 / seconds as f64,
            self.sizes,
            self.codecs,
            self.first_frame_ms.unwrap_or(f64::NAN)
        );
        println!("  到达间隔（毫秒）：{}", self.arrival.summary());
        println!("  采集间隔（毫秒）：{}", self.capture.summary());
        let min = self.transit.iter().copied().fold(f64::INFINITY, f64::min);
        let mut extra = Distribution::default();
        for t in &self.transit {
            extra.push_ms(t - min);
        }
        println!(
            "  到达比最快那一帧多晚（排队和抖动）（毫秒）：{}",
            extra.summary()
        );
        println!(
            "  帧序号跳号 {} 次，不合格丢掉 {} 个，带参考帧扩展（头长不是 24）的 {} 帧",
            self.seq_gaps, self.rejected, self.with_reference
        );
        println!(
            "  光标包 {}（新形状 {}），声音包 {}（{:.1} KB）",
            self.cursors,
            self.cursor_shapes,
            self.audio,
            self.audio_bytes as f64 / 1e3
        );
        println!("  往返时延（毫秒）：{}", self.rtt.summary());
        println!("  码率（kbps，每秒一次）：{}", self.kbps.summary());
        println!(
            "  airhand 统计的帧率（每秒一次）：{:?}",
            self.fps
                .iter()
                .map(|f| f.round() as i32)
                .collect::<Vec<_>>()
        );
        println!("  受丢包影响的帧最多占 {:.1}%", self.stall_max);
        let direct = self.direct.iter().filter(|d| **d).count();
        println!(
            "  路线：{} 次统计里 {} 次走直连；直连状态 {}，经中继往返 {:?} 毫秒，直连往返 {:?} 毫秒",
            self.direct.len(),
            direct,
            self.route,
            self.relay_ms,
            self.direct_ms
        );
        if !self.notices.is_empty() {
            println!("  提示：{:?}", self.notices);
        }
        if !self.other.is_empty() {
            println!("  其他事件：{:?}", self.other);
        }
        if let Some(c) = &self.closed {
            println!("  会话中途结束：{c}");
        }
    }
}

/// 经控制通道按顺序做 `script` 里的事
async fn run_ctl(
    addr: std::net::SocketAddr,
    fp: &str,
    host_key: &str,
    id: &Identity,
    script: &str,
    t0: Instant,
) {
    use airhand_ctl::control::{ControlClient, Request, Response};
    let say = |t: String| println!("[{:6.2}s] 控制通道：{t}", t0.elapsed().as_secs_f32());
    let began = Instant::now();
    let mut c = match ControlClient::connect(addr, fp, host_key, id).await {
        Ok(c) => c,
        Err(e) => {
            say(format!("连不上：{e}（{e:?}）"));
            return;
        }
    };
    say(format!(
        "已连上并鉴权，用 {:.0} 毫秒",
        began.elapsed().as_secs_f64() * 1000.0
    ));
    let mut primary: Option<String> = None;
    for step in script.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        let (cmd, arg) = step.split_once('=').unwrap_or((step, ""));
        if cmd == "sleep" {
            tokio::time::sleep(Duration::from_secs_f64(arg.parse().unwrap_or(1.0))).await;
            continue;
        }
        if primary.is_none()
            && matches!(cmd, "mode" | "scale")
            && let Ok(Response::Displays(d)) =
                c.call(&Request::Displays, Duration::from_secs(10)).await
        {
            primary = d
                .iter()
                .find(|d| d.primary)
                .or(d.first())
                .map(|d| d.id.clone());
        }
        let display = primary.clone().unwrap_or_default();
        let req = match cmd {
            "status" => Request::Status,
            "displays" => Request::Displays,
            "restore" => Request::Restore,
            "revoke-self" => Request::RevokeSelf,
            "mode" => {
                let (w, h) = arg.split_once('x').expect("mode=宽x高");
                Request::SetMode {
                    display,
                    width: w.parse().unwrap(),
                    height: h.parse().unwrap(),
                }
            }
            "scale" => Request::SetScale {
                display,
                percent: arg.parse().unwrap(),
            },
            other => panic!("不认识的步骤 {other}"),
        };
        let began = Instant::now();
        match c.call(&req, Duration::from_secs(20)).await {
            Ok(Response::Displays(ds)) => {
                for d in ds {
                    say(format!(
                        "显示器「{}」{} {}×{}@{}，缩放 {:?}，可选模式 {} 个（前几个 {:?}），{}",
                        d.name,
                        if d.primary { "主" } else { "" },
                        d.current.width,
                        d.current.height,
                        d.current.hz,
                        d.scale
                            .as_ref()
                            .map(|s| (s.current, s.recommended, s.options.clone())),
                        d.modes.len(),
                        d.modes
                            .iter()
                            .take(4)
                            .map(|m| format!("{}×{}@{}", m.width, m.height, m.hz))
                            .collect::<Vec<_>>(),
                        if d.changed {
                            "是我们改过的"
                        } else {
                            "原样"
                        }
                    ));
                }
            }
            Ok(r) => say(format!(
                "{step} → {r:?}（{:.0} 毫秒）",
                began.elapsed().as_secs_f64() * 1000.0
            )),
            Err(e) => {
                say(format!("{step} 失败：{e}（{e:?}）"));
                break;
            }
        }
    }
    c.close().await;
}
