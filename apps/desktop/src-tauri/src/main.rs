// Windows 上 release 版不要弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `EverShell mcp`：AI 客户端启动的转接模式，不开窗口、不碰钥匙串（src/mcp.rs）
    if std::env::args_os().nth(1).is_some_and(|a| a == "mcp") {
        evershell_desktop_lib::mcp::run()
    }
    evershell_desktop_lib::run()
}
