//! 服务器证书的指纹、名字和到期日。
//!
//! Windows 开远程桌面默认用自己签发的证书，证书机构那套验不了，所以照 SSH 的主机密钥来：
//! 只认指纹，第一次问、记住、变了拦下（[`crate::known`]）。名字和到期日只用来给人看、
//! 提示“原证书已过期，多半是 Windows 自动更换”，不参与判断。

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use x509_cert::Certificate;
use x509_cert::der::Decode as _;

/// 证书上的名字最多留这么多个字符（服务器给的，不可信）
const SUBJECT_MAX: usize = 200;

/// 一张服务器证书里给界面看的东西
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    /// `SHA256:` 加整张证书（DER）的 SHA-256 的 base64（不带 `=`），和 SSH 指纹的写法一样
    pub fingerprint: String,
    /// 证书上的名字：有 CN 取 CN，没有就是整个主体名。服务器给的，已清掉控制字符、限 200 个字符；解析不了时为空
    pub subject: String,
    /// 到期日 `YYYY-MM-DD`（UTC）；解析不了时为 None
    pub not_after: Option<String>,
}

/// 看一张 DER 编码的证书。解析失败不报错：名字留空、到期日 None，指纹照算（校验只靠指纹）
pub fn inspect(der: &[u8]) -> CertInfo {
    let fingerprint = format!("SHA256:{}", STANDARD_NO_PAD.encode(Sha256::digest(der)));
    let Ok(cert) = Certificate::from_der(der) else {
        return CertInfo { fingerprint, subject: String::new(), not_after: None };
    };
    let tbs = cert.tbs_certificate();
    // Windows 的自签证书 CN 就是计算机名；没有 CN 的退回整个主体名（RFC 4514 写法）
    let subject = match tbs.subject().common_name() {
        Ok(Some(cn)) => cn.value().into_owned(),
        _ => tbs.subject().to_string(),
    };
    let end = tbs.validity().not_after.to_date_time();
    CertInfo {
        fingerprint,
        subject: crate::untrusted(&subject, SUBJECT_MAX),
        not_after: Some(format!("{:04}-{:02}-{:02}", end.year(), end.month(), end.day())),
    }
}

/// 证书里的服务器公钥（SubjectPublicKeyInfo 里 subjectPublicKey 那串位的内容）。
/// CredSSP 要把它和密码绑在一起发，服务器据此确认中间没人换过证书；解析不了时为 None
pub fn server_public_key(der: &[u8]) -> Option<Vec<u8>> {
    let cert = Certificate::from_der(der).ok()?;
    let key = &cert.tbs_certificate().subject_public_key_info().subject_public_key;
    key.as_bytes().map(<[u8]>::to_vec)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 现生成一张自签证书，名字和到期日由测试指定
    fn test_cert(cn: &str, not_after: (i32, u8, u8)) -> Vec<u8> {
        let mut params = rcgen::CertificateParams::new(vec!["win-test.local".to_string()]).unwrap();
        params.distinguished_name = rcgen::DistinguishedName::new();
        params.distinguished_name.push(rcgen::DnType::CommonName, cn);
        params.not_before = rcgen::date_time_ymd(2026, 12, 8);
        params.not_after = rcgen::date_time_ymd(not_after.0, not_after.1, not_after.2);
        let key = rcgen::KeyPair::generate().unwrap();
        params.self_signed(&key).unwrap().der().to_vec()
    }

    fn sha256_b64(der: &[u8]) -> String {
        STANDARD_NO_PAD.encode(Sha256::digest(der))
    }

    #[test]
    fn inspect_reads_fingerprint_cn_and_expiry() {
        let der = test_cert("WIN-TEST", (2027, 6, 9));
        let info = inspect(&der);
        assert_eq!(info.fingerprint, format!("SHA256:{}", sha256_b64(&der)));
        assert!(!info.fingerprint.ends_with('='));
        assert_eq!(info.subject, "WIN-TEST");
        assert_eq!(info.not_after.as_deref(), Some("2027-06-09"));
    }

    #[test]
    fn inspect_cleans_untrusted_subject() {
        let der = test_cert("evil\x1b[31m\u{202E}name", (2030, 1, 2));
        assert_eq!(inspect(&der).subject, "evil\\u{1b}[31m\\u{202e}name");

        let long = "x".repeat(300);
        let subject = inspect(&test_cert(&long, (2030, 1, 2))).subject;
        assert_eq!(subject, format!("{}…", "x".repeat(200)));
    }

    #[test]
    fn inspect_still_fingerprints_garbage() {
        let info = inspect(b"not a certificate");
        assert_eq!(info.fingerprint, format!("SHA256:{}", sha256_b64(b"not a certificate")));
        assert_eq!(info.subject, "");
        assert_eq!(info.not_after, None);
    }

    #[test]
    fn server_public_key_matches_generated_key() {
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["win-test.local".to_string()]).unwrap();
        let der = params.self_signed(&key).unwrap().der().to_vec();
        assert_eq!(server_public_key(&der), Some(key.public_key_raw().to_vec()));
        assert_eq!(server_public_key(b"not a certificate"), None);
    }

    #[test]
    fn serializes_camel_case() {
        let info = CertInfo { fingerprint: "SHA256:x".into(), subject: "s".into(), not_after: Some("2027-06-09".into()) };
        assert_eq!(
            serde_json::to_string(&info).unwrap(),
            r#"{"fingerprint":"SHA256:x","subject":"s","notAfter":"2027-06-09"}"#
        );
    }
}
