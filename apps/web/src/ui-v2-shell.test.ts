import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  NodeSummary,
  ProjectSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import { computeContextWaterLevel, foldRolloverChains } from "./lib/rollover-chains.js";
import {
  CockpitSidebar,
  computeRecentSidebarChains,
  SIDEBAR_TABS,
} from "./components/layout/CockpitSidebar.js";
import { SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import {
  CommandPalette,
  commandPaletteFilter,
  parseCommandPaletteScope,
} from "./components/CommandPalette.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import {
  buildShortcutGroups,
  ShortcutCheatSheetModal,
} from "./components/ui/ShortcutCheatSheetModal.js";

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "planner",
    name: "Planner Bot",
    defaultNodeId: "node_1",
    defaultProvider: "claude-code",
    defaultModel: "claude-sonnet-4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/bots/planner",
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
    lastHeartbeat: 1_700_000_100_000,
    capabilities: {
      acpProviders: ["claude-code"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: "proj_1",
    name: "nous-core",
    nodeId: "node_1",
    repoPath: "/workspace/nous-core",
    defaultBranch: "main",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "UI v2 Calm Precision Overhaul",
    status: "active",
    phase: "in_progress",
    briefMd: "Calm Precision shell redesign",
    tags: [],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 0,
    docCount: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Refactor sidebar navigation and calm visual hierarchy",
    provider: "claude-code",
    model: "claude-sonnet-4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 64_000,
    totalCachedTokens: 48_000,
    totalOutputTokens: 4_200,
    createdAt: 1_700_000_000_000,
    updatedAt: Date.now() - 120_000,
    ...overrides,
  };
}

describe("UI v2 Calm Precision Design System & Shell", () => {
  it("defines Calm Precision 2.0 light/obsidian dark tokens, motion tokens, and reduced-motion guard in index.css", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(srcRoot, "styles", "index.css"), "utf8");

    // Warm Alabaster 4-plane light tokens (Nous Craft 3.0)
    expect(css).toContain("--bg-canvas: #f8f8fa;");
    expect(css).toContain("--bg-sidebar: #f1f2f5;");
    expect(css).toContain("--bg-surface: #ffffff;");
    expect(css).toContain("--bg-elevated: #ffffff;");
    expect(css).toContain("--text-primary: #18181b;");
    expect(css).toContain("--accent-btn-bg: #18181b;");

    // Linear Obsidian 4-plane dark tokens (Nous Craft 3.0)
    expect(css).toContain("--bg-canvas: #090a0d;");
    expect(css).toContain("--bg-sidebar: #0e1015;");
    expect(css).toContain("--bg-surface: #14171f;");
    expect(css).toContain("--bg-elevated: #1b1f2b;");
    expect(css).toContain("--accent-btn-bg: #f2f3f5;");
    expect(css).toContain("--accent-btn-fg: #090a0d;");

    // Typography, radii, motion & reusable primitives
    expect(css).toContain("--font-size-md: 14.5px;");
    expect(css).toContain("--font-size-lg: 17px;");
    expect(css).toContain("--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);");
    expect(css).toContain("--duration-fast: 120ms;");
    expect(css).toContain("--duration-base: 180ms;");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".nous-card");
    expect(css).toContain(".nous-popover");
    expect(css).toContain(".nous-icon-btn");
  });

  it("SidebarSessionRow renders 2-line layout with title isolated on Line 1 and single '...' menu trigger", () => {
    const sess = makeSession({
      id: "sess_long_title",
      title: "Implement Calm Precision Sidebar 2.0 without one-character truncation",
      status: "running",
      derivedState: "running",
    });
    const chain = foldRolloverChains([sess])[0]!;

    const html = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain,
        section: "temp",
        showBotBadge: true,
        active: true,
        botName: "Planner Bot",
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

    // Line 1 title element exists cleanly separate from Line 2 metadata
    expect(html).toContain('data-testid="sidebar-session-row-title"');
    expect(html).toContain('data-testid="sidebar-session-row-meta"');
    expect(html).toContain("Implement Calm Precision Sidebar 2.0 without one-character truncation");

    // Bot name & derived state pill appear inside Line 2 metadata (after title), not before title
    const titleIdx = html.indexOf('data-testid="sidebar-session-row-title"');
    const metaIdx = html.indexOf('data-testid="sidebar-session-row-meta"');
    const botIdx = html.indexOf("Planner Bot", metaIdx);
    const pillIdx = html.indexOf('data-testid="sidebar-derived-state-pill"');
    expect(titleIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBeGreaterThan(titleIdx);
    expect(botIdx).toBeGreaterThan(metaIdx);
    expect(pillIdx).toBeGreaterThan(metaIdx);

    // Single '...' action trigger button instead of 4 crowded inline row icon buttons
    expect(html).toContain('data-testid="sidebar-row-menu-trigger"');
    expect(html).not.toContain('aria-label="重命名会话"');
    expect(html).not.toContain('aria-label="归档会话"');
    expect(html).not.toContain('aria-label="删除会话"');
  });

  it("CockpitSidebar uses 4-tab segmented switcher, deduplicates recent chains, and keeps footer single-row unless browser takeover pending", () => {
    const bot = makeBot();
    const node = makeNode();
    const proj = makeProject();
    const ws = makeWorkstream();
    const wsSess = makeSession({
      id: "sess_ws",
      title: "Workstream bound session",
      workstreamId: ws.id,
      updatedAt: Date.now() - 60_000,
    });
    const tempSess = makeSession({
      id: "sess_temp",
      title: "Standalone temp session",
      workstreamId: null,
      updatedAt: Date.now() - 30_000,
    });
    const folded = foldRolloverChains([wsSess, tempSess]);
    const tempFolded = foldRolloverChains([tempSess]);

    // Pure deduplication check: excluding an expanded workstream lane prevents duplicate rows
    const deduped = computeRecentSidebarChains({
      foldedNonArchivedChains: folded,
      tempSessionChains: tempFolded,
      excludedLogicalLaneIds: new Set(["sess_ws"]),
    });
    expect(deduped.map((c) => c.logicalLaneId)).toEqual(["sess_temp"]);

    const baseProps = {
      hubUrl: "http://127.0.0.1:4317",
      activeProfile: "default",
      switchingHub: false,
      hubSwitcherOpen: false,
      onHubSwitcherOpenChange: () => undefined,
      localProfiles: [],
      savedHubs: [],
      isMacOverlay: false,
      isMobileViewport: false,
      resolvedTheme: "light" as const,
      route: { kind: "session", sessionId: wsSess.id } as const,
      lastBotSubTab: "chats" as const,
      activeSession: wsSess,
      effectiveHighlightedSection: "workstream" as const,
      activeWorkstreams: [ws],
      archivedWorkstreams: [],
      nonArchivedSessions: [wsSess, tempSess],
      foldedNonArchivedChains: folded,
      tempSessionChains: tempFolded,
      bots: [bot],
      projects: [proj],
      nodes: [node],
      nodeById: new Map([[node.id, node]]),
      botById: new Map([[bot.id, bot]]),
      inboxBadgeCount: 1,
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
    };

    // 1. Default "最近" tab renders 4 tabs, + 新建对话, single-row footer, NO browser alert when count === 0, and ZERO duplicate wsSess
    const recentHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...baseProps, initialTab: "recent" }),
    );
    expect(SIDEBAR_TABS.map((t) => t.label)).toEqual(["最近", "需求", "军团", "项目"]);
    expect(recentHtml).toContain('id="sidebar-new-chat-btn"');
    expect(recentHtml).toContain('data-testid="sidebar-view-tabs"');
    expect(recentHtml).toContain('data-testid="sidebar-footer-strip"');
    expect(recentHtml).not.toContain('data-testid="sidebar-browser-takeover-alert"');
    // wsSess appears strictly once as a rendered row title (inside expanded active workstream, deduplicated from recent list)
    expect(recentHtml.match(/>Workstream bound session</g)?.length).toBe(1);
    expect(recentHtml.match(/>Standalone temp session</g)?.length).toBe(1);

    // 2. When pendingTakeoverCount > 0, contextual browser takeover alert appears cleanly above footer
    const alertHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...baseProps, pendingTakeoverCount: 2, initialTab: "recent" }),
    );
    expect(alertHtml).toContain('data-testid="sidebar-browser-takeover-alert"');
    expect(alertHtml).toContain("浏览器待接管");

    // 3. Dedicated tabs render their respective sections cleanly
    const botsHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...baseProps, initialTab: "bots" }),
    );
    expect(botsHtml).toContain('data-testid="sidebar-bots-panel"');
    expect(botsHtml).toContain("Planner Bot");

    const projectsHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...baseProps, initialTab: "projects" }),
    );
    expect(projectsHtml).toContain('data-testid="sidebar-projects-panel"');
    expect(projectsHtml).toContain("nous-core");
  });

  it("ConversationHeader slims right-zone controls to 3 focused actions while preserving title, water-level, and dialogs", () => {
    const bot = makeBot();
    const node = makeNode();
    const proj = makeProject();
    const ws = makeWorkstream();
    const sess = makeSession({
      branchName: "feat/ui-v2-calm",
      workstreamId: ws.id,
      stageTag: "开发",
      worktreePath: "/workspace/wt-ui-v2",
    });
    const waterLevel = computeContextWaterLevel(96_000, 200_000);

    const html = renderToStaticMarkup(
      createElement(ConversationHeader, {
        session: sess,
        bot,
        node,
        project: proj,
        activeStreamSessionId: sess.id,
        topBarLeftInset: 14,
        isMacOverlay: false,
        inspectorOpen: true,
        editingTitle: false,
        setEditingTitle: () => undefined,
        titleDraft: sess.title ?? "",
        setTitleDraft: () => undefined,
        onSaveTitle: async () => undefined,
        onRefreshTitleFromGoal: async () => undefined,
        linkedWorkstream: ws,
        selectableWorkstreams: [ws],
        delegationChildCount: 0,
        workstreamModalOpen: false,
        setWorkstreamModalOpen: () => undefined,
        wsDraftId: ws.id,
        setWsDraftId: () => undefined,
        wsDraftStageTag: "开发",
        setWsDraftStageTag: () => undefined,
        wsDraftContextMode: "standard",
        setWsDraftContextMode: () => undefined,
        wsIncludeSubtree: true,
        setWsIncludeSubtree: () => undefined,
        savingWsLink: false,
        onOpenWorkstreamModal: () => undefined,
        onSaveWorkstreamLink: async () => undefined,
        onDetachWorkstream: async () => undefined,
        onOpenForkModal: () => undefined,
        onConfirmFork: async () => undefined,
        setForkModalOpen: () => undefined,
        contextWaterLevel: waterLevel,
        rolloverChainInfo: {
          segments: [sess],
          currentIdx: 0,
          latestSegment: sess,
          isViewingOlderSegment: false,
          targetLatestSessionId: sess.id,
        },
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
        onOpenInspector: () => undefined,
      }),
    );

    // Extract right-zone actions slice and verify strictly 3 top-level buttons when inspectorOpen=true
    // (Context Ring, Inspector Toggle, Overflow •••) — zero duplicate SideChat button!
    const actionsStart = html.indexOf('data-testid="conversation-header-actions"');
    expect(actionsStart).toBeGreaterThan(-1);
    const actionsSlice = html.slice(actionsStart);
    const rightButtons = actionsSlice.match(/<button\b/g) ?? [];
    expect(rightButtons.length).toBe(3);
    expect(actionsSlice).not.toContain('data-testid="header-sidechat-toggle"');

    // When Right Inspector is collapsed (`inspectorOpen: false`), 1-click SideChat toggle appears cleanly
    const collapsedHtml = renderToStaticMarkup(
      createElement(ConversationHeader, {
        session: sess,
        bot,
        node,
        project: proj,
        activeStreamSessionId: sess.id,
        topBarLeftInset: 14,
        isMacOverlay: false,
        inspectorOpen: false,
        editingTitle: false,
        setEditingTitle: () => undefined,
        titleDraft: sess.title ?? "",
        setTitleDraft: () => undefined,
        onSaveTitle: async () => undefined,
        onRefreshTitleFromGoal: async () => undefined,
        linkedWorkstream: ws,
        selectableWorkstreams: [ws],
        delegationChildCount: 0,
        workstreamModalOpen: false,
        setWorkstreamModalOpen: () => undefined,
        wsDraftId: ws.id,
        setWsDraftId: () => undefined,
        wsDraftStageTag: "开发",
        setWsDraftStageTag: () => undefined,
        wsDraftContextMode: "standard",
        setWsDraftContextMode: () => undefined,
        wsIncludeSubtree: true,
        setWsIncludeSubtree: () => undefined,
        savingWsLink: false,
        onOpenWorkstreamModal: () => undefined,
        onSaveWorkstreamLink: async () => undefined,
        onDetachWorkstream: async () => undefined,
        onOpenForkModal: () => undefined,
        onConfirmFork: async () => undefined,
        setForkModalOpen: () => undefined,
        contextWaterLevel: waterLevel,
        rolloverChainInfo: {
          segments: [sess],
          currentIdx: 0,
          latestSegment: sess,
          isViewingOlderSegment: false,
          targetLatestSessionId: sess.id,
        },
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
        onOpenInspector: () => undefined,
      }),
    );
    const collapsedActionsSlice = collapsedHtml.slice(
      collapsedHtml.indexOf('data-testid="conversation-header-actions"'),
    );
    expect((collapsedActionsSlice.match(/<button\b/g) ?? []).length).toBe(4);
    expect(collapsedActionsSlice).toContain('data-testid="header-sidechat-toggle"');

    expect(actionsSlice).toContain('data-testid="context-water-level"');
    expect(actionsSlice).toContain("48%");
    expect(actionsSlice).toContain('data-testid="header-inspector-toggle-btn"');
    expect(actionsSlice).toContain('data-active="true"');
    expect(actionsSlice).toContain('data-testid="chat-topbar-overflow-btn"');

    // Title, refresh button, and single muted subtitle line with branch + workstream chip are preserved
    expect(html).toContain('class="nous-chat-topbar-title"');
    expect(html).toContain('data-testid="refresh-title-from-goal-btn"');
    expect(html).toContain('data-testid="header-workstream-chip"');
    expect(html).toContain("feat/ui-v2-calm");
  });

  it("CommandPalette prefix scoping ('>', '@', '#') and filter work accurately and render shortcut hints", () => {
    expect(parseCommandPaletteScope("> 深色")).toEqual({
      scope: "commands",
      prefix: ">",
      cleanQuery: "深色",
    });
    expect(parseCommandPaletteScope("@planner")).toEqual({
      scope: "bots",
      prefix: "@",
      cleanQuery: "planner",
    });
    expect(parseCommandPaletteScope("# UI v2")).toEqual({
      scope: "workstreams_projects",
      prefix: "#",
      cleanQuery: "UI v2",
    });
    expect(parseCommandPaletteScope("plain query")).toEqual({
      scope: "all",
      prefix: null,
      cleanQuery: "plain query",
    });

    // Bare scope prefixes match all items inside that scope
    expect(commandPaletteFilter("action toggle theme 深色", ">")).toBe(1);
    expect(commandPaletteFilter("bot Planner Bot", "@")).toBe(1);
    expect(commandPaletteFilter("project nous-core", "#")).toBe(1);
    // Scoped search terms match cleanly without the prefix blocking match
    expect(commandPaletteFilter("action toggle theme 深色", ">深色")).toBeGreaterThan(0.5);
    expect(commandPaletteFilter("bot Planner Bot", "@plan")).toBeGreaterThan(0.5);
    expect(commandPaletteFilter("project nous-core", "#other")).toBe(0);

    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:4317",
        bots: [makeBot()],
        projects: [makeProject()],
        sessions: [makeSession()],
        workstreams: [makeWorkstream()],
        theme: "light",
        inboxCount: 2,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onSelectWorkstream: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="cmdk-scope-hints"');
    expect(html).toContain("系统命令");
    expect(html).toContain("Bot 军团");
    expect(html).toContain("需求/项目");
    expect(html).toContain('class="nous-kbd"');
  });

  it("classifyCockpitShortcut handles Cmd+[/], Cmd+J, Cmd+Shift+I, '?' and respects editable/IME/modal guards", () => {
    const baseCtx = {
      inspectorOpen: false,
      hasModalOpen: false,
      isEditable: false,
      isTauri: false,
      isMac: true,
    };

    expect(classifyCockpitShortcut({ key: "[", metaKey: true }, baseCtx)).toBe("history_back");
    expect(classifyCockpitShortcut({ key: "]", metaKey: true }, baseCtx)).toBe("history_forward");
    expect(classifyCockpitShortcut({ key: "j", metaKey: true }, baseCtx)).toBeNull();
    expect(
      classifyCockpitShortcut({ key: "I", metaKey: true, shiftKey: true }, baseCtx),
    ).toBe("toggle_needs_you_drawer");
    expect(
      classifyCockpitShortcut({ key: "I", ctrlKey: true, shiftKey: true }, { ...baseCtx, isMac: false }),
    ).toBe("toggle_needs_you_drawer");
    expect(classifyCockpitShortcut({ key: "?" }, baseCtx)).toBe("toggle_shortcut_cheatsheet");

    // Editable / terminal element guard blocks '?', Cmd+[, Cmd+], Cmd+N
    expect(classifyCockpitShortcut({ key: "?" }, { ...baseCtx, isEditable: true })).toBeNull();
    expect(
      classifyCockpitShortcut({ key: "[", metaKey: true }, { ...baseCtx, isEditable: true }),
    ).toBeNull();
    expect(
      classifyCockpitShortcut({ key: "]", metaKey: true }, { ...baseCtx, isEditable: true }),
    ).toBeNull();
    expect(
      classifyCockpitShortcut({ key: "n", metaKey: true }, { ...baseCtx, isEditable: true }),
    ).toBeNull();

    // Open modal guard blocks '?' unless the ONLY open modal is ShortcutCheatSheetModal itself (so second '?' closes it)
    expect(classifyCockpitShortcut({ key: "?" }, { ...baseCtx, hasModalOpen: true })).toBeNull();
    expect(
      classifyCockpitShortcut(
        { key: "?" },
        { ...baseCtx, hasModalOpen: true, shortcutCheatSheetOpen: true },
      ),
    ).toBe("toggle_shortcut_cheatsheet");
    // Esc while ShortcutCheatSheetModal is open must NOT also close RightInspector behind it
    expect(
      classifyCockpitShortcut(
        { key: "Escape" },
        { ...baseCtx, inspectorOpen: true, hasModalOpen: true, shortcutCheatSheetOpen: true },
      ),
    ).toBeNull();

    // IME composition guard blocks every shortcut
    expect(
      classifyCockpitShortcut({ key: "k", metaKey: true, isComposing: true }, baseCtx),
    ).toBeNull();
    expect(
      classifyCockpitShortcut({ key: "?", keyCode: 229 }, baseCtx),
    ).toBeNull();

    // ShortcutCheatSheetModal groups cover Navigation, Conversation, Workspace
    const macGroups = buildShortcutGroups(true);
    expect(macGroups.map((g) => g.id)).toEqual(["navigation", "conversation", "workspace"]);
    expect(macGroups[0]!.items.some((i) => i.keys.includes("⌘K"))).toBe(true);
    expect(macGroups[2]!.items.some((i) => i.keys.includes("?"))).toBe(true);
    const modalHtml = renderToStaticMarkup(createElement(ShortcutCheatSheetModal, { open: false }));
    expect(typeof modalHtml).toBe("string");
  });
});
