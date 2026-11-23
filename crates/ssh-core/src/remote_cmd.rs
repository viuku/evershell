//! 文件区要在服务器上执行的命令：快速删除、打包传输（docs/specs/file-ops.md）。
//!
//! 路径和名字来自服务器的目录列表，是不可信输入。exec 请求里的命令要交给登录 shell 解析，
//! 而各家 shell 的引号规则不一样：fish 在单引号里认 `\'` 和 `\\`，`x\'; reboot; #` 这样的文件名能跳出引号；
//! csh / tcsh 单引号里的 `!` 会做历史展开、换行直接报错。所以 exec 只发固定的 [`LAUNCH`]（`sh -s`，
//! 只有两个普通的词，哪种 shell 都一样），真正的脚本连同参数从标准输入交给 POSIX sh，
//! 引号只需要按 sh 的规则写。
//!
//! 每个参数都用单引号包起来、前面加 `--`；不合格的（相对路径、`..`、根目录、含 NUL 等）整条命令不拼，直接报错。

use crate::text::untrusted;
use crate::{Error, Result};

/// exec 请求里发的命令。登录 shell 是什么都只是运行 sh、让它从标准输入读脚本
pub const LAUNCH: &str = "sh -s";

/// 脚本一开始往标准错误写这一行。登录脚本（`.bashrc` 之类）在它之前往标准错误打印的文字，
/// 取失败原因时跳过
const STDERR_MARK: &str = "==EVERSHELL-BEGIN==";
/// 打包成功时，标准输出里这一行后面跟着临时包的路径
const PACK_MARK: &str = "==EVERSHELL-PACK==";

/// 按 POSIX sh 的规则加单引号；里面的 `'` 写成 `'\''`。单引号里什么都不展开（`$`、反引号、`\`、换行都只是字）。
/// 只能用在交给 sh 的脚本里，不能直接拼进 exec 的命令（那是登录 shell 解析的，见模块说明）
pub fn quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', r"'\''"))
}

/// 绝对路径，不是根目录，没有 `.` `..` 段和空段，不含 NUL
fn check_path(path: &str) -> Result<()> {
    let ok = path.starts_with('/')
        && path != "/"
        && !path.contains('\0')
        && path[1..].trim_end_matches('/').split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..");
    if ok { Ok(()) } else { Err(Error::Sftp(format!("路径不合法：{}", untrusted(path, 200)))) }
}

/// 目录里的一个名字：不为空，不是 `.` `..`，不含 `/` 和 NUL
fn check_name(name: &str) -> Result<()> {
    let ok = !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\0');
    if ok { Ok(()) } else { Err(Error::Sftp(format!("名称不合法：{}", untrusted(name, 200)))) }
}

/// 把脚本正文包成一个整体：sh 读完整个 `{ … }` 才开始执行，传到一半断了的脚本什么都不做；
/// 里面的命令标准输入接 /dev/null，不会把后面的脚本当输入读走
fn wrap(body: &str) -> String {
    format!("{{\nprintf '%s\\n' '{STDERR_MARK}' >&2\n{body}\n}} </dev/null\n")
}

/// 删除 paths 的脚本：`rm -rf -- '路径'…`
pub fn rm_rf(paths: &[String]) -> Result<String> {
    if paths.is_empty() {
        return Err(Error::Sftp("没有要删除的项目".into()));
    }
    let mut cmd = String::from("rm -rf --");
    for p in paths {
        check_path(p)?;
        cmd.push(' ');
        cmd.push_str(&quote(p));
    }
    Ok(wrap(&cmd))
}

/// 打包脚本的正文。路径和名字先用 `set --` 放进 `$1`、`$2`…，正文里只用变量。
/// 成功时标准输出最后一行是 [`PACK_MARK`] 加临时包的路径；失败时把临时包删掉
const PACK_BODY: &str = r#"umask 077
f=$(mktemp "${TMPDIR:-/tmp}/evershell-pack.XXXXXX") || exit 1
cd -- "$1" || { rm -f -- "$f"; exit 1; }
shift
tar -czf "$f" -- "$@" || { rm -f -- "$f"; exit 1; }
printf '\n%s%s\n' '==EVERSHELL-PACK==' "$f""#;

/// 把 dir 里的 names 打成 .tar.gz 的脚本
pub fn pack(dir: &str, names: &[String]) -> Result<String> {
    if names.is_empty() {
        return Err(Error::Sftp("没有要打包的项目".into()));
    }
    if dir != "/" {
        check_path(dir)?;
    }
    let mut set = format!("set -- {}", quote(dir));
    for n in names {
        check_name(n)?;
        set.push(' ');
        set.push_str(&quote(n));
    }
    Ok(wrap(&format!("{set}\n{PACK_BODY}")))
}

/// 从打包脚本的标准输出里取临时包的路径。登录脚本往标准输出打印的文字在前面，不影响；
/// 取的是最后一个带标记的行，路径要是绝对路径、不含控制字符
pub fn parse_pack_output(stdout: &str) -> Option<String> {
    let path = stdout.lines().rev().find_map(|l| l.trim_end_matches('\r').strip_prefix(PACK_MARK))?;
    (path.starts_with('/') && path.len() > 1 && !path.chars().any(char::is_control)).then(|| path.to_string())
}

/// 命令失败时给用户看的原因：标准错误里（[`STDERR_MARK`] 之后）第一行非空内容，没有就写退出码。
/// 是服务器给的文字，清掉控制字符
pub fn failure_reason(stderr: &[u8], code: Option<u32>) -> String {
    let text = String::from_utf8_lossy(stderr);
    let ours = match text.find(STDERR_MARK) {
        Some(at) => &text[at + STDERR_MARK.len()..],
        None => &text[..],
    };
    match ours.lines().map(str::trim).find(|l| !l.is_empty()) {
        Some(line) => untrusted(line, 200),
        None => match code {
            Some(c) => format!("命令退出码 {c}"),
            None => "连接中断，命令未执行完".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn quote_keeps_quotes_and_specials_literal() {
        assert_eq!(quote("a b"), "'a b'");
        assert_eq!(quote("it's"), r"'it'\''s'");
        assert_eq!(quote("$(reboot)`x`\n;&|"), "'$(reboot)`x`\n;&|'");
    }

    #[test]
    fn launch_is_plain_words() {
        // 发给登录 shell 的只有这一句，任何 shell 都不会把它解析出别的意思
        assert!(LAUNCH.bytes().all(|b| b.is_ascii_alphanumeric() || b == b' ' || b == b'-'));
    }

    #[test]
    fn rm_quotes_each_path_after_double_dash() {
        let script = rm_rf(&s(&["/var/log/a b", "/tmp/-rf", "/srv/it's"])).unwrap();
        assert!(script.contains("\nrm -rf -- '/var/log/a b' '/tmp/-rf' '/srv/it'\\''s'\n"), "{script}");
        assert!(script.starts_with("{\n") && script.ends_with("\n} </dev/null\n"), "{script}");
    }

    #[test]
    fn rm_rejects_bad_paths() {
        for bad in ["/", "relative", "", "/var/../etc", "/var/./x", "//x", "/a\0b"] {
            assert!(rm_rf(&s(&["/ok", bad])).is_err(), "{bad:?} 应被拒");
        }
        assert!(rm_rf(&[]).is_err());
        // 末尾的斜杠不影响
        assert!(rm_rf(&s(&["/var/log/nginx/"])).is_ok());
    }

    #[test]
    fn pack_passes_paths_through_set() {
        let script = pack("/var/log", &s(&["nginx", "my file", "-x"])).unwrap();
        assert!(script.contains("\nset -- '/var/log' 'nginx' 'my file' '-x'\numask 077\n"), "{script}");
        // 根目录下的也能打
        assert!(pack("/", &s(&["etc"])).is_ok());
    }

    #[test]
    fn pack_rejects_bad_names() {
        for bad in ["", ".", "..", "a/b", "a\0"] {
            assert!(pack("/var", &s(&[bad])).is_err(), "{bad:?} 应被拒");
        }
        assert!(pack("relative", &s(&["a"])).is_err());
        assert!(pack("/var", &[]).is_err());
    }

    #[test]
    fn pack_output_ignores_login_script_noise() {
        let out = "Welcome to my server\n==EVERSHELL-PACK==fake\n\n==EVERSHELL-PACK==/tmp/evershell-pack.AbC123\n";
        assert_eq!(parse_pack_output(out).as_deref(), Some("/tmp/evershell-pack.AbC123"));
        assert_eq!(parse_pack_output("/tmp/evershell-pack.x").as_deref(), None, "没有标记不算");
        assert_eq!(parse_pack_output("==EVERSHELL-PACK==relative\n"), None);
        assert_eq!(parse_pack_output("==EVERSHELL-PACK==/tmp/a\x1b[2J\n"), None);
    }

    #[test]
    fn failure_reason_skips_login_script_stderr() {
        let stderr = b"stty: 'standard input': Inappropriate ioctl for device\n==EVERSHELL-BEGIN==\n  rm: cannot remove 'x': Permission denied\nmore";
        assert_eq!(failure_reason(stderr, Some(1)), "rm: cannot remove 'x': Permission denied");
        assert_eq!(failure_reason(b"\n  rm: cannot remove 'x': Permission denied\nmore", Some(1)), "rm: cannot remove 'x': Permission denied");
        assert_eq!(failure_reason(b"==EVERSHELL-BEGIN==\n", Some(2)), "命令退出码 2");
        assert_eq!(failure_reason(b"==EVERSHELL-BEGIN==\nbad\x1b[31m", Some(2)), "bad\\u{1b}[31m");
    }

    /// 和 sshd 一样用「登录 shell -c "sh -s"」执行、脚本从标准输入喂进去，在本机有的几种 shell 上真跑一遍：
    /// 文件名里的引号、`$(…)`、反斜杠、换行、`!` 都只当字，只删该删的
    #[cfg(unix)]
    #[test]
    fn scripts_run_under_each_login_shell() {
        use std::io::Write;
        let shells: Vec<&str> = ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/dash", "/bin/tcsh", "/bin/csh"]
            .into_iter()
            .chain(["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish"])
            .filter(|s| std::path::Path::new(s).exists())
            .collect();
        assert!(shells.len() >= 2, "{shells:?}");
        for (i, shell) in shells.iter().enumerate() {
            let dir = std::env::temp_dir().join(format!("evershell-remote-cmd-{}-{i}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let d = dir.to_str().unwrap();
            let odd = [
                format!("{d}/x\\'; touch {d}/pwned; #"),
                format!("{d}/it's a $(touch {d}/pwned2)"),
                format!("{d}/line\nbreak !! !$"),
                format!("{d}/-rf"),
            ];
            for p in &odd {
                std::fs::create_dir_all(format!("{p}/inner")).unwrap();
            }
            std::fs::write(format!("{d}/keep"), b"k").unwrap();

            let run = |script: &str| {
                let mut child = std::process::Command::new(shell)
                    .arg("-c")
                    .arg(LAUNCH)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap();
                child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
                child.wait_with_output().unwrap()
            };

            // 打包：名字里的命令同样不执行（在 d 里执行的话会建出 d/pwned3）
            let tricky = "q'$(touch pwned3)\\'`touch pwned3`!!";
            std::fs::write(format!("{d}/{tricky}"), b"t").unwrap();
            let packed = run(&pack(d, &s(&["keep", tricky])).unwrap());
            let path = parse_pack_output(&String::from_utf8_lossy(&packed.stdout))
                .unwrap_or_else(|| panic!("{shell}：应返回临时包路径 {packed:?}"));
            assert!(packed.status.success(), "{shell}：{packed:?}");
            let bytes = std::fs::read(&path).unwrap();
            assert_eq!(&bytes[..2], &[0x1f, 0x8b], "应是 gzip");
            std::fs::remove_file(&path).unwrap();
            assert!(!std::path::Path::new(&format!("{d}/pwned3")).exists(), "{shell}：名字里的命令不能被执行");

            let out = run(&rm_rf(&odd).unwrap());
            assert!(out.status.success(), "{shell}：{out:?}");
            for p in &odd {
                assert!(!std::path::Path::new(p).exists(), "{shell}：{p:?} 应已删掉");
            }
            assert!(std::path::Path::new(&format!("{d}/keep")).exists());
            assert!(!std::path::Path::new(&format!("{d}/pwned")).exists(), "{shell}：文件名里的命令不能被执行");
            assert!(!std::path::Path::new(&format!("{d}/pwned2")).exists(), "{shell}：文件名里的命令不能被执行");
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }
}
