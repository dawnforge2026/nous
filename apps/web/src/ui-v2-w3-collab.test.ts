import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TaskTraceResponse, TokenQuadrant } from "./lib/api.js";
import {
  COLLAB_COMPACT_LAYER_GAP_Y,
  COLLAB_EXPANDED_LAYER_GAP_X,
  COLLAB_EXPANDED_MIN_LAYER_GAP_X,
  computeCollaborationGraphLayout,
  makeFederatedGroupKey,
  TaskCollaborationGraph,
  type ExternalDelegationWithRemoteTrace,
} from "./components/TaskCollaborationGraph.js";
import {
  computeDelegationFlowAttribution,
  computeTokenSankeyFlowTotal,
  computeTokenSankeyLayout,
  SANKEY_LABEL_BAR_CLEARANCE,
  SANKEY_MIN_VISIBLE_RIBBON_PX,
  TokenFinOpsSankey,
} from "./components/TokenFinOpsSankey.js";
import { InspectorCollaborationPanel } from "./components/inspector/InspectorCollaborationPanel.js";

function makeQuadrant(grossInput: number, cachedInput: number, output: number): TokenQuadrant {
  const uncachedInput = Math.max(0, grossInput - cachedInput);
  return {
    grossInput,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits: Math.round(uncachedInput + cachedInput * 0.1 + output * 4),
  };
}

function makeIntraHubThreeHopTrace(): TaskTraceResponse {
  const q1 = makeQuadrant(1_000_000, 900_000, 15_000);
  const q2 = makeQuadrant(2_000_000, 1_850_000, 28_000);
  const q3 = makeQuadrant(1_500_000, 1_400_000, 22_000);
  const total: TokenQuadrant = {
    grossInput: q1.grossInput + q2.grossInput + q3.grossInput,
    cachedInput: q1.cachedInput + q2.cachedInput + q3.cachedInput,
    uncachedInput: q1.uncachedInput + q2.uncachedInput + q3.uncachedInput,
    output: q1.output + q2.output + q3.output,
    weightedCostUnits: q1.weightedCostUnits + q2.weightedCostUnits + q3.weightedCostUnits,
  };

  return {
    rootSessionId: "sess_hop1",
    generatedAt: 1_765_000_100_000,
    summary: {
      botCount: 3,
      sessionCount: 3,
      delegationCount: 3,
      rolloverCount: 0,
      stepCount: 45,
      llmMs: 60_000,
      toolMs: 18_000,
      approvalWaitMs: 0,
      tokens: total,
    },
    bots: [
      {
        botId: "bot_1",
        name: "PlannerBot",
        nodeId: "node_host_1",
        nodeName: "macOS Studio",
        status: "idle",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 10,
        llmMs: 15_000,
        toolMs: 4_000,
        approvalWaitMs: 0,
        peakContextTokens: 48_000,
        contextWindowTokens: 200_000,
        tokens: q1,
        sessions: [
          {
            sessionId: "sess_hop1",
            botId: "bot_1",
            nodeId: "node_host_1",
            parentSessionId: null,
            rootSessionId: "sess_hop1",
            logicalLaneId: "sess_hop1",
            edgeKind: "root",
            generationIndex: 1,
            title: "Plan Wave 3A",
            status: "idle",
            provider: "claude-acp",
            model: "claude-sonnet-4",
            turnCount: 2,
            stepCount: 10,
            peakContextTokens: 48_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: q1,
            llmMs: 15_000,
            toolMs: 4_000,
            approvalWaitMs: 0,
            createdAt: 1_765_000_000_000,
            updatedAt: 1_765_000_020_000,
          },
        ],
      },
      {
        botId: "bot_2",
        name: "CoderBot",
        // Same physical host as Bot 3! Previously obscured by Host-Box vertical stacking.
        nodeId: "node_host_2",
        nodeName: "Ubuntu DevBox",
        status: "running",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 20,
        llmMs: 25_000,
        toolMs: 8_000,
        approvalWaitMs: 0,
        peakContextTokens: 96_000,
        contextWindowTokens: 200_000,
        tokens: q2,
        sessions: [
          {
            sessionId: "sess_hop2",
            botId: "bot_2",
            nodeId: "node_host_2",
            parentSessionId: "sess_hop1",
            rootSessionId: "sess_hop1",
            logicalLaneId: "sess_hop2",
            edgeKind: "delegation",
            generationIndex: 1,
            title: "Implement DAG & Sankey",
            status: "running",
            provider: "codex-acp",
            model: "gpt-5-codex",
            turnCount: 2,
            stepCount: 20,
            peakContextTokens: 96_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: q2,
            llmMs: 25_000,
            toolMs: 8_000,
            approvalWaitMs: 0,
            createdAt: 1_765_000_025_000,
            updatedAt: 1_765_000_060_000,
          },
        ],
      },
      {
        botId: "bot_3",
        name: "QABot",
        // Same physical host as Bot 2!
        nodeId: "node_host_2",
        nodeName: "Ubuntu DevBox",
        status: "idle",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 15,
        llmMs: 20_000,
        toolMs: 6_000,
        approvalWaitMs: 0,
        peakContextTokens: 74_000,
        contextWindowTokens: 200_000,
        tokens: q3,
        sessions: [
          {
            sessionId: "sess_hop3",
            botId: "bot_3",
            nodeId: "node_host_2",
            parentSessionId: "sess_hop2",
            rootSessionId: "sess_hop1",
            logicalLaneId: "sess_hop3",
            edgeKind: "delegation",
            generationIndex: 1,
            title: "Run black-box E2E suite",
            status: "idle",
            provider: "agy-acp",
            model: "gemini-2.5-pro",
            turnCount: 1,
            stepCount: 15,
            peakContextTokens: 74_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: q3,
            llmMs: 20_000,
            toolMs: 6_000,
            approvalWaitMs: 0,
            createdAt: 1_765_000_065_000,
            updatedAt: 1_765_000_095_000,
          },
        ],
      },
    ],
    edges: [
      {
        fromBotId: "bot_1",
        toBotId: "bot_2",
        kind: "delegation",
        roundCount: 2,
        reportCount: 2,
        rounds: [
          {
            roundIndex: 1,
            sessionId: "sess_hop2",
            fromSessionId: "sess_hop1",
            title: "Build layered DAG",
            isContinuation: false,
            createdAt: 1_765_000_025_000,
            status: "idle",
          },
          {
            roundIndex: 2,
            sessionId: "sess_hop2",
            fromSessionId: "sess_hop1",
            title: "Polish Sankey 2.0",
            isContinuation: true,
            createdAt: 1_765_000_045_000,
            status: "running",
          },
        ],
      },
      {
        fromBotId: "bot_2",
        toBotId: "bot_3",
        kind: "delegation",
        roundCount: 1,
        reportCount: 1,
        rounds: [
          {
            roundIndex: 1,
            sessionId: "sess_hop3",
            fromSessionId: "sess_hop2",
            title: "Run Playwright E2E gate",
            isContinuation: false,
            createdAt: 1_765_000_065_000,
            status: "idle",
          },
        ],
      },
    ],
    anomalies: [],
  };
}

function makeCrossHubThreeHopTrace(opts: {
  count?: number;
  withRemoteTrace?: boolean;
}): TaskTraceResponse {
  const count = opts.count ?? 12;
  const withRemoteTrace = opts.withRemoteTrace ?? true;
  const rootQ = makeQuadrant(400_000, 320_000, 12_000);
  const remoteBot2Q = makeQuadrant(1_200_000, 1_080_000, 20_000);
  const remoteBot3Q = makeQuadrant(600_000, 540_000, 10_000);

  const externalDelegations: ExternalDelegationWithRemoteTrace[] = Array.from(
    { length: count },
    (_, i) => {
      // Simulate 12 completed external delegations (with first 2 sharing remoteSessionId to test dedupe)
      const remoteSessionId = i < 2 ? "sess_remote_shared" : `sess_remote_${i + 1}`;
      const base: ExternalDelegationWithRemoteTrace = {
        id: `extdel_${i + 1}`,
        parentSessionId: "sess_local_root",
        rootSessionId: "sess_local_root",
        targetHubLabel: "OSS Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId,
        remoteHubUrl: "https://oss-hub.example.com",
        title: `Completed federated round #${i + 1}`,
        branchName: `feat/round-${i + 1}`,
        status: "completed",
        stepCount: 5,
        summary: `Completed wave round #${i + 1}`,
        prUrl: i === 0 ? "https://github.com/example/nous/pull/99" : null,
        wakeParentOnComplete: true,
        createdAt: 1_765_000_100_000 + i * 5_000,
        updatedAt: 1_765_000_104_000 + i * 5_000,
        completedAt: 1_765_000_104_000 + i * 5_000,
      };
      if (withRemoteTrace && i < 2) {
        base.remoteTrace = {
          bots: [
            {
              botId: "remote_bot_2",
              name: "MaintainerBot",
              nodeName: "Linux Worker",
              status: "idle",
              stepCount: 18,
              tokens: remoteBot2Q,
              isEntryBot: true,
            },
            {
              botId: "remote_bot_3",
              name: "QABotRemote",
              nodeName: "Linux Worker",
              status: "idle",
              stepCount: 9,
              tokens: remoteBot3Q,
            },
          ],
          edges: [
            {
              fromBotId: "remote_bot_2",
              toBotId: "remote_bot_3",
              kind: "delegation",
              roundCount: 2,
              reportCount: 2,
            },
          ],
          tokens: {
            grossInput: remoteBot2Q.grossInput + remoteBot3Q.grossInput,
            cachedInput: remoteBot2Q.cachedInput + remoteBot3Q.cachedInput,
            uncachedInput: remoteBot2Q.uncachedInput + remoteBot3Q.uncachedInput,
            output: remoteBot2Q.output + remoteBot3Q.output,
            weightedCostUnits: remoteBot2Q.weightedCostUnits + remoteBot3Q.weightedCostUnits,
          },
          syncedAt: 1_765_000_200_000,
        };
      } else if (!withRemoteTrace) {
        base.remoteTraceUnavailable = true;
      }
      return base;
    },
  );

  return {
    rootSessionId: "sess_local_root",
    generatedAt: 1_765_000_250_000,
    summary: {
      botCount: 1,
      sessionCount: 1,
      delegationCount: 0,
      rolloverCount: 0,
      stepCount: 14,
      llmMs: 16_000,
      toolMs: 5_000,
      approvalWaitMs: 0,
      tokens: rootQ,
    },
    bots: [
      {
        botId: "bot_local_1",
        name: "OrchestratorBot",
        nodeId: "node_local",
        nodeName: "MacBook Pro",
        status: "idle",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 14,
        llmMs: 16_000,
        toolMs: 5_000,
        approvalWaitMs: 0,
        peakContextTokens: 42_000,
        contextWindowTokens: 200_000,
        tokens: rootQ,
        sessions: [
          {
            sessionId: "sess_local_root",
            botId: "bot_local_1",
            nodeId: "node_local",
            parentSessionId: null,
            rootSessionId: "sess_local_root",
            logicalLaneId: "sess_local_root",
            edgeKind: "root",
            generationIndex: 1,
            title: "Cross-Hub multi-hop release",
            status: "idle",
            provider: "claude-acp",
            model: "claude-sonnet-4",
            turnCount: 3,
            stepCount: 14,
            peakContextTokens: 42_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: rootQ,
            llmMs: 16_000,
            toolMs: 5_000,
            approvalWaitMs: 0,
            createdAt: 1_765_000_000_000,
            updatedAt: 1_765_000_220_000,
          },
        ],
      },
    ],
    edges: [],
    anomalies: [],
    externalDelegations,
  };
}

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

describe("UI v2 Wave 3A: Multi-Hop Layered DAG, Cross-Hub Sub-Trace & Dual-Mode Token FinOps", () => {
  it("lays out intra-Hub 3-hop chain (including same-host Hop 2 & Hop 3) into L0 -> L1 -> L2 with generous gaps and zero overlap", () => {
    const trace = makeIntraHubThreeHopTrace();

    // Expanded mode (left-to-right L0 -> L1 -> L2)
    const expanded = computeCollaborationGraphLayout(trace, "expanded", 820);
    expect(expanded.mode).toBe("expanded");
    expect(expanded.layers.map((l) => l.depth)).toEqual([0, 1, 2]);
    expect(expanded.nodes).toHaveLength(3);
    expect(expanded.edges).toHaveLength(2);

    const n1 = expanded.nodes.find((n) => n.id === "bot_1")!;
    const n2 = expanded.nodes.find((n) => n.id === "bot_2")!;
    const n3 = expanded.nodes.find((n) => n.id === "bot_3")!;
    expect(n1.depth).toBe(0);
    expect(n2.depth).toBe(1);
    expect(n3.depth).toBe(2);

    // Same-host Bot 2 & Bot 3 are separated horizontally by >= 76px instead of vertically stacked inside a host box
    expect(n2.x - (n1.x + n1.width)).toBeGreaterThanOrEqual(COLLAB_EXPANDED_LAYER_GAP_X);
    expect(n3.x - (n2.x + n2.width)).toBeGreaterThanOrEqual(COLLAB_EXPANDED_LAYER_GAP_X);
    expect(COLLAB_EXPANDED_LAYER_GAP_X).toBeGreaterThanOrEqual(76);

    // Zero pairwise card overlap
    for (let i = 0; i < expanded.nodes.length; i++) {
      for (let j = i + 1; j < expanded.nodes.length; j++) {
        expect(rectsOverlap(expanded.nodes[i]!, expanded.nodes[j]!)).toBe(false);
      }
    }

    // Edge badges lie strictly in the open channels between cards (never buried inside any card)
    for (const edge of expanded.edges) {
      expect(edge.delegationPath).toContain("M ");
      expect(edge.delegationPath).not.toContain("NaN");
      for (const n of expanded.nodes) {
        const insideCard =
          edge.badgeX > n.x &&
          edge.badgeX < n.x + n.width &&
          edge.badgeY > n.y &&
          edge.badgeY < n.y + n.height;
        expect(insideCard).toBe(false);
      }
    }

    // Compact mode (top-to-bottom L0 -> L1 -> L2) with >= 48px vertical gap & zero horizontal overflow
    const compact = computeCollaborationGraphLayout(trace, "compact", 360);
    expect(compact.mode).toBe("compact");
    expect(compact.layers.map((l) => l.depth)).toEqual([0, 1, 2]);
    const c1 = compact.nodes.find((n) => n.id === "bot_1")!;
    const c2 = compact.nodes.find((n) => n.id === "bot_2")!;
    const c3 = compact.nodes.find((n) => n.id === "bot_3")!;
    expect(c2.y - (c1.y + c1.height)).toBeGreaterThanOrEqual(COLLAB_COMPACT_LAYER_GAP_Y);
    expect(c3.y - (c2.y + c2.height)).toBeGreaterThanOrEqual(COLLAB_COMPACT_LAYER_GAP_Y);
    expect(COLLAB_COMPACT_LAYER_GAP_Y).toBeGreaterThanOrEqual(48);
    for (const n of compact.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(360);
    }

    // Regression [P1-1]: 3-hop expanded DAG fits 100% unclipped inside standard 520/536/570/673px 2-column panes
    for (const paneWidth of [520, 536, 570, 673]) {
      const responsive = computeCollaborationGraphLayout(trace, "expanded", paneWidth);
      expect(responsive.mode).toBe("expanded");
      expect(responsive.width).toBeLessThanOrEqual(paneWidth);
      const r1 = responsive.nodes.find((n) => n.id === "bot_1")!;
      const r2 = responsive.nodes.find((n) => n.id === "bot_2")!;
      const r3 = responsive.nodes.find((n) => n.id === "bot_3")!;
      expect(r1.x).toBeGreaterThanOrEqual(0);
      expect(r3.x + r3.width).toBeLessThanOrEqual(paneWidth);
      expect(r2.x - (r1.x + r1.width)).toBeGreaterThanOrEqual(COLLAB_EXPANDED_MIN_LAYER_GAP_X);
      expect(r3.x - (r2.x + r2.width)).toBeGreaterThanOrEqual(COLLAB_EXPANDED_MIN_LAYER_GAP_X);
      expect(COLLAB_EXPANDED_MIN_LAYER_GAP_X).toBeGreaterThanOrEqual(76);
      for (const edge of responsive.edges) {
        for (const n of responsive.nodes) {
          const insideCard =
            edge.badgeX > n.x &&
            edge.badgeX < n.x + n.width &&
            edge.badgeY > n.y &&
            edge.badgeY < n.y + n.height;
          expect(insideCard).toBe(false);
        }
      }
    }
  });

  it("aggregates 12 completed cross-Hub delegations into ONE federated Bot 2 node (×12) + Bot 3 remote hop and keeps them visible in InspectorCollaborationPanel", () => {
    const trace = makeCrossHubThreeHopTrace({ count: 12, withRemoteTrace: true });
    const layout = computeCollaborationGraphLayout(trace, "expanded", 820);

    // 3 nodes: L0 OrchestratorBot -> L1 MaintainerBot (×12) -> L2 QABotRemote
    expect(layout.layers.map((l) => l.depth)).toEqual([0, 1, 2]);
    expect(layout.nodes).toHaveLength(3);
    expect(layout.federatedGroups).toHaveLength(1);
    expect(layout.federatedGroups[0]!.delegationCount).toBe(12);

    const fedKey = makeFederatedGroupKey("OSS Hub", "MaintainerBot");
    const n1 = layout.nodes.find((n) => n.id === "bot_local_1")!;
    const n2 = layout.nodes.find((n) => n.id === fedKey)!;
    const n3 = layout.nodes.find((n) => n.kind === "federated-hop")!;
    expect(n1.depth).toBe(0);
    expect(n2.depth).toBe(1);
    expect(n3.depth).toBe(2);
    expect(n3.name).toBe("QABotRemote");
    expect(n2.x - (n1.x + n1.width)).toBeGreaterThanOrEqual(76);
    expect(n3.x - (n2.x + n2.width)).toBeGreaterThanOrEqual(76);

    // Edge Bot 1 -> Bot 2 carries ×12; Edge Bot 2 -> Bot 3 carries ×2
    const fedEdge = layout.edges.find((e) => e.edgeKind === "federation")!;
    const remoteEdge = layout.edges.find((e) => e.fromNodeId === fedKey && e.toNodeId === n3.id)!;
    expect(fedEdge.roundCount).toBe(12);
    expect(remoteEdge.roundCount).toBe(2);

    // Remote tokens deduplicated across duplicate remoteSessionId (counted once, not twice!)
    expect(n2.federatedGroup!.tokens!.grossInput).toBe(1_200_000);
    expect(n3.remoteHop!.tokens.grossInput).toBe(600_000);

    // InspectorCollaborationPanel MUST keep completed cross-Hub delegations on the graph and never say "委派 0 轮"
    const panelHtml = renderToStaticMarkup(
      createElement(InspectorCollaborationPanel, {
        trace,
        maximized: true,
        theme: "light",
        activeSessionId: "sess_local_root",
        metric: "gross",
        onChangeMetric: () => {},
        selectedBot: trace.bots[0]!,
        selectedBotIndex: 0,
        selectedSession: trace.bots[0]!.sessions[0]!,
        onSelectBot: () => {},
        onSelectSession: () => {},
        onOpenSessionInMain: () => {},
        onRefreshTrace: () => {},
        traceRefreshing: false,
        childTurns: [],
        childLoading: false,
        onRefreshChildEvents: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(panelHtml).toContain("MaintainerBot");
    expect(panelHtml).toContain("QABotRemote");
    expect(panelHtml).toContain("×12");
    expect(panelHtml).toContain("跨 Hub 委派 12 轮");
    expect(panelHtml).not.toContain("委派 0 轮");
  });

  it("includes synced remote bots in both Delegation Flow Attribution and Sankey, and shows a calm footnote when remote traces are unavailable", () => {
    const syncedTrace = makeCrossHubThreeHopTrace({ count: 12, withRemoteTrace: true });

    const flow = computeDelegationFlowAttribution(syncedTrace, "gross");
    expect(flow.hasDelegationHierarchy).toBe(true);
    expect(flow.maxDepth).toBe(2);
    expect(flow.nodes).toHaveLength(3);

    const [l0, l1, l2] = flow.nodes;
    expect(l0!.depth).toBe(0);
    expect(l1!.depth).toBe(1);
    expect(l1!.isRemote).toBe(true);
    expect(l2!.depth).toBe(2);
    expect(l2!.isRemote).toBe(true);
    // Exact subtree rollup: L0 subtree == L0 own + L1 subtree; L1 subtree == L1 own + L2 own
    expect(l2!.delegatedSubtreeValue).toBe(0);
    expect(l1!.delegatedSubtreeValue).toBe(l2!.ownValue);
    expect(l1!.subtreeValue).toBe(l1!.ownValue + l2!.ownValue);
    expect(l0!.delegatedSubtreeValue).toBe(l1!.subtreeValue);
    expect(l0!.subtreeValue).toBe(flow.totalValue);
    // Root bot is NOT falsely 100%!
    expect(l0!.ownShare).toBeLessThan(0.5);

    const sankey = computeTokenSankeyLayout(syncedTrace, "gross");
    expect(sankey.totalValue).toBe(computeTokenSankeyFlowTotal(syncedTrace, "gross"));
    const sankeyBotNodes = sankey.nodes.filter((n) => n.layer === 1);
    expect(sankeyBotNodes).toHaveLength(3);
    expect(sankeyBotNodes.some((n) => n.isRemote && n.label.includes("MaintainerBot"))).toBe(true);
    expect(sankeyBotNodes.some((n) => n.isRemote && n.label.includes("QABotRemote"))).toBe(true);

    // Offline / unconfigured peer graceful degradation
    const offlineTrace = makeCrossHubThreeHopTrace({ count: 10, withRemoteTrace: false });
    const offlineSankey = computeTokenSankeyLayout(offlineTrace, "gross");
    expect(offlineSankey.unsyncedExternalCount).toBe(10);

    const offlineHtml = renderToStaticMarkup(
      createElement(TokenFinOpsSankey, {
        trace: offlineTrace,
        metric: "gross",
        mode: "expanded",
        defaultView: "sankey",
        selectedBotId: "bot_local_1",
        onSelectBot: () => {},
      }),
    );
    expect(offlineHtml).toContain("finops-unsynced-footnote");
    expect(offlineHtml).toContain("另有 10 项跨 Hub 委派暂未同步远端 Token");
  });

  it("guarantees zero label-over-bar overlap, zero thick black selected stroke, and minimum visible ribbon height in TokenFinOpsSankey (1-bot and 3-hop)", () => {
    const threeHopTrace = makeIntraHubThreeHopTrace();
    const singleBotTrace: TaskTraceResponse = {
      ...threeHopTrace,
      summary: { ...threeHopTrace.summary, botCount: 1, sessionCount: 1, delegationCount: 0, tokens: makeQuadrant(10_000_000, 9_650_000, 45_000) },
      bots: [{ ...threeHopTrace.bots[0]!, tokens: makeQuadrant(10_000_000, 9_650_000, 45_000) }],
      edges: [],
    };

    for (const sample of [singleBotTrace, threeHopTrace]) {
      const layout = computeTokenSankeyLayout(sample, "gross");
      const rootNode = layout.nodes.find((n) => n.layer === 0)!;
      const botNodes = layout.nodes.filter((n) => n.layer === 1);
      const bucketNodes = layout.nodes.filter((n) => n.layer === 2);

      // Root label strictly LEFT of Root bar with >= 10px clearance
      expect(rootNode.labelAnchor).toBe("end");
      expect(rootNode.x - rootNode.labelX).toBeGreaterThanOrEqual(SANKEY_LABEL_BAR_CLEARANCE);

      // Every Bot label strictly RIGHT of Bot bar AND strictly LEFT of Bucket bar
      for (const b of botNodes) {
        expect(b.labelAnchor).toBe("start");
        expect(b.labelX - (b.x + b.width)).toBeGreaterThanOrEqual(SANKEY_LABEL_BAR_CLEARANCE);
        expect(b.labelBoxX).toBeGreaterThan(b.x + b.width);
        expect(b.labelBoxX + b.labelBoxWidth).toBeLessThan(bucketNodes[0]!.x);
      }

      // Every Bucket label strictly RIGHT of Bucket bar with >= 10px clearance
      for (const bucket of bucketNodes) {
        expect(bucket.labelAnchor).toBe("start");
        expect(bucket.labelX - (bucket.x + bucket.width)).toBeGreaterThanOrEqual(
          SANKEY_LABEL_BAR_CLEARANCE,
        );
      }

      // Even at 96.5% cache hit rate, every positive ribbon stays >= 3px visible on both ends
      for (const link of layout.links) {
        expect(link.sourceThickness).toBeGreaterThanOrEqual(SANKEY_MIN_VISIBLE_RIBBON_PX - 0.01);
        expect(link.targetThickness).toBeGreaterThanOrEqual(SANKEY_MIN_VISIBLE_RIBBON_PX - 0.01);
      }
    }

    // Rendered Sankey markup must NOT draw a harsh solid black stroke on selected bar
    const sankeyHtml = renderToStaticMarkup(
      createElement(TokenFinOpsSankey, {
        trace: singleBotTrace,
        metric: "gross",
        mode: "expanded",
        defaultView: "sankey",
        selectedBotId: "bot_1",
        onSelectBot: () => {},
      }),
    );
    expect(sankeyHtml).toContain("finops-mode-switcher");
    expect(sankeyHtml).toContain("链路归因");
    expect(sankeyHtml).toContain("成本结构桑基");
    expect(sankeyHtml).not.toContain('stroke="var(--text-primary)"');

    // Rendered Flow Attribution mode shows L0 -> L1 -> L2 own vs subtree breakdown
    const flowHtml = renderToStaticMarkup(
      createElement(TokenFinOpsSankey, {
        trace: threeHopTrace,
        metric: "gross",
        mode: "expanded",
        defaultView: "flow",
        selectedBotId: "bot_2",
        onSelectBot: () => {},
      }),
    );
    expect(flowHtml).toContain("finops-flow-attribution");
    expect(flowHtml).toContain("L0");
    expect(flowHtml).toContain("L1");
    expect(flowHtml).toContain("L2");
    expect(flowHtml).toContain("含下游");

    // TaskCollaborationGraph renders machine pills on nodes
    const graphHtml = renderToStaticMarkup(
      createElement(TaskCollaborationGraph, {
        trace: threeHopTrace,
        activeSessionId: "sess_hop1",
        selectedBotId: "bot_2",
        metric: "gross",
        mode: "expanded",
        onSelectBot: () => {},
      }),
    );
    expect(graphHtml).toContain("L0 根发起");
    expect(graphHtml).toContain("L1 · 1跳");
    expect(graphHtml).toContain("L2 · 2跳");
    expect(graphHtml).toContain("macOS Studio");
    expect(graphHtml).toContain("Ubuntu DevBox");
  });
});
