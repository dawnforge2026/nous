import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { InspectorCollaborationPanel } from "./components/inspector/InspectorCollaborationPanel.js";
import type { DelegationBatchView, ObservatoryOverview, TaskTraceResponse } from "./lib/api.js";
import { ObservatoryView } from "./views/ObservatoryView.js";

describe("Proactive AgentOps Web UI Components", () => {
  it("ObservatoryView renders Cost Budgets panel and estimatedCostUsd headline metric", () => {
    const overview: ObservatoryOverview = {
      generatedAt: Date.now(),
      tokens: {
        totalInput: 1_200_000,
        totalCached: 600_000,
        totalOutput: 150_000,
        cacheHitRatio: 0.5,
        uncachedInput: 600_000,
        weightedCostUnits: 2_000_000,
        estimatedCostUsd: 4.23,
      },
      sessions: { total: 2, byStatus: { idle: 2 } },
      jobs: { total: 4, byState: { succeeded: 4 } },
      drafts: { proposed: 0, applied: 0, rejected: 0 },
      toolStats: [],
      nodes: [],
      dailyUsage: [],
      byBot: [],
      recentRuns: [],
      toolLatencyByCategory: [],
    };

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(ObservatoryView, {
          hubUrl: "http://127.0.0.1:8787",
          overview,
          drafts: [],
          cronJobs: [],
          bots: [],
          onRefresh: () => undefined,
        }),
      ),
    );

    expect(html).toContain('data-testid="observatory-budgets-panel"');
    expect(html).toContain("预算与费用守卫");
    expect(html).toContain("$4.2300");
    expect(html).toContain('data-testid="observatory-budget-create-toggle"');
  });

  it("ObservatoryView renders hybrid cost display and coverage note when Hub pricing coverage is partial", () => {
    const overview: ObservatoryOverview = {
      generatedAt: Date.now(),
      filters: { range: "7d" },
      tokens: {
        totalInput: 3_020_000,
        totalCached: 2_010_000,
        totalOutput: 101_000,
        cacheHitRatio: 2_010_000 / 3_020_000,
        uncachedInput: 1_010_000,
        weightedCostUnits: 1_716_000,
        estimatedCostUsd: null,
        knownCostUsd: 5.1474,
        costCoverageRatio: 0.006,
        unpricedTokens: {
          uncachedInput: 1_000_000,
          cachedInput: 2_000_000,
          output: 100_000,
        },
        unpricedModels: ["custom-proxy-llm"],
      },
      sessions: { total: 5, byStatus: { idle: 5 } },
      jobs: { total: 5, byState: { succeeded: 5 } },
      drafts: { proposed: 0, applied: 0, rejected: 0 },
      toolStats: [],
      nodes: [],
      dailyUsage: [],
      byBot: [],
      recentRuns: [],
      toolLatencyByCategory: [],
    };

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(ObservatoryView, {
          hubUrl: "http://127.0.0.1:8787",
          overview,
          drafts: [],
          cronJobs: [],
          bots: [],
          onRefresh: () => undefined,
        }),
      ),
    );

    expect(html).toContain("混合估算费用");
    expect(html).toContain("~$10.25");
    expect(html).toContain('data-testid="observatory-usd-coverage-note"');
    expect(html).toContain("0.6%");
    expect(html).not.toContain(">$5.1474<");
  });

  it("InspectorCollaborationPanel renders active delegation batch progress card with Flush and Cancel controls", () => {
    const now = Date.now();
    const trace: TaskTraceResponse = {
      rootSessionId: "sess_root",
      generatedAt: now,
      summary: {
        botCount: 2,
        sessionCount: 3,
        delegationCount: 2,
        rolloverCount: 0,
        stepCount: 5,
        llmMs: 1000,
        toolMs: 500,
        approvalWaitMs: 0,
        tokens: {
          grossInput: 10000,
          cachedInput: 4000,
          uncachedInput: 6000,
          output: 2000,
          weightedCostUnits: 14400,
        },
      },
      bots: [
        {
          botId: "bot_coord",
          name: "Coordinator",
          nodeId: "node-1",
          status: "idle",
          sessionCount: 1,
          rolloverCount: 0,
          stepCount: 1,
          llmMs: 200,
          toolMs: 100,
          approvalWaitMs: 0,
          peakContextTokens: 5000,
          contextWindowTokens: 200000,
          tokens: {
            grossInput: 4000,
            cachedInput: 1000,
            uncachedInput: 3000,
            output: 500,
            weightedCostUnits: 5100,
          },
          sessions: [
            {
              sessionId: "sess_root",
              botId: "bot_coord",
              nodeId: "node-1",
              parentSessionId: null,
              rootSessionId: "sess_root",
              logicalLaneId: "sess_root",
              edgeKind: "root",
              generationIndex: 1,
              title: "Root task",
              status: "idle",
              provider: "claude-acp",
              model: "claude-sonnet-4-5",
              turnCount: 1,
              stepCount: 1,
              peakContextTokens: 5000,
              contextWindowTokens: 200000,
              rolledOverTo: null,
              tokens: {
                grossInput: 4000,
                cachedInput: 1000,
                uncachedInput: 3000,
                output: 500,
                weightedCostUnits: 5100,
              },
              llmMs: 200,
              toolMs: 100,
              approvalWaitMs: 0,
              createdAt: now - 5000,
              updatedAt: now,
            },
          ],
        },
      ],
      edges: [],
      anomalies: [],
      externalDelegations: [],
    };

    const batches: DelegationBatchView[] = [
      {
        id: "batch_demo123",
        parentSessionId: "sess_root",
        workstreamId: null,
        wakePolicy: "wait_all",
        status: "open",
        expectedCount: 3,
        completedCount: 2,
        expectedSessions: ["child_1", "child_2", "child_3"],
        completedSessions: ["child_1", "child_2"],
        children: [
          {
            sessionId: "child_1",
            botId: "bot_worker",
            botName: "Worker A",
            status: "idle",
            derivedState: "idle",
            completed: true,
            stepCount: 3,
            totalTokens: 2000,
            branchName: "feat/a",
            lastActivityAt: now,
          },
          {
            sessionId: "child_2",
            botId: "bot_worker",
            botName: "Worker B",
            status: "idle",
            derivedState: "idle",
            completed: true,
            stepCount: 2,
            totalTokens: 1500,
            branchName: "feat/b",
            lastActivityAt: now,
          },
          {
            sessionId: "child_3",
            botId: "bot_worker",
            botName: "Worker C",
            status: "running",
            derivedState: "running",
            completed: false,
            stepCount: 1,
            totalTokens: 800,
            branchName: "feat/c",
            lastActivityAt: now,
          },
        ],
        createdAt: now - 4000,
        updatedAt: now,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(InspectorCollaborationPanel, {
        trace,
        maximized: false,
        theme: "light",
        activeSessionId: "sess_root",
        metric: "uncached",
        onChangeMetric: () => undefined,
        selectedBot: trace.bots[0]!,
        selectedBotIndex: 0,
        selectedSession: trace.bots[0]!.sessions[0]!,
        onSelectBot: () => undefined,
        onSelectSession: () => undefined,
        onOpenSessionInMain: () => undefined,
        onRefreshTrace: () => undefined,
        traceRefreshing: false,
        delegationBatches: batches,
        onFlushDelegationBatch: () => undefined,
        onCancelDelegationBatch: () => undefined,
        childTurns: [],
        childLoading: false,
        onRefreshChildEvents: () => undefined,
        onOpenFile: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="delegation-batch-card"');
    expect(html).toContain("完成 2/3");
    expect(html).toContain('data-testid="delegation-batch-flush-btn"');
    expect(html).toContain("立即汇总唤醒 (Flush)");
    expect(html).toContain('data-testid="delegation-batch-cancel-btn"');
    expect(html).toContain("取消未完成子任务");
    expect(html).toContain("feat/a");
  });
});
