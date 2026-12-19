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

fn clip(s: String) -> String {
    if s.chars().count() <= 240 {
        s
    } else {
        s.chars().take(240).collect::<String>() + "…"
    }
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
