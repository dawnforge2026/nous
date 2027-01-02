import {
  Palette,
  Puzzle,
  Radio,
  Server,
  Shield,
  SlidersHorizontal,
  Wrench,
} from "lucide-react";
import type { ClientDeviceRecord } from "../../lib/api.js";
import { isMacOS } from "../../lib/platform.js";

export type SettingsSectionId =
  | "appearance"
  | "hub"
  | "channels"
  | "nodes"
  | "plugins"
  | "invariants"
  | "advanced";

export const MOBILE_PAIRING_POLL_INTERVAL_MS = 2_000;

/**
 * Pure section-scoped lazy-fetch policy for SettingsView:
 * - `"hub"` fetches paired mobile client devices only
 * - `"advanced"` fetches Hub lifecycle hooks & E2EE relay state only
 * - `"appearance"`, `"nodes"`, `"invariants"` trigger 0 unnecessary Settings API fetches
 */
export function shouldFetchSettingsSectionData(section: SettingsSectionId): {
  fetchClientDevices: boolean;
  fetchHooksAndRelay: boolean;
} {
  return {
    fetchClientDevices: section === "hub",
    fetchHooksAndRelay: section === "advanced",
  };
}

/**
 * Detects a newly paired active mobile device compared against the baseline device IDs
 * captured when the current QR pairing ticket was issued.
 */
export function detectNewlyPairedDevice(
  baselineDeviceIds: ReadonlySet<string>,
  nextDevices: readonly ClientDeviceRecord[],
): ClientDeviceRecord | null {
  for (const dev of nextDevices) {
    if (dev.status === "active" && !baselineDeviceIds.has(dev.deviceId)) {
      return dev;
    }
  }
  return null;
}

export const SPOTLIGHT_SHORTCUT_PRESETS: readonly string[] = [
  "CmdOrCtrl+Shift+Space",
  "Alt+Space",
];

/**
 * Formats a DOM keyboard event into a canonical Tauri global shortcut accelerator string
 * (e.g. `"CmdOrCtrl+Shift+Space"`, `"Alt+K"`), returning `null` if no modifier or valid key is pressed.
 */
export function formatKeyboardEventToShortcutSpec(e: {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): string | null {
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push("CmdOrCtrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (mods.length === 0) return null;

  const rawKey = e.key;
  if (
    rawKey === "Control" ||
    rawKey === "Meta" ||
    rawKey === "Alt" ||
    rawKey === "Shift" ||
    rawKey === "Dead" ||
    rawKey === "Process"
  ) {
    return null;
  }

  let mainKey: string | null = null;
  if (e.code === "Space" || rawKey === " ") {
    mainKey = "Space";
  } else if (e.code && /^Key([A-Z])$/.test(e.code)) {
    mainKey = e.code.slice(3);
  } else if (e.code && /^Digit([0-9])$/.test(e.code)) {
    mainKey = e.code.slice(5);
  } else if (/^[a-zA-Z]$/.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  } else if (/^[0-9]$/.test(rawKey)) {
    mainKey = rawKey;
  } else if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  }

  if (!mainKey) return null;
  return `${mods.join("+")}+${mainKey}`;
}

export function formatGlobalShortcutLabel(spec: string | null, mac = isMacOS()): string {
  if (!spec) return "已禁用";
  if (!mac) return spec.replace(/CmdOrCtrl/g, "Ctrl");
  return spec
    .replace(/CmdOrCtrl/g, "⌘")
    .replace(/Shift/g, "⇧")
    .replace(/Alt/g, "⌥")
    .replace(/Ctrl/g, "⌃")
    .replace(/\+/g, "");
}

export const SETTINGS_NAV_SECTIONS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  icon: typeof Palette;
}> = [
  { id: "appearance", label: "外观与交互", icon: Palette },
  { id: "hub", label: "Hub 与连接", icon: Server },
  { id: "channels", label: "通道桥接 (IM Channels)", icon: Radio },
  { id: "nodes", label: "节点与桌面权限", icon: SlidersHorizontal },
  { id: "plugins", label: "插件与扩展 (Plugins)", icon: Puzzle },
  { id: "invariants", label: "全局硬约束 (INVARIANTS.md)", icon: Shield },
  { id: "advanced", label: "高级与开发者", icon: Wrench },
];

export function formatBundleBuiltAt(iso?: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return iso;
  }
}

/**
 * Normalizes a client device or relay peer scope list, defaulting to `["full"]`
 * when absent or empty and preserving unique order.
 */
export function normalizePeerScopes(scopes?: readonly string[] | null): string[] {
  if (!scopes || scopes.length === 0) return ["full"];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of scopes) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : ["full"];
}

/**
 * Computes the next scope array when toggling the `"admin"` scope on a device or relay peer.
 * Guarantees the resulting scope list is never empty (preserves `"full"` or falls back to `["full"]`).
 */
export function computeToggledAdminScopes(scopes?: readonly string[] | null): {
  currentScopes: string[];
  hasAdmin: boolean;
  nextScopes: string[];
} {
  const currentScopes = normalizePeerScopes(scopes);
  const hasAdmin = currentScopes.includes("admin");
  if (hasAdmin) {
    const withoutAdmin = currentScopes.filter((s) => s !== "admin");
    return {
      currentScopes,
      hasAdmin: true,
      nextScopes: withoutAdmin.length > 0 ? withoutAdmin : ["full"],
    };
  }
  return {
    currentScopes,
    hasAdmin: false,
    nextScopes: [...currentScopes, "admin"],
  };
}

export function getScopeBadgeClass(scope: string): string {
  if (scope === "admin") return "ui-badge ui-badge-warn mono";
  if (scope === "read_only") return "ui-badge ui-badge-info mono";
  return "ui-badge mono";
}
