import { createHash, randomUUID } from "node:crypto";
import {
  AcpPermissionPolicySchema,
  CowStrategySchema,
  DelegationWakePolicySchema,
  McpServerConfigSchema,
  ProjectCreateInputSchema,
  ProjectUpdateInputSchema,
  SessionContextModeSchema,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamUpdateInputSchema,
  WorktreeRecordStatusSchema,
  type AcpPermissionPolicy,
  type ActiveRunReport,
  type ApprovalDecision,
  type ApprovalRequest,
  type CanonicalTurnEvent,
  type CowStrategy,
  type CronJob,
  type DelegationWakePolicy,
  type EffortLevel,
  type McpServerConfig,
  type NodeCapabilities,
  type ObservatoryOverview,
  type ObservatoryToolStat,
  type OutboundResponse,
  type OutboxLane,
  type PermissionLevel,
  type Platform,
  type ProjectCreateInput,
  type ProjectRecord,
  type ProjectUpdateInput,
  type SessionContextMode,
  type SessionStatus,
  type SkillDraft,
  type SkillDraftKind,
  type SkillDraftStatus,
  type WorkstreamCreateInput,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamDocUpsertInput,
  type WorkstreamRecord,
  type WorkstreamSearchHit,
  type WorkstreamStatus,
  type WorkstreamUpdateInput,
  type WorktreeRecord,
  type WorktreeRecordStatus,
} from "@nous/protocol";
import {
  buildCoreHandoffPrompt,
  buildDeterministicContinuityBrief,
  type HandoffTurnSummary,
} from "./continuity.js";
import { validateCronExpression, validateCronTimezone } from "./cron.js";
import type { CoreDatabase } from "./database.js";
import { CoreEventBus, type DurableEventBroadcast } from "./event-bus.js";

const PERMISSION_RANK: Record<PermissionLevel, number> = { L0: 0, L1: 1, L2: 2 };

export function narrowPermissionLevel(
  requested: PermissionLevel | undefined,
  policyCeiling: PermissionLevel,
): PermissionLevel {
  if (!requested) return policyCeiling;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[policyCeiling] ? requested : policyCeiling;
}

/**
 * Strips protocol/bridge wrappers, HTML comments (`<!-- ... -->`), routing tags (`[TIER:*]`,
 * `[CHILD_REPORT ...]`), execution notes, and markdown syntax to produce a clean human-readable preview.
 * Strictly platform-agnostic (zero IM-channel or OS conditionals).
 */
export function cleanSessionPreviewText(raw: string): string {
  if (!raw) return "";
  let s = raw.replace(/\r\n/g, "\n");
  // Remove HTML comment payloads (e.g. <!-- OUTBOUND_DRAFT {...} -->)
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Remove trailing or inline execution instruction parenthetical blocks
  s = s.replace(/[（(]\s*执行说明\s*[:：][\s\S]*?[）)]/g, " ");
  s = s.replace(/[（(]\s*执行说明\s*[:：][\s\S]*$/g, " ");
  s = s.replace(/\(\s*Execution\s+(?:note|instructions?)\s*[:：][\s\S]*?\)/gi, " ");
  s = s.replace(/(?:^|\n)\s*执行说明\s*[:：][\s\S]*$/g, "");
  // Strip repeated leading routing / tier / child-report / channel-bridge tags
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*\[TIER:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[CHILD_REPORT[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[From\s+[^\]]+\]\s*[:：]?\s*/i, "");
  }
  // Strip markdown code fences, links, inline emphasis, and leading heading/list punctuation
  s = s.replace(/```[a-zA-Z0-9_-]*\n?/g, " ");
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  s = s
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[#>*+-]+|\d+\.)\s+/, "").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  s = s.replace(/[`*_~]+/g, "");
  return s.replace(/[ \t]+/g, " ").trim();
}

export function deriveAutoSessionTitle(prompt: string, maxChars = 36): string | null {
  if (/^\s*\[CHILD_REPORT\b/i.test(prompt)) {
    return null;
  }
  const cleaned = cleanSessionPreviewText(prompt);
  const firstLine = cleaned
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  const compact = firstLine.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Collapses noisy raw shell commands and multi-line scripts into canonical, single-line
 * Observatory tool categories (max 48 chars) while preserving clean tool identifiers.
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

  // Raw multi-line scripts or shell invocations
  if (
    hasNewline ||
    /^(?:bash|sh|zsh|shell|execute|exec|terminal|run_command|run_shell_command|command)$/i.test(singleLine) ||
    /^(?:\/bin\/(?:ba|z)?sh|sh|bash|zsh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?)\s+/i.test(singleLine) ||
    /^(?:cd|git|pnpm|npm|yarn|npx|ls|cat|rg|grep|find|curl|wget|python3?|node|cargo|mkdir|rm|cp|mv|echo|export|set|chmod|chown|tar|ssh|scp|docker|kubectl|sed|awk|head|tail|wc|env)\s+/i.test(
      singleLine,
    ) ||
    /(?:&&|\|\||\$\(|<<|;\s*\w|\|\s*\w)/.test(singleLine)
  ) {
    return "Shell";
  }

  if (
    /^(?:read_file|read|view_file|readfile|file_read)$/i.test(singleLine) ||
    /^read\s+\S+/i.test(singleLine)
  ) {
    return "Read File";
  }

  if (
    /^(?:edit_file|write_file|write|edit|replace_file_content|multi_replace_file_content|apply_patch|patch|writefile|editfile)$/i.test(
      singleLine,
    ) ||
    /^(?:edit|write|update)\s+\S+/i.test(singleLine)
  ) {
    return "Edit File";
  }

  if (/^(?:grep_search|grep|find_by_name|glob|list_dir|search_files|ripgrep)$/i.test(singleLine)) {
    return "Search";
  }

  if (singleLine.length <= 48) return singleLine;
  return `${singleLine.slice(0, 47).trimEnd()}…`;
}

export interface ListSessionEventsOptions {
  limit?: number;
  afterSeq?: number;
  tail?: number;
  includeSuperseded?: boolean;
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
  sessionTitle: string | null;
  errorText: string | null;
  finishedAt: number | null;
  createdAt: number;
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
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  botId: string;
  nodeId: string;
  parentSessionId: string | null;
  rootSessionId: string;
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
  nativeSessionRef: string | null;
  generation: number;
  status: SessionStatus;
  turnCount: number;
  stepCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  continuityBrief: string | null;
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

/**
 * Hub Orchestrator + EventSink:
 * - Single SQLite WAL transaction commits events, projections, command receipts, and outbox effects.
 * - Enforces generation fencing, idempotency, delegation/cycle/budget guardrails, and reconnect reconciliation.
 */
export class CoreOrchestrator {
  constructor(
    private readonly coreDb: CoreDatabase,
    public readonly eventBus: CoreEventBus = new CoreEventBus(),
  ) {
    this.backfillAutoSessionTitles();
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
  }): NodeRecord {
    const now = Date.now();
    const status = params.status ?? "online";
    const allowedRoots = params.allowedRoots ?? [];
    this.coreDb.db
      .prepare(
        `INSERT INTO nodes (id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           platform = excluded.platform,
           arch = excluded.arch,
           public_key = excluded.public_key,
           status = excluded.status,
           capabilities = excluded.capabilities,
           allowed_roots = excluded.allowed_roots,
           last_heartbeat = excluded.last_heartbeat`,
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
      );
    return this.getNode(params.id)!;
  }

  public getNode(nodeId: string): NodeRecord | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat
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
    };
  }

  public listNodes(): NodeRecord[] {
    const rows = this.coreDb.db.prepare("SELECT id FROM nodes ORDER BY id").all() as Array<{ id: string }>;
    return rows.map((r) => this.getNode(r.id)!);
  }

  public markNodeOffline(nodeId: string): void {
    this.coreDb.db
      .prepare("UPDATE nodes SET status = 'offline' WHERE id = ?")
      .run(nodeId);
  }

  public touchNodeHeartbeat(nodeId: string, now = Date.now()): void {
    this.coreDb.db
      .prepare("UPDATE nodes SET status = 'online', last_heartbeat = ? WHERE id = ?")
      .run(now, nodeId);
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
    return {
      id: String(row.id),
      title: String(row.title),
      status: row.status as WorkstreamStatus,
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

    const tags = [...new Set(parsed.tags ?? [])];
    const id = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `INSERT INTO workstreams (
             id, title, status, coordinator_bot_id, brief_md, closure_summary,
             tags_json, created_at, updated_at, archived_at
           ) VALUES (?, ?, 'active', ?, ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(id, parsed.title, coordinatorBotId, briefMd, JSON.stringify(tags), now, now);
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
    const nextBriefMd = patch.briefMd ?? existing.briefMd;
    const nextTags = patch.tags !== undefined ? [...new Set(patch.tags)] : existing.tags;
    const now = Date.now();

    this.coreDb.transaction(() => {
      this.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             title = ?,
             coordinator_bot_id = ?,
             brief_md = ?,
             tags_json = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextCoordinatorBotId, nextBriefMd, JSON.stringify(nextTags), now, id);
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
                   WHEN status = 'closed' AND NOT EXISTS (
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
    const info = this.coreDb.db
      .prepare("DELETE FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
      .run(workstreamId, slug);
    const deleted = Number(info.changes) > 0;
    if (deleted) {
      this.coreDb.db
        .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
        .run(Date.now(), workstreamId);
    }
    return deleted;
  }

  public searchWorkstreams(
    query: string,
    opts?: { limit?: number; status?: "active" | "archived" | "all" },
  ): WorkstreamSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 20) || 20));
    const statusFilter = opts?.status && opts.status !== "all" ? opts.status : null;

    type RawWsSearchRow = {
      id: string;
      title: string;
      status: WorkstreamStatus;
      brief_md: string;
      closure_summary: string | null;
      archived_at: number | null;
      updated_at: number;
      snippet: string | null;
    };

    const useFts = tokens.every((tok) => [...tok].length >= 3);
    let rows: RawWsSearchRow[];
    if (useFts) {
      const ftsQuery = tokens.map((tok) => `"${tok.replaceAll('"', '""')}"`).join(" AND ");
      if (statusFilter) {
        rows = this.coreDb.db
          .prepare(
            `SELECT w.id, w.title, w.status, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                    snippet(workstream_fts, -1, '<mark>', '</mark>', '…', 20) AS snippet
             FROM workstream_fts
             JOIN workstreams w ON w.id = workstream_fts.workstream_id
             WHERE workstream_fts MATCH ? AND w.status = ?
             ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, statusFilter, safeLimit) as RawWsSearchRow[];
      } else {
        rows = this.coreDb.db
          .prepare(
            `SELECT w.id, w.title, w.status, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                    snippet(workstream_fts, -1, '<mark>', '</mark>', '…', 20) AS snippet
             FROM workstream_fts
             JOIN workstreams w ON w.id = workstream_fts.workstream_id
             WHERE workstream_fts MATCH ?
             ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, safeLimit) as RawWsSearchRow[];
      }
    } else {
      const whereParts: string[] = [];
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const likePattern = `%${escapeSqlLike(tok)}%`;
        whereParts.push(
          "(w.title LIKE ? ESCAPE '\\' OR w.brief_md LIKE ? ESCAPE '\\' OR COALESCE(w.closure_summary, '') LIKE ? ESCAPE '\\')",
        );
        args.push(likePattern, likePattern, likePattern);
      }
      if (statusFilter) {
        whereParts.push("w.status = ?");
        args.push(statusFilter);
      }
      args.push(safeLimit);
      rows = this.coreDb.db
        .prepare(
          `SELECT w.id, w.title, w.status, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                  NULL AS snippet
           FROM workstreams w
           WHERE ${whereParts.join(" AND ")}
           ORDER BY w.updated_at DESC
           LIMIT ?`,
        )
        .all(...args) as RawWsSearchRow[];
    }

    const pickFallbackSnippet = (r: RawWsSearchRow): string => {
      const fields = [String(r.brief_md ?? ""), String(r.closure_summary ?? ""), String(r.title ?? "")];
      for (const tok of tokens) {
        const lowerTok = tok.toLowerCase();
        for (const f of fields) {
          if (f && f.toLowerCase().includes(lowerTok)) {
            return this.buildFallbackSnippet(f, tok);
          }
        }
      }
      const primary = String(r.brief_md || r.closure_summary || r.title || "");
      return this.buildFallbackSnippet(primary, tokens[0] ?? trimmed);
    };

    const seen = new Set<string>();
    const out: WorkstreamSearchHit[] = [];
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const cleanSnippet =
        typeof r.snippet === "string" && r.snippet.trim().length > 0
          ? r.snippet.replace(/\s+/g, " ").trim()
          : pickFallbackSnippet(r);
      out.push({
        workstreamId: String(r.id),
        title: String(r.title),
        status: r.status,
        briefMd: String(r.brief_md ?? ""),
        closureSummary: r.closure_summary ?? null,
        archivedAt: r.archived_at !== null && r.archived_at !== undefined ? Number(r.archived_at) : null,
        updatedAt: Number(r.updated_at),
        ...(cleanSnippet ? { snippet: cleanSnippet } : {}),
      });
    }
    return out;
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

    this.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens,
          continuity_brief, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        bot.id,
        params.nodeId ?? bot.defaultNodeId,
        params.parentSessionId ?? null,
        rootSessionId,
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
        params.provider ?? bot.defaultProvider,
        params.model ?? bot.defaultModel,
        params.effort ?? bot.defaultEffort,
        params.contextWindowTokens ?? 200_000,
        params.continuityBrief ?? null,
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
        Date.now(),
        sessionId,
      );
    const updated = this.getSession(sessionId);
    return updated ? this.attachSessionPreviews([updated])[0]! : null;
  }

  public updateSessionTitle(sessionId: string, title: string | null): SessionRecord | null {
    return this.updateSession(sessionId, { title });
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
    const clearArtifacts = this.coreDb.db.prepare("UPDATE artifacts SET session_id = NULL WHERE session_id = ?");
    const clearCron = this.coreDb.db.prepare("UPDATE cron_jobs SET session_id = NULL WHERE session_id = ?");
    const delSession = this.coreDb.db.prepare("DELETE FROM sessions WHERE id = ?");

    for (const id of sessionIds) {
      delEvents.run(id);
      delJobs.run(id);
      delBindings.run(id);
      delOutbox.run(id);
      delFts.run(id);
      delReports.run(id, id);
      delBatches.run(id);
      clearArtifacts.run(id);
      clearCron.run(id);
    }
    for (const id of sessionIds) {
      delSession.run(id);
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
   * Matches both `'open'` and `'flushed'` batches for a delegated child session
   * (preferring `'open'` first, then incomplete `'flushed'`, newest first) so post-error
   * sibling completions under `wait_all_or_error` still record into `completed_sessions`.
   */
  public findBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    const rows = this.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         WHERE status IN ('open', 'flushed')
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    let fallbackFlushed: DelegationBatchRecord | null = null;
    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (!batch.expectedSessions.includes(childSessionId)) continue;
      if (batch.status === "open") return batch;
      if (!batch.completedSessions.includes(childSessionId)) return batch;
      if (!fallbackFlushed) fallbackFlushed = batch;
    }
    return fallbackFlushed;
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

  public assessRollover(sessionId: string): RolloverAssessment {
    const sess = this.getSession(sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    const windowRatio =
      sess.contextWindowTokens > 0 ? sess.lastTurnInputTokens / sess.contextWindowTokens : 0;

    if (windowRatio >= 0.8 || sess.stepCount >= 250) {
      return {
        level: "hard_rollover",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.8
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 80%`
            : `Step count ${sess.stepCount} >= 250`,
      };
    }
    if (windowRatio >= 0.65 || sess.stepCount >= 180) {
      return {
        level: "soft_warn",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.65
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 65%`
            : `Step count ${sess.stepCount} >= 180`,
      };
    }
    return { level: "ok", windowRatio, stepCount: sess.stepCount };
  }

  private rolloverSessionInTx(params: {
    initialSess: SessionRecord;
    reason: string;
    newRoot: boolean;
    now: number;
  }): {
    successor: SessionRecord;
    brief: string;
    event: DurableEventBroadcast;
    newRootSessionId?: string;
  } {
    const { initialSess, reason, newRoot, now } = params;
    const recentEvents = this.listSessionEvents(initialSess.id, { tail: 100 });
    const brief = buildDeterministicContinuityBrief({
      existingBrief: initialSess.continuityBrief,
      events: recentEvents,
      maxChars: 1500,
    });

    const nextSessionId = `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const nextParentSessionId = newRoot ? null : initialSess.id;
    const nextRootSessionId = newRoot ? nextSessionId : initialSess.rootSessionId;
    const nextDelegationDepth = newRoot ? 0 : initialSess.delegationDepth;

    this.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens,
          continuity_brief, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nextSessionId,
        initialSess.botId,
        initialSess.nodeId,
        nextParentSessionId,
        nextRootSessionId,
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
        brief,
        now,
        now,
      );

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

    // Rewrite expected/completed session IDs in any open/flushed delegation batch if this rolled-over session is a batch child
    const activeBatches = this.coreDb.db
      .prepare(
        "SELECT id, expected_sessions, completed_sessions FROM delegation_batches WHERE status IN ('open', 'flushed')",
      )
      .all() as Array<{ id: string; expected_sessions: string; completed_sessions: string }>;
    if (activeBatches.length > 0) {
      const updateBatchSessions = this.coreDb.db.prepare(
        "UPDATE delegation_batches SET expected_sessions = ?, completed_sessions = ?, updated_at = ? WHERE id = ?",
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
        const hasInExpected = expected.includes(initialSess.id);
        const hasInCompleted = completed.includes(initialSess.id);
        if (hasInExpected || hasInCompleted) {
          const nextExpected = hasInExpected
            ? [...new Set(expected.map((sid) => (sid === initialSess.id ? nextSessionId : sid)))]
            : expected;
          const nextCompleted = hasInCompleted
            ? [...new Set(completed.map((sid) => (sid === initialSess.id ? nextSessionId : sid)))]
            : completed;
          updateBatchSessions.run(
            JSON.stringify(nextExpected),
            JSON.stringify(nextCompleted),
            now,
            b.id,
          );
        }
      }
    }

    // Close old session & record rollover audit event
    this.coreDb.db
      .prepare("UPDATE sessions SET status = 'closed', continuity_brief = ?, updated_at = ? WHERE id = ?")
      .run(brief, now, initialSess.id);

    const event = this.appendEventInTx(
      initialSess.id,
      initialSess.turnCount,
      initialSess.generation,
      "session_rolled_over",
      {
        successorSessionId: nextSessionId,
        ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
        reason,
        continuityBrief: brief,
      },
      now,
    );

    return {
      successor: this.getSession(nextSessionId)!,
      brief,
      event,
      ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
    };
  }

  // ---------- Idempotent Turn Submission (EventSink) ----------

  public submitTurn(params: {
    callerId: string;
    requestId: string;
    sessionId: string;
    userPrompt: string;
    cwd?: string;
    systemPrompt?: string;
    systemContextUpdate?: string;
    allowNewRootOnBudgetExceeded?: boolean;
    parentJobId?: string;
    artifacts?: unknown[];
    permissionLevel?: PermissionLevel;
    acpPermissionPolicy?: AcpPermissionPolicy;
    mcpServers?: McpServerConfig[];
    useSandbox?: boolean;
    eventKind?: "user_msg" | "child_report";
    eventMeta?: Record<string, unknown>;
  }): {
    deduplicated: boolean;
    sessionId: string;
    rolledOverFrom?: string;
    newRootSessionId?: string;
    handoffInjected?: boolean;
    runId: string;
    jobId: string;
    turnIndex: number;
    generation: number;
  } {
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
      let newRootSessionId: string | undefined;
      let handoffInjected = false;
      let dispatchedUserPrompt = params.userPrompt;

      // 2. Budget-triggered fresh-root rollover (when explicitly allowed) OR normal Auto-Rollover
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
        const rolled = this.rolloverSessionInTx({
          initialSess,
          reason: "budget_new_root",
          newRoot: true,
          now,
        });
        published.push(rolled.event);
        activeSess = rolled.successor;
        rolledOverFrom = initialSess.id;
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
          const rolled = this.rolloverSessionInTx({
            initialSess,
            reason: rollover.reason ?? "hard_rollover",
            newRoot: false,
            now,
          });
          published.push(rolled.event);
          activeSess = rolled.successor;
          rolledOverFrom = initialSess.id;
          dispatchedUserPrompt = buildCoreHandoffPrompt({
            continuityBrief: rolled.brief,
            recentTurns: [],
            nextUserPrompt: params.userPrompt,
          });
          handoffInjected = true;
        }
      }

      // 3. Cross-Provider / Non-Native-Rollback Handoff: when turnCount > 0 && !nativeSessionRef
      if (!rolledOverFrom && activeSess.turnCount > 0 && !activeSess.nativeSessionRef) {
        const recentEvents = this.listSessionEvents(activeSess.id, { tail: 100 });
        const recentTurns: HandoffTurnSummary[] = [];
        for (const ev of recentEvents) {
          const p = (ev.payload && typeof ev.payload === "object"
            ? ev.payload
            : {}) as Record<string, unknown>;
          if ((ev.kind === "user_msg" || ev.kind === "child_report") && typeof p.text === "string") {
            recentTurns.push({ turnIndex: ev.turnIndex, role: "user", text: p.text });
          } else if (ev.kind === "assistant_final" && typeof p.finalText === "string") {
            recentTurns.push({ turnIndex: ev.turnIndex, role: "assistant", text: p.finalText });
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

      // Insert job projection (bound to its own turn permission_level so queued turns cannot escalate in-flight turns)
      this.coreDb.db
        .prepare(
          `INSERT INTO jobs (id, run_id, session_id, parent_job_id, node_id, generation, permission_level, state, last_activity_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          jobId,
          runId,
          activeSess.id,
          params.parentJobId ?? null,
          activeSess.nodeId,
          activeSess.generation,
          effectivePermission,
          now,
          now,
        );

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

    // Hot path: ephemeral deltas NEVER write to SQLite!
    if (CoreEventBus.isEphemeralDelta(params.event)) {
      this.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);
      this.eventBus.emitDelta({
        sessionId: params.sessionId,
        runId: params.runId,
        generation: params.generation,
        delta: params.event,
        timestamp: now,
      });
      return { accepted: true };
    }

    const published: DurableEventBroadcast[] = [];
    this.coreDb.transaction(() => {
      // Re-verify generation inside write lock
      const locked = this.getSession(params.sessionId);
      if (!locked || params.generation < locked.generation) return;

      this.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);

      const ev = params.event;
      switch (ev.type) {
        case "tool_start":
          this.coreDb.db
            .prepare("UPDATE sessions SET step_count = step_count + 1, updated_at = ? WHERE id = ?")
            .run(now, locked.id);
          published.push(
            this.appendEventInTx(locked.id, locked.turnCount, params.generation, "tool_call", ev, now),
          );
          break;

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
          this.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 last_turn_input_tokens = ?,
                 total_input_tokens = total_input_tokens + ?,
                 total_cached_tokens = total_cached_tokens + ?,
                 total_output_tokens = total_output_tokens + ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              effectiveInputTokens,
              effectiveInputTokens,
              ev.cachedTokens,
              ev.outputTokens,
              now,
              locked.id,
            );
          published.push(
            this.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "usage",
              { ...ev, inputTokens: effectiveInputTokens },
              now,
            ),
          );
          break;
        }

        case "done": {
          const checkpointWorktreePath = params.worktreePath ?? locked.worktreePath ?? undefined;
          const needsCheckpoint = Boolean(checkpointWorktreePath);
          const nextStatus: SessionStatus = needsCheckpoint ? "checkpointing" : "idle";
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

          this.coreDb.db
            .prepare(
              `UPDATE jobs SET state = ?, finished_at = CASE WHEN ? = 'succeeded' THEN ? ELSE finished_at END
               WHERE run_id = ?`,
            )
            .run(nextJobState, nextJobState, now, params.runId);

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
            .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ? AND status = 'checkpointing'")
            .run(now, locked.id);
          this.coreDb.db
            .prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE run_id = ? AND state = 'checkpointing'")
            .run(now, params.runId);
          published.push(
            this.appendEventInTx(locked.id, ev.turnIndex, params.generation, "checkpoint", ev, now),
          );
          break;

        case "error":
          this.coreDb.db
            .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?")
            .run(now, locked.id);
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
          params.contextWindowTokens ?? null,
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
   * Prepare session state for "Edit from here" rollback to turn N (including 0 for HEAD baseline).
   * Marks post-rollback events as superseded, removes their FTS5 entries, records a durable `rollback`
   * event, and increments generation so subsequent turns never collide with rolled-back turn indices.
   */
  public prepareRollback(params: {
    sessionId: string;
    targetTurn: number;
    supportsNativeRollback: boolean;
    refName?: string;
    restoredFiles?: number;
    removedExtraFiles?: string[];
  }): SessionRecord {
    const sess = this.getSession(params.sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    if (sess.status === "checkpointing") {
      throw new GuardrailError("CHECKPOINT_IN_PROGRESS", "Wait for active checkpoint barrier before rollback");
    }
    if (!Number.isInteger(params.targetTurn) || params.targetTurn < 0) {
      throw new GuardrailError(
        "INVALID_ROLLBACK_TARGET",
        `targetTurn must be an integer >= 0 (got ${String(params.targetTurn)})`,
      );
    }
    const nextGen = sess.generation + 1;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;

    this.coreDb.transaction(() => {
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

      // Cancel any in-flight jobs and retire stale queued turn effects
      this.coreDb.db
        .prepare(
          `UPDATE jobs SET state = 'cancelled', error_text = 'rollback', finished_at = ?
           WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval')`,
        )
        .run(now, sess.id);

      this.coreDb.db
        .prepare(
          `UPDATE outbox_effects SET status = 'retired', last_error = 'rollback', updated_at = ?
           WHERE session_id = ? AND effect_type = 'node.run_turn' AND status IN ('pending', 'inflight')`,
        )
        .run(now, sess.id);

      this.coreDb.db
        .prepare(
          `UPDATE sessions SET
             turn_count = ?,
             generation = ?,
             status = 'idle',
             native_session_ref = CASE WHEN ? THEN native_session_ref ELSE NULL END,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(params.targetTurn, nextGen, params.supportsNativeRollback ? 1 : 0, now, sess.id);

      published = this.appendEventInTx(
        sess.id,
        params.targetTurn,
        nextGen,
        "rollback",
        {
          targetTurnIndex: params.targetTurn,
          previousTurnCount: sess.turnCount,
          refName: params.refName ?? (params.targetTurn === 0 ? "HEAD" : undefined),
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

    return this.getSession(sess.id)!;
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
  ): DurableEventBroadcast[] {
    const opts: ListSessionEventsOptions =
      typeof limitOrOpts === "number" ? { limit: limitOrOpts } : limitOrOpts;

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
    if (opts.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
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

  private buildFallbackSnippet(content: string, needle: string, radius = 60): string {
    const compact = content.replace(/\s+/g, " ").trim();
    const idx = compact.toLowerCase().indexOf(needle.toLowerCase());
    if (idx < 0) {
      return compact.length <= radius * 2 ? compact : `${compact.slice(0, radius * 2 - 1)}…`;
    }
    const start = Math.max(0, idx - radius);
    const end = Math.min(compact.length, idx + needle.length + radius);
    const prefix = start > 0 ? "…" : "";
    const suffix = end < compact.length ? "…" : "";
    const before = compact.slice(start, idx);
    const matched = compact.slice(idx, idx + needle.length);
    const after = compact.slice(idx + needle.length, end);
    return `${prefix}${before}<mark>${matched}</mark>${after}${suffix}`;
  }

  /**
   * Bilingual Chinese + code search using SQLite FTS5 `snippet()` (trigram >=3 chars) with
   * automatic LIKE fallback (1-2 chars), deduplicating by sessionId (keeping best match per session).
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
    const trimmed = query.trim();
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const fetchLimit = Math.max(safeLimit * 6, 100);

    type RawSearchRow = {
      session_id: string;
      bot_id: string;
      turn_index: number;
      role: string;
      content: string;
      snippet: string | null;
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

    const rows: RawSearchRow[] =
      trimmed.length >= 3
        ? (this.coreDb.db
            .prepare(
              `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                      session_fts.role, session_fts.content,
                      snippet(session_fts, 4, '<mark>', '</mark>', '…', 20) AS snippet,
                      s.title AS session_title
               FROM session_fts
               JOIN sessions s ON s.id = session_fts.session_id
               WHERE session_fts MATCH ?${extraWhereSql}
               ORDER BY bm25(session_fts) ASC
               LIMIT ?`,
            )
            .all(`"${trimmed.replaceAll('"', '""')}"`, ...extraParams, fetchLimit) as RawSearchRow[])
        : (this.coreDb.db
            .prepare(
              `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                      session_fts.role, session_fts.content,
                      NULL AS snippet,
                      s.title AS session_title
               FROM session_fts
               JOIN sessions s ON s.id = session_fts.session_id
               WHERE session_fts.content LIKE ? ESCAPE '\\'${extraWhereSql}
               ORDER BY s.updated_at DESC
               LIMIT ?`,
            )
            .all(`%${escapeSqlLike(trimmed)}%`, ...extraParams, fetchLimit) as RawSearchRow[]);

    const deduped: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();
    for (const r of rows) {
      if (seenSessions.has(r.session_id)) continue;
      seenSessions.add(r.session_id);
      const rawSnippet =
        typeof r.snippet === "string" && r.snippet.trim().length > 0
          ? r.snippet.replace(/\s+/g, " ").trim()
          : this.buildFallbackSnippet(r.content, trimmed);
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
    return this.searchHistory(query, limit, opts);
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

  // ---------- Hub Cron Jobs ----------

  private mapCronJobRow(r: Record<string, unknown>): CronJob {
    return {
      id: String(r.id),
      name: String(r.name),
      cronExpr: String(r.cron_expression),
      timezone: (r.timezone as string | null) ?? undefined,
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

  public createCronJob(params: {
    id?: string;
    name: string;
    cronExpr: string;
    timezone?: string;
    kind: CronJob["kind"];
    botId?: string;
    sessionId?: string;
    cwd?: string;
    prompt?: string;
    enabled?: boolean;
  }): CronJob {
    try {
      validateCronExpression(params.cronExpr);
    } catch (err) {
      throw new GuardrailError(
        "INVALID_CRON_EXPRESSION",
        err instanceof Error ? err.message : String(err),
      );
    }
    let normalizedTimezone: string | undefined;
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

    const id = params.id ?? `cron_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const now = Date.now();
    const enabled = params.enabled ?? true;
    this.coreDb.db
      .prepare(
        `INSERT INTO cron_jobs (id, name, cron_expression, timezone, kind, bot_id, session_id, cwd, prompt, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.name,
        params.cronExpr.trim(),
        normalizedTimezone ?? null,
        params.kind,
        params.botId ?? null,
        params.sessionId ?? null,
        params.cwd ?? null,
        params.prompt ?? null,
        enabled ? 1 : 0,
        now,
      );
    return {
      id,
      name: params.name,
      cronExpr: params.cronExpr.trim(),
      timezone: normalizedTimezone,
      kind: params.kind,
      botId: params.botId,
      sessionId: params.sessionId,
      cwd: params.cwd,
      prompt: params.prompt,
      enabled,
      lastRunAt: null,
      createdAt: now,
    };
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
      prompt?: string | null;
      cwd?: string | null;
      botId?: string | null;
      sessionId?: string | null;
    },
  ): CronJob | null {
    const existing = this.getCronJob(id);
    if (!existing) return null;

    let nextCronExpr = existing.cronExpr;
    if (patch.cronExpr !== undefined) {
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
        nextBotId,
        nextSessionId,
        nextCwd,
        nextPrompt,
        nextEnabled ? 1 : 0,
        id,
      );

    return this.getCronJob(id);
  }

  public listCronJobs(): CronJob[] {
    const rows = this.coreDb.db
      .prepare("SELECT * FROM cron_jobs ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCronJobRow(r));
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

  /**
   * Native Observatory overview reading directly from Hub SQLite event/session/job/node tables
   * (zero external log scrapers or crawlers).
   */
  public getObservatoryOverview(): ObservatoryOverview {
    const tokRow = this.coreDb.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN total_cached_tokens > total_input_tokens THEN total_input_tokens + total_cached_tokens ELSE total_input_tokens END), 0) AS inp,
           COALESCE(SUM(total_cached_tokens), 0) AS cached,
           COALESCE(SUM(total_output_tokens), 0) AS outp,
           COUNT(*) AS total_sessions
         FROM sessions`,
      )
      .get() as { inp: number; cached: number; outp: number; total_sessions: number };

    const totalInput = Number(tokRow.inp ?? 0);
    const totalCached = Number(tokRow.cached ?? 0);
    const totalOutput = Number(tokRow.outp ?? 0);

    const sessStatusRows = this.coreDb.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM sessions GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const sessionsByStatus: Record<string, number> = {};
    for (const r of sessStatusRows) {
      sessionsByStatus[String(r.status)] = Number(r.cnt);
    }

    const jobStateRows = this.coreDb.db
      .prepare("SELECT state, COUNT(*) AS cnt FROM jobs GROUP BY state")
      .all() as Array<{ state: string; cnt: number }>;
    const jobsByState: Record<string, number> = {};
    let totalJobs = 0;
    for (const r of jobStateRows) {
      const c = Number(r.cnt);
      jobsByState[String(r.state)] = c;
      totalJobs += c;
    }

    const draftRows = this.coreDb.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM skill_drafts GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const draftCounts = { proposed: 0, applied: 0, rejected: 0 };
    for (const r of draftRows) {
      if (r.status === "proposed") draftCounts.proposed = Number(r.cnt);
      else if (r.status === "applied") draftCounts.applied = Number(r.cnt);
      else if (r.status === "rejected") draftCounts.rejected = Number(r.cnt);
    }

    // Build tool call duration breakdown by pairing tool_call names with tool_result durations
    const callNames = new Map<string, string>();
    const toolCallRows = this.coreDb.db
      .prepare("SELECT payload_json FROM session_events WHERE kind = 'tool_call' ORDER BY seq DESC LIMIT 1000")
      .all() as Array<{ payload_json: string }>;
    for (const r of toolCallRows) {
      try {
        const p = JSON.parse(r.payload_json) as { callId?: string; name?: string };
        if (p.callId && p.name) callNames.set(p.callId, p.name);
      } catch {
        // ignore malformed row
      }
    }

    const toolBuckets = new Map<string, { calls: number; errors: number; totalMs: number; maxMs: number }>();
    const toolResRows = this.coreDb.db
      .prepare(
        "SELECT payload_json, duration_ms FROM session_events WHERE kind = 'tool_result' ORDER BY seq DESC LIMIT 1000",
      )
      .all() as Array<{ payload_json: string; duration_ms: number | null }>;
    for (const r of toolResRows) {
      try {
        const p = JSON.parse(r.payload_json) as { callId?: string; isError?: boolean; durationMs?: number };
        const rawName = (p.callId ? callNames.get(p.callId) : undefined) ?? "tool";
        const name = normalizeObservatoryToolName(rawName);
        const dur = Number(r.duration_ms ?? p.durationMs ?? 0);
        const cur = toolBuckets.get(name) ?? { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
        cur.calls += 1;
        if (p.isError) cur.errors += 1;
        cur.totalMs += dur;
        if (dur > cur.maxMs) cur.maxMs = dur;
        toolBuckets.set(name, cur);
      } catch {
        // ignore
      }
    }

    const toolStats: ObservatoryToolStat[] = [...toolBuckets.entries()]
      .map(([toolName, b]) => ({
        toolName,
        calls: b.calls,
        errors: b.errors,
        avgDurationMs: b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0,
        maxDurationMs: b.maxMs,
      }))
      .sort((a, b) => b.calls - a.calls);

    const nodes = this.listNodes().map((n) => ({
      id: n.id,
      name: n.name,
      platform: n.platform,
      arch: n.arch,
      status: n.status,
      lastHeartbeat: n.lastHeartbeat,
      capabilities: n.capabilities,
    }));

    return {
      generatedAt: Date.now(),
      tokens: {
        totalInput,
        totalCached,
        totalOutput,
        cacheHitRatio: totalInput > 0 ? Math.min(1, totalCached / totalInput) : 0,
      },
      sessions: {
        total: Number(tokRow.total_sessions ?? 0),
        byStatus: sessionsByStatus,
      },
      jobs: {
        total: totalJobs,
        byState: jobsByState,
      },
      drafts: draftCounts,
      toolStats,
      nodes,
    };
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
      if (!row || row.status === "done" || row.status === "dead") return;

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
                .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?")
                .run(now, sess.id);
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
            this.coreDb.db
              .prepare(
                "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
              )
              .run(now, row.run_id);
          }
          const unlockInfo = this.coreDb.db
            .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ? AND status = 'checkpointing'")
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
                  state: "idle",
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

    return {
      deadLettered,
      ...(unlockedCheckpointSessionId ? { unlockedCheckpointSessionId } : {}),
    };
  }

  /**
   * Revives recently dead-lettered control-lane effects (`policy.approval_resolve`, `node.cancel`)
   * targeting `targetNodeId` back to `status = 'pending'` for immediate delivery on `node.register` reconnect.
   * Effects older than `withinMs` (by creation or last update) are never revived to prevent flapping loops.
   */
  public reviveRecentDeadControlEffects(
    targetNodeId: string,
    withinMs = 300_000,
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
              this.coreDb.db
                .prepare(
                  "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
                )
                .run(now, row.run_id);
            }
            const unlockInfo = this.coreDb.db
              .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ? AND status = 'checkpointing'")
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
                    state: "idle",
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

  // ---------- Internal helpers ----------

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
         WHERE e.kind = 'approval_req' AND s.status != 'closed'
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

  public listRecentFailedJobs(limit = 20): FailedJobSummary[] {
    const rows = this.coreDb.db
      .prepare(
        `SELECT j.id AS job_id, j.run_id, j.session_id, j.node_id, j.error_text, j.finished_at, j.created_at, s.bot_id, s.title
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         WHERE j.state IN ('failed', 'stalled', 'interrupted_unknown')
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
      sessionTitle: (r.title as string | null) ?? null,
      errorText: (r.error_text as string | null) ?? null,
      finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
      createdAt: Number(r.created_at),
    }));
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      nodeId: String(row.node_id),
      parentSessionId: (row.parent_session_id as string | null) ?? null,
      rootSessionId: String(row.root_session_id),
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
      nativeSessionRef: (row.native_session_ref as string | null) ?? null,
      generation: Number(row.generation),
      status: row.status as SessionStatus,
      turnCount: Number(row.turn_count),
      stepCount: Number(row.step_count),
      totalInputTokens: Number(row.total_input_tokens),
      totalCachedTokens: Number(row.total_cached_tokens),
      totalOutputTokens: Number(row.total_output_tokens),
      continuityBrief: (row.continuity_brief as string | null) ?? null,
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
      firstUserPreview: null,
      lastMessagePreview: null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
