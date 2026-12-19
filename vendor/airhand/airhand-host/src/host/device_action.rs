//! 已配对控制端的单次设备操作。只调用固定的系统功能，不运行控制端提供的文本，不强制关闭应用。

use std::process::Stdio;
use std::time::Duration;

use airhand_proto::handshake::DeviceAction;
use airhand_proto::session::DeviceActionStatus;
use tokio::process::Command;
use tracing::warn;

pub(super) async fn run(action: DeviceAction) -> DeviceActionStatus {
    // 测试机上禁止实际执行。
    if cfg!(test) {
        return DeviceActionStatus::Unavailable;
    }
    let accepted = match action {
        DeviceAction::LockScreen => tokio::task::spawn_blocking(super::ending::lock_now)
            .await
            .unwrap_or(false),
        DeviceAction::Restart | DeviceAction::Shutdown => {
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
        DeviceAction::PowerMenu => return DeviceActionStatus::Unavailable,
    };
    if accepted {
        DeviceActionStatus::Accepted
    } else {
        warn!(?action, "the system did not accept the device action");
        DeviceActionStatus::Failed
    }
}

#[cfg(windows)]
fn power_command(restart: bool) -> Option<Command> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    use windows::Win32::System::Threading::CREATE_NO_WINDOW;

    // 服务进程不能从工作目录或 PATH 查找程序。倒计时大于 0 会隐含 /f，所以明确指定 0。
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

#[cfg(target_os = "macos")]
fn power_command(restart: bool) -> Option<Command> {
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.arg("-e").arg(if restart {
        r#"tell application id "com.apple.systemevents" to restart"#
    } else {
        r#"tell application id "com.apple.systemevents" to shut down"#
    });
    Some(cmd)
}

#[cfg(target_os = "linux")]
fn power_command(restart: bool) -> Option<Command> {
    let mut cmd = Command::new("/usr/bin/systemctl");
    cmd.args([
        "--no-ask-password",
        if restart { "reboot" } else { "poweroff" },
    ]);
    Some(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只检查程序和参数，不启动进程。
    #[test]
    fn power_requests_use_fixed_non_forcing_commands() {
        for restart in [false, true] {
            let command = power_command(restart).unwrap();
            let cmd = command.as_std();
            assert!(std::path::Path::new(cmd.get_program()).is_absolute());
            let args: Vec<_> = cmd.get_args().map(|s| s.to_str().unwrap()).collect();
            #[cfg(windows)]
            assert_eq!(args, [if restart { "/r" } else { "/s" }, "/t", "0"]);
            #[cfg(target_os = "linux")]
            assert_eq!(
                args,
                [
                    "--no-ask-password",
                    if restart { "reboot" } else { "poweroff" }
                ]
            );
            #[cfg(target_os = "macos")]
            assert!(args[1].ends_with(if restart {
                "to restart"
            } else {
                "to shut down"
            }));
        }
    }
}
