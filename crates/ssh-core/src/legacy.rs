//! 旧加密算法（docs/specs/legacy-algorithms.md）。只有老交换机、路由器、嵌入式设备还只支持它们。
//!
//! 默认不提；连接设置勾了「允许旧加密算法」（[`crate::ConnectConfig::legacy_algorithms`]）才追加在 russh 默认列表
//! 每一类的后面，和 OpenSSH 的 `KexAlgorithms +…` 一样：协商按客户端的顺序取第一个双方都有的，
//! 服务器支持新算法时照旧用新算法。用到了哪些（ECDH 不算）连上后交给界面，状态栏标黄。

use russh::keys::Algorithm;
use russh::{AlgorithmKind, Names, Preferred, cipher, kex, mac};
use serde::Serialize;

/// 旧算法属于哪一类，界面按它写「密钥交换」「主机密钥」「加密」「校验」
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LegacyKind {
    Kex,
    HostKey,
    Cipher,
    Mac,
}

impl LegacyKind {
    /// 报错里用的叫法，和 text.rs 里协商失败的说法一致
    pub fn label(self) -> &'static str {
        match self {
            Self::Kex => "密钥交换算法",
            Self::HostKey => "主机密钥算法",
            Self::Cipher => "加密算法",
            Self::Mac => "消息校验（MAC）算法",
        }
    }

    fn from_russh(kind: &AlgorithmKind) -> Option<Self> {
        match kind {
            AlgorithmKind::Kex => Some(Self::Kex),
            AlgorithmKind::Key => Some(Self::HostKey),
            AlgorithmKind::Cipher => Some(Self::Cipher),
            AlgorithmKind::Mac => Some(Self::Mac),
            AlgorithmKind::Compression => None,
        }
    }
}

/// 这次连接用到的一个旧算法
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LegacyAlgorithm {
    pub kind: LegacyKind,
    pub name: String,
}

/// ECDH 本身不算弱（OpenSSH 默认就带），只是 russh 的默认列表里没有；用到它不标
const ECDH_KEX: [kex::Name; 3] = [kex::ECDH_SHA2_NISTP256, kex::ECDH_SHA2_NISTP384, kex::ECDH_SHA2_NISTP521];
/// 带 SHA-1 的密钥交换，弱的排后面
const WEAK_KEX: [kex::Name; 3] = [kex::DH_G14_SHA1, kex::DH_GEX_SHA1, kex::DH_G1_SHA1];
const CIPHERS: [cipher::Name; 4] = [cipher::AES_256_CBC, cipher::AES_192_CBC, cipher::AES_128_CBC, cipher::TRIPLE_DES_CBC];
const MACS: [mac::Name; 2] = [mac::HMAC_SHA1_ETM, mac::HMAC_SHA1];
const HOST_KEYS: [Algorithm; 1] = [Algorithm::Dsa];

/// 在 `preferred` 每一类的后面追加旧算法，已有的不重复加
pub(crate) fn append(preferred: &mut Preferred) {
    fn extend<T: Clone + PartialEq>(list: &mut std::borrow::Cow<'static, [T]>, more: &[T]) {
        let mut out = list.to_vec();
        for m in more {
            if !out.contains(m) {
                out.push(m.clone());
            }
        }
        *list = out.into();
    }
    extend(&mut preferred.kex, &ECDH_KEX);
    extend(&mut preferred.kex, &WEAK_KEX);
    extend(&mut preferred.key, &HOST_KEYS);
    extend(&mut preferred.cipher, &CIPHERS);
    extend(&mut preferred.mac, &MACS);
}

/// 某一类里我们追加的算法名（含 ECDH）
fn names(kind: LegacyKind) -> Vec<&'static str> {
    match kind {
        LegacyKind::Kex => ECDH_KEX.iter().chain(&WEAK_KEX).map(|n| n.as_ref()).collect(),
        LegacyKind::HostKey => HOST_KEYS.iter().map(|a| a.as_str()).collect(),
        LegacyKind::Cipher => CIPHERS.iter().map(|n| n.as_ref()).collect(),
        LegacyKind::Mac => MACS.iter().map(|n| n.as_ref()).collect(),
    }
}

/// 开关没开时协商失败：服务器给的这一类里有我们追加的旧算法，就是“打开就能连”，
/// 返回类别和服务器给的那几个旧算法（已清理、最多 6 个）；没有返回 None，照旧报原来的错
pub(crate) fn needed(e: &russh::Error) -> Option<(LegacyKind, Vec<String>)> {
    let russh::Error::NoCommonAlgo { kind, theirs, .. } = e else { return None };
    let kind = LegacyKind::from_russh(kind)?;
    let ours = names(kind);
    let offered: Vec<String> = theirs
        .iter()
        .filter(|t| ours.contains(&t.as_str()))
        .take(6)
        .map(|t| crate::text::untrusted(t, 60))
        .collect();
    (!offered.is_empty()).then_some((kind, offered))
}

/// 协商结果里的旧算法（ECDH 不算），两个方向一样的只记一次
pub(crate) fn used(names: &Names) -> Vec<LegacyAlgorithm> {
    let mut out: Vec<LegacyAlgorithm> = Vec::new();
    let mut add = |kind: LegacyKind, name: &str| {
        if !out.iter().any(|a| a.kind == kind && a.name == name) {
            out.push(LegacyAlgorithm { kind, name: name.to_owned() });
        }
    };
    if WEAK_KEX.contains(&names.kex) {
        add(LegacyKind::Kex, names.kex.as_ref());
    }
    if HOST_KEYS.contains(&names.key) {
        add(LegacyKind::HostKey, names.key.as_str());
    }
    for c in [&names.client_cipher, &names.server_cipher] {
        if CIPHERS.contains(c) {
            add(LegacyKind::Cipher, c.as_ref());
        }
    }
    for m in [&names.client_mac, &names.server_mac] {
        if MACS.contains(m) {
            add(LegacyKind::Mac, m.as_ref());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_common(kind: AlgorithmKind, theirs: &[&str]) -> russh::Error {
        russh::Error::NoCommonAlgo { kind, ours: vec![], theirs: theirs.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn appended_after_the_defaults() {
        let default = Preferred::default();
        let mut p = Preferred::default();
        append(&mut p);
        // 默认的一个不少、顺序不变，旧算法都在后面
        assert_eq!(&p.kex[..default.kex.len()], &default.kex[..]);
        assert_eq!(&p.key[..default.key.len()], &default.key[..]);
        assert_eq!(&p.cipher[..default.cipher.len()], &default.cipher[..]);
        assert_eq!(&p.mac[..default.mac.len()], &default.mac[..]);
        assert_eq!(&p.kex[default.kex.len()..], &[ECDH_KEX.as_slice(), WEAK_KEX.as_slice()].concat()[..]);
        assert_eq!(&p.key[default.key.len()..], &HOST_KEYS[..]);
        assert_eq!(&p.cipher[default.cipher.len()..], &CIPHERS[..]);
        assert_eq!(&p.mac[default.mac.len()..], &MACS[..]);
        // 再追加一次不重复
        let len = p.kex.len();
        append(&mut p);
        assert_eq!(p.kex.len(), len);
    }

    #[test]
    fn defaults_have_no_legacy_algorithms() {
        let p = Preferred::default();
        for kind in [LegacyKind::Kex, LegacyKind::HostKey, LegacyKind::Cipher, LegacyKind::Mac] {
            for name in names(kind) {
                let present = match kind {
                    LegacyKind::Kex => p.kex.iter().any(|n| n.as_ref() == name),
                    LegacyKind::HostKey => p.key.iter().any(|a| a.as_str() == name),
                    LegacyKind::Cipher => p.cipher.iter().any(|n| n.as_ref() == name),
                    LegacyKind::Mac => p.mac.iter().any(|n| n.as_ref() == name),
                };
                assert!(!present, "默认列表里不该有 {name}");
            }
        }
    }

    #[test]
    fn needed_only_when_the_server_offers_one_of_ours() {
        let e = no_common(AlgorithmKind::Kex, &["diffie-hellman-group14-sha1", "kex-strict-s-v00@openssh.com"]);
        assert_eq!(needed(&e), Some((LegacyKind::Kex, vec!["diffie-hellman-group14-sha1".to_string()])));
        let e = no_common(AlgorithmKind::Cipher, &["aes128-cbc", "blowfish-cbc", "3des-cbc"]);
        assert_eq!(needed(&e), Some((LegacyKind::Cipher, vec!["aes128-cbc".to_string(), "3des-cbc".to_string()])));
        assert_eq!(needed(&no_common(AlgorithmKind::Key, &["ssh-dss"])), Some((LegacyKind::HostKey, vec!["ssh-dss".to_string()])));
        assert_eq!(needed(&no_common(AlgorithmKind::Mac, &["hmac-sha1"])), Some((LegacyKind::Mac, vec!["hmac-sha1".to_string()])));
        // 我们也不支持的（hmac-md5、arcfour）：开了也连不上，照旧报原来的错
        assert_eq!(needed(&no_common(AlgorithmKind::Mac, &["hmac-md5"])), None);
        assert_eq!(needed(&no_common(AlgorithmKind::Cipher, &["arcfour"])), None);
        assert_eq!(needed(&no_common(AlgorithmKind::Compression, &["zlib"])), None);
        assert_eq!(needed(&russh::Error::Version), None);
    }
}
