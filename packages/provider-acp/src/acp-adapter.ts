import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  killProcessTree,
  prepareSandboxedCommand,
  type SandboxSpec,
} from "@nous/node-runtimes";
import {
  classifyToolCategory,
  isGenuineDelegationToolName,
  isNativeSubagentSpawnTool,
  isNousHubMcpServerName,
  isToolCallMutating,
  parseSubagentCallId,
  type AcpExtensionEventPayload,
  type AcpPermissionPolicy,
  type ApprovalDecision,
  type ArtifactRef,
  type CanonicalTurnEvent,
  type EffortLevel,
  type McpServerConfig,
  type PermissionLevel,
  type PlanEntry,
  type PlanEntryPriority,
  type PlanEntryStatus,
  type PlanUpdateEvent,
  type ProviderCapabilities,
  type StepUsageEvent,
  type ToolCategory,
} from "@nous/protocol";
import { GenerationPhaseTimer } from "./generation-timer.js";
import {
  extractAcpExtensionFromSessionUpdate,
  extractAcpExtensionNotification,
} from "./acp-extensions.js";
import {
  canUseNativeAcpFork,
  executeAcpNativeFork,
  type AcpForkSessionOptions,
  type AcpForkSessionResult,
} from "./acp-fork.js";
import { sanitizeAgentEnv } from "./env-sanitizer.js";
import { AcpTurnError, classifyProviderError } from "./error-classifier.js";

export interface AcpServerLaunchConfig {
  id: string;
  command: string;
  args?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  /** Provider-specific writable state/auth dirs merged when explicit OS sandboxing (`useSandbox: true`) is enabled. */
  sandboxAllowWriteDirs?: string[];
  /** Optional provider-level ACP permission policy (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy?: AcpPermissionPolicy;
  /**
   * Optional CLI bypass flags (e.g. `--dangerously-skip-permissions`) injected ONLY into an
   * isolated non-`L0` warm process pool when `effectiveAcpPolicy === "bypass"`.
   * NEVER injected into shared or `L0` processes.
   */
  cliBypassArgs?: string[];
  /** Optional hint that this ACP provider emits cumulative running-total `usage_update` payloads. */
  explicitCumulative?: boolean;
  /** Codex cold-start takes 10-15s; Phase 0 locked default >= 35s. */
  initializeTimeoutMs?: number;
  /** Per-RPC timeout for setup calls (`session/new`, `session/resume`, `session/load`, `session/setConfigOption`), default 30s. */
  setupRpcTimeoutMs?: number;
  /** Resettable inactivity watchdog timeout during `session/prompt` (default 300_000 ms; paused while L2 approvals are pending; <=0 disables). */
  turnInactivityTimeoutMs?: number;
  /** Idle timeout before a warm pooled ACP child process is evicted (default 5 min). */
  idleTimeoutMs?: number;
  /** Maximum simultaneous warm processes per adapter (default 8). */
  maxWarmProcesses?: number;
}

export interface AcpApprovalPrompt {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpRunTurnOptions {
  runId?: string;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  /** Compact incremental context refresh (e.g. updated Workstream briefMd) prepended on Turn 2+ warm resume. */
  systemContextUpdate?: string;
  /** Ephemeral per-turn context (e.g. live parent session snapshot for sidechats; injected per turn, never persisted). */
  ephemeralContext?: string;
  model?: string;
  effort?: EffortLevel;
  nativeSessionRef?: string;
  /** Turn permission level (`L0` | `L1` | `L2`) used to isolate warm ACP pools and hard-block CLI bypass for `L0`. */
  permissionLevel?: PermissionLevel;
  /** Optional per-turn ACP permission policy override (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy?: AcpPermissionPolicy;
  artifacts?: ArtifactRef[];
  sandbox?: SandboxSpec | null;
  mcpServers?: McpServerConfig[];
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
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
}

export interface AcpTurnResult {
  stopReason: string;
  finalText: string;
  sessionId: string;
  capabilities: ProviderCapabilities;
  /** PID of the ACP child process that executed this turn (verifies warm-pool reuse). */
  pid?: number;
  /** True when `nativeSessionRef` was reused/resumed without creating a blank session. */
  resumed: boolean;
  usage?: AcpUsageMetrics;
  /** Number of conservatively mutating tool calls observed during this turn (Zero-Mutation Gate). */
  mutatingToolCalls?: number;
}

export interface AcpSteerResult {
  delivered: boolean;
  mode: "native_steer" | "prompt_followup" | "not_running";
}

interface TrackedSubagentState {
  subagentId: string;
  parentCallId?: string;
  role?: string;
  agentType?: string;
  promptPreview?: string;
  startedAt: number;
  spawnEmitted: boolean;
  doneEmitted: boolean;
  isAsyncLauncher: boolean;
}

interface PendingSubagentSpawnMeta {
  role?: string;
  agentType?: string;
  promptPreview?: string;
  isAsyncLauncher: boolean;
  startedAt: number;
  subagentId?: string;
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
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  textChunks: string[];
  toolStartTimes: Map<string, number>;
  toolNamesByCallId: Map<string, { name?: string; title?: string; toolCategory?: ToolCategory }>;
  openClientScheduleTimers: Map<string, OpenClientScheduleTimerInfo>;
  toolSubagentMetaByCallId: Map<
    string,
    { isSubagentTool: boolean; subagentId: string; subagentRole?: string }
  >;
  subagentsById: Map<string, TrackedSubagentState>;
  subagentSpawnByParentCallId: Map<string, PendingSubagentSpawnMeta>;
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
  queuedSteers: Array<{ steerId?: string; text: string }>;
  genTimer: GenerationPhaseTimer;
  pendingApprovalCount: number;
  onActivity?: () => void;
  onApprovalPauseChanged?: () => void;
}

interface WarmProcessEntry {
  key: string;
  cwd: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  pid?: number;
  childClosed: Promise<void>;
  cleanupSandbox: () => void;
  conn: acp.ClientConnection;
  capabilities: ProviderCapabilities;
  supportsNativeSystemPrompt: boolean;
  supportsSessionResumeMethod: boolean;
  supportsSessionLoadMethod: boolean;
  supportsSessionForkMethod: boolean;
  supportsImagePrompt: boolean;
  stderrBuf: string;
  knownSessions: Set<string>;
  sessionHubMcpUrls: Map<string, string>;
  sessionConfigOptions: Map<string, acp.SessionConfigOption[]>;
  appliedOptions: Map<string, { model?: string; effort?: string }>;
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

const MAX_INLINE_IMAGE_ARTIFACT_BYTES = 10 * 1024 * 1024;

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

function mapDecisionToAcpOption(
  decision: ApprovalDecision,
  options: Array<{ optionId: string; name: string; kind: string }>,
): string {
  // Always map approved decisions (`allow_once` / `allow_session` / `allow_tree`) to `allow_once`
  // at the ACP subprocess boundary so Nous's own fine-grained 4-tier policy, scoped grant cache,
  // and `readOnlyRoots` guard continue intercepting subsequent commands instead of delegating a
  // blanket `allow_always` to the external ACP CLI.
  if (decision === "allow_once" || decision === "allow_session" || decision === "allow_tree") {
    return (
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  return (
    options.find((o) => o.kind === "reject_once")?.optionId ??
    options.find((o) => o.kind === "reject_always")?.optionId ??
    options[options.length - 1]?.optionId ??
    "reject_once"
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
  "--yolo",
  "--full-auto",
] as const;

const PAIRED_CLI_BYPASS_FLAGS: ReadonlyArray<{ flag: string; bypassValue: string }> = [
  { flag: "--permission-mode", bypassValue: "bypasspermissions" },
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

export function isAgyAcpConfig(config: Pick<AcpServerLaunchConfig, "id" | "command">): boolean {
  const cmdBase = (config.command.split(/[\\/]/).pop() ?? "").toLowerCase();
  return (
    config.id === "agy-acp" ||
    cmdBase === "agy" ||
    cmdBase === "agy.exe" ||
    cmdBase === "agy.cmd"
  );
}

/**
 * Computes the warm ACP child process pool key, strictly partitioning processes by
 * `(providerId, cwd, sandbox, permissionLevel, effectiveAcpPolicy)` so `L0` read-only
 * sessions can NEVER share a warm process with `L1`/`L2` or CLI-bypass workers.
 */
export function computePoolKey(
  providerId: string,
  cwd: string,
  sandbox: SandboxSpec | null | undefined,
  permissionLevel?: PermissionLevel,
  acpPermissionPolicy: AcpPermissionPolicy = "auto_l1",
): string {
  const normCwd = resolve(cwd);
  const permBucket = permissionLevel ?? "unspecified";
  // Fail-closed: L0 and unspecified permission levels can never land in a bypass bucket.
  const effectivePolicy: AcpPermissionPolicy =
    (permBucket === "L0" || permBucket === "unspecified") && acpPermissionPolicy === "bypass"
      ? "strict_ask"
      : acpPermissionPolicy;
  const sandboxSig = sandbox
    ? JSON.stringify({
        allowWriteDirs: [...sandbox.allowWriteDirs].map((d) => resolve(d)).sort(),
        denyReadDirs: [...(sandbox.denyReadDirs ?? [])].map((d) => resolve(d)).sort(),
        denyWriteDirs: [...(sandbox.denyWriteDirs ?? [])].map((d) => resolve(d)).sort(),
        allowedDomains: [...(sandbox.allowedDomains ?? [])].sort(),
      })
    : "unsandboxed";
  const digest = createHash("sha256")
    .update(`${providerId}\0${normCwd}\0${sandboxSig}\0${permBucket}\0${effectivePolicy}`)
    .digest("hex")
    .slice(0, 16);
  return `${providerId}:${digest}`;
}

/**
 * Resolves the exact CLI args used to spawn an ACP worker for `(permissionLevel, effectiveAcpPolicy)`.
 * Hard-enforces:
 * - Any CLI bypass flags present in `config.args` are ALWAYS stripped first (single, `=value`, and paired forms).
 * - CLI bypass flags are ONLY appended when `permissionLevel` is explicitly non-`L0` (`"L1"` or `"L2"`)
 *   AND `effectiveAcpPolicy === "bypass"`.
 */
export function resolveEffectiveSpawnArgs(
  config: AcpServerLaunchConfig,
  permissionLevel: PermissionLevel | undefined,
  effectiveAcpPolicy: AcpPermissionPolicy,
): string[] {
  const { cleanArgs: baseArgs, extractedBypassArgs } = stripCliBypassFlags(config.args ?? []);
  const allowCliBypass =
    permissionLevel !== undefined &&
    permissionLevel !== "L0" &&
    effectiveAcpPolicy === "bypass";
  if (!allowCliBypass) {
    return baseArgs;
  }
  const bypassArgs =
    config.cliBypassArgs && config.cliBypassArgs.length > 0
      ? mergeCliBypassArgs(config.cliBypassArgs, extractedBypassArgs)
      : extractedBypassArgs.length > 0
        ? extractedBypassArgs
        : isAgyAcpConfig(config)
          ? ["--dangerously-skip-permissions"]
          : [];
  return [...baseArgs, ...bypassArgs];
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
  const uncachedInput = inputIsExclusive ? input : Math.max(0, totalInput - cachedRead);

  return {
    inputTokens: totalInput,
    uncachedInputTokens: uncachedInput,
    cachedTokens: cachedRead,
    outputTokens: output,
    ...(explicitPeakRaw !== null ? { peakContextTokens: Math.max(0, Math.trunc(explicitPeakRaw)) } : {}),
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
  return {
    usage:
      explicitPeakContext !== null
        ? { ...baseUsage, peakContextTokens: explicitPeakContext }
        : baseUsage,
    explicitPeakContext,
  };
}

function sumUsageMetrics(updates: readonly AcpUsageMetrics[]): AcpUsageMetrics {
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let hasUncached = false;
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
  }
  return {
    inputTokens,
    ...(hasUncached ? { uncachedInputTokens } : {}),
    cachedTokens,
    outputTokens,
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
  }

  return {
    inputTokens: Math.max(0, Math.trunc(inputTokens)),
    ...(hasUncached ? { uncachedInputTokens: Math.max(0, Math.trunc(uncachedInputTokens)) } : {}),
    cachedTokens: Math.max(0, Math.trunc(cachedTokens)),
    outputTokens: Math.max(0, Math.trunc(outputTokens)),
    ...(peakContextTokens !== undefined
      ? { peakContextTokens: Math.max(0, Math.trunc(peakContextTokens)) }
      : {}),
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

  return {
    inputTokens: totals.inputTokens,
    ...(totals.uncachedInputTokens !== undefined
      ? { uncachedInputTokens: totals.uncachedInputTokens }
      : {}),
    cachedTokens: totals.cachedTokens,
    outputTokens: totals.outputTokens,
    peakContextTokens: Math.max(0, Math.trunc(peakContextTokens)),
  };
}

/**
 * Resolves a normalized protocol `ToolCategory` from ACP `tool_call` / `tool_call_update` name & title.
 * Prefers `name` (canonical tool identifier) and falls back to `title` (often command preview) when `name` is generic.
 */
export function resolveAcpToolCategory(
  name?: string | null,
  title?: string | null,
): ToolCategory {
  if (typeof name === "string" && name.trim().length > 0) {
    const byName = classifyToolCategory(name);
    if (byName !== "other") return byName;
  }
  if (typeof title === "string" && title.trim().length > 0) {
    const byTitle = classifyToolCategory(title);
    if (byTitle !== "other") return byTitle;
  }
  return classifyToolCategory(name ?? title ?? "");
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

/**
 * Extracts structured role, type, and prompt preview metadata from a native subagent spawn tool input.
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
  const promptPreview = rawPrompt ? rawPrompt.replace(/\s+/g, " ").trim().slice(0, 280) : undefined;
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
  const isAsyncLauncher = candidates.some((c) =>
    /(?:^|[:/__])(?:invoke_subagent|spawn_subagent|launch_subagent|swarm)$/i.test(c),
  );

  return {
    ...(role ? { role } : {}),
    ...(agentType ? { agentType } : {}),
    ...(promptPreview ? { promptPreview } : {}),
    isAsyncLauncher,
    startedAt: Date.now(),
    ...(explicitSubagentId ? { explicitSubagentId } : {}),
  };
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

function extractSubagentSummaryPreview(rawOutput: unknown): string | undefined {
  const rawText =
    typeof rawOutput === "string"
      ? rawOutput
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput)
        : "";
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 380) : undefined;
}

function extractSubagentMetaFromUpdateEnvelope(
  toolCallId: string,
  rawMeta: unknown,
  rawInput: unknown,
  spawnByParentCallId: Map<string, PendingSubagentSpawnMeta>,
  isSpawnTool: boolean,
): { subagentId: string; role?: string } | null {
  const parsed = parseSubagentCallId(toolCallId);
  if (parsed) {
    const metaObj =
      rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : null;
    const role = pickNonEmptyString(metaObj, ["subagentRole", "role", "Role"])?.slice(0, 128);
    return { subagentId: parsed.subagentId, ...(role ? { role } : {}) };
  }
  if (isSpawnTool) return null;

  const metaObj =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : null;
  const metaSubagentId = pickNonEmptyString(metaObj, [
    "subagentId",
    "subagent_id",
    "conversationId",
    "conversation_id",
    "agentId",
    "agent_id",
  ]);
  if (metaSubagentId) {
    const role = pickNonEmptyString(metaObj, ["subagentRole", "role", "Role"])?.slice(0, 128);
    return { subagentId: metaSubagentId, ...(role ? { role } : {}) };
  }

  const parentToolCallId = pickNonEmptyString(metaObj, [
    "parentToolCallId",
    "parent_tool_call_id",
    "parentCallId",
  ]);
  if (parentToolCallId) {
    const parentSpawn = spawnByParentCallId.get(parentToolCallId);
    if (parentSpawn) {
      const id = parentSpawn.subagentId ?? parentToolCallId;
      parentSpawn.subagentId = id;
      return { subagentId: id, ...(parentSpawn.role ? { role: parentSpawn.role } : {}) };
    }
  }

  const inputObj = tryParseJsonRecord(rawInput);
  const inputSubagentId = pickNonEmptyString(inputObj, ["subagentId", "subagent_id"]);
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

  const roundInput = Math.max(0, Math.trunc(totals.inputTokens));
  const roundCached = Math.max(0, Math.trunc(totals.cachedTokens));
  const roundUncached = Math.max(
    0,
    Math.trunc(totals.uncachedInputTokens ?? Math.max(0, roundInput - roundCached)),
  );
  const roundOutput = Math.max(0, Math.trunc(totals.outputTokens));

  return {
    type: "step_usage",
    inputTokens: priorIn + roundInput,
    cachedTokens: priorCached + roundCached,
    uncachedInputTokens: priorUncached + roundUncached,
    outputTokens: priorOut + roundOutput,
    currentContextTokens: Math.max(0, Math.trunc(currentContextTokens)),
    stepIndex: Math.max(0, Math.trunc(stepIndex)),
  };
}

function extractPromptResponseUsage(
  promptRes: acp.PromptResponse,
  providerId?: string,
): AcpUsageMetrics | null {
  const asAny = promptRes as Record<string, unknown>;
  const direct = normalizeAcpUsage(asAny.usage, providerId);
  if (direct) return direct;
  const meta = asAny._meta as Record<string, unknown> | undefined;
  return normalizeAcpUsage(meta?.usage ?? meta, providerId);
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
 * Builds ACP `ContentBlock[]` for `session/prompt`, converting image artifacts into native
 * ACP `image` blocks when the agent advertises `promptCapabilities.image` (fetching over the
 * signed Hub `downloadUrl` with SHA-256 verification), and falling back to standard ACP
 * `resource_link` blocks for non-image files or non-image-capable agents.
 */
async function buildPromptContentBlocks(
  effectivePrompt: string,
  artifacts: ArtifactRef[] | undefined,
  supportsImagePrompt: boolean,
): Promise<acp.ContentBlock[]> {
  const blocks: acp.ContentBlock[] = [{ type: "text", text: effectivePrompt }];
  if (!artifacts || artifacts.length === 0) return blocks;

  for (const art of artifacts) {
    const isImage = art.mime.toLowerCase().startsWith("image/");
    if (
      supportsImagePrompt &&
      isImage &&
      art.downloadUrl &&
      art.byteSize <= MAX_INLINE_IMAGE_ARTIFACT_BYTES
    ) {
      try {
        const res = await fetch(art.downloadUrl, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const actualSha = createHash("sha256").update(buf).digest("hex");
          if (!art.sha256 || actualSha === art.sha256) {
            blocks.push({
              type: "image",
              data: buf.toString("base64"),
              mimeType: art.mime,
              uri: art.downloadUrl,
            });
            continue;
          }
        }
      } catch {
        // Fall back gracefully to resource_link so transient fetch failures never abort the turn
      }
    }

    if (art.downloadUrl) {
      blocks.push({
        type: "resource_link",
        uri: art.downloadUrl,
        name: art.filename ?? art.artifactId,
        mimeType: art.mime,
      });
    }
  }

  return blocks;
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
const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 300_000;

class AcpSetupTimeoutError extends Error {
  public readonly isSetupTimeout = true;
  constructor(message: string) {
    super(message);
    this.name = "AcpSetupTimeoutError";
  }
}

export class AcpProviderAdapter {
  private readonly initTimeoutMs: number;
  private readonly setupRpcTimeoutMs: number;
  private readonly turnInactivityTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxWarmProcesses: number;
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

  constructor(private readonly config: AcpServerLaunchConfig) {
    this.initTimeoutMs = config.initializeTimeoutMs ?? 35_000;
    this.setupRpcTimeoutMs = config.setupRpcTimeoutMs ?? DEFAULT_SETUP_RPC_TIMEOUT_MS;
    this.turnInactivityTimeoutMs =
      config.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS;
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

  public get warmProcessCount(): number {
    return this.pool.size;
  }

  /**
   * Steers an in-flight ACP turn identified by `runId`.
   * Uses native ACP `session/steer` notification when advertised, otherwise queues
   * an immediate same-turn follow-up prompt so no steering instruction is lost.
   */
  public async steer(
    runId: string,
    text: string,
    opts?: { steerId?: string },
  ): Promise<AcpSteerResult> {
    const active = this.activeRuns.get(runId);
    if (!active || !active.entry.alive) {
      return { delivered: false, mode: "not_running" };
    }
    if (active.entry.capabilities.supportsSteer) {
      await active.entry.conn.agent.notify("session/steer", {
        sessionId: active.sessionId,
        prompt: [{ type: "text", text }],
        text,
      });
      active.turn.onEvent({
        type: "steer_consumed",
        ...(opts?.steerId ? { steerId: opts.steerId } : {}),
        mode: "native_steer",
        consumedAt: Date.now(),
      });
      return { delivered: true, mode: "native_steer" };
    }
    active.turn.queuedSteers.push({
      ...(opts?.steerId ? { steerId: opts.steerId } : {}),
      text,
    });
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

    const effectiveAcpPolicy: AcpPermissionPolicy =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy ?? "auto_l1";
    const poolKey = computePoolKey(
      this.config.id,
      opts.cwd,
      opts.sandbox,
      opts.permissionLevel,
      effectiveAcpPolicy,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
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
        signal: opts.signal,
      });

      if (res.strategy === "native_acp" && res.nativeSessionRef) {
        if (targetCwd === entry.cwd) {
          entry.knownSessions.add(res.nativeSessionRef);
        }
        if (res.configOptions) {
          this.recordSessionConfigOptions(entry, res.nativeSessionRef, res.configOptions);
        }
        if (entry.supportsNativeSystemPrompt && opts.systemPrompt?.trim()) {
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
    await Promise.allSettled(matching.map(([key, entry]) => this.evictProcess(key, entry)));
  }

  public async runTurn(opts: AcpRunTurnOptions): Promise<AcpTurnResult> {
    if (opts.signal?.aborted) {
      return {
        stopReason: "cancelled",
        finalText: "",
        sessionId: opts.nativeSessionRef ?? "",
        capabilities: { ...DEFAULT_CAPABILITIES },
        resumed: false,
      };
    }

    const effectiveAcpPolicy: AcpPermissionPolicy =
      opts.acpPermissionPolicy ?? this.config.acpPermissionPolicy ?? "auto_l1";
    const poolKey = computePoolKey(
      this.config.id,
      opts.cwd,
      opts.sandbox,
      opts.permissionLevel,
      effectiveAcpPolicy,
    );
    const spawnArgs = resolveEffectiveSpawnArgs(
      this.config,
      opts.permissionLevel,
      effectiveAcpPolicy,
    );
    let entry: WarmProcessEntry;
    try {
      entry = await this.acquireWarmProcess(poolKey, opts, spawnArgs);
    } catch (err) {
      if (err instanceof AcpTurnError) throw err;
      const classified = classifyProviderError(err, {
        aborted: opts.signal?.aborted,
        provider: this.config.id,
      });
      throw new AcpTurnError(err, classified, 0);
    }
    if (opts.signal?.aborted) {
      return {
        stopReason: "cancelled",
        finalText: "",
        sessionId: opts.nativeSessionRef ?? "",
        capabilities: entry.capabilities,
        pid: entry.pid,
        resumed: false,
      };
    }
    entry.inFlightCount++;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    const runId = opts.runId ?? `run_${randomUUID().slice(0, 12)}`;
    let sessionId = "";
    let turnFailedTransport = false;

    try {
      const mcpServers = toAcpMcpServers(opts.mcpServers);
      const mcpAttachStartedAt = Date.now();
      const {
        sessionId: resolvedSessionId,
        resumed,
        attachedMcpInThisProcess,
      } = await this.resolveOrCreateSession(entry, opts, mcpServers);
      sessionId = resolvedSessionId;

      if (opts.signal?.aborted) {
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
      if (attachedMcpInThisProcess && entry.capabilities.supportsMcpOverAcp && opts.mcpServers?.length) {
        await waitForHubMcpToolsReady(opts.mcpServers, {
          signal: opts.signal,
          sinceMs: mcpAttachStartedAt,
        });
      }

      if (opts.signal?.aborted) {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
        };
      }

      // Apply model & effort config options if requested and changed
      await this.applySessionConfigOptions(entry, sessionId, opts.model, opts.effort, opts.signal);

      if (opts.signal?.aborted) {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
        };
      }

      // Prepare prompt text:
      // - On a fresh session lacking native systemPrompt support, prepend `<system_instructions>` once.
      // - On a resumed warm session (`nativeSessionRef` present & resumed) with `systemContextUpdate`,
      //   prepend a compact `[SYSTEM_CONTEXT_UPDATE]` block so updated Workstream briefMd reaches Turn 2+.
      // - If `ephemeralContext` is provided (e.g. Side Chat live parent snapshot), prepend it on every turn
      //   right before the user's question (never persisted into SQLite `session_events`).
      const promptWithEphemeral = opts.ephemeralContext?.trim()
        ? `${opts.ephemeralContext.trim()}\n\n${opts.prompt}`
        : opts.prompt;
      let effectivePrompt = promptWithEphemeral;
      if (
        opts.systemPrompt?.trim() &&
        !resumed &&
        !entry.systemPromptAppliedSessions.has(sessionId)
      ) {
        effectivePrompt = `<system_instructions>\n${opts.systemPrompt.trim()}\n</system_instructions>\n\n${promptWithEphemeral}`;
        entry.systemPromptAppliedSessions.add(sessionId);
      } else if (resumed && opts.nativeSessionRef && opts.systemContextUpdate?.trim()) {
        effectivePrompt = `[SYSTEM_CONTEXT_UPDATE]\n${opts.systemContextUpdate.trim()}\n[/SYSTEM_CONTEXT_UPDATE]\n\n${promptWithEphemeral}`;
      }

      const turnCtx: ActiveTurnContext = {
        runId,
        sessionId,
        hubSessionId: extractHubSessionIdFromMcpServers(opts.mcpServers),
        onEvent: opts.onEvent,
        onApprovalRequest: opts.onApprovalRequest,
        textChunks: [],
        toolStartTimes: new Map(),
        toolNamesByCallId: new Map(),
        openClientScheduleTimers: new Map(),
        toolSubagentMetaByCallId: new Map(),
        subagentsById: new Map(),
        subagentSpawnByParentCallId: new Map(),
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
        genTimer: new GenerationPhaseTimer(Date.now()),
        pendingApprovalCount: 0,
      };

      entry.activeTurnsBySession.set(sessionId, turnCtx);
      this.activeRuns.set(runId, { entry, sessionId, turn: turnCtx });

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
      const inactivityPromise = new Promise<never>((_, reject) => {
        inactivityReject = reject;
      });
      inactivityPromise.catch(() => undefined);

      const clearInactivityTimer = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
      };

      const armInactivityTimer = () => {
        clearInactivityTimer();
        if (
          this.turnInactivityTimeoutMs <= 0 ||
          inactivityTimedOut ||
          opts.signal?.aborted ||
          turnCtx.pendingApprovalCount > 0
        ) {
          return;
        }
        inactivityTimer = setTimeout(() => {
          if (turnCtx.pendingApprovalCount > 0 || opts.signal?.aborted || inactivityTimedOut) {
            return;
          }
          inactivityTimedOut = true;
          turnFailedTransport = true;
          void entry.conn.agent
            .notify(acp.methods.agent.session.cancel, { sessionId })
            .catch(() => undefined);
          const openTimers = [...turnCtx.openClientScheduleTimers.values()];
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
            const streamedNote =
              turnCtx.textChunks.join("").trim().length > 0
                ? " Assistant text was already streamed before the turn stalled."
                : "";
            timeoutMsg +=
              ` — blocked by unresolved client-native schedule timer [${timerSummary}].${streamedNote}` +
              ` Client-native \`schedule\` timers keep the ACP turn open and are cancelled on timeout; use Hub MCP \`nous_schedule_wakeup\` instead for non-blocking delayed wakeups.`;
          }
          const timeoutErr = new Error(timeoutMsg);
          const classified = classifyProviderError(timeoutErr, {
            stderr: entry.stderrBuf,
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
            ),
          );
        }, this.turnInactivityTimeoutMs);
        inactivityTimer.unref?.();
      };

      turnCtx.onActivity = () => {
        armInactivityTimer();
      };
      turnCtx.onApprovalPauseChanged = () => {
        if (turnCtx.pendingApprovalCount > 0) {
          clearInactivityTimer();
        } else {
          armInactivityTimer();
        }
      };

      const onAbort = () => {
        clearInactivityTimer();
        void entry.conn.agent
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

      try {
        const promptBlocks = await buildPromptContentBlocks(
          effectivePrompt,
          opts.artifacts,
          entry.supportsImagePrompt,
        );
        const roundUsages: AcpUsageMetrics[] = [];
        armInactivityTimer();
        const firstPromptReq = entry.conn.agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: promptBlocks,
        });
        firstPromptReq.catch(() => undefined);
        let promptRes = await Promise.race([
          firstPromptReq,
          cancelGracePromise,
          inactivityPromise,
        ]);

        // Drain any non-native queued steers seamlessly before finishing the turn,
        // explicitly accumulating billing totals across every prompt round and taking max peakContextTokens.
        while (
          turnCtx.queuedSteers.length > 0 &&
          promptRes.stopReason !== "cancelled" &&
          !opts.signal?.aborted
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
          turnCtx.openClientScheduleTimers.clear();
          turnCtx.explicitCumulative = Boolean(this.config.explicitCumulative);

          const nextSteer = turnCtx.queuedSteers.shift()!;
          opts.onEvent({
            type: "steer_consumed",
            ...(nextSteer.steerId ? { steerId: nextSteer.steerId } : {}),
            mode: "prompt_followup",
            consumedAt: Date.now(),
          });
          armInactivityTimer();
          const steerPromptReq = entry.conn.agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: nextSteer.text }],
          });
          steerPromptReq.catch(() => undefined);
          promptRes = await Promise.race([
            steerPromptReq,
            cancelGracePromise,
            inactivityPromise,
          ]);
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
          });
        }

        // Settle any still-open async native subagents before finalizing the parent turn
        const settleStatus = promptRes.stopReason === "cancelled" ? "cancelled" : "completed";
        const settleNow = Date.now();
        for (const sub of turnCtx.subagentsById.values()) {
          if (sub.doneEmitted) continue;
          sub.doneEmitted = true;
          opts.onEvent({
            type: "subagent_done",
            subagentId: sub.subagentId,
            ...(sub.parentCallId ? { parentCallId: sub.parentCallId } : {}),
            ...(sub.role ? { role: sub.role } : {}),
            status: settleStatus,
            durationMs: Math.max(0, settleNow - sub.startedAt),
          });
        }

        const finalText = turnCtx.textChunks.join("");
        opts.onEvent({
          type: "done",
          finalText,
          nativeSessionRef: sessionId,
        });

        return {
          stopReason: promptRes.stopReason,
          finalText,
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
          usage,
          mutatingToolCalls: turnCtx.mutatingToolCallIds.size,
        };
      } catch (err) {
        if (opts.signal?.aborted && turnFailedTransport) {
          const finalText = turnCtx.textChunks.join("");
          return {
            stopReason: "cancelled",
            finalText,
            sessionId,
            capabilities: entry.capabilities,
            pid: entry.pid,
            resumed,
            mutatingToolCalls: turnCtx.mutatingToolCallIds.size,
          };
        }
        const turnErr =
          err instanceof AcpTurnError
            ? err
            : new AcpTurnError(
                err,
                classifyProviderError(err, {
                  stderr: entry.stderrBuf,
                  aborted: opts.signal?.aborted,
                  exitCode: entry.child.exitCode,
                  signalCode: entry.child.signalCode,
                  provider: this.config.id,
                }),
                turnCtx.mutatingToolCallIds.size,
              );
        if (
          !entry.alive ||
          entry.conn.signal.aborted ||
          entry.child.exitCode !== null ||
          entry.child.signalCode !== null ||
          turnErr.classified.errorClass === "process_crash" ||
          turnErr.classified.errorClass === "provider_timeout"
        ) {
          turnFailedTransport = true;
        }
        throw turnErr;
      } finally {
        clearInactivityTimer();
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        entry.activeTurnsBySession.delete(sessionId);
        this.activeRuns.delete(runId);
      }
    } catch (err) {
      if (opts.signal?.aborted && err instanceof Error && err.name === "AbortError") {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed: false,
        };
      }
      const transportDead =
        !entry.alive ||
        entry.conn.signal.aborted ||
        entry.child.exitCode !== null ||
        entry.child.signalCode !== null;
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
        stderr: entry.stderrBuf,
        aborted: opts.signal?.aborted,
        exitCode: entry.child.exitCode,
        signalCode: entry.child.signalCode,
        provider: this.config.id,
      });
      if (
        transportDead ||
        err instanceof AcpSetupTimeoutError ||
        classified.errorClass === "process_crash" ||
        classified.errorClass === "provider_timeout"
      ) {
        turnFailedTransport = true;
      }
      throw new AcpTurnError(err, classified, 0);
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
      } else if (turnFailedTransport || entry.draining) {
        // Detach from pool so new turns spawn a clean process, but NEVER kill the child
        // while sibling concurrent sessions are still running on this warm process.
        entry.draining = true;
        if (this.pool.get(poolKey) === entry) {
          this.pool.delete(poolKey);
        }
        this.drainingEntries.add(entry);
        if (entry.inFlightCount === 0) {
          await this.evictProcess(poolKey, entry);
        }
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

  private async acquireWarmProcess(
    poolKey: string,
    opts: AcpRunTurnOptions,
    spawnArgs: string[],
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

  private async spawnWarmProcess(
    poolKey: string,
    cwd: string,
    sandbox: SandboxSpec | null | undefined,
    spawnArgs: string[],
    spawnAbortSignal: AbortSignal,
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

    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...this.config.extraEnv },
    });

    const prepared = sandbox
      ? prepareSandboxedCommand(this.config.command, spawnArgs, sandbox)
      : {
          executable: this.config.command,
          args: spawnArgs,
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
      child,
      pid: child.pid,
      childClosed,
      cleanupSandbox: cleanupSandboxOnce,
      conn: null as unknown as acp.ClientConnection,
      capabilities: { ...DEFAULT_CAPABILITIES },
      supportsNativeSystemPrompt: false,
      supportsSessionResumeMethod: false,
      supportsSessionLoadMethod: false,
      supportsSessionForkMethod: false,
      supportsImagePrompt: false,
      stderrBuf: "",
      knownSessions: new Set(),
      sessionHubMcpUrls: new Map(),
      sessionConfigOptions: new Map(),
      appliedOptions: new Map(),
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

    const clientApp = acp
      .client({ name: "nous-node-agent" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        const p = ctx.params;
        const turn = entry.activeTurnsBySession.get(p.sessionId);
        turn?.genTimer.pauseForExternalWait(Date.now());
        if (turn) {
          turn.pendingApprovalCount += 1;
          turn.onApprovalPauseChanged?.();
        }
        let decision: ApprovalDecision;
        try {
          decision = turn?.onApprovalRequest
            ? await turn.onApprovalRequest({
                toolCallId: p.toolCall.toolCallId,
                title: p.toolCall.title ?? "Tool call",
                kind: p.toolCall.kind ?? undefined,
                rawInput: p.toolCall.rawInput,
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

        const optionId = mapDecisionToAcpOption(
          decision,
          p.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        );
        return { outcome: { outcome: "selected", optionId } };
      })
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        const { sessionId, update: u } = ctx.params;
        const activeTurn = entry.activeTurnsBySession.get(sessionId);
        activeTurn?.onActivity?.();
        if (u.sessionUpdate === "config_option_update") {
          this.recordSessionConfigOptions(entry, sessionId, u.configOptions);
          return;
        }
        const turn = activeTurn;
        if (!turn) return;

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

        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            if (u.content.type === "text") {
              if (u.content.text.length > 0) {
                turn.genTimer.onTokenDelta(Date.now());
              }
              turn.textChunks.push(u.content.text);
              turn.onEvent({ type: "text_delta", text: u.content.text });
            }
            break;
          case "agent_thought_chunk":
            if (u.content.type === "text") {
              if (u.content.text.length > 0) {
                turn.genTimer.onTokenDelta(Date.now());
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
            turn.genTimer.pauseForExternalWait(Date.now());
            const toolCategory = resolveAcpToolCategory(u.name, u.title);
            const toolKind =
              typeof (u as Record<string, unknown>).kind === "string"
                ? String((u as Record<string, unknown>).kind)
                : undefined;
            const rawMeta = (u as Record<string, unknown>)._meta;
            if (isToolCallMutating({ name: u.name, title: u.title, toolCategory, kind: toolKind })) {
              turn.mutatingToolCallIds.add(u.toolCallId);
            }

            const isSpawnTool = isNativeSubagentSpawnTool(u.name, u.title, u.rawInput);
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
                state = {
                  subagentId,
                  ...(subagentChildCtx.role ? { role: subagentChildCtx.role } : {}),
                  startedAt: Date.now(),
                  spawnEmitted: false,
                  doneEmitted: false,
                  isAsyncLauncher: true,
                };
                turn.subagentsById.set(subagentId, state);
              } else if (!state.role && subagentChildCtx.role) {
                state.role = subagentChildCtx.role;
              }
              subagentRole = state.role;
              if (!state.spawnEmitted) {
                state.spawnEmitted = true;
                turn.onEvent({
                  type: "subagent_spawn",
                  subagentId: state.subagentId,
                  ...(state.parentCallId ? { parentCallId: state.parentCallId } : {}),
                  ...(state.role ? { role: state.role } : {}),
                  ...(state.agentType ? { agentType: state.agentType } : {}),
                  ...(state.promptPreview ? { promptPreview: state.promptPreview } : {}),
                });
              }
              turn.toolSubagentMetaByCallId.set(u.toolCallId, {
                isSubagentTool: true,
                subagentId,
                ...(subagentRole ? { subagentRole } : {}),
              });
            } else if (isSpawnTool) {
              const spawnMeta = extractSubagentSpawnInputMeta(u.name, u.title, u.rawInput);
              turn.subagentSpawnByParentCallId.set(u.toolCallId, {
                ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                isAsyncLauncher: spawnMeta.isAsyncLauncher,
                startedAt: spawnMeta.startedAt,
                ...(spawnMeta.explicitSubagentId ? { subagentId: spawnMeta.explicitSubagentId } : {}),
              });
              subagentRole = spawnMeta.role;
              subagentPromptPreview = spawnMeta.promptPreview;
              if (spawnMeta.explicitSubagentId) {
                subagentId = spawnMeta.explicitSubagentId;
                const existing = turn.subagentsById.get(subagentId);
                const state: TrackedSubagentState = existing ?? {
                  subagentId,
                  parentCallId: u.toolCallId,
                  ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                  ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                  ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                  startedAt: spawnMeta.startedAt,
                  spawnEmitted: false,
                  doneEmitted: false,
                  isAsyncLauncher: spawnMeta.isAsyncLauncher,
                };
                if (existing) {
                  state.parentCallId = state.parentCallId ?? u.toolCallId;
                  if (spawnMeta.role) state.role = spawnMeta.role;
                  if (spawnMeta.agentType) state.agentType = spawnMeta.agentType;
                  if (spawnMeta.promptPreview) state.promptPreview = spawnMeta.promptPreview;
                }
                turn.subagentsById.set(subagentId, state);
                if (!state.spawnEmitted) {
                  state.spawnEmitted = true;
                  turn.onEvent({
                    type: "subagent_spawn",
                    subagentId: state.subagentId,
                    parentCallId: u.toolCallId,
                    ...(state.role ? { role: state.role } : {}),
                    ...(state.agentType ? { agentType: state.agentType } : {}),
                    ...(state.promptPreview ? { promptPreview: state.promptPreview } : {}),
                  });
                }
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
              turn.roundToolCallIds.add(u.toolCallId);
            }
            turn.toolStartTimes.set(u.toolCallId, Date.now());
            turn.toolNamesByCallId.set(u.toolCallId, {
              ...(u.name ? { name: u.name } : {}),
              ...(u.title ? { title: u.title } : {}),
              toolCategory,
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
                startedAt: Date.now(),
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
            break;
          }
          case "tool_call_update": {
            const prevMeta = turn.toolNamesByCallId.get(u.toolCallId);
            const effName = u.name ?? prevMeta?.name;
            const effTitle = u.title ?? prevMeta?.title;
            const resolvedCategory = resolveAcpToolCategory(effName, effTitle);
            const effCategory: ToolCategory =
              resolvedCategory !== "other" ? resolvedCategory : (prevMeta?.toolCategory ?? "other");
            if (effName || effTitle || effCategory !== "other") {
              turn.toolNamesByCallId.set(u.toolCallId, {
                ...(effName ? { name: effName } : {}),
                ...(effTitle ? { title: effTitle } : {}),
                toolCategory: effCategory,
              });
            }

            let trackedChildMeta = turn.toolSubagentMetaByCallId.get(u.toolCallId);
            if (!trackedChildMeta) {
              const parsed = parseSubagentCallId(u.toolCallId);
              if (parsed) {
                const state = turn.subagentsById.get(parsed.subagentId);
                trackedChildMeta = {
                  isSubagentTool: true,
                  subagentId: parsed.subagentId,
                  ...(state?.role ? { subagentRole: state.role } : {}),
                };
                turn.toolSubagentMetaByCallId.set(u.toolCallId, trackedChildMeta);
              }
            }
            const isSubagentTool = Boolean(trackedChildMeta?.isSubagentTool);
            if (!isSubagentTool) {
              turn.roundToolCallIds.add(u.toolCallId);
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
                  startedAt: prevTimer?.startedAt ?? Date.now(),
                });
              } else {
                turn.openClientScheduleTimers.delete(u.toolCallId);
              }
            }
            if (u.status === "completed" || u.status === "failed") {
              turn.openClientScheduleTimers.delete(u.toolCallId);
              const started = turn.toolStartTimes.get(u.toolCallId) ?? Date.now();
              const durationMs = Math.max(0, Date.now() - started);

              let resolvedSubagentId = trackedChildMeta?.subagentId;
              let resolvedSubagentRole =
                trackedChildMeta?.subagentRole ??
                (resolvedSubagentId ? turn.subagentsById.get(resolvedSubagentId)?.role : undefined);

              const spawnMeta = !isSubagentTool
                ? turn.subagentSpawnByParentCallId.get(u.toolCallId)
                : undefined;
              if (spawnMeta) {
                const outputSubagentId = extractSubagentIdFromOutput(u.rawOutput);
                const subId =
                  outputSubagentId ??
                  spawnMeta.subagentId ??
                  (!spawnMeta.isAsyncLauncher ? u.toolCallId : undefined);
                if (subId) {
                  spawnMeta.subagentId = subId;
                  resolvedSubagentId = subId;
                  const existing = turn.subagentsById.get(subId);
                  const hadRoleBefore = Boolean(existing?.role);
                  const state: TrackedSubagentState = existing ?? {
                    subagentId: subId,
                    parentCallId: u.toolCallId,
                    ...(spawnMeta.role ? { role: spawnMeta.role } : {}),
                    ...(spawnMeta.agentType ? { agentType: spawnMeta.agentType } : {}),
                    ...(spawnMeta.promptPreview ? { promptPreview: spawnMeta.promptPreview } : {}),
                    startedAt: spawnMeta.startedAt,
                    spawnEmitted: false,
                    doneEmitted: false,
                    isAsyncLauncher: spawnMeta.isAsyncLauncher,
                  };
                  if (existing) {
                    state.parentCallId = state.parentCallId ?? u.toolCallId;
                    if (spawnMeta.role) state.role = spawnMeta.role;
                    if (spawnMeta.agentType) state.agentType = spawnMeta.agentType;
                    if (spawnMeta.promptPreview) state.promptPreview = spawnMeta.promptPreview;
                  }
                  turn.subagentsById.set(subId, state);
                  resolvedSubagentRole = state.role;

                  // Emit subagent_spawn on first discovery OR when spawn output newly enriches an earlier bare child-tool spawn
                  if (!state.spawnEmitted || (!hadRoleBefore && Boolean(state.role))) {
                    state.spawnEmitted = true;
                    turn.onEvent({
                      type: "subagent_spawn",
                      subagentId: state.subagentId,
                      parentCallId: u.toolCallId,
                      ...(state.role ? { role: state.role } : {}),
                      ...(state.agentType ? { agentType: state.agentType } : {}),
                      ...(state.promptPreview ? { promptPreview: state.promptPreview } : {}),
                    });
                  }

                  // For synchronous subagent tools (e.g. Claude Agent/Task) or failed launches, finalize immediately
                  if ((!spawnMeta.isAsyncLauncher || u.status === "failed") && !state.doneEmitted) {
                    state.doneEmitted = true;
                    const summaryPreview = extractSubagentSummaryPreview(u.rawOutput);
                    turn.onEvent({
                      type: "subagent_done",
                      subagentId: state.subagentId,
                      parentCallId: u.toolCallId,
                      ...(state.role ? { role: state.role } : {}),
                      status: u.status === "failed" ? "failed" : "completed",
                      durationMs,
                      ...(summaryPreview ? { summaryPreview } : {}),
                    });
                  }
                }
              }

              const delegationOutputMeta =
                !isSubagentTool && !spawnMeta
                  ? extractDelegationMetaFromToolOutput(u.rawOutput, {
                      toolName: effName,
                      toolTitle: effTitle,
                      toolCategory: effCategory,
                      currentSessionId: turn.hubSessionId,
                    })
                  : {};
              turn.onEvent({
                type: "tool_end",
                callId: u.toolCallId,
                output:
                  typeof u.rawOutput === "string"
                    ? u.rawOutput
                    : JSON.stringify(u.rawOutput ?? {}),
                isError: u.status === "failed",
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
      })
      .onNotification(acp.methods.client.auth.statusUpdate, async (ctx) => {
        const extracted = extractAcpExtensionNotification(
          acp.methods.client.auth.statusUpdate,
          ctx.params,
          this.config.id,
        );
        if (extracted) {
          emitExtensionToTurns(extracted.sessionId, extracted.payload);
        }
      })
      .onNotification(
        "quota/status_update",
        (raw: unknown) => raw,
        async (ctx) => {
          const extracted = extractAcpExtensionNotification(
            "quota/status_update",
            ctx.params,
            this.config.id,
          );
          if (extracted) {
            emitExtensionToTurns(extracted.sessionId, extracted.payload);
          }
        },
      )
      .onNotification("*", async (ctx) => {
        const extracted = extractAcpExtensionNotification(ctx.method, ctx.params, this.config.id);
        if (extracted) {
          emitExtensionToTurns(extracted.sessionId, extracted.payload);
        }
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

      const caps = init.agentCapabilities as Record<string, unknown> | undefined;
      const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
      const promptCaps = caps?.promptCapabilities as Record<string, unknown> | undefined;
      entry.capabilities = extractHonestCapabilities(init);
      entry.supportsNativeSystemPrompt = Boolean(sessCaps?.systemPrompt);
      entry.supportsSessionResumeMethod = Boolean(sessCaps?.resume);
      entry.supportsSessionLoadMethod = Boolean(caps?.loadSession);
      entry.supportsSessionForkMethod = Boolean(sessCaps?.fork);
      entry.supportsImagePrompt = Boolean(promptCaps?.image);

      initialized = true;
      this.pool.set(poolKey, entry);
      return entry;
    } catch (err) {
      await this.evictProcess(poolKey, entry);
      throw spawnError ?? err;
    }
  }

  private recordSessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    configOptions: acp.SessionConfigOption[] | null | undefined,
  ): void {
    if (!configOptions || configOptions.length === 0) return;
    entry.sessionConfigOptions.set(sessionId, configOptions);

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
    // Map xhigh -> max/extra_high when agent uses alternate naming
    if (lower === "xhigh") {
      const xhighAlias = flatValues.find((v) =>
        /^(max|extra[_-]?high|highest|very[_-]?high)$/i.test(v.value),
      );
      if (xhighAlias) return xhighAlias.value;
    }
    return desired;
  }

  private async requestWithTimeoutAndAbort<T>(
    reqPromise: Promise<T>,
    opts: { label: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.setupRpcTimeoutMs;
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
    const nativeSystemPrompt =
      entry.supportsNativeSystemPrompt && opts.systemPrompt?.trim()
        ? {
            mode: "append" as const,
            content: [{ type: "text" as const, text: opts.systemPrompt.trim() }],
          }
        : undefined;

    const requestedHubMcpUrl = (opts.mcpServers ?? []).find(
      (srv): srv is Extract<McpServerConfig, { type: "http" }> =>
        srv.type === "http" && isNousHubMcpServerName(srv.name),
    )?.url;

    // 1. Already live in this warm ACP process -> direct reuse ONLY if Hub MCP session URL matches
    if (opts.nativeSessionRef && entry.knownSessions.has(opts.nativeSessionRef)) {
      const boundHubUrl = entry.sessionHubMcpUrls.get(opts.nativeSessionRef);
      if (!requestedHubMcpUrl || !boundHubUrl || boundHubUrl === requestedHubMcpUrl) {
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
          this.recordSessionConfigOptions(entry, opts.nativeSessionRef, resp?.configOptions);
          if (nativeSystemPrompt) {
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
          this.recordSessionConfigOptions(entry, opts.nativeSessionRef, resp?.configOptions);
          if (nativeSystemPrompt) {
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

    // 3. Create fresh ACP session
    const newReq: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers,
      ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
    };
    const created = await this.requestWithTimeoutAndAbort(
      entry.conn.agent.request(
        acp.methods.agent.session.new,
        newReq as acp.NewSessionRequest,
      ),
      { label: "session/new", signal: opts.signal },
    );
    entry.knownSessions.add(created.sessionId);
    if (requestedHubMcpUrl) {
      entry.sessionHubMcpUrls.set(created.sessionId, requestedHubMcpUrl);
    }
    this.recordSessionConfigOptions(entry, created.sessionId, created.configOptions);
    if (nativeSystemPrompt) {
      entry.systemPromptAppliedSessions.add(created.sessionId);
    }
    return { sessionId: created.sessionId, resumed: false, attachedMcpInThisProcess: true };
  }

  private async applySessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    model: string | undefined,
    effort: EffortLevel | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if ((!model && !effort) || signal?.aborted) return;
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
      const configId = effortOpt?.id ?? (allowFallbackIds ? "effort" : null);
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
