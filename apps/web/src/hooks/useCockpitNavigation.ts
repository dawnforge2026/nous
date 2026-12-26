import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  hashToRoute,
  routesEqual,
  routeToHash,
  type MainRoute,
  type SidebarSection,
} from "../lib/app-routing.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorTab } from "../components/RightInspector.js";
import type { BotHubSubTab } from "../views/BotHubView.js";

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

  // Right Inspector drawer state
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("info");
  const [inspectorDiffRange, setInspectorDiffRange] = useState<{
    fromRef?: string;
    toRef?: string;
    turnIndex?: number;
  } | null>(null);
  const [inspectorWorktreePath, setInspectorWorktreePath] = useState<string | null>(null);
  const [inspectorDiffMode, setInspectorDiffMode] = useState<
    "working_tree" | "staged" | "vs_base" | "checkpoint" | undefined
  >(undefined);
  const [inspectorChildSessionId, setInspectorChildSessionId] = useState<string | null>(null);
  const [inspectorFocusBotId, setInspectorFocusBotId] = useState<string | null>(null);
  const [inspectorTerminalNodeId, setInspectorTerminalNodeId] = useState<string | undefined>(undefined);
  const [inspectorTerminalName, setInspectorTerminalName] = useState<string | null>(null);
  const [inspectorFilePath, setInspectorFilePath] = useState<string | null>(null);

  const hasInitialRoutedRef = useRef(Boolean(initialHashRouteRef.current));
  const knowledgeDirtyRef = useRef(false);
  const workstreamDirtyRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;
  const sessionInspectorOpenPrefRef = useRef(false);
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
    }
    if (typeof window !== "undefined" && window.innerWidth >= 900 && window.innerWidth < 1320) {
      setSidebarHidden(true);
    }
    setInspectorOpen(true);
  }, [setSidebarHidden]);

  const closeInspectorPanel = useCallback(() => {
    if (routeRef.current.kind === "session") {
      sessionInspectorOpenPrefRef.current = false;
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
      openInspectorPanel();
    },
    [openInspectorPanel],
  );

  const handleOpenInspectorFile = useCallback(
    (filePath: string) => {
      setInspectorFilePath(filePath);
      setInspectorTab("files");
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
