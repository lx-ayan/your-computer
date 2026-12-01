mod disk_cache;
mod drives;
mod favorites;
mod fs_info;
mod fs_list;
mod fs_ops;
mod icons;
mod lan;
mod open_with;
mod ntfs_index;
mod recycle_bin;
mod search;
mod special;
mod tags;
mod hotkey_store;
mod vibrancy;

use tauri::{Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                disk_cache::init(dir);
            } else if let Ok(base) = std::env::var("LOCALAPPDATA")
                .or_else(|_| std::env::var("APPDATA"))
            {
                disk_cache::init(std::path::PathBuf::from(base).join("your-computer-ui"));
            }
            let db = favorites::init_db(app.handle())?;
            app.manage(db);

            if let Some(win) = app.get_webview_window("main") {
                vibrancy::apply_main_window_effects(&win);
            }

            // 启动即后台建 MFT 索引，避免第一次点搜索才开始扫盘
            ntfs_index::spawn_build_if_needed();

            lan::init(app.handle().clone());

            Ok(())
        })
        // 主窗关闭改为隐藏保活；热键窗可真实关闭以释放内存
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            drives::list_drives,
            fs_list::list_dir,
            icons::get_shell_icons,
            icons::get_shell_icon,
            fs_info::get_item_info,
            open_with::list_open_with,
            fs_ops::create_folder,
            fs_ops::create_file,
            fs_ops::rename_path,
            fs_ops::duplicate_path,
            fs_ops::move_path,
            fs_ops::copy_into,
            fs_ops::trash_path,
            recycle_bin::peek_recycle_bin,
            recycle_bin::list_recycle_bin,
            recycle_bin::restore_recycle_bin_item,
            recycle_bin::delete_recycle_bin_item,
            recycle_bin::empty_recycle_bin,
            fs_ops::compress_zip,
            fs_ops::open_path,
            fs_ops::open_in_terminal,
            fs_ops::reveal_in_explorer,
            fs_ops::pin_quick_access,
            fs_ops::share_path,
            fs_ops::open_with_picker,
            fs_ops::read_image_data_url,
            fs_ops::path_exists,
            fs_ops::read_text_file,
            fs_ops::write_text_file,
            fs_ops::read_file_base64,
            fs_ops::write_file_base64,
            fs_ops::pick_open_files,
            fs_ops::pick_any_file,
            fs_ops::pick_folder,
            fs_ops::pick_app,
            fs_ops::run_shell_command,
            hotkey_store::save_hotkey_state,
            hotkey_store::load_hotkey_state,
            fs_ops::pick_save_file,
            fs_ops::print_html_document,
            fs_ops::open_ms_store_search,
            vibrancy::apply_window_acrylic,
            special::get_special_folder,
            special::list_recents,
            special::list_applications,
            special::get_local_ip,
            favorites::list_favorite_folders,
            favorites::create_favorite_folder,
            favorites::list_favorites,
            favorites::add_favorite,
            favorites::remove_favorite,
            favorites::rename_favorite_folder,
            favorites::delete_favorite_folder,
            tags::list_item_tags,
            tags::set_item_tag,
            tags::list_items_by_tag,
            search::search_drive,
            search::warmup_search_index,
            search::rebuild_search_index,
            search::search_index_status,
            search::list_search_volumes,
            lan::lan_get_status,
            lan::lan_set_enabled,
            lan::lan_update_profile,
            lan::lan_list_peers,
            lan::lan_get_share_dir,
            lan::lan_respond_offer,
            lan::lan_get_pending_offer,
            lan::lan_send_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
