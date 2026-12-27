/**
 * Tracks pure LLM generation time (`generationMs`) and time-to-first-token (`ttftMs`)
 * across multi-step agent turns, strictly excluding tool execution, shell waits, and
 * L2 approval wait windows.
 */
export interface GenerationTimingResult {
  generationMs?: number;
  ttftMs?: number;
}

const SINGLE_CHUNK_TAIL_CAP_MS = 250;
const MULTI_CHUNK_TAIL_CAP_MS = 150;

export class GenerationPhaseTimer {
  private readonly dispatchedAt: number;
  private firstTokenAt: number | null = null;
  private activeBurstStartAt: number | null = null;
  private lastTokenAt: number | null = null;
  private accumulatedMs = 0;

  constructor(dispatchedAt = Date.now()) {
    this.dispatchedAt = dispatchedAt;
  }

  /**
   * Records arrival of a non-empty `thinking_delta` or `text_delta` chunk.
   */
  public onTokenDelta(now = Date.now()): void {
    const ts = Math.max(this.dispatchedAt, now);
    if (this.firstTokenAt === null) {
      this.firstTokenAt = ts;
    }
    if (this.activeBurstStartAt === null) {
      this.activeBurstStartAt = ts;
    }
    if (this.lastTokenAt === null || ts >= this.lastTokenAt) {
      this.lastTokenAt = ts;
    }
  }

  /**
   * Closes the active generation burst when a non-generation phase begins
   * (e.g., tool call execution or L2 approval prompt wait).
   */
  public pauseForExternalWait(now = Date.now()): void {
    this.closeBurst(now);
  }

  private closeBurst(now: number): void {
    if (this.activeBurstStartAt === null || this.lastTokenAt === null) {
      this.activeBurstStartAt = null;
      this.lastTokenAt = null;
      return;
    }
    const ts = Math.max(this.lastTokenAt, now);
    const span = this.lastTokenAt - this.activeBurstStartAt;
    if (span > 0) {
      const tail = Math.min(Math.max(0, ts - this.lastTokenAt), MULTI_CHUNK_TAIL_CAP_MS);
      this.accumulatedMs += span + tail;
    } else {
      // Single-chunk burst: bound contribution so brief turns stay meaningful without counting wait time
      const tail = Math.min(Math.max(0, ts - this.activeBurstStartAt), SINGLE_CHUNK_TAIL_CAP_MS);
      this.accumulatedMs += Math.max(1, tail);
    }
    this.activeBurstStartAt = null;
    this.lastTokenAt = null;
  }

  /**
   * Finalizes the turn and returns pure LLM `generationMs` and `ttftMs` (if any token streamed).
   */
  public finish(now = Date.now()): GenerationTimingResult {
    this.closeBurst(now);
    const ttftMs =
      this.firstTokenAt !== null
        ? Math.max(0, Math.round(this.firstTokenAt - this.dispatchedAt))
        : undefined;
    const generationMs =
      this.accumulatedMs > 0 ? Math.max(1, Math.round(this.accumulatedMs)) : undefined;
    return {
      ...(generationMs !== undefined ? { generationMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
    };
  }
}
