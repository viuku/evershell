//! 「待锁」标记：把远程桌面会话接到屏幕上之前写进状态目录，兜底（[`crate::unattended`]）办完了删掉。兜底只在服务的内存里，
//! 服务在这中间崩溃的话，重新启动时靠它接着办。
//!
//! 内容只有会话号、那次登录的时刻、写下的时刻，不含账户名。**认的是同一次登录，不只是会话号**：电脑重新启动以后会话号会重新
//! 用上，这时屏幕上的会话 1 是使用者自己登录的，不该去锁它。
//!
//! 能不能接着办是纯函数（[`Marker::recover`]），看到的情况由服务给。

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// 状态目录里的文件名
pub const FILE: &str = "pending-lock.json";
const FORMAT: &str = "evershell-host-pending-lock";

/// 比这更旧的标记只删不锁。服务崩溃后系统 5～30 秒就把它拉起来，一小时足够；再久，坐在电脑前的人多半已经在用了
pub const STALE: Duration = Duration::from_secs(60 * 60);
/// 写下标记以后这么久之内，桌面还不在屏幕上也再等等：服务崩溃时接管可能还没做完，系统会接着做完它
pub const ARRIVING: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Marker {
    format: String,
    version: u32,
    pub session: u32,
    /// 那次登录的时刻（系统给的原值，1601 年起的 100 纳秒数）
    pub logon_time: i64,
    /// 写下的时刻（Unix 秒）
    pub at: u64,
}

/// 服务启动时发现标记以后怎么办
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    /// 现在说不准，过一会儿再看
    Wait,
    /// 那个桌面在屏幕上：接着办（[`crate::Unattended::resume`]），办完再删
    Resume,
    /// 只删（为什么，给日志）
    Discard(&'static str),
}

impl Marker {
    pub fn new(session: u32, logon_time: i64, at: u64) -> Self {
        Self { format: FORMAT.into(), version: 1, session, logon_time, at }
    }

    /// `console` 是屏幕上的会话号（正在切换是 `None`）；`logon_time` 是标记里那个会话现在的登录时刻（会话没了、读不到是 `None`）
    pub fn recover(&self, now: u64, console: Option<u32>, logon_time: Option<i64>) -> Recovery {
        // 时钟往回拨了的当作刚写下
        let age = Duration::from_secs(now.saturating_sub(self.at));
        if age >= STALE {
            return Recovery::Discard("标记过旧");
        }
        if logon_time.is_some_and(|t| t != self.logon_time) {
            return Recovery::Discard("那次登录已经结束");
        }
        match console {
            // 读不到登录时刻的，宁可多锁一次
            Some(c) if c == self.session => Recovery::Resume,
            None => Recovery::Wait,
            Some(_) if age < ARRIVING => Recovery::Wait,
            Some(_) => Recovery::Discard("该桌面不在屏幕上"),
        }
    }

    /// 写进 `dir`：先写临时文件、刷到盘上，再改名
    pub fn write(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = dir.join(format!("{FILE}.tmp"));
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&serde_json::to_vec(self)?)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, dir.join(FILE))
    }

    /// 没有是 `Ok(None)`；读不懂是错误（由调用方删掉）
    pub fn read(dir: &Path) -> std::io::Result<Option<Self>> {
        let bytes = match std::fs::read(dir.join(FILE)) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let m: Self = serde_json::from_slice(&bytes)?;
        if m.format != FORMAT || m.version != 1 {
            return Err(std::io::Error::other("格式或版本不认识"));
        }
        Ok(Some(m))
    }

    /// 删掉。本来就没有也算成功
    pub fn remove(dir: &Path) -> std::io::Result<()> {
        match std::fs::remove_file(dir.join(FILE)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOGON: i64 = 134_000_000_000_000_000;

    #[test]
    fn written_read_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Marker::read(dir.path()).unwrap(), None);
        Marker::remove(dir.path()).unwrap();
        let m = Marker::new(3, LOGON, 1000);
        m.write(dir.path()).unwrap();
        assert_eq!(Marker::read(dir.path()).unwrap(), Some(m));
        // 再写一次是换掉
        let m = Marker::new(4, LOGON, 2000);
        m.write(dir.path()).unwrap();
        assert_eq!(Marker::read(dir.path()).unwrap(), Some(m));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "不留临时文件");
        Marker::remove(dir.path()).unwrap();
        assert_eq!(Marker::read(dir.path()).unwrap(), None);
        // 写不进去要让调用方知道（它据此不接管）
        assert!(Marker::new(3, LOGON, 0).write(&dir.path().join("没有这个目录")).is_err());
    }

    #[test]
    fn unreadable_markers_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let good = serde_json::to_string(&Marker::new(3, LOGON, 1000)).unwrap();
        for bad in [String::new(), "{}".into(), good.replace("\"version\":1", "\"version\":2"), good.replace(FORMAT, "x"), good.replace("\"at\"", "\"who\"")] {
            assert_ne!(bad, good);
            std::fs::write(dir.path().join(FILE), bad).unwrap();
            assert!(Marker::read(dir.path()).is_err());
        }
    }

    #[test]
    fn what_to_do_with_a_leftover_marker() {
        let m = Marker::new(1, LOGON, 10_000);
        let same = Some(LOGON);
        // 服务刚崩溃完又起来，桌面还在屏幕上
        assert_eq!(m.recover(10_010, Some(1), same), Recovery::Resume);
        assert_eq!(m.recover(10_010, Some(1), None), Recovery::Resume, "读不到登录时刻：宁可多锁");
        assert_eq!(m.recover(9_000, Some(1), same), Recovery::Resume, "时钟往回拨了");
        // 屏幕正在切换、接管还没做完
        assert_eq!(m.recover(10_010, None, same), Recovery::Wait);
        assert_eq!(m.recover(10_119, Some(2), same), Recovery::Wait);
        assert_eq!(m.recover(10_120, None, same), Recovery::Wait);
        // 被远程桌面接走了、注销了、切换了用户
        assert!(matches!(m.recover(10_120, Some(2), same), Recovery::Discard(_)));
        assert!(matches!(m.recover(10_120, Some(2), None), Recovery::Discard(_)));
        // 电脑重新启动过：会话号一样，不是那次登录
        assert!(matches!(m.recover(10_060, Some(1), Some(LOGON + 1)), Recovery::Discard(_)));
        // 过旧
        assert_eq!(m.recover(13_599, Some(1), same), Recovery::Resume);
        assert!(matches!(m.recover(13_600, Some(1), same), Recovery::Discard(_)));
    }
}
