//! `EverShellHostSetup.exe`：高性能组件的安装包（见 Cargo.toml 的说明和 docs/specs/high-performance-v2.md「安装包」）。
//!
//! ```text
//! EverShellHostSetup.exe [/quiet] [/uninstall] [/port 端口]      参数大小写不敏感，也认 - 开头
//! ```
//!
//! 不带参数：安装（已装就升级，状态保留），结束时弹一个系统的提示框说明结果；`/quiet` 不弹任何窗口，只靠退出码；
//! `/uninstall` 卸载（连状态一起删）。退出码见 [`explain`]（和被控端 `install` / `uninstall` 的一致）。
//!
//! 做法：自己带「要管理员」的清单。先占一个全局互斥体（同时启动的第二个直接退出，退出码 4）；把嵌着的两个程序解压到
//! 一个只许系统和管理员访问的临时目录，按 SHA-256 核对，连同自己的一份拷贝；然后运行解出来的
//! `evershell-host.exe install --setup <自己的拷贝>`（或 `uninstall`），回滚、核对都在那里做；最后删掉临时目录。
//! **从网络位置启动**（远程桌面的 `\\tsclient\…`）：链接时带了 `/SWAPRUN:NET`，Windows 启动时就把整个程序读进本机；
//! 一开始就把自己拷进本机的临时目录，之后不再碰原来的位置，共享断了也不影响安装。
//! 过程记在 `%TEMP%\EverShellHostSetup.log`（不含机密）。
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() {
    eprintln!("EverShellHostSetup 仅支持 Windows。");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    std::process::exit(imp::run());
}

#[cfg(windows)]
mod imp {
    use std::io::Write;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use sha2::{Digest, Sha256};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HLOCAL, HWND, LPARAM, LocalFree, WPARAM,
    };
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows::Win32::Storage::Compression::{
        COMPRESS_ALGORITHM_LZMS, CloseDecompressor, CreateDecompressor, DECOMPRESSOR_HANDLE,
        Decompress,
    };
    use windows::Win32::Storage::FileSystem::CreateDirectoryW;
    use windows::Win32::System::Threading::{CreateMutexW, GetCurrentProcessId};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowThreadProcessId, MB_ICONERROR, MB_ICONINFORMATION,
        MB_OK, MB_SETFOREGROUND, MessageBoxW, PostMessageW, WM_CLOSE,
    };
    use windows::core::{BOOL, HSTRING, PCWSTR};

    const HOST: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/evershell-host.exe.lzms"));
    const TRAY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/evershell-host-tray.exe.lzms"));
    const MANIFEST: &str = include_str!(concat!(env!("OUT_DIR"), "/payload.txt"));
    const VERSION: &str = env!("CARGO_PKG_VERSION");

    /// 安装包自己的退出码（其余的由被控端的 install / uninstall 给，见 apps/host/src/install.rs 的 `Kind`）
    const ALREADY_RUNNING: i32 = 4;
    const BROKEN: i32 = 5;
    const EXTRACT: i32 = 6;

    struct Args {
        quiet: bool,
        uninstall: bool,
        port: Option<String>,
    }

    fn args() -> Result<Args, ()> {
        let mut a = Args {
            quiet: false,
            uninstall: false,
            port: None,
        };
        let mut it = std::env::args().skip(1);
        while let Some(x) = it.next() {
            let k = x.to_ascii_lowercase();
            let k = k.trim_start_matches(['/', '-']);
            match k {
                "quiet" | "q" | "s" | "silent" => a.quiet = true,
                "uninstall" => a.uninstall = true,
                "port" => {
                    let p = it.next().ok_or(())?;
                    p.parse::<u16>().ok().filter(|p| *p != 0).ok_or(())?;
                    a.port = Some(p);
                }
                _ => return Err(()),
            }
        }
        Ok(a)
    }

    fn zh() -> bool {
        use windows::Win32::Globalization::GetUserDefaultUILanguage;
        (unsafe { GetUserDefaultUILanguage() } & 0x3ff) == 0x04
    }

    /// 退出码 → 给人看的说明（中文、英文）
    fn explain(code: i32, uninstall: bool, detail: &str) -> String {
        let zh = zh();
        let d = |s: &str| {
            if detail.is_empty() {
                s.to_string()
            } else {
                format!("{s}{detail}")
            }
        };
        let rollback_zh = "\n已恢复到安装之前的状态。";
        let rollback_en = "\nThe computer has been restored to its state before the installation.";
        let (cn, en): (String, String) = match code {
            0 if uninstall => (
                "EverShell 高性能组件已卸载。".into(),
                "The EverShell high-performance component has been uninstalled.".into(),
            ),
            0 => (
                format!("EverShell 高性能组件已安装（版本 {VERSION}）。"),
                format!(
                    "The EverShell high-performance component has been installed (version {VERSION})."
                ),
            ),
            2 => (
                "参数不正确。可用的参数：/quiet、/uninstall、/port 端口。".into(),
                "Invalid arguments. Available: /quiet, /uninstall, /port <port>.".into(),
            ),
            3 => (
                "请以管理员身份运行安装程序。".into(),
                "Run the setup as an administrator.".into(),
            ),
            BROKEN => (
                "安装包已损坏或不完整，请重新获取安装包。".into(),
                "The setup file is damaged or incomplete. Get the setup file again.".into(),
            ),
            EXTRACT => (
                d("无法解压安装文件："),
                d("Cannot extract the setup files: "),
            ),
            10 => (
                d("无法准备安装目录：") + rollback_zh,
                d("Cannot prepare the installation folders: ") + rollback_en,
            ),
            11 => (
                d("无法复制程序文件：") + rollback_zh,
                d("Cannot copy the program files: ") + rollback_en,
            ),
            12 => (
                d("无法注册系统服务：") + rollback_zh,
                d("Cannot register the system service: ") + rollback_en,
            ),
            13 => (
                d("无法添加防火墙规则：") + rollback_zh,
                d("Cannot add the firewall rules: ") + rollback_en,
            ),
            14 => (
                d("高性能组件的服务未能启动：") + rollback_zh,
                d("The component's service did not start: ") + rollback_en,
            ),
            15 => (
                d("无法登记开机启动或应用列表：") + rollback_zh,
                d("Cannot register startup or the Apps list entry: ") + rollback_en,
            ),
            20 => (
                d("卸载未完成，部分内容仍有残留："),
                d("The uninstallation did not finish. Some items remain: "),
            ),
            _ if uninstall => (d("卸载失败："), d("The uninstallation failed: ")),
            _ => (
                d("安装失败：") + rollback_zh,
                d("The installation failed: ") + rollback_en,
            ),
        };
        if zh { cn } else { en }
    }

    fn title() -> &'static str {
        if zh() {
            "EverShell 高性能组件"
        } else {
            "EverShell high-performance component"
        }
    }

    /// 日志：%TEMP%\EverShellHostSetup.log
    struct Log(Option<std::fs::File>);

    impl Log {
        fn open() -> Self {
            let p = std::env::temp_dir().join("EverShellHostSetup.log");
            Self(
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(p)
                    .ok(),
            )
        }
        fn line(&mut self, s: &str) {
            if let Some(f) = &mut self.0 {
                let t = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_secs());
                let _ = writeln!(f, "[unix {t}] {s}");
            }
        }
    }

    pub fn run() -> i32 {
        let mut log = Log::open();
        let a = args();
        log.line(&format!(
            "启动：版本 {VERSION}，参数 {:?}",
            std::env::args().skip(1).collect::<Vec<_>>()
        ));
        let (quiet, uninstall) = a
            .as_ref()
            .map_or((false, false), |a| (a.quiet, a.uninstall));
        let finish = |log: &mut Log, code: i32, detail: &str| -> i32 {
            log.line(&format!("结束：退出码 {code}"));
            if !quiet && code != ALREADY_RUNNING {
                dialog(&explain(code, uninstall, detail), code == 0, log);
            }
            code
        };
        let Ok(a) = a else {
            return finish(&mut log, 2, "");
        };
        // 同时只运行一个安装包
        let _single =
            match unsafe { CreateMutexW(None, true, &HSTRING::from("Global\\EverShellHostSetup")) }
            {
                Ok(h) if unsafe { GetLastError() } != ERROR_ALREADY_EXISTS => Some(h),
                Ok(h) => {
                    unsafe {
                        let _ = CloseHandle(h);
                    }
                    log.line("已经有一个安装程序在运行，退出");
                    return ALREADY_RUNNING;
                }
                Err(_) => None,
            };
        if MANIFEST.is_empty() || HOST.is_empty() {
            return finish(&mut log, BROKEN, "");
        }
        let dir = match work_dir() {
            Ok(d) => d,
            Err(e) => return finish(&mut log, EXTRACT, &e),
        };
        let code = match extract(&dir, &mut log) {
            Ok(()) => run_child(&dir, &a, &mut log),
            Err((code, e)) => {
                log.line(&format!("解压失败：{e}"));
                Err((code, e))
            }
        };
        let _ = std::fs::remove_dir_all(&dir);
        match code {
            Ok(()) => finish(&mut log, 0, ""),
            Err((c, detail)) => finish(&mut log, c, &detail),
        }
    }

    /// 只许系统和管理员访问的临时目录
    fn work_dir() -> Result<PathBuf, String> {
        let dir = std::env::temp_dir().join(format!("EverShellHostSetup-{}", unsafe {
            GetCurrentProcessId()
        }));
        let _ = std::fs::remove_dir_all(&dir);
        let mut sd = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .map_err(|e| e.to_string())?;
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0,
                bInheritHandle: false.into(),
            };
            let w: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
            let r = CreateDirectoryW(PCWSTR(w.as_ptr()), Some(&sa));
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            r.map_err(|e| format!("{}：{e}", dir.display()))?;
        }
        Ok(dir)
    }

    fn decompress(data: &[u8]) -> Result<Vec<u8>, String> {
        unsafe {
            let mut h = DECOMPRESSOR_HANDLE::default();
            CreateDecompressor(COMPRESS_ALGORITHM_LZMS, None, &mut h).map_err(|e| e.to_string())?;
            let mut need = 0usize;
            let _ = Decompress(
                h,
                Some(data.as_ptr().cast()),
                data.len(),
                None,
                0,
                Some(&mut need),
            );
            let mut out = vec![0u8; need];
            let mut n = 0usize;
            let r = Decompress(
                h,
                Some(data.as_ptr().cast()),
                data.len(),
                Some(out.as_mut_ptr().cast()),
                out.len(),
                Some(&mut n),
            );
            let _ = CloseDecompressor(h);
            r.map_err(|e| e.to_string())?;
            out.truncate(n);
            Ok(out)
        }
    }

    /// 先拷一份自己，再解出两个程序（按 payload.txt 核对大小和 SHA-256）
    fn extract(dir: &Path, log: &mut Log) -> Result<(), (i32, String)> {
        // 第一件事：拷一份自己（装进程序目录，「应用」里的卸载命令用它）。从网络位置启动时这是唯一一次读原来的位置，
        // 越早越好；之后解压用的是已经在内存里的数据（/SWAPRUN:NET 让 Windows 启动时就把整个程序读进本机）
        let me = std::env::current_exe().map_err(|e| (EXTRACT, e.to_string()))?;
        std::fs::copy(&me, dir.join("EverShellHostSetup.exe"))
            .map_err(|e| (EXTRACT, e.to_string()))?;
        log.line("已把安装包拷进本机的临时目录");
        for (name, packed) in [
            ("evershell-host.exe", HOST),
            ("evershell-host-tray.exe", TRAY),
        ] {
            let line = MANIFEST
                .lines()
                .find(|l| l.split(' ').next() == Some(name))
                .ok_or((BROKEN, format!("清单里没有 {name}")))?;
            let mut parts = line.split(' ');
            let (_, size, sum) = (parts.next(), parts.next(), parts.next());
            let data = decompress(packed).map_err(|e| (BROKEN, e))?;
            let actual: [u8; 32] = Sha256::digest(&data).into();
            let actual: String = actual.iter().map(|b| format!("{b:02x}")).collect();
            if size != Some(&data.len().to_string()) || sum != Some(actual.as_str()) {
                return Err((BROKEN, format!("{name} 校验不对")));
            }
            std::fs::write(dir.join(name), &data).map_err(|e| (EXTRACT, e.to_string()))?;
            log.line(&format!("已解出 {name}（{} 字节）", data.len()));
        }
        Ok(())
    }

    fn run_child(dir: &Path, a: &Args, log: &mut Log) -> Result<(), (i32, String)> {
        let mut cmd = Command::new(dir.join("evershell-host.exe"));
        if a.uninstall {
            cmd.arg("uninstall");
        } else {
            cmd.arg("install")
                .arg("--setup")
                .arg(dir.join("EverShellHostSetup.exe"));
            if let Some(p) = &a.port {
                cmd.args(["--port", p]);
            }
        }
        let out = cmd
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .map_err(|e| (EXTRACT, e.to_string()))?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        for l in stdout.lines().chain(stderr.lines()) {
            log.line(&format!("  {l}"));
        }
        let code = out.status.code().unwrap_or(1);
        if code == 0 {
            return Ok(());
        }
        // 被控端在最后一行写「失败：原因」
        let detail = stderr
            .lines()
            .rev()
            .find_map(|l| l.strip_prefix("失败："))
            .unwrap_or("")
            .trim()
            .to_string();
        Err((code, detail))
    }

    /// 系统的提示框。测试用：环境变量 `EVERSHELL_SETUP_DIALOG_SECONDS=N` 时 N 秒后自动关掉（确认它弹得出来、不会卡住）
    fn dialog(text: &str, ok: bool, log: &mut Log) {
        if let Some(secs) = std::env::var("EVERSHELL_SETUP_DIALOG_SECONDS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
        {
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(secs));
                close_own_dialogs();
            });
            log.line(&format!("提示框将在 {secs} 秒后自动关闭（测试）"));
        }
        let flags = if ok {
            MB_OK | MB_ICONINFORMATION
        } else {
            MB_OK | MB_ICONERROR
        };
        unsafe {
            MessageBoxW(
                None,
                &HSTRING::from(text),
                &HSTRING::from(title()),
                flags | MB_SETFOREGROUND,
            );
        }
        log.line("提示框已关闭");
    }

    fn close_own_dialogs() {
        unsafe extern "system" fn each(hwnd: HWND, _: LPARAM) -> BOOL {
            let mut pid = 0u32;
            unsafe {
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid == GetCurrentProcessId() {
                    let mut class = [0u16; 32];
                    let n = GetClassNameW(hwnd, &mut class) as usize;
                    if String::from_utf16_lossy(&class[..n]) == "#32770" {
                        let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                    }
                }
            }
            true.into()
        }
        unsafe {
            let _ = EnumWindows(Some(each), LPARAM(0));
        }
    }
}
