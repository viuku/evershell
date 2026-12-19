//! 服务的状态目录里放什么（`%ProgramData%\EverShell\Host`，见 secure.rs 的 ACL）：
//!
//! | 文件 | 内容 | 格式 |
//! |---|---|---|
//! | `identity.bin` | 被控端的 airhand 身份私钥 | 机密文件（DPAPI），种类 1 |
//! | `relay-key.bin` | 内嵌中继的服务器密钥 | 机密文件，种类 2 |
//! | `relay-cert.der`、`relay-cert-key.bin` | 内嵌中继的证书（明文 DER）和私钥（机密文件，种类 3） | |
//! | `paired.json` | 已配对的主控端（只有公钥，明文） | hp-host 的 `FilePairedStore` |
//! | `config.json` | 端口、允许的设备操作 | 见 [`Config`] |
//! | `logs\` | 服务和会话进程的日志 | 按大小轮转 |
//!
//! 机密文件：`EVSHSEC`（7 字节）+ 格式版本（1 字节，现在是 1）+ 种类（1 字节）+ DPAPI 加密的内容。
//!
//! **读到损坏的文件就拒绝启动**（写清是哪个文件），不悄悄生成新的：身份私钥、证书一换，所有主控端都会看到
//! 「身份变了」、要重新登记。只有文件根本不存在（第一次启动）时才生成。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use hp_host::{HostKeyStore, StoreError};
use hp_relay::{CertStore, ServerKey};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::secure;

const MAGIC: &[u8; 7] = b"EVSHSEC";
const VERSION: u8 = 1;
pub const KIND_IDENTITY: u8 = 1;
pub const KIND_SERVER_KEY: u8 = 2;
pub const KIND_CERT_KEY: u8 = 3;

pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

/// 读机密文件：不存在是 `Ok(None)`；格式、版本、种类不对，或者解不开，都是错误
pub fn read_secret(path: &Path, kind: u8) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let raw = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("无法读取 {}", path.display())),
    };
    if raw.len() < 9 || &raw[..7] != MAGIC {
        bail!("{} 不是被控端的机密文件（文件头不对）", path.display());
    }
    if raw[7] != VERSION {
        bail!("{} 的格式版本是 {}，本程序只认 {VERSION}", path.display(), raw[7]);
    }
    if raw[8] != kind {
        bail!("{} 的种类不对", path.display());
    }
    let plain = secure::unprotect(&raw[9..])
        .with_context(|| format!("无法解开 {}（不是这台电脑加密的，或者文件坏了）", path.display()))?;
    Ok(Some(plain))
}

pub fn write_secret(path: &Path, kind: u8, data: &[u8]) -> Result<()> {
    let mut out = Vec::with_capacity(data.len() + 200);
    out.extend_from_slice(MAGIC);
    out.push(VERSION);
    out.push(kind);
    out.extend_from_slice(&secure::protect(data)?);
    write_atomic(path, &out).with_context(|| format!("无法写入 {}", path.display()))
}

fn key32(v: &[u8], path: &Path) -> Result<[u8; 32]> {
    v.try_into()
        .map_err(|_| anyhow::anyhow!("{} 里的密钥长度不对", path.display()))
}

/// 身份私钥（DPAPI）
pub struct DpapiHostKey(pub PathBuf);

impl HostKeyStore for DpapiHostKey {
    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
        match read_secret(&self.0, KIND_IDENTITY) {
            Ok(None) => Ok(None),
            Ok(Some(v)) => key32(&v, &self.0)
                .map(|k| Some(Zeroizing::new(k)))
                .map_err(|e| StoreError::Format(format!("{e:#}"))),
            Err(e) => Err(StoreError::Format(format!("{e:#}"))),
        }
    }
    fn save(&self, private: &[u8; 32]) -> Result<(), StoreError> {
        write_secret(&self.0, KIND_IDENTITY, private).map_err(|e| StoreError::Format(format!("{e:#}")))
    }
}

/// 状态目录
pub struct Vault {
    pub dir: PathBuf,
}

impl Vault {
    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// 服务器密钥：没有就生成并保存
    pub fn server_key(&self) -> Result<ServerKey> {
        let p = self.path("relay-key.bin");
        if let Some(v) = read_secret(&p, KIND_SERVER_KEY)? {
            return Ok(ServerKey::from_bytes(key32(&v, &p)?));
        }
        let k = ServerKey::generate();
        write_secret(&p, KIND_SERVER_KEY, &k.to_bytes())?;
        tracing::info!("已生成内嵌中继的服务器密钥");
        Ok(k)
    }

    /// 中继证书：没有就生成并保存。证书和私钥只剩一个说明出过问题，拒绝
    pub fn certificate(&self) -> Result<CertStore> {
        let cp = self.path("relay-cert.der");
        let kp = self.path("relay-cert-key.bin");
        let cert = match fs::read(&cp) {
            Ok(c) => Some(c),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e).with_context(|| format!("无法读取 {}", cp.display())),
        };
        let key = read_secret(&kp, KIND_CERT_KEY)?;
        match (cert, key) {
            (Some(cert), Some(key)) => Ok(CertStore::Der { cert, key }),
            (None, None) => {
                let (cert, key) = hp_relay::generate_certificate()?;
                write_secret(&kp, KIND_CERT_KEY, &key)?;
                write_atomic(&cp, &cert)?;
                tracing::info!("已生成内嵌中继的证书");
                Ok(CertStore::Der { cert, key })
            }
            _ => bail!(
                "中继证书 {} 和私钥 {} 只有一个，拒绝启动（换证书会让所有主控端重新登记）",
                cp.display(),
                kp.display()
            ),
        }
    }

    pub fn config(&self) -> Result<Config> {
        let p = self.path("config.json");
        match fs::read(&p) {
            Ok(b) => Config::parse(&b).with_context(|| format!("{} 格式不正确", p.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(e).with_context(|| format!("无法读取 {}", p.display())),
        }
    }

    pub fn save_config(&self, c: &Config) -> Result<()> {
        write_atomic(&self.path("config.json"), &serde_json::to_vec_pretty(c)?)?;
        Ok(())
    }
}

pub const CONFIG_FORMAT: &str = "evershell-host-config";

/// 被控端的设置（`config.json`）。没有这个文件时全用默认值
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub format: String,
    pub version: u32,
    /// 内嵌中继和登记共用的 UDP 端口
    pub port: u16,
    /// 已配对的主控端可以请求的设备操作：`lock`（锁屏）、`restart`、`shutdown`。默认只有锁屏
    pub device_actions: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            format: CONFIG_FORMAT.into(),
            version: 1,
            port: hp_enroll::DEFAULT_PORT,
            device_actions: vec!["lock".into()],
        }
    }
}

impl Config {
    pub fn parse(b: &[u8]) -> Result<Self> {
        let c: Config = serde_json::from_slice(b)?;
        if c.format != CONFIG_FORMAT || c.version != 1 {
            bail!("格式或版本不认识");
        }
        if c.port == 0 {
            bail!("端口不能是 0");
        }
        for a in &c.device_actions {
            if !matches!(a.as_str(), "lock" | "restart" | "shutdown") {
                bail!("不认识的设备操作 {a}");
            }
        }
        Ok(c)
    }
}
