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

  it("computes deterministic federation domain frame layouts and dashed edges in compact and expanded modes", () => {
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
    expect(compact.federationDomains).toHaveLength(1);
    expect(compact.federationDomains[0]!.targetHubLabel).toBe("Maintainer Hub");
    expect(compact.externalNodes).toHaveLength(2);
    expect(compact.federationEdges).toHaveLength(1);
    expect(compact.federationEdges[0]!.delegationCount).toBe(2);
    expect(compact.federationDomains[0]!.y).toBeGreaterThan(
      compact.hosts[0]!.y + compact.hosts[0]!.height,
    );

    const expanded = computeCollaborationGraphLayout(trace, "expanded", 720);
    expect(expanded.federationDomains).toHaveLength(1);
    expect(expanded.externalNodes).toHaveLength(2);
    // In expanded mode with 2 external nodes, cards sit side-by-side on the same row
    expect(expanded.externalNodes[0]!.y).toBe(expanded.externalNodes[1]!.y);
    expect(expanded.externalNodes[1]!.x).toBeGreaterThan(
      expanded.externalNodes[0]!.x + expanded.externalNodes[0]!.width,
    );
  });

  it("renders dashed federation domain frame, external session cards with status/steps/branch/PR/safe jump links, and inspector header badge", () => {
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

    // Dashed federation domain frames & headers
    expect(graphHtml).toContain("nous-trace-federation-domain");
    expect(graphHtml).toContain("1.5px dashed #d97706");
    expect(graphHtml).toContain("联邦外部域 · Maintainer Hub");
    expect(graphHtml).toContain("联邦外部域 · Sandbox Hub");
    expect(graphHtml).toContain('data-edge-kind="federation"');

    // External card details: bot names, titles, statuses, step counts, branch & PR chips
    expect(graphHtml).toContain("MaintainerBot");
    expect(graphHtml).toContain("Build federation tracking");
    expect(graphHtml).toContain("运行中");
    expect(graphHtml).toContain("7 步");
    expect(graphHtml).toContain("feat/cross-hub-federation-delegation");

    expect(graphHtml).toContain("ReviewBot");
    expect(graphHtml).toContain("Audit security invariants");
    expect(graphHtml).toContain("已完成");
    expect(graphHtml).toContain("14 步");
    expect(graphHtml).toContain("PR #42");

    expect(graphHtml).toContain("CanaryBot");
    expect(graphHtml).toContain("失败");
    expect(graphHtml).toContain("3 步");

    // Safe jump link rendered; unsafe javascript: URL never rendered
    expect(graphHtml).toContain("打开远端会话");
    expect(graphHtml).toContain("https://maintainer.example.com/#/session/sess_remote_1");
    expect(graphHtml).not.toContain("javascript:alert");

    // InspectorCollaborationPanel shows header federation pill & renders graph cleanly
    const panelHtml = renderToStaticMarkup(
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
    expect(panelHtml).toContain("联邦 3 · 1 运行中");
    expect(panelHtml).toContain("联邦外部域 · Maintainer Hub");
  });
});
