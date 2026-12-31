import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BotSummary,
  DecisionRequestRecord,
  NodeSummary,
  PendingApprovalRecord,
  SessionSummary,
  UploadedArtifactRef,
} from "./lib/api.js";
import type { ConversationTurn, ToolExecutionStep } from "./lib/chat-stream.js";
import {
  applySlashTemplateInsertion,
  detectActiveSlashTemplateQuery,
  detectActiveSlashTemplateRange,
  type PromptTemplateRecord,
} from "./lib/prompt-templates.js";
import { INLINE_VISUAL_CSP, INLINE_VISUAL_SANDBOX } from "./lib/inline-visuals.js";
import {
  InspectorFilesPane,
  removeRecentPreviewFile,
  upsertRecentPreviewFiles,
} from "./components/inspector/InspectorFilesPane.js";
import { InspectorWebPreviewPane } from "./components/inspector/InspectorWebPreviewPane.js";
import {
  clearAllSidechatTabDrafts,
  clearSidechatTabDraft,
  getSidechatTabDraft,
  InspectorSidechatPane,
  setSidechatTabDraft,
  SidechatTurnItem,
} from "./components/inspector/InspectorSidechatPane.js";
import {
  buildComposerMentionItems,
  ConversationComposer,
  cycleNextReasoningEffort,
  FAVORITE_MODELS_STORAGE_KEY,
  filterMentionItems,
  loadFavoriteModelKeys,
  makeFavoriteModelKey,
  saveFavoriteModelKeys,
  toggleFavoriteModelKey,
} from "./components/conversation/ConversationComposer.js";
import { ConversationStreamList } from "./components/conversation/ConversationStreamList.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import {
  extractToolStepMiniDiff,
  ToolTimelineGroup,
} from "./components/conversation/ToolTimelineGroup.js";
import { StructuredApprovalCard } from "./components/conversation/StructuredApprovalCard.js";
import { DecisionCard } from "./components/DecisionCard.js";
import {
  classifyCommanderHitlShortcut,
  collectSessionDockItems,
  filterBatchApprovableSoftL2,
  SessionActionDock,
} from "./components/conversation/SessionActionDock.js";
import { InlineVisualCard } from "./components/InlineVisualCard.js";
import { MermaidDiagramCard } from "./components/MermaidDiagramCard.js";
import { SvgDiagramCard } from "./components/SvgDiagramCard.js";
import { clearInspectorPaneStates, patchInspectorPaneState } from "./lib/ui-prefs.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w2b1_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 2B-1 Test Session",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 1,
    totalInputTokens: 1000,
    totalCachedTokens: 400,
    totalOutputTokens: 300,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
    ...overrides,
  };
}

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
    homeDir: "/workspace/repo",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "dev-workstation",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_700_000_050_000,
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

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "appr_soft_1",
    sessionId: "sess_w2b1_1",
    botId: "bot_1",
    nodeId: "node_1",
    sessionTitle: "Wave 2B-1 Test Session",
    toolName: "run_shell",
    level: "L2",
    summary: "Run targeted test suite",
    commandPreview: "pnpm --filter @nous/web test",
    matchedRule: "shell_exec",
    riskTier: "soft_l2",
    denyAllowSession: false,
    createdAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DecisionRequestRecord> = {}): DecisionRequestRecord {
  return {
    id: "dec_1",
    sessionId: "sess_w2b1_1",
    botId: "bot_1",
    requestedGeneration: 1,
    title: "Choose deployment strategy",
    question: "Which rollout option should we proceed with?",
    options: [
      { id: "opt_canary", label: "Canary 10%", recommended: true },
      { id: "opt_full", label: "Full Rollout" },
    ],
    multiSelect: false,
    allowCustomText: true,
    status: "pending",
    createdAt: 1_700_000_020_000,
    ...overrides,
  };
}

afterEach(() => {
  clearAllSidechatTabDrafts();
  clearInspectorPaneStates();
});

describe("Wave 2B-1: Inspector File & Web Close Controls", () => {
  it("manages recent preview files removal/clearing and renders InspectorWebPreviewPane close button when URL is active", () => {
    const list1 = upsertRecentPreviewFiles([], {
      path: "/repo/a.ts",
      name: "a.ts",
      kind: "text",
      openedAt: 100,
    });
    const list2 = upsertRecentPreviewFiles(list1, {
      path: "/repo/b.md",
      name: "b.md",
      kind: "markdown",
      openedAt: 200,
    });
    expect(list2.map((f) => f.name)).toEqual(["b.md", "a.ts"]);
    const afterRemove = removeRecentPreviewFile(list2, "/repo/a.ts");
    expect(afterRemove.map((f) => f.name)).toEqual(["b.md"]);

    // Files pane renders without close button when no file is open
    const emptyFilesHtml = renderToStaticMarkup(
      createElement(InspectorFilesPane, {
        hubUrl: "http://127.0.0.1:8787",
        sessionId: "sess_files_1",
        nodeId: "node_1",
        cwd: "/repo",
        maximized: false,
        active: true,
        requestedFilePath: null,
        onConsumedRequestedFilePath: () => undefined,
      }),
    );
    expect(emptyFilesHtml).toContain('data-testid="inspector-files-pane"');
    expect(emptyFilesHtml).not.toContain('data-testid="inspector-file-close-btn"');

    // Web preview pane shows close button when a webpage URL is loaded in session history
    patchInspectorPaneState("sess_web_1", {
      webPreviewHistory: { entries: ["http://localhost:5173/"], index: 0 },
    });
    const activeWebHtml = renderToStaticMarkup(
      createElement(InspectorWebPreviewPane, {
        active: true,
        sessionId: "sess_web_1",
        requestedUrl: null,
        onConsumedRequestedUrl: () => undefined,
      }),
    );
    expect(activeWebHtml).toContain('data-testid="inspector-web-close-btn"');

    // Empty Web preview pane omits close button
    const emptyWebHtml = renderToStaticMarkup(
      createElement(InspectorWebPreviewPane, {
        active: true,
        sessionId: "sess_web_empty",
        requestedUrl: null,
        onConsumedRequestedUrl: () => undefined,
      }),
    );
    expect(emptyWebHtml).not.toContain('data-testid="inspector-web-close-btn"');
  });
});

describe("Wave 2B-1: PC SideChat Composer Parity & User Attachments", () => {
  it("persists drafts independently per (parentSessionId, tabId) and renders SideChat + menu, voice, attachments & copy", () => {
    setSidechatTabDraft("sess_parent_1", "__draft__", "unsent draft question");
    setSidechatTabDraft("sess_parent_1", "side_tab_2", "follow-up on tab 2");
    setSidechatTabDraft("sess_parent_2", "__draft__", "other parent draft");

    expect(getSidechatTabDraft("sess_parent_1", "__draft__")).toBe("unsent draft question");
    expect(getSidechatTabDraft("sess_parent_1", "side_tab_2")).toBe("follow-up on tab 2");
    expect(getSidechatTabDraft("sess_parent_2", "__draft__")).toBe("other parent draft");

    clearSidechatTabDraft("sess_parent_1", "__draft__");
    expect(getSidechatTabDraft("sess_parent_1", "__draft__")).toBe("");
    expect(getSidechatTabDraft("sess_parent_1", "side_tab_2")).toBe("follow-up on tab 2");

    // Restore a draft so SSR renders it cleanly inside the SideChat textarea
    setSidechatTabDraft("sess_w2b1_1", "__draft__", "persisted sidechat draft");
    const sidechatHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: makeSession(),
        bot: makeBot(),
        node: makeNode(),
        bots: [makeBot()],
      }),
    );
    const scPlusBtn =
      /<button[^>]*data-testid="sidechat-plus-menu-btn"[^>]*>[\s\S]*?<\/button>/.exec(
        sidechatHtml,
      )?.[0] ?? "";
    expect(scPlusBtn).toContain('data-testid="sidechat-plus-menu-btn"');
    expect(scPlusBtn).toContain('title="添加文件或图片"');
    expect(scPlusBtn).not.toContain('aria-haspopup="menu"');
    expect(sidechatHtml).toContain('data-testid="sidechat-permission-trigger"');
    expect(sidechatHtml).toContain('data-testid="sidechat-voice-btn"');
    expect(sidechatHtml).toContain("persisted sidechat draft");

    // SidechatTurnItem renders user attachments via ArtifactGallery and settled Copy button
    const imgArtifact: UploadedArtifactRef = {
      artifactId: "art_img_1",
      filename: "screenshot.png",
      mime: "image/png",
      byteSize: 24576,
      sha256: "abc123def456",
      downloadUrl: "/api/v1/artifacts/art_img_1",
    };
    const turnWithAttachment: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "ev_u1",
        text: "Please check this screenshot",
        permissionLevel: "L0",
        artifacts: [imgArtifact],
        createdAt: 1_700_000_000_000,
      },
      thinkingText: "",
      tools: [],
      delegations: [],
      approvals: [],
      steers: [],
      childReports: [],
      failovers: [],
      acpExtensions: [],
      takeovers: [],
      decisions: [],
      assistantFinal: {
        eventId: "ev_a1",
        seq: 2,
        finalText: "Looks clean!",
        createdAt: 1_700_000_005_000,
      },
    };
    const turnHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn: turnWithAttachment,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        onBringBackSingle: () => undefined,
      }),
    );
    expect(turnHtml).toContain('data-testid="artifact-gallery"');
    expect(turnHtml).toContain("screenshot.png");
    expect(turnHtml).toContain('data-testid="sidechat-bring-back-turn-1"');
    expect(turnHtml).toContain('data-testid="sidechat-copy-turn-1"');
  });
});

describe("Wave 2B-1: Main Composer Unified + Menu, Mid-Draft /, Effort Cycle, Favorites & Zero-State", () => {
  it("supports mid-draft / trigger without breaking URLs or paths, fuzzy @ search, effort cycling, and pinned favorites", () => {
    // Mid-draft `/` trigger
    expect(detectActiveSlashTemplateQuery("/plan")).toBe("plan");
    expect(detectActiveSlashTemplateQuery("please run /rev")).toBe("rev");
    expect(detectActiveSlashTemplateQuery("line 1\n/code")).toBe("code");
    expect(detectActiveSlashTemplateQuery("https://example.com/api")).toBeNull();
    expect(detectActiveSlashTemplateQuery("check src/components/App.tsx")).toBeNull();
    expect(detectActiveSlashTemplateQuery("foo/bar")).toBeNull();

    const range = detectActiveSlashTemplateRange("hello /rev", 10);
    expect(range).toEqual({ start: 6, end: 10, query: "rev" });
    expect(applySlashTemplateInsertion("hello /rev", range!, "Review auth.ts")).toEqual({
      nextText: "hello Review auth.ts",
      nextCaret: 20,
    });

    // Reasoning effort cycle (Cmd+Shift+E)
    expect(cycleNextReasoningEffort("low", ["low", "medium", "high"])).toBe("medium");
    expect(cycleNextReasoningEffort("high", ["low", "medium", "high"])).toBe("low");
    expect(cycleNextReasoningEffort("medium", ["medium"])).toBeNull();

    // Pinned favorite models localStorage roundtrip
    const memStore = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, v);
      },
    };
    const key1 = makeFavoriteModelKey("codex-acp", "gpt-5.4");
    const added = toggleFavoriteModelKey([], key1);
    expect(added).toEqual(["codex-acp:gpt-5.4"]);
    saveFavoriteModelKeys(added, storageMock);
    expect(memStore.get(FAVORITE_MODELS_STORAGE_KEY)).toBe('["codex-acp:gpt-5.4"]');
    expect(loadFavoriteModelKeys(storageMock)).toEqual(["codex-acp:gpt-5.4"]);
    expect(toggleFavoriteModelKey(added, key1)).toEqual([]);

    // Fuzzy `@` file mention search
    const turnWithFiles: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "ev_f1",
        text: "Inspect apps/web/src/components/inspector/InspectorFilesPane.tsx",
        permissionLevel: "L1",
        artifacts: [],
        createdAt: 1_700_000_000_000,
      },
      thinkingText: "",
      tools: [],
      delegations: [],
      approvals: [],
      steers: [],
      childReports: [],
      failovers: [],
      acpExtensions: [],
      takeovers: [],
      decisions: [],
    };
    const mentions = buildComposerMentionItems({
      bots: [makeBot()],
      workstreams: [],
      nodes: [makeNode()],
      turns: [turnWithFiles],
    });
    const fuzzyHits = filterMentionItems(mentions, "ifp");
    expect(fuzzyHits.some((m) => m.label === "InspectorFilesPane.tsx")).toBe(true);

    // Main Composer renders zero standalone `/` button or divider, opens template picker on mid-draft `/`
    const templates: PromptTemplateRecord[] = [
      {
        name: "code-review",
        title: "Code Review",
        description: "Review changes",
        category: "review",
        variables: [],
        body: "Review current changes carefully.",
        source: "builtin",
      },
    ];
    const composerHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "please apply /code",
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
        promptTemplates: templates,
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(composerHtml).toContain('data-testid="composer-attach-btn"');
    expect(composerHtml).toContain('title="添加文件或图片"');
    expect(composerHtml).not.toContain('data-testid="composer-plus-menu"');
    expect(composerHtml).not.toContain('data-testid="composer-slash-btn"');
    expect(composerHtml).not.toContain("nous-composer-toolbar-divider");
    expect(composerHtml).toContain('data-testid="prompt-template-picker"');
    expect(composerHtml).toContain("/code-review");
  });

  it("renders clean New-Session zero-state header without hardcoded suggestion cards when session has 0 turns", () => {
    const html = renderToStaticMarkup(
      createElement(ConversationStreamList, {
        scrollContainerRef: createRef<HTMLDivElement>(),
        onContainerScroll: () => undefined,
        showScrollBottomBtn: false,
        onScrollToBottom: () => undefined,
        theme: "light",
        session: makeSession({ turnCount: 0 }),
        bot: makeBot(),
        node: makeNode(),
        project: null,
        effectiveCwd: "/workspace/repo",
        pasteShortcutLabel: "Cmd+V",
        activeStreamSessionId: "sess_w2b1_1",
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
        optimisticMsg: null,
        hasLiveStream: false,
        liveAttachesToLastTurn: false,
        liveText: "",
        liveThinking: "",
        runningElapsedMs: 0,
        onOpenFile: () => undefined,
        sharedTurnProps: {} as never,
      }),
    );
    expect(html).toContain("开始与");
    expect(html).toContain("工作目录：/workspace/repo");
    expect(html).not.toContain('data-testid="zero-state-suggestion-cards"');
    expect(html).not.toContain('data-testid="zero-state-suggestion-');
  });
});

describe("Wave 2B-1: Reading-First Stage, Inline Mini-Diff, Commander HITL & Visual Cards", () => {
  it("extracts inline Mini-Diff from edit_file old/new payloads and unified patches", () => {
    const editStep: ToolExecutionStep = {
      id: "tool_1",
      callId: "call_1",
      name: "edit_file",
      label: "Edit File",
      category: "edit",
      status: "done",
      detail: "src/app.ts",
      input: {
        path: "src/app.ts",
        old_string: "const port = 3000;\nconsole.log('old');",
        new_string: "const port = 8787;\nconsole.log('new');\nexport { port };",
      },
      createdAt: 1_700_000_000_000,
    };
    const miniDiff = extractToolStepMiniDiff(editStep);
    expect(miniDiff).not.toBeNull();
    expect(miniDiff!.additions).toBe(3);
    expect(miniDiff!.deletions).toBe(2);
    expect(miniDiff!.lines.filter((l) => l.kind === "add")).toHaveLength(3);
    expect(miniDiff!.lines.filter((l) => l.kind === "del")).toHaveLength(2);

    const patchStep: ToolExecutionStep = {
      id: "tool_2",
      callId: "call_2",
      name: "apply_patch",
      label: "Apply Patch",
      category: "edit",
      status: "done",
      detail: "src/utils.ts",
      input: {
        patch: [
          "*** Update File: src/utils.ts",
          "@@ -1,2 +1,2 @@",
          "-export const v = 1;",
          "+export const v = 2;",
        ].join("\n"),
      },
      createdAt: 1_700_000_001_000,
    };
    const patchDiff = extractToolStepMiniDiff(patchStep);
    expect(patchDiff).not.toBeNull();
    expect(patchDiff!.filePath).toBe("src/utils.ts");
    expect(patchDiff!.additions).toBe(1);
    expect(patchDiff!.deletions).toBe(1);

    // Non-edit read step produces null
    const readStep: ToolExecutionStep = {
      id: "tool_3",
      callId: "call_3",
      name: "read_file",
      label: "Read File",
      category: "read",
      status: "done",
      detail: "README.md",
      input: { path: "README.md" },
      createdAt: 1_700_000_002_000,
    };
    expect(extractToolStepMiniDiff(readStep)).toBeNull();

    const groupHtml = renderToStaticMarkup(createElement(ToolTimelineGroup, { tools: [editStep] }));
    expect(groupHtml).toContain("编辑 1 处");
  });

  it("enforces Hard L2 security invariants in Commander keyboard triage & Soft L2 batch approve", () => {
    const soft1 = makeApproval({ approvalId: "appr_s1", riskTier: "soft_l2", denyAllowSession: false });
    const soft2 = makeApproval({ approvalId: "appr_s2", riskTier: "soft_l2", denyAllowSession: false });
    const hardByFlag = makeApproval({
      approvalId: "appr_h1",
      toolName: "run_shell",
      commandPreview: "rm -rf /tmp/prod",
      denyAllowSession: true,
    });
    const hardByRedline = makeApproval({
      approvalId: "appr_h2",
      toolName: "nous_channel_send",
      matchedRule: "nous_channel_send",
      denyAllowSession: true,
    });
    const decision = makeDecision();

    const dockItems = collectSessionDockItems({
      session: makeSession(),
      pendingApprovals: [soft1, soft2, hardByFlag, hardByRedline],
      pendingDecisions: [decision],
    });

    // HARD SECURITY INVARIANT: filterBatchApprovableSoftL2 MUST exclude ALL Hard L2 approvals
    const batchable = filterBatchApprovableSoftL2(dockItems);
    expect(batchable.map((i) => i.approval.approvalId)).toEqual(["appr_s1", "appr_s2"]);

    // Commander keyboard triage on Soft L2 approval
    const softItem = dockItems.find((i) => i.key === "approval:appr_s1")!;
    expect(
      classifyCommanderHitlShortcut(
        { key: "y", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 89 },
        { activeItem: softItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "approve_once" });
    expect(
      classifyCommanderHitlShortcut(
        { key: "a", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 65 },
        { activeItem: softItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "approve_session" });
    expect(
      classifyCommanderHitlShortcut(
        { key: "n", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 78 },
        { activeItem: softItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "reject" });

    // Commander keyboard triage on Hard L2 MUST NEVER allow `A` (Approve Session)!
    const hardItem = dockItems.find((i) => i.key === "approval:appr_h1")!;
    expect(
      classifyCommanderHitlShortcut(
        { key: "a", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 65 },
        { activeItem: hardItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "blocked_hard_l2_always" });

    // Ignored inside text inputs / modals / IME
    expect(
      classifyCommanderHitlShortcut(
        { key: "y", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 89 },
        { activeItem: softItem, totalItems: dockItems.length, isEditableTarget: true },
      ),
    ).toBeNull();
    expect(
      classifyCommanderHitlShortcut(
        { key: "y", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 89 },
        { activeItem: softItem, totalItems: dockItems.length, isEditableTarget: false, hasModalOpen: true },
      ),
    ).toBeNull();

    // Decision numeric 1-9 & cycle `[` / `]`
    const decItem = dockItems.find((i) => i.kind === "decision")!;
    expect(
      classifyCommanderHitlShortcut(
        { key: "2", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 50 },
        { activeItem: decItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "select_option", optionIndex: 1 });
    expect(
      classifyCommanderHitlShortcut(
        { key: "[", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 219 },
        { activeItem: decItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "cycle_prev" });
    expect(
      classifyCommanderHitlShortcut(
        { key: "]", metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 221 },
        { activeItem: decItem, totalItems: dockItems.length, isEditableTarget: false },
      ),
    ).toEqual({ kind: "cycle_next" });

    // Dock renders 1-click batch approve button explicitly excluding non-cacheable count
    const dockHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:8787",
        session: makeSession(),
        pendingApprovals: [soft1, soft2, hardByFlag, hardByRedline],
        pendingDecisions: [decision],
      }),
    );
    expect(dockHtml).toContain('data-testid="action-dock-batch-approve-soft-l2-btn"');
    expect(dockHtml).toContain("一键批准 2 项常规审批");
    expect(dockHtml).toContain("不含 2 项高危");
    expect(dockHtml).not.toContain('data-testid="approval-view-grants-btn"');
    expect(dockHtml).not.toContain('data-testid="approval-allow-tree-btn"');

    // StructuredApprovalCard & DecisionCard use Craft 3.0 left accent rail framing
    const hardCardHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_h2",
          toolName: "git_push_force",
          summary: "Force push main",
          level: "L2",
          riskTier: "hard_l2",
          denyAllowSession: true,
          createdAt: 1_700_000_000_000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );
    expect(hardCardHtml).toContain("nous-hitl-card--danger");
    expect(hardCardHtml).not.toContain('data-testid="approval-allow-session-btn"');

    const decCardHtml = renderToStaticMarkup(
      createElement(DecisionCard, {
        decision: {
          id: "dec_1",
          title: "Pick strategy",
          question: "Which one?",
          options: [
            { id: "a", label: "Alpha" },
            { id: "b", label: "Beta" },
          ],
          multiSelect: false,
          allowCustomText: false,
          status: "pending",
          createdAt: 1_700_000_000_000,
        },
        onAnswer: () => undefined,
        onDismiss: () => undefined,
      }),
    );
    expect(decCardHtml).toContain("nous-hitl-card--accent");
    expect(decCardHtml).toContain("nous-hitl-kbd");
  });

  it("preserves InlineVisualCard sandbox/CSP security invariants and declutters visual/diagram headers & TurnBlock", () => {
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_SANDBOX).not.toContain("allow-same-origin");
    expect(INLINE_VISUAL_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );

    const visualHtml = renderToStaticMarkup(
      createElement(InlineVisualCard, {
        id: "vis_w2b1",
        title: "Metric Chart",
        html: "<div>OK</div>",
        theme: "dark",
      }),
    );
    expect(visualHtml).toMatch(/<iframe\b[^>]*\bsandbox="allow-scripts"/);
    expect(visualHtml).not.toMatch(/<iframe\b[^>]*allow-same-origin/);
    expect(visualHtml).toContain('data-testid="inline-visual-sandbox-shield"');
    // Noisy green text pill removed from visual header
    expect(visualHtml).not.toContain(">沙箱 · 零网络<");

    // SvgDiagramCard & MermaidDiagramCard decluttered header with compact `⋯` overflow menu
    const svgHtml = renderToStaticMarkup(
      createElement(SvgDiagramCard, {
        source: '<svg viewBox="0 0 100 50"><rect width="100" height="50" fill="#2563eb"/></svg>',
        theme: "light",
      }),
    );
    expect(svgHtml).toContain('data-testid="svg-btn-copy"');
    expect(svgHtml).toContain('data-testid="svg-btn-fullscreen"');
    expect(svgHtml).toContain('data-testid="svg-overflow-btn"');
    expect(svgHtml).toContain('data-testid="svg-bg-checkerboard"');

    const mermaidHtml = renderToStaticMarkup(
      createElement(MermaidDiagramCard, {
        source: "graph TD\nA-->B",
        theme: "light",
      }),
    );
    expect(mermaidHtml).toContain('data-testid="mermaid-btn-copy"');

    // TurnBlock wraps user & assistant action clusters inside hover/focus-within micro-toolbars
    const sampleTurn: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "ev_tb_u1",
        text: "Explain the architecture",
        permissionLevel: "L1",
        artifacts: [],
        createdAt: 1_700_000_000_000,
      },
      thinkingText: "",
      tools: [],
      delegations: [],
      approvals: [],
      steers: [],
      childReports: [],
      failovers: [],
      acpExtensions: [],
      takeovers: [],
      decisions: [],
      assistantFinal: {
        eventId: "ev_tb_a1",
        seq: 2,
        finalText: "Here is the architecture overview.",
        createdAt: 1_700_000_005_000,
      },
    };
    const turnHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: sampleTurn,
        turnEvents: [],
        segmentSessionId: "sess_w2b1_1",
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: makeSession(),
        bot: makeBot(),
        bots: [makeBot()],
        botById: new Map([["bot_1", makeBot()]]),
        nodeById: new Map([["node_1", makeNode()]]),
        childSessionById: new Map(),
        activeStreamSessionId: "sess_w2b1_1",
        flashedTurn: null,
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
    expect(turnHtml).toContain('data-testid="user-turn-micro-actions"');
    expect(turnHtml).toContain('data-testid="assistant-turn-micro-actions"');
  });
});
