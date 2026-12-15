//! SFTP：在连接上开一个 `sftp` 子系统 channel，用 russh-sftp 的底层会话收发报文。
//!
//! 不用它的高层 `SftpSession`，因为 OpenSSH 只讲 SFTP v3，属性里没有用户名，
//! 用户名只能从 readdir 返回的 longname（`ls -l` 风格那一行）里拿，高层接口把它丢掉了。

use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};

use futures_util::StreamExt;
use futures_util::stream::FuturesOrdered;
use russh::client::Handle;
use russh_sftp::client::RawSftpSession;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::rawsession::Limits;
use russh_sftp::protocol::{File, FileAttributes, FileType, OpenFlags, Packet, StatusCode};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

use crate::text::{describe_local_io, untrusted};
use crate::{Error, Result};

/// 每个读写报文的数据量；SFTP 规定服务器至少接受 32KB
const CHUNK: usize = 32 * 1024;
/// 同时在途的读写请求数，避免每个报文都等一个往返
const WINDOW: usize = 16;
/// 上传时先写到同目录的 `<文件名>` + 这个后缀，传完再改名成目标名
pub(crate) const PART_SUFFIX: &str = ".evershell-part";
/// OpenSSH 扩展：按 POSIX rename(2) 改名，目标已存在时原子地覆盖
const POSIX_RENAME: &str = "posix-rename@openssh.com";
/// 递归列目录（下载文件夹、递归改权限、递归删除）最多进多少层、最多碰多少项。
/// 服务器上有目录环（绑定挂载、网络文件系统出错）或者服务器故意编出无穷的目录时，到这里就停
pub const MAX_DEPTH: usize = 128;
pub const MAX_ENTRIES: usize = 500_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Dir,
    File,
    Link,
}

/// 与 packages/ui/src/types.ts 里的 `FileEntry` 一一对应
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub kind: FileKind,
    pub size: u64,
    /// 修改时间，Unix 秒
    pub mtime: u64,
    /// 形如 drwxr-xr-x
    pub perm: String,
    /// 用户名；拿不到时为 uid 数字的字符串
    pub owner: String,
    /// 用户组名；拿不到时为 gid 数字的字符串
    pub group: String,
}

/// 改权限时连同文件夹里的内容怎么改（docs/specs/file-ops.md）。路径不是文件夹时都只改它自己
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermScope {
    /// 只改它自己
    #[serde(rename = "self")]
    Target,
    /// 它自己和里面的全部
    All,
    /// 它自己和里面的文件夹
    Dirs,
    /// 只改里面的文件，不改它自己
    Files,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct TransferProgress {
    pub done: u64,
    pub total: u64,
}

/// 一个 SFTP 会话，可以克隆后在多个任务里同时使用。
#[derive(Clone)]
pub struct Sftp {
    raw: Arc<RawSftpSession>,
    /// russh-sftp 的后台任务已经退出（服务器关了 channel、sftp-server 被杀），这个会话不能再用
    closed: Arc<AtomicBool>,
    /// 服务器在 init 时报了 posix-rename@openssh.com
    posix_rename: bool,
    /// 服务器在 init 时报了 fsync@openssh.com
    fsync: bool,
}

impl Sftp {
    pub(crate) async fn open<H: russh::client::Handler>(handle: &Handle<H>) -> Result<Self> {
        let mut channel = handle.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        // 等服务器答复：没开 sftp 子系统时 OpenSSH 会立刻回 failure，不用等到超时
        let reply = async {
            loop {
                match channel.wait().await {
                    Some(russh::ChannelMsg::Success) => return Ok(()),
                    Some(russh::ChannelMsg::Failure) | None => {
                        return Err(Error::Sftp("服务器不支持 SFTP".into()));
                    }
                    Some(_) => {}
                }
            }
        };
        tokio::select! {
            r = reply => r?,
            _ = crate::sleep(std::time::Duration::from_secs(15)) => {
                return Err(Error::Sftp("等待服务器启动 SFTP 超时".into()));
            }
        }
        let closed = Arc::new(AtomicBool::new(false));
        let stream = Watched { inner: channel.into_stream(), closed: closed.clone() };
        let mut raw = RawSftpSession::new(stream);
        let version = raw.init().await.map_err(sftp_err)?;
        let has = |name: &str| version.extensions.get(name).is_some_and(|v| v == "1");
        if has("limits@openssh.com") {
            let limits = raw.limits().await.map_err(sftp_err)?;
            raw.set_limits(Limits::from(limits));
        }
        Ok(Self {
            posix_rename: has(POSIX_RENAME),
            fsync: has("fsync@openssh.com"),
            raw: Arc::new(raw),
            closed,
        })
    }

    /// 会话已经断了，要重新打开（[`crate::Connection::sftp`] 会做）
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// 服务器支持 posix-rename：上传最后一步的改名原子地盖过目标。不支持时是先删目标再改名
    pub(crate) fn replaces_atomically(&self) -> bool {
        self.posix_rename
    }

    /// 只给测试用：当作服务器不支持 posix-rename，好测上传时「先删目标再改名」那条退路
    #[doc(hidden)]
    pub fn without_posix_rename(mut self) -> Self {
        self.posix_rename = false;
        self
    }

    /// 登录用户的家目录（sftp-server 启动时的当前目录）
    pub async fn home_dir(&self) -> Result<String> {
        let name = self.raw.realpath(".").await.map_err(sftp_err)?;
        name.files
            .into_iter()
            .next()
            .map(|f| f.filename)
            .ok_or_else(|| Error::Sftp("服务器未返回用户主目录".into()))
    }

    /// 列目录，不含 `.` 和 `..`，按名字排序
    pub async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>> {
        let handle = self.raw.opendir(path).await.map_err(sftp_err)?.handle;
        let mut entries = Vec::new();
        let result = loop {
            match self.raw.readdir(handle.as_str()).await {
                Ok(name) => entries.extend(
                    name.files
                        .into_iter()
                        .filter(|f| f.filename != "." && f.filename != "..")
                        .map(to_entry),
                ),
                Err(SftpError::Status(s)) if s.status_code == StatusCode::Eof => break Ok(()),
                Err(e) => break Err(sftp_err(e)),
            }
        };
        let _ = self.raw.close(handle).await;
        result?;
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    pub async fn mkdir(&self, path: &str) -> Result<()> {
        self.raw
            .mkdir(path, FileAttributes::default())
            .await
            .map_err(sftp_err)?;
        Ok(())
    }

    /// 删除文件；目录连同里面的内容一起删，先删里面的，最后删目录本身。
    /// 里面的符号链接只删链接本身，不跟进它指向的目录。里面某一项删不掉时停下，报那一项的路径
    pub async fn remove(&self, path: &str, is_dir: bool) -> Result<()> {
        if !is_dir {
            self.raw.remove(path).await.map_err(sftp_err)?;
            return Ok(());
        }
        // 深度优先，不用递归：栈里放（目录, 里面是否已经删空, 第几层）
        let mut stack = vec![(path.to_string(), false, 0usize)];
        let mut seen = 0usize;
        while let Some((dir, emptied, depth)) = stack.pop() {
            let inner = dir != path;
            let at = |e: Error| if inner { Error::Sftp(format!("{}：{e}", untrusted(&dir, 300))) } else { e };
            if emptied {
                self.raw.rmdir(dir.as_str()).await.map_err(|e| match e {
                    // 删空了还删不掉：多半是删的同时有别的程序往里写
                    SftpError::Status(s) if s.status_code == StatusCode::Failure => {
                        at(Error::Sftp("目录不为空或权限不足".into()))
                    }
                    e => at(sftp_err(e)),
                })?;
                continue;
            }
            let entries = self.list_dir(&dir).await.map_err(at)?;
            seen += entries.len();
            check_limits(depth, seen)?;
            stack.push((dir.clone(), true, depth));
            for entry in entries {
                if !normal_name(&entry.name) {
                    return Err(Error::Sftp(format!("{}：服务器返回了不正常的文件名，已停止删除", untrusted(&dir, 200))));
                }
                let child = if dir.ends_with('/') { format!("{dir}{}", entry.name) } else { format!("{dir}/{}", entry.name) };
                if entry.kind == FileKind::Dir {
                    stack.push((child, false, depth + 1));
                } else {
                    self.raw
                        .remove(child.as_str())
                        .await
                        .map_err(|e| Error::Sftp(format!("{}：{}", untrusted(&child, 300), sftp_err(e))))?;
                }
            }
        }
        Ok(())
    }

    /// root 下的全部内容（不含 root 本身），相对路径用 `/` 分隔；文件夹排在它里面的内容前面。
    /// 不跟进符号链接。名字不像正常文件名的（含 `/` 或 NUL、是 `.` `..`，服务器给的不可信）跳过
    /// 超过 [`MAX_DEPTH`] 层或 [`MAX_ENTRIES`] 项就停下报错
    pub async fn walk(&self, root: &str) -> Result<Vec<(String, FileEntry)>> {
        let mut out = Vec::new();
        let mut stack = vec![(root.trim_end_matches('/').to_string(), String::new(), 0usize)];
        while let Some((abs, rel, depth)) = stack.pop() {
            let abs = if abs.is_empty() { "/".to_string() } else { abs };
            let entries = self.list_dir(&abs).await?;
            check_limits(depth, out.len() + entries.len())?;
            for entry in entries {
                if !normal_name(&entry.name) {
                    log::warn!("{abs:?} 里有名字不正常的项目，已跳过：{:?}", entry.name);
                    continue;
                }
                let child_rel = if rel.is_empty() { entry.name.clone() } else { format!("{rel}/{}", entry.name) };
                if entry.kind == FileKind::Dir {
                    let child_abs = if abs == "/" { format!("/{}", entry.name) } else { format!("{abs}/{}", entry.name) };
                    stack.push((child_abs, child_rel.clone(), depth + 1));
                }
                out.push((child_rel, entry));
            }
        }
        Ok(out)
    }

    /// 改权限，mode 只取低 12 位（含 SUID、SGID、粘滞位）。文件夹连同里面的内容改时，
    /// 先改里面的、最后改它自己（免得先把自己改成不可读，里面就列不出来）；符号链接不跟进、也不改。
    /// 直接选中的是符号链接时报错：SFTP 的 setstat 会顺着链接改到它指向的文件
    pub async fn chmod(&self, path: &str, mode: u32, scope: PermScope) -> Result<()> {
        let mode = mode & 0o7777;
        let kind = self.raw.lstat(path).await.map_err(sftp_err)?.attrs.file_type();
        if kind == FileType::Symlink {
            let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or(path);
            return Err(Error::Sftp(format!("「{}」是符号链接，无法修改权限", untrusted(name, 200))));
        }
        let is_dir = kind == FileType::Dir;
        if scope == PermScope::Target || !is_dir {
            return self.set_mode(path, mode).await;
        }
        let base = path.trim_end_matches('/');
        // walk 里文件夹在它的内容前面，倒过来就是先内容、后文件夹
        for (rel, entry) in self.walk(path).await?.into_iter().rev() {
            let wanted = match entry.kind {
                FileKind::Dir => scope != PermScope::Files,
                FileKind::File => scope != PermScope::Dirs,
                FileKind::Link => false,
            };
            if wanted {
                let child = format!("{base}/{rel}");
                self.set_mode(&child, mode).await.map_err(|e| Error::Sftp(format!("{}：{e}", untrusted(&child, 300))))?;
            }
        }
        if scope != PermScope::Files {
            self.set_mode(path, mode).await?;
        }
        Ok(())
    }

    async fn set_mode(&self, path: &str, mode: u32) -> Result<()> {
        let attrs = FileAttributes { permissions: Some(mode), ..Default::default() };
        self.raw.setstat(path, attrs).await.map_err(sftp_err)?;
        Ok(())
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<()> {
        self.raw.rename(from, to).await.map_err(|e| match e {
            // SFTP v3 的 rename 在目标已存在时失败，OpenSSH 返回的是笼统的 Failure。
            // 重命名、移动都走这里，前面的「重命名失败」「移动失败」由界面加
            SftpError::Status(s) if s.status_code == StatusCode::Failure => {
                Error::Sftp("目标已存在或权限不足".into())
            }
            e => sftp_err(e),
        })?;
        Ok(())
    }

    /// 把 `src` 的内容写到远端文件（已存在则覆盖）。`total` 只用于进度回调。
    ///
    /// 照 WinSCP 的做法，先写到同目录的 `<文件名>.evershell-part`，写完再改名盖过去，
    /// 传到一半断了服务器上的原文件还是好的。目标是符号链接、临时文件建不出来、
    /// 或者保不住原文件的所有者时，退回直接覆盖目标。
    pub async fn upload<R: AsyncRead + Unpin>(
        &self,
        path: &str,
        mut src: R,
        total: u64,
        mut on_progress: impl FnMut(TransferProgress),
    ) -> Result<()> {
        let target = match self.raw.lstat(path).await {
            Ok(a) => Some(a.attrs),
            Err(SftpError::Status(s)) if s.status_code == StatusCode::NoSuchFile => None,
            Err(e) => return Err(sftp_err(e)),
        };
        match target.as_ref().map(|t| t.file_type()) {
            Some(FileType::Dir) => return Err(Error::Sftp("目标是目录，无法覆盖".into())),
            // 符号链接直接写，改的是它指向的文件；改名的话会把链接本身换成普通文件。
            // 设备、管道这类特殊文件（或服务器没给类型）同样只能直接写
            Some(FileType::Symlink | FileType::Other) => {
                return self.upload_direct(path, src, total, on_progress).await;
            }
            Some(FileType::File) | None => {}
        }

        let part = format!("{path}{PART_SUFFIX}");
        let Some(handle) = self.open_part(path, &part, target.as_ref()).await else {
            return self.upload_direct(path, src, total, on_progress).await;
        };
        let mut written = self
            .write_all(&handle, &mut src, total, &mut on_progress)
            .await;
        // 改名之前先落盘，免得服务器断电后目标名下是一个内容不全的文件
        if written.is_ok() && self.fsync {
            written = self.raw.fsync(handle.as_str()).await.map(drop).map_err(sftp_err);
        }
        if let Err(e) = written {
            self.discard_part(handle, &part).await;
            return Err(e);
        }
        if let Some(perm) = target.as_ref().and_then(|t| t.permissions) {
            // 权限位照原文件：建的时候被 umask 去掉的位、setuid 这类位在这里补上。
            // 放在写完之后，因为改所有者、普通用户写入都会让系统清掉 setuid 位
            let attrs = FileAttributes { permissions: Some(perm & 0o7777), ..Default::default() };
            if let Err(e) = self.raw.fsetstat(handle.as_str(), attrs).await {
                log::warn!("{path:?} 原来的权限没能设到新文件上：{:?}", sftp_err(e).to_string());
            }
        }
        if let Err(e) = self.raw.close(handle).await {
            let _ = self.raw.remove(part.as_str()).await;
            return Err(sftp_err(e));
        }
        self.replace_with_part(&part, path, target.is_some()).await
    }

    /// 在同目录建临时文件，目标已存在时把临时文件的所有者调成和目标一样。
    /// 做不到时打一行日志、清掉临时文件，返回 None，由调用方退回直接覆盖。
    async fn open_part(
        &self,
        path: &str,
        part: &str,
        target: Option<&FileAttributes>,
    ) -> Option<String> {
        // 建的时候就用原文件的权限（服务器还会按 umask 去掉一些），传输途中能读到它的人不比原文件多
        let attrs = FileAttributes {
            permissions: target.and_then(|t| t.permissions).map(|p| p & 0o777),
            ..Default::default()
        };
        // 用 EXCLUDE 只新建、不打开已有的：已有的多半是上次中断留下的残件，删掉再建。
        // 删的是这个名字本身，它就算是指向别处的符号链接，也不会把别处的文件截断
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let opened = match self.raw.open(part, flags, attrs.clone()).await {
            Ok(h) => Ok(h),
            Err(e) => match self.raw.remove(part).await {
                Ok(_) => self.raw.open(part, flags, attrs).await,
                Err(_) => Err(e),
            },
        };
        let handle = match opened {
            Ok(h) => h.handle,
            Err(e) => {
                log::warn!("建不了临时文件 {part:?}（{:?}），改为直接覆盖 {path:?}", sftp_err(e).to_string());
                return None;
            }
        };

        // 新建的文件属于登录用户；原文件属于别人时（比如 root 登录覆盖 www-data 的文件）
        // 要把所有者改回去，改不了就不用临时文件：保住所有者比原子替换更要紧
        if let Some(t) = target
            && let (Some(uid), Some(gid)) = (t.uid, t.gid)
        {
            let fixed = match self.raw.fstat(handle.as_str()).await {
                Ok(a) if a.attrs.uid == Some(uid) && a.attrs.gid == Some(gid) => Ok(()),
                // root 能改成任何人；普通用户只能把组改成自己所在的组
                Ok(_) => {
                    let owner =
                        FileAttributes { uid: Some(uid), gid: Some(gid), ..Default::default() };
                    self.raw.fsetstat(handle.as_str(), owner).await.map(drop)
                }
                Err(e) => Err(e),
            };
            if let Err(e) = fixed {
                log::warn!("临时文件的所有者改不成和 {path:?} 一样（{:?}），改为直接覆盖", sftp_err(e).to_string());
                self.discard_part(handle, part).await;
                return None;
            }
        }
        Some(handle)
    }

    /// 尽力关掉并删掉临时文件；连接已经断了就算了，残件下次上传同一个文件时会被清掉
    async fn discard_part(&self, handle: String, part: &str) {
        let _ = self.raw.close(handle).await;
        let _ = self.raw.remove(part).await;
    }

    /// 把传完的临时文件改名成目标名。`exists`：目标原来就有
    async fn replace_with_part(&self, part: &str, path: &str, exists: bool) -> Result<()> {
        if self.posix_rename {
            // 原子替换：任何时刻目标名下要么是旧文件，要么是完整的新文件
            let result = self.posix_rename(part, path).await;
            if result.is_err() {
                let _ = self.raw.remove(part).await;
            }
            return result;
        }
        if exists {
            // SFTP v3 的 rename 不覆盖已有文件，只能先删
            log::warn!("服务器不支持 posix-rename，先删掉 {path:?} 再改名，中间有一小段时间这个文件不存在");
            if let Err(e) = self.raw.remove(path).await {
                let _ = self.raw.remove(part).await;
                return Err(sftp_err(e));
            }
        }
        // 目标原来就有的话这时已经删了，新内容只在临时文件里，失败时留着它并告诉用户在哪
        self.raw
            .rename(part, path)
            .await
            .map_err(|e| Error::Sftp(format!("重命名失败，已上传的内容保存在 {}：{}", untrusted(part, 300), sftp_err(e))))?;
        Ok(())
    }

    /// posix-rename@openssh.com 请求，参数是 string oldpath、string newpath
    async fn posix_rename(&self, from: &str, to: &str) -> Result<()> {
        let mut data = Vec::with_capacity(8 + from.len() + to.len());
        for s in [from, to] {
            data.extend_from_slice(&(s.len() as u32).to_be_bytes());
            data.extend_from_slice(s.as_bytes());
        }
        match self.raw.extended(POSIX_RENAME, data).await.map_err(sftp_err)? {
            Packet::Status(s) if s.status_code == StatusCode::Ok => Ok(()),
            Packet::Status(s) => Err(sftp_err(SftpError::Status(s))),
            _ => Err(Error::Sftp("服务器对重命名请求的响应无效".into())),
        }
    }

    /// 原来的做法：截断目标直接写。中途断了目标就毁了，只在用不了临时文件时走这里
    async fn upload_direct<R: AsyncRead + Unpin>(
        &self,
        path: &str,
        mut src: R,
        total: u64,
        mut on_progress: impl FnMut(TransferProgress),
    ) -> Result<()> {
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE;
        let handle = self
            .raw
            .open(path, flags, FileAttributes::default())
            .await
            .map_err(sftp_err)?
            .handle;
        let result = self
            .write_all(&handle, &mut src, total, &mut on_progress)
            .await;
        let closed = self.raw.close(handle).await.map_err(sftp_err);
        result?;
        closed?;
        Ok(())
    }

    async fn write_all<R: AsyncRead + Unpin>(
        &self,
        handle: &str,
        src: &mut R,
        total: u64,
        on_progress: &mut impl FnMut(TransferProgress),
    ) -> Result<()> {
        on_progress(TransferProgress { done: 0, total });
        let mut inflight = FuturesOrdered::new();
        let mut offset = 0u64;
        let mut done = 0u64;
        let mut eof = false;
        loop {
            while !eof && inflight.len() < WINDOW {
                let mut buf = vec![0u8; CHUNK];
                let n = read_full(src, &mut buf).await.map_err(|e| Error::Sftp(format!("无法读取要上传的内容：{}", describe_local_io(&e))))?;
                if n == 0 {
                    eof = true;
                    break;
                }
                buf.truncate(n);
                let at = offset;
                offset += n as u64;
                inflight.push_back(async move {
                    self.raw.write(handle, at, buf).await.map(|_| n as u64)
                });
            }
            match inflight.next().await {
                Some(written) => {
                    done += written.map_err(sftp_err)?;
                    on_progress(TransferProgress { done, total });
                }
                None => return Ok(()),
            }
        }
    }

    /// 一个文件或目录的信息，跟着符号链接走。`name` 取路径最后一段；
    /// stat 不像 readdir 那样带 `ls -l` 那一行，所以服务器没给用户名时 `owner` 是 uid
    pub async fn stat(&self, path: &str) -> Result<FileEntry> {
        let attrs = self.raw.stat(path).await.map_err(sftp_err)?.attrs;
        let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
        Ok(to_entry(File { filename: name, longname: String::new(), attrs }))
    }

    /// 整个文件读进内存，给编辑器用。比 `max` 大就不读，直接报错。
    /// 读到文件结束为止：/proc、/sys 下的文件 stat 出来大小是 0，有的服务器不报大小，照样读得出内容；
    /// 读着读着超过 `max` 也报错
    pub async fn read_file(
        &self,
        path: &str,
        max: u64,
        mut on_progress: impl FnMut(TransferProgress),
    ) -> Result<Vec<u8>> {
        let attrs = self.raw.stat(path).await.map_err(sftp_err)?.attrs;
        if attrs.file_type() == FileType::Dir {
            return Err(Error::Sftp("该路径是目录".into()));
        }
        check_readable(path, &attrs)?;
        let size = attrs.size;
        if let Some(size) = size
            && size > max
        {
            return Err(Error::Sftp(format!("文件大小为 {size} 字节，超过 {max} 字节的上限")));
        }
        let handle = self
            .raw
            .open(path, OpenFlags::READ, FileAttributes::default())
            .await
            .map_err(sftp_err)?
            .handle;
        let mut buf = Vec::with_capacity(size.unwrap_or(0).min(max) as usize);
        let result = self.read_all(&handle, size, Some(max), &mut buf, &mut on_progress).await;
        let _ = self.raw.close(handle).await;
        result?;
        Ok(buf)
    }

    /// 从 `offset` 起读最多 `len` 字节，给「AI 接入」的 read_file 用（只要文件的一段，不整个读）。
    /// 返回读到的内容和 stat 到的大小（服务器没报时为 None）。读到的比 `len` 少说明到了文件尾；
    /// `offset` 超过文件尾时内容为空。目录、设备、管道这类不读
    pub async fn read_range(&self, path: &str, offset: u64, len: u64) -> Result<(Vec<u8>, Option<u64>)> {
        let attrs = self.raw.stat(path).await.map_err(sftp_err)?.attrs;
        if attrs.file_type() == FileType::Dir {
            return Err(Error::Sftp("该路径是目录".into()));
        }
        check_readable(path, &attrs)?;
        let handle = self
            .raw
            .open(path, OpenFlags::READ, FileAttributes::default())
            .await
            .map_err(sftp_err)?
            .handle;
        let mut buf = Vec::with_capacity(len.min(CHUNK as u64 * WINDOW as u64) as usize);
        let result = self.read_span(&handle, offset, len, &mut buf).await;
        let _ = self.raw.close(handle).await;
        result?;
        Ok((buf, attrs.size))
    }

    /// 窗口内并发读 `[offset, offset + len)`，按顺序接到 `out` 后面，读到文件尾就停
    async fn read_span(&self, handle: &str, offset: u64, len: u64, out: &mut Vec<u8>) -> Result<()> {
        let end = offset.saturating_add(len);
        let mut inflight = FuturesOrdered::new();
        let mut next = offset;
        loop {
            while inflight.len() < WINDOW && next < end {
                let n = (end - next).min(CHUNK as u64) as u32;
                let at = next;
                next += n as u64;
                inflight.push_back(async move { (at, n, self.read_at(handle, at, n).await) });
            }
            let Some((at, n, data)) = inflight.next().await else {
                return Ok(());
            };
            let mut data = data?;
            // 服务器给少了但还没到文件尾（罕见），把剩下的补齐
            while !data.is_empty() && data.len() < n as usize {
                let more = self.read_at(handle, at + data.len() as u64, n - data.len() as u32).await?;
                if more.is_empty() {
                    break;
                }
                data.extend_from_slice(&more);
            }
            out.extend_from_slice(&data);
            if data.len() < n as usize {
                return Ok(());
            }
        }
    }

    /// 把远端文件读到 `dest`，返回读到的字节数。
    pub async fn download<W: AsyncWrite + Unpin>(
        &self,
        path: &str,
        mut dest: W,
        mut on_progress: impl FnMut(TransferProgress),
    ) -> Result<u64> {
        let attrs = self.raw.stat(path).await.map_err(sftp_err)?.attrs;
        if attrs.file_type() == FileType::Dir {
            return Err(Error::Sftp("无法下载目录".into()));
        }
        check_readable(path, &attrs)?;
        let handle = self
            .raw
            .open(path, OpenFlags::READ, FileAttributes::default())
            .await
            .map_err(sftp_err)?
            .handle;
        let result = self
            .read_all(&handle, attrs.size, None, &mut dest, &mut on_progress)
            .await;
        let _ = self.raw.close(handle).await;
        result
    }

    /// 窗口内并发请求、按顺序写出，读到文件结束为止。`size` 是 stat 到的大小：
    /// 知道大小时在这之内整窗并发，过了这个大小（文件变长了、/proc 这类报 0 的）就一块一块读，免得白发请求；
    /// 服务器没报大小时一直整窗并发。`limit` 是最多读多少，超了报错。
    /// 进度的 total 用 stat 的大小，读到的比它多时跟着 done 走
    async fn read_all<W: AsyncWrite + Unpin>(
        &self,
        handle: &str,
        size: Option<u64>,
        limit: Option<u64>,
        dest: &mut W,
        on_progress: &mut impl FnMut(TransferProgress),
    ) -> Result<u64> {
        let total = size.unwrap_or(0);
        on_progress(TransferProgress { done: 0, total });
        let mut inflight = FuturesOrdered::new();
        let mut next = 0u64;
        let mut done = 0u64;
        loop {
            loop {
                let window = match size {
                    Some(size) if next >= size => 1,
                    _ => WINDOW,
                };
                // 有上限时最多多读一块，用来发现超了
                if inflight.len() >= window || limit.is_some_and(|l| next > l) {
                    break;
                }
                let len = match size {
                    Some(size) if next < size => (size - next).min(CHUNK as u64) as u32,
                    _ => CHUNK as u32,
                };
                let at = next;
                next += len as u64;
                inflight.push_back(async move { (at, len, self.read_at(handle, at, len).await) });
            }
            let Some((at, len, data)) = inflight.next().await else {
                break;
            };
            let mut data = data?;
            // 服务器给少了但还没到文件尾（罕见），把剩下的补齐
            while !data.is_empty() && data.len() < len as usize {
                let more = self
                    .read_at(handle, at + data.len() as u64, len - data.len() as u32)
                    .await?;
                if more.is_empty() {
                    break;
                }
                data.extend_from_slice(&more);
            }
            if let Some(limit) = limit
                && done + data.len() as u64 > limit
            {
                return Err(Error::Sftp(format!("文件大小超过 {limit} 字节的上限")));
            }
            dest.write_all(&data).await.map_err(|e| Error::Sftp(format!("无法写入本机文件：{}", describe_local_io(&e))))?;
            done += data.len() as u64;
            on_progress(TransferProgress { done, total: total.max(done) });
            if data.len() < len as usize {
                break;
            }
        }
        dest.flush().await.map_err(|e| Error::Sftp(format!("无法写入本机文件：{}", describe_local_io(&e))))?;
        Ok(done)
    }

    /// 读到文件尾时返回空
    async fn read_at(&self, handle: &str, offset: u64, len: u32) -> Result<Vec<u8>> {
        match self.raw.read(handle, offset, len).await {
            Ok(data) => Ok(data.data),
            Err(SftpError::Status(s)) if s.status_code == StatusCode::Eof => Ok(Vec::new()),
            Err(e) => Err(sftp_err(e)),
        }
    }
}

/// 包住 SFTP 用的 channel 流，读到结束、读出错、或者 russh-sftp 的后台任务退出把它丢掉时，记下“已断开”
struct Watched<S> {
    inner: S,
    closed: Arc<AtomicBool>,
}

impl<S> Drop for Watched<S> {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Watched<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let (before, room) = (buf.filled().len(), buf.remaining() > 0);
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        let eof = room && matches!(&r, Poll::Ready(Ok(()))) && buf.filled().len() == before;
        if eof || matches!(&r, Poll::Ready(Err(_))) {
            self.closed.store(true, Ordering::Release);
        }
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Watched<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let r = Pin::new(&mut self.inner).poll_write(cx, buf);
        if matches!(&r, Poll::Ready(Err(_))) {
            self.closed.store(true, Ordering::Release);
        }
        r
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 服务器给的名字像不像正常的文件名：不为空，不是 `.` `..`，不含 `/` 和 NUL
fn normal_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\0'])
}

/// 递归时超了层数或项数就报错
fn check_limits(depth: usize, seen: usize) -> Result<()> {
    if depth >= MAX_DEPTH {
        return Err(Error::Sftp(format!("文件夹嵌套超过 {MAX_DEPTH} 层，已停止（服务器上可能存在目录循环）")));
    }
    if seen > MAX_ENTRIES {
        return Err(Error::Sftp(format!("文件夹中的项目超过 {} 万个，已停止", MAX_ENTRIES / 10_000)));
    }
    Ok(())
}

/// 设备、管道、套接字这类文件读不完（/dev/zero）或者会卡住（管道），不读。
/// 服务器没给类型时照常读
fn check_readable(path: &str, attrs: &FileAttributes) -> Result<()> {
    let special = attrs
        .permissions
        .is_some_and(|m| matches!(m & 0o170000, 0o020000 | 0o060000 | 0o010000 | 0o140000));
    if special {
        let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or(path);
        return Err(Error::Sftp(format!("「{}」是设备、管道等特殊文件，无法读取", untrusted(name, 200))));
    }
    Ok(())
}

/// 读满 `buf` 或读到流结束，返回读到的字节数
async fn read_full<R: AsyncRead + Unpin>(src: &mut R, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = src.read(&mut buf[filled..]).await?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

fn to_entry(file: File) -> FileEntry {
    let attrs = &file.attrs;
    let kind = match attrs.file_type() {
        FileType::Dir => FileKind::Dir,
        FileType::Symlink => FileKind::Link,
        _ => FileKind::File,
    };
    FileEntry {
        name: file.filename.clone(),
        kind,
        size: attrs.size.unwrap_or(0),
        mtime: attrs.mtime.unwrap_or(0) as u64,
        perm: attrs
            .permissions
            .map(format_mode)
            .or_else(|| longname_field(&file.longname, 0).filter(|p| p.len() == 10))
            .unwrap_or_else(|| "----------".into()),
        owner: attrs
            .user
            .clone()
            .or_else(|| longname_owner(&file.longname))
            .or_else(|| attrs.uid.map(|u| u.to_string()))
            .unwrap_or_default(),
        group: attrs
            .group
            .clone()
            .or_else(|| longname_group(&file.longname))
            .or_else(|| attrs.gid.map(|g| g.to_string()))
            .unwrap_or_default(),
    }
}

/// longname 是 `ls -l` 那一行：`drwxr-xr-x    2 deploy   staff        64 Oct 17 07:03 name`。
/// 第 3 列是用户名；OpenSSH 拿不到用户名时这一列就是 uid 数字，照用。
fn longname_owner(longname: &str) -> Option<String> {
    let fields: Vec<&str> = longname.split_whitespace().collect();
    // 至少要有 权限 链接数 用户 组 大小 时间… 才像 ls -l 的格式
    (fields.len() >= 8 && fields[0].len() == 10).then(|| fields[2].to_string())
}

/// 第 4 列是用户组，规则同 `longname_owner`
fn longname_group(longname: &str) -> Option<String> {
    let fields: Vec<&str> = longname.split_whitespace().collect();
    (fields.len() >= 8 && fields[0].len() == 10).then(|| fields[3].to_string())
}

fn longname_field(longname: &str, index: usize) -> Option<String> {
    longname.split_whitespace().nth(index).map(str::to_string)
}

/// 把 st_mode 格式化成 `drwxr-xr-x`
pub fn format_mode(mode: u32) -> String {
    let kind = match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        0o020000 => 'c',
        0o060000 => 'b',
        0o010000 => 'p',
        0o140000 => 's',
        _ => '-',
    };
    let mut s = String::with_capacity(10);
    s.push(kind);
    let special = [(0o4000, 's', 'S'), (0o2000, 's', 'S'), (0o1000, 't', 'T')];
    for (i, shift) in [6u32, 3, 0].into_iter().enumerate() {
        let bits = (mode >> shift) & 0o7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        let (flag, on, off) = special[i];
        let exec = bits & 1 != 0;
        s.push(match (mode & flag != 0, exec) {
            (true, true) => on,
            (true, false) => off,
            (false, true) => 'x',
            (false, false) => '-',
        });
    }
    s
}

/// 把 russh-sftp 的错误翻成界面能直接显示的中文。服务器给的说明文字清掉控制字符
fn sftp_err(e: SftpError) -> Error {
    Error::Sftp(match e {
        SftpError::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "文件或目录不存在".into(),
            StatusCode::PermissionDenied => "权限不足".into(),
            StatusCode::OpUnsupported => "服务器不支持该操作".into(),
            StatusCode::Failure if s.error_message.is_empty() || s.error_message == "Failure" => {
                "操作失败".into()
            }
            _ => format!("操作失败：{}", untrusted(&s.error_message, 200)),
        },
        SftpError::Timeout => "SFTP 请求超时".into(),
        SftpError::IO(msg) => format!("SFTP 连接中断：{}", untrusted(&msg, 200)),
        SftpError::Limited(msg) => format!("超出服务器限制：{}", untrusted(&msg, 200)),
        // 后台任务退出后 russh-sftp 报 “session closed”，下次操作会重新打开（Connection::sftp）
        SftpError::UnexpectedBehavior(msg) if msg.contains("session closed") => "SFTP 会话已断开，请重试".into(),
        e => format!("SFTP 错误：{}", untrusted(&e.to_string(), 200)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_mode_like_ls() {
        assert_eq!(format_mode(0o040755), "drwxr-xr-x");
        assert_eq!(format_mode(0o100644), "-rw-r--r--");
        assert_eq!(format_mode(0o120777), "lrwxrwxrwx");
        assert_eq!(format_mode(0o104755), "-rwsr-xr-x");
        assert_eq!(format_mode(0o102644), "-rw-r-Sr--");
        assert_eq!(format_mode(0o041777), "drwxrwxrwt");
        assert_eq!(format_mode(0o100000), "----------");
    }

    #[test]
    fn owner_comes_from_longname_then_uid() {
        let attrs = FileAttributes {
            uid: Some(501),
            permissions: Some(0o100644),
            size: Some(1234),
            mtime: Some(1_700_000_000),
            ..Default::default()
        };

        let mut f = File::new("a.txt", attrs.clone());
        f.longname = "-rw-r--r--    1 deploy   staff        1234 Oct 17 07:03 a.txt".into();
        let e = to_entry(f);
        assert_eq!(e.owner, "deploy");
        assert_eq!(e.perm, "-rw-r--r--");
        assert_eq!(e.kind, FileKind::File);
        assert_eq!(e.size, 1234);
        assert_eq!(e.mtime, 1_700_000_000);

        // longname 不是 ls -l 格式时退回 uid
        let mut f = File::new("a.txt", attrs);
        f.longname = "a.txt".into();
        assert_eq!(to_entry(f).owner, "501");
    }

    #[test]
    fn entry_serializes_like_types_ts() {
        let attrs = FileAttributes {
            permissions: Some(0o040755),
            ..Default::default()
        };
        // File::new 会按属性拼一个 longname，这里清掉，测没有 longname 也没有 uid 的情况
        let mut f = File::new("dir", attrs);
        f.longname.clear();
        let json = serde_json::to_value(to_entry(f)).unwrap();
        assert_eq!(json["kind"], "dir");
        assert_eq!(json["perm"], "drwxr-xr-x");
        assert_eq!(json["owner"], "");
    }
}
