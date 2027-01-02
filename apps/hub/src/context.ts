import type { ChannelGateway, NonOwnerPolicyMode } from "@nous/channel-sdk";
import type {
  AffectedBatchParent,
  ArtifactStore,
  BotRecord,
  CircuitResetFilter,
  ContinuityBriefGenerator,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  HubCronScheduler,
  NodeRecord,
  OutboxWorker,
  RolloverAssessment,
  SessionRecord,
} from "@nous/core-engine";
import type {
  BotKnowledgeTarget,
  CompiledKnowledgeContext,
  KnowledgeRegistry,
  SelectedMemoryCardMatch,
  SimilarMemoryCardWarning,
} from "@nous/knowledge";
import type { VisualGroundingEngineDeps } from "@nous/node-runtimes";
import type {
  ApprovalGrantRecord,
  ApprovalRequest,
  ArtifactRef,
  BrowserEscalateModeParams,
  BrowserEscalateModeResult,
  BrowserFocusWindowParams,
  BrowserFocusWindowResult,
  BrowserSsoHealth,
  BrowserTabLease,
  BrowserTakeoverRecord,
  CanonicalTurnEvent,
  ChannelRouteRule,
  ClientDeviceScope,
  CloudPort,
  CronJob,
  DecisionOptionInput,
  DecisionRequestRecord,
  DelegationBatchView,
  DraftApprovalScope,
  EffortLevel,
  ExternalDelegationRecord,
  ExternalDelegationWakePolicy,
  FederationDelegateBatchInputRaw,
  FederationDelegateInputRaw,
  FederationPeerConfigInput,
  FederationPeerSummary,
  HubRelayConfigInput,
  KnowledgeMemoryDiagnostics,
  KnowledgeReflectionConfig,
  KnowledgeSearchConfig,
  LifecycleAction,
  LifecycleDrainRequest,
  LifecycleDrainStatusResponse,
  LifecycleSourceKind,
  LifecycleStatusFile,
  LifecycleTarget,
  LifecycleUndrainResponse,
  McpServerConfig,
  McpToolGroup,
  MemoryCardCategory,
  MemoryCardDetail,
  MemoryCardPromoteInput,
  MemoryCardScope,
  MemoryCardUpsertInput,
  MemoryConsolidatorConfig,
  MemoryListResponse,
  MemoryQuotasConfig,
  NetworkBoundary,
  NodeCapabilities,
  OutboundResponse,
  PendingLifecycleReportRecord,
  ProjectRecord,
  ProviderCatalogEntry,
  ProviderFailoverMode,
  ProviderHealthEntry,
  ProviderQuotaPolicy,
  RaceUpdatedAction,
  RolloverChainResponse,
  SessionBroadcastResponse,
  SessionContextMode,
  SessionForkResponse,
  SessionQueueState,
  SessionRaceDiffsResponse,
  SessionRaceFollowupResponse,
  SessionRaceRecord,
  SessionRaceWinnerResponse,
  SkillDraft,
  TaskTraceResponse,
  ToolCategory,
  VisualGroundingConfig,
  VisualGroundingConfigInput,
  WorkstreamDoc,
  WorkstreamDocSummary,
  WorkstreamRecord,
  WorkstreamWorktreeHealth,
  WorktreeCloneCowResult,
  WorktreeLiveDiffMode,
  WorktreeRecord,
} from "@nous/protocol";
import type {
  EnrichedBrowserTakeover,
  InteractiveProfileLock,
  PausedBrowserLeaseEntry,
} from "./browser-takeover-helpers.js";
import type { ControlledToolGateway } from "./controlled-tools.js";
import type { DesktopCuaMaterializedScreenshot } from "./desktop-cua-helpers.js";
import type { MobileDeviceRouteTable } from "./mobile-cua-helpers.js";
import type { HubHookRegistry } from "./hook-registry.js";
import type { NodeHttp2ApnsProviderConfig } from "./services/apns-provider.js";
import type { HubCliQuotaService } from "./services/cli-quota-service.js";
import type {
  CompiledPerTurnRecall,
  CompiledPreRunContextPack,
  CompilePerTurnRecallOptions,
  CompilePreRunContextPackOptions,
  InterceptedPitfallHint,
  PitfallInterceptorStats,
} from "./services/context-compiler.js";
import type { KnowledgeIndexService } from "./services/knowledge-index-service.js";
import type { GlobalSearchCorpusCache } from "./services/global-search-cache.js";
import type {
  ReflectionCandidateSynthesizer,
  SleepReflectionService,
} from "./services/sleep-reflection-service.js";
import type { StateBoardService } from "./services/state-board-service.js";
import type { HubNativeCapabilitiesService } from "./services/native-capabilities-service.js";
import type {
  EnrichedMemoryConsolidationRun,
  MemoryConsolidationsListResponse,
  MemoryGcResult,
  TurnSignalScoreResult,
  TurnTriggerEvaluation,
} from "./services/memory-consolidator.js";
import type { ApnsPushProvider, MobilePushService } from "./services/mobile-push.js";
import type { RelayTunnelService } from "./services/relay-tunnel.js";
import type { RecipeRunnerService } from "./services/recipe-runner.js";
import type {
  AddCollabMemberRequest,
  AdvanceCouncilRequest,
  CollabRoomWatchdogSweepResult,
  CreateCollabRoomRequest,
  DispatchedRoomTaskSummary,
  PostCollabBoardRequest,
  PromoteRaceToCouncilRequest,
  PromoteSessionToRoomRequest,
  SkippedRoomTaskSummary,
  UpdateCollabRoomRequest,
} from "./services/collab-room-service.js";
import type { PluginService } from "./services/plugin-service.js";
import type { OutboundDnsLookup } from "./utils/outbound-url.js";
import type { BrowserLeaseRegistry } from "./utils/browser-lease-registry.js";
import type { UpdaterManifestService } from "./utils/updates.js";
import type { WebBundleRegistry } from "./web-bundle.js";
import type { BrowserStreamProxy } from "./ws/browser-stream.js";
import type { MobileStreamProxy } from "./ws/mobile-stream.js";
import type { EphemeralRunResolver, NodeTransportBridge } from "./ws/node-bridge.js";
import type { PtyWsProxy } from "./ws/pty-proxy.js";
import type { UiSocketHub } from "./ws/ui-socket.js";

export type EnrichedSkillDraft = SkillDraft & {
  sourceBotId: string | null;
  sourceBotName: string | null;
  sourceBotSlug: string | null;
};

export interface SuggestedWorkstreamDraft {
  title: string;
  summary: string;
  contentMd: string;
  targetScope: DraftApprovalScope;
  kind: "skill" | "invariant";
  sourceSessionId?: string;
}

export interface DelegatedTaskInput {
  targetBot: string;
  prompt: string;
  cwd?: string;
  nodeId?: string;
  entityKey?: string;
  targetSessionId?: string;
  workstreamId?: string;
  stageTag?: string;
  contextMode?: SessionContextMode;
  projectId?: string;
  worktreeMode?: "new_worktree" | "existing_worktree" | "main_checkout";
  createWorktree?: boolean;
  worktreeId?: string;
  branch?: string;
  baseRef?: string;
  worktreePath?: string;
  provider?: string;
  model?: string;
  effort?: EffortLevel;
  /** Optional per-turn fast-mode override for the delegated turn (never mutates sticky session defaults). */
  fast?: boolean;
  useSandbox?: boolean;
  /** Optional Soft L2 rule IDs to inherit from caller session (strictly intersection-checked against owner-approved caller grants). */
  inheritedSoftGrants?: string[];
  /** Optional relative file path hints for pre-run L4 memory pathGlob matching. */
  targetPaths?: string[];
  /** Optional opt-out flag to disable Turn 0 pre-run `<context_pack>` injection. */
  skipContextPack?: boolean;
  /** Optional toggle controlling whether completing this delegated turn wakes the parent session (default true). */
  wakeParentOnComplete?: boolean;
}

export interface PreparedDelegatedTask {
  targetBot: BotRecord;
  childSess: SessionRecord;
  prompt: string;
  cwd: string;
  useSandbox: boolean;
  createdNewSession: boolean;
  /** Optional per-turn effort override applied when reusing an existing session without mutating its sticky effort. */
  turnEffortOverride?: EffortLevel;
  /** Optional per-turn fast-mode override applied ONLY to this delegated turn. */
  turnFastOverride?: boolean;
  inheritedSoftGrants?: string[];
  targetPaths?: string[];
  skipContextPack?: boolean;
  wakeParentOnComplete?: boolean;
  createdNewWorktree?: {
    nodeId: string;
    repoPath: string;
    worktreePath: string;
    worktreeId: string;
  };
}

export type HubSubmitTurnParams = Parameters<CoreOrchestrator["submitTurn"]>[0] & {
  skipContextPack?: boolean;
  targetPaths?: readonly string[];
  /** Optional per-turn reasoning effort override (applies ONLY to this turn; never mutates sticky session effort). */
  effort?: EffortLevel;
  /** Optional per-turn fast-mode override (applies ONLY to this turn; automatically restores baseline on subsequent turns). */
  fast?: boolean;
};

export interface HubLifecycleLaunchRequest {
  operationId: string;
  action: LifecycleAction;
  profile: string;
  target: LifecycleTarget;
  sourceKind: LifecycleSourceKind;
  fromVersion: string;
  targetRef: string;
  fromRelease?: string;
  fromLocal?: string;
  releaseBaseUrl?: string;
  installDir?: string;
  healthTimeoutSec: number;
  noRollback: boolean;
  detached: boolean;
  reportSessionId?: string | null;
  reportBotId?: string | null;
  hubBaseUrl: string;
}

export interface HubLifecycleLaunchResult {
  detached: boolean;
  runnerPid?: number;
  strategy?: string;
  logPath?: string;
  statusPath?: string;
  unitName?: string;
  taskName?: string;
}

export type HubLifecycleLauncher = (
  req: HubLifecycleLaunchRequest,
) => Promise<HubLifecycleLaunchResult>;

export interface HubServerOptions {
  host?: string;
  port?: number;
  /** Explicit reachable base URL advertised to remote nodes, MCP endpoints, and artifact links (e.g. http://192.168.1.10:8787). */
  publicBaseUrl?: string;
  dbPath: string;
  artifactDir?: string;
  knowledgeDir?: string;
  /** Optional read-only external skill directories mounted into KnowledgeRegistry. */
  externalSkillDirs?: string[];
  /** Whether KnowledgeRegistry auto-scans the default host external skills directory (`~/.agents/skills`). Defaults to `true`. */
  includeDefaultExternalSkills?: boolean;
  /** Optional L4 bounded state memory quotas override. */
  memoryQuotas?: Partial<MemoryQuotasConfig>;
  /** Enable L4 active memory index injection into Turn 1 context (default true). */
  memoryEnabled?: boolean;
  /** Optional L4 background Diff-First memory consolidator & nightly GC configuration. */
  memoryConsolidator?: Partial<MemoryConsolidatorConfig>;
  /** Optional tick interval (ms) for periodic memory GC cron checks (0 disables timer in tests). */
  memoryGcTickMs?: number;
  /** Optional Knowledge & Memory OS v2 hybrid search & pluggable embedding config. */
  knowledgeSearch?: Partial<KnowledgeSearchConfig>;
  /** Optional Nightly Sleep Reflection & LLM Skill Crystallizer configuration. */
  knowledgeReflection?: Partial<KnowledgeReflectionConfig>;
  /** Optional scheduler tick interval (ms) for Sleep Reflection cron checks (0 disables timer in tests). */
  knowledgeReflectionTickMs?: number;
  /** Optional candidate synthesizer override for deterministic Sleep Reflection testing. */
  knowledgeReflectionSynthesizer?: ReflectionCandidateSynthesizer;
  /** Optional fetch implementation for pluggable knowledge embedding requests (for tests). */
  knowledgeEmbeddingFetch?: typeof fetch;
  /** Optional in-memory credentials map used to resolve embedding `apiKeyEnv`. */
  knowledgeEmbeddingCredentials?: Record<string, string>;
  /** Optional directory containing built `apps/web/dist` PWA static bundle. */
  webDistDir?: string;
  hmacSecret?: string;
  /** Hub control-plane API Bearer token (defaults to NOUS_API_TOKEN or auto-generated secret). */
  apiToken?: string;
  /** Additional trusted browser Origins allowed by strict CORS & WebSocket checks. */
  allowedOrigins?: string[];
  /** Trusted node public keys (nodeId -> PEM). If allowAutoEnroll=true, new nodes enroll on first signed handshake. */
  trustedNodeKeys?: Record<string, string>;
  allowAutoEnroll?: boolean;
  /** Require an enrollment token (`NOUS_API_TOKEN` or minted enroll token) for unknown nodes. Defaults to true when Hub binds non-loopback. */
  requireNodeEnrollToken?: boolean;
  outboxPollMs?: number;
  outboxBaseRetryDelayMs?: number;
  /** TTL after which an orphaned `inflight` turn on an offline node is reaped to `failed`. Default 5 minutes. */
  staleInflightTurnTtlMs?: number;
  nonOwnerMode?: NonOwnerPolicyMode;
  defaultBotId?: string;
  /** Declarative multi-channel routing rules (`channelId`, `conversationKey`, `mentionPattern` -> `botId`). */
  channelRoutes?: ChannelRouteRule[];
  /** Per-channel-instance default Bot mappings (`channelId` -> bot ID, name, or slug). */
  channelDefaultBots?: Record<string, string>;
  /** Delay (ms) before creating the initial progressive channel streaming card (default 1500ms). */
  channelStreamingInitialDelayMs?: number;
  /** Minimum interval (ms) between non-terminal progressive channel card edits (default 800ms). */
  channelStreamingThrottleMs?: number;
  defaultCwd?: string;
  defaultUseSandbox?: boolean;
  approvalTimeoutMs?: number;
  cronTickMs?: number;
  /** Optional static Hub-level MCP servers injected into turns (never shadows `nous-hub`). */
  mcpServers?: McpServerConfig[];
  /** Interval for Hub -> Node WS ping frames to detect silent/half-open connections. Default 15_000ms (0 disables). */
  nodePingIntervalMs?: number;
  /** Consecutive missed pongs before Hub evicts a silent node socket. Default 2. */
  nodeMaxMissedPongs?: number;
  /** TTL after which an unresponsive online node is marked offline. Default 45_000ms. */
  nodeHeartbeatTimeoutMs?: number;
  /** Interval for Hub -> UI WS ping/pong heartbeat frames. Default 30_000ms (0 disables). */
  uiPingIntervalMs?: number;
  /** Max allowed upload size in bytes for `POST /api/v1/artifacts`. Default 50 MiB. */
  maxArtifactUploadBytes?: number;
  /** Optional override URL for `GET /api/v1/updates/latest` (defaults to GitHub Releases `latest.json`). */
  updateManifestUrl?: string;
  /** Optional DNS lookup resolver for `/api/v1/updates/latest` SSRF validation (defaults to `dns.promises.lookup`). */
  updateDnsLookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  /** Optional fetch implementation for `/api/v1/updates/latest` (defaults to global `fetch`). */
  updateFetch?: typeof fetch;
  /** Optional timeout (ms) for read-only coordinator closure synthesis turns. Default 25_000ms. */
  closureSynthesisTimeoutMs?: number;
  /** Optional custom async workstream closure synthesizer for `mode: "bot"` (primarily for deterministic testing). */
  generateWorkstreamClosureSummary?: (ctx: {
    workstream: WorkstreamRecord;
    coordinatorBot: BotRecord;
    deterministicSummary: string;
    prompt: string;
  }) => Promise<string | null>;
  /** Optional async Fast-Tier Continuity Brief generator invoked outside SQLite tx before rollover. */
  generateContinuityBrief?: ContinuityBriefGenerator;
  /** Optional timeout (ms) for async Fast-Tier Continuity Brief generator before deterministic fallback. Default 8_000ms. */
  continuityBriefTimeoutMs?: number;
  /** Interval (ms) for periodic ArtifactStore.pruneExpired() sweep. Default 10 minutes (0 disables periodic timer). */
  artifactPruneIntervalMs?: number;
  /** Interval (ms) for periodic SQLite maintenance (prune terminal outbox/receipts/hook_runs + PASSIVE WAL checkpoint). Default 1 hour (0 disables). */
  dbMaintenanceIntervalMs?: number;
  /** Interval (ms) for periodic idle browser lease sweep. Default 60s (0 disables periodic timer). */
  browserLeaseSweepIntervalMs?: number;
  /** Interval (ms) for periodic proactive AgentOps anomaly sweep. Default 120s (<= 0 disables periodic timer). */
  anomalyScanIntervalMs?: number;
  /** Idle TTL (ms) after which inactive browser leases without an active stream are reclaimed. Default 30 minutes. */
  browserLeaseIdleTtlMs?: number;
  /** Inactivity TTL (ms) after which an interactive browser profile lock auto-releases. Default 10 minutes. */
  interactiveProfileLockTtlMs?: number;
  /** Poll interval (ms) for bounded browser takeover auto-resume-on-clear checks. Default 2000ms. */
  browserTakeoverAutoClearPollIntervalMs?: number;
  /** Max TTL (ms) for bounded browser takeover auto-resume-on-clear polling. Default 10 minutes. */
  browserTakeoverAutoClearMaxTtlMs?: number;
  /** Unified opt-in to allow plaintext ws:// CUA RPCs over public non-private IP addresses (private LAN / Tailscale / loopback are permitted directly). Default false. */
  allowPublicInsecureCuaTransport?: boolean;
  /** @deprecated Backward-compatible alias for `allowPublicInsecureCuaTransport` (Desktop CUA). Default false. */
  allowInsecureDesktopCuaTransport?: boolean;
  /** @deprecated Backward-compatible alias for `allowPublicInsecureCuaTransport` (Mobile CUA). Default false. */
  allowInsecureMobileCuaTransport?: boolean;
  /** Optional System 1 visual grounding fallback config (disabled by default; zero latency/cost until opted in). */
  visualGrounding?: Partial<VisualGroundingConfigInput>;
  /** Optional in-memory credentials map used to resolve `visualGrounding.apiKeyEnvVar` (never persisted/logged). */
  visualGroundingCredentials?: Record<string, string | undefined>;
  /** Optional custom fetch / OCR / cropper / compactor dependencies for deterministic visual grounding tests. */
  visualGroundingDeps?: Omit<VisualGroundingEngineDeps, "credentials">;
  /** Optional profile name for lifecycle status/reports (defaults to NOUS_PROFILE or "default"). */
  profileName?: string;
  /** Optional friendly Hub display name shown in mobile pairing & bootstrap metadata. */
  hubDisplayName?: string;
  /** Optional profile network boundary (`intranet_only` | `local_only` | `lan`). Defaults to `intranet_only` for `work` profile and `local_only` otherwise. */
  networkBoundary?: NetworkBoundary;
  /** Optional self-hosted E2EE blind relay configuration (`home`/non-work ONLY; throws `CLOUD_PORT_FORBIDDEN_BY_BOUNDARY` on `work`/`intranet_only`). */
  relay?: HubRelayConfigInput;
  /** Optional bounded chunk window in bytes for media Range streaming over E2EE Relay (default 512 KiB). */
  relayMediaStreamChunkBytes?: number;
  /** Optional bounded chunk window in bytes for direct LAN media Range streaming (default 2 MiB). */
  directMediaStreamChunkBytes?: number;
  /** Optional RelayTunnelService tuning overrides (primarily for deterministic backpressure/pacing tests). */
  relayTunnelOptions?: {
    maxHttpResponseBytes?: number;
    maxConcurrentChunkedPerPeer?: number;
    chunkYieldMs?: number;
    backpressureBytes?: number;
    backpressureCooldownMs?: number;
  };
  /** Optional directory for storing Hub identity keys (used by E2EE relay when enabled on non-work profiles). */
  keysDir?: string;
  /** Optional fetch implementation for webhook Lifecycle Hooks (useful for deterministic testing). */
  hookWebhookFetch?: typeof fetch;
  /** Optional fetch implementation for outbound mobile push notifications (Bark / Webhook; useful for tests). */
  pushFetch?: typeof fetch;
  /** Optional clock for deterministic Quiet Hours evaluation in mobile push tests. */
  pushNow?: () => number;
  /** Optional Apple APNs HTTP/2 provider implementation. */
  apnsProvider?: ApnsPushProvider;
  /** Optional native Node HTTP/2 APNs configuration (falls back to NOUS_APNS_* env vars when omitted). */
  apnsConfig?: NodeHttp2ApnsProviderConfig;
  /** Optional unidirectional cross-Hub federation peer registry (never persisted with plaintext tokens). */
  federationPeers?: HubFederationPeerRuntimeConfig[];
  /** Optional in-memory credentials map (e.g. from 0600 credentials.env) used to resolve peer `tokenEnv`. */
  federationPeerCredentials?: Record<string, string>;
  /** Optional custom fetch implementation for outbound federation peer RPCs and completion callbacks (for tests). */
  federationFetch?: typeof fetch;
  /** Optional throttle interval (ms) for target-Hub running progress callbacks. Default 15_000ms. */
  federationProgressCallbackIntervalMs?: number;
  /** Optional interval (ms) for periodic stale external delegation liveness sweeps. Default 60_000ms (0 disables). */
  federationLivenessIntervalMs?: number;
  /** Optional inactivity threshold (ms) before probing a `running` external delegation on its Peer Hub. Default 10 minutes. */
  federationStaleThresholdMs?: number;
  /** Optional poll interval (ms) for active relay-backed external delegations when no inbound callback path exists. Default 3_000ms (0 disables). */
  federationRelayPollIntervalMs?: number;
  /** Optional profile logs directory for reading detached runner status JSON files (`lifecycle-<id>.status.json`). */
  profileLogsDir?: string;
  /** Override reported Hub version (defaults to HUB_VERSION; useful for deterministic lifecycle tests). */
  hubVersion?: string;
  /** Grace window (ms) after Hub start before scanning & resuming `pending_lifecycle_reports`. Default 6_000ms (0 disables timer). */
  lifecycleResumeDelayMs?: number;
  /** Detached lifecycle runner launcher injected by CLI runtime (or mocked in tests). */
  lifecycleLauncher?: HubLifecycleLauncher;
  /** Optional custom fetch implementation for CLI release metadata lookups (useful for deterministic testing). */
  cliQuotaFetch?: typeof fetch;
  /** Optional clock for deterministic CLI release cache & quota TTL/backoff tests. */
  cliQuotaNow?: () => number;
  /** Optional jitter function [0,1) for deterministic 429 exponential backoff tests. */
  cliQuotaJitter?: () => number;
  /** Optional initial provider quota policy seed (defaults to claudeOAuthManualCheckEnabled=false). */
  providerQuotaPolicy?: Partial<ProviderQuotaPolicy>;
  /** Background refresh interval for safe native CLI quota adapters (0 disables; minimum 15m when enabled). */
  quotaBackgroundRefreshIntervalMs?: number;
  /** Optional additional canonicalized directories permitted for custom quota provider auth.tokenFilePath. */
  customQuotaAllowedTokenDirs?: string[];
  /** Optional directory for discovered local plugins (`<pluginsDir>/<id>/nous-plugin.json`). */
  pluginsDir?: string;
  /** Optional custom fetch implementation for plugin `http_json` dataSources (useful for tests). */
  pluginFetch?: typeof fetch;
  /** Optional DNS lookup resolver for plugin `http_json` outbound SSRF checks (defaults to system DNS). */
  pluginDnsLookup?: OutboundDnsLookup | null;
  /** Optional clock for deterministic plugin SWR TTL & backoff tests. */
  pluginNow?: () => number;
  /** Optional background refresh scheduler check interval in ms (0 disables timer). */
  pluginSchedulerTickMs?: number;
  pluginEnableWatcher?: boolean;
  pluginWatcherDebounceMs?: number;
  /** Optional in-memory credentials map for plugin `http_json` `*_env` auth resolution (never includes Hub control-plane tokens). */
  pluginCredentials?: Record<string, string>;
  /** Optional additional canonicalized directories permitted for plugin `http_json` `*_file` auth. */
  pluginAllowedTokenDirs?: string[];
  /** Server-side ephemeral delta coalescing window in ms for `/ws/ui` & Relay clients (default 35ms; 0 disables). */
  deltaCoalesceWindowMs?: number;
  /** Bounded in-memory TTL in ms for `GET /api/v1/search/global` knowledge & memory corpus cache (default 20_000ms; 0 disables). */
  globalSearchCacheTtlMs?: number;
  /** Optional clock for deterministic global search cache TTL tests. */
  globalSearchCacheNow?: () => number;
  /** Interval (ms) for periodic 0-LLM CollabRoom stall watchdog sweeps (default 60_000ms; 0 disables timer). */
  collabRoomWatchdogIntervalMs?: number;
}

export interface WorkstreamClosureReport {
  closureSummary: string;
  suggestedDrafts: SuggestedWorkstreamDraft[];
  sources: { docCount: number; sessionCount: number; worktreeCount: number };
}

export interface HealthSnapshot {
  ok: true;
  version: string;
  pid: number;
  uptimeMs: number;
  timestamp: number;
  profile: string;
  draining?: boolean;
  nodes: {
    total: number;
    online: number;
    onlineIds: string[];
  };
}

export interface TurnLifecycleServiceFacade {
  buildSessionMcpConfig(sessionId: string): McpServerConfig;
  enrichRolloverEventPayload(sessionId: string, rawPayload: unknown): Record<string, unknown>;
  redactBriefText(text: string): string;
  redactSessionContinuityBrief(session: SessionRecord): SessionRecord;
  redactRolloverChainContinuityBriefs(chain: RolloverChainResponse): RolloverChainResponse;
  redactTaskTraceContinuityBriefs(trace: TaskTraceResponse): TaskTraceResponse;
  mergeLiveSessionUsage(session: SessionRecord): SessionRecord;
  redactToolOutputString(raw: string): string;
  enrichIncomingTurnEvent(sessionId: string, event: CanonicalTurnEvent): CanonicalTurnEvent;
  projectExternalCollabRoomEvent(
    sessionId: string,
    event: import("@nous/protocol").CollabRoomTurnEvent,
  ): { roomId: string; event: import("@nous/protocol").CollabRoomEvent } | null;
  computeWorkstreamBriefRefresh(
    sess: SessionRecord | null | undefined,
    explicitUpdate?: string,
    opts?: { isWarmFollowup?: boolean },
  ): { systemContextUpdate?: string; briefHash?: string };
  computeKnowledgeContextRefresh(
    sess: SessionRecord | null | undefined,
    knowledge: Pick<CompiledKnowledgeContext, "soulMd" | "invariantsMd" | "invariants">,
    explicitUpdate?: string,
    opts?: { isWarmFollowup?: boolean; turnCount?: number },
  ): {
    systemContextUpdate?: string;
    knowledgeHash?: string;
    refreshed: boolean;
    reminded: boolean;
  };
  getBotSoftRolloverSteps(botId: string): number | null;
  setBotSoftRolloverSteps(botId: string, softRolloverSteps: number | null): number | null;
  assessEffectiveRollover(
    sessionId: string,
  ): RolloverAssessment & { softRolloverSteps?: number };
  submitTurnWithBriefRefresh(
    params: HubSubmitTurnParams,
  ): ReturnType<CoreOrchestrator["submitTurn"]>;
  submitTurnWithBriefRefreshAsync(
    params: HubSubmitTurnParams,
  ): Promise<ReturnType<CoreOrchestrator["submitTurn"]>>;
  resolveTurnArtifacts(
    rawArtifacts: unknown[] | undefined,
    reqBaseUrl?: string,
    opts?: { skipUnknown?: boolean },
  ): ArtifactRef[];
  cleanupDeletedSessionMemory(sessionId: string): void;
  buildProviderModelCatalog(): ProviderCatalogEntry[];
  clampEffortForModel(params: {
    nodeId?: string | null;
    provider: string;
    model: string;
    effort: EffortLevel;
  }): EffortLevel;
}

export interface DelegationServiceFacade {
  validateDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
    batchNewWorktreeKeys?: Set<string>,
  ): void;
  prepareDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
  ): Promise<PreparedDelegatedTask>;
  compilePreRunContextForChild(
    prepared: Pick<PreparedDelegatedTask, "childSess" | "prompt" | "targetPaths" | "skipContextPack">,
  ): Promise<CompiledPreRunContextPack>;
  rollbackPreparedTask(
    prepared: Pick<PreparedDelegatedTask, "childSess" | "createdNewSession" | "createdNewWorktree">,
  ): Promise<void>;
  resolveActiveParentSession(childSessionId: string): SessionRecord | null;
  handleChildSessionTerminalEvent(
    childSessionId: string,
    status: "succeeded" | "failed",
    summaryText: string,
    opts?: { runId?: string },
  ): void;
  recordChildWakeupError(
    parentSessionId: string,
    reports: Array<{ id: string }>,
    err: unknown,
  ): void;
  flushQueuedChildReportsIfIdle(
    parentSessionId: string,
    opts?: { forceBatchId?: string; batchOverrideNote?: string },
  ): boolean;
  wakeAffectedBatchParents(affected: AffectedBatchParent[] | undefined): void;
  broadcastDelegationBatchUpdated(
    batchId: string,
    action: "created" | "child_completed" | "flushed" | "cancelled",
    extra?: Record<string, unknown>,
  ): void;
  listDelegationBatchViews(filter: {
    sessionId?: string;
    workstreamId?: string;
    includeTree?: boolean;
    status?: "open" | "flushed" | "cancelled" | "all";
  }): DelegationBatchView[];
  flushDelegationBatchByOwner(batchId: string): {
    batch: DelegationBatchView;
    woken: boolean;
    remainingSessions: string[];
  };
  cancelDelegationBatchByOwner(batchId: string, reason?: string): {
    batch: DelegationBatchView;
    cancelledSessionIds: string[];
  };
}

export interface WorkstreamServiceFacade {
  resolveProjectByIdOrName(ref: string): ProjectRecord | null;
  provisionProjectWorktree(params: {
    project: ProjectRecord;
    mode: "new_worktree" | "existing_worktree" | "main_checkout";
    workstreamId?: string | null;
    branch?: string;
    baseRef?: string;
    worktreePath?: string;
    titleHint?: string;
  }): Promise<{
    worktreeId: string;
    worktreePath: string;
    branchName: string;
    worktreeRecord?: WorktreeRecord;
    worktreeInfo?: Record<string, unknown>;
  }>;
  buildActiveWorkstreamContext(sess: SessionRecord): string;
  resolveWritableWorkstreamForMcp(
    callerSessionId: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord };
  resolveWorkstreamForDocWriteMcp(
    callerSessionId: string,
    slug: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord; existingDoc: WorkstreamDoc | null };
  isReadOnlyOrNonOwnerSession(sessionId: string): boolean;
  isWorkstreamCreatorSession(ws: WorkstreamRecord, caller: SessionRecord): boolean;
  isSessionSelfOrDescendant(ancestorId: string, target: SessionRecord): boolean;
  resolveAllowedRepoFilesRoots(
    node: NodeRecord,
    cwd: string,
  ): { allowed: boolean; baseRoots?: string[] };
  probeWorktreeHealth(wt: WorktreeRecord): Promise<WorkstreamWorktreeHealth>;
  releaseOrRemoveWorktree(
    wt: WorktreeRecord,
    opts?: { force?: boolean; exists?: boolean; deleteBranch?: boolean },
  ): Promise<{ mode: "pool_release" | "remove"; slotId?: string }>;
  cleanupWorkstreamWorktreesForArchive(params: {
    workstreamId: string;
    removeWorktreeIds?: string[];
    forceWorktreeIds?: string[];
  }): Promise<{
    removedWorktreeIds: string[];
    releasedPoolSlotIds: string[];
    failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }>;
  }>;
  buildSuggestedClosureSummary(
    ws: WorkstreamRecord,
    docs: WorkstreamDocSummary[],
    sessions: SessionRecord[],
    worktreeHealths: WorkstreamWorktreeHealth[],
  ): string;
  buildWorkstreamClosureReport(ws: WorkstreamRecord): WorkstreamClosureReport;
  runCoordinatorClosureSynthesis(
    workstream: WorkstreamRecord,
    deterministicReport: WorkstreamClosureReport,
  ): Promise<{
    closureSummary: string;
    usedBotCoordinator: boolean;
    fallbackReason: string | null;
    note?: string;
  }>;
  emitWorkstreamArchivedHook(params: {
    workstream: WorkstreamRecord;
    sessionId?: string;
    botId?: string;
    activeWorktreeCount?: number;
  }): void;
}

export interface BrowserServiceFacade {
  getActiveInteractiveProfileLock(
    nodeId: string,
    profileId: string,
    now?: number,
  ): InteractiveProfileLock | undefined;
  acquireInteractiveProfileLock(
    params: Omit<InteractiveProfileLock, "lastActiveAt"> & { now?: number },
  ): InteractiveProfileLock;
  releaseInteractiveProfileLockByViewer(
    viewerId: string,
    nodeId: string,
    profileId: string,
  ): void;
  releaseInteractiveProfileLockForTakeover(
    takeover: Pick<BrowserTakeoverRecord, "id" | "nodeId" | "profileId" | "leaseId">,
  ): void;
  clearInteractiveProfileLocksForNode(nodeId: string): void;
  sweepStaleInteractiveProfileLocks(now?: number): number;
  isInteractiveLockedByOther(nodeId: string, profileId: string, viewerId: string): boolean;
  countFrozenSiblingBots(nodeId: string, profileId: string): number;
  hydratePausedLeasesFromOpenTakeovers(): void;
  unpauseLease(
    leaseId: string | null | undefined,
    takeoverId?: string,
    opts?: { notifyNode?: boolean },
  ): boolean;
  cleanupSessionTakeoverRuntimeState(
    sessionId: string,
    opts?: { unpauseOnNode?: boolean },
  ): boolean;
  signTakeoverScreenshotUrl(artifactId?: string | null): string | undefined;
  enrichTakeoverEventPayload(rawPayload: unknown): unknown;
  enrichBrowserTakeover(rec: BrowserTakeoverRecord): EnrichedBrowserTakeover;
  broadcastBrowserTakeoversUpdated(
    action: string,
    takeover?: BrowserTakeoverRecord,
    extra?: Record<string, unknown>,
  ): void;
  applyNodeCapabilitiesUpdate(
    nodeId: string,
    capabilities: NodeCapabilities,
    timestamp?: number,
  ): NodeRecord | null;
  persistSsoProbeMeta(
    nodeId: string,
    profileId: string,
    rawResult: unknown,
    opts?: { checkUrl?: string; loginUrlPattern?: string },
  ): BrowserSsoHealth | null;
  pushBrowserTakeoverCardToBoundChannels(takeover: BrowserTakeoverRecord): void;
  dispatchPendingTakeoverResumes(sessionId: string): Promise<boolean>;
  completeOrCancelBrowserTakeover(params: {
    takeoverId: string;
    decision: "complete" | "cancel";
    resolvedBy: string;
    note?: string;
    runSsoProbe?: boolean;
    checkUrl?: string;
    loginUrlPattern?: string;
    prefetchedResolvedUrl?: string;
    prefetchedSso?: BrowserSsoHealth;
  }): Promise<{
    ok: true;
    takeover: EnrichedBrowserTakeover;
    resumed: boolean;
    supersededReason?: string;
    sso?: BrowserSsoHealth;
  }>;
  escalateBrowserProfileMode(
    nodeId: string,
    params: BrowserEscalateModeParams,
  ): Promise<BrowserEscalateModeResult>;
  focusBrowserWindow(
    nodeId: string,
    params: BrowserFocusWindowParams,
  ): Promise<BrowserFocusWindowResult>;
  startTakeoverAutoClearPoller(takeover: BrowserTakeoverRecord): void;
  stopTakeoverAutoClearPoller(takeoverId: string): void;
  stopAutoClearPollersForNode(nodeId: string): void;
  stopAutoClearPollersForLease(leaseId: string): void;
  stopAllAutoClearPollers(): void;
  sweepBrowserTakeoversAndLocks(
    now?: number,
  ): Promise<{ expiredTakeoverIds: string[]; releasedLocks: number }>;
  reclaimSessionBrowserLeases(sessionId: string): void;
  reapIdleBrowserLeases(now?: number, maxIdleMs?: number): Promise<string[]>;
  reconcileNodeBrowserLeases(nodeId: string, activeBrowserLeases: BrowserTabLease[]): void;
  materializeBrowserActionResult(
    result: unknown,
    opts?: { sessionId?: string; baseUrl?: string },
  ): Record<string, unknown>;
  materializeBrowserActionResultAsync(
    result: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string },
  ): Promise<{
    payload: Record<string, unknown>;
    inlineImage?: { base64: string; mimeType: string; byteSize: number };
  }>;
  materializeBrowserFlowResultAsync(
    result: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string },
  ): Promise<Record<string, unknown>>;
  materializeDesktopCuaScreenshot(
    rawResult: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string; ttlMs?: number },
  ): DesktopCuaMaterializedScreenshot;
}

export interface DecisionServiceFacade {
  enrichDecisionRequest(decision: DecisionRequestRecord): DecisionRequestRecord;
  validateOptionGrantBundles(
    options: ReadonlyArray<Pick<DecisionOptionInput, "label" | "grantBundle">>,
  ): void;
  mintDecisionGrantBundle(
    decision: DecisionRequestRecord,
    opts?: { skipGrantBundle?: boolean; now?: number },
  ): ApprovalGrantRecord[];
  answerDecisionWithGrantBundle(
    decisionId: string,
    input: {
      selectedOptionIds?: string[];
      customText?: string;
      answeredBy?: string;
      skipGrantBundle?: boolean;
    },
  ): {
    decision: DecisionRequestRecord;
    shouldResume: boolean;
    supersededReason?: string;
    mintedGrants: ApprovalGrantRecord[];
  };
  broadcastDecisionsUpdated(
    action: string,
    decision?: DecisionRequestRecord,
    extra?: Record<string, unknown>,
  ): void;
  buildDecisionResumePrompt(decision: DecisionRequestRecord): string;
  dispatchPendingDecisionResumes(sessionId: string): Promise<boolean>;
  handleSessionBecameIdleForTakeovers(sessionId: string): boolean;
}

export interface KnowledgeServiceFacade {
  botKnowledgeTarget(
    bot: BotRecord | null | undefined,
    opts?: { projectId?: string | null },
  ): BotKnowledgeTarget | undefined;
  resolveSessionBotTarget(sessionId: string): BotKnowledgeTarget | undefined;
  isSkillAllowedForBotTarget(skillName: string, target?: BotKnowledgeTarget): boolean;
  enrichDraftWithSourceBot(draft: SkillDraft): EnrichedSkillDraft;
  reviewAndApplySkillDraft(params: {
    draftId: string;
    approve: boolean;
    scope?: DraftApprovalScope;
    removeInvariantIds?: string[];
  }): Promise<{
    status: string;
    draft?: EnrichedSkillDraft;
    commitOid?: string;
    relativePath?: string;
    appliedScope?: DraftApprovalScope;
    targetBotSlug?: string | null;
    createdBot?: BotRecord;
    error?: string;
  }>;
  pushDraftCardToBoundChannels(sessionId: string, draft: SkillDraft): void;
}

export interface MemoryServiceFacade {
  resolveProjectScope(
    projectRef: string,
    opts?: { requireKnownProject?: boolean },
  ): { projectId: string | null; slug: string; label: string };
  resolveBotScope(
    botRef: string,
    opts?: { requireKnownBot?: boolean },
  ): { botId: string | null; slug: string; label: string };
  resolvePackScope(packRef: string): { packId: string; slug: string; label: string };
  listCards(opts?: {
    scope?: "all" | MemoryCardScope;
    projectId?: string;
    packId?: string;
    packSlugs?: readonly string[];
    botId?: string;
    category?: MemoryCardCategory;
    includeExpired?: boolean;
  }): MemoryListResponse;
  readCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    recordHit?: boolean;
  }): MemoryCardDetail | null;
  upsertCard(
    input: MemoryCardUpsertInput,
  ): Promise<{
    card: MemoryCardDetail;
    commitOid: string;
    similarCards?: SimilarMemoryCardWarning[];
  }>;
  corroborateCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    sessionId: string;
    turnIndex?: number;
    date?: string;
  }): Promise<{
    card: MemoryCardDetail;
    commitOid: string;
    changed: boolean;
    previousConfidence: number;
    confidence: number;
  }>;
  deleteCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    reason?: string;
  }): Promise<{ ok: true; commitOid: string; relativePath: string }>;
  promoteCardToDraft(
    input: MemoryCardPromoteInput & { sourceSession?: string },
  ): { draft: EnrichedSkillDraft };
  selectRelevantCards(opts: {
    projectId?: string | null;
    packSlugs?: readonly string[] | null;
    botId?: string | null;
    stageTag?: string | null;
    targetPaths?: readonly string[];
    categories?: readonly MemoryCardCategory[];
    maxCards?: number;
    maxBytes?: number;
    recordHits?: boolean;
  }): SelectedMemoryCardMatch[];
  buildMemoryDiagnostics(opts?: { now?: Date }): KnowledgeMemoryDiagnostics;
}

export interface ContextCompilerServiceFacade {
  needsLiveWorktreeRpc(
    session: SessionRecord,
    opts?: CompilePreRunContextPackOptions,
  ): boolean;
  compilePreRunContextPackSync(
    session: SessionRecord,
    opts?: CompilePreRunContextPackOptions,
  ): CompiledPreRunContextPack;
  compilePreRunContextPack(
    session: SessionRecord,
    opts?: CompilePreRunContextPackOptions,
  ): Promise<CompiledPreRunContextPack>;
  compilePerTurnRecallContext(
    session: SessionRecord,
    opts: CompilePerTurnRecallOptions,
  ): CompiledPerTurnRecall;
  interceptToolErrorPitfall(
    sessionId: string,
    toolOutput: string,
    toolName?: string,
  ): InterceptedPitfallHint | null;
  drainPendingPitfallHintsXml(sessionId: string): {
    xml: string;
    drainedHints: string[];
    drainedCardKeys?: string[];
  };
  getPitfallInterceptorStats(): PitfallInterceptorStats;
}

export interface MemoryConsolidatorServiceFacade {
  isEnabled(): boolean;
  getConfig(): MemoryConsolidatorConfig;
  computeTurnSignalScore(params: {
    sessionId: string;
    turnIndex?: number;
    finalText?: string;
    isRollover?: boolean;
    continuityBrief?: string;
  }): TurnSignalScoreResult;
  buildTurnEvidence(params: {
    session: SessionRecord;
    turnIndex?: number;
    continuityBrief?: string;
    triggerReason?: string;
  }): { evidenceText: string; searchQueryText: string };
  evaluateTurnTrigger(params: {
    sessionId: string;
    turnIndex?: number;
    finalText?: string;
    isRollover?: boolean;
    continuityBrief?: string;
  }): TurnTriggerEvaluation;
  schedulePostTurnConsolidation(params: {
    sessionId: string;
    turnIndex: number;
    finalText: string;
  }): boolean;
  scheduleRolloverConsolidation(params: {
    sessionId: string;
    continuityBrief?: string;
  }): boolean;
  consolidateSession(params: {
    sessionId: string;
    triggerReason: string;
    turnIndex?: number;
    continuityBrief?: string;
    manual?: boolean;
  }): Promise<EnrichedMemoryConsolidationRun>;
  listConsolidations(opts?: {
    limit?: number;
    sessionId?: string;
    windowMs?: number;
  }): MemoryConsolidationsListResponse;
  runMemoryGc(opts?: { dryRun?: boolean; now?: Date }): Promise<MemoryGcResult>;
  startGcScheduler(): void;
  stopGcScheduler(): void;
}

export interface LifecycleServiceFacade {
  buildHealthSnapshot(): HealthSnapshot;
  isDraining(): boolean;
  getDrainStatus(opts?: {
    excludeSessionId?: string;
    waitedMs?: number;
  }): LifecycleDrainStatusResponse;
  enterDrainMode(opts?: Partial<LifecycleDrainRequest>): Promise<LifecycleDrainStatusResponse>;
  exitDrainMode(): LifecycleUndrainResponse;
  buildLifecycleStatusPayload(
    operationId?: string,
    limit?: number,
  ):
    | {
        ok: boolean;
        profile: string;
        currentVersion: string;
        nodes: HealthSnapshot["nodes"];
        operation: PendingLifecycleReportRecord | null;
        statusFile: LifecycleStatusFile | null;
      }
    | {
        ok: boolean;
        profile: string;
        currentVersion: string;
        nodes: HealthSnapshot["nodes"];
        operations: Array<{
          operationId: string;
          report: PendingLifecycleReportRecord | null;
          statusFile: LifecycleStatusFile | null;
        }>;
      }
    | null;
  launchLifecycleOperation(params: {
    action: LifecycleAction;
    profile?: string;
    target: LifecycleTarget;
    fromRelease?: string;
    fromLocal?: string;
    releaseBaseUrl?: string;
    installDir?: string;
    healthTimeoutSec: number;
    noRollback: boolean;
    detached: boolean;
    force?: boolean;
    drainWaitMs?: number;
    reportSessionId?: string | null;
    reportBotId?: string | null;
  }): Promise<{
    ok: true;
    mode: "async_handoff";
    operationId: string;
    action: LifecycleAction;
    profile: string;
    target: LifecycleTarget;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    status: "pending";
    detached: boolean;
    runnerPid?: number;
    strategy?: string;
    logPath?: string;
    statusPath?: string;
    unitName?: string;
    taskName?: string;
  }>;
  reconcileAndConsumePendingLifecycleReports(): Promise<{
    processed: number;
    resumedSessionIds: string[];
    deferredIds: string[];
  }>;
  startStartupReconcileTimer(): void;
  stopTimers(): void;
}

export interface LiveThinkingSnapshot {
  sessionId: string;
  runId: string;
  generation: number;
  thinkingText: string;
  activeTurnStartedAt: number;
  updatedAt: number;
}

export interface LiveTextSnapshot {
  sessionId: string;
  runId: string;
  generation: number;
  text: string;
  activeTurnStartedAt: number;
  updatedAt: number;
}

export interface OutboxAndEventsServiceFacade {
  registerOutboxHandlers(): void;
  wireDurableEventListeners(): () => void;
  shouldDeferOneShotWakeup(job: CronJob, nowMs: number): boolean;
  drainDeferredWakeupsIfIdle(sessionId: string): Promise<void>;
  drainPendingSteerRecoveriesIfIdle(sessionId: string): Promise<boolean>;
  broadcastSessionQueueUpdated(sessionId: string, queue?: SessionQueueState): void;
  pauseSessionQueueOnAbnormalExit(sessionId: string, reason: string): SessionQueueState | null;
  drainSessionQueueIfIdle(
    sessionId: string,
    opts?: { cwd?: string; callerId?: string },
  ): Promise<{
    dispatched: boolean;
    receipt?: ReturnType<CoreOrchestrator["submitTurn"]>;
    queue?: SessionQueueState;
  }>;
  executeCronJob(
    job: CronJob,
    now: Date,
    opts?: { manual?: boolean },
  ): Promise<{ sessionId?: string; runId?: string; compacted?: number; deferred?: boolean }>;
  sanitizeApprovalRequestForPersistence(req: ApprovalRequest): ApprovalRequest;
  enrichApprovalCardMarkdown(card: OutboundResponse, req: ApprovalRequest): OutboundResponse;
  appendLiveThinkingDelta(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    timestamp: number;
  }): LiveThinkingSnapshot | null;
  getLiveThinkingSnapshot(sessionId: string): LiveThinkingSnapshot | null;
  listLiveThinkingSnapshots(): LiveThinkingSnapshot[];
  clearLiveThinkingSnapshot(sessionId: string): void;
  clearChannelStreamingState(sessionId: string): void;
  appendLiveTextDelta(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    timestamp: number;
  }): LiveTextSnapshot | null;
  getLiveTextSnapshot(sessionId: string): LiveTextSnapshot | null;
  clearLiveTextSnapshot(sessionId: string): void;
}

export interface FailoverServiceFacade {
  clearSessionFailoverState(sessionId: string): void;
  getProviderHealth(filter?: CircuitResetFilter): {
    providers: ProviderHealthEntry[];
    generatedAt: number;
  };
  resetProviderCircuit(filter?: CircuitResetFilter): {
    ok: true;
    resetCount: number;
    clearedKeys: string[];
    providers: ProviderHealthEntry[];
  };
  handleIncomingTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
    nodeSeq?: number;
  }): {
    accepted: boolean;
    reason?: string;
    failoverTriggered?: boolean;
    mode?: ProviderFailoverMode;
  };
}

export interface SessionForkServiceFacade {
  cloneWorktreeCow(
    nodeId: string,
    rawBody: unknown,
  ): Promise<{ worktree: WorktreeRecord; clone: WorktreeCloneCowResult }>;
  forkSession(
    sessionId: string,
    rawBody: unknown,
  ): Promise<SessionForkResponse & { session: SessionRecord }>;
}

export interface RaceServiceFacade {
  broadcastRaceUpdated(
    action: RaceUpdatedAction,
    race: SessionRaceRecord,
    extra?: { laneId?: string | null },
  ): void;
  createRace(
    rawBody: unknown,
    opts?: {
      callerId?: string;
      idempotencyKey?: string;
      reqBaseUrl?: string;
      defaultPermissionLevel?: import("@nous/protocol").PermissionLevel;
      source?: string;
    },
  ): Promise<SessionBroadcastResponse>;
  forkRace(
    sourceSessionId: string,
    rawBody: unknown,
    opts?: { callerId?: string },
  ): Promise<SessionBroadcastResponse>;
  getRace(raceId: string): SessionRaceRecord | null;
  listRaces(filter?: {
    parentSessionId?: string;
    workstreamId?: string;
    status?: "running" | "completed" | "decided" | "archived" | "all";
    limit?: number;
  }): SessionRaceRecord[];
  followupRace(
    raceId: string,
    rawBody: unknown,
    opts?: {
      callerId?: string;
      reqBaseUrl?: string;
      defaultPermissionLevel?: import("@nous/protocol").PermissionLevel;
    },
  ): Promise<SessionRaceFollowupResponse>;
  eliminateLane(
    raceId: string,
    laneId: string,
    rawBody?: unknown,
  ): Promise<{
    ok: true;
    race: SessionRaceRecord;
    cancelledActiveRun: boolean;
    cleanedWorktree: boolean;
  }>;
  revealBlindMode(raceId: string): SessionRaceRecord;
  getRaceDiffs(
    raceId: string,
    opts?: { baseRef?: string; mode?: WorktreeLiveDiffMode },
  ): Promise<SessionRaceDiffsResponse>;
  selectWinner(raceId: string, rawBody: unknown): Promise<SessionRaceWinnerResponse>;
  handleSessionEventForRace(sessionId: string, kind: string): void;
}

export interface HubFederationPeerRuntimeConfig extends FederationPeerConfigInput {
  /**
   * Optional in-memory resolved peer API token (never written to profile.json, never logged,
   * never exposed via HTTP/MCP APIs).
   */
  resolvedToken?: string;
}

export interface FederationDelegateResult {
  toolCategory: "delegate";
  peerId: string;
  targetHubLabel: string;
  targetProfile: string | null;
  targetBotId: string;
  targetBotName: string;
  remoteSessionId: string;
  remoteRaceId?: string;
  remoteRunId?: string;
  remoteJobId?: string;
  externalDelegationId: string;
  callbackUrl: string;
  delegation: ExternalDelegationRecord;
}

export interface FederationDelegateBatchTaskError {
  index: number;
  targetBot?: string;
  title: string;
  code: string;
  message: string;
}

export interface FederationDelegateBatchResult {
  toolCategory: "delegate";
  peerId: string;
  batchKey: string;
  wakePolicy: ExternalDelegationWakePolicy;
  delegations: FederationDelegateResult[];
  errors: FederationDelegateBatchTaskError[];
}

export interface FederationLivenessReconcileSummary {
  checked: number;
  reconciledIds: string[];
  wokeParentSessionIds: string[];
  skippedActiveIds: string[];
  failedProbeIds: string[];
}

export interface FederationServiceFacade {
  readonly progressCallbackIntervalMs: number;
  listSanitizedPeers(): FederationPeerSummary[];
  resolvePeerIdForExternalDelegation(info: {
    remoteHubUrl?: string | null;
    targetHubLabel?: string | null;
    targetProfile?: string | null;
  }): string | null;
  delegateToPeer(params: {
    callerSessionId: string;
    input: FederationDelegateInputRaw;
    requestHeaders?: { host?: string; xForwardedProto?: string };
  }): Promise<FederationDelegateResult>;
  delegateBatchToPeer(params: {
    callerSessionId: string;
    input: FederationDelegateBatchInputRaw;
    requestHeaders?: { host?: string; xForwardedProto?: string };
  }): Promise<FederationDelegateBatchResult>;
  deliverCompletionCallback(
    payload: import("@nous/core-engine").FederationNotifyCallbackOutboxPayload,
  ): Promise<void>;
  cancelRemoteDelegation(
    payload: import("@nous/core-engine").FederationCancelRemoteOutboxPayload,
  ): Promise<void>;
  enqueueTerminalCallbackForReconciledRun(
    retired: import("@nous/core-engine").RetiredRunSummary,
  ): string[];
  reconcileStaleExternalDelegations(opts?: {
    staleThresholdMs?: number;
    now?: number;
    relayOnly?: boolean;
  }): Promise<FederationLivenessReconcileSummary>;
  startLivenessReconciler(): void;
  stopLivenessReconciler(): void;
  dispose(): Promise<void>;
}

export interface ControlAuthHeaders {
  authorization?: string;
  cookie?: string;
  internalRelaySecret?: string;
  internalRelayPeerId?: string;
  internalRelayDeviceId?: string;
}

export interface ControlAuthResult {
  authorized: boolean;
  kind: "admin" | "device" | "none";
  deviceId?: string;
  peerId?: string;
  scopes: ClientDeviceScope[];
}

export interface CollabRoomServiceFacade {
  startWatchdog(): void;
  stopWatchdog(): void;
  dispose(): void;
  listRooms(filter?: import("@nous/core-engine").ListCollabRoomsFilter): import("@nous/core-engine").CollabRoomSummary[];
  getRoomDetail(
    roomId: string,
    opts?: { viewerMemberId?: string; includeUnrevealed?: boolean },
  ): {
    room: import("@nous/protocol").CollabRoomRecord;
    members: import("@nous/protocol").CollabMemberRecord[];
    posts: import("@nous/protocol").CollabBoardPost[];
    tasks: import("@nous/protocol").CollabTaskNode[];
    usageTotals: import("@nous/collab-core").RoomUsageTotals;
  } | null;
  createRoom(rawInput: CreateCollabRoomRequest): {
    room: import("@nous/protocol").CollabRoomRecord;
    members: import("@nous/protocol").CollabMemberRecord[];
  };
  updateRoom(
    roomId: string,
    patch: UpdateCollabRoomRequest,
  ): import("@nous/protocol").CollabRoomRecord;
  pauseRoom(roomId: string): import("@nous/protocol").CollabRoomRecord;
  resumeRoom(roomId: string): import("@nous/protocol").CollabRoomRecord;
  archiveRoom(roomId: string, reason?: string): import("@nous/protocol").CollabRoomRecord;
  addMemberToRoom(
    roomId: string,
    rawInput: AddCollabMemberRequest,
  ): import("@nous/protocol").CollabMemberRecord;
  removeMemberFromRoom(
    roomId: string,
    memberIdOrHandle: string,
    reason?: string,
  ): import("@nous/protocol").CollabMemberRecord;
  listPosts(
    roomId: string,
    filter?: import("@nous/core-engine").ListCollabPostsFilter,
  ): import("@nous/protocol").CollabBoardPost[];
  postToBoard(
    roomId: string,
    rawInput: PostCollabBoardRequest,
    opts?: {
      duplicateOutcome?: "suppressed" | "held";
      skipWakes?: boolean;
      jitter01?: number;
    },
  ): Promise<{
    accepted: boolean;
    post?: import("@nous/protocol").CollabBoardPost;
    wakeTargetHandles: string[];
    commitGate?: import("@nous/collab-core").OpenCommitGateResult;
    blockedByCircuitBreaker?: import("@nous/collab-core").CircuitBreakerKind;
    room: import("@nous/protocol").CollabRoomRecord;
  }>;
  wakeMember(
    roomId: string,
    memberIdOrHandle: string,
    opts?: {
      channel?: string;
      postKind?: import("@nous/protocol").CollabBoardPostKind;
      blindRoundId?: string;
      stageInstruction?: string;
      heldMissedPosts?: import("@nous/protocol").CollabBoardPost[];
      heldRetryCount?: number;
      allowWhenReview?: boolean;
    },
  ): Promise<{ sessionId?: string; runId?: string; delegated?: boolean } | null>;
  markInFlightWakePostedExplicitly(sessionId: string): void;
  handleSessionTurnFinished(
    sessionId: string,
    info: {
      kind: "assistant_final" | "error";
      finalText?: string;
      errorMessage?: string;
      turnIndex?: number;
      stepCount?: number;
    },
  ): void;
  advanceCouncil(
    roomId: string,
    input: AdvanceCouncilRequest,
  ): Promise<{
    room: import("@nous/protocol").CollabRoomRecord;
    councilStage: import("@nous/protocol").CollabCouncilStage;
    wakeTargetHandles: string[];
    revealedSeqs?: number[];
    instruction?: string;
  }>;
  updateRoomGoal(
    roomId: string,
    rawInput: import("@nous/protocol").UpdateCollabGoalInput,
  ): {
    room: import("@nous/protocol").CollabRoomRecord;
    goal: import("@nous/protocol").CollabGoalBlackboard;
  };
  upsertRoomTaskById(
    roomId: string,
    rawInput: import("@nous/protocol").UpsertCollabTaskInput,
  ): {
    room: import("@nous/protocol").CollabRoomRecord;
    task: import("@nous/protocol").CollabTaskNode;
    readyTasks: import("@nous/protocol").CollabTaskNode[];
    transitionedToReview: boolean;
  };
  dispatchReadyTasks(
    roomId: string,
    opts?: { taskIds?: string[] },
  ): Promise<{
    room: import("@nous/protocol").CollabRoomRecord;
    dispatched: DispatchedRoomTaskSummary[];
    skipped: SkippedRoomTaskSummary[];
  }>;
  runStallWatchdogSweep(nowMs?: number): Promise<CollabRoomWatchdogSweepResult>;
  promoteSessionToRoom(
    sessionId: string,
    rawInput?: PromoteSessionToRoomRequest,
  ): {
    room: import("@nous/protocol").CollabRoomRecord;
    members: import("@nous/protocol").CollabMemberRecord[];
    sourceSessionId: string;
    briefPost: import("@nous/protocol").CollabBoardPost;
  };
  promoteRaceToCouncil(
    raceId: string,
    rawInput?: PromoteRaceToCouncilRequest,
  ): Promise<{
    room: import("@nous/protocol").CollabRoomRecord;
    members: import("@nous/protocol").CollabMemberRecord[];
    seededPosts: import("@nous/protocol").CollabBoardPost[];
    raceId: string;
  }>;
  ingestExternalRoomEvent(
    sessionId: string,
    rawEnvelope: unknown,
  ): { roomId: string; event: import("@nous/protocol").CollabRoomEvent };
  resolveCallerMemberForRoom(
    roomId: string,
    callerSess: SessionRecord,
  ): import("@nous/protocol").CollabMemberRecord | null;
}

export interface HubServices {
  turnLifecycle: TurnLifecycleServiceFacade;
  failover: FailoverServiceFacade;
  delegation: DelegationServiceFacade;
  federation: FederationServiceFacade;
  workstream: WorkstreamServiceFacade;
  browser: BrowserServiceFacade;
  decisions: DecisionServiceFacade;
  knowledge: KnowledgeServiceFacade;
  knowledgeIndex: KnowledgeIndexService;
  globalSearchCache: GlobalSearchCorpusCache;
  stateBoards: StateBoardService;
  memory: MemoryServiceFacade;
  contextCompiler: ContextCompilerServiceFacade;
  memoryConsolidator: MemoryConsolidatorServiceFacade;
  sleepReflection: SleepReflectionService;
  lifecycle: LifecycleServiceFacade;
  outboxAndEvents: OutboxAndEventsServiceFacade;
  sessionFork: SessionForkServiceFacade;
  race: RaceServiceFacade;
  collabRooms: CollabRoomServiceFacade;
  mobilePush: MobilePushService;
  relayTunnel: RelayTunnelService;
  cliQuota: HubCliQuotaService;
  nativeCapabilities: HubNativeCapabilitiesService;
  recipeRunner: RecipeRunnerService;
  plugins: PluginService;
}

/**
 * Shared runtime context passed to HTTP route registrars, MCP tool registrars,
 * WebSocket handlers, and domain services.
 */
export interface HubContext {
  // Core singletons
  readonly coreDb: CoreDatabase;
  readonly eventBus: CoreEventBus;
  readonly orchestrator: CoreOrchestrator;
  readonly outbox: OutboxWorker;
  readonly artifacts: ArtifactStore;
  readonly knowledge: KnowledgeRegistry;
  readonly channels: ChannelGateway;
  readonly tools: ControlledToolGateway;
  readonly hooks: HubHookRegistry;
  readonly cloudPort: CloudPort;
  readonly cron: HubCronScheduler;
  readonly browserLeases: BrowserLeaseRegistry;
  readonly webBundles: WebBundleRegistry;
  readonly updater: UpdaterManifestService;

  // Transport & WS modules
  readonly nodeBridge: NodeTransportBridge;
  readonly uiSockets: UiSocketHub;
  readonly browserStream: BrowserStreamProxy;
  readonly mobileStream: MobileStreamProxy;
  readonly ptyProxy: PtyWsProxy;

  // Runtime config & URL/auth resolvers
  readonly apiToken: string;
  readonly cookieSecret: string;
  readonly host: string;
  readonly configuredPublicBaseUrl?: string;
  readonly webDistDir?: string;
  readonly profileName: string;
  readonly hubDisplayName?: string;
  readonly hubInstanceId: string;
  readonly approvalTimeoutMs: number;
  readonly networkBoundary: NetworkBoundary;
  readonly cloudPortAllowed: boolean;
  readonly profileLogsDir?: string;
  readonly hubVersion: string;
  readonly defaultBotId?: string;
  setDefaultBotId(botId: string | null): void;
  readonly defaultCwd?: string;
  readonly defaultUseSandbox: boolean;
  readonly hasContinuityBriefGenerator: boolean;
  readonly maxArtifactUploadBytes: number;
  readonly closureSynthesisTimeoutMs: number;
  readonly interactiveProfileLockTtlMs: number;
  readonly browserLeaseIdleTtlMs: number;
  readonly lifecycleResumeDelayMs: number;
  readonly deltaCoalesceWindowMs: number;
  readonly allowPublicInsecureCuaTransport: boolean;
  readonly allowInsecureDesktopCuaTransport: boolean;
  readonly allowInsecureMobileCuaTransport: boolean;
  readonly visualGroundingConfig: VisualGroundingConfig;
  readonly visualGroundingDeps: VisualGroundingEngineDeps;
  readonly staticMcpServers: McpServerConfig[];
  readonly lifecycleLauncher?: HubLifecycleLauncher;
  readonly generateWorkstreamClosureSummary?: HubServerOptions["generateWorkstreamClosureSummary"];

  getBoundPort(): number;
  getStartedAt(): number;
  isServerRunning(): boolean;
  getBaseUrl(): string;
  getWsNodeUrl(): string;
  getLocalHealthBaseUrl(): string;
  resolveRequestBaseUrl(headers?: { host?: string; xForwardedProto?: string }): string;
  isOriginAllowed(
    origin: string,
    requestHost?: string,
    requestScheme?: "http:" | "https:",
  ): boolean;
  isControlRequestAuthorized(
    headers: ControlAuthHeaders,
    queryToken?: string | null,
  ): boolean;
  resolveControlAuth(
    headers: ControlAuthHeaders,
    queryToken?: string | null,
  ): ControlAuthResult;
  setActivePairingTicketsChecker(checker: () => boolean): void;
  hasActivePairingTickets(): boolean;
  resolveTrustedRelayPairingFingerprint(headers: {
    internalRelaySecret?: string | null;
    internalRelayPairingFingerprint?: string | null;
  }): string | null;
  isTrustedRelayRequest?(headers: {
    internalRelaySecret?: string | null;
    internalRelayPeerId?: string | null;
  }): boolean;
  readonly relayMediaStreamChunkBytes?: number;
  readonly directMediaStreamChunkBytes?: number;

  // UI & domain broadcasters
  broadcastUi(payload: { scope: string; event: unknown }): void;
  broadcastWorkstreamUpdate(
    workstreamId: string,
    action: string,
    extra?: Record<string, unknown>,
  ): void;
  broadcastNodeStatus(
    nodeId: string,
    status: "online" | "offline",
    extra?: {
      lastHeartbeat?: number;
      cpuLoadPct?: number | null;
      memoryUsedMb?: number | null;
      memoryTotalMb?: number | null;
      readOnlyRoots?: string[];
      agentVersion?: string | null;
      action?: string;
      offlineDismissedAt?: number | null;
    },
  ): void;

  // Shared mutable runtime state maps/sets
  readonly sessionLastCwd: Map<string, string>;
  readonly sessionBriefHashes: Map<string, string>;
  readonly sessionKnowledgeHashes: Map<string, string>;
  readonly injectedMemoryKeys: Map<string, Map<string, string>>;
  readonly pendingPitfallHints: Map<string, string[]>;
  readonly hintedPitfallKeysBySession: Map<string, Set<string>>;
  readonly toolCallCategoriesBySession: Map<string, Map<string, ToolCategory>>;
  readonly childReportFlushInFlight: Set<string>;
  readonly doctorSyncInFlight: Set<string>;
  readonly takeoverResumeInFlight: Set<string>;
  readonly decisionResumeInFlight: Set<string>;
  readonly interactiveProfileLocks: Map<string, InteractiveProfileLock>;
  readonly pausedLeases: Map<string, PausedBrowserLeaseEntry>;
  readonly ephemeralRunResolvers: Map<string, EphemeralRunResolver>;
  readonly mobileDeviceRouteTable: MobileDeviceRouteTable;

  // Bound domain services
  readonly services: HubServices;
}
