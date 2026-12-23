//! 日志：写到给定目录下的一个文件，按大小轮转（每个文件最多 [`MAX_BYTES`]，保留 [`KEEP`] 个旧文件）。
//!
//! 过滤用 hp-host 的 `log_directives`：airhand 的三个库（`airhand_server`、`airhand_link`、`airhand_proto`）
//! 压到 error，它们在 info、warn 里会写控制码、对方报的电脑名、来源地址，出错时还可能带出登记密钥。
//! 我们自己的日志不写控制码、密钥、密码、公钥全文；登记时的账户名只在 debug 级别（hp-enroll 的约定）。
//! airhand 被控端代码（vendor 里的采集、编码、会话）编进本程序，target 是 `evershell_host::upstream::…`，
//! 照常按 info 记：它们记的是显示器、编码器、画质这类，没有身份信息。
//!
//! **一次写入就是一条记录、只占一行**：`tracing` 不转义换行，记录里带着别处来的文字时，换行能让它冒充另一条记录。
//! 各处本来就不该把对方给的文字写进日志，这里是最后一道（[`one_line`]），超长的也截断。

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

/// 一条记录最多多少字节（我们自己最长的是防火墙检查的报错，不到 2 KiB）
const MAX_RECORD: usize = 16 * 1024;

/// 整理一条记录：里面的换行等控制字符换成空格，太长的截断。没有要改的（绝大多数）时是 `None`
fn one_line(record: &[u8]) -> Option<Vec<u8>> {
    let body = record.strip_suffix(b"\n").unwrap_or(record);
    if body.len() <= MAX_RECORD && !body.iter().any(|b| b.is_ascii_control() && *b != b'\t') {
        return None;
    }
    let cut = &body[..body.len().min(MAX_RECORD)];
    let mut out: Vec<u8> = cut
        .iter()
        .map(|b| if b.is_ascii_control() { b' ' } else { *b })
        .collect();
    if cut.len() < body.len() {
        // 可能截在一个字中间：去掉那半个
        if let Err(e) = std::str::from_utf8(&out)
            && e.error_len().is_none()
        {
            out.truncate(e.valid_up_to());
        }
        out.extend_from_slice("…（已截断）".as_bytes());
    }
    out.push(b'\n');
    Some(out)
}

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
        if self.size + buf.len().min(MAX_RECORD) as u64 > MAX_BYTES && self.size > 0 {
            // 轮转失败（例如文件被别的程序占着）就接着写当前文件，不丢日志
            let _ = self.rotate();
        }
        // 日志层每条记录整条写一次
        let fixed = one_line(buf);
        let record = fixed.as_deref().unwrap_or(buf);
        self.file.write_all(record)?;
        self.size += record.len() as u64;
        Ok(buf.len())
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 一条记录只占一行：里面的换行不能冒充另一条，超长的截断（不截出半个字）
    #[test]
    fn a_record_stays_on_one_line() {
        assert!(one_line("2026 INFO 正常\t的记录\n".as_bytes()).is_none());
        let forged = one_line(b"INFO real\r\n2026 WARN forged\x1b[0m\n").unwrap();
        assert_eq!(forged, b"INFO real  2026 WARN forged [0m\n");
        let long = one_line(format!("{}\n", "长".repeat(MAX_RECORD)).as_bytes()).unwrap();
        assert!(long.len() <= MAX_RECORD + 32);
        let text = String::from_utf8(long).unwrap();
        assert!(text.ends_with("…（已截断）\n") && text.lines().count() == 1);
    }

    /// 真的经日志层写进文件：带换行的内容仍是一行
    #[test]
    fn records_written_through_the_log_layer_stay_on_one_line() {
        let path = std::env::temp_dir().join(format!("evershell-log-{}.log", rand::random::<u32>()));
        let layer = tracing_subscriber::fmt::layer()
            .with_writer(Mutex::new(Rotating::open(path.clone()).unwrap()))
            .with_ansi(false);
        tracing::subscriber::with_default(tracing_subscriber::registry().with(layer), || {
            tracing::warn!("reading failed: {}", "a\n2026 INFO forged");
            tracing::info!("next");
        });
        let text = fs::read_to_string(&path).unwrap();
        let _ = fs::remove_file(&path);
        assert_eq!(text.lines().count(), 2, "{text}");
    }
}
