import { ObservatoryOverviewSchema } from "@nous/protocol";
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

  it("v0.7.2b: aggregates dailyUsage, byBot, recentRuns, toolLatencyByCategory (P50/P95/errorRate + approval_wait), and range modes", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    orch.upsertNode({
      id: "node-obs-v072b",
      name: "Telemetry Primary",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-v072b",
      capabilities: { acpProviders: ["codex-acp", "claude-acp"], herdrCore: true, agentBrowser: true, osSandbox: "bwrap", cow: "none" },
      allowedRoots: [],
      status: "online",
      agentVersion: "0.7.2",
    });

    const botCoord = orch.createBot({
      id: "bot-obs-coord",
      name: "coord-bot",
      defaultNodeId: "node-obs-v072b",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });
    const botWorker = orch.createBot({
      id: "bot-obs-worker",
      name: "worker-bot",
      defaultNodeId: "node-obs-v072b",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });

    // Anchor deterministic UTC timestamps: today = 2026-12-24T12:00:00Z, 3d ago = 2026-12-21T12:00:00Z, 12d ago = 2026-12-12T12:00:00Z
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    const threeDaysAgo = Date.UTC(2026, 11, 21, 12, 0, 0);
    const twelveDaysAgo = Date.UTC(2026, 11, 12, 12, 0, 0);

    // Run 1 (today): multi-bot delegation + rollover + shell/file_read/delegate/browser/approval_wait samples
    const root1 = orch.createSession({
      botId: botCoord.id,
      title: "Multi-bot feature rollout",
      contextWindowTokens: 100_000,
    });
    const r1t1 = orch.submitTurn({ callerId: "cli", requestId: "obs2-r1-t1", sessionId: root1.id, userPrompt: "Coordinate" });

    // 10 shell calls (100ms..1000ms, 1 error -> P50 = 500, P95 = 1000, avg = 550, errorRate = 0.1)
    for (let i = 1; i <= 10; i++) {
      orch.ingestTurnEvent({
        sessionId: root1.id,
        runId: r1t1.runId,
        generation: r1t1.generation,
        event: { type: "tool_start", callId: `sh_${i}`, name: `bash -lc 'echo step ${i}'`, input: {} },
      });
      orch.ingestTurnEvent({
        sessionId: root1.id,
        runId: r1t1.runId,
        generation: r1t1.generation,
        event: { type: "tool_end", callId: `sh_${i}`, output: "ok", isError: i === 10, durationMs: i * 100 },
      });
    }
    // Delegate + browser + file_read + file_edit + mcp calls (including session-scoped nous-hub_<hash> prefixes)
    const extraTools = [
      { id: "del_1", name: "mcp__nous-hub_deadbeef__nous_bot_delegate", dur: 250, err: false },
      { id: "br_1", name: "mcp__nous-hub__nous_browser_action", dur: 600, err: false },
      { id: "fr_1", name: "read_file", dur: 30, err: false },
      { id: "fe_1", name: "replace_file_content", dur: 70, err: false },
      { id: "mcp_1", name: "mcp__nous-hub_deadbeef__nous_workstream_update", dur: 180, err: false },
    ];
    for (const et of extraTools) {
      orch.ingestTurnEvent({
        sessionId: root1.id,
        runId: r1t1.runId,
        generation: r1t1.generation,
        event: { type: "tool_start", callId: et.id, name: et.name, input: {} },
      });
      orch.ingestTurnEvent({
        sessionId: root1.id,
        runId: r1t1.runId,
        generation: r1t1.generation,
        event: { type: "tool_end", callId: et.id, output: "ok", isError: et.err, durationMs: et.dur },
      });
    }

    // L2 approval wait sample (explicit timestamps: 20,000 ms wait, allowed)
    orch.recordApprovalRequest({
      approvalId: "obs_appr_1",
      sessionId: root1.id,
      runId: r1t1.runId,
      generation: r1t1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Run deploy",
      createdAt: now - 40_000,
    });
    orch.resolveApproval({
      approvalId: "obs_appr_1",
      sessionId: root1.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    // Pin approval_res timestamp cleanly to now - 20_000 (exact 20,000 ms wait)
    coreDb.db
      .prepare(
        `UPDATE session_events
         SET created_at = ?, payload_json = json_set(payload_json, '$.resolvedAt', ?)
         WHERE session_id = ? AND kind = 'approval_res'`,
      )
      .run(now - 20_000, now - 20_000, root1.id);

    orch.ingestTurnEvent({
      sessionId: root1.id,
      runId: r1t1.runId,
      generation: r1t1.generation,
      event: { type: "usage", inputTokens: 100_000, cachedTokens: 80_000, outputTokens: 2_000, peakContextTokens: 85_000 },
    });
    orch.ingestTurnEvent({
      sessionId: root1.id,
      runId: r1t1.runId,
      generation: r1t1.generation,
      event: { type: "done", finalText: "Phase 1 done" },
    });

    // Trigger rollover on root1 -> root1_g2
    const r1t2 = orch.submitTurn({ callerId: "cli", requestId: "obs2-r1-t2", sessionId: root1.id, userPrompt: "Continue" });
    orch.ingestTurnEvent({
      sessionId: r1t2.sessionId,
      runId: r1t2.runId,
      generation: r1t2.generation,
      event: { type: "done", finalText: "Phase 2 done" },
    });

    // Delegated child session under root1
    const child1 = orch.createSession({ botId: botWorker.id, parentSessionId: root1.id, title: "Worker subtask" });
    const c1t1 = orch.submitTurn({ callerId: "hub", requestId: "obs2-c1-t1", sessionId: child1.id, userPrompt: "Work" });
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: c1t1.runId,
      generation: c1t1.generation,
      event: { type: "usage", inputTokens: 50_000, cachedTokens: 30_000, outputTokens: 1_000, peakContextTokens: 21_000 },
    });
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: c1t1.runId,
      generation: c1t1.generation,
      event: { type: "done", finalText: "Worker done" },
    });

    // Pin Run 1 timestamps to `now - 10_000` (inside "today")
    for (const sid of [root1.id, r1t2.sessionId, child1.id]) {
      coreDb.db.prepare("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?").run(now - 60_000, now - 5_000, sid);
      coreDb.db
        .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind NOT IN ('approval_req', 'approval_res')")
        .run(now - 10_000, sid);
      coreDb.db.prepare("UPDATE jobs SET created_at = ?, finished_at = ? WHERE session_id = ?").run(now - 60_000, now - 5_000, sid);
    }

    // Run 2 (3 days ago): failed standalone run by botWorker (abnormal!)
    const run2 = orch.createSession({ botId: botWorker.id, title: "Failed background run" });
    const r2t1 = orch.submitTurn({ callerId: "cli", requestId: "obs2-r2-t1", sessionId: run2.id, userPrompt: "Run job" });
    orch.ingestTurnEvent({
      sessionId: run2.id,
      runId: r2t1.runId,
      generation: r2t1.generation,
      event: { type: "usage", inputTokens: 40_000, cachedTokens: 10_000, outputTokens: 500 },
    });
    orch.ingestTurnEvent({
      sessionId: run2.id,
      runId: r2t1.runId,
      generation: r2t1.generation,
      event: { type: "error", code: "PROVIDER_ERR", message: "Upstream error", retryable: false },
    });
    coreDb.db.prepare("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?").run(threeDaysAgo, threeDaysAgo, run2.id);
    coreDb.db.prepare("UPDATE session_events SET created_at = ? WHERE session_id = ?").run(threeDaysAgo, run2.id);
    coreDb.db.prepare("UPDATE jobs SET created_at = ?, finished_at = ? WHERE session_id = ?").run(threeDaysAgo, threeDaysAgo, run2.id);

    // Run 3 (12 days ago): older run (excluded from today & 7d, included in 30d & all)
    const run3 = orch.createSession({ botId: botCoord.id, title: "Historical run" });
    const r3t1 = orch.submitTurn({ callerId: "cli", requestId: "obs2-r3-t1", sessionId: run3.id, userPrompt: "Old task" });
    orch.ingestTurnEvent({
      sessionId: run3.id,
      runId: r3t1.runId,
      generation: r3t1.generation,
      event: { type: "usage", inputTokens: 200_000, cachedTokens: 160_000, outputTokens: 3_000 },
    });
    orch.ingestTurnEvent({
      sessionId: run3.id,
      runId: r3t1.runId,
      generation: r3t1.generation,
      event: { type: "done", finalText: "Old done" },
    });
    coreDb.db.prepare("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?").run(twelveDaysAgo, twelveDaysAgo, run3.id);
    coreDb.db.prepare("UPDATE session_events SET created_at = ? WHERE session_id = ?").run(twelveDaysAgo, run3.id);
    coreDb.db.prepare("UPDATE jobs SET created_at = ?, finished_at = ? WHERE session_id = ?").run(twelveDaysAgo, twelveDaysAgo, run3.id);

    // 1. range = "today": only Run 1 (2026-12-24)
    const obsToday = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "today", now }));
    expect(obsToday.filters?.range).toBe("today");
    expect(obsToday.tokens.totalInput).toBe(150_000);
    expect(obsToday.tokens.totalCached).toBe(110_000);
    expect(obsToday.tokens.uncachedInput).toBe(40_000);
    expect(obsToday.dailyUsage).toHaveLength(1);
    expect(obsToday.dailyUsage[0]).toMatchObject({
      date: "2026-12-24",
      grossInput: 150_000,
      cachedInput: 110_000,
      uncachedInput: 40_000,
      output: 3_000,
      steps: 15,
    });
    expect(obsToday.byBot).toHaveLength(2);
    expect(obsToday.recentRuns).toHaveLength(1);
    expect(obsToday.recentRuns[0]).toMatchObject({
      rootSessionId: root1.id,
      sessionCount: 3,
      delegationCount: 1,
      rolloverCount: 1,
      hasDelegation: true,
      hasRollover: true,
      isAbnormal: false,
    });

    // Verify exact P50 / P95 / avg / errorRate across generic categories including approval_wait
    const latByCat = new Map(obsToday.toolLatencyByCategory.map((c) => [c.category, c]));
    expect(latByCat.get("shell")).toEqual({
      category: "shell",
      calls: 10,
      p50Ms: 500,
      p95Ms: 1000,
      avgMs: 550,
      errorRate: 0.1,
    });
    expect(latByCat.get("delegate")).toMatchObject({ calls: 1, p50Ms: 250, p95Ms: 250, errorRate: 0 });
    expect(latByCat.get("browser")).toMatchObject({ calls: 1, p50Ms: 600, p95Ms: 600, errorRate: 0 });
    expect(latByCat.get("file_read")).toMatchObject({ calls: 1, p50Ms: 30 });
    expect(latByCat.get("file_edit")).toMatchObject({ calls: 1, p50Ms: 70 });
    expect(latByCat.get("mcp")).toMatchObject({ calls: 1, p50Ms: 180 });
    expect(latByCat.get("approval_wait")).toMatchObject({ calls: 1, p50Ms: 20_000, p95Ms: 20_000, errorRate: 0 });

    // 2. range = "7d": Run 1 + Run 2 (includes abnormal failed run, excludes 12d old Run 3)
    const obs7d = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "7d", now }));
    expect(obs7d.dailyUsage.map((d) => d.date)).toEqual(["2026-12-21", "2026-12-24"]);
    expect(obs7d.recentRuns).toHaveLength(2);
    const failedRun = obs7d.recentRuns.find((r) => r.rootSessionId === run2.id)!;
    expect(failedRun.isAbnormal).toBe(true);
    expect(failedRun.status).toBe("failed");

    // 3. range = "30d" & "all": includes all 3 runs across 3 dates
    const obs30d = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "30d", now }));
    expect(obs30d.dailyUsage.map((d) => d.date)).toEqual(["2026-12-12", "2026-12-21", "2026-12-24"]);
    expect(obs30d.recentRuns).toHaveLength(3);

    const obsAll = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "all", now }));
    expect(obsAll.tokens.totalInput).toBe(390_000);
    expect(obsAll.byBot.find((b) => b.botId === botCoord.id)?.grossInput).toBe(300_000);
    expect(obsAll.byBot.find((b) => b.botId === botWorker.id)?.grossInput).toBe(90_000);

    coreDb.close();
  });

  it("v0.7.2 [BE-R2-P1-3]: uses idx_events_kind_created and fetches latest approval pairs DESC so >5,000 historical approvals never drop newest L2 waits", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    // 1. Verify idx_events_kind_created exists and is selected by SQLite query planner
    const planRows = coreDb.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT session_id, payload_json FROM session_events WHERE kind = 'usage' AND created_at >= 1000",
      )
      .all() as Array<{ detail?: string }>;
    expect(planRows.some((r) => String(r.detail ?? "").includes("idx_events_kind_created"))).toBe(true);

    orch.upsertNode({
      id: "node-obs-desc",
      name: "Obs Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-desc",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: ["/tmp"],
      status: "online",
    });
    const bot = orch.createBot({
      id: "bot-obs-desc",
      name: "obs-desc-bot",
      defaultNodeId: "node-obs-desc",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });
    const sess = orch.createSession({ botId: bot.id, title: "Heavy Approval History" });

    const now = Date.UTC(2026, 11, 24, 14, 0, 0);
    const twoDaysAgo = now - 2 * 86_400_000;

    // Insert 2,600 historical approval pairs (= 5,200 rows > LIMIT 5000) with 1,000ms wait each,
    // followed by 200 latest approval pairs today with 25,000ms wait each.
    coreDb.transaction(() => {
      const insEvt = coreDb.db.prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
         VALUES (?, ?, 1, 1, ?, ?, 0, ?)`,
      );
      for (let i = 0; i < 2600; i++) {
        const aid = `old_apr_${i}`;
        const tReq = twoDaysAgo + i * 10;
        const tRes = tReq + 1_000;
        insEvt.run(`ev_req_${aid}`, sess.id, "approval_req", JSON.stringify({ approvalId: aid, createdAt: tReq }), tReq);
        insEvt.run(
          `ev_res_${aid}`,
          sess.id,
          "approval_res",
          JSON.stringify({ approvalId: aid, resolvedAt: tRes, decision: "allow_once" }),
          tRes,
        );
      }
      for (let i = 0; i < 200; i++) {
        const aid = `new_apr_${i}`;
        const tReq = now - 600_000 + i * 100;
        const tRes = tReq + 25_000;
        insEvt.run(`ev_req_${aid}`, sess.id, "approval_req", JSON.stringify({ approvalId: aid, createdAt: tReq }), tReq);
        insEvt.run(
          `ev_res_${aid}`,
          sess.id,
          "approval_res",
          JSON.stringify({ approvalId: aid, resolvedAt: tRes, decision: "allow_once" }),
          tRes,
        );
      }
    });

    // Range "all": DESC LIMIT 5000 captures latest 2,500 pairs (including all 200 newest 25,000ms approvals -> p95 === 25,000!)
    const obsAll = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "all", now }));
    const apprAll = obsAll.toolLatencyByCategory.find((c) => c.category === "approval_wait");
    expect(apprAll).toBeDefined();
    expect(apprAll?.calls).toBe(2500);
    expect(apprAll?.p50Ms).toBe(1_000);
    expect(apprAll?.p95Ms).toBe(25_000);

    // Range "today": sinceMs filters directly to the 200 latest pairs (exact 25,000ms)
    const obsToday = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "today", now }));
    const apprToday = obsToday.toolLatencyByCategory.find((c) => c.category === "approval_wait");
    expect(apprToday).toBeDefined();
    expect(apprToday?.calls).toBe(200);
    expect(apprToday?.p50Ms).toBe(25_000);
    expect(apprToday?.p95Ms).toBe(25_000);

    coreDb.close();
  });

  it("enforces partial-coverage cost honesty across Observatory, Traces, and Workstreams", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      orch.upsertNode({
        id: "node-cost-cov",
        name: "Coverage Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-cov",
        capabilities: { acpProviders: ["claude-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
        allowedRoots: ["/tmp"],
        status: "online",
      });

      const knownBot = orch.createBot({
        id: "bot-known",
        name: "KnownBot",
        defaultNodeId: "node-cost-cov",
        defaultProvider: "claude-acp",
        defaultModel: "claude-sonnet-4-6[1m]",
        homeDir: "/tmp",
      });
      const unknownBot = orch.createBot({
        id: "bot-unknown",
        name: "UnknownBot",
        defaultNodeId: "node-cost-cov",
        defaultProvider: "claude-acp",
        defaultModel: "custom-proxy-llm-v9",
        homeDir: "/tmp",
      });

      const ws = orch.createWorkstream({ title: "Mixed Pricing Workstream" });
      const now = Date.UTC(2026, 11, 30, 12, 0, 0);

      // Known session: 100k uncached input ($0.30) + 0 cached + 10k output ($0.15) = $0.45 (110k total tokens)
      const rootSess = orch.createSession({ botId: knownBot.id, workstreamId: ws.id, title: "Known root" });
      const t1 = orch.submitTurn({ callerId: "test", requestId: "cov-1", sessionId: rootSess.id, userPrompt: "Hello" });
      orch.ingestTurnEvent({
        sessionId: rootSess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "usage", inputTokens: 100_000, cachedTokens: 0, outputTokens: 10_000 },
      });
      orch.ingestTurnEvent({
        sessionId: rootSess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "done", finalText: "ok" },
      });

      // Unknown delegated child session: 1,000k gross (400k uncached + 600k cached) + 90k output = 1,090k tokens
      const childSess = orch.createSession({
        botId: unknownBot.id,
        parentSessionId: rootSess.id,
        workstreamId: ws.id,
        title: "Unknown child",
      });
      const t2 = orch.submitTurn({ callerId: "test", requestId: "cov-2", sessionId: childSess.id, userPrompt: "Subtask" });
      orch.ingestTurnEvent({
        sessionId: childSess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "usage", inputTokens: 1_000_000, cachedTokens: 600_000, outputTokens: 90_000 },
      });
      orch.ingestTurnEvent({
        sessionId: childSess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "done", finalText: "done" },
      });

      for (const sid of [rootSess.id, childSess.id]) {
        coreDb.db.prepare("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?").run(now, now, sid);
        coreDb.db.prepare("UPDATE session_events SET created_at = ? WHERE session_id = ?").run(now, sid);
      }

      const obs = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "7d", now }));
      // Total tokens = 110k priced + 1,090k unpriced = 1,200k -> ratio = 110/1200 = 0.0917
      expect(obs.tokens.estimatedCostUsd).toBeNull();
      expect(obs.tokens.knownCostUsd).toBe(0.45);
      expect(obs.tokens.costCoverageRatio).toBeCloseTo(110 / 1200, 4);
      expect(obs.tokens.unpricedTokens).toEqual({
        uncachedInput: 400_000,
        cachedInput: 600_000,
        output: 90_000,
      });
      expect(obs.tokens.unpricedModels).toEqual(["custom-proxy-llm-v9"]);

      // Daily usage carries identical partial-coverage metadata
      expect(obs.dailyUsage).toHaveLength(1);
      expect(obs.dailyUsage[0]?.estimatedCostUsd).toBeNull();
      expect(obs.dailyUsage[0]?.knownCostUsd).toBe(0.45);
      expect(obs.dailyUsage[0]?.costCoverageRatio).toBeCloseTo(110 / 1200, 4);
      expect(obs.dailyUsage[0]?.unpricedTokens).toEqual({
        uncachedInput: 400_000,
        cachedInput: 600_000,
        output: 90_000,
      });

      // Per-bot: KnownBot is 100% priced (exact), UnknownBot is 0% priced (null)
      const knownAgg = obs.byBot.find((b) => b.botId === knownBot.id)!;
      const unknownAgg = obs.byBot.find((b) => b.botId === unknownBot.id)!;
      expect(knownAgg.estimatedCostUsd).toBe(0.45);
      expect(knownAgg.knownCostUsd).toBe(0.45);
      expect(knownAgg.costCoverageRatio).toBe(1);
      expect(unknownAgg.estimatedCostUsd).toBeNull();
      expect(unknownAgg.knownCostUsd).toBeNull();
      expect(unknownAgg.costCoverageRatio).toBe(0);
      expect(unknownAgg.unpricedTokens).toEqual({
        uncachedInput: 400_000,
        cachedInput: 600_000,
        output: 90_000,
      });

      // Trace summary and Workstream summary enforce the same partial-coverage guard
      const trace = orch.getTaskTrace(rootSess.id);
      expect(trace.summary.estimatedCostUsd).toBeNull();
      expect(trace.summary.knownCostUsd).toBe(0.45);
      expect(trace.summary.costCoverageRatio).toBeCloseTo(110 / 1200, 4);
      expect(trace.bots.find((b) => b.botId === knownBot.id)?.estimatedCostUsd).toBe(0.45);
      expect(trace.bots.find((b) => b.botId === unknownBot.id)?.estimatedCostUsd).toBeNull();

      const wsList = orch.listWorkstreams();
      expect(wsList[0]?.estimatedCostUsd).toBeNull();
      expect(wsList[0]?.knownCostUsd).toBe(0.45);
      expect(wsList[0]?.costCoverageRatio).toBeCloseTo(110 / 1200, 4);
    } finally {
      coreDb.close();
    }
  });

  it("reconciles interrupted-turn flushed residuals consistently across all, 7d, byBot, and dailyUsage without leaking older turns", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      orch.upsertNode({
        id: "node-recon",
        name: "Recon Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-recon",
        capabilities: { acpProviders: ["claude-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
        allowedRoots: ["/tmp"],
        status: "online",
      });
      const bot = orch.createBot({
        id: "bot-recon",
        name: "ReconBot",
        defaultNodeId: "node-recon",
        defaultProvider: "claude-acp",
        defaultModel: "claude-sonnet-4-5",
        homeDir: "/tmp",
      });

      const now = Date.UTC(2026, 11, 30, 12, 0, 0);
      const twoDaysAgo = Date.UTC(2026, 11, 28, 12, 0, 0);
      const tenDaysAgo = Date.UTC(2026, 11, 20, 12, 0, 0);

      // Session 1: Completed Turn 1 (2d ago: 100k gross / 60k cached / 10k out) +
      // Interrupted Turn 2 flushed to sessions.total_* today (+50k gross / +30k cached / +5k out, NO usage event)
      const s1 = orch.createSession({ botId: bot.id, title: "Interrupted session" });
      coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
           VALUES (?, ?, 1, 1, 'usage', ?, 0, ?)`,
        )
        .run(
          "ev_s1_t1",
          s1.id,
          JSON.stringify({ inputTokens: 100_000, cachedTokens: 60_000, outputTokens: 10_000 }),
          twoDaysAgo,
        );
      coreDb.db
        .prepare(
          `UPDATE sessions
           SET total_input_tokens = 150000, total_cached_tokens = 90000, total_output_tokens = 15000,
               created_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(twoDaysAgo, now, s1.id);

      // Session 2: Turn 1 (10d ago: 200k gross / 100k cached / 20k out) + Turn 2 (today: 40k gross / 20k cached / 4k out)
      // Total matches events exactly -> 0 residual; 7d must NOT leak Turn 1 from 10d ago!
      const s2 = orch.createSession({ botId: bot.id, title: "Long-lived session" });
      coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
           VALUES (?, ?, 1, 1, 'usage', ?, 0, ?)`,
        )
        .run(
          "ev_s2_t1",
          s2.id,
          JSON.stringify({ inputTokens: 200_000, cachedTokens: 100_000, outputTokens: 20_000 }),
          tenDaysAgo,
        );
      coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
           VALUES (?, ?, 2, 1, 'usage', ?, 0, ?)`,
        )
        .run(
          "ev_s2_t2",
          s2.id,
          JSON.stringify({ inputTokens: 40_000, cachedTokens: 20_000, outputTokens: 4_000 }),
          now,
        );
      coreDb.db
        .prepare(
          `UPDATE sessions
           SET total_input_tokens = 240000, total_cached_tokens = 120000, total_output_tokens = 24000,
               created_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(tenDaysAgo, now, s2.id);

      const obsAll = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "all", now }));
      const sumDailyAllUncached = obsAll.dailyUsage.reduce((a, d) => a + d.uncachedInput, 0);
      const sumDailyAllCached = obsAll.dailyUsage.reduce((a, d) => a + d.cachedInput, 0);
      const sumDailyAllOut = obsAll.dailyUsage.reduce((a, d) => a + d.output, 0);
      expect(obsAll.tokens.totalInput).toBe(390_000);
      expect(obsAll.tokens.totalCached).toBe(210_000);
      expect(obsAll.tokens.uncachedInput).toBe(180_000);
      expect(obsAll.tokens.totalOutput).toBe(39_000);
      expect(sumDailyAllUncached).toBe(obsAll.tokens.uncachedInput);
      expect(sumDailyAllCached).toBe(obsAll.tokens.totalCached);
      expect(sumDailyAllOut).toBe(obsAll.tokens.totalOutput);

      // 7d includes s1 Turn 1 (2d ago) + s1 residual (today) + s2 Turn 2 (today) = 190k gross / 110k cached / 19k out
      // and strictly excludes s2 Turn 1 (10d ago)!
      const obs7d = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "7d", now }));
      expect(obs7d.tokens.totalInput).toBe(190_000);
      expect(obs7d.tokens.totalCached).toBe(110_000);
      expect(obs7d.tokens.uncachedInput).toBe(80_000);
      expect(obs7d.tokens.totalOutput).toBe(19_000);
      expect(obs7d.dailyUsage.reduce((a, d) => a + d.uncachedInput, 0)).toBe(obs7d.tokens.uncachedInput);
      expect(obs7d.dailyUsage.reduce((a, d) => a + d.cachedInput, 0)).toBe(obs7d.tokens.totalCached);
      expect(obs7d.dailyUsage.reduce((a, d) => a + d.output, 0)).toBe(obs7d.tokens.totalOutput);
      expect(obs7d.dailyUsage.find((d) => d.date === "2026-12-30")).toMatchObject({
        grossInput: 90_000, // 50k residual + 40k s2 Turn 2
        cachedInput: 50_000,
        uncachedInput: 40_000,
        output: 9_000,
      });
    } finally {
      coreDb.close();
    }
  });

  it("computes exact dailyUsage.steps via SQL GROUP BY even when recent days exceed 10,000 tool_call rows", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      orch.upsertNode({
        id: "node-steps",
        name: "Steps Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-steps",
        capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
        allowedRoots: ["/tmp"],
        status: "online",
      });
      const bot = orch.createBot({
        id: "bot-steps",
        name: "StepsBot",
        defaultNodeId: "node-steps",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/tmp",
      });
      const sess = orch.createSession({ botId: bot.id, title: "Heavy tool calls" });

      const now = Date.UTC(2026, 11, 30, 14, 0, 0);
      const threeDaysAgo = Date.UTC(2026, 11, 27, 14, 0, 0);

      coreDb.transaction(() => {
        const ins = coreDb.db.prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
           VALUES (?, ?, 1, 1, 'tool_call', ?, 0, ?)`,
        );
        // 25 earlier-day tool_call events
        for (let i = 0; i < 25; i++) {
          ins.run(`ev_old_tc_${i}`, sess.id, JSON.stringify({ callId: `old_${i}`, name: "read_file" }), threeDaysAgo + i);
        }
        // 10,050 today tool_call events (> 10,000 LIMIT!)
        for (let i = 0; i < 10_050; i++) {
          ins.run(`ev_new_tc_${i}`, sess.id, JSON.stringify({ callId: `new_${i}`, name: "read_file" }), now - 20_000 + i);
        }
      });

      const obs7d = ObservatoryOverviewSchema.parse(orch.getObservatoryOverview({ range: "7d", now }));
      const dayOld = obs7d.dailyUsage.find((d) => d.date === "2026-12-27");
      const dayToday = obs7d.dailyUsage.find((d) => d.date === "2026-12-30");
      expect(dayOld?.steps).toBe(25);
      expect(dayOld?.sessions).toBe(1);
      expect(dayToday?.steps).toBe(10_050);
      expect(dayToday?.sessions).toBe(1);
    } finally {
      coreDb.close();
    }
  });
});
