import type { OutboxLane } from "@nous/protocol";
import type { CoreOrchestrator, OutboxEffectRow } from "./orchestrator.js";

export type OutboxHandler = (effect: OutboxEffectRow) => Promise<{
  /**
   * Set keepInflight=true for long-running async effects like `node.run_turn` whose completion
   * is later signaled by a `done`/`error` event rather than the initial RPC acknowledgement.
   */
  keepInflight?: boolean;
}>;

export interface OutboxRetryableError extends Error {
  /** Explicitly controls whether OutboxWorker should retry this failure (even for node.run_turn when RPC never left Hub). */
  readonly outboxRetryable?: boolean;
  /** Optional override for max attempts before dead-lettering. */
  readonly outboxMaxAttempts?: number;
  /** Optional override for per-attempt backoff cap in ms (default 30_000). */
  readonly outboxMaxBackoffMs?: number;
}

/**
 * Default retry budget for `control` lane effects (`policy.approval_resolve`, `node.cancel`):
 * with 500ms exponential backoff capped at 30_000ms, 16 attempts cover 301.5s (>= 300s approval timeout).
 */
export const CONTROL_OUTBOX_MAX_ATTEMPTS = 16;
export const OUTBOX_MAX_BACKOFF_MS = 30_000;

export interface OutboxWorkerOptions {
  pollIntervalMs?: number;
  baseRetryDelayMs?: number;
  lanes?: OutboxLane[];
  /** Optional hook invoked when a dead-lettered `git.checkpoint` unlocks a session back to `idle`. */
  onCheckpointUnlocked?: (sessionId: string) => void;
}

const DEFAULT_LANES: OutboxLane[] = ["control", "turn", "checkpoint", "channel"];

/**
 * Multi-lane OutboxWorker:
 * Runs independent worker loops per lane so a slow `turn` or `channel` call
 * can NEVER block high-priority `control` (`node.cancel`, `policy.approval_resolve`) effects.
 */
export class OutboxWorker {
  private readonly handlers = new Map<string, OutboxHandler>();
  private readonly timers = new Map<OutboxLane, NodeJS.Timeout>();
  private readonly notifyTimers = new Map<OutboxLane, NodeJS.Timeout>();
  private readonly activeByLane = new Map<OutboxLane, boolean>();
  private readonly pendingNotifyByLane = new Map<OutboxLane, boolean>();
  private unsubscribeEnqueued: (() => void) | null = null;
  private running = false;
  private readonly pollIntervalMs: number;
  private readonly baseRetryDelayMs: number;
  private readonly lanes: OutboxLane[];
  private readonly onCheckpointUnlocked?: (sessionId: string) => void;

  constructor(
    private readonly orchestrator: CoreOrchestrator,
    opts: OutboxWorkerOptions = {},
  ) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 300;
    this.baseRetryDelayMs = opts.baseRetryDelayMs ?? 500;
    this.lanes = opts.lanes ?? DEFAULT_LANES;
    this.onCheckpointUnlocked = opts.onCheckpointUnlocked;
  }

  public register(effectType: string, handler: OutboxHandler): void {
    this.handlers.set(effectType, handler);
  }

  /**
   * Event-driven wakeup called right after an outbox enqueue transaction commits
   * so active work drains within milliseconds without aggressive idle polling
   * and without starving inbound socket I/O in the current event-loop poll phase.
   */
  public notify(lane: OutboxLane): void {
    if (!this.running || !this.lanes.includes(lane)) return;
    if (this.activeByLane.get(lane)) {
      this.pendingNotifyByLane.set(lane, true);
      return;
    }
    if (this.notifyTimers.has(lane)) return;
    const delayMs = lane === "control" ? 1 : 5;
    const t = setTimeout(() => {
      this.notifyTimers.delete(lane);
      if (this.running) {
        void this.drainLane(lane);
      }
    }, delayMs);
    t.unref?.();
    this.notifyTimers.set(lane, t);
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribeEnqueued = this.orchestrator.onOutboxEnqueued((lane) => {
      this.notify(lane);
    });
    for (const lane of this.lanes) {
      const interval =
        lane === "control" ? Math.min(250, this.pollIntervalMs) : this.pollIntervalMs;
      const timer = setInterval(() => {
        void this.drainLane(lane);
      }, interval);
      timer.unref?.();
      this.timers.set(lane, timer);
    }
  }

  public stop(): void {
    this.running = false;
    if (this.unsubscribeEnqueued) {
      this.unsubscribeEnqueued();
      this.unsubscribeEnqueued = null;
    }
    this.pendingNotifyByLane.clear();
    for (const timer of this.notifyTimers.values()) {
      clearTimeout(timer);
    }
    this.notifyTimers.clear();
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
  }

  /**
   * Drain a single lane immediately (useful in deterministic tests and wakeups).
   */
  public async drainLane(lane: OutboxLane): Promise<number> {
    if (this.activeByLane.get(lane)) return 0;
    this.activeByLane.set(lane, true);
    let processed = 0;
    try {
      const batch = this.orchestrator.claimPendingOutbox(lane, 10);
      await Promise.all(
        batch.map(async (effect) => {
          processed++;
          const handler = this.handlers.get(effect.effectType);
          if (!handler) {
            const failRes = this.orchestrator.markOutboxFailed(
              effect.id,
              `No handler registered for effect_type=${effect.effectType}`,
              false,
              1,
              this.baseRetryDelayMs,
            );
            if (failRes.unlockedCheckpointSessionId) {
              this.onCheckpointUnlocked?.(failRes.unlockedCheckpointSessionId);
            }
            return;
          }
          try {
            const res = await handler(effect);
            if (!res?.keepInflight) {
              this.orchestrator.markOutboxDone(effect.id);
            }
          } catch (err) {
            const tagged = err as Partial<OutboxRetryableError> | null;
            const isRunTurn = effect.effectType === "node.run_turn";
            // For side-effecting node.run_turn, ONLY retry errors explicitly tagged `outboxRetryable: true`
            // (deterministic pre-dispatch connection failures where the RPC never reached the node).
            const retryable = isRunTurn
              ? tagged?.outboxRetryable === true
              : tagged?.outboxRetryable !== false;
            const defaultMaxAttempts = isRunTurn
              ? 3
              : lane === "control"
                ? CONTROL_OUTBOX_MAX_ATTEMPTS
                : 5;
            const maxAttempts =
              typeof tagged?.outboxMaxAttempts === "number" && tagged.outboxMaxAttempts > 0
                ? tagged.outboxMaxAttempts
                : defaultMaxAttempts;
            const maxBackoffMs =
              typeof tagged?.outboxMaxBackoffMs === "number" && tagged.outboxMaxBackoffMs > 0
                ? tagged.outboxMaxBackoffMs
                : OUTBOX_MAX_BACKOFF_MS;
            const message = err instanceof Error ? err.message : String(err);
            const failRes = this.orchestrator.markOutboxFailed(
              effect.id,
              message,
              retryable,
              maxAttempts,
              this.baseRetryDelayMs,
              maxBackoffMs,
            );
            if (failRes.unlockedCheckpointSessionId) {
              this.onCheckpointUnlocked?.(failRes.unlockedCheckpointSessionId);
            }
          }
        }),
      );
    } finally {
      this.activeByLane.set(lane, false);
      if (this.running && this.pendingNotifyByLane.get(lane)) {
        this.pendingNotifyByLane.delete(lane);
        setImmediate(() => {
          if (this.running) {
            void this.drainLane(lane);
          }
        });
      }
    }
    return processed;
  }
}
