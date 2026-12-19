//! Windows 账户登记的自测（只在 Windows 上有内容）：在同一个进程里用内存管道接起登记的两端，
//! 被控端用**真的** Windows 验证（`windows.rs`，系统 SSPI 的 NTLM），主控端用 sspi，打印结果种类和
//! 被控端看到的账户信息。用来在一台 Windows 上核对 `windows.rs`、`policy.rs`，不经网络、不碰中继。
//!
//! ```text
//! cargo run -p hp-enroll --example enroll_selftest -- --user <用户名> [--domain <域>] [--wrong <次数>] [--repeat <次数>]
//! ```
//!
//! - 密码**只从标准输入读**（第一行），不出现在命令行、日志、文件里；程序不打印密码，也不打印会话密钥。
//! - `--wrong N`：先用 N 个错误密码试（每次随机生成），再用正确的试一次；同一个限速器（同一来源），看限速是否先于
//!   Windows 的错误计数生效。
//! - `--repeat N`：正确密码连试 N 次（每次新的连接）。
//! - `--hop`：两步验证各在一个新开的线程上调用（核对 SSPI 的上下文能不能跨线程用）。
//!
//! 结果种类：主控端看到的错误（`Denied`、`RateLimited`……）和被控端的结论（通过 / 拒绝的原因）。

#[cfg(not(windows))]
fn main() {
    eprintln!("enroll_selftest 只在 Windows 上运行。");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("运行时");
    std::process::exit(rt.block_on(imp::run()));
}

#[cfg(windows)]
mod imp {
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::{Arc, Mutex};

    use hp_enroll::windows::{Diagnostics, WindowsAuthenticator};
    use hp_enroll::{HostRecord, LimitConfig, RateLimiter, ServerConfig, enroll, serve};
    use zeroize::Zeroizing;

    const BIND: [u8; 32] = [0x5a; 32];

    struct Args {
        user: String,
        domain: Option<String>,
        wrong: u32,
        repeat: u32,
        hop: bool,
    }

    fn args() -> Result<Args, String> {
        let mut a = Args {
            user: String::new(),
            domain: None,
            wrong: 0,
            repeat: 1,
            hop: false,
        };
        let mut it = std::env::args().skip(1);
        while let Some(arg) = it.next() {
            let mut v = || it.next().ok_or(format!("{arg} 后面缺少值"));
            match arg.as_str() {
                "--user" => a.user = v()?,
                "--domain" => a.domain = Some(v()?),
                "--wrong" => a.wrong = v()?.parse().map_err(|_| "--wrong 要数字")?,
                "--repeat" => a.repeat = v()?.parse().map_err(|_| "--repeat 要数字")?,
                "--hop" => a.hop = true,
                other => return Err(format!("不认识的参数：{other}")),
            }
        }
        if a.user.is_empty() {
            return Err("要 --user".into());
        }
        Ok(a)
    }

    fn attrs(a: Option<u32>) -> String {
        match a {
            None => "不在令牌里".into(),
            Some(x) => {
                let mut v = Vec::new();
                if x & hp_enroll::policy::GROUP_ENABLED != 0 {
                    v.push("已启用");
                }
                if x & hp_enroll::policy::GROUP_DENY_ONLY != 0 {
                    v.push("仅用于拒绝");
                }
                if v.is_empty() {
                    v.push("未启用");
                }
                format!("{}（0x{x:x}）", v.join("、"))
            }
        }
    }

    /// 一次登记：两端各一个任务，经内存管道。返回主控端的结果
    async fn once(a: &Args, password: &str, limiter: &Arc<RateLimiter>, label: &str) {
        let (c, s) = tokio::io::duplex(64 * 1024);
        let diag = Arc::new(Mutex::new(Diagnostics::default()));
        let cfg = ServerConfig::new(HostRecord {
            host_key: [0x33; 32],
            relay_fp: BIND,
            code: "271828".into(),
            program_version: "selftest".into(),
            airhand_version: hp_enroll::AIRHAND_VERSION.into(),
        });
        let d = diag.clone();
        let lim = limiter.clone();
        let hop = a.hop;
        let server = tokio::spawn(async move {
            let auth = match WindowsAuthenticator::new() {
                Ok(x) if hop => {
                    Box::new(Hop(Some(x.with_diagnostics(d)))) as Box<dyn hp_enroll::Authenticator>
                }
                Ok(x) => Box::new(x.with_diagnostics(d)) as Box<dyn hp_enroll::Authenticator>,
                Err(e) => return Err(format!("建不了验证器：{e}")),
            };
            serve(
                s,
                IpAddr::V4(Ipv4Addr::LOCALHOST),
                &BIND,
                auth,
                &cfg,
                &lim,
                |_| Ok(()),
            )
            .await
            .map(|c| c.account.name.clone())
            .map_err(|e| e.to_string())
        });
        let client = enroll(
            c,
            &BIND,
            &a.user,
            a.domain.as_deref(),
            password,
            [0x44; 32],
            "enroll-selftest",
        )
        .await;
        let server = server.await.unwrap_or_else(|e| Err(e.to_string()));
        let d = diag.lock().unwrap().clone();
        println!("—— {label}");
        match &client {
            Ok(h) => println!(
                "  主控端：登记成功，拿到被控端公钥（{}）",
                if h.host_key == [0x33; 32] {
                    "对得上"
                } else {
                    "对不上！"
                }
            ),
            Err(e) => println!("  主控端：失败，种类 {e:?}"),
        }
        match &server {
            Ok(name) => println!("  被控端：登记成功，账户 {name}"),
            Err(e) => println!("  被控端：{e}"),
        }
        println!(
            "  第一步 0x{:08x}，第二步 {}，线程 {:?}",
            d.first_step.unwrap_or(0) as u32,
            d.second_step
                .map(|x| format!("0x{:08x}", x as u32))
                .unwrap_or("-".into()),
            d.threads
        );
        if d.account.is_some() {
            println!(
                "  账户 {}（{}），会话密钥 {} 字节，管理员组：{}，远程桌面用户组：{}，规则：{:?}",
                d.account.as_deref().unwrap_or("-"),
                d.user_sid.as_deref().unwrap_or("-"),
                d.session_key_len.unwrap_or(0),
                attrs(d.administrators),
                attrs(d.remote_desktop_users),
                d.policy
            );
        }
    }

    /// 每一步都搬到一个新线程上做
    struct Hop(Option<WindowsAuthenticator>);

    impl hp_enroll::Authenticator for Hop {
        fn step(&mut self, input: &[u8]) -> Result<hp_enroll::Step, hp_enroll::AuthFailure> {
            let mut inner = self.0.take().ok_or(hp_enroll::AuthFailure::Malformed)?;
            let input = input.to_vec();
            let (inner, r) = std::thread::spawn(move || {
                let r = inner.step(&input);
                (inner, r)
            })
            .join()
            .map_err(|_| hp_enroll::AuthFailure::System(0))?;
            self.0 = Some(inner);
            r
        }
    }

    fn random_wrong() -> Zeroizing<String> {
        let mut b = [0u8; 12];
        getrandom::fill(&mut b).expect("随机数");
        Zeroizing::new(format!("Wrong-{}", hex(&b)))
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    pub async fn run() -> i32 {
        let a = match args() {
            Ok(a) => a,
            Err(e) => {
                eprintln!("{e}");
                return 2;
            }
        };
        let mut line = Zeroizing::new(String::new());
        if std::io::stdin().read_line(&mut line).is_err() {
            eprintln!("读不了标准输入");
            return 2;
        }
        let password = Zeroizing::new(line.trim_end_matches(['\r', '\n']).to_string());
        let limiter = Arc::new(RateLimiter::new(LimitConfig::default()));
        for i in 1..=a.wrong {
            let w = random_wrong();
            once(&a, &w, &limiter, &format!("错误密码第 {i} 次")).await;
        }
        for i in 1..=a.repeat {
            once(&a, &password, &limiter, &format!("正确密码第 {i} 次")).await;
        }
        0
    }
}
