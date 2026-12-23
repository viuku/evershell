//! `evershell-host-tray.exe`：通知区域的图标程序（见 tray.rs）。窗口程序，不开控制台；登录时由 HKLM 的 Run 项启动
//! （`evershell-host install` 登记，`uninstall` 清掉），刚安装、升级后由服务在已登录的会话里拉起（见 tray_launch.rs）。
//!
//! 它还替会话进程（SYSTEM）以登录用户的身份读写剪贴板里的文件（见 clippipe）：会话进程的 airhand 代码把文件交给它，
//! 所以这里也编进 vendor 里 airhand 的 `clipboard`、`clipfiles` 两个模块（模块路径和被控端程序里一样，按 crate 根找
//! `crate::clipfiles`、`crate::winsvc`）。
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod trayipc;

/// 命名管道的访问控制和打开时的所有者核对（和被控端程序共用；建管道那一半图标程序用不到，测试也在这里跑）
#[cfg(windows)]
#[allow(dead_code)]
mod pipesec;

/// 日志限频（剪贴板文件的管道用）
#[cfg(windows)]
#[allow(dead_code)]
mod throttle;

/// 服务里一问一答的管道的服务端：代码在被控端程序里，测试借这里跑
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod pipeserve;

/// 日志和运行状态的清洗：代码在被控端程序里，测试借这里跑
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod logging;
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod stats;

/// 剪贴板里的文件（图标程序这一侧用 `tray`；会话进程那一侧编进被控端程序）。同一份文件两个程序都编，各自只用一半。
/// 测试也在这里跑（被控端程序整包跑不了 `cargo test`，见 docs/handbook/quality.md 的 F 节）
#[cfg(windows)]
#[allow(dead_code)]
mod clippipe;

/// 上游的 `winsvc` 的替身（图标程序里 `is_agent()` 永远是 false）
#[cfg(windows)]
#[path = "shim/winsvc.rs"]
mod winsvc;

/// airhand 被控端的源文件（vendor/airhand/airhand-host/src），只要剪贴板这两个。上游代码的警告不归我们管
#[cfg(windows)]
#[path = "../../../vendor/airhand/airhand-host/src"]
#[allow(warnings, clippy::all, clippy::pedantic, clippy::nursery)]
mod upstream {
    pub mod clipboard;
    pub mod clipfiles;
}

#[cfg(windows)]
use upstream::{clipboard, clipfiles};

/// 服务拉起图标程序时挑会话的规则：代码在被控端程序里，测试借这里跑
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod tray_launch;

/// 状态目录、受保护的目录、运行系统工具：代码在被控端程序里，测试借这里跑（只在自己建的临时目录里做）
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod dirs;
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod ps;
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod secure;
#[cfg(all(windows, test))]
mod sddl;
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod statedir;
#[cfg(all(windows, test))]
mod staterule;
#[cfg(all(windows, test))]
mod testuser;

/// 把远程桌面的会话接到屏幕上：代码在被控端程序里，测试借这里跑（不会真的接管）
#[cfg(all(windows, test))]
#[allow(dead_code)]
mod handover;

#[cfg(windows)]
fn main() {
    std::process::exit(tray::main());
}

#[cfg(not(windows))]
fn main() {
    eprintln!("evershell-host-tray 仅支持 Windows。");
    std::process::exit(2);
}
