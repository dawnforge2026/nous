import { useCallback, useMemo, useRef } from "react";
import { Upload } from "lucide-react";
import {
  buildForkRequest,
  buildRollbackResendPlan,
  canForkSessionAtTurn,
  executeRollbackAndResend,
  formatRollbackPartialFailureToast,
  formatRollbackResendSuccessToast,
  isSessionTurnActive,
  mergeReloadedSessionEvents,
  type ExecuteRollbackAndResendResult,
  type MergeReloadedEventsResult,
  type RollbackConfirmMode,
  type RollbackResendPlan,
  type RollbackRestoreSummary,
  type RollbackSessionPayload,
  type RollbackSessionResponse,
  type RollbackSkipReason,
  type SessionForkPayload,
} from "../lib/rollback-ux.js";
import { SessionPlanBar } from "./SessionPlanBar.js";
import { ConversationComposer } from "./conversation/ConversationComposer.js";
import { ConversationHeader } from "./conversation/ConversationHeader.js";
import { ConversationStreamList } from "./conversation/ConversationStreamList.js";
import {
  evaluateLiveRolloverEvent,
  extractBodyHeartbeats,
  filterDelegationChildSessions,
  groupChildReportsForTurn,
  highlightApprovalCommandLines,
  resolveSessionPropSyncAction,
  shouldReloadConversationEvents,
  type ConversationStageProps,
  type GroupedChildReport,
  type HighlightedCodeToken,
  type InspectorOpenContext,
  type LiveRolloverConsumptionDecision,
  type LiveRolloverEvent,
  type SessionPropSyncAction,
} from "./conversation/helpers.js";
import { useConversationActions } from "./conversation/useConversationActions.js";
import { useConversationStream } from "./conversation/useConversationStream.js";

export {
  buildForkRequest,
  buildRollbackResendPlan,
  canForkSessionAtTurn,
  evaluateLiveRolloverEvent,
  executeRollbackAndResend,
  extractBodyHeartbeats,
  filterDelegationChildSessions,
  formatRollbackPartialFailureToast,
  formatRollbackResendSuccessToast,
  groupChildReportsForTurn,
  highlightApprovalCommandLines,
  isSessionTurnActive,
  mergeReloadedSessionEvents,
  resolveSessionPropSyncAction,
  shouldReloadConversationEvents,
  type ConversationStageProps,
  type ExecuteRollbackAndResendResult,
  type GroupedChildReport,
  type HighlightedCodeToken,
  type InspectorOpenContext,
  type LiveRolloverConsumptionDecision,
  type LiveRolloverEvent,
  type MergeReloadedEventsResult,
  type RollbackConfirmMode,
  type RollbackResendPlan,
  type RollbackRestoreSummary,
  type RollbackSessionPayload,
  type RollbackSessionResponse,
  type RollbackSkipReason,
  type SessionForkPayload,
  type SessionPropSyncAction,
};

export function ConversationStage({
  hubUrl,
  theme = "light",
  session,
  bot,
  node,
  project,
  bots,
  nodes,
  workstreams = [],
  childSessions,
  liveText,
  liveThinking,
  eventTick,
  lastEventSessionId,
  reconnectTick,
  highlightTurnIndex = null,
  topBarLeftInset = 0,
  isMacOverlay = false,
  inspectorOpen = false,
  rolloverSegments,
  liveStepUsage = null,
  liveRolloverEvent = null,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onOpenFile,
  onClearHighlightTurn,
  onOpenBot,
  onOpenSession,
  onOpenWorkstream,
  onPromoteToWorkstream,
  pendingTakeovers = [],
  pendingDecisions = [],
  onOpenBrowserTakeover,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
}: ConversationStageProps) {
  const effectiveCwd = session.worktreePath || project?.repoPath || bot?.homeDir || "";
  const onCleanSessionResetRef = useRef<() => void>(() => undefined);

  const stream = useConversationStream({
    hubUrl,
    session,
    childSessions,
    liveText,
    liveThinking,
    eventTick,
    lastEventSessionId,
    reconnectTick,
    highlightTurnIndex,
    rolloverSegments,
    liveStepUsage,
    liveRolloverEvent,
    onConsumeLiveRollover,
    onSeamlessSessionRollover,
    onClearHighlightTurn,
    onOpenSession,
    onRefresh,
    onCleanSessionResetRef,
  });

  const actions = useConversationActions({
    hubUrl,
    session,
    bot,
    node,
    bots,
    effectiveCwd,
    isRunning: stream.isRunning,
    turns: stream.turns,
    activeStreamSessionId: stream.activeStreamSessionId,
    activeStreamSessionIdRef: stream.activeStreamSessionIdRef,
    rolloverChainRef: stream.rolloverChainRef,
    loadedEarlierRef: stream.loadedEarlierRef,
    userAtBottomRef: stream.userAtBottomRef,
    lastProcessedLiveRolloverKeyRef: stream.lastProcessedLiveRolloverKeyRef,
    setOptimisticMsg: stream.setOptimisticMsg,
    performSeamlessRolloverHandoff: stream.performSeamlessRolloverHandoff,
    onConsumeLiveRollover,
    onOpenSession,
    onRefresh,
    onOpenInspector,
    onCreateNewSessionForBot,
  });

  onCleanSessionResetRef.current = () => {
    actions.clearAllAttachments();
    actions.setEditingTurn(null);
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

  const handleOpenFile = useCallback(
    (filePath: string) => {
      if (onOpenFile) {
        onOpenFile(filePath);
      } else {
        onOpenInspector("files", { filePath });
      }
    },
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

  const sharedTurnProps = {
    hubUrl,
    theme,
    session,
    bot,
    bots,
    botById,
    nodeById,
    childSessionById,
    activeStreamSessionId: stream.activeStreamSessionId,
    flashedTurn: stream.flashedTurn,
    editingTurn: actions.editingTurn,
    setEditingTurn: actions.setEditingTurn,
    liveAttachesToLastTurn: stream.liveAttachesToLastTurn,
    lastTurnIndex: stream.lastTurn?.turnIndex ?? null,
    latestFinalTurnIndex: stream.latestFinalTurnIndex,
    isRunning: stream.isRunning,
    sending: actions.sending,
    rollingBackTurn: actions.rollingBackTurn,
    forking: actions.forking,
    runningElapsedMs: stream.runningElapsedMs,
    liveText,
    liveThinking,
    copiedKey: actions.copiedKey,
    cancellingTakeoverId: actions.cancellingTakeoverId,
    busyDecisionId: actions.busyDecisionId,
    liveTakeoverStatusById,
    liveDecisionById,
    resolveBotIdForChildReport,
    onOpenInspector,
    onOpenFile: handleOpenFile,
    onOpenBrowserTakeover,
    onCopyText: actions.handleCopyText,
    onQuickReply: actions.handleQuickReply,
    onResolveApproval: actions.handleResolveApproval,
    onCancelTakeover: actions.handleCancelTakeover,
    onAnswerDecision: actions.handleAnswerDecision,
    onDismissDecision: actions.handleDismissDecision,
    onInlineRollback: actions.handleInlineRollback,
    onForkFromTurn: actions.openForkModal,
    onRollbackAndResend: actions.handleRollbackAndResend,
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
        background: "var(--bg-canvas)",
        position: "relative",
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          actions.setDragHoverActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) actions.setDragHoverActive(false);
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          actions.setDragHoverActive(false);
          void actions.handleUploadFiles(e.dataTransfer.files);
        }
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

      <ConversationHeader
        session={session}
        bot={bot}
        node={node}
        project={project}
        activeStreamSessionId={stream.activeStreamSessionId}
        topBarLeftInset={topBarLeftInset}
        isMacOverlay={isMacOverlay}
        inspectorOpen={inspectorOpen}
        editingTitle={actions.editingTitle}
        setEditingTitle={actions.setEditingTitle}
        titleDraft={actions.titleDraft}
        setTitleDraft={actions.setTitleDraft}
        onSaveTitle={actions.handleSaveTitle}
        linkedWorkstream={linkedWorkstream}
        selectableWorkstreams={selectableWorkstreams}
        delegationChildCount={stream.delegationChildSessions.length}
        workstreamModalOpen={actions.workstreamModalOpen}
        setWorkstreamModalOpen={actions.setWorkstreamModalOpen}
        wsDraftId={actions.wsDraftId}
        setWsDraftId={actions.setWsDraftId}
        wsDraftStageTag={actions.wsDraftStageTag}
        setWsDraftStageTag={actions.setWsDraftStageTag}
        wsDraftContextMode={actions.wsDraftContextMode}
        setWsDraftContextMode={actions.setWsDraftContextMode}
        wsIncludeSubtree={actions.wsIncludeSubtree}
        setWsIncludeSubtree={actions.setWsIncludeSubtree}
        savingWsLink={actions.savingWsLink}
        onOpenWorkstreamModal={actions.openWorkstreamModal}
        onSaveWorkstreamLink={actions.handleSaveWorkstreamLink}
        onDetachWorkstream={actions.handleDetachWorkstream}
        forkModalOpen={actions.forkModalOpen}
        setForkModalOpen={actions.setForkModalOpen}
        forkTargetTurn={actions.forkTargetTurn}
        forkTitleDraft={actions.forkTitleDraft}
        setForkTitleDraft={actions.setForkTitleDraft}
        forkCloneWorktree={actions.forkCloneWorktree}
        setForkCloneWorktree={actions.setForkCloneWorktree}
        forkBranchDraft={actions.forkBranchDraft}
        setForkBranchDraft={actions.setForkBranchDraft}
        forkIncludeUncommitted={actions.forkIncludeUncommitted}
        setForkIncludeUncommitted={actions.setForkIncludeUncommitted}
        forking={actions.forking}
        onOpenForkModal={actions.openForkModal}
        onConfirmFork={actions.handleConfirmFork}
        contextWaterLevel={stream.contextWaterLevel}
        rolloverChainInfo={stream.rolloverChainInfo}
        effectiveRolloverCount={stream.effectiveRolloverCount}
        rolloverBadgeLabel={stream.rolloverBadgeLabel}
        onOpenBot={onOpenBot}
        onOpenSession={onOpenSession}
        onOpenWorkstream={onOpenWorkstream}
        onPromoteToWorkstream={onPromoteToWorkstream}
        onOpenInspector={onOpenInspector}
      />

      <ConversationStreamList
        scrollContainerRef={stream.scrollContainerRef}
        onContainerScroll={stream.handleContainerScroll}
        showScrollBottomBtn={stream.showScrollBottomBtn}
        onScrollToBottom={stream.scrollToBottom}
        theme={theme}
        session={session}
        bot={bot}
        node={node}
        project={project}
        effectiveCwd={effectiveCwd}
        pasteShortcutLabel={actions.pasteShortcutLabel}
        activeStreamSessionId={stream.activeStreamSessionId}
        isViewingOlderSegment={stream.rolloverChainInfo.isViewingOlderSegment}
        unloadedPriorGenerationsCount={stream.unloadedPriorGenerations.length}
        loadingPriorGen={stream.loadingPriorGen}
        unloadedPriorAnchorLabel={stream.unloadedPriorAnchorLabel}
        onLoadPriorGeneration={() => stream.handleLoadPriorGeneration()}
        priorSegmentTimelines={stream.priorSegmentTimelines}
        priorChainGenerations={stream.priorChainGenerations}
        currentChainGen={stream.currentChainGen}
        resolveRolloverDividerMeta={stream.resolveRolloverDividerMeta}
        hasMoreEvents={stream.hasMoreEvents}
        loadingEvents={stream.loadingEvents}
        loadingEarlierEvents={stream.loadingEarlierEvents}
        onLoadEarlierEvents={stream.handleLoadEarlierEvents}
        eventsLength={stream.events.length}
        loadedPriorSegmentsLength={stream.loadedPriorSegments.length}
        turns={stream.turns}
        eventsByTurn={stream.eventsByTurn}
        optimisticMsg={stream.optimisticMsg}
        hasLiveStream={stream.hasLiveStream}
        liveAttachesToLastTurn={stream.liveAttachesToLastTurn}
        liveText={liveText}
        liveThinking={liveThinking}
        runningElapsedMs={stream.runningElapsedMs}
        onOpenFile={handleOpenFile}
        sharedTurnProps={sharedTurnProps}
      />

      {/* Sticky Micro-Level SessionPlanBar directly above the Composer (PR-B-1) */}
      <SessionPlanBar plan={session.latestPlan} sessionStatus={session.status} />

      <ConversationComposer
        session={session}
        isRunning={stream.isRunning}
        sending={actions.sending}
        isViewingOlderSegment={stream.rolloverChainInfo.isViewingOlderSegment}
        prompt={actions.prompt}
        setPromptState={actions.setPromptState}
        setPromptProgrammatically={actions.setPromptProgrammatically}
        syncTextareaHeight={actions.syncTextareaHeight}
        textareaRef={actions.textareaRef}
        fileInputRef={actions.fileInputRef}
        attachments={actions.attachments}
        onRemoveAttachment={actions.removeAttachmentById}
        onUploadFiles={actions.handleUploadFiles}
        onPaste={actions.handlePaste}
        matchedSlashCommands={actions.matchedSlashCommands}
        showSlashHints={actions.showSlashHints}
        slashActiveIdx={actions.slashActiveIdx}
        setSlashActiveIdx={actions.setSlashActiveIdx}
        executeSlashCommand={actions.executeSlashCommand}
        modelGroups={actions.modelGroups}
        customModelInput={actions.customModelInput}
        setCustomModelInput={actions.setCustomModelInput}
        onSwitchModel={actions.handleSwitchModel}
        permissionLevel={actions.permissionLevel}
        setPermissionLevel={actions.setPermissionLevel}
        botPermissionCeiling={actions.botPermissionCeiling}
        botPermissionBadgeShortLabel={actions.botPermissionBadge.shortLabel}
        pasteShortcutLabel={actions.pasteShortcutLabel}
        onCancel={actions.handleCancel}
        onSendOrSteer={actions.handleSendOrSteer}
      />
    </div>
  );
}
