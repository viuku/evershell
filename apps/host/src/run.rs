//! 前台开发模式 `--run`（第 ③ 块起，开发和真机测试用）：
//!
//! ```text
//! evershell-host --run [--state 目录] [--port 端口] [--trust 主控端公钥]… [--verbose]
//! ```
//!
//! 一个进程里起 hp-host 的 `HostCore`（内嵌中继 + 登记服务）和会话循环（见 common.rs），在当前登录的桌面上采集、
//! 编码、注入。要以登录用户的身份、在有桌面的会话里运行（计划任务或者直接双击）。状态是明文文件（见 state.rs），
//! 只给开发用；正式运行是系统服务（`--service`，见 service.rs）。
//!
//! **`--trust` 只在调试构建里有**：不经 Windows 账户登记，把一把主控端公钥直接写进已配对列表。

use std::net::Ipv6Addr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use airhand_link::secure::hex;
use hp_host::{FilePairedStore, HostConfig, HostCore, PairedStore, Sessions};
use hp_relay::{CertStore, ServerKey};
use tracing::{error, info};

use crate::common;
use crate::shim::gate::DesktopGate;
use crate::state::{FileHostKey, StateDir, read_key, write_atomic, write_key};

pub const USAGE: &str = "\
前台开发模式：evershell-host --run [--state 目录] [--port 端口] [--verbose]
  --state 目录    状态目录（证书、密钥、已配对列表、日志），默认 D:\\dev\\run
  --port 端口     内嵌中继和登记共用的 UDP 端口，默认 33895
  --verbose      日志记到 debug 级别
  --trust 公钥    （只在调试构建里有）把一台主控端的公钥直接加进已配对列表，不经登记
";

struct Args {
    state: PathBuf,
    port: u16,
    trust: Vec<[u8; 32]>,
    verbose: bool,
}

fn parse(args: &[String]) -> Result<Args, String> {
    let mut a = Args {
        state: PathBuf::from(r"D:\dev\run"),
        port: hp_enroll::DEFAULT_PORT,
        trust: Vec::new(),
        verbose: false,
    };
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        let mut value = || it.next().ok_or_else(|| format!("{arg} 后面缺少值"));
        match arg.as_str() {
            "--run" => {}
            "--state" => a.state = PathBuf::from(value()?),
            "--port" => {
                a.port = value()?
                    .parse()
                    .ok()
                    .filter(|p| *p != 0)
                    .ok_or("端口不正确")?
            }
            #[cfg(debug_assertions)]
            "--trust" => a
                .trust
                .push(airhand_link::secure::unhex32(value()?.trim()).ok_or("--trust 要 64 位十六进制的公钥")?),
            "--verbose" => a.verbose = true,
            other => return Err(format!("不认识的参数：{other}")),
        }
    }
    Ok(a)
}

pub fn main(args: &[String]) -> i32 {
    let a = match parse(args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            eprint!("{USAGE}");
            return 2;
        }
    };
    if let Err(e) = std::fs::create_dir_all(&a.state) {
        eprintln!("无法创建状态目录：{e}");
        return 1;
    }
    if let Err(e) = crate::logging::init(&a.state.join("logs"), "evershell-host.log", a.verbose, None) {
        eprintln!("无法打开日志文件：{e}");
        return 1;
    }
    let Some(_single) = common::single_instance("Local\\EverShell.Host.Run") else {
        error!("已经有一个 evershell-host --run 在运行");
        eprintln!("已经有一个 evershell-host --run 在运行");
        return 1;
    };
    info!(version = hp_host::PROGRAM_VERSION, "被控端（前台开发模式）启动");
    common::prepare_capture();
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            error!("无法创建异步运行时：{e}");
            return 1;
        }
    };
    match rt.block_on(serve(a)) {
        Ok(()) => 0,
        Err(e) => {
            error!("被控端退出：{e:#}");
            eprintln!("被控端退出：{e:#}");
            1
        }
    }
}

async fn serve(a: Args) -> anyhow::Result<()> {
    let dir = StateDir(a.state.clone());
    // 服务器密钥：第一次生成并保存，以后一直用它（固定凭据、主控端的重连凭证都靠它不变）
    let key_path = dir.path("server.key");
    let server_key = read_key(&key_path)?.map(|k| ServerKey::from_bytes(*k));
    let fresh_key = server_key.is_none();

    let paired: Arc<FilePairedStore> = Arc::new(FilePairedStore::open(
        dir.path("paired.json"),
        hp_host::paired::DEFAULT_LIMIT,
    )?);
    for key in &a.trust {
        if !paired.contains(key) {
            paired.add(hp_host::PairedEntry {
                key: *key,
                device: "开发用（--trust）".into(),
                account: "--trust".into(),
                sid: None,
                enrolled_at: common::unix_now(),
            })?;
        }
        info!(key = %common::short(key), "开发用：已把一台主控端加进已配对列表（--trust）");
    }

    let mut cfg = HostConfig::new(
        CertStore::Dir(dir.path("relay-cert")),
        common::LazyWindowsAuth::factory(),
        paired.clone(),
        Arc::new(FileHostKey(dir.path("host.key"))),
    );
    cfg.listen = (Ipv6Addr::UNSPECIFIED, a.port).into();
    cfg.server_key = server_key;
    let began = Instant::now();
    let core = HostCore::start(cfg)?;
    if fresh_key {
        write_key(&key_path, &core.server_key().to_bytes())?;
    }
    info!(
        port = core.local_addr().port(),
        took_ms = began.elapsed().as_millis() as u64,
        paired = core.paired().len(),
        "内嵌中继和登记服务已启动"
    );
    write_atomic(
        &dir.path("host-info.txt"),
        format!(
            "port={}\nfingerprint={}\nhost_key={}\n",
            core.local_addr().port(),
            core.fingerprint(),
            hex(&core.gate().public_key())
        )
        .as_bytes(),
    )?;

    let sessions = Arc::new(Sessions::default());
    // 前台开发模式没有控制通道，没人能设「断开时锁屏」
    let ending = Arc::new(hp_host::EndLock::new(false, Box::new(|_| false)));
    let gate = DesktopGate::new(core.gate(), sessions.clone(), ending);
    let link = common::link_config(core.local_addr().port(), core.fingerprint())?;
    let host = common::session_loop(link, core.credential().reclaim(), gate, sessions);
    tokio::select! {
        () = host => {}
        r = tokio::signal::ctrl_c() => {
            if r.is_ok() {
                info!("收到退出信号");
            }
        }
    }
    core.shutdown().await;
    Ok(())
}
