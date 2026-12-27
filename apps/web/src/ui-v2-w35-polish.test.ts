import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { CronJobRecord, DurableEventRecord, SessionSummary } from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import {
  computePureGenerationRate,
  estimateDeltaTokens,
  formatGenerationRate,
  formatTurnSpeedTooltip,
  STREAM_RATE_IDLE_HIDE_MS,
  StreamRateTracker,
} from "./lib/stream-rate.js";
import { serializeWakeupJobsSignature } from "./components/inspector/InspectorSchedulePane.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w35_001",
    botId: "bot_1",
    nodeId: "node_1",
    logicalLaneId: "lane_w35_001",
    title: "Wave 3.5 Telemetry & Steer UI",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "high",
    generation: 1,
    status: "idle",
    derivedState: "idle",
    turnCount: 1,
    totalInputTokens: 10000,
    totalCachedTokens: 8000,
    totalOutputTokens: 1200,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_040_000,
    ...overrides,
  };
}

describe("UI v2 Wave 3.5 — Stream Rate Telemetry, Steer Status Pills, Schedule Stability & Files Header", () => {
  // =========================================================================
  // 1. stream-rate.ts (CJK/ASCII estimator, 2s window, 1.5s idle hide, TTFT, pure generationMs rate)
  // =========================================================================

  it("estimates CJK (~1.5 chars/tok) and ASCII (~4 chars/tok) token counts accurately", () => {
    expect(estimateDeltaTokens("")).toBe(0);
    expect(estimateDeltaTokens("abcd")).toBeCloseTo(1, 5); // 4 ASCII chars -> 1 tok
    expect(estimateDeltaTokens("你好世")).toBeCloseTo(2, 5); // 3 CJK chars -> 2 tok
    expect(estimateDeltaTokens("你好世abcd")).toBeCloseTo(3, 5); // mixed
  });

  it("tracks 2-second sliding window EWMA tok/s, records live TTFT, and auto-hides after 1.5s tool pause", () => {
    const tracker = new StreamRateTracker();
    const t0 = 1_700_000_000_000;
    tracker.recordTurnStart("s1", t0);

    // First delta arrives at t0 + 1200ms (TTFT = 1200ms)
    tracker.recordDelta("s1", "a".repeat(160), t0 + 1_200); // 40 tokens
    tracker.recordDelta("s1", "a".repeat(160), t0 + 1_700); // 40 tokens
    tracker.recordDelta("s1", "a".repeat(160), t0 + 2_200); // 40 tokens (120 tok over 1.0s => ~120 tok/s)

    const liveSnap = tracker.snapshot("s1", t0 + 2_200);
    expect(liveSnap).not.toBeNull();
    expect(liveSnap!.active).toBe(true);
    expect(liveSnap!.ttftMs).toBe(1_200);
    expect(liveSnap!.tokensPerSec).toBeGreaterThanOrEqual(80);
    expect(liveSnap!.tokensPerSec).toBeLessThanOrEqual(160);

    // Tool pause: 1.5s with no deltas -> MUST hide (NEVER display 0 tok/s!)
    const pausedSnap = tracker.snapshot("s1", t0 + 2_200 + STREAM_RATE_IDLE_HIDE_MS);
    expect(pausedSnap).not.toBeNull();
    expect(pausedSnap!.active).toBe(false);
    expect(pausedSnap!.tokensPerSec).toBeNull();
    expect(pausedSnap!.ttftMs).toBe(1_200);

    // Resuming after tool pause starts a clean new burst window
    const resumeAt = t0 + 15_000;
    tracker.recordDelta("s1", "中文测试内容".repeat(10), resumeAt); // 60 CJK chars => 40 tokens
    tracker.recordDelta("s1", "中文测试内容".repeat(10), resumeAt + 500); // 40 tokens
    const resumedSnap = tracker.snapshot("s1", resumeAt + 500);
    expect(resumedSnap!.active).toBe(true);
    expect(resumedSnap!.tokensPerSec).toBeGreaterThan(50);
  });

  it("computes accurate post-turn pure generation rate (excluding tool waits) and formats breakdown tooltip", () => {
    // 1820 output tokens over 18.2s pure generation (even if total turn took 41.5s) -> 100 tok/s
    expect(computePureGenerationRate(1_820, 18_200)).toBe(100);
    expect(formatGenerationRate(100)).toBe("100 tok/s");
    expect(formatGenerationRate(88, { approximate: true })).toBe("~88 tok/s");

    // Guard rails: missing/too-small generationMs or zero outputTokens -> null
    expect(computePureGenerationRate(0, 10_000)).toBeNull();
    expect(computePureGenerationRate(500, undefined)).toBeNull();
    expect(computePureGenerationRate(500, 10)).toBeNull();
    expect(computePureGenerationRate(50_000, 50)).toBeNull(); // implausible >5000 tok/s

    expect(
      formatTurnSpeedTooltip({
        ttftMs: 1_400,
        generationMs: 18_200,
        totalDurationMs: 41_500,
      }),
    ).toBe("首字延迟 1.4s · 纯生成耗时 18.2s · 总耗时 41.5s");

    // Historical turn without ttftMs/generationMs gracefully omits unavailable fields
    expect(formatTurnSpeedTooltip({ totalDurationMs: 12_300 })).toBe("总耗时 12.3s");
    expect(formatTurnSpeedTooltip({})).toBeUndefined();
  });

  // =========================================================================
  // 2. chat-stream.ts + TurnBlock.tsx: steer status pills + live & post-turn tok/s
  // =========================================================================

  it("parses user_steer, steer_consumed, steer_recovered, and usage.{generationMs, ttftMs} in buildConversationTimeline", () => {
    const t0 = 1_700_000_000_000;
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: "sess_w35_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Run checks", permissionLevel: "L1" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "ev_st1",
        sessionId: "sess_w35_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_steer",
        payload: { steerId: "str_1", runId: "run_1", text: "Steer 1", mode: "prompt_followup" },
        createdAt: t0 + 1_000,
      },
      {
        seq: 3,
        eventId: "ev_st2",
        sessionId: "sess_w35_001",
        turnIndex: 1,
        generation: 1,
        kind: "user_steer",
        payload: {
          steerId: "str_2",
          runId: "run_1",
          text: "Steer 2 with screenshot",
          mode: "prompt_followup",
          artifacts: [
            {
              artifactId: "art_1",
              mime: "image/png",
              byteSize: 1234,
              sha256: "a".repeat(64),
              filename: "shot.png",
              downloadUrl: "http://127.0.0.1:4310/api/v1/artifacts/art_1?token=sig",
            },
          ],
        },
        createdAt: t0 + 2_000,
      },
      {
        seq: 4,
        eventId: "ev_sc1",
        sessionId: "sess_w35_001",
        turnIndex: 1,
        generation: 1,
        kind: "steer_consumed",
        payload: { steerId: "str_1", runId: "run_1", mode: "prompt_followup" },
        createdAt: t0 + 3_000,
      },
      {
        seq: 5,
        eventId: "ev_sr2",
        sessionId: "sess_w35_001",
        turnIndex: 2,
        generation: 2,
        kind: "steer_recovered",
        payload: {
          steerEventIds: ["ev_st2"],
          steerIds: ["str_2"],
          recoveredRunId: "run_2",
          recoveredTurnIndex: 2,
        },
        createdAt: t0 + 5_000,
      },
      {
        seq: 6,
        eventId: "ev_usage",
        sessionId: "sess_w35_001",
        turnIndex: 2,
        generation: 2,
        kind: "usage",
        payload: {
          inputTokens: 120_000,
          cachedTokens: 100_000,
          outputTokens: 1_880,
          generationMs: 20_000,
          ttftMs: 1_400,
        },
        createdAt: t0 + 41_500,
      },
      {
        seq: 7,
        eventId: "ev_final",
        sessionId: "sess_w35_001",
        turnIndex: 2,
        generation: 2,
        kind: "assistant_final",
        payload: { finalText: "All done!" },
        createdAt: t0 + 41_500,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(2);
    const turn1 = turns[0]!;
    expect(turn1.steers).toHaveLength(2);
    expect(turn1.steers[0]!.status).toBe("consumed");
    expect(turn1.steers[1]!.status).toBe("recovered");
    expect(turn1.steers[1]!.artifacts).toHaveLength(1);

    const turn2 = turns[1]!;
    expect(turn2.usage?.generationMs).toBe(20_000);
    expect(turn2.usage?.ttftMs).toBe(1_400);

    // Render TurnBlock for Turn 1 (steer badges) and Turn 2 (post-turn tok/s + tooltip)
    const noopAsync = async () => undefined;
    const baseProps = {
      turnEvents: [],
      segmentSessionId: "sess_w35_001",
      readOnly: false,
      isCurrentSegment: true,
      hubUrl: "http://127.0.0.1:4310",
      theme: "light" as const,
      session: makeSession(),
      bot: null,
      bots: [],
      botById: new Map(),
      nodeById: new Map(),
      childSessionById: new Map(),
      activeStreamSessionId: "sess_w35_001",
      flashedTurn: null,
      editingTurn: null,
      setEditingTurn: () => undefined,
      rollbackEditTurnIndex: null,
      onStartRollbackEdit: () => undefined,
      onRollbackOnlyTurn: () => undefined,
      liveAttachesToLastTurn: false,
      lastTurnIndex: 2,
      latestFinalTurnIndex: 2,
      isRunning: false,
      sending: false,
      rollingBackTurn: null,
      runningElapsedMs: 0,
      liveText: "",
      liveThinking: "",
      liveStreamRate: null,
      copiedKey: null,
      cancellingTakeoverId: null,
      busyDecisionId: null,
      liveTakeoverStatusById: new Map(),
      liveDecisionById: new Map(),
      resolveBotIdForChildReport: () => undefined,
      onOpenInspector: () => undefined,
      onOpenFile: () => undefined,
      onCopyText: noopAsync,
      onQuickReply: noopAsync,
      onResolveApproval: noopAsync,
      onCancelTakeover: noopAsync,
      onAnswerDecision: noopAsync,
      onDismissDecision: noopAsync,
      onInlineRollback: noopAsync,
      onRollbackAndResend: noopAsync,
    };

    const htmlTurn1 = renderToStaticMarkup(
      createElement(ConversationTurnBlock, { ...baseProps, turn: turn1 }),
    );
    expect(htmlTurn1).toContain('data-steer-status="consumed"');
    expect(htmlTurn1).toContain("已送达");
    expect(htmlTurn1).toContain('data-steer-status="recovered"');
    expect(htmlTurn1).toContain("中断后已自动补发");

    const htmlTurn2 = renderToStaticMarkup(
      createElement(ConversationTurnBlock, { ...baseProps, turn: turn2 }),
    );
    expect(htmlTurn2).toContain('data-testid="turn-output-rate"');
    expect(htmlTurn2).toContain("94 tok/s");
    expect(htmlTurn2).toContain("首字延迟 1.4s · 纯生成耗时 20.0s");

    // Live streaming rate renders when active, and hides when paused during tools
    const htmlLiveActive = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...baseProps,
        turn: { ...turn1, assistantFinal: undefined },
        liveAttachesToLastTurn: true,
        lastTurnIndex: 1,
        isRunning: true,
        runningElapsedMs: 12_400,
        liveText: "Streaming response...",
        liveStreamRate: { active: true, tokensPerSec: 88, ttftMs: 1_100 },
      }),
    );
    expect(htmlLiveActive).toContain('data-testid="live-stream-rate"');
    expect(htmlLiveActive).toContain("~88 tok/s");

    const htmlLivePaused = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...baseProps,
        turn: { ...turn1, assistantFinal: undefined },
        liveAttachesToLastTurn: true,
        lastTurnIndex: 1,
        isRunning: true,
        runningElapsedMs: 15_000,
        liveText: "Streaming response...",
        liveStreamRate: { active: false, tokensPerSec: null, ttftMs: 1_100 },
      }),
    );
    expect(htmlLivePaused).not.toContain('data-testid="live-stream-rate"');
    expect(htmlLivePaused).not.toContain("0 tok/s");
  });

  // =========================================================================
  // 3. InspectorSchedulePane stability (cronEventTick isolation + no skeleton flash)
  // =========================================================================

  it("isolates cronEventTick strictly to cron_updated events and never increments on tool/plan/turn events", () => {
    expect(classifyDurableWsEvent({ kind: "cron_updated", sessionId: "s1" }).incrementCronEventTick).toBe(true);
    expect(classifyDurableWsEvent({ kind: "tool_call", sessionId: "s1" }).incrementCronEventTick).toBeFalsy();
    expect(classifyDurableWsEvent({ kind: "tool_result", sessionId: "s1" }).incrementCronEventTick).toBeFalsy();
    expect(classifyDurableWsEvent({ kind: "plan_update", sessionId: "s1" }).incrementCronEventTick).toBeFalsy();
    expect(classifyDurableWsEvent({ kind: "assistant_final", sessionId: "s1" }).incrementCronEventTick).toBeFalsy();
    expect(classifyDurableWsEvent({ kind: "user_steer", sessionId: "s1" }).incrementEventTick).toBe(true);
    expect(classifyDurableWsEvent({ kind: "steer_consumed", sessionId: "s1" }).incrementEventTick).toBe(true);
    expect(classifyDurableWsEvent({ kind: "steer_recovered", sessionId: "s1" }).incrementEventTick).toBe(true);

    const job: CronJobRecord = {
      id: "cj_1",
      name: "Check CI",
      scheduleMode: "once",
      cronExpr: "",
      kind: "turn",
      sessionId: "s1",
      enabled: true,
      runAt: 1_700_000_600_000,
      firedAt: null,
      prompt: "Check CI status",
      createdAt: 1_700_000_000_000,
    };
    expect(serializeWakeupJobsSignature([job])).toBe(serializeWakeupJobsSignature([{ ...job }]));
    expect(serializeWakeupJobsSignature([job])).not.toBe(
      serializeWakeupJobsSignature([{ ...job, firedAt: 1_700_000_601_000 }]),
    );

    const scheduleSrc = readFileSync(
      resolve(process.cwd(), "src/components/inspector/InspectorSchedulePane.tsx"),
      "utf-8",
    );
    expect(scheduleSrc).toContain("cronEventTick");
    expect(scheduleSrc).not.toContain("eventTick");
    expect(scheduleSrc).toContain("!hasLoadedOnce && loading && jobs.length === 0");
  });

  // =========================================================================
  // 4. InspectorFilesPane header overlap hardening
  // =========================================================================

  it("hardens InspectorFilesPane preview header against flex overflow collisions", () => {
    const filesSrc = readFileSync(
      resolve(process.cwd(), "src/components/inspector/InspectorFilesPane.tsx"),
      "utf-8",
    );
    expect(filesSrc).toContain('data-testid="file-preview-header"');
    expect(filesSrc).toContain('data-testid="file-preview-header-meta"');
    expect(filesSrc).toContain('data-testid="file-preview-line-count-badge"');
    expect(filesSrc).toContain('overflow: "hidden"');
    expect(filesSrc).toContain('data-testid="markdown-view-toggle"');
    expect(filesSrc).toContain('whiteSpace: "nowrap"');
  });
});
