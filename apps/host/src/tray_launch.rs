//! 服务启动时，在已经有人登录的会话里以**该用户的身份**拉起图标程序（2026-12-20）。
//!
//! 为什么要有：图标程序平时靠 `HKLM\…\Run` 在登录时启动，登录之后才安装（或升级）的要等下次登录才有图标，
//! 剪贴板里的文件也要等到那时才能传（文件经图标程序读写，见 `crate::clippipe`）。
//!
//! 为什么放在服务启动时、而且只做这一次：
//! - 安装、升级的最后一步就是启动服务（升级时 `install` 已经先结束了旧的图标程序），所以装完马上有、有且只有一个；
//! - 开机时服务比任何人登录都早，这时没有会话有用户，什么都不做；之后登录照旧由 Run 项启动；
//! - **用户从菜单里「退出」**是请服务停下（见 tray.rs），服务停了自然不会再拉；下次开机（或手动启动服务）才恢复，
//!   和规格里写的一样；
//! - 服务运行期间不盯着图标程序：用户在任务管理器里结束了它、它崩溃了，都不马上拉回来，下次登录或服务下次启动时再有。
//!
//! 怎么拉：`WTSQueryUserToken` 取该会话登录用户的令牌（只有系统身份能取；开着「用户账户控制」时拿到的是没有提升的
//! 那一份，和 Run 项启动的一样），`CreateProcessAsUserW` 在它的 `winsta0\default` 桌面上运行程序目录里的
//! `evershell-host-tray.exe`，不继承任何句柄。哪些会话：会话 0 以外、状态是活动 / 已连接 / 已断开、取得到用户令牌的
//! （安装多半是在远程桌面会话里做的，那时控制台会话里没人；切换用户后留在后台的会话也算，和 Run 项一样每个登录的人一个）。
//! 已经有图标程序的会话跳过（看它的单实例互斥体）；万一两边同时启动，图标程序自己的单实例检查只留一个。
//! 没有人登录时什么都不做、不报错，只在日志里记一句。

use std::path::Path;

use anyhow::{Context, Result};
use tracing::{debug, info, warn};
use windows::Win32::Foundation::{CloseHandle, ERROR_FILE_NOT_FOUND, HANDLE};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::RemoteDesktop::{
    WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSEnumerateSessionsW, WTSFreeMemory, WTSQueryUserToken,
};
use windows::Win32::System::Threading::{
    CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, OpenMutexW, PROCESS_INFORMATION, STARTUPINFOW,
    SYNCHRONIZATION_SYNCHRONIZE,
};
use windows::core::{HSTRING, PWSTR};

/// 图标程序的文件名（和 install.rs 的 `TRAY_EXE` 一样）
const TRAY_EXE: &str = "evershell-host-tray.exe";
/// 图标程序的单实例互斥体（tray.rs 里建的是 `Local\` 下的这个名字；从会话 0 看要加 `Session\<会话>\`）
pub const TRAY_MUTEX: &str = "EverShellHost.Tray";

// WTS_CONNECTSTATE_CLASS 里用得到的几个
const WTS_ACTIVE: i32 = 0;
const WTS_CONNECTED: i32 = 1;
const WTS_DISCONNECTED: i32 = 4;

/// 哪些会话可能有登录的用户、值得试：会话 0 没有桌面；只要活动、已连接、已断开的（监听、重置、正在建立的不要）。
/// 有没有人登录由之后取不取得到令牌决定
pub fn candidates(sessions: &[(u32, i32)]) -> Vec<u32> {
    let mut out: Vec<u32> = sessions
        .iter()
        .filter(|(id, state)| *id != 0 && matches!(*state, WTS_ACTIVE | WTS_CONNECTED | WTS_DISCONNECTED))
        .map(|(id, _)| *id)
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// 从会话 0 看某个会话里图标程序的互斥体叫什么
pub fn mutex_name(session: u32) -> String {
    format!("Session\\{session}\\{TRAY_MUTEX}")
}

/// 服务启动时调一次：另起一个线程做，不挡服务
pub fn spawn() {
    let _ = std::thread::Builder::new()
        .name("evershell-tray-launch".into())
        .spawn(|| {
            if let Err(e) = launch_all() {
                warn!("无法在已登录的会话里启动图标程序：{e:#}");
            }
        });
}

fn launch_all() -> Result<()> {
    let exe = std::env::current_exe()
        .context("current_exe")?
        .with_file_name(TRAY_EXE);
    if !exe.exists() {
        debug!("程序目录里没有图标程序，不启动");
        return Ok(());
    }
    let targets = candidates(&sessions()?);
    let mut launched = 0;
    for session in targets {
        if tray_running(session) {
            debug!(session, "该会话里已经有图标程序");
            continue;
        }
        match launch(session, &exe) {
            Ok(Some(pid)) => {
                launched += 1;
                info!(session, pid, "已在该会话里以登录用户的身份启动图标程序");
            }
            Ok(None) => debug!(session, "该会话里没有登录的用户"),
            Err(e) => warn!(session, "无法在该会话里启动图标程序：{e:#}"),
        }
    }
    if launched == 0 {
        debug!("没有需要启动图标程序的会话");
    }
    Ok(())
}

/// 本机所有会话：(会话号, 状态)
fn sessions() -> Result<Vec<(u32, i32)>> {
    let mut info: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    unsafe {
        WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut info, &mut count)
            .context("WTSEnumerateSessions")?;
        let list = std::slice::from_raw_parts(info, count as usize)
            .iter()
            .map(|s| (s.SessionId, s.State.0))
            .collect();
        WTSFreeMemory(info.cast());
        Ok(list)
    }
}

/// 该会话里是不是已经有图标程序。互斥体打得开、或者因为别的原因（例如权限）打不开都当作有，
/// 只有确定不存在时才启动（多启动一个也不要紧：图标程序自己的单实例检查只留一个）
fn tray_running(session: u32) -> bool {
    match unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, &HSTRING::from(mutex_name(session))) } {
        Ok(h) => {
            unsafe {
                let _ = CloseHandle(h);
            }
            true
        }
        Err(e) => e.code() != ERROR_FILE_NOT_FOUND.to_hresult(),
    }
}

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// 以该会话登录用户的身份运行图标程序。没有登录的用户（取不到令牌）时是 `Ok(None)`
fn launch(session: u32, exe: &Path) -> Result<Option<u32>> {
    let mut token = HANDLE::default();
    if unsafe { WTSQueryUserToken(session, &mut token) }.is_err() {
        return Ok(None);
    }
    let token = Owned(token);
    let mut env: *mut core::ffi::c_void = std::ptr::null_mut();
    unsafe { CreateEnvironmentBlock(&mut env, Some(token.0), false) }.context("CreateEnvironmentBlock")?;
    let dir = exe.parent().context("程序没有上级目录")?;
    let mut cmd: Vec<u16> = format!("\"{}\"", exe.display()).encode_utf16().chain([0]).collect();
    let mut desktop: Vec<u16> = "winsta0\\default".encode_utf16().chain([0]).collect();
    let si = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: PWSTR(desktop.as_mut_ptr()),
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let created = unsafe {
        CreateProcessAsUserW(
            Some(token.0),
            &HSTRING::from(exe.as_os_str()),
            Some(PWSTR(cmd.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_UNICODE_ENVIRONMENT,
            Some(env),
            &HSTRING::from(dir.as_os_str()),
            &si,
            &mut pi,
        )
    };
    unsafe {
        let _ = DestroyEnvironmentBlock(env);
    }
    created.context("CreateProcessAsUser")?;
    unsafe {
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
    }
    Ok(Some(pi.dwProcessId))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只试会话 0 以外、活动 / 已连接 / 已断开的会话
    #[test]
    fn candidate_sessions() {
        // 会话 0（服务）、1 活动、2 已断开、3 监听（6）、4 正在建立（9）、5 已连接、65536 监听（远程桌面的监听会话）
        let s = [(0, WTS_DISCONNECTED), (1, WTS_ACTIVE), (2, WTS_DISCONNECTED), (3, 6), (4, 9), (5, WTS_CONNECTED), (65536, 6)];
        assert_eq!(candidates(&s), vec![1, 2, 5]);
        assert!(candidates(&[(0, WTS_ACTIVE)]).is_empty());
        assert!(candidates(&[]).is_empty());
        assert_eq!(candidates(&[(3, WTS_ACTIVE), (3, WTS_ACTIVE)]), vec![3]);
    }

    #[test]
    fn mutex_names() {
        assert_eq!(mutex_name(1), "Session\\1\\EverShellHost.Tray");
    }
}
