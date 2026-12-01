import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { FileText } from "lucide-react";
import {
  formatBytes,
  LAN_TRANSFER_COMPLETE_EVENT,
  LAN_TRANSFER_FAILED_EVENT,
  LAN_TRANSFER_PROGRESS_EVENT,
  type LanIncomingOffer,
  type LanTransferProgress,
} from "../lib/lan";

const ACCEPT_MS = 30_000;

type Phase = "pending" | "receiving" | "done" | "failed";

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

export function LanOfferWindow({ offer }: { offer: LanIncomingOffer }) {
  useAcrylic();
  const decided = useRef(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("pending");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [received, setReceived] = useState(0);
  const [remainMs, setRemainMs] = useState(() =>
    Math.max(0, Math.min(ACCEPT_MS, offer.expiresAtMs - Date.now())),
  );

  useEffect(() => {
    if (phase !== "pending") return;
    let raf = 0;
    const tick = () => {
      const left = Math.max(0, offer.expiresAtMs - Date.now());
      setRemainMs(Math.min(ACCEPT_MS, left));
      if (left > 0) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [offer.expiresAtMs, phase]);

  useEffect(() => {
    if (phase !== "pending" || remainMs > 0) return;
    void respond(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remainMs, phase]);

  useEffect(() => {
    let unProgress: (() => void) | undefined;
    let unDone: (() => void) | undefined;
    let unFail: (() => void) | undefined;
    void listen<LanTransferProgress>(LAN_TRANSFER_PROGRESS_EVENT, (ev) => {
      if (ev.payload?.offerId !== offer.offerId) return;
      setPhase("receiving");
      setReceived(ev.payload.received ?? 0);
    }).then((fn) => {
      unProgress = fn;
    });
    void listen<{ offerId?: string }>(LAN_TRANSFER_COMPLETE_EVENT, (ev) => {
      if (ev.payload?.offerId !== offer.offerId) return;
      setReceived(offer.size);
      setPhase("done");
    }).then((fn) => {
      unDone = fn;
    });
    void listen<{ offerId?: string; error?: string }>(
      LAN_TRANSFER_FAILED_EVENT,
      (ev) => {
        if (ev.payload?.offerId !== offer.offerId) return;
        setErrorText(ev.payload.error || "传输失败");
        setPhase("failed");
      },
    ).then((fn) => {
      unFail = fn;
    });
    return () => {
      unProgress?.();
      unDone?.();
      unFail?.();
    };
  }, [offer.offerId, offer.size]);

  useEffect(() => {
    if (phase !== "done" && phase !== "failed") return;
    const t = window.setTimeout(() => {
      void close();
    }, phase === "done" ? 900 : 1600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  const title = useMemo(
    () => `${offer.fromName || "附近的人"}向你发送文件`,
    [offer.fromName],
  );
  const meta = useMemo(
    () => `${offer.fileName} · ${formatBytes(offer.size)}`,
    [offer.fileName, offer.size],
  );
  const secondsLeft = Math.ceil(remainMs / 1000);
  const progress =
    offer.size > 0 ? Math.max(0, Math.min(1, received / offer.size)) : phase === "done" ? 1 : 0;

  async function close() {
    try {
      await getCurrentWindow().close();
    } catch (err) {
      console.error("close lan offer window failed", err);
    }
  }

  async function respond(accept: boolean) {
    if (decided.current) return;
    decided.current = true;
    setBusy(true);
    try {
      await invoke("lan_respond_offer", {
        offerId: offer.offerId,
        accept,
      });
    } catch (err) {
      console.warn("lan_respond_offer failed", err);
      if (accept) {
        setErrorText(String(err));
        setPhase("failed");
        return;
      }
      await close();
      return;
    }
    if (!accept) {
      await close();
      return;
    }
    setPhase("receiving");
  }

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden text-[13px] text-[#1d1d1f]">
      <div
        className="pointer-events-none absolute inset-0 z-0"
        style={{ background: "rgba(255, 255, 255, 0.72)" }}
        aria-hidden
      />
      <div
        className="relative z-10 flex h-full min-h-0 w-full gap-4 px-5 pb-4 pt-4"
        data-tauri-drag-region
      >
        <div className="flex size-[72px] shrink-0 items-center justify-center rounded-[16px] bg-gradient-to-b from-[#f4f7fb] to-[#dfe8f3] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.06)]">
          <FileText className="size-9 text-[#5a7ea8]" strokeWidth={1.75} />
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate text-[15px] font-semibold leading-snug">
            {title}
          </h2>
          <p className="mt-1 truncate text-[12px] text-[#3a3a3c]" title={meta}>
            {meta}
          </p>
          <p className="mt-0.5 truncate text-[11px] text-[#6e6e73]">
            来自 {offer.fromIp}
          </p>

          <div className="mt-auto pt-3">
            {phase === "pending" ? (
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  className="h-9 flex-1 rounded-full bg-black/[0.08] text-[13px] text-[#1d1d1f] outline-none hover:bg-black/[0.12] disabled:opacity-60"
                  onClick={() => void respond(false)}
                >
                  拒绝
                </button>
                <button
                  type="button"
                  disabled={busy || remainMs <= 0}
                  className="h-9 flex-1 rounded-full bg-[#0a84ff] text-[13px] font-medium text-white outline-none hover:brightness-110 disabled:opacity-60"
                  onClick={() => void respond(true)}
                >
                  {secondsLeft > 0 ? `接受 ${secondsLeft}s` : "接受"}
                </button>
              </div>
            ) : (
              <div>
                <div className="h-[6px] w-full overflow-hidden rounded-full bg-black/[0.08]">
                  <div
                    className={`h-full rounded-full transition-[width] duration-150 ${
                      phase === "failed" ? "bg-[#ff3b30]" : "bg-[#0a84ff]"
                    }`}
                    style={{
                      width: `${
                        phase === "failed"
                          ? Math.max(8, progress * 100)
                          : progress * 100
                      }%`,
                    }}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-[#6e6e73]">
                  {phase === "receiving"
                    ? `正在接收… ${formatBytes(received)} / ${formatBytes(offer.size)}（${Math.round(progress * 100)}%）`
                    : phase === "done"
                      ? "接收完成，已保存到共享"
                      : errorText || "接收失败"}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
