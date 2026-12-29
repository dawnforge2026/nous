import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Info,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import type { NodeSummary } from "../../lib/api.js";
import {
  openResolvedLinkInSystemBrowser,
  parseHubProxyUrlMeta,
  resolveAgentLinkUrl,
  resolveWebPreviewLoadUrl,
  stripProxyTicketFromUrl,
  type ActiveLinkContext,
} from "../../lib/link-policy.js";
import {
  allowWebPreviewUrl,
  clearWebPreviewAllowlist,
  isTauriDesktop,
  openExternalUrl,
  subscribeWebPreviewNav,
  webPreviewClose,
  webPreviewNavigate,
  webPreviewOpen,
  webPreviewSetBounds,
  type WebPreviewBounds,
} from "../../lib/tauri-bridge.js";
import { getInspectorPaneState, patchInspectorPaneState } from "../../lib/ui-prefs.js";

/**
 * Sandboxed iframe attribute for human-facing built-in webpage previews (Web & fallback mode).
 * Strictly omits `allow-top-navigation` so embedded sites can never hijack the cockpit shell.
 */
export const WEB_PREVIEW_IFRAME_SANDBOX =
  "allow-same-origin allow-scripts allow-forms allow-popups";

/**
 * DOM selector identifying modals, menus, popovers, and drawers that must always sit above
 * the native child webview (so the native child webview automatically hides while they are open).
 */
export const WEB_PREVIEW_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[data-testid="needs-you-drawer-backdrop"]',
  '[data-state="open"][data-radix-popper-content-wrapper]',
  '[data-radix-popper-content-wrapper] > [data-state="open"]:not([role="tooltip"])',
  '.radix-overlay[data-state="open"]',
].join(", ");

/**
 * Returns `true` when any visible overlay/dialog/menu/drawer is currently mounted in `doc`,
 * ignoring ancestors of `hostEl` (such as narrow-viewport `.nous-inspector-overlay[role="dialog"]`
 * that wraps the inspector itself).
 */
export function hasVisibleOverlayInDocument(
  doc: Document | null | undefined,
  hostEl?: Element | null,
): boolean {
  if (!doc || typeof doc.querySelectorAll !== "function") return false;
  const matches = doc.querySelectorAll(WEB_PREVIEW_OVERLAY_SELECTOR);
  for (let i = 0; i < matches.length; i += 1) {
    const el = matches[i];
    if (!el) continue;
    if (hostEl && typeof el.contains === "function" && el.contains(hostEl)) {
      continue;
    }
    if (el.getAttribute("data-state") === "closed" || el.getAttribute("aria-hidden") === "true") {
      continue;
    }
    const htmlEl = el as HTMLElement;
    if (htmlEl.hidden) continue;
    if (htmlEl.style?.display === "none" || htmlEl.style?.visibility === "hidden") {
      continue;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const computed = window.getComputedStyle(el);
        if (computed.display === "none" || computed.visibility === "hidden" || computed.opacity === "0") {
          continue;
        }
      } catch {
        // Ignore computed-style errors in detached nodes
      }
    }
    return true;
  }
  return false;
}

const MAX_HISTORY_ENTRIES = 50;

const FORBIDDEN_SCHEME_RE =
  /^(?:javascript|file|data|vbscript|blob|about|mailto|tel|ftp|nous-visual|nous-app|tauri):/i;

const INTERNAL_PSEUDO_HOSTS = new Set([
  "tauri.localhost",
  "nous-visual.localhost",
  "nous-app.localhost",
]);

function isInternalPseudoHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (INTERNAL_PSEUDO_HOSTS.has(lower)) return true;
  return (
    lower.endsWith(".tauri.localhost") ||
    lower.endsWith(".nous-visual.localhost") ||
    lower.endsWith(".nous-app.localhost")
  );
}

export type WebPreviewUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Strictly validates a URL entered into the Built-in Webpage Preview address bar.
 * Accepts ONLY `http://` and `https://` URLs (conveniently defaulting bare `localhost:*` /
 * `127.0.0.1:*` to `http://`). Explicitly rejects `javascript:`, `file:`, `data:`, `vbscript:`,
 * and internal Tauri/custom-scheme pseudo-hosts.
 */
export function validateWebPreviewUrl(raw: string): WebPreviewUrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "请输入有效的 http:// 或 https:// 网址" };
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, error: "网址包含非法空格或控制字符" };
  }
  if (FORBIDDEN_SCHEME_RE.test(trimmed)) {
    return { ok: false, error: "出于安全限制，网页预览仅允许 http:// 与 https:// 协议" };
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(candidate)) {
      candidate = `http://${candidate}`;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
      return { ok: false, error: "出于安全限制，网页预览仅允许 http:// 与 https:// 协议" };
    } else if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?(?:\/.*)?$/.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return { ok: false, error: "请输入以 http:// 或 https:// 开头的有效网址" };
    }
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "出于安全限制，网页预览仅允许 http:// 与 https:// 协议" };
    }
    if (!parsed.hostname || isInternalPseudoHost(parsed.hostname)) {
      return { ok: false, error: "不允许在网页预览中访问内部保留域名" };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, error: "网址格式无效，请检查后重试" };
  }
}

export interface WebPreviewHistoryState {
  entries: string[];
  index: number;
}

export function createWebPreviewHistory(initialUrl?: string | null): WebPreviewHistoryState {
  if (initialUrl) {
    const res = validateWebPreviewUrl(initialUrl);
    if (res.ok) {
      return { entries: [res.url], index: 0 };
    }
  }
  return { entries: [], index: -1 };
}

export function pushWebPreviewHistory(
  state: WebPreviewHistoryState,
  rawUrl: string,
): WebPreviewHistoryState {
  const res = validateWebPreviewUrl(rawUrl);
  if (!res.ok) return state;
  const current = state.index >= 0 ? state.entries[state.index] : null;
  if (current === res.url) return state;
  const base = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
  const nextEntries = [...base, res.url];
  const capped =
    nextEntries.length > MAX_HISTORY_ENTRIES
      ? nextEntries.slice(nextEntries.length - MAX_HISTORY_ENTRIES)
      : nextEntries;
  return {
    entries: capped,
    index: capped.length - 1,
  };
}

export function canGoBackWebPreview(state: WebPreviewHistoryState): boolean {
  return state.index > 0;
}

export function canGoForwardWebPreview(state: WebPreviewHistoryState): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}

export function goBackWebPreviewHistory(state: WebPreviewHistoryState): WebPreviewHistoryState {
  if (!canGoBackWebPreview(state)) return state;
  return { entries: state.entries, index: state.index - 1 };
}

export function goForwardWebPreviewHistory(state: WebPreviewHistoryState): WebPreviewHistoryState {
  if (!canGoForwardWebPreview(state)) return state;
  return { entries: state.entries, index: state.index + 1 };
}

export function currentWebPreviewUrl(state: WebPreviewHistoryState): string | null {
  if (state.index < 0 || state.index >= state.entries.length) return null;
  return state.entries[state.index] ?? null;
}

export interface InspectorWebPreviewPaneProps {
  active: boolean;
  sessionId?: string | null;
  requestedUrl: string | null;
  onConsumedRequestedUrl: () => void;
  /** Optional explicit occlusion signal from parent overlays. */
  overlayOpen?: boolean;
  /** Hub base URL for remote-node localhost proxying and ticket minting. */
  hubUrl?: string;
  /** Active node associated with the current session (for proxy banner & localhost rewriting). */
  node?: NodeSummary | null;
  /** Known cluster nodes used to resolve display name in proxy banner. */
  nodes?: NodeSummary[];
  /** Whether the active node is the user's local machine. */
  isLocalNode?: boolean;
}

export function InspectorWebPreviewPane({
  active,
  sessionId = null,
  requestedUrl,
  onConsumedRequestedUrl,
  overlayOpen = false,
  hubUrl = "",
  node = null,
  nodes = [],
  isLocalNode = true,
}: InspectorWebPreviewPaneProps) {
  const [hydratedSessionId, setHydratedSessionId] = useState<string | null>(sessionId);
  const [history, setHistory] = useState<WebPreviewHistoryState>(() => {
    const saved = getInspectorPaneState(sessionId)?.webPreviewHistory;
    if (saved && Array.isArray(saved.entries) && saved.entries.length > 0) {
      return {
        entries: [...saved.entries],
        index: Math.max(0, Math.min(saved.index, saved.entries.length - 1)),
      };
    }
    return createWebPreviewHistory();
  });
  const [addressInput, setAddressInput] = useState(() => currentWebPreviewUrl(history) ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(false);
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);

  // Re-hydrate per-session WebPreview history when switching sessions before persisting
  useEffect(() => {
    if (hydratedSessionId === sessionId) return;
    const saved = getInspectorPaneState(sessionId)?.webPreviewHistory;
    const nextHistory: WebPreviewHistoryState =
      saved && Array.isArray(saved.entries) && saved.entries.length > 0
        ? {
            entries: [...saved.entries],
            index: Math.max(0, Math.min(saved.index, saved.entries.length - 1)),
          }
        : createWebPreviewHistory();
    setHistory(nextHistory);
    setAddressInput(currentWebPreviewUrl(nextHistory) ?? "");
    setValidationError(null);
    setIframeSrc(null);
    setHydratedSessionId(sessionId);
  }, [sessionId, hydratedSessionId]);

  useEffect(() => {
    if (hydratedSessionId !== sessionId) return;
    if (history.entries.length > 0) {
      patchInspectorPaneState(sessionId, { webPreviewHistory: history });
    }
  }, [sessionId, hydratedSessionId, history]);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [nativeSupported, setNativeSupported] = useState<boolean>(() => isTauriDesktop());
  const [nativeAttached, setNativeAttached] = useState(false);
  const [domOverlayOccluded, setDomOverlayOccluded] = useState(false);
  const [documentHidden, setDocumentHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );

  const activeUrl = currentWebPreviewUrl(history);
  const useNativeWebview = nativeSupported;
  const isOccluded = overlayOpen || domOverlayOccluded || documentHidden;

  const loadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const suppressOpenForUrlRef = useRef<string | null>(null);
  const nativeAttachedRef = useRef(false);
  nativeAttachedRef.current = nativeAttached;
  const activeRef = useRef(active);
  activeRef.current = active;
  const activeUrlRef = useRef(activeUrl);
  activeUrlRef.current = activeUrl;
  const isOccludedRef = useRef(isOccluded);
  isOccludedRef.current = isOccluded;
  const lastBoundsKeyRef = useRef<string>("");

  const readHostBounds = useCallback((): WebPreviewBounds => {
    const el = previewHostRef.current;
    if (!el || typeof el.getBoundingClientRect !== "function") {
      return { x: 0, y: 0, width: 1, height: 1 };
    }
    const rect = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    };
  }, []);

  const syncNativeBounds = useCallback(
    (force = false) => {
      if (!useNativeWebview || !nativeAttachedRef.current) return;
      const bounds = readHostBounds();
      const visible =
        activeRef.current &&
        Boolean(activeUrlRef.current) &&
        !isOccludedRef.current &&
        bounds.width >= 2 &&
        bounds.height >= 2;
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${visible ? 1 : 0}`;
      if (!force && key === lastBoundsKeyRef.current) return;
      lastBoundsKeyRef.current = key;
      void webPreviewSetBounds(
        {
          x: bounds.x,
          y: bounds.y,
          width: Math.max(1, bounds.width),
          height: Math.max(1, bounds.height),
        },
        visible,
      );
    },
    [useNativeWebview, readHostBounds],
  );

  const navigateTo = useCallback(
    (raw: string) => {
      const res = validateWebPreviewUrl(raw);
      if (!res.ok) {
        setValidationError(res.error);
        return false;
      }
      const resolved = resolveAgentLinkUrl(res.url, {
        hubUrl,
        activeNodeId: node?.id ?? null,
        activeNodeName: node?.name ?? null,
        isLocalNode,
      });
      const cleanDisplayUrl = stripProxyTicketFromUrl(resolved.targetUrl);
      suppressOpenForUrlRef.current = null;
      setValidationError(null);
      setAddressInput(cleanDisplayUrl);
      setHistory((prev) => pushWebPreviewHistory(prev, cleanDisplayUrl));
      setReloadNonce((n) => n + 1);
      return true;
    },
    [hubUrl, node?.id, node?.name, isLocalNode],
  );

  // Consume requested URL from Markdown click or Inspector open context
  useEffect(() => {
    if (!requestedUrl) return;
    const raw = requestedUrl;
    onConsumedRequestedUrl();
    navigateTo(raw);
  }, [requestedUrl, onConsumedRequestedUrl, navigateTo]);

  // Keep address bar synchronized when stepping Back / Forward
  useEffect(() => {
    if (activeUrl) {
      setAddressInput(activeUrl);
      setValidationError(null);
    }
  }, [activeUrl]);

  // Close native child webview cleanly when pane unmounts (e.g. Inspector closed)
  useEffect(() => {
    if (!useNativeWebview) return;
    return () => {
      lastBoundsKeyRef.current = "";
      void webPreviewClose();
    };
  }, [useNativeWebview]);

  // Clear Tauri's in-memory Web Preview origin allowlist when switching away from Web Preview or unmounting
  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (wasActiveRef.current && !active) {
      void clearWebPreviewAllowlist();
    }
    wasActiveRef.current = active;
  }, [active]);

  useEffect(() => {
    return () => {
      void clearWebPreviewAllowlist();
    };
  }, []);

  // Listen for child webview redirect / in-page navigation events to keep address bar synced
  useEffect(() => {
    if (!useNativeWebview) return;
    return subscribeWebPreviewNav((navUrl) => {
      const validated = validateWebPreviewUrl(stripProxyTicketFromUrl(navUrl));
      if (!validated.ok) return;
      setLoading(false);
      if (loadTimerRef.current) {
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = null;
      }
      setAddressInput(validated.url);
      setValidationError(null);
      setHistory((prev) => {
        const cur = currentWebPreviewUrl(prev);
        if (cur === validated.url) return prev;
        suppressOpenForUrlRef.current = validated.url;
        return pushWebPreviewHistory(prev, validated.url);
      });
    });
  }, [useNativeWebview]);

  // Critical Overlay Occlusion Guard: automatically hide native child webview whenever any modal,
  // dropdown menu, popover, or Needs You drawer is open or document is hidden.
  // Strictly gated on `useNativeWebview && active && nativeAttached` so Diff/Files/Collab tabs
  // never pay a per-frame `document.body` MutationObserver cost during 60fps streaming.
  useEffect(() => {
    if (!useNativeWebview || !active || !nativeAttached || typeof document === "undefined") {
      setDomOverlayOccluded(false);
      return;
    }

    const recomputeOcclusion = () => {
      setDomOverlayOccluded(hasVisibleOverlayInDocument(document, previewHostRef.current));
      setDocumentHidden(Boolean(document.hidden));
    };

    recomputeOcclusion();

    let rafId: number | null = null;
    const scheduleCheck = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        recomputeOcclusion();
      });
    };

    const observer =
      typeof MutationObserver !== "undefined" && document.body
        ? new MutationObserver(scheduleCheck)
        : null;
    observer?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["role", "data-state", "data-testid", "aria-hidden", "hidden", "style", "class"],
    });

    document.addEventListener("visibilitychange", recomputeOcclusion);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", recomputeOcclusion);
    };
  }, [useNativeWebview, active, nativeAttached]);

  // Track preview container bounds via ResizeObserver + window resize/scroll
  useEffect(() => {
    if (!useNativeWebview || !nativeAttached) return;
    syncNativeBounds(true);

    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncNativeBounds(false);
      });
    };

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    if (ro && previewHostRef.current) {
      ro.observe(previewHostRef.current);
    }
    if (ro && typeof document !== "undefined" && document.documentElement) {
      ro.observe(document.documentElement);
    }

    if (typeof window !== "undefined") {
      window.addEventListener("resize", scheduleSync);
      window.addEventListener("scroll", scheduleSync, true);
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", scheduleSync);
        window.removeEventListener("scroll", scheduleSync, true);
      }
    };
  }, [useNativeWebview, nativeAttached, active, isOccluded, activeUrl, syncNativeBounds]);

  // Open/navigate native child webview OR mount iframe fallback
  useEffect(() => {
    if (!activeUrl) {
      setIframeSrc(null);
      setLoading(false);
      if (useNativeWebview && nativeAttachedRef.current) {
        setNativeAttached(false);
        lastBoundsKeyRef.current = "";
        void webPreviewClose();
      }
      return;
    }

    // Native Tauri v2 child webview mode
    if (useNativeWebview) {
      if (suppressOpenForUrlRef.current === activeUrl) {
        suppressOpenForUrlRef.current = null;
        syncNativeBounds(false);
        return;
      }

      let cancelled = false;
      setLoading(true);
      if (loadTimerRef.current) clearTimeout(loadTimerRef.current);
      loadTimerRef.current = setTimeout(() => {
        if (!cancelled) setLoading(false);
      }, 6_000);

      const bounds = readHostBounds();
      void resolveWebPreviewLoadUrl(activeUrl, hubUrl)
        .then((loadUrl) => {
          if (cancelled) return null;
          return webPreviewOpen(loadUrl, {
            x: bounds.x,
            y: bounds.y,
            width: Math.max(1, bounds.width),
            height: Math.max(1, bounds.height),
          });
        })
        .then((res) => {
          if (cancelled || !res) return;
          if (!res.ok) {
            if (res.unsupported) {
              // Older Tauri binary without native child webview commands: gracefully fall back to iframe
              setNativeSupported(false);
              setNativeAttached(false);
              return;
            }
            setLoading(false);
            if (res.error) setValidationError(res.error);
            return;
          }
          setNativeAttached(true);
          nativeAttachedRef.current = true;
          lastBoundsKeyRef.current = "";
          syncNativeBounds(true);
        });

      return () => {
        cancelled = true;
        if (loadTimerRef.current) {
          clearTimeout(loadTimerRef.current);
          loadTimerRef.current = null;
        }
      };
    }

    // Standard Web / fallback sandboxed iframe mode
    let cancelled = false;
    setLoading(true);
    if (loadTimerRef.current) clearTimeout(loadTimerRef.current);
    loadTimerRef.current = setTimeout(() => {
      if (!cancelled) setLoading(false);
    }, 8_000);

    void resolveWebPreviewLoadUrl(activeUrl, hubUrl).then(async (loadUrl) => {
      if (cancelled) return;
      await allowWebPreviewUrl(loadUrl);
      if (cancelled) return;
      setIframeSrc(loadUrl);
    });

    return () => {
      cancelled = true;
      if (loadTimerRef.current) {
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = null;
      }
    };
  }, [activeUrl, reloadNonce, useNativeWebview, hubUrl, readHostBounds, syncNativeBounds]);

  const handleBack = () => {
    if (useNativeWebview && nativeAttached) {
      const next = goBackWebPreviewHistory(history);
      const nextUrl = currentWebPreviewUrl(next);
      if (nextUrl) {
        suppressOpenForUrlRef.current = nextUrl;
      }
      setHistory(next);
      void webPreviewNavigate("back");
      return;
    }
    setHistory((prev) => goBackWebPreviewHistory(prev));
  };

  const handleForward = () => {
    if (useNativeWebview && nativeAttached) {
      const next = goForwardWebPreviewHistory(history);
      const nextUrl = currentWebPreviewUrl(next);
      if (nextUrl) {
        suppressOpenForUrlRef.current = nextUrl;
      }
      setHistory(next);
      void webPreviewNavigate("forward");
      return;
    }
    setHistory((prev) => goForwardWebPreviewHistory(prev));
  };

  const handleRefresh = () => {
    if (!activeUrl) return;
    if (useNativeWebview && nativeAttached) {
      setLoading(true);
      if (loadTimerRef.current) clearTimeout(loadTimerRef.current);
      loadTimerRef.current = setTimeout(() => setLoading(false), 5_000);
      void webPreviewNavigate("reload");
      return;
    }
    setReloadNonce((n) => n + 1);
  };

  const remoteProxyMeta = useMemo(
    () => (activeUrl ? parseHubProxyUrlMeta(activeUrl) : null),
    [activeUrl],
  );
  const remoteProxyNodeLabel = useMemo(() => {
    if (!remoteProxyMeta) return null;
    if (node && node.id === remoteProxyMeta.nodeId) {
      return node.name || node.id;
    }
    const matched = nodes.find((n) => n.id === remoteProxyMeta.nodeId);
    return matched?.name || remoteProxyMeta.nodeId;
  }, [remoteProxyMeta, node, nodes]);

  const handleOpenExternal = () => {
    const target = activeUrl ?? (validateWebPreviewUrl(addressInput).ok ? addressInput : null);
    if (!target) return;
    if (hubUrl && (parseHubProxyUrlMeta(target) || !isLocalNode)) {
      const ctx: ActiveLinkContext = {
        hubUrl,
        activeNodeId: remoteProxyMeta?.nodeId ?? node?.id ?? null,
        activeNodeName: remoteProxyNodeLabel ?? node?.name ?? null,
        isLocalNode,
      };
      void openResolvedLinkInSystemBrowser(target, ctx);
      return;
    }
    void openExternalUrl(target);
  };

  const canBack = canGoBackWebPreview(history);
  const canForward = canGoForwardWebPreview(history);

  return (
    <div
      data-testid="inspector-web-preview-pane"
      style={{
        flex: 1,
        minHeight: 0,
        display: active ? "flex" : "none",
        flexDirection: "column",
        background: "var(--bg-surface)",
      }}
    >
      {/* Navigation Toolbar & Address Bar */}
      <div
        style={{
          padding: "7px 10px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={!canBack}
          onClick={handleBack}
          title="后退"
          aria-label="后退"
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={!canForward}
          onClick={handleForward}
          title="前进"
          aria-label="前进"
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={!activeUrl}
          onClick={handleRefresh}
          title="刷新当前页面"
          aria-label="刷新"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
          style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 4 }}
        >
          <input
            type="text"
            className="ui-input mono"
            value={addressInput}
            onChange={(e) => {
              setAddressInput(e.target.value);
              if (validationError) setValidationError(null);
            }}
            placeholder="输入 http:// 或 https:// 网址（例如 http://localhost:5173）"
            aria-label="网页预览地址栏"
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              padding: "0 8px",
              fontSize: 11.5,
            }}
          />
          <button type="submit" className="ui-btn ui-btn-xs" style={{ height: 26, flexShrink: 0 }}>
            访问
          </button>
        </form>

        <button
          type="button"
          className="ui-btn ui-btn-xs"
          disabled={!activeUrl}
          onClick={handleOpenExternal}
          title="在外部浏览器打开"
          style={{ height: 26, flexShrink: 0 }}
        >
          <ExternalLink size={12} />
          <span>在外部浏览器打开</span>
        </button>
      </div>

      {/* Inline Validation Error Banner */}
      {validationError && (
        <div
          role="alert"
          style={{
            padding: "6px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 11.5,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
            <span>{validationError}</span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setValidationError(null)}
            aria-label="关闭提示"
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* Remote-Node Hub Proxy Status Banner */}
      {remoteProxyMeta && activeUrl && (
        <div
          role="status"
          data-testid="web-preview-remote-proxy-banner"
          style={{
            padding: "6px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--accent-soft)",
            color: "var(--text-primary)",
            fontSize: 11.5,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <span aria-hidden="true">🌐</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              已通过 Hub 代理连接远端节点{" "}
              <strong className="mono">
                {remoteProxyNodeLabel}:{remoteProxyMeta.port}
              </strong>
            </span>
          </span>
          <button
            type="button"
            data-testid="web-preview-remote-open-browser-btn"
            className="ui-btn ui-btn-primary ui-btn-xs"
            onClick={handleOpenExternal}
            style={{ flexShrink: 0 }}
          >
            <ExternalLink size={11} />
            <span>在系统浏览器打开</span>
          </button>
        </div>
      )}

      {/* Friendly non-blocking X-Frame-Options / frame-ancestors notice banner (iframe fallback mode only) */}
      {!useNativeWebview && activeUrl && !noticeDismissed && (
        <div
          role="status"
          data-testid="web-preview-xfo-notice"
          style={{
            padding: "5px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
            color: "var(--text-muted)",
            fontSize: 11.5,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Info size={12} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
            <span>
              部分站点设置了 <code className="mono">X-Frame-Options</code> /{" "}
              <code className="mono">frame-ancestors</code> 策略可能拒绝内嵌；若页面空白，可点击「在外部浏览器打开」。
            </span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setNoticeDismissed(true)}
            aria-label="收起提示"
            title="收起提示"
            style={{ flexShrink: 0 }}
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* Main Preview Body */}
      <div
        ref={previewHostRef}
        data-testid="web-preview-host"
        data-preview-mode={useNativeWebview ? "native-webview" : "iframe"}
        style={{ flex: 1, minHeight: 0, position: "relative", display: "flex", flexDirection: "column" }}
      >
        {!activeUrl ? (
          <div
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              textAlign: "center",
              gap: 10,
              color: "var(--text-muted)",
            }}
          >
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: "var(--radius-md)",
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-hairline)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--accent-primary)",
              }}
            >
              <Globe size={18} />
            </div>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
              内置网页预览
            </div>
            <div style={{ fontSize: 12.5, lineHeight: 1.65, maxWidth: 340 }}>
              在上方地址栏输入 <code className="mono">http://</code> 或{" "}
              <code className="mono">https://</code> 网址，或直接点击对话中的{" "}
              <code className="mono">localhost</code> 预览链接 / 外部链接旁的预览图标，即可在应用内查看文档、PR 或本地开发服务。
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
              {["http://localhost:5173", "http://127.0.0.1:3000"].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="ui-btn ui-btn-xs mono"
                  onClick={() => navigateTo(sample)}
                >
                  {sample}
                </button>
              ))}
            </div>
          </div>
        ) : useNativeWebview ? (
          <div
            data-testid="web-preview-native-surface"
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "var(--bg-canvas)",
              color: "var(--text-muted)",
              fontSize: 12,
              padding: 16,
              textAlign: "center",
            }}
          >
            {isOccluded
              ? "弹层或菜单打开中，原生网页预览已自动避让隐藏"
              : loading
                ? "正在加载原生网页预览..."
                : null}
          </div>
        ) : (
          <>
            {loading && (
              <div
                style={{
                  position: "absolute",
                  top: 8,
                  right: 12,
                  zIndex: 5,
                  padding: "3px 8px",
                  borderRadius: 999,
                  background: "var(--bg-surface)",
                  border: "1px solid var(--border-hairline)",
                  boxShadow: "var(--shadow-sm)",
                  fontSize: 11,
                  color: "var(--text-secondary)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <Loader2 size={11} className="animate-spin" />
                <span>加载中...</span>
              </div>
            )}
            {iframeSrc && (
              <iframe
                key={`${iframeSrc}#${reloadNonce}`}
                src={iframeSrc}
                title={`网页预览: ${iframeSrc}`}
                sandbox={WEB_PREVIEW_IFRAME_SANDBOX}
                referrerPolicy="no-referrer"
                onLoad={() => {
                  setLoading(false);
                  if (loadTimerRef.current) {
                    clearTimeout(loadTimerRef.current);
                    loadTimerRef.current = null;
                  }
                }}
                style={{
                  flex: 1,
                  width: "100%",
                  height: "100%",
                  border: "none",
                  background: "#ffffff",
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
