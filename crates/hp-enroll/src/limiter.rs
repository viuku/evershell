//! 登记的限速：按来源和全局限制尝试次数，连续失败后指数退避。
//!
//! 「尝试」从收到 NTLM 的 AUTHENTICATE、**调 Windows 验证之前**算起（[`RateLimiter::begin`]），
//! 被限住的连接根本走不到 Windows 那一步，不会给账户的「错误密码计数」加数，也就不会因为我们触发
//! Windows 的账户锁定策略。Windows 11 22H2 起默认是「10 分钟内错 10 次锁 10 分钟」；我们全局
//! 10 分钟最多放 5 次失败，自己先停在一半。
//!
//! 代价：有人一直猜，能让所有人都暂时登记不了（全局额度用完）。登记只在第一次连接时做一次，已经配对的
//! 主控端走 airhand 的握手、不经过这里，不受影响。

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 限速参数。默认值见 [`LimitConfig::default`] 和规格「登记」一段
#[derive(Debug, Clone)]
pub struct LimitConfig {
    /// 同一来源在 `source_window` 里最多尝试几次（成功失败都算）
    pub source_attempts: u32,
    pub source_window: Duration,
    /// 同一来源连续失败几次以内不退避
    pub free_failures: u32,
    /// 第一次退避多久，之后每多失败一次翻倍
    pub backoff_base: Duration,
    pub backoff_max: Duration,
    /// 全局：`global_window` 里最多失败几次（所有来源合计），到了以后谁也不放
    pub global_failures: u32,
    pub global_window: Duration,
    /// 同时最多几个连接在验证
    pub max_in_flight: u32,
    /// 最多记多少个来源；满了又清不出来时，新来源一律先等着
    pub max_sources: usize,
}

impl Default for LimitConfig {
    fn default() -> Self {
        Self {
            source_attempts: 5,
            source_window: Duration::from_secs(60),
            free_failures: 3,
            backoff_base: Duration::from_secs(60),
            backoff_max: Duration::from_secs(30 * 60),
            global_failures: 5,
            global_window: Duration::from_secs(10 * 60),
            max_in_flight: 2,
            max_sources: 1024,
        }
    }
}

/// IPv4 按单个地址；IPv6 按 /64（一台机器通常拿得到一整个 /64，按单个地址算等于不限）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum SourceKey {
    V4([u8; 4]),
    V6([u8; 8]),
}

impl SourceKey {
    fn of(addr: IpAddr) -> Self {
        match addr {
            IpAddr::V4(v4) => Self::V4(v4.octets()),
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => Self::V4(v4.octets()),
                None => {
                    let mut p = [0u8; 8];
                    p.copy_from_slice(&v6.octets()[..8]);
                    Self::V6(p)
                }
            },
        }
    }
}

#[derive(Debug)]
struct Source {
    attempts: VecDeque<Instant>,
    consecutive_failures: u32,
    blocked_until: Option<Instant>,
    last_seen: Instant,
}

#[derive(Debug, Default)]
struct Inner {
    sources: HashMap<SourceKey, Source>,
    global_failures: VecDeque<Instant>,
    in_flight: u32,
}

#[derive(Debug)]
pub struct RateLimiter {
    cfg: LimitConfig,
    inner: Mutex<Inner>,
}

/// 一次正在进行的尝试。没调 [`Permit::succeed`] 就销毁的（验证失败、连接断了、超时）都算失败
#[derive(Debug)]
pub struct Permit<'a> {
    limiter: &'a RateLimiter,
    key: SourceKey,
    done: bool,
}

impl Permit<'_> {
    pub fn succeed(mut self) {
        self.done = true;
        self.limiter.finish(self.key, true, Instant::now());
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.limiter.finish(self.key, false, Instant::now());
        }
    }
}

/// 在退避中、超了次数：过多久再试
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limited {
    pub retry_after: Duration,
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new(LimitConfig::default())
    }
}

impl RateLimiter {
    pub fn new(cfg: LimitConfig) -> Self {
        Self {
            cfg,
            inner: Mutex::new(Inner::default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // 持锁时不会 panic；真中毒了也照样用里面的数（宁可多限，不能因此放开）
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 只看、不计数：收到第一条消息时先问一下，在退避中就不往下走
    pub fn precheck(&self, addr: IpAddr) -> Result<(), Limited> {
        self.precheck_at(addr, Instant::now())
    }

    /// 计数并占一个名额。调 Windows 验证之前调用
    pub fn begin(&self, addr: IpAddr) -> Result<Permit<'_>, Limited> {
        let key = self.begin_at(addr, Instant::now())?;
        Ok(Permit {
            limiter: self,
            key,
            done: false,
        })
    }

    pub(crate) fn precheck_at(&self, addr: IpAddr, now: Instant) -> Result<(), Limited> {
        let mut inner = self.lock();
        self.check(&mut inner, SourceKey::of(addr), now)
    }

    fn check(&self, inner: &mut Inner, key: SourceKey, now: Instant) -> Result<(), Limited> {
        let cfg = &self.cfg;
        prune(&mut inner.global_failures, now, cfg.global_window);
        if inner.global_failures.len() >= cfg.global_failures as usize {
            let oldest = inner.global_failures[0];
            return Err(limited(oldest + cfg.global_window, now));
        }
        if let Some(src) = inner.sources.get_mut(&key) {
            if let Some(until) = src.blocked_until
                && until > now
            {
                return Err(limited(until, now));
            }
            prune(&mut src.attempts, now, cfg.source_window);
            if src.attempts.len() >= cfg.source_attempts as usize {
                return Err(limited(src.attempts[0] + cfg.source_window, now));
            }
        }
        if inner.in_flight >= cfg.max_in_flight {
            return Err(Limited {
                retry_after: Duration::from_secs(5),
            });
        }
        Ok(())
    }

    pub(crate) fn begin_at(&self, addr: IpAddr, now: Instant) -> Result<SourceKey, Limited> {
        let key = SourceKey::of(addr);
        let mut inner = self.lock();
        self.check(&mut inner, key, now)?;
        if !inner.sources.contains_key(&key) && inner.sources.len() >= self.cfg.max_sources {
            let keep = self.cfg.backoff_max.max(self.cfg.source_window);
            inner
                .sources
                .retain(|_, s| now.saturating_duration_since(s.last_seen) < keep);
            if inner.sources.len() >= self.cfg.max_sources {
                return Err(Limited {
                    retry_after: self.cfg.source_window,
                });
            }
        }
        let src = inner.sources.entry(key).or_insert_with(|| Source {
            attempts: VecDeque::new(),
            consecutive_failures: 0,
            blocked_until: None,
            last_seen: now,
        });
        src.attempts.push_back(now);
        src.last_seen = now;
        inner.in_flight += 1;
        Ok(key)
    }

    pub(crate) fn finish(&self, key: SourceKey, success: bool, now: Instant) {
        let cfg = &self.cfg;
        let mut inner = self.lock();
        inner.in_flight = inner.in_flight.saturating_sub(1);
        if !success {
            inner.global_failures.push_back(now);
        }
        let Some(src) = inner.sources.get_mut(&key) else {
            return;
        };
        src.last_seen = now;
        if success {
            src.consecutive_failures = 0;
            src.blocked_until = None;
            return;
        }
        src.consecutive_failures = src.consecutive_failures.saturating_add(1);
        if src.consecutive_failures >= cfg.free_failures {
            let doublings = (src.consecutive_failures - cfg.free_failures).min(20);
            let wait = cfg
                .backoff_base
                .saturating_mul(1u32 << doublings)
                .min(cfg.backoff_max);
            src.blocked_until = Some(now + wait);
        }
    }
}

fn prune(q: &mut VecDeque<Instant>, now: Instant, window: Duration) {
    while q
        .front()
        .is_some_and(|&t| now.saturating_duration_since(t) >= window)
    {
        q.pop_front();
    }
}

fn limited(until: Instant, now: Instant) -> Limited {
    // 向上取整到秒，至少 1 秒
    let d = until.saturating_duration_since(now);
    let secs = d.as_secs() + u64::from(d.subsec_nanos() > 0);
    Limited {
        retry_after: Duration::from_secs(secs.max(1)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    const A: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1));
    const B: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 2));

    fn fail(l: &RateLimiter, addr: IpAddr, now: Instant) -> Result<(), Limited> {
        let key = l.begin_at(addr, now)?;
        l.finish(key, false, now);
        Ok(())
    }

    fn roomy() -> LimitConfig {
        LimitConfig {
            global_failures: 1000,
            ..LimitConfig::default()
        }
    }

    #[test]
    fn consecutive_failures_back_off_exponentially() {
        let l = RateLimiter::new(roomy());
        let t0 = Instant::now();
        for _ in 0..3 {
            fail(&l, A, t0).unwrap();
        }
        // 第 3 次失败后退避 60 秒
        assert_eq!(
            l.precheck_at(A, t0).unwrap_err().retry_after,
            Duration::from_secs(60)
        );
        assert!(l.begin_at(A, t0 + Duration::from_secs(59)).is_err());
        // 别的来源不受影响
        assert!(l.precheck_at(B, t0).is_ok());
        // 过了退避再错一次：120 秒
        let t1 = t0 + Duration::from_secs(61);
        fail(&l, A, t1).unwrap();
        assert_eq!(
            l.precheck_at(A, t1).unwrap_err().retry_after,
            Duration::from_secs(120)
        );
        // 封顶 30 分钟
        let mut t = t1;
        for _ in 0..10 {
            t += Duration::from_secs(31 * 60);
            fail(&l, A, t).unwrap();
        }
        assert_eq!(
            l.precheck_at(A, t).unwrap_err().retry_after,
            Duration::from_secs(30 * 60)
        );
    }

    #[test]
    fn success_resets_the_failure_count() {
        let l = RateLimiter::new(roomy());
        let t0 = Instant::now();
        fail(&l, A, t0).unwrap();
        fail(&l, A, t0).unwrap();
        let key = l.begin_at(A, t0).unwrap();
        l.finish(key, true, t0);
        fail(&l, A, t0 + Duration::from_secs(61)).unwrap();
        fail(&l, A, t0 + Duration::from_secs(61)).unwrap();
        assert!(l.precheck_at(A, t0 + Duration::from_secs(61)).is_ok());
    }

    #[test]
    fn attempts_per_source_are_capped_even_when_they_succeed() {
        let l = RateLimiter::new(roomy());
        let t0 = Instant::now();
        for _ in 0..5 {
            let k = l.begin_at(A, t0).unwrap();
            l.finish(k, true, t0);
        }
        assert!(l.begin_at(A, t0).is_err());
        assert!(l.begin_at(A, t0 + Duration::from_secs(60)).is_ok());
    }

    #[test]
    fn global_failures_stop_everyone() {
        let l = RateLimiter::new(LimitConfig::default());
        let t0 = Instant::now();
        // 5 个不同来源各错一次
        for i in 0..5u8 {
            fail(&l, IpAddr::V4(Ipv4Addr::new(198, 51, 100, i)), t0).unwrap();
        }
        let e = l.precheck_at(B, t0 + Duration::from_secs(1)).unwrap_err();
        assert_eq!(e.retry_after, Duration::from_secs(599));
        assert!(l.precheck_at(B, t0 + Duration::from_secs(600)).is_ok());
    }

    #[test]
    fn in_flight_is_capped() {
        let l = RateLimiter::new(roomy());
        let p1 = l.begin(A).unwrap();
        let _p2 = l.begin(B).unwrap();
        assert!(l.begin(IpAddr::V4(Ipv4Addr::LOCALHOST)).is_err());
        p1.succeed();
        assert!(l.begin(IpAddr::V4(Ipv4Addr::LOCALHOST)).is_ok());
    }

    #[test]
    fn dropped_permit_counts_as_failure() {
        let l = RateLimiter::new(roomy());
        for _ in 0..3 {
            drop(l.begin(A).unwrap());
        }
        assert!(l.precheck(A).is_err());
    }

    #[test]
    fn ipv6_is_grouped_by_64_and_mapped_v4_is_v4() {
        let l = RateLimiter::new(roomy());
        let t0 = Instant::now();
        for i in 0..3u16 {
            fail(
                &l,
                IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 1, 0, 0, 0, i)),
                t0,
            )
            .unwrap();
        }
        // 同一个 /64 里换个地址也在退避中
        assert!(
            l.precheck_at(
                IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 1, 9, 9, 9, 9)),
                t0
            )
            .is_err()
        );
        assert!(
            l.precheck_at(
                IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 2, 0, 0, 0, 1)),
                t0
            )
            .is_ok()
        );
        for _ in 0..3 {
            fail(&l, A, t0).unwrap();
        }
        assert!(
            l.precheck_at(IpAddr::V6(Ipv4Addr::new(192, 0, 2, 1).to_ipv6_mapped()), t0)
                .is_err()
        );
    }

    #[test]
    fn source_table_is_bounded() {
        let l = RateLimiter::new(LimitConfig {
            max_sources: 2,
            ..roomy()
        });
        let t0 = Instant::now();
        fail(&l, A, t0).unwrap();
        fail(&l, B, t0).unwrap();
        assert!(
            l.begin_at(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1)), t0)
                .is_err()
        );
        // 记录过期后能腾出位置
        assert!(
            l.begin_at(
                IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1)),
                t0 + Duration::from_secs(31 * 60)
            )
            .is_ok()
        );
    }
}
