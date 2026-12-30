import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  fetchSessionEvents,
  fetchSessionHydrate,
  fetchSessionRolloverChain,
  HubApiError,
  type DurableEventRecord,
  type LiveStepUsage,
  type RolloverChainGeneration,
  type RolloverChainResponse,
  type SessionSummary,
  type SubagentSummaryRecord,
  type TokenQuadrant,
} from "../../lib/api.js";
import {
  buildConversationTimeline,
  isNoticeOnlyTurn,
  reuseUnchangedHistoricalTurns,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
import {
  computeContextWaterLevel,
  formatRolloverBadge,
} from "../../lib/rollover-chains.js";
import {
  isSessionTurnActive,
  mergeReloadedSessionEvents,
} from "../../lib/rollback-ux.js";
import {
  captureScrollAnchorFromContainer,
  computeRestoredScrollTop,
  getCachedSessionEvents,
  getSavedSessionScrollPosition,
  saveSessionScrollPosition,
  setCachedSessionEvents,
  type SessionScrollSnapshot,
} from "../../lib/conversation-session-cache.js";
import { useSessionStreamMeta } from "../../lib/live-stream-store.js";
import type { LiveStreamRateSnapshot } from "../../lib/stream-rate.js";
import { toggleTurnBookmark, useSessionBookmarks } from "../../lib/turn-bookmarks.js";
import {
  JUMP_TO_SESSION_TURN_EVENT,
  publishSessionTimelineEvents,
  type JumpToSessionTurnDetail,
} from "../inspector/deliverables-extractor.js";
import { dispatchSessionNativeMetaEvent } from "./useSessionNativeCapabilities.js";
import { dispatchSessionQueueUpdatedEvent } from "./useSessionQueue.js";
import type { RolloverChainInfo } from "./ConversationHeader.js";
import { TURN_WINDOW_INITIAL_COUNT } from "./ConversationStreamList.js";
import {
  evaluateLiveRolloverEvent,
  filterDelegationChildSessions,
  formatShortHM,
  resolveSessionPropSyncAction,
  shouldReloadConversationEvents,
  type InPlaceRolloverTransition,
  type LiveRolloverEvent,
  type LoadedPriorSegment,
} from "./helpers.js";

export interface UseConversationStreamParams {
  hubUrl: string;
  session: SessionSummary;
  childSessions: SessionSummary[];
  /** Optional explicit override (when omitted, subscribed per-session from `liveStreamStore`). */
  liveText?: string;
  /** Optional explicit override (when omitted, subscribed per-session from `liveStreamStore`). */
  liveThinking?: string;
  /** Optional terminal durable events hydrated directly from `/ws/ui` before HTTP catch-up resolves. */
  liveDurableEvents?: readonly DurableEventRecord[];
  eventTick: number;
  lastEventSessionId?: string | null;
  reconnectTick?: number;
  highlightTurnIndex?: number | null;
  rolloverSegments?: SessionSummary[];
  liveStepUsage?: LiveStepUsage | null;
  liveStreamRate?: LiveStreamRateSnapshot | null;
  liveRolloverEvent?: LiveRolloverEvent | null;
  onConsumeLiveRollover?: () => void;
  onSeamlessSessionRollover?: (
    nextSessionId: string,
    prevSessionId: string,
    meta?: {
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
    },
  ) => void;
  onClearHighlightTurn?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
  onCleanSessionResetRef: { current: () => void };
}

/**
 * Resolves the authoritative start timestamp (epoch ms) for a running turn's elapsed stopwatch
 * so switching tabs, switching sessions, or refreshing the browser preserves continuous elapsed time
 * matching the final persisted `turnDurationMs` (`assistantFinal.createdAt - userEvent.createdAt`).
 */
export function resolveRunningTurnStartMs(params: {
  isRunning: boolean;
  serverActiveTurnStartedAt?: number | null;
  sessionActiveTurnStartedAt?: number | null;
  lastTurn?: Pick<
    ConversationTurn,
    "userEvent" | "childReports" | "assistantFinal" | "error" | "cancelled"
  > | null;
  optimisticCreatedAt?: number | null;
  fallbackAnchorMs?: number | null;
  now?: number;
}): number | null {
  if (!params.isRunning) return null;
  if (
    typeof params.serverActiveTurnStartedAt === "number" &&
    Number.isFinite(params.serverActiveTurnStartedAt) &&
    params.serverActiveTurnStartedAt > 0
  ) {
    return params.serverActiveTurnStartedAt;
  }
  if (
    typeof params.sessionActiveTurnStartedAt === "number" &&
    Number.isFinite(params.sessionActiveTurnStartedAt) &&
    params.sessionActiveTurnStartedAt > 0
  ) {
    return params.sessionActiveTurnStartedAt;
  }
  const lt = params.lastTurn;
  if (lt && !lt.assistantFinal && !lt.error && !lt.cancelled) {
    if (lt.userEvent?.createdAt && lt.userEvent.createdAt > 0) {
      return lt.userEvent.createdAt;
    }
    const firstReportTs = lt.childReports?.[0]?.createdAt;
    if (firstReportTs && firstReportTs > 0) {
      return firstReportTs;
    }
  }
  if (
    typeof params.optimisticCreatedAt === "number" &&
    Number.isFinite(params.optimisticCreatedAt) &&
    params.optimisticCreatedAt > 0
  ) {
    return params.optimisticCreatedAt;
  }
  return params.fallbackAnchorMs ?? params.now ?? Date.now();
}

/**
 * Merges Hub's replayed in-memory `liveThinking` snapshot with subsequent live WS `thinking_delta`
 * chunks without duplicating overlapping text across view switches or WS reconnects.
 */
export function mergeLiveThinkingSnapshot(replayed: string, liveFromWs: string): string {
  if (!replayed) return liveFromWs;
  if (!liveFromWs) return replayed;
  if (liveFromWs.startsWith(replayed) || liveFromWs.includes(replayed)) return liveFromWs;
  if (replayed.startsWith(liveFromWs) || replayed.endsWith(liveFromWs)) return replayed;
  const maxOverlap = Math.min(replayed.length, liveFromWs.length, 4096);
  for (let len = maxOverlap; len > 0; len--) {
    if (replayed.endsWith(liveFromWs.slice(0, len))) {
      return replayed + liveFromWs.slice(len);
    }
  }
  return `${replayed}${liveFromWs}`;
}

export const USER_SCROLL_INTENT_UNLOCK_WINDOW_MS = 1500;
export const PROGRAMMATIC_SCROLL_GUARD_MS = 280;
export const SCROLL_SNAPSHOT_PERSIST_DEBOUNCE_MS = 120;
export const SELECTION_ANCHOR_LOCK_MS = 450;
export const PIN_SELECTION_SCROLL_ANCHOR_EVENT = "nous:pin-selection-scroll-anchor";

export interface SelectionScrollAnchorDetail {
  sessionId: string;
  range: Range | null;
  blockElement: HTMLElement | null;
  viewportOffsetPx: number;
}

export function dispatchPinSelectionScrollAnchor(detail: SelectionScrollAnchorDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SelectionScrollAnchorDetail>(PIN_SELECTION_SCROLL_ANCHOR_EVENT, { detail }),
  );
}

export interface VisibleBlockScrollAnchor {
  element: HTMLElement;
  viewportOffsetPx: number;
}

const READING_ANCHOR_BLOCK_SELECTOR =
  "[data-turn-index] p, [data-turn-index] li, [data-turn-index] pre, [data-turn-index] blockquote, [data-turn-index] table, [data-turn-index] h1, [data-turn-index] h2, [data-turn-index] h3, [data-turn-index] h4, [data-turn-index] h5, [data-turn-index] h6";

/**
 * Captures the first visible content block inside `.nous-stage-scroll` (falling back to the
 * first visible `.nous-turn-item` / `[data-turn-index]`) and its Y offset relative to the
 * scroll container top. Used for horizontal-reflow reading-anchor compensation while keeping
 * `overflow-anchor: none` intact.
 */
export function captureVisibleReadingBlockAnchor(
  container: HTMLElement,
): VisibleBlockScrollAnchor | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) return null;

  const findFirstVisible = (nodes: NodeListOf<HTMLElement>): VisibleBlockScrollAnchor | null => {
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom > containerRect.top + 8 && rect.top < containerRect.bottom) {
        return {
          element: el,
          viewportOffsetPx: rect.top - containerRect.top,
        };
      }
    }
    return null;
  };

  const fineBlock = findFirstVisible(
    container.querySelectorAll<HTMLElement>(READING_ANCHOR_BLOCK_SELECTOR),
  );
  if (fineBlock) return fineBlock;

  return findFirstVisible(container.querySelectorAll<HTMLElement>(".nous-turn-item, [data-turn-index]"));
}

/**
 * Pure scroll-top compensation helper that keeps an anchored block or text selection at its
 * target viewport Y offset after horizontal reflow (e.g., opening/resizing RightInspector).
 * When `clampToComfortBand` is true (selection anchor), clamps the desired viewport Y into
 * `[15%, 75%]` of `containerClientHeight` so the quoted passage stays comfortably readable.
 */
export function computeAnchorCompensationScrollTop(params: {
  currentTopRelativeToContainer: number;
  targetOffsetPx: number;
  containerClientHeight: number;
  currentScrollTop: number;
  maxScrollTop?: number;
  clampToComfortBand?: boolean;
}): number {
  const {
    currentTopRelativeToContainer,
    targetOffsetPx,
    containerClientHeight,
    currentScrollTop,
    maxScrollTop,
    clampToComfortBand = false,
  } = params;
  let desiredOffset = targetOffsetPx;
  if (clampToComfortBand && containerClientHeight > 0) {
    const minY = containerClientHeight * 0.15;
    const maxY = containerClientHeight * 0.75;
    desiredOffset = Math.min(Math.max(desiredOffset, minY), maxY);
  }
  const drift = currentTopRelativeToContainer - desiredOffset;
  const rawNext = Math.max(0, currentScrollTop + drift);
  if (typeof maxScrollTop === "number" && Number.isFinite(maxScrollTop) && maxScrollTop >= 0) {
    return Math.min(rawNext, maxScrollTop);
  }
  return rawNext;
}

function measureSelectionAnchorTopRelativeToContainer(
  container: HTMLElement,
  anchor: { range: Range | null; blockElement: HTMLElement | null },
): number | null {
  const containerRect = container.getBoundingClientRect();
  if (anchor.range) {
    try {
      const startNode = anchor.range.startContainer;
      if (container.contains(startNode)) {
        const rangeRect = anchor.range.getBoundingClientRect();
        if (rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)) {
          return rangeRect.top - containerRect.top;
        }
      }
    } catch {
      // Fall back to enclosing block element if range became invalid
    }
  }
  if (anchor.blockElement && container.contains(anchor.blockElement)) {
    const blockRect = anchor.blockElement.getBoundingClientRect();
    if (blockRect && blockRect.height > 0) {
      return blockRect.top - containerRect.top;
    }
  }
  return null;
}

export interface ResolveScrollLockStateOnScrollParams {
  distanceFromBottom: number;
  prevUserLockedReading: boolean;
  nowMs: number;
  lastUserScrollIntentAtMs: number;
  unlockWindowMs?: number;
  /** Positive viewport shrink (prevClientHeight - nextClientHeight) when composer/dock grew before ResizeObserver ran. */
  clientHeightShrinkDelta?: number;
  /** Previous pinned-at-bottom state paired with `clientHeightShrinkDelta` to avoid false reading lock on composer growth. */
  prevUserAtBottom?: boolean;
  /** True while a programmatic bottom-pin (e.g. send/steer/initial placement) is settling before DOM height finishes expanding. */
  isProgrammaticScrollGuardActive?: boolean;
  /**
   * True when the scroll event coincided with a DOM/layout height shift or active send/streaming turn.
   * When false (idle static document where `scrollHeight` and `clientHeight` are unchanged), a
   * programmatic or accessibility scroll away from the bottom cleanly engages `userLockedReading`.
   */
  isLayoutOrActiveTurnShift?: boolean;
}

/**
 * Pure scroll-lock transition helper for `handleContainerScroll`.
 * Guarantees that a spontaneous browser/WKWebView layout shift or scroll spike near the bottom
 * NEVER unlocks `userLockedReading` unless an explicit user scroll intent occurred recently,
 * that a resize-driven shrink while pinned at bottom does not falsely lock reading,
 * and that DOM growth during a programmatic bottom-pin (e.g. tall optimistic user bubble or
 * attachment preview) NEVER falsely trips `userLockedReading`.
 */
export function resolveScrollLockStateOnScroll(
  params: ResolveScrollLockStateOnScrollParams,
): { userAtBottom: boolean; userLockedReading: boolean } {
  const {
    distanceFromBottom,
    prevUserLockedReading,
    nowMs,
    lastUserScrollIntentAtMs,
    unlockWindowMs = USER_SCROLL_INTENT_UNLOCK_WINDOW_MS,
    clientHeightShrinkDelta = 0,
    prevUserAtBottom = false,
    isProgrammaticScrollGuardActive = false,
    isLayoutOrActiveTurnShift = true,
  } = params;

  const hasRecentUserIntent =
    lastUserScrollIntentAtMs > 0 &&
    nowMs >= lastUserScrollIntentAtMs &&
    nowMs - lastUserScrollIntentAtMs <= unlockWindowMs;

  if (isProgrammaticScrollGuardActive && prevUserAtBottom && !prevUserLockedReading) {
    return { userAtBottom: true, userLockedReading: false };
  }

  if (
    prevUserAtBottom &&
    !prevUserLockedReading &&
    clientHeightShrinkDelta > 0 &&
    distanceFromBottom - clientHeightShrinkDelta < 72
  ) {
    return { userAtBottom: true, userLockedReading: false };
  }

  const atBottom = distanceFromBottom < 72;
  if (!atBottom) {
    // Non-gesture DOM/layout shifts (e.g. optimistic -> persisted TurnBlock swap clamping scrollTop
    // in WKWebView/Chromium after PROGRAMMATIC_SCROLL_GUARD_MS expires) MUST NEVER lock reading
    // while the user was pinned at bottom with zero recent user scroll intent.
    if (
      isLayoutOrActiveTurnShift &&
      prevUserAtBottom &&
      !prevUserLockedReading &&
      !hasRecentUserIntent
    ) {
      return { userAtBottom: true, userLockedReading: false };
    }
    return { userAtBottom: false, userLockedReading: true };
  }
  if (!prevUserLockedReading) {
    return { userAtBottom: true, userLockedReading: false };
  }
  if (distanceFromBottom < 36 && hasRecentUserIntent) {
    return { userAtBottom: true, userLockedReading: false };
  }
  return { userAtBottom: false, userLockedReading: true };
}

export interface ResolveResizeScrollAdjustmentParams {
  prevClientHeight: number;
  nextClientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  userAtBottom: boolean;
  userLockedReading: boolean;
}

export interface ResizeScrollAdjustment {
  shouldPinToBottom: boolean;
  nextScrollTop: number | null;
  nextUserAtBottom: boolean;
  nextUserLockedReading: boolean;
}

/**
 * Pure ResizeObserver bottom-anchor compensation helper for `.nous-stage-scroll`.
 * - When pinned at bottom (`userAtBottom && !userLockedReading`), keeps the viewport pinned to
 *   `scrollHeight` so composer/dock growth never shifts bottom messages upward or triggers
 *   false reading lock / scroll-to-bottom button.
 * - When reading history (`userLockedReading` or `!userAtBottom`), NEVER modifies `scrollTop`
 *   and preserves `userLockedReading` untouched.
 */
export function resolveResizeScrollAdjustment(
  params: ResolveResizeScrollAdjustmentParams,
): ResizeScrollAdjustment {
  const {
    prevClientHeight,
    nextClientHeight,
    scrollHeight,
    userAtBottom,
    userLockedReading,
  } = params;

  if (prevClientHeight <= 0 || nextClientHeight <= 0 || prevClientHeight === nextClientHeight) {
    return {
      shouldPinToBottom: false,
      nextScrollTop: null,
      nextUserAtBottom: userAtBottom,
      nextUserLockedReading: userLockedReading,
    };
  }

  if (userLockedReading || !userAtBottom) {
    return {
      shouldPinToBottom: false,
      nextScrollTop: null,
      nextUserAtBottom: false,
      nextUserLockedReading: userLockedReading,
    };
  }

  const canScroll = scrollHeight > nextClientHeight;
  return {
    shouldPinToBottom: canScroll,
    nextScrollTop: canScroll ? scrollHeight : null,
    nextUserAtBottom: true,
    nextUserLockedReading: false,
  };
}

export interface ScrollStateOnUserSubmit {
  userAtBottom: boolean;
  userLockedReading: boolean;
  showScrollBottomBtn: boolean;
  shouldScrollToBottom: boolean;
}

/**
 * Pure state transition when the user explicitly submits a message, quick reply, or live steer.
 * Always clears `userLockedReading` and pins the viewport to the bottom so the user immediately
 * sees their newly submitted message / steer pill and incoming assistant response.
 */
export function resolveScrollStateOnUserSubmit(): ScrollStateOnUserSubmit {
  return {
    userAtBottom: true,
    userLockedReading: false,
    showScrollBottomBtn: false,
    shouldScrollToBottom: true,
  };
}

/**
 * Pure scroll-follow guard preventing spontaneous scroll jumps on idle sessions
 * or while the user is actively reading earlier turns.
 */
export function shouldAutoFollowScroll(params: {
  isRunning: boolean;
  hasLiveText: boolean;
  hasLiveThinking: boolean;
  hasOptimisticMsg: boolean;
  userAtBottom: boolean;
  userLockedReading: boolean;
}): boolean {
  if (!params.isRunning && !params.hasOptimisticMsg) {
    return false;
  }
  if (!params.isRunning && !params.hasLiveText && !params.hasLiveThinking && !params.hasOptimisticMsg) {
    return false;
  }
  if (params.userLockedReading || !params.userAtBottom) {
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
  if (params.stickToBottom && params.isRunning && !params.userLockedReading && params.userAtBottom) {
    return params.nextScrollHeight;
  }
  const delta = params.nextScrollHeight - params.prevScrollHeight;
  return delta > 0 ? params.prevScrollTop + delta : params.prevScrollTop;
}

export interface RetainedLiveSnapshot {
  sessionId: string;
  turnIndex: number | null;
  text: string;
  thinking: string;
}

/**
 * Merges directly hydrated WS terminal durable events (`assistant_final`, `usage`, `error`,
 * `cancelled`) on top of server-fetched `events` for `activeStreamSessionId`.
 * - Preserves exact array reference when nothing needs merging (zero idle churn).
 * - Deduplicates by `seq` and `eventId`, giving server-fetched records precedence once HTTP catches up.
 * - Ignores hydrated events whose `seq <= maxServerSeq` so rolled-back/superseded turns are never re-injected.
 */
export function mergeHydratedDurableEvents(
  serverEvents: readonly DurableEventRecord[],
  hydratedEvents: readonly DurableEventRecord[] | undefined,
  activeStreamSessionId: string,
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
    if (evt.sessionId !== activeStreamSessionId) continue;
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

export interface TurnSettlementSnapshot {
  sessionId: string;
  turnIndex: number | null;
  settled: boolean;
  wasActive: boolean;
}

/**
 * Pure transition guard determining whether the viewport should execute ONE final
 * bottom-pin (`scrollTop = scrollHeight`) when the active turn transitions from
 * unsettled -> settled (`assistantFinal`, `error`, or `cancelled`), even after
 * `isRunning` has already flipped `false`. Strictly returns `false` when the user
 * is reading history (`userLockedReading`) or scrolled away from the bottom.
 */
export function shouldPinBottomOnTurnSettlement(params: {
  loadingEvents: boolean;
  prev: TurnSettlementSnapshot | null;
  activeStreamSessionId: string;
  currentTurnIndex: number | null;
  currentSettled: boolean;
  userAtBottom: boolean;
  userLockedReading: boolean;
}): boolean {
  const {
    loadingEvents,
    prev,
    activeStreamSessionId,
    currentTurnIndex,
    currentSettled,
    userAtBottom,
    userLockedReading,
  } = params;
  if (loadingEvents || !currentSettled || !prev) return false;
  if (prev.sessionId !== activeStreamSessionId) return false;
  if (userLockedReading || !userAtBottom) return false;
  if (prev.turnIndex === currentTurnIndex && !prev.settled) {
    return true;
  }
  if (prev.wasActive && currentTurnIndex !== null && currentTurnIndex !== prev.turnIndex) {
    return true;
  }
  return false;
}

/**
 * Resolves the effective live streaming text/thinking during the async handoff window
 * between WS `assistant_final` clearing live buffers and `fetchSessionEvents` hydrating
 * the durable `turn.assistantFinal`.
 *
 * `text` and `thinking` retention are completely independent:
 * - Non-empty `liveThinking` / `replayedLiveThinking` NEVER suppresses `retained.text`.
 * - Non-empty `liveText` NEVER suppresses `retained.thinking`.
 */
export function resolveRetainedLiveBuffers(params: {
  activeStreamSessionId: string;
  lastTurn: Pick<
    ConversationTurn,
    "turnIndex" | "assistantFinal" | "error" | "cancelled"
  > | null;
  hasOptimisticMsg: boolean;
  liveText: string;
  liveThinking: string;
  retained: RetainedLiveSnapshot | null;
}): { effectiveLiveText: string; effectiveLiveThinking: string; shouldClearRetained: boolean } {
  const {
    activeStreamSessionId,
    lastTurn,
    hasOptimisticMsg,
    liveText,
    liveThinking,
    retained,
  } = params;

  const isTurnSettled = Boolean(
    lastTurn && (lastTurn.assistantFinal || lastTurn.error || lastTurn.cancelled),
  );
  const currentTurnIdx = lastTurn ? lastTurn.turnIndex : null;
  const sameSession = Boolean(retained && retained.sessionId === activeStreamSessionId);
  const turnAdvanced = Boolean(
    retained &&
      retained.turnIndex !== null &&
      currentTurnIdx !== null &&
      currentTurnIdx !== retained.turnIndex,
  );

  const canUseRetained = Boolean(
    retained && sameSession && !hasOptimisticMsg && !isTurnSettled && !turnAdvanced,
  );
  const shouldClearRetained = Boolean(
    retained && (!sameSession || hasOptimisticMsg || isTurnSettled || turnAdvanced),
  );

  return {
    effectiveLiveText: liveText || (canUseRetained ? retained!.text : ""),
    effectiveLiveThinking: liveThinking || (canUseRetained ? retained!.thinking : ""),
    shouldClearRetained,
  };
}

export interface OptimisticUserMessage {
  text: string;
  createdAt: number;
  clientMessageId?: string;
}

/**
 * Deterministic optimistic-message deduplication against durable `user_msg` events.
 * Prefers exact `clientMessageId` match (Wave 1A echo); falls back to trimmed text match
 * strictly when `clientMessageId` is absent or the server did not echo any `clientMessageId`
 * (backward compatibility with older Hubs).
 */
export function shouldClearOptimisticMessage(
  curr: OptimisticUserMessage,
  incomingEvents: readonly DurableEventRecord[],
): boolean {
  if (curr.clientMessageId) {
    let serverEchoedAnyCid = false;
    for (let i = 0; i < incomingEvents.length; i++) {
      const e = incomingEvents[i]!;
      if (e.kind !== "user_msg") continue;
      const cid =
        typeof e.payload.clientMessageId === "string" ? e.payload.clientMessageId.trim() : "";
      if (cid) {
        serverEchoedAnyCid = true;
        if (cid === curr.clientMessageId) return true;
      }
    }
    if (serverEchoedAnyCid) {
      return false;
    }
  }
  const targetText = curr.text.trim();
  return incomingEvents.some(
    (e) => e.kind === "user_msg" && String(e.payload.text ?? "").trim() === targetText,
  );
}

export function useConversationStream({
  hubUrl,
  session,
  childSessions,
  liveText: liveTextProp,
  liveThinking: liveThinkingProp,
  liveDurableEvents: liveDurableEventsProp,
  eventTick,
  lastEventSessionId,
  reconnectTick,
  highlightTurnIndex = null,
  rolloverSegments,
  liveStepUsage: liveStepUsageProp,
  liveStreamRate: liveStreamRateProp,
  liveRolloverEvent = null,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onClearHighlightTurn,
  onOpenSession,
  onRefresh,
  onCleanSessionResetRef,
}: UseConversationStreamParams) {
  // Seamless continuous rollover stream identity & multi-generation stitching (§4.2, §4.3)
  const [activeStreamSessionId, setActiveStreamSessionId] = useState<string>(session.id);
  const activeStreamSessionIdRef = useRef<string>(session.id);
  const streamLaneIdRef = useRef<string>(session.logicalLaneId?.trim() || session.id);

  // Low-frequency per-session meta subscription: stays at 0 re-renders during 60fps
  // `text_delta` / `thinking_delta` / `streamRate` ticks; leaf `<ActiveLiveTurnSlot>` owns 60Hz rendering.
  const hasExplicitLiveProps =
    liveTextProp !== undefined ||
    liveThinkingProp !== undefined ||
    liveStreamRateProp !== undefined;
  const hasExplicitMetaProps =
    hasExplicitLiveProps &&
    liveStepUsageProp !== undefined &&
    liveDurableEventsProp !== undefined;
  const storeMeta = useSessionStreamMeta(hasExplicitMetaProps ? null : activeStreamSessionId);
  const useLiveStoreForStream = !hasExplicitLiveProps;
  const liveText = liveTextProp ?? "";
  const liveThinking = liveThinkingProp ?? "";
  const hasStoreLiveContent = useLiveStoreForStream ? storeMeta.hasLiveContent : false;
  const liveDurableEvents =
    liveDurableEventsProp !== undefined ? liveDurableEventsProp : storeMeta.liveDurableEvents;
  const liveStepUsage = liveStepUsageProp !== undefined ? liveStepUsageProp : storeMeta.liveStepUsage;
  const liveStreamRate = liveStreamRateProp ?? null;
  const [rolloverChain, setRolloverChain] = useState<RolloverChainResponse | null>(null);
  const rolloverChainRef = useRef<RolloverChainResponse | null>(null);
  rolloverChainRef.current = rolloverChain;

  const [loadedPriorSegments, setLoadedPriorSegments] = useState<LoadedPriorSegment[]>([]);
  const loadedPriorSegmentsRef = useRef<LoadedPriorSegment[]>([]);
  loadedPriorSegmentsRef.current = loadedPriorSegments;

  const [inPlaceTransitions, setInPlaceTransitions] = useState<
    Record<string, InPlaceRolloverTransition>
  >({});
  const [loadingPriorGen, setLoadingPriorGen] = useState(false);
  const loadingPriorGenRef = useRef(false);
  const autoPreloadedForSessionRef = useRef<string | null>(null);
  const autoTopLoadCooldownAtRef = useRef<number>(0);
  const lastProcessedLiveRolloverKeyRef = useRef<string>("");

  const initialCachedEntry = getCachedSessionEvents(hubUrl, session.id);
  const initialSavedScroll =
    highlightTurnIndex === null || highlightTurnIndex === undefined
      ? getSavedSessionScrollPosition(session.id)
      : null;

  const [events, setEvents] = useState<DurableEventRecord[]>(
    () => initialCachedEntry?.events ?? [],
  );
  const [subagentSummaries, setSubagentSummaries] = useState<SubagentSummaryRecord[]>(
    () => initialCachedEntry?.subagentSummaries ?? [],
  );
  const subagentSummariesRef = useRef<SubagentSummaryRecord[]>([]);
  subagentSummariesRef.current = subagentSummaries;
  const effectiveEvents = useMemo(
    () => mergeHydratedDurableEvents(events, liveDurableEvents, activeStreamSessionId),
    [events, liveDurableEvents, activeStreamSessionId],
  );
  const eventsRef = useRef<DurableEventRecord[]>(effectiveEvents);
  eventsRef.current = effectiveEvents;
  const [loadingEvents, setLoadingEvents] = useState<boolean>(() => !initialCachedEntry);
  const [hasMoreEvents, setHasMoreEvents] = useState<boolean>(
    () => initialCachedEntry?.hasMore ?? false,
  );
  const [loadingEarlierEvents, setLoadingEarlierEvents] = useState(false);
  const loadedEarlierRef = useRef(false);
  const prependAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
    stickToBottom?: boolean;
  } | null>(null);

  const [optimisticMsg, setOptimisticMsg] = useState<OptimisticUserMessage | null>(null);
  const hasOptimisticMsgRef = useRef(false);
  hasOptimisticMsgRef.current = Boolean(optimisticMsg);
  const rolloverChainHydratedForSessionRef = useRef<string | null>(null);
  const prevTurnsRef = useRef<{ sessionId: string; turns: ConversationTurn[] }>({
    sessionId: session.id,
    turns: [],
  });
  const prevEventsByTurnRef = useRef<{
    sessionId: string;
    map: Map<number, DurableEventRecord[]>;
  }>({
    sessionId: session.id,
    map: new Map(),
  });
  const [runningElapsedMs, setRunningElapsedMs] = useState<number>(0);
  const [serverActiveTurnStartedAt, setServerActiveTurnStartedAt] = useState<number | null>(
    () => initialCachedEntry?.activeTurnStartedAt ?? null,
  );
  const [replayedLiveThinking, setReplayedLiveThinking] = useState<string>("");
  const [retainedLive, setRetainedLive] = useState<RetainedLiveSnapshot | null>(null);
  const retainedLiveRef = useRef<RetainedLiveSnapshot | null>(null);
  const prevLastTurnSettlementRef = useRef<TurnSettlementSnapshot | null>(null);
  const [flashedTurn, setFlashedTurn] = useState<number | null>(null);
  const [outlineJumpTarget, setOutlineJumpTarget] = useState<{
    turnIndex: number;
    seq: number;
  } | null>(null);
  const [outlineFlashedTurn, setOutlineFlashedTurn] = useState<number | null>(null);
  const outlineJumpSeqRef = useRef(0);
  const outlineFlashTimerRef = useRef<number | null>(null);
  const bookmarkedTurns = useSessionBookmarks(activeStreamSessionId);

  // Progressive turn window count synced with per-session reading position memory
  const [visibleTurnCount, setVisibleTurnCount] = useState<number>(() =>
    initialSavedScroll && !initialSavedScroll.wasAtBottom
      ? Math.max(TURN_WINDOW_INITIAL_COUNT, initialSavedScroll.visibleTurnCount)
      : TURN_WINDOW_INITIAL_COUNT,
  );
  const visibleTurnCountRef = useRef<number>(visibleTurnCount);
  visibleTurnCountRef.current = visibleTurnCount;

  // Smart scroll controller state (fixes StickToBottom hijack, programmatic pin race & reading memory)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastClientHeightRef = useRef<number>(0);
  const lastClientWidthRef = useRef<number>(0);
  const lastScrollHeightRef = useRef<number>(0);
  const readingBlockAnchorRef = useRef<VisibleBlockScrollAnchor | null>(null);
  const selectionAnchorLockRef = useRef<{
    range: Range | null;
    blockElement: HTMLElement | null;
    targetOffsetPx: number;
    expiresAtMs: number;
  } | null>(null);
  const selectionAnchorRafRef = useRef<number | null>(null);
  const anchorCompensatingUntilRef = useRef<number>(0);
  const submitScrollRafRef = useRef<number | null>(null);
  const scrollAnchorCaptureRafRef = useRef<number | null>(null);
  const scrollPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userAtBottomRef = useRef<boolean>(initialSavedScroll ? initialSavedScroll.wasAtBottom : true);
  const userLockedReadingRef = useRef<boolean>(
    initialSavedScroll ? !initialSavedScroll.wasAtBottom : false,
  );
  const lastUserScrollIntentAtRef = useRef<number>(0);
  const programmaticScrollGuardUntilRef = useRef<number>(0);
  const pendingSubmitPinRef = useRef<boolean>(false);
  const pendingRestoreScrollRef = useRef<SessionScrollSnapshot | null>(initialSavedScroll);
  const initialScrollDoneRef = useRef(false);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState<boolean>(() =>
    Boolean(initialSavedScroll && !initialSavedScroll.wasAtBottom),
  );
  const [hasUnseenNewContent, setHasUnseenNewContent] = useState(false);
  const seenMaxSeqRef = useRef<number>(
    initialCachedEntry && initialCachedEntry.events.length > 0
      ? initialCachedEntry.events[initialCachedEntry.events.length - 1]!.seq
      : 0,
  );
  const runningStartRef = useRef<number | null>(null);
  const localTurnSubmitMsRef = useRef<number | null>(null);
  const turnStartAnchorFloorRef = useRef<number | null>(null);
  const isRunningRef = useRef(false);

  // Rollover segment awareness for predecessor dropdown & read-only banner (PR-A-P0-3)
  const rolloverChainInfo: RolloverChainInfo = useMemo(() => {
    const segments = rolloverSegments && rolloverSegments.length > 1 ? rolloverSegments : [];
    const currentIdx = segments.findIndex((s) => s.id === activeStreamSessionId);
    const latestSegment = segments.length > 0 ? segments[segments.length - 1]! : null;
    const latestFromChain = rolloverChain?.latestSessionId ?? null;
    const isViewingOlderSegment = Boolean(
      (latestFromChain && latestFromChain !== activeStreamSessionId) ||
        (latestSegment && latestSegment.id !== activeStreamSessionId && !latestFromChain) ||
        (activeStreamSessionId === session.id && Boolean(session.rolledOverTo)),
    );
    const targetLatestSessionId =
      latestFromChain && latestFromChain !== activeStreamSessionId
        ? latestFromChain
        : latestSegment && latestSegment.id !== activeStreamSessionId
          ? latestSegment.id
          : activeStreamSessionId === session.id
            ? session.rolledOverTo ?? null
            : null;
    return {
      segments,
      currentIdx,
      latestSegment,
      isViewingOlderSegment,
      targetLatestSessionId,
    };
  }, [rolloverSegments, rolloverChain?.latestSessionId, activeStreamSessionId, session.id, session.rolledOverTo]);

  // Seamless in-place rollover handoff (freezes old generation into stitched history, inserts live divider,
  // switches active stream target WITHOUT wiping onscreen messages or flashing blank — PR-A-P0-3 / §4.3)
  const performSeamlessRolloverHandoff = useCallback(
    (params: {
      fromSessionId: string;
      toSessionId: string;
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
      generationIndex?: number;
      timestamp?: number;
      notifyParent: boolean;
    }) => {
      const { fromSessionId, toSessionId } = params;
      if (!toSessionId || fromSessionId === toSessionId) return;
      if (activeStreamSessionIdRef.current !== fromSessionId) return;

      const ts = params.timestamp ?? Date.now();
      const currentEventsSnapshot = eventsRef.current;
      const currentSummariesSnapshot = subagentSummariesRef.current;
      const prevChain = rolloverChainRef.current;
      const existingFromGen = prevChain?.generations.find((g) => g.sessionId === fromSessionId);
      const prevGenIndex =
        existingFromGen?.generationIndex ??
        (loadedPriorSegmentsRef.current.length > 0
          ? loadedPriorSegmentsRef.current[loadedPriorSegmentsRef.current.length - 1]!.generationIndex + 1
          : 1);
      const nextGenIndex =
        typeof params.generationIndex === "number" && params.generationIndex > prevGenIndex
          ? params.generationIndex
          : prevGenIndex + 1;

      const uncachedFallback = Math.max(0, session.totalInputTokens - session.totalCachedTokens);
      const frozenTokens: TokenQuadrant = existingFromGen?.tokens ?? {
        grossInput: session.totalInputTokens,
        cachedInput: session.totalCachedTokens,
        uncachedInput: uncachedFallback,
        output: session.totalOutputTokens,
        weightedCostUnits: Math.round(
          uncachedFallback * 1.0 + session.totalCachedTokens * 0.1 + session.totalOutputTokens * 4.0,
        ),
      };

      const frozenGen: RolloverChainGeneration = existingFromGen
        ? {
            ...existingFromGen,
            status: "closed",
            rolledOverTo: toSessionId,
            rolloverReason: params.rolloverReason ?? existingFromGen.rolloverReason,
            continuityBrief: params.continuityBrief ?? existingFromGen.continuityBrief,
            closedAt: ts,
          }
        : {
            generationIndex: prevGenIndex,
            sessionId: fromSessionId,
            botId: session.botId,
            nodeId: session.nodeId,
            edgeKind: prevGenIndex === 1 ? "root" : "rollover",
            title: session.title ?? null,
            status: "closed",
            provider: session.provider,
            model: session.model,
            turnCount: session.turnCount,
            stepCount: session.stepCount ?? 0,
            tokens: frozenTokens,
            peakContextTokens: session.peakContextTokens ?? session.lastTurnContextTokens ?? 0,
            contextWindowTokens: session.contextWindowTokens ?? 200_000,
            rolledOverTo: toSessionId,
            rolloverReason: params.rolloverReason ?? null,
            continuityBrief: params.continuityBrief ?? null,
            createdAt: session.createdAt,
            updatedAt: ts,
            closedAt: ts,
          };

      setLoadedPriorSegments((prev) => {
        if (prev.some((seg) => seg.sessionId === fromSessionId)) {
          return prev.map((seg) =>
            seg.sessionId === fromSessionId
              ? {
                  ...seg,
                  events: currentEventsSnapshot.length > 0 ? currentEventsSnapshot : seg.events,
                  ...(currentSummariesSnapshot.length > 0
                    ? { subagentSummaries: currentSummariesSnapshot }
                    : {}),
                  generation: frozenGen,
                }
              : seg,
          );
        }
        return [
          ...prev,
          {
            sessionId: fromSessionId,
            generationIndex: prevGenIndex,
            events: currentEventsSnapshot,
            ...(currentSummariesSnapshot.length > 0
              ? { subagentSummaries: currentSummariesSnapshot }
              : {}),
            generation: frozenGen,
          },
        ].sort((a, b) => a.generationIndex - b.generationIndex);
      });

      const transitionKey = `${fromSessionId}->${toSessionId}`;
      setInPlaceTransitions((prev) => ({
        ...prev,
        [transitionKey]: {
          fromSessionId,
          toSessionId,
          toGenerationIndex: nextGenIndex,
          rolloverReason: params.rolloverReason ?? null,
          continuityBrief: params.continuityBrief ?? null,
          timestamp: ts,
          isJustNow: true,
          priorMetrics: {
            turnCount: frozenGen.turnCount,
            stepCount: frozenGen.stepCount,
            tokens: frozenGen.tokens,
          },
        },
      }));

      const resolvedLaneId =
        params.logicalLaneId?.trim() ||
        prevChain?.logicalLaneId ||
        session.logicalLaneId?.trim() ||
        streamLaneIdRef.current ||
        fromSessionId;
      streamLaneIdRef.current = resolvedLaneId;

      const nextGenStub: RolloverChainGeneration = {
        generationIndex: nextGenIndex,
        sessionId: toSessionId,
        botId: session.botId,
        nodeId: session.nodeId,
        edgeKind: "rollover",
        title: session.title ?? null,
        status: "running",
        provider: session.provider,
        model: session.model,
        turnCount: 0,
        stepCount: 0,
        tokens: { grossInput: 0, cachedInput: 0, uncachedInput: 0, output: 0, weightedCostUnits: 0 },
        peakContextTokens: 0,
        contextWindowTokens: session.contextWindowTokens ?? 200_000,
        rolledOverTo: null,
        rolloverReason: null,
        continuityBrief: params.continuityBrief ?? null,
        createdAt: ts,
        updatedAt: ts,
        closedAt: null,
      };

      setRolloverChain((prev) => {
        const baseGens = prev?.generations ? [...prev.generations] : [frozenGen];
        const updatedGens = baseGens.map((g) => (g.sessionId === fromSessionId ? frozenGen : g));
        if (!updatedGens.some((g) => g.sessionId === toSessionId)) {
          updatedGens.push(nextGenStub);
        }
        return {
          logicalLaneId: resolvedLaneId,
          currentSessionId: toSessionId,
          latestSessionId: toSessionId,
          rolloverCount: Math.max(0, updatedGens.length - 1),
          generations: updatedGens,
        };
      });

      // Switch active stream target in-place WITHOUT wiping onscreen prior history or showing blank skeleton
      activeStreamSessionIdRef.current = toSessionId;
      autoPreloadedForSessionRef.current = toSessionId;
      loadedEarlierRef.current = false;
      setHasMoreEvents(false);
      setLoadingEvents(false);
      setActiveStreamSessionId(toSessionId);
      setEvents([]);
      setSubagentSummaries([]);
      retainedLiveRef.current = null;
      setRetainedLive(null);
      prevLastTurnSettlementRef.current = null;
      userAtBottomRef.current = true;
      userLockedReadingRef.current = false;

      if (params.notifyParent) {
        if (onSeamlessSessionRollover) {
          onSeamlessSessionRollover(toSessionId, fromSessionId, {
            rolloverReason: params.rolloverReason ?? null,
            continuityBrief: params.continuityBrief ?? null,
            logicalLaneId: resolvedLaneId,
          });
        } else {
          onOpenSession?.(toSessionId);
        }
      }
      onRefresh();
    },
    [session, onSeamlessSessionRollover, onOpenSession, onRefresh],
  );

  // Sync `session.id` prop changes:
  // - Same as `activeStreamSessionId` (post in-place rollover parent catch-up): preserve stitched history!
  // - Any other `session.id` change (manual navigation, predecessor inspection, or「回到最新段」jumping Gen#1 -> Gen#3):
  //   always perform a clean reset and load the true `rolloverChain` (FE-R2-P1-1).
  useEffect(() => {
    const incomingLane = session.logicalLaneId?.trim();
    if (
      resolveSessionPropSyncAction(session.id, activeStreamSessionIdRef.current) ===
      "preserve_stitched"
    ) {
      if (incomingLane) {
        streamLaneIdRef.current = incomingLane;
      }
      return;
    }

    // Cancel any pending throttled scroll anchor capture / debounced snapshot persistence
    // before synchronously flushing the leaving session's final scroll position.
    if (scrollAnchorCaptureRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(scrollAnchorCaptureRafRef.current);
      scrollAnchorCaptureRafRef.current = null;
    }
    if (scrollPersistTimerRef.current !== null) {
      clearTimeout(scrollPersistTimerRef.current);
      scrollPersistTimerRef.current = null;
    }

    // Persist current session's scroll position before switching away
    const leavingSessionId = activeStreamSessionIdRef.current;
    const leavingContainer = scrollContainerRef.current;
    if (leavingSessionId && leavingContainer && initialScrollDoneRef.current) {
      const anchor = captureScrollAnchorFromContainer(leavingContainer);
      saveSessionScrollPosition(leavingSessionId, {
        wasAtBottom: userAtBottomRef.current && !userLockedReadingRef.current,
        scrollTop: leavingContainer.scrollTop,
        anchorTurnIndex: anchor.anchorTurnIndex,
        anchorOffsetPx: anchor.anchorOffsetPx,
        visibleTurnCount: visibleTurnCountRef.current,
      });
    }

    const cached = getCachedSessionEvents(hubUrl, session.id);
    const savedScroll =
      highlightTurnIndex === null || highlightTurnIndex === undefined
        ? getSavedSessionScrollPosition(session.id)
        : null;

    activeStreamSessionIdRef.current = session.id;
    streamLaneIdRef.current = incomingLane || session.id;
    setActiveStreamSessionId(session.id);
    setRolloverChain(null);
    setLoadedPriorSegments([]);
    setInPlaceTransitions({});
    setLoadingPriorGen(false);
    loadingPriorGenRef.current = false;
    autoPreloadedForSessionRef.current = null;
    rolloverChainHydratedForSessionRef.current = null;
    lastProcessedLiveRolloverKeyRef.current = "";

    initialScrollDoneRef.current = false;
    pendingRestoreScrollRef.current = savedScroll;
    pendingSubmitPinRef.current = false;
    programmaticScrollGuardUntilRef.current = 0;
    userAtBottomRef.current = savedScroll ? savedScroll.wasAtBottom : true;
    userLockedReadingRef.current = savedScroll ? !savedScroll.wasAtBottom : false;
    lastUserScrollIntentAtRef.current = 0;
    lastClientHeightRef.current = scrollContainerRef.current?.clientHeight ?? 0;
    lastScrollHeightRef.current = scrollContainerRef.current?.scrollHeight ?? 0;
    if (submitScrollRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(submitScrollRafRef.current);
      submitScrollRafRef.current = null;
    }
    loadedEarlierRef.current = false;
    prependAnchorRef.current = null;
    setVisibleTurnCount(
      savedScroll && !savedScroll.wasAtBottom
        ? Math.max(TURN_WINDOW_INITIAL_COUNT, savedScroll.visibleTurnCount)
        : TURN_WINDOW_INITIAL_COUNT,
    );
    setLoadingEvents(!cached);
    setHasMoreEvents(cached?.hasMore ?? false);
    setLoadingEarlierEvents(false);
    setEvents(cached?.events ?? []);
    setSubagentSummaries(cached?.subagentSummaries ?? []);
    setOptimisticMsg(null);
    setServerActiveTurnStartedAt(cached?.activeTurnStartedAt ?? null);
    setReplayedLiveThinking("");
    retainedLiveRef.current = null;
    setRetainedLive(null);
    prevLastTurnSettlementRef.current = null;
    runningStartRef.current = null;
    localTurnSubmitMsRef.current = null;
    turnStartAnchorFloorRef.current = null;
    setHasUnseenNewContent(false);
    seenMaxSeqRef.current =
      cached && cached.events.length > 0 ? cached.events[cached.events.length - 1]!.seq : 0;
    onCleanSessionResetRef.current();
    setShowScrollBottomBtn(Boolean(savedScroll && !savedScroll.wasAtBottom));
  }, [session.id, session.logicalLaneId, hubUrl, highlightTurnIndex, onCleanSessionResetRef]);

  // React to live `/ws/ui` `session_rolled_over` events (e.g. IM bridge triggered background rollover)
  useEffect(() => {
    const decision = evaluateLiveRolloverEvent({
      event: liveRolloverEvent,
      activeStreamSessionId: activeStreamSessionIdRef.current,
      lastProcessedKey: lastProcessedLiveRolloverKeyRef.current,
    });
    if (decision.action === "ignore") return;
    if (decision.action === "consume_only") {
      onConsumeLiveRollover?.();
      return;
    }
    if (!liveRolloverEvent) return;
    lastProcessedLiveRolloverKeyRef.current = decision.key;
    onConsumeLiveRollover?.();
    performSeamlessRolloverHandoff({
      fromSessionId: liveRolloverEvent.fromSessionId,
      toSessionId: liveRolloverEvent.toSessionId,
      logicalLaneId: liveRolloverEvent.logicalLaneId,
      generationIndex: liveRolloverEvent.generationIndex,
      rolloverReason: liveRolloverEvent.rolloverReason ?? null,
      continuityBrief: liveRolloverEvent.continuityBrief ?? null,
      timestamp: liveRolloverEvent.timestamp ?? Date.now(),
      notifyParent: true,
    });
  }, [liveRolloverEvent, onConsumeLiveRollover, performSeamlessRolloverHandoff]);

  // Fetch full rollover chain `[Gen#1 .. Gen#N]` for the active stream session (§4.2)
  // Skips the redundant HTTP round-trip when single-RTT `/hydrate` already populated it.
  useEffect(() => {
    const targetId = activeStreamSessionId;
    if (
      rolloverChainHydratedForSessionRef.current === targetId &&
      rolloverChainRef.current !== null &&
      (!rolloverSegments || rolloverSegments.length <= (rolloverChainRef.current.generations?.length ?? 0))
    ) {
      return;
    }
    const controller = new AbortController();
    void fetchSessionRolloverChain(hubUrl, targetId, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
        if (!res || !Array.isArray(res.generations)) return;
        setRolloverChain(res);
        if (res.logicalLaneId) {
          streamLaneIdRef.current = res.logicalLaneId;
        }
        if (res.generations.length > 0) {
          const genById = new Map(res.generations.map((g) => [g.sessionId, g]));
          setLoadedPriorSegments((prev) =>
            prev.length === 0
              ? prev
              : prev.map((seg) => {
                  const fresh = genById.get(seg.sessionId);
                  return fresh ? { ...seg, generationIndex: fresh.generationIndex, generation: fresh } : seg;
                }),
          );
        }
      })
      .catch(() => {
        // Older Hub or transient network error — degrade cleanly without breaking chat stream
      });
    return () => {
      controller.abort();
    };
  }, [hubUrl, activeStreamSessionId, rolloverSegments?.length]);

  const currentChainGenIdx = useMemo(() => {
    if (!rolloverChain) return -1;
    return rolloverChain.generations.findIndex((g) => g.sessionId === activeStreamSessionId);
  }, [rolloverChain, activeStreamSessionId]);

  const currentChainGen =
    rolloverChain && currentChainGenIdx >= 0
      ? (rolloverChain.generations[currentChainGenIdx] ?? null)
      : null;

  const priorChainGenerations = useMemo(() => {
    if (!rolloverChain || currentChainGenIdx <= 0) return [];
    return rolloverChain.generations.slice(0, currentChainGenIdx);
  }, [rolloverChain, currentChainGenIdx]);

  const unloadedPriorGenerations = useMemo(() => {
    if (priorChainGenerations.length === 0) return [];
    const loadedIds = new Set(loadedPriorSegments.map((s) => s.sessionId));
    return priorChainGenerations.filter((g) => !loadedIds.has(g.sessionId));
  }, [priorChainGenerations, loadedPriorSegments]);

  // Scoped durable events reload for active stream session (FE-P1-1)
  const eventsFetchAbortRef = useRef<AbortController | null>(null);
  const lastFetchedTargetRef = useRef<{ hubUrl: string; sessionId: string } | null>(null);
  const lastSeenEventTickRef = useRef<number>(eventTick);
  const lastSeenSessionDurableTickRef = useRef<number>(storeMeta.durableEventTick);
  const lastSeenReconnectTickRef = useRef<number | undefined>(reconnectTick);

  useEffect(() => {
    return () => {
      eventsFetchAbortRef.current?.abort();
      eventsFetchAbortRef.current = null;
      lastFetchedTargetRef.current = null;
    };
  }, [hubUrl, activeStreamSessionId]);

  useEffect(() => {
    const prevTarget = lastFetchedTargetRef.current;
    const targetChanged =
      !prevTarget ||
      prevTarget.hubUrl !== hubUrl ||
      prevTarget.sessionId !== activeStreamSessionId;
    const eventTickChanged = lastSeenEventTickRef.current !== eventTick;
    const sessionEventTickChanged =
      !targetChanged && lastSeenSessionDurableTickRef.current !== storeMeta.durableEventTick;
    const reconnectTickChanged =
      reconnectTick !== undefined && lastSeenReconnectTickRef.current !== reconnectTick;

    lastSeenEventTickRef.current = eventTick;
    lastSeenSessionDurableTickRef.current = storeMeta.durableEventTick;
    lastSeenReconnectTickRef.current = reconnectTick;

    if (
      !shouldReloadConversationEvents({
        targetChanged,
        eventTickChanged,
        sessionEventTickChanged,
        reconnectTickChanged,
        activeStreamSessionId,
        lastEventSessionId,
      })
    ) {
      return;
    }

    lastFetchedTargetRef.current = { hubUrl, sessionId: activeStreamSessionId };
    eventsFetchAbortRef.current?.abort();
    const controller = new AbortController();
    eventsFetchAbortRef.current = controller;
    const targetId = activeStreamSessionId;

    const applyLoadedPayload = (res: {
      events: DurableEventRecord[];
      subagentSummaries?: SubagentSummaryRecord[];
      hasMore?: boolean;
      liveThinking?: string;
      activeTurnStartedAt?: number | null;
      session?: SessionSummary | null;
    }) => {
      if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
      if (eventsFetchAbortRef.current === controller) {
        eventsFetchAbortRef.current = null;
      }
      const incoming = res.events ?? [];
      const preMerge = mergeReloadedSessionEvents(
        eventsRef.current,
        incoming,
        loadedEarlierRef.current,
      );
      if (preMerge.resetLoadedEarlier) {
        loadedEarlierRef.current = false;
      }
      let nextMergedEvents = preMerge.events;
      setEvents((prev) => {
        const merged = mergeReloadedSessionEvents(prev, incoming, loadedEarlierRef.current);
        if (merged.resetLoadedEarlier) {
          loadedEarlierRef.current = false;
        }
        nextMergedEvents = merged.events;
        return merged.events;
      });
      let nextSummaries = subagentSummariesRef.current;
      if (Array.isArray(res.subagentSummaries)) {
        const byKey = new Map<string, SubagentSummaryRecord>();
        for (const s of subagentSummariesRef.current) {
          byKey.set(`${s.turnIndex}::${s.subagentId}`, s);
        }
        for (const s of res.subagentSummaries) {
          byKey.set(`${s.turnIndex}::${s.subagentId}`, s);
        }
        nextSummaries = [...byKey.values()];
        setSubagentSummaries((prev) => {
          if (res.subagentSummaries!.length === 0 && prev.length === 0) return prev;
          const map = new Map<string, SubagentSummaryRecord>();
          for (const s of prev) map.set(`${s.turnIndex}::${s.subagentId}`, s);
          for (const s of res.subagentSummaries!) map.set(`${s.turnIndex}::${s.subagentId}`, s);
          return [...map.values()];
        });
      }
      const nextHasMore =
        !loadedEarlierRef.current || preMerge.resetLoadedEarlier
          ? Boolean(res.hasMore)
          : hasMoreEvents;
      if (!loadedEarlierRef.current || preMerge.resetLoadedEarlier) {
        setHasMoreEvents(Boolean(res.hasMore));
      }
      const nextActiveStart =
        typeof res.activeTurnStartedAt === "number" && res.activeTurnStartedAt > 0
          ? res.activeTurnStartedAt
          : typeof res.session?.activeTurnStartedAt === "number" &&
              res.session.activeTurnStartedAt > 0
            ? res.session.activeTurnStartedAt
            : null;
      setServerActiveTurnStartedAt(nextActiveStart);
      setReplayedLiveThinking(typeof res.liveThinking === "string" ? res.liveThinking : "");
      setLoadingEvents(false);
      setCachedSessionEvents(hubUrl, targetId, {
        events: nextMergedEvents,
        subagentSummaries: nextSummaries,
        hasMore: nextHasMore,
        activeTurnStartedAt: nextActiveStart,
      });
      setOptimisticMsg((curr) => {
        if (!curr) return null;
        return shouldClearOptimisticMessage(curr, incoming) ? null : curr;
      });
    };

    const loadViaLegacyEvents = () =>
      fetchSessionEvents(hubUrl, targetId, { tail: 300, signal: controller.signal }).then(
        applyLoadedPayload,
      );

    // Use single-RTT `GET /api/v1/sessions/:id/hydrate` on session switch (with clean 404 fallback
    // for older Hubs). Keep lightweight `/events` for intra-session tail updates.
    const requestPromise = targetChanged
      ? fetchSessionHydrate(hubUrl, targetId, { tail: 300, signal: controller.signal })
          .then((hydrated) => {
            if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
            if (hydrated.rolloverChain && Array.isArray(hydrated.rolloverChain.generations)) {
              rolloverChainHydratedForSessionRef.current = targetId;
              setRolloverChain(hydrated.rolloverChain);
              if (hydrated.rolloverChain.logicalLaneId) {
                streamLaneIdRef.current = hydrated.rolloverChain.logicalLaneId;
              }
            }
            if (hydrated.queuedTurns) {
              dispatchSessionQueueUpdatedEvent({
                sessionId: targetId,
                queue: hydrated.queuedTurns,
              });
            }
            if (hydrated.nativeCapabilities) {
              dispatchSessionNativeMetaEvent({
                nodeId: hydrated.session?.nodeId,
                sessionId: targetId,
                provider: hydrated.nativeCapabilities.provider,
                snapshot: hydrated.nativeCapabilities,
              });
            }
            applyLoadedPayload({
              events: hydrated.events ?? [],
              subagentSummaries: hydrated.subagentSummaries,
              hasMore: Boolean(hydrated.hasMoreBefore),
              liveThinking: hydrated.liveThinking,
              activeTurnStartedAt: hydrated.activeTurnStartedAt,
              session: hydrated.session,
            });
          })
          .catch((err) => {
            if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
            if (err instanceof HubApiError && err.status === 404) {
              return loadViaLegacyEvents();
            }
            throw err;
          })
      : loadViaLegacyEvents();

    void requestPromise.catch(() => {
      if (eventsFetchAbortRef.current === controller) {
        eventsFetchAbortRef.current = null;
      }
      if (!controller.signal.aborted && activeStreamSessionIdRef.current === targetId) {
        setLoadingEvents(false);
      }
    });
  }, [hubUrl, activeStreamSessionId, eventTick, storeMeta.durableEventTick, lastEventSessionId, reconnectTick]);

  // Upward lazy-loading of the next contiguous prior generation (Gen#K) with exact scroll preservation (§4.2 #1)
  const handleLoadPriorGeneration = useCallback(
    async (opts?: { silentAuto?: boolean; tail?: number }) => {
      if (loadingPriorGenRef.current) return;
      const chain = rolloverChainRef.current;
      if (!chain) return;
      const curIdx = chain.generations.findIndex((g) => g.sessionId === activeStreamSessionIdRef.current);
      if (curIdx <= 0) return;
      const loadedIds = new Set(loadedPriorSegmentsRef.current.map((s) => s.sessionId));
      const remaining = chain.generations.slice(0, curIdx).filter((g) => !loadedIds.has(g.sessionId));
      const targetGen = remaining[remaining.length - 1];
      if (!targetGen) return;

      const streamSessionSnapshot = activeStreamSessionIdRef.current;
      loadingPriorGenRef.current = true;
      setLoadingPriorGen(true);
      try {
        const res = await fetchSessionEvents(hubUrl, targetGen.sessionId, {
          tail: opts?.tail ?? 300,
        });
        if (activeStreamSessionIdRef.current !== streamSessionSnapshot) return;
        const container = scrollContainerRef.current;
        if (container) {
          prependAnchorRef.current = {
            prevScrollHeight: container.scrollHeight,
            prevScrollTop: container.scrollTop,
            stickToBottom: Boolean(
              opts?.silentAuto &&
                isRunningRef.current &&
                userAtBottomRef.current &&
                !userLockedReadingRef.current,
            ),
          };
        }
        setLoadedPriorSegments((prev) => {
          if (prev.some((seg) => seg.sessionId === targetGen.sessionId)) return prev;
          return [
            ...prev,
            {
              sessionId: targetGen.sessionId,
              generationIndex: targetGen.generationIndex,
              events: res.events ?? [],
              ...(Array.isArray(res.subagentSummaries) && res.subagentSummaries.length > 0
                ? { subagentSummaries: res.subagentSummaries }
                : {}),
              generation: targetGen,
            },
          ].sort((a, b) => a.generationIndex - b.generationIndex);
        });
      } catch (err) {
        prependAnchorRef.current = null;
        if (!opts?.silentAuto) {
          toast.error(err instanceof Error ? err.message : "加载更早的历史章节失败");
        }
      } finally {
        loadingPriorGenRef.current = false;
        setLoadingPriorGen(false);
      }
    },
    [hubUrl],
  );

  // Auto-preload the immediately adjacent prior generation's tail once when opening a rolled-over session (§4.2 #1)
  useEffect(() => {
    if (
      loadingEvents ||
      rolloverChainInfo.isViewingOlderSegment ||
      unloadedPriorGenerations.length === 0 ||
      loadedPriorSegments.length > 0 ||
      autoPreloadedForSessionRef.current === activeStreamSessionId
    ) {
      return;
    }
    autoPreloadedForSessionRef.current = activeStreamSessionId;
    void handleLoadPriorGeneration({ silentAuto: true, tail: 150 });
  }, [
    loadingEvents,
    rolloverChainInfo.isViewingOlderSegment,
    unloadedPriorGenerations.length,
    loadedPriorSegments.length,
    activeStreamSessionId,
    handleLoadPriorGeneration,
  ]);

  // Upward pagination handler preserving scroll position when prepending earlier messages (PR-B-3 #7)
  const handleLoadEarlierEvents = useCallback(async () => {
    if (loadingEarlierEvents || !hasMoreEvents || events.length === 0) return;
    const earliestSeq = events[0]!.seq;
    const container = scrollContainerRef.current;
    setLoadingEarlierEvents(true);
    try {
      const res = await fetchSessionEvents(hubUrl, activeStreamSessionIdRef.current, {
        beforeSeq: earliestSeq,
        tail: 200,
      });
      const older = res.events ?? [];
      if (container) {
        prependAnchorRef.current = {
          prevScrollHeight: container.scrollHeight,
          prevScrollTop: container.scrollTop,
        };
      }
      loadedEarlierRef.current = true;
      let mergedEventsSnapshot = eventsRef.current;
      setEvents((prev) => {
        if (older.length === 0) return prev;
        const bySeq = new Map<number, DurableEventRecord>();
        for (const e of older) bySeq.set(e.seq, e);
        for (const e of prev) bySeq.set(e.seq, e);
        mergedEventsSnapshot = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        return mergedEventsSnapshot;
      });
      let mergedSummariesSnapshot = subagentSummariesRef.current;
      if (Array.isArray(res.subagentSummaries) && res.subagentSummaries.length > 0) {
        const byKey = new Map<string, SubagentSummaryRecord>();
        for (const s of res.subagentSummaries) byKey.set(`${s.turnIndex}::${s.subagentId}`, s);
        for (const s of subagentSummariesRef.current) byKey.set(`${s.turnIndex}::${s.subagentId}`, s);
        mergedSummariesSnapshot = [...byKey.values()];
        setSubagentSummaries(mergedSummariesSnapshot);
      }
      const nextHasMore = Boolean(res.hasMore) && older.length > 0;
      setHasMoreEvents(nextHasMore);
      setCachedSessionEvents(hubUrl, activeStreamSessionIdRef.current, {
        events: mergedEventsSnapshot,
        subagentSummaries: mergedSummariesSnapshot,
        hasMore: nextHasMore,
        activeTurnStartedAt: serverActiveTurnStartedAt,
      });
    } catch (err) {
      prependAnchorRef.current = null;
      toast.error(err instanceof Error ? err.message : "加载更早消息失败");
    } finally {
      setLoadingEarlierEvents(false);
    }
  }, [events, hasMoreEvents, hubUrl, loadingEarlierEvents]);

  // Restore scroll offset immediately after older events or prior chapters are prepended so reading never jumps
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;
    prependAnchorRef.current = null;
    container.scrollTop = computePrependRestoredScrollTop({
      prevScrollHeight: anchor.prevScrollHeight,
      prevScrollTop: anchor.prevScrollTop,
      nextScrollHeight: container.scrollHeight,
      stickToBottom: Boolean(anchor.stickToBottom),
      isRunning: isRunningRef.current,
      userLockedReading: userLockedReadingRef.current,
      userAtBottom: userAtBottomRef.current,
    });
  }, [events, loadedPriorSegments]);

  // Context window single-step water-level calculation (§4.2 #3, P2 #1)
  const contextWaterLevel = useMemo(() => {
    const hasLiveStep = Boolean(
      liveStepUsage && (!liveStepUsage.sessionId || liveStepUsage.sessionId === activeStreamSessionId),
    );
    const liveMatches = hasLiveStep ? liveStepUsage!.currentContextTokens : undefined;
    const isSameSession = activeStreamSessionId === session.id;
    const sessionCurrentContext =
      typeof session.lastTurnContextTokens === "number" && session.lastTurnContextTokens > 0
        ? session.lastTurnContextTokens
        : (session.peakContextTokens ?? currentChainGen?.peakContextTokens ?? 0);
    const peak =
      liveMatches ??
      (isSameSession
        ? sessionCurrentContext
        : (currentChainGen?.peakContextTokens ?? 0));
    const windowTokens =
      session.contextWindowTokens ?? currentChainGen?.contextWindowTokens ?? 200_000;
    const totalInputTokens = hasLiveStep
      ? 0
      : isSameSession
        ? (session.totalInputTokens ?? currentChainGen?.tokens.grossInput ?? 0)
        : (currentChainGen?.tokens.grossInput ?? 0);
    const lastTurnInputTokens = hasLiveStep
      ? 0
      : isSameSession
        ? (session.lastTurnInputTokens ?? 0)
        : 0;
    return computeContextWaterLevel(peak, windowTokens, {
      totalInputTokens,
      lastTurnInputTokens,
    });
  }, [
    liveStepUsage,
    activeStreamSessionId,
    session.id,
    session.peakContextTokens,
    session.lastTurnContextTokens,
    session.lastTurnInputTokens,
    session.totalInputTokens,
    session.contextWindowTokens,
    currentChainGen?.peakContextTokens,
    currentChainGen?.contextWindowTokens,
    currentChainGen?.tokens.grossInput,
  ]);

  // Exclude any session belonging to the SAME rollover chain from inline「跨机委派」cards (FE-P1-5)
  const delegationChildSessions = useMemo(
    () =>
      filterDelegationChildSessions(childSessions, {
        session,
        activeStreamSessionId,
        rolloverSegments,
        chainGenerationIds: rolloverChain?.generations.map((g) => g.sessionId),
      }),
    [childSessions, session, activeStreamSessionId, rolloverSegments, rolloverChain],
  );

  const turns = useMemo(() => {
    const built = buildConversationTimeline(
      effectiveEvents,
      delegationChildSessions,
      subagentSummaries,
    );
    const prev =
      prevTurnsRef.current.sessionId === activeStreamSessionId ? prevTurnsRef.current.turns : [];
    const stabilized = reuseUnchangedHistoricalTurns(prev, built);
    prevTurnsRef.current = { sessionId: activeStreamSessionId, turns: stabilized };
    return stabilized;
  }, [activeStreamSessionId, effectiveEvents, delegationChildSessions, subagentSummaries]);

  const eventsByTurn = useMemo(() => {
    const prevMap =
      prevEventsByTurnRef.current.sessionId === activeStreamSessionId
        ? prevEventsByTurnRef.current.map
        : null;
    const map = new Map<number, DurableEventRecord[]>();
    for (let i = 0; i < effectiveEvents.length; i++) {
      const evt = effectiveEvents[i]!;
      const list = map.get(evt.turnIndex);
      if (list) list.push(evt);
      else map.set(evt.turnIndex, [evt]);
    }
    if (prevMap && prevMap.size > 0) {
      for (const [turnIdx, nextArr] of map.entries()) {
        const prevArr = prevMap.get(turnIdx);
        if (
          prevArr &&
          prevArr.length === nextArr.length &&
          prevArr[0]?.seq === nextArr[0]?.seq &&
          prevArr[0]?.eventId === nextArr[0]?.eventId &&
          prevArr[prevArr.length - 1]?.seq === nextArr[nextArr.length - 1]?.seq &&
          prevArr[prevArr.length - 1]?.eventId === nextArr[nextArr.length - 1]?.eventId
        ) {
          map.set(turnIdx, prevArr);
        }
      }
    }
    prevEventsByTurnRef.current = { sessionId: activeStreamSessionId, map };
    return map;
  }, [activeStreamSessionId, effectiveEvents]);

  // Pre-build structured timelines for stitched prior generations
  const priorSegmentTimelines = useMemo(() => {
    return loadedPriorSegments.map((seg) => {
      const segTurns = buildConversationTimeline(
        seg.events,
        delegationChildSessions,
        seg.subagentSummaries,
      );
      const segEventsByTurn = new Map<number, DurableEventRecord[]>();
      for (const evt of seg.events) {
        const list = segEventsByTurn.get(evt.turnIndex);
        if (list) list.push(evt);
        else segEventsByTurn.set(evt.turnIndex, [evt]);
      }
      return { seg, turns: segTurns, eventsByTurn: segEventsByTurn };
    });
  }, [loadedPriorSegments, delegationChildSessions]);

  const lastTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
  const isLastTurnSettled = Boolean(
    lastTurn && (lastTurn.assistantFinal || lastTurn.error || lastTurn.cancelled),
  );
  const currentLastTurnIdx = lastTurn ? lastTurn.turnIndex : null;

  // When a terminal durable event (`assistant_final` / `error` / `cancelled`) hydrates directly
  // from WS ahead of the debounced `refreshSessions`, `session.status` can still be `"running"`
  // for 250-400ms. Guard against spawning a ghost standalone streaming shell or leaking stale
  // `replayedLiveThinking` for a turn that has already settled at the current `session.turnCount`.
  const isTurnAlreadySettledAtCurrentCount = Boolean(
    isLastTurnSettled &&
      lastTurn &&
      !optimisticMsg &&
      !liveText &&
      !liveThinking &&
      !hasStoreLiveContent &&
      (activeStreamSessionId !== session.id ||
        session.turnCount <= 0 ||
        lastTurn.turnIndex >= session.turnCount),
  );
  const isSessionRunningRaw =
    isSessionTurnActive(session.status) ||
    (activeStreamSessionId !== session.id &&
      Boolean(optimisticMsg || liveText || liveThinking || hasStoreLiveContent || replayedLiveThinking));
  const isRunning = isSessionRunningRaw && !isTurnAlreadySettledAtCurrentCount;
  isRunningRef.current = isRunning;

  const rawLiveThinking = useMemo(
    () => (isRunning ? mergeLiveThinkingSnapshot(replayedLiveThinking, liveThinking) : liveThinking),
    [isRunning, replayedLiveThinking, liveThinking],
  );

  // Clear replayed live thinking & turn start anchor once the session settles to idle/closed
  useEffect(() => {
    if (!isRunning) {
      setReplayedLiveThinking("");
      setServerActiveTurnStartedAt(null);
    }
  }, [isRunning]);

  // Synchronously capture latest non-empty liveText & rawLiveThinking in a ref during render
  // (independently!) so even a single-frame burst before WS clear / refreshSessions prune
  // produces ZERO white-flash frames and non-empty thinking NEVER erases retained text.
  const prevRetainedRef = retainedLiveRef.current;
  const prevRetainedMatchesTurn = Boolean(
    prevRetainedRef &&
      prevRetainedRef.sessionId === activeStreamSessionId &&
      !optimisticMsg &&
      !isLastTurnSettled &&
      !(
        prevRetainedRef.turnIndex !== null &&
        currentLastTurnIdx !== null &&
        currentLastTurnIdx !== prevRetainedRef.turnIndex
      ),
  );
  if (!prevRetainedMatchesTurn && prevRetainedRef !== null) {
    retainedLiveRef.current = null;
  }
  if (!isLastTurnSettled && !optimisticMsg && (liveText || rawLiveThinking)) {
    const base = retainedLiveRef.current;
    const sameBase = Boolean(base && base.sessionId === activeStreamSessionId);
    const nextText = liveText || (sameBase ? base!.text : "");
    const nextThinking = rawLiveThinking || (sameBase ? base!.thinking : "");
    retainedLiveRef.current = {
      sessionId: activeStreamSessionId,
      turnIndex: currentLastTurnIdx,
      text: nextText,
      thinking: nextThinking,
    };
  }

  const effectiveRetainedSnapshot = retainedLiveRef.current ?? retainedLive;
  const {
    effectiveLiveText,
    effectiveLiveThinking,
    shouldClearRetained,
  } = useMemo(
    () =>
      resolveRetainedLiveBuffers({
        activeStreamSessionId,
        lastTurn,
        hasOptimisticMsg: Boolean(optimisticMsg),
        liveText,
        liveThinking: rawLiveThinking,
        retained: effectiveRetainedSnapshot,
      }),
    [
      activeStreamSessionId,
      lastTurn,
      optimisticMsg,
      liveText,
      rawLiveThinking,
      effectiveRetainedSnapshot,
    ],
  );

  // Mirror synchronous ref capture into React state solely so the 8s safety guard can clear
  // genuinely orphaned buffers if durable events were permanently dropped.
  useEffect(() => {
    const snap = retainedLiveRef.current;
    if (snap && !isLastTurnSettled && !optimisticMsg) {
      setRetainedLive((prev) => {
        if (
          prev &&
          prev.sessionId === snap.sessionId &&
          prev.turnIndex === snap.turnIndex &&
          prev.text === snap.text &&
          prev.thinking === snap.thinking
        ) {
          return prev;
        }
        return snap;
      });
      return;
    }
    if (shouldClearRetained && retainedLive !== null) {
      retainedLiveRef.current = null;
      setRetainedLive(null);
    }
  }, [
    activeStreamSessionId,
    isLastTurnSettled,
    currentLastTurnIdx,
    liveText,
    rawLiveThinking,
    optimisticMsg,
    shouldClearRetained,
    retainedLive,
  ]);

  // Safety guard: never retain stale live buffers indefinitely if durable events were dropped
  useEffect(() => {
    if (!retainedLive || isRunning || liveText || rawLiveThinking) return;
    const timer = window.setTimeout(() => {
      retainedLiveRef.current = null;
      setRetainedLive(null);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [retainedLive, isRunning, liveText, rawLiveThinking]);

  const hasLiveStream = Boolean(
    hasStoreLiveContent ||
      effectiveLiveThinking ||
      effectiveLiveText ||
      isRunning ||
      optimisticMsg,
  );
  const liveAttachesToLastTurn = Boolean(
    hasLiveStream &&
      !optimisticMsg &&
      lastTurn &&
      !isNoticeOnlyTurn(lastTurn) &&
      !lastTurn.assistantFinal &&
      !lastTurn.error &&
      !lastTurn.cancelled,
  );

  // Single live running stopwatch anchor timestamp (250ms timer lives strictly inside `<ActiveLiveStopwatch>` leaf!)
  // Monotonically anchored with `Math.min(localSubmitMs, serverStartMs, prevFloor, now)` so Hub-vs-browser
  // clock skew can never reset the stopwatch backwards to `"执行中…"` across optimistic -> persisted handoff.
  const isTurnTimingActive = isRunning || Boolean(optimisticMsg);
  if (!isTurnTimingActive) {
    localTurnSubmitMsRef.current = null;
    turnStartAnchorFloorRef.current = null;
  }
  const anchoredTurnStartMs = useMemo(() => {
    if (!isTurnTimingActive) return null;
    const now = Date.now();
    const rawStart = resolveRunningTurnStartMs({
      isRunning: true,
      serverActiveTurnStartedAt,
      sessionActiveTurnStartedAt:
        activeStreamSessionId === session.id ? session.activeTurnStartedAt : null,
      lastTurn,
      optimisticCreatedAt: optimisticMsg?.createdAt ?? null,
      fallbackAnchorMs:
        turnStartAnchorFloorRef.current ??
        localTurnSubmitMsRef.current ??
        runningStartRef.current,
      now,
    });
    const candidates: number[] = [];
    if (typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart > 0) {
      // Guard against future server clock skew (> now) resetting elapsed time to 0
      candidates.push(Math.min(rawStart, now));
    }
    if (
      typeof optimisticMsg?.createdAt === "number" &&
      Number.isFinite(optimisticMsg.createdAt) &&
      optimisticMsg.createdAt > 0
    ) {
      candidates.push(optimisticMsg.createdAt);
    }
    if (
      typeof localTurnSubmitMsRef.current === "number" &&
      Number.isFinite(localTurnSubmitMsRef.current) &&
      localTurnSubmitMsRef.current > 0
    ) {
      candidates.push(localTurnSubmitMsRef.current);
    }
    if (
      typeof turnStartAnchorFloorRef.current === "number" &&
      Number.isFinite(turnStartAnchorFloorRef.current) &&
      turnStartAnchorFloorRef.current > 0
    ) {
      candidates.push(turnStartAnchorFloorRef.current);
    }
    const anchored = candidates.length > 0 ? Math.min(...candidates) : now;
    turnStartAnchorFloorRef.current = anchored;
    return anchored;
  }, [
    isTurnTimingActive,
    serverActiveTurnStartedAt,
    activeStreamSessionId,
    session.id,
    session.activeTurnStartedAt,
    lastTurn,
    optimisticMsg?.createdAt,
  ]);

  useEffect(() => {
    runningStartRef.current = isTurnTimingActive ? anchoredTurnStartMs : null;
  }, [isTurnTimingActive, anchoredTurnStartMs]);

  // Ref-only bottom-follow callback invoked by `<ActiveLiveTurnSlot>` leaf on 60fps frames (0 parent re-renders)
  const notifyLiveStreamFrame = useCallback(() => {
    if (
      !shouldAutoFollowScroll({
        isRunning: isRunningRef.current,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: hasOptimisticMsgRef.current,
        userAtBottom: userAtBottomRef.current,
        userLockedReading: userLockedReadingRef.current,
      })
    ) {
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    el.scrollTop = el.scrollHeight;
  }, []);
  const latestFinalTurnIndex = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]!.assistantFinal) return turns[i]!.turnIndex;
    }
    return null;
  }, [turns]);

  const persistCurrentScrollSnapshot = useCallback((sessionIdOverride?: string) => {
    const sid = sessionIdOverride ?? activeStreamSessionIdRef.current;
    const el = scrollContainerRef.current;
    if (!sid || !el || !initialScrollDoneRef.current) return;
    const anchor = captureScrollAnchorFromContainer(el);
    saveSessionScrollPosition(sid, {
      wasAtBottom: userAtBottomRef.current && !userLockedReadingRef.current,
      scrollTop: el.scrollTop,
      anchorTurnIndex: anchor.anchorTurnIndex,
      anchorOffsetPx: anchor.anchorOffsetPx,
      visibleTurnCount: visibleTurnCountRef.current,
    });
  }, []);

  const scheduleReadingBlockAnchorCapture = useCallback(() => {
    if (typeof window === "undefined") {
      const target = scrollContainerRef.current;
      if (target && Date.now() >= anchorCompensatingUntilRef.current) {
        readingBlockAnchorRef.current = captureVisibleReadingBlockAnchor(target);
      }
      return;
    }
    if (scrollAnchorCaptureRafRef.current !== null) return;
    scrollAnchorCaptureRafRef.current = window.requestAnimationFrame(() => {
      scrollAnchorCaptureRafRef.current = null;
      const target = scrollContainerRef.current;
      if (target && Date.now() >= anchorCompensatingUntilRef.current) {
        readingBlockAnchorRef.current = captureVisibleReadingBlockAnchor(target);
      }
    });
  }, []);

  const scheduleDebouncedScrollPersist = useCallback(() => {
    const targetSessionId = activeStreamSessionIdRef.current;
    if (scrollPersistTimerRef.current !== null) {
      clearTimeout(scrollPersistTimerRef.current);
    }
    scrollPersistTimerRef.current = setTimeout(() => {
      scrollPersistTimerRef.current = null;
      if (activeStreamSessionIdRef.current !== targetSessionId) return;
      if (initialScrollDoneRef.current) {
        persistCurrentScrollSnapshot(targetSessionId);
      }
    }, SCROLL_SNAPSHOT_PERSIST_DEBOUNCE_MS);
  }, [persistCurrentScrollSnapshot]);

  // Save reading position on unmount BEFORE DOM node detaches (`useLayoutEffect` cleanup)
  useLayoutEffect(() => {
    const sid = activeStreamSessionId;
    return () => {
      if (scrollAnchorCaptureRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(scrollAnchorCaptureRafRef.current);
        scrollAnchorCaptureRafRef.current = null;
      }
      if (scrollPersistTimerRef.current !== null) {
        clearTimeout(scrollPersistTimerRef.current);
        scrollPersistTimerRef.current = null;
      }
      persistCurrentScrollSnapshot(sid);
    };
  }, [activeStreamSessionId, persistCurrentScrollSnapshot]);

  // Keep saved snapshot's `visibleTurnCount` up to date whenever user expands earlier turns
  useEffect(() => {
    if (initialScrollDoneRef.current) {
      persistCurrentScrollSnapshot();
    }
  }, [visibleTurnCount, persistCurrentScrollSnapshot]);

  // Detect new durable events arriving while user is scrolled up reading history
  useEffect(() => {
    const maxSeq =
      effectiveEvents.length > 0 ? effectiveEvents[effectiveEvents.length - 1]!.seq : 0;
    if (maxSeq <= 0) return;
    if (seenMaxSeqRef.current === 0) {
      seenMaxSeqRef.current = maxSeq;
      return;
    }
    if (maxSeq > seenMaxSeqRef.current) {
      if (userLockedReadingRef.current || !userAtBottomRef.current) {
        setHasUnseenNewContent(true);
      } else {
        seenMaxSeqRef.current = maxSeq;
      }
    }
  }, [effectiveEvents]);

  const pinContainerToBottom = useCallback(
    (behavior: ScrollBehavior = "instant") => {
      const el = scrollContainerRef.current;
      const guardMs = behavior === "smooth" ? 450 : PROGRAMMATIC_SCROLL_GUARD_MS;
      programmaticScrollGuardUntilRef.current = Date.now() + guardMs;
      userAtBottomRef.current = true;
      userLockedReadingRef.current = false;
      setShowScrollBottomBtn(false);
      setHasUnseenNewContent(false);
      if (eventsRef.current.length > 0) {
        seenMaxSeqRef.current = eventsRef.current[eventsRef.current.length - 1]!.seq;
      }
      if (!el) return;
      if (behavior === "auto" || behavior === "instant") {
        el.scrollTop = el.scrollHeight;
      } else {
        el.scrollTo({ top: el.scrollHeight, behavior });
      }
      if (initialScrollDoneRef.current) {
        saveSessionScrollPosition(activeStreamSessionIdRef.current, {
          wasAtBottom: true,
          scrollTop: el.scrollHeight,
          anchorTurnIndex: null,
          anchorOffsetPx: 0,
          visibleTurnCount: visibleTurnCountRef.current,
        });
      }
    },
    [],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      pendingSubmitPinRef.current = false;
      pinContainerToBottom(behavior);
    },
    [pinContainerToBottom],
  );

  // Explicitly unlocks reading lock and pins viewport to bottom when the user actively submits
  // a new message, quick reply, or mid-turn live steer.
  const onUserSubmittedMessage = useCallback(() => {
    const now = Date.now();
    const next = resolveScrollStateOnUserSubmit();
    if (!isRunningRef.current || localTurnSubmitMsRef.current === null) {
      localTurnSubmitMsRef.current = now;
      turnStartAnchorFloorRef.current = now;
    }
    pendingSubmitPinRef.current = true;
    programmaticScrollGuardUntilRef.current = now + PROGRAMMATIC_SCROLL_GUARD_MS;
    userAtBottomRef.current = next.userAtBottom;
    userLockedReadingRef.current = next.userLockedReading;
    setShowScrollBottomBtn(next.showScrollBottomBtn);
    setHasUnseenNewContent(false);
    if (eventsRef.current.length > 0) {
      seenMaxSeqRef.current = eventsRef.current[eventsRef.current.length - 1]!.seq;
    }

    if (submitScrollRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(submitScrollRafRef.current);
      submitScrollRafRef.current = null;
    }

    const el = scrollContainerRef.current;
    if (el && next.shouldScrollToBottom) {
      el.scrollTop = el.scrollHeight;
    }

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      submitScrollRafRef.current = window.requestAnimationFrame(() => {
        submitScrollRafRef.current = null;
        const container = scrollContainerRef.current;
        if (!container || userLockedReadingRef.current) return;
        programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
        container.scrollTop = container.scrollHeight;
        userAtBottomRef.current = true;
        setShowScrollBottomBtn(false);
      });
    }
  }, []);

  // Synchronously pin to bottom AFTER optimistic user bubble, optimistic -> persisted TurnBlock
  // handoff, standalone -> attached live shell swap, or live steer commits to DOM.
  // Keeps `pendingSubmitPinRef` armed across the entire `optimisticMsg` lifecycle until the
  // persisted TurnBlock replaces it so WKWebView/Chromium scroll clamping can never jump backward.
  const lastTurnSteerCount = lastTurn?.steers.length ?? 0;
  const prevSteerCountRef = useRef<{ sessionId: string; count: number }>({
    sessionId: activeStreamSessionId,
    count: lastTurnSteerCount,
  });
  const prevOptimisticPresentRef = useRef<{ sessionId: string; present: boolean }>({
    sessionId: activeStreamSessionId,
    present: Boolean(optimisticMsg),
  });
  const prevLiveAttachesRef = useRef<{ sessionId: string; attached: boolean }>({
    sessionId: activeStreamSessionId,
    attached: liveAttachesToLastTurn,
  });
  useLayoutEffect(() => {
    const steerIncreased =
      prevSteerCountRef.current.sessionId === activeStreamSessionId &&
      lastTurnSteerCount > prevSteerCountRef.current.count;
    prevSteerCountRef.current = { sessionId: activeStreamSessionId, count: lastTurnSteerCount };

    const optimisticHandoff =
      prevOptimisticPresentRef.current.sessionId === activeStreamSessionId &&
      prevOptimisticPresentRef.current.present &&
      !optimisticMsg;
    prevOptimisticPresentRef.current = {
      sessionId: activeStreamSessionId,
      present: Boolean(optimisticMsg),
    };

    const liveAttachHandoff =
      prevLiveAttachesRef.current.sessionId === activeStreamSessionId &&
      !prevLiveAttachesRef.current.attached &&
      liveAttachesToLastTurn;
    prevLiveAttachesRef.current = {
      sessionId: activeStreamSessionId,
      attached: liveAttachesToLastTurn,
    };

    const shouldPin =
      !userLockedReadingRef.current &&
      (pendingSubmitPinRef.current ||
        Boolean(optimisticMsg) ||
        (optimisticHandoff && userAtBottomRef.current) ||
        (liveAttachHandoff && userAtBottomRef.current) ||
        (steerIncreased && userAtBottomRef.current));
    if (!shouldPin) return;

    const el = scrollContainerRef.current;
    if (!el) return;
    programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    el.scrollTop = el.scrollHeight;
    lastScrollHeightRef.current = el.scrollHeight;
    userAtBottomRef.current = true;
    setShowScrollBottomBtn(false);
    // Keep `pendingSubmitPinRef` ARMED while `optimisticMsg` is mounted so the subsequent
    // `optimistic -> persisted TurnBlock` handoff synchronously pins before paint!
    if (!optimisticMsg && (optimisticHandoff || liveAttachHandoff || steerIncreased)) {
      pendingSubmitPinRef.current = false;
    }
  }, [
    activeStreamSessionId,
    optimisticMsg,
    turns.length,
    lastTurnSteerCount,
    hasLiveStream,
    liveAttachesToLastTurn,
  ]);

  // Cleanup any pending submit/selection scroll rAF on unmount
  useEffect(() => {
    return () => {
      if (submitScrollRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(submitScrollRafRef.current);
        submitScrollRafRef.current = null;
      }
      if (selectionAnchorRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(selectionAnchorRafRef.current);
        selectionAnchorRafRef.current = null;
      }
    };
  }, []);

  const applySelectionAnchorCompensation = useCallback((container: HTMLElement): boolean => {
    const lock = selectionAnchorLockRef.current;
    if (!lock) return false;
    if (Date.now() > lock.expiresAtMs) {
      selectionAnchorLockRef.current = null;
      return false;
    }
    const currentTopRel = measureSelectionAnchorTopRelativeToContainer(container, lock);
    if (currentTopRel === null) return false;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const nextScrollTop = computeAnchorCompensationScrollTop({
      currentTopRelativeToContainer: currentTopRel,
      targetOffsetPx: lock.targetOffsetPx,
      containerClientHeight: container.clientHeight,
      currentScrollTop: container.scrollTop,
      maxScrollTop,
      clampToComfortBand: true,
    });
    if (Math.abs(nextScrollTop - container.scrollTop) > 0.5) {
      anchorCompensatingUntilRef.current = Date.now() + 80;
      container.scrollTop = nextScrollTop;
    }
    return true;
  }, []);

  // Listen for high-priority selection scroll anchor locks (e.g. clicking `在旁聊中提问`)
  // so opening the docked RightInspector keeps the quoted text locked in view without bottom-pin hijack.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPinSelection = (evt: Event) => {
      const detail = (evt as CustomEvent<SelectionScrollAnchorDetail>).detail;
      if (!detail || detail.sessionId !== activeStreamSessionIdRef.current) return;
      selectionAnchorLockRef.current = {
        range: detail.range,
        blockElement: detail.blockElement,
        targetOffsetPx: detail.viewportOffsetPx,
        expiresAtMs: Date.now() + SELECTION_ANCHOR_LOCK_MS,
      };
      // Suppress bottom-pinning during inspector-open layout settle
      pendingSubmitPinRef.current = false;
      programmaticScrollGuardUntilRef.current = 0;
      userAtBottomRef.current = false;
      userLockedReadingRef.current = true;

      if (selectionAnchorRafRef.current !== null) {
        window.cancelAnimationFrame(selectionAnchorRafRef.current);
        selectionAnchorRafRef.current = null;
      }

      // Compensate across layout settle frames in case inspector opens via CSS grid/flex transition
      let framesRemaining = 12;
      const settleFrame = () => {
        selectionAnchorRafRef.current = null;
        const container = scrollContainerRef.current;
        const lock = selectionAnchorLockRef.current;
        if (!container || !lock || Date.now() > lock.expiresAtMs) {
          return;
        }
        applySelectionAnchorCompensation(container);
        framesRemaining -= 1;
        if (framesRemaining > 0) {
          selectionAnchorRafRef.current = window.requestAnimationFrame(settleFrame);
        }
      };
      selectionAnchorRafRef.current = window.requestAnimationFrame(settleFrame);
    };

    window.addEventListener(PIN_SELECTION_SCROLL_ANCHOR_EVENT, onPinSelection);
    return () => {
      window.removeEventListener(PIN_SELECTION_SCROLL_ANCHOR_EVENT, onPinSelection);
    };
  }, [applySelectionAnchorCompensation]);

  // ResizeObserver vertical bottom-anchor + horizontal-reflow reading-anchor compensation on
  // `.nous-stage-scroll` AND its inner stream column (keeps `overflow-anchor: none` intact!).
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (el.clientHeight > 0) {
      lastClientHeightRef.current = el.clientHeight;
    }
    if (el.clientWidth > 0) {
      lastClientWidthRef.current = el.clientWidth;
    }
    if (el.scrollHeight > 0) {
      lastScrollHeightRef.current = el.scrollHeight;
    }
    readingBlockAnchorRef.current = captureVisibleReadingBlockAnchor(el);

    if (typeof ResizeObserver === "undefined") return;
    const contentEl = el.firstElementChild;
    const observer = new ResizeObserver((entries) => {
      const container = scrollContainerRef.current;
      if (!container) return;

      let containerResized = false;
      let contentResized = false;
      for (const entry of entries) {
        if (entry.target === container) containerResized = true;
        else contentResized = true;
      }

      const prevClientWidth = lastClientWidthRef.current;
      const nextClientWidth = container.clientWidth;
      const widthChanged =
        prevClientWidth > 0 && nextClientWidth > 0 && prevClientWidth !== nextClientWidth;
      if (nextClientWidth > 0) {
        lastClientWidthRef.current = nextClientWidth;
      }

      // Priority 1: Active high-priority selection anchor lock (e.g. opening Side Chat from selection)
      if (selectionAnchorLockRef.current) {
        const applied = applySelectionAnchorCompensation(container);
        if (applied) {
          if (container.clientHeight > 0) {
            lastClientHeightRef.current = container.clientHeight;
          }
          const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
          const canScroll = container.scrollHeight > container.clientHeight + 80;
          setShowScrollBottomBtn(distance >= 72 && canScroll);
          return;
        }
      }

      // Priority 2: Horizontal reflow (opening/closing/resizing RightInspector or window resize)
      if (widthChanged) {
        if (userLockedReadingRef.current || !userAtBottomRef.current) {
          const anchor = readingBlockAnchorRef.current;
          if (anchor && container.contains(anchor.element)) {
            const containerRect = container.getBoundingClientRect();
            const blockRect = anchor.element.getBoundingClientRect();
            if (blockRect.height > 0) {
              const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
              const nextTop = computeAnchorCompensationScrollTop({
                currentTopRelativeToContainer: blockRect.top - containerRect.top,
                targetOffsetPx: anchor.viewportOffsetPx,
                containerClientHeight: container.clientHeight,
                currentScrollTop: container.scrollTop,
                maxScrollTop,
              });
              if (Math.abs(nextTop - container.scrollTop) > 0.5) {
                anchorCompensatingUntilRef.current = Date.now() + 80;
                container.scrollTop = nextTop;
              }
            }
          }
        } else if (container.scrollHeight > container.clientHeight) {
          anchorCompensatingUntilRef.current = Date.now() + 80;
          container.scrollTop = container.scrollHeight;
          setShowScrollBottomBtn(false);
        }
      }

      if (containerResized) {
        const nextClientHeight = container.clientHeight;
        if (nextClientHeight > 0) {
          const prevClientHeight = lastClientHeightRef.current;
          lastClientHeightRef.current = nextClientHeight;
          if (prevClientHeight > 0 && prevClientHeight !== nextClientHeight) {
            const adj = resolveResizeScrollAdjustment({
              prevClientHeight,
              nextClientHeight,
              scrollHeight: container.scrollHeight,
              scrollTop: container.scrollTop,
              userAtBottom: userAtBottomRef.current,
              userLockedReading: userLockedReadingRef.current,
            });
            userAtBottomRef.current = adj.nextUserAtBottom;
            userLockedReadingRef.current = adj.nextUserLockedReading;
            if (adj.shouldPinToBottom && adj.nextScrollTop !== null) {
              programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
              container.scrollTop = adj.nextScrollTop;
              setShowScrollBottomBtn(false);
            }
          }
        }
      }

      if (
        contentResized &&
        userAtBottomRef.current &&
        !userLockedReadingRef.current &&
        (isRunningRef.current ||
          hasOptimisticMsgRef.current ||
          pendingSubmitPinRef.current ||
          Date.now() < programmaticScrollGuardUntilRef.current)
      ) {
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distance > 1) {
          programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
          container.scrollTop = container.scrollHeight;
          setShowScrollBottomBtn(false);
        }
      }

      if (container.scrollHeight > 0) {
        lastScrollHeightRef.current = container.scrollHeight;
      }
    });
    observer.observe(el);
    if (contentEl) {
      observer.observe(contentEl);
    }
    return () => {
      observer.disconnect();
    };
  }, [activeStreamSessionId, applySelectionAnchorCompensation]);

  // Explicit user scroll intent (wheel / touchmove / scrollbar pointerdown / keyboard scroll):
  // records fresh user gesture timestamp and immediately disarms programmatic auto-scroll when scrolling up.
  const handleUserScrollIntent = useCallback((directionHint?: "up" | "down" | "unknown") => {
    lastUserScrollIntentAtRef.current = Date.now();
    programmaticScrollGuardUntilRef.current = 0;
    pendingSubmitPinRef.current = false;
    selectionAnchorLockRef.current = null;
    if (selectionAnchorRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(selectionAnchorRafRef.current);
      selectionAnchorRafRef.current = null;
    }
    const el = scrollContainerRef.current;
    if (directionHint === "up") {
      if (submitScrollRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(submitScrollRafRef.current);
        submitScrollRafRef.current = null;
      }
      userLockedReadingRef.current = true;
      userAtBottomRef.current = false;
      return;
    }
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom >= 40) {
      userLockedReadingRef.current = true;
      userAtBottomRef.current = false;
    }
  }, []);

  const handleContainerScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const now = Date.now();
    const prevClientHeight = lastClientHeightRef.current;
    const currentClientHeight = el.clientHeight;
    const prevScrollHeight = lastScrollHeightRef.current;
    const currentScrollHeight = el.scrollHeight;
    const scrollHeightChanged =
      prevScrollHeight > 0 && currentScrollHeight > 0 && currentScrollHeight !== prevScrollHeight;
    if (currentScrollHeight > 0) {
      lastScrollHeightRef.current = currentScrollHeight;
    }
    const shrinkDelta =
      prevClientHeight > 0 && currentClientHeight > 0 && currentClientHeight < prevClientHeight
        ? prevClientHeight - currentClientHeight
        : 0;
    const distanceFromBottom = currentScrollHeight - el.scrollTop - currentClientHeight;
    const guardActive = now < programmaticScrollGuardUntilRef.current;
    const hasRecentUserIntent =
      lastUserScrollIntentAtRef.current > 0 &&
      now >= lastUserScrollIntentAtRef.current &&
      now - lastUserScrollIntentAtRef.current <= USER_SCROLL_INTENT_UNLOCK_WINDOW_MS;
    const isLayoutOrActiveTurnShift = Boolean(
      scrollHeightChanged ||
        shrinkDelta > 0 ||
        guardActive ||
        isRunningRef.current ||
        hasOptimisticMsgRef.current ||
        pendingSubmitPinRef.current,
    );
    const nextLockState = resolveScrollLockStateOnScroll({
      distanceFromBottom,
      prevUserLockedReading: userLockedReadingRef.current,
      nowMs: now,
      lastUserScrollIntentAtMs: lastUserScrollIntentAtRef.current,
      clientHeightShrinkDelta: shrinkDelta,
      prevUserAtBottom: userAtBottomRef.current,
      isProgrammaticScrollGuardActive: guardActive,
      isLayoutOrActiveTurnShift,
    });
    if (
      (shrinkDelta > 0 || guardActive || (isLayoutOrActiveTurnShift && !hasRecentUserIntent)) &&
      nextLockState.userAtBottom &&
      !nextLockState.userLockedReading
    ) {
      if (shrinkDelta > 0) {
        lastClientHeightRef.current = currentClientHeight;
      }
      if (distanceFromBottom > 1) {
        programmaticScrollGuardUntilRef.current = Math.max(
          programmaticScrollGuardUntilRef.current,
          now + PROGRAMMATIC_SCROLL_GUARD_MS,
        );
        el.scrollTop = el.scrollHeight;
        lastScrollHeightRef.current = el.scrollHeight;
      }
    }
    userAtBottomRef.current = nextLockState.userAtBottom;
    userLockedReadingRef.current = nextLockState.userLockedReading;
    if (nextLockState.userAtBottom && !nextLockState.userLockedReading) {
      setHasUnseenNewContent(false);
      if (eventsRef.current.length > 0) {
        seenMaxSeqRef.current = eventsRef.current[eventsRef.current.length - 1]!.seq;
      }
    }
    const canScroll = el.scrollHeight > currentClientHeight + 80;
    setShowScrollBottomBtn(!nextLockState.userAtBottom && canScroll);

    if (now >= anchorCompensatingUntilRef.current) {
      scheduleReadingBlockAnchorCapture();
    }

    if (initialScrollDoneRef.current && !loadingEvents) {
      scheduleDebouncedScrollPersist();
    }

    // Auto-trigger loading next prior generation when user scrolls near the top (§4.2 #1)
    if (
      initialScrollDoneRef.current &&
      canScroll &&
      el.scrollTop <= 72 &&
      !hasMoreEvents &&
      !loadingEarlierEvents &&
      !loadingPriorGenRef.current &&
      unloadedPriorGenerations.length > 0
    ) {
      if (now - autoTopLoadCooldownAtRef.current >= 650) {
        autoTopLoadCooldownAtRef.current = now;
        void handleLoadPriorGeneration();
      }
    }
  }, [
    hasMoreEvents,
    loadingEarlierEvents,
    loadingEvents,
    unloadedPriorGenerations.length,
    handleLoadPriorGeneration,
    scheduleReadingBlockAnchorCapture,
    scheduleDebouncedScrollPersist,
  ]);

  // Initial scroll placement once events load (runs synchronously before paint via `useLayoutEffect`):
  // 1. Explicit `highlightTurnIndex` always takes priority.
  // 2. Saved reading position (`!wasAtBottom`) restores exact `[data-turn-index]` anchor + offset
  //    and preserves `userLockedReading = true`.
  // 3. Otherwise snaps cleanly to bottom with programmatic scroll guard.
  useLayoutEffect(() => {
    if (loadingEvents || initialScrollDoneRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    initialScrollDoneRef.current = true;
    const saved = pendingRestoreScrollRef.current;
    pendingRestoreScrollRef.current = null;

    if (highlightTurnIndex !== null && highlightTurnIndex !== undefined) {
      return; // handled by highlight effect below
    }

    if (saved && !saved.wasAtBottom && (turns.length > 0 || loadedPriorSegments.length > 0)) {
      const targetTop = computeRestoredScrollTop(el, saved);
      el.scrollTop = targetTop;
      userAtBottomRef.current = false;
      userLockedReadingRef.current = true;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const canScroll = el.scrollHeight > el.clientHeight + 80;
      setShowScrollBottomBtn(distanceFromBottom >= 72 && canScroll);
      readingBlockAnchorRef.current = captureVisibleReadingBlockAnchor(el);
      return;
    }

    if (turns.length === 0 && loadedPriorSegments.length === 0) {
      el.scrollTop = 0;
      userAtBottomRef.current = true;
      userLockedReadingRef.current = false;
      setShowScrollBottomBtn(false);
      return;
    }

    const hasConclusionOrMultiple =
      isRunning ||
      turns.length > 1 ||
      loadedPriorSegments.length > 0 ||
      turns.some((t) => Boolean(t.assistantFinal || t.error));

    if (hasConclusionOrMultiple) {
      programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = 0;
    }
    lastScrollHeightRef.current = el.scrollHeight;
    userAtBottomRef.current = true;
    userLockedReadingRef.current = false;
    setShowScrollBottomBtn(false);
    if (eventsRef.current.length > 0) {
      seenMaxSeqRef.current = eventsRef.current[eventsRef.current.length - 1]!.seq;
    }
  }, [loadingEvents, isRunning, turns, loadedPriorSegments.length, highlightTurnIndex]);

  // Jump & highlight target turn when navigated from CommandPalette search (P1-14)
  useEffect(() => {
    if (loadingEvents || highlightTurnIndex === null || highlightTurnIndex === undefined) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(`[data-turn-index="${highlightTurnIndex}"]`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashedTurn(highlightTurnIndex);
      const timer = window.setTimeout(() => {
        setFlashedTurn(null);
        onClearHighlightTurn?.();
      }, 2400);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [loadingEvents, highlightTurnIndex, turns.length, onClearHighlightTurn]);

  // Final bottom-pin on active turn settlement (`unsettled -> settled`):
  // runs synchronously before paint so newly mounted footer actions/telemetry never push a
  // bottom-pinned user away from the bottom or flash the scroll-to-bottom button, while
  // preserving strictly 0px scroll drift when the user is reading earlier history.
  useLayoutEffect(() => {
    if (loadingEvents) return;
    const prev = prevLastTurnSettlementRef.current;
    const shouldPin = shouldPinBottomOnTurnSettlement({
      loadingEvents,
      prev,
      activeStreamSessionId,
      currentTurnIndex: currentLastTurnIdx,
      currentSettled: isLastTurnSettled,
      userAtBottom: userAtBottomRef.current,
      userLockedReading: userLockedReadingRef.current,
    });
    prevLastTurnSettlementRef.current = {
      sessionId: activeStreamSessionId,
      turnIndex: currentLastTurnIdx,
      settled: isLastTurnSettled,
      wasActive: Boolean(isRunning || optimisticMsg || effectiveLiveText || effectiveLiveThinking),
    };
    if (!shouldPin) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    el.scrollTop = el.scrollHeight;
    lastScrollHeightRef.current = el.scrollHeight;
    userAtBottomRef.current = true;
    setShowScrollBottomBtn(false);
  }, [
    loadingEvents,
    activeStreamSessionId,
    currentLastTurnIdx,
    isLastTurnSettled,
    isRunning,
    optimisticMsg,
    effectiveLiveText,
    effectiveLiveThinking,
  ]);

  // ONLY auto-follow scroll during ACTIVE streaming or new optimistic turn — NEVER on idle sessions or while reading
  useEffect(() => {
    if (
      !shouldAutoFollowScroll({
        isRunning,
        hasLiveText: Boolean(effectiveLiveText),
        hasLiveThinking: Boolean(effectiveLiveThinking),
        hasOptimisticMsg: Boolean(optimisticMsg),
        userAtBottom: userAtBottomRef.current,
        userLockedReading: userLockedReadingRef.current,
      })
    ) {
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    programmaticScrollGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    el.scrollTop = el.scrollHeight;
  }, [isRunning, effectiveLiveText, effectiveLiveThinking, optimisticMsg, turns.length, effectiveEvents.length]);

  const effectiveRolloverCount = Math.max(
    rolloverChain?.rolloverCount ?? 0,
    rolloverChainInfo.segments.length > 1 ? rolloverChainInfo.segments.length - 1 : 0,
  );
  const rolloverBadgeLabel = formatRolloverBadge(effectiveRolloverCount);

  const unloadedPriorAnchorLabel = useMemo(() => {
    if (unloadedPriorGenerations.length === 0) return "";
    const first = unloadedPriorGenerations[0]!;
    const last = unloadedPriorGenerations[unloadedPriorGenerations.length - 1]!;
    const startClock = formatShortHM(first.createdAt);
    const endClock = formatShortHM(last.closedAt ?? last.updatedAt);
    const timeRange =
      startClock && endClock && startClock !== endClock
        ? `${startClock}–${endClock}`
        : startClock || endClock;
    const genRange =
      unloadedPriorGenerations.length === 1
        ? `Gen#${first.generationIndex}`
        : `Gen#${first.generationIndex} ~ Gen#${last.generationIndex}`;
    return timeRange
      ? `↑ 展开加载更早的历史章节（${genRange} · ${timeRange}）`
      : `↑ 展开加载更早的历史章节（${genRange}）`;
  }, [unloadedPriorGenerations]);

  const resolveRolloverDividerMeta = useCallback(
    (
      fromGen: RolloverChainGeneration,
      toSessionId: string,
      toGenIndex: number,
      toGen?: RolloverChainGeneration | null,
    ) => {
      const key = `${fromGen.sessionId}->${toSessionId}`;
      const liveTrans = inPlaceTransitions[key];
      return {
        fromSessionId: fromGen.sessionId,
        toSessionId,
        toGenerationIndex: liveTrans?.toGenerationIndex ?? toGen?.generationIndex ?? toGenIndex,
        timestamp: liveTrans?.timestamp ?? fromGen.closedAt ?? toGen?.createdAt ?? fromGen.updatedAt,
        isJustNow: Boolean(liveTrans?.isJustNow),
        rolloverReason: liveTrans?.rolloverReason ?? fromGen.rolloverReason ?? toGen?.rolloverReason ?? null,
        continuityBrief:
          liveTrans?.continuityBrief ?? fromGen.continuityBrief ?? toGen?.continuityBrief ?? null,
        priorMetrics: liveTrans?.priorMetrics ?? {
          turnCount: fromGen.turnCount,
          stepCount: fromGen.stepCount,
          tokens: fromGen.tokens,
        },
      };
    },
    [inPlaceTransitions],
  );

  const toggleBookmark = useCallback(
    (turnIndex: number) => {
      toggleTurnBookmark(activeStreamSessionId, turnIndex, undefined, { hubUrl });
    },
    [activeStreamSessionId, hubUrl],
  );

  const jumpToTurn = useCallback(
    (turnIndex: number) => {
      userAtBottomRef.current = false;
      userLockedReadingRef.current = true;
      outlineJumpSeqRef.current += 1;
      setOutlineJumpTarget({ turnIndex, seq: outlineJumpSeqRef.current });
      setOutlineFlashedTurn(turnIndex);
      if (typeof window !== "undefined") {
        if (outlineFlashTimerRef.current !== null) {
          window.clearTimeout(outlineFlashTimerRef.current);
        }
        outlineFlashTimerRef.current = window.setTimeout(() => {
          outlineFlashTimerRef.current = null;
          setOutlineFlashedTurn(null);
        }, 1800);
      }
    },
    [],
  );

  const jumpToEdge = useCallback(
    (edge: "top" | "bottom") => {
      if (edge === "bottom") {
        scrollToBottom("smooth");
        return;
      }
      if (turns.length > 0) {
        jumpToTurn(turns[0]!.turnIndex);
        return;
      }
      const el = scrollContainerRef.current;
      if (el) {
        userAtBottomRef.current = false;
        userLockedReadingRef.current = true;
        el.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [scrollToBottom, turns, jumpToTurn],
  );

  useEffect(() => {
    const combinedEvents =
      loadedPriorSegments.length > 0
        ? [...loadedPriorSegments.flatMap((seg) => seg.events), ...effectiveEvents]
        : effectiveEvents;
    publishSessionTimelineEvents(activeStreamSessionId, combinedEvents);
    if (session.id !== activeStreamSessionId) {
      publishSessionTimelineEvents(session.id, combinedEvents);
    }
  }, [activeStreamSessionId, session.id, loadedPriorSegments, effectiveEvents]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onJumpEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<JumpToSessionTurnDetail>).detail;
      if (!detail) return;
      const matchesSession =
        detail.sessionId === activeStreamSessionId ||
        detail.sessionId === session.id ||
        detail.targetSessionId === activeStreamSessionId;
      if (!matchesSession) return;
      if (!detail.targetSessionId || detail.targetSessionId === activeStreamSessionId) {
        jumpToTurn(detail.turnIndex);
        return;
      }
      const container = scrollContainerRef.current;
      if (!container) return;
      const targetKey = `${detail.targetSessionId}:${detail.turnIndex}`;
      const nodes = container.querySelectorAll<HTMLElement>("[data-turn-key]");
      for (const el of Array.from(nodes)) {
        if (el.getAttribute("data-turn-key") === targetKey) {
          userAtBottomRef.current = false;
          userLockedReadingRef.current = true;
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
      }
      jumpToTurn(detail.turnIndex);
    };
    window.addEventListener(JUMP_TO_SESSION_TURN_EVENT, onJumpEvent);
    return () => window.removeEventListener(JUMP_TO_SESSION_TURN_EVENT, onJumpEvent);
  }, [activeStreamSessionId, session.id, jumpToTurn]);

  useEffect(() => {
    setOutlineJumpTarget(null);
    setOutlineFlashedTurn(null);
    if (typeof window !== "undefined" && outlineFlashTimerRef.current !== null) {
      window.clearTimeout(outlineFlashTimerRef.current);
      outlineFlashTimerRef.current = null;
    }
  }, [activeStreamSessionId]);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && outlineFlashTimerRef.current !== null) {
        window.clearTimeout(outlineFlashTimerRef.current);
      }
    };
  }, []);

  return {
    activeStreamSessionId,
    activeStreamSessionIdRef,
    rolloverChainRef,
    loadedPriorSegments,
    loadingPriorGen,
    events: effectiveEvents,
    loadingEvents,
    hasMoreEvents,
    loadingEarlierEvents,
    loadedEarlierRef,
    optimisticMsg,
    setOptimisticMsg,
    runningElapsedMs,
    anchoredTurnStartMs,
    replayedLiveThinking,
    useLiveStoreForStream,
    notifyLiveStreamFrame,
    effectiveLiveText,
    effectiveLiveThinking,
    effectiveLiveStreamRate: liveStreamRate,
    flashedTurn,
    outlineJumpTarget,
    outlineFlashedTurn,
    bookmarkedTurns,
    toggleBookmark,
    jumpToTurn,
    jumpToEdge,
    scrollContainerRef,
    userAtBottomRef,
    userLockedReadingRef,
    showScrollBottomBtn,
    hasUnseenNewContent,
    visibleTurnCount,
    setVisibleTurnCount,
    isRunning,
    rolloverChainInfo,
    currentChainGen,
    priorChainGenerations,
    unloadedPriorGenerations,
    contextWaterLevel,
    delegationChildSessions,
    turns,
    eventsByTurn,
    priorSegmentTimelines,
    hasLiveStream,
    lastTurn,
    liveAttachesToLastTurn,
    latestFinalTurnIndex,
    effectiveRolloverCount,
    rolloverBadgeLabel,
    unloadedPriorAnchorLabel,
    lastProcessedLiveRolloverKeyRef,
    performSeamlessRolloverHandoff,
    handleLoadPriorGeneration,
    handleLoadEarlierEvents,
    scrollToBottom,
    onUserSubmittedMessage,
    handleContainerScroll,
    handleUserScrollIntent,
    resolveRolloverDividerMeta,
  };
}
