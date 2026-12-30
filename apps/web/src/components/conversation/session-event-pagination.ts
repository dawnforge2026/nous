import type { DurableEventRecord } from "../../lib/api.js";
import { mergeReloadedSessionEvents } from "../../lib/rollback-ux.js";

/** Default turn-aligned initial page size for SideChat streams (avoids mid-turn slicing). */
export const SIDECHAT_INITIAL_TURNS_LIMIT = 12;
/** Default turn-aligned upward page size for SideChat history pagination. */
export const SIDECHAT_PAGE_TURNS_LIMIT = 12;
/** Event safety cap per turn-aligned SideChat page (Hub drops oldest clipped turn cleanly). */
export const SIDECHAT_MAX_EVENTS_PER_PAGE = 600;
/** Scroll distance from top (px) that triggers automatic upward pagination. */
export const AUTO_LOAD_EARLIER_TOP_PX = 80;
/** Minimum interval (ms) between automatic upward pagination requests. */
export const AUTO_LOAD_EARLIER_COOLDOWN_MS = 650;

export interface SessionEventPageState {
  events: DurableEventRecord[];
  hasMore: boolean;
  loadedEarlier: boolean;
}

export const EMPTY_SESSION_EVENT_PAGE_STATE: SessionEventPageState = {
  events: [],
  hasMore: false,
  loadedEarlier: false,
};

/**
 * Merges a freshly fetched tail/turn-aligned page (initial load or WS/poll refresh)
 * into existing session events WITHOUT wiping previously loaded older history pages
 * and WITHOUT falsely resetting `hasMore` back to `true` after history start was reached.
 */
export function mergeSessionTailPage(
  prev: SessionEventPageState,
  incomingEvents: readonly DurableEventRecord[],
  incomingHasMore: boolean,
): { state: SessionEventPageState; resetLoadedEarlier: boolean } {
  const merged = mergeReloadedSessionEvents(prev.events, incomingEvents, prev.loadedEarlier);
  const nextLoadedEarlier = prev.loadedEarlier && !merged.resetLoadedEarlier;
  const nextHasMore =
    !nextLoadedEarlier || merged.resetLoadedEarlier ? Boolean(incomingHasMore) : prev.hasMore;

  return {
    state: {
      events: merged.events,
      hasMore: nextHasMore,
      loadedEarlier: nextLoadedEarlier,
    },
    resetLoadedEarlier: merged.resetLoadedEarlier,
  };
}

/**
 * Prepends an older page fetched via `beforeSeq` into existing session events.
 * Deduplicates by `seq`, keeps ascending order, marks `loadedEarlier = true`,
 * and guarantees `hasMore` flips to `false` when no older events exist or earliest `seq`
 * did not advance backward.
 */
export function mergePrependedSessionPage(
  prev: SessionEventPageState,
  olderEvents: readonly DurableEventRecord[],
  incomingHasMore: boolean,
): { state: SessionEventPageState; addedCount: number; earliestSeqChanged: boolean } {
  if (olderEvents.length === 0) {
    return {
      state: {
        events: prev.events,
        hasMore: false,
        loadedEarlier: true,
      },
      addedCount: 0,
      earliestSeqChanged: false,
    };
  }

  const prevEarliest = prev.events.length > 0 ? prev.events[0]!.seq : null;
  const bySeq = new Map<number, DurableEventRecord>();
  for (const e of olderEvents) bySeq.set(e.seq, e);
  for (const e of prev.events) bySeq.set(e.seq, e);
  const nextEvents = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const addedCount = Math.max(0, nextEvents.length - prev.events.length);
  const nextEarliest = nextEvents.length > 0 ? nextEvents[0]!.seq : null;
  const earliestSeqChanged =
    prevEarliest === null || (nextEarliest !== null && nextEarliest < prevEarliest);
  const nextHasMore = Boolean(incomingHasMore) && earliestSeqChanged;

  return {
    state: {
      events: nextEvents,
      hasMore: nextHasMore,
      loadedEarlier: true,
    },
    addedCount,
    earliestSeqChanged,
  };
}

/**
 * Merges directly hydrated WS terminal durable events (`assistant_final`, `usage`, `error`,
 * `cancelled`) on top of server-fetched `events` for `targetSessionId`.
 * - Preserves exact array reference when nothing needs merging (zero idle churn).
 * - Deduplicates by `seq` and `eventId`, giving server-fetched records precedence once HTTP catches up.
 * - Ignores hydrated events whose `seq <= maxServerSeq` so rolled-back/superseded turns are never re-injected.
 */
export function mergeHydratedDurableEvents(
  serverEvents: readonly DurableEventRecord[],
  hydratedEvents: readonly DurableEventRecord[] | undefined,
  targetSessionId: string,
): DurableEventRecord[] {
  if (!hydratedEvents || hydratedEvents.length === 0) {
    return serverEvents as DurableEventRecord[];
  }
  const seenSeq = new Set<number>();
  const seenEventId = new Set<string>();
  let maxServerSeq = -1;
  for (const evt of serverEvents) {
    seenSeq.add(evt.seq);
    seenEventId.add(evt.eventId);
    if (evt.seq > maxServerSeq) {
      maxServerSeq = evt.seq;
    }
  }
  const toAddBySeq = new Map<number, DurableEventRecord>();
  const addedEventIds = new Set<string>();
  for (const evt of hydratedEvents) {
    if (evt.sessionId !== targetSessionId) continue;
    if (evt.seq <= maxServerSeq) continue;
    if (seenSeq.has(evt.seq) || seenEventId.has(evt.eventId) || addedEventIds.has(evt.eventId)) {
      continue;
    }
    toAddBySeq.set(evt.seq, evt);
    addedEventIds.add(evt.eventId);
  }
  if (toAddBySeq.size === 0) {
    return serverEvents as DurableEventRecord[];
  }
  return [...serverEvents, ...toAddBySeq.values()].sort((a, b) => a.seq - b.seq);
}

export interface AutoLoadEarlierScrollParams {
  canScroll: boolean;
  scrollTop: number;
  prevScrollTop: number;
  hasScrolledAwayFromTop: boolean;
  hasRecentUpwardUserIntent?: boolean;
  hasMore: boolean;
  loadingInitial: boolean;
  loadingEarlier: boolean;
  isProgrammaticGuardActive: boolean;
  nowMs: number;
  lastAutoLoadAtMs: number;
  topThresholdPx?: number;
  cooldownMs?: number;
}

/**
 * Pure guard for automatic scroll-near-top upward pagination.
 * Prevents runaway top-load cascades on initial mount or downward scrolling while reliably
 * triggering when the user scrolls near the top of a scrollable stream.
 */
export function shouldAutoLoadEarlierOnScroll(params: AutoLoadEarlierScrollParams): boolean {
  const {
    canScroll,
    scrollTop,
    prevScrollTop,
    hasScrolledAwayFromTop,
    hasRecentUpwardUserIntent = false,
    hasMore,
    loadingInitial,
    loadingEarlier,
    isProgrammaticGuardActive,
    nowMs,
    lastAutoLoadAtMs,
    topThresholdPx = AUTO_LOAD_EARLIER_TOP_PX,
    cooldownMs = AUTO_LOAD_EARLIER_COOLDOWN_MS,
  } = params;

  if (!canScroll || !hasMore || loadingInitial || loadingEarlier || isProgrammaticGuardActive) {
    return false;
  }
  if (scrollTop > topThresholdPx) {
    return false;
  }
  if (nowMs - lastAutoLoadAtMs < cooldownMs) {
    return false;
  }
  const movedUpward = scrollTop < prevScrollTop;
  if (!hasScrolledAwayFromTop && !movedUpward && !hasRecentUpwardUserIntent) {
    return false;
  }
  if (scrollTop > prevScrollTop && !hasRecentUpwardUserIntent) {
    return false;
  }
  return true;
}

/**
 * Pure scroll-offset restoration helper when prepending earlier history or prior generations.
 * Never snaps an idle or upward-reading user back to the bottom.
 */
export function computePrependRestoredScrollTop(params: {
  prevScrollHeight: number;
  prevScrollTop: number;
  nextScrollHeight: number;
  stickToBottom: boolean;
  isRunning: boolean;
  userLockedReading: boolean;
  userAtBottom: boolean;
}): number {
  if (
    params.stickToBottom &&
    params.isRunning &&
    !params.userLockedReading &&
    params.userAtBottom
  ) {
    return params.nextScrollHeight;
  }
  const delta = params.nextScrollHeight - params.prevScrollHeight;
  return delta > 0 ? params.prevScrollTop + delta : params.prevScrollTop;
}

/** Returns the earliest positive `seq` from a sorted event list (or `null` when empty). */
export function getEarliestEventSeq(events: readonly DurableEventRecord[]): number | null {
  let minSeq: number | null = null;
  for (let i = 0; i < events.length; i++) {
    const seq = events[i]!.seq;
    if (seq > 0 && (minSeq === null || seq < minSeq)) {
      minSeq = seq;
    }
  }
  return minSeq;
}

/** Returns the latest positive `seq` from an event list (or `0` when empty). */
export function getLatestEventSeq(events: readonly DurableEventRecord[]): number {
  let maxSeq = 0;
  for (let i = 0; i < events.length; i++) {
    const seq = events[i]!.seq;
    if (seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}
