import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  deriveSandboxParentProxyFromEnv,
  killProcessTree,
  prepareSandboxedCommand,
  type SandboxSpec,
} from "@nous/node-runtimes";
import {
  classifyProviderModeSemantic,
  classifyToolCategory,
  CollabAcpWireEnvelopeSchema,
  isGenuineDelegationToolName,
  isNativeSubagentSpawnTool,
  isNousHubMcpServerName,
  isToolCallMutating,
  isWriteCapableModeId,
  normalizeSubagentErrorToolName,
  parseSubagentCallId,
  resolveLegacyPermissionMode,
  type AcpExtensionEventPayload,
  type AcpPermissionPolicy,
  type ApprovalDecision,
  type ArtifactRef,
  type CanonicalTurnEvent,
  type EffortLevel,
  type McpServerConfig,
  type NativeMetaEvent,
  type PermissionLevel,
  type PlanEntry,
  type PlanEntryPriority,
  type PlanEntryStatus,
  type PlanUpdateEvent,
  type ProviderCapabilities,
  type ProviderMode,
  type ProviderNativeCapabilitiesSnapshot,
  type ProviderSlashCommand,
  type SessionNativeGoalState,
  type SessionPermissionMode,
  type SteerStrategy,
  type StepUsageEvent,
  type SubagentErrorGroup,
  type SubagentUsageMetrics,
  type ToolCategory,
} from "@nous/protocol";
import { GenerationPhaseTimer } from "./generation-timer.js";
import {
  extractAcpExtensionFromSessionUpdate,
  extractAcpExtensionNotification,
  redactExtensionString,
} from "./acp-extensions.js";
import {
  assemblePromptTextBlocks,
  buildNativeCapabilitiesSnapshot,
  extractAvailableCommandsFromAcp,
  extractAvailableEffortsFromAcp,
  extractAvailableModelsFromAcp,
  extractExtraConfigOptionsFromAcp,
  extractGoalStateFromUpdate,
  extractModesFromAcp,
  extractSupportsEffortFromAcp,
  isCollaborationModeConfigOption,
  isModeConfigOption,
  isModelConfigOption,
  isPrimaryModeConfigOption,
  normalizeCanonicalEffortList,
} from "./native-capabilities.js";
import {
  canUseNativeAcpFork,
  executeAcpNativeFork,
  type AcpForkSessionOptions,
  type AcpForkSessionResult,
} from "./acp-fork.js";
import { sanitizeAgentEnv } from "./env-sanitizer.js";
import {
  AcpTurnError,
  classifyProviderError,
  isAgyVerificationRequiredSentinel,
  sanitizeErrorPartialText,
  type ClassifiedProviderError,
} from "./error-classifier.js";
import {
  AgyParentSubagentSpawnReader,
  deriveAgySessionSwarmDir,
  deriveAgySessionTasksDir,
  deriveAgySessionTranscriptUri,
  deriveAgySubagentLogUri,
  readSubagentInitialPromptFromTranscript,
  SubagentTranscriptReader,
  unwrapJsonQuotedString,
} from "./subagent-transcript.js";
import {
  AgySwarmBoardReader,
  AgySwarmCollabProjector,
  collectSwarmAndSubagentFileSignatures,
  readAgySwarmMembers,
  readAgySwarmPlan,
  stripAgySwarmOpenBoardHint,
  type SwarmFileSignature,
} from "./agy-swarm.js";
import {
  AcpWarmPool,
  NEUTRAL_WARM_POOL_CWD_KEY,
  computeCwdHashOrNeutral,
  computeEnvFingerprint,
  resolveRunnableProviderCommand,
  type AcpWarmPoolKey,
  type WarmAcpClientRouter,
  type WarmAcpHandle,
} from "./acp-warm-pool.js";
import { buildPromptContentBlocks } from "./artifact-prompt.js";
export {
  resolveRunnableProviderCommand,
  type ResolveRunnableCommandOptions,
} from "./acp-warm-pool.js";

export type AcpProviderFamily =
  | "agy"
  | "claude"
  | "codex"
  | "pi"
  | "gemini"
  | "opencode"
  | "custom";

export type WarmPoolTrustTier = "full_access" | "interactive" | "read_only";

export interface AcpServerLaunchConfig {
  id: string;
  /** Canonical provider family resolved BEFORE Windows `.cmd` shim unwrapping. */
  providerFamily?: AcpProviderFamily;
  command: string;
  args?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  /** Provider-specific writable state/auth dirs merged when explicit OS sandboxing (`useSandbox: true`) is enabled. */
  sandboxAllowWriteDirs?: string[];
  /** Provider-specific tightly scoped readable config/auth dirs carved out when explicit OS sandboxing (`useSandbox: true`) is enabled. */
  sandboxAllowReadDirs?: string[];
  /** Provider-specific OS sandbox loopback binding opt-in (e.g. macOS seatbelt for AGY). */
  sandboxAllowLocalBinding?: boolean;
  /** Provider-specific OS sandbox Unix domain socket access opt-in (e.g. AGY local credential daemon). */
  sandboxAllowAllUnixSockets?: boolean;
  /** Provider-specific macOS seatbelt Mach service lookups (e.g. Keychain / TLS trustd for AGY). */
  sandboxAllowMachLookup?: string[];
  /** Optional extra read-only workspace directories mounted via `--add-dir` for AGY ACP sandboxes. */
  additionalReadDirs?: string[];
  /** Optional isolated local directory where non-inline-image artifacts are materialized for this provider. */
  artifactCacheDir?: string;
  /** Optional explicit override for provider-native local video reading capability (defaults to `true` for `agy-acp`). */
  supportsNativeVideoRead?: boolean;
  /** Optional provider-level ACP permission policy (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy?: AcpPermissionPolicy;
  /**
   * Optional CLI bypass flags (e.g. `--dangerously-skip-permissions`) injected ONLY into an
   * isolated `full_access` warm process pool.
   * NEVER injected into `interactive` or `read_only` processes.
   */
  cliBypassArgs?: string[];
  /**
   * Optional CLI flags injected ONLY for custom providers when not in `full_access` mode.
   */
  cliNonBypassArgs?: string[];
  /**
   * Optional environment variables injected ONLY when not in `full_access` mode.
   * Used e.g. by `@agentclientprotocol/codex-acp` (`CODEX_CONFIG={"approvals_reviewer":"user"}`).
   */
  cliNonBypassEnv?: Record<string, string>;
  /** Optional hint that this ACP provider emits cumulative running-total `usage_update` payloads. */
  explicitCumulative?: boolean;
  /** Codex cold-start takes 10-15s; Phase 0 locked default >= 35s. */
  initializeTimeoutMs?: number;
  /** Per-RPC timeout for setup calls (`session/new`, `session/resume`, `session/load`, `session/setConfigOption`), default 30s. */
  setupRpcTimeoutMs?: number;
  /** Bounded retry count for transient cold-start setup RPC timeouts before any prompt is sent (default 1, clamped 0..2). */
  setupRpcColdStartRetries?: number;
  /** Resettable inactivity watchdog timeout during `session/prompt` (default 300_000 ms; paused while L2 approvals are pending; <=0 disables). */
  turnInactivityTimeoutMs?: number;
  /** Bounded hard ceiling (ms) for extending `turnInactivityTimeoutMs` via local AGY background task-log activity heartbeats (default 1_800_000 ms / 30 min; <=0 disables). */
  backgroundTaskHeartbeatMaxMs?: number;
  /** Optional polling interval (ms) for local AGY background task-log activity probe while a non-daemon background command is open (default 10_000 ms). */
  backgroundTaskHeartbeatProbeMs?: number;
  /** Bounded grace timeout (ms) waiting for an in-flight `session/prompt` to settle after sending `session/cancel` for a `cancel_redirect` steer (default 5_000 ms). */
  interruptCancelGraceMs?: number;
  /** Bounded same-session retries when AGY swallows a transient HTTP 403 Verification Required banner (default 1, 0 disables). */
  agyVerificationSentinelMaxRetries?: number;
  /** Backoff delay (ms) before retrying an AGY swallowed HTTP 403 sentinel on the same session (default 6_000 ms). */
  agyVerificationSentinelRetryDelayMs?: number;
  /** Bounded same-session continuation retries when an ACP turn settles cleanly with empty/whitespace-only visible text (default 1, 0 disables). */
  emptyReplyMaxRetries?: number;
  /** Idle timeout before a warm pooled ACP child process is evicted (default 5 min). */
  idleTimeoutMs?: number;
  /** Maximum simultaneous warm processes per adapter (default 8). */
  maxWarmProcesses?: number;
  /** Optional external pre-initialized Warm ACP Process Pool to eliminate cold-start `initialize` latency. */
  warmPool?: AcpWarmPool;
}

export interface AcpAdapterOptions {
  warmPool?: AcpWarmPool;
  /** Bounded same-session retries when AGY swallows a transient HTTP 403 Verification Required banner (default 1, 0 disables). */
  agyVerificationSentinelMaxRetries?: number;
  /** Backoff delay (ms) before retrying an AGY swallowed HTTP 403 sentinel on the same session (default 6_000 ms). */
  agyVerificationSentinelRetryDelayMs?: number;
  /** Bounded same-session continuation retries when an ACP turn settles cleanly with empty/whitespace-only visible text (default 1, 0 disables). */
  emptyReplyMaxRetries?: number;
}

export interface AcpApprovalPrompt {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number | null }>;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpRunTurnOptions {
  runId?: string;
  /** Optional Hub session ID used to scope materialized local artifact cache subdirectories. */
  sessionId?: string;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  /** Compact incremental context refresh (e.g. updated Workstream briefMd) prepended on Turn 2+ warm resume. */
  systemContextUpdate?: string;
  /** Ephemeral per-turn context (e.g. live parent session snapshot for sidechats; injected per turn, never persisted). */
  ephemeralContext?: string;
  model?: string;
  effort?: EffortLevel;
  /** Optional persisted native ACP mode ID to apply on turn start (guarded against write modes on L0). */
  modeId?: string;
  /** Optional persisted extra ACP config options (e.g. `{ fast: "on" }`) to apply on turn start. */
  extraConfigOptions?: Record<string, string>;
  nativeSessionRef?: string;
  /** Turn permission level (`L0` | `L1` | `L2`) used for legacy compatibility and fail-closed `L0` clamping. */
  permissionLevel?: PermissionLevel;
  /** Canonical harness-aligned session permission mode (`full_access` | `auto_edit` | `ask` | `read_only`). */
  permissionMode?: SessionPermissionMode;
  /** Optional per-turn legacy ACP permission policy override (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy?: AcpPermissionPolicy;
  /** Optional extra read-only workspace directories mounted via `--add-dir` for AGY ACP sandboxes. */
  additionalReadDirs?: string[];
  /** Optional isolated local directory where non-inline-image artifacts are materialized for this provider. */
  artifactCacheDir?: string;
  /** Optional explicit override for provider-native local video reading capability (defaults to `true` for `agy-acp`). */
  supportsNativeVideoRead?: boolean;
  artifacts?: ArtifactRef[];
  sandbox?: SandboxSpec | null;
  mcpServers?: McpServerConfig[];
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  /** Optional guard returning true when a policy/permission rejection or pending user decision occurred in this turn (suppresses automatic empty-reply recovery). */
  shouldSkipEmptyReplyRecovery?: () => boolean;
  signal?: AbortSignal;
}

export interface AcpUsageMetrics {
  /** Canonical total input tokens (inclusive of cachedTokens). */
  inputTokens: number;
  /** Uncached/incremental input tokens (inputTokens - cachedTokens). */
  uncachedInputTokens?: number;
  cachedTokens: number;
  outputTokens: number;
  /** Peak single-call context occupancy tokens observed during the turn (never cumulative multi-step sum). */
  peakContextTokens?: number;
  /** Pure LLM generation time in ms (sum of active thinking/text bursts, excluding tool/approval waits). */
  generationMs?: number;
  /** Time to first token in ms (prompt dispatch to first thinking_delta or text_delta). */
  ttftMs?: number;
  /** Optional provider-reported or catalog-estimated USD cost for this step/turn. */
  costUsd?: number;
}

export interface AcpTurnResult {
  stopReason: string;
  finalText: string;
  /** Optional pre-tool intermediate narration segments separated from `finalText` by tool calls. */
  narrationSegments?: string[];
  sessionId: string;
  capabilities: ProviderCapabilities;
  /** PID of the ACP child process that executed this turn (verifies warm-pool reuse). */
  pid?: number;
  /** True when `nativeSessionRef` was reused/resumed without creating a blank session. */
  resumed: boolean;
  usage?: AcpUsageMetrics;
  /** Number of conservatively mutating tool calls observed during this turn (Zero-Mutation Gate). */
  mutatingToolCalls?: number;
  /** Latest normalized provider native capabilities snapshot (commands, modes, extraConfigOptions, goalState). */
  nativeCapabilities?: ProviderNativeCapabilitiesSnapshot;
}

export interface AcpSteerResult {
  delivered: boolean;
  mode: "native_steer" | "prompt_followup" | "cancel_redirect" | "not_running";
}

interface TrackedSubagentState {
  subagentId: string;
  parentCallId?: string;
  role?: string;
  agentType?: string;
  model?: string;
  promptPreview?: string;
  prompt?: string;
  workspaceUris?: string[];
  logAbsoluteUri?: string;
  startedAt: number;
  lastActivityAt: number;
  completedAt?: number;
  stepCount: number;
  successCount: number;
  errorCount: number;
  consecutiveErrorCount: number;
  maxConsecutiveErrors: number;
  errorGroups: Map<string, SubagentErrorGroup>;
  currentAction?: string;
  thinkingPreview?: string;
  summaryPreview?: string;
  finalReport?: string;
  errorMessage?: string;
  usage?: SubagentUsageMetrics;
  lastProgressEmittedAt: number;
  reportedBack: boolean;
  spawnEmitted: boolean;
  doneEmitted: boolean;
  isAsyncLauncher: boolean;
  lastEmittedThoughtText?: string;
  lastEmittedMessageText?: string;
}

interface PendingSubagentSpawnMeta {
  role?: string;
  agentType?: string;
  model?: string;
  promptPreview?: string;
  prompt?: string;
  isAsyncLauncher: boolean;
  isSwarmSpawn?: boolean;
  swarmBaseName?: string;
  swarmTasks?: string[];
  swarmCopyCount?: number;
  startedAt: number;
  subagentId?: string;
}

interface TrackedSwarmMemberMeta {
  name: string;
  wakeMode?: string;
  hadWorkingState: boolean;
  hasBoardPost: boolean;
  lastBoardPostText?: string;
  killed: boolean;
}

export interface OpenClientScheduleTimerInfo {
  callId: string;
  toolName: string;
  durationSeconds?: number;
  cronExpression?: string;
  startedAt: number;
}

interface ActiveTurnContext {
  runId: string;
  sessionId: string;
  hubSessionId?: string;
  providerConfig: AcpServerLaunchConfig;
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  textChunks: string[];
  /** Non-empty assistant text segments flushed before non-subagent `tool_call` boundaries. */
  preToolSegments: string[];
  /** Assistant text chunks accumulated since the last non-subagent `tool_call` boundary (persists across queued steers). */
  postToolTextChunks: string[];
  /** Assistant text chunks emitted since the last parent `tool_call` or prompt round boundary (for mid-turn AGY 403 sentinel detection). */
  trailingTextChunks: string[];
  toolStartTimes: Map<string, number>;
  closedToolCallIds: Set<string>;
  toolNamesByCallId: Map<
    string,
    { name?: string; title?: string; toolCategory?: ToolCategory; rawInput?: unknown }
  >;
  openClientScheduleTimers: Map<string, OpenClientScheduleTimerInfo>;
  toolSubagentMetaByCallId: Map<
    string,
    { isSubagentTool: boolean; subagentId: string; subagentRole?: string }
  >;
  subagentsById: Map<string, TrackedSubagentState>;
  subagentSpawnByParentCallId: Map<string, PendingSubagentSpawnMeta>;
  unlinkedPendingSpawns: Array<{ callId: string; meta: PendingSubagentSpawnMeta }>;
  transcriptReaders: Map<string, SubagentTranscriptReader>;
  transcriptPollTimer: ReturnType<typeof setInterval> | null;
  bgHeartbeatTimer: ReturnType<typeof setInterval> | null;
  swarmDir?: string;
  swarmActive: boolean;
  swarmToolInvoked: boolean;
  swarmPromptHint: boolean;
  swarmBoardReader?: AgySwarmBoardReader;
  swarmCollabProjector?: AgySwarmCollabProjector;
  swarmMembersByConvId: Map<string, TrackedSwarmMemberMeta>;
  parentSpawnReader?: AgyParentSubagentSpawnReader;
  subagentActivitySeq: number;
  lastToolPlanSignatureByCallId: Map<string, string>;
  hasNativePlan: boolean;
  usageUpdates: AcpUsageMetrics[];
  lastUsageUpdate: AcpUsageMetrics | null;
  peakContextTokens: number | null;
  stepUsageCount: number;
  roundToolCallIds: Set<string>;
  mutatingToolCallIds: Set<string>;
  explicitCumulative: boolean;
  priorRoundUsage: AcpUsageMetrics | null;
  queuedSteers: Array<{
    steerId?: string;
    text: string;
    mode: "prompt_followup" | "cancel_redirect";
  }>;
  consumedSteerIds: Set<string>;
  externalAborted: boolean;
  hasThinking: boolean;
  hadToolCalls: boolean;
  hadPermissionRejection: boolean;
  hadUserDecisionToolCall: boolean;
  triggerInterruptCancel?: () => void;
  genTimer: GenerationPhaseTimer;
  pendingApprovalCount: number;
  onActivity?: () => void;
  onToolStateChanged?: () => void;
  onApprovalPauseChanged?: () => void;
}

interface WarmProcessEntry {
  key: string;
  cwd: string;
  permissionLevel?: PermissionLevel;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  pid?: number;
  childClosed: Promise<void>;
  cleanupSandbox: () => void;
  conn: acp.ClientConnection;
  warmHandle?: WarmAcpHandle;
  capabilities: ProviderCapabilities;
  supportsNativeSystemPrompt: boolean;
  supportsAgyMetaSystemPrompt: boolean;
  supportsSessionResumeMethod: boolean;
  supportsSessionLoadMethod: boolean;
  supportsSessionForkMethod: boolean;
  supportsImagePrompt: boolean;
  supportsMetaSteeringRequest: boolean;
  supportsSessionSteerNotification: boolean;
  stderrBuf: string;
  knownSessions: Set<string>;
  sessionHubMcpUrls: Map<string, string>;
  sessionConfigOptions: Map<string, acp.SessionConfigOption[]>;
  sessionModes: Map<
    string,
    {
      availableModes: ProviderMode[];
      currentModeId: string | null;
      modeConfigOptionId: string | null;
      hasExplicitModes: boolean;
      explicitModeIds?: Set<string>;
    }
  >;
  sessionAvailableCommands: Map<string, ProviderSlashCommand[]>;
  sessionGoalState: Map<string, SessionNativeGoalState | null>;
  appliedOptions: Map<string, { model?: string; effort?: string }>;
  appliedModes: Map<string, string>;
  appliedExtraConfigOptions: Map<string, Record<string, string>>;
  systemPromptAppliedSessions: Set<string>;
  activeTurnsBySession: Map<string, ActiveTurnContext>;
  inFlightCount: number;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
  alive: boolean;
  /** True when marked unhealthy/draining while other concurrent turns are still in flight. */
  draining: boolean;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  supportsSteer: false,
  supportsEffort: false,
  supportsNativeResume: false,
  supportsToolInterception: true,
  supportsNativeRollback: false,
  supportsMcpOverAcp: false,
  supportsNativeFork: false,
};

export function resolveFinalTurnTextAndNarration(params: {
  preToolSegments: readonly string[];
  postToolTextChunks: readonly string[];
  fullTextChunks: readonly string[];
  stripSwarmHint?: boolean;
}): { finalText: string; narrationSegments?: string[] } {
  const normalizeSegment = (raw: string): string =>
    params.stripSwarmHint ? stripAgySwarmOpenBoardHint(raw) : raw;

  const nonEmptyPreTool = params.preToolSegments
    .map((seg) => normalizeSegment(seg).trim())
    .filter((seg) => seg.length > 0);
  const rawPostTool = normalizeSegment(params.postToolTextChunks.join(""));

  if (rawPostTool.trim().length > 0) {
    return {
      finalText: rawPostTool,
      ...(nonEmptyPreTool.length > 0 ? { narrationSegments: nonEmptyPreTool } : {}),
    };
  }

  // Safe fallback: if the model emitted its real final answer before invoking a trailing
  // side-effect tool (e.g. memory save / wakeup) with zero text afterward, promote the last
  // non-empty pre-tool segment to `finalText` and keep earlier segments in `narrationSegments`.
  if (nonEmptyPreTool.length > 0) {
    const finalText = nonEmptyPreTool[nonEmptyPreTool.length - 1]!;
    const earlier = nonEmptyPreTool.slice(0, -1);
    return {
      finalText,
      ...(earlier.length > 0 ? { narrationSegments: earlier } : {}),
    };
  }

  return { finalText: normalizeSegment(params.fullTextChunks.join("")) };
}

export function extractHonestCapabilities(init: acp.InitializeResponse): ProviderCapabilities {
  const caps = init.agentCapabilities as Record<string, unknown> | undefined;
  const meta = (init as Record<string, unknown>)._meta as Record<string, unknown> | undefined;
  const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
  const mcpCaps = caps?.mcpCapabilities as Record<string, unknown> | undefined;
  const steeringMeta = meta?.steering as { supported?: boolean } | undefined;

  return {
    supportsSteer: Boolean(steeringMeta?.supported || sessCaps?.steer),
    supportsEffort: Boolean(
      sessCaps?.options || sessCaps?.configOptions || meta?.supportsConfigOptions,
    ),
    supportsNativeResume: Boolean(caps?.loadSession || sessCaps?.resume),
    supportsToolInterception: true, // Standard ACP client handles session/request_permission
    supportsNativeRollback: Boolean(sessCaps?.rewind || meta?.sessionRewind),
    supportsMcpOverAcp: Boolean(mcpCaps?.acp || mcpCaps?.http),
    supportsNativeFork: Boolean(sessCaps?.fork),
  };
}

export function mapDecisionToAcpOption(
  decision: ApprovalDecision,
  options: Array<{ optionId: string; name: string; kind: string }>,
  opts?: { providerFamily?: AcpProviderFamily },
): string | null {
  if (decision === "allow_session" || decision === "allow_tree") {
    // Map `allow_session` -> `allow_always` ONLY for in-memory session-scoped harness options
    // (e.g. Codex `acceptForSession` / `approved-for-session`). Keep `allow_once` + NodeAgent
    // memory cache where `allow_always` persists to disk (e.g. Claude `settings.local.json`).
    const isSessionScopedAlways = (o: { optionId: string; name: string; kind: string }): boolean => {
      if (o.kind !== "allow_always") return false;
      if (opts?.providerFamily === "claude") return false;
      if (/session/i.test(o.optionId) || /\bsession\b/i.test(o.name)) {
        return true;
      }
      if (opts?.providerFamily === "codex") {
        return true;
      }
      return false;
    };
    return (
      options.find(isSessionScopedAlways)?.optionId ??
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  if (decision === "allow_once") {
    return (
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  // Reject: prefer Codex `Decline` ("continue without running") over `Cancel` (which aborts the whole turn).
  // Fail-closed: never fall back to an arbitrary/allow option when rejecting.
  return (
    options.find(
      (o) =>
        o.kind === "reject_once" &&
        /\bdecline\b/i.test(`${o.optionId} ${o.name}`),
    )?.optionId ??
    options.find(
      (o) =>
        o.kind === "reject_once" &&
        !/\bcancel\b/i.test(`${o.optionId} ${o.name}`),
    )?.optionId ??
    options.find((o) => o.kind === "reject_once")?.optionId ??
    options.find((o) => o.kind === "reject_always")?.optionId ??
    null
  );
}

function toAcpMcpServers(mcpServers: McpServerConfig[] | undefined): acp.McpServer[] {
  const out: acp.McpServer[] = [];
  for (const srv of mcpServers ?? []) {
    if (srv.type === "http" || srv.type === "sse") {
      out.push({
        type: srv.type,
        name: srv.name,
        url: srv.url,
        headers: srv.headers.map((h) => ({ name: h.name, value: h.value })),
      });
    } else {
      out.push({
        name: srv.name,
        command: srv.command,
        args: srv.args,
        env: srv.env.map((e) => ({ name: e.name, value: e.value })),
      });
    }
  }
  return out;
}

const SINGLE_CLI_BYPASS_FLAGS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--bypass-permissions",
  "--yolo",
  "--full-auto",
] as const;

const PAIRED_CLI_BYPASS_FLAGS: ReadonlyArray<{ flag: string; bypassValue: string }> = [
  { flag: "--permission-mode", bypassValue: "bypasspermissions" },
  { flag: "--approval-mode", bypassValue: "yolo" },
  { flag: "--ask-for-approval", bypassValue: "never" },
  { flag: "-a", bypassValue: "never" },
];

function isSingleBypassArg(arg: string): boolean {
  for (const flag of SINGLE_CLI_BYPASS_FLAGS) {
    if (arg === flag || arg.startsWith(`${flag}=`)) {
      return true;
    }
  }
  return false;
}

function isPairedBypassEqualsArg(arg: string): boolean {
  for (const { flag, bypassValue } of PAIRED_CLI_BYPASS_FLAGS) {
    if (arg.startsWith(`${flag}=`) && arg.slice(flag.length + 1).toLowerCase() === bypassValue) {
      return true;
    }
  }
  return false;
}

function isPairedBypassPair(arg: string, nextArg: string | undefined): boolean {
  if (nextArg === undefined) return false;
  const lowerNext = nextArg.toLowerCase();
  for (const { flag, bypassValue } of PAIRED_CLI_BYPASS_FLAGS) {
    if (arg === flag && lowerNext === bypassValue) {
      return true;
    }
  }
  return false;
}

/**
 * Deduplicates CLI bypass arguments while preserving 2-token pairs (e.g. `["--ask-for-approval", "never"]`)
 * as atomic units so paired values are never orphaned or dropped.
 */
export function mergeCliBypassArgs(...lists: Array<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const arg = list[i]!;
      const next = list[i + 1];
      if (isPairedBypassPair(arg, next)) {
        const key = `${arg}\0${next!.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(arg, next!);
        }
        i += 1;
        continue;
      }
      if (!seen.has(arg)) {
        seen.add(arg);
        out.push(arg);
      }
    }
  }
  return out;
}

/**
 * Strips all single-token, `=value`, and 2-token paired CLI permission/sandbox bypass flags from `args`
 * using a bounded fixed-point loop so adversarial interleaved/nested sequences
 * (e.g. `["--permission-mode", "--yolo", "bypassPermissions"]`) cannot collapse into a surviving
 * bypass flag after a single pass. Preserves non-bypass flags verbatim. Extracted bypass flags are
 * only re-attached by `resolveEffectiveSpawnArgs` inside isolated non-`L0` `bypass` pools.
 */
export function stripCliBypassFlags(args: readonly string[]): {
  cleanArgs: string[];
  extractedBypassArgs: string[];
} {
  let current = [...args];
  const rawBypassArgs: string[] = [];
  const maxPasses = Math.min(64, Math.max(8, current.length));

  for (let pass = 0; pass < maxPasses; pass++) {
    const nextClean: string[] = [];
    let changed = false;

    for (let i = 0; i < current.length; i++) {
      const arg = current[i]!;
      if (isSingleBypassArg(arg) || isPairedBypassEqualsArg(arg)) {
        rawBypassArgs.push(arg);
        changed = true;
        continue;
      }
      const next = current[i + 1];
      if (isPairedBypassPair(arg, next)) {
        rawBypassArgs.push(arg, next!);
        i += 1;
        changed = true;
        continue;
      }
      nextClean.push(arg);
    }

    current = nextClean;
    if (!changed) break;
  }

  return {
    cleanArgs: current,
    extractedBypassArgs: mergeCliBypassArgs(rawBypassArgs),
  };
}

/**
 * Resolves canonical `AcpProviderFamily` from `id` and raw executable `command`.
 * Must be invoked BEFORE `unwrapWindowsCommandShim` so Windows `.cmd` unwrapping
 * (`node.exe <entrypoint.js>`) never breaks provider detection.
 */
export function detectProviderFamily(
  id: string | undefined,
  rawCommand: string,
): AcpProviderFamily {
  const normId = (id ?? "").trim().toLowerCase();
  const rawBase = (rawCommand.split(/[\\/]/).pop() ?? "").trim().toLowerCase();
  const base = rawBase.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");

  if (normId === "agy-acp" || normId === "agy" || base === "agy" || base === "agy-acp") {
    return "agy";
  }
  if (
    normId === "claude-acp" ||
    normId === "claude-code-acp" ||
    normId === "claude" ||
    base === "claude-agent-acp" ||
    base === "claude-code-acp" ||
    base === "claude"
  ) {
    return "claude";
  }
  if (normId === "codex-acp" || normId === "codex" || base === "codex-acp" || base === "codex") {
    return "codex";
  }
  if (
    normId === "pi-acp" ||
    normId === "pi" ||
    base === "nous-pi-acp" ||
    base === "pi-acp"
  ) {
    return "pi";
  }
  if (
    normId === "gemini-cli" ||
    normId === "gemini-acp" ||
    normId === "gemini" ||
    base === "gemini" ||
    base === "gemini-cli"
  ) {
    return "gemini";
  }
  if (
    normId === "opencode" ||
    normId === "opencode-acp" ||
    base === "opencode" ||
    base === "opencode-acp"
  ) {
    return "opencode";
  }
  return "custom";
}

export function resolveProviderFamily(
  config: Pick<AcpServerLaunchConfig, "id" | "command" | "providerFamily">,
): AcpProviderFamily {
  if (config.providerFamily) return config.providerFamily;
  return detectProviderFamily(config.id, config.command);
}

export function resolveWarmPoolTrustTier(mode: SessionPermissionMode): WarmPoolTrustTier {
  if (mode === "read_only") return "read_only";
  if (mode === "full_access") return "full_access";
  return "interactive";
}

export function getTargetHarnessModeId(
  family: AcpProviderFamily,
  mode: SessionPermissionMode,
): string | null {
  switch (family) {
    case "agy":
      if (mode === "full_access") return null;
      if (mode === "auto_edit") return "accept-edits";
      return "default";
    case "claude":
      if (mode === "full_access") return "bypassPermissions";
      if (mode === "auto_edit") return "acceptEdits";
      return "default";
    case "codex":
      if (mode === "full_access") return "agent-full-access";
      if (mode === "auto_edit") return "workspace-write";
      return "read-only";
    case "pi":
      return mode;
    case "gemini":
      if (mode === "full_access") return "yolo";
      if (mode === "auto_edit") return "auto_edit";
      return "default";
    case "opencode":
      return "build";
    case "custom":
      return null;
  }
}

export function isAgyAcpConfig(
  config: Pick<AcpServerLaunchConfig, "id" | "command" | "providerFamily">,
): boolean {
  if (config.providerFamily) {
    return config.providerFamily === "agy";
  }
  const cmdBase = (config.command.split(/[\\/]/).pop() ?? "").toLowerCase();
  return (
    config.id === "agy-acp" ||
    cmdBase === "agy" ||
    cmdBase === "agy.exe" ||
    cmdBase === "agy.cmd"
  );
}

function stripModeSpecificFlags(args: readonly string[], family: AcpProviderFamily): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (family === "gemini") {
      if (arg === "--approval-mode") {
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (arg.startsWith("--approval-mode=")) {
        continue;
      }
    }
    if (family === "pi" && arg === "--read-only") {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function mergeCodexApprovalsReviewerUser(existingCodexConfig?: string): string {
  if (typeof existingCodexConfig === "string" && existingCodexConfig.trim()) {
    try {
      const parsed: unknown = JSON.parse(existingCodexConfig);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(obj, "approvals_reviewer")) {
          return JSON.stringify(obj);
        }
        return JSON.stringify({ ...obj, approvals_reviewer: "user" });
      }
    } catch {
      // Invalid JSON falls back to safe default
    }
  }
  return JSON.stringify({ approvals_reviewer: "user" });
}

const OPENCODE_PERMISSION_BY_MODE: Record<SessionPermissionMode, string> = {
  full_access: '{"*":"allow"}',
  auto_edit:
    '{"*":"ask","read":"allow","grep":"allow","glob":"allow","list":"allow","edit":"allow","write":"allow"}',
  ask: '{"*":"ask","read":"allow","grep":"allow","glob":"allow","list":"allow"}',
  read_only: '{"*":"deny","read":"allow","grep":"allow","glob":"allow","list":"allow"}',
};

function resolveEffectiveModeForSpawn(
  permissionLevel: PermissionLevel | undefined,
  effectiveAcpPolicy: AcpPermissionPolicy | undefined,
  explicitPermissionMode?: SessionPermissionMode,
): SessionPermissionMode {
  return resolveLegacyPermissionMode({
    permissionMode: explicitPermissionMode,
    permissionLevel,
    acpPermissionPolicy: effectiveAcpPolicy,
  });
}

function normalizeAdditionalReadDirsForSpawn(
  dirs?: readonly string[],
  opts: { ignoreMissing?: boolean } = {},
): string[] {
  if (!Array.isArray(dirs) || dirs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    const key =
      process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    if (opts.ignoreMissing && !existsSync(abs)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

function stripAndCollectAddDirFlags(args: readonly string[]): {
  argsWithoutAddDir: string[];
  existingAddDirs: string[];
} {
  const argsWithoutAddDir: string[] = [];
  const existingAddDirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--add-dir") {
      const next = args[i + 1];
      if (typeof next === "string" && next.trim().length > 0) {
        existingAddDirs.push(next.trim());
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--add-dir=")) {
      const val = arg.slice("--add-dir=".length).trim();
      if (val) existingAddDirs.push(val);
      continue;
    }
    argsWithoutAddDir.push(arg);
  }
  return { argsWithoutAddDir, existingAddDirs };
}

/**
 * Computes the warm ACP child process pool key with 3-tier trust isolation:
 * - `full_access`: default owner boot-prewarmed pool (isolated from interactive & read_only)
 * - `interactive`: shared pool for `auto_edit` and `ask` (env-partitioned for Codex/OpenCode)
 * - `read_only`: physically isolated PIDs for IM guests / L0 (never shared with full_access or interactive)
 */
export function computePoolKey(
  providerId: string,
  cwd: string,
  sandbox: SandboxSpec | null | undefined,
  permissionLevel?: PermissionLevel,
  acpPermissionPolicy?: AcpPermissionPolicy,
  additionalReadDirs?: readonly string[],
  permissionMode?: SessionPermissionMode,
): string {
  const normCwd = resolve(cwd);
  const effectiveMode = resolveEffectiveModeForSpawn(
    permissionLevel,
    acpPermissionPolicy,
    permissionMode,
  );
  const trustTier = resolveWarmPoolTrustTier(effectiveMode);
  const family = detectProviderFamily(providerId, providerId);
  // Codex and OpenCode set mode-specific spawn env (`INITIAL_AGENT_MODE` / `OPENCODE_PERMISSION`)
  // that differs between `auto_edit` and `ask`, so partition them cleanly within `interactive`.
  const tierKey =
    trustTier === "interactive" && (family === "codex" || family === "opencode")
      ? `${trustTier}:${effectiveMode}`
      : trustTier;
  const sandboxSig = sandbox
    ? JSON.stringify({
        allowWriteDirs: [...sandbox.allowWriteDirs].map((d) => resolve(d)).sort(),
        allowReadDirs: [...(sandbox.allowReadDirs ?? [])].map((d) => resolve(d)).sort(),
        denyReadDirs: [...(sandbox.denyReadDirs ?? [])].map((d) => resolve(d)).sort(),
        denyWriteDirs: [...(sandbox.denyWriteDirs ?? [])].map((d) => resolve(d)).sort(),
        allowedDomains: [...(sandbox.allowedDomains ?? [])].sort(),
        ...(sandbox.parentProxy ? { parentProxy: sandbox.parentProxy } : {}),
        ...(sandbox.allowLocalBinding !== undefined
          ? { allowLocalBinding: sandbox.allowLocalBinding }
          : {}),
        ...(sandbox.allowLocalPorts?.length
          ? { allowLocalPorts: [...sandbox.allowLocalPorts].sort((a, b) => a - b) }
          : {}),
        ...(sandbox.allowUnixSockets?.length
          ? { allowUnixSockets: [...sandbox.allowUnixSockets].sort() }
          : {}),
        ...(sandbox.allowAllUnixSockets !== undefined
          ? { allowAllUnixSockets: sandbox.allowAllUnixSockets }
          : {}),
        ...(sandbox.allowMachLookup?.length
          ? { allowMachLookup: [...sandbox.allowMachLookup].sort() }
          : {}),
      })
    : "unsandboxed";
  const normAddDirs = normalizeAdditionalReadDirsForSpawn(additionalReadDirs);
  const addDirsSuffix =
    normAddDirs.length > 0 ? `\0addDirs:${[...normAddDirs].sort().join("\0")}` : "";
  const digest = createHash("sha256")
    .update(`${providerId}\0${normCwd}\0${sandboxSig}\0${tierKey}${addDirsSuffix}`)
    .digest("hex")
    .slice(0, 16);
  return `${providerId}:${digest}`;
}

/**
 * Resolves the exact CLI args used to spawn an ACP worker for the resolved `SessionPermissionMode`.
 * Enforces exact 6-harness 1:1 permission mapping:
 * - AGY: `--dangerously-skip-permissions` under `full_access`; none under `auto_edit`/`ask`/`read_only`
 * - Claude / Codex / OpenCode: no CLI bypass flags (and no dead Codex `-c approvals_reviewer="user"`)
 * - Pi: `--bypass-permissions` under `full_access`, `--read-only` under `read_only`, neither under `auto_edit`/`ask`
 * - Gemini: `--approval-mode=yolo` under `full_access`, `--approval-mode=default` under `auto_edit`/`ask`/`read_only`
 */
export function resolveEffectiveSpawnArgs(
  config: AcpServerLaunchConfig,
  permissionLevel: PermissionLevel | undefined,
  effectiveAcpPolicy?: AcpPermissionPolicy,
  extraAdditionalReadDirs?: readonly string[],
  opts?: { ignoreMissingReadDirs?: boolean; permissionMode?: SessionPermissionMode },
): string[] {
  const family = resolveProviderFamily(config);
  const effectiveMode = resolveEffectiveModeForSpawn(
    permissionLevel,
    effectiveAcpPolicy ?? config.acpPermissionPolicy,
    opts?.permissionMode,
  );
  const { cleanArgs: strippedArgs, extractedBypassArgs } = stripCliBypassFlags(config.args ?? []);
  let baseArgs = stripModeSpecificFlags(strippedArgs, family);

  if (family === "agy") {
    const { argsWithoutAddDir, existingAddDirs } = stripAndCollectAddDirFlags(baseArgs);
    const mergedDirs = normalizeAdditionalReadDirsForSpawn(
      [...existingAddDirs, ...(config.additionalReadDirs ?? []), ...(extraAdditionalReadDirs ?? [])],
      { ignoreMissing: opts?.ignoreMissingReadDirs === true },
    );
    if (existingAddDirs.length > 0 || mergedDirs.length > 0) {
      baseArgs = [...argsWithoutAddDir];
      for (const dir of mergedDirs) {
        baseArgs.push("--add-dir", dir);
      }
    }
    if (effectiveMode === "full_access") {
      const bypassArgs =
        config.cliBypassArgs && config.cliBypassArgs.length > 0
          ? mergeCliBypassArgs(config.cliBypassArgs, extractedBypassArgs)
          : ["--dangerously-skip-permissions"];
      return [...baseArgs, ...bypassArgs];
    }
    return baseArgs;
  }

  if (family === "pi") {
    if (effectiveMode === "full_access") {
      const bypassArgs =
        config.cliBypassArgs && config.cliBypassArgs.length > 0
          ? mergeCliBypassArgs(config.cliBypassArgs, extractedBypassArgs)
          : ["--bypass-permissions"];
      return [...baseArgs, ...bypassArgs];
    }
    if (effectiveMode === "read_only") {
      return [...baseArgs, "--read-only"];
    }
    return baseArgs;
  }

  if (family === "gemini") {
    const approvalFlag =
      effectiveMode === "full_access" ? "--approval-mode=yolo" : "--approval-mode=default";
    return [...baseArgs, approvalFlag];
  }

  if (family === "claude" || family === "codex" || family === "opencode") {
    return baseArgs;
  }

  // Custom provider fallback
  if (effectiveMode === "full_access") {
    const bypassArgs =
      config.cliBypassArgs && config.cliBypassArgs.length > 0
        ? mergeCliBypassArgs(config.cliBypassArgs, extractedBypassArgs)
        : extractedBypassArgs;
    return bypassArgs.length > 0 ? [...baseArgs, ...bypassArgs] : baseArgs;
  }
  if (config.cliNonBypassArgs && config.cliNonBypassArgs.length > 0) {
    const { cleanArgs: safeNonBypassArgs } = stripCliBypassFlags(config.cliNonBypassArgs);
    if (safeNonBypassArgs.length > 0) {
      return [...baseArgs, ...safeNonBypassArgs];
    }
  }
  return baseArgs;
}

/**
 * Resolves the effective extra environment variables used to spawn an ACP worker
 * for the resolved `SessionPermissionMode`:
 * - Codex: `INITIAL_AGENT_MODE` (`agent-full-access` | `workspace-write` | `read-only`);
 *   omits `CODEX_CONFIG` override under `full_access`, injects `{ approvals_reviewer: "user" }` otherwise.
 * - Claude: injects `IS_SANDBOX=1` under `full_access` ONLY when running as root without sandbox.
 * - OpenCode: injects mode-exact `OPENCODE_PERMISSION` JSON.
 */
export function resolveEffectiveSpawnEnv(
  config: Pick<
    AcpServerLaunchConfig,
    "id" | "command" | "providerFamily" | "extraEnv" | "cliNonBypassEnv" | "acpPermissionPolicy"
  >,
  permissionLevel: PermissionLevel | undefined,
  effectiveAcpPolicy?: AcpPermissionPolicy,
  opts?: { permissionMode?: SessionPermissionMode; useSandbox?: boolean; isRoot?: boolean },
): Record<string, string> {
  const merged: Record<string, string> = { ...(config.extraEnv ?? {}) };
  const family = resolveProviderFamily({
    id: config.id ?? "",
    command: config.command ?? "",
    providerFamily: config.providerFamily,
  });
  const effectiveMode = resolveEffectiveModeForSpawn(
    permissionLevel,
    effectiveAcpPolicy ?? config.acpPermissionPolicy,
    opts?.permissionMode,
  );

  if (family === "codex") {
    if (effectiveMode === "full_access") {
      merged.INITIAL_AGENT_MODE = "agent-full-access";
      // Do NOT inject CODEX_CONFIG override under full_access
      return merged;
    }
    merged.INITIAL_AGENT_MODE =
      effectiveMode === "auto_edit" ? "workspace-write" : "read-only";
    merged.CODEX_CONFIG = mergeCodexApprovalsReviewerUser(
      merged.CODEX_CONFIG ?? config.cliNonBypassEnv?.CODEX_CONFIG,
    );
    return merged;
  }

  if (family === "claude") {
    if (effectiveMode === "full_access") {
      const runningAsRoot =
        opts?.isRoot !== undefined
          ? opts.isRoot
          : typeof process.getuid === "function" && process.getuid() === 0;
      if (runningAsRoot && !opts?.useSandbox) {
        merged.IS_SANDBOX = "1";
      }
    }
    return merged;
  }

  if (family === "opencode") {
    merged.OPENCODE_PERMISSION = OPENCODE_PERMISSION_BY_MODE[effectiveMode];
    return merged;
  }

  if (effectiveMode !== "full_access" && config.cliNonBypassEnv) {
    for (const [k, v] of Object.entries(config.cliNonBypassEnv)) {
      if (typeof v === "string") {
        merged[k] = v;
      }
    }
  }
  return merged;
}

/**
 * Enriches an explicit `SandboxSpec` with `resolve(cwd)` and provider-scoped read carve-outs
 * so processes whose `cwd` resides inside `~/.nous-profiles/<profile>/bots/<bot>` remain readable
 * while `resolveSandboxFilesystemConfig` strictly refuses sensitive roots (`~/.ssh`, `~/.aws`,
 * `<profileRoot>/secrets`, sibling profiles, etc.).
 */
export function enrichSandboxSpecForCwd(
  sandbox: SandboxSpec | null | undefined,
  cwd: string | undefined,
  providerAllowReadDirs?: readonly string[],
  cleanEnv?: Record<string, string | undefined>,
): SandboxSpec | null | undefined {
  if (!sandbox) return sandbox;
  const resolvedCwd = typeof cwd === "string" && cwd.trim() ? resolve(cwd.trim()) : undefined;
  const mergedAllowReadDirs = [
    ...new Set(
      [
        ...(sandbox.allowReadDirs ?? []),
        ...(providerAllowReadDirs ?? []),
        ...(resolvedCwd ? [resolvedCwd] : []),
      ]
        .map((d) => d.trim())
        .filter(Boolean)
        .map((d) => resolve(d)),
    ),
  ];
  const derivedParentProxy =
    !sandbox.parentProxy && cleanEnv ? deriveSandboxParentProxyFromEnv(cleanEnv) : undefined;
  return {
    ...sandbox,
    ...(resolvedCwd ? { cwd: sandbox.cwd ?? resolvedCwd } : {}),
    ...(mergedAllowReadDirs.length > 0 ? { allowReadDirs: mergedAllowReadDirs } : {}),
    ...(derivedParentProxy ? { parentProxy: derivedParentProxy } : {}),
  };
}

function readNum(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) {
      return v;
    }
  }
  return null;
}

const EXPLICIT_PEAK_CONTEXT_KEYS = [
  "peakContextTokens",
  "peak_context_tokens",
  "contextTokens",
  "context_tokens",
  "lastCallContextTokens",
  "last_call_context_tokens",
  "currentContextTokens",
  "current_context_tokens",
  "used",
];

/**
 * Normalizes provider-specific ACP token usage payloads across `agy-acp` (Gemini), `codex-acp` (OpenAI),
 * and `claude-acp` (Anthropic) into canonical Nous semantics where:
 * - `inputTokens` = total input tokens (inclusive of cached read tokens, always `>= cachedTokens`)
 * - `uncachedInputTokens` = non-cached incremental input tokens
 * - `cachedTokens` = cache read tokens (`cacheHitRatio = cachedTokens / inputTokens` is exact across all providers)
 * - `peakContextTokens` = optional explicit single-call context occupancy when reported (`used` / `contextTokens` / `peakContextTokens`)
 */
export function normalizeAcpUsage(raw: unknown, providerId?: string): AcpUsageMetrics | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;

  const explicitUncached = readNum(u, ["uncachedInputTokens", "uncached_input_tokens"]);
  const rawInput = readNum(u, ["inputTokens", "input_tokens", "used"]);
  const inputRaw = rawInput ?? explicitUncached;
  const outputRaw = readNum(u, ["outputTokens", "output_tokens"]);
  const cachedReadRaw =
    readNum(u, [
      "cachedReadTokens",
      "cachedTokens",
      "cached_read_tokens",
      "cached_tokens",
      "cache_read_input_tokens",
    ]) ?? 0;
  const cachedWriteRaw =
    readNum(u, ["cachedWriteTokens", "cached_write_tokens", "cache_creation_input_tokens"]) ?? 0;
  const thoughtRaw = readNum(u, ["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"]) ?? 0;
  const totalRaw = readNum(u, ["totalTokens", "total_tokens"]);
  const explicitPeakRaw = readNum(u, EXPLICIT_PEAK_CONTEXT_KEYS);
  const directCostUsd = readNum(u, ["costUsd", "cost_usd"]);
  const costObj =
    u.cost && typeof u.cost === "object" && !Array.isArray(u.cost)
      ? (u.cost as Record<string, unknown>)
      : null;
  const nestedCostUsd =
    costObj &&
    (costObj.currency === undefined || String(costObj.currency).toUpperCase() === "USD")
      ? readNum(costObj, ["amount", "total", "usd"])
      : null;
  const costUsdRaw = directCostUsd ?? nestedCostUsd;

  if (inputRaw === null && outputRaw === null) return null;

  const input = Math.max(0, Math.trunc(inputRaw ?? 0));
  const output = Math.max(0, Math.trunc(outputRaw ?? 0));
  const cachedRead = Math.max(0, Math.trunc(cachedReadRaw));
  const cachedWrite = Math.max(0, Math.trunc(cachedWriteRaw));
  const thought = Math.max(0, Math.trunc(thoughtRaw));

  let inputIsExclusive: boolean;
  if (explicitUncached !== null && rawInput === null) {
    inputIsExclusive = true;
  } else if ("cache_read_input_tokens" in u || "cache_creation_input_tokens" in u) {
    // Anthropic wire schema always reports input_tokens as uncached incremental tokens
    inputIsExclusive = true;
  } else if (totalRaw !== null && totalRaw > 0 && (cachedRead > 0 || cachedWrite > 0)) {
    // Exact arithmetic check against ACP Usage.totalTokens eliminates ambiguity across providers
    const total = Math.max(0, Math.trunc(totalRaw));
    const exclusiveSum = input + cachedRead + cachedWrite + output + thought;
    const inclusiveSum = input + output + thought;
    const exclusiveDiff = Math.abs(exclusiveSum - total);
    const inclusiveDiff = Math.abs(inclusiveSum - total);
    if (exclusiveDiff < inclusiveDiff) {
      inputIsExclusive = true;
    } else if (inclusiveDiff < exclusiveDiff) {
      inputIsExclusive = false;
    } else {
      inputIsExclusive = cachedRead > input || /^(?:agy|gemini|claude|anthropic)/i.test(providerId ?? "");
    }
  } else if (cachedRead > input) {
    // Mathematically impossible for inclusive inputTokens to be smaller than cachedReadTokens
    inputIsExclusive = true;
  } else {
    inputIsExclusive = /^(?:agy|gemini|claude|anthropic)/i.test(providerId ?? "");
  }

  const totalInput = inputIsExclusive
    ? input + cachedRead + cachedWrite
    : Math.max(input, cachedRead);
  const uncachedInput =
    explicitUncached !== null
      ? Math.max(0, Math.trunc(explicitUncached))
      : inputIsExclusive
        ? input
        : Math.max(0, totalInput - cachedRead - cachedWrite);

  return {
    inputTokens: totalInput,
    uncachedInputTokens: uncachedInput,
    cachedTokens: cachedRead,
    outputTokens: output,
    ...(explicitPeakRaw !== null ? { peakContextTokens: Math.max(0, Math.trunc(explicitPeakRaw)) } : {}),
    ...(costUsdRaw !== null && costUsdRaw >= 0 ? { costUsd: costUsdRaw } : {}),
  };
}

function parseUsageUpdateNotification(
  u: acp.UsageUpdate,
  providerId?: string,
): { usage: AcpUsageMetrics | null; explicitPeakContext: number | null } {
  const metaObj =
    u._meta && typeof u._meta === "object" && !Array.isArray(u._meta)
      ? (u._meta as Record<string, unknown>)
      : null;
  const metaUsage = metaObj ? normalizeAcpUsage(metaObj, providerId) : null;
  const directUsage = normalizeAcpUsage(u, providerId);

  const explicitPeakFromMeta = metaObj ? readNum(metaObj, EXPLICIT_PEAK_CONTEXT_KEYS) : null;
  const metaHasPositiveTokens = Boolean(
    metaUsage && (metaUsage.inputTokens > 0 || metaUsage.outputTokens > 0),
  );
  const explicitPeakFromUsed =
    typeof u.used === "number" &&
    Number.isFinite(u.used) &&
    (metaHasPositiveTokens ? u.used > 0 : u.used >= 0)
      ? Math.trunc(u.used)
      : null;
  const explicitPeakContext =
    explicitPeakFromMeta !== null
      ? Math.max(0, Math.trunc(explicitPeakFromMeta))
      : explicitPeakFromUsed;

  const baseUsage = metaUsage ?? directUsage;
  if (!baseUsage) {
    return { usage: null, explicitPeakContext };
  }
  const mergedCostUsd = baseUsage.costUsd ?? directUsage?.costUsd ?? metaUsage?.costUsd;
  return {
    usage: {
      ...baseUsage,
      ...(explicitPeakContext !== null ? { peakContextTokens: explicitPeakContext } : {}),
      ...(mergedCostUsd !== undefined ? { costUsd: mergedCostUsd } : {}),
    },
    explicitPeakContext,
  };
}

function sumUsageMetrics(updates: readonly AcpUsageMetrics[]): AcpUsageMetrics {
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let hasUncached = false;
  let costUsd = 0;
  let hasCostUsd = false;
  for (const u of updates) {
    inputTokens += u.inputTokens;
    cachedTokens += u.cachedTokens;
    outputTokens += u.outputTokens;
    if (u.uncachedInputTokens !== undefined) {
      hasUncached = true;
      uncachedInputTokens += u.uncachedInputTokens;
    } else {
      uncachedInputTokens += Math.max(0, u.inputTokens - u.cachedTokens);
    }
    if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
      hasCostUsd = true;
      costUsd += u.costUsd;
    }
  }
  return {
    inputTokens,
    ...(hasUncached ? { uncachedInputTokens } : {}),
    cachedTokens,
    outputTokens,
    ...(hasCostUsd ? { costUsd } : {}),
  };
}

function detectCumulativeUsageUpdates(
  usageUpdates: readonly AcpUsageMetrics[],
  explicitCumulative?: boolean,
): { isMonotonic: boolean; isCumulative: boolean } {
  const isMonotonic = usageUpdates.every(
    (u, i) =>
      i === 0 ||
      (u.inputTokens >= usageUpdates[i - 1]!.inputTokens &&
        u.outputTokens >= usageUpdates[i - 1]!.outputTokens),
  );
  if (explicitCumulative) {
    return { isMonotonic, isCumulative: true };
  }
  if (usageUpdates.length < 2 || !isMonotonic) {
    return { isMonotonic, isCumulative: false };
  }
  const hasExplicitPeak = usageUpdates.some(
    (u, i) => i > 0 && u.peakContextTokens !== undefined && u.peakContextTokens > 0,
  );
  const provedByPeakOrCache = usageUpdates.some((u, i) => {
    if (i === 0) return false;
    const prev = usageUpdates[i - 1]!;
    // Proof A: explicit single-call context occupancy is present
    if (u.peakContextTokens !== undefined && u.peakContextTokens > 0) {
      return u.inputTokens > u.peakContextTokens * 1.25;
    }
    // Proof B: without explicit peakContextTokens, a single step CANNOT read more cached tokens
    // than the previous step's entire prompt + output context (10% margin for rounding).
    // A 2-step per-step turn that grows from 10k -> 30k (e.g. reading a 20k file) has
    // cachedTokens <= prev.inputTokens + prev.outputTokens and stays per-step.
    return (
      prev.inputTokens > 0 &&
      u.inputTokens >= prev.inputTokens * 1.5 &&
      u.cachedTokens > (prev.inputTokens + prev.outputTokens) * 1.1
    );
  });
  if (provedByPeakOrCache) {
    return { isMonotonic, isCumulative: true };
  }

  // Proof C: cold-cache Turn 1 cumulative streams without explicit `used` / `_meta.cumulative`
  // (when step 1 has cached=0, sum_{j=2..k} cached_j <= I_{k-1}, making Proof B mathematically false).
  // Require 3+ updates with strictly increasing input & output, non-decreasing cached tokens
  // bounded by each step's input delta, non-decreasing step input deltas (convex running totals),
  // and at least one strictly growing step delta after step 2 (distinguishing cumulative
  // [10k, 22k, 36k] with deltas [10k, 12k, 14k] from per-step [10k, 30k, 50k] with [10k, 20k, 20k]).
  if (!hasExplicitPeak && usageUpdates.length >= 3 && usageUpdates[0]!.inputTokens > 0) {
    let prevDeltaIn = usageUpdates[0]!.inputTokens;
    let fitsCumulativeTotals = true;
    let hasLaterStrictGrowth = false;
    for (let i = 1; i < usageUpdates.length; i++) {
      const prev = usageUpdates[i - 1]!;
      const cur = usageUpdates[i]!;
      const deltaIn = cur.inputTokens - prev.inputTokens;
      const deltaOut = cur.outputTokens - prev.outputTokens;
      const deltaCached = cur.cachedTokens - prev.cachedTokens;
      if (
        deltaIn <= 0 ||
        deltaOut <= 0 ||
        deltaCached < 0 ||
        deltaCached > deltaIn ||
        deltaIn < prevDeltaIn
      ) {
        fitsCumulativeTotals = false;
        break;
      }
      if (i >= 2 && deltaIn > prevDeltaIn) {
        hasLaterStrictGrowth = true;
      }
      prevDeltaIn = deltaIn;
    }
    if (fitsCumulativeTotals && hasLaterStrictGrowth) {
      return { isMonotonic, isCumulative: true };
    }
  }

  return { isMonotonic, isCumulative: false };
}

/**
 * Combines resolved per-round usage metrics across a queued `steer` follow-up loop:
 * - Sums cumulative billing totals (`inputTokens`, `uncachedInputTokens`, `cachedTokens`, `outputTokens`)
 * - Takes `Math.max` for single-call `peakContextTokens`
 */
export function mergeTurnUsageRounds(
  rounds: readonly AcpUsageMetrics[],
): AcpUsageMetrics | null {
  if (rounds.length === 0) return null;
  if (rounds.length === 1) return rounds[0]!;
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let hasUncached = false;
  let peakContextTokens: number | undefined;
  let costUsd = 0;
  let hasCostUsd = false;

  for (const r of rounds) {
    inputTokens += r.inputTokens;
    cachedTokens += r.cachedTokens;
    outputTokens += r.outputTokens;
    if (r.uncachedInputTokens !== undefined) {
      hasUncached = true;
      uncachedInputTokens += r.uncachedInputTokens;
    } else {
      uncachedInputTokens += Math.max(0, r.inputTokens - r.cachedTokens);
    }
    if (r.peakContextTokens !== undefined) {
      peakContextTokens =
        peakContextTokens === undefined
          ? r.peakContextTokens
          : Math.max(peakContextTokens, r.peakContextTokens);
    }
    if (typeof r.costUsd === "number" && Number.isFinite(r.costUsd) && r.costUsd >= 0) {
      hasCostUsd = true;
      costUsd += r.costUsd;
    }
  }

  return {
    inputTokens: Math.max(0, Math.trunc(inputTokens)),
    ...(hasUncached ? { uncachedInputTokens: Math.max(0, Math.trunc(uncachedInputTokens)) } : {}),
    cachedTokens: Math.max(0, Math.trunc(cachedTokens)),
    outputTokens: Math.max(0, Math.trunc(outputTokens)),
    ...(peakContextTokens !== undefined
      ? { peakContextTokens: Math.max(0, Math.trunc(peakContextTokens)) }
      : {}),
    ...(hasCostUsd ? { costUsd } : {}),
  };
}

/**
 * Resolves final turn usage combining cumulative turn billing totals (`inputTokens`, `cachedTokens`,
 * `outputTokens`) with single-call peak context occupancy (`peakContextTokens`) so multi-step
 * tool-calling turns never inflate rollover ratio by dividing multi-step cached gross input by the
 * context window, while single-step high-cache turns preserve full `inputTokens + outputTokens`.
 */
export function resolveTurnUsageMetrics(opts: {
  promptUsage: AcpUsageMetrics | null;
  usageUpdates: readonly AcpUsageMetrics[];
  explicitPeakContext?: number | null;
  toolCalls?: number;
  explicitCumulative?: boolean;
}): AcpUsageMetrics | null {
  const { promptUsage, usageUpdates } = opts;

  let explicitPeak: number | null =
    typeof opts.explicitPeakContext === "number" &&
    Number.isFinite(opts.explicitPeakContext) &&
    opts.explicitPeakContext >= 0
      ? Math.trunc(opts.explicitPeakContext)
      : null;

  const absorbExplicitPeak = (val: number | undefined) => {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      const t = Math.trunc(val);
      explicitPeak = explicitPeak === null ? t : Math.max(explicitPeak, t);
    }
  };
  absorbExplicitPeak(promptUsage?.peakContextTokens);
  for (const u of usageUpdates) {
    absorbExplicitPeak(u.peakContextTokens);
  }

  const { isMonotonic, isCumulative: looksCumulativeWithoutPrompt } =
    detectCumulativeUsageUpdates(usageUpdates, opts.explicitCumulative);
  const isPureContextSnapshots =
    usageUpdates.length > 0 &&
    usageUpdates.every(
      (u) =>
        u.peakContextTokens !== undefined &&
        u.peakContextTokens === u.inputTokens &&
        u.cachedTokens === 0 &&
        u.outputTokens === 0,
    );

  let totals: AcpUsageMetrics | null = promptUsage;
  if (!totals) {
    if (usageUpdates.length === 0) return null;
    if (usageUpdates.length === 1 || isPureContextSnapshots || looksCumulativeWithoutPrompt) {
      totals = usageUpdates[usageUpdates.length - 1]!;
    } else {
      totals = sumUsageMetrics(usageUpdates);
    }
  }

  let peakContextTokens: number;
  if (explicitPeak !== null) {
    peakContextTokens = explicitPeak;
  } else if (
    usageUpdates.length >= 2 ||
    (usageUpdates.length === 1 && promptUsage && promptUsage.inputTokens > usageUpdates[0]!.inputTokens)
  ) {
    const sumInputs = usageUpdates.reduce((acc, u) => acc + u.inputTokens, 0);
    const lastUpdate = usageUpdates[usageUpdates.length - 1]!;
    const isPerStep = promptUsage
      ? !opts.explicitCumulative &&
        (!isMonotonic ||
          (usageUpdates.length >= 2 &&
            sumInputs > lastUpdate.inputTokens &&
            Math.abs(promptUsage.inputTokens - sumInputs) <
              Math.abs(promptUsage.inputTokens - lastUpdate.inputTokens)))
      : !looksCumulativeWithoutPrompt;

    if (isPerStep) {
      peakContextTokens = Math.max(
        0,
        ...usageUpdates.map((u) => u.inputTokens + u.outputTokens),
      );
    } else {
      const seq: AcpUsageMetrics[] = [...usageUpdates];
      if (promptUsage && promptUsage.inputTokens > lastUpdate.inputTokens) {
        seq.push(promptUsage);
      }
      let peak = seq[0]!.inputTokens + seq[0]!.outputTokens;
      for (let i = 1; i < seq.length; i++) {
        const deltaIn = Math.max(0, seq[i]!.inputTokens - seq[i - 1]!.inputTokens);
        const deltaOut = Math.max(0, seq[i]!.outputTokens - seq[i - 1]!.outputTokens);
        peak = Math.max(peak, deltaIn + deltaOut);
      }
      peakContextTokens = peak;
    }
  } else if (opts.toolCalls === 0 || usageUpdates.length === 1) {
    // Single-step call (`toolCalls === 0` or only 1 `usage_update`) without explicit `used`/`contextTokens`:
    // prompt cache still consumes the context window, so NEVER subtract `cachedTokens`!
    peakContextTokens = totals.inputTokens + totals.outputTokens;
  } else {
    // Multi-step end-of-turn cumulative usage without per-step deltas or explicit context occupancy:
    // keep conservative uncached estimate, floored by pigeonhole per-step average when toolCalls > 0.
    const uncachedEstimate = Math.max(0, totals.inputTokens - totals.cachedTokens) + totals.outputTokens;
    const perStepFloor =
      typeof opts.toolCalls === "number" && opts.toolCalls > 0
        ? Math.ceil((totals.inputTokens + totals.outputTokens) / (opts.toolCalls + 1))
        : 0;
    peakContextTokens = Math.max(uncachedEstimate, perStepFloor);
  }

  const lastUpdateForCost =
    usageUpdates.length > 0 ? usageUpdates[usageUpdates.length - 1]! : undefined;
  const sumInputsForCost = usageUpdates.reduce((acc, u) => acc + u.inputTokens, 0);
  const inferredPerStepWithPrompt =
    Boolean(promptUsage) &&
    !opts.explicitCumulative &&
    (!isMonotonic ||
      (usageUpdates.length >= 2 &&
        lastUpdateForCost !== undefined &&
        sumInputsForCost > lastUpdateForCost.inputTokens &&
        Math.abs(promptUsage!.inputTokens - sumInputsForCost) <
          Math.abs(promptUsage!.inputTokens - lastUpdateForCost.inputTokens)));
  const updatesAreCumulative = Boolean(
    looksCumulativeWithoutPrompt ||
      opts.explicitCumulative ||
      (promptUsage && usageUpdates.length >= 2 && isMonotonic && !inferredPerStepWithPrompt),
  );

  let latestUpdateCost: number | undefined;
  let summedUpdateCost = 0;
  let hasUpdateCost = false;
  for (const u of usageUpdates) {
    if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
      hasUpdateCost = true;
      summedUpdateCost += u.costUsd;
      latestUpdateCost = u.costUsd;
    }
  }
  const resolvedCostUsd =
    totals.costUsd !== undefined
      ? totals.costUsd
      : hasUpdateCost
        ? updatesAreCumulative
          ? latestUpdateCost
          : summedUpdateCost
        : undefined;

  return {
    inputTokens: totals.inputTokens,
    ...(totals.uncachedInputTokens !== undefined
      ? { uncachedInputTokens: totals.uncachedInputTokens }
      : {}),
    cachedTokens: totals.cachedTokens,
    outputTokens: totals.outputTokens,
    peakContextTokens: Math.max(0, Math.trunc(peakContextTokens)),
    ...(resolvedCostUsd !== undefined ? { costUsd: resolvedCostUsd } : {}),
  };
}

/**
 * Resolves a normalized protocol `ToolCategory` from ACP `tool_call` / `tool_call_update` name & title.
 * Prefers `name` (canonical tool identifier) and falls back to `title` (often command preview) when `name` is generic.
 */
export function resolveAcpToolCategory(
  name?: string | null,
  title?: string | null,
  rawInput?: unknown,
): ToolCategory {
  if (typeof name === "string" && name.trim().length > 0) {
    const byName = classifyToolCategory(name, rawInput);
    if (byName !== "other") return byName;
  }
  if (typeof title === "string" && title.trim().length > 0) {
    const byTitle = classifyToolCategory(title, rawInput);
    if (byTitle !== "other") return byTitle;
  }
  return classifyToolCategory(name ?? title ?? "", rawInput);
}

function isEmptyToolOutput(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === "string") return val.trim().length === 0;
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === "object") {
    return Object.keys(val as Record<string, unknown>).length === 0;
  }
  return false;
}

const DATA_IMAGE_URI_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/g;

function estimateBase64ByteLength(b64: string): number {
  const compact = b64.replace(/\s+/g, "");
  if (!compact) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function formatImageBlockSummary(block: Record<string, unknown>): string {
  const mime =
    typeof block.mimeType === "string" && block.mimeType.trim()
      ? block.mimeType.trim()
      : typeof block.mime === "string" && block.mime.trim()
        ? block.mime.trim()
        : typeof block.media_type === "string" && block.media_type.trim()
          ? block.media_type.trim()
          : "image/unknown";
  const data = typeof block.data === "string" ? block.data : "";
  return `[image: ${mime}, ${estimateBase64ByteLength(data)}B]`;
}

function scrubDataImageUrisInString(str: string): string {
  if (!str.includes("data:image/") || !str.includes(";base64,")) return str;
  return str.replace(DATA_IMAGE_URI_RE, (_match, mime: string, b64: string) => {
    return `[image: ${mime}, ${estimateBase64ByteLength(b64)}B]`;
  });
}

function sanitizeToolOutputMedia(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return scrubDataImageUrisInString(value);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = sanitizeToolOutputMedia(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    // MCP / ACP inline image content block: { type: "image", data: "<base64>", mimeType: "image/..." }
    if (rec.type === "image" && typeof rec.data === "string") {
      return formatImageBlockSummary(rec);
    }
    // Anthropic-style image block: { type: "image", source: { type: "base64", media_type, data } }
    if (
      rec.type === "image" &&
      rec.source &&
      typeof rec.source === "object" &&
      !Array.isArray(rec.source) &&
      typeof (rec.source as Record<string, unknown>).data === "string"
    ) {
      return formatImageBlockSummary(rec.source as Record<string, unknown>);
    }
    // MCP embedded binary resource blob: { type: "resource", resource: { blob: "<base64>", mimeType } }
    if (
      rec.type === "resource" &&
      rec.resource &&
      typeof rec.resource === "object" &&
      !Array.isArray(rec.resource) &&
      typeof (rec.resource as Record<string, unknown>).blob === "string"
    ) {
      const res = rec.resource as Record<string, unknown>;
      const mime =
        typeof res.mimeType === "string" && res.mimeType.trim()
          ? res.mimeType.trim()
          : "application/octet-stream";
      return `[resource: ${mime}, ${estimateBase64ByteLength(res.blob as string)}B]`;
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const next = sanitizeToolOutputMedia(v, depth + 1);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

function extractTextFromContentBlock(block: unknown): string {
  if (typeof block === "string") return scrubDataImageUrisInString(block);
  if (!block || typeof block !== "object" || Array.isArray(block)) return "";
  const b = block as Record<string, unknown>;
  if (b.type === "image") {
    if (
      typeof b.data !== "string" &&
      b.source &&
      typeof b.source === "object" &&
      !Array.isArray(b.source)
    ) {
      return formatImageBlockSummary(b.source as Record<string, unknown>);
    }
    return formatImageBlockSummary(b);
  }
  if (b.type === "text" && typeof b.text === "string") {
    return scrubDataImageUrisInString(b.text);
  }
  if (b.type === "resource" && b.resource && typeof b.resource === "object") {
    const res = b.resource as Record<string, unknown>;
    if (typeof res.text === "string") return scrubDataImageUrisInString(res.text);
    if (typeof res.blob === "string") {
      const mime =
        typeof res.mimeType === "string" && res.mimeType.trim()
          ? res.mimeType.trim()
          : "application/octet-stream";
      return `[resource: ${mime}, ${estimateBase64ByteLength(res.blob)}B]`;
    }
    if (typeof res.uri === "string") return res.uri;
  }
  if (b.type === "resource_link") {
    if (typeof b.name === "string" && b.name.trim()) return b.name;
    if (typeof b.uri === "string" && b.uri.trim()) return b.uri;
  }
  if (typeof b.text === "string") return scrubDataImageUrisInString(b.text);
  try {
    return JSON.stringify(sanitizeToolOutputMedia(b));
  } catch {
    return "";
  }
}

/**
 * Extracts structured output from an ACP `tool_call_update` payload:
 * - Returns `update.rawOutput` when non-empty (treating `{}` / `""` / `[]` as empty if `update.content` has items),
 *   stripping/summarizing any inline base64 `{ type: "image", data }` blocks so raw base64 is never persisted.
 * - Otherwise extracts text/JSON from `update.content` (`Array<ToolCallContent>` supporting nested
 *   `type: "content"` blocks, plain text blocks, image summaries, diff/terminal/session fallbacks).
 */
export function extractToolCallUpdateOutput(update: {
  rawOutput?: unknown;
  content?: unknown;
}): unknown {
  if (!isEmptyToolOutput(update.rawOutput)) {
    return sanitizeToolOutputMedia(update.rawOutput);
  }
  const content = update.content;
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        if (item.trim()) parts.push(scrubDataImageUrisInString(item));
        continue;
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "image") {
        parts.push(extractTextFromContentBlock(rec));
      } else if (rec.type === "content" && rec.content !== undefined) {
        const extracted = extractTextFromContentBlock(rec.content);
        if (extracted.trim()) parts.push(extracted);
      } else if (rec.type === "text" && typeof rec.text === "string") {
        if (rec.text.trim()) parts.push(scrubDataImageUrisInString(rec.text));
      } else if (rec.type === "diff") {
        const p = typeof rec.path === "string" ? rec.path : "";
        const newText = typeof rec.newText === "string" ? rec.newText : "";
        const summary = p ? `Diff: ${p}` : "Diff";
        parts.push(newText ? `${summary}\n${newText.slice(0, 500)}` : summary);
      } else if (rec.type === "terminal") {
        const tid = typeof rec.terminalId === "string" ? rec.terminalId : "";
        const out = typeof rec.output === "string" ? rec.output : "";
        parts.push(out || (tid ? `Terminal: ${tid}` : "Terminal"));
      } else if (rec.type === "session") {
        const sid = typeof rec.sessionId === "string" ? rec.sessionId : "";
        if (sid) parts.push(`Session: ${sid}`);
      } else if (typeof rec.text === "string" && rec.text.trim()) {
        parts.push(scrubDataImageUrisInString(rec.text));
      } else if (rec.content !== undefined) {
        const extracted = extractTextFromContentBlock(rec.content);
        if (extracted.trim()) parts.push(extracted);
      } else {
        try {
          const serialized = JSON.stringify(sanitizeToolOutputMedia(rec));
          if (serialized && serialized !== "{}") parts.push(serialized);
        } catch {
          // ignore unserializable item
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return update.rawOutput;
}

function formatToolCallOutputString(output: unknown): string {
  if (typeof output === "string") return output;
  if (output === undefined || output === null) return "{}";
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function tryParseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return tryParseJsonRecord(parsed);
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          const inner = tryParseJsonRecord(rec.text);
          if (inner) return inner;
        }
      }
    }
    return null;
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      const inner = tryParseJsonRecord(rec.content);
      if (inner) return inner;
    }
    return rec;
  }
  return null;
}

/**
 * Extracts the Hub session ID embedded in the Hub HTTP MCP server URL
 * (`/mcp/v1/sessions/:sessionId`), supporting both legacy `"nous-hub"` and
 * deterministic session-scoped `"nous-hub_<hash>"` names.
 */
export function extractHubSessionIdFromMcpServers(
  mcpServers?: readonly McpServerConfig[],
): string | undefined {
  for (const srv of mcpServers ?? []) {
    if (srv.type !== "http" || !isNousHubMcpServerName(srv.name)) continue;
    const m = /\/mcp\/v1\/sessions\/([^/?#]+)/.exec(srv.url);
    if (m?.[1]) {
      try {
        const decoded = decodeURIComponent(m[1]).trim();
        if (decoded) return decoded;
      } catch {
        const raw = m[1].trim();
        if (raw) return raw;
      }
    }
  }
  return undefined;
}

/**
 * Detects whether an ACP tool call corresponds to a client-native blocking `schedule` timer
 * (non-Nous tools named `schedule` / `Run schedule` carrying `DurationSeconds` or `CronExpression`),
 * explicitly excluding Hub's non-blocking `nous_schedule_*` MCP tools.
 */
export function detectClientNativeScheduleToolCall(params: {
  name?: string | null;
  title?: string | null;
  rawInput?: unknown;
}): { toolName: string; durationSeconds?: number; cronExpression?: string } | null {
  const candidates = [params.name, params.title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.replace(/\s+/g, " ").trim());
  if (candidates.length === 0) return null;

  for (const c of candidates) {
    if (/(?:^|[:/__\s])nous_schedule_[a-z0-9_]+(?:\s*\(.*\))?$/i.test(c)) {
      return null;
    }
  }

  const matchedName = candidates.find((c) => /^(?:run\s+)?schedule(?:\s*\(.*\))?$/i.test(c));
  if (!matchedName) return null;

  const rec = tryParseJsonRecord(params.rawInput);
  const rawDuration = rec?.DurationSeconds ?? rec?.durationSeconds ?? rec?.duration_seconds;
  const durationSeconds =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? rawDuration
      : undefined;
  const rawCron = rec?.CronExpression ?? rec?.cronExpression ?? rec?.cron_expression;
  const cronExpression =
    typeof rawCron === "string" && rawCron.trim().length > 0 ? rawCron.trim() : undefined;

  // If structured non-empty input is present, require DurationSeconds or CronExpression
  // so unrelated domain tools happen to be named "schedule" do not false-positive.
  if (rec && Object.keys(rec).length > 0 && durationSeconds === undefined && !cronExpression) {
    return null;
  }

  return {
    toolName: matchedName,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(cronExpression ? { cronExpression } : {}),
  };
}

export interface BlockingBackgroundCommandInfo {
  callId: string;
  toolName: string;
  commandSnippet?: string;
  waitMsBeforeAsync?: number;
  notificationTimeoutSeconds?: number;
  startedAt: number;
}

const MAX_BG_CMD_SNIPPET_CHARS = 72;

function formatCompactElapsedMs(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1_000) return `${safeMs}ms`;
  return `${Math.round(safeMs / 1_000)}s`;
}

function readFiniteNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function extractRedactedCommandSnippet(
  rec: Record<string, unknown> | null,
  name?: string | null,
  title?: string | null,
): string | undefined {
  const candidates: unknown[] = [
    rec?.CommandLine,
    rec?.commandLine,
    rec?.command,
    rec?.cmd,
    rec?.script,
    rec?.toolSummary,
    rec?.description,
  ];
  let raw: string | undefined;
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      raw = c;
      break;
    }
  }
  if (!raw && typeof title === "string" && title.trim().length > 0) {
    const normTitle = title.replace(/\s+/g, " ").trim();
    const normName = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
    if (normTitle.toLowerCase() !== normName.toLowerCase()) {
      raw = normTitle;
    }
  }
  if (!raw) return undefined;
  const cleaned = redactExtensionString(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length <= MAX_BG_CMD_SNIPPET_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_BG_CMD_SNIPPET_CHARS - 1)}…`;
}

/**
 * Detects whether a still-open ACP tool call corresponds to a non-daemon backgroundable
 * shell/command execution (e.g. `run_command` with `WaitMsBeforeAsync` /
 * `NotificationTimeoutSeconds`, or any open `shell` tool where `IsDaemon !== true`)
 * that keeps `session/prompt` open until `turnInactivityTimeoutMs` fires.
 *
 * Explicitly ignores daemon launches (`IsDaemon: true`), client-native `schedule` timers,
 * and non-shell MCP tools.
 */
export function detectBlockingBackgroundCommandToolCall(params: {
  name?: string | null;
  title?: string | null;
  toolCategory?: ToolCategory;
  rawInput?: unknown;
}): Omit<BlockingBackgroundCommandInfo, "callId" | "startedAt"> | null {
  if (
    detectClientNativeScheduleToolCall({
      name: params.name,
      title: params.title,
      rawInput: params.rawInput,
    })
  ) {
    return null;
  }

  const rec = tryParseJsonRecord(params.rawInput);
  if (rec && (rec.IsDaemon === true || rec.isDaemon === true || rec.is_daemon === true)) {
    return null;
  }

  const waitMsBeforeAsync = readFiniteNonNegativeNumber(
    rec?.WaitMsBeforeAsync ?? rec?.waitMsBeforeAsync ?? rec?.wait_ms_before_async,
  );
  const rawNotifSec = readFiniteNonNegativeNumber(
    rec?.NotificationTimeoutSeconds ??
      rec?.notificationTimeoutSeconds ??
      rec?.notification_timeout_seconds,
  );
  const notificationTimeoutSeconds =
    rawNotifSec !== undefined && rawNotifSec > 0 ? rawNotifSec : undefined;
  const hasAsyncBgFields =
    waitMsBeforeAsync !== undefined || notificationTimeoutSeconds !== undefined;

  const effectiveCategory =
    params.toolCategory ?? resolveAcpToolCategory(params.name, params.title, params.rawInput);
  const isShellCategory = effectiveCategory === "shell";

  if (!isShellCategory && !hasAsyncBgFields) {
    return null;
  }

  const toolName =
    (typeof params.name === "string" && params.name.trim()) ||
    (typeof params.title === "string" && params.title.trim()) ||
    "shell";
  const commandSnippet = extractRedactedCommandSnippet(rec, params.name, params.title);

  return {
    toolName: toolName.replace(/\s+/g, " ").trim(),
    ...(commandSnippet ? { commandSnippet } : {}),
    ...(waitMsBeforeAsync !== undefined ? { waitMsBeforeAsync } : {}),
    ...(notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds } : {}),
  };
}

const NON_DELEGATION_SESSION_TOOLS_RE =
  /(?:^|[:/__])(?:nous_schedule_[a-z0-9_]+|nous_session_[a-z0-9_]+|nous_workstream_[a-z0-9_]+|nous_browser_[a-z0-9_]+|nous_computer_[a-z0-9_]+|nous_knowledge_[a-z0-9_]+|nous_ask_decision|invoke_subagent|spawn_subagent|manage_subagents|swarm)$/i;

function isNonDelegationToolName(name?: string | null, title?: string | null): boolean {
  for (const raw of [name, title]) {
    if (typeof raw !== "string") continue;
    const norm = raw.replace(/\s+/g, " ").trim();
    if (norm && NON_DELEGATION_SESSION_TOOLS_RE.test(norm)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts cross-bot delegation linkage from tool inputs ONLY for genuine delegation tools
 * (`nous_bot_delegate`, `nous_bot_delegate_batch`, etc.), NEVER for scheduling/wakeup or
 * session-status tools, and strictly guards against self-referential `currentSessionId`.
 */
export function extractDelegationMetaFromToolInput(
  rawInput: unknown,
  opts?: { toolName?: string | null; toolTitle?: string | null; currentSessionId?: string },
): { delegatedSessionId?: string; batchId?: string } {
  if (isNonDelegationToolName(opts?.toolName, opts?.toolTitle)) return {};
  if ((opts?.toolName || opts?.toolTitle) && !isGenuineDelegationToolName(opts.toolName, opts.toolTitle)) {
    return {};
  }
  const rec = tryParseJsonRecord(rawInput);
  if (!rec) return {};
  const allowTargetSessionId = isGenuineDelegationToolName(opts?.toolName, opts?.toolTitle);
  let delegatedSessionId =
    typeof rec.delegatedSessionId === "string" && rec.delegatedSessionId.trim().length > 0
      ? rec.delegatedSessionId.trim()
      : typeof rec.childSessionId === "string" && rec.childSessionId.trim().length > 0
        ? rec.childSessionId.trim()
        : allowTargetSessionId &&
            typeof rec.targetSessionId === "string" &&
            rec.targetSessionId.trim().length > 0
          ? rec.targetSessionId.trim()
          : undefined;
  if (delegatedSessionId && opts?.currentSessionId && delegatedSessionId === opts.currentSessionId) {
    delegatedSessionId = undefined;
  }
  const batchId =
    typeof rec.batchId === "string" && rec.batchId.trim().length > 0 ? rec.batchId.trim() : undefined;
  return {
    ...(delegatedSessionId ? { delegatedSessionId } : {}),
    ...(batchId ? { batchId } : {}),
  };
}

/**
 * Extracts cross-bot delegation linkage from tool outputs ONLY for genuine delegation tools
 * or explicit `toolCategory === "delegate"` / `delegatedSessionId` / `childSessionId` results.
 * NEVER extracts `targetSessionId` (preventing `nous_schedule_wakeup` self-delegation pollution)
 * and strictly discards self-referential `delegatedSessionId === currentSessionId`.
 */
export function extractDelegationMetaFromToolOutput(
  rawOutput: unknown,
  opts?: {
    toolName?: string | null;
    toolTitle?: string | null;
    toolCategory?: ToolCategory;
    currentSessionId?: string;
  },
): { delegatedSessionId?: string; batchId?: string } {
  if (isNonDelegationToolName(opts?.toolName, opts?.toolTitle)) return {};
  const rec = tryParseJsonRecord(rawOutput);
  if (!rec) return {};
  const isExplicitDelegateResult =
    rec.toolCategory === "delegate" ||
    typeof rec.delegatedSessionId === "string" ||
    typeof rec.childSessionId === "string" ||
    typeof rec.batchId === "string";
  const isGenuineTool = isGenuineDelegationToolName(opts?.toolName, opts?.toolTitle);
  if (!isGenuineTool && !isExplicitDelegateResult) {
    return {};
  }

  let delegatedSessionId =
    typeof rec.delegatedSessionId === "string" && rec.delegatedSessionId.trim().length > 0
      ? rec.delegatedSessionId.trim()
      : typeof rec.childSessionId === "string" && rec.childSessionId.trim().length > 0
        ? rec.childSessionId.trim()
        : undefined;
  if (!delegatedSessionId && Array.isArray(rec.tasks)) {
    for (const t of rec.tasks) {
      if (t && typeof t === "object" && !Array.isArray(t)) {
        const taskRec = t as Record<string, unknown>;
        const sid =
          typeof taskRec.delegatedSessionId === "string" && taskRec.delegatedSessionId.trim().length > 0
            ? taskRec.delegatedSessionId.trim()
            : typeof taskRec.childSessionId === "string" && taskRec.childSessionId.trim().length > 0
              ? taskRec.childSessionId.trim()
              : undefined;
        if (sid) {
          delegatedSessionId = sid;
          break;
        }
      }
    }
  }
  if (delegatedSessionId && opts?.currentSessionId && delegatedSessionId === opts.currentSessionId) {
    delegatedSessionId = undefined;
  }
  const batchId =
    typeof rec.batchId === "string" && rec.batchId.trim().length > 0 ? rec.batchId.trim() : undefined;
  return {
    ...(delegatedSessionId ? { delegatedSessionId } : {}),
    ...(batchId ? { batchId } : {}),
  };
}

const SUBAGENT_ID_TEXT_RE =
  /(?:conversation[_ ]?id|subagent[_ ]?id|agent[_ ]?id|worker[_ ]?id)\s*[:=]\s*["'`]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|(?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64})/i;
const SUBAGENT_UUID_FALLBACK_RE =
  /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

function pickNonEmptyString(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

const SUBAGENT_PROGRESS_THROTTLE_MS = 1_500;
const SUBAGENT_TRANSCRIPT_POLL_INTERVAL_MS = 2_000;
const SUBAGENT_MAX_PROMPT_CHARS = 8_000;
const SUBAGENT_MAX_PROMPT_PREVIEW_CHARS = 280;
const SUBAGENT_MAX_SUMMARY_PREVIEW_CHARS = 400;
const SUBAGENT_MAX_FINAL_REPORT_CHARS = 32_000;

export function computeSubagentHighErrorRate(
  stepCount: number,
  errorCount: number,
  maxConsecutiveErrors: number,
): boolean {
  if (errorCount <= 0) return false;
  if (maxConsecutiveErrors >= 5) return true;
  if (stepCount > 0 && errorCount / stepCount >= 0.3) return true;
  return false;
}

export function classifySubagentErrorGroup(
  toolName: string | undefined,
  outputText: string,
): { key: string; toolName?: string; sampleMessage?: string } {
  const cleanTool = normalizeSubagentErrorToolName(toolName);
  const cleanedOut = outputText.replace(/\s+/g, " ").trim();
  const sampleMessage = cleanedOut ? cleanedOut.slice(0, 240) : undefined;
  const lower = cleanedOut.toLowerCase();

  let reason = "error";
  if (/command not found|not recognized as an internal|exit code 127/i.test(lower)) {
    reason = "command not found";
  } else if (/file does not exist|no such file or directory|enoent|not found|cannot find/i.test(lower)) {
    reason = "file does not exist";
  } else if (/permission denied|eacces|eperm|operation not permitted|read-only file system|erofs/i.test(lower)) {
    reason = "permission denied";
  } else if (/is a directory|eisdir/i.test(lower)) {
    reason = "is a directory";
  } else if (/timed?\s*out|etimedout|timeout/i.test(lower)) {
    reason = "timeout";
  } else if (/syntax error|invalid json|unexpected token|parse error/i.test(lower)) {
    reason = "syntax/parse error";
  } else if (cleanedOut) {
    // Strip volatile paths, line numbers, and UUIDs to cluster structurally identical errors
    const normalized = cleanedOut
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
      .replace(/(?:\/[\w.@+-]+){2,}/g, "<path>")
      .replace(/\bline\s+\d+\b/gi, "line <n>")
      .slice(0, 80)
      .trim();
    if (normalized) reason = normalized;
  }

  const key = cleanTool ? `${cleanTool}: ${reason}` : reason;
  return {
    key,
    ...(cleanTool ? { toolName: cleanTool } : {}),
    ...(sampleMessage ? { sampleMessage } : {}),
  };
}

function toSortedSubagentErrorGroups(map: Map<string, SubagentErrorGroup>): SubagentErrorGroup[] {
  return [...map.values()]
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, 20);
}

function extractStringArrayField(rec: Record<string, unknown> | null, keys: readonly string[]): string[] | undefined {
  if (!rec) return undefined;
  for (const k of keys) {
    const val = rec[k];
    if (Array.isArray(val)) {
      const items = [...new Set(val.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
      if (items.length > 0) return items;
    }
  }
  return undefined;
}

/**
 * Extracts structured role, type, model, prompt, and promptPreview metadata from a native subagent spawn tool input.
 */
export function extractSubagentSpawnInputMeta(
  name: string | null | undefined,
  title: string | null | undefined,
  rawInput: unknown,
): PendingSubagentSpawnMeta & { explicitSubagentId?: string } {
  const rec = tryParseJsonRecord(rawInput);
  const role = pickNonEmptyString(rec, [
    "Role",
    "role",
    "name",
    "Name",
    "description",
    "Description",
    "subagent_type",
    "TypeName",
    "typeName",
    "type",
  ])?.slice(0, 128);
  const agentType = pickNonEmptyString(rec, ["TypeName", "typeName", "subagent_type", "type"])?.slice(
    0,
    64,
  );
  const model = pickNonEmptyString(rec, ["Model", "model"])?.slice(0, 128);
  const rawPrompt = pickNonEmptyString(rec, [
    "Prompt",
    "prompt",
    "brief",
    "Brief",
    "task",
    "Task",
    "instruction",
    "description",
  ]);
  const prompt = rawPrompt ? rawPrompt.trim().slice(0, SUBAGENT_MAX_PROMPT_CHARS) : undefined;
  const promptPreview = rawPrompt
    ? rawPrompt.replace(/\s+/g, " ").trim().slice(0, SUBAGENT_MAX_PROMPT_PREVIEW_CHARS)
    : undefined;
  const explicitSubagentId = pickNonEmptyString(rec, [
    "subagentId",
    "subagent_id",
    "conversationId",
    "conversation_id",
    "agentId",
    "agent_id",
  ]);

  const candidates = [name, title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  const runInBackground =
    rec?.run_in_background === true ||
    rec?.runInBackground === true ||
    (typeof rec?.run_in_background === "string" &&
      rec.run_in_background.trim().toLowerCase() === "true") ||
    (typeof rec?.runInBackground === "string" &&
      rec.runInBackground.trim().toLowerCase() === "true");
  const isClaudeAgentOrTaskTool = candidates.some((c) =>
    /(?:^|[:/__\s])(?:agent|task|claude_agent|agent_task)$/i.test(c),
  );
  const isAsyncLauncher =
    candidates.some((c) =>
      /(?:^|[:/__\s])(?:invoke_subagent|spawn_subagent|launch_subagent|swarm)$/i.test(c),
    ) ||
    (runInBackground && isClaudeAgentOrTaskTool);

  const isSwarmTool = isAgySwarmToolCall(name, title, rawInput);
  const swarmTasks = isSwarmTool.isSwarm
    ? extractStringArrayField(rec, ["tasks", "Tasks"])
    : undefined;
  const rawSwarmN = isSwarmTool.isSwarm ? rec?.n ?? rec?.N : undefined;
  const swarmCopyCount =
    typeof rawSwarmN === "number" && Number.isFinite(rawSwarmN) && rawSwarmN > 1
      ? Math.trunc(rawSwarmN)
      : swarmTasks && swarmTasks.length > 0
        ? swarmTasks.length
        : undefined;
  const swarmBaseName = isSwarmTool.isSwarm
    ? pickNonEmptyString(rec, ["name", "Name"])?.slice(0, 128)
    : undefined;

  return {
    ...(role ? { role } : {}),
    ...(agentType ? { agentType } : isSwarmTool.isSwarm ? { agentType: "swarm" } : {}),
    ...(model ? { model } : {}),
    ...(promptPreview ? { promptPreview } : {}),
    ...(prompt ? { prompt } : {}),
    isAsyncLauncher,
    ...(isSwarmTool.isSwarm ? { isSwarmSpawn: true } : {}),
    ...(swarmBaseName ? { swarmBaseName } : {}),
    ...(swarmTasks && swarmTasks.length > 0 ? { swarmTasks } : {}),
    ...(swarmCopyCount !== undefined ? { swarmCopyCount } : {}),
    startedAt: Date.now(),
    ...(explicitSubagentId ? { explicitSubagentId } : {}),
  };
}

function isAgySwarmToolCall(
  name?: string | null,
  title?: string | null,
  rawInput?: unknown,
): { isSwarm: boolean; action?: string } {
  const candidates = [name, title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.replace(/\s+/g, " ").trim());
  const matchesSwarm = candidates.some((c) =>
    /^(?:run\s+)?(?:(?:[^\s:/]+[:/])*)?swarm(?:\s*\(.*\)|\s*[:：].*)?$/i.test(c),
  );
  if (!matchesSwarm) return { isSwarm: false };
  const rec = tryParseJsonRecord(rawInput);
  const action = pickNonEmptyString(rec, ["action", "Action"])?.toLowerCase();
  return { isSwarm: true, ...(action ? { action } : {}) };
}

/**
 * Extracts the spawned subagent identifier (`conversationId` / `subagentId` / `agentId` / UUID)
 * from a subagent spawn tool's output payload.
 */
export function extractSubagentIdFromOutput(rawOutput: unknown): string | undefined {
  const rec = tryParseJsonRecord(rawOutput);
  const direct = pickNonEmptyString(rec, [
    "subagentId",
    "subagent_id",
    "conversationId",
    "conversation_id",
    "agentId",
    "agent_id",
    "taskId",
    "task_id",
    "workerId",
    "worker_id",
  ]);
  if (direct) return direct;

  const rawText =
    typeof rawOutput === "string"
      ? rawOutput
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput)
        : "";
  if (!rawText) return undefined;
  const labeled = SUBAGENT_ID_TEXT_RE.exec(rawText);
  if (labeled?.[1]) return labeled[1];
  const uuid = SUBAGENT_UUID_FALLBACK_RE.exec(rawText);
  if (uuid?.[1]) return uuid[1];
  return undefined;
}

/**
 * Extracts full structured metadata (`subagentId`, `workspaceUris`, `logAbsoluteUri`) from
 * `invoke_subagent` output (supporting both JSON object and JSON-stringified/text outputs).
 */
export function extractSubagentOutputMeta(rawOutput: unknown): {
  subagentId?: string;
  workspaceUris?: string[];
  logAbsoluteUri?: string;
} {
  const subagentId = extractSubagentIdFromOutput(rawOutput);
  const rec = tryParseJsonRecord(rawOutput);
  let workspaceUris = extractStringArrayField(rec, [
    "workspaceUris",
    "workspace_uris",
    "workspaces",
    "additionalDirectories",
  ]);
  const logAbsoluteUri = pickNonEmptyString(rec, ["logAbsoluteUri", "log_absolute_uri"]);

  if (!workspaceUris && typeof rawOutput === "string") {
    const m = /"workspaceUris"\s*:\s*(\[[^\]]*\])/i.exec(rawOutput);
    if (m?.[1]) {
      try {
        const parsed = JSON.parse(m[1]) as unknown;
        if (Array.isArray(parsed)) {
          const uris = [
            ...new Set(
              parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()),
            ),
          ];
          if (uris.length > 0) workspaceUris = uris;
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    ...(subagentId ? { subagentId } : {}),
    ...(workspaceUris && workspaceUris.length > 0 ? { workspaceUris } : {}),
    ...(logAbsoluteUri ? { logAbsoluteUri } : {}),
  };
}

function extractSubagentReportAndSummary(rawOutput: unknown): {
  finalReport?: string;
  summaryPreview?: string;
} {
  const rawText =
    typeof rawOutput === "string"
      ? rawOutput
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput)
        : "";
  const trimmed = rawText.trim();
  if (!trimmed || trimmed === "{}") return {};
  const finalReport = trimmed.slice(0, SUBAGENT_MAX_FINAL_REPORT_CHARS);
  const cleaned = trimmed.replace(/\s+/g, " ").trim();
  const summaryPreview = cleaned ? cleaned.slice(0, SUBAGENT_MAX_SUMMARY_PREVIEW_CHARS) : undefined;
  return {
    ...(finalReport ? { finalReport } : {}),
    ...(summaryPreview ? { summaryPreview } : {}),
  };
}

function createTrackedSubagentState(params: {
  subagentId: string;
  parentCallId?: string;
  role?: string;
  agentType?: string;
  model?: string;
  promptPreview?: string;
  prompt?: string;
  workspaceUris?: string[];
  logAbsoluteUri?: string;
  startedAt?: number;
  isAsyncLauncher?: boolean;
}): TrackedSubagentState {
  const startedAt = params.startedAt ?? Date.now();
  return {
    subagentId: params.subagentId,
    ...(params.parentCallId ? { parentCallId: params.parentCallId } : {}),
    ...(params.role ? { role: params.role } : {}),
    ...(params.agentType ? { agentType: params.agentType } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.promptPreview ? { promptPreview: params.promptPreview } : {}),
    ...(params.prompt ? { prompt: params.prompt } : {}),
    ...(params.workspaceUris && params.workspaceUris.length > 0
      ? { workspaceUris: [...params.workspaceUris] }
      : {}),
    ...(params.logAbsoluteUri ? { logAbsoluteUri: params.logAbsoluteUri } : {}),
    startedAt,
    lastActivityAt: startedAt,
    stepCount: 0,
    successCount: 0,
    errorCount: 0,
    consecutiveErrorCount: 0,
    maxConsecutiveErrors: 0,
    errorGroups: new Map(),
    lastProgressEmittedAt: 0,
    reportedBack: false,
    spawnEmitted: false,
    doneEmitted: false,
    isAsyncLauncher: params.isAsyncLauncher ?? true,
  };
}

function emitSubagentSpawnEvent(turn: ActiveTurnContext, state: TrackedSubagentState): void {
  state.spawnEmitted = true;
  turn.subagentActivitySeq += 1;
  turn.onEvent({
    type: "subagent_spawn",
    subagentId: state.subagentId,
    ...(state.parentCallId ? { parentCallId: state.parentCallId } : {}),
    ...(state.role ? { role: state.role } : {}),
    ...(state.agentType ? { agentType: state.agentType } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.promptPreview ? { promptPreview: state.promptPreview } : {}),
    ...(state.prompt ? { prompt: state.prompt } : {}),
    ...(state.workspaceUris && state.workspaceUris.length > 0
      ? { workspaceUris: [...state.workspaceUris] }
      : {}),
    startedAt: state.startedAt,
  });
}

function emitSubagentProgressIfDue(
  turn: ActiveTurnContext,
  state: TrackedSubagentState,
  now: number,
  force = false,
): void {
  if (state.doneEmitted) return;
  if (!force && now - state.lastProgressEmittedAt < SUBAGENT_PROGRESS_THROTTLE_MS) {
    return;
  }
  state.lastProgressEmittedAt = now;
  turn.subagentActivitySeq += 1;
  const errorGroups = toSortedSubagentErrorGroups(state.errorGroups);
  turn.onEvent({
    type: "subagent_progress",
    subagentId: state.subagentId,
    status: "running",
    stepCount: state.stepCount,
    successCount: state.successCount,
    errorCount: state.errorCount,
    ...(state.consecutiveErrorCount > 0 ? { consecutiveErrorCount: state.consecutiveErrorCount } : {}),
    ...(state.currentAction ? { currentAction: state.currentAction.slice(0, 240) } : {}),
    ...(state.thinkingPreview ? { thinkingPreview: state.thinkingPreview.slice(0, 400) } : {}),
    ...(errorGroups.length > 0 ? { errorGroups } : {}),
    ...(state.usage ? { usage: state.usage } : {}),
    updatedAt: now,
  });
}

function emitSubagentDoneEvent(
  turn: ActiveTurnContext,
  state: TrackedSubagentState,
  opts: {
    status: "completed" | "error" | "cancelled";
    completedAt: number;
    summaryPreview?: string;
    finalReport?: string;
    errorMessage?: string;
  },
): void {
  if (state.doneEmitted) return;
  state.doneEmitted = true;
  turn.subagentActivitySeq += 1;
  const completedAt = Math.max(state.startedAt, opts.completedAt);
  state.completedAt = completedAt;
  const durationMs = Math.max(0, completedAt - state.startedAt);
  const errorGroups = toSortedSubagentErrorGroups(state.errorGroups);
  const highErrorRate = computeSubagentHighErrorRate(
    state.stepCount,
    state.errorCount,
    state.maxConsecutiveErrors,
  );
  const finalReport = (opts.finalReport ?? state.finalReport)?.slice(0, SUBAGENT_MAX_FINAL_REPORT_CHARS);
  const summaryPreview = (opts.summaryPreview ?? state.summaryPreview)?.slice(
    0,
    SUBAGENT_MAX_SUMMARY_PREVIEW_CHARS,
  );
  const errorMessage = (opts.errorMessage ?? state.errorMessage)?.slice(0, 2000);
  if (finalReport) state.finalReport = finalReport;
  if (summaryPreview) state.summaryPreview = summaryPreview;
  if (errorMessage) state.errorMessage = errorMessage;

  turn.onEvent({
    type: "subagent_done",
    subagentId: state.subagentId,
    ...(state.parentCallId ? { parentCallId: state.parentCallId } : {}),
    ...(state.role ? { role: state.role } : {}),
    ...(state.agentType ? { agentType: state.agentType } : {}),
    ...(state.model ? { model: state.model } : {}),
    status: opts.status,
    startedAt: state.startedAt,
    completedAt,
    durationMs,
    stepCount: state.stepCount,
    successCount: state.successCount,
    errorCount: state.errorCount,
    highErrorRate,
    ...(errorGroups.length > 0 ? { errorGroups } : {}),
    ...(summaryPreview ? { summaryPreview } : {}),
    ...(finalReport ? { finalReport } : {}),
    ...(state.usage ? { usage: state.usage } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  });
}

function stopSubagentTranscriptPoller(turn: ActiveTurnContext): void {
  if (turn.transcriptPollTimer) {
    clearInterval(turn.transcriptPollTimer);
    turn.transcriptPollTimer = null;
  }
}

/**
 * Closes any still-open `tool_start` entries when a turn finishes (`done`, `aborted`, or `error`)
 * so providers that omit a terminal `tool_call_update` frame never leave permanently unmatched
 * `tool_call` rows in Hub SQLite.
 */
function closeDanglingToolCalls(
  turn: ActiveTurnContext,
  isError: boolean,
  now = Date.now(),
): void {
  for (const [callId, startMs] of [...turn.toolStartTimes.entries()]) {
    if (turn.closedToolCallIds.has(callId)) {
      turn.toolStartTimes.delete(callId);
      continue;
    }
    turn.closedToolCallIds.add(callId);
    const meta = turn.toolNamesByCallId.get(callId);
    const subMeta = turn.toolSubagentMetaByCallId.get(callId);
    turn.toolStartTimes.delete(callId);
    turn.toolNamesByCallId.delete(callId);
    turn.toolSubagentMetaByCallId.delete(callId);
    turn.openClientScheduleTimers.delete(callId);
    turn.onEvent({
      type: "tool_end",
      callId,
      output: "",
      isError,
      durationMs: Math.max(0, now - startMs),
      toolCategory: meta?.toolCategory ?? "other",
      ...(subMeta?.isSubagentTool ? { isSubagentTool: true } : {}),
      ...(subMeta?.subagentId ? { subagentId: subMeta.subagentId } : {}),
      ...(subMeta?.subagentRole ? { subagentRole: subMeta.subagentRole } : {}),
    });
  }
}

function pollSubagentTranscripts(
  turn: ActiveTurnContext,
  opts?: { subagentId?: string; flushFinal?: boolean },
): void {
  if (turn.transcriptReaders.size === 0) return;
  const peerIds = new Set<string>(turn.subagentsById.keys());
  const targetIds = opts?.subagentId
    ? [opts.subagentId]
    : [...turn.transcriptReaders.keys()];

  let hasActiveOpenReader = false;
  for (const subId of targetIds) {
    const reader = turn.transcriptReaders.get(subId);
    const state = turn.subagentsById.get(subId);
    if (!reader || !state) continue;
    if (state.doneEmitted && !opts?.flushFinal) continue;

    const prevModel = state.model;
    const prevUsageKey = state.usage
      ? `${state.usage.inputTokens ?? 0}:${state.usage.cachedTokens ?? 0}:${state.usage.outputTokens ?? 0}`
      : "";

    const res = reader.poll({
      peerSubagentIds: peerIds,
      flushFinal: opts?.flushFinal,
    });

    if (res.model) state.model = res.model;
    if (res.usage) state.usage = res.usage;
    if (res.thinkingPreview) state.thinkingPreview = res.thinkingPreview;
    if (res.finalReport) state.finalReport = res.finalReport;
    if (res.summaryPreview) state.summaryPreview = res.summaryPreview;

    for (const ev of res.events) {
      if (ev.type === "subagent_thought") {
        state.lastEmittedThoughtText = ev.text;
      } else {
        state.lastEmittedMessageText = ev.text;
      }
      state.lastActivityAt = Math.max(state.lastActivityAt, ev.createdAt ?? Date.now());
      turn.subagentActivitySeq += 1;
      turn.onEvent(ev);
    }

    if (res.reportCompletedAt !== undefined && !state.doneEmitted) {
      state.reportedBack = true;
      emitSubagentDoneEvent(turn, state, {
        status: "completed",
        completedAt: res.reportCompletedAt,
        ...(res.summaryPreview ? { summaryPreview: res.summaryPreview } : {}),
        ...(res.finalReport ? { finalReport: res.finalReport } : {}),
      });
    } else if (!state.doneEmitted) {
      hasActiveOpenReader = true;
      const nextUsageKey = state.usage
        ? `${state.usage.inputTokens ?? 0}:${state.usage.cachedTokens ?? 0}:${state.usage.outputTokens ?? 0}`
        : "";
      const significantMetaChange =
        (Boolean(state.model) && state.model !== prevModel) || nextUsageKey !== prevUsageKey;
      if (res.metadataChanged || res.events.length > 0) {
        emitSubagentProgressIfDue(turn, state, Date.now(), significantMetaChange);
      }
    }
  }

  if (!opts?.subagentId && !hasActiveOpenReader && !hasActiveSwarmWork(turn)) {
    stopSubagentTranscriptPoller(turn);
  }
}

function hasActiveSwarmWork(turn: ActiveTurnContext): boolean {
  if (!turn.swarmActive) return false;
  if (turn.swarmMembersByConvId.size === 0) return true;
  for (const [convId, meta] of turn.swarmMembersByConvId.entries()) {
    if (meta.killed) continue;
    const state = turn.subagentsById.get(convId);
    if (!state || !state.doneEmitted || meta.wakeMode === "working") {
      return true;
    }
  }
  return false;
}

function hasPendingUnlinkedAsyncSubagents(turn: ActiveTurnContext): boolean {
  for (const entry of turn.unlinkedPendingSpawns) {
    if (entry.meta.isAsyncLauncher && !entry.meta.subagentId) {
      return true;
    }
  }
  return false;
}

function hasActiveTrackedAsyncSubagents(turn: ActiveTurnContext): boolean {
  if (hasActiveSwarmWork(turn)) return true;
  for (const sub of turn.subagentsById.values()) {
    if (!sub.doneEmitted && sub.isAsyncLauncher) {
      return true;
    }
  }
  return false;
}

function collectActiveSubagentsForDiagnostics(turn: ActiveTurnContext): TrackedSubagentState[] {
  const out: TrackedSubagentState[] = [];
  for (const sub of turn.subagentsById.values()) {
    const swarmMeta = turn.swarmMembersByConvId.get(sub.subagentId);
    if (!sub.doneEmitted || (swarmMeta && !swarmMeta.killed && swarmMeta.wakeMode === "working")) {
      out.push(sub);
    }
  }
  return out;
}

function collectUnlinkedAsyncSpawnRolesForDiagnostics(turn: ActiveTurnContext): string[] {
  const roles: string[] = [];
  for (const entry of turn.unlinkedPendingSpawns) {
    if (!entry.meta.isAsyncLauncher || entry.meta.subagentId) continue;
    roles.push(entry.meta.role || entry.meta.agentType || entry.callId.slice(0, 12));
  }
  return roles;
}

/**
 * Incrementally polls the AGY parent session's `transcript_full.jsonl` / `transcript.jsonl`
 * to hydrate async `invoke_subagent` conversations when `agy acp` omits `rawOutput` (`"{}"`)
 * on the ACP wire. Correlates discovered `conversationId` records to `unlinkedPendingSpawns`
 * via initial-prompt matching (falling back to FIFO), registers each subagent in
 * `turn.subagentsById`, emits `subagent_spawn`, and attaches a `SubagentTranscriptReader`.
 */
function pollAgyParentSubagentSpawns(turn: ActiveTurnContext): boolean {
  const reader = turn.parentSpawnReader;
  if (!reader) return false;
  if (!hasPendingUnlinkedAsyncSubagents(turn)) return false;

  const discovered = reader.poll();
  if (discovered.length === 0) return false;

  const now = Date.now();
  let changed = false;
  const freshRecords: typeof discovered = [];

  for (const rec of discovered) {
    const subId = rec.subagentId;
    if (!subId || subId === turn.sessionId) continue;

    const existing = turn.subagentsById.get(subId);
    if (existing) {
      let updated = false;
      if (rec.logAbsoluteUri && !existing.logAbsoluteUri) {
        existing.logAbsoluteUri = rec.logAbsoluteUri;
        updated = true;
      }
      if (
        rec.workspaceUris &&
        rec.workspaceUris.length > 0 &&
        (!existing.workspaceUris || existing.workspaceUris.length === 0)
      ) {
        existing.workspaceUris = [...rec.workspaceUris];
        updated = true;
      }
      if (!existing.doneEmitted) {
        ensureSubagentTranscriptReader(turn, existing);
      }
      if (updated) {
        emitSubagentSpawnEvent(turn, existing);
        changed = true;
      }
      continue;
    }

    freshRecords.push(rec);
  }

  if (freshRecords.length === 0) return changed;

  // Two-pass correlation: Pass 1 performs exact prompt matching across the entire discovered
  // batch BEFORE Pass 2 falls back to FIFO so reversed/raced flush order never steals a
  // sibling's pending spawn metadata.
  const matchedBySubId = new Map<
    string,
    { linked: boolean; meta?: PendingSubagentSpawnMeta; parentCallId?: string }
  >();
  for (const rec of freshRecords) {
    const probeState = rec.logAbsoluteUri
      ? createTrackedSubagentState({
          subagentId: rec.subagentId,
          logAbsoluteUri: rec.logAbsoluteUri,
          isAsyncLauncher: true,
        })
      : undefined;
    const exact = linkFifoPendingSpawnIfAvailable(turn, rec.subagentId, probeState, {
      allowFifoFallback: false,
    });
    if (exact.linked) {
      matchedBySubId.set(rec.subagentId, exact);
    }
  }

  for (const rec of freshRecords) {
    const subId = rec.subagentId;
    const linked =
      matchedBySubId.get(subId) ??
      linkFifoPendingSpawnIfAvailable(
        turn,
        subId,
        rec.logAbsoluteUri
          ? createTrackedSubagentState({
              subagentId: subId,
              logAbsoluteUri: rec.logAbsoluteUri,
              isAsyncLauncher: true,
            })
          : undefined,
      );
    const meta = linked.meta;
    const state = createTrackedSubagentState({
      subagentId: subId,
      ...(linked.parentCallId ? { parentCallId: linked.parentCallId } : {}),
      ...(meta?.role ? { role: meta.role } : {}),
      ...(meta?.agentType ? { agentType: meta.agentType } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.promptPreview ? { promptPreview: meta.promptPreview } : {}),
      ...(meta?.prompt ? { prompt: meta.prompt } : {}),
      ...(rec.workspaceUris && rec.workspaceUris.length > 0
        ? { workspaceUris: [...rec.workspaceUris] }
        : {}),
      ...(rec.logAbsoluteUri ? { logAbsoluteUri: rec.logAbsoluteUri } : {}),
      startedAt: meta?.startedAt ?? rec.createdAtMs ?? now,
      isAsyncLauncher: true,
    });
    turn.subagentsById.set(subId, state);
    emitSubagentSpawnEvent(turn, state);
    ensureSubagentTranscriptReader(turn, state);
    changed = true;
  }

  return changed;
}

function ensureSubagentPollerRunning(turn: ActiveTurnContext): void {
  if (turn.transcriptPollTimer) return;
  const timer = setInterval(() => {
    try {
      pollAgySwarm(turn, { flushFinal: false });
      pollAgyParentSubagentSpawns(turn);
      pollSubagentTranscripts(turn, { flushFinal: false });
    } catch {
      // Never allow background poll errors to disturb active turns
    }
  }, SUBAGENT_TRANSCRIPT_POLL_INTERVAL_MS);
  timer.unref?.();
  turn.transcriptPollTimer = timer;
}

function linkSwarmPendingSpawn(
  turn: ActiveTurnContext,
  memberName: string,
  subagentId: string,
  knownMemberNamesLower?: ReadonlySet<string>,
): { parentCallId?: string; meta?: PendingSubagentSpawnMeta; shardTask?: string } {
  const normMember = memberName.trim().toLowerCase();
  // Remove already-linked single spawns
  for (let i = turn.unlinkedPendingSpawns.length - 1; i >= 0; i--) {
    const entry = turn.unlinkedPendingSpawns[i]!;
    const isMultiShard =
      entry.meta.isSwarmSpawn &&
      ((entry.meta.swarmCopyCount ?? 1) > 1 || (entry.meta.swarmTasks?.length ?? 0) > 0);
    if (entry.meta.subagentId && !isMultiShard) {
      turn.unlinkedPendingSpawns.splice(i, 1);
    }
  }
  if (turn.unlinkedPendingSpawns.length === 0) return {};

  // 1. Exact member name match against pending swarm(add) spawn
  for (let i = 0; i < turn.unlinkedPendingSpawns.length; i++) {
    const entry = turn.unlinkedPendingSpawns[i]!;
    const candidateName = (entry.meta.swarmBaseName ?? entry.meta.role)?.trim().toLowerCase();
    if (candidateName && candidateName === normMember && !entry.meta.subagentId) {
      turn.unlinkedPendingSpawns.splice(i, 1);
      entry.meta.subagentId = subagentId;
      return { parentCallId: entry.callId, meta: entry.meta };
    }
  }

  // 2. Sharded/multi-copy swarm(add) match: `<baseName>-<k>`
  for (let i = 0; i < turn.unlinkedPendingSpawns.length; i++) {
    const entry = turn.unlinkedPendingSpawns[i]!;
    if (!entry.meta.isSwarmSpawn) continue;
    const baseName = (entry.meta.swarmBaseName ?? entry.meta.role)?.trim().toLowerCase();
    if (!baseName) continue;
    const shardPrefix = `${baseName}-`;
    if (normMember.startsWith(shardPrefix)) {
      const suffix = normMember.slice(shardPrefix.length);
      if (/^\d+$/.test(suffix)) {
        const idx = Number.parseInt(suffix, 10) - 1;
        const shardTask =
          idx >= 0 && entry.meta.swarmTasks && idx < entry.meta.swarmTasks.length
            ? entry.meta.swarmTasks[idx]
            : undefined;
        if (!entry.meta.subagentId) {
          entry.meta.subagentId = subagentId;
        }
        return { parentCallId: entry.callId, meta: entry.meta, ...(shardTask ? { shardTask } : {}) };
      }
    }
  }

  // 3. FIFO fallback (never steal a pending spawn whose explicit name matches another known member)
  const canUseForFifo = (entry: { meta: PendingSubagentSpawnMeta }): boolean => {
    if (entry.meta.subagentId) return false;
    const named = entry.meta.swarmBaseName?.trim().toLowerCase();
    if (named && knownMemberNamesLower?.has(named) && named !== normMember) {
      return false;
    }
    return true;
  };
  const swarmFifoIdx = turn.unlinkedPendingSpawns.findIndex(
    (entry) => entry.meta.isSwarmSpawn && canUseForFifo(entry),
  );
  if (swarmFifoIdx >= 0) {
    const [matched] = turn.unlinkedPendingSpawns.splice(swarmFifoIdx, 1);
    if (matched) {
      matched.meta.subagentId = subagentId;
      return { parentCallId: matched.callId, meta: matched.meta };
    }
  }

  const anyFifoIdx = turn.unlinkedPendingSpawns.findIndex(canUseForFifo);
  if (anyFifoIdx >= 0) {
    const [matched] = turn.unlinkedPendingSpawns.splice(anyFifoIdx, 1);
    if (matched) {
      matched.meta.subagentId = subagentId;
      return { parentCallId: matched.callId, meta: matched.meta };
    }
  }

  return {};
}

function pollAgySwarm(
  turn: ActiveTurnContext,
  opts?: { flushFinal?: boolean },
): boolean {
  const swarmDir =
    turn.swarmDir ?? deriveAgySessionSwarmDir(turn.providerConfig, turn.sessionId);
  if (!swarmDir) return false;
  turn.swarmDir = swarmDir;

  const snapshot = readAgySwarmMembers(swarmDir);
  if (!snapshot) return false;

  // For opportunistic discovery (no swarm tool invoked in this turn yet), only activate
  // if there is at least one non-killed worker so historical dead swarms don't resurrect.
  if (!turn.swarmToolInvoked && !turn.swarmActive) {
    const hasAliveWorker = snapshot.members.some((m) => !m.killed);
    if (!hasAliveWorker) return false;
  }

  turn.swarmActive = true;
  if (!turn.swarmBoardReader) {
    turn.swarmBoardReader = new AgySwarmBoardReader(swarmDir);
  }

  const plan = readAgySwarmPlan(swarmDir);
  const now = Date.now();
  let changed = false;

  // Map member name (lowercase) -> conversationId for board.jsonl author resolution
  const convIdByMemberName = new Map<string, string>();
  const knownMemberNamesLower = new Set<string>(snapshot.members.map((m) => m.name.toLowerCase()));
  const prevWakeModeByConvId = new Map<string, string | undefined>();

  for (const member of snapshot.members) {
    const existingState = turn.subagentsById.get(member.conversationId);
    // For purely opportunistic discovery, skip pre-existing killed workers not tracked in this turn
    if (!turn.swarmToolInvoked && member.killed && !existingState) {
      continue;
    }

    convIdByMemberName.set(member.name.toLowerCase(), member.conversationId);
    const prevTracker = turn.swarmMembersByConvId.get(member.conversationId);
    prevWakeModeByConvId.set(member.conversationId, prevTracker?.wakeMode);

    const nextWakeMode = member.wakeMode?.toLowerCase();
    const effectiveModel = member.appliedModel ?? member.model;
    const planTask =
      plan?.tasksByMember.get(member.name) ?? plan?.tasksByMember.get(member.name.toLowerCase());

    let state = existingState;
    if (!state) {
      const linked = linkSwarmPendingSpawn(
        turn,
        member.name,
        member.conversationId,
        knownMemberNamesLower,
      );
      const rawPrompt = linked.shardTask
        ? linked.meta?.prompt
          ? `${linked.shardTask}\n\n${linked.meta.prompt}`
          : linked.shardTask
        : linked.meta?.prompt ?? planTask;
      const prompt = rawPrompt ? rawPrompt.trim().slice(0, SUBAGENT_MAX_PROMPT_CHARS) : undefined;
      const promptPreview = rawPrompt
        ? rawPrompt.replace(/\s+/g, " ").trim().slice(0, SUBAGENT_MAX_PROMPT_PREVIEW_CHARS)
        : linked.meta?.promptPreview;

      state = createTrackedSubagentState({
        subagentId: member.conversationId,
        ...(linked.parentCallId ? { parentCallId: linked.parentCallId } : {}),
        role: member.name,
        agentType: linked.meta?.agentType ?? "swarm",
        ...(effectiveModel ?? linked.meta?.model
          ? { model: effectiveModel ?? linked.meta?.model }
          : {}),
        ...(promptPreview ? { promptPreview } : {}),
        ...(prompt ? { prompt } : {}),
        startedAt: linked.meta?.startedAt ?? member.createdAtMs ?? now,
        isAsyncLauncher: true,
      });
      turn.subagentsById.set(member.conversationId, state);
      changed = true;
    } else {
      const hadModelBefore = Boolean(state.model);
      const hadParentCallIdBefore = Boolean(state.parentCallId);
      if (!state.parentCallId) {
        const linked = linkSwarmPendingSpawn(
          turn,
          member.name,
          member.conversationId,
          knownMemberNamesLower,
        );
        if (linked.parentCallId) {
          state.parentCallId = linked.parentCallId;
          if (!state.promptPreview && linked.meta?.promptPreview) {
            state.promptPreview = linked.meta.promptPreview;
          }
          if (!state.prompt && linked.meta?.prompt) {
            state.prompt = linked.meta.prompt;
          }
          changed = true;
        }
      }
      if (!state.role) state.role = member.name;
      if (!state.agentType) state.agentType = "swarm";
      if (effectiveModel && state.model !== effectiveModel) {
        state.model = effectiveModel;
        changed = true;
      }
      if (!state.promptPreview && planTask) {
        state.promptPreview = planTask
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, SUBAGENT_MAX_PROMPT_PREVIEW_CHARS);
        if (!state.prompt) {
          state.prompt = planTask.trim().slice(0, SUBAGENT_MAX_PROMPT_CHARS);
        }
        changed = true;
      }
      if (
        ((!hadModelBefore && Boolean(state.model)) ||
          (!hadParentCallIdBefore && Boolean(state.parentCallId))) &&
        state.spawnEmitted
      ) {
        emitSubagentSpawnEvent(turn, state);
      }
    }

    const tracker: TrackedSwarmMemberMeta = prevTracker ?? {
      name: member.name,
      hadWorkingState: false,
      hasBoardPost: false,
      killed: false,
    };
    tracker.name = member.name;
    tracker.wakeMode = nextWakeMode;
    if (nextWakeMode === "working") {
      tracker.hadWorkingState = true;
      if (state.doneEmitted) {
        // Re-woken worker: refresh activity timestamp gracefully without crashing or regressing state
        state.lastActivityAt = Math.max(state.lastActivityAt, member.updatedAtMs ?? now);
      }
    }
    tracker.killed = member.killed;
    turn.swarmMembersByConvId.set(member.conversationId, tracker);

    if (!state.spawnEmitted) {
      emitSubagentSpawnEvent(turn, state);
      changed = true;
    }

    if (!state.doneEmitted && !member.killed) {
      ensureSubagentTranscriptReader(turn, state);
    }
  }

  // Incrementally process board.jsonl posts
  const boardEntries = turn.swarmBoardReader.poll({ flushFinal: opts?.flushFinal });

  // Project AGY swarm snapshot/plan/board into unified `collab_room_event` stream (`runtimeKind: "external_swarm"`)
  if (!turn.swarmCollabProjector) {
    const safeId = (turn.hubSessionId ?? turn.sessionId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
    turn.swarmCollabProjector = new AgySwarmCollabProjector({
      roomId: `agy_swarm_${safeId || "room"}`,
      parentSessionId: turn.hubSessionId ?? turn.sessionId,
      ...(snapshot.title ? { defaultTitle: snapshot.title } : {}),
    });
  }
  try {
    const collabEvents = turn.swarmCollabProjector.project({
      snapshot,
      plan,
      boardEntries,
      nowMs: now,
    });
    for (const collabEv of collabEvents) {
      turn.onEvent(collabEv);
      changed = true;
    }
  } catch {
    // Ignore projection errors so legacy AGY subagent hydration stays resilient
  }

  for (const entry of boardEntries) {
    // Ignore coordinator posts (e.g. briefs mentioning `[done]` instructions)
    if (
      entry.authorConversationId === turn.sessionId ||
      entry.agent?.toLowerCase() === "coordinator"
    ) {
      continue;
    }

    let workerConvId: string | undefined;
    if (entry.authorConversationId && turn.subagentsById.has(entry.authorConversationId)) {
      workerConvId = entry.authorConversationId;
    } else if (entry.agent) {
      workerConvId = convIdByMemberName.get(entry.agent.toLowerCase());
      if (!workerConvId) {
        for (const [cid, meta] of turn.swarmMembersByConvId.entries()) {
          if (meta.name.toLowerCase() === entry.agent.toLowerCase()) {
            workerConvId = cid;
            break;
          }
        }
      }
    }
    if (!workerConvId) continue;

    const state = turn.subagentsById.get(workerConvId);
    const tracker = turn.swarmMembersByConvId.get(workerConvId);
    if (!state || !tracker) continue;

    const entryTime = entry.timeMs ?? now;
    state.lastActivityAt = Math.max(state.lastActivityAt, entryTime);
    tracker.hasBoardPost = true;
    tracker.lastBoardPostText = entry.text;
    changed = true;

    const singleLine = entry.text.replace(/\s+/g, " ").trim();
    const cappedMsg = entry.text.slice(0, SUBAGENT_MAX_FINAL_REPORT_CHARS);
    const summaryPreview = singleLine
      ? singleLine.slice(0, SUBAGENT_MAX_SUMMARY_PREVIEW_CHARS)
      : undefined;

    if (entry.isDonePost) {
      pollSubagentTranscripts(turn, { subagentId: state.subagentId, flushFinal: true });
      state.reportedBack = true;
      state.finalReport = cappedMsg;
      if (summaryPreview) state.summaryPreview = summaryPreview;

      if (state.lastEmittedMessageText !== cappedMsg) {
        state.lastEmittedMessageText = cappedMsg;
        turn.subagentActivitySeq += 1;
        turn.onEvent({
          type: "subagent_message",
          subagentId: state.subagentId,
          text: cappedMsg,
          role: "assistant",
          isFinalReport: true,
          createdAt: entryTime,
        });
      }

      if (!state.doneEmitted) {
        emitSubagentDoneEvent(turn, state, {
          status: "completed",
          completedAt: entryTime,
          ...(summaryPreview ? { summaryPreview } : {}),
          finalReport: cappedMsg,
        });
      }
    } else {
      if (singleLine) {
        state.currentAction = singleLine.slice(0, 240);
        if (!state.finalReport && !state.doneEmitted) {
          state.summaryPreview = summaryPreview;
        }
      }
      const cappedProgressMsg = entry.text.slice(0, 24_000);
      if (state.lastEmittedMessageText !== cappedProgressMsg) {
        state.lastEmittedMessageText = cappedProgressMsg;
        turn.subagentActivitySeq += 1;
        turn.onEvent({
          type: "subagent_message",
          subagentId: state.subagentId,
          text: cappedProgressMsg,
          role: "assistant",
          createdAt: entryTime,
        });
      }
      if (!state.doneEmitted) {
        emitSubagentProgressIfDue(turn, state, now, true);
      }
    }
  }

  // Handle killed members and wake_mode transitions out of "working" after reporting
  for (const member of snapshot.members) {
    const state = turn.subagentsById.get(member.conversationId);
    const tracker = turn.swarmMembersByConvId.get(member.conversationId);
    if (!state || !tracker || state.doneEmitted) continue;

    if (member.killed) {
      pollSubagentTranscripts(turn, { subagentId: state.subagentId, flushFinal: true });
      emitSubagentDoneEvent(turn, state, {
        status: "cancelled",
        completedAt: member.updatedAtMs ?? now,
      });
      changed = true;
      continue;
    }

    const prevWakeMode = prevWakeModeByConvId.get(member.conversationId);
    const nextWakeMode = member.wakeMode?.toLowerCase();
    const transitionedOutOfWorking =
      prevWakeMode === "working" && Boolean(nextWakeMode) && nextWakeMode !== "working";
    const hasReported =
      tracker.hasBoardPost ||
      state.reportedBack ||
      Boolean(state.finalReport || state.summaryPreview);

    if (transitionedOutOfWorking && hasReported) {
      pollSubagentTranscripts(turn, { subagentId: state.subagentId, flushFinal: true });
      const resolvedFinalReport =
        state.finalReport ??
        tracker.lastBoardPostText ??
        turn.transcriptReaders.get(state.subagentId)?.getLatestProse();
      const resolvedSummary =
        state.summaryPreview ??
        (resolvedFinalReport
          ? resolvedFinalReport.replace(/\s+/g, " ").trim().slice(0, SUBAGENT_MAX_SUMMARY_PREVIEW_CHARS)
          : undefined);
      emitSubagentDoneEvent(turn, state, {
        status: "completed",
        completedAt:
          member.updatedAtMs ??
          (state.lastActivityAt > state.startedAt ? state.lastActivityAt : now),
        ...(resolvedSummary ? { summaryPreview: resolvedSummary } : {}),
        ...(resolvedFinalReport ? { finalReport: resolvedFinalReport } : {}),
      });
      changed = true;
    }
  }

  if (hasActiveSwarmWork(turn)) {
    ensureSubagentPollerRunning(turn);
  }

  return changed;
}

function ensureSubagentTranscriptReader(
  turn: ActiveTurnContext,
  state: TrackedSubagentState,
): void {
  if (state.doneEmitted) return;
  if (!state.logAbsoluteUri?.trim()) {
    const derived = deriveAgySubagentLogUri(turn.providerConfig, state.subagentId);
    if (derived) {
      state.logAbsoluteUri = derived;
    }
  }
  const uri = state.logAbsoluteUri?.trim();
  if (!uri) return;
  const existing = turn.transcriptReaders.get(state.subagentId);
  if (!existing || existing.logAbsoluteUri !== uri) {
    turn.transcriptReaders.set(
      state.subagentId,
      new SubagentTranscriptReader(state.subagentId, uri),
    );
  }
  // Immediate incremental poll to hydrate early thinking/model/usage right away
  pollSubagentTranscripts(turn, { subagentId: state.subagentId, flushFinal: false });
  if (!state.doneEmitted) {
    ensureSubagentPollerRunning(turn);
  }
}

function normalizePromptForMatch(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function linkFifoPendingSpawnIfAvailable(
  turn: ActiveTurnContext,
  subagentId: string,
  state?: TrackedSubagentState,
  opts?: { allowFifoFallback?: boolean },
): { linked: boolean; meta?: PendingSubagentSpawnMeta; parentCallId?: string } {
  // Never re-link if this subagent already has a parentCallId
  if (state?.parentCallId) return { linked: false };
  // Drop any entries that already got linked to another subagentId
  for (let i = turn.unlinkedPendingSpawns.length - 1; i >= 0; i--) {
    if (turn.unlinkedPendingSpawns[i]!.meta.subagentId) {
      turn.unlinkedPendingSpawns.splice(i, 1);
    }
  }
  if (turn.unlinkedPendingSpawns.length === 0) return { linked: false };

  // Prefer exact prompt-matched correlation via transcript line 1 (`SYSTEM_MESSAGE`) BEFORE
  // falling back to FIFO so racing concurrent subagents never swap roles/prompts!
  const candidateUri =
    state?.logAbsoluteUri?.trim() || deriveAgySubagentLogUri(turn.providerConfig, subagentId);
  if (candidateUri) {
    const transcriptPrompt = readSubagentInitialPromptFromTranscript(candidateUri);
    if (transcriptPrompt) {
      const normTranscript = normalizePromptForMatch(transcriptPrompt);
      if (normTranscript.length > 0) {
        let matchedIdx = -1;
        // Pass 1: exact normalized prompt match
        for (let i = 0; i < turn.unlinkedPendingSpawns.length; i++) {
          const pending = turn.unlinkedPendingSpawns[i]!.meta;
          const candidatePrompt = pending.prompt ?? pending.promptPreview;
          if (!candidatePrompt) continue;
          if (normalizePromptForMatch(candidatePrompt) === normTranscript) {
            matchedIdx = i;
            break;
          }
        }
        // Pass 2: prefix match (handles long prompts truncated in promptPreview or capped at 8KB)
        if (matchedIdx < 0) {
          for (let i = 0; i < turn.unlinkedPendingSpawns.length; i++) {
            const pending = turn.unlinkedPendingSpawns[i]!.meta;
            const candidatePrompt = pending.prompt ?? pending.promptPreview;
            if (!candidatePrompt) continue;
            const normPending = normalizePromptForMatch(candidatePrompt);
            const minLen = Math.min(normTranscript.length, normPending.length);
            if (
              minLen >= 16 &&
              (normTranscript.startsWith(normPending) || normPending.startsWith(normTranscript))
            ) {
              matchedIdx = i;
              break;
            }
          }
        }
        if (matchedIdx >= 0) {
          const [matched] = turn.unlinkedPendingSpawns.splice(matchedIdx, 1);
          if (matched) {
            matched.meta.subagentId = subagentId;
            return { linked: true, meta: matched.meta, parentCallId: matched.callId };
          }
        }
      }
    }
  }

  if (opts?.allowFifoFallback === false) {
    return { linked: false };
  }

  const next = turn.unlinkedPendingSpawns.shift();
  if (!next) return { linked: false };
  next.meta.subagentId = subagentId;
  return { linked: true, meta: next.meta, parentCallId: next.callId };
}

function isManageSubagentsTool(name?: string | null, title?: string | null): boolean {
  for (const c of [name, title]) {
    if (typeof c !== "string") continue;
    if (/^(?:run\s+)?(?:(?:[^\s:/]+[:/])*)?manage_subagents(?:\s*\(.*\)|\s*[:：].*)?$/i.test(c.trim())) {
      return true;
    }
  }
  return false;
}

function isSendMessageTool(name?: string | null, title?: string | null): boolean {
  for (const c of [name, title]) {
    if (typeof c !== "string") continue;
    if (/^(?:run\s+)?(?:(?:[^\s:/]+[:/])*)?send_message(?:\s*\(.*\)|\s*[:：].*)?$/i.test(c.trim())) {
      return true;
    }
  }
  return false;
}

function mapRawSubagentStateToTerminalStatus(
  rawState: string | undefined,
): "completed" | "error" | "cancelled" | null {
  if (!rawState) return null;
  const s = rawState.trim().toLowerCase();
  if (s === "completed" || s === "idle" || s === "done" || s === "finished" || s === "stopped" || s === "waiting") {
    return "completed";
  }
  if (s === "error" || s === "failed" || s === "crashed") {
    return "error";
  }
  if (s === "cancelled" || s === "canceled" || s === "killed" || s === "aborted") {
    return "cancelled";
  }
  return null;
}

function parseManageSubagentsListStates(
  rawOutput: unknown,
): Array<{ subagentId: string; status: "completed" | "error" | "cancelled"; summary?: string }> {
  const results: Array<{ subagentId: string; status: "completed" | "error" | "cancelled"; summary?: string }> = [];
  const seen = new Set<string>();
  const add = (id: string | undefined, rawStatus: string | undefined, summary?: string) => {
    const cleanId = id?.trim();
    const mapped = mapRawSubagentStateToTerminalStatus(rawStatus);
    if (!cleanId || !mapped || seen.has(cleanId)) return;
    seen.add(cleanId);
    results.push({ subagentId: cleanId, status: mapped, ...(summary ? { summary } : {}) });
  };

  const rec = tryParseJsonRecord(rawOutput);
  const items = Array.isArray(rawOutput)
    ? rawOutput
    : rec
      ? Array.isArray(rec.subagents)
        ? rec.subagents
        : Array.isArray(rec.items)
          ? rec.items
          : Array.isArray(rec.agents)
            ? rec.agents
            : null
      : null;

  if (items) {
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const id = pickNonEmptyString(r, ["conversationId", "conversation_id", "subagentId", "subagent_id", "id"]);
      const st = pickNonEmptyString(r, ["state", "status", "liveState", "live_state"]);
      const summary = pickNonEmptyString(r, ["summary", "result", "finalReport", "error"]);
      add(id, st, summary);
    }
    if (results.length > 0) return results;
  }

  const text =
    typeof rawOutput === "string"
      ? rawOutput
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput)
        : "";
  if (text) {
    for (const line of text.split(/\r?\n/)) {
      const idMatch =
        /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|(?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64})\b/i.exec(
          line,
        );
      if (!idMatch?.[1]) continue;
      const stateMatch =
        /\b(completed|idle|done|finished|stopped|failed|error|cancelled|canceled|killed)\b/i.exec(
          line,
        );
      if (stateMatch?.[1]) {
        add(idMatch[1], stateMatch[1]);
      }
    }
  }
  return results;
}

function formatSubagentCurrentAction(
  name: string | null | undefined,
  title: string | null | undefined,
  rawInput: unknown,
): string | undefined {
  const base = (title?.trim() || name?.trim() || "").replace(/\s+/g, " ");
  if (!base) return undefined;
  const rec = tryParseJsonRecord(rawInput);
  const target = pickNonEmptyString(rec, ["Path", "path", "file_path", "CommandLine", "command", "query", "pattern"]);
  if (target && !base.includes(target.slice(0, 24))) {
    return `${base} ${target.replace(/\s+/g, " ").trim()}`.slice(0, 240);
  }
  return base.slice(0, 240);
}

function extractSubagentMetaFromUpdateEnvelope(
  toolCallId: string,
  rawMeta: unknown,
  rawInput: unknown,
  spawnByParentCallId: Map<string, PendingSubagentSpawnMeta>,
  isSpawnTool: boolean,
): { subagentId: string; role?: string } | null {
  const metaObj =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : null;
  const nestedMetaObj =
    metaObj &&
    ((metaObj.claudeCode && typeof metaObj.claudeCode === "object" && !Array.isArray(metaObj.claudeCode)
      ? (metaObj.claudeCode as Record<string, unknown>)
      : null) ??
      (metaObj.codex && typeof metaObj.codex === "object" && !Array.isArray(metaObj.codex)
        ? (metaObj.codex as Record<string, unknown>)
        : null));

  const parsed = parseSubagentCallId(toolCallId);
  if (parsed) {
    const role = (
      pickNonEmptyString(metaObj, ["subagentRole", "role", "Role"]) ??
      pickNonEmptyString(nestedMetaObj, ["subagentRole", "role", "Role"])
    )?.slice(0, 128);
    return { subagentId: parsed.subagentId, ...(role ? { role } : {}) };
  }
  if (isSpawnTool) return null;

  const metaSubagentId =
    pickNonEmptyString(metaObj, [
      "subagentId",
      "subagent_id",
      "subagentSessionId",
      "subagent_session_id",
      "conversationId",
      "conversation_id",
      "agentId",
      "agent_id",
      "AIR_SUBAGENT_KEY",
      "airSubagentKey",
    ]) ??
    pickNonEmptyString(nestedMetaObj, [
      "subagentId",
      "subagent_id",
      "subagentSessionId",
      "conversationId",
      "agentId",
      "AIR_SUBAGENT_KEY",
      "airSubagentKey",
    ]);
  if (metaSubagentId) {
    const role = (
      pickNonEmptyString(metaObj, ["subagentRole", "role", "Role"]) ??
      pickNonEmptyString(nestedMetaObj, ["subagentRole", "role", "Role"])
    )?.slice(0, 128);
    return { subagentId: metaSubagentId, ...(role ? { role } : {}) };
  }

  const parentToolCallId =
    pickNonEmptyString(metaObj, [
      "parentToolCallId",
      "parent_tool_call_id",
      "parentCallId",
      "parent_tool_use_id",
      "parentToolUseId",
    ]) ??
    pickNonEmptyString(nestedMetaObj, [
      "parentToolCallId",
      "parent_tool_call_id",
      "parentCallId",
      "parent_tool_use_id",
      "parentToolUseId",
    ]);
  if (parentToolCallId) {
    const parentSpawn = spawnByParentCallId.get(parentToolCallId);
    if (parentSpawn) {
      const id = parentSpawn.subagentId ?? parentToolCallId;
      parentSpawn.subagentId = id;
      return { subagentId: id, ...(parentSpawn.role ? { role: parentSpawn.role } : {}) };
    }
    return { subagentId: parentToolCallId };
  }

  const inputObj = tryParseJsonRecord(rawInput);
  const inputSubagentId = pickNonEmptyString(inputObj, [
    "subagentId",
    "subagent_id",
    "AIR_SUBAGENT_KEY",
    "parent_tool_use_id",
  ]);
  if (inputSubagentId) {
    const role = pickNonEmptyString(inputObj, ["subagentRole", "role", "Role"])?.slice(0, 128);
    return { subagentId: inputSubagentId, ...(role ? { role } : {}) };
  }
  return null;
}

const DEFAULT_HUB_MCP_INIT_GRACE_MS = 250;
const DEFAULT_HUB_MCP_READY_TIMEOUT_MS = 3_000;
const DEFAULT_HUB_MCP_POLL_INTERVAL_MS = 50;

/**
 * Waits briefly after `session/new`, `session/resume`, or `session/load` for an async ACP client
 * to complete its `initialize` + `tools/list` HTTP MCP handshake against Hub's session MCP endpoint,
 * eliminating fresh-session / post-rollover / warm-process-respawn `tool <name> is not enabled` races.
 *
 * When `sinceMs` is supplied, requires a handshake recorded at or after `sinceMs` so stale
 * readiness from a prior evicted ACP child process does not short-circuit the wait.
 * Gracefully falls back when talking to an older Hub that ignores `since` or omits timestamp fields.
 */
export async function waitForHubMcpToolsReady(
  mcpServers: readonly McpServerConfig[] | undefined,
  opts?: {
    signal?: AbortSignal;
    sinceMs?: number;
    initGraceMs?: number;
    readyTimeoutMs?: number;
    pollIntervalMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<{ waited: boolean; toolsListed: boolean; initialized: boolean }> {
  const hubMcp = (mcpServers ?? []).find(
    (srv): srv is Extract<McpServerConfig, { type: "http" }> =>
      srv.type === "http" &&
      isNousHubMcpServerName(srv.name) &&
      /\/mcp\/v1\/sessions\/[^/?#]+$/.test(srv.url),
  );
  if (!hubMcp || opts?.signal?.aborted) {
    return { waited: false, toolsListed: false, initialized: false };
  }

  const fetchFn = opts?.fetchImpl ?? fetch;
  const validSinceMs =
    typeof opts?.sinceMs === "number" && Number.isFinite(opts.sinceMs) && opts.sinceMs > 0
      ? Math.trunc(opts.sinceMs)
      : undefined;
  const readyUrl =
    validSinceMs !== undefined
      ? `${hubMcp.url}/ready?since=${encodeURIComponent(String(validSinceMs))}`
      : `${hubMcp.url}/ready`;
  const headers: Record<string, string> = {};
  for (const h of hubMcp.headers) {
    headers[h.name] = h.value;
  }

  const initGraceMs = Math.max(0, opts?.initGraceMs ?? DEFAULT_HUB_MCP_INIT_GRACE_MS);
  const readyTimeoutMs = Math.max(initGraceMs, opts?.readyTimeoutMs ?? DEFAULT_HUB_MCP_READY_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, opts?.pollIntervalMs ?? DEFAULT_HUB_MCP_POLL_INTERVAL_MS);
  const startedAt = Date.now();
  let waited = false;
  let sawInitialized = false;

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolveSleep) => {
      if (opts?.signal?.aborted) {
        resolveSleep();
        return;
      }
      const timer = setTimeout(() => {
        opts?.signal?.removeEventListener("abort", onAbort);
        resolveSleep();
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        resolveSleep();
      };
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
    });

  while (!opts?.signal?.aborted) {
    let statusObj: {
      initialized?: boolean;
      toolsListed?: boolean;
      initializedAt?: number | null;
      toolsListedAt?: number | null;
    } | null = null;
    try {
      const res = await fetchFn(readyUrl, {
        method: "GET",
        headers,
        signal: opts?.signal ?? AbortSignal.timeout(1500),
      });
      if (!res.ok) {
        return { waited, toolsListed: false, initialized: sawInitialized };
      }
      const data = (await res.json()) as {
        initialized?: boolean;
        toolsListed?: boolean;
        initializedAt?: number | null;
        toolsListedAt?: number | null;
      };
      statusObj = data;
    } catch {
      return { waited, toolsListed: false, initialized: sawInitialized };
    }

    const isToolsListed =
      statusObj.toolsListed === true &&
      (validSinceMs === undefined ||
        typeof statusObj.toolsListedAt !== "number" ||
        statusObj.toolsListedAt >= validSinceMs);
    if (isToolsListed) {
      return { waited, toolsListed: true, initialized: true };
    }
    const isInitialized =
      statusObj.initialized === true &&
      (validSinceMs === undefined ||
        typeof statusObj.initializedAt !== "number" ||
        statusObj.initializedAt >= validSinceMs);
    if (isInitialized) {
      sawInitialized = true;
    }

    const elapsed = Date.now() - startedAt;
    const deadline = sawInitialized ? readyTimeoutMs : initGraceMs;
    if (elapsed >= deadline) {
      return { waited, toolsListed: false, initialized: sawInitialized };
    }
    waited = true;
    await sleep(Math.min(pollIntervalMs, deadline - elapsed));
  }

  return { waited, toolsListed: false, initialized: sawInitialized };
}

/**
 * Computes an ephemeral streaming `step_usage` event from an incoming intermediate ACP `usage_update`,
 * keeping running turn totals (`inputTokens`, `cachedTokens`, `uncachedInputTokens`, `outputTokens`)
 * and single-call context occupancy (`currentContextTokens`) accurate across pure-context, per-step,
 * and cumulative ACP provider reporting modes.
 */
export function buildLiveStepUsageEvent(opts: {
  parsed: AcpUsageMetrics;
  prevUpdate: AcpUsageMetrics | null;
  usageUpdates: readonly AcpUsageMetrics[];
  explicitPeakContext: number | null;
  stepIndex: number;
  explicitCumulative?: boolean;
  priorRoundUsage?: AcpUsageMetrics | null;
}): StepUsageEvent {
  const {
    parsed,
    prevUpdate,
    usageUpdates,
    explicitPeakContext,
    stepIndex,
    explicitCumulative,
    priorRoundUsage,
  } = opts;

  const { isCumulative: looksCumulative } = detectCumulativeUsageUpdates(
    usageUpdates,
    explicitCumulative,
  );
  const isPureContextSnapshots =
    usageUpdates.length > 0 &&
    usageUpdates.every(
      (u) =>
        u.peakContextTokens !== undefined &&
        u.peakContextTokens === u.inputTokens &&
        u.cachedTokens === 0 &&
        u.outputTokens === 0,
    );

  let totals: AcpUsageMetrics;
  if (usageUpdates.length <= 1 || isPureContextSnapshots || looksCumulative) {
    totals = parsed;
  } else {
    totals = sumUsageMetrics(usageUpdates);
  }

  let currentContextTokens: number;
  if (explicitPeakContext !== null) {
    currentContextTokens = explicitPeakContext;
  } else if (looksCumulative && prevUpdate) {
    const deltaIn = Math.max(0, parsed.inputTokens - prevUpdate.inputTokens);
    const deltaOut = Math.max(0, parsed.outputTokens - prevUpdate.outputTokens);
    currentContextTokens = deltaIn + deltaOut;
  } else {
    currentContextTokens = parsed.inputTokens + parsed.outputTokens;
  }

  const priorIn = priorRoundUsage ? priorRoundUsage.inputTokens : 0;
  const priorCached = priorRoundUsage ? priorRoundUsage.cachedTokens : 0;
  const priorUncached = priorRoundUsage
    ? (priorRoundUsage.uncachedInputTokens ?? Math.max(0, priorRoundUsage.inputTokens - priorRoundUsage.cachedTokens))
    : 0;
  const priorOut = priorRoundUsage ? priorRoundUsage.outputTokens : 0;
  const priorCost = priorRoundUsage?.costUsd ?? 0;

  const roundInput = Math.max(0, Math.trunc(totals.inputTokens));
  const roundCached = Math.max(0, Math.trunc(totals.cachedTokens));
  const roundUncached = Math.max(
    0,
    Math.trunc(totals.uncachedInputTokens ?? Math.max(0, roundInput - roundCached)),
  );
  const roundOutput = Math.max(0, Math.trunc(totals.outputTokens));
  const totalCostUsd =
    totals.costUsd !== undefined || priorRoundUsage?.costUsd !== undefined
      ? Math.max(0, priorCost + (totals.costUsd ?? 0))
      : undefined;

  return {
    type: "step_usage",
    inputTokens: priorIn + roundInput,
    cachedTokens: priorCached + roundCached,
    uncachedInputTokens: priorUncached + roundUncached,
    outputTokens: priorOut + roundOutput,
    currentContextTokens: Math.max(0, Math.trunc(currentContextTokens)),
    ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
    stepIndex: Math.max(0, Math.trunc(stepIndex)),
  };
}

function extractPromptResponseUsage(
  promptRes: acp.PromptResponse,
  providerId?: string,
): AcpUsageMetrics | null {
  const asAny = promptRes as Record<string, unknown>;
  const meta = asAny._meta as Record<string, unknown> | undefined;
  const metaCostUsd = meta ? readNum(meta, ["costUsd", "cost_usd"]) : null;
  const direct = normalizeAcpUsage(asAny.usage, providerId);
  if (direct) {
    if (direct.costUsd === undefined && metaCostUsd !== null && metaCostUsd >= 0) {
      return { ...direct, costUsd: metaCostUsd };
    }
    return direct;
  }
  const fromMeta = normalizeAcpUsage(meta?.usage ?? meta, providerId);
  if (fromMeta && fromMeta.costUsd === undefined && metaCostUsd !== null && metaCostUsd >= 0) {
    return { ...fromMeta, costUsd: metaCostUsd };
  }
  return fromMeta;
}

function extractTurnUsage(
  promptRes: acp.PromptResponse,
  turnCtx: Pick<
    ActiveTurnContext,
    "usageUpdates" | "peakContextTokens" | "roundToolCallIds" | "explicitCumulative"
  >,
  providerId?: string,
): AcpUsageMetrics | null {
  const promptUsage = extractPromptResponseUsage(promptRes, providerId);
  return resolveTurnUsageMetrics({
    promptUsage,
    usageUpdates: turnCtx.usageUpdates,
    explicitPeakContext: turnCtx.peakContextTokens,
    toolCalls: turnCtx.roundToolCallIds.size,
    explicitCumulative: turnCtx.explicitCumulative,
  });
}

const MAX_PLAN_ENTRIES = 64;
const MAX_PLAN_ENTRY_CONTENT_CHARS = 512;
const MAX_PLAN_ENTRY_ACTIVE_FORM_CHARS = 256;
const MAX_PLAN_ID_CHARS = 128;
const MAX_PLAN_MARKDOWN_CHARS = 16_384;

function truncateBoundedText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars).trimEnd();
}

/**
 * Normalizes and caps an optional ACP `planId` to `<= 128` characters to match `@nous/protocol`.
 */
export function normalizePlanId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const bounded = truncateBoundedText(raw, MAX_PLAN_ID_CHARS);
  return bounded.length > 0 ? bounded : undefined;
}

function normalizePlanStatus(
  raw: unknown,
  opts?: { skipSkipped?: boolean },
): PlanEntryStatus | "skip" {
  if (typeof raw !== "string") return "pending";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (norm === "completed" || norm === "done" || norm === "complete" || norm === "finished") {
    return "completed";
  }
  if (
    norm === "in_progress" ||
    norm === "inprogress" ||
    norm === "running" ||
    norm === "active" ||
    norm === "working"
  ) {
    return "in_progress";
  }
  if (opts?.skipSkipped && (norm === "skipped" || norm === "cancelled" || norm === "canceled")) {
    return "skip";
  }
  if (norm === "pending" || norm === "todo" || norm === "not_started" || norm === "queued" || norm === "open") {
    return "pending";
  }
  // Map `failed` or unknown statuses cleanly to `pending` so PlanEntryStatusSchema stays strictly valid.
  return "pending";
}

function normalizePlanPriority(raw: unknown): PlanEntryPriority {
  if (typeof raw !== "string") return "medium";
  const norm = raw.trim().toLowerCase();
  if (norm === "high" || norm === "p0" || norm === "p1" || norm === "critical" || norm === "urgent") {
    return "high";
  }
  if (norm === "low" || norm === "p3" || norm === "minor") {
    return "low";
  }
  return "medium";
}

/**
 * Normalizes raw ACP or tool plan entries into strictly valid `@nous/protocol` `PlanEntry[]`
 * (capped at 64 entries, `content <= 512` chars, `activeForm <= 256` chars, normalized status & priority).
 */
export function normalizePlanEntries(
  rawEntries: unknown,
  opts?: { skipSkipped?: boolean },
): PlanEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const entries: PlanEntry[] = [];
  for (const item of rawEntries) {
    if (entries.length >= MAX_PLAN_ENTRIES) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawContent =
      typeof rec.content === "string"
        ? rec.content
        : typeof rec.task === "string"
          ? rec.task
          : typeof rec.step === "string"
            ? rec.step
            : typeof rec.title === "string"
              ? rec.title
              : typeof rec.description === "string"
                ? rec.description
                : "";
    const content = truncateBoundedText(rawContent, MAX_PLAN_ENTRY_CONTENT_CHARS);
    if (!content) continue;

    const status = normalizePlanStatus(rec.status, opts);
    if (status === "skip") continue;

    const priority = normalizePlanPriority(rec.priority);
    const rawActiveForm =
      typeof rec.activeForm === "string"
        ? rec.activeForm
        : typeof rec.active_form === "string"
          ? rec.active_form
          : "";
    const activeForm = truncateBoundedText(rawActiveForm, MAX_PLAN_ENTRY_ACTIVE_FORM_CHARS);

    entries.push({
      content,
      status,
      priority,
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return entries;
}

/**
 * Extracts normalized checklist entries from Markdown plans (`plan_update` with `plan.type === "markdown"`).
 * Supports standard GFM checkboxes (`- [ ]`, `- [x]`, `- [X]`), in-progress markers (`- [~]`, `- [-]`,
 * `- [/]`, `- [>]`, `- [in_progress]`, or inline `[in_progress]`/`(in_progress)`/`🔄`), and skips fenced code blocks.
 */
export function parseMarkdownPlanEntries(markdown: string): PlanEntry[] {
  if (!markdown || typeof markdown !== "string") return [];
  const entries: PlanEntry[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";

  for (const line of lines) {
    if (entries.length >= MAX_PLAN_ENTRIES) break;
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const m =
      /^\s*(?:[-*+]|\d+[.)])\s+\[([^\]]+)\]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;

    const marker = m[1]!.trim().toLowerCase();
    let content = m[2]!.trim();
    if (!content) continue;

    let status: PlanEntryStatus;
    if (marker === "x") {
      status = "completed";
    } else if (
      marker === "~" ||
      marker === "-" ||
      marker === "/" ||
      marker === ">" ||
      marker === "•" ||
      marker === "in_progress" ||
      marker === "in-progress" ||
      marker === "active"
    ) {
      status = "in_progress";
    } else if (marker === "") {
      // Unchecked `[ ]` box — check for inline in_progress markers
      if (
        /^(?:\[in[_ -]?progress\]|\(in[_ -]?progress\)|🔄)\s*/i.test(content) ||
        /\s*(?:\[in[_ -]?progress\]|\(in[_ -]?progress\))$/i.test(content)
      ) {
        status = "in_progress";
        content = content
          .replace(/^(?:\[in[_ -]?progress\]|\(in[_ -]?progress\)|🔄)\s*/i, "")
          .replace(/\s*(?:\[in[_ -]?progress\]|\(in[_ -]?progress\))$/i, "")
          .trim();
      } else {
        status = "pending";
      }
    } else {
      continue;
    }

    content = truncateBoundedText(content, MAX_PLAN_ENTRY_CONTENT_CHARS);
    if (!content) continue;
    entries.push({
      content,
      status,
      priority: "medium",
    });
  }

  return entries;
}

function parseRawToolInputObject(rawInput: unknown): Record<string, unknown> | null {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  if (typeof rawInput === "string" && rawInput.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawInput) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fallback plan extractor for ACP agents that do not emit native `plan` / `plan_update` notifications
 * and instead report task checklists via tool calls (`TodoWrite`, `write_todos`, Codex `update_plan`,
 * or Antigravity `update_steps`).
 */
export function extractPlanUpdateFromToolCall(tool: {
  name?: string | null;
  title?: string | null;
  rawInput?: unknown;
}): PlanUpdateEvent | null {
  const input = parseRawToolInputObject(tool.rawInput);
  if (!input) return null;

  const candidates = [tool.name, tool.title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  if (candidates.length === 0) return null;

  const matchesTool = (re: RegExp) => candidates.some((c) => re.test(c));

  // 1. Claude Code / Gemini CLI: TodoWrite / write_todos
  if (
    matchesTool(/(?:^|__|[:/\s])(?:todowrite|todo_write|write_todos)(?:\b|$)/i) &&
    Array.isArray(input.todos)
  ) {
    const entries = normalizePlanEntries(input.todos);
    return { type: "plan_update", entries, source: "tool" };
  }

  // 2. Codex: update_plan
  if (matchesTool(/(?:^|__|[:/\s])update_plan(?:\b|$)/i)) {
    const rawList = Array.isArray(input.plan)
      ? input.plan
      : Array.isArray(input.entries)
        ? input.entries
        : Array.isArray(input.steps)
          ? input.steps
          : null;
    if (rawList) {
      const entries = normalizePlanEntries(rawList);
      return { type: "plan_update", entries, source: "tool" };
    }
  }

  // 3. Antigravity: update_steps
  if (matchesTool(/(?:^|__|[:/\s])update_steps(?:\b|$)/i) && Array.isArray(input.steps)) {
    const entries = normalizePlanEntries(input.steps, { skipSkipped: true });
    return { type: "plan_update", entries, source: "tool" };
  }

  return null;
}

/**
 * Unified ACP-First Provider Adapter (`@agentclientprotocol/sdk@2.15.0`).
 * Drives `agy acp`, `codex-acp`, `claude-agent-acp`, and any standards-compliant ACP server.
 *
 * Features:
 * - Warm process pool keyed by `(providerId, cwd, sandboxKey)` with idle eviction & clean teardown.
 * - Full `systemPrompt` delivery (native `sessionCapabilities.systemPrompt` or first-turn fallback).
 * - Native session resume (`session/resume` / `session/load` / warm in-process reuse).
 * - `model` and `effort` delivery via ACP `session/set_config_option`.
 * - Multimodal `artifacts[]` delivery (`image` / `resource_link` ContentBlocks).
 * - Provider-normalized usage extraction (`PromptResponse.usage`, `_meta.usage`, `usage_update`) -> `usage` event.
 * - Live mid-turn `steer(runId, text)` (native `session/steer` or queued prompt follow-up).
 */
const DEFAULT_SETUP_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_SETUP_RPC_COLD_START_RETRIES = 1;
const MAX_SETUP_RPC_COLD_START_RETRIES = 2;
export const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 300_000;
export const DEFAULT_BACKGROUND_TASK_HEARTBEAT_MAX_MS = 30 * 60 * 1_000;
export const DEFAULT_BACKGROUND_TASK_HEARTBEAT_PROBE_MS = 10_000;
export const DEFAULT_INTERRUPT_CANCEL_GRACE_MS = 5_000;
export const DEFAULT_AGY_VERIFICATION_SENTINEL_MAX_RETRIES = 1;
export const DEFAULT_AGY_VERIFICATION_SENTINEL_RETRY_DELAY_MS = 6_000;
const AGY_VERIFICATION_SENTINEL_CONTINUATION_PROMPT =
  "Your previous step ended abruptly due to a transient provider HTTP 403 (Verification Required) response. Continue from where you left off without repeating already-completed mutating tool calls.";
export const DEFAULT_EMPTY_REPLY_MAX_RETRIES = 1;
const EMPTY_REPLY_CONTINUATION_PROMPT =
  "Your previous response finished without any visible answer text (only whitespace or internal reasoning). Without re-running already-completed tools, write out your complete user-facing response now.";

function isUserDecisionToolName(
  name: string | null | undefined,
  title: string | null | undefined,
): boolean {
  const combined = `${name ?? ""} ${title ?? ""}`.toLowerCase();
  return /\b(?:nous_ask_decision|ask_question|ask_user_question|request_user_decision|nous_request_decision)\b/.test(
    combined,
  );
}

function isAcpCancelledPromptError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; name?: unknown; message?: unknown };
  if (rec.code === -32800 || rec.name === "AbortError") return true;
  const msg = typeof rec.message === "string" ? rec.message : "";
  return /\b(?:cancel(?:led|ed)?|aborted)\b/i.test(msg);
}
const TASK_LOG_FILENAME_RE = /^task-[^/\\]+\.log$/i;
const TASK_LOG_CLOCK_TOLERANCE_MS = 2_000;
const MAX_TASK_LOG_FILES_SCANNED = 256;

interface TaskLogSignature {
  size: number;
  mtimeMs: number;
}

function parseTaskLogSortKey(filename: string): number {
  const m = /^task-(\d+)\.log$/i.exec(filename);
  if (m?.[1]) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n)) return n;
  }
  return -1;
}

function scanActiveAgyTaskLogs(
  tasksDir: string,
  minMtimeMs: number,
): Map<string, TaskLogSignature> | null {
  let entries: string[];
  try {
    entries = readdirSync(tasksDir);
  } catch {
    return null;
  }

  const matching = entries.filter((name) => TASK_LOG_FILENAME_RE.test(name));
  if (matching.length === 0) {
    return new Map();
  }

  if (matching.length > MAX_TASK_LOG_FILES_SCANNED) {
    matching.sort((a, b) => {
      const na = parseTaskLogSortKey(a);
      const nb = parseTaskLogSortKey(b);
      if (na !== nb) return nb - na;
      return b.localeCompare(a);
    });
  }

  const limit = Math.min(matching.length, MAX_TASK_LOG_FILES_SCANNED);
  const active = new Map<string, TaskLogSignature>();
  for (let i = 0; i < limit; i++) {
    const filename = matching[i]!;
    try {
      const st = statSync(join(tasksDir, filename));
      if (!st.isFile()) continue;
      if (st.mtimeMs < minMtimeMs) continue;
      active.set(filename, { size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore vanished or inaccessible task log files
    }
  }
  return active;
}

function collectOpenBlockingBackgroundCommands(
  turnCtx: ActiveTurnContext,
): BlockingBackgroundCommandInfo[] {
  const openBgCommands: BlockingBackgroundCommandInfo[] = [];
  for (const [callId, startedAt] of turnCtx.toolStartTimes.entries()) {
    if (turnCtx.closedToolCallIds.has(callId)) continue;
    if (turnCtx.openClientScheduleTimers.has(callId)) continue;
    const meta = turnCtx.toolNamesByCallId.get(callId);
    if (!meta) continue;
    const detectedBg = detectBlockingBackgroundCommandToolCall({
      name: meta.name,
      title: meta.title,
      toolCategory: meta.toolCategory,
      rawInput: meta.rawInput,
    });
    if (detectedBg) {
      openBgCommands.push({
        callId,
        ...detectedBg,
        startedAt,
      });
    }
  }
  return openBgCommands;
}

export class AcpSetupTimeoutError extends Error {
  public readonly isSetupTimeout = true;
  public readonly operation: string;
  public readonly timeoutMs: number;
  public readonly elapsedMs: number;
  public readonly providerId: string;
  constructor(
    message: string,
    meta?: { operation?: string; timeoutMs?: number; elapsedMs?: number; providerId?: string },
  ) {
    super(message);
    this.name = "AcpSetupTimeoutError";
    this.operation = meta?.operation ?? "setup";
    this.timeoutMs = meta?.timeoutMs ?? 0;
    this.elapsedMs = meta?.elapsedMs ?? this.timeoutMs;
    this.providerId = meta?.providerId ?? "";
  }
}

export class AcpProviderAdapter {
  private readonly initTimeoutMs: number;
  private readonly setupRpcTimeoutMs: number;
  private readonly setupRpcColdStartRetries: number;
  private readonly turnInactivityTimeoutMs: number;
  private readonly backgroundTaskHeartbeatMaxMs: number;
  private readonly backgroundTaskHeartbeatProbeMs: number;
  private readonly interruptCancelGraceMs: number;
  private readonly agyVerificationSentinelMaxRetries: number;
  private readonly agyVerificationSentinelRetryDelayMs: number;
  private readonly emptyReplyMaxRetries: number;
  private readonly idleTimeoutMs: number;
  private readonly maxWarmProcesses: number;
  private readonly warmPool?: AcpWarmPool;
  private readonly pool = new Map<string, WarmProcessEntry>();
  private readonly drainingEntries = new Set<WarmProcessEntry>();
  private readonly pendingSpawns = new Map<
    string,
    {
      promise: Promise<WarmProcessEntry>;
      abortController: AbortController;
      waiters: Set<symbol>;
    }
  >();
  private readonly activeRuns = new Map<
    string,
    { entry: WarmProcessEntry; sessionId: string; turn: ActiveTurnContext }
  >();
  private readonly activeProbes = new Set<AbortController>();
  private readonly discoveredModelEfforts = new Map<
    string,
    { supportedEfforts: EffortLevel[]; supportsEffort: boolean }
  >();
  private nativeMetaListener?: (info: {
    provider: string;
    nativeSessionRef: string;
    snapshot: ProviderNativeCapabilitiesSnapshot;
  }) => void;
  private latestProviderSnapshot: ProviderNativeCapabilitiesSnapshot | null = null;

  constructor(
    private readonly config: AcpServerLaunchConfig,
    opts?: AcpAdapterOptions,
  ) {
    this.warmPool = opts?.warmPool ?? config.warmPool;
    this.initTimeoutMs = config.initializeTimeoutMs ?? 35_000;
    this.setupRpcTimeoutMs = config.setupRpcTimeoutMs ?? DEFAULT_SETUP_RPC_TIMEOUT_MS;
    const rawColdStartRetries = config.setupRpcColdStartRetries;
    this.setupRpcColdStartRetries =
      typeof rawColdStartRetries === "number" && Number.isFinite(rawColdStartRetries)
        ? Math.max(0, Math.min(MAX_SETUP_RPC_COLD_START_RETRIES, Math.trunc(rawColdStartRetries)))
        : DEFAULT_SETUP_RPC_COLD_START_RETRIES;
    this.turnInactivityTimeoutMs =
      config.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS;
    const rawHeartbeatMaxMs = config.backgroundTaskHeartbeatMaxMs;
    this.backgroundTaskHeartbeatMaxMs =
      rawHeartbeatMaxMs === undefined
        ? DEFAULT_BACKGROUND_TASK_HEARTBEAT_MAX_MS
        : typeof rawHeartbeatMaxMs === "number" && Number.isFinite(rawHeartbeatMaxMs) && rawHeartbeatMaxMs > 0
          ? Math.trunc(rawHeartbeatMaxMs)
          : 0;
    const rawHeartbeatProbeMs = config.backgroundTaskHeartbeatProbeMs;
    this.backgroundTaskHeartbeatProbeMs =
      typeof rawHeartbeatProbeMs === "number" && Number.isFinite(rawHeartbeatProbeMs) && rawHeartbeatProbeMs > 0
        ? Math.max(10, Math.trunc(rawHeartbeatProbeMs))
        : DEFAULT_BACKGROUND_TASK_HEARTBEAT_PROBE_MS;
    const rawInterruptGraceMs = config.interruptCancelGraceMs;
    this.interruptCancelGraceMs =
      typeof rawInterruptGraceMs === "number" && Number.isFinite(rawInterruptGraceMs) && rawInterruptGraceMs > 0
        ? Math.max(50, Math.trunc(rawInterruptGraceMs))
        : DEFAULT_INTERRUPT_CANCEL_GRACE_MS;
    const rawSentinelMaxRetries =
      opts?.agyVerificationSentinelMaxRetries ?? config.agyVerificationSentinelMaxRetries;
    this.agyVerificationSentinelMaxRetries =
      typeof rawSentinelMaxRetries === "number" && Number.isFinite(rawSentinelMaxRetries)
        ? Math.max(0, Math.trunc(rawSentinelMaxRetries))
        : DEFAULT_AGY_VERIFICATION_SENTINEL_MAX_RETRIES;
    const rawSentinelRetryDelayMs =
      opts?.agyVerificationSentinelRetryDelayMs ?? config.agyVerificationSentinelRetryDelayMs;
    this.agyVerificationSentinelRetryDelayMs =
      typeof rawSentinelRetryDelayMs === "number" && Number.isFinite(rawSentinelRetryDelayMs)
        ? Math.max(0, Math.trunc(rawSentinelRetryDelayMs))
        : DEFAULT_AGY_VERIFICATION_SENTINEL_RETRY_DELAY_MS;
    const rawEmptyReplyMaxRetries =
      opts?.emptyReplyMaxRetries ?? config.emptyReplyMaxRetries;
    this.emptyReplyMaxRetries =
      typeof rawEmptyReplyMaxRetries === "number" && Number.isFinite(rawEmptyReplyMaxRetries)
        ? Math.max(0, Math.trunc(rawEmptyReplyMaxRetries))
        : DEFAULT_EMPTY_REPLY_MAX_RETRIES;
    this.idleTimeoutMs = config.idleTimeoutMs ?? 300_000;
    this.maxWarmProcesses = config.maxWarmProcesses ?? 8;
  }

  public get id(): string {
    return this.config.id;
  }

  public get acpPermissionPolicy(): AcpPermissionPolicy | undefined {
    return this.config.acpPermissionPolicy;
  }

  public get sandboxAllowWriteDirs(): string[] {
    return [...(this.config.sandboxAllowWriteDirs ?? [])];
  }

  public get sandboxAllowReadDirs(): string[] {
    return [...(this.config.sandboxAllowReadDirs ?? [])];
  }

  public get sandboxAllowLocalBinding(): boolean | undefined {
    return this.config.sandboxAllowLocalBinding;
  }

  public get sandboxAllowAllUnixSockets(): boolean | undefined {
    return this.config.sandboxAllowAllUnixSockets;
  }

  public get sandboxAllowMachLookup(): string[] {
    return [...(this.config.sandboxAllowMachLookup ?? [])];
  }

  public get launchArgs(): string[] {
    return [...(this.config.args ?? [])];
  }

  public get extraEnv(): Record<string, string> {
    return { ...(this.config.extraEnv ?? {}) };
  }

  public get warmProcessCount(): number {
    return this.pool.size;
  }

  /**
   * Computes the deterministic `AcpWarmPoolKey` for this adapter and execution context.
   */
  public buildWarmPoolKey(opts: {
    cwd?: string;
    neutralCwd?: boolean;
    sandbox?: SandboxSpec | null;
    permissionLevel?: PermissionLevel;
    permissionMode?: SessionPermissionMode;
    acpPermissionPolicy?: AcpPermissionPolicy;
    additionalReadDirs?: readonly string[];
  }): AcpWarmPoolKey {
    const effectiveAcpPolicy: AcpPermissionPolicy | undefined =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy;
    const effectiveMode = resolveEffectiveModeForSpawn(
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.permissionMode,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.additionalReadDirs,
      { ignoreMissingReadDirs: true, permissionMode: effectiveMode },
    );
    const spawnExtraEnv = resolveEffectiveSpawnEnv(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      { permissionMode: effectiveMode, useSandbox: Boolean(opts.sandbox) },
    );
    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...spawnExtraEnv },
    });
    const effectiveSandbox = enrichSandboxSpecForCwd(
      opts.sandbox,
      opts.cwd,
      this.config.sandboxAllowReadDirs,
      cleanEnv,
    );
    const envFingerprint = computeEnvFingerprint({
      command: this.config.command,
      args: spawnArgs,
      env: cleanEnv,
      sandbox: effectiveSandbox,
      permissionLevel: opts.permissionLevel,
      permissionMode: effectiveMode,
      acpPermissionPolicy: effectiveAcpPolicy,
    });
    const cwdHashOrNeutral = opts.neutralCwd
      ? NEUTRAL_WARM_POOL_CWD_KEY
      : computeCwdHashOrNeutral(opts.cwd);
    return {
      providerId: this.config.id,
      cwdHashOrNeutral,
      envFingerprint,
    };
  }

  /**
   * Pre-warms an already-`initialize`d ACP handle in the configured `warmPool` without blocking callers.
   * Returns `false` if no `warmPool` is configured or the pool is disabled.
   */
  public prewarm(opts: {
    cwd: string;
    neutralCwd?: boolean;
    sandbox?: SandboxSpec | null;
    permissionLevel?: PermissionLevel;
    permissionMode?: SessionPermissionMode;
    acpPermissionPolicy?: AcpPermissionPolicy;
    additionalReadDirs?: readonly string[];
    allowAdditional?: boolean;
    signal?: AbortSignal;
  }): Promise<boolean> {
    if (!this.warmPool?.isEnabled) {
      return Promise.resolve(false);
    }
    const effectiveAcpPolicy: AcpPermissionPolicy | undefined =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy;
    const effectiveMode = resolveEffectiveModeForSpawn(
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.permissionMode,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.additionalReadDirs,
      { ignoreMissingReadDirs: true, permissionMode: effectiveMode },
    );
    const spawnExtraEnv = resolveEffectiveSpawnEnv(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      { permissionMode: effectiveMode, useSandbox: Boolean(opts.sandbox) },
    );
    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...spawnExtraEnv },
    });
    const effectiveSandbox = enrichSandboxSpecForCwd(
      opts.sandbox,
      opts.cwd,
      this.config.sandboxAllowReadDirs,
      cleanEnv,
    );
    const key = this.buildWarmPoolKey({ ...opts, permissionMode: effectiveMode });
    return this.warmPool.prewarm(
      key,
      {
        providerId: this.config.id,
        command: this.config.command,
        args: spawnArgs,
        cwd: opts.cwd,
        allowlistEnvKeys: this.config.allowlistEnvKeys,
        extraEnv: spawnExtraEnv,
        sandbox: effectiveSandbox,
        initializeTimeoutMs: this.initTimeoutMs,
      },
      {
        allowAdditional: opts.allowAdditional,
        signal: opts.signal,
      },
    );
  }

  public setNativeMetaListener(
    listener:
      | ((info: {
          provider: string;
          nativeSessionRef: string;
          snapshot: ProviderNativeCapabilitiesSnapshot;
        }) => void)
      | undefined,
  ): void {
    this.nativeMetaListener = listener;
  }

  public getCachedNativeCapabilities(): ProviderNativeCapabilitiesSnapshot | null {
    return this.latestProviderSnapshot ? { ...this.latestProviderSnapshot } : null;
  }

  public getSessionNativeCapabilities(
    nativeSessionRef: string,
  ): ProviderNativeCapabilitiesSnapshot | null {
    const entry = this.findWarmEntryForSession(nativeSessionRef);
    if (!entry) return null;
    return this.buildSessionNativeSnapshot(entry, nativeSessionRef);
  }

  /**
   * Zero-token, non-destructive read-only background probe that runs `initialize` + `session/new`
   * (with `mcpServers: []` and NEVER sends `session/prompt`) in an isolated ephemeral ACP subprocess
   * to capture `availableCommands`, `availableModes`, `currentModeId`, and `extraConfigOptions`.
   *
   * On any error, timeout, auth failure, or abort, returns `null` without poisoning the warm pool
   * or leaking child processes.
   */
  public async probeNativeCapabilities(opts?: {
    cwd?: string;
    waitForCommandsMs?: number;
    maxModelProbes?: number;
    perModelProbeTimeoutMs?: number;
    totalModelProbeBudgetMs?: number;
    signal?: AbortSignal;
  }): Promise<ProviderNativeCapabilitiesSnapshot | null> {
    if (opts?.signal?.aborted) return null;

    const probeCwd = resolve(opts?.cwd ?? process.cwd());
    const waitForCommandsMs = Math.max(
      0,
      Math.min(10_000, Math.trunc(opts?.waitForCommandsMs ?? 1_500)),
    );
    const probeAc = new AbortController();
    this.activeProbes.add(probeAc);

    const onExternalAbort = () => probeAc.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) {
        this.activeProbes.delete(probeAc);
        return null;
      }
      opts.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const spawnArgs = resolveEffectiveSpawnArgs(this.config, "L0", "strict_ask", undefined, {
      ignoreMissingReadDirs: true,
      permissionMode: "read_only",
    });
    const spawnExtraEnv = resolveEffectiveSpawnEnv(this.config, "L0", "strict_ask", {
      permissionMode: "read_only",
    });
    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...spawnExtraEnv },
    });

    let child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
    let conn: acp.ClientConnection | null = null;
    let childClosed: Promise<void> = Promise.resolve();

    try {
      const runnable = resolveRunnableProviderCommand(this.config.command, spawnArgs, {
        cwd: probeCwd,
      });
      child = spawn(runnable.command, runnable.args, {
        cwd: probeCwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      });

      let spawnError: Error | null = null;
      let rejectOnSpawnError: ((err: Error) => void) | undefined;
      const spawnErrorPromise = new Promise<never>((_, reject) => {
        rejectOnSpawnError = reject;
      });
      spawnErrorPromise.catch(() => undefined);

      childClosed = new Promise<void>((resolveClosed) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          resolveClosed();
        } else {
          child.once("close", () => resolveClosed());
        }
      });

      child.on("error", (err) => {
        spawnError = err instanceof Error ? err : new Error(String(err));
        rejectOnSpawnError?.(spawnError);
      });
      child.stdin.on("error", () => undefined);
      child.stdout.on("error", () => undefined);
      child.stderr.on("error", () => undefined);
      child.stderr.resume();

      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );

      let probeSessionId: string | null = null;
      let capturedCommands: ProviderSlashCommand[] = [];
      let capturedConfigOptions: acp.SessionConfigOption[] = [];
      let capturedModes: ProviderMode[] = [];
      let capturedCurrentModeId: string | null = null;
      let capturedGoalState: SessionNativeGoalState | null | undefined;
      let commandsArrived = false;
      let resolveCommandsArrived: (() => void) | undefined;
      const commandsArrivedPromise = new Promise<void>((resolveWait) => {
        resolveCommandsArrived = resolveWait;
      });

      const clientApp = acp
        .client({ name: "nous-node-agent-probe" })
        .onRequest(acp.methods.client.session.requestPermission, async () => ({
          outcome: { outcome: "cancelled" as const },
        }))
        .onNotification(acp.methods.client.session.update, async (ctx) => {
          const { sessionId, update: u } = ctx.params;
          if (probeSessionId && sessionId !== probeSessionId) return;
          const rawUpdate = u as unknown as Record<string, unknown>;
          if (u.sessionUpdate === "available_commands_update") {
            const extracted = extractAvailableCommandsFromAcp(rawUpdate.availableCommands);
            capturedCommands = extracted;
            commandsArrived = true;
            resolveCommandsArrived?.();
            return;
          }
          if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
            capturedConfigOptions = u.configOptions;
            const extractedModes = extractModesFromAcp({ configOptions: u.configOptions });
            if (extractedModes.availableModes.length > 0 && capturedModes.length === 0) {
              capturedModes = extractedModes.availableModes;
            }
            if (extractedModes.currentModeId) {
              capturedCurrentModeId = extractedModes.currentModeId;
            }
            return;
          }
          if (u.sessionUpdate === "current_mode_update") {
            if (typeof rawUpdate.currentModeId === "string" && rawUpdate.currentModeId.trim()) {
              capturedCurrentModeId = rawUpdate.currentModeId.trim();
            }
            return;
          }
          const goalState = extractGoalStateFromUpdate(rawUpdate);
          if (goalState) {
            capturedGoalState = goalState;
          }
        });

      conn = clientApp.connect(stream);

      if (spawnError || probeAc.signal.aborted) {
        return null;
      }

      const initPromise = this.requestWithTimeoutAndAbort(
        conn.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            plan: {},
          },
          clientInfo: { name: "nous-node-agent", version: "0.9.0" },
        }),
        {
          label: "probe/initialize",
          timeoutMs: Math.min(this.initTimeoutMs, 15_000),
          signal: probeAc.signal,
        },
      );
      initPromise.catch(() => undefined);
      const init = await Promise.race([initPromise, spawnErrorPromise]);

      if (probeAc.signal.aborted) return null;

      const caps = init.agentCapabilities as Record<string, unknown> | undefined;
      const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
      const supportsSessionClose = Boolean(sessCaps?.close);

      const newSessionPromise = this.requestWithTimeoutAndAbort(
        conn.agent.request(acp.methods.agent.session.new, {
          cwd: probeCwd,
          mcpServers: [],
        } as acp.NewSessionRequest),
        {
          label: "probe/session/new",
          timeoutMs: Math.min(this.setupRpcTimeoutMs, 15_000),
          signal: probeAc.signal,
        },
      );
      newSessionPromise.catch(() => undefined);
      const created = await Promise.race([newSessionPromise, spawnErrorPromise]);
      probeSessionId = created.sessionId;

      const createdRec = created as unknown as Record<string, unknown>;
      if (Array.isArray(createdRec.configOptions)) {
        capturedConfigOptions = createdRec.configOptions as acp.SessionConfigOption[];
      }
      const extractedFromNew = extractModesFromAcp({
        modes: createdRec.modes,
        configOptions: capturedConfigOptions,
      });
      if (extractedFromNew.availableModes.length > 0) {
        capturedModes = extractedFromNew.availableModes;
      }
      if (extractedFromNew.currentModeId) {
        capturedCurrentModeId = extractedFromNew.currentModeId;
      }
      if (Array.isArray(createdRec.availableCommands) && createdRec.availableCommands.length > 0) {
        capturedCommands = extractAvailableCommandsFromAcp(createdRec.availableCommands);
        commandsArrived = true;
      }

      if (!commandsArrived && waitForCommandsMs > 0 && !probeAc.signal.aborted) {
        let waitTimer: NodeJS.Timeout | undefined;
        let onWaitAbort: (() => void) | undefined;
        try {
          await Promise.race([
            commandsArrivedPromise,
            new Promise<void>((r) => {
              waitTimer = setTimeout(r, waitForCommandsMs);
              waitTimer.unref?.();
            }),
            new Promise<void>((r) => {
              onWaitAbort = () => r();
              probeAc.signal.addEventListener("abort", onWaitAbort, { once: true });
            }),
          ]);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
          if (onWaitAbort) probeAc.signal.removeEventListener("abort", onWaitAbort);
        }
      }

      if (probeAc.signal.aborted) return null;

      const extraConfigOptions = extractExtraConfigOptionsFromAcp(capturedConfigOptions);
      const initialModels = extractAvailableModelsFromAcp(capturedConfigOptions);
      const initialEfforts = extractAvailableEffortsFromAcp(capturedConfigOptions);
      const initialSupportsEffort = extractSupportsEffortFromAcp(capturedConfigOptions);
      const modelOpt = capturedConfigOptions.find(
        (opt) => opt && opt.type === "select" && isModelConfigOption(opt),
      );
      const initialModelId =
        modelOpt && modelOpt.type === "select" && typeof modelOpt.currentValue === "string"
          ? modelOpt.currentValue.trim()
          : "";

      const perModelEfforts = new Map<
        string,
        { supportedEfforts: EffortLevel[]; supportsEffort: boolean }
      >();
      for (const m of initialModels) {
        if (m.supportedEfforts !== undefined) {
          perModelEfforts.set(m.id, {
            supportedEfforts: [...m.supportedEfforts],
            supportsEffort: m.supportsEffort ?? m.supportedEfforts.length > 0,
          });
        }
      }
      if (initialModelId && initialSupportsEffort !== undefined && !perModelEfforts.has(initialModelId)) {
        perModelEfforts.set(initialModelId, {
          supportedEfforts: [...initialEfforts],
          supportsEffort: initialSupportsEffort,
        });
      }

      // Bounded zero-token per-model effort discovery via standard `session/set_config_option(model)`
      const maxModelProbes = Math.max(0, Math.min(24, Math.trunc(opts?.maxModelProbes ?? 12)));
      const perModelProbeTimeoutMs = Math.max(
        200,
        Math.min(10_000, Math.trunc(opts?.perModelProbeTimeoutMs ?? 2_000)),
      );
      const totalModelProbeBudgetMs = Math.max(
        500,
        Math.min(20_000, Math.trunc(opts?.totalModelProbeBudgetMs ?? 6_000)),
      );

      if (
        probeSessionId &&
        !probeAc.signal.aborted &&
        modelOpt &&
        modelOpt.type === "select" &&
        initialModels.length > 1 &&
        maxModelProbes > 0
      ) {
        const probeCandidates = initialModels
          .filter((m) => m.id !== initialModelId && !perModelEfforts.has(m.id))
          .slice(0, maxModelProbes);
        const probeDeadline = Date.now() + totalModelProbeBudgetMs;
        for (const candidate of probeCandidates) {
          if (probeAc.signal.aborted) break;
          const remainingBudget = probeDeadline - Date.now();
          if (remainingBudget <= 50) break;
          try {
            const setRes = await this.requestWithTimeoutAndAbort(
              conn.agent.request(acp.methods.agent.session.setConfigOption, {
                sessionId: probeSessionId,
                configId: String(modelOpt.id),
                value: candidate.id,
              }),
              {
                label: "probe/session/setConfigOption",
                timeoutMs: Math.min(perModelProbeTimeoutMs, remainingBudget),
                signal: probeAc.signal,
              },
            );
            const resRec = setRes as unknown as Record<string, unknown> | null | undefined;
            const nextOpts = Array.isArray(resRec?.configOptions)
              ? (resRec.configOptions as acp.SessionConfigOption[])
              : capturedConfigOptions;
            const mEfforts = extractAvailableEffortsFromAcp(nextOpts);
            const mSupports = extractSupportsEffortFromAcp(nextOpts) ?? (mEfforts.length > 0);
            perModelEfforts.set(candidate.id, {
              supportedEfforts: mEfforts,
              supportsEffort: mSupports,
            });
          } catch {
            // Agent does not support live model switching or timed out; stop gracefully and keep provider-level efforts
            break;
          }
        }
      }

      if (supportsSessionClose && probeSessionId) {
        try {
          await this.requestWithTimeoutAndAbort(
            conn.agent.request(acp.methods.agent.session.close, {
              sessionId: probeSessionId,
            }),
            { label: "probe/session/close", timeoutMs: 2_000, signal: probeAc.signal },
          );
        } catch {
          // Best-effort close; ignore errors
        }
      }

      for (const [modelId, meta] of perModelEfforts.entries()) {
        this.discoveredModelEfforts.set(modelId, meta);
      }

      const availableModels = initialModels.map((m) => {
        const discovered = perModelEfforts.get(m.id);
        if (!discovered) return m;
        return {
          ...m,
          supportedEfforts: [...discovered.supportedEfforts],
          supportsEffort: discovered.supportsEffort,
        };
      });

      const allDiscoveredEfforts: string[] = [...initialEfforts];
      for (const meta of perModelEfforts.values()) {
        allDiscoveredEfforts.push(...meta.supportedEfforts);
      }
      const aggregatedEfforts = normalizeCanonicalEffortList(allDiscoveredEfforts);
      const providerSupportsEffort: boolean | undefined =
        aggregatedEfforts.length > 0
          ? true
          : initialSupportsEffort === false || perModelEfforts.size > 0
            ? false
            : undefined;

      const snapshot = buildNativeCapabilitiesSnapshot({
        provider: this.config.id,
        source: "live",
        availableCommands: capturedCommands,
        availableModes: capturedModes,
        currentModeId: capturedCurrentModeId,
        extraConfigOptions,
        availableModels,
        availableEfforts: aggregatedEfforts,
        ...(providerSupportsEffort !== undefined ? { supportsEffort: providerSupportsEffort } : {}),
        ...(capturedGoalState !== undefined ? { goalState: capturedGoalState } : {}),
      });

      if (
        snapshot.availableCommands.length > 0 ||
        snapshot.availableModes.length > 0 ||
        snapshot.extraConfigOptions.length > 0 ||
        (snapshot.availableModels?.length ?? 0) > 0 ||
        (snapshot.availableEfforts?.length ?? 0) > 0 ||
        snapshot.supportsEffort === false
      ) {
        this.latestProviderSnapshot = snapshot;
      }

      return snapshot;
    } catch {
      return null;
    } finally {
      this.activeProbes.delete(probeAc);
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onExternalAbort);
      }
      try {
        conn?.close();
      } catch {
        // ignore
      }
      if (child) {
        try {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          // ignore
        }
        if (child.pid) {
          await killProcessTree(child.pid, 500).catch(() => undefined);
        }
        await Promise.race([childClosed, new Promise<void>((r) => setTimeout(r, 2_000))]);
      }
    }
  }

  private findWarmEntryForSession(nativeSessionRef: string): WarmProcessEntry | null {
    const trimmed = nativeSessionRef.trim();
    if (!trimmed) return null;
    for (const entry of this.pool.values()) {
      if (entry.alive && entry.knownSessions.has(trimmed)) {
        return entry;
      }
    }
    return null;
  }

  /**
   * Applies a native ACP mode switch on a live warm session (`session/set_mode` with graceful
   * fallback to `session/setConfigOption` when the provider exposes mode via `configOptions`).
   */
  public async setSessionMode(opts: {
    nativeSessionRef: string;
    modeId: string;
    permissionLevel?: PermissionLevel;
    signal?: AbortSignal;
  }): Promise<{
    applied: boolean;
    warm: boolean;
    currentModeId?: string | null;
    snapshot?: ProviderNativeCapabilitiesSnapshot;
    reason?: string;
  }> {
    const entry = this.findWarmEntryForSession(opts.nativeSessionRef);
    if (!entry) {
      return { applied: false, warm: false, reason: "session_not_warm" };
    }
    const modeInfo = entry.sessionModes.get(opts.nativeSessionRef);
    if (
      opts.permissionLevel === "L0" &&
      isWriteCapableModeId(opts.modeId, modeInfo?.availableModes)
    ) {
      return {
        applied: false,
        warm: true,
        currentModeId: modeInfo?.currentModeId ?? null,
        snapshot: this.buildSessionNativeSnapshot(entry, opts.nativeSessionRef),
        reason: "l0_write_mode_forbidden",
      };
    }

    const applied = await this.applyModeOnEntry(
      entry,
      opts.nativeSessionRef,
      opts.modeId,
      opts.signal,
    );
    const snapshot = this.buildSessionNativeSnapshot(entry, opts.nativeSessionRef);
    if (applied) {
      this.emitNativeMetaSnapshot(entry, opts.nativeSessionRef, snapshot);
    }
    return {
      applied,
      warm: true,
      currentModeId: snapshot.currentModeId ?? null,
      snapshot,
      ...(applied ? {} : { reason: "mode_switch_rejected" }),
    };
  }

  /**
   * Applies a provider-specific ACP config option override on a live warm session.
   * Enforces the L0 write-mode guard whenever `configId` is a mode option
   * (`mode`, `permission_mode`, `collaboration_mode`, or `category === "mode"`).
   */
  public async setSessionConfigOption(opts: {
    nativeSessionRef: string;
    configId: string;
    value: string;
    permissionLevel?: PermissionLevel;
    signal?: AbortSignal;
  }): Promise<{
    applied: boolean;
    warm: boolean;
    configId: string;
    value: string;
    snapshot?: ProviderNativeCapabilitiesSnapshot;
    reason?: string;
  }> {
    const entry = this.findWarmEntryForSession(opts.nativeSessionRef);
    if (!entry) {
      return {
        applied: false,
        warm: false,
        configId: opts.configId,
        value: opts.value,
        reason: "session_not_warm",
      };
    }
    const options = entry.sessionConfigOptions.get(opts.nativeSessionRef) ?? [];
    const targetOpt = options.find((o) => String(o.id ?? "") === opts.configId);
    const mappedVal = this.resolveSelectOptionValue(targetOpt, opts.value);

    const effectivePermissionLevel = opts.permissionLevel ?? entry.permissionLevel;
    if (
      effectivePermissionLevel === "L0" &&
      this.isForbiddenL0ModeConfigChange(entry, opts.nativeSessionRef, opts.configId, opts.value, mappedVal, targetOpt)
    ) {
      return {
        applied: false,
        warm: true,
        configId: opts.configId,
        value: opts.value,
        snapshot: this.buildSessionNativeSnapshot(entry, opts.nativeSessionRef),
        reason: "l0_write_mode_forbidden",
      };
    }

    try {
      const resp = await this.requestWithTimeoutAndAbort(
        entry.conn.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: opts.nativeSessionRef,
          configId: opts.configId,
          value: mappedVal,
        }),
        { label: "session/setConfigOption", signal: opts.signal },
      );
      if (resp?.configOptions) {
        this.recordSessionConfigOptions(entry, opts.nativeSessionRef, resp.configOptions);
      } else {
        // Optimistically update recorded extra option currentValue if server returns empty response
        const updated = options.map((o) =>
          String(o.id ?? "") === opts.configId && o.type === "select"
            ? ({ ...o, currentValue: mappedVal } as acp.SessionConfigOption)
            : o,
        );
        if (updated.length > 0) {
          this.recordSessionConfigOptions(entry, opts.nativeSessionRef, updated);
        }
      }
      const prevExtra = entry.appliedExtraConfigOptions.get(opts.nativeSessionRef) ?? {};
      entry.appliedExtraConfigOptions.set(opts.nativeSessionRef, {
        ...prevExtra,
        [opts.configId]: mappedVal,
      });
      const snapshot = this.buildSessionNativeSnapshot(entry, opts.nativeSessionRef);
      this.emitNativeMetaSnapshot(entry, opts.nativeSessionRef, snapshot);
      return {
        applied: true,
        warm: true,
        configId: opts.configId,
        value: mappedVal,
        snapshot,
      };
    } catch {
      return {
        applied: false,
        warm: true,
        configId: opts.configId,
        value: opts.value,
        snapshot: this.buildSessionNativeSnapshot(entry, opts.nativeSessionRef),
        reason: "config_option_rejected",
      };
    }
  }

  /**
   * Sends a mid-flight owner board post to an active ACP Swarm session (e.g. Pi native `/swarm`)
   * using `_session/collab_post` (falling back to `session/collab_post` or `steer()`).
   */
  public async sendCollabPost(
    runId: string,
    params: {
      content: string;
      channel?: string;
      kind?: string;
      mentions?: string[];
    },
  ): Promise<{ accepted: boolean; roomId?: string; seq?: number; mode: "collab_post" | "steer" | "not_running" }> {
    const active = this.activeRuns.get(runId);
    if (!active || !active.entry.alive || active.turn.externalAborted) {
      return { accepted: false, mode: "not_running" };
    }
    const payload = {
      sessionId: active.sessionId,
      content: params.content,
      ...(params.channel ? { channel: params.channel } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.mentions && params.mentions.length > 0 ? { mentions: params.mentions } : {}),
    };
    try {
      const resp = (await active.entry.conn.agent.request(
        "_session/collab_post",
        payload,
      )) as Record<string, unknown> | null | undefined;
      if (resp && typeof resp === "object" && resp.accepted === true) {
        return {
          accepted: true,
          mode: "collab_post",
          ...(typeof resp.roomId === "string" ? { roomId: resp.roomId } : {}),
          ...(typeof resp.seq === "number" ? { seq: resp.seq } : {}),
        };
      }
    } catch {
      // Fallback to native steer
    }
    const steerRes = await this.steer(runId, params.content);
    return {
      accepted: steerRes.delivered,
      mode: steerRes.delivered ? "steer" : "not_running",
    };
  }

  /**
   * Steers an in-flight ACP turn identified by `runId`.
   * - Agents advertising `_meta.steering.supported` (ACP PR #1261) receive a `_session/steering`
   *   JSON-RPC Request and must confirm acceptance; rejections or errors surface `delivered: false`
   *   without falsely emitting `steer_consumed`.
   * - Agents advertising `sessionCapabilities.steer` receive a `session/steer` Notification.
   * - Agents without native steering either:
   *   - queue an immediate same-turn follow-up prompt (`prompt_followup`) when `strategy` is `"auto"` or `"followup"`, OR
   *   - perform **Cancel-and-Redirect** (`cancel_redirect`) when `strategy === "interrupt"` (cancelling only the
   *     in-flight `session/prompt` via ACP `session/cancel` without tearing down the warm process or clearing
   *     `nativeSessionRef`, then immediately dispatching the steering prompt inside the same `runTurn()` loop).
   */
  public async steer(
    runId: string,
    text: string,
    opts?: { steerId?: string; strategy?: SteerStrategy },
  ): Promise<AcpSteerResult> {
    const active = this.activeRuns.get(runId);
    if (!active || !active.entry.alive || active.turn.externalAborted) {
      return { delivered: false, mode: "not_running" };
    }
    if (opts?.steerId && active.turn.consumedSteerIds.has(opts.steerId)) {
      return { delivered: false, mode: "not_running" };
    }
    const strategy: SteerStrategy = opts?.strategy ?? "auto";
    const steerParams = {
      sessionId: active.sessionId,
      prompt: [{ type: "text", text }],
      text,
    };
    if (strategy !== "followup" && active.entry.supportsMetaSteeringRequest) {
      try {
        const resp = (await active.entry.conn.agent.request(
          "_session/steering",
          steerParams,
        )) as Record<string, unknown> | null | undefined;
        if (
          resp &&
          typeof resp === "object" &&
          (resp.accepted === false || resp.delivered === false || resp.ok === false)
        ) {
          return { delivered: false, mode: "native_steer" };
        }
        if (opts?.steerId) active.turn.consumedSteerIds.add(opts.steerId);
        active.turn.onEvent({
          type: "steer_consumed",
          ...(opts?.steerId ? { steerId: opts.steerId } : {}),
          mode: "native_steer",
          consumedAt: Date.now(),
        });
        return { delivered: true, mode: "native_steer" };
      } catch (err) {
        const errCode = (err as { code?: unknown } | undefined)?.code;
        if (errCode === -32601 && active.entry.supportsSessionSteerNotification) {
          try {
            await active.entry.conn.agent.notify("session/steer", steerParams);
            if (opts?.steerId) active.turn.consumedSteerIds.add(opts.steerId);
            active.turn.onEvent({
              type: "steer_consumed",
              ...(opts?.steerId ? { steerId: opts.steerId } : {}),
              mode: "native_steer",
              consumedAt: Date.now(),
            });
            return { delivered: true, mode: "native_steer" };
          } catch {
            return { delivered: false, mode: "native_steer" };
          }
        }
        return { delivered: false, mode: "native_steer" };
      }
    }
    if (strategy !== "followup" && active.entry.supportsSessionSteerNotification) {
      try {
        await active.entry.conn.agent.notify("session/steer", steerParams);
        if (opts?.steerId) active.turn.consumedSteerIds.add(opts.steerId);
        active.turn.onEvent({
          type: "steer_consumed",
          ...(opts?.steerId ? { steerId: opts.steerId } : {}),
          mode: "native_steer",
          consumedAt: Date.now(),
        });
        return { delivered: true, mode: "native_steer" };
      } catch {
        return { delivered: false, mode: "native_steer" };
      }
    }

    const existingIdx = opts?.steerId
      ? active.turn.queuedSteers.findIndex((q) => q.steerId === opts.steerId)
      : -1;

    if (strategy === "interrupt") {
      let item: { steerId?: string; text: string; mode: "cancel_redirect" };
      if (existingIdx >= 0) {
        const [existing] = active.turn.queuedSteers.splice(existingIdx, 1);
        item = {
          ...(existing!.steerId ? { steerId: existing!.steerId } : {}),
          text: text || existing!.text,
          mode: "cancel_redirect",
        };
      } else {
        item = {
          ...(opts?.steerId ? { steerId: opts.steerId } : {}),
          text,
          mode: "cancel_redirect",
        };
      }
      // Place interrupt steers ahead of deferred `prompt_followup` steers while preserving FIFO order among interrupts
      let insertAt = 0;
      while (
        insertAt < active.turn.queuedSteers.length &&
        active.turn.queuedSteers[insertAt]!.mode === "cancel_redirect"
      ) {
        insertAt += 1;
      }
      active.turn.queuedSteers.splice(insertAt, 0, item);
      active.turn.triggerInterruptCancel?.();
      return { delivered: true, mode: "cancel_redirect" };
    }

    if (existingIdx >= 0) {
      active.turn.queuedSteers[existingIdx] = {
        ...active.turn.queuedSteers[existingIdx]!,
        text: text || active.turn.queuedSteers[existingIdx]!.text,
      };
    } else {
      active.turn.queuedSteers.push({
        ...(opts?.steerId ? { steerId: opts.steerId } : {}),
        text,
        mode: "prompt_followup",
      });
    }
    return { delivered: true, mode: "prompt_followup" };
  }

  /**
   * Forks an existing native ACP session via `session/fork` when supported and forking at the
   * latest turn, otherwise gracefully returns `{ strategy: "continuity_brief", nativeSessionRef: null }`
   * so CoreOrchestrator seeds the forked session from deterministic turns `1..atTurn`.
   */
  public async forkSession(opts: AcpForkSessionOptions): Promise<AcpForkSessionResult> {
    const precheck = canUseNativeAcpFork({
      supportsNativeFork: true,
      nativeSessionRef: opts.nativeSessionRef,
      atTurn: opts.atTurn,
      currentTurn: opts.currentTurn,
    });
    if (!precheck.allowed) {
      return {
        strategy: "continuity_brief",
        nativeSessionRef: null,
        ...(precheck.reason ? { reason: precheck.reason } : {}),
      };
    }

    const effectiveAcpPolicy: AcpPermissionPolicy | undefined =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy;
    const effectivePermissionMode = resolveEffectiveModeForSpawn(
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.permissionMode,
    );
    const effectiveAdditionalReadDirs = isAgyAcpConfig(this.config)
      ? normalizeAdditionalReadDirsForSpawn(
          [...(this.config.additionalReadDirs ?? []), ...(opts.additionalReadDirs ?? [])],
          { ignoreMissing: true },
        )
      : [];
    const poolKey = computePoolKey(
      this.config.id,
      opts.cwd,
      opts.sandbox,
      opts.permissionLevel,
      effectiveAcpPolicy,
      effectiveAdditionalReadDirs,
      effectivePermissionMode,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.additionalReadDirs,
      { ignoreMissingReadDirs: true, permissionMode: effectivePermissionMode },
    );

    let entry: WarmProcessEntry;
    try {
      entry = await this.acquireWarmProcess(
        poolKey,
        {
          cwd: opts.cwd,
          prompt: "",
          sandbox: opts.sandbox,
          permissionLevel: opts.permissionLevel,
          permissionMode: effectivePermissionMode,
          acpPermissionPolicy: effectiveAcpPolicy,
          onEvent: () => undefined,
          signal: opts.signal,
        },
        spawnArgs,
      );
    } catch (err) {
      return {
        strategy: "continuity_brief",
        nativeSessionRef: null,
        reason: err instanceof Error ? `provider_unavailable: ${err.message}` : "provider_unavailable",
      };
    }

    entry.inFlightCount++;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    try {
      const capCheck = canUseNativeAcpFork({
        supportsNativeFork:
          entry.supportsSessionForkMethod || Boolean(entry.capabilities.supportsNativeFork),
        nativeSessionRef: opts.nativeSessionRef,
        atTurn: opts.atTurn,
        currentTurn: opts.currentTurn,
      });
      if (!capCheck.allowed) {
        return {
          strategy: "continuity_brief",
          nativeSessionRef: null,
          ...(capCheck.reason ? { reason: capCheck.reason } : {}),
        };
      }

      const targetCwd = resolve(opts.targetCwd ?? opts.cwd);
      const mcpServers = toAcpMcpServers(opts.mcpServers);
      const res = await executeAcpNativeFork({
        conn: entry.conn,
        nativeSessionRef: opts.nativeSessionRef!.trim(),
        targetCwd,
        mcpServers,
        systemPrompt: opts.systemPrompt,
        supportsNativeSystemPrompt: entry.supportsNativeSystemPrompt,
        supportsAgyMetaSystemPrompt: entry.supportsAgyMetaSystemPrompt,
        signal: opts.signal,
      });

      if (res.strategy === "native_acp" && res.nativeSessionRef) {
        const isNeutralWarmHandle = Boolean(
          entry.warmHandle && entry.warmHandle.key.cwdHashOrNeutral === NEUTRAL_WARM_POOL_CWD_KEY,
        );
        if (targetCwd === resolve(opts.cwd) || targetCwd === resolve(entry.cwd) || isNeutralWarmHandle) {
          entry.knownSessions.add(res.nativeSessionRef);
        }
        const forkHubMcpUrl = (opts.mcpServers ?? []).find(
          (srv): srv is Extract<McpServerConfig, { type: "http" }> =>
            srv.type === "http" && isNousHubMcpServerName(srv.name),
        )?.url;
        if (forkHubMcpUrl) {
          entry.sessionHubMcpUrls.set(res.nativeSessionRef, forkHubMcpUrl);
        }
        if (res.configOptions) {
          this.recordSessionConfigOptions(entry, res.nativeSessionRef, res.configOptions);
        }
        if (
          (entry.supportsNativeSystemPrompt || entry.supportsAgyMetaSystemPrompt) &&
          opts.systemPrompt?.trim()
        ) {
          entry.systemPromptAppliedSessions.add(res.nativeSessionRef);
        }
      }

      return {
        strategy: res.strategy,
        nativeSessionRef: res.nativeSessionRef,
        ...(res.reason ? { reason: res.reason } : {}),
      };
    } finally {
      entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
      entry.lastUsedAt = Date.now();
      const processDead =
        !entry.alive ||
        entry.conn.signal.aborted ||
        entry.child.exitCode !== null ||
        entry.child.signalCode !== null;
      if (processDead) {
        await this.evictProcess(poolKey, entry);
      } else if (entry.inFlightCount === 0) {
        entry.idleTimer = setTimeout(() => {
          if (entry.inFlightCount === 0) {
            void this.evictProcess(poolKey, entry);
          }
        }, this.idleTimeoutMs);
        entry.idleTimer.unref?.();
      }
    }
  }

  /**
   * Shuts down all warm pooled and draining ACP processes cleanly and waits for child exit handles
   * (prevents Windows `EBUSY` directory locks on teardown).
   */
  public async dispose(): Promise<void> {
    for (const probeAc of this.activeProbes) {
      probeAc.abort();
    }
    this.activeProbes.clear();
    for (const pending of this.pendingSpawns.values()) {
      pending.waiters.clear();
      pending.abortController.abort();
    }
    const entries = [...this.pool.entries()];
    const draining = [...this.drainingEntries];
    this.pool.clear();
    this.drainingEntries.clear();
    this.activeRuns.clear();
    await Promise.allSettled([
      ...entries.map(([key, entry]) => this.evictProcess(key, entry)),
      ...draining.map((entry) => this.evictProcess(entry.key, entry)),
    ]);
  }

  /**
   * Evict all idle warm ACP processes owned by this adapter (both its local pool and the shared
   * `AcpWarmPool` for `this.config.id`). Used before and after `node.cli_update` so Windows avoids
   * `EBUSY` binary file locks and upgraded CLI binaries take effect immediately.
   */
  public async evictIdleWorkers(): Promise<void> {
    const idleEntries: Array<[string, WarmProcessEntry]> = [];
    for (const [key, entry] of this.pool.entries()) {
      if (entry.inFlightCount > 0) continue;
      idleEntries.push([key, entry]);
    }
    await Promise.allSettled([
      ...idleEntries.map(([key, entry]) => this.evictProcess(key, entry)),
      ...(this.warmPool ? [this.warmPool.evictForProvider(this.config.id)] : []),
    ]);
  }

  /**
   * Evict idle warm ACP processes whose cwd lies within `targetPath` (critical on Windows
   * so `git worktree remove` does not fail with EBUSY due to an open cwd handle).
   */
  public async evictIdleWorkersForPath(targetPath: string): Promise<void> {
    const normTarget = resolve(targetPath);
    const matching: Array<[string, WarmProcessEntry]> = [];
    for (const [key, entry] of this.pool.entries()) {
      if (entry.inFlightCount > 0) continue;
      const rel = relative(normTarget, entry.cwd);
      const isInside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      if (isInside) {
        matching.push([key, entry]);
      }
    }
    await Promise.allSettled([
      ...matching.map(([key, entry]) => this.evictProcess(key, entry)),
      ...(this.warmPool ? [this.warmPool.evictForPath(targetPath)] : []),
    ]);
  }

  public async runTurn(opts: AcpRunTurnOptions): Promise<AcpTurnResult> {
    const emitCancelledDone = (finalText = "", ref?: string): void => {
      const normalizedFinal = finalText.trim().length === 0 ? "" : finalText;
      opts.onEvent({
        type: "done",
        finalText: normalizedFinal,
        stopReason: "cancelled",
        ...(ref && ref.trim().length > 0 ? { nativeSessionRef: ref } : {}),
      });
    };

    if (opts.signal?.aborted) {
      emitCancelledDone("", opts.nativeSessionRef);
      return {
        stopReason: "cancelled",
        finalText: "",
        sessionId: opts.nativeSessionRef ?? "",
        capabilities: { ...DEFAULT_CAPABILITIES },
        resumed: false,
      };
    }

    const effectiveAcpPolicy: AcpPermissionPolicy | undefined =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy;
    const effectivePermissionMode = resolveEffectiveModeForSpawn(
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.permissionMode,
    );
    const effectiveAdditionalReadDirs = isAgyAcpConfig(this.config)
      ? normalizeAdditionalReadDirsForSpawn(
          [...(this.config.additionalReadDirs ?? []), ...(opts.additionalReadDirs ?? [])],
          { ignoreMissing: true },
        )
      : [];
    const poolKey = computePoolKey(
      this.config.id,
      opts.cwd,
      opts.sandbox,
      opts.permissionLevel,
      effectiveAcpPolicy,
      effectiveAdditionalReadDirs,
      effectivePermissionMode,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
      opts.additionalReadDirs,
      { ignoreMissingReadDirs: true, permissionMode: effectivePermissionMode },
    );
    const runId = opts.runId ?? `run_${randomUUID().slice(0, 12)}`;
    const mcpServers = toAcpMcpServers(opts.mcpServers);
    const maxSetupRetries = this.setupRpcColdStartRetries;

    let entry: WarmProcessEntry | null = null;
    let sessionId = "";
    let resumed = false;
    let turnFailedTransport = false;

    const armIdleTimerIfUnused = (target: WarmProcessEntry) => {
      if (target.inFlightCount === 0 && !target.idleTimer && target.alive && !target.draining) {
        target.idleTimer = setTimeout(() => {
          if (target.inFlightCount === 0) {
            void this.evictProcess(poolKey, target);
          }
        }, this.idleTimeoutMs);
        target.idleTimer.unref?.();
      }
    };

    try {
      // Phase 1: Acquire worker and complete setup RPCs (`resolveOrCreateSession`, MCP readiness,
      // `applySessionConfigOptions`) with bounded cold-start retries on `AcpSetupTimeoutError`
      // strictly before any prompt or tool call is sent (`mutatingToolCalls === 0`).
      for (let attempt = 0; ; attempt++) {
        if (opts.signal?.aborted) {
          emitCancelledDone("", opts.nativeSessionRef);
          return {
            stopReason: "cancelled",
            finalText: "",
            sessionId: opts.nativeSessionRef ?? "",
            capabilities: { ...DEFAULT_CAPABILITIES },
            resumed: false,
          };
        }

        let acquired: WarmProcessEntry;
        try {
          acquired = await this.acquireWarmProcess(poolKey, opts, spawnArgs, {
            skipWarmPool: attempt > 0,
          });
        } catch (err) {
          if (err instanceof AcpTurnError) throw err;
          const classified = classifyProviderError(err, {
            aborted: opts.signal?.aborted,
            provider: this.config.id,
          });
          throw new AcpTurnError(err, classified, 0);
        }

        if (opts.signal?.aborted) {
          armIdleTimerIfUnused(acquired);
          emitCancelledDone("", opts.nativeSessionRef);
          return {
            stopReason: "cancelled",
            finalText: "",
            sessionId: opts.nativeSessionRef ?? "",
            capabilities: acquired.capabilities,
            pid: acquired.pid,
            resumed: false,
          };
        }

        acquired.inFlightCount++;
        acquired.lastUsedAt = Date.now();
        if (acquired.idleTimer) {
          clearTimeout(acquired.idleTimer);
          acquired.idleTimer = null;
        }
        entry = acquired;
        sessionId = "";
        resumed = false;

        try {
          const mcpAttachStartedAt = Date.now();
          const resolved = await this.resolveOrCreateSession(entry, opts, mcpServers);
          sessionId = resolved.sessionId;
          resumed = resolved.resumed;

          if (opts.signal?.aborted) {
            emitCancelledDone("", sessionId);
            return {
              stopReason: "cancelled",
              finalText: "",
              sessionId,
              capabilities: entry.capabilities,
              pid: entry.pid,
              resumed,
            };
          }

          // Wait briefly for async HTTP MCP tools/list readiness whenever MCP servers were newly attached
          // in this ACP process (`session/new`, `session/resume`, or `session/load`, skipping warm hits).
          if (
            resolved.attachedMcpInThisProcess &&
            entry.capabilities.supportsMcpOverAcp &&
            opts.mcpServers?.length
          ) {
            await waitForHubMcpToolsReady(opts.mcpServers, {
              signal: opts.signal,
              sinceMs: mcpAttachStartedAt,
            });
          }

          if (opts.signal?.aborted) {
            emitCancelledDone("", sessionId);
            return {
              stopReason: "cancelled",
              finalText: "",
              sessionId,
              capabilities: entry.capabilities,
              pid: entry.pid,
              resumed,
            };
          }

          // Apply model, effort, permission mode (FIRST), then orthogonal modeId & extraConfigOptions.
          await this.applySessionConfigOptions(
            entry,
            sessionId,
            {
              model: opts.model,
              effort: opts.effort,
              modeId: opts.modeId,
              extraConfigOptions: opts.extraConfigOptions,
              permissionLevel: opts.permissionLevel,
              permissionMode: effectivePermissionMode,
              acpPermissionPolicy: effectiveAcpPolicy,
            },
            opts.signal,
          );

          if (opts.signal?.aborted) {
            emitCancelledDone("", sessionId);
            return {
              stopReason: "cancelled",
              finalText: "",
              sessionId,
              capabilities: entry.capabilities,
              pid: entry.pid,
              resumed,
            };
          }

          break;
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError && opts.signal?.aborted) {
            turnFailedTransport = true;
            emitCancelledDone("", sessionId || opts.nativeSessionRef);
            return {
              stopReason: "cancelled",
              finalText: "",
              sessionId,
              capabilities: entry.capabilities,
              pid: entry.pid,
              resumed: false,
            };
          }
          const canRetryColdStartSetup =
            err instanceof AcpSetupTimeoutError &&
            !opts.signal?.aborted &&
            attempt < maxSetupRetries;
          if (!canRetryColdStartSetup) {
            throw err;
          }

          // Safely release the timed-out worker before acquiring a fresh one (never evicting while
          // concurrent sibling turns are still in flight on it). Clearing `entry` guarantees the
          // outer `finally` never double-releases this worker.
          const timedOutEntry = entry;
          entry = null;
          await this.releaseTimedOutSetupEntry(poolKey, timedOutEntry);

          if (opts.signal?.aborted) {
            emitCancelledDone("", opts.nativeSessionRef);
            return {
              stopReason: "cancelled",
              finalText: "",
              sessionId: opts.nativeSessionRef ?? "",
              capabilities: timedOutEntry.capabilities,
              resumed: false,
            };
          }
        }
      }

      const activeEntry = entry!;

      // Prepare prompt text blocks with Two-Block Slash Protection Invariant:
      // - When `opts.prompt.trimStart().startsWith("/")`, block 0 is ALWAYS strictly `opts.prompt.trimStart()`
      //   so ACP servers' native slash command detection triggers, and any required system/context/ephemeral
      //   blocks are placed in block 1.
      // - For normal non-slash prompts, existing single-block prepending behavior is preserved verbatim.
      const injectSystemPrompt = Boolean(
        opts.systemPrompt?.trim() &&
          !resumed &&
          !activeEntry.systemPromptAppliedSessions.has(sessionId),
      );
      if (injectSystemPrompt) {
        activeEntry.systemPromptAppliedSessions.add(sessionId);
      }
      const injectSystemContextUpdate = Boolean(
        !injectSystemPrompt &&
          resumed &&
          opts.nativeSessionRef &&
          opts.systemContextUpdate?.trim(),
      );
      const promptTextBlocks = assemblePromptTextBlocks({
        prompt: opts.prompt,
        systemPrompt: opts.systemPrompt,
        systemContextUpdate: opts.systemContextUpdate,
        ephemeralContext: opts.ephemeralContext,
        injectSystemPrompt,
        injectSystemContextUpdate,
      });

      const parentTranscriptUri = deriveAgySessionTranscriptUri(this.config, sessionId);
      const turnCtx: ActiveTurnContext = {
        runId,
        sessionId,
        hubSessionId: extractHubSessionIdFromMcpServers(opts.mcpServers),
        providerConfig: this.config,
        onEvent: opts.onEvent,
        onApprovalRequest: opts.onApprovalRequest,
        textChunks: [],
        preToolSegments: [],
        postToolTextChunks: [],
        trailingTextChunks: [],
        toolStartTimes: new Map(),
        closedToolCallIds: new Set(),
        toolNamesByCallId: new Map(),
        openClientScheduleTimers: new Map(),
        toolSubagentMetaByCallId: new Map(),
        subagentsById: new Map(),
        subagentSpawnByParentCallId: new Map(),
        unlinkedPendingSpawns: [],
        transcriptReaders: new Map(),
        transcriptPollTimer: null,
        bgHeartbeatTimer: null,
        swarmDir: deriveAgySessionSwarmDir(this.config, sessionId),
        swarmActive: false,
        swarmToolInvoked: false,
        swarmPromptHint: /^\/swarm(?:\s|$)/i.test(opts.prompt.trimStart()),
        swarmMembersByConvId: new Map(),
        ...(parentTranscriptUri
          ? {
              parentSpawnReader: new AgyParentSubagentSpawnReader(parentTranscriptUri, {
                parentSessionId: sessionId,
                startAtEnd: true,
              }),
            }
          : {}),
        subagentActivitySeq: 0,
        lastToolPlanSignatureByCallId: new Map(),
        hasNativePlan: false,
        usageUpdates: [],
        lastUsageUpdate: null,
        peakContextTokens: null,
        stepUsageCount: 0,
        roundToolCallIds: new Set(),
        mutatingToolCallIds: new Set(),
        explicitCumulative: Boolean(this.config.explicitCumulative),
        priorRoundUsage: null,
        queuedSteers: [],
        consumedSteerIds: new Set(),
        externalAborted: Boolean(opts.signal?.aborted),
        hasThinking: false,
        hadToolCalls: false,
        hadPermissionRejection: false,
        hadUserDecisionToolCall: false,
        genTimer: new GenerationPhaseTimer(Date.now()),
        pendingApprovalCount: 0,
      };

      activeEntry.activeTurnsBySession.set(sessionId, turnCtx);
      this.activeRuns.set(runId, { entry: activeEntry, sessionId, turn: turnCtx });

      // Emit any native capabilities already captured during session/new|resume|load before turnCtx attached
      const initialNativeSnapshot = this.buildSessionNativeSnapshot(activeEntry, sessionId);
      if (
        initialNativeSnapshot.availableCommands.length > 0 ||
        initialNativeSnapshot.availableModes.length > 0 ||
        initialNativeSnapshot.extraConfigOptions.length > 0 ||
        initialNativeSnapshot.currentModeId ||
        initialNativeSnapshot.supportsSteer !== undefined
      ) {
        turnCtx.onEvent(this.toNativeMetaEvent(sessionId, initialNativeSnapshot));
      }

      let cancelGraceTimer: NodeJS.Timeout | null = null;
      let cancelForceReject: ((err: Error) => void) | null = null;
      const cancelGracePromise = new Promise<never>((_, reject) => {
        cancelForceReject = reject;
      });
      // Prevent unhandled rejection if prompt finishes before grace timer
      cancelGracePromise.catch(() => undefined);

      let inactivityTimer: NodeJS.Timeout | null = null;
      let inactivityTimedOut = false;
      let inactivityReject: ((err: Error) => void) | null = null;
      let currentInactivityDeadline = 0;
      let lastRealActivityAt = Date.now();
      let bgHeartbeatCeilingReached = false;
      const bgTaskLogSignatures = new Map<string, TaskLogSignature>();
      const swarmAndSubagentSignatures = new Map<string, SwarmFileSignature>();
      let lastHeartbeatSubagentActivitySeq = 0;
      const bgTasksDir =
        this.turnInactivityTimeoutMs > 0 && this.backgroundTaskHeartbeatMaxMs > 0
          ? deriveAgySessionTasksDir(this.config, sessionId)
          : undefined;
      const bgSwarmDir =
        this.turnInactivityTimeoutMs > 0 && this.backgroundTaskHeartbeatMaxMs > 0
          ? turnCtx.swarmDir
          : undefined;

      const inactivityPromise = new Promise<never>((_, reject) => {
        inactivityReject = reject;
      });
      inactivityPromise.catch(() => undefined);

      const stopBgHeartbeatProbe = () => {
        if (turnCtx.bgHeartbeatTimer) {
          clearInterval(turnCtx.bgHeartbeatTimer);
          turnCtx.bgHeartbeatTimer = null;
        }
        bgTaskLogSignatures.clear();
        swarmAndSubagentSignatures.clear();
      };

      const clearInactivityTimer = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        currentInactivityDeadline = 0;
        stopBgHeartbeatProbe();
      };

      const armInactivityTimerWithDelay = (delayMs: number) => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        if (
          this.turnInactivityTimeoutMs <= 0 ||
          inactivityTimedOut ||
          opts.signal?.aborted ||
          turnCtx.pendingApprovalCount > 0
        ) {
          currentInactivityDeadline = 0;
          return;
        }
        const safeDelayMs = Math.max(1, Math.trunc(delayMs));
        currentInactivityDeadline = Date.now() + safeDelayMs;
        inactivityTimer = setTimeout(() => {
          if (turnCtx.pendingApprovalCount > 0 || opts.signal?.aborted || inactivityTimedOut) {
            return;
          }
          inactivityTimedOut = true;
          turnFailedTransport = true;
          stopBgHeartbeatProbe();
          void activeEntry.conn.agent
            .notify(acp.methods.agent.session.cancel, { sessionId })
            .catch(() => undefined);
          const openTimers = [...turnCtx.openClientScheduleTimers.values()];
          const openBgCommands = collectOpenBlockingBackgroundCommands(turnCtx);
          const activeSubagents = collectActiveSubagentsForDiagnostics(turnCtx);
          const unlinkedAsyncRoles = collectUnlinkedAsyncSpawnRolesForDiagnostics(turnCtx);
          const streamedPartialText = sanitizeErrorPartialText(turnCtx.textChunks.join(""));
          const streamedNote =
            streamedPartialText !== undefined
              ? " Assistant text was already streamed before the turn stalled."
              : "";
          let timeoutMsg = `ACP turn inactivity timeout (${this.turnInactivityTimeoutMs}ms) for ${this.config.id} (session ${sessionId})`;
          if (openTimers.length > 0) {
            const timerSummary = openTimers
              .map((t) => {
                const detail =
                  t.durationSeconds !== undefined
                    ? `DurationSeconds=${t.durationSeconds}`
                    : t.cronExpression
                      ? `CronExpression=${JSON.stringify(t.cronExpression)}`
                      : "open timer";
                return `${t.toolName}(${detail})`;
              })
              .join(", ");
            timeoutMsg +=
              ` — blocked by unresolved client-native schedule timer [${timerSummary}].${streamedNote}` +
              ` Client-native \`schedule\` timers keep the ACP turn open and are cancelled on timeout; use Hub MCP \`nous_schedule_wakeup\` instead for non-blocking delayed wakeups.`;
          } else if (openBgCommands.length > 0) {
            const nowMs = Date.now();
            const cmdSummary = openBgCommands
              .slice(0, 2)
              .map((c) => {
                const elapsed = formatCompactElapsedMs(nowMs - c.startedAt);
                const snippetPart = c.commandSnippet ? `${JSON.stringify(c.commandSnippet)}, ` : "";
                return `${c.toolName}(${snippetPart}elapsed ${elapsed})`;
              })
              .join(", ");
            const extraCount =
              openBgCommands.length > 2 ? ` (+${openBgCommands.length - 2} more)` : "";
            const ceilingNote = bgHeartbeatCeilingReached
              ? ` (background task-log heartbeat ceiling ${this.backgroundTaskHeartbeatMaxMs}ms reached)`
              : "";
            timeoutMsg +=
              ` — blocked by unresolved non-daemon background command [${cmdSummary}${extraCount}]${ceilingNote}.${streamedNote}` +
              ` Non-daemon background commands keep the ACP turn open until timeout; use \`IsDaemon: true\` / external daemon for long-running processes or Hub MCP \`nous_schedule_wakeup\` for delayed wakeups.`;
          } else if (
            turnCtx.swarmActive ||
            activeSubagents.length > 0 ||
            unlinkedAsyncRoles.length > 0
          ) {
            const combinedNames = [
              ...activeSubagents.map((s) => s.role || s.subagentId.slice(0, 12)),
              ...unlinkedAsyncRoles,
            ];
            const workerSummary = combinedNames.slice(0, 3).join(", ");
            const extraCount =
              combinedNames.length > 3 ? ` (+${combinedNames.length - 3} more)` : "";
            const ceilingNote = bgHeartbeatCeilingReached
              ? ` (swarm/subagent heartbeat ceiling ${this.backgroundTaskHeartbeatMaxMs}ms reached)`
              : "";
            const unlinkedNote =
              activeSubagents.length === 0 && unlinkedAsyncRoles.length > 0
                ? " (unlinked; tool_end output omitted subagent ID)"
                : "";
            const label = turnCtx.swarmActive ? "active swarm" : "active async subagents";
            timeoutMsg +=
              ` — waiting on ${label}${workerSummary ? ` [${workerSummary}${extraCount}]` : ""}${unlinkedNote}${ceilingNote}.${streamedNote}` +
              ` No coordinator ACP frame or worker transcript/board progress was observed before the inactivity deadline.`;
          }
          const timeoutErr = new Error(timeoutMsg);
          const classified = classifyProviderError(timeoutErr, {
            stderr: activeEntry.stderrBuf,
            provider: this.config.id,
          });
          inactivityReject?.(
            new AcpTurnError(
              timeoutErr,
              {
                ...classified,
                errorClass: "provider_timeout",
                retryableForFailover: true,
              },
              turnCtx.mutatingToolCallIds.size,
              streamedPartialText,
            ),
          );
        }, safeDelayMs);
        inactivityTimer.unref?.();
      };

      const armInactivityTimer = () => {
        armInactivityTimerWithDelay(this.turnInactivityTimeoutMs);
      };

      const collectActiveSubagentTranscriptUris = (): string[] => {
        const uris: string[] = [];
        for (const sub of turnCtx.subagentsById.values()) {
          const swarmMeta = turnCtx.swarmMembersByConvId.get(sub.subagentId);
          const isMonitored =
            !sub.doneEmitted || (Boolean(swarmMeta) && !swarmMeta!.killed && swarmMeta!.wakeMode === "working");
          if (!isMonitored) continue;
          const uri =
            sub.logAbsoluteUri?.trim() || deriveAgySubagentLogUri(turnCtx.providerConfig, sub.subagentId);
          if (uri) uris.push(uri);
        }
        return uris;
      };

      const hasHeartbeatMonitorTargets = (openBgCommands: BlockingBackgroundCommandInfo[]): boolean =>
        (Boolean(bgTasksDir) && openBgCommands.length > 0) ||
        hasActiveTrackedAsyncSubagents(turnCtx) ||
        (Boolean(turnCtx.parentSpawnReader) && hasPendingUnlinkedAsyncSubagents(turnCtx)) ||
        (Boolean(bgSwarmDir) && (turnCtx.swarmActive || turnCtx.swarmPromptHint));

      const probeBgTaskLogs = (isBaseline: boolean) => {
        if (
          this.turnInactivityTimeoutMs <= 0 ||
          this.backgroundTaskHeartbeatMaxMs <= 0 ||
          inactivityTimedOut ||
          opts.signal?.aborted ||
          turnCtx.pendingApprovalCount > 0
        ) {
          stopBgHeartbeatProbe();
          return;
        }

        // Hydrate swarm members/board, unlinked AGY invoke_subagent spawns & worker transcripts on every probe tick
        if (bgSwarmDir && (turnCtx.swarmActive || turnCtx.swarmPromptHint)) {
          try {
            pollAgySwarm(turnCtx, { flushFinal: false });
          } catch {
            // Never let swarm polling disturb the active turn
          }
        }
        if (turnCtx.parentSpawnReader && hasPendingUnlinkedAsyncSubagents(turnCtx)) {
          try {
            pollAgyParentSubagentSpawns(turnCtx);
          } catch {
            // Never let parent transcript spawn polling disturb the active turn
          }
        }
        if (turnCtx.transcriptReaders.size > 0) {
          try {
            pollSubagentTranscripts(turnCtx, { flushFinal: false });
          } catch {
            // Never let transcript polling disturb the active turn
          }
        }

        const openBgCommands = collectOpenBlockingBackgroundCommands(turnCtx);
        if (!hasHeartbeatMonitorTargets(openBgCommands)) {
          stopBgHeartbeatProbe();
          return;
        }

        let sawProgress = false;

        // 1. Existing AGY background command task-*.log progress detection
        if (bgTasksDir && openBgCommands.length > 0) {
          let earliestStartMs = openBgCommands[0]!.startedAt;
          for (let i = 1; i < openBgCommands.length; i++) {
            if (openBgCommands[i]!.startedAt < earliestStartMs) {
              earliestStartMs = openBgCommands[i]!.startedAt;
            }
          }
          const minMtimeMs = earliestStartMs - TASK_LOG_CLOCK_TOLERANCE_MS;
          const scanned = scanActiveAgyTaskLogs(bgTasksDir, minMtimeMs);
          if (scanned) {
            if (!isBaseline) {
              for (const [filename, sig] of scanned.entries()) {
                const prev = bgTaskLogSignatures.get(filename);
                if (prev) {
                  if (sig.size > prev.size || sig.mtimeMs > prev.mtimeMs) {
                    sawProgress = true;
                    break;
                  }
                } else if (sig.size > 0 || sig.mtimeMs >= earliestStartMs) {
                  sawProgress = true;
                  break;
                }
              }
            }
            bgTaskLogSignatures.clear();
            for (const [filename, sig] of scanned.entries()) {
              bgTaskLogSignatures.set(filename, sig);
            }
          }
        } else {
          bgTaskLogSignatures.clear();
        }

        // 2. Swarm control files (members.json, board.jsonl, plan.json) + active worker transcripts + emitted subagent events
        const monitorSwarmOrSubagents =
          hasActiveTrackedAsyncSubagents(turnCtx) ||
          (Boolean(bgSwarmDir) && (turnCtx.swarmActive || turnCtx.swarmPromptHint));
        if (monitorSwarmOrSubagents) {
          const transcriptUris = collectActiveSubagentTranscriptUris();
          const scannedSwarm = collectSwarmAndSubagentFileSignatures(
            turnCtx.swarmActive || turnCtx.swarmPromptHint ? bgSwarmDir : undefined,
            transcriptUris,
          );
          if (!isBaseline) {
            if (turnCtx.subagentActivitySeq > lastHeartbeatSubagentActivitySeq) {
              sawProgress = true;
            }
            if (!sawProgress) {
              for (const [filePath, sig] of scannedSwarm.entries()) {
                const prev = swarmAndSubagentSignatures.get(filePath);
                if (prev) {
                  if (sig.size > prev.size || sig.mtimeMs > prev.mtimeMs) {
                    sawProgress = true;
                    break;
                  }
                } else if (sig.size > 0) {
                  sawProgress = true;
                  break;
                }
              }
            }
          }
          swarmAndSubagentSignatures.clear();
          for (const [filePath, sig] of scannedSwarm.entries()) {
            swarmAndSubagentSignatures.set(filePath, sig);
          }
          lastHeartbeatSubagentActivitySeq = turnCtx.subagentActivitySeq;
        } else {
          swarmAndSubagentSignatures.clear();
          lastHeartbeatSubagentActivitySeq = turnCtx.subagentActivitySeq;
        }

        if (!sawProgress) {
          return;
        }

        const now = Date.now();
        const ceilingDeadline = lastRealActivityAt + this.backgroundTaskHeartbeatMaxMs;
        const desiredDeadline = Math.min(now + this.turnInactivityTimeoutMs, ceilingDeadline);
        if (desiredDeadline > currentInactivityDeadline) {
          armInactivityTimerWithDelay(desiredDeadline - now);
        }
        if (currentInactivityDeadline >= ceilingDeadline) {
          bgHeartbeatCeilingReached = true;
          stopBgHeartbeatProbe();
        }
      };

      const syncBgHeartbeatProbe = () => {
        if (
          this.turnInactivityTimeoutMs <= 0 ||
          this.backgroundTaskHeartbeatMaxMs <= 0 ||
          inactivityTimedOut ||
          opts.signal?.aborted ||
          turnCtx.pendingApprovalCount > 0 ||
          bgHeartbeatCeilingReached
        ) {
          stopBgHeartbeatProbe();
          return;
        }
        const openBgCommands = collectOpenBlockingBackgroundCommands(turnCtx);
        if (!hasHeartbeatMonitorTargets(openBgCommands)) {
          stopBgHeartbeatProbe();
          return;
        }
        if (!turnCtx.bgHeartbeatTimer) {
          probeBgTaskLogs(true);
          turnCtx.bgHeartbeatTimer = setInterval(() => {
            probeBgTaskLogs(false);
          }, this.backgroundTaskHeartbeatProbeMs);
          turnCtx.bgHeartbeatTimer.unref?.();
        }
      };

      // Opportunistically hydrate an already-active AGY swarm on resumed sessions
      if (turnCtx.swarmDir) {
        try {
          pollAgySwarm(turnCtx, { flushFinal: false });
        } catch {
          // ignore opportunistic hydration error
        }
      }

      turnCtx.onActivity = () => {
        lastRealActivityAt = Date.now();
        bgHeartbeatCeilingReached = false;
        armInactivityTimer();
        syncBgHeartbeatProbe();
      };
      turnCtx.onToolStateChanged = () => {
        syncBgHeartbeatProbe();
      };
      turnCtx.onApprovalPauseChanged = () => {
        if (turnCtx.pendingApprovalCount > 0) {
          clearInactivityTimer();
        } else {
          lastRealActivityAt = Date.now();
          bgHeartbeatCeilingReached = false;
          armInactivityTimer();
          syncBgHeartbeatProbe();
        }
      };

      let promptInFlight = false;
      let interruptCancelInFlight = false;
      let interruptCancelTimedOut = false;
      let interruptCancelGraceTimer: NodeJS.Timeout | null = null;
      let interruptCancelGraceReject: ((err: Error) => void) | null = null;

      const clearInterruptCancelGraceTimer = () => {
        if (interruptCancelGraceTimer) {
          clearTimeout(interruptCancelGraceTimer);
          interruptCancelGraceTimer = null;
        }
      };

      turnCtx.triggerInterruptCancel = () => {
        if (
          opts.signal?.aborted ||
          turnCtx.externalAborted ||
          inactivityTimedOut ||
          interruptCancelInFlight ||
          !promptInFlight
        ) {
          return;
        }
        interruptCancelInFlight = true;
        clearInactivityTimer();
        void activeEntry.conn.agent
          .notify(acp.methods.agent.session.cancel, { sessionId })
          .catch(() => undefined);
        clearInterruptCancelGraceTimer();
        interruptCancelGraceTimer = setTimeout(() => {
          if (opts.signal?.aborted || turnCtx.externalAborted || !interruptCancelInFlight) {
            return;
          }
          interruptCancelTimedOut = true;
          turnFailedTransport = true;
          interruptCancelGraceReject?.(
            new Error(
              `ACP interrupt steer cancel grace timeout (${this.interruptCancelGraceMs}ms) for ${this.config.id} (session ${sessionId})`,
            ),
          );
        }, this.interruptCancelGraceMs);
        interruptCancelGraceTimer.unref?.();
      };

      let cancelBackoffSleep: (() => void) | null = null;
      const sleepWithAbort = (delayMs: number): Promise<boolean> => {
        if (opts.signal?.aborted || turnCtx.externalAborted) {
          return Promise.resolve(false);
        }
        if (delayMs <= 0) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolveSleep) => {
          let settled = false;
          const finish = (completed: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onSleepAbort);
            if (cancelBackoffSleep === onSleepAbort) {
              cancelBackoffSleep = null;
            }
            resolveSleep(completed);
          };
          const onSleepAbort = () => finish(false);
          cancelBackoffSleep = onSleepAbort;
          opts.signal?.addEventListener("abort", onSleepAbort, { once: true });
          const timer = setTimeout(() => {
            finish(!opts.signal?.aborted && !turnCtx.externalAborted);
          }, delayMs);
          timer.unref?.();
          if (opts.signal?.aborted || turnCtx.externalAborted) {
            finish(false);
          }
        });
      };

      const onAbort = () => {
        turnCtx.externalAborted = true;
        cancelBackoffSleep?.();
        clearInterruptCancelGraceTimer();
        interruptCancelInFlight = false;
        clearInactivityTimer();
        stopSubagentTranscriptPoller(turnCtx);
        void activeEntry.conn.agent
          .notify(acp.methods.agent.session.cancel, { sessionId })
          .catch(() => undefined);
        if (!cancelGraceTimer) {
          cancelGraceTimer = setTimeout(() => {
            turnFailedTransport = true;
            cancelForceReject?.(
              new Error(`ACP cancel grace timeout for ${this.config.id} (session ${sessionId})`),
            );
          }, 2500);
          cancelGraceTimer.unref?.();
        }
      };
      if (opts.signal?.aborted) {
        onAbort();
      } else {
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      }

      const awaitPromptRound = async (
        promptReq: Promise<acp.PromptResponse>,
        roundOpts?: { checkPreQueuedInterrupt?: boolean },
      ): Promise<{ promptRes: acp.PromptResponse; interruptedByRedirect: boolean }> => {
        interruptCancelInFlight = false;
        interruptCancelTimedOut = false;
        let localReject: ((err: Error) => void) | null = null;
        const roundInterruptGracePromise = new Promise<never>((_, reject) => {
          localReject = reject;
        });
        roundInterruptGracePromise.catch(() => undefined);
        interruptCancelGraceReject = localReject;
        promptInFlight = true;
        if (
          roundOpts?.checkPreQueuedInterrupt &&
          turnCtx.queuedSteers.some((s) => s.mode === "cancel_redirect")
        ) {
          turnCtx.triggerInterruptCancel?.();
        }
        try {
          const res = await Promise.race([
            promptReq,
            cancelGracePromise,
            inactivityPromise,
            roundInterruptGracePromise,
          ]);
          const wasRedirect =
            interruptCancelInFlight &&
            !opts.signal?.aborted &&
            !turnCtx.externalAborted &&
            !inactivityTimedOut &&
            !interruptCancelTimedOut;
          return { promptRes: res, interruptedByRedirect: wasRedirect };
        } catch (err) {
          if (
            interruptCancelInFlight &&
            !opts.signal?.aborted &&
            !turnCtx.externalAborted &&
            !inactivityTimedOut &&
            !interruptCancelTimedOut &&
            activeEntry.alive &&
            isAcpCancelledPromptError(err)
          ) {
            return {
              promptRes: { stopReason: "cancelled" },
              interruptedByRedirect: true,
            };
          }
          throw err;
        } finally {
          promptInFlight = false;
          clearInterruptCancelGraceTimer();
          interruptCancelInFlight = false;
          interruptCancelGraceReject = null;
        }
      };

      try {
        const promptBlocks = await buildPromptContentBlocks(
          promptTextBlocks,
          opts.artifacts,
          activeEntry.supportsImagePrompt,
          {
            providerId: this.config.id,
            providerFamily: resolveProviderFamily(this.config),
            command: this.config.command,
            supportsNativeVideoRead:
              opts.supportsNativeVideoRead ?? this.config.supportsNativeVideoRead,
            sessionId: opts.sessionId ?? sessionId,
            artifactCacheDir: opts.artifactCacheDir ?? this.config.artifactCacheDir,
            signal: opts.signal,
          },
        );
        const roundUsages: AcpUsageMetrics[] = [];
        let sentinelRetryCount = 0;
        let emptyReplyRetryCount = 0;

        const buildAgyVerificationSentinelError = (): AcpTurnError => {
          const mutatingCalls = turnCtx.mutatingToolCallIds.size;
          const sentinelErr = Object.assign(
            new Error(
              "AGY_VERIFICATION_REQUIRED: Upstream AGY provider returned a swallowed HTTP 403 Verification Required banner instead of completing the turn.",
            ),
            {
              code: "AGY_VERIFICATION_REQUIRED",
              httpStatus: 403,
            },
          );
          const baseClassified = classifyProviderError(sentinelErr, {
            stderr: activeEntry.stderrBuf,
            provider: this.config.id,
            httpStatus: 403,
          });
          const classified: ClassifiedProviderError = {
            ...baseClassified,
            errorClass: "auth_expired",
            retryableForFailover: mutatingCalls === 0,
            httpStatus: 403,
          };
          return new AcpTurnError(sentinelErr, classified, mutatingCalls);
        };

        const stripSwallowedSentinelChunks = (trailingMatched: boolean): void => {
          if (trailingMatched && turnCtx.trailingTextChunks.length > 0) {
            const dropCount = Math.min(turnCtx.trailingTextChunks.length, turnCtx.textChunks.length);
            if (dropCount > 0) {
              turnCtx.textChunks.splice(turnCtx.textChunks.length - dropCount, dropCount);
            }
            const dropPostCount = Math.min(
              turnCtx.trailingTextChunks.length,
              turnCtx.postToolTextChunks.length,
            );
            if (dropPostCount > 0) {
              turnCtx.postToolTextChunks.splice(
                turnCtx.postToolTextChunks.length - dropPostCount,
                dropPostCount,
              );
            }
            if (turnCtx.textChunks.join("").trim().length === 0) {
              turnCtx.textChunks.length = 0;
            }
          } else {
            turnCtx.textChunks.length = 0;
            turnCtx.postToolTextChunks.length = 0;
            turnCtx.preToolSegments.length = 0;
          }
          turnCtx.trailingTextChunks.length = 0;
        };

        const runPromptRoundWithSentinelRetry = async (
          activePromptBlocks: acp.ContentBlock[],
          roundOpts?: { checkPreQueuedInterrupt?: boolean },
        ): Promise<{ promptRes: acp.PromptResponse; interruptedByRedirect: boolean }> => {
          turnCtx.trailingTextChunks.length = 0;
          lastRealActivityAt = Date.now();
          bgHeartbeatCeilingReached = false;
          armInactivityTimer();
          syncBgHeartbeatProbe();
          const initialReq = activeEntry.conn.agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: activePromptBlocks,
          });
          initialReq.catch(() => undefined);
          let roundResult = await awaitPromptRound(initialReq, roundOpts);
          let hadPriorToolCallsInRound = false;

          for (;;) {
            if (
              roundResult.promptRes.stopReason === "cancelled" ||
              roundResult.interruptedByRedirect ||
              opts.signal?.aborted ||
              turnCtx.externalAborted ||
              !isAgyAcpConfig(this.config)
            ) {
              return roundResult;
            }
            const fullTextNow = turnCtx.textChunks.join("");
            const trailingTextNow = turnCtx.trailingTextChunks.join("");
            const fullMatched = isAgyVerificationRequiredSentinel(fullTextNow);
            const trailingMatched =
              trailingTextNow.length > 0 && isAgyVerificationRequiredSentinel(trailingTextNow);
            if (!fullMatched && !trailingMatched) {
              return roundResult;
            }

            if (
              sentinelRetryCount >= this.agyVerificationSentinelMaxRetries ||
              !activeEntry.alive
            ) {
              throw buildAgyVerificationSentinelError();
            }

            clearInactivityTimer();
            const sleptCleanly = await sleepWithAbort(this.agyVerificationSentinelRetryDelayMs);
            if (!sleptCleanly || opts.signal?.aborted || turnCtx.externalAborted) {
              stripSwallowedSentinelChunks(trailingMatched);
              return {
                promptRes: { ...roundResult.promptRes, stopReason: "cancelled" },
                interruptedByRedirect: false,
              };
            }
            if (!activeEntry.alive) {
              throw buildAgyVerificationSentinelError();
            }

            const roundUsage = extractTurnUsage(roundResult.promptRes, turnCtx, this.config.id);
            if (roundUsage) {
              roundUsages.push(roundUsage);
              turnCtx.priorRoundUsage = mergeTurnUsageRounds(roundUsages);
            }
            if (turnCtx.roundToolCallIds.size > 0 || turnCtx.mutatingToolCallIds.size > 0) {
              hadPriorToolCallsInRound = true;
            }
            const useContinuationPrompt = hadPriorToolCallsInRound;

            sentinelRetryCount += 1;
            console.warn(
              `[provider-acp] AGY swallowed HTTP 403 sentinel detected on session ${sessionId}; retrying (${sentinelRetryCount}/${this.agyVerificationSentinelMaxRetries}) after ${this.agyVerificationSentinelRetryDelayMs}ms backoff (${useContinuationPrompt ? "continuation" : "same-prompt"}).`,
            );

            stripSwallowedSentinelChunks(trailingMatched);
            turnCtx.usageUpdates = [];
            turnCtx.lastUsageUpdate = null;
            turnCtx.peakContextTokens = null;
            turnCtx.roundToolCallIds.clear();
            turnCtx.closedToolCallIds.clear();
            turnCtx.openClientScheduleTimers.clear();
            turnCtx.explicitCumulative = Boolean(this.config.explicitCumulative);

            lastRealActivityAt = Date.now();
            bgHeartbeatCeilingReached = false;
            armInactivityTimer();
            syncBgHeartbeatProbe();

            const retryPromptBlocks: acp.ContentBlock[] = useContinuationPrompt
              ? [{ type: "text", text: AGY_VERIFICATION_SENTINEL_CONTINUATION_PROMPT }]
              : activePromptBlocks;
            const retryReq = activeEntry.conn.agent.request(acp.methods.agent.session.prompt, {
              sessionId,
              prompt: retryPromptBlocks,
            });
            retryReq.catch(() => undefined);
            roundResult = await awaitPromptRound(retryReq);
          }
        };

        let { promptRes, interruptedByRedirect } = await runPromptRoundWithSentinelRetry(
          promptBlocks,
          { checkPreQueuedInterrupt: true },
        );

        // Drain any non-native queued steers (including `cancel_redirect` interrupts) and
        // perform bounded empty-reply auto-recovery (at most `emptyReplyMaxRetries`, default 1)
        // seamlessly inside the same `runTurn()` loop reusing the exact same `sessionId`,
        // explicitly accumulating billing totals across every round and taking max peakContextTokens.
        for (;;) {
          if (
            turnCtx.queuedSteers.length > 0 &&
            !opts.signal?.aborted &&
            !turnCtx.externalAborted &&
            (promptRes.stopReason !== "cancelled" || interruptedByRedirect)
          ) {
            const roundUsage = extractTurnUsage(promptRes, turnCtx, this.config.id);
            if (roundUsage) {
              roundUsages.push(roundUsage);
              turnCtx.priorRoundUsage = mergeTurnUsageRounds(roundUsages);
            }
            turnCtx.usageUpdates = [];
            turnCtx.lastUsageUpdate = null;
            turnCtx.peakContextTokens = null;
            turnCtx.roundToolCallIds.clear();
            turnCtx.closedToolCallIds.clear();
            turnCtx.openClientScheduleTimers.clear();
            turnCtx.explicitCumulative = Boolean(this.config.explicitCumulative);

            const nextSteer = turnCtx.queuedSteers.shift()!;
            if (nextSteer.steerId) {
              turnCtx.consumedSteerIds.add(nextSteer.steerId);
            }
            opts.onEvent({
              type: "steer_consumed",
              ...(nextSteer.steerId ? { steerId: nextSteer.steerId } : {}),
              mode: nextSteer.mode,
              consumedAt: Date.now(),
            });
            const steerPromptBlocks: acp.ContentBlock[] = [{ type: "text", text: nextSteer.text }];
            ({ promptRes, interruptedByRedirect } =
              await runPromptRoundWithSentinelRetry(steerPromptBlocks));
            continue;
          }

          const stopReasonStr =
            typeof promptRes.stopReason === "string" ? promptRes.stopReason.trim() : "";
          const canRecoverEmptyReply =
            emptyReplyRetryCount < this.emptyReplyMaxRetries &&
            stopReasonStr !== "cancelled" &&
            stopReasonStr !== "refusal" &&
            stopReasonStr !== "policy_rejected" &&
            !opts.signal?.aborted &&
            !turnCtx.externalAborted &&
            !interruptedByRedirect &&
            activeEntry.alive &&
            !turnCtx.hadPermissionRejection &&
            turnCtx.pendingApprovalCount === 0 &&
            !turnCtx.hadUserDecisionToolCall &&
            !(opts.shouldSkipEmptyReplyRecovery?.() ?? false) &&
            (turnCtx.hasThinking || turnCtx.hadToolCalls || stopReasonStr === "end_turn");

          if (canRecoverEmptyReply) {
            const candidateFinal = resolveFinalTurnTextAndNarration({
              preToolSegments: turnCtx.preToolSegments,
              postToolTextChunks: turnCtx.postToolTextChunks,
              fullTextChunks: turnCtx.textChunks,
              stripSwarmHint: isAgyAcpConfig(this.config),
            });
            const hasVisibleFinalText = candidateFinal.finalText.trim().length > 0;
            const hasVisibleNarration = Boolean(
              candidateFinal.narrationSegments && candidateFinal.narrationSegments.length > 0,
            );
            if (!hasVisibleFinalText && !hasVisibleNarration) {
              const emptyRoundUsage = extractTurnUsage(promptRes, turnCtx, this.config.id);
              if (emptyRoundUsage) {
                roundUsages.push(emptyRoundUsage);
                turnCtx.priorRoundUsage = mergeTurnUsageRounds(roundUsages);
              }

              emptyReplyRetryCount += 1;
              console.warn(
                `[provider-acp] Empty/whitespace-only reply detected on session ${sessionId} (provider=${this.config.id}, stopReason=${stopReasonStr || "unknown"}, hasThinking=${turnCtx.hasThinking}, hadToolCalls=${turnCtx.hadToolCalls}); sending continuation retry (${emptyReplyRetryCount}/${this.emptyReplyMaxRetries}).`,
              );

              turnCtx.textChunks.length = 0;
              turnCtx.postToolTextChunks.length = 0;
              turnCtx.trailingTextChunks.length = 0;
              turnCtx.usageUpdates = [];
              turnCtx.lastUsageUpdate = null;
              turnCtx.peakContextTokens = null;
              turnCtx.roundToolCallIds.clear();
              turnCtx.closedToolCallIds.clear();
              turnCtx.openClientScheduleTimers.clear();
              turnCtx.explicitCumulative = Boolean(this.config.explicitCumulative);

              ({ promptRes, interruptedByRedirect } = await runPromptRoundWithSentinelRetry([
                { type: "text", text: EMPTY_REPLY_CONTINUATION_PROMPT },
              ]));
              continue;
            }
          }

          break;
        }

        const finalRoundUsage = extractTurnUsage(promptRes, turnCtx, this.config.id);
        if (finalRoundUsage) {
          roundUsages.push(finalRoundUsage);
        }
        const timing = turnCtx.genTimer.finish(Date.now());
        const mergedUsage = mergeTurnUsageRounds(roundUsages) ?? undefined;
        const usage: AcpUsageMetrics | undefined = mergedUsage
          ? {
              ...mergedUsage,
              ...(timing.generationMs !== undefined ? { generationMs: timing.generationMs } : {}),
              ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
            }
          : undefined;
        if (usage) {
          opts.onEvent({
            type: "usage",
            inputTokens: usage.inputTokens,
            ...(usage.uncachedInputTokens !== undefined
              ? { uncachedInputTokens: usage.uncachedInputTokens }
              : {}),
            cachedTokens: usage.cachedTokens,
            outputTokens: usage.outputTokens,
            ...(usage.peakContextTokens !== undefined
              ? { peakContextTokens: usage.peakContextTokens }
              : {}),
            ...(usage.generationMs !== undefined ? { generationMs: usage.generationMs } : {}),
            ...(usage.ttftMs !== undefined ? { ttftMs: usage.ttftMs } : {}),
            ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
          });
        }

        // Final synchronous swarm & transcript flush before settling any still-open async native subagents
        // so final board posts, send_message reports, prose, thoughts, model, and usage are captured cleanly.
        try {
          pollAgySwarm(turnCtx, { flushFinal: true });
        } catch {
          // ignore final swarm flush error
        }
        try {
          pollAgyParentSubagentSpawns(turnCtx);
        } catch {
          // ignore final parent spawn flush error
        }
        for (const sub of turnCtx.subagentsById.values()) {
          if (!sub.doneEmitted) {
            ensureSubagentTranscriptReader(turnCtx, sub);
          }
        }
        pollSubagentTranscripts(turnCtx, { flushFinal: true });
        stopSubagentTranscriptPoller(turnCtx);

        // Fallback sweep: settle any still-open async native subagents before finalizing the parent turn,
        // preferring each subagent's last observed activity timestamp if idle rather than stamping identical parent end times.
        const settleStatus: "completed" | "cancelled" =
          promptRes.stopReason === "cancelled" ? "cancelled" : "completed";
        const settleNow = Date.now();
        for (const sub of turnCtx.subagentsById.values()) {
          if (sub.doneEmitted) continue;
          const fallbackProse = !sub.finalReport
            ? turnCtx.transcriptReaders.get(sub.subagentId)?.getLatestProse()
            : undefined;
          const fallbackReport = fallbackProse
            ? extractSubagentReportAndSummary(fallbackProse)
            : {};
          const effectiveCompletedAt =
            settleStatus === "cancelled"
              ? settleNow
              : sub.lastActivityAt > sub.startedAt
                ? sub.lastActivityAt
                : settleNow;
          emitSubagentDoneEvent(turnCtx, sub, {
            status: settleStatus,
            completedAt: effectiveCompletedAt,
            ...(fallbackReport.summaryPreview ? { summaryPreview: fallbackReport.summaryPreview } : {}),
            ...(fallbackReport.finalReport ? { finalReport: fallbackReport.finalReport } : {}),
          });
        }

        const rawFinalText = turnCtx.textChunks.join("");
        const trailingText = turnCtx.trailingTextChunks.join("");
        if (
          promptRes.stopReason !== "cancelled" &&
          !opts.signal?.aborted &&
          !turnCtx.externalAborted &&
          isAgyAcpConfig(this.config) &&
          (isAgyVerificationRequiredSentinel(rawFinalText) ||
            (trailingText.length > 0 && isAgyVerificationRequiredSentinel(trailingText)))
        ) {
          throw buildAgyVerificationSentinelError();
        }
        const resolvedFinal = resolveFinalTurnTextAndNarration({
          preToolSegments: turnCtx.preToolSegments,
          postToolTextChunks: turnCtx.postToolTextChunks,
          fullTextChunks: turnCtx.textChunks,
          stripSwarmHint: isAgyAcpConfig(this.config),
        });
        const finalText =
          resolvedFinal.finalText.trim().length === 0 ? "" : resolvedFinal.finalText;
        const narrationSegments = resolvedFinal.narrationSegments;
        const normalizedStopReason =
          typeof promptRes.stopReason === "string" && promptRes.stopReason.trim().length > 0
            ? promptRes.stopReason.trim().slice(0, 128)
            : undefined;
        closeDanglingToolCalls(
          turnCtx,
          promptRes.stopReason === "cancelled" || Boolean(opts.signal?.aborted),
        );
        opts.onEvent({
          type: "done",
          finalText,
          ...(narrationSegments && narrationSegments.length > 0 ? { narrationSegments } : {}),
          nativeSessionRef: sessionId,
          ...(normalizedStopReason ? { stopReason: normalizedStopReason } : {}),
        });

        return {
          stopReason: promptRes.stopReason,
          finalText,
          ...(narrationSegments && narrationSegments.length > 0 ? { narrationSegments } : {}),
          sessionId,
          capabilities: activeEntry.capabilities,
          pid: activeEntry.pid,
          resumed,
          usage,
          mutatingToolCalls: turnCtx.mutatingToolCallIds.size,
          nativeCapabilities: this.buildSessionNativeSnapshot(activeEntry, sessionId),
        };
      } catch (err) {
        stopSubagentTranscriptPoller(turnCtx);
        const abortSettleNow = Date.now();
        const openSubagentStatus: "cancelled" | "error" = opts.signal?.aborted
          ? "cancelled"
          : "error";
        for (const sub of turnCtx.subagentsById.values()) {
          if (sub.doneEmitted) continue;
          emitSubagentDoneEvent(turnCtx, sub, {
            status: openSubagentStatus,
            completedAt: abortSettleNow,
          });
        }
        closeDanglingToolCalls(turnCtx, true);
        if (opts.signal?.aborted && turnFailedTransport) {
          const finalText = turnCtx.textChunks.join("");
          emitCancelledDone(finalText, sessionId);
          return {
            stopReason: "cancelled",
            finalText,
            sessionId,
            capabilities: activeEntry.capabilities,
            pid: activeEntry.pid,
            resumed,
            mutatingToolCalls: turnCtx.mutatingToolCallIds.size,
          };
        }
        const partialText = sanitizeErrorPartialText(turnCtx.textChunks.join(""));
        const turnErr =
          err instanceof AcpTurnError
            ? err.partialText !== undefined || partialText === undefined
              ? err
              : new AcpTurnError(
                  err.cause ?? err,
                  err.classified,
                  err.mutatingToolCalls,
                  partialText,
                )
            : new AcpTurnError(
                err,
                classifyProviderError(err, {
                  stderr: activeEntry.stderrBuf,
                  aborted: opts.signal?.aborted,
                  exitCode: activeEntry.child.exitCode,
                  signalCode: activeEntry.child.signalCode,
                  provider: this.config.id,
                }),
                turnCtx.mutatingToolCallIds.size,
                partialText,
              );
        if (
          !activeEntry.alive ||
          activeEntry.conn.signal.aborted ||
          activeEntry.child.exitCode !== null ||
          activeEntry.child.signalCode !== null ||
          turnErr.classified.errorClass === "process_crash" ||
          turnErr.classified.errorClass === "provider_timeout"
        ) {
          turnFailedTransport = true;
        }
        throw turnErr;
      } finally {
        clearInactivityTimer();
        clearInterruptCancelGraceTimer();
        stopSubagentTranscriptPoller(turnCtx);
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        activeEntry.activeTurnsBySession.delete(sessionId);
        this.activeRuns.delete(runId);
      }
    } catch (err) {
      if (opts.signal?.aborted && err instanceof Error && err.name === "AbortError") {
        emitCancelledDone("", sessionId || opts.nativeSessionRef);
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry?.capabilities ?? { ...DEFAULT_CAPABILITIES },
          ...(entry?.pid !== undefined ? { pid: entry.pid } : {}),
          resumed: false,
        };
      }
      const transportDead = entry
        ? !entry.alive ||
          entry.conn.signal.aborted ||
          entry.child.exitCode !== null ||
          entry.child.signalCode !== null
        : false;
      if (err instanceof AcpTurnError) {
        if (
          transportDead ||
          err.classified.errorClass === "process_crash" ||
          err.classified.errorClass === "provider_timeout"
        ) {
          turnFailedTransport = true;
        }
        throw err;
      }
      const classified = classifyProviderError(err, {
        stderr: entry?.stderrBuf,
        aborted: opts.signal?.aborted,
        exitCode: entry?.child.exitCode,
        signalCode: entry?.child.signalCode,
        provider: this.config.id,
      });
      const effectiveClassified =
        err instanceof AcpSetupTimeoutError && !opts.signal?.aborted
          ? {
              ...classified,
              errorClass: "provider_timeout" as const,
              retryableForFailover: true,
            }
          : classified;
      if (
        transportDead ||
        err instanceof AcpSetupTimeoutError ||
        effectiveClassified.errorClass === "process_crash" ||
        effectiveClassified.errorClass === "provider_timeout"
      ) {
        turnFailedTransport = true;
      }
      throw new AcpTurnError(err, effectiveClassified, 0);
    } finally {
      if (entry) {
        const heldEntry = entry;
        heldEntry.inFlightCount = Math.max(0, heldEntry.inFlightCount - 1);
        heldEntry.lastUsedAt = Date.now();
        const processDead =
          !heldEntry.alive ||
          heldEntry.conn.signal.aborted ||
          heldEntry.child.exitCode !== null ||
          heldEntry.child.signalCode !== null;

        if (processDead) {
          await this.evictProcess(poolKey, heldEntry);
        } else if (turnFailedTransport || heldEntry.draining) {
          // Detach from pool so new turns spawn a clean process, but NEVER kill the child
          // while sibling concurrent sessions are still running on this warm process.
          heldEntry.draining = true;
          if (this.pool.get(poolKey) === heldEntry) {
            this.pool.delete(poolKey);
          }
          this.drainingEntries.add(heldEntry);
          if (heldEntry.inFlightCount === 0) {
            await this.evictProcess(poolKey, heldEntry);
          }
        } else if (heldEntry.inFlightCount === 0) {
          heldEntry.idleTimer = setTimeout(() => {
            if (heldEntry.inFlightCount === 0) {
              void this.evictProcess(poolKey, heldEntry);
            }
          }, this.idleTimeoutMs);
          heldEntry.idleTimer.unref?.();
        }
      }
    }
  }

  private async releaseTimedOutSetupEntry(
    poolKey: string,
    entry: WarmProcessEntry,
  ): Promise<void> {
    entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
    entry.lastUsedAt = Date.now();
    entry.draining = true;
    if (this.pool.get(poolKey) === entry) {
      this.pool.delete(poolKey);
    }
    this.drainingEntries.add(entry);
    if (entry.inFlightCount === 0) {
      await this.evictProcess(poolKey, entry);
    }
  }

  private async acquireWarmProcess(
    poolKey: string,
    opts: AcpRunTurnOptions,
    spawnArgs: string[],
    acquireOpts?: { skipWarmPool?: boolean },
  ): Promise<WarmProcessEntry> {
    const existing = this.pool.get(poolKey);
    if (
      existing &&
      !existing.draining &&
      existing.alive &&
      existing.child.exitCode === null &&
      existing.child.signalCode === null &&
      !existing.conn.signal.aborted
    ) {
      return existing;
    }
    if (existing) {
      if (existing.draining && existing.inFlightCount > 0) {
        this.pool.delete(poolKey);
        this.drainingEntries.add(existing);
      } else {
        await this.evictProcess(poolKey, existing);
      }
    }

    if (opts.signal?.aborted) {
      throw new Error(`ACP turn aborted before initialize for ${this.config.id}`);
    }

    let pending = this.pendingSpawns.get(poolKey);
    if (!pending) {
      const abortController = new AbortController();
      const waiters = new Set<symbol>();
      const record = {
        promise: null as unknown as Promise<WarmProcessEntry>,
        abortController,
        waiters,
      };
      record.promise = this.spawnWarmProcess(
        poolKey,
        opts.cwd,
        opts.sandbox,
        spawnArgs,
        abortController.signal,
        {
          permissionLevel: opts.permissionLevel,
          permissionMode: resolveEffectiveModeForSpawn(
            opts.permissionLevel,
            opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy,
            opts.permissionMode,
          ),
          acpPermissionPolicy:
            opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy,
          skipWarmPool: acquireOpts?.skipWarmPool === true,
        },
      ).finally(() => {
        if (this.pendingSpawns.get(poolKey) === record) {
          this.pendingSpawns.delete(poolKey);
        }
      });
      // Prevent unhandled rejection when last waiter aborts and spawn rejects asynchronously
      record.promise.catch(() => undefined);
      this.pendingSpawns.set(poolKey, record);
      pending = record;
    }

    const waiterId = Symbol("acp-spawn-waiter");
    pending.waiters.add(waiterId);

    if (!opts.signal) {
      try {
        return await pending.promise;
      } finally {
        pending.waiters.delete(waiterId);
      }
    }

    const callerSignal = opts.signal;
    let onCallerAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        pending.promise,
        new Promise<never>((_, reject) => {
          onCallerAbort = () => {
            pending!.waiters.delete(waiterId);
            // Only abort the shared initializing child when NO other concurrent caller is waiting
            if (pending!.waiters.size === 0) {
              pending!.abortController.abort();
            }
            reject(new Error(`ACP turn aborted during initialize for ${this.config.id}`));
          };
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          }
        }),
      ]);
    } finally {
      pending.waiters.delete(waiterId);
      if (onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  private applyInitializeResponseToEntry(
    entry: WarmProcessEntry,
    init: acp.InitializeResponse,
  ): void {
    const caps = init.agentCapabilities as Record<string, unknown> | undefined;
    const meta = (init as Record<string, unknown>)._meta as Record<string, unknown> | undefined;
    const steeringMeta = meta?.steering as { supported?: boolean } | undefined;
    const capsMeta = caps?._meta as Record<string, unknown> | undefined;
    const agyMeta = capsMeta?.antigravity as Record<string, unknown> | undefined;
    const agySysPrompt = agyMeta?.systemPrompt as Record<string, unknown> | undefined;
    const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
    const promptCaps = caps?.promptCapabilities as Record<string, unknown> | undefined;
    entry.capabilities = extractHonestCapabilities(init);
    entry.supportsNativeSystemPrompt = Boolean(sessCaps?.systemPrompt);
    entry.supportsAgyMetaSystemPrompt = agySysPrompt?.append === true;
    entry.supportsSessionResumeMethod = Boolean(sessCaps?.resume);
    entry.supportsSessionLoadMethod = Boolean(caps?.loadSession);
    entry.supportsSessionForkMethod = Boolean(sessCaps?.fork);
    entry.supportsImagePrompt = Boolean(promptCaps?.image);
    entry.supportsMetaSteeringRequest = Boolean(steeringMeta?.supported);
    entry.supportsSessionSteerNotification = Boolean(sessCaps?.steer);
  }

  private async spawnWarmProcess(
    poolKey: string,
    cwd: string,
    sandbox: SandboxSpec | null | undefined,
    spawnArgs: string[],
    spawnAbortSignal: AbortSignal,
    warmOpts?: {
      permissionLevel?: PermissionLevel;
      permissionMode?: SessionPermissionMode;
      acpPermissionPolicy?: AcpPermissionPolicy;
      skipWarmPool?: boolean;
    },
  ): Promise<WarmProcessEntry> {
    // Enforce max warm pool size by evicting oldest idle entry
    if (this.pool.size >= this.maxWarmProcesses) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.pool.entries()) {
        if (v.inFlightCount === 0 && v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        const victim = this.pool.get(oldestKey);
        if (victim) await this.evictProcess(oldestKey, victim);
      }
    }

    const effectiveAcpPolicy: AcpPermissionPolicy | undefined =
      warmOpts?.acpPermissionPolicy ?? this.config.acpPermissionPolicy;
    const effectiveMode = resolveEffectiveModeForSpawn(
      warmOpts?.permissionLevel,
      effectiveAcpPolicy,
      warmOpts?.permissionMode,
    );
    const spawnExtraEnv = resolveEffectiveSpawnEnv(
      this.config,
      warmOpts?.permissionLevel,
      effectiveAcpPolicy,
      { permissionMode: effectiveMode, useSandbox: Boolean(sandbox) },
    );
    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...spawnExtraEnv },
    });
    const effectiveSandbox = enrichSandboxSpecForCwd(
      sandbox,
      cwd,
      this.config.sandboxAllowReadDirs,
      cleanEnv,
    );

    // Fast path: reuse an already-`initialize`d live handle from the optional AcpWarmPool
    // (skipping external CLI cold spawn + `initialize` handshake completely).
    if (this.warmPool?.isEnabled && !warmOpts?.skipWarmPool && !spawnAbortSignal.aborted) {
      const envFingerprint = computeEnvFingerprint({
        command: this.config.command,
        args: spawnArgs,
        env: cleanEnv,
        sandbox: effectiveSandbox,
        permissionLevel: warmOpts?.permissionLevel,
        permissionMode: effectiveMode,
        acpPermissionPolicy: effectiveAcpPolicy,
      });
      const exactKey: AcpWarmPoolKey = {
        providerId: this.config.id,
        cwdHashOrNeutral: computeCwdHashOrNeutral(cwd),
        envFingerprint,
      };
      let warmHandle = this.warmPool.acquire(exactKey);
      if (!warmHandle && !sandbox) {
        warmHandle = this.warmPool.acquire({
          providerId: this.config.id,
          cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY,
          envFingerprint,
        });
      }
      if (warmHandle) {
        const warmEntry: WarmProcessEntry = {
          key: poolKey,
          cwd: warmHandle.cwd,
          permissionLevel: warmOpts?.permissionLevel,
          child: warmHandle.child,
          pid: warmHandle.pid,
          childClosed: warmHandle.childClosed,
          cleanupSandbox: warmHandle.cleanupSandbox,
          conn: warmHandle.conn,
          warmHandle,
          capabilities: { ...DEFAULT_CAPABILITIES },
          supportsNativeSystemPrompt: false,
          supportsAgyMetaSystemPrompt: false,
          supportsSessionResumeMethod: false,
          supportsSessionLoadMethod: false,
          supportsSessionForkMethod: false,
          supportsImagePrompt: false,
          supportsMetaSteeringRequest: false,
          supportsSessionSteerNotification: false,
          stderrBuf: warmHandle.getStderrBuf(),
          knownSessions: new Set(),
          sessionHubMcpUrls: new Map(),
          sessionConfigOptions: new Map(),
          sessionModes: new Map(),
          sessionAvailableCommands: new Map(),
          sessionGoalState: new Map(),
          appliedOptions: new Map(),
          appliedModes: new Map(),
          appliedExtraConfigOptions: new Map(),
          systemPromptAppliedSessions: new Set(),
          activeTurnsBySession: new Map(),
          inFlightCount: 0,
          idleTimer: null,
          lastUsedAt: Date.now(),
          alive: true,
          draining: false,
        };
        warmHandle.child.stderr.on("data", (d: Buffer) => {
          warmEntry.stderrBuf = (warmEntry.stderrBuf + d.toString("utf-8")).slice(-2000);
        });
        warmHandle.attachRouter(this.createClientRouterForEntry(warmEntry));
        warmHandle.child.once("exit", () => {
          warmEntry.alive = false;
          if (this.pool.get(poolKey) === warmEntry) {
            this.pool.delete(poolKey);
          }
          this.drainingEntries.delete(warmEntry);
        });
        void warmHandle.conn.closed.finally(() => {
          warmEntry.alive = false;
        });
        this.applyInitializeResponseToEntry(warmEntry, warmHandle.initResponse);
        this.pool.set(poolKey, warmEntry);
        return warmEntry;
      }
    }

    const runnable = resolveRunnableProviderCommand(this.config.command, spawnArgs, { cwd });
    const prepared = effectiveSandbox
      ? prepareSandboxedCommand(runnable.command, runnable.args, effectiveSandbox)
      : {
          executable: runnable.command,
          args: runnable.args,
          cleanup: () => undefined,
          sandboxed: false,
        };

    let sandboxCleaned = false;
    const cleanupSandboxOnce = () => {
      if (sandboxCleaned) return;
      sandboxCleaned = true;
      prepared.cleanup();
    };

    const formatSpawnError = (err: unknown): Error => {
      const raw = err instanceof Error ? err : new Error(String(err));
      const code = (raw as NodeJS.ErrnoException).code;
      const wrapped = new Error(
        `Failed to spawn ACP provider "${this.config.id}" (${prepared.executable}): ${raw.message}`,
        { cause: raw },
      );
      if (code) {
        (wrapped as NodeJS.ErrnoException).code = code;
      }
      return wrapped;
    };

    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawn(prepared.executable, prepared.args, {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      });
    } catch (err) {
      cleanupSandboxOnce();
      throw formatSpawnError(err);
    }

    let spawnError: Error | null = null;
    let rejectOnSpawnError: ((err: Error) => void) | undefined;
    const spawnErrorPromise = new Promise<never>((_, reject) => {
      rejectOnSpawnError = reject;
    });
    // Prevent unhandled rejection if spawnErrorPromise rejects after initialize settles
    spawnErrorPromise.catch(() => undefined);

    let resolveChildClosed!: () => void;
    const childClosed = new Promise<void>((resolveClosed) => {
      resolveChildClosed = resolveClosed;
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveClosed();
      } else {
        child.once("close", () => resolveClosed());
      }
    });

    let entryRef: WarmProcessEntry | null = null;
    let initialized = false;

    // Immediately attach child error listener so missing binaries (ENOENT/EACCES) fail only this turn instead of crashing NodeAgent
    child.on("error", (err) => {
      const formatted = formatSpawnError(err);
      if (!spawnError) {
        spawnError = formatted;
      }
      if (entryRef) {
        entryRef.alive = false;
        if (this.pool.get(poolKey) === entryRef) {
          this.pool.delete(poolKey);
        }
        this.drainingEntries.delete(entryRef);
      }
      resolveChildClosed();
      rejectOnSpawnError?.(formatted);
      if (initialized) {
        cleanupSandboxOnce();
      }
    });

    // Guard stdio streams against EPIPE/EOF errors if the process fails to spawn or exits abruptly
    child.stdin.on("error", () => undefined);
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);

    const entry: WarmProcessEntry = {
      key: poolKey,
      cwd: resolve(cwd),
      permissionLevel: warmOpts?.permissionLevel,
      child,
      pid: child.pid,
      childClosed,
      cleanupSandbox: cleanupSandboxOnce,
      conn: null as unknown as acp.ClientConnection,
      capabilities: { ...DEFAULT_CAPABILITIES },
      supportsNativeSystemPrompt: false,
      supportsAgyMetaSystemPrompt: false,
      supportsSessionResumeMethod: false,
      supportsSessionLoadMethod: false,
      supportsSessionForkMethod: false,
      supportsImagePrompt: false,
      supportsMetaSteeringRequest: false,
      supportsSessionSteerNotification: false,
      stderrBuf: "",
      knownSessions: new Set(),
      sessionHubMcpUrls: new Map(),
      sessionConfigOptions: new Map(),
      sessionModes: new Map(),
      sessionAvailableCommands: new Map(),
      sessionGoalState: new Map(),
      appliedOptions: new Map(),
      appliedModes: new Map(),
      appliedExtraConfigOptions: new Map(),
      systemPromptAppliedSessions: new Set(),
      activeTurnsBySession: new Map(),
      inFlightCount: 0,
      idleTimer: null,
      lastUsedAt: Date.now(),
      alive: true,
      draining: false,
    };
    entryRef = entry;

    child.stderr.on("data", (d: Buffer) => {
      entry.stderrBuf = (entry.stderrBuf + d.toString("utf-8")).slice(-2000);
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const router = this.createClientRouterForEntry(entry);
    const clientApp = acp
      .client({ name: "nous-node-agent" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) =>
        router.onRequestPermission
          ? await router.onRequestPermission(ctx)
          : { outcome: { outcome: "cancelled" as const } },
      )
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        await router.onSessionUpdate?.(ctx);
      })
      .onNotification(acp.methods.client.auth.statusUpdate, async (ctx) => {
        await router.onAuthStatusUpdate?.(ctx);
      })
      .onNotification(
        "quota/status_update",
        (raw: unknown) => raw,
        async (ctx) => {
          await router.onQuotaStatusUpdate?.(ctx);
        },
      )
      .onNotification("*", async (ctx) => {
        await router.onWildcardNotification?.(ctx);
      });

    const conn = clientApp.connect(stream);
    entry.conn = conn;

    child.once("exit", () => {
      entry.alive = false;
      if (this.pool.get(poolKey) === entry) {
        this.pool.delete(poolKey);
      }
      this.drainingEntries.delete(entry);
    });
    void conn.closed.finally(() => {
      entry.alive = false;
    });

    if (spawnError) {
      await this.evictProcess(poolKey, entry);
      throw spawnError;
    }

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    let onInitAbort: (() => void) | undefined;
    const initRequest = conn.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      // Honest capability advertisement: agent CLI executes file/shell tools inside its own sandbox.
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        plan: {},
      },
      clientInfo: { name: "nous-node-agent", version: "0.9.0" },
    });
    // Prevent unhandled rejection when spawnErrorPromise, abort, or timeout settles Promise.race first
    initRequest.catch(() => undefined);
    try {
      const init = await Promise.race([
        initRequest,
        spawnErrorPromise,
        new Promise<never>((_, reject) => {
          initTimer = setTimeout(
            () =>
              reject(
                new Error(
                  `ACP initialize timeout (${this.initTimeoutMs}ms) for ${this.config.id}: ${entry.stderrBuf}`,
                ),
              ),
            this.initTimeoutMs,
          );
          onInitAbort = () => {
            reject(new Error(`ACP turn aborted during initialize for ${this.config.id}`));
          };
          if (spawnAbortSignal.aborted) {
            onInitAbort();
          } else {
            spawnAbortSignal.addEventListener("abort", onInitAbort, { once: true });
          }
        }),
      ]).finally(() => {
        if (initTimer) clearTimeout(initTimer);
        if (onInitAbort) spawnAbortSignal.removeEventListener("abort", onInitAbort);
      });

      this.applyInitializeResponseToEntry(entry, init);

      initialized = true;
      this.pool.set(poolKey, entry);
      return entry;
    } catch (err) {
      await this.evictProcess(poolKey, entry);
      throw spawnError ?? err;
    }
  }

  private createClientRouterForEntry(entry: WarmProcessEntry): WarmAcpClientRouter {
    const emitExtensionToTurns = (
      sessionIdHint: string | undefined,
      payload: AcpExtensionEventPayload,
    ) => {
      const evt: CanonicalTurnEvent = { type: "acp_extension", ...payload };
      if (sessionIdHint) {
        const target = entry.activeTurnsBySession.get(sessionIdHint);
        if (target) {
          target.onEvent(evt);
          return;
        }
      }
      for (const activeTurn of entry.activeTurnsBySession.values()) {
        activeTurn.onEvent(evt);
      }
    };

    return {
      onRequestPermission: async (ctx) => {
        const p = ctx.params;
        const turn = entry.activeTurnsBySession.get(p.sessionId);
        turn?.genTimer.pauseForExternalWait(Date.now());
        if (turn) {
          turn.pendingApprovalCount += 1;
          turn.onApprovalPauseChanged?.();
        }
        const rawLocations = p.toolCall.locations;
        const locations = Array.isArray(rawLocations)
          ? rawLocations
              .filter(
                (loc): loc is { path: string; line?: number | null } =>
                  Boolean(
                    loc &&
                      typeof loc === "object" &&
                      typeof loc.path === "string" &&
                      loc.path.trim().length > 0,
                  ),
              )
              .map((loc) => ({
                path: loc.path.trim(),
                ...(typeof loc.line === "number"
                  ? { line: loc.line }
                  : loc.line === null
                    ? { line: null }
                    : {}),
              }))
          : undefined;
        let decision: ApprovalDecision;
        try {
          decision = turn?.onApprovalRequest
            ? await turn.onApprovalRequest({
                toolCallId: p.toolCall.toolCallId,
                title: p.toolCall.title ?? "Tool call",
                kind: p.toolCall.kind ?? undefined,
                rawInput: p.toolCall.rawInput,
                ...(locations && locations.length > 0 ? { locations } : {}),
                options: p.options.map((o) => ({
                  optionId: o.optionId,
                  name: o.name,
                  kind: o.kind,
                })),
              })
            : "reject";
        } finally {
          if (turn) {
            turn.pendingApprovalCount = Math.max(0, turn.pendingApprovalCount - 1);
            turn.onApprovalPauseChanged?.();
          }
        }

        if (turn && decision === "reject") {
          turn.hadPermissionRejection = true;
        }

        const optionId = mapDecisionToAcpOption(
          decision,
          p.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
          { providerFamily: resolveProviderFamily(this.config) },
        );
        if (!optionId) {
          if (turn) {
            turn.hadPermissionRejection = true;
          }
          return { outcome: { outcome: "cancelled" } };
        }
        return { outcome: { outcome: "selected", optionId } };
      },
      onSessionUpdate: async (ctx) => {
        const { sessionId, update: u } = ctx.params;
        const activeTurn = entry.activeTurnsBySession.get(sessionId);
        activeTurn?.onActivity?.();
        const rawUpdate = u as unknown as Record<string, unknown>;
        if (u.sessionUpdate === "config_option_update") {
          this.recordSessionConfigOptions(entry, sessionId, u.configOptions);
          return;
        }
        if (u.sessionUpdate === "available_commands_update") {
          this.recordSessionAvailableCommands(entry, sessionId, rawUpdate.availableCommands);
          return;
        }
        if (u.sessionUpdate === "current_mode_update") {
          this.recordSessionCurrentMode(
            entry,
            sessionId,
            typeof rawUpdate.currentModeId === "string" ? rawUpdate.currentModeId : null,
          );
          return;
        }
        const goalState = extractGoalStateFromUpdate(rawUpdate);
        if (goalState) {
          this.recordSessionGoalState(entry, sessionId, goalState);
          return;
        }
        const turn = activeTurn;
        if (!turn) return;

        // Parse standardized `_meta.nousCollab` (`CollabAcpWireEnvelopeSchema`) from ACP `session/update`
        const rawParamsMeta =
          (ctx.params as unknown as Record<string, unknown>)?._meta &&
          typeof (ctx.params as unknown as Record<string, unknown>)._meta === "object" &&
          !Array.isArray((ctx.params as unknown as Record<string, unknown>)._meta)
            ? ((ctx.params as unknown as Record<string, unknown>)._meta as Record<string, unknown>)
            : null;
        const rawUpdateMeta =
          rawUpdate._meta && typeof rawUpdate._meta === "object" && !Array.isArray(rawUpdate._meta)
            ? (rawUpdate._meta as Record<string, unknown>)
            : null;
        const rawNousCollab = rawUpdateMeta?.nousCollab ?? rawParamsMeta?.nousCollab;
        if (rawNousCollab !== undefined) {
          const parsedCollab = CollabAcpWireEnvelopeSchema.safeParse(rawNousCollab);
          if (parsedCollab.success) {
            turn.onEvent({
              type: "collab_room_event",
              roomId: parsedCollab.data.roomId,
              event: parsedCollab.data.event,
            });
            if (u.sessionUpdate === "session_info_update") {
              return;
            }
          }
        }

        const emitFallbackPlanIfApplicable = (
          toolCallId: string,
          name: string | null | undefined,
          title: string | null | undefined,
          rawInput: unknown,
        ) => {
          if (turn.hasNativePlan || rawInput === undefined || rawInput === null) return;
          const planEvent = extractPlanUpdateFromToolCall({ name, title, rawInput });
          if (!planEvent) return;
          const sig = JSON.stringify(planEvent.entries);
          if (turn.lastToolPlanSignatureByCallId.get(toolCallId) === sig) return;
          turn.lastToolPlanSignatureByCallId.set(toolCallId, sig);
          turn.onEvent(planEvent);
        };

        const finalizeToolCall = (params: {
          toolCallId: string;
          status: "completed" | "failed";
          now: number;
          rawOutput?: unknown;
          content?: unknown;
          effName?: string;
          effTitle?: string;
          effCategory: ToolCategory;
          effRawInput?: unknown;
          trackedChildMeta?: { isSubagentTool: boolean; subagentId: string; subagentRole?: string };
          immediateZeroDuration?: boolean;
        }) => {
          const {
            toolCallId,
            status,
            now,
            rawOutput,
            content,
            effName,
            effTitle,
            effCategory,
            effRawInput,
            trackedChildMeta,
            immediateZeroDuration,
          } = params;
          if (turn.closedToolCallIds.has(toolCallId)) return;
          turn.closedToolCallIds.add(toolCallId);
          turn.openClientScheduleTimers.delete(toolCallId);
          const started = turn.toolStartTimes.get(toolCallId) ?? now;
          turn.toolStartTimes.delete(toolCallId);
          turn.toolNamesByCallId.delete(toolCallId);
          turn.toolSubagentMetaByCallId.delete(toolCallId);
          turn.onToolStateChanged?.();

          const durationMs = immediateZeroDuration ? 0 : Math.max(0, now - started);
          const extractedOutput = extractToolCallUpdateOutput({ rawOutput, content });
          const formattedOutput = formatToolCallOutputString(extractedOutput);
          const isSubagentTool = Boolean(trackedChildMeta?.isSubagentTool);

          let resolvedSubagentId = trackedChildMeta?.subagentId;
          let resolvedSubagentRole =
            trackedChildMeta?.subagentRole ??
            (resolvedSubagentId ? turn.subagentsById.get(resolvedSubagentId)?.role : undefined);

          // Update live stats & check for immediate subagent report-back (send_message -> parent)
          if (isSubagentTool && resolvedSubagentId) {
            const state = turn.subagentsById.get(resolvedSubagentId);
            if (state) {
              const prevHighErr = computeSubagentHighErrorRate(
                state.stepCount,
                state.errorCount,
                state.maxConsecutiveErrors,
              );
              state.lastActivityAt = now;
              state.stepCount += 1;
              if (status === "failed") {
                state.errorCount += 1;
                state.consecutiveErrorCount += 1;
                if (state.consecutiveErrorCount > state.maxConsecutiveErrors) {
                  state.maxConsecutiveErrors = state.consecutiveErrorCount;
                }
                const grp = classifySubagentErrorGroup(effName ?? effTitle, formattedOutput);
                const existingGrp = state.errorGroups.get(grp.key);
                if (existingGrp) {
                  existingGrp.count += 1;
                  if (!existingGrp.sampleMessage && grp.sampleMessage) {
                    existingGrp.sampleMessage = grp.sampleMessage;
                  }
                } else {
                  state.errorGroups.set(grp.key, {
                    key: grp.key,
                    ...(grp.toolName ? { toolName: grp.toolName } : {}),
                    count: 1,
                    ...(grp.sampleMessage ? { sampleMessage: grp.sampleMessage } : {}),
                  });
                }
              } else {
                state.successCount += 1;
                state.consecutiveErrorCount = 0;
              }

              // Trigger #1: subagent calls `send_message` to report back to parent
              if (status === "completed" && isSendMessageTool(effName, effTitle)) {
                const inputRec = tryParseJsonRecord(effRawInput);
                const recipient = pickNonEmptyString(inputRec, ["Recipient", "recipient", "to"]);
                const isPeerSubagent = Boolean(recipient && turn.subagentsById.has(recipient));
                const rawMsgText = pickNonEmptyString(inputRec, ["Message", "message", "content", "text"]);
                const msgText = rawMsgText ? unwrapJsonQuotedString(rawMsgText).trim() : undefined;
                if (!isPeerSubagent && msgText) {
                  pollSubagentTranscripts(turn, { subagentId: state.subagentId, flushFinal: true });
                  const report = extractSubagentReportAndSummary(msgText);
                  state.reportedBack = true;
                  if (
                    report.finalReport &&
                    state.lastEmittedMessageText !== report.finalReport
                  ) {
                    state.lastEmittedMessageText = report.finalReport;
                    turn.onEvent({
                      type: "subagent_message",
                      subagentId: state.subagentId,
                      text: report.finalReport,
                      role: "assistant",
                      isFinalReport: true,
                      createdAt: now,
                    });
                  }
                  emitSubagentDoneEvent(turn, state, {
                    status: "completed",
                    completedAt: now,
                    ...(report.summaryPreview ? { summaryPreview: report.summaryPreview } : {}),
                    ...(report.finalReport ? { finalReport: report.finalReport } : {}),
                  });
                }
              }

              if (!state.doneEmitted) {
                const nextHighErr = computeSubagentHighErrorRate(
                  state.stepCount,
                  state.errorCount,
                  state.maxConsecutiveErrors,
                );
                const hitErrorMilestone =
                  status === "failed" &&
                  (state.consecutiveErrorCount === 3 ||
                    state.consecutiveErrorCount === 5 ||
                    (!prevHighErr && nextHighErr));
                emitSubagentProgressIfDue(turn, state, now, hitErrorMilestone);
              }
            }
          }

          // Trigger #2: parent calls `manage_subagents(list | kill | kill_all)`
          if (!isSubagentTool && status === "completed" && isManageSubagentsTool(effName, effTitle)) {
            for (const sub of turn.subagentsById.values()) {
              if (!sub.doneEmitted) {
                ensureSubagentTranscriptReader(turn, sub);
              }
            }
            pollSubagentTranscripts(turn, { flushFinal: true });
            const inputRec = tryParseJsonRecord(effRawInput);
            const action = pickNonEmptyString(inputRec, ["Action", "action"])?.toLowerCase();
            if (action === "kill" || action === "kill_all") {
              const targetIds =
                action === "kill_all"
                  ? [...turn.subagentsById.keys()]
                  : (extractStringArrayField(inputRec, [
                      "ConversationIds",
                      "conversationIds",
                      "subagentIds",
                      "ids",
                    ]) ?? []);
              for (const tid of targetIds) {
                const sub = turn.subagentsById.get(tid);
                if (!sub || sub.doneEmitted) continue;
                emitSubagentDoneEvent(turn, sub, {
                  status: sub.reportedBack ? "completed" : "cancelled",
                  completedAt: now,
                });
              }
            } else if (action === "list") {
              const reportedStates = parseManageSubagentsListStates(extractedOutput);
              for (const item of reportedStates) {
                const sub = turn.subagentsById.get(item.subagentId);
                if (!sub || sub.doneEmitted) continue;
                const report = item.summary ? extractSubagentReportAndSummary(item.summary) : {};
                emitSubagentDoneEvent(turn, sub, {
                  status: item.status,
                  completedAt: sub.lastActivityAt > sub.startedAt ? sub.lastActivityAt : now,
                  ...(report.summaryPreview ? { summaryPreview: report.summaryPreview } : {}),
                  ...(report.finalReport ? { finalReport: report.finalReport } : {}),
                });
              }
            }
          }

          // Trigger #3: AGY native `swarm` tool call -> hydrate `.system_generated/swarm/`
          // (`members.json`, `plan.json`, `board.jsonl`) even when ACP `tool_call_update` omits worker IDs (`output: "{}"`)
          if (!isSubagentTool) {
            const swarmToolInfo = isAgySwarmToolCall(effName, effTitle, effRawInput);
            if (swarmToolInfo.isSwarm) {
              turn.swarmToolInvoked = true;
              turn.swarmActive = true;
              try {
                pollAgySwarm(turn, { flushFinal: false });
              } catch {
                // Never allow swarm filesystem errors to break tool completion
              }
              if (hasActiveSwarmWork(turn)) {
                ensureSubagentPollerRunning(turn);
              }
            }
          }

          const spawnMeta = !isSubagentTool
            ? turn.subagentSpawnByParentCallId.get(toolCallId)
            : undefined;
          if (spawnMeta) {
            const outputMeta = extractSubagentOutputMeta(extractedOutput);
            const subId =
              outputMeta.subagentId ??
              spawnMeta.subagentId ??
              (!spawnMeta.isAsyncLauncher ? toolCallId : undefined);
            if (subId) {
              spawnMeta.subagentId = subId;
              const unlinkedIdx = turn.unlinkedPendingSpawns.findIndex(
                (entry) => entry.callId === toolCallId,
              );
              if (unlinkedIdx >= 0) {
                turn.unlinkedPendingSpawns.splice(unlinkedIdx, 1);
              }
              resolvedSubagentId = subId;
              const existing = turn.subagentsById.get(subId);
              const hadRoleBefore = Boolean(existing?.role);
              const hadWorkspacesBefore = Boolean(existing?.workspaceUris?.length);
              const state =
                existing ??
                createTrackedSubagentState({
                  subagentId: subId,
                  parentCallId: toolCallId,
                  ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                  ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                  ...(spawnMeta.model ? { model: spawnMeta.model } : {}),
                  ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                  ...(spawnMeta.prompt ? { prompt: spawnMeta.prompt } : {}),
                  ...(outputMeta.workspaceUris ? { workspaceUris: outputMeta.workspaceUris } : {}),
                  ...(outputMeta.logAbsoluteUri ? { logAbsoluteUri: outputMeta.logAbsoluteUri } : {}),
                  startedAt: spawnMeta.startedAt,
                  isAsyncLauncher: spawnMeta.isAsyncLauncher,
                });
              if (existing) {
                state.parentCallId = state.parentCallId ?? toolCallId;
                if (spawnMeta.role) state.role = spawnMeta.role;
                if (spawnMeta.agentType) state.agentType = spawnMeta.agentType;
                if (spawnMeta.model) state.model = spawnMeta.model;
                if (spawnMeta.promptPreview) state.promptPreview = spawnMeta.promptPreview;
                if (spawnMeta.prompt) state.prompt = spawnMeta.prompt;
                if (outputMeta.workspaceUris && outputMeta.workspaceUris.length > 0) {
                  state.workspaceUris = [...outputMeta.workspaceUris];
                }
                if (outputMeta.logAbsoluteUri) state.logAbsoluteUri = outputMeta.logAbsoluteUri;
                if (spawnMeta.startedAt < state.startedAt) state.startedAt = spawnMeta.startedAt;
              }
              turn.subagentsById.set(subId, state);
              resolvedSubagentRole = state.role;

              if (
                !state.spawnEmitted ||
                (!hadRoleBefore && Boolean(state.role)) ||
                (!hadWorkspacesBefore && Boolean(state.workspaceUris?.length))
              ) {
                emitSubagentSpawnEvent(turn, state);
              }

              if (!state.doneEmitted) {
                ensureSubagentTranscriptReader(turn, state);
              }

              if ((!spawnMeta.isAsyncLauncher || status === "failed") && !state.doneEmitted) {
                const report = extractSubagentReportAndSummary(extractedOutput);
                emitSubagentDoneEvent(turn, state, {
                  status: status === "failed" ? "error" : "completed",
                  completedAt: now,
                  ...(report.summaryPreview ? { summaryPreview: report.summaryPreview } : {}),
                  ...(report.finalReport ? { finalReport: report.finalReport } : {}),
                  ...(status === "failed" && formattedOutput && formattedOutput !== "{}"
                    ? { errorMessage: formattedOutput.slice(0, 2000) }
                    : {}),
                });
              }
            } else if (status === "failed") {
              // Drop failed unlinked launch so watchdog does not wait on a spawn that never started
              const failedIdx = turn.unlinkedPendingSpawns.findIndex(
                (entry) => entry.callId === toolCallId,
              );
              if (failedIdx >= 0) {
                turn.unlinkedPendingSpawns.splice(failedIdx, 1);
              }
            } else if (spawnMeta.isAsyncLauncher) {
              // AGY `invoke_subagent` omits `rawOutput` (`output: "{}"`) on the ACP wire while
              // persisting `Created the following subagent: { "conversationId", "logAbsoluteUri" }`
              // into the parent session's local `transcript_full.jsonl`. Hydrate immediately when
              // already flushed, and keep the poller running for delayed writes.
              try {
                pollAgyParentSubagentSpawns(turn);
              } catch {
                // ignore parent transcript hydration error
              }
              if (spawnMeta.subagentId) {
                resolvedSubagentId = spawnMeta.subagentId;
                resolvedSubagentRole =
                  turn.subagentsById.get(spawnMeta.subagentId)?.role ?? spawnMeta.role;
              }
              if (hasPendingUnlinkedAsyncSubagents(turn)) {
                ensureSubagentPollerRunning(turn);
              }
            }
          }

          const delegationOutputMeta =
            !isSubagentTool && !spawnMeta
              ? extractDelegationMetaFromToolOutput(extractedOutput, {
                  toolName: effName,
                  toolTitle: effTitle,
                  toolCategory: effCategory,
                  currentSessionId: turn.hubSessionId,
                })
              : {};
          turn.onEvent({
            type: "tool_end",
            callId: toolCallId,
            output: formattedOutput,
            isError: status === "failed",
            durationMs,
            toolCategory: effCategory,
            ...(delegationOutputMeta.delegatedSessionId
              ? { delegatedSessionId: delegationOutputMeta.delegatedSessionId }
              : {}),
            ...(delegationOutputMeta.batchId ? { batchId: delegationOutputMeta.batchId } : {}),
            ...(isSubagentTool ? { isSubagentTool: true } : {}),
            ...(resolvedSubagentId ? { subagentId: resolvedSubagentId } : {}),
            ...(resolvedSubagentRole ? { subagentRole: resolvedSubagentRole } : {}),
          });
          turn.onToolStateChanged?.();
        };

        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            if (u.content.type === "text") {
              const rawChunk = u as unknown as Record<string, unknown>;
              const chunkMeta =
                rawChunk._meta && typeof rawChunk._meta === "object" && !Array.isArray(rawChunk._meta)
                  ? (rawChunk._meta as Record<string, unknown>)
                  : null;
              const chunkSubId =
                pickNonEmptyString(rawChunk, ["subagentId", "subagent_id", "parentToolUseId", "parent_tool_use_id"]) ??
                pickNonEmptyString(chunkMeta, ["subagentId", "subagent_id", "parentToolUseId", "parent_tool_use_id", "AIR_SUBAGENT_KEY"]);
              if (chunkSubId && chunkSubId !== turn.sessionId) {
                const subText = u.content.text.trim();
                if (subText) {
                  const subState = turn.subagentsById.get(chunkSubId);
                  if (subState) {
                    subState.lastActivityAt = Date.now();
                    subState.lastEmittedMessageText = subText.slice(0, 24_000);
                  }
                  turn.subagentActivitySeq += 1;
                  turn.onEvent({
                    type: "subagent_message",
                    subagentId: chunkSubId,
                    text: subText.slice(0, 24_000),
                    role: "assistant",
                    createdAt: Date.now(),
                  });
                }
                break;
              }
              if (u.content.text.length > 0) {
                turn.genTimer.onTokenDelta(Date.now());
              }
              turn.textChunks.push(u.content.text);
              turn.postToolTextChunks.push(u.content.text);
              turn.trailingTextChunks.push(u.content.text);
              turn.onEvent({ type: "text_delta", text: u.content.text });
            }
            break;
          case "agent_thought_chunk":
            if (u.content.type === "text") {
              const rawChunk = u as unknown as Record<string, unknown>;
              const chunkMeta =
                rawChunk._meta && typeof rawChunk._meta === "object" && !Array.isArray(rawChunk._meta)
                  ? (rawChunk._meta as Record<string, unknown>)
                  : null;
              const chunkSubId =
                pickNonEmptyString(rawChunk, ["subagentId", "subagent_id", "parentToolUseId", "parent_tool_use_id"]) ??
                pickNonEmptyString(chunkMeta, ["subagentId", "subagent_id", "parentToolUseId", "parent_tool_use_id", "AIR_SUBAGENT_KEY"]);
              if (chunkSubId && chunkSubId !== turn.sessionId) {
                const subThought = u.content.text.trim();
                if (subThought) {
                  const subState = turn.subagentsById.get(chunkSubId);
                  if (subState) {
                    subState.lastActivityAt = Date.now();
                    subState.thinkingPreview = subThought.replace(/\s+/g, " ").trim().slice(0, 400);
                    subState.lastEmittedThoughtText = subThought.slice(0, 8_000);
                  }
                  turn.subagentActivitySeq += 1;
                  turn.onEvent({
                    type: "subagent_thought",
                    subagentId: chunkSubId,
                    text: subThought.slice(0, 8_000),
                    createdAt: Date.now(),
                  });
                }
                break;
              }
              if (u.content.text.length > 0) {
                turn.genTimer.onTokenDelta(Date.now());
                turn.hasThinking = true;
              }
              turn.onEvent({ type: "thinking_delta", text: u.content.text });
            }
            break;
          case "plan": {
            turn.hasNativePlan = true;
            const entries = normalizePlanEntries(u.entries);
            turn.onEvent({
              type: "plan_update",
              entries,
              source: "acp",
            });
            break;
          }
          case "plan_update": {
            turn.hasNativePlan = true;
            const plan = u.plan;
            if (!plan) break;
            const planId = normalizePlanId(plan.planId);
            if (plan.type === "items") {
              const entries = normalizePlanEntries(plan.entries);
              turn.onEvent({
                type: "plan_update",
                ...(planId ? { planId } : {}),
                entries,
                source: "acp",
              });
            } else if (plan.type === "markdown") {
              const rawPlanRec = plan as Record<string, unknown>;
              const rawMd =
                typeof plan.content === "string"
                  ? plan.content
                  : typeof rawPlanRec.markdown === "string"
                    ? rawPlanRec.markdown
                    : "";
              const markdown =
                rawMd.trim().length > 0 ? rawMd.slice(0, MAX_PLAN_MARKDOWN_CHARS) : undefined;
              const entries = parseMarkdownPlanEntries(rawMd);
              turn.onEvent({
                type: "plan_update",
                ...(planId ? { planId } : {}),
                entries,
                ...(markdown ? { markdown } : {}),
                source: "acp",
              });
            }
            break;
          }
          case "plan_removed": {
            turn.hasNativePlan = true;
            const planId = normalizePlanId(u.planId);
            turn.onEvent({
              type: "plan_update",
              ...(planId ? { planId } : {}),
              entries: [],
              removed: true,
              source: "acp",
            });
            break;
          }
          case "tool_call": {
            const now = Date.now();
            turn.genTimer.pauseForExternalWait(now);
            const toolCategory = resolveAcpToolCategory(u.name, u.title, u.rawInput);
            const toolKind =
              typeof (u as Record<string, unknown>).kind === "string"
                ? String((u as Record<string, unknown>).kind)
                : undefined;
            const rawMeta = (u as Record<string, unknown>)._meta;
            if (isToolCallMutating({ name: u.name, title: u.title, toolCategory, kind: toolKind })) {
              turn.mutatingToolCallIds.add(u.toolCallId);
            }

            const swarmToolInfo = isAgySwarmToolCall(u.name, u.title, u.rawInput);
            if (swarmToolInfo.isSwarm) {
              turn.swarmToolInvoked = true;
              turn.swarmActive = true;
            }
            const isSpawnTool =
              isNativeSubagentSpawnTool(u.name, u.title, u.rawInput) ||
              (swarmToolInfo.isSwarm &&
                (!swarmToolInfo.action ||
                  swarmToolInfo.action === "add" ||
                  swarmToolInfo.action === "spawn"));
            const subagentChildCtx = extractSubagentMetaFromUpdateEnvelope(
              u.toolCallId,
              rawMeta,
              u.rawInput,
              turn.subagentSpawnByParentCallId,
              isSpawnTool,
            );

            let subagentRole: string | undefined;
            let subagentPromptPreview: string | undefined;
            let subagentId: string | undefined;
            let isSubagentTool = false;

            if (subagentChildCtx) {
              isSubagentTool = true;
              subagentId = subagentChildCtx.subagentId;
              let state = turn.subagentsById.get(subagentId);
              if (!state) {
                const fifo = linkFifoPendingSpawnIfAvailable(turn, subagentId);
                state = createTrackedSubagentState({
                  subagentId,
                  ...(fifo.parentCallId ? { parentCallId: fifo.parentCallId } : {}),
                  ...(fifo.meta?.role ?? subagentChildCtx.role
                    ? { role: fifo.meta?.role ?? subagentChildCtx.role }
                    : {}),
                  ...(fifo.meta?.agentType ? { agentType: fifo.meta.agentType } : {}),
                  ...(fifo.meta?.model ? { model: fifo.meta.model } : {}),
                  ...(fifo.meta?.promptPreview ? { promptPreview: fifo.meta.promptPreview } : {}),
                  ...(fifo.meta?.prompt ? { prompt: fifo.meta.prompt } : {}),
                  startedAt: fifo.meta?.startedAt ?? now,
                  isAsyncLauncher: fifo.meta?.isAsyncLauncher ?? true,
                });
                turn.subagentsById.set(subagentId, state);
              } else {
                if (!state.parentCallId) {
                  const fifo = linkFifoPendingSpawnIfAvailable(turn, subagentId, state);
                  if (fifo.linked && fifo.meta) {
                    state.parentCallId = fifo.parentCallId;
                    if (!state.role && fifo.meta.role) state.role = fifo.meta.role;
                    if (!state.agentType && fifo.meta.agentType) state.agentType = fifo.meta.agentType;
                    if (!state.model && fifo.meta.model) state.model = fifo.meta.model;
                    if (!state.promptPreview && fifo.meta.promptPreview) state.promptPreview = fifo.meta.promptPreview;
                    if (!state.prompt && fifo.meta.prompt) state.prompt = fifo.meta.prompt;
                    if (fifo.meta.startedAt < state.startedAt) state.startedAt = fifo.meta.startedAt;
                    emitSubagentSpawnEvent(turn, state);
                  }
                }
                if (!state.role && subagentChildCtx.role) {
                  state.role = subagentChildCtx.role;
                }
              }
              state.lastActivityAt = now;
              const actionText = formatSubagentCurrentAction(u.name, u.title, u.rawInput);
              if (actionText) state.currentAction = actionText;
              subagentRole = state.role;
              if (!state.spawnEmitted) {
                emitSubagentSpawnEvent(turn, state);
              }
              ensureSubagentTranscriptReader(turn, state);
              if (!state.doneEmitted) {
                emitSubagentProgressIfDue(turn, state, now, state.lastProgressEmittedAt === 0);
              }
              turn.toolSubagentMetaByCallId.set(u.toolCallId, {
                isSubagentTool: true,
                subagentId,
                ...(subagentRole ? { subagentRole } : {}),
              });
            } else if (isSpawnTool) {
              const spawnMeta = extractSubagentSpawnInputMeta(u.name, u.title, u.rawInput);
              const pendingMeta: PendingSubagentSpawnMeta = {
                ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                ...(spawnMeta.model ? { model: spawnMeta.model } : {}),
                ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                ...(spawnMeta.prompt ? { prompt: spawnMeta.prompt } : {}),
                isAsyncLauncher: spawnMeta.isAsyncLauncher,
                startedAt: spawnMeta.startedAt,
                ...(spawnMeta.explicitSubagentId ? { subagentId: spawnMeta.explicitSubagentId } : {}),
              };
              turn.subagentSpawnByParentCallId.set(u.toolCallId, pendingMeta);
              if (spawnMeta.isAsyncLauncher && !spawnMeta.explicitSubagentId) {
                turn.unlinkedPendingSpawns.push({ callId: u.toolCallId, meta: pendingMeta });
                // Backfill any already-discovered unlinked async subagent whose transcript arrived slightly ahead of this tool_call
                for (const existingSub of turn.subagentsById.values()) {
                  if (existingSub.parentCallId || !existingSub.isAsyncLauncher) continue;
                  const backfilled = linkFifoPendingSpawnIfAvailable(
                    turn,
                    existingSub.subagentId,
                    existingSub,
                    { allowFifoFallback: false },
                  );
                  if (backfilled.linked && backfilled.meta) {
                    existingSub.parentCallId = backfilled.parentCallId;
                    if (!existingSub.role && backfilled.meta.role) {
                      existingSub.role = backfilled.meta.role;
                    }
                    if (!existingSub.agentType && backfilled.meta.agentType) {
                      existingSub.agentType = backfilled.meta.agentType;
                    }
                    if (!existingSub.model && backfilled.meta.model) {
                      existingSub.model = backfilled.meta.model;
                    }
                    if (!existingSub.promptPreview && backfilled.meta.promptPreview) {
                      existingSub.promptPreview = backfilled.meta.promptPreview;
                    }
                    if (!existingSub.prompt && backfilled.meta.prompt) {
                      existingSub.prompt = backfilled.meta.prompt;
                    }
                    emitSubagentSpawnEvent(turn, existingSub);
                  }
                }
              }
              subagentRole = spawnMeta.role;
              subagentPromptPreview = spawnMeta.promptPreview;
              if (spawnMeta.explicitSubagentId) {
                subagentId = spawnMeta.explicitSubagentId;
                const existing = turn.subagentsById.get(subagentId);
                const state =
                  existing ??
                  createTrackedSubagentState({
                    subagentId,
                    parentCallId: u.toolCallId,
                    ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                    ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                    ...(spawnMeta.model ? { model: spawnMeta.model } : {}),
                    ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                    ...(spawnMeta.prompt ? { prompt: spawnMeta.prompt } : {}),
                    startedAt: spawnMeta.startedAt,
                    isAsyncLauncher: spawnMeta.isAsyncLauncher,
                  });
                if (existing) {
                  state.parentCallId = state.parentCallId ?? u.toolCallId;
                  if (spawnMeta.role) state.role = spawnMeta.role;
                  if (spawnMeta.agentType) state.agentType = spawnMeta.agentType;
                  if (spawnMeta.model) state.model = spawnMeta.model;
                  if (spawnMeta.promptPreview) state.promptPreview = spawnMeta.promptPreview;
                  if (spawnMeta.prompt) state.prompt = spawnMeta.prompt;
                }
                turn.subagentsById.set(subagentId, state);
                if (!state.spawnEmitted) {
                  emitSubagentSpawnEvent(turn, state);
                }
              }
            }

            if (swarmToolInfo.isSwarm && !isSubagentTool) {
              try {
                pollAgySwarm(turn, { flushFinal: false });
              } catch {
                // ignore swarm hydration error on tool start
              }
            }

            const delegationInputMeta =
              !isSubagentTool && !isSpawnTool && toolCategory === "delegate"
                ? extractDelegationMetaFromToolInput(u.rawInput, {
                    toolName: u.name,
                    toolTitle: u.title,
                    currentSessionId: turn.hubSessionId,
                  })
                : {};
            if (!isSubagentTool) {
              turn.hadToolCalls = true;
              if (isUserDecisionToolName(u.name, u.title)) {
                turn.hadUserDecisionToolCall = true;
              }
              if (turn.postToolTextChunks.length > 0) {
                const segment = turn.postToolTextChunks.join("");
                if (segment.trim().length > 0) {
                  turn.preToolSegments.push(segment);
                }
                turn.postToolTextChunks.length = 0;
              }
              turn.trailingTextChunks.length = 0;
              turn.roundToolCallIds.add(u.toolCallId);
            }
            turn.toolStartTimes.set(u.toolCallId, now);
            turn.toolNamesByCallId.set(u.toolCallId, {
              ...(u.name ? { name: u.name } : {}),
              ...(u.title ? { title: u.title } : {}),
              toolCategory,
              ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
            });
            const detectedScheduleTimer = detectClientNativeScheduleToolCall({
              name: u.name,
              title: u.title,
              rawInput: u.rawInput,
            });
            if (detectedScheduleTimer) {
              turn.openClientScheduleTimers.set(u.toolCallId, {
                callId: u.toolCallId,
                toolName: detectedScheduleTimer.toolName,
                ...(detectedScheduleTimer.durationSeconds !== undefined
                  ? { durationSeconds: detectedScheduleTimer.durationSeconds }
                  : {}),
                ...(detectedScheduleTimer.cronExpression
                  ? { cronExpression: detectedScheduleTimer.cronExpression }
                  : {}),
                startedAt: now,
              });
            }
            turn.onEvent({
              type: "tool_start",
              callId: u.toolCallId,
              name: u.title ?? u.name ?? "tool",
              input: u.rawInput ?? {},
              toolCategory,
              ...(delegationInputMeta.delegatedSessionId
                ? { delegatedSessionId: delegationInputMeta.delegatedSessionId }
                : {}),
              ...(delegationInputMeta.batchId ? { batchId: delegationInputMeta.batchId } : {}),
              ...(isSubagentTool ? { isSubagentTool: true } : {}),
              ...(subagentId ? { subagentId } : {}),
              ...(subagentRole ? { subagentRole } : {}),
              ...(subagentPromptPreview ? { subagentPromptPreview } : {}),
            });
            if (!isSubagentTool) {
              emitFallbackPlanIfApplicable(u.toolCallId, u.name, u.title, u.rawInput);
            }
            if (u.status === "completed" || u.status === "failed") {
              finalizeToolCall({
                toolCallId: u.toolCallId,
                status: u.status,
                now,
                rawOutput: (u as { rawOutput?: unknown }).rawOutput,
                content: (u as { content?: unknown }).content,
                effName: u.name ?? undefined,
                effTitle: u.title ?? undefined,
                effCategory: toolCategory,
                effRawInput: u.rawInput,
                trackedChildMeta: turn.toolSubagentMetaByCallId.get(u.toolCallId),
                immediateZeroDuration: true,
              });
            } else {
              turn.onToolStateChanged?.();
            }
            break;
          }
          case "tool_call_update": {
            if (turn.closedToolCallIds.has(u.toolCallId)) {
              break;
            }
            const now = Date.now();
            const prevMeta = turn.toolNamesByCallId.get(u.toolCallId);
            const effName = u.name ?? prevMeta?.name;
            const effTitle = u.title ?? prevMeta?.title;
            const effRawInput = u.rawInput !== undefined ? u.rawInput : prevMeta?.rawInput;
            const resolvedCategory = resolveAcpToolCategory(effName, effTitle, effRawInput);
            const effCategory: ToolCategory =
              resolvedCategory !== "other" ? resolvedCategory : (prevMeta?.toolCategory ?? "other");
            if (effName || effTitle || effCategory !== "other" || effRawInput !== undefined) {
              turn.toolNamesByCallId.set(u.toolCallId, {
                ...(effName ? { name: effName } : {}),
                ...(effTitle ? { title: effTitle } : {}),
                toolCategory: effCategory,
                ...(effRawInput !== undefined ? { rawInput: effRawInput } : {}),
              });
            }

            let trackedChildMeta = turn.toolSubagentMetaByCallId.get(u.toolCallId);
            if (!trackedChildMeta) {
              const rawUpdateMeta = (u as Record<string, unknown>)._meta;
              const childCtx = extractSubagentMetaFromUpdateEnvelope(
                u.toolCallId,
                rawUpdateMeta,
                effRawInput,
                turn.subagentSpawnByParentCallId,
                false,
              );
              if (childCtx) {
                let state = turn.subagentsById.get(childCtx.subagentId);
                if (!state) {
                  const fifo = linkFifoPendingSpawnIfAvailable(turn, childCtx.subagentId);
                  state = createTrackedSubagentState({
                    subagentId: childCtx.subagentId,
                    ...(fifo.parentCallId ? { parentCallId: fifo.parentCallId } : {}),
                    ...(fifo.meta?.role ?? childCtx.role
                      ? { role: fifo.meta?.role ?? childCtx.role }
                      : {}),
                    ...(fifo.meta?.agentType ? { agentType: fifo.meta.agentType } : {}),
                    ...(fifo.meta?.model ? { model: fifo.meta.model } : {}),
                    ...(fifo.meta?.promptPreview ? { promptPreview: fifo.meta.promptPreview } : {}),
                    ...(fifo.meta?.prompt ? { prompt: fifo.meta.prompt } : {}),
                    startedAt: fifo.meta?.startedAt ?? now,
                    isAsyncLauncher: fifo.meta?.isAsyncLauncher ?? true,
                  });
                  turn.subagentsById.set(childCtx.subagentId, state);
                  emitSubagentSpawnEvent(turn, state);
                }
                ensureSubagentTranscriptReader(turn, state);
                trackedChildMeta = {
                  isSubagentTool: true,
                  subagentId: childCtx.subagentId,
                  ...(state.role ? { subagentRole: state.role } : {}),
                };
                turn.toolSubagentMetaByCallId.set(u.toolCallId, trackedChildMeta);
              }
            }
            const isSubagentTool = Boolean(trackedChildMeta?.isSubagentTool);
            if (!isSubagentTool) {
              turn.hadToolCalls = true;
              if (isUserDecisionToolName(effName, effTitle)) {
                turn.hadUserDecisionToolCall = true;
              }
              turn.roundToolCallIds.add(u.toolCallId);
              const existingSpawnMeta = turn.subagentSpawnByParentCallId.get(u.toolCallId);
              if (existingSpawnMeta && u.rawInput !== undefined) {
                const updatedSpawn = extractSubagentSpawnInputMeta(effName, effTitle, effRawInput);
                if (updatedSpawn.isAsyncLauncher && !existingSpawnMeta.isAsyncLauncher) {
                  existingSpawnMeta.isAsyncLauncher = true;
                  if (
                    !existingSpawnMeta.subagentId &&
                    !turn.unlinkedPendingSpawns.some((item) => item.callId === u.toolCallId)
                  ) {
                    turn.unlinkedPendingSpawns.push({
                      callId: u.toolCallId,
                      meta: existingSpawnMeta,
                    });
                  }
                }
                if (!existingSpawnMeta.role && updatedSpawn.role) {
                  existingSpawnMeta.role = updatedSpawn.role;
                }
                if (!existingSpawnMeta.agentType && updatedSpawn.agentType) {
                  existingSpawnMeta.agentType = updatedSpawn.agentType;
                }
                if (!existingSpawnMeta.model && updatedSpawn.model) {
                  existingSpawnMeta.model = updatedSpawn.model;
                }
                if (!existingSpawnMeta.promptPreview && updatedSpawn.promptPreview) {
                  existingSpawnMeta.promptPreview = updatedSpawn.promptPreview;
                }
                if (!existingSpawnMeta.prompt && updatedSpawn.prompt) {
                  existingSpawnMeta.prompt = updatedSpawn.prompt;
                }
              }
            }

            const updateToolKind =
              typeof (u as Record<string, unknown>).kind === "string"
                ? String((u as Record<string, unknown>).kind)
                : undefined;
            if (
              isToolCallMutating({
                name: effName,
                title: effTitle,
                toolCategory: effCategory,
                kind: updateToolKind,
              })
            ) {
              turn.mutatingToolCallIds.add(u.toolCallId);
            }
            if (!isSubagentTool) {
              emitFallbackPlanIfApplicable(u.toolCallId, effName, effTitle, u.rawInput);
            }
            if (u.status !== "completed" && u.status !== "failed" && u.rawInput !== undefined) {
              const updatedScheduleTimer = detectClientNativeScheduleToolCall({
                name: effName,
                title: effTitle,
                rawInput: u.rawInput,
              });
              if (updatedScheduleTimer) {
                const prevTimer = turn.openClientScheduleTimers.get(u.toolCallId);
                turn.openClientScheduleTimers.set(u.toolCallId, {
                  callId: u.toolCallId,
                  toolName: updatedScheduleTimer.toolName,
                  ...(updatedScheduleTimer.durationSeconds !== undefined
                    ? { durationSeconds: updatedScheduleTimer.durationSeconds }
                    : {}),
                  ...(updatedScheduleTimer.cronExpression
                    ? { cronExpression: updatedScheduleTimer.cronExpression }
                    : {}),
                  startedAt: prevTimer?.startedAt ?? now,
                });
              } else {
                turn.openClientScheduleTimers.delete(u.toolCallId);
              }
            }
            if (u.status === "completed" || u.status === "failed") {
              finalizeToolCall({
                toolCallId: u.toolCallId,
                status: u.status,
                now,
                rawOutput: (u as { rawOutput?: unknown }).rawOutput,
                content: (u as { content?: unknown }).content,
                effName: effName ?? undefined,
                effTitle: effTitle ?? undefined,
                effCategory,
                effRawInput,
                trackedChildMeta,
                immediateZeroDuration: false,
              });
            } else {
              turn.onToolStateChanged?.();
            }
            break;
          }
          case "subagent_update": {
            const now = Date.now();
            const raw = u as unknown as Record<string, unknown>;
            const rawMeta =
              raw._meta && typeof raw._meta === "object" && !Array.isArray(raw._meta)
                ? (raw._meta as Record<string, unknown>)
                : null;
            const subId =
              pickNonEmptyString(raw, [
                "sessionId",
                "subagentId",
                "subagent_id",
                "agentId",
                "agent_id",
                "id",
                "parentToolUseId",
                "parent_tool_use_id",
              ]) ??
              pickNonEmptyString(rawMeta, [
                "subagentId",
                "subagent_id",
                "conversationId",
                "parent_tool_use_id",
                "parentToolUseId",
                "AIR_SUBAGENT_KEY",
              ]);
            if (!subId) break;

            const role = (
              pickNonEmptyString(raw, ["role", "Role", "title", "name"]) ??
              pickNonEmptyString(rawMeta, ["role", "Role", "subagentRole"])
            )?.slice(0, 128);
            const agentType = (
              pickNonEmptyString(raw, ["agentType", "subagentType", "typeName", "type"]) ??
              pickNonEmptyString(rawMeta, ["agentType", "subagentType", "type"])
            )?.slice(0, 64);
            const model = (
              pickNonEmptyString(raw, ["model"]) ?? pickNonEmptyString(rawMeta, ["model"])
            )?.slice(0, 128);
            const rawDesc =
              pickNonEmptyString(raw, ["prompt", "description", "task"]) ??
              pickNonEmptyString(rawMeta, ["prompt", "description"]);
            const prompt = rawDesc ? rawDesc.slice(0, SUBAGENT_MAX_PROMPT_CHARS) : undefined;
            const promptPreview = rawDesc
              ? rawDesc.replace(/\s+/g, " ").trim().slice(0, SUBAGENT_MAX_PROMPT_PREVIEW_CHARS)
              : undefined;
            const parentCallId =
              pickNonEmptyString(raw, ["parentCallId", "parentToolCallId", "parent_tool_use_id", "parentToolUseId"]) ??
              pickNonEmptyString(rawMeta, ["parentCallId", "parentToolCallId", "parent_tool_use_id", "parentToolUseId"]);
            const extraDirs = extractStringArrayField(raw, ["workspaceUris", "additionalDirectories"]);
            const cwdStr = pickNonEmptyString(raw, ["cwd"]);
            const workspaceUris = extraDirs ?? (cwdStr ? [cwdStr] : undefined);

            let state = turn.subagentsById.get(subId);
            const wasNew = !state;
            if (!state) {
              const parentSpawn = parentCallId
                ? turn.subagentSpawnByParentCallId.get(parentCallId)
                : undefined;
              const fifo = !parentSpawn ? linkFifoPendingSpawnIfAvailable(turn, subId) : { linked: false };
              const linkedMeta = parentSpawn ?? fifo.meta;
              const linkedParentId = parentCallId ?? fifo.parentCallId;
              state = createTrackedSubagentState({
                subagentId: subId,
                ...(linkedParentId ? { parentCallId: linkedParentId } : {}),
                ...(role ?? linkedMeta?.role ? { role: role ?? linkedMeta?.role } : {}),
                ...(agentType ?? linkedMeta?.agentType ? { agentType: agentType ?? linkedMeta?.agentType } : {}),
                ...(model ?? linkedMeta?.model ? { model: model ?? linkedMeta?.model } : {}),
                ...(promptPreview ?? linkedMeta?.promptPreview
                  ? { promptPreview: promptPreview ?? linkedMeta?.promptPreview }
                  : {}),
                ...(prompt ?? linkedMeta?.prompt ? { prompt: prompt ?? linkedMeta?.prompt } : {}),
                ...(workspaceUris ? { workspaceUris } : {}),
                startedAt: linkedMeta?.startedAt ?? now,
                isAsyncLauncher: true,
              });
              turn.subagentsById.set(subId, state);
            } else {
              if (parentCallId && !state.parentCallId) state.parentCallId = parentCallId;
              if (role && !state.role) state.role = role;
              if (agentType && !state.agentType) state.agentType = agentType;
              if (model && !state.model) state.model = model;
              if (promptPreview && !state.promptPreview) state.promptPreview = promptPreview;
              if (prompt && !state.prompt) state.prompt = prompt;
              if (workspaceUris && workspaceUris.length > 0) state.workspaceUris = [...workspaceUris];
            }
            state.lastActivityAt = now;

            const currentAction = pickNonEmptyString(raw, ["currentAction", "action", "toolName"]);
            if (currentAction) state.currentAction = currentAction.slice(0, 240);
            const thinkingText = pickNonEmptyString(raw, ["thinkingPreview", "thinking", "thought"]);
            if (thinkingText) {
              const cappedThought = thinkingText.slice(0, 8_000);
              state.thinkingPreview = cappedThought.replace(/\s+/g, " ").trim().slice(0, 400);
              const rawFullThought = pickNonEmptyString(raw, ["thinking", "thought"]);
              if (rawFullThought && state.lastEmittedThoughtText !== cappedThought) {
                state.lastEmittedThoughtText = cappedThought;
                turn.onEvent({
                  type: "subagent_thought",
                  subagentId: subId,
                  text: cappedThought,
                  createdAt: now,
                });
              }
            }
            const subagentProse = pickNonEmptyString(raw, ["message", "assistantMessage", "text"]);
            if (subagentProse) {
              const cappedProse = subagentProse.slice(0, 24_000);
              if (state.lastEmittedMessageText !== cappedProse) {
                state.lastEmittedMessageText = cappedProse;
                turn.onEvent({
                  type: "subagent_message",
                  subagentId: subId,
                  text: cappedProse,
                  role: "assistant",
                  createdAt: now,
                });
              }
            }

            const rawUsage = raw.usage ?? rawMeta?.usage;
            const parsedUsage = normalizeAcpUsage(rawUsage, this.config.id);
            if (parsedUsage) {
              state.usage = {
                inputTokens: parsedUsage.inputTokens,
                outputTokens: parsedUsage.outputTokens,
                cachedTokens: parsedUsage.cachedTokens,
              };
            }

            if (wasNew || !state.spawnEmitted) {
              emitSubagentSpawnEvent(turn, state);
            }

            const rawStateObj =
              raw.state && typeof raw.state === "object" && !Array.isArray(raw.state)
                ? (raw.state as Record<string, unknown>)
                : null;
            const rawStateMeta =
              rawStateObj?._meta && typeof rawStateObj._meta === "object" && !Array.isArray(rawStateObj._meta)
                ? (rawStateObj._meta as Record<string, unknown>)
                : null;
            const rawStateStr =
              pickNonEmptyString(rawStateObj, ["state", "status"]) ??
              (typeof raw.state === "string" ? raw.state : undefined) ??
              pickNonEmptyString(raw, ["status"]) ??
              pickNonEmptyString(rawMeta, ["status", "state"]);
            const terminalStatus = mapRawSubagentStateToTerminalStatus(rawStateStr);
            if (terminalStatus && !state.doneEmitted) {
              const rawResult =
                raw.finalReport ??
                raw.summary ??
                raw.result ??
                raw.output ??
                raw.content ??
                rawMeta?.finalReport ??
                rawMeta?.summary ??
                rawMeta?.result ??
                rawMeta?.output ??
                rawStateObj?.summary ??
                rawStateObj?.result ??
                rawStateMeta?.finalReport ??
                rawStateMeta?.summary ??
                rawStateMeta?.result;
              const report = extractSubagentReportAndSummary(rawResult);
              const errMsg =
                pickNonEmptyString(raw, ["errorMessage", "error"]) ??
                pickNonEmptyString(rawMeta, ["errorMessage", "error"]) ??
                pickNonEmptyString(rawStateObj, ["errorMessage", "error"]) ??
                pickNonEmptyString(rawStateMeta, ["errorMessage", "error"]);
              state.reportedBack = terminalStatus === "completed";
              emitSubagentDoneEvent(turn, state, {
                status: terminalStatus,
                completedAt: now,
                ...(report.summaryPreview ? { summaryPreview: report.summaryPreview } : {}),
                ...(report.finalReport ? { finalReport: report.finalReport } : {}),
                ...(errMsg ? { errorMessage: errMsg } : {}),
              });
            } else if (!state.doneEmitted) {
              emitSubagentProgressIfDue(turn, state, now, false);
            }
            break;
          }
          case "usage_update": {
            const { usage: parsed, explicitPeakContext } = parseUsageUpdateNotification(
              u,
              this.config.id,
            );
            if (explicitPeakContext !== null) {
              turn.peakContextTokens =
                turn.peakContextTokens === null
                  ? explicitPeakContext
                  : Math.max(turn.peakContextTokens, explicitPeakContext);
            }
            if (parsed) {
              const prevUpdate = turn.lastUsageUpdate;
              turn.usageUpdates.push(parsed);
              turn.lastUsageUpdate = parsed;
              turn.stepUsageCount += 1;
              const metaObj =
                u._meta && typeof u._meta === "object" && !Array.isArray(u._meta)
                  ? (u._meta as Record<string, unknown>)
                  : null;
              if (metaObj?.cumulative === true || metaObj?.mode === "cumulative") {
                turn.explicitCumulative = true;
              }
              turn.onEvent(
                buildLiveStepUsageEvent({
                  parsed,
                  prevUpdate,
                  usageUpdates: turn.usageUpdates,
                  explicitPeakContext,
                  stepIndex: turn.stepUsageCount,
                  explicitCumulative: turn.explicitCumulative,
                  priorRoundUsage: turn.priorRoundUsage,
                }),
              );
            } else if (explicitPeakContext !== null) {
              turn.stepUsageCount += 1;
              const resolved = resolveTurnUsageMetrics({
                promptUsage: null,
                usageUpdates: turn.usageUpdates,
                explicitPeakContext: turn.peakContextTokens,
                toolCalls: turn.roundToolCallIds.size,
                explicitCumulative: turn.explicitCumulative,
              });
              const combined = mergeTurnUsageRounds(
                [turn.priorRoundUsage, resolved].filter((x): x is AcpUsageMetrics => x !== null),
              );
              const inputTokens = combined?.inputTokens ?? 0;
              const cachedTokens = combined?.cachedTokens ?? 0;
              const uncachedInputTokens =
                combined?.uncachedInputTokens ?? Math.max(0, inputTokens - cachedTokens);
              const outputTokens = combined?.outputTokens ?? 0;
              turn.onEvent({
                type: "step_usage",
                inputTokens,
                cachedTokens,
                uncachedInputTokens,
                outputTokens,
                currentContextTokens: explicitPeakContext,
                stepIndex: turn.stepUsageCount,
              });
            }
            break;
          }
          default: {
            const ext = extractAcpExtensionFromSessionUpdate(u, this.config.id);
            if (ext) {
              turn.onEvent({ type: "acp_extension", ...ext });
            }
            break;
          }
        }
      },
      onAuthStatusUpdate: async (ctx) => {
        const extracted = extractAcpExtensionNotification(
          acp.methods.client.auth.statusUpdate,
          ctx.params,
          this.config.id,
        );
        if (extracted) {
          emitExtensionToTurns(extracted.sessionId, extracted.payload);
        }
      },
      onQuotaStatusUpdate: async (ctx) => {
        const extracted = extractAcpExtensionNotification(
          "quota/status_update",
          ctx.params,
          this.config.id,
        );
        if (extracted) {
          emitExtensionToTurns(extracted.sessionId, extracted.payload);
        }
      },
      onWildcardNotification: async (ctx) => {
        const rawParams = ctx.params as Record<string, unknown> | undefined;
        const goalState = extractGoalStateFromUpdate({ method: ctx.method, ...(rawParams ?? {}) });
        if (goalState) {
          const sid =
            typeof rawParams?.sessionId === "string" && rawParams.sessionId.trim()
              ? rawParams.sessionId.trim()
              : undefined;
          if (sid) {
            this.recordSessionGoalState(entry, sid, goalState);
          }
        }
        const extracted = extractAcpExtensionNotification(ctx.method, ctx.params, this.config.id);
        if (extracted) {
          emitExtensionToTurns(extracted.sessionId, extracted.payload);
        }
      },
    };
  }

  private buildSessionNativeSnapshot(
    entry: WarmProcessEntry,
    sessionId: string,
  ): ProviderNativeCapabilitiesSnapshot {
    const commands = entry.sessionAvailableCommands.get(sessionId) ?? [];
    const modesState = entry.sessionModes.get(sessionId);
    const configOptions = entry.sessionConfigOptions.get(sessionId);
    const extraConfigOptions = extractExtraConfigOptionsFromAcp(configOptions, {
      hasExplicitModes: Boolean(modesState?.hasExplicitModes),
    });
    const rawModels = extractAvailableModelsFromAcp(configOptions);
    const availableModels = rawModels.map((m) => {
      const known = this.discoveredModelEfforts.get(m.id);
      if (!known || m.supportedEfforts !== undefined) return m;
      return {
        ...m,
        supportedEfforts: [...known.supportedEfforts],
        supportsEffort: known.supportsEffort,
      };
    });
    const availableEfforts = extractAvailableEffortsFromAcp(configOptions);
    const supportsEffort = extractSupportsEffortFromAcp(configOptions);
    const goalState = entry.sessionGoalState.get(sessionId);
    return buildNativeCapabilitiesSnapshot({
      provider: this.config.id,
      availableCommands: commands,
      availableModes: modesState?.availableModes ?? [],
      currentModeId: modesState?.currentModeId ?? null,
      extraConfigOptions,
      availableModels,
      availableEfforts,
      ...(supportsEffort !== undefined ? { supportsEffort } : {}),
      supportsSteer: entry.capabilities.supportsSteer,
      ...(goalState !== undefined ? { goalState } : {}),
    });
  }

  private toNativeMetaEvent(
    sessionId: string,
    snapshot: ProviderNativeCapabilitiesSnapshot,
  ): NativeMetaEvent {
    return {
      type: "native_meta",
      provider: snapshot.provider,
      nativeSessionRef: sessionId,
      availableCommands: snapshot.availableCommands,
      availableModes: snapshot.availableModes,
      currentModeId: snapshot.currentModeId ?? null,
      extraConfigOptions: snapshot.extraConfigOptions,
      ...(snapshot.availableModels && snapshot.availableModels.length > 0
        ? { availableModels: snapshot.availableModels }
        : {}),
      ...(snapshot.availableEfforts && snapshot.availableEfforts.length > 0
        ? { availableEfforts: snapshot.availableEfforts }
        : {}),
      ...(snapshot.supportsEffort !== undefined ? { supportsEffort: snapshot.supportsEffort } : {}),
      ...(snapshot.supportsSteer !== undefined ? { supportsSteer: snapshot.supportsSteer } : {}),
      supportsCompact: snapshot.supportsCompact,
      ...(snapshot.goalState !== undefined ? { goalState: snapshot.goalState } : {}),
      updatedAt: snapshot.updatedAt,
    };
  }

  private emitNativeMetaSnapshot(
    entry: WarmProcessEntry,
    sessionId: string,
    snapshot?: ProviderNativeCapabilitiesSnapshot,
  ): void {
    const resolved = snapshot ?? this.buildSessionNativeSnapshot(entry, sessionId);
    this.latestProviderSnapshot = resolved;
    const activeTurn = entry.activeTurnsBySession.get(sessionId);
    if (activeTurn) {
      activeTurn.onEvent(this.toNativeMetaEvent(sessionId, resolved));
    }
    if (this.nativeMetaListener) {
      try {
        this.nativeMetaListener({
          provider: this.config.id,
          nativeSessionRef: sessionId,
          snapshot: resolved,
        });
      } catch {
        // Isolate external listener errors
      }
    }
  }

  private recordSessionModes(
    entry: WarmProcessEntry,
    sessionId: string,
    modes: unknown,
    configOptions?: acp.SessionConfigOption[] | null,
    opts?: { emit?: boolean },
  ): void {
    const extracted = extractModesFromAcp({
      modes,
      configOptions: configOptions ?? entry.sessionConfigOptions.get(sessionId),
    });
    const rawExplicitModes =
      modes &&
      typeof modes === "object" &&
      Array.isArray((modes as { availableModes?: unknown }).availableModes)
        ? (modes as { availableModes: unknown[] }).availableModes
        : [];
    const hasExplicitModes = rawExplicitModes.length > 0;
    const explicitModeIds = new Set<string>();
    for (const rawMode of rawExplicitModes) {
      if (rawMode && typeof rawMode === "object" && typeof (rawMode as { id?: unknown }).id === "string") {
        const id = (rawMode as { id: string }).id.trim();
        if (id) explicitModeIds.add(id);
      }
    }
    if (extracted.availableModes.length === 0 && !extracted.currentModeId) {
      return;
    }
    const existing = entry.sessionModes.get(sessionId);
    entry.sessionModes.set(sessionId, {
      availableModes:
        extracted.availableModes.length > 0
          ? extracted.availableModes
          : (existing?.availableModes ?? []),
      currentModeId: extracted.currentModeId ?? existing?.currentModeId ?? null,
      modeConfigOptionId: extracted.modeConfigOptionId ?? existing?.modeConfigOptionId ?? null,
      hasExplicitModes: hasExplicitModes || Boolean(existing?.hasExplicitModes),
      explicitModeIds: hasExplicitModes ? explicitModeIds : existing?.explicitModeIds,
    });
    if (opts?.emit !== false) {
      this.emitNativeMetaSnapshot(entry, sessionId);
    }
  }

  private recordSessionAvailableCommands(
    entry: WarmProcessEntry,
    sessionId: string,
    rawCommands: unknown,
    opts?: { emit?: boolean },
  ): void {
    if (!Array.isArray(rawCommands)) return;
    const classified = extractAvailableCommandsFromAcp(rawCommands);
    entry.sessionAvailableCommands.set(sessionId, classified);
    if (opts?.emit !== false) {
      this.emitNativeMetaSnapshot(entry, sessionId);
    }
  }

  private recordSessionCurrentMode(
    entry: WarmProcessEntry,
    sessionId: string,
    currentModeId: string | null,
  ): void {
    if (!currentModeId) return;
    const existing = entry.sessionModes.get(sessionId);
    entry.sessionModes.set(sessionId, {
      availableModes: existing?.availableModes ?? [],
      currentModeId,
      modeConfigOptionId: existing?.modeConfigOptionId ?? null,
      hasExplicitModes: Boolean(existing?.hasExplicitModes),
      explicitModeIds: existing?.explicitModeIds,
    });
    entry.appliedModes.set(sessionId, currentModeId);
    this.emitNativeMetaSnapshot(entry, sessionId);
  }

  private recordSessionGoalState(
    entry: WarmProcessEntry,
    sessionId: string,
    goalState: SessionNativeGoalState | null,
  ): void {
    entry.sessionGoalState.set(sessionId, goalState);
    this.emitNativeMetaSnapshot(entry, sessionId);
  }

  private recordSessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    configOptions: acp.SessionConfigOption[] | null | undefined,
    opts?: { emit?: boolean },
  ): void {
    if (!configOptions || configOptions.length === 0) return;
    entry.sessionConfigOptions.set(sessionId, configOptions);

    const extractedModels = extractAvailableModelsFromAcp(configOptions);
    for (const m of extractedModels) {
      if (m.supportedEfforts !== undefined) {
        this.discoveredModelEfforts.set(m.id, {
          supportedEfforts: [...m.supportedEfforts],
          supportsEffort: m.supportsEffort ?? m.supportedEfforts.length > 0,
        });
      }
    }
    const activeModelOpt = configOptions.find(
      (o) => o && o.type === "select" && isModelConfigOption(o),
    );
    const activeModelId =
      activeModelOpt &&
      activeModelOpt.type === "select" &&
      typeof activeModelOpt.currentValue === "string"
        ? activeModelOpt.currentValue.trim()
        : "";
    const activeSupportsEffort = extractSupportsEffortFromAcp(configOptions);
    if (activeModelId && activeSupportsEffort !== undefined) {
      const activeEfforts = extractAvailableEffortsFromAcp(configOptions);
      this.discoveredModelEfforts.set(activeModelId, {
        supportedEfforts: activeEfforts,
        supportsEffort: activeSupportsEffort,
      });
    }

    const hasEffortOption = configOptions.some((o) => {
      const id = String(o.id ?? "");
      const name = String(o.name ?? "");
      return (
        o.category === "thought_level" ||
        /(effort|reasoning|thought)/i.test(id) ||
        /(effort|reasoning|thought)/i.test(name)
      );
    });
    if (hasEffortOption && !entry.capabilities.supportsEffort) {
      entry.capabilities = { ...entry.capabilities, supportsEffort: true };
    }

    const modeOpts = configOptions.filter((o) => o.type === "select" && isModeConfigOption(o));
    if (modeOpts.length > 0) {
      const existingModes = entry.sessionModes.get(sessionId);
      if (!existingModes || !existingModes.hasExplicitModes) {
        this.recordSessionModes(entry, sessionId, undefined, configOptions, { emit: false });
      } else {
        // Preserve explicit permission-tier modes while merging orthogonal workflow modes (e.g. `collaboration_mode`: `plan`)
        // without clobbering `currentModeId` from `collaboration_mode.currentValue`.
        const primaryModeOpt = modeOpts.find((o) => isPrimaryModeConfigOption(o));
        const nextCurrent =
          primaryModeOpt &&
          primaryModeOpt.type === "select" &&
          typeof primaryModeOpt.currentValue === "string" &&
          primaryModeOpt.currentValue.trim()
            ? primaryModeOpt.currentValue.trim()
            : existingModes.currentModeId;
        const mergedExtracted = extractModesFromAcp({
          modes: {
            currentModeId: nextCurrent,
            availableModes: existingModes.availableModes.map((m) => ({
              id: m.id,
              name: m.name,
              description: m.description,
            })),
          },
          configOptions,
        });
        entry.sessionModes.set(sessionId, {
          ...existingModes,
          availableModes:
            mergedExtracted.availableModes.length > 0
              ? mergedExtracted.availableModes
              : existingModes.availableModes,
          currentModeId: nextCurrent ?? existingModes.currentModeId,
          modeConfigOptionId:
            mergedExtracted.modeConfigOptionId ?? existingModes.modeConfigOptionId,
        });
      }
    }

    if (opts?.emit !== false) {
      this.emitNativeMetaSnapshot(entry, sessionId);
    }
  }

  private recordSessionResponseMetadata(
    entry: WarmProcessEntry,
    sessionId: string,
    resp: unknown,
  ): void {
    if (!resp || typeof resp !== "object") return;
    const rec = resp as Record<string, unknown>;
    const configOptions = Array.isArray(rec.configOptions)
      ? (rec.configOptions as acp.SessionConfigOption[])
      : undefined;
    if (configOptions) {
      this.recordSessionConfigOptions(entry, sessionId, configOptions, { emit: false });
    }
    if (rec.modes !== undefined) {
      this.recordSessionModes(entry, sessionId, rec.modes, configOptions, { emit: false });
    }
    if (Array.isArray(rec.availableCommands)) {
      this.recordSessionAvailableCommands(entry, sessionId, rec.availableCommands, { emit: false });
    }
    if (configOptions || rec.modes !== undefined || Array.isArray(rec.availableCommands)) {
      this.emitNativeMetaSnapshot(entry, sessionId);
    }
  }

  private isForbiddenL0ModeConfigChange(
    entry: WarmProcessEntry,
    sessionId: string,
    configId: string,
    rawValue: string,
    mappedValue: string,
    targetOpt?: acp.SessionConfigOption,
  ): boolean {
    const normConfigId = configId.trim().toLowerCase();
    const isTargetModeConfig =
      normConfigId === "mode" ||
      normConfigId === "permission_mode" ||
      normConfigId === "collaboration_mode" ||
      (targetOpt !== undefined && isModeConfigOption(targetOpt));
    if (!isTargetModeConfig) return false;

    const modeInfo = entry.sessionModes.get(sessionId);
    if (
      isWriteCapableModeId(mappedValue, modeInfo?.availableModes) ||
      isWriteCapableModeId(rawValue, modeInfo?.availableModes)
    ) {
      return true;
    }

    if (targetOpt && targetOpt.type === "select" && Array.isArray(targetOpt.options)) {
      const lowerMapped = mappedValue.trim().toLowerCase();
      const lowerRaw = rawValue.trim().toLowerCase();
      const checkItem = (item: Record<string, unknown>): boolean => {
        if (typeof item.value !== "string") return false;
        const valLower = item.value.trim().toLowerCase();
        if (valLower !== lowerMapped && valLower !== lowerRaw) return false;
        const name = typeof item.name === "string" ? item.name : undefined;
        return classifyProviderModeSemantic(item.value, name).requiresWritePermission;
      };
      for (const optEntry of targetOpt.options as Array<Record<string, unknown>>) {
        if (checkItem(optEntry)) return true;
        if (Array.isArray(optEntry.options)) {
          for (const nested of optEntry.options as Array<Record<string, unknown>>) {
            if (checkItem(nested)) return true;
          }
        }
      }
    }
    return false;
  }

  private findModeConfigOptionForMode(
    options: readonly acp.SessionConfigOption[],
    modeId: string,
    fallbackConfigId?: string | null,
  ): acp.SessionConfigOption | undefined {
    const modeOpts = options.filter((o) => o.type === "select" && isModeConfigOption(o));
    const lowerTarget = modeId.trim().toLowerCase();
    const optionContainsValue = (opt: acp.SessionConfigOption): boolean => {
      if (opt.type !== "select" || !Array.isArray(opt.options)) return false;
      for (const entry of opt.options as Array<Record<string, unknown>>) {
        if (typeof entry.value === "string" && entry.value.trim().toLowerCase() === lowerTarget) {
          return true;
        }
        if (Array.isArray(entry.options)) {
          for (const nested of entry.options as Array<Record<string, unknown>>) {
            if (
              typeof nested.value === "string" &&
              nested.value.trim().toLowerCase() === lowerTarget
            ) {
              return true;
            }
          }
        }
      }
      return false;
    };

    const exactMatch = modeOpts.find(optionContainsValue);
    if (exactMatch) return exactMatch;
    if (fallbackConfigId) {
      const byId = modeOpts.find((o) => String(o.id ?? "") === fallbackConfigId);
      if (byId) return byId;
    }
    return modeOpts.find((o) => isPrimaryModeConfigOption(o)) ?? modeOpts[0];
  }

  private async applyModeOnEntry(
    entry: WarmProcessEntry,
    sessionId: string,
    modeId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const modeInfo = entry.sessionModes.get(sessionId);
    const options = entry.sessionConfigOptions.get(sessionId) ?? [];
    const modeConfigOpt = this.findModeConfigOptionForMode(
      options,
      modeId,
      modeInfo?.modeConfigOptionId,
    );

    const trySetModeRpc = async (): Promise<boolean> => {
      await this.requestWithTimeoutAndAbort(
        entry.conn.agent.request(acp.methods.agent.session.setMode, {
          sessionId,
          modeId,
        }),
        { label: "session/set_mode", signal },
      );
      const prev = entry.sessionModes.get(sessionId);
      entry.sessionModes.set(sessionId, {
        availableModes: prev?.availableModes ?? [],
        currentModeId: modeId,
        modeConfigOptionId: prev?.modeConfigOptionId ?? (modeConfigOpt ? String(modeConfigOpt.id) : null),
        hasExplicitModes: Boolean(prev?.hasExplicitModes),
        explicitModeIds: prev?.explicitModeIds,
      });
      entry.appliedModes.set(sessionId, modeId);
      return true;
    };

    const tryModeConfigOption = async (): Promise<boolean> => {
      if (!modeConfigOpt) return false;
      const mapped = this.resolveSelectOptionValue(modeConfigOpt, modeId);
      const resp = await this.requestWithTimeoutAndAbort(
        entry.conn.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: String(modeConfigOpt.id),
          value: mapped,
        }),
        { label: "session/setConfigOption", signal },
      );
      if (resp?.configOptions) {
        this.recordSessionConfigOptions(entry, sessionId, resp.configOptions, { emit: false });
      }
      const prev = entry.sessionModes.get(sessionId);
      entry.sessionModes.set(sessionId, {
        availableModes: prev?.availableModes ?? [],
        currentModeId: mapped,
        modeConfigOptionId: prev?.modeConfigOptionId ?? String(modeConfigOpt.id),
        hasExplicitModes: Boolean(prev?.hasExplicitModes),
        explicitModeIds: prev?.explicitModeIds,
      });
      entry.appliedModes.set(sessionId, mapped);
      return true;
    };

    // If the target mode is owned by an orthogonal configOption (e.g. Codex `collaboration_mode: "plan"`)
    // rather than the explicit permission-tier `modes.availableModes`, prefer `session/setConfigOption` first.
    const preferConfigOptionFirst = Boolean(
      modeConfigOpt &&
        isCollaborationModeConfigOption(modeConfigOpt) &&
        modeInfo?.hasExplicitModes &&
        modeInfo.explicitModeIds &&
        !modeInfo.explicitModeIds.has(modeId),
    );

    if (preferConfigOptionFirst) {
      try {
        if (await tryModeConfigOption()) return true;
      } catch (err) {
        if (err instanceof AcpSetupTimeoutError) throw err;
        if (signal?.aborted) return false;
      }
      try {
        return await trySetModeRpc();
      } catch (fallbackErr) {
        if (fallbackErr instanceof AcpSetupTimeoutError) throw fallbackErr;
        return false;
      }
    }

    // Prefer direct `session/set_mode`, falling back to `session/setConfigOption` ONLY when the
    // configOption actually represents the permission/primary mode (NEVER fall back to an orthogonal
    // `collaboration_mode` option when downgrading/switching an explicit permission-tier mode!).
    const allowConfigOptionFallback = Boolean(
      modeConfigOpt &&
        !(
          isCollaborationModeConfigOption(modeConfigOpt) &&
          modeInfo?.hasExplicitModes &&
          modeInfo.explicitModeIds?.has(modeId)
        ),
    );
    try {
      return await trySetModeRpc();
    } catch (err) {
      if (err instanceof AcpSetupTimeoutError) throw err;
      if (signal?.aborted || !allowConfigOptionFallback) return false;
      try {
        return await tryModeConfigOption();
      } catch (fallbackErr) {
        if (fallbackErr instanceof AcpSetupTimeoutError) throw fallbackErr;
        return false;
      }
    }
  }

  private resolveSelectOptionValue(
    option: acp.SessionConfigOption | undefined,
    desired: string,
  ): string {
    if (!option || option.type !== "select" || !Array.isArray(option.options)) {
      return desired;
    }
    const flatValues: Array<{ value: string; name?: string }> = [];
    for (const item of option.options as Array<Record<string, unknown>>) {
      if (typeof item.value === "string") {
        flatValues.push({ value: item.value, name: typeof item.name === "string" ? item.name : undefined });
      } else if (Array.isArray(item.options)) {
        for (const nested of item.options as Array<Record<string, unknown>>) {
          if (typeof nested.value === "string") {
            flatValues.push({
              value: nested.value,
              name: typeof nested.name === "string" ? nested.name : undefined,
            });
          }
        }
      }
    }
    if (flatValues.length === 0) return desired;
    const exact = flatValues.find((v) => v.value === desired);
    if (exact) return exact.value;
    const lower = desired.toLowerCase();
    const ci = flatValues.find(
      (v) => v.value.toLowerCase() === lower || v.name?.toLowerCase() === lower,
    );
    if (ci) return ci.value;
    // Map off <-> none when agent uses alternate naming
    if (lower === "off") {
      const noneAlias = flatValues.find((v) => v.value.toLowerCase() === "none");
      if (noneAlias) return noneAlias.value;
    }
    if (lower === "none") {
      const offAlias = flatValues.find((v) => v.value.toLowerCase() === "off");
      if (offAlias) return offAlias.value;
    }
    // Map xhigh / max when agent uses alternate naming
    if (lower === "xhigh") {
      const xhighAlias = flatValues.find((v) =>
        /^(xhigh|max|extra[_-]?high|highest|very[_-]?high)$/i.test(v.value),
      );
      if (xhighAlias) return xhighAlias.value;
    }
    if (lower === "max") {
      const maxAlias = flatValues.find((v) =>
        /^(max|highest|extra[_-]?high|xhigh|very[_-]?high)$/i.test(v.value),
      );
      if (maxAlias) return maxAlias.value;
    }
    return desired;
  }

  private async requestWithTimeoutAndAbort<T>(
    reqPromise: Promise<T>,
    opts: { label: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.setupRpcTimeoutMs;
    const startedAt = Date.now();
    reqPromise.catch(() => undefined);

    if (opts.signal?.aborted) {
      const abortErr = new Error(`ACP ${opts.label} aborted for ${this.config.id}`);
      abortErr.name = "AbortError";
      throw abortErr;
    }

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    try {
      return await Promise.race([
        reqPromise,
        new Promise<never>((_, reject) => {
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              reject(
                new AcpSetupTimeoutError(
                  `ACP ${opts.label} timeout (${timeoutMs}ms) for ${this.config.id}`,
                  {
                    operation: opts.label,
                    timeoutMs,
                    elapsedMs: Math.max(timeoutMs, Date.now() - startedAt),
                    providerId: this.config.id,
                  },
                ),
              );
            }, timeoutMs);
            timer.unref?.();
          }
          if (opts.signal) {
            onAbort = () => {
              const abortErr = new Error(`ACP ${opts.label} aborted for ${this.config.id}`);
              abortErr.name = "AbortError";
              reject(abortErr);
            };
            opts.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async resolveOrCreateSession(
    entry: WarmProcessEntry,
    opts: AcpRunTurnOptions,
    mcpServers: acp.McpServer[],
  ): Promise<{ sessionId: string; resumed: boolean; attachedMcpInThisProcess: boolean }> {
    const trimmedSystemPrompt = opts.systemPrompt?.trim() || "";
    const nativeSystemPrompt =
      entry.supportsNativeSystemPrompt && trimmedSystemPrompt
        ? {
            mode: "append" as const,
            content: [{ type: "text" as const, text: trimmedSystemPrompt }],
          }
        : undefined;
    const agySystemPromptMeta =
      !nativeSystemPrompt && entry.supportsAgyMetaSystemPrompt && trimmedSystemPrompt
        ? {
            antigravity: {
              systemPrompt: {
                append: trimmedSystemPrompt,
              },
            },
          }
        : undefined;

    const effectiveMode = resolveEffectiveModeForSpawn(
      opts.permissionLevel,
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy,
      opts.permissionMode,
    );
    const providerFamily = resolveProviderFamily(this.config);
    const claudeReadOnlyMeta =
      providerFamily === "claude" && effectiveMode === "read_only"
        ? {
            claudeCode: {
              options: {
                allowDangerouslySkipPermissions: false,
              },
            },
          }
        : undefined;
    const mergedSessionMeta: Record<string, unknown> | undefined =
      agySystemPromptMeta || claudeReadOnlyMeta
        ? {
            ...(agySystemPromptMeta ?? {}),
            ...(claudeReadOnlyMeta ?? {}),
          }
        : undefined;

    const requestedHubMcpUrl = (opts.mcpServers ?? []).find(
      (srv): srv is Extract<McpServerConfig, { type: "http" }> =>
        srv.type === "http" && isNousHubMcpServerName(srv.name),
    )?.url;

    // 1. Already live in this warm ACP process -> direct reuse ONLY if Hub MCP session URL matches
    //    AND (when native/AGY systemPrompt is supported & supplied) systemPrompt has already been applied.
    if (opts.nativeSessionRef && entry.knownSessions.has(opts.nativeSessionRef)) {
      const boundHubUrl = entry.sessionHubMcpUrls.get(opts.nativeSessionRef);
      const needsNativeSystemPrompt =
        Boolean(nativeSystemPrompt || agySystemPromptMeta) &&
        !entry.systemPromptAppliedSessions.has(opts.nativeSessionRef);
      if (
        !needsNativeSystemPrompt &&
        (!requestedHubMcpUrl || boundHubUrl === requestedHubMcpUrl)
      ) {
        return { sessionId: opts.nativeSessionRef, resumed: true, attachedMcpInThisProcess: false };
      }
    }

    // 2. Try native resume / loadSession when agent advertises support
    if (opts.nativeSessionRef && entry.capabilities.supportsNativeResume) {
      if (entry.supportsSessionResumeMethod) {
        try {
          const req: Record<string, unknown> = {
            sessionId: opts.nativeSessionRef,
            cwd: opts.cwd,
            mcpServers,
            ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
            ...(mergedSessionMeta ? { _meta: mergedSessionMeta } : {}),
          };
          const resp = (await this.requestWithTimeoutAndAbort(
            entry.conn.agent.request(
              acp.methods.agent.session.resume,
              req as acp.ResumeSessionRequest,
            ),
            { label: "session/resume", signal: opts.signal },
          )) as acp.ResumeSessionResponse | undefined;
          entry.knownSessions.add(opts.nativeSessionRef);
          if (requestedHubMcpUrl) {
            entry.sessionHubMcpUrls.set(opts.nativeSessionRef, requestedHubMcpUrl);
          }
          this.recordSessionResponseMetadata(entry, opts.nativeSessionRef, resp);
          if (nativeSystemPrompt || agySystemPromptMeta) {
            entry.systemPromptAppliedSessions.add(opts.nativeSessionRef);
          }
          return { sessionId: opts.nativeSessionRef, resumed: true, attachedMcpInThisProcess: true };
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError || opts.signal?.aborted) {
            throw err;
          }
          // Fall through to session/load or session/new
        }
      }

      if (entry.supportsSessionLoadMethod) {
        try {
          const req: Record<string, unknown> = {
            sessionId: opts.nativeSessionRef,
            cwd: opts.cwd,
            mcpServers,
            ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
            ...(mergedSessionMeta ? { _meta: mergedSessionMeta } : {}),
          };
          const resp = (await this.requestWithTimeoutAndAbort(
            entry.conn.agent.request(
              acp.methods.agent.session.load,
              req as acp.LoadSessionRequest,
            ),
            { label: "session/load", signal: opts.signal },
          )) as acp.LoadSessionResponse | undefined;
          entry.knownSessions.add(opts.nativeSessionRef);
          if (requestedHubMcpUrl) {
            entry.sessionHubMcpUrls.set(opts.nativeSessionRef, requestedHubMcpUrl);
          }
          this.recordSessionResponseMetadata(entry, opts.nativeSessionRef, resp);
          if (nativeSystemPrompt || agySystemPromptMeta) {
            entry.systemPromptAppliedSessions.add(opts.nativeSessionRef);
          }
          return { sessionId: opts.nativeSessionRef, resumed: true, attachedMcpInThisProcess: true };
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError || opts.signal?.aborted) {
            throw err;
          }
          // Fall through to creating a fresh session
        }
      }
    }

    // 3. Create fresh ACP session (with graceful fallback if AGY `_meta` systemPrompt is rejected;
    //    NEVER strip Claude `_meta.claudeCode.options.allowDangerouslySkipPermissions: false` on retry!)
    let created: acp.NewSessionResponse;
    let appliedNativeSysPrompt = Boolean(nativeSystemPrompt || agySystemPromptMeta);
    const newReq: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers,
      ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
      ...(mergedSessionMeta ? { _meta: mergedSessionMeta } : {}),
    };
    try {
      created = await this.requestWithTimeoutAndAbort(
        entry.conn.agent.request(
          acp.methods.agent.session.new,
          newReq as acp.NewSessionRequest,
        ),
        { label: "session/new", signal: opts.signal },
      );
    } catch (err) {
      if (!agySystemPromptMeta || err instanceof AcpSetupTimeoutError || opts.signal?.aborted) {
        throw err;
      }
      // Graceful fallback: retry session/new without AGY `_meta` while strictly preserving claudeReadOnlyMeta
      appliedNativeSysPrompt = false;
      const fallbackNewReq: Record<string, unknown> = {
        cwd: opts.cwd,
        mcpServers,
        ...(claudeReadOnlyMeta ? { _meta: claudeReadOnlyMeta } : {}),
      };
      created = await this.requestWithTimeoutAndAbort(
        entry.conn.agent.request(
          acp.methods.agent.session.new,
          fallbackNewReq as acp.NewSessionRequest,
        ),
        { label: "session/new", signal: opts.signal },
      );
    }
    entry.knownSessions.add(created.sessionId);
    if (requestedHubMcpUrl) {
      entry.sessionHubMcpUrls.set(created.sessionId, requestedHubMcpUrl);
    }
    this.recordSessionResponseMetadata(entry, created.sessionId, created);
    if (appliedNativeSysPrompt) {
      entry.systemPromptAppliedSessions.add(created.sessionId);
    }
    return { sessionId: created.sessionId, resumed: false, attachedMcpInThisProcess: true };
  }

  private classifyModeForSession(
    entry: WarmProcessEntry,
    sessionId: string,
    modeId: string,
  ): { semantic: ProviderMode["semantic"]; requiresWritePermission: boolean } {
    const modeInfo = entry.sessionModes.get(sessionId);
    const trimmed = modeId.trim();
    const matched = modeInfo?.availableModes.find(
      (m) => m.id === trimmed || m.id.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matched) {
      return {
        semantic: matched.semantic,
        requiresWritePermission: matched.requiresWritePermission,
      };
    }
    return classifyProviderModeSemantic(trimmed);
  }

  /**
   * Synchronizes the harness-native ACP permission mode for all 6 supported harnesses BEFORE
   * orthogonal workflow modes (`/plan`, `collaboration_mode`) or `extraConfigOptions`:
   * - Never skips `setMode` under `full_access` (Claude `bypassPermissions`, Codex `agent-full-access`,
   *   Gemini `yolo`, Pi `full_access`, OpenCode `build`).
   * - Under `read_only`: NEVER maps to `plan` mode (keeping `/plan` strictly orthogonal) and
   *   fails closed with `L0_BYPASS_MODE_DOWNGRADE_FAILED` if downgrading a self-approving initial mode fails.
   */
  private async syncSessionPermissionMode(
    entry: WarmProcessEntry,
    sessionId: string,
    effectiveMode: SessionPermissionMode,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    const family = resolveProviderFamily(this.config);
    const targetModeId = getTargetHarnessModeId(family, effectiveMode);
    const modeInfo = entry.sessionModes.get(sessionId);
    const currentModeId = modeInfo?.currentModeId ?? null;
    const available = modeInfo?.availableModes ?? [];
    const hasExplicit = Boolean(
      modeInfo?.hasExplicitModes && modeInfo.explicitModeIds && modeInfo.explicitModeIds.size > 0,
    );

    if (effectiveMode === "read_only") {
      const currentClassified = currentModeId
        ? this.classifyModeForSession(entry, sessionId, currentModeId)
        : null;
      const isCurrentWriteCapable = Boolean(currentClassified?.requiresWritePermission);
      const isCurrentSelfApproving =
        currentClassified?.semantic === "bypass" || currentClassified?.semantic === "auto";

      const isPlanModeId = (id: string): boolean => {
        const lower = id.trim().toLowerCase();
        return lower === "plan" || /(?:^|[_-])plan(?:$|[_-])/.test(lower);
      };

      const candidates: string[] = [];
      const seen = new Set<string>();
      const pushSafeNonPlan = (id: string | null | undefined) => {
        if (!id) return;
        const trimmed = id.trim();
        if (!trimmed) return;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) return;
        // CRITICAL: read_only NEVER maps to `plan` mode!
        if (isPlanModeId(trimmed)) return;
        if (isWriteCapableModeId(trimmed, available)) return;
        seen.add(key);
        candidates.push(trimmed);
      };

      // Prioritize exact harness target (e.g. Claude/AGY/Gemini "default", Codex "read-only", Pi "read_only", OpenCode "build")
      if (targetModeId && (!hasExplicit || modeInfo!.explicitModeIds!.has(targetModeId))) {
        pushSafeNonPlan(targetModeId);
      }

      const pool = hasExplicit
        ? available.filter((m) => modeInfo!.explicitModeIds!.has(m.id) && !m.requiresWritePermission)
        : available.filter((m) => !m.requiresWritePermission);

      for (const m of pool) {
        const norm = m.id.trim().toLowerCase();
        if (norm === "read-only" || norm === "read_only" || norm === "readonly") {
          pushSafeNonPlan(m.id);
        }
      }
      for (const m of pool) {
        if (m.semantic === "default") pushSafeNonPlan(m.id);
      }
      for (const m of pool) {
        pushSafeNonPlan(m.id);
      }
      if (!hasExplicit) {
        if (targetModeId) pushSafeNonPlan(targetModeId);
        for (const fallback of ["read-only", "default"]) {
          pushSafeNonPlan(fallback);
        }
      }

      // Already on target safe mode -> nothing to change
      if (
        !isCurrentWriteCapable &&
        currentModeId &&
        (!targetModeId || currentModeId.toLowerCase() === targetModeId.toLowerCase())
      ) {
        return;
      }

      // If no modes were advertised at all and currentModeId is null, provider does not support session/set_mode
      if (!isCurrentWriteCapable && !currentModeId && available.length === 0) {
        return;
      }

      // If no write-capable mode is active and we have no explicit targetModeId (custom provider), skip
      if (!isCurrentWriteCapable && !targetModeId) {
        return;
      }

      for (const candidate of candidates) {
        if (signal?.aborted) return;
        if (currentModeId && currentModeId.toLowerCase() === candidate.toLowerCase()) {
          return;
        }
        const ok = await this.applyModeOnEntry(entry, sessionId, candidate, signal);
        if (ok) {
          this.emitNativeMetaSnapshot(entry, sessionId);
          return;
        }
      }

      // Fail closed if provider started in a self-approving or write-capable mode under read_only
      // and rejected all downgrades.
      if (isCurrentSelfApproving || isCurrentWriteCapable) {
        const err = new Error(
          `L0_BYPASS_MODE_DOWNGRADE_FAILED: Provider "${this.config.id}" started read_only session in ${currentClassified?.semantic ?? "write"} mode "${currentModeId}" and rejected downgrade to a safe non-write mode`,
        );
        throw new AcpTurnError(
          err,
          {
            errorClass: "policy_blocked",
            retryableForFailover: false,
            summary: err.message,
          },
          0,
        );
      }
      return;
    }

    // Non-read_only modes (`full_access`, `auto_edit`, `ask`):
    if (targetModeId) {
      // Only invoke session/set_mode when the provider actually advertised session modes
      // (real Claude/Codex/AGY/Pi/Gemini/OpenCode ACP servers all return `modes` in session/new).
      if (!hasExplicit && available.length === 0 && !currentModeId) {
        return;
      }
      const alreadyMatching =
        currentModeId !== null &&
        currentModeId.trim().toLowerCase() === targetModeId.trim().toLowerCase();
      if (!alreadyMatching) {
        // Resolve exact casing from availableModes if advertised
        const advertisedMatch = available.find(
          (m) => m.id.trim().toLowerCase() === targetModeId.trim().toLowerCase(),
        );
        const exactTarget = advertisedMatch?.id ?? targetModeId;
        const shouldAttempt =
          !hasExplicit ||
          Boolean(advertisedMatch) ||
          modeInfo!.explicitModeIds!.has(exactTarget);
        if (shouldAttempt) {
          const ok = await this.applyModeOnEntry(entry, sessionId, exactTarget, signal);
          if (ok) {
            this.emitNativeMetaSnapshot(entry, sessionId);
          }
        }
      }
      return;
    }

    // Custom provider with no fixed targetModeId: under `ask` or `auto_edit`, downgrade any
    // self-approving initial `bypass`/`auto` mode to a safe interactive default (never `plan`).
    if ((effectiveMode === "ask" || effectiveMode === "auto_edit") && currentModeId) {
      const currentClassified = this.classifyModeForSession(entry, sessionId, currentModeId);
      if (currentClassified.semantic === "bypass" || currentClassified.semantic === "auto") {
        const pool = hasExplicit
          ? available.filter((m) => modeInfo!.explicitModeIds!.has(m.id) && !m.requiresWritePermission)
          : available.filter((m) => !m.requiresWritePermission);
        const candidates: string[] = [];
        for (const m of pool) {
          if (m.semantic === "default") candidates.push(m.id);
        }
        for (const m of pool) {
          const norm = m.id.trim().toLowerCase();
          if (norm === "read-only" || norm === "read_only") candidates.push(m.id);
        }
        if (!hasExplicit) {
          candidates.push("default", "read-only");
        }
        for (const candidate of [...new Set(candidates)]) {
          if (signal?.aborted) return;
          const ok = await this.applyModeOnEntry(entry, sessionId, candidate, signal);
          if (ok) {
            this.emitNativeMetaSnapshot(entry, sessionId);
            return;
          }
        }
      }
    }
  }

  private async applySessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    desired: {
      model?: string;
      effort?: EffortLevel;
      modeId?: string;
      extraConfigOptions?: Record<string, string>;
      permissionLevel?: PermissionLevel;
      permissionMode?: SessionPermissionMode;
      acpPermissionPolicy?: AcpPermissionPolicy;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    const {
      model,
      effort,
      modeId,
      extraConfigOptions,
      permissionLevel,
      permissionMode,
      acpPermissionPolicy,
    } = desired;
    const effectiveMode = resolveEffectiveModeForSpawn(
      permissionLevel,
      acpPermissionPolicy ?? this.config.acpPermissionPolicy,
      permissionMode,
    );
    const isReadOnly = effectiveMode === "read_only";
    const options = entry.sessionConfigOptions.get(sessionId) ?? [];
    const applied = entry.appliedOptions.get(sessionId) ?? {};
    const allowFallbackIds = entry.capabilities.supportsEffort || options.length > 0;

    if (model && applied.model !== model && !signal?.aborted) {
      const modelOpt = options.find(
        (o) =>
          o.category === "model" ||
          o.id === "model" ||
          /(^|[_-])model$/i.test(String(o.id ?? "")),
      );
      const configId = modelOpt?.id ?? (allowFallbackIds ? "model" : null);
      if (configId) {
        const mappedModel = this.resolveSelectOptionValue(modelOpt, model);
        try {
          const resp = await this.requestWithTimeoutAndAbort(
            entry.conn.agent.request(
              acp.methods.agent.session.setConfigOption,
              { sessionId, configId, value: mappedModel },
            ),
            { label: "session/setConfigOption", signal },
          );
          this.recordSessionConfigOptions(entry, sessionId, resp?.configOptions);
          applied.model = model;
          delete applied.effort;
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError) {
            throw err;
          }
          if (signal?.aborted) {
            return;
          }
          // Agent does not support changing this config option; proceed gracefully
        }
      }
    }

    if (effort && applied.effort !== effort && !signal?.aborted) {
      const latestOptions = entry.sessionConfigOptions.get(sessionId) ?? options;
      const effortOpt = latestOptions.find((o) => {
        const id = String(o.id ?? "");
        const name = String(o.name ?? "");
        return (
          o.category === "thought_level" ||
          /(effort|reasoning|thought)/i.test(id) ||
          /(effort|reasoning|thought)/i.test(name)
        );
      });
      // Do not spam failing fallback `setConfigOption("effort")` calls when the provider
      // already advertised non-empty `configOptions` with no effort option.
      const configId =
        effortOpt?.id ??
        (latestOptions.length === 0 && entry.capabilities.supportsEffort ? "effort" : null);
      if (configId) {
        const mappedEffort = this.resolveSelectOptionValue(effortOpt, effort);
        try {
          const resp = await this.requestWithTimeoutAndAbort(
            entry.conn.agent.request(
              acp.methods.agent.session.setConfigOption,
              { sessionId, configId, value: mappedEffort },
            ),
            { label: "session/setConfigOption", signal },
          );
          this.recordSessionConfigOptions(entry, sessionId, resp?.configOptions);
          applied.effort = effort;
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError) {
            throw err;
          }
          if (signal?.aborted) {
            return;
          }
          // Agent does not support effort config option; proceed gracefully
        }
      }
    }

    entry.appliedOptions.set(sessionId, applied);

    // 1. ALWAYS synchronize harness-native permission mode FIRST (never early-return under full_access!)
    if (!signal?.aborted) {
      await this.syncSessionPermissionMode(entry, sessionId, effectiveMode, signal);
    }

    // 2. Apply orthogonal persisted native modeId (e.g. `/plan` or `collaboration_mode`) AFTER permission mode
    if (modeId && !signal?.aborted) {
      const modeInfo = entry.sessionModes.get(sessionId);
      const requestedClassified = this.classifyModeForSession(entry, sessionId, modeId);
      const isForbiddenOnReadOnly = isReadOnly && requestedClassified.requiresWritePermission;
      const isForbiddenEscalation =
        (effectiveMode === "ask" || effectiveMode === "auto_edit") &&
        (requestedClassified.semantic === "bypass" || requestedClassified.semantic === "auto");
      const alreadyApplied =
        entry.appliedModes.get(sessionId) === modeId || modeInfo?.currentModeId === modeId;
      if (!isForbiddenOnReadOnly && !isForbiddenEscalation && !alreadyApplied) {
        const ok = await this.applyModeOnEntry(entry, sessionId, modeId, signal);
        if (ok) {
          this.emitNativeMetaSnapshot(entry, sessionId);
        }
      }
    }

    // 3. Apply persisted extra provider-specific configOptions (e.g. fast, collaboration_mode)
    if (extraConfigOptions && !signal?.aborted) {
      const appliedExtra = { ...(entry.appliedExtraConfigOptions.get(sessionId) ?? {}) };
      let extraChanged = false;
      for (const [configId, rawVal] of Object.entries(extraConfigOptions)) {
        if (signal?.aborted) break;
        if (!configId || typeof rawVal !== "string") continue;
        if (appliedExtra[configId] === rawVal) continue;
        const latestOptions = entry.sessionConfigOptions.get(sessionId) ?? options;
        const opt = latestOptions.find((o) => String(o.id ?? "") === configId);
        const mappedVal = this.resolveSelectOptionValue(opt, rawVal);
        if (
          isReadOnly &&
          this.isForbiddenL0ModeConfigChange(entry, sessionId, configId, rawVal, mappedVal, opt)
        ) {
          continue;
        }
        try {
          const resp = await this.requestWithTimeoutAndAbort(
            entry.conn.agent.request(acp.methods.agent.session.setConfigOption, {
              sessionId,
              configId,
              value: mappedVal,
            }),
            { label: "session/setConfigOption", signal },
          );
          if (resp?.configOptions) {
            this.recordSessionConfigOptions(entry, sessionId, resp.configOptions, { emit: false });
          }
          appliedExtra[configId] = rawVal;
          extraChanged = true;
        } catch (err) {
          if (err instanceof AcpSetupTimeoutError) throw err;
          if (signal?.aborted) return;
          // Ignore unsupported extra config option gracefully
        }
      }
      entry.appliedExtraConfigOptions.set(sessionId, appliedExtra);
      if (extraChanged) {
        this.emitNativeMetaSnapshot(entry, sessionId);
      }
    }
  }

  private async evictProcess(poolKey: string, entry: WarmProcessEntry): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.alive = false;
    this.drainingEntries.delete(entry);
    if (this.pool.get(poolKey) === entry) {
      this.pool.delete(poolKey);
    }
    if (entry.warmHandle) {
      await entry.warmHandle.dispose();
      return;
    }
    try {
      entry.conn?.close();
    } catch {
      // ignore
    }
    entry.child.stdin.destroy();
    entry.child.stdout.destroy();
    entry.child.stderr.destroy();
    if (entry.child.pid) {
      await killProcessTree(entry.child.pid, 500).catch(() => undefined);
    }
    await Promise.race([entry.childClosed, new Promise<void>((r) => setTimeout(r, 2000))]);
    entry.cleanupSandbox();
  }
}
