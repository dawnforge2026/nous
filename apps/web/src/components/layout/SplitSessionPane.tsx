import { useMemo } from "react";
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
import type { InspectorTab } from "../RightInspector.js";
import "../../styles/split-view-v2.css";

export {
  CLOSE_SPLIT_SESSION_EVENT,
  DEFAULT_SPLIT_PANEL_RATIO,
  MAX_SPLIT_PANEL_RATIO,
  MIN_SPLIT_PANEL_RATIO,
  OPEN_SPLIT_SESSION_EVENT,
  SPLIT_PANEL_RATIO_STORAGE_KEY,
  SPLIT_VIEW_MIN_WIDTH_PX,
  clampSplitPanelRatio,
  dispatchCloseSplitSession,
  dispatchOpenSplitSession,
  readSavedSplitPanelRatio,
  reduceSplitSessionState,
  saveSplitPanelRatio,
  triggerPopoutRouteWindow,
  type PopoutRouteWindowResult,
  type SplitFocusPane,
  type SplitSessionAction,
  type SplitSessionState,
} from "../../hooks/useCockpitNavigation.js";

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
  liveTextBySession: Record<string, string>;
  liveThinkingBySession: Record<string, string>;
  liveStepUsageBySession: Record<string, LiveStepUsage>;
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
  onOpenFile: (filePath: string) => void;
  onOpenBot: (botId: string, subTab?: BotHubSubTab) => void;
  onOpenWorkstream: (workstreamId: string) => void;
  onPromoteToWorkstream: (session: SessionSummary) => void;
  onOpenBrowserTakeover: (params: BrowserTakeoverRouteParams) => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onCreateNewSessionForBot: (botId: string) => void;
  onRefresh: () => void;
  onConsumeLiveRollover: () => void;
}

export function SplitSessionPane({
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
  onCreateNewSessionForBot,
  onRefresh,
  onConsumeLiveRollover,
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

  const displayTitle = getSessionDisplayTitle(session, splitBot?.name);
  const scopedLiveRollover =
    liveRolloverEvent &&
    (liveRolloverEvent.fromSessionId === session.id ||
      liveRolloverEvent.toSessionId === session.id)
      ? liveRolloverEvent
      : null;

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
      {/* Slim 34px Secondary Pane Control Strip */}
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
          liveText={liveTextBySession[session.id] ?? ""}
          liveThinking={liveThinkingBySession[session.id] ?? ""}
          liveDurableEvents={liveDurableEventsBySession?.[session.id]}
          liveStepUsage={liveStepUsageBySession[session.id] ?? null}
          liveStreamRate={liveStreamRateBySession?.[session.id] ?? null}
          liveRolloverEvent={scopedLiveRollover}
          onConsumeLiveRollover={onConsumeLiveRollover}
          eventTick={eventTick}
          lastEventSessionId={lastEventSessionId}
          reconnectTick={reconnectTick}
          highlightTurnIndex={null}
          topBarLeftInset={0}
          isMacOverlay={false}
          inspectorOpen={inspectorOpen}
          paneFocused={focused}
          rolloverSegments={splitRolloverSegments}
          pendingApprovals={inbox?.pendingApprovals ?? []}
          pendingTakeovers={inbox?.pendingTakeovers ?? []}
          pendingDecisions={inbox?.pendingDecisions ?? []}
          pendingDrafts={inbox?.pendingDrafts ?? []}
          allSessions={sessions}
          onOpenFile={onOpenFile}
          onSeamlessSessionRollover={(nextSessionId, prevSessionId) => {
            if (prevSessionId === session.id && nextSessionId && nextSessionId !== session.id) {
              onChangeSplitSession(nextSessionId);
            }
          }}
          onOpenBot={onOpenBot}
          onOpenSession={onChangeSplitSession}
          onOpenWorkstream={onOpenWorkstream}
          onPromoteToWorkstream={onPromoteToWorkstream}
          onOpenBrowserTakeover={onOpenBrowserTakeover}
          onRefresh={onRefresh}
          onOpenInspector={onOpenInspector}
          onCreateNewSessionForBot={onCreateNewSessionForBot}
        />
      </div>
    </div>
  );
}
