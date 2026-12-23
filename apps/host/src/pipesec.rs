//! 系统身份的进程（服务、会话进程）和普通身份的进程（图标程序、命令行）之间的命名管道：两边共用的访问控制和核对。
//! 用它的有图标程序的通道（`trayipc.rs`、服务里的 `tray_server`，服务端的其余部分在 `pipeserve.rs`）、剪贴板文件的管道（`clippipe/os.rs`）、
//! 命令行的控制管道（`install.rs` 的 `ask`）。判断写成纯函数（[`owner_trusted`]），有测试。
//!
//! 建管道的一方（系统身份）：
//! 1. **ACL**（[`USER_PIPE_SDDL`]）：系统、管理员组、所有者完全控制；交互式登录的用户（IU）只能读写数据，**没有**
//!    `FILE_CREATE_PIPE_INSTANCE`。对管道来说这个权限和 `FILE_APPEND_DATA` 是同一位，`GW`（`FILE_GENERIC_WRITE`）
//!    里就有它：给了 `GW`，普通用户就能在我们建好之后再开一个同名实例，图标程序可能连到它那里（见 pitfalls.md）。
//! 2. **建第一个实例**（[`create`] 的 `first`）：名字已经被别人占了就建不成，不和冒充者共用一个名字，
//!    隔两秒再试，直到名字空出来；不许从网络连。
//! 3. **名字一刻也不空出来**（[`accept`]）：每次先建好下一个实例，再交出刚连上的这一个。不然所有实例都关掉的那一瞬间
//!    名字空出来，别人能抢先建一个同名管道（服务的下一个实例反倒加进了它的管道）。
//!
//! 打开管道的一方（[`open`]）：
//! 4. 只要读和写数据的权限（[`CLIENT_ACCESS`]，不含建实例的权限，IU 也只有这些）；
//! 5. **核对管道的所有者是系统或管理员组**：普通用户（包括没提升的管理员账户）抢先建的同名管道，所有者是那个用户，
//!    不和它说话；
//! 6. 只许对方「识别」本进程（`SECURITY_IDENTIFICATION`），不许它以本进程的身份行事。

use std::io;
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use std::sync::OnceLock;
use std::time::Duration;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tracing::{info, warn};
use windows::Win32::Foundation::{HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_KERNEL_OBJECT,
};
use windows::Win32::Security::{
    IsWellKnownSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
    WinBuiltinAdministratorsSid, WinLocalSystemSid,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_FLAGS_AND_ATTRIBUTES, FILE_GENERIC_READ,
    FILE_SHARE_NONE, FILE_WRITE_DATA, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows::core::HSTRING;

/// 管道的访问控制（照上游 airhand v0.5.1 的 `winsvc/ipc.rs`）：系统（SY）、管理员组（BA）、所有者（OW）完全控制；
/// 交互式登录的用户（IU）[`IU_ACCESS`]。`D:P`：不继承别处的权限
pub const USER_PIPE_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)(A;;0x12019b;;;IU)";

/// IU 的权限：`FILE_GENERIC_READ`（0x120089）加 `FILE_WRITE_DATA`（0x2）、`FILE_WRITE_EA`（0x10）、
/// `FILE_WRITE_ATTRIBUTES`（0x100）。不含 `FILE_APPEND_DATA`（0x4），对管道来说它就是 `FILE_CREATE_PIPE_INSTANCE`
pub const IU_ACCESS: u32 = 0x0012_019b;
/// 对管道来说 `FILE_APPEND_DATA` 就是「再建一个实例」的权限
pub const FILE_CREATE_PIPE_INSTANCE: u32 = 0x0000_0004;
/// 打开管道时要的权限：读（含读所有者要的 `READ_CONTROL`）和写数据，只要用得到的。
/// （2026-12-20 在 Windows 上实测：打开管道时多要 `GENERIC_WRITE` 甚至 `FILE_APPEND_DATA` 也不会被拒，建实例的权限
/// 只在建实例时检查；所以挡住冒充靠的是服务那一侧的 ACL，不是这里）
pub const CLIENT_ACCESS: u32 = FILE_GENERIC_READ.0 | FILE_WRITE_DATA.0;
// 编译时就核对：IU 没有建实例的权限；打开时要的权限 IU 都有
const _: () = assert!(IU_ACCESS & FILE_CREATE_PIPE_INSTANCE == 0 && CLIENT_ACCESS & !IU_ACCESS == 0);
/// 打开管道时的服务质量标志：对方只能识别本进程，不能以本进程的身份行事
const CLIENT_QOS: FILE_FLAGS_AND_ATTRIBUTES =
    FILE_FLAGS_AND_ATTRIBUTES(SECURITY_SQOS_PRESENT.0 | SECURITY_IDENTIFICATION.0);

/// 管道的所有者是谁
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    System,
    Administrators,
    Other,
}

/// 只认系统或管理员组建的管道。服务、会话进程以系统身份运行，它们建的管道所有者是管理员组（系统账户的默认所有者，
/// 2026-12-20 在装好的服务上核对过）或系统；普通用户（包括没有提升的管理员账户）建的管道所有者是这个用户自己。
/// 读不到所有者的也不认
pub fn owner_trusted(owner: Option<Owner>) -> bool {
    matches!(owner, Some(Owner::System | Owner::Administrators))
}

/// [`USER_PIPE_SDDL`] 的安全描述符：整个进程期间都要用，建一次、不释放（指针存成整数，好放进静态变量）
fn security_descriptor() -> io::Result<usize> {
    static SD: OnceLock<usize> = OnceLock::new();
    if let Some(sd) = SD.get() {
        return Ok(*sd);
    }
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(USER_PIPE_SDDL),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(io::Error::other)?;
    let p = sd.0 as usize;
    if SD.set(p).is_err() {
        // 别的线程先建好了：用它的，这一份放掉
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
    }
    Ok(*SD.get().expect("刚设过"))
}

/// 建一个普通用户也能连的管道实例（ACL 是 [`USER_PIPE_SDDL`]）。`first`：第一个实例（名字被别人占了就失败）
pub fn create(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    let sd = security_descriptor()?;
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd as *mut core::ffi::c_void,
        bInheritHandle: false.into(),
    };
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, &mut sa as *mut _ as *mut core::ffi::c_void)
    }
}

/// 建第一个实例，建不成就隔 `retry` 再试，直到建成
pub async fn first(what: &str, retry: Duration, create: impl Fn() -> io::Result<NamedPipeServer>) -> NamedPipeServer {
    let mut failed = false;
    loop {
        match create() {
            Ok(s) => {
                if failed {
                    info!("{what}已建立");
                }
                return s;
            }
            Err(e) => {
                if !std::mem::replace(&mut failed, true) {
                    warn!("暂时无法建立{what}（名字可能被其他程序占用），将持续重试：{e}");
                }
                tokio::time::sleep(retry).await;
            }
        }
    }
}

/// 在 `server` 上等下一个客户端。不论这次连没连成，都先用 `next` 建好下一个实例、换进 `server`，再交出这一个，
/// 管道的名字一刻也不空出来（见模块说明第 3 条）。没连成时是 `None`。
///
/// 下一个实例建不成时：断开这个客户端（不让它干等），告诉 `failed`，隔 `retry` 再建，直到建成；这期间 `server` 只占着名字，
/// 不再接客。**断开过的实例不能接着用**：tokio 在连上时就替它读了一块放在自己手里，`disconnect` 清不掉，会当成下一个
/// 客户端发来的（2026-12-23 测试发现）
pub async fn accept(
    server: &mut NamedPipeServer,
    next: impl Fn() -> io::Result<NamedPipeServer>,
    retry: Duration,
    failed: impl Fn(io::Error),
) -> Option<NamedPipeServer> {
    let mut usable = server.connect().await.is_ok();
    let next = loop {
        match next() {
            Ok(s) => break s,
            Err(e) => {
                let _ = server.disconnect();
                usable = false;
                failed(e);
                tokio::time::sleep(retry).await;
            }
        }
    };
    let done = std::mem::replace(server, next);
    usable.then_some(done)
}

/// 本进程的标准输入、标准输出是不是都是管道。会话进程据此判断自己是不是服务起的（见 agent.rs）：服务给的是两条
/// 匿名管道，手动运行时是控制台、文件或者没有。只是早点退出，不当作身份核对：没有服务给的启动信息，它本来就做不了事
pub fn std_pipes() -> bool {
    use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE]
        .into_iter()
        .all(|h| unsafe { GetStdHandle(h) }.is_ok_and(is_pipe))
}

fn is_pipe(h: HANDLE) -> bool {
    use windows::Win32::Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType};
    !h.is_invalid() && !h.0.is_null() && unsafe { GetFileType(h) } == FILE_TYPE_PIPE
}

fn pipe_owner(handle: HANDLE) -> Option<Owner> {
    unsafe {
        let mut owner = PSID::default();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let r = GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            None,
            None,
            Some(&mut sd),
        );
        if r.is_err() {
            return None;
        }
        let kind = if IsWellKnownSid(owner, WinLocalSystemSid).as_bool() {
            Owner::System
        } else if IsWellKnownSid(owner, WinBuiltinAdministratorsSid).as_bool() {
            Owner::Administrators
        } else {
            Owner::Other
        };
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        Some(kind)
    }
}

/// 打开系统身份的进程建的管道：只要 [`CLIENT_ACCESS`]，只许对方识别本进程，再核对所有者（见模块说明第 4～6 条）。
/// `overlapped`：要交给 tokio 用的（`NamedPipeClient::from_raw_handle`）传 true，同步读写的传 false。
/// 所有者不对时返回 `PermissionDenied`，调用方当作对方没在运行
pub fn open(name: &str, overlapped: bool) -> io::Result<OwnedHandle> {
    let flags = if overlapped {
        FILE_FLAG_OVERLAPPED | CLIENT_QOS
    } else {
        CLIENT_QOS
    };
    let handle = unsafe {
        CreateFileW(
            &HSTRING::from(name),
            CLIENT_ACCESS,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            flags,
            None,
        )
    }
    .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xFFFF))?;
    // 先交给 OwnedHandle，核对不过时随它关掉
    let owned = unsafe { OwnedHandle::from_raw_handle(handle.0) };
    if !owner_trusted(pipe_owner(handle)) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "管道的所有者不是系统或管理员组，已拒绝连接",
        ));
    }
    Ok(owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 会话进程没有服务给的管道就不开工：只认管道，控制台、文件、空句柄都不算
    #[test]
    fn only_pipes_count_as_started_by_the_service() {
        use std::os::windows::io::AsRawHandle;
        let (r, w) = std::io::pipe().unwrap();
        assert!(is_pipe(HANDLE(r.as_raw_handle())) && is_pipe(HANDLE(w.as_raw_handle())));
        for path in ["NUL".into(), std::env::current_exe().unwrap()] {
            let f = std::fs::File::open(path).unwrap();
            assert!(!is_pipe(HANDLE(f.as_raw_handle())));
        }
        assert!(!is_pipe(HANDLE::default()));
    }

    /// 只认系统、管理员组建的管道
    #[test]
    fn only_system_owned_pipes_are_trusted() {
        assert!(owner_trusted(Some(Owner::System)));
        assert!(owner_trusted(Some(Owner::Administrators)));
        assert!(!owner_trusted(Some(Owner::Other)));
        assert!(!owner_trusted(None));
    }

    /// IU 的权限不含「再建一个实例」，ACL 里写的就是这个数；打开时要的权限也不含它、也不超出 IU 有的
    #[test]
    fn interactive_users_cannot_create_instances() {
        assert_eq!(IU_ACCESS & FILE_CREATE_PIPE_INSTANCE, 0);
        assert!(USER_PIPE_SDDL.contains(&format!("(A;;{IU_ACCESS:#x};;;IU)")));
        assert!(USER_PIPE_SDDL.starts_with("D:P"), "不继承别处的权限");
        // ACL 里给 IU 的只有这一条，没有别的 GW、GA、FA 之类
        assert_eq!(USER_PIPE_SDDL.matches(";;;IU)").count(), 1);
        assert_eq!(CLIENT_ACCESS & FILE_CREATE_PIPE_INSTANCE, 0);
        assert_eq!(CLIENT_ACCESS & !IU_ACCESS, 0);
        assert_ne!(CLIENT_ACCESS & 0x0002_0000, 0, "要有 READ_CONTROL，才读得到所有者");
        // 写成 GW 的话就含建实例的权限（这次修掉的就是这个）
        assert_ne!(
            windows::Win32::Storage::FileSystem::FILE_GENERIC_WRITE.0 & FILE_CREATE_PIPE_INSTANCE,
            0
        );
    }

    /// 打开时带上服务质量标志，只许对方识别
    #[test]
    fn clients_only_allow_identification() {
        assert_ne!(CLIENT_QOS.0 & SECURITY_SQOS_PRESENT.0, 0);
        assert_eq!(CLIENT_QOS.0 & 0x0003_0000, SECURITY_IDENTIFICATION.0);
    }

    /// 真建一条管道：第一个实例已经有了，再要「第一个」就失败；本进程（不是系统身份）打开时核对所有者：
    /// 测试进程提升过时所有者是管理员组（能打开），没提升时是当前用户（被拒），两种都对得上
    #[tokio::test]
    async fn a_real_pipe_checks_first_instance_and_owner() {
        let name = format!(r"\\.\pipe\evershell-host-pipesec-test-{}", rand::random::<u32>());
        let mut server = create(&name, true).unwrap();
        assert!(create(&name, true).is_err());
        let elevated = pipe_owner(HANDLE(std::os::windows::io::AsRawHandle::as_raw_handle(&server)))
            .is_some_and(|o| o != Owner::Other);
        match open(&name, true) {
            Ok(_client) => {
                assert!(elevated, "所有者是本用户的管道不该打开");
                // accept 交出连上的那一个，并换上下一个实例：名字还在，「第一个」仍然建不成
                let next = || create(&name, false);
                let done = accept(&mut server, next, Duration::ZERO, |e| panic!("{e}")).await;
                assert!(done.is_some());
                assert!(create(&name, true).is_err());
            }
            Err(e) => {
                assert!(!elevated, "所有者是管理员组的管道应能打开：{e}");
                assert_eq!(e.kind(), io::ErrorKind::PermissionDenied);
            }
        }
    }

    fn dacl(server: &NamedPipeServer) -> String {
        use windows::Win32::Security::Authorization::ConvertSecurityDescriptorToStringSecurityDescriptorW;
        use windows::Win32::Security::DACL_SECURITY_INFORMATION;
        let handle = HANDLE(std::os::windows::io::AsRawHandle::as_raw_handle(server));
        unsafe {
            let mut sd = PSECURITY_DESCRIPTOR::default();
            GetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, None, None, None, None, Some(&mut sd))
                .ok()
                .unwrap();
            let mut text = windows::core::PWSTR::null();
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                None,
            )
            .unwrap();
            let out = text.to_string().unwrap();
            let _ = LocalFree(Some(HLOCAL(text.0.cast())));
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            out
        }
    }

    /// 别人先建了同名管道，又关掉服务端、只留一个客户端句柄：占不住名字，我们建成的也不沿用它那条管道的访问控制和
    /// 实例上限
    #[tokio::test]
    async fn a_client_handle_cannot_hold_the_name() {
        let name = || format!(r"\\.\pipe\evershell-host-pipesec-test-{}", rand::random::<u32>());
        let (ours, taken) = (name(), name());
        let wanted = dacl(&create(&ours, true).unwrap());
        let other = ServerOptions::new().first_pipe_instance(true).max_instances(1).create(&taken).unwrap();
        assert_ne!(dacl(&other), wanted, "对照：它的访问控制和我们的不一样");
        let leftover = tokio::net::windows::named_pipe::ClientOptions::new().open(&taken).unwrap();
        assert!(create(&taken, true).is_err(), "它的服务端还在，占得住");
        drop(other);
        let made = first("测试管道", Duration::from_millis(10), || create(&taken, true));
        let server = tokio::time::timeout(Duration::from_secs(5), made).await.expect("客户端句柄占不住名字");
        assert_eq!(dacl(&server), wanted);
        assert!(create(&taken, false).is_ok(), "实例上限不沿用它的 1 个");
        drop(leftover);
    }

    /// 普通权限（去掉管理员组和本用户，只靠「所有人」那条 ACE 拿到 IU 那几位权限）开不了第二个实例，
    /// 但能按 [`CLIENT_ACCESS`] 打开。
    /// 测试进程是经 SSH 登录的（令牌里没有 INTERACTIVE），所以把 ACL 里的 IU 换成 WD 来模拟
    #[test]
    fn restricted_token_cannot_create_a_second_instance() {
        restricted::check();
    }

    mod restricted {
        use super::super::*;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::Security::{
            CreateRestrictedToken, CreateWellKnownSid, DISABLE_MAX_PRIVILEGE, GetTokenInformation,
            ImpersonateLoggedOnUser, RevertToSelf, SID_AND_ATTRIBUTES, TOKEN_ALL_ACCESS,
            TOKEN_USER, TokenUser,
        };
        use windows::Win32::System::Pipes::{
            CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
            PIPE_WAIT,
        };
        use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        fn create_raw(name: &str, sd: PSECURITY_DESCRIPTOR, first: bool) -> io::Result<HANDLE> {
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0,
                bInheritHandle: false.into(),
            };
            let mode = if first {
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                PIPE_ACCESS_DUPLEX
            };
            let h = unsafe {
                CreateNamedPipeW(
                    &HSTRING::from(name),
                    mode,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                    PIPE_UNLIMITED_INSTANCES,
                    4096,
                    4096,
                    0,
                    Some(&sa),
                )
            };
            if h.is_invalid() {
                Err(io::Error::last_os_error())
            } else {
                Ok(h)
            }
        }

        fn open_raw(name: &str, access: u32) -> io::Result<HANDLE> {
            unsafe {
                CreateFileW(
                    &HSTRING::from(name),
                    access,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    CLIENT_QOS,
                    None,
                )
            }
            .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xFFFF))
        }

        /// 本进程令牌的受限版本：管理员组和本用户只用于「拒绝」，去掉所有特权
        fn restricted_token() -> HANDLE {
            unsafe {
                let mut me = HANDLE::default();
                OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut me).unwrap();
                let mut buf = vec![0u8; 256];
                let mut len = 0u32;
                GetTokenInformation(me, TokenUser, Some(buf.as_mut_ptr().cast()), buf.len() as u32, &mut len)
                    .unwrap();
                let user = (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid;
                let mut admins = vec![0u8; 68];
                let mut alen = admins.len() as u32;
                CreateWellKnownSid(WinBuiltinAdministratorsSid, None, Some(PSID(admins.as_mut_ptr().cast())), &mut alen)
                    .unwrap();
                let disable = [
                    SID_AND_ATTRIBUTES { Sid: user, Attributes: 0 },
                    SID_AND_ATTRIBUTES { Sid: PSID(admins.as_mut_ptr().cast()), Attributes: 0 },
                ];
                let mut restricted = HANDLE::default();
                CreateRestrictedToken(me, DISABLE_MAX_PRIVILEGE, Some(&disable), None, None, &mut restricted)
                    .unwrap();
                let _ = CloseHandle(me);
                restricted
            }
        }

        /// 按 `sddl` 建一条管道（第一个实例加一个等着连的），再以受限身份试着建实例、按 [`CLIENT_ACCESS`] 打开。
        /// 返回两件事各自成没成（失败时带错误）
        fn probe(sddl: &str) -> (io::Result<()>, io::Result<()>) {
            let sddl = sddl.to_string();
            // 只在这个线程上换身份，测试框架的其他线程不受影响
            std::thread::spawn(move || {
                let mut sd = PSECURITY_DESCRIPTOR::default();
                unsafe {
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        &HSTRING::from(sddl),
                        SDDL_REVISION_1,
                        &mut sd,
                        None,
                    )
                    .unwrap();
                }
                let name = format!(r"\\.\pipe\evershell-host-pipesec-ru-{}", rand::random::<u32>());
                let first = create_raw(&name, sd, true).unwrap();
                let listening = create_raw(&name, sd, false).unwrap();
                let token = restricted_token();
                unsafe { ImpersonateLoggedOnUser(token).unwrap() };
                let second = create_raw(&name, sd, false);
                let client = open_raw(&name, CLIENT_ACCESS);
                unsafe {
                    RevertToSelf().unwrap();
                    let _ = CloseHandle(token);
                }
                let close = |r: io::Result<HANDLE>| {
                    r.map(|h| unsafe {
                        let _ = CloseHandle(h);
                    })
                };
                let r = (close(second), close(client));
                unsafe {
                    let _ = CloseHandle(listening);
                    let _ = CloseHandle(first);
                    let _ = LocalFree(Some(HLOCAL(sd.0)));
                }
                r
            })
            .join()
            .unwrap()
        }

        pub fn check() {
            // 现在的 ACL：再建实例被拒，打开能成
            let (second, client) = probe(&USER_PIPE_SDDL.replace(";;;IU)", ";;;WD)"));
            assert!(
                matches!(&second, Err(e) if e.kind() == io::ErrorKind::PermissionDenied),
                "受限身份不应能再建实例：{second:?}"
            );
            assert!(client.is_ok(), "受限身份按读写数据的权限应能打开：{client:?}");
            // 对照：原来写 GRGW 的 ACL，同一个受限身份能再建实例（说明上面的「被拒」确实是 ACL 拒的）
            let (second, _) = probe("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;WD)");
            assert!(second.is_ok(), "GW 应当含建实例的权限：{second:?}");
        }
    }
}
