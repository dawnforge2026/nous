import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { MainRoute } from "../lib/app-routing.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorTab } from "../components/RightInspector.js";

export const OPEN_INSPECTOR_TAB_EVENT = "nous:open-inspector-tab";
export const TOGGLE_NEEDS_YOU_DRAWER_EVENT = "nous:toggle-needs-you-drawer";

const VALID_INSPECTOR_TABS: ReadonlySet<InspectorTab> = new Set([
  "diff",
  "child",
  "files",
  "web",
  "terminal",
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
 * Supports both string shorthand (`"terminal"`) and structured objects
 * (`{ tab: "terminal", toggle?: boolean, ctx?: InspectorOpenContext }`).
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
  if (typeof obj.terminalName === "string" && obj.terminalName) inlineCtx.terminalName = obj.terminalName;
  if (typeof obj.filePath === "string" && obj.filePath) inlineCtx.filePath = obj.filePath;
  if (typeof obj.worktreePath === "string" && obj.worktreePath) inlineCtx.worktreePath = obj.worktreePath;
  if (typeof obj.childSessionId === "string" && obj.childSessionId) inlineCtx.childSessionId = obj.childSessionId;
  if (typeof obj.focusBotId === "string" && obj.focusBotId) inlineCtx.focusBotId = obj.focusBotId;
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
 * or toggle the inspector closed (when already open on that exact tab with `toggle: true`).
 */
export function resolveOpenInspectorTabAction(params: {
  inspectorOpen: boolean;
  currentTab: InspectorTab;
  parsed: ParsedOpenInspectorTabDetail;
}): "open" | "close" {
  const { inspectorOpen, currentTab, parsed } = params;
  if (parsed.toggle && inspectorOpen && currentTab === parsed.tab && !parsed.ctx) {
    return "close";
  }
  return "open";
}

export interface UseAppShellEventsParams {
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  openInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  closeInspectorPanel: () => void;
  routeRef: MutableRefObject<MainRoute>;
  activeSessionNodeId?: string;
  setNeedsYouDrawerOpen: Dispatch<SetStateAction<boolean>>;
}

/**
 * Wires global cross-track UI v2 CustomEvents (`nous:open-inspector-tab` and
 * `nous:toggle-needs-you-drawer`) emitted by shortcuts & CommandPalette across all routes.
 */
export function useAppShellEvents({
  inspectorOpen,
  inspectorTab,
  openInspector,
  closeInspectorPanel,
  routeRef,
  activeSessionNodeId,
  setNeedsYouDrawerOpen,
}: UseAppShellEventsParams): void {
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onOpenInspectorTab = (evt: Event) => {
      const parsed = parseOpenInspectorTabDetail((evt as CustomEvent<unknown>).detail);
      if (!parsed) return;
      evt.preventDefault();
      const action = resolveOpenInspectorTabAction({
        inspectorOpen,
        currentTab: inspectorTab,
        parsed,
      });
      if (action === "close") {
        closeInspectorPanel();
        return;
      }
      const ctx: InspectorOpenContext | undefined =
        parsed.tab === "terminal" && !parsed.ctx?.nodeId && activeSessionNodeId
          ? { ...parsed.ctx, nodeId: activeSessionNodeId }
          : parsed.ctx;
      openInspector(parsed.tab, ctx);
    };

    const onToggleNeedsYouDrawer = (evt: Event) => {
      evt.preventDefault();
      if (routeRef.current.kind === "inbox") {
        setNeedsYouDrawerOpen(false);
        return;
      }
      setNeedsYouDrawerOpen((v) => !v);
    };

    window.addEventListener(OPEN_INSPECTOR_TAB_EVENT, onOpenInspectorTab);
    window.addEventListener(TOGGLE_NEEDS_YOU_DRAWER_EVENT, onToggleNeedsYouDrawer);
    return () => {
      window.removeEventListener(OPEN_INSPECTOR_TAB_EVENT, onOpenInspectorTab);
      window.removeEventListener(TOGGLE_NEEDS_YOU_DRAWER_EVENT, onToggleNeedsYouDrawer);
    };
  }, [
    inspectorOpen,
    inspectorTab,
    openInspector,
    closeInspectorPanel,
    routeRef,
    activeSessionNodeId,
    setNeedsYouDrawerOpen,
  ]);
}
