import { randomUUID } from "node:crypto";
import {
  ArtifactRefSchema,
  MAX_SESSION_QUEUE_ITEMS,
  type ArtifactRef,
  type QueuedTurnItem,
  type QueuedTurnStatus,
  type SessionQueueState,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export interface SessionQueueServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export interface EnqueueTurnParams {
  userPrompt: string;
  artifacts?: ArtifactRef[];
  cwd?: string | null;
  now?: number;
}

export interface UpdateQueuedTurnParams {
  userPrompt?: string;
  position?: number;
  now?: number;
}

const MAX_PAUSE_REASON_CHARS = 300;

export class SessionQueueService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionQueueServiceDeps,
  ) {}

  private parseArtifacts(rawJson: unknown): ArtifactRef[] {
    if (typeof rawJson !== "string" || !rawJson.trim()) return [];
    try {
      const parsed = JSON.parse(rawJson);
      if (!Array.isArray(parsed)) return [];
      const out: ArtifactRef[] = [];
      for (const entry of parsed) {
        const res = ArtifactRefSchema.safeParse(entry);
        if (res.success) out.push(res.data);
      }
      return out;
    } catch {
      return [];
    }
  }

  private mapRow(row: Record<string, unknown>): QueuedTurnItem {
    const rawStatus = String(row.status ?? "queued");
    const status: QueuedTurnStatus =
      rawStatus === "dispatched" || rawStatus === "cancelled" ? rawStatus : "queued";
    const cwd = typeof row.cwd === "string" && row.cwd.trim().length > 0 ? row.cwd.trim() : null;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      position: Math.max(0, Math.trunc(Number(row.position ?? 0))),
      userPrompt: String(row.user_prompt),
      artifacts: this.parseArtifacts(row.artifacts_json),
      ...(cwd ? { cwd } : {}),
      status,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private requireSessionRowInTx(sessionId: string): {
    id: string;
    status: string;
    rolled_over_to: string | null;
    queue_paused: number;
    queue_pause_reason: string | null;
  } {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, status, rolled_over_to, queue_paused, queue_pause_reason
         FROM sessions WHERE id = ?`,
      )
      .get(sessionId) as
      | {
          id: string;
          status: string;
          rolled_over_to: string | null;
          queue_paused: number;
          queue_pause_reason: string | null;
        }
      | undefined;
    if (!row) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    return row;
  }

  private listQueuedRowsInTx(sessionId: string): Array<Record<string, unknown>> {
    return this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM session_queued_turns
         WHERE session_id = ? AND status = 'queued'
         ORDER BY position ASC, created_at ASC, id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
  }

  private repackPositionsInTx(sessionId: string, now: number): void {
    const rows = this.listQueuedRowsInTx(sessionId);
    const upd = this.ctx.coreDb.db.prepare(
      "UPDATE session_queued_turns SET position = ?, updated_at = ? WHERE id = ?",
    );
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      if (Number(row.position) !== idx) {
        upd.run(idx, now, String(row.id));
      }
    }
  }

  private buildQueueStateInTx(sessionId: string): SessionQueueState {
    const sess = this.requireSessionRowInTx(sessionId);
    const rows = this.listQueuedRowsInTx(sessionId);
    return {
      sessionId: sess.id,
      paused: Boolean(sess.queue_paused),
      pauseReason:
        typeof sess.queue_pause_reason === "string" && sess.queue_pause_reason.trim().length > 0
          ? sess.queue_pause_reason
          : null,
      items: rows.map((r) => this.mapRow(r)),
    };
  }

  public listSessionQueue(sessionId: string): SessionQueueState {
    return this.buildQueueStateInTx(sessionId);
  }

  public enqueueTurn(
    sessionId: string,
    params: EnqueueTurnParams,
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    const cleanPrompt = params.userPrompt.trim();
    if (!cleanPrompt) {
      throw new GuardrailError("INVALID_REQUEST", "userPrompt must be a non-empty string");
    }
    const cleanCwd = params.cwd?.trim() || null;
    const artifacts = Array.isArray(params.artifacts)
      ? params.artifacts.map((a) => ArtifactRefSchema.parse(a))
      : [];
    const now = params.now ?? Date.now();

    return this.ctx.coreDb.transaction(() => {
      const sess = this.requireSessionRowInTx(sessionId);
      if (sess.status === "closed" || sess.rolled_over_to !== null) {
        throw new GuardrailError("SESSION_CLOSED", `Session "${sessionId}" is closed`);
      }

      const existingRows = this.listQueuedRowsInTx(sessionId);
      if (existingRows.length >= MAX_SESSION_QUEUE_ITEMS) {
        throw new GuardrailError(
          "QUEUE_FULL",
          `Session "${sessionId}" follow-up queue is full (max ${MAX_SESSION_QUEUE_ITEMS} items)`,
        );
      }

      const id = `qturn_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const position = existingRows.length;
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO session_queued_turns (
            id, session_id, position, user_prompt, artifacts_json, cwd, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(id, sessionId, position, cleanPrompt, JSON.stringify(artifacts), cleanCwd, now, now);

      const queue = this.buildQueueStateInTx(sessionId);
      const item = queue.items.find((it) => it.id === id)!;
      return { item, queue };
    });
  }

  public updateQueuedTurn(
    sessionId: string,
    itemId: string,
    patch: UpdateQueuedTurnParams,
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    if (patch.userPrompt === undefined && patch.position === undefined) {
      throw new GuardrailError(
        "INVALID_REQUEST",
        "At least one of userPrompt or position must be provided",
      );
    }
    const cleanPrompt =
      patch.userPrompt !== undefined ? patch.userPrompt.trim() : undefined;
    if (cleanPrompt !== undefined && !cleanPrompt) {
      throw new GuardrailError("INVALID_REQUEST", "userPrompt must be a non-empty string");
    }
    const now = patch.now ?? Date.now();

    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      const rows = this.listQueuedRowsInTx(sessionId);
      const currentIdx = rows.findIndex((r) => String(r.id) === itemId);
      if (currentIdx < 0) {
        throw new GuardrailError(
          "QUEUED_TURN_NOT_FOUND",
          `Queued turn "${itemId}" not found in session "${sessionId}"`,
        );
      }

      if (cleanPrompt !== undefined) {
        this.ctx.coreDb.db
          .prepare(
            "UPDATE session_queued_turns SET user_prompt = ?, updated_at = ? WHERE id = ? AND session_id = ? AND status = 'queued'",
          )
          .run(cleanPrompt, now, itemId, sessionId);
      }

      if (patch.position !== undefined) {
        const clampedTarget = Math.max(0, Math.min(rows.length - 1, Math.trunc(patch.position)));
        const orderedIds = rows.map((r) => String(r.id));
        const [moved] = orderedIds.splice(currentIdx, 1);
        orderedIds.splice(clampedTarget, 0, moved!);
        const updPos = this.ctx.coreDb.db.prepare(
          "UPDATE session_queued_turns SET position = ?, updated_at = ? WHERE id = ?",
        );
        for (let idx = 0; idx < orderedIds.length; idx += 1) {
          updPos.run(idx, now, orderedIds[idx]!);
        }
      } else {
        this.repackPositionsInTx(sessionId, now);
      }

      const queue = this.buildQueueStateInTx(sessionId);
      const item = queue.items.find((it) => it.id === itemId)!;
      return { item, queue };
    });
  }

  public removeQueuedTurn(
    sessionId: string,
    itemId: string,
    now = Date.now(),
  ): { removed: boolean; queue: SessionQueueState } {
    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET status = 'cancelled', updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(now, itemId, sessionId);
      if (Number(info.changes ?? 0) === 0) {
        throw new GuardrailError(
          "QUEUED_TURN_NOT_FOUND",
          `Queued turn "${itemId}" not found in session "${sessionId}"`,
        );
      }
      this.repackPositionsInTx(sessionId, now);
      return { removed: true, queue: this.buildQueueStateInTx(sessionId) };
    });
  }

  public clearSessionQueue(
    sessionId: string,
    now = Date.now(),
  ): { clearedCount: number; queue: SessionQueueState } {
    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET status = 'cancelled', updated_at = ?
           WHERE session_id = ? AND status = 'queued'`,
        )
        .run(now, sessionId);
      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET queue_paused = 0, queue_pause_reason = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now, sessionId);
      return {
        clearedCount: Number(info.changes ?? 0),
        queue: this.buildQueueStateInTx(sessionId),
      };
    });
  }

  public pauseSessionQueue(
    sessionId: string,
    reason: string,
    now = Date.now(),
  ): SessionQueueState {
    const cleanReason = (reason.trim() || "queue_paused").slice(0, MAX_PAUSE_REASON_CHARS);
    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET queue_paused = 1, queue_pause_reason = ?, updated_at = ? WHERE id = ?",
        )
        .run(cleanReason, now, sessionId);
      return this.buildQueueStateInTx(sessionId);
    });
  }

  /**
   * Pauses the session queue ONLY if at least one `'queued'` item is waiting.
   * Returns the updated `SessionQueueState` when paused, or `null` when the queue was empty.
   */
  public pauseSessionQueueIfNonEmpty(
    sessionId: string,
    reason: string,
    now = Date.now(),
  ): SessionQueueState | null {
    const cleanReason = (reason.trim() || "queue_paused").slice(0, MAX_PAUSE_REASON_CHARS);
    return this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(sessionId);
      if (!sess) return null;
      const rows = this.listQueuedRowsInTx(sessionId);
      if (rows.length === 0) return null;
      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET queue_paused = 1, queue_pause_reason = ?, updated_at = ? WHERE id = ?",
        )
        .run(cleanReason, now, sessionId);
      return this.buildQueueStateInTx(sessionId);
    });
  }

  public resumeSessionQueue(sessionId: string, now = Date.now()): SessionQueueState {
    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET queue_paused = 0, queue_pause_reason = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now, sessionId);
      return this.buildQueueStateInTx(sessionId);
    });
  }

  /**
   * Atomically pops the lowest-position `'queued'` item for dispatch when the session is
   * unpaused, open, and non-empty; marks it `'dispatched'` and re-packs remaining positions.
   */
  public dequeueNextTurnForDispatch(
    sessionId: string,
    now = Date.now(),
  ): { item: QueuedTurnItem; queue: SessionQueueState } | null {
    return this.ctx.coreDb.transaction(() => {
      const sess = this.ctx.coreDb.db
        .prepare(
          `SELECT id, status, rolled_over_to, queue_paused, queue_pause_reason
           FROM sessions WHERE id = ?`,
        )
        .get(sessionId) as
        | {
            id: string;
            status: string;
            rolled_over_to: string | null;
            queue_paused: number;
            queue_pause_reason: string | null;
          }
        | undefined;
      if (!sess || sess.status === "closed" || sess.rolled_over_to !== null || sess.queue_paused) {
        return null;
      }

      const nextRow = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM session_queued_turns
           WHERE session_id = ? AND status = 'queued'
           ORDER BY position ASC, created_at ASC, id ASC
           LIMIT 1`,
        )
        .get(sessionId) as Record<string, unknown> | undefined;
      if (!nextRow) {
        return null;
      }

      const itemId = String(nextRow.id);
      const upd = this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET status = 'dispatched', updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(now, itemId, sessionId);
      if (Number(upd.changes ?? 0) !== 1) {
        return null;
      }

      this.repackPositionsInTx(sessionId, now);
      const item: QueuedTurnItem = {
        ...this.mapRow(nextRow),
        status: "dispatched",
        updatedAt: now,
      };
      const queue = this.buildQueueStateInTx(sessionId);
      return { item, queue };
    });
  }

  /**
   * Restores a previously popped `'dispatched'` item back to position 0 of the queue
   * (e.g., if turn dispatch or steer RPC failed transiently) so user prompts are never lost.
   */
  public requeueTurnAtFront(
    sessionId: string,
    itemId: string,
    opts?: { pauseReason?: string; now?: number },
  ): SessionQueueState | null {
    const now = opts?.now ?? Date.now();
    return this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(sessionId);
      if (!sess) return null;
      const existing = this.ctx.coreDb.db
        .prepare(
          "SELECT id FROM session_queued_turns WHERE id = ? AND session_id = ? AND status = 'dispatched'",
        )
        .get(itemId, sessionId) as { id: string } | undefined;
      if (!existing) return this.buildQueueStateInTx(sessionId);

      // Shift existing queued items by +1 so restored item takes position 0
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET position = position + 1, updated_at = ?
           WHERE session_id = ? AND status = 'queued'`,
        )
        .run(now, sessionId);
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET status = 'queued', position = 0, updated_at = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(now, itemId, sessionId);
      this.repackPositionsInTx(sessionId, now);

      if (opts?.pauseReason) {
        const cleanReason = opts.pauseReason.trim().slice(0, MAX_PAUSE_REASON_CHARS);
        this.ctx.coreDb.db
          .prepare(
            "UPDATE sessions SET queue_paused = 1, queue_pause_reason = ?, updated_at = ? WHERE id = ?",
          )
          .run(cleanReason || "dispatch_failed", now, sessionId);
      }

      return this.buildQueueStateInTx(sessionId);
    });
  }

  /**
   * Atomically removes a specific queued item (`status = 'dispatched'`) and returns its
   * prompt/artifacts so Hub can inject it into the active run via live steer with zero double-execution.
   */
  public promoteQueuedTurnToSteer(
    sessionId: string,
    itemId: string,
    now = Date.now(),
  ): { item: QueuedTurnItem; queue: SessionQueueState } {
    return this.ctx.coreDb.transaction(() => {
      this.requireSessionRowInTx(sessionId);
      const row = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM session_queued_turns
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .get(itemId, sessionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new GuardrailError(
          "QUEUED_TURN_NOT_FOUND",
          `Queued turn "${itemId}" not found in session "${sessionId}"`,
        );
      }
      const upd = this.ctx.coreDb.db
        .prepare(
          `UPDATE session_queued_turns
           SET status = 'dispatched', updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(now, itemId, sessionId);
      if (Number(upd.changes ?? 0) !== 1) {
        throw new GuardrailError(
          "QUEUED_TURN_NOT_FOUND",
          `Queued turn "${itemId}" is no longer queued`,
        );
      }
      this.repackPositionsInTx(sessionId, now);
      const item: QueuedTurnItem = {
        ...this.mapRow(row),
        status: "dispatched",
        updatedAt: now,
      };
      return { item, queue: this.buildQueueStateInTx(sessionId) };
    });
  }
}
