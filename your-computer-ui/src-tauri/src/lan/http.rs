//! 移动端 HTTP API（与隔空投送共用 TCP 5252）
//!
//! - GET  /api/info
//! - GET  /api/share
//! - GET  /api/share/<name>
//! - POST /api/share          （先弹接收确认，接受后落盘）
//! - OPTIONS *

use super::{
    ensure_share_dir, lan, now_ms, request_user_accept, share_dir_path, unique_dest,
    ACCEPT_TIMEOUT_SECS,
};
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Emitter;

const MAX_UPLOAD: u64 = 512 * 1024 * 1024; // 512 MiB

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareFileItem {
    name: String,
    size: u64,
    mtime_ms: u64,
    is_dir: bool,
}

fn cors_headers() -> &'static str {
    "Access-Control-Allow-Origin: *\r\n\
     Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
     Access-Control-Allow-Headers: Content-Type, X-File-Name, X-Filename, X-From-Name\r\n\
     Access-Control-Expose-Headers: Content-Disposition\r\n"
}

fn write_raw(stream: &mut TcpStream, data: &[u8]) -> Result<(), String> {
    stream
        .write_all(data)
        .map_err(|e| format!("HTTP 写入失败: {e}"))?;
    stream.flush().map_err(|e| format!("HTTP flush 失败: {e}"))
}

fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &str,
) -> Result<(), String> {
    let header = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         {cors}\
         {extra}\
         \r\n",
        body.len(),
        cors = cors_headers(),
        extra = extra_headers,
    );
    write_raw(stream, header.as_bytes())?;
    if !body.is_empty() {
        write_raw(stream, body)?;
    }
    Ok(())
}

fn write_json(stream: &mut TcpStream, status: &str, value: &impl Serialize) -> Result<(), String> {
    let body = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    write_response(stream, status, "application/json; charset=utf-8", &body, "")
}

fn write_error(stream: &mut TcpStream, status: &str, message: &str) -> Result<(), String> {
    write_json(
        stream,
        status,
        &serde_json::json!({ "ok": false, "error": message }),
    )
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let h = |c: u8| -> Option<u8> {
                    match c {
                        b'0'..=b'9' => Some(c - b'0'),
                        b'a'..=b'f' => Some(c - b'a' + 10),
                        b'A'..=b'F' => Some(c - b'A' + 10),
                        _ => None,
                    }
                };
                if let (Some(a), Some(b)) = (h(bytes[i + 1]), h(bytes[i + 2])) {
                    out.push((a << 4) | b);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_request_target(request_line: &str) -> Option<(String, String)> {
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_uppercase();
    let target = parts.next()?.to_string();
    Some((method, target))
}

fn split_path_query(target: &str) -> (&str, &str) {
    match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    }
}

fn read_headers(stream: &mut TcpStream) -> Result<HashMap<String, String>, String> {
    let mut headers = HashMap::new();
    loop {
        let line = super::read_http_line(stream)?;
        let line = line.trim_end_matches('\r').to_string();
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Ok(headers)
}

fn header_get<'a>(headers: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    headers.get(&key.to_ascii_lowercase()).map(|s| s.as_str())
}

fn content_length(headers: &HashMap<String, String>) -> Result<u64, String> {
    match header_get(headers, "content-length") {
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| "Content-Length 无效".to_string()),
        None => Ok(0),
    }
}

fn safe_share_name(name: &str) -> Result<String, String> {
    let decoded = percent_decode(name.trim());
    let base = Path::new(&decoded)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    if base.is_empty() || base == "." || base == ".." {
        return Err("文件名无效".into());
    }
    if base.contains('/') || base.contains('\\') {
        return Err("文件名无效".into());
    }
    Ok(base)
}

fn looks_like_placeholder_name(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    n.is_empty()
        || n == "blob"
        || n == "file"
        || n == "upload.bin"
        || n == "untitled"
        || n == "image"
        || n.starts_with("blob.")
}

fn list_share_files() -> Result<Vec<ShareFileItem>, String> {
    let dir = ensure_share_dir()?;
    let mut items = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| format!("读取 .share 失败: {e}"))?;
    for entry in entries.flatten() {
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        items.push(ShareFileItem {
            name,
            size: meta.len(),
            mtime_ms,
            is_dir: meta.is_dir(),
        });
    }
    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(items)
}

fn info_json() -> serde_json::Value {
    let profile = lan()
        .profile
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let enabled = lan().enabled.load(std::sync::atomic::Ordering::SeqCst);
    serde_json::json!({
        "ok": true,
        "magic": super::MAGIC,
        "id": profile.id,
        "name": profile.name,
        "avatarDataUrl": profile.avatar_data_url,
        "port": super::LAN_PORT,
        "enabled": enabled,
        "shareDir": share_dir_path().to_string_lossy(),
    })
}

fn emit_mobile_transfer(kind: &str, payload: serde_json::Value) {
    if let Some(app) = lan().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        let _ = app.emit(kind, payload);
    }
}

fn save_upload_to_share(
    file_name: &str,
    body: &[u8],
    _from_ip: &str,
    from_name: &str,
    offer_id: &str,
) -> Result<PathBuf, String> {
    let share = ensure_share_dir()?;
    let safe = safe_share_name(file_name)?;
    let dest = unique_dest(&share, &safe);
    fs::write(&dest, body).map_err(|e| format!("落盘失败: {e}"))?;
    crate::fs_list::invalidate_dir_cache(&share.to_string_lossy());
    emit_mobile_transfer(
        "lan-transfer-complete",
        serde_json::json!({
            "offerId": offer_id,
            "path": dest.to_string_lossy(),
            "fileName": safe,
            "fromName": from_name,
            "shareDir": share.to_string_lossy(),
            "via": "http",
        }),
    );
    Ok(dest)
}

fn read_exact_body(stream: &mut TcpStream, len: u64) -> Result<Vec<u8>, String> {
    if len > MAX_UPLOAD {
        return Err("文件过大".into());
    }
    let mut body = vec![0u8; len as usize];
    let mut read = 0usize;
    while read < body.len() {
        match stream.read(&mut body[read..]) {
            Ok(0) => return Err("上传中断".into()),
            Ok(n) => read += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("读取上传失败: {e}")),
        }
    }
    Ok(body)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

fn parse_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let part = part.trim();
        let lower = part.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("boundary=") {
            // 用原始 part 取值，避免大小写被改
            let raw = part[part.len() - rest.len()..].trim();
            return Some(raw.trim_matches('"').to_string());
        }
    }
    None
}

fn parse_disposition(headers_str: &str) -> (Option<String>, Option<String>) {
    let mut name: Option<String> = None;
    let mut filename: Option<String> = None;
    for line in headers_str.lines() {
        let lower = line.to_ascii_lowercase();
        if !lower.contains("content-disposition") {
            continue;
        }
        for seg in line.split(';') {
            let seg = seg.trim();
            let seg_l = seg.to_ascii_lowercase();
            if let Some(v) = seg_l.strip_prefix("name=") {
                let raw = seg[seg.len() - v.len()..].trim().trim_matches('"').trim_matches('\'');
                if !raw.is_empty() {
                    name = Some(raw.to_string());
                }
            } else if let Some(v) = seg_l.strip_prefix("filename*=") {
                let raw = seg[seg.len() - v.len()..].trim().trim_matches('"');
                // UTF-8''xxx
                let decoded = if let Some(rest) = raw.split("''").nth(1) {
                    percent_decode(rest)
                } else {
                    percent_decode(raw)
                };
                if !decoded.is_empty() {
                    filename = Some(decoded);
                }
            } else if let Some(v) = seg_l.strip_prefix("filename=") {
                let raw = seg[seg.len() - v.len()..]
                    .trim()
                    .trim_matches('"')
                    .trim_matches('\'');
                if !raw.is_empty() {
                    filename = Some(percent_decode(raw));
                }
            }
        }
    }
    (name, filename)
}

struct MultipartFile {
    file_name: Option<String>,
    bytes: Vec<u8>,
    field_filename: Option<String>,
}

fn extract_multipart(body: &[u8], boundary: &str) -> Result<MultipartFile, String> {
    let marker = format!("--{boundary}");
    let marker_bytes = marker.as_bytes();
    let mut pos = 0usize;
    let mut file_name: Option<String> = None;
    let mut field_filename: Option<String> = None;
    let mut bytes: Option<Vec<u8>> = None;

    while let Some(rel) = find_subslice(&body[pos..], marker_bytes) {
        let mut start = pos + rel + marker_bytes.len();
        if body.get(start..start + 2) == Some(b"--") {
            break;
        }
        if body.get(start..start + 2) == Some(b"\r\n") {
            start += 2;
        } else if body.get(start..start + 1) == Some(b"\n") {
            start += 1;
        }

        let header_sep = find_subslice(&body[start..], b"\r\n\r\n")
            .map(|i| (start + i, 4))
            .or_else(|| find_subslice(&body[start..], b"\n\n").map(|i| (start + i, 2)))
            .ok_or("multipart 头无效")?;
        let headers_str = String::from_utf8_lossy(&body[start..header_sep.0]);
        let (field_name, part_filename) = parse_disposition(&headers_str);
        let data_start = header_sep.0 + header_sep.1;

        let next = find_subslice(&body[data_start..], format!("\r\n{marker}").as_bytes())
            .map(|i| data_start + i)
            .or_else(|| {
                find_subslice(&body[data_start..], format!("\n{marker}").as_bytes())
                    .map(|i| data_start + i)
            })
            .unwrap_or(body.len());
        let part_bytes = body[data_start..next].to_vec();
        pos = next;

        let fname = field_name.as_deref().unwrap_or("").to_ascii_lowercase();
        if matches!(fname.as_str(), "filename" | "file_name" | "fileName" | "name") {
            let text = String::from_utf8_lossy(&part_bytes).trim().to_string();
            if !text.is_empty() {
                field_filename = Some(text);
            }
            continue;
        }

        // 文件 part：有 filename，或 name=file / 尚未拿到文件内容
        let is_file_part = part_filename.is_some()
            || matches!(fname.as_str(), "file" | "files" | "upload" | "")
            || bytes.is_none();
        if is_file_part && (!part_bytes.is_empty() || part_filename.is_some()) {
            if let Some(pf) = part_filename {
                if !looks_like_placeholder_name(&pf) {
                    file_name = Some(
                        Path::new(&pf)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&pf)
                            .to_string(),
                    );
                } else if file_name.is_none() {
                    file_name = Some(
                        Path::new(&pf)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("upload.bin")
                            .to_string(),
                    );
                }
            }
            bytes = Some(part_bytes);
        }
    }

    let bytes = bytes.ok_or_else(|| "未找到上传文件内容".to_string())?;
    Ok(MultipartFile {
        file_name,
        bytes,
        field_filename,
    })
}

fn resolve_upload_name(
    headers: &HashMap<String, String>,
    multipart: Option<&MultipartFile>,
) -> String {
    let from_header = header_get(headers, "x-file-name")
        .or_else(|| header_get(headers, "x-filename"))
        .map(percent_decode)
        .filter(|s| !looks_like_placeholder_name(s));

    let from_field = multipart
        .and_then(|m| m.field_filename.clone())
        .map(|s| percent_decode(&s))
        .filter(|s| !looks_like_placeholder_name(s));

    let from_part = multipart
        .and_then(|m| m.file_name.clone())
        .filter(|s| !looks_like_placeholder_name(s));

    let chosen = from_header
        .or(from_field)
        .or(from_part)
        .unwrap_or_else(|| format!("upload-{}.bin", now_ms()));

    Path::new(&chosen)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("upload.bin")
        .to_string()
}

fn handle_download(stream: &mut TcpStream, name: &str) -> Result<(), String> {
    let safe = safe_share_name(name)?;
    let path = ensure_share_dir()?.join(&safe);
    if !path.is_file() {
        return write_error(stream, "404 Not Found", "文件不存在");
    }
    let mut file = File::open(&path).map_err(|e| format!("打开失败: {e}"))?;
    let meta = file.metadata().map_err(|e| format!("读取元数据失败: {e}"))?;
    let len = meta.len();
    let disposition = format!(
        "Content-Disposition: attachment; filename=\"{}\"; filename*=UTF-8''{}\r\n",
        safe.replace('"', ""),
        percent_encode(&safe)
    );
    let header = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: application/octet-stream\r\n\
         Content-Length: {len}\r\n\
         Connection: close\r\n\
         {cors}\
         {disposition}\
         \r\n",
        cors = cors_headers(),
    );
    write_raw(stream, header.as_bytes())?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        write_raw(stream, &buf[..n])?;
    }
    Ok(())
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn handle_upload(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    from_ip: &str,
) -> Result<(), String> {
    let len = content_length(headers)?;
    if len == 0 {
        return write_error(stream, "400 Bad Request", "空文件");
    }
    if len > MAX_UPLOAD {
        return write_error(stream, "413 Payload Too Large", "文件过大");
    }
    // 读完 body 后还要等用户确认（最多约 30s）
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60 * 30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(ACCEPT_TIMEOUT_SECS + 60)));

    let body = read_exact_body(stream, len)?;
    let content_type = header_get(headers, "content-type").unwrap_or("");
    let multipart = if content_type.to_ascii_lowercase().contains("multipart/form-data") {
        let boundary = parse_boundary(content_type).ok_or("缺少 multipart boundary")?;
        Some(extract_multipart(&body, &boundary)?)
    } else {
        None
    };

    let file_name = resolve_upload_name(headers, multipart.as_ref());
    let bytes = match multipart {
        Some(m) => m.bytes,
        None => body,
    };

    let from_name = header_get(headers, "x-from-name")
        .map(percent_decode)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("移动端 ({from_ip})"));

    let (accepted, offer_id) =
        request_user_accept(&file_name, bytes.len() as u64, from_ip, &from_name);
    if !accepted {
        return write_error(stream, "403 Forbidden", "对方已拒绝或超时");
    }

    let dest = save_upload_to_share(&file_name, &bytes, from_ip, &from_name, &offer_id)?;
    write_json(
        stream,
        "200 OK",
        &serde_json::json!({
            "ok": true,
            "fileName": dest.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
            "size": bytes.len(),
            "offerId": offer_id,
            "savedAtMs": now_ms(),
        }),
    )
}

pub(super) fn is_http_request_line(line: &str) -> bool {
    let upper = line.trim_start().to_ascii_uppercase();
    upper.starts_with("GET ")
        || upper.starts_with("POST ")
        || upper.starts_with("OPTIONS ")
        || upper.starts_with("HEAD ")
        || upper.starts_with("PUT ")
        || upper.starts_with("DELETE ")
}

pub(super) fn handle_http(stream: &mut TcpStream, request_line: &str, peer_ip: &str) {
    let result = handle_http_inner(stream, request_line, peer_ip);
    if let Err(e) = result {
        eprintln!("lan http: {e}");
        let _ = write_error(stream, "500 Internal Server Error", &e);
    }
}

fn handle_http_inner(
    stream: &mut TcpStream,
    request_line: &str,
    peer_ip: &str,
) -> Result<(), String> {
    if !lan().enabled.load(std::sync::atomic::Ordering::SeqCst) {
        return write_error(stream, "503 Service Unavailable", "局域网未开启");
    }

    let (method, target) = parse_request_target(request_line)
        .ok_or_else(|| "无效的 HTTP 请求行".to_string())?;
    let headers = read_headers(stream)?;
    let (path, _query) = split_path_query(&target);

    if method == "OPTIONS" {
        return write_response(stream, "204 No Content", "text/plain", b"", "");
    }

    if method == "GET" && (path == "/api/info" || path == "/api/info/") {
        return write_json(stream, "200 OK", &info_json());
    }

    if method == "GET" && (path == "/api/share" || path == "/api/share/") {
        let files = list_share_files()?;
        return write_json(
            stream,
            "200 OK",
            &serde_json::json!({ "ok": true, "files": files }),
        );
    }

    if method == "GET" && path.starts_with("/api/share/") {
        let name = &path["/api/share/".len()..];
        return handle_download(stream, name);
    }

    if method == "POST"
        && (path == "/api/share" || path == "/api/share/" || path == "/api/share/upload")
    {
        return handle_upload(stream, &headers, peer_ip);
    }

    // —— 移动端收件箱（先匹配带 id 的路径，再匹配列表）——
    if method == "POST" && (path == "/api/mobile/register" || path == "/api/mobile/register/") {
        return handle_mobile_register(stream, &headers, peer_ip);
    }
    if method == "POST" && path.starts_with("/api/mobile/offers/") && path.ends_with("/respond") {
        let mid = path
            .trim_start_matches("/api/mobile/offers/")
            .trim_end_matches("/respond")
            .trim_matches('/');
        return handle_mobile_respond(stream, &headers, mid);
    }
    if method == "GET" && path.starts_with("/api/mobile/offers/") && path.ends_with("/file") {
        let mid = path
            .trim_start_matches("/api/mobile/offers/")
            .trim_end_matches("/file")
            .trim_matches('/');
        return super::mobile::stream_offer_file(stream, mid);
    }
    if method == "GET" && (path == "/api/mobile/offers" || path == "/api/mobile/offers/") {
        return handle_mobile_list_offers(stream, &target, peer_ip);
    }

    write_error(stream, "404 Not Found", "未知接口")
}

fn read_json_body(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let len = content_length(headers)?;
    if len == 0 {
        return Ok(serde_json::json!({}));
    }
    if len > 1024 * 1024 {
        return Err("请求体过大".into());
    }
    let body = read_exact_body(stream, len)?;
    serde_json::from_slice(&body).map_err(|e| format!("JSON 无效: {e}"))
}

fn handle_mobile_register(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    peer_ip: &str,
) -> Result<(), String> {
    let body = read_json_body(stream, headers)?;
    let id = body
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("手机")
        .to_string();
    let device = super::mobile::register_device(id, name, peer_ip.to_string());
    write_json(
        stream,
        "200 OK",
        &serde_json::json!({
            "ok": true,
            "id": device.id,
            "name": device.name,
            "ip": device.ip,
        }),
    )
}

fn handle_mobile_list_offers(
    stream: &mut TcpStream,
    target: &str,
    peer_ip: &str,
) -> Result<(), String> {
    let (_path, query) = split_path_query(target);
    let mut device_id = String::new();
    for part in query.split('&') {
        if let Some(v) = part.strip_prefix("deviceId=") {
            device_id = percent_decode(v);
            break;
        }
    }
    if device_id.is_empty() {
        return write_error(stream, "400 Bad Request", "缺少 deviceId");
    }
    super::mobile::touch_device(&device_id, peer_ip);
    let offers = super::mobile::list_pending_offers(&device_id, peer_ip);
    write_json(
        stream,
        "200 OK",
        &serde_json::json!({ "ok": true, "offers": offers }),
    )
}

fn handle_mobile_respond(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    offer_id: &str,
) -> Result<(), String> {
    if offer_id.is_empty() {
        return write_error(stream, "400 Bad Request", "缺少 offerId");
    }
    let body = read_json_body(stream, headers)?;
    let accept = body
        .get("accept")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    match super::mobile::respond_offer(offer_id, accept) {
        Ok(()) => write_json(
            stream,
            "200 OK",
            &serde_json::json!({ "ok": true, "accept": accept }),
        ),
        Err(e) => write_error(stream, "400 Bad Request", &e),
    }
}
