//! 两台服务器之间复制（`ssh_core::relay`，docs/specs/tab-windows.md「在两台服务器之间复制」）。
//!
//! 进程内的假 SFTP 服务器测真服务器上看不到、造不出的：源比目标快时内存里最多攒多少、
//! 一头中途出错时另一头是不是马上停下并关掉文件句柄、取消和丢掉 future 以后目标上的临时文件有没有清掉。
//!
//! 连 test-sshd 的测试（没开时打印“跳过”）测真实 OpenSSH 上的内容、覆盖、文件夹、权限不足：
//! 两条连接连同一台 test-sshd，各用本机 $TMPDIR 下的一个目录，要求测试机就是 SSH 服务器所在机器。

use std::collections::HashMap;
use std::future::Future;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode, Version};
use ssh_core::relay::{copy_file, copy_tree};
use ssh_core::{Auth, ConnectConfig, Connection, HostKeyCheck, Sftp, TransferProgress, connect_tcp};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const MIB: u64 = 1024 * 1024;

/// 不取消
fn never() -> impl Future<Output = ()> {
    std::future::pending()
}

/// 进度从 0 开始、单调，最后一条是 `size / size`
fn assert_progress(progress: &[TransferProgress], size: u64) {
    assert_eq!(progress.first().unwrap().done, 0);
    assert!(progress.windows(2).all(|w| w[0].done <= w[1].done), "进度应单调");
    assert_eq!(progress.last().unwrap(), &TransferProgress { done: size, total: size });
}

/// 只编译不运行：桌面端的 Tauri 命令要求 future 能跨线程（Send）
#[allow(dead_code)]
fn copy_futures_are_send(src: &Sftp, dst: &Sftp) {
    fn send<T: Send>(_: &T) {}
    let (_tx, rx) = oneshot::channel::<()>();
    send(&copy_file(src, "/a", dst, "/b", async { let _ = rx.await; }, |_| {}));
    send(&copy_tree(src, "/a", dst, "/b", never(), |_| {}));
}

// ———————————————————————— 假服务器 ————————————————————————

/// 源文件的内容按位置算出来，不占内存
fn byte_at(i: u64) -> u8 {
    (i.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 57) as u8 ^ i as u8
}

fn expected(len: u64) -> Vec<u8> {
    (0..len).map(byte_at).collect()
}

/// 假服务器上的源文件和大小。`/src/bad` 读到 [`BAD_AT`] 处报错
fn source_size(path: &str) -> Option<u64> {
    match path {
        "/src/big" | "/src/bad" => Some(64 * MIB),
        "/src/mid" => Some(16 * MIB),
        _ => None,
    }
}

const BAD_AT: u64 = 3 * MIB;
/// `/full/` 下的文件写到这里报错（像磁盘满了）
const FULL_AT: u64 = 2 * MIB;

/// 两条连接共用的假文件系统和计数
#[derive(Default)]
struct World {
    /// 源这头读出去的字节数
    served: AtomicU64,
    /// 目标这头写进来的字节数
    received: AtomicU64,
    /// 读出去、还没写进来的最多有多少：就是复制时本机内存里攒着的
    max_lag: AtomicU64,
    /// 目标上的文件：路径 → 内容
    files: Mutex<HashMap<String, Vec<u8>>>,
    /// 关掉过的句柄（句柄就是路径）
    closed: Mutex<Vec<String>>,
    /// 删过的路径
    removed: Mutex<Vec<String>>,
}

impl World {
    fn note_lag(&self) {
        let lag = self.served.load(Ordering::SeqCst).saturating_sub(self.received.load(Ordering::SeqCst));
        self.max_lag.fetch_max(lag, Ordering::SeqCst);
    }

    fn closed(&self, handle: &str) -> bool {
        self.closed.lock().unwrap().iter().any(|h| h == handle)
    }

    fn removed(&self, path: &str) -> bool {
        self.removed.lock().unwrap().iter().any(|p| p == path)
    }

    fn file_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.files.lock().unwrap().keys().cloned().collect();
        names.sort();
        names
    }
}

fn host_key() -> &'static PrivateKey {
    static KEY: OnceLock<PrivateKey> = OnceLock::new();
    KEY.get_or_init(|| PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap())
}

#[derive(Clone)]
struct SshServer {
    world: Arc<World>,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<Msg>>>>,
}

impl server::Server for SshServer {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        // 每条连接自己的 channel 表：两条连接的 channel 编号会重
        Self { world: self.world.clone(), channels: Arc::default() }
    }
}

impl server::Handler for SshServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().unwrap().insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn subsystem_request(&mut self, id: ChannelId, name: &str, session: &mut Session) -> Result<(), Self::Error> {
        let channel = self.channels.lock().unwrap().remove(&id);
        match channel {
            Some(channel) if name == "sftp" => {
                session.channel_success(id)?;
                russh_sftp::server::run(channel.into_stream(), FakeFs { world: self.world.clone() }).await;
            }
            _ => session.channel_failure(id)?,
        }
        Ok(())
    }
}

fn file_attrs(size: u64) -> FileAttributes {
    FileAttributes { size: Some(size), permissions: Some(0o100644), ..Default::default() }
}

fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() }
}

/// 假文件系统：`/src/*` 是只读的源文件（见 [`source_size`]），`/dst`、`/slow`、`/full` 是能写的目标目录：
/// `/slow` 下每次写入慢 1 毫秒，`/full` 下写到 [`FULL_AT`] 处报错。不报 posix-rename 扩展，上传走「改名」
struct FakeFs {
    world: Arc<World>,
}

impl FakeFs {
    fn lookup(&self, path: &str) -> Result<FileAttributes, StatusCode> {
        if let Some(size) = source_size(path) {
            return Ok(file_attrs(size));
        }
        if matches!(path, "/" | "/src" | "/dst" | "/slow" | "/full") {
            return Ok(FileAttributes { size: Some(0), permissions: Some(0o040755), ..Default::default() });
        }
        match self.world.files.lock().unwrap().get(path) {
            Some(data) => Ok(file_attrs(data.len() as u64)),
            None => Err(StatusCode::NoSuchFile),
        }
    }
}

impl russh_sftp::server::Handler for FakeFs {
    type Error = StatusCode;

    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, StatusCode> {
        Ok(Version::new())
    }

    async fn realpath(&mut self, id: u32, _: String) -> Result<Name, StatusCode> {
        Ok(Name { id, files: vec![File::dummy("/")] })
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        self.lookup(&path).map(|attrs| Attrs { id, attrs })
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        self.lookup(&path).map(|attrs| Attrs { id, attrs })
    }

    async fn open(&mut self, id: u32, filename: String, flags: OpenFlags, _: FileAttributes) -> Result<Handle, StatusCode> {
        if source_size(&filename).is_some() {
            return Ok(Handle { id, handle: filename });
        }
        if !["/dst/", "/slow/", "/full/"].iter().any(|d| filename.starts_with(d)) {
            return Err(StatusCode::PermissionDenied);
        }
        let mut files = self.world.files.lock().unwrap();
        if !flags.contains(OpenFlags::CREATE) && !files.contains_key(&filename) {
            return Err(StatusCode::NoSuchFile);
        }
        if flags.contains(OpenFlags::EXCLUDE) && files.contains_key(&filename) {
            return Err(StatusCode::Failure);
        }
        let file = files.entry(filename.clone()).or_default();
        if flags.contains(OpenFlags::TRUNCATE) {
            file.clear();
        }
        Ok(Handle { id, handle: filename })
    }

    async fn read(&mut self, id: u32, handle: String, offset: u64, len: u32) -> Result<Data, StatusCode> {
        let size = source_size(&handle).ok_or(StatusCode::Failure)?;
        if handle == "/src/bad" && offset >= BAD_AT {
            return Err(StatusCode::Failure);
        }
        if offset >= size {
            return Err(StatusCode::Eof);
        }
        let data: Vec<u8> = (offset..(offset + len as u64).min(size)).map(byte_at).collect();
        self.world.served.fetch_add(data.len() as u64, Ordering::SeqCst);
        self.world.note_lag();
        Ok(Data { id, data })
    }

    async fn write(&mut self, id: u32, handle: String, offset: u64, data: Vec<u8>) -> Result<Status, StatusCode> {
        if handle.starts_with("/full/") && offset >= FULL_AT {
            return Err(StatusCode::Failure);
        }
        if handle.starts_with("/slow/") {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        {
            // 已经删掉的文件照样能写（真文件系统上是写进没有名字的 inode），只是不再留着
            let mut files = self.world.files.lock().unwrap();
            if let Some(file) = files.get_mut(&handle) {
                let (start, end) = (offset as usize, offset as usize + data.len());
                if file.len() < end {
                    file.resize(end, 0);
                }
                file[start..end].copy_from_slice(&data);
            }
        }
        self.world.received.fetch_add(data.len() as u64, Ordering::SeqCst);
        self.world.note_lag();
        Ok(ok(id))
    }

    async fn close(&mut self, id: u32, handle: String) -> Result<Status, StatusCode> {
        self.world.closed.lock().unwrap().push(handle);
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, StatusCode> {
        self.world.removed.lock().unwrap().push(filename.clone());
        match self.world.files.lock().unwrap().remove(&filename) {
            Some(_) => Ok(ok(id)),
            None => Err(StatusCode::NoSuchFile),
        }
    }

    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, StatusCode> {
        let mut files = self.world.files.lock().unwrap();
        if files.contains_key(&to) {
            return Err(StatusCode::Failure);
        }
        let data = files.remove(&from).ok_or(StatusCode::NoSuchFile)?;
        files.insert(to, data);
        Ok(ok(id))
    }

    async fn fsetstat(&mut self, id: u32, _: String, _: FileAttributes) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }
}

/// 起一个假服务器，连两条：前一条当源服务器，后一条当目标服务器
async fn fake() -> (Connection, Connection, Arc<World>) {
    let world = Arc::new(World::default());
    let config = Arc::new(server::Config { keys: vec![host_key().clone()], ..Default::default() });
    let mut server = SshServer { world: world.clone(), channels: Arc::default() };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await });
    let connect = || async move {
        let stream = connect_tcp("127.0.0.1", port).await.unwrap();
        let cfg = ConnectConfig::new(HostKeyCheck::AcceptAny);
        Connection::connect(stream, "tester", Auth::Password(String::new()), &cfg).await.unwrap()
    };
    (connect().await, connect().await, world)
}

/// 源读得比目标写得快时，读出来还没写进去的最多是 1 MiB 管道加两头各 16 个在途请求（约 2 MiB），
/// 不会把整个文件读进内存
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn source_never_runs_far_ahead_of_destination() {
    let (a, b, world) = fake().await;
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let mut progress = Vec::new();
    let n = copy_file(&src, "/src/mid", &dst, "/slow/out", never(), |p| progress.push(p)).await.unwrap();
    assert_eq!(n, 16 * MIB);
    let same = world.files.lock().unwrap().get("/slow/out").is_some_and(|d| *d == expected(16 * MIB));
    assert!(same, "内容应逐字节相同");
    assert_progress(&progress, 16 * MIB);
    let lag = world.max_lag.load(Ordering::SeqCst);
    assert!(lag <= 3 * MIB, "源最多领先目标约 2 MiB，实际 {lag} 字节");
    assert!(lag >= MIB, "目标写得慢，管道应被填满过（{lag} 字节），否则这个测试没测到东西");
    assert_eq!(world.file_names(), ["/slow/out"], "不应留下临时文件");
}

/// 目标中途写不进去（像磁盘满了）：源马上停下、关掉文件句柄，目标上的临时文件关掉并删掉
#[tokio::test]
async fn destination_failure_stops_source_and_cleans_up() {
    let (a, b, world) = fake().await;
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let started = Instant::now();
    let err = tokio::time::timeout(Duration::from_secs(10), copy_file(&src, "/src/big", &dst, "/full/out", never(), |_| {}))
        .await
        .expect("目标出错后不应卡住")
        .unwrap_err();
    assert!(err.to_string().starts_with("无法写入目标文件："), "{err}");
    assert!(started.elapsed() < Duration::from_secs(5), "应很快返回：{:?}", started.elapsed());
    let served = world.served.load(Ordering::SeqCst);
    assert!(served <= FULL_AT + 3 * MIB, "源应马上停下，已读 {served} 字节");
    assert!(world.closed("/src/big"), "源文件的句柄应关掉");
    assert!(world.closed("/full/out.evershell-part"), "临时文件的句柄应关掉");
    assert!(world.removed("/full/out.evershell-part"), "临时文件应删掉");
    assert!(world.file_names().is_empty(), "目标上不应留下任何文件：{:?}", world.file_names());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(world.served.load(Ordering::SeqCst), served, "停下以后不应再读");
}

/// 源中途读不出来：目标马上停下，临时文件关掉并删掉，不会把读到一半的内容当成整个文件改名过去
#[tokio::test]
async fn source_failure_stops_destination_and_cleans_up() {
    let (a, b, world) = fake().await;
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let err = tokio::time::timeout(Duration::from_secs(10), copy_file(&src, "/src/bad", &dst, "/dst/out", never(), |_| {}))
        .await
        .expect("源出错后不应卡住")
        .unwrap_err();
    assert!(err.to_string().starts_with("无法读取源文件："), "{err}");
    assert!(world.closed("/src/bad"), "源文件的句柄应关掉");
    assert!(world.closed("/dst/out.evershell-part"), "临时文件的句柄应关掉");
    assert!(world.removed("/dst/out.evershell-part"), "临时文件应删掉");
    assert!(world.file_names().is_empty(), "目标上不应留下任何文件：{:?}", world.file_names());
    assert!(world.received.load(Ordering::SeqCst) <= BAD_AT);
}

/// 取消：两头马上停下、关掉句柄，临时文件删掉，报「复制已取消」。已经取消了的什么都不碰
#[tokio::test]
async fn cancel_stops_both_sides_and_cleans_up() {
    let (a, b, world) = fake().await;
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (tx, rx) = oneshot::channel::<()>();
    let mut tx = Some(tx);
    let cancel = async {
        let _ = rx.await;
    };
    let started = Instant::now();
    let copy = copy_file(&src, "/src/big", &dst, "/slow/out", cancel, |p| {
        if p.done >= MIB
            && let Some(tx) = tx.take()
        {
            let _ = tx.send(());
        }
    });
    let err = tokio::time::timeout(Duration::from_secs(10), copy).await.expect("取消后不应卡住").unwrap_err();
    assert_eq!(err.to_string(), "复制已取消");
    assert!(started.elapsed() < Duration::from_secs(5), "应很快停下：{:?}", started.elapsed());
    assert!(world.closed("/src/big"), "源文件的句柄应关掉");
    assert!(world.closed("/slow/out.evershell-part"), "临时文件的句柄应关掉");
    assert!(world.removed("/slow/out.evershell-part"), "临时文件应删掉");
    assert!(world.file_names().is_empty(), "目标上不应留下任何文件：{:?}", world.file_names());
    let served = world.served.load(Ordering::SeqCst);
    assert!(served <= 4 * MIB, "源应马上停下，已读 {served} 字节");

    // 开始前就已经取消了：不读也不写
    let opened = world.closed.lock().unwrap().len();
    let err = copy_file(&src, "/src/big", &dst, "/dst/again", std::future::ready(()), |_| {}).await.unwrap_err();
    assert_eq!(err.to_string(), "复制已取消");
    let err = copy_tree(&src, "/src", &dst, "/dst/tree", std::future::ready(()), |_| {}).await.unwrap_err();
    assert_eq!(err.to_string(), "复制已取消");
    assert_eq!(world.closed.lock().unwrap().len(), opened, "不应打开过任何文件");
    assert!(world.file_names().is_empty());
}

/// 调用方等不及收尾、直接丢掉复制的 future：目标上的临时文件随后被删掉
#[tokio::test]
async fn dropping_the_future_removes_the_part_file() {
    let (a, b, world) = fake().await;
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (tx, rx) = oneshot::channel::<()>();
    let mut tx = Some(tx);
    let copy = copy_file(&src, "/src/big", &dst, "/slow/out", never(), |p| {
        if p.done >= MIB
            && let Some(tx) = tx.take()
        {
            let _ = tx.send(());
        }
    });
    tokio::select! {
        _ = copy => panic!("不应这么快复制完"),
        _ = rx => {}
    }
    // copy 已经被丢掉
    tokio::time::timeout(Duration::from_secs(5), async {
        while !world.removed("/slow/out.evershell-part") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("丢掉以后应删掉临时文件");
    assert!(world.file_names().is_empty(), "目标上不应留下任何文件：{:?}", world.file_names());
}

// ———————————————————————— 真服务器（test-sshd） ————————————————————————

async fn connect() -> Option<Connection> {
    let (Ok(addr), Ok(user), Ok(key)) = (
        std::env::var("SSH_E2E_ADDR"),
        std::env::var("SSH_E2E_USER"),
        std::env::var("SSH_E2E_KEY"),
    ) else {
        eprintln!("跳过：未设置 SSH_E2E_ADDR / SSH_E2E_USER / SSH_E2E_KEY");
        return None;
    };
    let (host, port) = addr.rsplit_once(':').unwrap();
    let stream = connect_tcp(host, port.parse().unwrap()).await.unwrap();
    let pem = std::fs::read_to_string(key).unwrap();
    // 本机测试服务器，不校验指纹
    let cfg = ConnectConfig::new(HostKeyCheck::AcceptAny);
    let auth = Auth::PrivateKey { pem, passphrase: None, password: None };
    Some(Connection::connect(stream, &user, auth, &cfg).await.unwrap())
}

/// 两条连接当作两台服务器
async fn two_servers() -> Option<(Connection, Connection)> {
    Some((connect().await?, connect().await?))
}

/// 每个测试自己的目录（测试是并行跑的），放在本机 $TMPDIR 下
fn fresh_dir(name: &str) -> String {
    let tmp = std::env::temp_dir();
    let tmp = tmp.to_str().unwrap().trim_end_matches('/');
    let dir = format!("{tmp}/ssh-core-relay-{}-{name}", std::process::id());
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir(&dir).unwrap();
    dir
}

/// 可复现的伪随机字节
fn pseudo_random(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

/// 目录里的文件名（排好序），用来确认没留下 .evershell-part
fn names(dir: &str) -> Vec<String> {
    let mut names: Vec<String> =
        std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

/// 整棵树：相对路径 → 文件内容（文件夹为 None），不跟进符号链接
fn tree(root: &str) -> Vec<(String, Option<Vec<u8>>)> {
    fn visit(root: &std::path::Path, dir: &std::path::Path, out: &mut Vec<(String, Option<Vec<u8>>)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let rel = path.strip_prefix(root).unwrap().to_str().unwrap().to_string();
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                out.push((rel, None));
                visit(root, &path, out);
            } else if kind.is_file() {
                out.push((rel, Some(std::fs::read(&path).unwrap())));
            } else {
                out.push((rel, Some(b"<symlink>".to_vec())));
            }
        }
    }
    let mut out = Vec::new();
    visit(std::path::Path::new(root), std::path::Path::new(root), &mut out);
    out.sort();
    out
}

/// 一个很大的稀疏文件：建得快、不占磁盘，读完要很久。用来看复制是不是真停下了
fn huge_sparse(path: &str) {
    std::fs::File::create(path).unwrap().set_len(4 << 30).unwrap();
}

fn mode(path: &str) -> u32 {
    std::fs::metadata(path).unwrap().mode() & 0o7777
}

#[tokio::test]
async fn copy_file_streams_between_two_servers() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("stream-src"), fresh_dir("stream-dst"));
    let (from, to) = (format!("{from_dir}/big.bin"), format!("{to_dir}/big.bin"));
    let data = pseudo_random(20 * MIB as usize + 3, 11);
    std::fs::write(&from, &data).unwrap();

    let mut progress = Vec::new();
    let n = copy_file(&src, &from, &dst, &to, never(), |p| progress.push(p)).await.unwrap();
    assert_eq!(n, data.len() as u64);
    assert!(std::fs::read(&to).unwrap() == data, "内容应逐字节相同");
    assert_progress(&progress, n);
    assert_eq!(names(&to_dir), ["big.bin"], "不应留下临时文件");
    assert!(std::fs::read(&from).unwrap() == data, "源不动");

    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 目标已存在：照上传的做法先写临时文件再改名盖过去，权限位照原文件
#[tokio::test]
async fn copy_file_overwrites_via_temp_file() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("overwrite-src"), fresh_dir("overwrite-dst"));
    let (from, to) = (format!("{from_dir}/site.conf"), format!("{to_dir}/site.conf"));
    let data = pseudo_random(300 * 1024 + 7, 3);
    std::fs::write(&from, &data).unwrap();
    std::fs::write(&to, b"old content\n").unwrap();
    std::fs::set_permissions(&to, std::fs::Permissions::from_mode(0o640)).unwrap();
    let before = std::fs::metadata(&to).unwrap().ino();

    copy_file(&src, &from, &dst, &to, never(), |_| {}).await.unwrap();
    assert!(std::fs::read(&to).unwrap() == data, "内容应换成新的");
    assert_eq!(mode(&to), 0o640, "权限位应保留");
    assert_ne!(std::fs::metadata(&to).unwrap().ino(), before, "应是临时文件改名盖过去，不是原地截断重写");
    assert_eq!(names(&to_dir), ["site.conf"], "不应留下临时文件");

    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 复制整个文件夹：多层、空文件夹、空文件、名字带空格和中文；符号链接照「下载文件夹」的规矩不复制。
/// 目标已有同名文件夹时合并：同名文件覆盖，别的文件留着
#[tokio::test]
async fn copy_tree_recreates_structure() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("tree-src"), fresh_dir("tree-dst"));
    let root = format!("{from_dir}/日志 备份");
    std::fs::create_dir_all(format!("{root}/空文件夹")).unwrap();
    std::fs::create_dir_all(format!("{root}/多 层/二 层/三层")).unwrap();
    std::fs::write(format!("{root}/a.txt"), pseudo_random(100 * 1024, 1)).unwrap();
    std::fs::write(format!("{root}/多 层/二 层/三层/深.bin"), pseudo_random(50 * 1024 + 9, 2)).unwrap();
    std::fs::write(format!("{root}/多 层/空文件.txt"), b"").unwrap();
    symlink("a.txt", format!("{root}/link")).unwrap();
    let total = 100 * 1024 + 50 * 1024 + 9;

    // 复制到不存在的地方：整棵树建出来
    let fresh = format!("{to_dir}/新的 文件夹");
    let mut progress = Vec::new();
    let n = copy_tree(&src, &root, &dst, &fresh, never(), |p| progress.push(p)).await.unwrap();
    assert_eq!(n, total);
    assert_eq!(progress.first().unwrap(), &TransferProgress { done: 0, total: 0 }, "列文件夹时 total 为 0");
    assert_progress(&progress[1..], total);
    let want: Vec<_> = tree(&root).into_iter().filter(|(rel, _)| rel != "link").collect();
    assert_eq!(tree(&fresh), want, "结构和内容应一致，符号链接不复制");

    // 合并进已有的同名文件夹
    let merged = format!("{to_dir}/日志 备份");
    std::fs::create_dir_all(format!("{merged}/多 层")).unwrap();
    std::fs::write(format!("{merged}/a.txt"), b"old").unwrap();
    std::fs::write(format!("{merged}/多 层/留着.txt"), b"keep").unwrap();
    copy_tree(&src, &root, &dst, &merged, never(), |_| {}).await.unwrap();
    let mut want = want.clone();
    want.push(("多 层/留着.txt".into(), Some(b"keep".to_vec())));
    want.sort();
    assert_eq!(tree(&merged), want, "同名文件覆盖，别的文件留着");
    assert!(std::fs::symlink_metadata(format!("{root}/link")).unwrap().file_type().is_symlink(), "源不动");

    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 目标目录不可写：很快返回「无法写入目标文件」，源的读取跟着停下（源有 4 GiB，没停的话要读很久，
/// 或者卡在管道满了没人读上），目标处什么都不留
#[tokio::test]
async fn destination_error_stops_source_read() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("dst-error-src"), fresh_dir("dst-error-dst"));
    let from = format!("{from_dir}/huge.bin");
    huge_sparse(&from);
    std::fs::create_dir(format!("{from_dir}/folder")).unwrap();
    std::fs::write(format!("{from_dir}/folder/a.txt"), b"a").unwrap();
    std::fs::set_permissions(&to_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

    let started = Instant::now();
    let to = format!("{to_dir}/huge.bin");
    let copy = copy_file(&src, &from, &dst, &to, never(), |_| {});
    let err = tokio::time::timeout(Duration::from_secs(20), copy).await.expect("目标出错后不应卡住").unwrap_err();
    assert!(err.to_string().starts_with("无法写入目标文件："), "{err}");
    assert!(started.elapsed() < Duration::from_secs(5), "应很快返回：{:?}", started.elapsed());
    assert!(names(&to_dir).is_empty(), "目标处不应留下任何文件：{:?}", names(&to_dir));

    let err = copy_tree(&src, &format!("{from_dir}/folder"), &dst, &format!("{to_dir}/folder"), never(), |_| {})
        .await
        .unwrap_err();
    assert!(err.to_string().starts_with("无法创建目标文件夹"), "{err}");

    std::fs::set_permissions(&to_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 源读不了：报「无法读取源文件」，目标上的原文件一字不差，不留临时文件
#[tokio::test]
async fn source_error_leaves_no_partial_file() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("src-error-src"), fresh_dir("src-error-dst"));
    let from = format!("{from_dir}/secret.bin");
    std::fs::write(&from, pseudo_random(2 * MIB as usize, 4)).unwrap();
    // stat 得到，打不开
    std::fs::set_permissions(&from, std::fs::Permissions::from_mode(0o000)).unwrap();
    let to = format!("{to_dir}/keep.txt");
    std::fs::write(&to, b"original\n").unwrap();

    let err = copy_file(&src, &from, &dst, &to, never(), |_| {}).await.unwrap_err();
    assert_eq!(err.to_string(), "无法读取源文件：权限不足");
    assert_eq!(std::fs::read(&to).unwrap(), b"original\n", "原文件应一字不差");
    assert_eq!(names(&to_dir), ["keep.txt"], "不应留下临时文件");

    let err = copy_file(&src, &format!("{from_dir}/没有这个"), &dst, &to, never(), |_| {}).await.unwrap_err();
    assert_eq!(err.to_string(), "无法读取源文件：文件或目录不存在");
    let err = copy_file(&src, &from_dir, &dst, &format!("{to_dir}/dir"), never(), |_| {}).await.unwrap_err();
    assert_eq!(err.to_string(), "无法读取源文件：该路径是目录");
    assert_eq!(names(&to_dir), ["keep.txt"]);

    std::fs::set_permissions(&from, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 取消：报「复制已取消」，返回时目标上的临时文件已经删掉，原文件一字不差。
/// 复制文件夹时取消，已经复制完的文件留着，正在复制的那个不留半个
#[tokio::test]
async fn cancel_leaves_no_partial_file() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("cancel-src"), fresh_dir("cancel-dst"));
    let from = format!("{from_dir}/huge.bin");
    huge_sparse(&from);
    let to = format!("{to_dir}/target.bin");
    std::fs::write(&to, b"original\n").unwrap();

    let cancel_at = |at: u64| {
        let (tx, rx) = oneshot::channel::<()>();
        let mut tx = Some(tx);
        let progress = move |p: TransferProgress| {
            if p.done >= at
                && let Some(tx) = tx.take()
            {
                let _ = tx.send(());
            }
        };
        (async move { let _ = rx.await; }, progress)
    };

    let (cancel, progress) = cancel_at(4 * MIB);
    let started = Instant::now();
    let copy = copy_file(&src, &from, &dst, &to, cancel, progress);
    let err = tokio::time::timeout(Duration::from_secs(20), copy).await.expect("取消后不应卡住").unwrap_err();
    assert_eq!(err.to_string(), "复制已取消");
    assert!(started.elapsed() < Duration::from_secs(5), "应很快停下：{:?}", started.elapsed());
    assert_eq!(std::fs::read(&to).unwrap(), b"original\n", "原文件应一字不差");
    assert_eq!(names(&to_dir), ["target.bin"], "返回时临时文件应已删掉");

    // 文件夹：先复制完的小文件留着，大文件中途取消
    let folder = format!("{from_dir}/folder");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(format!("{folder}/a small.txt"), b"small").unwrap();
    std::fs::rename(&from, format!("{folder}/z huge.bin")).unwrap();
    let (cancel, progress) = cancel_at(4 * MIB);
    let to_folder = format!("{to_dir}/folder");
    let copy = copy_tree(&src, &folder, &dst, &to_folder, cancel, progress);
    let err = tokio::time::timeout(Duration::from_secs(20), copy).await.expect("取消后不应卡住").unwrap_err();
    assert_eq!(err.to_string(), "复制已取消");
    assert_eq!(names(&format!("{to_dir}/folder")), ["a small.txt"], "正在复制的那个不应留下");
    assert_eq!(std::fs::read(format!("{to_dir}/folder/a small.txt")).unwrap(), b"small");

    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}

/// 丢掉复制的 future（调用方不等收尾）：目标上的临时文件随后被删掉，原文件一字不差
#[tokio::test]
async fn dropping_the_future_leaves_no_partial_file() {
    let Some((a, b)) = two_servers().await else { return };
    let (src, dst) = (a.sftp().await.unwrap(), b.sftp().await.unwrap());
    let (from_dir, to_dir) = (fresh_dir("drop-src"), fresh_dir("drop-dst"));
    let from = format!("{from_dir}/huge.bin");
    huge_sparse(&from);
    let to = format!("{to_dir}/target.bin");
    std::fs::write(&to, b"original\n").unwrap();

    let (tx, rx) = oneshot::channel::<()>();
    let mut tx = Some(tx);
    let copy = copy_file(&src, &from, &dst, &to, never(), |p| {
        if p.done >= 4 * MIB
            && let Some(tx) = tx.take()
        {
            let _ = tx.send(());
        }
    });
    tokio::select! {
        _ = copy => panic!("不应这么快复制完"),
        _ = rx => {}
    }
    assert!(names(&to_dir).contains(&"target.bin.evershell-part".to_string()), "丢掉之前应正在写临时文件");
    tokio::time::timeout(Duration::from_secs(5), async {
        while names(&to_dir) != ["target.bin"] {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("丢掉以后临时文件应被删掉");
    assert_eq!(std::fs::read(&to).unwrap(), b"original\n", "原文件应一字不差");

    std::fs::remove_dir_all(&from_dir).unwrap();
    std::fs::remove_dir_all(&to_dir).unwrap();
    a.disconnect().await.unwrap();
    b.disconnect().await.unwrap();
}
