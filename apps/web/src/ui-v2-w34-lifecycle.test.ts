import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionPlanSnapshot, SessionSummary } from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import { getSessionDerivedStateMeta } from "./lib/rollover-chains.js";
import {
  clearSessionLaneUnseen,
  evaluateBackgroundTurnNotification,
  getSessionLaneUnseenStatus,
  markSessionLaneUnseen,
  resetSessionReadStateForTests,
  SESSION_READ_STATE_STORAGE_KEY,
  SUBSTANTIVE_BACKGROUND_TURN_MIN_MS,
} from "./lib/session-read-state.js";
import {
  resolveSessionPlanHeaderState,
  SessionPlanBar,
  summarizeSessionPlan,
} from "./components/SessionPlanBar.js";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import { PlanMiniBadge, SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w34_001",
    botId: "bot_1",
    nodeId: "node_1",
    logicalLaneId: "lane_w34_001",
    title: "UI 2.0 Lifecycle Polish",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "high",
    generation: 1,
    status: "idle",
    derivedState: "idle",
    turnCount: 2,
    totalInputTokens: 1200,
    totalCachedTokens: 300,
    totalOutputTokens: 500,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_030_000,
    ...overrides,
  };
}

function makePlan(): SessionPlanSnapshot {
  return {
    entries: [
      { content: "Implement backend derived state", status: "completed", priority: "high" },
      { content: "Wait for remote QA verification", status: "in_progress", activeForm: "等待远端 QA 验收", priority: "high" },
      { content: "Sync PR branch", status: "pending", priority: "medium" },
    ],
    turnIndex: 2,
    updatedAt: 1_700_000_030_000,
  };
}

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    ...(typeof prevWindow === "object" && prevWindow ? prevWindow : {}),
    localStorage: mockStorage,
  };
  return {
    store,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

describe("UI v2 Wave 3.4 — Session Lifecycle, Async Collaboration Waiting States & Task Completion Indicators", () => {
  let storageHandle: ReturnType<typeof installMemoryLocalStorage> | null = null;

  beforeEach(() => {
    storageHandle = installMemoryLocalStorage();
    resetSessionReadStateForTests({ clearStorage: true });
  });

  afterEach(() => {
    resetSessionReadStateForTests({ clearStorage: true });
    storageHandle?.restore();
    storageHandle = null;
  });

  // =========================================================================
  // 1. SessionPlanBar: waiting_delegation (with & without plan), error, calm paused
  // =========================================================================

  it("resolveSessionPlanHeaderState handles waiting_delegation, error, and calm paused modes with strict precedence", () => {
    const plan = makePlan();
    const summary = summarizeSessionPlan(plan, "idle")!;

    // 1. waiting_delegation outranks waiting_wakeup & error & paused when idle
    const delegHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "waiting_delegation",
      activeDelegationsCount: 2,
      activeDelegationTargets: ["qa-bot", "reviewer-bot"],
      nextWakeupAt: Date.now() + 60_000,
    });
    expect(delegHeader.mode).toBe("waiting_delegation");
    expect(delegHeader.isRunning).toBe(false);
    expect(delegHeader.label).toBe("协作进行中 · 等待 2 项委派（qa-bot、reviewer-bot） · 1/3");
    expect(delegHeader.stepPrefix).toBe("· 当前：");
    expect(delegHeader.stepText).toBe("等待远端 QA 验收");

    // Single target bot concise wording
    const singleTargetHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "waiting_delegation",
      activeDelegationsCount: 1,
      activeDelegationTargets: ["qa-bot"],
    });
    expect(singleTargetHeader.mode).toBe("waiting_delegation");
    expect(singleTargetHeader.label).toBe("协作进行中 · 等待 qa-bot 回报 · 1/3");

    // activeDelegationsCount > 0 triggers waiting_delegation even without explicit derivedState
    const implicitDelegHeader = resolveSessionPlanHeaderState(summary, "idle", {
      activeDelegationsCount: 1,
    });
    expect(implicitDelegHeader.mode).toBe("waiting_delegation");
    expect(implicitDelegHeader.label).toBe("协作进行中 · 等待 1 项委派 · 1/3");

    // 2. running still outranks waiting_delegation
    const runningHeader = resolveSessionPlanHeaderState(summary, "running", {
      derivedState: "waiting_delegation",
      activeDelegationsCount: 2,
    });
    expect(runningHeader.mode).toBe("running");

    // 3. error mode when derivedState === "error" or status === "interrupted_unknown"
    const errorDerived = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "error",
    });
    expect(errorDerived.mode).toBe("error");
    expect(errorDerived.label).toBe("执行异常 1/3");
    expect(errorDerived.stepPrefix).toBe("· 停在：");

    const errorStatus = resolveSessionPlanHeaderState(summary, "interrupted_unknown");
    expect(errorStatus.mode).toBe("error");

    // 4. calm paused mode when idle without error/delegation/wakeup
    const pausedHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "idle",
    });
    expect(pausedHeader.mode).toBe("paused");
    expect(pausedHeader.label).toBe("待继续 · 1/3");
    expect(pausedHeader.stepPrefix).toBe("· 下一步：");
    expect(pausedHeader.stepText).toBe("Wait for remote QA verification");
  });

  it("SessionPlanBar renders indigo waiting_delegation bar with and without plan, never orange incomplete", () => {
    const plan = makePlan();

    const withPlanHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_delegation",
        activeDelegationsCount: 1,
        activeDelegationTargets: ["qa-bot"],
        onOpenCollaborationInspector: () => undefined,
      }),
    );
    expect(withPlanHtml).toContain('data-state="waiting_delegation"');
    expect(withPlanHtml).toContain("协作进行中 · 等待 qa-bot 回报 · 1/3");
    expect(withPlanHtml).toContain('data-testid="planbar-open-collab-btn"');
    expect(withPlanHtml).toContain("查看协作");
    expect(withPlanHtml).toContain("#8b5cf6");
    expect(withPlanHtml).not.toContain("未完成");
    expect(withPlanHtml).not.toContain("--status-warn");

    // Standalone floating waiting_delegation bar when plan is null
    const standaloneHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: null,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_delegation",
        activeDelegationsCount: 2,
        activeDelegationTargets: ["qa-bot", "ops-bot"],
        onOpenCollaborationInspector: () => undefined,
      }),
    );
    expect(standaloneHtml).toContain('data-testid="session-plan-bar"');
    expect(standaloneHtml).toContain('data-state="waiting_delegation"');
    expect(standaloneHtml).toContain("协作进行中 · 等待 2 项委派（qa-bot、ops-bot）");
    expect(standaloneHtml).toContain('data-testid="planbar-open-collab-btn"');
    expect(standaloneHtml).toContain("查看协作");

    // Calm paused bar never uses alarming --status-warn orange
    const pausedHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan,
        sessionStatus: "idle",
        sessionDerivedState: "idle",
      }),
    );
    expect(pausedHtml).toContain('data-state="paused"');
    expect(pausedHtml).toContain("待继续 · 1/3");
    expect(pausedHtml).not.toContain("var(--status-warn)");
    expect(pausedHtml).not.toContain("未完成");

    // Error bar uses danger styling
    const errorHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan,
        sessionStatus: "idle",
        sessionDerivedState: "error",
      }),
    );
    expect(errorHtml).toContain('data-state="error"');
    expect(errorHtml).toContain("执行异常 1/3");
    expect(errorHtml).toContain("var(--status-danger)");
  });

  it("SessionPlanBar demotes stale unfinished plans (turnCount - turnIndex >= 2) to calm compact pill with 1-click dismiss while protecting active states", () => {
    const stalePlan: SessionPlanSnapshot = {
      entries: [
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "Step 2", status: "completed", priority: "high" },
        { content: "Step 3", status: "completed", priority: "medium" },
        { content: "Step 4", status: "completed", priority: "medium" },
        { content: "Forgotten step 5", status: "in_progress", priority: "high" },
      ],
      source: "acp",
      turnIndex: 2,
      updatedAt: Date.now(),
    };
    const summary = summarizeSessionPlan(stalePlan, "idle")!;

    // 1. Gap >= 2 -> stale mode (compact muted pill, no 待继续 / 下一步：)
    const staleHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "idle",
      sessionTurnCount: 4,
      planTurnIndex: 2,
    });
    expect(staleHeader).toEqual({
      mode: "stale",
      isRunning: false,
      label: "历史计划 · 4/5",
      stepPrefix: null,
      stepText: "",
    });

    // 2. Gap < 2 -> stays paused (待继续)
    const freshHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "idle",
      sessionTurnCount: 3,
      planTurnIndex: 2,
    });
    expect(freshHeader.mode).toBe("paused");
    expect(freshHeader.label).toBe("待继续 · 4/5");
    expect(freshHeader.stepPrefix).toBe("· 下一步：");

    // 3. Omitted sessionTurnCount -> backward-compatible paused mode
    const legacyHeader = resolveSessionPlanHeaderState(summary, "idle", {
      derivedState: "idle",
      planTurnIndex: 2,
    });
    expect(legacyHeader.mode).toBe("paused");
    expect(legacyHeader.label).toBe("待继续 · 4/5");

    // 4. Protected active/error/delegation/wakeup states NEVER demote to stale even with huge turn gap
    expect(
      resolveSessionPlanHeaderState(summary, "running", {
        sessionTurnCount: 10,
        planTurnIndex: 1,
      }).mode,
    ).toBe("running");
    expect(
      resolveSessionPlanHeaderState(summary, "idle", {
        derivedState: "waiting_delegation",
        activeDelegationsCount: 1,
        sessionTurnCount: 10,
        planTurnIndex: 1,
      }).mode,
    ).toBe("waiting_delegation");
    expect(
      resolveSessionPlanHeaderState(summary, "idle", {
        derivedState: "waiting_wakeup",
        nextWakeupAt: Date.now() + 60_000,
        sessionTurnCount: 10,
        planTurnIndex: 1,
      }).mode,
    ).toBe("waiting_wakeup");
    expect(
      resolveSessionPlanHeaderState(summary, "idle", {
        derivedState: "error",
        sessionTurnCount: 10,
        planTurnIndex: 1,
      }).mode,
    ).toBe("error");

    // 5. Collapsed stale pill markup: compact muted pill, no progress track, no 待继续, dismiss button present
    const onDismiss = () => undefined;
    const staleCollapsedHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: stalePlan,
        sessionStatus: "idle",
        sessionDerivedState: "idle",
        sessionTurnCount: 4,
        onDismissPlan: onDismiss,
      }),
    );
    expect(staleCollapsedHtml).toContain('data-state="stale"');
    expect(staleCollapsedHtml).toContain('data-compact-pill="true"');
    expect(staleCollapsedHtml).toContain('data-expanded="false"');
    expect(staleCollapsedHtml).toContain("nous-plan-pill-complete");
    expect(staleCollapsedHtml).toContain("历史计划 · 4/5");
    expect(staleCollapsedHtml).not.toContain("待继续");
    expect(staleCollapsedHtml).not.toContain("下一步：");
    expect(staleCollapsedHtml).not.toContain("nous-plan-progress-track");
    expect(staleCollapsedHtml).toContain('data-testid="planbar-dismiss-btn"');
    expect(staleCollapsedHtml).toContain('aria-label="清除计划"');

    // 6. Expanded stale plan still displays historical steps cleanly
    const staleExpandedHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: stalePlan,
        sessionStatus: "idle",
        sessionDerivedState: "idle",
        sessionTurnCount: 4,
        defaultExpanded: true,
        onDismissPlan: onDismiss,
      }),
    );
    expect(staleExpandedHtml).toContain('data-state="stale"');
    expect(staleExpandedHtml).toContain('data-expanded="true"');
    expect(staleExpandedHtml).toContain('data-compact-pill="false"');
    expect(staleExpandedHtml).toContain("Forgotten step 5");

    // 7. Fresh gap < 2 keeps 待继续 + progress track + dismiss button when onDismissPlan provided
    const freshHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: stalePlan,
        sessionStatus: "idle",
        sessionDerivedState: "idle",
        sessionTurnCount: 3,
        onDismissPlan: onDismiss,
      }),
    );
    expect(freshHtml).toContain('data-state="paused"');
    expect(freshHtml).toContain("待继续 · 4/5");
    expect(freshHtml).toContain("nous-plan-progress-track");
    expect(freshHtml).toContain('data-testid="planbar-dismiss-btn"');

    // 8. Idle complete plan also exposes dismiss button when onDismissPlan provided
    const donePlan: SessionPlanSnapshot = {
      entries: [{ content: "Done step", status: "completed", priority: "high" }],
      source: "acp",
      turnIndex: 1,
      updatedAt: Date.now(),
    };
    const doneHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: donePlan,
        sessionStatus: "idle",
        sessionTurnCount: 5,
        onDismissPlan: onDismiss,
      }),
    );
    expect(doneHtml).toContain('data-state="idle_complete"');
    expect(doneHtml).toContain('data-testid="planbar-dismiss-btn"');

    // 9. Dismiss button is NEVER rendered in running, waiting_delegation, waiting_wakeup, or when omitted
    for (const props of [
      { plan: stalePlan, sessionStatus: "running", sessionTurnCount: 5, onDismissPlan: onDismiss },
      {
        plan: stalePlan,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_delegation" as const,
        activeDelegationsCount: 1,
        sessionTurnCount: 5,
        onDismissPlan: onDismiss,
      },
      {
        plan: stalePlan,
        sessionStatus: "idle",
        sessionDerivedState: "waiting_wakeup" as const,
        pendingWakeup: { runAt: Date.now() + 60_000 },
        sessionTurnCount: 5,
        onDismissPlan: onDismiss,
      },
      { plan: stalePlan, sessionStatus: "idle", sessionTurnCount: 5 },
    ]) {
      const html = renderToStaticMarkup(createElement(SessionPlanBar, props));
      expect(html).not.toContain('data-testid="planbar-dismiss-btn"');
    }
  });

  // =========================================================================
  // 2. Sidebar & Header: waiting_delegation ("协作中") + PlanMiniBadge + Unread Badge
  // =========================================================================

  it("SidebarSessionRow & ConversationHeader render 协作中 pill, keep PlanMiniBadge visible, and show/clear green 已完成 unread badge", () => {
    expect(getSessionDerivedStateMeta("waiting_delegation")).toMatchObject({
      label: "协作中",
      shortLabel: "协作中",
      dotClass: "delegation",
      badgeClass: "ui-badge-delegation",
      showPillInSidebar: true,
    });

    const delegSess = makeSession({
      derivedState: "waiting_delegation",
      activeDelegationsCount: 2,
      activeDelegationTargets: ["qa-bot"],
      latestPlan: makePlan(),
    });

    // PlanMiniBadge stays visible during waiting_delegation
    const miniHtml = renderToStaticMarkup(createElement(PlanMiniBadge, { sess: delegSess }));
    expect(miniHtml).toContain("1/3");
    expect(miniHtml).toContain("ui-badge-delegation");

    // SidebarSessionRow shows 协作中 + 1/3 + tooltip
    const sidebarDelegHtml = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain: {
          logicalLaneId: delegSess.logicalLaneId!,
          rolloverCount: 0,
          generationIndex: 1,
          latest: delegSess,
          segments: [delegSess],
          segmentCount: 1,
          allIds: [delegSess.id],
          rootId: delegSess.id,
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
    expect(sidebarDelegHtml).toContain('data-derived-state="waiting_delegation"');
    expect(sidebarDelegHtml).toContain("协作中");
    expect(sidebarDelegHtml).toContain("1/3");
    expect(sidebarDelegHtml).toContain("协作进行中 · 等待 2 项委派回报");

    // ConversationHeader shows clickable 协作中 pill
    const headerHtml = renderToStaticMarkup(
      createElement(ConversationHeader, {
        session: delegSess,
        bot: null,
        node: null,
        project: null,
        activeStreamSessionId: delegSess.id,
        topBarLeftInset: 0,
        isMacOverlay: false,
        inspectorOpen: false,
        editingTitle: false,
        setEditingTitle: () => undefined,
        titleDraft: "",
        setTitleDraft: () => undefined,
        onSaveTitle: async () => undefined,
        linkedWorkstream: null,
        selectableWorkstreams: [],
        delegationChildCount: 0,
        workstreamModalOpen: false,
        setWorkstreamModalOpen: () => undefined,
        wsDraftId: "",
        setWsDraftId: () => undefined,
        wsDraftStageTag: "",
        setWsDraftStageTag: () => undefined,
        wsDraftContextMode: "standard",
        setWsDraftContextMode: () => undefined,
        wsIncludeSubtree: false,
        setWsIncludeSubtree: () => undefined,
        savingWsLink: false,
        onOpenWorkstreamModal: () => undefined,
        onSaveWorkstreamLink: async () => undefined,
        onDetachWorkstream: async () => undefined,
        contextWaterLevel: { pct: 10, level: "normal", peak: 20_000, window: 200_000, unknown: false },
        rolloverChainInfo: {
          segments: [delegSess],
          currentIdx: 0,
          latestSegment: delegSess,
          isViewingOlderSegment: false,
          targetLatestSessionId: null,
        },
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
        onOpenInspector: () => undefined,
      }),
    );
    expect(headerHtml).toContain('data-testid="header-derived-state-pill"');
    expect(headerHtml).toContain('data-derived-state="waiting_delegation"');
    expect(headerHtml).toContain("协作中");
    expect(headerHtml).toContain("cursor:pointer");

    // Unseen completed badge on idle non-active session row
    const idleSess = makeSession({ id: "sess_done_1", logicalLaneId: "lane_done_1", derivedState: "idle" });
    markSessionLaneUnseen("lane_done_1", "completed", "sess_done_1");

    const renderIdleRow = (active: boolean) =>
      renderToStaticMarkup(
        createElement(SidebarSessionRow, {
          chain: {
            logicalLaneId: "lane_done_1",
            rolloverCount: 0,
            generationIndex: 1,
            latest: idleSess,
            segments: [idleSess],
            segmentCount: 1,
            allIds: [idleSess.id],
            rootId: idleSess.id,
          },
          section: "bot",
          active,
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

    const unreadHtml = renderIdleRow(false);
    expect(unreadHtml).toContain('data-testid="sidebar-completed-unread-badge"');
    expect(unreadHtml).toContain("已完成");
    expect(unreadHtml).toContain("status-dot online");

    // Active row suppresses unread badge
    const activeHtml = renderIdleRow(true);
    expect(activeHtml).not.toContain('data-testid="sidebar-completed-unread-badge"');

    // Clearing unseen status removes unread badge on non-active row too
    clearSessionLaneUnseen(["lane_done_1", "sess_done_1"]);
    const clearedHtml = renderIdleRow(false);
    expect(clearedHtml).not.toContain('data-testid="sidebar-completed-unread-badge"');
  });

  // =========================================================================
  // 3. session-read-state.ts persistence & background notification gating
  // =========================================================================

  it("session-read-state persists unseen markers across reload and clears cleanly across lane aliases", () => {
    markSessionLaneUnseen("lane_alpha", "completed", "sess_a2", 1_700_000_010_000);
    markSessionLaneUnseen("lane_beta", "error", "sess_b1", 1_700_000_020_000);

    expect(getSessionLaneUnseenStatus(["lane_alpha", "sess_a1", "sess_a2"])).toBe("completed");
    expect(getSessionLaneUnseenStatus("lane_beta")).toBe("error");
    expect(storageHandle?.store.get(SESSION_READ_STATE_STORAGE_KEY)).toContain("lane_alpha");

    // Simulate full page reload (clear in-memory cache, keep localStorage)
    resetSessionReadStateForTests({ clearStorage: false });
    expect(getSessionLaneUnseenStatus("lane_alpha")).toBe("completed");
    expect(getSessionLaneUnseenStatus("lane_beta")).toBe("error");

    // Selective clear onlyStatus: "completed" leaves "error" intact
    expect(clearSessionLaneUnseen("lane_beta", { onlyStatus: "completed" })).toBe(false);
    expect(getSessionLaneUnseenStatus("lane_beta")).toBe("error");

    // Full clear removes entry and updates localStorage
    expect(clearSessionLaneUnseen(["lane_alpha", "sess_a2"])).toBe(true);
    expect(getSessionLaneUnseenStatus("lane_alpha")).toBeNull();
    expect(storageHandle?.store.get(SESSION_READ_STATE_STORAGE_KEY)).not.toContain("lane_alpha");
  });

  it("evaluateBackgroundTurnNotification enforces foreground suppression, 15s threshold, async callback resume, and native hidden gating", () => {
    // 1. Foreground active focused session -> always silent
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: true,
        isDocumentHidden: false,
        isTauri: true,
        durationMs: 60_000,
        resumedFromAsyncCallback: true,
      }),
    ).toEqual({
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    });

    // 2. Background quick (< 15s) non-callback completion -> marks sidebar badge, no toast/native spam
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: false,
        isDocumentHidden: false,
        isTauri: true,
        durationMs: SUBSTANTIVE_BACKGROUND_TURN_MIN_MS - 1_000,
        resumedFromAsyncCallback: false,
      }),
    ).toEqual({
      markUnseen: "completed",
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "任务已完成",
    });

    // 3. Background substantive (>= 15s) completion while visible -> badge + toast, no native notification
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: false,
        isDocumentHidden: false,
        isTauri: true,
        durationMs: SUBSTANTIVE_BACKGROUND_TURN_MIN_MS,
        resumedFromAsyncCallback: false,
      }),
    ).toEqual({
      markUnseen: "completed",
      shouldToast: true,
      shouldNativeNotify: false,
      toastTitle: "任务已完成",
    });

    // 4. Unfocused / hidden desktop window substantive completion -> badge + toast + native notification
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: true,
        isDocumentHidden: true,
        isTauri: true,
        durationMs: 20_000,
        resumedFromAsyncCallback: false,
      }),
    ).toEqual({
      markUnseen: "completed",
      shouldToast: true,
      shouldNativeNotify: true,
      toastTitle: "任务已完成",
    });

    // 5. Quick (< 15s) completion resumed from delegation/wakeup callback -> fires toast (+ native if hidden Tauri)
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: false,
        isDocumentHidden: true,
        isTauri: true,
        durationMs: 3_000,
        resumedFromAsyncCallback: true,
      }),
    ).toEqual({
      markUnseen: "completed",
      shouldToast: true,
      shouldNativeNotify: true,
      toastTitle: "任务已完成",
    });

    // 6. Session still entering waiting_delegation / waiting_wakeup / needs_you -> suppressed
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: false,
        isDocumentHidden: true,
        isTauri: true,
        durationMs: 45_000,
        resumedFromAsyncCallback: false,
        derivedState: "waiting_delegation",
        activeDelegationsCount: 1,
      }),
    ).toEqual({
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    });

    // 7. Background unrecovered error -> error badge + toast + native notification when hidden in Tauri
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "error",
        isActiveRouteSession: false,
        isDocumentHidden: true,
        isTauri: true,
        durationMs: 2_000,
        resumedFromAsyncCallback: false,
      }),
    ).toEqual({
      markUnseen: "error",
      shouldToast: true,
      shouldNativeNotify: true,
      toastTitle: "任务执行异常",
    });

    // 8. Internal delegated child session -> suppressed at top level
    expect(
      evaluateBackgroundTurnNotification({
        outcome: "completed",
        isActiveRouteSession: false,
        isDocumentHidden: true,
        isTauri: true,
        durationMs: 30_000,
        resumedFromAsyncCallback: false,
        isDelegatedChild: true,
      }),
    ).toEqual({
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    });
  });

  it("classifyDurableWsEvent routes external_delegation_updated to sessions & observatory refresh", () => {
    expect(
      classifyDurableWsEvent({
        kind: "external_delegation_updated",
        sessionId: "sess_parent_1",
      }),
    ).toEqual({
      scopes: ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });

    expect(
      classifyDurableWsEvent({
        kind: "external_delegation_updated",
        sessionId: "sess_parent_1",
        workstreamId: "ws_123",
      }),
    ).toEqual({
      scopes: ["sessions", "workstreams", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: true,
      workstreamId: "ws_123",
    });
  });
});
