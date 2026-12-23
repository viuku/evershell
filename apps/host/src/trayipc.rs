//! 通知区域图标程序（`evershell-host-tray.exe`，以登录用户的身份运行）和服务之间的命名管道。
//!
//! 只暴露这几件事：看状态（谁在控制、已授权的设备）、断开、撤销授权、请求停止服务。拿不到任何密钥，
//! 改不了已配对列表以外的东西，不能让服务执行任意操作。
//!
//! **谁能用**：管道的 ACL（`pipesec::USER_PIPE_SDDL`）允许系统、管理员组和交互式登录的用户（`IU`）连，IU 只能读写数据、
//! 不能再建实例；图标程序打开时核对管道的所有者（`pipesec::open`），不是系统或管理员组建的不和它说话。服务再核对对面进程所在的会话
//! （`GetNamedPipeClientSessionId`）就是当前的控制台会话，不是的不读它的请求，回一句拒绝就关掉（`pipeserve.rs`）。也就是说**坐在这台电脑前、登录在控制台上的
//! 那个人**（不管是不是管理员）可以断开、撤销、停止被控端：他应当有权拒绝被控制。远程桌面会话里、切换用户后在后台的
//! 会话里的人不行。见 docs/handbook/security.md。
//!
//! 一条连接一问一答。一帧 = 4 字节小端长度 + JSON。

use std::io::{Read, Write};

use serde::{Deserialize, Serialize};

pub const TRAY_PIPE: &str = r"\\.\pipe\EverShellHost.Tray";
/// 服务在服务管理器里的名字
pub const SERVICE_NAME: &str = "EverShellHost";
/// 服务的回答最多这么长（已授权的设备最多 32 台，远小于它）
const MAX_FRAME: usize = 256 * 1024;
/// 图标程序的请求最多这么长：最长的是撤销，带一段公钥的十六进制（全长 64 位）
#[allow(dead_code)] // 只有服务用
pub const MAX_REQUEST: usize = 256;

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

/// 「管道的所有实例都忙」（`ERROR_PIPE_BUSY`）：服务正在换下一个实例，稍等就好
const PIPE_BUSY: i32 = 231;

/// 问服务一次（同步）。服务没在运行、管道打不开时返回错误。
///
/// 只要读和写数据的权限，并核对管道的所有者是系统或管理员组（`pipesec::open`）：本机普通用户的程序抢先占了这个名字时，
/// 所有者是那个用户，这里返回错误、不读它的回答（不然它能让图标显示「当前无人连接」，或吞掉「撤销」「停止」）。
/// 服务那一侧的 ACL 不给普通用户建实例的权限，它也没法在服务的名字下再开一个实例
pub fn ask(req: &TrayRequest) -> std::io::Result<TrayResponse> {
    ask_at(TRAY_PIPE, req)
}

fn ask_at(name: &str, req: &TrayRequest) -> std::io::Result<TrayResponse> {
    let mut tries = 0;
    let mut pipe = std::fs::File::from(loop {
        match crate::pipesec::open(name, false) {
            Err(e) if e.raw_os_error() == Some(PIPE_BUSY) && tries < 10 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(30));
            }
            r => break r?,
        }
    });
    // 服务不认这个会话时不等请求就回答、关掉，这时写不进去，但回答读得到
    let sent = write_frame(&mut pipe, req);
    read_frame(&mut pipe).map_err(|e| sent.err().unwrap_or(e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{pipesec, pipeserve};

    /// 请求都在上限以内（撤销带公钥全长也够）
    #[test]
    fn requests_fit_the_limit() {
        for r in [TrayRequest::Status, TrayRequest::Disconnect, TrayRequest::Stop, TrayRequest::Revoke("f".repeat(64))] {
            assert!(serde_json::to_vec(&r).unwrap().len() <= MAX_REQUEST / 2);
        }
    }

    /// 服务不读请求就拒绝：图标程序仍然读得到那句拒绝（据此知道服务在运行）。测试进程没有提升时所有者核对不过，跳过
    #[tokio::test(flavor = "multi_thread")]
    async fn a_refusal_without_reading_still_reaches_the_icon() {
        let name = format!(r"\\.\pipe\evershell-host-trayipc-test-{}", rand::random::<u32>());
        let n = name.clone();
        let refusal = pipeserve::frame(&TrayResponse::Error("no".into())).unwrap();
        let server = tokio::spawn(pipeserve::serve(
            pipeserve::Options { what: "测试管道", retry: pipeserve::RETRY, max: 1, refusal },
            move |first| pipesec::create(&n, first),
            |_| false,
            |_| async {},
        ));
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let answers = tokio::task::spawn_blocking(move || {
            (0..50).map(|_| ask_at(&name, &TrayRequest::Status)).collect::<Vec<_>>()
        })
        .await
        .unwrap();
        server.abort();
        for a in answers {
            match a {
                Ok(TrayResponse::Error(e)) => assert_eq!(e, "no"),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return,
                other => panic!("{other:?}"),
            }
        }
    }
}
