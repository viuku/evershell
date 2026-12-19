//! 完整备份文件：连接、私钥库、快捷命令等全部数据连同密码和私钥，用口令加密成一个文件。
//! 规格见 docs/specs/backup.md「文件格式」「口令怎么变成钥匙、怎么加密」「导入的文件当不可信输入」。
//!
//! - 口令 → Argon2id（参数和盐写在文件外层）→ 32 字节根钥匙 → HKDF-SHA256（info `evershell/backup/v1/file`）→ 文件钥匙。
//! - 明文整个用 XChaCha20-Poly1305 加密，附加数据绑定外层的导出时间、派生参数和盐，外层任何一项被改都解不开。
//! - 导入的文件当不可信输入：先查大小、外层结构、版本、派生参数，都通过了才开始派生（参数范围和云同步共用
//!   [`KdfParams::validate`]）；解开以后再查明文的结构和机密条目编号，有一条不合规就整个拒绝。
//!
//! 只做内存里的计算，能编成 WASM。机密原文不经过前端：桌面端由 Rust 从保险箱取出、写回保险箱
//! （apps/desktop/src-tauri/src/backup.rs），网页端的备份里没有机密，导入桌面端的备份时也只取编号（[`open_ids`]）。
//!
//! 已知残留：[`open`] 用 serde_json 解析明文，带转义的字符串（私钥一定有 `\n`）会先解码到 serde_json 内部的
//! 临时缓冲区，再复制进 `Zeroizing<String>`；这个缓冲区解析完直接释放、不清零，机密的一份副本会留在
//! 已释放的内存里，直到被别的分配覆盖。只影响桌面端（本机进程内存，保险箱解开时机密本来也在内存里）；
//! 网页端改用 [`open_ids`]，不解码机密的值，没有这份副本。要彻底去掉，得自己写把 JSON 字符串直接解码进
//! `Zeroizing` 缓冲区的解析，或者在新版本格式里把机密换成不需要转义的编码（如 base64）。
//! 口令的 Unicode 规范化（NFC）由前端做，这里按收到的字节算。

use std::collections::BTreeMap;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chacha20poly1305::XNonce;
use chacha20poly1305::aead::{Aead, Payload};
use hkdf::Hkdf;
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::sync::KdfParams;
use crate::{KEY_LEN, NONCE_LEN, TAG_LEN};

/// 外层的格式名
pub const FORMAT: &str = "evershell-backup";
/// 外层格式版本：只在加密方式或外层结构变化时升。每个版本在 tests/fixtures 留一份样例
pub const VERSION: u32 = 1;
/// 文件大小上限（字节），和前端 core/backup 的 `MAX_BACKUP_BYTES` 一致
pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
/// 单条机密的上限（字节）
pub const MAX_SECRET_BYTES: usize = 1024 * 1024;
/// 口令至少多少个字符（按 Unicode 码点数），和前端的 `MIN_PASSPHRASE_CHARS` 一致
pub const MIN_PASSPHRASE_CHARS: usize = 12;

const CIPHER: &str = "xchacha20poly1305";
/// 自己生成的盐 16 字节；导入时收 16～64 字节，和云同步一样
const SALT_LEN: usize = 16;
const SALT_MAX_LEN: usize = 64;
const INFO_FILE: &[u8] = b"evershell/backup/v1/file";
const AAD_PREFIX: &[u8] = b"evershell-backup/v1";
/// 导出时间是 ISO 8601（`2026-12-09T08:30:00.000Z`），只收这几种字符，长度也有限
const CREATED_AT_MAX_LEN: usize = 40;
/// 「EverShell 0.1.0」这类，只用于显示
const APP_MAX_LEN: usize = 200;

/// 机密条目编号：`<服务器或私钥 id>.<种类>`，id 是 `newId` 产生的那类字符。
/// stream 是远程桌面连接的高性能模式凭据（2026-12-18 加，界面那边是 core/backup/parse.ts 的 SECRET_ENTRY）
const SECRET_KINDS: [&str; 4] = ["password", "privateKey", "passphrase", "stream"];
const OWNER_MAX_LEN: usize = 64;
/// 服务器指纹和云同步自己的条目不能经备份写进保险箱
const KNOWN_HOSTS: &str = "known_hosts";
const SYNC_PREFIX: &str = "sync.";

/// 报错文案直接给用户看（全局产品文案标准）。不带机密：明文解析失败时不转述 serde 的报错，那里面会引用原文
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("无法识别该备份文件：{0}")]
    Format(String),
    #[error("该备份由更新版本的 EverShell 创建，请升级后再导入")]
    UnsupportedVersion(u32),
    /// 口令错和文件被改过分不出来（认证失败是同一个结果）
    #[error("口令不正确，或文件已损坏")]
    WrongPassphrase,
    #[error("口令至少需要 12 个字符")]
    WeakPassphrase,
    #[error("备份文件过大（超过 64 MB）")]
    TooLarge,
    #[error("备份文件的加密参数不受支持：{0}")]
    Kdf(String),
    #[error("系统随机数生成器不可用：{0}")]
    Random(String),
}

pub type Result<T> = std::result::Result<T, Error>;

/// 要加密进备份的内容。不派生 Debug：里面有机密原文
pub struct Contents {
    /// 导出它的软件和版本，如「EverShell 0.1.0」
    pub app: String,
    /// data 对象的 JSON 原文（各项就是本机存储的格式），原样放进明文
    pub data: String,
    /// 保险箱条目编号 → 原文。编号必须过 [`is_secret_entry_id`]
    pub secrets: BTreeMap<String, Zeroizing<String>>,
}

/// 解开的备份，只有机密条目的编号、没有原文，见 [`open_ids`]
pub struct OpenedIds {
    pub created_at: String,
    pub app: String,
    pub data: String,
    /// 编号都已经过 [`is_secret_entry_id`]，按字典序
    pub secret_ids: Vec<String>,
}

/// 解开的备份。不派生 Debug：里面有机密原文
pub struct Opened {
    /// 外层明文里的导出时间
    pub created_at: String,
    pub app: String,
    /// data 对象的 JSON 原文，由前端 core/backup 解析、清理
    pub data: String,
    /// 编号都已经过 [`is_secret_entry_id`]，每条不超过 [`MAX_SECRET_BYTES`]
    pub secrets: BTreeMap<String, Zeroizing<String>>,
}

/// 备份里能带的保险箱条目：`^[A-Za-z0-9_-]{1,64}\.(password|privateKey|passphrase|stream)$`，
/// 并且不是 `known_hosts`、不以 `sync.` 开头（`sync.password` 符合上面的样子，要单独排除）。
/// 恶意备份借机改写同步令牌、服务器指纹这类条目，在这一步就挡掉
pub fn is_secret_entry_id(id: &str) -> bool {
    if id == KNOWN_HOSTS || id.starts_with(SYNC_PREFIX) {
        return false;
    }
    let Some((owner, kind)) = id.split_once('.') else {
        return false;
    };
    (1..=OWNER_MAX_LEN).contains(&owner.len())
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && SECRET_KINDS.contains(&kind)
}

/// 加密备份：默认派生参数、新的盐和 nonce，返回文件内容（UTF-8 的 JSON 文本）。
/// 同一个口令导出两次，文件也完全不同
pub fn seal(passphrase: &str, created_at: &str, contents: &Contents) -> Result<String> {
    seal_inner(passphrase, created_at, contents, &KdfParams::default())
}

/// 解密备份文件。先查大小、外层结构、版本、派生参数，都通过了才开始派生；
/// 解开后明文里的 data 必须是 JSON 对象，机密编号必须全部合规
pub fn open(passphrase: &str, file: &str) -> Result<Opened> {
    let (created_at, plain) = decrypt(passphrase, file, true)?;
    parse_plain(created_at, &plain)
}

/// 和 [`open`] 一样解密、检查，但机密只取编号，值不解码（只查是不是字符串，不查长度：用不到它）。
/// 给用不到机密原文的网页端：值不解码，serde_json 就不会把它复制进不清零的临时缓冲区（见文件开头的已知残留）
pub fn open_ids(passphrase: &str, file: &str) -> Result<OpenedIds> {
    let (created_at, plain) = decrypt(passphrase, file, true)?;
    parse_plain_ids(created_at, &plain)
}

/// 测试用小参数验算法（低于下限，调试版里也很快）。正式路径一律经 [`seal`]
#[cfg(test)]
fn seal_with(passphrase: &str, created_at: &str, contents: &Contents, params: &KdfParams) -> Result<String> {
    seal_inner(passphrase, created_at, contents, params)
}

/// 不查派生参数范围的解密，只给测试解开小参数的文件。正式路径一律经 [`open`]
#[cfg(test)]
fn open_unchecked(passphrase: &str, file: &str) -> Result<Opened> {
    let (created_at, plain) = decrypt(passphrase, file, false)?;
    parse_plain(created_at, &plain)
}

#[cfg(test)]
fn open_ids_unchecked(passphrase: &str, file: &str) -> Result<OpenedIds> {
    let (created_at, plain) = decrypt(passphrase, file, false)?;
    parse_plain_ids(created_at, &plain)
}

fn seal_inner(passphrase: &str, created_at: &str, contents: &Contents, params: &KdfParams) -> Result<String> {
    if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(Error::WeakPassphrase);
    }
    check_created_at(created_at)?;
    check_app(&contents.app)?;
    let data: &RawValue = serde_json::from_str(&contents.data).map_err(|_| not_object())?;
    if !data.get().starts_with('{') {
        return Err(not_object());
    }
    check_secrets(&contents.secrets)?;
    let plain = plaintext(&contents.app, data, &contents.secrets);
    // 密文是 base64（长 4/3），外层再加几百字节。超了导出也导不回来，不如现在就说
    if (plain.len() + TAG_LEN).div_ceil(3) * 4 + 1024 > MAX_FILE_BYTES {
        return Err(Error::TooLarge);
    }
    encrypt(passphrase, created_at, &plain, params)
}

/// 明文：`{"app":…,"data":…,"secrets":{…}}`。一次分配够：Vec 扩容时旧的那块内存不会清零，机密原文会留在里面。
/// 字符串转义最多变成 6 倍长（控制字符写成 `\u001f`）
fn plaintext(app: &str, data: &RawValue, secrets: &BTreeMap<String, Zeroizing<String>>) -> Zeroizing<Vec<u8>> {
    let capacity = 64
        + app.len() * 6
        + data.get().len()
        + secrets.iter().map(|(id, value)| id.len() + value.len() * 6 + 8).sum::<usize>();
    let mut out = Zeroizing::new(Vec::with_capacity(capacity));
    let plain = PlainOut {
        app,
        data,
        secrets: SecretsOut(secrets),
    };
    serde_json::to_writer(&mut *out, &plain).expect("写进内存、键都是字符串，不会失败");
    out
}

/// 新盐、新 nonce，派生文件钥匙，加密，拼出外层
fn encrypt(passphrase: &str, created_at: &str, plain: &[u8], params: &KdfParams) -> Result<String> {
    let mut salt = [0u8; SALT_LEN];
    crate::random(&mut salt).map_err(random_error)?;
    let mut nonce = [0u8; NONCE_LEN];
    crate::random(&mut nonce).map_err(random_error)?;
    let key = file_key(passphrase, &salt, params)?;
    let aad = aad(created_at, params, &salt);
    let sealed = crate::cipher(&key)
        .encrypt(&XNonce::from(nonce), Payload { msg: plain, aad: &aad })
        .expect("明文长度远小于算法上限");
    let outer = OuterOut {
        format: FORMAT,
        version: VERSION,
        created_at,
        kdf: KdfOut {
            alg: &params.alg,
            m_kib: params.m_kib,
            t: params.t,
            p: params.p,
            salt: B64.encode(salt),
        },
        cipher: CIPHER,
        nonce: B64.encode(nonce),
        data: B64.encode(&sealed),
    };
    Ok(serde_json::to_string_pretty(&outer).expect("字段都是字符串和数字，序列化不会失败"))
}

/// 查外层、派生、解密，返回导出时间和明文
fn decrypt(passphrase: &str, file: &str, check_params: bool) -> Result<(String, Zeroizing<Vec<u8>>)> {
    let header = parse_header(file)?;
    if check_params {
        header.params.validate().map_err(kdf_error)?;
    }
    // 不可能解得开，不用白算一遍
    if passphrase.is_empty() {
        return Err(Error::WrongPassphrase);
    }
    let key = file_key(passphrase, &header.salt, &header.params)?;
    let aad = aad(&header.created_at, &header.params, &header.salt);
    let plain = crate::cipher(&key)
        .decrypt(&XNonce::from(header.nonce), Payload { msg: &header.sealed, aad: &aad })
        .map(Zeroizing::new)
        .map_err(|_| Error::WrongPassphrase)?;
    Ok((header.created_at, plain))
}

/// 外层里解密要用的东西，都已经查过格式
struct Header {
    created_at: String,
    params: KdfParams,
    salt: Vec<u8>,
    nonce: [u8; NONCE_LEN],
    /// 密文 ‖ 16 字节认证标签
    sealed: Vec<u8>,
}

fn parse_header(file: &str) -> Result<Header> {
    if file.len() > MAX_FILE_BYTES {
        return Err(Error::TooLarge);
    }
    let value: Value = serde_json::from_str(file).map_err(|_| format_error("文件内容不是 JSON"))?;
    let outer = value.as_object().ok_or_else(|| format_error("文件内容不是 JSON 对象"))?;
    if outer.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(format_error("不是 EverShell 完整备份文件"));
    }
    // 先看版本：新版本的外层结构可能不一样，要报“请升级”而不是“格式不对”
    let version = number(outer, "version")?;
    if version > u64::from(VERSION) {
        return Err(Error::UnsupportedVersion(u32::try_from(version).unwrap_or(u32::MAX)));
    }
    if version != u64::from(VERSION) {
        return Err(format_error(format!("无法识别的格式版本 {version}")));
    }
    let created_at = text(outer, "createdAt")?;
    check_created_at(created_at)?;

    let kdf = outer
        .get("kdf")
        .ok_or_else(|| missing("kdf"))?
        .as_object()
        .ok_or_else(|| malformed("kdf"))?;
    // 超出 u32 的按最大值算，交给 validate 报“超出范围”
    let param = |key: &str| number(kdf, key).map(|n| u32::try_from(n).unwrap_or(u32::MAX));
    let params = KdfParams {
        alg: text(kdf, "alg")?.to_owned(),
        m_kib: param("mKib")?,
        t: param("t")?,
        p: param("p")?,
    };
    let salt = B64.decode(text(kdf, "salt")?).map_err(|_| malformed("salt"))?;
    if !(SALT_LEN..=SALT_MAX_LEN).contains(&salt.len()) {
        return Err(Error::Kdf(format!("盐的长度须在 {SALT_LEN}～{SALT_MAX_LEN} 字节之间")));
    }

    if text(outer, "cipher")? != CIPHER {
        return Err(format_error("不支持的加密算法"));
    }
    let nonce = B64
        .decode(text(outer, "nonce")?)
        .ok()
        .and_then(|bytes| <[u8; NONCE_LEN]>::try_from(bytes).ok())
        .ok_or_else(|| malformed("nonce"))?;
    let sealed = B64.decode(text(outer, "data")?).map_err(|_| malformed("data"))?;
    if sealed.len() < TAG_LEN {
        return Err(malformed("data"));
    }
    Ok(Header {
        created_at: created_at.to_owned(),
        params,
        salt,
        nonce,
        sealed,
    })
}

fn parse_plain(created_at: String, plain: &[u8]) -> Result<Opened> {
    let parsed: PlainIn = parse_json(plain)?;
    check_app(&parsed.app)?;
    if !parsed.data.get().starts_with('{') {
        return Err(not_object());
    }
    let secrets: BTreeMap<String, Zeroizing<String>> = parsed.secrets.into_iter().map(|(id, s)| (id, s.0)).collect();
    check_secrets(&secrets)?;
    Ok(Opened {
        created_at,
        app: parsed.app,
        data: parsed.data.get().to_owned(),
        secrets,
    })
}

fn parse_plain_ids(created_at: String, plain: &[u8]) -> Result<OpenedIds> {
    let parsed: PlainIdsIn = parse_json(plain)?;
    check_app(&parsed.app)?;
    if !parsed.data.get().starts_with('{') {
        return Err(not_object());
    }
    // 和 open 一样：值不是字符串算结构不对
    if !parsed.secrets.values().all(|raw| raw.get().starts_with('"')) {
        return Err(format_error("备份内容的结构不正确"));
    }
    if !parsed.secrets.keys().all(|id| is_secret_entry_id(id)) {
        return Err(format_error("含有无效的条目编号"));
    }
    Ok(OpenedIds {
        created_at,
        app: parsed.app,
        data: parsed.data.get().to_owned(),
        secret_ids: parsed.secrets.into_keys().collect(),
    })
}

fn parse_json<'a, T: Deserialize<'a>>(plain: &'a [u8]) -> Result<T> {
    let text = std::str::from_utf8(plain).map_err(|_| format_error("备份内容不是 UTF-8 文本"))?;
    // serde 的报错会引用出错处的原文（可能就是机密），不往外传
    serde_json::from_str(text).map_err(|_| format_error("备份内容的结构不正确"))
}

/// 口令 → Argon2id → 根钥匙 → HKDF-SHA256 → 文件钥匙。参数范围由调用方先查
fn file_key(passphrase: &str, salt: &[u8], params: &KdfParams) -> Result<Zeroizing<[u8; KEY_LEN]>> {
    let argon_params =
        Params::new(params.m_kib, params.t, params.p, Some(KEY_LEN)).map_err(|e| Error::Kdf(e.to_string()))?;
    let mut root = Zeroizing::new([0u8; KEY_LEN]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut root[..])
        .map_err(|e| Error::Kdf(e.to_string()))?;
    // 根钥匙已经是 32 字节的均匀随机数，HKDF 的盐可以省掉（RFC 5869 第 3.1 节）
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    Hkdf::<Sha256>::new(None, &root[..])
        .expand(INFO_FILE, &mut key[..])
        .expect("32 字节远小于 HKDF 的输出上限");
    Ok(key)
}

/// `evershell-backup/v1\0<createdAt>\0argon2id\0<mKib>\0<t>\0<p>\0<盐的原始字节>`。
/// 导出时间不含 `\0`（[`check_created_at`]），算法名固定、参数是十进制数，盐在最后，拼法没有歧义
fn aad(created_at: &str, params: &KdfParams, salt: &[u8]) -> Vec<u8> {
    let numbers = [params.m_kib, params.t, params.p].map(|n| n.to_string());
    let parts: [&[u8]; 6] = [
        created_at.as_bytes(),
        params.alg.as_bytes(),
        numbers[0].as_bytes(),
        numbers[1].as_bytes(),
        numbers[2].as_bytes(),
        salt,
    ];
    let mut aad = AAD_PREFIX.to_vec();
    for part in parts {
        aad.push(0);
        aad.extend_from_slice(part);
    }
    aad
}

fn check_created_at(created_at: &str) -> Result<()> {
    let ok = (1..=CREATED_AT_MAX_LEN).contains(&created_at.len())
        && created_at.bytes().all(|b| b.is_ascii_alphanumeric() || b"-:.+".contains(&b));
    if ok { Ok(()) } else { Err(malformed("createdAt")) }
}

fn check_app(app: &str) -> Result<()> {
    if app.len() > APP_MAX_LEN || app.chars().any(char::is_control) {
        return Err(malformed("app"));
    }
    Ok(())
}

fn check_secrets(secrets: &BTreeMap<String, Zeroizing<String>>) -> Result<()> {
    if !secrets.keys().all(|id| is_secret_entry_id(id)) {
        return Err(format_error("含有无效的条目编号"));
    }
    if secrets.values().any(|value| value.len() > MAX_SECRET_BYTES) {
        return Err(format_error("单条机密超过 1 MB"));
    }
    Ok(())
}

fn text<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    obj.get(key).ok_or_else(|| missing(key))?.as_str().ok_or_else(|| malformed(key))
}

fn number(obj: &Map<String, Value>, key: &str) -> Result<u64> {
    obj.get(key).ok_or_else(|| missing(key))?.as_u64().ok_or_else(|| malformed(key))
}

fn format_error(reason: impl Into<String>) -> Error {
    Error::Format(reason.into())
}

fn missing(key: &str) -> Error {
    format_error(format!("缺少字段 {key}"))
}

fn malformed(key: &str) -> Error {
    format_error(format!("字段 {key} 格式不正确"))
}

fn not_object() -> Error {
    format_error("备份数据不是 JSON 对象")
}

fn kdf_error(e: crate::sync::Error) -> Error {
    match e {
        crate::sync::Error::UnsupportedKdf(reason) => Error::Kdf(reason),
        other => Error::Kdf(other.to_string()),
    }
}

fn random_error(e: crate::Error) -> Error {
    match e {
        crate::Error::Random(msg) => Error::Random(msg),
        other => Error::Random(other.to_string()),
    }
}

#[derive(Serialize)]
struct OuterOut<'a> {
    format: &'a str,
    version: u32,
    #[serde(rename = "createdAt")]
    created_at: &'a str,
    kdf: KdfOut<'a>,
    cipher: &'a str,
    nonce: String,
    data: String,
}

/// 字段名和 [`KdfParams`] 的 JSON 一样，另加盐
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KdfOut<'a> {
    alg: &'a str,
    m_kib: u32,
    t: u32,
    p: u32,
    salt: String,
}

#[derive(Serialize)]
struct PlainOut<'a> {
    app: &'a str,
    data: &'a RawValue,
    secrets: SecretsOut<'a>,
}

struct SecretsOut<'a>(&'a BTreeMap<String, Zeroizing<String>>);

impl Serialize for SecretsOut<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (id, value) in self.0 {
            map.serialize_entry(id, value.as_str())?;
        }
        map.end()
    }
}

/// 不认识的字段忽略：以后加的项，这个版本照样能导回
#[derive(Deserialize)]
struct PlainIn<'a> {
    app: String,
    #[serde(borrow)]
    data: &'a RawValue,
    #[serde(default)]
    secrets: BTreeMap<String, SecretText>,
}

/// [`open_ids`] 用：机密的值原样借用明文里的那一段（serde_json 只跳过、不解码转义），不复制
#[derive(Deserialize)]
struct PlainIdsIn<'a> {
    app: String,
    #[serde(borrow)]
    data: &'a RawValue,
    #[serde(default, borrow)]
    secrets: BTreeMap<String, &'a RawValue>,
}

/// 读出来就包进 Zeroizing：解析到一半失败时，已经读出的那几条也会清零
struct SecretText(Zeroizing<String>);

impl<'de> Deserialize<'de> for SecretText {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        String::deserialize(deserializer).map(|s| Self(Zeroizing::new(s)))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 测试用的小参数（8 MiB、1 轮），低于下限，只能走 seal_with / open_unchecked
    fn small() -> KdfParams {
        KdfParams {
            m_kib: 8 * 1024,
            t: 1,
            ..KdfParams::default()
        }
    }

    /// 13 个字符，含中文
    const PASS: &str = "周三下午去海边喝咖啡 ok";
    const CREATED: &str = "2026-12-09T08:30:00.000Z";
    const DATA: &str = r#"{"hosts":{"version":1,"folders":[],"servers":[{"id":"srv_a1","name":"生产"}]},"knownHosts":"web.example ssh-ed25519 AAAA\n"}"#;
    const PRIVATE_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZS1rZXk=\n-----END OPENSSH PRIVATE KEY-----\n";

    fn secrets(pairs: &[(&str, &str)]) -> BTreeMap<String, Zeroizing<String>> {
        pairs
            .iter()
            .map(|(id, value)| ((*id).to_owned(), Zeroizing::new((*value).to_owned())))
            .collect()
    }

    fn contents() -> Contents {
        Contents {
            app: "EverShell 0.1.0".into(),
            data: DATA.into(),
            secrets: secrets(&[("srv_a1.password", "s3cret 密码"), ("key_b2.privateKey", PRIVATE_KEY)]),
        }
    }

    fn plain(secrets: &BTreeMap<String, Zeroizing<String>>) -> BTreeMap<String, String> {
        secrets.iter().map(|(id, value)| (id.clone(), value.to_string())).collect()
    }

    fn sealed() -> String {
        seal_with(PASS, CREATED, &contents(), &small()).unwrap()
    }

    /// 改外层后重新拼回文件
    fn edit(file: &str, change: impl FnOnce(&mut Map<String, Value>)) -> String {
        let mut value: Value = serde_json::from_str(file).unwrap();
        change(value.as_object_mut().unwrap());
        serde_json::to_string(&value).unwrap()
    }

    /// 把外层某个 base64 字段解码、改一个字节、再编码回去
    fn flip(value: &mut Value, at: impl Fn(usize) -> usize) {
        let mut bytes = B64.decode(value.as_str().unwrap()).unwrap();
        let i = at(bytes.len());
        bytes[i] ^= 1;
        *value = B64.encode(bytes).into();
    }

    /// 直接加密一段任意明文，造出外层正常、里面不对的文件
    fn craft(plain: &[u8]) -> String {
        encrypt(PASS, CREATED, plain, &small()).unwrap()
    }

    #[test]
    fn roundtrip_with_secrets() {
        let file = sealed();
        let opened = open_unchecked(PASS, &file).unwrap();
        assert_eq!(opened.created_at, CREATED);
        assert_eq!(opened.app, "EverShell 0.1.0");
        assert_eq!(opened.data, DATA, "data 原样进出");
        assert_eq!(plain(&opened.secrets), plain(&contents().secrets));

        // 外层只有格式名、版本、时间、参数是明文
        for needle in ["s3cret", "srv_a1", "生产", "BEGIN", "EverShell 0.1", "web.example"] {
            assert!(!file.contains(needle), "{needle}");
        }
    }

    #[test]
    fn open_ids_matches_open_without_values() {
        // 值里有转义（换行、引号、反斜杠、\u 转义），open_ids 也只拿编号
        let contents = Contents {
            secrets: secrets(&[
                ("srv_a1.password", "引号\"和反斜杠\\ \u{1}"),
                ("key_b2.privateKey", PRIVATE_KEY),
                ("key_b2.passphrase", "p"),
            ]),
            ..contents()
        };
        let file = seal_with(PASS, CREATED, &contents, &small()).unwrap();
        let full = open_unchecked(PASS, &file).unwrap();
        let ids = open_ids_unchecked(PASS, &file).unwrap();
        assert_eq!(ids.created_at, full.created_at);
        assert_eq!(ids.app, full.app);
        assert_eq!(ids.data, full.data);
        assert_eq!(ids.secret_ids, full.secrets.keys().cloned().collect::<Vec<_>>());
        assert_eq!(ids.secret_ids, ["key_b2.passphrase", "key_b2.privateKey", "srv_a1.password"]);

        // 和 open 一样的前置检查：口令不对、正式路径不收小参数
        assert!(matches!(open_ids_unchecked("周三下午去海边喝咖啡 ok!", &file), Err(Error::WrongPassphrase)));
        assert!(matches!(open_ids_unchecked("", &file), Err(Error::WrongPassphrase)));
        assert!(matches!(open_ids(PASS, &file), Err(Error::Kdf(_))));
        assert!(matches!(open_ids(PASS, "{}"), Err(Error::Format(_))));
    }

    #[test]
    fn roundtrip_without_secrets() {
        // 网页版导出的备份没有机密
        let contents = Contents {
            secrets: BTreeMap::new(),
            ..contents()
        };
        let file = seal_with(PASS, CREATED, &contents, &small()).unwrap();
        let opened = open_unchecked(PASS, &file).unwrap();
        assert!(opened.secrets.is_empty());
        assert_eq!(opened.data, DATA);
    }

    #[test]
    fn outer_layout_matches_spec() {
        let file = sealed();
        let outer: Value = serde_json::from_str(&file).unwrap();
        let mut keys: Vec<&str> = outer.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["cipher", "createdAt", "data", "format", "kdf", "nonce", "version"]);
        assert_eq!(outer["format"], "evershell-backup");
        assert_eq!(outer["version"], 1);
        assert_eq!(outer["createdAt"], CREATED);
        assert_eq!(outer["cipher"], "xchacha20poly1305");
        assert_eq!(outer["kdf"]["alg"], "argon2id");
        assert_eq!(outer["kdf"]["mKib"], 8192);
        assert_eq!(outer["kdf"]["t"], 1);
        assert_eq!(outer["kdf"]["p"], 1);
        assert_eq!(B64.decode(outer["kdf"]["salt"].as_str().unwrap()).unwrap().len(), 16);
        assert_eq!(B64.decode(outer["nonce"].as_str().unwrap()).unwrap().len(), 24);
        // 写出来的顺序和规格里一样，方便人看
        let order: Vec<usize> = ["\"format\"", "\"version\"", "\"createdAt\"", "\"kdf\"", "\"cipher\"", "\"nonce\"", "\"data\""]
            .iter()
            .map(|k| file.find(k).unwrap())
            .collect();
        assert!(order.is_sorted(), "{order:?}");
    }

    #[test]
    fn aad_bytes_layout() {
        assert_eq!(
            aad(CREATED, &KdfParams::default(), b"0123456789abcdef"),
            b"evershell-backup/v1\x002026-12-09T08:30:00.000Z\x00argon2id\x0065536\x003\x001\x000123456789abcdef"
        );
    }

    #[test]
    fn wrong_passphrase() {
        let file = sealed();
        assert!(matches!(open_unchecked("周三下午去海边喝咖啡 ok!", &file), Err(Error::WrongPassphrase)));
        assert!(matches!(open_unchecked("", &file), Err(Error::WrongPassphrase)));
        assert_eq!(Error::WrongPassphrase.to_string(), "口令不正确，或文件已损坏");
    }

    #[test]
    fn any_outer_change_fails_to_decrypt() {
        let file = sealed();
        let changed = [
            edit(&file, |o| {
                o.insert("createdAt".into(), "2026-12-09T08:30:01.000Z".into());
            }),
            edit(&file, |o| o["kdf"]["mKib"] = json!(8193)),
            edit(&file, |o| o["kdf"]["t"] = json!(2)),
            edit(&file, |o| o["kdf"]["p"] = json!(2)),
            edit(&file, |o| flip(&mut o["kdf"]["salt"], |_| 0)),
            edit(&file, |o| flip(&mut o["nonce"], |_| 5)),
            // 密文的第一个字节、认证标签的最后一个字节
            edit(&file, |o| flip(&mut o["data"], |_| 0)),
            edit(&file, |o| flip(&mut o["data"], |len| len - 1)),
        ];
        for (i, file) in changed.iter().enumerate() {
            assert!(matches!(open_unchecked(PASS, file), Err(Error::WrongPassphrase)), "第 {i} 个");
        }
        // 只改排版、加不认识的字段，照样能解开
        let reformatted = edit(&file, |o| {
            o.insert("comment".into(), "以后加的字段".into());
        });
        assert!(open_unchecked(PASS, &reformatted).is_ok());
    }

    #[test]
    fn kdf_params_out_of_range_are_rejected_before_deriving() {
        // 小参数的文件（t=1、8 MiB）正式路径不收
        let file = sealed();
        assert!(matches!(open(PASS, &file), Err(Error::Kdf(_))));

        // 其余都在默认值上改一项。真去派生的话 u32::MAX KiB 要几 TB 内存，能直接返回说明没算
        let base = edit(&file, |o| {
            o["kdf"]["mKib"] = json!(65536);
            o["kdf"]["t"] = json!(3);
        });
        let bad: [(&str, Value); 9] = [
            ("mKib", json!(1024 * 1024 + 1)),
            ("mKib", json!(u64::from(u32::MAX))),
            ("mKib", json!(1u64 << 40)),
            ("mKib", json!(65535)),
            ("t", json!(1)),
            ("t", json!(11)),
            ("p", json!(0)),
            ("p", json!(5)),
            ("alg", json!("argon2i")),
        ];
        for (key, value) in bad {
            let file = edit(&base, |o| o["kdf"][key] = value.clone());
            assert!(matches!(open(PASS, &file), Err(Error::Kdf(_))), "{key} = {value}");
        }
        for len in [8, 15, 65] {
            let file = edit(&base, |o| o["kdf"]["salt"] = B64.encode(vec![7u8; len]).into());
            let err = open(PASS, &file).err().unwrap();
            assert!(matches!(err, Error::Kdf(_)), "盐 {len} 字节");
            assert!(err.to_string().starts_with("备份文件的加密参数不受支持："), "{err}");
        }
    }

    #[test]
    fn newer_outer_version_asks_to_upgrade() {
        let file = sealed();
        let v2 = edit(&file, |o| {
            o.insert("version".into(), 2.into());
        });
        assert!(matches!(open(PASS, &v2), Err(Error::UnsupportedVersion(2))));
        // 新版本的外层结构可能完全不同：格式名对、版本更新，就报请升级
        let alien = r#"{"format":"evershell-backup","version":2,"payload":{"x":1}}"#;
        assert!(matches!(open(PASS, alien), Err(Error::UnsupportedVersion(2))));
        let huge = r#"{"format":"evershell-backup","version":1099511627776}"#;
        assert!(matches!(open(PASS, huge), Err(Error::UnsupportedVersion(u32::MAX))));
        assert_eq!(
            Error::UnsupportedVersion(2).to_string(),
            "该备份由更新版本的 EverShell 创建，请升级后再导入"
        );
        for version in [json!(0), json!("1"), json!(1.5), json!(-1)] {
            let file = edit(&file, |o| {
                o.insert("version".into(), version.clone());
            });
            assert!(matches!(open(PASS, &file), Err(Error::Format(_))), "{version}");
        }
    }

    #[test]
    fn malformed_outer_is_format_error() {
        let file = sealed();
        let mut cases: Vec<String> = vec![
            "not json".into(),
            "[]".into(),
            "{}".into(),
            r#"{"format":"evershell-connections","version":1}"#.into(),
            String::new(),
        ];
        for key in ["version", "createdAt", "kdf", "cipher", "nonce", "data"] {
            cases.push(edit(&file, |o| {
                o.remove(key);
            }));
        }
        for key in ["alg", "mKib", "t", "p", "salt"] {
            cases.push(edit(&file, |o| {
                o["kdf"].as_object_mut().unwrap().remove(key);
            }));
        }
        let changes: [(&str, Value); 14] = [
            ("cipher", json!("aes-256-gcm")),
            ("nonce", json!("%%%")),
            ("nonce", json!(B64.encode([0u8; 12]))),
            ("data", json!("%%%")),
            ("data", json!("")),
            ("data", json!(B64.encode([0u8; 15]))),
            ("data", json!(5)),
            ("kdf", json!("argon2id")),
            ("createdAt", json!("")),
            ("createdAt", json!("2026-12-09 08:30")),
            ("createdAt", json!("2026-12-09T08:30:00Z\u{0}x")),
            ("createdAt", json!("2".repeat(41))),
            ("createdAt", json!(1765269000)),
            ("format", json!(1)),
        ];
        for (key, value) in changes {
            cases.push(edit(&file, |o| {
                o.insert(key.into(), value);
            }));
        }
        cases.push(edit(&file, |o| o["kdf"]["salt"] = json!("%%%")));
        cases.push(edit(&file, |o| o["kdf"]["mKib"] = json!("65536")));
        cases.push(edit(&file, |o| o["kdf"]["t"] = json!(3.0)));
        for (i, case) in cases.iter().enumerate() {
            let err = open(PASS, case).err().unwrap_or_else(|| panic!("第 {i} 个应该失败"));
            assert!(matches!(err, Error::Format(_)), "第 {i} 个：{err}");
            assert!(err.to_string().starts_with("无法识别该备份文件："), "{err}");
        }
    }

    #[test]
    fn too_large_is_rejected_without_parsing() {
        let big = " ".repeat(MAX_FILE_BYTES + 1);
        assert!(matches!(open(PASS, &big), Err(Error::TooLarge)));
        assert_eq!(Error::TooLarge.to_string(), "备份文件过大（超过 64 MB）");

        // 导出时就知道导不回来：直接报
        let huge = Contents {
            data: format!(r#"{{"history":"{}"}}"#, "x".repeat(MAX_FILE_BYTES / 4 * 3)),
            ..contents()
        };
        assert!(matches!(seal_with(PASS, CREATED, &huge, &small()), Err(Error::TooLarge)));
    }

    #[test]
    fn passphrase_needs_twelve_characters() {
        let (emoji11, emoji12) = ("😀".repeat(11), "😀".repeat(12));
        for weak in ["12345678901", "一二三四五六七八九十一", emoji11.as_str(), ""] {
            assert!(matches!(seal(weak, CREATED, &contents()), Err(Error::WeakPassphrase)), "{weak}");
        }
        // 按字符数，不按字节：12 个汉字够了，emoji 一个算一个
        for ok in ["一二三四五六七八九十一二", emoji12.as_str(), "123456789012"] {
            assert!(seal_with(ok, CREATED, &contents(), &small()).is_ok(), "{ok}");
        }
        assert_eq!(
            Error::WeakPassphrase.to_string(),
            format!("口令至少需要 {MIN_PASSPHRASE_CHARS} 个字符")
        );
    }

    #[test]
    fn same_passphrase_twice_gives_different_files() {
        let (a, b) = (sealed(), sealed());
        let (a, b): (Value, Value) = (serde_json::from_str(&a).unwrap(), serde_json::from_str(&b).unwrap());
        assert_ne!(a["kdf"]["salt"], b["kdf"]["salt"]);
        assert_ne!(a["nonce"], b["nonce"]);
        assert_ne!(a["data"], b["data"]);
    }

    #[test]
    fn bad_secret_ids_inside_reject_the_whole_file() {
        let long = format!("{}.password", "a".repeat(65));
        for id in [
            "sync.session",
            "sync.password",
            "sync.vault-id",
            "known_hosts",
            "vault-key",
            "../x",
            "../x.password",
            "srv_1",
            "srv_1.",
            ".password",
            "srv_1.Password",
            "srv_1.password.x",
            "a.b.password",
            "srv 1.password",
            "srv_1.password\n",
            "",
            long.as_str(),
        ] {
            let plain = json!({ "app": "EverShell 0.1.0", "data": {}, "secrets": { id: "x" } }).to_string();
            let file = craft(plain.as_bytes());
            let err = open_unchecked(PASS, &file).err().unwrap_or_else(|| panic!("{id:?}"));
            assert!(matches!(err, Error::Format(_)), "{id:?}：{err}");
            let err = open_ids_unchecked(PASS, &file).err().unwrap_or_else(|| panic!("open_ids {id:?}"));
            assert_eq!(err.to_string(), "无法识别该备份文件：含有无效的条目编号", "{id:?}");
        }
    }

    #[test]
    fn malformed_plaintext_is_format_error_and_quotes_nothing() {
        let cases: Vec<Vec<u8>> = vec![
            b"not json hunter2-secret".to_vec(),
            vec![0xff, 0xfe, 0x00],
            json!({ "app": "EverShell", "data": [1, 2] }).to_string().into_bytes(),
            json!({ "app": "EverShell", "data": null }).to_string().into_bytes(),
            json!({ "app": "EverShell", "data": "hunter2-secret" }).to_string().into_bytes(),
            json!({ "app": "EverShell" }).to_string().into_bytes(),
            json!({ "data": {} }).to_string().into_bytes(),
            json!({ "app": "Ever\nShell", "data": {} }).to_string().into_bytes(),
            json!({ "app": "x".repeat(201), "data": {} }).to_string().into_bytes(),
            json!({ "app": "EverShell", "data": {}, "secrets": "hunter2-secret" }).to_string().into_bytes(),
            json!({ "app": "EverShell", "data": {}, "secrets": { "srv_1.password": 5 } }).to_string().into_bytes(),
            json!({ "app": "EverShell", "data": {}, "secrets": { "srv_1.password": "hunter2-secret", "srv_2.password": 5 } })
                .to_string()
                .into_bytes(),
            json!({ "app": "EverShell", "data": {}, "secrets": { "srv_1.password": "x".repeat(MAX_SECRET_BYTES + 1) } })
                .to_string()
                .into_bytes(),
        ];
        for (i, plain) in cases.iter().enumerate() {
            let file = craft(plain);
            let err = open_unchecked(PASS, &file).err().unwrap_or_else(|| panic!("第 {i} 个应该失败"));
            assert!(matches!(err, Error::Format(_)), "第 {i} 个：{err}");
            assert!(!err.to_string().contains("hunter2"), "报错不能引用明文：{err}");
            // open_ids 不看值的长度（最后一个），其余一样拒绝
            if i == cases.len() - 1 {
                assert_eq!(open_ids_unchecked(PASS, &file).unwrap().secret_ids, ["srv_1.password"]);
                continue;
            }
            let err = open_ids_unchecked(PASS, &file).err().unwrap_or_else(|| panic!("open_ids 第 {i} 个应该失败"));
            assert!(matches!(err, Error::Format(_)), "open_ids 第 {i} 个：{err}");
            assert!(!err.to_string().contains("hunter2"), "报错不能引用明文：{err}");
        }
    }

    #[test]
    fn plaintext_edges_that_are_fine() {
        // 不认识的字段忽略；没有 secrets 当作空；单条机密正好 1 MB 可以
        let plain = json!({
            "app": "EverShell 9.0.0",
            "data": { "future": true },
            "later": [1, 2, 3],
        });
        let opened = open_unchecked(PASS, &craft(plain.to_string().as_bytes())).unwrap();
        assert_eq!(opened.app, "EverShell 9.0.0");
        assert_eq!(opened.data, r#"{"future":true}"#);
        assert!(opened.secrets.is_empty());

        let max = "x".repeat(MAX_SECRET_BYTES);
        let plain = json!({ "app": "", "data": {}, "secrets": { "srv_1.password": max } });
        let opened = open_unchecked(PASS, &craft(plain.to_string().as_bytes())).unwrap();
        assert_eq!(opened.secrets["srv_1.password"].len(), MAX_SECRET_BYTES);
    }

    #[test]
    fn seal_checks_its_input() {
        let too_big = "x".repeat(MAX_SECRET_BYTES + 1);
        let bad = [
            Contents { data: "[1,2]".into(), ..contents() },
            Contents { data: "not json".into(), ..contents() },
            Contents { data: "{".into(), ..contents() },
            Contents { data: "null".into(), ..contents() },
            Contents { app: "Ever\u{7}Shell".into(), ..contents() },
            Contents { secrets: secrets(&[("known_hosts", "host ssh-ed25519 AAAA")]), ..contents() },
            Contents { secrets: secrets(&[("sync.session", "tok")]), ..contents() },
            Contents { secrets: secrets(&[("srv_1.password", too_big.as_str())]), ..contents() },
        ];
        for (i, contents) in bad.iter().enumerate() {
            assert!(matches!(seal_with(PASS, CREATED, contents, &small()), Err(Error::Format(_))), "第 {i} 个");
        }
        for created_at in ["", "2026-12-09 08:30", "a\0b"] {
            assert!(matches!(seal_with(PASS, created_at, &contents(), &small()), Err(Error::Format(_))), "{created_at:?}");
        }
        // data 前后的空白不影响
        let padded = Contents { data: format!("  {DATA}\n"), ..contents() };
        let opened = open_unchecked(PASS, &seal_with(PASS, CREATED, &padded, &small()).unwrap()).unwrap();
        assert_eq!(opened.data, DATA);
    }

    #[test]
    fn secret_entry_ids() {
        let longest = format!("{}.password", "a".repeat(64));
        let too_long = format!("{}.password", "a".repeat(65));
        for ok in [
            "srv_m2x9k3ab12cd.password",
            "srv_m2x9k3ab12cd.privateKey",
            "key_1.privateKey",
            "key-1.passphrase",
            "srv_m2x9k3ab12cd.stream",
            "A_b-9.password",
            longest.as_str(),
        ] {
            assert!(is_secret_entry_id(ok), "{ok}");
        }
        for bad in [
            "",
            "known_hosts",
            "sync.session",
            "sync.vault-id",
            "sync.password",
            "vault-key",
            "srv_1",
            "srv_1.",
            ".password",
            "srv_1.privatekey",
            "srv_1.streams",
            "srv_1.password.bak",
            "srv.1.password",
            "../srv_1.password",
            "srv_1/x.password",
            "ä.password",
            " srv_1.password",
            too_long.as_str(),
        ] {
            assert!(!is_secret_entry_id(bad), "{bad:?}");
        }
    }

    /// 正式参数（64 MiB、3 轮）走一遍：seal 用默认参数，open 认得出它们在范围内
    #[test]
    fn seal_uses_default_params() {
        let file = seal(PASS, CREATED, &contents()).unwrap();
        let outer: Value = serde_json::from_str(&file).unwrap();
        assert_eq!(outer["kdf"], json!({ "alg": "argon2id", "mKib": 65536, "t": 3, "p": 1, "salt": outer["kdf"]["salt"] }));
        let opened = open(PASS, &file).unwrap();
        assert_eq!(plain(&opened.secrets), plain(&contents().secrets));
    }

    /// 版本 1 的样例文件，用正式默认参数生成（2026-12-09）。以后改格式、改算法，这份老文件也要能导回。
    /// 内容全是编造的假数据
    const FIXTURE: &str = include_str!("../tests/fixtures/backup-v1.evershell-backup");
    const FIXTURE_PASSPHRASE: &str = "周三下午去海边喝咖啡-demo";

    #[test]
    fn fixture_v1_still_opens() {
        let opened = open(FIXTURE_PASSPHRASE, FIXTURE).unwrap();
        assert_eq!(opened.created_at, "2026-12-09T08:30:00.000Z");
        assert_eq!(opened.app, "EverShell 0.1.0");
        let data: Value = serde_json::from_str(&opened.data).unwrap();
        assert_eq!(data["hosts"]["version"], 1);
        assert_eq!(data["hosts"]["folders"][0]["id"], "fld_demo1");
        assert_eq!(data["hosts"]["servers"][0]["id"], "srv_demo1");
        assert_eq!(data["hosts"]["servers"][0]["host"], "demo.example.com");
        assert_eq!(data["keys"]["keys"][0]["id"], "key_demo1");
        assert_eq!(data["snippets"][0]["cmd"], "uptime");
        assert_eq!(data["snippetGroups"], json!(["常用"]));
        assert_eq!(data["appearanceMode"], "system");
        assert_eq!(data["knownHosts"], "demo.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemo\n");
        assert_eq!(
            plain(&opened.secrets),
            plain(&secrets(&[
                ("srv_demo1.password", "demo-password"),
                ("key_demo1.privateKey", PRIVATE_KEY),
                ("key_demo1.passphrase", "demo-passphrase"),
            ]))
        );
        assert!(matches!(open("周三下午去海边喝咖啡-demo!", FIXTURE), Err(Error::WrongPassphrase)));

        // 网页端走的 open_ids：内容一样，机密只有编号
        let ids = open_ids(FIXTURE_PASSPHRASE, FIXTURE).unwrap();
        assert_eq!((ids.created_at, ids.app, ids.data), (opened.created_at, opened.app, opened.data));
        assert_eq!(ids.secret_ids, ["key_demo1.passphrase", "key_demo1.privateKey", "srv_demo1.password"]);
    }
}
