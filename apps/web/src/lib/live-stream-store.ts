import { useCallback, useSyncExternalStore } from "react";
import type { DurableEventRecord, LiveStepUsage, SessionSummary } from "./api.js";
import { isSessionTurnActive } from "./rollback-ux.js";
import type { LiveStreamRateSnapshot } from "./stream-rate.js";

export interface SessionLiveStreamSnapshot {
  readonly liveText: string;
  readonly liveThinking: string;
  readonly liveStepUsage: LiveStepUsage | null;
  readonly liveStreamRate: LiveStreamRateSnapshot | null;
  readonly liveDurableEvents: readonly DurableEventRecord[] | undefined;
  readonly durableEventTick: number;
}

export const EMPTY_SESSION_LIVE_SNAPSHOT: SessionLiveStreamSnapshot = Object.freeze({
  liveText: "",
  liveThinking: "",
  liveStepUsage: null,
  liveStreamRate: null,
  liveDurableEvents: undefined,
  durableEventTick: 0,
});

export interface SessionStreamMetaSnapshot {
  readonly hasLiveContent: boolean;
  readonly liveStepUsage: LiveStepUsage | null;
  readonly liveDurableEvents: readonly DurableEventRecord[] | undefined;
  readonly durableEventTick: number;
}

export const EMPTY_SESSION_STREAM_META: SessionStreamMetaSnapshot = Object.freeze({
  hasLiveContent: false,
  liveStepUsage: null,
  liveDurableEvents: undefined,
  durableEventTick: 0,
});

export const EMPTY_STEP_USAGE_MAP: Readonly<Record<string, LiveStepUsage>> = Object.freeze({});

const DEFAULT_MAX_HYDRATED_DURABLE_EVENTS_PER_SESSION = 24;

function areRateSnapshotsEqual(
  a: LiveStreamRateSnapshot | undefined,
  b: LiveStreamRateSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.active === b.active && a.tokensPerSec === b.tokensPerSec && a.ttftMs === b.ttftMs;
}

function areStepUsagesEqual(
  a: LiveStepUsage | undefined,
  b: LiveStepUsage | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedTokens === b.cachedTokens &&
    a.uncachedInputTokens === b.uncachedInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.currentContextTokens === b.currentContextTokens &&
    a.turnIndex === b.turnIndex &&
    a.stepIndex === b.stepIndex &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * Lightweight external store for high-frequency `/ws/ui` live streaming state
 * (`text_delta`, `thinking_delta`, `step_usage`, EWMA stream rates, and terminal durable hydration).
 *
 * Isolates 60fps streaming updates per `sessionId` via `useSyncExternalStore` so `AppShell`,
 * `CockpitSidebar`, `RightInspector`, `NeedsYouDrawer`, `CockpitModals`, and any idle
 * `SplitSessionPane` stay at 0 re-renders/sec during active token streaming.
 */
export class LiveStreamStore {
  private readonly textBySession = new Map<string, string>();
  private readonly thinkingBySession = new Map<string, string>();
  private readonly stepUsageBySession = new Map<string, LiveStepUsage>();
  private readonly streamRateBySession = new Map<string, LiveStreamRateSnapshot>();
  private readonly durableEventsBySession = new Map<string, DurableEventRecord[]>();
  private readonly durableEventTickBySession = new Map<string, number>();
  private readonly snapshotCache = new Map<string, SessionLiveStreamSnapshot>();
  private readonly metaSnapshotCache = new Map<string, SessionStreamMetaSnapshot>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  private readonly metaListeners = new Map<string, Set<() => void>>();
  private readonly stepUsageListeners = new Set<(changedIds: ReadonlySet<string>) => void>();
  private stepUsageMapCache: Record<string, LiveStepUsage> =
    EMPTY_STEP_USAGE_MAP as Record<string, LiveStepUsage>;

  private rebuildSessionSnapshot(sid: string): void {
    const liveText = this.textBySession.get(sid) ?? "";
    const liveThinking = this.thinkingBySession.get(sid) ?? "";
    const liveStepUsage = this.stepUsageBySession.get(sid) ?? null;
    const liveStreamRate = this.streamRateBySession.get(sid) ?? null;
    const liveDurableEvents = this.durableEventsBySession.get(sid);
    const durableEventTick = this.durableEventTickBySession.get(sid) ?? 0;

    if (
      !liveText &&
      !liveThinking &&
      !liveStepUsage &&
      !liveStreamRate &&
      (!liveDurableEvents || liveDurableEvents.length === 0) &&
      durableEventTick === 0
    ) {
      this.snapshotCache.delete(sid);
    } else {
      this.snapshotCache.set(
        sid,
        Object.freeze({
          liveText,
          liveThinking,
          liveStepUsage,
          liveStreamRate,
          liveDurableEvents,
          durableEventTick,
        }),
      );
    }

    const listeners = this.sessionListeners.get(sid);
    if (listeners && listeners.size > 0) {
      for (const listener of [...listeners]) {
        listener();
      }
    }

    // Notify low-frequency meta subscribers ONLY when boolean live activity, step usage,
    // hydrated durable events, or durable event ticks actually change (0 notifications during 60fps text/thinking deltas).
    const hasLiveContent = Boolean(liveText || liveThinking);
    const prevMeta = this.metaSnapshotCache.get(sid) ?? EMPTY_SESSION_STREAM_META;
    if (
      prevMeta.hasLiveContent !== hasLiveContent ||
      prevMeta.liveStepUsage !== liveStepUsage ||
      prevMeta.liveDurableEvents !== liveDurableEvents ||
      prevMeta.durableEventTick !== durableEventTick
    ) {
      if (
        !hasLiveContent &&
        !liveStepUsage &&
        (!liveDurableEvents || liveDurableEvents.length === 0) &&
        durableEventTick === 0
      ) {
        this.metaSnapshotCache.delete(sid);
      } else {
        this.metaSnapshotCache.set(
          sid,
          Object.freeze({
            hasLiveContent,
            liveStepUsage,
            liveDurableEvents,
            durableEventTick,
          }),
        );
      }
      const mListeners = this.metaListeners.get(sid);
      if (mListeners && mListeners.size > 0) {
        for (const listener of [...mListeners]) {
          listener();
        }
      }
    }
  }

  private rebuildStepUsageMap(changedIds: ReadonlySet<string>): void {
    if (changedIds.size === 0) return;
    if (this.stepUsageBySession.size === 0) {
      this.stepUsageMapCache = EMPTY_STEP_USAGE_MAP as Record<string, LiveStepUsage>;
    } else {
      const next: Record<string, LiveStepUsage> = {};
      for (const [sid, usage] of this.stepUsageBySession.entries()) {
        next[sid] = usage;
      }
      this.stepUsageMapCache = next;
    }
    if (this.stepUsageListeners.size > 0) {
      for (const listener of [...this.stepUsageListeners]) {
        listener(changedIds);
      }
    }
  }

  getSessionSnapshot(sessionId: string | null | undefined): SessionLiveStreamSnapshot {
    if (!sessionId) return EMPTY_SESSION_LIVE_SNAPSHOT;
    return this.snapshotCache.get(sessionId) ?? EMPTY_SESSION_LIVE_SNAPSHOT;
  }

  subscribeSession(sessionId: string, listener: () => void): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const curr = this.sessionListeners.get(sessionId);
      if (!curr) return;
      curr.delete(listener);
      if (curr.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  getSessionMetaSnapshot(sessionId: string | null | undefined): SessionStreamMetaSnapshot {
    if (!sessionId) return EMPTY_SESSION_STREAM_META;
    return this.metaSnapshotCache.get(sessionId) ?? EMPTY_SESSION_STREAM_META;
  }

  subscribeSessionMeta(sessionId: string, listener: () => void): () => void {
    let set = this.metaListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.metaListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const curr = this.metaListeners.get(sessionId);
      if (!curr) return;
      curr.delete(listener);
      if (curr.size === 0) {
        this.metaListeners.delete(sessionId);
      }
    };
  }

  getStepUsageMap(): Record<string, LiveStepUsage> {
    return this.stepUsageMapCache;
  }

  subscribeStepUsage(listener: (changedIds: ReadonlySet<string>) => void): () => void {
    this.stepUsageListeners.add(listener);
    return () => {
      this.stepUsageListeners.delete(listener);
    };
  }

  hasAnyLiveTextOrThinking(): boolean {
    return this.textBySession.size > 0 || this.thinkingBySession.size > 0;
  }

  appendTextBatch(batch: Record<string, string>): void {
    for (const [sid, chunk] of Object.entries(batch)) {
      if (!sid || !chunk) continue;
      this.textBySession.set(sid, (this.textBySession.get(sid) ?? "") + chunk);
      this.rebuildSessionSnapshot(sid);
    }
  }

  appendThinkingBatch(batch: Record<string, string>): void {
    for (const [sid, chunk] of Object.entries(batch)) {
      if (!sid || !chunk) continue;
      this.thinkingBySession.set(sid, (this.thinkingBySession.get(sid) ?? "") + chunk);
      this.rebuildSessionSnapshot(sid);
    }
  }

  setStepUsageBatch(batch: Record<string, LiveStepUsage>): void {
    const changed = new Set<string>();
    for (const [sid, usage] of Object.entries(batch)) {
      if (!sid) continue;
      if (areStepUsagesEqual(this.stepUsageBySession.get(sid), usage)) continue;
      this.stepUsageBySession.set(sid, usage);
      changed.add(sid);
    }
    if (changed.size === 0) return;
    this.rebuildStepUsageMap(changed);
    for (const sid of changed) {
      this.rebuildSessionSnapshot(sid);
    }
  }

  clearStepUsage(sessionId: string): void {
    if (!sessionId || !this.stepUsageBySession.has(sessionId)) return;
    this.stepUsageBySession.delete(sessionId);
    const changed = new Set<string>([sessionId]);
    this.rebuildStepUsageMap(changed);
    this.rebuildSessionSnapshot(sessionId);
  }

  setStreamRates(nextRates: Record<string, LiveStreamRateSnapshot>): void {
    const touched = new Set<string>();
    for (const [sid, prev] of this.streamRateBySession.entries()) {
      if (!(sid in nextRates)) {
        this.streamRateBySession.delete(sid);
        touched.add(sid);
      } else if (!areRateSnapshotsEqual(prev, nextRates[sid])) {
        this.streamRateBySession.set(sid, nextRates[sid]!);
        touched.add(sid);
      }
    }
    for (const [sid, next] of Object.entries(nextRates)) {
      if (!this.streamRateBySession.has(sid)) {
        this.streamRateBySession.set(sid, next);
        touched.add(sid);
      }
    }
    for (const sid of touched) {
      this.rebuildSessionSnapshot(sid);
    }
  }

  clearSessionLiveBuffers(sessionId: string): void {
    if (!sessionId) return;
    const removedText = this.textBySession.delete(sessionId);
    const removedThinking = this.thinkingBySession.delete(sessionId);
    const removedRate = this.streamRateBySession.delete(sessionId);
    if (removedText || removedThinking || removedRate) {
      this.rebuildSessionSnapshot(sessionId);
    }
  }

  appendHydratedDurableEvent(
    record: DurableEventRecord,
    maxPerSession: number = DEFAULT_MAX_HYDRATED_DURABLE_EVENTS_PER_SESSION,
  ): void {
    const sid = record.sessionId;
    if (!sid) return;
    const existing = this.durableEventsBySession.get(sid);
    if (
      existing &&
      existing.some((item) => item.seq === record.seq && item.eventId === record.eventId)
    ) {
      return;
    }
    const deduped = (existing ?? []).filter(
      (item) => item.seq !== record.seq && item.eventId !== record.eventId,
    );
    deduped.push(record);
    deduped.sort((a, b) => a.seq - b.seq);
    const bounded = deduped.length > maxPerSession ? deduped.slice(-maxPerSession) : deduped;
    this.durableEventsBySession.set(sid, bounded);
    this.rebuildSessionSnapshot(sid);
  }

  clearDurableEvents(sessionId: string): void {
    if (!sessionId || !this.durableEventsBySession.has(sessionId)) return;
    this.durableEventsBySession.delete(sessionId);
    this.rebuildSessionSnapshot(sessionId);
  }

  bumpDurableEventTick(sessionId: string): void {
    if (!sessionId) return;
    this.durableEventTickBySession.set(
      sessionId,
      (this.durableEventTickBySession.get(sessionId) ?? 0) + 1,
    );
    this.rebuildSessionSnapshot(sessionId);
  }

  bumpDurableEventTicks(sessionIds: Iterable<string>): void {
    const unique = new Set<string>();
    for (const sid of sessionIds) {
      if (sid) unique.add(sid);
    }
    for (const sid of unique) {
      this.durableEventTickBySession.set(
        sid,
        (this.durableEventTickBySession.get(sid) ?? 0) + 1,
      );
      this.rebuildSessionSnapshot(sid);
    }
  }

  pruneForSessions(nextSessions: readonly SessionSummary[]): void {
    const activeIds = new Set<string>();
    const knownIds = new Set<string>();
    for (const s of nextSessions) {
      knownIds.add(s.id);
      if (isSessionTurnActive(s.status)) {
        activeIds.add(s.id);
      }
    }

    const touched = new Set<string>();
    const changedStepUsage = new Set<string>();

    for (const sid of [...this.textBySession.keys()]) {
      if (!activeIds.has(sid)) {
        this.textBySession.delete(sid);
        touched.add(sid);
      }
    }
    for (const sid of [...this.thinkingBySession.keys()]) {
      if (!activeIds.has(sid)) {
        this.thinkingBySession.delete(sid);
        touched.add(sid);
      }
    }
    for (const sid of [...this.stepUsageBySession.keys()]) {
      if (!activeIds.has(sid)) {
        this.stepUsageBySession.delete(sid);
        touched.add(sid);
        changedStepUsage.add(sid);
      }
    }
    for (const sid of [...this.streamRateBySession.keys()]) {
      if (!activeIds.has(sid)) {
        this.streamRateBySession.delete(sid);
        touched.add(sid);
      }
    }
    for (const sid of [...this.durableEventsBySession.keys()]) {
      if (!knownIds.has(sid)) {
        this.durableEventsBySession.delete(sid);
        touched.add(sid);
      }
    }
    for (const sid of [...this.durableEventTickBySession.keys()]) {
      if (!knownIds.has(sid)) {
        this.durableEventTickBySession.delete(sid);
        touched.add(sid);
      }
    }

    if (changedStepUsage.size > 0) {
      this.rebuildStepUsageMap(changedStepUsage);
    }
    for (const sid of touched) {
      this.rebuildSessionSnapshot(sid);
    }
  }

  clearAll(): void {
    const touched = new Set<string>([
      ...this.textBySession.keys(),
      ...this.thinkingBySession.keys(),
      ...this.stepUsageBySession.keys(),
      ...this.streamRateBySession.keys(),
      ...this.durableEventsBySession.keys(),
      ...this.durableEventTickBySession.keys(),
      ...this.snapshotCache.keys(),
    ]);
    const changedStepUsage = new Set<string>(this.stepUsageBySession.keys());

    this.textBySession.clear();
    this.thinkingBySession.clear();
    this.stepUsageBySession.clear();
    this.streamRateBySession.clear();
    this.durableEventsBySession.clear();
    this.durableEventTickBySession.clear();
    this.snapshotCache.clear();
    this.metaSnapshotCache.clear();

    if (changedStepUsage.size > 0) {
      this.rebuildStepUsageMap(changedStepUsage);
    }
    for (const sid of touched) {
      const listeners = this.sessionListeners.get(sid);
      if (listeners && listeners.size > 0) {
        for (const listener of [...listeners]) {
          listener();
        }
      }
      const mListeners = this.metaListeners.get(sid);
      if (mListeners && mListeners.size > 0) {
        for (const listener of [...mListeners]) {
          listener();
        }
      }
    }
  }
}

export function createLiveStreamStore(): LiveStreamStore {
  return new LiveStreamStore();
}

export const liveStreamStore = createLiveStreamStore();

const NOOP_SUBSCRIBE = () => () => undefined;

/**
 * Subscribes strictly to live streaming state for a single `sessionId`.
 * Deltas for any other session trigger 0 notifications and 0 re-renders.
 */
export function useSessionLiveStream(
  sessionId: string | null | undefined,
  store: LiveStreamStore = liveStreamStore,
): SessionLiveStreamSnapshot {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!sessionId) return () => undefined;
      return store.subscribeSession(sessionId, onStoreChange);
    },
    [sessionId, store],
  );

  const getSnapshot = useCallback(
    () => store.getSessionSnapshot(sessionId),
    [sessionId, store],
  );

  return useSyncExternalStore(
    sessionId ? subscribe : NOOP_SUBSCRIBE,
    getSnapshot,
    () => EMPTY_SESSION_LIVE_SNAPSHOT,
  );
}

/**
 * Low-frequency metadata selector for `ConversationStage` / `useConversationStream`:
 * re-renders ONLY when `hasLiveContent` flips (`false <-> true`), `liveStepUsage` updates,
 * or hydrated terminal `liveDurableEvents` arrive — stays at 0 re-renders during 60fps token deltas.
 */
export function useSessionStreamMeta(
  sessionId: string | null | undefined,
  store: LiveStreamStore = liveStreamStore,
): SessionStreamMetaSnapshot {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!sessionId) return () => undefined;
      return store.subscribeSessionMeta(sessionId, onStoreChange);
    },
    [sessionId, store],
  );

  const getSnapshot = useCallback(
    () => store.getSessionMetaSnapshot(sessionId),
    [sessionId, store],
  );

  return useSyncExternalStore(
    sessionId ? subscribe : NOOP_SUBSCRIBE,
    getSnapshot,
    () => EMPTY_SESSION_STREAM_META,
  );
}

/**
 * Subscribes to `step_usage` updates for the Inspector Collaboration Trace tab ONLY while
 * `enabled` is true (and optionally filtered to `sessionIds` present in the trace).
 */
export function useLiveStepUsageMap(
  enabled: boolean,
  sessionIds?: ReadonlySet<string> | null,
  store: LiveStreamStore = liveStreamStore,
): Record<string, LiveStepUsage> {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => undefined;
      return store.subscribeStepUsage((changedIds) => {
        if (!sessionIds || sessionIds.size === 0) {
          onStoreChange();
          return;
        }
        for (const sid of changedIds) {
          if (sessionIds.has(sid)) {
            onStoreChange();
            return;
          }
        }
      });
    },
    [enabled, sessionIds, store],
  );

  const getSnapshot = useCallback(
    () => (enabled ? store.getStepUsageMap() : (EMPTY_STEP_USAGE_MAP as Record<string, LiveStepUsage>)),
    [enabled, store],
  );

  return useSyncExternalStore(
    enabled ? subscribe : NOOP_SUBSCRIBE,
    getSnapshot,
    () => EMPTY_STEP_USAGE_MAP as Record<string, LiveStepUsage>,
  );
}
