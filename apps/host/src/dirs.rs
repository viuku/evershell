//! 只许系统和管理员动的目录：建、打开、核对。被控端程序和安装包（`apps/host-setup`，用 `#[path]` 引这一份）共用。
//!
//! - **建**（[`create_dir`]）：所有者和 ACL 随创建一起给，没有「先建好、再设权限」的空档；名字已经被占就失败，
//!   不复用别人建好的。
//! - **打开**（[`open_dir`]）：不跟随重解析点（联接、符号链接）；**不许别人删、改名**，拿着句柄期间这个目录和它的各级
//!   上级都挪不走，核对过的就是之后按路径用到的。要读目录内容的权限（`FILE_LIST_DIRECTORY`）不能省：只要读属性、
//!   读权限的打开方式不参与共享检查，拦不住改名（2026-12-23 测试确认）。
//! - **核对**（[`check`]）：对着句柄看，不按路径再找一遍。

use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;

use windows::Win32::Foundation::{HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_FILE_OBJECT,
};
use windows::Win32::Security::{
    DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
};
use windows::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_CREATION_DISPOSITION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_MODE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    GetFileInformationByHandle, OPEN_EXISTING, READ_CONTROL,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

/// `windows` 的错误换成 `io::Error`，好按种类分辨（不存在、被占用、没有权限）
pub fn io_error(e: windows::core::Error) -> io::Error {
    let code = e.code().0 as u32;
    if code >> 16 == 0x8007 {
        io::Error::from_raw_os_error((code & 0xffff) as i32)
    } else {
        io::Error::other(e)
    }
}

/// 带着 `sddl` 给的所有者和 ACL 做一件事（建目录、建文件）
pub fn with_sddl<T>(
    sddl: &str,
    f: impl FnOnce(&SECURITY_ATTRIBUTES) -> windows::core::Result<T>,
) -> io::Result<T> {
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(&HSTRING::from(sddl), SDDL_REVISION_1, &mut sd, None)
            .map_err(io_error)?;
        let r = f(&SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        });
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        r.map_err(io_error)
    }
}

/// 建目录，已经有同名的就失败（`AlreadyExists`）。`sddl` 要写明所有者（`O:BA`）：不写时是令牌的默认所有者，
/// 组策略能把它设成当前用户，而所有者总能改 ACL
pub fn create_dir(path: &Path, sddl: &str) -> io::Result<()> {
    let w = wide(path);
    with_sddl(sddl, |sa| unsafe { CreateDirectoryW(PCWSTR(w.as_ptr()), Some(sa)) })
}

/// 按路径打开，不跟随最后一级的重解析点
pub fn open(
    path: &Path,
    access: u32,
    share: FILE_SHARE_MODE,
    how: FILE_CREATION_DISPOSITION,
    sa: Option<&SECURITY_ATTRIBUTES>,
) -> windows::core::Result<OwnedHandle> {
    let w = wide(path);
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            access,
            share,
            sa.map(|s| s as *const _),
            how,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    }?;
    Ok(unsafe { OwnedHandle::from_raw_handle(h.0) })
}

/// 打开一个已有的目录并占住它：句柄关掉之前，它和它的上级都不能被删、被改名
pub fn open_dir(path: &Path) -> io::Result<OwnedHandle> {
    open(
        path,
        FILE_LIST_DIRECTORY.0 | FILE_READ_ATTRIBUTES.0 | READ_CONTROL.0,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        OPEN_EXISTING,
        None,
    )
    .map_err(io_error)
}

/// 句柄对应的东西的所有者和 ACL
pub fn sddl_of(h: &OwnedHandle) -> io::Result<String> {
    let what = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        GetSecurityInfo(HANDLE(h.as_raw_handle()), SE_FILE_OBJECT, what, None, None, None, None, Some(&mut sd))
            .ok()
            .map_err(io_error)?;
        let mut text = PWSTR::null();
        let r = ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, what, &mut text, None);
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        r.map_err(io_error)?;
        let s = String::from_utf16_lossy(text.as_wide());
        let _ = LocalFree(Some(HLOCAL(text.0.cast())));
        Ok(s)
    }
}

/// 核对打开的是一个真的目录（不是重解析点），而且只有系统和管理员组能动它
pub fn check(h: &OwnedHandle) -> Result<(), String> {
    kind(h, true)?;
    let sddl = sddl_of(h).map_err(|e| format!("无法读取权限：{e}"))?;
    crate::sddl::admin_only(&sddl, true).map_err(Into::into)
}

/// 核对句柄是目录（`dir`）还是普通文件，不是重解析点
pub fn kind(h: &OwnedHandle, dir: bool) -> Result<(), String> {
    let info = info(h)?;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err("是重解析点（联接或符号链接）".into());
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0) != dir {
        return Err(if dir { "不是目录" } else { "不是普通文件" }.into());
    }
    Ok(())
}

/// 核对是普通文件，而且只有这一个名字（硬链接能让我们写到、信了别处的文件）
pub fn plain_file(h: &OwnedHandle) -> Result<(), String> {
    kind(h, false)?;
    if info(h)?.nNumberOfLinks != 1 {
        return Err("有多个名字（硬链接）".into());
    }
    Ok(())
}

fn info(h: &OwnedHandle) -> Result<BY_HANDLE_FILE_INFORMATION, String> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(h.as_raw_handle()), &mut info) }
        .map_err(|e| format!("无法读取属性：{e}"))?;
    Ok(info)
}

/// 目录里的东西（逐级往下）是不是都只有系统和管理员组能动、没有重解析点和硬链接。东西多得不像我们的目录也算不符合
pub fn check_contents(dir: &Path) -> Result<(), String> {
    let mut left = 200;
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        for e in std::fs::read_dir(&d).map_err(|e| format!("无法列出内容：{e}"))? {
            let e = e.map_err(|e| format!("无法列出内容：{e}"))?;
            left -= 1;
            if left == 0 {
                return Err("里面的文件过多".into());
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let bad = |why: String| format!("其中的 {name} {why}");
            let is_dir = e.metadata().map_err(|e| bad(e.to_string()))?.file_attributes() & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
            // 服务可能正开着日志：什么都许别人做，这里只看一眼
            let h = open(
                &e.path(),
                FILE_READ_ATTRIBUTES.0 | READ_CONTROL.0,
                FILE_SHARE_MODE(7),
                OPEN_EXISTING,
                None,
            )
            .map_err(|e| bad(format!("无法打开：{e}")))?;
            if is_dir { kind(&h, true) } else { plain_file(&h) }.map_err(bad)?;
            let sddl = sddl_of(&h).map_err(|e| bad(format!("无法读取权限：{e}")))?;
            crate::sddl::admin_only(&sddl, false).map_err(|w| bad(w.into()))?;
            if is_dir {
                todo.push(e.path());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testuser::rename_like_an_attacker;

    /// 拿着句柄就改不了名；只要读属性的打开方式拦不住
    #[test]
    fn an_open_directory_cannot_be_renamed() {
        let top = std::env::temp_dir().join(format!("evershell-dirs-{}", std::process::id()));
        let dir = top.join("a").join("b");
        std::fs::create_dir_all(&dir).unwrap();
        let weak = open(
            &dir,
            FILE_READ_ATTRIBUTES.0 | READ_CONTROL.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            OPEN_EXISTING,
            None,
        )
        .unwrap();
        assert!(rename_like_an_attacker(&dir, "c"));
        drop(weak);
        std::fs::rename(top.join("a").join("c"), &dir).unwrap();
        let held = open_dir(&dir).unwrap();
        assert!(!rename_like_an_attacker(&dir, "c"));
        assert!(!rename_like_an_attacker(&top.join("a"), "d"), "上级也挪不走");
        drop(held);
        assert!(rename_like_an_attacker(&top.join("a"), "d"));
        std::fs::remove_dir_all(&top).unwrap();
    }
}
