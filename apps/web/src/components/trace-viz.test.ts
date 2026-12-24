import { readFileSync } from "node:fs";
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
import {
  COLLAB_EXPANDED_MIN_WIDTH,
  computeCollaborationGraphLayout,
  estimateHostHeaderPillRight,
} from "./TaskCollaborationGraph.js";
import {
  BOT_VIZ_PALETTE,
  computeTokenSankeyFlowTotal,
  computeTokenSankeyLayout,
  SANKEY_BUCKET_LABEL_MIN_STEP,
  SANKEY_BUCKET_MIN_GAP,
} from "./TokenFinOpsSankey.js";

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

  it("computeContextWaterLevel classifies normal (<65), warn (65..79), critical (>=80), and legacy unknown", () => {
    expect(computeContextWaterLevel(0, 200_000)).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
      unknown: false,
    });
    expect(computeContextWaterLevel(128_000, 200_000)).toEqual({
      pct: 64,
      level: "normal",
      peak: 128_000,
      window: 200_000,
      unknown: false,
    });
    expect(computeContextWaterLevel(130_000, 200_000)).toEqual({
      pct: 65,
      level: "warn",
      peak: 130_000,
      window: 200_000,
      unknown: false,
    });
    expect(computeContextWaterLevel(158_000, 200_000)).toEqual({
      pct: 79,
      level: "warn",
      peak: 158_000,
      window: 200_000,
      unknown: false,
    });
    expect(computeContextWaterLevel(160_000, 200_000)).toEqual({
      pct: 80,
      level: "critical",
      peak: 160_000,
      window: 200_000,
      unknown: false,
    });
    expect(computeContextWaterLevel(240_000, 200_000)).toEqual({
      pct: 100,
      level: "critical",
      peak: 240_000,
      window: 200_000,
      unknown: false,
    });
    // Graceful null/undefined fallback (brand-new session with 0 historical tokens -> not unknown)
    expect(computeContextWaterLevel(null, undefined)).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
      unknown: false,
    });
    // Legacy migrated session with historical totalInputTokens > 0 but no peakContextTokens -> unknown: true
    expect(
      computeContextWaterLevel(0, 200_000, { totalInputTokens: 1_250_000, lastTurnInputTokens: 0 }),
    ).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
      unknown: true,
    });
    // Legacy migrated session with lastTurnInputTokens > 0 and null peak -> unknown: true
    expect(
      computeContextWaterLevel(null, 200_000, { lastTurnInputTokens: 48_000 }),
    ).toEqual({
      pct: 0,
      level: "normal",
      peak: 0,
      window: 200_000,
      unknown: true,
    });
    // Recorded session with positive peak + positive totalInputTokens -> unknown: false
    expect(
      computeContextWaterLevel(64_000, 200_000, { totalInputTokens: 1_250_000 }),
    ).toEqual({
      pct: 32,
      level: "normal",
      peak: 64_000,
      window: 200_000,
      unknown: false,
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

  it("BE-R2-P1-5: mergeLiveStepUsageIntoTrace ticks Turn 2+ running session from persistedTokens without freezing", () => {
    const trace = makeSampleTrace();
    const persisted = makeQuadrant(100_000, 80_000, 2_000);
    const initialLive = makeQuadrant(5_000, 4_000, 100);
    const initialCombined = makeQuadrant(105_000, 84_000, 2_100);

    // Hub trace for Turn 2 running session already carries persistedTokens + liveTokens + hasLiveUsage: true
    const runningSess = trace.bots[1]!.sessions[0]!;
    runningSess.persistedTokens = persisted;
    runningSess.liveTokens = initialLive;
    runningSess.tokens = initialCombined;
    runningSess.hasLiveUsage = true;
    runningSess.stepCount = 2;
    runningSess.peakContextTokens = 90_000;
    trace.bots[1]!.tokens = initialCombined;
    trace.bots[1]!.stepCount = 2;

    const makeLive = (inputTokens: number, cachedTokens: number, outputTokens: number, stepIndex: number): Record<string, LiveStepUsage> => ({
      sess_child_a: {
        sessionId: "sess_child_a",
        rootSessionId: "sess_root_1",
        inputTokens,
        cachedTokens,
        uncachedInputTokens: inputTokens - cachedTokens,
        outputTokens,
        currentContextTokens: inputTokens,
        stepIndex,
        updatedAt: 1_760_000_200_000 + stepIndex * 1000,
      },
    });

    // Identical 5k tick returns exact reference (no redundant re-render)
    const tick1Same = mergeLiveStepUsageIntoTrace(trace, makeLive(5_000, 4_000, 100, 2));
    expect(tick1Same).toBe(trace);
    expect(tick1Same.bots[1]!.sessions[0]!.tokens.grossInput).toBe(105_000);

    // Turn 2 live updates 5k -> 12k -> 20k must tick displayed tokens 105k -> 112k -> 120k (never freeze at 105k!)
    const tick2FromHub = mergeLiveStepUsageIntoTrace(trace, makeLive(12_000, 10_000, 400, 3));
    const sess2 = tick2FromHub.bots[1]!.sessions[0]!;
    expect(sess2.persistedTokens).toEqual(persisted);
    expect(sess2.liveTokens).toEqual(makeQuadrant(12_000, 10_000, 400));
    expect(sess2.tokens.grossInput).toBe(112_000);
    expect(sess2.tokens.cachedInput).toBe(90_000);
    expect(sess2.tokens.uncachedInput).toBe(22_000);
    expect(sess2.tokens.output).toBe(2_400);
    expect(tick2FromHub.bots[1]!.tokens.grossInput).toBe(112_000);
    expect(tick2FromHub.summary.tokens.grossInput).toBe(
      tick2FromHub.bots.reduce((sum, b) => sum + b.tokens.grossInput, 0),
    );

    // Chaining subsequent 20k tick on tick2FromHub also ticks cleanly to 120k without double-counting
    const tick3Chained = mergeLiveStepUsageIntoTrace(tick2FromHub, makeLive(20_000, 16_000, 800, 4));
    const sess3 = tick3Chained.bots[1]!.sessions[0]!;
    expect(sess3.persistedTokens).toEqual(persisted);
    expect(sess3.liveTokens).toEqual(makeQuadrant(20_000, 16_000, 800));
    expect(sess3.tokens.grossInput).toBe(120_000);
    expect(sess3.tokens.cachedInput).toBe(96_000);
    expect(sess3.tokens.uncachedInput).toBe(24_000);
    expect(sess3.tokens.output).toBe(2_800);
    expect(tick3Chained.bots[1]!.tokens.grossInput).toBe(120_000);
    expect(tick3Chained.summary.tokens.grossInput).toBe(
      tick3Chained.bots.reduce((sum, b) => sum + b.tokens.grossInput, 0),
    );
  });

  it("FE-R2-P1-4 & P2 Visual: TokenFinOpsSankey unifies SVG Bot node & chip percentages and enforces >=18px right-column spacing", () => {
    const trace = makeSampleTrace();
    // Skew output tokens differently per Bot so input-only share != flow share (reproduces 31% vs 30% & 1.4M vs 1.6M)
    trace.bots[0]!.tokens = makeQuadrant(4_200_000, 3_780_000, 95_000); // uncached 420k, output 95k
    trace.bots[1]!.tokens = makeQuadrant(3_800_000, 3_450_000, 62_000); // uncached 350k, output 62k
    trace.bots[2]!.tokens = makeQuadrant(6_000_000, 5_370_000, 43_000); // uncached 630k, output 43k
    trace.summary.tokens = {
      grossInput: trace.bots.reduce((s, b) => s + b.tokens.grossInput, 0),
      cachedInput: trace.bots.reduce((s, b) => s + b.tokens.cachedInput, 0),
      uncachedInput: trace.bots.reduce((s, b) => s + b.tokens.uncachedInput, 0),
      output: trace.bots.reduce((s, b) => s + b.tokens.output, 0),
      weightedCostUnits: trace.bots.reduce((s, b) => s + b.tokens.weightedCostUnits, 0),
    };

    for (const metric of ["gross", "uncached", "weighted"] as const) {
      const layout = computeTokenSankeyLayout(trace, metric);
      expect(computeTokenSankeyFlowTotal(trace, metric)).toBe(layout.totalValue);

      const rootNode = layout.nodes.find((n) => n.layer === 0);
      const botNodes = layout.nodes.filter((n) => n.layer === 1);
      expect(rootNode?.value).toBe(layout.totalValue);
      expect(botNodes).toHaveLength(trace.bots.length);

      for (const botNode of botNodes) {
        const chip = layout.botShares.find((s) => s.botId === botNode.botId);
        expect(chip).toBeDefined();
        expect(chip!.flowValue).toBe(botNode.value);
        expect(chip!.value).toBe(botNode.value);
        expect(chip!.flowShare).toBeCloseTo(botNode.share, 12);
        expect(chip!.share).toBeCloseTo(botNode.share, 12);
        // Rounded integer percentage displayed on SVG Bot node and bottom legend chip MUST be 100% identical
        expect(Math.round(chip!.flowShare * 100)).toBe(Math.round(botNode.share * 100));
        expect(Math.round(chip!.share * 100)).toBe(Math.round(botNode.share * 100));
      }
    }

    // Extreme cache-heavy workload (97% cached, 2% uncached, 1% output): verify >=18px right-column separation
    const cacheHeavy = makeSampleTrace();
    cacheHeavy.bots[0]!.tokens = makeQuadrant(10_000_000, 9_800_000, 50_000);
    cacheHeavy.bots[1]!.tokens = makeQuadrant(5_000_000, 4_900_000, 30_000);
    cacheHeavy.bots[2]!.tokens = makeQuadrant(5_000_000, 4_900_000, 20_000);
    const heavyLayout = computeTokenSankeyLayout(cacheHeavy, "gross");
    const bucketNodes = heavyLayout.nodes.filter((n) => n.layer === 2);
    expect(bucketNodes.map((b) => b.bucketKey)).toEqual(["cached", "uncached", "output"]);

    for (let i = 1; i < bucketNodes.length; i++) {
      const prev = bucketNodes[i - 1]!;
      const curr = bucketNodes[i]!;
      // Physical bar vertical gap >= 18px
      expect(curr.y - (prev.y + prev.height)).toBeGreaterThanOrEqual(SANKEY_BUCKET_MIN_GAP);
      // 2-line label center-to-center step >= 46px (>= 20px whitespace between labels, never 1px touching)
      expect(curr.labelY - prev.labelY).toBeGreaterThanOrEqual(SANKEY_BUCKET_LABEL_MIN_STEP);
    }
  });

  it("FE-R2-P1-2 & P2 Visual: TaskCollaborationGraph stacks cleanly <520px, avoids SVG scaling mismatch, and clears host headers", () => {
    const trace = makeSampleTrace();
    // Use realistic host label to verify vertical arc clearance over host header pill
    trace.bots[1]!.nodeName = "Ubuntu DevBox";
    trace.bots[2]!.nodeName = "Ubuntu DevBox";

    // Narrow maximized left column (443px < 520px at 1024x680) auto-switches to vertical-stacked layout
    expect(COLLAB_EXPANDED_MIN_WIDTH).toBe(520);
    const narrowExpanded = computeCollaborationGraphLayout(trace, "expanded", 443);
    expect(narrowExpanded.mode).toBe("compact");
    expect(narrowExpanded.width).toBe(443);
    expect(narrowExpanded.hosts).toHaveLength(2);
    expect(narrowExpanded.hosts[0]!.y).toBeLessThan(narrowExpanded.hosts[1]!.y);
    for (const h of narrowExpanded.hosts) {
      expect(h.x).toBeGreaterThanOrEqual(0);
      expect(h.x + h.width).toBeLessThanOrEqual(443);
    }
    for (const n of narrowExpanded.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(443);
    }

    // Verify blue delegation & green report arcs never cross Host 1's header pill band in vertical-stacked layouts
    const parseCubic = (d: string) => {
      const m = /^M\s*([-\d.]+)\s+([-\d.]+)\s+C\s*([-\d.]+)\s+([-\d.]+),\s*([-\d.]+)\s+([-\d.]+),\s*([-\d.]+)\s+([-\d.]+)$/.exec(
        d.trim(),
      );
      expect(m).not.toBeNull();
      return m!.slice(1).map(Number) as [number, number, number, number, number, number, number, number];
    };
    const evalCubic = (p0: number, p1: number, p2: number, p3: number, t: number) => {
      const u = 1 - t;
      return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
    };

    for (const testWidth of [360, 443]) {
      const layout = computeCollaborationGraphLayout(trace, "expanded", testWidth);
      const targetHost = layout.hosts[1]!;
      const pillRight = estimateHostHeaderPillRight(targetHost);
      const pillTop = targetHost.y + 4;
      const pillBottom = targetHost.y + 27;

      for (const edge of layout.edges) {
        for (const pathStr of [edge.delegationPath, edge.reportPath].filter((p): p is string => Boolean(p))) {
          const [x0, y0, c1x, c1y, c2x, c2y, x3, y3] = parseCubic(pathStr);
          for (let step = 0; step <= 40; step++) {
            const t = step / 40;
            const px = evalCubic(x0, c1x, c2x, x3, t);
            const py = evalCubic(y0, c1y, c2y, y3, t);
            if (py >= pillTop && py <= pillBottom) {
              expect(px).toBeGreaterThan(pillRight);
            }
          }
        }
      }
    }

    // Verify component keeps strict 1:1 SVG-to-HTML coordinates (no maxWidth: "100%" on <svg>) and overflowX: "auto"
    const source = readFileSync(new URL("./TaskCollaborationGraph.tsx", import.meta.url), "utf8");
    const svgMatch = /<svg[\s\S]*?<defs>/m.exec(source);
    expect(svgMatch).not.toBeNull();
    expect(svgMatch![0]).not.toContain('maxWidth: "100%"');
    expect(source).toContain('overflowX: "auto"');

    // R3-P2: 3 hosts rendered at medium width (560px, 520..680px range) wrap to 2 columns and NEVER produce negative host.x or right clipping
    const threeHostTrace = makeSampleTrace();
    threeHostTrace.bots[2]!.nodeId = "node_win";
    threeHostTrace.bots[2]!.nodeName = "Win DevBox";
    const medLayout = computeCollaborationGraphLayout(threeHostTrace, "expanded", 560);
    expect(medLayout.mode).toBe("expanded");
    expect(medLayout.hosts).toHaveLength(3);
    for (const h of medLayout.hosts) {
      expect(h.x).toBeGreaterThanOrEqual(0);
      expect(h.x + h.width).toBeLessThanOrEqual(medLayout.width);
    }
    for (const n of medLayout.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(medLayout.width);
    }
  });
});
