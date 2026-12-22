import type { OutboxLane } from "@nous/protocol";
import type { CoreOrchestrator, OutboxEffectRow } from "./orchestrator.js";

export type OutboxHandler = (effect: OutboxEffectRow) => Promise<{
  /**
   * Set keepInflight=true for long-running async effects like `node.run_turn` whose completion
   * is later signaled by a `done`/`error` event rather than the initial RPC acknowledgement.
   */
  keepInflight?: boolean;
}>;

export interface OutboxWorkerOptions {
  pollIntervalMs?: number;
  lanes?: OutboxLane[];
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
  private readonly activeByLane = new Map<OutboxLane, boolean>();
  private running = false;
  private readonly pollIntervalMs: number;
  private readonly lanes: OutboxLane[];

  constructor(
    private readonly orchestrator: CoreOrchestrator,
    opts: OutboxWorkerOptions = {},
  ) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 50;
    this.lanes = opts.lanes ?? DEFAULT_LANES;
  }

  public register(effectType: string, handler: OutboxHandler): void {
    this.handlers.set(effectType, handler);
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    for (const lane of this.lanes) {
      const interval = lane === "control" ? Math.min(20, this.pollIntervalMs) : this.pollIntervalMs;
      const timer = setInterval(() => {
        void this.drainLane(lane);
      }, interval);
      timer.unref?.();
      this.timers.set(lane, timer);
    }
  }

  public stop(): void {
    this.running = false;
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
            this.orchestrator.markOutboxFailed(
              effect.id,
              `No handler registered for effect_type=${effect.effectType}`,
              false,
            );
            return;
          }
          try {
            const res = await handler(effect);
            if (!res?.keepInflight) {
              this.orchestrator.markOutboxDone(effect.id);
            }
          } catch (err) {
            const retryable = effect.effectType !== "node.run_turn";
            this.orchestrator.markOutboxFailed(effect.id, String(err), retryable);
          }
        }),
      );
    } finally {
      this.activeByLane.set(lane, false);
    }
    return processed;
  }
}
