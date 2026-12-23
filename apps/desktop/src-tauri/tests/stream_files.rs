//! 高性能模式的文件剪贴板（Mac → Windows）走一遍真的链路：进程内，只用本机回环地址，账户和密码都是明显的假值。
//! 被控端是 `hp-host` 的核心加一个假会话进程（airhand-link 的被控端一侧），收到公告后像资源管理器那样列目录、取内容。
//! 要证明的：公告里只有名称、大小、修改时间；粘贴取到的内容对；没开剪贴板同步时不公告；本机剪贴板换成别的以后取不到
//! （airhand-link 自己不拦，靠 `airhand_ctl::clip_files`）。

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use airhand_ctl::{Controller, EnrollRequest, Event, FileFailure, Identity, Options, RelayConfig, SessionHandle, Target};
use airhand_link::LinkConfig;
use airhand_link::files::{RemoteFile, RemoteOffer};
use airhand_link::host::{self, Acks, Admitted, HostEvents, Incoming, Platform, Request, Senders, Start, serve};
use airhand_proto::files::{FileError, FileKind};
use airhand_proto::session::{ByeReason, DeviceActionStatus};
use airhand_proto::signal::Reclaim;
use hp_enroll::test_auth::{NtlmTestAuthenticator, TestAccount};
use hp_host::{AuthenticatorFactory, HostConfig, HostCore, MemoryHostKeyStore, MemoryPairedStore};
use hp_relay::CertStore;
use tokio::sync::mpsc;

const USER: &str = "tester";
const PASSWORD: &str = "fake-Password-1";
const WAIT: Duration = Duration::from_secs(10);

struct NoAcks;
impl Acks for NoAcks {
    fn ack(&self, _: u8, _: u32, _: u64) {}
}

/// 假的被控端：把收到的文件公告交给测试
struct FakePlatform {
    offers: mpsc::UnboundedSender<RemoteOffer>,
    _senders: Senders,
}

impl Platform for FakePlatform {
    type Event = ();
    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(NoAcks)
    }
    async fn start(&mut self, _: Start) -> anyhow::Result<()> {
        Ok(())
    }
    async fn request(&mut self, req: Request) -> anyhow::Result<()> {
        if let Request::ClipboardFiles(offer) = req {
            offer.ready();
            let _ = self.offers.send(offer);
        }
        Ok(())
    }
    async fn next_event(&mut self) {
        std::future::pending().await
    }
    async fn event(&mut self, _: ()) -> anyhow::Result<Option<ByeReason>> {
        Ok(None)
    }
    async fn stop(self) {}
}

struct Events(mpsc::UnboundedSender<()>);
impl HostEvents for Events {
    fn server(&self, _: airhand_link::ServerState) {}
    async fn registered(&self, _: Reclaim, _: bool) {
        let _ = self.0.send(());
    }
    async fn released(&self) {}
    fn ended(&self, _: u64) {}
    fn offline(&self) {}
}

fn start_core() -> HostCore {
    let accounts = Arc::new(vec![TestAccount::new(USER, PASSWORD)]);
    let count = Arc::new(AtomicUsize::new(0));
    let auth: AuthenticatorFactory = Arc::new(move || Box::new(NtlmTestAuthenticator::new(accounts.clone(), count.clone())));
    let mut cfg =
        HostConfig::new(CertStore::Memory, auth, Arc::new(MemoryPairedStore::default()), Arc::new(MemoryHostKeyStore::default()));
    cfg.listen = (Ipv4Addr::LOCALHOST, 0).into();
    HostCore::start(cfg).unwrap()
}

/// 起假会话进程，等它登记上；返回收公告的一头
async fn start_session_process(core: &HostCore) -> mpsc::UnboundedReceiver<RemoteOffer> {
    let relay: SocketAddr = (Ipv4Addr::LOCALHOST, core.local_addr().port()).into();
    let link = Arc::new(LinkConfig::new(relay.to_string(), core.fingerprint(), "fake-host", "test").unwrap());
    let reclaim = Some(core.credential().reclaim());
    let gate = core.gate();
    let (offers_tx, offers) = mpsc::unbounded_channel();
    let (tx, mut registered) = mpsc::unbounded_channel();
    let (cmds_tx, cmds) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let _cmds_tx = cmds_tx;
        let session = move |inc: Incoming| {
            let (gate, offers) = (gate.clone(), offers_tx.clone());
            async move {
                let _ = serve(
                    inc,
                    &*gate,
                    2,
                    16,
                    |_, _| async { DeviceActionStatus::Unavailable },
                    move |_: &Admitted, senders| FakePlatform { offers, _senders: senders },
                )
                .await;
            }
        };
        host::run(link, false, reclaim, Arc::new(Events(tx)), session, cmds).await;
    });
    tokio::time::timeout(WAIT, registered.recv()).await.expect("会话进程没登记上").unwrap();
    offers
}

struct Rig {
    core: HostCore,
    ctl: Controller,
    target: Target,
    offers: mpsc::UnboundedReceiver<RemoteOffer>,
}

async fn rig() -> Rig {
    let core = start_core();
    let offers = start_session_process(&core).await;
    let id = Identity::generate();
    let e = airhand_ctl::enroll(&EnrollRequest {
        host: "127.0.0.1",
        port: core.local_addr().port(),
        username: USER,
        domain: None,
        password: PASSWORD,
        identity: &id,
        device_name: "测试用的 Mac",
        timeout: Duration::from_secs(20),
    })
    .await
    .expect("登记失败");
    let relay = RelayConfig { address: e.address.to_string(), fingerprint: e.relay_fingerprint.clone(), name: "test-controller".into() };
    let ctl = Controller::start(&relay, &id, tokio::runtime::Handle::current()).unwrap();
    ctl.wait_connected(WAIT).await.unwrap();
    let target = Target { code: e.code.clone(), host_key: Some(e.host_key.clone()), pairing: None, resume: None };
    Rig { core, ctl, target, offers }
}

impl Rig {
    /// 连上，返回命令句柄和「文件传不了」的事件
    async fn connect(&self, clipboard: bool) -> (SessionHandle, mpsc::UnboundedReceiver<(String, FileFailure)>) {
        let options = Options { clipboard, ..Options::default() };
        let mut s = self.ctl.connect_when_online(&self.target, &options, Duration::from_secs(15)).await.expect("连不上");
        let handle = s.handle();
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(e) = s.recv().await {
                if let Event::ClipboardFileError { name, reason } = e {
                    let _ = tx.send((name, reason));
                }
            }
        });
        (handle, rx)
    }

    async fn offer(&mut self) -> RemoteOffer {
        tokio::time::timeout(WAIT, self.offers.recv()).await.expect("没收到公告").unwrap()
    }
}

async fn read_all(mut f: RemoteFile) -> Result<Vec<u8>, FileError> {
    let mut out = vec![0; f.size() as usize];
    let mut pos = 0;
    while pos < out.len() {
        match f.read(&mut out[pos..]).await? {
            0 => break,
            n => pos += n,
        }
    }
    out.truncate(pos);
    Ok(out)
}

fn path(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

/// 临时目录（测试结束时删掉）：`资料/a.txt`、`单个.bin`，以及没选中的 `别的.txt`
struct Temp(PathBuf);
impl Temp {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("evershell-stream-files-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("资料")).unwrap();
        std::fs::write(dir.join("资料/a.txt"), b"hello").unwrap();
        std::fs::write(dir.join("单个.bin"), vec![7; 600_000]).unwrap();
        std::fs::write(dir.join("别的.txt"), b"secret").unwrap();
        // 文件夹里的链接：名字和指向的路径都不该让对方看到
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("别的.txt"), dir.join("资料/链接")).unwrap();
        Self(dir)
    }
    fn selected(&self) -> Vec<PathBuf> {
        vec![self.0.join("资料"), self.0.join("单个.bin"), self.0.join("不存在")]
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn copied_files_can_be_pasted_until_the_clipboard_changes() {
    let t = Temp::new("paste");
    let mut r = rig().await;
    let (s, mut errors) = r.connect(true).await;

    // 公告：选中的那几项（不存在的不算），文件夹不展开
    assert_eq!(s.set_clipboard_files(t.selected()).await, 2);
    let offer = r.offer().await;
    let items: Vec<_> = offer.items().iter().map(|e| (e.name().to_string(), e.kind, e.size)).collect();
    assert_eq!(items, [("资料".to_string(), FileKind::Dir, 0), ("单个.bin".to_string(), FileKind::File, 600_000)]);

    // 粘贴：列目录、取内容
    let single = offer.items()[1].clone();
    assert_eq!(read_all(offer.open(single.path.clone(), single.size, single.mtime)).await.unwrap(), vec![7; 600_000]);
    let list = offer.list(&path(&["资料"]), true).await.unwrap();
    assert_eq!(list.len(), 1);
    let a = &list[0];
    let mut full = path(&["资料"]);
    full.extend(a.path.clone());
    assert_eq!(read_all(offer.open(full.clone(), a.size, a.mtime)).await.unwrap(), b"hello");
    // 没选中的拿不到
    assert_eq!(read_all(offer.open(path(&["别的.txt"]), 6, None)).await.unwrap_err(), FileError::NotFound);

    // 又复制了一次（没有人来读过），然后本机剪贴板换成了别的：取不到，界面收到原因
    assert_eq!(s.set_clipboard_files(t.selected()).await, 2);
    let offer = r.offer().await;
    s.clear_clipboard_files();
    assert_eq!(read_all(offer.open(full.clone(), a.size, a.mtime)).await.unwrap_err(), FileError::Expired);
    let (name, reason) = tokio::time::timeout(WAIT, errors.recv()).await.unwrap().unwrap();
    assert_eq!((name.as_str(), reason), ("a.txt", FileFailure::Expired));

    // 换成文字、图片也一样
    assert_eq!(s.set_clipboard_files(t.selected()).await, 2);
    let offer = r.offer().await;
    s.set_clipboard("文字".into());
    assert_eq!(read_all(offer.open(full.clone(), a.size, a.mtime)).await.unwrap_err(), FileError::Expired);
    r.core.shutdown().await;
}

/// 关掉「与本机共享剪贴板」：公告过的取不到、列不了，之后的文字、文件都不发
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_the_clipboard_withdraws_everything() {
    let t = Temp::new("stop");
    let mut r = rig().await;
    let (s, _errors) = r.connect(true).await;
    assert_eq!(s.set_clipboard_files(t.selected()).await, 2);
    let offer = r.offer().await;
    s.stop_clipboard();
    assert_eq!(offer.list(&path(&["资料"]), true).await.unwrap_err(), FileError::Expired);
    let single = offer.items()[1].clone();
    assert_eq!(read_all(offer.open(single.path.clone(), single.size, single.mtime)).await.unwrap_err(), FileError::Expired);
    s.set_clipboard("文字".into());
    assert_eq!(s.set_clipboard_files(t.selected()).await, 0);
    assert!(tokio::time::timeout(Duration::from_secs(1), r.offers.recv()).await.is_err());
    r.core.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_offered_when_sharing_is_off() {
    let t = Temp::new("off");
    let mut r = rig().await;
    let (s, _errors) = r.connect(false).await;
    assert_eq!(s.set_clipboard_files(t.selected()).await, 0);
    assert!(tokio::time::timeout(Duration::from_secs(1), r.offers.recv()).await.is_err());
    r.core.shutdown().await;
}
