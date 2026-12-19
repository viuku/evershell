//! 本机标识（计算机名 / 操作系统）和 Windows 构建号。计算机名未知时为空字符串。

use std::sync::OnceLock;

pub fn host_identity() -> (String, String) {
    static CACHE: OnceLock<(String, String)> = OnceLock::new();
    CACHE.get_or_init(|| (hostname(), os_name())).clone()
}

fn hostname() -> String {
    // macOS："系统设置 → 通用 → 共享"里的电脑名称（例如"张三的 MacBook Pro"），比主机名好认
    #[cfg(target_os = "macos")]
    if let Some(name) = mac_computer_name() {
        return name;
    }
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(v) = std::env::var(key)
            && !v.trim().is_empty()
        {
            return v;
        }
    }
    #[cfg(unix)]
    for path in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
        if let Ok(v) = std::fs::read_to_string(path)
            && !v.trim().is_empty()
        {
            return v.trim().to_string();
        }
    }
    // 不知道名称：发空字符串，由显示的一方按自己的语言显示"未知设备"
    String::new()
}

#[cfg(windows)]
fn windows_version(name: &str) -> Option<String> {
    use winreg::{RegKey, enums::HKEY_LOCAL_MACHINE};
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .ok()?
        .get_value(name)
        .ok()
}

#[cfg(windows)]
pub(crate) fn windows_build() -> u32 {
    static BUILD: OnceLock<u32> = OnceLock::new();
    *BUILD.get_or_init(|| {
        windows_version("CurrentBuild")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    })
}

#[cfg(windows)]
fn os_name() -> String {
    let product = windows_version("ProductName").unwrap_or_else(|| "Windows".into());
    // Windows 11 的注册表 ProductName 仍然写着 Windows 10
    let product = if windows_build() >= 22000 {
        product.replace("Windows 10", "Windows 11")
    } else {
        product
    };
    match windows_version("DisplayVersion") {
        Some(v) => format!("{product} {v}"),
        None => product,
    }
}

/// 发行版名称，例如 "Ubuntu 24.04.1 LTS"。
#[cfg(target_os = "linux")]
fn os_name() -> String {
    let release = std::fs::read_to_string("/etc/os-release")
        .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
        .unwrap_or_default();
    parse_os_release(&release).unwrap_or_else(|| "Linux".into())
}

#[cfg(target_os = "linux")]
fn parse_os_release(text: &str) -> Option<String> {
    let field = |key: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
            .map(|v| v.trim().trim_matches(['"', '\'']).to_string())
            .filter(|v| !v.is_empty())
    };
    field("PRETTY_NAME").or_else(|| field("NAME"))
}

#[cfg(target_os = "macos")]
fn mac_computer_name() -> Option<String> {
    use objc2_core_foundation::{CFRetained, CFString};

    #[link(name = "SystemConfiguration", kind = "framework")]
    unsafe extern "C" {
        fn SCDynamicStoreCopyComputerName(
            store: *const std::ffi::c_void,
            encoding: *mut u32,
        ) -> *mut CFString;
    }
    // 返回 +1 引用
    let name = std::ptr::NonNull::new(unsafe {
        SCDynamicStoreCopyComputerName(std::ptr::null(), std::ptr::null_mut())
    })
    .map(|p| unsafe { CFRetained::from_raw(p) })?;
    let name = name.to_string();
    (!name.trim().is_empty()).then_some(name)
}

/// 例如 "macOS 15.3.1"
#[cfg(target_os = "macos")]
fn os_name() -> String {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    if v.patchVersion > 0 {
        format!(
            "macOS {}.{}.{}",
            v.majorVersion, v.minorVersion, v.patchVersion
        )
    } else {
        format!("macOS {}.{}", v.majorVersion, v.minorVersion)
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn os_name() -> String {
    std::env::consts::OS.to_string()
}

#[cfg(all(test, target_os = "macos"))]
mod mac_tests {
    #[test]
    fn identity() {
        let (name, os) = super::host_identity();
        println!("{name:?} / {os:?}");
        assert!(!name.is_empty());
        assert!(os.starts_with("macOS "), "{os}");
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #[test]
    fn os_release() {
        let ubuntu = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nID=ubuntu\n";
        assert_eq!(
            super::parse_os_release(ubuntu).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
        assert_eq!(
            super::parse_os_release("NAME=Fedora\nVERSION=40").as_deref(),
            Some("Fedora")
        );
        assert_eq!(
            super::parse_os_release("NAME='Arch Linux'").as_deref(),
            Some("Arch Linux")
        );
        assert_eq!(super::parse_os_release(""), None);
    }
}
