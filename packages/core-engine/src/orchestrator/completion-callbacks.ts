import { randomUUID } from "node:crypto";
import {
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  isSafeFederationHttpUrl,
  SessionCompletionCallbackInputSchema,
  type ExternalDelegationStatus,
} from "@nous/protocol";
import { redactContinuitySecrets } from "../continuity.js";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export interface SessionCompletionCallbackServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export interface SessionCompletionCallbackRecord {
  id: string;
  sessionId: string;
  callbackUrl: string;
  callbackToken: string;
  lastSentStepCount: number;
  lastSentAt: number | null;
  terminalSentAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterSessionCompletionCallbackParams {
  sessionId: string;
  url: string;
  token: string;
  now?: number;
}

export interface FederationCallbackDeliveryBody {
  status: Extract<ExternalDelegationStatus, "running" | "completed" | "failed" | "cancelled">;
  stepCount: number;
  summary?: string;
  branchName?: string;
  prUrl?: string;
}

/**
 * Durable Outbox payload for `effect_type = 'federation.notify_callback'`.
 * Strictly omits `callbackToken` so spent callback tokens NEVER persist in `outbox_effects`.
 */
export interface FederationNotifyCallbackOutboxPayload {
  callbackId: string;
  sessionId: string;
  terminal: boolean;
  body: FederationCallbackDeliveryBody;
}

export type PendingAsyncContinuationReason =
  | "active_child_delegation"
  | "open_delegation_batch"
  | "pending_child_report"
  | "pending_one_shot_wakeup"
  | "pending_decision"
  | "pending_browser_takeover"
  | "active_external_delegation";

export interface PendingAsyncContinuationResult {
  waiting: boolean;
  reason?: PendingAsyncContinuationReason;
}

export const DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS = 15_000;

export class SessionCompletionCallbackService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionCompletionCallbackServiceDeps,
  ) {}

  private sanitizeOptionalSummary(raw: string | undefined): string | undefined {
    if (typeof raw !== "string") return undefined;
    let text = raw.replace(/\r\n/g, "\n").trim();
    if (!text) return undefined;
    if (this.ctx.options.redactSecrets) {
      text = this.ctx.options.redactSecrets(text);
    }
    text = redactContinuitySecrets(text).trim();
    if (text.length > EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS) {
      text = text.slice(0, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS).trimEnd();
    }
    return text || undefined;
  }

  private mapRow(row: Record<string, unknown>): SessionCompletionCallbackRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      callbackUrl: String(row.callback_url),
      callbackToken: String(row.callback_token ?? ""),
      lastSentStepCount: Math.max(0, Math.trunc(Number(row.last_sent_step_count ?? 0))),
      lastSentAt:
        row.last_sent_at !== null && row.last_sent_at !== undefined
          ? Number(row.last_sent_at)
          : null,
      terminalSentAt:
        row.terminal_sent_at !== null && row.terminal_sent_at !== undefined
          ? Number(row.terminal_sent_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public registerInTx(
    params: RegisterSessionCompletionCallbackParams,
  ): SessionCompletionCallbackRecord {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    }
    if (!isSafeFederationHttpUrl(params.url)) {
      throw new GuardrailError(
        "INVALID_FEDERATION_URL",
        "completionCallback.url must use http:// or https:// without embedded credentials",
      );
    }
    const parsed = SessionCompletionCallbackInputSchema.parse({
      url: params.url,
      token: params.token,
    });
    const now = params.now ?? Date.now();

    const existingActive = this.ctx.coreDb.db
      .prepare(
        `SELECT id FROM session_completion_callbacks
         WHERE session_id = ? AND callback_url = ? AND terminal_sent_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sess.id, parsed.url) as { id: string } | undefined;

    if (existingActive) {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_completion_callbacks
           SET callback_token = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(parsed.token, now, existingActive.id);
      return this.get(existingActive.id)!;
    }

    const id = `scb_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO session_completion_callbacks (
           id, session_id, callback_url, callback_token,
           last_sent_step_count, last_sent_at, terminal_sent_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 0, NULL, NULL, ?, ?)`,
      )
      .run(id, sess.id, parsed.url, parsed.token, now, now);

    return this.get(id)!;
  }

  public register(
    params: RegisterSessionCompletionCallbackParams,
  ): SessionCompletionCallbackRecord {
    return this.ctx.coreDb.transaction(() => this.registerInTx(params));
  }

  public get(id: string): SessionCompletionCallbackRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM session_completion_callbacks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listBySession(
    sessionId: string,
    opts?: { activeOnly?: boolean },
  ): SessionCompletionCallbackRecord[] {
    const sql = opts?.activeOnly
      ? `SELECT * FROM session_completion_callbacks
         WHERE session_id = ? AND terminal_sent_at IS NULL
         ORDER BY created_at ASC, rowid ASC`
      : `SELECT * FROM session_completion_callbacks
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`;
    const rows = this.ctx.coreDb.db.prepare(sql).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Atomically marks a callback registration as terminally delivered and wipes
   * `callback_token = ""` so spent callback tokens never linger at rest in SQLite.
   */
  public markTerminalDelivered(id: string, now = Date.now()): boolean {
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE session_completion_callbacks
         SET terminal_sent_at = COALESCE(terminal_sent_at, ?),
             callback_token = '',
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, id);
    return Number(info.changes) > 0;
  }

  private resolveLogicalLaneSessionIds(sess: SessionRecord): string[] {
    const laneId = sess.logicalLaneId || sess.id;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id FROM sessions
         WHERE id = ?
            OR (logical_lane_id = ? AND edge_kind NOT IN ('fork', 'sidechat', 'room_lane'))`,
      )
      .all(sess.id, laneId) as Array<{ id: string }>;
    const ids = new Set<string>([sess.id]);
    for (const r of rows) {
      if (r.id) ids.add(String(r.id));
    }
    return [...ids];
  }

  /**
   * Checks authoritative SQLite state to determine whether `sessionId` (or its active logical lane)
   * is waiting on an asynchronous continuation that will resume/wake this session for a subsequent turn:
   * - active delegated child sessions (direct or rolled-over descendants of this lane);
   * - open/uncompleted `delegation_batches` with non-closed pending expected child sessions;
   * - undelivered `pending_child_reports` (excluding cancelled batches);
   * - unfired enabled one-shot `cron_jobs` wakeups;
   * - pending `decision_requests` or answered decisions awaiting resume dispatch;
   * - open `browser_takeovers` or resolved takeovers awaiting resume dispatch;
   * - active chained `external_delegations` with `wake_parent_on_complete = 1`.
   */
  public hasPendingAsyncContinuation(sessionId: string): PendingAsyncContinuationResult {
    const sess = this.deps.getSession(sessionId);
    if (!sess || sess.status === "closed" || sess.archived) {
      return { waiting: false };
    }

    const laneSessionIds = this.resolveLogicalLaneSessionIds(sess);
    const lanePlaceholders = laneSessionIds.map(() => "?").join(", ");

    // 1. Active delegated child sessions that will wake this parent (excluding muted or owner-taken-over turns)
    const activeChildRow = this.ctx.coreDb.db
      .prepare(
        `SELECT s.id
         FROM sessions s
         WHERE s.archived = 0
           AND s.rolled_over_to IS NULL
           AND s.id NOT IN (${lanePlaceholders})
           AND COALESCE(s.parent_wakeup_mode, 'delegated_only') != 'muted'
           AND (
             s.parent_wakeup_mode = 'always'
             OR COALESCE(
               (SELECT j.wake_parent FROM jobs j WHERE j.session_id = s.id ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1),
               1
             ) != 0
           )
           AND (
             s.status IN ('running', 'queued', 'awaiting_approval', 'checkpointing', 'paused')
             OR EXISTS (
               SELECT 1 FROM jobs j
               WHERE j.session_id = s.id
                 AND j.state IN ('queued', 'running', 'waiting_approval', 'checkpointing')
             )
           )
           AND (
             (s.parent_session_id IN (${lanePlaceholders}) AND s.edge_kind IN ('delegation', 'delegate'))
             OR (
               s.edge_kind = 'rollover'
               AND s.logical_lane_id IN (
                 SELECT c.logical_lane_id
                 FROM sessions c
                 WHERE c.parent_session_id IN (${lanePlaceholders})
                   AND c.edge_kind IN ('delegation', 'delegate')
               )
             )
           )
         LIMIT 1`,
      )
      .get(...laneSessionIds, ...laneSessionIds, ...laneSessionIds) as { id: string } | undefined;
    if (activeChildRow) {
      return { waiting: true, reason: "active_child_delegation" };
    }

    // 2. Open/uncompleted delegation batches for this parent lane
    const openBatches = this.ctx.coreDb.db
      .prepare(
        `SELECT id, expected_sessions, completed_sessions
         FROM delegation_batches
         WHERE parent_session_id IN (${lanePlaceholders})
           AND status = 'open'`,
      )
      .all(...laneSessionIds) as Array<{
      id: string;
      expected_sessions: string;
      completed_sessions: string;
    }>;
    for (const batch of openBatches) {
      let expected: string[] = [];
      let completed: string[] = [];
      try {
        const parsed = JSON.parse(batch.expected_sessions);
        if (Array.isArray(parsed)) {
          expected = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        }
      } catch {
        expected = [];
      }
      try {
        const parsed = JSON.parse(batch.completed_sessions);
        if (Array.isArray(parsed)) {
          completed = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        }
      } catch {
        completed = [];
      }
      const completedSet = new Set(completed);
      for (const childId of expected) {
        if (completedSet.has(childId)) continue;
        const childSess = this.deps.getSession(childId);
        if (childSess && (childSess.archived || childSess.status === "closed")) continue;
        return { waiting: true, reason: "open_delegation_batch" };
      }
    }

    // 3. Undelivered pending child reports (excluding cancelled batches)
    const pendingReportRow = this.ctx.coreDb.db
      .prepare(
        `SELECT r.id
         FROM pending_child_reports r
         LEFT JOIN delegation_batches b ON b.id = r.batch_id
         WHERE r.parent_session_id IN (${lanePlaceholders})
           AND r.consumed_at IS NULL
           AND (r.batch_id IS NULL OR b.status IS NULL OR b.status != 'cancelled')
         LIMIT 1`,
      )
      .get(...laneSessionIds) as { id: string } | undefined;
    if (pendingReportRow) {
      return { waiting: true, reason: "pending_child_report" };
    }

    // 4. Unfired enabled one-shot scheduled wakeups targeting this session lane
    const pendingWakeupRow = this.ctx.coreDb.db
      .prepare(
        `SELECT id
         FROM cron_jobs
         WHERE schedule_mode = 'once'
           AND enabled = 1
           AND fired_at IS NULL
           AND session_id IN (${lanePlaceholders})
         LIMIT 1`,
      )
      .get(...laneSessionIds) as { id: string } | undefined;
    if (pendingWakeupRow) {
      return { waiting: true, reason: "pending_one_shot_wakeup" };
    }

    // 5. Pending decision requests (or answered decisions whose resume turn has not dispatched yet)
    const pendingDecisionRow = this.ctx.coreDb.db
      .prepare(
        `SELECT id
         FROM decision_requests
         WHERE (session_id IN (${lanePlaceholders}) AND status = 'pending')
            OR (
              session_id = ?
              AND status = 'answered'
              AND resume_dispatched_at IS NULL
              AND requested_generation = ?
            )
         LIMIT 1`,
      )
      .get(...laneSessionIds, sess.id, sess.generation) as { id: string } | undefined;
    if (pendingDecisionRow) {
      return { waiting: true, reason: "pending_decision" };
    }

    // 6. Active open browser takeovers (or resolved takeovers whose resume turn has not dispatched yet)
    const pendingTakeoverRow = this.ctx.coreDb.db
      .prepare(
        `SELECT id
         FROM browser_takeovers
         WHERE (session_id IN (${lanePlaceholders}) AND status IN ('waiting_human', 'in_progress'))
            OR (
              session_id = ?
              AND status IN ('completed', 'cancelled')
              AND resume_dispatched_at IS NULL
              AND requested_generation = ?
            )
         LIMIT 1`,
      )
      .get(...laneSessionIds, sess.id, sess.generation) as { id: string } | undefined;
    if (pendingTakeoverRow) {
      return { waiting: true, reason: "pending_browser_takeover" };
    }

    // 7. Active chained external delegations configured to wake this parent session on completion
    const activeExtDelRow = this.ctx.coreDb.db
      .prepare(
        `SELECT id
         FROM external_delegations
         WHERE parent_session_id IN (${lanePlaceholders})
           AND status IN ('pending', 'running')
           AND wake_parent_on_complete = 1
         LIMIT 1`,
      )
      .get(...laneSessionIds) as { id: string } | undefined;
    if (activeExtDelRow) {
      return { waiting: true, reason: "active_external_delegation" };
    }

    return { waiting: false };
  }

  /**
   * Enqueues throttled `status: "running"` progress callbacks for all active callback
   * registrations on `sessionId` whose `stepCount` has advanced (or unconditionally when `force`
   * is true) and whose throttle window (`minIntervalMs`, default 15s) has elapsed since
   * `last_sent_at` (or immediately on first step).
   */
  public enqueueProgressCallbacksIfDue(params: {
    sessionId: string;
    generation: number;
    stepCount: number;
    summary?: string;
    branchName?: string;
    prUrl?: string;
    minIntervalMs?: number;
    force?: boolean;
    now?: number;
  }): string[] {
    const now = params.now ?? Date.now();
    const minIntervalMs =
      typeof params.minIntervalMs === "number" && Number.isFinite(params.minIntervalMs)
        ? Math.max(0, Math.trunc(params.minIntervalMs))
        : DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS;
    const stepCount = Math.max(0, Math.trunc(params.stepCount));
    const force = Boolean(params.force);
    const safeSummary = this.sanitizeOptionalSummary(params.summary);
    const cleanBranch = params.branchName?.trim() || undefined;
    const safePrUrl =
      typeof params.prUrl === "string" && isSafeFederationHttpUrl(params.prUrl)
        ? params.prUrl.trim()
        : undefined;

    const enqueued = this.ctx.coreDb.transaction(() => {
      const activeRows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM session_completion_callbacks
           WHERE session_id = ? AND terminal_sent_at IS NULL AND callback_token != ''
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(params.sessionId) as Array<Record<string, unknown>>;
      if (activeRows.length === 0) return [];

      const existingEffects = this.ctx.coreDb.db
        .prepare(
          `SELECT id, status, payload_json FROM outbox_effects
           WHERE session_id = ? AND effect_type = 'federation.notify_callback'
             AND status IN ('pending', 'inflight')`,
        )
        .all(params.sessionId) as Array<{ id: string; status: string; payload_json: string }>;
      const terminalQueuedCallbackIds = new Set<string>();
      const inflightProgressCallbackIds = new Set<string>();
      const pendingProgressIdsByCallback = new Map<string, string[]>();
      for (const eff of existingEffects) {
        try {
          const parsed = JSON.parse(eff.payload_json) as {
            callbackId?: unknown;
            terminal?: unknown;
          };
          if (typeof parsed.callbackId !== "string" || !parsed.callbackId) continue;
          if (parsed.terminal === true) {
            terminalQueuedCallbackIds.add(parsed.callbackId);
          } else if (eff.status === "inflight") {
            inflightProgressCallbackIds.add(parsed.callbackId);
          } else if (eff.status === "pending") {
            const list = pendingProgressIdsByCallback.get(parsed.callbackId) ?? [];
            list.push(eff.id);
            pendingProgressIdsByCallback.set(parsed.callbackId, list);
          }
        } catch {
          // ignore malformed payload
        }
      }

      const enqueuedIds: string[] = [];
      const retirePendingStmt = this.ctx.coreDb.db.prepare(
        `UPDATE outbox_effects
         SET status = 'retired', last_error = 'superseded_by_progress', updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      );
      const updCb = this.ctx.coreDb.db.prepare(
        `UPDATE session_completion_callbacks
         SET last_sent_step_count = MAX(last_sent_step_count, ?), last_sent_at = ?, updated_at = ?
         WHERE id = ?`,
      );
      const insOutbox = this.ctx.coreDb.db.prepare(
        `INSERT INTO outbox_effects (
           id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at
         ) VALUES (?, 'channel', ?, ?, 'federation.notify_callback', ?, ?, 'pending', ?, ?)`,
      );

      for (const rawRow of activeRows) {
        const cb = this.mapRow(rawRow);
        if (!force && stepCount <= cb.lastSentStepCount) continue;
        if (minIntervalMs > 0 && cb.lastSentAt !== null && now - cb.lastSentAt < minIntervalMs) {
          continue;
        }
        if (terminalQueuedCallbackIds.has(cb.id)) continue;
        // Routine progress heartbeats skip while a prior progress ping is inflight, but forced
        // deferred-turn progress updates MUST enqueue behind it so their intermediate summary is
        // never dropped (OutboxService.claimPendingOutbox enforces per-session ordering).
        if (!force && inflightProgressCallbackIds.has(cb.id)) continue;
        const pendingIds = pendingProgressIdsByCallback.get(cb.id);
        if (pendingIds && pendingIds.length > 0) {
          if (!force) continue;
          for (const effId of pendingIds) {
            retirePendingStmt.run(now, effId);
          }
        }

        const payload: FederationNotifyCallbackOutboxPayload = {
          callbackId: cb.id,
          sessionId: params.sessionId,
          terminal: false,
          body: {
            status: "running",
            stepCount,
            ...(safeSummary ? { summary: safeSummary } : {}),
            ...(cleanBranch ? { branchName: cleanBranch } : {}),
            ...(safePrUrl ? { prUrl: safePrUrl } : {}),
          },
        };
        const effectId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        updCb.run(stepCount, now, now, cb.id);
        insOutbox.run(
          effectId,
          params.sessionId,
          params.generation,
          cb.callbackUrl,
          JSON.stringify(payload),
          now,
          now,
        );
        enqueuedIds.push(effectId);
      }

      return enqueuedIds;
    });
    if (enqueued.length > 0) {
      this.ctx.notifyOutboxEnqueued("channel");
    }
    return enqueued;
  }

  /**
   * Atomically enqueues guaranteed terminal (`completed` | `failed` | `cancelled`)
   * `federation.notify_callback` outbox effects for all active callback registrations
   * on `sessionId`, retiring any superseded pending progress pings so terminal status
   * is never raced by an older `"running"` payload.
   */
  public enqueueTerminalCallbacksForSession(params: {
    sessionId: string;
    generation: number;
    status: "completed" | "failed" | "cancelled";
    stepCount: number;
    summary?: string;
    branchName?: string;
    prUrl?: string;
    now?: number;
  }): string[] {
    const now = params.now ?? Date.now();
    const stepCount = Math.max(0, Math.trunc(params.stepCount));
    const safeSummary = this.sanitizeOptionalSummary(params.summary);
    const cleanBranch = params.branchName?.trim() || undefined;
    const safePrUrl =
      typeof params.prUrl === "string" && isSafeFederationHttpUrl(params.prUrl)
        ? params.prUrl.trim()
        : undefined;

    const enqueued = this.ctx.coreDb.transaction(() => {
      const activeRows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM session_completion_callbacks
           WHERE session_id = ? AND terminal_sent_at IS NULL AND callback_token != ''
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(params.sessionId) as Array<Record<string, unknown>>;
      if (activeRows.length === 0) return [];

      const existingEffects = this.ctx.coreDb.db
        .prepare(
          `SELECT id, status, payload_json FROM outbox_effects
           WHERE session_id = ? AND effect_type = 'federation.notify_callback'
             AND status IN ('pending', 'inflight')`,
        )
        .all(params.sessionId) as Array<{ id: string; status: string; payload_json: string }>;

      const terminalQueuedCallbacks = new Set<string>();
      const retirePendingProgressIds: string[] = [];
      for (const eff of existingEffects) {
        try {
          const parsed = JSON.parse(eff.payload_json) as {
            callbackId?: unknown;
            terminal?: unknown;
          };
          if (typeof parsed.callbackId !== "string" || !parsed.callbackId) continue;
          if (parsed.terminal === true) {
            terminalQueuedCallbacks.add(parsed.callbackId);
          } else if (eff.status === "pending") {
            retirePendingProgressIds.push(eff.id);
          }
        } catch {
          // ignore malformed payload
        }
      }

      if (retirePendingProgressIds.length > 0) {
        const retireStmt = this.ctx.coreDb.db.prepare(
          `UPDATE outbox_effects
           SET status = 'retired', last_error = 'superseded_by_terminal', updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        );
        for (const effId of retirePendingProgressIds) {
          retireStmt.run(now, effId);
        }
      }

      const enqueuedIds: string[] = [];
      const updCb = this.ctx.coreDb.db.prepare(
        `UPDATE session_completion_callbacks
         SET last_sent_step_count = MAX(last_sent_step_count, ?),
             last_sent_at = ?,
             updated_at = ?
         WHERE id = ?`,
      );
      const insOutbox = this.ctx.coreDb.db.prepare(
        `INSERT INTO outbox_effects (
           id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at
         ) VALUES (?, 'channel', ?, ?, 'federation.notify_callback', ?, ?, 'pending', ?, ?)`,
      );

      for (const rawRow of activeRows) {
        const cb = this.mapRow(rawRow);
        if (terminalQueuedCallbacks.has(cb.id)) continue;

        const payload: FederationNotifyCallbackOutboxPayload = {
          callbackId: cb.id,
          sessionId: params.sessionId,
          terminal: true,
          body: {
            status: params.status,
            stepCount,
            ...(safeSummary ? { summary: safeSummary } : {}),
            ...(cleanBranch ? { branchName: cleanBranch } : {}),
            ...(safePrUrl ? { prUrl: safePrUrl } : {}),
          },
        };
        const effectId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        updCb.run(stepCount, now, now, cb.id);
        insOutbox.run(
          effectId,
          params.sessionId,
          params.generation,
          cb.callbackUrl,
          JSON.stringify(payload),
          now,
          now,
        );
        enqueuedIds.push(effectId);
      }

      return enqueuedIds;
    });
    if (enqueued.length > 0) {
      this.ctx.notifyOutboxEnqueued("channel");
    }
    return enqueued;
  }
}
