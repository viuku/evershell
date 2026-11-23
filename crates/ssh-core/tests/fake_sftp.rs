//! 用 russh 的服务端加 russh-sftp 的服务端起一个假的 SFTP，测真服务器上不好造的情况：
//! 大小报 0 或不报大小的文件（/proc 那种）、设备文件、目录环、对符号链接改权限、
//! SFTP 会话被服务器关掉以后重新打开。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode, Version};
use ssh_core::{Auth, ConnectConfig, Connection, HostKeyCheck, PermScope, connect_tcp};
use tokio::net::TcpListener;

/// 文件内容：跨好几个 32KB 块
fn content() -> Vec<u8> {
    (0..100_000u32).map(|i| (i * 7 % 251) as u8).collect()
}

fn host_key() -> &'static PrivateKey {
    static KEY: OnceLock<PrivateKey> = OnceLock::new();
    KEY.get_or_init(|| PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap())
}

#[derive(Clone, Default)]
struct Shared {
    /// 开过几次 sftp 子系统
    opened: Arc<Mutex<usize>>,
    /// 正在用的 sftp channel，测试从服务器这头关掉它
    live: Arc<Mutex<Option<(server::Handle, ChannelId)>>>,
}

#[derive(Clone, Default)]
struct SshServer {
    shared: Shared,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<Msg>>>>,
}

impl server::Server for SshServer {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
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
                *self.shared.opened.lock().unwrap() += 1;
                *self.shared.live.lock().unwrap() = Some((session.handle(), id));
                russh_sftp::server::run(channel.into_stream(), FakeFs::default()).await;
            }
            _ => session.channel_failure(id)?,
        }
        Ok(())
    }
}

fn attrs(perm: u32, size: Option<u64>) -> FileAttributes {
    FileAttributes { size, permissions: Some(perm), ..Default::default() }
}

/// 假文件系统：
/// - `/proc/meminfo` 大小报 0，`/no-size` 不报大小，两个都有 [`content`] 那么多内容；
/// - `/dev/zero` 是字符设备；`/link` 是符号链接；
/// - `/loop` 下面永远有一个叫 `again` 的子目录（目录环）
#[derive(Default)]
struct FakeFs {
    /// 每次 opendir 一个新的句柄（序号:路径），读过一次的记下
    next: u32,
    listed: HashSet<String>,
}

fn lookup(path: &str) -> Result<FileAttributes, StatusCode> {
    Ok(match path {
        "/proc/meminfo" => attrs(0o100444, Some(0)),
        "/no-size" => FileAttributes { permissions: Some(0o100644), ..Default::default() },
        "/dev/zero" => attrs(0o020666, Some(0)),
        "/link" => attrs(0o120777, Some(4)),
        p if p.starts_with("/loop") => attrs(0o040755, Some(0)),
        _ => return Err(StatusCode::NoSuchFile),
    })
}

fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() }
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
        lookup(&path).map(|attrs| Attrs { id, attrs })
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        lookup(&path).map(|attrs| Attrs { id, attrs })
    }

    async fn setstat(&mut self, id: u32, _: String, _: FileAttributes) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }

    async fn open(&mut self, id: u32, filename: String, _: OpenFlags, _: FileAttributes) -> Result<Handle, StatusCode> {
        lookup(&filename)?;
        Ok(Handle { id, handle: filename })
    }

    async fn read(&mut self, id: u32, handle: String, offset: u64, len: u32) -> Result<Data, StatusCode> {
        if handle == "/dev/zero" {
            return Ok(Data { id, data: vec![0; len as usize] });
        }
        let data = content();
        let start = offset as usize;
        if start >= data.len() {
            return Err(StatusCode::Eof);
        }
        let end = (start + len as usize).min(data.len());
        Ok(Data { id, data: data[start..end].to_vec() })
    }

    async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
        self.next += 1;
        Ok(Handle { id, handle: format!("{}:{path}", self.next) })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, StatusCode> {
        let path = handle.split_once(':').map_or("", |(_, p)| p);
        if path.starts_with("/loop") && self.listed.insert(handle.clone()) {
            return Ok(Name { id, files: vec![File::new("again", attrs(0o040755, Some(0)))] });
        }
        Err(StatusCode::Eof)
    }
}

async fn start() -> (Connection, Shared) {
    let config = Arc::new(server::Config { keys: vec![host_key().clone()], ..Default::default() });
    let mut server = SshServer::default();
    let shared = server.shared.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { server.run_on_socket(config, &listener).await });
    let stream = connect_tcp("127.0.0.1", port).await.unwrap();
    let conn = Connection::connect(stream, "tester", Auth::Password(String::new()), &ConnectConfig::new(HostKeyCheck::AcceptAny))
        .await
        .unwrap();
    (conn, shared)
}

/// /proc 下的文件大小报 0、有的服务器不报大小：照样读到文件结束，编辑器不会打开一个空文件
#[tokio::test]
async fn zero_size_and_sizeless_files_are_read_to_the_end() {
    let (conn, _) = start().await;
    let sftp = conn.sftp().await.unwrap();
    let mut progress = Vec::new();
    assert_eq!(sftp.read_file("/proc/meminfo", 1024 * 1024, |p| progress.push(p)).await.unwrap(), content());
    let last = progress.last().unwrap();
    assert_eq!((last.done, last.total), (content().len() as u64, content().len() as u64), "读到的比报的大小多时 total 跟着走");

    let mut buf = Vec::new();
    assert_eq!(sftp.download("/no-size", &mut buf, |_| {}).await.unwrap(), content().len() as u64);
    assert_eq!(buf, content());

    // 编辑器的大小上限照样生效
    let err = sftp.read_file("/no-size", 1000, |_| {}).await.err().unwrap();
    assert!(err.to_string().contains("上限"), "{err}");
    let err = sftp.read_file("/proc/meminfo", 40_000, |_| {}).await.err().unwrap();
    assert!(err.to_string().contains("上限"), "{err}");
}

/// 设备文件读不完（/dev/zero），不读
#[tokio::test]
async fn special_files_are_refused() {
    let (conn, _) = start().await;
    let sftp = conn.sftp().await.unwrap();
    let err = sftp.download("/dev/zero", &mut Vec::new(), |_| {}).await.err().unwrap();
    assert_eq!(err.to_string(), "「zero」是设备、管道等特殊文件，无法读取");
    let err = sftp.read_file("/dev/zero", 1024, |_| {}).await.err().unwrap();
    assert!(err.to_string().contains("特殊文件"), "{err}");
}

/// 目录环：下载文件夹、递归改权限、递归删除都要停下来，不能一直列下去
#[tokio::test]
async fn directory_loop_stops() {
    let (conn, _) = start().await;
    let sftp = conn.sftp().await.unwrap();
    let err = tokio::time::timeout(Duration::from_secs(20), sftp.walk("/loop")).await.expect("不应一直列下去").err().unwrap();
    assert!(err.to_string().starts_with("文件夹嵌套超过 128 层"), "{err}");
    let err = tokio::time::timeout(Duration::from_secs(20), sftp.chmod("/loop", 0o755, PermScope::All))
        .await
        .expect("不应一直列下去")
        .err()
        .unwrap();
    assert!(err.to_string().starts_with("文件夹嵌套超过 128 层"), "{err}");
    let err = tokio::time::timeout(Duration::from_secs(20), sftp.remove("/loop", true))
        .await
        .expect("不应一直列下去")
        .err()
        .unwrap();
    assert!(err.to_string().starts_with("文件夹嵌套超过 128 层"), "{err}");
}

/// 直接选中的符号链接不改：setstat 会顺着链接改到它指向的文件
#[tokio::test]
async fn chmod_refuses_symlink() {
    let (conn, _) = start().await;
    let sftp = conn.sftp().await.unwrap();
    for scope in [PermScope::Target, PermScope::All] {
        let err = sftp.chmod("/link", 0o644, scope).await.err().unwrap();
        assert_eq!(err.to_string(), "「link」是符号链接，无法修改权限");
    }
}

/// 服务器关掉 SFTP 的 channel（sftp-server 被杀）以后，下一次要 SFTP 时重新打开，不用断开重连
#[tokio::test]
async fn sftp_reopens_after_server_closes_it() {
    let (conn, shared) = start().await;
    let sftp = conn.sftp().await.unwrap();
    assert_eq!(sftp.home_dir().await.unwrap(), "/");
    conn.sftp().await.unwrap();
    assert_eq!(*shared.opened.lock().unwrap(), 1, "没断时用同一个");

    let (handle, id) = shared.live.lock().unwrap().take().unwrap();
    handle.close(id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !sftp.is_closed() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("服务器关掉以后应能发现已断开");
    assert!(sftp.home_dir().await.is_err(), "旧会话已不能用");

    let again = conn.sftp().await.unwrap();
    assert_eq!(again.home_dir().await.unwrap(), "/");
    assert_eq!(*shared.opened.lock().unwrap(), 2, "应重新打开一次");
}
