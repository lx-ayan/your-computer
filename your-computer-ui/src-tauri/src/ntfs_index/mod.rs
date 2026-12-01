//! NTFS MFT 内存索引（Everything 性能来源）
//!
//! 硬约束：
//! 1. FSCTL_ENUM_USN_DATA 读 MFT，禁止目录遍历作为主路径
//! 2. 只存 {file_id, parent_id, name}，路径按需沿 parent_id 回溯
//! 3. 查询为内存线性扫描（小写子串 / 多词 AND）
//! 4. 结果只拼装前 N 条路径

mod build;
mod query;
mod volume;

pub use build::{index_status, IndexManager};
pub use query::SearchHitOut;
pub use volume::{list_volumes, VolumeInfo};

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;
use std::thread;

pub static INDEX: RwLock<Option<IndexManager>> = RwLock::new(None);
static BUILDING: AtomicBool = AtomicBool::new(false);

pub fn is_building() -> bool {
    BUILDING.load(Ordering::SeqCst)
}

pub fn is_ready() -> bool {
    INDEX
        .read()
        .ok()
        .and_then(|g| g.as_ref().map(|m| !m.indexes.is_empty()))
        .unwrap_or(false)
}

pub fn with_manager<R>(f: impl FnOnce(&IndexManager) -> R) -> Result<R, String> {
    let guard = INDEX.read().map_err(|e| e.to_string())?;
    match guard.as_ref() {
        Some(mgr) => Ok(f(mgr)),
        None => {
            drop(guard);
            let empty = IndexManager::new();
            Ok(f(&empty))
        }
    }
}

pub fn with_manager_mut<R>(f: impl FnOnce(&mut IndexManager) -> R) -> Result<R, String> {
    let mut guard = INDEX.write().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(IndexManager::new());
    }
    Ok(f(guard.as_mut().unwrap()))
}

/// 后台线程构建 MFT 索引，不占用 Tauri 主线程 / 命令线程。
pub fn spawn_build_if_needed() {
    if is_ready() {
        return;
    }
    spawn_build(false);
}

/// 强制重建（后台）。
pub fn spawn_rebuild() {
    spawn_build(true);
}

fn spawn_build(force: bool) {
    if !force && is_ready() && !is_building() {
        return;
    }
    if BUILDING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let _ = thread::Builder::new()
        .name("ntfs-index-build".into())
        .spawn(move || {
            let mut volumes = match list_volumes() {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("[ntfs_index] list volumes failed: {err}");
                    BUILDING.store(false, Ordering::SeqCst);
                    return;
                }
            };
            // 系统盘优先，建好即可搜，不必等全部卷
            volumes.sort_by(|a, b| {
                let pri = |l: char| if l == 'C' { 0 } else { 1 };
                pri(a.letter)
                    .cmp(&pri(b.letter))
                    .then_with(|| a.letter.cmp(&b.letter))
            });

            let _ = with_manager_mut(|mgr| {
                mgr.volumes = volumes.clone();
                if force {
                    mgr.indexes.clear();
                    mgr.compat_warn.clear();
                    mgr.last_error = None;
                }
            });

            for vol in volumes {
                if !vol.ntfs {
                    let _ = with_manager_mut(|mgr| {
                        mgr.compat_warn.push(format!(
                            "{} 为 {}，兼容模式暂不索引（仅 NTFS 可走 MFT）",
                            vol.root, vol.fs_name
                        ));
                    });
                    continue;
                }
                if !force {
                    let already = INDEX
                        .read()
                        .ok()
                        .and_then(|g| g.as_ref().map(|m| m.indexes.iter().any(|i| i.volume == vol.letter)))
                        .unwrap_or(false);
                    if already {
                        continue;
                    }
                }
                match build::build_one(vol.letter) {
                    Ok(idx) => {
                        let letter = idx.volume;
                        let count = idx.entry_count;
                        let _ = with_manager_mut(|mgr| {
                            mgr.indexes.retain(|i| i.volume != letter);
                            mgr.indexes.push(idx);
                            mgr.last_error = None;
                        });
                        eprintln!("[ntfs_index] {letter}: ready ({count} entries), searchable");
                    }
                    Err(e) => {
                        let msg = format!("{} 索引失败 — {e}", vol.root);
                        eprintln!("[ntfs_index] {msg}");
                        let _ = with_manager_mut(|mgr| {
                            mgr.compat_warn.push(msg.clone());
                            mgr.last_error = Some(msg);
                        });
                    }
                }
            }

            BUILDING.store(false, Ordering::SeqCst);
            eprintln!("[ntfs_index] background build finished");
        });
}

pub fn status_json() -> serde_json::Value {
    let building = is_building();
    let snapshot = INDEX.read().ok().and_then(|g| g.as_ref().map(index_status));
    match snapshot {
        Some(mut v) => {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("building".into(), serde_json::json!(building));
                obj.insert("ready".into(), serde_json::json!(is_ready()));
            }
            v
        }
        None => serde_json::json!({
            "building": building,
            "ready": false,
            "volumes": [],
            "indexedVolumes": [],
            "entryCount": 0,
            "memBytes": 0,
            "warnings": [],
            "lastError": null,
        }),
    }
}
