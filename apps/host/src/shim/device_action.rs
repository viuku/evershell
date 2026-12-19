//! 替身：上游的 `host/device_action.rs`（已配对的控制端请求锁屏、重启、关机，上游一律照办）。
//!
//! 我们先收紧（第三步第 ④ 块）：只按设置放行，默认只有锁屏（`config.json` 的 `device_actions`，见 vault.rs）；
//! 重启、关机默认拒绝（回答「不可用」），等设计稿定了再开。放行时的做法照上游：锁屏用上游的 `ending::lock_now`
//! （由 main.rs 里的挂钩传进来，它是 `host` 模块内部的函数），重启、关机用系统目录里的 `shutdown.exe`，倒计时 0。

use std::process::Stdio;
use std::time::Duration;

use airhand_proto::handshake::DeviceAction;
use airhand_proto::session::DeviceActionStatus;
use tokio::process::Command;
use tracing::{info, warn};

pub async fn run(action: DeviceAction, lock_now: fn() -> bool) -> DeviceActionStatus {
    let name = match action {
        DeviceAction::LockScreen => "lock",
        DeviceAction::Restart => "restart",
        DeviceAction::Shutdown => "shutdown",
        DeviceAction::PowerMenu => return DeviceActionStatus::Unavailable,
    };
    if !crate::shim::config::device_action_allowed(name) {
        info!(action = name, "主控端请求的设备操作没有放行");
        return DeviceActionStatus::Unavailable;
    }
    let accepted = match action {
        DeviceAction::LockScreen => tokio::task::spawn_blocking(lock_now).await.unwrap_or(false),
        _ => {
            let Some(mut cmd) = power_command(action == DeviceAction::Restart) else {
                return DeviceActionStatus::Unavailable;
            };
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let result = tokio::time::timeout(Duration::from_secs(8), cmd.status()).await;
            matches!(result, Ok(Ok(status)) if status.success())
        }
    };
    if accepted {
        DeviceActionStatus::Accepted
    } else {
        warn!(action = name, "系统没有接受设备操作");
        DeviceActionStatus::Failed
    }
}

fn power_command(restart: bool) -> Option<Command> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    use windows::Win32::System::Threading::CREATE_NO_WINDOW;
    let mut dir = [0u16; 260];
    let n = unsafe { GetSystemDirectoryW(Some(&mut dir)) } as usize;
    if n == 0 || n >= dir.len() {
        return None;
    }
    let system = PathBuf::from(OsString::from_wide(&dir[..n]));
    let mut cmd = Command::new(system.join("shutdown.exe"));
    cmd.creation_flags(CREATE_NO_WINDOW.0)
        .args([if restart { "/r" } else { "/s" }, "/t", "0"]);
    Some(cmd)
}
