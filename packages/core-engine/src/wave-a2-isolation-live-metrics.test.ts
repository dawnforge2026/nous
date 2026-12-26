import { describe, expect, it } from "vitest";
import { CoreDatabase } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { CoreOrchestrator, type SessionMetricsUpdatedNotification } from "./orchestrator.js";

function setupEngine(opts?: ConstructorParameters<typeof CoreOrchestrator>[2]) {
  const db = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus, opts);
  orch.upsertNode({
    id: "node-a2",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-a2",
    capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    status: "online",
  });
  const bot = orch.createBot({
    name: "ResearcherBot",
    defaultNodeId: "node-a2",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: "/tmp/bot-a2",
    tokenBudgetPerRoot: 0,
  });
  return { db, bus, orch, bot };
}

describe("Wave A2 core-engine subagent step_count isolation & live token flushing", () => {
  it("isolates parent session step_count from provider-native subagent tool calls and prevents premature rollover", () => {
    const { db, orch, bot } = setupEngine({
      rolloverStepLimits: {
        standardSoftWarnSteps: 10,
        standardHardRolloverSteps: 15,
      },
    });
    const sess = orch.createSession({ botId: bot.id, title: "Parallel subagents" });
    const turn = orch.submitTurn({
      callerId: "web",
      requestId: "sub-iso-1",
      sessionId: sess.id,
      userPrompt: "Fan out 3 parallel subagents",
    });

    // 2 parent tool calls (invoke_subagent spawns)
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "tool_start", callId: "parent_call_1", name: "invoke_subagent", input: { Role: "Researcher A" } },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "tool_start", callId: "parent_call_2", name: "invoke_subagent", input: { Role: "Researcher B" } },
    });

    // 30 subagent tool calls: half tagged explicitly, half detected solely via <uuid>:<callId> prefix
    const subA = "11111111-2222-4333-8444-555555555555";
    const subB = "7262b454-19c2-4f0c-9a1f-d9db308a7fbe";
    for (let i = 0; i < 15; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: `${subA}:read_${i}`,
          name: "read_file",
          input: { path: `src/a_${i}.ts` },
          isSubagentTool: true,
          subagentId: subA,
          subagentRole: "Researcher A",
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: `${subB}:grep_${i}`,
          name: "grep_search",
          input: { query: `sym_${i}` },
        },
      });
    }

    // Parent stepCount MUST remain 2 (NOT 32!) and rollover MUST stay "ok"
    expect(orch.getSession(sess.id)?.stepCount).toBe(2);
    expect(orch.assessRollover(sess.id).level).toBe("ok");

    // Finish turn, then test fork & rollback step_count recomputation also exclude subagent tools
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "All research complete" },
    });

    const forked = orch.forkSession({ sourceSessionId: sess.id, atTurn: 1 });
    expect(forked.session.stepCount).toBe(2);

    const turn2 = orch.submitTurn({
      callerId: "web",
      requestId: "sub-iso-2",
      sessionId: sess.id,
      userPrompt: "Turn 2",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "tool_start", callId: "parent_call_3", name: "edit_file", input: {} },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "done", finalText: "Done turn 2" },
    });
    expect(orch.getSession(sess.id)?.stepCount).toBe(3);

    orch.prepareRollback({ sessionId: sess.id, targetTurn: 1, supportsNativeRollback: false });
    expect(orch.getSession(sess.id)?.stepCount).toBe(2);

    db.close();
  });

  it("flushes live step_usage to SQLite on 5-step or 12s thresholds and reconciles final usage with ZERO double-counting", () => {
    const { db, orch, bot } = setupEngine({
      liveUsageFlushIntervalMs: 12_000,
      liveUsageFlushStepThreshold: 5,
    });
    const metricsEvents: SessionMetricsUpdatedNotification[] = [];
    const unsub = orch.onSessionMetricsUpdated((m) => metricsEvents.push(m));

    const sess = orch.createSession({ botId: bot.id, title: "Long running turn" });

    // Turn 1 baseline: 10_000 in / 4_000 cached / 500 out
    const t1 = orch.submitTurn({
      callerId: "web",
      requestId: "flush-t1",
      sessionId: sess.id,
      userPrompt: "Turn 1",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 10_000, cachedTokens: 4_000, outputTokens: 500, peakContextTokens: 8_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "T1 done" },
    });

    // Turn 2 long-running turn
    const t2 = orch.submitTurn({
      callerId: "web",
      requestId: "flush-t2",
      sessionId: sess.id,
      userPrompt: "Long turn 2",
    });
    const t2Start = orch.getActiveTurnStartedAt(sess.id)!;
    expect(t2Start).toBeGreaterThan(0);

    // Emit live step_usage at +1s (below 12s & <5 steps -> NOT flushed to SQLite yet)
    orch.recordLiveStepUsage(sess.id, {
      runId: t2.runId,
      generation: t2.generation,
      inputTokens: 25_000,
      cachedTokens: 15_000,
      uncachedInputTokens: 10_000,
      outputTokens: 1_000,
      currentContextTokens: 26_000,
      stepIndex: 1,
      updatedAt: t2Start + 1_000,
    });
    expect(orch.getSession(sess.id)?.totalInputTokens).toBe(10_000);
    expect(metricsEvents).toHaveLength(0);

    // 5 tool steps trigger throttled SQLite flush immediately!
    for (let i = 1; i <= 5; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "tool_start", callId: `c_${i}`, name: "read_file", input: {} },
      });
    }
    const afterStepFlush = orch.getSession(sess.id)!;
    expect(afterStepFlush.totalInputTokens).toBe(35_000); // 10k + 25k flushed!
    expect(afterStepFlush.totalCachedTokens).toBe(19_000); // 4k + 15k
    expect(afterStepFlush.totalOutputTokens).toBe(1_500); // 500 + 1k
    expect(afterStepFlush.peakContextTokens).toBe(26_000);
    expect(metricsEvents).toHaveLength(1);

    // TaskTrace & RolloverChain MUST NOT double-count already-flushed tokens!
    const traceAfterFlush = orch.getTaskTrace(sess.id);
    expect(traceAfterFlush.summary.tokens.grossInput).toBe(35_000);
    expect(traceAfterFlush.summary.tokens.cachedInput).toBe(19_000);
    expect(traceAfterFlush.summary.tokens.output).toBe(1_500);

    // More tokens arrive at +15s (>=12s after previous flush -> triggers time-based flush!)
    const nextTs = metricsEvents[0]!.timestamp + 13_000;
    orch.recordLiveStepUsage(sess.id, {
      runId: t2.runId,
      generation: t2.generation,
      inputTokens: 60_000,
      cachedTokens: 40_000,
      uncachedInputTokens: 20_000,
      outputTokens: 2_500,
      currentContextTokens: 42_000,
      stepIndex: 6,
      updatedAt: nextTs,
    });
    expect(metricsEvents).toHaveLength(2);
    expect(orch.getSession(sess.id)?.totalInputTokens).toBe(70_000); // 10k + 60k
    expect(orch.getSession(sess.id)?.peakContextTokens).toBe(42_000);

    // Final turn usage arrives (75_000 in / 50_000 cached / 3_200 out) -> reconciles ONLY remaining delta!
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "usage",
        inputTokens: 75_000,
        cachedTokens: 50_000,
        outputTokens: 3_200,
        peakContextTokens: 42_000,
      },
    });
    const reconciled = orch.getSession(sess.id)!;
    expect(reconciled.totalInputTokens).toBe(85_000); // EXACT: 10k + 75k (ZERO double-counting!)
    expect(reconciled.totalCachedTokens).toBe(54_000); // EXACT: 4k + 50k
    expect(reconciled.totalOutputTokens).toBe(3_700); // EXACT: 500 + 3.2k
    expect(orch.getLiveStepUsage(sess.id)).toBeNull();

    // Duplicate final usage for the exact same (sessionId, runId, turnIndex) is idempotent!
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "usage",
        inputTokens: 75_000,
        cachedTokens: 50_000,
        outputTokens: 3_200,
        peakContextTokens: 42_000,
      },
    });
    expect(orch.getSession(sess.id)?.totalInputTokens).toBe(85_000);

    unsub();
    db.close();
  });
});
