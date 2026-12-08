//! 前端调用的命令。参数格式与 apps/desktop/src/tauri-backend.ts 对应。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use ssh_core::{
    Auth, Charset, FileEntry, FileKind, HostKeyProblem, KbdAnswers, KbdRequest, MonitorDetail, MonitorSnapshot,
    PermScope, ShellEvent, SystemInfo, TransferProgress,
};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use crate::local_file::{self, PickedFile};
use crate::local_import::{self, Dirs, LocalConfig, Platform};
use crate::secrets::Secrets;
use crate::session::{self, ConnectParams, SessionManager, SessionOptions};
use crate::transfer::{
    CANCEL_GRACE, CancelToken, CancelWriter, Cancels, DOWNLOAD_CANCELLED, LocalTree, Renamed, Uploads, until_cancelled,
};
use crate::unpack;

/// 原始字节请求（write / 上传的一块）的元数据放在请求头里，正文留给字节本身
const SESSION_HEADER: &str = "x-session";
/// 分块上传的编号（sftp_upload_begin 返回的）
const UPLOAD_HEADER: &str = "x-upload";
/// save_download 的文件名（percent 编码）
const NAME_HEADER: &str = "x-name";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectOpts {
    host: String,
    port: u16,
    user: String,
    auth: AuthOpts,
    cols: u32,
    rows: u32,
    known_hosts: String,
    /// 连接“高级”页的设置，不给就是默认值（docs/specs/advanced-options.md）
    #[serde(default)]
    keep_alive_secs: Option<u32>,
    #[serde(default)]
    term_type: Option<String>,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum AuthOpts {
    Password {
        password: String,
    },
    Key {
        private_key: String,
        passphrase: Option<String>,
        /// 服务器认可私钥后还要密码时用（多重认证），见 ssh_core::Auth
        #[serde(default)]
        password: Option<String>,
    },
}

#[derive(Serialize)]
pub struct ConnectReply {
    id: String,
    fingerprint: Option<String>,
}

/// 连接失败。指纹问题单独给出结构化信息，界面据此弹确认框或警告（tauri-backend.ts 的 connectError）
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConnectError {
    Message { message: String },
    HostKey { problem: Box<HostKeyProblem> },
}

impl From<session::Error> for ConnectError {
    fn from(e: session::Error) -> Self {
        match e {
            session::Error::Ssh(ssh_core::Error::HostKey(problem)) => Self::HostKey { problem },
            e => Self::Message { message: e.to_string() },
        }
    }
}

/// 连接。`connect_id` 有值时可以用 ssh_connect_cancel 中途取消（关掉还在连接的标签）。
/// 键盘交互认证（二次验证）要问用户时，`on_event` 上来一条 `{ "kbd": { "id", "request" } }`，
/// 界面用 ssh_auth_answer 回答（docs/specs/keyboard-interactive.md）
#[tauri::command]
pub async fn ssh_connect(
    state: State<'_, SessionManager>,
    opts: ConnectOpts,
    connect_id: Option<String>,
    on_event: Channel<InvokeResponseBody>,
) -> Result<ConnectReply, ConnectError> {
    let charset = match opts.encoding.as_deref() {
        None => Charset::Utf8,
        Some(label) => Charset::from_label(label).ok_or_else(|| ConnectError::Message {
            message: format!("不支持的字符编码：{}", ssh_core::untrusted(label, 40)),
        })?,
    };
    let questions = on_event.clone();
    let on_question = move |id: u64, request: KbdRequest| {
        let body = serde_json::json!({ "kbd": { "id": id, "request": request } }).to_string();
        if let Err(e) = questions.send(InvokeResponseBody::Json(body)) {
            log::debug!("前端已不在，丢弃提问: {e}");
        }
    };
    // 密码、私钥从这里移进 Auth，不再复制；Auth 被丢弃时清零
    let params = ConnectParams {
        host: opts.host,
        port: opts.port,
        user: opts.user,
        auth: match opts.auth {
            AuthOpts::Password { password } => Auth::Password(password),
            AuthOpts::Key { private_key, passphrase, password } => Auth::PrivateKey {
                pem: private_key,
                passphrase,
                password,
            },
        },
        cols: opts.cols,
        rows: opts.rows,
        known_hosts: opts.known_hosts,
        options: SessionOptions {
            keepalive_secs: opts.keep_alive_secs,
            term: opts.term_type,
            charset,
            on_question: Some(Box::new(on_question)),
        },
    };
    let connected = state
        .connect_cancellable(connect_id.as_deref(), params, move |ev| {
            // 输出走原始字节，前端拿到 ArrayBuffer；退出事件是一条小 JSON。同一条 Channel 保证顺序
            let body = match ev {
                ShellEvent::Data(bytes) => InvokeResponseBody::Raw(bytes),
                ShellEvent::Exit { code, reason } => InvokeResponseBody::Json(
                    serde_json::json!({ "exit": code, "reason": reason }).to_string(),
                ),
            };
            if let Err(e) = on_event.send(body) {
                log::debug!("前端已不在，丢弃事件: {e}");
            }
        })
        .await?;
    Ok(ConnectReply {
        id: connected.id,
        fingerprint: connected.fingerprint,
    })
}

/// 取消 ssh_connect 里带同一个 `connect_id` 的那次连接
#[tauri::command]
pub fn ssh_connect_cancel(state: State<'_, SessionManager>, connect_id: String) {
    state.cancel_connect(&connect_id);
}

/// 回答 ssh_connect 推来的提问（键盘交互认证），`answers` 为 null 表示取消。回答马上包成 KbdAnswers
/// （用完清零），不进日志
#[tauri::command]
pub fn ssh_auth_answer(state: State<'_, SessionManager>, id: u64, answers: Option<Vec<String>>) {
    state.answer(id, answers.map(KbdAnswers::new));
}

#[tauri::command]
pub fn ssh_write(state: State<'_, SessionManager>, request: Request<'_>) -> Result<(), String> {
    let id = header(&request, SESSION_HEADER).ok_or("缺少会话 id")?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("write 只接受原始字节".into());
    };
    state.write(id, data.clone()).map_err(|e| e.to_string())
}

/// 界面显示完一批终端输出后回执字节数，Rust 侧据此决定要不要继续读，见 ssh_core::OutputAck
#[tauri::command]
pub fn ssh_ack(state: State<'_, SessionManager>, id: String, bytes: usize) -> Result<(), String> {
    state.ack(&id, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ssh_resize(state: State<'_, SessionManager>, id: String, cols: u32, rows: u32) -> Result<(), String> {
    state.resize(&id, cols, rows).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ssh_close(state: State<'_, SessionManager>, id: String) -> Result<(), String> {
    state.close(&id).map_err(|e| e.to_string())
}

/// 开始监控采样，快照持续推给 `on_snapshot`，直到 `ssh_monitor_stop` 或会话关闭。
/// 必须是 async 命令：同步命令跑在主线程，没有 tokio 运行时，spawn 采样任务会直接崩溃。
#[tauri::command]
pub async fn ssh_monitor_start(
    state: State<'_, SessionManager>,
    id: String,
    interval_ms: u64,
    on_snapshot: Channel<MonitorSnapshot>,
) -> Result<(), String> {
    let interval = Duration::from_millis(interval_ms.max(500));
    state
        .start_monitor(&id, interval, move |snap| {
            if let Err(e) = on_snapshot.send(snap) {
                log::debug!("监控快照发送失败: {e}");
            }
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ssh_monitor_stop(state: State<'_, SessionManager>, id: String) -> Result<(), String> {
    state.stop_monitor(&id).map_err(|e| e.to_string())
}

/// 采样时顺带多取哪些数据（进程标签页要全部进程，网络标签页要连接），改了马上采一次。
/// 没在采样时只记下，下次 ssh_monitor_start 时用
#[tauri::command]
pub async fn ssh_monitor_detail(
    state: State<'_, SessionManager>,
    id: String,
    procs: bool,
    sockets: bool,
) -> Result<(), String> {
    state
        .set_monitor_detail(&id, MonitorDetail { procs, sockets })
        .map_err(|e| e.to_string())
}

/// 取一次系统信息（发行版、内核、CPU 型号）
#[tauri::command]
pub async fn ssh_system_info(state: State<'_, SessionManager>, id: String) -> Result<SystemInfo, String> {
    state.system_info(&id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_home(state: State<'_, SessionManager>, id: String) -> Result<String, String> {
    let sftp = sftp(&state, &id).await?;
    sftp.home_dir().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_list(state: State<'_, SessionManager>, id: String, path: String) -> Result<Vec<FileEntry>, String> {
    let sftp = sftp(&state, &id).await?;
    sftp.list_dir(&path).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, SessionManager>, id: String, path: String) -> Result<(), String> {
    let sftp = sftp(&state, &id).await?;
    sftp.mkdir(&path).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, SessionManager>,
    id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let sftp = sftp(&state, &id).await?;
    sftp.remove(&path, is_dir).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, SessionManager>,
    id: String,
    from: String,
    to: String,
) -> Result<(), String> {
    let sftp = sftp(&state, &id).await?;
    sftp.rename(&from, &to).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sftp_stat(state: State<'_, SessionManager>, id: String, path: String) -> Result<FileEntry, String> {
    let sftp = sftp(&state, &id).await?;
    sftp.stat(&path).await.map_err(|e| e.to_string())
}

/// 编辑器一次最多读进内存多少，前端传的上限再大也按这个算
const READ_LIMIT: u64 = 32 * 1024 * 1024;

/// 整个文件读进内存给编辑器，直接返回原始字节（前端拿到 ArrayBuffer），不转 JSON 数组
#[tauri::command]
pub async fn sftp_read(
    state: State<'_, SessionManager>,
    id: String,
    path: String,
    max_bytes: u64,
    on_progress: Channel<TransferProgress>,
) -> Result<tauri::ipc::Response, String> {
    let sftp = sftp(&state, &id).await?;
    let mut throttle = ProgressThrottle::default();
    let data = sftp
        .read_file(&path, max_bytes.min(READ_LIMIT), |p| {
            if throttle.due(p) {
                let _ = on_progress.send(p);
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(data))
}

/// 分块上传的第一步：返回上传编号。之后前端用 sftp_upload_chunk 一块一块送内容（每块是请求正文），
/// 送完调 sftp_upload_finish；中途放弃调 sftp_upload_abort。整个文件不用先读进内存，进度从第一块就开始走
#[tauri::command]
pub async fn sftp_upload_begin(
    state: State<'_, SessionManager>,
    uploads: State<'_, Uploads>,
    id: String,
    path: String,
    total: u64,
    on_progress: Channel<TransferProgress>,
) -> Result<u64, String> {
    let sftp = sftp(&state, &id).await?;
    let mut throttle = ProgressThrottle::default();
    Ok(uploads.begin(sftp, path, total, move |p| {
        if throttle.due(p) {
            let _ = on_progress.send(p);
        }
    }))
}

/// 上传的一块：正文是原始字节，上传编号放在请求头里。服务器写得慢时这里等着，前端跟着慢下来
#[tauri::command]
pub async fn sftp_upload_chunk(uploads: State<'_, Uploads>, request: Request<'_>) -> Result<(), String> {
    let upload = header(&request, UPLOAD_HEADER)
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or("缺少上传编号")?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("上传的内容只接受原始字节".into());
    };
    uploads.chunk(upload, data.clone()).await
}

/// 内容送完：等服务器上写完、改好名
#[tauri::command]
pub async fn sftp_upload_finish(uploads: State<'_, Uploads>, upload: u64) -> Result<(), String> {
    uploads.finish(upload).await
}

/// 放弃上传：服务器上写了一半的临时文件会被清掉，原文件不动
#[tauri::command]
pub async fn sftp_upload_abort(uploads: State<'_, Uploads>, upload: u64) -> Result<(), String> {
    uploads.abort(upload).await;
    Ok(())
}

/// 取消下载 / 下载文件夹 / 打包传输里带同一个 `transfer_id` 的那次。还没开始的记下，开始时直接取消
#[tauri::command]
pub fn sftp_transfer_cancel(cancels: State<'_, Cancels>, transfer_id: String) {
    cancels.cancel(&transfer_id);
}

/// 下载到用户的"下载"目录，重名时自动加序号，返回保存路径。
/// `transfer_id` 有值时可以用 sftp_transfer_cancel 中途取消，本机写了一半的文件删掉
#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, SessionManager>,
    cancels: State<'_, Cancels>,
    id: String,
    path: String,
    transfer_id: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> Result<String, String> {
    let cancel = cancels.register(transfer_id.as_deref());
    let sftp = sftp(&state, &id).await?;
    let dir = download_dir(&app)?;
    let name = path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("download");
    let (local, file) = create_unique(&dir, name).await?;
    let mut file = CancelWriter::new(file, cancel.token.clone());

    let mut throttle = ProgressThrottle::default();
    let result = until_cancelled(
        &cancel.token,
        sftp.download(&path, &mut file, |p| {
            if throttle.due(p) {
                let _ = on_progress.send(p);
            }
        }),
        CANCEL_GRACE,
    )
    .await;
    drop(file);
    match result {
        Some(Ok(n)) => {
            // 服务器没报大小（total 为 0）时，节流可能吞掉了最后一次进度
            let _ = on_progress.send(TransferProgress { done: n, total: n });
            Ok(local.to_string_lossy().into_owned())
        }
        Some(Err(e)) => {
            let _ = tokio::fs::remove_file(&local).await;
            Err(e.to_string())
        }
        None => {
            let _ = tokio::fs::remove_file(&local).await;
            Err(DOWNLOAD_CANCELLED.into())
        }
    }
}

/// sftp_download_dir 的结果。`renamed`：服务器上名字在本机撞了（本机磁盘不区分大小写时的 README 和 readme）、
/// 改了名的项，界面可以据此提示
#[derive(Serialize)]
pub struct DownloadDirReply {
    path: String,
    renamed: Vec<Renamed>,
}

/// 下载整个文件夹到"下载"目录，重名时文件夹名加序号，返回本机路径。符号链接不下；
/// 服务器给的名字不像正常文件名的跳过，不会写到下载目录外面（docs/specs/file-ops.md）。
/// 文件夹里的名字在本机撞了的，后来的加编号，不覆盖。
/// `transfer_id` 有值时可以用 sftp_transfer_cancel 中途取消，这次新建的本机文件夹整个删掉
#[tauri::command]
pub async fn sftp_download_dir(
    app: AppHandle,
    state: State<'_, SessionManager>,
    cancels: State<'_, Cancels>,
    id: String,
    path: String,
    transfer_id: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> Result<DownloadDirReply, String> {
    let cancel = cancels.register(transfer_id.as_deref());
    let token = &cancel.token;
    let sftp = sftp(&state, &id).await?;
    let downloads = download_dir(&app)?;
    // 先列全、算出总大小，进度才有意义；列的时候回调里 total 为 0。列的时候取消不用等它收尾
    let _ = on_progress.send(TransferProgress { done: 0, total: 0 });
    let entries = until_cancelled(token, sftp.walk(&path), Duration::ZERO)
        .await
        .ok_or(DOWNLOAD_CANCELLED)?
        .map_err(|e| e.to_string())?;
    let total: u64 = entries.iter().filter(|(_, e)| e.kind == FileKind::File).map(|(_, e)| e.size).sum();
    let base = path.trim_end_matches('/');
    let name = base.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("download");
    let mut tree = LocalTree::new(create_unique_dir(&downloads, name).await?);

    let filled = until_cancelled(token, fill_tree(&sftp, base, entries, total, &mut tree, &on_progress, token), CANCEL_GRACE).await;
    let Some(done) = filled else {
        // 文件夹是这次新建的，里面只有这次下的东西
        let _ = tokio::fs::remove_dir_all(tree.root()).await;
        return Err(DOWNLOAD_CANCELLED.into());
    };
    let done = done?;
    let _ = on_progress.send(TransferProgress { done, total: total.max(done) });
    let path = tree.root().to_string_lossy().into_owned();
    Ok(DownloadDirReply { path, renamed: tree.renamed() })
}

/// 下载文件夹的第二步：照 walk 列出的清单在本机建文件夹、一个个下文件，返回下了多少字节
async fn fill_tree(
    sftp: &ssh_core::Sftp,
    base: &str,
    entries: Vec<(String, FileEntry)>,
    total: u64,
    tree: &mut LocalTree,
    on_progress: &Channel<TransferProgress>,
    token: &CancelToken,
) -> Result<u64, String> {
    use tokio::io::AsyncWriteExt;

    let mut done = 0u64;
    let mut throttle = ProgressThrottle::default();
    for (rel, entry) in entries {
        let placed = match entry.kind {
            FileKind::Dir => tree.dir(&rel).await?.map(|_| ()),
            FileKind::File => match tree.file(&rel).await? {
                Some((_, file)) => {
                    let mut file = CancelWriter::new(file, token.clone());
                    let before = done;
                    let n = sftp
                        .download(&format!("{base}/{rel}"), &mut file, |p| {
                            let all = TransferProgress { done: before + p.done, total: total.max(before + p.done) };
                            if throttle.due(all) {
                                let _ = on_progress.send(all);
                            }
                        })
                        .await
                        .map_err(|e| format!("{}：{e}", ssh_core::untrusted(&rel, 300)))?;
                    file.flush()
                        .await
                        .map_err(|e| format!("无法写入下载目录：{}", ssh_core::describe_local_io(&e)))?;
                    done += n;
                    Some(())
                }
                None => None,
            },
            FileKind::Link => Some(()),
        };
        if placed.is_none() {
            log::warn!("{base:?} 里有名字不正常的项目，已跳过：{rel:?}");
        }
    }
    Ok(done)
}

/// 打包传输：服务器上把 dir 里的 names 打成 .tar.gz，下载到"下载"目录里的隐藏临时文件，
/// 解压出来（`unpack`）后删掉两头的临时包。返回解压出来的每一项。打包时回调里 total 为 0。
/// `transfer_id` 有值时可以用 sftp_transfer_cancel 中途取消：打包时取消的，服务器上的 tar 停不下来，
/// 在后台等它打完把临时包删掉；下载时取消的，两头的临时包都删掉。解压这一步很快，不能取消
// 参数是前端 invoke 传来的各项加上 Tauri 注入的状态，合成一个结构体反而要多写一层对应
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_pack_download(
    app: AppHandle,
    state: State<'_, SessionManager>,
    cancels: State<'_, Cancels>,
    id: String,
    dir: String,
    names: Vec<String>,
    transfer_id: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> Result<Vec<String>, String> {
    use tokio::io::AsyncWriteExt;

    let cancel = cancels.register(transfer_id.as_deref());
    let token = &cancel.token;
    let conn = state.connection(&id).map_err(|e| e.to_string())?;
    let sftp = conn.sftp().await.map_err(|e| e.to_string())?;
    let downloads = download_dir(&app)?;
    let _ = on_progress.send(TransferProgress { done: 0, total: 0 });
    let mut packing = {
        let conn = conn.clone();
        tokio::spawn(async move { conn.pack(&dir, &names).await })
    };
    let packed = tokio::select! {
        r = &mut packing => Some(r),
        () = token.cancelled() => None,
    };
    let remote = match packed {
        Some(r) => r.map_err(|e| format!("打包任务异常结束：{e}"))?.map_err(|e| e.to_string())?,
        None => {
            let sftp = sftp.clone();
            tokio::spawn(async move {
                if let Ok(Ok(remote)) = packing.await {
                    let _ = sftp.remove(&remote, false).await;
                }
            });
            return Err(DOWNLOAD_CANCELLED.into());
        }
    };

    let (local, file) = create_unique(&downloads, &format!(".evershell-pack-{}.tar.gz", std::process::id())).await?;
    let mut file = CancelWriter::new(file, token.clone());
    let mut throttle = ProgressThrottle::default();
    let got = until_cancelled(
        token,
        sftp.download(&remote, &mut file, |p| {
            if throttle.due(p) {
                let _ = on_progress.send(p);
            }
        }),
        CANCEL_GRACE,
    )
    .await;
    let flushed = file.flush().await.map_err(|e| format!("无法写入下载目录：{}", ssh_core::describe_local_io(&e)));
    drop(file);
    // 服务器上的临时包成不成功、取没取消都删
    let _ = sftp.remove(&remote, false).await;
    let got = match got {
        Some(r) => r.map(drop).map_err(|e| e.to_string()),
        None => Err(DOWNLOAD_CANCELLED.to_string()),
    };
    if let Err(e) = got.and(flushed) {
        let _ = tokio::fs::remove_file(&local).await;
        return Err(e);
    }

    let archive = local.clone();
    let unpacked = tokio::task::spawn_blocking(move || unpack::unpack_tar_gz(&archive, &downloads))
        .await
        .map_err(|e| format!("解压失败：{e}"));
    let _ = tokio::fs::remove_file(&local).await;
    Ok(unpacked??.into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

/// 在访达里选中下载下来的文件或文件夹（`open -R`，只显示、不打开它）。只接受「下载」文件夹里的路径：
/// 规范化（解开 `..` 和符号链接）以后必须还在下载目录里面，不能被拿去定位别处的文件。
/// 其他系统暂不支持
#[tauri::command]
pub async fn reveal_in_folder(app: AppHandle, path: String) -> Result<(), String> {
    let downloads = download_dir(&app)?;
    tokio::task::spawn_blocking(move || {
        let target = crate::transfer::inside_downloads(&downloads, Path::new(&path))?;
        reveal(&target)
    })
    .await
    .map_err(|e| format!("在访达中显示时出错：{e}"))?
}

#[cfg(target_os = "macos")]
fn reveal(target: &Path) -> Result<(), String> {
    // 参数直接交给 open，不经过 shell；路径是绝对路径，不会被当成选项
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(target)
        .status()
        .map_err(|e| format!("无法打开访达：{}", ssh_core::describe_local_io(&e)))?;
    if status.success() { Ok(()) } else { Err("无法打开访达".into()) }
}

#[cfg(not(target_os = "macos"))]
fn reveal(_target: &Path) -> Result<(), String> {
    Err("当前系统暂不支持".into())
}

/// 改权限：mode 是低 12 位，scope 见 `PermScope`
#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, SessionManager>,
    id: String,
    path: String,
    mode: u32,
    scope: PermScope,
) -> Result<(), String> {
    let sftp = sftp(&state, &id).await?;
    sftp.chmod(&path, mode, scope).await.map_err(|e| e.to_string())
}

/// 快速删除：服务器上执行一条 rm -rf（命令在内核里拼，路径加引号）
#[tauri::command]
pub async fn ssh_remove_fast(state: State<'_, SessionManager>, id: String, paths: Vec<String>) -> Result<(), String> {
    let conn = state.connection(&id).map_err(|e| e.to_string())?;
    conn.remove_fast(&paths).await.map_err(|e| e.to_string())
}

/// 复制的一项：源和目标都是服务器上的绝对路径，目标是复制出来的那一项自己的路径
#[derive(Deserialize)]
pub struct CopyItem {
    from: String,
    to: String,
}

/// 复制：服务器上执行 cp -R -P -p（脚本在内核里拼，路径加引号），目标已存在时停下报错、不覆盖
#[tauri::command]
pub async fn ssh_copy(state: State<'_, SessionManager>, id: String, items: Vec<CopyItem>) -> Result<(), String> {
    let conn = state.connection(&id).map_err(|e| e.to_string())?;
    let pairs: Vec<(String, String)> = items.into_iter().map(|i| (i.from, i.to)).collect();
    conn.copy(&pairs).await.map_err(|e| e.to_string())
}

/// 把前端生成的文件（如导出的连接）存进"下载"目录，重名时自动加序号，返回保存路径。
/// WKWebView 不处理 `<a download>`，所以桌面端走这里。
#[tauri::command]
pub async fn save_download(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;

    let name = header(&request, NAME_HEADER).ok_or("缺少文件名")?;
    let name = percent_decode_str(name)
        .decode_utf8()
        .map_err(|_| "文件名编码不正确")?;
    // 只取最后一段，防止文件名里带路径跳出下载目录
    let name = Path::new(name.as_ref())
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or("文件名无效")?
        .to_owned();
    let InvokeBody::Raw(data) = request.body() else {
        return Err("save_download 只接受原始字节".into());
    };
    let dir = app
        .path()
        .download_dir()
        .map_err(|_| "未找到本机的下载目录".to_string())?;
    let (local, mut file) = create_unique(&dir, &name).await?;
    if let Err(e) = file.write_all(data).await {
        drop(file);
        let _ = tokio::fs::remove_file(&local).await;
        return Err(format!("写入文件失败：{}", ssh_core::describe_local_io(&e)));
    }
    Ok(local.to_string_lossy().into_owned())
}

/// 一键导入：读各 SSH 软件默认位置的配置文件。读哪些位置由 local_import.rs 的表决定，前端不能传路径
#[tauri::command]
pub async fn import_find_local(app: AppHandle) -> Result<Vec<LocalConfig>, String> {
    let dirs = local_dirs(&app)?;
    tauri::async_runtime::spawn_blocking(move || local_import::find(Platform::current(), &dirs))
        .await
        .map_err(|e| format!("查找配置文件时出错：{e}"))
}

/// 一键导入快捷命令：同 import_find_local，读的是另一张位置表；大配置文件只交出命令那一块
#[tauri::command]
pub async fn import_find_local_commands(app: AppHandle) -> Result<Vec<LocalConfig>, String> {
    let dirs = local_dirs(&app)?;
    tauri::async_runtime::spawn_blocking(move || local_import::find_commands(Platform::current(), &dirs))
        .await
        .map_err(|e| format!("查找配置文件时出错：{e}"))
}

fn local_dirs(app: &AppHandle) -> Result<Dirs, String> {
    let path = app.path();
    Ok(Dirs {
        home: path.home_dir().map_err(|_| "未找到本机的用户目录")?,
        data: path.data_dir().map_err(|_| "未找到本机的应用数据目录")?,
        local_data: path.local_data_dir().map_err(|_| "未找到本机的应用数据目录")?,
    })
}

/// 选私钥文件并读出内容，取消返回 None。不用网页的选文件框，原因见 local_file.rs
#[tauri::command]
pub async fn local_pick_key_file(app: AppHandle) -> Result<Option<PickedFile>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(local_file::pick_one());
    })
    .map_err(|e| format!("无法打开文件选择窗口：{e}"))?;
    let Some(path) = rx.await.map_err(|_| "文件选择窗口异常关闭".to_string())?? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || local_file::read_key_file(&path))
        .await
        .map_err(|e| format!("读取文件时出错：{e}"))?
        .map(Some)
}

/// 认私钥的类型、长度和指纹（私钥库用，docs/specs/key-library.md）。带口令的私钥解开要一会儿，放到阻塞线程里
#[tauri::command]
pub async fn key_inspect(private_key: String, passphrase: Option<String>) -> Result<ssh_core::keys::KeyInfo, String> {
    // 用完清零
    let private_key = Zeroizing::new(private_key);
    let passphrase = passphrase.map(Zeroizing::new);
    tauri::async_runtime::spawn_blocking(move || {
        ssh_core::keys::inspect_private_key(&private_key, passphrase.as_deref().map(String::as_str)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("识别私钥时出错：{e}"))?
}

#[tauri::command]
pub async fn secret_get(secrets: State<'_, Secrets>, id: String) -> Result<Option<String>, String> {
    let secrets = secrets.inner().clone();
    blocking(move || secrets.get(&id)).await
}

#[tauri::command]
pub async fn secret_set(secrets: State<'_, Secrets>, id: String, secret: String) -> Result<(), String> {
    let secrets = secrets.inner().clone();
    // 存进保险箱后清零这份原文
    let secret = Zeroizing::new(secret);
    blocking(move || secrets.set(&id, &secret)).await
}

/// 现在存的和 expected 一样才写，返回写了没有（见 `Secrets::set_if`）
#[tauri::command]
pub async fn secret_set_if(
    secrets: State<'_, Secrets>,
    id: String,
    expected: Option<String>,
    secret: String,
) -> Result<bool, String> {
    let secrets = secrets.inner().clone();
    blocking(move || secrets.set_if(&id, expected.as_deref(), &secret)).await
}

#[tauri::command]
pub async fn secret_remove(secrets: State<'_, Secrets>, id: String) -> Result<(), String> {
    let secrets = secrets.inner().clone();
    blocking(move || secrets.remove(&id)).await
}

/// 保险箱读写文件、取钥匙串里的钥匙都是阻塞的（钥匙串还可能弹授权框），不要占着 tokio 的工作线程
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("保险箱操作出错：{e}"))?
}

async fn sftp(state: &SessionManager, id: &str) -> Result<ssh_core::Sftp, String> {
    let conn = state.connection(id).map_err(|e| e.to_string())?;
    conn.sftp().await.map_err(|e| e.to_string())
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> Option<&'a str> {
    request.headers().get(name).and_then(|v| v.to_str().ok())
}

fn download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().download_dir().map_err(|_| "未找到本机的下载目录".to_string())
}

/// 在 `dir` 下新建一个不与现有文件重名的文件夹：`nginx`、`nginx (1)`…
async fn create_unique_dir(dir: &Path, name: &str) -> Result<PathBuf, String> {
    crate::transfer::unique(dir, name, false, |p| async move { tokio::fs::create_dir(&p).await.map(|_| p) })
        .await
        .map_err(|e| format!("无法在下载目录创建文件夹：{}", ssh_core::describe_local_io(&e)))
}

/// 在 `dir` 下新建一个不与现有文件重名的文件：`a.txt`、`a (1).txt`、`a (2).txt`…
async fn create_unique(dir: &Path, name: &str) -> Result<(PathBuf, tokio::fs::File), String> {
    crate::transfer::unique(dir, name, true, |p| async move {
        tokio::fs::OpenOptions::new().write(true).create_new(true).open(&p).await.map(|f| (p, f))
    })
    .await
    .map_err(|e| format!("无法在下载目录创建文件：{}", ssh_core::describe_local_io(&e)))
}

/// 进度每 50ms 最多推一次，但完成时一定推（不知道总大小时 total 为 0，不算完成，照样节流）
#[derive(Default)]
struct ProgressThrottle {
    last: Option<Instant>,
}

impl ProgressThrottle {
    fn due(&mut self, p: TransferProgress) -> bool {
        let now = Instant::now();
        let due = (p.total > 0 && p.done >= p.total)
            || self
                .last
                .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(50));
        if due {
            self.last = Some(now);
        }
        due
    }
}
