//! 远程桌面证书的信任记录。
//!
//! 和 SSH 的主机密钥记在同一份 known_hosts 文本里（桌面端是保险箱条目 `known_hosts`），每台一行：
//!
//! ```text
//! [主机]:端口 x-rdp-cert-sha256 <指纹的 base64> <证书到期日>
//! ```
//!
//! 主机一律写成 `[host]:port`、小写；最后一段到期日没有时省掉。SSH 的校验遇到不认识的类型会跳过这种行，
//! OpenSSH 也一样，互不影响。界面那头写同一格式的是 `packages/ui/src/core/known-hosts.ts` 的 `rdpCertLine`，
//! 两边要一字不差（两边测试里有同一个固定值）。

use crate::cert::CertInfo;

/// known_hosts 里远程桌面证书那种行的类型名
pub const KEY_TYPE: &str = "x-rdp-cert-sha256";

/// 拿服务器证书和记录比对的结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CertCheck {
    /// 记录里有这张证书
    Trusted,
    /// 没记过这台（主机名和端口都要对上）
    Unknown,
    /// 记过，但证书不一样。`recorded_not_after` 是记录里原证书的到期日（多行时取最晚的），
    /// 已过期的话多半是 Windows 自己换了证书，界面据此加一句说明
    Changed { recorded_not_after: Option<String> },
}

/// 用记录校验服务器证书。同一主机端口有多行时，任一行对上就算可信
pub fn check(known_hosts: &str, host: &str, port: u16, info: &CertInfo) -> CertCheck {
    let name = host_name(host, port);
    let ours = digest(info);
    let mut recorded = false;
    let mut latest: Option<&str> = None;
    for line in known_hosts.lines() {
        let mut fields = line.split_whitespace();
        let (Some(hosts), Some(KEY_TYPE), Some(b64)) = (fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        if hosts.to_ascii_lowercase() != name {
            continue;
        }
        if b64 == ours {
            return CertCheck::Trusted;
        }
        recorded = true;
        // `YYYY-MM-DD` 直接按字符串比就是按日期比
        if let Some(date) = fields.next().filter(|d| is_date(d))
            && latest.is_none_or(|l| date > l)
        {
            latest = Some(date);
        }
    }
    if recorded { CertCheck::Changed { recorded_not_after: latest.map(str::to_string) } } else { CertCheck::Unknown }
}

/// 新记一张证书时要加的那一行
pub fn line(host: &str, port: u16, info: &CertInfo) -> String {
    let mut line = format!("{} {KEY_TYPE} {}", host_name(host, port), digest(info));
    if let Some(date) = &info.not_after {
        line.push(' ');
        line.push_str(date);
    }
    line
}

/// 主机名一律写成 `[host]:port`，只把英文字母转小写（界面那头的 `rdpCertLine` 也是这样，两边要一致）
fn host_name(host: &str, port: u16) -> String {
    format!("[{}]:{port}", host.to_ascii_lowercase())
}

/// 记录里存的是指纹去掉 `SHA256:` 前缀后的 base64
fn digest(info: &CertInfo) -> &str {
    info.fingerprint.strip_prefix("SHA256:").unwrap_or(&info.fingerprint)
}

/// 记录里的到期日要显示给用户看，不是 `YYYY-MM-DD` 的不认
fn is_date(s: &str) -> bool {
    s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(fp: &str, not_after: Option<&str>) -> CertInfo {
        CertInfo { fingerprint: fp.into(), subject: "WIN-TEST".into(), not_after: not_after.map(Into::into) }
    }

    const FP: &str = "SHA256:q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo";

    /// 界面 known-hosts.ts 的测试里有一模一样的固定值，改格式两边一起改
    #[test]
    fn line_format_matches_ui() {
        assert_eq!(
            line("Win-Test.local", 3389, &info(FP, Some("2027-06-09"))),
            "[win-test.local]:3389 x-rdp-cert-sha256 q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo 2027-06-09"
        );
        assert_eq!(
            line("Win-Test.local", 3389, &info(FP, None)),
            "[win-test.local]:3389 x-rdp-cert-sha256 q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo"
        );
        // 只转英文字母
        assert!(line("ÄBC.Local", 3389, &info(FP, None)).starts_with("[Äbc.local]:3389 "));
    }

    #[test]
    fn check_trusted_unknown_changed() {
        let ours = info(FP, Some("2027-06-09"));
        let known = line("win-test.local", 3389, &ours);
        assert_eq!(check(&known, "WIN-TEST.local", 3389, &ours), CertCheck::Trusted);
        assert_eq!(check("", "win-test.local", 3389, &ours), CertCheck::Unknown);
        assert_eq!(check(&known, "other.local", 3389, &ours), CertCheck::Unknown);

        let old = line("win-test.local", 3389, &info("SHA256:b2xkb2xkb2xk", Some("2026-12-08")));
        assert_eq!(
            check(&old, "win-test.local", 3389, &ours),
            CertCheck::Changed { recorded_not_after: Some("2026-12-08".into()) }
        );
        let old_no_date = line("win-test.local", 3389, &info("SHA256:b2xkb2xkb2xk", None));
        assert_eq!(check(&old_no_date, "win-test.local", 3389, &ours), CertCheck::Changed { recorded_not_after: None });
    }

    #[test]
    fn other_port_is_unknown() {
        let ours = info(FP, Some("2027-06-09"));
        let known = line("win-test.local", 3390, &info("SHA256:b2xkb2xkb2xk", None));
        assert_eq!(check(&known, "win-test.local", 3389, &ours), CertCheck::Unknown);
    }

    #[test]
    fn any_of_several_lines_matches() {
        let ours = info(FP, Some("2027-06-09"));
        let known = [
            line("win-test.local", 3389, &info("SHA256:b2xkb2xkb2xk", Some("2026-06-01"))),
            line("win-test.local", 3389, &ours),
        ]
        .join("\n");
        assert_eq!(check(&known, "win-test.local", 3389, &ours), CertCheck::Trusted);

        // 都对不上时给最晚的到期日：只要有一张没过期，就不该说“原证书已过期”
        let known = [
            line("win-test.local", 3389, &info("SHA256:YWFh", Some("2026-06-01"))),
            line("win-test.local", 3389, &info("SHA256:YmJi", Some("2027-01-01"))),
            line("win-test.local", 3389, &info("SHA256:Y2Nj", None)),
        ]
        .join("\n");
        assert_eq!(
            check(&known, "win-test.local", 3389, &ours),
            CertCheck::Changed { recorded_not_after: Some("2027-01-01".into()) }
        );
    }

    #[test]
    fn ssh_lines_and_junk_are_skipped() {
        let ours = info(FP, Some("2027-06-09"));
        // 同一主机端口的 SSH 行、注释、空行、缺段的行、乱写的日期都不算记录
        let known = "\
# comment
[win-test.local]:3389 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl

[win-test.local]:3389 x-rdp-cert-sha256
win-test.local x-rdp-cert-sha256 q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo
";
        assert_eq!(check(known, "win-test.local", 3389, &ours), CertCheck::Unknown);

        let mixed = format!(
            "[win-test.local]:3389 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n\
             [win-test.local]:3389 x-rdp-cert-sha256 YWFh \x1b[31m\n{}\n",
            line("win-test.local", 3389, &ours)
        );
        assert_eq!(check(&mixed, "win-test.local", 3389, &ours), CertCheck::Trusted);
        let changed = "[win-test.local]:3389 x-rdp-cert-sha256 YWFh \x1b[31m";
        assert_eq!(check(changed, "win-test.local", 3389, &ours), CertCheck::Changed { recorded_not_after: None });
    }

    #[test]
    fn line_round_trips_through_check() {
        let ours = info(FP, Some("2027-06-09"));
        for (host, port) in [("192.168.1.20", 3389), ("::1", 3389), ("Desk.Example.COM", 13389)] {
            assert_eq!(check(&line(host, port, &ours), host, port, &ours), CertCheck::Trusted, "{host}:{port}");
        }
    }
}
