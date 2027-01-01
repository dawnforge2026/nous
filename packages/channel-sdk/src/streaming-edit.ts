export function isSilentNoReplyMarkdown(markdown: string): boolean {
  const trimmed = markdown.trim();
  return trimmed === "NO_REPLY" || trimmed === "`NO_REPLY`";
}

export interface StreamingEditControllerOptions<TPayload> {
  /** Minimum interval (ms) between edits for the same key. `<= 0` disables throttling. */
  throttleMs: number;
  /** Idle TTL (ms) after which finished entries are evicted from memory. `<= 0` disables TTL eviction. */
  stateTtlMs: number;
  /** Hard cap on concurrent tracked entries (minimum 1). */
  maxEntries: number;
  /**
   * Executes the actual platform edit/patch for `key`.
   * Resolving marks the payload's signature as committed (when `getSignature` is configured).
   */
  dispatch: (key: string, payload: TPayload) => Promise<void>;
  /** Optional deduplication signature extractor (e.g. Telegram `lastSignature`). */
  getSignature?: (payload: TPayload) => string;
  /** Optional clock override (defaults to `Date.now`). */
  nowMs?: () => number;
}

interface StreamingEntry<TPayload> {
  lastEditAt: number;
  lastSignature: string | null;
  hasPending: boolean;
  pendingPayload: TPayload | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  version: number;
}

/**
 * Shared bounded, throttled streaming-edit state machine for IM channel adapters
 * (Feishu Card 2.0 PATCH, Telegram `editMessageText`, etc.).
 *
 * Guarantees:
 * - Minimum `throttleMs` interval between non-terminal edits per key with trailing coalescing
 * - Monotonic `version` + `while (state.inFlight)` barrier so terminal/newer edits are never
 *   overwritten by stale trailing timers or slow in-flight requests
 * - Hard `maxEntries` cap evicting idle entries first (falling back to oldest) and clearing timers
 * - Idle TTL eviction with `.unref?.()` so background timers never keep Node alive
 * - Optional signature deduplication (`getSignature` / `isSameAsLast` / `markCommitted`)
 */
export class StreamingEditController<TPayload> {
  private readonly throttleMs: number;
  private readonly stateTtlMs: number;
  private readonly maxEntries: number;
  private readonly dispatch: (key: string, payload: TPayload) => Promise<void>;
  private readonly getSignature?: (payload: TPayload) => string;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, StreamingEntry<TPayload>>();

  constructor(opts: StreamingEditControllerOptions<TPayload>) {
    this.throttleMs = opts.throttleMs;
    this.stateTtlMs = opts.stateTtlMs;
    this.maxEntries = Math.max(1, Math.trunc(opts.maxEntries));
    this.dispatch = opts.dispatch;
    this.getSignature = opts.getSignature;
    this.nowMs = opts.nowMs ?? Date.now;
  }

  public get size(): number {
    return this.entries.size;
  }

  public isSameAsLast(key: string, payload: TPayload): boolean {
    if (!this.getSignature) return false;
    const state = this.entries.get(key);
    if (!state || state.lastSignature === null) return false;
    return state.lastSignature === this.getSignature(payload);
  }

  public markCommitted(key: string, payload: TPayload): void {
    if (!this.getSignature) return;
    const state = this.entries.get(key);
    if (!state) return;
    state.lastSignature = this.getSignature(payload);
  }

  public async enqueue(key: string, payload: TPayload, isTerminal: boolean): Promise<void> {
    let state = this.entries.get(key);
    if (!state) {
      this.enforceCap();
      state = {
        lastEditAt: -Infinity,
        lastSignature: null,
        hasPending: false,
        pendingPayload: undefined,
        timer: null,
        cleanupTimer: null,
        inFlight: null,
        version: 0,
      };
      this.entries.set(key, state);
    }

    if (isTerminal || this.throttleMs <= 0) {
      state.version += 1;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.hasPending = false;
      state.pendingPayload = undefined;
      while (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (this.entries.get(key) !== state) {
        if (!this.entries.has(key)) {
          this.enforceCap();
        }
        this.entries.set(key, state);
      }
      await this.dispatchPayload(key, state, payload, isTerminal);
      return;
    }

    const elapsed = this.nowMs() - state.lastEditAt;
    if (elapsed >= this.throttleMs && !state.timer && !state.inFlight) {
      state.version += 1;
      await this.dispatchPayload(key, state, payload, false);
      return;
    }

    // Coalesce rapid deltas and schedule a single trailing edit after throttleMs
    state.pendingPayload = payload;
    state.hasPending = true;
    if (!state.timer) {
      state.version += 1;
      const scheduledVersion = state.version;
      const waitMs = Math.max(1, this.throttleMs - elapsed);
      state.timer = setTimeout(() => {
        const st = this.entries.get(key);
        if (!st || st !== state) return;
        st.timer = null;
        if (st.hasPending) {
          const latest = st.pendingPayload as TPayload;
          st.hasPending = false;
          st.pendingPayload = undefined;
          void (async () => {
            while (st.inFlight) {
              await st.inFlight.catch(() => undefined);
            }
            if (this.entries.get(key) !== st || st.version !== scheduledVersion) return;
            await this.dispatchPayload(key, st, latest, false);
          })().catch(() => undefined);
        }
      }, waitMs);
      state.timer.unref?.();
    }
  }

  public async flush(key?: string): Promise<void> {
    const keys = key !== undefined ? [key] : [...this.entries.keys()];
    for (const k of keys) {
      const state = this.entries.get(k);
      if (!state) continue;
      state.version += 1;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (state.cleanupTimer) {
        clearTimeout(state.cleanupTimer);
        state.cleanupTimer = null;
      }
      while (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (state.hasPending) {
        const latest = state.pendingPayload as TPayload;
        state.hasPending = false;
        state.pendingPayload = undefined;
        await this.dispatchPayload(k, state, latest, true);
      }
      if (
        this.entries.get(k) === state &&
        !state.timer &&
        !state.inFlight &&
        !state.hasPending
      ) {
        this.entries.delete(k);
      }
    }
  }

  public async stop(): Promise<void> {
    try {
      await this.flush();
    } finally {
      for (const [key, state] of this.entries.entries()) {
        state.version += 1;
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        if (state.cleanupTimer) {
          clearTimeout(state.cleanupTimer);
          state.cleanupTimer = null;
        }
        state.hasPending = false;
        state.pendingPayload = undefined;
        this.entries.delete(key);
      }
    }
  }

  private scheduleEviction(key: string, state: StreamingEntry<TPayload>): void {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
    if (this.stateTtlMs <= 0) return;
    state.cleanupTimer = setTimeout(() => {
      const current = this.entries.get(key);
      if (!current || current !== state) return;
      current.cleanupTimer = null;
      if (!current.timer && !current.inFlight && !current.hasPending) {
        this.entries.delete(key);
      }
    }, this.stateTtlMs);
    state.cleanupTimer.unref?.();
  }

  private enforceCap(): void {
    while (this.entries.size >= this.maxEntries) {
      // Prefer evicting an idle entry first; fall back to oldest entry if all are busy
      let victimKey: string | undefined;
      for (const [key, st] of this.entries.entries()) {
        if (!st.timer && !st.inFlight && !st.hasPending) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = this.entries.keys().next().value;
      }
      if (victimKey === undefined) break;
      const victim = this.entries.get(victimKey);
      if (victim) {
        victim.version += 1;
        if (victim.timer) {
          clearTimeout(victim.timer);
          victim.timer = null;
        }
        if (victim.cleanupTimer) {
          clearTimeout(victim.cleanupTimer);
          victim.cleanupTimer = null;
        }
        victim.hasPending = false;
        victim.pendingPayload = undefined;
      }
      this.entries.delete(victimKey);
    }
  }

  private async dispatchPayload(
    key: string,
    state: StreamingEntry<TPayload>,
    payload: TPayload,
    evictWhenIdle: boolean,
  ): Promise<void> {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }

    const signature = this.getSignature ? this.getSignature(payload) : null;
    if (signature !== null && state.lastSignature === signature) {
      if (
        this.entries.get(key) === state &&
        !state.timer &&
        !state.hasPending &&
        !state.inFlight
      ) {
        if (evictWhenIdle) {
          this.entries.delete(key);
        } else {
          this.scheduleEviction(key, state);
        }
      }
      return;
    }

    state.lastEditAt = this.nowMs();
    let rawPromise: Promise<void>;
    try {
      rawPromise = Promise.resolve(this.dispatch(key, payload));
    } catch (err) {
      rawPromise = Promise.reject(err);
    }
    const p = rawPromise.then(() => {
      if (signature !== null) {
        state.lastSignature = signature;
      }
    });
    state.inFlight = p;
    try {
      await p;
    } finally {
      if (state.inFlight === p) {
        state.inFlight = null;
      }
      if (
        this.entries.get(key) === state &&
        !state.timer &&
        !state.hasPending &&
        !state.inFlight
      ) {
        if (evictWhenIdle) {
          this.entries.delete(key);
        } else {
          this.scheduleEviction(key, state);
        }
      }
    }
  }
}
