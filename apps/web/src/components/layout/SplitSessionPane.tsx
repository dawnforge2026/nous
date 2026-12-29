import { memo, useCallback, useMemo, useRef } from "react";
import { ArrowLeftRight, ArrowUpLeft, Columns2, X } from "lucide-react";
import {
  getSessionDisplayTitle,
  type BotSummary,
  type DurableEventRecord,
  type InboxPayload,
  type LiveStepUsage,
  type NodeSummary,
  type ProjectSummary,
  type ResolvedTheme,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import {
  resolveLogicalLaneKey,
  type LiveRolloverEvent,
} from "../../lib/app-routing.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import { foldRolloverChains } from "../../lib/rollover-chains.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { LiveStreamRateSnapshot } from "../../lib/stream-rate.js";
import { ConversationStage, type InspectorOpenContext } from "../ConversationStage.js";
import type { RaceSessionContext } from "../race/race-events.js";
import type { InspectorTab } from "../RightInspector.js";
import "../../styles/split-view-v2.css";

export {
  CLOSE_SPLIT_SESSION_EVENT,
  DEFAULT_SPLIT_PANEL_RATIO,
  MAX_SPLIT_PANEL_RATIO,
  MIN_SPLIT_PANEL_RATIO,
  OPEN_SPLIT_SESSION_EVENT,
  SPLIT_PANEL_RATIO_STORAGE_KEY,
  SPLIT_SESSION_ID_STORAGE_KEY,
  SPLIT_VIEW_MIN_WIDTH_PX,
  clampSplitPanelRatio,
  dispatchCloseSplitSession,
  dispatchOpenSplitSession,
  readSavedSplitPanelRatio,
  readSavedSplitSessionId,
  reduceSplitSessionState,
  saveSplitPanelRatio,
  saveSplitSessionId,
  triggerPopoutRouteWindow,
  type PopoutRouteWindowResult,
  type SplitFocusPane,
  type SplitSessionAction,
  type SplitSessionState,
} from "../../hooks/useCockpitNavigation.js";

const EMPTY_PENDING_APPROVALS: NonNullable<InboxPayload["pendingApprovals"]> = [];
const EMPTY_PENDING_TAKEOVERS: NonNullable<InboxPayload["pendingTakeovers"]> = [];
const EMPTY_PENDING_DECISIONS: NonNullable<InboxPayload["pendingDecisions"]> = [];
const EMPTY_PENDING_DRAFTS: NonNullable<InboxPayload["pendingDrafts"]> = [];

export interface SplitSessionPaneProps {
  hubUrl: string;
  resolvedTheme: ResolvedTheme;
  session: SessionSummary;
  focused: boolean;
  inspectorOpen: boolean;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  nodeById: Map<string, NodeSummary>;
  /** Optional explicit live maps for tests; omitted in runtime so `liveStreamStore` isolates streaming. */
  liveTextBySession?: Record<string, string>;
  liveThinkingBySession?: Record<string, string>;
  liveStepUsageBySession?: Record<string, LiveStepUsage>;
  liveStreamRateBySession?: Record<string, LiveStreamRateSnapshot>;
  liveDurableEventsBySession?: Record<string, DurableEventRecord[]>;
  liveRolloverEvent: LiveRolloverEvent | null;
  eventTick: number;
  lastEventSessionId: string | null;
  reconnectTick: number;
  onFocusPane: () => void;
  onSwapPanes: () => void;
  onPromoteToPrimary: () => void;
  onCloseSplit: () => void;
  onChangeSplitSession: (sessionId: string) => void;
  onOpenFile: (filePath: string, sessionId?: string) => void;
  onOpenBot: (botId: string, subTab?: BotHubSubTab) => void;
  onOpenWorkstream: (workstreamId: string) => void;
  onPromoteToWorkstream: (session: SessionSummary) => void;
  onOpenBrowserTakeover: (params: BrowserTakeoverRouteParams) => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onToggleInspector?: (sessionId?: string) => void;
  onCreateNewSessionForBot: (botId: string) => void;
  onRefresh: () => void;
  onConsumeLiveRollover: () => void;
  /** Optional Race Arena lane context (suppresses redundant gray split strip, enables compact race header & Blind Mode lock). */
  raceContext?: RaceSessionContext | null;
  /** Hide per-pane ConversationComposer when unified Race Broadcast mode is active. */
  hideComposer?: boolean;
}

function SplitSessionPaneInner({
  hubUrl,
  resolvedTheme,
  session,
  focused,
  inspectorOpen,
  nodes,
  bots,
  sessions,
  projects,
  workstreams,
  inbox,
  nodeById,
  liveTextBySession,
  liveThinkingBySession,
  liveStepUsageBySession,
  liveStreamRateBySession,
  liveDurableEventsBySession,
  liveRolloverEvent,
  eventTick,
  lastEventSessionId,
  reconnectTick,
  onFocusPane,
  onSwapPanes,
  onPromoteToPrimary,
  onCloseSplit,
  onChangeSplitSession,
  onOpenFile,
  onOpenBot,
  onOpenWorkstream,
  onPromoteToWorkstream,
  onOpenBrowserTakeover,
  onOpenInspector,
  onToggleInspector,
  onCreateNewSessionForBot,
  onRefresh,
  onConsumeLiveRollover,
  raceContext = null,
  hideComposer = false,
}: SplitSessionPaneProps) {
  const splitBot = useMemo(
    () => bots.find((b) => b.id === session.botId) ?? null,
    [bots, session.botId],
  );
  const splitNode = useMemo(
    () => nodeById.get(session.nodeId) ?? null,
    [nodeById, session.nodeId],
  );
  const splitProject = useMemo(
    () => (session.projectId ? projects.find((p) => p.id === session.projectId) ?? null : null),
    [projects, session.projectId],
  );

  const splitRolloverChain = useMemo(() => {
    const folded = foldRolloverChains(sessions);
    return folded.find((c) => c.allIds.includes(session.id)) ?? null;
  }, [sessions, session.id]);

  const splitLogicalLaneKey = useMemo(
    () => resolveLogicalLaneKey(session, splitRolloverChain),
    [session, splitRolloverChain],
  );

  const splitRolloverSegments = useMemo(
    () => splitRolloverChain?.segments ?? [session],
    [splitRolloverChain, session],
  );

  const splitChildSessions = useMemo(() => {
    const chainIdSet = new Set(splitRolloverChain?.allIds ?? [session.id]);
    const directNext = session.rolledOverTo?.trim();
    if (directNext) chainIdSet.add(directNext);
    const laneId = session.logicalLaneId?.trim() || null;
    return sessions.filter((s) => {
      if (!s.parentSessionId || !chainIdSet.has(s.parentSessionId)) return false;
      if (chainIdSet.has(s.id)) return false;
      if (s.edgeKind === "rollover") return false;
      if (laneId && s.logicalLaneId?.trim() === laneId) return false;
      return true;
    });
  }, [session, splitRolloverChain, sessions]);

  const latestHandlersRef = useRef({
    sessionId: session.id,
    onChangeSplitSession,
    onOpenFile,
    onOpenBot,
    onOpenWorkstream,
    onPromoteToWorkstream,
    onOpenBrowserTakeover,
    onOpenInspector,
    onToggleInspector,
    onCreateNewSessionForBot,
    onRefresh,
    onConsumeLiveRollover,
  });
  latestHandlersRef.current = {
    sessionId: session.id,
    onChangeSplitSession,
    onOpenFile,
    onOpenBot,
    onOpenWorkstream,
    onPromoteToWorkstream,
    onOpenBrowserTakeover,
    onOpenInspector,
    onToggleInspector,
    onCreateNewSessionForBot,
    onRefresh,
    onConsumeLiveRollover,
  };

  const handleSeamlessRollover = useCallback((nextSessionId: string, prevSessionId: string) => {
    const { sessionId, onChangeSplitSession: changeSplit } = latestHandlersRef.current;
    if (prevSessionId === sessionId && nextSessionId && nextSessionId !== sessionId) {
      changeSplit(nextSessionId);
    }
  }, []);
  const handleOpenFile = useCallback((filePath: string) => {
    latestHandlersRef.current.onOpenFile(filePath, latestHandlersRef.current.sessionId);
  }, []);
  const handleOpenInspector = useCallback((tab: InspectorTab, ctx?: InspectorOpenContext) => {
    latestHandlersRef.current.onOpenInspector(tab, {
      ...ctx,
      sessionId: ctx?.sessionId ?? latestHandlersRef.current.sessionId,
    });
  }, []);
  const handleToggleInspector = useCallback(() => {
    latestHandlersRef.current.onToggleInspector?.(latestHandlersRef.current.sessionId);
  }, []);
  const handleOpenBot = useCallback((bid: string, subTab?: BotHubSubTab) => {
    latestHandlersRef.current.onOpenBot(bid, subTab);
  }, []);
  const handleOpenSession = useCallback((sid: string) => {
    latestHandlersRef.current.onChangeSplitSession(sid);
  }, []);
  const handleOpenWorkstream = useCallback((wid: string) => {
    latestHandlersRef.current.onOpenWorkstream(wid);
  }, []);
  const handlePromoteToWorkstream = useCallback((sess: SessionSummary) => {
    latestHandlersRef.current.onPromoteToWorkstream(sess);
  }, []);
  const handleOpenBrowserTakeover = useCallback((params: BrowserTakeoverRouteParams) => {
    latestHandlersRef.current.onOpenBrowserTakeover(params);
  }, []);
  const handleCreateNewSessionForBot = useCallback((bid: string) => {
    latestHandlersRef.current.onCreateNewSessionForBot(bid);
  }, []);
  const handleRefresh = useCallback(() => {
    latestHandlersRef.current.onRefresh();
  }, []);
  const handleConsumeLiveRollover = useCallback(() => {
    latestHandlersRef.current.onConsumeLiveRollover();
  }, []);

  const displayTitle = getSessionDisplayTitle(session, splitBot?.name);
  const scopedLiveRollover =
    liveRolloverEvent &&
    (liveRolloverEvent.fromSessionId === session.id ||
      liveRolloverEvent.toSessionId === session.id)
      ? liveRolloverEvent
      : null;

  const pendingApprovals = inbox?.pendingApprovals ?? EMPTY_PENDING_APPROVALS;
  const pendingTakeovers = inbox?.pendingTakeovers ?? EMPTY_PENDING_TAKEOVERS;
  const pendingDecisions = inbox?.pendingDecisions ?? EMPTY_PENDING_DECISIONS;
  const pendingDrafts = inbox?.pendingDrafts ?? EMPTY_PENDING_DRAFTS;

  return (
    <div
      className="nous-split-pane-shell"
      data-testid="split-session-pane"
      data-pane="secondary"
      data-split-active="true"
      data-pane-focused={focused ? "true" : "false"}
      data-split-session-id={session.id}
      onMouseDown={onFocusPane}
      onFocusCapture={onFocusPane}
    >
      {/* Slim 34px Secondary Pane Control Strip (suppressed in Race Arena where RaceStageBar + compact lane headers take over) */}
      {!raceContext && (
      <div className="nous-split-pane-strip" data-testid="split-pane-strip">
        <div
          className="nous-split-pane-meta"
          title={splitBot ? `${splitBot.name} · ${displayTitle}` : displayTitle}
        >
          <span className="nous-split-pane-pill">
            <Columns2 size={11} style={{ flexShrink: 0 }} />
            <span>分屏对比</span>
          </span>
          {splitBot && (
            <>
              <span className="nous-split-pane-bot">{splitBot.name}</span>
              <span className="nous-split-pane-sep" aria-hidden="true">
                ·
              </span>
            </>
          )}
          <span className="nous-split-pane-title" data-testid="split-pane-title">
            {displayTitle}
          </span>
        </div>

        <div className="nous-split-pane-actions">
          <button
            type="button"
            className="nous-split-pane-action-btn"
            data-testid="split-pane-swap-btn"
            title="交换左右"
            aria-label="交换左右"
            onClick={(e) => {
              e.stopPropagation();
              onSwapPanes();
            }}
          >
            <ArrowLeftRight size={13} />
          </button>
          <button
            type="button"
            className="nous-split-pane-action-btn"
            data-testid="split-pane-promote-btn"
            title="设为主会话"
            aria-label="设为主会话"
            onClick={(e) => {
              e.stopPropagation();
              onPromoteToPrimary();
            }}
          >
            <ArrowUpLeft size={13} />
          </button>
          <button
            type="button"
            className="nous-split-pane-action-btn"
            data-testid="split-pane-close-btn"
            title="关闭分屏 (Shift+Esc)"
            aria-label="关闭分屏 (Esc)"
            onClick={(e) => {
              e.stopPropagation();
              onCloseSplit();
            }}
          >
            <X size={13} />
          </button>
        </div>
      </div>
      )}

      {/* Full Live Independent Secondary ConversationStage */}
      <div className="nous-split-pane-body">
        <ConversationStage
          key={`split-${splitLogicalLaneKey}`}
          hubUrl={hubUrl}
          theme={resolvedTheme}
          session={session}
          bot={splitBot}
          node={splitNode}
          project={splitProject}
          bots={bots}
          nodes={nodes}
          workstreams={workstreams}
          childSessions={splitChildSessions}
          isFocusedPane={focused}
          isMobileViewport={false}
          liveText={liveTextBySession ? (liveTextBySession[session.id] ?? "") : undefined}
          liveThinking={liveThinkingBySession ? (liveThinkingBySession[session.id] ?? "") : undefined}
          liveDurableEvents={liveDurableEventsBySession ? liveDurableEventsBySession[session.id] : undefined}
          liveStepUsage={liveStepUsageBySession ? (liveStepUsageBySession[session.id] ?? null) : undefined}
          liveStreamRate={liveStreamRateBySession ? (liveStreamRateBySession[session.id] ?? null) : undefined}
          liveRolloverEvent={scopedLiveRollover}
          onConsumeLiveRollover={handleConsumeLiveRollover}
          eventTick={eventTick}
          lastEventSessionId={lastEventSessionId}
          reconnectTick={reconnectTick}
          highlightTurnIndex={null}
          topBarLeftInset={0}
          isMacOverlay={false}
          inspectorOpen={inspectorOpen}
          paneFocused={focused}
          rolloverSegments={splitRolloverSegments}
          pendingApprovals={pendingApprovals}
          pendingTakeovers={pendingTakeovers}
          pendingDecisions={pendingDecisions}
          pendingDrafts={pendingDrafts}
          allSessions={sessions}
          onOpenFile={handleOpenFile}
          onSeamlessSessionRollover={handleSeamlessRollover}
          onOpenBot={handleOpenBot}
          onOpenSession={handleOpenSession}
          onOpenWorkstream={handleOpenWorkstream}
          onPromoteToWorkstream={handlePromoteToWorkstream}
          onOpenBrowserTakeover={handleOpenBrowserTakeover}
          onRefresh={handleRefresh}
          onOpenInspector={handleOpenInspector}
          onToggleInspector={onToggleInspector ? handleToggleInspector : undefined}
          isSecondaryPane={true}
          onCreateNewSessionForBot={handleCreateNewSessionForBot}
          raceContext={raceContext}
          compactRacePane={Boolean(raceContext)}
          hideComposer={hideComposer}
        />
      </div>
    </div>
  );
}

export const SplitSessionPane = memo(SplitSessionPaneInner);
