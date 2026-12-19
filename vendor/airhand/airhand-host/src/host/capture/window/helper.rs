//! 为所有用户安装时，SYSTEM 被控端只负责选窗、输入和编码，WGC 在登录用户的进程中运行。
//! 每次打开只交给助手一个窗口的身份。管道传控制字，画面留在显卡上：
//!
//! * 被控端按采集帧率请求 NEXT，助手回 IDLE、FRAME 或 CLOSED。一次只取一帧，不排队。
//! * 首帧和大小改变时助手先回宽高，被控端检查尺寸、创建共享纹理、把 NT 句柄复制到助手。
//!   不用全局名称，也不在 SYSTEM 进程中打开用户提供的句柄。
//! * 助手取得 key 0，写完交出 key 1；被控端取得 key 1，复制到自己的帧池后归还 key 0。
//!   编码器不会看到下一帧覆盖这张纹理。失败时结束本次采集，不重开 HWND，不回退到桌面。

use std::fs::File;
use std::io::{self, Read, Write};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::{Duration, Instant};

use airhand_proto::session::ApplicationState;
use anyhow::{Context, Result, bail, ensure};
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{
    DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, S_OK, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX, D3D11_RESOURCE_MISC_SHARED_NTHANDLE, ID3D11Device1,
    ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::{
    DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE, IDXGIKeyedMutex, IDXGIResource1,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, TerminateProcess, WaitForSingleObject,
};
use windows::core::{Interface, PCWSTR};

use super::{D3dSource, GpuFrame, Target, Window, WindowCapture, check_size, copy_frame, source};
use crate::host::capture::{CaptureUpdate, Capturer, FramePool};
use crate::host::user_process::{self, Child, Owned};

const NEXT: u64 = 0;
const IDLE: u64 = 0;
const FRAME: u64 = 1;
const CLOSED: u64 = 2;
const TIMEOUT: Duration = Duration::from_secs(5);

fn launch(args: &str) -> Result<Child> {
    let token = user_process::user_token().context("getting the signed-in user's token")?;
    user_process::launch(&token, args)
}

/// 关掉管道后助手会自己退出。WGC 或驱动卡住时也不能在断开后留着它。
struct Process {
    handle: Owned,
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            if WaitForSingleObject(self.handle.0, 300) == WAIT_TIMEOUT {
                let _ = TerminateProcess(self.handle.0, 1);
            }
        }
    }
}

pub(super) fn probe_as_user() -> Result<()> {
    check_probe(launch("--capture-window probe")?)
}

pub(super) fn check_probe(child: Child) -> Result<()> {
    let process = Process {
        handle: child.process,
    };
    let mut code = 0;
    unsafe {
        ensure!(
            WaitForSingleObject(process.handle.0, TIMEOUT.as_millis() as u32) == WAIT_OBJECT_0,
            "window capture probe timed out"
        );
        GetExitCodeProcess(process.handle.0, &mut code)?;
    }
    ensure!(code == 0, "window capture probe exited with {code:#x}");
    Ok(())
}

struct Shared {
    texture: ID3D11Texture2D,
    lock: IDXGIKeyedMutex,
    size: (u32, u32),
}

impl Shared {
    fn create(src: &D3dSource, size: (u32, u32), process: HANDLE) -> Result<(Self, u64)> {
        let flags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0;
        let texture = GpuFrame::allocate(src, size.0, size.1, flags as u32)?;
        let lock = texture.cast()?;
        let resource: IDXGIResource1 = texture.cast()?;
        let mut remote = HANDLE::default();
        unsafe {
            let handle = Owned(resource.CreateSharedHandle(
                None,
                DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                PCWSTR::null(),
            )?);
            DuplicateHandle(
                GetCurrentProcess(),
                handle.0,
                process,
                &mut remote,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )?;
        }
        Ok((
            Self {
                texture,
                lock,
                size,
            },
            remote.0 as u64,
        ))
    }

    fn open(src: &D3dSource, size: (u32, u32), handle: u64) -> Result<Self> {
        let handle = Owned(HANDLE(handle as *mut _));
        let device: ID3D11Device1 = src.device().cast()?;
        let texture: ID3D11Texture2D =
            unsafe { device.OpenSharedResource1(handle.0) }.context("OpenSharedResource1")?;
        let lock = texture.cast()?;
        Ok(Self {
            texture,
            lock,
            size,
        })
    }

    fn access<T>(&self, key: u64, copy: impl FnOnce(&ID3D11Texture2D) -> Result<T>) -> Result<T> {
        // AcquireSync 的 WAIT_ABANDONED 和 WAIT_TIMEOUT 也是正数，windows-rs 的 Result
        // 会把它们当成功。必须检查原始 HRESULT，只有 S_OK 时才拥有纹理。
        let hr = unsafe { (self.lock.vtable().AcquireSync)(self.lock.as_raw(), key, 1000) };
        ensure!(hr == S_OK, "AcquireSync({key}): {hr:?}");
        let result = copy(&self.texture);
        unsafe { self.lock.ReleaseSync(1 - key) }.context("ReleaseSync")?;
        result
    }
}

fn dimensions(word: u64) -> Result<(u32, u32)> {
    let (w, h) = ((word >> 32) as u32, word as u32);
    check_size(SizeInt32 {
        Width: w as i32,
        Height: h as i32,
    })?;
    Ok((w, h))
}

fn read_word(input: &mut impl Read) -> io::Result<u64> {
    let mut bytes = [0; 8];
    input.read_exact(&mut bytes)?;
    Ok(u64::from_le_bytes(bytes))
}

// ───────────────────────────── 被控端 ─────────────────────────────

/// 匿名管道是同步的。单独做 I/O，助手没响应也不阻塞采集线程检查退订和超时。
fn exchange(
    mut input: File,
    mut output: File,
    window: Window,
    luid: u64,
    requests: Receiver<u64>,
    replies: SyncSender<u64>,
) -> io::Result<()> {
    let ids = (u64::from(window.tid) << 32) | u64::from(window.pid);
    for word in [window.handle as u64, ids, luid] {
        input.write_all(&word.to_le_bytes())?;
    }
    for word in requests {
        input.write_all(&word.to_le_bytes())?;
        if replies.send(read_word(&mut output)?).is_err() {
            break;
        }
    }
    Ok(())
}

pub(super) struct Capture {
    target: Arc<Target>,
    source: Arc<D3dSource>,
    shared: Option<Shared>,
    waiting: Option<Instant>,
    requests: SyncSender<u64>,
    replies: Receiver<u64>,
    // 在 requests 之后析构，先断开管道，再等助手退出。
    process: Process,
}

impl Capture {
    pub(super) fn open(target: Arc<Target>) -> Result<Self> {
        Self::start(target, launch("--capture-window")?)
    }

    pub(super) fn start(target: Arc<Target>, child: Child) -> Result<Self> {
        let Child {
            process,
            input,
            output,
        } = child;
        let process = Process { handle: process };
        let source = source(None)?;
        let window = target.window;
        let luid = source.luid();
        let (requests, rx) = mpsc::sync_channel::<u64>(1);
        let (tx, replies) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("window-ipc".into())
            .spawn(move || {
                if let Err(e) = exchange(input, output, window, luid, rx, tx) {
                    tracing::debug!("window capture pipe closed: {e}");
                }
            })?;
        Ok(Self {
            target,
            source,
            shared: None,
            waiting: None,
            requests,
            replies,
            process,
        })
    }

    fn request(&mut self, word: u64) -> Result<()> {
        self.requests
            .try_send(word)
            .context("window capture request")?;
        self.waiting = Some(Instant::now());
        Ok(())
    }
}

impl Capturer for Capture {
    fn next(&mut self, timeout: Duration, pool: &mut FramePool, _: bool) -> Result<CaptureUpdate> {
        if let Some(since) = self.waiting {
            ensure!(since.elapsed() < TIMEOUT, "window capture helper timed out");
        } else {
            self.request(NEXT)?;
        }
        let reply = match self.replies.recv_timeout(timeout) {
            Ok(word) => word,
            Err(mpsc::RecvTimeoutError::Timeout) => return Ok(CaptureUpdate::default()),
            Err(_) => bail!("window capture helper exited"),
        };
        self.waiting = None;
        match reply {
            IDLE => {}
            CLOSED => {
                self.target.closed.store(true, Ordering::Release);
                bail!("the selected window closed");
            }
            FRAME => {
                let shared = self.shared.as_ref().context("frame before texture")?;
                let (w, h) = shared.size;
                let frame = shared.access(1, |tex| {
                    // 助手启动和取帧期间可能已锁屏、换了窗口或改了录屏保护。
                    match self.target.state() {
                        ApplicationState::Active | ApplicationState::Inactive => {
                            copy_frame(pool, &self.source, tex, w, h).map(Some)
                        }
                        ApplicationState::Minimized => Ok(None),
                        _ => bail!("window is unavailable"),
                    }
                })?;
                if frame.is_some() {
                    self.target.ready.store(true, Ordering::Release);
                }
                return Ok(CaptureUpdate {
                    frame,
                    ..Default::default()
                });
            }
            word => {
                let size = dimensions(word)?;
                let (shared, handle) = Shared::create(&self.source, size, self.process.handle.0)?;
                self.shared = Some(shared);
                self.request(handle)?;
            }
        }
        Ok(CaptureUpdate::default())
    }
}

// ───────────────────────────── 登录用户的助手 ─────────────────────────────

pub(crate) fn helper_main(args: &[String]) -> i32 {
    let result = match args {
        [arg] if arg == "probe" => super::probe(),
        [] => capture(),
        _ => return 1,
    };
    if let Err(e) = result {
        tracing::warn!("window capture helper: {e:#}");
        return 1;
    }
    0
}

fn capture() -> Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut send = |word: u64| -> io::Result<()> {
        output.write_all(&word.to_le_bytes())?;
        output.flush()
    };
    let handle = read_word(&mut input)?;
    let ids = read_word(&mut input)?;
    let luid = read_word(&mut input)?;
    let window = Window {
        handle: handle.try_into()?,
        pid: ids as u32,
        tid: (ids >> 32) as u32,
    };
    let target = Target::new(window, 1);
    let mut capture = WindowCapture::open(target.clone(), Some(luid))?;
    let mut shared: Option<Shared> = None;
    while let Ok(NEXT) = read_word(&mut input) {
        match target.state() {
            ApplicationState::Closed => {
                send(CLOSED)?;
                break;
            }
            ApplicationState::Locked => bail!("the user desktop is locked"),
            _ => {}
        }
        let frame = capture.copy_next(Duration::from_millis(100), |src, tex, w, h| {
            if shared.as_ref().is_none_or(|s| s.size != (w, h)) {
                send((u64::from(w) << 32) | u64::from(h))?;
                let handle = read_word(&mut input)?;
                shared = Some(Shared::open(src, (w, h), handle)?);
            }
            shared.as_ref().unwrap().access(0, |dst| {
                unsafe { src.context().CopyResource(dst, tex) };
                Ok(())
            })
        })?;
        send(if frame.is_some() { FRAME } else { IDLE })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untrusted_texture_sizes_are_checked_before_allocation() {
        let size = |w: u32, h: u32| dimensions((u64::from(w) << 32) | u64::from(h));
        assert_eq!(size(801, 603).unwrap(), (801, 603));
        assert!(size(0, 480).is_err());
        assert!(size(640, 0).is_err());
        assert!(size(8192, 4321).is_err());
        assert!(size(u32::MAX, 1).is_err());
        assert!(dimensions(u64::MAX).is_err());
    }
}
