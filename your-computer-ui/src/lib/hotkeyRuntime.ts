import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  isRegistered,
  register,
  unregister,
  unregisterAll,
} from "@tauri-apps/plugin-global-shortcut";
import {
  loadHotkeyBindings,
  type HotkeyBinding,
  type HotkeyTarget,
} from "./hotkeyBindings";
import { loadWakeAccelerator } from "./hotkeyWake";

export const HOTKEY_BINDER_LABEL = "hotkey-binder";

function isTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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
}

/** 唤醒开关：已显示则关闭释放；否则打开 */
export async function toggleHotkeyBinderWindow() {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel(HOTKEY_BINDER_LABEL);
  if (existing) {
    try {
      const visible = await existing.isVisible();
      if (visible) {
        await existing.close();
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

/** 注册唤醒快捷键（默认 Control+Tab）；与用户绑定分开，unregisterAll 后会重装 */
export async function registerWakeHotkey(): Promise<void> {
  if (!isTauri()) return;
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

/** 按当前 localStorage 重新注册全部全局热键（主窗口调用）；唤醒键始终保留 */
export async function syncGlobalHotkeys(
  list?: HotkeyBinding[],
): Promise<{ ok: number; fail: number }> {
  if (!isTauri()) return { ok: 0, fail: 0 };
  const wake = loadWakeAccelerator();
  const bindings = (list ?? loadHotkeyBindings()).filter(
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
    try {
      await register(b.accelerator, (event) => {
        if (event.state !== "Pressed") return;
        void activateHotkeyBinding(b);
      });
      ok += 1;
    } catch (err) {
      fail += 1;
      console.warn("register hotkey failed", b.accelerator, err);
    }
  }
  await registerWakeHotkey();
  return { ok, fail };
}
