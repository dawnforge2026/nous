import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildWorkstreamPrefillFromSession, type CronJobRecord, type SessionSummary } from "./lib/api.js";
import { getSessionDerivedStateMeta } from "./lib/rollover-chains.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  resolveSessionPlanHeaderState,
  SessionPlanBar,
  summarizeSessionPlan,
} from "./components/SessionPlanBar.js";
import { SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";
import {
  filterCronJobsByScope,
  formatObservatoryCronDisplay,
} from "./views/ObservatoryView.js";
import { WorkstreamArchiveTab } from "./views/workstream/WorkstreamArchiveTab.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_demo_001",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Release Coordination",
    provider: "mock-acp",
    model: "mock-model",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 1000,
    totalCachedTokens: 200,
    totalOutputTokens: 400,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  };
}

describe("Wave A3 Web UX: Derived State Pills, Wakeup Plan Bar, Rollover Progress, Cron Split & Workstream Upgrade", () => {
  it("SessionPlanBar renders cyan waiting_wakeup bar with quick actions instead of orange incomplete label", () => {
    const nowMs = Date.UTC(2026, 11, 27, 10, 0, 0);
    const runAt = nowMs + 5 * 60_000;
    const partialPlan = {
      entries: [
        { content: "Trigger CI workflow", status: "completed" as const, priority: "high" as const },
        { content: "Verify CI results", status: "pending" as const, priority: "high" as const },
      ],
      turnIndex: 2,
      updatedAt: nowMs,
    };

    const summary = summarizeSessionPlan(partialPlan, "idle")!;
    const header = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "waiting_wakeup",
      nextWakeupAt: runAt,
      nowMs,
    });
    expect(header.mode).toBe("waiting_wakeup");
    expect(header.label).toContain("等待定时唤醒");
    expect(header.label).toContain("5分钟后");

    const htmlWithPlan = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: partialPlan,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_wakeup",
        pendingWakeup: { id: "wkp_1", name: "Check CI", runAt, count: 1 },
        onTriggerWakeupNow: () => undefined,
        onCancelWakeup: () => undefined,
        nowMs,
      }),
    );
    expect(htmlWithPlan).toContain('data-state="waiting_wakeup"');
    expect(htmlWithPlan).toContain("等待定时唤醒");
    expect(htmlWithPlan).toContain("立即唤醒");
    expect(htmlWithPlan).toContain("取消唤醒");
    expect(htmlWithPlan).not.toContain("未完成");

    // Standalone wakeup bar even without a micro-plan
    const htmlNoPlan = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: null,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_wakeup",
        pendingWakeup: { id: "wkp_1", name: "Poll deploy", runAt, count: 2 },
        onTriggerWakeupNow: () => undefined,
        onCancelWakeup: () => undefined,
        nowMs,
      }),
    );
    expect(htmlNoPlan).toContain('data-state="waiting_wakeup"');
    expect(htmlNoPlan).toContain("Poll deploy");
    expect(htmlNoPlan).toContain("共 2 项");
    expect(htmlNoPlan).toContain("立即唤醒");
    expect(htmlNoPlan).toContain("取消唤醒");
  });

  it("SessionPlanBar preserves continuous Rollover progress (e.g. 总进度 3/6) and renders prior completed summary", () => {
    const carriedPlan = {
      entries: [
        { content: "Build Inspector Schedule pane", status: "in_progress" as const, priority: "high" as const },
        { content: "Update ObservatoryView", status: "pending" as const, priority: "medium" as const },
        { content: "Run full vitest suite", status: "pending" as const, priority: "medium" as const },
      ],
      priorCompletedCount: 3,
      priorCompletedSummaries: [
        "Define protocol schemas",
        "Implement derived session state",
        "Add Hub API filters",
      ],
      turnIndex: 0,
      updatedAt: 1000,
    };

    const summary = summarizeSessionPlan(carriedPlan, "running")!;
    expect(summary.completed).toBe(3);
    expect(summary.total).toBe(6);
    expect(summary.badgeText).toBe("3/6");

    const html = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: carriedPlan,
        sessionStatus: "running",
        defaultExpanded: true,
      }),
    );
    expect(html).toContain("总进度 3/6");
    expect(html).toContain("前序章节已完成 3 步");
    expect(html).toContain("Implement derived session state");
  });

  it("SidebarSessionRow renders derived state pills for needs_you, waiting_wakeup, waiting_delegation, running", () => {
    const states = [
      { derivedState: "needs_you" as const, expected: "待你处理" },
      { derivedState: "waiting_wakeup" as const, expected: "等待唤醒" },
      { derivedState: "waiting_delegation" as const, expected: "等待委派" },
      { derivedState: "running" as const, expected: "运行中" },
    ];

    for (const item of states) {
      const sess = makeSession({ derivedState: item.derivedState });
      const html = renderToStaticMarkup(
        createElement(SidebarSessionRow, {
          chain: {
            logicalLaneId: sess.id,
            rolloverCount: 0,
            generationIndex: 1,
            latest: sess,
            segments: [sess],
            segmentCount: 1,
            allIds: [sess.id],
            rootId: sess.id,
          },
          section: "bot",
          active: false,
          isRenaming: false,
          renameDraft: "",
          onChangeRenameDraft: () => undefined,
          onStartRename: () => undefined,
          onCancelRename: () => undefined,
          onCommitRename: async () => undefined,
          onNavigate: () => undefined,
          onTogglePin: async () => undefined,
          onArchive: async () => undefined,
          onDelete: async () => undefined,
        }),
      );
      expect(html).toContain(`data-derived-state="${item.derivedState}"`);
      expect(html).toContain(item.expected);
    }

    expect(getSessionDerivedStateMeta("idle").showPillInSidebar).toBe(false);
  });

  it("ObservatoryView cron helpers default to recurring jobs and format once wakeups accurately without UTC/Paused", () => {
    const recurringJob: CronJobRecord = {
      id: "cron_daily",
      name: "Daily Standup",
      scheduleMode: "recurring",
      cronExpr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      kind: "turn",
      botId: "bot_1",
      enabled: true,
      createdAt: 1_700_000_000_000,
    };
    const activeOnceJob: CronJobRecord = {
      id: "wkp_active",
      name: "Check CI",
      scheduleMode: "once",
      cronExpr: "",
      runAt: 1_798_300_000_000,
      firedAt: null,
      kind: "turn",
      botId: "bot_1",
      sessionId: "sess_1",
      enabled: true,
      createdAt: 1_700_000_000_000,
    };
    const firedOnceJob: CronJobRecord = {
      ...activeOnceJob,
      id: "wkp_fired",
      enabled: false,
      firedAt: 1_798_300_005_000,
    };

    const allJobs = [recurringJob, activeOnceJob, firedOnceJob];
    expect(filterCronJobsByScope(allJobs, "recurring").map((j) => j.id)).toEqual(["cron_daily"]);
    expect(filterCronJobsByScope(allJobs, "once").map((j) => j.id)).toEqual(["wkp_active"]);
    expect(filterCronJobsByScope(allJobs, "all").map((j) => j.id)).toEqual([
      "cron_daily",
      "wkp_active",
    ]);

    const onceMeta = formatObservatoryCronDisplay(activeOnceJob);
    expect(onceMeta.isOnce).toBe(true);
    expect(onceMeta.scheduleBadge).toMatch(/^一次性唤醒 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(onceMeta.specBadge).toBeNull();
    expect(onceMeta.statusLabel).toBe("待触发");
    expect(onceMeta.statusLabel).not.toBe("已暂停");

    const firedMeta = formatObservatoryCronDisplay(firedOnceJob);
    expect(firedMeta.statusLabel).toBe("已触发");
  });

  it("buildWorkstreamPrefillFromSession pre-fills title, plan summary, coordinatorBotId, and worktree/branch metadata", () => {
    const prefill = buildWorkstreamPrefillFromSession(
      makeSession({
        title: "Refactor Auth Gateway",
        botId: "bot_coord",
        branchName: "feat/auth-gateway",
        worktreePath: "/workspace/wt-auth",
        latestPlan: {
          entries: [
            { content: "Audit token signing", status: "completed", priority: "high" },
            { content: "Add refresh endpoint", status: "in_progress", priority: "high" },
          ],
          turnIndex: 2,
          updatedAt: 1_700_000_000_000,
        },
      }),
    );

    expect(prefill.title).toBe("Refactor Auth Gateway");
    expect(prefill.coordinatorBotId).toBe("bot_coord");
    expect(prefill.briefMd).toContain("Audit token signing");
    expect(prefill.briefMd).toContain("feat/auth-gateway");
    expect(prefill.briefMd).toContain("/workspace/wt-auth");
  });

  it("WorkstreamArchiveTab renders Archive Leak-Guard counts and cancelPendingWakeups checkbox", () => {
    const workstream = {
      id: "ws_demo",
      title: "Release Wave A3",
      status: "active" as const,
      phase: "verifying" as const,
      briefMd: "Brief content",
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_060_000,
    };
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(WorkstreamArchiveTab, {
          hubUrl: "http://127.0.0.1:4317",
          workstream,
          worktrees: [],
          nodes: [],
          theme: "light",
          archivePreview: {
            workstream,
            activeSessionCount: 2,
            runningSessionCount: 0,
            totalSessionCount: 2,
            pendingWakeupsCount: 3,
            pendingDecisionsCount: 1,
            activeDelegationsCount: 2,
            worktrees: [],
            suggestedClosureSummary: "## Summary",
          },
          loadingPreview: false,
          previewError: null,
          selectedRemoveIds: new Set<string>(),
          confirmedForceIds: new Set<string>(),
          reopening: false,
          onToggleRemoveWorktree: () => undefined,
          onSelectAllSafeWorktrees: () => undefined,
          onRefreshPreview: () => undefined,
          onReopen: () => undefined,
          onArchived: async () => undefined,
          onDeleted: () => undefined,
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(html).toContain('data-testid="workstream-archive-leak-guard"');
    expect(html).toContain("未触发唤醒：3");
    expect(html).toContain("待回答决策卡：1");
    expect(html).toContain("活跃委派子会话：2");
    expect(html).toContain('data-testid="workstream-archive-cancel-wakeups-checkbox"');
    expect(html).toContain("归档时同时取消 3 个尚未触发的定时唤醒");
  });
});
