//! 热键绑定跨窗口持久化（避免各 WebView localStorage 不一致）

use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(_) => {
            let base = std::env::var("LOCALAPPDATA")
                .or_else(|_| std::env::var("APPDATA"))
                .map_err(|e| format!("app data env: {e}"))?;
            PathBuf::from(base).join("com.yourcomputer.desktop")
        }
    };
    fs::create_dir_all(&dir).map_err(|e| format!("create app data: {e}"))?;
    Ok(dir.join("hotkeys.json"))
}

#[tauri::command]
pub fn save_hotkey_state(app: AppHandle, json: String) -> Result<(), String> {
    let raw = json.trim();
    if raw.is_empty() {
        return Err("热键状态为空".into());
    }
    // 校验 JSON
    let _: Value = serde_json::from_str(raw).map_err(|e| format!("热键 JSON 无效: {e}"))?;
    let path = state_path(&app)?;
    fs::write(&path, raw).map_err(|e| format!("写入热键状态失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn load_hotkey_state(app: AppHandle) -> Result<String, String> {
    let path = state_path(&app)?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path).map_err(|e| format!("读取热键状态失败: {e}"))
}
