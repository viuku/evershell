//! SYSTEM 被控端的用户助手（终端、单窗口采集）。只启动同一份 airhand.exe，只继承两端管道。
//! 使用被控端所在会话的用户令牌，不能在切换用户时跑到另一个会话，也不回退到 SYSTEM。

use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;

use anyhow::{Context, Result};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSQueryUserToken};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcessId,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    STARTUPINFOW, UpdateProcThreadAttribute,
};
use windows::Win32::UI::Shell::GetUserProfileDirectoryW;
use windows::core::{PCWSTR, PWSTR};

/// 句柄，Drop 时关闭
pub(super) struct Owned(pub HANDLE);

impl Owned {
    pub fn into_file(self) -> File {
        let h = self.0;
        std::mem::forget(self);
        unsafe { File::from_raw_handle(h.0) }
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

// 内核对象句柄可以在线程之间使用
unsafe impl Send for Owned {}
unsafe impl Sync for Owned {}

/// 一对匿名管道：(读端, 写端)
pub(super) fn pipe() -> windows::core::Result<(Owned, Owned)> {
    let (mut r, mut w) = (HANDLE::default(), HANDLE::default());
    unsafe { CreatePipe(&mut r, &mut w, None, 0)? };
    Ok((Owned(r), Owned(w)))
}

/// 进程（线程）的属性表
pub(super) struct AttrList(Vec<usize>);

impl AttrList {
    pub fn new(count: u32) -> windows::core::Result<Self> {
        let mut size = 0usize;
        // 第一次只是问要多大（"缓冲区不够"是预料之中的）
        let _ = unsafe { InitializeProcThreadAttributeList(None, count, None, &mut size) };
        let mut list = Self(vec![0usize; size.div_ceil(size_of::<usize>()).max(1)]);
        unsafe { InitializeProcThreadAttributeList(Some(list.ptr()), count, None, &mut size)? };
        Ok(list)
    }

    pub fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        LPPROC_THREAD_ATTRIBUTE_LIST(self.0.as_mut_ptr().cast())
    }

    /// 设一项：`value` 在进程建好之前一直要有效
    pub fn set(
        &mut self,
        attribute: u32,
        value: *const core::ffi::c_void,
        size: usize,
    ) -> windows::core::Result<()> {
        unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                attribute as usize,
                Some(value),
                size,
                None,
                None,
            )
        }
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) };
    }
}

/// UTF-16，末尾带 0
pub(super) fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

struct EnvBlock(*mut core::ffi::c_void);

impl Drop for EnvBlock {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = DestroyEnvironmentBlock(self.0);
            }
        }
    }
}

pub(super) fn user_token() -> windows::core::Result<Owned> {
    let mut session = 0;
    let mut token = HANDLE::default();
    unsafe {
        ProcessIdToSessionId(GetCurrentProcessId(), &mut session)?;
        WTSQueryUserToken(session, &mut token)?;
    }
    Ok(Owned(token))
}

pub(super) struct Child {
    pub process: Owned,
    pub input: File,
    pub output: File,
}

pub(super) fn launch(token: &Owned, args: &str) -> Result<Child> {
    start(
        &std::env::current_exe().context("current_exe")?,
        token,
        args,
    )
}

fn start(exe: &Path, token: &Owned, args: &str) -> Result<Child> {
    let (child_in, to_child) = pipe().context("CreatePipe")?;
    let (from_child, child_out) = pipe().context("CreatePipe")?;
    let handles = [child_in.0, child_out.0];
    for h in handles {
        unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
            .context("SetHandleInformation")?;
    }

    let mut env = EnvBlock(std::ptr::null_mut());
    unsafe { CreateEnvironmentBlock(&mut env.0, Some(token.0), false) }
        .context("CreateEnvironmentBlock")?;
    let mut profile = vec![0u16; 1024];
    let mut len = profile.len() as u32;
    let home =
        unsafe { GetUserProfileDirectoryW(token.0, Some(PWSTR(profile.as_mut_ptr())), &mut len) }
            .is_ok()
            .then_some(profile);

    let mut attrs = AttrList::new(1).context("InitializeProcThreadAttributeList")?;
    attrs
        .set(
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            handles.as_ptr().cast(),
            size_of_val(&handles),
        )
        .context("UpdateProcThreadAttribute")?;
    let mut desktop = wide("winsta0\\default");
    let si = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: size_of::<STARTUPINFOEXW>() as u32,
            lpDesktop: PWSTR(desktop.as_mut_ptr()),
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: child_in.0,
            hStdOutput: child_out.0,
            ..Default::default()
        },
        lpAttributeList: attrs.ptr(),
    };
    let mut cmdline = wide(format!("\"{}\" {args}", exe.display()));
    let exe = wide(exe);
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessAsUserW(
            Some(token.0),
            PCWSTR(exe.as_ptr()),
            Some(PWSTR(cmdline.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            Some(env.0),
            home.as_ref().map_or(PCWSTR::null(), |h| PCWSTR(h.as_ptr())),
            &si.StartupInfo,
            &mut pi,
        )
    }
    .context("CreateProcessAsUser")?;
    drop(Owned(pi.hThread));
    tracing::info!(
        pid = pi.dwProcessId,
        "started a helper as the signed-in user"
    );
    Ok(Child {
        process: Owned(pi.hProcess),
        input: to_child.into_file(),
        output: from_child.into_file(),
    })
}

/// 在普通用户下测试真实的助手、用户环境和句柄继承；不需要注册或停止本机的服务。
#[cfg(test)]
pub(super) fn test_child(args: &str) -> Result<Child> {
    use windows::Win32::Security::{TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let exe = std::env::var_os("AIRHAND_TEST_EXE")
        .context("build airhand and set AIRHAND_TEST_EXE to the resulting airhand.exe")?;
    let mut token = HANDLE::default();
    unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY,
            &mut token,
        )?;
    }
    start(&Path::new(&exe).canonicalize()?, &Owned(token), args)
}
