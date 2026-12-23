//! 安装包放临时文件的地方。安装包是提升后的管理员身份；运行它的用户没提升的程序不能碰到这些文件，不然就能把
//! 「解压好、还没运行」的程序换成自己的，以管理员身份执行（绕过「用户账户控制」）。
//!
//! 原来用 `%TEMP%` 下的一个目录，目录本身只许系统和管理员访问，但上一级归那个用户：对上一级有「删除子项」权限的人
//! 能把整个目录改名挪走，再放一个自己的（2026-12-23 在 Windows 上证实）。现在：
//!
//! - **位置**是 `%SystemRoot%\Temp`（系统接口取路径，不看环境变量）：普通用户能在里面建东西，但动不了别人建的；
//! - 名字随机，**建目录时就带所有者和 ACL**，已经有同名的就换一个名字，不用别人建好的；
//! - 建好后打开并占住，用完之前谁也不能改名、删除，再对着句柄核对一遍。

use std::fs::{self, File};
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::OwnedHandle;
use std::path::{Path, PathBuf};
use std::time::Duration;

use windows::Win32::Storage::FileSystem::{
    CREATE_NEW, FILE_APPEND_DATA, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE, GetDriveTypeW, OPEN_ALWAYS, OPEN_EXISTING, READ_CONTROL, SYNCHRONIZE,
};
use windows::Win32::System::LibraryLoader::{
    GetModuleHandleW, LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories,
};
use windows::Win32::System::ProcessStatus::GetMappedFileNameW;
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::GetCurrentProcess;
use windows::core::HSTRING;

use crate::dirs;

const DIR_SDDL: &str = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
/// 日志让普通用户也能读：安装失败时使用者自己要能打开看
const LOG_SDDL: &str = "O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x120089;;;BU)";
const LOG_NAME: &str = "EverShellHostSetup.log";

/// 之后加载的动态库只从系统目录找（启动时加载的那些由链接参数管，见 build.rs）
pub fn only_system_libraries() {
    let _ = unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) };
}

fn base() -> PathBuf {
    let mut buf = [0u16; 260];
    let n = unsafe { GetSystemWindowsDirectoryW(Some(&mut buf)) } as usize;
    PathBuf::from(std::ffi::OsString::from_wide(&buf[..n.min(buf.len())])).join("Temp")
}

/// 随机的名字，只是为了不容易撞上（安全靠「已经有就失败」）
fn random() -> u64 {
    std::hash::RandomState::new().build_hasher().finish()
}

/// 解压用的临时目录，丢掉时连同里面的东西一起删
pub struct WorkDir {
    path: PathBuf,
    held: Option<OwnedHandle>,
}

impl WorkDir {
    pub fn create() -> Result<Self, String> {
        Self::create_in(&base(), random)
    }

    fn create_in(base: &Path, name: impl Fn() -> u64) -> Result<Self, String> {
        let mut last = String::new();
        for _ in 0..5 {
            let path = base.join(format!("EverShellHostSetup-{:016x}", name()));
            if let Err(e) = dirs::create_dir(&path, DIR_SDDL) {
                last = format!("{}：{e}", path.display());
                continue;
            }
            let held = dirs::open_dir(&path).map_err(|e| format!("{}：{e}", path.display()))?;
            dirs::check(&held).map_err(|e| format!("{} {e}", path.display()))?;
            return Ok(Self { path, held: Some(held) });
        }
        Err(last)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        self.held = None; // 占着就删不掉
        // 刚退出的程序可能还被杀毒软件看着：多试几次
        for _ in 0..5 {
            if fs::remove_dir_all(&self.path).is_ok() || !self.path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
}

/// 打开日志接着写。文件名是固定的，普通用户能抢先放一个：打开后核对是不是我们的，不是就不写日志，也不跟随符号链接、
/// 硬链接去写别处的文件
pub fn open_log() -> Result<File, String> {
    open_log_at(&base().join(LOG_NAME))
}

fn open_log_at(path: &Path) -> Result<File, String> {
    let h = dirs::with_sddl(LOG_SDDL, |sa| {
        dirs::open(
            path,
            FILE_APPEND_DATA.0 | FILE_READ_ATTRIBUTES.0 | READ_CONTROL.0 | SYNCHRONIZE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            OPEN_ALWAYS,
            Some(sa),
        )
    })
    .map_err(|e| e.to_string())?;
    dirs::plain_file(&h)?;
    let sddl = dirs::sddl_of(&h).map_err(|e| e.to_string())?;
    // 除了普通用户只能读的那一条，其余和目录的要求一样
    crate::sddl::admin_only(&sddl.replace("(A;;FR;;;BU)", ""), true)?;
    Ok(File::from(h))
}

/// 把正在运行的这个安装包拷到 `to`。它会装进程序目录、以后卸载时以管理员身份运行，所以必须就是正在运行的这一份：
/// 按路径（`current_exe`）去读的话，使用者单击「是」以后，他的普通程序可以把安装包改名、在原处放一个别的。
///
/// 问系统「本进程的映像现在叫什么名字」，按那个名字打开并占住（不许改名、写入），再问一遍：名字没变就是同一个文件
pub fn copy_self(to: &Path) -> Result<(), String> {
    let mut from = match open_self() {
        Ok(f) => f,
        // 从网络位置启动（远程桌面的共享盘）：映像已经整个读进本机，系统给的名字打不开；那边的文件本来就不归本机管
        Err(_) if on_network() => {
            let me = std::env::current_exe().map_err(|e| e.to_string())?;
            File::open(me).map_err(|e| e.to_string())?
        }
        Err(e) => return Err(e),
    };
    let to = dirs::open(to, 0x4000_0000, FILE_SHARE_READ, CREATE_NEW, None).map_err(|e| e.to_string())?;
    io::copy(&mut from, &mut File::from(to)).map_err(|e| e.to_string())?;
    Ok(())
}

fn open_self() -> Result<File, String> {
    let mut last = String::from("无法确定安装包文件的位置");
    for _ in 0..10 {
        let Some(name) = image_name() else { break };
        // 系统给的是 `\Device\HarddiskVolume3\…`，前面加上这一段就能打开
        let path = PathBuf::from(format!(r"\\?\GLOBALROOT{name}"));
        match dirs::open(&path, FILE_GENERIC_READ.0, FILE_SHARE_READ, OPEN_EXISTING, None) {
            Ok(h) if image_name().as_deref() == Some(name.as_str()) => {
                dirs::kind(&h, false)?;
                return Ok(File::from(h));
            }
            Ok(_) => last = "安装包文件正在被改名".into(),
            Err(e) => last = e.to_string(),
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(last)
}

/// 本进程的映像文件现在的名字（跟着改名走，不是启动时的路径）
fn image_name() -> Option<String> {
    let mut buf = vec![0u16; 32768];
    let n = unsafe {
        let base = GetModuleHandleW(None).ok()?;
        GetMappedFileNameW(GetCurrentProcess(), base.0, &mut buf)
    } as usize;
    (n > 0).then(|| String::from_utf16_lossy(&buf[..n]))
}

fn on_network() -> bool {
    let Ok(me) = std::env::current_exe() else {
        return false;
    };
    match me.components().next() {
        Some(std::path::Component::Prefix(p)) => match p.kind() {
            std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..) => true,
            std::path::Prefix::Disk(d) | std::path::Prefix::VerbatimDisk(d) => {
                let root = HSTRING::from(format!("{}:\\", d as char));
                unsafe { GetDriveTypeW(&root) == 4 } // DRIVE_REMOTE
            }
            _ => false,
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::process::Command;

    use super::*;
    use crate::testuser::{as_ordinary_user, rename_like_an_attacker};

    /// 自己的一个目录，当作 `base`。`user`：建在用户的临时目录里（他对上一级有完全控制），否则建在系统的临时目录里
    struct Lab(PathBuf);

    impl Lab {
        fn new(user: bool) -> Self {
            let up = if user { std::env::temp_dir() } else { base() };
            let dir = up.join(format!("EverShellSetupTest-{:016x}", random()));
            if user {
                fs::create_dir(&dir).unwrap();
            } else {
                // 权限照 %SystemRoot%\Temp（2026-12-23 在 Windows 11 上读到的）
                let sddl = "O:BAD:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;0x100026;;;BU)";
                dirs::create_dir(&dir, sddl).unwrap();
            }
            Self(dir)
        }
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// 真的建在 `%SystemRoot%\Temp`：没提升的同一个用户读不了、写不了、挪不走，占着时管理员也挪不走，用完就没了
    #[test]
    fn an_ordinary_user_cannot_touch_the_work_dir() {
        let work = WorkDir::create().unwrap();
        let dir = work.path().to_path_buf();
        assert!(dir.starts_with(base()));
        fs::write(dir.join("evershell-host.exe"), "x").unwrap();
        let d = dir.clone();
        as_ordinary_user(move || {
            assert!(fs::write(d.join("evershell-host.exe"), "y").is_err());
            assert!(fs::write(d.join("cabinet.dll"), "y").is_err());
            assert!(fs::read_dir(&d).is_err());
            assert!(!rename_like_an_attacker(&d, "EverShellSetupTest-moved"));
        });
        assert!(!rename_like_an_attacker(&dir, "EverShellSetupTest-moved"));
        assert_eq!(fs::read(dir.join("evershell-host.exe")).unwrap(), b"x");
        drop(work);
        assert!(!dir.exists());
    }

    /// 不靠占住句柄，单靠位置和 ACL 也挪不走；对照：原来的位置（用户自己的临时目录）挪得走
    #[test]
    fn the_old_place_could_be_swapped() {
        for user in [true, false] {
            let lab = Lab::new(user);
            let mut work = WorkDir::create_in(&lab.0, random).unwrap();
            work.held = None;
            let dir = work.path().to_path_buf();
            let moved = as_ordinary_user(move || rename_like_an_attacker(&dir, "moved"));
            assert_eq!(moved, user);
        }
    }

    /// 名字被占：换一个，不用别人建好的；一直被占就失败
    #[test]
    fn an_existing_directory_is_never_reused() {
        let lab = Lab::new(false);
        let theirs = lab.0.join(format!("EverShellHostSetup-{:016x}", 1));
        let t = theirs.clone();
        as_ordinary_user(move || {
            fs::create_dir(&t).unwrap();
            fs::write(t.join("evershell-host.exe"), "theirs").unwrap();
        });
        let n = Cell::new(0);
        let work = WorkDir::create_in(&lab.0, || {
            n.set(n.get() + 1);
            n.get()
        })
        .unwrap();
        assert_ne!(work.path(), theirs);
        assert_eq!(fs::read_dir(work.path()).unwrap().count(), 0);
        assert!(WorkDir::create_in(&lab.0, || 1).is_err());
        assert_eq!(fs::read(theirs.join("evershell-host.exe")).unwrap(), b"theirs");
    }

    /// 日志：接着写自己的；别人先放的文件、链接一律不写
    #[test]
    fn the_log_does_not_write_to_someone_elses_file() {
        use std::io::Write;
        let lab = Lab::new(false);
        let log = lab.0.join(LOG_NAME);
        for _ in 0..2 {
            writeln!(open_log_at(&log).unwrap(), "x").unwrap();
        }
        assert_eq!(fs::read(&log).unwrap(), b"x\nx\n");
        let l = log.clone();
        as_ordinary_user(move || {
            assert!(fs::read(&l).is_ok(), "使用者能看");
            assert!(fs::write(&l, "y").is_err());
        });

        let theirs = lab.0.join("theirs.log");
        let t = theirs.clone();
        as_ordinary_user(move || fs::write(t, "theirs").unwrap());
        assert!(open_log_at(&theirs).is_err());
        assert_eq!(fs::read(&theirs).unwrap(), b"theirs");

        let hard = lab.0.join("hard.log");
        fs::hard_link(&log, &hard).unwrap();
        assert!(open_log_at(&hard).is_err());

        let target = lab.0.join("target");
        fs::create_dir(&target).unwrap();
        let junction = lab.0.join("junction.log");
        let out = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&junction).arg(&target).output().unwrap();
        assert!(out.status.success());
        assert!(open_log_at(&junction).is_err());
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        let link = lab.0.join("symlink.log");
        std::os::windows::fs::symlink_file(lab.0.join("made-by-link"), &link).unwrap();
        assert!(open_log_at(&link).is_err());
        assert!(!lab.0.join("made-by-link").exists());
    }

    /// 运行中被改了名、原处放了别的文件：拷的仍是正在运行的那一份
    #[test]
    fn the_copy_is_the_running_image() {
        const CHILD: &str = "EVERSHELL_TEST_COPY_SELF";
        if let Some(to) = std::env::var_os(CHILD) {
            // 子进程：先改掉自己的名字、在原处放一个冒充的，再拷
            let me = std::env::current_exe().unwrap();
            fs::rename(&me, me.with_file_name("renamed.exe")).unwrap();
            fs::write(&me, "impostor").unwrap();
            copy_self(Path::new(&to)).unwrap();
            return;
        }
        let lab = Lab::new(true);
        let exe = lab.0.join("setup.exe");
        let me = std::env::current_exe().unwrap();
        fs::copy(&me, &exe).unwrap();
        let to = lab.0.join("copy.exe");
        let out = Command::new(&exe)
            .args(["--exact", "workdir::tests::the_copy_is_the_running_image"])
            .env(CHILD, &to)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
        assert_eq!(fs::read(&exe).unwrap(), b"impostor");
        assert!(fs::read(&to).unwrap() == fs::read(&me).unwrap());
    }
}
