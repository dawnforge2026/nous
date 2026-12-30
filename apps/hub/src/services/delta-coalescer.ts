import type { LiveDeltaBroadcast } from "@nous/core-engine";

/**
 * Default server-side ephemeral delta coalescing window (35ms -> <= ~28 frames/sec per active stream),
 * dramatically reducing WebSocket frame churn and E2EE Cloud Relay AEAD + base64 overhead.
 */
export const DEFAULT_DELTA_COALESCE_WINDOW_MS = 35;

/**
 * Bounded per-key UTF-8 buffer cap so large paste/code bursts flush immediately
 * rather than accumulating unbounded memory inside a coalescing window.
 */
export const MAX_COALESCED_DELTA_BYTES = 16 * 1024;

type CoalescableDeltaKind = "text_delta" | "thinking_delta";

export type LiveDeltaWithSubagent = LiveDeltaBroadcast & {
  subagentId?: string;
};

interface BufferedDeltaEntry {
  key: string;
  sessionId: string;
  runId: string;
  subagentId: string;
  kind: CoalescableDeltaKind;
  generation: number;
  event: LiveDeltaWithSubagent;
  bufferedBytes: number;
  timer: NodeJS.Timeout | null;
}

export interface EphemeralDeltaCoalescerOptions {
  /** Coalescing window in ms (default 35ms; set to 0 to disable coalescing and emit immediately). */
  windowMs?: number;
  /** Maximum UTF-8 bytes buffered per key before immediate flush (default 16 KiB). */
  maxBufferBytes?: number;
  /** Downstream sink receiving coalesced ephemeral delta broadcasts. */
  emit: (event: LiveDeltaWithSubagent) => void;
}

function extractSubagentId(evt: LiveDeltaWithSubagent): string {
  if (typeof evt.subagentId === "string" && evt.subagentId.trim().length > 0) {
    return evt.subagentId.trim();
  }
  const deltaSub = (evt.delta as { subagentId?: unknown }).subagentId;
  if (typeof deltaSub === "string" && deltaSub.trim().length > 0) {
    return deltaSub.trim();
  }
  return "";
}

function buildCoalesceKey(
  sessionId: string,
  runId: string,
  subagentId: string,
  kind: CoalescableDeltaKind,
): string {
  return `${sessionId}\0${runId}\0${subagentId}\0${kind}`;
}

/**
 * Bounded server-side ephemeral delta coalescer keyed by `(sessionId, runId, subagentId, kind)`.
 *
 * Ordering guarantees:
 * 1. Coalesces only `text_delta` and `thinking_delta`; all other ephemeral events (`step_usage`,
 *    `native_meta`, `acp_extension`) pass through immediately.
 * 2. Switching between `thinking_delta` and `text_delta` within the same `(sessionId, runId, subagentId)`
 *    flushes the opposite kind first so reasoning chunks always precede answer chunks in causal order.
 * 3. `flushSession(sessionId)` flushes all pending buffers for that session synchronously in insertion
 *    order, and MUST be called before broadcasting any durable event for that session.
 */
export class EphemeralDeltaCoalescer {
  private readonly windowMs: number;
  private readonly maxBufferBytes: number;
  private readonly emit: (event: LiveDeltaWithSubagent) => void;
  private readonly pending = new Map<string, BufferedDeltaEntry>();
  private disposed = false;

  constructor(opts: EphemeralDeltaCoalescerOptions) {
    this.windowMs = Math.max(0, Math.trunc(opts.windowMs ?? DEFAULT_DELTA_COALESCE_WINDOW_MS));
    this.maxBufferBytes = Math.max(
      256,
      Math.trunc(opts.maxBufferBytes ?? MAX_COALESCED_DELTA_BYTES),
    );
    this.emit = opts.emit;
  }

  public get pendingCount(): number {
    return this.pending.size;
  }

  public push(evt: LiveDeltaWithSubagent): void {
    if (this.disposed) return;

    const deltaType = evt.delta.type;
    if (deltaType !== "text_delta" && deltaType !== "thinking_delta") {
      this.emit(evt);
      return;
    }

    if (this.windowMs <= 0) {
      this.emit(evt);
      return;
    }

    const subagentId = extractSubagentId(evt);
    const kind: CoalescableDeltaKind = deltaType;
    const otherKind: CoalescableDeltaKind = kind === "text_delta" ? "thinking_delta" : "text_delta";

    // Preserve strict causal ordering when transitioning between thinking_delta and text_delta
    const otherKey = buildCoalesceKey(evt.sessionId, evt.runId, subagentId, otherKind);
    if (this.pending.has(otherKey)) {
      this.flushKey(otherKey);
    }

    const key = buildCoalesceKey(evt.sessionId, evt.runId, subagentId, kind);
    const existing = this.pending.get(key);
    const chunkText = evt.delta.text;
    const chunkBytes = Buffer.byteLength(chunkText, "utf8");

    if (existing) {
      // Generation fencing: never merge chunks from different generations
      if (existing.generation !== evt.generation) {
        this.flushKey(key);
      } else {
        const mergedText =
          (existing.event.delta.type === "text_delta" ||
          existing.event.delta.type === "thinking_delta"
            ? existing.event.delta.text
            : "") + chunkText;
        existing.event = {
          ...existing.event,
          ...(evt.rootSessionId && !existing.event.rootSessionId
            ? { rootSessionId: evt.rootSessionId }
            : {}),
          ...(subagentId ? { subagentId } : {}),
          delta:
            kind === "text_delta"
              ? { type: "text_delta", text: mergedText }
              : { type: "thinking_delta", text: mergedText },
          timestamp: evt.timestamp,
        };
        existing.bufferedBytes += chunkBytes;
        if (existing.bufferedBytes >= this.maxBufferBytes) {
          this.flushKey(key);
        }
        return;
      }
    }

    if (chunkBytes >= this.maxBufferBytes) {
      this.emit(evt);
      return;
    }

    const entry: BufferedDeltaEntry = {
      key,
      sessionId: evt.sessionId,
      runId: evt.runId,
      subagentId,
      kind,
      generation: evt.generation,
      event: {
        ...evt,
        ...(subagentId ? { subagentId } : {}),
        delta:
          kind === "text_delta"
            ? { type: "text_delta", text: chunkText }
            : { type: "thinking_delta", text: chunkText },
      },
      bufferedBytes: chunkBytes,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      this.flushKey(key);
    }, this.windowMs);
    entry.timer.unref?.();
    this.pending.set(key, entry);
  }

  public flushKey(key: string): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    this.pending.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.emit(entry.event);
    return true;
  }

  /**
   * Synchronously flushes all buffered deltas for `sessionId` in FIFO insertion order.
   * Must be invoked before broadcasting any durable event for `sessionId`.
   */
  public flushSession(sessionId: string): number {
    if (!sessionId || this.pending.size === 0) return 0;
    const keysToFlush: string[] = [];
    for (const [key, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        keysToFlush.push(key);
      }
    }
    let flushed = 0;
    for (const key of keysToFlush) {
      if (this.flushKey(key)) {
        flushed += 1;
      }
    }
    return flushed;
  }

  public flushAll(): number {
    if (this.pending.size === 0) return 0;
    const keys = [...this.pending.keys()];
    let flushed = 0;
    for (const key of keys) {
      if (this.flushKey(key)) {
        flushed += 1;
      }
    }
    return flushed;
  }

  public dispose(): void {
    this.disposed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this.pending.clear();
  }
}
