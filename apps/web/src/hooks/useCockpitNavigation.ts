import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  hashToRoute,
  routesEqual,
  routeToHash,
  type MainRoute,
  type SidebarSection,
} from "../lib/app-routing.js";
import {
  invokeOpenRouteWindow,
  isValidPopoutHashRoute,
} from "../lib/tauri-bridge.js";
import {
  readSavedInspectorOpen,
  readSavedInspectorTab,
  saveInspectorOpen,
  saveInspectorTab,
} from "../lib/ui-prefs.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorDiffMode, InspectorTab } from "../components/RightInspector.js";
import type { BotHubSubTab } from "../views/BotHubView.js";

export const OPEN_SPLIT_SESSION_EVENT = "nous:open-split-session";
export const CLOSE_SPLIT_SESSION_EVENT = "nous:close-split-session";
export const SPLIT_PANEL_RATIO_STORAGE_KEY = "nous.split.panelRatio.v1";
export const SPLIT_SESSION_ID_STORAGE_KEY = "nous.split.sessionId.v1";
export const SPLIT_VIEW_MIN_WIDTH_PX = 980;
export const DEFAULT_SPLIT_PANEL_RATIO = 50;
export const MIN_SPLIT_PANEL_RATIO = 30;
export const MAX_SPLIT_PANEL_RATIO = 70;

export type SplitFocusPane = "primary" | "secondary";

export interface SplitSessionState {
  primarySessionId: string | null;
  splitSessionId: string | null;
  activePane: SplitFocusPane;
}

export type SplitSessionAction =
  | { type: "open"; sessionId: string }
  | { type: "close" }
  | { type: "swap" }
  | { type: "promote" }
  | { type: "focus"; pane: SplitFocusPane }
  | { type: "sync_primary"; primarySessionId: string | null };

/**
 * Pure state machine for Dual-Pane Split Conversation View with strict self-split guard.
 */
export function reduceSplitSessionState(
  state: SplitSessionState,
  action: SplitSessionAction,
): SplitSessionState {
  switch (action.type) {
    case "open": {
      const nextId = action.sessionId.trim();
      if (!nextId) return state;
      if (state.primarySessionId && nextId === state.primarySessionId) {
        return state;
      }
      return {
        ...state,
        splitSessionId: nextId,
        activePane: "secondary",
      };
    }
    case "close": {
      if (!state.splitSessionId && state.activePane === "primary") return state;
      return {
        ...state,
        splitSessionId: null,
        activePane: "primary",
      };
    }
    case "swap": {
      if (
        !state.primarySessionId ||
        !state.splitSessionId ||
        state.primarySessionId === state.splitSessionId
      ) {
        return state;
      }
      return {
        primarySessionId: state.splitSessionId,
        splitSessionId: state.primarySessionId,
        activePane: state.activePane === "primary" ? "secondary" : "primary",
      };
    }
    case "promote": {
      if (!state.splitSessionId) return state;
      return {
        primarySessionId: state.splitSessionId,
        splitSessionId: null,
        activePane: "primary",
      };
    }
    case "focus": {
      if (action.pane === "secondary" && !state.splitSessionId) {
        return state.activePane === "primary" ? state : { ...state, activePane: "primary" };
      }
      if (state.activePane === action.pane) return state;
      return { ...state, activePane: action.pane };
    }
    case "sync_primary": {
      const nextPrimary = action.primarySessionId?.trim() || null;
      if (!nextPrimary) {
        return {
          primarySessionId: null,
          splitSessionId: null,
          activePane: "primary",
        };
      }
      if (state.splitSessionId && state.splitSessionId === nextPrimary) {
        return {
          primarySessionId: nextPrimary,
          splitSessionId: null,
          activePane: "primary",
        };
      }
      if (state.primarySessionId === nextPrimary) return state;
      return {
        ...state,
        primarySessionId: nextPrimary,
      };
    }
  }
}

export function clampSplitPanelRatio(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULT_SPLIT_PANEL_RATIO;
  return Math.max(MIN_SPLIT_PANEL_RATIO, Math.min(MAX_SPLIT_PANEL_RATIO, Math.round(pct)));
}

export function readSavedSplitPanelRatio(): number {
  if (typeof localStorage === "undefined") return DEFAULT_SPLIT_PANEL_RATIO;
  try {
    const raw = localStorage.getItem(SPLIT_PANEL_RATIO_STORAGE_KEY);
    if (!raw) return DEFAULT_SPLIT_PANEL_RATIO;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SPLIT_PANEL_RATIO;
    return clampSplitPanelRatio(parsed);
  } catch {
    return DEFAULT_SPLIT_PANEL_RATIO;
  }
}

export function saveSplitPanelRatio(pct: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SPLIT_PANEL_RATIO_STORAGE_KEY, String(clampSplitPanelRatio(pct)));
  } catch {
    // Ignore restricted storage environments
  }
}

export function readSavedSplitSessionId(): string | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(SPLIT_SESSION_ID_STORAGE_KEY)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function saveSplitSessionId(sessionId: string | null): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const clean = sessionId?.trim() || "";
    if (clean) {
      sessionStorage.setItem(SPLIT_SESSION_ID_STORAGE_KEY, clean);
    } else {
      sessionStorage.removeItem(SPLIT_SESSION_ID_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage environments
  }
}

export function dispatchOpenSplitSession(sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed || typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ sessionId: string }>(OPEN_SPLIT_SESSION_EVENT, {
      detail: { sessionId: trimmed },
    }),
  );
}

export function dispatchCloseSplitSession(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CLOSE_SPLIT_SESSION_EVENT));
}

export interface PopoutRouteWindowResult {
  ok: boolean;
  mode: "tauri" | "web" | "unavailable";
}

/**
 * Opens a cockpit hash route in an independent native Tauri window (`open_route_window`)
 * via the shared guarded bridge when running inside Tauri Desktop, or falls back to
 * `window.open(...)` in Web mode. Rejects unsafe/non-SPA routes before opening any window.
 */
export async function triggerPopoutRouteWindow(
  hashRoute: string,
  title?: string,
): Promise<PopoutRouteWindowResult> {
  if (typeof window === "undefined") {
    return { ok: false, mode: "unavailable" };
  }
  const trimmedRoute = hashRoute.trim();
  const normalizedHash = trimmedRoute.startsWith("#")
    ? trimmedRoute
    : `#${trimmedRoute.startsWith("/") ? "" : "/"}${trimmedRoute}`;
  if (!isValidPopoutHashRoute(normalizedHash)) {
    return { ok: false, mode: "unavailable" };
  }
  const cleanTitle = title?.trim() || undefined;

  const tauriRes = await invokeOpenRouteWindow(normalizedHash, cleanTitle);
  if (tauriRes.ok) {
    return { ok: true, mode: "tauri" };
  }

  if (typeof window.open === "function") {
    const targetUrl = `${window.location.origin}${window.location.pathname}${normalizedHash}`;
    const opened = window.open(
      targetUrl,
      "_blank",
      "noopener,noreferrer,width=1280,height=840",
    );
    return { ok: opened !== null, mode: "web" };
  }

  return { ok: false, mode: "unavailable" };
}

export function useCockpitNavigation(params: {
  setSidebarHidden: Dispatch<SetStateAction<boolean>>;
  setMobileDrawerOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const { setSidebarHidden, setMobileDrawerOpen } = params;
  const confirm = useConfirm();

  const initialHashRouteRef = useRef<MainRoute | null | undefined>(undefined);
  if (initialHashRouteRef.current === undefined) {
    initialHashRouteRef.current =
      typeof window !== "undefined" ? hashToRoute(window.location.hash) : null;
  }

  const [route, setRoute] = useState<MainRoute>(
    () => initialHashRouteRef.current ?? { kind: "inbox" },
  );
  const [lastBotSubTab, setLastBotSubTab] = useState<BotHubSubTab>(() =>
    initialHashRouteRef.current?.kind === "bot" && initialHashRouteRef.current.subTab
      ? initialHashRouteRef.current.subTab
      : "chats",
  );
  const [highlightTurnIndex, setHighlightTurnIndex] = useState<number | null>(null);
  const [clickedSessionSection, setClickedSessionSection] = useState<{
    sessionId: string;
    section: SidebarSection;
  } | null>(null);

  // Right Inspector drawer state (persisted across reloads via non-secret UI prefs)
  const savedInspectorOpenPref = readSavedInspectorOpen();
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() =>
    Boolean(
      savedInspectorOpenPref &&
        initialHashRouteRef.current?.kind === "session" &&
        (typeof window === "undefined" || window.innerWidth >= 900),
    ),
  );
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => readSavedInspectorTab());
  const prevPersistedInspectorTabRef = useRef<InspectorTab>(inspectorTab);
  useEffect(() => {
    if (prevPersistedInspectorTabRef.current !== inspectorTab) {
      prevPersistedInspectorTabRef.current = inspectorTab;
      saveInspectorTab(inspectorTab);
    }
  }, [inspectorTab]);
  const [inspectorDiffRange, setInspectorDiffRange] = useState<{
    fromRef?: string;
    toRef?: string;
    turnIndex?: number;
  } | null>(null);
  const [inspectorWorktreePath, setInspectorWorktreePath] = useState<string | null>(null);
  const [inspectorDiffMode, setInspectorDiffMode] = useState<InspectorDiffMode | undefined>(undefined);
  const [inspectorChildSessionId, setInspectorChildSessionId] = useState<string | null>(null);
  const [inspectorFocusBotId, setInspectorFocusBotId] = useState<string | null>(null);
  const [inspectorTerminalNodeId, setInspectorTerminalNodeId] = useState<string | undefined>(undefined);
  const [inspectorTerminalName, setInspectorTerminalName] = useState<string | null>(null);
  const [inspectorFilePath, setInspectorFilePath] = useState<string | null>(null);
  const [inspectedSessionId, setInspectedSessionId] = useState<string | null>(null);
  const [splitSessionId, setSplitSessionIdState] = useState<string | null>(() =>
    readSavedSplitSessionId(),
  );

  const openSplitSession = useCallback((sessionId: string) => {
    const clean = sessionId.trim();
    if (!clean) return;
    setSplitSessionIdState(clean);
    saveSplitSessionId(clean);
  }, []);

  const closeSplitSession = useCallback(() => {
    setSplitSessionIdState(null);
    saveSplitSessionId(null);
  }, []);

  const hasInitialRoutedRef = useRef(Boolean(initialHashRouteRef.current));
  const knowledgeDirtyRef = useRef(false);
  const workstreamDirtyRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;
  const sessionInspectorOpenPrefRef = useRef(savedInspectorOpenPref);
  const inspectorOpenRef = useRef(inspectorOpen);
  inspectorOpenRef.current = inspectorOpen;
  const inspectorChildSessionIdRef = useRef(inspectorChildSessionId);
  inspectorChildSessionIdRef.current = inspectorChildSessionId;

  const hasUnsavedDrafts = useCallback(
    () => knowledgeDirtyRef.current || workstreamDirtyRef.current,
    [],
  );

  const handleKnowledgeDirtyChange = useCallback((dirty: boolean) => {
    knowledgeDirtyRef.current = dirty;
  }, []);

  const handleWorkstreamDirtyChange = useCallback((dirty: boolean) => {
    workstreamDirtyRef.current = dirty;
  }, []);

  const confirmLeaveUnsavedDrafts = useCallback(
    async (next?: MainRoute): Promise<boolean> => {
      const cur = routeRef.current;
      const isSameKnowledgeContext =
        next !== undefined &&
        ((cur.kind === "bot" &&
          next.kind === "bot" &&
          cur.botId === next.botId &&
          (next.subTab ?? cur.subTab) === cur.subTab) ||
          (cur.kind === "settings" && next.kind === "settings"));
      const isSameWorkstreamContext =
        next !== undefined &&
        cur.kind === "workstream" &&
        next.kind === "workstream" &&
        cur.workstreamId === next.workstreamId;

      const blockedByKnowledge = knowledgeDirtyRef.current && !isSameKnowledgeContext;
      const blockedByWorkstream = workstreamDirtyRef.current && !isSameWorkstreamContext;
      if (!blockedByKnowledge && !blockedByWorkstream) return true;

      const title =
        blockedByKnowledge && blockedByWorkstream
          ? "放弃当前未保存的编辑？"
          : blockedByWorkstream
            ? "放弃未保存的事项契约 / 文档修改？"
            : "放弃未保存的知识库或配置修改？";
      const description = blockedByWorkstream
        ? "当前事项的共享契约或按需文档仍有未提交的编辑，离开页面或切换事项后这些修改将被清空。"
        : "编辑器中仍有未提交的编辑，切换页面或切换 Bot 后这些修改将被清空。";
      const ok = await confirm({
        title,
        description,
        confirmLabel: "放弃修改并切换",
        cancelLabel: "留在当前页",
        variant: "danger",
      });
      if (!ok) return false;
      if (blockedByKnowledge) knowledgeDirtyRef.current = false;
      if (blockedByWorkstream) workstreamDirtyRef.current = false;
      return true;
    },
    [confirm],
  );

  const navigateGuarded = useCallback(
    async (
      next: MainRoute,
      opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
    ): Promise<boolean> => {
      const ok = await confirmLeaveUnsavedDrafts(next);
      if (!ok) return false;
      if (opts && "highlightTurnIndex" in opts) {
        setHighlightTurnIndex(opts.highlightTurnIndex ?? null);
      } else if (next.kind !== "session") {
        setHighlightTurnIndex(null);
      }
      if (next.kind === "session") {
        if (opts && "sidebarSection" in opts) {
          setClickedSessionSection(
            opts.sidebarSection
              ? { sessionId: next.sessionId, section: opts.sidebarSection }
              : null,
          );
        } else {
          setClickedSessionSection((prev) =>
            prev?.sessionId === next.sessionId ? prev : null,
          );
        }
      } else {
        setClickedSessionSection(null);
      }
      setRoute(next);
      setMobileDrawerOpen(false);
      return true;
    },
    [confirmLeaveUnsavedDrafts, setMobileDrawerOpen],
  );

  const navigateGuardedRef = useRef(navigateGuarded);
  navigateGuardedRef.current = navigateGuarded;

  const navigateAndCloseDrawer = useCallback(
    (next: MainRoute, opts?: { sidebarSection?: SidebarSection | null }) => {
      void navigateGuarded(next, opts);
    },
    [navigateGuarded],
  );

  // Listen to browser Back/Forward hashchange and route through navigateGuarded (PR-C-1)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const parsed = hashToRoute(window.location.hash);
      if (!parsed) return;
      if (routesEqual(parsed, routeRef.current)) return;
      void navigateGuardedRef.current(parsed).then((ok) => {
        if (!ok) {
          const restoreHash = routeToHash(routeRef.current);
          if (window.location.hash !== restoreHash) {
            try {
              window.history.replaceState(null, "", restoreHash);
            } catch {
              window.location.hash = restoreHash;
            }
          }
        }
      });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const openInspectorPanel = useCallback(() => {
    if (routeRef.current.kind === "session") {
      sessionInspectorOpenPrefRef.current = true;
      saveInspectorOpen(true);
    }
    if (typeof window !== "undefined" && window.innerWidth >= 900 && window.innerWidth < 1320) {
      setSidebarHidden(true);
    }
    setInspectorOpen(true);
  }, [setSidebarHidden]);

  const closeInspectorPanel = useCallback(() => {
    if (routeRef.current.kind === "session") {
      sessionInspectorOpenPrefRef.current = false;
      saveInspectorOpen(false);
    }
    setInspectorOpen(false);
    setInspectorMaximized(false);
  }, []);

  const openInspector = useCallback(
    (tab: InspectorTab, ctx?: InspectorOpenContext) => {
      setInspectorTab(tab);
      if (ctx?.fromRef || ctx?.toRef) {
        setInspectorDiffRange({ fromRef: ctx.fromRef, toRef: ctx.toRef, turnIndex: ctx.turnIndex });
      }
      if (ctx?.worktreePath !== undefined) {
        setInspectorWorktreePath(ctx.worktreePath);
      }
      if (ctx?.diffMode !== undefined) {
        setInspectorDiffMode(ctx.diffMode);
      }
      if (ctx?.childSessionId) {
        setInspectorChildSessionId(ctx.childSessionId);
      }
      if (ctx?.focusBotId !== undefined) {
        setInspectorFocusBotId(ctx.focusBotId ?? null);
      }
      if (ctx?.nodeId) {
        setInspectorTerminalNodeId(ctx.nodeId);
      }
      if (ctx?.terminalName !== undefined) {
        setInspectorTerminalName(ctx.terminalName || null);
      }
      if (ctx?.filePath !== undefined) {
        setInspectorFilePath(ctx.filePath);
      }
      if (ctx?.sessionId !== undefined) {
        setInspectedSessionId(ctx.sessionId || null);
      }
      openInspectorPanel();
    },
    [openInspectorPanel],
  );

  const handleOpenInspectorFile = useCallback(
    (filePath: string, sessionId?: string) => {
      setInspectorFilePath(filePath);
      setInspectorTab("files");
      if (sessionId !== undefined) {
        setInspectedSessionId(sessionId || null);
      }
      openInspectorPanel();
    },
    [openInspectorPanel],
  );

  const handleClearInitialFilePath = useCallback(() => {
    setInspectorFilePath(null);
  }, []);

  const handleClearInitialTerminalName = useCallback(() => {
    setInspectorTerminalName(null);
  }, []);

  const handleClearInitialFocusBotId = useCallback(() => {
    setInspectorFocusBotId(null);
  }, []);

  return {
    route,
    setRoute,
    routeRef,
    lastBotSubTab,
    setLastBotSubTab,
    highlightTurnIndex,
    setHighlightTurnIndex,
    clickedSessionSection,
    setClickedSessionSection,
    hasInitialRoutedRef,
    knowledgeDirtyRef,
    workstreamDirtyRef,
    hasUnsavedDrafts,
    handleKnowledgeDirtyChange,
    handleWorkstreamDirtyChange,
    confirmLeaveUnsavedDrafts,
    navigateGuarded,
    navigateGuardedRef,
    navigateAndCloseDrawer,
    inspectorOpen,
    setInspectorOpen,
    inspectorMaximized,
    setInspectorMaximized,
    inspectorTab,
    setInspectorTab,
    inspectorDiffRange,
    setInspectorDiffRange,
    inspectorWorktreePath,
    setInspectorWorktreePath,
    inspectorDiffMode,
    setInspectorDiffMode,
    inspectorChildSessionId,
    setInspectorChildSessionId,
    inspectorFocusBotId,
    setInspectorFocusBotId,
    inspectorTerminalNodeId,
    setInspectorTerminalNodeId,
    inspectorTerminalName,
    setInspectorTerminalName,
    inspectorFilePath,
    setInspectorFilePath,
    inspectedSessionId,
    setInspectedSessionId,
    splitSessionId,
    openSplitSession,
    closeSplitSession,
    sessionInspectorOpenPrefRef,
    inspectorOpenRef,
    inspectorChildSessionIdRef,
    openInspectorPanel,
    closeInspectorPanel,
    openInspector,
    handleOpenInspectorFile,
    handleClearInitialFilePath,
    handleClearInitialTerminalName,
    handleClearInitialFocusBotId,
  };
}
