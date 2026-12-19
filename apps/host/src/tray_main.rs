//! `evershell-host-tray.exe`：通知区域的图标程序（见 tray.rs）。窗口程序，不开控制台；登录时由 HKLM 的 Run 项启动
//! （`evershell-host install` 登记，`uninstall` 清掉）。
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod trayipc;

#[cfg(windows)]
fn main() {
    std::process::exit(tray::main());
}

#[cfg(not(windows))]
fn main() {
    eprintln!("evershell-host-tray 仅支持 Windows。");
    std::process::exit(2);
}
