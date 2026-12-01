//! 桌面 → 移动端投送（HTTP 收件箱）
//!
//! 手机注册后出现在 peer 列表；投送时写入待确认 offer，
//! 手机轮询 → 接受/拒绝 → 接受后拉取文件。

use super::{
    emit_peers, lan, new_id, now_ms, wait_accept, LanIncomingOffer, LanPeer, ACCEPT_TIMEOUT_SECS,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::time::Duration;

const MOBILE_TTL_MS: u64 = 45_000;

#[derive(Debug, Clone)]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub last_seen_ms: u64,
}

pub struct MobileOutboundOffer {
    pub offer: LanIncomingOffer,
    pub device_id: String,
    pub path: PathBuf,
    pub accept_tx: Mutex<Option<Sender<bool>>>,
    pub downloaded_tx: Mutex<Option<Sender<()>>>,
    pub accepted: AtomicBool,
}

#[derive(Default)]
pub struct MobileState {
    pub devices: HashMap<String, MobileDevice>,
    pub outbound: HashMap<String, MobileOutboundOffer>,
}

static MOBILE: std::sync::OnceLock<Mutex<MobileState>> = std::sync::OnceLock::new();

fn mobile() -> &'static Mutex<MobileState> {
    MOBILE.get_or_init(|| Mutex::new(MobileState::default()))
}

pub fn clear_all() {
    if let Ok(mut st) = mobile().lock() {
        st.devices.clear();
        st.outbound.clear();
    }
}

fn prune_devices(map: &mut HashMap<String, MobileDevice>) {
    let cutoff = now_ms().saturating_sub(MOBILE_TTL_MS);
    map.retain(|_, d| d.last_seen_ms >= cutoff);
}

pub fn register_device(id: String, name: String, ip: String) -> MobileDevice {
    let id = if id.trim().is_empty() {
        new_id()
    } else {
        id.trim().to_string()
    };
    let name = {
        let t = name.trim();
        if t.is_empty() {
            format!("手机 ({ip})")
        } else {
            t.to_string()
        }
    };
    let device = MobileDevice {
        id: id.clone(),
        name: name.clone(),
        ip: ip.clone(),
        last_seen_ms: now_ms(),
    };
    {
        let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
        prune_devices(&mut st.devices);
        st.devices.insert(id.clone(), device.clone());
    }
    // 同步进 peers，方便桌面投送列表展示
    {
        let peer = LanPeer {
            id: id.clone(),
            name,
            avatar_data_url: None,
            ip,
            port: 0, // 0 = 移动端（走 HTTP 收件箱，不走 TCP 5252）
            last_seen_ms: device.last_seen_ms,
            kind: "mobile".into(),
        };
        let mut map = lan().peers.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(peer.id.clone(), peer);
    }
    if let Some(app) = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        emit_peers(&app);
    }
    device
}

pub fn touch_device(device_id: &str, ip: &str) {
    let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(d) = st.devices.get_mut(device_id) {
        d.last_seen_ms = now_ms();
        if !ip.is_empty() {
            d.ip = ip.to_string();
        }
    }
}

pub fn find_mobile_by_ip(ip: &str) -> Option<MobileDevice> {
    let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    prune_devices(&mut st.devices);
    let ip = ip.trim();
    st.devices
        .values()
        .filter(|d| d.ip == ip)
        .max_by_key(|d| d.last_seen_ms)
        .cloned()
}

pub fn find_mobile_by_id(id: &str) -> Option<MobileDevice> {
    let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    prune_devices(&mut st.devices);
    st.devices.get(id).cloned()
}

pub fn is_mobile_peer_port(port: u16) -> bool {
    port == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileOfferDto {
    pub offer_id: String,
    pub file_name: String,
    pub size: u64,
    pub from_id: String,
    pub from_name: String,
    pub from_ip: String,
    pub expires_at_ms: u64,
}

pub fn list_pending_offers(device_id: &str, client_ip: &str) -> Vec<MobileOfferDto> {
    let now = now_ms();
    let st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    // 同时按 deviceId 与客户端 IP 匹配，避免手机重装/缓存导致 id 对不上
    let matched_ids: std::collections::HashSet<String> = st
        .devices
        .values()
        .filter(|d| d.id == device_id || (!client_ip.is_empty() && d.ip == client_ip))
        .map(|d| d.id.clone())
        .collect();
    let mut ids = matched_ids;
    if !device_id.is_empty() {
        ids.insert(device_id.to_string());
    }
    let mut list: Vec<MobileOfferDto> = st
        .outbound
        .values()
        .filter(|o| ids.contains(&o.device_id))
        .filter(|o| !o.accepted.load(Ordering::SeqCst))
        .filter(|o| o.offer.expires_at_ms >= now)
        .filter(|o| o.accept_tx.lock().map(|g| g.is_some()).unwrap_or(false))
        .map(|o| MobileOfferDto {
            offer_id: o.offer.offer_id.clone(),
            file_name: o.offer.file_name.clone(),
            size: o.offer.size,
            from_id: o.offer.from_id.clone(),
            from_name: o.offer.from_name.clone(),
            from_ip: o.offer.from_ip.clone(),
            expires_at_ms: o.offer.expires_at_ms,
        })
        .collect();
    list.sort_by(|a, b| a.expires_at_ms.cmp(&b.expires_at_ms));
    list
}

/// 桌面投送到已注册手机：等待接受，再等待对方拉取文件
pub fn send_file_to_mobile(device: &MobileDevice, path: &Path) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取文件失败: {e}"))?;
    let size = meta.len();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let profile = lan()
        .profile
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let offer_id = new_id();
    let offer = LanIncomingOffer {
        offer_id: offer_id.clone(),
        file_name,
        size,
        from_id: profile.id,
        from_name: profile.name,
        from_ip: super::local_ipv4().unwrap_or_else(|| "未知".into()),
        expires_at_ms: now_ms() + ACCEPT_TIMEOUT_SECS * 1000,
    };

    let (accept_tx, accept_rx) = mpsc::channel::<bool>();
    let (done_tx, done_rx) = mpsc::channel::<()>();
    {
        let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
        st.outbound.insert(
            offer_id.clone(),
            MobileOutboundOffer {
                offer,
                device_id: device.id.clone(),
                path: path.to_path_buf(),
                accept_tx: Mutex::new(Some(accept_tx)),
                downloaded_tx: Mutex::new(Some(done_tx)),
                accepted: AtomicBool::new(false),
            },
        );
    }

    let accepted = wait_accept(&accept_rx, Duration::from_secs(ACCEPT_TIMEOUT_SECS));
    if !accepted {
        let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
        st.outbound.remove(&offer_id);
        return Err("对方已拒绝或超时".into());
    }

    // 等待手机拉取文件（最长 30 分钟）
    let downloaded = match done_rx.recv_timeout(Duration::from_secs(60 * 30)) {
        Ok(()) => true,
        Err(_) => false,
    };
    {
        let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
        st.outbound.remove(&offer_id);
    }
    if !downloaded {
        return Err("对方接受后未完成下载".into());
    }
    Ok(())
}

pub fn respond_offer(offer_id: &str, accept: bool) -> Result<(), String> {
    let st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = st.outbound.get(offer_id) else {
        return Err("投送请求已过期或不存在".into());
    };
    if accept {
        entry.accepted.store(true, Ordering::SeqCst);
    }
    let tx = entry
        .accept_tx
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let Some(tx) = tx else {
        return Err("投送请求已结束".into());
    };
    tx.send(accept)
        .map_err(|_| "投送请求已结束".to_string())?;
    if !accept {
        // 拒绝后即可清理
        drop(st);
        let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
        st.outbound.remove(offer_id);
    }
    Ok(())
}

pub fn take_offer_file_path(offer_id: &str) -> Result<(PathBuf, String, u64), String> {
    let st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = st.outbound.get(offer_id) else {
        return Err("投送不存在或已结束".into());
    };
    if !entry.accepted.load(Ordering::SeqCst) {
        return Err("尚未接受该投送".into());
    }
    Ok((
        entry.path.clone(),
        entry.offer.file_name.clone(),
        entry.offer.size,
    ))
}

pub fn mark_offer_downloaded(offer_id: &str) {
    let st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = st.outbound.get(offer_id) {
        if let Some(tx) = entry
            .downloaded_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
    }
}

pub fn stream_offer_file(stream: &mut TcpStream, offer_id: &str) -> Result<(), String> {
    let (path, file_name, _size) = take_offer_file_path(offer_id)?;
    if !path.is_file() {
        return Err("源文件已不存在".into());
    }
    let mut file = File::open(&path).map_err(|e| format!("打开失败: {e}"))?;
    let meta = file.metadata().map_err(|e| format!("读取元数据失败: {e}"))?;
    let len = meta.len();
    let safe = file_name.replace('"', "");
    let header = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: application/octet-stream\r\n\
         Content-Length: {len}\r\n\
         Content-Disposition: attachment; filename=\"{safe}\"\r\n\
         Connection: close\r\n\
         Access-Control-Allow-Origin: *\r\n\
         \r\n"
    );
    stream
        .write_all(header.as_bytes())
        .map_err(|e| format!("写头失败: {e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        stream
            .write_all(&buf[..n])
            .map_err(|e| format!("发送失败: {e}"))?;
    }
    stream.flush().map_err(|e| format!("flush 失败: {e}"))?;
    mark_offer_downloaded(offer_id);
    Ok(())
}

/// 供 list_peers 合并：刷新仍在线的手机 peer
pub fn sync_mobile_peers_into(map: &mut HashMap<String, LanPeer>) {
    let mut st = mobile().lock().unwrap_or_else(|e| e.into_inner());
    prune_devices(&mut st.devices);
    let alive: std::collections::HashSet<String> = st.devices.keys().cloned().collect();
    map.retain(|id, p| p.kind != "mobile" || alive.contains(id));
    for d in st.devices.values() {
        map.insert(
            d.id.clone(),
            LanPeer {
                id: d.id.clone(),
                name: d.name.clone(),
                avatar_data_url: None,
                ip: d.ip.clone(),
                port: 0,
                last_seen_ms: d.last_seen_ms,
                kind: "mobile".into(),
            },
        );
    }
}
