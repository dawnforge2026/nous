import type * as acp from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  type ModelRuntime,
  SessionManager,
  type SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  cloneWorktreeCow,
  createWorktree,
  removeWorktree,
  runGit,
} from "@nous/git-workspace";
import type {
  EffortLevel,
  PiRoleName,
  PiRoleProfiles,
  SessionPermissionMode,
} from "@nous/protocol";
import {
  buildStructuredToolMeta,
  extractEditPairs,
  isHubControlledMcpTool,
  isInternalDiscoveryTool,
  isPiFileToolName,
  isReadOnlyPlanShellCommand,
  isReadOnlyTaskManageAction,
  PI_EDIT_TOOLS,
  PI_READ_ONLY_TOOLS,
  requestAcpToolPermission,
  resolvePiToolPath,
} from "../permission-bridge.js";
import {
  resolvePiRoleModel,
  type PiModelRef,
} from "../role-router.js";
import { BackgroundTaskRegistry, createBackgroundTasksExtension } from "./background-tasks.js";
import { createCoreErgonomicsExtension } from "./core-ergonomics.js";
import { createWebAndDocsExtension } from "./web-and-docs.js";

type PiThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];
type PiModel = NonNullable<AgentSession["model"]>;

interface PiAssistantMessageLike {
  role: "assistant";
  stopReason?: string;
  errorMessage?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: {
      total?: number;
    };
  };
}

export type SubagentPreset = "research" | "coder" | "reviewer" | "custom";
export type SubagentWorkspaceMode = "inherit" | "worktree";
export type SubagentStatus = "running" | "completed" | "error" | "cancelled";

export const DEFAULT_SUBAGENT_MAX_DEPTH = 2;
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 6;
export const DEFAULT_SUBAGENT_MAX_TOTAL_SPAWNS_PER_TURN = 16;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 300_000;
const MAX_SUBAGENT_TIMEOUT_MS = 1_800_000;
const MAX_WRITE_DIFF_SNAPSHOT_BYTES = 512 * 1024;
const WORKTREE_CLEANUP_RETRIES = 4;

/**
 * Code-enforced read-only tool allowlist for `research` and `reviewer` presets.
 * Mutating and execution tools (`write`, `edit`, `edit_batch`, `bash`, `bash_bg`,
 * `powershell`, `task_manage`, `subagent_*`, `workflow_run`, `codemode`) are NEVER permitted.
 */
export const SUBAGENT_READ_ONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "read_document",
  "web_fetch",
  "web_search",
]);

const SUBAGENT_BUILTIN_NORMAL_TOOLS: readonly string[] = [
  "+read",
  "+write",
  "+edit",
  "+bash",
  "+grep",
  "+find",
  "+ls",
];

const SUBAGENT_BUILTIN_READ_ONLY_TOOLS: readonly string[] = [
  "-bash",
  "-edit",
  "-write",
  "-powershell",
  "+read",
  "+grep",
  "+find",
  "+ls",
];

const SUBAGENT_READ_ONLY_EXCLUDED_TOOLS: readonly string[] = [
  "write",
  "edit",
  "edit_batch",
  "bash",
  "bash_bg",
  "powershell",
  "task_manage",
  "update_plan",
  "subagent_run",
  "subagent_send",
  "subagent_manage",
  "workflow_run",
  "workflow_scope",
  "codemode",
];

const SUBAGENT_RECURSION_EXCLUDED_TOOLS: readonly string[] = [
  "subagent_run",
  "subagent_send",
  "subagent_manage",
  "workflow_run",
  "workflow_scope",
];

const VALID_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export type BudgetMetric = "tokens" | "agents" | "wallClock";

/**
 * Structured error thrown when a turn or workflow `withBudget` cap is breached.
 */
export class BudgetExceededError extends Error {
  public readonly code = "BUDGET_EXCEEDED" as const;
  public readonly metric: BudgetMetric;
  public readonly limit: number;
  public readonly actual: number;
  public readonly scopeId?: string;

  constructor(params: {
    metric: BudgetMetric;
    limit: number;
    actual: number;
    scopeId?: string;
    message?: string;
  }) {
    const defaultMsg =
      params.metric === "tokens"
        ? `Token budget exceeded: used ${params.actual} tokens (limit: ${params.limit})`
        : params.metric === "agents"
          ? `Agent spawn budget exceeded: attempted ${params.actual} agents (limit: ${params.limit})`
          : `Wall-clock budget exceeded: elapsed ${params.actual.toFixed(2)}s (limit: ${params.limit}s)`;
    super(params.message ?? defaultMsg);
    this.name = "BudgetExceededError";
    this.metric = params.metric;
    this.limit = params.limit;
    this.actual = params.actual;
    if (params.scopeId !== undefined) {
      this.scopeId = params.scopeId;
    }
  }

  public toJSON(): {
    name: string;
    code: "BUDGET_EXCEEDED";
    metric: BudgetMetric;
    limit: number;
    actual: number;
    scopeId?: string;
    message: string;
  } {
    return {
      name: this.name,
      code: this.code,
      metric: this.metric,
      limit: this.limit,
      actual: this.actual,
      ...(this.scopeId !== undefined ? { scopeId: this.scopeId } : {}),
      message: this.message,
    };
  }
}

export interface SubagentTaskInput {
  role?: string;
  prompt: string;
  preset?: SubagentPreset;
  modelRole?: PiRoleName;
  model?: string;
  effort?: EffortLevel;
  workspace?: SubagentWorkspaceMode;
  keepAlive?: boolean;
  outputSchema?: Record<string, unknown>;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface SubagentUsageStats {
  inputTokens: number;
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface SubagentResult {
  subagentId: string;
  role: string;
  preset: SubagentPreset;
  model?: string;
  status: SubagentStatus;
  text: string;
  parsed?: unknown;
  usage: SubagentUsageStats;
  durationMs: number;
  cwd: string;
  worktreePath?: string;
  keptAlive: boolean;
  error?: string;
  errorCode?: string;
}

export interface SubagentSummary {
  subagentId: string;
  role: string;
  preset: SubagentPreset;
  model?: string;
  status: SubagentStatus;
  depth: number;
  keepAlive: boolean;
  workspace: SubagentWorkspaceMode;
  cwd: string;
  worktreePath?: string;
  usage: SubagentUsageStats;
  startedAt: number;
  endedAt: number | null;
  error?: string;
}

export interface SubagentBudgetHook {
  readonly scopeId: string;
  readonly signal: AbortSignal;
  beforeSpawn: (subagentId: string) => void;
  recordTokens: (deltaTotalTokens: number) => void;
  registerChildAbort: (abortFn: () => void) => () => void;
  getBreach: () => BudgetExceededError | null;
}

export interface SubagentParentContext {
  sessionId: string;
  cwd: string;
  readOnly: boolean;
  planMode: boolean;
  currentModeId: string;
  permissionMode: SessionPermissionMode;
  permissionModeExplicit: boolean;
  bypassPermissions: boolean;
  verifiedHubMcpServerNames: ReadonlySet<string>;
  activeClient: acp.AgentContext | null;
  lastClient: acp.AgentContext | null;
  model: PiModel | undefined;
  thinkingLevel: PiThinkingLevel | undefined;
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
}

export interface SubagentManagerOptions {
  agentDir: string;
  getParentContext: () => SubagentParentContext;
  roleProfiles?: PiRoleProfiles;
  maxDepth?: number;
  maxConcurrent?: number;
  maxTotalSpawnsPerTurn?: number;
  turnMaxTokens?: number;
  turnMaxWallClockMs?: number;
  defaultTimeoutMs?: number;
  resolveModelById?: (
    modelRuntime: ModelRuntime,
    agentDir: string,
    rawModelId: string,
  ) => PiModel | undefined;
  orderToolNames?: (names: readonly string[]) => string[];
  formatToolResultText?: (result: unknown) => string;
}

interface ProvisionedWorktree {
  repoPath: string;
  worktreePath: string;
  containerDir: string;
  branch: string;
  cowStrategy: string;
}

interface SubagentRecord {
  subagentId: string;
  parentToolCallId: string;
  role: string;
  preset: SubagentPreset;
  modelLabel?: string;
  depth: number;
  workspace: SubagentWorkspaceMode;
  cwd: string;
  worktree: ProvisionedWorktree | null;
  keepAlive: boolean;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  usage: SubagentUsageStats;
  text: string;
  parsed?: unknown;
  error?: string;
  errorCode?: string;
  session: AgentSession | null;
  backgroundTasks: BackgroundTaskRegistry;
  preWriteSnapshots: Map<string, string | null>;
  activeAbort: AbortController | null;
  inFlightTurn: Promise<SubagentResult> | null;
  disposed: boolean;
}

function emptyUsage(): SubagentUsageStats {
  return {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

function addUsage(target: SubagentUsageStats, delta: SubagentUsageStats): void {
  target.inputTokens += delta.inputTokens;
  target.uncachedInputTokens += delta.uncachedInputTokens;
  target.cachedReadTokens += delta.cachedReadTokens;
  target.cachedWriteTokens += delta.cachedWriteTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens += delta.totalTokens;
  target.costUsd += delta.costUsd;
}

function cloneUsage(u: SubagentUsageStats): SubagentUsageStats {
  return { ...u };
}

function normalizePreset(raw: unknown): SubagentPreset {
  if (typeof raw !== "string") return "custom";
  const norm = raw.trim().toLowerCase();
  if (norm === "research" || norm === "coder" || norm === "reviewer" || norm === "custom") {
    return norm;
  }
  return "custom";
}

function normalizeWorkspaceMode(raw: unknown): SubagentWorkspaceMode {
  if (typeof raw === "string" && raw.trim().toLowerCase() === "worktree") {
    return "worktree";
  }
  return "inherit";
}

function normalizePiRoleName(raw: unknown): PiRoleName | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (
    norm === "coordinator" ||
    norm === "coder" ||
    norm === "research" ||
    norm === "reviewer" ||
    norm === "fast"
  ) {
    return norm;
  }
  return undefined;
}

function normalizeThinkingLevel(raw: unknown): PiThinkingLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "none") return "off";
  if (lower === "max") return "xhigh";
  if ((VALID_THINKING_LEVELS as readonly string[]).includes(lower)) {
    return lower as PiThinkingLevel;
  }
  return undefined;
}

function clampPositiveInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function defaultFormatToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    return rec.content
      .filter(
        (b): b is { type?: string; text?: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
      )
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof rec.message === "string") return rec.message;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function defaultResolveModelById(
  modelRuntime: ModelRuntime,
  _agentDir: string,
  rawModelId: string,
): PiModel | undefined {
  const trimmed = rawModelId.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const direct = modelRuntime.getModel(trimmed.slice(0, slashIdx), trimmed.slice(slashIdx + 1));
    if (direct) return direct;
  }
  const avail = modelRuntime.getAvailableSnapshot();
  const availMatch = avail.find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
  if (availMatch) return availMatch;
  return modelRuntime.getModels().find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
}

/**
 * Bounded async concurrency semaphore that honors `AbortSignal` while queued.
 */
class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    grant: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(public readonly maxConcurrent: number) {}

  public async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Subagent aborted while queued");
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.makeReleaser();
    }

    await new Promise<void>((resolveWait, rejectWait) => {
      const waiter: {
        grant: () => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = {
        grant: () => {
          if (waiter.onAbort && waiter.signal) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          resolveWait();
        },
        reject: (err) => {
          if (waiter.onAbort && waiter.signal) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          rejectWait(err);
        },
        ...(signal ? { signal } : {}),
      };

      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          waiter.reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("Subagent aborted while waiting for concurrency slot"),
          );
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });

    return this.makeReleaser();
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.grant();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}

/**
 * Extracts a JSON value from a model response (raw JSON, fenced ```json block, or balanced object/array).
 */
export function extractJsonFromModelText(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "Response is empty; expected valid JSON." };
  }

  // 1. Direct JSON parse
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // continue
  }

  // 2. Markdown code fence (```json ... ``` or ``` ... ```)
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRe.exec(trimmed)) !== null) {
    const candidate = fenceMatch[1]?.trim();
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try next fence
    }
  }

  // 3. Outermost `{...}` or `[...]`
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) {
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(firstObj, lastObj + 1)) };
    } catch {
      // continue
    }
  }
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr >= 0 && lastArr > firstArr) {
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(firstArr, lastArr + 1)) };
    } catch {
      // continue
    }
  }

  return { ok: false, error: "Could not parse valid JSON from assistant output." };
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

/**
 * Self-contained JSON Schema validator (Draft 7 / 2020-12 subset) used for subagent `outputSchema`
 * and workflow `agent({ schema })` verification with zero external dependencies.
 */
export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = "$",
): string[] {
  const errors: string[] = [];

  if (schema.const !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    const matched = schema.enum.some((opt) => JSON.stringify(opt) === serialized);
    if (!matched) {
      errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (typeof schema.type === "string") {
    if (!matchesJsonType(value, schema.type)) {
      errors.push(`${path}: expected type "${schema.type}", got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`);
      return errors;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(value, t))) {
      errors.push(`${path}: expected type in [${allowed.join(", ")}]`);
      return errors;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (sub && typeof sub === "object" && !Array.isArray(sub)) {
        errors.push(...validateJsonSchema(value, sub as Record<string, unknown>, path));
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const subSchemas = schema.anyOf.filter(
      (s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && !Array.isArray(s)),
    );
    if (subSchemas.length > 0 && !subSchemas.some((s) => validateJsonSchema(value, s, path).length === 0)) {
      errors.push(`${path}: value does not match any schema in anyOf`);
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const subSchemas = schema.oneOf.filter(
      (s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && !Array.isArray(s)),
    );
    const matchCount = subSchemas.filter((s) => validateJsonSchema(value, s, path).length === 0).length;
    if (subSchemas.length > 0 && matchCount !== 1) {
      errors.push(`${path}: value must match exactly one schema in oneOf (matched ${matchCount})`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`${path}: string does not match pattern /${schema.pattern}/`);
        }
      } catch {
        // ignore invalid regex pattern in user schema
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      value.forEach((item, idx) => {
        errors.push(...validateJsonSchema(item, itemSchema, `${path}[${idx}]`));
      });
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in rec)) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (k in rec && propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
        errors.push(...validateJsonSchema(rec[k], propSchema as Record<string, unknown>, `${path}.${k}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(rec)) {
        if (!(k in props)) {
          errors.push(`${path}: unexpected additional property "${k}"`);
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object" &&
      !Array.isArray(schema.additionalProperties)
    ) {
      const extraSchema = schema.additionalProperties as Record<string, unknown>;
      for (const k of Object.keys(rec)) {
        if (!(k in props)) {
          errors.push(...validateJsonSchema(rec[k], extraSchema, `${path}.${k}`));
        }
      }
    }
  }

  return errors;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

async function provisionSubagentWorktree(
  parentCwd: string,
  subagentId: string,
): Promise<ProvisionedWorktree | null> {
  let sourceRoot: string;
  try {
    const res = await runGit(parentCwd, ["rev-parse", "--show-toplevel"]);
    sourceRoot = res.stdout.trim();
    if (!sourceRoot) return null;
  } catch {
    return null;
  }

  const containerDir = mkdtempSync(join(tmpdir(), "nous-pi-subwt-"));
  const worktreePath = join(containerDir, "wt");
  const safeSuffix = subagentId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  const branch = `nous-subagent-${safeSuffix}-${randomUUID().replace(/-/g, "").slice(0, 6)}`;

  try {
    const cloned = await cloneWorktreeCow({
      sourceWorktreePath: sourceRoot,
      targetWorktreePath: worktreePath,
      branch,
      includeUncommitted: true,
    });
    return {
      repoPath: cloned.repoPath,
      worktreePath: cloned.worktreePath,
      containerDir,
      branch: cloned.branch,
      cowStrategy: cloned.cowStrategy,
    };
  } catch {
    // Clean partial directory before attempting standard createWorktree fallback
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      const created = await createWorktree({
        repoPath: sourceRoot,
        worktreePath,
        branch,
      });
      return {
        repoPath: sourceRoot,
        worktreePath: created.worktreePath,
        containerDir,
        branch: created.branch,
        cowStrategy: created.cowStrategy,
      };
    } catch (fallbackErr) {
      try {
        rmSync(containerDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw fallbackErr;
    }
  }
}

async function cleanupSubagentWorktree(wt: ProvisionedWorktree): Promise<void> {
  for (let attempt = 1; attempt <= WORKTREE_CLEANUP_RETRIES; attempt += 1) {
    try {
      await removeWorktree({
        repoPath: wt.repoPath,
        worktreePath: wt.worktreePath,
        force: true,
        deleteBranch: true,
      });
      break;
    } catch {
      if (attempt < WORKTREE_CLEANUP_RETRIES) {
        await sleepMs(80 * attempt);
      } else {
        // Best-effort fallback cleanup if git worktree metadata was already pruned/detached
        await runGit(wt.repoPath, ["worktree", "prune"]).catch(() => undefined);
        await runGit(wt.repoPath, ["branch", "-D", wt.branch]).catch(() => undefined);
        try {
          rmSync(wt.worktreePath, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  for (let attempt = 1; attempt <= WORKTREE_CLEANUP_RETRIES; attempt += 1) {
    try {
      if (existsSync(wt.containerDir)) {
        rmSync(wt.containerDir, { recursive: true, force: true });
      }
      break;
    } catch {
      if (attempt < WORKTREE_CLEANUP_RETRIES) {
        await sleepMs(80 * attempt);
      }
    }
  }
}

function buildPresetSystemPrompt(
  preset: SubagentPreset,
  role: string,
  childReadOnly: boolean,
  outputSchema?: Record<string, unknown>,
): string {
  const lines: string[] = [
    `You are an in-process subagent operating in role "${role}" (preset: ${preset}).`,
    "Complete the assigned task directly, accurately, and concisely. Return a clear, self-contained final result.",
  ];
  if (preset === "research") {
    lines.push(
      "You are strictly read-only. Gather facts using read/grep/find/ls/read_document/web_fetch/web_search and cite exact file paths and findings.",
    );
  } else if (preset === "reviewer") {
    lines.push(
      "You are an independent read-only code reviewer. Inspect code critically for bugs, regressions, security issues, and missing edge cases. Do not assume previous claims are correct.",
    );
  } else if (preset === "coder") {
    lines.push(
      childReadOnly
        ? "Parent session is in read-only mode; analyze and propose changes without mutating files."
        : "Implement clean, minimal, verified changes within your workspace and report exact files changed and verification results.",
    );
  }
  if (outputSchema) {
    lines.push(
      `Your final answer MUST be valid JSON conforming strictly to this JSON Schema (output ONLY JSON with no surrounding prose):\n${JSON.stringify(outputSchema)}`,
    );
  }
  return lines.join("\n");
}

function buildToolCallDiffBlocks(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  preWriteSnapshot: string | null | undefined,
): acp.ToolCallContent[] {
  const lower = toolName.toLowerCase();
  if (lower === "edit" || lower === "edit_batch") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath) return [];
    let absPath: string;
    try {
      absPath = resolvePiToolPath(rawPath, cwd);
    } catch {
      return [];
    }
    return extractEditPairs(args).map((p) => ({
      type: "diff" as const,
      path: absPath,
      oldText: p.oldText,
      newText: p.newText,
    }));
  }
  if (lower === "write") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath) return [];
    let absPath: string;
    try {
      absPath = resolvePiToolPath(rawPath, cwd);
    } catch {
      return [];
    }
    const newText = typeof args.content === "string" ? args.content : "";
    return [{ type: "diff" as const, path: absPath, oldText: preWriteSnapshot ?? null, newText }];
  }
  return [];
}

/**
 * Manages the full lifecycle of in-process Pi 1.12 SDK subagents sharing the parent
 * `ModelRuntime` and connection pool, enforcing monotonic permissions, hard recursion/concurrency/
 * spawn/budget caps, native ACP `_meta.subagentId` streaming, and zero-leak cleanup.
 */
export class SubagentManager {
  public readonly maxDepth: number;
  public readonly maxConcurrent: number;
  public readonly maxTotalSpawnsPerTurn: number;
  public readonly defaultTimeoutMs: number;

  private readonly agentDir: string;
  private readonly getParentContext: () => SubagentParentContext;
  private readonly roleProfiles?: PiRoleProfiles;
  private readonly turnMaxTokens?: number;
  private readonly turnMaxWallClockMs?: number;
  private readonly resolveModelById: (
    modelRuntime: ModelRuntime,
    agentDir: string,
    rawModelId: string,
  ) => PiModel | undefined;
  private readonly orderToolNames: (names: readonly string[]) => string[];
  private readonly formatToolResultText: (result: unknown) => string;

  private readonly semaphore: ConcurrencySemaphore;
  private readonly records = new Map<string, SubagentRecord>();
  private readonly siblingModels: Partial<Record<PiRoleName, PiModelRef>> = {};
  private turnSpawnCount = 0;
  private turnTokensUsed = 0;
  private turnStartedAt = Date.now();
  private disposed = false;

  constructor(options: SubagentManagerOptions) {
    this.agentDir = resolve(options.agentDir);
    this.getParentContext = options.getParentContext;
    if (options.roleProfiles) {
      this.roleProfiles = options.roleProfiles;
    }
    this.maxDepth = clampPositiveInt(options.maxDepth, DEFAULT_SUBAGENT_MAX_DEPTH, 1, 8);
    this.maxConcurrent = clampPositiveInt(
      options.maxConcurrent,
      DEFAULT_SUBAGENT_MAX_CONCURRENT,
      1,
      32,
    );
    this.maxTotalSpawnsPerTurn = clampPositiveInt(
      options.maxTotalSpawnsPerTurn,
      DEFAULT_SUBAGENT_MAX_TOTAL_SPAWNS_PER_TURN,
      1,
      128,
    );
    this.defaultTimeoutMs = clampPositiveInt(
      options.defaultTimeoutMs,
      DEFAULT_SUBAGENT_TIMEOUT_MS,
      1_000,
      MAX_SUBAGENT_TIMEOUT_MS,
    );
    if (typeof options.turnMaxTokens === "number" && Number.isFinite(options.turnMaxTokens) && options.turnMaxTokens > 0) {
      this.turnMaxTokens = Math.trunc(options.turnMaxTokens);
    }
    if (
      typeof options.turnMaxWallClockMs === "number" &&
      Number.isFinite(options.turnMaxWallClockMs) &&
      options.turnMaxWallClockMs > 0
    ) {
      this.turnMaxWallClockMs = Math.trunc(options.turnMaxWallClockMs);
    }
    this.resolveModelById = options.resolveModelById ?? defaultResolveModelById;
    this.orderToolNames = options.orderToolNames ?? ((names) => [...new Set(names)]);
    this.formatToolResultText = options.formatToolResultText ?? defaultFormatToolResultText;
    this.semaphore = new ConcurrencySemaphore(this.maxConcurrent);
  }

  /**
   * Resets per-turn spawn/token/wall-clock counters at the beginning of a parent ACP turn.
   */
  public beginTurn(): void {
    this.turnSpawnCount = 0;
    this.turnTokensUsed = 0;
    this.turnStartedAt = Date.now();
  }

  public getTurnSpawnCount(): number {
    return this.turnSpawnCount;
  }

  public getTurnTokensUsed(): number {
    return this.turnTokensUsed;
  }

  public list(): SubagentSummary[] {
    return [...this.records.values()].map((r) => this.toSummary(r));
  }

  public getStatus(subagentId: string): (SubagentSummary & { text: string; parsed?: unknown }) | null {
    const rec = this.records.get(subagentId);
    if (!rec) return null;
    return {
      ...this.toSummary(rec),
      text: rec.text,
      ...(rec.parsed !== undefined ? { parsed: rec.parsed } : {}),
    };
  }

  private toSummary(rec: SubagentRecord): SubagentSummary {
    return {
      subagentId: rec.subagentId,
      role: rec.role,
      preset: rec.preset,
      ...(rec.modelLabel ? { model: rec.modelLabel } : {}),
      status: rec.status,
      depth: rec.depth,
      keepAlive: rec.keepAlive,
      workspace: rec.workspace,
      cwd: rec.cwd,
      ...(rec.worktree ? { worktreePath: rec.worktree.worktreePath } : {}),
      usage: cloneUsage(rec.usage),
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      ...(rec.error ? { error: rec.error } : {}),
    };
  }

  private toResult(rec: SubagentRecord): SubagentResult {
    return {
      subagentId: rec.subagentId,
      role: rec.role,
      preset: rec.preset,
      ...(rec.modelLabel ? { model: rec.modelLabel } : {}),
      status: rec.status,
      text: rec.text,
      ...(rec.parsed !== undefined ? { parsed: rec.parsed } : {}),
      usage: cloneUsage(rec.usage),
      durationMs: Math.max(0, (rec.endedAt ?? Date.now()) - rec.startedAt),
      cwd: rec.cwd,
      ...(rec.worktree ? { worktreePath: rec.worktree.worktreePath } : {}),
      keptAlive: rec.keepAlive && !rec.disposed,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
    };
  }

  private emitAcpUpdate(
    pendingNotifies: Promise<void>[],
    update: Record<string, unknown>,
  ): void {
    const parent = this.getParentContext();
    const client = parent.activeClient ?? parent.lastClient;
    if (!client) return;
    const p = client
      .notify("session/update", {
        sessionId: parent.sessionId,
        update,
      })
      .catch(() => undefined);
    pendingNotifies.push(p);
  }

  private resolveTaskModel(
    parent: SubagentParentContext,
    task: SubagentTaskInput,
    preset: SubagentPreset,
  ): { model: PiModel | undefined; effort: PiThinkingLevel | undefined; resolvedRole?: PiRoleName } {
    const explicitEffort = normalizeThinkingLevel(task.effort);

    // 1. Explicit model override
    if (typeof task.model === "string" && task.model.trim().length > 0) {
      const explicit = this.resolveModelById(parent.modelRuntime, this.agentDir, task.model.trim());
      if (explicit) {
        return {
          model: explicit,
          effort: explicitEffort ?? parent.thinkingLevel,
        };
      }
    }

    // 2. Role-based routing via M1's resolvePiRoleModel (with distinctFamilyFrom support)
    const effectiveRole: PiRoleName | undefined =
      normalizePiRoleName(task.modelRole) ??
      (preset === "research"
        ? "research"
        : preset === "reviewer"
          ? "reviewer"
          : preset === "coder"
            ? "coder"
            : undefined);

    if (effectiveRole) {
      // Seed sibling `coder` from parent model if no coder subagent has been tracked yet,
      // so `reviewer` with `distinctFamilyFrom: "coder"` avoids the parent/coder family.
      const effectiveSiblings: Partial<Record<PiRoleName, PiModelRef>> = {
        ...this.siblingModels,
      };
      if (!effectiveSiblings.coder && parent.model) {
        effectiveSiblings.coder = {
          provider: parent.model.provider,
          id: parent.model.id,
        };
      }

      // If preset/role is reviewer and no explicit reviewer profile overrides distinctFamilyFrom,
      // default reviewer to distinctFamilyFrom: "coder" so heterogeneous cross-family review works automatically.
      let effectiveProfiles = this.roleProfiles;
      if (effectiveRole === "reviewer" && !effectiveProfiles?.reviewer) {
        effectiveProfiles = {
          ...(effectiveProfiles ?? {}),
          reviewer: { prefer: [], distinctFamilyFrom: "coder" },
        };
      }

      const resolved = resolvePiRoleModel({
        role: effectiveRole,
        modelRuntime: parent.modelRuntime,
        agentDir: this.agentDir,
        ...(effectiveProfiles ? { roleProfiles: effectiveProfiles } : {}),
        siblingModels: effectiveSiblings,
        ...(parent.model ? { fallbackModel: parent.model } : {}),
      });

      if (resolved.model) {
        this.siblingModels[effectiveRole] = {
          provider: resolved.model.provider,
          id: resolved.model.id,
        };
      }

      return {
        model: resolved.model ?? parent.model,
        effort:
          explicitEffort ??
          normalizeThinkingLevel(resolved.effort) ??
          parent.thinkingLevel,
        resolvedRole: effectiveRole,
      };
    }

    return {
      model: parent.model,
      effort: explicitEffort ?? parent.thinkingLevel,
    };
  }

  private checkAndReserveTurnSpawn(count: number): void {
    if (this.disposed) {
      throw new Error("SubagentManager has been disposed");
    }
    if (this.turnSpawnCount + count > this.maxTotalSpawnsPerTurn) {
      throw new BudgetExceededError({
        metric: "agents",
        limit: this.maxTotalSpawnsPerTurn,
        actual: this.turnSpawnCount + count,
        message: `Maximum subagent spawns per turn (${this.maxTotalSpawnsPerTurn}) exceeded (current: ${this.turnSpawnCount}, requested: ${count}).`,
      });
    }
    if (this.turnMaxTokens !== undefined && this.turnTokensUsed >= this.turnMaxTokens) {
      throw new BudgetExceededError({
        metric: "tokens",
        limit: this.turnMaxTokens,
        actual: this.turnTokensUsed,
      });
    }
    if (this.turnMaxWallClockMs !== undefined) {
      const elapsedMs = Date.now() - this.turnStartedAt;
      if (elapsedMs >= this.turnMaxWallClockMs) {
        throw new BudgetExceededError({
          metric: "wallClock",
          limit: this.turnMaxWallClockMs / 1000,
          actual: elapsedMs / 1000,
        });
      }
    }
    this.turnSpawnCount += count;
  }

  /**
   * Spawns and runs a single subagent task (either awaited or background).
   */
  public async runSingleTask(params: {
    task: SubagentTaskInput;
    parentToolCallId: string;
    depth: number;
    parentCwd?: string;
    background?: boolean;
    signal?: AbortSignal;
    budgetHook?: SubagentBudgetHook;
    skipSpawnReservation?: boolean;
  }): Promise<SubagentResult> {
    const { task, parentToolCallId, depth, signal, budgetHook } = params;
    const preset = normalizePreset(task.preset);
    const role = (typeof task.role === "string" && task.role.trim()) || preset;
    const prompt = typeof task.prompt === "string" ? task.prompt.trim() : "";
    if (!prompt) {
      throw new Error("subagent_run requires a non-empty prompt");
    }
    if (depth > this.maxDepth) {
      throw new Error(
        `Maximum subagent nesting depth (${this.maxDepth}) exceeded (attempted depth ${depth}).`,
      );
    }

    if (!params.skipSpawnReservation) {
      this.checkAndReserveTurnSpawn(1);
    }

    const subagentId = `subagent_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    budgetHook?.beforeSpawn(subagentId);

    const parent = this.getParentContext();
    const baseCwd = resolve(params.parentCwd ?? parent.cwd);
    const workspace = normalizeWorkspaceMode(task.workspace);
    const keepAlive = task.keepAlive === true;
    const { model, effort } = this.resolveTaskModel(parent, task, preset);
    const modelLabel = model ? `${model.provider}/${model.id}` : undefined;

    let worktree: ProvisionedWorktree | null = null;
    let childCwd = baseCwd;
    if (workspace === "worktree") {
      worktree = await provisionSubagentWorktree(baseCwd, subagentId);
      if (worktree) {
        childCwd = worktree.worktreePath;
      }
    }

    const record: SubagentRecord = {
      subagentId,
      parentToolCallId,
      role,
      preset,
      ...(modelLabel ? { modelLabel } : {}),
      depth,
      workspace,
      cwd: childCwd,
      worktree,
      keepAlive,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      usage: emptyUsage(),
      text: "",
      session: null,
      backgroundTasks: new BackgroundTaskRegistry(),
      preWriteSnapshots: new Map(),
      activeAbort: null,
      inFlightTurn: null,
      disposed: false,
    };
    this.records.set(subagentId, record);

    const runPromise = this.executeSubagentLifecycle({
      record,
      prompt,
      model,
      effort,
      outputSchema: task.outputSchema,
      maxTokens: task.maxTokens,
      timeoutMs: task.timeoutMs,
      signal: params.background ? undefined : signal,
      budgetHook,
    });
    record.inFlightTurn = runPromise;

    if (params.background) {
      // Prevent unhandled rejection when caller cancels or never calls wait
      runPromise.catch(() => undefined);
      return this.toResult(record);
    }

    return await runPromise;
  }

  /**
   * Runs a parallel batch of subagent tasks bounded by `maxConcurrent` semaphore.
   */
  public async runBatchTasks(params: {
    tasks: readonly SubagentTaskInput[];
    parentToolCallId: string;
    depth: number;
    parentCwd?: string;
    background?: boolean;
    signal?: AbortSignal;
    budgetHook?: SubagentBudgetHook;
  }): Promise<{ results: SubagentResult[]; usage: SubagentUsageStats }> {
    if (!Array.isArray(params.tasks) || params.tasks.length === 0) {
      throw new Error("subagent_run tasks array must be non-empty");
    }
    if (params.depth > this.maxDepth) {
      throw new Error(
        `Maximum subagent nesting depth (${this.maxDepth}) exceeded (attempted depth ${params.depth}).`,
      );
    }
    this.checkAndReserveTurnSpawn(params.tasks.length);

    const results = await Promise.all(
      params.tasks.map((task) =>
        this.runSingleTask({
          task,
          parentToolCallId: params.parentToolCallId,
          depth: params.depth,
          parentCwd: params.parentCwd,
          background: params.background,
          signal: params.signal,
          budgetHook: params.budgetHook,
          skipSpawnReservation: true,
        }),
      ),
    );

    const totalUsage = emptyUsage();
    for (const r of results) {
      addUsage(totalUsage, r.usage);
    }
    return { results, usage: totalUsage };
  }

  /**
   * Sends a follow-up prompt to a kept-alive subagent handle, preserving its in-process
   * AgentSession history and Prefix KV Cache.
   */
  public async sendToSubagent(params: {
    subagentId: string;
    prompt: string;
    parentToolCallId: string;
    outputSchema?: Record<string, unknown>;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    budgetHook?: SubagentBudgetHook;
  }): Promise<SubagentResult> {
    const rec = this.records.get(params.subagentId);
    if (!rec) {
      throw new Error(`Unknown subagent "${params.subagentId}"`);
    }
    if (rec.disposed || !rec.session) {
      throw new Error(
        `Subagent "${params.subagentId}" is closed and cannot receive follow-up turns (set keepAlive: true on subagent_run).`,
      );
    }
    if (rec.inFlightTurn) {
      throw new Error(`Subagent "${params.subagentId}" is currently busy with an in-flight turn.`);
    }
    const prompt = params.prompt.trim();
    if (!prompt) {
      throw new Error("subagent_send requires a non-empty prompt");
    }

    rec.parentToolCallId = params.parentToolCallId;
    rec.status = "running";
    rec.endedAt = null;
    rec.error = undefined;
    rec.errorCode = undefined;

    const turnPromise = this.runChildTurn({
      record: rec,
      session: rec.session,
      prompt,
      outputSchema: params.outputSchema,
      maxTokens: params.maxTokens,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      budgetHook: params.budgetHook,
      emitInitialSpawn: false,
    });
    rec.inFlightTurn = turnPromise;
    try {
      return await turnPromise;
    } finally {
      if (rec.inFlightTurn === turnPromise) {
        rec.inFlightTurn = null;
      }
    }
  }

  /**
   * Waits for one specific subagent or all currently running background subagents.
   */
  public async waitForSubagents(params: {
    subagentId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ completed: SubagentResult[]; timedOut: boolean }> {
    const targets: SubagentRecord[] = [];
    if (params.subagentId) {
      const rec = this.records.get(params.subagentId);
      if (!rec) {
        throw new Error(`Unknown subagent "${params.subagentId}"`);
      }
      targets.push(rec);
    } else {
      for (const rec of this.records.values()) {
        if (rec.inFlightTurn || rec.status === "running") {
          targets.push(rec);
        }
      }
    }

    const activePromises = targets
      .map((r) => r.inFlightTurn)
      .filter((p): p is Promise<SubagentResult> => Boolean(p));

    if (activePromises.length === 0) {
      return {
        completed: targets.map((r) => this.toResult(r)),
        timedOut: false,
      };
    }

    const waitMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? clampPositiveInt(params.timeoutMs, this.defaultTimeoutMs, 50, MAX_SUBAGENT_TIMEOUT_MS)
        : undefined;

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (err) rejectWait(err);
          else resolveWait();
        };

        void Promise.allSettled(activePromises).then(() => finish());

        if (waitMs !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            finish();
          }, waitMs);
          timer.unref?.();
        }
        if (params.signal) {
          onAbort = () => finish(new Error("subagent_manage wait aborted"));
          if (params.signal.aborted) {
            onAbort();
          } else {
            params.signal.addEventListener("abort", onAbort, { once: true });
          }
        }
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    }

    return {
      completed: targets.map((r) => this.toResult(r)),
      timedOut,
    };
  }

  /**
   * Aborts and disposes one subagent (or all tracked subagents if `subagentId` is omitted),
   * kills child background tasks via `killProcessTree`, and immediately removes ephemeral worktrees.
   */
  public async cancelSubagent(subagentId?: string): Promise<{ cancelled: string[] }> {
    const targets: SubagentRecord[] = [];
    if (subagentId) {
      const rec = this.records.get(subagentId);
      if (!rec) {
        throw new Error(`Unknown subagent "${subagentId}"`);
      }
      targets.push(rec);
    } else {
      targets.push(...this.records.values());
    }

    const cancelledIds: string[] = [];
    await Promise.allSettled(
      targets.map(async (rec) => {
        const wasActive = !rec.disposed || rec.status === "running" || rec.worktree !== null;
        if (wasActive) cancelledIds.push(rec.subagentId);
        await this.abortAndDisposeRecord(rec, true);
      }),
    );

    return { cancelled: cancelledIds };
  }

  /**
   * Cancels all running subagents (called on parent `session/cancel`).
   */
  public async cancelAllRunning(): Promise<void> {
    const targets = [...this.records.values()].filter(
      (r) => r.status === "running" || r.inFlightTurn !== null || r.activeAbort !== null,
    );
    await Promise.allSettled(targets.map((rec) => this.abortAndDisposeRecord(rec, true)));
  }

  /**
   * Disposes all subagents (including kept-alive ones), kills child background tasks,
   * and cleans up every ephemeral worktree. Called on parent `disposeManagedSession`.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    const all = [...this.records.values()];
    await Promise.allSettled(all.map((rec) => this.abortAndDisposeRecord(rec, true)));
    this.records.clear();
  }

  private async abortAndDisposeRecord(rec: SubagentRecord, markCancelled: boolean): Promise<void> {
    if (markCancelled && rec.status === "running") {
      rec.status = "cancelled";
      rec.endedAt = Date.now();
      rec.error = rec.error ?? "Subagent cancelled";
    }

    try {
      rec.activeAbort?.abort(new Error("Subagent cancelled"));
    } catch {
      // ignore
    }

    if (rec.session) {
      try {
        await rec.session.abort();
      } catch {
        // ignore
      }
    }

    // Await any in-flight turn to settle briefly before tearing down session & worktree handles
    if (rec.inFlightTurn) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          rec.inFlightTurn.catch(() => undefined),
          new Promise<void>((r) => {
            timer = setTimeout(r, 3_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // Always kill child background processes and await child "close" BEFORE removing worktrees (Windows EBUSY safety)
    try {
      await rec.backgroundTasks.dispose();
    } catch {
      // ignore
    }

    if (rec.session) {
      const sess = rec.session;
      rec.session = null;
      try {
        await sess.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } catch {
        // ignore
      }
      try {
        sess.dispose();
      } catch {
        // ignore
      }
    }

    rec.disposed = true;
    rec.keepAlive = false;

    if (rec.worktree) {
      const wt = rec.worktree;
      rec.worktree = null;
      await cleanupSubagentWorktree(wt);
    }
  }

  private async executeSubagentLifecycle(params: {
    record: SubagentRecord;
    prompt: string;
    model: PiModel | undefined;
    effort: PiThinkingLevel | undefined;
    outputSchema?: Record<string, unknown>;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    budgetHook?: SubagentBudgetHook;
  }): Promise<SubagentResult> {
    const { record } = params;
    let releaseSlot: (() => void) | null = null;

    // Combine parent signal + budget signal so queued spawns abort immediately on cancel/budget breach
    const queueAc = new AbortController();
    const forwardQueueAbort = (reason?: unknown) => {
      if (!queueAc.signal.aborted) {
        queueAc.abort(reason ?? new Error("Subagent aborted"));
      }
    };
    const onParentSignal = () => forwardQueueAbort(params.signal?.reason);
    const onBudgetSignal = () => forwardQueueAbort(params.budgetHook?.getBreach() ?? params.budgetHook?.signal.reason);

    if (params.signal) {
      if (params.signal.aborted) onParentSignal();
      else params.signal.addEventListener("abort", onParentSignal, { once: true });
    }
    if (params.budgetHook) {
      if (params.budgetHook.signal.aborted) onBudgetSignal();
      else params.budgetHook.signal.addEventListener("abort", onBudgetSignal, { once: true });
    }
    const unregisterQueueAbort = params.budgetHook?.registerChildAbort(() =>
      forwardQueueAbort(params.budgetHook?.getBreach() ?? new Error("Budget scope cancelled")),
    );
    record.activeAbort = queueAc;

    try {
      releaseSlot = await this.semaphore.acquire(queueAc.signal);
    } catch (err) {
      if (params.signal) params.signal.removeEventListener("abort", onParentSignal);
      if (params.budgetHook) params.budgetHook.signal.removeEventListener("abort", onBudgetSignal);
      unregisterQueueAbort?.();

      const breach = params.budgetHook?.getBreach() ?? (err instanceof BudgetExceededError ? err : null);
      record.status = breach ? "error" : "cancelled";
      record.endedAt = Date.now();
      record.error = breach ? breach.message : err instanceof Error ? err.message : String(err);
      if (breach) record.errorCode = breach.code;
      await this.abortAndDisposeRecord(record, false);
      if (breach) throw breach;
      return this.toResult(record);
    } finally {
      if (params.signal) params.signal.removeEventListener("abort", onParentSignal);
      if (params.budgetHook) params.budgetHook.signal.removeEventListener("abort", onBudgetSignal);
      unregisterQueueAbort?.();
    }

    try {
      const session = await this.createChildSession({
        record,
        model: params.model,
        effort: params.effort,
        outputSchema: params.outputSchema,
      });
      record.session = session;

      const result = await this.runChildTurn({
        record,
        session,
        prompt: params.prompt,
        outputSchema: params.outputSchema,
        maxTokens: params.maxTokens,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        budgetHook: params.budgetHook,
        emitInitialSpawn: true,
      });

      return result;
    } catch (err) {
      const breach = params.budgetHook?.getBreach() ?? (err instanceof BudgetExceededError ? err : null);
      record.status = breach ? "error" : record.status === "cancelled" ? "cancelled" : "error";
      record.endedAt = Date.now();
      record.error = breach ? breach.message : err instanceof Error ? err.message : String(err);
      if (breach) record.errorCode = breach.code;
      if (breach) throw breach;
      return this.toResult(record);
    } finally {
      releaseSlot?.();
      if (record.inFlightTurn) {
        record.inFlightTurn = null;
      }
      if (!record.keepAlive || record.status === "cancelled" || this.disposed) {
        await this.abortAndDisposeRecord(record, false);
      }
    }
  }

  private async createChildSession(params: {
    record: SubagentRecord;
    model: PiModel | undefined;
    effort: PiThinkingLevel | undefined;
    outputSchema?: Record<string, unknown>;
  }): Promise<AgentSession> {
    const { record } = params;
    const parent = this.getParentContext();

    const presetReadOnly = record.preset === "research" || record.preset === "reviewer";
    const childReadOnly = presetReadOnly || parent.readOnly || parent.permissionMode === "read_only";
    const allowNestedSubagents = !childReadOnly && !presetReadOnly && record.depth < this.maxDepth;

    const childBridgeExtension: ExtensionFactory = (pi) => {
      pi.on("tool_call", async (event, ctx) => {
        const liveParent = this.getParentContext();
        const inputObj =
          event.input && typeof event.input === "object" && !Array.isArray(event.input)
            ? (event.input as Record<string, unknown>)
            : {};
        const lowerTool = event.toolName.toLowerCase();

        // Fail closed on malformed `file://` URLs
        let resolvedFileTarget: string | undefined;
        if (
          isPiFileToolName(event.toolName) &&
          typeof inputObj.path === "string" &&
          inputObj.path.length > 0
        ) {
          try {
            resolvedFileTarget = resolvePiToolPath(inputObj.path, record.cwd);
          } catch (err) {
            return {
              block: true,
              reason: `Invalid path for ${event.toolName}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            };
          }
        }

        // Code-enforced preset read-only lock (`research` / `reviewer`)
        if (presetReadOnly) {
          if (!SUBAGENT_READ_ONLY_ALLOWED_TOOLS.has(lowerTool)) {
            return {
              block: true,
              reason: `Subagent preset "${record.preset}" is strictly read-only and blocks tool "${event.toolName}".`,
            };
          }
        }

        // Code-enforced maxDepth recursion block
        if (!allowNestedSubagents && SUBAGENT_RECURSION_EXCLUDED_TOOLS.includes(lowerTool)) {
          return {
            block: true,
            reason: `Subagent at depth ${record.depth} (maxDepth=${this.maxDepth}) cannot invoke "${event.toolName}".`,
          };
        }

        // Monotonic parent read-only ceiling
        if (childReadOnly || liveParent.readOnly || liveParent.permissionMode === "read_only") {
          if (
            !PI_READ_ONLY_TOOLS.has(lowerTool) &&
            !isHubControlledMcpTool(event.toolName, liveParent.verifiedHubMcpServerNames) &&
            !isInternalDiscoveryTool(event.toolName)
          ) {
            return {
              block: true,
              reason: `Read-only ceiling blocks mutating/execution tool "${event.toolName}" in subagent "${record.role}".`,
            };
          }
          return undefined;
        }

        // Monotonic parent Plan mode ceiling
        if (liveParent.planMode || liveParent.currentModeId === "plan") {
          if (PI_EDIT_TOOLS.has(lowerTool)) {
            return {
              block: true,
              reason: `Parent Plan mode is read-only: "${event.toolName}" is blocked in subagent "${record.role}".`,
            };
          }
          if (lowerTool === "bash" || lowerTool === "powershell" || lowerTool === "bash_bg") {
            const cmd = typeof inputObj.command === "string" ? inputObj.command : "";
            if (lowerTool === "bash_bg" && inputObj.isDaemon === true) {
              return {
                block: true,
                reason: `Parent Plan mode blocks daemon processes via "${event.toolName}" in subagent.`,
              };
            }
            if (!isReadOnlyPlanShellCommand(cmd)) {
              return {
                block: true,
                reason: `Parent Plan mode blocks mutating shell command via "${event.toolName}" in subagent.`,
              };
            }
          }
          if (lowerTool === "task_manage" && !isReadOnlyTaskManageAction(inputObj)) {
            return {
              block: true,
              reason: `Parent Plan mode blocks mutating task_manage action in subagent.`,
            };
          }
        }

        if (event.toolName === "write" && resolvedFileTarget) {
          try {
            if (existsSync(resolvedFileTarget)) {
              const st = statSync(resolvedFileTarget);
              if (st.isFile() && st.size <= MAX_WRITE_DIFF_SNAPSHOT_BYTES) {
                record.preWriteSnapshots.set(event.toolCallId, readFileSync(resolvedFileTarget, "utf-8"));
              } else {
                record.preWriteSnapshots.set(event.toolCallId, null);
              }
            } else {
              record.preWriteSnapshots.set(event.toolCallId, null);
            }
          } catch {
            record.preWriteSnapshots.set(event.toolCallId, null);
          }
        }

        if (isHubControlledMcpTool(event.toolName, liveParent.verifiedHubMcpServerNames)) {
          return undefined;
        }
        if (
          isInternalDiscoveryTool(event.toolName) ||
          lowerTool === "subagent_run" ||
          lowerTool === "subagent_send" ||
          lowerTool === "subagent_manage" ||
          lowerTool === "workflow_run" ||
          lowerTool === "workflow_scope"
        ) {
          return undefined;
        }

        if (
          liveParent.bypassPermissions ||
          (liveParent.permissionModeExplicit && liveParent.permissionMode === "full_access")
        ) {
          return undefined;
        }

        const isReadOnlyCall =
          PI_READ_ONLY_TOOLS.has(lowerTool) ||
          (lowerTool === "task_manage" && isReadOnlyTaskManageAction(inputObj));

        if (liveParent.permissionModeExplicit && liveParent.permissionMode === "auto_edit") {
          if (isReadOnlyCall || PI_EDIT_TOOLS.has(lowerTool)) {
            return undefined;
          }
        } else if (liveParent.permissionModeExplicit && liveParent.permissionMode === "ask") {
          if (isReadOnlyCall) {
            return undefined;
          }
        }

        const client = liveParent.activeClient ?? liveParent.lastClient;
        if (!client) {
          return {
            block: true,
            reason: `No active ACP client available to authorize subagent tool "${event.toolName}"`,
          };
        }

        const decision = await requestAcpToolPermission({
          client,
          sessionId: liveParent.sessionId,
          toolCallId: `${record.subagentId}:${event.toolCallId}`,
          toolName: event.toolName,
          input: event.input,
          cwd: record.cwd,
          signal: ctx.signal,
        });
        if (!decision.allowed) {
          return {
            block: true,
            reason: decision.reason ?? `Permission denied for subagent tool "${event.toolName}"`,
          };
        }
        return undefined;
      });
    };

    const extensionFactories: Array<{ name: string; factory: ExtensionFactory; hidden: boolean }> = [
      { name: "nous-subagent-bridge", factory: childBridgeExtension, hidden: true },
      {
        name: "nous-subagent-web-docs",
        factory: createWebAndDocsExtension({
          cwd: record.cwd,
          agentDir: this.agentDir,
        }),
        hidden: true,
      },
    ];

    if (!childReadOnly) {
      extensionFactories.push(
        {
          name: "nous-subagent-ergonomics",
          factory: createCoreErgonomicsExtension({
            cwd: record.cwd,
            readOnly: false,
          }),
          hidden: true,
        },
        {
          name: "nous-subagent-bg-tasks",
          factory: createBackgroundTasksExtension({
            cwd: record.cwd,
            registry: record.backgroundTasks,
          }),
          hidden: true,
        },
      );
    }

    if (allowNestedSubagents) {
      extensionFactories.push({
        name: "nous-nested-subagents",
        factory: createSubagentsExtension({
          manager: this,
          depth: record.depth + 1,
          cwd: record.cwd,
        }),
        hidden: true,
      });
    }

    const systemPrompt = buildPresetSystemPrompt(
      record.preset,
      record.role,
      childReadOnly,
      params.outputSchema,
    );

    const resourceLoader = new DefaultResourceLoader({
      cwd: record.cwd,
      agentDir: this.agentDir,
      settingsManager: parent.settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPrompt,
      extensionFactories,
    });
    await resourceLoader.reload();

    const excludeTools: string[] = [];
    if (childReadOnly) {
      excludeTools.push(...SUBAGENT_READ_ONLY_EXCLUDED_TOOLS);
    } else if (!allowNestedSubagents) {
      excludeTools.push(...SUBAGENT_RECURSION_EXCLUDED_TOOLS);
    }

    const { session } = await createAgentSession({
      cwd: record.cwd,
      agentDir: this.agentDir,
      modelRuntime: parent.modelRuntime,
      settingsManager: parent.settingsManager,
      sessionManager: SessionManager.inMemory(record.cwd),
      resourceLoader,
      tools: childReadOnly
        ? [...SUBAGENT_BUILTIN_READ_ONLY_TOOLS]
        : [...SUBAGENT_BUILTIN_NORMAL_TOOLS],
      ...(excludeTools.length > 0 ? { excludeTools } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { thinkingLevel: params.effort } : {}),
    });

    await session.bindExtensions({ mode: "rpc" });

    // Freeze deterministic tool order on child session too
    const activeTools = session.getActiveToolNames();
    const filtered = presetReadOnly
      ? activeTools.filter((name) => SUBAGENT_READ_ONLY_ALLOWED_TOOLS.has(name.toLowerCase()))
      : activeTools;
    const ordered = this.orderToolNames(filtered);
    if (
      ordered.length !== activeTools.length ||
      ordered.some((name, idx) => name !== activeTools[idx])
    ) {
      session.setActiveToolsByName([]);
      session.setActiveToolsByName(ordered);
    }

    return session;
  }

  private async runChildTurn(params: {
    record: SubagentRecord;
    session: AgentSession;
    prompt: string;
    outputSchema?: Record<string, unknown>;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    budgetHook?: SubagentBudgetHook;
    emitInitialSpawn: boolean;
  }): Promise<SubagentResult> {
    const { record, session, prompt, outputSchema, budgetHook } = params;
    const pendingNotifies: Promise<void>[] = [];
    const childMeta = {
      subagentId: record.subagentId,
      parentToolCallId: record.parentToolCallId,
      role: record.role,
      preset: record.preset,
      agentType: record.preset,
      ...(record.modelLabel ? { model: record.modelLabel } : {}),
    };

    const effectiveTimeoutMs = clampPositiveInt(
      params.timeoutMs,
      this.defaultTimeoutMs,
      50,
      MAX_SUBAGENT_TIMEOUT_MS,
    );
    const taskMaxTokens =
      typeof params.maxTokens === "number" && Number.isFinite(params.maxTokens) && params.maxTokens > 0
        ? Math.trunc(params.maxTokens)
        : undefined;

    const turnAc = new AbortController();
    record.activeAbort = turnAc;
    let budgetBreach: BudgetExceededError | null = null;
    let timedOut = false;

    const triggerAbort = (reason: Error, isBudget = false) => {
      if (isBudget && reason instanceof BudgetExceededError && !budgetBreach) {
        budgetBreach = reason;
      }
      if (!turnAc.signal.aborted) {
        turnAc.abort(reason);
      }
      void session.abort().catch(() => undefined);
    };

    const onParentSignal = () => {
      triggerAbort(
        params.signal?.reason instanceof Error
          ? params.signal.reason
          : new Error("Parent turn aborted"),
      );
    };
    const onBudgetSignal = () => {
      const breach = budgetHook?.getBreach();
      if (breach) {
        triggerAbort(breach, true);
      } else {
        triggerAbort(new Error("Workflow budget scope cancelled"));
      }
    };

    if (params.signal) {
      if (params.signal.aborted) onParentSignal();
      else params.signal.addEventListener("abort", onParentSignal, { once: true });
    }
    if (budgetHook) {
      if (budgetHook.signal.aborted) onBudgetSignal();
      else budgetHook.signal.addEventListener("abort", onBudgetSignal, { once: true });
    }
    const unregisterBudgetAbort = budgetHook?.registerChildAbort(() => {
      const breach = budgetHook.getBreach();
      triggerAbort(breach ?? new Error("Sibling workflow cancelled"), Boolean(breach));
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      triggerAbort(new Error(`Subagent "${record.role}" timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
    timeoutHandle.unref?.();

    let turnWallClockHandle: ReturnType<typeof setTimeout> | undefined;
    if (this.turnMaxWallClockMs !== undefined) {
      const remainingMs = Math.max(1, this.turnMaxWallClockMs - (Date.now() - this.turnStartedAt));
      turnWallClockHandle = setTimeout(() => {
        const elapsed = (Date.now() - this.turnStartedAt) / 1000;
        triggerAbort(
          new BudgetExceededError({
            metric: "wallClock",
            limit: this.turnMaxWallClockMs! / 1000,
            actual: elapsed,
          }),
          true,
        );
      }, remainingMs);
      turnWallClockHandle.unref?.();
    }

    // Announce subagent running via native ACP 2.15 `subagent_update` BEFORE child streaming
    this.emitAcpUpdate(pendingNotifies, {
      sessionUpdate: "subagent_update",
      sessionId: record.subagentId,
      title: record.role,
      description: prompt,
      cwd: record.cwd,
      ...(record.worktree ? { additionalDirectories: [record.worktree.worktreePath] } : {}),
      state: { state: "running" },
      _meta: childMeta,
    });

    const toolArgsByCallId = new Map<string, { toolName: string; args: Record<string, unknown> }>();
    let stepTextChunks: string[] = [];
    let lastAssistant: PiAssistantMessageLike | null = null;
    const turnUsage = emptyUsage();

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "message_update") {
        const ame = event.assistantMessageEvent;
        if (ame.type === "thinking_delta" && ame.delta) {
          this.emitAcpUpdate(pendingNotifies, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: ame.delta },
            _meta: childMeta,
          });
        } else if (ame.type === "text_delta" && ame.delta) {
          stepTextChunks.push(ame.delta);
          this.emitAcpUpdate(pendingNotifies, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: ame.delta },
            _meta: childMeta,
          });
        }
        return;
      }

      if (event.type === "tool_execution_start") {
        const argsObj =
          event.args && typeof event.args === "object" && !Array.isArray(event.args)
            ? (event.args as Record<string, unknown>)
            : {};
        toolArgsByCallId.set(event.toolCallId, { toolName: event.toolName, args: argsObj });
        let meta: ReturnType<typeof buildStructuredToolMeta>;
        try {
          meta = buildStructuredToolMeta(event.toolName, argsObj, record.cwd);
        } catch {
          meta = { kind: "other", title: event.toolName, rawInput: argsObj };
        }
        this.emitAcpUpdate(pendingNotifies, {
          sessionUpdate: "tool_call",
          toolCallId: `${record.subagentId}:${event.toolCallId}`,
          title: meta.title,
          kind: meta.kind,
          status: "in_progress",
          rawInput: meta.rawInput,
          ...(meta.locations ? { locations: meta.locations } : {}),
          name: event.toolName,
          _meta: childMeta,
        });
        return;
      }

      if (event.type === "tool_execution_end") {
        const tracked = toolArgsByCallId.get(event.toolCallId);
        toolArgsByCallId.delete(event.toolCallId);
        const preWrite = record.preWriteSnapshots.get(event.toolCallId);
        record.preWriteSnapshots.delete(event.toolCallId);
        const argsObj = tracked?.args ?? {};
        let meta: ReturnType<typeof buildStructuredToolMeta>;
        try {
          meta = buildStructuredToolMeta(event.toolName, argsObj, record.cwd);
        } catch {
          meta = { kind: "other", title: event.toolName, rawInput: argsObj };
        }
        const resultText = this.formatToolResultText(event.result);
        const diffBlocks = event.isError
          ? []
          : buildToolCallDiffBlocks(event.toolName, argsObj, record.cwd, preWrite);
        const content: acp.ToolCallContent[] = [
          ...diffBlocks,
          ...(resultText
            ? [{ type: "content" as const, content: { type: "text" as const, text: resultText } }]
            : []),
        ];
        this.emitAcpUpdate(pendingNotifies, {
          sessionUpdate: "tool_call_update",
          toolCallId: `${record.subagentId}:${event.toolCallId}`,
          title: meta.title,
          kind: meta.kind,
          status: event.isError ? "failed" : "completed",
          rawInput: meta.rawInput,
          ...(content.length > 0 ? { content } : {}),
          ...(meta.locations ? { locations: meta.locations } : {}),
          name: event.toolName,
          _meta: childMeta,
        });
        return;
      }

      if (event.type === "message_end" && event.message.role === "assistant") {
        const msg = event.message as unknown as PiAssistantMessageLike;
        lastAssistant = msg;
        const u = msg.usage;
        if (u) {
          const stepUncached = Math.max(0, Math.trunc(u.input ?? 0));
          const stepCacheRead = Math.max(0, Math.trunc(u.cacheRead ?? 0));
          const stepCacheWrite = Math.max(0, Math.trunc(u.cacheWrite ?? 0));
          const stepOutput = Math.max(0, Math.trunc(u.output ?? 0));
          const stepInput = stepUncached + stepCacheRead + stepCacheWrite;
          const stepTotal =
            typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0
              ? Math.trunc(u.totalTokens)
              : stepInput + stepOutput;
          const stepCost =
            typeof u.cost?.total === "number" && Number.isFinite(u.cost.total) ? u.cost.total : 0;

          const delta: SubagentUsageStats = {
            inputTokens: stepInput,
            uncachedInputTokens: stepUncached,
            cachedReadTokens: stepCacheRead,
            cachedWriteTokens: stepCacheWrite,
            outputTokens: stepOutput,
            totalTokens: stepTotal,
            costUsd: stepCost,
          };
          addUsage(turnUsage, delta);
          addUsage(record.usage, delta);
          this.turnTokensUsed += stepTotal;

          try {
            budgetHook?.recordTokens(stepTotal);
          } catch (err) {
            if (err instanceof BudgetExceededError) {
              triggerAbort(err, true);
            }
          }

          if (taskMaxTokens !== undefined && turnUsage.totalTokens > taskMaxTokens) {
            triggerAbort(
              new BudgetExceededError({
                metric: "tokens",
                limit: taskMaxTokens,
                actual: turnUsage.totalTokens,
              }),
              true,
            );
          } else if (this.turnMaxTokens !== undefined && this.turnTokensUsed > this.turnMaxTokens) {
            triggerAbort(
              new BudgetExceededError({
                metric: "tokens",
                limit: this.turnMaxTokens,
                actual: this.turnTokensUsed,
              }),
              true,
            );
          }
        }
      }
    });

    const extractAssistantText = (): string => {
      const streamed = stepTextChunks.join("").trim();
      if (streamed) return streamed;
      const blocks = lastAssistant?.content;
      if (Array.isArray(blocks)) {
        return blocks
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text!)
          .join("\n")
          .trim();
      }
      return "";
    };

    try {
      const runSinglePrompt = async (promptText: string): Promise<string> => {
        stepTextChunks = [];
        lastAssistant = null;
        await session.prompt(promptText, { expandPromptTemplates: false, source: "rpc" });
        await session.waitForIdle();
        return extractAssistantText();
      };

      let finalText = await runSinglePrompt(prompt);

      if (budgetBreach || budgetHook?.getBreach()) {
        const breach = budgetBreach ?? budgetHook!.getBreach()!;
        record.status = "error";
        record.endedAt = Date.now();
        record.text = finalText;
        record.error = breach.message;
        record.errorCode = breach.code;
        throw breach;
      }

      const finalAssistant = lastAssistant as PiAssistantMessageLike | null;
      if (turnAc.signal.aborted) {
        record.status = timedOut ? "error" : "cancelled";
        record.endedAt = Date.now();
        record.text = finalText;
        record.error =
          turnAc.signal.reason instanceof Error
            ? turnAc.signal.reason.message
            : timedOut
              ? `Subagent timed out after ${effectiveTimeoutMs}ms`
              : "Subagent cancelled";
      } else if (finalAssistant?.stopReason === "error" && finalAssistant.errorMessage) {
        record.status = "error";
        record.endedAt = Date.now();
        record.text = finalText;
        record.error = finalAssistant.errorMessage;
      } else if (outputSchema) {
        // Validate JSON against outputSchema with 1 automatic repair turn if malformed/invalid
        const checkSchema = (candidateText: string) => {
          const parsed = extractJsonFromModelText(candidateText);
          if (!parsed.ok) {
            return { ok: false as const, errors: [parsed.error] };
          }
          const schemaErrors = validateJsonSchema(parsed.value, outputSchema);
          if (schemaErrors.length > 0) {
            return { ok: false as const, errors: schemaErrors };
          }
          return { ok: true as const, value: parsed.value };
        };

        let validation = checkSchema(finalText);
        if (!validation.ok && !turnAc.signal.aborted && !budgetBreach && !budgetHook?.getBreach()) {
          const repairPrompt = [
            "Your previous response failed JSON Schema validation.",
            "Validation errors:",
            ...validation.errors.map((e) => `- ${e}`),
            "",
            "Reply with ONLY valid JSON conforming strictly to this schema (no markdown commentary):",
            JSON.stringify(outputSchema),
          ].join("\n");
          finalText = await runSinglePrompt(repairPrompt);
          if (budgetBreach || budgetHook?.getBreach()) {
            const breach = budgetBreach ?? budgetHook!.getBreach()!;
            record.status = "error";
            record.endedAt = Date.now();
            record.text = finalText;
            record.error = breach.message;
            record.errorCode = breach.code;
            throw breach;
          }
          validation = checkSchema(finalText);
        }

        record.text = finalText;
        if (validation.ok) {
          record.parsed = validation.value;
          record.status = "completed";
          record.endedAt = Date.now();
        } else {
          record.parsed = undefined;
          record.status = "error";
          record.endedAt = Date.now();
          record.error = `Output failed outputSchema validation after repair attempt: ${validation.errors.join("; ")}`;
          record.errorCode = "OUTPUT_SCHEMA_VALIDATION_FAILED";
        }
      } else {
        record.text = finalText;
        record.status = "completed";
        record.endedAt = Date.now();
      }

      return this.toResult(record);
    } catch (err) {
      const breach =
        budgetBreach ?? budgetHook?.getBreach() ?? (err instanceof BudgetExceededError ? err : null);
      if (breach) {
        record.status = "error";
        record.endedAt = Date.now();
        record.error = breach.message;
        record.errorCode = breach.code;
        throw breach;
      }
      if (turnAc.signal.aborted) {
        record.status = timedOut ? "error" : "cancelled";
        record.endedAt = Date.now();
        record.error =
          turnAc.signal.reason instanceof Error ? turnAc.signal.reason.message : "Subagent cancelled";
        return this.toResult(record);
      }
      record.status = "error";
      record.endedAt = Date.now();
      record.error = err instanceof Error ? err.message : String(err);
      return this.toResult(record);
    } finally {
      clearTimeout(timeoutHandle);
      if (turnWallClockHandle) clearTimeout(turnWallClockHandle);
      if (params.signal) params.signal.removeEventListener("abort", onParentSignal);
      if (budgetHook) budgetHook.signal.removeEventListener("abort", onBudgetSignal);
      unregisterBudgetAbort?.();
      unsubscribe();
      if (record.activeAbort === turnAc) {
        record.activeAbort = null;
      }

      // Emit final native ACP `subagent_update` so AcpProviderAdapter emits `subagent_done` with zero disk polling
      const terminalState =
        record.status === "completed"
          ? "idle"
          : record.status === "cancelled"
            ? "cancelled"
            : "error";
      this.emitAcpUpdate(pendingNotifies, {
        sessionUpdate: "subagent_update",
        sessionId: record.subagentId,
        title: record.role,
        cwd: record.cwd,
        ...(record.worktree ? { additionalDirectories: [record.worktree.worktreePath] } : {}),
        state: { state: terminalState },
        _meta: {
          ...childMeta,
          status: record.status,
          ...(record.text ? { finalReport: record.text } : {}),
          ...(record.error ? { errorMessage: record.error } : {}),
          usage: {
            inputTokens: record.usage.inputTokens,
            outputTokens: record.usage.outputTokens,
            cachedTokens: record.usage.cachedReadTokens,
            totalTokens: record.usage.totalTokens,
            costUsd: record.usage.costUsd,
          },
        },
      });
      await Promise.allSettled(pendingNotifies);
    }
  }
}

const SUBAGENT_TASK_ITEM_SCHEMA = {
  type: "object",
  properties: {
    role: { type: "string", description: "Short human-readable role title (e.g. 'Code Reviewer')." },
    prompt: { type: "string", description: "Task instructions for the subagent." },
    preset: {
      type: "string",
      enum: ["research", "coder", "reviewer", "custom"],
      description:
        "Preset profile: 'research' and 'reviewer' are hard-locked read-only; 'coder' and 'custom' inherit parent permission ceiling.",
    },
    modelRole: {
      type: "string",
      enum: ["coordinator", "coder", "research", "reviewer", "fast"],
      description: "Logical model role resolved via roleProfiles (supports distinctFamilyFrom).",
    },
    model: { type: "string", description: "Optional explicit model ID override (<provider>/<modelId>)." },
    effort: {
      type: "string",
      enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      description: "Optional thinking/effort override.",
    },
    workspace: {
      type: "string",
      enum: ["inherit", "worktree"],
      description:
        "Workspace isolation mode: 'inherit' shares parent cwd; 'worktree' provisions an ephemeral CoW/Git worktree.",
    },
    keepAlive: {
      type: "boolean",
      description: "Keep subagent handle alive after completion for follow-up subagent_send calls.",
    },
    outputSchema: {
      type: "object",
      description: "Optional JSON Schema validated against final answer (1 automatic repair turn if invalid).",
    },
    maxTokens: { type: "number", description: "Optional per-subagent total token cap." },
    timeoutMs: { type: "number", description: "Optional per-subagent wall-clock timeout in ms." },
  },
  required: ["prompt"],
  additionalProperties: false,
};

const SUBAGENT_RUN_SCHEMA = {
  type: "object",
  properties: {
    ...SUBAGENT_TASK_ITEM_SCHEMA.properties,
    tasks: {
      type: "array",
      minItems: 1,
      description: "Optional batch of tasks to execute in parallel (bounded by maxConcurrent).",
      items: SUBAGENT_TASK_ITEM_SCHEMA,
    },
    background: {
      type: "boolean",
      description: "If true, launch asynchronously and return subagentId(s) immediately (use subagent_manage wait/status).",
    },
  },
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const SUBAGENT_SEND_SCHEMA = {
  type: "object",
  properties: {
    subagentId: { type: "string", description: "ID of a kept-alive subagent returned by subagent_run." },
    prompt: { type: "string", description: "Follow-up prompt preserving the subagent's KV cache." },
    outputSchema: {
      type: "object",
      description: "Optional JSON Schema for this follow-up turn's answer.",
    },
    maxTokens: { type: "number", description: "Optional token cap for this follow-up turn." },
    timeoutMs: { type: "number", description: "Optional wall-clock timeout in ms." },
  },
  required: ["subagentId", "prompt"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const SUBAGENT_MANAGE_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "status", "wait", "cancel"],
      description: "Action: list all subagents, inspect status, wait for background completion, or cancel & cleanup.",
    },
    subagentId: {
      type: "string",
      description: "Target subagent ID (required for status; optional for wait/cancel to target all).",
    },
    timeoutMs: {
      type: "number",
      description: "Optional max wait timeout in ms (for action: 'wait').",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

export interface SubagentsExtensionOptions {
  manager: SubagentManager;
  depth?: number;
  cwd?: string;
}

/**
 * Extension 2: Minimal 3-tool in-process subagent surface (`subagent_run`, `subagent_send`,
 * `subagent_manage`) sharing parent `ModelRuntime` with strict guardrails and zero-blindspot ACP streaming.
 */
export function createSubagentsExtension(options: SubagentsExtensionOptions): ExtensionFactory {
  const depth = options.depth ?? 1;

  return (pi) => {
    pi.registerTool({
      name: "subagent_run",
      label: "subagent_run",
      description:
        "Run one in-process subagent task or a parallel `tasks` batch sharing the parent model runtime. Supports presets (`research`/`reviewer` read-only locked, `coder`, `custom`), heterogeneous `modelRole` routing, isolated `workspace: 'worktree'`, `keepAlive`, `outputSchema` JSON validation with auto-repair, and `background: true`.",
      promptSnippet: "Run single or parallel in-process subagents with isolation, role routing, and schema validation",
      parameters: SUBAGENT_RUN_SCHEMA,
      async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const background = params.background === true;
        const parentCwd = ctx?.cwd || options.cwd;

        if (Array.isArray(params.tasks) && params.tasks.length > 0) {
          const tasks = params.tasks.map((t) => (t ?? {}) as SubagentTaskInput);
          const batch = await options.manager.runBatchTasks({
            tasks,
            parentToolCallId: toolCallId,
            depth,
            parentCwd,
            background,
            signal,
          });
          const payload = {
            mode: background ? "background_batch" : "batch",
            results: batch.results,
            usage: batch.usage,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            details: payload,
          };
        }

        const task: SubagentTaskInput = {
          role: typeof params.role === "string" ? params.role : undefined,
          prompt: typeof params.prompt === "string" ? params.prompt : "",
          preset: normalizePreset(params.preset),
          modelRole: normalizePiRoleName(params.modelRole),
          model: typeof params.model === "string" ? params.model : undefined,
          effort: typeof params.effort === "string" ? (params.effort as EffortLevel) : undefined,
          workspace: normalizeWorkspaceMode(params.workspace),
          keepAlive: params.keepAlive === true,
          outputSchema:
            params.outputSchema && typeof params.outputSchema === "object" && !Array.isArray(params.outputSchema)
              ? (params.outputSchema as Record<string, unknown>)
              : undefined,
          maxTokens: typeof params.maxTokens === "number" ? params.maxTokens : undefined,
          timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        };

        const result = await options.manager.runSingleTask({
          task,
          parentToolCallId: toolCallId,
          depth,
          parentCwd,
          background,
          signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: result,
        };
      },
    });

    pi.registerTool({
      name: "subagent_send",
      label: "subagent_send",
      description:
        "Send a follow-up prompt to a kept-alive in-process subagent (`keepAlive: true`), preserving its conversation history and Prefix KV Cache.",
      promptSnippet: "Send a follow-up turn to a kept-alive subagent handle",
      parameters: SUBAGENT_SEND_SCHEMA,
      async execute(toolCallId, rawParams, signal) {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const subagentId = typeof params.subagentId === "string" ? params.subagentId.trim() : "";
        const prompt = typeof params.prompt === "string" ? params.prompt : "";
        if (!subagentId) {
          throw new Error("subagent_send requires a non-empty subagentId");
        }
        const result = await options.manager.sendToSubagent({
          subagentId,
          prompt,
          parentToolCallId: toolCallId,
          outputSchema:
            params.outputSchema && typeof params.outputSchema === "object" && !Array.isArray(params.outputSchema)
              ? (params.outputSchema as Record<string, unknown>)
              : undefined,
          maxTokens: typeof params.maxTokens === "number" ? params.maxTokens : undefined,
          timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: result,
        };
      },
    });

    pi.registerTool({
      name: "subagent_manage",
      label: "subagent_manage",
      description:
        "Inspect or control in-process subagents: `list` all subagents, check `status`, `wait` for background subagent(s), or `cancel` and immediately clean up any ephemeral worktree.",
      promptSnippet: "List, inspect, wait on, or cancel in-process subagents",
      parameters: SUBAGENT_MANAGE_SCHEMA,
      async execute(
        _toolCallId,
        rawParams,
        signal,
      ): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const action = typeof params.action === "string" ? params.action.trim().toLowerCase() : "";
        const subagentId =
          typeof params.subagentId === "string" && params.subagentId.trim().length > 0
            ? params.subagentId.trim()
            : undefined;
        const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;

        if (action === "list") {
          const subagents = options.manager.list();
          const payload = { subagents };
          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            details: payload,
          };
        }

        if (action === "status") {
          if (!subagentId) {
            throw new Error("subagent_manage action 'status' requires subagentId");
          }
          const status = options.manager.getStatus(subagentId);
          if (!status) {
            throw new Error(`Unknown subagent "${subagentId}"`);
          }
          return {
            content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
            details: status,
          };
        }

        if (action === "wait") {
          const res = await options.manager.waitForSubagents({
            subagentId,
            timeoutMs,
            signal,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        if (action === "cancel") {
          const res = await options.manager.cancelSubagent(subagentId);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        throw new Error(
          `Unsupported subagent_manage action "${action}" (expected list, status, wait, or cancel)`,
        );
      },
    });
  };
}
