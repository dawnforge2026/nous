import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  NodeSummary,
  ProjectSummary,
  SessionPlanSnapshot,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import { foldRolloverChains } from "./lib/rollover-chains.js";
import { resolveScrollLockStateOnScroll } from "./components/conversation/useConversationStream.js";
import { ConversationStreamList } from "./components/conversation/ConversationStreamList.js";
import { SessionPlanBar } from "./components/SessionPlanBar.js";
import {
  ArtifactGallery,
  isSameArtifactUrlIgnoringToken,
} from "./components/conversation/ArtifactGallery.js";
import { NodesView } from "./views/NodesView.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { InspectorSidechatPane } from "./components/inspector/InspectorSidechatPane.js";
import { CockpitSidebar } from "./components/layout/CockpitSidebar.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { WorkstreamListView } from "./views/workstream/WorkstreamListView.js";
import {
  filterWorkstreamList,
  isAutomatedRecipeWorkstream,
} from "./views/workstream/helpers.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "dev-bot",
    name: "Dev Bot",
    defaultNodeId: "node_1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/nous",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "Very-Long-MacBook-Pro-Workstation-Production-Node-01",
    platform: "darwin",
    arch: "arm64",
    agentVersion: "0.9.4",
    status: "online",
    lastHeartbeat: Date.now() - 2_000,
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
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
    title: "Stability Check",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 12_000,
    totalCachedTokens: 4_000,
    totalOutputTokens: 1_200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

function makeProject(): ProjectSummary {
  return {
    id: "proj_1",
    name: "nous",
    nodeId: "node_1",
    repoPath: "/workspace/nous",
    defaultBranch: "main",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_biz_1",
    title: "Core UX Stability",
    status: "active",
    briefMd: "Business workstream",
    tags: ["ux"],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 0,
    docCount: 0,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

describe("Fix 1: Zero-Jump Send, Anti-False-Reading-Lock, Monotonic Stopwatch & Quiet Completed SessionPlanBar", () => {
  it("never flips userLockedReading to true on non-gesture layout scroll while pinned at bottom", () => {
    // 870ms after send, programmatic scroll guard expired, optimistic -> persisted swap clamps
    // scrollTop by 207px without any user scroll intent -> MUST stay pinned at bottom!
    const layoutShift = resolveScrollLockStateOnScroll({
      distanceFromBottom: 207,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 10_870,
      lastUserScrollIntentAtMs: 0,
      isProgrammaticScrollGuardActive: false,
    });
    expect(layoutShift).toEqual({ userAtBottom: true, userLockedReading: false });

    // Stale user scroll gesture (> 1500ms ago) + layout shift -> STILL stays pinned at bottom
    const staleGestureShift = resolveScrollLockStateOnScroll({
      distanceFromBottom: 240,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 20_000,
      lastUserScrollIntentAtMs: 15_000,
      isProgrammaticScrollGuardActive: false,
    });
    expect(staleGestureShift).toEqual({ userAtBottom: true, userLockedReading: false });

    // Explicit recent user scroll intent -> IMMEDIATELY locks reading
    const userScrolledUp = resolveScrollLockStateOnScroll({
      distanceFromBottom: 207,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 10_870,
      lastUserScrollIntentAtMs: 10_850,
      isProgrammaticScrollGuardActive: false,
    });
    expect(userScrolledUp).toEqual({ userAtBottom: false, userLockedReading: true });

    // Idle static document with unchanged scrollHeight/clientHeight (e.g. programmatic scrollTop
    // inspection or accessibility jump) cleanly locks reading without snapping back to bottom
    const idleStaticScrollUp = resolveScrollLockStateOnScroll({
      distanceFromBottom: 420,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 20_000,
      lastUserScrollIntentAtMs: 0,
      isProgrammaticScrollGuardActive: false,
      isLayoutOrActiveTurnShift: false,
    });
    expect(idleStaticScrollUp).toEqual({ userAtBottom: false, userLockedReading: true });
  });

  it("mounts ActiveLiveTurnSlot immediately alongside optimistic user bubble (single layout transition)", () => {
    const session = makeSession({ status: "idle" });
    const bot = makeBot();
    const node = makeNode();
    const html = renderToStaticMarkup(
      createElement(ConversationStreamList, {
        scrollContainerRef: createRef<HTMLDivElement>(),
        onContainerScroll: () => undefined,
        showScrollBottomBtn: false,
        onScrollToBottom: () => undefined,
        theme: "light",
        session,
        bot,
        node,
        project: makeProject(),
        effectiveCwd: "/workspace/nous",
        pasteShortcutLabel: "Cmd+V",
        activeStreamSessionId: session.id,
        isViewingOlderSegment: false,
        unloadedPriorGenerationsCount: 0,
        loadingPriorGen: false,
        unloadedPriorAnchorLabel: "",
        onLoadPriorGeneration: async () => undefined,
        priorSegmentTimelines: [],
        priorChainGenerations: [],
        currentChainGen: null,
        resolveRolloverDividerMeta: () => ({
          fromSessionId: "a",
          toSessionId: "b",
          toGenerationIndex: 2,
          isJustNow: false,
          rolloverReason: null,
          continuityBrief: null,
        }),
        hasMoreEvents: false,
        loadingEvents: false,
        loadingEarlierEvents: false,
        onLoadEarlierEvents: async () => undefined,
        eventsLength: 0,
        loadedPriorSegmentsLength: 0,
        turns: [],
        eventsByTurn: new Map(),
        optimisticMsg: { text: "Check stability", createdAt: Date.now() - 200 },
        hasLiveStream: false,
        liveAttachesToLastTurn: false,
        liveText: "",
        liveThinking: "",
        runningElapsedMs: 0,
        onOpenFile: () => undefined,
        sharedTurnProps: {
          hubUrl: "http://127.0.0.1:4317",
          theme: "light",
          session,
          bot,
          bots: [bot],
          botById: new Map([[bot.id, bot]]),
          nodeById: new Map([[node.id, node]]),
          activeStreamSessionId: session.id,
          childSessionById: new Map(),
          editingTurn: null,
          setEditingTurn: () => undefined,
          onStartRollbackEdit: () => undefined,
          onRollbackOnlyTurn: () => undefined,
          onForkFromTurn: () => undefined,
          onSaveAsTemplate: () => undefined,
          onQuickCapture: () => undefined,
          onToggleBookmark: () => undefined,
          isBookmarked: false,
          flashedTurn: null,
          liveAttachesToLastTurn: false,
          lastTurnIndex: 0,
          latestFinalTurnIndex: null,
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
        },
      }),
    );

    expect(html).toContain('data-testid="optimistic-user-turn-group"');
    expect(html).toContain('data-testid="assistant-turn-shell"');
    expect(html).toContain('data-testid="single-live-stopwatch"');
  });

  it("keeps completed prior-turn SessionPlanBar in quiet compact pill state when a new turn starts running", () => {
    const completedPlan: SessionPlanSnapshot = {
      entries: [
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "Step 2", status: "completed", priority: "medium" },
      ],
      source: "acp",
      turnIndex: 1,
      updatedAt: Date.now() - 5_000,
    };

    const idleHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: completedPlan,
        sessionStatus: "idle",
        sessionTurnCount: 1,
      }),
    );
    const runningHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: completedPlan,
        sessionStatus: "running",
        sessionTurnCount: 2,
      }),
    );

    expect(idleHtml).toContain("nous-plan-pill-complete");
    expect(idleHtml).toContain('data-compact-pill="true"');
    expect(idleHtml).not.toContain("nous-plan-progress-track");

    // Flipping idle -> running MUST keep the completed plan in its quiet compact pill!
    expect(runningHtml).toContain("nous-plan-pill-complete");
    expect(runningHtml).toContain('data-compact-pill="true"');
    expect(runningHtml).not.toContain("nous-plan-floating");
    expect(runningHtml).not.toContain("nous-plan-progress-track");
  });
});

describe("Fix 2: Zero Idle Media Flicker in ArtifactGallery", () => {
  it("ignores token-only query churn in URL comparison and wraps ArtifactGallery in React.memo", () => {
    expect(
      isSameArtifactUrlIgnoringToken(
        "http://127.0.0.1:4317/api/v1/artifacts/art_1?token=1000.aaa",
        "http://127.0.0.1:4317/api/v1/artifacts/art_1?token=2000.bbb",
      ),
    ).toBe(true);
    expect(
      isSameArtifactUrlIgnoringToken(
        "http://127.0.0.1:4317/api/v1/artifacts/art_1?token=1000.aaa",
        "http://127.0.0.1:4317/api/v1/artifacts/art_2?token=1000.aaa",
      ),
    ).toBe(false);
    expect((ArtifactGallery as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for("react.memo"),
    );

    const gallerySrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ArtifactGallery.tsx"),
      "utf8",
    );
    expect(gallerySrc).toContain("videoWidth > 0 && v.videoHeight > 0");
    expect(gallerySrc).toContain("aspectRatio: lockedAspectRatio");
  });
});

describe("Fix 3: NodesView Card Alignment", () => {
  it("keeps status-dot + display name on a dedicated nowrap title row and moves arch/version to metadata row", () => {
    const node = makeNode();
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodesView, {
          hubUrl: "http://127.0.0.1:4317",
          nodes: [node],
          projects: [makeProject()],
        }),
      ),
    );

    const titleRowStart = html.indexOf(`data-testid="node-card-title-row-${node.id}"`);
    const metaRowStart = html.indexOf(`data-testid="node-card-meta-row-${node.id}"`);
    expect(titleRowStart).toBeGreaterThan(-1);
    expect(metaRowStart).toBeGreaterThan(titleRowStart);

    const titleRowHtml = html.slice(titleRowStart, metaRowStart);
    expect(titleRowHtml).toContain("flex-wrap:nowrap");
    expect(titleRowHtml).toContain("status-dot online");
    expect(titleRowHtml).toContain(node.name);
    expect(titleRowHtml).not.toContain(">arm64<");
    expect(titleRowHtml).not.toContain(">v0.9.4<");

    const metaRowHtml = html.slice(metaRowStart, metaRowStart + 700);
    expect(metaRowHtml).toContain(">arm64<");
    expect(metaRowHtml).toContain(">v0.9.4<");
  });
});

describe("Fix 4: Main & Sidechat Composer Button Craft & Unification", () => {
  it("renders Paperclip attach icon, pure-circle icon-only Send button when idle, and keeps labels on busy/edit modes", () => {
    const idleMainHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ status: "idle" }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "Hello",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "GPT-5.4" }], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        sendShortcut: "enter",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    expect(idleMainHtml).toContain("lucide-paperclip");
    expect(idleMainHtml).toContain("nous-composer-send-btn--circle");
    expect(idleMainHtml).toContain('aria-label="发送"');
    expect(idleMainHtml).not.toContain(">发送<");

    const runningMainHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ status: "running" }),
        isRunning: true,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "Follow up",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "GPT-5.4" }], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        sendShortcut: "enter",
        busySendMode: "queue",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    expect(runningMainHtml).toContain("nous-composer-send-btn--circle");
    expect(runningMainHtml).toContain('id="send-turn-btn"');
    expect(runningMainHtml).not.toContain('data-testid="composer-stop-btn"');
    expect(runningMainHtml).not.toContain(">排队发送<");
    expect(runningMainHtml).not.toContain('data-testid="composer-busy-send-split"');

    const runningEmptyMainHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ status: "running" }),
        isRunning: true,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "GPT-5.4" }], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        sendShortcut: "enter",
        busySendMode: "queue",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    expect(runningEmptyMainHtml).toContain("nous-composer-stop-btn--circle");
    expect(runningEmptyMainHtml).toContain('aria-label="停止生成"');
    expect(runningEmptyMainHtml).not.toContain(">停止<");
    expect(runningEmptyMainHtml).not.toContain('id="send-turn-btn"');

    const sidechatHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:4317",
        theme: "light",
        session: makeSession(),
        bot: makeBot(),
        node: makeNode(),
        bots: [makeBot()],
      }),
    );

    expect(sidechatHtml).toContain("lucide-paperclip");
    expect(sidechatHtml).toContain("sidechat-send-btn--circle");
    expect(sidechatHtml).toContain("lucide-arrow-up");
    expect(sidechatHtml).toContain('aria-label="发送"');
    expect(sidechatHtml).not.toContain(">发送<");
  });
});

describe("Fix 5 & Fix 6: Sidebar Scheme A IA, CommandPalette Automations & Automated Recipe Workstream Isolation", () => {
  it("isolates automated Recipe workstreams from sidebar & WorkstreamListView by default while surfacing Automations in footer & Cmd+K", () => {
    const bizWs = makeWorkstream({ id: "ws_biz", title: "Customer Checkout", tags: ["checkout"] });
    const autoTagWs = makeWorkstream({
      id: "ws_auto_1",
      title: "Recipe: Nightly Smoke",
      tags: ["auto-recipe", "recipe", "nightly-smoke"],
    });
    const legacyAutoWs = makeWorkstream({
      id: "ws_auto_2",
      title: "Recipe: PR Check",
      tags: ["recipe", "pr-check"],
    });

    expect(isAutomatedRecipeWorkstream(bizWs)).toBe(false);
    expect(isAutomatedRecipeWorkstream(autoTagWs)).toBe(true);
    expect(isAutomatedRecipeWorkstream(legacyAutoWs)).toBe(true);

    const bot = makeBot();
    const botById = new Map([[bot.id, bot]]);
    expect(
      filterWorkstreamList({
        workstreams: [bizWs, autoTagWs, legacyAutoWs],
        statusFilter: "active",
        query: "",
        botById,
      }).map((w) => w.id),
    ).toEqual(["ws_biz"]);

    expect(
      filterWorkstreamList({
        workstreams: [bizWs, autoTagWs, legacyAutoWs],
        statusFilter: "active",
        query: "",
        botById,
        includeAutomatedRecipes: true,
      }).map((w) => w.id),
    ).toEqual(["ws_biz", "ws_auto_1", "ws_auto_2"]);

    const listHtml = renderToStaticMarkup(
      createElement(WorkstreamListView, {
        hubUrl: "http://127.0.0.1:4317",
        workstreams: [bizWs, autoTagWs, legacyAutoWs],
        bots: [bot],
        onOpenWorkstream: () => undefined,
      }),
    );
    expect(listHtml).toContain("Customer Checkout");
    expect(listHtml).not.toContain("Recipe: Nightly Smoke");
    expect(listHtml).not.toContain("Recipe: PR Check");
    expect(listHtml).toContain('data-testid="workstream-toggle-auto-recipes"');

    const node = makeNode();
    const sess = makeSession();
    const folded = foldRolloverChains([sess]);
    const sidebarHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        hubUrl: "http://127.0.0.1:4317",
        activeProfile: "home",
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
        activeWorkstreams: [bizWs, autoTagWs, legacyAutoWs],
        archivedWorkstreams: [],
        nonArchivedSessions: [sess],
        foldedNonArchivedChains: folded,
        tempSessionChains: folded,
        bots: [bot],
        projects: [makeProject()],
        nodes: [node],
        nodeById: new Map([[node.id, node]]),
        botById,
        inboxBadgeCount: 2,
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
        initialTab: "workstreams",
      }),
    );

    expect(sidebarHtml).toContain("Customer Checkout");
    expect(sidebarHtml).not.toContain("Recipe: Nightly Smoke");
    expect(sidebarHtml).not.toContain("Recipe: PR Check");
    expect(sidebarHtml).toContain('data-testid="sidebar-nav-inbox"');
    expect(sidebarHtml).not.toContain('data-testid="sidebar-nav-workstreams"');
    expect(sidebarHtml).not.toContain('data-testid="sidebar-nav-bots"');
    expect(sidebarHtml).toContain('data-testid="sidebar-footer-automations-btn"');
    expect(sidebarHtml).toContain('data-testid="sidebar-footer-race-btn"');

    const cmdkHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:4317",
        bots: [bot],
        projects: [makeProject()],
        sessions: [sess],
        workstreams: [bizWs],
        theme: "light",
        inboxCount: 1,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );
    expect(cmdkHtml).toContain('data-testid="cmdk-open-automations"');
  });
});
