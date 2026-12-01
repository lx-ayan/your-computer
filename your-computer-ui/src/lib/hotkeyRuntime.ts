import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  isRegistered,
  register,
  unregister,
  unregisterAll,
} from "@tauri-apps/plugin-global-shortcut";
import {
  hydrateHotkeyBindingsFromDisk,
  loadHotkeyBindings,
  type HotkeyBinding,
  type HotkeyTarget,
} from "./hotkeyBindings";
import { loadWakeAccelerator } from "./hotkeyWake";

/** 主窗内存缓存：防止子窗关闭后用空 localStorage 把热键卸掉 */
let lastHostBindings: HotkeyBinding[] | null = null;

export const HOTKEY_BINDER_LABEL = "hotkey-binder";
/** 全局热键必须挂在主窗：子窗销毁后其 register 回调会一起失效 */
export const HOTKEY_MAIN_LABEL = "main";
export const HOTKEY_SYNC_REQUEST_EVENT = "hotkey-sync-request";

function isTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 仅主窗口可真正 register 全局快捷键 */
export function isHotkeyHostWindow(): boolean {
  if (!isTauri()) return true;
  try {
    return getCurrentWindow().label === HOTKEY_MAIN_LABEL;
  } catch {
    // 无法判定时宁可交给主窗，避免子窗误注册
    return false;
  }
}

/** 子窗保存后请求主窗重注册（不要在子窗里 syncGlobalHotkeys） */
export async function requestGlobalHotkeySync(
  list?: HotkeyBinding[],
): Promise<void> {
  const payload = list ?? null;
  try {
    window.dispatchEvent(
      new CustomEvent(HOTKEY_SYNC_REQUEST_EVENT, { detail: payload }),
    );
  } catch {
    /* ignore */
  }
  if (!isTauri()) return;
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit(HOTKEY_SYNC_REQUEST_EVENT, payload);
  } catch {
    /* ignore */
  }
}

const BINDER_OPTS = {
  title: "热键快绑",
  width: 900,
  height: 520,
  minWidth: 900,
  minHeight: 520,
  maxWidth: 900,
  maxHeight: 520,
  decorations: false as const,
  transparent: true,
  shadow: false,
  center: true,
  resizable: false,
  focus: true,
  /** 必须开启，否则收不到系统文件/应用拖放 */
  dragDropEnabled: true,
  backgroundColor: [0, 0, 0, 0] as [number, number, number, number],
};

/** 打开 / 聚焦热键快绑窗（按需创建，关闭即销毁以省内存） */
export async function openHotkeyBinderWindow() {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel(HOTKEY_BINDER_LABEL);
  if (existing) {
    try {
      await existing.show();
      await existing.setFocus();
      return;
    } catch {
      try {
        await existing.close();
      } catch {
        /* ignore */
      }
    }
  }
  const win = new WebviewWindow(HOTKEY_BINDER_LABEL, {
    url: `/?hotkey=1&t=${Date.now()}`,
    ...BINDER_OPTS,
    dragDropEnabled: true,
  });
  win.once("tauri://created", () => {
    void win.setBackgroundColor([0, 0, 0, 0]).catch(() => undefined);
  });
  win.once("tauri://error", (e) => {
    console.error("hotkey binder window error", e);
  });
  // 子窗关掉后由主窗接管重注册，防止唤醒键失效
  win.once("tauri://destroyed", () => {
    void syncGlobalHotkeys();
  });
}

/** 唤醒开关：已显示则隐藏；否则显示/创建（隐藏不销毁，避免热键回调被卸） */
export async function toggleHotkeyBinderWindow() {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel(HOTKEY_BINDER_LABEL);
  if (existing) {
    try {
      const visible = await existing.isVisible();
      if (visible) {
        await existing.hide();
        // 隐藏后仍由主窗确保全局热键在册
        void syncGlobalHotkeys();
        return;
      }
      await existing.show();
      await existing.setFocus();
      return;
    } catch {
      try {
        await existing.close();
      } catch {
        /* ignore */
      }
    }
  }
  await openHotkeyBinderWindow();
}

function browseLabel(path: string) {
  let h = 0;
  for (let i = 0; i < path.length; i += 1) {
    h = (h * 31 + path.charCodeAt(i)) >>> 0;
  }
  return `browse-${h.toString(36)}`;
}

/** 用内置资源管理器打开文件夹 */
async function openInOurExplorer(path: string) {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = browseLabel(path);
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const name =
    path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || path;
  new WebviewWindow(label, {
    url: `/?path=${encodeURIComponent(path)}`,
    title: name,
    width: 1100,
    height: 700,
    minWidth: 800,
    minHeight: 500,
    center: true,
    decorations: false,
    transparent: true,
    shadow: false,
    resizable: true,
  });
}

/** 执行单个目标 */
export async function runHotkeyTarget(t: HotkeyTarget) {
  try {
    switch (t.actionType) {
      case "open-path": {
        if (!t.actionValue) break;
        let asFolder = t.targetKind === "folder";
        if (!t.targetKind) {
          try {
            const info = await invoke<{ isDir: boolean }>("get_item_info", {
              path: t.actionValue,
            });
            asFolder = !!info.isDir;
          } catch {
            asFolder = false;
          }
        }
        if (asFolder) await openInOurExplorer(t.actionValue);
        else await invoke("open_path", { path: t.actionValue });
        break;
      }
      case "reveal-path":
        if (t.actionValue)
          await invoke("reveal_in_explorer", { path: t.actionValue });
        break;
      case "open-url":
        if (t.actionValue) await openUrl(t.actionValue);
        break;
      case "run-command":
        if (t.actionValue)
          await invoke("run_shell_command", { command: t.actionValue });
        break;
      case "open-builtin": {
        const kind = t.actionValue || "hotkey";
        if (kind === "hotkey") {
          await openHotkeyBinderWindow();
          return;
        }
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        if (kind === "word" || kind === "excel" || kind === "markdown") {
          const label = `editor-${kind}-new-${Date.now().toString(36)}`;
          const titles: Record<string, string> = {
            word: "VWord",
            excel: "VExcel",
            markdown: "VMarkdown",
          };
          new WebviewWindow(label, {
            url: `/?editor=${kind}&t=${Date.now()}`,
            title: titles[kind] ?? kind,
            width: kind === "excel" ? 1100 : 900,
            height: 700,
            minWidth: 640,
            minHeight: 420,
            decorations: false,
            transparent: false,
            shadow: true,
            center: true,
            resizable: true,
            focus: true,
          });
        }
        break;
      }
      default:
        break;
    }
  } catch (err) {
    console.error("hotkey target failed", t, err);
  }
}

/** 触发绑定：每键仅一个目标，直接打开 */
export async function activateHotkeyBinding(b: HotkeyBinding) {
  if (!b.enabled) return;
  const t = b.targets.find(
    (x) => !!x.actionValue || x.actionType === "open-builtin",
  );
  if (!t) return;
  await runHotkeyTarget(t);
}

let wakeRegistered: string | null = null;

/** 注册唤醒快捷键（默认 Control+Tab）；仅主窗；unregisterAll 后会重装 */
export async function registerWakeHotkey(): Promise<void> {
  if (!isTauri()) return;
  if (!isHotkeyHostWindow()) {
    await requestGlobalHotkeySync();
    return;
  }
  const accel = loadWakeAccelerator();
  try {
    if (wakeRegistered && wakeRegistered !== accel) {
      try {
        await unregister(wakeRegistered);
      } catch {
        /* ignore */
      }
      wakeRegistered = null;
    }
    if (await isRegistered(accel)) {
      try {
        await unregister(accel);
      } catch {
        /* ignore */
      }
    }
    await register(accel, (event) => {
      if (event.state !== "Pressed") return;
      void toggleHotkeyBinderWindow();
    });
    wakeRegistered = accel;
  } catch (err) {
    console.warn("register wake hotkey failed", accel, err);
  }
}

/** 按当前状态重新注册全部全局热键（必须主窗口）；唤醒键始终保留 */
export async function syncGlobalHotkeys(
  list?: HotkeyBinding[],
): Promise<{ ok: number; fail: number }> {
  if (!isTauri()) return { ok: 0, fail: 0 };
  if (!isHotkeyHostWindow()) {
    await requestGlobalHotkeySync(list);
    return { ok: 0, fail: 0 };
  }

  let raw: HotkeyBinding[];
  if (list) {
    raw = list;
  } else {
    const fromDisk = await hydrateHotkeyBindingsFromDisk();
    const fromStore = fromDisk.length > 0 ? fromDisk : loadHotkeyBindings();
    // 磁盘/本地都空时用内存缓存，避免子窗关闭瞬间把热键清空
    raw =
      fromStore.length > 0
        ? fromStore
        : lastHostBindings != null
          ? lastHostBindings
          : [];
  }
  lastHostBindings = raw;
  try {
    localStorage.setItem(
      "yc-hotkey-bindings",
      JSON.stringify(raw),
    );
  } catch {
    /* ignore */
  }

  const wake = loadWakeAccelerator();
  const bindings = raw.filter(
    (b) =>
      b.enabled &&
      b.accelerator &&
      b.accelerator.toLowerCase() !== wake.toLowerCase() &&
      b.targets.length > 0,
  );
  let ok = 0;
  let fail = 0;
  try {
    await unregisterAll();
    wakeRegistered = null;
  } catch {
    /* 首次可能没有已注册项 */
  }
  for (const b of bindings) {
    const binding = b;
    try {
      await register(binding.accelerator, (event) => {
        if (event.state !== "Pressed") return;
        void activateHotkeyBinding(binding);
      });
      ok += 1;
    } catch (err) {
      fail += 1;
      console.warn("register hotkey failed", binding.accelerator, err);
    }
  }
  await registerWakeHotkey();
  return { ok, fail };
}
