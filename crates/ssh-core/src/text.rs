//! 给用户看、写进日志的文字：服务器给的字符串先清理，常见的英文错误翻成中文说明。

use std::io;

use russh::MethodKind;

/// 服务器给的文字（断开原因、SFTP 错误、命令的标准错误）是不可信输入（docs/handbook/security.md 红线）：
/// 控制字符和改变文字方向的字符换成转义写法，免得伪造多行日志、往终端里塞控制序列、把文字倒过来显示；
/// 超过 `max` 个字符的截断
pub fn untrusted(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i == max {
            out.push('…');
            break;
        }
        if c.is_control() || is_bidi_or_invisible(c) {
            out.extend(c.escape_default());
        } else {
            out.push(c);
        }
    }
    out
}

/// 服务器给的、要原样显示给用户看的多行文字（键盘交互认证的说明和提示）：换行保留（`\r\n`、单独的 `\r`
/// 都换成 `\n`），制表符换成空格，其他控制字符和改变文字方向、零宽的字符直接删掉，不像 [`untrusted`] 那样转义成
/// `\u{…}`：这些文字是给人读的，转义出来的乱码没有意义。超过 `max` 个字符的截断
pub fn untrusted_multiline(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if count == max {
            out.push('…');
            break;
        }
        let c = match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                '\n'
            }
            '\t' => ' ',
            '\n' => '\n',
            c if c.is_control() || is_bidi_or_invisible(c) => continue,
            c => c,
        };
        out.push(c);
        count += 1;
    }
    out
}

/// 改变文字方向的（U+202A–202E、U+2066–2069、U+200E/F、U+061C）和零宽的格式字符
fn is_bidi_or_invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}')
}

/// 认证方式的中文名
pub(crate) fn method_name(m: MethodKind) -> &'static str {
    match m {
        MethodKind::None => "无需认证",
        MethodKind::Password => "密码",
        MethodKind::PublicKey => "公钥",
        MethodKind::HostBased => "主机认证",
        MethodKind::KeyboardInteractive => "键盘交互",
        MethodKind::GssapiWithMic => "GSSAPI（Kerberos）",
    }
}

/// 网络错误的中文说明。常见的几种只写中文；不常见的在中文说明后面附上系统给的原文，方便查
pub(crate) fn describe_io(e: &io::Error) -> String {
    use io::ErrorKind as K;
    let known = match e.kind() {
        K::ConnectionRefused => "服务器拒绝连接，该端口可能未开放 SSH 服务，或被防火墙拦截",
        K::TimedOut => "连接超时，服务器无响应，请检查地址、端口和网络",
        K::HostUnreachable => "主机不可达，请检查服务器地址和网络",
        K::NetworkUnreachable => "网络不可达，请检查本机的网络连接",
        K::NetworkDown => "本机网络已断开，请检查网络连接",
        K::ConnectionReset => "连接被服务器重置",
        K::ConnectionAborted => "连接已中断",
        K::UnexpectedEof | K::BrokenPipe => "连接已被服务器关闭",
        K::AddrNotAvailable => "本机无法使用该地址发起连接",
        _ => "",
    };
    if !known.is_empty() {
        return known.to_string();
    }
    // macOS 的 EHOSTDOWN（Host is down）没有对应的 ErrorKind
    if cfg!(target_os = "macos") && e.raw_os_error() == Some(64) {
        return "主机不可达，请检查服务器地址和网络".to_string();
    }
    format!("网络错误：{e}")
}

/// 本机读写文件出错的中文原因（下载写进本机、上传读本机文件）。常见的只写中文，不常见的写系统给的原文
pub fn describe_local_io(e: &io::Error) -> String {
    use io::ErrorKind as K;
    match e.kind() {
        K::PermissionDenied => "权限不足".into(),
        K::StorageFull | K::QuotaExceeded => "磁盘空间不足".into(),
        K::ReadOnlyFilesystem => "磁盘为只读".into(),
        K::NotFound => "路径不存在".into(),
        K::AlreadyExists => "已存在同名项目".into(),
        K::NotADirectory => "路径中有一段不是文件夹".into(),
        K::IsADirectory => "目标是文件夹".into(),
        K::InvalidFilename => "文件名不合法或过长".into(),
        K::FileTooLarge => "文件过大".into(),
        _ => e.to_string(),
    }
}

/// russh 错误的中文说明。常见的只写中文；不常见的在中文后面附原文
pub(crate) fn describe_ssh(e: &russh::Error) -> String {
    use russh::Error as E;
    match e {
        E::IO(e) => describe_io(e),
        E::NoCommonAlgo { kind, theirs, .. } => {
            let what = match kind {
                russh::AlgorithmKind::Kex => "密钥交换算法",
                russh::AlgorithmKind::Key => "主机密钥算法",
                russh::AlgorithmKind::Cipher => "加密算法",
                russh::AlgorithmKind::Mac => "消息校验（MAC）算法",
                russh::AlgorithmKind::Compression => "压缩算法",
            };
            // 算法名是服务器给的，清理后只列前几个。密钥交换的列表里还夹着几个不是算法的标记
            // （防 Terrapin 的 kex-strict-*、ext-info-*），列出来会误以为是服务器支持的算法
            let theirs: Vec<&String> = theirs.iter().filter(|a| !is_kex_marker(a)).collect();
            let mut list: Vec<String> = theirs.iter().take(6).map(|a| untrusted(a, 60)).collect();
            if theirs.len() > 6 {
                list.push("等".into());
            }
            let theirs = if list.is_empty() { String::new() } else { format!("（服务器支持：{}）", list.join("、")) };
            format!("无法与服务器协商{what}，双方没有共同支持的算法{theirs}")
        }
        E::Version => "未收到有效的 SSH 版本信息，对方可能不是 SSH 服务，或端口不正确".into(),
        E::Disconnect | E::HUP | E::RecvError | E::SendError => "连接已被服务器关闭".into(),
        E::KeepaliveTimeout => "服务器长时间未响应，连接已断开".into(),
        E::ConnectionTimeout | E::InactivityTimeout | E::Elapsed(_) => "连接超时".into(),
        E::ChannelOpenFailure(reason) => match reason {
            russh::ChannelOpenFailure::ResourceShortage => "服务器拒绝打开新的会话通道：资源不足或已达到会话数上限".into(),
            russh::ChannelOpenFailure::AdministrativelyProhibited => "服务器拒绝打开新的会话通道：被服务器策略禁止".into(),
            _ => "服务器拒绝打开新的会话通道".into(),
        },
        E::Kex | E::KexInit | E::WrongServerSig | E::PacketAuth | E::DecryptionError => {
            format!("与服务器的密钥交换失败（{e}）")
        }
        E::StrictKeyExchangeViolation { .. } => format!("与服务器的密钥交换失败，可能遭到篡改（{e}）"),
        E::UnknownKey => "主机密钥未通过校验".into(),
        e => format!("SSH 错误：{e}"),
    }
}

/// 密钥交换列表里表示“支持某项扩展”的标记，不是算法（RFC 8308 的 ext-info-c / s，OpenSSH 的 kex-strict-*）
fn is_kex_marker(name: &str) -> bool {
    name.starts_with("ext-info-") || name.starts_with("kex-strict-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kex_markers_are_not_listed_as_algorithms() {
        let e = russh::Error::NoCommonAlgo {
            kind: russh::AlgorithmKind::Kex,
            ours: vec![],
            theirs: vec!["diffie-hellman-group14-sha1".into(), "ext-info-s".into(), "kex-strict-s-v00@openssh.com".into()],
        };
        assert_eq!(
            describe_ssh(&e),
            "无法与服务器协商密钥交换算法，双方没有共同支持的算法（服务器支持：diffie-hellman-group14-sha1）"
        );
    }

    #[test]
    fn ssh_errors_in_chinese() {
        let e = russh::Error::NoCommonAlgo {
            kind: russh::AlgorithmKind::Cipher,
            ours: vec!["aes128-ctr".into()],
            theirs: vec!["aes128-cbc".into(), "3des-cbc".into()],
        };
        assert_eq!(describe_ssh(&e), "无法与服务器协商加密算法，双方没有共同支持的算法（服务器支持：aes128-cbc、3des-cbc）");
        let e = russh::Error::NoCommonAlgo { kind: russh::AlgorithmKind::Key, ours: vec![], theirs: vec!["ssh-dss".into()] };
        assert!(describe_ssh(&e).starts_with("无法与服务器协商主机密钥算法"));
        assert!(describe_ssh(&russh::Error::Version).starts_with("未收到有效的 SSH 版本信息"));
        let refused = russh::Error::IO(io::Error::from(io::ErrorKind::ConnectionRefused));
        assert!(describe_ssh(&refused).starts_with("服务器拒绝连接"));
    }

    #[test]
    fn untrusted_escapes_controls_and_bidi() {
        assert_eq!(untrusted("bye\r\nINFO fake line", 100), "bye\\r\\nINFO fake line");
        assert_eq!(untrusted("\x1b[31mred", 100), "\\u{1b}[31mred");
        assert_eq!(untrusted("abc\u{202E}gpj.exe", 100), "abc\\u{202e}gpj.exe");
        assert_eq!(untrusted("中文正常显示", 100), "中文正常显示");
        assert_eq!(untrusted("abcdef", 3), "abc…");
    }

    #[test]
    fn multiline_keeps_newlines_drops_controls() {
        assert_eq!(untrusted_multiline("Duo login\r\n\r\n 1. Push\r 2. Call", 100), "Duo login\n\n 1. Push\n 2. Call");
        assert_eq!(untrusted_multiline("\x1b[31mPass\x07code:\tx", 100), "[31mPasscode: x");
        assert_eq!(untrusted_multiline("abc\u{202E}gpj\u{200B}", 100), "abcgpj");
        assert_eq!(untrusted_multiline("验证码：", 100), "验证码：");
        assert_eq!(untrusted_multiline("abcdef", 3), "abc…");
    }

    #[test]
    fn io_errors_in_chinese() {
        let e = io::Error::from(io::ErrorKind::ConnectionRefused);
        assert!(describe_io(&e).starts_with("服务器拒绝连接"), "{}", describe_io(&e));
        let e = io::Error::from(io::ErrorKind::HostUnreachable);
        assert!(describe_io(&e).starts_with("主机不可达"));
        // 不常见的保留原文，放在中文后面
        let e = io::Error::other("weird thing");
        assert_eq!(describe_io(&e), "网络错误：weird thing");
    }
}
