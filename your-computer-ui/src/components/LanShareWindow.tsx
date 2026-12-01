import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadProfile, profileInitial } from "../lib/profile";
import {
  LAN_PEERS_EVENT,
  loadLanEnabled,
  type LanPeer,
} from "../lib/lan";

function useAcrylic() {
  useEffect(() => {
    let cancelled = false;
    const apply = async () => {
      try {
        const win = getCurrentWindow();
        await win.setBackgroundColor([0, 0, 0, 0]);
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        await getCurrentWebview().setBackgroundColor([0, 0, 0, 0]);
      } catch {
        /* ignore */
      }
      try {
        await invoke("apply_window_acrylic", {
          r: 255,
          g: 255,
          b: 255,
          alpha: 40,
        });
      } catch (err) {
        console.warn("apply_window_acrylic failed", err);
      }
    };
    void apply();
    const timers = [80, 200, 500].map((ms) =>
      window.setTimeout(() => {
        if (!cancelled) void apply();
      }, ms),
    );
    return () => {
      cancelled = true;
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, []);
}

function AvatarBadge({
  name,
  avatarDataUrl,
}: {
  name: string;
  avatarDataUrl: string | null;
}) {
  if (avatarDataUrl) {
    return (
      <img
        src={avatarDataUrl}
        alt=""
        className="size-10 rounded-full object-cover"
        draggable={false}
      />
    );
  }
  return (
    <div className="flex size-10 items-center justify-center rounded-full bg-gradient-to-b from-[#a8d5ff] to-[#5a9fd4] text-[13px] font-medium text-white">
      {profileInitial(name)}
    </div>
  );
}

function fileLabel(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || path;
}

export function LanShareWindow({ path }: { path: string }) {
  useAcrylic();
  const [enabled] = useState(() => loadLanEnabled());
  const [peers, setPeers] = useState<LanPeer[]>([]);
  const [hint, setHint] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);

  const name = useMemo(() => fileLabel(path), [path]);

  useEffect(() => {
    if (!enabled) return;
    const p = loadProfile();
    // 只同步资料，不重复走「开启」路径（避免再触发防火墙脚本）
    void invoke("lan_update_profile", {
      name: p.name,
      avatarDataUrl: p.avatarDataUrl,
    }).catch((err) => console.warn("lan_update_profile failed", err));
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const refresh = () => {
      void invoke<LanPeer[]>("lan_list_peers")
        .then((list) => {
          if (!cancelled) setPeers(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          /* ignore */
        });
    };
    refresh();
    const t = window.setInterval(refresh, 1500);
    let unlisten: (() => void) | undefined;
    void listen<LanPeer[]>(LAN_PEERS_EVENT, (ev) => {
      if (!cancelled && Array.isArray(ev.payload)) setPeers(ev.payload);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      window.clearInterval(t);
      unlisten?.();
    };
  }, [enabled]);

  async function close() {
    try {
      await getCurrentWindow().close();
    } catch (err) {
      console.error("close lan share window failed", err);
    }
  }

  async function sendTo(peer: LanPeer) {
    if (sendingId) return;
    setSendingId(peer.id);
    setHint(`等待 ${peer.name} 接受（最多 30 秒）…`);
    try {
      await invoke("lan_send_file", {
        peerIp: peer.ip,
        peerPort: peer.port,
        path,
      });
      setHint(`已发送给 ${peer.name}`);
      window.setTimeout(() => void close(), 700);
    } catch (err) {
      setHint(String(err));
      setSendingId(null);
    }
  }

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden text-[13px] text-[#1d1d1f]">
      <div
        className="pointer-events-none absolute inset-0 z-0"
        style={{ background: "rgba(255, 255, 255, 0.72)" }}
        aria-hidden
      />
      <div className="relative z-10 flex h-full min-h-0 w-full flex-col px-5 pb-4 pt-4">
        <div className="shrink-0" data-tauri-drag-region>
          <h2 className="text-[15px] font-semibold">隔空投送</h2>
          <p className="mt-1 truncate text-[12px] text-[#6e6e73]" title={path}>
            发送「{name}」
          </p>
        </div>

        <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
          {!enabled ? (
            <p className="px-1 py-6 text-center text-[13px] leading-relaxed text-[#6e6e73]">
              请先在设置 → 局域网中开启局域网，才能发现附近的人。
            </p>
          ) : peers.length === 0 ? (
            <p className="px-1 py-6 text-center text-[13px] leading-relaxed text-[#6e6e73]">
              正在搜索同一局域网内已开启的设备…
            </p>
          ) : (
            <ul className="divide-y divide-black/[0.06]">
              {peers.map((peer) => (
                <li key={peer.id}>
                  <button
                    type="button"
                    disabled={sendingId != null}
                    className="flex w-full items-center gap-3 rounded-[10px] px-1 py-2.5 text-left hover:bg-black/[0.04] disabled:opacity-50"
                    onClick={() => void sendTo(peer)}
                  >
                    <AvatarBadge
                      name={peer.name}
                      avatarDataUrl={peer.avatarDataUrl}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="block truncate text-[13px] text-[#1d1d1f]">
                          {peer.name}
                        </span>
                        {peer.kind === "mobile" || peer.port === 0 ? (
                          <span className="shrink-0 rounded-full bg-[#ff9500]/0.15] px-1.5 py-0.5 text-[10px] font-medium text-[#c93400]">
                            手机
                          </span>
                        ) : null}
                      </span>
                      <span className="block truncate text-[11px] text-[#6e6e73]">
                        {peer.ip}
                        {peer.kind === "mobile" || peer.port === 0
                          ? " · 等待对方接受"
                          : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-[12px] font-medium text-[#0a84ff]">
                      {sendingId === peer.id ? "发送中" : "发送"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {hint ? (
          <p className="mt-2 shrink-0 text-[11px] leading-[14px] text-[#6e6e73]">
            {hint}
          </p>
        ) : null}

        <button
          type="button"
          className="mt-3 h-9 w-full shrink-0 rounded-full bg-black/[0.08] text-[13px] text-[#1d1d1f] hover:bg-black/[0.12]"
          onClick={() => void close()}
        >
          取消
        </button>
      </div>
    </div>
  );
}
