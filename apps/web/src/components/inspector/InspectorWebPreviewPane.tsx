import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  Globe,
  HelpCircle,
  Info,
  Loader2,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import type { NodeSummary } from "../../lib/api.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { Tooltip } from "../ui/Tooltip.js";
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
 * Sandboxed iframe attribute for cross-origin human-facing built-in webpage previews (Web & fallback mode).
 * Strictly omits `allow-top-navigation` so embedded sites can never hijack the cockpit shell.
 */
export const WEB_PREVIEW_IFRAME_SANDBOX =
  "allow-same-origin allow-scripts allow-forms allow-popups";

/**
 * Hardened sandbox attribute for same-origin, relative, or unparseable preview URLs.
 * Strictly drops `allow-same-origin` so scripts in a same-origin iframe (such as Hub reverse-proxy
 * endpoints `/api/v1/nodes/:nodeId/proxy/:port/...`) can never escape the sandbox or access the
 * host cockpit DOM/storage/cookies.
 */
export const WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX =
  "allow-scripts allow-forms allow-popups";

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
const XFO_NOTICE_DISMISSED_KEY = "nous.webPreview.xfoNoticeDismissed.v1";

export type WebPreviewViewportMode = "desktop" | "tablet" | "mobile";

const VIEWPORT_WIDTH_BY_MODE: Record<WebPreviewViewportMode, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 375,
};

function readPersistedXfoDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(XFO_NOTICE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function persistXfoDismissed(dismissed: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (dismissed) localStorage.setItem(XFO_NOTICE_DISMISSED_KEY, "1");
    else localStorage.removeItem(XFO_NOTICE_DISMISSED_KEY);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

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

/**
 * Resolves the `<iframe sandbox>` attribute for built-in webpage previews.
 * Never combines `allow-same-origin` with `allow-scripts` when the resolved URL is same-origin
 * with the host cockpit (including relative URLs or Hub reverse-proxy endpoints), targets an
 * internal pseudo-host, uses a non-http(s) scheme, or cannot be parsed safely (fail closed).
 */
export function resolveWebPreviewIframeSandbox(
  iframeSrc: string,
  hostOrigin?: string,
): string {
  const trimmedSrc = typeof iframeSrc === "string" ? iframeSrc.trim() : "";
  if (!trimmedSrc) {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  const rawHostOrigin =
    hostOrigin !== undefined
      ? hostOrigin.trim()
      : typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin.trim()
        : "";

  if (!rawHostOrigin || rawHostOrigin === "null") {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  let parsedHost: URL;
  try {
    parsedHost = new URL(rawHostOrigin);
  } catch {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  let parsedSrc: URL;
  try {
    parsedSrc = new URL(trimmedSrc, parsedHost.href);
  } catch {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  if (parsedSrc.protocol !== "http:" && parsedSrc.protocol !== "https:") {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }
  if (!parsedSrc.hostname || isInternalPseudoHost(parsedSrc.hostname)) {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }
  if (parsedSrc.origin === "null") {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  const hostIsHttp = parsedHost.protocol === "http:" || parsedHost.protocol === "https:";
  if (hostIsHttp && (parsedHost.origin === "null" || parsedSrc.origin === parsedHost.origin)) {
    return WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX;
  }

  return WEB_PREVIEW_IFRAME_SANDBOX;
}

export interface WebPreviewAllowlistState {
  active: boolean;
  useNativeWebview: boolean;
  activeUrl: string | null;
}

export interface WebPreviewAllowlistTransition {
  shouldAllowUrl: boolean;
  shouldClearAllowlist: boolean;
}

/**
 * Evaluates whether Tauri's iframe-fallback allowlist should be populated or cleared across
 * mode/tab/URL transitions. Only active iframe-fallback mode (`active && !useNativeWebview && activeUrl`)
 * may allowlist a URL; leaving iframe-fallback mode always clears the allowlist.
 */
export function evaluateWebPreviewAllowlistTransition(
  prev: WebPreviewAllowlistState,
  next: WebPreviewAllowlistState,
): WebPreviewAllowlistTransition {
  const wasIframeFallback =
    prev.active && !prev.useNativeWebview && Boolean(prev.activeUrl?.trim());
  const isIframeFallback =
    next.active && !next.useNativeWebview && Boolean(next.activeUrl?.trim());
  return {
    shouldAllowUrl: isIframeFallback,
    shouldClearAllowlist: wasIframeFallback && !isIframeFallback,
  };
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
    loadedIframeKeyRef.current = null;
    setIframeSrc(null);
    setHydratedSessionId(sessionId);
  }, [sessionId, hydratedSessionId]);

  useEffect(() => {
    if (hydratedSessionId !== sessionId) return;
    patchInspectorPaneState(sessionId, { webPreviewHistory: history });
  }, [sessionId, hydratedSessionId, history]);
  const [noticeDismissed, setNoticeDismissed] = useState<boolean>(() => readPersistedXfoDismissed());
  const [xfoHelpOpen, setXfoHelpOpen] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [viewportMode, setViewportMode] = useState<WebPreviewViewportMode>("desktop");
  const [copiedUrl, setCopiedUrl] = useState(false);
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
  const iframeSrcRef = useRef<string | null>(iframeSrc);
  iframeSrcRef.current = iframeSrc;
  const loadedIframeKeyRef = useRef<string | null>(null);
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

  // Clear Tauri's in-memory Web Preview origin allowlist whenever leaving iframe-fallback mode
  // (tab switch away, activeUrl cleared, switching to native child webview, or unmount).
  const prevAllowlistStateRef = useRef<WebPreviewAllowlistState>({
    active,
    useNativeWebview,
    activeUrl,
  });
  useEffect(() => {
    const prev = prevAllowlistStateRef.current;
    const next: WebPreviewAllowlistState = { active, useNativeWebview, activeUrl };
    const { shouldClearAllowlist, shouldAllowUrl } = evaluateWebPreviewAllowlistTransition(
      prev,
      next,
    );
    prevAllowlistStateRef.current = next;
    if (shouldClearAllowlist) {
      void clearWebPreviewAllowlist();
    } else if (shouldAllowUrl && !prev.active && iframeSrcRef.current) {
      void allowWebPreviewUrl(iframeSrcRef.current);
    }
  }, [active, useNativeWebview, activeUrl]);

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

  // Native Tauri v2 child webview mode
  useEffect(() => {
    if (!useNativeWebview) return;
    if (!activeUrl) {
      setLoading(false);
      if (nativeAttachedRef.current) {
        setNativeAttached(false);
        lastBoundsKeyRef.current = "";
        void webPreviewClose();
      }
      return;
    }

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
  }, [activeUrl, reloadNonce, useNativeWebview, hubUrl, readHostBounds, syncNativeBounds]);

  // Standard Web / iframe-fallback mode (ONLY mode allowed to call allowWebPreviewUrl)
  useEffect(() => {
    if (useNativeWebview) {
      loadedIframeKeyRef.current = null;
      setIframeSrc(null);
      return;
    }
    if (!activeUrl) {
      loadedIframeKeyRef.current = null;
      setIframeSrc(null);
      setLoading(false);
      return;
    }
    if (!active) {
      return;
    }

    const loadKey = `${activeUrl}#${reloadNonce}#${hubUrl}`;
    if (loadedIframeKeyRef.current === loadKey && iframeSrcRef.current) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadTimedOut(false);
    if (loadTimerRef.current) clearTimeout(loadTimerRef.current);
    loadTimerRef.current = setTimeout(() => {
      if (!cancelled) {
        setLoading(false);
        setLoadTimedOut(true);
      }
    }, 8_000);

    void resolveWebPreviewLoadUrl(activeUrl, hubUrl).then(async (loadUrl) => {
      if (cancelled) return;
      await allowWebPreviewUrl(loadUrl);
      if (cancelled) {
        void clearWebPreviewAllowlist();
        return;
      }
      loadedIframeKeyRef.current = loadKey;
      setIframeSrc(loadUrl);
    });

    return () => {
      cancelled = true;
      if (loadTimerRef.current) {
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = null;
      }
    };
  }, [active, activeUrl, reloadNonce, useNativeWebview, hubUrl]);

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

  const handleCopyUrl = async () => {
    if (!activeUrl) return;
    const ok = await copyTextToClipboard(activeUrl);
    if (ok) {
      setCopiedUrl(true);
      toast.success("已复制网页地址");
      window.setTimeout(() => setCopiedUrl(false), 1400);
    } else {
      toast.error("复制网址失败");
    }
  };

  const handleCloseCurrentPage = useCallback(() => {
    if (loadTimerRef.current) {
      clearTimeout(loadTimerRef.current);
      loadTimerRef.current = null;
    }
    suppressOpenForUrlRef.current = null;
    lastBoundsKeyRef.current = "";
    setLoading(false);
    setLoadTimedOut(false);
    setValidationError(null);
    loadedIframeKeyRef.current = null;
    setIframeSrc(null);
    setAddressInput("");
    setHistory(createWebPreviewHistory());
    patchInspectorPaneState(sessionId, { webPreviewHistory: createWebPreviewHistory() });
    if (useNativeWebview) {
      setNativeAttached(false);
      nativeAttachedRef.current = false;
      void webPreviewClose();
    }
    void clearWebPreviewAllowlist();
  }, [sessionId, useNativeWebview]);

  const handleDismissXfoNotice = () => {
    setNoticeDismissed(true);
    setXfoHelpOpen(false);
    persistXfoDismissed(true);
  };

  const canBack = canGoBackWebPreview(history);
  const canForward = canGoForwardWebPreview(history);
  const showXfoRecoveryBar = !useNativeWebview && Boolean(activeUrl) && (xfoHelpOpen || (loadTimedOut && !noticeDismissed));
  const viewportFrameWidth = VIEWPORT_WIDTH_BY_MODE[viewportMode];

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
      {/* Single 40px Arc-Style Browser Bar */}
      <div
        data-testid="web-preview-toolbar"
        className="v2-inspector-subbar"
        style={{
          height: "var(--inspector-subbar-height, 40px)",
          minHeight: "var(--inspector-subbar-height, 40px)",
          padding: "0 var(--inspector-bar-pad-x, 10px)",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          display: "flex",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
          flexWrap: "nowrap",
          overflow: "hidden",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 1, flexShrink: 0 }}>
          <Tooltip content="后退">
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={!canBack}
              onClick={handleBack}
              aria-label="后退"
              style={{ width: 24, padding: 0 }}
            >
              <ArrowLeft size={13} />
            </button>
          </Tooltip>
          <Tooltip content="前进">
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={!canForward}
              onClick={handleForward}
              aria-label="前进"
              style={{ width: 24, padding: 0 }}
            >
              <ArrowRight size={13} />
            </button>
          </Tooltip>
          <Tooltip content="刷新当前页面">
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={!activeUrl}
              onClick={handleRefresh}
              aria-label="刷新"
              style={{ width: 24, padding: 0 }}
            >
              <RefreshCw size={12} className={loading ? "nous-spin" : ""} />
            </button>
          </Tooltip>
        </div>

        {/* Flex-1 Arc-style URL Pill with inline Remote Proxy badge */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
          className="v2-web-url-pill"
          style={{
            flex: 1,
            minWidth: 0,
            height: 28,
            display: "flex",
            alignItems: "center",
            gap: 5,
            padding: "0 6px 0 8px",
            borderRadius: 999,
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
          }}
        >
          {remoteProxyMeta && activeUrl ? (
            <Tooltip
              content={`已通过 Hub 代理连接远端节点 ${remoteProxyNodeLabel}:${remoteProxyMeta.port}`}
            >
              <span
                data-testid="web-preview-remote-proxy-badge"
                className="mono"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  height: 20,
                  padding: "0 6px",
                  borderRadius: 999,
                  background: "var(--status-ok-bg)",
                  color: "var(--status-ok)",
                  fontSize: 10.5,
                  fontWeight: 600,
                  flexShrink: 0,
                  maxWidth: 132,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <Globe size={10.5} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                  {remoteProxyNodeLabel}:{remoteProxyMeta.port}
                </span>
              </span>
            </Tooltip>
          ) : (
            <Globe size={11.5} color="var(--text-faint)" style={{ flexShrink: 0 }} />
          )}

          <input
            type="text"
            className="mono"
            value={addressInput}
            onChange={(e) => {
              setAddressInput(e.target.value);
              if (validationError) setValidationError(null);
            }}
            placeholder="输入 http:// 或 https:// 回车访问"
            aria-label="网页预览地址栏"
            style={{
              flex: 1,
              minWidth: 0,
              height: "100%",
              border: "none",
              outline: "none",
              background: "transparent",
              color: "var(--text-primary)",
              fontSize: 11.5,
              padding: 0,
            }}
          />

          {!useNativeWebview && activeUrl && (
            <Tooltip content="嵌入空白排查提示 (X-Frame-Options)">
              <button
                type="button"
                data-testid="web-preview-xfo-help-btn"
                className={`ui-btn ui-btn-ghost ui-btn-xs ${xfoHelpOpen ? "ui-btn-selected" : ""}`}
                onClick={() => setXfoHelpOpen((v) => !v)}
                aria-label="嵌入空白排查提示"
                style={{ width: 20, height: 20, padding: 0, borderRadius: 999, flexShrink: 0 }}
              >
                <HelpCircle size={11.5} />
              </button>
            </Tooltip>
          )}
        </form>

        {/* Responsive Viewport Switcher (Desktop 100% | Tablet 768px | Mobile 375px) */}
        <div
          role="group"
          aria-label="预览视口宽度"
          data-testid="web-preview-viewport-switcher"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 1,
            padding: 2,
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
            flexShrink: 0,
          }}
        >
          {(
            [
              { id: "desktop", label: "桌面 100%", icon: Monitor },
              { id: "tablet", label: "平板 768px", icon: Tablet },
              { id: "mobile", label: "手机 375px", icon: Smartphone },
            ] as const
          ).map((vp) => {
            const VpIcon = vp.icon;
            const isSelected = viewportMode === vp.id;
            return (
              <Tooltip key={vp.id} content={vp.label}>
                <button
                  type="button"
                  data-testid={`web-preview-viewport-${vp.id}`}
                  data-active={isSelected ? "true" : "false"}
                  aria-pressed={isSelected}
                  aria-label={vp.label}
                  className={`ui-btn ui-btn-xs ${isSelected ? "ui-btn-selected" : "ui-btn-ghost"}`}
                  onClick={() => setViewportMode(vp.id)}
                  style={{ width: 22, height: 22, padding: 0, border: isSelected ? undefined : "1px solid transparent" }}
                >
                  <VpIcon size={12} />
                </button>
              </Tooltip>
            );
          })}
        </div>

        {/* Copy URL & Single Open-in-Browser icon */}
        <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <Tooltip content={copiedUrl ? "已复制网址" : "复制当前网址"}>
            <button
              type="button"
              data-testid="web-preview-copy-url-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={!activeUrl}
              onClick={() => void handleCopyUrl()}
              aria-label="复制当前网址"
              style={{ width: 24, padding: 0 }}
            >
              {copiedUrl ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
            </button>
          </Tooltip>
          <Tooltip content="在外部浏览器打开">
            <button
              type="button"
              data-testid="web-preview-open-external-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={!activeUrl}
              onClick={handleOpenExternal}
              aria-label="在外部浏览器打开"
              style={{ width: 24, padding: 0 }}
            >
              <ExternalLink size={12} />
            </button>
          </Tooltip>
          {activeUrl && (
            <Tooltip content="关闭当前网页并释放内存">
              <button
                type="button"
                data-testid="inspector-web-close-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={handleCloseCurrentPage}
                aria-label="关闭当前网页"
                style={{ width: 24, padding: 0 }}
              >
                <X size={12.5} />
              </button>
            </Tooltip>
          )}
        </div>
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

      {/* On-demand / timeout X-Frame-Options recovery banner (dismissal persisted in localStorage) */}
      {showXfoRecoveryBar && (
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
              <code className="mono">frame-ancestors</code> 策略可能拒绝内嵌；若页面空白，可点击右上角外部浏览器图标打开。
            </span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={handleDismissXfoNotice}
            aria-label="收起提示"
            title="不再自动提示"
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
        data-viewport-mode={viewportMode}
        style={{
          flex: 1,
          minHeight: 0,
          position: "relative",
          display: "flex",
          flexDirection: "column",
          alignItems: viewportFrameWidth ? "center" : "stretch",
          justifyContent: "flex-start",
          background: viewportFrameWidth ? "var(--bg-subtle)" : "var(--bg-canvas)",
          padding: viewportFrameWidth ? "12px 10px" : 0,
          overflow: viewportFrameWidth ? "auto" : "hidden",
        }}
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
              width: "100%",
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
              <code className="mono">https://</code> 网址按回车访问，或点击对话中的预览链接查看本地开发服务与文档。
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
              width: viewportFrameWidth ? `min(100%, ${viewportFrameWidth}px)` : "100%",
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
                  background: "var(--bg-elevated)",
                  border: "1px solid var(--border-hairline)",
                  boxShadow: "var(--shadow-sm)",
                  fontSize: 11,
                  color: "var(--text-secondary)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <Loader2 size={11} className="nous-spin" />
                <span>加载中...</span>
              </div>
            )}
            {iframeSrc && (
              <div
                data-testid="web-preview-viewport-frame"
                data-viewport-width={viewportFrameWidth ?? "100%"}
                style={{
                  flex: 1,
                  width: viewportFrameWidth ? `min(100%, ${viewportFrameWidth}px)` : "100%",
                  height: "100%",
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  borderRadius: viewportFrameWidth ? "var(--radius-md)" : 0,
                  border: viewportFrameWidth ? "1px solid var(--border-strong)" : "none",
                  boxShadow: viewportFrameWidth ? "var(--shadow-md)" : "none",
                  overflow: "hidden",
                  background: "var(--bg-surface)",
                  transition: "width 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1))",
                }}
              >
                <iframe
                  key={`${iframeSrc}#${reloadNonce}`}
                  src={iframeSrc}
                  title={`网页预览: ${iframeSrc}`}
                  sandbox={resolveWebPreviewIframeSandbox(iframeSrc)}
                  referrerPolicy="no-referrer"
                  onLoad={() => {
                    setLoading(false);
                    setLoadTimedOut(false);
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
                    background: "var(--bg-surface)",
                  }}
                />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
