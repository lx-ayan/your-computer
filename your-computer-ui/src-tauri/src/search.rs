//! 全盘文件名搜索 — NTFS MFT 内存索引（见 documents/everything-rust-prompt.md）

use crate::ntfs_index::{self, SearchHitOut};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub name: String,
    pub path: String,
    pub parent: String,
    pub kind: String,
    pub kind_label: String,
    pub size: String,
    pub opened_at: String,
    pub score: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_data_url: Option<String>,
}

impl From<SearchHitOut> for SearchHit {
    fn from(h: SearchHitOut) -> Self {
        Self {
            id: h.id,
            name: h.name,
            path: h.path,
            parent: h.parent,
            kind: h.kind,
            kind_label: h.kind_label,
            size: h.size,
            opened_at: h.opened_at,
            score: h.score,
            icon_data_url: None,
        }
    }
}

/// 打开搜索窗时立刻调用：后台线程建索引，立即返回，不挡主进程。
#[tauri::command]
pub fn warmup_search_index() -> serde_json::Value {
    ntfs_index::spawn_build_if_needed();
    ntfs_index::status_json()
}

/// 搜索已索引卷。索引未就绪时立刻返回错误码 INDEXING，绝不在此线程读 MFT。
#[tauri::command]
pub async fn search_drive(
    query: String,
    limit: Option<u32>,
) -> Result<Vec<SearchHit>, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.unwrap_or(200).clamp(20, 500) as usize;

    if !ntfs_index::is_ready() {
        ntfs_index::spawn_build_if_needed();
        return Err("INDEXING".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        ntfs_index::with_manager(|mgr| {
            let hits = mgr.search(&q, limit);
            hits.into_iter().map(SearchHit::from).collect::<Vec<_>>()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 后台强制重建全部 NTFS 卷索引
#[tauri::command]
pub fn rebuild_search_index() -> serde_json::Value {
    ntfs_index::spawn_rebuild();
    ntfs_index::status_json()
}

/// 索引状态（卷 / 条数 / 内存 / 是否构建中）
#[tauri::command]
pub fn search_index_status() -> serde_json::Value {
    ntfs_index::status_json()
}

#[tauri::command]
pub fn list_search_volumes() -> Result<Vec<ntfs_index::VolumeInfo>, String> {
    ntfs_index::list_volumes()
}
