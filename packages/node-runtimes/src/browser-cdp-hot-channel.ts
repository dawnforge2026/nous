import WebSocket from "ws";

const DEFAULT_CDP_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_CDP_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_NAV_WAIT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 40;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

const CDP_SESSION_LOST_RE =
  /session with given id not found|no target with given id|target closed|inspected target navigated or closed|websocket is not open|cdp connection closed|cdp socket error/i;

const PLAYWRIGHT_SELECTOR_PREFIX_RE = /^(?:text|role|xpath|css|id|data-testid|nth|internal):|=/i;
const PLAYWRIGHT_PSEUDO_RE = /:(?:has-text|text|text-is|text-matches|visible|nth-match)\b|>>/;

export class CdpNonLoopbackError extends Error {
  constructor(message: string) {
    super(`CDP_NON_LOOPBACK_BLOCKED: ${message}`);
    this.name = "CdpNonLoopbackError";
  }
}

/**
 * Signals that the CDP hot channel cannot execute a specific op (e.g., socket disconnected,
 * target attach failed, unsupported selector syntax, or unknown key name) so `BrowserBridge`
 * should fall back cleanly to `agent-browser` CLI.
 */
export class CdpFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CdpFallbackError";
  }
}

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url: string;
  attached?: boolean;
}

export interface CdpOpenDialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
}

export interface CdpCommandOptions {
  sessionId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BrowserCdpHotChannelPoolOptions {
  createWebSocket?: (url: string) => WebSocket;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  idleTimeoutMs?: number;
}

interface PendingCdpRequest {
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface SessionEventWaiter {
  sessionId: string;
  methods: ReadonlySet<string>;
  resolve: (method: string, params: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

/**
 * Fail-closed validator ensuring a CDP WebSocket URL strictly targets loopback (`ws:` on
 * `127.0.0.1`, `[::1]`, or `localhost`) with no embedded credentials.
 */
export function assertLoopbackCdpUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new CdpNonLoopbackError("CDP WebSocket URL is empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CdpNonLoopbackError(`Invalid CDP WebSocket URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "ws:") {
    throw new CdpNonLoopbackError(
      `Disallowed CDP protocol "${parsed.protocol}"; only loopback ws: is permitted`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new CdpNonLoopbackError("CDP WebSocket URL must not contain embedded credentials");
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new CdpNonLoopbackError(
      `Disallowed non-loopback CDP host "${parsed.hostname}"; only 127.0.0.1, [::1], or localhost are permitted`,
    );
  }
  return parsed.toString();
}

export function isAgentBrowserRefTarget(target: string | undefined): boolean {
  return typeof target === "string" && /^@e\d+$/i.test(target.trim());
}

export function isHotEligibleCssSelector(selector: string | undefined): boolean {
  if (typeof selector !== "string") return false;
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (isAgentBrowserRefTarget(trimmed)) return false;
  if (PLAYWRIGHT_PSEUDO_RE.test(trimmed)) return false;
  // Allow attribute selectors like `[data-testid="foo"]` or `input[type="text"]`,
  // while rejecting Playwright engine prefixes like `text=Submit` or `xpath=//div`.
  if (/^(?:text|role|xpath|css|id|data-testid|nth|internal)=/i.test(trimmed)) return false;
  if (
    PLAYWRIGHT_SELECTOR_PREFIX_RE.test(trimmed) &&
    !trimmed.includes("[") &&
    /^[a-z-]+=/i.test(trimmed)
  ) {
    return false;
  }
  return true;
}

function makeAbortError(reason?: unknown): Error {
  const err = new Error(
    reason instanceof Error
      ? `Browser CDP operation aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Browser CDP operation aborted: ${reason}`
        : "Browser CDP operation aborted",
  );
  err.name = "AbortError";
  return err;
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function matchesBrowserUrlPattern(currentUrl: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  if (!trimmed.includes("*")) {
    return currentUrl.includes(trimmed);
  }
  let regexSrc = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "*" && trimmed[i + 1] === "*") {
      regexSrc += ".*";
      i += 1;
    } else if (trimmed[i] === "*") {
      regexSrc += "[^/]*";
    } else {
      regexSrc += trimmed[i]!.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  const hasSchemeOrWildcardPrefix = trimmed.startsWith("**") || trimmed.includes("://");
  const re = new RegExp(hasSchemeOrWildcardPrefix ? `^${regexSrc}$` : regexSrc);
  return re.test(currentUrl);
}

interface KeyDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

const NAMED_KEY_MAP: Readonly<Record<string, KeyDescriptor>> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

function parseKeyChord(rawKey: string): { descriptor: KeyDescriptor; modifiers: number } | null {
  const parts = rawKey.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const bit = MODIFIER_BITS[parts[i]!.toLowerCase()];
    if (!bit) return null;
    modifiers |= bit;
  }

  const main = parts[parts.length - 1]!;
  const named = NAMED_KEY_MAP[main];
  if (named) {
    return { descriptor: named, modifiers };
  }

  if (main.length === 1) {
    const ch = main;
    const upper = ch.toUpperCase();
    const charCode = upper.charCodeAt(0);
    if (charCode >= 65 && charCode <= 90) {
      return {
        descriptor: {
          key: ch,
          code: `Key${upper}`,
          windowsVirtualKeyCode: charCode,
          ...(modifiers === 0 || modifiers === 8 ? { text: ch } : {}),
        },
        modifiers,
      };
    }
    if (charCode >= 48 && charCode <= 57) {
      return {
        descriptor: {
          key: ch,
          code: `Digit${ch}`,
          windowsVirtualKeyCode: charCode,
          ...(modifiers === 0 ? { text: ch } : {}),
        },
        modifiers,
      };
    }
  }

  return null;
}

/**
 * Persistent browser-level loopback CDP WebSocket connection with flattened per-tab session
 * caching (`Target.attachToTarget({ targetId, flatten: true })`), automatic detachment cleanup,
 * idle timeout (`.unref()`), and `AbortSignal` support.
 */
export interface CdpPointerActionResult {
  matchedLocator?: string;
  stableLocators?: string[];
  tagName?: string;
}

export interface CdpFillActionResult {
  matchedLocator?: string;
  stableLocators?: string[];
  isPasswordInput?: boolean;
  inputNameHint?: string;
}

export interface CdpSelectActionResult {
  matchedLocator?: string;
  stableLocators?: string[];
}

export interface CdpStableLocatorInspection {
  found: boolean;
  locators: string[];
  isPasswordInput: boolean;
  inputNameHint?: string;
  tagName?: string;
}

/**
 * Shared in-page DOM helper injected into `Runtime.evaluate` for multi-candidate stable locator
 * resolution (`CSS`, `css=...`, `role=<role>[name='...']`, `text=...`) and ranked stable
 * locator extraction (`[data-testid]`, `#id`, `[aria-label]`, `[name]`, `role=...`, short CSS, `text=...`).
 */
function buildBrowserLocatorHelpersJs(): string {
  return `
    const isVisibleEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const normText = (s) => String(s || "").replace(/\\s+/g, " ").trim();

    const getImplicitRole = (el) => {
      const explicit = (el.getAttribute && el.getAttribute("role") || "").trim().toLowerCase();
      if (explicit) return explicit;
      const tag = (el.tagName || "").toLowerCase();
      if (tag === "button") return "button";
      if (tag === "a" && el.hasAttribute("href")) return "link";
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "dialog") return "dialog";
      if (tag === "option") return "option";
      if (/^h[1-6]$/.test(tag)) return "heading";
      if (tag === "input") {
        const type = ((el.getAttribute("type") || el.type || "text") + "").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        return "textbox";
      }
      if (el.isContentEditable) return "textbox";
      return "";
    };

    const getAccessibleName = (el) => {
      if (!el || el.nodeType !== 1) return "";
      const ariaLabel = normText(el.getAttribute && el.getAttribute("aria-label"));
      if (ariaLabel) return ariaLabel;
      const labelledBy = normText(el.getAttribute && el.getAttribute("aria-labelledby"));
      if (labelledBy) {
        const parts = labelledBy.split(/\\s+/).map((id) => {
          const ref = document.getElementById(id);
          return ref ? normText(ref.innerText || ref.textContent) : "";
        }).filter(Boolean);
        if (parts.length > 0) return parts.join(" ");
      }
      const tag = (el.tagName || "").toLowerCase();
      if (tag === "input" || tag === "select" || tag === "textarea") {
        if (el.id) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) {
            const t = normText(lbl.innerText || lbl.textContent);
            if (t) return t;
          }
        }
        const parentLbl = el.closest && el.closest("label");
        if (parentLbl) {
          const t = normText(parentLbl.innerText || parentLbl.textContent);
          if (t) return t;
        }
        const type = ((el.getAttribute("type") || el.type || "") + "").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset") {
          const v = normText(el.value);
          if (v) return v;
        }
        const ph = normText(el.getAttribute("placeholder"));
        if (ph) return ph;
      }
      const title = normText(el.getAttribute && el.getAttribute("title"));
      if (title) return title;
      const alt = normText(el.getAttribute && el.getAttribute("alt"));
      if (alt) return alt;
      return normText(el.innerText || el.textContent);
    };

    const isPasswordLikeEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const type = ((el.getAttribute && el.getAttribute("type")) || el.type || "").toLowerCase();
      if (type === "password") return true;
      const ac = ((el.getAttribute && el.getAttribute("autocomplete")) || "").toLowerCase();
      if (ac.includes("password") || ac === "one-time-code") return true;
      const meta = [
        el.id || "",
        (el.getAttribute && el.getAttribute("name")) || "",
        (el.getAttribute && el.getAttribute("aria-label")) || "",
        (el.getAttribute && el.getAttribute("placeholder")) || "",
      ].join(" ").toLowerCase();
      return /\\b(?:password|passwd|pwd|passcode|secret|api[_-]?key|token|otp)\\b/i.test(meta);
    };

    const cssEscape = (val) => {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(val);
      }
      return String(val).replace(/[^a-zA-Z0-9_-]/g, (ch) => "\\\\" + ch);
    };

    const attrQuote = (val) => JSON.stringify(String(val));

    const isUniqueCss = (sel, targetEl) => {
      try {
        const list = document.querySelectorAll(sel);
        return list.length === 1 && list[0] === targetEl;
      } catch {
        return false;
      }
    };

    const buildShortCssPath = (el) => {
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 4) {
        const tag = (cur.tagName || "").toLowerCase();
        if (!tag || tag === "html" || tag === "body") break;
        const dtid = cur.getAttribute && cur.getAttribute("data-testid");
        if (dtid && dtid.length <= 64) {
          parts.unshift('[data-testid=' + attrQuote(dtid) + ']');
          break;
        }
        if (cur.id && cur.id.length <= 64 && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(cur.id)) {
          parts.unshift("#" + cssEscape(cur.id));
          break;
        }
        let seg = tag;
        const clsList = Array.from(cur.classList || []).filter((c) => c && c.length <= 40 && !/^\\d/.test(c)).slice(0, 2);
        if (clsList.length > 0) {
          seg += clsList.map((c) => "." + cssEscape(c)).join("");
        }
        const parent = cur.parentElement;
        if (parent) {
          const sameTagSiblings = Array.from(parent.children).filter((s) => s.tagName === cur.tagName);
          if (sameTagSiblings.length > 1) {
            const idx = sameTagSiblings.indexOf(cur) + 1;
            seg += ":nth-of-type(" + idx + ")";
          }
        }
        parts.unshift(seg);
        const candidate = parts.join(" > ");
        if (isUniqueCss(candidate, el)) return candidate;
        cur = parent;
        depth += 1;
      }
      const joined = parts.join(" > ");
      return joined && isUniqueCss(joined, el) ? joined : null;
    };

    const extractStableLocators = (el) => {
      if (!el || el.nodeType !== 1) return [];
      const out = [];
      const add = (loc) => {
        if (!loc || typeof loc !== "string") return;
        const t = loc.trim();
        if (!t || t.length > 512 || t.startsWith("-") || /^@e\\d+$/i.test(t)) return;
        if (!out.includes(t) && out.length < 6) out.push(t);
      };
      for (const attr of ["data-testid", "data-test", "data-cy"]) {
        const v = el.getAttribute && el.getAttribute(attr);
        if (v && v.trim().length > 0 && v.trim().length <= 120) {
          const sel = "[" + attr + "=" + attrQuote(v.trim()) + "]";
          if (isUniqueCss(sel, el)) add(sel);
        }
      }
      if (el.id && el.id.trim().length > 0 && el.id.trim().length <= 120) {
        const sel = "#" + cssEscape(el.id.trim());
        if (isUniqueCss(sel, el)) add(sel);
      }
      const aria = el.getAttribute && el.getAttribute("aria-label");
      if (aria && aria.trim().length > 0 && aria.trim().length <= 120) {
        const sel = "[aria-label=" + attrQuote(aria.trim()) + "]";
        if (isUniqueCss(sel, el)) add(sel);
      }
      const nameAttr = el.getAttribute && el.getAttribute("name");
      const tag = (el.tagName || "").toLowerCase();
      if (nameAttr && nameAttr.trim().length > 0 && nameAttr.trim().length <= 120) {
        const sel = tag + "[name=" + attrQuote(nameAttr.trim()) + "]";
        if (isUniqueCss(sel, el)) add(sel);
      }
      const role = getImplicitRole(el);
      const accName = getAccessibleName(el);
      if (role && accName && accName.length <= 64 && !isPasswordLikeEl(el)) {
        add("role=" + role + "[name=" + attrQuote(accName) + "]");
      }
      const shortCss = buildShortCssPath(el);
      if (shortCss) add(shortCss);
      if ((tag === "button" || tag === "a" || role === "button" || role === "link") && accName && accName.length <= 48 && !isPasswordLikeEl(el)) {
        add("text=" + attrQuote(accName));
      }
      return out;
    };

    const queryLocatorElements = (rawLocator) => {
      const loc = String(rawLocator || "").trim();
      if (!loc || loc.startsWith("-") || /^@e\\d+$/i.test(loc)) return [];

      if (/^css=/i.test(loc)) {
        const css = loc.slice(4).trim();
        if (!css) return [];
        try {
          return Array.from(document.querySelectorAll(css));
        } catch {
          return [];
        }
      }

      const roleMatch = /^role=([a-z0-9_-]+)(?:\\[name=(?:"([^"]*)"|'([^']*)')\\])?$/i.exec(loc);
      if (roleMatch) {
        const targetRole = roleMatch[1].toLowerCase();
        const targetName = (roleMatch[2] ?? roleMatch[3] ?? "").trim().toLowerCase();
        const all = Array.from(document.querySelectorAll("*"));
        const matches = [];
        for (const el of all) {
          if (getImplicitRole(el) !== targetRole) continue;
          if (targetName) {
            const name = getAccessibleName(el).toLowerCase();
            if (name !== targetName) continue;
          }
          matches.push(el);
        }
        return matches;
      }

      if (/^text=/i.test(loc)) {
        const rawText = loc.slice(5).trim();
        if (!rawText) return [];
        let exact = false;
        let needle = rawText;
        if (
          (rawText.startsWith('"') && rawText.endsWith('"') && rawText.length >= 2) ||
          (rawText.startsWith("'") && rawText.endsWith("'") && rawText.length >= 2)
        ) {
          exact = true;
          needle = rawText.slice(1, -1);
        }
        const needleNorm = normText(needle).toLowerCase();
        if (!needleNorm) return [];
        const all = Array.from(document.querySelectorAll("button, a, [role='button'], [role='link'], input, label, li, span, div, p, h1, h2, h3, h4, h5, h6, td, th"));
        const matched = [];
        for (const el of all) {
          const txt = normText(el.innerText || el.textContent).toLowerCase();
          if (!txt) continue;
          const ok = exact ? txt === needleNorm : txt.includes(needleNorm);
          if (!ok) continue;
          // Skip ancestors when a child element also matches (prefer deepest matching element)
          const hasMatchingChild = Array.from(el.children || []).some((ch) => {
            const ct = normText(ch.innerText || ch.textContent).toLowerCase();
            return exact ? ct === needleNorm : ct.includes(needleNorm);
          });
          if (!hasMatchingChild) matched.push(el);
        }
        // Prefer interactive elements first
        const isInteractive = (el) => {
          const t = (el.tagName || "").toLowerCase();
          const r = (el.getAttribute && el.getAttribute("role") || "").toLowerCase();
          return t === "button" || t === "a" || t === "input" || r === "button" || r === "link";
        };
        matched.sort((a, b) => Number(isInteractive(b)) - Number(isInteractive(a)));
        return matched;
      }

      try {
        return Array.from(document.querySelectorAll(loc));
      } catch {
        return [];
      }
    };

    const resolveFirstLocator = (locators, requireVisible) => {
      for (const loc of locators) {
        const els = queryLocatorElements(loc);
        if (els.length === 0) continue;
        if (requireVisible) {
          const vis = els.find((el) => isVisibleEl(el));
          if (vis) return { el: vis, matchedLocator: loc };
        } else {
          const vis = els.find((el) => isVisibleEl(el));
          return { el: vis || els[0], matchedLocator: loc };
        }
      }
      return null;
    };
  `;
}

function buildInlineSingleElLocatorExtractorJs(): string {
  return `
    const __isPw = (e) => {
      const t = ((e.getAttribute && e.getAttribute("type")) || e.type || "").toLowerCase();
      if (t === "password") return true;
      const ac = ((e.getAttribute && e.getAttribute("autocomplete")) || "").toLowerCase();
      if (ac.includes("password") || ac === "one-time-code") return true;
      const m = [e.id || "", (e.getAttribute && e.getAttribute("name")) || "", (e.getAttribute && e.getAttribute("aria-label")) || "", (e.getAttribute && e.getAttribute("placeholder")) || ""].join(" ");
      return /\\b(?:password|passwd|pwd|passcode|secret|api[_-]?key|token|otp)\\b/i.test(m);
    };
    const __stable = (e) => {
      const out = [];
      const add = (s) => { if (s && !s.startsWith("-") && !/^@e\\d+$/i.test(s) && !out.includes(s) && out.length < 6) out.push(s); };
      const uniq = (sel) => { try { const n = document.querySelectorAll(sel); return n.length === 1 && n[0] === e; } catch { return false; } };
      const esc = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\\\" + c));
      for (const a of ["data-testid", "data-test", "data-cy"]) {
        const v = e.getAttribute && e.getAttribute(a);
        if (v && v.trim() && v.trim().length <= 120) {
          const sel = "[" + a + "=" + JSON.stringify(v.trim()) + "]";
          if (uniq(sel)) add(sel);
        }
      }
      if (e.id && e.id.trim() && e.id.trim().length <= 120) {
        const sel = "#" + esc(e.id.trim());
        if (uniq(sel)) add(sel);
      }
      const aria = e.getAttribute && e.getAttribute("aria-label");
      if (aria && aria.trim() && aria.trim().length <= 120) {
        const sel = "[aria-label=" + JSON.stringify(aria.trim()) + "]";
        if (uniq(sel)) add(sel);
      }
      const nm = e.getAttribute && e.getAttribute("name");
      const tag = (e.tagName || "").toLowerCase();
      if (nm && nm.trim() && nm.trim().length <= 120) {
        const sel = tag + "[name=" + JSON.stringify(nm.trim()) + "]";
        if (uniq(sel)) add(sel);
      }
      return out;
    };
  `;
}

export class CdpBrowserConnection {
  private readonly ws: WebSocket;
  private readonly commandTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly onClosed: () => void;

  private nextId = 1;
  private closed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<number, PendingCdpRequest>();
  private readonly targetToSession = new Map<string, string>();
  private readonly sessionToTarget = new Map<string, string>();
  private readonly attachInFlight = new Map<string, Promise<string>>();
  private readonly openDialogs = new Map<string, CdpOpenDialogInfo>();
  private readonly eventWaiters = new Set<SessionEventWaiter>();

  private constructor(
    public readonly cdpUrl: string,
    ws: WebSocket,
    opts: {
      commandTimeoutMs: number;
      idleTimeoutMs: number;
      onClosed: () => void;
    },
  ) {
    this.ws = ws;
    this.commandTimeoutMs = opts.commandTimeoutMs;
    this.idleTimeoutMs = opts.idleTimeoutMs;
    this.onClosed = opts.onClosed;
  }

  public static async connect(
    rawCdpUrl: string,
    opts: {
      createWebSocket: (url: string) => WebSocket;
      connectTimeoutMs: number;
      commandTimeoutMs: number;
      idleTimeoutMs: number;
      onClosed: () => void;
      signal?: AbortSignal;
    },
  ): Promise<CdpBrowserConnection> {
    const validatedUrl = assertLoopbackCdpUrl(rawCdpUrl);
    if (opts.signal?.aborted) {
      throw makeAbortError(opts.signal.reason);
    }

    const ws = opts.createWebSocket(validatedUrl);
    const conn = new CdpBrowserConnection(validatedUrl, ws, {
      commandTimeoutMs: opts.commandTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      onClosed: opts.onClosed,
    });

    // CRITICAL (`AGENTS.md` §5): ALWAYS attach `ws.on("message", ...)` BEFORE awaiting `open`
    // so immediate server frames are never dropped.
    ws.on("message", (raw) => conn.handleMessage(raw));

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
        opts.signal?.removeEventListener("abort", onAbort);
        if (err) {
          conn.close("connect_failed");
          reject(err);
        } else {
          resolve();
        }
      };

      const onOpen = () => finish();
      const onError = (err: Error) =>
        finish(new CdpFallbackError(`CDP socket error: ${err.message}`));
      const onClose = () => finish(new CdpFallbackError("CDP socket closed before opening"));
      const onAbort = () => finish(makeAbortError(opts.signal?.reason));
      const timer = setTimeout(
        () => finish(new CdpFallbackError(`CDP connect timed out after ${opts.connectTimeoutMs}ms`)),
        opts.connectTimeoutMs,
      );
      timer.unref?.();

      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      if (ws.readyState === WebSocket.OPEN) {
        finish();
      }
    });

    ws.on("error", (err) => {
      conn.handleDisconnect(new CdpFallbackError(`CDP socket error: ${err.message}`));
    });
    ws.on("close", () => {
      conn.handleDisconnect(new CdpFallbackError("CDP connection closed"));
    });

    conn.touchIdleTimer();
    return conn;
  }

  public get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  public getOpenDialog(sessionId: string): CdpOpenDialogInfo | null {
    return this.openDialogs.get(sessionId) ?? null;
  }

  public invalidateTarget(targetId: string): void {
    const sid = this.targetToSession.get(targetId);
    this.targetToSession.delete(targetId);
    if (sid) {
      this.sessionToTarget.delete(sid);
      this.openDialogs.delete(sid);
    }
  }

  public async attachTarget(
    targetId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<string> {
    if (!this.isOpen) {
      throw new CdpFallbackError("CDP connection closed");
    }
    const cached = this.targetToSession.get(targetId);
    if (cached) return cached;

    const existing = this.attachInFlight.get(targetId);
    if (existing) return existing;

    const promise = (async () => {
      const res = (await this.send(
        "Target.attachToTarget",
        { targetId, flatten: true },
        opts,
      )) as { sessionId?: unknown };
      const sessionId = typeof res?.sessionId === "string" ? res.sessionId : "";
      if (!sessionId) {
        throw new CdpFallbackError(`CDP Target.attachToTarget did not return sessionId for ${targetId}`);
      }
      this.targetToSession.set(targetId, sessionId);
      this.sessionToTarget.set(sessionId, targetId);
      // Best-effort Page.enable for navigation & JS dialog events on our flattened session
      await this.send("Page.enable", {}, { sessionId, signal: opts.signal, timeoutMs: 3_000 }).catch(
        () => undefined,
      );
      return sessionId;
    })();

    this.attachInFlight.set(targetId, promise);
    try {
      return await promise;
    } finally {
      if (this.attachInFlight.get(targetId) === promise) {
        this.attachInFlight.delete(targetId);
      }
    }
  }

  public async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    opts: CdpCommandOptions = {},
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw makeAbortError(opts.signal.reason);
    }
    if (!this.isOpen) {
      throw new CdpFallbackError("CDP connection closed");
    }
    this.touchIdleTimer();

    const id = this.nextId++;
    const timeoutMs = Math.max(100, opts.timeoutMs ?? this.commandTimeoutMs);

    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          this.pending.delete(id);
        }
      };

      const onAbort = () => {
        cleanup();
        reject(makeAbortError(opts.signal?.reason));
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => opts.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        sessionId: opts.sessionId,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        cleanupAbort,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params && Object.keys(params).length > 0) {
        payload.params = params;
      }
      if (opts.sessionId) {
        payload.sessionId = opts.sessionId;
      }

      try {
        this.ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            cleanup();
            reject(new CdpFallbackError(`CDP send failed: ${err.message}`));
          }
        });
      } catch (err) {
        cleanup();
        reject(
          new CdpFallbackError(
            `CDP send failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  public waitForSessionEvent(
    sessionId: string,
    methods: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ method: string; params: Record<string, unknown> }> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal.reason));
    }
    if (!this.isOpen) {
      return Promise.reject(new CdpFallbackError("CDP connection closed"));
    }

    const methodSet = new Set(methods);
    return new Promise((resolve, reject) => {
      const waiter: SessionEventWaiter = {
        sessionId,
        methods: methodSet,
        resolve: (method, params) => {
          clearTimeout(waiter.timer);
          waiter.cleanupAbort?.();
          this.eventWaiters.delete(waiter);
          resolve({ method, params });
        },
        reject: (err) => {
          clearTimeout(waiter.timer);
          waiter.cleanupAbort?.();
          this.eventWaiters.delete(waiter);
          reject(err);
        },
        timer: setTimeout(() => {
          this.eventWaiters.delete(waiter);
          waiter.cleanupAbort?.();
          reject(new Error(`Timed out waiting for CDP event (${methods.join("|")})`));
        }, Math.max(50, timeoutMs)),
      };
      waiter.timer.unref?.();

      if (signal) {
        const onAbort = () => waiter.reject(makeAbortError(signal.reason));
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.eventWaiters.add(waiter);
    });
  }

  public close(reason = "disposed"): void {
    if (this.closed) return;
    this.handleDisconnect(new CdpFallbackError(`CDP connection closed (${reason})`));
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
    } catch {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
    }
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.closed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.close("idle_timeout");
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf-8")) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as {
      id?: number;
      method?: string;
      sessionId?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: number; message?: string };
    };

    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pending.delete(msg.id);
      if (msg.error) {
        const message = msg.error.message || `CDP error ${String(msg.error.code ?? "")}`;
        if (msg.error.code === -32001 || CDP_SESSION_LOST_RE.test(message)) {
          if (pending.sessionId) {
            this.invalidateSessionId(pending.sessionId);
          }
          pending.reject(new CdpFallbackError(message));
        } else {
          pending.reject(new Error(message));
        }
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const params = msg.params ?? {};
      if (msg.method === "Target.detachedFromTarget") {
        const detachedSid = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const detachedTarget = typeof params.targetId === "string" ? params.targetId : undefined;
        if (detachedSid) this.invalidateSessionId(detachedSid);
        if (detachedTarget) this.invalidateTarget(detachedTarget);
        return;
      }

      if (msg.method === "Page.javascriptDialogOpening" && msg.sessionId) {
        this.openDialogs.set(msg.sessionId, {
          type: typeof params.type === "string" ? params.type : "alert",
          message: typeof params.message === "string" ? params.message : "",
          ...(typeof params.defaultPrompt === "string"
            ? { defaultPrompt: params.defaultPrompt }
            : {}),
          ...(typeof params.url === "string" ? { url: params.url } : {}),
        });
      } else if (msg.method === "Page.javascriptDialogClosed" && msg.sessionId) {
        this.openDialogs.delete(msg.sessionId);
      }

      if (msg.sessionId && this.eventWaiters.size > 0) {
        for (const waiter of [...this.eventWaiters]) {
          if (waiter.sessionId === msg.sessionId && waiter.methods.has(msg.method)) {
            waiter.resolve(msg.method, params);
          }
        }
      }
    }
  }

  private invalidateSessionId(sessionId: string): void {
    const targetId = this.sessionToTarget.get(sessionId);
    this.sessionToTarget.delete(sessionId);
    if (targetId && this.targetToSession.get(targetId) === sessionId) {
      this.targetToSession.delete(targetId);
    }
    this.openDialogs.delete(sessionId);

    const err = new CdpFallbackError(`CDP target session detached (${sessionId})`);
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.sessionId === sessionId) {
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        this.pending.delete(id);
        pending.reject(err);
      }
    }
    for (const waiter of [...this.eventWaiters]) {
      if (waiter.sessionId === sessionId) {
        waiter.reject(err);
      }
    }
  }

  private handleDisconnect(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.targetToSession.clear();
    this.sessionToTarget.clear();
    this.attachInFlight.clear();
    this.openDialogs.clear();

    for (const [id, pending] of [...this.pending.entries()]) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pending.delete(id);
      pending.reject(err);
    }
    for (const waiter of [...this.eventWaiters]) {
      waiter.reject(err);
    }
    this.eventWaiters.clear();
    this.onClosed();
  }
}

/**
 * Pool of persistent loopback-only CDP WebSocket connections keyed by `sessionName`,
 * plus high-level tab-scoped hot-channel operation helpers.
 */
export class BrowserCdpHotChannelPool {
  private readonly createWebSocket: (url: string) => WebSocket;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly idleTimeoutMs: number;

  private readonly connections = new Map<string, CdpBrowserConnection>();
  private readonly connectInFlight = new Map<string, Promise<CdpBrowserConnection>>();

  constructor(opts: BrowserCdpHotChannelPoolOptions = {}) {
    this.createWebSocket = opts.createWebSocket ?? ((url) => new WebSocket(url));
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CDP_CONNECT_TIMEOUT_MS;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_CDP_IDLE_TIMEOUT_MS;
  }

  public getConnection(sessionName: string): CdpBrowserConnection | null {
    const conn = this.connections.get(sessionName);
    return conn && conn.isOpen ? conn : null;
  }

  public async getOrConnect(
    sessionName: string,
    rawCdpUrl: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<CdpBrowserConnection> {
    const validatedUrl = assertLoopbackCdpUrl(rawCdpUrl);
    const existing = this.connections.get(sessionName);
    if (existing && existing.isOpen && existing.cdpUrl === validatedUrl) {
      return existing;
    }
    if (existing) {
      existing.close("url_changed_or_stale");
      this.connections.delete(sessionName);
    }

    const inflight = this.connectInFlight.get(sessionName);
    if (inflight) return inflight;

    const promise = CdpBrowserConnection.connect(validatedUrl, {
      createWebSocket: this.createWebSocket,
      connectTimeoutMs: this.connectTimeoutMs,
      commandTimeoutMs: this.commandTimeoutMs,
      idleTimeoutMs: this.idleTimeoutMs,
      signal: opts.signal,
      onClosed: () => {
        if (this.connections.get(sessionName)?.cdpUrl === validatedUrl) {
          this.connections.delete(sessionName);
        }
      },
    });

    this.connectInFlight.set(sessionName, promise);
    try {
      const conn = await promise;
      this.connections.set(sessionName, conn);
      return conn;
    } finally {
      if (this.connectInFlight.get(sessionName) === promise) {
        this.connectInFlight.delete(sessionName);
      }
    }
  }

  public closeSession(sessionName: string, reason = "session_closed"): void {
    const conn = this.connections.get(sessionName);
    if (conn) {
      this.connections.delete(sessionName);
      conn.close(reason);
    }
  }

  public invalidateTarget(sessionName: string, targetId: string): void {
    this.connections.get(sessionName)?.invalidateTarget(targetId);
  }

  public dispose(): void {
    for (const [key, conn] of [...this.connections.entries()]) {
      this.connections.delete(key);
      conn.close("pool_disposed");
    }
    this.connectInFlight.clear();
  }

  // ---------- High-level CDP Hot-Channel Operations ----------

  public async getPageTargets(
    conn: CdpBrowserConnection,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpTargetInfo[]> {
    const res = (await conn.send("Target.getTargets", {}, opts)) as {
      targetInfos?: Array<Record<string, unknown>>;
    };
    const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    const out: CdpTargetInfo[] = [];
    for (const t of infos) {
      if (t.type !== "page" || typeof t.targetId !== "string") continue;
      out.push({
        targetId: t.targetId,
        type: "page",
        ...(typeof t.title === "string" ? { title: t.title } : {}),
        url: typeof t.url === "string" ? t.url : "",
        ...(typeof t.attached === "boolean" ? { attached: t.attached } : {}),
      });
    }
    return out;
  }

  public async closeTarget(
    conn: CdpBrowserConnection,
    targetId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<boolean> {
    conn.invalidateTarget(targetId);
    const res = (await conn.send("Target.closeTarget", { targetId }, opts)) as {
      success?: boolean;
    };
    return res?.success !== false;
  }

  public async evaluateValue<T = unknown>(
    conn: CdpBrowserConnection,
    sessionId: string,
    expression: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const res = (await conn.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: false,
      },
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    )) as {
      result?: { type?: string; value?: unknown; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { className?: string; description?: string };
      };
    };

    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "CDP Runtime.evaluate exception";
      if (
        res.exceptionDetails.exception?.className === "SyntaxError" ||
        /\bSyntaxError\b|not a valid selector/i.test(desc)
      ) {
        throw new CdpFallbackError(`Selector syntax requires CLI fallback: ${desc}`);
      }
      throw new Error(desc);
    }
    return res?.result?.value as T;
  }

  public async getUrl(
    conn: CdpBrowserConnection,
    sessionId: string,
    targetId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<string> {
    try {
      const href = await this.evaluateValue<unknown>(conn, sessionId, "window.location.href", opts);
      if (typeof href === "string" && href.length > 0) {
        return href;
      }
    } catch (err) {
      if (err instanceof CdpFallbackError || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
    }
    const info = (await conn.send(
      "Target.getTargetInfo",
      { targetId },
      { signal: opts.signal, timeoutMs: opts.timeoutMs },
    )) as { targetInfo?: { url?: string } };
    return typeof info?.targetInfo?.url === "string" ? info.targetInfo.url : "";
  }

  public async getText(
    conn: CdpBrowserConnection,
    sessionId: string,
    selector: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<string> {
    const selJson = JSON.stringify(selector);
    const result = await this.evaluateValue<{ found: boolean; text?: string }>(
      conn,
      sessionId,
      `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { found: false };
        return { found: true, text: String(el.innerText ?? el.textContent ?? "").trim() };
      })()`,
      opts,
    );
    if (!result?.found) {
      throw new Error(`Element not found for selector: ${selector}`);
    }
    return result.text ?? "";
  }

  public async exists(
    conn: CdpBrowserConnection,
    sessionId: string,
    selector: string,
    timeoutMs: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const selJson = JSON.stringify(selector);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const checkExpr = `(() => {
      const el = document.querySelector(${selJson});
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    })()`;

    while (true) {
      const remaining = deadline - Date.now();
      const visible = await this.evaluateValue<boolean>(conn, sessionId, checkExpr, {
        signal: opts.signal,
        timeoutMs: Math.max(500, remaining + 500),
      });
      if (visible) return true;
      if (Date.now() >= deadline) return false;
      await sleepAbortable(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())), opts.signal);
    }
  }

  public async waitFor(
    conn: CdpBrowserConnection,
    sessionId: string,
    targetId: string,
    spec:
      | { mode: "selector"; selector: string; state: "visible" | "hidden" | "attached" | "detached" }
      | { mode: "text"; text: string }
      | { mode: "url"; pattern: string }
      | { mode: "load"; loadState: "domcontentloaded" | "load" },
    timeoutMs: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (true) {
      const remaining = deadline - Date.now();
      const cmdTimeout = Math.max(500, remaining + 500);
      let satisfied = false;

      if (spec.mode === "selector") {
        const selJson = JSON.stringify(spec.selector);
        const stateJson = JSON.stringify(spec.state);
        satisfied = await this.evaluateValue<boolean>(
          conn,
          sessionId,
          `(() => {
            const el = document.querySelector(${selJson});
            const state = ${stateJson};
            if (state === "attached") return Boolean(el);
            if (state === "detached") return !el;
            const isVis = (() => {
              if (!el) return false;
              const style = window.getComputedStyle(el);
              if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
                return false;
              }
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            })();
            return state === "visible" ? isVis : !isVis;
          })()`,
          { signal: opts.signal, timeoutMs: cmdTimeout },
        );
      } else if (spec.mode === "text") {
        const textJson = JSON.stringify(spec.text);
        satisfied = await this.evaluateValue<boolean>(
          conn,
          sessionId,
          `(() => {
            const bodyText = (document.body && document.body.innerText) || (document.documentElement && document.documentElement.textContent) || "";
            return bodyText.includes(${textJson});
          })()`,
          { signal: opts.signal, timeoutMs: cmdTimeout },
        );
      } else if (spec.mode === "url") {
        const cur = await this.getUrl(conn, sessionId, targetId, {
          signal: opts.signal,
          timeoutMs: cmdTimeout,
        });
        satisfied = matchesBrowserUrlPattern(cur, spec.pattern);
      } else if (spec.mode === "load") {
        const readyState = await this.evaluateValue<string>(
          conn,
          sessionId,
          "document.readyState",
          { signal: opts.signal, timeoutMs: cmdTimeout },
        );
        satisfied =
          spec.loadState === "domcontentloaded"
            ? readyState === "interactive" || readyState === "complete"
            : readyState === "complete";
      }

      if (satisfied) return;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${spec.mode}`);
      }
      await sleepAbortable(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())), opts.signal);
    }
  }

  public async navigate(
    conn: CdpBrowserConnection,
    sessionId: string,
    url: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const waitBudget = Math.min(opts.timeoutMs ?? DEFAULT_NAV_WAIT_TIMEOUT_MS, DEFAULT_NAV_WAIT_TIMEOUT_MS);
    const navWaiter = conn
      .waitForSessionEvent(
        sessionId,
        ["Page.domContentEventFired", "Page.loadEventFired", "Page.frameStoppedLoading"],
        waitBudget,
        opts.signal,
      )
      .catch(() => null);

    const navRes = (await conn.send(
      "Page.navigate",
      { url },
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    )) as { loaderId?: string; errorText?: string };

    if (navRes?.errorText) {
      throw new Error(`Navigation failed: ${navRes.errorText}`);
    }

    if (navRes?.loaderId) {
      await navWaiter;
    }
  }

  public async navigateHistory(
    conn: CdpBrowserConnection,
    sessionId: string,
    delta: -1 | 1,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const hist = (await conn.send(
      "Page.getNavigationHistory",
      {},
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    )) as { currentIndex?: number; entries?: Array<{ id: number }> };

    const entries = Array.isArray(hist?.entries) ? hist.entries : [];
    const currentIndex = typeof hist?.currentIndex === "number" ? hist.currentIndex : -1;
    const targetEntry = entries[currentIndex + delta];
    if (!targetEntry) {
      return;
    }

    const waitBudget = Math.min(opts.timeoutMs ?? DEFAULT_NAV_WAIT_TIMEOUT_MS, DEFAULT_NAV_WAIT_TIMEOUT_MS);
    const navWaiter = conn
      .waitForSessionEvent(
        sessionId,
        ["Page.domContentEventFired", "Page.loadEventFired", "Page.frameStoppedLoading"],
        waitBudget,
        opts.signal,
      )
      .catch(() => null);

    await conn.send(
      "Page.navigateToHistoryEntry",
      { entryId: targetEntry.id },
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    );
    await navWaiter;
  }

  public async reload(
    conn: CdpBrowserConnection,
    sessionId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const waitBudget = Math.min(opts.timeoutMs ?? DEFAULT_NAV_WAIT_TIMEOUT_MS, DEFAULT_NAV_WAIT_TIMEOUT_MS);
    const navWaiter = conn
      .waitForSessionEvent(
        sessionId,
        ["Page.domContentEventFired", "Page.loadEventFired", "Page.frameStoppedLoading"],
        waitBudget,
        opts.signal,
      )
      .catch(() => null);

    await conn.send("Page.reload", {}, { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs });
    await navWaiter;
  }

  public async pointerAction(
    conn: CdpBrowserConnection,
    sessionId: string,
    selector: string,
    kind: "click" | "dblclick" | "hover",
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpPointerActionResult> {
    const selJson = JSON.stringify(selector);
    const box = await this.evaluateValue<{
      ok: boolean;
      x?: number;
      y?: number;
      stableLocators?: string[];
      tagName?: string;
      reason?: string;
    }>(
      conn,
      sessionId,
      `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { ok: false, reason: "Element not found" };
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          return { ok: false, reason: "Element is not visible (zero bounding box)" };
        }
        ${buildInlineSingleElLocatorExtractorJs()}
        return {
          ok: true,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          stableLocators: __stable(el),
          tagName: (el.tagName || "").toLowerCase(),
        };
      })()`,
      opts,
    );

    if (!box?.ok || typeof box.x !== "number" || typeof box.y !== "number") {
      throw new Error(`${box?.reason || "Element not found"}: ${selector}`);
    }

    const cmdOpts = { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs };
    await conn.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.x, y: box.y, button: "none", buttons: 0 },
      cmdOpts,
    );
    if (kind === "hover") {
      return {
        matchedLocator: selector,
        stableLocators: box.stableLocators,
        tagName: box.tagName,
      };
    }

    const clicks = kind === "dblclick" ? 2 : 1;
    for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
      await conn.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount },
        cmdOpts,
      );
      await conn.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount },
        cmdOpts,
      );
    }
    return {
      matchedLocator: selector,
      stableLocators: box.stableLocators,
      tagName: box.tagName,
    };
  }

  public async pointerActionLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    kind: "click" | "dblclick" | "hover",
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpPointerActionResult> {
    const locsJson = JSON.stringify(locators);
    const box = await this.evaluateValue<{
      ok: boolean;
      x?: number;
      y?: number;
      matchedLocator?: string;
      stableLocators?: string[];
      tagName?: string;
      reason?: string;
    }>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const resolved = resolveFirstLocator(${locsJson}, true) || resolveFirstLocator(${locsJson}, false);
        if (!resolved) return { ok: false, reason: "Element not found" };
        const el = resolved.el;
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          return { ok: false, reason: "Element is not visible (zero bounding box)" };
        }
        return {
          ok: true,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          matchedLocator: resolved.matchedLocator,
          stableLocators: extractStableLocators(el),
          tagName: (el.tagName || "").toLowerCase(),
        };
      })()`,
      opts,
    );

    if (!box?.ok || typeof box.x !== "number" || typeof box.y !== "number") {
      throw new Error(`${box?.reason || "Element not found"}: ${locators.join(" | ")}`);
    }

    const cmdOpts = { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs };
    await conn.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.x, y: box.y, button: "none", buttons: 0 },
      cmdOpts,
    );
    if (kind === "hover") {
      return {
        matchedLocator: box.matchedLocator,
        stableLocators: box.stableLocators,
        tagName: box.tagName,
      };
    }

    const clicks = kind === "dblclick" ? 2 : 1;
    for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
      await conn.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount },
        cmdOpts,
      );
      await conn.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount },
        cmdOpts,
      );
    }
    return {
      matchedLocator: box.matchedLocator,
      stableLocators: box.stableLocators,
      tagName: box.tagName,
    };
  }

  public async fill(
    conn: CdpBrowserConnection,
    sessionId: string,
    selector: string,
    value: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpFillActionResult> {
    const selJson = JSON.stringify(selector);
    const valJson = JSON.stringify(value);
    const res = await this.evaluateValue<{
      ok: boolean;
      reason?: string;
      stableLocators?: string[];
      isPasswordInput?: boolean;
      inputNameHint?: string;
    }>(
      conn,
      sessionId,
      `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { ok: false, reason: "Element not found" };
        if (typeof el.focus === "function") el.focus();
        const tag = (el.tagName || "").toLowerCase();
        ${buildInlineSingleElLocatorExtractorJs()}
        const isPasswordInput = __isPw(el);
        const inputNameHint = (el.getAttribute && (el.getAttribute("name") || el.getAttribute("id") || el.getAttribute("aria-label"))) || "";
        const stableLocators = __stable(el);
        const nextVal = ${valJson};
        if (tag === "input" || tag === "textarea") {
          const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && typeof desc.set === "function") {
            desc.set.call(el, nextVal);
          } else {
            el.value = nextVal;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, stableLocators, isPasswordInput, inputNameHint };
        }
        if (el.isContentEditable) {
          el.textContent = nextVal;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, stableLocators, isPasswordInput, inputNameHint };
        }
        return { ok: false, reason: "Target element is not fillable" };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Fill failed"}: ${selector}`);
    }
    return {
      matchedLocator: selector,
      stableLocators: res.stableLocators,
      isPasswordInput: res.isPasswordInput,
      inputNameHint: res.inputNameHint,
    };
  }

  public async fillLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    value: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpFillActionResult> {
    const locsJson = JSON.stringify(locators);
    const valJson = JSON.stringify(value);
    const res = await this.evaluateValue<{
      ok: boolean;
      reason?: string;
      matchedLocator?: string;
      stableLocators?: string[];
      isPasswordInput?: boolean;
      inputNameHint?: string;
    }>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const resolved = resolveFirstLocator(${locsJson}, true) || resolveFirstLocator(${locsJson}, false);
        if (!resolved) return { ok: false, reason: "Element not found" };
        const el = resolved.el;
        if (typeof el.focus === "function") el.focus();
        const tag = (el.tagName || "").toLowerCase();
        const isPasswordInput = isPasswordLikeEl(el);
        const inputNameHint = (el.getAttribute && (el.getAttribute("name") || el.getAttribute("id") || el.getAttribute("aria-label"))) || "";
        const stableLocators = extractStableLocators(el);
        const nextVal = ${valJson};
        if (tag === "input" || tag === "textarea") {
          const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && typeof desc.set === "function") {
            desc.set.call(el, nextVal);
          } else {
            el.value = nextVal;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return {
            ok: true,
            matchedLocator: resolved.matchedLocator,
            stableLocators,
            isPasswordInput,
            inputNameHint,
          };
        }
        if (el.isContentEditable) {
          el.textContent = nextVal;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return {
            ok: true,
            matchedLocator: resolved.matchedLocator,
            stableLocators,
            isPasswordInput,
            inputNameHint,
          };
        }
        return { ok: false, reason: "Target element is not fillable" };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Fill failed"}: ${locators.join(" | ")}`);
    }
    return {
      matchedLocator: res.matchedLocator,
      stableLocators: res.stableLocators,
      isPasswordInput: res.isPasswordInput,
      inputNameHint: res.inputNameHint,
    };
  }

  public async insertText(
    conn: CdpBrowserConnection,
    sessionId: string,
    text: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    await conn.send(
      "Input.insertText",
      { text },
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    );
  }

  public async press(
    conn: CdpBrowserConnection,
    sessionId: string,
    key: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const parsed = parseKeyChord(key);
    if (!parsed) {
      throw new CdpFallbackError(`Unsupported key chord for CDP hot channel: ${key}`);
    }
    const { descriptor, modifiers } = parsed;
    const cmdOpts = { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs };
    await conn.send(
      "Input.dispatchKeyEvent",
      {
        type: descriptor.text ? "keyDown" : "rawKeyDown",
        key: descriptor.key,
        code: descriptor.code,
        windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
        nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
        modifiers,
        ...(descriptor.text ? { text: descriptor.text, unmodifiedText: descriptor.text } : {}),
      },
      cmdOpts,
    );
    await conn.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: descriptor.key,
        code: descriptor.code,
        windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
        nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
        modifiers,
      },
      cmdOpts,
    );
  }

  public async select(
    conn: CdpBrowserConnection,
    sessionId: string,
    selector: string,
    value: string,
    by: "value" | "label",
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpSelectActionResult> {
    const selJson = JSON.stringify(selector);
    const valJson = JSON.stringify(value);
    const byJson = JSON.stringify(by);
    const res = await this.evaluateValue<{
      ok: boolean;
      reason?: string;
      stableLocators?: string[];
    }>(
      conn,
      sessionId,
      `(() => {
        const el = document.querySelector(${selJson});
        if (!el || (el.tagName || "").toLowerCase() !== "select") {
          return { ok: false, reason: "Select element not found" };
        }
        const by = ${byJson};
        const targetVal = ${valJson};
        const options = Array.from(el.options || []);
        const match = options.find((opt) =>
          by === "label"
            ? opt.label === targetVal || (opt.textContent || "").trim() === targetVal
            : opt.value === targetVal,
        );
        if (!match) return { ok: false, reason: "Option not found" };
        el.value = match.value;
        match.selected = true;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        ${buildInlineSingleElLocatorExtractorJs()}
        return { ok: true, stableLocators: __stable(el) };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Select failed"}: ${selector}`);
    }
    return {
      matchedLocator: selector,
      stableLocators: res.stableLocators,
    };
  }

  public async selectLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    value: string,
    by: "value" | "label",
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpSelectActionResult> {
    const locsJson = JSON.stringify(locators);
    const valJson = JSON.stringify(value);
    const byJson = JSON.stringify(by);
    const res = await this.evaluateValue<{
      ok: boolean;
      reason?: string;
      matchedLocator?: string;
      stableLocators?: string[];
    }>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const resolved = resolveFirstLocator(${locsJson}, true) || resolveFirstLocator(${locsJson}, false);
        const el = resolved ? resolved.el : null;
        if (!el || (el.tagName || "").toLowerCase() !== "select") {
          return { ok: false, reason: "Select element not found" };
        }
        const by = ${byJson};
        const targetVal = ${valJson};
        const options = Array.from(el.options || []);
        const match = options.find((opt) =>
          by === "label"
            ? opt.label === targetVal || (opt.textContent || "").trim() === targetVal
            : opt.value === targetVal,
        );
        if (!match) return { ok: false, reason: "Option not found" };
        el.value = match.value;
        match.selected = true;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return {
          ok: true,
          matchedLocator: resolved.matchedLocator,
          stableLocators: extractStableLocators(el),
        };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Select failed"}: ${locators.join(" | ")}`);
    }
    return {
      matchedLocator: res.matchedLocator,
      stableLocators: res.stableLocators,
    };
  }

  public async getTextLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ matchedLocator: string; text: string; stableLocators?: string[] }> {
    const locsJson = JSON.stringify(locators);
    const result = await this.evaluateValue<{
      found: boolean;
      text?: string;
      matchedLocator?: string;
      stableLocators?: string[];
    }>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const resolved = resolveFirstLocator(${locsJson}, false);
        if (!resolved) return { found: false };
        const el = resolved.el;
        return {
          found: true,
          matchedLocator: resolved.matchedLocator,
          text: String(el.innerText ?? el.textContent ?? "").trim(),
          stableLocators: extractStableLocators(el),
        };
      })()`,
      opts,
    );
    if (!result?.found || !result.matchedLocator) {
      throw new Error(`Element not found for locators: ${locators.join(" | ")}`);
    }
    return {
      matchedLocator: result.matchedLocator,
      text: result.text ?? "",
      stableLocators: result.stableLocators,
    };
  }

  public async existsLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    timeoutMs: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ found: boolean; matchedLocator?: string }> {
    const locsJson = JSON.stringify(locators);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const checkExpr = `(() => {
      ${buildBrowserLocatorHelpersJs()}
      const resolved = resolveFirstLocator(${locsJson}, true);
      if (!resolved) return { found: false };
      return { found: true, matchedLocator: resolved.matchedLocator };
    })()`;

    while (true) {
      const remaining = deadline - Date.now();
      const res = await this.evaluateValue<{ found: boolean; matchedLocator?: string }>(
        conn,
        sessionId,
        checkExpr,
        {
          signal: opts.signal,
          timeoutMs: Math.max(500, remaining + 500),
        },
      );
      if (res?.found) return res;
      if (Date.now() >= deadline) return { found: false };
      await sleepAbortable(
        Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
        opts.signal,
      );
    }
  }

  public async waitForLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    locators: readonly string[],
    state: "visible" | "hidden" | "attached" | "detached",
    timeoutMs: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ matchedLocator?: string }> {
    const locsJson = JSON.stringify(locators);
    const stateJson = JSON.stringify(state);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const checkExpr = `(() => {
      ${buildBrowserLocatorHelpersJs()}
      const locs = ${locsJson};
      const state = ${stateJson};
      if (state === "visible") {
        const res = resolveFirstLocator(locs, true);
        return res ? { satisfied: true, matchedLocator: res.matchedLocator } : { satisfied: false };
      }
      if (state === "attached") {
        const res = resolveFirstLocator(locs, false);
        return res ? { satisfied: true, matchedLocator: res.matchedLocator } : { satisfied: false };
      }
      if (state === "hidden") {
        const res = resolveFirstLocator(locs, true);
        return { satisfied: !res };
      }
      const res = resolveFirstLocator(locs, false);
      return { satisfied: !res };
    })()`;

    while (true) {
      const remaining = deadline - Date.now();
      const res = await this.evaluateValue<{ satisfied: boolean; matchedLocator?: string }>(
        conn,
        sessionId,
        checkExpr,
        {
          signal: opts.signal,
          timeoutMs: Math.max(500, remaining + 500),
        },
      );
      if (res?.satisfied) {
        return { ...(res.matchedLocator ? { matchedLocator: res.matchedLocator } : {}) };
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for locators (${state}): ${locators.join(" | ")}`,
        );
      }
      await sleepAbortable(
        Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
        opts.signal,
      );
    }
  }

  public async scrollLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    params:
      | { direction: "up" | "down" | "left" | "right"; amount: number; locators?: readonly string[] }
      | { locators: readonly string[] },
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ matchedLocator?: string }> {
    if ("direction" in params) {
      const dx =
        params.direction === "left"
          ? -params.amount
          : params.direction === "right"
            ? params.amount
            : 0;
      const dy =
        params.direction === "up"
          ? -params.amount
          : params.direction === "down"
            ? params.amount
            : 0;
      const locsJson = params.locators && params.locators.length > 0 ? JSON.stringify(params.locators) : "null";
      const res = await this.evaluateValue<{ ok: boolean; reason?: string; matchedLocator?: string }>(
        conn,
        sessionId,
        `(() => {
          ${buildBrowserLocatorHelpersJs()}
          const locs = ${locsJson};
          if (locs) {
            const resolved = resolveFirstLocator(locs, false);
            if (!resolved) return { ok: false, reason: "Scroll container not found" };
            resolved.el.scrollBy(${dx}, ${dy});
            return { ok: true, matchedLocator: resolved.matchedLocator };
          }
          window.scrollBy(${dx}, ${dy});
          return { ok: true };
        })()`,
        opts,
      );
      if (!res?.ok) {
        throw new Error(`${res?.reason || "Scroll failed"}`);
      }
      return { ...(res.matchedLocator ? { matchedLocator: res.matchedLocator } : {}) };
    }

    const locsJson = JSON.stringify(params.locators);
    const res = await this.evaluateValue<{ ok: boolean; reason?: string; matchedLocator?: string }>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const resolved = resolveFirstLocator(${locsJson}, false);
        if (!resolved) return { ok: false, reason: "Element not found" };
        resolved.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return { ok: true, matchedLocator: resolved.matchedLocator };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Scroll into view failed"}: ${params.locators.join(" | ")}`);
    }
    return { ...(res.matchedLocator ? { matchedLocator: res.matchedLocator } : {}) };
  }

  public async inspectStableLocators(
    conn: CdpBrowserConnection,
    sessionId: string,
    targetSelector?: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<CdpStableLocatorInspection> {
    const selJson = targetSelector ? JSON.stringify(targetSelector) : "null";
    const res = await this.evaluateValue<CdpStableLocatorInspection>(
      conn,
      sessionId,
      `(() => {
        ${buildBrowserLocatorHelpersJs()}
        const sel = ${selJson};
        let el = null;
        if (sel && !/^@e\\d+$/i.test(sel.trim())) {
          const resolved = resolveFirstLocator([sel], true) || resolveFirstLocator([sel], false);
          el = resolved ? resolved.el : null;
        } else {
          const active = document.activeElement;
          if (active && active !== document.body && active !== document.documentElement) {
            el = active;
          }
        }
        if (!el) return { found: false, locators: [], isPasswordInput: false };
        const inputNameHint = (el.getAttribute && (el.getAttribute("name") || el.getAttribute("id") || el.getAttribute("aria-label"))) || undefined;
        return {
          found: true,
          locators: extractStableLocators(el),
          isPasswordInput: isPasswordLikeEl(el),
          ...(inputNameHint ? { inputNameHint } : {}),
          tagName: (el.tagName || "").toLowerCase(),
        };
      })()`,
      opts,
    );
    return res ?? { found: false, locators: [], isPasswordInput: false };
  }

  public async scroll(
    conn: CdpBrowserConnection,
    sessionId: string,
    params:
      | { direction: "up" | "down" | "left" | "right"; amount: number; selector?: string }
      | { target: string },
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    if ("direction" in params) {
      const dx =
        params.direction === "left"
          ? -params.amount
          : params.direction === "right"
            ? params.amount
            : 0;
      const dy =
        params.direction === "up"
          ? -params.amount
          : params.direction === "down"
            ? params.amount
            : 0;
      const selJson = params.selector ? JSON.stringify(params.selector) : "null";
      const res = await this.evaluateValue<{ ok: boolean; reason?: string }>(
        conn,
        sessionId,
        `(() => {
          const sel = ${selJson};
          if (sel) {
            const el = document.querySelector(sel);
            if (!el) return { ok: false, reason: "Scroll container not found" };
            el.scrollBy(${dx}, ${dy});
            return { ok: true };
          }
          window.scrollBy(${dx}, ${dy});
          return { ok: true };
        })()`,
        opts,
      );
      if (!res?.ok) {
        throw new Error(`${res?.reason || "Scroll failed"}`);
      }
      return;
    }

    const selJson = JSON.stringify(params.target);
    const res = await this.evaluateValue<{ ok: boolean; reason?: string }>(
      conn,
      sessionId,
      `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { ok: false, reason: "Element not found" };
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return { ok: true };
      })()`,
      opts,
    );
    if (!res?.ok) {
      throw new Error(`${res?.reason || "Scroll into view failed"}: ${params.target}`);
    }
  }

  public async dialog(
    conn: CdpBrowserConnection,
    sessionId: string,
    action: "status" | "accept" | "dismiss",
    promptText?: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ open: boolean; dialog?: CdpOpenDialogInfo | null }> {
    if (action === "status") {
      const open = conn.getOpenDialog(sessionId);
      return { open: Boolean(open), dialog: open };
    }
    await conn.send(
      "Page.handleJavaScriptDialog",
      {
        accept: action === "accept",
        ...(action === "accept" && promptText !== undefined ? { promptText } : {}),
      },
      { sessionId, signal: opts.signal, timeoutMs: opts.timeoutMs },
    );
    return { open: false, dialog: null };
  }
}
