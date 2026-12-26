import { createHash, randomUUID } from "node:crypto";
import {
  AcpPermissionPolicySchema,
  AskDecisionInputSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserSsoStatusSchema,
  BrowserTakeoverOriginSchema,
  BrowserTakeoverStatusSchema,
  classifyToolCategory,
  computeTokenQuadrant,
  CowStrategySchema,
  CronScheduleModeSchema,
  DecisionAnswerInputSchema,
  DecisionStatusSchema,
  DEFAULT_MCP_TOOL_GROUPS,
  DelegationWakePolicySchema,
  LifecycleActionSchema,
  LifecycleOperationIdSchema,
  LifecycleReportStatusSchema,
  LifecycleSourceKindSchema,
  LifecycleTerminalReportStatusSchema,
  McpServerConfigSchema,
  McpToolGroupSchema,
  ProjectCreateInputSchema,
  ProjectUpdateInputSchema,
  SessionContextModeSchema,
  SessionPlanSnapshotSchema,
  ToolCategorySchema,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamPhaseSchema,
  WorkstreamUpdateInputSchema,
  WorktreeRecordStatusSchema,
  type AcpPermissionPolicy,
  type ActiveRunReport,
  type ApprovalDecision,
  type ApprovalRequest,
  type BrowserProfileMeta,
  type BrowserProfileMetaUpsert,
  type BrowserSsoStatus,
  type BrowserTakeoverOrigin,
  type BrowserTakeoverRecord,
  type BrowserTakeoverStatus,
  type CanonicalTurnEvent,
  type CowStrategy,
  type CronJob,
  type CronScheduleMode,
  type DecisionOption,
  type DecisionOptionInput,
  type DecisionRequestRecord,
  type DecisionStatus,
  type DelegationWakePolicy,
  type EffortLevel,
  type LifecycleAction,
  type LifecycleReportStatus,
  type LifecycleSourceKind,
  type LifecycleTerminalReportStatus,
  type McpServerConfig,
  type McpToolGroup,
  type NodeCapabilities,
  type ObservatoryBotUsage,
  type ObservatoryCategoryLatency,
  type ObservatoryDailyUsage,
  type ObservatoryLatencyCategory,
  type ObservatoryOverview,
  type ObservatoryRange,
  type ObservatoryRecentRun,
  type ObservatoryToolStat,
  type OutboundResponse,
  type OutboxLane,
  type PendingLifecycleReportRecord,
  type PermissionLevel,
  type Platform,
  type ProjectCreateInput,
  type ProjectRecord,
  type ProjectUpdateInput,
  type RollbackSkipReason,
  type RolloverChainGeneration,
  type RolloverChainResponse,
  type SessionContextMode,
  type SessionEdgeKind,
  type SessionPlanSnapshot,
  type SessionStatus,
  type SkillDraft,
  type SkillDraftKind,
  type SkillDraftStatus,
  type TaskTraceAnomaly,
  type TaskTraceBot,
  type TaskTraceEdge,
  type TaskTraceEdgeRound,
  type TaskTraceResponse,
  type TaskTraceSession,
  type TokenQuadrant,
  type ToolCategory,
  type WorkstreamCreateInput,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamDocUpsertInput,
  type WorkstreamPhase,
  type WorkstreamRecord,
  type WorkstreamSearchHit,
  type WorkstreamSearchMatchSource,
  type WorkstreamStatus,
  type WorkstreamUpdateInput,
  type WorktreeRecord,
  type WorktreeRecordStatus,
} from "@nous/protocol";
import {
  buildCoreHandoffPrompt,
  buildDeterministicContinuityBrief,
  clipContinuityBriefText,
  redactContinuitySecrets,
  resolveContinuityBrief,
  resolveContinuityBriefMaxChars,
  resolveDefaultContextWindowTokens,
  stripPriorBriefMarkers,
  type ContinuityBriefContext,
  type ContinuityBriefGenerator,
  type HandoffTurnSummary,
} from "./continuity.js";
import { validateCronExpression, validateCronTimezone } from "./cron.js";
import type { CoreDatabase } from "./database.js";
import { CoreEventBus, type DurableEventBroadcast } from "./event-bus.js";

/**
 * Default reconnect revival window for dead-lettered control-lane effects (`policy.approval_resolve`,
 * `node.cancel`): strictly covers NodeAgent's 310_000ms approval wait timeout.
 */
export const DEFAULT_CONTROL_REVIVAL_WINDOW_MS = 315_000;

const PERMISSION_RANK: Record<PermissionLevel, number> = { L0: 0, L1: 1, L2: 2 };

export function narrowPermissionLevel(
  requested: PermissionLevel | undefined,
  policyCeiling: PermissionLevel,
): PermissionLevel {
  if (!requested) return policyCeiling;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[policyCeiling] ? requested : policyCeiling;
}

/**
 * Strips protocol/bridge wrappers, `<card ...>` tags, HTML comments (`<!-- ... -->`), routing tags
 * (`[TIER:*]`, `[turn:...]`, `[CHILD_REPORT ...]`), execution notes, and markdown syntax to produce
 * a clean human-readable preview.
 * Strictly platform-agnostic (zero IM-channel or OS conditionals).
 */
export function cleanSessionPreviewText(raw: string): string {
  if (!raw) return "";
  let s = raw.replace(/\r\n/g, "\n");
  // Strip fenced inline visual blocks (closed and unclosed trailing) BEFORE generic cleanup
  s = s.replace(/```\s*(?:nous-visual|html-visual)[^\n]*\n[\s\S]*?```/gi, "[可视化卡片]");
  s = s.replace(/```\s*(?:nous-visual|html-visual)[\s\S]*$/gi, "[可视化卡片]");
  // Remove HTML comment payloads (e.g. <!-- OUTBOUND_DRAFT {...} -->)
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Remove machine card wrapper tags (`<card title="...">` / `</card>`)
  s = s.replace(/<\/?card\b[^>]*>/gi, " ");
  // Remove trailing or inline execution instruction parenthetical blocks
  s = s.replace(/[（(]\s*执行说明\s*[:：][\s\S]*?[）)]/g, " ");
  s = s.replace(/[（(]\s*执行说明\s*[:：][\s\S]*$/g, " ");
  s = s.replace(/\(\s*Execution\s+(?:note|instructions?)\s*[:：][\s\S]*?\)/gi, " ");
  s = s.replace(/(?:^|\n)\s*执行说明\s*[:：][\s\S]*$/g, "");
  // Strip repeated leading routing / tier / turn / child-report / bridge header tags
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*\[TIER:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[turn:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[CHILD_REPORT[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[SCHEDULED_WAKEUP[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[DECISION_ANSWERED[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[From\s+[^\]]+\]\s*[:：]?\s*/i, "");
  }
  // Also strip inline machine markers (`[TIER:*]`, `[turn:*]`) that appeared mid-prefix after tags
  s = s.replace(/\[(?:TIER|turn):[^\]]*\]/gi, " ");
  // Strip markdown code fences, links, inline emphasis, and leading heading/list punctuation
  s = s.replace(/```[a-zA-Z0-9_-]*\n?/g, " ");
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  s = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      if (/^\[OPTIONS\s*[:：][^\]\n]*\]$/i.test(l)) {
        return "";
      }
      let lp = "";
      while (lp !== l) {
        lp = l;
        l = l.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
        l = l.replace(/^\s*(?:[#>*+-]+|\d+\.)\s+/, "");
      }
      return l.trim();
    })
    .filter((line) => line.length > 0)
    .join("\n");
  // Word-boundary-safe inline markdown cleanup: strip backticks and paired emphasis markers
  // while strictly preserving intra-word underscores (e.g. feature_build_1a2b3c) and path tildes (~/.local/bin/nous).
  s = s.replace(/`+/g, "");
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  s = s.replace(/\*(?!\s)([^*\n]+?)(?<!\s)\*/g, "$1");
  s = s.replace(/~~([^~\n]+)~~/g, "$1");
  s = s.replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1");
  s = s.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  return s.replace(/[ \t]+/g, " ").trim();
}

/**
 * Sanitizes a raw prompt or title candidate by stripping machine wrappers (`<card title="...">`,
 * `[TIER:*]`, `[turn:...]`, `【来自...】` bridge headers, HTML comments, markdown syntax) into a
 * single readable line. Falls back to `<card title="...">` attribute when card inner body is empty.
 */
export function sanitizeSessionTitle(raw: string, maxChars?: number): string {
  if (!raw) return "";
  const cardTitleMatch = /<card\b[^>]*\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(raw);
  const fallbackCardTitle = (cardTitleMatch?.[1] ?? cardTitleMatch?.[2] ?? "").trim();

  const cleaned = cleanSessionPreviewText(raw);
  const firstLine = cleaned
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  let compact = firstLine ? firstLine.replace(/\s+/g, " ").trim() : "";

  if (!compact && fallbackCardTitle) {
    compact = cleanSessionPreviewText(fallbackCardTitle).replace(/\s+/g, " ").trim();
  }
  if (!compact) return "";
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && compact.length > maxChars) {
    return `${compact.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return compact;
}

export function deriveAutoSessionTitle(prompt: string, maxChars = 36): string | null {
  if (/^\s*\[CHILD_REPORT\b/i.test(prompt)) {
    return null;
  }
  const compact = sanitizeSessionTitle(prompt, maxChars);
  return compact || null;
}

/**
 * Collapses noisy raw shell commands, raw file paths, and multi-line scripts into canonical,
 * single-line Observatory tool categories (max 48 chars) while preserving clean tool identifiers.
 */
export function normalizeObservatoryToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "Tool";

  const hasNewline = /[\r\n]/.test(trimmed);
  const singleLine = trimmed.replace(/\s+/g, " ").trim();

  // MCP tool naming patterns: mcp__server__tool, mcp:server:tool, or nous_*
  const mcpDouble = /^mcp__([^_]+)__(.+)$/i.exec(singleLine);
  if (mcpDouble?.[2]) {
    const label = `MCP: ${mcpDouble[2].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  const mcpColon = /^mcp:([^:]+):(.+)$/i.exec(singleLine);
  if (mcpColon?.[2]) {
    const label = `MCP: ${mcpColon[2].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  if (/^nous_[a-z0-9_]+$/i.test(singleLine)) {
    const label = `MCP: ${singleLine}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  const mcpSlash = /^(?:nous-hub|mcp)[/:](.+)$/i.exec(singleLine);
  if (mcpSlash?.[1]) {
    const label = `MCP: ${mcpSlash[1].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }

  // Raw multi-line scripts or shell invocations
  if (
    hasNewline ||
    /^(?:bash|sh|zsh|shell|execute|exec|terminal|run_command|run_shell_command|command)$/i.test(singleLine) ||
    /^(?:terminal|shell|run|exec|execute|command)\s*[:：]\s*\S+/i.test(singleLine) ||
    /^(?:\/bin\/(?:ba|z)?sh|sh|bash|zsh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?|terminal|shell|run|exec|execute)\s+/i.test(
      singleLine,
    ) ||
    /^(?:cd|git|pnpm|npm|yarn|npx|ls|cat|rg|grep|find|curl|wget|python3?|node|cargo|mkdir|rm|cp|mv|echo|export|set|chmod|chown|tar|ssh|scp|docker|kubectl|sed|awk|head|tail|wc|env)\s+/i.test(
      singleLine,
    ) ||
    /(?:&&|\|\||\$\(|<<|;\s*\w|\|\s*\w)/.test(singleLine)
  ) {
    return "Shell";
  }

  if (
    /^(?:read_file|read|view_file|readfile|file_read|view_file_outline|view_code_item)$/i.test(singleLine) ||
    /^(?:read|view|open|inspect)(?:\s*[:：]|\s+)\S+/i.test(singleLine)
  ) {
    return "Read File";
  }

  if (
    /^(?:edit_file|write_file|write|edit|replace_file_content|multi_replace_file_content|apply_patch|patch|writefile|editfile|write_to_file|create_file|delete_file)$/i.test(
      singleLine,
    ) ||
    /^(?:edit|write|update|create|modify|patch|delete|remove)(?:\s*[:：]|\s+)\S+/i.test(singleLine)
  ) {
    return "Edit File";
  }

  // Generic `File <path>` / `File: <path>` or raw filesystem paths (POSIX / relative / Windows)
  if (
    /^(?:file|fs|filesystem)$/i.test(singleLine) ||
    /^file(?:\s*[:：]|\s+)\S+/i.test(singleLine) ||
    /^(?:\/|\.{1,2}\/|[a-zA-Z]:\\)\S+/.test(singleLine) ||
    /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?$/.test(singleLine)
  ) {
    return "File";
  }

  if (
    /^(?:grep_search|grep|find_by_name|glob|list_dir|search_files|ripgrep|find_files|search)$/i.test(singleLine) ||
    /^(?:grep|glob|find|search|ripgrep|list_dir|list)(?:\s*[:：]|\s+)\S+/i.test(singleLine)
  ) {
    return "Search";
  }

  if (singleLine.length <= 48) return singleLine;
  return `${singleLine.slice(0, 47).trimEnd()}…`;
}

export function classifyObservatoryToolCategory(normalizedName: string): string {
  if (normalizedName === "Shell") return "Shell";
  if (normalizedName === "File" || normalizedName === "Read File" || normalizedName === "Edit File") {
    return "File";
  }
  if (normalizedName === "Search") return "Search";
  if (normalizedName.startsWith("MCP:")) return "MCP";
  return "Other";
}

export interface ListSessionEventsOptions {
  limit?: number;
  afterSeq?: number;
  beforeSeq?: number;
  tail?: number;
  includeSuperseded?: boolean;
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
  turnIndex?: number;
  stepIndex?: number;
  updatedAt?: number;
}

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

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.trunc(value);
  }
  return fallback;
}

/**
 * Resolves context-window-aware step-count rollover thresholds so long-context models
 * (>= 500k tokens, e.g. 1M Gemini windows) are not prematurely rolled over while their
 * single-step context occupancy is still low and prompt cache hit rate is high.
 */
export function resolveRolloverStepThresholds(
  effectiveWindowTokens: number,
  overrides?: RolloverStepLimits,
): { softWarnSteps: number; hardRolloverSteps: number } {
  const longWindowThreshold = resolvePositiveInt(
    overrides?.longContextWindowThresholdTokens,
    LONG_CONTEXT_WINDOW_THRESHOLD_TOKENS,
  );
  if (effectiveWindowTokens >= longWindowThreshold) {
    const hardRolloverSteps = resolvePositiveInt(
      overrides?.longContextHardRolloverSteps,
      DEFAULT_LONG_CONTEXT_ROLLOVER_HARD_STEPS,
    );
    const softWarnSteps = Math.min(
      hardRolloverSteps,
      resolvePositiveInt(
        overrides?.longContextSoftWarnSteps,
        DEFAULT_LONG_CONTEXT_ROLLOVER_SOFT_WARN_STEPS,
      ),
    );
    return { softWarnSteps, hardRolloverSteps };
  }
  const hardRolloverSteps = resolvePositiveInt(
    overrides?.standardHardRolloverSteps,
    DEFAULT_STANDARD_ROLLOVER_HARD_STEPS,
  );
  const softWarnSteps = Math.min(
    hardRolloverSteps,
    resolvePositiveInt(
      overrides?.standardSoftWarnSteps,
      DEFAULT_STANDARD_ROLLOVER_SOFT_WARN_STEPS,
    ),
  );
  return { softWarnSteps, hardRolloverSteps };
}

export interface CoreOrchestratorOptions {
  generateContinuityBrief?: ContinuityBriefGenerator;
  continuityBriefTimeoutMs?: number;
  continuityBriefMaxChars?: number;
  rolloverStepLimits?: RolloverStepLimits;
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
  allowNewRootOnBudgetExceeded?: boolean;
  precomputedContinuityBrief?: string;
  parentJobId?: string;
  cronJobId?: string;
  artifacts?: unknown[];
  permissionLevel?: PermissionLevel;
  acpPermissionPolicy?: AcpPermissionPolicy;
  mcpServers?: McpServerConfig[];
  useSandbox?: boolean;
  eventKind?: "user_msg" | "child_report";
  eventMeta?: Record<string, unknown>;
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
}

export interface NodeTelemetryUpdate {
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  agentVersion?: string | null;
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

export interface PendingApprovalSummary {
  approvalId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  sessionTitle: string | null;
  toolName: string;
  summary: string;
  commandPreview?: string;
  matchedRule?: string;
  matchedSnippet?: string;
  level: string;
  source?: string;
  rawInput?: unknown;
  createdAt: number;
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
  lastHeartbeat: number;
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  agentVersion?: string | null;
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
  acpPermissionPolicy?: AcpPermissionPolicy;
  maxDelegationDepth: number;
  tokenBudgetPerRoot: number;
  homeDir: string;
  enabledSkills: string[];
  skillPacks: string[];
  mcpServers: McpServerConfig[];
  toolGroups?: McpToolGroup[];
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  botId: string;
  nodeId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  edgeKind: SessionEdgeKind;
  logicalLaneId: string;
  delegationDepth: number;
  entityKey: string | null;
  title: string | null;
  source: string | null;
  projectId: string | null;
  workstreamId: string | null;
  stageTag: string | null;
  contextMode: SessionContextMode;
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
  turnCount: number;
  stepCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  continuityBrief: string | null;
  rolledOverTo: string | null;
  latestPlan: SessionPlanSnapshot | null;
  effectiveToolGroups: McpToolGroup[] | null;
  archived: boolean;
  pinned: boolean;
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

export interface ReconcileSummary {
  nodeId: string;
  reattachedRunIds: string[];
  retiredRunIds: string[];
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
  turnIndex?: number;
  expiresInMs?: number;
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

export class IdempotencyConflictError extends Error {
  constructor(callerId: string, requestId: string) {
    super(`Idempotency conflict for (${callerId}, ${requestId}): payload hash mismatch`);
    this.name = "IdempotencyConflictError";
  }
}

export class GuardrailError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "GuardrailError";
  }
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function escapeSqlLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function sanitizeSearchQuery(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
}

function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = Math.ceil(p * sortedAsc.length) - 1;
  return sortedAsc[Math.max(0, Math.min(sortedAsc.length - 1, idx))]!;
}

/**
 * Hub Orchestrator + EventSink:
 * - Single SQLite WAL transaction commits events, projections, command receipts, and outbox effects.
 * - Enforces generation fencing, idempotency, delegation/cycle/budget guardrails, and reconnect reconciliation.
 */
export class CoreOrchestrator {
  private readonly liveStepUsageBySession = new Map<
    string,
    LiveStepUsage & { peakContextTokens: number; updatedAt: number }
  >();
  private readonly jobsAutoDismissedListeners = new Set<
    (info: JobsAutoDismissedNotification) => void
  >();

  constructor(
    private readonly coreDb: CoreDatabase,
    public readonly eventBus: CoreEventBus = new CoreEventBus(),
    private readonly options: CoreOrchestratorOptions = {},
  ) {
    this.backfillAutoSessionTitles();
  }

  public onJobsAutoDismissed(
    listener: (info: JobsAutoDismissedNotification) => void,
  ): () => void {
    this.jobsAutoDismissedListeners.add(listener);
    return () => {
      this.jobsAutoDismissedListeners.delete(listener);
    };
  }

  private emitJobsAutoDismissed(info: JobsAutoDismissedNotification): void {
    if (info.dismissedCount <= 0) return;
    for (const listener of this.jobsAutoDismissedListeners) {
      try {
        listener(info);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  // ---------- Nodes & Reconnect Reconciliation ----------

  public upsertNode(params: {
    id: string;
    name: string;
    platform: Platform;
    arch: "x64" | "arm64";
    publicKey: string;
    capabilities: NodeCapabilities;
    allowedRoots?: string[];
    status?: "online" | "offline" | "draining";
    cpuLoadPct?: number | null;
    memoryUsedMb?: number | null;
    agentVersion?: string | null;
  }): NodeRecord {
    const now = Date.now();
    const status = params.status ?? "online";
    const allowedRoots = params.allowedRoots ?? [];
    const cpuLoadPct =
      typeof params.cpuLoadPct === "number" && Number.isFinite(params.cpuLoadPct)
        ? Math.max(0, Math.min(100, params.cpuLoadPct))
        : null;
    const memoryUsedMb =
      typeof params.memoryUsedMb === "number" && Number.isFinite(params.memoryUsedMb)
        ? Math.max(0, params.memoryUsedMb)
        : null;
    const agentVersion =
      typeof params.agentVersion === "string" && params.agentVersion.trim().length > 0
        ? params.agentVersion.trim().slice(0, 64)
        : null;
    this.coreDb.db
      .prepare(
        `INSERT INTO nodes (
           id, name, platform, arch, public_key, status, capabilities, allowed_roots,
           last_heartbeat, cpu_load_pct, memory_used_mb, agent_version, offline_dismissed_at, meta_json
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}')
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           platform = excluded.platform,
           arch = excluded.arch,
           public_key = excluded.public_key,
           status = excluded.status,
           capabilities = excluded.capabilities,
           allowed_roots = excluded.allowed_roots,
           last_heartbeat = excluded.last_heartbeat,
           cpu_load_pct = COALESCE(excluded.cpu_load_pct, nodes.cpu_load_pct),
           memory_used_mb = COALESCE(excluded.memory_used_mb, nodes.memory_used_mb),
           agent_version = COALESCE(excluded.agent_version, nodes.agent_version),
           offline_dismissed_at = CASE WHEN excluded.status = 'online' THEN NULL ELSE nodes.offline_dismissed_at END`,
      )
      .run(
        params.id,
        params.name,
        params.platform,
        params.arch,
        params.publicKey,
        status,
        JSON.stringify(params.capabilities),
        JSON.stringify(allowedRoots),
        now,
        cpuLoadPct,
        memoryUsedMb,
        agentVersion,
      );
    return this.getNode(params.id)!;
  }

  public getNode(nodeId: string): NodeRecord | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, name, platform, arch, public_key, status, capabilities, allowed_roots,
                last_heartbeat, cpu_load_pct, memory_used_mb, agent_version, offline_dismissed_at
         FROM nodes WHERE id = ?`,
      )
      .get(nodeId) as
      | {
          id: string;
          name: string;
          platform: Platform;
          arch: "x64" | "arm64";
          public_key: string;
          status: "online" | "offline" | "draining";
          capabilities: string;
          allowed_roots: string;
          last_heartbeat: number;
          cpu_load_pct: number | null;
          memory_used_mb: number | null;
          agent_version: string | null;
          offline_dismissed_at: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      arch: row.arch,
      publicKey: row.public_key,
      status: row.status,
      capabilities: JSON.parse(row.capabilities) as NodeCapabilities,
      allowedRoots: JSON.parse(row.allowed_roots) as string[],
      lastHeartbeat: row.last_heartbeat,
      cpuLoadPct: row.cpu_load_pct !== null && row.cpu_load_pct !== undefined ? Number(row.cpu_load_pct) : null,
      memoryUsedMb:
        row.memory_used_mb !== null && row.memory_used_mb !== undefined ? Number(row.memory_used_mb) : null,
      agentVersion: row.agent_version ?? null,
      offlineDismissedAt:
        row.offline_dismissed_at !== null && row.offline_dismissed_at !== undefined
          ? Number(row.offline_dismissed_at)
          : null,
    };
  }

  public listNodes(): NodeRecord[] {
    const rows = this.coreDb.db.prepare("SELECT id FROM nodes ORDER BY id").all() as Array<{ id: string }>;
    return rows.map((r) => this.getNode(r.id)!);
  }

  /**
   * Lists non-online nodes that have NOT been dismissed from the Needs You inbox.
   * Once a dismissed node reconnects online (`status = 'online'`), its dismissal clears automatically
   * so any future offline transition will surface again.
   */
  public listOfflineNodesForInbox(): NodeRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT id FROM nodes WHERE status != 'online' AND offline_dismissed_at IS NULL ORDER BY id")
      .all() as Array<{ id: string }>;
    return rows.map((r) => this.getNode(r.id)!);
  }

  /**
   * Dismisses an offline/draining node from the Needs You inbox until it transitions back online
   * and later goes offline again.
   */
  public dismissOfflineNode(nodeId: string, now = Date.now()): { nodeId: string; dismissedAt: number } {
    const existing = this.getNode(nodeId);
    if (!existing) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: "${nodeId}"`);
    }
    if (existing.status === "online") {
      throw new GuardrailError(
        "NODE_ONLINE",
        `Cannot dismiss online node "${nodeId}"; only offline nodes can be dismissed`,
      );
    }
    this.coreDb.db
      .prepare("UPDATE nodes SET offline_dismissed_at = ? WHERE id = ?")
      .run(now, nodeId);
    return { nodeId: existing.id, dismissedAt: now };
  }

  public markNodeOffline(nodeId: string): void {
    this.coreDb.db
      .prepare("UPDATE nodes SET status = 'offline' WHERE id = ?")
      .run(nodeId);
  }

  public touchNodeHeartbeat(
    nodeId: string,
    nowOrTelemetry: number | (NodeTelemetryUpdate & { now?: number }) = Date.now(),
    telemetryArg?: NodeTelemetryUpdate,
  ): void {
    const now =
      typeof nowOrTelemetry === "number"
        ? nowOrTelemetry
        : (nowOrTelemetry?.now ?? Date.now());
    const telemetry: NodeTelemetryUpdate | undefined =
      typeof nowOrTelemetry === "number" ? telemetryArg : nowOrTelemetry;

    const cpuLoadPct =
      typeof telemetry?.cpuLoadPct === "number" && Number.isFinite(telemetry.cpuLoadPct)
        ? Math.max(0, Math.min(100, telemetry.cpuLoadPct))
        : null;
    const memoryUsedMb =
      typeof telemetry?.memoryUsedMb === "number" && Number.isFinite(telemetry.memoryUsedMb)
        ? Math.max(0, telemetry.memoryUsedMb)
        : null;
    const agentVersion =
      typeof telemetry?.agentVersion === "string" && telemetry.agentVersion.trim().length > 0
        ? telemetry.agentVersion.trim().slice(0, 64)
        : null;

    this.coreDb.db
      .prepare(
        `UPDATE nodes SET
           status = 'online',
           last_heartbeat = ?,
           cpu_load_pct = COALESCE(?, cpu_load_pct),
           memory_used_mb = COALESCE(?, memory_used_mb),
           agent_version = COALESCE(?, agent_version),
           offline_dismissed_at = NULL
         WHERE id = ?`,
      )
      .run(now, cpuLoadPct, memoryUsedMb, agentVersion, nodeId);
  }

  public recordNodeHeartbeat(
    nodeId: string,
    telemetry?: NodeTelemetryUpdate & { now?: number },
  ): void {
    this.touchNodeHeartbeat(nodeId, telemetry?.now ?? Date.now(), telemetry);
  }

  /**
   * Deletes an obsolete offline node record.
   * Rejects online nodes with `GuardrailError("NODE_ONLINE", ...)`.
   * Rejects nodes still referenced by bots, projects, or sessions with `GuardrailError("NODE_IN_USE", ...)`
   * unless `force: true` is passed to cascade-remove referencing projects/sessions (bots must still be reassigned first).
   */
  public deleteNode(
    nodeId: string,
    opts?: { force?: boolean },
  ): {
    deleted: boolean;
    deletedSessionIds: string[];
    deletedProjectIds: string[];
    affectedBatchParents: AffectedBatchParent[];
  } {
    const existing = this.getNode(nodeId);
    if (!existing) {
      return { deleted: false, deletedSessionIds: [], deletedProjectIds: [], affectedBatchParents: [] };
    }
    if (existing.status === "online") {
      throw new GuardrailError(
        "NODE_ONLINE",
        `Cannot delete online node "${nodeId}"; disconnect or mark it offline first`,
      );
    }

    const deletedSessionIds: string[] = [];
    const deletedProjectIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];

    this.coreDb.transaction(() => {
      const botCount = Number(
        (
          this.coreDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM bots WHERE default_node_id = ?")
            .get(nodeId) as { cnt: number }
        ).cnt ?? 0,
      );
      const projectRows = this.coreDb.db
        .prepare("SELECT id FROM projects WHERE node_id = ?")
        .all(nodeId) as Array<{ id: string }>;
      const sessionRows = this.coreDb.db
        .prepare("SELECT id FROM sessions WHERE node_id = ?")
        .all(nodeId) as Array<{ id: string }>;

      if (botCount > 0) {
        throw new GuardrailError(
          "NODE_IN_USE",
          `Cannot delete node "${nodeId}": ${botCount} bot(s) still use it as default_node_id`,
        );
      }

      if (!opts?.force && (projectRows.length > 0 || sessionRows.length > 0)) {
        const parts: string[] = [];
        if (projectRows.length > 0) parts.push(`${projectRows.length} project(s)`);
        if (sessionRows.length > 0) parts.push(`${sessionRows.length} session(s)`);
        throw new GuardrailError(
          "NODE_IN_USE",
          `Cannot delete node "${nodeId}": still referenced by ${parts.join(" and ")}`,
        );
      }

      if (sessionRows.length > 0) {
        const toDelete = this.collectDescendantSessionIds(sessionRows.map((r) => r.id));
        const deletedSet = new Set(toDelete);
        const botNameBySessionId = new Map<string, string>();
        for (const sid of toDelete) {
          const s = this.getSession(sid);
          const b = s ? this.getBot(s.botId) : null;
          botNameBySessionId.set(sid, b?.name ?? s?.botId ?? "child-bot");
        }
        this.deleteSessionIdsInTx(toDelete);
        deletedSessionIds.push(...toDelete);
        for (const sid of toDelete) {
          rawAffectedParents.push(
            ...this.advanceOpenBatchesForDisruptedChildInTx(sid, "deleted (node removed)", {
              excludeParentIds: deletedSet,
              botNameHint: botNameBySessionId.get(sid),
            }),
          );
        }
      }

      if (projectRows.length > 0) {
        for (const pr of projectRows) {
          deletedProjectIds.push(pr.id);
        }
        this.coreDb.db.prepare("DELETE FROM projects WHERE node_id = ?").run(nodeId);
      }

      const now = Date.now();
      this.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'superseded',
               resolved_by = COALESCE(resolved_by, 'system:node_deleted'),
               resolution_note = COALESCE(resolution_note, 'Node deleted'),
               updated_at = ?
           WHERE node_id = ? AND status IN ('waiting_human', 'in_progress')`,
        )
        .run(now, nodeId);
      this.coreDb.db.prepare("DELETE FROM browser_profiles_meta WHERE node_id = ?").run(nodeId);
      this.coreDb.db.prepare("DELETE FROM worktrees WHERE node_id = ?").run(nodeId);
      this.coreDb.db.prepare("DELETE FROM nodes WHERE id = ?").run(nodeId);
    });

    return {
      deleted: true,
      deletedSessionIds,
      deletedProjectIds,
      affectedBatchParents: this.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  /**
   * Marks any node row whose `status = 'online'` and `last_heartbeat < now - timeoutMs` as `offline`
   * (skipping nodes actively confirmed live via `isActiveLive`).
   */
  public expireStaleOnlineNodes(
    timeoutMs: number,
    now = Date.now(),
    isActiveLive?: (nodeId: string) => boolean,
  ): string[] {
    const cutoff = now - timeoutMs;
    const staleRows = this.coreDb.db
      .prepare("SELECT id FROM nodes WHERE status = 'online' AND last_heartbeat < ?")
      .all(cutoff) as Array<{ id: string }>;
    const expired: string[] = [];
    for (const row of staleRows) {
      if (isActiveLive?.(row.id)) continue;
      this.markNodeOffline(row.id);
      expired.push(row.id);
    }
    return expired;
  }

  /**
   * "Act only on proof" reconnect reconciliation:
   * - Runs still reported alive by the reconnecting node are kept attached (NEVER re-dispatched!).
   * - Runs previously `inflight`/`running` on this node that are ABSENT from `activeRuns` are
   *   retired (outbox -> 'retired', job/session -> 'interrupted_unknown'), NEVER blindly replayed,
   *   and advance any parent delegation batches awaiting those disrupted child sessions.
   * - Active runs reported by the node whose Hub job/session is already cancelled, closed, unknown,
   *   or behind `session.generation` are returned in `staleRunsToCancel` so Hub can cancel them.
   */
  public reconcileNodeRuns(nodeId: string, activeRuns: ActiveRunReport[]): ReconcileSummary {
    const activeMap = new Map(activeRuns.map((r) => [r.runId, r]));
    const reattachedRunIds: string[] = [];
    const retiredRunIds: string[] = [];
    const staleRunsToCancel: StaleRunToCancel[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    const published: DurableEventBroadcast[] = [];
    const now = Date.now();

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare("UPDATE nodes SET status = 'online', last_heartbeat = ? WHERE id = ?")
        .run(now, nodeId);

      const inflightJobs = this.coreDb.db
        .prepare(
          `SELECT id, run_id, session_id, generation, state
           FROM jobs
           WHERE node_id = ? AND state IN ('running', 'waiting_approval', 'stalled')`,
        )
        .all(nodeId) as Array<{
        id: string;
        run_id: string;
        session_id: string;
        generation: number;
        state: string;
      }>;

      for (const job of inflightJobs) {
        const live = activeMap.get(job.run_id);
        const sess = this.getSession(job.session_id);
        if (
          live &&
          live.sessionId === job.session_id &&
          live.generation === job.generation &&
          sess &&
          sess.status !== "closed" &&
          sess.generation === job.generation
        ) {
          reattachedRunIds.push(job.run_id);
          if (job.state === "stalled") {
            this.coreDb.db
              .prepare("UPDATE jobs SET state = 'running', last_activity_at = ? WHERE id = ?")
              .run(now, job.id);
          } else {
            this.coreDb.db
              .prepare("UPDATE jobs SET last_activity_at = ? WHERE id = ?")
              .run(now, job.id);
          }
        } else {
          retiredRunIds.push(job.run_id);
          this.coreDb.db
            .prepare("UPDATE jobs SET state = 'interrupted_unknown', error_text = ?, finished_at = ? WHERE id = ?")
            .run("Node reconnected without active run; retired without blind replay", now, job.id);
          this.coreDb.db
            .prepare(
              `UPDATE outbox_effects SET status = 'retired', last_error = ?, updated_at = ?
               WHERE run_id = ? AND effect_type = 'node.run_turn' AND status IN ('pending', 'inflight')`,
            )
            .run("Retired on node reconnect reconciliation", now, job.run_id);
          this.coreDb.db
            .prepare(
              `UPDATE sessions SET status = 'interrupted_unknown', updated_at = ?
               WHERE id = ? AND generation = ? AND status IN ('running', 'awaiting_approval')`,
            )
            .run(now, job.session_id, job.generation);
          this.liveStepUsageBySession.delete(job.session_id);

          const refreshedSess = this.getSession(job.session_id);
          if (refreshedSess) {
            published.push(
              this.appendEventInTx(
                job.session_id,
                refreshedSess.turnCount,
                job.generation,
                "job_state",
                { runId: job.run_id, state: "interrupted_unknown", reason: "node_reconcile_missing" },
                now,
              ),
            );
          }
          rawAffectedParents.push(
            ...this.advanceOpenBatchesForDisruptedChildInTx(
              job.session_id,
              "interrupted_unknown (node reconnected without active run)",
            ),
          );
        }
      }

      // Inspect every active run reported by the node and flag cancelled/closed/unknown/stale runs for cancellation
      const reattachedSet = new Set(reattachedRunIds);
      for (const live of activeRuns) {
        if (reattachedSet.has(live.runId)) continue;
        const sess = this.getSession(live.sessionId);
        const job = this.coreDb.db
          .prepare("SELECT id, session_id, generation, state FROM jobs WHERE run_id = ?")
          .get(live.runId) as
          | { id: string; session_id: string; generation: number; state: string }
          | undefined;

        const isUnknownSession = !sess;
        const isClosedSession = sess?.status === "closed";
        const isStaleSessionGen = Boolean(sess && live.generation < sess.generation);
        const isUnknownOrMismatchedJob = !job || job.session_id !== live.sessionId;
        const isTerminalJob = Boolean(
          job &&
            (job.state === "cancelled" ||
              job.state === "failed" ||
              job.state === "succeeded" ||
              job.state === "stalled" ||
              job.state === "interrupted_unknown"),
        );
        const isStaleJobGen = Boolean(job && live.generation < job.generation);

        if (
          isUnknownSession ||
          isClosedSession ||
          isStaleSessionGen ||
          isUnknownOrMismatchedJob ||
          isTerminalJob ||
          isStaleJobGen
        ) {
          staleRunsToCancel.push({
            sessionId: live.sessionId,
            runId: live.runId,
            generation: Math.max(sess?.generation ?? 0, job?.generation ?? 0, live.generation + 1),
          });
        }
      }
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }

    const affectedBatchParents = this.mergeAffectedBatchParents(rawAffectedParents);
    return { nodeId, reattachedRunIds, retiredRunIds, staleRunsToCancel, affectedBatchParents };
  }

  // ---------- Bots ----------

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
    acpPermissionPolicy?: AcpPermissionPolicy;
    maxDelegationDepth?: number;
    tokenBudgetPerRoot?: number;
    homeDir: string;
    enabledSkills?: string[];
    skillPacks?: string[];
    mcpServers?: McpServerConfig[];
    toolGroups?: McpToolGroup[] | null;
  }): BotRecord {
    const id = params.id ?? `bot_${randomUUID().slice(0, 8)}`;
    let slug: string;
    if (params.slug !== undefined) {
      const candidate = params.slug.trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(candidate)) {
        throw new GuardrailError(
          "INVALID_BOT_SLUG",
          `Invalid bot slug "${params.slug}": must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        );
      }
      slug = candidate;
    } else {
      const asciiSlug = params.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
      slug =
        asciiSlug.length >= 2
          ? asciiSlug
          : `bot_${createHash("sha256").update(params.name.trim() || id, "utf-8").digest("hex").slice(0, 8)}`;
    }
    const validatedAcpPolicy =
      params.acpPermissionPolicy !== undefined
        ? AcpPermissionPolicySchema.parse(params.acpPermissionPolicy)
        : undefined;
    const validatedMcpServers = (params.mcpServers ?? []).map((srv) =>
      McpServerConfigSchema.parse(srv),
    );
    let validatedToolGroups: McpToolGroup[] | undefined;
    if (Array.isArray(params.toolGroups) && params.toolGroups.length > 0) {
      const unique = new Set<McpToolGroup>();
      for (const grp of params.toolGroups) {
        const parsedGrp = McpToolGroupSchema.safeParse(grp);
        if (!parsedGrp.success) {
          throw new GuardrailError("INVALID_TOOL_GROUPS", `Invalid MCP tool group: ${String(grp)}`);
        }
        unique.add(parsedGrp.data);
      }
      validatedToolGroups = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    const normalizedDescription =
      typeof params.description === "string" && params.description.trim().length > 0
        ? params.description.trim()
        : undefined;
    const normalizedDefaultProjectId =
      typeof params.defaultProjectId === "string" && params.defaultProjectId.trim().length > 0
        ? params.defaultProjectId.trim()
        : null;
    if (
      params.tokenBudgetPerRoot !== undefined &&
      (typeof params.tokenBudgetPerRoot !== "number" ||
        !Number.isFinite(params.tokenBudgetPerRoot) ||
        params.tokenBudgetPerRoot < 0)
    ) {
      throw new GuardrailError(
        "INVALID_TOKEN_BUDGET",
        `Invalid tokenBudgetPerRoot: ${String(params.tokenBudgetPerRoot)} (must be >= 0; 0 = unlimited)`,
      );
    }
    const tokenBudgetPerRoot =
      params.tokenBudgetPerRoot !== undefined ? Math.trunc(params.tokenBudgetPerRoot) : 10_000_000;
    const now = Date.now();
    const configJson = JSON.stringify({
      slug,
      skillPacks: params.skillPacks ?? [],
      ...(validatedAcpPolicy ? { acpPermissionPolicy: validatedAcpPolicy } : {}),
      ...(validatedMcpServers.length > 0 ? { mcpServers: validatedMcpServers } : {}),
      ...(validatedToolGroups && validatedToolGroups.length > 0 ? { toolGroups: validatedToolGroups } : {}),
      ...(normalizedDescription ? { description: normalizedDescription } : {}),
      ...(normalizedDefaultProjectId ? { defaultProjectId: normalizedDefaultProjectId } : {}),
    });
    this.coreDb.db
      .prepare(
        `INSERT INTO bots (
          id, name, default_node_id, default_provider, default_model, default_effort,
          permission_policy, max_delegation_depth, token_budget_per_root, home_dir,
          enabled_skills, config_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.name,
        params.defaultNodeId,
        params.defaultProvider,
        params.defaultModel,
        params.defaultEffort ?? "medium",
        params.permissionPolicy ?? "L1",
        params.maxDelegationDepth ?? 3,
        tokenBudgetPerRoot,
        params.homeDir,
        JSON.stringify(params.enabledSkills ?? []),
        configJson,
        now,
      );
    return this.getBot(id)!;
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
      acpPermissionPolicy?: AcpPermissionPolicy | null;
      maxDelegationDepth?: number;
      tokenBudgetPerRoot?: number;
      homeDir?: string;
      enabledSkills?: string[];
      skillPacks?: string[];
      mcpServers?: McpServerConfig[];
      toolGroups?: McpToolGroup[] | null;
    },
  ): BotRecord | null {
    const existing = this.getBotByNameOrId(idOrName);
    if (!existing) return null;

    let nextSlug = existing.slug;
    if (patch.slug !== undefined) {
      const candidate = patch.slug.trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(candidate)) {
        throw new GuardrailError(
          "INVALID_BOT_SLUG",
          `Invalid bot slug "${patch.slug}": must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        );
      }
      nextSlug = candidate;
    }

    const nextNodeId = patch.defaultNodeId?.trim() || existing.defaultNodeId;
    if (nextNodeId !== existing.defaultNodeId && !this.getNode(nextNodeId)) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${nextNodeId}`);
    }

    const nextEffort = patch.defaultEffort ?? existing.defaultEffort;
    if (!["low", "medium", "high", "xhigh"].includes(nextEffort)) {
      throw new GuardrailError("INVALID_EFFORT", `Invalid effort level: ${String(nextEffort)}`);
    }

    const nextPerm = patch.permissionPolicy ?? existing.permissionPolicy;
    if (!["L0", "L1", "L2"].includes(nextPerm)) {
      throw new GuardrailError("INVALID_PERMISSION_POLICY", `Invalid permission policy: ${String(nextPerm)}`);
    }

    let nextAcpPolicy: AcpPermissionPolicy | undefined = existing.acpPermissionPolicy;
    if (patch.acpPermissionPolicy === null) {
      nextAcpPolicy = undefined;
    } else if (patch.acpPermissionPolicy !== undefined) {
      const parsed = AcpPermissionPolicySchema.safeParse(patch.acpPermissionPolicy);
      if (!parsed.success) {
        throw new GuardrailError(
          "INVALID_ACP_PERMISSION_POLICY",
          `Invalid acpPermissionPolicy: ${String(patch.acpPermissionPolicy)}`,
        );
      }
      nextAcpPolicy = parsed.data;
    }

    let nextMcpServers = existing.mcpServers;
    if (patch.mcpServers !== undefined) {
      try {
        nextMcpServers = patch.mcpServers.map((srv) => McpServerConfigSchema.parse(srv));
      } catch (err) {
        throw new GuardrailError(
          "INVALID_MCP_SERVERS",
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    let nextToolGroups: McpToolGroup[] | undefined = existing.toolGroups;
    if (patch.toolGroups === null) {
      nextToolGroups = undefined;
    } else if (patch.toolGroups !== undefined) {
      if (!Array.isArray(patch.toolGroups)) {
        throw new GuardrailError("INVALID_TOOL_GROUPS", "toolGroups must be an array of MCP tool group names or null");
      }
      if (patch.toolGroups.length === 0) {
        nextToolGroups = undefined;
      } else {
        const unique = new Set<McpToolGroup>();
        for (const grp of patch.toolGroups) {
          const parsedGrp = McpToolGroupSchema.safeParse(grp);
          if (!parsedGrp.success) {
            throw new GuardrailError("INVALID_TOOL_GROUPS", `Invalid MCP tool group: ${String(grp)}`);
          }
          unique.add(parsedGrp.data);
        }
        nextToolGroups = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }

    let nextDescription: string | undefined = existing.description;
    if (patch.description === null) {
      nextDescription = undefined;
    } else if (patch.description !== undefined) {
      const trimmed = patch.description.trim();
      nextDescription = trimmed.length > 0 ? trimmed : undefined;
    }

    let nextDefaultProjectId: string | null = existing.defaultProjectId ?? null;
    if (patch.defaultProjectId === null) {
      nextDefaultProjectId = null;
    } else if (patch.defaultProjectId !== undefined) {
      const trimmed = patch.defaultProjectId.trim();
      nextDefaultProjectId = trimmed.length > 0 ? trimmed : null;
    }

    const nextName = patch.name?.trim() || existing.name;
    const nextProvider = patch.defaultProvider?.trim() || existing.defaultProvider;
    const nextModel = patch.defaultModel?.trim() || existing.defaultModel;
    const nextHomeDir = patch.homeDir?.trim() || existing.homeDir;
    const nextMaxDepth =
      typeof patch.maxDelegationDepth === "number" && Number.isFinite(patch.maxDelegationDepth)
        ? Math.max(0, Math.min(10, Math.trunc(patch.maxDelegationDepth)))
        : existing.maxDelegationDepth;
    if (
      patch.tokenBudgetPerRoot !== undefined &&
      (typeof patch.tokenBudgetPerRoot !== "number" ||
        !Number.isFinite(patch.tokenBudgetPerRoot) ||
        patch.tokenBudgetPerRoot < 0)
    ) {
      throw new GuardrailError(
        "INVALID_TOKEN_BUDGET",
        `Invalid tokenBudgetPerRoot: ${String(patch.tokenBudgetPerRoot)} (must be >= 0; 0 = unlimited)`,
      );
    }
    const nextBudget =
      patch.tokenBudgetPerRoot !== undefined
        ? Math.trunc(patch.tokenBudgetPerRoot)
        : existing.tokenBudgetPerRoot;
    const nextSkills = patch.enabledSkills ?? existing.enabledSkills;
    const nextSkillPacks = patch.skillPacks ?? existing.skillPacks;
    const now = Date.now();

    const configJson = JSON.stringify({
      slug: nextSlug,
      skillPacks: nextSkillPacks,
      ...(nextAcpPolicy ? { acpPermissionPolicy: nextAcpPolicy } : {}),
      ...(nextMcpServers.length > 0 ? { mcpServers: nextMcpServers } : {}),
      ...(nextToolGroups && nextToolGroups.length > 0 ? { toolGroups: nextToolGroups } : {}),
      ...(nextDescription ? { description: nextDescription } : {}),
      ...(nextDefaultProjectId ? { defaultProjectId: nextDefaultProjectId } : {}),
    });

    this.coreDb.db
      .prepare(
        `UPDATE bots SET
           name = ?,
           default_node_id = ?,
           default_provider = ?,
           default_model = ?,
           default_effort = ?,
           permission_policy = ?,
           max_delegation_depth = ?,
           token_budget_per_root = ?,
           home_dir = ?,
           enabled_skills = ?,
           config_json = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextNodeId,
        nextProvider,
        nextModel,
        nextEffort,
        nextPerm,
        nextMaxDepth,
        nextBudget,
        nextHomeDir,
        JSON.stringify(nextSkills),
        configJson,
        now,
        existing.id,
      );

    return this.getBot(existing.id);
  }

  public deleteBot(
    idOrName: string,
  ): { deleted: boolean; botId?: string; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const existing = this.getBotByNameOrId(idOrName);
    if (!existing) return { deleted: false, deletedSessionIds: [], affectedBatchParents: [] };

    const deletedSessionIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    this.coreDb.transaction(() => {
      const botSessionRows = this.coreDb.db
        .prepare("SELECT id FROM sessions WHERE bot_id = ?")
        .all(existing.id) as Array<{ id: string }>;
      const toDelete = this.collectDescendantSessionIds(botSessionRows.map((r) => r.id));
      const deletedSet = new Set(toDelete);
      const botNameBySessionId = new Map<string, string>();
      for (const sid of toDelete) {
        const s = this.getSession(sid);
        const b = s ? this.getBot(s.botId) : null;
        botNameBySessionId.set(sid, b?.name ?? s?.botId ?? existing.name);
      }
      this.deleteSessionIdsInTx(toDelete);
      deletedSessionIds.push(...toDelete);
      for (const sid of toDelete) {
        rawAffectedParents.push(
          ...this.advanceOpenBatchesForDisruptedChildInTx(sid, "deleted (bot removed)", {
            excludeParentIds: deletedSet,
            botNameHint: botNameBySessionId.get(sid),
          }),
        );
      }

      const now = Date.now();
      this.coreDb.db
        .prepare("UPDATE projects SET default_bot_id = NULL, updated_at = ? WHERE default_bot_id = ?")
        .run(now, existing.id);
      this.coreDb.db
        .prepare("UPDATE workstreams SET coordinator_bot_id = NULL, updated_at = ? WHERE coordinator_bot_id = ?")
        .run(now, existing.id);
      this.coreDb.db
        .prepare("UPDATE cron_jobs SET bot_id = NULL, enabled = 0 WHERE bot_id = ?")
        .run(existing.id);
      this.coreDb.db
        .prepare("UPDATE browser_takeovers SET bot_id = NULL WHERE bot_id = ?")
        .run(existing.id);
      this.coreDb.db
        .prepare("DELETE FROM decision_requests WHERE bot_id = ?")
        .run(existing.id);
      this.coreDb.db.prepare("DELETE FROM bots WHERE id = ?").run(existing.id);
    });

    return {
      deleted: true,
      botId: existing.id,
      deletedSessionIds,
      affectedBatchParents: this.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  public getBot(botId: string): BotRecord | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, name, default_node_id, default_provider, default_model, default_effort,
                permission_policy, max_delegation_depth, token_budget_per_root, home_dir,
                enabled_skills, config_json, updated_at
         FROM bots WHERE id = ?`,
      )
      .get(botId) as
      | {
          id: string;
          name: string;
          default_node_id: string;
          default_provider: string;
          default_model: string;
          default_effort: EffortLevel;
          permission_policy: PermissionLevel;
          max_delegation_depth: number;
          token_budget_per_root: number;
          home_dir: string;
          enabled_skills: string;
          config_json: string;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    let parsedCfg: {
      slug?: string;
      skillPacks?: string[];
      acpPermissionPolicy?: AcpPermissionPolicy;
      mcpServers?: McpServerConfig[];
      toolGroups?: McpToolGroup[];
      description?: string;
      defaultProjectId?: string | null;
    } = {};
    try {
      parsedCfg = JSON.parse(row.config_json || "{}") as typeof parsedCfg;
    } catch {
      parsedCfg = {};
    }
    const fallbackSlug = row.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const acpPolicyParsed = parsedCfg.acpPermissionPolicy
      ? AcpPermissionPolicySchema.safeParse(parsedCfg.acpPermissionPolicy)
      : null;
    const mcpServers: McpServerConfig[] = [];
    if (Array.isArray(parsedCfg.mcpServers)) {
      for (const srv of parsedCfg.mcpServers) {
        const parsed = McpServerConfigSchema.safeParse(srv);
        if (parsed.success) mcpServers.push(parsed.data);
      }
    }
    let toolGroups: McpToolGroup[] | undefined;
    if (Array.isArray(parsedCfg.toolGroups) && parsedCfg.toolGroups.length > 0) {
      const validGroups = new Set<McpToolGroup>();
      for (const grp of parsedCfg.toolGroups) {
        const parsed = McpToolGroupSchema.safeParse(grp);
        if (parsed.success) validGroups.add(parsed.data);
      }
      if (validGroups.size > 0) {
        toolGroups = [...validGroups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }
    const description =
      typeof parsedCfg.description === "string" && parsedCfg.description.trim().length > 0
        ? parsedCfg.description.trim()
        : undefined;
    const defaultProjectId =
      typeof parsedCfg.defaultProjectId === "string" && parsedCfg.defaultProjectId.trim().length > 0
        ? parsedCfg.defaultProjectId.trim()
        : null;
    return {
      id: row.id,
      name: row.name,
      slug:
        parsedCfg.slug ||
        (fallbackSlug.length >= 2
          ? fallbackSlug
          : `bot_${createHash("sha256").update(row.name, "utf-8").digest("hex").slice(0, 8)}`),
      ...(description ? { description } : {}),
      defaultProjectId,
      defaultNodeId: row.default_node_id,
      defaultProvider: row.default_provider,
      defaultModel: row.default_model,
      defaultEffort: row.default_effort,
      permissionPolicy: row.permission_policy,
      ...(acpPolicyParsed?.success ? { acpPermissionPolicy: acpPolicyParsed.data } : {}),
      maxDelegationDepth: row.max_delegation_depth,
      tokenBudgetPerRoot: row.token_budget_per_root,
      homeDir: row.home_dir,
      enabledSkills: JSON.parse(row.enabled_skills) as string[],
      skillPacks: Array.isArray(parsedCfg.skillPacks) ? parsedCfg.skillPacks : [],
      mcpServers,
      ...(toolGroups ? { toolGroups } : {}),
      updatedAt: row.updated_at,
    };
  }

  public getBotByNameOrId(idOrName: string): BotRecord | null {
    const byId = this.getBot(idOrName);
    if (byId) return byId;
    const byName = this.coreDb.db
      .prepare("SELECT id FROM bots WHERE name = ?")
      .get(idOrName) as { id: string } | undefined;
    if (byName) return this.getBot(byName.id);
    const all = this.listBots();
    return all.find((b) => b.slug === idOrName) ?? null;
  }

  public listBots(): BotRecord[] {
    const rows = this.coreDb.db.prepare("SELECT id FROM bots ORDER BY name").all() as Array<{ id: string }>;
    return rows.map((r) => this.getBot(r.id)!);
  }

  // ---------- Projects / Git Repositories ----------

  public createProject(raw: ProjectCreateInput): ProjectRecord {
    const parsed = ProjectCreateInputSchema.parse(raw);
    const node = this.getNode(parsed.nodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${parsed.nodeId}`);
    }
    if (parsed.defaultBotId) {
      const bot = this.getBot(parsed.defaultBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown default bot: ${parsed.defaultBotId}`);
      }
    }
    const id = `proj_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `INSERT INTO projects (id, name, node_id, repo_path, default_branch, default_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parsed.name,
        parsed.nodeId,
        parsed.repoPath,
        parsed.defaultBranch,
        parsed.defaultBotId ?? null,
        now,
        now,
      );
    return this.getProject(id)!;
  }

  public getProject(id: string): ProjectRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapProjectRow(row);
  }

  public listProjects(): ProjectRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC, name ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectRow(r));
  }

  public updateProject(id: string, raw: ProjectUpdateInput): ProjectRecord | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const patch = ProjectUpdateInputSchema.parse(raw);
    if (patch.defaultBotId) {
      const bot = this.getBot(patch.defaultBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown default bot: ${patch.defaultBotId}`);
      }
    }
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `UPDATE projects SET
           name = ?,
           default_branch = ?,
           default_bot_id = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.defaultBranch ?? existing.defaultBranch,
        patch.defaultBotId !== undefined ? patch.defaultBotId : existing.defaultBotId ?? null,
        now,
        id,
      );
    return this.getProject(id);
  }

  public deleteProject(id: string): boolean {
    const info = this.coreDb.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  private mapProjectRow(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      nodeId: String(row.node_id),
      repoPath: String(row.repo_path),
      defaultBranch: String(row.default_branch ?? "main"),
      defaultBotId: (row.default_bot_id as string | null) ?? null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ---------- Workstreams, Docs & FTS5 ----------

  private mapWorkstreamRow(row: Record<string, unknown>): WorkstreamRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags_json ?? "[]"));
      if (Array.isArray(parsed)) {
        tags = parsed.filter((t): t is string => typeof t === "string");
      }
    } catch {
      tags = [];
    }
    const parsedPhase = WorkstreamPhaseSchema.safeParse(row.phase);
    const phase: WorkstreamPhase = parsedPhase.success ? parsedPhase.data : "in_progress";
    return {
      id: String(row.id),
      title: String(row.title),
      status: row.status as WorkstreamStatus,
      phase,
      coordinatorBotId: (row.coordinator_bot_id as string | null) ?? null,
      briefMd: String(row.brief_md ?? ""),
      closureSummary: (row.closure_summary as string | null) ?? null,
      tags,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at !== null && row.archived_at !== undefined ? Number(row.archived_at) : null,
    };
  }

  private mapWorkstreamDocRow(row: Record<string, unknown>): WorkstreamDoc {
    const contentMd = String(row.content_md ?? "");
    return {
      id: String(row.id),
      workstreamId: String(row.workstream_id),
      slug: String(row.slug),
      title: String(row.title),
      authorBotId: (row.author_bot_id as string | null) ?? null,
      byteSize: utf8ByteLength(contentMd),
      updatedAt: Number(row.updated_at),
      contentMd,
    };
  }

  private reindexWorkstreamFtsInTx(ws: {
    id: string;
    title: string;
    briefMd: string;
    closureSummary: string | null;
  }): void {
    this.coreDb.db.prepare("DELETE FROM workstream_fts WHERE workstream_id = ?").run(ws.id);
    this.coreDb.db
      .prepare(
        "INSERT INTO workstream_fts (workstream_id, title, brief_md, closure_summary) VALUES (?, ?, ?, ?)",
      )
      .run(ws.id, ws.title, ws.briefMd, ws.closureSummary ?? "");
  }

  private reindexWorkstreamDocFtsInTx(doc: {
    id: string;
    workstreamId: string;
    slug: string;
    title: string;
    contentMd: string;
  }): void {
    this.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE doc_id = ?").run(doc.id);
    this.coreDb.db
      .prepare(
        "INSERT INTO workstream_docs_fts (doc_id, workstream_id, slug, title, content_md) VALUES (?, ?, ?, ?, ?)",
      )
      .run(doc.id, doc.workstreamId, doc.slug, doc.title, doc.contentMd);
  }

  public createWorkstream(raw: WorkstreamCreateInput): WorkstreamRecord {
    const parsed = WorkstreamCreateInputSchema.parse(raw);
    const briefMd = parsed.briefMd ?? "";
    if (utf8ByteLength(briefMd) > WORKSTREAM_BRIEF_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_BRIEF_TOO_LARGE",
        `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
      );
    }

    let coordinatorBotId: string | null = null;
    if (parsed.coordinatorBotId) {
      const bot = this.getBotByNameOrId(parsed.coordinatorBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown coordinator bot: ${parsed.coordinatorBotId}`);
      }
      coordinatorBotId = bot.id;
    }

    const phase: WorkstreamPhase = parsed.phase ?? "in_progress";
    const tags = [...new Set(parsed.tags ?? [])];
    const id = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `INSERT INTO workstreams (
             id, title, status, phase, coordinator_bot_id, brief_md, closure_summary,
             tags_json, created_at, updated_at, archived_at
           ) VALUES (?, ?, 'active', ?, ?, ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(id, parsed.title, phase, coordinatorBotId, briefMd, JSON.stringify(tags), now, now);
      this.reindexWorkstreamFtsInTx({
        id,
        title: parsed.title,
        briefMd,
        closureSummary: null,
      });
    });

    return this.getWorkstream(id)!;
  }

  public getWorkstream(id: string): WorkstreamRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM workstreams WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorkstreamRow(row);
  }

  public listWorkstreams(opts?: {
    status?: "active" | "archived" | "all";
  }): Array<
    WorkstreamRecord & {
      activeSessionCount: number;
      totalSessionCount: number;
      activeWorktreeCount: number;
      docCount: number;
    }
  > {
    const statusFilter = opts?.status && opts.status !== "all" ? opts.status : null;
    const whereClause = statusFilter ? "WHERE w.status = ?" : "";
    const sql = `SELECT
        w.*,
        (SELECT COUNT(*) FROM sessions s WHERE s.workstream_id = w.id AND s.archived = 0 AND s.status != 'closed') AS active_session_count,
        (SELECT COUNT(*) FROM sessions s WHERE s.workstream_id = w.id) AS total_session_count,
        (SELECT COUNT(*) FROM worktrees wt WHERE wt.workstream_id = w.id AND wt.status = 'active') AS active_worktree_count,
        (SELECT COUNT(*) FROM workstream_docs d WHERE d.workstream_id = w.id) AS doc_count
      FROM workstreams w
      ${whereClause}
      ORDER BY CASE WHEN w.status = 'active' THEN 0 ELSE 1 END ASC, w.updated_at DESC`;

    const rows = (
      statusFilter
        ? this.coreDb.db.prepare(sql).all(statusFilter)
        : this.coreDb.db.prepare(sql).all()
    ) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...this.mapWorkstreamRow(row),
      activeSessionCount: Number(row.active_session_count ?? 0),
      totalSessionCount: Number(row.total_session_count ?? 0),
      activeWorktreeCount: Number(row.active_worktree_count ?? 0),
      docCount: Number(row.doc_count ?? 0),
    }));
  }

  public updateWorkstream(id: string, raw: WorkstreamUpdateInput): WorkstreamRecord | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;
    if (existing.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${id} is archived; reopen it before modifying`,
      );
    }
    const patch = WorkstreamUpdateInputSchema.parse(raw);

    if (patch.briefMd !== undefined && utf8ByteLength(patch.briefMd) > WORKSTREAM_BRIEF_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_BRIEF_TOO_LARGE",
        `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
      );
    }

    let nextCoordinatorBotId: string | null = existing.coordinatorBotId ?? null;
    if (patch.coordinatorBotId === null) {
      nextCoordinatorBotId = null;
    } else if (patch.coordinatorBotId !== undefined) {
      const bot = this.getBotByNameOrId(patch.coordinatorBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown coordinator bot: ${patch.coordinatorBotId}`);
      }
      nextCoordinatorBotId = bot.id;
    }

    const nextTitle = patch.title ?? existing.title;
    const nextPhase: WorkstreamPhase = patch.phase ?? existing.phase;
    const nextBriefMd = patch.briefMd ?? existing.briefMd;
    const nextTags = patch.tags !== undefined ? [...new Set(patch.tags)] : existing.tags;
    const now = Date.now();

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             title = ?,
             phase = ?,
             coordinator_bot_id = ?,
             brief_md = ?,
             tags_json = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextPhase, nextCoordinatorBotId, nextBriefMd, JSON.stringify(nextTags), now, id);
      this.reindexWorkstreamFtsInTx({
        id,
        title: nextTitle,
        briefMd: nextBriefMd,
        closureSummary: existing.closureSummary ?? null,
      });
    });

    return this.getWorkstream(id);
  }

  public archiveWorkstream(
    id: string,
    opts?: { closureSummary?: string; closeSessions?: boolean },
  ): { workstream: WorkstreamRecord; archivedSessionIds: string[] } | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;

    if (
      opts?.closureSummary !== undefined &&
      utf8ByteLength(opts.closureSummary) > WORKSTREAM_CLOSURE_MAX_BYTES
    ) {
      throw new GuardrailError(
        "WORKSTREAM_CLOSURE_TOO_LARGE",
        `closureSummary must not exceed ${WORKSTREAM_CLOSURE_MAX_BYTES} bytes`,
      );
    }

    const nextClosureSummary =
      opts?.closureSummary !== undefined ? opts.closureSummary : (existing.closureSummary ?? null);
    const closeSessions = opts?.closeSessions !== false;
    const now = Date.now();
    const archivedSessionIds: string[] = [];

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             status = 'archived',
             closure_summary = ?,
             archived_at = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(nextClosureSummary, now, now, id);

      this.reindexWorkstreamFtsInTx({
        id,
        title: existing.title,
        briefMd: existing.briefMd,
        closureSummary: nextClosureSummary,
      });

      if (closeSessions) {
        const rows = this.coreDb.db
          .prepare("SELECT id FROM sessions WHERE workstream_id = ? AND archived = 0")
          .all(id) as Array<{ id: string }>;
        for (const r of rows) {
          archivedSessionIds.push(r.id);
        }
        if (archivedSessionIds.length > 0) {
          this.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 archived = 1,
                 status = CASE WHEN status IN ('idle', 'paused', 'interrupted_unknown') THEN 'closed' ELSE status END,
                 updated_at = ?
               WHERE workstream_id = ? AND archived = 0`,
            )
            .run(now, id);
          const supersedeTakeover = this.coreDb.db.prepare(
            `UPDATE browser_takeovers
             SET status = 'superseded',
                 resolved_by = COALESCE(resolved_by, 'system:workstream_archived'),
                 resolution_note = COALESCE(resolution_note, 'Workstream archived'),
                 updated_at = ?
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
          );
          const supersedeDecision = this.coreDb.db.prepare(
            `UPDATE decision_requests
             SET status = 'superseded',
                 answered_by = COALESCE(answered_by, 'system:workstream_archived'),
                 answered_at = COALESCE(answered_at, ?)
             WHERE session_id = ? AND status = 'pending'`,
          );
          for (const sid of archivedSessionIds) {
            supersedeTakeover.run(now, sid);
            supersedeDecision.run(now, sid);
          }
        }
      }
    });

    return { workstream: this.getWorkstream(id)!, archivedSessionIds };
  }

  public reopenWorkstream(
    id: string,
    opts?: { restoreSessions?: boolean },
  ): { workstream: WorkstreamRecord; restoredSessionIds: string[] } | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;

    const restoreSessions = Boolean(opts?.restoreSessions);
    const now = Date.now();
    const restoredSessionIds: string[] = [];

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             status = 'active',
             archived_at = NULL,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id);

      this.reindexWorkstreamFtsInTx({
        id,
        title: existing.title,
        briefMd: existing.briefMd,
        closureSummary: existing.closureSummary ?? null,
      });

      if (restoreSessions) {
        const rows = this.coreDb.db
          .prepare("SELECT id FROM sessions WHERE workstream_id = ? AND archived = 1")
          .all(id) as Array<{ id: string }>;
        for (const r of rows) {
          restoredSessionIds.push(r.id);
        }
        if (restoredSessionIds.length > 0) {
          this.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 archived = 0,
                 status = CASE
                   WHEN status = 'closed' AND rolled_over_to IS NULL AND NOT EXISTS (
                     SELECT 1 FROM session_events e WHERE e.session_id = sessions.id AND e.kind = 'session_rolled_over'
                   ) THEN 'idle'
                   ELSE status
                 END,
                 updated_at = ?
               WHERE workstream_id = ? AND archived = 1`,
            )
            .run(now, id);
        }
      }
    });

    return { workstream: this.getWorkstream(id)!, restoredSessionIds };
  }

  public deleteWorkstream(id: string): boolean {
    return this.coreDb.transaction(() => {
      const now = Date.now();
      this.coreDb.db
        .prepare("UPDATE sessions SET workstream_id = NULL, updated_at = ? WHERE workstream_id = ?")
        .run(now, id);
      this.coreDb.db
        .prepare("UPDATE worktrees SET workstream_id = NULL WHERE workstream_id = ?")
        .run(id);
      this.coreDb.db
        .prepare("UPDATE delegation_batches SET workstream_id = NULL, updated_at = ? WHERE workstream_id = ?")
        .run(now, id);
      this.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE workstream_id = ?").run(id);
      this.coreDb.db.prepare("DELETE FROM workstream_fts WHERE workstream_id = ?").run(id);
      const info = this.coreDb.db.prepare("DELETE FROM workstreams WHERE id = ?").run(id);
      return Number(info.changes) > 0;
    });
  }

  public upsertWorkstreamDoc(
    workstreamId: string,
    slug: string,
    raw: WorkstreamDocUpsertInput,
  ): WorkstreamDoc {
    const ws = this.getWorkstream(workstreamId);
    if (!ws) {
      throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${workstreamId}`);
    }
    if (ws.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${workstreamId} is archived; reopen it before editing documents`,
      );
    }
    const validSlug = WorkstreamDocSlugSchema.parse(slug);
    const parsed = WorkstreamDocUpsertInputSchema.parse(raw);
    if (utf8ByteLength(parsed.contentMd) > WORKSTREAM_DOC_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_DOC_TOO_LARGE",
        `contentMd must not exceed ${WORKSTREAM_DOC_MAX_BYTES} bytes`,
      );
    }

    const id = `wsdoc_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `INSERT INTO workstream_docs (id, workstream_id, slug, title, content_md, author_bot_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workstream_id, slug) DO UPDATE SET
             title = excluded.title,
             content_md = excluded.content_md,
             author_bot_id = excluded.author_bot_id,
             updated_at = excluded.updated_at`,
        )
        .run(id, workstreamId, validSlug, parsed.title, parsed.contentMd, parsed.authorBotId ?? null, now);
      const actualRow = this.coreDb.db
        .prepare("SELECT id FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
        .get(workstreamId, validSlug) as { id: string } | undefined;
      this.reindexWorkstreamDocFtsInTx({
        id: actualRow?.id ?? id,
        workstreamId,
        slug: validSlug,
        title: parsed.title,
        contentMd: parsed.contentMd,
      });
      this.coreDb.db
        .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
        .run(now, workstreamId);
    });

    return this.getWorkstreamDoc(workstreamId, validSlug)!;
  }

  public getWorkstreamDoc(workstreamId: string, slug: string): WorkstreamDoc | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
      .get(workstreamId, slug) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorkstreamDocRow(row);
  }

  public listWorkstreamDocs(workstreamId: string): WorkstreamDocSummary[] {
    const rows = this.coreDb.db
      .prepare(
        `SELECT id, workstream_id, slug, title, author_bot_id,
                LENGTH(CAST(content_md AS BLOB)) AS byte_size,
                updated_at
         FROM workstream_docs
         WHERE workstream_id = ?
         ORDER BY updated_at DESC, slug ASC`,
      )
      .all(workstreamId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workstreamId: String(row.workstream_id),
      slug: String(row.slug),
      title: String(row.title),
      authorBotId: (row.author_bot_id as string | null) ?? null,
      byteSize: Number(row.byte_size ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  public deleteWorkstreamDoc(workstreamId: string, slug: string): boolean {
    const ws = this.getWorkstream(workstreamId);
    if (ws && ws.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${workstreamId} is archived; reopen it before deleting documents`,
      );
    }
    return this.coreDb.transaction(() => {
      const existingDoc = this.coreDb.db
        .prepare("SELECT id FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
        .get(workstreamId, slug) as { id: string } | undefined;
      if (!existingDoc) return false;
      this.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE doc_id = ?").run(existingDoc.id);
      const info = this.coreDb.db
        .prepare("DELETE FROM workstream_docs WHERE id = ?")
        .run(existingDoc.id);
      const deleted = Number(info.changes) > 0;
      if (deleted) {
        this.coreDb.db
          .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
          .run(Date.now(), workstreamId);
      }
      return deleted;
    });
  }

  public searchWorkstreams(
    query: string,
    opts?: { limit?: number; status?: "active" | "archived" | "all" },
  ): WorkstreamSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 20) || 20));
    const fetchLimit = Math.max(safeLimit * 2, 40);
    const statusFilter = opts?.status && opts.status !== "all" ? opts.status : null;

    type RawWsSearchRow = {
      id: string;
      title: string;
      status: WorkstreamStatus;
      phase: string | null;
      brief_md: string;
      closure_summary: string | null;
      archived_at: number | null;
      updated_at: number;
      rank: number;
    };

    type RawWsDocSearchRow = {
      id: string;
      title: string;
      status: WorkstreamStatus;
      phase: string | null;
      brief_md: string;
      closure_summary: string | null;
      archived_at: number | null;
      updated_at: number;
      doc_slug: string;
      doc_title: string;
      doc_content_md: string;
      rank: number;
    };

    const runLikeSearch = (): { wsRows: RawWsSearchRow[]; docRows: RawWsDocSearchRow[] } => {
      const wsWhereParts: string[] = [];
      const wsArgs: Array<string | number> = [];
      for (const tok of tokens) {
        const likePattern = `%${escapeSqlLike(tok)}%`;
        wsWhereParts.push(
          "(w.title LIKE ? ESCAPE '\\' OR w.brief_md LIKE ? ESCAPE '\\' OR COALESCE(w.closure_summary, '') LIKE ? ESCAPE '\\')",
        );
        wsArgs.push(likePattern, likePattern, likePattern);
      }
      if (statusFilter) {
        wsWhereParts.push("w.status = ?");
        wsArgs.push(statusFilter);
      }
      wsArgs.push(fetchLimit);
      const fallbackWsRows = this.coreDb.db
        .prepare(
          `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                  -1.0 AS rank
           FROM workstreams w
           WHERE ${wsWhereParts.join(" AND ")}
           ORDER BY w.updated_at DESC
           LIMIT ?`,
        )
        .all(...wsArgs) as RawWsSearchRow[];

      const docWhereParts: string[] = [];
      const docArgs: Array<string | number> = [];
      for (const tok of tokens) {
        const likePattern = `%${escapeSqlLike(tok)}%`;
        docWhereParts.push(
          "(d.slug LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\' OR d.content_md LIKE ? ESCAPE '\\')",
        );
        docArgs.push(likePattern, likePattern, likePattern);
      }
      if (statusFilter) {
        docWhereParts.push("w.status = ?");
        docArgs.push(statusFilter);
      }
      docArgs.push(fetchLimit);
      const fallbackDocRows = this.coreDb.db
        .prepare(
          `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                  d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                  0.0 AS rank
           FROM workstream_docs d
           JOIN workstreams w ON w.id = d.workstream_id
           WHERE ${docWhereParts.join(" AND ")}
           ORDER BY d.updated_at DESC
           LIMIT ?`,
        )
        .all(...docArgs) as RawWsDocSearchRow[];

      return { wsRows: fallbackWsRows, docRows: fallbackDocRows };
    };

    const useFts = tokens.every((tok) => [...tok].length >= 3);
    let wsRows: RawWsSearchRow[] = [];
    let docRows: RawWsDocSearchRow[] = [];
    let ftsSucceeded = false;

    if (useFts) {
      try {
        const ftsQuery = tokens.map((tok) => `"${tok.replaceAll('"', '""')}"`).join(" AND ");
        if (statusFilter) {
          wsRows = this.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      bm25(workstream_fts) AS rank
               FROM workstream_fts
               JOIN workstreams w ON w.id = workstream_fts.workstream_id
               WHERE workstream_fts MATCH ? AND w.status = ?
               ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, statusFilter, fetchLimit) as RawWsSearchRow[];
          docRows = this.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                      bm25(workstream_docs_fts) AS rank
               FROM workstream_docs_fts
               JOIN workstream_docs d ON d.id = workstream_docs_fts.doc_id
               JOIN workstreams w ON w.id = d.workstream_id
               WHERE workstream_docs_fts MATCH ? AND w.status = ?
               ORDER BY bm25(workstream_docs_fts) ASC, d.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, statusFilter, fetchLimit) as RawWsDocSearchRow[];
        } else {
          wsRows = this.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      bm25(workstream_fts) AS rank
               FROM workstream_fts
               JOIN workstreams w ON w.id = workstream_fts.workstream_id
               WHERE workstream_fts MATCH ?
               ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, fetchLimit) as RawWsSearchRow[];
          docRows = this.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                      bm25(workstream_docs_fts) AS rank
               FROM workstream_docs_fts
               JOIN workstream_docs d ON d.id = workstream_docs_fts.doc_id
               JOIN workstreams w ON w.id = d.workstream_id
               WHERE workstream_docs_fts MATCH ?
               ORDER BY bm25(workstream_docs_fts) ASC, d.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, fetchLimit) as RawWsDocSearchRow[];
        }
        ftsSucceeded = true;
      } catch {
        ftsSucceeded = false;
      }
    }

    if (!ftsSucceeded) {
      const fallback = runLikeSearch();
      wsRows = fallback.wsRows;
      docRows = fallback.docRows;
    }

    const countTokenHits = (text: string): number => {
      if (!text) return 0;
      const lower = text.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (lower.includes(tok.toLowerCase())) hits += 1;
      }
      return hits;
    };

    const parsePhase = (raw: string | null): WorkstreamPhase => {
      const parsed = WorkstreamPhaseSchema.safeParse(raw);
      return parsed.success ? parsed.data : "in_progress";
    };

    type RankedHit = { rank: number; updatedAt: number; hit: WorkstreamSearchHit };
    const bestByWorkstream = new Map<string, RankedHit>();

    for (const r of wsRows) {
      const titleText = String(r.title ?? "");
      const briefText = String(r.brief_md ?? "");
      const closureText = String(r.closure_summary ?? "");

      const candidates: Array<{ source: WorkstreamSearchMatchSource; text: string; hits: number }> = [
        { source: "title", text: titleText, hits: countTokenHits(titleText) },
        { source: "brief", text: briefText, hits: countTokenHits(briefText) },
        { source: "closure", text: closureText, hits: countTokenHits(closureText) },
      ];
      // Pick the field matching the most tokens; prefer brief/closure for rich snippet when title ties with partial hit
      candidates.sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        const prio: Record<WorkstreamSearchMatchSource, number> = {
          title: 0,
          brief: 1,
          closure: 2,
          doc: 3,
        };
        return prio[a.source] - prio[b.source];
      });
      const winner = candidates[0]!;
      const snippetSource =
        winner.hits > 0
          ? winner.text
          : briefText || closureText || titleText;
      const snippet = this.buildBoundaryAwareSnippet(snippetSource, tokens);
      const hit: WorkstreamSearchHit = {
        workstreamId: String(r.id),
        title: titleText,
        status: r.status,
        phase: parsePhase(r.phase),
        briefMd: briefText,
        closureSummary: r.closure_summary ?? null,
        archivedAt: r.archived_at !== null && r.archived_at !== undefined ? Number(r.archived_at) : null,
        updatedAt: Number(r.updated_at),
        matchSource: winner.source,
        ...(snippet ? { snippet } : {}),
      };
      const rank = Number.isFinite(Number(r.rank)) ? Number(r.rank) : 0;
      const existing = bestByWorkstream.get(hit.workstreamId);
      if (!existing || rank < existing.rank) {
        bestByWorkstream.set(hit.workstreamId, { rank, updatedAt: hit.updatedAt, hit });
      }
    }

    for (const r of docRows) {
      const docContent = String(r.doc_content_md ?? "");
      const docTitle = String(r.doc_title ?? "");
      const docSlug = String(r.doc_slug ?? "");
      const contentHits = countTokenHits(docContent);
      const titleHits = countTokenHits(docTitle);
      const snippetText =
        contentHits >= titleHits && contentHits > 0
          ? docContent
          : titleHits > 0
            ? docTitle
            : docContent || docTitle || docSlug;
      const snippet = this.buildBoundaryAwareSnippet(snippetText, tokens);
      const hit: WorkstreamSearchHit = {
        workstreamId: String(r.id),
        title: String(r.title ?? ""),
        status: r.status,
        phase: parsePhase(r.phase),
        briefMd: String(r.brief_md ?? ""),
        closureSummary: r.closure_summary ?? null,
        archivedAt: r.archived_at !== null && r.archived_at !== undefined ? Number(r.archived_at) : null,
        updatedAt: Number(r.updated_at),
        matchSource: "doc",
        ...(docSlug ? { matchDocSlug: docSlug } : {}),
        ...(docTitle ? { matchDocTitle: docTitle } : {}),
        ...(snippet ? { snippet } : {}),
      };
      const rank = Number.isFinite(Number(r.rank)) ? Number(r.rank) : 0;
      const existing = bestByWorkstream.get(hit.workstreamId);
      if (!existing || rank < existing.rank) {
        bestByWorkstream.set(hit.workstreamId, { rank, updatedAt: hit.updatedAt, hit });
      }
    }

    return [...bestByWorkstream.values()]
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, safeLimit)
      .map((entry) => entry.hit);
  }

  // ---------- Worktree Ledger ----------

  private mapWorktreeRow(row: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      projectId: (row.project_id as string | null) ?? null,
      workstreamId: (row.workstream_id as string | null) ?? null,
      repoPath: String(row.repo_path),
      worktreePath: String(row.worktree_path),
      branch: String(row.branch),
      baseRef: String(row.base_ref ?? ""),
      cowStrategy: row.cow_strategy as CowStrategy,
      status: row.status as WorktreeRecordStatus,
      lastUsedAt: Number(row.last_used_at),
      createdAt: Number(row.created_at),
    };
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
    status?: WorktreeRecordStatus;
  }): WorktreeRecord {
    const cowStrategy = CowStrategySchema.parse(params.cowStrategy ?? "none");
    const status = WorktreeRecordStatusSchema.parse(params.status ?? "active");
    const now = Date.now();

    const recordId = this.coreDb.transaction(() => {
      let existingRow: Record<string, unknown> | undefined;
      if (params.id) {
        existingRow = this.coreDb.db
          .prepare("SELECT * FROM worktrees WHERE id = ?")
          .get(params.id) as Record<string, unknown> | undefined;
      }
      if (!existingRow) {
        existingRow = this.coreDb.db
          .prepare(
            `SELECT * FROM worktrees
             WHERE node_id = ? AND worktree_path = ? AND status = 'active'
             ORDER BY last_used_at DESC LIMIT 1`,
          )
          .get(params.nodeId, params.worktreePath) as Record<string, unknown> | undefined;
      }

      if (existingRow) {
        const existingId = String(existingRow.id);
        const nextProjectId =
          params.projectId !== undefined ? params.projectId : ((existingRow.project_id as string | null) ?? null);
        const nextWorkstreamId =
          params.workstreamId !== undefined
            ? params.workstreamId
            : ((existingRow.workstream_id as string | null) ?? null);
        const nextCow =
          params.cowStrategy !== undefined ? cowStrategy : (existingRow.cow_strategy as CowStrategy);
        const nextStatus =
          params.status !== undefined ? status : (existingRow.status as WorktreeRecordStatus);
        this.coreDb.db
          .prepare(
            `UPDATE worktrees SET
               node_id = ?,
               project_id = ?,
               workstream_id = ?,
               repo_path = ?,
               worktree_path = ?,
               branch = ?,
               base_ref = ?,
               cow_strategy = ?,
               status = ?,
               last_used_at = ?
             WHERE id = ?`,
          )
          .run(
            params.nodeId,
            nextProjectId,
            nextWorkstreamId,
            params.repoPath,
            params.worktreePath,
            params.branch,
            params.baseRef,
            nextCow,
            nextStatus,
            now,
            existingId,
          );
        return existingId;
      }

      const id = params.id ?? `wt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      this.coreDb.db
        .prepare(
          `INSERT INTO worktrees (
             id, node_id, project_id, workstream_id, repo_path, worktree_path,
             branch, base_ref, cow_strategy, status, last_used_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.nodeId,
          params.projectId ?? null,
          params.workstreamId ?? null,
          params.repoPath,
          params.worktreePath,
          params.branch,
          params.baseRef,
          cowStrategy,
          status,
          now,
          now,
        );
      return id;
    });

    return this.getWorktree(recordId)!;
  }

  public getWorktree(id: string): WorktreeRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorktreeRow(row);
  }

  public listWorktrees(opts?: {
    workstreamId?: string;
    projectId?: string;
    nodeId?: string;
    status?: WorktreeRecordStatus | "all";
  }): WorktreeRecord[] {
    const conditions: string[] = [];
    const args: Array<string> = [];
    if (opts?.workstreamId) {
      conditions.push("workstream_id = ?");
      args.push(opts.workstreamId);
    }
    if (opts?.projectId) {
      conditions.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts?.nodeId) {
      conditions.push("node_id = ?");
      args.push(opts.nodeId);
    }
    if (opts?.status && opts.status !== "all") {
      conditions.push("status = ?");
      args.push(opts.status);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.coreDb.db
      .prepare(`SELECT * FROM worktrees ${whereClause} ORDER BY last_used_at DESC, created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorktreeRow(r));
  }

  public markWorktreeStatus(id: string, status: WorktreeRecordStatus): WorktreeRecord | null {
    const validStatus = WorktreeRecordStatusSchema.parse(status);
    const existing = this.getWorktree(id);
    if (!existing) return null;
    this.coreDb.db
      .prepare("UPDATE worktrees SET status = ?, last_used_at = ? WHERE id = ?")
      .run(validStatus, Date.now(), id);
    return this.getWorktree(id);
  }

  // ---------- Sessions & Guardrails ----------

  /**
   * Returns true if at least one registered node currently reports Desktop CUA as available.
   */
  public hasClusterDesktopCuaCapability(): boolean {
    return this.listNodes().some((n) => {
      const dc = n.capabilities?.desktopCua;
      return Boolean(dc && dc.available === true && dc.provider !== "none");
    });
  }

  /**
   * Computes the deterministic, ASCII-sorted MCP tool group list to freeze onto a session
   * at creation time (preserving KV Prompt Cache prefix stability for the session lifetime).
   */
  public computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[] {
    const groups = new Set<McpToolGroup>(
      bot.toolGroups && bot.toolGroups.length > 0 ? ["core", ...bot.toolGroups] : DEFAULT_MCP_TOOL_GROUPS,
    );
    if (!this.hasClusterDesktopCuaCapability()) {
      groups.delete("computer");
    }
    return [...groups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  public createSession(params: {
    id?: string;
    botId: string;
    nodeId?: string;
    parentSessionId?: string;
    entityKey?: string;
    title?: string;
    source?: string;
    projectId?: string;
    workstreamId?: string | null;
    stageTag?: string | null;
    contextMode?: SessionContextMode;
    worktreeId?: string;
    worktreePath?: string;
    branchName?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
    continuityBrief?: string;
  }): SessionRecord {
    const bot = this.getBot(params.botId);
    if (!bot) throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${params.botId}`);

    const cleanWorkstreamId = params.workstreamId?.trim() || null;
    if (cleanWorkstreamId) {
      const ws = this.getWorkstream(cleanWorkstreamId);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${cleanWorkstreamId}`);
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream ${cleanWorkstreamId} is archived; reopen it before creating sessions`,
        );
      }
    }
    const cleanStageTag = params.stageTag?.trim() || null;
    const contextMode: SessionContextMode =
      params.contextMode !== undefined ? SessionContextModeSchema.parse(params.contextMode) : "standard";

    const id = params.id ?? `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    let rootSessionId = id;
    let delegationDepth = 0;

    if (params.parentSessionId) {
      const parent = this.getSession(params.parentSessionId);
      if (!parent) {
        throw new GuardrailError("PARENT_NOT_FOUND", `Parent session not found: ${params.parentSessionId}`);
      }
      rootSessionId = parent.rootSessionId;
      delegationDepth = parent.delegationDepth + 1;

      if (delegationDepth > bot.maxDelegationDepth) {
        throw new GuardrailError(
          "MAX_DELEGATION_DEPTH_EXCEEDED",
          `Delegation depth ${delegationDepth} exceeds bot limit ${bot.maxDelegationDepth}`,
        );
      }

      // Cycle detection on ancestor chain for same (botId, entityKey)
      if (params.entityKey) {
        let cursor: SessionRecord | null = parent;
        while (cursor) {
          if (cursor.botId === params.botId && cursor.entityKey === params.entityKey) {
            throw new GuardrailError(
              "DELEGATION_CYCLE_DETECTED",
              `Cycle detected: bot=${params.botId} entity=${params.entityKey} already active in ancestor chain`,
            );
          }
          cursor = cursor.parentSessionId ? this.getSession(cursor.parentSessionId) : null;
        }
      }

      // Root token budget circuit breaker (0 = unlimited)
      if (bot.tokenBudgetPerRoot > 0) {
        const rootTokens = this.getRootTreeTokenUsage(rootSessionId);
        if (rootTokens >= bot.tokenBudgetPerRoot) {
          throw new GuardrailError(
            "ROOT_TOKEN_BUDGET_EXCEEDED",
            `Root session ${rootSessionId} used ${rootTokens} effective tokens >= budget ${bot.tokenBudgetPerRoot}`,
          );
        }
      }
    }

    const cleanTitle = params.title?.trim() || null;
    const cleanSource = params.source?.trim() || (params.parentSessionId ? "delegation" : null);
    const edgeKind: SessionEdgeKind = params.parentSessionId ? "delegation" : "root";
    const logicalLaneId = id;
    const resolvedProvider = params.provider ?? bot.defaultProvider;
    const resolvedModel = params.model ?? bot.defaultModel;
    const resolvedContextWindowTokens =
      typeof params.contextWindowTokens === "number" &&
      Number.isFinite(params.contextWindowTokens) &&
      params.contextWindowTokens > 0
        ? Math.trunc(params.contextWindowTokens)
        : resolveDefaultContextWindowTokens(resolvedProvider, resolvedModel);

    const effectiveToolGroups = this.computeEffectiveToolGroups(bot);

    this.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, effective_tool_groups_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        bot.id,
        params.nodeId ?? bot.defaultNodeId,
        params.parentSessionId ?? null,
        rootSessionId,
        edgeKind,
        logicalLaneId,
        delegationDepth,
        params.entityKey ?? null,
        cleanTitle,
        cleanSource,
        params.projectId ?? null,
        cleanWorkstreamId,
        cleanStageTag,
        contextMode,
        params.worktreeId ?? null,
        params.worktreePath ?? null,
        params.branchName ?? null,
        resolvedProvider,
        resolvedModel,
        params.effort ?? bot.defaultEffort,
        resolvedContextWindowTokens,
        0,
        params.continuityBrief ?? null,
        JSON.stringify(effectiveToolGroups),
        now,
        now,
      );

    return this.getSession(id)!;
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
    },
  ): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    const nextTitle =
      patch.title === undefined ? existing.title : patch.title === null ? null : patch.title.trim() || null;
    const nextArchived = patch.archived === undefined ? existing.archived : Boolean(patch.archived);
    const nextPinned = patch.pinned === undefined ? existing.pinned : Boolean(patch.pinned);

    let nextWorkstreamId: string | null = existing.workstreamId;
    if (patch.workstreamId === null) {
      nextWorkstreamId = null;
    } else if (patch.workstreamId !== undefined) {
      const trimmed = patch.workstreamId.trim();
      if (!trimmed) {
        nextWorkstreamId = null;
      } else {
        const ws = this.getWorkstream(trimmed);
        if (!ws) {
          throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${trimmed}`);
        }
        if (ws.status === "archived" && existing.workstreamId !== ws.id) {
          throw new GuardrailError(
            "WORKSTREAM_ARCHIVED",
            `Workstream ${ws.id} is archived; reopen it before attaching sessions`,
          );
        }
        nextWorkstreamId = ws.id;
      }
    }

    const nextStageTag =
      patch.stageTag === undefined
        ? existing.stageTag
        : patch.stageTag === null
          ? null
          : patch.stageTag.trim() || null;
    const nextContextMode: SessionContextMode =
      patch.contextMode === undefined
        ? existing.contextMode
        : SessionContextModeSchema.parse(patch.contextMode);

    const now = Date.now();
    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `UPDATE sessions
           SET title = ?, archived = ?, pinned = ?, workstream_id = ?, stage_tag = ?, context_mode = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextArchived ? 1 : 0,
          nextPinned ? 1 : 0,
          nextWorkstreamId,
          nextStageTag,
          nextContextMode,
          now,
          sessionId,
        );
      if (nextArchived && !existing.archived) {
        this.coreDb.db
          .prepare(
            `UPDATE browser_takeovers
             SET status = 'superseded',
                 resolved_by = COALESCE(resolved_by, 'system:session_archived'),
                 resolution_note = COALESCE(resolution_note, 'Session archived'),
                 updated_at = ?
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
          )
          .run(now, sessionId);
        this.coreDb.db
          .prepare(
            `UPDATE decision_requests
             SET status = 'superseded',
                 answered_by = COALESCE(answered_by, 'system:session_archived'),
                 answered_at = COALESCE(answered_at, ?)
             WHERE session_id = ? AND status = 'pending'`,
          )
          .run(now, sessionId);
      }
    });
    const updated = this.getSession(sessionId);
    return updated ? this.attachSessionPreviews([updated])[0]! : null;
  }

  public updateSessionTitle(sessionId: string, title: string | null): SessionRecord | null {
    return this.updateSession(sessionId, { title });
  }

  /**
   * Binds a session (or its subtree when `includeSubtree: true`) to a workstream
   * (or unbinds when `workstreamId === null`).
   * - When `sessionId === existing.rootSessionId`, `includeSubtree: true` covers the entire `root_session_id` tree.
   * - When `sessionId !== existing.rootSessionId` (non-root), `includeSubtree: true` covers ONLY `sessionId`
   *   and its descendants (`collectDescendantSessionIds([sessionId])`), never touching parent or sibling sessions.
   */
  public bindSessionToWorkstream(
    sessionId: string,
    workstreamId: string | null,
    opts?: { includeSubtree?: boolean },
  ): { updatedSessionIds: string[] } {
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    let targetWorkstreamId: string | null = null;
    if (workstreamId !== null && workstreamId.trim().length > 0) {
      const trimmed = workstreamId.trim();
      const ws = this.getWorkstream(trimmed);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${trimmed}`);
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream ${ws.id} is archived; reopen it before attaching sessions`,
        );
      }
      targetWorkstreamId = ws.id;
    }

    const updatedSessionIds: string[] = [];
    const now = Date.now();
    this.coreDb.transaction(() => {
      let targetRows: Array<{ id: string; worktree_id: string | null }>;
      if (opts?.includeSubtree) {
        if (existing.id === existing.rootSessionId) {
          targetRows = this.coreDb.db
            .prepare(
              `SELECT id, worktree_id FROM sessions
               WHERE root_session_id = ?
               ORDER BY created_at ASC`,
            )
            .all(existing.rootSessionId) as Array<{ id: string; worktree_id: string | null }>;
        } else {
          const descendantIds = this.collectDescendantSessionIds([existing.id]);
          const placeholders = descendantIds.map(() => "?").join(", ");
          targetRows =
            descendantIds.length > 0
              ? (this.coreDb.db
                  .prepare(
                    `SELECT id, worktree_id FROM sessions
                     WHERE id IN (${placeholders})
                     ORDER BY created_at ASC`,
                  )
                  .all(...descendantIds) as Array<{ id: string; worktree_id: string | null }>)
              : [{ id: existing.id, worktree_id: existing.worktreeId }];
        }
        if (targetWorkstreamId !== null) {
          targetRows = targetRows.filter(
            (row) => row.id === existing.id || !this.isReadOnlyOrNonOwnerSession(row.id),
          );
        }
      } else {
        targetRows = [{ id: existing.id, worktree_id: existing.worktreeId }];
      }

      const updExplicitSession = this.coreDb.db.prepare(
        "UPDATE sessions SET workstream_id = ?, updated_at = ? WHERE id = ?",
      );
      const updDescendantSession = this.coreDb.db.prepare(
        "UPDATE sessions SET workstream_id = ?, updated_at = ? WHERE id = ? AND (workstream_id IS NULL OR workstream_id = ? OR workstream_id = ?)",
      );
      const updBatch = this.coreDb.db.prepare(
        `UPDATE delegation_batches SET workstream_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
      );
      const updWorktree = this.coreDb.db.prepare(
        "UPDATE worktrees SET workstream_id = ?, last_used_at = ? WHERE id = ? AND workstream_id IS NULL",
      );

      for (const row of targetRows) {
        if (row.id === existing.id) {
          updExplicitSession.run(targetWorkstreamId, now, row.id);
        } else {
          const res = updDescendantSession.run(
            targetWorkstreamId,
            now,
            row.id,
            existing.workstreamId,
            targetWorkstreamId,
          );
          if (res.changes === 0) {
            continue;
          }
        }
        updBatch.run(targetWorkstreamId, now, row.id);
        if (targetWorkstreamId && row.worktree_id) {
          updWorktree.run(targetWorkstreamId, now, row.worktree_id);
        }
        updatedSessionIds.push(row.id);
      }

      if (targetWorkstreamId) {
        this.coreDb.db
          .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
          .run(now, targetWorkstreamId);
      }
    });

    return { updatedSessionIds };
  }

  /**
   * Unified platform-agnostic check for read-only L0 or non-owner/guest sessions.
   * Reused by both `bindSessionToWorkstream(includeSubtree: true)` and Hub MCP guards.
   */
  public isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    if (this.getSessionEffectivePermission(sessionId) === "L0") {
      return true;
    }
    const latestJob = this.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (latestJob?.permission_level === "L0") {
      return true;
    }
    const sess = this.getSession(sessionId);
    if (!sess) return false;
    if (
      typeof sess.source === "string" &&
      /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(sess.source)
    ) {
      return true;
    }
    const bindings = this.listChannelBindingsBySession(sessionId);
    if (bindings.some((b) => Boolean(b.meta.hasNonOwnerTraffic))) {
      return true;
    }
    return false;
  }

  private collectDescendantSessionIds(seedIds: string[]): string[] {
    const visited = new Set<string>();
    const queue = [...seedIds];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const children = this.coreDb.db
        .prepare("SELECT id FROM sessions WHERE parent_session_id = ?")
        .all(id) as Array<{ id: string }>;
      for (const ch of children) {
        if (!visited.has(ch.id)) queue.push(ch.id);
      }
    }
    return [...visited];
  }

  private deleteSessionIdsInTx(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    const delEvents = this.coreDb.db.prepare("DELETE FROM session_events WHERE session_id = ?");
    const delJobs = this.coreDb.db.prepare("DELETE FROM jobs WHERE session_id = ?");
    const delBindings = this.coreDb.db.prepare("DELETE FROM channel_bindings WHERE session_id = ?");
    const delOutbox = this.coreDb.db.prepare("DELETE FROM outbox_effects WHERE session_id = ?");
    const delFts = this.coreDb.db.prepare("DELETE FROM session_fts WHERE session_id = ?");
    const delReports = this.coreDb.db.prepare(
      "DELETE FROM pending_child_reports WHERE parent_session_id = ? OR child_session_id = ?",
    );
    const delBatches = this.coreDb.db.prepare("DELETE FROM delegation_batches WHERE parent_session_id = ?");
    const delTakeovers = this.coreDb.db.prepare("DELETE FROM browser_takeovers WHERE session_id = ?");
    const delDecisions = this.coreDb.db.prepare("DELETE FROM decision_requests WHERE session_id = ?");
    const clearArtifacts = this.coreDb.db.prepare("UPDATE artifacts SET session_id = NULL WHERE session_id = ?");
    const clearCron = this.coreDb.db.prepare("UPDATE cron_jobs SET session_id = NULL WHERE session_id = ?");
    const clearRolledOverTo = this.coreDb.db.prepare(
      "UPDATE sessions SET rolled_over_to = NULL WHERE rolled_over_to = ?",
    );
    const delSession = this.coreDb.db.prepare("DELETE FROM sessions WHERE id = ?");

    for (const id of sessionIds) {
      delEvents.run(id);
      delJobs.run(id);
      delBindings.run(id);
      delOutbox.run(id);
      delFts.run(id);
      delReports.run(id, id);
      delBatches.run(id);
      delTakeovers.run(id);
      delDecisions.run(id);
      clearArtifacts.run(id);
      clearCron.run(id);
      clearRolledOverTo.run(id);
    }
    for (const id of sessionIds) {
      delSession.run(id);
      this.liveStepUsageBySession.delete(id);
    }
  }

  public deleteSession(
    sessionId: string,
  ): { deleted: boolean; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const existing = this.getSession(sessionId);
    if (!existing) return { deleted: false, deletedSessionIds: [], affectedBatchParents: [] };
    let deletedSessionIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    this.coreDb.transaction(() => {
      deletedSessionIds = this.collectDescendantSessionIds([sessionId]);
      const deletedSet = new Set(deletedSessionIds);
      const botNameBySessionId = new Map<string, string>();
      for (const id of deletedSessionIds) {
        const s = this.getSession(id);
        const b = s ? this.getBot(s.botId) : null;
        botNameBySessionId.set(id, b?.name ?? s?.botId ?? "child-bot");
      }
      this.deleteSessionIdsInTx(deletedSessionIds);
      for (const id of deletedSessionIds) {
        rawAffectedParents.push(
          ...this.advanceOpenBatchesForDisruptedChildInTx(id, "deleted", {
            excludeParentIds: deletedSet,
            botNameHint: botNameBySessionId.get(id),
          }),
        );
      }
    });
    for (const id of deletedSessionIds) {
      this.liveStepUsageBySession.delete(id);
    }
    return {
      deleted: true,
      deletedSessionIds,
      affectedBatchParents: this.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  /**
   * Idempotent startup migration: backfills `sessions.title` for historical sessions
   * where `title IS NULL` using their earliest cleaned `user_msg` event.
   */
  public backfillAutoSessionTitles(): number {
    const untitled = this.coreDb.db
      .prepare("SELECT id FROM sessions WHERE title IS NULL")
      .all() as Array<{ id: string }>;
    if (untitled.length === 0) return 0;

    let updated = 0;
    const findUserMsgs = this.coreDb.db.prepare(
      `SELECT payload_json FROM session_events
       WHERE session_id = ? AND kind = 'user_msg' AND superseded = 0
       ORDER BY seq ASC LIMIT 5`,
    );
    const setTitle = this.coreDb.db.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL");

    this.coreDb.transaction(() => {
      for (const row of untitled) {
        const events = findUserMsgs.all(row.id) as Array<{ payload_json: string }>;
        for (const ev of events) {
          try {
            const payload = JSON.parse(ev.payload_json) as { text?: unknown };
            if (typeof payload.text !== "string") continue;
            const derived = deriveAutoSessionTitle(payload.text);
            if (derived) {
              setTitle.run(derived, row.id);
              updated += 1;
              break;
            }
          } catch {
            // skip malformed payload
          }
        }
      }
    });

    return updated;
  }

  private extractCleanPreviewFromEvent(kind: string, payloadJson: string, maxChars = 120): string | null {
    try {
      const payload = JSON.parse(payloadJson) as Record<string, unknown>;
      const raw =
        kind === "assistant_final"
          ? typeof payload.finalText === "string"
            ? payload.finalText
            : ""
          : typeof payload.text === "string"
            ? payload.text
            : "";
      if (!raw) return null;
      const cleaned = cleanSessionPreviewText(raw).replace(/\s+/g, " ").trim();
      if (!cleaned) return null;
      return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
    } catch {
      return null;
    }
  }

  private attachSessionPreviews(sessions: SessionRecord[]): SessionRecord[] {
    if (sessions.length === 0) return sessions;

    const firstBySession = new Map<string, string>();
    const firstRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.kind, e.payload_json
         FROM session_events e
         JOIN (
           SELECT session_id, MIN(seq) AS min_seq
           FROM session_events
           WHERE kind = 'user_msg' AND superseded = 0
           GROUP BY session_id
         ) m ON e.session_id = m.session_id AND e.seq = m.min_seq`,
      )
      .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
    for (const r of firstRows) {
      const preview = this.extractCleanPreviewFromEvent(r.kind, r.payload_json, 120);
      if (preview) firstBySession.set(r.session_id, preview);
    }

    const lastBySession = new Map<string, string>();
    const lastRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.kind, e.payload_json
         FROM session_events e
         JOIN (
           SELECT session_id, MAX(seq) AS max_seq
           FROM session_events
           WHERE kind IN ('user_msg', 'assistant_final', 'child_report') AND superseded = 0
           GROUP BY session_id
         ) m ON e.session_id = m.session_id AND e.seq = m.max_seq`,
      )
      .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
    for (const r of lastRows) {
      const preview = this.extractCleanPreviewFromEvent(r.kind, r.payload_json, 120);
      if (preview) lastBySession.set(r.session_id, preview);
    }

    return sessions.map((s) => ({
      ...s,
      firstUserPreview: firstBySession.get(s.id) ?? null,
      lastMessagePreview: lastBySession.get(s.id) ?? firstBySession.get(s.id) ?? null,
    }));
  }

  public getSession(sessionId: string): SessionRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapSessionRow(row);
  }

  public listSessions(opts?: {
    archived?: boolean;
    workstreamId?: string;
    botId?: string;
  }): SessionRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.archived !== undefined) {
      conditions.push("archived = ?");
      args.push(opts.archived ? 1 : 0);
    }
    if (opts?.workstreamId !== undefined) {
      conditions.push("workstream_id = ?");
      args.push(opts.workstreamId);
    }
    if (opts?.botId !== undefined) {
      conditions.push("bot_id = ?");
      args.push(opts.botId);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.coreDb.db
      .prepare(`SELECT * FROM sessions ${whereClause} ORDER BY pinned DESC, updated_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return this.attachSessionPreviews(rows.map((r) => this.mapSessionRow(r)));
  }

  public listSessionsByWorkstream(workstreamId: string): SessionRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM sessions WHERE workstream_id = ? ORDER BY pinned DESC, updated_at DESC")
      .all(workstreamId) as Array<Record<string, unknown>>;
    return this.attachSessionPreviews(rows.map((r) => this.mapSessionRow(r)));
  }

  public listChildSessions(parentSessionId: string): SessionRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC")
      .all(parentSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  public listSessionsByRoot(rootSessionId: string): SessionRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM sessions WHERE root_session_id = ? ORDER BY created_at ASC")
      .all(rootSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  // ---------- Delegation Batches & Pending Child Reports ----------

  private mapDelegationBatchRow(row: Record<string, unknown>): DelegationBatchRecord {
    const parseStringArray = (raw: unknown): string[] => {
      try {
        const parsed = JSON.parse(String(raw ?? "[]"));
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    };
    return {
      id: String(row.id),
      parentSessionId: String(row.parent_session_id),
      workstreamId: (row.workstream_id as string | null) ?? null,
      wakePolicy: row.wake_policy as DelegationWakePolicy,
      expectedSessions: parseStringArray(row.expected_sessions),
      completedSessions: parseStringArray(row.completed_sessions),
      status: row.status as "open" | "flushed" | "cancelled",
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public createDelegationBatch(params: {
    parentSessionId: string;
    workstreamId?: string | null;
    wakePolicy: DelegationWakePolicy;
    expectedSessions: string[];
  }): DelegationBatchRecord {
    const wakePolicy = DelegationWakePolicySchema.parse(params.wakePolicy);
    const expected = [...new Set(params.expectedSessions.map((s) => s.trim()).filter(Boolean))];
    const id = `batch_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `INSERT INTO delegation_batches (
           id, parent_session_id, workstream_id, wake_policy,
           expected_sessions, completed_sessions, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, '[]', 'open', ?, ?)`,
      )
      .run(
        id,
        params.parentSessionId,
        params.workstreamId ?? null,
        wakePolicy,
        JSON.stringify(expected),
        now,
        now,
      );
    return this.getDelegationBatch(id)!;
  }

  public getDelegationBatch(batchId: string): DelegationBatchRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM delegation_batches WHERE id = ?")
      .get(batchId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapDelegationBatchRow(row);
  }

  public findOpenBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM delegation_batches WHERE status = 'open' ORDER BY created_at DESC, rowid DESC")
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (batch.expectedSessions.includes(childSessionId)) {
        return batch;
      }
    }
    return null;
  }

  /**
   * Matches active `'open'` and incomplete `'flushed'` batches for a delegated child session
   * (preferring `'open'` first, newest first) ONLY when `childSessionId` is still pending
   * (i.e. present in `expectedSessions` and NOT yet in `completedSessions`), so post-error
   * sibling completions under `wait_all_or_error` still record while follow-up turns or
   * retries on already-completed children never get swallowed by historical flushed batches.
   */
  public findBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         WHERE status IN ('open', 'flushed')
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (!batch.expectedSessions.includes(childSessionId)) continue;
      if (batch.completedSessions.includes(childSessionId)) continue;
      return batch;
    }
    return null;
  }

  private recordBatchChildCompletionInTx(
    batchId: string,
    childSessionId: string,
    childStatus: "succeeded" | "failed",
  ): { batch: DelegationBatchRecord; shouldWakeParent: boolean } {
    const existing = this.getDelegationBatch(batchId);
    if (!existing) {
      throw new GuardrailError("DELEGATION_BATCH_NOT_FOUND", `Unknown delegation batch: ${batchId}`);
    }
    if (existing.status === "cancelled") {
      return { batch: existing, shouldWakeParent: false };
    }

    const alreadyCompleted = existing.completedSessions.includes(childSessionId);
    const nextCompleted = alreadyCompleted
      ? existing.completedSessions
      : [...existing.completedSessions, childSessionId];
    const allCompleted = existing.expectedSessions.every((sid) => nextCompleted.includes(sid));
    const now = Date.now();

    if (existing.status === "flushed") {
      if (!alreadyCompleted) {
        this.coreDb.db
          .prepare("UPDATE delegation_batches SET completed_sessions = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextCompleted), now, batchId);
      }
      // For already-flushed batches:
      // - `immediate`: wake on every newly completed child.
      // - `wait_all_or_error`: coalesce remaining siblings after first-error flush and wake ONCE when all complete.
      // - `wait_all` / duplicate completions: do not wake again.
      const shouldWakeParent = alreadyCompleted
        ? false
        : existing.wakePolicy === "immediate"
          ? true
          : existing.wakePolicy === "wait_all_or_error"
            ? allCompleted
            : false;
      return {
        batch: this.getDelegationBatch(batchId)!,
        shouldWakeParent,
      };
    }

    let shouldWakeParent = false;
    if (existing.wakePolicy === "immediate") {
      shouldWakeParent = true;
    } else if (existing.wakePolicy === "wait_all") {
      shouldWakeParent = allCompleted;
    } else if (existing.wakePolicy === "wait_all_or_error") {
      shouldWakeParent = childStatus === "failed" || allCompleted;
    }

    const nextStatus: "open" | "flushed" = shouldWakeParent ? "flushed" : "open";
    this.coreDb.db
      .prepare(
        "UPDATE delegation_batches SET completed_sessions = ?, status = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(nextCompleted), nextStatus, now, batchId);

    return {
      batch: this.getDelegationBatch(batchId)!,
      shouldWakeParent,
    };
  }

  public recordBatchChildCompletion(
    batchId: string,
    childSessionId: string,
    childStatus: "succeeded" | "failed",
  ): { batch: DelegationBatchRecord; shouldWakeParent: boolean } {
    return this.coreDb.transaction(() =>
      this.recordBatchChildCompletionInTx(batchId, childSessionId, childStatus),
    );
  }

  private mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[] {
    const byKey = new Map<string, AffectedBatchParent>();
    for (const entry of entries) {
      const key = `${entry.parentSessionId}::${entry.batchId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.shouldWakeParent = existing.shouldWakeParent || entry.shouldWakeParent;
      } else {
        byKey.set(key, { ...entry });
      }
    }
    return [...byKey.values()];
  }

  private advanceOpenBatchesForDisruptedChildInTx(
    childSessionId: string,
    reason: string,
    opts?: { excludeParentIds?: Set<string>; botNameHint?: string },
  ): AffectedBatchParent[] {
    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         WHERE status IN ('open', 'flushed')
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const affected: AffectedBatchParent[] = [];
    let resolvedBotName: string | undefined = opts?.botNameHint;

    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (!batch.expectedSessions.includes(childSessionId)) continue;
      if (batch.completedSessions.includes(childSessionId)) continue;
      if (opts?.excludeParentIds?.has(batch.parentSessionId)) continue;

      const parentSess = this.getSession(batch.parentSessionId);
      if (!parentSess || parentSess.status === "closed") continue;

      if (!resolvedBotName) {
        const childSess = this.getSession(childSessionId);
        const childBot = childSess ? this.getBot(childSess.botId) : null;
        resolvedBotName = childBot?.name ?? childSess?.botId ?? "child-bot";
      }

      this.enqueuePendingChildReport({
        parentSessionId: batch.parentSessionId,
        childSessionId,
        botName: resolvedBotName,
        status: "failed",
        summaryText: `Child session ${childSessionId} terminated (${reason}) before completing its delegated task.`,
        batchId: batch.id,
      });

      const res = this.recordBatchChildCompletionInTx(batch.id, childSessionId, "failed");
      affected.push({
        parentSessionId: batch.parentSessionId,
        batchId: batch.id,
        shouldWakeParent: res.shouldWakeParent,
      });
    }

    return affected;
  }

  public advanceOpenBatchesForDisruptedChild(
    childSessionId: string,
    reason: string,
  ): AffectedBatchParent[] {
    return this.coreDb.transaction(() =>
      this.mergeAffectedBatchParents(this.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason)),
    );
  }

  public hasPendingUnreadyBatch(parentSessionId: string): boolean {
    const row = this.coreDb.db
      .prepare(
        `SELECT 1 FROM delegation_batches
         WHERE parent_session_id = ? AND status = 'open'
         LIMIT 1`,
      )
      .get(parentSessionId);
    return Boolean(row);
  }

  public enqueuePendingChildReport(params: {
    parentSessionId: string;
    childSessionId: string;
    botName: string;
    status: string;
    summaryText: string;
    batchId?: string | null;
  }): PendingChildReport {
    const id = `crep_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    const batchId = params.batchId ?? null;
    this.coreDb.db
      .prepare(
        `INSERT INTO pending_child_reports (id, parent_session_id, child_session_id, bot_name, status, summary_text, batch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.parentSessionId,
        params.childSessionId,
        params.botName,
        params.status,
        params.summaryText,
        batchId,
        now,
      );
    return {
      id,
      parentSessionId: params.parentSessionId,
      childSessionId: params.childSessionId,
      botName: params.botName,
      status: params.status,
      summaryText: params.summaryText,
      batchId,
      createdAt: now,
    };
  }

  public peekPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean },
  ): PendingChildReport[] {
    type ReportRow = {
      id: string;
      parent_session_id: string;
      child_session_id: string;
      bot_name: string;
      status: string;
      summary_text: string;
      batch_id: string | null;
      created_at: number;
      batch_wake_policy?: string | null;
      batch_status?: string | null;
      batch_expected_sessions?: string | null;
      batch_completed_sessions?: string | null;
    };

    const parseSessionList = (raw: string | null | undefined): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    };

    const FAILURE_REPORT_STATUSES = new Set(["failed", "error", "cancelled"]);

    const rows: ReportRow[] = opts?.readyOnly
      ? (this.coreDb.db
          .prepare(
            `SELECT r.id, r.parent_session_id, r.child_session_id, r.bot_name, r.status, r.summary_text, r.batch_id, r.created_at,
                    b.wake_policy AS batch_wake_policy,
                    b.status AS batch_status,
                    b.expected_sessions AS batch_expected_sessions,
                    b.completed_sessions AS batch_completed_sessions
             FROM pending_child_reports r
             LEFT JOIN delegation_batches b ON b.id = r.batch_id
             WHERE r.parent_session_id = ?
               AND r.consumed_at IS NULL
               AND (r.batch_id IS NULL OR b.status IS NULL OR b.status = 'flushed')
             ORDER BY r.created_at ASC, r.rowid ASC`,
          )
          .all(parentSessionId) as ReportRow[])
      : (this.coreDb.db
          .prepare(
            `SELECT id, parent_session_id, child_session_id, bot_name, status, summary_text, batch_id, created_at
             FROM pending_child_reports
             WHERE parent_session_id = ? AND consumed_at IS NULL
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(parentSessionId) as ReportRow[]);

    const filteredRows = opts?.readyOnly
      ? rows.filter((r) => {
          if (
            r.batch_id !== null &&
            r.batch_status === "flushed" &&
            r.batch_wake_policy === "wait_all_or_error"
          ) {
            const expected = parseSessionList(r.batch_expected_sessions);
            const completed = parseSessionList(r.batch_completed_sessions);
            const allCompleted =
              expected.length === 0 || expected.every((sid) => completed.includes(sid));
            if (!allCompleted) {
              return FAILURE_REPORT_STATUSES.has(r.status.toLowerCase());
            }
          }
          return true;
        })
      : rows;

    return filteredRows.map((r) => ({
      id: r.id,
      parentSessionId: r.parent_session_id,
      childSessionId: r.child_session_id,
      botName: r.bot_name,
      status: r.status,
      summaryText: r.summary_text,
      batchId: r.batch_id ?? null,
      createdAt: r.created_at,
    }));
  }

  public markPendingChildReportsConsumed(reportIds: string[]): number {
    const uniqueIds = [...new Set(reportIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    return this.coreDb.transaction(() => {
      const now = Date.now();
      const stmt = this.coreDb.db.prepare(
        "UPDATE pending_child_reports SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      );
      let updated = 0;
      for (const id of uniqueIds) {
        const info = stmt.run(now, id);
        updated += Number(info.changes);
      }
      return updated;
    });
  }

  public drainPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean },
  ): PendingChildReport[] {
    return this.coreDb.transaction(() => {
      const reports = this.peekPendingChildReports(parentSessionId, opts);
      if (reports.length === 0) return [];
      const now = Date.now();
      const markConsumed = this.coreDb.db.prepare(
        "UPDATE pending_child_reports SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      );
      for (const r of reports) {
        markConsumed.run(now, r.id);
      }
      return reports;
    });
  }

  public getRootTreeTokenUsage(rootSessionId: string): number {
    const row = this.coreDb.db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, total_input_tokens - total_cached_tokens) + CAST(total_cached_tokens * 0.1 AS INTEGER) + total_output_tokens), 0) AS total
         FROM sessions WHERE root_session_id = ?`,
      )
      .get(rootSessionId) as { total: number };
    return row.total;
  }

  private resolveRolloverContextTokens(sess: SessionRecord): number {
    if (sess.peakContextTokens > 0) {
      return sess.peakContextTokens;
    }
    if (typeof sess.lastTurnContextTokens === "number" && sess.lastTurnContextTokens > 0) {
      return sess.lastTurnContextTokens;
    }
    // Pre-v8 compatibility: inspect latest non-superseded usage event so pre-v8 sessions never divide
    // cumulative multi-tool gross input (including prompt cache reads across steps) by effectiveWindow.
    const latestUsage = this.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind = 'usage' AND superseded = 0
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sess.id) as { payload_json: string } | undefined;
    if (latestUsage) {
      try {
        const p = JSON.parse(latestUsage.payload_json) as {
          peakContextTokens?: unknown;
          currentContextTokens?: unknown;
          inputTokens?: unknown;
          cachedTokens?: unknown;
          outputTokens?: unknown;
        };
        if (
          typeof p.peakContextTokens === "number" &&
          Number.isFinite(p.peakContextTokens) &&
          p.peakContextTokens > 0
        ) {
          return Math.trunc(p.peakContextTokens);
        }
        if (
          typeof p.currentContextTokens === "number" &&
          Number.isFinite(p.currentContextTokens) &&
          p.currentContextTokens > 0
        ) {
          return Math.trunc(p.currentContextTokens);
        }
        const rawInput = typeof p.inputTokens === "number" && Number.isFinite(p.inputTokens) ? p.inputTokens : 0;
        const cached = typeof p.cachedTokens === "number" && Number.isFinite(p.cachedTokens) ? p.cachedTokens : 0;
        const output = typeof p.outputTokens === "number" && Number.isFinite(p.outputTokens) ? p.outputTokens : 0;
        const effectiveInput = cached > rawInput ? rawInput + cached : rawInput;
        return Math.max(0, Math.trunc(Math.max(0, effectiveInput - cached) + output));
      } catch {
        // Fall through to legacy column if malformed
      }
    }
    if (sess.lastTurnContextTokens !== null && sess.lastTurnContextTokens !== undefined) {
      return Math.max(0, sess.lastTurnContextTokens);
    }
    return Math.max(0, sess.lastTurnInputTokens);
  }

  private resolveEffectiveContextWindowTokens(sess: SessionRecord): number {
    if (sess.contextWindowTokens > 0) return sess.contextWindowTokens;
    return resolveDefaultContextWindowTokens(sess.provider, sess.model);
  }

  private resolveEffectiveContinuityBriefMaxChars(override?: number): number {
    return resolveContinuityBriefMaxChars(override ?? this.options.continuityBriefMaxChars);
  }

  public assessRollover(sessionId: string): RolloverAssessment {
    const sess = this.getSession(sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    const contextTokens = this.resolveRolloverContextTokens(sess);
    const effectiveWindow = this.resolveEffectiveContextWindowTokens(sess);
    const windowRatio = effectiveWindow > 0 ? contextTokens / effectiveWindow : 0;
    const { softWarnSteps, hardRolloverSteps } = resolveRolloverStepThresholds(
      effectiveWindow,
      this.options.rolloverStepLimits,
    );

    if (windowRatio >= 0.8 || sess.stepCount >= hardRolloverSteps) {
      return {
        level: "hard_rollover",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.8
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 80%`
            : `Step count ${sess.stepCount} >= ${hardRolloverSteps}`,
      };
    }
    if (windowRatio >= 0.65 || sess.stepCount >= softWarnSteps) {
      return {
        level: "soft_warn",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.65
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 65%`
            : `Step count ${sess.stepCount} >= ${softWarnSteps}`,
      };
    }
    return { level: "ok", windowRatio, stepCount: sess.stepCount };
  }

  private buildContinuityBriefContext(
    sess: SessionRecord,
    opts?: { reason?: string; maxChars?: number },
  ): ContinuityBriefContext {
    const recentEvents = this.listSessionEvents(sess.id, { tail: 100 });
    const workstream = sess.workstreamId ? this.getWorkstream(sess.workstreamId) : null;
    return {
      sessionId: sess.id,
      title: sess.title,
      existingBrief: sess.continuityBrief,
      rolloverReason: opts?.reason ?? null,
      workstreamTitle: workstream?.title ?? null,
      workstreamBriefMd: workstream?.briefMd ?? null,
      latestPlan: sess.latestPlan,
      events: recentEvents,
      maxChars: this.resolveEffectiveContinuityBriefMaxChars(opts?.maxChars),
    };
  }

  private redactContinuityText(text: string): string {
    let out = redactContinuitySecrets(text);
    if (this.options.redactSecrets) {
      out = this.options.redactSecrets(out);
    }
    return out;
  }

  /**
   * Generates a structured Continuity Brief for an upcoming rollover, invoking the optional
   * async Fast-Tier `options.generateContinuityBrief` hook (with timeout circuit breaker) when
   * configured, redacting all secrets, and cleanly falling back to the deterministic structured
   * 4-section brief on timeout, error, or empty output.
   */
  public async prepareContinuityBrief(
    sessionId: string,
    opts?: { reason?: string; maxChars?: number },
  ): Promise<string> {
    const sess = this.getSession(sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    const ctx = this.buildContinuityBriefContext(sess, opts);
    return await resolveContinuityBrief(ctx, this.options.generateContinuityBrief, {
      timeoutMs: this.options.continuityBriefTimeoutMs,
      redact: this.options.redactSecrets,
    });
  }

  private rolloverSessionInTx(params: {
    initialSess: SessionRecord;
    reason: string;
    newRoot: boolean;
    now: number;
    precomputedBrief?: string;
  }): {
    successor: SessionRecord;
    brief: string;
    event: DurableEventBroadcast;
    carriedPlanEvent?: DurableEventBroadcast;
    newRootSessionId?: string;
  } {
    const { initialSess, reason, newRoot, now, precomputedBrief } = params;

    // Carry unfinished micro-plan entries into successor session
    let carriedPlan: SessionPlanSnapshot | null = null;
    if (initialSess.latestPlan && initialSess.latestPlan.entries.length > 0) {
      const unfinished = initialSess.latestPlan.entries.filter((entry) => entry.status !== "completed");
      if (unfinished.length > 0) {
        carriedPlan = {
          ...(initialSess.latestPlan.planId ? { planId: initialSess.latestPlan.planId.slice(0, 128) } : {}),
          entries: unfinished.slice(0, 64).map((entry) => ({
            ...entry,
            content: entry.content.slice(0, 512),
            ...(entry.activeForm ? { activeForm: entry.activeForm.slice(0, 256) } : {}),
          })),
          source: initialSess.latestPlan.source,
          turnIndex: 0,
          updatedAt: now,
        };
      }
    }

    const briefMaxChars = this.resolveEffectiveContinuityBriefMaxChars();
    const cleanPrecomputed =
      typeof precomputedBrief === "string" && precomputedBrief.trim().length > 0
        ? (() => {
            const normalized = stripPriorBriefMarkers(
              this.redactContinuityText(precomputedBrief.trim()),
            );
            return normalized.length > 0
              ? clipContinuityBriefText(normalized, briefMaxChars)
              : undefined;
          })()
        : undefined;
    const brief =
      cleanPrecomputed ??
      this.redactContinuityText(
        buildDeterministicContinuityBrief(
          this.buildContinuityBriefContext(initialSess, { reason, maxChars: briefMaxChars }),
          { redact: this.options.redactSecrets },
        ),
      );

    const nextSessionId = `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const nextParentSessionId = newRoot ? null : initialSess.id;
    const nextRootSessionId = newRoot ? nextSessionId : initialSess.rootSessionId;
    const nextDelegationDepth = newRoot ? 0 : initialSess.delegationDepth;
    const nextLogicalLaneId = initialSess.logicalLaneId || initialSess.id;

    const rolloverBot = this.getBot(initialSess.botId);
    const nextEffectiveToolGroups = rolloverBot
      ? this.computeEffectiveToolGroups(rolloverBot)
      : initialSess.effectiveToolGroups;

    this.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, latest_plan_json, effective_tool_groups_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nextSessionId,
        initialSess.botId,
        initialSess.nodeId,
        nextParentSessionId,
        nextRootSessionId,
        "rollover",
        nextLogicalLaneId,
        nextDelegationDepth,
        initialSess.entityKey,
        initialSess.title,
        initialSess.source,
        initialSess.projectId,
        initialSess.workstreamId,
        initialSess.stageTag,
        initialSess.contextMode,
        initialSess.worktreeId,
        initialSess.worktreePath,
        initialSess.branchName,
        initialSess.provider,
        initialSess.model,
        initialSess.effort,
        initialSess.contextWindowTokens,
        0,
        brief,
        carriedPlan ? JSON.stringify(carriedPlan) : null,
        nextEffectiveToolGroups ? JSON.stringify(nextEffectiveToolGroups) : null,
        now,
        now,
      );

    // Record carriedPlan durably at turn_index = 0 so rolling back to Turn 0 restores it instead of null
    let carriedPlanEvent: DurableEventBroadcast | undefined;
    if (carriedPlan) {
      carriedPlanEvent = this.appendEventInTx(
        nextSessionId,
        0,
        1,
        "plan_update",
        {
          type: "plan_update",
          ...(carriedPlan.planId ? { planId: carriedPlan.planId } : {}),
          entries: carriedPlan.entries,
          source: carriedPlan.source,
          snapshot: carriedPlan,
        },
        now,
      );
    }

    // Migrate channel_bindings atomically from old session to successor session
    this.coreDb.db
      .prepare("UPDATE channel_bindings SET session_id = ?, updated_at = ? WHERE session_id = ?")
      .run(nextSessionId, now, initialSess.id);

    // Migrate unconsumed child reports & active delegation batches if this rolled-over session is a parent
    this.coreDb.db
      .prepare(
        `UPDATE pending_child_reports SET parent_session_id = ?
         WHERE parent_session_id = ? AND consumed_at IS NULL`,
      )
      .run(nextSessionId, initialSess.id);
    this.coreDb.db
      .prepare(
        `UPDATE delegation_batches SET parent_session_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
      )
      .run(nextSessionId, now, initialSess.id);

    // Rewrite pending expected session IDs in any open/flushed delegation batch if this rolled-over
    // session is still an UNCOMPLETED batch child; skip any batch where initialSess.id already completed
    // so historical completed batch slots are never mutated.
    const activeBatches = this.coreDb.db
      .prepare(
        "SELECT id, expected_sessions, completed_sessions FROM delegation_batches WHERE status IN ('open', 'flushed')",
      )
      .all() as Array<{ id: string; expected_sessions: string; completed_sessions: string }>;
    if (activeBatches.length > 0) {
      const updateBatchSessions = this.coreDb.db.prepare(
        "UPDATE delegation_batches SET expected_sessions = ?, updated_at = ? WHERE id = ?",
      );
      for (const b of activeBatches) {
        let expected: string[] = [];
        let completed: string[] = [];
        try {
          const parsed = JSON.parse(b.expected_sessions);
          if (Array.isArray(parsed)) expected = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          expected = [];
        }
        try {
          const parsed = JSON.parse(b.completed_sessions);
          if (Array.isArray(parsed)) completed = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          completed = [];
        }
        if (completed.includes(initialSess.id)) continue;
        if (!expected.includes(initialSess.id)) continue;
        const nextExpected = [...new Set(expected.map((sid) => (sid === initialSess.id ? nextSessionId : sid)))];
        updateBatchSessions.run(JSON.stringify(nextExpected), now, b.id);
      }
    }

    // Close old session, link rolled_over_to pointer & record rollover audit event
    this.coreDb.db
      .prepare(
        "UPDATE sessions SET status = 'closed', rolled_over_to = ?, continuity_brief = ?, updated_at = ? WHERE id = ?",
      )
      .run(nextSessionId, brief, now, initialSess.id);
    this.coreDb.db
      .prepare(
        `UPDATE browser_takeovers
         SET status = 'superseded',
             resolved_by = COALESCE(resolved_by, 'system:session_rollover'),
             resolution_note = COALESCE(resolution_note, ?),
             updated_at = ?
         WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
      )
      .run(`Superseded by rollover to ${nextSessionId}`, now, initialSess.id);
    this.coreDb.db
      .prepare(
        `UPDATE decision_requests
         SET status = 'superseded',
             answered_by = COALESCE(answered_by, 'system:session_rollover'),
             answered_at = COALESCE(answered_at, ?)
         WHERE session_id = ? AND status = 'pending'`,
      )
      .run(now, initialSess.id);
    this.liveStepUsageBySession.delete(initialSess.id);

    const event = this.appendEventInTx(
      initialSess.id,
      initialSess.turnCount,
      initialSess.generation,
      "session_rolled_over",
      {
        successorSessionId: nextSessionId,
        fromSessionId: initialSess.id,
        logicalLaneId: nextLogicalLaneId,
        ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
        reason,
        rolloverReason: reason,
        continuityBrief: brief,
      },
      now,
    );

    return {
      successor: this.getSession(nextSessionId)!,
      brief,
      event,
      ...(carriedPlanEvent ? { carriedPlanEvent } : {}),
      ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
    };
  }

  // ---------- Idempotent Turn Submission (EventSink) ----------

  /**
   * Async wrapper around `submitTurn` that invokes the optional Fast-Tier `generateContinuityBrief`
   * hook outside the SQLite transaction whenever a rollover is about to occur.
   */
  public async submitTurnAsync(params: SubmitTurnParams): Promise<SubmitTurnResult> {
    let precomputedContinuityBrief = params.precomputedContinuityBrief;
    if (!precomputedContinuityBrief && this.options.generateContinuityBrief) {
      const initialSess = this.getSession(params.sessionId);
      if (initialSess && initialSess.status !== "closed") {
        const bot = this.getBot(initialSess.botId);
        const rootTokens =
          bot && bot.tokenBudgetPerRoot > 0 ? this.getRootTreeTokenUsage(initialSess.rootSessionId) : 0;
        const budgetExceeded = Boolean(bot && bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot);
        if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
          precomputedContinuityBrief = await this.prepareContinuityBrief(initialSess.id, {
            reason: "budget_new_root",
          });
        } else if (!budgetExceeded) {
          const rollover = this.assessRollover(initialSess.id);
          if (rollover.level === "hard_rollover") {
            precomputedContinuityBrief = await this.prepareContinuityBrief(initialSess.id, {
              reason: rollover.reason ?? "hard_rollover",
            });
          }
        }
      }
    }
    return this.submitTurn({
      ...params,
      ...(precomputedContinuityBrief ? { precomputedContinuityBrief } : {}),
    });
  }

  public submitTurn(params: SubmitTurnParams): SubmitTurnResult {
    const payloadHash = sha256Json({
      sessionId: params.sessionId,
      userPrompt: params.userPrompt,
      cwd: params.cwd ?? "",
    });

    const published: DurableEventBroadcast[] = [];

    const result = this.coreDb.transaction(() => {
      // 1. Check mutation_receipts idempotency
      const existing = this.coreDb.db
        .prepare("SELECT payload_hash, receipt_json FROM mutation_receipts WHERE caller_id = ? AND request_id = ?")
        .get(params.callerId, params.requestId) as
        | { payload_hash: string; receipt_json: string | null }
        | undefined;

      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new IdempotencyConflictError(params.callerId, params.requestId);
        }
        const saved = JSON.parse(existing.receipt_json ?? "{}") as {
          sessionId?: string;
          rolledOverFrom?: string;
          rolloverReason?: string;
          continuityBrief?: string;
          newRootSessionId?: string;
          handoffInjected?: boolean;
          runId: string;
          jobId: string;
          turnIndex: number;
          generation: number;
        };
        return {
          deduplicated: true,
          sessionId: saved.sessionId ?? params.sessionId,
          ...(saved.rolledOverFrom ? { rolledOverFrom: saved.rolledOverFrom } : {}),
          ...(saved.rolloverReason ? { rolloverReason: saved.rolloverReason } : {}),
          ...(saved.continuityBrief ? { continuityBrief: saved.continuityBrief } : {}),
          ...(saved.newRootSessionId ? { newRootSessionId: saved.newRootSessionId } : {}),
          ...(saved.handoffInjected ? { handoffInjected: saved.handoffInjected } : {}),
          runId: saved.runId,
          jobId: saved.jobId,
          turnIndex: saved.turnIndex,
          generation: saved.generation,
        };
      }

      const initialSess = this.getSession(params.sessionId);
      if (!initialSess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      if (initialSess.status === "closed") {
        throw new GuardrailError("SESSION_CLOSED", `Session ${initialSess.id} is closed`);
      }

      const bot = this.getBot(initialSess.botId)!;
      const effectivePermission = narrowPermissionLevel(params.permissionLevel, bot.permissionPolicy);
      const effectiveAcpPermissionPolicy = params.acpPermissionPolicy ?? bot.acpPermissionPolicy;

      const rootTokens = bot.tokenBudgetPerRoot > 0 ? this.getRootTreeTokenUsage(initialSess.rootSessionId) : 0;
      const budgetExceeded = bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot;
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded !== true) {
        throw new GuardrailError(
          "ROOT_TOKEN_BUDGET_EXCEEDED",
          `Root session ${initialSess.rootSessionId} exceeded token budget (${rootTokens}/${bot.tokenBudgetPerRoot})`,
        );
      }

      const now = Date.now();
      let activeSess = initialSess;
      let rolledOverFrom: string | undefined;
      let rolloverReason: string | undefined;
      let continuityBrief: string | undefined;
      let newRootSessionId: string | undefined;
      let handoffInjected = false;
      let dispatchedUserPrompt = params.userPrompt;

      // 2. Budget-triggered fresh-root rollover (when explicitly allowed) OR normal Auto-Rollover
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
        const reason = "budget_new_root";
        const rolled = this.rolloverSessionInTx({
          initialSess,
          reason,
          newRoot: true,
          now,
          precomputedBrief: params.precomputedContinuityBrief,
        });
        published.push(rolled.event);
        if (rolled.carriedPlanEvent) published.push(rolled.carriedPlanEvent);
        activeSess = rolled.successor;
        rolledOverFrom = initialSess.id;
        rolloverReason = reason;
        continuityBrief = rolled.brief;
        newRootSessionId = rolled.newRootSessionId;
        dispatchedUserPrompt = buildCoreHandoffPrompt({
          continuityBrief: rolled.brief,
          recentTurns: [],
          nextUserPrompt: params.userPrompt,
        });
        handoffInjected = true;
      } else {
        const rollover = this.assessRollover(initialSess.id);
        if (rollover.level === "soft_warn") {
          published.push(
            this.appendEventInTx(
              initialSess.id,
              initialSess.turnCount,
              initialSess.generation,
              "rollover_warn",
              {
                windowRatio: rollover.windowRatio,
                stepCount: rollover.stepCount,
                reason: rollover.reason,
              },
              now,
            ),
          );
        } else if (rollover.level === "hard_rollover") {
          const reason = rollover.reason ?? "hard_rollover";
          const rolled = this.rolloverSessionInTx({
            initialSess,
            reason,
            newRoot: false,
            now,
            precomputedBrief: params.precomputedContinuityBrief,
          });
          published.push(rolled.event);
          if (rolled.carriedPlanEvent) published.push(rolled.carriedPlanEvent);
          activeSess = rolled.successor;
          rolledOverFrom = initialSess.id;
          rolloverReason = reason;
          continuityBrief = rolled.brief;
          dispatchedUserPrompt = buildCoreHandoffPrompt({
            continuityBrief: rolled.brief,
            recentTurns: [],
            nextUserPrompt: params.userPrompt,
          });
          handoffInjected = true;
        }
      }

      // 3. Cross-Provider / Non-Native-Rollback Handoff: when !nativeSessionRef and either
      //    turnCount > 0 or a carried continuityBrief exists (e.g. rollover successor Turn-1 retry).
      if (
        !rolledOverFrom &&
        !activeSess.nativeSessionRef &&
        (activeSess.turnCount > 0 || Boolean(activeSess.continuityBrief?.trim()))
      ) {
        const recentRows = this.coreDb.db
          .prepare(
            `SELECT turn_index, kind, payload_json
             FROM session_events
             WHERE session_id = ?
               AND superseded = 0
               AND kind IN ('user_msg', 'child_report', 'assistant_final')
             ORDER BY seq DESC
             LIMIT 16`,
          )
          .all(activeSess.id) as Array<{
          turn_index: number;
          kind: string;
          payload_json: string;
        }>;
        recentRows.reverse();

        const recentTurns: HandoffTurnSummary[] = [];
        for (const row of recentRows) {
          let p: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(row.payload_json) as unknown;
            if (parsed && typeof parsed === "object") {
              p = parsed as Record<string, unknown>;
            }
          } catch {
            continue;
          }
          const turnIndex = Number(row.turn_index);
          if ((row.kind === "user_msg" || row.kind === "child_report") && typeof p.text === "string") {
            recentTurns.push({ turnIndex, role: "user", text: p.text });
          } else if (row.kind === "assistant_final" && typeof p.finalText === "string") {
            recentTurns.push({ turnIndex, role: "assistant", text: p.finalText });
          }
        }
        dispatchedUserPrompt = buildCoreHandoffPrompt({
          continuityBrief: activeSess.continuityBrief,
          recentTurns,
          nextUserPrompt: params.userPrompt,
        });
        handoffInjected = true;
        published.push(
          this.appendEventInTx(
            activeSess.id,
            activeSess.turnCount,
            activeSess.generation,
            "cross_provider_handoff",
            {
              provider: activeSess.provider,
              model: activeSess.model,
              includedTurns: recentTurns.slice(-8).length,
            },
            now,
          ),
        );
      }

      const nextTurn = activeSess.turnCount + 1;
      const runId = `run_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const jobId = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const effectId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const effectiveCwd = params.cwd?.trim() || activeSess.worktreePath || bot.homeDir;
      const eventKind = params.eventKind ?? "user_msg";
      const autoTitle =
        !activeSess.title && eventKind !== "child_report"
          ? deriveAutoSessionTitle(params.userPrompt)
          : null;

      // Update session projection (auto-fill readable title on first human turn when unset)
      this.coreDb.db
        .prepare(
          `UPDATE sessions SET status = 'running', turn_count = ?, title = COALESCE(title, ?), updated_at = ? WHERE id = ?`,
        )
        .run(nextTurn, autoTitle, now, activeSess.id);

      const resolvedCronJobId =
        params.cronJobId?.trim() ||
        (params.callerId.startsWith("cron:") ? params.callerId.slice("cron:".length).trim() : "") ||
        (activeSess.entityKey?.startsWith("cron:")
          ? activeSess.entityKey.slice("cron:".length).trim()
          : "") ||
        null;

      // Insert job projection (bound to its own turn permission_level so queued turns cannot escalate in-flight turns)
      this.coreDb.db
        .prepare(
          `INSERT INTO jobs (id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          jobId,
          runId,
          activeSess.id,
          params.parentJobId ?? null,
          resolvedCronJobId,
          activeSess.nodeId,
          activeSess.generation,
          effectivePermission,
          now,
          now,
        );

      // Auto-supersede any pending decision cards if the owner replies directly in the session chat
      const isDirectOwnerReply =
        eventKind === "user_msg" &&
        !params.callerId.startsWith("hub:decision_resume") &&
        !params.callerId.startsWith("hub:browser_takeover") &&
        !params.callerId.startsWith("cron:");
      if (isDirectOwnerReply) {
        const pendingDecisions = this.coreDb.db
          .prepare(
            `SELECT id, turn_index FROM decision_requests
             WHERE session_id = ? AND status = 'pending'
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(activeSess.id) as Array<{ id: string; turn_index: number | null }>;
        if (pendingDecisions.length > 0) {
          this.coreDb.db
            .prepare(
              `UPDATE decision_requests
               SET status = 'superseded',
                   answered_by = 'owner:direct_reply',
                   answered_at = ?
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, activeSess.id);
          for (const pd of pendingDecisions) {
            published.push(
              this.appendEventInTx(
                activeSess.id,
                pd.turn_index ?? activeSess.turnCount,
                activeSess.generation,
                "decision_dismissed",
                {
                  decisionId: pd.id,
                  status: "superseded",
                  answeredBy: "owner:direct_reply",
                  reason: "owner_direct_reply",
                },
                now,
              ),
            );
          }
        }
      }

      // Append durable prompt event (`user_msg` or `child_report`) + index in FTS5
      published.push(
        this.appendEventInTx(
          activeSess.id,
          nextTurn,
          activeSess.generation,
          eventKind,
          {
            ...(params.eventMeta ?? {}),
            text: params.userPrompt,
            permissionLevel: effectivePermission,
            ...(params.artifacts && params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
          },
          now,
        ),
      );
      this.indexFtsInTx(
        activeSess.id,
        activeSess.botId,
        nextTurn,
        eventKind === "child_report" ? "child_report" : "user",
        params.userPrompt,
      );

      // Enqueue outbox effect in 'turn' lane
      const cleanContextUpdate =
        typeof params.systemContextUpdate === "string" && params.systemContextUpdate.trim().length > 0
          ? params.systemContextUpdate
          : undefined;
      this.coreDb.db
        .prepare(
          `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
           VALUES (?, 'turn', ?, ?, ?, 'node.run_turn', ?, ?, 'pending', ?, ?)`,
        )
        .run(
          effectId,
          activeSess.id,
          runId,
          activeSess.generation,
          activeSess.nodeId,
          JSON.stringify({
            runId,
            jobId,
            sessionId: activeSess.id,
            generation: activeSess.generation,
            provider: activeSess.provider,
            model: activeSess.model,
            effort: activeSess.effort,
            nativeSessionRef: activeSess.nativeSessionRef ?? undefined,
            cwd: effectiveCwd,
            worktreeId: activeSess.worktreeId ?? undefined,
            systemPrompt: params.systemPrompt,
            ...(cleanContextUpdate ? { systemContextUpdate: cleanContextUpdate } : {}),
            userPrompt: dispatchedUserPrompt,
            artifacts: params.artifacts ?? [],
            permissionLevel: effectivePermission,
            ...(effectiveAcpPermissionPolicy ? { acpPermissionPolicy: effectiveAcpPermissionPolicy } : {}),
            mcpServers: params.mcpServers ?? [],
            useSandbox: params.useSandbox ?? false,
          }),
          now,
          now,
        );

      const receipt = {
        sessionId: activeSess.id,
        ...(rolledOverFrom ? { rolledOverFrom } : {}),
        ...(rolloverReason ? { rolloverReason } : {}),
        ...(continuityBrief ? { continuityBrief } : {}),
        ...(newRootSessionId ? { newRootSessionId } : {}),
        ...(handoffInjected ? { handoffInjected } : {}),
        runId,
        jobId,
        turnIndex: nextTurn,
        generation: activeSess.generation,
      };
      this.coreDb.db
        .prepare(
          `INSERT INTO mutation_receipts (caller_id, request_id, method, payload_hash, state, receipt_json, created_at)
           VALUES (?, ?, 'session.submit_turn', ?, 'completed', ?, ?)`,
        )
        .run(params.callerId, params.requestId, payloadHash, JSON.stringify(receipt), now);

      return { deduplicated: false, ...receipt };
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }

    return result;
  }

  // ---------- Ephemeral In-Memory Live Step Usage (Hot Path — Zero SQLite Writes) ----------

  /**
   * Records in-memory mid-turn `step_usage` for a running session and emits it over the ephemeral
   * EventBus hot path (NEVER writes a row to SQLite `session_events`).
   */
  public recordLiveStepUsage(
    sessionId: string,
    usage: Omit<LiveStepUsage, "sessionId"> & { sessionId?: string },
  ): LiveStepUsage | null {
    const sess = this.getSession(sessionId);
    if (!sess) return null;
    if (usage.generation !== undefined && usage.generation < sess.generation) {
      return null;
    }

    const now = usage.updatedAt ?? Date.now();
    const rawIn = Math.max(0, Math.trunc(Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0));
    const cachedTokens = Math.max(0, Math.trunc(Number.isFinite(usage.cachedTokens) ? usage.cachedTokens : 0));
    const inputTokens = cachedTokens > rawIn ? rawIn + cachedTokens : rawIn;
    const uncachedInputTokens = Math.max(
      0,
      Number.isFinite(usage.uncachedInputTokens)
        ? Math.trunc(usage.uncachedInputTokens)
        : inputTokens - cachedTokens,
    );
    const outputTokens = Math.max(0, Math.trunc(Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0));
    const currentContextTokens = Math.max(
      0,
      Math.trunc(Number.isFinite(usage.currentContextTokens) ? usage.currentContextTokens : 0),
    );

    const prev = this.liveStepUsageBySession.get(sessionId);
    const sameRun = prev && (!usage.runId || !prev.runId || prev.runId === usage.runId);
    const peakContextTokens = Math.max(
      sameRun ? prev.peakContextTokens : 0,
      usage.peakContextTokens !== undefined && Number.isFinite(usage.peakContextTokens)
        ? Math.max(0, Math.trunc(usage.peakContextTokens))
        : 0,
      currentContextTokens,
    );

    const entry: LiveStepUsage & { peakContextTokens: number; updatedAt: number } = {
      sessionId,
      rootSessionId: usage.rootSessionId ?? sess.rootSessionId,
      runId: usage.runId ?? prev?.runId ?? "",
      generation: usage.generation ?? sess.generation,
      inputTokens,
      cachedTokens,
      uncachedInputTokens,
      outputTokens,
      currentContextTokens,
      peakContextTokens,
      ...(usage.turnIndex !== undefined ? { turnIndex: usage.turnIndex } : {}),
      ...(usage.stepIndex !== undefined ? { stepIndex: usage.stepIndex } : {}),
      updatedAt: now,
    };
    this.liveStepUsageBySession.set(sessionId, entry);

    this.eventBus.emitDelta({
      sessionId,
      rootSessionId: sess.rootSessionId,
      runId: entry.runId ?? "",
      generation: entry.generation ?? sess.generation,
      delta: {
        type: "step_usage",
        inputTokens,
        cachedTokens,
        uncachedInputTokens,
        outputTokens,
        currentContextTokens,
        ...(entry.turnIndex !== undefined ? { turnIndex: entry.turnIndex } : {}),
        ...(entry.stepIndex !== undefined ? { stepIndex: entry.stepIndex } : {}),
      },
      timestamp: now,
    });

    return { ...entry };
  }

  public getLiveStepUsage(sessionId: string): LiveStepUsage | null {
    const entry = this.liveStepUsageBySession.get(sessionId);
    return entry ? { ...entry } : null;
  }

  public clearLiveStepUsage(sessionId: string): void {
    this.liveStepUsageBySession.delete(sessionId);
  }

  // ---------- Event Ingestion with Generation Fencing & Hot/Cold Split ----------

  public ingestTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
  }): { accepted: boolean; reason?: string } {
    const sess = this.getSession(params.sessionId);
    if (!sess) return { accepted: false, reason: "session_not_found" };

    // Strict Generation Fencing: drop stale events from superseded/cancelled runs
    if (params.generation < sess.generation) {
      return { accepted: false, reason: "stale_generation" };
    }

    const now = Date.now();

    // Hot path: ephemeral deltas & live step_usage NEVER write to SQLite session_events!
    if (CoreEventBus.isEphemeralDelta(params.event)) {
      this.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);
      if (params.event.type === "step_usage") {
        this.recordLiveStepUsage(params.sessionId, {
          rootSessionId: sess.rootSessionId,
          runId: params.runId,
          generation: params.generation,
          inputTokens: params.event.inputTokens,
          cachedTokens: params.event.cachedTokens,
          uncachedInputTokens: params.event.uncachedInputTokens,
          outputTokens: params.event.outputTokens,
          currentContextTokens: params.event.currentContextTokens,
          turnIndex: params.event.turnIndex ?? sess.turnCount,
          stepIndex: params.event.stepIndex,
          updatedAt: now,
        });
      } else {
        this.eventBus.emitDelta({
          sessionId: params.sessionId,
          rootSessionId: sess.rootSessionId,
          runId: params.runId,
          generation: params.generation,
          delta: params.event,
          timestamp: now,
        });
      }
      return { accepted: true };
    }

    const published: DurableEventBroadcast[] = [];
    const autoDismissed: JobsAutoDismissedNotification[] = [];
    this.coreDb.transaction(() => {
      // Re-verify generation inside write lock
      const locked = this.getSession(params.sessionId);
      if (!locked || params.generation < locked.generation) return;

      this.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);

      const ev = params.event;
      switch (ev.type) {
        case "tool_start": {
          const toolCategory: ToolCategory = ev.toolCategory ?? classifyToolCategory(ev.name);
          this.coreDb.db
            .prepare("UPDATE sessions SET step_count = step_count + 1, updated_at = ? WHERE id = ?")
            .run(now, locked.id);
          published.push(
            this.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_call",
              { ...ev, toolCategory },
              now,
            ),
          );
          break;
        }

        case "tool_end":
          published.push(
            this.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_result",
              ev,
              now,
              ev.durationMs,
            ),
          );
          break;

        case "usage": {
          // Ensure canonical total-input semantics even if a legacy/custom emitter sends uncached inputTokens < cachedTokens
          const effectiveInputTokens =
            ev.cachedTokens > ev.inputTokens ? ev.inputTokens + ev.cachedTokens : ev.inputTokens;
          const liveSnapshot = this.liveStepUsageBySession.get(locked.id);
          const livePeak =
            liveSnapshot && (!liveSnapshot.runId || liveSnapshot.runId === params.runId) && liveSnapshot.peakContextTokens > 0
              ? liveSnapshot.peakContextTokens
              : undefined;
          // Single-call context occupancy for rollover assessment (never divide cumulative cached gross input by window)
          const contextOccupancyTokens =
            typeof ev.peakContextTokens === "number" && Number.isFinite(ev.peakContextTokens) && ev.peakContextTokens > 0
              ? Math.trunc(ev.peakContextTokens)
              : livePeak !== undefined
                ? livePeak
                : Math.max(0, effectiveInputTokens - ev.cachedTokens) + ev.outputTokens;
          this.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 last_turn_input_tokens = ?,
                 last_turn_context_tokens = ?,
                 peak_context_tokens = ?,
                 total_input_tokens = total_input_tokens + ?,
                 total_cached_tokens = total_cached_tokens + ?,
                 total_output_tokens = total_output_tokens + ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              effectiveInputTokens,
              contextOccupancyTokens,
              contextOccupancyTokens,
              effectiveInputTokens,
              ev.cachedTokens,
              ev.outputTokens,
              now,
              locked.id,
            );
          // Clear in-memory live step usage now that durable turn usage is committed (prevents double-counting)
          this.liveStepUsageBySession.delete(locked.id);
          published.push(
            this.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "usage",
              { ...ev, inputTokens: effectiveInputTokens, peakContextTokens: contextOccupancyTokens },
              now,
            ),
          );
          break;
        }

        case "plan_update": {
          const trimmedMarkdown =
            typeof ev.markdown === "string" && ev.markdown.trim().length > 0
              ? ev.markdown.slice(0, 16_384)
              : undefined;
          const normalizedPlanId =
            typeof ev.planId === "string" && ev.planId.trim().length > 0
              ? ev.planId.trim().slice(0, 128)
              : undefined;
          const normalizedEntries = ev.entries.slice(0, 64).map((entry) => ({
            content: entry.content.slice(0, 512),
            status: entry.status,
            priority: entry.priority ?? "medium",
            ...(entry.activeForm ? { activeForm: entry.activeForm.slice(0, 256) } : {}),
          }));
          const source = ev.source ?? "acp";
          const shouldClear = ev.removed === true || (normalizedEntries.length === 0 && !trimmedMarkdown);
          const snapshot: SessionPlanSnapshot | null = shouldClear
            ? null
            : {
                ...(normalizedPlanId ? { planId: normalizedPlanId } : {}),
                entries: normalizedEntries,
                ...(trimmedMarkdown ? { markdown: trimmedMarkdown } : {}),
                source,
                turnIndex: locked.turnCount,
                updatedAt: now,
              };
          this.coreDb.db
            .prepare("UPDATE sessions SET latest_plan_json = ?, updated_at = ? WHERE id = ?")
            .run(snapshot ? JSON.stringify(snapshot) : null, now, locked.id);
          published.push(
            this.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "plan_update",
              {
                ...ev,
                ...(normalizedPlanId ? { planId: normalizedPlanId } : {}),
                entries: normalizedEntries,
                ...(trimmedMarkdown ? { markdown: trimmedMarkdown } : {}),
                source,
                snapshot,
              },
              now,
            ),
          );
          break;
        }

        case "done": {
          const checkpointWorktreePath = params.worktreePath ?? locked.worktreePath ?? undefined;
          const needsCheckpoint = Boolean(checkpointWorktreePath);
          const nextStatus: SessionStatus = needsCheckpoint
            ? "checkpointing"
            : locked.archived
              ? "closed"
              : "idle";
          const nextJobState = needsCheckpoint ? "checkpointing" : "succeeded";

          this.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 status = ?,
                 native_session_ref = COALESCE(?, native_session_ref),
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStatus, ev.nativeSessionRef ?? null, now, locked.id);
          this.liveStepUsageBySession.delete(locked.id);

          this.coreDb.db
            .prepare(
              `UPDATE jobs SET state = ?, finished_at = CASE WHEN ? = 'succeeded' THEN ? ELSE finished_at END
               WHERE run_id = ?`,
            )
            .run(nextJobState, nextJobState, now, params.runId);
          if (nextJobState === "succeeded") {
            const cleared = this.autoDismissPriorFailedJobsInTx({
              sessionId: locked.id,
              runId: params.runId,
              now,
            });
            if (cleared.dismissedCount > 0) {
              autoDismissed.push(cleared);
            }
          }

          this.coreDb.db
            .prepare("UPDATE outbox_effects SET status = 'done', updated_at = ? WHERE run_id = ? AND effect_type = 'node.run_turn'")
            .run(now, params.runId);

          published.push(
            this.appendEventInTx(locked.id, locked.turnCount, params.generation, "assistant_final", ev, now),
          );
          if (ev.finalText.trim().length > 0) {
            this.indexFtsInTx(locked.id, locked.botId, locked.turnCount, "assistant", ev.finalText);
          }

          if (needsCheckpoint && checkpointWorktreePath) {
            const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            this.coreDb.db
              .prepare(
                `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
                 VALUES (?, 'checkpoint', ?, ?, ?, 'git.checkpoint', ?, ?, 'pending', ?, ?)`,
              )
              .run(
                effId,
                locked.id,
                params.runId,
                params.generation,
                locked.nodeId,
                JSON.stringify({
                  sessionId: locked.id,
                  runId: params.runId,
                  worktreePath: checkpointWorktreePath,
                  turnIndex: locked.turnCount,
                }),
                now,
                now,
              );
          }
          break;
        }

        case "checkpoint":
          this.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ? AND status = 'checkpointing'`,
            )
            .run(now, locked.id);
          const cpJobInfo = this.coreDb.db
            .prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE run_id = ? AND state = 'checkpointing'")
            .run(now, params.runId);
          if (Number(cpJobInfo.changes) > 0) {
            const cleared = this.autoDismissPriorFailedJobsInTx({
              sessionId: locked.id,
              runId: params.runId,
              now,
            });
            if (cleared.dismissedCount > 0) {
              autoDismissed.push(cleared);
            }
          }
          published.push(
            this.appendEventInTx(locked.id, ev.turnIndex, params.generation, "checkpoint", ev, now),
          );
          break;

        case "error":
          this.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(now, locked.id);
          this.liveStepUsageBySession.delete(locked.id);
          this.coreDb.db
            .prepare("UPDATE jobs SET state = 'failed', error_text = ?, finished_at = ? WHERE run_id = ?")
            .run(ev.message, now, params.runId);
          this.coreDb.db
            .prepare("UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE run_id = ? AND effect_type = 'node.run_turn'")
            .run(ev.message, now, params.runId);
          published.push(
            this.appendEventInTx(locked.id, locked.turnCount, params.generation, "error", ev, now),
          );
          break;

        default:
          published.push(
            this.appendEventInTx(locked.id, locked.turnCount, params.generation, ev.type, ev, now),
          );
          break;
      }
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.emitJobsAutoDismissed(item);
    }

    return { accepted: true };
  }

  // ---------- L2 Approvals ----------

  public recordApprovalRequest(req: ApprovalRequest): boolean {
    const sess = this.getSession(req.sessionId);
    if (!sess || req.generation < sess.generation) return false;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare("UPDATE sessions SET status = 'awaiting_approval', updated_at = ? WHERE id = ?")
        .run(now, sess.id);
      this.coreDb.db
        .prepare("UPDATE jobs SET state = 'waiting_approval', last_activity_at = ? WHERE run_id = ?")
        .run(now, req.runId);
      published = this.appendEventInTx(
        sess.id,
        sess.turnCount,
        req.generation,
        "approval_req",
        req,
        now,
      );
    });
    if (published) this.eventBus.emitDurable(published);
    return true;
  }

  public resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
    reason?: string;
    dispatchToNode?: boolean;
  }): { generation: number; nodeId: string } {
    const sess = this.getSession(params.sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'awaiting_approval'")
        .run(now, sess.id);
      this.coreDb.db
        .prepare("UPDATE jobs SET state = 'running', last_activity_at = ? WHERE session_id = ? AND state = 'waiting_approval'")
        .run(now, sess.id);

      const resolution = {
        approvalId: params.approvalId,
        sessionId: sess.id,
        generation: sess.generation,
        decision: params.decision,
        resolvedBy: params.resolvedBy,
        reason: params.reason,
        resolvedAt: now,
      };
      published = this.appendEventInTx(
        sess.id,
        sess.turnCount,
        sess.generation,
        "approval_res",
        resolution,
        now,
      );

      if (params.dispatchToNode !== false) {
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'policy.approval_resolve', ?, ?, 'pending', ?, ?)`,
          )
          .run(effId, sess.id, sess.generation, sess.nodeId, JSON.stringify(resolution), now, now);
      }
    });

    if (published) this.eventBus.emitDurable(published);
    return { generation: sess.generation, nodeId: sess.nodeId };
  }

  // ---------- Model Switch & Rollback ----------

  public switchModel(params: {
    sessionId: string;
    provider?: string;
    model: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
  }): SessionRecord {
    const sess = this.getSession(params.sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    const nextProvider = params.provider ?? sess.provider;
    const providerChanged = nextProvider !== sess.provider;
    const modelChanged = params.model !== sess.model;
    const resolvedContextWindow =
      typeof params.contextWindowTokens === "number" &&
      Number.isFinite(params.contextWindowTokens) &&
      params.contextWindowTokens > 0
        ? Math.trunc(params.contextWindowTokens)
        : providerChanged || modelChanged
          ? resolveDefaultContextWindowTokens(nextProvider, params.model)
          : null;
    const nextGen = sess.generation + 1;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;

    this.coreDb.transaction(() => {
      // Switching across providers clears native_session_ref so next turn uses canonical handoff
      this.coreDb.db
        .prepare(
          `UPDATE sessions SET
             provider = ?,
             model = ?,
             effort = ?,
             context_window_tokens = COALESCE(?, context_window_tokens),
             native_session_ref = CASE WHEN ? THEN NULL ELSE native_session_ref END,
             generation = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextProvider,
          params.model,
          params.effort ?? sess.effort,
          resolvedContextWindow,
          providerChanged ? 1 : 0,
          nextGen,
          now,
          sess.id,
        );

      published = this.appendEventInTx(
        sess.id,
        sess.turnCount,
        nextGen,
        "model_switch",
        {
          type: "model_switch",
          fromProvider: sess.provider,
          toProvider: nextProvider,
          model: params.model,
          effort: params.effort ?? sess.effort,
        },
        now,
      );
    });

    if (published) this.eventBus.emitDurable(published);
    return this.getSession(sess.id)!;
  }

  /**
   * Read-only pre-flight check verifying that a session is eligible to roll back to `targetTurn`.
   * Reused both before external side effects (e.g. `worktree.restore`) and inside `prepareRollback`.
   */
  public assertCanRollback(sessionId: string, targetTurn: number): SessionRecord {
    const sess = this.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    if (sess.status === "closed" || sess.rolledOverTo !== null) {
      throw new GuardrailError(
        "SESSION_CLOSED",
        sess.rolledOverTo !== null
          ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo} and cannot be rolled back`
          : `Session ${sess.id} is closed and cannot be rolled back`,
      );
    }
    if (sess.status === "checkpointing") {
      throw new GuardrailError("CHECKPOINT_IN_PROGRESS", "Wait for active checkpoint barrier before rollback");
    }
    if (!Number.isInteger(targetTurn) || targetTurn < 0 || targetTurn > sess.turnCount) {
      throw new GuardrailError(
        "INVALID_ROLLBACK_TARGET",
        `targetTurn must be an integer between 0 and ${sess.turnCount} (got ${String(targetTurn)})`,
      );
    }
    return sess;
  }

  /**
   * Looks up the latest non-superseded Git checkpoint event recorded for `(sessionId, turnIndex)`.
   */
  public getLatestCheckpointForTurn(
    sessionId: string,
    turnIndex: number,
  ): { refName: string; commitOid?: string } | null {
    if (!Number.isInteger(turnIndex) || turnIndex < 0) return null;
    const row = this.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id = ? AND turn_index = ? AND kind = 'checkpoint' AND superseded = 0
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(sessionId, turnIndex) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as {
        refName?: unknown;
        commitOid?: unknown;
      };
      const refName = typeof parsed.refName === "string" ? parsed.refName.trim() : "";
      if (!refName) return null;
      const commitOid =
        typeof parsed.commitOid === "string" && parsed.commitOid.trim().length > 0
          ? parsed.commitOid.trim()
          : undefined;
      return commitOid ? { refName, commitOid } : { refName };
    } catch {
      return null;
    }
  }

  /**
   * Prepare session state for "Edit from here" rollback to turn N (including 0 for baseline).
   * Marks post-rollback events as superseded, removes their FTS5 entries, cancels active runs
   * (enqueuing a control-lane `node.cancel` when needed), retires stale outbox effects,
   * recomputes step_count/usage/plan projections, records a durable `rollback` event,
   * and increments generation so subsequent turns never collide with rolled-back turn indices.
   */
  public prepareRollback(params: {
    sessionId: string;
    targetTurn: number;
    supportsNativeRollback: boolean;
    refName?: string;
    restoredFiles?: number;
    removedExtraFiles?: string[];
    restoreSkippedReason?: RollbackSkipReason;
  }): SessionRecord {
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    let resolvedSessionId = params.sessionId;

    this.coreDb.transaction(() => {
      const sess = this.assertCanRollback(params.sessionId, params.targetTurn);
      resolvedSessionId = sess.id;
      const nextGen = sess.generation + 1;

      // Mark superseded events after targetTurn so continuing from a rolled-back turn never collides
      this.coreDb.db
        .prepare(
          `UPDATE session_events SET superseded = 1
           WHERE session_id = ? AND turn_index > ? AND superseded = 0`,
        )
        .run(sess.id, params.targetTurn);

      // Remove rolled-back turns from FTS5 index
      this.coreDb.db
        .prepare("DELETE FROM session_fts WHERE session_id = ? AND turn_index > ?")
        .run(sess.id, params.targetTurn);

      // Supersede any open browser_takeovers belonging to rolled-back turns (or unturned)
      this.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'superseded',
               resolved_by = COALESCE(resolved_by, 'system:rollback'),
               resolution_note = COALESCE(resolution_note, ?),
               updated_at = ?
           WHERE session_id = ?
             AND status IN ('waiting_human', 'in_progress')
             AND (turn_index IS NULL OR turn_index > ?)`,
        )
        .run(`Superseded by rollback to turn ${params.targetTurn}`, now, sess.id, params.targetTurn);

      // Supersede any pending decision_requests belonging to rolled-back turns (or unturned)
      this.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = 'superseded',
               answered_by = COALESCE(answered_by, 'system:rollback'),
               answered_at = COALESCE(answered_at, ?)
           WHERE session_id = ?
             AND status = 'pending'
             AND (turn_index IS NULL OR turn_index > ?)`,
        )
        .run(now, sess.id, params.targetTurn);

      // Detect whether an active run exists before cancelling jobs so we can emit a control-lane node.cancel
      const activeRunRow = this.coreDb.db
        .prepare(
          `SELECT 1 AS has_active FROM jobs
           WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled')
           LIMIT 1`,
        )
        .get(sess.id) as { has_active: number } | undefined;
      const hadActiveRun = Boolean(activeRunRow);

      // Cancel any in-flight, stalled, or interrupted_unknown jobs
      this.coreDb.db
        .prepare(
          `UPDATE jobs SET state = 'cancelled', error_text = 'rollback', finished_at = ?
           WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled', 'interrupted_unknown')`,
        )
        .run(now, sess.id);

      // Retire stale pending/inflight turn, approval, and checkpoint outbox effects
      this.coreDb.db
        .prepare(
          `UPDATE outbox_effects SET status = 'retired', last_error = 'rollback', updated_at = ?
           WHERE session_id = ?
             AND effect_type IN ('node.run_turn', 'policy.approval_resolve', 'git.checkpoint')
             AND status IN ('pending', 'inflight')`,
        )
        .run(now, sess.id);

      // If an active run was cancelled, enqueue a high-priority control-lane node.cancel in the same transaction
      if (hadActiveRun) {
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'node.cancel', ?, ?, 'pending', ?, ?)`,
          )
          .run(
            effId,
            sess.id,
            nextGen,
            sess.nodeId,
            JSON.stringify({ sessionId: sess.id, newGeneration: nextGen, reason: "rollback" }),
            now,
            now,
          );
      }

      // Restore latest_plan_json from the last non-superseded plan_update at or before targetTurn
      const lastPlanRow = this.coreDb.db
        .prepare(
          `SELECT turn_index, payload_json, created_at
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'plan_update'
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as
        | { turn_index: number; payload_json: string; created_at: number }
        | undefined;

      let restoredPlanJson: string | null = null;
      if (lastPlanRow) {
        try {
          const payload = JSON.parse(lastPlanRow.payload_json) as Record<string, unknown>;
          if (payload.removed !== true) {
            const candidate =
              payload.snapshot && typeof payload.snapshot === "object"
                ? payload.snapshot
                : {
                    ...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
                    entries: Array.isArray(payload.entries) ? payload.entries : [],
                    ...(typeof payload.markdown === "string" && payload.markdown.trim().length > 0
                      ? { markdown: payload.markdown.slice(0, 16_384) }
                      : {}),
                    source: payload.source === "tool" ? "tool" : "acp",
                    turnIndex: Number(lastPlanRow.turn_index),
                    updatedAt: Number(lastPlanRow.created_at),
                  };
            const parsedPlan = SessionPlanSnapshotSchema.safeParse(candidate);
            if (
              parsedPlan.success &&
              (parsedPlan.data.entries.length > 0 ||
                (parsedPlan.data.markdown && parsedPlan.data.markdown.trim().length > 0))
            ) {
              restoredPlanJson = JSON.stringify(parsedPlan.data);
            }
          }
        } catch {
          restoredPlanJson = null;
        }
      }

      // Restore last_turn_input_tokens, last_turn_context_tokens, and peak_context_tokens
      // from the last non-superseded usage event at or before targetTurn (resetting to 0 if none, e.g. Turn 0).
      const lastUsageRow = this.coreDb.db
        .prepare(
          `SELECT payload_json
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'usage'
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as { payload_json: string } | undefined;

      let restoredInputTokens = 0;
      let restoredContextTokens = 0;
      if (lastUsageRow) {
        try {
          const p = JSON.parse(lastUsageRow.payload_json) as {
            peakContextTokens?: unknown;
            inputTokens?: unknown;
            cachedTokens?: unknown;
            outputTokens?: unknown;
          };
          const rawInput =
            typeof p.inputTokens === "number" && Number.isFinite(p.inputTokens)
              ? Math.max(0, Math.trunc(p.inputTokens))
              : 0;
          const cached =
            typeof p.cachedTokens === "number" && Number.isFinite(p.cachedTokens)
              ? Math.max(0, Math.trunc(p.cachedTokens))
              : 0;
          const output =
            typeof p.outputTokens === "number" && Number.isFinite(p.outputTokens)
              ? Math.max(0, Math.trunc(p.outputTokens))
              : 0;
          const effectiveInput = cached > rawInput ? rawInput + cached : rawInput;
          restoredInputTokens = effectiveInput;
          if (
            typeof p.peakContextTokens === "number" &&
            Number.isFinite(p.peakContextTokens) &&
            p.peakContextTokens > 0
          ) {
            restoredContextTokens = Math.trunc(p.peakContextTokens);
          } else {
            restoredContextTokens = Math.max(0, Math.trunc(Math.max(0, effectiveInput - cached) + output));
          }
        } catch {
          restoredInputTokens = 0;
          restoredContextTokens = 0;
        }
      }

      // Recompute step_count from non-superseded tool_call events at or before targetTurn
      const stepCountRow = this.coreDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'tool_call'`,
        )
        .get(sess.id, params.targetTurn) as { cnt: number } | undefined;
      const restoredStepCount = Number(stepCountRow?.cnt ?? 0);

      this.coreDb.db
        .prepare(
          `UPDATE sessions SET
             turn_count = ?,
             step_count = ?,
             generation = ?,
             status = 'idle',
             native_session_ref = CASE WHEN ? THEN native_session_ref ELSE NULL END,
             latest_plan_json = ?,
             last_turn_input_tokens = ?,
             last_turn_context_tokens = ?,
             peak_context_tokens = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.targetTurn,
          restoredStepCount,
          nextGen,
          params.supportsNativeRollback ? 1 : 0,
          restoredPlanJson,
          restoredInputTokens,
          restoredContextTokens,
          restoredContextTokens,
          now,
          sess.id,
        );
      this.liveStepUsageBySession.delete(sess.id);

      const trimmedRefName = params.refName?.trim();
      published = this.appendEventInTx(
        sess.id,
        params.targetTurn,
        nextGen,
        "rollback",
        {
          targetTurnIndex: params.targetTurn,
          previousTurnCount: sess.turnCount,
          ...(trimmedRefName ? { refName: trimmedRefName } : {}),
          ...(params.restoreSkippedReason ? { restoreSkippedReason: params.restoreSkippedReason } : {}),
          ...(params.restoredFiles !== undefined ? { restoredFiles: params.restoredFiles } : {}),
          ...(params.removedExtraFiles !== undefined ? { removedExtraFiles: params.removedExtraFiles } : {}),
          supportsNativeRollback: params.supportsNativeRollback,
        },
        now,
      );
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return this.getSession(resolvedSessionId)!;
  }

  // ---------- Cascade Cancel ----------

  public cancelSessionTree(
    sessionId: string,
    reason = "user_cancelled",
  ): { cancelledSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const target = this.getSession(sessionId);
    if (!target) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);

    const now = Date.now();
    const cancelledSessionIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    const published: DurableEventBroadcast[] = [];

    this.coreDb.transaction(() => {
      // Collect target + all descendants in the same root tree
      const allInRoot = this.coreDb.db
        .prepare("SELECT id, parent_session_id, node_id, generation, turn_count FROM sessions WHERE root_session_id = ?")
        .all(target.rootSessionId) as Array<{
        id: string;
        parent_session_id: string | null;
        node_id: string;
        generation: number;
        turn_count: number;
      }>;

      const toCancel = new Set<string>([sessionId]);
      let added = true;
      while (added) {
        added = false;
        for (const s of allInRoot) {
          if (s.parent_session_id && toCancel.has(s.parent_session_id) && !toCancel.has(s.id)) {
            toCancel.add(s.id);
            added = true;
          }
        }
      }

      for (const s of allInRoot) {
        if (!toCancel.has(s.id)) continue;
        const nextGen = s.generation + 1;
        cancelledSessionIds.push(s.id);

        this.coreDb.db
          .prepare("UPDATE sessions SET generation = ?, status = 'idle', updated_at = ? WHERE id = ?")
          .run(nextGen, now, s.id);
        this.liveStepUsageBySession.delete(s.id);

        this.coreDb.db
          .prepare(
            `UPDATE jobs SET state = 'cancelled', error_text = ?, finished_at = ?
             WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled')`,
          )
          .run(reason, now, s.id);

        this.coreDb.db
          .prepare(
            `UPDATE outbox_effects SET status = 'retired', last_error = ?, updated_at = ?
             WHERE session_id = ? AND effect_type = 'node.run_turn' AND status IN ('pending', 'inflight')`,
          )
          .run(reason, now, s.id);

        this.coreDb.db
          .prepare(
            `UPDATE delegation_batches SET status = 'cancelled', updated_at = ?
             WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
          )
          .run(now, s.id);

        const openTakeovers = this.coreDb.db
          .prepare(
            `SELECT id, node_id, profile_id, lease_id, turn_index
             FROM browser_takeovers
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(s.id) as Array<{
          id: string;
          node_id: string;
          profile_id: string;
          lease_id: string | null;
          turn_index: number | null;
        }>;
        if (openTakeovers.length > 0) {
          this.coreDb.db
            .prepare(
              `UPDATE browser_takeovers
               SET status = 'cancelled',
                   resolved_by = 'system:session_cancel',
                   resolution_note = COALESCE(resolution_note, ?),
                   updated_at = ?
               WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
            )
            .run(reason, now, s.id);
          for (const tk of openTakeovers) {
            published.push(
              this.appendEventInTx(
                s.id,
                tk.turn_index ?? s.turn_count,
                nextGen,
                "browser_takeover_res",
                {
                  takeoverId: tk.id,
                  nodeId: tk.node_id,
                  profileId: tk.profile_id,
                  ...(tk.lease_id ? { leaseId: tk.lease_id } : {}),
                  status: "cancelled",
                  resolvedBy: "system:session_cancel",
                  resolutionNote: reason,
                },
                now,
              ),
            );
          }
        }

        const pendingDecisions = this.coreDb.db
          .prepare(
            `SELECT id, turn_index
             FROM decision_requests
             WHERE session_id = ? AND status = 'pending'
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(s.id) as Array<{ id: string; turn_index: number | null }>;
        if (pendingDecisions.length > 0) {
          this.coreDb.db
            .prepare(
              `UPDATE decision_requests
               SET status = 'superseded',
                   answered_by = 'system:session_cancel',
                   answered_at = ?
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, s.id);
          for (const pd of pendingDecisions) {
            published.push(
              this.appendEventInTx(
                s.id,
                pd.turn_index ?? s.turn_count,
                nextGen,
                "decision_dismissed",
                {
                  decisionId: pd.id,
                  status: "superseded",
                  answeredBy: "system:session_cancel",
                  reason,
                },
                now,
              ),
            );
          }
        }

        // Emit high-priority 'control' lane cancel effect
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'node.cancel', ?, ?, 'pending', ?, ?)`,
          )
          .run(
            effId,
            s.id,
            nextGen,
            s.node_id,
            JSON.stringify({ sessionId: s.id, newGeneration: nextGen, reason }),
            now,
            now,
          );

        published.push(
          this.appendEventInTx(s.id, s.turn_count, nextGen, "job_state", { state: "cancelled", reason }, now),
        );
      }

      // Advance any surviving parent delegation batches awaiting one of the cancelled child sessions
      const disruptionReason = reason.toLowerCase().includes("cancel") ? reason : `cancelled: ${reason}`;
      for (const cancelledId of cancelledSessionIds) {
        rawAffectedParents.push(
          ...this.advanceOpenBatchesForDisruptedChildInTx(cancelledId, disruptionReason, {
            excludeParentIds: toCancel,
          }),
        );
      }
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }

    return {
      cancelledSessionIds,
      affectedBatchParents: this.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  public getActiveRun(sessionId: string): {
    runId: string;
    jobId: string;
    nodeId: string;
    generation: number;
    state: string;
  } | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, run_id, node_id, generation, state FROM jobs
         WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | { id: string; run_id: string; node_id: string; generation: number; state: string }
      | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      jobId: row.id,
      nodeId: row.node_id,
      generation: row.generation,
      state: row.state,
    };
  }

  public recordSteerEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    mode: string;
    artifacts?: unknown[];
  }): DurableEventBroadcast | null {
    const sess = this.getSession(params.sessionId);
    if (!sess) return null;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    this.coreDb.transaction(() => {
      published = this.appendEventInTx(
        sess.id,
        sess.turnCount,
        params.generation,
        "user_steer",
        {
          runId: params.runId,
          text: params.text,
          mode: params.mode,
          ...(params.artifacts && params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
        },
        now,
      );
    });
    if (published) {
      this.eventBus.emitDurable(published);
    }
    return published;
  }

  /**
   * Appends a durable `error` event to a session inside a transaction and emits it on `eventBus`
   * so Hub-side orchestration failures (such as budget-blocked child wakeups) remain visible.
   */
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
    const sess = this.getSession(sessionId);
    if (!sess) return null;
    const now = Date.now();
    const turnIndex =
      typeof params.turnIndex === "number" && Number.isFinite(params.turnIndex) && params.turnIndex >= 0
        ? Math.trunc(params.turnIndex)
        : sess.turnCount;
    let published: DurableEventBroadcast | null = null;
    this.coreDb.transaction(() => {
      const locked = this.getSession(sessionId);
      if (!locked) return;
      published = this.appendEventInTx(
        locked.id,
        turnIndex,
        locked.generation,
        "error",
        {
          ...(params.meta ?? {}),
          type: "error",
          code: params.code,
          message: params.message,
          retryable: params.retryable ?? false,
        },
        now,
      );
    });
    if (published) {
      this.eventBus.emitDurable(published);
    }
    return published;
  }

  // ---------- Activity-based Stall Detection, Search, History & Compaction ----------

  public detectStalledJobs(staleThresholdMs = 180_000, now = Date.now()): string[] {
    const cutoff = now - staleThresholdMs;
    const stalled = this.coreDb.db
      .prepare("SELECT id FROM jobs WHERE state = 'running' AND last_activity_at < ?")
      .all(cutoff) as Array<{ id: string }>;

    if (stalled.length === 0) return [];

    this.coreDb.transaction(() => {
      const upd = this.coreDb.db.prepare("UPDATE jobs SET state = 'stalled' WHERE id = ?");
      for (const row of stalled) {
        upd.run(row.id);
      }
    });
    return stalled.map((r) => r.id);
  }

  public listSessionEvents(
    sessionId: string,
    limitOrOpts: number | ListSessionEventsOptions = 100,
    beforeSeqArg?: number,
  ): DurableEventBroadcast[] {
    const opts: ListSessionEventsOptions =
      typeof limitOrOpts === "number"
        ? {
            limit: limitOrOpts,
            ...(beforeSeqArg !== undefined && Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          }
        : {
            ...limitOrOpts,
            ...(limitOrOpts.beforeSeq === undefined &&
            beforeSeqArg !== undefined &&
            Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          };

    const clamp = (raw: number | undefined, fallback: number): number => {
      const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
      return Math.max(1, Math.min(2000, n));
    };

    const supersededFilter = opts.includeSuperseded ? "" : " AND superseded = 0";

    type EventRow = {
      seq: number;
      event_id: string;
      session_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
      created_at: number;
    };

    let rows: EventRow[];
    if (opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
      const lim = clamp(opts.limit ?? opts.tail, 100);
      rows = (
        this.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ? AND seq < ?${supersededFilter} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, Math.trunc(opts.beforeSeq), lim) as EventRow[]
      ).reverse();
    } else if (opts.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      const lim = clamp(opts.limit, 100);
      rows = this.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ? AND seq > ?${supersededFilter} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, Math.trunc(opts.afterSeq), lim) as EventRow[];
    } else if (opts.tail !== undefined && Number.isFinite(opts.tail)) {
      const lim = clamp(opts.tail, 100);
      rows = (
        this.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ?${supersededFilter} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, lim) as EventRow[]
      ).reverse();
    } else {
      const lim = clamp(opts.limit, 100);
      rows = this.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ?${supersededFilter} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, lim) as EventRow[];
    }

    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      generation: r.generation,
      kind: r.kind,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));
  }

  public countSessionEventsBefore(
    sessionId: string,
    beforeSeq: number,
    opts?: { includeSuperseded?: boolean },
  ): number {
    if (!Number.isFinite(beforeSeq)) return 0;
    const supersededFilter = opts?.includeSuperseded ? "" : " AND superseded = 0";
    const row = this.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND seq < ?${supersededFilter}`,
      )
      .get(sessionId, Math.trunc(beforeSeq)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private buildBoundaryAwareSnippet(content: string, tokens: string[], radius = 64): string {
    const compact = content.replace(/\s+/g, " ").trim();
    if (!compact) return "";

    const cleanTokens = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))].sort(
      (a, b) => b.length - a.length,
    );
    const isAsciiWord = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9_-]/.test(ch));
    const isCjk = (ch: string | undefined): boolean =>
      Boolean(ch && /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch));
    const isBoundary = (ch: string | undefined): boolean =>
      Boolean(ch && /[\s，。！？；：、,.!?;:()（）【】[\]《》「」『』—/|]/.test(ch));

    const lowerCompact = compact.toLowerCase();
    let bestIdx = -1;
    let bestLen = 0;
    for (const tok of cleanTokens) {
      const idx = lowerCompact.indexOf(tok.toLowerCase());
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestLen = tok.length;
      }
    }

    let start: number;
    let end: number;
    if (bestIdx < 0) {
      start = 0;
      end = Math.min(compact.length, radius * 2);
      if (end < compact.length && isAsciiWord(compact[end - 1]) && isAsciiWord(compact[end])) {
        const limit = Math.min(compact.length, end + 32);
        while (end < limit && isAsciiWord(compact[end])) end += 1;
      }
    } else {
      start = Math.max(0, bestIdx - radius);
      end = Math.min(compact.length, bestIdx + bestLen + radius);

      // Expand start left so we NEVER slice inside an ASCII word/identifier
      if (start > 0 && isAsciiWord(compact[start - 1]) && isAsciiWord(compact[start])) {
        const floor = Math.max(0, start - 32);
        while (start > floor && isAsciiWord(compact[start - 1])) start -= 1;
      } else if (start > 0 && isCjk(compact[start])) {
        // For CJK text, snap outward (up to 16 chars left) to a natural punctuation/whitespace boundary
        const floor = Math.max(0, start - 16);
        let found = -1;
        for (let i = start - 1; i >= floor; i -= 1) {
          if (isBoundary(compact[i])) {
            found = i + 1;
            break;
          }
        }
        if (found >= 0) {
          start = found;
        }
      }

      // Expand end right so we NEVER slice inside an ASCII word/identifier
      if (end < compact.length && isAsciiWord(compact[end - 1]) && isAsciiWord(compact[end])) {
        const ceil = Math.min(compact.length, end + 32);
        while (end < ceil && isAsciiWord(compact[end])) end += 1;
      } else if (end < compact.length && isCjk(compact[end - 1])) {
        // For CJK text, expand up to 16 chars right to reach natural punctuation/whitespace
        const ceil = Math.min(compact.length, end + 16);
        for (let i = end; i < ceil; i += 1) {
          if (isBoundary(compact[i])) {
            end = compact[i] === " " ? i : i + 1;
            break;
          }
        }
      }
    }

    const prefix = start > 0 ? "…" : "";
    const suffix = end < compact.length ? "…" : "";
    let slice = compact.slice(start, end).trim();

    if (cleanTokens.length > 0 && bestIdx >= 0) {
      const escaped = cleanTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const highlightRe = new RegExp(escaped.join("|"), "gi");
      slice = slice.replace(highlightRe, (m) => `<mark>${m}</mark>`);
    }

    return `${prefix}${slice}${suffix}`;
  }

  /**
   * Bilingual Chinese + code search using SQLite FTS5 (trigram >=3 chars) with automatic
   * parameterized LIKE fallback (short queries or FTS5 syntax errors) and boundary-aware snippets,
   * deduplicating by sessionId (keeping best match per session).
   */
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
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const fetchLimit = Math.max(safeLimit * 6, 100);

    type RawSearchRow = {
      session_id: string;
      bot_id: string;
      turn_index: number;
      role: string;
      content: string;
      session_title: string | null;
    };

    const extraConditions: string[] = [];
    const extraParams: Array<string | number> = [];
    if (opts?.botId !== undefined) {
      extraConditions.push("s.bot_id = ?");
      extraParams.push(opts.botId);
    }
    if (opts?.workstreamId !== undefined) {
      extraConditions.push("s.workstream_id = ?");
      extraParams.push(opts.workstreamId);
    }
    if (opts?.rootSessionId !== undefined) {
      extraConditions.push("s.root_session_id = ?");
      extraParams.push(opts.rootSessionId);
    }
    if (opts?.includeArchived === false) {
      extraConditions.push("s.archived = 0");
    }
    const extraWhereSql = extraConditions.length > 0 ? ` AND ${extraConditions.join(" AND ")}` : "";

    const runLikeSearch = (): RawSearchRow[] =>
      this.coreDb.db
        .prepare(
          `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                  session_fts.role, session_fts.content,
                  s.title AS session_title
           FROM session_fts
           JOIN sessions s ON s.id = session_fts.session_id
           WHERE session_fts.content LIKE ? ESCAPE '\\'${extraWhereSql}
           ORDER BY s.updated_at DESC
           LIMIT ?`,
        )
        .all(`%${escapeSqlLike(trimmed)}%`, ...extraParams, fetchLimit) as RawSearchRow[];

    let rows: RawSearchRow[];
    if ([...trimmed].length >= 3) {
      try {
        rows = this.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE session_fts MATCH ?${extraWhereSql}
             ORDER BY bm25(session_fts) ASC
             LIMIT ?`,
          )
          .all(`"${trimmed.replaceAll('"', '""')}"`, ...extraParams, fetchLimit) as RawSearchRow[];
      } catch {
        rows = runLikeSearch();
      }
    } else {
      rows = runLikeSearch();
    }

    const snippetTokens = [trimmed, ...trimmed.split(/\s+/).filter(Boolean)].slice(0, 16);
    const deduped: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();
    for (const r of rows) {
      if (seenSessions.has(r.session_id)) continue;
      seenSessions.add(r.session_id);
      const rawSnippet = this.buildBoundaryAwareSnippet(r.content, snippetTokens);
      deduped.push({
        sessionId: r.session_id,
        botId: r.bot_id,
        sessionTitle: r.session_title ?? null,
        turnIndex: Number(r.turn_index),
        role: r.role,
        snippet: rawSnippet,
        content: r.content,
      });
      if (deduped.length >= safeLimit) break;
    }

    return deduped;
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
    return this.searchHistory(sanitizeSearchQuery(query), limit, opts);
  }

  /**
   * 30-day cold compaction: shrinks oversized tool_result payloads on closed sessions to keep SQLite compact.
   */
  public compactColdToolResults(olderThanMs = 30 * 24 * 60 * 60 * 1000, now = Date.now()): number {
    const cutoff = now - olderThanMs;
    const rows = this.coreDb.db
      .prepare(
        `SELECT e.seq, e.payload_json
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE s.status = 'closed' AND e.kind = 'tool_result' AND e.created_at < ?
           AND length(e.payload_json) > 512`,
      )
      .all(cutoff) as Array<{ seq: number; payload_json: string }>;

    if (rows.length === 0) return 0;

    this.coreDb.transaction(() => {
      const upd = this.coreDb.db.prepare("UPDATE session_events SET payload_json = ? WHERE seq = ?");
      for (const r of rows) {
        const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
        const outputStr = typeof parsed.output === "string" ? parsed.output : "";
        upd.run(
          JSON.stringify({
            ...parsed,
            output: `${outputStr.slice(0, 200)}...[compacted ${outputStr.length} chars]`,
            compacted: true,
          }),
          r.seq,
        );
      }
    });

    return rows.length;
  }

  // ---------- Phase 2: Channel Ingress, Bindings, Outbound, Skill Drafts & Cron ----------

  /**
   * Atomically claims `(channelId, idempotencyKey)` in `mutation_receipts`.
   * Returns `true` if already delivered (duplicate), `false` on first delivery.
   */
  public claimChannelIdempotency(channelId: string, idempotencyKey: string): boolean {
    const callerId = `channel_ingress:${channelId}`;
    const now = Date.now();
    return this.coreDb.transaction(() => {
      const existing = this.coreDb.db
        .prepare("SELECT 1 FROM mutation_receipts WHERE caller_id = ? AND request_id = ?")
        .get(callerId, idempotencyKey);
      if (existing) return true;
      this.coreDb.db
        .prepare(
          `INSERT INTO mutation_receipts (caller_id, request_id, method, payload_hash, state, receipt_json, created_at)
           VALUES (?, ?, 'channel.inbound', ?, 'completed', '{}', ?)`,
        )
        .run(callerId, idempotencyKey, sha256Json({ channelId, idempotencyKey }), now);
      return false;
    });
  }

  public getChannelBinding(channelId: string, externalKey: string): ChannelBindingRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE channel_id = ? AND external_key = ?")
      .get(channelId, externalKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    };
  }

  public upsertChannelBinding(
    channelId: string,
    externalKey: string,
    sessionId: string,
    meta: Record<string, unknown> = {},
  ): ChannelBindingRecord {
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `INSERT INTO channel_bindings (channel_id, external_key, session_id, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, external_key) DO UPDATE SET
           session_id = excluded.session_id,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(channelId, externalKey, sessionId, JSON.stringify(meta), now);
    return { channelId, externalKey, sessionId, meta, updatedAt: now };
  }

  public listChannelBindingsBySession(sessionId: string): ChannelBindingRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE session_id = ? ORDER BY updated_at DESC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  public listChannelBindingsByChannel(channelId: string): ChannelBindingRecord[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE channel_id = ? ORDER BY updated_at DESC")
      .all(channelId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  public enqueueChannelOutbound(
    sessionId: string,
    channelId: string,
    generation: number,
    response: OutboundResponse,
  ): string {
    const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
         VALUES (?, 'channel', ?, ?, 'channel.send', ?, ?, 'pending', ?, ?)`,
      )
      .run(effId, sessionId, generation, channelId, JSON.stringify(response), now, now);
    return effId;
  }

  /**
   * Returns the active turn's effective permission level (bound to the currently executing job
   * so a later queued owner `L1` message can NEVER escalate an in-flight non-owner `L0` turn),
   * falling back to the oldest queued job, latest `user_msg`, or the session's Bot policy.
   */
  public getSessionEffectivePermission(sessionId: string): PermissionLevel {
    const activeJob = this.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state IN ('running', 'waiting_approval')
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (
      activeJob?.permission_level === "L0" ||
      activeJob?.permission_level === "L1" ||
      activeJob?.permission_level === "L2"
    ) {
      return activeJob.permission_level;
    }

    const queuedJob = this.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state = 'queued'
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (
      queuedJob?.permission_level === "L0" ||
      queuedJob?.permission_level === "L1" ||
      queuedJob?.permission_level === "L2"
    ) {
      return queuedJob.permission_level;
    }

    const row = this.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind = 'user_msg'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { payload_json: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.payload_json) as { permissionLevel?: PermissionLevel };
      if (parsed.permissionLevel === "L0" || parsed.permissionLevel === "L1" || parsed.permissionLevel === "L2") {
        return parsed.permissionLevel;
      }
    }
    const sess = this.getSession(sessionId);
    const bot = sess ? this.getBot(sess.botId) : null;
    return bot?.permissionPolicy ?? "L0";
  }

  // ---------- Skill Drafts (Knowledge Self-Evolution Queue) ----------

  public createSkillDraft(params: {
    id?: string;
    kind: SkillDraftKind;
    sourceSession: string;
    title: string;
    contentMd: string;
  }): SkillDraft {
    const id = params.id ?? `draft_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const now = Date.now();
    this.coreDb.db
      .prepare(
        `INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'proposed', ?)`,
      )
      .run(id, params.kind, params.sourceSession, params.title, params.contentMd, now);
    return {
      id,
      kind: params.kind,
      sourceSession: params.sourceSession,
      title: params.title,
      contentMd: params.contentMd,
      status: "proposed",
      createdAt: now,
      reviewedAt: null,
    };
  }

  public getSkillDraft(id: string): SkillDraft | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM skill_drafts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSkillDraftRow(row) : null;
  }

  public listSkillDrafts(status?: SkillDraftStatus): SkillDraft[] {
    const rows = status
      ? (this.coreDb.db
          .prepare("SELECT * FROM skill_drafts WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Array<Record<string, unknown>>)
      : (this.coreDb.db
          .prepare("SELECT * FROM skill_drafts ORDER BY created_at DESC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSkillDraftRow(r));
  }

  public updateSkillDraftStatus(id: string, status: SkillDraftStatus): SkillDraft | null {
    const now = Date.now();
    this.coreDb.db
      .prepare("UPDATE skill_drafts SET status = ?, reviewed_at = ? WHERE id = ?")
      .run(status, now, id);
    return this.getSkillDraft(id);
  }

  // ---------- Hub Cron Jobs (Recurring & One-Shot Delayed Wakeups) ----------

  private mapCronJobRow(r: Record<string, unknown>): CronJob {
    const scheduleMode: CronScheduleMode = r.schedule_mode === "once" ? "once" : "recurring";
    return {
      id: String(r.id),
      name: String(r.name),
      scheduleMode,
      cronExpr: String(r.cron_expression ?? ""),
      timezone: (r.timezone as string | null) ?? undefined,
      runAt: r.run_at !== null && r.run_at !== undefined ? Number(r.run_at) : null,
      autoDelete: Number(r.auto_delete ?? 0) === 1,
      firedAt: r.fired_at !== null && r.fired_at !== undefined ? Number(r.fired_at) : null,
      kind: r.kind as CronJob["kind"],
      botId: (r.bot_id as string | null) ?? undefined,
      sessionId: (r.session_id as string | null) ?? undefined,
      cwd: (r.cwd as string | null) ?? undefined,
      prompt: (r.prompt as string | null) ?? undefined,
      enabled: Number(r.enabled) === 1,
      lastRunAt: (r.last_run_at as number | null) ?? null,
      createdAt: Number(r.created_at),
    };
  }

  public countPendingOneShotWakeups(filter: { sessionId?: string; botId?: string }): number {
    const conditions: string[] = ["schedule_mode = 'once'", "enabled = 1", "fired_at IS NULL"];
    const args: Array<string | number> = [];
    if (filter.sessionId) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter.botId) {
      conditions.push("bot_id = ?");
      args.push(filter.botId);
    }
    const row = this.coreDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM cron_jobs WHERE ${conditions.join(" AND ")}`)
      .get(...args) as { cnt: number };
    return Number(row?.cnt ?? 0);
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
    const rawMode = params.scheduleMode ?? params.mode ?? "recurring";
    const parsedMode = CronScheduleModeSchema.safeParse(rawMode);
    if (!parsedMode.success) {
      throw new GuardrailError("INVALID_SCHEDULE_MODE", `Invalid schedule mode: "${String(rawMode)}"`);
    }
    const scheduleMode = parsedMode.data;
    const now = Date.now();
    const kind: CronJob["kind"] = params.kind ?? (scheduleMode === "once" ? "turn" : "turn");

    let normalizedCronExpr = (params.cronExpr ?? "").trim();
    let normalizedTimezone: string | undefined;
    let normalizedRunAt: number | null = null;

    if (scheduleMode === "recurring") {
      if (!normalizedCronExpr) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          "Recurring cron jobs require a valid 5-field cronExpr",
        );
      }
      try {
        validateCronExpression(normalizedCronExpr);
      } catch (err) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          err instanceof Error ? err.message : String(err),
        );
      }
      if (params.timezone !== undefined && params.timezone.trim()) {
        try {
          normalizedTimezone = validateCronTimezone(params.timezone);
        } catch (err) {
          throw new GuardrailError(
            "INVALID_TIMEZONE",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    } else {
      // One-shot delayed wakeup: requires future runAt; cronExpr may be empty or "@once"
      if (
        typeof params.runAt !== "number" ||
        !Number.isFinite(params.runAt) ||
        Math.trunc(params.runAt) <= now
      ) {
        throw new GuardrailError(
          "INVALID_RUN_AT",
          `One-shot wakeup requires a future runAt epoch timestamp (> ${now})`,
        );
      }
      normalizedRunAt = Math.trunc(params.runAt);
      if (normalizedCronExpr && normalizedCronExpr !== "@once") {
        // Ignore arbitrary cron expression or normalize sentinel cleanly
        normalizedCronExpr = "@once";
      }
      if (params.sessionId) {
        const activeCount = this.countPendingOneShotWakeups({ sessionId: params.sessionId });
        if (activeCount >= MAX_PENDING_WAKEUPS_PER_SESSION) {
          throw new GuardrailError(
            "WAKEUP_LIMIT_EXCEEDED",
            `Session ${params.sessionId} reached maximum pending one-shot wakeups (${MAX_PENDING_WAKEUPS_PER_SESSION})`,
          );
        }
      }
    }

    const id =
      params.id ??
      `${scheduleMode === "once" ? "wkp" : "cron"}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const enabled = params.enabled ?? true;
    const autoDelete = Boolean(params.autoDelete);

    this.coreDb.db
      .prepare(
        `INSERT INTO cron_jobs (
           id, name, schedule_mode, cron_expression, timezone, run_at, auto_delete, fired_at,
           kind, bot_id, session_id, cwd, prompt, enabled, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.name,
        scheduleMode,
        normalizedCronExpr,
        normalizedTimezone ?? null,
        normalizedRunAt,
        autoDelete ? 1 : 0,
        kind,
        params.botId ?? null,
        params.sessionId ?? null,
        params.cwd ?? null,
        params.prompt ?? null,
        enabled ? 1 : 0,
        now,
      );
    return this.getCronJob(id)!;
  }

  public getCronJob(id: string): CronJob | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM cron_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCronJobRow(row) : null;
  }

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
    const existing = this.getCronJob(id);
    if (!existing) return null;

    let nextCronExpr = existing.cronExpr;
    if (patch.cronExpr !== undefined && existing.scheduleMode === "recurring") {
      try {
        validateCronExpression(patch.cronExpr);
      } catch (err) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          err instanceof Error ? err.message : String(err),
        );
      }
      nextCronExpr = patch.cronExpr.trim();
    }

    let nextRunAt: number | null = existing.runAt ?? null;
    if (patch.runAt !== undefined && existing.scheduleMode === "once") {
      if (
        typeof patch.runAt !== "number" ||
        !Number.isFinite(patch.runAt) ||
        Math.trunc(patch.runAt) <= Date.now()
      ) {
        throw new GuardrailError("INVALID_RUN_AT", "One-shot wakeup runAt must be a future epoch timestamp");
      }
      nextRunAt = Math.trunc(patch.runAt);
    }

    let nextTimezone: string | null = existing.timezone ?? null;
    if (patch.timezone !== undefined) {
      if (patch.timezone === null || patch.timezone.trim() === "") {
        nextTimezone = null;
      } else {
        try {
          nextTimezone = validateCronTimezone(patch.timezone);
        } catch (err) {
          throw new GuardrailError(
            "INVALID_TIMEZONE",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextAutoDelete = patch.autoDelete !== undefined ? patch.autoDelete : existing.autoDelete;
    const nextPrompt = patch.prompt !== undefined ? patch.prompt : (existing.prompt ?? null);
    const nextCwd = patch.cwd !== undefined ? patch.cwd : (existing.cwd ?? null);
    const nextBotId = patch.botId !== undefined ? patch.botId : (existing.botId ?? null);
    const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : (existing.sessionId ?? null);

    this.coreDb.db
      .prepare(
        `UPDATE cron_jobs SET
           name = ?,
           cron_expression = ?,
           timezone = ?,
           run_at = ?,
           auto_delete = ?,
           bot_id = ?,
           session_id = ?,
           cwd = ?,
           prompt = ?,
           enabled = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextCronExpr,
        nextTimezone,
        nextRunAt,
        nextAutoDelete ? 1 : 0,
        nextBotId,
        nextSessionId,
        nextCwd,
        nextPrompt,
        nextEnabled ? 1 : 0,
        id,
      );

    return this.getCronJob(id);
  }

  public listCronJobs(filter?: {
    scheduleMode?: CronScheduleMode;
    sessionId?: string;
    botId?: string;
    activeOnly?: boolean;
  }): CronJob[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.scheduleMode) {
      conditions.push("schedule_mode = ?");
      args.push(filter.scheduleMode);
    }
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.botId) {
      conditions.push("bot_id = ?");
      args.push(filter.botId);
    }
    if (filter?.activeOnly) {
      conditions.push("enabled = 1");
      conditions.push("fired_at IS NULL");
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.coreDb.db
      .prepare(`SELECT * FROM cron_jobs ${whereClause} ORDER BY created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCronJobRow(r));
  }

  /**
   * Atomically claims a due `schedule_mode = 'once'` job before turn dispatch so concurrent
   * ticks or restarts can NEVER double-fire a one-shot wakeup.
   */
  public claimOneShotCronJob(id: string, now = Date.now()): boolean {
    return this.coreDb.transaction(() => {
      const row = this.coreDb.db
        .prepare(
          `SELECT auto_delete FROM cron_jobs
           WHERE id = ?
             AND schedule_mode = 'once'
             AND enabled = 1
             AND fired_at IS NULL
             AND run_at IS NOT NULL
             AND run_at <= ?`,
        )
        .get(id, now) as { auto_delete: number } | undefined;
      if (!row) return false;
      if (Number(row.auto_delete) === 1) {
        const info = this.coreDb.db
          .prepare(
            `DELETE FROM cron_jobs
             WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
          )
          .run(id);
        return Number(info.changes) > 0;
      }
      const info = this.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 0, fired_at = ?, last_run_at = ?
           WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
        )
        .run(now, now, id);
      return Number(info.changes) > 0;
    });
  }

  public cancelOneShotWakeup(
    id: string,
    scope?: { sessionId?: string; botId?: string },
  ): { cancelled: boolean; alreadyFired?: boolean; job: CronJob } {
    return this.coreDb.transaction(() => {
      const existing = this.getCronJob(id);
      if (!existing || existing.scheduleMode !== "once") {
        throw new GuardrailError("WAKEUP_NOT_FOUND", `Unknown one-shot wakeup: "${id}"`);
      }
      if (scope?.sessionId || scope?.botId) {
        const sameSession = Boolean(scope.sessionId && existing.sessionId === scope.sessionId);
        const sameBot = Boolean(scope.botId && existing.botId === scope.botId);
        if (!sameSession && !sameBot) {
          throw new GuardrailError(
            "FORBIDDEN_WAKEUP_SCOPE",
            `One-shot wakeup "${id}" does not belong to the caller's session or bot`,
          );
        }
      }
      if (existing.firedAt !== null && existing.firedAt !== undefined) {
        return { cancelled: false, alreadyFired: true, job: existing };
      }
      if (!existing.enabled) {
        return { cancelled: false, job: existing };
      }
      const info = this.coreDb.db
        .prepare(
          `UPDATE cron_jobs SET enabled = 0
           WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
        )
        .run(id);
      return { cancelled: Number(info.changes) > 0, job: this.getCronJob(id)! };
    });
  }

  public setCronJobEnabled(id: string, enabled: boolean): boolean {
    const info = this.coreDb.db
      .prepare("UPDATE cron_jobs SET enabled = ? WHERE id = ?")
      .run(enabled ? 1 : 0, id);
    return Number(info.changes) > 0;
  }

  public markCronJobRan(id: string, now = Date.now()): void {
    this.coreDb.db.prepare("UPDATE cron_jobs SET last_run_at = ? WHERE id = ?").run(now, id);
  }

  public deleteCronJob(id: string): boolean {
    const info = this.coreDb.db.prepare("DELETE FROM cron_jobs WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  // ---------- Task Trace, Workstream Trace & Rollover Chain Queries ----------

  private orderLaneSessions(laneSessions: SessionRecord[]): SessionRecord[] {
    if (laneSessions.length <= 1) return [...laneSessions];
    const byId = new Map(laneSessions.map((s) => [s.id, s]));
    const incoming = new Map<string, number>();
    for (const s of laneSessions) incoming.set(s.id, 0);
    for (const s of laneSessions) {
      const nextId = s.rolledOverTo?.trim();
      if (nextId && nextId !== s.id && byId.has(nextId)) {
        incoming.set(nextId, (incoming.get(nextId) ?? 0) + 1);
      }
    }

    const sortByTime = (a: SessionRecord, b: SessionRecord) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);

    const heads = laneSessions.filter((s) => (incoming.get(s.id) ?? 0) === 0).sort(sortByTime);
    const ordered: SessionRecord[] = [];
    const visited = new Set<string>();

    const walkFrom = (start: SessionRecord): void => {
      let cur: SessionRecord | undefined = start;
      while (cur && !visited.has(cur.id)) {
        visited.add(cur.id);
        ordered.push(cur);
        const nextId: string | undefined = cur.rolledOverTo?.trim();
        cur = nextId && nextId !== cur.id ? byId.get(nextId) : undefined;
      }
    };

    for (const head of heads) walkFrom(head);
    const remaining = laneSessions.filter((s) => !visited.has(s.id)).sort(sortByTime);
    for (const rem of remaining) walkFrom(rem);
    return ordered;
  }

  /**
   * Returns the complete ordered rollover generation chain (`Gen#1 .. Gen#N`) for any session
   * in a logical lane, enriched with per-generation token quadrants, peak context occupancy,
   * rollover reason, and Continuity Brief.
   */
  public getSessionRolloverChain(sessionId: string): RolloverChainResponse {
    const current = this.getSession(sessionId);
    if (!current) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    const logicalLaneId = current.logicalLaneId || current.id;
    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM sessions
         WHERE logical_lane_id = ? OR id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(logicalLaneId, logicalLaneId) as Array<Record<string, unknown>>;

    const laneMap = new Map<string, SessionRecord>();
    for (const row of rows) {
      const s = this.mapSessionRow(row);
      laneMap.set(s.id, s);
    }
    if (!laneMap.has(current.id)) {
      laneMap.set(current.id, current);
    }

    // Cycle-safely pull any linked rollover predecessor/successor if a legacy row lacked logical_lane_id
    const queue = [...laneMap.keys()];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const sess = laneMap.get(id)!;
      const nextId = sess.rolledOverTo?.trim();
      if (nextId && !laneMap.has(nextId)) {
        const nextSess = this.getSession(nextId);
        if (nextSess) {
          laneMap.set(nextSess.id, nextSess);
          queue.push(nextSess.id);
        }
      }
      const prevRows = this.coreDb.db
        .prepare("SELECT * FROM sessions WHERE rolled_over_to = ?")
        .all(id) as Array<Record<string, unknown>>;
      for (const prevRow of prevRows) {
        const prevSess = this.mapSessionRow(prevRow);
        if (!laneMap.has(prevSess.id)) {
          laneMap.set(prevSess.id, prevSess);
          queue.push(prevSess.id);
        }
      }
    }

    const ordered = this.orderLaneSessions([...laneMap.values()]);
    const ids = ordered.map((s) => s.id);
    const placeholders = ids.map(() => "?").join(", ");
    const rolloverMetaBySession = new Map<
      string,
      { reason: string | null; continuityBrief: string | null; createdAt: number }
    >();

    if (ids.length > 0) {
      const roRows = this.coreDb.db
        .prepare(
          `SELECT session_id, payload_json, created_at
           FROM session_events
           WHERE session_id IN (${placeholders}) AND kind = 'session_rolled_over' AND superseded = 0
           ORDER BY seq DESC`,
        )
        .all(...ids) as Array<{ session_id: string; payload_json: string; created_at: number }>;
      for (const r of roRows) {
        if (rolloverMetaBySession.has(r.session_id)) continue;
        try {
          const p = JSON.parse(r.payload_json) as {
            rolloverReason?: unknown;
            reason?: unknown;
            continuityBrief?: unknown;
          };
          const reason =
            typeof p.rolloverReason === "string" && p.rolloverReason.trim().length > 0
              ? p.rolloverReason.trim()
              : typeof p.reason === "string" && p.reason.trim().length > 0
                ? p.reason.trim()
                : null;
          const continuityBrief =
            typeof p.continuityBrief === "string" && p.continuityBrief.trim().length > 0
              ? p.continuityBrief
              : null;
          rolloverMetaBySession.set(r.session_id, {
            reason,
            continuityBrief,
            createdAt: Number(r.created_at),
          });
        } catch {
          rolloverMetaBySession.set(r.session_id, {
            reason: null,
            continuityBrief: null,
            createdAt: Number(r.created_at),
          });
        }
      }
    }

    const generations: RolloverChainGeneration[] = ordered.map((s, idx) => {
      const live = this.liveStepUsageBySession.get(s.id);
      const tokens = computeTokenQuadrant({
        inputTokens: s.totalInputTokens + (live?.inputTokens ?? 0),
        cachedTokens: s.totalCachedTokens + (live?.cachedTokens ?? 0),
        outputTokens: s.totalOutputTokens + (live?.outputTokens ?? 0),
      });
      const basePeak = s.peakContextTokens > 0 ? s.peakContextTokens : Math.max(0, s.lastTurnContextTokens ?? 0);
      const peakContextTokens = Math.max(basePeak, live?.currentContextTokens ?? 0, live?.peakContextTokens ?? 0);
      const roMeta = rolloverMetaBySession.get(s.id);
      return {
        generationIndex: idx + 1,
        sessionId: s.id,
        botId: s.botId,
        nodeId: s.nodeId,
        edgeKind: s.edgeKind,
        title: s.title,
        status: s.status,
        provider: s.provider,
        model: s.model,
        turnCount: s.turnCount,
        stepCount: s.stepCount,
        tokens,
        peakContextTokens,
        contextWindowTokens: this.resolveEffectiveContextWindowTokens(s),
        rolledOverTo: s.rolledOverTo,
        rolloverReason: roMeta?.reason ?? null,
        continuityBrief: roMeta?.continuityBrief ?? s.continuityBrief ?? null,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        closedAt: roMeta?.createdAt ?? (s.status === "closed" ? s.updatedAt : null),
      };
    });

    return {
      logicalLaneId: ordered[0]?.logicalLaneId || logicalLaneId,
      currentSessionId: current.id,
      latestSessionId: generations[generations.length - 1]?.sessionId ?? current.id,
      rolloverCount: Math.max(0, generations.length - 1),
      generations,
    };
  }

  private resolveEffectiveSessionStatus(sessions: TaskTraceSession[]): SessionStatus {
    const priority: SessionStatus[] = [
      "awaiting_approval",
      "running",
      "checkpointing",
      "interrupted_unknown",
      "paused",
      "idle",
      "closed",
    ];
    for (const p of priority) {
      if (sessions.some((s) => s.status === p)) return p;
    }
    return sessions[sessions.length - 1]?.status ?? "idle";
  }

  private buildTraceForSessions(params: {
    rootSessionId: string;
    workstreamId?: string;
    rootSessionIds?: string[];
    sessions: SessionRecord[];
    now?: number;
  }): TaskTraceResponse {
    const now = params.now ?? Date.now();
    const zeroTokens: TokenQuadrant = {
      grossInput: 0,
      cachedInput: 0,
      uncachedInput: 0,
      output: 0,
      weightedCostUnits: 0,
    };

    if (params.sessions.length === 0) {
      return {
        rootSessionId: params.rootSessionId,
        ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
        ...(params.rootSessionIds ? { rootSessionIds: params.rootSessionIds } : {}),
        generatedAt: now,
        summary: {
          botCount: 0,
          sessionCount: 0,
          delegationCount: 0,
          rolloverCount: 0,
          stepCount: 0,
          llmMs: 0,
          toolMs: 0,
          approvalWaitMs: 0,
          tokens: zeroTokens,
        },
        bots: [],
        edges: [],
        anomalies: [],
      };
    }

    const sessions = [...params.sessions].sort((a, b) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id),
    );
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const sessionIds = sessions.map((s) => s.id);
    const placeholders = sessionIds.map(() => "?").join(", ");

    // Assign generationIndex per logical lane using rollover chain ordering
    const sessionsByLane = new Map<string, SessionRecord[]>();
    for (const s of sessions) {
      const laneId = s.logicalLaneId || s.id;
      const list = sessionsByLane.get(laneId) ?? [];
      list.push(s);
      sessionsByLane.set(laneId, list);
    }
    const genIndexBySessionId = new Map<string, number>();
    const orderedLaneSessions = new Map<string, SessionRecord[]>();
    for (const [laneId, laneList] of sessionsByLane) {
      const ordered = this.orderLaneSessions(laneList);
      orderedLaneSessions.set(laneId, ordered);
      ordered.forEach((s, idx) => genIndexBySessionId.set(s.id, idx + 1));
    }

    // Load durable events across all sessions in the trace (skip payload_json on large unused kinds like assistant_final)
    const eventRows = this.coreDb.db
      .prepare(
        `SELECT session_id, seq, turn_index, kind,
                CASE WHEN kind IN ('tool_call', 'tool_result', 'approval_req', 'approval_res', 'session_rolled_over', 'user_msg', 'child_report', 'error')
                     THEN payload_json ELSE '' END AS payload_json,
                duration_ms, created_at
         FROM session_events
         WHERE session_id IN (${placeholders}) AND superseded = 0
         ORDER BY seq ASC`,
      )
      .all(...sessionIds) as Array<{
      session_id: string;
      seq: number;
      turn_index: number;
      kind: string;
      payload_json: string;
      duration_ms: number | null;
      created_at: number;
    }>;

    const toolMsBySession = new Map<string, number>();
    const approvalWaitMsBySession = new Map<string, number>();
    const pendingApprovalWaitMsBySession = new Map<string, number>();
    const approvalFirstReqTsBySession = new Map<string, number>();
    const pendingApprovalReqs = new Map<
      string,
      { sessionId: string; reqSeq: number; createdAt: number; resolved: boolean }
    >();
    const resolvedApprovalSpansBySession = new Map<
      string,
      Array<{ reqSeq: number; resSeq: number; startTs: number; endTs: number; waitMs: number }>
    >();
    const completedToolSpansBySession = new Map<
      string,
      Array<{ startSeq: number | null; endSeq: number; startTs: number; endTs: number; dur: number }>
    >();
    const toolCallMeta = new Map<string, { category: ToolCategory; name: string; startSeq: number; startTs: number }>();
    const rolloverMetaBySession = new Map<
      string,
      { reason: string | null; continuityBrief: string | null; closedAt: number }
    >();
    const userMsgsBySession = new Map<
      string,
      Array<{ turnIndex: number; text: string; createdAt: number }>
    >();
    const assistantFinalCountBySession = new Map<string, number>();
    const childReportCountByChildSession = new Map<string, number>();
    const sessionsWithErrorEvent = new Set<string>();
    const anomalies: TaskTraceAnomaly[] = [];

    for (const ev of eventRows) {
      const sess = sessionById.get(ev.session_id);
      if (!sess) continue;
      if (ev.kind === "assistant_final") {
        assistantFinalCountBySession.set(
          ev.session_id,
          (assistantFinalCountBySession.get(ev.session_id) ?? 0) + 1,
        );
        continue;
      }
      if (
        ev.kind !== "tool_call" &&
        ev.kind !== "tool_result" &&
        ev.kind !== "approval_req" &&
        ev.kind !== "approval_res" &&
        ev.kind !== "session_rolled_over" &&
        ev.kind !== "user_msg" &&
        ev.kind !== "child_report" &&
        ev.kind !== "error"
      ) {
        continue;
      }

      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(ev.payload_json);
        if (parsed && typeof parsed === "object") {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }

      if (ev.kind === "tool_call") {
        const callId = typeof payload.callId === "string" ? payload.callId : undefined;
        const name = typeof payload.name === "string" ? payload.name : "tool";
        const parsedCat = ToolCategorySchema.safeParse(payload.toolCategory);
        const category: ToolCategory = parsedCat.success ? parsedCat.data : classifyToolCategory(name);
        if (callId) {
          toolCallMeta.set(`${ev.session_id}::${callId}`, {
            category,
            name,
            startSeq: Number(ev.seq),
            startTs: Number(ev.created_at),
          });
        }
      } else if (ev.kind === "tool_result") {
        const rawDur = ev.duration_ms ?? (typeof payload.durationMs === "number" ? payload.durationMs : 0);
        const dur = Math.max(0, Math.round(Number.isFinite(rawDur) ? rawDur : 0));
        toolMsBySession.set(ev.session_id, (toolMsBySession.get(ev.session_id) ?? 0) + dur);
        const callId = typeof payload.callId === "string" ? payload.callId : undefined;
        const meta = callId ? toolCallMeta.get(`${ev.session_id}::${callId}`) : undefined;
        if (dur > 0) {
          const endTs = Number(ev.created_at);
          const startTs = meta ? Math.min(meta.startTs, endTs - dur) : endTs - dur;
          const spans = completedToolSpansBySession.get(ev.session_id) ?? [];
          spans.push({
            startSeq: meta ? meta.startSeq : null,
            endSeq: Number(ev.seq),
            startTs,
            endTs,
            dur,
          });
          completedToolSpansBySession.set(ev.session_id, spans);
        }
        if (dur >= 120_000) {
          const parsedCat = ToolCategorySchema.safeParse(payload.toolCategory);
          anomalies.push({
            code: "LONG_TOOL_RUN",
            sessionId: ev.session_id,
            botId: sess.botId,
            durationMs: dur,
            toolCategory: parsedCat.success ? parsedCat.data : (meta?.category ?? "other"),
            timestamp: Number(ev.created_at),
          });
        }
      } else if (ev.kind === "approval_req") {
        const approvalId =
          typeof payload.approvalId === "string" && payload.approvalId.trim().length > 0
            ? payload.approvalId.trim()
            : `seq_${ev.seq}`;
        const reqTs =
          typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
            ? payload.createdAt
            : Number(ev.created_at);
        pendingApprovalReqs.set(`${ev.session_id}::${approvalId}`, {
          sessionId: ev.session_id,
          reqSeq: Number(ev.seq),
          createdAt: reqTs,
          resolved: false,
        });
        if (!approvalFirstReqTsBySession.has(ev.session_id)) {
          approvalFirstReqTsBySession.set(ev.session_id, reqTs);
        }
      } else if (ev.kind === "approval_res") {
        const approvalId =
          typeof payload.approvalId === "string" && payload.approvalId.trim().length > 0
            ? payload.approvalId.trim()
            : "";
        const resTs =
          typeof payload.resolvedAt === "number" && Number.isFinite(payload.resolvedAt)
            ? payload.resolvedAt
            : Number(ev.created_at);
        const key = `${ev.session_id}::${approvalId}`;
        const req = pendingApprovalReqs.get(key);
        if (req && !req.resolved) {
          req.resolved = true;
          const waitMs = Math.max(0, Math.round(resTs - req.createdAt));
          approvalWaitMsBySession.set(
            ev.session_id,
            (approvalWaitMsBySession.get(ev.session_id) ?? 0) + waitMs,
          );
          const spans = resolvedApprovalSpansBySession.get(ev.session_id) ?? [];
          spans.push({
            reqSeq: req.reqSeq,
            resSeq: Number(ev.seq),
            startTs: req.createdAt,
            endTs: resTs,
            waitMs,
          });
          resolvedApprovalSpansBySession.set(ev.session_id, spans);
        }
      } else if (ev.kind === "session_rolled_over") {
        const reason =
          typeof payload.rolloverReason === "string" && payload.rolloverReason.trim().length > 0
            ? payload.rolloverReason.trim()
            : typeof payload.reason === "string" && payload.reason.trim().length > 0
              ? payload.reason.trim()
              : null;
        const continuityBrief =
          typeof payload.continuityBrief === "string" && payload.continuityBrief.trim().length > 0
            ? payload.continuityBrief
            : null;
        rolloverMetaBySession.set(ev.session_id, {
          reason,
          continuityBrief,
          closedAt: Number(ev.created_at),
        });
      } else if (ev.kind === "user_msg") {
        const text = typeof payload.text === "string" ? payload.text : "";
        const list = userMsgsBySession.get(ev.session_id) ?? [];
        list.push({ turnIndex: Number(ev.turn_index), text, createdAt: Number(ev.created_at) });
        userMsgsBySession.set(ev.session_id, list);
      } else if (ev.kind === "child_report") {
        if (typeof payload.childSessionId === "string" && payload.childSessionId.trim()) {
          const cid = payload.childSessionId.trim();
          childReportCountByChildSession.set(cid, (childReportCountByChildSession.get(cid) ?? 0) + 1);
        }
        if (Array.isArray(payload.reports)) {
          for (const rep of payload.reports) {
            if (rep && typeof rep === "object" && typeof (rep as { childSessionId?: unknown }).childSessionId === "string") {
              const cid = String((rep as { childSessionId: string }).childSessionId).trim();
              if (cid) {
                childReportCountByChildSession.set(
                  cid,
                  (childReportCountByChildSession.get(cid) ?? 0) + 1,
                );
              }
            }
          }
        }
      } else if (ev.kind === "error") {
        sessionsWithErrorEvent.add(ev.session_id);
        const msg =
          typeof payload.message === "string" && payload.message.trim().length > 0
            ? payload.message.trim()
            : typeof payload.code === "string"
              ? payload.code
              : "session_error";
        anomalies.push({
          code: "SESSION_ERROR",
          sessionId: ev.session_id,
          botId: sess.botId,
          message: msg.slice(0, 240),
          timestamp: Number(ev.created_at),
        });
      }
    }

    // Account for still-pending approvals on sessions currently awaiting approval
    for (const req of pendingApprovalReqs.values()) {
      if (req.resolved) continue;
      const sess = sessionById.get(req.sessionId);
      if (sess?.status === "awaiting_approval") {
        const waitMs = Math.max(0, Math.round(now - req.createdAt));
        approvalWaitMsBySession.set(
          req.sessionId,
          (approvalWaitMsBySession.get(req.sessionId) ?? 0) + waitMs,
        );
        pendingApprovalWaitMsBySession.set(
          req.sessionId,
          (pendingApprovalWaitMsBySession.get(req.sessionId) ?? 0) + waitMs,
        );
      }
    }

    // Emit L2_APPROVAL_WAIT anomalies (>= 30s)
    for (const [sid, waitMs] of approvalWaitMsBySession) {
      if (waitMs >= 30_000) {
        const sess = sessionById.get(sid)!;
        anomalies.push({
          code: "L2_APPROVAL_WAIT",
          sessionId: sid,
          botId: sess.botId,
          waitMs,
          ...(approvalFirstReqTsBySession.has(sid) ? { timestamp: approvalFirstReqTsBySession.get(sid) } : {}),
        });
      }
    }

    // Load jobs for wall-clock LLM duration attribution and failed-job anomaly detection
    const jobRows = this.coreDb.db
      .prepare(
        `SELECT session_id, state, error_text, created_at, finished_at, last_activity_at
         FROM jobs
         WHERE session_id IN (${placeholders})`,
      )
      .all(...sessionIds) as Array<{
      session_id: string;
      state: string;
      error_text: string | null;
      created_at: number;
      finished_at: number | null;
      last_activity_at: number;
    }>;

    const totalJobMsBySession = new Map<string, number>();
    for (const job of jobRows) {
      const isActive =
        job.state === "queued" ||
        job.state === "running" ||
        job.state === "waiting_approval" ||
        job.state === "checkpointing";
      const endMs = job.finished_at ?? (isActive ? now : job.last_activity_at);
      const elapsed = Math.max(0, Math.round(Number(endMs) - Number(job.created_at)));
      totalJobMsBySession.set(job.session_id, (totalJobMsBySession.get(job.session_id) ?? 0) + elapsed);

      if (job.state === "failed" && !sessionsWithErrorEvent.has(job.session_id)) {
        sessionsWithErrorEvent.add(job.session_id);
        const sess = sessionById.get(job.session_id);
        if (sess) {
          anomalies.push({
            code: "SESSION_ERROR",
            sessionId: job.session_id,
            botId: sess.botId,
            message: (job.error_text ?? "job_failed").slice(0, 240),
            timestamp: Number(job.finished_at ?? job.last_activity_at ?? job.created_at),
          });
        }
      }
    }

    // Load pending_child_reports rows for child sessions in this trace (both consumed and unconsumed)
    const pendingReportsByChildSession = new Map<string, number>();
    const reportRows = this.coreDb.db
      .prepare(
        `SELECT child_session_id, COUNT(*) AS cnt
         FROM pending_child_reports
         WHERE child_session_id IN (${placeholders})
         GROUP BY child_session_id`,
      )
      .all(...sessionIds) as Array<{ child_session_id: string; cnt: number }>;
    for (const r of reportRows) {
      pendingReportsByChildSession.set(String(r.child_session_id), Number(r.cnt));
    }

    // Build per-session trace items (exposing separated persistedTokens & liveTokens alongside combined tokens)
    const traceSessions: TaskTraceSession[] = sessions.map((s) => {
      const live = this.liveStepUsageBySession.get(s.id);
      const persistedTokens = computeTokenQuadrant({
        inputTokens: s.totalInputTokens,
        cachedTokens: s.totalCachedTokens,
        outputTokens: s.totalOutputTokens,
      });
      const liveTokens = live
        ? computeTokenQuadrant({
            inputTokens: live.inputTokens,
            cachedTokens: live.cachedTokens,
            outputTokens: live.outputTokens,
          })
        : undefined;
      const tokens = liveTokens
        ? computeTokenQuadrant({
            inputTokens: persistedTokens.grossInput + liveTokens.grossInput,
            cachedTokens: persistedTokens.cachedInput + liveTokens.cachedInput,
            outputTokens: persistedTokens.output + liveTokens.output,
          })
        : persistedTokens;
      const basePeak = s.peakContextTokens > 0 ? s.peakContextTokens : Math.max(0, s.lastTurnContextTokens ?? 0);
      const peakContextTokens = Math.max(basePeak, live?.currentContextTokens ?? 0, live?.peakContextTokens ?? 0);
      const toolMs = toolMsBySession.get(s.id) ?? 0;
      const approvalWaitMs = approvalWaitMsBySession.get(s.id) ?? 0;
      const totalJobMs = totalJobMsBySession.get(s.id) ?? 0;

      // Avoid double-subtracting approvalWaitMs that is already contained within completed tool durations
      let uncontainedApprovalWaitMs = pendingApprovalWaitMsBySession.get(s.id) ?? 0;
      const resolvedApprovals = resolvedApprovalSpansBySession.get(s.id) ?? [];
      const toolSpans = completedToolSpansBySession.get(s.id) ?? [];
      for (const ap of resolvedApprovals) {
        if (ap.waitMs <= 0) continue;
        const bracketing = toolSpans.filter(
          (sp) =>
            sp.dur > 0 &&
            sp.endSeq > ap.reqSeq &&
            (sp.startSeq !== null
              ? sp.startSeq < ap.resSeq
              : ap.startTs >= sp.startTs && ap.endTs <= sp.endTs),
        );
        if (bracketing.length === 0) {
          uncontainedApprovalWaitMs += ap.waitMs;
          continue;
        }
        const intervals = bracketing
          .map((sp) => [Math.max(ap.startTs, sp.startTs), Math.min(ap.endTs, sp.endTs)] as const)
          .filter(([a, b]) => b > a)
          .sort((x, y) => x[0] - y[0]);
        let overlapMs = 0;
        let curStart = -1;
        let curEnd = -1;
        for (const [a, b] of intervals) {
          if (curEnd < 0) {
            curStart = a;
            curEnd = b;
          } else if (a <= curEnd) {
            curEnd = Math.max(curEnd, b);
          } else {
            overlapMs += curEnd - curStart;
            curStart = a;
            curEnd = b;
          }
        }
        if (curEnd > curStart) {
          overlapMs += curEnd - curStart;
        }
        const maxToolDur = bracketing.reduce((sum, sp) => sum + sp.dur, 0);
        const containedMs = Math.min(ap.waitMs, Math.round(overlapMs), maxToolDur);
        uncontainedApprovalWaitMs += Math.max(0, ap.waitMs - containedMs);
      }

      const llmMs = Math.max(0, totalJobMs - toolMs - uncontainedApprovalWaitMs);
      const roMeta = rolloverMetaBySession.get(s.id);

      return {
        sessionId: s.id,
        botId: s.botId,
        nodeId: s.nodeId,
        parentSessionId: s.parentSessionId,
        rootSessionId: s.rootSessionId,
        logicalLaneId: s.logicalLaneId || s.id,
        edgeKind: s.edgeKind,
        generationIndex: genIndexBySessionId.get(s.id) ?? 1,
        title: s.title,
        ...(s.stageTag ? { stageTag: s.stageTag } : { stageTag: null }),
        status: s.status,
        provider: s.provider,
        model: s.model,
        turnCount: s.turnCount,
        stepCount: s.stepCount,
        peakContextTokens,
        contextWindowTokens: this.resolveEffectiveContextWindowTokens(s),
        rolledOverTo: s.rolledOverTo,
        rolloverReason: roMeta?.reason ?? null,
        continuityBrief: roMeta?.continuityBrief ?? s.continuityBrief ?? null,
        tokens,
        persistedTokens,
        ...(liveTokens ? { liveTokens } : {}),
        llmMs,
        toolMs,
        approvalWaitMs,
        ...(live ? { hasLiveUsage: true } : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        closedAt: roMeta?.closedAt ?? (s.status === "closed" ? s.updatedAt : null),
      };
    });

    // Aggregate by bot
    const botRecordCache = new Map<string, BotRecord | null>();
    const nodeRecordCache = new Map<string, NodeRecord | null>();
    const sessionsByBot = new Map<string, TaskTraceSession[]>();
    for (const ts of traceSessions) {
      const list = sessionsByBot.get(ts.botId) ?? [];
      list.push(ts);
      sessionsByBot.set(ts.botId, list);
    }

    const rootSess = sessionById.get(params.rootSessionId) ?? sessions[0]!;
    const rootBotId = rootSess.botId;

    const bots: TaskTraceBot[] = [...sessionsByBot.entries()]
      .map(([botId, botSessions]) => {
        const sortedSessions = [...botSessions].sort((a, b) =>
          a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.sessionId.localeCompare(b.sessionId),
        );
        let botRec = botRecordCache.get(botId);
        if (botRec === undefined) {
          botRec = this.getBot(botId);
          botRecordCache.set(botId, botRec);
        }
        const latestSession =
          [...sortedSessions].reverse().find((s) => s.status !== "closed") ??
          sortedSessions[sortedSessions.length - 1]!;
        let nodeRec = nodeRecordCache.get(latestSession.nodeId);
        if (nodeRec === undefined) {
          nodeRec = this.getNode(latestSession.nodeId);
          nodeRecordCache.set(latestSession.nodeId, nodeRec);
        }

        let grossInput = 0;
        let cachedInput = 0;
        let uncachedInput = 0;
        let output = 0;
        let weightedCostUnits = 0;
        let stepCount = 0;
        let llmMs = 0;
        let toolMs = 0;
        let approvalWaitMs = 0;
        let rolloverCount = 0;

        for (const s of sortedSessions) {
          grossInput += s.tokens.grossInput;
          cachedInput += s.tokens.cachedInput;
          uncachedInput += s.tokens.uncachedInput;
          output += s.tokens.output;
          weightedCostUnits += s.tokens.weightedCostUnits;
          stepCount += s.stepCount;
          llmMs += s.llmMs;
          toolMs += s.toolMs;
          approvalWaitMs += s.approvalWaitMs;
          if (s.edgeKind === "rollover") rolloverCount += 1;
        }

        if (rolloverCount >= 2) {
          anomalies.push({
            code: "HIGH_ROLLOVER",
            sessionId: latestSession.sessionId,
            botId,
            rolloverCount,
          });
        }

        return {
          botId,
          name: botRec?.name ?? botId,
          ...(botRec?.slug ? { slug: botRec.slug } : {}),
          nodeId: latestSession.nodeId,
          ...(nodeRec?.name ? { nodeName: nodeRec.name } : {}),
          status: this.resolveEffectiveSessionStatus(sortedSessions),
          sessionCount: sortedSessions.length,
          rolloverCount,
          stepCount,
          llmMs,
          toolMs,
          approvalWaitMs,
          peakContextTokens: latestSession.peakContextTokens,
          contextWindowTokens: latestSession.contextWindowTokens,
          tokens: {
            grossInput,
            cachedInput,
            uncachedInput,
            output,
            weightedCostUnits,
          },
          sessions: sortedSessions,
        };
      })
      .sort((a, b) => {
        if (a.botId === rootBotId && b.botId !== rootBotId) return -1;
        if (b.botId === rootBotId && a.botId !== rootBotId) return 1;
        const aStart = a.sessions[0]?.createdAt ?? 0;
        const bStart = b.sessions[0]?.createdAt ?? 0;
        return aStart !== bStart ? aStart - bStart : a.botId.localeCompare(b.botId);
      });

    // Build delegation edges (excluding same-bot rollovers; counting continuation sessions & follow-up turns)
    const edgeBuckets = new Map<
      string,
      {
        fromBotId: string;
        toBotId: string;
        rounds: TaskTraceEdgeRound[];
        childLaneSessionIds: Set<string>;
      }
    >();

    for (const s of sessions) {
      if (s.edgeKind !== "delegation" || !s.parentSessionId) continue;
      const parent = sessionById.get(s.parentSessionId) ?? this.getSession(s.parentSessionId);
      if (!parent) continue;

      const pairKey = `${parent.botId}->${s.botId}`;
      let bucket = edgeBuckets.get(pairKey);
      if (!bucket) {
        bucket = {
          fromBotId: parent.botId,
          toBotId: s.botId,
          rounds: [],
          childLaneSessionIds: new Set<string>(),
        };
        edgeBuckets.set(pairKey, bucket);
      }

      const laneId = s.logicalLaneId || s.id;
      const laneSessions = orderedLaneSessions.get(laneId) ?? [s];
      for (const ls of laneSessions) {
        bucket.childLaneSessionIds.add(ls.id);
      }

      const laneTurns: Array<{
        sessionId: string;
        status: SessionStatus;
        title: string | null;
        createdAt: number;
      }> = [];
      for (const ls of laneSessions) {
        const msgs = userMsgsBySession.get(ls.id) ?? [];
        for (const msg of msgs) {
          laneTurns.push({
            sessionId: ls.id,
            status: ls.status,
            title: deriveAutoSessionTitle(msg.text, 64) ?? ls.title,
            createdAt: msg.createdAt,
          });
        }
      }

      if (laneTurns.length > 0) {
        for (const turn of laneTurns) {
          const isContinuation = bucket.rounds.length > 0;
          bucket.rounds.push({
            roundIndex: bucket.rounds.length + 1,
            sessionId: turn.sessionId,
            fromSessionId: s.parentSessionId,
            title: turn.title,
            isContinuation,
            createdAt: turn.createdAt,
            status: turn.status,
          });
        }
      } else {
        const isContinuation = bucket.rounds.length > 0;
        bucket.rounds.push({
          roundIndex: bucket.rounds.length + 1,
          sessionId: s.id,
          fromSessionId: s.parentSessionId,
          title: s.title,
          isContinuation,
          createdAt: s.createdAt,
          status: s.status,
        });
      }
    }

    const edges: TaskTraceEdge[] = [...edgeBuckets.values()].map((b) => {
      let pendingReports = 0;
      let childReportEvents = 0;
      let assistantFinals = 0;
      for (const cid of b.childLaneSessionIds) {
        pendingReports += pendingReportsByChildSession.get(cid) ?? 0;
        childReportEvents += childReportCountByChildSession.get(cid) ?? 0;
        assistantFinals += assistantFinalCountBySession.get(cid) ?? 0;
      }
      const explicitReports = Math.max(pendingReports, childReportEvents);
      const reportCount = explicitReports > 0 ? explicitReports : assistantFinals;
      return {
        fromBotId: b.fromBotId,
        toBotId: b.toBotId,
        kind: "delegation" as const,
        roundCount: b.rounds.length,
        reportCount,
        rounds: b.rounds,
      };
    });

    // Summary rollups
    let totalGross = 0;
    let totalCached = 0;
    let totalUncached = 0;
    let totalOutput = 0;
    let totalWeighted = 0;
    let totalSteps = 0;
    let totalLlmMs = 0;
    let totalToolMs = 0;
    let totalApprovalWaitMs = 0;
    let totalRollovers = 0;

    for (const s of traceSessions) {
      totalGross += s.tokens.grossInput;
      totalCached += s.tokens.cachedInput;
      totalUncached += s.tokens.uncachedInput;
      totalOutput += s.tokens.output;
      totalWeighted += s.tokens.weightedCostUnits;
      totalSteps += s.stepCount;
      totalLlmMs += s.llmMs;
      totalToolMs += s.toolMs;
      totalApprovalWaitMs += s.approvalWaitMs;
      if (s.edgeKind === "rollover") totalRollovers += 1;
    }

    const delegationCount = edges.reduce((sum, e) => sum + e.roundCount, 0);

    return {
      rootSessionId: params.rootSessionId,
      ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
      ...(params.rootSessionIds ? { rootSessionIds: params.rootSessionIds } : {}),
      generatedAt: now,
      summary: {
        botCount: bots.length,
        sessionCount: traceSessions.length,
        delegationCount,
        rolloverCount: totalRollovers,
        stepCount: totalSteps,
        llmMs: totalLlmMs,
        toolMs: totalToolMs,
        approvalWaitMs: totalApprovalWaitMs,
        tokens: {
          grossInput: totalGross,
          cachedInput: totalCached,
          uncachedInput: totalUncached,
          output: totalOutput,
          weightedCostUnits: totalWeighted,
        },
      },
      bots,
      edges,
      anomalies,
    };
  }

  /**
   * Full-tree multi-bot collaboration & FinOps trace for a task tree.
   * Accepts any session ID (root, delegated child, or rollover generation) and resolves its root tree.
   */
  public getTaskTrace(rootSessionId: string): TaskTraceResponse {
    const seed = this.getSession(rootSessionId);
    if (!seed) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${rootSessionId}`);
    }
    const resolvedRootId = seed.rootSessionId;
    const rows = this.coreDb.db
      .prepare("SELECT * FROM sessions WHERE root_session_id = ? ORDER BY created_at ASC, id ASC")
      .all(resolvedRootId) as Array<Record<string, unknown>>;
    const sessions = rows.map((r) => this.mapSessionRow(r));
    return this.buildTraceForSessions({
      rootSessionId: resolvedRootId,
      workstreamId: seed.workstreamId ?? undefined,
      sessions,
    });
  }

  /**
   * Aggregates all sessions (and their full root trees) belonging to a Workstream into
   * the exact same `TaskTraceResponse` shape so collaboration graph & FinOps Sankey reuse zero-effort.
   */
  public getWorkstreamTrace(workstreamId: string): TaskTraceResponse {
    const ws = this.getWorkstream(workstreamId);
    if (!ws) {
      throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${workstreamId}`);
    }
    const rootRows = this.coreDb.db
      .prepare(
        `SELECT DISTINCT root_session_id
         FROM sessions
         WHERE workstream_id = ?
         ORDER BY created_at ASC`,
      )
      .all(ws.id) as Array<{ root_session_id: string }>;
    const rootIds = rootRows.map((r) => String(r.root_session_id));

    let sessions: SessionRecord[] = [];
    if (rootIds.length > 0) {
      const placeholders = rootIds.map(() => "?").join(", ");
      const rows = this.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE workstream_id = ? OR root_session_id IN (${placeholders})
           ORDER BY created_at ASC, id ASC`,
        )
        .all(ws.id, ...rootIds) as Array<Record<string, unknown>>;
      const dedup = new Map<string, SessionRecord>();
      for (const row of rows) {
        const mapped = this.mapSessionRow(row);
        dedup.set(mapped.id, mapped);
      }
      sessions = [...dedup.values()];
    }

    return this.buildTraceForSessions({
      rootSessionId: rootIds[0] ?? ws.id,
      workstreamId: ws.id,
      rootSessionIds: rootIds,
      sessions,
    });
  }

  private resolveObservatoryWindow(opts: ObservatoryQueryOptions | undefined, now: number): {
    range?: ObservatoryRange;
    rangeHours?: number;
    sinceMs?: number;
  } {
    if (typeof opts?.rangeHours === "number" && Number.isFinite(opts.rangeHours) && opts.rangeHours > 0) {
      return {
        ...(opts.range ? { range: opts.range } : {}),
        rangeHours: opts.rangeHours,
        sinceMs: now - Math.round(opts.rangeHours * 3_600_000),
      };
    }
    const range = opts?.range;
    if (!range || range === "all") {
      return range ? { range } : {};
    }
    if (range === "today") {
      const d = new Date(now);
      const startOfUtcDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      const elapsedHours = Math.max(1 / 60, (now - startOfUtcDay) / 3_600_000);
      return {
        range: "today",
        rangeHours: Number(elapsedHours.toFixed(2)),
        sinceMs: startOfUtcDay,
      };
    }
    if (range === "24h") {
      return { range: "24h", rangeHours: 24, sinceMs: now - 24 * 3_600_000 };
    }
    if (range === "7d") {
      return { range: "7d", rangeHours: 168, sinceMs: now - 168 * 3_600_000 };
    }
    if (range === "30d") {
      return { range: "30d", rangeHours: 720, sinceMs: now - 720 * 3_600_000 };
    }
    return {};
  }

  /**
   * Native Observatory overview reading directly from Hub SQLite event/session/job/node tables
   * (zero external log scrapers or crawlers).
   * Supports optional time-range (`range: today|24h|7d|30d|all` or `rangeHours`) and `botId` filtering,
   * while exposing `dailyUsage[]`, `byBot[]`, `recentRuns[]`, and generic `toolLatencyByCategory[]`.
   */
  public getObservatoryOverview(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    const now = opts?.now ?? Date.now();
    const { range, rangeHours, sinceMs } = this.resolveObservatoryWindow(opts, now);
    const rawBotRef = typeof opts?.botId === "string" && opts.botId.trim().length > 0 ? opts.botId.trim() : undefined;
    const resolvedBot = rawBotRef ? this.getBotByNameOrId(rawBotRef) : null;
    const botId = resolvedBot ? resolvedBot.id : rawBotRef;

    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;

    // Daily usage accumulation (YYYY-MM-DD UTC)
    const dailyMap = new Map<
      string,
      {
        grossInput: number;
        cachedInput: number;
        uncachedInput: number;
        output: number;
        steps: number;
        sessionIds: Set<string>;
      }
    >();
    const ensureDay = (ts: number) => {
      const date = new Date(ts).toISOString().slice(0, 10);
      let entry = dailyMap.get(date);
      if (!entry) {
        entry = { grossInput: 0, cachedInput: 0, uncachedInput: 0, output: 0, steps: 0, sessionIds: new Set() };
        dailyMap.set(date, entry);
      }
      return entry;
    };

    // Per-bot usage accumulation
    const botAggMap = new Map<
      string,
      {
        grossInput: number;
        cachedInput: number;
        output: number;
        sessionIds: Set<string>;
      }
    >();
    const ensureBotAgg = (bid: string) => {
      let entry = botAggMap.get(bid);
      if (!entry) {
        entry = { grossInput: 0, cachedInput: 0, output: 0, sessionIds: new Set() };
        botAggMap.set(bid, entry);
      }
      return entry;
    };

    // Always inspect usage events within window for dailyUsage (and for filtered tokens/byBot)
    const usageConditions = ["e.kind = 'usage'", "e.superseded = 0"];
    const usageArgs: Array<string | number> = [];
    if (sinceMs !== undefined) {
      usageConditions.push("e.created_at >= ?");
      usageArgs.push(sinceMs);
    }
    if (botId) {
      usageConditions.push("s.bot_id = ?");
      usageArgs.push(botId);
    }
    const usageRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.created_at, s.bot_id
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${usageConditions.join(" AND ")}`,
      )
      .all(...usageArgs) as Array<{
      session_id: string;
      payload_json: string;
      created_at: number;
      bot_id: string;
    }>;

    const sessionsWithUsageEvents = new Set<string>();
    for (const r of usageRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          inputTokens?: number;
          cachedTokens?: number;
          outputTokens?: number;
        };
        const q = computeTokenQuadrant({
          inputTokens: typeof p.inputTokens === "number" ? p.inputTokens : 0,
          cachedTokens: typeof p.cachedTokens === "number" ? p.cachedTokens : 0,
          outputTokens: typeof p.outputTokens === "number" ? p.outputTokens : 0,
        });
        sessionsWithUsageEvents.add(r.session_id);
        const day = ensureDay(Number(r.created_at));
        day.grossInput += q.grossInput;
        day.cachedInput += q.cachedInput;
        day.uncachedInput += q.uncachedInput;
        day.output += q.output;
        day.sessionIds.add(r.session_id);

        if (sinceMs !== undefined) {
          totalInput += q.grossInput;
          totalCached += q.cachedInput;
          totalOutput += q.output;
          const b = ensureBotAgg(r.bot_id);
          b.grossInput += q.grossInput;
          b.cachedInput += q.cachedInput;
          b.output += q.output;
          b.sessionIds.add(r.session_id);
        }
      } catch {
        // ignore malformed row
      }
    }

    if (sinceMs === undefined) {
      const tokSql = botId
        ? `SELECT id, bot_id, total_input_tokens, total_cached_tokens, total_output_tokens, updated_at
           FROM sessions WHERE bot_id = ?`
        : `SELECT id, bot_id, total_input_tokens, total_cached_tokens, total_output_tokens, updated_at
           FROM sessions`;
      const sessTokRows = (
        botId ? this.coreDb.db.prepare(tokSql).all(botId) : this.coreDb.db.prepare(tokSql).all()
      ) as Array<{
        id: string;
        bot_id: string;
        total_input_tokens: number;
        total_cached_tokens: number;
        total_output_tokens: number;
        updated_at: number;
      }>;
      for (const s of sessTokRows) {
        const q = computeTokenQuadrant({
          inputTokens: Number(s.total_input_tokens ?? 0),
          cachedTokens: Number(s.total_cached_tokens ?? 0),
          outputTokens: Number(s.total_output_tokens ?? 0),
        });
        totalInput += q.grossInput;
        totalCached += q.cachedInput;
        totalOutput += q.output;
        const b = ensureBotAgg(s.bot_id);
        b.grossInput += q.grossInput;
        b.cachedInput += q.cachedInput;
        b.output += q.output;
        b.sessionIds.add(s.id);

        // Preserve legacy rows that hold token totals without matching session_events rows
        if (!sessionsWithUsageEvents.has(s.id) && (q.grossInput > 0 || q.output > 0)) {
          const day = ensureDay(Number(s.updated_at));
          day.grossInput += q.grossInput;
          day.cachedInput += q.cachedInput;
          day.uncachedInput += q.uncachedInput;
          day.output += q.output;
          day.sessionIds.add(s.id);
        }
      }
    }

    const sessConditions: string[] = [];
    const sessArgs: Array<string | number> = [];
    if (botId) {
      sessConditions.push("bot_id = ?");
      sessArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      sessConditions.push("updated_at >= ?");
      sessArgs.push(sinceMs);
    }
    const sessWhere = sessConditions.length > 0 ? `WHERE ${sessConditions.join(" AND ")}` : "";
    const activeWindowSessions = this.coreDb.db
      .prepare(`SELECT id, bot_id, status, root_session_id, updated_at FROM sessions ${sessWhere}`)
      .all(...sessArgs) as Array<{
      id: string;
      bot_id: string;
      status: string;
      root_session_id: string;
      updated_at: number;
    }>;

    const sessionsByStatus: Record<string, number> = {};
    let totalSessions = 0;
    const qualifyingRootIds = new Map<string, number>();
    for (const s of activeWindowSessions) {
      sessionsByStatus[s.status] = (sessionsByStatus[s.status] ?? 0) + 1;
      totalSessions += 1;
      if (sinceMs !== undefined) {
        ensureBotAgg(s.bot_id).sessionIds.add(s.id);
      }
      const prevUpdated = qualifyingRootIds.get(s.root_session_id) ?? 0;
      if (Number(s.updated_at) > prevUpdated) {
        qualifyingRootIds.set(s.root_session_id, Number(s.updated_at));
      }
    }

    const jobConditions: string[] = [];
    const jobArgs: Array<string | number> = [];
    if (botId) {
      jobConditions.push("s.bot_id = ?");
      jobArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      jobConditions.push("j.created_at >= ?");
      jobArgs.push(sinceMs);
    }
    const jobWhere = jobConditions.length > 0 ? `WHERE ${jobConditions.join(" AND ")}` : "";
    const jobStateRows = this.coreDb.db
      .prepare(
        `SELECT j.state, COUNT(*) AS cnt
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         ${jobWhere}
         GROUP BY j.state`,
      )
      .all(...jobArgs) as Array<{ state: string; cnt: number }>;
    const jobsByState: Record<string, number> = {};
    let totalJobs = 0;
    for (const r of jobStateRows) {
      const c = Number(r.cnt);
      jobsByState[String(r.state)] = c;
      totalJobs += c;
    }

    const draftConditions: string[] = [];
    const draftArgs: Array<string | number> = [];
    if (botId) {
      draftConditions.push("s.bot_id = ?");
      draftArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      draftConditions.push("d.created_at >= ?");
      draftArgs.push(sinceMs);
    }
    const draftWhere = draftConditions.length > 0 ? `WHERE ${draftConditions.join(" AND ")}` : "";
    const draftRows = this.coreDb.db
      .prepare(
        `SELECT d.status, COUNT(*) AS cnt
         FROM skill_drafts d
         LEFT JOIN sessions s ON s.id = d.source_session
         ${draftWhere}
         GROUP BY d.status`,
      )
      .all(...draftArgs) as Array<{ status: string; cnt: number }>;
    const draftCounts = { proposed: 0, applied: 0, rejected: 0 };
    for (const r of draftRows) {
      if (r.status === "proposed") draftCounts.proposed = Number(r.cnt);
      else if (r.status === "applied") draftCounts.applied = Number(r.cnt);
      else if (r.status === "rejected") draftCounts.rejected = Number(r.cnt);
    }

    // Build tool call duration breakdown + generic protocol category P50/P95 latency & daily step counts
    const toolCallConditions = ["e.kind = 'tool_call'", "e.superseded = 0"];
    const toolCallArgs: Array<string | number> = [];
    if (botId) {
      toolCallConditions.push("s.bot_id = ?");
      toolCallArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      // Look slightly before sinceMs so long-running tools finishing inside window still resolve their name
      toolCallConditions.push("e.created_at >= ?");
      toolCallArgs.push(sinceMs - 3_600_000);
    }
    const callNames = new Map<string, string>();
    const callCategories = new Map<string, ToolCategory>();
    const toolCallRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.created_at
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${toolCallConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 10000`,
      )
      .all(...toolCallArgs) as Array<{ session_id: string; payload_json: string; created_at: number }>;
    for (const r of toolCallRows) {
      if (sinceMs === undefined || Number(r.created_at) >= sinceMs) {
        const day = ensureDay(Number(r.created_at));
        day.steps += 1;
        day.sessionIds.add(r.session_id);
      }
      try {
        const p = JSON.parse(r.payload_json) as {
          callId?: string;
          name?: string;
          toolCategory?: unknown;
        };
        if (p.callId && p.name) {
          callNames.set(`${r.session_id}::${p.callId}`, p.name);
          callNames.set(p.callId, p.name);
          const parsedCat = ToolCategorySchema.safeParse(p.toolCategory);
          const cat: ToolCategory = parsedCat.success ? parsedCat.data : classifyToolCategory(p.name);
          callCategories.set(`${r.session_id}::${p.callId}`, cat);
          callCategories.set(p.callId, cat);
        }
      } catch {
        // ignore malformed row
      }
    }

    const toolResConditions = ["e.kind = 'tool_result'", "e.superseded = 0"];
    const toolResArgs: Array<string | number> = [];
    if (botId) {
      toolResConditions.push("s.bot_id = ?");
      toolResArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      toolResConditions.push("e.created_at >= ?");
      toolResArgs.push(sinceMs);
    }
    const toolBuckets = new Map<string, { calls: number; errors: number; totalMs: number; maxMs: number }>();
    const categoryBuckets = new Map<
      ObservatoryLatencyCategory,
      { durations: number[]; errors: number; totalMs: number }
    >();
    const recordCategorySample = (cat: ObservatoryLatencyCategory, durMs: number, isError: boolean) => {
      let b = categoryBuckets.get(cat);
      if (!b) {
        b = { durations: [], errors: 0, totalMs: 0 };
        categoryBuckets.set(cat, b);
      }
      const cleanDur = Math.max(0, Math.round(Number.isFinite(durMs) ? durMs : 0));
      b.durations.push(cleanDur);
      b.totalMs += cleanDur;
      if (isError) b.errors += 1;
    };

    const toolResRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.duration_ms
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${toolResConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 10000`,
      )
      .all(...toolResArgs) as Array<{ session_id: string; payload_json: string; duration_ms: number | null }>;
    for (const r of toolResRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          callId?: string;
          isError?: boolean;
          durationMs?: number;
          toolCategory?: unknown;
        };
        const rawName =
          (p.callId ? (callNames.get(`${r.session_id}::${p.callId}`) ?? callNames.get(p.callId)) : undefined) ??
          "tool";
        const name = normalizeObservatoryToolName(rawName);
        const dur = Number(r.duration_ms ?? p.durationMs ?? 0);
        const cur = toolBuckets.get(name) ?? { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
        cur.calls += 1;
        if (p.isError) cur.errors += 1;
        cur.totalMs += dur;
        if (dur > cur.maxMs) cur.maxMs = dur;
        toolBuckets.set(name, cur);

        const parsedResCat = ToolCategorySchema.safeParse(p.toolCategory);
        const cat: ObservatoryLatencyCategory = parsedResCat.success
          ? parsedResCat.data
          : ((p.callId
              ? (callCategories.get(`${r.session_id}::${p.callId}`) ?? callCategories.get(p.callId))
              : undefined) ?? classifyToolCategory(rawName));
        recordCategorySample(cat, dur, Boolean(p.isError));
      } catch {
        // ignore
      }
    }

    // Include `approval_wait` latency dimension from approval_req <-> approval_res pairs
    const apprConditions = ["e.kind IN ('approval_req', 'approval_res')", "e.superseded = 0"];
    const apprArgs: Array<string | number> = [];
    if (botId) {
      apprConditions.push("s.bot_id = ?");
      apprArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      apprConditions.push("e.created_at >= ?");
      apprArgs.push(sinceMs - 3_600_000);
    }
    const apprRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.seq, e.kind, e.payload_json, e.created_at, s.status
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${apprConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 5000`,
      )
      .all(...apprArgs) as Array<{
      session_id: string;
      seq: number;
      kind: string;
      payload_json: string;
      created_at: number;
      status: string;
    }>;
    apprRows.reverse();
    const obsApprovalReqs = new Map<
      string,
      { createdAt: number; status: string; resolved: boolean }
    >();
    for (const r of apprRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          approvalId?: string;
          createdAt?: number;
          resolvedAt?: number;
          decision?: string;
        };
        const aid = typeof p.approvalId === "string" && p.approvalId.trim() ? p.approvalId.trim() : `seq_${r.seq}`;
        const key = `${r.session_id}::${aid}`;
        if (r.kind === "approval_req") {
          const reqTs = typeof p.createdAt === "number" && Number.isFinite(p.createdAt) ? p.createdAt : Number(r.created_at);
          obsApprovalReqs.set(key, { createdAt: reqTs, status: r.status, resolved: false });
        } else if (r.kind === "approval_res") {
          const req = obsApprovalReqs.get(key);
          const resTs = typeof p.resolvedAt === "number" && Number.isFinite(p.resolvedAt) ? p.resolvedAt : Number(r.created_at);
          if (req && !req.resolved) {
            req.resolved = true;
            if (sinceMs === undefined || resTs >= sinceMs) {
              recordCategorySample("approval_wait", Math.max(0, resTs - req.createdAt), p.decision === "reject");
            }
          }
        }
      } catch {
        // ignore
      }
    }
    for (const req of obsApprovalReqs.values()) {
      if (!req.resolved && req.status === "awaiting_approval" && (sinceMs === undefined || req.createdAt >= sinceMs)) {
        recordCategorySample("approval_wait", Math.max(0, now - req.createdAt), false);
      }
    }

    const toolStats: ObservatoryToolStat[] = [...toolBuckets.entries()]
      .map(([toolName, b]) => ({
        toolName,
        category: classifyObservatoryToolCategory(toolName),
        calls: b.calls,
        errors: b.errors,
        avgDurationMs: b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0,
        maxDurationMs: b.maxMs,
      }))
      .sort((a, b) => b.calls - a.calls);

    const toolLatencyByCategory: ObservatoryCategoryLatency[] = [...categoryBuckets.entries()]
      .map(([category, b]) => {
        const sorted = [...b.durations].sort((a, c) => a - c);
        const calls = sorted.length;
        return {
          category,
          calls,
          p50Ms: computePercentile(sorted, 0.5),
          p95Ms: computePercentile(sorted, 0.95),
          avgMs: calls > 0 ? Math.round(b.totalMs / calls) : 0,
          errorRate: calls > 0 ? Number((b.errors / calls).toFixed(4)) : 0,
        };
      })
      .sort((a, b) => (b.calls !== a.calls ? b.calls - a.calls : b.p95Ms - a.p95Ms));

    const dailyUsage: ObservatoryDailyUsage[] = [...dailyMap.entries()]
      .map(([date, d]) => ({
        date,
        uncachedInput: d.uncachedInput,
        cachedInput: d.cachedInput,
        output: d.output,
        grossInput: d.grossInput,
        steps: d.steps,
        sessions: d.sessionIds.size,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const botCache = new Map<string, BotRecord | null>();
    const getBotCached = (id: string): BotRecord | null => {
      if (!botCache.has(id)) botCache.set(id, this.getBot(id));
      return botCache.get(id) ?? null;
    };

    const byBot: ObservatoryBotUsage[] = [...botAggMap.entries()]
      .map(([bid, b]) => {
        const botRec = getBotCached(bid);
        const q = computeTokenQuadrant({
          inputTokens: b.grossInput,
          cachedTokens: b.cachedInput,
          outputTokens: b.output,
        });
        return {
          botId: bid,
          name: botRec?.name ?? bid,
          slug: botRec?.slug ?? bid,
          sessionCount: b.sessionIds.size,
          uncachedInput: q.uncachedInput,
          cachedInput: q.cachedInput,
          output: q.output,
          grossInput: q.grossInput,
          cacheHitRatio: q.grossInput > 0 ? Math.min(1, q.cachedInput / q.grossInput) : 0,
          weightedCostUnits: q.weightedCostUnits,
        };
      })
      .sort((a, b) =>
        b.uncachedInput !== a.uncachedInput
          ? b.uncachedInput - a.uncachedInput
          : b.weightedCostUnits - a.weightedCostUnits,
      );

    // Recent runs grouped by root_session_id (most recent 50 task trees matching window/bot filters)
    const topRootIds = [...qualifyingRootIds.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([rid]) => rid);
    const recentRuns: ObservatoryRecentRun[] = [];
    if (topRootIds.length > 0) {
      const rootPlaceholders = topRootIds.map(() => "?").join(", ");
      const treeRows = this.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE root_session_id IN (${rootPlaceholders})
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...topRootIds) as Array<Record<string, unknown>>;
      const treeSessions = treeRows.map((r) => this.mapSessionRow(r));
      const allTreeSessionIds = treeSessions.map((s) => s.id);
      const treeSessPlaceholders = allTreeSessionIds.map(() => "?").join(", ");
      const treeJobRows =
        allTreeSessionIds.length > 0
          ? (this.coreDb.db
              .prepare(
                `SELECT session_id, state, created_at
                 FROM jobs
                 WHERE session_id IN (${treeSessPlaceholders})
                 ORDER BY created_at DESC`,
              )
              .all(...allTreeSessionIds) as Array<{ session_id: string; state: string; created_at: number }>)
          : [];
      const jobStatesBySession = new Map<string, string[]>();
      for (const jr of treeJobRows) {
        const list = jobStatesBySession.get(jr.session_id) ?? [];
        list.push(jr.state);
        jobStatesBySession.set(jr.session_id, list);
      }

      const sessionsByRoot = new Map<string, SessionRecord[]>();
      for (const s of treeSessions) {
        const list = sessionsByRoot.get(s.rootSessionId) ?? [];
        list.push(s);
        sessionsByRoot.set(s.rootSessionId, list);
      }

      for (const rootId of topRootIds) {
        const group = sessionsByRoot.get(rootId);
        if (!group || group.length === 0) continue;
        const rootSess = group.find((s) => s.id === rootId) ?? group[0]!;
        const latestSess = [...group].sort((a, b) => {
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          if (a.status !== "closed" && b.status === "closed") return -1;
          if (b.status !== "closed" && a.status === "closed") return 1;
          return b.createdAt - a.createdAt;
        })[0]!;

        const seenBots = new Map<string, { botId: string; name: string }>();
        // Root bot first
        seenBots.set(rootSess.botId, {
          botId: rootSess.botId,
          name: getBotCached(rootSess.botId)?.name ?? rootSess.botId,
        });
        let delegationCount = 0;
        let rolloverCount = 0;
        let stepCount = 0;
        let grossInput = 0;
        let cachedInput = 0;
        let uncachedInput = 0;
        let output = 0;
        let startedAt = group[0]!.createdAt;
        let updatedAt = group[0]!.updatedAt;
        let hasActiveRunning = false;
        let hasAwaitingApproval = false;
        let hasFailedJob = false;
        let hasCancelledJob = false;
        let hasInterrupted = false;

        for (const s of group) {
          if (!seenBots.has(s.botId)) {
            seenBots.set(s.botId, {
              botId: s.botId,
              name: getBotCached(s.botId)?.name ?? s.botId,
            });
          }
          if (s.edgeKind === "delegation") delegationCount += 1;
          if (s.edgeKind === "rollover") rolloverCount += 1;
          stepCount += s.stepCount;
          if (s.createdAt < startedAt) startedAt = s.createdAt;
          if (s.updatedAt > updatedAt) updatedAt = s.updatedAt;
          if (s.status === "running" || s.status === "checkpointing") hasActiveRunning = true;
          if (s.status === "awaiting_approval") hasAwaitingApproval = true;
          if (s.status === "interrupted_unknown") hasInterrupted = true;

          const states = jobStatesBySession.get(s.id) ?? [];
          for (const st of states) {
            if (st === "failed" || st === "stalled") hasFailedJob = true;
            else if (st === "cancelled") hasCancelledJob = true;
            else if (st === "interrupted_unknown") hasInterrupted = true;
          }

          const live = this.liveStepUsageBySession.get(s.id);
          const q = computeTokenQuadrant({
            inputTokens: s.totalInputTokens + (live?.inputTokens ?? 0),
            cachedTokens: s.totalCachedTokens + (live?.cachedTokens ?? 0),
            outputTokens: s.totalOutputTokens + (live?.outputTokens ?? 0),
          });
          grossInput += q.grossInput;
          cachedInput += q.cachedInput;
          uncachedInput += q.uncachedInput;
          output += q.output;
        }

        const isAbnormal = hasFailedJob || hasCancelledJob || hasInterrupted;
        const status = hasAwaitingApproval
          ? "awaiting_approval"
          : hasActiveRunning
            ? "running"
            : hasFailedJob
              ? "failed"
              : hasInterrupted
                ? "interrupted_unknown"
                : hasCancelledJob
                  ? "cancelled"
                  : latestSess.status;

        recentRuns.push({
          rootSessionId: rootId,
          latestSessionId: latestSess.id,
          title: rootSess.title ?? latestSess.title ?? null,
          status,
          bots: [...seenBots.values()],
          sessionCount: group.length,
          delegationCount,
          rolloverCount,
          stepCount,
          uncachedInput,
          cachedInput,
          output,
          cacheHitRatio: grossInput > 0 ? Math.min(1, cachedInput / grossInput) : 0,
          hasDelegation: delegationCount > 0 || seenBots.size > 1,
          hasRollover: rolloverCount > 0,
          isAbnormal,
          startedAt,
          updatedAt,
        });
      }
      recentRuns.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    const nodes = this.listNodes().map((n) => ({
      id: n.id,
      name: n.name,
      platform: n.platform,
      arch: n.arch,
      status: n.status,
      lastHeartbeat: n.lastHeartbeat,
      capabilities: n.capabilities,
      cpuLoadPct: n.cpuLoadPct ?? null,
      memoryUsedMb: n.memoryUsedMb ?? null,
      agentVersion: n.agentVersion ?? null,
    }));

    const totalQuadrant = computeTokenQuadrant({
      inputTokens: totalInput,
      cachedTokens: totalCached,
      outputTokens: totalOutput,
    });

    const hasFilters = range !== undefined || rangeHours !== undefined || botId !== undefined;
    return {
      generatedAt: now,
      ...(hasFilters
        ? {
            filters: {
              ...(range !== undefined ? { range } : {}),
              ...(rangeHours !== undefined ? { rangeHours } : {}),
              ...(botId !== undefined ? { botId } : {}),
            },
          }
        : {}),
      tokens: {
        totalInput: totalQuadrant.grossInput,
        totalCached: totalQuadrant.cachedInput,
        totalOutput: totalQuadrant.output,
        cacheHitRatio: totalQuadrant.grossInput > 0 ? Math.min(1, totalQuadrant.cachedInput / totalQuadrant.grossInput) : 0,
        uncachedInput: totalQuadrant.uncachedInput,
        weightedCostUnits: totalQuadrant.weightedCostUnits,
      },
      sessions: {
        total: totalSessions,
        byStatus: sessionsByStatus,
      },
      jobs: {
        total: totalJobs,
        byState: jobsByState,
      },
      drafts: draftCounts,
      toolStats,
      nodes,
      dailyUsage,
      byBot,
      recentRuns,
      toolLatencyByCategory,
    };
  }

  public getObservatoryStats(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    return this.getObservatoryOverview(opts);
  }

  private mapSkillDraftRow(row: Record<string, unknown>): SkillDraft {
    return {
      id: String(row.id),
      kind: row.kind as SkillDraftKind,
      sourceSession: String(row.source_session),
      title: String(row.title),
      contentMd: String(row.content_md),
      status: row.status as SkillDraftStatus,
      createdAt: Number(row.created_at),
      reviewedAt: (row.reviewed_at as number | null) ?? null,
    };
  }

  // ---------- Outbox Queries (used by Multi-Lane OutboxWorker) ----------

  public claimPendingOutbox(lane: OutboxLane, limit = 10, now = Date.now()): OutboxEffectRow[] {
    return this.coreDb.transaction(() => {
      const rows = this.coreDb.db
        .prepare(
          `SELECT * FROM outbox_effects
           WHERE lane = ? AND status = 'pending' AND next_retry_at <= ?
           ORDER BY created_at ASC LIMIT ?`,
        )
        .all(lane, now, limit) as Array<Record<string, unknown>>;

      const claimed: OutboxEffectRow[] = [];
      const markInflight = this.coreDb.db.prepare(
        "UPDATE outbox_effects SET status = 'inflight', attempts = attempts + 1, updated_at = ? WHERE id = ?",
      );
      const markJobRunning = this.coreDb.db.prepare(
        "UPDATE jobs SET state = 'running', last_activity_at = ? WHERE run_id = ? AND state = 'queued'",
      );

      for (const r of rows) {
        const sessionId = String(r.session_id);
        // Per-session ordering barrier across 'turn' and 'checkpoint' lanes
        if (lane === "turn" || lane === "checkpoint") {
          const busy = this.coreDb.db
            .prepare(
              `SELECT 1 FROM outbox_effects
               WHERE session_id = ? AND lane IN ('turn', 'checkpoint') AND status = 'inflight' LIMIT 1`,
            )
            .get(sessionId);
          if (busy) continue;
        }
        markInflight.run(now, String(r.id));
        if (String(r.effect_type) === "node.run_turn" && r.run_id) {
          markJobRunning.run(now, String(r.run_id));
        }
        claimed.push({
          id: String(r.id),
          lane: r.lane as OutboxLane,
          sessionId,
          runId: (r.run_id as string | null) ?? null,
          generation: Number(r.generation),
          effectType: String(r.effect_type),
          target: String(r.target),
          payload: JSON.parse(String(r.payload_json)),
          status: "inflight",
          attempts: Number(r.attempts) + 1,
          nextRetryAt: Number(r.next_retry_at),
          lastError: (r.last_error as string | null) ?? null,
          createdAt: Number(r.created_at),
          updatedAt: now,
        });
      }
      return claimed;
    });
  }

  public markOutboxDone(effectId: string): void {
    this.coreDb.db
      .prepare("UPDATE outbox_effects SET status = 'done', updated_at = ? WHERE id = ?")
      .run(Date.now(), effectId);
  }

  public markOutboxFailed(
    effectId: string,
    error: string,
    retryable: boolean,
    maxAttempts = 5,
    baseBackoffMs = 500,
    maxBackoffMs = 30_000,
  ): { deadLettered: boolean; unlockedCheckpointSessionId?: string } {
    const now = Date.now();
    const published: DurableEventBroadcast[] = [];
    const autoDismissed: JobsAutoDismissedNotification[] = [];
    let deadLettered = false;
    let unlockedCheckpointSessionId: string | undefined;

    this.coreDb.transaction(() => {
      const row = this.coreDb.db
        .prepare(
          "SELECT id, session_id, run_id, generation, effect_type, attempts, status FROM outbox_effects WHERE id = ?",
        )
        .get(effectId) as
        | {
            id: string;
            session_id: string;
            run_id: string | null;
            generation: number;
            effect_type: string;
            attempts: number;
            status: string;
          }
        | undefined;
      if (!row || row.status === "done" || row.status === "dead" || row.status === "retired") return;

      // Never auto-retry side-effecting node.run_turn if dispatch failed ambiguously unless explicitly retryable
      if (!retryable || row.attempts >= maxAttempts) {
        deadLettered = true;
        this.coreDb.db
          .prepare("UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?")
          .run(error, now, effectId);

        if (row.effect_type === "node.run_turn") {
          if (row.run_id) {
            this.coreDb.db
              .prepare(
                `UPDATE jobs SET state = 'failed', error_text = ?, finished_at = ?
                 WHERE run_id = ? AND state IN ('queued', 'running', 'waiting_approval')`,
              )
              .run(error, now, row.run_id);
          }

          const sess = this.getSession(row.session_id);
          if (sess && sess.status !== "closed") {
            const otherActive = this.coreDb.db
              .prepare(
                `SELECT 1 FROM jobs
                 WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'checkpointing')
                 LIMIT 1`,
              )
              .get(sess.id);
            if (!otherActive) {
              this.coreDb.db
                .prepare(
                  `UPDATE sessions
                   SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(now, sess.id);
              this.liveStepUsageBySession.delete(sess.id);
            }
            published.push(
              this.appendEventInTx(
                sess.id,
                sess.turnCount,
                row.generation,
                "error",
                {
                  type: "error",
                  code: "OUTBOX_DISPATCH_FAILED",
                  message: error,
                },
                now,
              ),
            );
          }
        } else if (row.effect_type === "git.checkpoint") {
          // Unlock checkpointing session/job so a failed git checkpoint never permanently deadlocks the session
          if (row.run_id) {
            const upd = this.coreDb.db
              .prepare(
                "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
              )
              .run(now, row.run_id);
            if (Number(upd.changes) > 0) {
              const cleared = this.autoDismissPriorFailedJobsInTx({
                sessionId: row.session_id,
                runId: row.run_id,
                now,
              });
              if (cleared.dismissedCount > 0) {
                autoDismissed.push(cleared);
              }
            }
          }
          const unlockInfo = this.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ? AND status = 'checkpointing'`,
            )
            .run(now, row.session_id);
          if (Number(unlockInfo.changes) > 0) {
            unlockedCheckpointSessionId = row.session_id;
            const sess = this.getSession(row.session_id);
            published.push(
              this.appendEventInTx(
                row.session_id,
                sess?.turnCount ?? 0,
                row.generation,
                "job_state",
                {
                  runId: row.run_id ?? undefined,
                  state: sess?.status ?? "idle",
                  reason: "checkpoint_failed_unlocked",
                  error,
                },
                now,
              ),
            );
          }
        }
        return;
      }

      const effectiveCapMs = Math.max(10, Math.min(30_000, maxBackoffMs));
      const backoffMs = Math.min(
        effectiveCapMs,
        Math.max(10, baseBackoffMs) * 2 ** Math.max(0, row.attempts - 1),
      );
      this.coreDb.db
        .prepare(
          "UPDATE outbox_effects SET status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(now + backoffMs, error, now, effectId);
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.emitJobsAutoDismissed(item);
    }

    return {
      deadLettered,
      ...(unlockedCheckpointSessionId ? { unlockedCheckpointSessionId } : {}),
    };
  }

  /**
   * Revives recently dead-lettered control-lane effects (`policy.approval_resolve`, `node.cancel`)
   * targeting `targetNodeId` back to `status = 'pending'` for immediate delivery on `node.register` reconnect.
   * Default window is 315_000ms to strictly cover NodeAgent's 310_000ms approval wait timeout.
   * Effects older than `withinMs` (by creation or last update) are never revived to prevent flapping loops.
   */
  public reviveRecentDeadControlEffects(
    targetNodeId: string,
    withinMs = DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
    now = Date.now(),
  ): number {
    const cutoff = now - Math.max(0, withinMs);
    const info = this.coreDb.db
      .prepare(
        `UPDATE outbox_effects
         SET status = 'pending', attempts = 0, next_retry_at = ?, updated_at = ?
         WHERE target = ?
           AND lane = 'control'
           AND status = 'dead'
           AND effect_type IN ('policy.approval_resolve', 'node.cancel')
           AND created_at >= ?
           AND updated_at >= ?`,
      )
      .run(now, now, targetNodeId, cutoff, cutoff);
    return Number(info.changes);
  }

  /**
   * Startup recovery for non-turn `inflight` Outbox rows orphaned by a previous Hub crash/restart.
   * Prevents permanent per-session ordering barrier deadlocks (e.g. an orphaned `git.checkpoint` row
   * blocking all future `turn` claims on that session).
   * Note: `node.run_turn` rows remain `inflight` for `reconcileNodeRuns` / `reapStaleInflightTurnRuns`
   * so we never blindly replay side-effecting turns across restarts.
   */
  public recoverOrphanedInflightEffects(opts: { maxAttempts?: number; now?: number } = {}): {
    recovered: number;
    deadLettered: number;
    unlockedCheckpointSessionIds: string[];
  } {
    const maxAttempts = opts.maxAttempts ?? 5;
    const now = opts.now ?? Date.now();
    let recovered = 0;
    let deadLettered = 0;
    const unlockedCheckpointSessionIds: string[] = [];
    const published: DurableEventBroadcast[] = [];
    const autoDismissed: JobsAutoDismissedNotification[] = [];

    this.coreDb.transaction(() => {
      const orphans = this.coreDb.db
        .prepare(
          `SELECT id, session_id, run_id, generation, effect_type, attempts
           FROM outbox_effects
           WHERE status = 'inflight' AND effect_type != 'node.run_turn'`,
        )
        .all() as Array<{
        id: string;
        session_id: string;
        run_id: string | null;
        generation: number;
        effect_type: string;
        attempts: number;
      }>;

      for (const row of orphans) {
        if (row.attempts >= maxAttempts) {
          const deadMsg = "Orphaned inflight effect exceeded maxAttempts across Hub restart";
          this.coreDb.db
            .prepare(
              "UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?",
            )
            .run(deadMsg, now, row.id);
          if (row.effect_type === "git.checkpoint") {
            if (row.run_id) {
              const upd = this.coreDb.db
                .prepare(
                  "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
                )
                .run(now, row.run_id);
              if (Number(upd.changes) > 0) {
                const cleared = this.autoDismissPriorFailedJobsInTx({
                  sessionId: row.session_id,
                  runId: row.run_id,
                  now,
                });
                if (cleared.dismissedCount > 0) {
                  autoDismissed.push(cleared);
                }
              }
            }
            const unlockInfo = this.coreDb.db
              .prepare(
                `UPDATE sessions
                 SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                     updated_at = ?
                 WHERE id = ? AND status = 'checkpointing'`,
              )
              .run(now, row.session_id);
            if (Number(unlockInfo.changes) > 0) {
              unlockedCheckpointSessionIds.push(row.session_id);
              const sess = this.getSession(row.session_id);
              published.push(
                this.appendEventInTx(
                  row.session_id,
                  sess?.turnCount ?? 0,
                  row.generation,
                  "job_state",
                  {
                    runId: row.run_id ?? undefined,
                    state: sess?.status ?? "idle",
                    reason: "checkpoint_failed_unlocked",
                    error: deadMsg,
                  },
                  now,
                ),
              );
            }
          }
          deadLettered++;
        } else {
          this.coreDb.db
            .prepare(
              "UPDATE outbox_effects SET status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
            )
            .run(now, "Recovered orphaned inflight effect after Hub restart", now, row.id);
          recovered++;
        }
      }
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.emitJobsAutoDismissed(item);
    }

    return { recovered, deadLettered, unlockedCheckpointSessionIds };
  }

  /**
   * TTL fallback for orphaned `node.run_turn` effects whose target node stayed offline past `maxOfflineMs`.
   * Fails those turns cleanly via `markOutboxFailed` so sessions never remain stuck in `running` forever.
   */
  public reapStaleInflightTurnRuns(opts: {
    maxOfflineMs?: number;
    now?: number;
    isNodeConnected?: (nodeId: string) => boolean;
  } = {}): number {
    const maxOfflineMs = opts.maxOfflineMs ?? 5 * 60_000;
    const now = opts.now ?? Date.now();
    const cutoff = now - maxOfflineMs;

    const candidates = this.coreDb.db
      .prepare(
        `SELECT o.id, o.target, o.updated_at, j.last_activity_at
         FROM outbox_effects o
         LEFT JOIN jobs j ON j.run_id = o.run_id
         WHERE o.effect_type = 'node.run_turn' AND o.status = 'inflight'`,
      )
      .all() as Array<{
      id: string;
      target: string;
      updated_at: number;
      last_activity_at: number | null;
    }>;

    let reaped = 0;
    for (const c of candidates) {
      if (opts.isNodeConnected?.(c.target)) continue;
      const lastActivity = c.last_activity_at ?? c.updated_at;
      if (lastActivity <= cutoff) {
        this.markOutboxFailed(
          c.id,
          `Orphaned inflight turn timed out after node ${c.target} remained offline for >${Math.round(maxOfflineMs / 1000)}s`,
          false,
        );
        reaped++;
      }
    }
    return reaped;
  }

  // ---------- Browser Takeovers & Profile Metadata ----------

  public createBrowserTakeover(params: CreateBrowserTakeoverParams): BrowserTakeoverRecord {
    const origin = BrowserTakeoverOriginSchema.parse(params.origin);
    const nodeId = params.nodeId.trim();
    const profileId = params.profileId.trim();
    if (!nodeId || !profileId) {
      throw new GuardrailError(
        "INVALID_TAKEOVER_PARAMS",
        "nodeId and profileId must be non-empty strings",
      );
    }

    let published: DurableEventBroadcast | null = null;
    const record = this.coreDb.transaction(() => {
      const sess = this.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }
      if (sess.status === "closed" || sess.rolledOverTo !== null) {
        throw new GuardrailError(
          "SESSION_CLOSED",
          sess.rolledOverTo !== null
            ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo}`
            : `Session ${sess.id} is closed`,
        );
      }

      const now = Date.now();
      const id = params.id?.trim() || `btk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const botId = params.botId?.trim() || sess.botId || null;
      const leaseId = params.leaseId?.trim() || null;
      const tabLabel = params.tabLabel?.trim() || null;
      const status: BrowserTakeoverStatus =
        origin === "human_interrupt" ? "in_progress" : "waiting_human";
      const reason = params.reason.trim();
      const hintUrl = params.hintUrl?.trim() || null;
      const checkUrl = params.checkUrl?.trim() || null;
      const loginUrlPattern = params.loginUrlPattern?.trim() || null;
      const screenshotArtifactId = params.screenshotArtifactId?.trim() || null;
      const requestedGeneration = sess.generation;
      const turnIndex =
        params.turnIndex !== undefined && Number.isFinite(params.turnIndex)
          ? Math.max(0, Math.trunc(params.turnIndex))
          : sess.turnCount;
      const ttlMs =
        params.expiresInMs !== undefined && Number.isFinite(params.expiresInMs)
          ? Math.trunc(params.expiresInMs)
          : DEFAULT_BROWSER_TAKEOVER_TTL_MS;
      const expiresAt = now + ttlMs;

      this.coreDb.db
        .prepare(
          `INSERT INTO browser_takeovers (
             id, session_id, bot_id, node_id, profile_id, lease_id, tab_label,
             origin, status, reason, hint_url, check_url, login_url_pattern,
             screenshot_artifact_id, requested_generation, turn_index,
             created_at, updated_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sess.id,
          botId,
          nodeId,
          profileId,
          leaseId,
          tabLabel,
          origin,
          status,
          reason,
          hintUrl,
          checkUrl,
          loginUrlPattern,
          screenshotArtifactId,
          requestedGeneration,
          turnIndex,
          now,
          now,
          expiresAt,
        );

      published = this.appendEventInTx(
        sess.id,
        turnIndex,
        requestedGeneration,
        "browser_takeover_req",
        {
          takeoverId: id,
          nodeId,
          profileId,
          ...(leaseId ? { leaseId } : {}),
          ...(tabLabel ? { tabLabel } : {}),
          origin,
          status,
          reason,
          ...(hintUrl ? { hintUrl } : {}),
          ...(checkUrl ? { checkUrl } : {}),
          ...(loginUrlPattern ? { loginUrlPattern } : {}),
          ...(screenshotArtifactId ? { screenshotArtifactId } : {}),
          requestedGeneration,
          expiresAt,
        },
        now,
      );

      return this.getBrowserTakeover(id)!;
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return record;
  }

  public markBrowserTakeoverInProgress(takeoverId: string): BrowserTakeoverRecord | null {
    return this.coreDb.transaction(() => {
      const now = Date.now();
      this.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'in_progress', updated_at = ?
           WHERE id = ? AND status = 'waiting_human'`,
        )
        .run(now, takeoverId);
      return this.getBrowserTakeover(takeoverId);
    });
  }

  public resolveBrowserTakeover(
    takeoverId: string,
    params: ResolveBrowserTakeoverParams,
  ): ResolveBrowserTakeoverResult {
    if (params.status !== "completed" && params.status !== "cancelled") {
      throw new GuardrailError(
        "INVALID_TAKEOVER_STATUS",
        `Invalid takeover resolution status: ${String(params.status)}`,
      );
    }
    const ssoStatus: BrowserSsoStatus | null =
      params.ssoStatus !== undefined ? BrowserSsoStatusSchema.parse(params.ssoStatus) : null;
    const resolvedBy = params.resolvedBy.trim() || "human";
    const resolutionNote = params.resolutionNote?.trim() || null;
    const resolvedUrl = params.resolvedUrl?.trim() || null;

    let published: DurableEventBroadcast | null = null;
    const result = this.coreDb.transaction((): ResolveBrowserTakeoverResult => {
      const existing = this.getBrowserTakeover(takeoverId);
      if (!existing) {
        throw new GuardrailError("TAKEOVER_NOT_FOUND", `Unknown browser takeover: ${takeoverId}`);
      }

      const now = Date.now();
      const sess = this.getSession(existing.sessionId);
      let supersededReason: string | undefined;
      if (!sess) {
        supersededReason = "session_not_found";
      } else if (sess.rolledOverTo !== null) {
        supersededReason = "session_rolled_over";
      } else if (sess.status === "closed") {
        supersededReason = "session_closed";
      } else if (sess.generation > existing.requestedGeneration) {
        supersededReason = "generation_advanced";
      }

      const nextStatus: BrowserTakeoverStatus = supersededReason ? "superseded" : params.status;
      const info = this.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = ?,
               resolved_by = ?,
               resolution_note = ?,
               resolved_url = ?,
               sso_status = ?,
               updated_at = ?
           WHERE id = ? AND status IN ('waiting_human', 'in_progress')`,
        )
        .run(nextStatus, resolvedBy, resolutionNote, resolvedUrl, ssoStatus, now, takeoverId);

      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "TAKEOVER_ALREADY_RESOLVED",
          `Browser takeover ${takeoverId} is already resolved (${existing.status})`,
        );
      }

      const takeover = this.getBrowserTakeover(takeoverId)!;
      if (supersededReason) {
        return {
          takeover,
          shouldResume: false,
          supersededReason,
        };
      }

      published = this.appendEventInTx(
        sess!.id,
        takeover.turnIndex ?? sess!.turnCount,
        sess!.generation,
        "browser_takeover_res",
        {
          takeoverId: takeover.id,
          nodeId: takeover.nodeId,
          profileId: takeover.profileId,
          ...(takeover.leaseId ? { leaseId: takeover.leaseId } : {}),
          status: takeover.status,
          resolvedBy,
          ...(resolvedUrl ? { resolvedUrl } : {}),
          ...(ssoStatus ? { ssoStatus } : {}),
          ...(resolutionNote ? { resolutionNote } : {}),
        },
        now,
      );

      return {
        takeover,
        shouldResume: true,
      };
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return result;
  }

  public getBrowserTakeover(takeoverId: string): BrowserTakeoverRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM browser_takeovers WHERE id = ?")
      .get(takeoverId) as Record<string, unknown> | undefined;
    return row ? this.mapBrowserTakeoverRow(row) : null;
  }

  public listPendingBrowserTakeovers(
    filter?: PendingBrowserTakeoverFilter,
  ): BrowserTakeoverRecord[] {
    const conditions: string[] = ["status IN ('waiting_human', 'in_progress')"];
    const sqlParams: Array<string | number> = [];
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      sqlParams.push(filter.sessionId);
    }
    if (filter?.nodeId) {
      conditions.push("node_id = ?");
      sqlParams.push(filter.nodeId);
    }
    if (filter?.profileId) {
      conditions.push("profile_id = ?");
      sqlParams.push(filter.profileId);
    }
    const rows = this.coreDb.db
      .prepare(
        `SELECT *
         FROM browser_takeovers
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...sqlParams) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public listBrowserTakeovers(filter?: BrowserTakeoverListFilter): BrowserTakeoverRecord[] {
    const conditions: string[] = [];
    const sqlParams: Array<string | number> = [];
    const statusFilter = filter?.status;

    if (statusFilter === "open") {
      conditions.push("status IN ('waiting_human', 'in_progress')");
    } else if (statusFilter !== undefined && statusFilter !== "all") {
      const validStatus = BrowserTakeoverStatusSchema.parse(statusFilter);
      conditions.push("status = ?");
      sqlParams.push(validStatus);
    }
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      sqlParams.push(filter.sessionId);
    }
    if (filter?.nodeId) {
      conditions.push("node_id = ?");
      sqlParams.push(filter.nodeId);
    }
    if (filter?.profileId) {
      conditions.push("profile_id = ?");
      sqlParams.push(filter.profileId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const isOpenOrder =
      statusFilter === "open" || statusFilter === "waiting_human" || statusFilter === "in_progress";
    const orderClause = isOpenOrder
      ? "ORDER BY created_at ASC, rowid ASC"
      : "ORDER BY created_at DESC, rowid DESC";
    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(1000, Math.trunc(filter.limit)))
        : 200;
    sqlParams.push(limit);

    const rows = this.coreDb.db
      .prepare(`SELECT * FROM browser_takeovers ${whereClause} ${orderClause} LIMIT ?`)
      .all(...sqlParams) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public hasOpenBrowserTakeover(sessionId: string): boolean {
    const row = this.coreDb.db
      .prepare(
        `SELECT 1 AS has_open
         FROM browser_takeovers
         WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')
         LIMIT 1`,
      )
      .get(sessionId) as { has_open: number } | undefined;
    return Boolean(row);
  }

  public transitionSessionToPausedIfTakeoverOpen(sessionId: string): boolean {
    return this.coreDb.transaction(() => {
      if (!this.hasOpenBrowserTakeover(sessionId)) {
        return false;
      }
      const now = Date.now();
      const info = this.coreDb.db
        .prepare(
          `UPDATE sessions
           SET status = 'paused', updated_at = ?
           WHERE id = ? AND status IN ('idle', 'running') AND rolled_over_to IS NULL`,
        )
        .run(now, sessionId);
      return Number(info.changes) > 0;
    });
  }

  public peekUndispatchedTakeoverResumes(sessionId: string): BrowserTakeoverRecord[] {
    const sess = this.getSession(sessionId);
    if (!sess || sess.status === "closed" || sess.rolledOverTo !== null) {
      return [];
    }
    const rows = this.coreDb.db
      .prepare(
        `SELECT *
         FROM browser_takeovers
         WHERE session_id = ?
           AND status IN ('completed', 'cancelled')
           AND resume_dispatched_at IS NULL
           AND requested_generation = ?
         ORDER BY updated_at ASC, created_at ASC, rowid ASC`,
      )
      .all(sess.id, sess.generation) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public markTakeoverResumeDispatched(takeoverId: string): boolean {
    const now = Date.now();
    const info = this.coreDb.db
      .prepare(
        `UPDATE browser_takeovers
         SET resume_dispatched_at = ?, updated_at = ?
         WHERE id = ? AND resume_dispatched_at IS NULL`,
      )
      .run(now, now, takeoverId);
    return Number(info.changes) > 0;
  }

  public expireStaleBrowserTakeovers(now = Date.now()): BrowserTakeoverRecord[] {
    const published: DurableEventBroadcast[] = [];
    const expiredRecords: BrowserTakeoverRecord[] = [];

    this.coreDb.transaction(() => {
      const staleRows = this.coreDb.db
        .prepare(
          `SELECT id
           FROM browser_takeovers
           WHERE status IN ('waiting_human', 'in_progress')
             AND expires_at IS NOT NULL
             AND expires_at <= ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(now) as Array<{ id: string }>;

      if (staleRows.length === 0) return;

      const updTakeover = this.coreDb.db.prepare(
        `UPDATE browser_takeovers
         SET status = 'expired',
             resolved_by = COALESCE(resolved_by, 'system:expired'),
             resolution_note = COALESCE(resolution_note, 'Takeover expired before human completion'),
             updated_at = ?
         WHERE id = ? AND status IN ('waiting_human', 'in_progress')`,
      );
      const affectedSessionIds = new Set<string>();

      for (const stale of staleRows) {
        const info = updTakeover.run(now, stale.id);
        if (Number(info.changes) === 0) continue;
        const record = this.getBrowserTakeover(stale.id);
        if (!record) continue;
        expiredRecords.push(record);
        affectedSessionIds.add(record.sessionId);

        const sess = this.getSession(record.sessionId);
        if (sess) {
          published.push(
            this.appendEventInTx(
              sess.id,
              record.turnIndex ?? sess.turnCount,
              sess.generation,
              "browser_takeover_res",
              {
                takeoverId: record.id,
                nodeId: record.nodeId,
                profileId: record.profileId,
                ...(record.leaseId ? { leaseId: record.leaseId } : {}),
                status: "expired",
                resolvedBy: record.resolvedBy ?? "system:expired",
                ...(record.resolutionNote ? { resolutionNote: record.resolutionNote } : {}),
              },
              now,
            ),
          );
        }
      }

      const resumeSessionStmt = this.coreDb.db.prepare(
        `UPDATE sessions
         SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
             updated_at = ?
         WHERE id = ? AND status = 'paused' AND rolled_over_to IS NULL`,
      );
      for (const sessionId of affectedSessionIds) {
        if (!this.hasOpenBrowserTakeover(sessionId) && !this.hasPendingDecision(sessionId)) {
          resumeSessionStmt.run(now, sessionId);
        }
      }
    });

    for (const evt of published) {
      this.eventBus.emitDurable(evt);
    }

    return expiredRecords;
  }

  // ---------- Structured Decision Cards (nous_ask_decision) ----------

  private mapDecisionRow(row: Record<string, unknown>): DecisionRequestRecord {
    let options: DecisionOption[] = [];
    try {
      const parsed = JSON.parse(String(row.options_json ?? "[]"));
      if (Array.isArray(parsed)) options = parsed as DecisionOption[];
    } catch {
      options = [];
    }
    let selectedOptionIds: string[] | null = null;
    if (typeof row.selected_option_ids_json === "string" && row.selected_option_ids_json.trim()) {
      try {
        const parsed = JSON.parse(row.selected_option_ids_json);
        if (Array.isArray(parsed)) {
          selectedOptionIds = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        selectedOptionIds = null;
      }
    }
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      botId: String(row.bot_id),
      title: String(row.title),
      contextMd: (row.context_md as string | null) ?? null,
      question: String(row.question),
      options,
      multiSelect: Number(row.multi_select ?? 0) === 1,
      allowCustomText: Number(row.allow_custom_text ?? 1) === 1,
      status: row.status as DecisionStatus,
      selectedOptionIds,
      customText: (row.custom_text as string | null) ?? null,
      answeredBy: (row.answered_by as string | null) ?? null,
      requestedGeneration: Number(row.requested_generation ?? 1),
      turnIndex:
        row.turn_index !== null && row.turn_index !== undefined ? Number(row.turn_index) : null,
      resumeDispatchedAt:
        row.resume_dispatched_at !== null && row.resume_dispatched_at !== undefined
          ? Number(row.resume_dispatched_at)
          : null,
      createdAt: Number(row.created_at),
      answeredAt:
        row.answered_at !== null && row.answered_at !== undefined ? Number(row.answered_at) : null,
    };
  }

  public createDecisionRequest(params: CreateDecisionRequestParams): DecisionRequestRecord {
    const validated = AskDecisionInputSchema.safeParse({
      title: params.title,
      question: params.question,
      contextMd: params.contextMd,
      options: params.options,
      multiSelect: params.multiSelect ?? false,
      allowCustomText: params.allowCustomText ?? true,
    });
    if (!validated.success) {
      throw new GuardrailError(
        "INVALID_DECISION_PARAMS",
        validated.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "),
      );
    }

    const input = validated.data;
    const usedIds = new Set<string>();
    const normalizedOptions: DecisionOption[] = input.options.map((opt, idx) => {
      let optId = opt.id?.trim() || `opt_${idx + 1}`;
      if (opt.id?.trim() && usedIds.has(optId)) {
        throw new GuardrailError("DUPLICATE_DECISION_OPTION_ID", `Duplicate decision option id: "${optId}"`);
      }
      while (usedIds.has(optId)) {
        optId = `opt_${idx + 1}_${usedIds.size + 1}`;
      }
      usedIds.add(optId);
      return {
        id: optId,
        label: opt.label,
        ...(opt.description !== undefined && opt.description.trim()
          ? { description: opt.description.trim() }
          : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
      };
    });

    let published: DurableEventBroadcast | null = null;
    const record = this.coreDb.transaction(() => {
      const sess = this.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }
      if (sess.status === "closed" || sess.rolledOverTo !== null) {
        throw new GuardrailError(
          "SESSION_CLOSED",
          sess.rolledOverTo !== null
            ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo}`
            : `Session ${sess.id} is closed`,
        );
      }

      const now = Date.now();
      const id = params.id?.trim() || `dec_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const botId = params.botId?.trim() || sess.botId;
      const contextMd = input.contextMd?.trim() ? input.contextMd.trim() : null;
      const requestedGeneration = sess.generation;
      const turnIndex =
        params.turnIndex !== undefined && Number.isFinite(params.turnIndex)
          ? Math.max(0, Math.trunc(params.turnIndex))
          : sess.turnCount;

      this.coreDb.db
        .prepare(
          `INSERT INTO decision_requests (
             id, session_id, bot_id, title, context_md, question, options_json,
             multi_select, allow_custom_text, status, requested_generation, turn_index, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          sess.id,
          botId,
          input.title,
          contextMd,
          input.question,
          JSON.stringify(normalizedOptions),
          input.multiSelect ? 1 : 0,
          input.allowCustomText ? 1 : 0,
          requestedGeneration,
          turnIndex,
          now,
        );

      published = this.appendEventInTx(
        sess.id,
        turnIndex,
        requestedGeneration,
        "decision_requested",
        {
          decisionId: id,
          title: input.title,
          ...(contextMd ? { contextMd } : {}),
          question: input.question,
          options: normalizedOptions,
          multiSelect: input.multiSelect,
          allowCustomText: input.allowCustomText,
          status: "pending",
          requestedGeneration,
        },
        now,
      );

      return this.getDecisionRequest(id)!;
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return record;
  }

  public getDecisionRequest(decisionId: string): DecisionRequestRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM decision_requests WHERE id = ?")
      .get(decisionId) as Record<string, unknown> | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  public listDecisionRequests(filter?: DecisionListFilter): DecisionRequestRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.status && filter.status !== "all") {
      const valid = DecisionStatusSchema.parse(filter.status);
      conditions.push("status = ?");
      args.push(valid);
    }
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.botId) {
      conditions.push("bot_id = ?");
      args.push(filter.botId);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const orderClause =
      filter?.status === "pending"
        ? "ORDER BY created_at ASC, rowid ASC"
        : "ORDER BY created_at DESC, rowid DESC";
    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(1000, Math.trunc(filter.limit)))
        : 200;
    args.push(limit);

    const rows = this.coreDb.db
      .prepare(`SELECT * FROM decision_requests ${whereClause} ${orderClause} LIMIT ?`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapDecisionRow(row));
  }

  public listPendingDecisions(filter?: {
    sessionId?: string;
    botId?: string;
    limit?: number;
  }): DecisionRequestRecord[] {
    return this.listDecisionRequests({ ...filter, status: "pending" });
  }

  public hasPendingDecision(sessionId: string): boolean {
    const row = this.coreDb.db
      .prepare(
        `SELECT 1 AS has_pending
         FROM decision_requests
         WHERE session_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(sessionId) as { has_pending: number } | undefined;
    return Boolean(row);
  }

  public transitionSessionToPausedIfDecisionPending(sessionId: string): boolean {
    return this.coreDb.transaction(() => {
      if (!this.hasPendingDecision(sessionId)) {
        return false;
      }
      const now = Date.now();
      const info = this.coreDb.db
        .prepare(
          `UPDATE sessions
           SET status = 'paused', updated_at = ?
           WHERE id = ? AND status IN ('idle', 'running') AND rolled_over_to IS NULL`,
        )
        .run(now, sessionId);
      return Number(info.changes) > 0;
    });
  }

  public answerDecisionRequest(
    decisionId: string,
    rawParams: AnswerDecisionParams,
  ): AnswerDecisionResult {
    const parsed = DecisionAnswerInputSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new GuardrailError(
        "INVALID_DECISION_ANSWER",
        parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "),
      );
    }
    const selectedOptionIds = [...new Set((parsed.data.selectedOptionIds ?? []).map((s) => s.trim()).filter(Boolean))];
    const customText = parsed.data.customText?.trim() ? parsed.data.customText.trim() : null;
    const answeredBy = parsed.data.answeredBy?.trim() || "owner";

    if (selectedOptionIds.length === 0 && !customText) {
      throw new GuardrailError(
        "EMPTY_DECISION_ANSWER",
        "Decision answer requires at least one selected option or non-empty customText",
      );
    }

    let published: DurableEventBroadcast | null = null;
    const result = this.coreDb.transaction((): AnswerDecisionResult => {
      const existing = this.getDecisionRequest(decisionId);
      if (!existing) {
        throw new GuardrailError("DECISION_NOT_FOUND", `Unknown decision request: ${decisionId}`);
      }
      if (existing.status !== "pending") {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved (${existing.status})`,
        );
      }

      if (!existing.multiSelect && selectedOptionIds.length > 1) {
        throw new GuardrailError(
          "INVALID_DECISION_ANSWER",
          "Single-select decision accepts at most one selectedOptionId",
        );
      }
      if (!existing.allowCustomText && customText) {
        throw new GuardrailError(
          "CUSTOM_TEXT_NOT_ALLOWED",
          `Decision request ${decisionId} does not allow custom text responses`,
        );
      }
      const optionById = new Map(existing.options.map((o) => [o.id, o]));
      for (const optId of selectedOptionIds) {
        if (!optionById.has(optId)) {
          throw new GuardrailError(
            "INVALID_DECISION_OPTION",
            `Unknown option id "${optId}" for decision ${decisionId}`,
          );
        }
      }

      const now = Date.now();
      const sess = this.getSession(existing.sessionId);
      let supersededReason: string | undefined;
      if (!sess) {
        supersededReason = "session_not_found";
      } else if (sess.rolledOverTo !== null) {
        supersededReason = "session_rolled_over";
      } else if (sess.status === "closed") {
        supersededReason = "session_closed";
      } else if (sess.generation > existing.requestedGeneration) {
        supersededReason = "generation_advanced";
      }

      const nextStatus: DecisionStatus = supersededReason ? "superseded" : "answered";
      const info = this.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = ?,
               selected_option_ids_json = ?,
               custom_text = ?,
               answered_by = ?,
               answered_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          nextStatus,
          selectedOptionIds.length > 0 ? JSON.stringify(selectedOptionIds) : null,
          customText,
          answeredBy,
          now,
          decisionId,
        );

      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved`,
        );
      }

      const decision = this.getDecisionRequest(decisionId)!;
      if (supersededReason) {
        return { decision, shouldResume: false, supersededReason };
      }

      const selectedLabels = selectedOptionIds
        .map((id) => optionById.get(id)?.label)
        .filter((l): l is string => Boolean(l));

      published = this.appendEventInTx(
        sess!.id,
        decision.turnIndex ?? sess!.turnCount,
        sess!.generation,
        "decision_answered",
        {
          decisionId: decision.id,
          status: "answered",
          selectedOptionIds,
          selectedLabels,
          ...(customText ? { customText } : {}),
          answeredBy,
          answeredAt: now,
        },
        now,
      );

      return { decision, shouldResume: true };
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return result;
  }

  public dismissDecisionRequest(
    decisionId: string,
    params?: DismissDecisionParams,
  ): DecisionRequestRecord {
    const dismissedBy = params?.dismissedBy?.trim() || "owner";
    const reason = params?.reason?.trim() || undefined;
    let published: DurableEventBroadcast | null = null;

    const record = this.coreDb.transaction(() => {
      const existing = this.getDecisionRequest(decisionId);
      if (!existing) {
        throw new GuardrailError("DECISION_NOT_FOUND", `Unknown decision request: ${decisionId}`);
      }
      if (existing.status !== "pending") {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved (${existing.status})`,
        );
      }
      const now = Date.now();
      const info = this.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = 'dismissed',
               answered_by = ?,
               answered_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(dismissedBy, now, decisionId);
      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved`,
        );
      }

      const updated = this.getDecisionRequest(decisionId)!;
      const sess = this.getSession(updated.sessionId);
      if (sess) {
        if (
          sess.status === "paused" &&
          sess.rolledOverTo === null &&
          !this.hasOpenBrowserTakeover(sess.id) &&
          !this.hasPendingDecision(sess.id)
        ) {
          this.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ? AND status = 'paused'`,
            )
            .run(now, sess.id);
        }
        published = this.appendEventInTx(
          sess.id,
          updated.turnIndex ?? sess.turnCount,
          sess.generation,
          "decision_dismissed",
          {
            decisionId: updated.id,
            status: "dismissed",
            answeredBy: dismissedBy,
            ...(reason ? { reason } : {}),
            answeredAt: now,
          },
          now,
        );
      }
      return updated;
    });

    if (published) {
      this.eventBus.emitDurable(published);
    }

    return record;
  }

  public peekUndispatchedDecisionResumes(sessionId: string): DecisionRequestRecord[] {
    const sess = this.getSession(sessionId);
    if (!sess || sess.status === "closed" || sess.rolledOverTo !== null) {
      return [];
    }
    const rows = this.coreDb.db
      .prepare(
        `SELECT *
         FROM decision_requests
         WHERE session_id = ?
           AND status = 'answered'
           AND resume_dispatched_at IS NULL
           AND requested_generation = ?
         ORDER BY answered_at ASC, created_at ASC, rowid ASC`,
      )
      .all(sess.id, sess.generation) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapDecisionRow(row));
  }

  public markDecisionResumeDispatched(decisionId: string): boolean {
    const now = Date.now();
    const info = this.coreDb.db
      .prepare(
        `UPDATE decision_requests
         SET resume_dispatched_at = ?
         WHERE id = ? AND resume_dispatched_at IS NULL`,
      )
      .run(now, decisionId);
    return Number(info.changes) > 0;
  }

  public upsertBrowserProfileMeta(
    nodeId: string,
    profileId: string,
    patch: BrowserProfileMetaUpsert,
  ): BrowserProfileMeta {
    const cleanNodeId = nodeId.trim();
    const cleanProfileId = profileId.trim();
    if (!cleanNodeId || !cleanProfileId) {
      throw new GuardrailError(
        "INVALID_BROWSER_PROFILE_META",
        "nodeId and profileId must be non-empty strings",
      );
    }
    const parsed = BrowserProfileMetaUpsertSchema.parse(patch);
    const now = Date.now();

    return this.coreDb.transaction(() => {
      const existing = this.getBrowserProfileMeta(cleanNodeId, cleanProfileId);
      const nextCheckUrl =
        parsed.checkUrl !== undefined
          ? parsed.checkUrl?.trim() || null
          : (existing?.checkUrl ?? null);
      const nextLoginUrlPattern =
        parsed.loginUrlPattern !== undefined
          ? parsed.loginUrlPattern?.trim() || null
          : (existing?.loginUrlPattern ?? null);
      const nextLastSsoStatus =
        parsed.lastSsoStatus !== undefined
          ? parsed.lastSsoStatus
          : (existing?.lastSsoStatus ?? null);
      const nextLastSsoUrl =
        parsed.lastSsoUrl !== undefined
          ? parsed.lastSsoUrl?.trim() || null
          : (existing?.lastSsoUrl ?? null);
      const nextLastSsoDetail =
        parsed.lastSsoDetail !== undefined
          ? parsed.lastSsoDetail
          : (existing?.lastSsoDetail ?? null);
      const nextLastCheckedAt =
        parsed.lastCheckedAt !== undefined
          ? parsed.lastCheckedAt
          : (existing?.lastCheckedAt ?? null);

      this.coreDb.db
        .prepare(
          `INSERT INTO browser_profiles_meta (
             node_id, profile_id, check_url, login_url_pattern,
             last_sso_status, last_sso_url, last_sso_detail, last_checked_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id, profile_id) DO UPDATE SET
             check_url = excluded.check_url,
             login_url_pattern = excluded.login_url_pattern,
             last_sso_status = excluded.last_sso_status,
             last_sso_url = excluded.last_sso_url,
             last_sso_detail = excluded.last_sso_detail,
             last_checked_at = excluded.last_checked_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          cleanNodeId,
          cleanProfileId,
          nextCheckUrl,
          nextLoginUrlPattern,
          nextLastSsoStatus,
          nextLastSsoUrl,
          nextLastSsoDetail,
          nextLastCheckedAt,
          now,
        );

      return this.getBrowserProfileMeta(cleanNodeId, cleanProfileId)!;
    });
  }

  public getBrowserProfileMeta(nodeId: string, profileId: string): BrowserProfileMeta | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM browser_profiles_meta WHERE node_id = ? AND profile_id = ?")
      .get(nodeId, profileId) as Record<string, unknown> | undefined;
    return row ? this.mapBrowserProfileMetaRow(row) : null;
  }

  public listBrowserProfilesMeta(nodeId?: string): BrowserProfileMeta[] {
    const rows = nodeId
      ? (this.coreDb.db
          .prepare(
            "SELECT * FROM browser_profiles_meta WHERE node_id = ? ORDER BY profile_id ASC",
          )
          .all(nodeId) as Array<Record<string, unknown>>)
      : (this.coreDb.db
          .prepare("SELECT * FROM browser_profiles_meta ORDER BY node_id ASC, profile_id ASC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapBrowserProfileMetaRow(row));
  }

  // ---------- Internal helpers ----------

  private mapBrowserTakeoverRow(row: Record<string, unknown>): BrowserTakeoverRecord {
    const originParsed = BrowserTakeoverOriginSchema.safeParse(row.origin);
    const statusParsed = BrowserTakeoverStatusSchema.safeParse(row.status);
    const ssoParsed =
      typeof row.sso_status === "string"
        ? BrowserSsoStatusSchema.safeParse(row.sso_status)
        : null;

    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      botId: typeof row.bot_id === "string" && row.bot_id.length > 0 ? row.bot_id : null,
      nodeId: String(row.node_id),
      profileId: String(row.profile_id),
      leaseId: typeof row.lease_id === "string" && row.lease_id.length > 0 ? row.lease_id : null,
      tabLabel:
        typeof row.tab_label === "string" && row.tab_label.length > 0 ? row.tab_label : null,
      origin: originParsed.success ? originParsed.data : "bot_request",
      status: statusParsed.success ? statusParsed.data : "waiting_human",
      reason: String(row.reason ?? ""),
      hintUrl: typeof row.hint_url === "string" ? row.hint_url : null,
      checkUrl: typeof row.check_url === "string" ? row.check_url : null,
      loginUrlPattern: typeof row.login_url_pattern === "string" ? row.login_url_pattern : null,
      screenshotArtifactId:
        typeof row.screenshot_artifact_id === "string" && row.screenshot_artifact_id.length > 0
          ? row.screenshot_artifact_id
          : null,
      requestedGeneration: Number(row.requested_generation),
      turnIndex:
        row.turn_index !== null && row.turn_index !== undefined ? Number(row.turn_index) : null,
      resolvedBy:
        typeof row.resolved_by === "string" && row.resolved_by.length > 0 ? row.resolved_by : null,
      resolutionNote: typeof row.resolution_note === "string" ? row.resolution_note : null,
      resolvedUrl: typeof row.resolved_url === "string" ? row.resolved_url : null,
      ssoStatus: ssoParsed && ssoParsed.success ? ssoParsed.data : null,
      resumeDispatchedAt:
        row.resume_dispatched_at !== null && row.resume_dispatched_at !== undefined
          ? Number(row.resume_dispatched_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      expiresAt:
        row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
    };
  }

  private mapBrowserProfileMetaRow(row: Record<string, unknown>): BrowserProfileMeta {
    const ssoParsed =
      typeof row.last_sso_status === "string"
        ? BrowserSsoStatusSchema.safeParse(row.last_sso_status)
        : null;

    return {
      nodeId: String(row.node_id),
      profileId: String(row.profile_id),
      checkUrl: typeof row.check_url === "string" ? row.check_url : null,
      loginUrlPattern: typeof row.login_url_pattern === "string" ? row.login_url_pattern : null,
      lastSsoStatus: ssoParsed && ssoParsed.success ? ssoParsed.data : null,
      lastSsoUrl: typeof row.last_sso_url === "string" ? row.last_sso_url : null,
      lastSsoDetail: typeof row.last_sso_detail === "string" ? row.last_sso_detail : null,
      lastCheckedAt:
        row.last_checked_at !== null && row.last_checked_at !== undefined
          ? Number(row.last_checked_at)
          : null,
      updatedAt: Number(row.updated_at),
    };
  }

  private appendEventInTx(
    sessionId: string,
    turnIndex: number,
    generation: number,
    kind: string,
    payload: unknown,
    createdAt: number,
    durationMs?: number,
  ): DurableEventBroadcast {
    const eventId = `evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const info = this.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(eventId, sessionId, turnIndex, generation, kind, JSON.stringify(payload), durationMs ?? null, createdAt);

    return {
      seq: Number(info.lastInsertRowid),
      eventId,
      sessionId,
      turnIndex,
      generation,
      kind,
      payload,
      createdAt,
    };
  }

  private indexFtsInTx(
    sessionId: string,
    botId: string,
    turnIndex: number,
    role: string,
    content: string,
  ): void {
    this.coreDb.db
      .prepare(
        "INSERT INTO session_fts (session_id, bot_id, turn_index, role, content) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionId, botId, turnIndex, role, content);
  }

  /**
   * Lists unresolved L2 approval requests across all non-closed sessions for the Needs You inbox.
   */
  public listPendingApprovals(limit = 50): PendingApprovalSummary[] {
    const reqRows = this.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.created_at, s.bot_id, s.node_id, s.title, s.status, s.generation, e.generation AS ev_generation
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.kind = 'approval_req' AND e.superseded = 0 AND s.status != 'closed'
         ORDER BY e.seq DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 3, 100)) as Array<Record<string, unknown>>;

    if (reqRows.length === 0) return [];

    const resRows = this.coreDb.db
      .prepare("SELECT payload_json FROM session_events WHERE kind = 'approval_res'")
      .all() as Array<{ payload_json: string }>;
    const resolvedIds = new Set<string>();
    for (const r of resRows) {
      try {
        const p = JSON.parse(r.payload_json) as { approvalId?: string };
        if (p.approvalId) resolvedIds.add(p.approvalId);
      } catch {
        // ignore malformed json
      }
    }

    const out: PendingApprovalSummary[] = [];
    const seen = new Set<string>();
    for (const row of reqRows) {
      // Ignore approvals superseded by a newer generation (e.g. cancelled/rolled back)
      if (Number(row.ev_generation) < Number(row.generation)) continue;
      try {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const approvalId = String(p.approvalId ?? "");
        if (!approvalId || resolvedIds.has(approvalId) || seen.has(approvalId)) continue;
        seen.add(approvalId);
        out.push({
          approvalId,
          sessionId: String(row.session_id),
          botId: String(row.bot_id),
          nodeId: String(row.node_id),
          sessionTitle: (row.title as string | null) ?? null,
          toolName: String(p.toolName ?? "tool"),
          summary: String(p.summary ?? ""),
          ...(typeof p.commandPreview === "string" ? { commandPreview: p.commandPreview } : {}),
          ...(typeof p.matchedRule === "string" && p.matchedRule.trim().length > 0
            ? { matchedRule: p.matchedRule }
            : {}),
          ...(typeof p.matchedSnippet === "string" && p.matchedSnippet.trim().length > 0
            ? { matchedSnippet: p.matchedSnippet }
            : {}),
          level: String(p.level ?? "L2"),
          ...(typeof p.source === "string" ? { source: p.source } : {}),
          ...(p.rawInput !== undefined ? { rawInput: p.rawInput } : {}),
          createdAt: Number(row.created_at),
        });
        if (out.length >= limit) break;
      } catch {
        // ignore malformed json
      }
    }
    return out;
  }

  /**
   * Automatically dismisses stale failed/stalled/interrupted jobs belonging to the same session
   * (or the same `cron_job_id`) once a newer turn/run completes successfully.
   */
  private autoDismissPriorFailedJobsInTx(opts: {
    sessionId: string;
    runId?: string | null;
    now: number;
  }): JobsAutoDismissedNotification {
    const jobRow = opts.runId
      ? (this.coreDb.db
          .prepare("SELECT cron_job_id FROM jobs WHERE run_id = ?")
          .get(opts.runId) as { cron_job_id: string | null } | undefined)
      : undefined;
    const sessRow = this.coreDb.db
      .prepare("SELECT entity_key FROM sessions WHERE id = ?")
      .get(opts.sessionId) as { entity_key: string | null } | undefined;

    const cronJobId =
      jobRow?.cron_job_id?.trim() ||
      (sessRow?.entity_key?.startsWith("cron:")
        ? sessRow.entity_key.slice("cron:".length).trim()
        : "") ||
      null;

    let dismissedCount = 0;

    // 1. Dismiss earlier failed jobs on the same session
    const sessInfo = this.coreDb.db
      .prepare(
        `UPDATE jobs SET dismissed_at = ?
         WHERE session_id = ?
           AND state IN ('failed', 'stalled', 'interrupted_unknown')
           AND dismissed_at IS NULL`,
      )
      .run(opts.now, opts.sessionId);
    dismissedCount += Number(sessInfo.changes);

    // 2. If this run belongs to a cron job, also dismiss earlier failed runs of the same cron job
    if (cronJobId) {
      const cronEntityKey = `cron:${cronJobId}`;
      const cronInfo = this.coreDb.db
        .prepare(
          `UPDATE jobs SET dismissed_at = ?
           WHERE state IN ('failed', 'stalled', 'interrupted_unknown')
             AND dismissed_at IS NULL
             AND (
               cron_job_id = ?
               OR session_id IN (SELECT id FROM sessions WHERE entity_key = ?)
             )`,
        )
        .run(opts.now, cronJobId, cronEntityKey);
      dismissedCount += Number(cronInfo.changes);
    }

    return {
      sessionId: opts.sessionId,
      runId: opts.runId ?? null,
      cronJobId,
      dismissedCount,
      timestamp: opts.now,
    };
  }

  public getJob(jobId: string): JobRecord | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation,
                permission_level, state, error_text, dismissed_at, created_at, finished_at
         FROM jobs WHERE id = ?`,
      )
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      sessionId: String(row.session_id),
      parentJobId: (row.parent_job_id as string | null) ?? null,
      cronJobId: (row.cron_job_id as string | null) ?? null,
      nodeId: String(row.node_id),
      generation: Number(row.generation),
      permissionLevel: String(row.permission_level) as PermissionLevel,
      state: String(row.state),
      errorText: (row.error_text as string | null) ?? null,
      dismissedAt:
        row.dismissed_at !== null && row.dismissed_at !== undefined ? Number(row.dismissed_at) : null,
      createdAt: Number(row.created_at),
      finishedAt:
        row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null,
    };
  }

  public dismissJob(jobId: string, now = Date.now()): boolean {
    const info = this.coreDb.db
      .prepare("UPDATE jobs SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ?")
      .run(now, jobId);
    return Number(info.changes) > 0;
  }

  public dismissFailedJobs(jobIds?: string[], now = Date.now()): number {
    if (jobIds !== undefined) {
      const uniqueIds = [...new Set(jobIds.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0) return 0;
      return this.coreDb.transaction(() => {
        const stmt = this.coreDb.db.prepare(
          `UPDATE jobs SET dismissed_at = ?
           WHERE id = ?
             AND state IN ('failed', 'stalled', 'interrupted_unknown')
             AND dismissed_at IS NULL`,
        );
        let dismissed = 0;
        for (const id of uniqueIds) {
          const info = stmt.run(now, id);
          dismissed += Number(info.changes);
        }
        return dismissed;
      });
    }
    const info = this.coreDb.db
      .prepare(
        `UPDATE jobs SET dismissed_at = ?
         WHERE state IN ('failed', 'stalled', 'interrupted_unknown')
           AND dismissed_at IS NULL`,
      )
      .run(now);
    return Number(info.changes);
  }

  public listRecentFailedJobs(
    limit = 20,
    opts?: { includeDismissed?: boolean },
  ): FailedJobSummary[] {
    const dismissedFilter = opts?.includeDismissed ? "" : " AND j.dismissed_at IS NULL";
    const rows = this.coreDb.db
      .prepare(
        `SELECT j.id AS job_id, j.run_id, j.session_id, j.node_id, j.cron_job_id, j.error_text,
                j.dismissed_at, j.finished_at, j.created_at, s.bot_id, s.title
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         WHERE j.state IN ('failed', 'stalled', 'interrupted_unknown')${dismissedFilter}
         ORDER BY COALESCE(j.finished_at, j.created_at) DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      jobId: String(r.job_id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      botId: String(r.bot_id),
      nodeId: String(r.node_id),
      cronJobId: (r.cron_job_id as string | null) ?? null,
      sessionTitle: (r.title as string | null) ?? null,
      errorText: (r.error_text as string | null) ?? null,
      dismissedAt: r.dismissed_at !== null && r.dismissed_at !== undefined ? Number(r.dismissed_at) : null,
      finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
      createdAt: Number(r.created_at),
    }));
  }

  public listActiveFailedJobs(limit = 20): FailedJobSummary[] {
    return this.listRecentFailedJobs(limit, { includeDismissed: false });
  }

  // ---------- Durable Self-Lifecycle Reports (`pending_lifecycle_reports`) ----------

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
    const id = params.id ? LifecycleOperationIdSchema.parse(params.id.trim()) : `lcr_${randomUUID()}`;
    const action = LifecycleActionSchema.parse(params.action);
    const sourceKind = LifecycleSourceKindSchema.parse(params.sourceKind);
    const status = LifecycleReportStatusSchema.parse(params.status ?? "pending");
    const profile = params.profile.trim();
    const fromVersion = params.fromVersion.trim();
    const targetRef = params.targetRef.trim();
    if (!profile) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "profile is required");
    }
    if (!fromVersion) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "fromVersion is required");
    }
    if (!targetRef) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "targetRef is required");
    }
    const createdAt = params.createdAt ?? Date.now();
    const originSessionId = params.originSessionId?.trim() || null;
    const originBotId = params.originBotId?.trim() || null;
    const summaryMd = params.summaryMd ?? null;
    const logPath = params.logPath?.trim() || null;
    const completedAt = params.completedAt ?? null;

    this.coreDb.db
      .prepare(
        `INSERT INTO pending_lifecycle_reports (
          id, action, profile, source_kind, from_version, target_ref,
          origin_session_id, origin_bot_id, status, summary_md, log_path,
          created_at, completed_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        action,
        profile,
        sourceKind,
        fromVersion,
        targetRef,
        originSessionId,
        originBotId,
        status,
        summaryMd,
        logPath,
        createdAt,
        completedAt,
      );

    return this.getPendingLifecycleReport(id)!;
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
    const id = LifecycleOperationIdSchema.parse(params.id.trim());
    const action = LifecycleActionSchema.parse(params.action);
    const sourceKind = LifecycleSourceKindSchema.parse(params.sourceKind);
    const status = LifecycleReportStatusSchema.parse(params.status);
    const createdAt = params.createdAt ?? Date.now();
    const originSessionId = params.originSessionId?.trim() || null;
    const originBotId = params.originBotId?.trim() || null;
    const summaryMd = params.summaryMd ?? null;
    const logPath = params.logPath?.trim() || null;
    const completedAt = params.completedAt ?? null;

    this.coreDb.db
      .prepare(
        `INSERT INTO pending_lifecycle_reports (
          id, action, profile, source_kind, from_version, target_ref,
          origin_session_id, origin_bot_id, status, summary_md, log_path,
          created_at, completed_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          summary_md = COALESCE(excluded.summary_md, pending_lifecycle_reports.summary_md),
          log_path = COALESCE(excluded.log_path, pending_lifecycle_reports.log_path),
          completed_at = COALESCE(excluded.completed_at, pending_lifecycle_reports.completed_at),
          origin_session_id = COALESCE(pending_lifecycle_reports.origin_session_id, excluded.origin_session_id),
          origin_bot_id = COALESCE(pending_lifecycle_reports.origin_bot_id, excluded.origin_bot_id)`,
      )
      .run(
        id,
        action,
        params.profile.trim(),
        sourceKind,
        params.fromVersion.trim(),
        params.targetRef.trim(),
        originSessionId,
        originBotId,
        status,
        summaryMd,
        logPath,
        createdAt,
        completedAt,
      );

    return this.getPendingLifecycleReport(id)!;
  }

  public getPendingLifecycleReport(id: string): PendingLifecycleReportRecord | null {
    const row = this.coreDb.db
      .prepare("SELECT * FROM pending_lifecycle_reports WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapLifecycleReportRow(row) : null;
  }

  public listPendingLifecycleReports(
    opts: {
      profile?: string;
      status?: LifecycleReportStatus | LifecycleReportStatus[];
      unconsumedOnly?: boolean;
      limit?: number;
    } = {},
  ): PendingLifecycleReportRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (opts.profile?.trim()) {
      conditions.push("profile = ?");
      args.push(opts.profile.trim());
    }
    if (opts.status !== undefined) {
      const statuses = Array.isArray(opts.status) ? opts.status : [opts.status];
      const valid = statuses.map((s) => LifecycleReportStatusSchema.parse(s));
      if (valid.length > 0) {
        conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
        args.push(...valid);
      }
    }
    if (opts.unconsumedOnly) {
      conditions.push("consumed_at IS NULL");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
    args.push(limit);

    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM pending_lifecycle_reports ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLifecycleReportRow(r));
  }

  public listUnconsumedLifecycleReports(limit = 50): PendingLifecycleReportRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM pending_lifecycle_reports
         WHERE consumed_at IS NULL
           AND status IN ('pending', 'succeeded', 'rolled_back', 'failed')
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(bounded) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLifecycleReportRow(r));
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
    const existing = this.getPendingLifecycleReport(id);
    if (!existing) return null;
    const nextStatus =
      patch.status !== undefined ? LifecycleReportStatusSchema.parse(patch.status) : existing.status;
    const nextSummary = patch.summaryMd !== undefined ? patch.summaryMd : existing.summaryMd;
    const nextLogPath = patch.logPath !== undefined ? patch.logPath : existing.logPath;
    const nextCompletedAt =
      patch.completedAt !== undefined
        ? patch.completedAt
        : existing.completedAt ??
          (nextStatus === "succeeded" || nextStatus === "rolled_back" || nextStatus === "failed"
            ? Date.now()
            : null);

    this.coreDb.db
      .prepare(
        `UPDATE pending_lifecycle_reports
         SET status = ?, summary_md = ?, log_path = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(nextStatus, nextSummary, nextLogPath, nextCompletedAt, id);

    return this.getPendingLifecycleReport(id);
  }

  /**
   * Atomically claims an unconsumed terminal lifecycle report (optionally reconciling an in-flight
   * `pending` row to a terminal status in the same transaction) by setting `consumed_at = now`
   * BEFORE dispatching the post-restart resume turn, guaranteeing exact-once delivery.
   */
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
    const now = opts.now ?? Date.now();
    return this.coreDb.transaction(() => {
      const existing = this.getPendingLifecycleReport(id);
      if (!existing || existing.consumedAt !== null) {
        return null;
      }

      if (existing.status === "pending") {
        if (!opts.reconcileStatus) {
          return null;
        }
        const terminal = LifecycleTerminalReportStatusSchema.parse(opts.reconcileStatus);
        const summary = opts.summaryMd !== undefined ? opts.summaryMd : existing.summaryMd;
        const logPath = opts.logPath !== undefined ? opts.logPath : existing.logPath;
        const completedAt = opts.completedAt ?? existing.completedAt ?? now;
        const reconcileInfo = this.coreDb.db
          .prepare(
            `UPDATE pending_lifecycle_reports
             SET status = ?, summary_md = ?, log_path = ?, completed_at = ?, consumed_at = ?
             WHERE id = ? AND status = 'pending' AND consumed_at IS NULL`,
          )
          .run(terminal, summary, logPath, completedAt, now, id);
        if (Number(reconcileInfo.changes) !== 1) {
          return null;
        }
        return this.getPendingLifecycleReport(id);
      }

      if (
        existing.status !== "succeeded" &&
        existing.status !== "rolled_back" &&
        existing.status !== "failed"
      ) {
        return null;
      }

      const nextSummary = opts.summaryMd !== undefined ? opts.summaryMd : existing.summaryMd;
      const nextLogPath = opts.logPath !== undefined ? opts.logPath : existing.logPath;
      const claimInfo = this.coreDb.db
        .prepare(
          `UPDATE pending_lifecycle_reports
           SET summary_md = ?, log_path = ?, consumed_at = ?
           WHERE id = ?
             AND consumed_at IS NULL
             AND status IN ('succeeded', 'rolled_back', 'failed')`,
        )
        .run(nextSummary, nextLogPath, now, id);
      if (Number(claimInfo.changes) !== 1) {
        return null;
      }
      return this.getPendingLifecycleReport(id);
    });
  }

  private mapLifecycleReportRow(row: Record<string, unknown>): PendingLifecycleReportRecord {
    return {
      id: String(row.id),
      action: String(row.action) as LifecycleAction,
      profile: String(row.profile),
      sourceKind: String(row.source_kind) as LifecycleSourceKind,
      fromVersion: String(row.from_version),
      targetRef: String(row.target_ref),
      originSessionId: (row.origin_session_id as string | null) ?? null,
      originBotId: (row.origin_bot_id as string | null) ?? null,
      status: String(row.status) as LifecycleReportStatus,
      summaryMd: (row.summary_md as string | null) ?? null,
      logPath: (row.log_path as string | null) ?? null,
      createdAt: Number(row.created_at),
      completedAt:
        row.completed_at !== null && row.completed_at !== undefined
          ? Number(row.completed_at)
          : null,
      consumedAt:
        row.consumed_at !== null && row.consumed_at !== undefined
          ? Number(row.consumed_at)
          : null,
    };
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    let latestPlan: SessionPlanSnapshot | null = null;
    if (typeof row.latest_plan_json === "string" && row.latest_plan_json.trim().length > 0) {
      try {
        const parsed = SessionPlanSnapshotSchema.safeParse(JSON.parse(row.latest_plan_json));
        if (parsed.success) latestPlan = parsed.data;
      } catch {
        latestPlan = null;
      }
    }
    let effectiveToolGroups: McpToolGroup[] | null = null;
    if (
      typeof row.effective_tool_groups_json === "string" &&
      row.effective_tool_groups_json.trim().length > 0
    ) {
      try {
        const parsed = JSON.parse(row.effective_tool_groups_json);
        if (Array.isArray(parsed)) {
          const valid: McpToolGroup[] = [];
          for (const g of parsed) {
            const p = McpToolGroupSchema.safeParse(g);
            if (p.success) valid.push(p.data);
          }
          effectiveToolGroups = valid;
        }
      } catch {
        effectiveToolGroups = null;
      }
    }
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      nodeId: String(row.node_id),
      parentSessionId: (row.parent_session_id as string | null) ?? null,
      rootSessionId: String(row.root_session_id),
      edgeKind:
        row.edge_kind === "delegation" || row.edge_kind === "rollover" ? row.edge_kind : "root",
      logicalLaneId:
        typeof row.logical_lane_id === "string" && row.logical_lane_id.trim().length > 0
          ? row.logical_lane_id.trim()
          : String(row.id),
      delegationDepth: Number(row.delegation_depth),
      entityKey: (row.entity_key as string | null) ?? null,
      title: (row.title as string | null) ?? null,
      source: (row.source as string | null) ?? null,
      projectId: (row.project_id as string | null) ?? null,
      workstreamId: (row.workstream_id as string | null) ?? null,
      stageTag: (row.stage_tag as string | null) ?? null,
      contextMode: row.context_mode === "minimal" ? "minimal" : "standard",
      worktreeId: (row.worktree_id as string | null) ?? null,
      worktreePath: (row.worktree_path as string | null) ?? null,
      branchName: (row.branch_name as string | null) ?? null,
      provider: String(row.provider),
      model: String(row.model),
      effort: row.effort as EffortLevel,
      contextWindowTokens: Number(row.context_window_tokens),
      lastTurnInputTokens: Number(row.last_turn_input_tokens),
      lastTurnContextTokens:
        row.last_turn_context_tokens !== null && row.last_turn_context_tokens !== undefined
          ? Number(row.last_turn_context_tokens)
          : null,
      peakContextTokens: Number(row.peak_context_tokens ?? 0),
      nativeSessionRef: (row.native_session_ref as string | null) ?? null,
      generation: Number(row.generation),
      status: row.status as SessionStatus,
      turnCount: Number(row.turn_count),
      stepCount: Number(row.step_count),
      totalInputTokens: Number(row.total_input_tokens),
      totalCachedTokens: Number(row.total_cached_tokens),
      totalOutputTokens: Number(row.total_output_tokens),
      continuityBrief: (row.continuity_brief as string | null) ?? null,
      rolledOverTo: (row.rolled_over_to as string | null) ?? null,
      latestPlan,
      effectiveToolGroups,
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
      firstUserPreview: null,
      lastMessagePreview: null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
