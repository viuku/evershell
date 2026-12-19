//! 进程之间的消息。一帧 = 4 字节小端长度 + JSON。两条通道：
//!
//! 1. **服务 ↔ 会话进程**：服务启动会话进程时建两条匿名管道，接到会话进程的标准输入、标准输出
//!    （`CreateProcessAsUser` 只让它继承这两个句柄）。没有名字，别的进程打不开也抢不了；服务一停（或崩溃），
//!    会话进程读到结束就退出。服务交给它：登记凭据、身份私钥、已配对的公钥、允许的设备操作；之后推送列表变化和撤销。
//!    会话进程回报运行状态（`evershell-host status` 用）。
//! 2. **命令行 ↔ 服务**（`status`、`paired`、`revoke`）：命名管道 [`CONTROL_PIPE`]，ACL 只许系统和管理员组；
//!    服务建第一个实例（`FILE_FLAG_FIRST_PIPE_INSTANCE`），命令行连上后核对对面的进程就是服务（防止别的程序抢先用这个名字）。

use std::io::{Read, Write};

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::stats::AgentStats;

pub const CONTROL_PIPE: &str = r"\\.\pipe\EverShellHost.Control";
/// 一帧最大多少字节（已配对列表最多 32 条，远小于它）
const MAX_FRAME: usize = 1 << 20;

/// 服务 → 会话进程
#[derive(Serialize, Deserialize)]
pub enum ToAgent {
    /// 第一条：会话进程开工要的全部东西
    Hello {
        port: u16,
        fingerprint: String,
        credential_code: u32,
        credential_secret: String,
        identity: String,
        paired: Vec<String>,
        device_actions: Vec<String>,
    },
    /// 已配对的公钥（完整列表，替换原来的）
    Paired(Vec<String>),
    /// 撤销一把公钥：从列表删掉，并马上结束它正在进行的会话
    Revoke(String),
    /// 结束所有正在进行的会话（电脑前的人点了「断开」），不改列表
    KickAll,
    /// 控制通道转来的显示设置请求（`key` 是发请求的主控端公钥），会话进程回 [`FromAgent::DisplayReply`]
    Display {
        id: u64,
        key: String,
        request: hp_control::Request,
    },
}

/// 会话进程 → 服务
#[derive(Serialize, Deserialize)]
pub enum FromAgent {
    Status(AgentStats),
    DisplayReply {
        id: u64,
        response: hp_control::Response,
    },
}

/// 命令行 → 服务
#[derive(Serialize, Deserialize)]
pub enum Request {
    Status,
    Paired,
    /// 公钥的十六进制前缀（至少 8 位），或者 `all`
    Revoke(String),
}

/// 服务 → 命令行
#[derive(Serialize, Deserialize)]
pub enum Response {
    /// 「键: 值」一行一项
    Status(Vec<(String, String)>),
    Paired(Vec<PairedRow>),
    Revoked(Vec<String>),
    Error(String),
}

#[derive(Serialize, Deserialize)]
pub struct PairedRow {
    pub device: String,
    pub account: String,
    pub enrolled_at: u64,
    pub key_prefix: String,
}

pub fn write_frame<T: Serialize>(w: &mut impl Write, msg: &T) -> std::io::Result<()> {
    let body = serde_json::to_vec(msg).map_err(std::io::Error::other)?;
    w.write_all(&(body.len() as u32).to_le_bytes())?;
    w.write_all(&body)?;
    w.flush()
}

pub fn read_frame<T: DeserializeOwned>(r: &mut impl Read) -> std::io::Result<T> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::other("帧过大"));
    }
    let mut body = zeroize::Zeroizing::new(vec![0u8; len]);
    r.read_exact(&mut body)?;
    serde_json::from_slice(&body).map_err(std::io::Error::other)
}

pub async fn write_frame_async<T: Serialize>(
    w: &mut (impl tokio::io::AsyncWrite + Unpin),
    msg: &T,
) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let body = serde_json::to_vec(msg).map_err(std::io::Error::other)?;
    w.write_all(&(body.len() as u32).to_le_bytes()).await?;
    w.write_all(&body).await?;
    w.flush().await
}

pub async fn read_frame_async<T: DeserializeOwned>(
    r: &mut (impl tokio::io::AsyncRead + Unpin),
) -> std::io::Result<T> {
    use tokio::io::AsyncReadExt;
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::other("帧过大"));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;
    serde_json::from_slice(&body).map_err(std::io::Error::other)
}
