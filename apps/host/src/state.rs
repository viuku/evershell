//! `--run` 的状态目录（开发用，默认 `D:\dev\run`；正式安装的目录和权限是第 ④ 块的事）：
//!
//! | 文件 | 内容 |
//! |---|---|
//! | `relay-cert\cert.pem`、`key.pem` | 内嵌中继的证书（hp-relay 生成）。指纹不变，主控端钉住的就一直有效 |
//! | `server.key` | 中继的服务器密钥（64 位十六进制）。同机被控端的固定凭据由它和控制码算出 |
//! | `host.key` | 被控端的 airhand 身份私钥（64 位十六进制）。主控端钉住的是它的公钥 |
//! | `paired.json` | 已配对的主控端（hp-host 的 `FilePairedStore`，格式见 docs/handbook/data.md） |
//! | `host-info.txt` | 启动后写：端口、中继证书指纹、被控端公钥（给主控端的试验程序读；都不是机密） |
//! | `logs\evershell-host.log` | 日志 |
//!
//! **开发用**：`server.key`、`host.key` 是明文文件，权限跟着目录走（D:\dev 下只有所有者自己的账户）。
//! 正式版（第 ④ 块）要放在只许系统和管理员读的目录，私钥用 DPAPI（本机范围）加密。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use hp_host::{HostKeyStore, StoreError};
use zeroize::Zeroizing;

pub struct StateDir(pub PathBuf);

impl StateDir {
    pub fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

/// 读一个 32 字节、十六进制写的密钥文件；没有就 `None`。格式不对报错（不悄悄换一把新的：
/// 那样主控端钉住的公钥、重连凭证就全对不上了）
pub fn read_key(path: &Path) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
    let text = match fs::read_to_string(path) {
        Ok(t) => Zeroizing::new(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let key = airhand_link::secure::unhex32(text.trim())
        .ok_or_else(|| StoreError::Format(format!("{} 不是 64 位十六进制", path.display())))?;
    Ok(Some(Zeroizing::new(key)))
}

/// 写密钥文件：先写临时文件再改名（写到一半断电不会留下半个密钥）
pub fn write_key(path: &Path, key: &[u8; 32]) -> Result<(), StoreError> {
    let text = Zeroizing::new(airhand_link::secure::hex(key));
    write_atomic(path, text.as_bytes())?;
    Ok(())
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

/// 被控端身份私钥存成文件（开发用，见模块说明）
pub struct FileHostKey(pub PathBuf);

impl HostKeyStore for FileHostKey {
    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
        read_key(&self.0)
    }
    fn save(&self, private: &[u8; 32]) -> Result<(), StoreError> {
        write_key(&self.0, private)
    }
}
