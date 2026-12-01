/** 热键快绑「唤醒」快捷键（全局，独立于按键绑定） */

export const HOTKEY_WAKE_KEY = "yc-hotkey-wake-accelerator";
export const HOTKEY_WAKE_EVENT = "hotkey-wake-changed";

/** 默认：左 Ctrl + Tab（Windows 上 Control 即 Ctrl） */
export const DEFAULT_WAKE_ACCELERATOR = "Control+Tab";

export function loadWakeAccelerator(): string {
  try {
    const raw = localStorage.getItem(HOTKEY_WAKE_KEY);
    const v = typeof raw === "string" ? raw.trim() : "";
    return v || DEFAULT_WAKE_ACCELERATOR;
  } catch {
    return DEFAULT_WAKE_ACCELERATOR;
  }
}

export function saveWakeAccelerator(accel: string): string {
  const next = accel.trim() || DEFAULT_WAKE_ACCELERATOR;
  try {
    localStorage.setItem(HOTKEY_WAKE_KEY, next);
  } catch (err) {
    console.error("save wake accelerator failed", err);
  }
  // 与绑定一起写入磁盘，供主窗跨 WebView 读取
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void import("@tauri-apps/api/core")
      .then(async ({ invoke }) => {
        let bindings: unknown[] = [];
        try {
          const raw = localStorage.getItem("yc-hotkey-bindings");
          if (raw) {
            const parsed = JSON.parse(raw) as unknown;
            if (Array.isArray(parsed)) bindings = parsed;
          }
        } catch {
          /* ignore */
        }
        await invoke("save_hotkey_state", {
          json: JSON.stringify({ bindings, wake: next }),
        });
      })
      .catch((err) => console.warn("save wake to disk failed", err));
  }
  try {
    window.dispatchEvent(
      new CustomEvent(HOTKEY_WAKE_EVENT, { detail: next }),
    );
  } catch {
    /* ignore */
  }
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit(HOTKEY_WAKE_EVENT, next))
    .catch(() => undefined);
  return next;
}
