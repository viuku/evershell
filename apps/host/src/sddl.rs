//! 看一个目录、文件的所有者和访问控制「是不是只有系统和管理员组能动」。判断是纯函数，输入是 Windows 给的 SDDL 文字，
//! Mac 上也能测。被控端程序和安装包（`apps/host-setup`，用 `#[path]` 引这一份）共用。
//!
//! 只认我们自己会设的那几种写法，别的一律当作不符合：宁可把没见过的写法判成不可信，也不去猜它的意思。

/// SYSTEM、管理员组在 SDDL 里的两种写法
fn privileged(sid: &str) -> bool {
    matches!(sid, "SY" | "BA" | "S-1-5-18" | "S-1-5-32-544")
}

/// 符合时是 `Ok`，不符合时说明哪里不符合（写进日志和报错，不含账户的 SID）。
///
/// - 所有者是系统或管理员组（所有者不论 ACL 怎么写都能改 ACL）；
/// - ACL 里只有「允许」，而且只给系统和管理员组；
/// - `protected`：不从上级继承（目录要这样；目录里的文件靠继承，不要求）。
pub fn admin_only(sddl: &str, protected: bool) -> Result<(), &'static str> {
    let rest = sddl.strip_prefix("O:").ok_or("读不到所有者")?;
    let dacl = rest.find("D:").ok_or("没有访问控制列表")?;
    let (owner, dacl) = (&rest[..dacl], &rest[dacl + 2..]);
    // 所有者后面可能跟着主要组（`G:`），它不影响访问
    let owner = owner.split("G:").next().unwrap_or_default();
    if !privileged(owner) {
        return Err("所有者不是系统或管理员组");
    }
    let start = dacl.find('(').ok_or("访问控制列表是空的")?;
    let (mut flags, mut aces) = (&dacl[..start], &dacl[start..]);
    let mut is_protected = false;
    while !flags.is_empty() {
        flags = if let Some(r) = flags.strip_prefix("AI").or(flags.strip_prefix("AR")) {
            r
        } else if let Some(r) = flags.strip_prefix('P') {
            is_protected = true;
            r
        } else {
            return Err("访问控制列表的写法不认识");
        };
    }
    if protected && !is_protected {
        return Err("从上级目录继承权限");
    }
    while !aces.is_empty() {
        let body = aces.strip_prefix('(').ok_or("访问控制列表的写法不认识")?;
        let end = body.find(')').ok_or("访问控制列表的写法不认识")?;
        let fields: Vec<&str> = body[..end].split(';').collect();
        // 类型;继承标志;权限;对象;继承对象;给谁
        let ["A", _, _, "", "", who] = fields[..] else {
            return Err("访问控制列表里有不认识的条目");
        };
        if !privileged(who) {
            return Err("系统和管理员组以外的账户有权限");
        }
        aces = &body[end + 1..];
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 装好的电脑上读到的几种写法（2026-12-23）
    #[test]
    fn what_we_set_ourselves_is_accepted() {
        for s in [
            "O:BAG:S-1-5-21-1-2-3-1001D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
            "O:BAG:S-1-5-21-1-2-3-1001D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
            "O:SYG:SYD:P(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)",
            "O:BAD:P(A;OICI;FA;;;SY)",
        ] {
            assert_eq!(admin_only(s, true), Ok(()), "{s}");
        }
        // 目录里的文件：权限是继承来的
        let file = "O:BAG:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)";
        assert_eq!(admin_only(file, false), Ok(()));
        assert!(admin_only(file, true).is_err(), "目录不能靠继承");
    }

    #[test]
    fn anything_else_is_rejected() {
        for s in [
            "",
            "D:P(A;;FA;;;SY)",
            // 所有者是普通账户
            "O:S-1-5-21-1-2-3-1001G:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
            "O:BUD:P(A;OICI;FA;;;SY)",
            // 多给了别人，哪怕只是读
            "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)",
            "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)",
            "O:BAD:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)",
            // 没有访问控制列表就是谁都能改
            "O:BA",
            "O:BAD:NO_ACCESS_CONTROL",
            "O:BAD:P",
            // 不认识的条目、残缺的写法
            "O:BAD:P(D;;FA;;;BU)(A;;FA;;;SY)",
            "O:BAD:P(XA;;FA;;;SY;(a==1))",
            "O:BAD:P(A;;FA;;;SY",
            "O:BAD:P(A;;FA;;;SY)x",
            "O:BAD:X(A;;FA;;;SY)",
            "O:BAD:P(A;;FA;;;SY)S:(AU;;FA;;;WD)",
        ] {
            assert!(admin_only(s, true).is_err(), "{s}");
        }
    }
}
