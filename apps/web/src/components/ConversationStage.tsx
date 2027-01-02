import { lazy, memo, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { updateSessionApi, type ParentWakeupMode, type RolloverChainGeneration } from "../lib/api.js";
import { dispatchOpenTemplateManager } from "../lib/prompt-templates.js";
import { useResolvedLinkContext } from "../lib/link-policy.js";
import type { QuickKnowledgeCapturePrefill } from "./QuickKnowledgeCaptureModal.js";
const QuickKnowledgeCaptureModal = lazy(() => import("./QuickKnowledgeCaptureModal.js").then((m) => ({ default: m.QuickKnowledgeCaptureModal })));
import { useParentSessionRaces } from "./race/race-events.js";
import { SessionPlanBar } from "./SessionPlanBar.js";
import {
  buildComposerMentionItems,
  ConversationComposer,
  RollbackOnlyConfirmDialog,
} from "./conversation/ConversationComposer.js";
import "../styles/conversation-v2.css";
import { ConversationHeader } from "./conversation/ConversationHeader.js";
import { ConversationStreamList } from "./conversation/ConversationStreamList.js";
import { FederationLiveProgressBar } from "./conversation/FederationLiveProgressBar.js";
import { QueuedTurnsTray } from "./conversation/QueuedTurnsTray.js";
import { enrichRolloverDividerMeta } from "./conversation/RolloverChapterDivider.js";
import { collectInlineRenderedDockKeys, scrollToInlineDockCard, SessionActionDock, type SessionDockItem } from "./conversation/SessionActionDock.js";
import {
  computeRolloverPriorPlanProgress,
  type ConversationStageProps,
  type GroupedChildReport,
} from "./conversation/helpers.js";
import { useConversationActions } from "./conversation/useConversationActions.js";
import { useConversationStream } from "./conversation/useConversationStream.js";
import { normalizeProviderKey, useSessionNativeCapabilities } from "./conversation/useSessionNativeCapabilities.js";
import { useQueuedTurnComposerRecall, useSessionQueue } from "./conversation/useSessionQueue.js";

export * from "../lib/rollback-ux.js";
export {
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX, COMPOSER_TEXTAREA_MIN_HEIGHT_PX, computeComposerTextareaHeight,
  evaluateLiveRolloverEvent, extractBodyHeartbeats, filterDelegationChildSessions,
  groupChildReportsForTurn, highlightApprovalCommandLines, resolveSessionPropSyncAction,
  shouldReloadConversationEvents,
  type ConversationStageProps, type GroupedChildReport, type HighlightedCodeToken,
  type InspectorOpenContext, type LiveRolloverConsumptionDecision, type LiveRolloverEvent,
  type SessionPropSyncAction,
} from "./conversation/helpers.js";
export {
  computePrependRestoredScrollTop, mergeHydratedDurableEvents, mergeLiveThinkingSnapshot,
  resolveResizeScrollAdjustment, resolveRunningTurnStartMs, resolveRetainedLiveBuffers,
  resolveScrollLockStateOnScroll, resolveScrollStateOnUserSubmit, shouldAutoFollowScroll,
  shouldPinBottomOnTurnSettlement,
} from "./conversation/useConversationStream.js";

const EMPTY_LIST: never[] = [];
const MemoConversationHeader = memo(ConversationHeader);

function ConversationStageInner({
  hubUrl,
  theme = "light",
  session,
  bot,
  node,
  project,
  bots,
  nodes,
  workstreams = EMPTY_LIST,
  childSessions,
  liveText,
  liveThinking,
  liveDurableEvents,
  isFocusedPane = true,
  isMobileViewport,
  eventTick,
  lastEventSessionId,
  reconnectTick,
  cronEventTick = 0,
  highlightTurnIndex = null,
  topBarLeftInset = 0,
  isMacOverlay = false,
  inspectorOpen = false,
  paneFocused = true,
  rolloverSegments,
  liveStepUsage,
  liveStreamRate,
  liveRolloverEvent = null,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onOpenFile,
  onClearHighlightTurn,
  onOpenBot,
  onOpenSession,
  onOpenWorkstream,
  onPromoteToWorkstream, pendingApprovals = EMPTY_LIST, pendingTakeovers = EMPTY_LIST, pendingDecisions = EMPTY_LIST,
  pendingDrafts = EMPTY_LIST, allSessions = EMPTY_LIST, onOpenBrowserTakeover, onRefresh, onOpenInspector,
  onToggleInspector, isSecondaryPane = false, onCreateNewSessionForBot,
  raceContext = null, compactRacePane = false, hideComposer = false,
}: ConversationStageProps) {
  const effectiveCwd = session.worktreePath || project?.repoPath || bot?.homeDir || "";
  const onCleanSessionResetRef = useRef<() => void>(() => undefined);
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);
  const handleQuickCapture = useCallback((prefill: QuickKnowledgeCapturePrefill) => {
    setCapturePrefill(prefill);
  }, []);

  const stream = useConversationStream({
    hubUrl, session, childSessions, liveText, liveThinking, liveDurableEvents,
    eventTick, lastEventSessionId, reconnectTick, highlightTurnIndex, rolloverSegments,
    liveStepUsage, liveStreamRate, liveRolloverEvent, onConsumeLiveRollover,
    onSeamlessSessionRollover, onClearHighlightTurn, onOpenSession, onRefresh, onCleanSessionResetRef,
  });

  const nativeCaps = useSessionNativeCapabilities({
    hubUrl, session, activeStreamSessionId: stream.activeStreamSessionId, effectiveCwd,
    isRunning: stream.isRunning, reconnectTick, onRefresh,
  });
  const sessionQueue = useSessionQueue({ hubUrl, sessionId: stream.activeStreamSessionId, effectiveCwd, supportsSteer: nativeCaps.supportsSteer, reconnectTick, onRefresh });

  const liveCapMatched = normalizeProviderKey(nativeCaps.capabilities?.provider) === normalizeProviderKey(session.provider);
  const actions = useConversationActions({
    hubUrl, session, bot, node, bots, effectiveCwd, isFocusedPane, isMobileViewport,
    isViewingOlderSegment: stream.rolloverChainInfo.isViewingOlderSegment,
    isRunning: stream.isRunning, turns: stream.turns,
    activeStreamSessionId: stream.activeStreamSessionId,
    activeStreamSessionIdRef: stream.activeStreamSessionIdRef,
    rolloverChainRef: stream.rolloverChainRef, loadedEarlierRef: stream.loadedEarlierRef,
    userAtBottomRef: stream.userAtBottomRef,
    lastProcessedLiveRolloverKeyRef: stream.lastProcessedLiveRolloverKeyRef,
    setOptimisticMsg: stream.setOptimisticMsg, onUserSubmittedMessage: stream.onUserSubmittedMessage,
    performSeamlessRolloverHandoff: stream.performSeamlessRolloverHandoff,
    onConsumeLiveRollover, onOpenSession, onRefresh, onOpenInspector, onCreateNewSessionForBot,
    busySendMode: sessionQueue.busySendMode, onEnqueueTurn: sessionQueue.handleEnqueueTurn,
    nativeCommands: nativeCaps.capabilities?.availableCommands,
    liveAvailableModels: liveCapMatched ? nativeCaps.capabilities?.availableModels : undefined,
    liveAvailableEfforts: liveCapMatched ? nativeCaps.capabilities?.availableEfforts : undefined,
    liveSupportsEffort: liveCapMatched ? nativeCaps.capabilities?.supportsEffort : undefined,
    reconnectTick, cronEventTick, supportsCompact: nativeCaps.supportsCompact, supportsSteer: nativeCaps.supportsSteer,
    hasPlanMode: nativeCaps.hasPlanMode, onTriggerCompact: nativeCaps.handleTriggerCompact,
    onTogglePlanMode: nativeCaps.handleTogglePlanMode, onSetMode: nativeCaps.handleSetMode,
  });

  onCleanSessionResetRef.current = () => {
    // Per-session drafts & objectURLs are preserved in composer-drafts.ts across session switches;
    // only reset transient rollback-edit overlays when navigating to a different session.
    actions.resetRollbackEditState();
  };

  const liveTakeoverStatusById = useMemo(
    () => new Map(pendingTakeovers.map((tk) => [tk.id, tk.status])),
    [pendingTakeovers],
  );
  const liveDecisionById = useMemo(
    () => new Map(pendingDecisions.map((d) => [d.id, d])),
    [pendingDecisions],
  );
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const sessionLinkContext = useResolvedLinkContext(hubUrl, node ?? (session.nodeId ? nodeById.get(session.nodeId) ?? null : null), session.nodeId);
  const childSessionById = useMemo(
    () => new Map(stream.delegationChildSessions.map((cs) => [cs.id, cs])),
    [stream.delegationChildSessions],
  );
  const linkedWorkstream = useMemo(
    () => (session.workstreamId ? workstreams.find((w) => w.id === session.workstreamId) ?? null : null),
    [session.workstreamId, workstreams],
  );
  const selectableWorkstreams = useMemo(
    () => workstreams.filter((w) => w.status === "active" || w.id === session.workstreamId),
    [workstreams, session.workstreamId],
  );
  const rolloverPriorPlanProgress = useMemo(
    () => computeRolloverPriorPlanProgress(session, stream.rolloverChainInfo.segments),
    [session, stream.rolloverChainInfo.segments],
  );

  const composerMentionItems = useMemo(
    () => buildComposerMentionItems({ bots, workstreams: selectableWorkstreams, nodes, turns: stream.turns }),
    [bots, selectableWorkstreams, nodes, stream.turns],
  );
  const handleSaveMessageAsTemplate = useCallback((body: string) => dispatchOpenTemplateManager({ mode: "create", prefillBody: body, botId: bot?.id ?? null }), [bot?.id]);

  const renderedInlineDockKeys = useMemo(
    () => collectInlineRenderedDockKeys(stream.turns, stream.priorSegmentTimelines),
    [stream.turns, stream.priorSegmentTimelines],
  );
  const handleJumpToInlineCard = useCallback(
    (item: SessionDockItem) => scrollToInlineDockCard(stream.scrollContainerRef.current, item, stream.scrollToBottom),
    [stream.scrollContainerRef, stream.scrollToBottom],
  );

  const handleOpenFile = useCallback(
    (filePath: string) => (onOpenFile ? onOpenFile(filePath) : onOpenInspector("files", { filePath })),
    [onOpenFile, onOpenInspector],
  );

  const resolveBotIdForChildReport = useCallback(
    (rep: GroupedChildReport): string | undefined => {
      if (rep.childSessionId) {
        const matchedSess = childSessionById.get(rep.childSessionId);
        if (matchedSess?.botId) return matchedSess.botId;
      }
      const byName = bots.find(
        (b) => b.name === rep.botName || b.slug === rep.botName || b.id === rep.botName,
      );
      return byName?.id;
    },
    [childSessionById, bots],
  );

  const segmentById = useMemo(
    () => new Map([session, ...(rolloverSegments ?? [])].map((seg) => [seg.id, seg])),
    [session, rolloverSegments],
  );
  const priorTimelineBySessionId = useMemo(
    () => new Map(stream.priorSegmentTimelines.map((item) => [item.seg.sessionId, item])),
    [stream.priorSegmentTimelines],
  );
  const enrichedResolveRolloverDividerMeta = useCallback(
    (
      fromGen: RolloverChainGeneration,
      toSessionId: string,
      toGenIndex: number,
      toGen?: RolloverChainGeneration | null,
    ) =>
      enrichRolloverDividerMeta({
        base: stream.resolveRolloverDividerMeta(fromGen, toSessionId, toGenIndex, toGen),
        fromGen,
        toSessionId,
        segmentById,
        priorTimelineBySessionId,
        delegationChildSessions: stream.delegationChildSessions,
        botById,
        onOpenChildSession: (childSessionId, focusBotId) =>
          onOpenInspector("child", { childSessionId, ...(focusBotId ? { focusBotId } : {}) }),
      }),
    [stream.resolveRolloverDividerMeta, stream.delegationChildSessions, segmentById, priorTimelineBySessionId, botById, onOpenInspector],
  );

  const { races: parentRaces } = useParentSessionRaces(hubUrl, session.id);

  const handleLoadPriorGen = useCallback(() => stream.handleLoadPriorGeneration(), [stream.handleLoadPriorGeneration]);
  const handleOpenScheduleInspector = useCallback(() => onOpenInspector("schedule"), [onOpenInspector]);
  const handleOpenCollaborationInspector = useCallback(() => onOpenInspector("child"), [onOpenInspector]);
  const handleInspectChildSession = useCallback(
    (childSessionId: string, focusBotId?: string) => onOpenInspector("child", { childSessionId, ...(focusBotId ? { focusBotId } : {}) }),
    [onOpenInspector],
  );
  const handleOpenRenameTitle = useCallback(() => actions.setEditingTitle(true), [actions.setEditingTitle]);
  const handleCloseCaptureModal = useCallback(() => setCapturePrefill(null), []);
  const handleUpdateParentWakeupMode = useCallback(
    async (mode: ParentWakeupMode) => {
      await updateSessionApi(hubUrl, stream.activeStreamSessionId, { parentWakeupMode: mode });
      await onRefresh();
    },
    [hubUrl, stream.activeStreamSessionId, onRefresh],
  );

  const sharedTurnProps = useMemo(() => ({
    hubUrl, theme, session, bot, bots, botById, nodeById, childSessionById, parentRaces,
    activeStreamSessionId: stream.activeStreamSessionId, flashedTurn: stream.flashedTurn,
    outlineFlashedTurn: stream.outlineFlashedTurn, onToggleBookmark: stream.toggleBookmark,
    editingTurn: actions.editingTurn, setEditingTurn: actions.setEditingTurn,
    rollbackEditTurnIndex: actions.rollbackEdit?.turnIndex ?? null,
    onStartRollbackEdit: actions.startRollbackEdit, onRollbackOnlyTurn: actions.openRollbackOnlyFromTurn,
    liveAttachesToLastTurn: stream.liveAttachesToLastTurn, lastTurnIndex: stream.lastTurn?.turnIndex ?? null,
    latestFinalTurnIndex: stream.latestFinalTurnIndex, isRunning: stream.isRunning,
    sending: actions.sending, rollingBackTurn: actions.rollingBackTurn, forking: actions.forking,
    runningElapsedMs: stream.runningElapsedMs, anchoredTurnStartMs: stream.anchoredTurnStartMs,
    replayedLiveThinking: stream.replayedLiveThinking, useLiveStore: stream.useLiveStoreForStream,
    onLiveStreamFrame: stream.notifyLiveStreamFrame, liveText: stream.effectiveLiveText,
    liveThinking: stream.effectiveLiveThinking, liveStreamRate: stream.effectiveLiveStreamRate,
    copiedKey: actions.copiedKey, cancellingTakeoverId: actions.cancellingTakeoverId,
    busyDecisionId: actions.busyDecisionId, interruptingSteerId: actions.interruptingSteerId, liveTakeoverStatusById, liveDecisionById,
    resolveBotIdForChildReport, onOpenInspector, onOpenSession, onOpenFile: handleOpenFile,
    linkContext: sessionLinkContext, onOpenBrowserTakeover, onCopyText: actions.handleCopyText,
    onSaveAsTemplate: handleSaveMessageAsTemplate, onQuickCapture: handleQuickCapture,
    onQuickReply: actions.handleQuickReply, onResolveApproval: actions.handleResolveApproval,
    onCancelTakeover: actions.handleCancelTakeover, onAnswerDecision: actions.handleAnswerDecision,
    onDismissDecision: actions.handleDismissDecision, onInlineRollback: actions.handleInlineRollback,
    onForkFromTurn: actions.openForkModal, onRollbackAndResend: actions.handleRollbackAndResend,
    onInterruptQueuedSteer: actions.handleInterruptQueuedSteer,
  }), [
    hubUrl, theme, session, bot, bots, botById, nodeById, childSessionById, parentRaces,
    stream.activeStreamSessionId, stream.flashedTurn, stream.outlineFlashedTurn, stream.toggleBookmark, stream.liveAttachesToLastTurn,
    stream.lastTurn?.turnIndex, stream.latestFinalTurnIndex, stream.isRunning,
    stream.runningElapsedMs, stream.anchoredTurnStartMs, stream.replayedLiveThinking, stream.useLiveStoreForStream, stream.notifyLiveStreamFrame,
    stream.effectiveLiveText, stream.effectiveLiveThinking, stream.effectiveLiveStreamRate, actions.editingTurn,
    actions.setEditingTurn, actions.rollbackEdit?.turnIndex, actions.startRollbackEdit,
    actions.openRollbackOnlyFromTurn, actions.sending, actions.rollingBackTurn, actions.forking,
    actions.copiedKey, actions.cancellingTakeoverId, actions.busyDecisionId, actions.interruptingSteerId,
    actions.handleCopyText, actions.handleQuickReply, actions.handleResolveApproval,
    actions.handleCancelTakeover, actions.handleAnswerDecision, actions.handleDismissDecision,
    actions.handleInlineRollback, actions.openForkModal, actions.handleRollbackAndResend, actions.handleInterruptQueuedSteer,
    liveTakeoverStatusById, liveDecisionById, resolveBotIdForChildReport, onOpenInspector, onOpenSession,
    handleOpenFile, sessionLinkContext, onOpenBrowserTakeover, handleSaveMessageAsTemplate, handleQuickCapture,
  ]);

  const queueRecall = useQueuedTurnComposerRecall({ items: sessionQueue.queue.items, popItem: sessionQueue.handlePopQueuedTurn, getCurrentPrompt: () => actions.prompt, applyPrompt: actions.setPromptProgrammatically, focusInput: () => window.requestAnimationFrame(() => actions.textareaRef.current?.focus()) });

  return (
    <div
      style={{ display: "flex", flexDirection: "column", height: "100%", minWidth: 0, background: "var(--bg-canvas)", position: "relative" }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); e.stopPropagation(); actions.setDragHoverActive(true); }
      }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) actions.setDragHoverActive(false); }}
      onDrop={(e) => {
        if (e.dataTransfer?.files?.length) { e.preventDefault(); e.stopPropagation(); actions.setDragHoverActive(false); void actions.handleUploadFiles(e.dataTransfer.files); }
      }}
    >
      {/* Drag-and-Drop Overlay (P0-05) */}
      {actions.dragHoverActive && (
        <div
          data-testid="drag-drop-overlay"
          style={{
            position: "absolute",
            inset: 10,
            zIndex: 40,
            borderRadius: 14,
            border: "2px dashed var(--accent-primary)",
            background: "color-mix(in srgb, var(--bg-canvas) 88%, var(--accent-primary) 12%)",
            backdropFilter: "blur(4px)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            pointerEvents: "none",
          }}
        >
          <Upload size={28} color="var(--accent-primary)" />
          <div style={{ fontSize: 15, fontWeight: 650, color: "var(--text-primary)" }}>
            松开即可附加图片或文件
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            图片与跨机文件将自动上传至 Hub Artifact，远端节点可直接读取
          </div>
        </div>
      )}

      <MemoConversationHeader
        hubUrl={hubUrl} session={session} bot={bot} node={node} project={project}
        activeStreamSessionId={stream.activeStreamSessionId}
        topBarLeftInset={topBarLeftInset} isMacOverlay={isMacOverlay} inspectorOpen={inspectorOpen}
        editingTitle={actions.editingTitle} setEditingTitle={actions.setEditingTitle}
        titleDraft={actions.titleDraft} setTitleDraft={actions.setTitleDraft}
        onSaveTitle={actions.handleSaveTitle} refreshingTitle={actions.refreshingTitle}
        onRefreshTitleFromGoal={actions.handleRefreshTitleFromGoal}
        onQuickUpgradeToWorkstream={actions.handleQuickUpgradeToWorkstream}
        linkedWorkstream={linkedWorkstream} selectableWorkstreams={selectableWorkstreams}
        delegationChildCount={stream.delegationChildSessions.length}
        workstreamModalOpen={actions.workstreamModalOpen} setWorkstreamModalOpen={actions.setWorkstreamModalOpen}
        wsDraftId={actions.wsDraftId} setWsDraftId={actions.setWsDraftId}
        wsDraftStageTag={actions.wsDraftStageTag} setWsDraftStageTag={actions.setWsDraftStageTag}
        wsDraftContextMode={actions.wsDraftContextMode} setWsDraftContextMode={actions.setWsDraftContextMode}
        wsIncludeSubtree={actions.wsIncludeSubtree} setWsIncludeSubtree={actions.setWsIncludeSubtree}
        savingWsLink={actions.savingWsLink} onOpenWorkstreamModal={actions.openWorkstreamModal}
        onSaveWorkstreamLink={actions.handleSaveWorkstreamLink} onDetachWorkstream={actions.handleDetachWorkstream}
        forkModalOpen={actions.forkModalOpen} setForkModalOpen={actions.setForkModalOpen}
        forkTargetTurn={actions.forkTargetTurn} forkTitleDraft={actions.forkTitleDraft}
        setForkTitleDraft={actions.setForkTitleDraft} forkCloneWorktree={actions.forkCloneWorktree}
        setForkCloneWorktree={actions.setForkCloneWorktree} forkBranchDraft={actions.forkBranchDraft}
        setForkBranchDraft={actions.setForkBranchDraft} forkIncludeUncommitted={actions.forkIncludeUncommitted}
        setForkIncludeUncommitted={actions.setForkIncludeUncommitted} forking={actions.forking}
        onOpenForkModal={actions.openForkModal} onConfirmFork={actions.handleConfirmFork}
        contextWaterLevel={stream.contextWaterLevel} rolloverChainInfo={stream.rolloverChainInfo}
        effectiveRolloverCount={stream.effectiveRolloverCount} rolloverBadgeLabel={stream.rolloverBadgeLabel}
        outlineTurns={stream.turns} outlineRunningTurnIndex={stream.isRunning ? (stream.lastTurn?.turnIndex ?? null) : null}
        bookmarkedTurns={stream.bookmarkedTurns} onToggleTurnBookmark={stream.toggleBookmark}
        onJumpToTurn={stream.jumpToTurn} onJumpToEdge={stream.jumpToEdge} paneFocused={paneFocused}
        onOpenBot={onOpenBot} onOpenSession={onOpenSession} onOpenWorkstream={onOpenWorkstream}
        onPromoteToWorkstream={onPromoteToWorkstream} onOpenInspector={onOpenInspector}
        onToggleInspector={onToggleInspector} onExportSession={actions.handleExportSession}
        raceContext={raceContext} compactRacePane={compactRacePane}
        supportsCompact={nativeCaps.supportsCompact} compacting={nativeCaps.compacting}
        isRunning={stream.isRunning} onTriggerCompact={nativeCaps.handleTriggerCompact}
        onUpdateParentWakeupMode={handleUpdateParentWakeupMode}
      />

      <ConversationStreamList
        scrollContainerRef={stream.scrollContainerRef} onContainerScroll={stream.handleContainerScroll}
        onUserScrollIntent={stream.handleUserScrollIntent} showScrollBottomBtn={stream.showScrollBottomBtn}
        onScrollToBottom={stream.scrollToBottom} theme={theme} session={session} bot={bot} node={node}
        project={project} effectiveCwd={effectiveCwd} pasteShortcutLabel={actions.pasteShortcutLabel}
        isMobileViewport={isMobileViewport} activeStreamSessionId={stream.activeStreamSessionId}
        isViewingOlderSegment={stream.rolloverChainInfo.isViewingOlderSegment}
        unloadedPriorGenerationsCount={stream.unloadedPriorGenerations.length}
        loadingPriorGen={stream.loadingPriorGen} unloadedPriorAnchorLabel={stream.unloadedPriorAnchorLabel}
        onLoadPriorGeneration={handleLoadPriorGen}
        priorSegmentTimelines={stream.priorSegmentTimelines} priorChainGenerations={stream.priorChainGenerations}
        currentChainGen={stream.currentChainGen} resolveRolloverDividerMeta={enrichedResolveRolloverDividerMeta}
        hasMoreEvents={stream.hasMoreEvents} loadingEvents={stream.loadingEvents}
        loadingEarlierEvents={stream.loadingEarlierEvents} onLoadEarlierEvents={stream.handleLoadEarlierEvents}
        eventsLength={stream.events.length} loadedPriorSegmentsLength={stream.loadedPriorSegments.length}
        turns={stream.turns} eventsByTurn={stream.eventsByTurn} optimisticMsg={stream.optimisticMsg}
        hasLiveStream={stream.hasLiveStream} liveAttachesToLastTurn={stream.liveAttachesToLastTurn}
        liveText={stream.effectiveLiveText} liveThinking={stream.effectiveLiveThinking}
        liveStreamRate={stream.effectiveLiveStreamRate} runningElapsedMs={stream.runningElapsedMs}
        anchoredTurnStartMs={stream.anchoredTurnStartMs} replayedLiveThinking={stream.replayedLiveThinking}
        useLiveStore={stream.useLiveStoreForStream} onLiveStreamFrame={stream.notifyLiveStreamFrame}
        isFocusedPane={isFocusedPane} onOpenFile={handleOpenFile} linkContext={sessionLinkContext}
        sharedTurnProps={sharedTurnProps} outlineJumpTarget={stream.outlineJumpTarget}
        bookmarkedTurns={stream.bookmarkedTurns} visibleTurnCount={stream.visibleTurnCount}
        onVisibleTurnCountChange={stream.setVisibleTurnCount} isStreaming={stream.hasLiveStream}
        hasUnseenNewContent={stream.hasUnseenNewContent}
      />

      {/* Sticky Micro-Level SessionPlanBar, Active Collaboration & Wakeup Banner directly above Composer */}
      <SessionPlanBar
        plan={session.latestPlan} sessionStatus={session.status} sessionDerivedState={session.derivedState} sessionTurnCount={session.turnCount}
        activeDelegationsCount={session.activeDelegationsCount} activeDelegationTargets={session.activeDelegationTargets} pendingWakeup={actions.activeSessionWakeup}
        priorCompletedCount={rolloverPriorPlanProgress.count} priorCompletedSummaries={rolloverPriorPlanProgress.summaries} wakeupActionBusy={actions.wakeupActionBusy}
        planDismissBusy={actions.planDismissBusy} onDismissPlan={actions.handleDismissPlan} onTriggerWakeupNow={actions.handleTriggerWakeupNow}
        onCancelWakeup={actions.handleCancelWakeup} onOpenScheduleInspector={handleOpenScheduleInspector} onOpenCollaborationInspector={handleOpenCollaborationInspector}
      />

      {/* Compact Cross-Hub Federation Live Progress Bar directly above Action Dock & Composer */}
      <FederationLiveProgressBar
        hubUrl={hubUrl} session={session} activeStreamSessionId={stream.activeStreamSessionId}
        rolloverSegmentIds={stream.rolloverChainInfo.segments.map((s) => s.id)}
        reconnectTick={reconnectTick} onOpenCollaborationInspector={handleOpenCollaborationInspector}
      />

      {/* Sticky In-Session Action Dock directly above Composer (delegated children + drafts + non-inline fallback; never duplicates inline cards) */}
      <SessionActionDock
        hubUrl={hubUrl} theme={theme} session={session} activeStreamSessionId={stream.activeStreamSessionId}
        rolloverSegments={stream.rolloverChainInfo.segments} childSessions={stream.delegationChildSessions}
        allSessions={allSessions} bots={bots} nodes={nodes} pendingApprovals={pendingApprovals}
        pendingDecisions={pendingDecisions} pendingTakeovers={pendingTakeovers} pendingDrafts={pendingDrafts}
        excludeInlineKeys={renderedInlineDockKeys} showInlineJumpBar={stream.showScrollBottomBtn}
        onJumpToInlineCard={handleJumpToInlineCard} onInspectChildSession={handleInspectChildSession}
        isFocusedPane={isFocusedPane}
        onOpenSession={onOpenSession} onOpenBrowserTakeover={onOpenBrowserTakeover} onRefresh={onRefresh}
      />

      {!hideComposer && (
        <QueuedTurnsTray
          queue={sessionQueue.queue} isRunning={stream.isRunning}
          busyItemId={sessionQueue.busyItemId} resuming={sessionQueue.resuming} clearing={sessionQueue.clearing}
          onEditItem={sessionQueue.handleEditQueuedTurn} onPullToComposer={queueRecall.pullToComposer}
          onDeleteItem={sessionQueue.handleDeleteQueuedTurn} onClearQueue={sessionQueue.handleClearQueue}
          onResumeQueue={sessionQueue.handleResumeQueue} onPromoteToSteer={sessionQueue.handlePromoteToSteer}
        />
      )}

      {!hideComposer && (
        <ConversationComposer
          hubUrl={hubUrl} session={session} isRunning={stream.isRunning} sending={actions.sending}
          isViewingOlderSegment={stream.rolloverChainInfo.isViewingOlderSegment}
          prompt={actions.prompt} setPromptState={actions.setPromptState}
          setPromptProgrammatically={actions.setPromptProgrammatically}
          syncTextareaHeight={actions.syncTextareaHeight} textareaRef={actions.textareaRef}
          fileInputRef={actions.fileInputRef} attachments={actions.attachments}
          onRemoveAttachment={actions.removeAttachmentById} onRetryAttachment={actions.handleRetryAttachment}
          onUploadFiles={actions.handleUploadFiles} onPaste={actions.handlePaste}
          matchedSlashCommands={actions.matchedSlashCommands} showSlashHints={actions.showSlashHints}
          slashActiveIdx={actions.slashActiveIdx} setSlashActiveIdx={actions.setSlashActiveIdx}
          executeSlashCommand={actions.executeSlashCommand} modelGroups={actions.modelGroups}
          customModelInput={actions.customModelInput} setCustomModelInput={actions.setCustomModelInput}
          onSwitchModel={actions.handleSwitchModel} onModelMenuOpen={actions.refreshProviderCatalog}
          permissionMode={actions.permissionMode} onChangePermissionMode={actions.handleChangePermissionMode}
          isNonOwnerLocked={actions.isNonOwnerLocked} permissionLevel={actions.permissionLevel}
          setPermissionLevel={actions.setPermissionLevel} botPermissionCeiling={actions.botPermissionCeiling}
          botPermissionBadgeShortLabel={actions.botPermissionBadge.shortLabel}
          pasteShortcutLabel={actions.pasteShortcutLabel} rollbackEdit={actions.rollbackEdit}
          onCancelRollbackEdit={actions.cancelRollbackEdit} rollingBackTurn={actions.rollingBackTurn}
          sendShortcut={actions.sendShortcut} onChangeSendShortcut={actions.handleChangeSendShortcut}
          mentionItems={composerMentionItems} onQuickEditLastTurn={actions.handleQuickEditLastTurn}
          blindRaceAlias={raceContext?.blindHidden ? raceContext.lane.blindAlias : null}
          nativeCapabilities={nativeCaps.capabilities} activeNativeCommand={actions.activeNativeCommand}
          onChangeActiveNativeCommand={actions.setActiveNativeCommand} compacting={nativeCaps.compacting}
          goalState={nativeCaps.goalState} switchingMode={nativeCaps.switchingMode}
          switchingConfigId={nativeCaps.switchingConfigId} onSetMode={nativeCaps.handleSetMode}
          onTogglePlanMode={nativeCaps.handleTogglePlanMode} onSetConfigOption={nativeCaps.handleSetConfigOption}
          onTriggerCompact={nativeCaps.handleTriggerCompact} onSendImmediateCommand={actions.handleSendImmediateCommand}
          onOpenRenameTitle={handleOpenRenameTitle} modelMenuOpenNonce={actions.modelMenuOpenNonce}
          isSecondaryPane={isSecondaryPane} isFocusedPane={isFocusedPane} isMobileViewport={isMobileViewport}
          busySendMode={sessionQueue.busySendMode} hasQueuedTurns={sessionQueue.queue.items.length > 0}
          onRecallLastQueuedTurn={queueRecall.recallLastQueued}
          onCancel={actions.handleCancel} onSendOrSteer={actions.handleSendOrSteer}
        />
      )}

      <RollbackOnlyConfirmDialog
        plan={actions.rollbackOnlyPlan}
        backfillChecked={actions.rollbackBackfillChecked}
        onChangeBackfillChecked={actions.setRollbackBackfillChecked}
        rollingBack={actions.rollingBackTurn !== null}
        onClose={() => actions.setRollbackOnlyPlan(null)}
        onConfirm={actions.handleConfirmRollbackOnly}
      />

      {capturePrefill && (
        <Suspense fallback={null}>
          <QuickKnowledgeCaptureModal open={true} hubUrl={hubUrl} prefill={capturePrefill} bots={bots} onClose={handleCloseCaptureModal} onSaved={onRefresh} />
        </Suspense>
      )}
    </div>
  );
}

export const ConversationStage = memo(ConversationStageInner);
