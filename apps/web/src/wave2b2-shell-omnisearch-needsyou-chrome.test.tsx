import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { GlobalSearchModal } from "./components/GlobalSearchModal.js";
import { CockpitSidebar } from "./components/layout/CockpitSidebar.js";
import { NeedsYouDrawer } from "./components/layout/NeedsYouDrawer.js";
import { SplitSessionPane } from "./components/layout/SplitSessionPane.js";
import {
  computeToastTopOffset,
  CUSTOM_TITLEBAR_HEIGHT_PX,
  DesktopChromeFrame,
  WindowControls,
} from "./components/layout/WindowControls.js";
import {
  describeApprovalRiskSummary,
  filterSoftL2BatchApprovals,
  isHardL2ApprovalItem,
  partitionSoftAndHardL2Approvals,
  resolveNeedsYouTriageShortcut,
  type NeedsYouTriageCardEntry,
} from "./components/needs-you/helpers.js";
import { setSpotlightPinnedOrBusy } from "./lib/tauri-bridge.js";
import { NeedsYouView } from "./views/NeedsYouView.js";
import { SpotlightHudView } from "./views/SpotlightHudView.js";
import type {
  BotSummary,
  DecisionRequestRecord,
  InboxPayload,
  NodeSummary,
  PendingApprovalRecord,
  ProjectSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import { foldRolloverChains } from "./lib/rollover-chains.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "dev-bot",
    name: "DevBot",
    defaultNodeId: "node_1",
    defaultProvider: "codex",
    defaultModel: "gpt-5",
    defaultEffort: "high",
    permissionPolicy: "L1",
    homeDir: "/workspace/dev",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "workstation-1",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    capabilities: {
      acpProviders: ["codex"],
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
    id: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 2B-2 Shell Polish",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 12_000,
    totalCachedTokens: 4_000,
    totalOutputTokens: 2_500,
    tags: ["ui", "craft3"],
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_120_000,
    ...overrides,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Craft 3.0 PC Shell",
    status: "active",
    phase: "in_progress",
    briefMd: "Slim sidebar & omni-search",
    tags: ["craft3"],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 0,
    docCount: 1,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: "proj_1",
    name: "nous",
    nodeId: "node_1",
    repoPath: "/workspace/nous",
    defaultBranch: "main",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "appr_soft_1",
    sessionId: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    sessionTitle: "Wave 2B-2 Shell Polish",
    toolName: "run_command",
    summary: "Run targeted vitest",
    commandPreview: "pnpm --filter @nous/web test",
    matchedRule: "shell_exec",
    riskTier: "soft_l2",
    denyAllowSession: false,
    level: "L2",
    createdAt: 1_750_000_050_000,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DecisionRequestRecord> = {}): DecisionRequestRecord {
  return {
    id: "dec_1",
    sessionId: "sess_1",
    botId: "bot_1",
    botName: "DevBot",
    sessionTitle: "Wave 2B-2 Shell Polish",
    title: "Choose layout mode",
    contextMd: "Pick preferred layout mode.",
    question: "Which sidebar mode?",
    options: [
      { id: "opt_slim", label: "Slim Chrome", recommended: true },
      { id: "opt_compact", label: "Compact Density" },
    ],
    multiSelect: false,
    allowCustomText: true,
    status: "pending",
    requestedGeneration: 1,
    turnIndex: 2,
    createdAt: 1_750_000_040_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave 2B-2: PC Sidebar Slimming, Unified Omni-Search, Deduplicated NeedsYou, Split Header & Desktop Chrome", () => {
  it("1. PC Sidebar slims fixed top chrome, folds Race into + 新建对话 ▾, moves Bulk Select to icon toggle, and uses Craft 3.0 .ui-btn-selected", () => {
    const bot = makeBot();
    const node = makeNode();
    const sess = makeSession();
    const ws = makeWorkstream();
    const folded = foldRolloverChains([sess]);

    const html = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        hubUrl: "http://127.0.0.1:8787",
        activeProfile: "work",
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
        effectiveHighlightedSection: "temp",
        activeWorkstreams: [ws],
        archivedWorkstreams: [],
        nonArchivedSessions: [sess],
        foldedNonArchivedChains: folded,
        tempSessionChains: folded,
        bots: [bot],
        projects: [makeProject()],
        nodes: [node],
        nodeById: new Map([[node.id, node]]),
        botById: new Map([[bot.id, bot]]),
        inboxBadgeCount: 3,
        pendingTakeoverCount: 0,
        pendingApprovalsByWorkstreamId: new Map<string, number>(),
        pendingApprovalSessionIds: new Set<string>(),
        totalWorkstreamPendingApprovals: 0,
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
        initialTab: "recent",
      }),
    );

    // Fixed top chrome contains + 新建对话 ▾ + compact ⌘K trigger + Scheme A single clean 收件箱 nav entry
    expect(html).toContain('data-testid="sidebar-top-chrome"');
    expect(html).toContain('id="sidebar-new-chat-btn"');
    expect(html).toContain('data-testid="sidebar-new-chat-dropdown-trigger"');
    expect(html).toContain('data-testid="sidebar-primary-nav"');
    expect(html).toContain('data-testid="sidebar-nav-inbox"');
    expect(html).toContain(">收件箱<");
    expect(html).not.toContain('data-testid="sidebar-nav-workstreams"');
    expect(html).not.toContain('data-testid="sidebar-nav-bots"');
    expect(html).not.toContain(">工作流<");

    // Multi-Lane Race is NOT a separate button beside + 新建对话 (folded inside the chevron dropdown & footer utility bar)
    const topChromeSlice = html.slice(
      html.indexOf('data-testid="sidebar-top-chrome"'),
      html.indexOf('data-testid="sidebar-sessions-header"'),
    );
    expect(topChromeSlice).not.toContain('data-testid="open-broadcast-modal-btn"');
    expect(topChromeSlice).not.toContain('data-testid="sidebar-global-search-btn"');
    expect(topChromeSlice).not.toContain('data-testid="sidebar-bulk-manage-btn"');

    // Bottom 4 tabs remain crisp & distinct: 最近 | 需求 | 军团 | 项目
    expect(html).toContain('data-testid="sidebar-tab-recent"');
    expect(html).toContain('data-testid="sidebar-tab-workstreams"');
    expect(html).toContain('data-testid="sidebar-tab-bots"');
    expect(html).toContain('data-testid="sidebar-tab-projects"');

    // Footer utility bar surfaces secondary Automations & Multi-Lane Race triggers
    expect(html).toContain('data-testid="sidebar-footer-automations-btn"');
    expect(html).toContain('data-testid="sidebar-footer-race-btn"');

    // Dropdown menu source includes Race & New Workstream at the top inside + 新建对话 ▾
    const sidebarSrc = readFileSync(
      join(SRC_ROOT, "components", "layout", "CockpitSidebar.tsx"),
      "utf-8",
    );
    expect(sidebarSrc).toContain('data-testid="open-broadcast-modal-btn"');
    expect(sidebarSrc).toContain('data-testid="sidebar-dropdown-create-workstream"');
    expect(sidebarSrc.indexOf('data-testid="sidebar-new-chat-quick-actions"')).toBeLessThan(
      sidebarSrc.indexOf('data-testid="sidebar-new-chat-bot-list"'),
    );

    // Bulk select is a compact icon toggle inside the sessions header (zero full-width row)
    expect(html).toContain('data-testid="sidebar-sessions-header"');
    expect(html).toContain('data-testid="sidebar-bulk-manage-btn"');
    expect(html).toContain("nous-sidebar-bulk-icon-btn");

    // Zero solid-black .ui-btn-primary bricks on filter/nav chips (uses Craft 3.0 .ui-btn-selected)
    expect(html).toContain('data-testid="sidebar-tag-pill-all"');
    expect(html).toContain("ui-btn-selected");
    expect(html).not.toContain('data-testid="sidebar-tag-pill-all" class="ui-btn ui-btn-xs ui-btn-primary"');

    // Shell Craft 3.0 CSS supports compact density
    const shellCss = readFileSync(join(SRC_ROOT, "styles", "shell-craft3.css"), "utf-8");
    expect(shellCss).toContain('[data-density="compact"]');
    expect(shellCss).toContain("--shell-sidebar-action-h");
  });

  it("2. Unified ⌘K Omni-Search & ⌘⇧F deep search share one engine with scope chips, density toggle, and backward-compatible GlobalSearchModal", () => {
    const bot = makeBot();
    const sess = makeSession();
    const ws = makeWorkstream();

    // ⌘K unified omni mode renders scope chips, unified knowledge hits, sessions, and density/theme commands
    const omniHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        initialMode: "omni",
        initialQuery: "craft3",
        initialUnifiedHits: [
          {
            type: "knowledge",
            id: "k_1",
            title: "Craft 3.0 CSS Invariants",
            snippet: "Always use <mark>craft3</mark> tokens",
            botId: bot.id,
            knowledgeKind: "invariant",
            score: 1,
            updatedAt: 1_750_000_120_000,
          },
        ],
        hubUrl: "http://127.0.0.1:8787",
        bots: [bot],
        projects: [makeProject()],
        sessions: [sess],
        workstreams: [ws],
        theme: "light",
        inboxCount: 1,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onSelectWorkstream: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );

    expect(omniHtml).toContain('data-testid="omni-search-modal"');
    expect(omniHtml).toContain('data-omni-mode="omni"');
    expect(omniHtml).toContain('data-testid="omni-scope-chips"');
    expect(omniHtml).toContain('data-testid="omni-scope-chip-all"');
    expect(omniHtml).toContain('data-testid="omni-scope-chip-commands"');
    expect(omniHtml).toContain('data-testid="omni-scope-chip-knowledge_memory"');
    expect(omniHtml).toContain('data-testid="omni-knowledge-hit"');
    expect(omniHtml).toContain("Craft 3.0 CSS Invariants");
    expect(omniHtml).toContain('data-testid="cmdk-toggle-density"');
    expect(omniHtml).toContain("ui-btn-selected");

    // ⌘⇧F opens the SAME unified modal pre-scoped to deep message/content search
    const searchModeHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        initialMode: "search",
        hubUrl: "http://127.0.0.1:8787",
        bots: [bot],
        projects: [],
        sessions: [sess],
        workstreams: [ws],
        theme: "dark",
        inboxCount: 0,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );
    expect(searchModeHtml).toContain('data-omni-mode="search"');
    expect(searchModeHtml).toContain('data-omni-scope="messages"');

    // Backward-compatible GlobalSearchModal export still renders cleanly with Craft 3.0 .ui-btn-selected
    const legacyHtml = renderToStaticMarkup(
      createElement(GlobalSearchModal, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        sessions: [sess],
        bots: [bot],
        workstreams: [ws],
        onSelectSession: () => undefined,
        onSelectWorkstream: () => undefined,
      }),
    );
    expect(legacyHtml).toContain('data-testid="global-search-modal"');
    expect(legacyHtml).toContain("ui-btn-selected");

    // App.tsx stays lean (< 700 lines)
    const appLines = readFileSync(join(SRC_ROOT, "App.tsx"), "utf-8").split("\n").length;
    expect(appLines).toBeLessThan(700);
  });

  it("3. Deduplicated NeedsYou engine enforces Hard L2 exclusion in Soft L2 Batch Approve and keyboard triage shortcuts", () => {
    const soft1 = makeApproval({
      approvalId: "appr_soft_1",
      riskTier: "soft_l2",
      denyAllowSession: false,
      commandPreview: "pnpm --filter @nous/web build",
    });
    const soft2 = makeApproval({
      approvalId: "appr_soft_2",
      riskTier: "soft_l2",
      denyAllowSession: false,
      commandPreview: "git status",
    });
    const hardExplicit = makeApproval({
      approvalId: "appr_hard_1",
      riskTier: "hard_l2",
      denyAllowSession: true,
      matchedRule: "destructive_delete",
      commandPreview: "rm -rf /tmp/build",
    });
    const hardDenyFlag = makeApproval({
      approvalId: "appr_hard_2",
      riskTier: undefined,
      denyAllowSession: true,
      commandPreview: "kubectl apply -f prod.yaml",
    });
    const hardDestructiveCmd = makeApproval({
      approvalId: "appr_hard_3",
      riskTier: "soft_l2",
      denyAllowSession: false,
      commandPreview: "git push --force origin main",
    });

    // HARD SECURITY INVARIANT: Soft L2 batch approve strictly excludes ALL hard_l2 / destructive items
    expect(isHardL2ApprovalItem(soft1)).toBe(false);
    expect(isHardL2ApprovalItem(hardExplicit)).toBe(true);
    expect(isHardL2ApprovalItem(hardDenyFlag)).toBe(true);
    expect(isHardL2ApprovalItem(hardDestructiveCmd)).toBe(true);

    const all = [soft1, hardExplicit, soft2, hardDenyFlag, hardDestructiveCmd];
    const batchEligible = filterSoftL2BatchApprovals(all);
    expect(batchEligible.map((a) => a.approvalId)).toEqual(["appr_soft_1", "appr_soft_2"]);

    const { softApprovals, hardApprovals } = partitionSoftAndHardL2Approvals(all);
    expect(softApprovals).toHaveLength(2);
    expect(hardApprovals).toHaveLength(3);

    // Human-readable risk summaries distinguish Hard L2 vs Soft L2
    expect(describeApprovalRiskSummary(hardExplicit).isHardL2).toBe(true);
    expect(describeApprovalRiskSummary(hardExplicit).explanation).toContain("禁止批量");
    expect(describeApprovalRiskSummary(soft1).isHardL2).toBe(false);

    // Keyboard triage shortcuts: [, ], Y, A (Soft L2 only!), N, 1-9, disabled inside inputs/textareas
    const decision = makeDecision();
    const cards: NeedsYouTriageCardEntry[] = [
      { kind: "decision", key: "decision:dec_1", sessionId: "sess_1", decision },
      { kind: "approval", key: "approval:appr_soft_1", sessionId: "sess_1", approval: soft1 },
      { kind: "approval", key: "approval:appr_hard_1", sessionId: "sess_1", approval: hardExplicit },
    ];

    expect(resolveNeedsYouTriageShortcut({ key: "]" }, { cards, focusedIndex: 0 })).toEqual({
      type: "step",
      direction: "next",
    });
    expect(resolveNeedsYouTriageShortcut({ key: "[" }, { cards, focusedIndex: 1 })).toEqual({
      type: "step",
      direction: "prev",
    });
    // 1-9 picks decision option on focused decision card
    expect(resolveNeedsYouTriageShortcut({ key: "2" }, { cards, focusedIndex: 0 })).toEqual({
      type: "pick_decision_option",
      decision,
      optionId: "opt_compact",
      optionIndex: 1,
    });
    // Y, A, N work on Soft L2 approval
    expect(resolveNeedsYouTriageShortcut({ key: "y" }, { cards, focusedIndex: 1 })).toEqual({
      type: "approve_once",
      approval: soft1,
    });
    expect(resolveNeedsYouTriageShortcut({ key: "a" }, { cards, focusedIndex: 1 })).toEqual({
      type: "approve_session",
      approval: soft1,
    });
    expect(resolveNeedsYouTriageShortcut({ key: "n" }, { cards, focusedIndex: 1 })).toEqual({
      type: "deny_approval",
      approval: soft1,
    });
    // HARD SECURITY INVARIANT: `A` (allow_session) is strictly BLOCKED on Hard L2!
    expect(resolveNeedsYouTriageShortcut({ key: "a" }, { cards, focusedIndex: 2 })).toBeNull();
    // `Y` (allow_once) and `N` (reject) remain allowed for explicit single confirmation on Hard L2
    expect(resolveNeedsYouTriageShortcut({ key: "y" }, { cards, focusedIndex: 2 })).toEqual({
      type: "approve_once",
      approval: hardExplicit,
    });

    // Strictly disabled when focus is inside an input/textarea
    const fakeInput = {
      tagName: "INPUT",
      closest: () => null,
    } as unknown as Element;
    expect(
      resolveNeedsYouTriageShortcut(
        { key: "y", target: fakeInput },
        { cards, focusedIndex: 1, activeElement: fakeInput },
      ),
    ).toBeNull();

    // Both NeedsYouView and NeedsYouDrawer render the shared engine with Craft 3.0 left accent rails & Soft L2 batch bar
    const inbox: InboxPayload = {
      generatedAt: 1_750_000_200_000,
      pendingApprovals: [soft1, hardExplicit],
      pendingDecisions: [decision],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 3,
    };

    const fullViewHtml = renderToStaticMarkup(
      createElement(NeedsYouView, {
        hubUrl: "http://127.0.0.1:8787",
        inbox,
        bots: [makeBot()],
        nodes: [makeNode()],
        sessions: [makeSession()],
        onOpenSession: () => undefined,
        onOpenNodes: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(fullViewHtml).toContain('data-testid="needs-you-triage-engine"');
    expect(fullViewHtml).toContain('data-testid="needs-you-batch-approve-soft-l2-btn"');
    expect(fullViewHtml).toContain("已自动排除 1 项高危必审 (Hard L2)");
    expect(fullViewHtml).toContain("nous-triage-card nous-triage-rail-danger");
    expect(fullViewHtml).toContain("nous-triage-card nous-triage-rail-warn");
    expect(fullViewHtml).toContain('data-testid="approval-risk-summary"');

    const drawerHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        inbox,
        bots: [makeBot()],
        nodes: [makeNode()],
        onOpenSession: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="drawer-triage-engine"');
    expect(drawerHtml).toContain('data-testid="needs-you-batch-approve-soft-l2-btn"');

    // Verify massive deduplication: both view & drawer are slim shells delegating to NeedsYouTriageEngine
    const viewLines = readFileSync(join(SRC_ROOT, "views", "NeedsYouView.tsx"), "utf-8").split("\n").length;
    const drawerLines = readFileSync(
      join(SRC_ROOT, "components", "layout", "NeedsYouDrawer.tsx"),
      "utf-8",
    ).split("\n").length;
    expect(viewLines).toBeLessThan(350);
    expect(drawerLines).toBeLessThan(350);
  });

  it("4. SplitSessionPane eliminates the 34px header strip and integrates split controls directly into 48px ConversationHeader", () => {
    const bot = makeBot({ id: "bot_2", name: "ReviewBot" });
    const node = makeNode();
    const sess = makeSession({ id: "sess_split_2", botId: bot.id, title: "Right Pane Session" });

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SplitSessionPane, {
          hubUrl: "http://127.0.0.1:8787",
          resolvedTheme: "light",
          session: sess,
          focused: true,
          inspectorOpen: false,
          nodes: [node],
          bots: [bot],
          sessions: [sess],
          projects: [],
          workstreams: [],
          inbox: null,
          nodeById: new Map([[node.id, node]]),
          liveTextBySession: {},
          liveThinkingBySession: {},
          liveStepUsageBySession: {},
          liveRolloverEvent: null,
          eventTick: 0,
          lastEventSessionId: null,
          reconnectTick: 0,
          onFocusPane: () => undefined,
          onSwapPanes: () => undefined,
          onPromoteToPrimary: () => undefined,
          onCloseSplit: () => undefined,
          onChangeSplitSession: () => undefined,
          onOpenFile: () => undefined,
          onOpenBot: () => undefined,
          onOpenWorkstream: () => undefined,
          onPromoteToWorkstream: () => undefined,
          onOpenBrowserTakeover: () => undefined,
          onOpenInspector: () => undefined,
          onCreateNewSessionForBot: () => undefined,
          onRefresh: () => undefined,
          onConsumeLiveRollover: () => undefined,
        }),
      ),
    );

    // Zero redundant 34px strip above ConversationStage
    expect(html).not.toContain('data-testid="split-pane-strip"');
    expect(html).not.toContain("nous-split-pane-strip");
    // Controls are integrated directly inside ConversationHeader
    expect(html).toContain('data-testid="conversation-header"');
    expect(html).toContain('data-testid="split-pane-header-controls"');
    expect(html).toContain('data-testid="split-pane-swap-btn"');
    expect(html).toContain('data-testid="split-pane-promote-btn"');
    expect(html).toContain('data-testid="split-pane-close-btn"');
  });

  it("5. Windows Topbar Fusion eliminates 34px bar & offset hacks, and SpotlightHudView wires set_spotlight_pinned_or_busy blur guard", async () => {
    expect(CUSTOM_TITLEBAR_HEIGHT_PX).toBe(0);
    expect(computeToastTopOffset(true)).toBe(56);

    const fusedHtml = renderToStaticMarkup(
      createElement(DesktopChromeFrame, {
        customTitlebar: true,
        macVibrancy: false,
        children: createElement("div", { "data-testid": "workbench-child" }, "Body"),
      }),
    );
    expect(fusedHtml).toContain('data-titlebar-mode="fused"');
    expect(fusedHtml).toContain("nous-win-topbar-fused");
    expect(fusedHtml).toContain('data-testid="desktop-titlebar-drag"');
    expect(fusedHtml).toContain("data-tauri-drag-region");
    expect(fusedHtml).toContain('data-testid="win-btn-minimize"');
    expect(fusedHtml).toContain('data-testid="win-btn-maximize"');
    expect(fusedHtml).toContain('data-testid="win-btn-close"');

    const controlsHtml = renderToStaticMarkup(createElement(WindowControls, { title: "Nous" }));
    expect(controlsHtml).toContain("nous-win-topbar-fused");

    const chromeCss = readFileSync(join(SRC_ROOT, "styles", "desktop-chrome-v2.css"), "utf-8");
    expect(chromeCss).not.toContain("top: 34px !important");
    expect(chromeCss).not.toContain("top: var(--custom-titlebar-height) !important");
    expect(chromeCss).toContain("nous-win-rightmost-topbar");

    // SpotlightHudView renders pin toggle and wires set_spotlight_pinned_or_busy IPC
    const spotlightHtml = renderToStaticMarkup(
      createElement(SpotlightHudView, {
        hubUrl: "http://127.0.0.1:8787",
        bots: [makeBot()],
        nodes: [makeNode()],
        inbox: null,
      }),
    );
    expect(spotlightHtml).toContain('data-testid="spotlight-pin-btn"');
    expect(spotlightHtml).toContain('data-pinned="false"');

    // Bridge wrapper invokes `set_spotlight_pinned_or_busy` on Tauri and degrades cleanly on Web
    expect(await setSpotlightPinnedOrBusy(true)).toBe(false);
    const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) =>
      Boolean(args?.pinnedOrBusy),
    );
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke } };
    try {
      expect(await setSpotlightPinnedOrBusy(true)).toBe(true);
      expect(await setSpotlightPinnedOrBusy(false)).toBe(false);
      expect(invoke).toHaveBeenCalledWith("set_spotlight_pinned_or_busy", { pinnedOrBusy: true });
      expect(invoke).toHaveBeenCalledWith("set_spotlight_pinned_or_busy", { pinnedOrBusy: false });
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
