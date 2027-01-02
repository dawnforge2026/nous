import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { InspectorSidechatPane } from "./components/inspector/InspectorSidechatPane.js";
import { CockpitSidebar } from "./components/layout/CockpitSidebar.js";
import {
  SidebarSessionRow,
  SidebarSidechatRunningBadge,
} from "./components/layout/SidebarSessionRow.js";
import { applyParentActiveSidechatsCountUpdate } from "./hooks/useHubWebSocket.js";
import type {
  BotSummary,
  NodeSummary,
  ProjectSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import { foldRolloverChains } from "./lib/rollover-chains.js";

const mockNode: NodeSummary = {
  id: "node_1",
  name: "Mac Studio",
  platform: "darwin",
  arch: "arm64",
  status: "online",
  lastHeartbeat: Date.now(),
  capabilities: {
    acpProviders: ["codex-acp"],
    herdrCore: false,
    agentBrowser: false,
    osSandbox: "none",
    cow: "none",
  },
};

const mockBot: BotSummary = {
  id: "bot_1",
  slug: "dev",
  name: "DevBot",
  defaultNodeId: mockNode.id,
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5.4",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  permissionMode: "auto_edit",
  homeDir: "/workspace",
};

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = Date.now();
  return {
    id: "sess_parent_1",
    botId: mockBot.id,
    nodeId: mockNode.id,
    rootSessionId: "sess_parent_1",
    title: "Refactor auth pipeline",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    status: "idle",
    derivedState: "idle",
    turnCount: 2,
    totalInputTokens: 500,
    totalCachedTokens: 0,
    totalOutputTokens: 150,
    createdAt: now - 60_000,
    updatedAt: now,
    ...overrides,
  };
}

describe("SideChat Sync UX: Concrete Permission Picker, Running Badges & WS Parent Count Updates", () => {
  it("renders SidebarSessionRow with pulsing running dot and '旁聊运行中' / '旁聊 ×2' pill when parent is idle and activeSidechatsCount > 0", () => {
    const idleWithOne = makeSession({ status: "idle", derivedState: "idle", activeSidechatsCount: 1 });
    const [chainOne] = foldRolloverChains([idleWithOne]);
    const htmlOne = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain: chainOne!,
        section: "temp",
        active: false,
        botName: mockBot.name,
        isRenaming: false,
        renameDraft: "",
        onChangeRenameDraft: vi.fn(),
        onStartRename: vi.fn(),
        onCancelRename: vi.fn(),
        onCommitRename: vi.fn(async () => {}),
        onNavigate: vi.fn(),
        onTogglePin: vi.fn(async () => {}),
        onArchive: vi.fn(async () => {}),
        onDelete: vi.fn(async () => {}),
      }),
    );

    expect(htmlOne).toContain('data-testid="sidebar-sidechat-running-badge"');
    expect(htmlOne).toContain('data-active-sidechats-count="1"');
    expect(htmlOne).toContain("旁聊运行中");
    expect(htmlOne).toContain('class="status-dot running"');

    const idleWithTwo = makeSession({
      id: "sess_parent_2",
      status: "idle",
      derivedState: "idle",
      activeSidechatsCount: 2,
    });
    const [chainTwo] = foldRolloverChains([idleWithTwo]);
    const htmlTwo = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain: chainTwo!,
        section: "temp",
        active: false,
        botName: mockBot.name,
        isRenaming: false,
        renameDraft: "",
        onChangeRenameDraft: vi.fn(),
        onStartRename: vi.fn(),
        onCancelRename: vi.fn(),
        onCommitRename: vi.fn(async () => {}),
        onNavigate: vi.fn(),
        onTogglePin: vi.fn(async () => {}),
        onArchive: vi.fn(async () => {}),
        onDelete: vi.fn(async () => {}),
      }),
    );

    expect(htmlTwo).toContain('data-testid="sidebar-sidechat-running-badge"');
    expect(htmlTwo).toContain('data-active-sidechats-count="2"');
    expect(htmlTwo).toContain("旁聊 ×2");
    expect(htmlTwo).toContain('class="status-dot running"');

    const idleWithZero = makeSession({ id: "sess_parent_3", activeSidechatsCount: 0 });
    const [chainZero] = foldRolloverChains([idleWithZero]);
    const htmlZero = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain: chainZero!,
        section: "temp",
        active: false,
        botName: mockBot.name,
        isRenaming: false,
        renameDraft: "",
        onChangeRenameDraft: vi.fn(),
        onStartRename: vi.fn(),
        onCancelRename: vi.fn(),
        onCommitRename: vi.fn(async () => {}),
        onNavigate: vi.fn(),
        onTogglePin: vi.fn(async () => {}),
        onArchive: vi.fn(async () => {}),
        onDelete: vi.fn(async () => {}),
      }),
    );

    expect(htmlZero).not.toContain('data-testid="sidebar-sidechat-running-badge"');
    expect(htmlZero).not.toContain('class="status-dot running"');
    expect(renderToStaticMarkup(createElement(SidebarSidechatRunningBadge, { count: 0 }))).toBe("");
  });

  it("renders running SideChat indicator in CockpitSidebar Workstream rows, Project rows, and auto-expands Bot group header", () => {
    const ws: WorkstreamSummary = {
      id: "ws_1",
      title: "Checkout Overhaul",
      status: "active",
      phase: "in_progress",
      activeSessionCount: 1,
      totalSessionCount: 1,
      activeWorktreeCount: 0,
      docCount: 0,
      briefMd: "",
      tags: [],
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
    };
    const proj: ProjectSummary = {
      id: "proj_1",
      name: "nous-core",
      nodeId: mockNode.id,
      repoPath: "/workspace/nous",
      defaultBranch: "main",
      nodeOnline: true,
      activeSessionCount: 1,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
    };
    const idleWithSidechat = makeSession({
      id: "sess_ws_proj_1",
      workstreamId: ws.id,
      projectId: proj.id,
      branchName: "feat/sidechat-indicator",
      status: "idle",
      derivedState: "idle",
      activeSidechatsCount: 1,
    });
    const folded = foldRolloverChains([idleWithSidechat]);

    const sharedProps = {
      hubUrl: "http://127.0.0.1:8787",
      activeProfile: "work",
      switchingHub: false,
      hubSwitcherOpen: false,
      onHubSwitcherOpenChange: vi.fn(),
      localProfiles: [],
      savedHubs: [],
      isMacOverlay: false,
      isMobileViewport: false,
      resolvedTheme: "dark" as const,
      route: { kind: "session", sessionId: idleWithSidechat.id } as const,
      lastBotSubTab: "chats" as const,
      activeSession: idleWithSidechat,
      effectiveHighlightedSection: "workstream" as const,
      activeWorkstreams: [ws],
      archivedWorkstreams: [],
      nonArchivedSessions: [idleWithSidechat],
      foldedNonArchivedChains: folded,
      tempSessionChains: [],
      bots: [mockBot],
      projects: [proj],
      nodes: [mockNode],
      nodeById: new Map([[mockNode.id, mockNode]]),
      botById: new Map([[mockBot.id, mockBot]]),
      inboxBadgeCount: 0,
      pendingTakeoverCount: 0,
      pendingApprovalsByWorkstreamId: new Map<string, number>(),
      pendingApprovalSessionIds: new Set<string>(),
      totalWorkstreamPendingApprovals: 0,
      wsConnected: true,
      onlineNodes: 1,
      renamingSessionId: null,
      renameDraft: "",
      onChangeRenameDraft: vi.fn(),
      onStartRename: vi.fn(),
      onCancelRename: vi.fn(),
      onCommitRename: vi.fn(async () => {}),
      onTogglePinSession: vi.fn(async () => {}),
      onArchiveSession: vi.fn(async () => {}),
      onDeleteSession: vi.fn(async () => {}),
      onNavigate: vi.fn(),
      onToggleTheme: vi.fn(),
      onHideSidebar: vi.fn(),
      onCloseMobileDrawer: vi.fn(),
      onOpenCmdk: vi.fn(),
      onOpenCreateWorkstream: vi.fn(),
      onOpenCreateBot: vi.fn(),
      onOpenCreateProject: vi.fn(),
      onCreateSessionForBot: vi.fn(async () => {}),
      onConnectLocalProfile: vi.fn(async () => {}),
      onConnectSavedHub: vi.fn(async () => {}),
      onDisconnect: vi.fn(async () => {}),
    };

    // 1. Workstream inline session row
    const wsHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...sharedProps, initialTab: "workstreams" }),
    );
    expect(wsHtml).toContain('data-testid="sidebar-sidechat-running-badge"');
    expect(wsHtml).toContain("旁聊运行中");
    expect(wsHtml).toContain('class="status-dot running"');

    // 2. Project inline session row
    const projHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, { ...sharedProps, initialTab: "projects" }),
    );
    expect(projHtml).toContain('data-testid="sidebar-sidechat-running-badge"');
    expect(projHtml).toContain("旁聊运行中");
    expect(projHtml).toContain('class="status-dot running"');

    // 3. Bot group header: even on inbox route (not active session), running SideChat expands the Bot group and marks it running
    const botsHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        ...sharedProps,
        route: { kind: "inbox" },
        activeSession: null,
        effectiveHighlightedSection: null,
        initialTab: "bots",
      }),
    );
    expect(botsHtml).toContain(`data-testid="sidebar-bot-group-${mockBot.id}" data-expanded="true"`);
    expect(botsHtml).toContain('class="status-dot running"');
    expect(botsHtml).toContain("ui-badge ui-badge-accent");
  });

  it("updates parent activeSidechatsCount immediately from WS payload helper and preserves ref on no-op", () => {
    const parent = makeSession({ id: "sess_p1", activeSidechatsCount: 0 });
    const other = makeSession({ id: "sess_other", activeSidechatsCount: 0 });
    const initial = [parent, other];

    const updated = applyParentActiveSidechatsCountUpdate(initial, {
      parentSessionId: "sess_p1",
      parentActiveSidechatsCount: 2,
    });
    expect(updated).not.toBe(initial);
    expect(updated[0]?.activeSidechatsCount).toBe(2);
    expect(updated[1]).toBe(other);

    // Same value preserves original array reference
    const noop = applyParentActiveSidechatsCountUpdate(updated, {
      parentSessionId: "sess_p1",
      parentActiveSidechatsCount: 2,
    });
    expect(noop).toBe(updated);

    // Decrement back to 0 when sidechat finishes/deletes
    const cleared = applyParentActiveSidechatsCountUpdate(updated, {
      parentSessionId: "sess_p1",
      parentActiveSidechatsCount: 0,
    });
    expect(cleared[0]?.activeSidechatsCount).toBe(0);

    // Malformed payloads are ignored safely
    expect(applyParentActiveSidechatsCountUpdate(initial, null)).toBe(initial);
    expect(
      applyParentActiveSidechatsCountUpdate(initial, { parentSessionId: "sess_p1" }),
    ).toBe(initial);
  });

  it("defaults InspectorSidechatPane permission pill to parent effective mode without any '跟随' label and respects non-owner read-only lock", () => {
    const autoEditParent = makeSession({ permissionMode: "auto_edit" });
    const html = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "dark",
        session: autoEditParent,
        bot: mockBot,
        node: mockNode,
        bots: [mockBot],
      }),
    );

    expect(html).toContain('data-testid="sidechat-permission-trigger"');
    expect(html).toContain('data-permission-mode="auto_edit"');
    expect(html).toContain('data-effective-permission-mode="auto_edit"');
    expect(html).toContain("Auto Edit");
    expect(html).not.toContain('data-permission-mode="inherit"');
    expect(html).not.toContain("跟随主会话");
    expect(html).not.toContain("跟随");

    const lockedParent = makeSession({
      permissionMode: "read_only",
      ownerLockedReadonly: true,
    });
    const lockedHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "dark",
        session: lockedParent,
        bot: mockBot,
        node: mockNode,
        bots: [mockBot],
      }),
    );
    expect(lockedHtml).toContain('data-permission-mode="read_only"');
    expect(lockedHtml).toContain('data-effective-permission-mode="read_only"');
    expect(lockedHtml).toContain('data-parent-readonly="true"');
    expect(lockedHtml).toContain("disabled");
  });
});
