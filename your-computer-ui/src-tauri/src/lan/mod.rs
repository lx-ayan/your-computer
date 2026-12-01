//! 局域网发现 + 隔空投送（端口 5252）
//! 移动端通过同端口 HTTP API：/api/info、/api/share

mod http;
mod mobile;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub const LAN_PORT: u16 = 5252;
const ANNOUNCE_INTERVAL_MS: u64 = 2500;
pub(super) const PEER_TTL_MS: u64 = 12_000;
pub(super) const ACCEPT_TIMEOUT_SECS: u64 = 30;
const MAX_AVATAR_UDP: usize = 400;
const MAX_UDP_PACKET: usize = 900;
pub(crate) const MAGIC: &str = "YC_LAN1";
const MULTICAST: Ipv4Addr = Ipv4Addr::new(239, 255, 52, 52);

fn default_peer_kind() -> String {
    "desktop".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeer {
    pub id: String,
    pub name: String,
    pub avatar_data_url: Option<String>,
    pub ip: String,
    pub port: u16,
    pub last_seen_ms: u64,
    /// "desktop" | "mobile"
    #[serde(default = "default_peer_kind")]
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanIncomingOffer {
    pub offer_id: String,
    pub file_name: String,
    pub size: u64,
    pub from_id: String,
    pub from_name: String,
    pub from_ip: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnnounceMsg {
    magic: String,
    kind: String,
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_data_url: Option<String>,
    ip: String,
    port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfferMsg {
    cmd: String,
    offer_id: String,
    file_name: String,
    size: u64,
    from_id: String,
    from_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfferReply {
    cmd: String,
}

struct PendingOffer {
    offer: LanIncomingOffer,
    reply_tx: Sender<bool>,
}

#[derive(Clone)]
struct ProfileSnapshot {
    id: String,
    name: String,
    avatar_data_url: Option<String>,
}

pub(super) struct LanInner {
    enabled: AtomicBool,
    profile: Mutex<ProfileSnapshot>,
    peers: Mutex<HashMap<String, LanPeer>>,
    pending: Mutex<HashMap<String, PendingOffer>>,
    app: Mutex<Option<AppHandle>>,
}

static LAN: OnceLock<Arc<LanInner>> = OnceLock::new();

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(super) fn new_id() -> String {
    let t = now_ms();
    let r = (t.wrapping_mul(0x9E37_79B9) ^ (std::process::id() as u64)).wrapping_add(0xA5A5);
    format!("{t:x}-{r:x}")
}

pub(super) fn local_ipv4() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    Some(ip.to_string())
}

static INSTALL_DIR: OnceLock<PathBuf> = OnceLock::new();

fn install_dir() -> PathBuf {
    if let Some(dir) = INSTALL_DIR.get() {
        return dir.clone();
    }
    resolve_install_dir()
}

fn resolve_install_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.to_path_buf();
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// 安装目录下的 `.share`
pub fn share_dir_path() -> PathBuf {
    install_dir().join(".share")
}

pub fn ensure_share_dir() -> Result<PathBuf, String> {
    let dir = share_dir_path();
    fs::create_dir_all(&dir).map_err(|e| format!("创建 .share 失败: {e}"))?;
    Ok(dir)
}

fn unique_dest(dir: &Path, file_name: &str) -> PathBuf {
    let safe = file_name
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>();
    let name = if safe.trim().is_empty() {
        "received.bin".into()
    } else {
        safe
    };
    let candidate = dir.join(&name);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = Path::new(&name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    for i in 1..10_000 {
        let p = dir.join(format!("{stem} ({i}){ext}"));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem}-{}", now_ms()))
}

pub(super) fn lan() -> &'static Arc<LanInner> {
    LAN.get_or_init(|| {
        Arc::new(LanInner {
            enabled: AtomicBool::new(false),
            profile: Mutex::new(ProfileSnapshot {
                id: new_id(),
                name: "Your Computer".into(),
                avatar_data_url: None,
            }),
            peers: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            app: Mutex::new(None),
        })
    })
}

fn avatar_for_udp(avatar: &Option<String>) -> Option<String> {
    avatar.as_ref().and_then(|a| {
        if a.len() <= MAX_AVATAR_UDP {
            Some(a.clone())
        } else {
            None
        }
    })
}

fn bind_udp() -> Result<UdpSocket, String> {
    use socket2::{Domain, Protocol, Socket, Type};
    let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
        .map_err(|e| format!("LAN UDP socket: {e}"))?;
    let _ = sock.set_reuse_address(true);
    let _ = sock.set_broadcast(true);
    let addr: SocketAddr = format!("0.0.0.0:{LAN_PORT}")
        .parse()
        .map_err(|e| format!("LAN UDP addr: {e}"))?;
    sock.bind(&addr.into())
        .map_err(|e| format!("LAN UDP bind {LAN_PORT} failed: {e}"))?;
    let udp: UdpSocket = sock.into();
    let _ = udp.set_broadcast(true);
    let _ = udp.set_multicast_loop_v4(false);
    let _ = udp.set_multicast_ttl_v4(1);
    let _ = udp.join_multicast_v4(&MULTICAST, &Ipv4Addr::UNSPECIFIED);
    if let Some(ip) = local_ipv4().and_then(|s| s.parse::<Ipv4Addr>().ok()) {
        if !ip.is_loopback() {
            let _ = udp.join_multicast_v4(&MULTICAST, &ip);
        }
    }
    Ok(udp)
}

fn build_announce(kind: &str) -> Option<Vec<u8>> {
    let ip = local_ipv4()?;
    let profile = lan()
        .profile
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let mut msg = AnnounceMsg {
        magic: MAGIC.into(),
        kind: kind.into(),
        id: profile.id,
        name: profile.name,
        avatar_data_url: None,
        ip,
        port: LAN_PORT,
    };
    let mut bytes = serde_json::to_vec(&msg).ok()?;
    if let Some(av) = avatar_for_udp(&profile.avatar_data_url) {
        msg.avatar_data_url = Some(av);
        if let Ok(with_av) = serde_json::to_vec(&msg) {
            if with_av.len() <= MAX_UDP_PACKET {
                bytes = with_av;
            }
        }
    }
    Some(bytes)
}

fn announce_dests() -> Vec<SocketAddr> {
    let mut dests = vec![
        SocketAddr::from((Ipv4Addr::BROADCAST, LAN_PORT)),
        SocketAddr::from((MULTICAST, LAN_PORT)),
    ];
    if let Some(ip) = local_ipv4().and_then(|s| s.parse::<Ipv4Addr>().ok()) {
        let o = ip.octets();
        if !ip.is_loopback() && !ip.is_unspecified() {
            dests.push(SocketAddr::from((
                Ipv4Addr::new(o[0], o[1], o[2], 255),
                LAN_PORT,
            )));
        }
    }
    dests
}

fn send_announce_all(socket: &UdpSocket) {
    let Some(bytes) = build_announce("announce") else {
        return;
    };
    for dest in announce_dests() {
        let _ = socket.send_to(&bytes, dest);
    }
}

fn send_hello_to(socket: &UdpSocket, addr: SocketAddr) {
    let Some(bytes) = build_announce("hello") else {
        return;
    };
    let dest = SocketAddr::from((addr.ip(), LAN_PORT));
    let _ = socket.send_to(&bytes, dest);
}

static FIREWALL_TRIED: AtomicBool = AtomicBool::new(false);

/// Windows：静默跑 netsh，避免弹出黑色控制台窗口
fn try_open_firewall() {
    if FIREWALL_TRIED.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let exe_s = exe.to_string_lossy().to_string();

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        for proto in ["UDP", "TCP"] {
            let _ = std::process::Command::new("netsh")
                .args([
                    "advfirewall",
                    "firewall",
                    "delete",
                    "rule",
                    &format!("name=Your Computer LAN {proto}"),
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            let _ = std::process::Command::new("netsh")
                .args([
                    "advfirewall",
                    "firewall",
                    "add",
                    "rule",
                    &format!("name=Your Computer LAN {proto}"),
                    "dir=in",
                    "action=allow",
                    &format!("protocol={proto}"),
                    &format!("localport={LAN_PORT}"),
                    &format!("program={exe_s}"),
                    "profile=any",
                    "enable=yes",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
    }

    #[cfg(not(windows))]
    {
        let _ = exe_s;
    }
}

fn prune_peers(map: &mut HashMap<String, LanPeer>) {
    let cutoff = now_ms().saturating_sub(PEER_TTL_MS);
    map.retain(|_, p| p.last_seen_ms >= cutoff);
}

pub(super) fn emit_peers(app: &AppHandle) {
    let list = list_peers_inner();
    let _ = app.emit("lan-peers-changed", &list);
}

fn is_own_ip(ip: &str) -> bool {
    if ip.is_empty() || ip == "127.0.0.1" || ip == "0.0.0.0" || ip == "::1" {
        return true;
    }
    if let Some(mine) = local_ipv4() {
        if mine == ip {
            return true;
        }
    }
    false
}

fn list_peers_inner() -> Vec<LanPeer> {
    let state = lan();
    let mut map = state.peers.lock().unwrap_or_else(|e| e.into_inner());
    prune_peers(&mut map);
    mobile::sync_mobile_peers_into(&mut map);
    let self_id = state
        .profile
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .id
        .clone();
    let mut list: Vec<LanPeer> = map
        .values()
        .filter(|p| p.id != self_id)
        // 手机 peer 的 IP 可能是路由器看到的公网/局域网地址；桌面不按 is_own_ip 过滤手机
        .filter(|p| p.kind == "mobile" || !is_own_ip(&p.ip))
        .cloned()
        .collect();
    list.sort_by(|a, b| a.name.cmp(&b.name).then(a.ip.cmp(&b.ip)));
    list
}

fn notify_incoming_offer(app: &AppHandle, offer: &LanIncomingOffer) {
    let _ = app.emit("lan-incoming-offer", offer);
}

fn read_line_json(stream: &mut TcpStream) -> Result<String, String> {
    let line = read_http_line(stream)?;
    Ok(line.trim_end_matches('\r').to_string())
}

pub(super) fn read_http_line(stream: &mut TcpStream) -> Result<String, String> {
    let mut buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    loop {
        let n = stream
            .read(&mut byte)
            .map_err(|e| format!("读取失败: {e}"))?;
        if n == 0 {
            return Err("连接已关闭".into());
        }
        if byte[0] == b'\n' {
            break;
        }
        if buf.len() > 64 * 1024 {
            return Err("报文过大".into());
        }
        buf.push(byte[0]);
    }
    String::from_utf8(buf).map_err(|e| format!("编码错误: {e}"))
}

fn write_line_json(stream: &mut TcpStream, value: &impl Serialize) -> Result<(), String> {
    let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| format!("写入失败: {e}"))?;
    stream.flush().map_err(|e| format!("flush 失败: {e}"))
}

fn handle_incoming_tcp(mut stream: TcpStream, peer_ip: String) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(ACCEPT_TIMEOUT_SECS + 5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(ACCEPT_TIMEOUT_SECS + 5)));

    let line = match read_line_json(&mut stream) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("lan tcp read: {e}");
            return;
        }
    };
    if http::is_http_request_line(&line) {
        http::handle_http(&mut stream, &line, &peer_ip);
        return;
    }
    let msg: OfferMsg = match serde_json::from_str(&line) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("lan offer parse: {e}");
            return;
        }
    };
    if msg.cmd != "offer" {
        return;
    }

    let offer_id = if msg.offer_id.is_empty() {
        new_id()
    } else {
        msg.offer_id.clone()
    };
    let offer = LanIncomingOffer {
        offer_id: offer_id.clone(),
        file_name: msg.file_name,
        size: msg.size,
        from_id: msg.from_id,
        from_name: msg.from_name,
        from_ip: peer_ip,
        expires_at_ms: now_ms() + ACCEPT_TIMEOUT_SECS * 1000,
    };

    let (tx, rx) = mpsc::channel::<bool>();
    {
        let state = lan();
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.insert(
            offer_id.clone(),
            PendingOffer {
                offer: offer.clone(),
                reply_tx: tx,
            },
        );
    }

    if let Some(app) = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        notify_incoming_offer(&app, &offer);
    }

    let accepted = wait_accept(&rx, Duration::from_secs(ACCEPT_TIMEOUT_SECS));
    {
        let state = lan();
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.remove(&offer_id);
    }

    if !accepted {
        let _ = write_line_json(
            &mut stream,
            &OfferReply {
                cmd: "reject".into(),
            },
        );
        return;
    }

    if let Err(e) = write_line_json(
        &mut stream,
        &OfferReply {
            cmd: "accept".into(),
        },
    ) {
        eprintln!("lan accept reply: {e}");
        return;
    }

    let _ = stream.set_read_timeout(Some(Duration::from_secs(60 * 30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60 * 30)));

    let share = match ensure_share_dir() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            return;
        }
    };
    let dest = unique_dest(&share, &offer.file_name);
    let app = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(ref handle) = app {
        let _ = handle.emit(
            "lan-transfer-progress",
            serde_json::json!({
                "offerId": offer.offer_id,
                "received": 0u64,
                "total": offer.size,
            }),
        );
    }
    if let Err(e) = recv_file(
        &mut stream,
        &dest,
        offer.size,
        app.as_ref(),
        &offer.offer_id,
    ) {
        eprintln!("lan recv file: {e}");
        let _ = fs::remove_file(&dest);
        if let Some(handle) = app {
            let _ = handle.emit(
                "lan-transfer-failed",
                serde_json::json!({
                    "offerId": offer.offer_id,
                    "error": e,
                    "fileName": offer.file_name,
                }),
            );
        }
        return;
    }

    crate::fs_list::invalidate_dir_cache(&share.to_string_lossy());
    if let Some(handle) = app {
        let _ = handle.emit(
            "lan-transfer-complete",
            serde_json::json!({
                "offerId": offer.offer_id,
                "path": dest.to_string_lossy(),
                "fileName": offer.file_name,
                "fromName": offer.from_name,
                "shareDir": share.to_string_lossy(),
            }),
        );
    }
}

pub(super) fn wait_accept(rx: &Receiver<bool>, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            return false;
        }
        match rx.recv_timeout(remain.min(Duration::from_millis(200))) {
            Ok(v) => return v,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return false,
        }
    }
}

/// HTTP / 移动端上传：弹接收确认窗，等待用户接受（超时拒绝）
pub(super) fn request_user_accept(
    file_name: &str,
    size: u64,
    from_ip: &str,
    from_name: &str,
) -> (bool, String) {
    let offer_id = new_id();
    let offer = LanIncomingOffer {
        offer_id: offer_id.clone(),
        file_name: file_name.to_string(),
        size,
        from_id: format!("mobile-{from_ip}"),
        from_name: from_name.to_string(),
        from_ip: from_ip.to_string(),
        expires_at_ms: now_ms() + ACCEPT_TIMEOUT_SECS * 1000,
    };

    let (tx, rx) = mpsc::channel::<bool>();
    {
        let state = lan();
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.insert(
            offer_id.clone(),
            PendingOffer {
                offer: offer.clone(),
                reply_tx: tx,
            },
        );
    }

    if let Some(app) = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        notify_incoming_offer(&app, &offer);
    }

    let accepted = wait_accept(&rx, Duration::from_secs(ACCEPT_TIMEOUT_SECS));
    {
        let state = lan();
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.remove(&offer_id);
    }
    (accepted, offer_id)
}

fn recv_file(
    stream: &mut TcpStream,
    dest: &Path,
    size: u64,
    app: Option<&AppHandle>,
    offer_id: &str,
) -> Result<(), String> {
    let mut file = File::create(dest).map_err(|e| format!("创建文件失败: {e}"))?;
    if size == 0 {
        file.flush().map_err(|e| format!("flush 失败: {e}"))?;
        if let Some(handle) = app {
            let _ = handle.emit(
                "lan-transfer-progress",
                serde_json::json!({
                    "offerId": offer_id,
                    "received": 0u64,
                    "total": 0u64,
                }),
            );
        }
        return Ok(());
    }
    let mut remaining = size;
    let mut received: u64 = 0;
    let mut last_emit = Instant::now()
        .checked_sub(Duration::from_secs(1))
        .unwrap_or_else(Instant::now);
    let mut buf = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let chunk = remaining.min(buf.len() as u64) as usize;
        let n = match stream.read(&mut buf[..chunk]) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("接收失败: {e}")),
        };
        if n == 0 {
            return Err(format!("传输中断，还剩 {remaining} 字节"));
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("写入失败: {e}"))?;
        remaining -= n as u64;
        received += n as u64;
        if let Some(handle) = app {
            if last_emit.elapsed() >= Duration::from_millis(80) || remaining == 0 {
                last_emit = Instant::now();
                let _ = handle.emit(
                    "lan-transfer-progress",
                    serde_json::json!({
                        "offerId": offer_id,
                        "received": received,
                        "total": size,
                    }),
                );
            }
        }
    }
    file.flush().map_err(|e| format!("flush 失败: {e}"))?;
    Ok(())
}

fn send_file_bytes(stream: &mut TcpStream, path: &Path) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("打开文件失败: {e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取失败: {e}"))?;
        if n == 0 {
            break;
        }
        stream
            .write_all(&buf[..n])
            .map_err(|e| format!("发送失败: {e}"))?;
    }
    stream.flush().map_err(|e| format!("flush 失败: {e}"))
}

fn discovery_loop(socket: UdpSocket) {
    let _ = socket.set_broadcast(true);
    let _ = socket.set_read_timeout(Some(Duration::from_millis(400)));
    let mut buf = [0u8; 8 * 1024];
    let mut last_announce = Instant::now()
        .checked_sub(Duration::from_secs(10))
        .unwrap_or_else(Instant::now);

    loop {
        if !lan().enabled.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(400));
            continue;
        }

        if last_announce.elapsed() >= Duration::from_millis(ANNOUNCE_INTERVAL_MS) {
            last_announce = Instant::now();
            send_announce_all(&socket);
            if let Some(app) = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                emit_peers(&app);
            }
        }

        match socket.recv_from(&mut buf) {
            Ok((n, from)) => {
                let Ok(msg) = serde_json::from_slice::<AnnounceMsg>(&buf[..n]) else {
                    continue;
                };
                if msg.magic != MAGIC {
                    continue;
                }
                if msg.kind != "announce" && msg.kind != "hello" {
                    continue;
                }
                let self_id = lan()
                    .profile
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .id
                    .clone();
                if msg.id == self_id {
                    continue;
                }
                let from_ip = from.ip().to_string();
                let ip = if from_ip == "0.0.0.0" || from_ip == "127.0.0.1" {
                    msg.ip.clone()
                } else {
                    from_ip
                };
                if is_own_ip(&ip) || is_own_ip(&msg.ip) {
                    continue;
                }
                let peer = LanPeer {
                    id: msg.id.clone(),
                    name: if msg.name.trim().is_empty() {
                        "未知设备".into()
                    } else {
                        msg.name
                    },
                    avatar_data_url: msg.avatar_data_url,
                    ip,
                    port: if msg.port == 0 { LAN_PORT } else { msg.port },
                    last_seen_ms: now_ms(),
                    kind: "desktop".into(),
                };
                {
                    let mut map = lan().peers.lock().unwrap_or_else(|e| e.into_inner());
                    map.insert(peer.id.clone(), peer);
                    prune_peers(&mut map);
                }
                // 广播/组播到达后单播回 hello，避免对方收不到 255.255.255.255
                if msg.kind == "announce" {
                    send_hello_to(&socket, from);
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => thread::sleep(Duration::from_millis(200)),
        }
    }
}

fn tcp_accept_loop(listener: TcpListener) {
    let _ = listener.set_nonblocking(true);
    loop {
        if !lan().enabled.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(400));
            continue;
        }
        match listener.accept() {
            Ok((stream, addr)) => {
                let ip = addr.ip().to_string();
                thread::spawn(move || handle_incoming_tcp(stream, ip));
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                thread::sleep(Duration::from_millis(80));
            }
            Err(_) => thread::sleep(Duration::from_millis(200)),
        }
    }
}

/// 应用启动时绑定句柄并启动后台网络线程（默认未启用）
pub fn init(app: AppHandle) {
    let _ = INSTALL_DIR.set(resolve_install_dir());
    {
        let mut slot = lan().app.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(app);
    }

    thread::spawn(|| {
        let udp = match bind_udp() {
            Ok(s) => s,
            Err(e) => {
                eprintln!("{e}");
                return;
            }
        };
        discovery_loop(udp);
    });

    thread::spawn(|| {
        let listener = match TcpListener::bind(format!("0.0.0.0:{LAN_PORT}")) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("LAN TCP bind {LAN_PORT} failed: {e}");
                return;
            }
        };
        tcp_accept_loop(listener);
    });
}

#[tauri::command]
pub fn lan_get_status() -> Result<serde_json::Value, String> {
    let enabled = lan().enabled.load(Ordering::SeqCst);
    let ip = local_ipv4().unwrap_or_else(|| "未知".into());
    let share = share_dir_path().to_string_lossy().to_string();
    Ok(serde_json::json!({
        "enabled": enabled,
        "port": LAN_PORT,
        "localIp": ip,
        "shareDir": share,
        "peerCount": list_peers_inner().len(),
    }))
}

#[tauri::command]
pub fn lan_set_enabled(
    enabled: bool,
    name: String,
    avatar_data_url: Option<String>,
) -> Result<serde_json::Value, String> {
    {
        let mut profile = lan().profile.lock().unwrap_or_else(|e| e.into_inner());
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            profile.name = trimmed.to_string();
        }
        profile.avatar_data_url = avatar_data_url.filter(|a| a.starts_with("data:"));
    }
    let was_enabled = lan().enabled.swap(enabled, Ordering::SeqCst);
    if !enabled {
        if let Ok(mut map) = lan().peers.lock() {
            map.clear();
        }
        mobile::clear_all();
    } else {
        let _ = ensure_share_dir()?;
        // 仅首次开启时尝试放行防火墙，避免侧栏/投送反复触发 netsh
        if !was_enabled {
            thread::spawn(try_open_firewall);
        }
    }
    lan_get_status()
}

#[tauri::command]
pub fn lan_update_profile(name: String, avatar_data_url: Option<String>) -> Result<(), String> {
    let mut profile = lan().profile.lock().unwrap_or_else(|e| e.into_inner());
    let trimmed = name.trim();
    if !trimmed.is_empty() {
        profile.name = trimmed.to_string();
    }
    profile.avatar_data_url = avatar_data_url.filter(|a| a.starts_with("data:"));
    Ok(())
}

#[tauri::command]
pub fn lan_list_peers() -> Result<Vec<LanPeer>, String> {
    Ok(list_peers_inner())
}

#[tauri::command]
pub fn lan_get_share_dir() -> Result<String, String> {
    let dir = ensure_share_dir()?;
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub fn lan_respond_offer(offer_id: String, accept: bool) -> Result<(), String> {
    let pending = lan().pending.lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = pending.get(&offer_id) else {
        return Err("投送请求已过期或不存在".into());
    };
    entry
        .reply_tx
        .send(accept)
        .map_err(|_| "投送请求已结束".to_string())
}

#[tauri::command]
pub fn lan_get_pending_offer(offer_id: String) -> Result<Option<LanIncomingOffer>, String> {
    let pending = lan().pending.lock().unwrap_or_else(|e| e.into_inner());
    Ok(pending.get(&offer_id).map(|p| p.offer.clone()))
}

#[tauri::command]
pub fn lan_send_file(peer_ip: String, peer_port: Option<u16>, path: String) -> Result<(), String> {
    if !lan().enabled.load(Ordering::SeqCst) {
        return Err("请先开启局域网".into());
    }
    let path = PathBuf::from(path);
    if path.is_dir() {
        return Err("暂不支持直接发送文件夹，请先压缩后再投送".into());
    }
    if !path.is_file() {
        return Err("文件不存在".into());
    }
    let meta = fs::metadata(&path).map_err(|e| format!("读取文件失败: {e}"))?;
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
    let port = peer_port.unwrap_or(LAN_PORT);
    let peer_ip = peer_ip.trim().to_string();

    // 已注册的手机：走 HTTP 收件箱（对方需在页面上接受）
    if mobile::is_mobile_peer_port(port) || mobile::find_mobile_by_ip(&peer_ip).is_some() {
        let device = mobile::find_mobile_by_ip(&peer_ip)
            .ok_or_else(|| "未找到在线手机，请先让手机打开并连接本机".to_string())?;
        let _ = (file_name, size, profile); // 由 send_file_to_mobile 重新读取
        return mobile::send_file_to_mobile(&device, &path);
    }

    let addr = format!("{peer_ip}:{port}");

    let mut stream = TcpStream::connect_timeout(
        &addr
            .parse()
            .map_err(|e| format!("地址无效: {e}"))?,
        Duration::from_secs(8),
    )
    .map_err(|e| format!("连接失败: {e}"))?;
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(ACCEPT_TIMEOUT_SECS + 10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(ACCEPT_TIMEOUT_SECS + 10)));

    let offer = OfferMsg {
        cmd: "offer".into(),
        offer_id: new_id(),
        file_name,
        size,
        from_id: profile.id,
        from_name: profile.name,
    };
    write_line_json(&mut stream, &offer)?;

    let reply_line = read_line_json(&mut stream)?;
    let reply: OfferReply =
        serde_json::from_str(&reply_line).map_err(|e| format!("对方响应无效: {e}"))?;
    if reply.cmd != "accept" {
        return Err("对方已拒绝或超时".into());
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60 * 30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60 * 30)));
    send_file_bytes(&mut stream, &path)?;
    Ok(())
}
