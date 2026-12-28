/**
 * Cross-platform OS detection, keyboard shortcut formatting, network classification,
 * and clipboard fallback helpers shared across Web and Tauri Desktop.
 */

export type HubNetworkKind = "local" | "private_lan" | "https" | "public_http";

/**
 * Detects macOS safely in browser, WKWebView, WebView2, and Node/Vitest environments.
 */
export function isMacOS(platformOverride?: string): boolean {
  if (typeof platformOverride === "string") {
    return /mac|darwin/i.test(platformOverride);
  }
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|darwin/i.test(raw);
}

/**
 * Detects Windows safely in browser, WebView2, and Node/Vitest environments.
 */
export function isWindowsOS(platformOverride?: string): boolean {
  if (typeof platformOverride === "string") {
    return /win/i.test(platformOverride);
  }
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /win/i.test(raw);
}

/**
 * Returns the localized native OS credential store name for user-facing copy:
 * - Windows: `"Windows 凭据管理器"`
 * - macOS: `"macOS 钥匙串"`
 * - Linux / other: `"系统密钥环"`
 */
export function credentialStoreName(platformOverride?: string): string {
  if (isWindowsOS(platformOverride)) return "Windows 凭据管理器";
  if (isMacOS(platformOverride)) return "macOS 钥匙串";
  return "系统密钥环";
}

/**
 * Returns `{ "data-tauri-drag-region": "" }` ONLY when running inside a macOS Overlay titlebar.
 * Windows and Linux retain native OS titlebars (or dedicated custom titlebar strip on Windows)
 * and MUST NEVER attach page drag regions on content headers, preventing accidental window
 * dragging when selecting page headings (PR-A-P0-6).
 */
export function macDragRegionProps(isMacOverlay: boolean): Record<string, string> {
  return isMacOverlay ? { "data-tauri-drag-region": "" } : {};
}

/**
 * Returns `{ "data-tauri-drag-region": "" }` ONLY for the dedicated Windows frameless custom
 * titlebar strip (`WindowControls.tsx`), keeping all drag-region attributes centralized here.
 */
export function customTitlebarDragProps(enabled: boolean): Record<string, string> {
  return enabled ? { "data-tauri-drag-region": "" } : {};
}

const INTERACTIVE_TITLEBAR_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [contenteditable="true"], [data-no-drag="true"], h1, h2, h3, h4, h5, h6';

const INTERACTIVE_TITLEBAR_TAGS = new Set([
  "BUTTON",
  "A",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);

/**
 * Returns true if an event target inside a custom titlebar is an interactive control or heading
 * that must never initiate native window dragging or double-click maximize.
 */
export function isInteractiveTitlebarTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    closest?: (selector: string) => unknown;
    tagName?: string;
    getAttribute?: (name: string) => string | null;
  };
  if (typeof el.closest === "function") {
    try {
      if (el.closest(INTERACTIVE_TITLEBAR_SELECTOR)) return true;
    } catch {
      // Fall through to tag/attribute checks
    }
  }
  if (typeof el.tagName === "string" && INTERACTIVE_TITLEBAR_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  if (typeof el.getAttribute === "function") {
    if (
      el.getAttribute("role") === "button" ||
      el.getAttribute("contenteditable") === "true" ||
      el.getAttribute("data-no-drag") === "true"
    ) {
      return true;
    }
  }
  return false;
}

export interface DesktopChromeAttributes {
  customTitlebar?: boolean;
  macVibrancy?: boolean;
}

/**
 * Synchronizes `data-custom-titlebar` and `data-mac-vibrancy` attributes on the document root
 * so `desktop-chrome-v2.css` enables Windows frameless chrome spacing and macOS native sidebar
 * vibrancy cleanly without affecting standard Web browsers or Linux desktops.
 */
export function syncDesktopChromeAttributes(
  flags: DesktopChromeAttributes,
  root?: Pick<HTMLElement, "setAttribute" | "removeAttribute"> | null,
): void {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!target) return;
  if (flags.customTitlebar) {
    target.setAttribute("data-custom-titlebar", "true");
  } else {
    target.removeAttribute("data-custom-titlebar");
  }
  if (flags.macVibrancy) {
    target.setAttribute("data-mac-vibrancy", "true");
  } else {
    target.removeAttribute("data-mac-vibrancy");
  }
}

/**
 * Returns `"⌘"` on macOS and `"Ctrl"` on Windows/Linux.
 */
export function modKeyLabel(macOverride?: boolean): "⌘" | "Ctrl" {
  const mac = macOverride ?? isMacOS();
  return mac ? "⌘" : "Ctrl";
}

/**
 * Formats a primary-modifier keyboard shortcut cleanly per OS.
 * Example: `formatShortcut("K")` -> `"⌘K"` on macOS, `"Ctrl+K"` on Windows/Linux.
 */
export function formatShortcut(
  key: string,
  opts?: { shift?: boolean; alt?: boolean; isMac?: boolean },
): string {
  const mac = opts?.isMac ?? isMacOS();
  const displayKey = key.length === 1 ? key.toUpperCase() : key;
  if (mac) {
    const parts = ["⌘"];
    if (opts?.shift) parts.push("⇧");
    if (opts?.alt) parts.push("⌥");
    parts.push(displayKey);
    return parts.join("");
  }
  const parts = ["Ctrl"];
  if (opts?.shift) parts.push("Shift");
  if (opts?.alt) parts.push("Alt");
  parts.push(displayKey);
  return parts.join("+");
}

/**
 * Inspector drawer toggle shortcut label:
 * - macOS: `⌘.`
 * - Windows/Linux: `Ctrl+\` (avoids Microsoft Pinyin Chinese punctuation `Ctrl+.` collision!)
 */
export function inspectorShortcutLabel(macOverride?: boolean): string {
  const mac = macOverride ?? isMacOS();
  return mac ? "⌘." : "Ctrl+\\";
}

/**
 * Side Chat (旁聊) toggle shortcut label:
 * - macOS: `⌘⌥S`
 * - Windows/Linux: `Ctrl+Alt+S`
 */
export function sidechatShortcutLabel(macOverride?: boolean): string {
  const mac = macOverride ?? isMacOS();
  return mac ? "⌘⌥S" : "Ctrl+Alt+S";
}

/**
 * Matches `⌘⌥S` (macOS) or `Ctrl+Alt+S` (Windows/Linux).
 * Checks `e.code === "KeyS"` in addition to `e.key` because macOS Option+S produces `ß`.
 */
export function isSidechatShortcutEvent(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key" | "code">,
  macOverride?: boolean,
): boolean {
  const mac = macOverride ?? isMacOS();
  const isS = e.code === "KeyS" || e.key.toLowerCase() === "s";
  if (!isS || !e.altKey || e.shiftKey) return false;
  if (mac) {
    return Boolean(e.metaKey && !e.ctrlKey);
  }
  return Boolean(e.ctrlKey && !e.metaKey);
}

/**
 * Matches the platform-appropriate Inspector toggle keystroke without colliding
 * with Windows Microsoft Pinyin `Ctrl+.`.
 */
export function isInspectorShortcutEvent(e: KeyboardEvent, macOverride?: boolean): boolean {
  const mac = macOverride ?? isMacOS();
  if (mac) {
    return (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      (e.key === "." || e.code === "Period" || e.key === "\\" || e.code === "Backslash")
    );
  }
  const isCtrlBackslash =
    e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey &&
    (e.key === "\\" || e.code === "Backslash");
  const isCtrlShiftI =
    e.ctrlKey &&
    e.shiftKey &&
    !e.metaKey &&
    !e.altKey &&
    e.key.toLowerCase() === "i";
  return isCtrlBackslash || isCtrlShiftI;
}

function parseIPv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Classifies a Hub URL into security/network tiers:
 * - `"https"`: TLS-protected connection (always safe)
 * - `"local"`: loopback (`localhost`, `127.0.0.0/8`, `::1`)
 * - `"private_lan"`: RFC1918 (`10/8`, `172.16/12`, `192.168/16`), Tailscale CGNAT (`100.64/10`),
 *   link-local (`169.254/16`), IPv6 ULA (`fc00::/7`) / link-local (`fe80::/10`), or `.local`/`.lan`/`.internal`/`.ts.net`
 * - `"public_http"`: plaintext HTTP to a public/routable address (warrants dismissible warning)
 */
export function classifyHubNetwork(url: string): HubNetworkKind {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "https:") return "https";
    if (parsed.protocol !== "http:") return "public_http";

    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (rawHost === "localhost" || rawHost === "::1" || rawHost === "0.0.0.0") {
      return "local";
    }

    const ipv4 = parseIPv4Octets(rawHost);
    if (ipv4) {
      const [a, b] = ipv4;
      // 127.0.0.0/8 loopback
      if (a === 127) return "local";
      // RFC1918: 10.0.0.0/8
      if (a === 10) return "private_lan";
      // RFC1918: 172.16.0.0/12
      if (a === 172 && b >= 16 && b <= 31) return "private_lan";
      // RFC1918: 192.168.0.0/16
      if (a === 192 && b === 168) return "private_lan";
      // Tailscale / RFC6598 CGNAT: 100.64.0.0/10 (100.64.0.0 – 100.127.255.255)
      if (a === 100 && b >= 64 && b <= 127) return "private_lan";
      // Link-local: 169.254.0.0/16
      if (a === 169 && b === 254) return "private_lan";
      return "public_http";
    }

    // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
    if (rawHost.includes(":")) {
      if (/^(fc|fd)[0-9a-f]{2}:/i.test(rawHost) || /^fe[89ab][0-9a-f]:/i.test(rawHost)) {
        return "private_lan";
      }
      return "public_http";
    }

    // Local / private DNS suffixes (mDNS, Tailscale MagicDNS, internal LAN domains)
    if (
      rawHost.endsWith(".local") ||
      rawHost.endsWith(".lan") ||
      rawHost.endsWith(".home") ||
      rawHost.endsWith(".internal") ||
      rawHost.endsWith(".ts.net") ||
      !rawHost.includes(".")
    ) {
      return "private_lan";
    }

    return "public_http";
  } catch {
    return "local";
  }
}

/**
 * Copies text to clipboard using Clipboard API when available, falling back to a hidden
 * `<textarea>` + `document.execCommand("copy")` for non-HTTPS LAN Web consoles (P2-7).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. insecure HTTP LAN origin)
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
