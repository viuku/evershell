//! 量时间间隔的小工具（帧间隔、采集到收到的时间差），试验程序和以后的统计浮层用

use std::time::Duration;

/// 一串时长的分布：平均、中位数、P95、最大
#[derive(Default, Clone)]
pub struct Distribution {
    samples: Vec<f64>,
}

/// [`Distribution::summary`] 的结果，单位和放进去的一样（`push` 进去的时长是毫秒）
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Summary {
    pub count: usize,
    pub mean: f64,
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
    pub min: f64,
}

impl Distribution {
    pub fn push(&mut self, d: Duration) {
        self.push_ms(d.as_secs_f64() * 1000.0);
    }

    pub fn push_ms(&mut self, ms: f64) {
        if ms.is_finite() {
            self.samples.push(ms);
        }
    }

    pub fn summary(&self) -> Summary {
        if self.samples.is_empty() {
            return Summary::default();
        }
        let mut s = self.samples.clone();
        s.sort_by(f64::total_cmp);
        let at = |q: f64| s[((s.len() - 1) as f64 * q).round() as usize];
        Summary {
            count: s.len(),
            mean: s.iter().sum::<f64>() / s.len() as f64,
            p50: at(0.5),
            p95: at(0.95),
            max: s[s.len() - 1],
            min: s[0],
        }
    }
}

impl std::fmt::Display for Summary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "共 {} 个，平均 {:.1}，P50 {:.1}，P95 {:.1}，最大 {:.1}",
            self.count, self.mean, self.p50, self.p95, self.max
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary() {
        let mut d = Distribution::default();
        assert_eq!(d.summary().count, 0);
        for ms in 1..=100 {
            d.push_ms(ms as f64);
        }
        d.push_ms(f64::NAN);
        let s = d.summary();
        assert_eq!((s.count, s.min, s.max), (100, 1.0, 100.0));
        assert_eq!(s.mean, 50.5);
        assert_eq!(s.p50, 51.0);
        assert_eq!(s.p95, 95.0);
    }
}
