import type {
  PluginAction,
  PluginActionInvokeResponse,
  PluginDataSource,
  PluginPermissions,
  PluginSnapshotResponse,
  PluginSummaryItem,
  PluginSurface,
  PluginSurfaceSlot,
  WorkstreamPhase,
} from "./api.js";
import {
  createSessionAndSendTurnApi,
  createWorkstreamApi,
  invokePluginAction,
  upsertLiveStateBoardApi,
} from "./api.js";
import { copyTextToClipboard } from "./platform.js";
import { getActiveLinkContext, openResolvedLinkInSystemBrowser } from "./link-policy.js";

/**
 * Hard security constants for Plugin Surface iframes:
 * - Strictly `sandbox="allow-scripts"` (NEVER `allow-same-origin`, `allow-top-navigation`,
 *   `allow-popups`, `allow-forms`, or `allow-modals`).
 * - Zero-network CSP blocks fetch/XHR/WebSocket/external assets completely.
 */
export const PLUGIN_IFRAME_SANDBOX = "allow-scripts" as const;

export const PLUGIN_ZERO_NETWORK_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;" as const;

export const PLUGIN_RPC_PROTOCOL = "nous-plugin-rpc-v1" as const;

export type PluginThemeMode = "light" | "dark";
export type PluginDensityMode = "comfortable" | "compact";

export interface Craft3ThemeSnapshot {
  theme: PluginThemeMode;
  density: PluginDensityMode;
  vars: Record<string, string>;
}

export interface PluginSurfaceContext {
  pluginId: string;
  surfaceId: string;
  slot: PluginSurfaceSlot | string;
  theme: PluginThemeMode;
  density: PluginDensityMode;
  isMobile: boolean;
  workstreamId: string | null;
  config: Record<string, unknown>;
  sources: Array<{ id: string; kind: PluginDataSource["kind"] }>;
}

export interface PluginRpcRequestMessage {
  protocol: typeof PLUGIN_RPC_PROTOCOL;
  kind: "rpc_request";
  channelToken: string;
  reqId: string;
  method: string;
  params?: unknown;
}

export interface PluginRpcResponseMessage {
  protocol: typeof PLUGIN_RPC_PROTOCOL;
  kind: "rpc_response";
  channelToken: string;
  reqId: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

export interface PluginHostPushEventMessage {
  protocol: typeof PLUGIN_RPC_PROTOCOL;
  kind: "event";
  channelToken: string;
  event: "data" | "theme" | "context";
  payload: unknown;
}

export class PluginHostError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PluginHostError";
    this.code = code;
  }
}

export const CRAFT3_PLUGIN_CSS_VAR_NAMES: readonly string[] = [
  "--bg-canvas",
  "--bg-sidebar",
  "--bg-surface",
  "--bg-elevated",
  "--bg-subtle",
  "--bg-hover",
  "--bg-active",
  "--bg-code",
  "--bg-user-bubble",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--text-faint",
  "--border-hairline",
  "--border-strong",
  "--accent-primary",
  "--accent-primary-hover",
  "--accent-primary-fg",
  "--accent-btn-bg",
  "--accent-btn-hover",
  "--accent-btn-fg",
  "--accent-soft",
  "--accent-teal",
  "--accent-teal-soft",
  "--accent-info",
  "--accent-delegation",
  "--status-ok",
  "--status-ok-solid",
  "--status-ok-bg",
  "--status-warn",
  "--status-warn-fg",
  "--status-warn-bg",
  "--status-danger",
  "--status-danger-solid",
  "--status-danger-bg",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-5",
  "--space-6",
  "--font-size-xs",
  "--font-size-sm",
  "--font-size-base",
  "--font-size-md",
  "--font-size-lg",
  "--font-sans",
  "--font-mono",
  "--shadow-xs",
  "--shadow-sm",
  "--shadow-md",
] as const;

const DEFAULT_LIGHT_VARS: Record<string, string> = {
  "--bg-canvas": "#f8f8fa",
  "--bg-sidebar": "#f1f2f5",
  "--bg-surface": "#ffffff",
  "--bg-elevated": "#ffffff",
  "--bg-subtle": "#eceef2",
  "--bg-hover": "rgba(15, 23, 42, 0.045)",
  "--bg-active": "rgba(15, 23, 42, 0.075)",
  "--bg-code": "#f5f6f9",
  "--bg-user-bubble": "#eef2fa",
  "--text-primary": "#18181b",
  "--text-secondary": "#52525b",
  "--text-muted": "#71717a",
  "--text-faint": "#a1a1aa",
  "--border-hairline": "rgba(15, 23, 42, 0.068)",
  "--border-strong": "rgba(15, 23, 42, 0.125)",
  "--accent-primary": "#2563eb",
  "--accent-primary-hover": "#1d4ed8",
  "--accent-primary-fg": "#ffffff",
  "--accent-btn-bg": "#18181b",
  "--accent-btn-hover": "#27272a",
  "--accent-btn-fg": "#ffffff",
  "--accent-soft": "rgba(37, 99, 235, 0.09)",
  "--accent-teal": "#0f766e",
  "--accent-teal-soft": "rgba(15, 118, 110, 0.09)",
  "--accent-info": "#0284c7",
  "--accent-delegation": "#7c3aed",
  "--status-ok": "#0f766e",
  "--status-ok-solid": "#0f766e",
  "--status-ok-bg": "rgba(15, 118, 110, 0.09)",
  "--status-warn": "#b45309",
  "--status-warn-fg": "#ffffff",
  "--status-warn-bg": "rgba(180, 83, 9, 0.09)",
  "--status-danger": "#b91c1c",
  "--status-danger-solid": "#b91c1c",
  "--status-danger-bg": "rgba(185, 28, 28, 0.08)",
  "--radius-sm": "6px",
  "--radius-md": "10px",
  "--radius-lg": "14px",
  "--space-1": "4px",
  "--space-2": "8px",
  "--space-3": "12px",
  "--space-4": "16px",
  "--space-5": "24px",
  "--space-6": "32px",
  "--font-size-xs": "11px",
  "--font-size-sm": "12px",
  "--font-size-base": "13px",
  "--font-size-md": "14.5px",
  "--font-size-lg": "17px",
  "--font-sans":
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif',
  "--font-mono":
    '"JetBrains Mono", "SF Mono", "Cascadia Mono", Menlo, Consolas, "Microsoft YaHei UI", ui-monospace, monospace',
  "--shadow-xs": "0 1px 2px rgba(15, 23, 42, 0.045), 0 0 0 1px rgba(15, 23, 42, 0.04)",
  "--shadow-sm": "0 2px 8px rgba(15, 23, 42, 0.065), 0 1px 2px rgba(15, 23, 42, 0.04)",
  "--shadow-md": "0 10px 28px rgba(15, 23, 42, 0.095), 0 2px 6px rgba(15, 23, 42, 0.045)",
};

const DEFAULT_DARK_VARS: Record<string, string> = {
  ...DEFAULT_LIGHT_VARS,
  "--bg-canvas": "#090a0d",
  "--bg-sidebar": "#0e1015",
  "--bg-surface": "#14171f",
  "--bg-elevated": "#1b1f2b",
  "--bg-subtle": "#11141b",
  "--bg-hover": "rgba(255, 255, 255, 0.055)",
  "--bg-active": "rgba(255, 255, 255, 0.09)",
  "--bg-code": "#0d0f14",
  "--bg-user-bubble": "#181d29",
  "--text-primary": "#f2f3f5",
  "--text-secondary": "#a6acb8",
  "--text-muted": "#7b8291",
  "--text-faint": "#585e6b",
  "--border-hairline": "rgba(255, 255, 255, 0.065)",
  "--border-strong": "rgba(255, 255, 255, 0.12)",
  "--accent-primary": "#5e9bff",
  "--accent-primary-hover": "#8cb8ff",
  "--accent-primary-fg": "#090a0d",
  "--accent-btn-bg": "#f2f3f5",
  "--accent-btn-hover": "#ffffff",
  "--accent-btn-fg": "#090a0d",
  "--accent-soft": "rgba(94, 155, 255, 0.14)",
  "--accent-teal": "#2dd4bf",
  "--accent-teal-soft": "rgba(45, 212, 191, 0.12)",
  "--accent-info": "#38bdf8",
  "--accent-delegation": "#c4b5fd",
  "--status-ok": "#2dd4bf",
  "--status-ok-solid": "#0f766e",
  "--status-ok-bg": "rgba(45, 212, 191, 0.12)",
  "--status-warn": "#f59e0b",
  "--status-warn-fg": "#090a0d",
  "--status-warn-bg": "rgba(245, 158, 11, 0.13)",
  "--status-danger": "#f87171",
  "--status-danger-solid": "#dc2626",
  "--status-danger-bg": "rgba(248, 113, 113, 0.14)",
  "--shadow-xs": "0 1px 2px rgba(0, 0, 0, 0.34)",
  "--shadow-sm": "0 3px 10px rgba(0, 0, 0, 0.42), 0 1px 2px rgba(0, 0, 0, 0.28)",
  "--shadow-md": "0 12px 32px rgba(0, 0, 0, 0.54), 0 2px 8px rgba(0, 0, 0, 0.32)",
};

const COMPACT_DENSITY_VARS: Record<string, string> = {
  "--space-1": "3px",
  "--space-2": "6px",
  "--space-3": "9px",
  "--space-4": "12px",
  "--space-5": "18px",
  "--space-6": "24px",
};

/**
 * Generates a fresh cryptographic random token per plugin iframe mount for postMessage binding.
 */
export function generatePluginChannelToken(): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    cryptoObj.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  }
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `${cryptoObj.randomUUID().replace(/-/g, "")}${cryptoObj.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  throw new Error("Cryptographic RNG unavailable for plugin channelToken");
}

/**
 * Belt-and-suspenders client-side HTML sanitization on top of Hub bundle sanitization:
 * strips any `<meta http-equiv="content-security-policy">` and `<base>` tags.
 */
export function sanitizePluginBundleHtml(rawHtml: string): string {
  return rawHtml
    .replace(
      /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:["']?\s*content-security-policy\s*["']?)[^>]*>/gi,
      "",
    )
    .replace(/<base\b[^>]*>/gi, "");
}

/**
 * Captures live Craft 3.0 theme, density, and CSS custom property values from `document.documentElement`.
 */
export function captureDocumentCraft3ThemeSnapshot(
  doc: Document | null = typeof document !== "undefined" ? document : null,
): Craft3ThemeSnapshot {
  const root = doc?.documentElement ?? null;
  const theme: PluginThemeMode = root?.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const density: PluginDensityMode =
    root?.getAttribute("data-density") === "compact" ? "compact" : "comfortable";

  const defaults = theme === "dark" ? DEFAULT_DARK_VARS : DEFAULT_LIGHT_VARS;
  const vars: Record<string, string> = {
    ...defaults,
    ...(density === "compact" ? COMPACT_DENSITY_VARS : {}),
  };

  if (root && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const cs = window.getComputedStyle(root);
      for (const name of CRAFT3_PLUGIN_CSS_VAR_NAMES) {
        const val = cs.getPropertyValue(name)?.trim();
        if (val) {
          vars[name] = val;
        }
      }
    } catch {
      // Keep fallback defaults
    }
  }

  return { theme, density, vars };
}

function escapeCssValue(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style").replace(/[\r\n]/g, " ");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function buildCraft3ThemeCssBlock(snapshot: Craft3ThemeSnapshot): string {
  const lines = [
    `color-scheme: ${snapshot.theme};`,
    ...Object.entries(snapshot.vars).map(([k, v]) => `${k}: ${escapeCssValue(v)};`),
  ];
  return `:root, :root[data-theme="${snapshot.theme}"] {\n  ${lines.join("\n  ")}\n}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: var(--font-size-base);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}`;
}

function buildWindowNousBootstrapScript(
  channelToken: string,
  initialContext: PluginSurfaceContext,
): string {
  const tokenJson = safeInlineJson(channelToken);
  const protoJson = safeInlineJson(PLUGIN_RPC_PROTOCOL);
  const ctxJson = safeInlineJson(initialContext);

  return `(function(){
  var PROTOCOL = ${protoJson};
  var CHANNEL_TOKEN = ${tokenJson};
  var currentContext = ${ctxJson};
  var reqSeq = 0;
  var pending = Object.create(null);
  var listeners = { data: [], theme: [], context: [] };

  function cloneContext() {
    return Object.assign({}, currentContext, {
      config: currentContext && currentContext.config ? Object.assign({}, currentContext.config) : {},
      sources: Array.isArray(currentContext && currentContext.sources) ? currentContext.sources.slice() : []
    });
  }

  function emit(eventName, payload) {
    var list = listeners[eventName];
    if (!list || list.length === 0) return;
    var snapshot = list.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try { snapshot[i](payload); } catch (_err) {}
    }
  }

  function applyThemePayload(payload) {
    if (!payload || typeof payload !== "object") return;
    var root = document.documentElement;
    if (root) {
      if (payload.theme === "dark" || payload.theme === "light") {
        root.setAttribute("data-theme", payload.theme);
        root.style.colorScheme = payload.theme;
        currentContext.theme = payload.theme;
      }
      if (payload.density === "compact" || payload.density === "comfortable") {
        root.setAttribute("data-density", payload.density);
        currentContext.density = payload.density;
      }
      if (payload.vars && typeof payload.vars === "object") {
        var keys = Object.keys(payload.vars);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          var v = payload.vars[k];
          if (typeof v === "string" && k.indexOf("--") === 0) {
            root.style.setProperty(k, v);
          }
        }
      }
    }
  }

  function rpcCall(method, params) {
    return new Promise(function(resolve, reject) {
      reqSeq += 1;
      var reqId = "rpc_" + reqSeq + "_" + Date.now();
      var timeoutMs = (method === "action" && params && params.name === "plugin.invoke") ? 310000 : 30000;
      var timer = setTimeout(function() {
        if (pending[reqId]) {
          delete pending[reqId];
          var err = new Error("Plugin host RPC timed out: " + method);
          err.code = "RPC_TIMEOUT";
          reject(err);
        }
      }, timeoutMs);
      pending[reqId] = { resolve: resolve, reject: reject, timer: timer };
      window.parent.postMessage({
        protocol: PROTOCOL,
        kind: "rpc_request",
        channelToken: CHANNEL_TOKEN,
        reqId: reqId,
        method: method,
        params: params
      }, "*");
    });
  }

  window.addEventListener("message", function(evt) {
    var msg = evt && evt.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.protocol !== PROTOCOL || msg.channelToken !== CHANNEL_TOKEN) return;

    if (msg.kind === "rpc_response") {
      var entry = pending[msg.reqId];
      if (!entry) return;
      delete pending[msg.reqId];
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        var errMsg = (msg.error && msg.error.message) ? String(msg.error.message) : "Plugin RPC failed";
        var err = new Error(errMsg);
        err.code = (msg.error && msg.error.code) ? String(msg.error.code) : "RPC_ERROR";
        entry.reject(err);
      }
      return;
    }

    if (msg.kind === "event") {
      if (msg.event === "theme") {
        applyThemePayload(msg.payload);
        emit("theme", msg.payload);
        emit("context", cloneContext());
      } else if (msg.event === "context") {
        if (msg.payload && typeof msg.payload === "object") {
          currentContext = Object.assign({}, currentContext, msg.payload);
        }
        emit("context", cloneContext());
      } else if (msg.event === "data") {
        emit("data", msg.payload);
      }
    }
  });

  var storageApi = Object.freeze({
    get: function(key) { return rpcCall("storage.get", { key: key }); },
    set: function(key, value) { return rpcCall("storage.set", { key: key, value: value }); },
    delete: function(key) { return rpcCall("storage.delete", { key: key }); }
  });

  var nousApi = Object.freeze({
    getContext: function() { return cloneContext(); },
    getData: function(sourceId, opts) {
      return rpcCall("getData", {
        sourceId: sourceId,
        refresh: Boolean(opts && opts.refresh),
        scopeKey: (opts && typeof opts.scopeKey === "string") ? opts.scopeKey : ""
      });
    },
    refresh: function(sourceId, opts) {
      return rpcCall("refresh", {
        sourceId: typeof sourceId === "string" ? sourceId : undefined,
        scopeKey: (opts && typeof opts.scopeKey === "string") ? opts.scopeKey : ""
      });
    },
    subscribe: function(eventName, handler) {
      if (typeof handler !== "function" || !listeners[eventName]) {
        return function() {};
      }
      listeners[eventName].push(handler);
      return function unsubscribe() {
        var arr = listeners[eventName];
        if (!arr) return;
        var idx = arr.indexOf(handler);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    action: function(name, payload) {
      return rpcCall("action", { name: name, payload: payload });
    },
    storage: storageApi
  });

  try {
    Object.defineProperty(window, "nous", {
      value: nousApi,
      writable: false,
      configurable: false,
      enumerable: true
    });
  } catch (_err) {
    window.nous = nousApi;
  }
})();`;
}

function splitHtmlDocumentParts(sanitizedHtml: string): { headExtra: string; bodyContent: string } {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(sanitizedHtml);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(sanitizedHtml);
  if (headMatch || bodyMatch) {
    const headExtra = headMatch ? headMatch[1] ?? "" : "";
    let bodyContent = bodyMatch ? bodyMatch[1] ?? "" : "";
    if (!bodyMatch) {
      bodyContent = sanitizedHtml
        .replace(/<!doctype[^>]*>/i, "")
        .replace(/<html\b[^>]*>/i, "")
        .replace(/<\/html>/i, "")
        .replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, "")
        .trim();
    }
    return { headExtra, bodyContent };
  }
  return {
    headExtra: "",
    bodyContent: sanitizedHtml
      .replace(/<!doctype[^>]*>/i, "")
      .replace(/<html\b[^>]*>/i, "")
      .replace(/<\/html>/i, ""),
  };
}

/**
 * Wraps a plugin surface HTML bundle into a self-contained zero-network sandboxed HTML document
 * with enforced CSP meta tag, Craft 3.0 CSS variables, and synchronous `window.nous` SDK shim.
 */
export function buildPluginSurfaceDocument(params: {
  rawHtml: string;
  channelToken: string;
  initialContext: PluginSurfaceContext;
  themeSnapshot: Craft3ThemeSnapshot;
}): string {
  const sanitized = sanitizePluginBundleHtml(params.rawHtml);
  const { headExtra, bodyContent } = splitHtmlDocumentParts(sanitized);
  const themeCss = buildCraft3ThemeCssBlock(params.themeSnapshot);
  const bootstrapJs = buildWindowNousBootstrapScript(params.channelToken, params.initialContext);

  return `<!doctype html>
<html lang="en" data-theme="${params.themeSnapshot.theme}" data-density="${params.themeSnapshot.density}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${PLUGIN_ZERO_NETWORK_CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style id="nous-craft3-theme">${themeCss}</style>
  <script>${bootstrapJs}</script>
${headExtra}
</head>
<body>
${bodyContent}
</body>
</html>`;
}

/**
 * Strict host-side validation for incoming postMessage frames from a mounted plugin iframe.
 * Verifies BOTH `evt.source === expectedWindow` AND `evt.data.channelToken === expectedToken`.
 */
export function isValidPluginRpcRequest(
  evt: Pick<MessageEvent, "source" | "data">,
  expectedWindow: MessageEventSource | null | undefined,
  expectedToken: string,
): evt is MessageEvent<PluginRpcRequestMessage> {
  if (!expectedWindow || !expectedToken) return false;
  if (evt.source !== expectedWindow) return false;
  const data = evt.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (data.protocol !== PLUGIN_RPC_PROTOCOL) return false;
  if (data.kind !== "rpc_request") return false;
  if (typeof data.channelToken !== "string" || data.channelToken !== expectedToken) return false;
  if (typeof data.reqId !== "string" || data.reqId.length === 0 || data.reqId.length > 128) {
    return false;
  }
  if (typeof data.method !== "string" || data.method.length === 0 || data.method.length > 64) {
    return false;
  }
  return true;
}

function normalizeDomainPart(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Matches a URL hostname against an allowlisted domain pattern (exact match or `*.domain` wildcard).
 * Rejects bare wildcards (`*` / `*.`), empty patterns, and suffix confusion (`evil-example.com`).
 */
export function matchesExternalLinkDomain(hostname: string, pattern: string): boolean {
  const host = normalizeDomainPart(hostname);
  const pat = normalizeDomainPart(pattern);
  if (!host || !pat) return false;
  if (pat === "*" || pat === "*.") return false;

  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    if (!suffix || suffix.includes("*") || !suffix.includes(".")) return false;
    return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
  }

  if (pat.includes("*")) return false;
  return host === pat;
}

/**
 * Validates that a plugin-requested external URL uses `http:` or `https:` AND matches the
 * plugin's `permissions.externalLinkDomains` allowlist.
 */
export function validatePluginExternalUrl(
  rawUrl: string,
  allowedDomains: readonly string[],
): { ok: true; url: string } | { ok: false; code: string; message: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, code: "INVALID_PARAMS", message: "External URL must be a non-empty string" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: "INVALID_URL", message: `Invalid external URL: "${rawUrl}"` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "PERMISSION_DENIED",
      message: `Disallowed URL protocol "${parsed.protocol}"; only http: and https: are permitted`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, code: "INVALID_URL", message: "External URL is missing hostname" };
  }
  const matched = allowedDomains.some((pat) => matchesExternalLinkDomain(parsed.hostname, pat));
  if (!matched) {
    return {
      ok: false,
      code: "PERMISSION_DENIED",
      message: `Domain "${parsed.hostname}" is not declared in plugin permissions.externalLinkDomains`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Strict allowlist check verifying a host action is declared in `plugin.permissions.hostActions`.
 */
export function isHostActionAllowed(
  actionName: string,
  allowedHostActions: readonly string[],
): boolean {
  const clean = actionName.trim();
  if (!clean) return false;
  return allowedHostActions.includes(clean);
}

/**
 * Strict allowlist check for `window.nous.action("plugin.invoke", { actionId, ... })`.
 * Permitted iff `permissions.hostActions` includes `"plugin.invoke"` OR `"plugin.action:<actionId>"`.
 */
export function isPluginInvokeAllowed(
  actionId: string,
  allowedHostActions: readonly string[],
): boolean {
  const clean = actionId.trim();
  if (!clean) return false;
  return (
    allowedHostActions.includes("plugin.invoke") ||
    allowedHostActions.includes(`plugin.action:${clean}`)
  );
}

export interface ExecutePluginHostActionDeps {
  hubUrl: string;
  plugin: Pick<PluginSummaryItem, "id" | "permissions" | "dataSources">;
  onOpenWorkstream?: (workstreamId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onToast?: (message: string, tone: "info" | "success" | "warn" | "error") => void;
  onCopyText?: (text: string) => Promise<boolean>;
  onOpenExternalUrl?: (url: string) => Promise<unknown>;
  onRefreshData?: (sourceId?: string, opts?: { scopeKey?: string }) => Promise<unknown>;
  onCreateWorkstream?: typeof createWorkstreamApi;
  onCreateSessionAndSend?: typeof createSessionAndSendTurnApi;
  onUpsertStateBoard?: typeof upsertLiveStateBoardApi;
  onInvokePluginAction?: (req: {
    actionId: string;
    args?: Record<string, string>;
    approvalId?: string;
  }) => Promise<PluginActionInvokeResponse>;
  onRefreshWorkstreams?: () => void | Promise<unknown>;
  onRefreshSessions?: () => void | Promise<unknown>;
}

function asObjectPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  return payload as Record<string, unknown>;
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  actionName: string,
): string {
  const val = obj[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new PluginHostError(
      "INVALID_PARAMS",
      `Action "${actionName}" requires a non-empty string field "${field}"`,
    );
  }
  return val.trim();
}

/**
 * Executes a `window.nous.action(name, payload)` request after strictly enforcing the plugin's
 * `permissions.hostActions` allowlist (and `externalLinkDomains` for `nav.openExternalUrl`).
 */
export async function executePluginHostAction(
  name: string,
  payload: unknown,
  deps: ExecutePluginHostActionDeps,
): Promise<unknown> {
  const actionName = typeof name === "string" ? name.trim() : "";
  if (!actionName) {
    throw new PluginHostError("INVALID_PARAMS", "Action name must be a non-empty string");
  }

  const allowedActions = deps.plugin.permissions?.hostActions ?? [];
  const obj = asObjectPayload(payload);

  if (actionName === "plugin.invoke") {
    const actionId = requireNonEmptyString(obj, "actionId", actionName);
    if (!isPluginInvokeAllowed(actionId, allowedActions)) {
      throw new PluginHostError(
        "PERMISSION_DENIED",
        `Plugin action "${actionId}" is not declared in plugin "${deps.plugin.id}" permissions.hostActions`,
      );
    }

    let args: Record<string, string> | undefined;
    if (obj.args !== undefined) {
      if (!obj.args || typeof obj.args !== "object" || Array.isArray(obj.args)) {
        throw new PluginHostError(
          "INVALID_PARAMS",
          'Action "plugin.invoke" field "args" must be a plain object with string values',
        );
      }
      const validatedArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.args as Record<string, unknown>)) {
        if (typeof v !== "string") {
          throw new PluginHostError(
            "INVALID_PARAMS",
            `Action "plugin.invoke" args.${k} must be a string`,
          );
        }
        validatedArgs[k] = v;
      }
      args = validatedArgs;
    }

    let approvalId: string | undefined;
    if (obj.approvalId !== undefined) {
      if (typeof obj.approvalId !== "string" || !obj.approvalId.trim()) {
        throw new PluginHostError(
          "INVALID_PARAMS",
          'Action "plugin.invoke" field "approvalId" must be a non-empty string',
        );
      }
      approvalId = obj.approvalId.trim();
    }

    if (deps.onInvokePluginAction) {
      return await deps.onInvokePluginAction({
        actionId,
        ...(args !== undefined ? { args } : {}),
        ...(approvalId !== undefined ? { approvalId } : {}),
      });
    }
    return await invokePluginAction(deps.hubUrl, deps.plugin.id, actionId, {
      ...(args !== undefined ? { args } : {}),
      ...(approvalId !== undefined ? { approvalId } : {}),
    });
  }

  if (!isHostActionAllowed(actionName, allowedActions)) {
    throw new PluginHostError(
      "PERMISSION_DENIED",
      `Host action "${actionName}" is not declared in plugin "${deps.plugin.id}" permissions.hostActions`,
    );
  }

  switch (actionName) {
    // ---------- L0 Host Actions ----------
    case "nav.openWorkstream": {
      const workstreamId = requireNonEmptyString(obj, "workstreamId", actionName);
      deps.onOpenWorkstream?.(workstreamId);
      return { ok: true, workstreamId };
    }

    case "nav.openSession": {
      const sessionId = requireNonEmptyString(obj, "sessionId", actionName);
      deps.onOpenSession?.(sessionId);
      return { ok: true, sessionId };
    }

    case "nav.openExternalUrl": {
      const rawUrl = requireNonEmptyString(obj, "url", actionName);
      const allowedDomains = deps.plugin.permissions?.externalLinkDomains ?? [];
      const check = validatePluginExternalUrl(rawUrl, allowedDomains);
      if (!check.ok) {
        throw new PluginHostError(check.code, check.message);
      }
      if (deps.onOpenExternalUrl) {
        await deps.onOpenExternalUrl(check.url);
      } else {
        const ctx = getActiveLinkContext();
        await openResolvedLinkInSystemBrowser(check.url, {
          ...ctx,
          hubUrl: ctx.hubUrl || deps.hubUrl,
        });
      }
      return { ok: true, url: check.url };
    }

    case "ui.toast": {
      const message = requireNonEmptyString(obj, "message", actionName);
      const rawTone = typeof obj.tone === "string" ? obj.tone.trim() : "info";
      const tone: "info" | "success" | "warn" | "error" =
        rawTone === "success" || rawTone === "warn" || rawTone === "error" ? rawTone : "info";
      deps.onToast?.(message, tone);
      return { ok: true };
    }

    case "ui.copyText": {
      const text = typeof obj.text === "string" ? obj.text : "";
      if (!text) {
        throw new PluginHostError("INVALID_PARAMS", 'Action "ui.copyText" requires non-empty "text"');
      }
      const copyFn = deps.onCopyText ?? copyTextToClipboard;
      const copied = await copyFn(text);
      if (!copied) {
        throw new PluginHostError("CLIPBOARD_ERROR", "Failed to copy text to clipboard");
      }
      return { ok: true, copied: true };
    }

    case "data.refresh": {
      const sourceId =
        typeof obj.sourceId === "string" && obj.sourceId.trim() ? obj.sourceId.trim() : undefined;
      const scopeKey =
        typeof obj.scopeKey === "string" && obj.scopeKey.trim() ? obj.scopeKey.trim() : undefined;
      if (deps.onRefreshData) {
        return await deps.onRefreshData(sourceId, scopeKey ? { scopeKey } : undefined);
      }
      return { ok: true };
    }

    // ---------- L1 Host Actions ----------
    case "workstream.create": {
      const title = requireNonEmptyString(obj, "title", actionName);
      const brief =
        typeof obj.brief === "string"
          ? obj.brief
          : typeof obj.briefMd === "string"
            ? obj.briefMd
            : undefined;
      const rawPhase = typeof obj.phase === "string" ? obj.phase.trim() : undefined;
      const phase: WorkstreamPhase | undefined =
        rawPhase === "planning" ||
        rawPhase === "in_progress" ||
        rawPhase === "verifying" ||
        rawPhase === "ready_to_archive"
          ? rawPhase
          : undefined;
      const coordinatorBotId =
        typeof obj.coordinatorBotId === "string" && obj.coordinatorBotId.trim()
          ? obj.coordinatorBotId.trim()
          : undefined;
      const projectId =
        typeof obj.projectId === "string" && obj.projectId.trim()
          ? obj.projectId.trim()
          : undefined;

      const createWsFn = deps.onCreateWorkstream ?? createWorkstreamApi;
      const res = await createWsFn(deps.hubUrl, {
        title,
        ...(brief !== undefined ? { briefMd: brief } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(coordinatorBotId !== undefined ? { coordinatorBotId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      await deps.onRefreshWorkstreams?.();
      return res;
    }

    case "session.createAndSend": {
      const botId = requireNonEmptyString(obj, "botId", actionName);
      const prompt = requireNonEmptyString(obj, "prompt", actionName);
      const workstreamId =
        typeof obj.workstreamId === "string" && obj.workstreamId.trim()
          ? obj.workstreamId.trim()
          : undefined;
      const title =
        typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
      const ephemeralContext =
        typeof obj.ephemeralContext === "string" && obj.ephemeralContext.trim()
          ? obj.ephemeralContext.trim()
          : undefined;
      const displayPreview =
        typeof obj.displayPreview === "string" && obj.displayPreview.trim()
          ? obj.displayPreview.trim()
          : undefined;

      const createAndSendFn = deps.onCreateSessionAndSend ?? createSessionAndSendTurnApi;
      const res = await createAndSendFn(deps.hubUrl, {
        botId,
        prompt,
        ...(workstreamId !== undefined ? { workstreamId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(ephemeralContext !== undefined ? { ephemeralContext } : {}),
        ...(displayPreview !== undefined ? { displayPreview } : {}),
      });
      await deps.onRefreshSessions?.();
      return res;
    }

    case "stateBoard.upsert": {
      const rawScope = requireNonEmptyString(obj, "scope", actionName);
      if (
        rawScope !== "global" &&
        rawScope !== "project" &&
        rawScope !== "pack" &&
        rawScope !== "bot"
      ) {
        throw new PluginHostError(
          "INVALID_PARAMS",
          `Invalid stateBoard.upsert scope "${rawScope}" (expected global|project|pack|bot)`,
        );
      }
      const key = requireNonEmptyString(obj, "key", actionName);
      const summary = requireNonEmptyString(obj, "summary", actionName);
      const content = requireNonEmptyString(obj, "content", actionName);
      const scopeId =
        typeof obj.scopeId === "string" && obj.scopeId.trim() ? obj.scopeId.trim() : undefined;
      const ttlDays =
        typeof obj.ttlDays === "number" && Number.isFinite(obj.ttlDays) && obj.ttlDays > 0
          ? Math.trunc(obj.ttlDays)
          : undefined;

      const upsertFn = deps.onUpsertStateBoard ?? upsertLiveStateBoardApi;
      return await upsertFn(deps.hubUrl, {
        scope: rawScope,
        ...(scopeId !== undefined ? { scopeId } : {}),
        key,
        summary,
        content,
        ...(ttlDays !== undefined ? { ttlDays } : {}),
      });
    }

    default:
      throw new PluginHostError("UNSUPPORTED_ACTION", `Unsupported host action: "${actionName}"`);
  }
}

export type {
  PluginAction,
  PluginDataSource,
  PluginPermissions,
  PluginSnapshotResponse,
  PluginSummaryItem,
  PluginSurface,
};
