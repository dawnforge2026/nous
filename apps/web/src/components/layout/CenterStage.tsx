import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LiveStreamRateSnapshot } from "../../lib/stream-rate.js";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Menu, Moon, RefreshCw, Search, Sun, WifiOff } from "lucide-react";
import {
  CLOSE_SPLIT_SESSION_EVENT,
  OPEN_SPLIT_SESSION_EVENT,
  SPLIT_VIEW_MIN_WIDTH_PX,
  readSavedSplitPanelRatio,
  readSavedSplitSessionId,
  reduceSplitSessionState,
  saveSplitPanelRatio,
  saveSplitSessionId,
  type SplitFocusPane,
} from "../../hooks/useCockpitNavigation.js";
import "../../styles/split-view-v2.css";
import {
  removeSavedHub,
  saveSavedHub,
  type BotSummary,
  type CronJobRecord,
  type DurableEventRecord,
  type InboxPayload,
  type LiveStepUsage,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionSummary,
  type SkillDraftRecord,
  type ThemePreference,
  type WorkstreamSummary,
} from "../../lib/api.js";
import {
  routesEqual,
  type LiveRolloverEvent,
  type MainRoute,
  type SidebarSection,
} from "../../lib/app-routing.js";
import type { HubTransportKind } from "../../lib/hub-endpoint-resolver.js";
import { resolveWorkstreamsNavRoute, useHubPlugins } from "../../lib/plugin-store.js";
import { dispatchOpenWorkstreamsRecipes } from "../../views/workstream/helpers.js";
import { macDragRegionProps } from "../../lib/platform.js";
import {
  isTauriDesktop,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../../lib/tauri-bridge.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { ConversationStageProps, InspectorOpenContext } from "../ConversationStage.js";
import type { InspectorTab } from "../RightInspector.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import {
  MobileBottomNav,
  MobileMoreSheet,
  MobileUnifiedHeader,
  useVirtualKeyboardOpen,
} from "./MobileNavigation.js";
import type { RaceComposerMode } from "../race/RaceBroadcastComposer.js";
import type { RaceArenaViewMode } from "../race/RaceStageBar.js";
import {
  buildRaceSessionContext,
  OPEN_RACE_ARENA_EVENT,
  useRaceRecord,
  type OpenRaceArenaDetail,
} from "../race/race-events.js";
import { OPEN_COLLAB_ROOM_EVENT } from "../../lib/collab-room-store.js";

const HubDrainRibbon = lazy(() =>
  import("../HubDrainRibbon.js").then((m) => ({ default: m.HubDrainRibbon })),
);
const UpdateBanner = lazy(() =>
  import("../UpdateBanner.js").then((m) => ({ default: m.UpdateBanner })),
);

const ConversationStage = lazy(() =>
  import("../ConversationStage.js").then((m) => ({ default: m.ConversationStage })),
);
const NeedsYouView = lazy(() =>
  import("../../views/NeedsYouView.js").then((m) => ({ default: m.NeedsYouView })),
);
const RaceBroadcastComposer = lazy(() =>
  import("../race/RaceBroadcastComposer.js").then((m) => ({ default: m.RaceBroadcastComposer })),
);
const RaceOverviewDiffView = lazy(() =>
  import("../race/RaceOverviewDiffView.js").then((m) => ({ default: m.RaceOverviewDiffView })),
);
const RaceStageBar = lazy(() =>
  import("../race/RaceStageBar.js").then((m) => ({ default: m.RaceStageBar })),
);
const SplitSessionPane = lazy(() =>
  import("./SplitSessionPane.js").then((m) => ({ default: m.SplitSessionPane })),
);

const BotHubView = lazy(() =>
  import("../../views/BotHubView.js").then((m) => ({ default: m.BotHubView })),
);
const BrowserTakeoverView = lazy(() =>
  import("../../views/BrowserTakeoverView.js").then((m) => ({ default: m.BrowserTakeoverView })),
);
const DesktopCuaView = lazy(() =>
  import("../../views/DesktopCuaView.js").then((m) => ({ default: m.DesktopCuaView })),
);
const NodesView = lazy(() =>
  import("../../views/NodesView.js").then((m) => ({ default: m.NodesView })),
);
const ObservatoryView = lazy(() =>
  import("../../views/ObservatoryView.js").then((m) => ({ default: m.ObservatoryView })),
);
const ProjectView = lazy(() =>
  import("../../views/ProjectView.js").then((m) => ({ default: m.ProjectView })),
);
const SettingsView = lazy(() =>
  import("../../views/SettingsView.js").then((m) => ({ default: m.SettingsView })),
);
const WorkstreamListView = lazy(() =>
  import("../../views/WorkstreamView.js").then((m) => ({ default: m.WorkstreamListView })),
);
const WorkstreamView = lazy(() =>
  import("../../views/WorkstreamView.js").then((m) => ({ default: m.WorkstreamView })),
);
const PluginCanvasHost = lazy(() =>
  import("../PluginCanvasHost.js").then((m) => ({ default: m.PluginCanvasHost })),
);
const CollabRoomStage = lazy(() =>
  import("../collab/CollabRoomStage.js").then((m) => ({ default: m.CollabRoomStage })),
);

function RouteViewSkeleton() {
  return (
    <div
      data-testid="route-lazy-skeleton"
      style={{
        height: "100%",
        padding: "24px 28px",
        display: "flex",
        flexDirection: "column",
        gap: 14,
        background: "var(--bg-canvas)",
      }}
    >
      <div className="nous-skeleton" style={{ height: 28, width: 220 }} />
      <div className="nous-skeleton" style={{ height: 112, width: "100%", maxWidth: 880 }} />
      <div className="nous-skeleton" style={{ height: 180, width: "100%", maxWidth: 880 }} />
    </div>
  );
}

const EMPTY_PENDING_APPROVALS: NonNullable<InboxPayload["pendingApprovals"]> = [];
const EMPTY_PENDING_TAKEOVERS: NonNullable<InboxPayload["pendingTakeovers"]> = [];
const EMPTY_PENDING_DECISIONS: NonNullable<InboxPayload["pendingDecisions"]> = [];
const EMPTY_PENDING_DRAFTS: NonNullable<InboxPayload["pendingDrafts"]> = [];

export interface CenterStageProps {
  hubUrl: string;
  activeProfile: string;
  hubTransport?: HubTransportKind | null;
  reprobingLan?: boolean;
  canReprobeLan?: boolean;
  onReprobeLan?: () => Promise<unknown> | void;
  themePref: ThemePreference;
  resolvedTheme: ResolvedTheme;
  isMacOverlay: boolean;
  isMacFullscreen?: boolean;
  isMobileViewport: boolean;
  isPhoneViewport?: boolean;
  wsConnected?: boolean;
  inboxBadgeCount?: number;
  totalWorkstreamAttention?: number;
  desktopInfo: DesktopRuntimeInfo | null;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  webBundleStatus: WebBundleStatus | null;
  updateCheckTick: number;
  showWsReconnectBanner: boolean;
  onManualWsReconnect: () => void;
  route: MainRoute;
  setRoute: Dispatch<SetStateAction<MainRoute>>;
  lastBotSubTab: BotHubSubTab;
  setLastBotSubTab: Dispatch<SetStateAction<BotHubSubTab>>;
  highlightTurnIndex: number | null;
  setHighlightTurnIndex: Dispatch<SetStateAction<number | null>>;
  inspectorOpen: boolean;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  visibleSessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  nodeById: Map<string, NodeSummary>;
  activeSession: SessionSummary | null;
  activeWorkstream: WorkstreamSummary | null;
  activeBot: BotSummary | null;
  activeProject: ProjectSummary | null;
  activeLogicalLaneKey: string;
  activeRolloverSegments: SessionSummary[] | undefined;
  childSessionsForActive: SessionSummary[];
  /** Optional live maps for tests; omitted in runtime so `liveStreamStore` isolates 60fps streaming. */
  liveTextBySession?: Record<string, string>;
  liveThinkingBySession?: Record<string, string>;
  liveStepUsageBySession?: Record<string, LiveStepUsage>;
  liveStreamRateBySession?: Record<string, LiveStreamRateSnapshot>;
  liveDurableEventsBySession?: Record<string, DurableEventRecord[]>;
  liveRolloverEvent: LiveRolloverEvent | null;
  eventTick: number;
  takeoverEventTick: number;
  lastEventSessionId: string | null;
  workstreamEventTick: number;
  lastEventWorkstreamId: string | null;
  reconnectTick: number;
  cronEventTick?: number;
  knowledgeDirtyRef: MutableRefObject<boolean>;
  workstreamDirtyRef: MutableRefObject<boolean>;
  onOpenMobileDrawer: () => void;
  onOpenCmdk: () => void;
  onToggleTheme: () => void;
  onChangeThemePreference: Dispatch<SetStateAction<ThemePreference>>;
  onNavigateGuarded: (
    next: MainRoute,
    opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
  ) => Promise<boolean>;
  onNavigateAndCloseDrawer: (
    next: MainRoute,
    opts?: { sidebarSection?: SidebarSection | null },
  ) => void;
  onCreateSessionForBot: (botId: string) => Promise<void>;
  onOpenCreateBot: () => void;
  onOpenCreateWorkstream: (promoteSession?: SessionSummary | null) => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onToggleInspector?: (sessionId?: string, opts?: { defaultTab?: InspectorTab }) => void;
  onOpenInspectorFile: (filePath: string, sessionId?: string) => void;
  onOpenSessionWithTrace: (sessionId: string) => void;
  onConsumeLiveRollover: () => void;
  onSeamlessSessionRollover: (
    nextSessionId: string,
    prevSessionId: string,
    meta?: {
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
    },
  ) => void;
  onKnowledgeDirtyChange: (dirty: boolean) => void;
  onWorkstreamDirtyChange: (dirty: boolean) => void;
  onRefreshAll: () => Promise<unknown>;
  onRefreshInbox: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onRefreshWorkstreams: () => Promise<void>;
  onRefreshBots: () => Promise<void>;
  onRefreshProjects: () => Promise<void>;
  onRefreshNodes: () => void;
  onRefreshObservatory: () => Promise<void>;
  onUpdateHubUrl: (url: string) => Promise<boolean>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSetSavedHubs: Dispatch<SetStateAction<SavedHubBookmark[]>>;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onWebBundleStatusChange: Dispatch<SetStateAction<WebBundleStatus | null>>;
  /** Optional controlled secondary session ID for Dual-Pane Split View. */
  splitSessionId?: string | null;
  /** Optional controlled callback when opening a secondary split session. */
  onOpenSplitSession?: (sessionId: string) => void;
  /** Optional controlled callback when closing Split View. */
  onCloseSplitSession?: () => void;
}

export function CenterStage({
  hubUrl,
  activeProfile,
  hubTransport = null,
  reprobingLan = false,
  canReprobeLan = false,
  onReprobeLan,
  themePref,
  resolvedTheme,
  isMacOverlay,
  isMacFullscreen = false,
  isMobileViewport,
  isPhoneViewport,
  wsConnected = true,
  inboxBadgeCount,
  totalWorkstreamAttention = 0,
  desktopInfo,
  localProfiles,
  savedHubs,
  webBundleStatus,
  updateCheckTick,
  showWsReconnectBanner,
  onManualWsReconnect,
  route,
  setRoute,
  lastBotSubTab,
  setLastBotSubTab,
  highlightTurnIndex,
  setHighlightTurnIndex,
  inspectorOpen,
  nodes,
  bots,
  sessions,
  visibleSessions,
  projects,
  workstreams,
  inbox,
  overview,
  drafts,
  cronJobs,
  nodeById,
  activeSession,
  activeWorkstream,
  activeBot,
  activeProject,
  activeLogicalLaneKey,
  activeRolloverSegments,
  childSessionsForActive,
  liveTextBySession,
  liveThinkingBySession,
  liveStepUsageBySession,
  liveStreamRateBySession,
  liveDurableEventsBySession,
  liveRolloverEvent,
  eventTick,
  takeoverEventTick,
  lastEventSessionId,
  workstreamEventTick,
  lastEventWorkstreamId,
  reconnectTick,
  cronEventTick = 0,
  knowledgeDirtyRef,
  workstreamDirtyRef,
  onOpenMobileDrawer,
  onOpenCmdk,
  onToggleTheme,
  onChangeThemePreference,
  onNavigateGuarded,
  onNavigateAndCloseDrawer,
  onCreateSessionForBot,
  onOpenCreateBot,
  onOpenCreateWorkstream,
  onOpenInspector,
  onToggleInspector,
  onOpenInspectorFile,
  onOpenSessionWithTrace,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onKnowledgeDirtyChange,
  onWorkstreamDirtyChange,
  onRefreshAll,
  onRefreshInbox,
  onRefreshSessions,
  onRefreshWorkstreams,
  onRefreshBots,
  onRefreshProjects,
  onRefreshNodes,
  onRefreshObservatory,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onConnectSavedHub,
  onSetSavedHubs,
  onDisconnect,
  onCheckUpdates,
  onWebBundleStatusChange,
  splitSessionId: controlledSplitSessionId,
  onOpenSplitSession,
  onCloseSplitSession,
}: CenterStageProps) {
  const centerTopBarLeftInset = 0;
  const pluginStore = useHubPlugins(hubUrl);
  const activePluginSurfaceTitle = useMemo(() => {
    if (route.kind !== "plugin") return null;
    const p = pluginStore.plugins.find((item) => item.id === route.pluginId);
    const s = p?.surfaces.find((item) => item.id === route.surfaceId);
    return s?.title ?? p?.name ?? route.surfaceId;
  }, [pluginStore.plugins, route]);
  const effectiveIsPhoneViewport =
    isPhoneViewport ??
    (isMobileViewport && (typeof window === "undefined" || window.innerWidth <= 768));
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const mobileKeyboardOpen = useVirtualKeyboardOpen(effectiveIsPhoneViewport);
  const effectiveInboxBadgeCount =
    inboxBadgeCount ??
    (inbox?.pendingApprovals?.length ?? 0) +
      (inbox?.pendingTakeovers?.length ?? 0) +
      (inbox?.pendingDecisions?.length ?? 0);

  useEffect(() => {
    if (!effectiveIsPhoneViewport && mobileMoreOpen) {
      setMobileMoreOpen(false);
    }
  }, [effectiveIsPhoneViewport, mobileMoreOpen]);

  // Dual-Pane Split Conversation View state (supports both controlled props and self-contained event mode)
  const isSplitControlled = controlledSplitSessionId !== undefined;
  const [internalSplitSessionId, setInternalSplitSessionId] = useState<string | null>(() =>
    readSavedSplitSessionId(),
  );
  const [activeSplitPane, setActiveSplitPane] = useState<SplitFocusPane>("primary");
  const [splitRatioPct, setSplitRatioPct] = useState<number>(() => readSavedSplitPanelRatio());
  const [viewportAllowsSplit, setViewportAllowsSplit] = useState<boolean>(() => {
    if (typeof window === "undefined") return !isMobileViewport;
    return window.innerWidth >= SPLIT_VIEW_MIN_WIDTH_PX;
  });

  const rawSplitSessionId = isSplitControlled
    ? (controlledSplitSessionId ?? null)
    : internalSplitSessionId;

  const primarySessionId = route.kind === "session" ? (activeSession?.id ?? null) : null;
  const activeRaceId = route.kind === "session" ? (activeSession?.raceId ?? null) : null;
  const { race: activeRace, refresh: refreshActiveRace } = useRaceRecord(hubUrl, activeRaceId);
  const [raceViewMode, setRaceViewMode] = useState<RaceArenaViewMode>("live");
  const [raceComposerMode, setRaceComposerMode] = useState<RaceComposerMode>("broadcast");

  useEffect(() => {
    if (!activeRaceId) {
      setRaceViewMode("live");
      setRaceComposerMode("broadcast");
    }
  }, [activeRaceId]);

  const primaryRaceContext = useMemo(
    () => buildRaceSessionContext(activeRace, activeSession?.id),
    [activeRace, activeSession?.id],
  );
  const splitRaceContext = useMemo(
    () => buildRaceSessionContext(activeRace, rawSplitSessionId),
    [activeRace, rawSplitSessionId],
  );
  const hidePaneComposers = Boolean(activeRace && raceViewMode === "live" && raceComposerMode === "broadcast");

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<OpenRaceArenaDetail>).detail;
      if (!detail) return;
      if (detail.viewMode === "live" || detail.viewMode === "overview") {
        setRaceViewMode(detail.viewMode);
      }
      if (detail.primarySessionId) {
        void onNavigateGuarded({ kind: "session", sessionId: detail.primarySessionId });
      }
      if (detail.splitSessionId && detail.splitSessionId !== detail.primarySessionId) {
        saveSplitSessionId(detail.splitSessionId);
        if (isSplitControlled) {
          onOpenSplitSession?.(detail.splitSessionId);
        } else {
          setInternalSplitSessionId(detail.splitSessionId);
        }
      }
    };
    window.addEventListener(OPEN_RACE_ARENA_EVENT, handler);
    return () => window.removeEventListener(OPEN_RACE_ARENA_EVENT, handler);
  }, [isSplitControlled, onNavigateGuarded, onOpenSplitSession]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onOpenRoom = (evt: Event) => {
      const roomId = (evt as CustomEvent<{ roomId?: string }>).detail?.roomId?.trim();
      if (!roomId) return;
      void onNavigateGuarded({ kind: "room", roomId }, { highlightTurnIndex: null });
    };
    window.addEventListener(OPEN_COLLAB_ROOM_EVENT, onOpenRoom);
    return () => window.removeEventListener(OPEN_COLLAB_ROOM_EVENT, onOpenRoom);
  }, [onNavigateGuarded]);
  const pendingSwapRef = useRef<{ expectedPrimaryId: string; nextSplitId: string } | null>(null);
  const primarySessionIdRef = useRef<string | null>(primarySessionId);
  primarySessionIdRef.current = primarySessionId;
  const splitSessionIdRef = useRef<string | null>(rawSplitSessionId);
  splitSessionIdRef.current = rawSplitSessionId;
  const activeSplitPaneRef = useRef<SplitFocusPane>(activeSplitPane);
  activeSplitPaneRef.current = activeSplitPane;

  const applySplitSessionId = useCallback(
    (nextId: string | null) => {
      saveSplitSessionId(nextId);
      if (isSplitControlled) {
        if (nextId) {
          onOpenSplitSession?.(nextId);
        } else {
          onCloseSplitSession?.();
        }
      } else {
        setInternalSplitSessionId(nextId);
      }
    },
    [isSplitControlled, onOpenSplitSession, onCloseSplitSession],
  );

  // Track viewport width >= 980px so split pane auto-hides gracefully on narrow/mobile viewports
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const syncViewport = () => {
      setViewportAllowsSplit(window.innerWidth >= SPLIT_VIEW_MIN_WIDTH_PX);
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  // Sync primary session changes & enforce self-split guard (without racing Swap)
  useEffect(() => {
    if (
      pendingSwapRef.current &&
      primarySessionId &&
      primarySessionId === pendingSwapRef.current.expectedPrimaryId
    ) {
      const { nextSplitId } = pendingSwapRef.current;
      pendingSwapRef.current = null;
      applySplitSessionId(nextSplitId);
      return;
    }
    const nextState = reduceSplitSessionState(
      {
        primarySessionId: primarySessionIdRef.current,
        splitSessionId: splitSessionIdRef.current,
        activePane: activeSplitPaneRef.current,
      },
      { type: "sync_primary", primarySessionId },
    );
    if (nextState.splitSessionId !== splitSessionIdRef.current) {
      applySplitSessionId(nextState.splitSessionId);
    }
    if (nextState.activePane !== activeSplitPaneRef.current) {
      setActiveSplitPane(nextState.activePane);
    }
  }, [primarySessionId, applySplitSessionId]);

  const handleOpenSplit = useCallback(
    (targetSessionId: string) => {
      const nextState = reduceSplitSessionState(
        {
          primarySessionId: primarySessionIdRef.current,
          splitSessionId: splitSessionIdRef.current,
          activePane: activeSplitPaneRef.current,
        },
        { type: "open", sessionId: targetSessionId },
      );
      if (nextState.splitSessionId && nextState.splitSessionId !== splitSessionIdRef.current) {
        applySplitSessionId(nextState.splitSessionId);
      }
      setActiveSplitPane(nextState.activePane);
    },
    [applySplitSessionId],
  );

  const handleCloseSplit = useCallback(() => {
    pendingSwapRef.current = null;
    const nextState = reduceSplitSessionState(
      {
        primarySessionId: primarySessionIdRef.current,
        splitSessionId: splitSessionIdRef.current,
        activePane: activeSplitPaneRef.current,
      },
      { type: "close" },
    );
    if (nextState.splitSessionId !== splitSessionIdRef.current) {
      applySplitSessionId(null);
    }
    setActiveSplitPane(nextState.activePane);
  }, [applySplitSessionId]);

  // Listen for lightweight window custom events so sidebar / cards work without touching App.tsx
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onOpenEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ sessionId?: string }>).detail;
      const sid = detail?.sessionId?.trim();
      if (!sid) return;
      handleOpenSplit(sid);
    };
    const onCloseEvent = () => {
      handleCloseSplit();
    };
    window.addEventListener(OPEN_SPLIT_SESSION_EVENT, onOpenEvent);
    window.addEventListener(CLOSE_SPLIT_SESSION_EVENT, onCloseEvent);
    return () => {
      window.removeEventListener(OPEN_SPLIT_SESSION_EVENT, onOpenEvent);
      window.removeEventListener(CLOSE_SPLIT_SESSION_EVENT, onCloseEvent);
    };
  }, [handleOpenSplit, handleCloseSplit]);

  const splitSession = useMemo(() => {
    if (!rawSplitSessionId || !primarySessionId || rawSplitSessionId === primarySessionId) {
      return null;
    }
    return sessions.find((s) => s.id === rawSplitSessionId) ?? null;
  }, [rawSplitSessionId, primarySessionId, sessions]);

  // Clear stale split ID if the secondary session was deleted from the session list
  useEffect(() => {
    if (rawSplitSessionId && primarySessionId && rawSplitSessionId !== primarySessionId && !splitSession) {
      applySplitSessionId(null);
      setActiveSplitPane("primary");
    }
  }, [rawSplitSessionId, primarySessionId, splitSession, applySplitSessionId]);

  const isSplitActive = Boolean(
    route.kind === "session" &&
      activeSession &&
      splitSession &&
      !isMobileViewport &&
      viewportAllowsSplit,
  );
  const isSplitActiveRef = useRef(isSplitActive);
  isSplitActiveRef.current = isSplitActive;

  // Shift+Escape closes split view cleanly without clobbering Inspector or Radix Escape handlers
  useEffect(() => {
    if (!isSplitActive || typeof window === "undefined") return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        handleCloseSplit();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isSplitActive, handleCloseSplit]);

  const handleSwapSplitPanes = useCallback(() => {
    if (!activeSession || !splitSession || activeSession.id === splitSession.id) return;
    const nextState = reduceSplitSessionState(
      {
        primarySessionId: activeSession.id,
        splitSessionId: splitSession.id,
        activePane: activeSplitPaneRef.current,
      },
      { type: "swap" },
    );
    if (!nextState.primarySessionId || !nextState.splitSessionId) return;
    const targetPrimaryId = nextState.primarySessionId;
    const targetSplitId = nextState.splitSessionId;
    pendingSwapRef.current = { expectedPrimaryId: targetPrimaryId, nextSplitId: targetSplitId };
    setActiveSplitPane(nextState.activePane);
    void onNavigateGuarded({ kind: "session", sessionId: targetPrimaryId }, { highlightTurnIndex: null }).then(
      (ok) => {
        if (ok) {
          if (pendingSwapRef.current?.expectedPrimaryId === targetPrimaryId) {
            pendingSwapRef.current = null;
            applySplitSessionId(targetSplitId);
          }
        } else {
          pendingSwapRef.current = null;
        }
      },
    );
  }, [activeSession, splitSession, onNavigateGuarded, applySplitSessionId]);

  const handlePromoteSplitToPrimary = useCallback(() => {
    if (!splitSession) return;
    const nextState = reduceSplitSessionState(
      {
        primarySessionId: primarySessionIdRef.current,
        splitSessionId: splitSession.id,
        activePane: activeSplitPaneRef.current,
      },
      { type: "promote" },
    );
    if (!nextState.primarySessionId) return;
    const promotedId = nextState.primarySessionId;
    pendingSwapRef.current = null;
    void onNavigateGuarded({ kind: "session", sessionId: promotedId }, { highlightTurnIndex: null }).then(
      (ok) => {
        if (ok) {
          applySplitSessionId(null);
          setActiveSplitPane("primary");
        }
      },
    );
  }, [splitSession, onNavigateGuarded, applySplitSessionId]);

  const handleChangeSplitSession = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      if (primarySessionIdRef.current && targetSessionId === primarySessionIdRef.current) {
        setActiveSplitPane("primary");
        return;
      }
      handleOpenSplit(targetSessionId);
    },
    [handleOpenSplit],
  );

  // Stable ref-backed callbacks for ConversationStage so unrelated session streaming / WS deltas
  // never force React.memo(ConversationStage) to re-render an idle conversation.
  const latestStageHandlersRef = useRef({
    setHighlightTurnIndex,
    onNavigateGuarded,
    setLastBotSubTab,
    onOpenCreateWorkstream,
    onNavigateAndCloseDrawer,
    onRefreshSessions,
    onRefreshWorkstreams,
    onRefreshInbox,
    onCreateSessionForBot,
    onOpenInspector,
    onToggleInspector,
    onOpenInspectorFile,
    onConsumeLiveRollover,
  });
  latestStageHandlersRef.current = {
    setHighlightTurnIndex,
    onNavigateGuarded,
    setLastBotSubTab,
    onOpenCreateWorkstream,
    onNavigateAndCloseDrawer,
    onRefreshSessions,
    onRefreshWorkstreams,
    onRefreshInbox,
    onCreateSessionForBot,
    onOpenInspector,
    onToggleInspector,
    onOpenInspectorFile,
    onConsumeLiveRollover,
  };

  const handleStageClearHighlightTurn = useCallback(
    () => latestStageHandlersRef.current.setHighlightTurnIndex(null),
    [],
  );
  const handleStageOpenBot = useCallback((bid: string, subTab?: BotHubSubTab) => {
    const targetTab = subTab ?? "chats";
    void latestStageHandlersRef.current
      .onNavigateGuarded({ kind: "bot", botId: bid, subTab: targetTab })
      .then((ok) => {
        if (ok) latestStageHandlersRef.current.setLastBotSubTab(targetTab);
      });
  }, []);
  const handleStageOpenSession = useCallback((sid: string) => {
    void latestStageHandlersRef.current.onNavigateGuarded(
      { kind: "session", sessionId: sid },
      { highlightTurnIndex: null },
    );
  }, []);
  const handleStageOpenWorkstream = useCallback((wid: string) => {
    void latestStageHandlersRef.current.onNavigateGuarded(
      { kind: "workstream", workstreamId: wid },
      { highlightTurnIndex: null },
    );
  }, []);
  const handleStagePromoteToWorkstream = useCallback((sess: SessionSummary) => {
    latestStageHandlersRef.current.onOpenCreateWorkstream(sess);
  }, []);
  const handleStageOpenBrowserTakeover = useCallback(
    (params: Parameters<NonNullable<ConversationStageProps["onOpenBrowserTakeover"]>>[0]) =>
      latestStageHandlersRef.current.onNavigateAndCloseDrawer({ kind: "browser", ...params }),
    [],
  );
  const handleStageRefresh = useCallback(() => {
    void latestStageHandlersRef.current.onRefreshSessions();
    void latestStageHandlersRef.current.onRefreshWorkstreams();
    void latestStageHandlersRef.current.onRefreshInbox();
  }, []);
  const handleStageCreateNewSessionForBot = useCallback((bid: string) => {
    void latestStageHandlersRef.current.onCreateSessionForBot(bid);
  }, []);
  const handleStageOpenInspector = useCallback(
    (tab: InspectorTab, ctx?: InspectorOpenContext) =>
      latestStageHandlersRef.current.onOpenInspector(tab, {
        ...ctx,
        sessionId: ctx?.sessionId ?? primarySessionIdRef.current ?? undefined,
      }),
    [],
  );
  const handleStageToggleInspector = useCallback(() => {
    latestStageHandlersRef.current.onToggleInspector?.(
      primarySessionIdRef.current ?? undefined,
      { defaultTab: "info" },
    );
  }, []);
  const handleSplitToggleInspector = useCallback((sessionId?: string) => {
    latestStageHandlersRef.current.onToggleInspector?.(sessionId, { defaultTab: "info" });
  }, []);
  const handleStageOpenFile = useCallback(
    (filePath: string) =>
      latestStageHandlersRef.current.onOpenInspectorFile(
        filePath,
        primarySessionIdRef.current ?? undefined,
      ),
    [],
  );
  const handleSplitOpenInspector = useCallback(
    (tab: InspectorTab, ctx?: InspectorOpenContext) =>
      latestStageHandlersRef.current.onOpenInspector(tab, ctx),
    [],
  );
  const handleSplitOpenFile = useCallback(
    (filePath: string, sessionId?: string) =>
      latestStageHandlersRef.current.onOpenInspectorFile(filePath, sessionId),
    [],
  );
  const handleFocusSecondaryPane = useCallback(() => {
    setActiveSplitPane("secondary");
  }, []);
  const handleStageConsumeLiveRollover = useCallback(
    () => latestStageHandlersRef.current.onConsumeLiveRollover(),
    [],
  );

  const stagePendingApprovals = inbox?.pendingApprovals ?? EMPTY_PENDING_APPROVALS;
  const stagePendingTakeovers = inbox?.pendingTakeovers ?? EMPTY_PENDING_TAKEOVERS;
  const stagePendingDecisions = inbox?.pendingDecisions ?? EMPTY_PENDING_DECISIONS;
  const stagePendingDrafts = inbox?.pendingDrafts ?? EMPTY_PENDING_DRAFTS;

  const routeBoundaryKey =
    route.kind === "session"
      ? `session:${route.sessionId}`
      : route.kind === "room"
        ? `room:${route.roomId}`
        : route.kind === "workstream"
        ? `workstream:${route.workstreamId}`
        : route.kind === "bot"
          ? `bot:${route.botId}`
          : route.kind === "project"
            ? `project:${route.projectId}`
            : route.kind === "plugin"
              ? `plugin:${route.pluginId}:${route.surfaceId}`
              : route.kind;

  return (
    <main
      className={effectiveIsPhoneViewport ? "nous-mobile-single-header-host" : undefined}
      data-has-bottom-nav={effectiveIsPhoneViewport && !mobileKeyboardOpen ? "true" : "false"}
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        overflow: "hidden",
        background: "var(--bg-canvas)",
      }}
    >
      {/* Phone (<= 768px): Single clean 52px unified mobile header (replaces stacked 96px topbars) */}
      {effectiveIsPhoneViewport ? (
        <MobileUnifiedHeader
          route={route}
          activeSession={activeSession}
          activeWorkstream={activeWorkstream}
          activeBot={activeBot}
          activeProject={activeProject}
          activePluginSurfaceTitle={activePluginSurfaceTitle}
          resolvedTheme={resolvedTheme}
          wsConnected={wsConnected}
          inspectorOpen={inspectorOpen}
          onOpenDrawer={onOpenMobileDrawer}
          onNavigateBack={() => {
            if (route.kind === "workstream") {
              onNavigateAndCloseDrawer({ kind: "workstreams" });
            } else if (route.kind === "cua") {
              onNavigateAndCloseDrawer({ kind: "nodes" });
            } else {
              onOpenMobileDrawer();
            }
          }}
          onOpenSearch={onOpenCmdk}
          onToggleInspector={
            onToggleInspector ? handleStageToggleInspector : () => onOpenInspector("info")
          }
          onCreateWorkstream={() => onOpenCreateWorkstream(null)}
          onToggleTheme={onToggleTheme}
        />
      ) : isMobileViewport ? (
        /* Tablet (769px..899px): compact drawer header bar */
        <div
          className="nous-topbar"
          {...macDragRegionProps(isMacOverlay)}
          style={{
            background: "var(--bg-sidebar)",
            paddingLeft: isMacOverlay && !isMacFullscreen ? 78 : undefined,
          }}
        >
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onOpenMobileDrawer}
          >
            <Menu size={16} />
            <span style={{ fontWeight: 650 }}>Nous</span>
          </button>
          <div {...macDragRegionProps(isMacOverlay)} style={{ flex: 1, alignSelf: "stretch" }} />
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onOpenCmdk}
              aria-label="搜索"
            >
              <Search size={14} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onToggleTheme}
              aria-label="切换主题"
            >
              {resolvedTheme === "light" ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          </div>
        </div>
      ) : null}

      {/* UpdateBanner placed INSIDE main content column (right of sidebar / macOS traffic lights, PR-C-2) */}
      <Suspense fallback={null}>
        <UpdateBanner
          checkRequestTick={updateCheckTick}
          hubUrl={hubUrl}
          currentVersion={desktopInfo?.tauriVersion}
          updaterEndpoint={desktopInfo?.updaterEndpoint}
          leftInset={0}
        />
      </Suspense>

      {/* Global Hub Drain Mode Ribbon (amber top bar while Hub is draining for maintenance) */}
      <Suspense fallback={null}>
        <HubDrainRibbon hubUrl={hubUrl} />
      </Suspense>

      {/* Slim WS Reconnect Banner when disconnected > 3000ms (PR-A-P0-8) */}
      {showWsReconnectBanner && (
        <div
          role="status"
          style={{
            flexShrink: 0,
            padding: "5px 12px",
            background: "var(--status-warn-bg)",
            borderBottom: "1px solid var(--border-hairline)",
            color: "var(--status-warn)",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <WifiOff size={13} style={{ flexShrink: 0 }} />
            <span>连接已断开，正在重连...</span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ color: "inherit", height: 22, padding: "0 8px", fontSize: 11.5 }}
            onClick={onManualWsReconnect}
          >
            <RefreshCw size={11} />
            <span>立即重试</span>
          </button>
        </div>
      )}

      {/* Active Route View (wrapped in route-scoped ErrorBoundary so switching routes recovers cleanly) */}
      <div
        className={effectiveIsPhoneViewport ? "nous-mobile-route-body" : undefined}
        style={{ flex: 1, minHeight: 0, overflow: "hidden" }}
      >
        <ErrorBoundary
          key={routeBoundaryKey}
          scope="panel"
          title="当前视图渲染异常"
          testId="route-error-boundary-fallback"
          resetKeys={[routeBoundaryKey]}
        >
        {route.kind === "inbox" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <NeedsYouView
              hubUrl={hubUrl}
              inbox={inbox}
              bots={bots}
              botsCount={bots.length}
              nodes={nodes}
              sessions={visibleSessions}
              theme={resolvedTheme}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenWorkstream={(wid) =>
                onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
              }
              onOpenPluginSurface={(pid, sid, slot) =>
                onNavigateAndCloseDrawer({
                  kind: "plugin",
                  pluginId: pid,
                  surfaceId: sid,
                  ...(slot ? { slot } : {}),
                })
              }
              onOpenBrowserTakeover={(params) => onNavigateAndCloseDrawer({ kind: "browser", ...params })}
              onOpenNodes={() => void onNavigateGuarded({ kind: "nodes" })}
              onOpenObservatory={() => void onNavigateGuarded({ kind: "observatory" })}
              onCreateNewChat={
                bots[0] ? () => void onCreateSessionForBot(bots[0]!.id) : undefined
              }
              onCreateBot={onOpenCreateBot}
              onRefreshInbox={() => void onRefreshInbox()}
              onRefresh={() => {
                void onRefreshInbox();
                void onRefreshSessions();
              }}
            />
          </Suspense>
        )}

        {route.kind === "workstreams" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <WorkstreamListView
              hubUrl={hubUrl}
              workstreams={workstreams}
              sessions={sessions}
              bots={bots}
              pendingApprovals={inbox?.pendingApprovals}
              eventTick={eventTick}
              workstreamEventTick={workstreamEventTick}
              topBarLeftInset={centerTopBarLeftInset}
              isMacOverlay={isMacOverlay}
              onOpenWorkstream={(wid) =>
                onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
              }
              onOpenSession={(sid: string) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenPluginSurface={(pid, sid, slot) =>
                onNavigateAndCloseDrawer({
                  kind: "plugin",
                  pluginId: pid,
                  surfaceId: sid,
                  ...(slot ? { slot } : {}),
                })
              }
              onCreateWorkstream={() => onOpenCreateWorkstream(null)}
              onNavigateNeedsYou={() => onNavigateAndCloseDrawer({ kind: "inbox" })}
              onRefresh={() => {
                void onRefreshWorkstreams();
                void onRefreshSessions();
                void onRefreshInbox();
              }}
            />
          </Suspense>
        )}

        {route.kind === "workstream" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <WorkstreamView
              key={route.workstreamId}
              hubUrl={hubUrl}
              workstreamId={route.workstreamId}
              workstreamSummary={activeWorkstream}
              bots={bots}
              nodes={nodes}
              projects={projects}
              theme={resolvedTheme}
              topBarLeftInset={centerTopBarLeftInset}
              eventTick={eventTick}
              workstreamEventTick={workstreamEventTick}
              lastEventWorkstreamId={lastEventWorkstreamId}
              reconnectTick={reconnectTick}
              isMacOverlay={isMacOverlay}
              pendingApprovals={inbox?.pendingApprovals}
              onNavigateNeedsYou={() => onNavigateAndCloseDrawer({ kind: "inbox" })}
              onBackToList={() => onNavigateAndCloseDrawer({ kind: "workstreams" })}
              onDirtyChange={onWorkstreamDirtyChange}
              onOpenSession={(sid: string) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenBot={(bid: string) => {
                void onNavigateGuarded({ kind: "bot", botId: bid, subTab: "chats" }).then((ok) => {
                  if (ok) setLastBotSubTab("chats");
                });
              }}
              onOpenProject={(pid: string) => onNavigateAndCloseDrawer({ kind: "project", projectId: pid })}
              onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => onOpenInspector(tab, ctx)}
              onDeleted={() => {
                workstreamDirtyRef.current = false;
                setRoute({ kind: "workstreams" });
                void onRefreshWorkstreams();
                void onRefreshSessions();
              }}
              onRefresh={() => {
                void onRefreshWorkstreams();
                void onRefreshSessions();
                void onRefreshProjects();
              }}
            />
          </Suspense>
        )}

        {route.kind === "room" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <CollabRoomStage
              key={route.roomId}
              hubUrl={hubUrl}
              roomId={route.roomId}
              theme={resolvedTheme}
              bots={bots}
              nodeById={nodeById}
              workstreams={workstreams}
              reconnectTick={reconnectTick}
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenWorkstream={(wid) =>
                onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
              }
              onRoomArchived={() => {
                void onNavigateGuarded({ kind: "inbox" });
              }}
            />
          </Suspense>
        )}

        {route.kind === "session" && activeSession && (
          <div
            data-testid="session-stage-shell"
            style={{
              display: "flex",
              flexDirection: "column",
              height: "100%",
              width: "100%",
              minHeight: 0,
              minWidth: 0,
              overflow: "hidden",
            }}
          >
            {activeRace && (
              <Suspense fallback={null}>
                <RaceStageBar
                  hubUrl={hubUrl}
                  race={activeRace}
                  primarySessionId={activeSession.id}
                  splitSessionId={isSplitActive ? (splitSession?.id ?? null) : null}
                  viewMode={raceViewMode}
                  onChangeViewMode={setRaceViewMode}
                  onSelectPrimarySession={(sid) => {
                    if (sid !== activeSession.id) {
                      void onNavigateGuarded({ kind: "session", sessionId: sid });
                    }
                  }}
                  onSelectSplitSession={(sid) => {
                    if (sid === activeSession.id) return;
                    applySplitSessionId(sid);
                  }}
                  onRefreshRace={refreshActiveRace}
                  onRefreshSessions={onRefreshSessions}
                  topBarLeftInset={centerTopBarLeftInset}
                />
              </Suspense>
            )}

            {activeRace && raceViewMode === "overview" ? (
              <Suspense fallback={<RouteViewSkeleton />}>
                <RaceOverviewDiffView
                  hubUrl={hubUrl}
                  race={activeRace}
                  onOpenLaneLive={(sid) => {
                    setRaceViewMode("live");
                    if (sid !== activeSession.id) {
                      void onNavigateGuarded({ kind: "session", sessionId: sid });
                    }
                  }}
                  onRefreshRace={refreshActiveRace}
                  onRefreshSessions={onRefreshSessions}
                />
              </Suspense>
            ) : (
              <>
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    width: "100%",
                    overflow: "hidden",
                    display: "flex",
                  }}
                >
                  <Group
                    orientation="horizontal"
                    className="nous-split-group"
                    data-testid="center-split-group"
                    data-split-active={isSplitActive ? "true" : "false"}
                  >
                    <Panel
                      id="split-primary"
                      defaultSize={isSplitActive ? `${splitRatioPct}%` : undefined}
                      minSize="30%"
                      maxSize={isSplitActive ? "70%" : undefined}
                      onResize={(size) => {
                        if (isSplitActiveRef.current && size.asPercentage >= 28 && size.asPercentage <= 72) {
                          setSplitRatioPct(Math.round(size.asPercentage));
                          saveSplitPanelRatio(size.asPercentage);
                        }
                      }}
                    >
                      <div
                        className="nous-split-pane-shell"
                        data-testid="primary-session-pane"
                        data-pane="primary"
                        data-split-active={isSplitActive ? "true" : "false"}
                        data-pane-focused={isSplitActive && activeSplitPane === "primary" ? "true" : "false"}
                        onMouseDown={() => {
                          if (isSplitActiveRef.current) setActiveSplitPane("primary");
                        }}
                        onFocusCapture={() => {
                          if (isSplitActiveRef.current) setActiveSplitPane("primary");
                        }}
                      >
                        <Suspense fallback={<RouteViewSkeleton />}>
                          <ConversationStage
                            key={activeLogicalLaneKey}
                            hubUrl={hubUrl}
                            theme={resolvedTheme}
                            session={activeSession}
                            bot={activeBot}
                            node={nodeById.get(activeSession.nodeId) ?? null}
                            project={activeProject}
                            bots={bots}
                            nodes={nodes}
                            workstreams={workstreams}
                            childSessions={childSessionsForActive}
                            isFocusedPane={!isSplitActive || activeSplitPane === "primary"}
                            isMobileViewport={isMobileViewport}
                            liveText={liveTextBySession ? (liveTextBySession[activeSession.id] ?? "") : undefined}
                            liveThinking={liveThinkingBySession ? (liveThinkingBySession[activeSession.id] ?? "") : undefined}
                            liveDurableEvents={liveDurableEventsBySession ? liveDurableEventsBySession[activeSession.id] : undefined}
                            liveStepUsage={liveStepUsageBySession ? (liveStepUsageBySession[activeSession.id] ?? null) : undefined}
                            liveStreamRate={liveStreamRateBySession ? (liveStreamRateBySession[activeSession.id] ?? null) : undefined}
                            liveRolloverEvent={liveRolloverEvent}
                            onConsumeLiveRollover={handleStageConsumeLiveRollover}
                            eventTick={eventTick}
                            lastEventSessionId={lastEventSessionId}
                            reconnectTick={reconnectTick}
                            cronEventTick={cronEventTick}
                            highlightTurnIndex={highlightTurnIndex}
                            topBarLeftInset={centerTopBarLeftInset}
                            isMacOverlay={isMacOverlay}
                            inspectorOpen={inspectorOpen}
                            paneFocused={!isSplitActive || activeSplitPane === "primary"}
                            rolloverSegments={activeRolloverSegments}
                            pendingApprovals={stagePendingApprovals}
                            pendingTakeovers={stagePendingTakeovers}
                            pendingDecisions={stagePendingDecisions}
                            pendingDrafts={stagePendingDrafts}
                            allSessions={sessions}
                            onOpenFile={handleStageOpenFile}
                            onClearHighlightTurn={handleStageClearHighlightTurn}
                            onSeamlessSessionRollover={onSeamlessSessionRollover}
                            onOpenBot={handleStageOpenBot}
                            onOpenSession={handleStageOpenSession}
                            onOpenWorkstream={handleStageOpenWorkstream}
                            onPromoteToWorkstream={handleStagePromoteToWorkstream}
                            onOpenBrowserTakeover={handleStageOpenBrowserTakeover}
                            onRefresh={handleStageRefresh}
                            onOpenInspector={handleStageOpenInspector}
                            onToggleInspector={onToggleInspector ? handleStageToggleInspector : undefined}
                            onCreateNewSessionForBot={handleStageCreateNewSessionForBot}
                            raceContext={primaryRaceContext}
                            compactRacePane={Boolean(primaryRaceContext)}
                            hideComposer={hidePaneComposers}
                          />
                        </Suspense>
                      </div>
                    </Panel>

                    {isSplitActive && splitSession && (
                      <>
                        <Separator
                          className="nous-split-separator"
                          data-testid="split-view-separator"
                        />
                        <Panel
                          id="split-secondary"
                          defaultSize={`${100 - splitRatioPct}%`}
                          minSize="30%"
                          maxSize="70%"
                        >
                          <Suspense fallback={<RouteViewSkeleton />}>
                            <SplitSessionPane
                              hubUrl={hubUrl}
                              resolvedTheme={resolvedTheme}
                              session={splitSession}
                              focused={activeSplitPane === "secondary"}
                              inspectorOpen={inspectorOpen}
                              nodes={nodes}
                              bots={bots}
                              sessions={sessions}
                              projects={projects}
                              workstreams={workstreams}
                              inbox={inbox}
                              nodeById={nodeById}
                              liveTextBySession={liveTextBySession}
                              liveThinkingBySession={liveThinkingBySession}
                              liveStepUsageBySession={liveStepUsageBySession}
                              liveStreamRateBySession={liveStreamRateBySession}
                              liveDurableEventsBySession={liveDurableEventsBySession}
                              liveRolloverEvent={liveRolloverEvent}
                              eventTick={eventTick}
                              lastEventSessionId={lastEventSessionId}
                              reconnectTick={reconnectTick}
                              cronEventTick={cronEventTick}
                              onFocusPane={handleFocusSecondaryPane}
                              onSwapPanes={handleSwapSplitPanes}
                              onPromoteToPrimary={handlePromoteSplitToPrimary}
                              onCloseSplit={handleCloseSplit}
                              onChangeSplitSession={handleChangeSplitSession}
                              onOpenFile={handleSplitOpenFile}
                              onOpenBot={handleStageOpenBot}
                              onOpenWorkstream={handleStageOpenWorkstream}
                              onPromoteToWorkstream={handleStagePromoteToWorkstream}
                              onOpenBrowserTakeover={handleStageOpenBrowserTakeover}
                              onOpenInspector={handleSplitOpenInspector}
                              onToggleInspector={onToggleInspector ? handleSplitToggleInspector : undefined}
                              onCreateNewSessionForBot={handleStageCreateNewSessionForBot}
                              onRefresh={handleStageRefresh}
                              onConsumeLiveRollover={handleStageConsumeLiveRollover}
                              raceContext={splitRaceContext}
                              hideComposer={hidePaneComposers}
                            />
                          </Suspense>
                        </Panel>
                      </>
                    )}
                  </Group>
                </div>

                {activeRace && (
                  <Suspense fallback={null}>
                    <RaceBroadcastComposer
                      hubUrl={hubUrl}
                      race={activeRace}
                      composerMode={raceComposerMode}
                      onChangeComposerMode={setRaceComposerMode}
                      onAfterBroadcast={async () => {
                        await refreshActiveRace();
                        await onRefreshSessions();
                      }}
                    />
                  </Suspense>
                )}
              </>
            )}
          </div>
        )}

        {route.kind === "session" && !activeSession && (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--text-muted)",
            }}
          >
            <div>该会话已删除或已归档</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
        )}

        {route.kind === "bot" && activeBot && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <BotHubView
              key={activeBot.id}
              hubUrl={hubUrl}
              bot={activeBot}
              nodes={nodes}
              projects={projects}
              allBots={bots}
              sessions={sessions}
              cronJobs={cronJobs}
              theme={resolvedTheme}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              initialTab={route.subTab ?? lastBotSubTab}
              onSubTabChange={(nextTab: BotHubSubTab) => {
                setLastBotSubTab(nextTab);
                setRoute((prev) =>
                  prev.kind === "bot" ? { ...prev, subTab: nextTab } : prev,
                );
              }}
              onKnowledgeDirtyChange={onKnowledgeDirtyChange}
              onDirtyChange={onKnowledgeDirtyChange}
              onBotDeleted={() => {
                knowledgeDirtyRef.current = false;
                setRoute({ kind: "inbox" });
                void onRefreshAll();
              }}
              onOpenSession={(sid: string) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onCreateSession={onCreateSessionForBot}
              onRefresh={() => {
                void onRefreshBots();
                void onRefreshSessions();
                void onRefreshWorkstreams();
                void onRefreshObservatory();
              }}
            />
          </Suspense>
        )}

        {route.kind === "bot" && !activeBot && (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--text-muted)",
            }}
          >
            <div>未找到该 Bot</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
        )}

        {route.kind === "project" && activeProject && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <ProjectView
              key={activeProject.id}
              hubUrl={hubUrl}
              theme={resolvedTheme}
              project={activeProject}
              nodes={nodes}
              bots={bots}
              sessions={sessions}
              workstreams={workstreams}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onOpenSession={(sid: string) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => onOpenInspector(tab, ctx)}
              onProjectDeleted={() => {
                setRoute({ kind: "inbox" });
                void onRefreshProjects();
              }}
              onRefresh={() => {
                void onRefreshProjects();
                void onRefreshSessions();
              }}
            />
          </Suspense>
        )}

        {route.kind === "project" && !activeProject && (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--text-muted)",
            }}
          >
            <div>未找到该项目仓库</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
        )}

        {route.kind === "nodes" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <NodesView
              hubUrl={hubUrl}
              nodes={nodes}
              projects={projects}
              sessions={sessions}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onOpenCuaForNode={(nodeId) => onNavigateAndCloseDrawer({ kind: "cua", nodeId })}
              onOpenProject={(pid) => onNavigateAndCloseDrawer({ kind: "project", projectId: pid })}
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onRefreshNodes={onRefreshNodes}
            />
          </Suspense>
        )}

        {route.kind === "cua" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <DesktopCuaView
              hubUrl={hubUrl}
              nodes={nodes}
              initialNodeId={route.nodeId}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onSelectNode={(nodeId) =>
                setRoute((prev) =>
                  prev.kind === "cua" && prev.nodeId === nodeId ? prev : { kind: "cua", nodeId },
                )
              }
              onBackToNodes={() => onNavigateAndCloseDrawer({ kind: "nodes" })}
              onRefreshNodes={onRefreshNodes}
            />
          </Suspense>
        )}

        {route.kind === "browser" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <BrowserTakeoverView
              hubUrl={hubUrl}
              nodes={nodes}
              bots={bots}
              sessions={sessions}
              pendingTakeovers={inbox?.pendingTakeovers ?? []}
              routeParams={{
                nodeId: route.nodeId,
                profileId: route.profileId,
                leaseId: route.leaseId,
                takeoverId: route.takeoverId,
                mode: route.mode,
              }}
              takeoverEventTick={takeoverEventTick}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onUpdateRoute={(nextParams) =>
                setRoute((prev) => {
                  if (prev.kind !== "browser") return prev;
                  const next: MainRoute = { kind: "browser", ...nextParams };
                  return routesEqual(prev, next) ? prev : next;
                })
              }
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onRefreshInbox={() => void onRefreshInbox()}
              onRefreshNodes={onRefreshNodes}
              onRefreshSessions={() => void onRefreshSessions()}
            />
          </Suspense>
        )}

        {route.kind === "observatory" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <ObservatoryView
              hubUrl={hubUrl}
              overview={overview}
              drafts={drafts}
              cronJobs={cronJobs}
              bots={bots}
              sessions={sessions}
              theme={resolvedTheme}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenSessionWithTrace={onOpenSessionWithTrace}
              onRefresh={() => {
                void onRefreshObservatory();
                void onRefreshInbox();
              }}
            />
          </Suspense>
        )}

        {route.kind === "plugin" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <PluginCanvasHost
              key={`${route.pluginId}:${route.surfaceId}`}
              hubUrl={hubUrl}
              pluginId={route.pluginId}
              surfaceId={route.surfaceId}
              slot={route.slot}
              isMobileViewport={isMobileViewport}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              onOpenWorkstream={(wid) =>
                onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
              }
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onNavigateNeedsYou={() => onNavigateAndCloseDrawer({ kind: "inbox" })}
              onNavigateWorkstreamsNative={() => onNavigateAndCloseDrawer({ kind: "workstreams" })}
              onNavigateWorkstreamsRecipes={() => {
                dispatchOpenWorkstreamsRecipes();
                onNavigateAndCloseDrawer({ kind: "workstreams" });
              }}
              onNavigatePluginSurface={(pid, sid, slot) =>
                onNavigateAndCloseDrawer({
                  kind: "plugin",
                  pluginId: pid,
                  surfaceId: sid,
                  ...(slot ? { slot } : {}),
                })
              }
              onRefreshWorkstreams={onRefreshWorkstreams}
              onRefreshSessions={onRefreshSessions}
            />
          </Suspense>
        )}

        {route.kind === "settings" && (
          <Suspense fallback={<RouteViewSkeleton />}>
            <SettingsView
              hubUrl={hubUrl}
              activeProfile={activeProfile}
              hubTransport={hubTransport}
              reprobingLan={reprobingLan}
              canReprobeLan={canReprobeLan}
              onReprobeLan={onReprobeLan}
              themePreference={themePref}
              resolvedTheme={resolvedTheme}
              isDesktop={isTauriDesktop()}
              isMacOverlay={isMacOverlay}
              topBarLeftInset={centerTopBarLeftInset}
              localProfiles={localProfiles}
              savedHubs={savedHubs}
              nodes={nodes}
              bots={bots}
              onRefreshNodes={onRefreshNodes}
              onChangeThemePreference={onChangeThemePreference}
              onUpdateHubUrl={onUpdateHubUrl}
              onConnectLocalProfile={onConnectLocalProfile}
              onConnectSavedHub={onConnectSavedHub}
              onSaveHubBookmark={(name, url, extra) =>
                onSetSavedHubs(
                  saveSavedHub({
                    name,
                    hubUrl: url,
                    ...(extra?.lanUrl ? { lanUrl: extra.lanUrl } : {}),
                    ...(extra?.fallbackUrl ? { fallbackUrl: extra.fallbackUrl } : {}),
                  }),
                )
              }
              onRemoveHubBookmark={(id) => onSetSavedHubs(removeSavedHub(id))}
              onDisconnect={onDisconnect}
              onCheckUpdates={onCheckUpdates}
              onOpenSession={(sid) =>
                void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
              }
              onOpenPluginSurface={(pid, sid, slot) =>
                onNavigateAndCloseDrawer({
                  kind: "plugin",
                  pluginId: pid,
                  surfaceId: sid,
                  ...(slot ? { slot } : {}),
                })
              }
              onKnowledgeDirtyChange={onKnowledgeDirtyChange}
              webBundleStatus={webBundleStatus}
              onWebBundleStatusChange={onWebBundleStatusChange}
            />
          </Suspense>
        )}
        </ErrorBoundary>
      </div>

      {/* Phone (<= 768px) Bottom 4-Tab Thumb Navigation Bar + More Sheet */}
      {effectiveIsPhoneViewport && (
        <>
          <MobileBottomNav
            route={route}
            inboxBadgeCount={effectiveInboxBadgeCount}
            workstreamAttentionCount={totalWorkstreamAttention}
            moreSheetOpen={mobileMoreOpen}
            keyboardOpen={mobileKeyboardOpen}
            onSelectChats={() => {
              setMobileMoreOpen(false);
              if (route.kind === "session") {
                onOpenMobileDrawer();
                return;
              }
              const targetSession = activeSession ?? visibleSessions[0] ?? sessions[0] ?? null;
              if (targetSession) {
                void onNavigateGuarded(
                  { kind: "session", sessionId: targetSession.id },
                  { highlightTurnIndex: null },
                );
              } else {
                onOpenMobileDrawer();
              }
            }}
            onSelectInbox={() => {
              setMobileMoreOpen(false);
              onNavigateAndCloseDrawer({ kind: "inbox" });
            }}
            onSelectWorkstreams={() => {
              setMobileMoreOpen(false);
              onNavigateAndCloseDrawer(resolveWorkstreamsNavRoute(pluginStore.plugins));
            }}
            onToggleMore={() => setMobileMoreOpen((v) => !v)}
          />
          <MobileMoreSheet
            open={mobileMoreOpen}
            route={route}
            bots={bots}
            resolvedTheme={resolvedTheme}
            onClose={() => setMobileMoreOpen(false)}
            onNavigate={onNavigateAndCloseDrawer}
            onOpenCreateBot={onOpenCreateBot}
            onOpenDrawer={onOpenMobileDrawer}
            onToggleTheme={onToggleTheme}
          />
        </>
      )}
    </main>
  );
}
