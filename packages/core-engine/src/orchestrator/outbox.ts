import type { OutboxLane } from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
  type JobsAutoDismissedNotification,
  type OutboxEffectRow,
  type SessionRecord,
} from "./types.js";

export interface OutboxServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export class OutboxService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: OutboxServiceDeps,
  ) {}

  public claimPendingOutbox(lane: OutboxLane, limit = 10, now = Date.now()): OutboxEffectRow[] {
    // Lock-free fast-path check so idle polling NEVER acquires a SQLite BEGIN IMMEDIATE write lock!
    const hasPending = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 FROM outbox_effects
         WHERE lane = ? AND status = 'pending' AND next_retry_at <= ?
         LIMIT 1`,
      )
      .get(lane, now);
    if (!hasPending) return [];

    return this.ctx.coreDb.transaction(() => {
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM outbox_effects
           WHERE lane = ? AND status = 'pending' AND next_retry_at <= ?
           ORDER BY created_at ASC LIMIT ?`,
        )
        .all(lane, now, limit) as Array<Record<string, unknown>>;

      const claimed: OutboxEffectRow[] = [];
      const claimedCallbackSessions = new Set<string>();
      const markInflight = this.ctx.coreDb.db.prepare(
        "UPDATE outbox_effects SET status = 'inflight', attempts = attempts + 1, updated_at = ? WHERE id = ?",
      );
      const markJobRunning = this.ctx.coreDb.db.prepare(
        "UPDATE jobs SET state = 'running', last_activity_at = ? WHERE run_id = ? AND state = 'queued'",
      );

      for (const r of rows) {
        const sessionId = String(r.session_id);
        const effectType = String(r.effect_type);
        // Per-session ordering barrier across 'turn' and 'checkpoint' lanes
        if (lane === "turn" || lane === "checkpoint") {
          const busy = this.ctx.coreDb.db
            .prepare(
              `SELECT 1 FROM outbox_effects
               WHERE session_id = ? AND lane IN ('turn', 'checkpoint') AND status = 'inflight' LIMIT 1`,
            )
            .get(sessionId);
          if (busy) continue;
        }
        // Per-session ordering barrier for outbound federation callbacks so progress and
        // terminal callbacks never race concurrently in the channel lane.
        if (effectType === "federation.notify_callback") {
          if (claimedCallbackSessions.has(sessionId)) continue;
          const busyCallback = this.ctx.coreDb.db
            .prepare(
              `SELECT 1 FROM outbox_effects
               WHERE session_id = ? AND effect_type = 'federation.notify_callback' AND status = 'inflight' LIMIT 1`,
            )
            .get(sessionId);
          if (busyCallback) continue;
          claimedCallbackSessions.add(sessionId);
        }
        markInflight.run(now, String(r.id));
        if (effectType === "node.run_turn" && r.run_id) {
          markJobRunning.run(now, String(r.run_id));
        }
        claimed.push({
          id: String(r.id),
          lane: r.lane as OutboxLane,
          sessionId,
          runId: (r.run_id as string | null) ?? null,
          generation: Number(r.generation),
          effectType,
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
    this.ctx.coreDb.db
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

    this.ctx.coreDb.transaction(() => {
      const row = this.ctx.coreDb.db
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
        this.ctx.clearMutatingToolCallsForRun(row.run_id);
        this.ctx.coreDb.db
          .prepare("UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?")
          .run(error, now, effectId);

        if (row.effect_type === "node.run_turn") {
          if (row.run_id) {
            this.ctx.coreDb.db
              .prepare(
                `UPDATE jobs SET state = 'failed', error_text = ?, finished_at = ?
                 WHERE run_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled')`,
              )
              .run(error, now, row.run_id);
          }

          this.ctx.coreDb.db
            .prepare(
              `UPDATE approval_requests
               SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, row.session_id);

          const sess = this.deps.getSession(row.session_id);
          if (sess && sess.status !== "closed" && sess.rolledOverTo === null) {
            const otherActive = this.ctx.coreDb.db
              .prepare(
                `SELECT 1 FROM jobs
                 WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled', 'checkpointing')
                 LIMIT 1`,
              )
              .get(sess.id);
            if (!otherActive) {
              this.ctx.coreDb.db
                .prepare(
                  `UPDATE sessions
                   SET status = CASE
                                  WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                                  ELSE 'idle'
                                END,
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(now, sess.id);
              this.ctx.clearLiveStepState(sess.id);
            }
            published.push(
              this.ctx.appendEventInTx(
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
            const upd = this.ctx.coreDb.db
              .prepare(
                "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
              )
              .run(now, row.run_id);
            if (Number(upd.changes) > 0) {
              const cleared = this.ctx.autoDismissPriorFailedJobsInTx({
                sessionId: row.session_id,
                runId: row.run_id,
                now,
              });
              if (cleared.dismissedCount > 0) {
                autoDismissed.push(cleared);
              }
            }
          }
          const unlockInfo = this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE
                              WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                              ELSE 'idle'
                            END,
                   updated_at = ?
               WHERE id = ? AND status = 'checkpointing'`,
            )
            .run(now, row.session_id);
          if (Number(unlockInfo.changes) > 0) {
            unlockedCheckpointSessionId = row.session_id;
            const sess = this.deps.getSession(row.session_id);
            published.push(
              this.ctx.appendEventInTx(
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
      this.ctx.coreDb.db
        .prepare(
          "UPDATE outbox_effects SET status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(now + backoffMs, error, now, effectId);
      if (row.effect_type === "node.run_turn" && row.run_id) {
        // Pre-send retryable dispatch failure: revert job back to 'queued' so reconnect
        // reconciliation does not destroy this pre-dispatch turn as interrupted_unknown.
        this.ctx.coreDb.db
          .prepare(
            "UPDATE jobs SET state = 'queued', last_activity_at = ? WHERE run_id = ? AND state IN ('running', 'stalled')",
          )
          .run(now, row.run_id);
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.ctx.emitJobsAutoDismissed(item);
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
    const info = this.ctx.coreDb.db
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
    const revived = Number(info.changes);
    if (revived > 0) {
      this.ctx.notifyOutboxEnqueued("control");
    }
    return revived;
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

    this.ctx.coreDb.transaction(() => {
      const orphans = this.ctx.coreDb.db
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
          this.ctx.clearMutatingToolCallsForRun(row.run_id);
          this.ctx.coreDb.db
            .prepare(
              "UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?",
            )
            .run(deadMsg, now, row.id);
          if (row.effect_type === "git.checkpoint") {
            if (row.run_id) {
              const upd = this.ctx.coreDb.db
                .prepare(
                  "UPDATE jobs SET state = 'succeeded', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND state = 'checkpointing'",
                )
                .run(now, row.run_id);
              if (Number(upd.changes) > 0) {
                const cleared = this.ctx.autoDismissPriorFailedJobsInTx({
                  sessionId: row.session_id,
                  runId: row.run_id,
                  now,
                });
                if (cleared.dismissedCount > 0) {
                  autoDismissed.push(cleared);
                }
              }
            }
            const unlockInfo = this.ctx.coreDb.db
              .prepare(
                `UPDATE sessions
                 SET status = CASE
                                WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                                ELSE 'idle'
                              END,
                     updated_at = ?
                 WHERE id = ? AND status = 'checkpointing'`,
              )
              .run(now, row.session_id);
            if (Number(unlockInfo.changes) > 0) {
              unlockedCheckpointSessionIds.push(row.session_id);
              const sess = this.deps.getSession(row.session_id);
              published.push(
                this.ctx.appendEventInTx(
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
          this.ctx.coreDb.db
            .prepare(
              "UPDATE outbox_effects SET status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
            )
            .run(now, "Recovered orphaned inflight effect after Hub restart", now, row.id);
          recovered++;
        }
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.ctx.emitJobsAutoDismissed(item);
    }
    if (recovered > 0) {
      for (const lane of ["control", "turn", "checkpoint", "channel"] as const) {
        this.ctx.notifyOutboxEnqueued(lane);
      }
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

    const candidates = this.ctx.coreDb.db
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
}
