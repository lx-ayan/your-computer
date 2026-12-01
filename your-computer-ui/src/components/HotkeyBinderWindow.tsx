import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AppWindow,
  File,
  Folder,
  FolderOpen,
  Globe,
  Keyboard,
  List,
  Settings,
  Settings2,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  createBlankBinding,
  createHotkeyTarget,
  HOTKEY_BINDINGS_EVENT,
  HOTKEY_MAX_TARGETS,
  loadHotkeyBindings,
  saveHotkeyBindings,
  type HotkeyActionType,
  type HotkeyBinding,
  type HotkeyTarget,
  type HotkeyTargetKind,
} from "../lib/hotkeyBindings";
import { runHotkeyTarget, syncGlobalHotkeys, registerWakeHotkey } from "../lib/hotkeyRuntime";
import {
  DISPLAY_MODE_OPTIONS,
  loadHotkeySettings,
  loadWakeAccelerator,
  saveHotkeySettings,
  saveWakeAccelerator,
  WAKE_PRESETS,
  HOTKEY_SETTINGS_EVENT,
  type HotkeyAppSettings,
  type HotkeyDisplayMode,
} from "../lib/hotkeySettings";
import { showAlert, showPrompt } from "../lib/appDialog";
import {
  loadIconSettings,
  resolveOverrideIcon,
} from "../lib/iconSettings";

type BinderView = "keyboard" | "list" | "settings";

/** 键盘布局：数字 + 字母 + 标点（QWERTY） */
const KEY_ROWS: string[][] = [
  ["`", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "="],
  ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P", "[", "]"],
  ["A", "S", "D", "F", "G", "H", "J", "K", "L", ";", "'"],
  ["Z", "X", "C", "V", "B", "N", "M", ",", ".", "/"],
];

const ALL_KEYS = KEY_ROWS.flat();

const DOCK_ITEMS: {
  id: BinderView;
  label: string;
  icon: typeof List;
}[] = [
  { id: "list", label: "列表", icon: List },
  { id: "keyboard", label: "键盘", icon: Keyboard },
  { id: "settings", label: "设置", icon: Settings },
];

const VIEW_ORDER: BinderView[] = DOCK_ITEMS.map((d) => d.id);

/** 界面字符 → global-shortcut accelerator 主键名 */
const KEY_TO_ACCEL: Record<string, string> = {
  "`": "Backquote",
  "-": "Minus",
  "=": "Equal",
  "[": "BracketLeft",
  "]": "BracketRight",
  ";": "Semicolon",
  "'": "Quote",
  ",": "Comma",
  ".": "Period",
  "/": "Slash",
};

const ACCEL_TO_KEY: Record<string, string> = Object.fromEntries(
  Object.entries(KEY_TO_ACCEL).map(([k, v]) => [v.toLowerCase(), k]),
);

const ACTION_OPTIONS: { id: HotkeyActionType; label: string }[] = [
  { id: "open-path", label: "打开文件/文件夹" },
  { id: "reveal-path", label: "在资源管理器中显示" },
  { id: "open-url", label: "打开网址" },
  { id: "open-builtin", label: "打开内置应用" },
  { id: "run-command", label: "快捷指令" },
];

type KeyMenuAction =
  | "app"
  | "file"
  | "folder"
  | "url"
  | "command"
  | "custom"
  | "remove";

const KEY_MENU_ITEMS: {
  id: KeyMenuAction;
  label: string;
  icon: typeof File;
  danger?: boolean;
}[] = [
  { id: "app", label: "应用", icon: AppWindow },
  { id: "file", label: "文件", icon: File },
  { id: "folder", label: "文件夹", icon: Folder },
  { id: "url", label: "网页", icon: Globe },
  { id: "command", label: "快捷指令", icon: Terminal },
  { id: "custom", label: "自定义", icon: Settings2 },
  { id: "remove", label: "移除", icon: Trash2, danger: true },
];

const BUILTIN_OPTIONS = [
  { id: "word", label: "VWord" },
  { id: "excel", label: "VExcel" },
  { id: "markdown", label: "VMarkdown" },
  { id: "hotkey", label: "热键快绑" },
];

function isTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 从 accelerator 里抽出界面主键（字母/数字/标点） */
function primaryKeyFromAccel(accel: string): string | null {
  const parts = accel.split("+").map((p) => p.trim());
  const last = parts[parts.length - 1];
  if (!last) return null;
  if (/^[A-Za-z]$/.test(last)) return last.toUpperCase();
  if (/^[0-9]$/.test(last)) return last;
  if (KEY_TO_ACCEL[last]) return last;
  const mapped = ACCEL_TO_KEY[last.toLowerCase()];
  if (mapped) return mapped;
  return null;
}

function buildAccel(mods: { ctrl: boolean; alt: boolean; shift: boolean }, key: string) {
  const parts: string[] = [];
  if (mods.ctrl) parts.push("CommandOrControl");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  parts.push(KEY_TO_ACCEL[key] ?? key);
  return parts.join("+");
}

function parseModsFromAccel(accel: string): {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
} {
  const parts = accel.split("+").map((p) => p.trim().toLowerCase());
  return {
    ctrl: parts.some(
      (p) =>
        p.includes("control") ||
        p === "cmd" ||
        p === "commandorcontrol" ||
        p === "super" ||
        p === "meta",
    ),
    alt: parts.includes("alt") || parts.includes("option"),
    shift: parts.includes("shift"),
  };
}

function formatModsLabel(mods: { ctrl: boolean; alt: boolean; shift: boolean }) {
  const parts: string[] = [];
  if (mods.ctrl) parts.push("Ctrl");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  return parts.join("+") || "无";
}

function formatWakeLabel(accel: string) {
  return accel
    .replace(/CommandOrControl/gi, "Ctrl")
    .replace(/Control/gi, "Ctrl")
    .replace(/Backquote/gi, "`");
}

async function resolvePathMeta(path: string): Promise<{
  name: string;
  targetKind: HotkeyTargetKind;
  iconDataUrl: string | null;
}> {
  const baseName =
    path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || path;
  let isDir = false;
  try {
    const info = await invoke<{ isDir: boolean; name: string }>("get_item_info", {
      path,
    });
    isDir = !!info.isDir;
  } catch {
    /* ignore */
  }
  const lower = path.toLowerCase();
  const isApp =
    !isDir && /\.(exe|lnk|bat|cmd|com|msi|appx|msix|ps1)$/i.test(lower);
  const targetKind: HotkeyTargetKind = isDir
    ? "folder"
    : isApp
      ? "app"
      : "file";

  // 文件夹走设置里的自定义图标（外壳图标对目录故意跳过）
  if (isDir) {
    const custom = resolveOverrideIcon(loadIconSettings(), {
      kind: "folder",
      path,
      name: baseName,
    });
    return {
      name: baseName,
      targetKind,
      iconDataUrl: custom ?? null,
    };
  }

  let iconDataUrl: string | null = null;
  const override = resolveOverrideIcon(loadIconSettings(), {
    kind: targetKind,
    path,
    name: baseName,
  });
  if (override) {
    iconDataUrl = override;
  } else {
    try {
      iconDataUrl =
        (await invoke<string | null>("get_shell_icon", { path })) ?? null;
    } catch {
      /* ignore */
    }
  }
  return {
    name: baseName,
    targetKind,
    iconDataUrl,
  };
}

function MiniTargetIcon({
  target,
  size,
}: {
  target: HotkeyTarget;
  size: number;
}) {
  const fallbackIcon =
    !target.iconDataUrl && target.targetKind === "folder"
      ? resolveOverrideIcon(loadIconSettings(), {
          kind: "folder",
          path: target.actionValue,
          name: target.name,
        })
      : !target.iconDataUrl &&
          (target.targetKind === "file" || target.targetKind === "app")
        ? resolveOverrideIcon(loadIconSettings(), {
            kind: target.targetKind,
            path: target.actionValue,
            name: target.name,
          })
        : undefined;
  const src = target.iconDataUrl || fallbackIcon;
  if (src) {
    return (
      <img
        src={src}
        alt=""
        draggable={false}
        className="pointer-events-none object-contain"
        style={{ width: size, height: size }}
      />
    );
  }
  const kind = target.targetKind;
  const common = "pointer-events-none opacity-80 text-[#1d1d1f]";
  if (kind === "folder")
    return <Folder size={size} className={`${common} text-[#0165E1]`} />;
  if (kind === "app") return <AppWindow size={size} className={common} />;
  if (kind === "url") return <Globe size={size * 0.9} className={common} />;
  if (kind === "command")
    return <Terminal size={size * 0.9} className={common} />;
  return <File size={size * 0.9} className={common} />;
}

function KeyCenterIcons({
  targets,
  animMode,
  animFromEmpty,
  draggingTargetId,
  iconSize = 26,
  onIconPointerDown,
}: {
  targets: HotkeyTarget[];
  animMode: "bind" | "unbind" | null;
  animFromEmpty: boolean;
  draggingTargetId?: string | null;
  iconSize?: number;
  onIconPointerDown?: (e: React.PointerEvent, target: HotkeyTarget) => void;
}) {
  const anim =
    animMode === "bind"
      ? animFromEmpty
        ? "hk-icon-in 380ms cubic-bezier(0.22, 1.55, 0.36, 1) 180ms both"
        : "hk-icon-in 380ms cubic-bezier(0.22, 1.55, 0.36, 1) both"
      : animMode === "unbind"
        ? "hk-icon-out 380ms ease-in 180ms both"
        : undefined;
  const t = targets[0];
  if (!t) return null;
  return (
    <div
      className={`relative z-[1] cursor-grab active:cursor-grabbing ${
        draggingTargetId === t.id ? "opacity-35" : ""
      }`}
      style={{ animation: anim, touchAction: "none" }}
      onPointerDown={(e) => onIconPointerDown?.(e, t)}
    >
      <MiniTargetIcon target={t} size={iconSize} />
    </div>
  );
}

/** 未绑定：文字居中；绑定：键内仅图标（+ 右下角键字母）；名称在键外下方 */
function GlassKey({
  label,
  bound,
  active,
  targets,
  dropHover,
  animMode,
  animFromEmpty,
  draggingTargetId,
  displayMode,
  onClick,
  onContextMenu,
  onIconPointerDown,
  buttonRef,
}: {
  label: string;
  bound: boolean;
  active: boolean;
  targets: HotkeyTarget[];
  dropHover: boolean;
  animMode: "bind" | "unbind" | null;
  /** 从未绑定变为绑定：播放居中字收起 */
  animFromEmpty: boolean;
  draggingTargetId?: string | null;
  displayMode: HotkeyDisplayMode;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onIconPointerDown?: (e: React.PointerEvent, target: HotkeyTarget) => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}) {
  const lift = dropHover || !!animMode;
  const isBoundVisual = targets.length > 0;
  const playCenterOut = animMode === "bind" && animFromEmpty && isBoundVisual;
  const playCenterIn = animMode === "unbind" && isBoundVisual;
  const name = targets[0]?.name ?? "";
  const shortName =
    name.length > 5 ? `${name.slice(0, 4)}…` : name;
  const showCaption =
    isBoundVisual &&
    (displayMode === "icon-name" || displayMode === "icon-key-name");
  const caption =
    displayMode === "icon-key-name"
      ? `${label} ${shortName}`.trim()
      : shortName;

  return (
    <div
      className="flex shrink-0 flex-col items-center"
      style={{
        width: 52,
        gap: showCaption ? 6 : 0,
        marginBottom: showCaption ? 6 : 0,
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        data-hk-key={label}
        onClick={onClick}
        onContextMenu={onContextMenu}
        title={
          isBoundVisual || bound
            ? `${name || label} · 点击打开 · 拖到其他键可交换 · 右键更多`
            : `${label} · 拖入或右键绑定`
        }
        className="relative flex size-[52px] shrink-0 items-center justify-center overflow-hidden rounded-[14px] outline-none will-change-transform active:scale-[0.92] active:brightness-[0.98]"
        style={{
          background: lift
            ? "rgba(1,101,225,0.22)"
            : active
              ? "rgba(255,255,255,0.42)"
              : "rgba(255,255,255,0.28)",
          border: lift
            ? "1px solid rgba(1,101,225,0.65)"
            : "1px solid rgba(255,255,255,0.55)",
          boxShadow: lift
            ? "0 8px 22px rgba(1,101,225,0.28), inset 0 1px 0 rgba(255,255,255,0.9)"
            : active
              ? "0 4px 14px rgba(0,0,0,0.14), inset 0 1px 0 rgba(255,255,255,0.85)"
              : "0 2px 8px rgba(0,0,0,0.1), inset 0 1px 0 rgba(255,255,255,0.7)",
          backdropFilter: "blur(10px) saturate(1.25)",
          WebkitBackdropFilter: "blur(10px) saturate(1.25)",
          transform: dropHover && !animMode ? "scale(1.08)" : undefined,
          transition:
            "transform 420ms cubic-bezier(0.22, 1.55, 0.36, 1), box-shadow 320ms cubic-bezier(0.22, 1.2, 0.36, 1), background-color 280ms ease, border-color 280ms ease, filter 280ms ease",
        }}
        onMouseDown={(e) => {
          e.currentTarget.style.transition =
            "transform 90ms cubic-bezier(0.3, 0.7, 0.4, 1), box-shadow 90ms ease, background-color 90ms ease, filter 90ms ease";
        }}
        onMouseUp={(e) => {
          e.currentTarget.style.transition =
            "transform 420ms cubic-bezier(0.22, 1.55, 0.36, 1), box-shadow 320ms cubic-bezier(0.22, 1.2, 0.36, 1), background-color 280ms ease, filter 280ms ease";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.transition =
            "transform 420ms cubic-bezier(0.22, 1.55, 0.36, 1), box-shadow 320ms cubic-bezier(0.22, 1.2, 0.36, 1), background-color 280ms ease, filter 280ms ease";
        }}
      >
        {/* 未绑定居中；绑定动画：居中字收起 / 展开 */}
        {!isBoundVisual || playCenterOut || playCenterIn ? (
          <span
            className="pointer-events-none text-[16px] font-semibold leading-none tracking-wide text-[#1a1a1c]"
            style={
              playCenterOut || playCenterIn
                ? {
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    animation: playCenterOut
                      ? "hk-label-out 180ms ease-in forwards"
                      : "hk-label-in 220ms ease-out 520ms both",
                  }
                : undefined
            }
          >
            {label}
          </span>
        ) : null}

        {isBoundVisual ? (
          <KeyCenterIcons
            targets={targets}
            animMode={animMode}
            animFromEmpty={animFromEmpty}
            draggingTargetId={draggingTargetId}
            iconSize={30}
            onIconPointerDown={onIconPointerDown}
          />
        ) : null}

        {/* 键内右下角键字母（键名已在下方文案里时不再重复） */}
        {isBoundVisual && displayMode !== "icon-key-name" ? (
          <span
            className="pointer-events-none absolute bottom-[4px] right-[6px] text-[10px] font-semibold leading-none tracking-wide text-[#1a1a1c]/70"
            style={
              animMode === "bind"
                ? {
                    animation: animFromEmpty
                      ? "hk-label-br-in 220ms ease-out 520ms both"
                      : "hk-label-br-in 220ms ease-out 180ms both",
                  }
                : animMode === "unbind"
                  ? { animation: "hk-label-br-out 180ms ease-in forwards" }
                  : undefined
            }
          >
            {label}
          </span>
        ) : null}
      </button>

      {/* 名称在键下方（不在键内） */}
      {showCaption ? (
        <span
          className="pointer-events-none max-w-[60px] truncate text-center text-[10px] font-medium leading-tight text-[#1a1a1c]/72"
          title={
            displayMode === "icon-key-name"
              ? `${label} ${name}`.trim()
              : name
          }
          style={
            animMode === "bind"
              ? {
                  animation: animFromEmpty
                    ? "hk-label-br-in 220ms ease-out 520ms both"
                    : "hk-label-br-in 220ms ease-out 180ms both",
                }
              : animMode === "unbind"
                ? { animation: "hk-label-br-out 180ms ease-in forwards" }
                : undefined
          }
        >
          {caption}
        </span>
      ) : (
        // 占位：有 caption 模式时未绑定键也对齐高度
        displayMode !== "icon" ? (
          <span className="h-[11px] w-px opacity-0" aria-hidden />
        ) : null
      )}
    </div>
  );
}

export function HotkeyBinderWindow() {
  const [list, setList] = useState<HotkeyBinding[]>(() => loadHotkeyBindings());
  const [view, setView] = useState<BinderView>("keyboard");
  const viewIndex = Math.max(0, VIEW_ORDER.indexOf(view));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [appSettings, setAppSettings] = useState<HotkeyAppSettings>(() =>
    loadHotkeySettings(),
  );
  const [wakeAccel, setWakeAccel] = useState(() => loadWakeAccelerator());
  const [wakeCapturing, setWakeCapturing] = useState(false);
  const [triggerCapturing, setTriggerCapturing] = useState(false);
  const [mods, setMods] = useState<{ ctrl: boolean; alt: boolean; shift: boolean }>(
    () => ({ ...loadHotkeySettings().triggerMods }),
  );
  const [hint, setHint] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const triggerModsRef = useRef(appSettings.triggerMods);
  triggerModsRef.current = appSettings.triggerMods;
  const [keyMenu, setKeyMenu] = useState<{
    key: string;
    x: number;
    y: number;
  } | null>(null);
  const [dropHoverKey, setDropHoverKey] = useState<string | null>(null);
  const [keyAnim, setKeyAnim] = useState<{
    key: string;
    mode: "bind" | "unbind";
    fromEmpty: boolean;
  } | null>(null);
  /** 按键间拖拽已绑定目标 */
  const [internalDrag, setInternalDrag] = useState<{
    fromKey: string;
    target: HotkeyTarget;
    x: number;
    y: number;
  } | null>(null);
  const keyEls = useRef(new Map<string, HTMLButtonElement>());
  const listRef = useRef(list);
  listRef.current = list;
  const flashTimer = useRef<number | null>(null);
  const removingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const internalDragRef = useRef<{
    fromKey: string;
    target: HotkeyTarget;
    pointerId: number;
    startX: number;
    startY: number;
    moved: boolean;
    x: number;
    y: number;
  } | null>(null);

  const bindingByKey = useMemo(() => {
    const map = new Map<string, HotkeyBinding>();
    for (const b of list) {
      const k = primaryKeyFromAccel(b.accelerator);
      if (k) map.set(k, b);
    }
    return map;
  }, [list]);

  const active = selectedKey ? bindingByKey.get(selectedKey) ?? null : null;

  const persistAndSync = useCallback(async (next: HotkeyBinding[]) => {
    const saved = saveHotkeyBindings(next);
    setList(saved);
    setDirty(false);
    setSaving(true);
    try {
      const r = await syncGlobalHotkeys(saved);
      setHint(
        r.fail
          ? `已保存（${r.ok} 成功，${r.fail} 失败）`
          : `已保存并生效（${r.ok} 个热键）`,
      );
    } catch (err) {
      setHint(
        `已保存，注册失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSaving(false);
    }
  }, []);

  const flashKey = useCallback((key: string, fromEmpty = true) => {
    setKeyAnim({ key, mode: "bind", fromEmpty });
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    // 居中字收起 → 图标放大 → 右下角字出现（约 740ms）
    flashTimer.current = window.setTimeout(() => {
      setKeyAnim(null);
      flashTimer.current = null;
    }, fromEmpty ? 760 : 560);
  }, []);

  const removeBindingForKey = useCallback(
    async (key: string) => {
      if (removingRef.current) return;
      const prev = listRef.current.find(
        (b) => primaryKeyFromAccel(b.accelerator) === key,
      );
      if (!prev) return;
      removingRef.current = true;
      if (selectedKey === key) {
        setPanelOpen(false);
        setSelectedKey(null);
      }
      const hasVisual = prev.targets.length > 0;
      if (hasVisual) {
        setKeyAnim({ key, mode: "unbind", fromEmpty: true });
        await new Promise<void>((resolve) => {
          if (flashTimer.current) window.clearTimeout(flashTimer.current);
          flashTimer.current = window.setTimeout(() => {
            setKeyAnim(null);
            flashTimer.current = null;
            resolve();
          }, 760);
        });
      }
      const next = listRef.current.filter(
        (b) => primaryKeyFromAccel(b.accelerator) !== key,
      );
      setList(next);
      setHint(`已移除 ${key}`);
      try {
        await persistAndSync(next);
      } finally {
        removingRef.current = false;
      }
    },
    [persistAndSync, selectedKey],
  );

  const scaleRef = useRef(1);
  useEffect(() => {
    void getCurrentWindow()
      .scaleFactor()
      .then((s) => {
        scaleRef.current = s || 1;
      })
      .catch(() => {
        scaleRef.current = window.devicePixelRatio || 1;
      });
  }, []);

  /** 在给定逻辑坐标下找按键 */
  const hitTestAtCss = useCallback((x: number, y: number, nearPx: number) => {
    let nearest: string | null = null;
    let nearestDist = Infinity;
    for (const [k, el] of keyEls.current) {
      const r = el.getBoundingClientRect();
      const pad = 6;
      if (
        x >= r.left - pad &&
        x <= r.right + pad &&
        y >= r.top - pad &&
        y <= r.bottom + pad
      ) {
        return k;
      }
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      const d = (x - cx) ** 2 + (y - cy) ** 2;
      if (d < nearestDist) {
        nearestDist = d;
        nearest = k;
      }
    }
    if (nearest && nearestDist <= nearPx * nearPx) return nearest;
    const el = document.elementFromPoint(x, y);
    const btn = el?.closest?.("[data-hk-key]") as HTMLElement | null;
    return btn?.getAttribute("data-hk-key") ?? null;
  }, []);

  /**
   * 拖放坐标在不同 DPI / 环境下可能是物理或逻辑像素。
   * 两种解释都试一遍，避免命不中按键导致「拖放失效」。
   */
  const hitTestKey = useCallback(
    (rawX: number, rawY: number) => {
      const scale = scaleRef.current || window.devicePixelRatio || 1;
      const candidates: Array<[number, number]> = [
        [rawX / scale, rawY / scale],
        [rawX, rawY],
      ];
      if (Math.abs(scale - (window.devicePixelRatio || scale)) > 0.01) {
        const dpr = window.devicePixelRatio || 1;
        candidates.push([rawX / dpr, rawY / dpr]);
      }
      for (const [x, y] of candidates) {
        const hit = hitTestAtCss(x, y, 40);
        if (hit) return hit;
      }
      // 更宽松的近邻（松手时常偏出键面）
      for (const [x, y] of candidates) {
        const hit = hitTestAtCss(x, y, 72);
        if (hit) return hit;
      }
      return null;
    },
    [hitTestAtCss],
  );

  useEffect(() => {
    const sync = () => {
      setList(loadHotkeyBindings());
      setDirty(false);
    };
    window.addEventListener(HOTKEY_BINDINGS_EVENT, sync);
    return () => window.removeEventListener(HOTKEY_BINDINGS_EVENT, sync);
  }, []);

  useEffect(() => {
    const syncSettings = () => setAppSettings(loadHotkeySettings());
    const syncWake = () => setWakeAccel(loadWakeAccelerator());
    window.addEventListener(HOTKEY_SETTINGS_EVENT, syncSettings);
    window.addEventListener("hotkey-wake-changed", syncWake);
    return () => {
      window.removeEventListener(HOTKEY_SETTINGS_EVENT, syncSettings);
      window.removeEventListener("hotkey-wake-changed", syncWake);
    };
  }, []);

  // 无保存按钮：变更后自动落盘并同步全局热键
  useEffect(() => {
    if (!dirty) return;
    const t = window.setTimeout(() => {
      void persistAndSync(list);
    }, 500);
    return () => window.clearTimeout(t);
  }, [dirty, list, persistAndSync]);

  function defaultAccelFor(key: string) {
    return buildAccel(triggerModsRef.current, key);
  }

  function applyDisplayMode(mode: HotkeyDisplayMode) {
    setAppSettings(saveHotkeySettings({ displayMode: mode }));
  }

  function toggleTriggerMod(which: "ctrl" | "alt" | "shift") {
    const cur = { ...triggerModsRef.current };
    cur[which] = !cur[which];
    if (!cur.ctrl && !cur.alt && !cur.shift) {
      setHint("至少保留一个修饰键");
      return;
    }
    const next = saveHotkeySettings({ triggerMods: cur });
    setAppSettings(next);
    setMods({ ...next.triggerMods });
  }

  function applyTriggerModsReplace(nextMods: {
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
  }) {
    if (!nextMods.ctrl && !nextMods.alt && !nextMods.shift) {
      setHint("至少保留一个修饰键");
      return;
    }
    const next = saveHotkeySettings({ triggerMods: nextMods });
    setAppSettings(next);
    setMods({ ...next.triggerMods });
    setHint(`触发修饰键：${formatModsLabel(next.triggerMods)}`);
  }

  function isModifierKeyEvent(e: {
    key: string;
    code: string;
  }) {
    return (
      e.key === "Control" ||
      e.key === "Meta" ||
      e.key === "Alt" ||
      e.key === "Shift" ||
      e.code.startsWith("Control") ||
      e.code.startsWith("Meta") ||
      e.code.startsWith("Alt") ||
      e.code.startsWith("Shift")
    );
  }

  /** 唤醒主键：Tab / Space / 键盘上已提供的键 */
  function isAllowedWakePrimary(primary: string) {
    if (primary === "Tab" || primary === "Space" || primary === "Backquote")
      return true;
    if (ALL_KEYS.includes(primary)) return true;
    const label =
      ACCEL_TO_KEY[primary.toLowerCase()] ??
      ACCEL_TO_KEY[primary.toLowerCase().replace(/^key/, "")];
    if (label && ALL_KEYS.includes(label)) return true;
    return Object.values(KEY_TO_ACCEL).some((v) => v === primary);
  }

  function buildWakeAccelFromEvent(e: KeyboardEvent): string | null {
    const ctrl = e.ctrlKey || e.metaKey;
    const alt = e.altKey;
    const shift = e.shiftKey;
    if (!ctrl && !alt && !shift) return null;
    if (isModifierKeyEvent(e)) return null;

    let primary = "";
    if (e.key === "Tab" || e.code === "Tab") primary = "Tab";
    else if (e.key === " " || e.code === "Space" || e.key === "Spacebar")
      primary = "Space";
    else if (e.code === "Backquote" || e.key === "`") primary = "Backquote";
    else if (e.key.length === 1) {
      const ch = e.key;
      if (/^[a-zA-Z]$/.test(ch)) primary = ch.toUpperCase();
      else if (/^[0-9]$/.test(ch)) primary = ch;
      else if (KEY_TO_ACCEL[ch]) primary = KEY_TO_ACCEL[ch];
    } else {
      const fromCode =
        ACCEL_TO_KEY[e.code.toLowerCase()] ??
        ACCEL_TO_KEY[e.key.toLowerCase()];
      if (fromCode) primary = KEY_TO_ACCEL[fromCode] ?? fromCode;
    }
    if (!primary || !isAllowedWakePrimary(primary)) return null;

    const parts: string[] = [];
    if (ctrl) parts.push("Control");
    if (alt) parts.push("Alt");
    if (shift) parts.push("Shift");
    parts.push(primary);
    return parts.join("+");
  }

  async function applyWakeAccel(accel: string) {
    const primary = accel.split("+").pop()?.trim() ?? "";
    const okPreset = WAKE_PRESETS.some((p) => p.accel === accel);
    const okCustom = primary.length > 0 && isAllowedWakePrimary(primary);
    if (!okPreset && !okCustom) {
      setHint("该快捷键不在可选范围内");
      return;
    }
    if (!accel.includes("+")) {
      setHint("唤醒键需包含修饰键");
      return;
    }
    const next = saveWakeAccelerator(accel);
    setWakeAccel(next);
    try {
      await registerWakeHotkey();
      setHint(`唤醒键已设为 ${formatWakeLabel(next)}`);
    } catch (err) {
      setHint(
        `唤醒键保存了，注册失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function ensureBindingForKey(key: string): HotkeyBinding {
    const existing = bindingByKey.get(key);
    if (existing) return existing;
    const accel = defaultAccelFor(key);
    const b: HotkeyBinding = {
      ...createBlankBinding(),
      accelerator: accel,
      enabled: true,
      targets: [],
    };
    setList((prev) => [...prev.filter((x) => primaryKeyFromAccel(x.accelerator) !== key), b]);
    setDirty(true);
    return b;
  }

  function syncModsFromBinding(b: HotkeyBinding) {
    setMods(parseModsFromAccel(b.accelerator));
  }

  function onSelectKey(key: string) {
    setKeyMenu(null);
    setSelectedKey(key);
    setPanelOpen(true);
    const existing = bindingByKey.get(key);
    if (existing) syncModsFromBinding(existing);
    else {
      setMods({ ...triggerModsRef.current });
      ensureBindingForKey(key);
    }
  }

  /** 左键：直接启动；未绑定不弹编辑框 */
  function onKeyPrimaryClick(key: string) {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setKeyMenu(null);
    setPanelOpen(false);
    setSelectedKey(null);
    const b = bindingByKey.get(key);
    const t = b?.targets[0];
    if (!t) {
      setHint("右键或拖入以绑定");
      return;
    }
    void runHotkeyTarget(t);
  }

  /**
   * 按键间拖拽：
   * - 目标键无绑定 → 整组占用该热键（搬走）
   * - 目标键有绑定 → 两组整键交换（1 对 1 / 多对多 / 1 对多 都交换）
   */
  const swapOrMoveKeyBindings = useCallback(
    async (fromKey: string, toKey: string) => {
      if (fromKey === toKey) return;
      const from = listRef.current.find(
        (b) => primaryKeyFromAccel(b.accelerator) === fromKey,
      );
      if (!from || from.targets.length === 0) return;
      const to = listRef.current.find(
        (b) => primaryKeyFromAccel(b.accelerator) === toKey,
      );
      const fromTargets = [...from.targets];
      const toTargets = to?.targets?.length ? [...to.targets] : [];
      const toWasEmpty = toTargets.length === 0;

      const next: HotkeyBinding[] = [];
      for (const b of listRef.current) {
        const k = primaryKeyFromAccel(b.accelerator);
        if (k === fromKey || k === toKey) continue;
        next.push(b);
      }

      if (toWasEmpty) {
        // 空键：保留原修饰键，只换主键
        next.push({
          ...createBlankBinding(),
          accelerator: buildAccel(parseModsFromAccel(from.accelerator), toKey),
          enabled: true,
          targets: fromTargets,
        });
        // from 清空 → 不保留
        setList(next);
        flashKey(toKey, true);
        setHint(`已绑定到 ${toKey}`);
        await persistAndSync(next);
        return;
      }

      // 双方都有内容：整键交换
      next.push({
        ...from,
        targets: toTargets,
      });
      next.push({
        ...to!,
        targets: fromTargets,
      });
      setList(next);
      flashKey(toKey, false);
      setHint(`已交换热键 ${fromKey} ↔ ${toKey}`);
      await persistAndSync(next);
    },
    [flashKey, persistAndSync],
  );

  const hitTestKeyCss = useCallback((clientX: number, clientY: number) => {
    for (const [k, el] of keyEls.current) {
      const r = el.getBoundingClientRect();
      if (
        clientX >= r.left &&
        clientX <= r.right &&
        clientY >= r.top &&
        clientY <= r.bottom
      ) {
        return k;
      }
    }
    const el = document.elementFromPoint(clientX, clientY);
    const btn = el?.closest?.("[data-hk-key]") as HTMLElement | null;
    return btn?.getAttribute("data-hk-key") ?? null;
  }, []);

  function onIconPointerDown(
    fromKey: string,
    e: React.PointerEvent,
    target: HotkeyTarget,
  ) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setKeyMenu(null);
    internalDragRef.current = {
      fromKey,
      target,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      x: e.clientX,
      y: e.clientY,
    };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = internalDragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && dx * dx + dy * dy > 36) {
        d.moved = true;
        suppressClickRef.current = true;
        setInternalDrag({
          fromKey: d.fromKey,
          target: d.target,
          x: e.clientX,
          y: e.clientY,
        });
        setHint("拖到其他按键：空键占用 / 有绑定则交换");
      }
      if (!d.moved) return;
      d.x = e.clientX;
      d.y = e.clientY;
      setInternalDrag({
        fromKey: d.fromKey,
        target: d.target,
        x: e.clientX,
        y: e.clientY,
      });
      const over = hitTestKeyCss(e.clientX, e.clientY);
      setDropHoverKey(over && over !== d.fromKey ? over : null);
    };

    const onUp = (e: PointerEvent) => {
      const d = internalDragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      internalDragRef.current = null;
      setInternalDrag(null);
      const over = hitTestKeyCss(e.clientX, e.clientY);
      setDropHoverKey(null);
      if (!d.moved) return;
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (over && over !== d.fromKey) {
        void swapOrMoveKeyBindings(d.fromKey, over);
      } else {
        setHint(null);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [hitTestKeyCss, swapOrMoveKeyBindings]);

  function upsertTargetsForKey(
    key: string,
    targets: HotkeyTarget[],
    opts?: { forceDefaultAccel?: boolean },
  ): HotkeyBinding[] {
    const accel = opts?.forceDefaultAccel
      ? defaultAccelFor(key)
      : buildAccel(mods, key) || defaultAccelFor(key);
    const existing = listRef.current.find(
      (b) => primaryKeyFromAccel(b.accelerator) === key,
    );
    const nextBinding: HotkeyBinding = {
      ...(existing ?? createBlankBinding()),
      accelerator: existing?.accelerator && !opts?.forceDefaultAccel
        ? existing.accelerator
        : accel,
      enabled: existing?.enabled ?? true,
      targets: targets.slice(0, HOTKEY_MAX_TARGETS),
    };
    return [
      ...listRef.current.filter((b) => primaryKeyFromAccel(b.accelerator) !== key),
      nextBinding,
    ];
  }

  /** 每键仅一个目标：覆盖写入 */
  const setTargetOnKey = useCallback(
    async (key: string, target: HotkeyTarget) => {
      const prev = listRef.current.find(
        (b) => primaryKeyFromAccel(b.accelerator) === key,
      );
      const fromEmpty = !(prev?.targets.length);
      const next = upsertTargetsForKey(key, [target], {
        forceDefaultAccel: fromEmpty,
      });
      setList(next);
      const usedMods = triggerModsRef.current;
      setMods({ ...usedMods });
      const label = `${formatModsLabel(usedMods)}+${key}`;
      flashKey(key, fromEmpty);
      setHint(fromEmpty ? `已绑定 → ${label}` : `已替换 → ${label}`);
      await persistAndSync(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flashKey, persistAndSync],
  );

  const bindPathToKey = useCallback(
    async (key: string, path: string) => {
      const meta = await resolvePathMeta(path);
      const kindLabel =
        meta.targetKind === "folder"
          ? "文件夹"
          : meta.targetKind === "app"
            ? "应用"
            : "文件";
      await setTargetOnKey(
        key,
        createHotkeyTarget({
          name: meta.name || `${kindLabel} ${key}`,
          actionType: "open-path",
          actionValue: path,
          targetKind: meta.targetKind,
          iconDataUrl: meta.iconDataUrl,
        }),
      );
    },
    [setTargetOnKey],
  );

  async function onKeyMenuAction(action: KeyMenuAction, key: string) {
    setKeyMenu(null);
    if (action === "remove") {
      await removeBindingForKey(key);
      return;
    }
    if (action === "custom") {
      onSelectKey(key);
      return;
    }

    try {
      if (action === "app") {
        const path = await invoke<string | null>("pick_app");
        if (!path) return;
        await bindPathToKey(key, path);
        return;
      }
      if (action === "file") {
        const path = await invoke<string | null>("pick_any_file");
        if (!path) return;
        await bindPathToKey(key, path);
        return;
      }
      if (action === "folder") {
        const path = await invoke<string | null>("pick_folder");
        if (!path) return;
        await bindPathToKey(key, path);
        return;
      }
      if (action === "url") {
        const url = await showPrompt("绑定网页", "https://", "输入网址");
        if (!url?.trim()) return;
        await setTargetOnKey(
          key,
          createHotkeyTarget({
            name: `网页 ${key}`,
            actionType: "open-url",
            actionValue: url.trim(),
            targetKind: "url",
            iconDataUrl: null,
          }),
        );
        return;
      }
      if (action === "command") {
        const cmd = await showPrompt(
          "快捷指令",
          "",
          "输入要执行的命令（如 start notepad）",
        );
        if (!cmd?.trim()) return;
        await setTargetOnKey(
          key,
          createHotkeyTarget({
            name: `指令 ${key}`,
            actionType: "run-command",
            actionValue: cmd.trim(),
            targetKind: "command",
            iconDataUrl: null,
          }),
        );
      }
    } catch (err) {
      await showAlert(String(err), "绑定失败");
    }
  }

  const bindPathToKeyRef = useRef(bindPathToKey);
  bindPathToKeyRef.current = bindPathToKey;
  const hitTestKeyRef = useRef(hitTestKey);
  hitTestKeyRef.current = hitTestKey;
  const dropHoverKeyRef = useRef<string | null>(null);
  const lastDropAtRef = useRef(0);

  // 系统拖放：应用 / 文件 / 文件夹落到按键上（只注册一次）
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const readPos = (pos: unknown): { x: number; y: number } | null => {
      if (!pos || typeof pos !== "object") return null;
      const p = pos as { x?: unknown; y?: unknown };
      const x = typeof p.x === "number" ? p.x : Number(p.x);
      const y = typeof p.y === "number" ? p.y : Number(p.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { x, y };
    };

    const onDragPayload = (payload: {
      type: string;
      paths?: string[];
      position?: unknown;
    }) => {
      if (disposed) return;
      if (payload.type === "leave") {
        dropHoverKeyRef.current = null;
        setDropHoverKey(null);
        return;
      }
      if (payload.type === "enter" || payload.type === "over") {
        const pos = readPos(payload.position);
        if (!pos) return;
        const key = hitTestKeyRef.current(pos.x, pos.y);
        if (key !== dropHoverKeyRef.current) {
          dropHoverKeyRef.current = key;
          setDropHoverKey(key);
        }
        return;
      }
      if (payload.type === "drop") {
        const now = Date.now();
        if (now - lastDropAtRef.current < 400) return;
        lastDropAtRef.current = now;

        const hover = dropHoverKeyRef.current;
        dropHoverKeyRef.current = null;
        setDropHoverKey(null);
        const pos = readPos(payload.position);
        // 优先松手点；否则用拖拽过程中最后悬停的键
        const key =
          (pos ? hitTestKeyRef.current(pos.x, pos.y) : null) || hover;
        const path = payload.paths?.find((p) => typeof p === "string" && p.trim());
        if (!path) {
          void showAlert("未获取到文件路径", "拖放失败");
          return;
        }
        if (!key) {
          setHint("请拖到某个按键上再松开");
          return;
        }
        void bindPathToKeyRef.current(key, path).catch((err) => {
          void showAlert(String(err), "拖放绑定失败");
        });
      }
    };

    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const u = await getCurrentWebview().onDragDropEvent((event) => {
          onDragPayload(event.payload as {
            type: string;
            paths?: string[];
            position?: unknown;
          });
        });
        if (disposed) {
          u();
          return;
        }
        unlisten = u;
      } catch (err) {
        console.warn("webview drag-drop listen failed, fallback window", err);
        try {
          const u = await getCurrentWindow().onDragDropEvent((event) => {
            onDragPayload(event.payload as {
              type: string;
              paths?: string[];
              position?: unknown;
            });
          });
          if (disposed) {
            u();
            return;
          }
          unlisten = u;
        } catch (err2) {
          console.warn("window drag-drop listen failed", err2);
          setHint("拖放监听失败，请用右键绑定");
        }
      }
    })();

    return () => {
      disposed = true;
      try {
        unlisten?.();
      } catch {
        /* ignore */
      }
    };
  }, []);

  const activeTarget = active?.targets[0] ?? null;

  function patchActiveBinding(patch: Partial<Pick<HotkeyBinding, "accelerator" | "enabled">>) {
    if (!selectedKey) return;
    setList((prev) => {
      const idx = prev.findIndex(
        (b) => primaryKeyFromAccel(b.accelerator) === selectedKey,
      );
      if (idx < 0) {
        return [
          ...prev,
          {
            ...createBlankBinding(),
            accelerator: patch.accelerator || buildAccel(mods, selectedKey),
            enabled: patch.enabled ?? true,
            targets: [],
          },
        ];
      }
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
    setDirty(true);
  }

  function patchActiveTarget(patch: Partial<HotkeyTarget>) {
    if (!selectedKey) return;
    setList((prev) => {
      const idx = prev.findIndex(
        (b) => primaryKeyFromAccel(b.accelerator) === selectedKey,
      );
      const accel = buildAccel(mods, selectedKey);
      if (idx < 0) {
        const t = createHotkeyTarget({
          name: patch.name ?? `热键 ${selectedKey}`,
          actionType: patch.actionType ?? "open-path",
          actionValue: patch.actionValue ?? "",
          targetKind: patch.targetKind,
          iconDataUrl: patch.iconDataUrl ?? null,
        });
        return [
          ...prev,
          {
            ...createBlankBinding(),
            accelerator: accel,
            enabled: true,
            targets: [t],
          },
        ];
      }
      const cur = prev[idx];
      const targets = [...cur.targets];
      if (targets.length === 0) {
        targets.push(
          createHotkeyTarget({
            name: patch.name ?? `热键 ${selectedKey}`,
            actionType: patch.actionType ?? "open-path",
            actionValue: patch.actionValue ?? "",
            targetKind: patch.targetKind,
            iconDataUrl: patch.iconDataUrl ?? null,
          }),
        );
      } else {
        targets[0] = { ...targets[0], ...patch };
      }
      const next = [...prev];
      next[idx] = { ...cur, targets };
      return next;
    });
    setDirty(true);
  }

  function applyMods(nextMods: typeof mods) {
    setMods(nextMods);
    if (!selectedKey) return;
    patchActiveBinding({ accelerator: buildAccel(nextMods, selectedKey) });
  }

  function onRemoveActive() {
    if (!selectedKey) return;
    void removeBindingForKey(selectedKey);
  }

  async function closeEditor() {
    setPanelOpen(false);
    setSelectedKey(null);
    if (dirty) await persistAndSync(list);
  }

  async function pickPath() {
    if (!isTauri()) return;
    try {
      const files = await invoke<string[]>("pick_open_files");
      const path = files?.[0];
      if (!path) return;
      const meta = await resolvePathMeta(path);
      patchActiveTarget({
        actionValue: path,
        actionType: "open-path",
        targetKind: meta.targetKind,
        iconDataUrl: meta.iconDataUrl,
        name:
          activeTarget?.name?.startsWith("热键 ")
            ? meta.name
            : activeTarget?.name || meta.name,
      });
    } catch (err) {
      await showAlert(String(err), "选择失败");
    }
  }

  // 窗口聚焦时：直接按对应主键即可打开（无需 Ctrl/Shift）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (view === "settings") return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.repeat) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input, textarea, select, [contenteditable=true]")) return;
      let keyLabel: string | null = null;
      if (e.key.length === 1) {
        const ch = e.key;
        if (/^[a-zA-Z]$/.test(ch)) keyLabel = ch.toUpperCase();
        else if (/^[0-9]$/.test(ch)) keyLabel = ch;
        else if (KEY_TO_ACCEL[ch]) keyLabel = ch;
      } else {
        const mapped = ACCEL_TO_KEY[e.code.toLowerCase()] ?? ACCEL_TO_KEY[e.key.toLowerCase()];
        if (mapped) keyLabel = mapped;
      }
      if (!keyLabel) return;
      const b = bindingByKey.get(keyLabel);
      if (!b?.targets[0]) return;
      e.preventDefault();
      e.stopPropagation();
      onKeyPrimaryClick(keyLabel);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingByKey, view]);

  // 页面全透明 + Tauri 原生 setEffects（LiquidGlass / Acrylic）
  useEffect(() => {
    const prev = {
      html: document.documentElement.style.background,
      body: document.body.style.background,
      root: document.getElementById("root")?.style.background ?? "",
    };
    document.documentElement.style.setProperty("background", "transparent", "important");
    document.body.style.setProperty("background", "transparent", "important");
    document.getElementById("root")?.style.setProperty("background", "transparent", "important");

    if (!isTauri()) {
      return () => {
        document.documentElement.style.background = prev.html;
        document.body.style.background = prev.body;
        const root = document.getElementById("root");
        if (root) root.style.background = prev.root;
      };
    }

    let cancelled = false;
    // 走 Rust 直调 apply_acrylic(&win, Some((r,g,b,a)))，色号才能生效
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
        // 亚克力只管磨砂；亮度交给上层 CSS 白色半透明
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
      document.documentElement.style.background = prev.html;
      document.body.style.background = prev.body;
      const root = document.getElementById("root");
      if (root) root.style.background = prev.root;
    };
  }, []);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-transparent text-[#1d1d1f]">
      {/* 白色半透明提亮层（叠在亚克力磨砂之上） */}
      <div
        className="pointer-events-none absolute inset-0 z-0"
        style={{ background: "rgba(255, 255, 255, 0.72)" }}
        aria-hidden
      />

      <div className="relative z-10 flex min-h-0 flex-1 flex-col">
        <div
          className="flex h-[44px] shrink-0 items-center gap-2 px-4"
          data-tauri-drag-region
        >
          <div className="flex items-center gap-2" data-tauri-drag-region="false">
            <button
              type="button"
              aria-label="关闭"
              className="size-[12px] rounded-full bg-[#ff5f57] outline-none hover:brightness-95"
              onClick={() => {
                if (dirty)
                  void persistAndSync(list).finally(() =>
                    void getCurrentWindow().close(),
                  );
                else void getCurrentWindow().close();
              }}
            />
            <button
              type="button"
              aria-label="最小化"
              className="size-[12px] rounded-full bg-[#febc2e] outline-none hover:brightness-95"
              onClick={() => void getCurrentWindow().minimize()}
            />
            <button
              type="button"
              aria-label="最大化"
              className="size-[12px] rounded-full bg-[#28c840] outline-none hover:brightness-95"
              onClick={() => void getCurrentWindow().toggleMaximize()}
            />
          </div>
          <span className="ml-2 text-[11px] text-[#1d1d1f]/45">
            唤醒 {loadWakeAccelerator().replace("Control+", "Ctrl+")}
            {saving
              ? " · 同步中…"
              : hint
                ? ` · ${hint}`
                : internalDrag
                  ? " · 空键占用 · 有绑定则交换"
                  : dropHoverKey
                    ? " · 放到按键上绑定"
                    : " · 拖入应用/文件/文件夹 · 绑定可互拖交换"}
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-5 pb-2">
          <style>{`
            @keyframes hk-label-out{
              0%{transform:scale(1);opacity:0.9}
              100%{transform:scale(0.35);opacity:0}
            }
            @keyframes hk-label-in{
              0%{transform:scale(0.35);opacity:0}
              100%{transform:scale(1);opacity:0.9}
            }
            @keyframes hk-icon-in{
              0%{transform:scale(0.2);opacity:0}
              70%{transform:scale(1.12);opacity:1}
              100%{transform:scale(1);opacity:1}
            }
            @keyframes hk-icon-out{
              0%{transform:scale(1);opacity:1}
              100%{transform:scale(0.2);opacity:0}
            }
            @keyframes hk-label-br-in{
              0%{transform:scale(0.6);opacity:0}
              100%{transform:scale(1);opacity:0.7}
            }
            @keyframes hk-label-br-out{
              0%{transform:scale(1);opacity:0.7}
              100%{transform:scale(0.6);opacity:0}
            }
            @keyframes hk-slide-up{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
            .hk-settings-scroll{scrollbar-width:none;-ms-overflow-style:none}
            .hk-settings-scroll::-webkit-scrollbar{display:none;width:0;height:0}
            .hk-view-track{
              display:flex;
              height:100%;
              width:300%;
              will-change:transform;
              transition:transform 380ms cubic-bezier(0.22, 1, 0.36, 1);
            }
            .hk-view-pane{
              display:flex;
              width:33.333333%;
              min-width:33.333333%;
              height:100%;
              min-height:0;
              flex-direction:column;
              overflow:hidden;
            }
          `}</style>

          <div className="relative min-h-0 flex-1 overflow-hidden">
            <div
              className="hk-view-track"
              style={{
                transform: `translateX(-${(viewIndex * 100) / 3}%)`,
              }}
            >
              {/* 列表 */}
              <div
                className="hk-view-pane"
                aria-hidden={view !== "list"}
                style={{ pointerEvents: view === "list" ? "auto" : "none" }}
              >
            <div className="mx-auto flex min-h-0 w-full max-w-[720px] flex-1 flex-col py-2">
              <div className="mb-2 flex items-center justify-between px-1 text-[11px] text-[#86868b]">
                <span>
                  已绑定{" "}
                  {ALL_KEYS.filter((k) => (bindingByKey.get(k)?.targets.length ?? 0) > 0).length}
                  {" / "}
                  {ALL_KEYS.length}
                </span>
                <span>点击打开 · 右键绑定</span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto rounded-[14px] px-1 py-1">
                {ALL_KEYS.map((k) => {
                  const b = bindingByKey.get(k);
                  const t = b?.targets[0];
                  const accel = (
                    b?.accelerator ||
                    buildAccel(appSettings.triggerMods, k)
                  ).replace(/CommandOrControl/gi, "Ctrl");
                  return (
                    <div
                      key={k}
                      role="button"
                      tabIndex={view === "list" ? 0 : -1}
                      className="mb-1 flex cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2 text-left hover:bg-white/45"
                      style={{
                        background: t
                          ? "rgba(255,255,255,0.32)"
                          : "rgba(255,255,255,0.16)",
                        border: "1px solid rgba(255,255,255,0.45)",
                      }}
                      onClick={() => onKeyPrimaryClick(k)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setKeyMenu({ key: k, x: e.clientX, y: e.clientY });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onKeyPrimaryClick(k);
                        }
                      }}
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-white/50 text-[13px] font-semibold text-[#1d1d1f]">
                        {k}
                      </span>
                      <span className="flex size-8 shrink-0 items-center justify-center">
                        {t ? (
                          <MiniTargetIcon target={t} size={22} />
                        ) : (
                          <span className="text-[11px] text-[#86868b]">—</span>
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-[#1d1d1f]">
                          {t?.name ?? "未绑定"}
                        </div>
                        <div className="truncate text-[11px] text-[#86868b]">
                          {t ? accel : "右键添加绑定"}
                        </div>
                      </div>
                      {t ? (
                        <button
                          type="button"
                          className="rounded-full p-1.5 text-[#ff3b30] hover:bg-[#ff3b30]/10"
                          title="移除"
                          tabIndex={view === "list" ? 0 : -1}
                          onClick={(e) => {
                            e.stopPropagation();
                            void removeBindingForKey(k);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
              </div>

              {/* 键盘 */}
              <div
                className="hk-view-pane"
                aria-hidden={view !== "keyboard"}
                style={{
                  pointerEvents: view === "keyboard" ? "auto" : "none",
                }}
              >
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <div
                className="flex w-full max-w-[860px] flex-col items-center"
                style={{
                  gap: appSettings.displayMode === "icon" ? 12 : 16,
                }}
              >
                {KEY_ROWS.map((row, ri) => (
                  <div
                    key={ri}
                    className="flex justify-center"
                    style={{
                      gap: 14,
                      paddingLeft: ri === 2 ? 26 : ri === 3 ? 56 : 0,
                    }}
                  >
                    {row.map((k) => {
                      const b = bindingByKey.get(k);
                      const targets = b?.targets ?? [];
                      return (
                        <GlassKey
                          key={k}
                          label={k}
                          bound={targets.length > 0}
                          active={selectedKey === k || keyMenu?.key === k}
                          targets={targets}
                          dropHover={dropHoverKey === k}
                          animMode={
                            keyAnim?.key === k ? keyAnim.mode : null
                          }
                          animFromEmpty={
                            keyAnim?.key === k && keyAnim.fromEmpty
                          }
                          draggingTargetId={
                            internalDrag?.fromKey === k
                              ? internalDrag.target.id
                              : null
                          }
                          displayMode={appSettings.displayMode}
                          buttonRef={(el) => {
                            if (el) keyEls.current.set(k, el);
                            else keyEls.current.delete(k);
                          }}
                          onClick={() => onKeyPrimaryClick(k)}
                          onIconPointerDown={(e, t) =>
                            onIconPointerDown(k, e, t)
                          }
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setKeyMenu({
                              key: k,
                              x: e.clientX,
                              y: e.clientY,
                            });
                          }}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
              </div>

              {/* 设置 */}
              <div
                className="hk-view-pane"
                aria-hidden={view !== "settings"}
                style={{
                  pointerEvents: view === "settings" ? "auto" : "none",
                }}
              >
            <div className="hk-settings-scroll mx-auto flex min-h-0 w-full max-w-[520px] flex-1 flex-col overflow-y-auto py-3">
              <div className="space-y-5 px-1">
                {/* 唤醒键 */}
                <section className="px-1 py-1">
                  <div className="mb-1 text-[13px] font-semibold text-[#1d1d1f]">
                    唤醒键设置
                  </div>
                  <p className="mb-2 text-[11px] text-[#86868b]">
                    全局唤出热键快绑窗口 · 点输入框后按下组合键自定义
                  </p>
                  <input
                    readOnly
                    value={
                      wakeCapturing
                        ? "按下组合键…"
                        : formatWakeLabel(wakeAccel)
                    }
                    placeholder="点击后按下组合键"
                    className={`mb-2 h-8 w-full rounded-lg border px-2.5 text-[13px] outline-none ${
                      wakeCapturing
                        ? "border-[#0165E1] bg-[#0165E1]/08 text-[#0165E1]"
                        : "border-black/10 bg-[#f2f2f7] text-[#1d1d1f]"
                    }`}
                    onFocus={() => setWakeCapturing(true)}
                    onBlur={() => setWakeCapturing(false)}
                    onKeyDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === "Escape") {
                        e.currentTarget.blur();
                        return;
                      }
                      if (e.repeat || isModifierKeyEvent(e)) return;
                      const accel = buildWakeAccelFromEvent(e.nativeEvent);
                      if (!accel) {
                        setHint(
                          "需含 Ctrl/Alt/Shift，且主键为 Tab、空格或键盘上的键",
                        );
                        return;
                      }
                      void applyWakeAccel(accel);
                      e.currentTarget.blur();
                    }}
                  />
                  <div className="flex flex-wrap gap-1">
                    {WAKE_PRESETS.map((p) => {
                      const on = wakeAccel === p.accel;
                      return (
                        <div
                          key={p.id}
                          role="button"
                          tabIndex={0}
                          className={`cursor-pointer select-none rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-5 transition-colors ${
                            on
                              ? "bg-[#0165E1] text-white"
                              : "bg-[#f2f2f7] text-[#1d1d1f]/80 hover:bg-[#e8e8ed]"
                          }`}
                          onClick={() => void applyWakeAccel(p.accel)}
                          onKeyDown={(ev) => {
                            if (ev.key === "Enter" || ev.key === " ") {
                              ev.preventDefault();
                              void applyWakeAccel(p.accel);
                            }
                          }}
                        >
                          {p.label}
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* 触发修饰键 */}
                <section className="px-1 py-1">
                  <div className="mb-1 text-[13px] font-semibold text-[#1d1d1f]">
                    触发设置
                  </div>
                  <p className="mb-2 text-[11px] text-[#86868b]">
                    新绑定默认修饰键 · 点输入框后按下 Ctrl / Alt / Shift
                  </p>
                  <input
                    readOnly
                    value={
                      triggerCapturing
                        ? "按下修饰键…"
                        : formatModsLabel(appSettings.triggerMods)
                    }
                    placeholder="点击后按下修饰键"
                    className={`mb-2 h-8 w-full rounded-lg border px-2.5 text-[13px] outline-none ${
                      triggerCapturing
                        ? "border-[#0165E1] bg-[#0165E1]/08 text-[#0165E1]"
                        : "border-black/10 bg-[#f2f2f7] text-[#1d1d1f]"
                    }`}
                    onFocus={() => setTriggerCapturing(true)}
                    onBlur={() => setTriggerCapturing(false)}
                    onKeyDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === "Escape") {
                        e.currentTarget.blur();
                        return;
                      }
                      if (e.repeat) return;
                      if (isModifierKeyEvent(e)) {
                        // 录入时按修饰键累加（点下方小标签可关掉）
                        applyTriggerModsReplace({
                          ctrl:
                            triggerModsRef.current.ctrl ||
                            e.ctrlKey ||
                            e.metaKey ||
                            e.key === "Control" ||
                            e.key === "Meta",
                          alt:
                            triggerModsRef.current.alt ||
                            e.altKey ||
                            e.key === "Alt",
                          shift:
                            triggerModsRef.current.shift ||
                            e.shiftKey ||
                            e.key === "Shift",
                        });
                        return;
                      }
                      const nextMods = {
                        ctrl: e.ctrlKey || e.metaKey,
                        alt: e.altKey,
                        shift: e.shiftKey,
                      };
                      if (!nextMods.ctrl && !nextMods.alt && !nextMods.shift) {
                        setHint("仅支持 Ctrl / Alt / Shift");
                        return;
                      }
                      applyTriggerModsReplace(nextMods);
                      e.currentTarget.blur();
                    }}
                  />
                  <div className="flex flex-wrap gap-1">
                    {(
                      [
                        { id: "ctrl" as const, label: "Ctrl" },
                        { id: "alt" as const, label: "Alt" },
                        { id: "shift" as const, label: "Shift" },
                      ] as const
                    ).map((m) => {
                      const on = appSettings.triggerMods[m.id];
                      return (
                        <div
                          key={m.id}
                          role="button"
                          tabIndex={0}
                          className={`cursor-pointer select-none rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-5 transition-colors ${
                            on
                              ? "bg-[#0165E1] text-white"
                              : "bg-[#f2f2f7] text-[#1d1d1f]/80 hover:bg-[#e8e8ed]"
                          }`}
                          onClick={() => toggleTriggerMod(m.id)}
                          onKeyDown={(ev) => {
                            if (ev.key === "Enter" || ev.key === " ") {
                              ev.preventDefault();
                              toggleTriggerMod(m.id);
                            }
                          }}
                        >
                          {m.label}
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-1.5 text-[11px] text-[#86868b]">
                    示例：{formatModsLabel(appSettings.triggerMods)}+A
                  </div>
                </section>

                {/* 展示 */}
                <section className="px-1 py-1">
                  <div className="mb-1 text-[13px] font-semibold text-[#1d1d1f]">
                    展示设置
                  </div>
                  <p className="mb-2.5 text-[11px] text-[#86868b]">
                    键盘上已绑定键的显示样式
                  </p>
                  <div className="space-y-1.5">
                    {DISPLAY_MODE_OPTIONS.map((opt) => {
                      const on = appSettings.displayMode === opt.id;
                      return (
                        <div
                          key={opt.id}
                          role="button"
                          tabIndex={0}
                          className="flex w-full cursor-pointer select-none items-center gap-3 rounded-[12px] px-3 py-2.5 text-left"
                          onClick={() => applyDisplayMode(opt.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              applyDisplayMode(opt.id);
                            }
                          }}
                        >
                          <span className="flex w-10 shrink-0 flex-col items-center gap-0.5">
                            <span className="relative flex size-8 items-center justify-center rounded-[9px] bg-[#f2f2f7]">
                              <span
                                className={`block rounded-[3px] ${
                                  on ? "bg-[#0165E1]" : "bg-[#1d1d1f]/35"
                                }`}
                                style={{ width: 12, height: 12 }}
                              />
                              {opt.id !== "icon-key-name" ? (
                                <span
                                  className={`absolute bottom-0.5 right-1 text-[7px] font-semibold ${
                                    on
                                      ? "text-[#0165E1]"
                                      : "text-[#1d1d1f]/45"
                                  }`}
                                >
                                  A
                                </span>
                              ) : null}
                            </span>
                            {opt.id !== "icon" ? (
                              <span
                                className={`max-w-[40px] truncate text-center text-[7px] font-medium leading-none ${
                                  on ? "text-[#0165E1]" : "text-[#1d1d1f]/55"
                                }`}
                              >
                                {opt.id === "icon-key-name" ? "A 应用" : "应用"}
                              </span>
                            ) : null}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span
                              className={`block text-[13px] font-medium ${
                                on ? "text-[#0165E1]" : "text-[#1d1d1f]"
                              }`}
                            >
                              {opt.label}
                            </span>
                            <span className="block text-[11px] text-[#86868b]">
                              {opt.desc}
                            </span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            </div>
              </div>
            </div>
          </div>

          {/* 底栏：列表 / 键盘 / 设置（无背景；选中为蓝色图标） */}
          <div className="flex shrink-0 items-center justify-center gap-0.5 pb-3 pt-1">
            {DOCK_ITEMS.map((item) => {
              const Icon = item.icon;
              const on = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  aria-label={item.label}
                  aria-pressed={on}
                  className={`flex size-7 items-center justify-center bg-transparent outline-none transition-colors ${
                    on
                      ? "text-[#0165E1]"
                      : "text-[#1d1d1f]/55 hover:text-[#1d1d1f]/85"
                  }`}
                  onClick={() => {
                    if (item.id === view) return;
                    setView(item.id);
                    setPanelOpen(false);
                    setKeyMenu(null);
                    setWakeCapturing(false);
                    setTriggerCapturing(false);
                  }}
                >
                  <Icon size={15} strokeWidth={on ? 2.35 : 2} />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 按键间拖拽幽灵图标 */}
      {internalDrag ? (
        <div
          className="pointer-events-none fixed z-[60] flex size-10 items-center justify-center rounded-[12px] shadow-lg"
          style={{
            left: internalDrag.x,
            top: internalDrag.y,
            transform: "translate(-50%, -50%)",
            background: "rgba(255,255,255,0.55)",
            border: "1px solid rgba(255,255,255,0.7)",
            backdropFilter: "blur(8px)",
          }}
        >
          <MiniTargetIcon target={internalDrag.target} size={28} />
        </div>
      ) : null}

      {/* 按键右键菜单 */}
      {keyMenu ? (
        <>
          <button
            type="button"
            className="fixed inset-0 z-40 cursor-default bg-transparent"
            aria-label="关闭菜单"
            onClick={() => setKeyMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setKeyMenu(null);
            }}
          />
          <div
            className="fixed z-50 min-w-[168px] rounded-[12px] py-1.5"
            style={{
              left: Math.min(keyMenu.x, window.innerWidth - 180),
              top: Math.min(keyMenu.y, window.innerHeight - 280),
              background: "rgba(255,255,255,0.28)",
              border: "1px solid rgba(255,255,255,0.55)",
              boxShadow:
                "0 2px 8px rgba(0,0,0,0.1), inset 0 1px 0 rgba(255,255,255,0.7)",
              backdropFilter: "blur(10px) saturate(1.25)",
              WebkitBackdropFilter: "blur(10px) saturate(1.25)",
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="px-3 py-1 text-[11px] font-medium text-[#86868b]">
              按键 {keyMenu.key}
            </div>
            {KEY_MENU_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.id}
                  role="menuitem"
                  tabIndex={0}
                  className={`mx-1.5 flex cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 py-[3px] text-left text-[14px] hover:bg-[#0165E1] hover:text-white ${
                    item.danger ? "text-[#ff3b30]" : "text-[#1d1d1f]"
                  }`}
                  onClick={() => void onKeyMenuAction(item.id, keyMenu.key)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void onKeyMenuAction(item.id, keyMenu.key);
                    }
                  }}
                >
                  <Icon size={14} strokeWidth={2.25} className="opacity-80" />
                  {item.label}
                </div>
              );
            })}
          </div>
        </>
      ) : null}

      {/* 绑定编辑抽屉 */}
      {panelOpen && selectedKey ? (
        <div
          className="absolute inset-x-0 bottom-0 z-30 px-5 pb-5"
          style={{ animation: "hk-slide-up 180ms ease-out" }}
        >
          <div
            className="mx-auto max-w-[720px] rounded-[16px] bg-[#eef0f4] p-4 shadow-[0_12px_32px_rgba(0,0,0,0.16)]"
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="text-[13px] font-medium">
                绑定按键{" "}
                <span className="rounded-md bg-black/[0.06] px-1.5 py-0.5 font-semibold">
                  {selectedKey}
                </span>
                <span className="ml-2 text-[12px] font-normal text-[#6e6e73]">
                  {active?.accelerator || buildAccel(mods, selectedKey)}
                </span>
              </div>
              <button
                type="button"
                className="rounded-full p-1 text-[#6e6e73] hover:bg-black/[0.06]"
                onClick={() => void closeEditor()}
              >
                <X size={16} />
              </button>
            </div>

            <div className="mb-3 flex flex-wrap gap-2">
              {(
                [
                  ["ctrl", "Ctrl"],
                  ["alt", "Alt"],
                  ["shift", "Shift"],
                ] as const
              ).map(([id, label]) => {
                const on = mods[id];
                return (
                  <button
                    key={id}
                    type="button"
                    className={`rounded-[10px] px-3 py-1.5 text-[12px] font-medium transition ${
                      on
                        ? "bg-[#1d1d1f] text-white"
                        : "bg-white/70 text-[#1d1d1f] ring-1 ring-black/10"
                    }`}
                    onClick={() => {
                      const next = { ...mods, [id]: !on };
                      // 至少保留一个修饰键
                      if (!next.ctrl && !next.alt && !next.shift) return;
                      applyMods(next);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-[#6e6e73]">
                  名称
                </label>
                <Input
                  value={activeTarget?.name ?? ""}
                  onChange={(e) => patchActiveTarget({ name: e.target.value })}
                  className="bg-white/80"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[#6e6e73]">
                  动作
                </label>
                <select
                  className="h-8 w-full rounded-lg border border-input bg-white/80 px-2.5 text-[13px] outline-none"
                  value={activeTarget?.actionType ?? "open-path"}
                  onChange={(e) => {
                    const actionType = e.target.value as HotkeyActionType;
                    patchActiveTarget({
                      actionType,
                      actionValue:
                        actionType === "open-builtin"
                          ? activeTarget?.actionValue || "word"
                          : activeTarget?.actionValue || "",
                    });
                  }}
                >
                  {ACTION_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="mt-3">
              <label className="mb-1 block text-[11px] text-[#6e6e73]">
                {(activeTarget?.actionType ?? "open-path") === "open-url"
                  ? "网址"
                  : (activeTarget?.actionType ?? "open-path") === "open-builtin"
                    ? "内置应用"
                    : (activeTarget?.actionType ?? "open-path") === "run-command"
                      ? "指令"
                      : "路径"}
              </label>
              {(activeTarget?.actionType ?? "open-path") === "open-builtin" ? (
                <select
                  className="h-8 w-full rounded-lg border border-input bg-white/80 px-2.5 text-[13px] outline-none"
                  value={activeTarget?.actionValue || "word"}
                  onChange={(e) =>
                    patchActiveTarget({ actionValue: e.target.value })
                  }
                >
                  {BUILTIN_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="flex gap-2">
                  <Input
                    className="bg-white/80"
                    value={activeTarget?.actionValue ?? ""}
                    placeholder={
                      (activeTarget?.actionType ?? "open-path") === "open-url"
                        ? "https://…"
                        : (activeTarget?.actionType ?? "open-path") ===
                            "run-command"
                          ? "start notepad"
                          : "选择或输入路径"
                    }
                    onChange={(e) =>
                      patchActiveTarget({ actionValue: e.target.value })
                    }
                  />
                  {(activeTarget?.actionType ?? "open-path") !== "open-url" &&
                  (activeTarget?.actionType ?? "open-path") !== "run-command" ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8 shrink-0 bg-white/80"
                      onClick={() => void pickPath()}
                    >
                      <FolderOpen size={14} className="mr-1" />
                      浏览
                    </Button>
                  ) : null}
                </div>
              )}
            </div>

            <div className="mt-3 flex items-center justify-between">
              <label className="inline-flex items-center gap-2 text-[12px]">
                <input
                  type="checkbox"
                  className="accent-[#1d1d1f]"
                  checked={active?.enabled ?? true}
                  onChange={(e) =>
                    patchActiveBinding({ enabled: e.target.checked })
                  }
                />
                启用
              </label>
              <Button
                type="button"
                variant="ghost"
                className="h-8 text-[#ff3b30] hover:bg-[#ff3b30]/10 hover:text-[#ff3b30]"
                onClick={onRemoveActive}
              >
                <Trash2 size={14} className="mr-1" />
                清除此键
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
