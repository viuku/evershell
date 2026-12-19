//! 高性能模式的凭据：存进保险箱 `<连接 id>.stream` 的那一条 JSON（docs/handbook/data.md「高性能模式的设置和凭据」）。
//! 登记（`stream_enroll`）成功时生成，界面原样存取。
//!
//! ```json
//! {
//!   "v": 2,
//!   "engine": "airhand",                 // 种类标记（2026-12-19 以前的旧做法存的是 "v": 1、没有这一项，读到时当作没有凭据）
//!   "identity": "64 位十六进制",          // 本机身份私钥（机密），这条连接专用
//!   "hostKey": "64 位十六进制",           // 被控端公钥：端到端握手只认它
//!   "relayFingerprint": "64 位十六进制",  // 被控端内嵌中继的证书指纹：只认它
//!   "port": 33895,                        // 被控端的 UDP 端口（登记和连接共用）
//!   "code": "271828",                     // 被控端的固定控制码（6 位数字）
//!   "account": "user",                    // 登记所用的账户（「域\用户名」或邮箱），仅供界面显示
//!   "enrolledAt": 1766100000000,          // 登记时间，毫秒
//!   "hostVersion": "0.1.0",               // 登记时被控端的程序版本
//!   "airhandVersion": "0.5.1"             // 登记时被控端的 airhand 版本（协议，必须和本机相同）
//! }
//! ```
//!
//! 保险箱里的原文一律当不可信输入：字段缺失、类型不对、长度超限、版本或种类不认识时 [`Credential::parse`]
//! 返回 None，调用方当作「没有凭据」（旧做法留下的 `"v": 1` 凭据也是这样：下次单击「高性能」重新验证，新凭据覆盖它）。
//! 私钥在内存里用完清零，Debug 不打印它。
//!
//! **界面那一份解析**：`describeCredential`（apps/desktop/src/stream-credential.ts）读同一份 JSON，给界面登记所用的账户、
//! 登记时间、被控端版本。字段名、版本号、上限改了两边一起改；下面的 `ts_reader_matches_this_format` 核对 TS 那边。

use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

/// 格式版本（旧做法的凭据是 1，不再读）
pub const VERSION: u32 = 2;
/// 种类标记
pub const ENGINE: &str = "airhand";
/// 整条 JSON 最长多少字节
pub const TEXT_MAX: usize = 4096;
/// 账户最长多少字节（用户名 256，加上「域\」）
pub const ACCOUNT_MAX: usize = 520;
/// 版本号最长多少字节（同 hp-enroll 的 MAX_SHORT_TEXT）
pub const VERSION_TEXT_MAX: usize = 64;
/// JavaScript 能精确表示的最大整数：登记时间不超过它
pub const TIME_MAX: u64 = (1 << 53) - 1;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub v: u32,
    pub engine: String,
    pub identity: String,
    pub host_key: String,
    pub relay_fingerprint: String,
    pub port: u16,
    pub code: String,
    pub account: String,
    pub enrolled_at: u64,
    pub host_version: String,
    pub airhand_version: String,
}

impl Drop for Credential {
    fn drop(&mut self) {
        self.identity.zeroize();
    }
}

/// 手写 Debug：私钥不打印；控制码、指纹不是机密，也不打（日志里用不着）
impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credential")
            .field("port", &self.port)
            .field("host_version", &self.host_version)
            .field("airhand_version", &self.airhand_version)
            .finish_non_exhaustive()
    }
}

/// 64 位小写或大写十六进制
pub fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 版本号：1～64 字节的可打印 ASCII
fn is_version(s: &str) -> bool {
    !s.is_empty() && s.len() <= VERSION_TEXT_MAX && s.bytes().all(|b| (0x21..0x7f).contains(&b))
}

/// 账户：1～520 字节，没有控制字符
pub fn is_account(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= ACCOUNT_MAX && !s.chars().any(char::is_control)
}

impl Credential {
    /// 读保险箱里的原文。不认识、不合规矩时返回 None（当作没有凭据）
    pub fn parse(text: &str) -> Option<Self> {
        if text.len() > TEXT_MAX {
            return None;
        }
        let c: Self = serde_json::from_str(text).ok()?;
        c.valid().then_some(c)
    }

    /// 存进保险箱的原文
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    fn valid(&self) -> bool {
        self.v == VERSION
            && self.engine == ENGINE
            && is_hex64(&self.identity)
            && is_hex64(&self.host_key)
            && is_hex64(&self.relay_fingerprint)
            && self.port != 0
            && self.code.len() == 6
            && self.code.bytes().all(|b| b.is_ascii_digit())
            && is_account(&self.account)
            && self.enrolled_at <= TIME_MAX
            && is_version(&self.host_version)
            && is_version(&self.airhand_version)
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn sample() -> Credential {
        Credential {
            v: VERSION,
            engine: ENGINE.into(),
            identity: "11".repeat(32),
            host_key: "aa".repeat(32),
            relay_fingerprint: "BB".repeat(32),
            port: 33895,
            code: "271828".into(),
            account: r"PC\tester".into(),
            enrolled_at: 1_766_100_000_000,
            host_version: "0.1.0".into(),
            airhand_version: "0.5.1".into(),
        }
    }

    #[test]
    fn round_trip_and_field_names() {
        let c = sample();
        let text = c.to_json();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["v"], 2);
        assert_eq!(v["engine"], "airhand");
        assert_eq!(v["identity"], "11".repeat(32));
        assert_eq!(v["hostKey"], "aa".repeat(32));
        assert_eq!(v["relayFingerprint"], "BB".repeat(32));
        assert_eq!(v["port"], 33895);
        assert_eq!(v["code"], "271828");
        assert_eq!(v["account"], r"PC\tester");
        assert_eq!(v["enrolledAt"], 1_766_100_000_000u64);
        assert_eq!(v["hostVersion"], "0.1.0");
        assert_eq!(v["airhandVersion"], "0.5.1");
        assert_eq!(v.as_object().unwrap().len(), 11);
        assert_eq!(Credential::parse(&text), Some(c));
    }

    #[test]
    fn anything_wrong_means_no_credential() {
        let good = serde_json::to_value(sample()).unwrap();
        let broken = |f: &dyn Fn(&mut serde_json::Value)| {
            let mut v = good.clone();
            f(&mut v);
            Credential::parse(&v.to_string())
        };
        assert!(broken(&|_| {}).is_some());
        assert!(broken(&|v| v["v"] = 1.into()).is_none(), "版本不对");
        assert!(broken(&|v| v["v"] = "2".into()).is_none(), "类型不对");
        assert!(broken(&|v| v["engine"] = "other".into()).is_none(), "种类不对");
        assert!(broken(&|v| drop(v.as_object_mut().unwrap().remove("engine"))).is_none(), "没有种类标记");
        for field in ["identity", "hostKey", "relayFingerprint", "port", "code", "account", "enrolledAt", "hostVersion", "airhandVersion"] {
            assert!(broken(&|v| drop(v.as_object_mut().unwrap().remove(field))).is_none(), "缺 {field}");
            assert!(broken(&|v| v[field] = serde_json::Value::Null).is_none(), "{field} 为 null");
        }
        assert!(broken(&|v| v["identity"] = "11".repeat(31).into()).is_none(), "私钥太短");
        assert!(broken(&|v| v["identity"] = "zz".repeat(32).into()).is_none(), "私钥不是十六进制");
        assert!(broken(&|v| v["hostKey"] = "aa".repeat(33).into()).is_none());
        assert!(broken(&|v| v["port"] = 0.into()).is_none());
        assert!(broken(&|v| v["port"] = 70000.into()).is_none());
        assert!(broken(&|v| v["port"] = (-1).into()).is_none());
        assert!(broken(&|v| v["code"] = "27182".into()).is_none());
        assert!(broken(&|v| v["code"] = "27182a".into()).is_none());
        assert!(broken(&|v| v["code"] = 271828.into()).is_none(), "控制码是字符串");
        assert!(broken(&|v| v["account"] = "".into()).is_none());
        assert!(broken(&|v| v["account"] = "a\u{1b}[31m".into()).is_none());
        assert!(broken(&|v| v["account"] = "a".repeat(ACCOUNT_MAX + 1).into()).is_none());
        assert!(broken(&|v| v["enrolledAt"] = (TIME_MAX + 1).into()).is_none());
        assert!(broken(&|v| v["enrolledAt"] = 1.5.into()).is_none());
        assert!(broken(&|v| v["hostVersion"] = "1 0".into()).is_none());
        assert!(broken(&|v| v["airhandVersion"] = "9".repeat(65).into()).is_none());
        // 不认识的字段不影响（以后加字段时旧版本照样能读）
        assert!(broken(&|v| v["later"] = 1.into()).is_some());
        // 整条超长
        assert!(broken(&|v| v["later"] = "x".repeat(TEXT_MAX).into()).is_none());
        for text in ["", "null", "[]", "{", "{\"v\":2}", "垃圾"] {
            assert!(Credential::parse(text).is_none(), "{text}");
        }
    }

    #[test]
    fn old_credentials_read_as_none() {
        // 2026-12-19 以前的旧做法存的凭据（"v": 1）：当作没有凭据
        let v1 = r#"{"v":1,"clientName":"EverShell-x","portBase":47989,"client":{"certPem":"x","keyPem":"y","serverCertPem":"z"}}"#;
        assert!(Credential::parse(v1).is_none());
        // 旧的字段带上种类标记也不行
        let mixed = r#"{"v":1,"engine":"airhand","clientName":"EverShell-x","portBase":47989}"#;
        assert!(Credential::parse(mixed).is_none());
    }

    #[test]
    fn debug_hides_the_private_key() {
        let text = format!("{:?}", sample());
        assert!(!text.contains(&"11".repeat(32)), "{text}");
        assert!(!text.contains("271828") && !text.contains("tester"), "{text}");
    }
}

#[cfg(test)]
mod cross_check {
    use super::*;

    /// 界面那一份解析（stream-credential.ts 的 describeCredential）用的字段名、版本号、上限和这里一致
    #[test]
    fn ts_reader_matches_this_format() {
        let ts = include_str!("../../../../src/stream-credential.ts");
        let v = serde_json::to_value(tests::sample()).unwrap();
        for key in v.as_object().unwrap().keys() {
            assert!(ts.contains(&format!("'{key}'")) || ts.contains(&format!(".{key}")), "stream-credential.ts 没有读 {key}");
        }
        assert!(ts.contains(&format!("CREDENTIAL_VERSION = {VERSION}")), "版本号不一致");
        assert!(ts.contains(&format!("ENGINE = '{ENGINE}'")), "种类标记不一致");
        assert!(ts.contains(&format!("TEXT_MAX = {TEXT_MAX}")), "整条长度上限不一致");
        assert!(ts.contains(&format!("ACCOUNT_MAX = {ACCOUNT_MAX}")), "账户长度上限不一致");
        assert!(ts.contains(&format!("VERSION_TEXT_MAX = {VERSION_TEXT_MAX}")), "版本号长度上限不一致");
        assert!(ts.contains("2 ** 53 - 1"), "登记时间上限不一致");
    }
}
