//! 断开时锁屏、接管后没有人连上时锁屏里真正锁的那一下。什么时候锁由 hp-host 的 `EndLock`、`Guard` 决定（纯逻辑，有测试），这里只在会话进程里执行。
//!
//! 用上游的 `ending::lock_now`（`LockWorkStation`，再等锁屏界面出来）。它锁的是**调用的进程所在的会话**，只有
//! 交互桌面（`winsta0\default`）上的进程调才有用，所以必须在会话进程里调，不能在服务（会话 0）里调。会话进程由服务
//! 用 `CreateProcessAsUser` 起在控制台会话的 `winsta0\default` 上，令牌是系统身份、会话号改成了那个会话。
//!
//! 每次用新线程：新线程在进程启动时的桌面（`winsta0\default`）上；线程池里的线程可能被 `desktop::follow`
//! 换到过安全桌面上。

use std::sync::mpsc;
use std::time::Duration;

use hp_host::Why;
use tracing::{info, warn};

/// 会话进程要退出时最多等锁屏这么久（服务只给它 5 秒退出）
const STOP_WAIT: Duration = Duration::from_secs(1);
/// 主控端主动断开时最多等这么久：上游等锁屏界面最多 2 秒
const LEFT_WAIT: Duration = Duration::from_millis(2500);

/// 返回看到锁上了没有。只有主控端主动断开、会话进程要退出时等结果，别的不等，返回 false
pub fn lock(why: Why) -> bool {
    let (tx, rx) = mpsc::channel::<bool>();
    let started = std::thread::Builder::new()
        .name("evershell-lock".into())
        .spawn(move || {
            let _ = tx.send(run(why));
        });
    if let Err(e) = started {
        warn!("{}：无法创建线程：{e}", what(why));
        return false;
    }
    let wait = match why {
        Why::Stopping => STOP_WAIT,
        Why::Left => LEFT_WAIT,
        _ => return false,
    };
    rx.recv_timeout(wait).unwrap_or(false)
}

/// 日志里怎么称呼这一次
fn what(why: Why) -> &'static str {
    match why {
        Why::Unattended => "接管后无人连上",
        _ => "断开时锁屏",
    }
}

fn run(why: Why) -> bool {
    let what = what(why);
    // 会话已经不在这台电脑的屏幕上（被远程桌面接走、切换了用户）：Windows 自己已经锁上了屏幕。这时再锁，
    // 锁的是正在用远程桌面的那个人
    if !on_console() {
        info!(?why, "{what}：本会话已不在控制台上，不锁");
        return false;
    }
    let locked = crate::host::lock_screen::now();
    if locked {
        info!(?why, "{what}：已锁定");
    } else {
        // 停在登录界面、已经锁着、组策略禁止锁定时都是这样
        warn!(?why, "{what}：没有锁上，或者未能确认（没有人登录、已经锁定，或者系统不允许锁定）");
    }
    locked
}

fn on_console() -> bool {
    use windows::Win32::System::RemoteDesktop::WTSGetActiveConsoleSessionId;
    crate::agent::current_session() == unsafe { WTSGetActiveConsoleSessionId() }
}
