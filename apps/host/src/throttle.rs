//! 日志限频：同类事件一多就不再逐条记录，下次记录时带上漏了多少条。
//!
//! 给普通用户的程序能反复触发的日志用（连管道、被拒绝、断开）：不限的话，本机任何账户都能用几分钟把有用的旧日志
//! 挤出去（日志按大小轮转，见 logging.rs）。平时偶尔几次照常逐条记，排查问题用得上。

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 多长时间算一段
const WINDOW: Duration = Duration::from_secs(600);
/// 一段时间里逐条记录的条数。一类事件一天最多 720 条（约 100 KB），冲不掉约 20 MB 的日志
const BURST: u32 = 5;

/// 一类事件一个（见模块说明）
pub struct Throttle(Mutex<State>);

struct State {
    since: Option<Instant>,
    logged: u32,
    skipped: u64,
}

impl Throttle {
    pub const fn new() -> Self {
        Self(Mutex::new(State {
            since: None,
            logged: 0,
            skipped: 0,
        }))
    }

    /// 发生了一次。该记日志时返回要接在后面的话（多半是空的），不该记时是 `None`
    pub fn note(&self) -> Option<String> {
        self.note_at(Instant::now())
    }

    fn note_at(&self, now: Instant) -> Option<String> {
        let mut s = self.0.lock().unwrap();
        if s.since.is_none_or(|t| now.saturating_duration_since(t) >= WINDOW) {
            s.since = Some(now);
            s.logged = 1;
            return Some(match std::mem::take(&mut s.skipped) {
                0 => String::new(),
                n => format!("（此前另有 {n} 次未记录）"),
            });
        }
        if s.logged >= BURST {
            s.skipped += 1;
            return None;
        }
        s.logged += 1;
        Some(if s.logged == BURST {
            format!("（次数较多，{} 分钟内不再逐条记录）", WINDOW.as_secs() / 60)
        } else {
            String::new()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 头几条照记，之后只计数；下一段的第一条带上漏掉的次数
    #[test]
    fn repeated_events_are_counted_not_logged() {
        let t = Throttle::new();
        let start = Instant::now();
        let logged: Vec<String> = (0..1000)
            .filter_map(|i| t.note_at(start + Duration::from_millis(i)))
            .collect();
        assert_eq!(logged.len(), BURST as usize);
        assert_eq!(logged[0], "");
        assert!(logged[BURST as usize - 1].contains("不再逐条记录"));
        let next = t.note_at(start + WINDOW).unwrap();
        assert!(next.contains(&(1000 - BURST).to_string()), "{next}");
        // 隔得开的偶发事件，每次都记，不带别的话
        for i in 2..10 {
            assert_eq!(t.note_at(start + WINDOW * i).as_deref(), Some(""));
        }
    }
}
