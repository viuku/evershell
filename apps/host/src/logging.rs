//! 日志：写到给定目录下的一个文件，按大小轮转（每个文件最多 [`MAX_BYTES`]，保留 [`KEEP`] 个旧文件）。
//!
//! 过滤用 hp-host 的 `log_directives`：airhand 的三个库（`airhand_server`、`airhand_link`、`airhand_proto`）
//! 压到 error，它们在 info、warn 里会写控制码、对方报的电脑名、来源地址，出错时还可能带出登记密钥。
//! 我们自己的日志不写控制码、密钥、密码、公钥全文；登记时的账户名只在 debug 级别（hp-enroll 的约定）。
//! airhand 被控端代码（vendor 里的采集、编码、会话）编进本程序，target 是 `evershell_host::upstream::…`，
//! 照常按 info 记：它们记的是显示器、编码器、画质这类，没有身份信息。

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

/// 一个日志文件最大多少字节，超过就轮转
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// 保留几个旧文件（`名字.1` 最新 …… `名字.3` 最旧）
pub const KEEP: u32 = 3;

pub struct Rotating {
    path: PathBuf,
    file: File,
    size: u64,
}

impl Rotating {
    pub fn open(path: PathBuf) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata()?.len();
        Ok(Self { path, file, size })
    }

    fn rotate(&mut self) -> io::Result<()> {
        let name = |i: u32| {
            let mut p = self.path.clone().into_os_string();
            p.push(format!(".{i}"));
            PathBuf::from(p)
        };
        let _ = fs::remove_file(name(KEEP));
        for i in (1..KEEP).rev() {
            let _ = fs::rename(name(i), name(i + 1));
        }
        fs::rename(&self.path, name(1))?;
        self.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        self.size = 0;
        Ok(())
    }
}

impl Write for Rotating {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.size + buf.len() as u64 > MAX_BYTES && self.size > 0 {
            // 轮转失败（例如文件被别的程序占着）就接着写当前文件，不丢日志
            let _ = self.rotate();
        }
        let n = self.file.write(buf)?;
        self.size += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

/// 打开日志。`extra`：会话进程用来收集状态（编码器、最近的错误，见 stats.rs）的层
pub fn init(
    dir: &Path,
    file: &str,
    verbose: bool,
    extra: Option<crate::stats::StatsLayer>,
) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let writer = Rotating::open(dir.join(file))?;
    let base = if verbose { "debug" } else { "info" };
    // quinn、rustls 的 info 很吵，也没有用
    let filter = format!(
        "{},quinn=warn,quinn_proto=warn,rustls=warn",
        hp_host::log_directives(base)
    );
    let fmt = tracing_subscriber::fmt::layer()
        .with_writer(Mutex::new(writer))
        .with_ansi(false)
        .with_thread_names(true);
    tracing_subscriber::registry()
        .with(EnvFilter::new(filter))
        .with(fmt)
        .with(extra)
        // try_init 顺带把 log 宏（hp-host、hp-relay、hp-enroll 用的）接进来
        .try_init()
        .map_err(io::Error::other)?;
    Ok(())
}
