import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DurableEventRecord, SessionSummary } from "./lib/api.js";
import {
  buildConversationTimeline,
  buildPhasedChronologicalBlocks,
  formatPolicyRejectionLabel,
} from "./lib/chat-stream.js";
import {
  appendHydratedDurableEvent,
  extractHydratableDurableEvent,
} from "./hooks/useHubWebSocket.js";
import {
  mergeHydratedDurableEvents,
  resolveRetainedLiveBuffers,
  shouldPinBottomOnTurnSettlement,
} from "./components/conversation/useConversationStream.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w38_001",
    botId: "bot_1",
    nodeId: "node_1",
    logicalLaneId: "lane_w38_001",
    title: "Wave 3.8 Stream Hydration & Diagnostics",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "high",
    generation: 1,
    status: "idle",
    derivedState: "idle",
    turnCount: 1,
    totalInputTokens: 5000,
    totalCachedTokens: 3000,
    totalOutputTokens: 420,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_030_000,
    ...overrides,
  };
}

function makeTurnBlockBaseProps(session: SessionSummary) {
  return {
    segmentSessionId: session.id,
    readOnly: false,
    isCurrentSegment: true,
    hubUrl: "http://127.0.0.1:4200",
    theme: "light" as const,
    session,
    bot: null,
    bots: [],
    botById: new Map(),
    nodeById: new Map(),
    childSessionById: new Map(),
    activeStreamSessionId: session.id,
    flashedTurn: null,
    liveAttachesToLastTurn: false,
    lastTurnIndex: 1,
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
    onCopyText: async () => undefined,
    onQuickReply: async () => undefined,
    onResolveApproval: async () => undefined,
    onCancelTakeover: async () => undefined,
    onAnswerDecision: async () => undefined,
    onDismissDecision: async () => undefined,
    onInlineRollback: async () => undefined,
    onForkFromTurn: () => undefined,
    onRollbackAndResend: async () => undefined,
  };
}

describe("UI v2 Wave 3.8 — Stream Hydration, Independent Retention, Phase Parity & Empty-Turn Diagnostics", () => {
  // =========================================================================
  // 1. Independent text & thinking retention in resolveRetainedLiveBuffers
  // =========================================================================

  it("preserves retained.text when replayedLiveThinking is non-empty and liveText was just cleared", () => {
    const res = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_1",
      lastTurn: { turnIndex: 1 },
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "Replayed mid-turn thinking snapshot from fetchSessionEvents...",
      retained: {
        sessionId: "sess_1",
        turnIndex: 1,
        text: "Here is the streamed assistant answer before WS clear.",
        thinking: "Replayed mid-turn thinking snapshot from fetchSessionEvents...",
      },
    });

    expect(res.effectiveLiveText).toBe("Here is the streamed assistant answer before WS clear.");
    expect(res.effectiveLiveThinking).toBe(
      "Replayed mid-turn thinking snapshot from fetchSessionEvents...",
    );
    expect(res.shouldClearRetained).toBe(false);
  });

  it("preserves retained.thinking independently when liveText is non-empty and liveThinking is empty", () => {
    const res = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_1",
      lastTurn: { turnIndex: 1 },
      hasOptimisticMsg: false,
      liveText: "Streaming answer continues...",
      liveThinking: "",
      retained: {
        sessionId: "sess_1",
        turnIndex: 1,
        text: "Streaming answer",
        thinking: "Prior thinking reasoning",
      },
    });

    expect(res.effectiveLiveText).toBe("Streaming answer continues...");
    expect(res.effectiveLiveThinking).toBe("Prior thinking reasoning");
    expect(res.shouldClearRetained).toBe(false);
  });

  it("retains both buffers when both liveText and liveThinking clear before lastTurn settles, and clears once settled or switched", () => {
    // Still unsettled (e.g. refreshSessions pruned live state ahead of fetchSessionEvents)
    const duringHandoff = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_1",
      lastTurn: { turnIndex: 1 },
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained: {
        sessionId: "sess_1",
        turnIndex: 1,
        text: "Final streamed text",
        thinking: "Final thinking",
      },
    });
    expect(duringHandoff).toEqual({
      effectiveLiveText: "Final streamed text",
      effectiveLiveThinking: "Final thinking",
      shouldClearRetained: false,
    });

    // Once assistantFinal settles, clears retained cleanly
    const settled = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_1",
      lastTurn: {
        turnIndex: 1,
        assistantFinal: {
          eventId: "e_final",
          seq: 5,
          finalText: "Final streamed text",
          createdAt: 1_700_000_010_000,
        },
      },
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "stale replayed thinking",
      retained: {
        sessionId: "sess_1",
        turnIndex: 1,
        text: "Final streamed text",
        thinking: "Final thinking",
      },
    });
    expect(settled.effectiveLiveText).toBe("");
    expect(settled.shouldClearRetained).toBe(true);

    // Switching sessions clears retained
    const switched = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_2",
      lastTurn: null,
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained: {
        sessionId: "sess_1",
        turnIndex: 1,
        text: "Other session text",
        thinking: "",
      },
    });
    expect(switched).toEqual({
      effectiveLiveText: "",
      effectiveLiveThinking: "",
      shouldClearRetained: true,
    });
  });

  // =========================================================================
  // 2. Direct WS Hydration of Terminal Durable Events & HTTP Reconciliation
  // =========================================================================

  it("extracts valid terminal durable WS frames and ignores non-terminal or malformed frames", () => {
    expect(
      extractHydratableDurableEvent({
        seq: 5,
        eventId: "evt_final_5",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Complete answer with trailing chars!" },
        createdAt: 1_700_000_005_000,
      }),
    ).toMatchObject({
      seq: 5,
      eventId: "evt_final_5",
      sessionId: "sess_1",
      turnIndex: 1,
      kind: "assistant_final",
      payload: { finalText: "Complete answer with trailing chars!" },
    });

    expect(
      extractHydratableDurableEvent({
        seq: 6,
        eventId: "evt_usage_6",
        sessionId: "sess_1",
        turnIndex: 1,
        kind: "usage",
        payload: { inputTokens: 100, cachedTokens: 50, outputTokens: 20 },
      }),
    ).toMatchObject({ kind: "usage", seq: 6 });

    expect(
      extractHydratableDurableEvent({
        seq: 7,
        eventId: "evt_err_7",
        sessionId: "sess_1",
        turnIndex: 2,
        kind: "error",
        payload: { code: "ACP_TURN_FAILED", message: "boom" },
      }),
    ).toMatchObject({ kind: "error", seq: 7 });

    expect(
      extractHydratableDurableEvent({
        seq: 8,
        eventId: "evt_cancel_8",
        sessionId: "sess_1",
        turnIndex: 3,
        kind: "cancelled",
        payload: {},
      }),
    ).toMatchObject({ kind: "cancelled", seq: 8 });

    // Non-terminal or incomplete frames must return null
    expect(
      extractHydratableDurableEvent({
        seq: 2,
        eventId: "evt_tool_2",
        sessionId: "sess_1",
        turnIndex: 1,
        kind: "tool_call",
        payload: {},
      }),
    ).toBeNull();
    expect(
      extractHydratableDurableEvent({
        sessionId: "sess_1",
        kind: "assistant_final",
        payload: { finalText: "missing seq & eventId" },
      }),
    ).toBeNull();
  });

  it("deduplicates hydrated WS events, keeps other session keys referentially stable, and reconciles cleanly with HTTP fetch", () => {
    const idleList: DurableEventRecord[] = [
      {
        seq: 2,
        eventId: "idle_e2",
        sessionId: "sess_idle",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "idle" },
        createdAt: 1_700_000_000_000,
      },
    ];
    let map: Record<string, DurableEventRecord[]> = { sess_idle: idleList };

    const finalEvt: DurableEventRecord = {
      seq: 5,
      eventId: "evt_5",
      sessionId: "sess_active",
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Full final reply with no trailing loss." },
      createdAt: 1_700_000_010_000,
    };
    const usageEvt: DurableEventRecord = {
      seq: 4,
      eventId: "evt_4",
      sessionId: "sess_active",
      turnIndex: 1,
      generation: 1,
      kind: "usage",
      payload: { inputTokens: 1200, cachedTokens: 600, outputTokens: 180 },
      createdAt: 1_700_000_009_500,
    };

    map = appendHydratedDurableEvent(map, finalEvt);
    map = appendHydratedDurableEvent(map, usageEvt);
    // Duplicate push returns exact same map reference
    const mapAfterDup = appendHydratedDurableEvent(map, finalEvt);
    expect(mapAfterDup).toBe(map);
    // Idle session array reference is untouched (zero idle re-renders!)
    expect(map.sess_idle).toBe(idleList);
    // Sorted by seq ascending
    expect(map.sess_active!.map((e) => e.seq)).toEqual([4, 5]);

    const serverPreFinal: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "evt_1",
        sessionId: "sess_active",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Explain it" },
        createdAt: 1_700_000_001_000,
      },
    ];
    const merged = mergeHydratedDurableEvents(serverPreFinal, map.sess_active, "sess_active");
    expect(merged.map((e) => e.seq)).toEqual([1, 4, 5]);
    const timeline = buildConversationTimeline(merged, []);
    expect(timeline[0]?.assistantFinal?.finalText).toBe("Full final reply with no trailing loss.");
    expect(timeline[0]?.usage?.outputTokens).toBe(180);

    // Once HTTP fetchSessionEvents resolves with server-authoritative events (including signed artifacts),
    // serverEvents takes precedence and merge returns exact serverEvents reference.
    const serverPostFinal: DurableEventRecord[] = [
      ...serverPreFinal,
      usageEvt,
      {
        ...finalEvt,
        payload: {
          finalText: "Full final reply with no trailing loss.",
          artifacts: [{ artifactId: "art_1", mime: "image/png", downloadUrl: "/signed/art_1" }],
        },
      },
    ];
    const reconciled = mergeHydratedDurableEvents(serverPostFinal, map.sess_active, "sess_active");
    expect(reconciled).toBe(serverPostFinal);
    expect(reconciled[2]!.payload.artifacts).toBeDefined();

    // After a rollback (higher seq=6), older hydrated seq 4..5 are NEVER re-injected!
    const serverPostRollback: DurableEventRecord[] = [
      {
        seq: 6,
        eventId: "evt_rb_6",
        sessionId: "sess_active",
        turnIndex: 0,
        generation: 2,
        kind: "rollback",
        payload: { targetTurnIndex: 0 },
        createdAt: 1_700_000_020_000,
      },
    ];
    const postRollback = mergeHydratedDurableEvents(
      serverPostRollback,
      map.sess_active,
      "sess_active",
    );
    expect(postRollback).toBe(serverPostRollback);
  });

  // =========================================================================
  // 3. One-shot Final Bottom-Pin Guard on Turn Settlement
  // =========================================================================

  it("pins bottom once on unsettled -> settled when user is at bottom, and strictly preserves 0px drift when reading history", () => {
    const pinnedAtBottom = shouldPinBottomOnTurnSettlement({
      loadingEvents: false,
      prev: { sessionId: "s1", turnIndex: 1, settled: false, wasActive: true },
      activeStreamSessionId: "s1",
      currentTurnIndex: 1,
      currentSettled: true,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(pinnedAtBottom).toBe(true);

    // Reading earlier history -> NEVER scroll!
    const readingHistory = shouldPinBottomOnTurnSettlement({
      loadingEvents: false,
      prev: { sessionId: "s1", turnIndex: 1, settled: false, wasActive: true },
      activeStreamSessionId: "s1",
      currentTurnIndex: 1,
      currentSettled: true,
      userAtBottom: false,
      userLockedReading: true,
    });
    expect(readingHistory).toBe(false);

    // Already settled -> does NOT re-pin on subsequent idle renders
    const alreadySettled = shouldPinBottomOnTurnSettlement({
      loadingEvents: false,
      prev: { sessionId: "s1", turnIndex: 1, settled: true, wasActive: false },
      activeStreamSessionId: "s1",
      currentTurnIndex: 1,
      currentSettled: true,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(alreadySettled).toBe(false);

    // Initial load (prev === null) -> does NOT trigger settlement pin
    const initialLoad = shouldPinBottomOnTurnSettlement({
      loadingEvents: false,
      prev: null,
      activeStreamSessionId: "s1",
      currentTurnIndex: 1,
      currentSettled: true,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(initialLoad).toBe(false);
  });

  // =========================================================================
  // 4. buildPhasedChronologicalBlocks Streaming Parity & Empty-Final Suppression
  // =========================================================================

  it("shows final phase anchor identically during streaming and settled states, and suppresses it for empty finalText", () => {
    const t0 = 1_700_000_000_000;
    const baseEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "e1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Inspect repo and summarize" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "e2",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c1", name: "read_file", input: { path: "README.md" } },
        createdAt: t0 + 1_000,
      },
      {
        seq: 3,
        eventId: "e3",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c1", output: "ok", isError: false, durationMs: 500 },
        createdAt: t0 + 1_500,
      },
      {
        seq: 4,
        eventId: "e4",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c2", name: "grep_search", input: { query: "foo" } },
        createdAt: t0 + 5_500,
      },
      {
        seq: 5,
        eventId: "e5",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c2", output: "found", isError: false, durationMs: 800 },
        createdAt: t0 + 6_300,
      },
    ];

    // Streaming state (before assistant_final lands)
    const streamingTurn = buildConversationTimeline(baseEvents, [])[0]!;
    const streamingPhased = buildPhasedChronologicalBlocks(streamingTurn, baseEvents, {
      isStreamingLiveText: true,
      streamingElapsedMs: 6_500,
    });
    expect(streamingPhased.shouldShowFinalPhaseAnchor).toBe(true);

    // Render streaming TurnBlock -> phased-narration-anchor already mounted with data-phase-kind="streaming" & height:24px
    const session = makeSession({ status: "running" });
    const streamingHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(session),
        turn: streamingTurn,
        turnEvents: baseEvents,
        liveAttachesToLastTurn: true,
        isRunning: true,
        runningElapsedMs: 6_500,
        liveText: "Streaming final summary...",
      }),
    );
    expect(streamingHtml).toContain('data-testid="phased-narration-anchor"');
    expect(streamingHtml).toContain('data-phase-kind="streaming"');
    expect(streamingHtml).toContain("正在回复");
    expect(streamingHtml).toContain("height:24px");

    // Settled state with non-empty finalText -> same 24px anchor transitions to data-phase-kind="final"
    const settledEvents: DurableEventRecord[] = [
      ...baseEvents,
      {
        seq: 6,
        eventId: "e6",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Streaming final summary complete." },
        createdAt: t0 + 7_000,
      },
    ];
    const settledTurn = buildConversationTimeline(settledEvents, [])[0]!;
    const settledPhased = buildPhasedChronologicalBlocks(settledTurn, settledEvents);
    expect(settledPhased.shouldShowFinalPhaseAnchor).toBe(true);

    const settledHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession({ status: "idle" })),
        turn: settledTurn,
        turnEvents: settledEvents,
      }),
    );
    expect(settledHtml).toContain('data-testid="phased-narration-anchor"');
    expect(settledHtml).toContain('data-phase-kind="final"');
    expect(settledHtml).toContain("阶段回复");
    expect(settledHtml).toContain("height:24px");

    // Settled state with EMPTY finalText -> NEVER render phased-narration-anchor!
    const emptyEvents: DurableEventRecord[] = [
      ...baseEvents,
      {
        seq: 6,
        eventId: "e6_empty",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "   " },
        createdAt: t0 + 7_000,
      },
    ];
    const emptyTurn = buildConversationTimeline(emptyEvents, [])[0]!;
    const emptyPhased = buildPhasedChronologicalBlocks(emptyTurn, emptyEvents);
    expect(emptyPhased.shouldShowFinalPhaseAnchor).toBe(false);
  });

  // =========================================================================
  // 5. Scope 2: Policy Rejections & Empty-Turn Diagnostic Callout Card
  // =========================================================================

  it("maps policy rejection reason codes to friendly labels and renders policy_rejection diagnostic card without orphan anchor or blank Copy button", () => {
    expect(formatPolicyRejectionLabel("readonly_root_write_denied")).toBe("只读目录写保护拦截");
    expect(formatPolicyRejectionLabel("l0_write_denied")).toBe("L0 只读模式写入拦截");
    expect(formatPolicyRejectionLabel("l0_write_or_exec_denied")).toBe("L0 只读模式写入拦截");
    expect(formatPolicyRejectionLabel("custom_guard_denied")).toBe("安全策略保护拦截");

    const t0 = 1_700_000_000_000;
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "e1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Touch a file in read-only repo" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "e2",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c1", name: "execute", input: { command: "touch /ro/a.txt" } },
        createdAt: t0 + 1_000,
      },
      {
        seq: 3,
        eventId: "e3",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c1", output: "permission rejected", isError: true, durationMs: 400 },
        createdAt: t0 + 1_400,
      },
      {
        seq: 4,
        eventId: "e4",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c2", name: "execute", input: { command: "echo hi > /ro/b.txt" } },
        createdAt: t0 + 6_000,
      },
      {
        seq: 5,
        eventId: "e5",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c2", output: "permission rejected", isError: true, durationMs: 200 },
        createdAt: t0 + 6_200,
      },
      {
        seq: 6,
        eventId: "e6",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "usage",
        payload: { inputTokens: 2000, cachedTokens: 1000, outputTokens: 80, generationMs: 1000 },
        createdAt: t0 + 6_400,
      },
      {
        seq: 7,
        eventId: "e7",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: {
          finalText: "",
          stopReason: "policy_rejected",
          policyRejections: [
            {
              reason: "readonly_root_write_denied",
              toolName: "execute",
              summary: "touch /ro/a.txt",
              matchedPath: "/ro/a.txt",
              timestamp: t0 + 1_200,
            },
          ],
        },
        createdAt: t0 + 6_500,
      },
    ];

    const turn = buildConversationTimeline(events, [])[0]!;
    expect(turn.assistantFinal?.policyRejections).toHaveLength(1);
    expect(turn.assistantFinal?.stopReason).toBe("policy_rejected");

    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn,
        turnEvents: events,
      }),
    );

    expect(html).toContain('data-testid="empty-turn-diagnostic-card"');
    expect(html).toContain('data-diagnostic-kind="policy_rejection"');
    expect(html).toContain("只读目录写保护拦截");
    expect(html).toContain("readonly_root_write_denied");
    expect(html).toContain("touch /ro/a.txt");
    expect(html).toContain("/ro/a.txt");
    // ZERO orphan phased-narration-anchor!
    expect(html).not.toContain('data-testid="phased-narration-anchor"');
    // Blank Copy button suppressed; Retry, Fork, and usage telemetry kept intact!
    expect(html).not.toContain(">复制<");
    expect(html).toContain(">重试<");
    expect(html).toContain('data-testid="assistant-fork-from-turn-btn"');
    expect(html).toContain('data-testid="turn-usage-telemetry"');
  });

  it("renders tool_error and plain empty diagnostic cards cleanly when finalText is empty without policyRejections", () => {
    const t0 = 1_700_000_000_000;
    const toolErrEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "te1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Run failing command" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "te2",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c1", name: "execute", input: { command: "exit 1" } },
        createdAt: t0 + 500,
      },
      {
        seq: 3,
        eventId: "te3",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c1", output: "command exited with 1", isError: true, durationMs: 200 },
        createdAt: t0 + 700,
      },
      {
        seq: 4,
        eventId: "te4",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "" },
        createdAt: t0 + 1_000,
      },
    ];

    const toolErrTurn = buildConversationTimeline(toolErrEvents, [])[0]!;
    const toolErrHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn: toolErrTurn,
        turnEvents: toolErrEvents,
      }),
    );
    expect(toolErrHtml).toContain('data-testid="empty-turn-diagnostic-card"');
    expect(toolErrHtml).toContain('data-diagnostic-kind="tool_error"');
    expect(toolErrHtml).toContain("本轮因工具执行报错提前结束，未返回正文回复");
    expect(toolErrHtml).not.toContain(">复制<");

    const plainEmptyEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "pe1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Hello" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "pe2",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "", stopReason: "end_turn" },
        createdAt: t0 + 800,
      },
    ];
    const plainEmptyTurn = buildConversationTimeline(plainEmptyEvents, [])[0]!;
    const plainEmptyHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn: plainEmptyTurn,
        turnEvents: plainEmptyEvents,
      }),
    );
    expect(plainEmptyHtml).toContain('data-testid="empty-turn-diagnostic-card"');
    expect(plainEmptyHtml).toContain('data-diagnostic-kind="empty"');
    expect(plainEmptyHtml).toContain("本轮执行已结束，未返回正文内容");
    expect(plainEmptyHtml).toContain("end_turn");
    expect(plainEmptyHtml).not.toContain(">复制<");
  });

  // =========================================================================
  // 7. Preserved partialText on terminal error events (live WS + SQLite reload)
  // =========================================================================

  it("hydrates error.partialText on live WS & reload, renders above error banner without duplicating liveText, and stays backward-compatible when omitted", () => {
    const t0 = 1_700_000_020_000;
    const rawWsError = {
      seq: 2,
      eventId: "err_partial_1",
      sessionId: "sess_w38_001",
      turnIndex: 1,
      generation: 1,
      kind: "error",
      payload: {
        code: "ACP_TURN_FAILED",
        message: "ACP turn inactivity timeout (300000ms) — blocked by unresolved non-daemon background command",
        partialText: "## 已完成分析\n\n请先访问 https://example.com/login 完成登录。",
      },
      createdAt: t0 + 5_000,
    };

    const hydrated = extractHydratableDurableEvent(rawWsError);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.payload.partialText).toBe(rawWsError.payload.partialText);

    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "u_err_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "帮我检查并启动登录流" },
        createdAt: t0,
      },
      hydrated!,
    ];

    const turns = buildConversationTimeline(events, []);
    expect(turns).toHaveLength(1);
    const errTurn = turns[0]!;
    expect(errTurn.error?.partialText).toBe(rawWsError.payload.partialText);

    // Retained live text buffer clears immediately once turn.error hydrates -> zero duplication
    const retainedRes = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_w38_001",
      lastTurn: errTurn,
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained: {
        sessionId: "sess_w38_001",
        turnIndex: 1,
        text: rawWsError.payload.partialText,
        thinking: "",
      },
    });
    expect(retainedRes.effectiveLiveText).toBe("");
    expect(retainedRes.shouldClearRetained).toBe(true);

    // Renders preserved partial prose ABOVE red error banner with badge + copy button
    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn: errTurn,
        turnEvents: events,
      }),
    );
    const partialIdx = html.indexOf('data-testid="turn-error-partial-text"');
    const bannerIdx = html.indexOf('data-testid="turn-error-banner"');
    expect(partialIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(partialIdx);
    expect(html).toContain('data-testid="turn-error-partial-badge"');
    expect(html).toContain('data-testid="copy-partial-text-btn"');
    expect(html).toContain("已完成分析");
    expect(html).toContain("ACP_TURN_FAILED");
    // Rendered exactly once (never duplicated)
    expect(html.split("已完成分析").length - 1).toBe(1);

    // Backward-compatible when partialText is omitted
    const legacyEvents: DurableEventRecord[] = [
      events[0]!,
      {
        seq: 2,
        eventId: "err_legacy_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "error",
        payload: { code: "ACP_TURN_FAILED", message: "Process exited unexpectedly" },
        createdAt: t0 + 2_000,
      },
    ];
    const legacyTurn = buildConversationTimeline(legacyEvents, [])[0]!;
    expect(legacyTurn.error?.partialText).toBeUndefined();
    const legacyHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn: legacyTurn,
        turnEvents: legacyEvents,
      }),
    );
    expect(legacyHtml).not.toContain('data-testid="turn-error-partial-text"');
    expect(legacyHtml).toContain('data-testid="turn-error-banner"');
    expect(legacyHtml).toContain("Process exited unexpectedly");
  });

  // =========================================================================
  // 8. job_state(interrupted_unknown) partialText rescue & legacy fallback
  // =========================================================================

  it("handles job_state(interrupted_unknown) with & without partialText, settles tools/approvals, and avoids duplication when assistant_final exists", () => {
    const t0 = 1_700_000_030_000;

    // 8a. Live WS hydration accepts job_state(interrupted_unknown) and ignores non-terminal job_state
    const rawWsInterrupted = {
      seq: 5,
      eventId: "js_int_1",
      sessionId: "sess_w38_001",
      turnIndex: 1,
      generation: 2,
      kind: "job_state",
      payload: {
        runId: "run_int_1",
        state: "interrupted_unknown",
        reason: "node_reconcile_missing",
        message: "Node reconnected without active run; retired without blind replay",
        partialText: "## Reconnect Rescue\n\nAlready streamed before node restart.",
      },
      createdAt: t0 + 4_000,
    };
    const hydrated = extractHydratableDurableEvent(rawWsInterrupted);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.kind).toBe("job_state");
    expect(hydrated?.payload.partialText).toBe(rawWsInterrupted.payload.partialText);

    expect(
      extractHydratableDurableEvent({
        seq: 6,
        eventId: "js_running_6",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 2,
        kind: "job_state",
        payload: { runId: "run_int_1", state: "running" },
      }),
    ).toBeNull();

    // 8b. job_state(interrupted_unknown) WITH partialText + open running tool & pending approval
    const eventsWithPartial: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "u_int_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Check cluster health" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "tc_int_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "call_open_1", name: "run_command", input: { command: "kubectl get pods" } },
        createdAt: t0 + 1_000,
      },
      {
        seq: 3,
        eventId: "ap_int_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "appr_open_1",
          toolName: "run_command",
          summary: "Restart pod",
          level: "L2",
        },
        createdAt: t0 + 2_000,
      },
      hydrated!,
    ];

    const turns = buildConversationTimeline(eventsWithPartial, []);
    expect(turns).toHaveLength(1);
    const interruptedTurn = turns[0]!;
    expect(interruptedTurn.error).toEqual({
      eventId: "js_int_1",
      code: "NODE_RECONCILE_MISSING",
      message: "Node reconnected without active run; retired without blind replay",
      partialText: "## Reconnect Rescue\n\nAlready streamed before node restart.",
    });
    expect(interruptedTurn.tools[0]?.status).toBe("error");
    expect(interruptedTurn.approvals[0]?.resolvedDecision).toBe("cancelled");
    expect(interruptedTurn.approvals[0]?.cancelled).toBe(true);

    // Retained live buffer clears cleanly once turn.error is hydrated
    const retained = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_w38_001",
      lastTurn: interruptedTurn,
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained: {
        sessionId: "sess_w38_001",
        turnIndex: 1,
        text: rawWsInterrupted.payload.partialText,
        thinking: "",
      },
    });
    expect(retained.effectiveLiveText).toBe("");
    expect(retained.shouldClearRetained).toBe(true);

    // TurnBlock renders partial prose card ABOVE interruption error banner
    const htmlWithPartial = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession({ status: "interrupted_unknown" })),
        turn: interruptedTurn,
        turnEvents: eventsWithPartial,
      }),
    );
    const partialIdx = htmlWithPartial.indexOf('data-testid="turn-error-partial-text"');
    const bannerIdx = htmlWithPartial.indexOf('data-testid="turn-error-banner"');
    expect(partialIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(partialIdx);
    expect(htmlWithPartial).toContain("Already streamed before node restart.");
    expect(htmlWithPartial).toContain("NODE_RECONCILE_MISSING");
    expect(htmlWithPartial).toContain(
      "Node reconnected without active run; retired without blind replay",
    );

    // 8c. Historical job_state(interrupted_unknown) WITHOUT partialText or message -> clear banner, not blank
    const legacyEvents: DurableEventRecord[] = [
      eventsWithPartial[0]!,
      eventsWithPartial[1]!,
      {
        seq: 3,
        eventId: "js_legacy_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 2,
        kind: "job_state",
        payload: {
          runId: "run_legacy_1",
          state: "interrupted_unknown",
          reason: "node_reconcile_missing",
        },
        createdAt: t0 + 3_000,
      },
    ];
    const legacyTurn = buildConversationTimeline(legacyEvents, [])[0]!;
    expect(legacyTurn.tools[0]?.status).toBe("error");
    expect(legacyTurn.error?.partialText).toBeUndefined();
    expect(legacyTurn.error?.code).toBe("NODE_RECONCILE_MISSING");
    expect(legacyTurn.error?.message).toBe(
      "Node reconnected without active run; retired without blind replay",
    );
    const legacyHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession({ status: "interrupted_unknown" })),
        turn: legacyTurn,
        turnEvents: legacyEvents,
      }),
    );
    expect(legacyHtml).not.toContain('data-testid="turn-error-partial-text"');
    expect(legacyHtml).toContain('data-testid="turn-error-banner"');
    expect(legacyHtml).toContain(
      "Node reconnected without active run; retired without blind replay",
    );

    // 8d. When assistant_final already exists on the turn, do NOT duplicate partialText or set error
    const finalizedEvents: DurableEventRecord[] = [
      eventsWithPartial[0]!,
      {
        seq: 2,
        eventId: "af_int_1",
        sessionId: "sess_w38_001",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Final completed answer." },
        createdAt: t0 + 2_500,
      },
      hydrated!,
    ];
    const finalizedTurn = buildConversationTimeline(finalizedEvents, [])[0]!;
    expect(finalizedTurn.assistantFinal?.finalText).toBe("Final completed answer.");
    expect(finalizedTurn.error).toBeUndefined();
    const finalizedHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeTurnBlockBaseProps(makeSession()),
        turn: finalizedTurn,
        turnEvents: finalizedEvents,
      }),
    );
    expect(finalizedHtml).not.toContain('data-testid="turn-error-partial-text"');
    expect(finalizedHtml).toContain("Final completed answer.");
  });
});
