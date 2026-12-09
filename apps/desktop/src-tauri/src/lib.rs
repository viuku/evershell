//! 桌面端 Rust 侧：把 ssh-core 包成 Tauri 命令。
//! 会话管理（`session`）和保险箱（`secrets`）不依赖 Tauri，可以单独测试。
//! 云同步的加解密命令在 `sync`。AI 接入的本机通道在 `ai_channel`，转接模式（`EverShell mcp`）在 `mcp`。
//! 远程桌面（会话管理和命令）在 `rdp`，协议在 crates/rdp-core；它和 Windows 共享剪贴板时读写本机剪贴板在 `clipboard`。
//! 调试版（Mac）另有拖动实验 `lab`（标签拖成独立窗口的风险实验，用完删）。

pub mod ai_channel;
pub mod ai_files;
mod clipboard;
mod commands;
// 拖动实验只在 Mac 的调试版里有，下面用到它的地方都带同样的 cfg（src/lab.rs，任务 11 删）
#[cfg(all(debug_assertions, target_os = "macos"))]
mod lab;
mod local_file;
mod local_import;
pub mod mcp;
pub mod rdp;
pub mod secrets;
pub mod session;
mod sync;
pub mod transfer;
mod unpack;
mod windows;

use tauri::{Manager, RunEvent, WindowEvent};

pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let context = tauri::generate_context!();
    tauri::Builder::default()
        .manage(session::SessionManager::new())
        .manage(rdp::RdpManager::new())
        .manage(transfer::Uploads::default())
        .manage(transfer::Cancels::default())
        .manage(windows::EditorState::default())
        .manage(sync::SyncState::default())
        .manage(ai_channel::AiChannel::default())
        .on_window_event(|window, event| match (window.label(), event) {
            (windows::MAIN, WindowEvent::CloseRequested { api, .. }) => {
                windows::on_main_close_requested(window.app_handle(), api);
            }
            (windows::MANAGER, WindowEvent::CloseRequested { api, .. }) => {
                windows::on_manager_close_requested(window, api);
            }
            #[cfg(all(debug_assertions, target_os = "macos"))]
            (label, WindowEvent::Moved(_)) if label.starts_with(lab::PROBE_PREFIX) => lab::on_moved(window),
            (label, WindowEvent::Destroyed) => windows::on_window_destroyed(window.app_handle(), label),
            _ => {}
        })
        .setup(|app| {
            // 保险箱放应用数据目录；钥匙串条目的服务名用应用标识，和数据目录一致
            let path = app.path().app_data_dir()?.join("vault.json");
            let keychain = secrets::SystemKeychain::new(app.config().identifier.clone());
            app.manage(secrets::Secrets::new(path, keychain));
            // 转接模式不启动 Tauri，自己算应用数据目录找套接字，要和 Tauri 算的一样
            #[cfg(all(debug_assertions, unix))]
            debug_assert_eq!(ai_channel::app_data_dir(), app.path().app_data_dir().ok(), "AI 接入的应用数据目录和 Tauri 的不一致");
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::register(app)?;
            #[cfg(debug_assertions)]
            windows::open_from_env(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ssh_connect,
            commands::ssh_connect_cancel,
            commands::ssh_auth_answer,
            commands::ssh_write,
            commands::ssh_ack,
            commands::ssh_resize,
            commands::ssh_close,
            commands::ssh_monitor_start,
            commands::ssh_monitor_stop,
            commands::ssh_monitor_detail,
            commands::ssh_system_info,
            commands::sftp_home,
            commands::sftp_list,
            commands::sftp_mkdir,
            commands::sftp_remove,
            commands::sftp_rename,
            commands::sftp_stat,
            commands::sftp_read,
            commands::sftp_upload_begin,
            commands::sftp_upload_chunk,
            commands::sftp_upload_finish,
            commands::sftp_upload_abort,
            commands::sftp_download,
            commands::sftp_download_dir,
            commands::sftp_pack_download,
            commands::sftp_transfer_cancel,
            commands::reveal_in_folder,
            commands::sftp_chmod,
            commands::ssh_remove_fast,
            commands::ssh_copy,
            commands::save_download,
            commands::import_find_local,
            commands::import_find_local_commands,
            commands::local_pick_key_file,
            commands::key_inspect,
            commands::secret_get,
            commands::secret_set,
            commands::secret_set_if,
            commands::secret_remove,
            clipboard::clipboard_read_text,
            clipboard::clipboard_write_text,
            rdp::rdp_connect,
            rdp::rdp_connect_cancel,
            rdp::rdp_input,
            rdp::rdp_type_text,
            rdp::rdp_resize,
            rdp::rdp_clipboard,
            rdp::rdp_ack,
            rdp::rdp_close,
            sync::sync_device_name,
            sync::sync_derive,
            sync::sync_wrap_key,
            sync::sync_adopt_key,
            sync::sync_seal,
            sync::sync_open,
            sync::sync_secret_digests,
            sync::sync_seal_secret,
            sync::sync_open_secret,
            sync::sync_move_secret,
            sync::sync_key_check,
            sync::sync_known_host_ids,
            windows::editor_window_open,
            windows::editor_set_dirty,
            windows::editor_quit,
            windows::manager_window_open,
            windows::manager_window_preload,
            windows::ai_window_open,
            windows::window_hide,
            windows::main_window_focus,
            windows::main_close_confirmed,
            ai_channel::ai_channel_set_enabled,
            ai_channel::ai_reply,
            ai_channel::ai_helper_path,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_info,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_zone,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_log,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_coord,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_probe_open,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_probe_move,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_probe_stop,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_follow_start,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_follow_up,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            lab::lab_q3_arm,
        ])
        .build(context)
        .expect("Tauri 启动失败")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<ai_channel::AiChannel>().cleanup();
            }
        });
}
