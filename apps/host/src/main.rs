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
//!   日志（logging、stats）、叫醒显示器（wake）、剪贴板里的文件经图标程序读写（clippipe，借自上游 `winsvc/clip.rs` 改写）、
//!   服务启动时拉起图标程序（tray_launch）、把远程桌面的会话接到屏幕上（handover）。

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

/// 命令行入口：`--service`、`--agent`、`--handover-probe` 给服务管理器和服务用；其余给人用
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
        // 服务在远程桌面会话里以登录用户的身份起的一次性小进程（见 handover.rs）
        Some(handover::PROBE_ARG) => handover::probe_main(rest),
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
        /// 锁屏（上游 `host` 内部的 `ending::lock_now`），给 crate::lockscreen 用
        pub(crate) mod lock_screen {
            pub(crate) fn now() -> bool {
                super::ending::lock_now()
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
/// 剪贴板里的文件经图标程序读写（会话进程这一侧用 `agent`，`tray` 一侧编进图标程序）。同一份文件两个程序都编，
/// 各自只用一半
#[cfg(windows)]
#[allow(dead_code)]
mod clippipe;
#[cfg(windows)]
mod common;
/// 只许系统和管理员动的目录：建、打开、核对（和安装包共用）
#[cfg(windows)]
mod dirs;
#[cfg(windows)]
mod display;
/// 把远程桌面的会话接到屏幕上：碰系统接口的那一层（能不能接由 hp-host 的 `handover` 决定）
#[cfg(windows)]
mod handover;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod ipc;
/// 断开时锁屏：真正锁的那一下（什么时候锁由 hp-host 的 `EndLock` 决定）
#[cfg(windows)]
mod lockscreen;
#[cfg(windows)]
mod logging;
#[cfg(windows)]
mod pack;
/// 和普通身份的进程之间的命名管道：访问控制、建实例、打开时核对所有者（图标程序的通道、剪贴板文件、命令行共用）
#[cfg(windows)]
mod pipesec;
/// 服务里一问一答的管道的服务端：重试、先核对再读、各种上限（图标程序的通道、命令行共用）
#[cfg(windows)]
mod pipeserve;
/// 以管理员或系统身份运行 Windows 自带的命令行工具
#[cfg(windows)]
mod ps;
#[cfg(windows)]
mod run;
/// 所有者和访问控制符不符合要求（纯函数，Mac 上也测）
#[cfg(any(windows, test))]
mod sddl;
#[cfg(windows)]
mod secure;
#[cfg(windows)]
mod service;
/// 状态目录：安装时怎么建、已有的能不能用，服务启动时怎么核对
#[cfg(windows)]
mod statedir;
#[cfg(any(windows, test))]
mod staterule;
#[cfg(windows)]
mod stats;
#[cfg(windows)]
mod throttle;
#[cfg(windows)]
mod tray_launch;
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
