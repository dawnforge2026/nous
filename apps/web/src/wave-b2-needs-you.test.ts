import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApprovalDecision,
  BotSummary,
  BrowserTakeoverRecord,
  DecisionRequestRecord,
  DurableEventRecord,
  InboxPayload,
  NodeSummary,
  PendingApprovalRecord,
  SessionSummary,
  SkillDraftRecord,
  TerminalAttentionRecord,
  WorkstreamSummary,
} from "./lib/api.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import {
  aggregateInboxAttention,
  resolveChainAttention,
} from "./hooks/useCockpitSessions.js";
import {
  collectInlineRenderedDockKeys,
  collectSessionDockItems,
  dispatchDockAnswerDecision,
  dispatchDockDismissDecision,
  dispatchDockResolveApproval,
  dispatchDockReviewDraft,
  SessionActionDock,
} from "./components/conversation/SessionActionDock.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import {
  CockpitSidebar,
  resolveSidebarInboxClick,
} from "./components/layout/CockpitSidebar.js";
import {
  dispatchDrawerApprovalResolve,
  dispatchDrawerDecisionAnswer,
  dispatchDrawerDraftReview,
  handleNeedsYouDrawerKeyDown,
  NeedsYouDrawer,
} from "./components/layout/NeedsYouDrawer.js";
import { SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_coord",
    name: "Coordinator Bot",
    slug: "coordinator",
    defaultNodeId: "node_1",
    defaultProvider: "mock-acp",
    defaultModel: "mock-model",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/bots/coordinator",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "dev-box",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_700_000_000_000,
    capabilities: {
      acpProviders: ["mock-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_root",
    botId: "bot_coord",
    nodeId: "node_1",
    title: "Wave B2 Feature Rollout",
    provider: "mock-acp",
    model: "mock-model",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 1200,
    totalCachedTokens: 300,
    totalOutputTokens: 450,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_release",
    title: "v0.9.1 Needs You Governance",
    status: "active",
    phase: "in_progress",
    briefMd: "Layered attention UX",
    tags: [],
    activeSessionCount: 2,
    totalSessionCount: 2,
    activeWorktreeCount: 0,
    docCount: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_090_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "appr_1",
    sessionId: "sess_root",
    botId: "bot_coord",
    nodeId: "node_1",
    sessionTitle: "Wave B2 Feature Rollout",
    toolName: "run_command",
    summary: "Run database migration check",
    commandPreview: "pnpm --filter @nous/hub run check",
    matchedRule: "shell_write",
    matchedSnippet: "pnpm --filter @nous/hub run check",
    riskTier: "soft_l2",
    denyAllowSession: false,
    grantScopeHint: "lane:sess_root",
    level: "L2",
    createdAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DecisionRequestRecord> = {}): DecisionRequestRecord {
  return {
    id: "dec_1",
    sessionId: "sess_root",
    botId: "bot_coord",
    botName: "Coordinator Bot",
    sessionTitle: "Wave B2 Feature Rollout",
    title: "选择发布策略",
    contextMd: "已完成本地构建与测试，请选择下一步策略。",
    question: "是否直接合并到集成验证分支？",
    options: [
      { id: "opt_a", label: "合并到集成分支", description: "推荐", recommended: true },
      { id: "opt_b", label: "先保留本地分支", description: "等待补充验证" },
    ],
    multiSelect: false,
    allowCustomText: true,
    status: "pending",
    requestedGeneration: 1,
    turnIndex: 2,
    createdAt: 1_700_000_020_000,
    ...overrides,
  };
}

function makeTakeover(overrides: Partial<BrowserTakeoverRecord> = {}): BrowserTakeoverRecord {
  return {
    id: "tk_1",
    sessionId: "sess_root",
    botId: "bot_coord",
    botName: "Coordinator Bot",
    nodeId: "node_1",
    nodeName: "dev-box",
    profileId: "default-profile",
    origin: "bot_request",
    status: "waiting_human",
    reason: "需要完成单点登录二次验证",
    hintUrl: "https://example.org/login",
    requestedGeneration: 1,
    createdAt: 1_700_000_030_000,
    updatedAt: 1_700_000_030_000,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<SkillDraftRecord> = {}): SkillDraftRecord {
  return {
    id: "draft_1",
    kind: "skill",
    sourceSession: "sess_root",
    sourceBotId: "bot_coord",
    sourceBotName: "Coordinator Bot",
    title: "Playwright Headless CI Tips",
    contentMd: "## Checklist\n- Reuse deterministic viewport settings.",
    status: "proposed",
    createdAt: 1_700_000_040_000,
    ...overrides,
  };
}

function makeTerminalAttention(
  overrides: Partial<TerminalAttentionRecord> = {},
): TerminalAttentionRecord {
  return {
    id: "term_1",
    nodeId: "node_1",
    nodeName: "dev-box",
    terminalAddress: "pty://node_1/build-watch",
    terminalName: "build-watch",
    agentKind: "codex",
    state: "waiting_input",
    turn: 3,
    cwd: "/workspace/nous",
    snippet: "Proceed with applying schema patch? [y/N]",
    fingerprint: "fp_1",
    status: "open",
    firstSeenAt: 1_700_000_050_000,
    lastSeenAt: 1_700_000_055_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave B2: Needs You Layered Governance", () => {
  it("aggregates all inbox attention types (approvals + decisions + takeovers + drafts + terminals) with child-session rollup to parent session and Workstream without double counting or fork leakage", () => {
    const bots = [
      makeBot({ id: "bot_coord", name: "Coordinator Bot" }),
      makeBot({ id: "bot_coder", name: "Coder Bot" }),
      makeBot({ id: "bot_tester", name: "Tester Bot" }),
    ];
    const ws = makeWorkstream({ id: "ws_release" });

    const rootGen1 = makeSession({
      id: "sess_root_g1",
      botId: "bot_coord",
      workstreamId: ws.id,
      logicalLaneId: "lane_root",
      rolledOverTo: "sess_root_g2",
      status: "closed",
      createdAt: 1_700_000_000_000,
    });
    const rootGen2 = makeSession({
      id: "sess_root_g2",
      botId: "bot_coord",
      parentSessionId: "sess_root_g1",
      rootSessionId: "sess_root_g1",
      edgeKind: "rollover",
      logicalLaneId: "lane_root",
      workstreamId: ws.id,
      status: "idle",
      createdAt: 1_700_000_010_000,
    });
    const childSess = makeSession({
      id: "sess_child_coder",
      botId: "bot_coder",
      parentSessionId: "sess_root_g1",
      rootSessionId: "sess_root_g1",
      edgeKind: "delegation",
      workstreamId: ws.id,
      title: "Implement Dock Component",
    });
    const grandchildSess = makeSession({
      id: "sess_grandchild_tester",
      botId: "bot_tester",
      parentSessionId: "sess_child_coder",
      rootSessionId: "sess_root_g1",
      edgeKind: "delegation",
      // Intentionally omit workstreamId so it verifies ancestor workstream inheritance
      workstreamId: null,
      title: "Run Visual Regression",
    });
    const forkedSess = makeSession({
      id: "sess_fork_independent",
      botId: "bot_coord",
      parentSessionId: "sess_root_g2",
      forkedFromSessionId: "sess_root_g2",
      edgeKind: "fork",
      workstreamId: null,
      title: "Alternative Experiment",
    });

    const inbox: InboxPayload = {
      generatedAt: 1_700_000_100_000,
      pendingApprovals: [
        makeApproval({
          approvalId: "appr_child",
          sessionId: childSess.id,
          botId: "bot_coder",
        }),
      ],
      pendingDecisions: [
        makeDecision({
          id: "dec_root",
          sessionId: rootGen2.id,
          botId: "bot_coord",
          botName: "Coordinator Bot",
        }),
        makeDecision({
          id: "dec_fork",
          sessionId: forkedSess.id,
          botId: "bot_coord",
          botName: "Coordinator Bot",
        }),
      ],
      pendingTakeovers: [
        makeTakeover({
          id: "tk_grandchild",
          sessionId: grandchildSess.id,
          botId: "bot_tester",
          botName: "Tester Bot",
        }),
      ],
      pendingDrafts: [
        makeDraft({
          id: "draft_root_g1",
          sourceSession: rootGen1.id,
          sourceBotId: "bot_coord",
          sourceBotName: "Coordinator Bot",
        }),
      ],
      pendingTerminalAttention: [makeTerminalAttention({ id: "term_global" })],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 6,
    };

    const result = aggregateInboxAttention({
      inbox,
      sessions: [rootGen1, rootGen2, childSess, grandchildSess, forkedSess],
      bots,
      activeWorkstreams: [ws],
    });

    // Global counts include all 5 interactive categories
    expect(result.globalAttentionCounts).toEqual({
      approvals: 1,
      decisions: 2,
      takeovers: 1,
      drafts: 1,
      terminals: 1,
      total: 6,
    });

    // Root gen2 gets its direct decision + rolled-up child approval & grandchild takeover
    const rootGen2Attn = result.attentionBySessionId.get(rootGen2.id)!;
    expect(rootGen2Attn).toBeDefined();
    expect(rootGen2Attn.direct.decisions).toBe(1);
    expect(rootGen2Attn.direct.total).toBe(1);
    expect(rootGen2Attn.childTotal).toBe(2);
    expect(rootGen2Attn.approvals).toBe(1);
    expect(rootGen2Attn.takeovers).toBe(1);
    expect(rootGen2Attn.total).toBe(3);
    expect(rootGen2Attn.childSources.map((c) => `${c.sessionId}:${c.botName}`).sort()).toEqual([
      "sess_child_coder:Coder Bot",
      "sess_grandchild_tester:Tester Bot",
    ]);
    expect(rootGen2Attn.breakdownText).toContain("1 决策");
    expect(rootGen2Attn.breakdownText).toContain("1 审批");
    expect(rootGen2Attn.breakdownText).toContain("1 接管");
    expect(rootGen2Attn.breakdownText).toContain("Coder Bot");

    // Merging the folded rollover chain [rootGen1, rootGen2] adds rootGen1's direct draft WITHOUT double-counting children
    const mergedChainAttn = resolveChainAttention(
      [rootGen1.id, rootGen2.id],
      result.attentionBySessionId,
    )!;
    expect(mergedChainAttn.direct.decisions).toBe(1);
    expect(mergedChainAttn.direct.drafts).toBe(1);
    expect(mergedChainAttn.direct.total).toBe(2);
    expect(mergedChainAttn.childTotal).toBe(2);
    expect(mergedChainAttn.total).toBe(4);

    // Forked session stays strictly isolated (NOT rolled into root or workstream)
    const forkAttn = result.attentionBySessionId.get(forkedSess.id)!;
    expect(forkAttn.total).toBe(1);
    expect(forkAttn.decisions).toBe(1);
    expect(rootGen2Attn.childSources.some((c) => c.sessionId === forkedSess.id)).toBe(false);

    // Workstream counts every distinct item ONCE (decision + draft + child approval + grandchild takeover = 4)
    const wsAttn = result.attentionByWorkstreamId.get(ws.id)!;
    expect(wsAttn).toBeDefined();
    expect(wsAttn.total).toBe(4);
    expect(wsAttn.decisions).toBe(1);
    expect(wsAttn.approvals).toBe(1);
    expect(wsAttn.takeovers).toBe(1);
    expect(wsAttn.drafts).toBe(1);
    expect(result.totalWorkstreamAttention).toBe(4);
    expect(wsAttn.breakdownText).toBe("1 决策 · 1 审批 · 1 接管 · 1 提案");
  });

  it("SidebarSessionRow renders attention indicators for pendingDecisions, pendingDrafts, mixed items, and child-session rollups", () => {
    const idleSession = makeSession({ id: "sess_idle_dec", status: "idle" });
    const bots = [makeBot({ id: "bot_coord", name: "Coordinator Bot" }), makeBot({ id: "bot_coder", name: "Coder Bot" })];

    const renderRow = (
      sess: SessionSummary,
      inbox: InboxPayload,
      allSessions: SessionSummary[] = [sess],
    ) => {
      const aggregated = aggregateInboxAttention({ inbox, sessions: allSessions, bots });
      const attn = aggregated.attentionBySessionId.get(sess.id) ?? null;
      return renderToStaticMarkup(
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
          section: "temp",
          showBotBadge: true,
          active: false,
          botName: "Coordinator Bot",
          attention: attn,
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
    };

    // 1. Idle session with pendingDecision (async_handoff) shows crisp decision badge & needs_you state
    const decisionHtml = renderRow(idleSession, {
      generatedAt: Date.now(),
      pendingApprovals: [],
      pendingDecisions: [makeDecision({ sessionId: idleSession.id })],
      pendingDrafts: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 1,
    });
    expect(decisionHtml).toContain('data-testid="sidebar-attention-badge"');
    expect(decisionHtml).toContain('data-derived-state="needs_you"');
    expect(decisionHtml).toContain("1 决策");

    // 2. Idle session with pendingDraft shows draft badge
    const draftHtml = renderRow(idleSession, {
      generatedAt: Date.now(),
      pendingApprovals: [],
      pendingDecisions: [],
      pendingDrafts: [makeDraft({ sourceSession: idleSession.id })],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 1,
    });
    expect(draftHtml).toContain('data-testid="sidebar-attention-badge"');
    expect(draftHtml).toContain('data-derived-state="needs_you"');
    expect(draftHtml).toContain("1 提案");

    // 3. Mixed decision + approval shows concise total count + exact breakdown tooltip
    const mixedHtml = renderRow(idleSession, {
      generatedAt: Date.now(),
      pendingApprovals: [makeApproval({ sessionId: idleSession.id })],
      pendingDecisions: [makeDecision({ sessionId: idleSession.id })],
      pendingDrafts: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 2,
    });
    expect(mixedHtml).toContain('data-attention-count="2"');
    expect(mixedHtml).toContain("待处理 2");
    expect(mixedHtml).toContain('title="1 决策 · 1 审批"');

    // 4. Child-only pending approval shows child indicator + child bot name in tooltip
    const childSess = makeSession({
      id: "sess_child_1",
      botId: "bot_coder",
      parentSessionId: idleSession.id,
      edgeKind: "delegation",
    });
    const childRollupHtml = renderRow(
      idleSession,
      {
        generatedAt: Date.now(),
        pendingApprovals: [makeApproval({ sessionId: childSess.id, botId: "bot_coder" })],
        pendingDecisions: [],
        pendingDrafts: [],
        offlineNodes: [],
        failedJobs: [],
        totalCount: 1,
      },
      [idleSession, childSess],
    );
    expect(childRollupHtml).toContain("子·1");
    expect(childRollupHtml).toContain("子会话 · Coder Bot 待你处理");
  });

  it("CockpitSidebar renders Workstream and Bot all-type attention badges and opens NeedsYouDrawer without changing active session route", () => {
    const bots = [makeBot({ id: "bot_coord", name: "Coordinator Bot" })];
    const nodes = [makeNode()];
    const ws = makeWorkstream({ id: "ws_release" });
    const sess = makeSession({ id: "sess_ws_1", workstreamId: ws.id, status: "idle" });
    const inbox: InboxPayload = {
      generatedAt: Date.now(),
      pendingApprovals: [],
      pendingDecisions: [makeDecision({ sessionId: sess.id })],
      pendingDrafts: [makeDraft({ sourceSession: sess.id })],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 2,
    };
    const agg = aggregateInboxAttention({
      inbox,
      sessions: [sess],
      bots,
      activeWorkstreams: [ws],
    });

    const sidebarHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        hubUrl: "http://127.0.0.1:4317",
        activeProfile: "default",
        switchingHub: false,
        hubSwitcherOpen: false,
        onHubSwitcherOpenChange: () => undefined,
        localProfiles: [],
        savedHubs: [],
        isMacOverlay: false,
        isMobileViewport: false,
        resolvedTheme: "light",
        route: { kind: "session", sessionId: sess.id },
        lastBotSubTab: "chats",
        activeSession: sess,
        effectiveHighlightedSection: "workstream",
        activeWorkstreams: [ws],
        archivedWorkstreams: [],
        nonArchivedSessions: [sess],
        foldedNonArchivedChains: [
          {
            logicalLaneId: sess.id,
            rolloverCount: 0,
            generationIndex: 1,
            latest: sess,
            segments: [sess],
            segmentCount: 1,
            allIds: [sess.id],
            rootId: sess.id,
          },
        ],
        tempSessionChains: [],
        bots,
        projects: [],
        nodes,
        nodeById: new Map(nodes.map((n) => [n.id, n])),
        botById: new Map(bots.map((b) => [b.id, b])),
        inboxBadgeCount: 2,
        pendingTakeoverCount: 0,
        attentionBySessionId: agg.attentionBySessionId,
        attentionByWorkstreamId: agg.attentionByWorkstreamId,
        totalWorkstreamAttention: agg.totalWorkstreamAttention,
        pendingApprovalsByWorkstreamId: agg.pendingApprovalsByWorkstreamId,
        pendingApprovalSessionIds: agg.pendingApprovalSessionIds,
        totalWorkstreamPendingApprovals: agg.totalWorkstreamPendingApprovals,
        needsYouDrawerOpen: true,
        onOpenNeedsYouDrawer: () => undefined,
        wsConnected: true,
        onlineNodes: 1,
        renamingSessionId: null,
        renameDraft: "",
        onChangeRenameDraft: () => undefined,
        onStartRename: () => undefined,
        onCancelRename: () => undefined,
        onCommitRename: async () => undefined,
        onTogglePinSession: async () => undefined,
        onArchiveSession: async () => undefined,
        onDeleteSession: async () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
        onHideSidebar: () => undefined,
        onCloseMobileDrawer: () => undefined,
        onOpenCmdk: () => undefined,
        onOpenCreateWorkstream: () => undefined,
        onOpenCreateBot: () => undefined,
        onOpenCreateProject: () => undefined,
        onCreateSessionForBot: async () => undefined,
        onConnectLocalProfile: async () => undefined,
        onConnectSavedHub: async () => undefined,
        onDisconnect: async () => undefined,
      }),
    );

    expect(sidebarHtml).toContain('data-testid="sidebar-workstream-attention-badge"');
    expect(sidebarHtml).toContain('data-testid="sidebar-bot-attention-badge"');
    expect(sidebarHtml).toContain("1 决策 · 1 提案");
    // Top-left inbox button reflects active drawer state
    expect(sidebarHtml).toContain('id="nav-inbox"');

    // Clicking "待你处理" while viewing a session opens drawer WITHOUT navigating away
    const onOpenDrawer = vi.fn();
    const onNavigate = vi.fn();
    const modeInSession = resolveSidebarInboxClick({
      routeKind: "session",
      onOpenNeedsYouDrawer: onOpenDrawer,
      onNavigate,
    });
    expect(modeInSession).toBe("drawer");
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();

    // Clicking "待你处理" while already on full-screen inbox stays in inbox route
    const modeInInbox = resolveSidebarInboxClick({
      routeKind: "inbox",
      onOpenNeedsYouDrawer: onOpenDrawer,
      onNavigate,
    });
    expect(modeInInbox).toBe("navigate");
    expect(onNavigate).toHaveBeenCalledWith({ kind: "inbox" });
  });

  it("SessionActionDock renders pending decisions, approvals, and drafts for current session and delegated child sessions, and dispatches handlers cleanly", async () => {
    const bots = [
      makeBot({ id: "bot_coord", name: "Coordinator Bot" }),
      makeBot({ id: "bot_coder", name: "Coder Bot" }),
    ];
    const nodes = [makeNode()];
    const parentSess = makeSession({ id: "sess_parent", botId: "bot_coord" });
    const childSess = makeSession({
      id: "sess_child",
      botId: "bot_coder",
      parentSessionId: parentSess.id,
      rootSessionId: parentSess.id,
      edgeKind: "delegation",
      title: "Fix Build Script",
    });
    const forkSess = makeSession({
      id: "sess_fork",
      botId: "bot_coord",
      parentSessionId: parentSess.id,
      edgeKind: "fork",
      title: "Forked Experiment",
    });

    const childApproval = makeApproval({
      approvalId: "appr_child_1",
      sessionId: childSess.id,
      botId: "bot_coder",
      toolName: "shell_exec",
      riskTier: "soft_l2",
      matchedRule: "npm_publish",
    });
    const parentDecision = makeDecision({
      id: "dec_parent_1",
      sessionId: parentSess.id,
      title: "选择 UI 主题",
    });
    const parentDraft = makeDraft({
      id: "draft_parent_1",
      sourceSession: parentSess.id,
      title: "Dock Keyboard Shortcuts",
    });
    const forkDecision = makeDecision({
      id: "dec_fork_ignored",
      sessionId: forkSess.id,
      title: "Should Not Leak",
    });

    const collected = collectSessionDockItems({
      session: parentSess,
      rolloverChainIds: [parentSess.id],
      childSessions: [childSess],
      allSessions: [parentSess, childSess, forkSess],
      bots,
      pendingApprovals: [childApproval],
      pendingDecisions: [parentDecision, forkDecision],
      pendingDrafts: [parentDraft],
    });

    expect(collected.map((i) => i.key)).toEqual([
      "approval:appr_child_1",
      "decision:dec_parent_1",
      "draft:draft_parent_1",
    ]);
    expect(collected[0]!.provenance.isChildSession).toBe(true);
    expect(collected[0]!.provenance.botName).toBe("Coder Bot");
    expect(collected[1]!.provenance.isChildSession).toBe(false);

    // 1. Default view displays child approval with provenance banner + stacked pill switcher
    const childApprovalHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        rolloverChainIds: [parentSess.id],
        childSessions: [childSess],
        allSessions: [parentSess, childSess, forkSess],
        bots,
        nodes,
        pendingApprovals: [childApproval],
        pendingDecisions: [parentDecision, forkDecision],
        pendingDrafts: [parentDraft],
        onInspectChildSession: () => undefined,
      }),
    );
    expect(childApprovalHtml).toContain('data-testid="session-action-dock"');
    expect(childApprovalHtml).toContain("待你处理 (3)");
    expect(childApprovalHtml).toContain('data-testid="action-dock-switcher"');
    expect(childApprovalHtml).toContain('data-testid="action-dock-child-banner"');
    expect(childApprovalHtml).toContain("来自委派子会话 · Coder Bot");
    expect(childApprovalHtml).toContain("查看子会话");
    expect(childApprovalHtml).toContain('data-testid="approval-card"');
    expect(childApprovalHtml).toContain("本会话允许同类（npm_publish）");
    expect(childApprovalHtml).not.toContain("本任务树允许");
    expect(childApprovalHtml).not.toContain("Should Not Leak");

    // 2. Switching active item to Decision renders DecisionCard
    const decisionDockHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        childSessions: [childSess],
        allSessions: [parentSess, childSess],
        bots,
        nodes,
        pendingApprovals: [childApproval],
        pendingDecisions: [parentDecision],
        pendingDrafts: [parentDraft],
        initialActiveKey: "decision:dec_parent_1",
      }),
    );
    expect(decisionDockHtml).toContain('data-testid="decision-card"');
    expect(decisionDockHtml).toContain("选择 UI 主题");
    expect(decisionDockHtml).not.toContain('data-testid="action-dock-child-banner"');

    // 3. Switching active item to Draft renders inline Approve / Reject buttons
    const draftDockHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        childSessions: [childSess],
        allSessions: [parentSess, childSess],
        bots,
        nodes,
        pendingApprovals: [childApproval],
        pendingDecisions: [parentDecision],
        pendingDrafts: [parentDraft],
        initialActiveKey: "draft:draft_parent_1",
      }),
    );
    expect(draftDockHtml).toContain('data-testid="action-dock-draft-card"');
    expect(draftDockHtml).toContain("Dock Keyboard Shortcuts");
    expect(draftDockHtml).toContain("批准归入该 Bot 私有库");
    expect(draftDockHtml).toContain("提升为全局");
    expect(draftDockHtml).toContain("驳回");

    // 4. Empty dock renders nothing
    const emptyHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
      }),
    );
    expect(emptyHtml).toBe("");

    // 5. Custom resolve/answer/dismiss/review handlers receive exact child sessionId & payloads
    const resolveCalls: Array<{ id: string; sid: string; dec: ApprovalDecision }> = [];
    await dispatchDockResolveApproval({
      hubUrl: "http://127.0.0.1:4317",
      approvalId: childApproval.approvalId,
      sessionId: childApproval.sessionId,
      decision: "allow_session",
      onResolveApproval: (id, sid, dec) => {
        resolveCalls.push({ id, sid, dec });
      },
    });
    expect(resolveCalls).toEqual([
      { id: "appr_child_1", sid: "sess_child", dec: "allow_session" },
    ]);

    const answerSpy = vi.fn();
    await dispatchDockAnswerDecision({
      hubUrl: "http://127.0.0.1:4317",
      decisionId: parentDecision.id,
      payload: { selectedOptionIds: ["opt_a"] },
      onAnswerDecision: answerSpy,
    });
    expect(answerSpy).toHaveBeenCalledWith("dec_parent_1", { selectedOptionIds: ["opt_a"] });

    const dismissSpy = vi.fn();
    await dispatchDockDismissDecision({
      hubUrl: "http://127.0.0.1:4317",
      decisionId: parentDecision.id,
      onDismissDecision: dismissSpy,
    });
    expect(dismissSpy).toHaveBeenCalledWith("dec_parent_1");

    const draftSpy = vi.fn();
    await dispatchDockReviewDraft({
      hubUrl: "http://127.0.0.1:4317",
      draftId: parentDraft.id,
      approve: true,
      scope: "bot",
      onReviewDraft: draftSpy,
    });
    expect(draftSpy).toHaveBeenCalledWith("draft_parent_1", true, "bot");

    // 6. Default Hub REST fallback posts child sessionId for child approval resolve
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const refreshSpy = vi.fn();
    await dispatchDockResolveApproval({
      hubUrl: "http://127.0.0.1:4317",
      approvalId: childApproval.approvalId,
      sessionId: childApproval.sessionId,
      decision: "allow_once",
      onRefresh: refreshSpy,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4317/api/v1/approvals/appr_child_1/resolve");
    expect(JSON.parse(String(init.body))).toMatchObject({
      sessionId: "sess_child",
      decision: "allow_once",
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("Wave 3.7: SessionActionDock omits already-inline direct approval/decision/takeover cards while retaining child-session items and drafts", () => {
    const bots = [
      makeBot({ id: "bot_coord", name: "Coordinator Bot" }),
      makeBot({ id: "bot_coder", name: "Coder Bot" }),
    ];
    const nodes = [makeNode()];
    const parentSess = makeSession({ id: "sess_parent_w37", botId: "bot_coord" });
    const childSess = makeSession({
      id: "sess_child_w37",
      botId: "bot_coder",
      parentSessionId: parentSess.id,
      rootSessionId: parentSess.id,
      edgeKind: "delegation",
      title: "Child Deployment Task",
    });

    const directApproval = makeApproval({
      approvalId: "appr_direct_inline",
      sessionId: parentSess.id,
      toolName: "execute",
    });
    const directDecision = makeDecision({
      id: "dec_direct_inline",
      sessionId: parentSess.id,
      title: "Inline Decision",
    });
    const directTakeover = makeTakeover({
      id: "tk_direct_inline",
      sessionId: parentSess.id,
    });
    const childApproval = makeApproval({
      approvalId: "appr_child_dock",
      sessionId: childSess.id,
      botId: "bot_coder",
      toolName: "shell_exec",
    });
    const parentDraft = makeDraft({
      id: "draft_parent_dock",
      sourceSession: parentSess.id,
      title: "Knowledge Draft Stays In Dock",
    });

    const inlineKeys = collectInlineRenderedDockKeys([
      {
        approvals: [
          {
            approvalId: directApproval.approvalId,
            toolName: directApproval.toolName,
            summary: directApproval.summary,
            level: "L2",
            createdAt: directApproval.createdAt,
          },
        ],
        decisions: [
          {
            decisionId: directDecision.id,
            title: directDecision.title,
            question: directDecision.question,
            options: directDecision.options,
            multiSelect: false,
            allowCustomText: true,
            status: "pending",
            createdAt: directDecision.createdAt,
          },
        ],
        takeovers: [
          {
            takeoverId: directTakeover.id,
            nodeId: directTakeover.nodeId,
            profileId: directTakeover.profileId,
            status: directTakeover.status,
            reason: directTakeover.reason,
            createdAt: directTakeover.createdAt,
          },
        ],
      },
    ]);

    // 1. Direct inline approval/decision/takeover alone -> dock renders nothing when not scrolled away
    const suppressedHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        bots,
        nodes,
        pendingApprovals: [directApproval],
        pendingDecisions: [directDecision],
        pendingTakeovers: [directTakeover],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: false,
      }),
    );
    expect(suppressedHtml).toBe("");

    // 2. When user scrolled away (`showInlineJumpBar: true`), renders ONLY compact 1-line jump bar, never a duplicate card
    const jumpBarHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        bots,
        nodes,
        pendingApprovals: [directApproval],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: true,
      }),
    );
    expect(jumpBarHtml).toContain('data-testid="session-action-dock-jump-bar"');
    expect(jumpBarHtml).toContain("待你处理 (1)");
    expect(jumpBarHtml).toContain("跳转至审批卡");
    expect(jumpBarHtml).not.toContain('data-testid="approval-card"');

    // 3. Delegated child approval + current-session knowledge draft STILL surface in dock while direct inline items stay excluded
    const filtered = collectSessionDockItems({
      session: parentSess,
      childSessions: [childSess],
      allSessions: [parentSess, childSess],
      bots,
      pendingApprovals: [directApproval, childApproval],
      pendingDecisions: [directDecision],
      pendingTakeovers: [directTakeover],
      pendingDrafts: [parentDraft],
      excludeInlineKeys: inlineKeys,
    });
    expect(filtered.map((i) => i.key)).toEqual([
      "approval:appr_child_dock",
      "draft:draft_parent_dock",
    ]);

    const mixedDockHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        childSessions: [childSess],
        allSessions: [parentSess, childSess],
        bots,
        nodes,
        pendingApprovals: [directApproval, childApproval],
        pendingDecisions: [directDecision],
        pendingTakeovers: [directTakeover],
        pendingDrafts: [parentDraft],
        excludeInlineKeys: inlineKeys,
      }),
    );
    expect(mixedDockHtml).toContain('data-testid="session-action-dock"');
    expect(mixedDockHtml).toContain("待你处理 (2)");
    expect(mixedDockHtml).toContain('data-approval-id="appr_child_dock"');
    expect(mixedDockHtml).not.toContain("appr_direct_inline");
    expect(mixedDockHtml).not.toContain("Inline Decision");
  });

  it("TurnBlock renders DecisionCard AFTER assistant_final text in DOM order while keeping mid-turn ApprovalCard above assistant_final", () => {
    const sess = makeSession({ id: "sess_turn_order" });
    const summarySentinel = "LONG_FINAL_ASSISTANT_SUMMARY_MARKER_B2";
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: sess.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Please run verification and ask me before merging", permissionLevel: "L1" },
        createdAt: 1_700_000_000_000,
      },
      {
        seq: 2,
        eventId: "ev_appr1",
        sessionId: sess.id,
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "appr_mid_turn",
          toolName: "run_command",
          summary: "Execute mid-turn verification command",
          commandPreview: "pnpm test",
          level: "L2",
          riskTier: "soft_l2",
        },
        createdAt: 1_700_000_001_000,
      },
      {
        seq: 3,
        eventId: "ev_appr1_res",
        sessionId: sess.id,
        turnIndex: 1,
        generation: 1,
        kind: "approval_res",
        payload: { approvalId: "appr_mid_turn", decision: "allow_once" },
        createdAt: 1_700_000_002_000,
      },
      {
        // Note: seq=4 is BEFORE assistant_final (seq=5), matching real async_handoff tool ordering!
        seq: 4,
        eventId: "ev_dec1",
        sessionId: sess.id,
        turnIndex: 1,
        generation: 1,
        kind: "decision_requested",
        payload: {
          decisionId: "dec_async_handoff",
          title: "确认后续发布方案",
          question: "请选择是否立即推送？",
          options: [
            { id: "push", label: "立即推送", recommended: true },
            { id: "hold", label: "暂缓推送" },
          ],
          multiSelect: false,
          allowCustomText: true,
        },
        createdAt: 1_700_000_003_000,
      },
      {
        seq: 5,
        eventId: "ev_final1",
        sessionId: sess.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: {
          finalText: `## 验证报告\n\n${summarySentinel}\n\n所有构建和单测均已通过。`,
        },
        createdAt: 1_700_000_004_000,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.decisions).toHaveLength(1);
    expect(turns[0]!.approvals).toHaveLength(1);

    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: turns[0]!,
        turnEvents: events,
        segmentSessionId: sess.id,
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:4317",
        theme: "light",
        session: sess,
        bot: makeBot(),
        bots: [makeBot()],
        botById: new Map([["bot_coord", makeBot()]]),
        nodeById: new Map([["node_1", makeNode()]]),
        childSessionById: new Map(),
        activeStreamSessionId: sess.id,
        flashedTurn: null,
        editingTurn: null,
        setEditingTurn: () => undefined,
        liveAttachesToLastTurn: false,
        lastTurnIndex: 1,
        latestFinalTurnIndex: 1,
        isRunning: false,
        sending: false,
        rollingBackTurn: null,
        runningElapsedMs: 0,
        liveText: "",
        liveThinking: "",
        copiedKey: null,
        cancellingTakeoverId: null,
        busyDecisionId: null,
        liveTakeoverStatusById: new Map(),
        liveDecisionById: new Map(),
        resolveBotIdForChildReport: () => undefined,
        onOpenInspector: () => undefined,
        onOpenFile: () => undefined,
        onCopyText: async () => undefined,
        onQuickReply: async () => undefined,
        onResolveApproval: async () => undefined,
        onCancelTakeover: async () => undefined,
        onAnswerDecision: async () => undefined,
        onDismissDecision: async () => undefined,
        onInlineRollback: async () => undefined,
        onRollbackAndResend: async () => undefined,
      }),
    );

    const approvalPos = html.indexOf('data-testid="approval-card"');
    const summaryPos = html.indexOf(summarySentinel);
    const postSectionPos = html.indexOf('data-testid="turn-post-summary-decisions"');
    const decisionPos = html.indexOf('data-testid="decision-card"');

    expect(approvalPos).toBeGreaterThan(-1);
    expect(summaryPos).toBeGreaterThan(-1);
    expect(postSectionPos).toBeGreaterThan(-1);
    expect(decisionPos).toBeGreaterThan(-1);

    // Mid-turn blocking approval remains in chronological context BEFORE assistant_final
    expect(approvalPos).toBeLessThan(summaryPos);
    // Async-handoff DecisionCard renders strictly AFTER assistant_final text in DOM order
    expect(summaryPos).toBeLessThan(postSectionPos);
    expect(postSectionPos).toBeLessThan(decisionPos);
  });

  it("NeedsYouDrawer overlays non-disruptively with filter tabs, quick actions, expand-to-full button, and Esc keyboard dismissal", async () => {
    const bots = [makeBot()];
    const nodes = [makeNode()];
    const inbox: InboxPayload = {
      generatedAt: Date.now(),
      pendingApprovals: [makeApproval()],
      pendingDecisions: [makeDecision()],
      pendingTakeovers: [makeTakeover()],
      pendingDrafts: [makeDraft()],
      pendingTerminalAttention: [makeTerminalAttention()],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 5,
    };

    // Closed drawer renders nothing
    const closedHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: false,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:4317",
        inbox,
        bots,
        nodes,
        onOpenSession: () => undefined,
      }),
    );
    expect(closedHtml).toBe("");

    // Open drawer renders dialog, backdrop, 展开全屏总台 button, and all 5 categories
    const openHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:4317",
        inbox,
        bots,
        nodes,
        onOpenSession: () => undefined,
      }),
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('data-state="open"');
    expect(openHtml).toContain('data-testid="needs-you-drawer"');
    expect(openHtml).toContain('data-testid="needs-you-drawer-backdrop"');
    expect(openHtml).toContain('data-testid="needs-you-drawer-expand-btn"');
    expect(openHtml).toContain("展开全屏总台");
    expect(openHtml).toContain('data-testid="drawer-decisions-section"');
    expect(openHtml).toContain('data-testid="drawer-approvals-section"');
    expect(openHtml).toContain('data-testid="drawer-takeovers-section"');
    expect(openHtml).toContain('data-testid="drawer-drafts-section"');
    expect(openHtml).toContain('data-testid="drawer-terminals-section"');

    // Filtered view shows only requested category
    const decisionsOnlyHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:4317",
        inbox,
        bots,
        nodes,
        initialFilter: "decisions",
        onOpenSession: () => undefined,
      }),
    );
    expect(decisionsOnlyHtml).toContain('data-testid="drawer-decisions-section"');
    expect(decisionsOnlyHtml).not.toContain('data-testid="drawer-approvals-section"');
    expect(decisionsOnlyHtml).not.toContain('data-testid="drawer-drafts-section"');

    // Keyboard Esc closes cleanly; IME composition and other keys do not close
    const onClose = vi.fn();
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();

    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "Enter", preventDefault, stopPropagation },
        onClose,
      ),
    ).toBe(false);
    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "Escape", isComposing: true, preventDefault, stopPropagation },
        onClose,
      ),
    ).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "Escape", isComposing: false, preventDefault, stopPropagation },
        onClose,
      ),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Quick action dispatchers call handlers cleanly
    const apprSpy = vi.fn();
    await dispatchDrawerApprovalResolve({
      hubUrl: "http://127.0.0.1:4317",
      approvalId: "appr_1",
      sessionId: "sess_root",
      decision: "allow_session",
      onResolveApproval: apprSpy,
    });
    expect(apprSpy).toHaveBeenCalledWith("appr_1", "sess_root", "allow_session");

    const decSpy = vi.fn();
    await dispatchDrawerDecisionAnswer({
      hubUrl: "http://127.0.0.1:4317",
      decisionId: "dec_1",
      payload: { selectedOptionIds: ["opt_a"] },
      onAnswerDecision: decSpy,
    });
    expect(decSpy).toHaveBeenCalledWith("dec_1", { selectedOptionIds: ["opt_a"] });

    const draftSpy = vi.fn();
    await dispatchDrawerDraftReview({
      hubUrl: "http://127.0.0.1:4317",
      draftId: "draft_1",
      approve: false,
      onReviewDraft: draftSpy,
    });
    expect(draftSpy).toHaveBeenCalledWith("draft_1", false, undefined);
  });
});
