/** 热键快绑：展示 / 触发等设置 */

import { loadWakeAccelerator, saveWakeAccelerator } from "./hotkeyWake";

export const HOTKEY_SETTINGS_KEY = "yc-hotkey-settings";
export const HOTKEY_SETTINGS_EVENT = "hotkey-settings-changed";

/** 绑定键展示样式 */
export type HotkeyDisplayMode =
  /** 纯图标 */
  | "icon"
  /** 上图标下文本（应用名） */
  | "icon-name"
  /** 上图标，下快捷键字母 + 文本 */
  | "icon-key-name";

export type HotkeyTriggerMods = {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
};

export type HotkeyAppSettings = {
  /** 展示样式 */
  displayMode: HotkeyDisplayMode;
  /** 新绑定默认修饰键 */
  triggerMods: HotkeyTriggerMods;
};

export const DEFAULT_HOTKEY_SETTINGS: HotkeyAppSettings = {
  displayMode: "icon",
  triggerMods: { ctrl: true, alt: false, shift: true },
};

function normalizeMods(raw: unknown): HotkeyTriggerMods {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mods: HotkeyTriggerMods = {
    ctrl: o.ctrl !== false,
    alt: o.alt === true,
    shift: o.shift !== false,
  };
  // 至少保留一个修饰键
  if (!mods.ctrl && !mods.alt && !mods.shift) {
    return { ...DEFAULT_HOTKEY_SETTINGS.triggerMods };
  }
  return mods;
}

function normalize(raw: unknown): HotkeyAppSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mode = o.displayMode;
  const displayMode: HotkeyDisplayMode =
    mode === "icon" || mode === "icon-name" || mode === "icon-key-name"
      ? mode
      : DEFAULT_HOTKEY_SETTINGS.displayMode;
  return {
    displayMode,
    triggerMods: normalizeMods(o.triggerMods),
  };
}

export function loadHotkeySettings(): HotkeyAppSettings {
  try {
    const raw = localStorage.getItem(HOTKEY_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_HOTKEY_SETTINGS, triggerMods: { ...DEFAULT_HOTKEY_SETTINGS.triggerMods } };
    return normalize(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_HOTKEY_SETTINGS, triggerMods: { ...DEFAULT_HOTKEY_SETTINGS.triggerMods } };
  }
}

export function saveHotkeySettings(patch: Partial<HotkeyAppSettings>): HotkeyAppSettings {
  const next = normalize({ ...loadHotkeySettings(), ...patch });
  try {
    localStorage.setItem(HOTKEY_SETTINGS_KEY, JSON.stringify(next));
  } catch (err) {
    console.error("save hotkey settings failed", err);
  }
  try {
    window.dispatchEvent(
      new CustomEvent(HOTKEY_SETTINGS_EVENT, { detail: next }),
    );
  } catch {
    /* ignore */
  }
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit(HOTKEY_SETTINGS_EVENT, next))
    .catch(() => undefined);
  return next;
}

export { loadWakeAccelerator, saveWakeAccelerator };

export const DISPLAY_MODE_OPTIONS: {
  id: HotkeyDisplayMode;
  label: string;
  desc: string;
}[] = [
  { id: "icon", label: "纯图标", desc: "键内只显示应用图标" },
  { id: "icon-name", label: "图标 + 文本", desc: "键内图标，键下显示应用名" },
  {
    id: "icon-key-name",
    label: "图标 + 键名 + 文本",
    desc: "键内图标，键下显示如「A 微信」",
  },
];

export const WAKE_PRESETS: { id: string; label: string; accel: string }[] = [
  { id: "ctrl-tab", label: "Ctrl+Tab", accel: "Control+Tab" },
  { id: "ctrl-`", label: "Ctrl+`", accel: "Control+Backquote" },
  { id: "alt-space", label: "Alt+Space", accel: "Alt+Space" },
  { id: "ctrl-shift-space", label: "Ctrl+Shift+Space", accel: "Control+Shift+Space" },
];
