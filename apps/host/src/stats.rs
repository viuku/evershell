//! 会话进程的运行状态（给 `evershell-host status`）：正在进行的会话数、编码器、采集方式、最近一次错误。
//!
//! 编码器和采集方式从 airhand 被控端代码自己的日志事件里取（`encoder created`、`capture started`），不改上游代码。
//! 最近一次错误取 warn、error 级别的日志：它们和写进日志文件的是同一句，不含密钥（见 logging.rs）。

use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer};

#[derive(Default, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AgentStats {
    pub sessions: u32,
    /// 正在控制本机的主控端公钥（确认了握手的）
    pub active: Vec<String>,
    /// 有主控端连着，或者刚断线、在等它回来（见 hp-host 的 `EndLock::attended`）
    pub attended: bool,
    /// 会话进程起来以后，有没有主控端说过断开时锁不锁（`EndLock::settled`）
    pub settled: bool,
    pub encoder: Option<String>,
    pub capture: Option<String>,
    pub last_error: Option<String>,
}

pub type Shared = Arc<Mutex<AgentStats>>;

pub struct StatsLayer(pub Shared);

#[derive(Default)]
struct Fields {
    message: String,
    rest: String,
}

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.message, "{value:?}");
        } else {
            let _ = write!(self.rest, " {}={value:?}", field.name());
        }
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message.push_str(value);
        } else {
            let _ = write!(self.rest, " {}={value}", field.name());
        }
    }
}

/// 最多 240 个字；换行之类的控制字符换成空格（`status` 一行一项，不让里面的内容冒充另一行）
fn clip(s: String) -> String {
    let mut chars = s.chars().map(|c| if c.is_control() { ' ' } else { c });
    let mut out: String = chars.by_ref().take(240).collect();
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

impl<S: Subscriber> Layer<S> for StatsLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let level = *event.metadata().level();
        let target = event.metadata().target();
        let wanted = level <= Level::WARN || target.ends_with("::encoder") || target.ends_with("::capture");
        if !wanted {
            return;
        }
        let mut f = Fields::default();
        event.record(&mut f);
        let Ok(mut s) = self.0.lock() else { return };
        if f.message == "encoder created" {
            s.encoder = Some(clip(f.rest.trim().to_string()));
        } else if f.message == "capture started" {
            s.capture = Some("DXGI 桌面复制".into());
        }
        if level <= Level::WARN {
            let now = time_now();
            s.last_error = Some(clip(format!("{now} {level} {target}: {}{}", f.message, f.rest)));
        }
    }
}

fn time_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    format!("[unix {secs}]")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 状态里的文字只有一行、不会很长
    #[test]
    fn status_text_is_one_short_line() {
        assert_eq!(clip("正常的一句".into()), "正常的一句");
        assert_eq!(clip("a\r\nb\u{1b}[31m\tc".into()), "a  b [31m c");
        let long = clip("长".repeat(241));
        assert_eq!(long.chars().count(), 241);
        assert!(long.ends_with('…'));
        assert!(!clip("长".repeat(240)).ends_with('…'));
    }
}
