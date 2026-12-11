//! 完整备份的平台能力，和 packages/ui/src/types.ts 的 `BackupPlatform` 一一对应（前端接法见
//! apps/desktop/src/tauri-backend.ts），规格见 docs/specs/backup.md「机密不经过前端」。
//!
//! 文件格式和加解密在 crates/vault/src/backup.rs，这里只管机密从哪来、到哪去：
//! - 导出：前端给出要带上的保险箱条目编号，这里自己去保险箱取，加密后只把文件内容交回前端。
//! - 导回：解开的机密留在这里的内存里（[`BackupState`]），前端只拿到编号；前端算好合并方案后交回
//!   「备份里的编号 → 本机编号」，这里一次写进保险箱，无论成败都清掉暂存。新的 open、discard 也清掉。
//!   暂存按窗口分开：主窗口和连接管理窗口都能打开「备份与恢复」，一个窗口的 open、discard 不能清掉
//!   或换掉另一个窗口的暂存，否则 A 窗口的合并方案会配上 B 窗口解开的机密写进保险箱。窗口关掉时清掉它那份。
//! - 只接受 `<id>.password` / `.privateKey` / `.passphrase` 这几种条目（`vault::backup::is_secret_entry_id`），
//!   恶意备份借机改写 `sync.session`、`known_hosts` 这类条目，在这里挡掉。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State, WebviewWindow};
use vault::backup::{self as crypto, Contents};
use zeroize::Zeroizing;

use crate::local_file::{self, PickedFile, ReadError};
use crate::secrets::Secrets;

const EXPIRED: &str = "备份内容已失效，请重新选择文件";
const INVALID_ID: &str = "备份中含有无效的条目编号";

/// 各窗口上一次 open 解开的机密，等 apply 写进保险箱或 discard 清掉。丢弃时清零
#[derive(Clone, Default)]
pub struct BackupState {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Default)]
struct Inner {
    /// 每次开始 open 都取一个新编号，所有窗口共用一个计数，用过的编号不会再出现。
    /// open 要算一会儿，算完发现这个窗口的暂存已经不是这一轮的（中途被取消、窗口关了、又开始了一次新的），
    /// 就不留下它解开的机密。共用计数是为了窗口关掉再开（标签相同）时，旧窗口没算完的那次也对不上
    epoch: u64,
    /// 窗口标签 → 这个窗口的暂存。apply、discard、窗口关掉时整项删掉
    windows: HashMap<String, Staged>,
}

struct Staged {
    epoch: u64,
    secrets: Option<BTreeMap<String, Zeroizing<String>>>,
}

impl BackupState {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        // 持锁时 panic 过也继续用：每个窗口要么有一份完整的暂存，要么没有
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 清掉 `window` 的暂存，开始新的一轮，返回这一轮的编号
    fn begin(&self, window: &str) -> u64 {
        let mut inner = self.lock();
        inner.epoch += 1;
        let epoch = inner.epoch;
        inner.windows.insert(window.to_owned(), Staged { epoch, secrets: None });
        epoch
    }

    /// `window` 的暂存还是 `epoch` 这一轮才留下；对不上时 `secrets` 在这里丢弃（清零）
    fn keep(&self, window: &str, epoch: u64, secrets: BTreeMap<String, Zeroizing<String>>) {
        let mut inner = self.lock();
        if let Some(staged) = inner.windows.get_mut(window)
            && staged.epoch == epoch
        {
            staged.secrets = Some(secrets);
        }
    }

    /// open 失败：这一轮还是 `window` 当前的一轮，就删掉它的空项
    fn abandon(&self, window: &str, epoch: u64) {
        let mut inner = self.lock();
        if inner.windows.get(window).is_some_and(|staged| staged.epoch == epoch) {
            inner.windows.remove(window);
        }
    }

    /// 取走 `window` 的暂存，之后再 apply 就报已失效；还在算的 open 算完也不留下
    fn take(&self, window: &str) -> Option<BTreeMap<String, Zeroizing<String>>> {
        self.lock().windows.remove(window).and_then(|staged| staged.secrets)
    }

    /// 清掉 `window` 的暂存。前端放弃导回、窗口关掉时用
    pub fn discard(&self, window: &str) {
        self.take(window);
    }

    /// 解密，机密留在暂存里，前端只拿到编号。失败时暂存是空的
    fn open(&self, window: &str, passphrase: &str, file: &str) -> Result<OpenReply, String> {
        let epoch = self.begin(window);
        let opened = crypto::open(passphrase, file).map_err(|e| {
            self.abandon(window, epoch);
            e.to_string()
        })?;
        let reply = OpenReply {
            created_at: opened.created_at,
            app: opened.app,
            data: opened.data,
            secret_ids: opened.secrets.keys().cloned().collect(),
        };
        self.keep(window, epoch, opened.secrets);
        Ok(reply)
    }

    /// 把 `window` 暂存里的机密按 `writes` 写进保险箱，一次写完；无论成败这份暂存都清掉。
    /// 有一条不合规（from 不在暂存里、to 不是那三种条目）就整个拒绝，保险箱不变
    fn apply(&self, window: &str, secrets: &Secrets, writes: &[SecretWrite]) -> Result<(), String> {
        let pending = self.take(window).ok_or(EXPIRED)?;
        let entries = writes
            .iter()
            .map(|w| {
                if !crypto::is_secret_entry_id(&w.to) {
                    return Err(INVALID_ID);
                }
                let secret = pending.get(&w.from).ok_or(INVALID_ID)?;
                Ok((w.to.clone(), secret.clone()))
            })
            .collect::<Result<Vec<_>, _>>()?;
        secrets.set_many(&entries)
    }
}

/// 加密备份：`secret_ids` 里保险箱有的带上，没有的跳过；编号不合规直接报错
fn seal(
    secrets: &Secrets,
    passphrase: &str,
    created_at: &str,
    app: String,
    data: String,
    secret_ids: &[String],
) -> Result<String, String> {
    if !secret_ids.iter().all(|id| crypto::is_secret_entry_id(id)) {
        return Err(INVALID_ID.into());
    }
    let contents = Contents {
        app,
        data,
        secrets: secrets.get_many(secret_ids)?,
    };
    crypto::seal(passphrase, created_at, &contents).map_err(|e| e.to_string())
}

/// `backup_open` 的回复，和 types.ts 的 `BackupOpenResult` 一致。只有编号，没有机密原文
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReply {
    created_at: String,
    app: String,
    data: String,
    secret_ids: Vec<String>,
}

/// 备份里的 `from` 写到本机的 `to`
#[derive(Deserialize)]
pub struct SecretWrite {
    from: String,
    to: String,
}

/// Argon2 默认要占 64 MiB 内存、算约 0.5 秒，读保险箱还要读钥匙串和文件，都放到阻塞线程里
#[tauri::command]
pub async fn backup_seal(
    secrets: State<'_, Secrets>,
    passphrase: String,
    created_at: String,
    app: String,
    data: String,
    secret_ids: Vec<String>,
) -> Result<String, String> {
    let secrets = secrets.inner().clone();
    let passphrase = Zeroizing::new(passphrase);
    blocking(move || seal(&secrets, &passphrase, &created_at, app, data, &secret_ids)).await
}

/// 暂存记在发起调用的窗口名下（见文件开头）
#[tauri::command]
pub async fn backup_open(
    window: WebviewWindow,
    state: State<'_, BackupState>,
    passphrase: String,
    file: String,
) -> Result<OpenReply, String> {
    let (label, state) = (window.label().to_owned(), state.inner().clone());
    let passphrase = Zeroizing::new(passphrase);
    blocking(move || state.open(&label, &passphrase, &file)).await
}

/// 只查有没有，不解密；还没有保险箱时为空。不碰暂存，所以不分窗口
#[tauri::command]
pub async fn backup_existing_secrets(secrets: State<'_, Secrets>, ids: Vec<String>) -> Result<Vec<String>, String> {
    let secrets = secrets.inner().clone();
    blocking(move || secrets.existing(&ids)).await
}

#[tauri::command]
pub async fn backup_apply_secrets(
    window: WebviewWindow,
    state: State<'_, BackupState>,
    secrets: State<'_, Secrets>,
    writes: Vec<SecretWrite>,
) -> Result<(), String> {
    let (label, state, secrets) = (window.label().to_owned(), state.inner().clone(), secrets.inner().clone());
    blocking(move || state.apply(&label, &secrets, &writes)).await
}

#[tauri::command]
pub async fn backup_discard(window: WebviewWindow, state: State<'_, BackupState>) -> Result<(), String> {
    state.discard(window.label());
    Ok(())
}

/// 选备份文件并读出内容，取消返回 None。不用网页的选文件框：备份常放在 iCloud、网盘里，
/// “仅在线”的文件网页内核读不出来（local_file.rs）
#[tauri::command]
pub async fn backup_pick_file(app: AppHandle) -> Result<Option<PickedFile>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(local_file::pick_one());
    })
    .map_err(|e| format!("无法打开文件选择窗口：{e}"))?;
    let Some(path) = rx.await.map_err(|_| "文件选择窗口异常关闭".to_string())?? else {
        return Ok(None);
    };
    blocking(move || read_backup_file(&path, crypto::MAX_FILE_BYTES as u64)).await.map(Some)
}

/// 读备份文件，最多 `max_bytes` 字节。文案和 vault 的报错一致
fn read_backup_file(path: &Path, max_bytes: u64) -> Result<PickedFile, String> {
    local_file::read_text_file(path, max_bytes).map_err(|e| match e {
        ReadError::Io(message) => message,
        ReadError::TooLarge { .. } => crypto::Error::TooLarge.to_string(),
        ReadError::NotText { .. } => crypto::Error::Format("不是文本文件".into()).to_string(),
    })
}

/// 读钥匙串、写保险箱文件、跑 Argon2 都会阻塞，不要占着处理 IPC 的线程
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("备份操作失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::tests::{MemoryKeychain, TempDir};

    const PASS: &str = "周三下午去海边喝咖啡 ok";
    const CREATED: &str = "2026-12-09T08:30:00.000Z";
    const DATA: &str = r#"{"hosts":{"version":1,"folders":[],"servers":[]}}"#;
    const W: &str = "main";

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    fn write(from: &str, to: &str) -> SecretWrite {
        SecretWrite {
            from: from.into(),
            to: to.into(),
        }
    }

    /// 一台存了两条密码、一条私钥的电脑，导出一份备份（正式参数，真的派生）
    fn exported(dir: &TempDir) -> (Secrets, String) {
        let secrets = Secrets::new(dir.vault(), MemoryKeychain::default());
        secrets.set("srv_a.password", "pa").unwrap();
        secrets.set("srv_b.password", "pb").unwrap();
        secrets.set("key_k.privateKey", "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n").unwrap();
        secrets.set("known_hosts", "host ssh-ed25519 AAAA\n").unwrap();
        secrets.set("sync.session", "tok").unwrap();
        let file = seal(
            &secrets,
            PASS,
            CREATED,
            "EverShell 0.1.0".into(),
            DATA.into(),
            // srv_c 保险箱里没有，跳过
            &ids(&["srv_a.password", "srv_b.password", "srv_c.password", "key_k.privateKey"]),
        )
        .unwrap();
        (secrets, file)
    }

    #[test]
    fn seal_open_apply_roundtrip() {
        let (src_dir, dst_dir) = (TempDir::new("backup-src"), TempDir::new("backup-dst"));
        let (_, file) = exported(&src_dir);
        assert!(!file.contains("BEGIN OPENSSH") && !file.contains("srv_a"), "文件里没有机密原文和编号");

        // 另一台电脑：本机已经有 srv_b 的密码
        let keychain = MemoryKeychain::default();
        let dst = Secrets::new(dst_dir.vault(), keychain.clone());
        dst.set("srv_b.password", "local-b").unwrap();
        let state = BackupState::default();
        let reply = state.open(W, PASS, &file).unwrap();
        assert_eq!(reply.created_at, CREATED);
        assert_eq!(reply.app, "EverShell 0.1.0");
        assert_eq!(reply.data, DATA);
        assert_eq!(reply.secret_ids, ["key_k.privateKey", "srv_a.password", "srv_b.password"]);
        // 回复里没有机密原文
        let json = serde_json::to_string(&reply).unwrap();
        assert!(!json.contains("\"pa\"") && !json.contains("BEGIN"), "{json}");
        assert_eq!(
            dst.existing(&reply.secret_ids).unwrap(),
            ["srv_b.password"],
            "前端据此只补本机没有的"
        );

        // 前端的合并方案：srv_a 原样、私钥换成本机编号；srv_b 本机已有，不写
        state
            .apply(W, &dst, &[write("srv_a.password", "srv_a.password"), write("key_k.privateKey", "key_local.privateKey")])
            .unwrap();
        let reopened = Secrets::new(dst_dir.vault(), keychain);
        assert_eq!(reopened.get("srv_a.password").unwrap().as_deref(), Some("pa"));
        assert_eq!(reopened.get("srv_b.password").unwrap().as_deref(), Some("local-b"));
        assert!(reopened.get("key_local.privateKey").unwrap().unwrap().starts_with("-----BEGIN"));
        assert_eq!(reopened.get("key_k.privateKey").unwrap(), None);
        assert_eq!(reopened.get("known_hosts").unwrap(), None, "指纹不经保险箱条目带过去");
        assert_eq!(reopened.get("sync.session").unwrap(), None);

        // 写完就清掉暂存
        assert_eq!(state.apply(W, &dst, &[]).unwrap_err(), EXPIRED);
    }

    #[test]
    fn seal_rejects_bad_ids_and_skips_missing() {
        let dir = TempDir::new("backup-seal-ids");
        let (secrets, _) = exported(&dir);
        for bad in ["known_hosts", "sync.session", "srv_a", "../x.password", "vault-key"] {
            let err = seal(&secrets, PASS, CREATED, "EverShell".into(), DATA.into(), &ids(&[bad])).unwrap_err();
            assert_eq!(err, INVALID_ID, "{bad}");
        }
        // 口令太短：在派生之前就报
        let err = seal(&secrets, "short", CREATED, "EverShell".into(), DATA.into(), &[]).unwrap_err();
        assert_eq!(err, "口令至少需要 12 个字符");

        // 还没有保险箱的电脑也能导出，只是没有机密；不新建钥匙
        let empty_dir = TempDir::new("backup-seal-empty");
        let keychain = MemoryKeychain::default();
        let empty = Secrets::new(empty_dir.vault(), keychain.clone());
        let file = seal(&empty, PASS, CREATED, "EverShell".into(), DATA.into(), &ids(&["srv_a.password"])).unwrap();
        assert!(keychain.items().is_empty());
        let state = BackupState::default();
        assert!(state.open(W, PASS, &file).unwrap().secret_ids.is_empty());
    }

    #[test]
    fn apply_refuses_reserved_targets_and_leaves_vault_alone() {
        let (src_dir, dst_dir) = (TempDir::new("backup-bad-src"), TempDir::new("backup-bad-dst"));
        let (_, file) = exported(&src_dir);
        let dst = Secrets::new(dst_dir.vault(), MemoryKeychain::default());
        dst.set("known_hosts", "real ssh-ed25519 AAAA\n").unwrap();
        dst.set("sync.session", "real-token").unwrap();
        let before = std::fs::read(dst_dir.vault()).unwrap();
        let state = BackupState::default();

        for bad in ["known_hosts", "sync.session", "sync.password", "x", "srv_a", "../x.password", "vault-key", ""] {
            state.open(W, PASS, &file).unwrap();
            // 前面一条合规的也不写：整个拒绝
            let err = state
                .apply(W, &dst, &[write("srv_a.password", "srv_a.password"), write("srv_b.password", bad)])
                .unwrap_err();
            assert_eq!(err, INVALID_ID, "{bad:?}");
            assert_eq!(std::fs::read(dst_dir.vault()).unwrap(), before, "{bad:?}：保险箱不变");
            // 失败了暂存也清掉
            assert_eq!(state.apply(W, &dst, &[]).unwrap_err(), EXPIRED);
        }
        // from 不在备份里
        state.open(W, PASS, &file).unwrap();
        assert_eq!(state.apply(W, &dst, &[write("srv_zzz.password", "srv_zzz.password")]).unwrap_err(), INVALID_ID);
        assert_eq!(std::fs::read(dst_dir.vault()).unwrap(), before);
        assert_eq!(dst.get("known_hosts").unwrap().as_deref(), Some("real ssh-ed25519 AAAA\n"));
        assert_eq!(dst.get("sync.session").unwrap().as_deref(), Some("real-token"));
        assert_eq!(dst.get("srv_a.password").unwrap(), None);
    }

    #[test]
    fn importing_twice_does_not_rewrite_the_vault() {
        let (src_dir, dst_dir) = (TempDir::new("backup-twice-src"), TempDir::new("backup-twice-dst"));
        let (_, file) = exported(&src_dir);
        let dst = Secrets::new(dst_dir.vault(), MemoryKeychain::default());
        let state = BackupState::default();
        let all = [write("srv_a.password", "srv_a.password"), write("srv_b.password", "srv_b.password")];
        state.open(W, PASS, &file).unwrap();
        state.apply(W, &dst, &all).unwrap();
        let before = std::fs::read(dst_dir.vault()).unwrap();

        // 第二次：前端算出来什么都不用写；就算照旧交回同样的写入，内容一样也不碰文件
        state.open(W, PASS, &file).unwrap();
        state.apply(W, &dst, &[]).unwrap();
        state.open(W, PASS, &file).unwrap();
        state.apply(W, &dst, &all).unwrap();
        assert_eq!(std::fs::read(dst_dir.vault()).unwrap(), before);
    }

    #[test]
    fn discard_and_failed_open_clear_pending() {
        let dir = TempDir::new("backup-discard");
        let (secrets, file) = exported(&dir);
        let state = BackupState::default();
        assert_eq!(state.apply(W, &secrets, &[]).unwrap_err(), EXPIRED, "还没 open 过");

        state.open(W, PASS, &file).unwrap();
        state.discard(W);
        assert_eq!(state.apply(W, &secrets, &[write("srv_a.password", "srv_new.password")]).unwrap_err(), EXPIRED);
        assert_eq!(secrets.get("srv_new.password").unwrap(), None);

        // 新的 open 失败（口令不对）：上一次的暂存也不留
        state.open(W, PASS, &file).unwrap();
        assert_eq!(state.open(W, "周三下午去海边喝咖啡 no", &file).err().unwrap(), "口令不正确，或文件已损坏");
        assert_eq!(state.apply(W, &secrets, &[]).unwrap_err(), EXPIRED);

        // open 还在算的时候被取消了：算完不留下机密
        let stale = || BTreeMap::from([("srv_a.password".to_owned(), Zeroizing::new("pa".to_owned()))]);
        let epoch = state.begin(W);
        state.discard(W);
        state.keep(W, epoch, stale());
        assert_eq!(state.apply(W, &secrets, &[]).unwrap_err(), EXPIRED);
        // 窗口关掉又开了一个同名的，新窗口开始了自己的一轮：旧窗口那次算完也对不上
        let old = state.begin(W);
        state.discard(W);
        let new = state.begin(W);
        state.keep(W, old, stale());
        assert_eq!(state.apply(W, &secrets, &[]).unwrap_err(), EXPIRED);
        assert_ne!(old, new);
    }

    #[test]
    fn windows_do_not_touch_each_other() {
        // 两份备份：A 里 srv_a 的密码是 pa，B 是另一台电脑导出的，同一个编号密码是 pb-other
        let (src_a, src_b, dst_dir) = (TempDir::new("backup-win-a"), TempDir::new("backup-win-b"), TempDir::new("backup-win-dst"));
        let (_, file_a) = exported(&src_a);
        let other = Secrets::new(src_b.vault(), MemoryKeychain::default());
        other.set("srv_a.password", "pb-other").unwrap();
        let file_b = seal(&other, PASS, CREATED, "EverShell".into(), DATA.into(), &ids(&["srv_a.password"])).unwrap();
        let dst = Secrets::new(dst_dir.vault(), MemoryKeychain::default());
        let state = BackupState::default();
        let srv_a = [write("srv_a.password", "srv_a.password")];

        // 主窗口打开 A，管理窗口打开 B：主窗口的暂存还是 A
        state.open("main", PASS, &file_a).unwrap();
        state.open("manager", PASS, &file_b).unwrap();
        state.apply("main", &dst, &srv_a).unwrap();
        assert_eq!(dst.get("srv_a.password").unwrap().as_deref(), Some("pa"), "主窗口写的是自己打开的 A");
        // 管理窗口的暂存不受主窗口 apply 影响，写的是 B
        state.apply("manager", &dst, &srv_a).unwrap();
        assert_eq!(dst.get("srv_a.password").unwrap().as_deref(), Some("pb-other"));

        // 一个窗口放弃导回、或打开新文件失败，另一个窗口的暂存还在
        state.open("main", PASS, &file_a).unwrap();
        state.open("manager", PASS, &file_b).unwrap();
        state.discard("manager");
        assert_eq!(state.apply("manager", &dst, &[]).unwrap_err(), EXPIRED);
        assert!(state.open("manager", "周三下午去海边喝咖啡 no", &file_b).is_err());
        state.apply("main", &dst, &srv_a).unwrap();
        assert_eq!(dst.get("srv_a.password").unwrap().as_deref(), Some("pa"));
        // 主窗口写完只清自己那份；没打开过文件的窗口一直是已失效
        assert_eq!(state.apply("main", &dst, &[]).unwrap_err(), EXPIRED);
        assert_eq!(state.apply("editor", &dst, &srv_a).unwrap_err(), EXPIRED);
        assert!(state.lock().windows.is_empty(), "apply、discard 之后不留空项");
    }

    #[test]
    fn read_backup_file_messages() {
        let dir = TempDir::new("backup-read");
        std::fs::create_dir_all(&dir.0).unwrap();
        let ok = dir.0.join("evershell-backup-20261209-0830.evershell-backup");
        std::fs::write(&ok, "{\"format\":\"evershell-backup\"}\n").unwrap();
        let picked = read_backup_file(&ok, 64).unwrap();
        let json = serde_json::to_value(&picked).unwrap();
        assert_eq!(json["name"], "evershell-backup-20261209-0830.evershell-backup");
        assert_eq!(json["text"], "{\"format\":\"evershell-backup\"}\n");

        assert_eq!(read_backup_file(&ok, 10).err().unwrap(), "备份文件过大（超过 64 MB）");
        let binary = dir.0.join("photo.jpg");
        std::fs::write(&binary, [0xff, 0xd8, 0xff, 0xe0]).unwrap();
        assert_eq!(read_backup_file(&binary, 64).err().unwrap(), "无法识别该备份文件：不是文本文件");
        let missing = read_backup_file(&dir.0.join("gone.evershell-backup"), 64).err().unwrap();
        assert!(missing.starts_with("无法读取「gone.evershell-backup」："), "{missing}");
        let cloud = read_backup_file(Path::new("/Users/x/Library/Mobile Documents/com~apple~CloudDocs/a.evershell-backup"), 64)
            .err()
            .unwrap();
        assert!(cloud.ends_with("。如文件存放在云盘中，请联网后重试"), "{cloud}");
    }
}
