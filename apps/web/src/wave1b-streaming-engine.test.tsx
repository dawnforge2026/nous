import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MarkdownRenderer,
  splitStreamingMarkdownBlocks,
} from "./components/MarkdownRenderer.js";
import { MermaidDiagramCard } from "./components/MermaidDiagramCard.js";
import { SvgDiagramCard } from "./components/SvgDiagramCard.js";
import { ChildReportCard } from "./components/conversation/ChildReportCard.js";
import { SubagentSwimlanes } from "./components/conversation/SubagentSwimlanes.js";
import { ToolTimelineGroup } from "./components/conversation/ToolTimelineGroup.js";
import {
  TURN_WINDOW_EXPAND_RECLAIM_SUPPRESS_MS,
  TURN_WINDOW_INITIAL_COUNT,
  TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX,
  TURN_WINDOW_THRESHOLD,
  shouldReclaimWindowedTurns,
} from "./components/conversation/ConversationStreamList.js";
import {
  areConversationTurnBlockPropsEqual,
  type ConversationTurnBlockProps,
} from "./components/conversation/TurnBlock.js";
import { shouldClearOptimisticMessage } from "./components/conversation/useConversationStream.js";
import { generateClientMessageId } from "./components/conversation/useConversationActions.js";
import { mergeEntityUpsertsAndDeletes } from "./hooks/useHubConnection.js";
import { resolveUiWsSubscription } from "./hooks/useHubWebSocket.js";
import {
  fetchSessionHydrate,
  fetchSyncDelta,
  type DurableEventRecord,
  type SessionSummary,
} from "./lib/api.js";
import {
  buildConversationTimeline,
  reuseUnchangedHistoricalTurns,
} from "./lib/chat-stream.js";
import { createLiveStreamStore } from "./lib/live-stream-store.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const REACT_MEMO_TYPE = Symbol.for("react.memo");

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w1b_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 1B Test Session",
    provider: "codex-acp",
    model: "gpt-5",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 1000,
    totalCachedTokens: 200,
    totalOutputTokens: 300,
    stepCount: 5,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeTurnEvent(
  seq: number,
  turnIndex: number,
  kind: string,
  payload: Record<string, unknown>,
  createdAt = 1000 + seq * 100,
): DurableEventRecord {
  return {
    seq,
    eventId: `evt_${seq}`,
    sessionId: "sess_w1b_1",
    turnIndex,
    generation: 1,
    kind,
    payload,
    createdAt,
  };
}

describe("Wave 1B · Block-level prefix-memoized streaming Markdown", () => {
  it("splits completed prose and closed fenced code blocks from the trailing active block", () => {
    const md = [
      "Intro paragraph line 1.",
      "",
      "```ts",
      "export const answer = 42;",
      "```",
      "",
      "Streaming tail line",
    ].join("\n");

    const split = splitStreamingMarkdownBlocks(md);
    expect(split.completedBlocks).toHaveLength(2);
    expect(split.completedBlocks[0]).toBe("Intro paragraph line 1.");
    expect(split.completedBlocks[1]).toBe("```ts\nexport const answer = 42;\n```");
    expect(split.activeBlock).toBe("Streaming tail line");
  });

  it("keeps unclosed trailing fence in activeBlock and handles CRLF + loose lists", () => {
    const unclosed = "Header\r\n\r\n```mermaid\r\ngraph TD;\r\n  A-->B";
    const splitFence = splitStreamingMarkdownBlocks(unclosed);
    expect(splitFence.completedBlocks).toEqual(["Header"]);
    expect(splitFence.activeBlock).toBe("```mermaid\ngraph TD;\n  A-->B");

    const looseList = "1. First\n\n2. Second\n\n   continuation";
    const splitList = splitStreamingMarkdownBlocks(looseList);
    expect(splitList.completedBlocks).toEqual([]);
    expect(splitList.activeBlock).toBe(looseList);
  });

  it("wraps MermaidDiagramCard and SvgDiagramCard in React.memo", () => {
    expect((MermaidDiagramCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((SvgDiagramCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
  });

  it("removes streamingIncompleteMermaidSource/SvgSource from MarkdownRenderContext", () => {
    const src = readSrc("components/MarkdownRenderer.tsx");
    const ctxStart = src.indexOf("interface MarkdownRenderContextValue");
    const ctxEnd = src.indexOf("}", ctxStart);
    const ctxBody = src.slice(ctxStart, ctxEnd);
    expect(ctxBody).not.toContain("streamingIncompleteMermaidSource");
    expect(ctxBody).not.toContain("streamingIncompleteSvgSource");
  });

  it("renders completed blocks cleanly via MarkdownRenderer streaming mode", () => {
    const counts = new Map<number, number>();
    const onRender = ({ blockIndex }: { blockIndex: number; isActiveBlock: boolean }) => {
      counts.set(blockIndex, (counts.get(blockIndex) ?? 0) + 1);
    };
    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: "Done paragraph.\n\n```js\nconst x = 1;\n```\n\nLive tail",
        eventId: "md_stream_1",
        streaming: true,
        onStreamingBlockRender: onRender,
      }),
    );
    expect(html).toContain("Done paragraph.");
    expect(html).toContain("Live tail");
    expect(counts.get(0)).toBe(1);
    expect(counts.get(1)).toBe(1);
    expect(counts.get(2)).toBe(1);
  });
});

describe("Wave 1B · Fine-grained LiveStreamStore slice subscriptions", () => {
  it("isolates text, thinking, hasThinking edge, and rate notifications strictly", () => {
    const store = createLiveStreamStore();
    const sid = "sess_slice_1";
    let textNotifies = 0;
    let thinkingNotifies = 0;
    let hasThinkingNotifies = 0;
    let rateNotifies = 0;
    let fullNotifies = 0;

    const unsubs = [
      store.subscribeSessionText(sid, () => {
        textNotifies += 1;
      }),
      store.subscribeSessionThinking(sid, () => {
        thinkingNotifies += 1;
      }),
      store.subscribeSessionHasThinking(sid, () => {
        hasThinkingNotifies += 1;
      }),
      store.subscribeSessionStreamRate(sid, () => {
        rateNotifies += 1;
      }),
      store.subscribeSession(sid, () => {
        fullNotifies += 1;
      }),
    ];

    // Text deltas fire ONLY text + full snapshot listeners
    store.appendTextBatch({ [sid]: "Hello" });
    store.appendTextBatch({ [sid]: " world" });
    expect(textNotifies).toBe(2);
    expect(thinkingNotifies).toBe(0);
    expect(hasThinkingNotifies).toBe(0);
    expect(rateNotifies).toBe(0);
    expect(fullNotifies).toBe(2);
    expect(store.getSessionText(sid)).toBe("Hello world");

    // Thinking deltas fire hasThinking strictly on false -> true edge transition
    store.appendThinkingBatch({ [sid]: "Step 1" });
    store.appendThinkingBatch({ [sid]: " -> Step 2" });
    expect(thinkingNotifies).toBe(2);
    expect(hasThinkingNotifies).toBe(1);
    expect(textNotifies).toBe(2);
    expect(rateNotifies).toBe(0);
    expect(store.getSessionThinking(sid)).toBe("Step 1 -> Step 2");
    expect(store.getSessionHasThinking(sid)).toBe(true);

    // Rate tick fires ONLY rate + full listeners
    store.setStreamRates({
      [sid]: {
        active: true,
        tokensPerSec: 30,
        ttftMs: 110,
      },
    });
    expect(rateNotifies).toBe(1);
    expect(textNotifies).toBe(2);
    expect(thinkingNotifies).toBe(2);
    expect(hasThinkingNotifies).toBe(1);

    // Clearing fires each slice that actually changed
    store.clearSessionLiveBuffers(sid);
    expect(store.getSessionText(sid)).toBe("");
    expect(store.getSessionThinking(sid)).toBe("");
    expect(store.getSessionHasThinking(sid)).toBe(false);
    expect(store.getSessionStreamRate(sid)).toBeNull();
    expect(hasThinkingNotifies).toBe(2);

    for (const u of unsubs) u();
  });

  it("exposes fine-grained slice hooks used by ActiveLiveTurnSlot", () => {
    const slotSrc = readSrc("components/conversation/ActiveLiveTurnSlot.tsx");
    expect(slotSrc).toContain("useSessionLiveText");
    expect(slotSrc).toContain("useSessionLiveThinking");
    expect(slotSrc).toContain("useSessionHasLiveThinking");
    expect(slotSrc).toContain("useSessionLiveRate");
  });
});

describe("Wave 1B · Bidirectional turn windowing & memo stability", () => {
  it("reclaims expanded older turns safely only when re-pinned to bottom", () => {
    const base = {
      turnsLength: TURN_WINDOW_THRESHOLD + 10,
      visibleTurnCount: TURN_WINDOW_INITIAL_COUNT + 20,
      loadingEvents: false,
      loadingEarlierEvents: false,
      findOpen: false,
      outlineJumpActive: false,
      distanceFromBottom: 8,
      scrollTop: 1200,
      prevScrollTop: 1100,
      nowMs: 5000,
      lastReclaimAtMs: 0,
    };

    expect(shouldReclaimWindowedTurns(base)).toBe(true);
    // Do not reclaim when scrolling upward
    expect(shouldReclaimWindowedTurns({ ...base, scrollTop: 1050 })).toBe(false);
    // Do not reclaim when far from bottom
    expect(shouldReclaimWindowedTurns({ ...base, distanceFromBottom: 120 })).toBe(false);
    // Do not reclaim when find bar is open or outline jump is pending
    expect(shouldReclaimWindowedTurns({ ...base, findOpen: true })).toBe(false);
    expect(shouldReclaimWindowedTurns({ ...base, outlineJumpActive: true })).toBe(false);
    // Do not reclaim during cooldown
    expect(shouldReclaimWindowedTurns({ ...base, lastReclaimAtMs: 4700 })).toBe(false);
    // Explicit bottom pin click reclaims even if prevScrollTop === scrollTop
    expect(
      shouldReclaimWindowedTurns({
        ...base,
        distanceFromBottom: 500,
        scrollTop: 200,
        prevScrollTop: 200,
        explicitBottomPin: true,
      }),
    ).toBe(true);
    // Already at initial window or below threshold -> never reclaim
    expect(
      shouldReclaimWindowedTurns({ ...base, visibleTurnCount: TURN_WINDOW_INITIAL_COUNT }),
    ).toBe(false);
    expect(shouldReclaimWindowedTurns({ ...base, turnsLength: TURN_WINDOW_THRESHOLD })).toBe(false);
  });

  it("does NOT immediately reclaim after clicking expand-earlier-turns-btn while at distBottom === 0", () => {
    const expandAtMs = 10_000;
    // Exact live trace: user at distBottom === 0 (scrollTop 4023 -> prepend shifts to 7490),
    // browser fires layout-induced scroll event with distBottom === 0 right after expand.
    expect(
      shouldReclaimWindowedTurns({
        turnsLength: 35,
        visibleTurnCount: 35,
        loadingEvents: false,
        loadingEarlierEvents: false,
        findOpen: false,
        outlineJumpActive: false,
        distanceFromBottom: 0,
        scrollTop: 7490,
        prevScrollTop: 4023,
        reclaimArmedAfterExpand: false,
        lastExpandAtMs: expandAtMs,
        nowMs: expandAtMs + 50,
        lastReclaimAtMs: 0,
      }),
    ).toBe(false);

    // Even after the suppress cooldown elapses, staying at distBottom === 0 without scrolling
    // away from bottom MUST keep newly expanded turns mounted.
    expect(
      shouldReclaimWindowedTurns({
        turnsLength: 35,
        visibleTurnCount: 35,
        loadingEvents: false,
        loadingEarlierEvents: false,
        findOpen: false,
        outlineJumpActive: false,
        distanceFromBottom: 0,
        scrollTop: 7492,
        prevScrollTop: 7490,
        reclaimArmedAfterExpand: false,
        lastExpandAtMs: expandAtMs,
        nowMs: expandAtMs + TURN_WINDOW_EXPAND_RECLAIM_SUPPRESS_MS + 500,
        lastReclaimAtMs: 0,
      }),
    ).toBe(false);

    // Even if armed, within the expand suppression window it stays mounted.
    expect(
      shouldReclaimWindowedTurns({
        turnsLength: 35,
        visibleTurnCount: 35,
        loadingEvents: false,
        loadingEarlierEvents: false,
        findOpen: false,
        outlineJumpActive: false,
        distanceFromBottom: 0,
        scrollTop: 7490,
        prevScrollTop: 7000,
        reclaimArmedAfterExpand: true,
        lastExpandAtMs: expandAtMs,
        nowMs: expandAtMs + 400,
        lastReclaimAtMs: 0,
      }),
    ).toBe(false);

    // Once user scrolls away (> TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX) to read older turns,
    // wait past suppress window, and scrolls back down to distBottom === 0 -> reclaims cleanly!
    expect(TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX).toBeGreaterThan(0);
    expect(
      shouldReclaimWindowedTurns({
        turnsLength: 35,
        visibleTurnCount: 35,
        loadingEvents: false,
        loadingEarlierEvents: false,
        findOpen: false,
        outlineJumpActive: false,
        distanceFromBottom: 0,
        scrollTop: 7490,
        prevScrollTop: 7100,
        reclaimArmedAfterExpand: true,
        lastExpandAtMs: expandAtMs,
        nowMs: expandAtMs + TURN_WINDOW_EXPAND_RECLAIM_SUPPRESS_MS + 100,
        lastReclaimAtMs: 0,
      }),
    ).toBe(true);

    // Verify ConversationStreamList syncs prevScrollTopRef on prepend anchor & disarms reclaim on expand
    const listSrc = readSrc("components/conversation/ConversationStreamList.tsx");
    expect(listSrc).toContain("reclaimArmedAfterExpandRef.current = false");
    expect(listSrc).toContain("distanceFromBottom > TURN_WINDOW_RECLAIM_ARM_DISTANCE_PX");
    expect(listSrc).toContain("prevScrollTopRef.current = container.scrollTop");
  });

  it("preserves exact object references for unchanged historical turns on tail updates", () => {
    const events1 = [
      makeTurnEvent(1, 1, "user_msg", { text: "First question" }),
      makeTurnEvent(2, 1, "assistant_final", { finalText: "First answer" }),
      makeTurnEvent(3, 2, "user_msg", { text: "Second question" }),
    ];
    const turns1 = buildConversationTimeline(events1);

    const events2 = [
      ...events1,
      makeTurnEvent(4, 2, "assistant_final", { finalText: "Second answer" }),
    ];
    const turns2Raw = buildConversationTimeline(events2);
    const turns2 = reuseUnchangedHistoricalTurns(turns1, turns2Raw);

    expect(turns2[0]).toBe(turns1[0]);
    expect(turns2[1]).not.toBe(turns1[1]);

    // Identical rebuild returns exact same array reference
    const turns2Again = reuseUnchangedHistoricalTurns(turns2, buildConversationTimeline(events2));
    expect(turns2Again).toBe(turns2);
  });

  it("narrows areConversationTurnBlockPropsEqual against unrelated session telemetry mutations", () => {
    const baseSession = makeSession();
    const events = [
      makeTurnEvent(1, 1, "user_msg", { text: "Hello" }),
      makeTurnEvent(2, 1, "assistant_final", { finalText: "World" }),
    ];
    const turn = buildConversationTimeline(events)[0]!;
    const noop = async () => undefined;
    const baseProps: ConversationTurnBlockProps = {
      turn,
      turnEvents: events,
      segmentSessionId: baseSession.id,
      readOnly: false,
      isCurrentSegment: true,
      hubUrl: "http://127.0.0.1:8787",
      theme: "light",
      session: baseSession,
      bot: null,
      bots: [],
      botById: new Map(),
      nodeById: new Map(),
      childSessionById: new Map(),
      activeStreamSessionId: baseSession.id,
      flashedTurn: null,
      liveAttachesToLastTurn: false,
      lastTurnIndex: 2,
      latestFinalTurnIndex: 1,
      isRunning: false,
      sending: false,
      rollingBackTurn: null,
      runningElapsedMs: 0,
      liveText: "",
      liveThinking: "",
      copiedKey: null,
      cancellingTakeoverId: null,
      busyDecisionId: null,
      liveTakeoverStatusById: new Map(),
      liveDecisionById: new Map(),
      resolveBotIdForChildReport: () => undefined,
      onOpenInspector: () => undefined,
      onOpenFile: () => undefined,
      onCopyText: noop,
      onQuickReply: noop,
      onResolveApproval: noop,
      onCancelTakeover: noop,
      onAnswerDecision: noop,
      onDismissDecision: noop,
      onInlineRollback: noop,
      onRollbackAndResend: noop,
    };

    const telemetryMutatedSession: SessionSummary = {
      ...baseSession,
      totalInputTokens: 99999,
      totalCachedTokens: 50000,
      totalOutputTokens: 12345,
      lastTurnContextTokens: 42000,
      peakContextTokens: 64000,
      stepCount: 99,
      updatedAt: 999999,
      turnCount: 8,
    };

    expect(
      areConversationTurnBlockPropsEqual(baseProps, {
        ...baseProps,
        session: telemetryMutatedSession,
      }),
    ).toBe(true);

    // Changing a field TurnBlock actually renders MUST invalidate memo
    expect(
      areConversationTurnBlockPropsEqual(baseProps, {
        ...baseProps,
        session: { ...baseSession, model: "gpt-5.1" },
      }),
    ).toBe(false);
    expect(
      areConversationTurnBlockPropsEqual(baseProps, {
        ...baseProps,
        session: { ...baseSession, status: "checkpointing" },
      }),
    ).toBe(false);
  });

  it("wraps ToolTimelineGroup, SubagentSwimlanes, and ChildReportCard in React.memo", () => {
    expect((ToolTimelineGroup as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((SubagentSwimlanes as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((ChildReportCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
  });

  it("removes unmemoized JSON.stringify(ev.payload) loops from TurnBlock.tsx", () => {
    const turnBlockSrc = readSrc("components/conversation/TurnBlock.tsx");
    expect(turnBlockSrc).not.toContain("JSON.stringify(ev.payload");
  });
});

describe("Wave 1B · Wave 1A protocol wiring", () => {
  it("generates unique clientMessageId values and deduplicates deterministically", () => {
    const cid1 = generateClientMessageId();
    const cid2 = generateClientMessageId();
    expect(cid1).toMatch(/^cmsg_/);
    expect(cid1).not.toBe(cid2);

    // Exact clientMessageId match clears optimistic message
    expect(
      shouldClearOptimisticMessage(
        { text: "same text", createdAt: 1000, clientMessageId: "cmsg_a" },
        [makeTurnEvent(1, 1, "user_msg", { text: "same text", clientMessageId: "cmsg_a" })],
      ),
    ).toBe(true);

    // Different echoed clientMessageId MUST NOT falsely clear even with identical text
    expect(
      shouldClearOptimisticMessage(
        { text: "same text", createdAt: 1000, clientMessageId: "cmsg_b" },
        [makeTurnEvent(1, 1, "user_msg", { text: "same text", clientMessageId: "cmsg_a" })],
      ),
    ).toBe(false);

    // Older Hub omitting clientMessageId falls back gracefully to exact trimmed text match
    expect(
      shouldClearOptimisticMessage(
        { text: "legacy prompt", createdAt: 1000, clientMessageId: "cmsg_legacy" },
        [makeTurnEvent(1, 1, "user_msg", { text: "  legacy prompt  " })],
      ),
    ).toBe(true);
  });

  it("calls /api/v1/sessions/:id/hydrate and /api/v1/sync/delta with proper query parameters", async () => {
    const calls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      await fetchSessionHydrate("http://127.0.0.1:8787", "sess/abc", { tail: 300 });
      await fetchSyncDelta("http://127.0.0.1:8787", 42, { limit: 150 });
      expect(calls[0]).toBe("http://127.0.0.1:8787/api/v1/sessions/sess%2Fabc/hydrate?tail=300");
      expect(calls[1]).toBe("http://127.0.0.1:8787/api/v1/sync/delta?afterSyncSeq=42&limit=150");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("merges sync delta upserts & deletes while keeping unchanged array identity", () => {
    const prev = [
      { id: "a", v: 1 },
      { id: "b", v: 2 },
    ];
    expect(mergeEntityUpsertsAndDeletes(prev, [], new Set())).toBe(prev);

    const updated = mergeEntityUpsertsAndDeletes(
      prev,
      [
        { id: "b", v: 20 },
        { id: "c", v: 3 },
      ],
      new Set(["a"]),
    );
    expect(updated).toEqual([
      { id: "b", v: 20 },
      { id: "c", v: 3 },
    ]);
  });

  it("resolves active_only by default and falls back to all for split-view, sidechat, or race", () => {
    const normal = makeSession({ id: "sess_normal" });
    const race = makeSession({ id: "sess_race", raceId: "race_1" });
    const sessions = [normal, race];

    expect(
      resolveUiWsSubscription({
        route: { kind: "session", sessionId: "sess_normal" },
        sessions,
      }),
    ).toEqual({ activeSessionId: "sess_normal", ephemeralMode: "active_only" });

    expect(
      resolveUiWsSubscription({
        route: { kind: "session", sessionId: "sess_normal" },
        splitSessionId: "sess_other",
        sessions,
      }),
    ).toEqual({ activeSessionId: "sess_normal", ephemeralMode: "all" });

    expect(
      resolveUiWsSubscription({
        route: { kind: "session", sessionId: "sess_normal" },
        inspectorOpen: true,
        inspectorTab: "sidechat",
        sessions,
      }),
    ).toEqual({ activeSessionId: "sess_normal", ephemeralMode: "all" });

    expect(
      resolveUiWsSubscription({
        route: { kind: "session", sessionId: "sess_race" },
        sessions,
      }),
    ).toEqual({ activeSessionId: "sess_race", ephemeralMode: "all" });

    expect(
      resolveUiWsSubscription({
        route: { kind: "inbox" },
        sessions,
      }),
    ).toEqual({ activeSessionId: null, ephemeralMode: "active_only" });
  });

  it("wires subscribe, sync/delta, hydrate 404 fallback, and clientMessageId across hooks", () => {
    const wsSrc = readSrc("hooks/useHubWebSocket.ts");
    const appSrc = readSrc("App.tsx");
    const streamSrc = readSrc("components/conversation/useConversationStream.ts");
    const actionsSrc = readSrc("components/conversation/useConversationActions.ts");

    expect(wsSrc).toContain('type: "subscribe"');
    expect(wsSrc).toContain("ephemeralMode");
    expect(wsSrc).toContain("applySyncDeltaRef.current");
    expect(wsSrc).toContain("noteSyncSeqRef.current");

    expect(appSrc).toContain("resolveUiWsSubscription");
    expect(streamSrc).toContain("fetchSessionHydrate");
    expect(streamSrc).toContain("err instanceof HubApiError && err.status === 404");
    expect(actionsSrc).toContain("clientMessageId");
  });
});
