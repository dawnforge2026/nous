import type {
  AcpPermissionPolicy,
  ActiveRunReport,
  AgentAnomaly,
  AgentAnomalyStatus,
  AgentAnomalySummary,
  ApprovalDecision,
  ApprovalGrantRecord,
  ApprovalRequest,
  ApprovalRulesConfigInput,
  BrowserProfileMeta,
  BrowserProfileMetaUpsert,
  BrowserTakeoverRecord,
  BulkSessionsResult,
  CanonicalTurnEvent,
  ChildReportMeta,
  ClientDeviceRecord,
  ClientDeviceScope,
  CostBudgetCreateInput,
  CostBudgetRecord,
  CostBudgetScopeType,
  CostBudgetStatusResponse,
  CostBudgetUpdateInput,
  CowStrategy,
  CronJob,
  CronRunHistoryItem,
  CronScheduleMode,
  DecisionRequestRecord,
  DelegationWakePolicy,
  DevicePushChannelSummary,
  EffortLevel,
  ExternalDelegationRecord,
  ExternalDelegationScope,
  FailoverErrorClass,
  FailoverPolicy,
  FallbackProviderTarget,
  HubHookRunRecord,
  HubHookSummaryStats,
  KnowledgeAttributionEvent,
  KnowledgeItemUtility,
  KnowledgeReflectionRun,
  LifecycleAction,
  LifecycleDrainActiveJob,
  LifecycleReportStatus,
  LifecycleSourceKind,
  LifecycleTerminalReportStatus,
  LiveStateBoard,
  McpServerConfig,
  McpToolGroup,
  MemoryCardCategory,
  MemoryCardScope,
  MemoryConsolidationRun,
  MobilePushEventKind,
  NodeCapabilities,
  ObservatoryOverview,
  OutboundResponse,
  OutboxLane,
  ParentWakeupMode,
  PendingLifecycleReportRecord,
  PermissionLevel,
  Platform,
  PluginKvRecord,
  PluginSnapshotRecord,
  PluginStateRecord,
  ProjectCreateInput,
  ProjectRecord,
  ProjectUpdateInput,
  ProviderHealthEntry,
  QueuedTurnItem,
  RelayPeerRecord,
  RollbackSkipReason,
  RolloverChainResponse,
  SessionArchivePreview,
  SessionContextMode,
  SessionPermissionMode,
  SessionQueueState,
  SessionRaceRecord,
  SessionRaceStatus,
  SessionWorktreeRecord,
  SkillDraft,
  SkillDraftKind,
  SkillDraftMode,
  SkillDraftQualityReport,
  SkillDraftSourceKind,
  SkillDraftStatus,
  SkillSeed,
  SkillSeedCreateInput,
  SkillSeedStatus,
  SubagentSummaryRecord,
  SyncEntityType,
  SyncOp,
  TaskTraceResponse,
  TerminalAttentionRecord,
  TerminalStatusEntry,
  TurnBookmark,
  UpsertDevicePushChannelInput,
  WorkstreamCreateInput,
  WorkstreamDoc,
  WorkstreamDocSummary,
  WorkstreamDocUpsertInput,
  WorkstreamRecord,
  WorkstreamSearchHit,
  WorkstreamUpdateInput,
  WorktreeRecord,
  WorktreeRecordStatus,
  WorkflowRun,
} from "@nous/protocol";
import type { CoreDatabase } from "./database.js";
import { CoreEventBus, type DurableEventBroadcast } from "./event-bus.js";
import {
  AgentAnomalyEngine,
  DEFAULT_AGENT_ANOMALY_THRESHOLDS,
  type AgentAnomalyListFilter,
  type AgentAnomalyScanOptions,
  type AgentAnomalyScanResult,
} from "./orchestrator/anomaly-engine.js";
import {
  ApprovalGrantService,
  type UpsertApprovalGrantParams,
} from "./orchestrator/approval-grants.js";
import {
  BookmarksTagsService,
  type BulkOperateSessionsParams,
  type DeleteTurnBookmarkParams,
  type ListTurnBookmarksOptions,
  type UpsertTurnBookmarkParams,
} from "./orchestrator/bookmarks-tags.js";
import { BotProjectService } from "./orchestrator/bots-projects.js";
import { BrowserTakeoverService } from "./orchestrator/browser-takeovers.js";
import {
  ChannelCronDraftService,
  type CancelOneShotWakeupResult,
  type CancelOneShotWakeupScope,
} from "./orchestrator/channels-cron-drafts.js";
import {
  DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS,
  SessionCompletionCallbackService,
  type FederationCallbackDeliveryBody,
  type FederationNotifyCallbackOutboxPayload,
  type PendingAsyncContinuationReason,
  type PendingAsyncContinuationResult,
  type RegisterSessionCompletionCallbackParams,
  type SessionCompletionCallbackRecord,
} from "./orchestrator/completion-callbacks.js";
import { OrchestratorContext } from "./orchestrator/context.js";
import {
  CostBudgetService,
  getUtcWindowBounds,
  type TriggeredBudgetAlert,
  type TurnBudgetEvaluation,
} from "./orchestrator/cost-budgets.js";
import { DecisionService } from "./orchestrator/decisions.js";
import { DelegationService } from "./orchestrator/delegations.js";
import {
  ExternalDelegationService,
  generateExternalCallbackToken,
  hashExternalCallbackToken,
  verifyExternalCallbackTokenHash,
  type CreateExternalDelegationParams,
  type CreateExternalDelegationResult,
  type ExternalDelegationsSummaryCounts,
  type ListExternalDelegationsFilter,
  type UpdateExternalDelegationParams,
  type UpdateExternalDelegationResult,
} from "./orchestrator/external-delegations.js";
import {
  FailoverService,
  type ApplyFailoverTransitionParams,
  type ApplyFailoverTransitionResult,
  type CircuitResetFilter,
  type CircuitTargetKey,
  type FailoverDecision,
  type RecordAcpExtensionParams,
  type RecordAcpExtensionResult,
} from "./orchestrator/failover.js";
import {
  HistorySearchService,
  type GlobalSearchEntityType,
  type GlobalSearchHit,
  type GlobalSearchOptions,
} from "./orchestrator/history-search.js";
import { HooksAndRelayService } from "./orchestrator/hooks.js";
import { LifecycleReportService } from "./orchestrator/lifecycle.js";
import {
  DEFAULT_SYNC_CHANGELOG_MAX_AGE_MS,
  DEFAULT_SYNC_CHANGELOG_MAX_ROWS,
  hashClientDeviceToken,
  MobileDevicesSyncService,
  type ClientDeviceListFilter,
  type DevicePushChannelInternalRecord,
  type RegisterClientDeviceParams,
  type SyncDeltaQueryResult,
  type SyncWatermarks,
  type UpdateClientDeviceParams,
} from "./orchestrator/mobile-devices-sync.js";
import { NodeService } from "./orchestrator/nodes.js";
import { ObservatoryService } from "./orchestrator/observatory.js";
import { OutboxService } from "./orchestrator/outbox.js";
import { RolloverService } from "./orchestrator/rollover.js";
import { SessionControlService } from "./orchestrator/session-control.js";
import {
  SessionDerivedStateService,
  computeSessionDerivedState,
  type SessionDerivedStateResult,
  type SessionDerivedStateSignals,
} from "./orchestrator/session-derived-state.js";
import { SessionForkService } from "./orchestrator/session-fork.js";
import {
  SessionQueueService,
  type EnqueueTurnParams,
  type UpdateQueuedTurnParams,
} from "./orchestrator/session-queue.js";
import {
  SessionRaceService,
  generateRandomizedBlindAliases,
  type CreateRaceLaneInput,
  type CreateRaceParams,
  type ListRacesFilter,
} from "./orchestrator/session-races.js";
import {
  WorkflowRunService,
  type CreateWorkflowRunParams,
  type HookCooldownAcquireResult,
  type ListWorkflowRunsFilter,
  type ResetStagesForLoopBackResult,
  type UpdateWorkflowStageRunPatch,
  type WorkflowRunStageMatch,
  type WorkflowRunWithSnapshot,
} from "./orchestrator/workflow-runs.js";
import {
  SessionTitleService,
  deriveGoalSessionTitle,
  deriveTitleFromContinuityBrief,
  deriveTitleFromDelegationPrompts,
  deriveTitleFromPlanSnapshot,
  isWeakOrCasualSessionTitle,
  type SessionTitleAutoTrigger,
} from "./orchestrator/session-title.js";
import {
  SessionWorktreeService,
  type RelatedSessionWorkspaceCandidate,
  type UpsertSessionWorktreeParams,
  type UpsertSessionWorktreeResult,
} from "./orchestrator/session-worktrees.js";
import { SessionService } from "./orchestrator/sessions.js";
import { TerminalAttentionService } from "./orchestrator/terminal-attention.js";
import { TraceService } from "./orchestrator/traces.js";
import { classifyTurnWakeParentCaller, TurnService } from "./orchestrator/turns.js";
import {
  DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
  type AffectedBatchParent,
  type AnswerDecisionParams,
  type AnswerDecisionResult,
  type BotRecord,
  type BrowserTakeoverListFilter,
  type ChannelBindingRecord,
  type CoreOrchestratorOptions,
  type CreateBrowserTakeoverParams,
  type CreateDecisionRequestParams,
  type DecisionListFilter,
  type DelegationBatchRecord,
  type DismissDecisionParams,
  type FailedJobSummary,
  type ForkSessionParams,
  type ForkSessionResult,
  type HookRunListFilter,
  type HookRunListResult,
  type JobRecord,
  type JobsAutoDismissedNotification,
  type ListSessionEventsOptions,
  type ListSubagentEventsOptions,
  type ListSubagentEventsResult,
  type LiveStepUsage,
  type NodeRecord,
  type NodeTelemetryUpdate,
  type ObservatoryQueryOptions,
  type OutboxEffectRow,
  type PairRelayPeerParams,
  type PendingApprovalSummary,
  type PendingBrowserTakeoverFilter,
  type PendingChildReport,
  type PendingSteerRecoveryRecord,
  type ReconcileNodeRunsOptions,
  type ReconcileSummary,
  type ReconcileTerminalStatusOptions,
  type ReconcileTerminalStatusResult,
  type RecordHookRunParams,
  type RelayPeerListFilter,
  type UpdateRelayPeerParams,
  type ResolveBrowserTakeoverParams,
  type ResolveBrowserTakeoverResult,
  type UpdateBrowserTakeoverHandoffParams,
  type RolloverAssessment,
  type SessionLifecycleEvent,
  type SessionMetricsUpdatedNotification,
  type SessionRecord,
  type SessionSearchHit,
  type SubmitTurnParams,
  type SubmitTurnResult,
  type TerminalAttentionListFilter,
  type UnconsumedSteerRecord,
} from "./orchestrator/types.js";
import {
  buildMemoryCardStatKey,
  MemoryStatsService,
  type DeleteMemoryCardStatParams,
  type ListMemoryCardStatsFilter,
  type ListMemoryConsolidationRunsFilter,
  type MemoryCardStatRecord,
  type RecordMemoryCardHitParams,
  type RecordMemoryConsolidationRunParams,
} from "./orchestrator/memory-stats.js";
import {
  KnowledgeV2StoreService,
  type GetKnowledgeItemUtilitiesFilter,
  type KnowledgeChunkDocKind,
  type KnowledgeChunkFtsMatch,
  type KnowledgeChunkRecord,
  type KnowledgeChunkUpsertInput,
  type KnowledgeEmbeddingRecord,
  type KnowledgeEmbeddingUpsertInput,
  type ListKnowledgeAttributionFilter,
  type ListLiveStateBoardsFilter,
  type ListSkillSeedsFilter,
  type RecentSessionEventSnippet,
  type RecordKnowledgeAttributionEventParams,
  type RecordKnowledgeReflectionRunParams,
  type UpdateTurnAttributionOutcomeParams,
  type UpsertLiveStateBoardParams,
} from "./orchestrator/knowledge-v2.js";
import { WorkstreamService } from "./orchestrator/workstreams.js";
import {
  PluginStoreService,
  type UpsertPluginSnapshotParams,
  type UpsertPluginStateParams,
} from "./orchestrator/plugins.js";
import {
  CollabRoomStoreService,
  type CollabRoomMemberLookup,
  type CollabRoomSummary,
  type CollabRoomTaskExecutionLookup,
  type ListCollabPostsFilter,
  type ListCollabRoomsFilter,
  type UpdateCollabRoomPatch,
} from "./orchestrator/collab-rooms.js";
import type { CollabRoomState, StallWatchdogState } from "@nous/collab-core";
import type {
  CollabBoardPost,
  CollabCouncilStage,
  CollabGoalBlackboard,
  CollabMemberRecord,
  CollabMemberState,
  CollabMemberUsage,
  CollabRoomKind,
  CollabRoomRecord,
  CollabRoomStatus,
  CollabTaskNode,
} from "@nous/protocol";

export * from "./orchestrator/types.js";
export { classifyTurnWakeParentCaller };
export {
  ProviderCircuitBreaker,
  classifyFallbackErrorText,
  evaluateFailoverDecision,
  mergeBotFailoverConfig,
  parseBotFailoverConfig,
  sanitizeAcpExtensionForPersistence,
  selectNextFallbackTarget,
  type ApplyFailoverTransitionParams,
  type ApplyFailoverTransitionResult,
  type BotFailoverConfig,
  type CircuitResetFilter,
  type CircuitTargetKey,
  type EvaluateFailoverInput,
  type FailoverDecision,
  type RecordAcpExtensionParams,
  type RecordAcpExtensionResult,
} from "./orchestrator/failover.js";
export {
  DEFAULT_AGENT_ANOMALY_THRESHOLDS,
  type AgentAnomalyListFilter,
  type AgentAnomalyScanOptions,
  type AgentAnomalyScanResult,
} from "./orchestrator/anomaly-engine.js";
export {
  computeSessionDerivedState,
  type SessionDerivedStateResult,
  type SessionDerivedStateSignals,
} from "./orchestrator/session-derived-state.js";
export {
  deriveGoalSessionTitle,
  deriveTitleFromContinuityBrief,
  deriveTitleFromDelegationPrompts,
  deriveTitleFromPlanSnapshot,
  isWeakOrCasualSessionTitle,
  type SessionTitleAutoTrigger,
} from "./orchestrator/session-title.js";
export {
  type RelatedSessionWorkspaceCandidate,
  type UpsertSessionWorktreeParams,
  type UpsertSessionWorktreeResult,
} from "./orchestrator/session-worktrees.js";
export {
  type EnqueueTurnParams,
  type UpdateQueuedTurnParams,
} from "./orchestrator/session-queue.js";
export {
  type UpsertApprovalGrantParams,
} from "./orchestrator/approval-grants.js";
export {
  generateRandomizedBlindAliases,
  type CreateRaceLaneInput,
  type CreateRaceParams,
  type ListRacesFilter,
} from "./orchestrator/session-races.js";
export {
  WorkflowRunService,
  type CreateWorkflowRunParams,
  type HookCooldownAcquireResult,
  type ListWorkflowRunsFilter,
  type ResetStagesForLoopBackResult,
  type UpdateWorkflowStageRunPatch,
  type WorkflowRunStageMatch,
  type WorkflowRunWithSnapshot,
} from "./orchestrator/workflow-runs.js";
export {
  PluginStoreService,
  type UpsertPluginSnapshotParams,
  type UpsertPluginStateParams,
} from "./orchestrator/plugins.js";
export {
  CollabRoomStoreService,
  type CollabRoomMemberLookup,
  type CollabRoomSummary,
  type CollabRoomTaskExecutionLookup,
  type ListCollabPostsFilter,
  type ListCollabRoomsFilter,
  type UpdateCollabRoomPatch,
} from "./orchestrator/collab-rooms.js";
export {
  DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS,
  type FederationCallbackDeliveryBody,
  type FederationNotifyCallbackOutboxPayload,
  type PendingAsyncContinuationReason,
  type PendingAsyncContinuationResult,
  type RegisterSessionCompletionCallbackParams,
  type SessionCompletionCallbackRecord,
} from "./orchestrator/completion-callbacks.js";
export {
  generateExternalCallbackToken,
  hashExternalCallbackToken,
  verifyExternalCallbackTokenHash,
  type CreateExternalDelegationParams,
  type CreateExternalDelegationResult,
  type ExternalDelegationsSummaryCounts,
  type FederationCancelRemoteOutboxPayload,
  type ListExternalDelegationsFilter,
  type UpdateExternalDelegationParams,
  type UpdateExternalDelegationResult,
} from "./orchestrator/external-delegations.js";
export {
  parseHistorySearchQuery,
  type GlobalSearchEntityType,
  type GlobalSearchHit,
  type GlobalSearchOptions,
  type ParsedHistoryQueryTerm,
  type ParsedHistorySearchQuery,
} from "./orchestrator/history-search.js";
export {
  DEFAULT_SYNC_CHANGELOG_MAX_AGE_MS,
  DEFAULT_SYNC_CHANGELOG_MAX_ROWS,
  hashClientDeviceToken,
  type ClientDeviceListFilter,
  type DevicePushChannelInternalRecord,
  type RegisterClientDeviceParams,
  type SyncDeltaQueryResult,
  type SyncWatermarks,
  type UpdateClientDeviceParams,
} from "./orchestrator/mobile-devices-sync.js";
export {
  getUtcWindowBounds,
  type TriggeredBudgetAlert,
  type TurnBudgetEvaluation,
} from "./orchestrator/cost-budgets.js";
export {
  buildMemoryCardStatKey,
  type DeleteMemoryCardStatParams,
  type ListMemoryCardStatsFilter,
  type ListMemoryConsolidationRunsFilter,
  type MemoryCardStatRecord,
  type RecordMemoryCardHitParams,
  type RecordMemoryConsolidationRunParams,
} from "./orchestrator/memory-stats.js";
export {
  narrowPermissionLevel,
  normalizeComparableWorkspacePath,
  cleanSessionPreviewText,
  sanitizeSessionTitle,
  deriveAutoSessionTitle,
  normalizeObservatoryToolName,
  classifyObservatoryToolCategory,
  resolveRolloverStepThresholds,
} from "./orchestrator/helpers.js";

/**
 * Hub Orchestrator + EventSink:
 * - Single SQLite WAL transaction commits events, projections, command receipts, and outbox effects.
 * - Enforces generation fencing, idempotency, delegation/cycle/budget guardrails, and reconnect reconciliation.
 * - Thin facade delegating cohesive domain logic to modular services under `./orchestrator/`.
 */
export class CoreOrchestrator {
  private readonly ctx: OrchestratorContext;
  private readonly nodes: NodeService;
  private readonly botsProjects: BotProjectService;
  private readonly workstreams: WorkstreamService;
  private readonly delegations: DelegationService;
  private readonly externalDelegations: ExternalDelegationService;
  private readonly completionCallbacks: SessionCompletionCallbackService;
  private readonly sessions: SessionService;
  private readonly sessionDerivedState: SessionDerivedStateService;
  private readonly sessionTitle: SessionTitleService;
  private readonly rollover: RolloverService;
  private readonly turns: TurnService;
  private readonly sessionControl: SessionControlService;
  private readonly sessionFork: SessionForkService;
  private readonly sessionQueue: SessionQueueService;
  private readonly sessionRaces: SessionRaceService;
  private readonly sessionWorktrees: SessionWorktreeService;
  private readonly historySearch: HistorySearchService;
  private readonly channelsCronDrafts: ChannelCronDraftService;
  private readonly outbox: OutboxService;
  private readonly traces: TraceService;
  private readonly observatory: ObservatoryService;
  private readonly anomalies: AgentAnomalyEngine;
  private readonly browserTakeovers: BrowserTakeoverService;
  private readonly approvalGrants: ApprovalGrantService;
  private readonly decisions: DecisionService;
  private readonly lifecycle: LifecycleReportService;
  private readonly failover: FailoverService;
  private readonly terminalAttention: TerminalAttentionService;
  private readonly hooksAndRelay: HooksAndRelayService;
  private readonly mobileDevicesSync: MobileDevicesSyncService;
  private readonly costBudgets: CostBudgetService;
  private readonly memoryStats: MemoryStatsService;
  private readonly knowledgeV2: KnowledgeV2StoreService;
  private readonly bookmarksTags: BookmarksTagsService;
  private readonly workflowRuns: WorkflowRunService;
  private readonly plugins: PluginStoreService;
  private readonly collabRooms: CollabRoomStoreService;
  private readonly sessionLifecycleListeners = new Set<(evt: SessionLifecycleEvent) => void>();

  private get liveStepUsageBySession() {
    return this.ctx.liveStepUsageBySession;
  }

  constructor(
    coreDb: CoreDatabase,
    public readonly eventBus: CoreEventBus = new CoreEventBus(),
    options: CoreOrchestratorOptions = {},
  ) {
    this.ctx = new OrchestratorContext(coreDb, eventBus, options);
    this.nodes = new NodeService(this.ctx, {
      advanceOpenBatchesForDisruptedChildInTx: (childSessionId, reason, opts) => this.delegations.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason, opts),
      collectDescendantSessionIds: (seedIds) => this.sessions.collectDescendantSessionIds(seedIds),
      deleteSessionIdsInTx: (sessionIds) => this.sessions.deleteSessionIdsInTx(sessionIds),
      enqueueUnconsumedSteersForRecoveryInTx: (sessionId, opts) => this.turns.enqueueUnconsumedSteersForRecoveryInTx(sessionId, opts),
      getBot: (botId) => this.botsProjects.getBot(botId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      mergeAffectedBatchParents: (entries) => this.delegations.mergeAffectedBatchParents(entries),
    });
    this.botsProjects = new BotProjectService(this.ctx, {
      advanceOpenBatchesForDisruptedChildInTx: (childSessionId, reason, opts) => this.delegations.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason, opts),
      collectDescendantSessionIds: (seedIds) => this.sessions.collectDescendantSessionIds(seedIds),
      deleteSessionIdsInTx: (sessionIds) => this.sessions.deleteSessionIdsInTx(sessionIds),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      mergeAffectedBatchParents: (entries) => this.delegations.mergeAffectedBatchParents(entries),
    });
    this.workstreams = new WorkstreamService(this.ctx, {
      getBotByNameOrId: (idOrName) => this.botsProjects.getBotByNameOrId(idOrName),
    });
    this.delegations = new DelegationService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.externalDelegations = new ExternalDelegationService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
    });
    this.completionCallbacks = new SessionCompletionCallbackService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.sessions = new SessionService(this.ctx, {
      advanceOpenBatchesForDisruptedChildInTx: (childSessionId, reason, opts) => this.delegations.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason, opts),
      attachDerivedStates: (sessions) => this.sessionDerivedState.attachDerivedStates(sessions),
      clearPrimarySessionWorktreeInTx: (sessionId) => this.sessionWorktrees.clearPrimaryInTx(sessionId),
      computeEffectiveToolGroups: (bot) => this.botsProjects.computeEffectiveToolGroups(bot),
      getBot: (botId) => this.botsProjects.getBot(botId),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getProject: (id) => this.botsProjects.getProject(id),
      getSessionEffectivePermission: (sessionId) => this.turns.getSessionEffectivePermission(sessionId),
      getSessionEffectivePermissionMode: (sessionId) => this.turns.getSessionEffectivePermissionMode(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
      getWorktree: (id) => this.workstreams.getWorktree(id),
      listChannelBindingsBySession: (sessionId) => this.channelsCronDrafts.listChannelBindingsBySession(sessionId),
      mergeAffectedBatchParents: (entries) => this.delegations.mergeAffectedBatchParents(entries),
      recordInitialTitleUpdateInTx: (session, title, locked, now) =>
        this.sessionTitle.recordTitleUpdateEventInTx(session, title, {
          source: "initial",
          locked,
          now,
        }),
      recordManualTitleUpdateInTx: (session, nextTitle, now) =>
        this.sessionTitle.recordTitleUpdateEventInTx(session, nextTitle, {
          source: "manual",
          locked: nextTitle !== null,
          now,
        }),
      upsertSessionWorktreeInTx: (params) => this.sessionWorktrees.upsertSessionWorktreeInTx(params),
    });
    this.sessionDerivedState = new SessionDerivedStateService(this.ctx, {
      listPendingApprovals: (limit) => this.turns.listPendingApprovals(limit),
    });
    this.sessionTitle = new SessionTitleService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
    });
    this.sessionWorktrees = new SessionWorktreeService(this.ctx, {
      collectDescendantSessionIds: (seedIds) => this.sessions.collectDescendantSessionIds(seedIds),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getProject: (id) => this.botsProjects.getProject(id),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getWorktree: (id) => this.workstreams.getWorktree(id),
      listProjects: () => this.botsProjects.listProjects(),
      listSessionsByWorkstream: (workstreamId) => this.sessions.listSessionsByWorkstream(workstreamId),
      listWorktrees: (opts) => this.workstreams.listWorktrees(opts),
    });
    this.rollover = new RolloverService(this.ctx, {
      computeEffectiveToolGroups: (bot) => this.botsProjects.computeEffectiveToolGroups(bot),
      getBot: (botId) => this.botsProjects.getBot(botId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
      isNonOwnerLockedSession: (sessionId) => this.sessions.isNonOwnerLockedSession(sessionId),
      listSessionEvents: (sessionId, limitOrOpts, beforeSeqArg) => this.historySearch.listSessionEvents(sessionId, limitOrOpts, beforeSeqArg),
      maybeAutoEvolveTitleInTx: (params) => this.sessionTitle.maybeAutoEvolveTitleInTx(params),
    });
    this.turns = new TurnService(this.ctx, {
      assessRollover: (sessionId) => this.assessRollover(sessionId),
      getBot: (botId) => this.getBot(botId),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getRootTreeTokenUsage: (rootSessionId) => this.getRootTreeTokenUsage(rootSessionId),
      getSession: (sessionId) => this.getSession(sessionId),
      isNonOwnerLockedSession: (sessionId) => this.sessions.isNonOwnerLockedSession(sessionId),
      maybeAutoEvolveTitleInTx: (params) => this.sessionTitle.maybeAutoEvolveTitleInTx(params),
      prepareContinuityBrief: (sessionId, opts) => this.prepareContinuityBrief(sessionId, opts),
      recordAcpExtensionEvent: (params) => this.failover.recordAcpExtensionEvent(params),
      recordProviderSuccess: (target, now) => this.failover.recordProviderSuccess(target, now),
      rolloverSessionInTx: (params) => this.rollover.rolloverSessionInTx(params),
      submitTurn: (params) => this.submitTurn(params),
      registerSessionCompletionCallbackInTx: (params) => this.completionCallbacks.registerInTx(params),
      evaluateTurnBudgets: (params) => this.costBudgets.evaluateTurnBudgets(params),
    });
    this.sessionControl = new SessionControlService(this.ctx, {
      advanceOpenBatchesForDisruptedChildInTx: (childSessionId, reason, opts) => this.delegations.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason, opts),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      mergeAffectedBatchParents: (entries) => this.delegations.mergeAffectedBatchParents(entries),
    });
    this.sessionFork = new SessionForkService(this.ctx, {
      computeEffectiveToolGroups: (bot) => this.botsProjects.computeEffectiveToolGroups(bot),
      getBot: (botId) => this.botsProjects.getBot(botId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getSessionEffectivePermission: (sessionId) => this.turns.getSessionEffectivePermission(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
      isNonOwnerLockedSession: (sessionId) => this.sessions.isNonOwnerLockedSession(sessionId),
      isReadOnlyOrNonOwnerSession: (sessionId) => this.sessions.isReadOnlyOrNonOwnerSession(sessionId),
    });
    this.sessionQueue = new SessionQueueService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.sessionRaces = new SessionRaceService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      attachDerivedStates: (sessions) => this.sessionDerivedState.attachDerivedStates(sessions),
    });
    this.historySearch = new HistorySearchService(this.ctx);
    this.channelsCronDrafts = new ChannelCronDraftService(this.ctx);
    this.outbox = new OutboxService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.traces = new TraceService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
      listExternalDelegationsForTrace: (opts) => this.externalDelegations.listForTrace(opts),
    });
    this.observatory = new ObservatoryService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getBotByNameOrId: (idOrName) => this.botsProjects.getBotByNameOrId(idOrName),
      listNodes: () => this.nodes.listNodes(),
    });
    this.anomalies = new AgentAnomalyEngine(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getBotByNameOrId: (idOrName) => this.botsProjects.getBotByNameOrId(idOrName),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.browserTakeovers = new BrowserTakeoverService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.approvalGrants = new ApprovalGrantService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.decisions = new DecisionService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.lifecycle = new LifecycleReportService(this.ctx);
    this.failover = new FailoverService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getNode: (nodeId) => this.nodes.getNode(nodeId),
      getSession: (sessionId) => this.sessions.getSession(sessionId),
    });
    this.terminalAttention = new TerminalAttentionService(this.ctx);
    this.hooksAndRelay = new HooksAndRelayService(this.ctx);
    this.mobileDevicesSync = new MobileDevicesSyncService(this.ctx);
    this.costBudgets = new CostBudgetService(this.ctx, {
      getBot: (botId) => this.botsProjects.getBot(botId),
      getBotByNameOrId: (idOrName) => this.botsProjects.getBotByNameOrId(idOrName),
      getWorkstream: (id) => this.workstreams.getWorkstream(id),
    });
    this.memoryStats = new MemoryStatsService(this.ctx);
    this.knowledgeV2 = new KnowledgeV2StoreService(this.ctx);
    this.bookmarksTags = new BookmarksTagsService(this.ctx, {
      getSession: (sessionId) => this.sessions.getSession(sessionId),
      updateSession: (sessionId, patch) => this.updateSession(sessionId, patch),
      deleteSession: (sessionId) => this.deleteSession(sessionId),
      cancelPendingWakeupsForSessions: (sessionIds) =>
        this.channelsCronDrafts.cancelPendingWakeupsForSessions(sessionIds),
    });
    this.workflowRuns = new WorkflowRunService(this.ctx);
    this.plugins = new PluginStoreService(this.ctx);
    this.collabRooms = new CollabRoomStoreService(this.ctx);
    this.backfillAutoSessionTitles();
  }

  public onJobsAutoDismissed(
    listener: (info: JobsAutoDismissedNotification) => void,
  ): () => void {
    return this.ctx.onJobsAutoDismissed(listener);
  }

  public onSessionMetricsUpdated(
    listener: (info: SessionMetricsUpdatedNotification) => void,
  ): () => void {
    return this.ctx.onSessionMetricsUpdated(listener);
  }

  public onOutboxEnqueued(listener: (lane: OutboxLane) => void): () => void {
    return this.ctx.onOutboxEnqueued(listener);
  }

  public onSessionLifecycle(listener: (evt: SessionLifecycleEvent) => void): () => void {
    this.sessionLifecycleListeners.add(listener);
    return () => {
      this.sessionLifecycleListeners.delete(listener);
    };
  }

  private emitSessionLifecycle(evt: SessionLifecycleEvent): void {
    for (const listener of this.sessionLifecycleListeners) {
      try {
        listener(evt);
      } catch {
        // Isolate observer errors so session operations never fail
      }
    }
  }

  public upsertNode(params: {
    id: string;
    name: string;
    platform: Platform;
    arch: "x64" | "arm64";
    publicKey: string;
    capabilities: NodeCapabilities;
    allowedRoots?: string[];
    readOnlyRoots?: string[];
    status?: "online" | "offline" | "draining";
    cpuLoadPct?: number | null;
    memoryUsedMb?: number | null;
    memoryTotalMb?: number | null;
    agentVersion?: string | null;
  }): NodeRecord {
    return this.nodes.upsertNode(params);
  }

  public getNode(nodeId: string): NodeRecord | null { return this.nodes.getNode(nodeId); }

  public listNodes(): NodeRecord[] { return this.nodes.listNodes(); }

  public listOfflineNodesForInbox(): NodeRecord[] { return this.nodes.listOfflineNodesForInbox(); }

  public dismissOfflineNode(nodeId: string, now = Date.now()): { nodeId: string; dismissedAt: number } {
    return this.nodes.dismissOfflineNode(nodeId, now);
  }

  public markNodeOffline(nodeId: string): void { return this.nodes.markNodeOffline(nodeId); }

  public touchNodeHeartbeat(
    nodeId: string,
    nowOrTelemetry: number | (NodeTelemetryUpdate & { now?: number }) = Date.now(),
    telemetryArg?: NodeTelemetryUpdate,
  ): void {
    return this.nodes.touchNodeHeartbeat(nodeId, nowOrTelemetry, telemetryArg);
  }

  public recordNodeHeartbeat(
    nodeId: string,
    telemetry?: NodeTelemetryUpdate & { now?: number },
  ): void {
    return this.nodes.recordNodeHeartbeat(nodeId, telemetry);
  }

  public deleteNode(
    nodeId: string,
    opts?: { force?: boolean },
  ): {
    deleted: boolean;
    deletedSessionIds: string[];
    deletedProjectIds: string[];
    affectedBatchParents: AffectedBatchParent[];
  } {
    return this.nodes.deleteNode(nodeId, opts);
  }

  public expireStaleOnlineNodes(
    timeoutMs: number,
    now = Date.now(),
    isActiveLive?: (nodeId: string) => boolean,
  ): string[] {
    return this.nodes.expireStaleOnlineNodes(timeoutMs, now, isActiveLive);
  }

  public reconcileNodeRuns(
    nodeId: string,
    activeRuns: ActiveRunReport[],
    options?: ReconcileNodeRunsOptions,
  ): ReconcileSummary {
    return this.nodes.reconcileNodeRuns(nodeId, activeRuns, options);
  }

  public createBot(params: {
    id?: string;
    name: string;
    slug?: string;
    description?: string;
    defaultProjectId?: string | null;
    defaultNodeId: string;
    defaultProvider: string;
    defaultModel: string;
    defaultEffort?: EffortLevel;
    permissionPolicy?: PermissionLevel;
    permissionMode?: SessionPermissionMode;
    acpPermissionPolicy?: AcpPermissionPolicy;
    approvalRules?: ApprovalRulesConfigInput | null;
    maxDelegationDepth?: number;
    tokenBudgetPerRoot?: number;
    softRolloverSteps?: number | null;
    homeDir: string;
    additionalReadDirs?: string[];
    enabledSkills?: string[];
    skillPacks?: string[];
    mcpServers?: McpServerConfig[];
    toolGroups?: McpToolGroup[] | null;
    allowLifecycleTools?: boolean;
    fallbackProviders?: FallbackProviderTarget[];
    failoverPolicy?: Partial<FailoverPolicy>;
  }): BotRecord {
    return this.botsProjects.createBot(params);
  }

  public updateBot(
    idOrName: string,
    patch: {
      name?: string;
      slug?: string;
      description?: string | null;
      defaultProjectId?: string | null;
      defaultNodeId?: string;
      defaultProvider?: string;
      defaultModel?: string;
      defaultEffort?: EffortLevel;
      permissionPolicy?: PermissionLevel;
      permissionMode?: SessionPermissionMode;
      acpPermissionPolicy?: AcpPermissionPolicy | null;
      approvalRules?: ApprovalRulesConfigInput | null;
      maxDelegationDepth?: number;
      tokenBudgetPerRoot?: number;
      softRolloverSteps?: number | null;
      homeDir?: string;
      additionalReadDirs?: string[] | null;
      enabledSkills?: string[];
      skillPacks?: string[];
      mcpServers?: McpServerConfig[];
      toolGroups?: McpToolGroup[] | null;
      allowLifecycleTools?: boolean;
      fallbackProviders?: FallbackProviderTarget[] | null;
      failoverPolicy?: Partial<FailoverPolicy> | null;
    },
  ): BotRecord | null {
    return this.botsProjects.updateBot(idOrName, patch);
  }

  public deleteBot(
    idOrName: string,
  ): { deleted: boolean; botId?: string; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    return this.botsProjects.deleteBot(idOrName);
  }

  public getBot(botId: string): BotRecord | null { return this.botsProjects.getBot(botId); }

  public getBotByNameOrId(idOrName: string): BotRecord | null {
    return this.botsProjects.getBotByNameOrId(idOrName);
  }

  public listBots(): BotRecord[] { return this.botsProjects.listBots(); }

  public createProject(raw: ProjectCreateInput): ProjectRecord {
    return this.botsProjects.createProject(raw);
  }

  public getProject(id: string): ProjectRecord | null { return this.botsProjects.getProject(id); }

  public listProjects(): ProjectRecord[] { return this.botsProjects.listProjects(); }

  public updateProject(id: string, raw: ProjectUpdateInput): ProjectRecord | null {
    return this.botsProjects.updateProject(id, raw);
  }

  public deleteProject(id: string): boolean { return this.botsProjects.deleteProject(id); }

  public createWorkstream(
    raw: WorkstreamCreateInput,
    opts?: {
      starterDocs?: ReadonlyArray<{
        slug: string;
        title: string;
        contentMd: string;
        authorBotId?: string | null;
      }>;
      creatorSessionId?: string | null;
      creatorBotId?: string | null;
    },
  ): WorkstreamRecord {
    return this.workstreams.createWorkstream(raw, opts);
  }

  public getWorkstream(id: string): WorkstreamRecord | null { return this.workstreams.getWorkstream(id); }

  public listWorkstreams(opts?: {
    status?: "active" | "archived" | "all";
  }): Array<
    WorkstreamRecord & {
      activeSessionCount: number;
      totalSessionCount: number;
      activeWorktreeCount: number;
      docCount: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      knownCostUsd: number | null;
      costCoverageRatio: number;
      pendingAttentionCount: number;
      openBatchCount: number;
    }
  > {
    return this.workstreams.listWorkstreams(opts);
  }

  public updateWorkstream(id: string, raw: WorkstreamUpdateInput): WorkstreamRecord | null {
    return this.workstreams.updateWorkstream(id, raw);
  }

  public archiveWorkstream(
    id: string,
    opts?: { closureSummary?: string; closeSessions?: boolean },
  ): { workstream: WorkstreamRecord; archivedSessionIds: string[] } | null {
    const res = this.workstreams.archiveWorkstream(id, opts);
    if (res && opts?.closeSessions !== false) {
      const now = Date.now();
      for (const sid of res.archivedSessionIds) {
        const sess = this.sessions.getSession(sid);
        if (sess) {
          this.emitSessionLifecycle({
            kind: "session_closed",
            sessionId: sid,
            botId: sess.botId,
            reason: "workstream_archived",
            timestamp: now,
          });
        }
      }
    }
    return res;
  }

  public reopenWorkstream(
    id: string,
    opts?: { restoreSessions?: boolean },
  ): { workstream: WorkstreamRecord; restoredSessionIds: string[] } | null {
    return this.workstreams.reopenWorkstream(id, opts);
  }

  public deleteWorkstream(id: string): boolean { return this.workstreams.deleteWorkstream(id); }

  public upsertWorkstreamDoc(
    workstreamId: string,
    slug: string,
    raw: WorkstreamDocUpsertInput,
  ): WorkstreamDoc {
    return this.workstreams.upsertWorkstreamDoc(workstreamId, slug, raw);
  }

  public getWorkstreamDoc(workstreamId: string, slug: string): WorkstreamDoc | null {
    return this.workstreams.getWorkstreamDoc(workstreamId, slug);
  }

  public listWorkstreamDocs(workstreamId: string): WorkstreamDocSummary[] {
    return this.workstreams.listWorkstreamDocs(workstreamId);
  }

  public deleteWorkstreamDoc(workstreamId: string, slug: string): boolean {
    return this.workstreams.deleteWorkstreamDoc(workstreamId, slug);
  }

  public searchWorkstreams(
    query: string,
    opts?: { limit?: number; status?: "active" | "archived" | "all" },
  ): WorkstreamSearchHit[] {
    return this.workstreams.searchWorkstreams(query, opts);
  }

  public recordWorktree(params: {
    id?: string;
    nodeId: string;
    projectId?: string | null;
    workstreamId?: string | null;
    repoPath: string;
    worktreePath: string;
    branch: string;
    baseRef: string;
    cowStrategy?: CowStrategy;
    clonedFromWorktreeId?: string | null;
    worktreePoolSlot?: string | null;
    status?: WorktreeRecordStatus;
  }): WorktreeRecord {
    return this.workstreams.recordWorktree(params);
  }

  public getWorktree(id: string): WorktreeRecord | null { return this.workstreams.getWorktree(id); }

  public listWorktrees(opts?: {
    workstreamId?: string;
    projectId?: string;
    nodeId?: string;
    status?: WorktreeRecordStatus | "all";
  }): WorktreeRecord[] {
    return this.workstreams.listWorktrees(opts);
  }

  public markWorktreeStatus(id: string, status: WorktreeRecordStatus): WorktreeRecord | null {
    return this.workstreams.markWorktreeStatus(id, status);
  }

  public upsertSessionWorktree(params: UpsertSessionWorktreeParams): UpsertSessionWorktreeResult {
    return this.sessionWorktrees.upsertSessionWorktree(params);
  }

  public listSessionWorktrees(sessionId: string): SessionWorktreeRecord[] {
    return this.sessionWorktrees.listSessionWorktrees(sessionId);
  }

  public getSessionWorktree(sessionId: string, worktreePath: string): SessionWorktreeRecord | null {
    return this.sessionWorktrees.getSessionWorktree(sessionId, worktreePath);
  }

  public removeSessionWorktree(sessionId: string, worktreePath: string): boolean {
    return this.sessionWorktrees.removeSessionWorktree(sessionId, worktreePath);
  }

  public collectRelatedSessionWorktrees(
    sessionId: string,
    opts?: { includeRelated?: boolean },
  ): RelatedSessionWorkspaceCandidate[] {
    return this.sessionWorktrees.collectRelatedSessionWorktrees(sessionId, opts);
  }

  public resolveDefaultBaseRefForSessionWorktree(params: {
    sessionId: string;
    nodeId?: string;
    worktreePath: string;
  }): {
    baseRef: string;
    nodeId: string;
    worktreeId: string | null;
    projectId: string | null;
    repoPath: string | null;
  } {
    return this.sessionWorktrees.resolveDefaultBaseRefForSessionWorktree(params);
  }

  public computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[] {
    return this.botsProjects.computeEffectiveToolGroups(bot);
  }

  public createSession(params: {
    id?: string;
    botId: string;
    nodeId?: string;
    parentSessionId?: string;
    edgeKind?: "room_lane";
    entityKey?: string;
    title?: string;
    titleLocked?: boolean;
    source?: string;
    projectId?: string;
    workstreamId?: string | null;
    stageTag?: string | null;
    contextMode?: SessionContextMode;
    parentWakeupMode?: ParentWakeupMode;
    worktreeId?: string;
    worktreePath?: string;
    branchName?: string;
    raceId?: string;
    raceLaneId?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
    continuityBrief?: string;
    permissionMode?: SessionPermissionMode | null;
    ownerLockedReadonly?: boolean;
  }): SessionRecord {
    const sess = this.sessions.createSession(params);
    this.emitSessionLifecycle({
      kind: "session_created",
      sessionId: sess.id,
      botId: sess.botId,
      timestamp: sess.createdAt,
    });
    return sess;
  }

  public assertCanForkSession(
    sourceSessionId: string,
    atTurn?: number,
  ): { source: SessionRecord; bot: BotRecord; effectiveTurn: number } {
    return this.sessionFork.assertCanForkSession(sourceSessionId, atTurn);
  }

  public forkSession(params: ForkSessionParams): ForkSessionResult {
    const forked = this.sessionFork.forkSession(params);
    if (forked.session.worktreePath) {
      const wt = forked.session.worktreeId
        ? this.workstreams.getWorktree(forked.session.worktreeId)
        : null;
      const proj = forked.session.projectId
        ? this.botsProjects.getProject(forked.session.projectId)
        : null;
      this.sessionWorktrees.upsertSessionWorktree({
        sessionId: forked.session.id,
        nodeId: forked.session.nodeId,
        repoPath: wt?.repoPath ?? proj?.repoPath ?? forked.session.worktreePath,
        worktreePath: forked.session.worktreePath,
        projectId: forked.session.projectId,
        worktreeId: forked.session.worktreeId,
        branchName: forked.session.branchName,
        baseRef: wt?.baseRef?.trim() || proj?.defaultBranch || null,
        isPrimary: true,
        source: "fork",
        now: forked.session.createdAt,
      });
    }
    this.emitSessionLifecycle({
      kind: "session_created",
      sessionId: forked.session.id,
      botId: forked.session.botId,
      reason: "fork",
      timestamp: forked.session.createdAt,
    });
    return forked;
  }

  public updateSession(
    sessionId: string,
    patch: {
      title?: string | null;
      archived?: boolean;
      pinned?: boolean;
      workstreamId?: string | null;
      stageTag?: string | null;
      contextMode?: SessionContextMode;
      parentWakeupMode?: ParentWakeupMode;
      projectId?: string | null;
      worktreeId?: string | null;
      worktreePath?: string | null;
      branchName?: string | null;
      repoPath?: string | null;
      baseRef?: string | null;
      currentModeId?: string | null;
      extraConfigOptions?: Record<string, string> | null;
      permissionMode?: SessionPermissionMode | null;
      ownerLockedReadonly?: boolean;
      tags?: string[];
    },
  ): SessionRecord | null {
    const prev = patch.archived === true ? this.sessions.getSession(sessionId) : null;
    const updated = this.sessions.updateSession(sessionId, patch);
    if (updated && patch.archived === true && prev && !prev.archived && updated.archived) {
      this.emitSessionLifecycle({
        kind: "session_closed",
        sessionId: updated.id,
        botId: updated.botId,
        reason: "archived",
        timestamp: Date.now(),
      });
    }
    return updated;
  }

  public updateSessionTitle(sessionId: string, title: string | null): SessionRecord | null {
    return this.sessions.updateSessionTitle(sessionId, title);
  }

  public clearSessionPlan(
    sessionId: string,
  ): { cleared: boolean; session: SessionRecord; event?: DurableEventBroadcast } | null {
    return this.sessions.clearSessionPlan(sessionId);
  }

  public setSessionMode(sessionId: string, modeId: string | null): SessionRecord | null {
    return this.sessions.setSessionMode(sessionId, modeId);
  }

  public setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): SessionRecord | null {
    return this.sessions.setSessionConfigOption(sessionId, configId, value);
  }

  public bindSessionToWorkstream(
    sessionId: string,
    workstreamId: string | null,
    opts?: { includeSubtree?: boolean },
  ): { updatedSessionIds: string[] } {
    return this.sessions.bindSessionToWorkstream(sessionId, workstreamId, opts);
  }

  public isNonOwnerLockedSession(sessionId: string): boolean {
    return this.sessions.isNonOwnerLockedSession(sessionId);
  }

  public isCurrentlyReadOnly(sessionId: string): boolean {
    return this.sessions.isCurrentlyReadOnly(sessionId);
  }

  public isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    return this.sessions.isReadOnlyOrNonOwnerSession(sessionId);
  }

  public lockSessionNonOwnerReadonly(sessionId: string): SessionRecord | null {
    return this.sessions.lockSessionNonOwnerReadonly(sessionId);
  }

  public getSessionEffectivePermissionMode(sessionId: string): SessionPermissionMode {
    return this.turns.getSessionEffectivePermissionMode(sessionId);
  }

  public deleteSession(
    sessionId: string,
  ): { deleted: boolean; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const existing = this.sessions.getSession(sessionId);
    const res = this.sessions.deleteSession(sessionId);
    if (res.deleted) {
      const now = Date.now();
      for (const deletedId of res.deletedSessionIds) {
        this.emitSessionLifecycle({
          kind: "session_closed",
          sessionId: deletedId,
          botId: existing?.botId ?? "",
          reason: "deleted",
          timestamp: now,
        });
      }
    }
    return res;
  }

  public listTurnBookmarks(opts?: ListTurnBookmarksOptions): TurnBookmark[] {
    return this.bookmarksTags.listTurnBookmarks(opts);
  }

  public upsertTurnBookmark(params: UpsertTurnBookmarkParams): TurnBookmark {
    return this.bookmarksTags.upsertTurnBookmark(params);
  }

  public deleteTurnBookmark(params: DeleteTurnBookmarkParams): { deleted: boolean } {
    return this.bookmarksTags.deleteTurnBookmark(params);
  }

  public bulkOperateSessions(params: BulkOperateSessionsParams): BulkSessionsResult {
    return this.bookmarksTags.bulkOperateSessions(params);
  }

  public backfillAutoSessionTitles(): number { return this.sessions.backfillAutoSessionTitles(); }

  public getSession(sessionId: string): SessionRecord | null { return this.sessions.getSession(sessionId); }

  public createSidechatSession(params: {
    parentSessionId: string;
    title?: string;
    firstQuestion?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    permissionMode?: SessionPermissionMode | null;
    canRun?: boolean;
  }): SessionRecord {
    return this.sessions.createSidechatSession(params);
  }

  public listSidechats(parentSessionId: string): SessionRecord[] {
    return this.sessions.listSidechats(parentSessionId);
  }

  public updateSidechat(
    sessionId: string,
    patch: {
      title?: string | null;
      permissionMode?: SessionPermissionMode | null;
      canRun?: boolean;
      closed?: boolean;
    },
  ): SessionRecord | null {
    return this.sessions.updateSidechat(sessionId, patch);
  }

  public toSidechatSummary(sess: SessionRecord) {
    return this.sessions.toSidechatSummary(sess);
  }

  public listSessions(opts?: {
    archived?: boolean;
    workstreamId?: string;
    botId?: string;
    includeSidechats?: boolean;
    includeRoomLanes?: boolean;
  }): SessionRecord[] {
    return this.sessions.listSessions(opts);
  }

  public listSessionsByWorkstream(workstreamId: string): SessionRecord[] {
    return this.sessions.listSessionsByWorkstream(workstreamId);
  }

  public listChildSessions(parentSessionId: string): SessionRecord[] {
    return this.sessions.listChildSessions(parentSessionId);
  }

  public listSessionsByRoot(rootSessionId: string): SessionRecord[] {
    return this.sessions.listSessionsByRoot(rootSessionId);
  }

  public createDelegationBatch(params: {
    parentSessionId: string;
    workstreamId?: string | null;
    wakePolicy: DelegationWakePolicy;
    expectedSessions: string[];
  }): DelegationBatchRecord {
    return this.delegations.createDelegationBatch(params);
  }

  public getDelegationBatch(batchId: string): DelegationBatchRecord | null {
    return this.delegations.getDelegationBatch(batchId);
  }

  public listDelegationBatches(filter?: {
    parentSessionId?: string;
    parentSessionIds?: string[];
    workstreamId?: string;
    status?: "open" | "flushed" | "cancelled" | "all";
    limit?: number;
  }): DelegationBatchRecord[] {
    return this.delegations.listDelegationBatches(filter);
  }

  public flushDelegationBatch(batchId: string) {
    return this.delegations.flushDelegationBatch(batchId);
  }

  public cancelDelegationBatch(batchId: string) {
    return this.delegations.cancelDelegationBatch(batchId);
  }

  public listChildReportsByBatch(batchId: string): PendingChildReport[] {
    return this.delegations.listChildReportsByBatch(batchId);
  }

  public findOpenBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    return this.delegations.findOpenBatchForChild(childSessionId);
  }

  public findBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    return this.delegations.findBatchForChild(childSessionId);
  }

  public recordBatchChildCompletion(
    batchId: string,
    childSessionId: string,
    childStatus: "succeeded" | "failed",
  ): { batch: DelegationBatchRecord; shouldWakeParent: boolean } {
    return this.delegations.recordBatchChildCompletion(batchId, childSessionId, childStatus);
  }

  public advanceOpenBatchesForDisruptedChild(
    childSessionId: string,
    reason: string,
  ): AffectedBatchParent[] {
    return this.delegations.advanceOpenBatchesForDisruptedChild(childSessionId, reason);
  }

  public hasPendingUnreadyBatch(parentSessionId: string): boolean {
    return this.delegations.hasPendingUnreadyBatch(parentSessionId);
  }

  public enqueuePendingChildReport(params: {
    parentSessionId: string;
    childSessionId: string;
    botName: string;
    status: string;
    summaryText: string;
    batchId?: string | null;
    meta?: ChildReportMeta | null;
  }): PendingChildReport {
    return this.delegations.enqueuePendingChildReport(params);
  }

  public peekPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean; forceBatchId?: string },
  ): PendingChildReport[] {
    return this.delegations.peekPendingChildReports(parentSessionId, opts);
  }

  public markPendingChildReportsConsumed(reportIds: string[]): number {
    return this.delegations.markPendingChildReportsConsumed(reportIds);
  }

  public drainPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean },
  ): PendingChildReport[] {
    return this.delegations.drainPendingChildReports(parentSessionId, opts);
  }

  public getRootTreeTokenUsage(rootSessionId: string): number {
    return this.sessions.getRootTreeTokenUsage(rootSessionId);
  }

  public assessRollover(sessionId: string): RolloverAssessment {
    return this.rollover.assessRollover(sessionId);
  }

  public async prepareContinuityBrief(
    sessionId: string,
    opts?: { reason?: string; maxChars?: number },
  ): Promise<string> {
    return this.rollover.prepareContinuityBrief(sessionId, opts);
  }

  public async submitTurnAsync(params: SubmitTurnParams): Promise<SubmitTurnResult> {
    return this.turns.submitTurnAsync(params);
  }

  public submitTurn(params: SubmitTurnParams): SubmitTurnResult { return this.turns.submitTurn(params); }

  public recordLiveStepUsage(
    sessionId: string,
    usage: Omit<LiveStepUsage, "sessionId"> & { sessionId?: string },
  ): LiveStepUsage | null {
    return this.turns.recordLiveStepUsage(sessionId, usage);
  }

  public getLiveStepUsage(sessionId: string): LiveStepUsage | null {
    return this.turns.getLiveStepUsage(sessionId);
  }

  public clearLiveStepUsage(sessionId: string): void { return this.turns.clearLiveStepUsage(sessionId); }

  public ingestTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
    nodeSeq?: number;
  }): { accepted: boolean; reason?: string } {
    return this.turns.ingestTurnEvent(params);
  }

  public getActiveJobRunId(sessionId: string): string | null {
    return this.turns.getActiveJobRunId(sessionId);
  }

  public recordApprovalRequest(req: ApprovalRequest): boolean {
    return this.turns.recordApprovalRequest(req);
  }

  public resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
    reason?: string;
    dispatchToNode?: boolean;
  }): { generation: number; nodeId: string } {
    return this.turns.resolveApproval(params);
  }

  public switchModel(params: {
    sessionId: string;
    provider?: string;
    model: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
  }): SessionRecord {
    return this.sessionControl.switchModel(params);
  }

  public assertCanRollback(sessionId: string, targetTurn: number): SessionRecord {
    return this.sessionControl.assertCanRollback(sessionId, targetTurn);
  }

  public getLatestCheckpointForTurn(
    sessionId: string,
    turnIndex: number,
  ): { refName: string; commitOid?: string } | null {
    return this.sessionControl.getLatestCheckpointForTurn(sessionId, turnIndex);
  }

  public prepareRollback(params: {
    sessionId: string;
    targetTurn: number;
    supportsNativeRollback: boolean;
    refName?: string;
    restoredFiles?: number;
    removedExtraFiles?: string[];
    restoreSkippedReason?: RollbackSkipReason;
  }): SessionRecord {
    return this.sessionControl.prepareRollback(params);
  }

  public cancelSessionTree(
    sessionId: string,
    reason = "user_cancelled",
  ): {
    cancelledSessionIds: string[];
    affectedBatchParents: AffectedBatchParent[];
    cancelledExternalDelegationIds: string[];
  } {
    return this.sessionControl.cancelSessionTree(sessionId, reason);
  }

  public getActiveRun(sessionId: string): {
    runId: string;
    jobId: string;
    nodeId: string;
    generation: number;
    state: string;
    createdAt: number;
  } | null {
    return this.turns.getActiveRun(sessionId);
  }

  public isSessionBusy(sessionId: string): boolean {
    return this.turns.isSessionBusy(sessionId);
  }

  public getActiveTurnStartedAt(sessionId: string): number | null {
    return this.turns.getActiveTurnStartedAt(sessionId);
  }

  public getActiveTurnStartedAtMap(sessionIds: readonly string[]): Map<string, number> {
    return this.turns.getActiveTurnStartedAtMap(sessionIds);
  }

  public flushLiveStepUsage(
    sessionId: string,
    now = Date.now(),
  ): SessionMetricsUpdatedNotification | null {
    return this.turns.flushLiveStepUsage(sessionId, now);
  }

  public getJobWakeupInfo(sessionId: string, runId?: string | null) {
    return this.turns.getJobWakeupInfo(sessionId, runId);
  }

  public recordSteerEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    steerId?: string;
    text: string;
    mode: string;
    artifacts?: unknown[];
  }): DurableEventBroadcast | null {
    return this.turns.recordSteerEvent(params);
  }

  public findSteerEventById(
    sessionId: string,
    steerId: string,
  ): ReturnType<TurnService["findSteerEventById"]> {
    return this.turns.findSteerEventById(sessionId, steerId);
  }

  public findUnconsumedSteersForSession(
    sessionId: string,
    opts?: { runId?: string; includeAlreadyQueued?: boolean },
  ): UnconsumedSteerRecord[] {
    return this.turns.findUnconsumedSteersForSession(sessionId, opts);
  }

  public enqueueUnconsumedSteersForRecovery(
    sessionId: string,
    opts?: { runId?: string; now?: number },
  ): PendingSteerRecoveryRecord[] {
    return this.turns.enqueueUnconsumedSteersForRecovery(sessionId, opts);
  }

  public listPendingSteerRecoveries(sessionId: string): PendingSteerRecoveryRecord[] {
    return this.turns.listPendingSteerRecoveries(sessionId);
  }

  public listSessionsWithPendingSteerRecoveries(): string[] {
    return this.turns.listSessionsWithPendingSteerRecoveries();
  }

  public recoverStuckClaimingSteerRecoveries(): number {
    return this.turns.recoverStuckClaimingSteerRecoveries();
  }

  public claimPendingSteerRecoveries(sessionId: string): PendingSteerRecoveryRecord[] {
    return this.turns.claimPendingSteerRecoveries(sessionId);
  }

  public releaseClaimedSteerRecoveries(ids: readonly string[]): void {
    this.turns.releaseClaimedSteerRecoveries(ids);
  }

  public markPendingSteerRecoveriesDispatched(
    items: readonly PendingSteerRecoveryRecord[],
    params: {
      sessionId: string;
      runId: string;
      turnIndex?: number;
      generation?: number;
      now?: number;
    },
  ): DurableEventBroadcast | null {
    return this.turns.markPendingSteerRecoveriesDispatched(items, params);
  }

  public transferPendingSteerRecoveries(fromSessionId: string, toSessionId: string): number {
    return this.turns.transferPendingSteerRecoveries(fromSessionId, toSessionId);
  }

  public recordSessionErrorEvent(
    sessionId: string,
    params: {
      code: string;
      message: string;
      turnIndex?: number;
      retryable?: boolean;
      meta?: Record<string, unknown>;
    },
  ): DurableEventBroadcast | null {
    return this.turns.recordSessionErrorEvent(sessionId, params);
  }

  public detectStalledJobs(staleThresholdMs = 180_000, now = Date.now()): string[] {
    return this.sessionControl.detectStalledJobs(staleThresholdMs, now);
  }

  public listSessionEvents(
    sessionId: string,
    limitOrOpts: number | ListSessionEventsOptions = 100,
    beforeSeqArg?: number,
  ): DurableEventBroadcast[] {
    return this.historySearch.listSessionEvents(sessionId, limitOrOpts, beforeSeqArg);
  }

  public countSessionEventsBefore(
    sessionId: string,
    beforeSeq: number,
    opts?: { includeSuperseded?: boolean; excludeSubagentDetails?: boolean },
  ): number {
    return this.historySearch.countSessionEventsBefore(sessionId, beforeSeq, opts);
  }

  public countSessionEventsAfter(
    sessionId: string,
    afterSeq: number,
    opts?: { includeSuperseded?: boolean; excludeSubagentDetails?: boolean },
  ): number {
    return this.historySearch.countSessionEventsAfter(sessionId, afterSeq, opts);
  }

  public listSubagentSummaries(
    sessionId: string,
    opts?: { turnIndices?: number[]; turnIndex?: number },
  ): SubagentSummaryRecord[] {
    return this.historySearch.listSubagentSummaries(sessionId, opts);
  }

  public listSubagentEvents(
    sessionId: string,
    subagentId: string,
    opts?: ListSubagentEventsOptions,
  ): ListSubagentEventsResult {
    return this.historySearch.listSubagentEvents(sessionId, subagentId, opts);
  }

  public searchHistory(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    return this.historySearch.searchHistory(query, limit, opts);
  }

  public searchSessionEvents(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    return this.historySearch.searchSessionEvents(query, limit, opts);
  }

  public searchGlobal(query: string, opts?: GlobalSearchOptions): GlobalSearchHit[] {
    return this.historySearch.searchGlobal(query, opts);
  }

  public compactColdToolResults(olderThanMs = 30 * 24 * 60 * 60 * 1000, now = Date.now()): number {
    return this.historySearch.compactColdToolResults(olderThanMs, now);
  }

  public claimChannelIdempotency(channelId: string, idempotencyKey: string): boolean {
    return this.channelsCronDrafts.claimChannelIdempotency(channelId, idempotencyKey);
  }

  public getChannelBinding(channelId: string, externalKey: string): ChannelBindingRecord | null {
    return this.channelsCronDrafts.getChannelBinding(channelId, externalKey);
  }

  public upsertChannelBinding(
    channelId: string,
    externalKey: string,
    sessionId: string,
    meta: Record<string, unknown> = {},
  ): ChannelBindingRecord {
    return this.channelsCronDrafts.upsertChannelBinding(channelId, externalKey, sessionId, meta);
  }

  public listChannelBindingsBySession(sessionId: string): ChannelBindingRecord[] {
    return this.channelsCronDrafts.listChannelBindingsBySession(sessionId);
  }

  public listChannelBindingsByChannel(channelId: string): ChannelBindingRecord[] {
    return this.channelsCronDrafts.listChannelBindingsByChannel(channelId);
  }

  public listAllChannelBindings(): ChannelBindingRecord[] {
    return this.channelsCronDrafts.listAllChannelBindings();
  }

  public deleteChannelBinding(channelId: string, externalKey: string): boolean {
    return this.channelsCronDrafts.deleteChannelBinding(channelId, externalKey);
  }

  public enqueueChannelOutbound(
    sessionId: string,
    channelId: string,
    generation: number,
    response: OutboundResponse,
  ): string {
    return this.channelsCronDrafts.enqueueChannelOutbound(sessionId, channelId, generation, response);
  }

  public getSessionEffectivePermission(sessionId: string): PermissionLevel {
    return this.turns.getSessionEffectivePermission(sessionId);
  }

  public createSkillDraft(params: {
    id?: string;
    kind: SkillDraftKind;
    sourceSession: string;
    title: string;
    contentMd: string;
    sourceKind?: SkillDraftSourceKind;
    anomalyId?: string | null;
    draftMode?: SkillDraftMode;
    targetSkillName?: string | null;
    qualityReport?: SkillDraftQualityReport | null;
  }): SkillDraft {
    return this.channelsCronDrafts.createSkillDraft(params);
  }

  public getSkillDraft(id: string): SkillDraft | null { return this.channelsCronDrafts.getSkillDraft(id); }

  public listSkillDrafts(status?: SkillDraftStatus): SkillDraft[] {
    return this.channelsCronDrafts.listSkillDrafts(status);
  }

  public updateSkillDraftStatus(id: string, status: SkillDraftStatus): SkillDraft | null {
    return this.channelsCronDrafts.updateSkillDraftStatus(id, status);
  }

  public countPendingOneShotWakeups(filter: { sessionId?: string; botId?: string }): number {
    return this.channelsCronDrafts.countPendingOneShotWakeups(filter);
  }

  public createCronJob(params: {
    id?: string;
    name: string;
    scheduleMode?: CronScheduleMode;
    mode?: CronScheduleMode;
    cronExpr?: string;
    timezone?: string;
    runAt?: number | null;
    autoDelete?: boolean;
    kind?: CronJob["kind"];
    botId?: string;
    sessionId?: string;
    cwd?: string;
    prompt?: string;
    enabled?: boolean;
  }): CronJob {
    return this.channelsCronDrafts.createCronJob(params);
  }

  public getCronJob(id: string): CronJob | null { return this.channelsCronDrafts.getCronJob(id); }

  public updateCronJob(
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      cronExpr?: string;
      timezone?: string | null;
      runAt?: number | null;
      autoDelete?: boolean;
      prompt?: string | null;
      cwd?: string | null;
      botId?: string | null;
      sessionId?: string | null;
    },
  ): CronJob | null {
    return this.channelsCronDrafts.updateCronJob(id, patch);
  }

  public listCronJobs(filter?: {
    scheduleMode?: CronScheduleMode;
    sessionId?: string;
    sessionIds?: readonly string[];
    botId?: string;
    activeOnly?: boolean;
    excludeFiredOnce?: boolean;
  }): CronJob[] {
    return this.channelsCronDrafts.listCronJobs(filter);
  }

  public listCronJobRuns(cronJobId: string, limit = 20): CronRunHistoryItem[] {
    return this.sessionControl.listCronJobRuns(cronJobId, limit);
  }

  public claimOneShotCronJob(id: string, now = Date.now()): boolean {
    return this.channelsCronDrafts.claimOneShotCronJob(id, now);
  }

  public reschedulePendingOneShotWakeup(
    id: string,
    nextRunAt: number,
    opts?: { sessionId?: string },
  ): CronJob | null {
    return this.channelsCronDrafts.reschedulePendingOneShotWakeup(id, nextRunAt, opts);
  }

  public restoreClaimedOneShotWakeup(job: CronJob, nextRunAt: number): CronJob | null {
    return this.channelsCronDrafts.restoreClaimedOneShotWakeup(job, nextRunAt);
  }

  public deferOneShotCronJob(
    job: CronJob,
    nextRunAt: number,
    opts?: { sessionId?: string },
  ): CronJob {
    return this.channelsCronDrafts.deferOneShotCronJob(job, nextRunAt, opts);
  }

  public claimManualOneShotCronJob(
    id: string,
    now = Date.now(),
  ): { claimed: boolean; deleted: boolean; job: CronJob | null } {
    return this.channelsCronDrafts.claimManualOneShotCronJob(id, now);
  }

  public cancelPendingWakeupsForSessions(
    sessionIds: readonly string[],
    opts?: { reason?: string; cancelledBySessionId?: string | null; now?: number },
  ): number {
    return this.channelsCronDrafts.cancelPendingWakeupsForSessions(sessionIds, opts);
  }

  public computeSessionDerivedState(sessionId: string): SessionDerivedStateResult | null {
    const sess = this.sessions.getSession(sessionId);
    if (!sess) return null;
    return this.sessionDerivedState.computeSessionDerivedState(sess);
  }

  public attachSessionDerivedStates(sessions: SessionRecord[]): SessionRecord[] {
    return this.sessionDerivedState.attachDerivedStates(sessions);
  }

  public getSessionWithDerivedState(sessionId: string): SessionRecord | null {
    const sess = this.sessions.getSession(sessionId);
    if (!sess) return null;
    return this.sessionDerivedState.attachDerivedStates([sess])[0]!;
  }

  public computeArchiveLeakGuardSummary(
    primarySessionId: string,
    seedSessionIds: readonly string[] = [primarySessionId],
  ): SessionArchivePreview {
    return this.sessionDerivedState.computeArchiveLeakGuardSummary(primarySessionId, seedSessionIds);
  }

  public isSessionTitleManuallyLocked(sessionId: string): boolean {
    const sess = this.sessions.getSession(sessionId);
    if (!sess) return false;
    return this.sessionTitle.isSessionTitleManuallyLocked(sess);
  }

  public maybeAutoEvolveTitleForDelegationBatch(
    parentSessionId: string,
    prompts: readonly string[],
  ): { updated: boolean; title: string | null } {
    return this.sessionTitle.maybeAutoEvolveTitleForDelegationBatch(parentSessionId, prompts);
  }

  public refreshSessionTitleFromGoal(sessionId: string): {
    updated: boolean;
    session: SessionRecord;
    title: string | null;
  } {
    const res = this.sessionTitle.refreshTitleFromCurrentGoal(sessionId);
    return {
      ...res,
      session: this.sessionDerivedState.attachDerivedStates([res.session])[0]!,
    };
  }

  public cancelOneShotWakeup(
    id: string,
    scope?: CancelOneShotWakeupScope,
  ): CancelOneShotWakeupResult {
    return this.channelsCronDrafts.cancelOneShotWakeup(id, scope);
  }

  public setCronJobEnabled(id: string, enabled: boolean): boolean {
    return this.channelsCronDrafts.setCronJobEnabled(id, enabled);
  }

  public markCronJobRan(id: string, now = Date.now()): void {
    return this.channelsCronDrafts.markCronJobRan(id, now);
  }

  public deleteCronJob(id: string): boolean { return this.channelsCronDrafts.deleteCronJob(id); }

  public getSessionRolloverChain(sessionId: string): RolloverChainResponse {
    return this.traces.getSessionRolloverChain(sessionId);
  }

  public getTaskTrace(rootSessionId: string): TaskTraceResponse {
    return this.traces.getTaskTrace(rootSessionId);
  }

  public getWorkstreamTrace(workstreamId: string): TaskTraceResponse {
    return this.traces.getWorkstreamTrace(workstreamId);
  }

  public getObservatoryOverview(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    return this.observatory.getObservatoryOverview(opts);
  }

  public getObservatoryStats(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    return this.getObservatoryOverview(opts);
  }

  public scanAgentAnomalies(opts?: AgentAnomalyScanOptions): AgentAnomalyScanResult {
    return this.anomalies.scanAgentAnomalies(opts);
  }

  public getAgentAnomaly(id: string): AgentAnomaly | null {
    return this.anomalies.getAgentAnomaly(id);
  }

  public listAgentAnomalies(filters?: AgentAnomalyListFilter): AgentAnomaly[] {
    return this.anomalies.listAgentAnomalies(filters);
  }

  public updateAgentAnomalyStatus(
    id: string,
    status: AgentAnomalyStatus,
    now?: number,
  ): AgentAnomaly | null {
    return this.anomalies.updateAgentAnomalyStatus(id, status, now);
  }

  public claimAgentAnomalyAlert(id: string, now?: number): boolean {
    return this.anomalies.claimAgentAnomalyAlert(id, now);
  }

  public getAgentAnomalySummary(
    windowHours?: number,
    filters?: { botId?: string; sessionId?: string; now?: number },
  ): AgentAnomalySummary {
    return this.anomalies.getAgentAnomalySummary(windowHours, filters);
  }

  public claimPendingOutbox(lane: OutboxLane, limit = 10, now = Date.now()): OutboxEffectRow[] {
    return this.outbox.claimPendingOutbox(lane, limit, now);
  }

  public markOutboxDone(effectId: string): void { return this.outbox.markOutboxDone(effectId); }

  public markOutboxFailed(
    effectId: string,
    error: string,
    retryable: boolean,
    maxAttempts = 5,
    baseBackoffMs = 500,
    maxBackoffMs = 30_000,
  ): { deadLettered: boolean; unlockedCheckpointSessionId?: string } {
    return this.outbox.markOutboxFailed(effectId, error, retryable, maxAttempts, baseBackoffMs, maxBackoffMs);
  }

  public reviveRecentDeadControlEffects(
    targetNodeId: string,
    withinMs = DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
    now = Date.now(),
  ): number {
    return this.outbox.reviveRecentDeadControlEffects(targetNodeId, withinMs, now);
  }

  public recoverOrphanedInflightEffects(opts: { maxAttempts?: number; now?: number } = {}): {
    recovered: number;
    deadLettered: number;
    unlockedCheckpointSessionIds: string[];
  } {
    return this.outbox.recoverOrphanedInflightEffects(opts);
  }

  public reapStaleInflightTurnRuns(opts: {
    maxOfflineMs?: number;
    now?: number;
    isNodeConnected?: (nodeId: string) => boolean;
  } = {}): number {
    return this.outbox.reapStaleInflightTurnRuns(opts);
  }

  public createBrowserTakeover(params: CreateBrowserTakeoverParams): BrowserTakeoverRecord {
    return this.browserTakeovers.createBrowserTakeover(params);
  }

  public markBrowserTakeoverInProgress(takeoverId: string): BrowserTakeoverRecord | null {
    return this.browserTakeovers.markBrowserTakeoverInProgress(takeoverId);
  }

  public updateBrowserTakeoverHandoff(
    takeoverId: string,
    patch: UpdateBrowserTakeoverHandoffParams,
  ): BrowserTakeoverRecord | null {
    return this.browserTakeovers.updateBrowserTakeoverHandoff(takeoverId, patch);
  }

  public resolveBrowserTakeover(
    takeoverId: string,
    params: ResolveBrowserTakeoverParams,
  ): ResolveBrowserTakeoverResult {
    return this.browserTakeovers.resolveBrowserTakeover(takeoverId, params);
  }

  public getBrowserTakeover(takeoverId: string): BrowserTakeoverRecord | null {
    return this.browserTakeovers.getBrowserTakeover(takeoverId);
  }

  public listPendingBrowserTakeovers(
    filter?: PendingBrowserTakeoverFilter,
  ): BrowserTakeoverRecord[] {
    return this.browserTakeovers.listPendingBrowserTakeovers(filter);
  }

  public listBrowserTakeovers(filter?: BrowserTakeoverListFilter): BrowserTakeoverRecord[] {
    return this.browserTakeovers.listBrowserTakeovers(filter);
  }

  public hasOpenBrowserTakeover(sessionId: string): boolean {
    return this.browserTakeovers.hasOpenBrowserTakeover(sessionId);
  }

  public transitionSessionToPausedIfTakeoverOpen(sessionId: string): boolean {
    return this.browserTakeovers.transitionSessionToPausedIfTakeoverOpen(sessionId);
  }

  public peekUndispatchedTakeoverResumes(sessionId: string): BrowserTakeoverRecord[] {
    return this.browserTakeovers.peekUndispatchedTakeoverResumes(sessionId);
  }

  public markTakeoverResumeDispatched(takeoverId: string): boolean {
    return this.browserTakeovers.markTakeoverResumeDispatched(takeoverId);
  }

  public expireStaleBrowserTakeovers(now = Date.now()): BrowserTakeoverRecord[] {
    return this.browserTakeovers.expireStaleBrowserTakeovers(now);
  }

  public createDecisionRequest(params: CreateDecisionRequestParams): DecisionRequestRecord {
    return this.decisions.createDecisionRequest(params);
  }

  public getDecisionRequest(decisionId: string): DecisionRequestRecord | null {
    return this.decisions.getDecisionRequest(decisionId);
  }

  public listDecisionRequests(filter?: DecisionListFilter): DecisionRequestRecord[] {
    return this.decisions.listDecisionRequests(filter);
  }

  public listPendingDecisions(filter?: {
    sessionId?: string;
    botId?: string;
    limit?: number;
  }): DecisionRequestRecord[] {
    return this.decisions.listPendingDecisions(filter);
  }

  public hasPendingDecision(sessionId: string): boolean {
    return this.decisions.hasPendingDecision(sessionId);
  }

  public transitionSessionToPausedIfDecisionPending(sessionId: string): boolean {
    return this.decisions.transitionSessionToPausedIfDecisionPending(sessionId);
  }

  public answerDecisionRequest(
    decisionId: string,
    rawParams: AnswerDecisionParams,
  ): AnswerDecisionResult {
    return this.decisions.answerDecisionRequest(decisionId, rawParams);
  }

  public dismissDecisionRequest(
    decisionId: string,
    params?: DismissDecisionParams,
  ): DecisionRequestRecord {
    return this.decisions.dismissDecisionRequest(decisionId, params);
  }

  public upsertApprovalGrant(params: UpsertApprovalGrantParams): ApprovalGrantRecord {
    return this.approvalGrants.upsertGrant(params);
  }

  public upsertApprovalGrantsBatch(
    items: ReadonlyArray<UpsertApprovalGrantParams>,
  ): ApprovalGrantRecord[] {
    return this.approvalGrants.upsertGrantsBatch(items);
  }

  public listActiveApprovalGrantsForSession(
    sessionId: string,
    opts?: { includeExpired?: boolean; now?: number },
  ): ApprovalGrantRecord[] {
    return this.approvalGrants.listActiveGrantsForSession(sessionId, opts);
  }

  public hasMatchingApprovalGrant(
    sessionId: string,
    matchedRule: string,
    targetScope = "*",
    now = Date.now(),
  ): boolean {
    return this.approvalGrants.hasMatchingGrantForSession(sessionId, matchedRule, targetScope, now);
  }

  public revokeApprovalGrant(grantId: string): boolean {
    return this.approvalGrants.revokeGrant(grantId);
  }

  public peekUndispatchedDecisionResumes(sessionId: string): DecisionRequestRecord[] {
    return this.decisions.peekUndispatchedDecisionResumes(sessionId);
  }

  public markDecisionResumeDispatched(decisionId: string): boolean {
    return this.decisions.markDecisionResumeDispatched(decisionId);
  }

  public upsertBrowserProfileMeta(
    nodeId: string,
    profileId: string,
    patch: BrowserProfileMetaUpsert,
  ): BrowserProfileMeta {
    return this.browserTakeovers.upsertBrowserProfileMeta(nodeId, profileId, patch);
  }

  public getBrowserProfileMeta(nodeId: string, profileId: string): BrowserProfileMeta | null {
    return this.browserTakeovers.getBrowserProfileMeta(nodeId, profileId);
  }

  public listBrowserProfilesMeta(nodeId?: string): BrowserProfileMeta[] {
    return this.browserTakeovers.listBrowserProfilesMeta(nodeId);
  }

  public listPendingApprovals(limit = 50): PendingApprovalSummary[] {
    return this.turns.listPendingApprovals(limit);
  }

  public getJob(jobId: string): JobRecord | null { return this.sessionControl.getJob(jobId); }

  public dismissJob(jobId: string, now = Date.now()): boolean {
    return this.sessionControl.dismissJob(jobId, now);
  }

  public dismissFailedJobs(jobIds?: string[], now = Date.now()): number {
    return this.sessionControl.dismissFailedJobs(jobIds, now);
  }

  public listRecentFailedJobs(
    limit = 20,
    opts?: { includeDismissed?: boolean },
  ): FailedJobSummary[] {
    return this.sessionControl.listRecentFailedJobs(limit, opts);
  }

  public listActiveFailedJobs(limit = 20): FailedJobSummary[] {
    return this.sessionControl.listActiveFailedJobs(limit);
  }

  public createPendingLifecycleReport(params: {
    id?: string;
    action: LifecycleAction;
    profile: string;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    originSessionId?: string | null;
    originBotId?: string | null;
    status?: LifecycleReportStatus;
    summaryMd?: string | null;
    logPath?: string | null;
    createdAt?: number;
    completedAt?: number | null;
  }): PendingLifecycleReportRecord {
    return this.lifecycle.createPendingLifecycleReport(params);
  }

  public upsertPendingLifecycleReport(params: {
    id: string;
    action: LifecycleAction;
    profile: string;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    originSessionId?: string | null;
    originBotId?: string | null;
    status: LifecycleReportStatus;
    summaryMd?: string | null;
    logPath?: string | null;
    createdAt?: number;
    completedAt?: number | null;
  }): PendingLifecycleReportRecord {
    return this.lifecycle.upsertPendingLifecycleReport(params);
  }

  public getPendingLifecycleReport(id: string): PendingLifecycleReportRecord | null {
    return this.lifecycle.getPendingLifecycleReport(id);
  }

  public listPendingLifecycleReports(
    opts: {
      profile?: string;
      status?: LifecycleReportStatus | LifecycleReportStatus[];
      unconsumedOnly?: boolean;
      limit?: number;
    } = {},
  ): PendingLifecycleReportRecord[] {
    return this.lifecycle.listPendingLifecycleReports(opts);
  }

  public listUnconsumedLifecycleReports(limit = 50): PendingLifecycleReportRecord[] {
    return this.lifecycle.listUnconsumedLifecycleReports(limit);
  }

  public hasUnconsumedLifecycleReportForSession(sessionId: string): boolean {
    return this.lifecycle.hasUnconsumedLifecycleReportForSession(sessionId);
  }

  public updatePendingLifecycleReport(
    id: string,
    patch: {
      status?: LifecycleReportStatus;
      summaryMd?: string | null;
      logPath?: string | null;
      completedAt?: number | null;
    },
  ): PendingLifecycleReportRecord | null {
    return this.lifecycle.updatePendingLifecycleReport(id, patch);
  }

  public claimLifecycleReportForConsumption(
    id: string,
    opts: {
      now?: number;
      reconcileStatus?: LifecycleTerminalReportStatus;
      summaryMd?: string | null;
      logPath?: string | null;
      completedAt?: number | null;
    } = {},
  ): PendingLifecycleReportRecord | null {
    return this.lifecycle.claimLifecycleReportForConsumption(id, opts);
  }

  public listInflightDrainJobs(excludeSessionId?: string): LifecycleDrainActiveJob[] {
    return this.lifecycle.listInflightDrainJobs(excludeSessionId);
  }

  public countQueuedTurnJobs(): number {
    return this.lifecycle.countQueuedTurnJobs();
  }

  public getProviderHealth(
    filter?: CircuitResetFilter & { now?: number },
  ): ProviderHealthEntry[] {
    return this.failover.getProviderHealth(filter);
  }

  public resetProviderCircuit(
    filter?: CircuitResetFilter,
  ): { resetCount: number; clearedKeys: string[] } {
    return this.failover.resetProviderCircuit(filter);
  }

  public recordProviderSuccess(target: CircuitTargetKey, now = Date.now()): ProviderHealthEntry {
    return this.failover.recordProviderSuccess(target, now);
  }

  public recordProviderFailure(
    target: CircuitTargetKey,
    opts: {
      errorClass: FailoverErrorClass;
      message?: string;
      retryAfterMs?: number;
      failureThreshold?: number;
      cooldownMs?: number;
      now?: number;
    },
  ): ProviderHealthEntry {
    return this.failover.recordProviderFailure(target, opts);
  }

  public getRunMutatingToolCallCount(runId: string, reportedCount?: number): number {
    return this.failover.getRunMutatingToolCallCount(runId, reportedCount);
  }

  public evaluateTurnFailover(params: {
    sessionId: string;
    runId?: string;
    errorClass?: FailoverErrorClass;
    retryableForFailover?: boolean;
    errorCode?: string;
    errorMessage: string;
    mutatingToolCalls?: number;
    failoverAttemptInTurn: number;
    triedTargets?: ReadonlyArray<{ provider: string; model: string }>;
    retryAfterMs?: number;
    now?: number;
  }): FailoverDecision {
    return this.failover.evaluateTurnFailover(params);
  }

  public applyFailoverTransition(
    params: ApplyFailoverTransitionParams,
  ): ApplyFailoverTransitionResult {
    return this.failover.applyFailoverTransition(params);
  }

  public recordAcpExtension(params: RecordAcpExtensionParams): RecordAcpExtensionResult {
    return this.failover.recordAcpExtensionEvent(params);
  }

  public reconcileTerminalStatusSnapshot(
    nodeId: string,
    terminals: readonly TerminalStatusEntry[],
    now = Date.now(),
    opts?: ReconcileTerminalStatusOptions,
  ): ReconcileTerminalStatusResult {
    return this.terminalAttention.reconcileTerminalStatusSnapshot(nodeId, terminals, now, opts);
  }

  public listTerminalAttention(
    filter?: TerminalAttentionListFilter,
  ): TerminalAttentionRecord[] {
    return this.terminalAttention.listTerminalAttention(filter);
  }

  public getTerminalAttention(id: string): TerminalAttentionRecord | null {
    return this.terminalAttention.getTerminalAttention(id);
  }

  public markTerminalAttentionReplied(
    id: string,
    now = Date.now(),
  ): TerminalAttentionRecord | null {
    return this.terminalAttention.markTerminalAttentionReplied(id, now);
  }

  public dismissTerminalAttention(
    id: string,
    now = Date.now(),
  ): TerminalAttentionRecord | null {
    return this.terminalAttention.dismissTerminalAttention(id, now);
  }

  public resolveAllTerminalAttentionForOfflineNode(
    nodeId?: string,
    now = Date.now(),
  ): TerminalAttentionRecord[] {
    return this.terminalAttention.resolveAllTerminalAttentionForOfflineNode(nodeId, now);
  }

  public recordHookRun(params: RecordHookRunParams): HubHookRunRecord {
    return this.hooksAndRelay.recordHookRun(params);
  }

  public listHookRuns(filter?: HookRunListFilter): HookRunListResult {
    return this.hooksAndRelay.listHookRuns(filter);
  }

  public getHookRunStats(hookId?: string): HubHookSummaryStats {
    return this.hooksAndRelay.getHookRunStats(hookId);
  }

  public getHookRunStatsByHook(): Record<string, HubHookSummaryStats> {
    return this.hooksAndRelay.getHookRunStatsByHook();
  }

  public pruneExcessHookRuns(maxRows?: number): number {
    return this.hooksAndRelay.pruneExcessHookRuns(maxRows);
  }

  public pairRelayPeer(params: PairRelayPeerParams): RelayPeerRecord {
    return this.hooksAndRelay.pairRelayPeer(params);
  }

  public getRelayPeer(peerId: string): RelayPeerRecord | null {
    return this.hooksAndRelay.getRelayPeer(peerId);
  }

  public getRelayPeerByFingerprint(fingerprint: string): RelayPeerRecord | null {
    return this.hooksAndRelay.getRelayPeerByFingerprint(fingerprint);
  }

  public listRelayPeers(filter?: RelayPeerListFilter): RelayPeerRecord[] {
    return this.hooksAndRelay.listRelayPeers(filter);
  }

  public updateRelayPeer(peerId: string, patch: UpdateRelayPeerParams): RelayPeerRecord | null {
    return this.hooksAndRelay.updateRelayPeer(peerId, patch);
  }

  public touchRelayPeerLastSeen(peerId: string, now?: number): boolean {
    return this.hooksAndRelay.touchRelayPeerLastSeen(peerId, now);
  }

  public revokeRelayPeer(peerId: string, now?: number): RelayPeerRecord | null {
    return this.hooksAndRelay.revokeRelayPeer(peerId, now);
  }

  public upsertActiveRelayPeer(params: PairRelayPeerParams): RelayPeerRecord {
    return this.hooksAndRelay.upsertActiveRelayPeer(params);
  }

  // ---------- Cross-Hub Federation External Delegations (SQLite v21) ----------

  public createExternalDelegation(
    params: CreateExternalDelegationParams,
  ): CreateExternalDelegationResult {
    return this.externalDelegations.createExternalDelegation(params);
  }

  public getExternalDelegation(id: string): ExternalDelegationRecord | null {
    return this.externalDelegations.getExternalDelegation(id);
  }

  public verifyExternalDelegationCallbackToken(
    id: string,
    providedToken: string,
  ): ExternalDelegationRecord | null {
    return this.externalDelegations.verifyCallbackToken(id, providedToken);
  }

  public listExternalDelegations(
    filter?: ListExternalDelegationsFilter,
  ): ExternalDelegationRecord[] {
    return this.externalDelegations.listExternalDelegations(filter);
  }

  public summarizeExternalDelegations(): ExternalDelegationsSummaryCounts {
    return this.externalDelegations.summarizeExternalDelegations();
  }

  public listExternalDelegationsForSession(
    sessionId: string,
    opts?: { scope?: ExternalDelegationScope },
  ): ExternalDelegationRecord[] {
    return this.externalDelegations.listExternalDelegationsForSession(sessionId, opts);
  }

  public getDelegationAncestorSessionIds(sessionId: string): string[] {
    return this.externalDelegations.getDelegationAncestorSessionIds(sessionId);
  }

  public updateExternalDelegation(
    id: string,
    params: UpdateExternalDelegationParams,
  ): UpdateExternalDelegationResult | null {
    return this.externalDelegations.updateExternalDelegation(id, params);
  }

  public resolveActiveExternalDelegationParent(parentSessionId: string): SessionRecord | null {
    return this.externalDelegations.resolveActiveParentSession(parentSessionId);
  }

  public listStaleRunningExternalDelegations(
    staleThresholdMs: number,
    now = Date.now(),
  ): ExternalDelegationRecord[] {
    return this.externalDelegations.listStaleRunningExternalDelegations(staleThresholdMs, now);
  }

  // ---------- Target-Hub Session Completion Callbacks (SQLite v22) ----------

  public registerSessionCompletionCallback(
    params: RegisterSessionCompletionCallbackParams,
  ): SessionCompletionCallbackRecord {
    return this.completionCallbacks.register(params);
  }

  public getSessionCompletionCallback(id: string): SessionCompletionCallbackRecord | null {
    return this.completionCallbacks.get(id);
  }

  public listSessionCompletionCallbacks(
    sessionId: string,
    opts?: { activeOnly?: boolean },
  ): SessionCompletionCallbackRecord[] {
    return this.completionCallbacks.listBySession(sessionId, opts);
  }

  public markSessionCompletionCallbackTerminalDelivered(id: string, now = Date.now()): boolean {
    return this.completionCallbacks.markTerminalDelivered(id, now);
  }

  public hasPendingAsyncContinuation(sessionId: string): PendingAsyncContinuationResult {
    return this.completionCallbacks.hasPendingAsyncContinuation(sessionId);
  }

  public enqueueFederationProgressCallbacksIfDue(params: {
    sessionId: string;
    generation: number;
    stepCount: number;
    summary?: string;
    branchName?: string;
    prUrl?: string;
    minIntervalMs?: number;
    force?: boolean;
    now?: number;
  }): string[] {
    return this.completionCallbacks.enqueueProgressCallbacksIfDue(params);
  }

  public enqueueFederationTerminalCallbacksForSession(params: {
    sessionId: string;
    generation: number;
    status: "completed" | "failed" | "cancelled";
    stepCount: number;
    summary?: string;
    branchName?: string;
    prUrl?: string;
    now?: number;
  }): string[] {
    return this.completionCallbacks.enqueueTerminalCallbacksForSession(params);
  }

  // ---------- Mobile Client Devices, Delta Sync & Push Channels (SQLite v23) ----------

  public registerClientDevice(params: RegisterClientDeviceParams): ClientDeviceRecord {
    return this.mobileDevicesSync.registerClientDevice(params);
  }

  public getClientDevice(deviceId: string): ClientDeviceRecord | null {
    return this.mobileDevicesSync.getClientDevice(deviceId);
  }

  public getClientDeviceByFingerprint(fingerprint: string): ClientDeviceRecord | null {
    return this.mobileDevicesSync.getClientDeviceByFingerprint(fingerprint);
  }

  public authenticateClientDeviceByTokenHash(tokenHash: string): ClientDeviceRecord | null {
    return this.mobileDevicesSync.authenticateClientDeviceByTokenHash(tokenHash);
  }

  public listClientDevices(filter?: ClientDeviceListFilter): ClientDeviceRecord[] {
    return this.mobileDevicesSync.listClientDevices(filter);
  }

  public touchClientDeviceLastSeen(deviceId: string, now = Date.now()): boolean {
    return this.mobileDevicesSync.touchClientDeviceLastSeen(deviceId, now);
  }

  public updateClientDevice(
    deviceId: string,
    patch: UpdateClientDeviceParams,
  ): ClientDeviceRecord | null {
    return this.mobileDevicesSync.updateClientDevice(deviceId, patch);
  }

  public rotateClientDeviceToken(
    deviceId: string,
    newTokenHash: string,
  ): ClientDeviceRecord | null {
    return this.mobileDevicesSync.rotateClientDeviceToken(deviceId, newTokenHash);
  }
  public revokeClientDevice(deviceId: string, now = Date.now()): ClientDeviceRecord | null {
    return this.mobileDevicesSync.revokeClientDevice(deviceId, now);
  }

  public recordSyncChange(
    entityType: SyncEntityType,
    entityId: string,
    op: SyncOp = "upsert",
    updatedAt = Date.now(),
  ): number {
    return this.mobileDevicesSync.recordSyncChange(entityType, entityId, op, updatedAt);
  }

  public pruneSyncChangelog(opts?: {
    maxRows?: number;
    maxAgeMs?: number;
    now?: number;
  }): number {
    return this.mobileDevicesSync.pruneSyncChangelog(opts);
  }

  public getSyncWatermarks(): SyncWatermarks {
    return this.mobileDevicesSync.getSyncWatermarks();
  }

  public listSyncChangesAfter(afterSyncSeq: number, limit = 200): SyncDeltaQueryResult {
    return this.mobileDevicesSync.listSyncChangesAfter(afterSyncSeq, limit);
  }

  public upsertDevicePushChannel(
    deviceId: string,
    input: UpsertDevicePushChannelInput,
    now = Date.now(),
  ): DevicePushChannelSummary {
    return this.mobileDevicesSync.upsertDevicePushChannel(deviceId, input, now);
  }

  public setDevicePushSessionMuted(
    deviceId: string,
    sessionId: string,
    muted: boolean,
    now = Date.now(),
  ): DevicePushChannelSummary {
    return this.mobileDevicesSync.setDevicePushSessionMuted(deviceId, sessionId, muted, now);
  }

  public getDevicePushChannelSummary(deviceId: string): DevicePushChannelSummary | null {
    return this.mobileDevicesSync.getDevicePushChannelSummary(deviceId);
  }

  public getDevicePushChannelInternal(deviceId: string): DevicePushChannelInternalRecord | null {
    return this.mobileDevicesSync.getDevicePushChannelInternal(deviceId);
  }

  public listEnabledDevicePushChannelsForEvent(
    eventKind: MobilePushEventKind,
  ): DevicePushChannelInternalRecord[] {
    return this.mobileDevicesSync.listEnabledDevicePushChannelsForEvent(eventKind);
  }

  // ---------- Durable Hub Hooks & Periodic SQLite Maintenance (SQLite v25) ----------

  public upsertHubHook(params: {
    id: string;
    definitionJson: string;
    webhookSecret?: string | null;
    now?: number;
  }): void {
    this.hooksAndRelay.upsertHubHook(params);
  }

  public deleteHubHook(id: string): boolean {
    return this.hooksAndRelay.deleteHubHook(id);
  }

  public listHubHooks(): Array<{
    id: string;
    definitionJson: string;
    webhookSecret: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    return this.hooksAndRelay.listHubHooks();
  }

  public runMaintenance(opts?: {
    now?: number;
    outboxMaxAgeMs?: number;
    receiptsMaxAgeMs?: number;
    hookRunsMaxAgeMs?: number;
    anomaliesMaxAgeMs?: number;
  }): {
    prunedOutbox: number;
    prunedReceipts: number;
    prunedHookRuns: number;
    prunedSyncChangelog: number;
    prunedAnomalies: number;
  } {
    const now = opts?.now ?? Date.now();
    const outboxCutoff = now - (opts?.outboxMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000);
    const receiptsCutoff = now - (opts?.receiptsMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000);
    const hookRunsCutoff = now - (opts?.hookRunsMaxAgeMs ?? 30 * 24 * 60 * 60 * 1000);
    const anomaliesCutoff = now - (opts?.anomaliesMaxAgeMs ?? 30 * 24 * 60 * 60 * 1000);

    let prunedOutbox = 0;
    let prunedReceipts = 0;
    let prunedHookRuns = 0;
    let prunedSyncChangelog = 0;
    let prunedAnomalies = 0;

    this.ctx.coreDb.transaction(() => {
      prunedOutbox = Number(
        this.ctx.coreDb.db
          .prepare(
            `DELETE FROM outbox_effects
             WHERE status IN ('done', 'dead', 'retired') AND updated_at < ?`,
          )
          .run(outboxCutoff).changes ?? 0,
      );
      prunedReceipts = Number(
        this.ctx.coreDb.db
          .prepare("DELETE FROM mutation_receipts WHERE created_at < ?")
          .run(receiptsCutoff).changes ?? 0,
      );
      prunedHookRuns = Number(
        this.ctx.coreDb.db
          .prepare("DELETE FROM hub_hook_runs WHERE created_at < ?")
          .run(hookRunsCutoff).changes ?? 0,
      );
      prunedSyncChangelog = this.ctx.pruneSyncChangelogInTx({ now });
      prunedAnomalies = Number(
        this.ctx.coreDb.db
          .prepare(
            `DELETE FROM agent_anomalies
             WHERE status IN ('resolved', 'dismissed') AND COALESCE(resolved_at, last_seen_at) < ?`,
          )
          .run(anomaliesCutoff).changes ?? 0,
      );
    });

    if (this.ctx.coreDb.dbPath !== ":memory:") {
      try {
        this.ctx.coreDb.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // Best-effort WAL checkpoint
      }
    }

    return {
      prunedOutbox,
      prunedReceipts,
      prunedHookRuns,
      prunedSyncChangelog,
      prunedAnomalies,
    };
  }

  // ---------- Cost Budgets (v26) ----------

  public createCostBudget(input: CostBudgetCreateInput): CostBudgetRecord {
    return this.costBudgets.createCostBudget(input);
  }

  public getCostBudget(id: string): CostBudgetRecord | null {
    return this.costBudgets.getCostBudget(id);
  }

  public listCostBudgets(opts?: {
    scopeType?: CostBudgetScopeType;
    scopeId?: string;
    enabledOnly?: boolean;
  }): CostBudgetRecord[] {
    return this.costBudgets.listCostBudgets(opts);
  }

  public updateCostBudget(id: string, patch: CostBudgetUpdateInput): CostBudgetRecord | null {
    return this.costBudgets.updateCostBudget(id, patch);
  }

  public deleteCostBudget(id: string): boolean {
    return this.costBudgets.deleteCostBudget(id);
  }

  public getCostBudgetsStatus(now = Date.now()): CostBudgetStatusResponse {
    return this.costBudgets.getCostBudgetsStatus(now);
  }

  // ---------- Bounded State Memory Stats & Consolidation Runs (v28) ----------

  public recordMemoryCardHit(params: RecordMemoryCardHitParams): MemoryCardStatRecord {
    return this.memoryStats.recordMemoryCardHit(params);
  }

  public listMemoryCardStats(filter?: ListMemoryCardStatsFilter): MemoryCardStatRecord[] {
    return this.memoryStats.listMemoryCardStats(filter);
  }

  public deleteMemoryCardStat(params: DeleteMemoryCardStatParams): boolean {
    return this.memoryStats.deleteMemoryCardStat(params);
  }

  public flagMemoryCardStale(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    category: MemoryCardCategory;
    key: string;
    staleFlaggedAt?: number | null;
    now?: number;
  }): MemoryCardStatRecord {
    return this.memoryStats.flagMemoryCardStale(params);
  }

  public recordMemoryConsolidationRun(
    params: RecordMemoryConsolidationRunParams,
  ): MemoryConsolidationRun {
    return this.memoryStats.recordMemoryConsolidationRun(params);
  }

  public listMemoryConsolidationRuns(
    filter?: ListMemoryConsolidationRunsFilter,
  ): MemoryConsolidationRun[] {
    return this.memoryStats.listMemoryConsolidationRuns(filter);
  }

  // ---------- Knowledge & Memory OS v2 Phase 2 (v42: Hybrid Index, Live State Boards, Skill Seeds) ----------

  public listKnowledgeChunkHashes(): Map<string, string> {
    return this.knowledgeV2.listKnowledgeChunkHashes();
  }

  public upsertKnowledgeChunks(chunks: readonly KnowledgeChunkUpsertInput[]): { upserted: number } {
    return this.knowledgeV2.upsertKnowledgeChunks(chunks);
  }

  public deleteKnowledgeChunksByIds(chunkIds: readonly string[]): number {
    return this.knowledgeV2.deleteKnowledgeChunksByIds(chunkIds);
  }

  public listKnowledgeChunks(filter?: {
    docKinds?: readonly KnowledgeChunkDocKind[];
    chunkIds?: readonly string[];
  }): KnowledgeChunkRecord[] {
    return this.knowledgeV2.listKnowledgeChunks(filter);
  }

  public searchKnowledgeChunksFts(
    terms: readonly string[],
    opts?: { limit?: number },
  ): KnowledgeChunkFtsMatch[] {
    return this.knowledgeV2.searchKnowledgeChunksFts(terms, opts);
  }

  public listKnowledgeEmbeddings(modelId?: string): KnowledgeEmbeddingRecord[] {
    return this.knowledgeV2.listKnowledgeEmbeddings(modelId);
  }

  public listChunksMissingEmbeddings(modelId: string, limit?: number): KnowledgeChunkRecord[] {
    return this.knowledgeV2.listChunksMissingEmbeddings(modelId, limit);
  }

  public upsertKnowledgeEmbedding(rec: KnowledgeEmbeddingUpsertInput): void {
    this.knowledgeV2.upsertKnowledgeEmbedding(rec);
  }

  public deleteEmbeddingsForOtherModels(activeModelId: string): number {
    return this.knowledgeV2.deleteEmbeddingsForOtherModels(activeModelId);
  }

  public upsertLiveStateBoard(params: UpsertLiveStateBoardParams): LiveStateBoard {
    return this.knowledgeV2.upsertLiveStateBoard(params);
  }

  public getLiveStateBoard(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    key: string;
    includeExpired?: boolean;
    now?: number;
  }): LiveStateBoard | null {
    return this.knowledgeV2.getLiveStateBoard(params);
  }

  public listLiveStateBoards(filter?: ListLiveStateBoardsFilter): LiveStateBoard[] {
    return this.knowledgeV2.listLiveStateBoards(filter);
  }

  public deleteLiveStateBoard(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    key: string;
  }): boolean {
    return this.knowledgeV2.deleteLiveStateBoard(params);
  }

  public pruneExpiredStateBoards(now?: number): number {
    return this.knowledgeV2.pruneExpiredStateBoards(now);
  }

  public createSkillSeed(
    input: SkillSeedCreateInput & { id?: string; now?: number },
  ): SkillSeed {
    return this.knowledgeV2.createSkillSeed(input);
  }

  public getSkillSeed(id: string): SkillSeed | null {
    return this.knowledgeV2.getSkillSeed(id);
  }

  public findDuplicateSkillSeed(params: {
    sourceSession: string;
    title: string;
  }): SkillSeed | null {
    return this.knowledgeV2.findDuplicateSkillSeed(params);
  }

  public listSkillSeeds(filter?: ListSkillSeedsFilter): SkillSeed[] {
    return this.knowledgeV2.listSkillSeeds(filter);
  }

  public updateSkillSeedStatus(
    id: string,
    status: SkillSeedStatus,
    clusterId?: string | null,
    now?: number,
  ): SkillSeed | null {
    return this.knowledgeV2.updateSkillSeedStatus(id, status, clusterId, now);
  }

  public recordKnowledgeReflectionRun(
    params: RecordKnowledgeReflectionRunParams,
  ): KnowledgeReflectionRun {
    return this.knowledgeV2.recordKnowledgeReflectionRun(params);
  }

  public getKnowledgeReflectionRun(id: string): KnowledgeReflectionRun | null {
    return this.knowledgeV2.getKnowledgeReflectionRun(id);
  }

  public listKnowledgeReflectionRuns(limit?: number): KnowledgeReflectionRun[] {
    return this.knowledgeV2.listKnowledgeReflectionRuns(limit);
  }

  public recordKnowledgeAttributionEvent(
    params: RecordKnowledgeAttributionEventParams,
  ): KnowledgeAttributionEvent {
    return this.knowledgeV2.recordKnowledgeAttributionEvent(params);
  }

  public updateTurnAttributionOutcome(params: UpdateTurnAttributionOutcomeParams): number {
    return this.knowledgeV2.updateTurnAttributionOutcome(params);
  }

  public listKnowledgeAttributionEvents(
    filter?: ListKnowledgeAttributionFilter,
  ): KnowledgeAttributionEvent[] {
    return this.knowledgeV2.listKnowledgeAttributionEvents(filter);
  }

  public getKnowledgeItemUtilities(
    filter?: GetKnowledgeItemUtilitiesFilter,
  ): KnowledgeItemUtility[] {
    return this.knowledgeV2.getKnowledgeItemUtilities(filter);
  }

  public listKnowledgeAttributionSessionIdsByItemKey(
    filter?: GetKnowledgeItemUtilitiesFilter,
  ): Map<string, string[]> {
    return this.knowledgeV2.listKnowledgeAttributionSessionIdsByItemKey(filter);
  }

  public listRecentSessionEventsByKinds(params: {
    kinds: readonly string[];
    sinceMs: number;
    untilMs?: number;
    limit?: number;
  }): RecentSessionEventSnippet[] {
    return this.knowledgeV2.listRecentSessionEventsByKinds(params);
  }

  // ---------- Multi-Lane Session Races (v33) ----------

  public createRace(params: CreateRaceParams): SessionRaceRecord {
    return this.sessionRaces.createRace(params);
  }

  public getRace(raceId: string): SessionRaceRecord | null {
    return this.sessionRaces.getRace(raceId);
  }

  public getRaceBySessionId(sessionId: string): SessionRaceRecord | null {
    return this.sessionRaces.getRaceBySessionId(sessionId);
  }

  public listRaces(filter?: ListRacesFilter): SessionRaceRecord[] {
    return this.sessionRaces.listRaces(filter);
  }

  public markRaceLaneEliminated(
    raceId: string,
    laneId: string,
    reason?: string | null,
  ): SessionRaceRecord {
    return this.sessionRaces.markLaneEliminated(raceId, laneId, reason);
  }

  public markRaceLaneFailed(
    raceId: string,
    laneId: string,
    reason?: string | null,
  ): SessionRaceRecord | null {
    return this.sessionRaces.markLaneFailed(raceId, laneId, reason);
  }

  public revealRaceBlindMode(raceId: string): SessionRaceRecord {
    return this.sessionRaces.revealRaceBlindMode(raceId);
  }

  public selectRaceWinner(
    raceId: string,
    laneId: string,
    opts?: { revealBlind?: boolean },
  ): SessionRaceRecord {
    return this.sessionRaces.selectRaceWinner(raceId, laneId, opts);
  }

  public updateRaceStatus(raceId: string, status: SessionRaceStatus): SessionRaceRecord | null {
    return this.sessionRaces.updateRaceStatus(raceId, status);
  }

  public recomputeRaceStatus(raceId: string): SessionRaceRecord | null {
    return this.sessionRaces.recomputeRaceStatus(raceId);
  }

  public deleteRace(raceId: string): boolean {
    return this.sessionRaces.deleteRace(raceId);
  }

  // ---------- Session Follow-Up Prompt Queue (v36) ----------

  public listSessionQueue(sessionId: string): SessionQueueState {
    return this.sessionQueue.listSessionQueue(sessionId);
  }

  public enqueueTurn(
    sessionId: string,
    params: EnqueueTurnParams,
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    return this.sessionQueue.enqueueTurn(sessionId, params);
  }

  public updateQueuedTurn(
    sessionId: string,
    itemId: string,
    patch: UpdateQueuedTurnParams,
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    return this.sessionQueue.updateQueuedTurn(sessionId, itemId, patch);
  }

  public removeQueuedTurn(
    sessionId: string,
    itemId: string,
  ): { removed: boolean; queue: SessionQueueState } {
    return this.sessionQueue.removeQueuedTurn(sessionId, itemId);
  }

  public clearSessionQueue(
    sessionId: string,
  ): { clearedCount: number; queue: SessionQueueState } {
    return this.sessionQueue.clearSessionQueue(sessionId);
  }

  public pauseSessionQueue(sessionId: string, reason: string): SessionQueueState {
    return this.sessionQueue.pauseSessionQueue(sessionId, reason);
  }

  public pauseSessionQueueIfNonEmpty(sessionId: string, reason: string): SessionQueueState | null {
    return this.sessionQueue.pauseSessionQueueIfNonEmpty(sessionId, reason);
  }

  public resumeSessionQueue(sessionId: string): SessionQueueState {
    return this.sessionQueue.resumeSessionQueue(sessionId);
  }

  public dequeueNextTurnForDispatch(
    sessionId: string,
  ): { item: QueuedTurnItem; queue: SessionQueueState } | null {
    return this.sessionQueue.dequeueNextTurnForDispatch(sessionId);
  }

  public requeueTurnAtFront(
    sessionId: string,
    itemId: string,
    opts?: { pauseReason?: string },
  ): SessionQueueState | null {
    return this.sessionQueue.requeueTurnAtFront(sessionId, itemId, opts);
  }

  public promoteQueuedTurnToSteer(
    sessionId: string,
    itemId: string,
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    return this.sessionQueue.promoteQueuedTurnToSteer(sessionId, itemId);
  }

  // ---------- Workflow Recipes & Runs (v38) ----------

  public createWorkflowRun(params: CreateWorkflowRunParams): WorkflowRun {
    return this.workflowRuns.createWorkflowRun(params);
  }

  public getWorkflowRun(runId: string): WorkflowRun | null {
    return this.workflowRuns.getWorkflowRun(runId);
  }

  public getWorkflowRunWithSnapshot(runId: string): WorkflowRunWithSnapshot | null {
    return this.workflowRuns.getWorkflowRunWithSnapshot(runId);
  }

  public listWorkflowRuns(filter?: ListWorkflowRunsFilter): WorkflowRun[] {
    return this.workflowRuns.listWorkflowRuns(filter);
  }

  public findWorkflowRunBySessionId(sessionId: string): WorkflowRunStageMatch | null {
    return this.workflowRuns.findWorkflowRunBySessionId(sessionId);
  }

  public findWorkflowRunByDecisionId(decisionId: string): WorkflowRunStageMatch | null {
    return this.workflowRuns.findWorkflowRunByDecisionId(decisionId);
  }

  public isHookRecipeOrigin(params: { sessionId?: string; workstreamId?: string }): boolean {
    return this.workflowRuns.isHookRecipeOrigin(params);
  }

  public updateWorkflowStageRun(
    runId: string,
    stageId: string,
    patch: UpdateWorkflowStageRunPatch,
  ): WorkflowRun {
    return this.workflowRuns.updateWorkflowStageRun(runId, stageId, patch);
  }

  public resetStagesForLoopBack(
    runId: string,
    targetStageId: string,
    currentStageId: string,
    opts?: { now?: number },
  ): ResetStagesForLoopBackResult {
    return this.workflowRuns.resetStagesForLoopBack(runId, targetStageId, currentStageId, opts);
  }

  public completeWorkflowRun(
    runId: string,
    opts?: { status?: "completed" | "failed"; errorText?: string | null; finishedAt?: number },
  ): WorkflowRun {
    return this.workflowRuns.completeWorkflowRun(runId, opts);
  }

  public cancelWorkflowRun(
    runId: string,
    opts?: { reason?: string; finishedAt?: number },
  ): WorkflowRun {
    return this.workflowRuns.cancelWorkflowRun(runId, opts);
  }

  public tryAcquireWorkflowHookCooldown(
    hookId: string,
    cooldownMs: number,
    now?: number,
  ): HookCooldownAcquireResult {
    return this.workflowRuns.tryAcquireHookCooldown(hookId, cooldownMs, now);
  }

  // ---------- Generic Plugin System Store (v51) ----------

  public getPluginState(pluginId: string): PluginStateRecord | null {
    return this.plugins.getPluginState(pluginId);
  }

  public listPluginStates(): PluginStateRecord[] {
    return this.plugins.listPluginStates();
  }

  public upsertPluginState(params: UpsertPluginStateParams): PluginStateRecord {
    return this.plugins.upsertPluginState(params);
  }

  public deletePluginState(pluginId: string): boolean {
    return this.plugins.deletePluginState(pluginId);
  }

  public getPluginSnapshot(
    pluginId: string,
    sourceId: string,
    scopeKey = "",
  ): PluginSnapshotRecord | null {
    return this.plugins.getPluginSnapshot(pluginId, sourceId, scopeKey);
  }

  public listPluginSnapshots(pluginId?: string): PluginSnapshotRecord[] {
    return this.plugins.listPluginSnapshots(pluginId);
  }

  public upsertPluginSnapshot(params: UpsertPluginSnapshotParams): PluginSnapshotRecord {
    return this.plugins.upsertPluginSnapshot(params);
  }

  public deletePluginSnapshots(pluginId: string): number {
    return this.plugins.deletePluginSnapshots(pluginId);
  }

  public getPluginKv(pluginId: string, key: string): PluginKvRecord | null {
    return this.plugins.getPluginKv(pluginId, key);
  }

  public listPluginKv(pluginId: string): PluginKvRecord[] {
    return this.plugins.listPluginKv(pluginId);
  }

  public setPluginKv(
    pluginId: string,
    key: string,
    value: unknown,
    now?: number,
  ): PluginKvRecord {
    return this.plugins.setPluginKv(pluginId, key, value, now);
  }

  public deletePluginKv(pluginId: string, key: string): boolean {
    return this.plugins.deletePluginKv(pluginId, key);
  }

  // ---------- Unified CollabRoom Store (v52) ----------

  public createCollabRoom(
    room: CollabRoomRecord,
    opts?: {
      members?: readonly CollabMemberRecord[];
      watchdog?: StallWatchdogState;
      memberLastSeenGoalRevision?: Record<string, number>;
    },
  ): CollabRoomRecord {
    return this.collabRooms.createRoom(room, opts);
  }

  public getCollabRoom(roomId: string): CollabRoomRecord | null {
    return this.collabRooms.getRoom(roomId);
  }

  public findCollabRoomByParentSessionId(
    parentSessionId: string,
    kind?: CollabRoomKind,
  ): CollabRoomRecord | null {
    return this.collabRooms.findRoomByParentSessionId(parentSessionId, kind);
  }

  public getCollabRoomState(roomId: string): CollabRoomState | null {
    return this.collabRooms.getRoomState(roomId);
  }

  public listCollabRooms(filter?: ListCollabRoomsFilter): CollabRoomSummary[] {
    return this.collabRooms.listRooms(filter);
  }

  public updateCollabRoom(roomId: string, patch: UpdateCollabRoomPatch): CollabRoomRecord {
    return this.collabRooms.updateRoom(roomId, patch);
  }

  public listCollabRoomMembers(roomId: string): CollabMemberRecord[] {
    return this.collabRooms.listMembers(roomId);
  }

  public getCollabRoomMember(roomId: string, memberIdOrHandle: string): CollabMemberRecord | null {
    return this.collabRooms.getMember(roomId, memberIdOrHandle);
  }

  public findCollabRoomMemberByPrivateSessionId(sessionId: string): CollabRoomMemberLookup | null {
    return this.collabRooms.findMemberByPrivateSessionId(sessionId);
  }

  public upsertCollabRoomMember(member: CollabMemberRecord, nowMs?: number): CollabMemberRecord {
    return this.collabRooms.upsertMember(member, nowMs);
  }

  public removeCollabRoomMember(
    roomId: string,
    memberIdOrHandle: string,
    nowMs?: number,
  ): CollabMemberRecord | null {
    return this.collabRooms.removeMember(roomId, memberIdOrHandle, nowMs);
  }

  public updateCollabRoomMemberReadCursor(
    roomId: string,
    memberId: string,
    lastReadSeq: number,
    lastSeenGoalRevision?: number,
    nowMs?: number,
  ): CollabMemberRecord {
    return this.collabRooms.updateMemberReadCursor(
      roomId,
      memberId,
      lastReadSeq,
      lastSeenGoalRevision,
      nowMs,
    );
  }

  public updateCollabRoomMemberRecord(
    roomId: string,
    memberIdOrHandle: string,
    patch: {
      state?: CollabMemberState;
      privateSessionId?: string;
      lastReadSeq?: number;
      lastPostSeq?: number;
      lastActivityAt?: number;
      provider?: string;
      model?: string;
      effort?: EffortLevel;
      worktreeBranch?: string;
      channels?: string[];
      usage?: CollabMemberUsage;
    },
    nowMs?: number,
  ): CollabMemberRecord {
    return this.collabRooms.updateMemberRecord(roomId, memberIdOrHandle, patch, nowMs);
  }

  public appendCollabRoomPost(
    roomId: string,
    postInput: Omit<CollabBoardPost, "seq" | "roomId"> & { seq?: number },
    roomCounters?: {
      botTurnsSinceOwner?: number;
      autoHopsSinceOwner?: number;
      watchdog?: StallWatchdogState;
      memberLastSeenGoalRevision?: Record<string, number>;
      authorLastReadSeq?: number;
      nowMs?: number;
    },
  ): CollabBoardPost {
    return this.collabRooms.appendPostTransactional(roomId, postInput, roomCounters);
  }

  public listCollabRoomPosts(roomId: string, filter?: ListCollabPostsFilter): CollabBoardPost[] {
    return this.collabRooms.listPosts(roomId, filter);
  }

  public revealCollabRoomBlindPosts(
    roomId: string,
    blindRoundId: string,
    nextStage?: CollabCouncilStage,
    nowMs?: number,
  ): { revealedSeqs: number[]; room: CollabRoomRecord } {
    return this.collabRooms.revealBlindPostsTransactional(roomId, blindRoundId, nextStage, nowMs);
  }

  public saveCollabRoomGoalAndTasks(
    roomId: string,
    goal: CollabGoalBlackboard,
    opts?: { status?: CollabRoomStatus; nowMs?: number },
  ): CollabRoomRecord {
    return this.collabRooms.saveGoalAndTasksTransactional(roomId, goal, opts);
  }

  public listCollabRoomTasks(roomId: string): CollabTaskNode[] {
    return this.collabRooms.listTasks(roomId);
  }

  public getCollabRoomTask(roomId: string, taskId: string): CollabTaskNode | null {
    return this.collabRooms.getTask(roomId, taskId);
  }

  public findCollabRoomTaskByExecutionSessionId(
    sessionId: string,
  ): CollabRoomTaskExecutionLookup | null {
    return this.collabRooms.findTaskByExecutionSessionId(sessionId);
  }

  public saveCollabRoomState(state: CollabRoomState): CollabRoomState {
    return this.collabRooms.saveRoomStateTransactional(state);
  }
}
