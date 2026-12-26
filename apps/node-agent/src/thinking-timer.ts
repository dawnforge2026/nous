export const DEFAULT_MAX_THINKING_CHARS = 16_384;

export interface ThinkingTimerOptions {
  /** Maximum characters buffered for persisted `thinkingText` (default 16,384). */
  maxChars?: number;
  /** Optional clock provider for deterministic unit testing. */
  now?: () => number;
}

export interface FinalizedThinkingSnapshot {
  thinkingText: string;
  thinkingDurationMs: number;
}

/**
 * Tracks contiguous thinking segments across interleaved `[thinking -> tool -> thinking -> text]`
 * turns so `thinkingDurationMs` sums ONLY active thinking spans (`lastDeltaAt - segStartAt`) and
 * NEVER counts intervening tool execution gaps as thinking time.
 */
export class ThinkingTimer {
  private readonly maxChars: number;
  private readonly now: () => number;
  private buffer = "";
  private activeSegmentStartAt: number | null = null;
  private activeSegmentLastDeltaAt: number | null = null;
  private accumulatedMs = 0;
  private hasSeenThinking = false;

  constructor(opts: ThinkingTimerOptions = {}) {
    this.maxChars = Math.max(1, Math.trunc(opts.maxChars ?? DEFAULT_MAX_THINKING_CHARS));
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Records an incoming `thinking_delta` chunk, opening a new contiguous segment if none is active
   * and advancing the active segment's end watermark.
   */
  public onThinkingDelta(text: string, timestamp?: number): void {
    if (!text) return;
    const ts = timestamp ?? this.now();
    this.hasSeenThinking = true;
    if (this.activeSegmentStartAt === null) {
      this.activeSegmentStartAt = ts;
    }
    if (this.activeSegmentLastDeltaAt === null || ts >= this.activeSegmentLastDeltaAt) {
      this.activeSegmentLastDeltaAt = ts;
    }
    if (this.buffer.length < this.maxChars) {
      this.buffer += text.slice(0, this.maxChars - this.buffer.length);
    }
  }

  /**
   * Closes any active contiguous thinking segment (called on `tool_start`, `text_delta`, or `done`)
   * and accumulates `max(0, lastDeltaAt - segStartAt)` into total thinking duration.
   */
  public closeSegment(): void {
    if (this.activeSegmentStartAt !== null && this.activeSegmentLastDeltaAt !== null) {
      this.accumulatedMs += Math.max(0, this.activeSegmentLastDeltaAt - this.activeSegmentStartAt);
    }
    this.activeSegmentStartAt = null;
    this.activeSegmentLastDeltaAt = null;
  }

  /**
   * Dispatches a canonical turn event through the segment state machine (`thinking_delta` opens/extends;
   * `tool_start`, `text_delta`, and `done` close any open segment).
   */
  public observeEvent(event: { type: string; text?: string }, timestamp?: number): void {
    if (event.type === "thinking_delta") {
      if (typeof event.text === "string" && event.text.length > 0) {
        this.onThinkingDelta(event.text, timestamp);
      }
      return;
    }
    if (event.type === "tool_start" || event.type === "text_delta" || event.type === "done") {
      this.closeSegment();
    }
  }

  public get text(): string {
    return this.buffer.trim();
  }

  public get durationMs(): number | undefined {
    if (!this.hasSeenThinking) return undefined;
    const openMs =
      this.activeSegmentStartAt !== null && this.activeSegmentLastDeltaAt !== null
        ? Math.max(0, this.activeSegmentLastDeltaAt - this.activeSegmentStartAt)
        : 0;
    return this.accumulatedMs + openMs;
  }

  public finalize(): FinalizedThinkingSnapshot | null {
    this.closeSegment();
    const trimmed = this.buffer.trim();
    if (!trimmed) return null;
    return {
      thinkingText: trimmed.slice(0, this.maxChars),
      thinkingDurationMs: this.accumulatedMs,
    };
  }
}
