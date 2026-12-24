import { describe, expect, it } from "vitest";
import {
  fetchObservatory,
  fetchSessionRolloverChain,
  fetchTaskTrace,
  fetchWorkstreamTrace,
  type LiveStepUsage,
  type TaskTraceResponse,
  type TokenQuadrant,
} from "../lib/api.js";
import {
  computeContextWaterLevel,
  foldRolloverChains,
  formatRolloverBadge,
  formatTokenCompact,
  getTokenMetricValue,
  mergeLiveStepUsageIntoTrace,
  TOKEN_METRIC_LABELS,
} from "../lib/rollover-chains.js";
import { computeCollaborationGraphLayout } from "./TaskCollaborationGraph.js";
import { BOT_VIZ_PALETTE, computeTokenSankeyLayout } from "./TokenFinOpsSankey.js";

function makeQuadrant(inputTokens: number, cachedTokens: number, outputTokens: number): TokenQuadrant {
  const grossInput = cachedTokens > inputTokens ? inputTokens + cachedTokens : inputTokens;
  const uncachedInput = Math.max(0, grossInput - cachedTokens);
  const weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedTokens * 0.1 + outputTokens * 4.0);
  return {
    grossInput,
    cachedInput: cachedTokens,
    uncachedInput,
    output: outputTokens,
    weightedCostUnits,
  };
}

function makeSampleTrace(): TaskTraceResponse {
  const coordQ = makeQuadrant(3_454_546, 3_061_913, 71_874);
  const workerAQ = makeQuadrant(2_746_847, 2_393_800, 41_224);
  const workerBQ = makeQuadrant(5_800_000, 5_401_000, 49_000);
  const totalQ: TokenQuadrant = {
    grossInput: coordQ.grossInput + workerAQ.grossInput + workerBQ.grossInput,
    cachedInput: coordQ.cachedInput + workerAQ.cachedInput + workerBQ.cachedInput,
    uncachedInput: coordQ.uncachedInput + workerAQ.uncachedInput + workerBQ.uncachedInput,
    output: coordQ.output + workerAQ.output + workerBQ.output,
    weightedCostUnits:
      coordQ.weightedCostUnits + workerAQ.weightedCostUnits + workerBQ.weightedCostUnits,
  };

  return {
    rootSessionId: "sess_root_1",
    generatedAt: 1_760_000_100_000,
    summary: {
      botCount: 3,
      sessionCount: 5,
      delegationCount: 4,
      rolloverCount: 2,
      stepCount: 120,
      llmMs: 180_000,
      toolMs: 42_000,
      approvalWaitMs: 35_000,
      tokens: totalQ,
    },
    bots: [
      {
        botId: "bot_coord",
        name: "Coordinator",
        nodeId: "node-host-a",
        nodeName: "Host Alpha",
        status: "idle",
        sessionCount: 3,
        rolloverCount: 2,
        stepCount: 50,
        llmMs: 70_000,
        toolMs: 12_000,
        approvalWaitMs: 0,
        peakContextTokens: 112_000,
        contextWindowTokens: 200_000,
        tokens: coordQ,
        sessions: [
          {
            sessionId: "sess_root_1",
            botId: "bot_coord",
            nodeId: "node-host-a",
            parentSessionId: null,
            rootSessionId: "sess_root_1",
            logicalLaneId: "sess_root_1",
            edgeKind: "root",
            generationIndex: 1,
            title: "Coordinate multi-node verification",
            status: "closed",
            provider: "claude-acp",
            model: "claude-sonnet-4",
            turnCount: 3,
            stepCount: 20,
            peakContextTokens: 168_000,
            contextWindowTokens: 200_000,
            rolledOverTo: "sess_root_2",
            tokens: makeQuadrant(1_454_546, 1_261_913, 31_874),
            llmMs: 30_000,
            toolMs: 5_000,
            approvalWaitMs: 0,
            createdAt: 1_760_000_000_000,
            updatedAt: 1_760_000_030_000,
            closedAt: 1_760_000_030_000,
          },
          {
            sessionId: "sess_root_2",
            botId: "bot_coord",
            nodeId: "node-host-a",
            parentSessionId: "sess_root_1",
            rootSessionId: "sess_root_1",
            logicalLaneId: "sess_root_1",
            edgeKind: "rollover",
            generationIndex: 2,
            title: "Coordinate multi-node verification",
            status: "idle",
            provider: "claude-acp",
            model: "claude-sonnet-4",
            turnCount: 4,
            stepCount: 30,
            peakContextTokens: 112_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: makeQuadrant(2_000_000, 1_800_000, 40_000),
            llmMs: 40_000,
            toolMs: 7_000,
            approvalWaitMs: 0,
            createdAt: 1_760_000_031_000,
            updatedAt: 1_760_000_090_000,
          },
        ],
      },
      {
        botId: "bot_worker_a",
        name: "BackendWorker",
        nodeId: "node-host-b",
        nodeName: "Host Beta",
        status: "running",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 30,
        llmMs: 50_000,
        toolMs: 14_000,
        approvalWaitMs: 35_000,
        peakContextTokens: 86_000,
        contextWindowTokens: 200_000,
        tokens: workerAQ,
        sessions: [
          {
            sessionId: "sess_child_a",
            botId: "bot_worker_a",
            nodeId: "node-host-b",
            parentSessionId: "sess_root_1",
            rootSessionId: "sess_root_1",
            logicalLaneId: "sess_child_a",
            edgeKind: "delegation",
            generationIndex: 1,
            title: "Inspect API latency",
            status: "running",
            provider: "codex-acp",
            model: "gpt-5-codex",
            turnCount: 2,
            stepCount: 30,
            peakContextTokens: 86_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: workerAQ,
            llmMs: 50_000,
            toolMs: 14_000,
            approvalWaitMs: 35_000,
            createdAt: 1_760_000_010_000,
            updatedAt: 1_760_000_080_000,
          },
        ],
      },
      {
        botId: "bot_worker_b",
        name: "ClientWorker",
        nodeId: "node-host-b",
        nodeName: "Host Beta",
        status: "idle",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 40,
        llmMs: 60_000,
        toolMs: 16_000,
        approvalWaitMs: 0,
        peakContextTokens: 140_000,
        contextWindowTokens: 1_000_000,
        tokens: workerBQ,
        sessions: [
          {
            sessionId: "sess_child_b",
            botId: "bot_worker_b",
            nodeId: "node-host-b",
            parentSessionId: "sess_root_2",
            rootSessionId: "sess_root_1",
            logicalLaneId: "sess_child_b",
            edgeKind: "delegation",
            generationIndex: 1,
            title: "Verify UI layout",
            status: "idle",
            provider: "agy-acp",
            model: "gemini-2.5-pro",
            turnCount: 2,
            stepCount: 40,
            peakContextTokens: 140_000,
            contextWindowTokens: 1_000_000,
            rolledOverTo: null,
            tokens: workerBQ,
            llmMs: 60_000,
            toolMs: 16_000,
            approvalWaitMs: 0,
            createdAt: 1_760_000_040_000,
            updatedAt: 1_760_000_095_000,
          },
        ],
      },
    ],
    edges: [
      {
        fromBotId: "bot_coord",
        toBotId: "bot_worker_a",
        kind: "delegation",
        roundCount: 2,
        reportCount: 2,
        rounds: [
          {
            roundIndex: 1,
            sessionId: "sess_child_a",
            fromSessionId: "sess_root_1",
            title: "Initial latency investigation",
            isContinuation: false,
            createdAt: 1_760_000_010_000,
            status: "idle",
          },
          {
            roundIndex: 2,
            sessionId: "sess_child_a",
            fromSessionId: "sess_root_1",
            title: "Follow-up trace verification",
            isContinuation: true,
            createdAt: 1_760_000_050_000,
            status: "running",
          },
        ],
      },
      {
        fromBotId: "bot_coord",
        toBotId: "bot_worker_b",
        kind: "delegation",
        roundCount: 2,
        reportCount: 1,
        rounds: [
          {
            roundIndex: 1,
            sessionId: "sess_child_b",
            fromSessionId: "sess_root_2",
            title: "Build visual components",
            isContinuation: false,
            createdAt: 1_760_000_040_000,
            status: "idle",
          },
          {
            roundIndex: 2,
            sessionId: "sess_child_b",
            fromSessionId: "sess_root_2",
            title: "Polish dark theme contrast",
            isContinuation: true,
            createdAt: 1_760_000_070_000,
            status: "idle",
          },
        ],
      },
    ],
    anomalies: [
      {
        code: "L2_APPROVAL_WAIT",
        sessionId: "sess_child_a",
        botId: "bot_worker_a",
        waitMs: 35_000,
      },
    ],
  };
}

describe("v0.7.2b trace-viz helpers & layout engines", () => {
  it("foldRolloverChains groups by logicalLaneId first and falls back to rolledOverTo chaining", () => {
    const mixed = [
      // Explicit logicalLaneId with missing middle segment (g2 omitted) and no rolledOverTo
      { id: "g3", logicalLaneId: "lane_alpha", rolledOverTo: null, createdAt: 300, updatedAt: 350 },
      // Legacy chain without logicalLaneId linked only via rolledOverTo
      { id: "leg_2", rolledOverTo: null, createdAt: 260, updatedAt: 290 },
      // Single-generation explicit lane
      { id: "solo_1", logicalLaneId: "lane_solo", rolledOverTo: null, createdAt: 220, updatedAt: 230 },
      // Earlier segment of lane_alpha
      { id: "g1", logicalLaneId: "lane_alpha", rolledOverTo: "g2_missing", createdAt: 100, updatedAt: 120 },
      // Root of legacy chain
      { id: "leg_1", rolledOverTo: "leg_2", createdAt: 150, updatedAt: 180 },
    ];

    const folded = foldRolloverChains(mixed);
    expect(folded).toHaveLength(3);

    // Relative order of `latest` items preserved: g3 (idx 0), leg_2 (idx 1), solo_1 (idx 2)
    expect(folded[0]).toEqual({
      logicalLaneId: "lane_alpha",
      rolloverCount: 1,
      generationIndex: 2,
      latest: mixed[0],
      segments: [mixed[3], mixed[0]],
      segmentCount: 2,
      allIds: ["g1", "g3"],
      rootId: "g1",
    });

    expect(folded[1]).toEqual({
      logicalLaneId: "leg_1",
      rolloverCount: 1,
      generationIndex: 2,
      latest: mixed[1],
      segments: [mixed[4], mixed[1]],
      segmentCount: 2,
      allIds: ["leg_1", "leg_2"],
      rootId: "leg_1",
    });

    expect(folded[2]).toEqual({
      logicalLaneId: "lane_solo",
      rolloverCount: 0,
      generationIndex: 1,
      latest: mixed[2],
      segments: [mixed[2]],
      segmentCount: 1,
      allIds: ["solo_1"],
      rootId: "solo_1",
    });
  });

  it("formats rollover badges, compact token counts, and metric selectors accurately", () => {
    expect(formatRolloverBadge(0)).toBe("");
    expect(formatRolloverBadge(-3)).toBe("");
    expect(formatRolloverBadge(1)).toBe("↻1");
    expect(formatRolloverBadge(4)).toBe("↻4");

    expect(formatTokenCompact(0)).toBe("0");
    expect(formatTokenCompact(-10)).toBe("0");
    expect(formatTokenCompact(850)).toBe("850");
    expect(formatTokenCompact(1_500)).toBe("1.5K");
    expect(formatTokenCompact(9_000)).toBe("9.0K");
    expect(formatTokenCompact(162_098)).toBe("162K");
    expect(formatTokenCompact(399_120)).toBe("399K");
    expect(formatTokenCompact(12_001_393)).toBe("12.0M");

    expect(TOKEN_METRIC_LABELS).toEqual({
      gross: "毛输入",
      uncached: "净新增",
      weighted: "等效成本",
    });

    const q = makeQuadrant(12_001_393, 10_856_713, 162_098);
    expect(getTokenMetricValue(q, "gross")).toBe(12_001_393);
    expect(getTokenMetricValue(q, "uncached")).toBe(1_144_680);
    expect(getTokenMetricValue(q, "weighted")).toBe(2_878_743);
  });

  it("computeContextWaterLevel classifies normal (<65), warn (65..79), and critical (>=80)", () => {
    expect(computeContextWaterLevel(0, 200_000)).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
    });
    expect(computeContextWaterLevel(128_000, 200_000)).toEqual({
      pct: 64,
      level: "normal",
      peak: 128_000,
      window: 200_000,
    });
    expect(computeContextWaterLevel(130_000, 200_000)).toEqual({
      pct: 65,
      level: "warn",
      peak: 130_000,
      window: 200_000,
    });
    expect(computeContextWaterLevel(158_000, 200_000)).toEqual({
      pct: 79,
      level: "warn",
      peak: 158_000,
      window: 200_000,
    });
    expect(computeContextWaterLevel(160_000, 200_000)).toEqual({
      pct: 80,
      level: "critical",
      peak: 160_000,
      window: 200_000,
    });
    expect(computeContextWaterLevel(240_000, 200_000)).toEqual({
      pct: 100,
      level: "critical",
      peak: 240_000,
      window: 200_000,
    });
    // Graceful null/undefined fallback
    expect(computeContextWaterLevel(null, undefined)).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
    });
  });

  it("mergeLiveStepUsageIntoTrace immutably updates running sessions/bots/summary without double-counting", () => {
    const base = makeSampleTrace();
    // Set running child session to 0 persisted tokens (freshly spawned child)
    base.bots[1]!.sessions[0]!.tokens = makeQuadrant(0, 0, 0);
    base.bots[1]!.sessions[0]!.peakContextTokens = 0;
    base.bots[1]!.sessions[0]!.stepCount = 0;
    base.bots[1]!.tokens = makeQuadrant(0, 0, 0);
    base.bots[1]!.peakContextTokens = 0;
    base.bots[1]!.stepCount = 0;

    // No-op returns exact reference
    expect(mergeLiveStepUsageIntoTrace(base, {})).toBe(base);
    expect(
      mergeLiveStepUsageIntoTrace(base, {
        sess_unknown: {
          sessionId: "sess_unknown",
          inputTokens: 1000,
          cachedTokens: 0,
          uncachedInputTokens: 1000,
          outputTokens: 100,
          currentContextTokens: 1000,
          updatedAt: Date.now(),
        },
      }),
    ).toBe(base);

    const live1: Record<string, LiveStepUsage> = {
      sess_child_a: {
        sessionId: "sess_child_a",
        rootSessionId: "sess_root_1",
        inputTokens: 50_000,
        cachedTokens: 40_000,
        uncachedInputTokens: 10_000,
        outputTokens: 2_000,
        currentContextTokens: 48_000,
        stepIndex: 3,
        updatedAt: 1_760_000_110_000,
      },
      // Closed historical generation should be ignored
      sess_root_1: {
        sessionId: "sess_root_1",
        inputTokens: 99_999,
        cachedTokens: 0,
        uncachedInputTokens: 99_999,
        outputTokens: 999,
        currentContextTokens: 99_999,
        updatedAt: 1_760_000_110_000,
      },
    };

    const merged1 = mergeLiveStepUsageIntoTrace(base, live1);
    expect(merged1).not.toBe(base);
    // Input trace stays strictly immutable
    expect(base.bots[1]!.tokens.grossInput).toBe(0);
    expect(base.bots[1]!.sessions[0]!.hasLiveUsage).toBeUndefined();

    // Closed root generation was ignored
    expect(merged1.bots[0]!.sessions[0]!.tokens.grossInput).toBe(1_454_546);

    // Running child session + bot + summary updated live
    const childAfter1 = merged1.bots[1]!.sessions[0]!;
    expect(childAfter1.hasLiveUsage).toBe(true);
    expect(childAfter1.peakContextTokens).toBe(48_000);
    expect(childAfter1.stepCount).toBe(3);
    expect(childAfter1.tokens).toEqual({
      grossInput: 50_000,
      cachedInput: 40_000,
      uncachedInput: 10_000,
      output: 2_000,
      weightedCostUnits: Math.round(10_000 * 1.0 + 40_000 * 0.1 + 2_000 * 4.0),
    });
    expect(merged1.bots[1]!.tokens).toEqual(childAfter1.tokens);
    expect(merged1.bots[1]!.peakContextTokens).toBe(48_000);
    expect(merged1.summary.tokens.grossInput).toBe(
      merged1.bots.reduce((s, b) => s + b.tokens.grossInput, 0),
    );

    // Subsequent tick on a session already carrying `hasLiveUsage: true` does NOT double-count
    const live2: Record<string, LiveStepUsage> = {
      sess_child_a: {
        sessionId: "sess_child_a",
        rootSessionId: "sess_root_1",
        inputTokens: 80_000,
        cachedTokens: 65_000,
        uncachedInputTokens: 15_000,
        outputTokens: 3_500,
        currentContextTokens: 72_000,
        stepIndex: 5,
        updatedAt: 1_760_000_120_000,
      },
    };
    const merged2 = mergeLiveStepUsageIntoTrace(merged1, live2);
    expect(merged2.bots[1]!.tokens.grossInput).toBe(80_000);
    expect(merged2.bots[1]!.tokens.cachedInput).toBe(65_000);
    expect(merged2.bots[1]!.tokens.uncachedInput).toBe(15_000);
    expect(merged2.bots[1]!.tokens.output).toBe(3_500);
    expect(merged2.bots[1]!.peakContextTokens).toBe(72_000);
    expect(merged2.bots[1]!.stepCount).toBe(5);
  });

  it("computeTokenSankeyLayout preserves exact flow conservation across gross, uncached, and weighted modes", () => {
    const trace = makeSampleTrace();

    for (const metric of ["gross", "uncached", "weighted"] as const) {
      const layout = computeTokenSankeyLayout(trace, metric);
      expect(layout.metric).toBe(metric);
      expect(layout.totalValue).toBeGreaterThan(0);

      const rootNodes = layout.nodes.filter((n) => n.layer === 0);
      const botNodes = layout.nodes.filter((n) => n.layer === 1);
      const bucketNodes = layout.nodes.filter((n) => n.layer === 2);
      const l0Links = layout.links.filter((l) => l.layer === 0);
      const l1Links = layout.links.filter((l) => l.layer === 1);

      expect(rootNodes).toHaveLength(1);
      expect(botNodes).toHaveLength(3);

      // Exact flow conservation across all layers
      const sumBots = botNodes.reduce((s, n) => s + n.value, 0);
      const sumBuckets = bucketNodes.reduce((s, n) => s + n.value, 0);
      const sumL0Links = l0Links.reduce((s, l) => s + l.value, 0);
      const sumL1Links = l1Links.reduce((s, l) => s + l.value, 0);

      expect(rootNodes[0]!.value).toBe(layout.totalValue);
      expect(sumBots).toBe(layout.totalValue);
      expect(sumBuckets).toBe(layout.totalValue);
      expect(sumL0Links).toBe(layout.totalValue);
      expect(sumL1Links).toBe(layout.totalValue);

      // Deterministic BOT_VIZ_PALETTE assignment
      expect(botNodes[0]!.color).toBe(BOT_VIZ_PALETTE[0]);
      expect(botNodes[1]!.color).toBe(BOT_VIZ_PALETTE[1]);
      expect(botNodes[2]!.color).toBe(BOT_VIZ_PALETTE[2]);

      // Bucket presence and exact scaling by metric
      if (metric === "gross") {
        expect(bucketNodes.map((b) => b.bucketKey)).toEqual(["cached", "uncached", "output"]);
        const expectedTotal =
          trace.summary.tokens.cachedInput +
          trace.summary.tokens.uncachedInput +
          trace.summary.tokens.output;
        expect(layout.totalValue).toBe(expectedTotal);
      } else if (metric === "uncached") {
        expect(bucketNodes.map((b) => b.bucketKey)).toEqual(["uncached", "output"]);
        const expectedTotal =
          trace.summary.tokens.uncachedInput + trace.summary.tokens.output;
        expect(layout.totalValue).toBe(expectedTotal);
      } else {
        expect(bucketNodes.map((b) => b.bucketKey)).toEqual(["cached", "uncached", "output"]);
        const expectedWeighted = trace.bots.reduce(
          (sum, b) =>
            sum +
            Math.round(b.tokens.cachedInput * 0.1) +
            Math.round(b.tokens.uncachedInput * 1.0) +
            Math.round(b.tokens.output * 4.0),
          0,
        );
        expect(layout.totalValue).toBe(expectedWeighted);
      }

      // Every node and link has valid non-NaN SVG geometry
      for (const n of layout.nodes) {
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
        expect(n.width).toBeGreaterThan(0);
        expect(n.height).toBeGreaterThan(0);
      }
      for (const l of layout.links) {
        expect(l.path.startsWith("M ")).toBe(true);
        expect(l.path.endsWith("Z")).toBe(true);
        expect(l.path).not.toContain("NaN");
      }
    }

    // Zero-token trace is safely handled without NaN
    const emptyTrace: TaskTraceResponse = {
      ...trace,
      bots: trace.bots.map((b) => ({ ...b, tokens: makeQuadrant(0, 0, 0) })),
      summary: { ...trace.summary, tokens: makeQuadrant(0, 0, 0) },
    };
    const zeroLayout = computeTokenSankeyLayout(emptyTrace, "gross");
    expect(zeroLayout.totalValue).toBe(0);
    expect(zeroLayout.nodes).toEqual([]);
    expect(zeroLayout.links).toEqual([]);
    expect(zeroLayout.botShares).toHaveLength(3);
  });

  it("computeCollaborationGraphLayout groups hosts cleanly with zero compact overflow and valid edges", () => {
    const trace = makeSampleTrace();

    const compact = computeCollaborationGraphLayout(trace, "compact", 360);
    expect(compact.width).toBe(360);
    expect(compact.hosts).toHaveLength(2);
    expect(compact.hosts.map((h) => h.hostId)).toEqual(["node-host-a", "node-host-b"]);
    expect(compact.nodes).toHaveLength(3);
    expect(compact.edges).toHaveLength(2);
    // Zero horizontal overflow inside 360px right inspector pane
    for (const h of compact.hosts) {
      expect(h.x).toBeGreaterThanOrEqual(0);
      expect(h.x + h.width).toBeLessThanOrEqual(compact.width);
    }
    for (const n of compact.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(compact.width);
    }
    for (const e of compact.edges) {
      expect(e.delegationPath).toContain("M ");
      expect(e.reportPath).toContain("M ");
      expect(e.delegationPath).not.toContain("NaN");
      expect(e.reportPath).not.toContain("NaN");
    }

    const expanded = computeCollaborationGraphLayout(trace, "expanded", 680);
    expect(expanded.hosts).toHaveLength(2);
    // Multi-host expanded layout places Host A left of Host B
    expect(expanded.hosts[0]!.x).toBeLessThan(expanded.hosts[1]!.x);
    expect(expanded.edges).toHaveLength(2);
  });

  it("new api.ts trace, rollover-chain, and observatory(today) helpers hit exact Hub endpoints", async () => {
    const urls: string[] = [];
    const g = globalThis as unknown as { fetch?: typeof fetch };
    const prevFetch = g.fetch;
    g.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const hub = "http://127.0.0.1:8787";
      await fetchTaskTrace(hub, "sess_root_1");
      await fetchWorkstreamTrace(hub, "ws_alpha");
      await fetchSessionRolloverChain(hub, "sess_gen_2");
      await fetchObservatory(hub, { range: "today" });
      await fetchObservatory(hub, { range: "today", botId: "bot_coord" });

      expect(urls).toEqual([
        "http://127.0.0.1:8787/api/v1/traces/sess_root_1",
        "http://127.0.0.1:8787/api/v1/workstreams/ws_alpha/trace",
        "http://127.0.0.1:8787/api/v1/sessions/sess_gen_2/rollover-chain",
        "http://127.0.0.1:8787/api/v1/observatory?range=today",
        "http://127.0.0.1:8787/api/v1/observatory?range=today&botId=bot_coord",
      ]);
    } finally {
      g.fetch = prevFetch;
    }
  });
});
