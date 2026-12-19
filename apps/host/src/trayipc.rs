//! 通知区域图标程序（`evershell-host-tray.exe`，以登录用户的身份运行）和服务之间的命名管道。
//!
//! 只暴露这几件事：看状态（谁在控制、已授权的设备）、断开、撤销授权、请求停止服务。拿不到任何密钥，
//! 改不了已配对列表以外的东西，不能让服务执行任意操作。
//!
//! **谁能用**：管道的 ACL 允许系统、管理员组和交互式登录的用户（`IU`）连；服务再核对对面进程所在的会话
//! （`GetNamedPipeClientSessionId`）就是当前的控制台会话，不是的一律拒绝。也就是说**坐在这台电脑前、登录在控制台上的
//! 那个人**（不管是不是管理员）可以断开、撤销、停止被控端：他应当有权拒绝被控制。远程桌面会话里、切换用户后在后台的
//! 会话里的人不行。见 docs/handbook/security.md。
//!
//! 一条连接一问一答。一帧 = 4 字节小端长度 + JSON。

use std::io::{Read, Write};

use serde::{Deserialize, Serialize};

pub const TRAY_PIPE: &str = r"\\.\pipe\EverShellHost.Tray";
const MAX_FRAME: usize = 256 * 1024;

#[derive(Debug, Serialize, Deserialize)]
pub enum TrayRequest {
    Status,
    /// 断开所有正在进行的会话（不撤销授权，对方还能再连）
    Disconnect,
    /// 撤销一台设备的授权（公钥的前 12 位十六进制），它正在进行的会话马上结束
    Revoke(String),
    /// 停止被控端服务（之后高性能模式连不上；下次开机或手动启动后恢复）
    Stop,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Device {
    /// 公钥的前 12 位十六进制（撤销时用）
    pub id: String,
    pub name: String,
    pub account: String,
    /// 登记时间（Unix 秒）
    pub enrolled_at: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub enum TrayResponse {
    Status {
        /// 正在远程控制本机的设备
        controlling: Vec<Device>,
        /// 全部已授权的设备
        devices: Vec<Device>,
    },
    Done,
    /// 不允许（不是控制台会话里的人）或者出错。给日志看，界面按情况写文案
    Error(String),
}

pub fn write_frame<T: Serialize>(w: &mut impl Write, msg: &T) -> std::io::Result<()> {
    let body = serde_json::to_vec(msg).map_err(std::io::Error::other)?;
    w.write_all(&(body.len() as u32).to_le_bytes())?;
    w.write_all(&body)?;
    w.flush()
}

pub fn read_frame<T: serde::de::DeserializeOwned>(r: &mut impl Read) -> std::io::Result<T> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::other("帧过大"));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    serde_json::from_slice(&body).map_err(std::io::Error::other)
}

/// 问服务一次（同步）。服务没在运行、管道打不开时返回错误
pub fn ask(req: &TrayRequest) -> std::io::Result<TrayResponse> {
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(TRAY_PIPE)?;
    write_frame(&mut pipe, req)?;
    read_frame(&mut pipe)
}
