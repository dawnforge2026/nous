/**
 * Pure UX & security helpers for the v0.7.3 Browser Takeover Center (`BrowserTakeoverView`,
 * `App`, `NeedsYouView`, `ConversationStage`).
 *
 * Kept DOM-minimal and side-effect-free so all cross-OS modifier mappings, URL scheme guards,
 * lease ownership rules, and Tauri/global shortcut bypasses are thoroughly unit-tested.
 */

import { isMacOS, isWindowsOS } from "./platform.js";
import type {
  BrowserLaunchMode,
  BrowserStreamMode,
  BrowserTabOwner,
  BrowserTakeoverHandoffKind,
  BrowserTakeoverStatus,
} from "./api.js";

export type BrowserOsPlatform = "darwin" | "linux" | "win32";

export type BrowserLeaseOwnership = "human_ad_hoc" | "bot_takeover" | "bot_spectate";

export interface ActiveBrowserLeaseRef {
  hubUrl: string;
  nodeId: string;
  profileId: string;
  leaseId: string;
  ownership: BrowserLeaseOwnership;
}

export interface BrowserTakeoverRouteParams {
  nodeId?: string;
  profileId?: string;
  leaseId?: string;
  takeoverId?: string;
  mode?: BrowserStreamMode;
}

/** DOM attribute placed on the hidden browser takeover IME `<input>` element. */
export const BROWSER_TAKEOVER_INPUT_ATTR = "data-browser-takeover-input";

/**
 * 16ms (~60Hz) throttle interval for `mouseMoved` forwarding over `/ws/browser/...`
 * so hover menus, tooltips, and drag gestures feel fluid without flooding CDP.
 * End-to-end frame `ack` remains strictly gated on `<canvas>` `drawImage()` completion.
 */
export const BROWSER_MOUSE_MOVE_THROTTLE_MS = 16;

export function shouldForwardThrottledMouseMove(
  lastMouseMoveAtMs: number,
  nowMs: number,
  throttleMs: number = BROWSER_MOUSE_MOVE_THROTTLE_MS,
): boolean {
  return nowMs - lastMouseMoveAtMs >= throttleMs;
}

export const CDP_MODIFIER_ALT = 1;
export const CDP_MODIFIER_CTRL = 2;
export const CDP_MODIFIER_META = 4;
export const CDP_MODIFIER_SHIFT = 8;

/**
 * Only ad-hoc human-created browser tabs may be released when leaving the page or switching
 * nodes/profiles. Active Bot tabs (`bot_takeover` / `bot_spectate`) MUST NEVER be released.
 */
export function shouldReleaseLeaseOnUnmount(
  ownership: BrowserLeaseOwnership | null | undefined,
): boolean {
  return ownership === "human_ad_hoc";
}

/**
 * Any `leaseId` arriving via URL deep-link query params (`#/browser?lease=...`) was NOT
 * created ad-hoc by `BrowserTakeoverView`, so it MUST NEVER be tagged `"human_ad_hoc"`
 * (which would delete an externally-owned Bot lease on unmount or node/profile switch).
 */
export function resolveInboundDeepLinkLeaseOwnership(
  mode: BrowserStreamMode,
): Exclude<BrowserLeaseOwnership, "human_ad_hoc"> {
  return mode === "spectate" ? "bot_spectate" : "bot_takeover";
}

/**
 * Detects whether the active DOM element is the hidden browser takeover input trap.
 */
export function isBrowserTakeoverInputFocused(
  activeElement: Pick<Element, "getAttribute"> | null | undefined,
): boolean {
  if (!activeElement || typeof activeElement.getAttribute !== "function") {
    return false;
  }
  return activeElement.getAttribute(BROWSER_TAKEOVER_INPUT_ATTR) === "true";
}

/**
 * Global `window.addEventListener("keydown")` shortcuts (Cmd/Ctrl+K/B/R/N/,, Esc, Inspector)
 * must stand down while typing into the remote browser canvas.
 */
export function shouldBypassGlobalShortcutForBrowserTakeover(
  activeElement: Pick<Element, "getAttribute"> | null | undefined,
): boolean {
  return isBrowserTakeoverInputFocused(activeElement);
}

const BYPASSED_NATIVE_MENU_ACTIONS = new Set([
  "open-command-palette",
  "toggle-sidebar",
  "reload-data",
  "toggle-inspector",
  "new-session",
  "open-settings",
  "find",
]);

/**
 * Native Tauri menu events (`lib.rs` -> `nous:native-action`) bypass DOM `keydown`, so
 * `App.tsx` must also guard them while the browser takeover input has focus.
 * `quit-requested` is intentionally NEVER bypassed so users can always quit the desktop app.
 */
export function shouldBypassNativeMenuActionForBrowserTakeover(
  action: string,
  activeElement: Pick<Element, "getAttribute"> | null | undefined,
): boolean {
  if (!isBrowserTakeoverInputFocused(activeElement)) return false;
  return BYPASSED_NATIVE_MENU_ACTIONS.has(action);
}

/**
 * Detects the local OS platform for bidirectional keyboard shortcut mapping.
 */
export function detectLocalBrowserPlatform(platformOverride?: string): BrowserOsPlatform {
  if (isMacOS(platformOverride)) return "darwin";
  if (isWindowsOS(platformOverride)) return "win32";
  return "linux";
}

export function computeCdpModifiers(e: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): number {
  return (
    (e.altKey ? CDP_MODIFIER_ALT : 0) |
    (e.ctrlKey ? CDP_MODIFIER_CTRL : 0) |
    (e.metaKey ? CDP_MODIFIER_META : 0) |
    (e.shiftKey ? CDP_MODIFIER_SHIFT : 0)
  );
}

export interface RemoteKeyboardWsEvent {
  type: "input_keyboard";
  eventType: "keyDown" | "keyUp" | "char";
  key?: string;
  code?: string;
  text?: string;
  windowsVirtualKeyCode?: number;
  modifiers?: number;
  commands?: string[];
}

export type MappedRemoteKeyAction =
  | { action: "ignore" }
  | { action: "allow_native_paste" }
  | { action: "insert_text"; text: string; preventDefault: true }
  | { action: "send_key_events"; events: RemoteKeyboardWsEvent[]; preventDefault: true };

export interface KeyboardEventLike {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  keyCode?: number;
  isComposing?: boolean;
}

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Meta",
  "Alt",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
  "Unidentified",
]);

const SPECIAL_KEY_VK: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

function letterVirtualKeyCode(lowerChar: string): number | undefined {
  if (lowerChar.length !== 1) return undefined;
  const code = lowerChar.charCodeAt(0);
  if (code >= 97 && code <= 122) {
    return code - 32; // 'a'..'z' -> 65..90
  }
  if (code >= 48 && code <= 57) {
    return code; // '0'..'9' -> 48..57
  }
  return undefined;
}

function getDarwinEditCommands(lowerKey: string, shiftKey: boolean): string[] | undefined {
  if (lowerKey === "a" && !shiftKey) return ["selectAll"];
  if (lowerKey === "c" && !shiftKey) return ["copy"];
  if (lowerKey === "x" && !shiftKey) return ["cut"];
  if (lowerKey === "z" && !shiftKey) return ["undo"];
  if ((lowerKey === "z" && shiftKey) || (lowerKey === "y" && !shiftKey)) return ["redo"];
  return undefined;
}

/**
 * Translates a local DOM `keydown` event into the exact CDP-compatible WS keyboard actions
 * for the target remote node OS:
 * - Guards CJK IME (`isComposing`, `keyCode === 229`, `key === "Process"`) and Safari/WKWebView
 *   post-`compositionend` spurious Enter (`< 50ms`).
 * - Leaves `Cmd/Ctrl+V` un-prevented (`allow_native_paste`) so the hidden `<input>` `onPaste`
 *   event handles clipboard text cleanly across macOS Tauri, Windows WebView2, and HTTP LAN browsers.
 * - Performs bidirectional `darwin <-> linux/win32` primary editing chord translation
 *   (`A/C/X/Z/Y`), attaching CDP `commands` (`["selectAll"]`, `["undo"]`, `["redo"]`, etc.)
 *   when targeting remote `darwin` Chromium.
 * - Supports full navigation/editing keys (`Delete`, `Home`, `End`, `PageUp`, `PageDown`,
 *   `Space`, `Shift+Tab`, `Arrow*`, `F1`..`F12`) with exact CDP modifier bitmask
 *   (`Alt=1, Ctrl=2, Meta=4, Shift=8`).
 */
export function mapRemoteKeyboardEvent(
  e: KeyboardEventLike,
  opts: {
    localPlatform: BrowserOsPlatform;
    remotePlatform: BrowserOsPlatform;
    msSinceCompositionEnd?: number;
  },
): MappedRemoteKeyAction {
  if (e.isComposing || e.keyCode === 229 || e.key === "Process") {
    return { action: "ignore" };
  }

  // Safari / macOS WKWebView dispatches an Enter keydown immediately after compositionend
  if (
    e.key === "Enter" &&
    typeof opts.msSinceCompositionEnd === "number" &&
    opts.msSinceCompositionEnd >= 0 &&
    opts.msSinceCompositionEnd < 50
  ) {
    return { action: "ignore" };
  }

  if (MODIFIER_ONLY_KEYS.has(e.key)) {
    return { action: "ignore" };
  }

  const lower = e.key.toLowerCase();
  const isLocalMac = opts.localPlatform === "darwin";
  const isRemoteMac = opts.remotePlatform === "darwin";
  const isLocalPrimaryMod = isLocalMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;

  // Allow native paste so `<input onPaste>` receives clipboardData without permission popups
  if (isLocalPrimaryMod && !e.altKey && !e.shiftKey && lower === "v") {
    return { action: "allow_native_paste" };
  }

  // Bidirectional editing chords (A/C/X/Z/Y) with remote macOS CDP `commands` support
  if (
    isLocalPrimaryMod &&
    !e.altKey &&
    (lower === "a" || lower === "c" || lower === "x" || lower === "z" || lower === "y")
  ) {
    const primaryBit = isRemoteMac ? CDP_MODIFIER_META : CDP_MODIFIER_CTRL;
    // Win/Linux Ctrl+Y -> macOS Meta+Shift+Z (Redo)
    const isWinRedoToMac = isRemoteMac && !isLocalMac && lower === "y" && !e.shiftKey;
    const targetLower = isWinRedoToMac ? "z" : lower;
    const targetShift = isWinRedoToMac ? true : e.shiftKey;
    const targetKey = targetShift ? targetLower.toUpperCase() : targetLower;
    const targetCode = `Key${targetLower.toUpperCase()}`;
    const modifiers = primaryBit | (targetShift ? CDP_MODIFIER_SHIFT : 0);
    const vk = letterVirtualKeyCode(targetLower);
    const commands = isRemoteMac ? getDarwinEditCommands(lower, e.shiftKey) : undefined;

    return {
      action: "send_key_events",
      preventDefault: true,
      events: [
        {
          type: "input_keyboard",
          eventType: "keyDown",
          key: targetKey,
          code: targetCode,
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers,
          ...(commands ? { commands } : {}),
        },
        {
          type: "input_keyboard",
          eventType: "keyUp",
          key: targetKey,
          code: targetCode,
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers,
        },
      ],
    };
  }

  // Space key: send keyDown (with text: " ") + keyUp so both text inputs and button/scroll actions work
  if ((e.key === " " || e.code === "Space") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const modifiers = computeCdpModifiers(e);
    return {
      action: "send_key_events",
      preventDefault: true,
      events: [
        {
          type: "input_keyboard",
          eventType: "keyDown",
          key: " ",
          code: "Space",
          text: " ",
          windowsVirtualKeyCode: SPECIAL_KEY_VK[" "],
          modifiers,
        },
        {
          type: "input_keyboard",
          eventType: "keyUp",
          key: " ",
          code: "Space",
          windowsVirtualKeyCode: SPECIAL_KEY_VK[" "],
          modifiers,
        },
      ],
    };
  }

  // Plain printable single character without Ctrl/Meta/Alt -> insert_text
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    return {
      action: "insert_text",
      text: e.key,
      preventDefault: true,
    };
  }

  // Special navigation / editing / function keys (Delete, Home, End, PageUp, PageDown, Shift+Tab, Arrows, Enter, etc.)
  const specialVk = SPECIAL_KEY_VK[e.key];
  if (specialVk !== undefined) {
    let modifiers = computeCdpModifiers(e);
    // Remap primary modifier for cross-OS editing navigation (e.g. Cmd+Backspace / Cmd+Arrow on Mac -> Ctrl on Linux/Win)
    if (isLocalPrimaryMod && opts.localPlatform !== opts.remotePlatform) {
      modifiers =
        (isRemoteMac ? CDP_MODIFIER_META : CDP_MODIFIER_CTRL) |
        (e.altKey ? CDP_MODIFIER_ALT : 0) |
        (e.shiftKey ? CDP_MODIFIER_SHIFT : 0);
    }
    return {
      action: "send_key_events",
      preventDefault: true,
      events: [
        {
          type: "input_keyboard",
          eventType: "keyDown",
          key: e.key,
          code: e.code || e.key,
          ...(e.key === "Enter" ? { text: "\r" } : {}),
          windowsVirtualKeyCode: specialVk,
          modifiers,
        },
        {
          type: "input_keyboard",
          eventType: "keyUp",
          key: e.key,
          code: e.code || e.key,
          windowsVirtualKeyCode: specialVk,
          modifiers,
        },
      ],
    };
  }

  // Other modified single-character shortcuts (e.g., Ctrl/Cmd+R, Ctrl/Cmd+L, Alt+D)
  if (e.key.length === 1 && (e.ctrlKey || e.metaKey || e.altKey)) {
    let modifiers = computeCdpModifiers(e);
    if (isLocalPrimaryMod && opts.localPlatform !== opts.remotePlatform) {
      modifiers =
        (isRemoteMac ? CDP_MODIFIER_META : CDP_MODIFIER_CTRL) |
        (e.altKey ? CDP_MODIFIER_ALT : 0) |
        (e.shiftKey ? CDP_MODIFIER_SHIFT : 0);
    }
    const vk = letterVirtualKeyCode(lower);
    return {
      action: "send_key_events",
      preventDefault: true,
      events: [
        {
          type: "input_keyboard",
          eventType: "keyDown",
          key: e.key,
          code: e.code || e.key,
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers,
        },
        {
          type: "input_keyboard",
          eventType: "keyUp",
          key: e.key,
          code: e.code || e.key,
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers,
        },
      ],
    };
  }

  return { action: "ignore" };
}

export type BrowserUrlNormalizeResult =
  | { ok: true; url: string }
  | { ok: false; code: "EMPTY" | "DISALLOWED_SCHEME" | "INVALID_URL"; error: string };

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * Normalizes a URL entered in the Browser Takeover navigation bar:
 * - Strictly rejects dangerous/internal schemes (`javascript:`, `file:`, `chrome:`, `data:`, `vbscript:`, `about:`, `blob:`, `edge:`, etc.).
 * - Normalizes bare hosts (`sso.example.com/login`, `localhost:3000`) to `https://...`.
 * - Accepts valid `http://` and `https://` URLs.
 */
export function normalizeBrowserNavigateUrl(rawInput: string): BrowserUrlNormalizeResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, code: "EMPTY", error: "请输入目标网址" };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, code: "INVALID_URL", error: "网址不能包含空格" };
  }

  const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = `${schemeMatch[1]!.toLowerCase()}:`;
    // Note: distinguish `localhost:8080/path` or `127.0.0.1:8080` (host:port) from real schemes!
    const afterColon = trimmed.slice(schemeMatch[0].length);
    const looksLikeHostPort = /^\d+(?:\/|$|\?|#)/.test(afterColon);

    if (!looksLikeHostPort) {
      if (scheme !== "http:" && scheme !== "https:") {
        return {
          ok: false,
          code: "DISALLOWED_SCHEME",
          error: `不支持 ${scheme} 协议，仅允许 http:// 或 https:// 网址`,
        };
      }
      try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
          return { ok: false, code: "INVALID_URL", error: "无效的网址格式" };
        }
        return { ok: true, url: parsed.toString() };
      } catch {
        return { ok: false, code: "INVALID_URL", error: "无效的网址格式" };
      }
    }
  }

  if (trimmed.startsWith("//")) {
    return { ok: false, code: "INVALID_URL", error: "请输入完整的 http:// 或 https:// 网址" };
  }

  try {
    const candidate = `https://${trimmed}`;
    const parsed = new URL(candidate);
    if (!parsed.hostname || parsed.hostname.startsWith(".") || parsed.hostname.endsWith(".")) {
      return { ok: false, code: "INVALID_URL", error: "请输入有效的域名或地址" };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, code: "INVALID_URL", error: "无效的网址格式" };
  }
}

/**
 * Selects the default stream mode when focusing a browser tab:
 * - Unpaused Bot tabs open in read-only `spectate` mode so humans never hijack Bot focus by accident.
 * - Paused Bot tabs (or the active takeover's lease) and human/unmanaged tabs open in `interactive` mode.
 */
export function resolveDefaultStreamModeForTab(
  tab: {
    owner?: BrowserTabOwner;
    paused?: boolean;
    leaseId?: string | null;
  },
  activeTakeoverLeaseId?: string | null,
): BrowserStreamMode {
  if (tab.owner === "bot") {
    if (tab.paused || (activeTakeoverLeaseId && tab.leaseId === activeTakeoverLeaseId)) {
      return "interactive";
    }
    return "spectate";
  }
  return "interactive";
}

/**
 * Resolves a safe screenshot thumbnail URL from a takeover record or durable event.
 */
export function resolveTakeoverThumbnailUrl(
  hubUrl: string,
  artifactId?: string | null,
  signedUrl?: string | null,
): string | null {
  const base = hubUrl.replace(/\/$/, "");
  if (signedUrl && signedUrl.trim()) {
    const clean = signedUrl.trim();
    if (/^https?:\/\//i.test(clean)) return clean;
    if (clean.startsWith("/")) return `${base}${clean}`;
  }
  if (artifactId && artifactId.trim()) {
    return `${base}/api/v1/artifacts/${encodeURIComponent(artifactId.trim())}`;
  }
  return null;
}

/**
 * Human-readable Chinese status metadata for Browser Takeover badges in Needs You,
 * ConversationStage inline cards, and BrowserTakeoverView.
 */
export function getTakeoverStatusMeta(status: BrowserTakeoverStatus | string): {
  label: string;
  badgeClass: string;
  isOpen: boolean;
} {
  switch (status) {
    case "waiting_human":
      return { label: "等待接管", badgeClass: "ui-badge-warn", isOpen: true };
    case "in_progress":
      return { label: "接管中", badgeClass: "ui-badge-accent", isOpen: true };
    case "completed":
      return { label: "已完成", badgeClass: "ui-badge-ok", isOpen: false };
    case "cancelled":
      return { label: "已取消", badgeClass: "", isOpen: false };
    case "expired":
      return { label: "已过期", badgeClass: "ui-badge-danger", isOpen: false };
    case "superseded":
      return { label: "已作废", badgeClass: "", isOpen: false };
    default:
      return { label: status || "未知", badgeClass: "", isOpen: false };
  }
}

export function normalizeBrowserLaunchMode(raw: unknown): BrowserLaunchMode | undefined {
  if (raw === "headless" || raw === "headed" || raw === "attach") {
    return raw;
  }
  return undefined;
}

export function normalizeBrowserTakeoverHandoffKind(
  raw: unknown,
): BrowserTakeoverHandoffKind | undefined {
  if (raw === "canvas_stream" || raw === "native_window") {
    return raw;
  }
  return undefined;
}

/**
 * Concise Chinese badge metadata for browser launch modes (`headless` / `headed` / `attach`).
 */
export function getBrowserLaunchModeMeta(
  mode: BrowserLaunchMode | null | undefined,
): { mode: BrowserLaunchMode; label: string; badgeClass: string } | null {
  switch (mode) {
    case "headless":
      return { mode: "headless", label: "无头", badgeClass: "" };
    case "headed":
      return { mode: "headed", label: "有头窗口", badgeClass: "ui-badge-accent" };
    case "attach":
      return { mode: "attach", label: "系统浏览器", badgeClass: "ui-badge-ok" };
    default:
      return null;
  }
}

/**
 * Formats browser mode escalation errors into clean user-facing guidance,
 * highlighting `BROWSER_HEADED_UNAVAILABLE` when a node lacks a graphical desktop.
 */
export function formatBrowserEscalateError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (raw.includes("BROWSER_HEADED_UNAVAILABLE")) {
    return "当前节点无图形桌面环境（BROWSER_HEADED_UNAVAILABLE），无法切换有头窗口，请改用远程画面接管。";
  }
  return raw.trim() || "切换有头真窗口失败";
}

/**
 * Returns the OS-specific copyable CLI fallback command when a node's browser engine is unready.
 */
export function getBrowserInstallCliCommand(platform: BrowserOsPlatform | string | undefined): {
  label: string;
  command: string;
} {
  if (platform === "win32") {
    return {
      label: "Windows PowerShell 引导脚本",
      command: "powershell -ExecutionPolicy Bypass -File .\\deploy\\windows\\bootstrap-nous-node.ps1",
    };
  }
  if (platform === "darwin") {
    return {
      label: "macOS 终端安装命令",
      command: "npx agent-browser install",
    };
  }
  return {
    label: "Linux 终端安装命令（含系统依赖）",
    command: "npx agent-browser install --with-deps",
  };
}
