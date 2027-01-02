import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import WebSocket from "ws";
import {
  acquirePooledWorktree,
  captureCheckpoint,
  checkoutBranch,
  cloneWorktreeCow,
  commitWorktree,
  copyCheckpoints,
  createWorktree,
  diffCheckpointsDetailed,
  discardWorktreeFiles,
  discoverGitRepos,
  getWorktreeCommitDiff,
  getWorktreeCommitLog,
  getWorktreeLiveDiff,
  getWorktreePoolStatus,
  getWorktreePrStatus,
  getWorktreeStatus,
  listCheckpoints,
  listRepoDirectory,
  listWorktrees,
  pruneCheckpointsAfter,
  pushWorktree,
  readRepoFile,
  releasePooledWorktree,
  removeWorktree,
  restoreCheckpoint,
  stageOrUnstageWorktreeFiles,
  warmupWorktreePool,
} from "@nous/git-workspace";
import {
  BrowserBridge,
  currentArch,
  currentPlatform,
  DEFAULT_ARTIFACT_CACHE_GC_INTERVAL_MS,
  DEFAULT_ARTIFACT_CACHE_MAX_BYTES,
  DEFAULT_ARTIFACT_CACHE_TTL_MS,
  DesktopCuaBridge,
  DesktopCuaError,
  detectOsSandboxKind,
  findExecutableOnPath,
  getDefaultPtyCwd,
  getDefaultPtyShell,
  HerdrPtyRuntime,
  HerdrStatusWatcher,
  hostExec,
  InteractivePtyManager,
  MobileCuaBridge,
  MobileCuaError,
  normalizeHerdrTerminalState,
  probeBrowserCapabilities,
  probeLocalCliVersions,
  probeNodeProviderQuota,
  pruneArtifactCache,
  redactArtifactUrl,
  redactBrowserText,
  resolveDefaultArtifactCacheDir,
  runDoctor,
  runLocalCliUpdate,
  syncManifestDependencies,
  type BrowserBridgeOptions,
  type DesktopCuaPolicyInput,
  type HerdrStatusWatcherOptions,
  type InteractivePtyManagerOptions,
  type MobileCuaDriverBackend,
  type MobileCuaPolicyInput,
  type ProbeLocalCliVersionsOptions,
  type ProbeNodeProviderQuotaOptions,
  type ProviderQuotaExecutionConfig,
  type PruneArtifactCacheResult,
  type RunLocalCliUpdateOptions,
  type SandboxSpec,
} from "@nous/node-runtimes";
import {
  ApprovalResolutionSchema,
  type CanonicalTurnEvent,
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserDownloadCleanupParamsSchema,
  BrowserDownloadReadChunkParamsSchema,
  BrowserEscalateModeParamsSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowRunParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserFocusWindowParamsSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListTabsParamsSchema,
  BrowserNavigateParamsSchema,
  BrowserPauseLeaseParamsSchema,
  BrowserReleaseParamsSchema,
  buildNousHubMcpServerName,
  isNousHubMcpServerName,
  isReservedMcpServerName,
  BrowserResumeLeaseParamsSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamAckSchema,
  BrowserStreamInputRpcSchema,
  BrowserStreamStartParamsSchema,
  BrowserStreamStopParamsSchema,
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DesktopCuaActionParamsSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaWindowsParamsSchema,
  GitDiscoverReposParamsSchema,
  HostExecParamsSchema,
  isToolCallMutating,
  isWriteCapableModeId,
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MobileCuaActionParamsSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaPreflightParamsSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaSnapshotParamsSchema,
  MobileCuaStreamAckParamsSchema,
  MobileCuaStreamStartParamsSchema,
  MobileCuaStreamStopParamsSchema,
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  NodeDoctorParamsSchema,
  NodeDoctorSyncParamsSchema,
  NodeEnterDrainHandoverParamsSchema,
  NodeProviderQuotaParamsSchema,
  PtyAttachParamsSchema,
  PtyDetachParamsSchema,
  PtyInputParamsSchema,
  PtyKillParamsSchema,
  PtyReadParamsSchema,
  PtyResizeParamsSchema,
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RepoListFilesParamsSchema,
  RepoReadFileParamsSchema,
  resolveRpcPermissionMode,
  RunTurnParamsSchema,
  SessionCancelParamsSchema,
  SessionForkRpcParamsSchema,
  SessionSetConfigOptionParamsSchema,
  SessionSetModeParamsSchema,
  SessionSteerParamsSchema,
  WorktreeCheckoutParamsSchema,
  WorktreeCheckpointParamsSchema,
  WorktreeCheckpointsListParamsSchema,
  WorktreeCloneCowParamsSchema,
  WorktreeCommitDiffParamsSchema,
  WorktreeCommitLogParamsSchema,
  WorktreeCommitParamsSchema,
  WorktreeCopyCheckpointsParamsSchema,
  WorktreeCreateParamsSchema,
  WorktreeDiffParamsSchema,
  WorktreeDiscardParamsSchema,
  WorktreeListParamsSchema,
  WorktreeLiveDiffParamsSchema,
  WorktreePoolAcquireParamsSchema,
  WorktreePoolReleaseParamsSchema,
  WorktreePoolStatusParamsSchema,
  WorktreePoolWarmupParamsSchema,
  WorktreePrStatusParamsSchema,
  WorktreePushParamsSchema,
  WorktreeRemoveParamsSchema,
  WorktreeRestoreParamsSchema,
  WorktreeStageParamsSchema,
  WorktreeStatusParamsSchema,
  type AcpPermissionPolicy,
  type AcpWarmPoolDiagnostics,
  type ActiveRunReport,
  type ApprovalDecision,
  type ProviderNativeCapabilitiesSnapshot,
  type ApprovalRequest,
  type ApprovalRiskTier,
  type McpServerConfig,
  type NodeAcpWarmPoolConfigInput,
  type NodeCapabilities,
  type NodeEnterDrainHandoverResult,
  type PermissionLevel,
  type PolicyRejectionRecord,
  type ProviderModelOption,
  type SessionEventPush,
  type TerminalStatusEntry,
  type WirePriority,
} from "@nous/protocol";
import {
  AcpProviderAdapter,
  AcpTurnError,
  AcpWarmPool,
  DEFAULT_WARM_POOL_IDLE_TTL_MS,
  DEFAULT_WARM_POOL_MAX_IDLE_PER_PROVIDER,
  classifyProviderError,
  discoverPiModelsFromDir,
  type AcpServerLaunchConfig,
} from "@nous/provider-acp";
import { evaluateAcpPermissionRequest, redactPolicySnippet } from "./acp-permission-policy.js";
import { assertPathWithinAllowedRoots, resolveAuthorizedSymlinkRoots } from "./allowed-roots.js";
import {
  validateBrowserDownloadSavePath,
  validateBrowserUploadFiles,
} from "./browser-upload-guard.js";
import { openFileExternally, readFileChunk, readFilePreview } from "./file-preview.js";
import { executeLocalHttpProxy } from "./http-proxy.js";
import { loadOrCreateNodeIdentity, signNodeChallenge, type NodeIdentity } from "./identity.js";
import {
  DEFAULT_MCP_SCHEMA_GC_INTERVAL_MS,
  DEFAULT_MCP_SCHEMA_GC_TTL_MS,
  deriveProviderMcpSchemaDirs,
  pruneStaleMcpSchemaDirs,
  type PruneStaleMcpSchemaDirsResult,
} from "./mcp-schema-gc.js";
import { ThinkingTimer } from "./thinking-timer.js";

/** Current NodeAgent package/runtime version reported on `node.register` and `node.heartbeat`. */
export const NODE_AGENT_VERSION = "0.9.0";

export interface NodeSandboxAllowlistOptions {
  allowedDomains?: string[];
  allowWriteDirs?: string[];
}

export interface NodeAgentOptions {
  nodeId: string;
  name?: string;
  /** Optional explicit agentVersion override reported to Hub (defaults to `NODE_AGENT_VERSION`). */
  agentVersion?: string;
  hubWsUrl: string;
  /** Optional pairing/enrollment token for first-time registration against a non-loopback Hub. */
  enrollToken?: string;
  keyDir?: string;
  identity?: NodeIdentity;
  allowedRoots?: string[];
  /** Non-blocking workspace roots used for `git.discover_repos`, default PTY cwd, and capability probes. */
  workspaceRoots?: string[];
  /** @deprecated Legacy read-only directories kept optional for backward-compatible options. */
  readOnlyRoots?: string[];
  /** Optional extra sandbox allowlists merged when a turn explicitly enables useSandbox=true. */
  sandbox?: NodeSandboxAllowlistOptions;
  /** Default Node-level ACP permission policy (`auto_l1` | `strict_ask` | `bypass`). Defaults to `auto_l1`. */
  acpPermissionPolicy?: AcpPermissionPolicy;
  /** Optional machine-local static MCP servers merged into every ACP turn (never shadows `nous-hub`). */
  mcpServers?: McpServerConfig[];
  providers?: AcpServerLaunchConfig[];
  /** Optional shared AcpWarmPool instance or configuration (`{ enabled, maxIdlePerProvider, idleTtlMs }`). */
  acpWarmPool?: AcpWarmPool | NodeAcpWarmPoolConfigInput;
  /** Pre-warm eligible external ACP providers in the background right after initial Hub registration ACK (default: true). */
  prewarmProvidersOnStartup?: boolean;
  browserBridge?: BrowserBridge;
  browserOptions?: BrowserBridgeOptions;
  /** Optional local Desktop CUA policy (defaults to `{ enabled: false }`). */
  desktopCuaPolicy?: DesktopCuaPolicyInput;
  /** Optional pre-configured DesktopCuaBridge instance (overrides policy/helperPath/profileRootDir). */
  desktopCuaBridge?: DesktopCuaBridge;
  /** Optional explicit path to the native Desktop CUA helper binary (pass `null` to disable auto-discovery). */
  desktopCuaHelperPath?: string | null;
  /** Optional local Mobile CUA policy (defaults to `{ enabled: false }`). */
  mobileCuaPolicy?: MobileCuaPolicyInput;
  /** Optional pre-configured MobileCuaBridge instance (overrides mobileCuaPolicy/mobileCuaBackend). */
  mobileCuaBridge?: MobileCuaBridge;
  /** Optional injectable Mobile CUA driver backend (for deterministic testing / benchmarks). */
  mobileCuaBackend?: MobileCuaDriverBackend;
  /** Optional profile root directory for isolated per-profile Desktop CUA helper socket/state paths. */
  profileRootDir?: string;
  herdrRuntime?: HerdrPtyRuntime;
  /** Optional pre-configured built-in InteractivePtyManager (useful for deterministic testing). */
  interactivePty?: InteractivePtyManager;
  /** Optional tuning for built-in InteractivePtyManager (e.g. `promptIdleTimeoutMs`). */
  interactivePtyOptions?: InteractivePtyManagerOptions;
  /** Optional pre-configured HerdrStatusWatcher (for deterministic unit/E2E testing). */
  herdrStatusWatcher?: HerdrStatusWatcher;
  /** Optional HerdrStatusWatcher polling/lifecycle tuning (`enabled: false` disables background polling). */
  herdrStatusWatcherOptions?: Partial<
    Pick<
      HerdrStatusWatcherOptions,
      "activePollMs" | "idlePollMs" | "heartbeatSyncMs" | "snippetLines" | "maxSnippetChars"
    >
  > & { enabled?: boolean };
  capabilitiesOverride?: Partial<NodeCapabilities>;
  heartbeatIntervalMs?: number;
  /** Interval for WebSocket protocol-level ping frames (default 15s; 0 disables). */
  pingIntervalMs?: number;
  /** Consecutive missed pongs before terminating a half-open socket to force reconnect (default 2). */
  maxMissedPongs?: number;
  /** TCP/WS handshake timeout in ms (default 10s). */
  handshakeTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  /** Timeout in ms for pending ACP approval requests before auto-denying (default 310s, aligned with Hub 300s + grace). */
  approvalTimeoutMs?: number;
  /** TTL in ms for completed runs retained in the offline durable event buffer awaiting Hub reconnect (default 10m). */
  offlineBufferTtlMs?: number;
  /** Optional overrides for deterministic testing of CLI version/update & provider quota RPCs. */
  cliVersionsOptions?: Partial<ProbeLocalCliVersionsOptions>;
  cliUpdateOptions?: Partial<RunLocalCliUpdateOptions>;
  providerQuotaOptions?: Partial<ProbeNodeProviderQuotaOptions>;
  /** Enable zero-token background native capabilities probing after Hub registration (default true). */
  probeProvidersOnStartup?: boolean;
  /** Per-provider timeout in ms for background native capabilities probing (default 30_000). */
  providerProbeTimeoutMs?: number;
  /** Max concurrent background native capability probes on startup (default 4, clamped 1..8). */
  providerProbeConcurrency?: number;
  /** Delay in ms before the single bounded retry for a timed-out startup probe (default 2_000). */
  providerProbeRetryDelayMs?: number;
  /** Max same-turn `[SYSTEM_POLICY_RECOVERY]` attempts for distinct policy rejections (default 2, clamped to 0..3). */
  maxPolicyRecoveriesPerTurn?: number;
  /** Send `handoverTakeover: true` on the initial `node.register` handshake so Hub demotes an existing primary connection into draining mode instead of aborting its active runs. */
  handoverTakeover?: boolean;
  /** Optional callback invoked after `stop()` finishes when a graceful handover drain completes. */
  onHandoverDrainComplete?: () => void | Promise<void>;
  /** Periodic interval (ms) for best-effort GC of stale session-scoped `nous-hub_<hex>` MCP schema directories (default 1h; 0 disables periodic timer). */
  mcpSchemaGcIntervalMs?: number;
  /** TTL (ms) before an inactive session-scoped `nous-hub_<hex>` MCP schema directory is pruned (default 24h). */
  mcpSchemaGcTtlMs?: number;
  /** Optional isolated directory for materialized non-inline-image artifacts (defaults to `<profileRootDir>/cache/artifacts` or `<tmpdir>/nous-artifact-cache`). */
  artifactCacheDir?: string;
  /** Periodic interval (ms) for bounded TTL + size-cap artifact cache GC (default 1h; 0 disables periodic timer). */
  artifactCacheGcIntervalMs?: number;
  /** TTL (ms) before cached materialized artifacts are evicted (default 24h). */
  artifactCacheGcTtlMs?: number;
  /** Maximum total byte budget retained in the local artifact cache before oldest-first eviction (default 1 GiB). */
  artifactCacheMaxBytes?: number;
}

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROVIDER_PROBE_CONCURRENCY = 4;
const DEFAULT_PROVIDER_PROBE_RETRY_DELAY_MS = 2_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 310_000;
const MAX_FENCED_GENERATIONS = 1024;
const DEFAULT_OFFLINE_BUFFER_TTL_MS = 10 * 60_000;
const MAX_BUFFERED_EVENTS_PER_RUN = 256;
const MAX_BUFFERED_RUNS = 64;
const MAX_TOTAL_BUFFERED_EVENTS = 1024;
const MAX_REGISTER_INLINE_BUFFERED_EVENTS = 200;

interface CpuTimesSnapshot {
  idle: number;
  total: number;
}

function readCpuTimesSnapshot(): CpuTimesSnapshot | null {
  const cores = cpus();
  if (!cores || cores.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const core of cores) {
    idle += core.times.idle;
    total +=
      core.times.user +
      core.times.nice +
      core.times.sys +
      core.times.idle +
      core.times.irq;
  }
  return { idle, total };
}

interface ActiveRunState {
  runId: string;
  sessionId: string;
  provider: string;
  generation: number;
  abort: AbortController;
  lastEventSeq: number;
  mcpServerNames: string[];
  completion?: Promise<unknown>;
}

interface BufferedSessionEvent {
  bufferId: number;
  priority: WirePriority;
  params: SessionEventPush;
  bufferedAt: number;
}

interface PendingFlushRunState {
  runId: string;
  sessionId: string;
  generation: number;
  lastEventSeq: number;
  completedAt: number | null;
  events: BufferedSessionEvent[];
}

interface PendingApprovalEntry {
  runId: string;
  sessionId: string;
  matchedRule?: string;
  denyAllowSession: boolean;
  request: ApprovalRequest;
  settle: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

/**
 * Merges machine-local static MCP servers with Hub/Bot/turn MCP servers (turn/Hub wins on name collisions,
 * and Hub's reserved `nous-hub` / `nous-hub_*` namespace can never be shadowed by a static node entry).
 */
export function mergeMcpServers(
  nodeStaticServers: McpServerConfig[],
  turnServers: McpServerConfig[],
): McpServerConfig[] {
  const byName = new Map<string, McpServerConfig>();
  for (const srv of nodeStaticServers) {
    if (isNousHubMcpServerName(srv.name) || isReservedMcpServerName(srv.name)) continue;
    byName.set(srv.name, srv);
  }
  for (const srv of turnServers) {
    byName.set(srv.name, srv);
  }
  return [...byName.values()];
}

/**
 * Merges workspace cwd, provider writable/readable state/auth dirs, provider IPC opt-ins,
 * HTTP/SSE MCP server hosts, and node-level sandbox allowlists when an ACP turn explicitly
 * opts into OS-level sandboxing (`useSandbox: true`).
 */
export function buildTurnSandboxSpec(opts: {
  cwd: string;
  requestedAllowedDomains?: string[];
  providerAllowWriteDirs?: string[];
  providerAllowReadDirs?: string[];
  providerAllowLocalBinding?: boolean;
  providerAllowAllUnixSockets?: boolean;
  providerAllowMachLookup?: string[];
  mcpServers?: readonly McpServerConfig[];
  additionalReadDirs?: string[];
  /** Node-side isolated artifact cache root mounted read-only in OS sandboxes (NEVER passed to `agy acp --add-dir`). */
  artifactCacheDir?: string;
  profileRootDir?: string;
  nodeSandbox?: NodeSandboxAllowlistOptions;
}): SandboxSpec {
  const allowWriteDirs = [
    ...new Set(
      [
        opts.cwd,
        ...(opts.providerAllowWriteDirs ?? []),
        ...(opts.nodeSandbox?.allowWriteDirs ?? []),
      ]
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  const allowReadDirs = [
    ...new Set(
      [
        ...(opts.providerAllowReadDirs ?? []),
        ...(opts.providerAllowWriteDirs ?? []),
        ...(opts.additionalReadDirs ?? []),
        ...(opts.artifactCacheDir?.trim() ? [opts.artifactCacheDir.trim()] : []),
      ]
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  const denyReadDirs: string[] = [];
  const denyWriteDirs: string[] = [];
  if (opts.profileRootDir?.trim()) {
    const profileSecrets = join(resolve(opts.profileRootDir.trim()), "secrets");
    denyReadDirs.push(profileSecrets);
    denyWriteDirs.push(profileSecrets);
  }
  const mcpHosts: string[] = [];
  let hasLoopbackHttpMcp = false;
  for (const srv of opts.mcpServers ?? []) {
    if ((srv.type !== "http" && srv.type !== "sse") || typeof srv.url !== "string") continue;
    const rawUrl = srv.url.trim();
    if (!rawUrl) continue;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const host = parsed.hostname.trim().toLowerCase();
      if (!host) continue;
      const unbracketed =
        host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
      // Never auto-allow cloud metadata link-local addresses
      if (unbracketed.startsWith("169.254.") || unbracketed === "fd00:ec2::254") continue;
      const formattedHost =
        unbracketed.includes(":") && !host.startsWith("[") ? `[${unbracketed}]` : host;
      mcpHosts.push(formattedHost);
      if (
        unbracketed === "localhost" ||
        unbracketed === "127.0.0.1" ||
        unbracketed === "::1" ||
        unbracketed.startsWith("127.")
      ) {
        hasLoopbackHttpMcp = true;
      }
    } catch {
      // ignore malformed URL
    }
  }
  const allowedDomains = [
    ...new Set(
      [
        ...(opts.requestedAllowedDomains ?? []),
        ...(opts.nodeSandbox?.allowedDomains ?? []),
        ...mcpHosts,
      ]
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  const allowLocalBinding =
    opts.providerAllowLocalBinding === true || hasLoopbackHttpMcp ? true : undefined;
  const allowAllUnixSockets = opts.providerAllowAllUnixSockets === true ? true : undefined;
  const allowMachLookup = [
    ...new Set((opts.providerAllowMachLookup ?? []).map((s) => s.trim()).filter(Boolean)),
  ];
  return {
    allowWriteDirs,
    ...(allowReadDirs.length > 0 ? { allowReadDirs } : {}),
    ...(denyReadDirs.length > 0 ? { denyReadDirs } : {}),
    ...(denyWriteDirs.length > 0 ? { denyWriteDirs } : {}),
    allowedDomains,
    ...(allowLocalBinding ? { allowLocalBinding } : {}),
    ...(allowAllUnixSockets ? { allowAllUnixSockets } : {}),
    ...(allowMachLookup.length > 0 ? { allowMachLookup } : {}),
  };
}

function resolveBridgeProfilesDir(
  browser: BrowserBridge,
  browserOptions?: BrowserBridgeOptions,
): string {
  if (browserOptions?.profilesDir) {
    return resolve(browserOptions.profilesDir);
  }
  const candidate = (browser as unknown as { profilesDir?: unknown }).profilesDir;
  if (typeof candidate === "string" && candidate.trim()) {
    return resolve(candidate);
  }
  return resolve(join(homedir(), ".nous", "browser-profiles"));
}

function sanitizeBrowserRpcError(err: unknown, sensitiveText?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const withoutSecret =
    sensitiveText && sensitiveText.length >= 2
      ? raw.split(sensitiveText).join("[REDACTED]")
      : raw;
  return redactBrowserText(withoutSecret);
}

function sanitizeDesktopCuaErrorDetails(
  details: Record<string, unknown>,
  sensitiveText?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(details)) {
    if (key === "text" && sensitiveText !== undefined) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (typeof val === "string") {
      out[key] = sanitizeBrowserRpcError(val, sensitiveText);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      out[key] = sanitizeDesktopCuaErrorDetails(val as Record<string, unknown>, sensitiveText);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function formatDesktopCuaRpcError(
  err: unknown,
  sensitiveText?: string,
): { code: number; message: string; data?: Record<string, unknown> } {
  if (err instanceof DesktopCuaError) {
    const strippedPrefix = err.message.startsWith(`${err.code}:`)
      ? err.message.slice(err.code.length + 1).trim()
      : err.message;
    const safeDetail = sanitizeBrowserRpcError(strippedPrefix || err.code, sensitiveText);
    const safeDetails = err.details
      ? sanitizeDesktopCuaErrorDetails(err.details, sensitiveText)
      : undefined;
    return {
      code: DESKTOP_CUA_JSONRPC_ERROR_CODES[err.code] ?? -32000,
      message: `[${err.code}] ${safeDetail}`,
      data: {
        ...(safeDetails ?? {}),
        errorCode: err.code,
        ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
      },
    };
  }
  return {
    code: -32000,
    message: sanitizeBrowserRpcError(err, sensitiveText),
  };
}

function formatMobileCuaRpcError(
  err: unknown,
  sensitiveText?: string,
): { code: number; message: string; data?: Record<string, unknown> } {
  if (err instanceof MobileCuaError) {
    const strippedPrefix = err.message.startsWith(`${err.code}:`)
      ? err.message.slice(err.code.length + 1).trim()
      : err.message;
    const safeDetail = sanitizeBrowserRpcError(strippedPrefix || err.code, sensitiveText);
    const safeDetails = err.details
      ? sanitizeDesktopCuaErrorDetails(err.details, sensitiveText)
      : undefined;
    return {
      code: MOBILE_CUA_JSONRPC_ERROR_CODES[err.code] ?? -32113,
      message: `[${err.code}] ${safeDetail}`,
      data: {
        ...(safeDetails ?? {}),
        errorCode: err.code,
      },
    };
  }
  return {
    code: -32000,
    message: sanitizeBrowserRpcError(err, sensitiveText),
  };
}

/**
 * Lightweight Node Agent daemon:
 * - Opens outbound reverse WS connection to Hub (zero inbound ports required).
 * - Authenticates via Ed25519 challenge-response and reports `activeRuns[]` on every reconnect.
 * - Maintains bidirectional WS `ping/pong` liveness and keeps event loop ref'd across reconnects.
 * - Enforces `allowedRoots` (realpath-canonicalized) on every filesystem/exec/worktree/PTY RPC.
 * - Executes ACP turns (with Hub MCP exemption + permission-level-aware L0/L1/L2 approval), `host.exec`,
 *   isolated-index Git checkpoints, `herdr-core` PTY management, `agent-browser` tab leases + real-ack
 *   stream proxy, and opt-in Native Desktop CUA (`computer.*`) via persistent `DesktopCuaBridge`.
 */
/**
 * Computes an incremental terminal output delta between two `herdr-core` snapshots using
 * pure line-overlap matching, falling back to a full screen redraw (`\x1b[2J\x1b[H`) ONLY
 * when overlap is 0 (e.g. full-screen TUI redraw or terminal clear).
 */
export function computeTerminalSnapshotDelta(prev: string, next: string): string {
  if (prev === next) return "";
  if (!prev) {
    return next.replace(/\r?\n/g, "\r\n");
  }
  if (next.startsWith(prev)) {
    return next.slice(prev.length).replace(/\r?\n/g, "\r\n");
  }

  const normPrev = prev.replace(/\r\n/g, "\n");
  const normNext = next.replace(/\r\n/g, "\n");
  const prevLines = normPrev.split("\n");
  const nextLines = normNext.split("\n");

  const maxOverlap = Math.min(prevLines.length, nextLines.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matched = true;
    for (let i = 0; i < overlap; i++) {
      if (prevLines[prevLines.length - overlap + i] !== nextLines[i]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    // Skip degenerate overlap consisting solely of empty lines when there are non-empty lines
    const hasNonEmptyOverlap = prevLines
      .slice(prevLines.length - overlap)
      .some((line) => line.length > 0);
    if (!hasNonEmptyOverlap && prevLines.some((line) => line.length > 0)) {
      continue;
    }
    const appended = nextLines.slice(overlap);
    if (appended.length === 0) {
      // Snapshot shrank to a suffix of prev — redraw cleanly
      break;
    }
    const prefix = normPrev.endsWith("\n") ? "" : "\r\n";
    return `${prefix}${appended.join("\r\n")}`;
  }

  return `\x1b[2J\x1b[H${normNext.replace(/\n/g, "\r\n")}`;
}

export class NodeAgent {
  public readonly identity: NodeIdentity;
  public readonly browser: BrowserBridge;
  public readonly desktopCua: DesktopCuaBridge;
  public readonly mobileCua: MobileCuaBridge;
  public readonly acpWarmPool: AcpWarmPool;
  private readonly acpWarmPoolExplicitlyConfigured: boolean;
  private readonly warmPoolEligibleProviders = new Set<string>();
  private readonly browserProfilesDir: string;
  private readonly browserExtraBinDirs: string[];
  private readonly browserExplicitlyConfigured: boolean;
  private pty: HerdrPtyRuntime | null;
  private readonly herdrExplicitlyInjected: boolean;
  private readonly herdrStatusWatcher: HerdrStatusWatcher | null;
  private readonly interactivePty: InteractivePtyManager;
  private readonly unsubscribeInteractivePtyStatus: () => void;
  private readonly ptySubscriptions = new Map<string, () => void>();
  private readonly herdrPollTimers = new Map<string, { timer: NodeJS.Timeout; lastSnapshot: string }>();
  private readonly activeBrowserStreamViewers = new Map<
    string,
    { profileId: string; viewerId: string }
  >();
  private readonly adapters = new Map<string, AcpProviderAdapter>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  /** Maps native ACP session IDs back to Hub session IDs for out-of-band `session.native_meta` forwarding. */
  private readonly nativeRefToSessionId = new Map<string, string>();
  /** Tracks last known permission level per Hub session ID so `session.set_config_option` enforces L0 fail-closed. */
  private readonly sessionPermissionLevels = new Map<string, PermissionLevel>();
  /** Tracks per-nativeSessionRef poolKey parameters (`additionalReadDirs`) so `session.fork` reuses the exact warm worker pool. */
  private readonly nativeRefPoolContext = new Map<
    string,
    { additionalReadDirs?: string[] }
  >();
  /** Providers that have already reported live native capabilities in this NodeAgent lifetime. */
  private readonly probedNativeProviders = new Set<string>();
  /** Providers that have already had their single bounded timeout retry scheduled. */
  private readonly retriedProbeProviders = new Set<string>();
  private readonly probeRetryTimers = new Set<NodeJS.Timeout>();
  private readonly probeRetryPromises = new Set<Promise<void>>();
  private readonly probeProvidersOnStartup: boolean;
  private readonly providerProbeTimeoutMs: number;
  private readonly providerProbeConcurrency: number;
  private readonly providerProbeRetryDelayMs: number;
  private readonly prewarmProvidersOnStartup: boolean;
  private bootPrewarmTriggered = false;
  private bootPrewarmPromise: Promise<void> | null = null;
  private probeInFlight = false;
  private probeAbortController: AbortController | null = null;
  private probePromise: Promise<void> | null = null;
  /** Bounded offline durable event buffer per run, surviving temporary Hub WS disconnects & restarts. */
  private readonly bufferedRuns = new Map<string, PendingFlushRunState>();
  private nextBufferId = 1;
  private readonly inflightRegisterBufferIds = new Set<number>();
  private readonly inflightRegisterApprovalIds = new Set<string>();
  /** Highest generation established by `session.cancel` per session, fencing stale late `session.run_turn` RPCs. */
  private readonly fencedGenerations = new Map<string, number>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  /** Lightweight per-session in-memory `allow_session` cache (cleared on session close/delete/restart). */
  private readonly sessionAllowedRules = new Map<string, Set<string>>();
  private readonly allowedRoots: string[];
  private readonly workspaceRoots: string[];
  private readonly readOnlyRoots: string[];
  private readonly sandboxPolicy: NodeSandboxAllowlistOptions;
  private readonly acpPermissionPolicy: AcpPermissionPolicy;
  private readonly staticMcpServers: McpServerConfig[];
  private readonly name: string;
  private readonly agentVersion: string;
  private readonly hubWsUrl: string;
  private readonly enrollToken?: string;
  private readonly profileRootDir?: string;
  private readonly providerConfigs = new Map<string, AcpServerLaunchConfig>();
  private readonly capabilitiesOverride?: Partial<NodeCapabilities>;
  private readonly heartbeatIntervalMs: number;
  private readonly pingIntervalMs: number;
  private readonly maxMissedPongs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly approvalTimeoutMs: number;
  private readonly offlineBufferTtlMs: number;
  private readonly maxPolicyRecoveriesPerTurn: number;
  private readonly onHandoverDrainComplete?: () => void | Promise<void>;
  private readonly mcpSchemaGcIntervalMs: number;
  private readonly mcpSchemaGcTtlMs: number;
  private mcpSchemaGcTimer: NodeJS.Timeout | null = null;
  private readonly artifactCacheDir: string;
  private readonly artifactCacheGcIntervalMs: number;
  private readonly artifactCacheGcTtlMs: number;
  private readonly artifactCacheMaxBytes: number;
  private artifactCacheGcTimer: NodeJS.Timeout | null = null;
  private pendingHandoverTakeover: boolean;
  private drainingForHandover = false;
  private handoverDrainCompleting = false;
  private handoverDrainTimer: NodeJS.Timeout | null = null;

  private ws: WebSocket | null = null;
  private registerTimer: NodeJS.Timeout | null = null;
  private shutdownAbort = new AbortController();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastCpuSample: CpuTimesSnapshot | null = readCpuTimesSnapshot();
  private pingTimer: NodeJS.Timeout | null = null;
  private missedPongs = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private registered = false;
  private doctorSyncInFlight = false;
  private readonly cliUpdatesInFlight = new Set<string>();
  private readonly cliVersionsOptions?: Partial<ProbeLocalCliVersionsOptions>;
  private readonly cliUpdateOptions?: Partial<RunLocalCliUpdateOptions>;
  private readonly providerQuotaOptions?: Partial<ProbeNodeProviderQuotaOptions>;
  private latestCapabilities: NodeCapabilities | null = null;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(opts: NodeAgentOptions) {
    this.identity = opts.identity ?? loadOrCreateNodeIdentity(opts.nodeId, opts.keyDir);
    this.name = opts.name ?? opts.nodeId;
    this.agentVersion = opts.agentVersion?.trim() || NODE_AGENT_VERSION;
    this.hubWsUrl = opts.hubWsUrl;
    this.enrollToken = opts.enrollToken?.trim() || undefined;
    this.profileRootDir = opts.profileRootDir;
    this.allowedRoots = opts.allowedRoots ?? [];
    const explicitWorkspaceRoots = (opts.workspaceRoots ?? []).map((r) => r.trim()).filter(Boolean);
    const explicitAllowedRoots = this.allowedRoots.map((r) => r.trim()).filter(Boolean);
    this.workspaceRoots =
      explicitWorkspaceRoots.length > 0
        ? explicitWorkspaceRoots
        : explicitAllowedRoots.length > 0
          ? explicitAllowedRoots
          : opts.profileRootDir?.trim()
            ? [join(opts.profileRootDir.trim(), "workspaces")]
            : [];
    this.readOnlyRoots = opts.readOnlyRoots ?? [];
    this.sandboxPolicy = {
      allowedDomains: [...(opts.sandbox?.allowedDomains ?? [])],
      allowWriteDirs: [...(opts.sandbox?.allowWriteDirs ?? [])],
    };
    this.acpPermissionPolicy = opts.acpPermissionPolicy ?? "auto_l1";
    this.staticMcpServers = [...(opts.mcpServers ?? [])];
    this.capabilitiesOverride = opts.capabilitiesOverride;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 10_000;
    this.pingIntervalMs = opts.pingIntervalMs ?? 15_000;
    this.maxMissedPongs = Math.max(1, opts.maxMissedPongs ?? 2);
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 10_000;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? 200;
    this.approvalTimeoutMs = Math.max(50, opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
    this.offlineBufferTtlMs = Math.max(1_000, opts.offlineBufferTtlMs ?? DEFAULT_OFFLINE_BUFFER_TTL_MS);
    const rawMaxPolicyRecoveries = opts.maxPolicyRecoveriesPerTurn;
    this.maxPolicyRecoveriesPerTurn =
      typeof rawMaxPolicyRecoveries === "number" && Number.isFinite(rawMaxPolicyRecoveries)
        ? Math.max(0, Math.min(3, Math.trunc(rawMaxPolicyRecoveries)))
        : 2;
    this.pendingHandoverTakeover = Boolean(opts.handoverTakeover);
    this.onHandoverDrainComplete = opts.onHandoverDrainComplete;
    this.mcpSchemaGcIntervalMs =
      typeof opts.mcpSchemaGcIntervalMs === "number" &&
      Number.isFinite(opts.mcpSchemaGcIntervalMs) &&
      opts.mcpSchemaGcIntervalMs >= 0
        ? Math.trunc(opts.mcpSchemaGcIntervalMs)
        : DEFAULT_MCP_SCHEMA_GC_INTERVAL_MS;
    this.mcpSchemaGcTtlMs =
      typeof opts.mcpSchemaGcTtlMs === "number" &&
      Number.isFinite(opts.mcpSchemaGcTtlMs) &&
      opts.mcpSchemaGcTtlMs >= 0
        ? Math.trunc(opts.mcpSchemaGcTtlMs)
        : DEFAULT_MCP_SCHEMA_GC_TTL_MS;
    this.artifactCacheDir = resolve(
      opts.artifactCacheDir?.trim() || resolveDefaultArtifactCacheDir(opts.profileRootDir),
    );
    this.artifactCacheGcIntervalMs =
      typeof opts.artifactCacheGcIntervalMs === "number" &&
      Number.isFinite(opts.artifactCacheGcIntervalMs) &&
      opts.artifactCacheGcIntervalMs >= 0
        ? Math.trunc(opts.artifactCacheGcIntervalMs)
        : DEFAULT_ARTIFACT_CACHE_GC_INTERVAL_MS;
    this.artifactCacheGcTtlMs =
      typeof opts.artifactCacheGcTtlMs === "number" &&
      Number.isFinite(opts.artifactCacheGcTtlMs) &&
      opts.artifactCacheGcTtlMs >= 0
        ? Math.trunc(opts.artifactCacheGcTtlMs)
        : DEFAULT_ARTIFACT_CACHE_TTL_MS;
    this.artifactCacheMaxBytes =
      typeof opts.artifactCacheMaxBytes === "number" &&
      Number.isFinite(opts.artifactCacheMaxBytes) &&
      opts.artifactCacheMaxBytes >= 0
        ? Math.trunc(opts.artifactCacheMaxBytes)
        : DEFAULT_ARTIFACT_CACHE_MAX_BYTES;
    this.cliVersionsOptions = opts.cliVersionsOptions;
    this.cliUpdateOptions = opts.cliUpdateOptions;
    this.providerQuotaOptions = opts.providerQuotaOptions;
    this.probeProvidersOnStartup = opts.probeProvidersOnStartup ?? true;
    this.prewarmProvidersOnStartup = opts.prewarmProvidersOnStartup ?? true;
    this.providerProbeTimeoutMs = Math.max(
      50,
      Math.trunc(opts.providerProbeTimeoutMs ?? DEFAULT_PROVIDER_PROBE_TIMEOUT_MS),
    );
    this.providerProbeConcurrency = Math.max(
      1,
      Math.min(8, Math.trunc(opts.providerProbeConcurrency ?? DEFAULT_PROVIDER_PROBE_CONCURRENCY)),
    );
    this.providerProbeRetryDelayMs = Math.max(
      0,
      Math.trunc(opts.providerProbeRetryDelayMs ?? DEFAULT_PROVIDER_PROBE_RETRY_DELAY_MS),
    );
    if (opts.acpWarmPool instanceof AcpWarmPool) {
      this.acpWarmPool = opts.acpWarmPool;
      this.acpWarmPoolExplicitlyConfigured = true;
    } else {
      this.acpWarmPoolExplicitlyConfigured = opts.acpWarmPool !== undefined;
      this.acpWarmPool = new AcpWarmPool({
        enabled: opts.acpWarmPool?.enabled ?? true,
        maxIdlePerProvider:
          opts.acpWarmPool?.maxIdlePerProvider ?? DEFAULT_WARM_POOL_MAX_IDLE_PER_PROVIDER,
        idleTtlMs: opts.acpWarmPool?.idleTtlMs ?? DEFAULT_WARM_POOL_IDLE_TTL_MS,
      });
    }
    this.browser = opts.browserBridge ?? new BrowserBridge(opts.browserOptions);
    this.browser.setSecurityGuards({
      validateUploadFiles: (files) =>
        validateBrowserUploadFiles(files, {
          allowedRoots: this.allowedRoots,
          browserProfilesDir: this.browserProfilesDir,
          profileRootDir: this.profileRootDir,
        }),
      validateDownloadSavePath: (savePath) =>
        validateBrowserDownloadSavePath(savePath, {
          allowedRoots: this.allowedRoots,
          browserProfilesDir: this.browserProfilesDir,
          profileRootDir: this.profileRootDir,
        }),
    });
    this.desktopCua =
      opts.desktopCuaBridge ??
      new DesktopCuaBridge({
        policy: opts.desktopCuaPolicy,
        helperPath: opts.desktopCuaHelperPath,
        profileRootDir: opts.profileRootDir,
      });
    this.mobileCua =
      opts.mobileCuaBridge ??
      new MobileCuaBridge({
        policy: opts.mobileCuaPolicy,
        backend: opts.mobileCuaBackend,
      });
    this.browserProfilesDir = resolveBridgeProfilesDir(this.browser, opts.browserOptions);
    this.browserExtraBinDirs = [...(opts.browserOptions?.extraBinDirs ?? [])];
    this.browserExplicitlyConfigured = Boolean(
      opts.browserBridge || opts.browserOptions?.binaryPath !== undefined,
    );
    this.herdrExplicitlyInjected = Boolean(opts.herdrRuntime);
    this.pty =
      opts.herdrRuntime ??
      (findExecutableOnPath("hc") || findExecutableOnPath("herdr-core")
        ? new HerdrPtyRuntime()
        : null);
    this.interactivePty = opts.interactivePty ?? new InteractivePtyManager(opts.interactivePtyOptions);
    this.unsubscribeInteractivePtyStatus = this.interactivePty.onStatusChange((evt) => {
      if (!this.isConnected) return;
      this.sendJson({
        jsonrpc: "2.0",
        priority: "normal",
        method: "pty.status_snapshot",
        params: {
          nodeId: this.identity.nodeId,
          timestamp: Date.now(),
          terminals: [evt.entry],
          delta: true,
        },
      });
    });
    this.herdrStatusWatcher =
      opts.herdrStatusWatcher ??
      (opts.herdrStatusWatcherOptions?.enabled === false
        ? null
        : new HerdrStatusWatcher({
            nodeId: this.identity.nodeId,
            runtime: () => this.pty,
            onSnapshot: (snapshot) => {
              if (!this.isConnected) return;
              if (snapshot.delta) {
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "normal",
                  method: "pty.status_snapshot",
                  params: snapshot,
                });
                return;
              }
              this.sendJson({
                jsonrpc: "2.0",
                priority: "normal",
                method: "pty.status_snapshot",
                params: {
                  ...snapshot,
                  terminals: this.mergeTerminalStatusEntries(snapshot.terminals),
                  delta: false,
                },
              });
            },
            ...(opts.herdrStatusWatcherOptions?.activePollMs !== undefined
              ? { activePollMs: opts.herdrStatusWatcherOptions.activePollMs }
              : {}),
            ...(opts.herdrStatusWatcherOptions?.idlePollMs !== undefined
              ? { idlePollMs: opts.herdrStatusWatcherOptions.idlePollMs }
              : {}),
            ...(opts.herdrStatusWatcherOptions?.heartbeatSyncMs !== undefined
              ? { heartbeatSyncMs: opts.herdrStatusWatcherOptions.heartbeatSyncMs }
              : {}),
            ...(opts.herdrStatusWatcherOptions?.snippetLines !== undefined
              ? { snippetLines: opts.herdrStatusWatcherOptions.snippetLines }
              : {}),
            ...(opts.herdrStatusWatcherOptions?.maxSnippetChars !== undefined
              ? { maxSnippetChars: opts.herdrStatusWatcherOptions.maxSnippetChars }
              : {}),
          }));

    for (const cfg of opts.providers ?? []) {
      this.registerProvider(cfg);
    }
  }

  private isEmbeddedPiProvider(cfg: AcpServerLaunchConfig): boolean {
    const idLower = cfg.id.trim().toLowerCase();
    return (
      idLower === "pi-acp" ||
      idLower === "nous-pi-acp" ||
      idLower.startsWith("pi-acp") ||
      /(?:^|[\\/])pi-acp(?:[\\/.-]|$)/i.test(cfg.command) ||
      (cfg.args ?? []).some((arg) => /(?:^|[\\/])pi-acp(?:[\\/.-]|$)/i.test(arg))
    );
  }

  private isTestMockProvider(cfg: AcpServerLaunchConfig): boolean {
    const idLower = cfg.id.trim().toLowerCase();
    if (/^(?:mock|fake|stub|test)(?:[-_]|$)/i.test(idLower)) {
      return true;
    }
    if (
      (cfg.args ?? []).some((arg) =>
        /(?:mock|fake|stub|fixture)[^\\/]*\.(?:[cm]?js|ts)$/i.test(arg),
      )
    ) {
      return true;
    }
    return false;
  }

  private isWarmPoolEligibleProvider(cfg: AcpServerLaunchConfig): boolean {
    // Embedded pi-acp is a lightweight local launcher; never allocate warm external ACP slots for it.
    if (this.isEmbeddedPiProvider(cfg)) {
      return false;
    }
    // Skip test mock providers by default unless warmPool was explicitly configured/injected.
    if (!this.acpWarmPoolExplicitlyConfigured && this.isTestMockProvider(cfg)) {
      return false;
    }
    return true;
  }

  /**
   * Non-blocking boot prewarm of eligible external ACP providers right after initial Hub
   * registration ACK so the very first turn after node startup/restart hits a warm process.
   * Skips embedded `pi-acp` and test mock/fake providers, and respects `this.shutdownAbort.signal`.
   */
  public prewarmDefaultProvidersOnStartup(): Promise<void> {
    if (
      this.bootPrewarmTriggered ||
      !this.prewarmProvidersOnStartup ||
      this.drainingForHandover ||
      this.stopped ||
      this.shutdownAbort.signal.aborted ||
      !this.acpWarmPool.isEnabled ||
      this.warmPoolEligibleProviders.size === 0
    ) {
      return this.bootPrewarmPromise ?? Promise.resolve();
    }
    this.bootPrewarmTriggered = true;

    const prewarmCwd =
      this.workspaceRoots.find((rootDir) => {
        try {
          return existsSync(rootDir);
        } catch {
          return false;
        }
      }) ?? process.cwd();

    const tasks: Promise<boolean>[] = [];
    for (const providerId of [...this.warmPoolEligibleProviders]) {
      if (this.stopped || this.shutdownAbort.signal.aborted) break;
      const cfg = this.providerConfigs.get(providerId);
      const adapter = this.adapters.get(providerId);
      if (!cfg || !adapter) continue;
      if (this.isEmbeddedPiProvider(cfg) || this.isTestMockProvider(cfg)) {
        continue;
      }
      tasks.push(
        adapter
          .prewarm({
            cwd: prewarmCwd,
            neutralCwd: true,
            sandbox: null,
            permissionMode: "full_access",
            signal: this.shutdownAbort.signal,
          })
          .catch(() => false),
      );
    }

    if (tasks.length === 0) {
      return Promise.resolve();
    }

    const run = Promise.allSettled(tasks)
      .then(() => undefined)
      .finally(() => {
        if (this.bootPrewarmPromise === run) {
          this.bootPrewarmPromise = null;
        }
      });
    this.bootPrewarmPromise = run;
    return run;
  }

  /**
   * Returns lightweight, secret-free Warm ACP Process Pool diagnostics counters.
   */
  public getAcpWarmPoolStats(): AcpWarmPoolDiagnostics {
    const stats = this.acpWarmPool.getStats();
    const effectiveEnabled =
      stats.enabled &&
      !stats.disposed &&
      (this.acpWarmPoolExplicitlyConfigured || this.warmPoolEligibleProviders.size > 0);
    return {
      enabled: effectiveEnabled,
      hits: stats.hits,
      misses: stats.misses,
      idleSlots: stats.idleCount,
      inFlightPrewarms: stats.inFlightPrewarms,
      prewarmSuccesses: stats.prewarmSuccesses,
      prewarmFailures: stats.prewarmFailures,
    };
  }

  public registerProvider(cfg: AcpServerLaunchConfig): void {
    this.providerConfigs.set(cfg.id, cfg);
    const eligibleForWarmPool = this.isWarmPoolEligibleProvider(cfg) && this.acpWarmPool.isEnabled;
    if (eligibleForWarmPool) {
      this.warmPoolEligibleProviders.add(cfg.id);
    } else {
      this.warmPoolEligibleProviders.delete(cfg.id);
    }
    const adapter = eligibleForWarmPool
      ? new AcpProviderAdapter(cfg, { warmPool: this.acpWarmPool })
      : new AcpProviderAdapter(cfg);
    adapter.setNativeMetaListener(({ nativeSessionRef, snapshot }) => {
      if (
        snapshot.availableCommands.length > 0 ||
        snapshot.availableModes.length > 0 ||
        snapshot.extraConfigOptions.length > 0
      ) {
        this.probedNativeProviders.add(cfg.id);
      }
      if (!this.isConnected) return;
      const mappedSessionId = this.nativeRefToSessionId.get(nativeSessionRef);
      this.sendJson({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: this.identity.nodeId,
          ...(mappedSessionId ? { sessionId: mappedSessionId } : {}),
          nativeSessionRef,
          snapshot,
        },
      });
    });
    this.adapters.set(cfg.id, adapter);
  }

  private hasUsefulNativeCapabilities(
    snapshot: ProviderNativeCapabilitiesSnapshot | null | undefined,
  ): snapshot is ProviderNativeCapabilitiesSnapshot {
    return Boolean(
      snapshot &&
        (snapshot.availableCommands.length > 0 ||
          snapshot.availableModes.length > 0 ||
          snapshot.extraConfigOptions.length > 0 ||
          (snapshot.availableModels?.length ?? 0) > 0 ||
          (snapshot.availableEfforts?.length ?? 0) > 0 ||
          snapshot.supportsEffort === false),
    );
  }

  private async probeSingleProviderNativeCapabilities(
    providerId: string,
    adapter: AcpProviderAdapter,
    probeCwd: string,
    parentSignal: AbortSignal,
  ): Promise<"ok" | "timeout" | "failed" | "skipped"> {
    if (this.stopped || parentSignal.aborted || !this.isConnected) {
      return "skipped";
    }
    if (this.probedNativeProviders.has(providerId)) {
      return "skipped";
    }
    if (typeof adapter.probeNativeCapabilities !== "function") {
      return "skipped";
    }
    const existingCached =
      typeof adapter.getCachedNativeCapabilities === "function"
        ? adapter.getCachedNativeCapabilities()
        : null;
    if (this.hasUsefulNativeCapabilities(existingCached)) {
      this.probedNativeProviders.add(providerId);
      return "ok";
    }

    const providerAc = new AbortController();
    let timedOut = false;
    const onParentAbort = () => providerAc.abort();
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      providerAc.abort();
    }, this.providerProbeTimeoutMs);
    timeoutTimer.unref?.();

    try {
      const snapshot = await adapter.probeNativeCapabilities({
        cwd: probeCwd,
        signal: providerAc.signal,
      });
      if (this.hasUsefulNativeCapabilities(snapshot)) {
        this.probedNativeProviders.add(providerId);
        if (this.isConnected && !this.stopped && !parentSignal.aborted) {
          this.sendJson({
            jsonrpc: "2.0",
            priority: "normal",
            method: "session.native_meta",
            params: {
              nodeId: this.identity.nodeId,
              snapshot,
            },
          });
        }
        return "ok";
      }
      return timedOut ? "timeout" : "failed";
    } catch {
      // Non-fatal: unauthenticated or unavailable CLIs fall back cleanly
      return timedOut ? "timeout" : "failed";
    } finally {
      clearTimeout(timeoutTimer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Non-blocking zero-token background probe of registered ACP providers after Hub registration.
   * Probes providers concurrently with bounded parallelism so one slow/broken CLI never stalls
   * sibling providers, schedules one bounded retry for timed-out providers, skips already-probed
   * providers, and aborts cleanly on `stop()`.
   */
  public probeProvidersNativeCapabilitiesInBackground(): Promise<void> {
    if (this.probeInFlight || this.stopped || !this.isConnected) {
      return this.probePromise ?? Promise.resolve();
    }
    const probeAc = new AbortController();
    this.probeAbortController = probeAc;
    this.probeInFlight = true;

    const run = (async () => {
      const probeCwd =
        this.workspaceRoots.find((rootDir) => {
          try {
            return existsSync(rootDir);
          } catch {
            return false;
          }
        }) ?? process.cwd();
      const entries = [...this.adapters.entries()];
      if (entries.length === 0) return;

      const concurrency = Math.min(this.providerProbeConcurrency, entries.length);
      let nextIdx = 0;

      const worker = async (): Promise<void> => {
        while (nextIdx < entries.length) {
          if (this.stopped || probeAc.signal.aborted || !this.isConnected) {
            return;
          }
          const currentIdx = nextIdx;
          nextIdx += 1;
          const [providerId, adapter] = entries[currentIdx]!;
          const outcome = await this.probeSingleProviderNativeCapabilities(
            providerId,
            adapter,
            probeCwd,
            probeAc.signal,
          );
          if (
            outcome === "timeout" &&
            !this.stopped &&
            !probeAc.signal.aborted &&
            this.isConnected &&
            !this.probedNativeProviders.has(providerId) &&
            !this.retriedProbeProviders.has(providerId)
          ) {
            this.retriedProbeProviders.add(providerId);
            const retryTimer = setTimeout(() => {
              this.probeRetryTimers.delete(retryTimer);
              if (
                this.stopped ||
                this.shutdownAbort.signal.aborted ||
                !this.isConnected ||
                this.probedNativeProviders.has(providerId)
              ) {
                return;
              }
              const latestAdapter = this.adapters.get(providerId);
              if (!latestAdapter) return;
              const retryPromise = this.probeSingleProviderNativeCapabilities(
                providerId,
                latestAdapter,
                probeCwd,
                this.shutdownAbort.signal,
              )
                .then(() => undefined)
                .catch(() => undefined)
                .finally(() => {
                  this.probeRetryPromises.delete(retryPromise);
                });
              this.probeRetryPromises.add(retryPromise);
            }, this.providerProbeRetryDelayMs);
            retryTimer.unref?.();
            this.probeRetryTimers.add(retryTimer);
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    })().finally(() => {
      this.probeInFlight = false;
      if (this.probeAbortController === probeAc) {
        this.probeAbortController = null;
      }
      if (this.probePromise === run) {
        this.probePromise = null;
      }
    });

    this.probePromise = run;
    return run;
  }

  private resolvePiAgentDir(): string | undefined {
    const cfg = this.providerConfigs.get("pi-acp");
    const envDir = cfg?.extraEnv?.PI_CODING_AGENT_DIR?.trim();
    if (envDir) return resolve(envDir);
    const args = cfg?.args ?? [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--agent-dir" && i + 1 < args.length && args[i + 1]?.trim()) {
        return resolve(args[i + 1]!.trim());
      }
      if (a.startsWith("--agent-dir=")) {
        const val = a.slice("--agent-dir=".length).trim();
        if (val) return resolve(val);
      }
    }
    if (this.profileRootDir) {
      return resolve(join(this.profileRootDir, "providers", "pi"));
    }
    return undefined;
  }

  private discoverProviderModels(): Record<string, ProviderModelOption[]> | undefined {
    if (!this.adapters.has("pi-acp")) return undefined;
    const piDir = this.resolvePiAgentDir();
    if (!piDir) return undefined;
    const piModels = discoverPiModelsFromDir(piDir);
    if (piModels.length === 0) return undefined;
    return { "pi-acp": piModels };
  }

  /**
   * Builds per-provider safe execution env/args for `probeNodeProviderQuota` from configured
   * ACP providers (forwarding ONLY proxy & profile-isolation env vars and AGY isolation flags,
   * never API keys, tokens, or Hub/IM secrets).
   */
  private buildProviderQuotaConfigs(): Record<string, ProviderQuotaExecutionConfig> {
    const SAFE_PROXY_AND_ISOLATION_ENV_KEYS = new Set([
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "CODEX_HOME",
      "CLAUDE_CONFIG_DIR",
      "GEMINI_CLI_HOME",
      "PI_CODING_AGENT_DIR",
    ]);
    const out: Record<string, ProviderQuotaExecutionConfig> = {};

    for (const [providerId, cfg] of this.providerConfigs.entries()) {
      const safeEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.extraEnv ?? {})) {
        if (typeof v === "string" && v.length > 0 && SAFE_PROXY_AND_ISOLATION_ENV_KEYS.has(k)) {
          safeEnv[k] = v;
        }
      }

      const safeArgs: string[] = [];
      if (providerId === "agy-acp" || providerId === "antigravity" || providerId === "agy") {
        const rawArgs = cfg.args ?? [];
        for (let i = 0; i < rawArgs.length; i++) {
          const a = rawArgs[i]!;
          if ((a === "--gemini-dir" || a === "--app-data-dir") && rawArgs[i + 1]?.trim()) {
            safeArgs.push(a, rawArgs[i + 1]!.trim());
            i += 1;
          } else if (a.startsWith("--gemini-dir=") || a.startsWith("--app-data-dir=")) {
            const eq = a.indexOf("=");
            const flag = a.slice(0, eq);
            const val = a.slice(eq + 1).trim();
            if (val) safeArgs.push(flag, val);
          }
        }
      }

      if (Object.keys(safeEnv).length === 0 && safeArgs.length === 0) continue;
      const entry: ProviderQuotaExecutionConfig = {
        ...(Object.keys(safeEnv).length > 0 ? { env: safeEnv } : {}),
        ...(safeArgs.length > 0 ? { args: safeArgs } : {}),
      };
      out[providerId] = entry;
      if (providerId === "agy-acp") out.antigravity = entry;
      if (providerId === "codex-acp") out.codex = entry;
      if (providerId === "claude-acp") out.claude = entry;
    }

    return out;
  }

  public listProviders(): string[] {
    return [...this.adapters.keys()];
  }

  public getCapabilities(): NodeCapabilities | null {
    return this.latestCapabilities ? { ...this.latestCapabilities } : null;
  }

  public get isConnected(): boolean {
    return this.registered && this.ws?.readyState === WebSocket.OPEN;
  }

  public listActiveRuns(): ActiveRunReport[] {
    return [...this.activeRuns.values()].map((r) => ({
      runId: r.runId,
      sessionId: r.sessionId,
      generation: r.generation,
      lastEventSeq: r.lastEventSeq,
    }));
  }

  private mergeTerminalStatusEntries(herdrEntries?: readonly TerminalStatusEntry[]): TerminalStatusEntry[] {
    const byAddr = new Map<string, TerminalStatusEntry>();
    for (const entry of this.interactivePty.getTerminalStatusEntries()) {
      byAddr.set(entry.address, entry);
    }
    const herdr = herdrEntries ?? this.herdrStatusWatcher?.getTrackedTerminals() ?? [];
    for (const entry of herdr) {
      byAddr.set(entry.address, entry);
    }
    return [...byAddr.values()];
  }

  private pushMergedTerminalStatusSnapshot(timestamp = Date.now()): boolean {
    if (!this.isConnected) return false;
    this.sendJson({
      jsonrpc: "2.0",
      priority: "normal",
      method: "pty.status_snapshot",
      params: {
        nodeId: this.identity.nodeId,
        timestamp,
        terminals: this.mergeTerminalStatusEntries(),
        delta: false,
      },
    });
    return true;
  }

  /** Triggers an immediate merged (`herdr-core` + built-in PTY) status poll & snapshot push (useful for deterministic E2E tests). */
  public async pollTerminalStatusNow(opts?: { forceFull?: boolean }): Promise<boolean> {
    let emitted = false;
    if (this.herdrStatusWatcher) {
      const res = await this.herdrStatusWatcher.pollOnce(opts);
      emitted = res.emitted;
    }
    if (!emitted && this.isConnected && (opts?.forceFull || this.interactivePty.getTerminalStatusEntries().length > 0)) {
      return this.pushMergedTerminalStatusSnapshot();
    }
    return emitted;
  }

  public pruneStaleMcpSchemaDirs(opts?: {
    ttlMs?: number;
    nowMs?: number;
    logger?: (message: string) => void;
  }): PruneStaleMcpSchemaDirsResult {
    const mcpDirs = deriveProviderMcpSchemaDirs(this.providerConfigs.values());
    const activeServerNames = new Set<string>();
    for (const run of this.activeRuns.values()) {
      activeServerNames.add(buildNousHubMcpServerName(run.sessionId));
      for (const name of run.mcpServerNames) {
        if (name) activeServerNames.add(name);
      }
    }
    for (const srv of this.staticMcpServers) {
      if (srv.name) activeServerNames.add(srv.name);
    }
    return pruneStaleMcpSchemaDirs({
      mcpDirs,
      activeServerNames,
      ttlMs: opts?.ttlMs ?? this.mcpSchemaGcTtlMs,
      nowMs: opts?.nowMs,
      logger: opts?.logger,
    });
  }

  private runMcpSchemaGcSafe(): void {
    try {
      this.pruneStaleMcpSchemaDirs();
    } catch {
      // Best-effort GC must never disrupt startup, periodic ticks, or provider turns.
    }
  }

  private startMcpSchemaGc(): void {
    this.runMcpSchemaGcSafe();
    if (this.mcpSchemaGcTimer) {
      clearInterval(this.mcpSchemaGcTimer);
      this.mcpSchemaGcTimer = null;
    }
    if (this.mcpSchemaGcIntervalMs > 0) {
      this.mcpSchemaGcTimer = setInterval(() => {
        if (this.stopped) return;
        this.runMcpSchemaGcSafe();
      }, this.mcpSchemaGcIntervalMs);
      this.mcpSchemaGcTimer.unref?.();
    }
  }

  private stopMcpSchemaGc(): void {
    if (this.mcpSchemaGcTimer) {
      clearInterval(this.mcpSchemaGcTimer);
      this.mcpSchemaGcTimer = null;
    }
  }

  public get artifactCachePath(): string {
    return this.artifactCacheDir;
  }

  public pruneArtifactCache(opts?: {
    ttlMs?: number;
    maxTotalBytes?: number;
    nowMs?: number;
    logger?: (message: string) => void;
  }): PruneArtifactCacheResult {
    return pruneArtifactCache({
      cacheRoot: this.artifactCacheDir,
      ttlMs: opts?.ttlMs ?? this.artifactCacheGcTtlMs,
      maxTotalBytes: opts?.maxTotalBytes ?? this.artifactCacheMaxBytes,
      nowMs: opts?.nowMs,
      logger: opts?.logger,
    });
  }

  private runArtifactCacheGcSafe(): void {
    try {
      this.pruneArtifactCache();
    } catch {
      // Best-effort GC must never disrupt startup, periodic ticks, or provider turns.
    }
  }

  private startArtifactCacheGc(): void {
    try {
      mkdirSync(this.artifactCacheDir, { recursive: true, mode: 0o700 });
    } catch {
      // Best-effort cache dir pre-creation so OS sandbox read mounts succeed immediately
    }
    this.runArtifactCacheGcSafe();
    if (this.artifactCacheGcTimer) {
      clearInterval(this.artifactCacheGcTimer);
      this.artifactCacheGcTimer = null;
    }
    if (this.artifactCacheGcIntervalMs > 0) {
      this.artifactCacheGcTimer = setInterval(() => {
        if (this.stopped) return;
        this.runArtifactCacheGcSafe();
      }, this.artifactCacheGcIntervalMs);
      this.artifactCacheGcTimer.unref?.();
    }
  }

  private stopArtifactCacheGc(): void {
    if (this.artifactCacheGcTimer) {
      clearInterval(this.artifactCacheGcTimer);
      this.artifactCacheGcTimer = null;
    }
  }

  public async start(waitForConnectedMs = 10_000): Promise<void> {
    this.stopped = false;
    if (this.shutdownAbort.signal.aborted) {
      this.shutdownAbort = new AbortController();
    }
    this.startMcpSchemaGc();
    this.startArtifactCacheGc();
    this.browser.startIdleReaper();
    this.connectSocket();
    await this.waitUntilConnected(waitForConnectedMs);
  }

  public waitUntilConnected(timeoutMs = 10_000): Promise<void> {
    if (this.isConnected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error(`NodeAgent ${this.identity.nodeId} failed to connect within ${timeoutMs}ms`));
      }, timeoutMs);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.readyWaiters.push(waiter);
    });
  }

  private detachPtyStream(name: string): void {
    const unsub = this.ptySubscriptions.get(name);
    if (unsub) {
      unsub();
      this.ptySubscriptions.delete(name);
    }
    const poller = this.herdrPollTimers.get(name);
    if (poller) {
      clearInterval(poller.timer);
      this.herdrPollTimers.delete(name);
    }
  }

  private detachAllPtyStreams(): void {
    for (const name of [...this.ptySubscriptions.keys(), ...this.herdrPollTimers.keys()]) {
      this.detachPtyStream(name);
    }
  }

  private detachAllBrowserStreams(): void {
    const entries = [...this.activeBrowserStreamViewers.values()];
    this.activeBrowserStreamViewers.clear();
    for (const entry of entries) {
      void this.browser.stopStream(entry.profileId, entry.viewerId).catch(() => undefined);
    }
  }

  private rejectPendingApprovals(predicate?: (entry: PendingApprovalEntry) => boolean): void {
    for (const [approvalId, entry] of [...this.pendingApprovals.entries()]) {
      if (predicate && !predicate(entry)) continue;
      this.pendingApprovals.delete(approvalId);
      clearTimeout(entry.timer);
      entry.settle("reject");
    }
  }

  public isDrainingForHandover(): boolean {
    return this.drainingForHandover;
  }

  /**
   * Transitions this NodeAgent into graceful handover drain mode (idempotent):
   * - Rejects new `session.run_turn` RPCs with retryable `NODE_DRAINING_FOR_HANDOVER`
   * - Disables new `acpWarmPool` prewarming and disposes idle warm slots without aborting active runs
   * - Uses `handoverRole: "draining"` on any WS reconnect while draining
   * - Cleanly closes WS (`1000`, `"handover_drain_complete"`), calls `stop()`, and invokes
   *   `onHandoverDrainComplete` as soon as `activeRuns` reaches 0 and terminal events are flushed.
   */
  public enterDrainHandover(
    opts: { reason?: string; drainTimeoutMs?: number } = {},
    internalOpts: { deferCompleteUntilAfterReply?: boolean } = {},
  ): NodeEnterDrainHandoverResult {
    this.drainingForHandover = true;
    this.pendingHandoverTakeover = false;

    // Immediately dispose idle warm pool & adapter workers without disturbing active runs
    void this.acpWarmPool.drain().catch(() => undefined);
    for (const adapter of this.adapters.values()) {
      if (typeof adapter.evictIdleWorkers === "function") {
        void adapter.evictIdleWorkers().catch(() => undefined);
      }
    }

    const activeRunIds = [...this.activeRuns.keys()];
    if (
      typeof opts.drainTimeoutMs === "number" &&
      Number.isFinite(opts.drainTimeoutMs) &&
      opts.drainTimeoutMs > 0 &&
      !this.handoverDrainTimer
    ) {
      this.handoverDrainTimer = setTimeout(() => {
        this.handoverDrainTimer = null;
        void this.completeHandoverDrain();
      }, opts.drainTimeoutMs);
    }

    if (
      !internalOpts.deferCompleteUntilAfterReply &&
      activeRunIds.length === 0 &&
      this.bufferedRuns.size === 0
    ) {
      this.scheduleHandoverDrainCompletion();
    }

    return {
      ok: true,
      draining: true,
      activeRunCount: activeRunIds.length,
      activeRunIds,
    };
  }

  private scheduleHandoverDrainCompletion(): void {
    if (this.handoverDrainCompleting || this.stopped) return;
    setTimeout(() => {
      void this.completeHandoverDrain();
    }, 15);
  }

  private maybeCompleteHandoverDrain(): void {
    if (!this.drainingForHandover || this.handoverDrainCompleting || this.stopped) return;
    if (this.activeRuns.size > 0) return;
    // If durable terminal events are still buffered offline awaiting Hub reconnect, wait until flushed
    if (this.bufferedRuns.size > 0) return;
    this.scheduleHandoverDrainCompletion();
  }

  private async completeHandoverDrain(): Promise<void> {
    if (this.handoverDrainCompleting || this.stopped) return;
    this.handoverDrainCompleting = true;
    if (this.handoverDrainTimer) {
      clearTimeout(this.handoverDrainTimer);
      this.handoverDrainTimer = null;
    }

    // Briefly wait for any queued WS frames (e.g. terminal `done`/`error` event) to flush
    const currentWs = this.ws;
    if (currentWs && currentWs.readyState === WebSocket.OPEN) {
      const flushDeadline = Date.now() + 200;
      while (
        currentWs.readyState === WebSocket.OPEN &&
        currentWs.bufferedAmount > 0 &&
        Date.now() < flushDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      if (this.ws === currentWs && currentWs.readyState === WebSocket.OPEN) {
        this.ws = null;
        await new Promise<void>((resolveClose) => {
          const closeTimer = setTimeout(resolveClose, 250);
          closeTimer.unref?.();
          currentWs.once("close", () => {
            clearTimeout(closeTimer);
            resolveClose();
          });
          try {
            currentWs.close(1000, "handover_drain_complete");
          } catch {
            clearTimeout(closeTimer);
            resolveClose();
          }
        });
      }
    }

    await this.stop();
    try {
      await this.onHandoverDrainComplete?.();
    } catch {
      // ignore callback error on clean drain exit
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.handoverDrainTimer) {
      clearTimeout(this.handoverDrainTimer);
      this.handoverDrainTimer = null;
    }
    this.shutdownAbort.abort();
    this.probeAbortController?.abort();
    for (const timer of this.probeRetryTimers) {
      clearTimeout(timer);
    }
    this.probeRetryTimers.clear();
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(new Error(`NodeAgent ${this.identity.nodeId} stopped before connecting`));
    }
    this.stopHeartbeatAndPing();
    this.stopMcpSchemaGc();
    this.stopArtifactCacheGc();
    this.herdrStatusWatcher?.stop();
    this.unsubscribeInteractivePtyStatus();
    this.browser.stopIdleReaper();
    this.detachAllPtyStreams();
    this.activeBrowserStreamViewers.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const completions: Promise<unknown>[] = [];
    for (const run of this.activeRuns.values()) {
      run.abort.abort();
      if (run.completion) completions.push(run.completion);
    }
    this.rejectPendingApprovals();
    this.fencedGenerations.clear();
    this.bufferedRuns.clear();
    this.inflightRegisterBufferIds.clear();
    this.inflightRegisterApprovalIds.clear();
    await this.browser.dispose().catch(() => undefined);
    await this.desktopCua.dispose().catch(() => undefined);
    await this.mobileCua.dispose().catch(() => undefined);
    await this.interactivePty.dispose().catch(() => undefined);
    if (this.ws) {
      const closing = this.ws;
      this.ws = null;
      closing.close();
    }
    this.registered = false;
    if (this.probePromise) {
      await Promise.race([this.probePromise, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (this.probeRetryPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.probeRetryPromises]),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
    if (this.bootPrewarmPromise) {
      await Promise.race([this.bootPrewarmPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (completions.length > 0) {
      await Promise.race([
        Promise.allSettled(completions),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
    await Promise.allSettled([...this.adapters.values()].map((adapter) => adapter.dispose()));
    await this.acpWarmPool.dispose().catch(() => undefined);
  }

  private clearRegisterTimer(): void {
    if (this.registerTimer) {
      clearTimeout(this.registerTimer);
      this.registerTimer = null;
    }
  }

  private stopHeartbeatAndPing(): void {
    this.clearRegisterTimer();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.missedPongs = 0;
  }

  private connectSocket(): void {
    if (this.stopped) return;
    this.clearRegisterTimer();
    const ws = new WebSocket(this.hubWsUrl, {
      handshakeTimeout: this.handshakeTimeoutMs,
      ...(this.enrollToken
        ? { headers: { authorization: `Bearer ${this.enrollToken}` } }
        : {}),
    });
    this.ws = ws;
    this.registered = false;
    this.missedPongs = 0;

    ws.on("open", () => {
      if (this.ws !== ws || this.registered) return;
      this.clearRegisterTimer();
      this.registerTimer = setTimeout(() => {
        if (this.ws === ws && !this.registered) {
          ws.terminate();
        }
      }, this.handshakeTimeoutMs);
    });

    ws.on("pong", () => {
      if (this.ws === ws) {
        this.missedPongs = 0;
      }
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      this.missedPongs = 0;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // Registration error from Hub -> fail handshake cleanly and tear down socket for reconnect
      if (msg.id === "register-handshake" && "error" in msg) {
        this.clearRegisterTimer();
        const errObj = msg.error as { message?: unknown } | undefined;
        const errMsg =
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : "Node registration handshake rejected by Hub";
        if (this.readyWaiters.length > 0 && /4003|auth|enroll|forbidden|unauthorized/i.test(errMsg)) {
          for (const waiter of this.readyWaiters.splice(0)) {
            waiter.reject(new Error(`NodeAgent ${this.identity.nodeId} registration error: ${errMsg}`));
          }
        }
        ws.close(1011, "register-handshake error");
        return;
      }

      // Registration ACK
      if (msg.id === "register-handshake" && "result" in msg) {
        this.clearRegisterTimer();
        this.registered = true;
        this.reconnectAttempt = 0;
        // Reset initial handover takeover flag after the first successful register handshake
        this.pendingHandoverTakeover = false;
        for (const adapter of this.adapters.values()) {
          const cached =
            typeof adapter.getCachedNativeCapabilities === "function"
              ? adapter.getCachedNativeCapabilities()
              : null;
          if (cached) {
            this.sendJson({
              jsonrpc: "2.0",
              priority: "normal",
              method: "session.native_meta",
              params: {
                nodeId: this.identity.nodeId,
                snapshot: cached,
              },
            });
          }
        }
        if (this.probeProvidersOnStartup && !this.drainingForHandover) {
          void this.probeProvidersNativeCapabilitiesInBackground();
        }
        if (
          this.prewarmProvidersOnStartup &&
          !this.drainingForHandover &&
          this.acpWarmPool.isEnabled &&
          this.warmPoolEligibleProviders.size > 0
        ) {
          void this.prewarmDefaultProvidersOnStartup();
        }
        // Hub has already processed all buffered events embedded in `node.register` before
        // running `reconcileNodeRuns()`, so remove those acknowledged entries from the buffer.
        this.ackInflightRegisterBufferedEvents();
        const reportedApprovalIds = new Set(this.inflightRegisterApprovalIds);
        this.inflightRegisterApprovalIds.clear();
        const reconcile = (
          msg.result as
            | {
                reconcile?: {
                  retiredRunIds?: string[];
                  staleRunsToCancel?: Array<{ runId: string }>;
                };
              }
            | undefined
        )?.reconcile;
        if (reconcile) {
          const staleRunIds = new Set<string>(
            reconcile.staleRunsToCancel?.map((s) => s.runId) ?? [],
          );
          const deadRuns = new Set<string>([
            ...(reconcile.retiredRunIds ?? []),
            ...staleRunIds,
          ]);
          if (deadRuns.size > 0) {
            this.rejectPendingApprovals((entry) => deadRuns.has(entry.runId));
            for (const deadRunId of staleRunIds) {
              this.activeRuns.get(deadRunId)?.abort.abort();
            }
            for (const deadRunId of deadRuns) {
              this.bufferedRuns.delete(deadRunId);
            }
          }
        }
        // Flush any approvals created during the register handshake round-trip that were not
        // yet embedded in `node.register.pendingApprovals`.
        for (const [approvalId, entry] of this.pendingApprovals.entries()) {
          if (!reportedApprovalIds.has(approvalId) && this.activeRuns.has(entry.runId)) {
            this.sendJson({
              jsonrpc: "2.0",
              priority: "control",
              method: "policy.approval_request",
              params: entry.request,
            });
          }
        }
        // Flush any remaining buffered durable events (e.g. events emitted during the handshake
        // round-trip or overflow beyond inline register cap) in strict chronological order.
        this.flushRemainingBufferedEvents(ws);
        this.startHeartbeat();
        this.startPingMonitor(ws);
        this.herdrStatusWatcher?.start({ forceFull: true });
        if ((!this.herdrStatusWatcher || !this.pty) && this.interactivePty.getTerminalStatusEntries().length > 0) {
          this.pushMergedTerminalStatusSnapshot();
        }
        for (const waiter of this.readyWaiters.splice(0)) {
          waiter.resolve();
        }
        // If we reconnected in draining mode to flush final buffered events and no active runs remain, complete drain now.
        this.maybeCompleteHandoverDrain();
        return;
      }

      const method = typeof msg.method === "string" ? msg.method : null;
      if (!method) return;

      if (method === "node.challenge") {
        const nonce = (msg.params as { nonce?: string } | undefined)?.nonce;
        if (!nonce) return;
        // Phase 1 (awaiting node.challenge) succeeded; pause registerTimer during local capability
        // probing so slow host probes (e.g. mobile/browser drivers) do not self-terminate a healthy
        // handshake, then re-arm registerTimer when `node.register` is sent.
        this.clearRegisterTimer();
        void this.handleNodeChallenge(ws, nonce).catch(() => {
          if (this.ws === ws) {
            ws.terminate();
          }
        });
        return;
      }

      void this.handleHubRpc(ws, msg.id as string | number | undefined, method, msg.params);
    });

    ws.on("close", (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.registered = false;
      this.inflightRegisterBufferIds.clear();
      this.inflightRegisterApprovalIds.clear();
      this.stopHeartbeatAndPing();
      this.herdrStatusWatcher?.stop();
      this.detachAllPtyStreams();
      this.detachAllBrowserStreams();
      this.mobileCua.stopAllStreams("node_disconnected");
      if (code === 4003) {
        // Fatal auth/enrollment rejection: cannot recover pending approvals on this link
        this.rejectPendingApprovals();
        if (this.readyWaiters.length > 0) {
          const reason = reasonBuf.toString("utf-8") || "Node authentication or enrollment rejected";
          for (const waiter of this.readyWaiters.splice(0)) {
            waiter.reject(new Error(`NodeAgent ${this.identity.nodeId} rejected (4003): ${reason}`));
          }
        }
      }
      if (this.stopped || this.handoverDrainCompleting) {
        this.rejectPendingApprovals();
      } else if (this.drainingForHandover && this.activeRuns.size === 0 && this.bufferedRuns.size === 0) {
        void this.completeHandoverDrain();
      } else {
        this.scheduleReconnect();
      }
    });

    ws.on("error", () => {
      // close event handles reconnect
    });
  }

  private async buildLiveCapabilities(opts?: { refreshDesktopCua?: boolean }): Promise<NodeCapabilities> {
    const [probe, desktopCuaCaps, mobileCuaCaps] = await Promise.all([
      probeBrowserCapabilities({
        ...(this.browserExtraBinDirs.length > 0 ? { extraBinDirs: this.browserExtraBinDirs } : {}),
      }).catch(() => null),
      this.desktopCua
        .capabilities(opts?.refreshDesktopCua ? { refresh: true } : undefined)
        .catch(() => ({
        available: false,
        provider:
          process.platform === "darwin"
            ? ("macos-ax" as const)
            : process.platform === "win32"
              ? ("windows-uia" as const)
              : process.platform === "linux"
                ? ("linux-atspi" as const)
                : ("none" as const),
        backgroundInput: false,
        unavailableReason: "HELPER_UNAVAILABLE" as const,
      })),
      this.mobileCua
        .capabilities(opts?.refreshDesktopCua ? { refresh: true } : undefined)
        .catch(() => ({
          available: false,
          androidAvailable: false,
          iosAvailable: false,
          harmonyAvailable: false,
          adbWireAvailable: false,
          simctlAvailable: false,
          devicectlAvailable: false,
          idbAvailable: false,
          hdcAvailable: false,
          unavailableReason: "DRIVER_UNAVAILABLE" as const,
        })),
    ]);
    const agentBrowserAvailable = this.browserExplicitlyConfigured
      ? this.browser.isAvailable
      : Boolean(probe?.agentBrowser || this.browser.isAvailable);
    const discoveredProviderModels = this.discoverProviderModels();
    const mergedProviderModels =
      discoveredProviderModels || this.capabilitiesOverride?.providerModels
        ? {
            ...(discoveredProviderModels ?? {}),
            ...(this.capabilitiesOverride?.providerModels ?? {}),
          }
        : undefined;
    const capabilities: NodeCapabilities = {
      acpProviders: [...this.adapters.keys()],
      acpWarmPool: this.getAcpWarmPoolStats(),
      herdrCore: Boolean(this.pty),
      agentBrowser: agentBrowserAvailable,
      chromiumAvailable: probe?.chromiumAvailable ?? false,
      hasGraphicalDesktop: this.browser.hasGraphicalDesktop(),
      ...(agentBrowserAvailable && probe?.agentBrowserVersion
        ? { agentBrowserVersion: probe.agentBrowserVersion }
        : {}),
      osSandbox: detectOsSandboxKind(),
      cow: process.platform === "darwin" ? "apfs" : "none",
      desktopCua: desktopCuaCaps,
      mobileCua: mobileCuaCaps,
      providerQuota: true,
      ...this.capabilitiesOverride,
      ...(mergedProviderModels ? { providerModels: mergedProviderModels } : {}),
    };
    this.latestCapabilities = capabilities;
    return capabilities;
  }

  private async handleNodeChallenge(ws: WebSocket, nonce: string): Promise<void> {
    const capabilities = await this.buildLiveCapabilities();
    if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const sig = signNodeChallenge(nonce, this.identity);
    const { bufferedEvents, overflowPendingRuns } = this.prepareRegisterBufferedEvents();
    const activeRuns = this.listActiveRuns();
    const activeRunIds = new Set(activeRuns.map((r) => r.runId));
    for (const pending of overflowPendingRuns) {
      if (!activeRunIds.has(pending.runId)) {
        activeRuns.push(pending);
        activeRunIds.add(pending.runId);
      }
    }

    const pendingApprovals: ApprovalRequest[] = [];
    this.inflightRegisterApprovalIds.clear();
    for (const [approvalId, entry] of this.pendingApprovals.entries()) {
      if (this.activeRuns.has(entry.runId)) {
        pendingApprovals.push(entry.request);
        this.inflightRegisterApprovalIds.add(approvalId);
      }
    }

    const rawTotalMem = totalmem();
    const memoryTotalMb =
      Number.isFinite(rawTotalMem) && rawTotalMem > 0
        ? Math.round(rawTotalMem / (1024 * 1024))
        : undefined;

    this.sendJson({
      jsonrpc: "2.0",
      id: "register-handshake",
      priority: "control",
      method: "node.register",
      params: {
        nodeId: this.identity.nodeId,
        name: this.name,
        platform: currentPlatform(),
        arch: currentArch(),
        publicKey: this.identity.publicKeyPem,
        capabilities,
        allowedRoots: this.allowedRoots,
        readOnlyRoots: this.readOnlyRoots,
        activeRuns,
        ...(bufferedEvents.length > 0 ? { bufferedEvents } : {}),
        ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
        activeBrowserLeases: this.browser.listLeases(),
        challengeSignature: sig,
        agentVersion: this.agentVersion,
        ...(memoryTotalMb !== undefined ? { memoryTotalMb } : {}),
        ...(this.enrollToken ? { enrollToken: this.enrollToken } : {}),
        ...(this.drainingForHandover
          ? { handoverRole: "draining" as const }
          : this.pendingHandoverTakeover
            ? { handoverTakeover: true }
            : {}),
      },
    });
    // Phase 2: enforce handshakeTimeoutMs while waiting for Hub's `register-handshake` ACK.
    this.clearRegisterTimer();
    this.registerTimer = setTimeout(() => {
      if (this.ws === ws && !this.registered) {
        ws.terminate();
      }
    }, this.handshakeTimeoutMs);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay = Math.min(10_000, this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt++;
    // CRITICAL: NEVER call `.unref()` on reconnectTimer! When the WS closes, reconnectTimer is the
    // sole active handle keeping the standalone NodeAgent daemon alive until reconnect succeeds.
    // `stop()` explicitly clears `reconnectTimer` for clean shutdown.
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSocket();
    }, delay);
  }

  private sampleSystemTelemetry(): {
    cpuLoadPct?: number;
    memoryUsedMb?: number;
    memoryTotalMb?: number;
  } {
    let cpuLoadPct: number | undefined;
    const currCpu = readCpuTimesSnapshot();
    const prevCpu = this.lastCpuSample;
    if (currCpu) {
      this.lastCpuSample = currCpu;
    }
    if (currCpu && prevCpu && currCpu.total > prevCpu.total) {
      const totalDelta = currCpu.total - prevCpu.total;
      const idleDelta = Math.max(0, currCpu.idle - prevCpu.idle);
      const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
      if (Number.isFinite(pct)) {
        cpuLoadPct = Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
      }
    } else if (process.platform !== "win32") {
      const [load1m] = loadavg();
      const coreCount = Math.max(1, cpus().length);
      if (typeof load1m === "number" && Number.isFinite(load1m)) {
        cpuLoadPct = Math.round(Math.max(0, Math.min(100, (load1m / coreCount) * 100)) * 10) / 10;
      }
    } else if (currCpu && currCpu.total > 0) {
      const pct = ((currCpu.total - currCpu.idle) / currCpu.total) * 100;
      if (Number.isFinite(pct)) {
        cpuLoadPct = Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
      }
    }

    const totalMem = totalmem();
    const freeMem = freemem();
    const memoryTotalMb =
      Number.isFinite(totalMem) && totalMem > 0
        ? Math.round(totalMem / (1024 * 1024))
        : undefined;
    const memoryUsedMb =
      Number.isFinite(totalMem) && Number.isFinite(freeMem) && totalMem >= freeMem
        ? Math.round((totalMem - freeMem) / (1024 * 1024))
        : Math.round(process.memoryUsage().rss / (1024 * 1024));

    return {
      ...(cpuLoadPct !== undefined ? { cpuLoadPct } : {}),
      ...(Number.isFinite(memoryUsedMb) && memoryUsedMb >= 0 ? { memoryUsedMb } : {}),
      ...(memoryTotalMb !== undefined ? { memoryTotalMb } : {}),
    };
  }

  private sendHeartbeat(): void {
    const telemetry = this.sampleSystemTelemetry();
    const now = Date.now();
    this.sendJson({
      jsonrpc: "2.0",
      priority: "control",
      method: "node.heartbeat",
      params: {
        nodeId: this.identity.nodeId,
        timestamp: now,
        ...(telemetry.cpuLoadPct !== undefined ? { cpuLoadPct: telemetry.cpuLoadPct } : {}),
        ...(telemetry.memoryUsedMb !== undefined ? { memoryUsedMb: telemetry.memoryUsedMb } : {}),
        ...(telemetry.memoryTotalMb !== undefined ? { memoryTotalMb: telemetry.memoryTotalMb } : {}),
        agentVersion: this.agentVersion,
        acpWarmPool: this.getAcpWarmPoolStats(),
        activeRuns: this.listActiveRuns(),
      },
    });

    // Dynamically propagate updated Pi `models.json` metadata when changed at runtime
    if (this.adapters.has("pi-acp") && this.latestCapabilities && this.isConnected) {
      const nextDiscovered = this.discoverProviderModels();
      const prevPi = this.latestCapabilities.providerModels?.["pi-acp"] ?? [];
      const nextPi = nextDiscovered?.["pi-acp"] ?? [];
      if (JSON.stringify(prevPi) !== JSON.stringify(nextPi)) {
        const nextProviderModels: Record<string, ProviderModelOption[]> = {
          ...(this.latestCapabilities.providerModels ?? {}),
        };
        if (nextPi.length > 0) {
          nextProviderModels["pi-acp"] = nextPi;
        } else {
          delete nextProviderModels["pi-acp"];
        }
        const updatedCaps: NodeCapabilities = {
          ...this.latestCapabilities,
          ...(Object.keys(nextProviderModels).length > 0
            ? { providerModels: nextProviderModels }
            : { providerModels: undefined }),
        };
        this.latestCapabilities = updatedCaps;
        this.sendJson({
          jsonrpc: "2.0",
          priority: "control",
          method: "node.capabilities_update",
          params: {
            nodeId: this.identity.nodeId,
            timestamp: now,
            capabilities: updatedCaps,
          },
        });
      }
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.sendHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private startPingMonitor(ws: WebSocket): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.missedPongs = 0;
    if (this.pingIntervalMs <= 0) return;

    this.pingTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPongs >= this.maxMissedPongs) {
        ws.terminate();
        return;
      }
      this.missedPongs++;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private sendJson(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private isDurableSessionEvent(event: SessionEventPush["event"]): boolean {
    return !(
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "step_usage" ||
      event.type === "native_meta" ||
      (event.type === "acp_extension" && event.ephemeral === true)
    );
  }

  private countTotalBufferedEvents(): number {
    let total = 0;
    for (const run of this.bufferedRuns.values()) {
      total += run.events.length;
    }
    return total;
  }

  private pruneExpiredBufferedRuns(now = Date.now()): void {
    for (const [runId, entry] of [...this.bufferedRuns.entries()]) {
      if (entry.events.length === 0) {
        this.bufferedRuns.delete(runId);
        continue;
      }
      if (entry.completedAt !== null && now - entry.completedAt > this.offlineBufferTtlMs) {
        this.bufferedRuns.delete(runId);
      }
    }
  }

  private evictOneBufferedEventFromEntry(entry: PendingFlushRunState): boolean {
    if (entry.events.length === 0) return false;
    const nonTerminalIdx = entry.events.findIndex(
      (item) =>
        item.params.event.type !== "done" &&
        item.params.event.type !== "error" &&
        item.params.event.type !== "usage",
    );
    if (nonTerminalIdx >= 0) {
      entry.events.splice(nonTerminalIdx, 1);
      return true;
    }
    entry.events.shift();
    return true;
  }

  private enqueueDurableSessionEvent(params: SessionEventPush, priority: WirePriority): void {
    const now = Date.now();
    this.pruneExpiredBufferedRuns(now);

    let entry = this.bufferedRuns.get(params.runId);
    if (!entry) {
      while (this.bufferedRuns.size >= MAX_BUFFERED_RUNS) {
        let evicted = false;
        for (const [candidateId, candidate] of this.bufferedRuns.entries()) {
          if (candidate.completedAt !== null) {
            this.bufferedRuns.delete(candidateId);
            evicted = true;
            break;
          }
        }
        if (!evicted) {
          const oldestKey = this.bufferedRuns.keys().next().value;
          if (oldestKey === undefined) break;
          this.bufferedRuns.delete(oldestKey);
        }
      }
      entry = {
        runId: params.runId,
        sessionId: params.sessionId,
        generation: params.generation,
        lastEventSeq: params.seq,
        completedAt: this.activeRuns.has(params.runId) ? null : now,
        events: [],
      };
      this.bufferedRuns.set(params.runId, entry);
    }

    entry.lastEventSeq = Math.max(entry.lastEventSeq, params.seq);
    while (entry.events.length >= MAX_BUFFERED_EVENTS_PER_RUN) {
      if (!this.evictOneBufferedEventFromEntry(entry)) break;
    }

    while (this.countTotalBufferedEvents() >= MAX_TOTAL_BUFFERED_EVENTS) {
      let freed = false;
      for (const [candidateId, candidate] of this.bufferedRuns.entries()) {
        if (candidateId !== params.runId && candidate.completedAt !== null) {
          this.bufferedRuns.delete(candidateId);
          freed = true;
          break;
        }
      }
      if (!freed) {
        for (const candidate of this.bufferedRuns.values()) {
          if (this.evictOneBufferedEventFromEntry(candidate)) {
            freed = true;
            break;
          }
        }
      }
      if (!freed) break;
    }

    entry.events.push({
      bufferId: this.nextBufferId++,
      priority,
      params,
      bufferedAt: now,
    });
  }

  private emitSessionEvent(params: SessionEventPush, priority: WirePriority): void {
    if (!this.isDurableSessionEvent(params.event)) {
      if (this.isConnected) {
        this.sendJson({
          jsonrpc: "2.0",
          priority,
          method: "session.event",
          params,
        });
      }
      return;
    }

    if (this.isConnected && !this.bufferedRuns.has(params.runId)) {
      this.sendJson({
        jsonrpc: "2.0",
        priority,
        method: "session.event",
        params,
      });
      return;
    }

    this.enqueueDurableSessionEvent(params, priority);
  }

  private prepareRegisterBufferedEvents(): {
    bufferedEvents: SessionEventPush[];
    overflowPendingRuns: ActiveRunReport[];
  } {
    this.pruneExpiredBufferedRuns(Date.now());
    this.inflightRegisterBufferIds.clear();

    const allItems: Array<{ run: PendingFlushRunState; item: BufferedSessionEvent }> = [];
    for (const run of this.bufferedRuns.values()) {
      for (const item of run.events) {
        allItems.push({ run, item });
      }
    }
    allItems.sort((a, b) => a.item.bufferId - b.item.bufferId);

    const inlineSlice = allItems.slice(0, MAX_REGISTER_INLINE_BUFFERED_EVENTS);
    const overflowSlice = allItems.slice(MAX_REGISTER_INLINE_BUFFERED_EVENTS);

    for (const entry of inlineSlice) {
      this.inflightRegisterBufferIds.add(entry.item.bufferId);
    }

    const overflowRunMap = new Map<string, ActiveRunReport>();
    for (const entry of overflowSlice) {
      if (!overflowRunMap.has(entry.run.runId)) {
        overflowRunMap.set(entry.run.runId, {
          runId: entry.run.runId,
          sessionId: entry.run.sessionId,
          generation: entry.run.generation,
          lastEventSeq: entry.run.lastEventSeq,
        });
      }
    }

    return {
      bufferedEvents: inlineSlice.map((entry) => entry.item.params),
      overflowPendingRuns: [...overflowRunMap.values()],
    };
  }

  private ackInflightRegisterBufferedEvents(): void {
    if (this.inflightRegisterBufferIds.size === 0) return;
    for (const [runId, run] of [...this.bufferedRuns.entries()]) {
      run.events = run.events.filter((item) => !this.inflightRegisterBufferIds.has(item.bufferId));
      if (run.events.length === 0) {
        this.bufferedRuns.delete(runId);
      }
    }
    this.inflightRegisterBufferIds.clear();
  }

  private flushRemainingBufferedEvents(ws: WebSocket): void {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || !this.registered) return;
    this.pruneExpiredBufferedRuns(Date.now());

    const remaining: Array<{ runId: string; item: BufferedSessionEvent }> = [];
    for (const [runId, run] of this.bufferedRuns.entries()) {
      for (const item of run.events) {
        remaining.push({ runId, item });
      }
    }
    remaining.sort((a, b) => a.item.bufferId - b.item.bufferId);

    const sentIds = new Set<number>();
    for (const { item } of remaining) {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) break;
      try {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            priority: item.priority,
            method: "session.event",
            params: item.params,
          }),
        );
        sentIds.add(item.bufferId);
      } catch {
        break;
      }
    }

    if (sentIds.size > 0) {
      for (const [runId, run] of [...this.bufferedRuns.entries()]) {
        run.events = run.events.filter((item) => !sentIds.has(item.bufferId));
        if (run.events.length === 0) {
          this.bufferedRuns.delete(runId);
        }
      }
    }
  }

  private async handleHubRpc(
    ws: WebSocket,
    id: string | number | undefined,
    method: string,
    params: unknown,
  ): Promise<void> {
    const replyOk = (result: unknown) => {
      if (id !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
    };
    const replyErr = (message: string, code = -32000, data?: Record<string, unknown>) => {
      if (id !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code,
              message,
              ...(data ? { data } : {}),
            },
          }),
        );
      }
    };

    try {
      switch (method) {
        case "node.enter_drain_handover": {
          const parsed = NodeEnterDrainHandoverParamsSchema.parse(params ?? {});
          const result = this.enterDrainHandover(parsed, {
            deferCompleteUntilAfterReply: true,
          });
          replyOk(result);
          if (result.activeRunCount === 0 && this.bufferedRuns.size === 0) {
            this.scheduleHandoverDrainCompletion();
          }
          return;
        }

        case "session.run_turn": {
          if (this.drainingForHandover) {
            replyErr(
              `Node ${this.identity.nodeId} is draining for handover and cannot accept new turns`,
              -32098,
              { errorCode: "NODE_DRAINING_FOR_HANDOVER", retryable: true },
            );
            return;
          }
          const parsed = RunTurnParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          const fencedGen = this.fencedGenerations.get(parsed.sessionId) ?? 0;
          if (parsed.generation < fencedGen) {
            replyOk({ accepted: false, fenced: true, runId: parsed.runId });
            return;
          }
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter) {
            replyErr(`Provider not configured on node ${this.identity.nodeId}: ${parsed.provider}`);
            return;
          }
          if (this.activeRuns.has(parsed.runId)) {
            replyErr(`Duplicate active runId on node ${this.identity.nodeId}: ${parsed.runId}`);
            return;
          }

          const mergedMcpServers = mergeMcpServers(this.staticMcpServers, parsed.mcpServers);
          const abort = new AbortController();
          const runState: ActiveRunState = {
            runId: parsed.runId,
            sessionId: parsed.sessionId,
            provider: parsed.provider,
            generation: parsed.generation,
            abort,
            lastEventSeq: 0,
            mcpServerNames: mergedMcpServers.map((s) => s.name),
          };
          this.activeRuns.set(parsed.runId, runState);

          // Acknowledge launch immediately so Hub marks outbox inflight while streaming asynchronously
          replyOk({ accepted: true, runId: parsed.runId });

          const isManagedWorktree = Boolean(parsed.worktreeId) && existsSync(join(parsed.cwd, ".git"));
          const effectiveAcpPolicy: AcpPermissionPolicy =
            parsed.acpPermissionPolicy ?? adapter.acpPermissionPolicy ?? this.acpPermissionPolicy;
          const effectivePermissionMode = resolveRpcPermissionMode({
            permissionMode: parsed.permissionMode,
            permissionLevel: parsed.permissionLevel,
            acpPermissionPolicy: parsed.acpPermissionPolicy ?? adapter.acpPermissionPolicy,
          });
          const thinkingTimer = new ThinkingTimer();
          const mutatingToolCallIds = new Set<string>();
          const policyRejections: PolicyRejectionRecord[] = [];
          const sandboxSpec = parsed.useSandbox
            ? buildTurnSandboxSpec({
                cwd: parsed.cwd,
                requestedAllowedDomains: parsed.allowedDomains,
                providerAllowWriteDirs: adapter.sandboxAllowWriteDirs,
                providerAllowReadDirs: adapter.sandboxAllowReadDirs,
                providerAllowLocalBinding: adapter.sandboxAllowLocalBinding,
                providerAllowAllUnixSockets: adapter.sandboxAllowAllUnixSockets,
                providerAllowMachLookup: adapter.sandboxAllowMachLookup,
                mcpServers: mergedMcpServers,
                additionalReadDirs: parsed.additionalReadDirs,
                artifactCacheDir: this.artifactCacheDir,
                profileRootDir: this.profileRootDir,
                nodeSandbox: this.sandboxPolicy,
              })
            : null;

          const forwardTurnEvent = (outboundEvent: CanonicalTurnEvent) => {
            runState.lastEventSeq++;
            const isEphemeralEvent =
              outboundEvent.type === "text_delta" ||
              outboundEvent.type === "thinking_delta" ||
              outboundEvent.type === "step_usage" ||
              outboundEvent.type === "native_meta" ||
              (outboundEvent.type === "acp_extension" && outboundEvent.ephemeral === true);
            const wirePriority: WirePriority =
              outboundEvent.type === "native_meta"
                ? "normal"
                : isEphemeralEvent
                  ? "stream"
                  : outboundEvent.type === "done" ||
                      outboundEvent.type === "error" ||
                      outboundEvent.type === "plan_update" ||
                      outboundEvent.type === "subagent_spawn" ||
                      outboundEvent.type === "subagent_progress" ||
                      outboundEvent.type === "subagent_done" ||
                      outboundEvent.type === "subagent_thought" ||
                      outboundEvent.type === "subagent_message" ||
                      outboundEvent.type === "collab_room_event" ||
                      outboundEvent.type === "acp_extension" ||
                      outboundEvent.type === "provider_failover"
                    ? "normal"
                    : "stream";
            this.emitSessionEvent(
              {
                sessionId: parsed.sessionId,
                runId: parsed.runId,
                generation: parsed.generation,
                seq: runState.lastEventSeq,
                event: outboundEvent,
                ...(outboundEvent.type === "done" && isManagedWorktree ? { worktreePath: parsed.cwd } : {}),
              },
              wirePriority,
            );
          };

          const normalizePolicyRejectionFingerprint = (rej: PolicyRejectionRecord): string => {
            const norm = (value: string | undefined) =>
              (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
            return [
              norm(rej.reason),
              norm(rej.toolName),
              norm(rej.matchedPath),
              norm(rej.summary),
            ].join("\0");
          };

          const deduplicatePolicyRejections = (
            items: readonly PolicyRejectionRecord[],
          ): PolicyRejectionRecord[] => {
            const seen = new Set<string>();
            const deduped: PolicyRejectionRecord[] = [];
            for (const item of items) {
              const fp = normalizePolicyRejectionFingerprint(item);
              if (seen.has(fp)) continue;
              seen.add(fp);
              deduped.push(item);
              if (deduped.length >= 10) break;
            }
            return deduped;
          };

          const buildFinalDoneEvent = (
            doneEvent: Extract<CanonicalTurnEvent, { type: "done" }>,
            fallbackNativeSessionRef?: string,
          ): Extract<CanonicalTurnEvent, { type: "done" }> => {
            const finalized = thinkingTimer.finalize();
            const mergedRejections =
              policyRejections.length > 0
                ? deduplicatePolicyRejections([
                    ...(doneEvent.policyRejections ?? []),
                    ...policyRejections,
                  ])
                : doneEvent.policyRejections
                  ? deduplicatePolicyRejections(doneEvent.policyRejections)
                  : undefined;
            const resolvedNativeRef = doneEvent.nativeSessionRef ?? fallbackNativeSessionRef;
            return {
              ...doneEvent,
              ...(resolvedNativeRef ? { nativeSessionRef: resolvedNativeRef } : {}),
              ...(finalized && doneEvent.thinkingText === undefined
                ? {
                    thinkingText: finalized.thinkingText,
                    thinkingDurationMs: finalized.thinkingDurationMs,
                  }
                : {}),
              ...(mergedRejections && mergedRejections.length > 0
                ? { policyRejections: mergedRejections }
                : {}),
            };
          };

          type UsageEvent = Extract<CanonicalTurnEvent, { type: "usage" }>;
          type DoneEvent = Extract<CanonicalTurnEvent, { type: "done" }>;

          const mergeUsageEvents = (
            first: UsageEvent | null,
            second: UsageEvent | null,
          ): UsageEvent | null => {
            if (!first) return second;
            if (!second) return first;
            const inputTokens = first.inputTokens + second.inputTokens;
            const cachedTokens = first.cachedTokens + second.cachedTokens;
            const outputTokens = first.outputTokens + second.outputTokens;
            const uncachedInputTokens =
              first.uncachedInputTokens !== undefined || second.uncachedInputTokens !== undefined
                ? (first.uncachedInputTokens ?? Math.max(0, first.inputTokens - first.cachedTokens)) +
                  (second.uncachedInputTokens ?? Math.max(0, second.inputTokens - second.cachedTokens))
                : undefined;
            const peakCandidates = [first.peakContextTokens, second.peakContextTokens].filter(
              (v): v is number => typeof v === "number",
            );
            const peakContextTokens =
              peakCandidates.length > 0 ? Math.max(...peakCandidates) : undefined;
            const generationMs =
              first.generationMs !== undefined || second.generationMs !== undefined
                ? (first.generationMs ?? 0) + (second.generationMs ?? 0)
                : undefined;
            const ttftMs = first.ttftMs ?? second.ttftMs;
            const firstCost =
              typeof first.costUsd === "number" && Number.isFinite(first.costUsd)
                ? first.costUsd
                : undefined;
            const secondCost =
              typeof second.costUsd === "number" && Number.isFinite(second.costUsd)
                ? second.costUsd
                : undefined;
            const costUsd =
              firstCost !== undefined || secondCost !== undefined
                ? (firstCost ?? 0) + (secondCost ?? 0)
                : undefined;
            return {
              type: "usage",
              inputTokens,
              ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
              cachedTokens,
              outputTokens,
              ...(peakContextTokens !== undefined ? { peakContextTokens } : {}),
              ...(generationMs !== undefined ? { generationMs } : {}),
              ...(ttftMs !== undefined ? { ttftMs } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
            };
          };

          const buildPolicyRejectionRecoveryPrompt = (
            latestRejections: readonly PolicyRejectionRecord[],
            priorRejections: readonly PolicyRejectionRecord[] = [],
          ): string => {
            const formatRejectionLine = (rej: PolicyRejectionRecord): string => {
              const parts = [`reason=${rej.reason}`];
              if (rej.toolName) parts.push(`tool=${rej.toolName}`);
              if (rej.summary) parts.push(`summary=${redactPolicySnippet(rej.summary)}`);
              if (rej.matchedPath) parts.push(`path=${redactPolicySnippet(rej.matchedPath)}`);
              return `- ${parts.join(" | ")}`;
            };
            const lines = [
              "[SYSTEM_POLICY_RECOVERY]",
              "Your previous tool call was blocked by a local safety policy and the turn ended early without a response.",
              "Blocked action(s):",
            ];
            for (const rej of latestRejections.slice(0, 5)) {
              lines.push(formatRejectionLine(rej));
            }
            if (priorRejections.length > 0) {
              lines.push("Previously blocked action(s) in this turn (do NOT retry these either):");
              for (const rej of priorRejections.slice(0, 5)) {
                lines.push(formatRejectionLine(rej));
              }
            }
            lines.push(
              "Do NOT retry any blocked operation. Either complete the user's request using allowed read-only/alternative approaches, or clearly explain the policy limitation and next steps to the user.",
              "[/SYSTEM_POLICY_RECOVERY]",
            );
            return lines.join("\n");
          };

          const handleApprovalRequest = async (req: {
            toolCallId: string;
            title: string;
            kind?: string;
            rawInput?: unknown;
            locations?: Array<{ path: string; line?: number | null }>;
            options: Array<{ optionId: string; name: string; kind: string }>;
          }): Promise<ApprovalDecision> => {
            const verdict = evaluateAcpPermissionRequest({
              permissionLevel: parsed.permissionLevel,
              permissionMode: parsed.permissionMode ?? (parsed.acpPermissionPolicy ? undefined : effectivePermissionMode),
              policy: effectiveAcpPolicy,
              req,
              profileRootDir: this.profileRootDir,
              isSessionAllowed: (matchedRule) =>
                Boolean(this.sessionAllowedRules.get(parsed.sessionId)?.has(matchedRule)),
            });
            if (verdict.action === "allow") {
              return verdict.decision;
            }
            if (verdict.action === "reject") {
              if (policyRejections.length < 32) {
                const rawSummary = verdict.commandPreview || req.title || "";
                const redactedSummary = redactPolicySnippet(rawSummary).trim().slice(0, 200);
                const redactedMatchedPath = verdict.matchedPath
                  ? redactPolicySnippet(verdict.matchedPath).trim().slice(0, 512)
                  : undefined;
                policyRejections.push({
                  reason: verdict.reason.slice(0, 128),
                  toolName: (req.kind?.trim() || "execute").slice(0, 128),
                  ...(redactedSummary ? { summary: redactedSummary } : {}),
                  ...(redactedMatchedPath ? { matchedPath: redactedMatchedPath } : {}),
                  timestamp: Date.now(),
                });
              }
              return "reject";
            }

            const approvalId = `appr_${randomUUID().slice(0, 12)}`;
            return new Promise<ApprovalDecision>((resolveDecision) => {
              let settled = false;
              const settle = (decision: ApprovalDecision) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                abort.signal.removeEventListener("abort", onAbort);
                resolveDecision(decision);
              };
              const onAbort = () => {
                if (this.pendingApprovals.delete(approvalId)) {
                  settle("reject");
                }
              };
              const timer = setTimeout(() => {
                if (this.pendingApprovals.delete(approvalId)) {
                  settle("reject");
                }
              }, this.approvalTimeoutMs);
              timer.unref?.();

              const sanitizedSummary =
                redactPolicySnippet(req.title).trim() || (req.kind?.trim() || "execute");
              const approvalRequest: ApprovalRequest = {
                approvalId,
                sessionId: parsed.sessionId,
                runId: parsed.runId,
                generation: parsed.generation,
                source: "acp_permission_request",
                level: "L2",
                toolName: req.kind ?? "execute",
                summary: sanitizedSummary,
                ...(verdict.commandPreview ? { commandPreview: verdict.commandPreview } : {}),
                ...(verdict.matchedRule ? { matchedRule: verdict.matchedRule } : {}),
                ...(verdict.matchedSnippet ? { matchedSnippet: verdict.matchedSnippet } : {}),
                ...(verdict.denyAllowSession !== undefined
                  ? { denyAllowSession: verdict.denyAllowSession }
                  : {}),
                rawInput: req.rawInput,
                createdAt: Date.now(),
              };

              this.pendingApprovals.set(approvalId, {
                runId: parsed.runId,
                sessionId: parsed.sessionId,
                matchedRule: verdict.matchedRule,
                denyAllowSession: Boolean(verdict.denyAllowSession),
                request: approvalRequest,
                settle,
                timer,
              });
              abort.signal.addEventListener("abort", onAbort, { once: true });

              if (this.isConnected) {
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "control",
                  method: "policy.approval_request",
                  params: approvalRequest,
                });
              }
            });
          };

          const turnPoolContext = {
            ...(parsed.additionalReadDirs && parsed.additionalReadDirs.length > 0
              ? { additionalReadDirs: [...parsed.additionalReadDirs] }
              : {}),
          };
          const recordNativeRefContext = (ref: string | undefined) => {
            if (!ref || !ref.trim()) return;
            this.nativeRefToSessionId.set(ref, parsed.sessionId);
            this.nativeRefPoolContext.set(ref, turnPoolContext);
          };

          if (parsed.nativeSessionRef) {
            recordNativeRefContext(parsed.nativeSessionRef);
          }
          this.sessionPermissionLevels.set(parsed.sessionId, parsed.permissionLevel);
          let accumulatedUsage: UsageEvent | null = null;
          let heldDoneEvent: DoneEvent | null = null;
          let terminalEventEmitted = false;
          const emitFinalDone = (event: DoneEvent, fallbackRef?: string) => {
            if (terminalEventEmitted) return;
            terminalEventEmitted = true;
            forwardTurnEvent(buildFinalDoneEvent(event, fallbackRef));
          };

          runState.completion = (async () => {
            const turnResult = await adapter.runTurn({
              runId: parsed.runId,
              sessionId: parsed.sessionId,
              artifactCacheDir: this.artifactCacheDir,
              cwd: parsed.cwd,
              prompt: parsed.userPrompt,
              systemPrompt: parsed.systemPrompt,
              systemContextUpdate: parsed.systemContextUpdate,
              ephemeralContext: parsed.ephemeralContext,
              model: parsed.model,
              effort: parsed.effort,
              ...(parsed.modeId ? { modeId: parsed.modeId } : {}),
              ...(parsed.extraConfigOptions ? { extraConfigOptions: parsed.extraConfigOptions } : {}),
              nativeSessionRef: parsed.nativeSessionRef,
              permissionLevel: parsed.permissionLevel,
              permissionMode: effectivePermissionMode,
              acpPermissionPolicy: effectiveAcpPolicy,
              ...(parsed.additionalReadDirs && parsed.additionalReadDirs.length > 0
                ? { additionalReadDirs: parsed.additionalReadDirs }
                : {}),
              artifacts: parsed.artifacts,
              sandbox: sandboxSpec,
              mcpServers: mergedMcpServers,
              signal: abort.signal,
              onEvent: (event) => {
                if (event.type === "native_meta" && event.nativeSessionRef) {
                  recordNativeRefContext(event.nativeSessionRef);
                } else if (event.type === "tool_start") {
                  thinkingTimer.closeSegment();
                  if (isToolCallMutating({ name: event.name, toolCategory: event.toolCategory })) {
                    mutatingToolCallIds.add(event.callId);
                  }
                } else if (event.type === "text_delta") {
                  thinkingTimer.closeSegment();
                } else if (event.type === "thinking_delta" && event.text) {
                  thinkingTimer.onThinkingDelta(event.text);
                } else if (event.type === "usage") {
                  accumulatedUsage = mergeUsageEvents(accumulatedUsage, event);
                  return;
                } else if (event.type === "done") {
                  if (event.nativeSessionRef) {
                    recordNativeRefContext(event.nativeSessionRef);
                  }
                  const shouldAttemptRecovery =
                    this.maxPolicyRecoveriesPerTurn > 0 &&
                    !abort.signal.aborted &&
                    event.finalText.trim().length === 0 &&
                    policyRejections.length > 0 &&
                    typeof event.nativeSessionRef === "string" &&
                    event.nativeSessionRef.trim().length > 0;
                  if (shouldAttemptRecovery) {
                    heldDoneEvent = event;
                    return;
                  }
                  if (accumulatedUsage) {
                    forwardTurnEvent(accumulatedUsage);
                    accumulatedUsage = null;
                  }
                  emitFinalDone(event);
                  return;
                } else if (event.type === "error") {
                  terminalEventEmitted = true;
                }
                forwardTurnEvent(event);
              },
              onApprovalRequest: handleApprovalRequest,
              shouldSkipEmptyReplyRecovery: () =>
                policyRejections.length > 0 ||
                Array.from(this.pendingApprovals.values()).some((p) => p.runId === parsed.runId),
            });

            // Bounded same-turn recovery (up to `maxPolicyRecoveriesPerTurn`, default 2) strictly for
            // distinct policy rejections; terminates immediately on repeated/duplicate blocked actions.
            if (heldDoneEvent) {
              let latestDone: DoneEvent = heldDoneEvent;
              heldDoneEvent = null;
              let fallbackNativeSessionRef: string | undefined = latestDone.nativeSessionRef;
              let latestAttemptRejections: PolicyRejectionRecord[] = [...policyRejections];
              const seenRejectionFingerprints = new Set<string>(
                latestAttemptRejections.map((r) => normalizePolicyRejectionFingerprint(r)),
              );
              let recoveryAttempts = 0;

              while (
                !abort.signal.aborted &&
                recoveryAttempts < this.maxPolicyRecoveriesPerTurn &&
                latestDone.finalText.trim().length === 0 &&
                latestAttemptRejections.length > 0
              ) {
                const nextNativeSessionRef =
                  latestDone.nativeSessionRef?.trim() || fallbackNativeSessionRef?.trim() || "";
                if (!nextNativeSessionRef) {
                  break;
                }

                recoveryAttempts += 1;
                const priorRejections = deduplicatePolicyRejections(
                  policyRejections.slice(
                    0,
                    Math.max(0, policyRejections.length - latestAttemptRejections.length),
                  ),
                );
                const rejectionStartIdx = policyRejections.length;
                let recoveryUsageEvent: UsageEvent | null = null;
                let recoveryDoneEvent: DoneEvent | null = null;
                const recoveryPrompt = buildPolicyRejectionRecoveryPrompt(
                  deduplicatePolicyRejections(latestAttemptRejections),
                  priorRejections,
                );

                try {
                  await adapter.runTurn({
                    runId: parsed.runId,
                    cwd: parsed.cwd,
                    prompt: recoveryPrompt,
                    model: parsed.model,
                    effort: parsed.effort,
                    ...(parsed.modeId ? { modeId: parsed.modeId } : {}),
                    ...(parsed.extraConfigOptions
                      ? { extraConfigOptions: parsed.extraConfigOptions }
                      : {}),
                    nativeSessionRef: nextNativeSessionRef,
                    permissionLevel: parsed.permissionLevel,
                    permissionMode: effectivePermissionMode,
                    acpPermissionPolicy: effectiveAcpPolicy,
                    ...(parsed.additionalReadDirs && parsed.additionalReadDirs.length > 0
                      ? { additionalReadDirs: parsed.additionalReadDirs }
                      : {}),
                    sandbox: sandboxSpec,
                    mcpServers: mergedMcpServers,
                    signal: abort.signal,
                    onEvent: (event) => {
                      if (event.type === "native_meta" && event.nativeSessionRef) {
                        recordNativeRefContext(event.nativeSessionRef);
                      } else if (event.type === "tool_start") {
                        thinkingTimer.closeSegment();
                        if (
                          isToolCallMutating({
                            name: event.name,
                            toolCategory: event.toolCategory,
                          })
                        ) {
                          mutatingToolCallIds.add(event.callId);
                        }
                      } else if (event.type === "text_delta") {
                        thinkingTimer.closeSegment();
                      } else if (event.type === "thinking_delta" && event.text) {
                        thinkingTimer.onThinkingDelta(event.text);
                      } else if (event.type === "usage") {
                        recoveryUsageEvent = mergeUsageEvents(recoveryUsageEvent, event);
                        return;
                      } else if (event.type === "done") {
                        if (event.nativeSessionRef) {
                          recordNativeRefContext(event.nativeSessionRef);
                        }
                        recoveryDoneEvent = event;
                        return;
                      }
                      forwardTurnEvent(event);
                    },
                    onApprovalRequest: handleApprovalRequest,
                    shouldSkipEmptyReplyRecovery: () =>
                      policyRejections.length > 0 ||
                      Array.from(this.pendingApprovals.values()).some(
                        (p) => p.runId === parsed.runId,
                      ),
                  });
                } catch (recoveryErr) {
                  if (abort.signal.aborted) {
                    throw recoveryErr;
                  }
                  // Non-abort recovery failure: merge any partial usage and fall back to last held done
                  accumulatedUsage = mergeUsageEvents(accumulatedUsage, recoveryUsageEvent);
                  break;
                }

                accumulatedUsage = mergeUsageEvents(accumulatedUsage, recoveryUsageEvent);
                if (recoveryDoneEvent) {
                  latestDone = recoveryDoneEvent;
                  if (latestDone.nativeSessionRef?.trim()) {
                    fallbackNativeSessionRef = latestDone.nativeSessionRef;
                  }
                } else {
                  break;
                }

                if (abort.signal.aborted || latestDone.finalText.trim().length > 0) {
                  break;
                }

                const newRejections = policyRejections.slice(rejectionStartIdx);
                if (newRejections.length === 0) {
                  break;
                }

                // Duplicate/loop circuit breaker: stop immediately if any repeated blocked action occurs
                const hasDuplicateRejection = newRejections.some((rej) =>
                  seenRejectionFingerprints.has(normalizePolicyRejectionFingerprint(rej)),
                );
                if (hasDuplicateRejection) {
                  break;
                }

                for (const rej of newRejections) {
                  seenRejectionFingerprints.add(normalizePolicyRejectionFingerprint(rej));
                }
                latestAttemptRejections = newRejections;
              }

              if (accumulatedUsage) {
                forwardTurnEvent(accumulatedUsage);
                accumulatedUsage = null;
              }
              emitFinalDone(latestDone, fallbackNativeSessionRef);
            } else if (!terminalEventEmitted) {
              if (accumulatedUsage) {
                forwardTurnEvent(accumulatedUsage);
                accumulatedUsage = null;
              }
              emitFinalDone(
                {
                  type: "done",
                  finalText: turnResult?.finalText ?? "",
                  ...(turnResult?.narrationSegments && turnResult.narrationSegments.length > 0
                    ? { narrationSegments: turnResult.narrationSegments }
                    : {}),
                  ...(turnResult?.sessionId ? { nativeSessionRef: turnResult.sessionId } : {}),
                  ...(turnResult?.stopReason ? { stopReason: turnResult.stopReason } : {}),
                },
                parsed.nativeSessionRef,
              );
            }

            // Non-blocking, single-flight background prewarm for external ACP providers so the
            // next turn or sub-bot session acquires an already-`initialize`d transport in < 50ms.
            if (
              !abort.signal.aborted &&
              !this.stopped &&
              !this.drainingForHandover &&
              !this.shutdownAbort.signal.aborted &&
              this.acpWarmPool.isEnabled &&
              this.warmPoolEligibleProviders.has(parsed.provider)
            ) {
              void adapter
                .prewarm({
                  cwd: parsed.cwd,
                  neutralCwd: !sandboxSpec,
                  sandbox: sandboxSpec,
                  permissionLevel: parsed.permissionLevel,
                  permissionMode: effectivePermissionMode,
                  acpPermissionPolicy: effectiveAcpPolicy,
                  ...(parsed.additionalReadDirs && parsed.additionalReadDirs.length > 0
                    ? { additionalReadDirs: parsed.additionalReadDirs }
                    : {}),
                  signal: this.shutdownAbort.signal,
                })
                .catch(() => undefined);
            }
          })()
            .catch((err) => {
              const classified =
                err instanceof AcpTurnError
                  ? err.classified
                  : classifyProviderError(err, {
                      aborted: abort.signal.aborted,
                      provider: parsed.provider,
                    });
              const mutatingToolCalls =
                err instanceof AcpTurnError
                  ? Math.max(mutatingToolCallIds.size, err.mutatingToolCalls)
                  : mutatingToolCallIds.size;
              const partialText =
                err instanceof AcpTurnError &&
                typeof err.partialText === "string" &&
                err.partialText.trim().length > 0
                  ? err.partialText
                  : undefined;
              runState.lastEventSeq++;
              this.emitSessionEvent(
                {
                  sessionId: parsed.sessionId,
                  runId: parsed.runId,
                  generation: parsed.generation,
                  seq: runState.lastEventSeq,
                  event: {
                    type: "error",
                    code: classified.errorClass === "user_abort" ? "ACP_TURN_ABORTED" : "ACP_TURN_FAILED",
                    message: classified.summary || String(err),
                    retryable: classified.retryableForFailover,
                    errorClass: classified.errorClass,
                    retryableForFailover: classified.retryableForFailover,
                    ...(classified.retryAfterMs !== undefined
                      ? { retryAfterMs: classified.retryAfterMs }
                      : {}),
                    mutatingToolCalls,
                    ...(partialText !== undefined ? { partialText } : {}),
                  },
                },
                "normal",
              );
            })
            .finally(() => {
              this.rejectPendingApprovals((entry) => entry.runId === parsed.runId);
              this.activeRuns.delete(parsed.runId);
              const buffered = this.bufferedRuns.get(parsed.runId);
              if (buffered) {
                buffered.completedAt = Date.now();
              }
              this.maybeCompleteHandoverDrain();
            });
          return;
        }

        case "session.steer": {
          const parsed = SessionSteerParamsSchema.parse(params);
          const runState =
            this.activeRuns.get(parsed.runId) ??
            [...this.activeRuns.values()].find((r) => r.sessionId === parsed.sessionId);
          if (!runState) {
            replyOk({ delivered: false, mode: "not_running" });
            return;
          }
          const adapter = this.adapters.get(runState.provider);
          if (!adapter) {
            replyOk({ delivered: false, mode: "not_running" });
            return;
          }
          const steerText =
            parsed.artifacts && parsed.artifacts.length > 0
              ? `${parsed.text}\n\n${parsed.artifacts
                  .map(
                    (a) =>
                      `[Attached artifact: ${a.filename ?? a.artifactId} (${a.mime}${a.downloadUrl ? `, url=${redactArtifactUrl(a.downloadUrl)}` : ""})]`,
                  )
                  .join("\n")}`
              : parsed.text;
          const steered = await adapter.steer(runState.runId, steerText, {
            ...(parsed.steerId ? { steerId: parsed.steerId } : {}),
            ...(parsed.strategy ? { strategy: parsed.strategy } : {}),
          });
          replyOk(steered);
          return;
        }

        case "session.cancel": {
          const parsed = SessionCancelParamsSchema.parse(params);
          this.browser.abortSessionActions(parsed.sessionId);
          let cancelled = 0;
          for (const run of this.activeRuns.values()) {
            if (
              run.sessionId === parsed.sessionId &&
              run.generation < parsed.newGeneration &&
              (!parsed.runId || run.runId === parsed.runId)
            ) {
              run.abort.abort();
              cancelled++;
            }
          }
          for (const [bufferedRunId, buffered] of [...this.bufferedRuns.entries()]) {
            if (
              buffered.sessionId === parsed.sessionId &&
              buffered.generation < parsed.newGeneration &&
              (!parsed.runId || buffered.runId === parsed.runId)
            ) {
              this.bufferedRuns.delete(bufferedRunId);
            }
          }
          if (parsed.reason === "session_deleted" || parsed.reason === "bot_deleted") {
            this.fencedGenerations.delete(parsed.sessionId);
            this.sessionAllowedRules.delete(parsed.sessionId);
            this.sessionPermissionLevels.delete(parsed.sessionId);
          } else {
            const prevFence = this.fencedGenerations.get(parsed.sessionId) ?? 0;
            if (parsed.newGeneration > prevFence) {
              this.fencedGenerations.delete(parsed.sessionId);
              this.fencedGenerations.set(parsed.sessionId, parsed.newGeneration);
              while (this.fencedGenerations.size > MAX_FENCED_GENERATIONS) {
                const oldestKey = this.fencedGenerations.keys().next().value;
                if (oldestKey === undefined) break;
                this.fencedGenerations.delete(oldestKey);
              }
            }
          }
          replyOk({ cancelled });
          return;
        }

        case "session.fork": {
          const parsed = SessionForkRpcParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          if (parsed.targetCwd) {
            assertPathWithinAllowedRoots(parsed.targetCwd, this.allowedRoots);
          }
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter) {
            replyOk({
              strategy: "continuity_brief",
              nativeSessionRef: null,
              reason: `provider_not_configured:${parsed.provider}`,
            });
            return;
          }
          const effectiveAcpPolicy: AcpPermissionPolicy =
            parsed.acpPermissionPolicy ?? adapter.acpPermissionPolicy ?? this.acpPermissionPolicy;
          const effectivePermissionMode = resolveRpcPermissionMode({
            permissionMode: parsed.permissionMode,
            permissionLevel: parsed.permissionLevel,
            acpPermissionPolicy: parsed.acpPermissionPolicy ?? adapter.acpPermissionPolicy,
          });
          const mergedMcpServers = mergeMcpServers(this.staticMcpServers, parsed.mcpServers);
          const rawForkParams =
            params && typeof params === "object" && !Array.isArray(params)
              ? (params as Record<string, unknown>)
              : null;
          const trackedPoolCtx = parsed.nativeSessionRef
            ? this.nativeRefPoolContext.get(parsed.nativeSessionRef)
            : undefined;
          const rawAdditionalReadDirs = Array.isArray(rawForkParams?.additionalReadDirs)
            ? rawForkParams.additionalReadDirs.filter(
                (d): d is string => typeof d === "string" && d.trim().length > 0,
              )
            : undefined;
          const effectiveAdditionalReadDirs =
            rawAdditionalReadDirs && rawAdditionalReadDirs.length > 0
              ? rawAdditionalReadDirs
              : trackedPoolCtx?.additionalReadDirs;
          const forked = await adapter.forkSession({
            cwd: parsed.cwd,
            targetCwd: parsed.targetCwd,
            nativeSessionRef: parsed.nativeSessionRef,
            atTurn: parsed.atTurn,
            currentTurn: parsed.currentTurn,
            systemPrompt: parsed.systemPrompt,
            permissionLevel: parsed.permissionLevel,
            permissionMode: effectivePermissionMode,
            acpPermissionPolicy: effectiveAcpPolicy,
            ...(effectiveAdditionalReadDirs && effectiveAdditionalReadDirs.length > 0
              ? { additionalReadDirs: effectiveAdditionalReadDirs }
              : {}),
            sandbox: parsed.useSandbox
              ? buildTurnSandboxSpec({
                  cwd: parsed.cwd,
                  requestedAllowedDomains: parsed.allowedDomains,
                  providerAllowWriteDirs: adapter.sandboxAllowWriteDirs,
                  providerAllowReadDirs: adapter.sandboxAllowReadDirs,
                  providerAllowLocalBinding: adapter.sandboxAllowLocalBinding,
                  providerAllowAllUnixSockets: adapter.sandboxAllowAllUnixSockets,
                  providerAllowMachLookup: adapter.sandboxAllowMachLookup,
                  mcpServers: mergedMcpServers,
                  additionalReadDirs: effectiveAdditionalReadDirs,
                  artifactCacheDir: this.artifactCacheDir,
                  profileRootDir: this.profileRootDir,
                  nodeSandbox: this.sandboxPolicy,
                })
              : null,
            mcpServers: mergedMcpServers,
          });
          if (forked.strategy === "native_acp" && forked.nativeSessionRef) {
            this.nativeRefPoolContext.set(forked.nativeSessionRef, {
              ...(effectiveAdditionalReadDirs && effectiveAdditionalReadDirs.length > 0
                ? { additionalReadDirs: [...effectiveAdditionalReadDirs] }
                : {}),
            });
          }
          replyOk(forked);
          return;
        }

        case "session.set_mode": {
          const parsed = SessionSetModeParamsSchema.parse(params);
          this.nativeRefToSessionId.set(parsed.nativeSessionRef, parsed.sessionId);
          this.sessionPermissionLevels.set(parsed.sessionId, parsed.permissionLevel);
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter || typeof adapter.setSessionMode !== "function") {
            replyOk({
              applied: false,
              warm: false,
              reason: `provider_not_configured:${parsed.provider}`,
            });
            return;
          }
          const result = await adapter.setSessionMode({
            nativeSessionRef: parsed.nativeSessionRef,
            modeId: parsed.modeId,
            permissionLevel: parsed.permissionLevel,
          });
          replyOk(result);
          return;
        }

        case "session.set_config_option": {
          const parsed = SessionSetConfigOptionParamsSchema.parse(params);
          this.nativeRefToSessionId.set(parsed.nativeSessionRef, parsed.sessionId);
          const explicitPerm = parsed.permissionLevel;
          if (explicitPerm) {
            this.sessionPermissionLevels.set(parsed.sessionId, explicitPerm);
          }
          const effectivePermissionLevel =
            explicitPerm ?? this.sessionPermissionLevels.get(parsed.sessionId);
          const normConfigId = parsed.configId.trim().toLowerCase();
          const isKnownModeConfigId =
            normConfigId === "mode" ||
            normConfigId === "permission_mode" ||
            normConfigId === "collaboration_mode" ||
            normConfigId === "approval_mode" ||
            normConfigId === "approval_policy" ||
            normConfigId === "sandbox_mode" ||
            /^(?:permission|approval|sandbox)[_-]?(?:mode|policy)$/i.test(normConfigId);
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter || typeof adapter.setSessionConfigOption !== "function") {
            if (
              effectivePermissionLevel === "L0" &&
              isKnownModeConfigId &&
              isWriteCapableModeId(parsed.value)
            ) {
              replyOk({
                applied: false,
                warm: false,
                configId: parsed.configId,
                value: parsed.value,
                reason: "l0_write_mode_forbidden",
              });
              return;
            }
            replyOk({
              applied: false,
              warm: false,
              configId: parsed.configId,
              value: parsed.value,
              reason: `provider_not_configured:${parsed.provider}`,
            });
            return;
          }
          const result = await adapter.setSessionConfigOption({
            nativeSessionRef: parsed.nativeSessionRef,
            configId: parsed.configId,
            value: parsed.value,
            ...(effectivePermissionLevel ? { permissionLevel: effectivePermissionLevel } : {}),
          });
          if (
            !result.applied &&
            !result.warm &&
            effectivePermissionLevel === "L0" &&
            isKnownModeConfigId &&
            isWriteCapableModeId(parsed.value)
          ) {
            replyOk({
              ...result,
              reason: "l0_write_mode_forbidden",
            });
            return;
          }
          replyOk(result);
          return;
        }

        case "policy.approval_resolve": {
          const parsed = ApprovalResolutionSchema.parse(params);
          const pending = this.pendingApprovals.get(parsed.approvalId);
          if (
            pending &&
            !pending.denyAllowSession &&
            pending.matchedRule &&
            parsed.decision === "allow_session"
          ) {
            let allowed = this.sessionAllowedRules.get(pending.sessionId);
            if (!allowed) {
              allowed = new Set<string>();
              this.sessionAllowedRules.set(pending.sessionId, allowed);
            }
            allowed.add(pending.matchedRule);
          }
          if (pending) {
            this.pendingApprovals.delete(parsed.approvalId);
            clearTimeout(pending.timer);
            pending.settle(parsed.decision);
          }
          replyOk({ resolved: Boolean(pending) });
          return;
        }

        case "host.exec": {
          const parsed = HostExecParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          const res = await hostExec({
            command: parsed.command,
            args: parsed.args,
            cwd: parsed.cwd,
            timeoutMs: parsed.timeoutMs,
            signal: this.shutdownAbort.signal,
            sandbox: parsed.useSandbox ? { allowWriteDirs: [parsed.cwd] } : null,
          });
          replyOk(res);
          return;
        }

        case "worktree.create": {
          const parsed = WorktreeCreateParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const created = await createWorktree(parsed);
          replyOk(created);
          return;
        }

        case "worktree.clone_cow": {
          const parsed = WorktreeCloneCowParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.sourceWorktreePath, this.allowedRoots);
          if (parsed.repoPath) {
            assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          }
          if (!parsed.targetWorktreePath) {
            replyErr("targetWorktreePath is required for worktree.clone_cow");
            return;
          }
          assertPathWithinAllowedRoots(parsed.targetWorktreePath, this.allowedRoots);
          const cloned = await cloneWorktreeCow({
            repoPath: parsed.repoPath,
            sourceWorktreePath: parsed.sourceWorktreePath,
            targetWorktreePath: parsed.targetWorktreePath,
            branch: parsed.branch,
            baseRef: parsed.baseRef,
            checkpointRef: parsed.checkpointRef,
            includeUncommitted: parsed.includeUncommitted,
            includePaths: parsed.includePaths,
          });
          let copiedCheckpoints = 0;
          if (
            parsed.copyCheckpointsFromSessionId &&
            parsed.copyCheckpointsToSessionId &&
            parsed.copyCheckpointsUpToTurn !== undefined
          ) {
            const cpRes = await copyCheckpoints(
              cloned.repoPath,
              parsed.copyCheckpointsFromSessionId,
              parsed.copyCheckpointsToSessionId,
              parsed.copyCheckpointsUpToTurn,
            ).catch(() => ({ copiedCount: 0, checkpoints: [] }));
            copiedCheckpoints = cpRes.copiedCount;
          }
          replyOk({ ...cloned, copiedCheckpoints });
          return;
        }

        case "worktree.copy_checkpoints": {
          const parsed = WorktreeCopyCheckpointsParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          const cpRes = await copyCheckpoints(
            parsed.repoPath,
            parsed.fromSessionId,
            parsed.toSessionId,
            parsed.upToTurn,
          );
          replyOk(cpRes);
          return;
        }

        case "worktree.remove": {
          const parsed = WorktreeRemoveParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          await Promise.allSettled(
            [...this.adapters.values()].map((adapter) =>
              adapter.evictIdleWorkersForPath(parsed.worktreePath),
            ),
          );
          await removeWorktree(parsed);
          replyOk({ removed: true, worktreePath: parsed.worktreePath });
          return;
        }

        case "worktree.list": {
          const parsed = WorktreeListParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          const worktrees = await listWorktrees(parsed.repoPath);
          replyOk({ worktrees });
          return;
        }

        case "worktree.status": {
          const parsed = WorktreeStatusParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          if (parsed.repoPath) {
            assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          }
          const status = await getWorktreeStatus(parsed.worktreePath, {
            ...(parsed.repoPath ? { repoPath: parsed.repoPath } : {}),
            ...(parsed.baseRef ? { baseRef: parsed.baseRef } : {}),
            ...(parsed.includeRefs ? { includeRefs: true } : {}),
            ...(parsed.preferRemoteBase ? { preferRemoteBase: true } : {}),
          });
          replyOk(status);
          return;
        }

        case "worktree.live_diff": {
          const parsed = WorktreeLiveDiffParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await getWorktreeLiveDiff(parsed.worktreePath, {
            mode: parsed.mode,
            baseRef: parsed.baseRef,
            ...(parsed.preferRemoteBase ? { preferRemoteBase: true } : {}),
          });
          replyOk(result);
          return;
        }

        case "worktree.commit_log": {
          const parsed = WorktreeCommitLogParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await getWorktreeCommitLog({
            worktreePath: parsed.worktreePath,
            baseRef: parsed.baseRef,
            limit: parsed.limit,
          });
          replyOk(result);
          return;
        }

        case "worktree.commit_diff": {
          const parsed = WorktreeCommitDiffParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await getWorktreeCommitDiff({
            worktreePath: parsed.worktreePath,
            commitSha: parsed.commitSha,
            maxDiffBytes: parsed.maxDiffBytes,
          });
          replyOk(result);
          return;
        }

        case "worktree.stage": {
          const parsed = WorktreeStageParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await stageOrUnstageWorktreeFiles({
            worktreePath: parsed.worktreePath,
            paths: parsed.paths,
            action: parsed.action,
          });
          replyOk(result);
          return;
        }

        case "worktree.commit": {
          const parsed = WorktreeCommitParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await commitWorktree({
            worktreePath: parsed.worktreePath,
            message: parsed.message,
            stageAll: parsed.stageAll,
          });
          replyOk(result);
          return;
        }

        case "worktree.discard": {
          const parsed = WorktreeDiscardParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await discardWorktreeFiles({
            worktreePath: parsed.worktreePath,
            paths: parsed.paths,
            includeUntracked: parsed.includeUntracked,
          });
          replyOk(result);
          return;
        }

        case "worktree.checkout": {
          const parsed = WorktreeCheckoutParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await checkoutBranch({
            worktreePath: parsed.worktreePath,
            branch: parsed.branch,
            create: parsed.create,
            baseRef: parsed.baseRef,
          });
          replyOk(result);
          return;
        }

        case "worktree.push": {
          const parsed = WorktreePushParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await pushWorktree({
            worktreePath: parsed.worktreePath,
            remote: parsed.remote,
            branch: parsed.branch,
            setUpstream: parsed.setUpstream,
          });
          replyOk(result);
          return;
        }

        case "worktree.pr_status": {
          const parsed = WorktreePrStatusParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const result = await getWorktreePrStatus({
            worktreePath: parsed.worktreePath,
          });
          replyOk(result);
          return;
        }

        case "worktree.pool.status": {
          const parsed = WorktreePoolStatusParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.poolRoot, this.allowedRoots);
          const result = await getWorktreePoolStatus(parsed);
          replyOk(result);
          return;
        }

        case "worktree.pool.warmup": {
          const parsed = WorktreePoolWarmupParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.poolRoot, this.allowedRoots);
          const result = await warmupWorktreePool(parsed);
          replyOk(result);
          return;
        }

        case "worktree.pool.acquire": {
          const parsed = WorktreePoolAcquireParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.poolRoot, this.allowedRoots);
          const result = await acquirePooledWorktree(parsed);
          replyOk(result);
          return;
        }

        case "worktree.pool.release": {
          const parsed = WorktreePoolReleaseParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.poolRoot, this.allowedRoots);
          if (isAbsolute(parsed.slotIdOrPath)) {
            assertPathWithinAllowedRoots(parsed.slotIdOrPath, this.allowedRoots);
          }
          const targetSlotPath = isAbsolute(parsed.slotIdOrPath)
            ? parsed.slotIdOrPath
            : join(parsed.poolRoot, parsed.slotIdOrPath);
          await Promise.allSettled(
            [...this.adapters.values()].map((adapter) =>
              adapter.evictIdleWorkersForPath(targetSlotPath),
            ),
          );
          const result = await releasePooledWorktree(parsed);
          replyOk(result);
          return;
        }

        case "git.discover_repos": {
          const parsed = GitDiscoverReposParamsSchema.parse(params ?? {});
          const repos = await discoverGitRepos(this.workspaceRoots, parsed.maxDepth);
          replyOk({ repos });
          return;
        }

        case "repo.list_files": {
          const parsed = RepoListFilesParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoRoot, this.allowedRoots);
          const symlinkAllowedRoots = resolveAuthorizedSymlinkRoots(
            this.allowedRoots,
            parsed.allowedBaseRoots,
          );
          const listing = listRepoDirectory(parsed.repoRoot, parsed.relPath, {
            ...(parsed.maxEntries !== undefined ? { maxEntries: parsed.maxEntries } : {}),
            ...(parsed.allowedBaseRoots !== undefined
              ? { allowedBaseRoots: parsed.allowedBaseRoots }
              : {}),
            ...(symlinkAllowedRoots ? { symlinkAllowedRoots } : {}),
          });
          replyOk(listing);
          return;
        }

        case "repo.read_file": {
          const parsed = RepoReadFileParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoRoot, this.allowedRoots);
          const symlinkAllowedRoots = resolveAuthorizedSymlinkRoots(
            this.allowedRoots,
            parsed.allowedBaseRoots,
          );
          const file = readRepoFile(parsed.repoRoot, parsed.relPath, {
            ...(parsed.maxBytes !== undefined ? { maxBytes: parsed.maxBytes } : {}),
            ...(parsed.allowedBaseRoots !== undefined
              ? { allowedBaseRoots: parsed.allowedBaseRoots }
              : {}),
            ...(symlinkAllowedRoots ? { symlinkAllowedRoots } : {}),
          });
          replyOk(file);
          return;
        }

        case "fs.read_preview": {
          const preview = readFilePreview(params, {
            allowedRoots: this.allowedRoots,
            browserProfilesDir: this.browserProfilesDir,
            profileRootDir: this.profileRootDir,
          });
          replyOk(preview);
          return;
        }

        case "fs.read_chunk": {
          const chunk = readFileChunk(params, {
            allowedRoots: this.allowedRoots,
            browserProfilesDir: this.browserProfilesDir,
            profileRootDir: this.profileRootDir,
          });
          replyOk(chunk);
          return;
        }

        case "fs.open_external": {
          const opened = await openFileExternally(params, {
            allowedRoots: this.allowedRoots,
            browserProfilesDir: this.browserProfilesDir,
            profileRootDir: this.profileRootDir,
          });
          replyOk(opened);
          return;
        }

        case "node.http_proxy": {
          const proxied = await executeLocalHttpProxy(params);
          replyOk(proxied);
          return;
        }

        case "worktree.checkpoint": {
          const parsed = WorktreeCheckpointParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const cp = await captureCheckpoint(parsed);
          replyOk(cp);
          return;
        }

        case "worktree.checkpoints": {
          const parsed = WorktreeCheckpointsListParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const entries = await listCheckpoints(parsed.worktreePath, parsed.sessionId);
          replyOk({ checkpoints: entries });
          return;
        }

        case "worktree.diff": {
          const parsed = WorktreeDiffParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const detailed = await diffCheckpointsDetailed(
            parsed.worktreePath,
            parsed.fromRef,
            parsed.toRef,
          );
          replyOk(detailed);
          return;
        }

        case "worktree.restore": {
          const parsed = WorktreeRestoreParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const res = await restoreCheckpoint(parsed.worktreePath, parsed.refName);
          let prunedCheckpoints = 0;
          if (parsed.sessionId && parsed.pruneAfterTurn !== undefined) {
            prunedCheckpoints = await pruneCheckpointsAfter(
              parsed.worktreePath,
              parsed.sessionId,
              parsed.pruneAfterTurn,
            ).catch(() => 0);
          }
          replyOk({ ...res, prunedCheckpoints });
          return;
        }

        // ---------- Cross-Platform Interactive PTY & herdr-core (hc) Terminal RPCs ----------

        case "pty.list": {
          const builtinList = this.interactivePty.list().map((t) => ({
            name: t.name,
            address: t.address,
            cwd: t.cwd,
            command: t.command,
            pid: t.pid,
            ...(t.agent ? { agent: t.agent } : {}),
            ...(t.state ? { state: t.state } : {}),
            ...(t.turn !== undefined ? { turn: t.turn } : {}),
            status: t.status,
            backend: "builtin" as const,
          }));
          const seenNames = new Set(builtinList.map((t) => t.name));
          const herdrList: Array<{
            name: string;
            address: string;
            cwd?: string;
            agent?: string;
            state?: ReturnType<typeof normalizeHerdrTerminalState>;
            turn?: number;
            status: string;
            backend: "herdr";
          }> = [];
          if (this.pty) {
            const raw = await this.pty.list().catch(() => []);
            for (const t of raw) {
              const name = t.name ?? t.address;
              if (seenNames.has(name)) continue;
              seenNames.add(name);
              const normalizedState =
                t.state !== undefined || t.status !== undefined
                  ? normalizeHerdrTerminalState(t.state, t.status)
                  : undefined;
              const turn =
                typeof t.turn === "number" && Number.isFinite(t.turn) && t.turn >= 0
                  ? Math.trunc(t.turn)
                  : undefined;
              herdrList.push({
                name,
                address: t.address,
                ...(t.cwd ? { cwd: t.cwd } : {}),
                ...(t.agent ? { agent: t.agent } : {}),
                ...(normalizedState ? { state: normalizedState } : {}),
                ...(turn !== undefined ? { turn } : {}),
                status: t.status ?? t.state ?? normalizedState ?? "running",
                backend: "herdr",
              });
            }
          }
          replyOk({
            available: true,
            backend: this.pty ? "herdr" : "builtin",
            herdrAvailable: Boolean(this.pty),
            defaultShell: getDefaultPtyShell(),
            defaultCwd: getDefaultPtyCwd(this.workspaceRoots),
            terminals: [...builtinList, ...herdrList],
          });
          return;
        }

        case "pty.run": {
          const parsed = PtyRunParamsSchema.parse(params);
          const cwd = parsed.cwd?.trim() || getDefaultPtyCwd(this.workspaceRoots);
          assertPathWithinAllowedRoots(cwd, this.allowedRoots);
          const command =
            parsed.command && parsed.command.length > 0 ? parsed.command : getDefaultPtyShell();

          const useHerdr =
            parsed.mode === "herdr" ||
            (parsed.mode === "auto" && this.herdrExplicitlyInjected && Boolean(this.pty));

          if (useHerdr) {
            if (!this.pty) {
              replyErr("herdr-core (hc) is not installed on this node");
              return;
            }
            const res = await this.pty.runBackground({ name: parsed.name, cwd, command });
            replyOk({ ...res, name: res.name ?? parsed.name, backend: "herdr" });
            return;
          }

          const info = this.interactivePty.start({
            name: parsed.name,
            cwd,
            command,
            cols: parsed.cols,
            rows: parsed.rows,
          });
          replyOk(info);
          return;
        }

        case "pty.read": {
          const parsed = PtyReadParamsSchema.parse(params);
          if (this.interactivePty.has(parsed.name)) {
            const output = this.interactivePty.read(parsed.name, parsed.lines);
            replyOk({ name: parsed.name, output, backend: "builtin" });
            return;
          }
          if (this.pty) {
            const output = await this.pty.read(parsed.name, parsed.lines);
            replyOk({ name: parsed.name, output, backend: "herdr" });
            return;
          }
          replyErr(`Unknown PTY terminal: ${parsed.name}`);
          return;
        }

        case "pty.write":
        case "pty.send": {
          const rawObj =
            params && typeof params === "object"
              ? (params as {
                  name?: unknown;
                  target?: unknown;
                  text?: unknown;
                  enter?: unknown;
                  appendNewline?: unknown;
                })
              : {};
          const parsed = PtyWriteParamsSchema.parse({
            name: rawObj.name ?? rawObj.target,
            text: rawObj.text,
            enter: rawObj.enter ?? rawObj.appendNewline ?? true,
          });
          if (this.interactivePty.has(parsed.name)) {
            this.interactivePty.write(parsed.name, parsed.text, parsed.enter);
            replyOk({ ok: true, backend: "builtin" });
            return;
          }
          if (this.pty) {
            const payload =
              parsed.enter && !parsed.text.endsWith("\n") && !parsed.text.endsWith("\r")
                ? `${parsed.text}\n`
                : parsed.text;
            await this.pty.send(parsed.name, payload);
            replyOk({ ok: true, backend: "herdr" });
            return;
          }
          replyErr(`Unknown PTY terminal: ${parsed.name}`);
          return;
        }

        case "pty.kill": {
          const parsed = PtyKillParamsSchema.parse(params);
          this.detachPtyStream(parsed.name);
          if (this.interactivePty.has(parsed.name)) {
            await this.interactivePty.kill(parsed.name);
            replyOk({ ok: true, backend: "builtin" });
            return;
          }
          if (this.pty) {
            await this.pty.kill(parsed.name);
            replyOk({ ok: true, backend: "herdr" });
            return;
          }
          replyOk({ ok: true });
          return;
        }

        case "pty.attach": {
          const parsed = PtyAttachParamsSchema.parse(params);
          this.detachPtyStream(parsed.name);

          if (!this.interactivePty.has(parsed.name) && parsed.autoStart) {
            // Check if already present in herdr before auto-starting builtin
            let existsInHerdr = false;
            if (this.pty) {
              const existing = await this.pty.list().catch(() => []);
              existsInHerdr = existing.some((t) => (t.name ?? t.address) === parsed.name);
            }
            if (!existsInHerdr) {
              const cwd = parsed.cwd?.trim() || getDefaultPtyCwd(this.workspaceRoots);
              assertPathWithinAllowedRoots(cwd, this.allowedRoots);
              this.interactivePty.start({
                name: parsed.name,
                cwd,
                command: getDefaultPtyShell(),
                cols: parsed.cols,
                rows: parsed.rows,
              });
            }
          }

          if (this.interactivePty.has(parsed.name)) {
            if (parsed.cols && parsed.rows) {
              this.interactivePty.resize(parsed.name, parsed.cols, parsed.rows);
            }
            const history = this.interactivePty.getHistory(parsed.name);
            const info = this.interactivePty.get(parsed.name)!;
            const unsub = this.interactivePty.subscribe(parsed.name, {
              onData: (data) => {
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "stream",
                  method: "pty.output",
                  params: { name: parsed.name, data },
                });
              },
              onExit: (exitCode) => {
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "control",
                  method: "pty.exit",
                  params: { name: parsed.name, exitCode },
                });
              },
            });
            this.ptySubscriptions.set(parsed.name, unsub);
            replyOk({
              name: parsed.name,
              backend: "builtin",
              status: info.status,
              cols: info.cols,
              rows: info.rows,
              history,
            });
            return;
          }

          if (this.pty) {
            const initial = await this.pty.read(parsed.name, 200);
            let lastSnapshot = initial;
            const timer = setInterval(() => {
              if (!this.pty) return;
              void this.pty
                .read(parsed.name, 200)
                .then((snap) => {
                  if (snap === lastSnapshot) return;
                  const delta = computeTerminalSnapshotDelta(lastSnapshot, snap);
                  lastSnapshot = snap;
                  if (delta) {
                    this.sendJson({
                      jsonrpc: "2.0",
                      priority: "stream",
                      method: "pty.output",
                      params: { name: parsed.name, data: delta },
                    });
                  }
                })
                .catch(() => undefined);
            }, 600);
            timer.unref?.();
            this.herdrPollTimers.set(parsed.name, { timer, lastSnapshot });
            replyOk({
              name: parsed.name,
              backend: "herdr",
              status: "running",
              history: initial.replace(/\r?\n/g, "\r\n"),
            });
            return;
          }

          replyErr(`Unknown PTY terminal: ${parsed.name}`);
          return;
        }

        case "pty.detach": {
          const parsed = PtyDetachParamsSchema.parse(params);
          this.detachPtyStream(parsed.name);
          replyOk({ ok: true });
          return;
        }

        case "pty.input": {
          const parsed = PtyInputParamsSchema.parse(params);
          if (this.interactivePty.has(parsed.name)) {
            this.interactivePty.writeRaw(parsed.name, parsed.data);
            replyOk({ ok: true });
            return;
          }
          if (this.pty) {
            await this.pty.send(parsed.name, parsed.data);
            replyOk({ ok: true });
            return;
          }
          replyErr(`Unknown PTY terminal: ${parsed.name}`);
          return;
        }

        case "pty.resize": {
          const parsed = PtyResizeParamsSchema.parse(params);
          if (this.interactivePty.has(parsed.name)) {
            this.interactivePty.resize(parsed.name, parsed.cols, parsed.rows);
          }
          replyOk({ ok: true });
          return;
        }

        // ---------- Browser Engine (vercel-labs/agent-browser) RPCs ----------

        case "browser.acquire": {
          const parsed = BrowserLeaseRequestSchema.parse(params);
          try {
            if (parsed.includeInitialSnapshot) {
              const acquired = await this.browser.acquireTabLeaseWithSnapshot(parsed);
              replyOk(acquired);
            } else {
              const lease = await this.browser.acquireTabLease(parsed);
              replyOk({ lease });
            }
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.escalate_mode": {
          const parsed = BrowserEscalateModeParamsSchema.parse(params);
          try {
            const result = await this.browser.escalateProfileMode(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.focus_window": {
          const parsed = BrowserFocusWindowParamsSchema.parse(params);
          try {
            const result = await this.browser.focusWindow(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.action": {
          const parsed = BrowserActionParamsSchema.parse(params);
          const sensitiveText =
            parsed.action === "insert_text" || parsed.action === "fill" ? parsed.value : undefined;
          try {
            const effectiveParams =
              parsed.action === "upload"
                ? {
                    ...parsed,
                    files: validateBrowserUploadFiles(parsed.files, {
                      allowedRoots: this.allowedRoots,
                      browserProfilesDir: this.browserProfilesDir,
                      profileRootDir: this.profileRootDir,
                    }),
                  }
                : parsed.action === "download" && parsed.savePath !== undefined
                  ? {
                      ...parsed,
                      savePath: validateBrowserDownloadSavePath(parsed.savePath, {
                        allowedRoots: this.allowedRoots,
                        browserProfilesDir: this.browserProfilesDir,
                        profileRootDir: this.profileRootDir,
                      }),
                    }
                  : parsed;
            const result = await this.browser.executeAction(effectiveParams);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err, sensitiveText));
          }
          return;
        }

        case "browser.download_read_chunk": {
          const parsed = BrowserDownloadReadChunkParamsSchema.parse(params);
          try {
            const result = this.browser.readDownloadTransferChunk(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.download_cleanup": {
          const parsed = BrowserDownloadCleanupParamsSchema.parse(params);
          try {
            const result = this.browser.cleanupDownloadTransfer(parsed.transferId);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.flow_run": {
          const parsed = BrowserFlowRunParamsSchema.parse(params);
          try {
            const result = await this.browser.runFlow(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.flow_compile": {
          const parsed = BrowserFlowCompileParamsSchema.parse(params);
          try {
            const result = await this.browser.compileRecordedTrajectory(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.release": {
          const parsed = BrowserReleaseParamsSchema.parse(params);
          const released = await this.browser.releaseTabLease(parsed.leaseId, false);
          replyOk({ released });
          return;
        }

        case "browser.sso_probe": {
          const parsed = BrowserSsoProbeParamsSchema.parse(params);
          const health = await this.browser.probeSsoHealth(parsed);
          replyOk({ health });
          return;
        }

        case "browser.list_profiles": {
          const parsed = BrowserListProfilesParamsSchema.parse(params ?? {});
          const result = await this.browser.listProfiles({ includeSize: parsed.includeSize });
          replyOk(result);
          return;
        }

        case "browser.list_tabs": {
          const parsed = BrowserListTabsParamsSchema.parse(params);
          const result = await this.browser.listTabs(parsed.profileId);
          replyOk(result);
          return;
        }

        case "browser.pause_lease": {
          const parsed = BrowserPauseLeaseParamsSchema.parse(params);
          const result = this.browser.pauseLease(parsed.leaseId, parsed.takeoverId);
          replyOk(result);
          return;
        }

        case "browser.resume_lease": {
          const parsed = BrowserResumeLeaseParamsSchema.parse(params);
          const result = this.browser.resumeLease(parsed.leaseId, parsed.takeoverId);
          replyOk(result);
          return;
        }

        case "browser.focus_tab": {
          const parsed = BrowserFocusTabParamsSchema.parse(params);
          try {
            const result = await this.browser.focusTab(parsed.profileId, parsed.target);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.close_tab": {
          const parsed = BrowserCloseTabParamsSchema.parse(params);
          try {
            const result = await this.browser.closeTab(parsed.profileId, parsed.target);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.navigate": {
          const parsed = BrowserNavigateParamsSchema.parse(params);
          try {
            const result = await this.browser.navigateProfile(parsed);
            replyOk(result);
          } catch (err) {
            replyErr(sanitizeBrowserRpcError(err));
          }
          return;
        }

        case "browser.stream_start": {
          const parsed = BrowserStreamStartParamsSchema.parse(params);
          const requestedViewerId = parsed.viewerId;
          const info = await this.browser.startStream({
            profileId: parsed.profileId,
            ...(requestedViewerId ? { viewerId: requestedViewerId } : {}),
            maxFps: parsed.maxFps,
            onEvent: (event) => {
              const profileId = event.profileId ?? parsed.profileId;
              const viewerId = event.viewerId ?? requestedViewerId;
              if (event.type === "frame") {
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "stream",
                  method: "browser.stream_frame",
                  params: event,
                });
                return;
              }
              if (event.type === "stream_closed") {
                if (viewerId) {
                  this.activeBrowserStreamViewers.delete(`${profileId}\0${viewerId}`);
                }
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: "control",
                  method: "browser.stream_closed",
                  params: {
                    profileId,
                    ...(viewerId ? { viewerId } : {}),
                    ...(event.reason ? { reason: event.reason } : {}),
                  },
                });
                return;
              }
              if (event.type === "stream_ready") {
                // Hub emits the single enriched `stream_ready` (with mode, nodePlatform,
                // pausedBotCount) upon `browser.stream_start` resolution; skip raw duplicate.
                return;
              }
              this.sendJson({
                jsonrpc: "2.0",
                priority: "control",
                method: "browser.stream_event",
                params: {
                  profileId,
                  ...(viewerId ? { viewerId } : {}),
                  event,
                },
              });
            },
          });
          if (this.browser.hasActiveStream(info.profileId, info.viewerId)) {
            this.activeBrowserStreamViewers.set(`${info.profileId}\0${info.viewerId}`, {
              profileId: info.profileId,
              viewerId: info.viewerId,
            });
          }
          replyOk(info);
          return;
        }

        case "browser.stream_stop": {
          const parsed = BrowserStreamStopParamsSchema.parse(params);
          await this.browser.stopStream(parsed.profileId, parsed.viewerId);
          for (const [k, v] of this.activeBrowserStreamViewers.entries()) {
            if (!this.browser.hasActiveStream(v.profileId, v.viewerId)) {
              this.activeBrowserStreamViewers.delete(k);
            }
          }
          replyOk({ ok: true });
          return;
        }

        case "browser.stream_ack": {
          // Real end-to-end ack from Web <canvas> -> Hub -> NodeAgent -> agent-browser (ZERO fabricated acks)
          const parsed = BrowserStreamAckSchema.parse(params);
          const key = parsed.profileId ?? parsed.sessionId ?? "default";
          const forwarded = this.browser.forwardStreamAck(key, parsed.seq, parsed.viewerId);
          replyOk({ forwarded });
          return;
        }

        case "browser.stream_input": {
          const parsed = BrowserStreamInputRpcSchema.safeParse(params);
          if (!parsed.success) {
            replyErr("Invalid browser.stream_input payload");
            return;
          }
          const isInsertText = parsed.data.event.type === "insert_text";
          try {
            const forwarded = await this.browser.forwardStreamInput(
              parsed.data.profileId,
              parsed.data.event,
              parsed.data.viewerId,
            );
            replyOk({ forwarded });
          } catch (err) {
            // NEVER leak password/CJK text or subprocess argv in error responses or logs
            if (isInsertText) {
              replyErr("Browser text input failed");
            } else {
              replyErr(sanitizeBrowserRpcError(err));
            }
          }
          return;
        }

        // ---------- Native Desktop CUA (computer.*) RPCs ----------

        case "computer.capabilities": {
          try {
            const parsed = DesktopCuaCapabilitiesParamsSchema.parse(params ?? {});
            const result = await this.desktopCua.capabilities(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.apps": {
          try {
            const parsed = DesktopCuaAppsParamsSchema.parse(params ?? {});
            const result = await this.desktopCua.apps(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.windows": {
          try {
            const parsed = DesktopCuaWindowsParamsSchema.parse(params ?? {});
            const result = await this.desktopCua.windows(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.preflight": {
          try {
            const parsed = DesktopCuaPreflightParamsSchema.parse(params);
            const result = await this.desktopCua.preflight(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.snapshot": {
          try {
            const parsed = DesktopCuaSnapshotParamsSchema.parse(params);
            const result = await this.desktopCua.snapshot(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.screenshot": {
          try {
            const parsed = DesktopCuaScreenshotParamsSchema.parse(params);
            const result = await this.desktopCua.screenshot(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.action": {
          // NEVER log or echo params.text (AGENTS.md §4.5)
          const rawSensitiveText =
            params &&
            typeof params === "object" &&
            typeof (params as { text?: unknown }).text === "string"
              ? (params as { text: string }).text
              : undefined;
          try {
            const parsed = DesktopCuaActionParamsSchema.parse(params);
            const sensitiveText =
              parsed.action === "type_text" || parsed.action === "set_value"
                ? (parsed.text ?? rawSensitiveText)
                : undefined;
            try {
              const result = await this.desktopCua.action(parsed);
              replyOk(result);
            } catch (err) {
              const formatted = formatDesktopCuaRpcError(err, sensitiveText);
              replyErr(formatted.message, formatted.code, formatted.data);
            }
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err, rawSensitiveText);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.script": {
          // NEVER log or echo raw params.script or typed inputs (AGENTS.md §4.5)
          try {
            const parsed = DesktopCuaScriptParamsSchema.parse(params);
            const result = await this.desktopCua.script(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.flow_run": {
          // NEVER log or echo runtime flow inputs (AGENTS.md §4.5)
          const rawInputs =
            params &&
            typeof params === "object" &&
            (params as { inputs?: unknown }).inputs &&
            typeof (params as { inputs?: unknown }).inputs === "object" &&
            !Array.isArray((params as { inputs?: unknown }).inputs)
              ? ((params as { inputs: Record<string, unknown> }).inputs)
              : undefined;
          const scrubFlowErr = (err: unknown): { code: number; message: string; data?: Record<string, unknown> } => {
            const formatted = formatDesktopCuaRpcError(err);
            if (!rawInputs) return formatted;
            let msg = formatted.message;
            for (const val of Object.values(rawInputs)) {
              if (val === undefined || val === null) continue;
              const str = String(val);
              if (str.length >= 2 && msg.includes(str)) {
                msg = msg.split(str).join("[REDACTED_INPUT]");
              }
            }
            return { ...formatted, message: msg };
          };
          try {
            const parsed = DesktopCuaFlowRunParamsSchema.parse(params);
            const result = await this.desktopCua.runFlow(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = scrubFlowErr(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "computer.flow_compile": {
          try {
            const parsed = DesktopCuaFlowCompileParamsSchema.parse(params);
            const result = await this.desktopCua.compileFlow(parsed);
            replyOk(result);
          } catch (err) {
            const formatted = formatDesktopCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        // ---------- Mobile CUA (mobile.*) RPCs ----------

        case "mobile.capabilities": {
          try {
            const parsed = MobileCuaCapabilitiesParamsSchema.parse(params ?? {});
            const result = await this.mobileCua.capabilities(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.devices": {
          try {
            const parsed = MobileCuaDevicesParamsSchema.parse(params ?? {});
            const result = await this.mobileCua.devices(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.preflight": {
          try {
            const parsed = MobileCuaPreflightParamsSchema.parse(params);
            const result = await this.mobileCua.preflight(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.snapshot": {
          try {
            const parsed = MobileCuaSnapshotParamsSchema.parse(params);
            const result = await this.mobileCua.snapshot(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.screenshot": {
          try {
            const parsed = MobileCuaScreenshotParamsSchema.parse(params);
            const result = await this.mobileCua.screenshot(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.action": {
          const rawSensitiveText =
            params &&
            typeof params === "object" &&
            typeof (params as { text?: unknown }).text === "string"
              ? (params as { text: string }).text
              : undefined;
          try {
            const parsed = MobileCuaActionParamsSchema.parse(params);
            const sensitiveText =
              parsed.action === "type_text" ? (parsed.text ?? rawSensitiveText) : undefined;
            try {
              const result = await this.mobileCua.action(parsed, {
                signal: this.shutdownAbort.signal,
              });
              replyOk(result);
            } catch (err) {
              const formatted = formatMobileCuaRpcError(err, sensitiveText);
              replyErr(formatted.message, formatted.code, formatted.data);
            }
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err, rawSensitiveText);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.script": {
          try {
            const parsed = MobileCuaScriptParamsSchema.parse(params);
            const result = await this.mobileCua.script(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.flow_compile": {
          try {
            const parsed = MobileCuaFlowCompileParamsSchema.parse(params);
            const result = await this.mobileCua.compileFlow(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.flow_run": {
          try {
            const parsed = MobileCuaFlowRunParamsSchema.parse(params);
            const result = await this.mobileCua.runFlow(parsed, {
              signal: this.shutdownAbort.signal,
            });
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.stream_start": {
          try {
            const parsed = MobileCuaStreamStartParamsSchema.parse(params);
            const result = await this.mobileCua.startStream(
              parsed,
              {
                onFrame: (frame) => {
                  if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                  this.sendJson({
                    jsonrpc: "2.0",
                    priority: "stream",
                    method: "mobile.stream_frame",
                    params: frame,
                  });
                },
                onClosed: (evt) => {
                  if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                  this.sendJson({
                    jsonrpc: "2.0",
                    priority: "control",
                    method: "mobile.stream_closed",
                    params: evt,
                  });
                },
              },
              { signal: this.shutdownAbort.signal },
            );
            replyOk(result);
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        case "mobile.stream_ack": {
          try {
            const parsed = MobileCuaStreamAckParamsSchema.parse(params);
            const accepted = this.mobileCua.ackStream(parsed.streamId, parsed.seq);
            if (id !== undefined) {
              replyOk({ ok: accepted });
            }
          } catch (err) {
            if (id !== undefined) {
              const formatted = formatMobileCuaRpcError(err);
              replyErr(formatted.message, formatted.code, formatted.data);
            }
          }
          return;
        }

        case "mobile.stream_stop": {
          try {
            const parsed = MobileCuaStreamStopParamsSchema.parse(params);
            const stopped = this.mobileCua.stopStream(parsed.streamId, "stopped");
            replyOk({ ok: stopped });
          } catch (err) {
            const formatted = formatMobileCuaRpcError(err);
            replyErr(formatted.message, formatted.code, formatted.data);
          }
          return;
        }

        // ---------- Owner-only Node Doctor Diagnostics & Dependency Sync RPC ----------

        case "node.doctor": {
          NodeDoctorParamsSchema.parse(params ?? {});
          const report = await runDoctor({
            ...(this.browserExtraBinDirs.length > 0
              ? { extraBinDirs: this.browserExtraBinDirs }
              : {}),
          });
          const capabilities = await this.buildLiveCapabilities({ refreshDesktopCua: true });
          if (!this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN) {
            this.sendJson({
              jsonrpc: "2.0",
              priority: "control",
              method: "node.capabilities_update",
              params: {
                nodeId: this.identity.nodeId,
                capabilities,
                timestamp: Date.now(),
              },
            });
          }
          replyOk({ report, capabilities, acpWarmPool: this.getAcpWarmPoolStats() });
          return;
        }

        // ---------- Multi-Node Agent CLI Versions, Safe Update & Provider Quota RPCs ----------

        case "node.cli_versions": {
          const parsed = NodeCliVersionsParamsSchema.parse(params ?? {});
          const report = await probeLocalCliVersions({
            force: parsed.force,
            ...(this.browserExtraBinDirs.length > 0
              ? { extraBinDirs: this.browserExtraBinDirs }
              : {}),
            ...this.cliVersionsOptions,
          });
          replyOk({
            ...report,
            nodeId: this.identity.nodeId,
            nodeName: this.name,
          });
          return;
        }

        case "node.cli_update": {
          const parsed = NodeCliUpdateParamsSchema.parse(params ?? {});
          const cliKey = parsed.cli.trim().toLowerCase();
          if (this.cliUpdatesInFlight.has(cliKey)) {
            replyErr(`CLI_UPDATE_IN_PROGRESS: Update for "${cliKey}" is already running on this node`);
            return;
          }
          const matchingProviders =
            cliKey === "agy"
              ? new Set(["agy", "agy-acp", "antigravity"])
              : cliKey === "claude" || cliKey === "claude-agent-acp" || cliKey === "claude-code-acp"
                ? new Set(["claude", "claude-acp", "claude-code", "claude-agent-acp", "claude-code-acp"])
                : cliKey === "codex" || cliKey === "codex-acp"
                  ? new Set(["codex", "codex-acp"])
                  : cliKey === "pi" || cliKey === "pi-acp" || cliKey === "nous-pi-acp"
                    ? new Set(["pi", "pi-acp", "nous-pi-acp"])
                    : new Set([cliKey]);
          if (!parsed.forceIfBusy) {
            const busyRun = [...this.activeRuns.values()].find((r) =>
              matchingProviders.has(r.provider.trim().toLowerCase()),
            );
            if (busyRun) {
              replyErr(
                `PROVIDER_BUSY: Cannot update "${cliKey}" while active session "${busyRun.sessionId}" (${busyRun.provider}) is running on this node`,
              );
              return;
            }
          }
          const evictUpdatedProviderWarmWorkers = async (): Promise<void> => {
            const tasks: Promise<unknown>[] = [];
            for (const [providerId, adapter] of this.adapters.entries()) {
              if (!matchingProviders.has(providerId.trim().toLowerCase())) continue;
              if (typeof adapter.evictIdleWorkers === "function") {
                tasks.push(adapter.evictIdleWorkers());
              }
              tasks.push(this.acpWarmPool.evictForProvider(providerId));
            }
            for (const matchedId of matchingProviders) {
              tasks.push(this.acpWarmPool.evictForProvider(matchedId));
            }
            await Promise.allSettled(tasks);
          };
          this.cliUpdatesInFlight.add(cliKey);
          let postUpdateEvicted = false;
          try {
            await evictUpdatedProviderWarmWorkers();
            const result = await runLocalCliUpdate({
              cli: cliKey,
              ...(this.browserExtraBinDirs.length > 0
                ? { extraBinDirs: this.browserExtraBinDirs }
                : {}),
              ...this.cliVersionsOptions,
              ...this.cliUpdateOptions,
            });
            await evictUpdatedProviderWarmWorkers();
            postUpdateEvicted = true;
            replyOk({
              ...result,
              nodeId: this.identity.nodeId,
            });
          } finally {
            if (!postUpdateEvicted) {
              await evictUpdatedProviderWarmWorkers();
            }
            this.cliUpdatesInFlight.delete(cliKey);
          }
          return;
        }

        case "node.provider_quota": {
          const parsed = NodeProviderQuotaParamsSchema.parse(params ?? {});
          const derivedProviderConfigs = this.buildProviderQuotaConfigs();
          const mergedProviderConfigs =
            Object.keys(derivedProviderConfigs).length > 0 ||
            this.providerQuotaOptions?.providerConfigs
              ? {
                  ...derivedProviderConfigs,
                  ...(this.providerQuotaOptions?.providerConfigs ?? {}),
                }
              : undefined;
          const report = await probeNodeProviderQuota({
            nodeId: this.identity.nodeId,
            provider: parsed.provider,
            allowManualClaudeOAuth: parsed.allowManualClaudeOAuth,
            skipIfCredentialFingerprintMatches: parsed.skipIfCredentialFingerprintMatches,
            ...(parsed.customProviders && parsed.customProviders.length > 0
              ? { customProviders: parsed.customProviders }
              : {}),
            ...(parsed.networkBoundary ? { networkBoundary: parsed.networkBoundary } : {}),
            ...(this.browserExtraBinDirs.length > 0
              ? { extraBinDirs: this.browserExtraBinDirs }
              : {}),
            ...(this.profileRootDir ? { profileRoot: this.profileRootDir } : {}),
            ...this.providerQuotaOptions,
            ...(mergedProviderConfigs ? { providerConfigs: mergedProviderConfigs } : {}),
          });
          replyOk(report);
          return;
        }

        case "node.doctor_sync": {
          const parsed = NodeDoctorSyncParamsSchema.parse(params ?? {});
          if (this.doctorSyncInFlight) {
            replyErr("DOCTOR_SYNC_IN_PROGRESS: Doctor sync is already running on this node");
            return;
          }
          this.doctorSyncInFlight = true;
          try {
            const report = await syncManifestDependencies({
              scope: parsed.scope,
              dryRun: parsed.dryRun,
              installNpmPackages: true,
              ...(this.browserExtraBinDirs.length > 0
                ? { extraBinDirs: this.browserExtraBinDirs }
                : {}),
            });
            this.browser.refreshBinaryPath();
            if (
              !parsed.dryRun &&
              !this.pty &&
              !this.herdrExplicitlyInjected &&
              (findExecutableOnPath("hc") || findExecutableOnPath("herdr-core"))
            ) {
              this.pty = new HerdrPtyRuntime();
              if (this.isConnected) {
                void this.herdrStatusWatcher?.pollOnce({ forceFull: true });
              }
            }
            const capabilities = await this.buildLiveCapabilities({ refreshDesktopCua: true });
            if (!this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN) {
              this.sendJson({
                jsonrpc: "2.0",
                priority: "control",
                method: "node.capabilities_update",
                params: {
                  nodeId: this.identity.nodeId,
                  capabilities,
                  timestamp: Date.now(),
                },
              });
            }
            replyOk({ report, capabilities });
          } finally {
            this.doctorSyncInFlight = false;
          }
          return;
        }

        default:
          replyErr(`Unknown method: ${method}`);
      }
    } catch (err) {
      replyErr(String(err));
    }
  }
}
