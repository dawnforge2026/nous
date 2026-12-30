import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  ExternalDelegationRecord,
  TaskTraceResponse,
  TokenQuadrant,
} from "./lib/api.js";
import {
  computeCollaborationGraphLayout,
  formatExternalPrChipLabel,
  getExternalDelegationStatusMeta,
  isSafeExternalHttpUrl,
  resolveRemoteSessionOpenUrl,
  TaskCollaborationGraph,
} from "./components/TaskCollaborationGraph.js";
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

function makeFederatedTrace(externalDelegations: ExternalDelegationRecord[]): TaskTraceResponse {
  const q = makeQuadrant(120_000, 80_000, 12_000);
  return {
    rootSessionId: "sess_coord_1",
    generatedAt: 1_760_000_500_000,
    summary: {
      botCount: 1,
      sessionCount: 1,
      delegationCount: 0,
      rolloverCount: 0,
      stepCount: 15,
      llmMs: 22_000,
      toolMs: 8_000,
      approvalWaitMs: 0,
      tokens: q,
    },
    bots: [
      {
        botId: "bot_coord",
        name: "Coordinator",
        nodeId: "node-local",
        nodeName: "Primary Host",
        status: "idle",
        sessionCount: 1,
        rolloverCount: 0,
        stepCount: 15,
        llmMs: 22_000,
        toolMs: 8_000,
        approvalWaitMs: 0,
        peakContextTokens: 64_000,
        contextWindowTokens: 200_000,
        tokens: q,
        sessions: [
          {
            sessionId: "sess_coord_1",
            botId: "bot_coord",
            nodeId: "node-local",
            parentSessionId: null,
            rootSessionId: "sess_coord_1",
            logicalLaneId: "sess_coord_1",
            edgeKind: "root",
            generationIndex: 1,
            title: "Wave B4 Cross-Hub Coordinator",
            status: "idle",
            provider: "codex-acp",
            model: "gpt-5.4",
            turnCount: 2,
            stepCount: 15,
            peakContextTokens: 64_000,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            tokens: q,
            llmMs: 22_000,
            toolMs: 8_000,
            approvalWaitMs: 0,
            createdAt: 1_760_000_000_000,
            updatedAt: 1_760_000_400_000,
          },
        ],
      },
    ],
    edges: [],
    anomalies: [],
    externalDelegations,
  };
}

describe("@nous/web Wave B4: TaskCollaborationGraph Federation Domain Frame & External Cards", () => {
  it("validates safe http(s) remote jump URLs and rejects unsafe schemes or embedded credentials", () => {
    expect(isSafeExternalHttpUrl("https://maintainer.example.com")).toBe(true);
    expect(isSafeExternalHttpUrl("http://127.0.0.1:8788")).toBe(true);
    expect(isSafeExternalHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalHttpUrl("https://admin:secret@maintainer.example.com")).toBe(false);

    expect(
      resolveRemoteSessionOpenUrl({
        remoteHubUrl: "https://maintainer.example.com",
        remoteSessionId: "sess_remote_1",
      }),
    ).toBe("https://maintainer.example.com/#/session/sess_remote_1");

    expect(
      resolveRemoteSessionOpenUrl({
        remoteHubUrl: "https://maintainer.example.com/#/session/sess_custom",
        remoteSessionId: "sess_remote_1",
      }),
    ).toBe("https://maintainer.example.com/#/session/sess_custom");

    expect(
      resolveRemoteSessionOpenUrl({
        remoteHubUrl: "javascript:alert(1)",
        remoteSessionId: "sess_remote_1",
      }),
    ).toBeNull();

    expect(formatExternalPrChipLabel("https://github.com/example/nous/pull/42")).toBe("PR #42");
    expect(getExternalDelegationStatusMeta("running").label).toBe("运行中");
    expect(getExternalDelegationStatusMeta("completed").label).toBe("已完成");
    expect(getExternalDelegationStatusMeta("failed").label).toBe("失败");
  });

  it("computes deterministic layered federated Bot nodes and dashed federation edges in compact and expanded modes", () => {
    const delegations: ExternalDelegationRecord[] = [
      {
        id: "extdel_1",
        parentSessionId: "sess_coord_1",
        rootSessionId: "sess_coord_1",
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "sess_remote_1",
        remoteHubUrl: "https://maintainer.example.com",
        title: "Ship Wave B4 backend",
        branchName: "feat/cross-hub-federation-delegation",
        status: "running",
        stepCount: 7,
        summary: "Running hub tests",
        prUrl: null,
        wakeParentOnComplete: true,
        createdAt: 1_760_000_100_000,
        updatedAt: 1_760_000_200_000,
      },
      {
        id: "extdel_2",
        parentSessionId: "sess_coord_1",
        rootSessionId: "sess_coord_1",
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "ReleaseBot",
        remoteSessionId: "sess_remote_2",
        remoteHubUrl: "https://maintainer.example.com",
        title: "Verify release docs",
        branchName: "docs/federation",
        status: "completed",
        stepCount: 14,
        summary: "PR created and checks passed",
        prUrl: "https://github.com/example/nous/pull/42",
        wakeParentOnComplete: true,
        createdAt: 1_760_000_120_000,
        updatedAt: 1_760_000_300_000,
        completedAt: 1_760_000_300_000,
      },
    ];
    const trace = makeFederatedTrace(delegations);

    const compact = computeCollaborationGraphLayout(trace, "compact", 360);
    expect(compact.layers.map((l) => l.depth)).toEqual([0, 1]);
    expect(compact.federatedGroups).toHaveLength(2);
    const compactFedNodes = compact.nodes.filter((n) => n.kind === "federated");
    const compactFedEdges = compact.edges.filter((e) => e.edgeKind === "federation");
    expect(compactFedNodes).toHaveLength(2);
    expect(compactFedEdges).toHaveLength(2);
    const compactRoot = compact.nodes.find((n) => n.kind === "local")!;
    for (const fn of compactFedNodes) {
      expect(fn.y).toBeGreaterThan(compactRoot.y + compactRoot.height);
    }

    const expanded = computeCollaborationGraphLayout(trace, "expanded", 720);
    expect(expanded.layers.map((l) => l.depth)).toEqual([0, 1]);
    const expRoot = expanded.nodes.find((n) => n.kind === "local")!;
    const expFedNodes = expanded.nodes.filter((n) => n.kind === "federated");
    expect(expFedNodes).toHaveLength(2);
    // In expanded mode, federated L1 bots sit in the L1 column right of L0 Root
    for (const fn of expFedNodes) {
      expect(fn.x).toBeGreaterThan(expRoot.x + expRoot.width);
    }
    expect(expFedNodes[0]!.x).toBe(expFedNodes[1]!.x);
    expect(expFedNodes[1]!.y).toBeGreaterThan(expFedNodes[0]!.y + expFedNodes[0]!.height);
  });

  it("renders aggregated federated Bot cards with hub pills, statuses, step counts, and inspector header badge", () => {
    const delegations: ExternalDelegationRecord[] = [
      {
        id: "extdel_run",
        parentSessionId: "sess_coord_1",
        rootSessionId: "sess_coord_1",
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "sess_remote_1",
        remoteHubUrl: "https://maintainer.example.com",
        title: "Build federation tracking",
        branchName: "feat/cross-hub-federation-delegation",
        status: "running",
        stepCount: 7,
        summary: "Executing unit tests",
        prUrl: null,
        wakeParentOnComplete: true,
        createdAt: 1_760_000_100_000,
        updatedAt: 1_760_000_200_000,
      },
      {
        id: "extdel_done",
        parentSessionId: "sess_coord_1",
        rootSessionId: "sess_coord_1",
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "ReviewBot",
        remoteSessionId: "sess_remote_2",
        remoteHubUrl: "https://maintainer.example.com",
        title: "Audit security invariants",
        branchName: "fix/audit",
        status: "completed",
        stepCount: 14,
        summary: "Zero issues found",
        prUrl: "https://github.com/example/nous/pull/42",
        wakeParentOnComplete: true,
        createdAt: 1_760_000_110_000,
        updatedAt: 1_760_000_250_000,
        completedAt: 1_760_000_250_000,
      },
      {
        id: "extdel_fail",
        parentSessionId: "sess_coord_1",
        rootSessionId: "sess_coord_1",
        targetHubLabel: "Sandbox Hub",
        targetBotName: "CanaryBot",
        remoteSessionId: "sess_remote_3",
        // Unsafe URL must never produce a clickable jump link
        remoteHubUrl: "javascript:alert(1)",
        title: "Run canary check",
        status: "failed",
        stepCount: 3,
        summary: "Build exited with code 1",
        wakeParentOnComplete: true,
        createdAt: 1_760_000_120_000,
        updatedAt: 1_760_000_260_000,
        completedAt: 1_760_000_260_000,
      },
    ];

    const trace = makeFederatedTrace(delegations);
    const graphHtml = renderToStaticMarkup(
      createElement(TaskCollaborationGraph, {
        trace,
        activeSessionId: "sess_coord_1",
        selectedBotId: "bot_coord",
        metric: "gross",
        mode: "compact",
        onSelectBot: () => {},
      }),
    );

    // Aggregated federated Bot cards & hub pills + federation edges
    expect(graphHtml).toContain("nous-trace-external-node");
    expect(graphHtml).toContain('data-node-kind="federated"');
    expect(graphHtml).toContain("Maintainer Hub");
    expect(graphHtml).toContain("Sandbox Hub");
    expect(graphHtml).toContain('data-edge-kind="federation"');

    // Federated bot names, statuses, step counts
    expect(graphHtml).toContain("MaintainerBot");
    expect(graphHtml).toContain("运行中");
    expect(graphHtml).toContain("7 步");

    expect(graphHtml).toContain("ReviewBot");
    expect(graphHtml).toContain("已完成");
    expect(graphHtml).toContain("14 步");

    expect(graphHtml).toContain("CanaryBot");
    expect(graphHtml).toContain("失败");
    expect(graphHtml).toContain("3 步");

    // Unsafe javascript: URL never rendered
    expect(graphHtml).not.toContain("javascript:alert");

    // InspectorCollaborationPanel shows header federation pill, narrow subtabs (defaulting to stream), and renders topology graph cleanly
    const defaultPanelHtml = renderToStaticMarkup(
      createElement(InspectorCollaborationPanel, {
        trace,
        maximized: false,
        theme: "light",
        activeSessionId: "sess_coord_1",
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
    expect(defaultPanelHtml).toContain("联邦 3 · 1 运行中");
    expect(defaultPanelHtml).toContain('data-testid="collab-narrow-subtabs"');
    expect(defaultPanelHtml).toContain('data-testid="collab-panel-stream"');

    const topoPanelHtml = renderToStaticMarkup(
      createElement(InspectorCollaborationPanel, {
        trace,
        maximized: false,
        theme: "light",
        activeSessionId: "sess_coord_1",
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
        defaultNarrowSubTab: "topology",
      }),
    );
    expect(topoPanelHtml).toContain("联邦 3 · 1 运行中");
    expect(topoPanelHtml).toContain("Maintainer Hub");
    expect(topoPanelHtml).toContain("Sandbox Hub");
  });
});
