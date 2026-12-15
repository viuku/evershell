//! 服务器在 SSH 标识行里自报的软件和版本（如 `SSH-2.0-OpenSSH_7.4`、`SSH-2.0-dropbear_2019.78`）。
//!
//! 这是服务器自己说的，想写什么都行：只用来把报错说得更具体（比如老 Dropbear 不认 Ed25519 私钥），
//! 不据此做任何安全上的决定。

use russh::keys::Algorithm;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Software {
    /// OpenSSH，版本号取前两段，如 7.4、10.0
    OpenSsh(u32, u32),
    /// Dropbear，版本号如 2019.78；很老的是 0.52 这种
    Dropbear(u32, u32),
}

impl Software {
    /// 认出常见的两种；别的软件、没写版本号的返回 None
    pub(crate) fn parse(id: &str) -> Option<Self> {
        let rest = id.strip_prefix("SSH-2.0-").or_else(|| id.strip_prefix("SSH-1.99-"))?;
        let (name, version) = if let Some(v) = rest.strip_prefix("OpenSSH_for_Windows_") {
            ("OpenSSH", v)
        } else {
            rest.split_once('_')?
        };
        let version: String = version.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let mut parts = version.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        match name {
            "OpenSSH" => Some(Self::OpenSsh(major, minor)),
            "dropbear" => Some(Self::Dropbear(major, minor)),
            _ => None,
        }
    }

    /// 这个版本认不认这种私钥（拿它的公钥登录）。RSA 都认；Ed25519、ECDSA 看版本：
    /// OpenSSH 5.7 起认 ECDSA、6.5 起认 Ed25519；Dropbear 2013.62 起认 ECDSA、2020.79 起认 Ed25519
    pub(crate) fn accepts(self, key: &Algorithm) -> bool {
        let since = match (self, key) {
            (Self::OpenSsh(..), Algorithm::Ed25519) => (6, 5),
            (Self::OpenSsh(..), Algorithm::Ecdsa { .. }) => (5, 7),
            (Self::Dropbear(..), Algorithm::Ed25519) => (2020, 79),
            (Self::Dropbear(..), Algorithm::Ecdsa { .. }) => (2013, 62),
            _ => return true,
        };
        self.version() >= since
    }

    fn version(self) -> (u32, u32) {
        match self {
            Self::OpenSsh(a, b) | Self::Dropbear(a, b) => (a, b),
        }
    }

    /// 给用户看的名字，如「OpenSSH 7.4」「Dropbear 2019.78」。用解析出的数字拼，不带服务器给的原文
    pub(crate) fn label(self) -> String {
        match self {
            Self::OpenSsh(a, b) => format!("OpenSSH {a}.{b}"),
            Self::Dropbear(a, b) => format!("Dropbear {a}.{b:02}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use russh::keys::EcdsaCurve;

    use super::*;

    const ECDSA: Algorithm = Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 };

    #[test]
    fn parses_common_servers() {
        assert_eq!(Software::parse("SSH-2.0-OpenSSH_7.4"), Some(Software::OpenSsh(7, 4)));
        assert_eq!(Software::parse("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.5"), Some(Software::OpenSsh(9, 6)));
        assert_eq!(Software::parse("SSH-2.0-OpenSSH_for_Windows_8.1"), Some(Software::OpenSsh(8, 1)));
        assert_eq!(Software::parse("SSH-2.0-dropbear_2019.78"), Some(Software::Dropbear(2019, 78)));
        assert_eq!(Software::parse("SSH-2.0-dropbear_0.52"), Some(Software::Dropbear(0, 52)));
        assert_eq!(Software::parse("SSH-1.99-OpenSSH_3.9p1"), Some(Software::OpenSsh(3, 9)));
        // 认不出的、没写版本的
        assert_eq!(Software::parse("SSH-2.0-dropbear"), None);
        assert_eq!(Software::parse("SSH-2.0-Cisco-1.25"), None);
        assert_eq!(Software::parse("SSH-2.0-HUAWEI-1.5"), None);
        assert_eq!(Software::parse("SSH-2.0-Go"), None);
        assert_eq!(Software::parse("garbage"), None);
    }

    #[test]
    fn key_types_by_version() {
        let old_dropbear = Software::Dropbear(2019, 78);
        assert!(!old_dropbear.accepts(&Algorithm::Ed25519));
        assert!(old_dropbear.accepts(&ECDSA));
        assert!(old_dropbear.accepts(&Algorithm::Rsa { hash: None }));
        assert!(Software::Dropbear(2020, 79).accepts(&Algorithm::Ed25519));
        assert!(!Software::Dropbear(2013, 60).accepts(&ECDSA));
        assert!(!Software::OpenSsh(6, 4).accepts(&Algorithm::Ed25519));
        assert!(Software::OpenSsh(6, 5).accepts(&Algorithm::Ed25519));
        assert!(Software::OpenSsh(10, 0).accepts(&Algorithm::Ed25519));
        assert!(!Software::OpenSsh(5, 3).accepts(&ECDSA));
    }

    #[test]
    fn labels_use_parsed_numbers() {
        assert_eq!(Software::OpenSsh(7, 4).label(), "OpenSSH 7.4");
        assert_eq!(Software::Dropbear(2019, 78).label(), "Dropbear 2019.78");
        assert_eq!(Software::Dropbear(2020, 9).label(), "Dropbear 2020.09");
    }
}
