//! 测试用：以本机普通用户的身份做事，看它能不能动我们的目录。

use std::path::Path;

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{
    CreateRestrictedToken, CreateWellKnownSid, DISABLE_MAX_PRIVILEGE, ImpersonateLoggedOnUser, PSID,
    RevertToSelf, SID_AND_ATTRIBUTES, TOKEN_ALL_ACCESS, WinBuiltinAdministratorsSid,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// 在另一个线程上以「同一个账户、没有提升」的样子做 `f`：管理员组只用于拒绝，去掉特权
pub fn as_ordinary_user<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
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

#[repr(C)]
struct UnicodeString {
    len: u16,
    max: u16,
    buf: *const u16,
}
#[repr(C)]
struct ObjectAttributes {
    len: u32,
    root: *mut core::ffi::c_void,
    name: *const UnicodeString,
    attributes: u32,
    sd: *const u8,
    qos: *const u8,
}
#[link(name = "ntdll", kind = "raw-dylib")]
unsafe extern "system" {
    fn NtOpenFile(
        h: *mut *mut core::ffi::c_void,
        access: u32,
        oa: *const ObjectAttributes,
        io: *mut [usize; 2],
        share: u32,
        options: u32,
    ) -> i32;
    fn NtSetInformationFile(
        h: *mut core::ffi::c_void,
        io: *mut [usize; 2],
        info: *const u8,
        len: u32,
        class: u32,
    ) -> i32;
    fn NtClose(h: *mut core::ffi::c_void) -> i32;
}

/// 只要「删除」这一个权限来改名（同一目录下）。普通的 `rename` 还要 `SYNCHRONIZE`，对上级目录有「删除子项」权限的人
/// 会因此被拒，看起来像是挪不走；直接调系统的底层接口就挪得走（2026-12-23 实测）。攻击者会这样做，测试也要这样测
pub fn rename_like_an_attacker(path: &Path, new_name: &str) -> bool {
    unsafe {
        let name: Vec<u16> = format!(r"\??\{}", path.display()).encode_utf16().collect();
        let us = UnicodeString { len: (name.len() * 2) as u16, max: (name.len() * 2) as u16, buf: name.as_ptr() };
        let oa = ObjectAttributes {
            len: size_of::<ObjectAttributes>() as u32,
            root: std::ptr::null_mut(),
            name: &us,
            attributes: 0x40, // 不分大小写
            sd: std::ptr::null(),
            qos: std::ptr::null(),
        };
        let mut h = std::ptr::null_mut();
        let mut io = [0usize; 2];
        // DELETE；共享全开；FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT
        if NtOpenFile(&mut h, 0x0001_0000, &oa, &mut io, 7, 0x0020_0001) < 0 {
            return false;
        }
        let to: Vec<u16> = new_name.encode_utf16().collect();
        // FILE_RENAME_INFORMATION：是否覆盖（8 字节对齐）、根目录句柄、名字长度、名字
        let mut info = vec![0u64; 4 + to.len()];
        let p = info.as_mut_ptr().cast::<u8>();
        p.add(16).cast::<u32>().write((to.len() * 2) as u32);
        std::ptr::copy_nonoverlapping(to.as_ptr().cast::<u8>(), p.add(20), to.len() * 2);
        let r = NtSetInformationFile(h, &mut io, p, (info.len() * 8) as u32, 10);
        NtClose(h);
        r >= 0
    }
}
