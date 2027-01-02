import { serve, type ServerType } from "@hono/node-server";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ChannelGateway,
  type ArtifactBridge,
  type ChannelAdapter,
} from "@nous/channel-sdk";
import {
  E2eeRelayCloudPort,
  generateIdentityKeyPair,
  loadOrCreateIdentityKeyPair,
  NullCloudPort,
  type IdentityKeyPair,
} from "@nous/cloud-relay";
import {
  ArtifactStore,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  hashClientDeviceToken,
  HubCronScheduler,
  OutboxWorker,
  type SessionRecord,
} from "@nous/core-engine";
import { KnowledgeRegistry, redactSecrets } from "@nous/knowledge";
import type { VisualGroundingEngineDeps } from "@nous/node-runtimes";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  HubRelayConfigSchema,
  isCloudPortAllowedForBoundary,
  McpServerConfigSchema,
  NetworkBoundarySchema,
  type ApprovalRequest,
  type ChannelRouteRule,
  type CloudPort,
  type DraftApprovalScope,
  type McpServerConfig,
  type NetworkBoundary,
  type ToolCategory,
  type VisualGroundingConfig,
  type WirePriority,
} from "@nous/protocol";
import {
  extractBearerToken,
  generateApiToken,
  parseCookieValue,
  SESSION_COOKIE_NAME,
  timingSafeTokenEqual,
  verifySessionCookie,
} from "./auth.js";
import {
  DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
  MAX_BROWSER_VIEWERS_PER_PROFILE,
  type EnrichedBrowserTakeover,
  type InteractiveProfileLock,
  type PausedBrowserLeaseEntry,
} from "./browser-takeover-helpers.js";
import type {
  ControlAuthHeaders,
  ControlAuthResult,
  EnrichedSkillDraft,
  FederationDelegateResult,
  FederationLivenessReconcileSummary,
  HubContext,
  HubFederationPeerRuntimeConfig,
  HubLifecycleLauncher,
  HubLifecycleLaunchRequest,
  HubLifecycleLaunchResult,
  HubServerOptions,
  HubServices,
  SuggestedWorkstreamDraft,
} from "./context.js";
import { ControlledToolGateway } from "./controlled-tools.js";
import {
  classifyDesktopCuaError,
  DESKTOP_CUA_ERROR_HTTP_STATUS,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  inspectNodeUpgradeTransport,
  isLoopbackRemoteAddress,
  isPrivateLanRemoteAddress,
  NodeRpcError,
  type DesktopCuaMaterializedScreenshot,
  type NodeTransportSecurityInfo,
} from "./desktop-cua-helpers.js";
import { MobileDeviceRouteTable } from "./mobile-cua-helpers.js";
import {
  HubHookRegistry,
  type GuardEvaluationResult,
  type GuardHookHandlerContext,
  type LocalGuardHookHandler,
  type LocalObserverHookHandler,
  type ObserverHookHandlerContext,
  type RegisteredHookSummary,
} from "./hook-registry.js";
import { registerAllBuiltinMcpTools } from "./mcp/index.js";
import { resolveHubVisualGroundingConfig } from "./mcp/visual-grounding.js";
import { buildHubHttpApp } from "./routes/index.js";
import {
  AnomalyService,
  getAnomalyService,
  type EnrichedAgentAnomaly,
  type HubAnomalyScanResponse,
  type HubTrajectoryDistillResult,
} from "./services/anomaly-service.js";
import { BrowserService } from "./services/browser-service.js";
import {
  ContextCompilerService,
  extractTargetPathsFromPrompt,
  PER_TURN_RECALL_MAX_BYTES,
  PRE_RUN_CONTEXT_PACK_MAX_BYTES,
  PRE_RUN_WORKTREE_MAX_CHANGED_FILES,
  PRE_RUN_WORKTREE_STATUS_TIMEOUT_MS,
  type CompiledPerTurnRecall,
  type CompiledPreRunContextPack,
  type CompilePerTurnRecallOptions,
  type CompilePreRunContextPackOptions,
  type PitfallInterceptorStats,
  type PreRunWorktreeSnapshot,
} from "./services/context-compiler.js";
import { DecisionService } from "./services/decision-service.js";
import { DelegationService } from "./services/delegation.js";
import { HubFailoverService } from "./services/failover-service.js";
import {
  DEFAULT_FEDERATION_LIVENESS_INTERVAL_MS,
  DEFAULT_FEDERATION_STALE_THRESHOLD_MS,
  extractFirstSafePullRequestUrl,
  FederationCallbackDeliveryError,
  FederationService,
  scanFederationOutboundDlp,
} from "./services/federation.js";
import { KnowledgeService } from "./services/knowledge-service.js";
import {
  KnowledgeIndexService,
  type HybridKnowledgeSearchHit,
  type HybridSearchOptions,
  type KnowledgeEmbeddingRefreshStats,
  type KnowledgeIndexSyncStats,
} from "./services/knowledge-index-service.js";
import { StateBoardService } from "./services/state-board-service.js";
import { LifecycleService } from "./services/lifecycle-service.js";
import {
  classifyConsolidatorToolCategory,
  ConsolidatorPlanSchema,
  deriveConsolidationDetailStatus,
  detectPolicyDenialSelfBanOp,
  isSyntheticOrAutomatedPrompt,
  matchesExplicitUserCorrectionCue,
  matchesUserMemoryOrCorrectionCue,
  MemoryConsolidatorService,
  parseConsolidationPlanText,
  type EnrichedMemoryConsolidationRun,
  type MemoryConsolidationDetailStatus,
  type MemoryConsolidationOpExecutionResult,
  type MemoryConsolidationsListResponse,
  type MemoryConsolidationSummary,
  type MemoryConsolidationTriggerReason,
  type MemoryGcResult,
  type TurnSignalScoreResult,
  type TurnTriggerEvaluation,
} from "./services/memory-consolidator.js";
import { MemoryService } from "./services/memory-service.js";
import {
  SleepReflectionService,
  type ReflectionCandidateSynthesizer,
  type ReflectionSynthesizedCandidate,
  type SleepReflectionAutoAppliedPatch,
  type SleepReflectionRejectedCandidate,
  type SleepReflectionRunOptions,
  type SleepReflectionRunResult,
} from "./services/sleep-reflection-service.js";
import {
  APNS_JWT_CACHE_TTL_MS,
  APNS_PRODUCTION_BASE_URL,
  APNS_SANDBOX_BASE_URL,
  createApnsJwt,
  NodeHttp2ApnsProvider,
  resolveApnsProviderConfigFromEnv,
  type ApnsJwtResult,
  type NodeHttp2ApnsProviderConfig,
} from "./services/apns-provider.js";
import {
  buildMobilePushDeepLink,
  createProxyAwarePushFetch,
  encryptBarkPayloadAes256Cbc,
  isHardL2ApprovalPayload,
  isInQuietHours,
  MobilePushService,
  type ApnsPushProvider,
  type ApnsPushSendResult,
  type DispatchPushOptions,
  type MobilePushDeliveryResult,
  type MobilePushPayload,
  type ProxyAwarePushFetchOptions,
} from "./services/mobile-push.js";
import { RelayTunnelService } from "./services/relay-tunnel.js";
import { HubCliQuotaService } from "./services/cli-quota-service.js";
import { HubNativeCapabilitiesService } from "./services/native-capabilities-service.js";
import {
  DEFAULT_DELTA_COALESCE_WINDOW_MS,
  EphemeralDeltaCoalescer,
  MAX_COALESCED_DELTA_BYTES,
  type EphemeralDeltaCoalescerOptions,
  type LiveDeltaWithSubagent,
} from "./services/delta-coalescer.js";
import {
  DEFAULT_GLOBAL_SEARCH_CACHE_TTL_MS,
  GlobalSearchCorpusCache,
  type GlobalSearchCacheStats,
  type GlobalSearchCorpusCacheOptions,
} from "./services/global-search-cache.js";
import {
  broadcastNodeStatus,
  broadcastWorkstreamUpdate,
  createChannelGatewayHost,
  OutboxAndEventsService,
  sanitizeApprovalRequestForPersistence,
  wireUiEventBridges,
} from "./services/outbox-and-events.js";
import { TurnLifecycleService } from "./services/turn-lifecycle.js";
import { SessionForkService } from "./services/session-fork-service.js";
import { RaceService } from "./services/race-service.js";
import {
  CollabRoomService,
  DEFAULT_COLLAB_ROOM_WATCHDOG_INTERVAL_MS,
  type CollabRoomWatchdogSweepResult,
} from "./services/collab-room-service.js";
import {
  interpolateRecipePrompt,
  RecipeRunnerService,
  validateAndNormalizeRecipeInputs,
} from "./services/recipe-runner.js";
import {
  computePluginPermissionsHash,
  isDomainAllowedByPluginPermissions,
  PluginService,
  resolvePluginFileSafely,
  sanitizePluginSurfaceHtml,
  validatePluginDirectory,
  type DiscoveredInvalidPlugin,
  type DiscoveredPlugin,
  type DiscoveredValidPlugin,
  type PluginServiceOptions,
} from "./services/plugin-service.js";
import { WorkstreamService } from "./services/workstream-service.js";
import {
  BrowserLeaseRegistry,
  DEFAULT_BROWSER_LEASE_IDLE_TTL_MS,
  DEFAULT_BROWSER_LEASE_SWEEP_INTERVAL_MS,
  MAX_LEASES_PER_SESSION,
  normalizeBrowserAllowedDomains,
  type TrackedBrowserLease,
} from "./utils/browser-lease-registry.js";
import {
  DEFAULT_ARTIFACT_PRUNE_INTERVAL_MS,
  isLoopbackBindHost,
  isWildcardBindHost,
  MAX_ARTIFACT_UPLOAD_BYTES,
  parseSafeRequestHost,
} from "./utils/http-helpers.js";
import { hasGitPathSegment, isUnderRemoteRoot, normalizeRemotePath } from "./utils/path-git.js";
import {
  compareSemver,
  HUB_VERSION,
  isDisallowedUpdateIp,
  parseSafeUpdateEndpointUrl,
  UpdaterManifestService,
} from "./utils/updates.js";
import { WebBundleRegistry } from "./web-bundle.js";
import { BrowserStreamProxy } from "./ws/browser-stream.js";
import { MobileStreamProxy } from "./ws/mobile-stream.js";
import {
  NodeNotConnectedError,
  NodeWsBridge,
  type DesktopCuaRpcMethod,
  type EphemeralRunResolver,
  type MobileCuaRpcMethod,
  type NodeTransportBridge,
} from "./ws/node-bridge.js";
import { PtyWsProxy } from "./ws/pty-proxy.js";
import { UI_WS_PING_INTERVAL_MS, UiSocketHub } from "./ws/ui-socket.js";
import { attachWsUpgradeRouter } from "./ws/upgrade-router.js";

// Preserve 100% of named value, class, function, constant, interface, and type exports
export {
  AnomalyService,
  APNS_JWT_CACHE_TTL_MS,
  APNS_PRODUCTION_BASE_URL,
  APNS_SANDBOX_BASE_URL,
  BrowserLeaseRegistry,
  buildMobilePushDeepLink,
  classifyDesktopCuaError,
  CollabRoomService,
  DEFAULT_COLLAB_ROOM_WATCHDOG_INTERVAL_MS,
  type CollabRoomWatchdogSweepResult,
  compareSemver,
  ContextCompilerService,
  createApnsJwt,
  createProxyAwarePushFetch,
  extractTargetPathsFromPrompt,
  PER_TURN_RECALL_MAX_BYTES,
  PRE_RUN_CONTEXT_PACK_MAX_BYTES,
  PRE_RUN_WORKTREE_MAX_CHANGED_FILES,
  PRE_RUN_WORKTREE_STATUS_TIMEOUT_MS,
  DEFAULT_DELTA_COALESCE_WINDOW_MS,
  DEFAULT_FEDERATION_LIVENESS_INTERVAL_MS,
  DEFAULT_FEDERATION_STALE_THRESHOLD_MS,
  DEFAULT_GLOBAL_SEARCH_CACHE_TTL_MS,
  DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
  DESKTOP_CUA_ERROR_HTTP_STATUS,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  DesktopCuaHubError,
  encryptBarkPayloadAes256Cbc,
  EphemeralDeltaCoalescer,
  extractDesktopCuaErrorCode,
  extractFirstSafePullRequestUrl,
  FederationCallbackDeliveryError,
  FederationService,
  GlobalSearchCorpusCache,
  hasGitPathSegment,
  HUB_VERSION,
  HubHookRegistry,
  interpolateRecipePrompt,
  MAX_COALESCED_DELTA_BYTES,
  RecipeRunnerService,
  validateAndNormalizeRecipeInputs,
  PluginService,
  computePluginPermissionsHash,
  isDomainAllowedByPluginPermissions,
  resolvePluginFileSafely,
  sanitizePluginSurfaceHtml,
  validatePluginDirectory,
  type DiscoveredInvalidPlugin,
  type DiscoveredPlugin,
  type DiscoveredValidPlugin,
  type PluginServiceOptions,
  inspectNodeUpgradeTransport,
  isDisallowedUpdateIp,
  isHardL2ApprovalPayload,
  isInQuietHours,
  isLoopbackBindHost,
  isLoopbackRemoteAddress,
  isPrivateLanRemoteAddress,
  isUnderRemoteRoot,
  isWildcardBindHost,
  MAX_BROWSER_VIEWERS_PER_PROFILE,
  MAX_LEASES_PER_SESSION,
  classifyConsolidatorToolCategory,
  ConsolidatorPlanSchema,
  deriveConsolidationDetailStatus,
  detectPolicyDenialSelfBanOp,
  KnowledgeIndexService,
  isSyntheticOrAutomatedPrompt,
  matchesExplicitUserCorrectionCue,
  matchesUserMemoryOrCorrectionCue,
  MemoryConsolidatorService,
  MemoryService,
  parseConsolidationPlanText,
  SleepReflectionService,
  StateBoardService,
  MobilePushService,
  NodeHttp2ApnsProvider,
  NodeNotConnectedError,
  NodeRpcError,
  normalizeBrowserAllowedDomains,
  normalizeRemotePath,
  parseSafeUpdateEndpointUrl,
  RelayTunnelService,
  resolveApnsProviderConfigFromEnv,
  scanFederationOutboundDlp,
  type ApnsJwtResult,
  type ApnsPushProvider,
  type ApnsPushSendResult,
  type CompiledPreRunContextPack,
  type CompilePreRunContextPackOptions,
  type ControlAuthHeaders,
  type ControlAuthResult,
  type PreRunWorktreeSnapshot,
  type DesktopCuaMaterializedScreenshot,
  type DispatchPushOptions,
  type EphemeralDeltaCoalescerOptions,
  type LiveDeltaWithSubagent,
  type GlobalSearchCacheStats,
  type GlobalSearchCorpusCacheOptions,
  type EnrichedAgentAnomaly,
  type EnrichedBrowserTakeover,
  type EnrichedMemoryConsolidationRun,
  type EnrichedSkillDraft,
  type HybridKnowledgeSearchHit,
  type HybridSearchOptions,
  type KnowledgeEmbeddingRefreshStats,
  type KnowledgeIndexSyncStats,
  type MemoryConsolidationDetailStatus,
  type MemoryConsolidationOpExecutionResult,
  type MemoryConsolidationsListResponse,
  type MemoryConsolidationSummary,
  type MemoryConsolidationTriggerReason,
  type MemoryGcResult,
  type ReflectionCandidateSynthesizer,
  type ReflectionSynthesizedCandidate,
  type SleepReflectionAutoAppliedPatch,
  type SleepReflectionRejectedCandidate,
  type SleepReflectionRunOptions,
  type SleepReflectionRunResult,
  type TurnSignalScoreResult,
  type TurnTriggerEvaluation,
  type FederationDelegateResult,
  type FederationLivenessReconcileSummary,
  type GuardEvaluationResult,
  type GuardHookHandlerContext,
  type HubAnomalyScanResponse,
  type HubFederationPeerRuntimeConfig,
  type HubLifecycleLauncher,
  type HubLifecycleLaunchRequest,
  type HubLifecycleLaunchResult,
  type HubServerOptions,
  type HubTrajectoryDistillResult,
  type InteractiveProfileLock,
  type LocalGuardHookHandler,
  type LocalObserverHookHandler,
  type MobilePushDeliveryResult,
  type MobilePushPayload,
  type ProxyAwarePushFetchOptions,
  type NodeHttp2ApnsProviderConfig,
  type NodeTransportSecurityInfo,
  type ObserverHookHandlerContext,
  type RegisteredHookSummary,
  type SuggestedWorkstreamDraft,
  type TrackedBrowserLease,
};

const DEVICE_LAST_SEEN_TOUCH_THROTTLE_MS = 30_000;
const DEVICE_LAST_SEEN_CACHE_TTL_MS = 60 * 60_000; // 1 hour
const MAX_DEVICE_LAST_SEEN_CACHE_ENTRIES = 1024;

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  const norm = raw?.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

/**
 * Single-authority Hub server:
 * - Hono HTTP control API + HMAC-signed Artifact Store + session-scoped MCP-over-ACP HTTP gateway
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth + non-loopback pairing guard
 * - Real-time UI event WS (`/ws/ui`), end-to-end real-`ack` Browser Stream proxy (`/ws/browser/:nodeId/:profileId`),
 *   and bidirectional interactive PTY WS proxy (`/ws/pty/:nodeId/:name`)
 * - Priority send queues (`control` > `normal` > `stream`) + 4-lane OutboxWorker with restart recovery
 * - Platform-agnostic ChannelGateway + Three-Layer KnowledgeRegistry + Multi-Bot Collaboration + HubCronScheduler
 */
export class HubServer {
  public readonly coreDb: CoreDatabase;
  public readonly eventBus: CoreEventBus;
  public readonly orchestrator: CoreOrchestrator;
  public readonly outbox: OutboxWorker;
  public readonly artifacts: ArtifactStore;
  public readonly knowledge: KnowledgeRegistry;
  public readonly channels: ChannelGateway;
  public readonly tools: ControlledToolGateway;
  public readonly hooks: HubHookRegistry;
  public readonly cloudPort: CloudPort;
  public readonly networkBoundary: NetworkBoundary;
  public readonly cloudPortAllowed: boolean;
  public readonly cron: HubCronScheduler;
  public readonly browserLeases = new BrowserLeaseRegistry();
  public readonly app: Hono;
  public readonly apiToken: string;

  private server: ServerType | null = null;
  private wss: WebSocketServer | null = null;
  private nodeWss: WebSocketServer | null = null;
  private staleTurnTimer: NodeJS.Timeout | null = null;
  private artifactPruneTimer: NodeJS.Timeout | null = null;
  private browserLeaseSweepTimer: NodeJS.Timeout | null = null;
  private dbMaintenanceTimer: NodeJS.Timeout | null = null;
  private startedAt = Date.now();
  private boundPort = 0;

  private readonly host: string;
  private readonly configuredPublicBaseUrl?: string;
  private readonly requestedPort: number;
  private channelRoutes: ChannelRouteRule[];
  private readonly channelDefaultBots: Map<string, string>;
  private runtimeDefaultBotId?: string;
  private readonly defaultUseSandbox: boolean;
  private readonly allowPublicInsecureCuaTransport: boolean;
  private readonly allowInsecureDesktopCuaTransport: boolean;
  private readonly allowInsecureMobileCuaTransport: boolean;
  private readonly visualGroundingConfig: VisualGroundingConfig;
  private readonly visualGroundingDeps: VisualGroundingEngineDeps;
  private readonly staleInflightTurnTtlMs: number;
  private readonly artifactPruneIntervalMs: number;
  private readonly browserLeaseSweepIntervalMs: number;
  private readonly dbMaintenanceIntervalMs: number;
  private readonly anomalyScanIntervalMs: number;
  private anomalySweepTimer: NodeJS.Timeout | null = null;
  private readonly cookieSecret: string;
  private readonly internalRelayDispatchSecret: string;
  private hasActivePairingTicketsFn: () => boolean = () => false;
  private readonly deviceLastSeenTouchAt = new Map<string, number>();
  private readonly extraAllowedOrigins: Set<string>;
  private readonly ephemeralTempDirs: string[] = [];

  // Shared runtime state (kept on HubServer instance for direct introspection compatibility)
  private readonly uiClients: Set<WebSocket>;
  private readonly sessionLastCwd = new Map<string, string>();
  private readonly sessionBriefHashes = new Map<string, string>();
  private readonly sessionKnowledgeHashes = new Map<string, string>();
  private readonly injectedMemoryKeys = new Map<string, Map<string, string>>();
  private readonly pendingPitfallHints = new Map<string, string[]>();
  private readonly hintedPitfallKeysBySession = new Map<string, Set<string>>();
  private readonly toolCallCategoriesBySession = new Map<string, Map<string, ToolCategory>>();
  private readonly childReportFlushInFlight = new Set<string>();
  private readonly doctorSyncInFlight = new Set<string>();
  private readonly takeoverResumeInFlight = new Set<string>();
  private readonly decisionResumeInFlight = new Set<string>();
  private readonly interactiveProfileLocks = new Map<string, InteractiveProfileLock>();
  private readonly pausedLeases = new Map<string, PausedBrowserLeaseEntry>();
  private readonly ephemeralRunResolvers = new Map<string, EphemeralRunResolver>();
  public readonly mobileDeviceRouteTable = new MobileDeviceRouteTable();

  private readonly uiSockets: UiSocketHub;
  private readonly rawNodeBridge: NodeTransportBridge;
  private readonly nodeBridge: NodeTransportBridge;
  private readonly browserStream: BrowserStreamProxy;
  private readonly mobileStream: MobileStreamProxy;
  private readonly ptyProxy: PtyWsProxy;
  private readonly updater: UpdaterManifestService;
  private readonly webBundles: WebBundleRegistry;
  private readonly ctx: HubContext;

  private readonly unsubscribeBus: () => void;
  private readonly unsubscribeUiBridges: () => void;
  private readonly unsubscribeHookBus: () => void;
  private readonly unsubscribeSessionHooks: () => void;

  constructor(opts: HubServerOptions) {
    this.host = opts.host ?? "127.0.0.1";
    const rawPublicBase = opts.publicBaseUrl ?? process.env.NOUS_PUBLIC_BASE_URL;
    this.configuredPublicBaseUrl = rawPublicBase?.trim()
      ? rawPublicBase.trim().replace(/\/+$/, "")
      : undefined;
    this.requestedPort = opts.port ?? 0;

    const allowAutoEnroll = opts.allowAutoEnroll ?? true;
    const requireNodeEnrollToken = opts.requireNodeEnrollToken ?? !isLoopbackBindHost(this.host);
    this.staleInflightTurnTtlMs = opts.staleInflightTurnTtlMs ?? 5 * 60_000;
    const nodePingIntervalMs = opts.nodePingIntervalMs ?? 15_000;
    const nodeMaxMissedPongs = Math.max(1, opts.nodeMaxMissedPongs ?? 2);
    const nodeHeartbeatTimeoutMs = Math.max(100, opts.nodeHeartbeatTimeoutMs ?? 45_000);
    const uiPingIntervalMs = opts.uiPingIntervalMs ?? UI_WS_PING_INTERVAL_MS;
    this.artifactPruneIntervalMs =
      opts.artifactPruneIntervalMs ?? DEFAULT_ARTIFACT_PRUNE_INTERVAL_MS;
    this.browserLeaseSweepIntervalMs =
      opts.browserLeaseSweepIntervalMs ?? DEFAULT_BROWSER_LEASE_SWEEP_INTERVAL_MS;
    this.dbMaintenanceIntervalMs = opts.dbMaintenanceIntervalMs ?? 60 * 60_000;
    this.anomalyScanIntervalMs = opts.anomalyScanIntervalMs ?? 120_000;
    const browserLeaseIdleTtlMs = Math.max(
      1,
      opts.browserLeaseIdleTtlMs ?? DEFAULT_BROWSER_LEASE_IDLE_TTL_MS,
    );
    const interactiveProfileLockTtlMs = Math.max(
      1,
      opts.interactiveProfileLockTtlMs ?? DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
    );
    const legacyAllowDesktop =
      opts.allowInsecureDesktopCuaTransport ??
      parseEnvBoolean(process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT) ??
      false;
    const legacyAllowMobile =
      opts.allowInsecureMobileCuaTransport ??
      parseEnvBoolean(process.env.NOUS_ALLOW_INSECURE_MOBILE_CUA_TRANSPORT) ??
      false;
    const explicitAllowPublic =
      opts.allowPublicInsecureCuaTransport ??
      parseEnvBoolean(process.env.NOUS_ALLOW_PUBLIC_INSECURE_CUA_TRANSPORT) ??
      false;
    this.allowPublicInsecureCuaTransport =
      explicitAllowPublic || legacyAllowDesktop || legacyAllowMobile;
    this.allowInsecureDesktopCuaTransport = explicitAllowPublic || legacyAllowDesktop;
    this.allowInsecureMobileCuaTransport = explicitAllowPublic || legacyAllowMobile;
    this.visualGroundingConfig = resolveHubVisualGroundingConfig(opts.visualGrounding);
    this.visualGroundingDeps = {
      ...(opts.visualGroundingDeps ?? {}),
      ...(opts.visualGroundingCredentials ? { credentials: opts.visualGroundingCredentials } : {}),
    };
    this.defaultUseSandbox =
      opts.defaultUseSandbox ?? parseEnvBoolean(process.env.NOUS_DEFAULT_USE_SANDBOX) ?? false;

    const maxArtifactUploadBytes = Math.max(
      1,
      opts.maxArtifactUploadBytes ?? MAX_ARTIFACT_UPLOAD_BYTES,
    );
    const closureSynthesisTimeoutMs = Math.max(200, opts.closureSynthesisTimeoutMs ?? 25_000);
    const staticMcpServers = (opts.mcpServers ?? []).map((srv) => McpServerConfigSchema.parse(srv));
    const trustedKeys = new Map(Object.entries(opts.trustedNodeKeys ?? {}));
    this.channelRoutes = [...(opts.channelRoutes ?? [])];
    this.channelDefaultBots = new Map(Object.entries(opts.channelDefaultBots ?? {}));

    const webDistDir = opts.webDistDir ? resolve(opts.webDistDir) : undefined;
    const profileName = opts.profileName?.trim() || process.env.NOUS_PROFILE?.trim() || "default";
    const hubDisplayName = opts.hubDisplayName?.trim() || undefined;
    const approvalTimeoutMs = Math.max(1_000, opts.approvalTimeoutMs ?? 300_000);
    const envBoundaryRaw = process.env.NOUS_NETWORK_BOUNDARY?.trim();
    const defaultBoundary: NetworkBoundary =
      profileName.toLowerCase() === "work" ? "intranet_only" : "local_only";
    this.networkBoundary = opts.networkBoundary
      ? NetworkBoundarySchema.parse(opts.networkBoundary)
      : envBoundaryRaw && NetworkBoundarySchema.safeParse(envBoundaryRaw).success
        ? NetworkBoundarySchema.parse(envBoundaryRaw)
        : defaultBoundary;
    const parsedRelay = opts.relay ? HubRelayConfigSchema.parse(opts.relay) : undefined;
    this.cloudPortAllowed = isCloudPortAllowedForBoundary(profileName, this.networkBoundary, {
      allowManagedProfileRelay: parsedRelay?.allowManagedProfileRelay === true,
    });

    // Layer 2 Hard Isolation Boot Guard: `work` (without dual opt-in) / `intranet_only` MUST NEVER boot with relay enabled
    if (!this.cloudPortAllowed && parsedRelay?.enabled === true) {
      throw new GuardrailError(
        CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
        `${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: E2EE CloudPort relay is forbidden on profile "${profileName}" (networkBoundary="${this.networkBoundary}")`,
      );
    }

    const profileLogsDir = opts.profileLogsDir ? resolve(opts.profileLogsDir) : undefined;
    const hubVersion = opts.hubVersion?.trim() || HUB_VERSION;
    const lifecycleResumeDelayMs =
      opts.lifecycleResumeDelayMs !== undefined
        ? Math.max(0, Math.trunc(opts.lifecycleResumeDelayMs))
        : 6_000;

    this.webBundles = new WebBundleRegistry({ webDistDir, hubVersion });
    this.updater = new UpdaterManifestService({
      updateManifestUrl: opts.updateManifestUrl,
      updateDnsLookup: opts.updateDnsLookup,
      updateFetch: opts.updateFetch,
    });

    // Core SQLite database initialized before deriving hmacSecret so file-backed Hubs
    // persist a stable `hub_hmac_secret` across restarts (keeping active MCP tokens valid).
    this.coreDb = new CoreDatabase(opts.dbPath);

    let hmacSecret: string;
    if (opts.hmacSecret) {
      hmacSecret = opts.hmacSecret;
    } else if (opts.dbPath !== ":memory:") {
      const generated = randomUUID();
      this.coreDb.db
        .prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('hub_hmac_secret', ?)")
        .run(generated);
      const row = this.coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'hub_hmac_secret'")
        .get() as { value?: string } | undefined;
      hmacSecret = row?.value && row.value.trim().length > 0 ? row.value : generated;
    } else {
      hmacSecret = randomUUID();
    }

    let hubInstanceId: string;
    if (opts.dbPath !== ":memory:") {
      const generatedInstanceId = `hub_${randomBytes(8).toString("hex")}`;
      this.coreDb.db
        .prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('hub_instance_id', ?)")
        .run(generatedInstanceId);
      const row = this.coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'hub_instance_id'")
        .get() as { value?: string } | undefined;
      hubInstanceId =
        row?.value && row.value.trim().length > 0 ? row.value.trim() : generatedInstanceId;
    } else {
      hubInstanceId = `hub_${randomBytes(8).toString("hex")}`;
    }

    this.apiToken = opts.apiToken ?? process.env.NOUS_API_TOKEN ?? generateApiToken();
    this.cookieSecret = `${hmacSecret}:nous-session-cookie`;
    this.internalRelayDispatchSecret = randomBytes(32).toString("hex");
    const envAllowedOrigins = (process.env.NOUS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    this.extraAllowedOrigins = new Set(
      [...(opts.allowedOrigins ?? []), ...envAllowedOrigins]
        .map((o) => o.trim().replace(/\/$/, "").toLowerCase())
        .filter(Boolean),
    );
    if (this.configuredPublicBaseUrl) {
      try {
        this.extraAllowedOrigins.add(new URL(this.configuredPublicBaseUrl).origin.toLowerCase());
      } catch {
        // Ignore malformed URL here; validated elsewhere if configured via profile schema
      }
    }

    // Core engine singletons
    this.eventBus = new CoreEventBus();
    this.orchestrator = new CoreOrchestrator(this.coreDb, this.eventBus, {
      ...(opts.generateContinuityBrief
        ? { generateContinuityBrief: opts.generateContinuityBrief }
        : {}),
      ...(opts.continuityBriefTimeoutMs !== undefined
        ? { continuityBriefTimeoutMs: opts.continuityBriefTimeoutMs }
        : {}),
      redactSecrets,
    });
    const origRevokeClientDevice = this.orchestrator.revokeClientDevice.bind(this.orchestrator);
    this.orchestrator.revokeClientDevice = (deviceId, now) => {
      const revoked = origRevokeClientDevice(deviceId, now);
      this.deviceLastSeenTouchAt.delete(deviceId);
      if (revoked) {
        this.deviceLastSeenTouchAt.delete(revoked.deviceId);
      }
      return revoked;
    };
    this.outbox = new OutboxWorker(this.orchestrator, {
      pollIntervalMs: opts.outboxPollMs ?? 300,
      baseRetryDelayMs: opts.outboxBaseRetryDelayMs ?? 500,
      onCheckpointUnlocked: (sessionId) => {
        if (!this.ctx.services.decisions.handleSessionBecameIdleForTakeovers(sessionId)) {
          void this.ctx.services.delegation.flushQueuedChildReportsIfIdle(sessionId);
        }
      },
    });

    const resolvedArtifactDir =
      opts.artifactDir ??
      (opts.dbPath === ":memory:"
        ? join(tmpdir(), `nous-artifacts-${randomUUID().slice(0, 8)}`)
        : `${opts.dbPath}.artifacts`);
    if (!opts.artifactDir && opts.dbPath === ":memory:") {
      this.ephemeralTempDirs.push(resolvedArtifactDir);
    }
    this.artifacts = new ArtifactStore(this.coreDb, resolvedArtifactDir, hmacSecret);

    const resolvedKnowledgeDir =
      opts.knowledgeDir ??
      (opts.dbPath === ":memory:"
        ? join(tmpdir(), `nous-knowledge-${randomUUID().slice(0, 8)}`)
        : `${opts.dbPath}.knowledge`);
    if (!opts.knowledgeDir && opts.dbPath === ":memory:") {
      this.ephemeralTempDirs.push(resolvedKnowledgeDir);
    }

    const resolvedPluginsDir =
      opts.pluginsDir ??
      (opts.dbPath === ":memory:"
        ? join(tmpdir(), `nous-plugins-${randomUUID().slice(0, 8)}`)
        : `${opts.dbPath}.plugins`);
    if (!opts.pluginsDir && opts.dbPath === ":memory:") {
      this.ephemeralTempDirs.push(resolvedPluginsDir);
    }
    this.knowledge = new KnowledgeRegistry(resolvedKnowledgeDir, {
      externalSkillDirs: opts.externalSkillDirs,
      ...(opts.includeDefaultExternalSkills !== undefined
        ? { includeDefaultExternalSkills: opts.includeDefaultExternalSkills }
        : {}),
      ...(opts.memoryQuotas ? { memoryQuotas: opts.memoryQuotas } : {}),
      ...(opts.memoryEnabled !== undefined ? { memoryEnabled: opts.memoryEnabled } : {}),
    });

    this.hooks = new HubHookRegistry(this.orchestrator, {
      webhookFetch: opts.hookWebhookFetch,
      networkBoundary: this.networkBoundary,
    });

    let hubRelayIdentity: IdentityKeyPair | undefined;
    const defaultRelayIdentityKeyPath = parsedRelay?.hubIdentityKeyPath
      ? resolve(parsedRelay.hubIdentityKeyPath)
      : opts.keysDir
        ? join(resolve(opts.keysDir), "hub-relay-ed25519.pem")
        : opts.dbPath === ":memory:"
          ? undefined
          : `${opts.dbPath}.relay-ed25519.pem`;

    if (!this.cloudPortAllowed) {
      // Layer 2 Hard Isolation: unconditionally bind NullCloudPort on `work` / `intranet_only`
      this.cloudPort = new NullCloudPort({
        allowed: false,
        reason: CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
      });
    } else if (parsedRelay?.enabled === true && parsedRelay.relayUrl) {
      const identity = defaultRelayIdentityKeyPath
        ? loadOrCreateIdentityKeyPair(defaultRelayIdentityKeyPath)
        : generateIdentityKeyPair();
      hubRelayIdentity = identity;
      this.cloudPort = new E2eeRelayCloudPort({
        relayUrl: parsedRelay.relayUrl,
        allowLocalInsecureWs: parsedRelay.allowLocalInsecureWs,
        proxyUrl: parsedRelay.proxyUrl,
        reconnectIntervalMs: parsedRelay.reconnectIntervalMs,
        ...(parsedRelay.keepaliveIntervalMs !== undefined
          ? { keepaliveIntervalMs: parsedRelay.keepaliveIntervalMs }
          : {}),
        roomId: parsedRelay.roomId,
        identity,
        resolvePeer: (idOrFp) =>
          this.orchestrator.getRelayPeer(idOrFp) ??
          this.orchestrator.getRelayPeerByFingerprint(idOrFp),
        listPeers: () => this.orchestrator.listRelayPeers(),
        hasActivePairingTickets: () => this.cloudPortAllowed && this.hasActivePairingTicketsFn(),
        onPeerSeen: (peerId, now) => {
          this.orchestrator.touchRelayPeerLastSeen(peerId, now);
        },
      });
    } else {
      this.cloudPort = new NullCloudPort({
        allowed: true,
        getPeerCounts: () => {
          const peers = this.orchestrator.listRelayPeers();
          return {
            activePeerCount: peers.filter((p) => p.status === "active").length,
            totalPeerCount: peers.length,
          };
        },
      });
    }

    const sanitizedToolOrchestrator = new Proxy(this.orchestrator, {
      get: (target, prop, receiver) => {
        if (prop === "recordApprovalRequest") {
          return (req: ApprovalRequest) =>
            target.recordApprovalRequest(sanitizeApprovalRequestForPersistence(req));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    this.tools = new ControlledToolGateway(
      sanitizedToolOrchestrator,
      this.eventBus,
      hmacSecret,
      approvalTimeoutMs,
      this.hooks,
    );

    this.runtimeDefaultBotId = opts.defaultBotId?.trim() || undefined;
    this.channels = new ChannelGateway(
      createChannelGatewayHost({
        getCtx: () => this.ctx,
        getChannelRoutes: () => this.channelRoutes,
        channelDefaultBots: this.channelDefaultBots,
      }),
      {
        nonOwnerMode: opts.nonOwnerMode ?? "ignore",
        defaultBotId: this.runtimeDefaultBotId ?? null,
      },
    );

    this.cron = new HubCronScheduler(
      {
        listJobs: () => this.orchestrator.listCronJobs(),
        markJobRan: (id, now) => this.orchestrator.markCronJobRan(id, now),
        shouldDeferOneShotJob: (job, now) =>
          this.ctx.services.outboxAndEvents.shouldDeferOneShotWakeup(job, now),
        claimOneShotJob: (id, now) => this.orchestrator.claimOneShotCronJob(id, now),
        deferOneShotJob: (job, nextRunAt) => {
          this.orchestrator.restoreClaimedOneShotWakeup(job, nextRunAt);
        },
        onTrigger: async (job, now) => {
          return await this.ctx.services.outboxAndEvents.executeCronJob(job, now);
        },
      },
      opts.cronTickMs ?? 10_000,
    );

    // WebSocket transport layer
    this.uiSockets = new UiSocketHub({
      uiPingIntervalMs,
      getLatestSyncSeq: () => this.orchestrator.getSyncWatermarks().latestSyncSeq,
    });
    this.uiClients = this.uiSockets.clients;
    const broadcastUi = (payload: { scope: string; event: unknown }) =>
      this.uiSockets.broadcastUi(payload);

    const services = {} as HubServices;

    this.rawNodeBridge = new NodeWsBridge({
      coreDb: this.coreDb,
      orchestrator: this.orchestrator,
      outbox: this.outbox,
      apiToken: this.apiToken,
      trustedKeys,
      allowAutoEnroll,
      requireNodeEnrollToken,
      allowPublicInsecureCuaTransport: this.allowPublicInsecureCuaTransport,
      allowInsecureDesktopCuaTransport: this.allowInsecureDesktopCuaTransport,
      allowInsecureMobileCuaTransport: this.allowInsecureMobileCuaTransport,
      nodePingIntervalMs,
      nodeMaxMissedPongs,
      nodeHeartbeatTimeoutMs,
      ephemeralRunResolvers: this.ephemeralRunResolvers,
      callbacks: {
        broadcastNodeStatus: (nodeId, status, extra) =>
          broadcastNodeStatus(broadcastUi, nodeId, status, extra),
        applyNodeCapabilitiesUpdate: (nodeId, capabilities, timestamp) => {
          services.browser.applyNodeCapabilitiesUpdate(nodeId, capabilities, timestamp);
        },
        enrichIncomingTurnEvent: (sessionId, event) =>
          services.turnLifecycle.enrichIncomingTurnEvent(sessionId, event),
        handleIncomingTurnEvent: (params) =>
          services.failover.handleIncomingTurnEvent(params),
        onSessionNativeMeta: (nodeId, push) =>
          services.nativeCapabilities.recordSnapshot({
            nodeId,
            sessionId: push.sessionId,
            nativeSessionRef: push.nativeSessionRef,
            snapshot: push.snapshot,
          }),
        sanitizeApprovalRequestForPersistence,
        reconcileNodeBrowserLeases: (nodeId, leases) =>
          services.browser.reconcileNodeBrowserLeases(nodeId, leases),
        onBrowserStreamFrame: (nodeId, frame) => this.browserStream.handleStreamFrame(nodeId, frame),
        onBrowserStreamEvent: (nodeId, event) => this.browserStream.handleStreamEvent(nodeId, event),
        onBrowserStreamClosed: (nodeId, params) =>
          this.browserStream.handleStreamClosed(nodeId, params),
        closeBrowserViewersForNode: (nodeId, reason) =>
          this.browserStream.closeBrowserViewersForNode(nodeId, reason),
        onMobileStreamFrame: (nodeId, frame) =>
          this.mobileStream.handleStreamFrame(nodeId, frame),
        onMobileStreamClosed: (nodeId, evt) =>
          this.mobileStream.handleStreamClosed(nodeId, evt),
        closeMobileViewersForNode: (nodeId, reason) =>
          this.mobileStream.closeMobileViewersForNode(nodeId, reason),
        onNodeConnected: (nodeId) => {
          this.mobileDeviceRouteTable.invalidateNode(nodeId);
          services.cliQuota?.prewarmNode(nodeId);
        },
        onNodeDisconnected: (nodeId, reason) => {
          this.ptyProxy.closeForNode(nodeId, reason);
          this.mobileDeviceRouteTable.invalidateNode(nodeId);
          services.browser.stopAutoClearPollersForNode(nodeId);
        },
        onPtyOutput: (nodeId, name, data) => this.ptyProxy.deliverOutput(nodeId, name, data),
        onPtyExit: (nodeId, name, exitCode) => this.ptyProxy.deliverExit(nodeId, name, exitCode),
        wakeAffectedBatchParents: (affected) => services.delegation.wakeAffectedBatchParents(affected),
        getLivePartialTextForReconcile: ({ sessionId, runId, generation }) => {
          const snap = services.outboxAndEvents.getLiveTextSnapshot(sessionId);
          if (!snap) return null;
          if (snap.generation !== generation) return null;
          if (snap.runId && snap.runId !== runId) return null;
          return snap.text;
        },
        onNodeReconciledRuns: (nodeId, retiredRuns) => {
          const retiredBySession = new Map<string, (typeof retiredRuns)[number]>();
          for (const run of retiredRuns) {
            const prev = retiredBySession.get(run.sessionId);
            if (!prev || run.generation >= prev.generation) {
              retiredBySession.set(run.sessionId, run);
            }
          }
          const candidateSessionIds = new Set<string>(retiredBySession.keys());
          for (const sid of this.orchestrator.listSessionsWithPendingSteerRecoveries()) {
            const s = this.orchestrator.getSession(sid);
            if (s && s.nodeId === nodeId) {
              candidateSessionIds.add(sid);
            }
          }
          for (const sid of candidateSessionIds) {
            const retired = retiredBySession.get(sid);
            const hasPendingSteers =
              this.orchestrator.listPendingSteerRecoveries(sid).length > 0;
            if (hasPendingSteers) {
              void services.outboxAndEvents
                .drainPendingSteerRecoveriesIfIdle(sid)
                .then((dispatched) => {
                  if (!dispatched && retired) {
                    services.federation.enqueueTerminalCallbackForReconciledRun(retired);
                  }
                })
                .catch(() => {
                  if (retired) {
                    services.federation.enqueueTerminalCallbackForReconciledRun(retired);
                  }
                });
            } else if (retired) {
              services.federation.enqueueTerminalCallbackForReconciledRun(retired);
            }
          }
        },
      },
    });

    // Delegate bridge calls through HubServer public methods so external spies/stubs on HubServer stay honored
    this.nodeBridge = {
      isNodeConnected: (nodeId) => this.isNodeConnected(nodeId),
      hasControlRouteForNode: (nodeId) =>
        this.rawNodeBridge.hasControlRouteForNode?.(nodeId) ?? this.isNodeConnected(nodeId),
      getNodeConnectionGeneration: (nodeId) =>
        this.rawNodeBridge.getNodeConnectionGeneration?.(nodeId),
      listConnectedNodeIds: () => this.rawNodeBridge.listConnectedNodeIds(),
      getNodeHandoverStatus: (nodeId) => this.getNodeHandoverStatus(nodeId),
      initiateHandoverDrain: (nodeId, drainParams) =>
        this.initiateHandoverDrain(nodeId, drainParams),
      callNodeRpc: <T = unknown>(
        nodeId: string,
        method: string,
        params: unknown,
        rpcOpts?: { priority?: WirePriority; timeoutMs?: number },
      ) => this.callNodeRpc<T>(nodeId, method, params, rpcOpts),
      sendNodeNotification: (nodeId, method, params, priority) =>
        this.sendNodeNotification(nodeId, method, params, priority),
      assertDesktopCuaTransportAllowed: (nodeId) =>
        this.rawNodeBridge.assertDesktopCuaTransportAllowed(nodeId),
      callDesktopCuaRpc: <T = unknown>(
        nodeId: string,
        method: DesktopCuaRpcMethod,
        params: unknown,
        rpcOpts?: { priority?: WirePriority; timeoutMs?: number },
      ) => {
        if (method !== "computer.capabilities") {
          this.rawNodeBridge.assertDesktopCuaTransportAllowed(nodeId);
        }
        return this.callNodeRpc<T>(nodeId, method, params, rpcOpts);
      },
      assertMobileCuaTransportAllowed: (nodeId) =>
        this.rawNodeBridge.assertMobileCuaTransportAllowed(nodeId),
      callMobileCuaRpc: <T = unknown>(
        nodeId: string,
        method: MobileCuaRpcMethod,
        params: unknown,
        rpcOpts?: { priority?: WirePriority; timeoutMs?: number },
      ) => {
        if (method !== "mobile.capabilities") {
          this.rawNodeBridge.assertMobileCuaTransportAllowed(nodeId);
        }
        return this.callNodeRpc<T>(nodeId, method, params, rpcOpts);
      },
      issueNodeEnrollToken: (enrollOpts) => this.issueNodeEnrollToken(enrollOpts),
      handleNodeSocket: (ws, upgradeAuthHeader, transportInfo) =>
        this.rawNodeBridge.handleNodeSocket(ws, upgradeAuthHeader, transportInfo),
      startHealthMonitor: () => this.rawNodeBridge.startHealthMonitor(),
      stopHealthMonitor: () => this.rawNodeBridge.stopHealthMonitor(),
      closeAll: () => this.rawNodeBridge.closeAll(),
    };

    this.browserStream = new BrowserStreamProxy({
      orchestrator: this.orchestrator,
      nodeBridge: this.nodeBridge,
      pausedLeases: this.pausedLeases,
      locks: {
        getActiveInteractiveProfileLock: (nodeId, profileId, now) =>
          services.browser.getActiveInteractiveProfileLock(nodeId, profileId, now),
        acquireInteractiveProfileLock: (params) =>
          services.browser.acquireInteractiveProfileLock(params),
        releaseInteractiveProfileLockByViewer: (viewerId, nodeId, profileId) =>
          services.browser.releaseInteractiveProfileLockByViewer(viewerId, nodeId, profileId),
        clearInteractiveProfileLocksForNode: (nodeId) =>
          services.browser.clearInteractiveProfileLocksForNode(nodeId),
        isInteractiveLockedByOther: (nodeId, profileId, viewerId) =>
          services.browser.isInteractiveLockedByOther(nodeId, profileId, viewerId),
        countFrozenSiblingBots: (nodeId, profileId) =>
          services.browser.countFrozenSiblingBots(nodeId, profileId),
      },
    });

    this.mobileStream = new MobileStreamProxy({
      nodeBridge: this.nodeBridge,
    });

    this.ptyProxy = new PtyWsProxy(this.nodeBridge);

    // Shared HubContext passed to services, routes, and MCP registrars
    const self = this;
    this.ctx = {
      coreDb: this.coreDb,
      eventBus: this.eventBus,
      orchestrator: this.orchestrator,
      outbox: this.outbox,
      artifacts: this.artifacts,
      knowledge: this.knowledge,
      channels: this.channels,
      tools: this.tools,
      hooks: this.hooks,
      cloudPort: this.cloudPort,
      cron: this.cron,
      browserLeases: this.browserLeases,
      webBundles: this.webBundles,
      updater: this.updater,
      nodeBridge: this.nodeBridge,
      uiSockets: this.uiSockets,
      browserStream: this.browserStream,
      mobileStream: this.mobileStream,
      ptyProxy: this.ptyProxy,
      apiToken: this.apiToken,
      cookieSecret: this.cookieSecret,
      host: this.host,
      configuredPublicBaseUrl: this.configuredPublicBaseUrl,
      webDistDir,
      profileName,
      hubDisplayName,
      hubInstanceId,
      approvalTimeoutMs,
      networkBoundary: this.networkBoundary,
      cloudPortAllowed: this.cloudPortAllowed,
      profileLogsDir,
      hubVersion,
      get defaultBotId() {
        return self.runtimeDefaultBotId;
      },
      setDefaultBotId: (botId) => {
        this.runtimeDefaultBotId = botId && botId.trim().length > 0 ? botId.trim() : undefined;
        this.channels.setDefaultBotId(this.runtimeDefaultBotId ?? null);
      },
      defaultCwd: opts.defaultCwd,
      defaultUseSandbox: this.defaultUseSandbox,
      hasContinuityBriefGenerator: typeof opts.generateContinuityBrief === "function",
      maxArtifactUploadBytes,
      closureSynthesisTimeoutMs,
      interactiveProfileLockTtlMs,
      browserLeaseIdleTtlMs,
      lifecycleResumeDelayMs,
      deltaCoalesceWindowMs: Math.max(
        0,
        Math.trunc(opts.deltaCoalesceWindowMs ?? DEFAULT_DELTA_COALESCE_WINDOW_MS),
      ),
      allowPublicInsecureCuaTransport: this.allowPublicInsecureCuaTransport,
      allowInsecureDesktopCuaTransport: this.allowInsecureDesktopCuaTransport,
      allowInsecureMobileCuaTransport: this.allowInsecureMobileCuaTransport,
      visualGroundingConfig: this.visualGroundingConfig,
      visualGroundingDeps: this.visualGroundingDeps,
      staticMcpServers,
      lifecycleLauncher: opts.lifecycleLauncher,
      generateWorkstreamClosureSummary: opts.generateWorkstreamClosureSummary,
      getBoundPort: () => this.boundPort,
      getStartedAt: () => this.startedAt,
      isServerRunning: () => Boolean(this.server),
      getBaseUrl: () => this.baseUrl,
      getWsNodeUrl: () => this.wsNodeUrl,
      getLocalHealthBaseUrl: () => {
        const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
        return `http://${dialHost}:${this.boundPort}`;
      },
      resolveRequestBaseUrl: (headers) => this.resolveRequestBaseUrl(headers),
      isOriginAllowed: (origin, requestHost, requestScheme) =>
        this.isOriginAllowed(origin, requestHost, requestScheme),
      isControlRequestAuthorized: (headers, queryToken) =>
        this.isControlRequestAuthorized(headers, queryToken),
      resolveControlAuth: (headers, queryToken) =>
        this.resolveControlAuth(headers, queryToken),
      setActivePairingTicketsChecker: (checker) => {
        this.hasActivePairingTicketsFn = checker;
      },
      hasActivePairingTickets: () => this.cloudPortAllowed && this.hasActivePairingTicketsFn(),
      resolveTrustedRelayPairingFingerprint: (headers) => {
        const secret = headers.internalRelaySecret?.trim();
        const fp = headers.internalRelayPairingFingerprint?.trim().toLowerCase();
        if (
          !secret ||
          !fp ||
          !/^[a-f0-9]{64}$/.test(fp) ||
          !timingSafeTokenEqual(secret, this.internalRelayDispatchSecret)
        ) {
          return null;
        }
        return fp;
      },
      isTrustedRelayRequest: (headers) => {
        const secret = headers.internalRelaySecret?.trim();
        const peerId = headers.internalRelayPeerId?.trim();
        if (!secret || !peerId) return false;
        return timingSafeTokenEqual(secret, this.internalRelayDispatchSecret);
      },
      ...(opts.relayMediaStreamChunkBytes !== undefined
        ? { relayMediaStreamChunkBytes: opts.relayMediaStreamChunkBytes }
        : {}),
      ...(opts.directMediaStreamChunkBytes !== undefined
        ? { directMediaStreamChunkBytes: opts.directMediaStreamChunkBytes }
        : {}),
      broadcastUi,
      broadcastWorkstreamUpdate: (workstreamId, action, extra) =>
        broadcastWorkstreamUpdate(broadcastUi, workstreamId, action, extra),
      broadcastNodeStatus: (nodeId, status, extra) =>
        broadcastNodeStatus(broadcastUi, nodeId, status, extra),
      sessionLastCwd: this.sessionLastCwd,
      sessionBriefHashes: this.sessionBriefHashes,
      sessionKnowledgeHashes: this.sessionKnowledgeHashes,
      injectedMemoryKeys: this.injectedMemoryKeys,
      pendingPitfallHints: this.pendingPitfallHints,
      hintedPitfallKeysBySession: this.hintedPitfallKeysBySession,
      toolCallCategoriesBySession: this.toolCallCategoriesBySession,
      childReportFlushInFlight: this.childReportFlushInFlight,
      doctorSyncInFlight: this.doctorSyncInFlight,
      takeoverResumeInFlight: this.takeoverResumeInFlight,
      decisionResumeInFlight: this.decisionResumeInFlight,
      interactiveProfileLocks: this.interactiveProfileLocks,
      pausedLeases: this.pausedLeases,
      ephemeralRunResolvers: this.ephemeralRunResolvers,
      mobileDeviceRouteTable: this.mobileDeviceRouteTable,
      services,
    };

    // Instantiate domain services
    const rawTurnLifecycle = new TurnLifecycleService(this.ctx);
    services.turnLifecycle = {
      buildSessionMcpConfig: (sid) => rawTurnLifecycle.buildSessionMcpConfig(sid),
      enrichRolloverEventPayload: (sid, p) => rawTurnLifecycle.enrichRolloverEventPayload(sid, p),
      redactBriefText: (t) => rawTurnLifecycle.redactBriefText(t),
      redactSessionContinuityBrief: (s) => rawTurnLifecycle.redactSessionContinuityBrief(s),
      redactRolloverChainContinuityBriefs: (c) =>
        rawTurnLifecycle.redactRolloverChainContinuityBriefs(c),
      redactTaskTraceContinuityBriefs: (t) => rawTurnLifecycle.redactTaskTraceContinuityBriefs(t),
      mergeLiveSessionUsage: (s) => rawTurnLifecycle.mergeLiveSessionUsage(s),
      redactToolOutputString: (r) => rawTurnLifecycle.redactToolOutputString(r),
      enrichIncomingTurnEvent: (sid, e) => rawTurnLifecycle.enrichIncomingTurnEvent(sid, e),
      projectExternalCollabRoomEvent: (sid, e) =>
        rawTurnLifecycle.projectExternalCollabRoomEvent(sid, e),
      computeWorkstreamBriefRefresh: (s, u, o) =>
        rawTurnLifecycle.computeWorkstreamBriefRefresh(s, u, o),
      computeKnowledgeContextRefresh: (s, k, u, o) =>
        rawTurnLifecycle.computeKnowledgeContextRefresh(s, k, u, o),
      getBotSoftRolloverSteps: (botId) => rawTurnLifecycle.getBotSoftRolloverSteps(botId),
      setBotSoftRolloverSteps: (botId, steps) =>
        rawTurnLifecycle.setBotSoftRolloverSteps(botId, steps),
      assessEffectiveRollover: (sid) => rawTurnLifecycle.assessEffectiveRollover(sid),
      submitTurnWithBriefRefresh: (params) => rawTurnLifecycle.submitTurnWithBriefRefresh(params),
      submitTurnWithBriefRefreshAsync: async (params) => {
        const sess = this.orchestrator.getSession(params.sessionId);
        const sessionPerm = sess
          ? this.orchestrator.getSessionEffectivePermission(sess.id)
          : undefined;
        const guardResult = await this.hooks.evaluateGuard("before_turn", {
          sessionId: params.sessionId,
          botId: sess?.botId,
          userPrompt: params.userPrompt,
          currentLevel: params.permissionLevel ?? sessionPerm,
          sessionPermission: sessionPerm,
        });
        if (guardResult.decision === "deny") {
          throw new GuardrailError(
            "HOOK_DENIED",
            guardResult.reason ??
              `Turn blocked by guard hook "${guardResult.hookId ?? "unknown"}"`,
          );
        }
        // Monotonic security narrowing: `escalate_l2` tightens ACP policy to `strict_ask`
        const nextParams =
          guardResult.decision === "escalate_l2"
            ? { ...params, acpPermissionPolicy: "strict_ask" as const }
            : params;
        return rawTurnLifecycle.submitTurnWithBriefRefreshAsync(nextParams);
      },
      resolveTurnArtifacts: (a, b, o) => rawTurnLifecycle.resolveTurnArtifacts(a, b, o),
      cleanupDeletedSessionMemory: (sid) => rawTurnLifecycle.cleanupDeletedSessionMemory(sid),
      buildProviderModelCatalog: () => rawTurnLifecycle.buildProviderModelCatalog(),
      clampEffortForModel: (p) => rawTurnLifecycle.clampEffortForModel(p),
    };
    services.failover = new HubFailoverService(this.ctx);
    services.delegation = new DelegationService(this.ctx);
    services.federation = new FederationService(this.ctx, {
      peers: opts.federationPeers,
      peerCredentials: opts.federationPeerCredentials,
      fetchImpl: opts.federationFetch,
      progressCallbackIntervalMs: opts.federationProgressCallbackIntervalMs,
      livenessIntervalMs: opts.federationLivenessIntervalMs,
      staleThresholdMs: opts.federationStaleThresholdMs,
      relayPollIntervalMs: opts.federationRelayPollIntervalMs,
      relayIdentity: hubRelayIdentity,
      defaultRelayIdentityKeyPath,
    });
    services.workstream = new WorkstreamService(this.ctx);
    services.browser = new BrowserService(this.ctx, {
      ...(opts.browserTakeoverAutoClearPollIntervalMs !== undefined
        ? { autoClearPollIntervalMs: opts.browserTakeoverAutoClearPollIntervalMs }
        : {}),
      ...(opts.browserTakeoverAutoClearMaxTtlMs !== undefined
        ? { autoClearMaxTtlMs: opts.browserTakeoverAutoClearMaxTtlMs }
        : {}),
    });
    services.decisions = new DecisionService(this.ctx);
    services.knowledge = new KnowledgeService(this.ctx);
    services.memory = new MemoryService(this.ctx);
    services.stateBoards = new StateBoardService(this.ctx);
    services.knowledgeIndex = new KnowledgeIndexService(this.ctx, {
      searchConfig: opts.knowledgeSearch,
      fetchImpl: opts.knowledgeEmbeddingFetch,
      credentials: opts.knowledgeEmbeddingCredentials ?? opts.federationPeerCredentials,
    });
    services.globalSearchCache = new GlobalSearchCorpusCache(this.ctx, {
      ttlMs: opts.globalSearchCacheTtlMs,
      now: opts.globalSearchCacheNow,
    });
    services.contextCompiler = new ContextCompilerService(this.ctx);
    services.memoryConsolidator = new MemoryConsolidatorService(this.ctx, {
      config: opts.memoryConsolidator,
      gcTickMs: opts.memoryGcTickMs,
    });
    services.sleepReflection = new SleepReflectionService(this.ctx, {
      config: opts.knowledgeReflection,
      tickMs: opts.knowledgeReflectionTickMs,
      synthesizeCandidate: opts.knowledgeReflectionSynthesizer,
    });
    services.lifecycle = new LifecycleService(this.ctx);
    services.outboxAndEvents = new OutboxAndEventsService(this.ctx, {
      ...(opts.channelStreamingInitialDelayMs !== undefined
        ? { channelStreamingInitialDelayMs: opts.channelStreamingInitialDelayMs }
        : {}),
      ...(opts.channelStreamingThrottleMs !== undefined
        ? { channelStreamingThrottleMs: opts.channelStreamingThrottleMs }
        : {}),
    });
    services.sessionFork = new SessionForkService(this.ctx);
    services.race = new RaceService(this.ctx);
    services.collabRooms = new CollabRoomService(this.ctx, {
      ...(opts.collabRoomWatchdogIntervalMs !== undefined
        ? { watchdogIntervalMs: opts.collabRoomWatchdogIntervalMs }
        : {}),
    });
    const resolvedApnsProvider: ApnsPushProvider | undefined =
      opts.apnsProvider ??
      (opts.apnsConfig
        ? new NodeHttp2ApnsProvider(opts.apnsConfig)
        : (() => {
            const envApns = resolveApnsProviderConfigFromEnv();
            return envApns ? new NodeHttp2ApnsProvider(envApns) : undefined;
          })());
    services.mobilePush = new MobilePushService(this.ctx, {
      fetchImpl: opts.pushFetch,
      apnsProvider: resolvedApnsProvider,
      proxyUrl: parsedRelay?.proxyUrl,
      now: opts.pushNow,
    });
    services.relayTunnel = new RelayTunnelService(
      this.ctx,
      () => this.app,
      this.internalRelayDispatchSecret,
      opts.relayTunnelOptions,
    );
    services.cliQuota = new HubCliQuotaService(this.ctx, {
      fetchImpl: opts.cliQuotaFetch,
      now: opts.cliQuotaNow,
      jitter: opts.cliQuotaJitter,
      initialPolicy: opts.providerQuotaPolicy,
      backgroundRefreshIntervalMs: opts.quotaBackgroundRefreshIntervalMs,
      allowedTokenDirs: opts.customQuotaAllowedTokenDirs,
      hubInternalPaths: [
        ...(opts.dbPath && opts.dbPath !== ":memory:" ? [resolve(opts.dbPath)] : []),
        resolve(resolvedArtifactDir),
        resolve(resolvedKnowledgeDir),
        ...(opts.keysDir ? [resolve(opts.keysDir)] : []),
      ],
    });
    services.nativeCapabilities = new HubNativeCapabilitiesService(this.ctx);
    services.recipeRunner = new RecipeRunnerService(this.ctx);
    services.plugins = new PluginService(this.ctx, {
      pluginsDir: resolvedPluginsDir,
      fetchImpl: opts.pluginFetch,
      dnsLookup: opts.pluginDnsLookup,
      now: opts.pluginNow,
      schedulerTickMs: opts.pluginSchedulerTickMs,
      enableWatcher: opts.pluginEnableWatcher,
      watcherDebounceMs: opts.pluginWatcherDebounceMs,
      credentials: opts.pluginCredentials,
      allowedTokenDirs: opts.pluginAllowedTokenDirs,
      hubInternalPaths: [
        ...(opts.dbPath && opts.dbPath !== ":memory:" ? [resolve(opts.dbPath)] : []),
        resolve(resolvedArtifactDir),
        resolve(resolvedKnowledgeDir),
        ...(opts.keysDir ? [resolve(opts.keysDir)] : []),
      ],
    });

    this.hooks.setRecipeTriggerHandler(({ hookId, recipeConfig }) =>
      services.recipeRunner.startRecipeRun({
        slug: recipeConfig.recipeSlug,
        inputs: recipeConfig.inputs,
        origin: "hook_recipe",
        triggerHookId: hookId,
      }),
    );

    // Register all 49 built-in MCP tools, outbox handlers, and event bridges
    registerAllBuiltinMcpTools(this.ctx);
    services.outboxAndEvents.registerOutboxHandlers();
    this.unsubscribeBus = services.outboxAndEvents.wireDurableEventListeners();
    this.unsubscribeUiBridges = wireUiEventBridges(this.ctx);
    services.recipeRunner.start();
    services.mobilePush.start();
    services.relayTunnel.start();

    this.unsubscribeSessionHooks = this.orchestrator.onSessionLifecycle((evt) => {
      if (evt.kind === "session_closed") {
        this.cleanupClosedSessionMemory(evt.sessionId);
      }
      this.hooks.dispatchObserver(evt.kind, {
        sessionId: evt.sessionId,
        botId: evt.botId || undefined,
        payload: { reason: evt.reason ?? null, timestamp: evt.timestamp },
      });
    });

    this.unsubscribeHookBus = this.eventBus.onDurable((evt) => {
      const sess = this.orchestrator.getSession(evt.sessionId);
      if (evt.kind === "assistant_final" || evt.kind === "error" || evt.kind === "cancelled") {
        this.hooks.dispatchObserver("after_turn", {
          sessionId: evt.sessionId,
          botId: sess?.botId,
          payload: {
            kind: evt.kind,
            turnIndex: evt.turnIndex,
            generation: evt.generation,
          },
        });
      } else if (evt.kind === "approval_req") {
        const req = evt.payload as ApprovalRequest | undefined;
        this.hooks.dispatchObserver("approval_requested", {
          sessionId: evt.sessionId,
          botId: sess?.botId,
          toolName: req?.toolName,
          payload: {
            approvalId: req?.approvalId,
            level: req?.level,
            source: req?.source,
          },
        });
      } else if (evt.kind === "approval_res") {
        const res = evt.payload as
          | { approvalId?: string; decision?: string; resolvedBy?: string }
          | undefined;
        this.hooks.dispatchObserver("approval_decided", {
          sessionId: evt.sessionId,
          botId: sess?.botId,
          payload: {
            approvalId: res?.approvalId,
            decision: res?.decision,
            resolvedBy: res?.resolvedBy,
          },
        });
      } else if (evt.kind === "budget_threshold_reached") {
        const bp =
          evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
            ? (evt.payload as Record<string, unknown>)
            : {};
        this.hooks.dispatchObserver("budget_threshold_reached", {
          sessionId: evt.sessionId,
          botId: sess?.botId ?? (typeof bp.botId === "string" ? bp.botId : undefined),
          payload: bp,
        });
      }
    });

    this.app = buildHubHttpApp(this.ctx);
  }

  // ---------- Public URL, Runtime & Auth Getters / Helpers ----------

  public get port(): number {
    return this.boundPort;
  }

  /**
   * Reachable HTTP base URL advertised to remote nodes, MCP endpoints, and Artifact downloads.
   * Never emits wildcard `0.0.0.0` / `::` (uses explicit `publicBaseUrl`, falling back to `127.0.0.1`).
   */
  public get baseUrl(): string {
    if (this.configuredPublicBaseUrl) {
      return this.configuredPublicBaseUrl;
    }
    const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
    return `http://${dialHost}:${this.boundPort}`;
  }

  /** Reachable WebSocket `/ws/node` URL derived from `baseUrl` (never wildcard `0.0.0.0`). */
  public get wsNodeUrl(): string {
    const wsBase = this.baseUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    return `${wsBase}/ws/node`;
  }

  /** Loopback-normalized local WS URL for co-located `all-in-one` NodeAgent dialing. */
  public get localWsNodeUrl(): string {
    const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
    return `ws://${dialHost}:${this.boundPort}/ws/node`;
  }

  /** Effective default OS sandbox setting for ACP turns (`false` unless explicitly enabled). */
  public get defaultUseSandboxEnabled(): boolean {
    return this.defaultUseSandbox;
  }

  /** Whether plaintext ws:// CUA RPCs over public non-private IPs are explicitly permitted (`false` by default). */
  public get allowPublicInsecureCuaTransportEnabled(): boolean {
    return this.allowPublicInsecureCuaTransport;
  }

  /** @deprecated Alias for `allowPublicInsecureCuaTransportEnabled` (Desktop CUA). */
  public get allowInsecureDesktopCuaTransportEnabled(): boolean {
    return this.allowInsecureDesktopCuaTransport;
  }

  /** @deprecated Alias for `allowPublicInsecureCuaTransportEnabled` (Mobile CUA). */
  public get allowInsecureMobileCuaTransportEnabled(): boolean {
    return this.allowInsecureMobileCuaTransport;
  }

  public get plugins(): PluginService {
    return this.ctx.services.plugins;
  }

  public resolveRequestBaseUrl(headers?: {
    host?: string;
    xForwardedProto?: string;
  }): string {
    if (this.configuredPublicBaseUrl) {
      return this.configuredPublicBaseUrl;
    }
    if (isWildcardBindHost(this.host) && headers?.host?.trim()) {
      const safeHost = parseSafeRequestHost(headers.host);
      if (safeHost) {
        const rawProto = headers.xForwardedProto?.split(",")[0]?.trim().toLowerCase();
        const proto = rawProto === "https" ? "https" : "http";
        return `${proto}://${safeHost}`;
      }
    }
    return this.baseUrl;
  }

  public createChannelArtifactBridge(): ArtifactBridge {
    return {
      upload: async ({ data, mimeType, sessionId }) => {
        const meta = this.artifacts.put({ data, mimeType, sessionId });
        const token = this.artifacts.signToken(meta.id);
        return {
          artifactId: meta.id,
          mimeType: meta.mimeType,
          byteSize: meta.byteSize,
          downloadUrl: `${this.baseUrl}/api/v1/artifacts/${meta.id}?token=${token}`,
        };
      },
      download: async (artifactId) => {
        const found = this.artifacts.readBytes(artifactId);
        if (!found) {
          throw new Error(`Artifact not found: ${artifactId}`);
        }
        return { data: found.data, mimeType: found.meta.mimeType };
      },
    };
  }

  public issueNodeEnrollToken(opts?: {
    ttlMs?: number;
    maxUses?: number;
    note?: string;
  }): { token: string; expiresAt: number; maxUses: number } {
    return this.rawNodeBridge.issueNodeEnrollToken(opts);
  }

  public registerChannel(adapter: ChannelAdapter, opts?: { defaultBotId?: string }): void {
    this.channels.register(adapter);
    if (opts?.defaultBotId) {
      this.channelDefaultBots.set(adapter.id, opts.defaultBotId);
    }
    adapter.hydrateBindings?.(this.orchestrator.listChannelBindingsByChannel(adapter.id));
  }

  public setChannelRoutes(routes: ChannelRouteRule[]): void {
    this.channelRoutes = [...routes];
  }

  public addChannelRoute(rule: ChannelRouteRule): void {
    this.channelRoutes.push(rule);
  }

  public isOriginAllowed(
    origin: string,
    requestHost?: string,
    requestScheme?: "http:" | "https:",
  ): boolean {
    const norm = origin.trim().replace(/\/$/, "").toLowerCase();
    if (!norm) return false;
    if (this.extraAllowedOrigins.has(norm)) return true;

    if (requestHost?.trim()) {
      try {
        const parsed = new URL(norm);
        const schemeOk = requestScheme
          ? parsed.protocol === requestScheme
          : parsed.protocol === "http:" || parsed.protocol === "https:";
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          schemeOk &&
          parsed.host.toLowerCase() === requestHost.trim().toLowerCase()
        ) {
          return true;
        }
      } catch {
        return false;
      }
    }

    const port = this.boundPort || this.requestedPort;
    const defaults = new Set<string>([
      "tauri://localhost",
      "http://tauri.localhost",
      "https://tauri.localhost",
      "nous-app://localhost",
      "http://nous-app.localhost",
      "https://nous-app.localhost",
    ]);
    if (port > 0) {
      const loopbackScheme = requestScheme ?? "http:";
      defaults.add(`${loopbackScheme}//127.0.0.1:${port}`);
      defaults.add(`${loopbackScheme}//localhost:${port}`);
      if (!isWildcardBindHost(this.host)) {
        defaults.add(`${loopbackScheme}//${this.host.toLowerCase()}:${port}`);
      }
    }
    return defaults.has(norm);
  }

  private cleanupClosedSessionMemory(sessionId: string): void {
    this.sessionLastCwd.delete(sessionId);
    this.sessionBriefHashes.delete(sessionId);
    this.sessionKnowledgeHashes.delete(sessionId);
    this.injectedMemoryKeys.delete(sessionId);
    this.pendingPitfallHints.delete(sessionId);
    this.hintedPitfallKeysBySession.delete(sessionId);
    this.toolCallCategoriesBySession.delete(sessionId);
    this.childReportFlushInFlight.delete(sessionId);
    this.takeoverResumeInFlight.delete(sessionId);
    this.decisionResumeInFlight.delete(sessionId);
    this.ctx.services.outboxAndEvents.clearLiveThinkingSnapshot(sessionId);
    this.ctx.services.outboxAndEvents.clearChannelStreamingState(sessionId);
    this.ctx.services.failover.clearSessionFailoverState(sessionId);
    this.tools.clearSessionState(sessionId);
  }

  public pruneDeviceLastSeenCache(now = Date.now()): number {
    let removed = 0;
    for (const [deviceId, touchedAt] of [...this.deviceLastSeenTouchAt.entries()]) {
      if (now - touchedAt > DEVICE_LAST_SEEN_CACHE_TTL_MS) {
        this.deviceLastSeenTouchAt.delete(deviceId);
        removed += 1;
        continue;
      }
      const device = this.orchestrator.getClientDevice(deviceId);
      if (!device || device.status !== "active") {
        this.deviceLastSeenTouchAt.delete(deviceId);
        removed += 1;
      }
    }
    return removed;
  }

  private touchDeviceLastSeenThrottled(deviceId: string): void {
    const now = Date.now();
    const last = this.deviceLastSeenTouchAt.get(deviceId) ?? 0;
    if (now - last >= DEVICE_LAST_SEEN_TOUCH_THROTTLE_MS) {
      this.deviceLastSeenTouchAt.delete(deviceId);
      this.deviceLastSeenTouchAt.set(deviceId, now);
      if (this.deviceLastSeenTouchAt.size > MAX_DEVICE_LAST_SEEN_CACHE_ENTRIES) {
        this.pruneDeviceLastSeenCache(now);
        while (this.deviceLastSeenTouchAt.size > MAX_DEVICE_LAST_SEEN_CACHE_ENTRIES) {
          const oldest = this.deviceLastSeenTouchAt.keys().next().value;
          if (oldest === undefined) break;
          this.deviceLastSeenTouchAt.delete(oldest);
        }
      }
      try {
        this.orchestrator.touchClientDeviceLastSeen(deviceId, now);
      } catch {
        // Best-effort last_seen update
      }
    }
  }

  private resolveControlAuth(
    headers: ControlAuthHeaders,
    queryToken?: string | null,
  ): ControlAuthResult {
    const bearer = extractBearerToken(headers.authorization);
    if (bearer && timingSafeTokenEqual(bearer, this.apiToken)) {
      return { authorized: true, kind: "admin", scopes: ["full", "admin"] };
    }
    const cookieVal = parseCookieValue(headers.cookie, SESSION_COOKIE_NAME);
    if (cookieVal && verifySessionCookie(this.cookieSecret, cookieVal)) {
      return { authorized: true, kind: "admin", scopes: ["full", "admin"] };
    }
    if (queryToken && timingSafeTokenEqual(queryToken, this.apiToken)) {
      return { authorized: true, kind: "admin", scopes: ["full", "admin"] };
    }

    // Internal in-memory E2EE relay dispatch (authenticated by unforgeable per-instance secret + live peer/device check)
    if (
      headers.internalRelaySecret &&
      headers.internalRelayPeerId &&
      timingSafeTokenEqual(headers.internalRelaySecret, this.internalRelayDispatchSecret)
    ) {
      const peer = this.orchestrator.getRelayPeer(headers.internalRelayPeerId);
      if (peer && peer.status === "active") {
        const device = headers.internalRelayDeviceId
          ? this.orchestrator.getClientDevice(headers.internalRelayDeviceId)
          : this.orchestrator.getClientDeviceByFingerprint(peer.fingerprint);
        if (device) {
          if (device.status !== "active") {
            this.deviceLastSeenTouchAt.delete(device.deviceId);
            return { authorized: false, kind: "none", scopes: [] };
          }
          this.touchDeviceLastSeenThrottled(device.deviceId);
          return {
            authorized: true,
            kind: "device",
            deviceId: device.deviceId,
            peerId: peer.peerId,
            scopes: device.scopes,
          };
        }
        if (headers.internalRelayDeviceId) {
          this.deviceLastSeenTouchAt.delete(headers.internalRelayDeviceId);
        }
        return {
          authorized: true,
          kind: "device",
          peerId: peer.peerId,
          scopes: peer.scopes && peer.scopes.length > 0 ? peer.scopes : ["full"],
        };
      }
      return { authorized: false, kind: "none", scopes: [] };
    }

    // Per-device scoped bearer token (or WS query token) backed by client_devices.token_hash
    const candidateToken = bearer ?? (queryToken?.trim() || null);
    if (candidateToken) {
      const tokenHash = hashClientDeviceToken(candidateToken);
      const device = this.orchestrator.authenticateClientDeviceByTokenHash(tokenHash);
      if (device) {
        this.touchDeviceLastSeenThrottled(device.deviceId);
        return {
          authorized: true,
          kind: "device",
          deviceId: device.deviceId,
          scopes: device.scopes,
        };
      }
    }

    return { authorized: false, kind: "none", scopes: [] };
  }

  private isControlRequestAuthorized(
    headers: ControlAuthHeaders,
    queryToken?: string | null,
  ): boolean {
    return this.resolveControlAuth(headers, queryToken).authorized;
  }

  // ---------- Lifecycle (start / stop) ----------

  public async start(): Promise<{
    host: string;
    port: number;
    wsNodeUrl: string;
    localWsNodeUrl: string;
    baseUrl: string;
  }> {
    if (this.server) {
      return {
        host: this.host,
        port: this.boundPort,
        wsNodeUrl: this.wsNodeUrl,
        localWsNodeUrl: this.localWsNodeUrl,
        baseUrl: this.baseUrl,
      };
    }

    await this.knowledge.init();

    // Recover any non-turn inflight Outbox rows orphaned by a prior crash/restart
    // BEFORE starting OutboxWorker so checkpoint/channel barriers can never deadlock.
    const recovery = this.orchestrator.recoverOrphanedInflightEffects();
    for (const unlockedSessionId of recovery.unlockedCheckpointSessionIds) {
      this.ctx.services.delegation.flushQueuedChildReportsIfIdle(unlockedSessionId);
    }

    this.server = serve({
      fetch: this.app.fetch,
      hostname: this.host,
      port: this.requestedPort,
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      this.server!.once("listening", () => resolveReady());
      this.server!.once("error", rejectReady);
    });

    const addr = this.server.address() as AddressInfo;
    this.boundPort = addr.port;

    if (isWildcardBindHost(this.host) && !this.configuredPublicBaseUrl) {
      console.warn(
        `[nous hub] Listening on ${this.host}:${this.boundPort} without publicBaseUrl. For multi-machine LAN deployments, configure hub.publicBaseUrl or NOUS_PUBLIC_BASE_URL (e.g. http://<lan-ip>:${this.boundPort}).`,
      );
    }

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1 * 1024 * 1024 });
    this.nodeWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    attachWsUpgradeRouter(this.server, this.wss, {
      nodeWss: this.nodeWss,
      getBoundPort: () => this.boundPort,
      isOriginAllowed: (origin, reqHost, reqScheme) =>
        this.isOriginAllowed(origin, reqHost, reqScheme),
      isControlRequestAuthorized: (headers, queryToken) =>
        this.isControlRequestAuthorized(headers, queryToken),
      resolveControlAuth: (headers, queryToken) =>
        this.resolveControlAuth(headers, queryToken),
      handleNodeSocket: (ws, upgradeAuth, transportInfo) =>
        this.nodeBridge.handleNodeSocket(ws, upgradeAuth, transportInfo),
      handleUiSocket: (ws, uiOpts) =>
        this.uiSockets.handleUiSocket(ws, this.nodeBridge.listConnectedNodeIds(), uiOpts),
      handleBrowserProxySocket: (ws, nodeId, profileId, opts) =>
        this.browserStream.handleBrowserProxySocket(ws, nodeId, profileId, opts),
      handleMobileProxySocket: (ws, nodeId, deviceId, opts) =>
        this.mobileStream.handleMobileProxySocket(ws, nodeId, deviceId, opts),
      handlePtyProxySocket: (ws, nodeId, name, opts) =>
        this.ptyProxy.handlePtyProxySocket(ws, nodeId, name, opts),
    });

    for (const adapter of this.channels.listAdapters()) {
      adapter.hydrateBindings?.(this.orchestrator.listChannelBindingsByChannel(adapter.id));
    }
    this.ctx.services.browser.hydratePausedLeasesFromOpenTakeovers();
    await this.channels.startAll();
    if (this.cloudPort.isEnabled()) {
      try {
        await this.cloudPort.start();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[nous hub] E2EE CloudPort relay failed initial connect (${message}); Hub startup will continue and CloudPort will retry in background`,
        );
      }
    }
    this.outbox.start();
    this.cron.start();

    const sweepIntervalMs = Math.min(
      30_000,
      Math.max(1000, Math.floor(this.staleInflightTurnTtlMs / 2)),
    );
    this.staleTurnTimer = setInterval(() => {
      this.orchestrator.reapStaleInflightTurnRuns({
        maxOfflineMs: this.staleInflightTurnTtlMs,
        isNodeConnected: (id) => this.isNodeConnected(id),
      });
    }, sweepIntervalMs);
    this.staleTurnTimer.unref?.();

    this.nodeBridge.startHealthMonitor();
    this.uiSockets.startHeartbeat();
    this.browserStream.startHeartbeat();
    this.mobileStream.startHeartbeat();
    this.ptyProxy.startHeartbeat();
    this.ctx.services.cliQuota.startBackgroundRefresh();

    // Periodic SQLite maintenance (hourly prune of terminal outbox/receipts/hook_runs + PASSIVE WAL checkpoint)
    if (this.dbMaintenanceIntervalMs > 0) {
      this.dbMaintenanceTimer = setInterval(() => {
        try {
          this.orchestrator.runMaintenance();
          this.pruneDeviceLastSeenCache();
        } catch {
          // Best-effort periodic DB maintenance
        }
      }, this.dbMaintenanceIntervalMs);
      this.dbMaintenanceTimer.unref?.();
    }

    // Shared Infra #2: prune expired artifacts on startup and periodically (default 10m)
    try {
      this.artifacts.pruneExpired();
    } catch {
      // Best-effort startup expiry sweep
    }
    if (this.artifactPruneIntervalMs > 0) {
      this.artifactPruneTimer = setInterval(() => {
        try {
          this.artifacts.pruneExpired();
        } catch {
          // Best-effort periodic expiry sweep
        }
      }, this.artifactPruneIntervalMs);
      this.artifactPruneTimer.unref?.();
    }

    // Part B4 & C: periodic takeover/lock expiry + idle browser lease reclamation (default 60s interval)
    if (this.browserLeaseSweepIntervalMs > 0) {
      this.browserLeaseSweepTimer = setInterval(() => {
        void this.sweepBrowserTakeoversAndLocks()
          .then(() => this.reapIdleBrowserLeases())
          .catch(() => undefined);
      }, this.browserLeaseSweepIntervalMs);
      this.browserLeaseSweepTimer.unref?.();
    }

    // Proactive AgentOps periodic anomaly sweep (default 120s; <= 0 disables)
    if (this.anomalyScanIntervalMs > 0) {
      this.anomalySweepTimer = setInterval(() => {
        try {
          getAnomalyService(this.ctx).scanAnomalies();
        } catch {
          // Best-effort periodic anomaly sweep
        }
      }, this.anomalyScanIntervalMs);
      this.anomalySweepTimer.unref?.();
    }

    this.startedAt = Date.now();
    try {
      this.ctx.services.knowledgeIndex.syncNow({ includeExternalSkills: false });
    } catch {
      // Initial managed knowledge index sync is non-fatal on startup
    }
    this.ctx.services.lifecycle.startStartupReconcileTimer();
    this.ctx.services.federation.startLivenessReconciler();
    this.ctx.services.memoryConsolidator.startGcScheduler();
    this.ctx.services.sleepReflection.startScheduler();
    this.ctx.services.plugins.start();
    this.ctx.services.collabRooms.startWatchdog();

    return {
      host: this.host,
      port: this.boundPort,
      wsNodeUrl: this.wsNodeUrl,
      localWsNodeUrl: this.localWsNodeUrl,
      baseUrl: this.baseUrl,
    };
  }

  public async stop(): Promise<void> {
    if (this.staleTurnTimer) {
      clearInterval(this.staleTurnTimer);
      this.staleTurnTimer = null;
    }
    if (this.artifactPruneTimer) {
      clearInterval(this.artifactPruneTimer);
      this.artifactPruneTimer = null;
    }
    if (this.browserLeaseSweepTimer) {
      clearInterval(this.browserLeaseSweepTimer);
      this.browserLeaseSweepTimer = null;
    }
    if (this.dbMaintenanceTimer) {
      clearInterval(this.dbMaintenanceTimer);
      this.dbMaintenanceTimer = null;
    }
    if (this.anomalySweepTimer) {
      clearInterval(this.anomalySweepTimer);
      this.anomalySweepTimer = null;
    }
    getAnomalyService(this.ctx).stop();
    this.ctx.services.lifecycle.stopTimers();
    this.ctx.services.browser.stopAllAutoClearPollers();
    await this.ctx.services.federation.dispose();
    this.ctx.services.memoryConsolidator.stopGcScheduler();
    this.ctx.services.sleepReflection.stopScheduler();
    this.ctx.services.knowledgeIndex.dispose();
    this.cron.stop();
    void this.outbox.stop();
    this.unsubscribeHookBus();
    this.ctx.services.recipeRunner.stop();
    this.unsubscribeSessionHooks();
    this.unsubscribeBus();
    this.unsubscribeUiBridges();
    this.ctx.services.mobilePush.stop();
    this.ctx.services.cliQuota.stopBackgroundRefresh();
    this.ctx.services.collabRooms.dispose();
    this.ctx.services.plugins.dispose();
    this.ctx.services.relayTunnel.dispose();
    await this.hooks.dispose();
    await this.cloudPort.stop();
    this.tools.dispose();
    await this.channels.stopAll();

    this.uiSockets.closeAll();
    this.browserStream.closeAll();
    this.mobileStream.closeAll();
    this.ptyProxy.closeAll();

    this.interactiveProfileLocks.clear();
    this.pausedLeases.clear();
    this.doctorSyncInFlight.clear();
    this.takeoverResumeInFlight.clear();
    this.decisionResumeInFlight.clear();
    this.childReportFlushInFlight.clear();
    this.toolCallCategoriesBySession.clear();
    this.browserLeases.clear();
    this.sessionLastCwd.clear();
    this.sessionBriefHashes.clear();
    this.sessionKnowledgeHashes.clear();
    this.injectedMemoryKeys.clear();
    this.pendingPitfallHints.clear();
    this.hintedPitfallKeysBySession.clear();
    this.deviceLastSeenTouchAt.clear();

    for (const e of this.ephemeralRunResolvers.values()) {
      clearTimeout(e.timer);
      e.reject(new Error("Hub shutting down"));
    }
    this.ephemeralRunResolvers.clear();

    this.nodeBridge.closeAll();

    if (this.nodeWss) {
      await new Promise<void>((r) => this.nodeWss!.close(() => r()));
      this.nodeWss = null;
    }
    if (this.wss) {
      await new Promise<void>((r) => this.wss!.close(() => r()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    await this.outbox.waitForIdle(1_000);
    this.coreDb.close();
    for (const dir of this.ephemeralTempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort cleanup of ephemeral :memory: temp directories
      }
    }
  }

  // ---------- Delegated Public API Methods ----------

  public flushMobilePush(): Promise<void> {
    return this.ctx.services.mobilePush.flushPending();
  }

  public isNodeConnected(nodeId: string): boolean {
    return this.rawNodeBridge.isNodeConnected(nodeId);
  }

  public getNodeHandoverStatus(nodeId: string) {
    return (
      this.rawNodeBridge.getNodeHandoverStatus?.(nodeId) ?? {
        nodeId,
        primaryConnected: this.isNodeConnected(nodeId),
        drainingConnections: 0,
        drainingActiveRunCount: 0,
        primaryActiveRunCount: 0,
      }
    );
  }

  public initiateHandoverDrain(
    nodeId: string,
    params?: { reason?: string; drainTimeoutMs?: number },
  ) {
    if (!this.rawNodeBridge.initiateHandoverDrain) {
      return Promise.reject(new Error("Node bridge does not support handover drain"));
    }
    return this.rawNodeBridge.initiateHandoverDrain(nodeId, params);
  }

  public callNodeRpc<T = unknown>(
    nodeId: string,
    method: string,
    params: unknown,
    opts?: { priority?: WirePriority; timeoutMs?: number },
  ): Promise<T> {
    return this.rawNodeBridge.callNodeRpc<T>(nodeId, method, params, opts);
  }

  public sendNodeNotification(
    nodeId: string,
    method: string,
    params: unknown,
    priority?: WirePriority,
  ): boolean {
    return this.rawNodeBridge.sendNodeNotification(nodeId, method, params, priority);
  }

  public buildSessionMcpConfig(sessionId: string): McpServerConfig {
    return this.ctx.services.turnLifecycle.buildSessionMcpConfig(sessionId);
  }

  public reviewAndApplySkillDraft(params: {
    draftId: string;
    approve: boolean;
    scope?: DraftApprovalScope;
    removeInvariantIds?: string[];
  }) {
    return this.ctx.services.knowledge.reviewAndApplySkillDraft(params);
  }

  public buildActiveWorkstreamContext(sess: SessionRecord): string {
    return this.ctx.services.workstream.buildActiveWorkstreamContext(sess);
  }

  public compilePreRunContextPack(
    sess: SessionRecord,
    opts?: CompilePreRunContextPackOptions,
  ): Promise<CompiledPreRunContextPack> {
    return this.ctx.services.contextCompiler.compilePreRunContextPack(sess, opts);
  }

  public compilePerTurnRecallContext(
    sess: SessionRecord,
    opts: CompilePerTurnRecallOptions,
  ): CompiledPerTurnRecall {
    return this.ctx.services.contextCompiler.compilePerTurnRecallContext(sess, opts);
  }

  public getPitfallInterceptorStats(): PitfallInterceptorStats {
    return this.ctx.services.contextCompiler.getPitfallInterceptorStats();
  }

  public getSleepReflectionService(): SleepReflectionService {
    return this.ctx.services.sleepReflection;
  }

  public getKnowledgeIndexService(): KnowledgeIndexService {
    return this.ctx.services.knowledgeIndex;
  }

  public invalidateGlobalSearchCache(): void {
    this.ctx.services.globalSearchCache.invalidateAll();
  }

  public getGlobalSearchCacheStats(): GlobalSearchCacheStats {
    return this.ctx.services.globalSearchCache.getStats();
  }

  public getBotSoftRolloverSteps(botId: string): number | null {
    return this.ctx.services.turnLifecycle.getBotSoftRolloverSteps(botId);
  }

  public setBotSoftRolloverSteps(botId: string, softRolloverSteps: number | null): number | null {
    return this.ctx.services.turnLifecycle.setBotSoftRolloverSteps(botId, softRolloverSteps);
  }

  public assessEffectiveRollover(sessionId: string) {
    return this.ctx.services.turnLifecycle.assessEffectiveRollover(sessionId);
  }

  public hasActiveBrowserStream(nodeId: string, profileId: string): boolean {
    return this.browserStream.hasActiveBrowserStream(nodeId, profileId);
  }

  public getActiveInteractiveProfileLock(
    nodeId: string,
    profileId: string,
    now?: number,
  ): InteractiveProfileLock | undefined {
    return this.ctx.services.browser.getActiveInteractiveProfileLock(nodeId, profileId, now);
  }

  public sweepStaleInteractiveProfileLocks(now?: number): number {
    return this.ctx.services.browser.sweepStaleInteractiveProfileLocks(now);
  }

  public dispatchPendingDecisionResumes(sessionId: string): Promise<boolean> {
    return this.ctx.services.decisions.dispatchPendingDecisionResumes(sessionId);
  }

  public dispatchPendingTakeoverResumes(sessionId: string): Promise<boolean> {
    return this.ctx.services.browser.dispatchPendingTakeoverResumes(sessionId);
  }

  public sweepBrowserTakeoversAndLocks(now?: number) {
    return this.ctx.services.browser.sweepBrowserTakeoversAndLocks(now);
  }

  public reapIdleBrowserLeases(now?: number, maxIdleMs?: number): Promise<string[]> {
    return this.ctx.services.browser.reapIdleBrowserLeases(now, maxIdleMs);
  }

  public reconcileAndConsumePendingLifecycleReports() {
    return this.ctx.services.lifecycle.reconcileAndConsumePendingLifecycleReports();
  }

  public reconcileStaleExternalDelegations(opts?: {
    staleThresholdMs?: number;
    now?: number;
  }): Promise<FederationLivenessReconcileSummary> {
    return this.ctx.services.federation.reconcileStaleExternalDelegations(opts);
  }

  public getUpdateCacheSize(): number {
    return this.updater.getUpdateCacheSize();
  }

  public runCollabRoomWatchdogSweep(nowMs?: number): Promise<CollabRoomWatchdogSweepResult> {
    return this.ctx.services.collabRooms.runStallWatchdogSweep(nowMs);
  }

  public ingestExternalRoomEvent(sessionId: string, envelope: unknown) {
    return this.ctx.services.collabRooms.ingestExternalRoomEvent(sessionId, envelope);
  }
}
