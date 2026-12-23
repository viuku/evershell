//! 剪贴板文件管道在系统这一层的几件事：管道名、建管道、核对连上来的进程在哪个会话、打开管道。
//! 访问控制和所有者核对和图标程序的通道共用，在 `crate::pipesec`；这里只多一条会话核对（[`accept_session`]，纯函数，有测试）。
//!
//! 安全上的四道核对（缺一不可，见 docs/handbook/security.md「剪贴板文件的管道」）：
//! 1. **ACL**（`pipesec::USER_PIPE_SDDL`）：系统、管理员组、所有者完全控制；交互式登录的用户（IU）只能读写数据，**没有**
//!    `FILE_CREATE_PIPE_INSTANCE`，不能在会话进程建好之后再开一个同名的实例冒充它；不许从网络连。
//! 2. **会话进程建第一个实例**（[`create`] 的 `first`）：名字已经被别人占了就建不成（不和冒充者共用一个名字），
//!    这时剪贴板文件不工作，每 2 秒重试，名字空出来就恢复。名字是全局的、会话号猜得到，所以本机任何账户都能占。
//! 3. **会话进程核对连上来的进程在同一个会话里**（[`accept_session`]）：管道名虽然带会话号，但管道的名字空间是全局的，
//!    别的会话里的程序也能按名字连过来。不是的不读它发来的东西，直接断开。
//! 4. **图标程序核对管道的所有者是系统或管理员组**（`pipesec::owner_trusted`）：普通用户的程序抢先建了同名管道时，
//!    所有者是那个用户，图标程序不和它说话（不然它能让图标程序以登录用户的身份读任意文件交出去）。

use std::io;
use std::os::windows::io::{AsRawHandle, IntoRawHandle};

use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Pipes::GetNamedPipeClientSessionId;
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::GetCurrentProcessId;

pub use crate::pipesec::create;

/// 管道名的前缀，后面接会话号。每个会话的图标程序只连自己会话里的会话进程
pub const PIPE_PREFIX: &str = r"\\.\pipe\evershell-host-clip-";

/// 会话号取不到时用它：和谁比都不相等（见 [`accept_session`]）
pub const NO_SESSION: u32 = u32::MAX;

pub fn pipe_name(session: u32) -> String {
    format!("{PIPE_PREFIX}{session}")
}

/// 本进程所在的会话。取不到时是 [`NO_SESSION`]
pub fn my_session() -> u32 {
    let mut s = NO_SESSION;
    unsafe {
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut s).is_err() {
            return NO_SESSION;
        }
    }
    s
}

/// 连上来的进程在不在本会话里：取不到对方的会话号、本进程的会话号取不到，一律不收
pub fn accept_session(client: Option<u32>, mine: u32) -> bool {
    mine != NO_SESSION && client == Some(mine)
}

/// 连上来的进程所在的会话
pub fn client_session(server: &NamedPipeServer) -> Option<u32> {
    let mut s = NO_SESSION;
    unsafe { GetNamedPipeClientSessionId(HANDLE(server.as_raw_handle()), &mut s) }
        .ok()
        .map(|()| s)
}

/// 图标程序打开会话进程的管道：只要读和写数据的权限、核对所有者（见模块说明第 4 条，做法在 `pipesec::open`）
pub fn open(name: &str) -> io::Result<NamedPipeClient> {
    let handle = crate::pipesec::open(name, true)?;
    unsafe { NamedPipeClient::from_raw_handle(handle.into_raw_handle()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_names_carry_the_session() {
        assert_eq!(pipe_name(1), r"\\.\pipe\evershell-host-clip-1");
        assert_eq!(pipe_name(12), r"\\.\pipe\evershell-host-clip-12");
    }

    /// 只收本会话里的进程；取不到会话号的一律不收
    #[test]
    fn only_the_same_session_is_accepted() {
        assert!(accept_session(Some(1), 1));
        assert!(!accept_session(Some(2), 1));
        assert!(!accept_session(Some(0), 1));
        assert!(!accept_session(None, 1));
        assert!(!accept_session(Some(NO_SESSION), NO_SESSION));
        assert!(!accept_session(None, NO_SESSION));
    }

    /// 本进程建的管道：核对「同一会话」这条路走得通（所有者核对的真管道测试在 `pipesec`）
    #[tokio::test]
    async fn a_real_pipe_reports_its_session() {
        let name = format!(r"\\.\pipe\evershell-host-clip-test-{}", rand::random::<u32>());
        let server = create(&name, true).unwrap();
        // 第一个实例已经有了：再要「第一个」就失败（防抢名字靠这个）
        assert!(create(&name, true).is_err());
        let _client = tokio::net::windows::named_pipe::ClientOptions::new().open(&name).unwrap();
        server.connect().await.unwrap();
        assert!(accept_session(client_session(&server), my_session()));
    }
}
