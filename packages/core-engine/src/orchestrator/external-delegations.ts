import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  EXTERNAL_DELEGATION_TITLE_MAX_CHARS,
  ExternalDelegationCreateInputSchema,
  ExternalDelegationStatusSchema,
  ExternalDelegationUpdateInputSchema,
  ExternalDelegationWakePolicySchema,
  isExternalDelegationTerminalStatus,
  isSafeFederationHttpUrl,
  type ExternalDelegationCreateInput,
  type ExternalDelegationRecord,
  type ExternalDelegationStatus,
  type ExternalDelegationUpdateInput,
  type ExternalDelegationWakePolicy,
  type WorkstreamRecord,
} from "@nous/protocol";
import { redactContinuitySecrets } from "../continuity.js";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export interface ExternalDelegationServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
  getWorkstream(workstreamId: string): WorkstreamRecord | null;
}

export interface CreateExternalDelegationParams extends ExternalDelegationCreateInput {
  parentSessionId: string;
  now?: number;
}

export interface CreateExternalDelegationResult {
  record: ExternalDelegationRecord;
  /** Cryptographically random per-delegation callback token (returned ONCE, never persisted in plaintext). */
  callbackToken: string;
}

export interface UpdateExternalDelegationParams extends ExternalDelegationUpdateInput {
  /** Whether terminal status transitions should evaluate & atomically claim parent wakeup dispatch. Defaults to true. */
  evaluateWakeup?: boolean;
  now?: number;
}

export interface UpdateExternalDelegationResult {
  record: ExternalDelegationRecord;
  shouldWakeParent: boolean;
  wakeRecords: ExternalDelegationRecord[];
  claimedWakeIds: string[];
}

export interface ListExternalDelegationsFilter {
  parentSessionId?: string;
  rootSessionId?: string;
  workstreamId?: string;
  batchKey?: string;
  status?: ExternalDelegationStatus | "active";
  limit?: number;
  order?: "asc" | "desc";
}

export interface ExternalDelegationsSummaryCounts {
  activeCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  totalCount: number;
}

/**
 * Durable Outbox payload for `effect_type = 'federation.cancel_remote'`.
 * Contains zero credentials; Hub's FederationService resolves peer tokens strictly in memory.
 */
export interface FederationCancelRemoteOutboxPayload {
  externalDelegationId: string;
  parentSessionId: string;
  remoteSessionId: string;
  remoteHubUrl: string | null;
  targetHubLabel: string;
  targetProfile: string | null;
  reason: string;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function generateExternalCallbackToken(): string {
  return `extcb_${randomBytes(32).toString("hex")}`;
}

export function hashExternalCallbackToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyExternalCallbackTokenHash(
  providedToken: string,
  storedHashHex: string,
): boolean {
  if (!providedToken || !storedHashHex || !SHA256_HEX_RE.test(storedHashHex)) {
    return false;
  }
  const providedDigest = createHash("sha256").update(providedToken, "utf8").digest();
  const storedDigest = Buffer.from(storedHashHex, "hex");
  if (providedDigest.length !== storedDigest.length) {
    return false;
  }
  return timingSafeEqual(providedDigest, storedDigest);
}

export class ExternalDelegationService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: ExternalDelegationServiceDeps,
  ) {}

  private sanitizeText(raw: string, maxChars: number): string {
    let text = raw.replace(/\r\n/g, "\n").trim();
    if (this.ctx.options.redactSecrets) {
      text = this.ctx.options.redactSecrets(text);
    }
    text = redactContinuitySecrets(text).trim();
    if (text.length > maxChars) {
      text = text.slice(0, maxChars).trimEnd();
    }
    return text;
  }

  private sanitizeOptionalLabel(raw: string | null | undefined, maxChars: number): string | null {
    if (raw === null || raw === undefined) return null;
    const cleaned = this.sanitizeText(raw, maxChars);
    return cleaned.length > 0 ? cleaned : null;
  }

  private sanitizeOptionalUrl(raw: string | null | undefined): string | null {
    if (raw === null || raw === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!isSafeFederationHttpUrl(trimmed)) {
      throw new GuardrailError(
        "INVALID_FEDERATION_URL",
        "Federation URL must use http:// or https:// without embedded credentials",
      );
    }
    return trimmed;
  }

  private mapRow(row: Record<string, unknown>): ExternalDelegationRecord {
    const rawStatus = String(row.status ?? "running");
    const statusParsed = ExternalDelegationStatusSchema.safeParse(rawStatus);
    const status: ExternalDelegationStatus = statusParsed.success ? statusParsed.data : "running";

    const rawWakePolicy = String(row.wake_policy ?? "immediate");
    const policyParsed = ExternalDelegationWakePolicySchema.safeParse(rawWakePolicy);
    const wakePolicy: ExternalDelegationWakePolicy = policyParsed.success
      ? policyParsed.data
      : "immediate";

    const remoteHubUrl =
      typeof row.remote_hub_url === "string" && isSafeFederationHttpUrl(row.remote_hub_url)
        ? row.remote_hub_url
        : null;
    const prUrl =
      typeof row.pr_url === "string" && isSafeFederationHttpUrl(row.pr_url) ? row.pr_url : null;

    return {
      id: String(row.id),
      parentSessionId: String(row.parent_session_id),
      rootSessionId: String(row.root_session_id),
      workstreamId:
        typeof row.workstream_id === "string" && row.workstream_id.trim().length > 0
          ? row.workstream_id.trim()
          : null,
      batchKey:
        typeof row.batch_key === "string" && row.batch_key.trim().length > 0
          ? row.batch_key.trim()
          : null,
      wakePolicy,
      targetHubLabel: String(row.target_hub_label),
      targetProfile:
        typeof row.target_profile === "string" && row.target_profile.trim().length > 0
          ? row.target_profile.trim()
          : null,
      targetBotName: String(row.target_bot_name),
      remoteSessionId: String(row.remote_session_id),
      remoteHubUrl,
      title: String(row.title),
      branchName:
        typeof row.branch_name === "string" && row.branch_name.trim().length > 0
          ? row.branch_name.trim()
          : null,
      status,
      stepCount: Math.max(0, Math.trunc(Number(row.step_count ?? 0))),
      summary: typeof row.summary === "string" ? row.summary : null,
      prUrl,
      wakeParentOnComplete: Boolean(row.wake_parent_on_complete),
      wakeDispatchedAt:
        row.wake_dispatched_at !== null && row.wake_dispatched_at !== undefined
          ? Number(row.wake_dispatched_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt:
        row.completed_at !== null && row.completed_at !== undefined
          ? Number(row.completed_at)
          : null,
    };
  }

  public createExternalDelegation(
    params: CreateExternalDelegationParams,
  ): CreateExternalDelegationResult {
    const parentSess = this.deps.getSession(params.parentSessionId);
    if (!parentSess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.parentSessionId}`);
    }

    const parsed = ExternalDelegationCreateInputSchema.parse(params);

    const effectiveWorkstreamId =
      parsed.workstreamId !== undefined
        ? (parsed.workstreamId?.trim() || null)
        : (parentSess.workstreamId ?? null);
    if (effectiveWorkstreamId) {
      const ws = this.deps.getWorkstream(effectiveWorkstreamId);
      if (!ws) {
        throw new GuardrailError(
          "WORKSTREAM_NOT_FOUND",
          `Unknown workstream: ${effectiveWorkstreamId}`,
        );
      }
    }

    const id = `extdel_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = params.now ?? Date.now();
    const callbackToken = generateExternalCallbackToken();
    const callbackTokenHash = hashExternalCallbackToken(callbackToken);

    const safeTitle =
      this.sanitizeText(parsed.title, EXTERNAL_DELEGATION_TITLE_MAX_CHARS) || "External task";
    const safeSummary =
      parsed.summary !== undefined && parsed.summary !== null
        ? this.sanitizeText(parsed.summary, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS)
        : null;
    const safeHubLabel = this.sanitizeText(parsed.targetHubLabel, 120) || "External Hub";
    const safeProfile = this.sanitizeOptionalLabel(parsed.targetProfile, 120);
    const safeBotName = this.sanitizeText(parsed.targetBotName, 120) || "remote-bot";
    const safeBranch = this.sanitizeOptionalLabel(parsed.branchName, 200);
    const safeBatchKey = this.sanitizeOptionalLabel(parsed.batchKey, 128);
    const safeRemoteHubUrl = this.sanitizeOptionalUrl(parsed.remoteHubUrl);
    const safePrUrl = this.sanitizeOptionalUrl(parsed.prUrl);
    const completedAt = isExternalDelegationTerminalStatus(parsed.status) ? now : null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO external_delegations (
           id, parent_session_id, root_session_id, workstream_id, batch_key, wake_policy,
           target_hub_label, target_profile, target_bot_name, remote_session_id, remote_hub_url,
           title, branch_name, status, step_count, summary, pr_url,
           callback_token_hash, wake_parent_on_complete, wake_dispatched_at,
           created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        parentSess.id,
        parentSess.rootSessionId,
        effectiveWorkstreamId,
        safeBatchKey,
        parsed.wakePolicy,
        safeHubLabel,
        safeProfile,
        safeBotName,
        parsed.remoteSessionId.trim(),
        safeRemoteHubUrl,
        safeTitle,
        safeBranch,
        parsed.status,
        parsed.stepCount,
        safeSummary,
        safePrUrl,
        callbackTokenHash,
        parsed.wakeParentOnComplete ? 1 : 0,
        now,
        now,
        completedAt,
      );

    return {
      record: this.getExternalDelegation(id)!,
      callbackToken,
    };
  }

  public getExternalDelegation(id: string): ExternalDelegationRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM external_delegations WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRow(row);
  }

  /**
   * Verifies a per-delegation callback token using SHA-256 + `timingSafeEqual`.
   * Returns the record on valid token, or `null` if missing or invalid.
   */
  public verifyCallbackToken(id: string, providedToken: string): ExternalDelegationRecord | null {
    if (!id || !providedToken) return null;
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM external_delegations WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const storedHash = typeof row.callback_token_hash === "string" ? row.callback_token_hash : "";
    if (!verifyExternalCallbackTokenHash(providedToken, storedHash)) {
      return null;
    }
    return this.mapRow(row);
  }

  public listExternalDelegations(
    filter: ListExternalDelegationsFilter = {},
  ): ExternalDelegationRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.parentSessionId) {
      clauses.push("parent_session_id = ?");
      args.push(filter.parentSessionId);
    }
    if (filter.rootSessionId) {
      clauses.push("root_session_id = ?");
      args.push(filter.rootSessionId);
    }
    if (filter.workstreamId) {
      clauses.push("workstream_id = ?");
      args.push(filter.workstreamId);
    }
    if (filter.batchKey) {
      clauses.push("batch_key = ?");
      args.push(filter.batchKey);
    }
    if (filter.status === "active") {
      clauses.push("status IN ('pending', 'running')");
    } else if (filter.status) {
      clauses.push("status = ?");
      args.push(filter.status);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const orderSql =
      filter.order === "desc"
        ? "ORDER BY updated_at DESC, created_at DESC, rowid DESC"
        : "ORDER BY created_at ASC, rowid ASC";
    let limitSql = "";
    if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0) {
      limitSql = " LIMIT ?";
      args.push(Math.min(500, Math.trunc(filter.limit)));
    }
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM external_delegations ${whereSql} ${orderSql}${limitSql}`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Lists active (`pending` / `running`) external delegations that have received no update
   * for at least `staleThresholdMs` (used by Hub's periodic federation liveness reconciler).
   */
  public listStaleRunningExternalDelegations(
    staleThresholdMs: number,
    now = Date.now(),
  ): ExternalDelegationRecord[] {
    const cutoff = now - Math.max(0, Math.trunc(staleThresholdMs));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM external_delegations
         WHERE status IN ('pending', 'running')
           AND updated_at <= ?
         ORDER BY updated_at ASC, rowid ASC`,
      )
      .all(cutoff) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public summarizeExternalDelegations(): ExternalDelegationsSummaryCounts {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM external_delegations GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    let activeCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let totalCount = 0;
    for (const row of rows) {
      const count = Math.max(0, Math.trunc(Number(row.cnt ?? 0)));
      totalCount += count;
      if (row.status === "pending" || row.status === "running") {
        activeCount += count;
      } else if (row.status === "completed") {
        completedCount += count;
      } else if (row.status === "failed") {
        failedCount += count;
      } else if (row.status === "cancelled") {
        cancelledCount += count;
      }
    }
    return {
      activeCount,
      completedCount,
      failedCount,
      cancelledCount,
      totalCount,
    };
  }

  public listExternalDelegationsForSession(
    sessionId: string,
    opts?: { scope?: "session" | "root" },
  ): ExternalDelegationRecord[] {
    const sess = this.deps.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    if (opts?.scope === "root") {
      return this.listExternalDelegations({ rootSessionId: sess.rootSessionId });
    }
    const laneId = sess.logicalLaneId || sess.id;
    const laneRows = this.ctx.coreDb.db
      .prepare("SELECT id FROM sessions WHERE logical_lane_id = ? OR id = ?")
      .all(laneId, sess.id) as Array<{ id: string }>;
    const laneSessionIds = [...new Set([sess.id, ...laneRows.map((r) => String(r.id))])];
    const placeholders = laneSessionIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM external_delegations
         WHERE parent_session_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...laneSessionIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public listForTrace(opts: {
    rootSessionIds: string[];
    sessionIds?: string[];
    workstreamId?: string;
  }): ExternalDelegationRecord[] {
    const clauses: string[] = [];
    const args: string[] = [];

    const roots = [...new Set(opts.rootSessionIds.map((s) => s.trim()).filter(Boolean))];
    if (roots.length > 0) {
      clauses.push(`root_session_id IN (${roots.map(() => "?").join(", ")})`);
      args.push(...roots);
    }
    const sessions = [...new Set((opts.sessionIds ?? []).map((s) => s.trim()).filter(Boolean))];
    if (sessions.length > 0) {
      clauses.push(`parent_session_id IN (${sessions.map(() => "?").join(", ")})`);
      args.push(...sessions);
    }
    if (opts.workstreamId && opts.workstreamId.trim().length > 0) {
      clauses.push("workstream_id = ?");
      args.push(opts.workstreamId.trim());
    }
    if (clauses.length === 0) return [];

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM external_delegations
         WHERE ${clauses.join(" OR ")}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Atomically updates an external delegation record (with secret redaction & length clamping)
   * and evaluates idempotent parent wakeup semantics (`immediate` vs `wait_all` batch barrier).
   */
  public updateExternalDelegation(
    id: string,
    params: UpdateExternalDelegationParams,
  ): UpdateExternalDelegationResult | null {
    const parsed = ExternalDelegationUpdateInputSchema.parse(params);
    const evaluateWakeup = params.evaluateWakeup !== false;
    const now = params.now ?? Date.now();

    return this.ctx.coreDb.transaction(() => {
      const existing = this.getExternalDelegation(id);
      if (!existing) return null;

      const nextTitle =
        parsed.title !== undefined
          ? this.sanitizeText(parsed.title, EXTERNAL_DELEGATION_TITLE_MAX_CHARS) || existing.title
          : existing.title;
      const nextStatus: ExternalDelegationStatus = parsed.status ?? existing.status;
      const nextStepCount =
        parsed.stepCount !== undefined
          ? Math.max(0, Math.trunc(parsed.stepCount))
          : existing.stepCount;
      const nextSummary =
        parsed.summary !== undefined
          ? parsed.summary === null
            ? null
            : this.sanitizeText(parsed.summary, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS)
          : (existing.summary ?? null);
      const nextBranch =
        parsed.branchName !== undefined
          ? this.sanitizeOptionalLabel(parsed.branchName, 200)
          : (existing.branchName ?? null);
      const nextPrUrl =
        parsed.prUrl !== undefined
          ? this.sanitizeOptionalUrl(parsed.prUrl)
          : (existing.prUrl ?? null);
      const nextRemoteHubUrl =
        parsed.remoteHubUrl !== undefined
          ? this.sanitizeOptionalUrl(parsed.remoteHubUrl)
          : (existing.remoteHubUrl ?? null);
      const nextWakeParent =
        parsed.wakeParentOnComplete !== undefined
          ? parsed.wakeParentOnComplete
          : existing.wakeParentOnComplete;

      const nextCompletedAt = isExternalDelegationTerminalStatus(nextStatus)
        ? (existing.completedAt ?? now)
        : null;

      this.ctx.coreDb.db
        .prepare(
          `UPDATE external_delegations
           SET title = ?,
               status = ?,
               step_count = ?,
               summary = ?,
               branch_name = ?,
               pr_url = ?,
               remote_hub_url = ?,
               wake_parent_on_complete = ?,
               updated_at = ?,
               completed_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          nextStepCount,
          nextSummary,
          nextBranch,
          nextPrUrl,
          nextRemoteHubUrl,
          nextWakeParent ? 1 : 0,
          now,
          nextCompletedAt,
          id,
        );

      let shouldWakeParent = false;
      let wakeRecords: ExternalDelegationRecord[] = [];
      let claimedWakeIds: string[] = [];

      if (evaluateWakeup && isExternalDelegationTerminalStatus(nextStatus) && nextWakeParent) {
        const batchKey = existing.batchKey;
        const isWaitAllBatch = Boolean(batchKey) && existing.wakePolicy === "wait_all";

        if (isWaitAllBatch && batchKey) {
          const batchRows = this.ctx.coreDb.db
            .prepare(
              `SELECT * FROM external_delegations
               WHERE root_session_id = ? AND batch_key = ?
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(existing.rootSessionId, batchKey) as Array<Record<string, unknown>>;
          const siblings = batchRows.map((r) => this.mapRow(r));
          const allTerminal =
            siblings.length > 0 &&
            siblings.every((s) => isExternalDelegationTerminalStatus(s.status));
          if (allTerminal) {
            const unclaimed = siblings.filter(
              (s) => s.wakeParentOnComplete && s.wakeDispatchedAt === null,
            );
            if (unclaimed.length > 0) {
              const info = this.ctx.coreDb.db
                .prepare(
                  `UPDATE external_delegations
                   SET wake_dispatched_at = ?
                   WHERE root_session_id = ?
                     AND batch_key = ?
                     AND wake_parent_on_complete = 1
                     AND wake_dispatched_at IS NULL`,
                )
                .run(now, existing.rootSessionId, batchKey);
              if (Number(info.changes) > 0) {
                shouldWakeParent = true;
                claimedWakeIds = unclaimed.map((s) => s.id);
                const refreshed = this.ctx.coreDb.db
                  .prepare(
                    `SELECT * FROM external_delegations
                     WHERE root_session_id = ? AND batch_key = ?
                     ORDER BY created_at ASC, rowid ASC`,
                  )
                  .all(existing.rootSessionId, batchKey) as Array<Record<string, unknown>>;
                wakeRecords = refreshed.map((r) => this.mapRow(r));
              }
            }
          }
        } else {
          // `immediate` (or standalone without batchKey): atomically claim wake_dispatched_at once
          const info = this.ctx.coreDb.db
            .prepare(
              `UPDATE external_delegations
               SET wake_dispatched_at = ?
               WHERE id = ? AND wake_dispatched_at IS NULL`,
            )
            .run(now, id);
          if (Number(info.changes) === 1) {
            const claimed = this.getExternalDelegation(id)!;
            shouldWakeParent = true;
            claimedWakeIds = [id];
            wakeRecords = [claimed];
          }
        }
      }

      const updatedRecord = this.getExternalDelegation(id)!;
      return {
        record: updatedRecord,
        shouldWakeParent,
        wakeRecords,
        claimedWakeIds,
      };
    });
  }

  /**
   * Resolves the active (non-closed, non-archived) successor session for `parentSessionId`
   * by cycle-safely following rollover chains (`rolled_over_to`, rollover children, and
   * `session_rolled_over` durable events including `budget_new_root` rollovers).
   */
  public resolveActiveParentSession(parentSessionId: string): SessionRecord | null {
    const visited = new Set<string>();
    let cursor = this.deps.getSession(parentSessionId);

    while (cursor && (cursor.status === "closed" || cursor.rolledOverTo !== null) && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      let nextId = cursor.rolledOverTo?.trim() || null;

      if (!nextId) {
        const rolloverChild = this.ctx.coreDb.db
          .prepare(
            `SELECT id FROM sessions
             WHERE parent_session_id = ?
               AND (edge_kind = 'rollover' OR (bot_id = ? AND delegation_depth = ?))
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
          )
          .get(cursor.id, cursor.botId, cursor.delegationDepth) as { id: string } | undefined;
        if (rolloverChild?.id) {
          nextId = String(rolloverChild.id);
        }
      }

      if (!nextId) {
        const roEvt = this.ctx.coreDb.db
          .prepare(
            `SELECT payload_json FROM session_events
             WHERE session_id = ? AND kind = 'session_rolled_over' AND superseded = 0
             ORDER BY seq DESC
             LIMIT 1`,
          )
          .get(cursor.id) as { payload_json: string } | undefined;
        if (roEvt?.payload_json) {
          try {
            const parsed = JSON.parse(roEvt.payload_json) as {
              successorSessionId?: unknown;
              toSessionId?: unknown;
            };
            const candidate =
              typeof parsed.successorSessionId === "string" && parsed.successorSessionId.trim()
                ? parsed.successorSessionId.trim()
                : typeof parsed.toSessionId === "string" && parsed.toSessionId.trim()
                  ? parsed.toSessionId.trim()
                  : null;
            if (candidate) nextId = candidate;
          } catch {
            // ignore malformed legacy payload
          }
        }
      }

      if (!nextId || visited.has(nextId)) break;
      const nextSess = this.deps.getSession(nextId);
      if (!nextSess) break;
      cursor = nextSess;
    }

    if (!cursor || cursor.status === "closed" || cursor.rolledOverTo !== null || cursor.archived) {
      return null;
    }
    return cursor;
  }
}
