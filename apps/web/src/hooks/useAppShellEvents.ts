import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { hashToRoute, type MainRoute, type SidebarSection } from "../lib/app-routing.js";
import {
  isValidPopoutHashRoute,
  subscribeDesktopNavigateRoute,
  takePendingDesktopDeepLink,
} from "../lib/tauri-bridge.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorTab } from "../components/RightInspector.js";

export const OPEN_INSPECTOR_TAB_EVENT = "nous:open-inspector-tab";
export const TOGGLE_NEEDS_YOU_DRAWER_EVENT = "nous:toggle-needs-you-drawer";

const SAFE_DESKTOP_ROUTE_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

export type DesktopNavigateRouteAction =
  | { type: "open_inbox" }
  | { type: "navigate"; route: Extract<MainRoute, { kind: "session" | "workstream" | "browser" | "settings" }> };

/**
 * Strictly validates and maps a Tauri `"nous:navigate-route"` hash route string into
 * a safe cockpit navigation action (`#/session/:id`, `#/workstream(s)/:id`, `#/inbox`).
 * Rejects unknown paths, path traversal (`..`), and XSS/scheme payloads.
 */
export function resolveDesktopNavigateRouteAction(
  hashRoute: string,
): DesktopNavigateRouteAction | null {
  if (!isValidPopoutHashRoute(hashRoute)) return null;
  const parsed = hashToRoute(hashRoute);
  if (!parsed) return null;
  if (parsed.kind === "inbox") {
    return { type: "open_inbox" };
  }
  if (parsed.kind === "session") {
    if (!SAFE_DESKTOP_ROUTE_ID_RE.test(parsed.sessionId) || parsed.sessionId.includes("..")) {
      return null;
    }
    return { type: "navigate", route: parsed };
  }
  if (parsed.kind === "workstream") {
    if (!SAFE_DESKTOP_ROUTE_ID_RE.test(parsed.workstreamId) || parsed.workstreamId.includes("..")) {
      return null;
    }
    return { type: "navigate", route: parsed };
  }
  if (parsed.kind === "browser" || parsed.kind === "settings") {
    return { type: "navigate", route: parsed };
  }
  return null;
}

const VALID_INSPECTOR_TABS: ReadonlySet<InspectorTab> = new Set([
  "sidechat",
  "deliverables",
  "diff",
  "child",
  "files",
  "web",
  "schedule",
  "info",
]);

export interface ParsedOpenInspectorTabDetail {
  tab: InspectorTab;
  toggle: boolean;
  ctx?: InspectorOpenContext;
}

/**
 * Normalizes `"nous:open-inspector-tab"` CustomEvent detail payloads.
 * Supports both string shorthand (`"files"`) and structured objects
 * (`{ tab: "files", toggle?: boolean, ctx?: InspectorOpenContext }`).
 * Legacy `"terminal"` requests are safely ignored (no-op).
 */
export function parseOpenInspectorTabDetail(detail: unknown): ParsedOpenInspectorTabDetail | null {
  if (typeof detail === "string") {
    return VALID_INSPECTOR_TABS.has(detail as InspectorTab)
      ? { tab: detail as InspectorTab, toggle: false }
      : null;
  }
  if (!detail || typeof detail !== "object") return null;
  const obj = detail as Record<string, unknown>;
  const rawTab = obj.tab;
  if (typeof rawTab !== "string" || !VALID_INSPECTOR_TABS.has(rawTab as InspectorTab)) {
    return null;
  }
  const toggle = obj.toggle === true;
  const rawCtx =
    obj.ctx && typeof obj.ctx === "object"
      ? (obj.ctx as InspectorOpenContext)
      : undefined;
  const inlineCtx: InspectorOpenContext = {};
  if (typeof obj.nodeId === "string" && obj.nodeId) inlineCtx.nodeId = obj.nodeId;
  if (typeof obj.filePath === "string" && obj.filePath) inlineCtx.filePath = obj.filePath;
  if (typeof obj.worktreePath === "string" && obj.worktreePath) inlineCtx.worktreePath = obj.worktreePath;
  if (typeof obj.childSessionId === "string" && obj.childSessionId) inlineCtx.childSessionId = obj.childSessionId;
  if (typeof obj.focusBotId === "string" && obj.focusBotId) inlineCtx.focusBotId = obj.focusBotId;
  if (typeof obj.sessionId === "string" && obj.sessionId) inlineCtx.sessionId = obj.sessionId;
  const mergedCtx: InspectorOpenContext = { ...inlineCtx, ...rawCtx };
  const hasCtx = Object.keys(mergedCtx).length > 0;
  return {
    tab: rawTab as InspectorTab,
    toggle,
    ...(hasCtx ? { ctx: mergedCtx } : {}),
  };
}

/**
 * Decides whether `"nous:open-inspector-tab"` should open/focus the requested tab
 * or toggle the inspector closed (when already open on that exact tab & session with `toggle: true`).
 */
export function resolveOpenInspectorTabAction(params: {
  inspectorOpen: boolean;
  currentTab: InspectorTab;
  currentInspectedSessionId?: string | null;
  parsed: ParsedOpenInspectorTabDetail;
}): "open" | "close" {
  const { inspectorOpen, currentTab, currentInspectedSessionId, parsed } = params;
  if (!parsed.toggle || !inspectorOpen || currentTab !== parsed.tab) {
    return "open";
  }
  const ctx = parsed.ctx;
  if (!ctx) {
    return "close";
  }
  const hasNonSessionCtx = Object.entries(ctx).some(
    ([key, val]) => key !== "sessionId" && val !== undefined,
  );
  if (hasNonSessionCtx) {
    return "open";
  }
  if (
    ctx.sessionId &&
    currentInspectedSessionId &&
    ctx.sessionId !== currentInspectedSessionId
  ) {
    return "open";
  }
  return "close";
}

export interface UseAppShellEventsParams {
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  inspectedSessionId?: string | null;
  openInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  closeInspectorPanel: () => void;
  routeRef: MutableRefObject<MainRoute>;
  navigateGuardedRef?: MutableRefObject<
    (
      next: MainRoute,
      opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
    ) => Promise<boolean>
  >;
  activeSessionNodeId?: string;
  setNeedsYouDrawerOpen: Dispatch<SetStateAction<boolean>>;
}

/**
 * Wires global cross-track UI v2 CustomEvents (`nous:open-inspector-tab`,
 * `nous:toggle-needs-you-drawer`, and Tauri `nous:navigate-route` deep-links/tray routes)
 * across all routes.
 */
export function useAppShellEvents({
  inspectorOpen,
  inspectorTab,
  inspectedSessionId = null,
  openInspector,
  closeInspectorPanel,
  routeRef,
  navigateGuardedRef,
  activeSessionNodeId: _activeSessionNodeId,
  setNeedsYouDrawerOpen,
}: UseAppShellEventsParams): void {
  const coldStartDeepLinkCheckedRef = useRef(false);

  // Consume any cold-start `nous://` deep link queued by Tauri before React mounted (once per mount)
  useEffect(() => {
    if (coldStartDeepLinkCheckedRef.current) return;
    coldStartDeepLinkCheckedRef.current = true;
    void takePendingDesktopDeepLink().then((hashRoute) => {
      if (!hashRoute) return;
      const action = resolveDesktopNavigateRouteAction(hashRoute);
      if (!action) return;
      if (action.type === "open_inbox") {
        if (routeRef.current.kind === "inbox") {
          setNeedsYouDrawerOpen(false);
          return;
        }
        setNeedsYouDrawerOpen(true);
        return;
      }
      setNeedsYouDrawerOpen(false);
      void navigateGuardedRef?.current(action.route, { highlightTurnIndex: null });
    });
  }, [routeRef, navigateGuardedRef, setNeedsYouDrawerOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onOpenInspectorTab = (evt: Event) => {
      const parsed = parseOpenInspectorTabDetail((evt as CustomEvent<unknown>).detail);
      if (!parsed) return;
      evt.preventDefault();
      const action = resolveOpenInspectorTabAction({
        inspectorOpen,
        currentTab: inspectorTab,
        currentInspectedSessionId: inspectedSessionId,
        parsed,
      });
      if (action === "close") {
        closeInspectorPanel();
        return;
      }
      openInspector(parsed.tab, parsed.ctx);
    };

    const onToggleNeedsYouDrawer = (evt: Event) => {
      evt.preventDefault();
      if (routeRef.current.kind === "inbox") {
        setNeedsYouDrawerOpen(false);
        return;
      }
      setNeedsYouDrawerOpen((v) => !v);
    };

    const unsubscribeNavigateRoute = subscribeDesktopNavigateRoute((hashRoute) => {
      const action = resolveDesktopNavigateRouteAction(hashRoute);
      if (!action) return;
      if (action.type === "open_inbox") {
        if (routeRef.current.kind === "inbox") {
          setNeedsYouDrawerOpen(false);
          return;
        }
        setNeedsYouDrawerOpen(true);
        return;
      }
      setNeedsYouDrawerOpen(false);
      void navigateGuardedRef?.current(action.route, { highlightTurnIndex: null });
    });

    window.addEventListener(OPEN_INSPECTOR_TAB_EVENT, onOpenInspectorTab);
    window.addEventListener(TOGGLE_NEEDS_YOU_DRAWER_EVENT, onToggleNeedsYouDrawer);
    return () => {
      window.removeEventListener(OPEN_INSPECTOR_TAB_EVENT, onOpenInspectorTab);
      window.removeEventListener(TOGGLE_NEEDS_YOU_DRAWER_EVENT, onToggleNeedsYouDrawer);
      unsubscribeNavigateRoute();
    };
  }, [
    inspectorOpen,
    inspectorTab,
    inspectedSessionId,
    openInspector,
    closeInspectorPanel,
    routeRef,
    navigateGuardedRef,
    setNeedsYouDrawerOpen,
  ]);
}
