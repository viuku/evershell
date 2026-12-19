//! 静音本机默认输出。声音订阅和静音请求是两回事：控制端切到后台、关掉播放时，
//! 不能让本机突然出声，也不能为了静音一直采集。所有会话共用一个静音线程，最后一个请求
//! 释放时恢复；系统调用和设备切换都在这个线程上串行做，不阻塞会话。

use std::sync::{LazyLock, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use anyhow::Result;
use tokio::sync::watch;
use tracing::warn;

pub fn supported() -> bool {
    #[cfg(windows)]
    return crate::sysinfo::windows_build() >= 20348; // WASAPI 进程环回
    #[cfg(not(windows))]
    return cfg!(any(target_os = "linux", target_os = "macos"));
}

/// 一直指向打开时的设备。切换默认输出时，恢复的必须是旧设备。
pub(super) trait Output: Sized {
    fn open() -> Result<Self>;
    fn is_default(&mut self) -> Result<bool>;
    fn muted(&mut self) -> Result<bool>;
    fn set_muted(&mut self, mute: bool) -> Result<()>;
}

struct Guard<D: Output> {
    device: D,
    restore: bool,
}

impl<D: Output> Guard<D> {
    fn refresh(current: &mut Option<Self>) -> Result<()> {
        if let Some(g) = current
            && g.device.is_default()?
        {
            // 音量键可能顺便取消静音。始终保留第一次打开时记下的状态。
            if !g.device.muted()? {
                g.device.set_muted(true)?;
            }
            return Ok(());
        }
        *current = None;
        let mut device = D::open()?;
        let restore = !device.muted()?;
        if restore {
            device.set_muted(true)?;
        }
        *current = Some(Self { device, restore });
        Ok(())
    }
}

impl<D: Output> Drop for Guard<D> {
    fn drop(&mut self) {
        if self.restore
            && let Err(e) = self.device.set_muted(false)
        {
            warn!("can't restore the audio output: {e:#}");
        }
    }
}

#[derive(Default)]
struct State {
    users: usize,
    worker: Option<JoinHandle<()>>,
    stopping: bool,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
/// None：还没有结果。Some：本机是否已经静音（失败时继续重试）。
static STATUS: LazyLock<watch::Sender<Option<bool>>> = LazyLock::new(|| watch::Sender::new(None));

#[cfg(any(windows, target_os = "linux"))]
pub(super) fn active() -> bool {
    *STATUS.borrow() == Some(true)
}

/// 每个打开开关的会话持有一个。任务取消也会释放。
pub struct Lease(watch::Receiver<Option<bool>>);

impl Lease {
    pub fn acquire() -> Result<Self> {
        let mut state = STATE.lock().unwrap();
        anyhow::ensure!(!state.stopping, "host is stopping");
        if state.worker.is_none() {
            state.worker = Some(
                thread::Builder::new()
                    .name("airhand-mute".into())
                    .spawn(run)?,
            );
        }
        state.users += 1;
        let mut rx = STATUS.subscribe();
        rx.mark_changed(); // 别的会话已经打开了：马上报告当前结果
        Ok(Self(rx))
    }

    pub async fn changed(lease: &mut Option<Self>) -> bool {
        if let Some(Self(rx)) = lease {
            while rx.changed().await.is_ok() {
                if let Some(muted) = *rx.borrow_and_update() {
                    return muted;
                }
            }
        }
        std::future::pending().await
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = STATE.lock().unwrap();
        state.users -= 1;
        if state.users == 0 {
            STATUS.send_replace(None);
            if let Some(worker) = &state.worker {
                worker.thread().unpark();
            }
        }
    }
}

fn run() {
    let mut output = None;
    loop {
        let mut state = STATE.lock().unwrap();
        if state.users == 0 || state.stopping {
            drop(state);
            // 恢复期间新来的请求仍交给本线程，不能让旧线程在新线程静音之后再取消静音。
            output = None;
            state = STATE.lock().unwrap();
            if state.users == 0 || state.stopping {
                state.worker = None;
                return;
            }
        }
        drop(state);
        let result = Guard::<super::backend::Speaker>::refresh(&mut output);
        if let Err(e) = &result {
            output = None;
            if *STATUS.borrow() != Some(false) {
                warn!("can't mute the audio output: {e:#}");
            }
        }
        let state = STATE.lock().unwrap();
        if state.users > 0 && !state.stopping {
            STATUS.send_if_modified(|prev| {
                let next = Some(result.is_ok());
                std::mem::replace(prev, next) != next
            });
            drop(state);
            thread::park_timeout(Duration::from_millis(500));
        }
    }
}

/// 退出或升级时会话可能还没来得及析构。要等本机输出恢复再停进程。
pub fn shutdown() {
    let worker = {
        let mut state = STATE.lock().unwrap();
        state.stopping = true;
        state.worker.take()
    };
    if let Some(worker) = worker {
        worker.thread().unpark();
        let _ = worker.join();
    }
}

/// 只供单独运行的设备测试用。即使断言失败，也要在测试进程退出前等输出恢复。
#[cfg(test)]
pub(super) async fn with_muted_output(test: impl FnOnce()) {
    let mut lease = Some(Lease::acquire().unwrap());
    let timeout = Duration::from_secs(5);
    let muted = tokio::time::timeout(timeout, Lease::changed(&mut lease)).await;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        assert!(muted.unwrap());
        test();
    }));
    drop(lease);
    tokio::time::timeout(timeout, async {
        while STATE.lock().unwrap().worker.is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    // 两个输出，一开始只有第二个已静音。
    thread_local! {
        static DEFAULT: Cell<usize> = const { Cell::new(0) };
        static MUTED: [Cell<bool>; 2] = const { [Cell::new(false), Cell::new(true)] };
    }

    struct Fake(usize);

    impl Output for Fake {
        fn open() -> Result<Self> {
            Ok(Self(DEFAULT.get()))
        }
        fn is_default(&mut self) -> Result<bool> {
            Ok(DEFAULT.get() == self.0)
        }
        fn muted(&mut self) -> Result<bool> {
            Ok(MUTED.with(|m| m[self.0].get()))
        }
        fn set_muted(&mut self, mute: bool) -> Result<()> {
            MUTED.with(|m| m[self.0].set(mute));
            Ok(())
        }
    }

    #[test]
    fn follows_default_output_and_restores_only_what_it_muted() {
        let mut current = None;
        let states = || MUTED.with(|m| [m[0].get(), m[1].get()]);
        Guard::<Fake>::refresh(&mut current).unwrap();
        assert_eq!(states(), [true, true]);
        Guard::refresh(&mut current).unwrap();
        DEFAULT.set(1);
        Guard::refresh(&mut current).unwrap();
        assert_eq!(states(), [false, true]);
        Fake(1).set_muted(false).unwrap();
        Guard::refresh(&mut current).unwrap();
        drop(current);
        assert_eq!(states(), [false, true]);
    }

    /// 会短暂静音本机默认输出。单独运行，不和其它真实声音测试一起跑。
    #[tokio::test]
    #[ignore]
    async fn mute_until_last_session_leaves() {
        let mut device = super::super::backend::Speaker::open().unwrap();
        let initial = device.muted().unwrap();
        let a = Lease::acquire().unwrap();
        with_muted_output(|| {
            drop(a);
            assert!(device.muted().unwrap());
        })
        .await;
        assert_eq!(device.muted().unwrap(), initial);
    }
}
