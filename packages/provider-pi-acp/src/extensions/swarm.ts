import * as acp from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  canMemberSeeChannel,
  CollabRoomEngine,
  extractMentions,
  type CollabRoomState,
  type StallNudgeResult,
} from "@nous/collab-core";
import {
  cloneWorktreeCow,
  createWorktree,
  removeWorktree,
  runGit,
} from "@nous/git-workspace";
import {
  COLLAB_DEFAULT_CHANNEL,
  COLLAB_HANDLE_REGEX,
  CollabAcpWireEnvelopeSchema,
  type CollabBoardPost,
  type CollabBoardPostKind,
  type CollabMemberRecord,
  type CollabMemberRole,
  type CollabRoomEvent,
  type CollabRoomStatus,
  type CollabTaskStatus,
  type CollabWorkspaceMode,
  type EffortLevel,
  type PiRoleName,
  type PiRoleProfiles,
  type SessionPermissionMode,
} from "@nous/protocol";
import {
  buildStructuredToolMeta,
  extractEditPairs,
  isHubControlledMcpTool,
  isInternalDiscoveryTool,
  isPiFileToolName,
  isReadOnlyPlanShellCommand,
  isReadOnlyTaskManageAction,
  isSwarmTool,
  PI_EDIT_TOOLS,
  PI_READ_ONLY_TOOLS,
  requestAcpToolPermission,
  resolvePiToolPath,
} from "../permission-bridge.js";
import { resolvePiRoleModel, type PiModelRef } from "../role-router.js";
import { BackgroundTaskRegistry, createBackgroundTasksExtension } from "./background-tasks.js";
import { createCoreErgonomicsExtension } from "./core-ergonomics.js";
import { SUBAGENT_READ_ONLY_ALLOWED_TOOLS } from "./subagents.js";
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

export const SWARM_TOOL_NAMES: readonly string[] = [
  "swarm_roster",
  "swarm_post",
  "swarm_wait",
  "swarm_goal",
];

export const SWARM_WORKER_TOOL_NAMES: readonly string[] = [
  "swarm_post",
  "swarm_wait",
  "swarm_goal",
];

export const DEFAULT_SWARM_MAX_CONCURRENT = 6;
export const DEFAULT_SWARM_STALL_THRESHOLD_MS = 180_000;
export const DEFAULT_SWARM_WAIT_TIMEOUT_MS = 60_000;
const MAX_SWARM_WAIT_TIMEOUT_MS = 300_000;
const MAX_WRITE_DIFF_SNAPSHOT_BYTES = 512 * 1024;
const WORKTREE_CLEANUP_RETRIES = 4;

const VALID_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

const SWARM_BUILTIN_NORMAL_TOOLS: readonly string[] = [
  "+read",
  "+write",
  "+edit",
  "+bash",
  "+grep",
  "+find",
  "+ls",
];

const SWARM_BUILTIN_READ_ONLY_TOOLS: readonly string[] = [
  "-bash",
  "-edit",
  "-write",
  "-powershell",
  "+read",
  "+grep",
  "+find",
  "+ls",
];

const SWARM_READ_ONLY_EXCLUDED_TOOLS: readonly string[] = [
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

const SWARM_WORKER_RECURSION_EXCLUDED_TOOLS: readonly string[] = [
  "subagent_run",
  "subagent_send",
  "subagent_manage",
  "workflow_run",
  "workflow_scope",
  "swarm_roster",
];

const WORKER_READ_ONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...SUBAGENT_READ_ONLY_ALLOWED_TOOLS,
  "swarm_post",
  "swarm_wait",
  "swarm_goal",
]);

export interface SwarmParentContext {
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
  steerCoordinator?: (text: string) => Promise<void>;
}

export interface PiSwarmCoordinatorOptions {
  agentDir: string;
  sessionDir: string;
  getParentContext: () => SwarmParentContext;
  roleProfiles?: PiRoleProfiles;
  maxConcurrent?: number;
  stallThresholdMs?: number;
  watchdogIntervalMs?: number;
  resolveModelById?: (
    modelRuntime: ModelRuntime,
    agentDir: string,
    rawModelId: string,
  ) => PiModel | undefined;
  orderToolNames?: (names: readonly string[]) => string[];
  formatToolResultText?: (result: unknown) => string;
}

interface ProvisionedSwarmWorktree {
  repoPath: string;
  worktreePath: string;
  containerDir: string;
  branch: string;
  cowStrategy: string;
}

interface SwarmWaiter {
  memberId: string;
  handle: string;
  sinceSeq: number;
  mentionsOnly: boolean;
  resolve: (reason: "post" | "nudge" | "timeout" | "closed" | "aborted") => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface SwarmWorkerRuntime {
  memberId: string;
  handle: string;
  displayName: string;
  role: Exclude<CollabMemberRole, "owner" | "coordinator" | "bot">;
  modelLabel?: string;
  readOnly: boolean;
  workspaceMode: CollabWorkspaceMode;
  cwd: string;
  worktree: ProvisionedSwarmWorktree | null;
  subagentId: string;
  session: AgentSession | null;
  backgroundTasks: BackgroundTaskRegistry;
  preWriteSnapshots: Map<string, string | null>;
  activeAbort: AbortController | null;
  runningLoop: Promise<void> | null;
  wakeRequested: boolean;
  pendingWakeNotes: string[];
  parkedInWaitTool: boolean;
  killed: boolean;
  disposed: boolean;
  disposePromise: Promise<void> | null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function clampPositiveInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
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

function normalizeWorkerRole(
  raw: unknown,
): Exclude<CollabMemberRole, "owner" | "coordinator" | "bot"> {
  if (typeof raw !== "string") return "specialist";
  const norm = raw.trim().toLowerCase();
  if (norm === "researcher" || norm === "research") return "researcher";
  if (norm === "coder" || norm === "developer" || norm === "engineer") return "coder";
  if (norm === "reviewer" || norm === "review") return "reviewer";
  return "specialist";
}

function normalizeWorkspaceMode(raw: unknown): CollabWorkspaceMode {
  if (typeof raw !== "string") return "inherit";
  const norm = raw.trim().toLowerCase();
  if (norm === "worktree_cow" || norm === "worktree") return "worktree_cow";
  if (norm === "readonly" || norm === "read_only") return "readonly";
  return "inherit";
}

function normalizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 32);
  if (!cleaned || !COLLAB_HANDLE_REGEX.test(cleaned)) {
    throw new Error(
      `Invalid swarm member handle "${raw}" (must match ^[a-z0-9][a-z0-9_-]{0,31}$)`,
    );
  }
  return cleaned;
}

function normalizeBoardPostKind(raw: unknown): CollabBoardPostKind {
  if (typeof raw !== "string") return "chat";
  const norm = raw.trim().toLowerCase();
  switch (norm) {
    case "chat":
    case "brief":
    case "finding":
    case "critique":
    case "decision":
    case "handoff":
    case "synthesis":
    case "task_report":
    case "stall_nudge":
    case "system":
      return norm;
    default:
      return "chat";
  }
}

function normalizeTaskStatus(raw: unknown): CollabTaskStatus {
  if (typeof raw !== "string") return "todo";
  const norm = raw.trim().toLowerCase();
  switch (norm) {
    case "todo":
    case "running":
    case "review":
    case "done":
    case "failed":
    case "cancelled":
      return norm;
    default:
      return "todo";
  }
}

function normalizeRoomStatus(raw: unknown): CollabRoomStatus {
  if (typeof raw !== "string") {
    throw new Error("swarm_goal set_status requires a status value");
  }
  const norm = raw.trim().toLowerCase();
  switch (norm) {
    case "active":
    case "paused":
    case "review":
    case "done":
    case "archived":
      return norm;
    default:
      throw new Error(
        `Unsupported room status "${raw}" (expected active, paused, review, done, or archived)`,
      );
  }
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

class BoundedSemaphore {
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
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Swarm worker aborted while queued");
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
              : new Error("Swarm worker aborted while waiting for concurrency slot"),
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

async function resolveGitRepoRoot(dir: string): Promise<string | null> {
  try {
    const res = await runGit(dir, ["rev-parse", "--show-toplevel"]);
    const root = res.stdout.trim();
    return root ? resolve(root) : null;
  } catch {
    return null;
  }
}

async function provisionSwarmWorktree(
  baseCwd: string,
  roomId: string,
  handle: string,
): Promise<ProvisionedSwarmWorktree | null> {
  const sourceRoot = await resolveGitRepoRoot(baseCwd);
  if (!sourceRoot) return null;

  const containerDir = mkdtempSync(join(tmpdir(), "nous-pi-swarm-wt-"));
  const worktreePath = join(containerDir, "wt");
  const safeRoom = roomId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
  const safeHandle = handle.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
  const branch = `nous-swarm/${safeRoom}-${safeHandle}-${randomUUID().slice(0, 6)}`;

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

async function cleanupSwarmWorktree(wt: ProvisionedSwarmWorktree): Promise<void> {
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

function buildWorkerSystemPrompt(params: {
  handle: string;
  role: string;
  roomTitle: string;
  readOnly: boolean;
  workspaceMode: CollabWorkspaceMode;
  cwd: string;
}): string {
  const lines = [
    `You are swarm worker "@${params.handle}" (role: ${params.role}) collaborating in room "${params.roomTitle}".`,
    "Use `swarm_post` to publish concise findings, critiques, or task reports on the shared board, explicitly `@mention`ing the member (e.g. `@coordinator` or `@reviewer`) who should act next.",
    "Use `swarm_goal` to update your assigned task status or record open questions when relevant.",
    "Do not fabricate work; verify every claim directly against files or command output.",
  ];
  if (params.readOnly) {
    lines.push(
      "You are strictly read-only. Use only read/search/document/web tools and post verified findings/critiques via `swarm_post`.",
    );
  } else if (params.workspaceMode === "worktree_cow") {
    lines.push(
      `You are working in an isolated CoW Git worktree at "${params.cwd}". Make clean edits there and report changed files and verification results via \`swarm_post\`.`,
    );
  }
  return lines.join("\n");
}

export function buildSwarmCoordinatorActivationPrompt(params: {
  command: "swarm" | "teamwork";
  roomId: string;
  goal: string;
}): string {
  const goalLine = params.goal.trim() || "Coordinate the team to accomplish the requested task.";
  return [
    `[Pi Native /${params.command} Active — Room ID: ${params.roomId}]`,
    `Objective: ${goalLine}`,
    "",
    "You are `@coordinator`. The compact Swarm tools are now enabled for this turn:",
    "- `swarm_roster` (`add` | `status` | `kill` | `list`): spawn heterogeneous in-process workers (`researcher`, `coder`, `reviewer`, `specialist`), optionally with `workspace: \"worktree_cow\"` for isolated edits and cross-family `reviewer` routing.",
    "- `swarm_goal` (`update_goal` | `upsert_task` | `add_decision` | `add_question` | `resolve_question` | `set_status`): maintain the Goal Blackboard and acyclic Task DAG.",
    "- `swarm_post` (`channel?`, `kind`, `content`): post briefs, decisions, or synthesis; `@handle` mentions deterministically wake target workers.",
    "- `swarm_wait` (`sinceSeq`, `mentionsOnly?`, `timeoutMs?`): park cleanly until workers post updates or mention `@coordinator`.",
    "",
    "Coordinate workers cleanly, verify results, mark the room `done` via `swarm_goal(action=\"set_status\", status=\"done\")` when finished, and return a clear final synthesis.",
  ].join("\n");
}

/**
 * Parses a leading `/swarm <goal>` or `/teamwork <goal>` invocation from the FIRST text block only
 * (preserving Two-Block Slash Protection Invariant).
 */
export function parseLeadingSwarmSlashCommand(
  blocks: readonly acp.ContentBlock[] | undefined,
): { command: "swarm" | "teamwork"; goal: string } | null {
  for (const block of blocks ?? []) {
    if (!block || typeof block !== "object") continue;
    const rec = block as unknown as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      const trimmed = rec.text.trim();
      const match = /^\/(swarm|teamwork)(?:\s+([\s\S]*))?$/i.exec(trimmed);
      if (!match?.[1]) return null;
      return {
        command: match[1].toLowerCase() as "swarm" | "teamwork",
        goal: (match[2] ?? "").trim(),
      };
    }
  }
  return null;
}

/**
 * In-process Pi Swarm Coordinator backed directly by `@nous/collab-core`.
 *
 * Guarantees:
 * - Zero resting tax: Swarm tools and timers stay completely dormant until `/swarm` or `/teamwork` activates.
 * - Strictly enforces monotonic parent permission ceiling + `researcher`/`reviewer` read-only hard lock.
 * - Heterogeneous role-based model routing via M1 `resolvePiRoleModel` (with cross-family reviewer support).
 * - In-process `ZeroLlmStallWatchdog` timer (0 LLM tokens) unsticking stalled workers via `stall_nudge`.
 * - Standardized `_meta.nousCollab` wire notifications + worker `_meta.subagentId` private streaming.
 * - Guaranteed worktree & timer cleanup on kill, cancel, turn completion, or session dispose.
 */
export class PiSwarmCoordinator {
  public readonly maxConcurrent: number;
  public readonly stallThresholdMs: number;
  public readonly watchdogIntervalMs: number;

  private readonly agentDir: string;
  private readonly sessionDir: string;
  private readonly getParentContext: () => SwarmParentContext;
  private readonly roleProfiles?: PiRoleProfiles;
  private readonly resolveModelById: (
    modelRuntime: ModelRuntime,
    agentDir: string,
    rawModelId: string,
  ) => PiModel | undefined;
  private readonly orderToolNames: (names: readonly string[]) => string[];
  private readonly formatToolResultText: (result: unknown) => string;

  private readonly semaphore: BoundedSemaphore;
  private state: CollabRoomState | null = null;
  private persistDir: string | null = null;
  private ownerMemberId: string | null = null;
  private coordinatorMemberId: string | null = null;
  private readonly workers = new Map<string, SwarmWorkerRuntime>();
  private readonly siblingModels: Partial<Record<PiRoleName, PiModelRef>> = {};
  private readonly waiters = new Set<SwarmWaiter>();
  private readonly pendingNudgesByHandle = new Map<string, StallNudgeResult[]>();
  private readonly pendingNotifies: Promise<void>[] = [];
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private deactivating = false;
  private deactivationPromise: Promise<void> | null = null;
  private readonly pendingProvisions = new Set<Promise<void>>();
  private disposed = false;

  constructor(options: PiSwarmCoordinatorOptions) {
    this.agentDir = resolve(options.agentDir);
    this.sessionDir = resolve(options.sessionDir);
    this.getParentContext = options.getParentContext;
    if (options.roleProfiles) {
      this.roleProfiles = options.roleProfiles;
    }
    this.maxConcurrent = clampPositiveInt(
      options.maxConcurrent,
      DEFAULT_SWARM_MAX_CONCURRENT,
      1,
      32,
    );
    this.stallThresholdMs = clampPositiveInt(
      options.stallThresholdMs,
      DEFAULT_SWARM_STALL_THRESHOLD_MS,
      50,
      3_600_000,
    );
    this.watchdogIntervalMs = clampPositiveInt(
      options.watchdogIntervalMs,
      Math.min(15_000, Math.max(50, Math.floor(this.stallThresholdMs / 2))),
      25,
      60_000,
    );
    this.resolveModelById = options.resolveModelById ?? defaultResolveModelById;
    this.orderToolNames = options.orderToolNames ?? ((names) => [...new Set(names)]);
    this.formatToolResultText = options.formatToolResultText ?? defaultFormatToolResultText;
    this.semaphore = new BoundedSemaphore(this.maxConcurrent);
  }

  public isActive(): boolean {
    return this.active && this.state !== null && this.state.room.status !== "done" && this.state.room.status !== "archived";
  }

  public getRoomId(): string | null {
    return this.state?.room.id ?? null;
  }

  public getPersistDir(): string | null {
    return this.persistDir;
  }

  public getRoomState(): CollabRoomState | null {
    return this.state;
  }

  /**
   * Activates a fresh CollabRoom-backed Swarm session for a `/swarm` or `/teamwork` turn.
   */
  public activateForTurn(params: {
    command: "swarm" | "teamwork";
    goal: string;
    roomId?: string;
    stallThresholdMs?: number;
  }): { roomId: string; persistDir: string; state: CollabRoomState } {
    if (this.disposed) {
      throw new Error("PiSwarmCoordinator has been disposed");
    }

    const parent = this.getParentContext();
    const now = Date.now();
    const roomId =
      params.roomId?.trim() || `pi_swarm_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const cleanGoal = params.goal.trim();
    const title = cleanGoal
      ? cleanGoal.replace(/\s+/g, " ").slice(0, 120)
      : `Pi ${params.command === "teamwork" ? "Teamwork" : "Swarm"}`;
    const effectiveStallMs = clampPositiveInt(
      params.stallThresholdMs,
      this.stallThresholdMs,
      50,
      3_600_000,
    );

    const created = CollabRoomEngine.createCollabRoomState(
      {
        id: roomId,
        kind: "swarm",
        title,
        floorPolicy: "directed",
        parentSessionId: parent.sessionId,
        goal: {
          title,
          ...(cleanGoal ? { objective: cleanGoal } : {}),
        },
        config: {
          stallThresholdMs: effectiveStallMs,
        },
      },
      { nowMs: now },
    );

    let nextState = created.state;
    const ownerRes = CollabRoomEngine.addMember(
      nextState,
      {
        memberId: `owner_${roomId}`,
        handle: "owner",
        displayName: "Owner",
        role: "owner",
        runtimeKind: "owner",
        state: "idle",
      },
      { nowMs: now },
    );
    nextState = ownerRes.state;

    const coordModelLabel = parent.model ? `${parent.model.provider}/${parent.model.id}` : undefined;
    const coordRes = CollabRoomEngine.addMember(
      nextState,
      {
        memberId: `coord_${roomId}`,
        handle: "coordinator",
        displayName: "Coordinator",
        role: "coordinator",
        runtimeKind: "pi_inproc",
        privateSessionId: parent.sessionId,
        ...(parent.model?.provider ? { provider: parent.model.provider } : {}),
        ...(coordModelLabel ? { model: coordModelLabel } : {}),
        workspaceMode: parent.readOnly ? "readonly" : "inherit",
        state: "working",
      },
      { nowMs: now },
    );
    nextState = coordRes.state;

    if (parent.model) {
      this.siblingModels.coordinator = {
        provider: parent.model.provider,
        id: parent.model.id,
      };
    }

    this.state = nextState;
    this.ownerMemberId = ownerRes.member.memberId;
    this.coordinatorMemberId = coordRes.member.memberId;
    this.active = true;
    this.pendingNudgesByHandle.clear();

    // Persist `<sessionDir>/swarms/<roomId>/{members.json, plan.json, board.jsonl}`
    const persistDir = join(this.sessionDir, "swarms", roomId);
    this.persistDir = persistDir;
    mkdirSync(persistDir, { recursive: true });
    this.persistMembersAndPlan();
    if (!existsSync(join(persistDir, "board.jsonl"))) {
      writeFileSync(join(persistDir, "board.jsonl"), "", "utf-8");
    }

    // Emit initial room_state (including owner & coordinator members)
    this.emitCollabEvents([
      {
        type: "room_state",
        room: nextState.room,
        members: nextState.members,
        timestamp: now,
      },
    ]);

    if (cleanGoal) {
      const initPost = CollabRoomEngine.submitBoardPost(
        nextState,
        {
          authorId: ownerRes.member.memberId,
          channel: COLLAB_DEFAULT_CHANNEL,
          kind: "brief",
          content: `@coordinator ${cleanGoal}`,
        },
        { nowMs: now },
      );
      this.state = initPost.state;
      if (initPost.post) {
        this.appendBoardPostToDisk(initPost.post);
      }
      this.persistMembersAndPlan();
      this.emitCollabEvents(initPost.events);
    }

    this.startWatchdog(effectiveStallMs);
    return { roomId, persistDir, state: this.state };
  }

  /**
   * Runs one deterministic 0-LLM watchdog evaluation tick immediately.
   * Exposed for both the in-process interval timer and deterministic tests.
   */
  public runWatchdogTick(nowMs = Date.now()): StallNudgeResult | null {
    if (!this.active || !this.state || this.state.room.status !== "active") {
      return null;
    }

    const res = CollabRoomEngine.evaluateStall(this.state, nowMs);
    if (!res.nudge) {
      return null;
    }

    this.state = res.state;
    this.emitCollabEvents(res.events);

    const nudge = res.nudge;
    const bucket = this.pendingNudgesByHandle.get(nudge.targetHandle) ?? [];
    bucket.push(nudge);
    this.pendingNudgesByHandle.set(nudge.targetHandle, bucket);

    // Wake the responsible member cleanly without spending any watchdog LLM tokens
    if (nudge.escalatedToOwner) {
      this.wakeWaitersForHandle("coordinator", "nudge");
    } else if (nudge.targetHandle === "coordinator") {
      const wokeWaiter = this.wakeWaitersForHandle("coordinator", "nudge");
      if (!wokeWaiter) {
        const steer = this.getParentContext().steerCoordinator;
        if (steer) {
          void steer(`[Swarm Stall Watchdog] ${nudge.message}`).catch(() => undefined);
        }
      }
    } else {
      this.wakeWorker(nudge.targetHandle, `[Stall Watchdog Nudge] ${nudge.message}`);
    }

    return nudge;
  }

  /**
   * Injects a mid-flight owner board post (via ACP `_session/collab_post` or `session/steer` fallback).
   */
  public injectOwnerPost(params: {
    content: string;
    channel?: string;
    kind?: CollabBoardPostKind;
    mentions?: string[];
  }): {
    accepted: boolean;
    roomId?: string;
    post?: CollabBoardPost;
    wakeTargetHandles: string[];
  } {
    if (!this.state || !this.ownerMemberId) {
      return { accepted: false, wakeTargetHandles: [] };
    }
    const content = params.content.trim();
    if (!content) {
      return { accepted: false, wakeTargetHandles: [] };
    }
    const now = Date.now();
    const channel = params.channel?.trim().toLowerCase() || COLLAB_DEFAULT_CHANNEL;
    const kind = normalizeBoardPostKind(params.kind ?? "chat");
    const explicitMentions = params.mentions?.map((m) => normalizeHandle(m));

    const res = CollabRoomEngine.submitBoardPost(
      this.state,
      {
        authorId: this.ownerMemberId,
        channel,
        kind,
        content,
        ...(explicitMentions && explicitMentions.length > 0 ? { mentions: explicitMentions } : {}),
      },
      { nowMs: now, allowAll: true },
    );
    this.state = res.state;

    if (res.post) {
      this.appendBoardPostToDisk(res.post);
    }
    this.persistMembersAndPlan();
    this.emitCollabEvents(res.events);

    for (const target of res.wakeTargets) {
      if (target.handle === "coordinator") {
        this.wakeWaitersForHandle("coordinator", "post");
      } else {
        this.wakeWorker(target.handle, `Owner posted #${res.post?.seq ?? ""}: ${content}`);
      }
    }

    // Wake any waiter observing this channel (e.g. coordinator parked in swarm_wait)
    if (res.post) {
      this.notifyWaitersOnPost(res.post);
    }

    // If owner did not exclusively target a parked coordinator waiter, also steer coordinator if needed
    const coordinatorWaiterCount = this.countWaitersForHandle("coordinator");
    if (
      coordinatorWaiterCount === 0 &&
      (res.wakeTargetHandles.includes("coordinator") || res.wakeTargetHandles.length === 0)
    ) {
      const steer = this.getParentContext().steerCoordinator;
      if (steer) {
        void steer(`[Owner Board Post #${res.post?.seq ?? ""}] ${content}`).catch(() => undefined);
      }
    }

    return {
      accepted: res.accepted,
      roomId: this.state.room.id,
      ...(res.post ? { post: res.post } : {}),
      wakeTargetHandles: res.wakeTargetHandles,
    };
  }

  /**
   * Executes `swarm_roster` actions (`add` | `status` | `kill` | `list`).
   */
  public async handleRosterTool(
    rawParams: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.assertActiveRoom();
    const action = typeof rawParams.action === "string" ? rawParams.action.trim().toLowerCase() : "";

    if (action === "list") {
      return {
        roomId: this.state!.room.id,
        status: this.state!.room.status,
        members: this.state!.members.map((m) => this.summarizeMember(m)),
      };
    }

    if (action === "status") {
      return {
        roomId: this.state!.room.id,
        title: this.state!.room.title,
        status: this.state!.room.status,
        latestSeq: Math.max(0, this.state!.room.nextSeq - 1),
        goalRevision: this.state!.room.goal.revision,
        openTasks: this.state!.room.goal.tasks.filter(
          (t) => t.status === "todo" || t.status === "running",
        ).length,
        members: this.state!.members.map((m) => this.summarizeMember(m)),
      };
    }

    if (action === "kill") {
      const rawHandle = typeof rawParams.handle === "string" ? rawParams.handle : "";
      if (!rawHandle.trim()) {
        throw new Error("swarm_roster action 'kill' requires a non-empty handle");
      }
      const handle = normalizeHandle(rawHandle);
      if (handle === "owner" || handle === "coordinator") {
        throw new Error(`Cannot kill protected member "@${handle}"`);
      }
      await this.killWorker(handle, typeof rawParams.reason === "string" ? rawParams.reason : undefined);
      return {
        ok: true,
        roomId: this.state!.room.id,
        killedHandle: handle,
      };
    }

    if (action === "add") {
      const rawHandle = typeof rawParams.handle === "string" ? rawParams.handle : "";
      if (!rawHandle.trim()) {
        throw new Error("swarm_roster action 'add' requires a handle");
      }
      const handle = normalizeHandle(rawHandle);
      if (handle === "owner" || handle === "coordinator") {
        throw new Error(`Handle "@${handle}" is reserved`);
      }

      const role = normalizeWorkerRole(rawParams.role);
      const displayName =
        typeof rawParams.displayName === "string" && rawParams.displayName.trim()
          ? rawParams.displayName.trim().slice(0, 120)
          : handle;
      const requestedWorkspace = normalizeWorkspaceMode(rawParams.workspace);
      const parent = this.getParentContext();

      // Monotonic permission ceiling + hard read-only lock for researcher/reviewer
      const roleLockedReadOnly = role === "researcher" || role === "reviewer";
      const parentReadOnly =
        parent.readOnly || parent.permissionMode === "read_only" || parent.planMode || parent.currentModeId === "plan";
      const workerReadOnly = roleLockedReadOnly || parentReadOnly;
      const effectiveWorkspace: CollabWorkspaceMode = workerReadOnly
        ? "readonly"
        : requestedWorkspace;

      const requestedChannels = Array.isArray(rawParams.channels)
        ? rawParams.channels
            .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
            .map((c) => normalizeHandle(c))
        : [COLLAB_DEFAULT_CHANNEL];
      const channels = requestedChannels.includes(COLLAB_DEFAULT_CHANNEL)
        ? [...new Set(requestedChannels)]
        : [COLLAB_DEFAULT_CHANNEL, ...new Set(requestedChannels)];

      const { model, effort, resolvedRole } = this.resolveWorkerModel(parent, {
        role,
        modelRole: normalizePiRoleName(rawParams.modelRole),
        explicitModel: typeof rawParams.model === "string" ? rawParams.model : undefined,
        effort: typeof rawParams.effort === "string" ? rawParams.effort : undefined,
      });
      const modelLabel = model ? `${model.provider}/${model.id}` : undefined;

      let worktree: ProvisionedSwarmWorktree | null = null;
      let workerCwd = resolve(parent.cwd);
      let releaseProvisionGuard: (() => void) | null = null;
      if (effectiveWorkspace === "worktree_cow") {
        let resolveGuard!: () => void;
        const guardPromise = new Promise<void>((r) => {
          resolveGuard = r;
        });
        this.pendingProvisions.add(guardPromise);
        releaseProvisionGuard = () => {
          this.pendingProvisions.delete(guardPromise);
          resolveGuard();
        };
        try {
          worktree = await provisionSwarmWorktree(workerCwd, this.state!.room.id, handle);
          if (worktree && (!this.active || this.disposed || this.deactivating)) {
            await cleanupSwarmWorktree(worktree);
            worktree = null;
            throw new Error("Swarm cancelled while provisioning worker worktree");
          }
          if (worktree) {
            workerCwd = worktree.worktreePath;
          }
        } catch (err) {
          releaseProvisionGuard();
          releaseProvisionGuard = null;
          throw err;
        }
      }

      if (!this.active || this.disposed || this.deactivating || !this.state) {
        if (worktree) {
          await cleanupSwarmWorktree(worktree);
          worktree = null;
        }
        releaseProvisionGuard?.();
        throw new Error("Swarm is no longer active");
      }

      const subagentId = `swarm_${this.state.room.id.slice(-8)}_${handle}_${randomUUID().slice(0, 6)}`;
      const brief = typeof rawParams.brief === "string" ? rawParams.brief.trim() : "";
      const now = Date.now();

      let added;
      try {
        added = CollabRoomEngine.addMember(
          this.state,
          {
            memberId: `member_${handle}_${randomUUID().slice(0, 6)}`,
            handle,
            displayName,
            role,
            runtimeKind: "pi_inproc",
            privateSessionId: subagentId,
            ...(model?.provider ? { provider: model.provider } : {}),
            ...(modelLabel ? { model: modelLabel } : {}),
            ...(effort ? { effort: effort as EffortLevel } : {}),
            workspaceMode: effectiveWorkspace,
            ...(worktree ? { worktreeBranch: worktree.branch } : {}),
            channels,
            state: brief ? "working" : "waiting",
          },
          { nowMs: now },
        );
      } catch (err) {
        if (worktree) {
          await cleanupSwarmWorktree(worktree);
        }
        releaseProvisionGuard?.();
        throw err;
      }
      this.state = added.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(added.events);

      if (model && resolvedRole) {
        this.siblingModels[resolvedRole] = { provider: model.provider, id: model.id };
      }

      const worker: SwarmWorkerRuntime = {
        memberId: added.member.memberId,
        handle,
        displayName,
        role,
        ...(modelLabel ? { modelLabel } : {}),
        readOnly: workerReadOnly,
        workspaceMode: effectiveWorkspace,
        cwd: workerCwd,
        worktree,
        subagentId,
        session: null,
        backgroundTasks: new BackgroundTaskRegistry(),
        preWriteSnapshots: new Map(),
        activeAbort: null,
        runningLoop: null,
        wakeRequested: false,
        pendingWakeNotes: [],
        parkedInWaitTool: false,
        killed: false,
        disposed: false,
        disposePromise: null,
      };
      this.workers.set(handle, worker);
      releaseProvisionGuard?.();

      try {
        worker.session = await this.createWorkerSession({
          worker,
          model,
          effort,
        });
        if (!this.active || this.disposed || this.deactivating) {
          await this.disposeWorkerRuntime(worker, true);
          this.workers.delete(handle);
          throw new Error("Swarm cancelled while initializing worker session");
        }
      } catch (err) {
        // Clean up worktree & mark member error if session creation failed
        await this.disposeWorkerRuntime(worker, true);
        this.workers.delete(handle);
        if (this.state) {
          const errUpdate = CollabRoomEngine.updateMemberState(
            this.state,
            worker.memberId,
            { state: "error" },
            { nowMs: Date.now() },
          );
          this.state = errUpdate.state;
          this.persistMembersAndPlan();
          this.emitCollabEvents(errUpdate.events);
        }
        throw err;
      }

      // Announce worker subagent card via native ACP `subagent_update`
      this.emitAcpSessionUpdate({
        sessionUpdate: "subagent_update",
        sessionId: worker.subagentId,
        title: `${handle} (${role})`,
        description: brief || `Swarm ${role} @${handle}`,
        cwd: worker.cwd,
        ...(worker.worktree ? { additionalDirectories: [worker.worktree.worktreePath] } : {}),
        state: { state: "running" },
        _meta: {
          subagentId: worker.subagentId,
          role: handle,
          agentType: "swarm",
          roomId: this.state!.room.id,
          ...(worker.modelLabel ? { model: worker.modelLabel } : {}),
        },
      });

      if (brief) {
        const mentionPrefix = extractMentions(brief).includes(handle) ? "" : `@${handle} `;
        const postRes = CollabRoomEngine.submitBoardPost(
          this.state!,
          {
            authorId: this.coordinatorMemberId!,
            channel: channels[0] ?? COLLAB_DEFAULT_CHANNEL,
            kind: "brief",
            content: `${mentionPrefix}${brief}`,
            mentions: [...new Set([handle, ...extractMentions(brief)])],
          },
          { nowMs: Date.now() },
        );
        this.state = postRes.state;
        if (postRes.post) {
          this.appendBoardPostToDisk(postRes.post);
        }
        this.persistMembersAndPlan();
        this.emitCollabEvents(postRes.events);
        this.wakeWorker(handle, brief);
      }

      return {
        ok: true,
        roomId: this.state!.room.id,
        member: this.summarizeMember(added.member),
        cwd: worker.cwd,
        ...(worker.worktree
          ? { worktreePath: worker.worktree.worktreePath, worktreeBranch: worker.worktree.branch }
          : {}),
        readOnly: worker.readOnly,
      };
    }

    throw new Error(
      `Unsupported swarm_roster action "${action}" (expected add, status, kill, or list)`,
    );
  }

  /**
   * Executes `swarm_post` for either the coordinator or an in-process worker.
   */
  public handlePostTool(
    authorHandle: string,
    rawParams: Record<string, unknown>,
  ): Record<string, unknown> {
    this.assertActiveRoom();
    const author = this.state!.members.find((m) => m.handle === authorHandle);
    if (!author) {
      throw new Error(`Unknown swarm member "@${authorHandle}"`);
    }
    const content = typeof rawParams.content === "string" ? rawParams.content.trim() : "";
    if (!content) {
      throw new Error("swarm_post requires non-empty content");
    }
    const channel =
      typeof rawParams.channel === "string" && rawParams.channel.trim()
        ? normalizeHandle(rawParams.channel)
        : COLLAB_DEFAULT_CHANNEL;
    const kind = normalizeBoardPostKind(rawParams.kind);
    const explicitMentions = Array.isArray(rawParams.mentions)
      ? rawParams.mentions
          .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          .map((m) => normalizeHandle(m))
      : undefined;

    const worker = this.workers.get(authorHandle);
    const now = Date.now();
    const res = CollabRoomEngine.submitBoardPost(
      this.state!,
      {
        authorId: author.memberId,
        channel,
        kind,
        content,
        ...(explicitMentions && explicitMentions.length > 0 ? { mentions: explicitMentions } : {}),
        ...(worker
          ? {
              privateTraceRef: {
                sessionId: this.getParentContext().sessionId,
                subagentId: worker.subagentId,
              },
            }
          : {}),
      },
      { nowMs: now, wakeCoordinatorOnReport: true },
    );
    this.state = res.state;
    if (res.post) {
      this.appendBoardPostToDisk(res.post);
    }
    this.persistMembersAndPlan();
    this.emitCollabEvents(res.events);

    // Deterministic wakeup of routed target handles
    for (const target of res.wakeTargets) {
      if (target.handle === "coordinator") {
        this.wakeWaitersForHandle("coordinator", "post");
      } else if (target.handle !== authorHandle) {
        this.wakeWorker(target.handle, `@${authorHandle} posted #${res.post?.seq ?? ""}`);
      }
    }

    if (res.post) {
      this.notifyWaitersOnPost(res.post);
    }

    return {
      accepted: res.accepted,
      roomId: this.state!.room.id,
      seq: res.post?.seq,
      channel: res.post?.channel ?? channel,
      kind: res.post?.kind ?? kind,
      mentions: res.post?.mentions ?? [],
      wakeTargetHandles: res.wakeTargetHandles,
      ...(res.blockedByCircuitBreaker
        ? { blockedByCircuitBreaker: res.blockedByCircuitBreaker }
        : {}),
    };
  }

  /**
   * Executes `swarm_wait` — parks caller cleanly until matching post / `@mention` / stall nudge / timeout.
   */
  public async handleWaitTool(
    callerHandle: string,
    rawParams: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.assertActiveRoom();
    const member = this.state!.members.find((m) => m.handle === callerHandle);
    if (!member) {
      throw new Error(`Unknown swarm member "@${callerHandle}"`);
    }

    const sinceSeq =
      typeof rawParams.sinceSeq === "number" && Number.isFinite(rawParams.sinceSeq) && rawParams.sinceSeq >= 0
        ? Math.trunc(rawParams.sinceSeq)
        : member.lastReadSeq;
    const mentionsOnly = rawParams.mentionsOnly === true;
    const timeoutMs = clampPositiveInt(
      rawParams.timeoutMs,
      DEFAULT_SWARM_WAIT_TIMEOUT_MS,
      50,
      MAX_SWARM_WAIT_TIMEOUT_MS,
    );

    const collectMatchingPosts = (): CollabBoardPost[] => {
      if (!this.state) return [];
      const curMember = this.state.members.find((m) => m.memberId === member.memberId);
      if (!curMember) return [];
      return this.state.posts.filter((p) => {
        if (p.seq <= sinceSeq) return false;
        if (!p.revealed && p.authorId !== curMember.memberId) return false;
        if (p.authorId === curMember.memberId) return false;
        const mentioned =
          p.mentions.includes(curMember.handle) || p.mentions.includes("all");
        if (mentionsOnly) return mentioned;
        return mentioned || canMemberSeeChannel(curMember, p.channel);
      });
    };

    const drainNudges = (): StallNudgeResult[] => {
      const nudges = this.pendingNudgesByHandle.get(callerHandle);
      if (!nudges || nudges.length === 0) return [];
      this.pendingNudgesByHandle.delete(callerHandle);
      return nudges;
    };

    const immediatePosts = collectMatchingPosts();
    const immediateNudges = drainNudges();
    if (immediatePosts.length > 0 || immediateNudges.length > 0) {
      const delta = CollabRoomEngine.buildMemberContextDelta(this.state!, member.memberId, {
        markRead: true,
      });
      this.state = delta.state;
      this.persistMembersAndPlan();
      return {
        roomId: this.state!.room.id,
        timedOut: false,
        latestSeq: Math.max(0, this.state!.room.nextSeq - 1),
        posts: immediatePosts,
        stallNudges: immediateNudges.map((n) => ({
          cause: n.cause,
          message: n.message,
          citedSeqs: n.citedSeqs,
          nudgeCount: n.nudgeCount,
        })),
        goalChanged: delta.goalChanged,
        ...(delta.goalDelta ? { goal: delta.goalDelta } : {}),
        members: this.state!.members.map((m) => this.summarizeMember(m)),
      };
    }

    // Park cleanly in "waiting" state (zero polling)
    const worker = this.workers.get(callerHandle);
    if (worker) worker.parkedInWaitTool = true;
    const waitStateUpdate = CollabRoomEngine.updateMemberState(
      this.state!,
      member.memberId,
      { state: "waiting" },
      { nowMs: Date.now() },
    );
    this.state = waitStateUpdate.state;
    this.persistMembersAndPlan();
    this.emitCollabEvents(waitStateUpdate.events);

    const wakeReason = await new Promise<"post" | "nudge" | "timeout" | "closed" | "aborted">(
      (resolveWait) => {
        let settled = false;
        const finish = (reason: "post" | "nudge" | "timeout" | "closed" | "aborted") => {
          if (settled) return;
          settled = true;
          this.waiters.delete(waiter);
          if (waiter.timer) clearTimeout(waiter.timer);
          if (waiter.onAbort && waiter.signal) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          resolveWait(reason);
        };

        const waiter: SwarmWaiter = {
          memberId: member.memberId,
          handle: callerHandle,
          sinceSeq,
          mentionsOnly,
          resolve: finish,
          ...(signal ? { signal } : {}),
        };

        waiter.timer = setTimeout(() => finish("timeout"), timeoutMs);
        waiter.timer.unref?.();

        if (signal) {
          waiter.onAbort = () => finish("aborted");
          if (signal.aborted) {
            finish("aborted");
            return;
          }
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }

        this.waiters.add(waiter);
      },
    );

    if (worker) worker.parkedInWaitTool = false;

    // Transition back to "working" if room is still active and member wasn't killed
    const currentMember = this.state?.members.find((m) => m.memberId === member.memberId);
    if (this.state && currentMember && currentMember.state !== "killed") {
      const resumeUpdate = CollabRoomEngine.updateMemberState(
        this.state,
        member.memberId,
        { state: "working" },
        { nowMs: Date.now() },
      );
      this.state = resumeUpdate.state;
      const delta = CollabRoomEngine.buildMemberContextDelta(this.state, member.memberId, {
        markRead: true,
      });
      this.state = delta.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(resumeUpdate.events);

      const posts = collectMatchingPosts();
      const stallNudges = drainNudges();
      return {
        roomId: this.state.room.id,
        wakeReason,
        timedOut: wakeReason === "timeout",
        latestSeq: Math.max(0, this.state.room.nextSeq - 1),
        posts,
        stallNudges: stallNudges.map((n) => ({
          cause: n.cause,
          message: n.message,
          citedSeqs: n.citedSeqs,
          nudgeCount: n.nudgeCount,
        })),
        goalChanged: delta.goalChanged,
        ...(delta.goalDelta ? { goal: delta.goalDelta } : {}),
        members: this.state.members.map((m) => this.summarizeMember(m)),
      };
    }

    return {
      roomId: this.state?.room.id ?? null,
      wakeReason,
      timedOut: wakeReason === "timeout",
      latestSeq: this.state ? Math.max(0, this.state.room.nextSeq - 1) : 0,
      posts: collectMatchingPosts(),
      stallNudges: drainNudges(),
    };
  }

  /**
   * Executes `swarm_goal` actions validated by `GoalDagEngine` (with DFS cycle rejection).
   */
  public handleGoalTool(
    callerHandle: string,
    rawParams: Record<string, unknown>,
  ): Record<string, unknown> {
    this.assertActiveRoom();
    const action = typeof rawParams.action === "string" ? rawParams.action.trim().toLowerCase() : "";
    const now = Date.now();

    if (action === "update_goal") {
      const res = CollabRoomEngine.updateGoal(
        this.state!,
        {
          ...(typeof rawParams.title === "string" && rawParams.title.trim()
            ? { title: rawParams.title.trim() }
            : {}),
          ...(typeof rawParams.objective === "string" ? { objective: rawParams.objective } : {}),
          ...(Array.isArray(rawParams.acceptanceCriteria)
            ? {
                acceptanceCriteria: rawParams.acceptanceCriteria.filter(
                  (c): c is string => typeof c === "string" && c.trim().length > 0,
                ),
              }
            : {}),
        },
        { nowMs: now },
      );
      this.state = res.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(res.events);
      return { ok: true, roomId: this.state.room.id, goal: res.goal };
    }

    if (action === "upsert_task") {
      const taskId = typeof rawParams.taskId === "string" ? rawParams.taskId.trim() : "";
      const title = typeof rawParams.title === "string" ? rawParams.title.trim() : "";
      if (!taskId || !title) {
        throw new Error("swarm_goal action 'upsert_task' requires non-empty taskId and title");
      }
      const assigneeHandle =
        typeof rawParams.assigneeHandle === "string" && rawParams.assigneeHandle.trim()
          ? normalizeHandle(rawParams.assigneeHandle)
          : undefined;
      const dependsOn = Array.isArray(rawParams.dependsOn)
        ? rawParams.dependsOn
            .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            .map((d) => d.trim())
        : [];
      const res = CollabRoomEngine.upsertTask(
        this.state!,
        {
          taskId,
          title,
          ...(assigneeHandle ? { assigneeHandle } : {}),
          dependsOn,
          status: normalizeTaskStatus(rawParams.status),
          ...(typeof rawParams.verifyCommand === "string" && rawParams.verifyCommand.trim()
            ? { verifyCommand: rawParams.verifyCommand.trim() }
            : {}),
          ...(typeof rawParams.verifyPassed === "boolean"
            ? { verifyPassed: rawParams.verifyPassed }
            : {}),
          ...(typeof rawParams.summary === "string" ? { summary: rawParams.summary } : {}),
          ...(rawParams.executionRef &&
          typeof rawParams.executionRef === "object" &&
          !Array.isArray(rawParams.executionRef)
            ? { executionRef: rawParams.executionRef as Record<string, string> }
            : {}),
        },
        { nowMs: now },
      );
      this.state = res.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(res.events);
      return {
        ok: true,
        roomId: this.state.room.id,
        task: res.task,
        readyTaskIds: res.readyTasks.map((t) => t.taskId),
        transitionedToReview: res.transitionedToReview,
        revision: this.state.room.goal.revision,
      };
    }

    if (action === "add_decision") {
      const summary = typeof rawParams.summary === "string" ? rawParams.summary.trim() : "";
      if (!summary) {
        throw new Error("swarm_goal action 'add_decision' requires a non-empty summary");
      }
      const decidedBy =
        typeof rawParams.decidedBy === "string" && rawParams.decidedBy.trim()
          ? normalizeHandle(rawParams.decidedBy)
          : normalizeHandle(callerHandle);
      const res = CollabRoomEngine.updateGoal(
        this.state!,
        {
          appendDecision: {
            id: `dec_${randomUUID().slice(0, 8)}`,
            summary,
            decidedBy,
          },
        },
        { nowMs: now },
      );
      this.state = res.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(res.events);
      return { ok: true, roomId: this.state.room.id, goal: res.goal };
    }

    if (action === "add_question") {
      const question = typeof rawParams.question === "string" ? rawParams.question.trim() : "";
      if (!question) {
        throw new Error("swarm_goal action 'add_question' requires a non-empty question");
      }
      const questionId =
        typeof rawParams.id === "string" && rawParams.id.trim()
          ? rawParams.id.trim()
          : `q_${randomUUID().slice(0, 8)}`;
      const raisedBy =
        typeof rawParams.raisedBy === "string" && rawParams.raisedBy.trim()
          ? normalizeHandle(rawParams.raisedBy)
          : normalizeHandle(callerHandle);
      const res = CollabRoomEngine.updateGoal(
        this.state!,
        {
          upsertOpenQuestion: {
            id: questionId,
            question,
            raisedBy,
            resolved: false,
          },
        },
        { nowMs: now },
      );
      this.state = res.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(res.events);
      return { ok: true, roomId: this.state.room.id, questionId, goal: res.goal };
    }

    if (action === "resolve_question") {
      const questionId =
        typeof rawParams.questionId === "string"
          ? rawParams.questionId.trim()
          : typeof rawParams.id === "string"
            ? rawParams.id.trim()
            : "";
      if (!questionId) {
        throw new Error("swarm_goal action 'resolve_question' requires questionId");
      }
      const res = CollabRoomEngine.updateGoal(
        this.state!,
        { resolveOpenQuestionId: questionId },
        { nowMs: now },
      );
      this.state = res.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(res.events);
      return { ok: true, roomId: this.state.room.id, goal: res.goal };
    }

    if (action === "set_status") {
      const nextStatus = normalizeRoomStatus(rawParams.status);
      const reason = typeof rawParams.reason === "string" ? rawParams.reason.trim() : undefined;
      const nextRoom = {
        ...this.state!.room,
        status: nextStatus,
        updatedAt: now,
      };
      this.state = {
        ...this.state!,
        room: nextRoom,
      };
      this.persistMembersAndPlan();

      if (nextStatus === "done" || nextStatus === "archived") {
        this.stopWatchdog();
        this.emitCollabEvents([
          {
            type: "room_closed",
            roomId: nextRoom.id,
            status: nextStatus,
            ...(reason ? { reason } : {}),
            timestamp: now,
          },
        ]);
        this.closeAllWaiters("closed");
      } else {
        this.emitCollabEvents([
          {
            type: "room_state",
            room: nextRoom,
            timestamp: now,
          },
        ]);
      }

      return { ok: true, roomId: nextRoom.id, status: nextStatus };
    }

    throw new Error(
      `Unsupported swarm_goal action "${action}" (expected update_goal, upsert_task, add_decision, add_question, resolve_question, or set_status)`,
    );
  }

  /**
   * Cleanly finishes an active Swarm turn: stops watchdog timer, shuts down all in-process workers,
   * cleans up every CoW worktree (including any concurrent provisions), flushes pending ACP notifications,
   * and marks the room done if open.
   *
   * Strictly single-flight: concurrent callers (e.g. `session/cancel` + `session/prompt` finally)
   * await the exact same teardown promise so `session/prompt` NEVER resolves with an orphan worktree.
   */
  public async deactivateAfterTurn(opts?: { cancelled?: boolean }): Promise<void> {
    this.deactivating = true;
    this.active = false;

    if (this.deactivationPromise) {
      return this.deactivationPromise;
    }

    const cancelled = opts?.cancelled === true;
    const runTeardown = async (): Promise<void> => {
      try {
        this.stopWatchdog();
        this.closeAllWaiters(cancelled ? "aborted" : "closed");

        // Drain both registered workers AND any concurrent in-flight worktree provisions
        for (let pass = 0; pass < 4; pass += 1) {
          const snapshotWorkers = [...this.workers.values()];
          const snapshotProvisions = [...this.pendingProvisions];
          if (snapshotWorkers.length === 0 && snapshotProvisions.length === 0) {
            break;
          }
          if (snapshotWorkers.length > 0) {
            await Promise.allSettled(
              snapshotWorkers.map((w) => this.disposeWorkerRuntime(w, cancelled)),
            );
            for (const w of snapshotWorkers) {
              if (this.workers.get(w.handle) === w) {
                this.workers.delete(w.handle);
              }
            }
          }
          if (snapshotProvisions.length > 0) {
            await Promise.allSettled(snapshotProvisions);
          }
        }

        if (
          this.state &&
          this.state.room.status !== "done" &&
          this.state.room.status !== "archived"
        ) {
          const now = Date.now();
          const closedStatus: "done" | "archived" = cancelled ? "archived" : "done";
          const nextRoom = {
            ...this.state.room,
            status: closedStatus,
            updatedAt: now,
          };
          this.state = {
            ...this.state,
            room: nextRoom,
          };
          this.persistMembersAndPlan();
          this.emitCollabEvents([
            {
              type: "room_closed",
              roomId: nextRoom.id,
              status: closedStatus,
              reason: cancelled ? "Swarm turn cancelled" : "Swarm turn completed",
              timestamp: now,
            },
          ]);
        }

        await this.flushPendingNotifications();
      } finally {
        this.deactivationPromise = null;
        this.deactivating = false;
      }
    };

    this.deactivationPromise = runTeardown();
    return this.deactivationPromise;
  }

  /**
   * Cancels all running workers immediately (called on parent `session/cancel`).
   */
  public async cancelAll(): Promise<void> {
    await this.deactivateAfterTurn({ cancelled: true });
  }

  /**
   * Final teardown on session disposal — guarantees 0 orphan timers, sessions, or worktrees.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.deactivateAfterTurn({ cancelled: true });
    this.state = null;
    this.persistDir = null;
    this.pendingNudgesByHandle.clear();
  }

  public async flushPendingNotifications(): Promise<void> {
    if (this.pendingNotifies.length === 0) return;
    const batch = this.pendingNotifies.splice(0, this.pendingNotifies.length);
    await Promise.allSettled(batch);
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private assertActiveRoom(): void {
    if (!this.state || !this.active) {
      throw new Error(
        "No active Swarm room in this session. Start one with /swarm <goal> or /teamwork <goal>.",
      );
    }
  }

  private summarizeMember(m: CollabMemberRecord): Record<string, unknown> {
    return {
      memberId: m.memberId,
      handle: m.handle,
      displayName: m.displayName,
      role: m.role,
      runtimeKind: m.runtimeKind,
      ...(m.model ? { model: m.model } : {}),
      workspaceMode: m.workspaceMode,
      ...(m.worktreeBranch ? { worktreeBranch: m.worktreeBranch } : {}),
      channels: m.channels,
      state: m.state,
      lastReadSeq: m.lastReadSeq,
      lastPostSeq: m.lastPostSeq,
      ...(m.usage ? { usage: m.usage } : {}),
    };
  }

  private startWatchdog(stallThresholdMs: number): void {
    this.stopWatchdog();
    const intervalMs = Math.min(this.watchdogIntervalMs, Math.max(25, Math.floor(stallThresholdMs / 2)));
    this.watchdogTimer = setInterval(() => {
      try {
        this.runWatchdogTick(Date.now());
      } catch {
        // Never allow watchdog tick errors to crash the server
      }
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private persistMembersAndPlan(): void {
    if (!this.persistDir || !this.state) return;
    try {
      mkdirSync(this.persistDir, { recursive: true });
      writeFileSync(
        join(this.persistDir, "members.json"),
        JSON.stringify(
          {
            roomId: this.state.room.id,
            title: this.state.room.title,
            status: this.state.room.status,
            updatedAt: this.state.room.updatedAt,
            members: this.state.members,
          },
          null,
          2,
        ),
        "utf-8",
      );
      writeFileSync(
        join(this.persistDir, "plan.json"),
        JSON.stringify(
          {
            roomId: this.state.room.id,
            goal: this.state.room.goal,
            revision: this.state.room.goal.revision,
            updatedAt: this.state.room.updatedAt,
          },
          null,
          2,
        ),
        "utf-8",
      );
    } catch {
      // Ignore transient persistence errors
    }
  }

  private appendBoardPostToDisk(post: CollabBoardPost): void {
    if (!this.persistDir) return;
    try {
      mkdirSync(this.persistDir, { recursive: true });
      appendFileSync(join(this.persistDir, "board.jsonl"), `${JSON.stringify(post)}\n`, "utf-8");
    } catch {
      // Ignore transient persistence errors
    }
  }

  private emitAcpSessionUpdate(
    update: Record<string, unknown>,
    topMeta?: Record<string, unknown>,
  ): void {
    const parent = this.getParentContext();
    const client = parent.activeClient ?? parent.lastClient;
    if (!client) return;
    const p = client
      .notify(acp.methods.client.session.update, {
        sessionId: parent.sessionId,
        update: update as unknown as acp.SessionUpdate,
        ...(topMeta ? { _meta: topMeta } : {}),
      })
      .catch(() => undefined);
    this.pendingNotifies.push(p);
  }

  private emitCollabEvents(events: readonly CollabRoomEvent[]): void {
    if (!this.state || events.length === 0) return;
    const roomId = this.state.room.id;
    for (const event of events) {
      const envelope = CollabAcpWireEnvelopeSchema.parse({
        version: 1,
        roomId,
        event,
      });
      this.emitAcpSessionUpdate(
        {
          sessionUpdate: "session_info_update",
          _meta: { nousCollab: envelope },
        },
        { nousCollab: envelope },
      );
    }
  }

  private countWaitersForHandle(handle: string): number {
    let count = 0;
    for (const w of this.waiters) {
      if (w.handle === handle) count += 1;
    }
    return count;
  }

  private wakeWaitersForHandle(
    handle: string,
    reason: "post" | "nudge" | "closed" | "aborted",
  ): boolean {
    let wokeAny = false;
    for (const w of [...this.waiters]) {
      if (w.handle === handle) {
        w.resolve(reason);
        wokeAny = true;
      }
    }
    return wokeAny;
  }

  private notifyWaitersOnPost(post: CollabBoardPost): void {
    if (!this.state) return;
    for (const w of [...this.waiters]) {
      if (post.seq <= w.sinceSeq) continue;
      if (post.authorId === w.memberId) continue;
      if (!post.revealed) continue;
      const member = this.state.members.find((m) => m.memberId === w.memberId);
      if (!member) continue;
      const mentioned = post.mentions.includes(member.handle) || post.mentions.includes("all");
      if (w.mentionsOnly ? mentioned : mentioned || canMemberSeeChannel(member, post.channel)) {
        w.resolve("post");
      }
    }
  }

  private closeAllWaiters(reason: "closed" | "aborted"): void {
    for (const w of [...this.waiters]) {
      w.resolve(reason);
    }
    this.waiters.clear();
  }

  private resolveWorkerModel(
    parent: SwarmParentContext,
    params: {
      role: Exclude<CollabMemberRole, "owner" | "coordinator" | "bot">;
      modelRole?: PiRoleName;
      explicitModel?: string;
      effort?: string;
    },
  ): {
    model: PiModel | undefined;
    effort: PiThinkingLevel | undefined;
    resolvedRole?: PiRoleName;
  } {
    const explicitEffort = normalizeThinkingLevel(params.effort);

    if (params.explicitModel && params.explicitModel.trim()) {
      const direct = this.resolveModelById(
        parent.modelRuntime,
        this.agentDir,
        params.explicitModel.trim(),
      );
      if (direct) {
        return {
          model: direct,
          effort: explicitEffort ?? parent.thinkingLevel,
        };
      }
    }

    const effectiveRole: PiRoleName =
      params.modelRole ??
      (params.role === "researcher"
        ? "research"
        : params.role === "reviewer"
          ? "reviewer"
          : params.role === "coder"
            ? "coder"
            : "fast");

    const effectiveSiblings: Partial<Record<PiRoleName, PiModelRef>> = {
      ...this.siblingModels,
    };
    if (!effectiveSiblings.coder && parent.model) {
      effectiveSiblings.coder = {
        provider: parent.model.provider,
        id: parent.model.id,
      };
    }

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

    return {
      model: resolved.model ?? parent.model,
      effort:
        explicitEffort ?? normalizeThinkingLevel(resolved.effort) ?? parent.thinkingLevel,
      resolvedRole: effectiveRole,
    };
  }

  private async createWorkerSession(params: {
    worker: SwarmWorkerRuntime;
    model: PiModel | undefined;
    effort: PiThinkingLevel | undefined;
  }): Promise<AgentSession> {
    const { worker } = params;
    const parent = this.getParentContext();

    const workerBridgeExtension: ExtensionFactory = (pi) => {
      pi.on("tool_call", async (event, ctx) => {
        const liveParent = this.getParentContext();
        const inputObj =
          event.input && typeof event.input === "object" && !Array.isArray(event.input)
            ? (event.input as Record<string, unknown>)
            : {};
        const lowerTool = event.toolName.toLowerCase();

        // Fail closed on malformed file:// URLs
        let resolvedFileTarget: string | undefined;
        if (
          isPiFileToolName(event.toolName) &&
          typeof inputObj.path === "string" &&
          inputObj.path.length > 0
        ) {
          try {
            resolvedFileTarget = resolvePiToolPath(inputObj.path, worker.cwd);
          } catch (err) {
            return {
              block: true,
              reason: `Invalid path for ${event.toolName}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            };
          }
        }

        // Prevent workers from calling coordinator-only roster or nested subagent/workflow tools
        if (SWARM_WORKER_RECURSION_EXCLUDED_TOOLS.includes(lowerTool)) {
          return {
            block: true,
            reason: `Swarm worker "@${worker.handle}" cannot invoke "${event.toolName}".`,
          };
        }

        // Code-enforced read-only hard lock (`researcher`/`reviewer` or monotonic parent ceiling)
        if (
          worker.readOnly ||
          liveParent.readOnly ||
          liveParent.permissionMode === "read_only"
        ) {
          if (
            !WORKER_READ_ONLY_ALLOWED_TOOLS.has(lowerTool) &&
            !isHubControlledMcpTool(event.toolName, liveParent.verifiedHubMcpServerNames) &&
            !isInternalDiscoveryTool(event.toolName)
          ) {
            return {
              block: true,
              reason: `Swarm worker "@${worker.handle}" (${worker.role}) is strictly read-only and blocks tool "${event.toolName}".`,
            };
          }
          return undefined;
        }

        // Monotonic parent Plan mode ceiling
        if (liveParent.planMode || liveParent.currentModeId === "plan") {
          if (PI_EDIT_TOOLS.has(lowerTool)) {
            return {
              block: true,
              reason: `Parent Plan mode is read-only: "${event.toolName}" is blocked for worker "@${worker.handle}".`,
            };
          }
          if (lowerTool === "bash" || lowerTool === "powershell" || lowerTool === "bash_bg") {
            const cmd = typeof inputObj.command === "string" ? inputObj.command : "";
            if (lowerTool === "bash_bg" && inputObj.isDaemon === true) {
              return {
                block: true,
                reason: `Parent Plan mode blocks daemon processes for worker "@${worker.handle}".`,
              };
            }
            if (!isReadOnlyPlanShellCommand(cmd)) {
              return {
                block: true,
                reason: `Parent Plan mode blocks mutating shell command for worker "@${worker.handle}".`,
              };
            }
          }
          if (lowerTool === "task_manage" && !isReadOnlyTaskManageAction(inputObj)) {
            return {
              block: true,
              reason: `Parent Plan mode blocks mutating task_manage action for worker "@${worker.handle}".`,
            };
          }
        }

        if (event.toolName === "write" && resolvedFileTarget) {
          try {
            if (existsSync(resolvedFileTarget)) {
              const st = statSync(resolvedFileTarget);
              if (st.isFile() && st.size <= MAX_WRITE_DIFF_SNAPSHOT_BYTES) {
                worker.preWriteSnapshots.set(
                  event.toolCallId,
                  readFileSync(resolvedFileTarget, "utf-8"),
                );
              } else {
                worker.preWriteSnapshots.set(event.toolCallId, null);
              }
            } else {
              worker.preWriteSnapshots.set(event.toolCallId, null);
            }
          } catch {
            worker.preWriteSnapshots.set(event.toolCallId, null);
          }
        }

        if (
          isSwarmTool(event.toolName) ||
          isHubControlledMcpTool(event.toolName, liveParent.verifiedHubMcpServerNames) ||
          isInternalDiscoveryTool(event.toolName)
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
            reason: `No active ACP client available to authorize swarm worker tool "${event.toolName}"`,
          };
        }

        const decision = await requestAcpToolPermission({
          client,
          sessionId: liveParent.sessionId,
          toolCallId: `${worker.subagentId}:${event.toolCallId}`,
          toolName: event.toolName,
          input: event.input,
          cwd: worker.cwd,
          signal: ctx.signal,
        });
        if (!decision.allowed) {
          return {
            block: true,
            reason:
              decision.reason ??
              `Permission denied for swarm worker "@${worker.handle}" tool "${event.toolName}"`,
          };
        }
        return undefined;
      });
    };

    const extensionFactories: Array<{ name: string; factory: ExtensionFactory; hidden: boolean }> = [
      { name: "nous-swarm-worker-bridge", factory: workerBridgeExtension, hidden: true },
      {
        name: "nous-swarm-worker-tools",
        factory: createSwarmWorkerToolsExtension(this, worker.handle),
        hidden: true,
      },
      {
        name: "nous-swarm-worker-web-docs",
        factory: createWebAndDocsExtension({
          cwd: worker.cwd,
          agentDir: this.agentDir,
        }),
        hidden: true,
      },
    ];

    if (!worker.readOnly) {
      extensionFactories.push(
        {
          name: "nous-swarm-worker-ergonomics",
          factory: createCoreErgonomicsExtension({
            cwd: worker.cwd,
            readOnly: false,
          }),
          hidden: true,
        },
        {
          name: "nous-swarm-worker-bg-tasks",
          factory: createBackgroundTasksExtension({
            cwd: worker.cwd,
            registry: worker.backgroundTasks,
          }),
          hidden: true,
        },
      );
    }

    const systemPrompt = buildWorkerSystemPrompt({
      handle: worker.handle,
      role: worker.role,
      roomTitle: this.state!.room.title,
      readOnly: worker.readOnly,
      workspaceMode: worker.workspaceMode,
      cwd: worker.cwd,
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd: worker.cwd,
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

    const excludeTools = worker.readOnly
      ? [...SWARM_READ_ONLY_EXCLUDED_TOOLS, "swarm_roster"]
      : [...SWARM_WORKER_RECURSION_EXCLUDED_TOOLS];

    const { session } = await createAgentSession({
      cwd: worker.cwd,
      agentDir: this.agentDir,
      modelRuntime: parent.modelRuntime,
      settingsManager: parent.settingsManager,
      sessionManager: SessionManager.inMemory(worker.cwd),
      resourceLoader,
      tools: worker.readOnly
        ? [...SWARM_BUILTIN_READ_ONLY_TOOLS]
        : [...SWARM_BUILTIN_NORMAL_TOOLS],
      excludeTools,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { thinkingLevel: params.effort } : {}),
    });

    await session.bindExtensions({ mode: "rpc" });

    const activeTools = session.getActiveToolNames();
    const filtered = worker.readOnly
      ? activeTools.filter((n) => WORKER_READ_ONLY_ALLOWED_TOOLS.has(n.toLowerCase()))
      : activeTools.filter((n) => !SWARM_WORKER_RECURSION_EXCLUDED_TOOLS.includes(n.toLowerCase()));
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

  private wakeWorker(handle: string, note: string): void {
    const worker = this.workers.get(handle);
    if (!worker || worker.killed || worker.disposed || !this.active) return;

    // If worker is explicitly parked inside `swarm_wait`, wake that waiter directly!
    if (worker.parkedInWaitTool) {
      this.wakeWaitersForHandle(handle, note.startsWith("[Stall Watchdog") ? "nudge" : "post");
      return;
    }

    worker.pendingWakeNotes.push(note);
    worker.wakeRequested = true;

    if (!worker.runningLoop) {
      worker.runningLoop = this.runWorkerLoop(worker).finally(() => {
        worker.runningLoop = null;
        if (worker.wakeRequested && !worker.killed && !worker.disposed && this.active) {
          worker.runningLoop = this.runWorkerLoop(worker).finally(() => {
            worker.runningLoop = null;
          });
        }
      });
      worker.runningLoop.catch(() => undefined);
    }
  }

  private async runWorkerLoop(worker: SwarmWorkerRuntime): Promise<void> {
    while (worker.wakeRequested && !worker.killed && !worker.disposed && this.active && this.state) {
      worker.wakeRequested = false;
      const wakeNotes = worker.pendingWakeNotes.splice(0, worker.pendingWakeNotes.length);
      const session = worker.session;
      if (!session) return;

      const turnAc = new AbortController();
      worker.activeAbort = turnAc;

      let releaseSlot: (() => void) | null = null;
      try {
        releaseSlot = await this.semaphore.acquire(turnAc.signal);
      } catch {
        return;
      }

      if (worker.killed || worker.disposed || !this.active || !this.state) {
        releaseSlot();
        return;
      }

      // Mark worker as "working" and compute incremental KV-cache-safe board delta
      const workingUpdate = CollabRoomEngine.updateMemberState(
        this.state,
        worker.memberId,
        { state: "working" },
        { nowMs: Date.now() },
      );
      this.state = workingUpdate.state;
      const delta = CollabRoomEngine.buildMemberContextDelta(this.state, worker.memberId, {
        markRead: true,
      });
      this.state = delta.state;
      this.persistMembersAndPlan();
      this.emitCollabEvents(workingUpdate.events);

      const promptSections: string[] = [];
      if (delta.goalChanged && delta.goalDelta) {
        promptSections.push(
          `[Goal Blackboard rev=${delta.goalRevision}]\n${JSON.stringify(delta.goalDelta, null, 2)}`,
        );
      }
      if (delta.posts.length > 0) {
        const formattedPosts = delta.posts.map(
          (p) => `#${p.seq} [${p.channel}/${p.kind}] @${p.authorHandle}: ${p.content}`,
        );
        promptSections.push(`[New Board Posts]\n${formattedPosts.join("\n")}`);
      }
      const nudges = this.pendingNudgesByHandle.get(worker.handle);
      if (nudges && nudges.length > 0) {
        this.pendingNudgesByHandle.delete(worker.handle);
        promptSections.push(
          `[Stall Watchdog Nudges]\n${nudges.map((n) => `- (${n.cause}): ${n.message}`).join("\n")}`,
        );
      } else if (promptSections.length === 0 && wakeNotes.length > 0) {
        promptSections.push(`[Wake Notification]\n${wakeNotes.join("\n")}`);
      }

      const deltaPrompt =
        promptSections.join("\n\n") ||
        "Check the current board state and post your status via `swarm_post`.";

      const childMeta = {
        subagentId: worker.subagentId,
        role: worker.handle,
        agentType: "swarm",
        roomId: this.state.room.id,
        handle: worker.handle,
        ...(worker.modelLabel ? { model: worker.modelLabel } : {}),
      };

      const toolArgsByCallId = new Map<string, { toolName: string; args: Record<string, unknown> }>();
      let stepInput = 0;
      let stepCached = 0;
      let stepOutput = 0;
      let stepCost = 0;

      const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "message_update") {
          const ame = event.assistantMessageEvent;
          if (ame.type === "thinking_delta" && ame.delta) {
            this.emitAcpSessionUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: ame.delta },
              _meta: childMeta,
            });
          } else if (ame.type === "text_delta" && ame.delta) {
            this.emitAcpSessionUpdate({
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
            meta = buildStructuredToolMeta(event.toolName, argsObj, worker.cwd);
          } catch {
            meta = { kind: "other", title: event.toolName, rawInput: argsObj };
          }
          this.emitAcpSessionUpdate({
            sessionUpdate: "tool_call",
            toolCallId: `${worker.subagentId}:${event.toolCallId}`,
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
          const preWrite = worker.preWriteSnapshots.get(event.toolCallId);
          worker.preWriteSnapshots.delete(event.toolCallId);
          const argsObj = tracked?.args ?? {};
          let meta: ReturnType<typeof buildStructuredToolMeta>;
          try {
            meta = buildStructuredToolMeta(event.toolName, argsObj, worker.cwd);
          } catch {
            meta = { kind: "other", title: event.toolName, rawInput: argsObj };
          }
          const resultText = this.formatToolResultText(event.result);
          const diffBlocks = event.isError
            ? []
            : buildToolCallDiffBlocks(event.toolName, argsObj, worker.cwd, preWrite);
          const content: acp.ToolCallContent[] = [
            ...diffBlocks,
            ...(resultText
              ? [{ type: "content" as const, content: { type: "text" as const, text: resultText } }]
              : []),
          ];
          this.emitAcpSessionUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: `${worker.subagentId}:${event.toolCallId}`,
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
          const u = msg.usage;
          if (u) {
            const uncached = Math.max(0, Math.trunc(u.input ?? 0));
            const cacheRead = Math.max(0, Math.trunc(u.cacheRead ?? 0));
            const cacheWrite = Math.max(0, Math.trunc(u.cacheWrite ?? 0));
            const out = Math.max(0, Math.trunc(u.output ?? 0));
            stepInput += uncached + cacheRead + cacheWrite;
            stepCached += cacheRead;
            stepOutput += out;
            stepCost +=
              typeof u.cost?.total === "number" && Number.isFinite(u.cost.total)
                ? u.cost.total
                : 0;
          }
        }
      });

      let turnFailed = false;
      try {
        await session.prompt(deltaPrompt, {
          expandPromptTemplates: false,
          source: "rpc",
        });
        await session.waitForIdle();
      } catch {
        if (!worker.killed && !turnAc.signal.aborted) {
          turnFailed = true;
        }
      } finally {
        unsubscribe();
        worker.activeAbort = null;
        releaseSlot();
      }

      if (this.state && !worker.killed && !worker.disposed) {
        const nextMemberState = turnFailed ? "error" : "waiting";
        const updated = CollabRoomEngine.updateMemberState(
          this.state,
          worker.memberId,
          {
            state: nextMemberState,
            ...(stepInput > 0 || stepOutput > 0 || stepCost > 0
              ? {
                  usageDelta: {
                    inputTokens: stepInput,
                    cachedTokens: stepCached,
                    outputTokens: stepOutput,
                    costUsd: stepCost,
                  },
                }
              : {}),
          },
          { nowMs: Date.now() },
        );
        this.state = updated.state;
        this.persistMembersAndPlan();
        this.emitCollabEvents(updated.events);
      }
    }
  }

  private async killWorker(handle: string, reason?: string): Promise<void> {
    const worker = this.workers.get(handle);
    if (worker) {
      await this.disposeWorkerRuntime(worker, true);
      this.workers.delete(handle);
    }

    if (!this.state) return;
    const member = this.state.members.find((m) => m.handle === handle);
    if (!member) {
      throw new Error(`Unknown swarm member "@${handle}"`);
    }

    const now = Date.now();
    const updated = CollabRoomEngine.updateMemberState(
      this.state,
      member.memberId,
      { state: "killed" },
      { nowMs: now },
    );
    this.state = updated.state;
    this.persistMembersAndPlan();
    this.emitCollabEvents([
      ...updated.events,
      {
        type: "member_removed",
        roomId: this.state.room.id,
        memberId: member.memberId,
        handle: member.handle,
        ...(reason ? { reason } : {}),
        timestamp: now,
      },
    ]);
  }

  private async disposeWorkerRuntime(
    worker: SwarmWorkerRuntime,
    cancelled: boolean,
  ): Promise<void> {
    if (worker.disposePromise) {
      return worker.disposePromise;
    }

    worker.disposePromise = (async () => {
      worker.killed = true;
      worker.wakeRequested = false;
      this.wakeWaitersForHandle(worker.handle, "aborted");

      try {
        worker.activeAbort?.abort(new Error(`Swarm worker "@${worker.handle}" stopped`));
      } catch {
        // ignore
      }

      if (worker.session) {
        try {
          await worker.session.abort();
        } catch {
          // ignore
        }
      }

      if (worker.runningLoop) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            worker.runningLoop.catch(() => undefined),
            new Promise<void>((r) => {
              timer = setTimeout(r, 3_000);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      // Kill child background tasks BEFORE removing worktree (Windows EBUSY safety)
      try {
        await worker.backgroundTasks.dispose();
      } catch {
        // ignore
      }

      if (worker.session) {
        const sess = worker.session;
        worker.session = null;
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

      worker.disposed = true;

      this.emitAcpSessionUpdate({
        sessionUpdate: "subagent_update",
        sessionId: worker.subagentId,
        title: `${worker.handle} (${worker.role})`,
        cwd: worker.cwd,
        state: { state: cancelled ? "cancelled" : "completed" },
        _meta: {
          subagentId: worker.subagentId,
          role: worker.handle,
          agentType: "swarm",
          ...(this.state ? { roomId: this.state.room.id } : {}),
          ...(worker.modelLabel ? { model: worker.modelLabel } : {}),
        },
      });

      if (worker.worktree) {
        const wt = worker.worktree;
        worker.worktree = null;
        await cleanupSwarmWorktree(wt);
      }
    })();

    return worker.disposePromise;
  }
}

// ---------------------------------------------------------------------------
// Compact Swarm Tool Schemas (Exposed ONLY while Swarm is Active)
// ---------------------------------------------------------------------------

const SWARM_ROSTER_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["add", "status", "kill", "list"],
      description: "Roster operation: add a worker, check room status, kill a worker, or list members.",
    },
    handle: {
      type: "string",
      description: "Lowercase member handle (^[a-z0-9][a-z0-9_-]{0,31}$), required for add/kill.",
    },
    displayName: {
      type: "string",
      description: "Optional human-readable display name.",
    },
    role: {
      type: "string",
      enum: ["researcher", "coder", "reviewer", "specialist"],
      description: "Worker role (`researcher` and `reviewer` are hard-locked read-only).",
    },
    modelRole: {
      type: "string",
      enum: ["coordinator", "coder", "research", "reviewer", "fast"],
      description: "Optional logical model role override for M1 role-router resolution.",
    },
    model: {
      type: "string",
      description: "Optional explicit `<provider>/<modelId>` override.",
    },
    effort: {
      type: "string",
      enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
      description: "Optional thinking level override.",
    },
    workspace: {
      type: "string",
      enum: ["inherit", "readonly", "worktree_cow"],
      description: "Workspace mode (`worktree_cow` provisions an isolated CoW Git worktree for coders).",
    },
    channels: {
      type: "array",
      items: { type: "string" },
      description: "Subscribed board channels (always includes `main`).",
    },
    brief: {
      type: "string",
      description: "Optional initial task brief posted to the board to wake the new worker immediately.",
    },
    reason: {
      type: "string",
      description: "Optional reason when killing a worker.",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const SWARM_POST_SCHEMA = {
  type: "object",
  properties: {
    channel: {
      type: "string",
      description: "Target board channel (default: `main`).",
    },
    kind: {
      type: "string",
      enum: ["chat", "brief", "finding", "critique", "decision", "handoff", "synthesis", "task_report"],
      description: "Post kind (default: `chat`).",
    },
    content: {
      type: "string",
      description: "Board post content. Use `@handle` to deterministically wake target member(s).",
    },
    mentions: {
      type: "array",
      items: { type: "string" },
      description: "Optional explicit handle mentions (defaults to `@handle` extraction from content).",
    },
  },
  required: ["content"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const SWARM_WAIT_SCHEMA = {
  type: "object",
  properties: {
    sinceSeq: {
      type: "number",
      description: "Return posts with seq > sinceSeq (defaults to caller's lastReadSeq).",
    },
    mentionsOnly: {
      type: "boolean",
      description: "When true, only wake on posts explicitly mentioning your `@handle` or `@all`.",
    },
    timeoutMs: {
      type: "number",
      description: "Max wait duration in ms (default 60000, max 300000).",
    },
  },
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const SWARM_GOAL_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["update_goal", "upsert_task", "add_decision", "add_question", "resolve_question", "set_status"],
      description: "Goal blackboard / task DAG / room lifecycle operation.",
    },
    title: { type: "string", description: "Goal or task title." },
    objective: { type: "string", description: "Updated goal objective." },
    acceptanceCriteria: {
      type: "array",
      items: { type: "string" },
      description: "Acceptance criteria list.",
    },
    taskId: { type: "string", description: "Task identifier for `upsert_task`." },
    assigneeHandle: { type: "string", description: "Assigned member handle for `upsert_task`." },
    dependsOn: {
      type: "array",
      items: { type: "string" },
      description: "Dependency task IDs (cycle-checked via DFS).",
    },
    status: {
      type: "string",
      description: "Task status (`todo|running|review|done|failed|cancelled`) or room status (`active|paused|review|done|archived`).",
    },
    verifyCommand: { type: "string", description: "Optional verification command for a task." },
    verifyPassed: { type: "boolean", description: "Optional verification pass status for a task." },
    summary: { type: "string", description: "Task summary or decision summary." },
    decidedBy: { type: "string", description: "Handle that made the decision." },
    id: { type: "string", description: "Optional open question ID." },
    questionId: { type: "string", description: "Question ID for `resolve_question`." },
    question: { type: "string", description: "Open question text for `add_question`." },
    raisedBy: { type: "string", description: "Handle that raised the question." },
    reason: { type: "string", description: "Optional reason for `set_status`." },
  },
  required: ["action"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

function createSwarmWorkerToolsExtension(
  coordinator: PiSwarmCoordinator,
  workerHandle: string,
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "swarm_post",
      label: "swarm_post",
      description:
        "Post a message, finding, critique, or task report to the shared Swarm board. `@handle` mentions deterministically wake target members.",
      parameters: SWARM_POST_SCHEMA,
      async execute(_toolCallId, rawParams) {
        const payload = coordinator.handlePostTool(
          workerHandle,
          (rawParams ?? {}) as Record<string, unknown>,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });

    pi.registerTool({
      name: "swarm_wait",
      label: "swarm_wait",
      description:
        "Park cleanly until a matching board post, `@mention`, or watchdog nudge arrives.",
      parameters: SWARM_WAIT_SCHEMA,
      async execute(_toolCallId, rawParams, signal) {
        const payload = await coordinator.handleWaitTool(
          workerHandle,
          (rawParams ?? {}) as Record<string, unknown>,
          signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });

    pi.registerTool({
      name: "swarm_goal",
      label: "swarm_goal",
      description:
        "Update the shared Goal Blackboard, Task DAG (DFS cycle-checked), decisions, or open questions.",
      parameters: SWARM_GOAL_SCHEMA,
      async execute(_toolCallId, rawParams) {
        const payload = coordinator.handleGoalTool(
          workerHandle,
          (rawParams ?? {}) as Record<string, unknown>,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });
  };
}

export interface SwarmExtensionOptions {
  coordinator: PiSwarmCoordinator;
}

/**
 * Registers the 4 compact Swarm coordinator tools (`swarm_roster`, `swarm_post`, `swarm_wait`, `swarm_goal`).
 * Zero Resting Tax: these tools are deactivated on session creation and ONLY activated when a turn
 * invokes `/swarm` or `/teamwork`, preserving `CANONICAL_PI_TOOL_ORDER` and Prefix KV Cache.
 */
export function createSwarmExtension(options: SwarmExtensionOptions): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "swarm_roster",
      label: "swarm_roster",
      description:
        "Manage Swarm workers (`add` | `status` | `kill` | `list`) with heterogeneous role routing, read-only locks for researcher/reviewer, and optional `worktree_cow` isolation.",
      parameters: SWARM_ROSTER_SCHEMA,
      async execute(_toolCallId, rawParams) {
        const payload = await options.coordinator.handleRosterTool(
          (rawParams ?? {}) as Record<string, unknown>,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });

    pi.registerTool({
      name: "swarm_post",
      label: "swarm_post",
      description:
        "Post a message, brief, decision, or synthesis to the Swarm board with deterministic `@handle` mention routing.",
      parameters: SWARM_POST_SCHEMA,
      async execute(_toolCallId, rawParams) {
        const payload = options.coordinator.handlePostTool(
          "coordinator",
          (rawParams ?? {}) as Record<string, unknown>,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });

    pi.registerTool({
      name: "swarm_wait",
      label: "swarm_wait",
      description:
        "Park cleanly until new board posts, `@coordinator` mentions, or stall nudges arrive.",
      parameters: SWARM_WAIT_SCHEMA,
      async execute(_toolCallId, rawParams, signal) {
        const payload = await options.coordinator.handleWaitTool(
          "coordinator",
          (rawParams ?? {}) as Record<string, unknown>,
          signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });

    pi.registerTool({
      name: "swarm_goal",
      label: "swarm_goal",
      description:
        "Update the Goal Blackboard, upsert Task DAG nodes (with DFS cycle rejection), record decisions/questions, or set room status.",
      parameters: SWARM_GOAL_SCHEMA,
      async execute(_toolCallId, rawParams) {
        const payload = options.coordinator.handleGoalTool(
          "coordinator",
          (rawParams ?? {}) as Record<string, unknown>,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: payload,
        };
      },
    });
  };
}
