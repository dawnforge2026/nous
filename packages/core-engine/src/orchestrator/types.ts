import type {
  AcpPermissionPolicy,
  AcpWarmPoolDiagnostics,
  ApprovalRiskTier,
  ApprovalRulesConfig,
  ArtifactRef,
  BrowserLaunchMode,
  BrowserSsoStatus,
  BrowserTakeoverHandoffKind,
  BrowserTakeoverOrigin,
  BrowserTakeoverRecord,
  BrowserTakeoverStatus,
  ChildReportMeta,
  ClientDeviceScope,
  DecisionOptionInput,
  DecisionRequestRecord,
  DecisionStatus,
  DelegationWakePolicy,
  EffortLevel,
  FailoverPolicy,
  FallbackProviderTarget,
  HookEventName,
  HookKind,
  HookRunOutcome,
  HubHookRunRecord,
  McpServerConfig,
  McpToolGroup,
  NodeCapabilities,
  ObservatoryRange,
  OutboxLane,
  ParentWakeupMode,
  PermissionLevel,
  Platform,
  RelayPeerStatus,
  SessionCompletionCallbackInput,
  SessionContextMode,
  SessionDerivedState,
  SessionEdgeKind,
  SessionForkStrategy,
  SessionPermissionMode,
  SessionPlanSnapshot,
  SessionStatus,
  SubagentSummaryRecord,
  TerminalAttentionRecord,
  TerminalAttentionStatus,
  WorkstreamRecord,
} from "@nous/protocol";
import type { ContinuityBriefGenerator } from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";

/**
 * Default reconnect revival window for dead-lettered control-lane effects (`policy.approval_resolve`,
 * `node.cancel`): strictly covers NodeAgent's 310_000ms approval wait timeout.
 */
export const DEFAULT_CONTROL_REVIVAL_WINDOW_MS = 315_000;

export interface ListSessionEventsOptions {
  limit?: number;
  afterSeq?: number;
  beforeSeq?: number;
  tail?: number;
  turnsLimit?: number;
  maxEvents?: number;
  includeSuperseded?: boolean;
  /** When true, excludes granular internal subagent execution rows (`subagent_id IS NOT NULL`). */
  excludeSubagentDetails?: boolean;
}

export interface ListSubagentEventsOptions {
  onlyErrors?: boolean;
  limit?: number;
  beforeSeq?: number;
  afterSeq?: number;
  tail?: number;
  includeSuperseded?: boolean;
}

export interface ListSubagentEventsResult {
  summary: SubagentSummaryRecord | null;
  events: DurableEventBroadcast[];
  hasMore: boolean;
  totalCount: number;
  errorCount: number;
}

export interface ObservatoryQueryOptions {
  range?: ObservatoryRange;
  rangeHours?: number;
  botId?: string;
  now?: number;
}

export interface LiveStepUsage {
  sessionId: string;
  rootSessionId?: string;
  runId?: string;
  generation?: number;
  inputTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  currentContextTokens: number;
  peakContextTokens?: number;
  flushedInputTokens?: number;
  flushedCachedTokens?: number;
  flushedOutputTokens?: number;
  subagentStepCount?: number;
  turnIndex?: number;
  stepIndex?: number;
  updatedAt?: number;
}

export interface SessionMetricsUpdatedNotification {
  sessionId: string;
  rootSessionId: string;
  runId?: string;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  lastTurnInputTokens: number;
  lastTurnContextTokens: number | null;
  peakContextTokens: number;
  stepCount: number;
  subagentStepCount?: number;
  timestamp: number;
}

export const DEFAULT_LIVE_USAGE_FLUSH_INTERVAL_MS = 12_000;
export const DEFAULT_LIVE_USAGE_FLUSH_STEP_THRESHOLD = 5;

export const LONG_CONTEXT_WINDOW_THRESHOLD_TOKENS = 500_000;

export const DEFAULT_STANDARD_ROLLOVER_SOFT_WARN_STEPS = 180;

export const DEFAULT_STANDARD_ROLLOVER_HARD_STEPS = 250;

export const DEFAULT_LONG_CONTEXT_ROLLOVER_SOFT_WARN_STEPS = 450;

export const DEFAULT_LONG_CONTEXT_ROLLOVER_HARD_STEPS = 600;

export interface RolloverStepLimits {
  standardSoftWarnSteps?: number;
  standardHardRolloverSteps?: number;
  longContextSoftWarnSteps?: number;
  longContextHardRolloverSteps?: number;
  longContextWindowThresholdTokens?: number;
}

export interface CoreOrchestratorOptions {
  generateContinuityBrief?: ContinuityBriefGenerator;
  continuityBriefTimeoutMs?: number;
  continuityBriefMaxChars?: number;
  rolloverStepLimits?: RolloverStepLimits;
  liveUsageFlushIntervalMs?: number;
  liveUsageFlushStepThreshold?: number;
  redactSecrets?: (text: string) => string;
}

export interface SubmitTurnParams {
  callerId: string;
  requestId: string;
  sessionId: string;
  userPrompt: string;
  cwd?: string;
  systemPrompt?: string;
  systemContextUpdate?: string;
  /** Optional KV-cache-safe per-turn ephemeral context forwarded to `node.run_turn` (never persisted in `user_msg` or FTS). */
  ephemeralContext?: string;
  /** Optional human-readable preview overriding `first_user_preview` (Turn 1) and `last_message_preview` while keeping full `userPrompt` in `user_msg`. */
  displayPreview?: string;
  allowNewRootOnBudgetExceeded?: boolean;
  precomputedContinuityBrief?: string;
  parentJobId?: string;
  cronJobId?: string;
  artifacts?: unknown[];
  permissionLevel?: PermissionLevel;
  permissionMode?: SessionPermissionMode;
  acpPermissionPolicy?: AcpPermissionPolicy;
  mcpServers?: McpServerConfig[];
  additionalReadDirs?: string[];
  useSandbox?: boolean;
  eventKind?: "user_msg" | "child_report";
  eventMeta?: Record<string, unknown>;
  /** Optional client-generated message ID echoed on the durable `user_msg` event and HTTP 202 receipt. */
  clientMessageId?: string;
  /** Optional target-Hub completion callback registered atomically with the turn (token never stored in events/receipts). */
  completionCallback?: SessionCompletionCallbackInput;
  /**
   * Optional explicit turn-origin parent-wakeup override:
   * - `false`: force `jobs.wake_parent = 0` for this turn (e.g. `nous_bot_delegate({ wakeParentOnComplete: false })`).
   * - `true`: force `jobs.wake_parent = 1` when on a non-muted delegation lane.
   * - `"inherit"`: inherit previous job's `wake_parent` even if HTTP `x-caller-id` overrides `http:retry` / `http:compact`.
   */
  wakeParent?: boolean | "inherit";
}

export interface JobWakeupInfo {
  runId: string;
  callerId: string | null;
  wakeParent: number | null;
  state: string;
}

export interface SubmitTurnResult {
  deduplicated: boolean;
  sessionId: string;
  rolledOverFrom?: string;
  rolloverReason?: string;
  continuityBrief?: string;
  newRootSessionId?: string;
  handoffInjected?: boolean;
  runId: string;
  jobId: string;
  turnIndex: number;
  generation: number;
  clientMessageId?: string;
}

export interface NodeTelemetryUpdate {
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  memoryTotalMb?: number | null;
  agentVersion?: string | null;
  acpWarmPool?: AcpWarmPoolDiagnostics | null;
}

export interface SessionSearchHit {
  sessionId: string;
  botId: string;
  sessionTitle: string | null;
  turnIndex: number;
  role: string;
  snippet: string;
  content: string;
}

export type CoreSessionEdgeKind = SessionEdgeKind | "room_lane";

export interface PendingApprovalSummary {
  approvalId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  sessionTitle: string | null;
  edgeKind?: CoreSessionEdgeKind;
  parentSessionId?: string | null;
  toolName: string;
  summary: string;
  commandPreview?: string;
  matchedRule?: string;
  matchedSnippet?: string;
  denyAllowSession?: boolean;
  riskTier?: ApprovalRiskTier;
  grantScopeHint?: string;
  level: string;
  source?: string;
  rawInput?: unknown;
  createdAt: number;
  expiresAt?: number;
}

export interface FailedJobSummary {
  jobId: string;
  runId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  cronJobId?: string | null;
  sessionTitle: string | null;
  errorText: string | null;
  dismissedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
}

export interface JobRecord {
  id: string;
  runId: string;
  sessionId: string;
  parentJobId: string | null;
  cronJobId: string | null;
  nodeId: string;
  generation: number;
  permissionLevel: PermissionLevel;
  state: string;
  errorText: string | null;
  dismissedAt: number | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface JobsAutoDismissedNotification {
  sessionId: string;
  runId?: string | null;
  cronJobId: string | null;
  dismissedCount: number;
  timestamp: number;
}

export interface ChannelBindingRecord {
  channelId: string;
  externalKey: string;
  sessionId: string;
  meta: Record<string, unknown>;
  updatedAt: number;
}

export interface PendingChildReport {
  id: string;
  parentSessionId: string;
  childSessionId: string;
  botName: string;
  status: string;
  summaryText: string;
  batchId?: string | null;
  meta?: ChildReportMeta | null;
  createdAt: number;
}

export interface DelegationBatchRecord {
  id: string;
  parentSessionId: string;
  workstreamId: string | null;
  wakePolicy: DelegationWakePolicy;
  expectedSessions: string[];
  completedSessions: string[];
  status: "open" | "flushed" | "cancelled";
  createdAt: number;
  updatedAt: number;
}

export type WorkstreamSummaryRecord = WorkstreamRecord & {
  activeSessionCount: number;
  totalSessionCount: number;
  activeWorktreeCount: number;
  docCount: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  knownCostUsd?: number | null;
  costCoverageRatio?: number;
  pendingAttentionCount: number;
  openBatchCount: number;
};

export interface NodeRecord {
  id: string;
  name: string;
  platform: Platform;
  arch: "x64" | "arm64";
  publicKey: string;
  status: "online" | "offline" | "draining";
  capabilities: NodeCapabilities;
  allowedRoots: string[];
  readOnlyRoots?: string[];
  lastHeartbeat: number;
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  memoryTotalMb?: number | null;
  agentVersion?: string | null;
  acpWarmPool?: AcpWarmPoolDiagnostics | null;
  offlineDismissedAt?: number | null;
}

export interface BotRecord {
  id: string;
  name: string;
  slug: string;
  description?: string;
  defaultProjectId?: string | null;
  defaultNodeId: string;
  defaultProvider: string;
  defaultModel: string;
  defaultEffort: EffortLevel;
  permissionPolicy: PermissionLevel;
  permissionMode: SessionPermissionMode;
  acpPermissionPolicy?: AcpPermissionPolicy;
  approvalRules?: ApprovalRulesConfig;
  maxDelegationDepth: number;
  tokenBudgetPerRoot: number;
  softRolloverSteps?: number;
  homeDir: string;
  additionalReadDirs?: string[];
  enabledSkills: string[];
  skillPacks: string[];
  mcpServers: McpServerConfig[];
  toolGroups?: McpToolGroup[];
  allowLifecycleTools?: boolean;
  fallbackProviders?: FallbackProviderTarget[];
  failoverPolicy?: FailoverPolicy;
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  botId: string;
  nodeId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  edgeKind: CoreSessionEdgeKind;
  logicalLaneId: string;
  delegationDepth: number;
  entityKey: string | null;
  title: string | null;
  source: string | null;
  projectId: string | null;
  workstreamId: string | null;
  stageTag: string | null;
  contextMode: SessionContextMode;
  parentWakeupMode: ParentWakeupMode;
  worktreeId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  provider: string;
  model: string;
  effort: EffortLevel;
  contextWindowTokens: number;
  lastTurnInputTokens: number;
  lastTurnContextTokens: number | null;
  peakContextTokens: number;
  nativeSessionRef: string | null;
  generation: number;
  status: SessionStatus;
  derivedState?: SessionDerivedState;
  pendingWakeupsCount?: number;
  nextWakeupAt?: number | null;
  activeDelegationsCount?: number;
  activeDelegationTargets?: string[];
  activeSidechatsCount?: number;
  pendingAttentionCount?: number;
  turnCount: number;
  stepCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  continuityBrief: string | null;
  rolledOverTo: string | null;
  forkedFromSessionId: string | null;
  forkedAtTurn: number | null;
  raceId: string | null;
  raceLaneId: string | null;
  latestPlan: SessionPlanSnapshot | null;
  effectiveToolGroups: McpToolGroup[] | null;
  currentModeId: string | null;
  extraConfigOptions: Record<string, string>;
  permissionMode: SessionPermissionMode | null;
  ownerLockedReadonly: boolean;
  archived: boolean;
  pinned: boolean;
  tags: string[];
  sidechatCanRun: boolean;
  sidechatClosed: boolean;
  queuePaused?: boolean;
  queuePauseReason?: string | null;
  firstUserPreview: string | null;
  lastMessagePreview: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxEffectRow {
  id: string;
  lane: OutboxLane;
  sessionId: string;
  runId: string | null;
  generation: number;
  effectType: string;
  target: string;
  payload: unknown;
  status: "pending" | "inflight" | "done" | "retired" | "dead";
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AffectedBatchParent {
  parentSessionId: string;
  batchId: string;
  shouldWakeParent: boolean;
}

export interface StaleRunToCancel {
  sessionId: string;
  runId: string;
  generation: number;
}

export interface RetiredRunSummary {
  sessionId: string;
  runId: string;
  generation: number;
}

export interface UnconsumedSteerRecord {
  eventId: string;
  steerId: string;
  sessionId: string;
  runId: string;
  turnIndex: number;
  generation: number;
  text: string;
  artifacts: ArtifactRef[];
  createdAt: number;
}

export type PendingSteerRecoveryStatus = "pending" | "claiming" | "dispatched" | "cancelled";

export interface PendingSteerRecoveryRecord {
  id: string;
  sessionId: string;
  steerEventId: string;
  steerId: string;
  originRunId: string;
  originTurn: number;
  originGen: number;
  text: string;
  artifacts: ArtifactRef[];
  status: PendingSteerRecoveryStatus;
  dispatchedRunId: string | null;
  createdAt: number;
  dispatchedAt: number | null;
}

export interface ReconcileNodeRunsOptions {
  /**
   * Optional lookup for bounded in-memory live assistant prose buffered on the Hub for a
   * `(sessionId, runId, generation)` triple being retired on node reconnect.
   * Callers must strictly match `(sessionId, runId, generation)` so prose never bleeds across turns.
   */
  getPartialText?: (params: {
    sessionId: string;
    runId: string;
    generation: number;
  }) => string | null | undefined;
  /**
   * When `false` (e.g., a draining old-generation NodeAgent reconnecting without displacing `primary`),
   * Hub reattaches reported active runs and flags stale ones without retiring runs absent from this report.
   * Defaults to `true`.
   */
  retireMissingRuns?: boolean;
  /**
   * When `false`, skips forcing `nodes.status = 'online'` during reconciliation (e.g., draining-only reconnect).
   * Defaults to `true`.
   */
  markNodeOnline?: boolean;
}

export interface ReconcileSummary {
  nodeId: string;
  reattachedRunIds: string[];
  retiredRunIds: string[];
  retiredRuns: RetiredRunSummary[];
  staleRunsToCancel: StaleRunToCancel[];
  affectedBatchParents: AffectedBatchParent[];
}

export interface RolloverAssessment {
  level: "ok" | "soft_warn" | "hard_rollover";
  windowRatio: number;
  stepCount: number;
  reason?: string;
}

export const DEFAULT_BROWSER_TAKEOVER_TTL_MS = 24 * 60 * 60_000;

export const MAX_PENDING_WAKEUPS_PER_SESSION = 20;

export interface CreateDecisionRequestParams {
  id?: string;
  sessionId: string;
  botId?: string;
  title: string;
  contextMd?: string;
  question: string;
  options: DecisionOptionInput[];
  multiSelect?: boolean;
  allowCustomText?: boolean;
  turnIndex?: number;
}

export interface AnswerDecisionParams {
  selectedOptionIds?: string[];
  customText?: string;
  answeredBy?: string;
}

export interface AnswerDecisionResult {
  decision: DecisionRequestRecord;
  shouldResume: boolean;
  supersededReason?: string;
}

export interface DismissDecisionParams {
  dismissedBy?: string;
  reason?: string;
}

export interface DecisionListFilter {
  status?: DecisionStatus | "all";
  sessionId?: string;
  botId?: string;
  limit?: number;
}

export interface CreateBrowserTakeoverParams {
  id?: string;
  sessionId: string;
  botId?: string;
  nodeId: string;
  profileId: string;
  leaseId?: string;
  tabLabel?: string;
  origin: BrowserTakeoverOrigin;
  reason: string;
  hintUrl?: string;
  checkUrl?: string;
  loginUrlPattern?: string;
  screenshotArtifactId?: string;
  handoffKind?: BrowserTakeoverHandoffKind;
  launchMode?: BrowserLaunchMode | null;
  autoResumeOnClear?: boolean;
  turnIndex?: number;
  expiresInMs?: number;
}

export interface UpdateBrowserTakeoverHandoffParams {
  handoffKind?: BrowserTakeoverHandoffKind;
  launchMode?: BrowserLaunchMode | null;
  autoResumeOnClear?: boolean;
}

export interface ResolveBrowserTakeoverParams {
  status: "completed" | "cancelled";
  resolvedBy: string;
  resolutionNote?: string;
  resolvedUrl?: string;
  ssoStatus?: BrowserSsoStatus;
}

export interface ResolveBrowserTakeoverResult {
  takeover: BrowserTakeoverRecord;
  shouldResume: boolean;
  supersededReason?: string;
}

export interface PendingBrowserTakeoverFilter {
  sessionId?: string;
  nodeId?: string;
  profileId?: string;
}

export interface BrowserTakeoverListFilter {
  status?: "open" | BrowserTakeoverStatus | "all";
  sessionId?: string;
  nodeId?: string;
  profileId?: string;
  limit?: number;
}

export interface ForkSessionParams {
  sourceSessionId: string;
  id?: string;
  atTurn?: number;
  title?: string;
  provider?: string;
  model?: string;
  effort?: EffortLevel;
  contextWindowTokens?: number;
  nativeSessionRef?: string | null;
  strategy?: SessionForkStrategy;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  clonedWorktree?: boolean;
  copiedCheckpoints?: number;
  continuityBrief?: string | null;
}

export interface ForkSessionResult {
  session: SessionRecord;
  strategy: SessionForkStrategy;
  copiedTurns: number;
  copiedCheckpoints: number;
  continuityBrief: string | null;
}

export interface TerminalAttentionListFilter {
  status?: TerminalAttentionStatus | "all";
  nodeId?: string;
  limit?: number;
}

export interface ReconcileTerminalStatusOptions {
  delta?: boolean;
}

export interface ReconcileTerminalStatusResult {
  nodeId: string;
  opened: TerminalAttentionRecord[];
  updated: TerminalAttentionRecord[];
  resolved: TerminalAttentionRecord[];
  unchanged: number;
  changed: boolean;
  openItems: TerminalAttentionRecord[];
}

export interface RecordHookRunParams {
  id?: string;
  hookId: string;
  hookKind: HookKind;
  eventName: HookEventName;
  sessionId?: string | null;
  botId?: string | null;
  toolName?: string | null;
  outcome: HookRunOutcome;
  reason?: string | null;
  durationMs?: number;
  createdAt?: number;
}

export interface HookRunListFilter {
  eventName?: HookEventName;
  hookId?: string;
  hookKind?: HookKind;
  sessionId?: string;
  botId?: string;
  toolName?: string;
  outcome?: HookRunOutcome;
  limit?: number;
  offset?: number;
}

export interface HookRunListResult {
  runs: HubHookRunRecord[];
  total: number;
}

export interface PairRelayPeerParams {
  peerId?: string;
  label: string;
  publicKeyPem: string;
  fingerprint: string;
  scopes?: ClientDeviceScope[];
  pairedAt?: number;
}

export interface UpdateRelayPeerParams {
  label?: string;
  scopes?: ClientDeviceScope[];
}

export interface RelayPeerListFilter {
  status?: RelayPeerStatus | "all";
}

export interface SessionLifecycleEvent {
  kind: "session_created" | "session_closed";
  sessionId: string;
  botId: string;
  reason?: string;
  timestamp: number;
}

export class IdempotencyConflictError extends Error {
  constructor(callerId: string, requestId: string) {
    super(`Idempotency conflict for (${callerId}, ${requestId}): payload hash mismatch`);
    this.name = "IdempotencyConflictError";
  }
}

export class GuardrailError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GuardrailError";
  }
}
