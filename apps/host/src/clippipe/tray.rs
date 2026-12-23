//! 图标程序（`evershell-host-tray.exe`，登录用户身份）一侧：一直连着本会话里的会话进程（断了每秒重连），
//! 替它放剪贴板里的文件、读本机的文件。借自 airhand v0.5.1 `winsvc/clip.rs` 的「托盘一侧」，来源和差异见 `super` 的说明。
//!
//! 会话进程没在运行（服务停了、本会话不是控制台会话）时就一直每秒试一次，不报错、不弹窗；连不上不影响图标程序的其他功能。

use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airhand_link::files::{LocalFs, Provider};
use airhand_proto::files::{FileEntry, FileError};
use tracing::debug;

use super::{
    Conn, CopiedError, Frame, ITEMS_JSON, LIST_WAIT, Limits, Msg, READ_CHUNK, READ_WAIT, SMALL_JSON, fit, json_paths, os, pump,
};
use crate::clipfiles::{self, Source, SourceFile};

#[derive(Default)]
pub(super) struct TraySide {
    /// 会话进程要公告的本机文件
    locals: Mutex<HashMap<u64, Arc<LocalFs>>>,
    /// 打开着的本机文件
    readers: Mutex<HashMap<u64, SharedReader>>,
}

type SharedReader = Arc<Mutex<Box<dyn Read + Send>>>;

/// 起一个后台线程（自带一个小的异步运行时），一直跑到进程退出。起不来就算了（剪贴板里的文件不工作，别的照常）
pub fn start() {
    let _ = std::thread::Builder::new()
        .name("evershell-tray-clip".into())
        .spawn(|| {
            let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .max_blocking_threads(8)
                .enable_all()
                .build()
            else {
                return;
            };
            rt.block_on(run());
        });
}

async fn run() {
    let name = os::pipe_name(os::my_session());
    loop {
        // 打不开（会话进程没在运行、不是控制台会话）、所有者不对（不是会话进程建的，见 os.rs 第 4 条）：一秒后再试
        if let Ok(pipe) = os::open(&name) {
            debug!("已连上会话进程，替它处理剪贴板里的文件");
            let (conn, rx) = Conn::new(Limits::FULL);
            let side = Arc::new(TraySide::default());
            let c = conn.clone();
            pump(pipe, conn, rx, move |f| from_agent(&c, &side, f)).await;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// 会话进程发来的（回答之外的）
pub(super) fn from_agent(conn: &Arc<Conn>, side: &Arc<TraySide>, f: Frame) {
    match f.msg {
        Msg::Place { key, items } => clipfiles::apply_source(Arc::new(ProxySource {
            conn: conn.clone(),
            key,
            items,
        })),
        Msg::Withdraw { key } => clipfiles::withdraw_key(key),
        Msg::ReadCopied { req } => {
            let conn = conn.clone();
            tokio::task::spawn_blocking(move || {
                let (paths, error) = match crate::clipboard::copied_files() {
                    Ok(paths) => (
                        fit(json_paths(paths.unwrap_or_default()), ITEMS_JSON - SMALL_JSON),
                        None,
                    ),
                    Err(arboard::Error::ClipboardOccupied) => (Vec::new(), Some(CopiedError::Occupied)),
                    Err(_) => (Vec::new(), Some(CopiedError::Other)),
                };
                conn.send(Msg::Copied { req, paths, error }, Vec::new())
            });
        }
        Msg::Local { req, id, paths } => {
            let (conn, side) = (conn.clone(), side.clone());
            tokio::task::spawn_blocking(move || {
                // 以登录用户的身份读：读不了的文件 LocalFs 自己会跳过、报「拒绝访问」
                let fs = Arc::new(LocalFs::new(&paths));
                let items = fit(fs.items(), ITEMS_JSON - SMALL_JSON);
                side.locals.lock().unwrap().insert(id, fs);
                conn.send(Msg::Items { req, items }, Vec::new());
            });
        }
        Msg::LocalList { req, id, path } => {
            let (conn, side) = (conn.clone(), side.clone());
            tokio::task::spawn_blocking(move || {
                let fs = side.locals.lock().unwrap().get(&id).cloned();
                // 路径是主控端给的（不可信）：LocalFs 只认公告过的那几项下面的、每段名字合法的、不跟随链接出去的
                let r = fs.map_or(Err(FileError::Expired), |fs| fs.read_dir(&path));
                let (entries, error) = match r {
                    Ok(e) => (e, None),
                    Err(e) => (Vec::new(), Some(e)),
                };
                conn.send(Msg::Listed { req, entries, error }, Vec::new());
            });
        }
        Msg::LocalOpen {
            req,
            id,
            file,
            path,
            offset,
        } => {
            let (conn, side) = (conn.clone(), side.clone());
            tokio::task::spawn_blocking(move || {
                let fs = side.locals.lock().unwrap().get(&id).cloned();
                let r = fs.map_or(Err(FileError::Expired), |fs| fs.open(&path, offset));
                let (entry, error) = match r {
                    Ok((reader, entry)) => {
                        side.readers.lock().unwrap().insert(file, Arc::new(Mutex::new(reader)));
                        (Some(entry), None)
                    }
                    Err(e) => (None, Some(e)),
                };
                conn.send(Msg::Opened { req, entry, error }, Vec::new());
            });
        }
        Msg::LocalRead { req, file, len } => {
            let (conn, side) = (conn.clone(), side.clone());
            tokio::task::spawn_blocking(move || {
                let reader = side.readers.lock().unwrap().get(&file).cloned();
                let Some(reader) = reader else {
                    return conn.send(
                        Msg::Data {
                            req,
                            error: Some(FileError::Expired),
                            eof: true,
                        },
                        Vec::new(),
                    );
                };
                let mut r = reader.lock().unwrap();
                let mut buf = vec![0u8; (len as usize).min(READ_CHUNK)];
                let mut got = 0;
                let mut error = None;
                let mut eof = false;
                while got < buf.len() {
                    match r.read(&mut buf[got..]) {
                        Ok(0) => {
                            eof = true;
                            break;
                        }
                        Ok(n) => got += n,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => {
                            error = Some(if e.kind() == std::io::ErrorKind::PermissionDenied {
                                FileError::Denied
                            } else {
                                FileError::Io
                            });
                            break;
                        }
                    }
                }
                buf.truncate(got);
                conn.send(Msg::Data { req, error, eof }, buf)
            });
        }
        Msg::LocalClose { file } => {
            side.readers.lock().unwrap().remove(&file);
        }
        Msg::LocalDrop { id } => {
            side.locals.lock().unwrap().remove(&id);
        }
        _ => debug!("会话进程发来了不该由它发的消息"),
    }
}

/// 会话进程放进剪贴板的公告（图标程序这边）：粘贴时经管道向会话进程取。名字由 `clipfiles` 放进剪贴板之前按本机的规矩改
pub(super) struct ProxySource {
    conn: Arc<Conn>,
    key: u64,
    items: Vec<FileEntry>,
}

impl Source for ProxySource {
    fn items(&self) -> Vec<FileEntry> {
        self.items.clone()
    }

    fn list(&self, path: &[String], recursive: bool) -> Result<Vec<FileEntry>, FileError> {
        let key = self.key;
        let path = path.to_vec();
        let f = self
            .conn
            .call(
                |req| Msg::RemoteList {
                    req,
                    key,
                    path,
                    recursive,
                },
                LIST_WAIT,
            )
            .ok_or(FileError::Closed)?;
        match f.msg {
            Msg::Listed { error: Some(e), .. } => Err(e),
            Msg::Listed { entries, .. } => Ok(entries),
            _ => Err(FileError::Closed),
        }
    }

    fn open(&self, path: Vec<String>, size: u64, mtime: Option<u64>) -> Box<dyn SourceFile> {
        Box::new(ProxyFile {
            conn: self.conn.clone(),
            key: self.key,
            file: self.conn.id(),
            path,
            size,
            mtime,
            pos: 0,
        })
    }

    fn ready(&self) {
        self.conn.send(Msg::Ready { key: self.key }, Vec::new());
    }

    fn key(&self) -> u64 {
        self.key
    }
}

/// 会话进程那边的一个对方的文件（图标程序这边）
struct ProxyFile {
    conn: Arc<Conn>,
    key: u64,
    file: u64,
    path: Vec<String>,
    size: u64,
    mtime: Option<u64>,
    pos: u64,
}

impl SourceFile for ProxyFile {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize, FileError> {
        if buf.is_empty() || self.pos >= self.size {
            return Ok(0);
        }
        let f = self
            .conn
            .call(
                |req| Msg::RemoteRead {
                    req,
                    key: self.key,
                    file: self.file,
                    path: self.path.clone(),
                    size: self.size,
                    mtime: self.mtime,
                    offset: self.pos,
                    len: buf.len().min(READ_CHUNK) as u32,
                },
                READ_WAIT,
            )
            .ok_or(FileError::Closed)?;
        match f.msg {
            Msg::Data { error: Some(e), .. } => Err(e),
            Msg::Data { .. } => {
                let n = f.data.len().min(buf.len());
                buf[..n].copy_from_slice(&f.data[..n]);
                self.pos += n as u64;
                Ok(n)
            }
            _ => Err(FileError::Closed),
        }
    }

    fn seek(&mut self, pos: u64) {
        self.pos = pos.min(self.size);
    }

    fn position(&self) -> u64 {
        self.pos
    }

    fn size(&self) -> u64 {
        self.size
    }

    fn name(&self) -> String {
        self.path.last().cloned().unwrap_or_default()
    }
}

impl Drop for ProxyFile {
    fn drop(&mut self) {
        self.conn.send(Msg::RemoteClose { file: self.file }, Vec::new());
    }
}

#[cfg(test)]
mod tests {
    use super::super::agent::TrayFs;
    use super::*;

    /// 内存里的一对管道：会话进程一端、图标程序一端（图标程序一端照真的处理）
    fn pair() -> Arc<Conn> {
        let (host_end, tray_end) = tokio::io::duplex(1 << 20);
        let (host, hrx) = Conn::new(Limits::SMALL);
        let (tray, trx) = Conn::new(Limits::FULL);
        let side = Arc::new(TraySide::default());
        let t = tray.clone();
        tokio::spawn(pump(tray_end, tray, trx, move |f| from_agent(&t, &side, f)));
        tokio::spawn(pump(host_end, host.clone(), hrx, |_| {}));
        host
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("evershell-clip-pipe-{tag}-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 图标程序读本机的文件、会话进程经它公告：经过管道（这里是内存里的一对）读出来的和文件一样（上游的测试）
    #[tokio::test]
    async fn the_tray_reads_local_files_for_the_host() {
        let dir = temp_dir("read");
        std::fs::create_dir_all(dir.join("d")).unwrap();
        let data: Vec<u8> = (0..3_000_000u32).map(|i| (i % 253) as u8).collect();
        std::fs::write(dir.join("d").join("big"), &data).unwrap();
        let host = pair();
        let got = tokio::task::spawn_blocking(move || {
            let id = host.id();
            let f = host
                .call(
                    |req| Msg::Local {
                        req,
                        id,
                        paths: vec![dir.join("d")],
                    },
                    LIST_WAIT,
                )
                .unwrap();
            let Msg::Items { items, .. } = f.msg else { panic!() };
            let fs = TrayFs { conn: host, id, items };
            assert_eq!(fs.items()[0].name(), "d");
            let list = fs.read_dir(&["d".to_string()]).unwrap();
            assert_eq!(list[0].name(), "big");
            let (mut r, e) = fs.open(&["d".into(), "big".into()], 10).unwrap();
            assert_eq!(e.size, 3_000_000);
            let mut out = Vec::new();
            r.read_to_end(&mut out).unwrap();
            let _ = std::fs::remove_dir_all(&dir);
            out
        })
        .await
        .unwrap();
        assert!(got == data[10..]);
    }

    /// 主控端给的路径不可信：经管道请图标程序读公告范围以外的（`..`、带分隔符的名字、没公告过的项、
    /// 没公告过的编号）一律读不到
    #[tokio::test]
    async fn paths_outside_the_offer_are_refused() {
        let dir = temp_dir("escape");
        std::fs::create_dir_all(dir.join("shared")).unwrap();
        std::fs::write(dir.join("shared").join("ok.txt"), b"ok").unwrap();
        std::fs::write(dir.join("secret.txt"), b"secret").unwrap();
        let host = pair();
        tokio::task::spawn_blocking(move || {
            let id = host.id();
            let f = host
                .call(
                    |req| Msg::Local {
                        req,
                        id,
                        paths: vec![dir.join("shared")],
                    },
                    LIST_WAIT,
                )
                .unwrap();
            let Msg::Items { items, .. } = f.msg else { panic!() };
            let fs = TrayFs {
                conn: host.clone(),
                id,
                items,
            };
            let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
            assert!(fs.open(&s(&["shared", "ok.txt"]), 0).is_ok());
            for bad in [
                s(&["shared", "..", "secret.txt"]),
                s(&["shared", "../secret.txt"]),
                s(&["shared", "..\\secret.txt"]),
                s(&["secret.txt"]),
                s(&[]),
            ] {
                assert!(fs.open(&bad, 0).is_err(), "{bad:?}");
            }
            assert!(fs.read_dir(&s(&[".."])).is_err());
            // 没公告过的编号：图标程序那边没有这一组文件
            let other = TrayFs {
                conn: host,
                id: id + 1000,
                items: Vec::new(),
            };
            assert!(matches!(other.open(&s(&["shared", "ok.txt"]), 0), Err(FileError::Expired)));
            let _ = std::fs::remove_dir_all(&dir);
        })
        .await
        .unwrap();
    }

    /// 会话进程请图标程序读剪贴板里复制的文件（经过管道，这里是内存里的一对）：复制了文件时是那些路径，复制的是文字时没有。
    /// 动的是本机真的剪贴板：手动运行（`cargo test -p evershell-host --bin evershell-host-tray clippipe -- --ignored`），
    /// 只在自己的电脑上、有桌面的会话里跑
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn the_tray_tells_the_host_which_files_are_copied() {
        let dir = temp_dir("copied");
        let file = dir.join("复制的.txt");
        std::fs::write(&file, b"x").unwrap();
        let host = pair();
        let detach = super::super::agent::tests_attach(host.clone());

        arboard::Clipboard::new()
            .unwrap()
            .set()
            .file_list(std::slice::from_ref(&file))
            .unwrap();
        let got = tokio::task::spawn_blocking(super::super::agent::copied_files).await.unwrap();
        assert_eq!(got.unwrap().unwrap(), Some(vec![file.clone()]));

        crate::clipboard::set_text("not files").unwrap();
        let got = tokio::task::spawn_blocking(super::super::agent::copied_files).await.unwrap();
        assert_eq!(got.unwrap().unwrap(), None);

        detach();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
