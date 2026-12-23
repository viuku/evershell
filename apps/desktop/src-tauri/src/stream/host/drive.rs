//! 经已连着的远程桌面在那台电脑上做事要用的两样东西：内存虚拟盘（`\\tsclient\EverShell`）和「运行」窗口。
//! 安装、更新、卸载高性能组件（`installer.rs`）、把远程桌面会话交回屏幕（`handover.rs`，只用虚拟盘）经 [`DriveHost`] 用它们（真实现是 [`RdpDrive`]，测试里换成假的），
//! 所以取消、超时、会话断开这些情形能在 installer/tests.rs 里测。
//!
//! - 公布过的盘一直留着（撤掉再公布 Windows 会卡住，docs/handbook/pitfalls.md）：每次先清空上一次的（含进度），再就地放这次的。
//! - **取消标记**：盘上一直有 [`RUN_FILE`]（本次编号）；取消（含超时）时再放 [`CANCEL_FILE`]（同一个编号），收尾时不清掉，
//!   留到下一次开始（下一次会把 `RUN_FILE` 换成新的编号，旧的启动器照样认得出自己被取消了）。
//! - 「运行」窗口要先确认出现了才输入（`RdpManager::type_run_command`），不然命令会打进当时在最前面的程序里。

use std::future::Future;
use std::pin::Pin;

use crate::rdp::{DriveUpdate, RdpManager};

/// 盘上放本次编号的文件
pub const RUN_FILE: &str = "run.txt";
/// 盘上放取消标记的文件（内容是被取消的那次的编号）
pub const CANCEL_FILE: &str = "cancel.txt";

/// 收虚拟盘消息的回调
pub type DriveSink = Box<dyn Fn(DriveUpdate) + Send + Sync>;

/// 虚拟盘和「运行」窗口。失败时的文字直接给用户看
pub trait DriveHost: Send + Sync {
    /// 开始一次：清掉上一次的文件和进度，放这次的文件，之后虚拟盘的消息交给 `sink`
    fn begin(&self, files: Vec<(String, Vec<u8>)>, sink: DriveSink) -> Result<(), String>;
    /// 换文件（撤掉安装包、放取消标记），回调不变
    fn replace(&self, files: Vec<(String, Vec<u8>)>) -> Result<(), String>;
    /// 不再收消息，文件留着（取消标记要留到下一次）
    fn release(&self);
    /// 用完了：文件和进度都清空，不再收消息
    fn park(&self);
    /// 在「运行」窗口里输入一条命令（确认窗口打开了才输入）
    fn type_run_command(&self, command: &'static str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>>;
}

/// 真实现：RdpManager 里的一条会话
pub struct RdpDrive<'a> {
    pub manager: &'a RdpManager,
    pub id: String,
}

impl DriveHost for RdpDrive<'_> {
    fn begin(&self, files: Vec<(String, Vec<u8>)>, sink: DriveSink) -> Result<(), String> {
        // 公布过的盘一直留着（撤掉再公布 Windows 会卡住）：先清空上一次的（含进度），再就地放这次的
        let _ = self.manager.drive_park(&self.id);
        self.manager.drive_share(&self.id, files, sink).map_err(|e| e.to_string())
    }

    fn replace(&self, files: Vec<(String, Vec<u8>)>) -> Result<(), String> {
        self.manager.drive_replace(&self.id, files).map_err(|e| e.to_string())
    }

    fn release(&self) {
        let _ = self.manager.drive_release(&self.id);
    }

    fn park(&self) {
        let _ = self.manager.drive_park(&self.id);
    }

    fn type_run_command(&self, command: &'static str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async move { self.manager.type_run_command(&self.id, command).await.map_err(|e| e.to_string()) })
    }
}
