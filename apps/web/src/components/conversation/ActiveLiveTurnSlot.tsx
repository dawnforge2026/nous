import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { formatDurationHuman, type ConversationTurn } from "../../lib/chat-stream.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import {
  useSessionHasLiveThinking,
  useSessionLiveRate,
  useSessionLiveStream,
  useSessionLiveText,
  useSessionLiveThinking,
} from "../../lib/live-stream-store.js";
import {
  formatGenerationRate,
  type LiveStreamRateSnapshot,
} from "../../lib/stream-rate.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { ThinkingBlock } from "./ToolTimelineGroup.js";
import {
  mergeLiveThinkingSnapshot,
  resolveRetainedLiveBuffers,
  type RetainedLiveSnapshot,
} from "./useConversationStream.js";

/**
 * Isolated 250ms live running stopwatch hook scoped strictly to the streaming turn leaf.
 * Keeps `ConversationStage`, `ConversationHeader`, `ConversationComposer`, and historical turns
 * completely immune to 4Hz timer ticks.
 */
export function useLiveStopwatch(
  isRunning: boolean,
  anchoredTurnStartMs: number | null,
  explicitElapsedMs?: number,
): number {
  const hasExplicit = typeof explicitElapsedMs === "number" && explicitElapsedMs > 0;
  const monotonicFloorRef = useRef<number>(0);
  if (!isRunning) {
    monotonicFloorRef.current = 0;
  }

  const computeElapsed = (): number => {
    if (hasExplicit) return explicitElapsedMs!;
    if (!isRunning || anchoredTurnStartMs === null) return 0;
    const raw = Math.max(0, Date.now() - anchoredTurnStartMs);
    const next = Math.max(monotonicFloorRef.current, raw);
    monotonicFloorRef.current = next;
    return next;
  };

  const [elapsedMs, setElapsedMs] = useState<number>(computeElapsed);

  useEffect(() => {
    if (hasExplicit) {
      monotonicFloorRef.current = Math.max(monotonicFloorRef.current, explicitElapsedMs!);
      setElapsedMs(explicitElapsedMs!);
      return;
    }
    if (!isRunning || anchoredTurnStartMs === null) {
      monotonicFloorRef.current = 0;
      setElapsedMs(0);
      return;
    }
    const tick = () => {
      const raw = Math.max(0, Date.now() - anchoredTurnStartMs);
      setElapsedMs((prev) => {
        const next = Math.max(prev, monotonicFloorRef.current, raw);
        monotonicFloorRef.current = next;
        return next;
      });
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [hasExplicit, explicitElapsedMs, isRunning, anchoredTurnStartMs]);

  return hasExplicit ? explicitElapsedMs! : elapsedMs;
}

export interface ActiveLiveLeafParams {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  lastTurn: ConversationTurn | null;
  hasOptimisticMsg: boolean;
  replayedLiveThinking?: string;
  liveTextOverride?: string;
  liveThinkingOverride?: string;
  liveStreamRateOverride?: LiveStreamRateSnapshot | null;
  onLiveStreamFrame?: () => void;
}

/**
 * Leaf-scoped subscription to 60fps `liveText` / `liveThinking` / `liveStreamRate` deltas,
 * preserving anti-white-flash retained buffers across transient WS-clear / durable-hydration handoffs.
 */
export function useActiveLiveLeaf({
  sessionId,
  useLiveStore,
  isRunning,
  lastTurn,
  hasOptimisticMsg,
  replayedLiveThinking = "",
  liveTextOverride,
  liveThinkingOverride,
  liveStreamRateOverride,
  onLiveStreamFrame,
}: ActiveLiveLeafParams): {
  effectiveLiveText: string;
  effectiveLiveThinking: string;
  effectiveLiveStreamRate: LiveStreamRateSnapshot | null;
} {
  const storeLive = useSessionLiveStream(useLiveStore ? sessionId : null);
  const liveText = useLiveStore ? storeLive.liveText : (liveTextOverride ?? "");
  const liveThinking = useLiveStore ? storeLive.liveThinking : (liveThinkingOverride ?? "");
  const liveStreamRate = useLiveStore
    ? storeLive.liveStreamRate
    : (liveStreamRateOverride ?? null);

  const isLastTurnSettled = Boolean(
    lastTurn && (lastTurn.assistantFinal || lastTurn.error || lastTurn.cancelled),
  );
  const currentLastTurnIdx = lastTurn ? lastTurn.turnIndex : null;

  const rawLiveThinking = useMemo(
    () => (isRunning ? mergeLiveThinkingSnapshot(replayedLiveThinking, liveThinking) : liveThinking),
    [isRunning, replayedLiveThinking, liveThinking],
  );

  const retainedRef = useRef<RetainedLiveSnapshot | null>(null);
  const [retainedState, setRetainedState] = useState<RetainedLiveSnapshot | null>(null);

  const prevRetained = retainedRef.current;
  const prevMatchesTurn = Boolean(
    prevRetained &&
      prevRetained.sessionId === sessionId &&
      !hasOptimisticMsg &&
      !isLastTurnSettled &&
      !(
        prevRetained.turnIndex !== null &&
        currentLastTurnIdx !== null &&
        currentLastTurnIdx !== prevRetained.turnIndex
      ),
  );
  if (!prevMatchesTurn && prevRetained !== null) {
    retainedRef.current = null;
  }
  if (!isLastTurnSettled && !hasOptimisticMsg && (liveText || rawLiveThinking)) {
    const base = retainedRef.current;
    const sameBase = Boolean(base && base.sessionId === sessionId);
    retainedRef.current = {
      sessionId,
      turnIndex: currentLastTurnIdx,
      text: liveText || (sameBase ? base!.text : ""),
      thinking: rawLiveThinking || (sameBase ? base!.thinking : ""),
    };
  }

  const effectiveRetainedSnapshot = retainedRef.current ?? retainedState;
  const {
    effectiveLiveText,
    effectiveLiveThinking,
    shouldClearRetained,
  } = useMemo(
    () =>
      resolveRetainedLiveBuffers({
        activeStreamSessionId: sessionId,
        lastTurn,
        hasOptimisticMsg,
        liveText,
        liveThinking: rawLiveThinking,
        retained: effectiveRetainedSnapshot,
      }),
    [sessionId, lastTurn, hasOptimisticMsg, liveText, rawLiveThinking, effectiveRetainedSnapshot],
  );

  const hasActiveLiveChunks = Boolean(liveText || rawLiveThinking);

  useEffect(() => {
    const snap = retainedRef.current;
    // During active streaming, keep the latest snapshot strictly in `retainedRef` without
    // calling `setRetainedState` on every delta chunk (prevents 120Hz double-renders).
    // Commit retained fallback state ONLY when transitioning from active live stream to
    // empty/idle so durable-hydration handoffs stay zero-white-flash and arm the 8s cleanup timer.
    if (hasActiveLiveChunks) {
      return;
    }
    if (snap && !isLastTurnSettled && !hasOptimisticMsg) {
      setRetainedState((prev) => {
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
    if (shouldClearRetained && retainedState !== null) {
      retainedRef.current = null;
      setRetainedState(null);
    }
  }, [
    sessionId,
    isLastTurnSettled,
    currentLastTurnIdx,
    hasActiveLiveChunks,
    hasOptimisticMsg,
    shouldClearRetained,
    retainedState,
  ]);

  useEffect(() => {
    if (!retainedState || isRunning || liveText || rawLiveThinking) return;
    const timer = window.setTimeout(() => {
      retainedRef.current = null;
      setRetainedState(null);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [retainedState, isRunning, liveText, rawLiveThinking]);

  // Keep bottom-pinned scroll container following new streaming lines without re-rendering parents
  useEffect(() => {
    if (!onLiveStreamFrame) return;
    if (effectiveLiveText || effectiveLiveThinking) {
      onLiveStreamFrame();
    }
  }, [effectiveLiveText, effectiveLiveThinking, onLiveStreamFrame]);

  return {
    effectiveLiveText,
    effectiveLiveThinking,
    effectiveLiveStreamRate: liveStreamRate,
  };
}

/**
 * Dedicated anti-white-flash retention hook for a single narrow live string slice (`text` OR `thinking`).
 * Keeps `ActiveLiveBodySlot` and `ActiveLiveThinkingSlot` 100% isolated from each other and from 4Hz rate ticks.
 */
function useRetainedLiveStringSlice(params: {
  sessionId: string;
  isRunning: boolean;
  lastTurn: ConversationTurn | null;
  hasOptimisticMsg: boolean;
  value: string;
  onLiveStreamFrame?: () => void;
}): string {
  const { sessionId, isRunning, lastTurn, hasOptimisticMsg, value, onLiveStreamFrame } = params;
  const isLastTurnSettled = Boolean(
    lastTurn && (lastTurn.assistantFinal || lastTurn.error || lastTurn.cancelled),
  );
  const currentLastTurnIdx = lastTurn ? lastTurn.turnIndex : null;

  const retainedRef = useRef<{ sessionId: string; turnIndex: number | null; value: string } | null>(
    null,
  );
  const [retainedState, setRetainedState] = useState<{
    sessionId: string;
    turnIndex: number | null;
    value: string;
  } | null>(null);

  const prevRetained = retainedRef.current;
  const prevMatchesTurn = Boolean(
    prevRetained &&
      prevRetained.sessionId === sessionId &&
      !hasOptimisticMsg &&
      !isLastTurnSettled &&
      !(
        prevRetained.turnIndex !== null &&
        currentLastTurnIdx !== null &&
        currentLastTurnIdx !== prevRetained.turnIndex
      ),
  );
  if (!prevMatchesTurn && prevRetained !== null) {
    retainedRef.current = null;
  }
  if (!isLastTurnSettled && !hasOptimisticMsg && value) {
    retainedRef.current = {
      sessionId,
      turnIndex: currentLastTurnIdx,
      value,
    };
  }

  const effectiveRetained = retainedRef.current ?? retainedState;
  const sameSession = Boolean(effectiveRetained && effectiveRetained.sessionId === sessionId);
  const turnAdvanced = Boolean(
    effectiveRetained &&
      effectiveRetained.turnIndex !== null &&
      currentLastTurnIdx !== null &&
      currentLastTurnIdx !== effectiveRetained.turnIndex,
  );
  const canUseRetained = Boolean(
    effectiveRetained && sameSession && !hasOptimisticMsg && !isLastTurnSettled && !turnAdvanced,
  );
  const shouldClearRetained = Boolean(
    effectiveRetained && (!sameSession || hasOptimisticMsg || isLastTurnSettled || turnAdvanced),
  );
  const effectiveValue = value || (canUseRetained ? effectiveRetained!.value : "");

  useEffect(() => {
    const snap = retainedRef.current;
    if (value) return;
    if (snap && !isLastTurnSettled && !hasOptimisticMsg) {
      setRetainedState((prev) =>
        prev &&
        prev.sessionId === snap.sessionId &&
        prev.turnIndex === snap.turnIndex &&
        prev.value === snap.value
          ? prev
          : snap,
      );
      return;
    }
    if (shouldClearRetained && retainedState !== null) {
      retainedRef.current = null;
      setRetainedState(null);
    }
  }, [
    sessionId,
    isLastTurnSettled,
    currentLastTurnIdx,
    value,
    hasOptimisticMsg,
    shouldClearRetained,
    retainedState,
  ]);

  useEffect(() => {
    if (!retainedState || isRunning || value) return;
    const timer = window.setTimeout(() => {
      retainedRef.current = null;
      setRetainedState(null);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [retainedState, isRunning, value]);

  useEffect(() => {
    if (!onLiveStreamFrame || !effectiveValue) return;
    onLiveStreamFrame();
  }, [effectiveValue, onLiveStreamFrame]);

  return effectiveValue;
}

export interface ActiveLiveStopwatchProps {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  anchoredTurnStartMs: number | null;
  explicitElapsedMs?: number;
  liveStreamRateOverride?: LiveStreamRateSnapshot | null;
}

export const ActiveLiveStopwatch = memo(function ActiveLiveStopwatch({
  sessionId,
  useLiveStore,
  isRunning,
  anchoredTurnStartMs,
  explicitElapsedMs,
  liveStreamRateOverride = null,
}: ActiveLiveStopwatchProps) {
  const storeRate = useSessionLiveRate(useLiveStore ? sessionId : null);
  const liveStreamRate = useLiveStore ? storeRate : liveStreamRateOverride;
  const elapsedMs = useLiveStopwatch(isRunning, anchoredTurnStartMs, explicitElapsedMs);

  return (
    <span
      data-testid="single-live-stopwatch"
      className="mono"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        fontSize: 11,
        color: "var(--accent-primary)",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0 }} />
      <span>{elapsedMs > 0 ? formatDurationHuman(elapsedMs) : "执行中…"}</span>
      {liveStreamRate?.active &&
        typeof liveStreamRate.tokensPerSec === "number" &&
        liveStreamRate.tokensPerSec > 0 && (
          <span
            data-testid="live-stream-rate"
            style={{
              color: "var(--text-muted)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            · {formatGenerationRate(liveStreamRate.tokensPerSec, { approximate: true })}
          </span>
        )}
    </span>
  );
});

export interface ActiveLiveThinkingSlotProps {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  turn: ConversationTurn;
  replayedLiveThinking?: string;
  liveThinkingOverride?: string;
  onLiveStreamFrame?: () => void;
}

export const ActiveLiveThinkingSlot = memo(function ActiveLiveThinkingSlot({
  sessionId,
  useLiveStore,
  isRunning,
  turn,
  replayedLiveThinking = "",
  liveThinkingOverride,
  onLiveStreamFrame,
}: ActiveLiveThinkingSlotProps) {
  const storeThinking = useSessionLiveThinking(useLiveStore ? sessionId : null);
  const liveThinking = useLiveStore ? storeThinking : (liveThinkingOverride ?? "");
  const rawLiveThinking = useMemo(
    () => (isRunning ? mergeLiveThinkingSnapshot(replayedLiveThinking, liveThinking) : liveThinking),
    [isRunning, replayedLiveThinking, liveThinking],
  );
  const effectiveLiveThinking = useRetainedLiveStringSlice({
    sessionId,
    isRunning,
    lastTurn: turn,
    hasOptimisticMsg: false,
    value: rawLiveThinking,
    onLiveStreamFrame,
  });

  const isThinkingLive = Boolean(effectiveLiveThinking);
  const activeThinkingText = isThinkingLive ? effectiveLiveThinking : (turn.thinkingText ?? "");
  if (!activeThinkingText) return null;

  return (
    <ThinkingBlock
      key="turn-thinking"
      text={activeThinkingText}
      durationMs={turn.thinkingDurationMs}
      live={isThinkingLive}
    />
  );
});

export interface ActiveLiveBodySlotProps {
  sessionId: string;
  segmentSessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  turn: ConversationTurn;
  botName: string;
  hasChronologicalBlocks: boolean;
  theme: "light" | "dark";
  onOpenFile: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  replayedLiveThinking?: string;
  liveTextOverride?: string;
  liveThinkingOverride?: string;
  onLiveStreamFrame?: () => void;
}

export const ActiveLiveBodySlot = memo(function ActiveLiveBodySlot({
  sessionId,
  segmentSessionId,
  useLiveStore,
  isRunning,
  turn,
  botName,
  hasChronologicalBlocks,
  theme,
  onOpenFile,
  linkContext,
  replayedLiveThinking = "",
  liveTextOverride,
  liveThinkingOverride,
  onLiveStreamFrame,
}: ActiveLiveBodySlotProps) {
  const storeText = useSessionLiveText(useLiveStore ? sessionId : null);
  const storeHasThinking = useSessionHasLiveThinking(useLiveStore ? sessionId : null);
  const liveText = useLiveStore ? storeText : (liveTextOverride ?? "");
  const hasAnyThinking = useLiveStore
    ? storeHasThinking || Boolean(isRunning && replayedLiveThinking)
    : Boolean(liveThinkingOverride || (isRunning && replayedLiveThinking));

  const effectiveLiveText = useRetainedLiveStringSlice({
    sessionId,
    isRunning,
    lastTurn: turn,
    hasOptimisticMsg: false,
    value: liveText,
    onLiveStreamFrame,
  });

  if (effectiveLiveText) {
    return (
      <div key="turn-assistant-body" className="nous-assistant-body">
        <MarkdownRenderer
          content={effectiveLiveText}
          eventId={`turn_${segmentSessionId}_${turn.turnIndex}`}
          streaming={true}
          theme={theme}
          onFileClick={onOpenFile}
          linkContext={linkContext}
        />
      </div>
    );
  }

  if (!hasAnyThinking && !hasChronologicalBlocks) {
    return (
      <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
        {botName} 正在处理任务…
      </div>
    );
  }

  return null;
});

const StandaloneLiveThinkingLeaf = memo(function StandaloneLiveThinkingLeaf({
  sessionId,
  useLiveStore,
  isRunning,
  hasOptimisticMsg,
  replayedLiveThinking = "",
  liveThinkingOverride,
  onLiveStreamFrame,
}: {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  hasOptimisticMsg: boolean;
  replayedLiveThinking?: string;
  liveThinkingOverride?: string;
  onLiveStreamFrame?: () => void;
}) {
  const storeThinking = useSessionLiveThinking(useLiveStore ? sessionId : null);
  const liveThinking = useLiveStore ? storeThinking : (liveThinkingOverride ?? "");
  const rawLiveThinking = useMemo(
    () => (isRunning ? mergeLiveThinkingSnapshot(replayedLiveThinking, liveThinking) : liveThinking),
    [isRunning, replayedLiveThinking, liveThinking],
  );
  const effectiveLiveThinking = useRetainedLiveStringSlice({
    sessionId,
    isRunning,
    lastTurn: null,
    hasOptimisticMsg,
    value: rawLiveThinking,
    onLiveStreamFrame,
  });
  if (!effectiveLiveThinking) return null;
  return <ThinkingBlock text={effectiveLiveThinking} live={true} />;
});

const StandaloneLiveBodyLeaf = memo(function StandaloneLiveBodyLeaf({
  sessionId,
  useLiveStore,
  isRunning,
  hasOptimisticMsg,
  botName,
  theme,
  replayedLiveThinking = "",
  liveTextOverride,
  liveThinkingOverride,
  onOpenFile,
  linkContext,
  onLiveStreamFrame,
}: {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  hasOptimisticMsg: boolean;
  botName: string;
  theme: "light" | "dark";
  replayedLiveThinking?: string;
  liveTextOverride?: string;
  liveThinkingOverride?: string;
  onOpenFile: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  onLiveStreamFrame?: () => void;
}) {
  const storeText = useSessionLiveText(useLiveStore ? sessionId : null);
  const storeHasThinking = useSessionHasLiveThinking(useLiveStore ? sessionId : null);
  const liveText = useLiveStore ? storeText : (liveTextOverride ?? "");
  const hasAnyThinking = useLiveStore
    ? storeHasThinking || Boolean(isRunning && replayedLiveThinking)
    : Boolean(liveThinkingOverride || (isRunning && replayedLiveThinking));

  const effectiveLiveText = useRetainedLiveStringSlice({
    sessionId,
    isRunning,
    lastTurn: null,
    hasOptimisticMsg,
    value: liveText,
    onLiveStreamFrame,
  });

  if (effectiveLiveText) {
    return (
      <div className="nous-assistant-body">
        <MarkdownRenderer
          content={effectiveLiveText}
          eventId={`live_${sessionId}`}
          streaming={true}
          theme={theme}
          onFileClick={onOpenFile}
          linkContext={linkContext}
        />
      </div>
    );
  }
  if (!hasAnyThinking) {
    return (
      <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
        {botName} 正在处理任务…
      </div>
    );
  }
  return null;
});

export interface ActiveLiveTurnSlotProps {
  sessionId: string;
  useLiveStore: boolean;
  isRunning: boolean;
  hasOptimisticMsg: boolean;
  botName: string;
  theme: "light" | "dark";
  anchoredTurnStartMs: number | null;
  explicitElapsedMs?: number;
  replayedLiveThinking?: string;
  liveTextOverride?: string;
  liveThinkingOverride?: string;
  liveStreamRateOverride?: LiveStreamRateSnapshot | null;
  onOpenFile: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  onLiveStreamFrame?: () => void;
}

/**
 * Standalone leaf streaming shell mounted ONLY when the active live turn has not yet
 * persisted into `turns`. Isolates stopwatch, thinking, and body into independent narrow
 * `useSyncExternalStore` leaves so 60Hz text deltas never re-render thinking or stopwatch.
 */
export const ActiveLiveTurnSlot = memo(function ActiveLiveTurnSlot({
  sessionId,
  useLiveStore,
  isRunning,
  hasOptimisticMsg,
  botName,
  theme,
  anchoredTurnStartMs,
  explicitElapsedMs,
  replayedLiveThinking = "",
  liveTextOverride,
  liveThinkingOverride,
  liveStreamRateOverride = null,
  onOpenFile,
  linkContext,
  onLiveStreamFrame,
}: ActiveLiveTurnSlotProps) {
  return (
    <div
      data-testid="assistant-turn-shell"
      data-streaming="true"
      style={{ display: "flex", flexDirection: "column", gap: 9 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          fontSize: 12,
          color: "var(--text-muted)",
        }}
      >
        <span
          style={{
            width: 20,
            height: 20,
            borderRadius: 6,
            background: "var(--accent-soft)",
            color: "var(--accent-primary)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 11,
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          {botName.slice(0, 1).toUpperCase()}
        </span>
        <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{botName}</span>
        <ActiveLiveStopwatch
          sessionId={sessionId}
          useLiveStore={useLiveStore}
          isRunning={isRunning}
          anchoredTurnStartMs={anchoredTurnStartMs}
          explicitElapsedMs={explicitElapsedMs}
          liveStreamRateOverride={liveStreamRateOverride}
        />
      </div>
      <StandaloneLiveThinkingLeaf
        sessionId={sessionId}
        useLiveStore={useLiveStore}
        isRunning={isRunning}
        hasOptimisticMsg={hasOptimisticMsg}
        replayedLiveThinking={replayedLiveThinking}
        liveThinkingOverride={liveThinkingOverride}
        onLiveStreamFrame={onLiveStreamFrame}
      />
      <StandaloneLiveBodyLeaf
        sessionId={sessionId}
        useLiveStore={useLiveStore}
        isRunning={isRunning}
        hasOptimisticMsg={hasOptimisticMsg}
        botName={botName}
        theme={theme}
        replayedLiveThinking={replayedLiveThinking}
        liveTextOverride={liveTextOverride}
        liveThinkingOverride={liveThinkingOverride}
        onOpenFile={onOpenFile}
        linkContext={linkContext}
        onLiveStreamFrame={onLiveStreamFrame}
      />
    </div>
  );
});
