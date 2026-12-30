import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Code2,
  Compass,
  FileSearch,
  History,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import "../../styles/stage-composer-craft3.css";
import {
  formatNodeDisplay,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProjectSummary,
  type RolloverChainGeneration,
  type SessionSummary,
} from "../../lib/api.js";
import { type ConversationTurn } from "../../lib/chat-stream.js";
import { resolveScrollBottomPillState } from "../../lib/conversation-session-cache.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import type { LiveStreamRateSnapshot } from "../../lib/stream-rate.js";
import { ActiveLiveTurnSlot } from "./ActiveLiveTurnSlot.js";
import type { LoadedPriorSegment } from "./helpers.js";
import {
  RolloverChapterDivider,
  type RolloverDelegationSummary,
  type RolloverPlanProgressSummary,
  type RolloverPriorMetrics,
} from "./RolloverChapterDivider.js";
import { SelectionSidechatPill } from "./SelectionSidechatPill.js";
import { ConversationTurnBlock, type ConversationTurnBlockProps } from "./TurnBlock.js";

const EMPTY_TURN_EVENTS: DurableEventRecord[] = [];

export const TURN_WINDOW_THRESHOLD = 24;
export const TURN_WINDOW_INITIAL_COUNT = 20;
export const TURN_WINDOW_EXPAND_STEP = 20;
export const TURN_WINDOW_AUTO_EXPAND_TOP_PX = 120;
export const TURN_WINDOW_SETTLED_AWAY_PX = 180;
export const TURN_WINDOW_RECLAIM_BOTTOM_PX = 24;
export const TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX = 120;
export const TURN_WINDOW_EXPAND_RECLAIM_SUPPRESS_MS = 1200;

export interface ReclaimWindowTurnsParams {
  turnsLength: number;
  visibleTurnCount: number;
  loadingEvents: boolean;
  loadingEarlierEvents: boolean;
  findOpen: boolean;
  outlineJumpActive: boolean;
  distanceFromBottom: number;
  scrollTop: number;
  prevScrollTop: number;
  explicitBottomPin?: boolean;
  /** True only after user has actively scrolled away from the bottom (`> 120px`) since the last expand. */
  reclaimArmedAfterExpand?: boolean;
  lastExpandAtMs?: number;
  expandSuppressMs?: number;
  nowMs: number;
  lastReclaimAtMs: number;
  cooldownMs?: number;
}

/**
 * Pure guard for reclaiming expanded older turns back to `TURN_WINDOW_INITIAL_COUNT`
 * once the user safely re-pins to the bottom of a long conversation.
 */
export function shouldReclaimWindowedTurns(params: ReclaimWindowTurnsParams): boolean {
  const {
    turnsLength,
    visibleTurnCount,
    loadingEvents,
    loadingEarlierEvents,
    findOpen,
    outlineJumpActive,
    distanceFromBottom,
    scrollTop,
    prevScrollTop,
    explicitBottomPin = false,
    reclaimArmedAfterExpand = true,
    lastExpandAtMs = 0,
    expandSuppressMs = TURN_WINDOW_EXPAND_RECLAIM_SUPPRESS_MS,
    nowMs,
    lastReclaimAtMs,
    cooldownMs = 500,
  } = params;
  if (turnsLength <= TURN_WINDOW_THRESHOLD) return false;
  if (visibleTurnCount <= TURN_WINDOW_INITIAL_COUNT) return false;
  if (loadingEvents || loadingEarlierEvents || findOpen || outlineJumpActive) return false;
  if (nowMs - lastReclaimAtMs <= cooldownMs) return false;
  if (explicitBottomPin) return true;
  if (!reclaimArmedAfterExpand) return false;
  if (lastExpandAtMs > 0 && nowMs - lastExpandAtMs <= expandSuppressMs) return false;
  if (distanceFromBottom > TURN_WINDOW_RECLAIM_BOTTOM_PX) return false;
  // Require actual downward progress into bottom edge so upward scrolling never reclaims
  return scrollTop > prevScrollTop;
}

export interface AutoExpandWindowScrollParams {
  loadingEvents: boolean;
  hiddenCount: number;
  scrollTop: number;
  prevScrollTop: number;
  hasScrolledAwayFromTop: boolean;
  nowMs: number;
  lastAutoExpandAtMs: number;
  cooldownMs?: number;
}

/**
 * Pure guard for scroll-near-top auto-expansion of progressive turn windowing.
 * Prevents initial downward smooth scroll-to-bottom (0 -> 40 -> 90 -> ... -> scrollHeight)
 * from falsely triggering top-edge auto-expansion and aborting initial bottom placement.
 */
export function shouldAutoExpandWindowedTurns(params: AutoExpandWindowScrollParams): boolean {
  const {
    loadingEvents,
    hiddenCount,
    scrollTop,
    prevScrollTop,
    hasScrolledAwayFromTop,
    nowMs,
    lastAutoExpandAtMs,
    cooldownMs = 350,
  } = params;
  if (loadingEvents || hiddenCount <= 0) return false;
  if (!hasScrolledAwayFromTop) return false;
  if (scrollTop >= TURN_WINDOW_AUTO_EXPAND_TOP_PX) return false;
  if (scrollTop >= prevScrollTop) return false;
  return nowMs - lastAutoExpandAtMs > cooldownMs;
}

export interface WindowedTurnSlice<T> {
  visibleTurns: T[];
  hiddenCount: number;
  startIndex: number;
}

/**
 * Progressive turn windowing helper for long sessions:
 * when `turns.length > threshold` (default 24), initially renders only the latest `initialWindow`
 * (default 20) turns and returns `hiddenCount` so the DOM stays lightweight (< 800 nodes).
 */
export function computeWindowedTurnSlice<T>(
  turns: readonly T[],
  visibleCount: number = TURN_WINDOW_INITIAL_COUNT,
  threshold: number = TURN_WINDOW_THRESHOLD,
  initialWindow: number = TURN_WINDOW_INITIAL_COUNT,
): WindowedTurnSlice<T> {
  if (turns.length <= threshold) {
    return {
      visibleTurns: [...turns],
      hiddenCount: 0,
      startIndex: 0,
    };
  }
  const keep = Math.min(turns.length, Math.max(initialWindow, visibleCount));
  const startIndex = Math.max(0, turns.length - keep);
  return {
    visibleTurns: turns.slice(startIndex),
    hiddenCount: startIndex,
    startIndex,
  };
}

/**
 * Extracts searchable plain text from a conversation turn (user prompt, final answer,
 * narrations, thinking, steers, child reports, errors, and tool labels/details).
 */
export function extractTurnSearchableText(turn: ConversationTurn): string {
  const parts: string[] = [];
  if (turn.userEvent?.text) parts.push(turn.userEvent.text);
  if (turn.assistantFinal?.finalText) parts.push(turn.assistantFinal.finalText);
  if (turn.thinkingText) parts.push(turn.thinkingText);
  if (turn.narrationSegments) {
    for (const seg of turn.narrationSegments) {
      if (seg.text) parts.push(seg.text);
    }
  }
  for (const rep of turn.childReports) {
    if (rep.botName) parts.push(rep.botName);
    if (rep.body) parts.push(rep.body);
  }
  for (const st of turn.steers) {
    if (st.text) parts.push(st.text);
  }
  for (const tool of turn.tools) {
    if (tool.label) parts.push(tool.label);
    if (tool.detail) parts.push(tool.detail);
  }
  if (turn.error?.message) parts.push(turn.error.message);
  if (turn.wakeupNotices) {
    for (const notice of turn.wakeupNotices) {
      if (notice.wakeupName) parts.push(notice.wakeupName);
      if (notice.wakeupId) parts.push(notice.wakeupId);
      if (notice.cancelledBySessionTitle) parts.push(notice.cancelledBySessionTitle);
      if (notice.cancelledBySessionId) parts.push(notice.cancelledBySessionId);
      if (notice.reason) parts.push(notice.reason);
    }
  }
  return parts.join("\n");
}

/**
 * Finds ordered turn keys whose text matches `query` (case-insensitive substring match).
 */
export function findMatchingTurnKeys(
  entries: ReadonlyArray<{ key: string; turn: ConversationTurn }>,
  query: string,
): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const matches: string[] = [];
  for (const entry of entries) {
    if (extractTurnSearchableText(entry.turn).toLowerCase().includes(normalized)) {
      matches.push(entry.key);
    }
  }
  return matches;
}

/**
 * Steps active search match index forward (+1) or backward (-1) with wrap-around.
 */
export function stepSearchMatchIndex(currentIndex: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return delta === 1 ? 0 : total - 1;
  }
  return (currentIndex + delta + total) % total;
}

/**
 * Pure guard for in-conversation `Cmd/Ctrl+F` shortcut scoping:
 * - Strictly ignores unfocused panes in Split View (prevents dual-open & focus theft).
 * - Defers to in-file search when focus is inside `[data-testid="inspector-files-pane"]`.
 */
export function shouldHandleConversationFindShortcut(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key">,
  opts: { isFocusedPane: boolean; activeElement?: Element | null },
): boolean {
  if (!opts.isFocusedPane) return false;
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") {
    return false;
  }
  const activeEl = opts.activeElement;
  if (activeEl && typeof activeEl.closest === "function" && activeEl.closest('[data-testid="inspector-files-pane"]')) {
    return false;
  }
  return true;
}

export type SharedTurnBlockProps = Omit<
  ConversationTurnBlockProps,
  "turn" | "turnEvents" | "segmentSessionId" | "readOnly" | "isCurrentSegment"
>;

export interface PriorSegmentTimelineItem {
  seg: LoadedPriorSegment;
  turns: ConversationTurn[];
  eventsByTurn: Map<number, DurableEventRecord[]>;
}

export interface RolloverDividerMeta {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  timestamp?: number | null;
  isJustNow: boolean;
  rolloverReason: string | null;
  continuityBrief: string | null;
  priorMetrics?: RolloverPriorMetrics | null;
  priorPlanProgress?: RolloverPlanProgressSummary | null;
  priorDelegations?: RolloverDelegationSummary[];
  onOpenChildSession?: (childSessionId: string, focusBotId?: string) => void;
}

export interface ConversationStreamListProps {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onContainerScroll: () => void;
  onUserScrollIntent?: (directionHint?: "up" | "down" | "unknown") => void;
  showScrollBottomBtn: boolean;
  onScrollToBottom: (behavior?: ScrollBehavior) => void;
  theme: "light" | "dark";
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  effectiveCwd: string;
  pasteShortcutLabel: string;
  isMobileViewport?: boolean;
  activeStreamSessionId: string;
  isViewingOlderSegment: boolean;
  unloadedPriorGenerationsCount: number;
  loadingPriorGen: boolean;
  unloadedPriorAnchorLabel: string;
  onLoadPriorGeneration: () => Promise<void>;
  priorSegmentTimelines: PriorSegmentTimelineItem[];
  priorChainGenerations: RolloverChainGeneration[];
  currentChainGen: RolloverChainGeneration | null;
  resolveRolloverDividerMeta: (
    fromGen: RolloverChainGeneration,
    toSessionId: string,
    toGenIndex: number,
    toGen?: RolloverChainGeneration | null,
  ) => RolloverDividerMeta;
  hasMoreEvents: boolean;
  loadingEvents: boolean;
  loadingEarlierEvents: boolean;
  onLoadEarlierEvents: () => Promise<void>;
  eventsLength: number;
  loadedPriorSegmentsLength: number;
  turns: ConversationTurn[];
  eventsByTurn: Map<number, DurableEventRecord[]>;
  optimisticMsg: { text: string; createdAt: number; clientMessageId?: string } | null;
  hasLiveStream: boolean;
  liveAttachesToLastTurn: boolean;
  liveText: string;
  liveThinking: string;
  liveStreamRate?: LiveStreamRateSnapshot | null;
  runningElapsedMs: number;
  anchoredTurnStartMs?: number | null;
  replayedLiveThinking?: string;
  useLiveStore?: boolean;
  onLiveStreamFrame?: () => void;
  onOpenFile: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  sharedTurnProps: SharedTurnBlockProps;
  /** True when this pane owns keyboard focus in Split View (defaults to true). */
  isFocusedPane?: boolean;
  /** Optional initial state for in-conversation Cmd/Ctrl+F find bar (useful for tests). */
  initialFindOpen?: boolean;
  initialFindQuery?: string;
  /** Optional target turn requested by the Conversation Turn Outline navigator. */
  outlineJumpTarget?: { turnIndex: number; seq: number } | null;
  /** Set of bookmarked turn indices for the active session (per-turn O(1) lookup). */
  bookmarkedTurns?: ReadonlySet<number>;
  /** Optional controlled visible turn count synced with per-session reading position memory. */
  visibleTurnCount?: number;
  onVisibleTurnCountChange?: (next: number) => void;
  /** True while the session has active live generation or streaming deltas. */
  isStreaming?: boolean;
  /** True when new durable content arrived while the user was scrolled up reading history. */
  hasUnseenNewContent?: boolean;
  /** Optional handler invoked when clicking a zero-state suggestion card (fills composer, never auto-sends). */
  onSelectSuggestion?: (promptText: string) => void;
}

function ConversationStreamListInner({
  scrollContainerRef,
  onContainerScroll,
  onUserScrollIntent,
  showScrollBottomBtn,
  onScrollToBottom,
  theme,
  session,
  bot,
  node,
  project,
  effectiveCwd,
  pasteShortcutLabel,
  isMobileViewport = false,
  activeStreamSessionId,
  isViewingOlderSegment,
  unloadedPriorGenerationsCount,
  loadingPriorGen,
  unloadedPriorAnchorLabel,
  onLoadPriorGeneration,
  priorSegmentTimelines,
  priorChainGenerations,
  currentChainGen,
  resolveRolloverDividerMeta,
  hasMoreEvents,
  loadingEvents,
  loadingEarlierEvents,
  onLoadEarlierEvents,
  eventsLength,
  loadedPriorSegmentsLength,
  turns,
  eventsByTurn,
  optimisticMsg,
  hasLiveStream,
  liveAttachesToLastTurn,
  liveText,
  liveThinking,
  liveStreamRate = null,
  runningElapsedMs,
  anchoredTurnStartMs = null,
  replayedLiveThinking = "",
  useLiveStore = false,
  onLiveStreamFrame,
  onOpenFile,
  linkContext,
  sharedTurnProps,
  isFocusedPane = true,
  initialFindOpen = false,
  initialFindQuery = "",
  outlineJumpTarget = null,
  bookmarkedTurns,
  visibleTurnCount: controlledVisibleTurnCount,
  onVisibleTurnCountChange,
  isStreaming = false,
  hasUnseenNewContent = false,
  onSelectSuggestion,
}: ConversationStreamListProps) {
  // Progressive turn windowing for long sessions (>24 turns -> render latest 20 initially)
  const [internalVisibleTurnCount, setInternalVisibleTurnCount] = useState<number>(
    TURN_WINDOW_INITIAL_COUNT,
  );
  const visibleTurnCount = controlledVisibleTurnCount ?? internalVisibleTurnCount;
  const visibleTurnCountRef = useRef<number>(visibleTurnCount);
  visibleTurnCountRef.current = visibleTurnCount;
  const setVisibleTurnCount = useCallback(
    (updater: number | ((prev: number) => number)) => {
      const next =
        typeof updater === "function" ? updater(visibleTurnCountRef.current) : updater;
      if (onVisibleTurnCountChange) {
        onVisibleTurnCountChange(next);
      } else {
        setInternalVisibleTurnCount(next);
      }
    },
    [onVisibleTurnCountChange],
  );
  const windowPrependAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(
    null,
  );
  const windowReclaimPinRef = useRef<{ active: boolean }>({ active: false });
  const autoExpandCooldownAtRef = useRef<number>(0);
  const lastExpandAtRef = useRef<number>(0);
  const reclaimArmedAfterExpandRef = useRef<boolean>(false);
  const lastReclaimAtRef = useRef<number>(0);
  const prevScrollTopRef = useRef<number>(0);
  const hasScrolledAwayFromTopRef = useRef<boolean>(false);
  const scrollbarDraggingRef = useRef<boolean>(false);

  useEffect(() => {
    if (controlledVisibleTurnCount === undefined) {
      setInternalVisibleTurnCount(TURN_WINDOW_INITIAL_COUNT);
    }
    windowPrependAnchorRef.current = null;
    windowReclaimPinRef.current.active = false;
    lastExpandAtRef.current = 0;
    reclaimArmedAfterExpandRef.current = false;
    prevScrollTopRef.current = 0;
    hasScrolledAwayFromTopRef.current = false;
  }, [activeStreamSessionId, controlledVisibleTurnCount === undefined]);

  const windowed = useMemo(
    () => computeWindowedTurnSlice(turns, visibleTurnCount),
    [turns, visibleTurnCount],
  );

  const expandEarlierTurns = useCallback(
    (minVisibleCount?: number) => {
      const container = scrollContainerRef.current;
      if (container) {
        windowPrependAnchorRef.current = {
          prevScrollHeight: container.scrollHeight,
          prevScrollTop: container.scrollTop,
        };
      }
      windowReclaimPinRef.current.active = false;
      // Disarm automatic bottom-reclaim across the prepend layout adjustment so clicking
      // `expand-earlier-turns-btn` while at `distBottom === 0` keeps newly expanded turns mounted
      // until the user actively scrolls away from the bottom and returns.
      lastExpandAtRef.current = Date.now();
      reclaimArmedAfterExpandRef.current = false;
      setVisibleTurnCount((prev) => {
        const nextStep = prev + TURN_WINDOW_EXPAND_STEP;
        return Math.min(turns.length, Math.max(nextStep, minVisibleCount ?? nextStep));
      });
    },
    [scrollContainerRef, turns.length, setVisibleTurnCount],
  );

  // Preserve exact scroll offset when expanding earlier windowed turns OR reclaiming back to bottom
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const anchor = windowPrependAnchorRef.current;
    if (anchor) {
      windowPrependAnchorRef.current = null;
      const delta = container.scrollHeight - anchor.prevScrollHeight;
      if (delta > 0) {
        container.scrollTop = anchor.prevScrollTop + delta;
      }
      // Keep prevScrollTopRef synced with the programmatic prepend offset so the browser's
      // asynchronous `scroll` event is never misclassified as downward user scrolling.
      prevScrollTopRef.current = container.scrollTop;
      return;
    }
    if (windowReclaimPinRef.current.active) {
      windowReclaimPinRef.current.active = false;
      // WKWebView scroll stability: synchronously re-pin to bottom immediately after
      // unmounting older turns above the viewport so visible bottom content never shifts.
      container.scrollTop = container.scrollHeight;
      prevScrollTopRef.current = container.scrollTop;
    }
  }, [windowed.visibleTurns.length, scrollContainerRef]);

  // In-Conversation Find Bar (`Cmd/Ctrl+F`) — strictly CJK IME safe
  const findIme = useImeCompositionGuard();
  const [findOpen, setFindOpen] = useState<boolean>(initialFindOpen);
  const [findQuery, setFindQuery] = useState<string>(initialFindQuery);
  const [activeMatchIdx, setActiveMatchIdx] = useState<number>(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const openFindBar = useCallback(() => {
    setFindOpen(true);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    }
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !isFocusedPane) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (
        shouldHandleConversationFindShortcut(e, {
          isFocusedPane,
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        })
      ) {
        e.preventDefault();
        openFindBar();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [openFindBar, isFocusedPane]);

  const allSearchEntries = useMemo(() => {
    const list: Array<{ key: string; turn: ConversationTurn }> = [];
    for (const item of priorSegmentTimelines) {
      for (const t of item.turns) {
        list.push({ key: `${item.seg.sessionId}:${t.turnIndex}`, turn: t });
      }
    }
    for (const t of turns) {
      list.push({ key: `${activeStreamSessionId}:${t.turnIndex}`, turn: t });
    }
    return list;
  }, [priorSegmentTimelines, turns, activeStreamSessionId]);

  const matchedTurnKeys = useMemo(
    () => (findOpen ? findMatchingTurnKeys(allSearchEntries, findQuery) : []),
    [findOpen, allSearchEntries, findQuery],
  );
  const matchedTurnKeySet = useMemo(() => new Set(matchedTurnKeys), [matchedTurnKeys]);

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery, activeStreamSessionId]);

  const clampedMatchIdx =
    matchedTurnKeys.length > 0
      ? Math.max(0, Math.min(activeMatchIdx, matchedTurnKeys.length - 1))
      : -1;
  const activeMatchKey = clampedMatchIdx >= 0 ? (matchedTurnKeys[clampedMatchIdx] ?? null) : null;

  // Auto-expand turn window if active Cmd+F match lives inside collapsed earlier turns, then scroll smoothly to it
  useEffect(() => {
    if (!findOpen || !activeMatchKey) return;
    const prefix = `${activeStreamSessionId}:`;
    if (activeMatchKey.startsWith(prefix)) {
      const turnIndex = Number(activeMatchKey.slice(prefix.length));
      const pos = turns.findIndex((t) => t.turnIndex === turnIndex);
      if (pos >= 0 && pos < windowed.startIndex) {
        lastExpandAtRef.current = Date.now();
        reclaimArmedAfterExpandRef.current = false;
        setVisibleTurnCount((prev) => Math.max(prev, turns.length - pos + 2));
        return;
      }
    }
    if (typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const nodes = container.querySelectorAll<HTMLElement>("[data-turn-key]");
      for (const el of Array.from(nodes)) {
        if (el.getAttribute("data-turn-key") === activeMatchKey) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [findOpen, activeMatchKey, activeStreamSessionId, turns, windowed.startIndex, scrollContainerRef]);

  const lastHandledOutlineJumpSeqRef = useRef<number>(0);

  // Auto-expand progressive turn window if an Outline jump targets a collapsed earlier turn, then scroll smoothly to it
  useEffect(() => {
    if (!outlineJumpTarget) return;
    const pos = turns.findIndex((t) => t.turnIndex === outlineJumpTarget.turnIndex);
    if (pos >= 0 && pos < windowed.startIndex) {
      setVisibleTurnCount((prev) => Math.max(prev, turns.length - pos + 2));
      return;
    }
    if (lastHandledOutlineJumpSeqRef.current === outlineJumpTarget.seq) return;
    lastHandledOutlineJumpSeqRef.current = outlineJumpTarget.seq;
    if (typeof window === "undefined") return;
    const targetKey = `${activeStreamSessionId}:${outlineJumpTarget.turnIndex}`;
    const raf = window.requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const byIndex = container.querySelector<HTMLElement>(
        `[data-turn-index="${outlineJumpTarget.turnIndex}"]`,
      );
      if (byIndex) {
        byIndex.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      const nodes = container.querySelectorAll<HTMLElement>("[data-turn-key]");
      for (const el of Array.from(nodes)) {
        if (el.getAttribute("data-turn-key") === targetKey) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [outlineJumpTarget, activeStreamSessionId, turns, windowed.startIndex, scrollContainerRef]);

  const handleStepMatch = useCallback(
    (delta: 1 | -1) => {
      setActiveMatchIdx((prev) => stepSearchMatchIndex(prev, matchedTurnKeys.length, delta));
    },
    [matchedTurnKeys.length],
  );

  const handleScroll = useCallback(() => {
    onContainerScroll();
    const el = scrollContainerRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const prevTop = prevScrollTopRef.current;
    prevScrollTopRef.current = currentTop;

    if (currentTop >= TURN_WINDOW_SETTLED_AWAY_PX) {
      hasScrolledAwayFromTopRef.current = true;
    }

    const now = Date.now();
    if (
      shouldAutoExpandWindowedTurns({
        loadingEvents,
        hiddenCount: windowed.hiddenCount,
        scrollTop: currentTop,
        prevScrollTop: prevTop,
        hasScrolledAwayFromTop: hasScrolledAwayFromTopRef.current,
        nowMs: now,
        lastAutoExpandAtMs: autoExpandCooldownAtRef.current,
      })
    ) {
      autoExpandCooldownAtRef.current = now;
      expandEarlierTurns();
      return;
    }

    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX) {
      reclaimArmedAfterExpandRef.current = true;
    }
    if (
      shouldReclaimWindowedTurns({
        turnsLength: turns.length,
        visibleTurnCount,
        loadingEvents,
        loadingEarlierEvents,
        findOpen,
        outlineJumpActive: Boolean(
          outlineJumpTarget && lastHandledOutlineJumpSeqRef.current !== outlineJumpTarget.seq,
        ),
        distanceFromBottom,
        scrollTop: currentTop,
        prevScrollTop: prevTop,
        reclaimArmedAfterExpand: reclaimArmedAfterExpandRef.current,
        lastExpandAtMs: lastExpandAtRef.current,
        nowMs: now,
        lastReclaimAtMs: lastReclaimAtRef.current,
      })
    ) {
      lastReclaimAtRef.current = now;
      reclaimArmedAfterExpandRef.current = false;
      windowReclaimPinRef.current.active = true;
      setVisibleTurnCount(TURN_WINDOW_INITIAL_COUNT);
    }
  }, [
    onContainerScroll,
    scrollContainerRef,
    loadingEvents,
    loadingEarlierEvents,
    findOpen,
    outlineJumpTarget,
    turns.length,
    visibleTurnCount,
    windowed.hiddenCount,
    expandEarlierTurns,
    setVisibleTurnCount,
  ]);

  const handleScrollToBottomClick = useCallback(() => {
    const now = Date.now();
    if (
      shouldReclaimWindowedTurns({
        turnsLength: turns.length,
        visibleTurnCount,
        loadingEvents,
        loadingEarlierEvents,
        findOpen,
        outlineJumpActive: false,
        distanceFromBottom: 0,
        scrollTop: prevScrollTopRef.current,
        prevScrollTop: prevScrollTopRef.current,
        explicitBottomPin: true,
        nowMs: now,
        lastReclaimAtMs: lastReclaimAtRef.current,
      })
    ) {
      lastReclaimAtRef.current = now;
      reclaimArmedAfterExpandRef.current = false;
      windowReclaimPinRef.current.active = true;
      setVisibleTurnCount(TURN_WINDOW_INITIAL_COUNT);
      onScrollToBottom("instant");
      return;
    }
    onScrollToBottom("smooth");
  }, [
    turns.length,
    visibleTurnCount,
    loadingEvents,
    loadingEarlierEvents,
    findOpen,
    setVisibleTurnCount,
    onScrollToBottom,
  ]);

  const showOptimisticBubble = useMemo(() => {
    if (!optimisticMsg) return false;
    if (optimisticMsg.clientMessageId) {
      const targetCid = optimisticMsg.clientMessageId;
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i]?.userEvent?.clientMessageId === targetCid) {
          return false;
        }
      }
    }
    return true;
  }, [optimisticMsg, turns]);

  return (
    <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
      {/* Floating In-Conversation Find Bar (Cmd/Ctrl+F) */}
      {findOpen && (
        <div
          className="nous-find-bar"
          data-testid="conversation-find-bar"
          role="search"
          aria-label="在当前对话中查找"
        >
          <Search size={13.5} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          <input
            ref={findInputRef}
            type="text"
            data-testid="conversation-find-input"
            className="nous-find-input"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            placeholder="在当前对话中查找..."
            aria-label="搜索对话内容"
            {...findIme.compositionProps}
            onKeyDown={(e) => {
              if (findIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                closeFindBar();
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                handleStepMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="nous-find-counter mono" data-testid="conversation-find-counter">
            {matchedTurnKeys.length > 0
              ? `${clampedMatchIdx + 1} / ${matchedTurnKeys.length}`
              : findQuery.trim()
                ? "0 / 0"
                : ""}
          </span>
          <button
            type="button"
            data-testid="conversation-find-prev"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            disabled={matchedTurnKeys.length === 0}
            onClick={() => handleStepMatch(-1)}
            title="上一处匹配 (Shift+Enter)"
            aria-label="上一处匹配"
            style={{ width: 24, padding: 0 }}
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            data-testid="conversation-find-next"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            disabled={matchedTurnKeys.length === 0}
            onClick={() => handleStepMatch(1)}
            title="下一处匹配 (Enter)"
            aria-label="下一处匹配"
            style={{ width: 24, padding: 0 }}
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            data-testid="conversation-find-close"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={closeFindBar}
            title="关闭查找 (Esc)"
            aria-label="关闭查找"
            style={{ width: 24, padding: 0 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={(e) => {
          onUserScrollIntent?.(e.deltaY < 0 ? "up" : e.deltaY > 0 ? "down" : "unknown");
        }}
        onTouchMove={() => {
          onUserScrollIntent?.("unknown");
        }}
        onPointerDown={(e) => {
          // Scrollbar thumb/track drag detection on the container edge
          const el = e.currentTarget;
          const rect = el.getBoundingClientRect();
          if (e.clientX >= rect.right - 20) {
            scrollbarDraggingRef.current = true;
            onUserScrollIntent?.("unknown");
          }
        }}
        onPointerMove={() => {
          if (scrollbarDraggingRef.current) {
            onUserScrollIntent?.("unknown");
          }
        }}
        onPointerUp={() => {
          scrollbarDraggingRef.current = false;
        }}
        onPointerCancel={() => {
          scrollbarDraggingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") {
            onUserScrollIntent?.("up");
          } else if (e.key === "PageDown" || e.key === "ArrowDown" || e.key === "End" || e.key === " ") {
            onUserScrollIntent?.("down");
          }
        }}
        className="nous-stage-scroll"
      >
        <div className="nous-stream-column">
          {/* Top Lazy-Load Anchor for Earlier Rollover Chapters (§4.2 #1) */}
          {unloadedPriorGenerationsCount > 0 && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                data-testid="load-prior-rollover-gen-btn"
                className="ui-btn ui-btn-sm"
                disabled={loadingPriorGen}
                onClick={() => void onLoadPriorGeneration()}
                style={{ borderRadius: 999 }}
              >
                {loadingPriorGen ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <History size={13} />
                )}
                <span>
                  {loadingPriorGen ? "正在加载更早的历史章节..." : unloadedPriorAnchorLabel}
                </span>
              </button>
            </div>
          )}

          {/* When prior generations exist on the chain but haven't been expanded yet, still show the divider for the current generation */}
          {priorSegmentTimelines.length === 0 &&
            priorChainGenerations.length > 0 &&
            (() => {
              const immediatePrev = priorChainGenerations[priorChainGenerations.length - 1]!;
              const dividerProps = resolveRolloverDividerMeta(
                immediatePrev,
                activeStreamSessionId,
                currentChainGen?.generationIndex ?? immediatePrev.generationIndex + 1,
                currentChainGen,
              );
              return (
                <RolloverChapterDivider
                  key={`div:${dividerProps.fromSessionId}->${dividerProps.toSessionId}`}
                  {...dividerProps}
                  theme={theme}
                  onOpenFile={onOpenFile}
                  linkContext={linkContext}
                />
              );
            })()}

          {/* Stitched Prior Rollover Chapters + Inline Chapter Dividers (§4.2 #1, #2 & §4.3) */}
          {priorSegmentTimelines.map((item, idx) => {
            const nextSeg = priorSegmentTimelines[idx + 1]?.seg ?? null;
            const nextSessionId = nextSeg ? nextSeg.sessionId : activeStreamSessionId;
            const nextGen = nextSeg ? nextSeg.generation : currentChainGen;
            const nextGenIndex = nextSeg
              ? nextSeg.generationIndex
              : (currentChainGen?.generationIndex ?? item.seg.generationIndex + 1);
            const dividerProps = resolveRolloverDividerMeta(
              item.seg.generation,
              nextSessionId,
              nextGenIndex,
              nextGen,
            );
            return (
              <div
                key={`prior_seg:${item.seg.sessionId}`}
                data-testid="prior-rollover-segment"
                data-generation-index={item.seg.generationIndex}
                style={{ display: "flex", flexDirection: "column", gap: 22 }}
              >
                {item.turns.map((t) => {
                  const turnKey = `${item.seg.sessionId}:${t.turnIndex}`;
                  const isMatch = matchedTurnKeySet.has(turnKey);
                  const isActiveMatch = activeMatchKey === turnKey;
                  return (
                    <div
                      key={turnKey}
                      className="nous-turn-item"
                      data-turn-key={turnKey}
                      data-search-match={isMatch ? "true" : undefined}
                      data-search-active={isActiveMatch ? "true" : undefined}
                    >
                      <ConversationTurnBlock
                        {...sharedTurnProps}
                        runningElapsedMs={0}
                        liveText=""
                        liveThinking=""
                        liveStreamRate={null}
                        liveAttachesToLastTurn={false}
                        isRunning={false}
                        turn={t}
                        turnEvents={item.eventsByTurn.get(t.turnIndex) ?? EMPTY_TURN_EVENTS}
                        segmentSessionId={item.seg.sessionId}
                        readOnly={true}
                        isCurrentSegment={false}
                      />
                    </div>
                  );
                })}
                <RolloverChapterDivider
                  key={`div:${dividerProps.fromSessionId}->${dividerProps.toSessionId}`}
                  {...dividerProps}
                  theme={theme}
                  onOpenFile={onOpenFile}
                  linkContext={linkContext}
                />
              </div>
            );
          })}

          {/* Intra-Session Upward Pagination Trigger when active generation exceeds initial tail window (PR-B-3 #7) */}
          {hasMoreEvents && !loadingEvents && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                data-testid="load-earlier-events-btn"
                className="ui-btn ui-btn-sm"
                disabled={loadingEarlierEvents}
                onClick={() => void onLoadEarlierEvents()}
                style={{ borderRadius: 999 }}
              >
                {loadingEarlierEvents ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <History size={13} />
                )}
                <span>{loadingEarlierEvents ? "正在加载更早消息..." : "加载更早消息"}</span>
              </button>
            </div>
          )}

          {/* Progressive Turn Windowing Sticky Expand Pill (>24 turns) */}
          {windowed.hiddenCount > 0 && (
            <div className="nous-window-expand-wrap">
              <button
                type="button"
                data-testid="expand-earlier-turns-btn"
                className="nous-window-expand-pill"
                onClick={() => expandEarlierTurns()}
              >
                <History size={12.5} />
                <span>显示更早的 {windowed.hiddenCount} 轮对话</span>
              </button>
            </div>
          )}

          {/* Loading Skeleton (prevents welcome screen flash — P2-5; skipped if prior segments already stitched!) */}
          {loadingEvents && eventsLength === 0 && loadedPriorSegmentsLength === 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16, paddingTop: 12 }}>
              <div style={{ alignSelf: "flex-end", width: "58%" }}>
                <div className="nous-skeleton" style={{ height: 48, borderRadius: 12 }} />
              </div>
              <div style={{ width: "82%", display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 28, width: "44%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "90%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "70%" }} />
              </div>
            </div>
          ) : turns.length === 0 &&
            loadedPriorSegmentsLength === 0 &&
            !optimisticMsg &&
            !hasLiveStream &&
            !liveText &&
            !liveThinking ? (
            <div
              style={{
                padding: "48px 20px 24px",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  background: "var(--accent-soft)",
                  color: "var(--accent-primary)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 18,
                  fontWeight: 700,
                }}
              >
                {(bot?.name ?? "N").slice(0, 1).toUpperCase()}
              </div>
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 650 }}>
                开始与 {bot?.name ?? "Bot"} 对话
              </h2>
              <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)", maxWidth: 460 }}>
                运行于 <strong>{node ? formatNodeDisplay(node) : session.nodeId}</strong>
                {project ? ` · 项目 ${project.name}` : ""}
                {session.branchName ? ` (${session.branchName})` : ""}
                {isMobileViewport
                  ? "。点击下方 + 可上传截图或文件，支持运行中插话纠偏与每轮代码 Diff 回滚。"
                  : `。支持 ${pasteShortcutLabel} 粘贴截图、拖拽文件、运行中插话纠偏与每轮代码 Diff 回滚。`}
              </p>
              {effectiveCwd && (
                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    background: "var(--bg-subtle)",
                    padding: "4px 10px",
                    borderRadius: 999,
                    border: "1px solid var(--border-hairline)",
                    maxWidth: "100%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  工作目录：{effectiveCwd}
                </div>
              )}

              {/* Craft 3.0 New-Session Zero-State Suggestion Cards */}
              {!isViewingOlderSegment && (
                <div
                  className="nous-zero-suggestions-grid"
                  data-testid="zero-state-suggestion-cards"
                >
                  {(project || effectiveCwd
                    ? [
                        {
                          id: "arch",
                          icon: Compass,
                          title: "梳理仓库架构与关键入口",
                          desc: "快速了解模块分层、核心数据流与常用构建测试命令",
                          prompt: "请先梳理当前仓库的核心架构、关键入口文件以及常用构建/测试命令。",
                        },
                        {
                          id: "review",
                          icon: FileSearch,
                          title: "审查近期改动与潜在风险",
                          desc: "检查当前分支 Diff、边界条件、类型安全与测试覆盖",
                          prompt: "请检查当前工作区与最近提交的变更，指出潜在风险、边界条件与测试缺口。",
                        },
                        {
                          id: "plan",
                          icon: Sparkles,
                          title: "制定功能改造方案",
                          desc: "先输出分阶段设计与改动文件清单，确认后再动手",
                          prompt: "请先进入方案设计模式：帮我梳理接下来的需求拆解、涉及文件与验证计划，暂不直接改代码。",
                        },
                        {
                          id: "debug",
                          icon: Code2,
                          title: "定位问题并补齐回归测试",
                          desc: "复现报错根因、修复核心逻辑并验证单测通过",
                          prompt: "帮我排查下面这个问题并补充对应的回归测试：\n",
                        },
                      ]
                    : [
                        {
                          id: "plan",
                          icon: Sparkles,
                          title: "拆解任务并制定执行计划",
                          desc: "明确目标边界、里程碑与验收标准",
                          prompt: "请帮我拆解以下目标的执行步骤、关键风险与验收标准：\n",
                        },
                        {
                          id: "analyze",
                          icon: FileSearch,
                          title: "深度分析文档或报错日志",
                          desc: "粘贴日志或上传截图，快速提炼根因与建议",
                          prompt: "请帮我分析以下信息，提炼关键结论并给出可执行建议：\n",
                        },
                        {
                          id: "review",
                          icon: Code2,
                          title: "评审技术方案或代码片段",
                          desc: "从正确性、性能、安全性与可维护性多维度把关",
                          prompt: "请从正确性、安全性与可维护性角度评审以下方案或代码：\n",
                        },
                        {
                          id: "summary",
                          icon: Compass,
                          title: "整理结构化总结与下一步",
                          desc: "输出简明摘要、决策记录与待办清单",
                          prompt: "请帮我整理以下内容，输出核心摘要、已定决策与待办事项：\n",
                        },
                      ]
                  ).map((card) => {
                    const CardIcon = card.icon;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        data-testid={`zero-state-suggestion-${card.id}`}
                        className="nous-zero-suggestion-card"
                        onClick={() => onSelectSuggestion?.(card.prompt)}
                      >
                        <span className="nous-zero-suggestion-title">
                          <CardIcon size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                          <span>{card.title}</span>
                        </span>
                        <span className="nous-zero-suggestion-desc">{card.desc}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {/* Active Generation Structured Turns (progressively windowed for long sessions, key isolated by activeStreamSessionId + turnIndex) */}
          {windowed.visibleTurns.map((turn: ConversationTurn) => {
            const turnKey = `${activeStreamSessionId}:${turn.turnIndex}`;
            const isMatch = matchedTurnKeySet.has(turnKey);
            const isActiveMatch = activeMatchKey === turnKey;
            const isStreamingThisTurn =
              liveAttachesToLastTurn && turn.turnIndex === sharedTurnProps.lastTurnIndex;
            return (
              <div
                key={turnKey}
                className="nous-turn-item"
                data-turn-key={turnKey}
                data-streaming={isStreamingThisTurn ? "true" : undefined}
                data-search-match={isMatch ? "true" : undefined}
                data-search-active={isActiveMatch ? "true" : undefined}
              >
                <ConversationTurnBlock
                  {...sharedTurnProps}
                  runningElapsedMs={isStreamingThisTurn ? sharedTurnProps.runningElapsedMs : 0}
                  anchoredTurnStartMs={isStreamingThisTurn ? (sharedTurnProps.anchoredTurnStartMs ?? null) : null}
                  replayedLiveThinking={isStreamingThisTurn ? (sharedTurnProps.replayedLiveThinking ?? "") : ""}
                  useLiveStore={isStreamingThisTurn ? Boolean(sharedTurnProps.useLiveStore) : false}
                  liveText={isStreamingThisTurn ? sharedTurnProps.liveText : ""}
                  liveThinking={isStreamingThisTurn ? sharedTurnProps.liveThinking : ""}
                  liveStreamRate={isStreamingThisTurn ? (sharedTurnProps.liveStreamRate ?? null) : null}
                  turn={turn}
                  turnEvents={eventsByTurn.get(turn.turnIndex) ?? EMPTY_TURN_EVENTS}
                  segmentSessionId={activeStreamSessionId}
                  readOnly={isViewingOlderSegment}
                  isCurrentSegment={true}
                  isBookmarked={bookmarkedTurns?.has(turn.turnIndex) ?? false}
                />
              </div>
            );
          })}

          {/* Optimistic User Bubble (1:1 geometry parity with settled TurnBlock user-turn-group) */}
          {showOptimisticBubble && optimisticMsg && (
            <div className="nous-user-turn-group" data-testid="optimistic-user-turn-group">
              <div
                data-testid="optimistic-user-message-bubble"
                style={{
                  maxWidth: "88%",
                  background: "var(--bg-user-bubble)",
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "14px 14px 4px 14px",
                  padding: "10px 14px",
                  opacity: 0.88,
                }}
              >
                <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 14, lineHeight: 1.6 }}>
                  {optimisticMsg.text}
                </div>
              </div>
              <div
                className="nous-turn-footer-row nous-user-turn-footer"
                data-testid="optimistic-user-turn-footer"
              >
                <span className="nous-user-turn-meta">已发送…</span>
              </div>
            </div>
          )}

          {/* Standalone Live Streaming Shell mounted immediately alongside optimistic bubble (single layout transition, leaf-isolated 60fps!) */}
          {(hasLiveStream || showOptimisticBubble) && !liveAttachesToLastTurn && (
            <ActiveLiveTurnSlot
              sessionId={activeStreamSessionId}
              useLiveStore={useLiveStore}
              isRunning={sharedTurnProps.isRunning || showOptimisticBubble}
              hasOptimisticMsg={Boolean(optimisticMsg)}
              botName={bot?.name ?? "Agent"}
              theme={theme}
              anchoredTurnStartMs={anchoredTurnStartMs ?? optimisticMsg?.createdAt ?? null}
              explicitElapsedMs={runningElapsedMs}
              replayedLiveThinking={replayedLiveThinking}
              liveTextOverride={liveText}
              liveThinkingOverride={liveThinking}
              liveStreamRateOverride={liveStreamRate}
              onOpenFile={onOpenFile}
              linkContext={linkContext}
              onLiveStreamFrame={onLiveStreamFrame}
            />
          )}
        </div>
      </div>

      {/* Floating Text-Selection Pill (`在旁聊中提问`) */}
      <SelectionSidechatPill
        containerRef={scrollContainerRef}
        sessionId={activeStreamSessionId}
        disabled={session.edgeKind === "sidechat"}
        onOpenSidechat={() => {
          window.dispatchEvent(
            new CustomEvent("nous:open-inspector-tab", {
              cancelable: true,
              detail: {
                tab: "sidechat",
                toggle: false,
                ctx: { sessionId: activeStreamSessionId },
              },
            }),
          );
        }}
      />

      {/* Floating Scroll-to-Bottom Button with dynamic streaming / new-reply indicator */}
      {showScrollBottomBtn && (() => {
        const pillState = resolveScrollBottomPillState({
          isStreaming,
          hasUnseenNewContent,
        });
        return (
          <div className="nous-scroll-bottom-float" data-testid="scroll-to-bottom-wrap">
            <button
              type="button"
              data-testid="scroll-to-bottom-btn"
              data-pill-mode={pillState.mode}
              className="ui-btn ui-btn-sm"
              onClick={handleScrollToBottomClick}
              style={{
                pointerEvents: "auto",
                boxShadow: "var(--shadow-sm)",
                borderRadius: 999,
                ...(pillState.showPulseDot
                  ? {
                      borderColor: "color-mix(in srgb, var(--accent-primary) 42%, var(--border-strong))",
                    }
                  : {}),
              }}
            >
              {pillState.showPulseDot && (
                <span
                  className="nous-scroll-pill-dot"
                  data-testid="scroll-to-bottom-pulse-dot"
                  aria-hidden="true"
                />
              )}
              <ArrowDown size={13} />
              <span>{pillState.label}</span>
            </button>
          </div>
        );
      })()}
    </div>
  );
}

export const ConversationStreamList = memo(ConversationStreamListInner);
