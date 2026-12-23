import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "./index.js";

describe("@nous/core-engine Native Observatory", () => {
  it("aggregates token cache hit ratio, tool latency breakdown, nodes, and drafts natively from SQLite", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    orch.upsertNode({
      id: "node-mac-1",
      name: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk1",
      capabilities: {
        acpProviders: ["codex-acp", "claude-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "seatbelt",
        cow: "apfs",
      },
      allowedRoots: ["/Users/dev"],
      status: "online",
    });

    const bot = orch.createBot({
      name: "architect",
      defaultNodeId: "node-mac-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/tmp",
    });

    const sess = orch.createSession({ botId: bot.id });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "obs-req-1",
      sessionId: sess.id,
      cwd: "/tmp",
      userPrompt: "Analyze latency",
    });

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "tool_start", callId: "c1", name: "git_diff", input: {} },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "tool_end", callId: "c1", output: "ok", isError: false, durationMs: 240 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "usage", inputTokens: 10_000, cachedTokens: 6_500, outputTokens: 1_200 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "Done" },
    });

    orch.createSkillDraft({
      kind: "skill",
      sourceSession: sess.id,
      title: "sample-skill",
      contentMd: "---\nname: sample-skill\ndescription: demo\n---\nbody",
    });

    const overview = orch.getObservatoryOverview();
    expect(overview.tokens.totalInput).toBe(10_000);
    expect(overview.tokens.totalCached).toBe(6_500);
    expect(overview.tokens.cacheHitRatio).toBeCloseTo(0.65, 2);
    expect(overview.toolStats[0]).toMatchObject({
      toolName: "git_diff",
      calls: 1,
      errors: 0,
      avgDurationMs: 240,
      maxDurationMs: 240,
    });
    expect(overview.nodes[0]?.platform).toBe("darwin");
    expect(overview.drafts.proposed).toBe(1);

    coreDb.close();
  });

  it("PR #15 P1-2: computes accurate cacheHitRatio even for legacy pre-v0.5.4 rows where cached > input (uncached) and normalizes incoming usage events", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    orch.upsertNode({
      id: "node-agy",
      name: "agy-node",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-agy",
      capabilities: {
        acpProviders: ["agy-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "seatbelt",
        cow: "apfs",
      },
      allowedRoots: [],
      status: "online",
    });
    const bot = orch.createBot({
      name: "agy-bot",
      defaultNodeId: "node-agy",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      homeDir: "/tmp",
    });

    // 1. Legacy pre-v0.5.4 session row where total_input_tokens stored uncached (155,396) < total_cached_tokens (156,177)
    const legacySess = orch.createSession({ botId: bot.id });
    coreDb.db
      .prepare(
        "UPDATE sessions SET total_input_tokens = ?, total_cached_tokens = ?, total_output_tokens = ? WHERE id = ?",
      )
      .run(155_396, 156_177, 12_000, legacySess.id);

    const legacyOverview = orch.getObservatoryOverview();
    expect(legacyOverview.tokens.totalInput).toBe(311_573); // 155,396 + 156,177
    expect(legacyOverview.tokens.totalCached).toBe(156_177);
    expect(legacyOverview.tokens.cacheHitRatio).toBeCloseTo(156_177 / 311_573, 4);
    expect(legacyOverview.tokens.cacheHitRatio).toBeLessThan(0.55);

    // 2. New turn ingesting unnormalized usage event (cachedTokens > inputTokens) normalizes inputTokens to total
    const freshSess = orch.createSession({ botId: bot.id });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "usage-norm-1",
      sessionId: freshSess.id,
      cwd: "/tmp",
      userPrompt: "Normalize usage",
    });
    orch.ingestTurnEvent({
      sessionId: freshSess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "usage", inputTokens: 1_000, cachedTokens: 3_000, outputTokens: 200 },
    });
    const updatedSess = orch.getSession(freshSess.id)!;
    expect(updatedSess.totalInputTokens).toBe(4_000);
    expect(updatedSess.totalCachedTokens).toBe(3_000);
    expect(updatedSess.lastTurnInputTokens).toBe(4_000);

    coreDb.close();
  });
});
