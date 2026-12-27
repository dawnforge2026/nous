/**
 * Live streaming output-rate (`~tok/s`), live TTFT, and post-turn pure LLM generation speed
 * helpers for Agent turns.
 *
 * Design invariants:
 * - CJK-aware lightweight token estimator (~1.5 CJK chars/tok, ~4 ASCII/code chars/tok).
 * - 2-second sliding window with EWMA smoothing (intended for ~250ms UI refresh cadence).
 * - Automatic idle hide after >= 1.5s without `text_delta` / `thinking_delta` so tool/command
 *   execution pauses NEVER show a misleading `0 tok/s`.
 * - Post-turn speed strictly divides `outputTokens` by pure LLM `generationMs` (excluding
 *   tool execution, shell waits, and L2 approval wait time).
 */

export const STREAM_RATE_WINDOW_MS = 2_000;
export const STREAM_RATE_IDLE_HIDE_MS = 1_500;
export const STREAM_RATE_REFRESH_MS = 250;
export const STREAM_RATE_EWMA_ALPHA = 0.35;
export const STREAM_RATE_MIN_SPAN_MS = 350;
export const MAX_PLAUSIBLE_TOK_PER_SEC = 5_000;

export interface LiveStreamRateSnapshot {
  /** True only when deltas arrived within `STREAM_RATE_IDLE_HIDE_MS` and rate is positive. */
  active: boolean;
  /** Rounded EWMA tokens/sec when active, otherwise null (hidden during tool/command waits). */
  tokensPerSec: number | null;
  /** Time from turn start to first `text_delta` / `thinking_delta` in ms, if known. */
  ttftMs: number | null;
}

interface StreamSample {
  ts: number;
  tokens: number;
}

interface SessionRateState {
  turnStartedAt: number;
  firstDeltaAt: number | null;
  lastDeltaAt: number | null;
  burstStartAt: number | null;
  samples: StreamSample[];
  ewmaTokPerSec: number | null;
}

const CJK_CHAR_RE =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

/**
 * Lightweight CJK-aware token estimator:
 * - CJK ideographs / Kana / Hangul / fullwidth punctuation: ~1.5 chars / token
 * - ASCII / Latin / code / whitespace: ~4 chars / token
 */
export function estimateDeltaTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (CJK_CHAR_RE.test(ch)) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return cjkChars / 1.5 + otherChars / 4;
}

export class StreamRateTracker {
  private readonly sessions = new Map<string, SessionRateState>();

  public get size(): number {
    return this.sessions.size;
  }

  public recordTurnStart(sessionId: string, startedAt = Date.now()): void {
    this.sessions.set(sessionId, {
      turnStartedAt: startedAt,
      firstDeltaAt: null,
      lastDeltaAt: null,
      burstStartAt: null,
      samples: [],
      ewmaTokPerSec: null,
    });
  }

  public recordDelta(sessionId: string, text: string, now = Date.now()): void {
    const tokens = estimateDeltaTokens(text);
    if (tokens <= 0) return;

    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        turnStartedAt: now,
        firstDeltaAt: null,
        lastDeltaAt: null,
        burstStartAt: null,
        samples: [],
        ewmaTokPerSec: null,
      };
      this.sessions.set(sessionId, state);
    }

    if (state.firstDeltaAt === null) {
      state.firstDeltaAt = now;
    }

    // If resuming after a tool/command pause (>= 1.5s idle), start a fresh burst window
    if (
      state.lastDeltaAt === null ||
      now - state.lastDeltaAt >= STREAM_RATE_IDLE_HIDE_MS
    ) {
      state.burstStartAt = now;
      state.samples = [];
      state.ewmaTokPerSec = null;
    } else if (state.burstStartAt === null) {
      state.burstStartAt = now;
    }

    state.lastDeltaAt = now;
    state.samples.push({ ts: now, tokens });
    this.pruneSamples(state, now);
  }

  public clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  public clearAll(): void {
    this.sessions.clear();
  }

  public pruneSessions(activeIds: ReadonlySet<string>): void {
    for (const sid of this.sessions.keys()) {
      if (!activeIds.has(sid)) {
        this.sessions.delete(sid);
      }
    }
  }

  private pruneSamples(state: SessionRateState, now: number): void {
    const cutoff = now - STREAM_RATE_WINDOW_MS;
    while (state.samples.length > 0 && state.samples[0]!.ts < cutoff) {
      state.samples.shift();
    }
  }

  public snapshot(sessionId: string, now = Date.now()): LiveStreamRateSnapshot | null {
    const state = this.sessions.get(sessionId);
    if (!state || state.lastDeltaAt === null) return null;

    const ttftMs =
      state.firstDeltaAt !== null
        ? Math.max(0, Math.round(state.firstDeltaAt - state.turnStartedAt))
        : null;

    // Critical anti-noise rule: hide live readout during tool/command pauses (>= 1.5s without deltas)
    if (now - state.lastDeltaAt >= STREAM_RATE_IDLE_HIDE_MS) {
      state.ewmaTokPerSec = null;
      state.samples = [];
      state.burstStartAt = null;
      return {
        active: false,
        tokensPerSec: null,
        ttftMs,
      };
    }

    this.pruneSamples(state, now);
    if (state.samples.length === 0) {
      return {
        active: false,
        tokensPerSec: null,
        ttftMs,
      };
    }

    let totalTokens = 0;
    for (const s of state.samples) {
      totalTokens += s.tokens;
    }

    const windowFloor = Math.max(
      state.burstStartAt ?? state.samples[0]!.ts,
      now - STREAM_RATE_WINDOW_MS,
    );
    const spanMs = Math.max(
      STREAM_RATE_MIN_SPAN_MS,
      Math.min(STREAM_RATE_WINDOW_MS, Math.max(0, now - windowFloor)),
    );
    const rawRate = Math.min(MAX_PLAUSIBLE_TOK_PER_SEC, totalTokens / (spanMs / 1000));
    const smoothed =
      state.ewmaTokPerSec === null
        ? rawRate
        : STREAM_RATE_EWMA_ALPHA * rawRate + (1 - STREAM_RATE_EWMA_ALPHA) * state.ewmaTokPerSec;
    state.ewmaTokPerSec = smoothed;

    const rounded = smoothed >= 10 ? Math.round(smoothed) : Number(smoothed.toFixed(1));
    if (!Number.isFinite(rounded) || rounded <= 0) {
      return {
        active: false,
        tokensPerSec: null,
        ttftMs,
      };
    }

    return {
      active: true,
      tokensPerSec: rounded,
      ttftMs,
    };
  }

  public snapshotAll(now = Date.now()): Record<string, LiveStreamRateSnapshot> {
    const out: Record<string, LiveStreamRateSnapshot> = {};
    for (const sid of this.sessions.keys()) {
      const snap = this.snapshot(sid, now);
      if (snap) {
        out[sid] = snap;
      }
    }
    return out;
  }
}

export function areStreamRateSnapshotsEqual(
  a: LiveStreamRateSnapshot | undefined,
  b: LiveStreamRateSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.active === b.active &&
    a.tokensPerSec === b.tokensPerSec &&
    a.ttftMs === b.ttftMs
  );
}

export function areStreamRateMapsEqual(
  a: Record<string, LiveStreamRateSnapshot>,
  b: Record<string, LiveStreamRateSnapshot>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!areStreamRateSnapshotsEqual(a[k], b[k])) return false;
  }
  return true;
}

/**
 * Computes accurate post-turn pure LLM generation throughput (`tok/s`) using ONLY
 * `outputTokens` and active `generationMs` (excluding tool calls & approval waits).
 * Returns `null` when metrics are absent or below the safe guard threshold.
 */
export function computePureGenerationRate(
  outputTokens: number,
  generationMs?: number | null,
): number | null {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  if (
    typeof generationMs !== "number" ||
    !Number.isFinite(generationMs) ||
    generationMs < 50
  ) {
    return null;
  }
  const raw = outputTokens / (generationMs / 1000);
  if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_PLAUSIBLE_TOK_PER_SEC) {
    return null;
  }
  return raw >= 10 ? Math.round(raw) : Number(raw.toFixed(1));
}

export function formatGenerationRate(
  tokensPerSec: number,
  opts?: { approximate?: boolean },
): string {
  const prefix = opts?.approximate ? "~" : "";
  const formatted =
    tokensPerSec >= 10 ? String(Math.round(tokensPerSec)) : tokensPerSec.toFixed(1);
  return `${prefix}${formatted} tok/s`;
}

function formatCompactSeconds(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem.toFixed(1)}s`;
}

/**
 * Builds the hover tooltip breakdown for post-turn usage telemetry:
 * e.g. `首字延迟 1.4s · 纯生成耗时 18.2s · 总耗时 41.5s`.
 * Gracefully omits unavailable fields (including for historical turns).
 */
export function formatTurnSpeedTooltip(opts: {
  ttftMs?: number | null;
  generationMs?: number | null;
  totalDurationMs?: number | null;
}): string | undefined {
  const parts: string[] = [];
  if (typeof opts.ttftMs === "number" && Number.isFinite(opts.ttftMs) && opts.ttftMs >= 0) {
    parts.push(`首字延迟 ${formatCompactSeconds(opts.ttftMs)}`);
  }
  if (
    typeof opts.generationMs === "number" &&
    Number.isFinite(opts.generationMs) &&
    opts.generationMs > 0
  ) {
    parts.push(`纯生成耗时 ${formatCompactSeconds(opts.generationMs)}`);
  }
  if (
    typeof opts.totalDurationMs === "number" &&
    Number.isFinite(opts.totalDurationMs) &&
    opts.totalDurationMs > 0
  ) {
    parts.push(`总耗时 ${formatCompactSeconds(opts.totalDurationMs)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
