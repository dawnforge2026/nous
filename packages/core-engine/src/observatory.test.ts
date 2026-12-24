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

  it("PR #17: normalizes raw multi-line shell scripts and MCP/file tools into canonical single-line Observatory toolStats", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    orch.upsertNode({
      id: "node-obs-1",
      name: "Obs Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-obs",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
      status: "online",
    });
    const bot = orch.createBot({
      name: "obs-bot",
      defaultNodeId: "node-obs-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });
    const sess = orch.createSession({ botId: bot.id });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "obs-norm-1",
      sessionId: sess.id,
      cwd: "/tmp",
      userPrompt: "Test tool normalization",
    });

    const samples = [
      { id: "c1", name: "bash -lc 'set -e\ncd /repo\npnpm test\ngit status'", dur: 300 },
      { id: "c2", name: "git status && pnpm build", dur: 100 },
      { id: "c3", name: "read_file", dur: 50 },
      { id: "c4", name: "replace_file_content", dur: 80 },
      { id: "c5", name: "mcp__nous-hub__nous_bot_delegate", dur: 400 },
    ];
    for (const s of samples) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: { type: "tool_start", callId: s.id, name: s.name, input: {} },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: { type: "tool_end", callId: s.id, output: "ok", isError: false, durationMs: s.dur },
      });
    }

    const overview = orch.getObservatoryOverview();
    const byName = new Map(overview.toolStats.map((t) => [t.toolName, t]));
    expect(byName.get("Shell")).toMatchObject({ calls: 2, avgDurationMs: 200, maxDurationMs: 300 });
    expect(byName.get("Read File")).toMatchObject({ calls: 1, avgDurationMs: 50 });
    expect(byName.get("Edit File")).toMatchObject({ calls: 1, avgDurationMs: 80 });
    expect(byName.get("MCP: nous_bot_delegate")).toMatchObject({ calls: 1, avgDurationMs: 400 });
    for (const stat of overview.toolStats) {
      expect(stat.toolName).not.toMatch(/[\r\n]/);
      expect(stat.toolName.length).toBeLessThanOrEqual(48);
    }

    coreDb.close();
  });

  it("v0.7.2 [PR-C-6]: filters Observatory by rangeHours and botId, collapses raw file paths into canonical buckets, and exposes node telemetry", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    orch.upsertNode({
      id: "node-obs-v072",
      name: "Telemetry Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-v072",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: true, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
      status: "online",
      agentVersion: "0.7.2",
    });
    orch.recordNodeHeartbeat("node-obs-v072", { cpuLoadPct: 33.2, memoryUsedMb: 2048, agentVersion: "0.7.2" });

    const botA = orch.createBot({
      name: "bot-alpha",
      defaultNodeId: "node-obs-v072",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });
    const botB = orch.createBot({
      name: "bot-beta",
      defaultNodeId: "node-obs-v072",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });

    const sessA = orch.createSession({ botId: botA.id });
    const sessB = orch.createSession({ botId: botB.id });

    const tA = orch.submitTurn({ callerId: "test", requestId: "obs-f-a", sessionId: sessA.id, userPrompt: "Alpha" });
    const tB = orch.submitTurn({ callerId: "test", requestId: "obs-f-b", sessionId: sessB.id, userPrompt: "Beta" });

    // Bot A runs noisy file/path/terminal tools + usage
    const noisyTools = [
      { id: "n1", name: "File /workspace/repo/src/index.ts", dur: 40 },
      { id: "n2", name: "src/components/App.tsx", dur: 60 },
      { id: "n3", name: "Terminal: pnpm test", dur: 250 },
      { id: "n4", name: "View /workspace/repo/README.md", dur: 20 },
      { id: "n5", name: "Glob **/*.ts", dur: 35 },
    ];
    for (const s of noisyTools) {
      orch.ingestTurnEvent({
        sessionId: sessA.id,
        runId: tA.runId,
        generation: tA.generation,
        event: { type: "tool_start", callId: s.id, name: s.name, input: {} },
      });
      orch.ingestTurnEvent({
        sessionId: sessA.id,
        runId: tA.runId,
        generation: tA.generation,
        event: { type: "tool_end", callId: s.id, output: "ok", isError: false, durationMs: s.dur },
      });
    }
    orch.ingestTurnEvent({
      sessionId: sessA.id,
      runId: tA.runId,
      generation: tA.generation,
      event: { type: "usage", inputTokens: 12_000, cachedTokens: 6_000, outputTokens: 500 },
    });
    orch.ingestTurnEvent({
      sessionId: sessA.id,
      runId: tA.runId,
      generation: tA.generation,
      event: { type: "done", finalText: "Alpha done" },
    });

    // Bot B runs a tool + usage backdated 10 days ago (outside 24h & 7d, inside 30d)
    orch.ingestTurnEvent({
      sessionId: sessB.id,
      runId: tB.runId,
      generation: tB.generation,
      event: { type: "usage", inputTokens: 50_000, cachedTokens: 40_000, outputTokens: 1_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sessB.id,
      runId: tB.runId,
      generation: tB.generation,
      event: { type: "done", finalText: "Beta done" },
    });

    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 3_600_000;
    coreDb.db.prepare("UPDATE sessions SET updated_at = ?, created_at = ? WHERE id = ?").run(tenDaysAgo, tenDaysAgo, sessB.id);
    coreDb.db.prepare("UPDATE session_events SET created_at = ? WHERE session_id = ?").run(tenDaysAgo, sessB.id);
    coreDb.db.prepare("UPDATE jobs SET created_at = ? WHERE session_id = ?").run(tenDaysAgo, sessB.id);

    // 24h range excludes Bot B (10 days old), includes Bot A
    const obs24h = orch.getObservatoryStats({ rangeHours: 24, now });
    expect(obs24h.filters?.rangeHours).toBe(24);
    expect(obs24h.tokens.totalInput).toBe(12_000);
    expect(obs24h.sessions.total).toBe(1);
    expect(obs24h.nodes[0]).toMatchObject({
      id: "node-obs-v072",
      cpuLoadPct: 33.2,
      memoryUsedMb: 2048,
      agentVersion: "0.7.2",
    });

    // Canonical buckets collapsed raw paths cleanly
    const byName = new Map(obs24h.toolStats.map((t) => [t.toolName, t]));
    expect(byName.get("File")).toMatchObject({ category: "File", calls: 2, avgDurationMs: 50 });
    expect(byName.get("Shell")).toMatchObject({ category: "Shell", calls: 1 });
    expect(byName.get("Read File")).toMatchObject({ category: "File", calls: 1 });
    expect(byName.get("Search")).toMatchObject({ category: "Search", calls: 1 });

    // 30d range includes both Bot A and Bot B
    const obs30d = orch.getObservatoryOverview({ rangeHours: 720, now });
    expect(obs30d.tokens.totalInput).toBe(62_000);
    expect(obs30d.sessions.total).toBe(2);

    // Bot filter isolates Bot B specifically
    const obsBotB = orch.getObservatoryOverview({ rangeHours: 720, botId: botB.id, now });
    expect(obsBotB.filters?.botId).toBe(botB.id);
    expect(obsBotB.tokens.totalInput).toBe(50_000);
    expect(obsBotB.sessions.total).toBe(1);

    coreDb.close();
  });
});
