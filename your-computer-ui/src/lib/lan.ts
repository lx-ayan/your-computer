export const LAN_ENABLED_KEY = "yc-lan-enabled";
export const LAN_PEERS_EVENT = "lan-peers-changed";
export const LAN_INCOMING_OFFER_EVENT = "lan-incoming-offer";
export const LAN_TRANSFER_PROGRESS_EVENT = "lan-transfer-progress";
export const LAN_TRANSFER_COMPLETE_EVENT = "lan-transfer-complete";
export const LAN_TRANSFER_FAILED_EVENT = "lan-transfer-failed";

export type LanPeer = {
  id: string;
  name: string;
  avatarDataUrl: string | null;
  ip: string;
  port: number;
  lastSeenMs: number;
  /** desktop | mobile */
  kind?: string;
};

export type LanIncomingOffer = {
  offerId: string;
  fileName: string;
  size: number;
  fromId: string;
  fromName: string;
  fromIp: string;
  expiresAtMs: number;
};

export type LanStatus = {
  enabled: boolean;
  port: number;
  localIp: string;
  shareDir: string;
  peerCount: number;
};

export type LanTransferProgress = {
  offerId: string;
  received: number;
  total: number;
};

export function loadLanEnabled(): boolean {
  try {
    return localStorage.getItem(LAN_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveLanEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(LAN_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const openingOffers = new Set<string>();

export async function openLanOfferWindow(offer: LanIncomingOffer): Promise<void> {
  if (openingOffers.has(offer.offerId)) return;
  openingOffers.add(offer.offerId);
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = `lan-offer-${offer.offerId.slice(0, 12)}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const payload = encodeURIComponent(JSON.stringify(offer));
  const win = new WebviewWindow(label, {
    url: `/?lanOffer=${payload}`,
    title: "隔空投送",
    width: 420,
    height: 168,
    minWidth: 380,
    minHeight: 160,
    decorations: false,
    transparent: true,
    shadow: false,
    center: true,
    resizable: false,
    focus: true,
    alwaysOnTop: true,
  });
  win.once("tauri://error", (e) => {
    openingOffers.delete(offer.offerId);
    console.error("lan offer window error", e);
  });
  window.setTimeout(() => openingOffers.delete(offer.offerId), 2000);
}

export async function openLanShareWindow(path: string): Promise<void> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = `lan-share-${Date.now().toString(36)}`;
  const win = new WebviewWindow(label, {
    url: `/?lanShare=${encodeURIComponent(path)}`,
    title: "隔空投送",
    width: 380,
    height: 460,
    minWidth: 340,
    minHeight: 360,
    decorations: false,
    transparent: true,
    shadow: false,
    center: true,
    resizable: true,
    focus: true,
  });
  win.once("tauri://error", (e) => {
    console.error("lan share window error", e);
  });
}
