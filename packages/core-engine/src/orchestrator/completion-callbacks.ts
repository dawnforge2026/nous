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

  /**
   * Enqueues throttled `status: "running"` progress callbacks for all active callback
   * registrations on `sessionId` whose `stepCount` has advanced and whose throttle window
   * (`minIntervalMs`, default 15s) has elapsed since `last_sent_at` (or immediately on first step).
   */
  public enqueueProgressCallbacksIfDue(params: {
    sessionId: string;
    generation: number;
    stepCount: number;
    branchName?: string;
    minIntervalMs?: number;
    now?: number;
  }): string[] {
    const now = params.now ?? Date.now();
    const minIntervalMs =
      typeof params.minIntervalMs === "number" && Number.isFinite(params.minIntervalMs)
        ? Math.max(0, Math.trunc(params.minIntervalMs))
        : DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS;
    const stepCount = Math.max(0, Math.trunc(params.stepCount));
    const cleanBranch = params.branchName?.trim() || undefined;

    return this.ctx.coreDb.transaction(() => {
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
          `SELECT payload_json FROM outbox_effects
           WHERE session_id = ? AND effect_type = 'federation.notify_callback'
             AND status IN ('pending', 'inflight')`,
        )
        .all(params.sessionId) as Array<{ payload_json: string }>;
      const busyCallbackIds = new Set<string>();
      for (const eff of existingEffects) {
        try {
          const parsed = JSON.parse(eff.payload_json) as { callbackId?: unknown };
          if (typeof parsed.callbackId === "string" && parsed.callbackId) {
            busyCallbackIds.add(parsed.callbackId);
          }
        } catch {
          // ignore malformed payload
        }
      }

      const enqueuedIds: string[] = [];
      const updCb = this.ctx.coreDb.db.prepare(
        `UPDATE session_completion_callbacks
         SET last_sent_step_count = ?, last_sent_at = ?, updated_at = ?
         WHERE id = ?`,
      );
      const insOutbox = this.ctx.coreDb.db.prepare(
        `INSERT INTO outbox_effects (
           id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at
         ) VALUES (?, 'channel', ?, ?, 'federation.notify_callback', ?, ?, 'pending', ?, ?)`,
      );

      for (const rawRow of activeRows) {
        const cb = this.mapRow(rawRow);
        if (stepCount <= cb.lastSentStepCount) continue;
        if (cb.lastSentAt !== null && now - cb.lastSentAt < minIntervalMs) continue;
        if (busyCallbackIds.has(cb.id)) continue;

        const payload: FederationNotifyCallbackOutboxPayload = {
          callbackId: cb.id,
          sessionId: params.sessionId,
          terminal: false,
          body: {
            status: "running",
            stepCount,
            ...(cleanBranch ? { branchName: cleanBranch } : {}),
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

    return this.ctx.coreDb.transaction(() => {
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
  }
}
