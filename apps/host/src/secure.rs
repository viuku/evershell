//! Windows 上的目录、权限、DPAPI。
//!
//! - 路径用系统接口取（`SHGetKnownFolderPath`），不信环境变量（`%ProgramData%` 这类可以被改）。
//! - 程序目录（[`ensure_dir`]）：建的时候就带上 ACL（创建和 ACL 之间没有空档）；已经存在时核对：是目录、不是重解析点
//!   （联接、符号链接，防止被指到别处）、所有者是 SYSTEM 或管理员组，然后把 ACL 重设成我们要的（继承关掉）。
//!   所有者不对、是重解析点就拒绝，不去「修」它：那说明有人动过。**只能用在上一级普通用户写不了的地方**
//!   （`%ProgramFiles%`）；状态目录在 `%ProgramData%` 下，普通用户能抢先占住，另有一套（statedir.rs）。
//! - DPAPI（本机范围）：`CryptProtectData(CRYPTPROTECT_LOCAL_MACHINE)`。本机任何进程都能解开，保护的是
//!   「文件被拷到别的电脑上」；本机上的保护靠目录 ACL（只许系统和管理员读）。

use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SDDL_REVISION_1,
    SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    CryptUnprotectData,
};
use windows::Win32::Security::{
    ACL, CreateWellKnownSid, DACL_SECURITY_INFORMATION, EqualSid, GetSecurityDescriptorDacl,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES, WELL_KNOWN_SID_TYPE, WinBuiltinAdministratorsSid, WinLocalSystemSid,
};
use windows::Win32::Storage::FileSystem::{
    CreateDirectoryW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, GetFileAttributesW,
    INVALID_FILE_ATTRIBUTES,
};
use windows::Win32::UI::Shell::{
    FOLDERID_ProgramData, FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
};
use windows::core::{GUID, HSTRING, PCWSTR};
use zeroize::Zeroizing;

/// 状态目录：只许 SYSTEM 和管理员组访问，所有者是管理员组
pub const STATE_SDDL: &str = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
/// 程序目录：SYSTEM 和管理员组完全控制，普通用户只能读和运行
pub const PROGRAM_SDDL: &str = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";

fn known_folder(id: &GUID) -> Result<PathBuf> {
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).context("SHGetKnownFolderPath")?;
        let s = OsString::from_wide(p.as_wide());
        windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const _));
        Ok(PathBuf::from(s))
    }
}

/// `%ProgramData%\EverShell\Host`
pub fn state_dir() -> Result<PathBuf> {
    Ok(known_folder(&FOLDERID_ProgramData)?.join("EverShell").join("Host"))
}

/// `%ProgramFiles%\EverShell Host`
pub fn program_dir() -> Result<PathBuf> {
    Ok(known_folder(&FOLDERID_ProgramFiles)?.join("EverShell Host"))
}

struct LocalSd(PSECURITY_DESCRIPTOR);

impl Drop for LocalSd {
    fn drop(&mut self) {
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.0.0)));
        }
    }
}

fn sd_from(sddl: &str) -> Result<LocalSd> {
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(sddl),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .context("ConvertStringSecurityDescriptorToSecurityDescriptor")?;
    }
    Ok(LocalSd(sd))
}

/// 给命名管道之类的对象用：从 SDDL 得到的安全描述符（调用方在用完之前保持它活着）
pub struct SecurityAttrs {
    _sd: LocalSd,
    pub attrs: SECURITY_ATTRIBUTES,
}

// 安全描述符是这个结构自己拥有的一块内存（LocalAlloc），可以在线程之间传
unsafe impl Send for SecurityAttrs {}
unsafe impl Sync for SecurityAttrs {}

pub fn security_attrs(sddl: &str) -> Result<SecurityAttrs> {
    let sd = sd_from(sddl)?;
    let attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0.0,
        bInheritHandle: false.into(),
    };
    Ok(SecurityAttrs { _sd: sd, attrs })
}

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

fn well_known(kind: WELL_KNOWN_SID_TYPE) -> Result<Vec<u8>> {
    let mut buf = vec![0u8; 68];
    let mut len = buf.len() as u32;
    unsafe {
        CreateWellKnownSid(kind, None, Some(PSID(buf.as_mut_ptr().cast())), &mut len)
            .context("CreateWellKnownSid")?;
    }
    buf.truncate(len as usize);
    Ok(buf)
}

/// 建（或核对）一个受保护目录。上一级要已经在、而且普通用户写不了，见模块说明
pub fn ensure_dir(path: &Path, sddl: &str) -> Result<()> {
    match attributes(path) {
        None => {
            let sd = sd_from(sddl)?;
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0.0,
                bInheritHandle: false.into(),
            };
            unsafe {
                CreateDirectoryW(PCWSTR(wide(path).as_ptr()), Some(&sa))
                    .with_context(|| format!("无法创建目录 {}", path.display()))?;
            }
            Ok(())
        }
        Some(attrs) => {
            if attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                bail!("{} 是重解析点（联接或符号链接），拒绝使用", path.display());
            }
            if attrs & FILE_ATTRIBUTE_DIRECTORY.0 == 0 {
                bail!("{} 不是目录", path.display());
            }
            check_owner(path)?;
            reset_dacl(path, sddl)
        }
    }
}

fn attributes(path: &Path) -> Option<u32> {
    let a = unsafe { GetFileAttributesW(PCWSTR(wide(path).as_ptr())) };
    (a != INVALID_FILE_ATTRIBUTES).then_some(a)
}

/// 所有者必须是 SYSTEM 或管理员组
fn check_owner(path: &Path) -> Result<()> {
    let mut owner = PSID::default();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        let r = GetNamedSecurityInfoW(
            PCWSTR(wide(path).as_ptr()),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            None,
            None,
            &mut sd,
        );
        let _guard = LocalSd(sd);
        if r.is_err() {
            bail!("无法读取 {} 的所有者：{r:?}", path.display());
        }
        let system = well_known(WinLocalSystemSid)?;
        let admins = well_known(WinBuiltinAdministratorsSid)?;
        let ok = EqualSid(owner, PSID(system.as_ptr() as *mut _)).is_ok()
            || EqualSid(owner, PSID(admins.as_ptr() as *mut _)).is_ok();
        if !ok {
            bail!("{} 的所有者不是系统或管理员组，拒绝使用", path.display());
        }
    }
    Ok(())
}

/// 把目录的 DACL 重设成 `sddl` 里的那份，并关掉继承
fn reset_dacl(path: &Path, sddl: &str) -> Result<()> {
    let sd = sd_from(sddl)?;
    unsafe {
        let mut present = false.into();
        let mut defaulted = false.into();
        let mut dacl: *mut ACL = std::ptr::null_mut();
        GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted)
            .context("GetSecurityDescriptorDacl")?;
        let r = SetNamedSecurityInfoW(
            PCWSTR(wide(path).as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(dacl),
            None,
        );
        if r.is_err() {
            bail!("无法设置 {} 的权限：{r:?}", path.display());
        }
    }
    Ok(())
}

/// 应用自己的附加熵（不是机密，只是让别的程序不能随手解开我们的数据）
const ENTROPY: &[u8] = b"EverShell.Host.v1";

pub fn protect(data: &[u8]) -> Result<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: ENTROPY.len() as u32,
            pbData: ENTROPY.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB::default();
        CryptProtectData(
            &input,
            PCWSTR::null(),
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_LOCAL_MACHINE | CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
        .context("CryptProtectData")?;
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        Ok(v)
    }
}

pub fn unprotect(data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: ENTROPY.len() as u32,
            pbData: ENTROPY.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB::default();
        CryptUnprotectData(
            &input,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
        .context("CryptUnprotectData")?;
        let slice = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let v = Zeroizing::new(slice.to_vec());
        for b in slice.iter_mut() {
            std::ptr::write_volatile(b, 0);
        }
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        Ok(v)
    }
}

/// 打开「备份」「还原」两项特权（管理员的令牌里有，默认没启用）：之后按备份方式打开文件不受 ACL 限制。
/// 尽力而为：没启用成的话，后面那一步自己会报没有权限
pub fn enable_backup_privileges() {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW, SE_BACKUP_NAME, SE_PRIVILEGE_ENABLED,
        SE_RESTORE_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token).is_err() {
            return;
        }
        for name in [SE_BACKUP_NAME, SE_RESTORE_NAME] {
            let mut p = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES { Attributes: SE_PRIVILEGE_ENABLED, ..Default::default() }],
            };
            if LookupPrivilegeValueW(None, name, &mut p.Privileges[0].Luid).is_ok() {
                let _ = AdjustTokenPrivileges(token, false, Some(&p), 0, None, None);
            }
        }
        let _ = CloseHandle(token);
    }
}

/// 当前进程是不是以管理员身份运行（提升过的）
pub fn elevated() -> bool {
    use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = windows::Win32::Foundation::HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut e = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut e as *mut _ as *mut _),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        )
        .is_ok();
        let _ = windows::Win32::Foundation::CloseHandle(token);
        ok && e.TokenIsElevated != 0
    }
}
