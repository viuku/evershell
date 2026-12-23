//! 安装、升级时怎么对待已经存在的状态目录：判断是纯函数，Mac 上也能测。看到的情况由 statedir.rs 收集。

/// 目录里的信物和注册表里的记录对得上吗（见 statedir.rs 开头）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Anchor {
    /// 对得上：这个目录是我们建的（或者以前接纳过的）
    Match,
    /// 注册表里没有记录：没装过，或者装的是 2026-12-23 以前的旧版本
    NoRecord,
    /// 有记录、对不上：目录被换过
    Mismatch,
}

/// 看到的情况
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Found {
    /// 上一级 `EverShell` 不存在
    Nothing,
    /// 上一级或 `Host` 不符合要求（写明哪里不符合），或者只有上一级、没有 `Host`
    Bad(String),
    /// 两级目录本身都符合要求
    Tight {
        anchor: Anchor,
        /// 服务已经登记在这台电脑上（只有管理员能登记）
        service_installed: bool,
        /// `Host` 里的东西是不是也都只有系统和管理员组能动
        contents: Result<(), String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// 新建
    Create,
    /// 照用
    Keep,
    /// 旧版本留下的，符合旧版本设的样子：照用，并补上信物
    Adopt,
    /// 来历不明：整个 `EverShell` 挪开，另建新的，里面的内容一概不用
    Replace(String),
}

pub fn decide(found: Found) -> Plan {
    match found {
        Found::Nothing => Plan::Create,
        Found::Bad(why) => Plan::Replace(why),
        Found::Tight { anchor: Anchor::Match, .. } => Plan::Keep,
        Found::Tight { anchor: Anchor::Mismatch, .. } => {
            Plan::Replace("不是安装时建立的那个目录".into())
        }
        Found::Tight { anchor: Anchor::NoRecord, service_installed: false, .. } => {
            Plan::Replace("这台电脑上没有安装过组件，目录来历不明".into())
        }
        Found::Tight { anchor: Anchor::NoRecord, service_installed: true, contents } => match contents {
            Ok(()) => Plan::Adopt,
            Err(why) => Plan::Replace(why),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tight(anchor: Anchor, service_installed: bool, contents: Result<(), String>) -> Plan {
        decide(Found::Tight { anchor, service_installed, contents })
    }

    #[test]
    fn a_directory_of_ours_is_kept() {
        assert_eq!(decide(Found::Nothing), Plan::Create);
        for installed in [true, false] {
            // 卸载时用 --keep-state 留下的：服务不在，信物对得上
            assert_eq!(tight(Anchor::Match, installed, Ok(())), Plan::Keep);
        }
        // 从旧版本升级：没有记录，服务在，里面的东西也都对
        assert_eq!(tight(Anchor::NoRecord, true, Ok(())), Plan::Adopt);
    }

    #[test]
    fn anything_of_unknown_origin_is_replaced() {
        let replaced = |p: Plan| matches!(p, Plan::Replace(_));
        assert!(replaced(decide(Found::Bad("所有者不对".into()))));
        // 所有者和 ACL 都能事先做得像模像样，没装过就不认
        assert!(replaced(tight(Anchor::NoRecord, false, Ok(()))));
        assert!(replaced(tight(Anchor::NoRecord, true, Err("文件的所有者不对".into()))));
        for installed in [true, false] {
            assert!(replaced(tight(Anchor::Mismatch, installed, Ok(()))));
        }
    }
}
