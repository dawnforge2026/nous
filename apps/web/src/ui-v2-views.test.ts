import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // `@xterm/addon-fit` UMD bundle references `self` at module evaluation time in Node Vitest.
  if (typeof globalThis.self === "undefined") {
    (globalThis as unknown as Record<string, unknown>).self = globalThis;
  }
});
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { RightInspector, extractDelegatedChildIdsFromEvents } from "./components/RightInspector.js";
import { NeedsYouDrawer } from "./components/layout/NeedsYouDrawer.js";
import type {
  BotSummary,
  DurableEventRecord,
  InboxPayload,
  NodeSummary,
  SessionSummary,
  WorkstreamRecord,
} from "./lib/api.js";
import { formatSessionFallbackTitle, sanitizeSessionTitle } from "./lib/rollover-chains.js";
import { BotHubView } from "./views/BotHubView.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import {
  NEEDS_YOU_FILTER_TAXONOMY,
  NeedsYouView,
  buildVisibleNeedsYouFilterTabs,
} from "./views/NeedsYouView.js";
import { NodesView } from "./views/NodesView.js";
import { SettingsView } from "./views/SettingsView.js";
import { WorkstreamBriefTab } from "./views/workstream/WorkstreamBriefTab.js";
import { stripLeadingDuplicateHeading } from "./views/workstream/WorkstreamListView.js";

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
    homeDir: "/workspace",
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "dev-linux",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    cpuLoadPct: 36,
    memoryUsedMb: 4096,
    capabilities: {
      acpProviders: ["codex"],
      osSandbox: "bwrap",
      cow: "reflink",
      herdrCore: true,
      agentBrowser: true,
      chromiumAvailable: true,
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_alpha12345",
    botId: "bot_1",
    nodeId: "node_1",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    status: "idle",
    generation: 1,
    title: "Refactor inspector",
    turnCount: 3,
    totalInputTokens: 12_000,
    totalCachedTokens: 6_000,
    totalOutputTokens: 4_500,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
    ...overrides,
  };
}

describe("@nous/web UI v2: Right Inspector 2.0 & Secondary Views", () => {
  it("sanitizeSessionTitle strips <forwarded_message, <card title=, <image, [turn: and raw sess_xxx cleanly", () => {
    expect(
      sanitizeSessionTitle('<forwarded_message from="alice">排查线上告警</forwarded_message>'),
    ).toBe("排查线上告警");

    expect(
      sanitizeSessionTitle('<forwarded_message id="msg_12345" />'),
    ).toBe("");

    expect(
      sanitizeSessionTitle('<forwarded_message id="msg_12345" />', 64, "sess_9a8b7c6d5e"),
    ).toBe("未命名会话 · 9a8b7c6d");

    expect(
      sanitizeSessionTitle('<card title="发布流水线回归"></card>'),
    ).toBe("发布流水线回归");

    expect(
      sanitizeSessionTitle('<image key="img_abc" /> [turn:12] 修复构建脚本'),
    ).toBe("修复构建脚本");

    expect(
      sanitizeSessionTitle("[turn:abc999]"),
    ).toBe("");

    // Raw sess_xxx should never leak verbatim
    expect(sanitizeSessionTitle("sess_deadbeef1234")).toBe("");
    expect(sanitizeSessionTitle("sess_deadbeef1234", 48, "sess_deadbeef1234")).toBe(
      "未命名会话 · deadbeef",
    );
    expect(formatSessionFallbackTitle("sess_1122334455")).toBe("未命名会话 · 11223344");
  });

  it("RightInspector renders 5 fixed tabs, unified files/web preview sub-bar, and compact info pane without raw SOUL wall", () => {
    const bot = makeBot();
    const node = makeNode();
    const session = makeSession();

    const filesHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "files",
        onChangeTab: () => {},
        maximized: false,
        onToggleMaximize: () => {},
        onClose: () => {},
        session,
        bot,
        node,
        nodes: [node],
        bots: [bot],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => {},
        onPromoteChildToMain: () => {},
        onEditBotKnowledge: () => {},
        onRefresh: () => {},
      }),
    );

    // Exactly 5 fixed primary tabs in the top tablist (Files, Web, Diff, SideChat, Deliverables; terminal UI retired)
    expect(filesHtml).toContain('data-testid="inspector-tab-files"');
    expect(filesHtml).toContain('data-testid="inspector-tab-web"');
    expect(filesHtml).toContain('data-testid="inspector-tab-diff"');
    expect(filesHtml).toContain('data-testid="inspector-tab-sidechat"');
    expect(filesHtml).toContain('data-testid="inspector-tab-deliverables"');
    expect(filesHtml).toContain('data-testid="inspector-more-tabs-trigger"');
    expect(filesHtml).not.toContain('data-testid="inspector-tab-terminal"');
    expect(filesHtml).toContain("文件");
    expect(filesHtml).toContain("网页");
    expect(filesHtml).toContain("变更");
    expect(filesHtml).toContain("旁聊");
    expect(filesHtml).toContain("产物");
    expect(filesHtml).not.toContain(">终端<");

    // Redundant Level-2 preview sub-bar is eliminated
    expect(filesHtml).not.toContain('data-testid="inspector-preview-subbar"');

    // Info tab renders compact Session Context Card + 1-click knowledge edit button + collapsed accordions (no raw SOUL wall)
    const infoHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "info",
        onChangeTab: () => {},
        maximized: false,
        onToggleMaximize: () => {},
        onClose: () => {},
        session,
        bot,
        node,
        nodes: [node],
        bots: [bot],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => {},
        onPromoteChildToMain: () => {},
        onEditBotKnowledge: () => {},
        onRefresh: () => {},
      }),
    );
    expect(infoHtml).toContain('data-testid="inspector-session-context-card"');
    expect(infoHtml).toContain('data-testid="inspector-edit-bot-knowledge-btn"');
    expect(infoHtml).toContain("编辑 Bot 知识库 (SOUL)");
    expect(infoHtml).toContain('data-testid="inspector-soul-accordion"');
    expect(infoHtml).toContain('aria-expanded="false"');
    expect(infoHtml).not.toContain("_暂无 SOUL.md_");
  });

  it("extractDelegatedChildIdsFromEvents ignores federation remoteSessionId to prevent ghost 404 lookups", () => {
    const events: DurableEventRecord[] = [
      {
        eventId: "e1",
        seq: 1,
        generation: 1,
        sessionId: "sess_parent",
        turnIndex: 1,
        kind: "tool_call",
        createdAt: 1_750_000_000_000,
        payload: {
          callId: "call_fed",
          name: "nous_federation_delegate",
          input: { targetHub: "peer-hub", remoteSessionId: "sess_remote_ghost_1" },
        },
      },
      {
        eventId: "e2",
        seq: 2,
        generation: 1,
        sessionId: "sess_parent",
        turnIndex: 1,
        kind: "tool_result",
        createdAt: 1_750_000_001_000,
        payload: {
          callId: "call_fed",
          output: JSON.stringify({ remoteSessionId: "sess_remote_ghost_1" }),
        },
      },
      {
        eventId: "e3",
        seq: 3,
        generation: 1,
        sessionId: "sess_parent",
        turnIndex: 2,
        kind: "tool_call",
        createdAt: 1_750_000_002_000,
        payload: {
          callId: "call_local",
          name: "nous_bot_delegate",
          input: { targetSessionId: "sess_local_child_1" },
        },
      },
    ];

    const ids = extractDelegatedChildIdsFromEvents(events, new Set(["sess_parent"]));
    expect(ids).toContain("sess_local_child_1");
    expect(ids).not.toContain("sess_remote_ghost_1");
  });

  it("SettingsView renders 2-column layout with Appearance first and wires nous:send-shortcut-changed sync", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SettingsView, {
          hubUrl: "http://127.0.0.1:8787",
          activeProfile: "home",
          themePreference: "light",
          resolvedTheme: "light",
          isDesktop: false,
          localProfiles: [],
          savedHubs: [],
          nodes: [makeNode({ platform: "darwin", id: "node_mac" })],
          onChangeThemePreference: () => {},
          onConnectLocalProfile: async () => {},
          onConnectSavedHub: async () => {},
          onSaveHubBookmark: () => {},
          onRemoveHubBookmark: () => {},
          onDisconnect: async () => {},
          onCheckUpdates: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="settings-2col-shell"');
    expect(html).toContain('data-testid="settings-left-nav"');
    expect(html).toContain('data-testid="settings-nav-appearance"');
    expect(html).toContain('data-testid="settings-nav-hub"');
    expect(html).toContain('data-testid="settings-nav-nodes"');
    expect(html).toContain('data-testid="settings-nav-invariants"');
    expect(html).toContain('data-testid="settings-nav-advanced"');

    // Appearance is default active first screen with Theme, Composer Send Shortcut & UI Density
    expect(html).toContain('data-testid="settings-section-appearance"');
    expect(html).toContain('data-testid="settings-send-shortcut-row"');
    expect(html).toContain('data-testid="settings-density-row"');
    expect(html).toContain("外观与交互");
    expect(html).toContain("对话发送快捷键");
    expect(html).toContain("界面信息密度");

    // macOS TCC panel is NOT plastered across the first screen
    expect(html).not.toContain("settings-macos-nodes-accordion");

    // Verify send-shortcut CustomEvent wiring exists in SettingsView source
    const settingsSrc = readFileSync(join(SRC_ROOT, "views", "SettingsView.tsx"), "utf8");
    expect(settingsSrc).toContain("loadComposerSendShortcut");
    expect(settingsSrc).toContain("saveComposerSendShortcut");
    expect(settingsSrc).toContain('new CustomEvent("nous:send-shortcut-changed"');
  });

  it("WorkstreamBriefTab defaults to rendered reading mode with Tag Chips and stripLeadingDuplicateHeading cleans preview", () => {
    const ws: WorkstreamRecord = {
      id: "ws_1",
      title: "UI v2 Productization",
      status: "active",
      phase: "in_progress",
      coordinatorBotId: "bot_1",
      briefMd: "# UI v2 Productization\n\nUpgrade Inspector and secondary views cleanly.",
      tags: ["ui-v2", "polish"],
      createdAt: 1_750_000_000_000,
      updatedAt: 1_750_000_100_000,
      archivedAt: null,
      closureSummary: null,
    };

    const html = renderToStaticMarkup(
      createElement(WorkstreamBriefTab, {
        hubUrl: "http://127.0.0.1:8787",
        workstream: ws,
        bots: [makeBot()],
        theme: "light",
        forceResetSeq: 0,
        onWorkstreamSaved: () => {},
      }),
    );

    expect(html).toContain('data-testid="workstream-brief-tab"');
    expect(html).toContain('data-mode="reading"');
    expect(html).toContain('data-testid="workstream-brief-edit-btn"');
    expect(html).toContain('data-testid="workstream-tag-chips"');
    expect(html).toContain("#ui-v2");
    expect(html).toContain("#polish");

    // Card preview strips duplicate leading `# Title` heading
    const stripped = stripLeadingDuplicateHeading(ws.briefMd, ws.title);
    expect(stripped).toBe("Upgrade Inspector and secondary views cleanly.");
    expect(
      stripLeadingDuplicateHeading("## Different Section\n\nKeep me", "UI v2 Productization"),
    ).toContain("Different Section");
  });

  it("NeedsYouView & NeedsYouDrawer share identical filter taxonomy and hide zero-count pills on empty inbox", () => {
    expect(NEEDS_YOU_FILTER_TAXONOMY.map((t) => t.label)).toEqual([
      "全部",
      "待决策",
      "高危审批",
      "浏览器接管",
      "知识提案",
      "终端待回复",
      "离线节点",
      "异常任务",
    ]);

    expect(
      buildVisibleNeedsYouFilterTabs({
        total: 0,
        decisions: 0,
        approvals: 0,
        takeovers: 0,
        drafts: 0,
        terminals: 0,
        nodes: 0,
        failed: 0,
      }),
    ).toEqual([]);

    const partialTabs = buildVisibleNeedsYouFilterTabs({
      total: 3,
      decisions: 1,
      approvals: 2,
      takeovers: 0,
      drafts: 0,
      terminals: 0,
      nodes: 0,
      failed: 0,
    });
    expect(partialTabs.map((t) => t.label)).toEqual(["全部 (3)", "待决策 (1)", "高危审批 (2)"]);

    const emptyInbox: InboxPayload = {
      generatedAt: 1_750_000_000_000,
      pendingDecisions: [],
      pendingApprovals: [],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 0,
    };

    const viewHtml = renderToStaticMarkup(
      createElement(NeedsYouView, {
        hubUrl: "http://127.0.0.1:8787",
        inbox: emptyInbox,
        bots: [makeBot()],
        nodes: [makeNode()],
        onOpenSession: () => {},
        onOpenNodes: () => {},
        onRefresh: () => {},
      }),
    );
    expect(viewHtml).not.toContain('data-testid="needs-you-filter-bar"');
    expect(viewHtml).toContain("当前没有需要你介入的事项");

    const drawerHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => {},
        onExpandFullView: () => {},
        hubUrl: "http://127.0.0.1:8787",
        inbox: emptyInbox,
        bots: [makeBot()],
        nodes: [makeNode()],
        onOpenSession: () => {},
      }),
    );
    expect(drawerHtml).not.toContain('data-testid="drawer-filter-bar"');
    expect(drawerHtml).toContain('data-testid="drawer-empty-state"');
  });

  it("NodesView, BrowserTakeoverView, and BotHubView render Calm Precision v2 primitives", () => {
    const linuxNode = makeNode({ id: "node_linux", platform: "linux", name: "linux-box" });
    const macNode = makeNode({
      id: "node_mac",
      platform: "darwin",
      name: "mac-studio",
      capabilities: {
        acpProviders: ["codex"],
        osSandbox: "seatbelt",
        cow: "apfs",
        herdrCore: true,
        agentBrowser: true,
        chromiumAvailable: true,
        desktopCua: { available: true, provider: "macos-ax", backgroundInput: false },
      },
    });

    const nodesHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodesView, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [linuxNode, macNode],
          projects: [],
          onOpenTerminalForNode: () => {},
        }),
      ),
    );
    expect(nodesHtml).toContain('data-testid="nodes-grid"');
    expect(nodesHtml).toContain('data-testid="node-metrics-node_linux"');
    expect(nodesHtml).toContain('data-testid="node-macos-cua-accordion-node_mac"');
    expect(nodesHtml).toContain('aria-expanded="false"');

    const browserHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(BrowserTakeoverView, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [linuxNode],
        }),
      ),
    );
    expect(browserHtml).toContain('data-testid="browser-canvas-stage"');
    expect(browserHtml).toContain('data-streaming="false"');
    expect(browserHtml).toContain('data-testid="browser-calm-empty-state"');
    expect(browserHtml).toContain('data-testid="browser-empty-quick-launch-btn"');

    const botHubChatsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(BotHubView, {
          hubUrl: "http://127.0.0.1:8787",
          bot: makeBot(),
          nodes: [linuxNode],
          sessions: [makeSession()],
          cronJobs: [],
          theme: "light",
          initialTab: "chats",
          onOpenSession: () => {},
          onCreateSession: async () => {},
          onRefresh: () => {},
        }),
      ),
    );
    expect(botHubChatsHtml).toContain('data-testid="bothub-chats-toolbar"');
    expect(botHubChatsHtml).toContain('data-testid="bothub-chats-search-input"');
    expect(botHubChatsHtml).toContain('data-testid="bothub-quick-start-btn"');

    const botHubSettingsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(BotHubView, {
          hubUrl: "http://127.0.0.1:8787",
          bot: makeBot(),
          nodes: [linuxNode],
          sessions: [],
          cronJobs: [],
          theme: "light",
          initialTab: "settings",
          onOpenSession: () => {},
          onCreateSession: async () => {},
          onRefresh: () => {},
        }),
      ),
    );
    expect(botHubSettingsHtml).toContain('data-testid="token-budget-presets"');
    expect(botHubSettingsHtml).toContain('data-testid="token-budget-preset-10000000"');
    expect(botHubSettingsHtml).toContain('data-testid="token-budget-preset-50000000"');
    expect(botHubSettingsHtml).toContain('data-testid="token-budget-preset-100000000"');
    expect(botHubSettingsHtml).toContain('data-testid="token-budget-preset-0"');
    // Fallback provider effort select supports all 7 canonical EffortLevel values (incl. pi-acp off/minimal & claude-acp max)
    expect(botHubSettingsHtml).toContain('<option value="off">off</option>');
    expect(botHubSettingsHtml).toContain('<option value="minimal">minimal</option>');
    expect(botHubSettingsHtml).toContain('<option value="max">max</option>');
  });
});
