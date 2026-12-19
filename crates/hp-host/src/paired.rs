//! 已配对列表：哪些主控端（airhand 公钥）可以不输密码直接连进来。
//!
//! 登记（Windows 账户验证通过）成功时加一条；撤销一台主控端就是删掉它那一条（再断开它正在进行的会话，
//! 见 [`crate::PairedGate`]）。这是装在 Windows 上的被控端自己的数据，不是 EverShell 用户数据。
//!
//! 文件格式（[`FilePairedStore`]，JSON，UTF-8）：
//!
//! ```json
//! {
//!   "format": "evershell-hp-paired",
//!   "version": 1,
//!   "controllers": [
//!     {
//!       "key": "64 位小写十六进制（主控端的 airhand 公钥）",
//!       "device": "主控端报的设备名（1～64 个字符）",
//!       "account": "登记时用的 Windows 账户，「域\\用户名」",
//!       "sid": "账户的 SID 字符串，可以是 null",
//!       "enrolled_at": 1766000000
//!     }
//!   ]
//! }
//! ```
//!
//! - 版本号不是本程序认识的、字段多了少了、格式不对、同一把公钥出现两次：**拒绝加载**（不覆盖、不猜），
//!   报错交给调用方（被控端服务记日志、不接受登记，已有的会话进程照旧用它手里的那一份）。
//! - 写入是原子的：先写同一目录下的临时文件、刷到磁盘，再改名覆盖。
//! - **文件和目录的权限由调用方保证**（Windows 上放在只许系统和管理员改的目录里）。谁能改这个文件，
//!   谁就能让任意主控端不输密码连进来。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use airhand_link::secure::{hex, unhex32};
use serde::{Deserialize, Serialize};

/// 文件格式的名字和版本
pub const FORMAT: &str = "evershell-hp-paired";
pub const FORMAT_VERSION: u32 = 1;
/// 默认最多记多少台主控端。一个人的几台设备用不完；满了不挤掉旧的，新的登记失败（撤销不用的再登记）
pub const DEFAULT_LIMIT: usize = 32;
/// 文件最多读多少字节（32 条远小于它）
const MAX_FILE: u64 = 1024 * 1024;
/// 账户名、SID 的上限（字符）
const MAX_ACCOUNT: usize = 256;

/// 一台已配对的主控端
#[derive(Clone, PartialEq, Eq)]
pub struct PairedEntry {
    /// 主控端的 airhand 公钥
    pub key: [u8; 32],
    /// 主控端报的设备名（登记协议里已经检查过：1～64 个字符，没有控制字符）
    pub device: String,
    /// 登记时用的 Windows 账户（「域\用户名」）
    pub account: String,
    pub sid: Option<String>,
    /// 登记的时间（Unix 秒）
    pub enrolled_at: u64,
}

impl std::fmt::Debug for PairedEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairedEntry")
            .field("key", &hex(&self.key))
            .field("device", &self.device)
            .field("account", &self.account)
            .field("enrolled_at", &self.enrolled_at)
            .finish_non_exhaustive()
    }
}

impl PairedEntry {
    /// 登记成功的主控端，时间取现在
    pub fn from_enrolled(c: &hp_enroll::EnrolledClient) -> Self {
        Self {
            key: c.client_key,
            device: c.device_name.clone(),
            account: c.account.name.clone(),
            sid: c.account.sid.clone(),
            enrolled_at: now(),
        }
    }

    fn check(&self) -> Result<(), StoreError> {
        let n = self.device.chars().count();
        let bad_text = |s: &str| s.chars().count() > MAX_ACCOUNT || s.chars().any(char::is_control);
        if self.key == [0; 32]
            || n == 0
            || n > hp_enroll::MAX_DEVICE_NAME
            || self.device.chars().any(char::is_control)
            || bad_text(&self.account)
            || self.sid.as_deref().is_some_and(bad_text)
        {
            return Err(StoreError::Format("条目不合规".into()));
        }
        Ok(())
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// 已经记满了（[`PairedStore::limit`]）
    #[error("已配对的主控端已达上限（{0} 台）")]
    Full(usize),
    /// 文件格式不对、版本不认识
    #[error("已配对列表格式不正确：{0}")]
    Format(String),
    #[error("读写已配对列表失败：{0}")]
    Io(#[from] std::io::Error),
}

/// 已配对列表。方法是同步的、要快（[`PairedStore::contains`] 在每次端到端握手里调用）
pub trait PairedStore: Send + Sync + 'static {
    fn list(&self) -> Vec<PairedEntry>;
    fn contains(&self, key: &[u8; 32]) -> bool;
    /// 加一条；同一把公钥已经在了就换成新的（重新登记），不算新增。满了返回 [`StoreError::Full`]
    fn add(&self, entry: PairedEntry) -> Result<(), StoreError>;
    /// 删掉一条，返回原来有没有
    fn remove(&self, key: &[u8; 32]) -> Result<bool, StoreError>;
    /// 最多记多少条
    fn limit(&self) -> usize;
}

/// 在内存里加、删（两种实现共用）
fn add_to(list: &mut Vec<PairedEntry>, entry: PairedEntry, limit: usize) -> Result<(), StoreError> {
    entry.check()?;
    if let Some(e) = list.iter_mut().find(|e| e.key == entry.key) {
        *e = entry;
        return Ok(());
    }
    if list.len() >= limit {
        return Err(StoreError::Full(limit));
    }
    list.push(entry);
    Ok(())
}

/// 只在内存里（测试用）
pub struct MemoryPairedStore {
    list: Mutex<Vec<PairedEntry>>,
    limit: usize,
}

impl MemoryPairedStore {
    pub fn new(limit: usize) -> Self {
        Self {
            list: Mutex::new(Vec::new()),
            limit,
        }
    }
}

impl Default for MemoryPairedStore {
    fn default() -> Self {
        Self::new(DEFAULT_LIMIT)
    }
}

impl PairedStore for MemoryPairedStore {
    fn list(&self) -> Vec<PairedEntry> {
        self.list.lock().unwrap().clone()
    }
    fn contains(&self, key: &[u8; 32]) -> bool {
        self.list.lock().unwrap().iter().any(|e| e.key == *key)
    }
    fn add(&self, entry: PairedEntry) -> Result<(), StoreError> {
        add_to(&mut self.list.lock().unwrap(), entry, self.limit)
    }
    fn remove(&self, key: &[u8; 32]) -> Result<bool, StoreError> {
        let mut l = self.list.lock().unwrap();
        let before = l.len();
        l.retain(|e| e.key != *key);
        Ok(l.len() != before)
    }
    fn limit(&self) -> usize {
        self.limit
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileDoc {
    format: String,
    version: u32,
    controllers: Vec<FileEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileEntry {
    key: String,
    device: String,
    account: String,
    sid: Option<String>,
    enrolled_at: u64,
}

/// 存在一个 JSON 文件里（格式见模块说明）。内容在内存里有一份，改动先写文件、写成功了才改内存
pub struct FilePairedStore {
    path: PathBuf,
    list: Mutex<Vec<PairedEntry>>,
    limit: usize,
}

impl FilePairedStore {
    /// 打开（文件不存在就是空的，第一次加的时候才创建）。格式不对时报错，不覆盖
    pub fn open(path: impl Into<PathBuf>, limit: usize) -> Result<Self, StoreError> {
        let path = path.into();
        let list = match fs::File::open(&path) {
            Ok(f) => {
                use std::io::Read;
                let mut buf = Vec::new();
                f.take(MAX_FILE + 1).read_to_end(&mut buf)?;
                if buf.len() as u64 > MAX_FILE {
                    return Err(StoreError::Format("文件过大".into()));
                }
                parse(&buf)?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            list: Mutex::new(list),
            limit,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 在 `list` 的副本上改，写成功了再换进去
    fn update(
        &self,
        f: impl FnOnce(&mut Vec<PairedEntry>) -> Result<bool, StoreError>,
    ) -> Result<bool, StoreError> {
        let mut cur = self.list.lock().unwrap();
        let mut next = cur.clone();
        let changed = f(&mut next)?;
        if changed {
            write_atomic(&self.path, &serialize(&next)?)?;
            *cur = next;
        }
        Ok(changed)
    }
}

impl PairedStore for FilePairedStore {
    fn list(&self) -> Vec<PairedEntry> {
        self.list.lock().unwrap().clone()
    }
    fn contains(&self, key: &[u8; 32]) -> bool {
        self.list.lock().unwrap().iter().any(|e| e.key == *key)
    }
    fn add(&self, entry: PairedEntry) -> Result<(), StoreError> {
        let limit = self.limit;
        self.update(|l| add_to(l, entry, limit).map(|()| true))
            .map(|_| ())
    }
    fn remove(&self, key: &[u8; 32]) -> Result<bool, StoreError> {
        self.update(|l| {
            let before = l.len();
            l.retain(|e| e.key != *key);
            Ok(l.len() != before)
        })
    }
    fn limit(&self) -> usize {
        self.limit
    }
}

fn parse(buf: &[u8]) -> Result<Vec<PairedEntry>, StoreError> {
    let doc: FileDoc = serde_json::from_slice(buf)
        .map_err(|e| StoreError::Format(format!("不是预期的 JSON：{e}")))?;
    if doc.format != FORMAT {
        return Err(StoreError::Format("不是已配对列表文件".into()));
    }
    if doc.version != FORMAT_VERSION {
        return Err(StoreError::Format(format!(
            "版本 {} 不认识（本程序是 {FORMAT_VERSION}）",
            doc.version
        )));
    }
    let mut out: Vec<PairedEntry> = Vec::with_capacity(doc.controllers.len());
    for e in doc.controllers {
        let key = (e.key.len() == 64 && e.key.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| unhex32(&e.key))
            .flatten()
            .ok_or_else(|| StoreError::Format("公钥不是 64 位十六进制".into()))?;
        let entry = PairedEntry {
            key,
            device: e.device,
            account: e.account,
            sid: e.sid,
            enrolled_at: e.enrolled_at,
        };
        entry.check()?;
        if out.iter().any(|o| o.key == key) {
            return Err(StoreError::Format("同一把公钥出现了两次".into()));
        }
        out.push(entry);
    }
    Ok(out)
}

fn serialize(list: &[PairedEntry]) -> Result<Vec<u8>, StoreError> {
    let doc = FileDoc {
        format: FORMAT.into(),
        version: FORMAT_VERSION,
        controllers: list
            .iter()
            .map(|e| FileEntry {
                key: hex(&e.key),
                device: e.device.clone(),
                account: e.account.clone(),
                sid: e.sid.clone(),
                enrolled_at: e.enrolled_at,
            })
            .collect(),
    };
    serde_json::to_vec_pretty(&doc).map_err(|e| StoreError::Format(e.to_string()))
}

/// 原子写入：同一目录下的临时文件（名字带随机数，新建、不跟随已有文件）→ 刷盘 → 改名覆盖 → 刷目录（Unix）
pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = match path.parent() {
        Some(d) if !d.as_os_str().is_empty() => d,
        _ => Path::new("."),
    };
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("路径没有文件名"))?
        .to_string_lossy();
    let mut r = [0u8; 8];
    getrandom::fill(&mut r).map_err(|e| std::io::Error::other(e.to_string()))?;
    let tmp = dir.join(format!(".{name}.{}.tmp", hex(&r)));
    let result = (|| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        #[cfg(unix)]
        if let Ok(d) = fs::File::open(dir) {
            let _ = d.sync_all();
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(k: u8) -> PairedEntry {
        PairedEntry {
            key: [k; 32],
            device: format!("测试设备 {k}"),
            account: "TESTPC\\tester".into(),
            sid: Some("S-1-5-21-0-0-0-1001".into()),
            enrolled_at: 1_700_000_000,
        }
    }

    fn exercise(s: &dyn PairedStore) {
        assert!(s.list().is_empty());
        s.add(entry(1)).unwrap();
        s.add(entry(2)).unwrap();
        assert!(s.contains(&[1; 32]) && s.contains(&[2; 32]) && !s.contains(&[3; 32]));
        // 同一把公钥重新登记：替换，不新增
        let mut again = entry(1);
        again.device = "改了名字".into();
        s.add(again.clone()).unwrap();
        assert_eq!(s.list().len(), 2);
        assert!(s.list().contains(&again));
        // 满了
        s.add(entry(3)).unwrap();
        assert!(matches!(s.add(entry(4)), Err(StoreError::Full(3))));
        assert!(s.remove(&[2; 32]).unwrap());
        assert!(!s.remove(&[2; 32]).unwrap());
        assert!(!s.contains(&[2; 32]));
        s.add(entry(4)).unwrap();
        // 不合规的条目不收
        let mut bad = entry(5);
        bad.device = "带\n换行".into();
        assert!(s.add(bad).is_err());
        let mut zero = entry(6);
        zero.key = [0; 32];
        assert!(s.add(zero).is_err());
    }

    #[test]
    fn memory_store_behaves() {
        exercise(&MemoryPairedStore::new(3));
    }

    #[test]
    fn file_store_behaves_and_survives_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("paired.json");
        let s = FilePairedStore::open(&path, 3).unwrap();
        exercise(&s);
        let want = s.list();
        let reopened = FilePairedStore::open(&path, 3).unwrap();
        assert_eq!(reopened.list(), want);
        // 没留下临时文件
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["paired.json".to_string()]);
        // 格式长这样
        let doc: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["format"], FORMAT);
        assert_eq!(doc["version"], FORMAT_VERSION);
        assert_eq!(doc["controllers"][0]["key"], hex(&[1; 32]));
    }

    #[test]
    fn bad_files_are_refused_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("paired.json");
        let good = serialize(&[entry(1)]).unwrap();
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("不是 JSON", b"garbage".to_vec()),
            (
                "新版本",
                String::from_utf8(good.clone())
                    .unwrap()
                    .replace("\"version\": 1", "\"version\": 2")
                    .into_bytes(),
            ),
            (
                "别的格式",
                String::from_utf8(good.clone())
                    .unwrap()
                    .replace(FORMAT, "something-else")
                    .into_bytes(),
            ),
            (
                "多了字段",
                String::from_utf8(good.clone())
                    .unwrap()
                    .replace("\"enrolled_at\"", "\"admin\": true, \"enrolled_at\"")
                    .into_bytes(),
            ),
            (
                "公钥不对",
                String::from_utf8(good.clone())
                    .unwrap()
                    .replace(&hex(&[1; 32]), "zz")
                    .into_bytes(),
            ),
        ];
        for (what, bytes) in cases {
            fs::write(&path, &bytes).unwrap();
            assert!(
                matches!(FilePairedStore::open(&path, 3), Err(StoreError::Format(_))),
                "{what}"
            );
            assert_eq!(fs::read(&path).unwrap(), bytes, "{what}：文件被改了");
        }
        // 同一把公钥两次
        let mut dup = serde_json::from_slice::<serde_json::Value>(&good).unwrap();
        let e = dup["controllers"][0].clone();
        dup["controllers"].as_array_mut().unwrap().push(e);
        fs::write(&path, serde_json::to_vec(&dup).unwrap()).unwrap();
        assert!(FilePairedStore::open(&path, 3).is_err());
        // 文件不存在：空的
        let missing = FilePairedStore::open(dir.path().join("none.json"), 3).unwrap();
        assert!(missing.list().is_empty());
    }

    #[test]
    fn debug_does_not_dump_sid() {
        let s = format!("{:?}", entry(1));
        assert!(!s.contains("S-1-5"), "{s}");
    }
}
