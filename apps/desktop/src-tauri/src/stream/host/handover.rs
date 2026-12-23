//! 从标准模式切到高性能时不用再输 Windows 密码（docs/specs/stream-handover.md）：把本机正连着的远程桌面会话交回那台电脑的
//! 屏幕。远程桌面和被控端那两头都是现成的，这里只管顺序：
//!
//! 取一次性口令 → 放进这条远程桌面连接的虚拟盘，等 Windows 接受 → 经临时的控制通道把同一个口令发给被控端
//! （[`RemoteControl::hand_over`]）→ 不管结果如何都把口令从盘上拿掉、关掉控制通道。
//!
//! - 没有接成的一律退回老流程（断开远程桌面、连高性能、使用者在登录界面输密码），原因只写进运行记录。
//! - 口令不进运行记录，也不交给界面。
//! - 虚拟盘同一时间只能给一件事用：正在经它安装、更新、卸载组件时直接退回，不去换它的文件（[`HostHub::claim_host_job`]）。
//!   取消过的安装会在盘上留着取消标记；这里清掉它没有关系，启动器读不到本次编号也按取消处理（host-setup.ps1）。

use std::time::{Duration, Instant};

use airhand_ctl::control::{HANDOVER_FILE, HandoverToken};
use tauri::{State, WebviewWindow};
use tokio::sync::mpsc;

use super::drive::{DriveHost, RdpDrive};
use super::installer::HostVia;
use super::remote::{HandOver, Natives, Refused, RemoteControl};
use super::{Credential, HostHub, JobCancel, main_only, relay_address};
use crate::rdp::{DriveUpdate, RdpManager};
use crate::stream::manager::StreamManager;

/// 等 Windows 接受虚拟盘最多多久。比安装组件时短：使用者在等着切换，对方禁用了驱动器重定向时可能一直没有回音
pub const DRIVE_WAIT: Duration = Duration::from_secs(5);

/// 口令离开这里就从盘上拿掉：做完、没做成、取消、整个 future 被丢掉都一样
struct Withdraw<'a, D: DriveHost>(&'a D);

impl<D: DriveHost> Drop for Withdraw<'_, D> {
    fn drop(&mut self) {
        self.0.park();
    }
}

/// 等 Windows 接受虚拟盘。没接受时返回原因（写进运行记录）
async fn accepted(updates: &mut mpsc::UnboundedReceiver<DriveUpdate>, wait: Duration) -> Result<(), &'static str> {
    let answer = async {
        loop {
            match updates.recv().await {
                Some(DriveUpdate::Accepted) => return Ok(()),
                Some(DriveUpdate::Rejected) => return Err("被拒绝"),
                Some(DriveUpdate::Unavailable) => return Err("没有虚拟盘通道"),
                Some(DriveUpdate::Progress { .. }) => {}
                None => return Err("远程桌面已断开"),
            }
        }
    };
    tokio::time::timeout(wait, answer).await.unwrap_or(Err("没有回音"))
}

/// 被控端的回答在运行记录里怎么写
fn outcome_text(r: HandOver) -> &'static str {
    match r {
        HandOver::Done => "已接管",
        HandOver::Unsupported => "不支持（旧版组件），退回",
        HandOver::Unreachable => "不通，退回",
        HandOver::Refused(why) => match why {
            Refused::NotFound => "拒绝（not-found），退回",
            Refused::Locked => "拒绝（locked），退回",
            Refused::Busy => "拒绝（busy），退回",
            Refused::Denied => "拒绝（denied），退回",
            Refused::Unavailable => "拒绝（unavailable），退回",
            Refused::RateLimited => "拒绝（rate-limited），退回",
            Refused::Other => "拒绝（未知的原因码），退回",
        },
    }
}

/// 交接一次，返回接成了没有。`tag` 是远程桌面的会话号，只用在运行记录里。`remote` 是临时的控制通道，回来时已经关掉
pub async fn hand_over<D: DriveHost>(drive: &D, remote: &RemoteControl, tag: &str, cancel: &JobCancel, drive_wait: Duration) -> bool {
    let started = Instant::now();
    log::info!("[{tag}] 交接远程桌面会话：开始交接");
    let done = tokio::select! {
        // 先看取消：已经取消的不把口令放上去
        biased;
        () = cancel.wait() => {
            log::info!("[{tag}] 交接远程桌面会话：已取消");
            false
        }
        done = attempt(drive, remote, tag, drive_wait) => done,
    };
    remote.close().await;
    log::info!("[{tag}] 交接远程桌面会话：结束，用时 {} 毫秒", started.elapsed().as_millis());
    done
}

async fn attempt<D: DriveHost>(drive: &D, remote: &RemoteControl, tag: &str, drive_wait: Duration) -> bool {
    let token = HandoverToken::generate();
    let (tx, mut updates) = mpsc::unbounded_channel();
    let _withdraw = Withdraw(drive);
    // 文件内容正好是口令，不带换行和 BOM：被控端按整个文件比对
    if let Err(e) = drive.begin(vec![(HANDOVER_FILE.into(), token.text().into_bytes())], Box::new(move |u| drop(tx.send(u)))) {
        log::info!("[{tag}] 交接远程桌面会话：口令无法放到虚拟盘，退回：{e}");
        return false;
    }
    log::info!("[{tag}] 交接远程桌面会话：口令已放到虚拟盘");
    if let Err(why) = accepted(&mut updates, drive_wait).await {
        log::info!("[{tag}] 交接远程桌面会话：对方未接受虚拟盘（{why}），退回");
        return false;
    }
    log::info!("[{tag}] 交接远程桌面会话：对方已接受虚拟盘，正在请求被控端");
    let result = remote.hand_over(&token).await;
    log::info!("[{tag}] 交接远程桌面会话：被控端：{}", outcome_text(result));
    result == HandOver::Done
}

/// 占住这条远程桌面的虚拟盘再交接；正被安装组件等操作占着时直接退回，盘上的东西不动
pub async fn hand_over_exclusive<D: DriveHost>(
    hub: &HostHub,
    drive: &D,
    remote: &RemoteControl,
    rdp_id: &str,
    cancel: &JobCancel,
    drive_wait: Duration,
) -> bool {
    let Some(_busy) = hub.claim_host_job(rdp_id) else {
        log::info!("[{rdp_id}] 交接远程桌面会话：虚拟盘正被安装组件等操作占用，退回");
        return false;
    };
    hand_over(drive, remote, rdp_id, cancel, drive_wait).await
}

/// 把 `via` 那条远程桌面的会话交回那台电脑的屏幕（界面的 `StreamPlatform.handOver`）。兑现 true 表示接成了；
/// 没接成兑现 false，原因只在运行记录里。`hand_over_id` 有值时可以用 [`stream_hand_over_cancel`] 取消（可能比请求先到）
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn stream_hand_over(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    rdp: State<'_, RdpManager>,
    outlets: State<'_, crate::outlet::Outlets<tauri::ipc::InvokeResponseBody>>,
    host: String,
    credential: String,
    via: HostVia,
    hand_over_id: Option<String>,
) -> Result<bool, String> {
    let hub = manager.host();
    // 界面收到报错也只是退回，原因写进运行记录
    let refuse = |why: String| {
        log::info!("交接远程桌面会话：无法开始，退回：{why}");
        why
    };
    // 先登记编号：取消已经先到的，这里就结束
    let Some((cancel, _job)) = hub.begin_job(hand_over_id) else {
        return Ok(false);
    };
    main_only(&window).map_err(refuse)?;
    let HostVia::Rdp { id } = via else {
        return Err(refuse("请先在标准模式下连接该计算机".into()));
    };
    // 只认这个窗口里的远程桌面：别的窗口的会话不能拿来放口令
    outlets.guard(&id, window.label()).map_err(|e| refuse(e.to_string()))?;
    let Some(cred) = Credential::parse(&credential) else {
        return Err(refuse("该连接没有高性能组件的授权".into()));
    };
    if relay_address(&host, cred.port).is_none() {
        return Err(refuse("地址不正确".into()));
    }
    // 高性能会话还没有连：控制通道临时建一个，用完就关
    let remote = RemoteControl::new(&host, &cred, String::new(), Natives::default());
    let drive = RdpDrive { manager: &rdp, id: id.clone() };
    Ok(hand_over_exclusive(hub, &drive, &remote, &id, &cancel, DRIVE_WAIT).await)
}

#[tauri::command]
pub fn stream_hand_over_cancel(manager: State<'_, StreamManager>, hand_over_id: String) {
    manager.host().cancel_job(&hand_over_id);
}
