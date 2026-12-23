//! 同时只运行一个安装包，而且普通用户占不住这个名字。
//!
//! 用**私有命名空间**：边界里写着管理员组，系统只让令牌里有（启用着的）管理员组的进程建、打开它，里面的名字别人碰不到。
//! 原来直接用 `Global\` 下的互斥体，那里的名字任何用户都能先建一个占住，安装、更新、卸载就都以「已有安装程序在运行」
//! 退出（2026-12-23 安全评审）。没有选「在只许管理员写的目录里独占打开一个文件」：安装之前没有这样一个自己的目录，
//! 卸载时又要把它删掉。

use std::sync::atomic::{AtomicU32, Ordering};

use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_PATH_NOT_FOUND, GetLastError, HANDLE, HLOCAL, LocalFree,
};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    CreateWellKnownSid, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, WinBuiltinAdministratorsSid,
};
use windows::Win32::System::Threading::{
    AddSIDToBoundaryDescriptor, ClosePrivateNamespace, CreateBoundaryDescriptorW, CreateMutexW,
    CreatePrivateNamespaceW, DeleteBoundaryDescriptor, OpenPrivateNamespaceW,
};
use windows::core::{Error, HSTRING, Result};

/// 命名空间和里面的互斥体都只许系统和管理员组访问
const SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";
const BOUNDARY: &str = "EverShellHostSetup";
const MUTEX: &str = "Running";

/// 占着名字，直到丢掉（进程退出也算）
pub struct Single {
    namespace: HANDLE,
    mutex: HANDLE,
}

impl Drop for Single {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.mutex);
            let _ = ClosePrivateNamespace(self.namespace, 0);
        }
    }
}

/// `Ok(None)`：已经有一个在运行
pub fn acquire() -> Result<Option<Single>> {
    acquire_in(BOUNDARY)
}

fn acquire_in(boundary: &str) -> Result<Option<Single>> {
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(&HSTRING::from(SDDL), SDDL_REVISION_1, &mut sd, None)?;
        let r = with_sd(boundary, sd);
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        r
    }
}

unsafe fn with_sd(boundary: &str, sd: PSECURITY_DESCRIPTOR) -> Result<Option<Single>> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: false.into(),
    };
    // 前缀只在本进程里有意义，每次不同
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let prefix = format!("EverShellHostSetup{}", NEXT.fetch_add(1, Ordering::Relaxed));
    unsafe {
        let namespace = namespace(boundary, &sa, &HSTRING::from(prefix.as_str()))?;
        let mutex = CreateMutexW(Some(&sa), false, &HSTRING::from(format!("{prefix}\\{MUTEX}")));
        let exists = GetLastError() == ERROR_ALREADY_EXISTS;
        match mutex {
            Ok(mutex) => {
                let single = Single { namespace, mutex };
                Ok((!exists).then_some(single))
            }
            Err(e) => {
                let _ = ClosePrivateNamespace(namespace, 0);
                Err(e)
            }
        }
    }
}

/// 建命名空间，已经有了就打开
unsafe fn namespace(boundary: &str, sa: &SECURITY_ATTRIBUTES, prefix: &HSTRING) -> Result<HANDLE> {
    unsafe {
        let mut admins = [0u8; 68];
        let mut len = admins.len() as u32;
        let sid = PSID(admins.as_mut_ptr().cast());
        CreateWellKnownSid(WinBuiltinAdministratorsSid, None, Some(sid), &mut len)?;
        let mut b = CreateBoundaryDescriptorW(&HSTRING::from(boundary), 0);
        if b.0.is_null() {
            return Err(Error::from_thread());
        }
        let r = AddSIDToBoundaryDescriptor(&mut b, sid).and_then(|()| {
            // 两步之间另一个安装包可能正好退出（命名空间随之消失）：再来一遍
            let mut tries = 0;
            loop {
                let h = CreatePrivateNamespaceW(Some(sa), b.0, prefix);
                if !h.0.is_null() {
                    return Ok(h);
                }
                let e = Error::from_thread();
                if e.code() != ERROR_ALREADY_EXISTS.to_hresult() {
                    return Err(e);
                }
                let h = OpenPrivateNamespaceW(b.0, prefix);
                if !h.0.is_null() {
                    return Ok(h);
                }
                let e = Error::from_thread();
                tries += 1;
                if e.code() != ERROR_PATH_NOT_FOUND.to_hresult() || tries > 10 {
                    return Err(e);
                }
            }
        });
        DeleteBoundaryDescriptor(b);
        r
    }
}

#[cfg(test)]
mod tests {
    use windows::Win32::Foundation::ERROR_ACCESS_DENIED;
    use windows::Win32::Security::{
        CreateRestrictedToken, DISABLE_MAX_PRIVILEGE, ImpersonateLoggedOnUser, RevertToSelf, SID_AND_ATTRIBUTES,
        TOKEN_ALL_ACCESS,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    use super::*;

    fn boundary() -> String {
        static N: AtomicU32 = AtomicU32::new(0);
        format!("EverShellHostSetupTest-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed))
    }

    /// 在另一个线程上以去掉管理员组的身份做 `f`
    fn as_ordinary_user<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        std::thread::spawn(move || unsafe {
            let mut me = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut me).unwrap();
            let mut admins = [0u8; 68];
            let mut len = admins.len() as u32;
            let sid = PSID(admins.as_mut_ptr().cast());
            CreateWellKnownSid(WinBuiltinAdministratorsSid, None, Some(sid), &mut len).unwrap();
            let disable = [SID_AND_ATTRIBUTES { Sid: sid, Attributes: 0 }];
            let mut token = HANDLE::default();
            CreateRestrictedToken(me, DISABLE_MAX_PRIVILEGE, Some(&disable), None, None, &mut token).unwrap();
            ImpersonateLoggedOnUser(token).unwrap();
            let r = f();
            RevertToSelf().unwrap();
            let _ = CloseHandle(token);
            let _ = CloseHandle(me);
            r
        })
        .join()
        .unwrap()
    }

    /// 本进程没有提升时建不了（Windows 上的测试经 SSH 跑，是提升过的）
    fn elevated(b: &str) -> bool {
        !matches!(acquire_in(b), Err(e) if e.code() == ERROR_ACCESS_DENIED.to_hresult())
    }

    /// 有一个在运行时第二个拿不到，退出以后又能拿到
    #[test]
    fn only_one_at_a_time() {
        let b = boundary();
        if !elevated(&b) {
            return;
        }
        let first = acquire_in(&b).unwrap().expect("第一个");
        assert!(acquire_in(&b).unwrap().is_none());
        assert!(acquire_in(&b).unwrap().is_none(), "查过一次不影响");
        drop(first);
        assert!(acquire_in(&b).unwrap().is_some());
    }

    /// 没有管理员组的身份占不住：自己建不成，也打不开；以前的名字被占着也没有影响
    #[test]
    fn an_ordinary_user_cannot_take_the_name() {
        let b = boundary();
        if !elevated(&b) {
            return;
        }
        let name = b.clone();
        let (private, global) = as_ordinary_user(move || {
            let private = acquire_in(&name).map(|_| ()).map_err(|e| e.code());
            // 对照：`Global\` 下的同名互斥体，同一个身份建得成
            let global = unsafe { CreateMutexW(None, true, &HSTRING::from(format!("Global\\{name}"))) };
            (private, global.map(|h| h.0 as usize))
        });
        assert_eq!(private, Err(ERROR_ACCESS_DENIED.to_hresult()));
        let global = HANDLE(global.expect("普通身份能在 Global 下建互斥体") as *mut _);
        let held = acquire_in(&b).unwrap().expect("不受影响");
        // 有一个在运行时，普通身份也进不来
        let name = b.clone();
        assert!(as_ordinary_user(move || acquire_in(&name).is_err()));
        drop(held);
        unsafe {
            let _ = CloseHandle(global);
        }
    }
}
