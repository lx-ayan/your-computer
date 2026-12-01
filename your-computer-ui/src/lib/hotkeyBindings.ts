/** 热键快绑：本地持久化 */

export type HotkeyActionType =
  | "open-path"
  | "open-url"
  | "open-builtin"
  | "reveal-path"
  | "run-command";

export type HotkeyBuiltinTarget = "word" | "excel" | "markdown" | "hotkey";

export type HotkeyTargetKind =
  | "file"
  | "folder"
  | "app"
  | "url"
  | "command"
  | "builtin";

/** 单个可打开目标（一键最多 4 个） */
export type HotkeyTarget = {
  id: string;
  name: string;
  actionType: HotkeyActionType;
  actionValue: string;
  targetKind?: HotkeyTargetKind;
  iconDataUrl?: string | null;
};

export type HotkeyBinding = {
  id: string;
  /** 如 Ctrl+Shift+H */
  accelerator: string;
  enabled: boolean;
  /** 兼容旧数据：若无 targets 则从这些字段迁移 */
  name?: string;
  actionType?: HotkeyActionType;
  actionValue?: string;
  targetKind?: HotkeyTargetKind;
  iconDataUrl?: string | null;
  /** 绑定目标（每键仅 1 个；数组为兼容旧数据） */
  targets: HotkeyTarget[];
};

export const HOTKEY_BINDINGS_KEY = "yc-hotkey-bindings";
export const HOTKEY_BINDINGS_EVENT = "hotkey-bindings-changed";
/** 每个热键只绑定一个目标 */
export const HOTKEY_MAX_TARGETS = 1;

function newId() {
  return `hk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function newTargetId() {
  return `ht-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTargetKind(
  raw: unknown,
): HotkeyTargetKind | undefined {
  return raw === "file" ||
    raw === "folder" ||
    raw === "app" ||
    raw === "url" ||
    raw === "command" ||
    raw === "builtin"
    ? raw
    : undefined;
}

function normalizeActionType(raw: unknown): HotkeyActionType | null {
  if (
    raw === "open-path" ||
    raw === "open-url" ||
    raw === "open-builtin" ||
    raw === "reveal-path" ||
    raw === "run-command"
  ) {
    return raw;
  }
  return null;
}

function normalizeTarget(row: Record<string, unknown> | null | undefined): HotkeyTarget | null {
  if (!row || typeof row !== "object") return null;
  const actionType = normalizeActionType(row.actionType);
  if (!actionType) return null;
  const actionValue =
    typeof row.actionValue === "string" ? row.actionValue.trim() : "";
  const iconDataUrl =
    typeof row.iconDataUrl === "string" && row.iconDataUrl.startsWith("data:")
      ? row.iconDataUrl
      : null;
  return {
    id:
      typeof row.id === "string" && row.id ? row.id : newTargetId(),
    name:
      typeof row.name === "string" && row.name.trim()
        ? row.name.trim()
        : actionValue || "未命名",
    actionType,
    actionValue,
    targetKind: normalizeTargetKind(row.targetKind),
    iconDataUrl,
  };
}

function targetsFromLegacy(row: Record<string, unknown>): HotkeyTarget[] {
  const actionType = normalizeActionType(row.actionType);
  if (!actionType) return [];
  const actionValue =
    typeof row.actionValue === "string" ? row.actionValue.trim() : "";
  if (!actionValue && actionType !== "open-builtin") return [];
  const iconDataUrl =
    typeof row.iconDataUrl === "string" && row.iconDataUrl.startsWith("data:")
      ? row.iconDataUrl
      : null;
  return [
    {
      id: newTargetId(),
      name:
        typeof row.name === "string" && row.name.trim()
          ? row.name.trim()
          : actionValue || "未命名",
      actionType,
      actionValue: actionValue || (actionType === "open-builtin" ? "word" : ""),
      targetKind: normalizeTargetKind(row.targetKind),
      iconDataUrl,
    },
  ];
}

function normalize(list: unknown): HotkeyBinding[] {
  if (!Array.isArray(list)) return [];
  const out: HotkeyBinding[] = [];
  const seenAccel = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const accelerator =
      typeof row.accelerator === "string" ? row.accelerator.trim() : "";
    if (!accelerator) continue;
    const key = accelerator.toLowerCase();
    if (seenAccel.has(key)) continue;
    seenAccel.add(key);

    let targets: HotkeyTarget[] = [];
    if (Array.isArray(row.targets)) {
      for (const t of row.targets) {
        const nt = normalizeTarget(t as Record<string, unknown>);
        if (nt) targets.push(nt);
        if (targets.length >= HOTKEY_MAX_TARGETS) break;
      }
    }
    if (!targets.length) {
      targets = targetsFromLegacy(row).slice(0, HOTKEY_MAX_TARGETS);
    }
    if (!targets.length) continue;

    out.push({
      id: typeof row.id === "string" && row.id ? row.id : newId(),
      accelerator,
      enabled: row.enabled !== false,
      targets,
    });
  }
  return out;
}

export function loadHotkeyBindings(): HotkeyBinding[] {
  try {
    const raw = localStorage.getItem(HOTKEY_BINDINGS_KEY);
    if (!raw) return [];
    return normalize(JSON.parse(raw));
  } catch {
    return [];
  }
}

function persistHotkeyStateToDisk(bindings: HotkeyBinding[]) {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => {
      let wake = "Control+Tab";
      try {
        const w = localStorage.getItem("yc-hotkey-wake-accelerator");
        if (typeof w === "string" && w.trim()) wake = w.trim();
      } catch {
        /* ignore */
      }
      return invoke("save_hotkey_state", {
        json: JSON.stringify({ bindings, wake }),
      });
    })
    .catch((err) => console.warn("save_hotkey_state failed", err));
}

/** 从磁盘灌回 localStorage（主窗同步前调用，解决多 WebView 存储隔离） */
export async function hydrateHotkeyBindingsFromDisk(): Promise<HotkeyBinding[]> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return loadHotkeyBindings();
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const raw = await invoke<string>("load_hotkey_state");
    if (!raw || !raw.trim()) return loadHotkeyBindings();
    const parsed = JSON.parse(raw) as {
      bindings?: unknown;
      wake?: unknown;
    };
    const list = normalize(parsed.bindings ?? []);
    try {
      localStorage.setItem(HOTKEY_BINDINGS_KEY, JSON.stringify(list));
      if (typeof parsed.wake === "string" && parsed.wake.trim()) {
        localStorage.setItem("yc-hotkey-wake-accelerator", parsed.wake.trim());
      }
    } catch {
      /* ignore */
    }
    return list;
  } catch (err) {
    console.warn("load_hotkey_state failed", err);
    return loadHotkeyBindings();
  }
}

export function saveHotkeyBindings(list: HotkeyBinding[]): HotkeyBinding[] {
  const next = normalize(list);
  try {
    localStorage.setItem(HOTKEY_BINDINGS_KEY, JSON.stringify(next));
  } catch (err) {
    console.error("save hotkey bindings failed", err);
  }
  persistHotkeyStateToDisk(next);
  try {
    window.dispatchEvent(
      new CustomEvent(HOTKEY_BINDINGS_EVENT, { detail: next }),
    );
  } catch {
    /* ignore */
  }
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit(HOTKEY_BINDINGS_EVENT, next))
    .catch(() => {
      /* 非 Tauri 环境 */
    });
  return next;
}

export function createBlankBinding(): HotkeyBinding {
  return {
    id: newId(),
    accelerator: "",
    enabled: true,
    targets: [],
  };
}

export function createHotkeyTarget(
  partial: Omit<HotkeyTarget, "id"> & { id?: string },
): HotkeyTarget {
  return {
    id: partial.id || newTargetId(),
    name: partial.name,
    actionType: partial.actionType,
    actionValue: partial.actionValue,
    targetKind: partial.targetKind,
    iconDataUrl: partial.iconDataUrl ?? null,
  };
}

export function bindingDisplayName(b: HotkeyBinding): string {
  if (b.targets[0]?.name) return b.targets[0].name;
  return b.accelerator;
}

/** 把 KeyboardEvent 转成 global-shortcut 可用的 accelerator */
export function eventToAccelerator(e: KeyboardEvent): string | null {
  const key = e.key;
  if (!key || key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return null;
  }
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("CommandOrControl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

  let k = key;
  if (k.length === 1) k = k.toUpperCase();
  else if (k === " ") k = "Space";
  else if (k.startsWith("Arrow")) k = k.slice("Arrow".length);
  else if (/^F\d{1,2}$/i.test(k)) k = k.toUpperCase();

  parts.push(k);
  if (parts.length < 2) return null;
  return parts.join("+");
}

export function actionTypeLabel(t: HotkeyActionType): string {
  switch (t) {
    case "open-path":
      return "打开文件/文件夹";
    case "open-url":
      return "打开网址";
    case "open-builtin":
      return "打开内置应用";
    case "reveal-path":
      return "在资源管理器中显示";
    case "run-command":
      return "快捷指令";
    default:
      return t;
  }
}

export function findBindingById(id: string): HotkeyBinding | null {
  return loadHotkeyBindings().find((b) => b.id === id) ?? null;
}
