//! 谁可以登记：照远程桌面的规矩，管理员组或「远程桌面用户」组；拒绝匿名、来宾。
//!
//! 判断只看令牌里的 SID 和组属性，和平台无关，放在这里好在 Mac 上测；Windows 那边（`windows.rs`）
//! 只负责把令牌里的东西按原样读出来交给 [`check_token`]。
//!
//! **「用户账户控制」过滤过的令牌**：本地管理员账户（内置 Administrator 除外）从网络登录时，
//! 默认（`LocalAccountTokenFilterPolicy` = 0）拿到的是过滤过的令牌，管理员组还在，但只标成
//! 「仅用于拒绝」（`SE_GROUP_USE_FOR_DENY_ONLY`），不是「已启用」。远程桌面照样允许这类账户登录，
//! 所以管理员组「已启用」或「仅用于拒绝」都算是成员。「远程桌面用户」组不会被这样过滤，只认「已启用」。

use crate::server::AuthFailure;

/// `SE_GROUP_ENABLED`
pub const GROUP_ENABLED: u32 = 0x4;
/// `SE_GROUP_USE_FOR_DENY_ONLY`
pub const GROUP_DENY_ONLY: u32 = 0x10;

/// 解析过的 SID（MS-DTYP 2.4.2.2）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sid {
    pub authority: u64,
    pub subs: Vec<u32>,
}

impl Sid {
    /// 按二进制格式解析：版本 1、子授权个数、6 字节大端的标识机构、子授权（各 4 字节小端）。必须正好用完
    pub fn from_bytes(b: &[u8]) -> Option<Self> {
        let (&rev, rest) = b.split_first()?;
        let (&count, rest) = rest.split_first()?;
        if rev != 1 || count > 15 || rest.len() != 6 + 4 * usize::from(count) {
            return None;
        }
        let mut auth = [0u8; 8];
        auth[2..].copy_from_slice(&rest[..6]);
        let subs = rest[6..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| u32::from_le_bytes(*c))
            .collect();
        Some(Self {
            authority: u64::from_be_bytes(auth),
            subs,
        })
    }

    fn is(&self, authority: u64, subs: &[u32]) -> bool {
        self.authority == authority && self.subs == subs
    }

    /// S-1-5-21-x-y-z-RID 这种账户域里的 SID，返回 RID
    fn domain_rid(&self) -> Option<u32> {
        match self.subs.as_slice() {
            [21, _, _, _, rid] if self.authority == 5 => Some(*rid),
            _ => None,
        }
    }
}

impl std::fmt::Display for Sid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "S-1-{}", self.authority)?;
        for s in &self.subs {
            write!(f, "-{s}")?;
        }
        Ok(())
    }
}

const NT: u64 = 5;
const BUILTIN: u32 = 32;
const ADMINISTRATORS: u32 = 544;
const GUESTS: u32 = 546;
const REMOTE_DESKTOP_USERS: u32 = 555;
const ANONYMOUS: u32 = 7;
const RID_GUEST: u32 = 501;
const RID_DOMAIN_GUESTS: u32 = 514;

/// 判断一个已验证过密码的令牌能不能登记。`groups` 是令牌里的组 SID 和属性（`SID_AND_ATTRIBUTES` 原样）
pub fn check_token(user: &Sid, groups: &[(Sid, u32)]) -> Result<(), AuthFailure> {
    // 匿名、来宾账户：不管在哪个组里都拒绝
    if user.is(NT, &[ANONYMOUS]) || user.domain_rid() == Some(RID_GUEST) {
        return Err(AuthFailure::NotAllowed);
    }
    let mut allowed = false;
    for (sid, attrs) in groups {
        let enabled = attrs & GROUP_ENABLED != 0;
        let deny_only = attrs & GROUP_DENY_ONLY != 0;
        // 在来宾组里（启用的）就拒绝，即使同时在管理员组里：宁可保守
        if enabled
            && (sid.is(NT, &[BUILTIN, GUESTS]) || sid.domain_rid() == Some(RID_DOMAIN_GUESTS))
        {
            return Err(AuthFailure::NotAllowed);
        }
        if sid.is(NT, &[ANONYMOUS]) && enabled {
            return Err(AuthFailure::NotAllowed);
        }
        if sid.is(NT, &[BUILTIN, ADMINISTRATORS]) && (enabled || deny_only) {
            allowed = true;
        }
        if sid.is(NT, &[BUILTIN, REMOTE_DESKTOP_USERS]) && enabled && !deny_only {
            allowed = true;
        }
    }
    if allowed {
        Ok(())
    } else {
        Err(AuthFailure::NotAllowed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sid(s: &str) -> Sid {
        let mut parts = s.strip_prefix("S-1-").unwrap().split('-');
        let authority = parts.next().unwrap().parse().unwrap();
        Sid {
            authority,
            subs: parts.map(|p| p.parse().unwrap()).collect(),
        }
    }

    const USER: &str = "S-1-5-21-1000-2000-3000-1001";
    const USERS: (&str, u32) = ("S-1-5-32-545", GROUP_ENABLED);

    fn check(user: &str, groups: &[(&str, u32)]) -> Result<(), AuthFailure> {
        let groups: Vec<_> = groups.iter().map(|(s, a)| (sid(s), *a)).collect();
        check_token(&sid(user), &groups)
    }

    #[test]
    fn administrators_and_remote_desktop_users_are_allowed() {
        assert_eq!(
            check(USER, &[USERS, ("S-1-5-32-544", GROUP_ENABLED)]),
            Ok(())
        );
        assert_eq!(
            check(USER, &[USERS, ("S-1-5-32-555", GROUP_ENABLED)]),
            Ok(())
        );
    }

    #[test]
    fn uac_filtered_administrators_are_allowed() {
        // 网络登录的本地管理员：管理员组只是「仅用于拒绝」
        assert_eq!(
            check(USER, &[USERS, ("S-1-5-32-544", GROUP_DENY_ONLY)]),
            Ok(())
        );
    }

    #[test]
    fn plain_users_are_not_allowed() {
        assert_eq!(check(USER, &[USERS]), Err(AuthFailure::NotAllowed));
        assert_eq!(check(USER, &[]), Err(AuthFailure::NotAllowed));
        // 「远程桌面用户」组被标成仅用于拒绝（受限令牌）：不算
        assert_eq!(
            check(USER, &[USERS, ("S-1-5-32-555", GROUP_DENY_ONLY)]),
            Err(AuthFailure::NotAllowed)
        );
        // 组在但既没启用也不是仅用于拒绝：不算
        assert_eq!(
            check(USER, &[("S-1-5-32-544", 0)]),
            Err(AuthFailure::NotAllowed)
        );
    }

    #[test]
    fn guests_and_anonymous_are_refused_even_if_admin() {
        let admin = ("S-1-5-32-544", GROUP_ENABLED);
        assert_eq!(check("S-1-5-7", &[admin]), Err(AuthFailure::NotAllowed));
        assert_eq!(
            check("S-1-5-21-1000-2000-3000-501", &[admin]),
            Err(AuthFailure::NotAllowed)
        );
        assert_eq!(
            check(USER, &[admin, ("S-1-5-32-546", GROUP_ENABLED)]),
            Err(AuthFailure::NotAllowed)
        );
        assert_eq!(
            check(
                USER,
                &[admin, ("S-1-5-21-1000-2000-3000-514", GROUP_ENABLED)]
            ),
            Err(AuthFailure::NotAllowed)
        );
        assert_eq!(
            check(USER, &[admin, ("S-1-5-7", GROUP_ENABLED)]),
            Err(AuthFailure::NotAllowed)
        );
    }

    #[test]
    fn sid_binary_round_trip() {
        // S-1-5-32-544 的二进制
        let b = [1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x20, 0x02, 0, 0];
        let s = Sid::from_bytes(&b).unwrap();
        assert_eq!(s.to_string(), "S-1-5-32-544");
        assert!(Sid::from_bytes(&b[..b.len() - 1]).is_none());
        let mut bad = b;
        bad[0] = 2;
        assert!(Sid::from_bytes(&bad).is_none());
        assert!(Sid::from_bytes(&[]).is_none());
        let mut long = b.to_vec();
        long.push(0);
        assert!(Sid::from_bytes(&long).is_none());
    }
}
