//! EverShell 的 Windows 被控端（高性能模式，docs/specs/high-performance-v2.md「第三步的施工图」）。
//!
//! 正式运行是系统服务（`--service`，service.rs）加它在控制台会话里启动的会话进程（`--agent`，agent.rs），
//! 由 `evershell-host install` 装上（install.rs）；`--run` 是前台开发模式（run.rs）。
//!
//! 代码的来路：
//! - `upstream`：airhand v0.5.1 被控端的源文件，放在 vendor/airhand/airhand-host（见 vendor/README.md），
//!   用 `#[path]` 引进来，模块路径和上游一样（`crate::host::…`、`crate::clipboard`……）；只有 `capture/dxgi.rs` 打了一个补丁（vendor/airhand-host.patch）；
//! - `shim`：上游被控端引用、但我们不要或者要换掉的模块，写成同名的替身（配置、服务、准入、远程终端、
//!   麦克风、摄像头、手柄、标注、远程应用、虚拟显示器）；
//! - 其余是我们自己的：入口和命令（service、agent、run、install）、进程间通道（ipc）、状态和机密（vault、secure）、
//!   日志（logging、stats）、叫醒显示器（wake）。

// 控制台程序：install、status 这些命令要在终端里同步运行、看到输出。服务（--service）没有控制台；会话进程（--agent）
// 由服务用 CREATE_NO_WINDOW 启动，不弹窗口。只有开发用的 --run 从计划任务启动时会带一个控制台窗口
#[cfg(not(windows))]
fn main() {
    eprintln!("evershell-host 仅支持 Windows。");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    std::process::exit(cli());
}

/// 命令行入口：`--service`、`--agent` 给服务管理器和服务用；其余给人用
#[cfg(windows)]
fn cli() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rest = args.get(1..).unwrap_or_default();
    let done = |r: anyhow::Result<()>| match r {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("失败：{e:#}");
            1
        }
    };
    match args.first().map(String::as_str) {
        Some("--service") => service::main(),
        Some("--agent") => agent::main(),
        cmd => {
            match cmd {
                Some("--run") => run::main(rest),
                Some("install") => install_done(install::install(rest)),
                Some("uninstall") => install_done(install::uninstall(rest)),
                // 打包用：把程序压缩成安装包要嵌进去的数据（见 pack.rs）
                Some("pack") => done(pack::pack(rest)),
                Some("status") => done(install::status()),
                Some("paired") => done(install::paired()),
                Some("revoke") => done(install::revoke(rest)),
                // 诊断用：像图标程序一样问服务（只有控制台会话里的人能得到回答），见 trayipc.rs
                Some("tray-call") => done(tray_call(rest)),
                _ => {
                    eprint!("{}\n{}", install::USAGE, run::USAGE);
                    2
                }
            }
        }
    }
}

/// 安装、卸载的结果：退出码按失败的种类（安装包据此给出说明，见 install.rs 的 `Kind`）
#[cfg(windows)]
fn install_done(r: Result<(), install::Failed>) -> i32 {
    match r {
        Ok(()) => 0,
        Err(f) => {
            eprintln!("失败：{f}");
            f.kind.code()
        }
    }
}

/// `evershell-host tray-call status|disconnect|revoke <设备编号>|stop`
#[cfg(windows)]
fn tray_call(args: &[String]) -> anyhow::Result<()> {
    use trayipc::TrayRequest;
    let req = match args {
        [a] if a == "status" => TrayRequest::Status,
        [a] if a == "disconnect" => TrayRequest::Disconnect,
        [a] if a == "stop" => TrayRequest::Stop,
        [a, id] if a == "revoke" => TrayRequest::Revoke(id.clone()),
        _ => anyhow::bail!("用法：evershell-host tray-call status|disconnect|revoke <设备编号>|stop"),
    };
    println!("{:?}", trayipc::ask(&req)?);
    Ok(())
}

/// airhand 被控端的源文件（vendor/airhand/airhand-host/src）。只列出用到的模块；上游的 `host/mod.rs`
/// （`HostService`：配置文件、托盘、控制码的保存缠在一起）不用，换成这里的 `host` 和 `shim::host_fns`。
/// 上游代码的警告不归我们管（升级时整目录比对，不在里面改）
#[cfg(windows)]
#[path = "../../../vendor/airhand/airhand-host/src"]
#[allow(warnings, clippy::all, clippy::pedantic, clippy::nursery)]
mod upstream {
    pub mod clipboard;
    pub mod clipfiles;
    pub mod sysinfo;

    /// 上游的 `host/` 目录：采集、编码、注入、声音、指针、会话
    pub mod host {
        pub(crate) mod audio;
        pub mod capture;
        pub(crate) mod clock;
        mod cursor;
        pub(crate) mod desktop;
        /// 上游的 `device_action.rs` 换成收紧过的替身（见 shim/device_action.rs）。写在这里是为了把 `host` 内部的
        /// `ending::lock_now` 交给它
        pub(crate) mod device_action {
            pub(crate) async fn run(
                action: airhand_proto::handshake::DeviceAction,
            ) -> airhand_proto::session::DeviceActionStatus {
                crate::shim::device_action::run(action, super::ending::lock_now).await
            }
        }
        pub(crate) mod dock;
        pub mod encoder;
        pub(crate) mod ending;
        mod input;
        mod pace;
        mod pipeline;
        mod power;
        // 上游是私有的 `mod session;`：它的 `HostService` 在同一个模块里调用 `session::run`，我们的在 crate::run
        pub(crate) mod session;
        mod user_process;

        // 替身（见 crate::shim）
        pub(crate) use crate::shim::host_fns::*;
        pub(crate) use crate::shim::{
            annotation, application, camera, gamepad, gate, mic, terminal, virtual_display,
        };
    }
}

#[cfg(windows)]
mod agent;
#[cfg(windows)]
mod common;
#[cfg(windows)]
mod display;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod ipc;
#[cfg(windows)]
mod logging;
#[cfg(windows)]
mod pack;
#[cfg(windows)]
mod run;
#[cfg(windows)]
mod secure;
#[cfg(windows)]
mod service;
#[cfg(windows)]
mod stats;
#[cfg(windows)]
mod trayipc;
#[cfg(windows)]
mod vault;
#[cfg(windows)]
mod shim;
#[cfg(windows)]
mod state;
#[cfg(windows)]
mod wake;

// 上游代码按 crate 根找的模块
#[cfg(windows)]
use shim::{config, winsvc};
#[cfg(windows)]
use upstream::{clipboard, clipfiles, host, sysinfo};
