//! 桌面端 Rust 侧：把 ssh-core 包成 Tauri 命令。
//! 会话管理（`session`）和保险箱（`secrets`）不依赖 Tauri，可以单独测试。
//! 云同步的加解密命令在 `sync`，完整备份的命令在 `backup`。AI 接入的本机通道在 `ai_channel`，转接模式（`EverShell mcp`）在 `mcp`。
//! 远程桌面（会话管理和命令）在 `rdp`，协议在 crates/rdp-core；它和 Windows 共享剪贴板时读写本机剪贴板在 `clipboard`。
//! SSH 和远程桌面的推送都经 `outlet`（出口），标签换窗口时只换 Channel，连接不动（docs/specs/tab-windows.md）。
//! 标签移出来的会话小窗（建窗口、转交包、备用小窗）在 `session_windows`，其他独立窗口在 `windows`。
//! 主窗口和小窗之间的消息由 Rust 转发、标明真实的发送方（每个窗口一个收件箱），在 `window_msg`。
//! 拖动：标签拖成小窗、小窗拖回主窗口在 `tearoff`，跨窗口拖文件在 `file_drag`，两者共用的指针和屏幕坐标换算在 `pointer`
//! （读指针、认窗口这些系统调用只在 Mac 上有）。
//! Mac 的中文菜单栏（各项的可用状态由各窗口报上来、单击后发给在前面的窗口）在 `menu`。

pub mod ai_channel;
pub mod ai_files;
mod backup;
mod clipboard;
pub mod commands;
mod file_drag;
mod fonts;
#[cfg(target_os = "macos")]
mod h264;
mod local_file;
mod local_import;
pub mod mcp;
mod menu;
pub mod outlet;
mod pointer;
pub mod rdp;
pub mod secrets;
pub mod session;
// 高性能模式：解码、原生视图、声音，那台电脑上的高性能组件（探测、登记、安装）（docs/specs/high-performance-v2.md）
pub mod stream;
mod session_windows;
mod sync;
mod tearoff;
pub mod transfer;
mod unpack;
mod window_msg;
mod windows;

use tauri::{Manager, RunEvent, WindowEvent};

/// 默认的日志级别（`RUST_LOG` 可以覆盖）
pub const LOG_FILTER: &str = "info,airhand_link=error,airhand_proto=error";

pub fn run() {
    // airhand 的协议库（高性能模式）在 info、warn 日志里写控制码、电脑名、中继地址：只留 error（docs/handbook/security.md）
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or(LOG_FILTER)).init();
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default()
        .manage(session::SessionManager::new())
        .manage(rdp::RdpManager::new())
        // 每条 SSH、远程桌面会话的推送出口，记着会话归哪个窗口（标签换窗口用）
        .manage(outlet::Outlets::<tauri::ipc::InvokeResponseBody>::default())
        .manage(transfer::Uploads::default())
        .manage(transfer::Cancels::default())
        .manage(windows::EditorState::default())
        .manage(session_windows::SessionWindows::default())
        // 各窗口的收件箱：窗口间消息由 Rust 转发，网页冒充不了别的窗口
        .manage(window_msg::Mailboxes::default())
        // 拖动：各窗口网页相对外框的偏移、拖出和拖回、跨窗口拖文件
        .manage(pointer::Origins::default())
        .manage(tearoff::Tearoff::default())
        .manage(file_drag::FileDragState::default())
        .manage(sync::SyncState::default())
        .manage(backup::BackupState::default())
        .manage(ai_channel::AiChannel::default())
        // 各窗口报上来的菜单状态（其他系统上没有系统菜单栏，命令照样收，只是没处套用）
        .manage(menu::MenuStates::default())
        // 高性能模式的会话（只有主窗口用）、探测、登记、安装
        .manage(stream::manager::StreamManager::default());
    // 系统菜单栏只在 Mac 上挂：以后的 Windows 版标题栏是自绘的，同一张表放进界面里的「≡」菜单（menu.rs）
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()));
    builder
        .on_window_event(|window, event| match (window.label(), event) {
            (windows::MAIN, WindowEvent::CloseRequested { api, .. }) => {
                windows::on_main_close_requested(window.app_handle(), api);
            }
            (windows::MANAGER, WindowEvent::CloseRequested { api, .. }) => {
                windows::on_manager_close_requested(window, api);
            }
            // 菜单栏换成切到前面的窗口报的状态
            (label, WindowEvent::Focused(true)) => menu::on_focus(window.app_handle(), label),
            // 小窗挪动：左键按着就开始看是不是在拖回主窗口的标签栏；改大小带出来的挪动不算
            (label, WindowEvent::Moved(_)) if label.starts_with(session_windows::PREFIX) => {
                tearoff::on_moved(window.app_handle(), label)
            }
            (label, WindowEvent::Resized(_)) if label.starts_with(session_windows::PREFIX) => {
                tearoff::on_resized(window.app_handle(), label)
            }
            (label, WindowEvent::Destroyed) => {
                // 窗口没了，归它的会话一起关掉（正在移动的不归任何窗口，由暂停计时收尾）
                commands::close_owned(window.app_handle(), label);
                // 高性能模式：断开它的会话、放掉它的原生视图
                stream::manager::on_window_destroyed(window.app_handle(), label);
                // 它没写完的备份暂存（解开的机密）也清掉
                window.state::<backup::BackupState>().discard(label);
                menu::on_destroyed(window.app_handle(), label);
                // 拖动收尾：停掉跟着它的线程、放给它的文件作废（先于删收件箱，收尾的消息还能送到别的窗口）
                tearoff::on_destroyed(window.app_handle(), label);
                file_drag::on_destroyed(window.app_handle(), label);
                pointer::on_destroyed(window.app_handle(), label);
                window_msg::on_destroyed(window.app_handle(), label);
                windows::on_window_destroyed(window.app_handle(), label)
            }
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
            commands::sftp_copy_between,
            commands::session_detach,
            commands::session_attach,
            commands::session_stats,
            commands::save_download,
            commands::import_find_local,
            commands::import_find_local_commands,
            commands::local_pick_key_file,
            fonts::local_monospace_fonts,
            commands::key_inspect,
            commands::secret_get,
            commands::secret_set,
            commands::secret_set_if,
            commands::secret_remove,
            clipboard::clipboard_read_text,
            clipboard::clipboard_read,
            clipboard::clipboard_write_text,
            rdp::rdp_connect,
            rdp::rdp_connect_cancel,
            rdp::rdp_input,
            rdp::rdp_type_text,
            rdp::rdp_resize,
            rdp::rdp_clipboard,
            rdp::rdp_ack,
            rdp::rdp_stats,
            rdp::rdp_close,
            stream::manager::stream_connect,
            stream::manager::stream_connect_cancel,
            stream::manager::stream_input,
            stream::manager::stream_type_text,
            stream::manager::stream_set_clipboard,
            stream::manager::stream_set_clipboard_image,
            stream::manager::stream_set_clipboard_files,
            stream::manager::stream_clear_clipboard_files,
            stream::manager::stream_receive_clipboard_images,
            stream::manager::stream_stop_clipboard,
            stream::manager::stream_apply_settings,
            stream::manager::stream_set_view,
            stream::manager::stream_stats,
            stream::manager::stream_close,
            stream::manager::stream_local_display,
            stream::manager::stream_display_watch,
            stream::manager::stream_display_unwatch,
            stream::host::stream_probe,
            stream::host::stream_probe_cancel,
            stream::host::stream_enroll,
            stream::host::stream_enroll_cancel,
            stream::host::stream_remote_display,
            stream::host::stream_set_remote_display,
            stream::host::stream_revoke_self,
            stream::host::installer::stream_host_version,
            stream::host::installer::stream_save_installer,
            stream::host::installer::stream_host_job,
            stream::host::installer::stream_host_job_cancel,
            stream::host::handover::stream_hand_over,
            stream::host::handover::stream_hand_over_cancel,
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
            backup::backup_seal,
            backup::backup_open,
            backup::backup_existing_secrets,
            backup::backup_apply_secrets,
            backup::backup_discard,
            backup::backup_pick_file,
            windows::editor_window_open,
            windows::editor_set_dirty,
            windows::editor_quit,
            windows::manager_window_open,
            windows::manager_window_preload,
            windows::ai_window_open,
            windows::window_hide,
            windows::main_window_focus,
            windows::main_close_confirmed,
            session_windows::session_window_open,
            session_windows::session_window_give,
            session_windows::session_window_take,
            session_windows::session_window_return,
            session_windows::session_window_reclaim,
            session_windows::session_return_take,
            session_windows::session_return_done,
            session_windows::session_window_focus,
            session_windows::session_window_preload,
            window_msg::window_msg_inbox,
            window_msg::window_msg_send,
            pointer::window_origin,
            tearoff::tearoff_zone,
            tearoff::tearoff_begin,
            tearoff::tearoff_end,
            file_drag::file_drag_begin,
            file_drag::file_drag_cancel,
            file_drag::file_drag_take,
            ai_channel::ai_channel_set_enabled,
            ai_channel::ai_reply,
            ai_channel::ai_helper_path,
            menu::menu_state,
        ])
        .build(context)
        .expect("Tauri 启动失败")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<ai_channel::AiChannel>().cleanup();
                // 高性能会话不等收尾（只发断开），免得退出卡住
                app.state::<stream::manager::StreamManager>().shutdown();
            }
        });
}
