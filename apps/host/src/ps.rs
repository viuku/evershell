//! 以管理员或系统身份运行 Windows 自带的命令行工具。
//!
//! 安装程序是「提升」起来的，环境变量、当前目录却来自没提升的那个用户，他的普通程序都能改：
//! - PowerShell 自动加载模块时按 `PSModulePath` 找，默认排在最前面的是用户的「文档」文件夹，放一个同名模块
//!   （例如 `NetSecurity`）就能以管理员身份执行；`COR_PROFILER` 能让 .NET 程序加载任意的库；
//! - 命令行先在当前目录里找程序，还会执行注册表里当前用户的 `AutoRun`。
//!
//! 所以：程序用系统目录里的完整路径，当前目录设成系统目录，环境变量只给几样系统的、值从系统接口取，模块只从系统自带的
//! 目录加载（2026-12-23）。

use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use windows::Win32::System::SystemInformation::{GetSystemDirectoryW, GetSystemWindowsDirectoryW};

fn path_from(get: impl Fn(&mut [u16]) -> u32) -> PathBuf {
    let mut dir = [0u16; 260];
    let n = get(&mut dir) as usize;
    PathBuf::from(OsString::from_wide(&dir[..n.min(dir.len())]))
}

fn system_dir() -> PathBuf {
    path_from(|b| unsafe { GetSystemDirectoryW(Some(b)) })
}

/// 系统目录里的一个程序（`name` 是相对路径），带着干净的环境
fn system_command(name: &str) -> Command {
    let system = system_dir();
    let windows = path_from(|b| unsafe { GetSystemWindowsDirectoryW(Some(b)) });
    let mut c = Command::new(system.join(name));
    c.current_dir(&system)
        .env_clear()
        .env("SystemRoot", &windows)
        .env("windir", &windows)
        .env("ComSpec", system.join("cmd.exe"))
        .env("Path", &system)
        .env("PATHEXT", ".COM;.EXE;.BAT;.CMD")
        .env("PSModulePath", system.join(r"WindowsPowerShell\v1.0\Modules"))
        .env("TEMP", windows.join("Temp"))
        .env("TMP", windows.join("Temp"));
    if let Some(std::path::Component::Prefix(p)) = windows.components().next() {
        c.env("SystemDrive", p.as_os_str());
    }
    c
}

/// 跑一段 PowerShell，返回标准输出（UTF-8）
pub fn powershell(script: &str) -> Result<String> {
    let full = format!(
        "$env:PSModulePath=\"$PSHOME\\Modules\"\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n$ProgressPreference='SilentlyContinue'\n{script}"
    );
    let utf16: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let out = system_command(r"WindowsPowerShell\v1.0\powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &base64(&utf16)])
        .creation_flags(0x0800_0000)
        .output()
        .context("无法运行 PowerShell")?;
    if !out.status.success() {
        bail!(
            "PowerShell 出错：{}",
            String::from_utf8_lossy(&out.stderr).chars().take(400).collect::<String>()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn base64(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                s.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

pub fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// 目录里有正在运行的程序：另起一个命令行，每秒试一次删目录，最多 30 秒
pub fn delete_after_exit(dir: &Path) {
    // 不能让它继承本进程的标准输入输出：安装包在等被控端的输出读完，命令行拿着那条管道的话，要等它结束安装包才退出，
    // 安装包自己一直占着文件，目录就永远删不掉（2026-12-19 实测踩到）。Rust 起子进程总是「继承可继承的句柄」，
    // 只把子进程的标准输入输出设成空的不够，要先把本进程这三个句柄改成不可继承
    unsafe {
        use windows::Win32::Foundation::{HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation};
        use windows::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        for h in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            if let Ok(h) = GetStdHandle(h)
                && !h.is_invalid()
                && !h.0.is_null()
            {
                let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));
            }
        }
    }
    let _ = system_command("cmd.exe")
        .raw_arg(format!(
            // /d：不执行注册表里当前用户的 AutoRun
            "/d /q /c for /l %i in (1,1,30) do (if exist \"{0}\" (\"{1}\" -n 2 127.0.0.1 >nul & rmdir /s /q \"{0}\" 2>nul))",
            dir.display(),
            system_dir().join("ping.exe").display()
        ))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000 | 0x0000_0008) // CREATE_NO_WINDOW | DETACHED_PROCESS
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 干净的环境里，用到的几个模块都加载得了（只读）
    #[test]
    fn the_cmdlets_we_use_still_load() {
        let s = powershell(
            "@(Get-NetFirewallRule -Group 'EverShell Host Test' -ErrorAction SilentlyContinue).Count; \
             $null -ne (Get-Command Get-NetAdapter).Module; \
             @(Get-Process -Name evershell-no-such -ErrorAction SilentlyContinue).Count; '中文'",
        )
        .unwrap();
        assert_eq!(s.split_whitespace().collect::<Vec<_>>(), ["0", "True", "0", "中文"]);
    }

    /// 用户的环境变量传不进去，模块只从系统目录加载
    #[test]
    fn the_users_environment_does_not_reach_the_tools() {
        let s = powershell(
            "(Get-Module -ListAvailable NetSecurity).ModuleBase; $env:PSModulePath; \
             (Get-ChildItem env: | % Name | ? { $_ -match '^(COR_|CORECLR|USERPROFILE|APPDATA|CARGO)' }).Count; (Get-Location).Path",
        )
        .unwrap();
        let system = system_dir().display().to_string().to_lowercase();
        let lines: Vec<String> = s.lines().map(str::to_lowercase).collect();
        assert_eq!(lines.len(), 4, "{s}");
        assert!(lines[0].starts_with(&system), "{s}");
        assert!(!lines[1].contains(';') && lines[1].starts_with(&system), "{s}");
        assert_eq!(lines[2], "0", "{s}");
        assert_eq!(lines[3], system, "{s}");
    }

    /// 后台删目录：真的删掉，而且是用系统自带的 ping 等的（路径带空格也行）
    #[test]
    fn a_directory_is_deleted_in_the_background() {
        let dir = std::env::temp_dir().join(format!("evershell delete {:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        delete_after_exit(&dir);
        for _ in 0..50 {
            if !dir.exists() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        panic!("没有删掉");
    }
}
