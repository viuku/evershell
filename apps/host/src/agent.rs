//! `--agent`：服务在当前控制台会话里以系统身份启动的会话进程（见 service.rs）。采集、编码、注入、声音、剪贴板都在这里。
//!
//! 标准输入、标准输出是服务给的两条匿名管道（见 ipc.rs）：先读一条 `Hello`（凭据、身份私钥、已配对的公钥），
//! 然后连本机回环上的内嵌中继（`127.0.0.1:端口`）跑会话循环；之后服务推来的列表变化和撤销马上生效，撤销时
//! 立刻结束那把公钥正在进行的会话。标准输入读到结束（服务停了或者崩溃了）就退出，不会留下没人管的会话进程。
//! 运行状态每秒看一次，有变化就报给服务。
//!
//! **同时只有一个**靠服务保证：它只起一个，换会话时先停旧的再起新的。没有服务给的管道就直接退出（手动运行 `--agent`）。不用
//! 命名的互斥体：`Global\` 下的名字普通用户也能建，占住了会话进程就永远起不来，接到屏幕上的桌面也就没有人锁
//! （2026-12-23 安全评审）。

use std::collections::HashSet;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use airhand_link::secure::{Identity, unhex32};
use airhand_proto::signal::Reclaim;
use hp_host::{EndLock, PairedEntry, PairedGate, PairedStore, Sessions, StoreError};
use tracing::{error, info, warn};
use zeroize::Zeroizing;

use crate::common;
use crate::ipc::{self, FromAgent, ToAgent};
use crate::shim::gate::DesktopGate;
use crate::stats::{AgentStats, StatsLayer};

/// 服务给的已配对公钥（只在内存里；会话进程不登记、不写文件）
#[derive(Default)]
struct KeyList(RwLock<HashSet<[u8; 32]>>);

impl PairedStore for KeyList {
    fn list(&self) -> Vec<PairedEntry> {
        self.0
            .read()
            .unwrap()
            .iter()
            .map(|k| PairedEntry {
                key: *k,
                device: "-".into(),
                account: String::new(),
                sid: None,
                enrolled_at: 0,
            })
            .collect()
    }
    fn contains(&self, key: &[u8; 32]) -> bool {
        self.0.read().unwrap().contains(key)
    }
    fn add(&self, _entry: PairedEntry) -> Result<(), StoreError> {
        Err(StoreError::Format("会话进程不登记".into()))
    }
    fn remove(&self, key: &[u8; 32]) -> Result<bool, StoreError> {
        Ok(self.0.write().unwrap().remove(key))
    }
    fn limit(&self) -> usize {
        hp_host::paired::DEFAULT_LIMIT
    }
}

fn keys(list: &[String]) -> HashSet<[u8; 32]> {
    list.iter().filter_map(|k| unhex32(k)).collect()
}

pub fn main() -> i32 {
    if !crate::pipesec::std_pipes() {
        eprintln!("--agent 只能由 EverShell 的服务启动");
        return 2;
    }
    let dir = match crate::secure::state_dir() {
        Ok(d) => d,
        Err(_) => return 1,
    };
    let stats: crate::stats::Shared = Arc::default();
    if crate::logging::init(&dir.join("logs"), "agent.log", false, Some(StatsLayer(stats.clone()))).is_err() {
        return 1;
    }
    // 上游代码据此把剪贴板里的文件交给图标程序读写（见 shim/winsvc.rs）。要在被控端代码开始干活之前
    crate::winsvc::mark_agent();
    let session = current_session();
    info!(version = hp_host::PROGRAM_VERSION, session, "会话进程启动");
    // 标准输出是给服务回报状态的管道：拿到手以后把进程的标准输出换成空的，别处（例如上游代码里的 println!）
    // 写的东西不会混进管道
    let mut to_service = match take_stdout() {
        Some(f) => f,
        None => {
            error!("没有给服务回报的管道");
            return 1;
        }
    };

    // 第一条消息：开工要的全部东西
    let mut stdin = std::io::stdin().lock();
    let hello: ToAgent = match ipc::read_frame(&mut stdin) {
        Ok(h) => h,
        Err(e) => {
            error!("读不到服务给的启动信息：{e}");
            return 1;
        }
    };
    drop(stdin);
    let ToAgent::Hello {
        port,
        fingerprint,
        credential_code,
        credential_secret,
        identity,
        paired,
        device_actions,
        unattended,
    } = hello
    else {
        error!("服务给的第一条消息不对");
        return 1;
    };
    let identity = Zeroizing::new(identity);
    let Some(private) = unhex32(&identity).map(Zeroizing::new) else {
        error!("服务给的身份私钥格式不对");
        return 1;
    };
    drop(identity);
    let secret = match hex16(&credential_secret) {
        Some(s) => s,
        None => {
            error!("服务给的登记凭据格式不对");
            return 1;
        }
    };
    crate::shim::config::set_device_actions(&device_actions);

    common::prepare_capture();
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            error!("无法创建异步运行时：{e}");
            return 1;
        }
    };
    let list = Arc::new(KeyList(RwLock::new(keys(&paired))));
    let gate = Arc::new(PairedGate::new(Identity::from_private(*private), list.clone() as Arc<dyn PairedStore>));
    drop(private);
    let sessions = Arc::new(Sessions::default());
    // 断开时锁屏：设置由主控端经控制通道给，只在内存里；`config.json` 不放行锁屏时不接受
    let ending = Arc::new(EndLock::new(
        crate::shim::config::device_action_allowed("lock"),
        Box::new(crate::lockscreen::lock),
    ));
    ending.unattended(unattended);
    let desktop = DesktopGate::new(gate.clone(), sessions.clone(), ending.clone());
    // 显示设置的临时修改（控制通道），上次没还原的这里补还原（要在输入桌面上做）
    crate::host::desktop::follow();
    let displays = Arc::new(crate::display::Displays::open(dir.join("display-restore.json")));

    // 服务的推送：另一个线程阻塞地读标准输入，读到结束就让整个进程退出
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ToAgent>();
    std::thread::Builder::new()
        .name("evershell-agent-ipc".into())
        .spawn(move || {
            let mut stdin = std::io::stdin().lock();
            while let Ok(m) = ipc::read_frame::<ToAgent>(&mut stdin) {
                if tx.send(m).is_err() {
                    break;
                }
            }
        })
        .ok();

    // 剪贴板文件的管道：等本会话里的图标程序连上来（见 clippipe）
    rt.spawn(crate::clippipe::agent::serve());

    let at_end = ending.clone();
    let code = rt.block_on(async move {
        let link = match common::link_config(port, &fingerprint) {
            Ok(l) => l,
            Err(e) => {
                error!("连接设置不正确：{e:#}");
                return 1;
            }
        };
        let reclaim = Reclaim {
            code: credential_code,
            secret,
        };
        let host = common::session_loop(link, reclaim, desktop, sessions.clone());
        tokio::pin!(host);
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut sent: Option<AgentStats> = None;
        let (reply_tx, mut replies) = tokio::sync::mpsc::unbounded_channel::<(u64, hp_control::Response)>();
        let mut idle_since: Option<std::time::Instant> = None;
        loop {
            tokio::select! {
                () = &mut host => return 0,
                m = rx.recv() => match m {
                    None => {
                        info!("服务已经停止，会话进程退出");
                        return 0;
                    }
                    Some(ToAgent::Paired(list_now)) => {
                        let now = keys(&list_now);
                        let removed: Vec<[u8; 32]> = {
                            let mut cur = list.0.write().unwrap();
                            let gone = cur.difference(&now).copied().collect();
                            *cur = now;
                            gone
                        };
                        gate.notify();
                        for k in removed {
                            let n = sessions.revoke(&k);
                            info!(key = %common::short(&k), sessions = n, "已配对列表里少了一台主控端");
                        }
                    }
                    Some(ToAgent::Revoke(k)) => {
                        if let Some(k) = unhex32(&k) {
                            // 先改列表（之后的握手被拒），再结束已经在进行的会话（见 hp-host 的 Sessions）
                            let _ = list.remove(&k);
                            gate.notify();
                            let n = sessions.revoke(&k);
                            warn!(key = %common::short(&k), sessions = n, "撤销了一台主控端的配对");
                        }
                    }
                    Some(ToAgent::KickAll) => {
                        let n = sessions.kick_all();
                        warn!(sessions = n, "电脑前的人要求断开，结束所有会话");
                    }
                    Some(ToAgent::NobodyCame) => {
                        if !ending.nobody_came() {
                            info!("接管后无人连上：有主控端连着，或者已经有了着落，不锁");
                        }
                    }
                    Some(ToAgent::StopWaiting) => ending.unattended(false),
                    Some(ToAgent::Display { id, key, conn, request }) => {
                        // 「要走了」要等到锁屏有结果才回答，放到能阻塞的线程上；锁不锁的设置马上能答
                        if let (Some(k), hp_control::Request::Leaving) = (unhex32(&key), &request) {
                            let (ending, tx) = (ending.clone(), reply_tx.clone());
                            tokio::task::spawn_blocking(move || {
                                if let Some(resp) = ending.request(&k, conn, &request) {
                                    let _ = tx.send((id, resp));
                                }
                            });
                            continue;
                        }
                        if let Some(resp) = unhex32(&key)
                            .and_then(|k| ending.request(&k, conn, &request))
                        {
                            let _ = reply_tx.send((id, resp));
                            continue;
                        }
                        let (displays, sessions, tx) = (displays.clone(), sessions.clone(), reply_tx.clone());
                        tokio::task::spawn_blocking(move || {
                            let resp = display_request(&displays, &sessions, &key, request);
                            let _ = tx.send((id, resp));
                        });
                    }
                    Some(ToAgent::Hello { .. }) => warn!("服务又发了一次启动信息，忽略"),
                },
                Some((id, response)) = replies.recv() => {
                    if ipc::write_frame(&mut to_service, &FromAgent::DisplayReply { id, response }).is_err() {
                        info!("服务已经停止，会话进程退出");
                        return 0;
                    }
                }
                _ = tick.tick() => {
                    // 异常断开的主控端等满了还没回来：锁屏
                    ending.tick(std::time::Instant::now());
                    // 最后一个会话结束几秒后，把临时改过的显示设置还原
                    if sessions.is_empty() && displays.has_changes() {
                        let since = *idle_since.get_or_insert_with(std::time::Instant::now);
                        if since.elapsed() >= crate::display::RESTORE_DELAY {
                            idle_since = None;
                            let d = displays.clone();
                            tokio::task::spawn_blocking(move || {
                                crate::host::desktop::follow();
                                d.restore();
                            });
                        }
                    } else {
                        idle_since = None;
                    }
                    let mut now = stats.lock().map(|s| s.clone()).unwrap_or_default();
                    now.attended = ending.attended();
                    now.settled = ending.settled();
                    now.sessions = sessions.len() as u32;
                    now.active = sessions.active_keys().iter().map(|k| airhand_link::secure::hex(k)).collect();
                    if sent.as_ref() != Some(&now) {
                        if ipc::write_frame(&mut to_service, &FromAgent::Status(now.clone())).is_err() {
                            info!("服务已经停止，会话进程退出");
                            return 0;
                        }
                        sent = Some(now);
                    }
                }
            }
        }
    });
    // 服务停了：还连着的、在等重连的、桌面接过来还没有着落的，之后没有人替它们锁屏了，现在就锁
    at_end.stopping();
    rt.shutdown_timeout(Duration::from_secs(3));
    code
}

/// 控制通道转来的显示设置请求。改动只在这把公钥的会话正在进行时接受
fn display_request(
    displays: &crate::display::Displays,
    sessions: &Sessions,
    key: &str,
    request: hp_control::Request,
) -> hp_control::Response {
    use hp_control::{Request, Response, codes};
    crate::host::desktop::follow();
    let active = unhex32(key).is_some_and(|k| sessions.has_key(&k));
    let done = |r: Result<(), (&'static str, String)>| match r {
        Ok(()) => Response::Done,
        Err((code, msg)) => Response::error(code, msg),
    };
    match request {
        Request::Displays => Response::Displays(displays.list()),
        Request::SetMode { .. } | Request::SetScale { .. } | Request::Restore if !active => {
            Response::error(codes::NO_SESSION, "这台设备没有正在进行的会话")
        }
        Request::SetMode { display, width, height } => done(displays.set_mode(&display, width, height)),
        Request::SetScale { display, percent } => done(displays.set_scale(&display, percent)),
        Request::Restore => {
            displays.restore();
            Response::Done
        }
        _ => Response::error(codes::UNAVAILABLE, "会话进程不处理这个请求"),
    }
}

fn take_stdout() -> Option<std::fs::File> {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE, SetStdHandle};
    unsafe {
        let h = GetStdHandle(STD_OUTPUT_HANDLE).ok()?;
        if h.is_invalid() || h.0.is_null() {
            return None;
        }
        // 没有标准输出时 Rust 的 println! 什么也不做（不会出错）
        let _ = SetStdHandle(STD_OUTPUT_HANDLE, HANDLE::default());
        Some(std::fs::File::from_raw_handle(h.0))
    }
}

fn hex16(s: &str) -> Option<[u8; 16]> {
    if s.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

pub fn current_session() -> u32 {
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows::Win32::System::Threading::GetCurrentProcessId;
    let mut s = u32::MAX;
    unsafe {
        let _ = ProcessIdToSessionId(GetCurrentProcessId(), &mut s);
    }
    s
}

