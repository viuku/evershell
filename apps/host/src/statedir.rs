//! 状态目录 `%ProgramData%\EverShell\Host` 和它的上一级：安装时怎么建、怎么判断已有的能不能用，服务每次启动怎么核对。
//!
//! 里面的已配对列表决定谁不输密码就能控制这台电脑，所以**目录是谁建的**比什么都要紧。`%ProgramData%` 默认许任何用户
//! 在里面建子目录：普通用户能抢在第一次安装之前把 `EverShell`、`Host` 摆好，或者（上一级是他建的话）以后把 `Host` 整个换掉，
//! 里面放一份写着自己公钥的列表（2026-12-23 在 Windows 上证实）。
//!
//! **只看所有者和 ACL 不够**：安装程序、系统服务常在用户的配置文件夹里建目录，所有者是管理员组或系统、用户却有完全控制；
//! 用户把这样的目录挪过来，还能自己把 ACL 改成我们要的样子。DPAPI（本机范围）也不能证明来历，任何用户都能加密。
//! 所以另外留一个别人伪造不出来的凭据：
//!
//! - **信物**（`anchor.bin`）：建目录时在 `Host` 里放 32 个随机字节，把它的 SHA-256 记在
//!   `HKLM\SOFTWARE\EverShell\Host` 的 `StateAnchor`（只有管理员能写）。普通用户读不到信物，就做不出对得上的目录。
//!   没有用目录在磁盘上的编号，Windows 大版本升级搬动文件夹时它可能会变。
//! - **旧版本装的没有信物**：服务已经登记、两级目录和里面每个文件的所有者和 ACL 都是旧版本设的样子，就接纳并补上。
//!   判断在 staterule.rs。
//!
//! **服务每次启动**（[`hold`]）：两级目录都不是重解析点、只有系统和管理员组能动、信物对得上，才读里面的东西；不符合就不启动，
//! 不修、也不当作空的（当作空的会悄悄丢掉「待锁」标记和已配对的设备）。核对用的句柄一直拿到服务停止，期间这两级目录
//! 换不掉，之后按路径读写用到的就是核对过的那个。里面的文件不再逐个核对：只有系统和管理员能往里放东西。

use std::fs;
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::OwnedHandle;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use sha2::{Digest, Sha256};
use windows::Win32::Foundation::ERROR_SHARING_VIOLATION;
use windows::Win32::Storage::FileSystem::{MOVE_FILE_FLAGS, MoveFileExW};
use windows::core::PCWSTR;

use crate::dirs;
use crate::secure::{self, STATE_SDDL};
use crate::staterule::{Anchor, Found, Plan, decide};

const ANCHOR_FILE: &str = "anchor.bin";
const RECORD_KEY: &str = r"SOFTWARE\EverShell\Host";
const RECORD_VALUE: &str = "StateAnchor";

/// 状态目录和它的记录在哪里
pub struct Place {
    /// `…\EverShell`
    parent: PathBuf,
    /// `…\EverShell\Host`
    host: PathBuf,
    hive: winreg::HKEY,
    key: String,
}

/// 占着两级目录：丢掉之前谁也不能把它们改名、删掉
#[derive(Debug)]
pub struct Held {
    _parent: OwnedHandle,
    _host: OwnedHandle,
}

/// 准备好的状态目录
#[derive(Debug)]
pub struct Prepared {
    /// 拿着它，直到不再按路径用这个目录
    pub _held: Held,
    /// 用的是原来的目录（里面的设置、已配对的设备照旧）；否则是刚建的空目录
    pub kept: bool,
    /// 来历不明的旧目录挪到了哪里、为什么
    pub replaced: Option<(PathBuf, String)>,
}

fn hash(anchor: &[u8]) -> String {
    Sha256::digest(anchor).iter().map(|b| format!("{b:02x}")).collect()
}

impl Place {
    /// 正式的位置
    pub fn system() -> Result<Self> {
        let host = secure::state_dir()?;
        let parent = host.parent().context("状态目录没有上一级")?.to_path_buf();
        Ok(Self {
            parent,
            host,
            hive: winreg::enums::HKEY_LOCAL_MACHINE,
            key: RECORD_KEY.into(),
        })
    }

    fn record(&self) -> Option<String> {
        winreg::RegKey::predef(self.hive)
            .open_subkey(&self.key)
            .and_then(|k| k.get_value(RECORD_VALUE))
            .ok()
    }

    fn anchor(&self) -> Anchor {
        let Some(want) = self.record() else {
            return Anchor::NoRecord;
        };
        let mut buf = Vec::new();
        let read = fs::File::open(self.host.join(ANCHOR_FILE)).and_then(|f| f.take(33).read_to_end(&mut buf));
        if read.is_ok() && buf.len() == 32 && hash(&buf) == want {
            Anchor::Match
        } else {
            Anchor::Mismatch
        }
    }

    /// 先放信物、再记录：中途断掉只会让下次安装当作没有记录或对不上，不会把别人的目录认成自己的
    fn set_anchor(&self) -> Result<()> {
        let bytes: [u8; 32] = rand::random();
        let path = self.host.join(ANCHOR_FILE);
        let mut f = fs::File::create(&path).with_context(|| format!("无法写入 {}", path.display()))?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        winreg::RegKey::predef(self.hive)
            .create_subkey(&self.key)
            .and_then(|(k, _)| k.set_value(RECORD_VALUE, &hash(&bytes)))
            .context("无法登记状态目录")
    }

    /// 打开并核对两级目录本身。外层 `None`：上一级不存在
    fn open(&self) -> Option<Result<Held, String>> {
        let one = |p: &Path| {
            // 索引、杀毒软件可能正好开着它、和我们的占用方式冲突：等一会儿，别因此把好的目录当成可疑的
            let mut tries = 0;
            let h = loop {
                match dirs::open_dir(p) {
                    Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION.0 as i32) && tries < 10 => {
                        tries += 1;
                        std::thread::sleep(Duration::from_millis(300));
                    }
                    r => break r?,
                }
            };
            io::Result::Ok(dirs::check(&h).map(|()| h).map_err(|e| format!("{} {e}", p.display())))
        };
        let parent = match one(&self.parent) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return None,
            Err(e) => return Some(Err(format!("无法打开 {}：{e}", self.parent.display()))),
            Ok(Err(e)) => return Some(Err(e)),
            Ok(Ok(h)) => h,
        };
        Some(match one(&self.host) {
            Err(e) => Err(format!("无法打开 {}：{e}", self.host.display())),
            Ok(Err(e)) => Err(e),
            Ok(Ok(host)) => Ok(Held { _parent: parent, _host: host }),
        })
    }

    fn look(&self, service_installed: bool) -> (Plan, Option<Held>) {
        let (found, held) = match self.open() {
            None => (Found::Nothing, None),
            Some(Err(why)) => (Found::Bad(why), None),
            Some(Ok(held)) => {
                let anchor = self.anchor();
                // 只有要接纳旧版本留下的目录时才用得到
                let contents = match anchor {
                    Anchor::NoRecord if service_installed => dirs::check_contents(&self.host),
                    _ => Ok(()),
                };
                (Found::Tight { anchor, service_installed, contents }, Some(held))
            }
        };
        (decide(found), held)
    }

    /// 现有的内容能不能信（安装时在读旧设置之前问）。不改任何东西
    pub fn trusted(&self, service_installed: bool) -> bool {
        matches!(self.look(service_installed).0, Plan::Keep | Plan::Adopt)
    }

    /// 安装、升级时把状态目录准备好（要先停下服务，它占着目录）。返回以后目录一定是只有系统和管理员组能动的，
    /// 里面要么是原来可信的内容，要么是空的
    pub fn prepare(&self, service_installed: bool) -> Result<Prepared> {
        let (plan, held) = self.look(service_installed);
        let replaced = match plan {
            Plan::Keep | Plan::Adopt => {
                let held = held.context("状态目录没有打开")?;
                if plan == Plan::Adopt {
                    self.set_anchor()?;
                }
                return Ok(Prepared { _held: held, kept: true, replaced: None });
            }
            Plan::Create => None,
            Plan::Replace(why) => {
                drop(held);
                let to = self.set_aside().with_context(|| {
                    format!(
                        "{} 来历不明（{why}），也无法移走，可能有程序正在使用它；请重新启动电脑后再试",
                        self.parent.display()
                    )
                })?;
                Some((to, why))
            }
        };
        // 上一级是刚建的、别人动不了，`Host` 建在里面就没有人能抢
        for p in [&self.parent, &self.host] {
            dirs::create_dir(p, STATE_SDDL).with_context(|| format!("无法创建目录 {}", p.display()))?;
        }
        let held = match self.open() {
            Some(Ok(h)) => h,
            Some(Err(e)) => bail!("{e}"),
            None => bail!("刚建好的 {} 不见了", self.parent.display()),
        };
        self.set_anchor()?;
        Ok(Prepared { _held: held, kept: false, replaced })
    }

    /// 把来历不明的 `EverShell` 整个改名挪开（重解析点改的是它自己的名字，不碰它指向的地方）。
    /// 不删：可能是真的状态目录被人改了权限，留给使用者看；空的顺手删掉
    fn set_aside(&self) -> io::Result<PathBuf> {
        // 对方可以在 ACL 里不给管理员权限：带上这两项特权，按备份的方式打开就不受 ACL 限制
        secure::enable_backup_privileges();
        let mut name = self.parent.clone().into_os_string();
        name.push(format!(".untrusted-{:08x}", rand::random::<u32>()));
        let to = PathBuf::from(name);
        let w = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
        let (from, dest) = (w(&self.parent), w(&to));
        // 不带「覆盖」标志：目标已经存在就失败
        unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(dest.as_ptr()), MOVE_FILE_FLAGS(0)) }
            .map_err(dirs::io_error)?;
        let _ = fs::remove_dir(&to);
        Ok(to)
    }

    /// 服务启动时：核对并占住状态目录。不符合就是错误，里面的东西一样也不读
    pub fn hold(&self) -> Result<Held> {
        let held = match self.open() {
            Some(Ok(h)) => h,
            Some(Err(e)) => bail!("状态目录不可信，已拒绝使用：{e}"),
            None => bail!("状态目录 {} 不存在", self.host.display()),
        };
        match self.anchor() {
            Anchor::Match => Ok(held),
            Anchor::NoRecord => bail!("状态目录没有登记，已拒绝使用"),
            Anchor::Mismatch => bail!("状态目录不是安装时建立的那个，已拒绝使用"),
        }
    }

    /// 卸载时删掉状态目录和它的记录。上一级是重解析点时不碰：顺着它走会以管理员身份去删别处的东西
    pub fn remove(&self) -> Result<()> {
        match dirs::open_dir(&self.parent) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("无法打开 {}", self.parent.display())),
            Ok(parent) => {
                dirs::kind(&parent, true).map_err(|e| anyhow!("{} {e}，没有删除", self.parent.display()))?;
                // `remove_dir_all` 自己不跟随重解析点；上一级占着，删的过程中换不掉
                match fs::remove_dir_all(&self.host) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => {
                        return Err(e).with_context(|| format!("无法删除 {}", self.host.display()));
                    }
                    _ => {}
                }
                drop(parent);
                let _ = fs::remove_dir(&self.parent); // 空了才删得掉
            }
        }
        let root = winreg::RegKey::predef(self.hive);
        let _ = root.delete_subkey_all(&self.key);
        if let Some((up, _)) = self.key.rsplit_once('\\') {
            let _ = root.delete_subkey(up); // 还有别的子项时删不掉，正好
        }
        Ok(())
    }

    pub fn exists(&self) -> bool {
        self.host.exists()
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use hp_host::PairedStore;

    use super::*;
    use crate::testuser::{as_ordinary_user, rename_like_an_attacker};

    /// 测试用的一套位置：临时目录里一个和 `%ProgramData%` 权限一样的目录，记录放在当前用户的注册表里，用完都删掉
    struct Lab {
        root: PathBuf,
        data: PathBuf,
        place: Place,
    }

    impl Lab {
        /// 没提升时建不了所有者是管理员组的目录，跳过（Windows 上的测试经 SSH 跑，是提升过的）
        fn new() -> Option<Self> {
            if !secure::elevated() {
                eprintln!("跳过：测试进程没有提升");
                return None;
            }
            let id = format!("EverShellHostTest-{:08x}", rand::random::<u32>());
            let root = std::env::temp_dir().join(&id);
            fs::create_dir(&root).unwrap();
            let data = root.join("ProgramData");
            // 2026-12-23 在 Windows 11 上读到的 %ProgramData% 的 ACL
            let sddl = "O:SYD:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)";
            secure::enable_backup_privileges();
            dirs::create_dir(&data, sddl).unwrap();
            let parent = data.join("EverShell");
            let place = Place {
                host: parent.join("Host"),
                parent,
                hive: winreg::enums::HKEY_CURRENT_USER,
                key: format!(r"Software\{id}\Host"),
            };
            Some(Self { root, data, place })
        }

        /// 管理员的程序在用户的临时目录里留下的目录：所有者是管理员组，用户有完全控制。用户在里面放好伪造的状态
        fn forged(&self) -> PathBuf {
            let dir = self.root.join("left-by-an-installer");
            fs::create_dir(&dir).unwrap();
            let d = dir.clone();
            as_ordinary_user(move || {
                fs::write(d.join("paired.json"), LIST).unwrap();
                fs::write(d.join("identity.bin"), secure::protect(&[7; 32]).unwrap()).unwrap();
            });
            let sddl = dirs::sddl_of(&dirs::open_dir(&dir).unwrap()).unwrap();
            assert!(sddl.starts_with("O:BA"), "所有者应是管理员组：{sddl}");
            dir
        }

        /// 旧版本（2026-12-23 以前）装好的样子：ACL 都对，没有信物
        fn old_version(&self) {
            for p in [&self.place.parent, &self.place.host] {
                dirs::create_dir(p, STATE_SDDL).unwrap();
            }
            fs::write(self.place.host.join("paired.json"), LIST).unwrap();
            fs::create_dir(self.place.host.join("logs")).unwrap();
            fs::write(self.place.host.join("logs").join("service.log"), "x").unwrap();
        }

        fn paired(&self) -> usize {
            hp_host::FilePairedStore::open(self.place.host.join("paired.json"), 32).unwrap().list().len()
        }

        fn user_makes_parent(&self) {
            let p = self.place.parent.clone();
            as_ordinary_user(move || fs::create_dir(p).unwrap());
        }
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
            let key = self.place.key.rsplit_once('\\').unwrap().0;
            let _ = winreg::RegKey::predef(self.place.hive).delete_subkey_all(key);
        }
    }

    const LIST: &str = r#"{"format":"evershell-hp-paired","version":1,"controllers":[{"key":"abababababababababababababababababababababababababababababababab","device":"x","account":"PC\\someone","sid":"S-1-5-21-1-2-3-1001","enrolled_at":1}]}"#;

    fn icacls(path: &Path, args: &[&str]) {
        let out = Command::new("icacls").arg(path).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
    }

    /// 全新安装；服务启动核对得过，占着时谁也挪不走；普通用户进不去、换不掉；再装一次原样保留
    #[test]
    fn a_fresh_directory_is_ours_and_stays_ours() {
        let Some(lab) = Lab::new() else { return };
        let p = lab.place.prepare(false).unwrap();
        assert!(!p.kept && p.replaced.is_none());
        drop(p);
        fs::write(lab.place.host.join("paired.json"), LIST).unwrap();
        let (parent, host) = (lab.place.parent.clone(), lab.place.host.clone());
        as_ordinary_user(move || {
            assert!(fs::read(host.join("paired.json")).is_err());
            assert!(fs::write(host.join("x"), "x").is_err());
            assert!(!rename_like_an_attacker(&host, "Host.old"));
            assert!(!rename_like_an_attacker(&parent, "EverShell.old"));
        });
        let held = lab.place.hold().unwrap();
        // 占着时连管理员也挪不走；放开就行（说明确实是句柄拦的）
        assert!(!rename_like_an_attacker(&lab.place.host, "Host.old"));
        assert!(!rename_like_an_attacker(&lab.place.parent, "EverShell.old"));
        // 占着时里面照常读写、改名
        hp_host::FilePairedStore::open(lab.place.host.join("paired.json"), 32)
            .unwrap()
            .remove(&[0xab; 32])
            .unwrap();
        fs::write(lab.place.host.join("paired.json"), LIST).unwrap();
        drop(held);
        let again = lab.place.prepare(true).unwrap();
        assert!(again.kept);
        assert_eq!(lab.paired(), 1);
        drop(again);
        assert!(rename_like_an_attacker(&lab.place.host, "Host.old"));
        assert!(lab.place.hold().is_err(), "目录不见了不能当作全新的");
    }

    /// 普通用户在第一次安装之前把两级目录都摆好，`Host` 的所有者是管理员组，连 ACL 也改成我们要的样子
    #[test]
    fn a_forged_directory_from_before_the_install_is_not_used() {
        let Some(lab) = Lab::new() else { return };
        let bait = lab.forged();
        lab.user_makes_parent();
        let host = lab.place.host.clone();
        as_ordinary_user(move || fs::rename(bait, host).unwrap());
        // 以前的规则（只看最后一级的所有者，再重设 ACL）认它，里面的列表也读得进来
        secure::ensure_dir(&lab.place.host, STATE_SDDL).unwrap();
        assert_eq!(lab.paired(), 1);
        assert!(lab.place.hold().is_err());
        assert!(!lab.place.trusted(false) && !lab.place.trusted(true));

        let p = lab.place.prepare(false).unwrap();
        assert!(!p.kept);
        let (aside, _) = p.replaced.unwrap();
        assert!(aside.join("Host").join("paired.json").exists(), "挪开，不删");
        assert_eq!(lab.paired(), 0);
        drop(p._held);
        lab.place.hold().unwrap();
    }

    /// 上一级也做得和我们的一模一样（把管理员组所有的目录挪过来再改 ACL）：没有信物，仍然不认
    #[test]
    fn owner_and_acl_alone_do_not_make_it_ours() {
        let Some(lab) = Lab::new() else { return };
        lab.old_version();
        assert!(!lab.place.trusted(false), "没装过服务");
        assert!(lab.place.hold().is_err());
        assert!(!lab.place.prepare(false).unwrap().kept);
        assert_eq!(lab.paired(), 0);
    }

    /// 装好以后（旧版本，上一级是普通用户建的）整个换掉：服务不启动，再装一次也不用里面的内容
    #[test]
    fn swapping_the_directory_later_is_caught() {
        let Some(lab) = Lab::new() else { return };
        lab.user_makes_parent();
        secure::ensure_dir(&lab.place.host, STATE_SDDL).unwrap(); // 旧版本的安装
        lab.place.set_anchor().unwrap(); // 就算有过信物
        let bait = lab.forged();
        let (parent, host) = (lab.place.parent.clone(), lab.place.host.clone());
        as_ordinary_user(move || {
            // 两条路都走得通：只挪 Host，或者连上一级一起换
            assert!(rename_like_an_attacker(&host, "Host.old"));
            fs::rename(&parent, parent.with_file_name("EverShell.old")).unwrap();
            fs::create_dir(&parent).unwrap();
            fs::rename(bait, host).unwrap();
        });
        assert_eq!(lab.paired(), 1);
        assert!(lab.place.hold().is_err());
        assert_eq!(lab.place.anchor(), Anchor::Mismatch);
        assert!(!lab.place.prepare(true).unwrap().kept);
        assert_eq!(lab.paired(), 0);
        lab.place.hold().unwrap();
    }

    /// 从旧版本升级：已配对的设备留着，补上信物以后服务认它
    #[test]
    fn upgrading_from_an_old_version_keeps_the_devices() {
        let Some(lab) = Lab::new() else { return };
        lab.old_version();
        assert!(lab.place.trusted(true));
        let p = lab.place.prepare(true).unwrap();
        assert!(p.kept && p.replaced.is_none());
        assert_eq!(lab.paired(), 1);
        drop(p);
        lab.place.hold().unwrap();
        assert!(lab.place.prepare(true).unwrap().kept);
    }

    /// 旧版本的目录里有一个普通用户的文件：不接纳
    #[test]
    fn an_old_directory_with_a_strangers_file_is_not_adopted() {
        let Some(lab) = Lab::new() else { return };
        lab.old_version();
        let bait = lab.forged();
        fs::rename(bait.join("paired.json"), lab.place.host.join("paired.json")).unwrap();
        assert!(!lab.place.trusted(true));
        assert!(!lab.place.prepare(true).unwrap().kept);
    }

    /// 装好以后有人改了权限（例如在资源管理器里单击「继续」，会给当前用户加一条）：服务不启动，重装时另建
    #[test]
    fn extra_access_is_not_accepted() {
        let Some(lab) = Lab::new() else { return };
        drop(lab.place.prepare(false).unwrap());
        for path in [&lab.place.host, &lab.place.parent] {
            icacls(path, &["/grant", "*S-1-5-32-545:(OI)(CI)R"]);
            assert!(lab.place.hold().is_err());
            icacls(path, &["/remove", "*S-1-5-32-545"]);
            lab.place.hold().unwrap();
        }
        icacls(&lab.place.parent, &["/grant", "*S-1-5-32-545:(OI)(CI)R"]);
        assert!(lab.place.prepare(true).unwrap().replaced.is_some());
    }

    /// 目录联接：安装时改名挪开的是联接自己，不碰它指向的地方；卸载时也不顺着它删
    #[test]
    fn junctions_are_not_followed() {
        let Some(lab) = Lab::new() else { return };
        let victim = lab.root.join("victim");
        fs::create_dir_all(victim.join("Host")).unwrap();
        fs::write(victim.join("Host").join("keep.txt"), "x").unwrap();
        let link = |at: &Path, to: &Path| {
            let out = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(at).arg(to).output().unwrap();
            assert!(out.status.success());
        };
        link(&lab.place.parent, &victim);
        assert!(lab.place.exists());
        assert!(lab.place.hold().is_err());
        assert!(lab.place.remove().is_err());
        assert!(victim.join("Host").join("keep.txt").exists());

        let p = lab.place.prepare(true).unwrap();
        assert!(!p.kept);
        drop(p);
        assert_eq!(fs::read_dir(&victim).unwrap().count(), 1, "没有往里写");
        assert!(victim.join("Host").join("keep.txt").exists());

        // 只有 Host 是联接
        fs::remove_dir_all(&lab.place.host).unwrap();
        link(&lab.place.host, &victim);
        assert!(lab.place.hold().is_err());
        lab.place.remove().unwrap();
        assert!(!lab.place.parent.exists());
        assert!(victim.join("Host").join("keep.txt").exists());
    }

    /// 对方在 ACL 里不给管理员权限，或者占着里面的文件：前一种照样挪得开，后一种报错、不用它
    #[test]
    fn a_hostile_acl_does_not_block_the_install_but_an_open_file_does() {
        let Some(lab) = Lab::new() else { return };
        lab.user_makes_parent();
        let (parent, file) = (lab.place.parent.clone(), lab.place.parent.join("busy"));
        as_ordinary_user(move || {
            fs::write(&file, "x").unwrap();
            icacls_as_user(&parent);
        });
        let busy = {
            secure::enable_backup_privileges();
            dirs::open(
                &lab.place.parent.join("busy"),
                windows::Win32::Storage::FileSystem::FILE_GENERIC_READ.0,
                windows::Win32::Storage::FileSystem::FILE_SHARE_READ,
                windows::Win32::Storage::FileSystem::OPEN_EXISTING,
                None,
            )
            .unwrap()
        };
        assert!(lab.place.prepare(false).is_err());
        assert!(!lab.place.exists());
        drop(busy);
        assert!(!lab.place.prepare(false).unwrap().kept);
        let aside = fs::read_dir(&lab.data)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("EverShell.untrusted-"))
            .count();
        assert_eq!(aside, 1);
    }

    /// 只留「所有者」自己的权限，管理员组、系统都不给
    fn icacls_as_user(path: &Path) {
        // 子进程用的是本进程的令牌（提升的），所以不用 icacls，直接设
        use windows::Win32::Security::Authorization::{SE_FILE_OBJECT, SetNamedSecurityInfoW};
        use windows::Win32::Security::{
            ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION,
            PSECURITY_DESCRIPTOR,
        };
        let w: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        dirs::with_sddl("D:P(A;OICI;FA;;;OW)", |sa| unsafe {
            let (mut present, mut defaulted) = (false.into(), false.into());
            let mut dacl: *mut ACL = std::ptr::null_mut();
            GetSecurityDescriptorDacl(PSECURITY_DESCRIPTOR(sa.lpSecurityDescriptor), &mut present, &mut dacl, &mut defaulted)?;
            SetNamedSecurityInfoW(
                PCWSTR(w.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(dacl),
                None,
            )
            .ok()
        })
        .unwrap();
    }

    /// 别的程序短时间开着目录：等它关掉，不把好的目录当成可疑的
    #[test]
    fn a_program_briefly_holding_the_directory_is_waited_for() {
        use windows::Win32::Storage::FileSystem::{FILE_LIST_DIRECTORY, FILE_SHARE_NONE, OPEN_EXISTING};
        let Some(lab) = Lab::new() else { return };
        drop(lab.place.prepare(false).unwrap());
        let busy = dirs::open(&lab.place.host, FILE_LIST_DIRECTORY.0, FILE_SHARE_NONE, OPEN_EXISTING, None).unwrap();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            drop(busy);
        });
        assert!(lab.place.prepare(true).unwrap().kept);
        t.join().unwrap();
    }

    /// 卸载删干净目录和记录；没装过也不报错
    #[test]
    fn removing_leaves_nothing_behind() {
        let Some(lab) = Lab::new() else { return };
        lab.place.remove().unwrap();
        drop(lab.place.prepare(false).unwrap());
        lab.place.remove().unwrap();
        assert!(!lab.place.parent.exists() && lab.place.record().is_none());
    }
}
