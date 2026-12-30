import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  SessionSearchHit,
  SessionSummary,
  WorkstreamSearchHit,
  WorkstreamSummary,
} from "./lib/api.js";
import {
  detectActiveSlashTemplateQuery,
  extractTemplateVariables,
  filterPromptTemplates,
  renderPromptTemplate,
  slugifyTemplateTitle,
  type PromptTemplateRecord,
} from "./lib/prompt-templates.js";
import {
  buildSlashPickerEntries,
  PromptTemplatePicker,
  TemplateVariablesDialog,
} from "./components/conversation/PromptTemplatePicker.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import {
  buildLocalGlobalSearchItems,
  GLOBAL_SEARCH_TABS,
  GlobalSearchModal,
  mergeGlobalSearchItems,
} from "./components/GlobalSearchModal.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import { buildShortcutGroups } from "./components/ui/ShortcutCheatSheetModal.js";
import { isImeComposingKeyEvent } from "./lib/ime.js";

const SAMPLE_TEMPLATES: PromptTemplateRecord[] = [
  {
    name: "code-review",
    title: "Code Review",
    description: "Structured code review covering correctness and security",
    category: "review",
    variables: [
      { name: "target", label: "Review Target", required: true },
      { name: "focus", label: "Focus Areas", defaultValue: "correctness & tests", required: false },
    ],
    body: "Review {{target}} focusing on {{focus}}.",
    source: "builtin",
  },
  {
    name: "quick-summary",
    title: "Quick Summary",
    description: "Summarize current thread concisely",
    category: "custom",
    variables: [],
    body: "Summarize key decisions and next steps in 5 bullet points.",
    source: "global",
  },
];

const SAMPLE_COMMANDS = [
  { cmd: "/new", desc: "为当前 Bot 开启新会话" },
  { cmd: "/diff", desc: "在右侧打开代码 Diff 抽屉" },
] as const;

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
    homeDir: "/workspace/bots/dev",
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Refactor auth middleware",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 4,
    totalInputTokens: 1200,
    totalCachedTokens: 800,
    totalOutputTokens: 400,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Auth Middleware Overhaul",
    status: "active",
    phase: "in_progress",
    briefMd: "Migrate legacy auth middleware to JWT verification",
    tags: ["auth", "security"],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 0,
    docCount: 2,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_200_000,
    ...overrides,
  };
}

describe("Web Prompt Templates & Slash Picker", () => {
  it("detects leading /query safely, fuzzy-filters templates, and substitutes {{variables}}", () => {
    expect(detectActiveSlashTemplateQuery("/")).toBe("");
    expect(detectActiveSlashTemplateQuery("/code")).toBe("code");
    expect(detectActiveSlashTemplateQuery("/code review")).toBeNull();
    expect(detectActiveSlashTemplateQuery("hello /code")).toBe("code");
    expect(detectActiveSlashTemplateQuery("check\n/rev")).toBe("rev");
    expect(detectActiveSlashTemplateQuery("https://example.com/path")).toBeNull();
    expect(detectActiveSlashTemplateQuery("src/foo")).toBeNull();

    const filtered = filterPromptTemplates(SAMPLE_TEMPLATES, "cdrv");
    expect(filtered.map((t) => t.name)).toEqual(["code-review"]);

    const extracted = extractTemplateVariables("Check {{service}} in {{env}} ({{service}})");
    expect(extracted.map((v) => v.name)).toEqual(["service", "env"]);

    const missing = renderPromptTemplate(SAMPLE_TEMPLATES[0]!, {});
    expect(missing.missingRequired).toEqual(["target"]);
    expect(missing.rendered).toBe("Review {{target}} focusing on correctness & tests.");

    const rendered = renderPromptTemplate(SAMPLE_TEMPLATES[0]!, { target: "apps/web" });
    expect(rendered.missingRequired).toEqual([]);
    expect(rendered.rendered).toBe("Review apps/web focusing on correctness & tests.");

    expect(slugifyTemplateTitle("Release Audit v2!")).toBe("release-audit-v2");
  });

  it("merges prompt templates and slash commands for picker and guards IME Enter", () => {
    const allEntries = buildSlashPickerEntries({
      templates: SAMPLE_TEMPLATES,
      commands: SAMPLE_COMMANDS,
      query: "",
      includeCommands: true,
    });
    expect(allEntries.map((e) => e.id)).toEqual([
      "tpl:code-review",
      "tpl:quick-summary",
      "cmd:/new",
      "cmd:/diff",
    ]);

    const filteredEntries = buildSlashPickerEntries({
      templates: SAMPLE_TEMPLATES,
      commands: SAMPLE_COMMANDS,
      query: "code",
      includeCommands: true,
    });
    expect(filteredEntries.map((e) => e.id)).toEqual(["tpl:code-review"]);

    // Verify CJK IME composition guard blocks Enter during active composition
    expect(isImeComposingKeyEvent({ key: "Enter", isComposing: true, keyCode: 229 }, { composing: false })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Enter", isComposing: false, keyCode: 13 }, { composing: true })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Enter", isComposing: false, keyCode: 13 }, { composing: false })).toBe(false);
  });

  it("renders composer template button, slash picker popover, and variable dialog markup", () => {
    const pickerHtml = renderToStaticMarkup(
      createElement(PromptTemplatePicker, {
        open: true,
        mode: "slash",
        entries: buildSlashPickerEntries({
          templates: SAMPLE_TEMPLATES,
          commands: SAMPLE_COMMANDS,
          query: "",
        }),
        activeIdx: 0,
        onChangeActiveIdx: () => undefined,
        onSelectEntry: () => undefined,
        onOpenManager: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(pickerHtml).toContain('data-testid="prompt-template-picker"');
    expect(pickerHtml).toContain('data-testid="prompt-template-option-code-review"');
    expect(pickerHtml).toContain('data-testid="open-template-manager-btn"');
    expect(pickerHtml).toContain("内置");

    const composerHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "/code",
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
        modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Ctrl+V",
        promptTemplates: SAMPLE_TEMPLATES,
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(composerHtml).toContain('data-testid="composer-attach-btn"');
    expect(composerHtml).not.toContain('data-testid="composer-slash-btn"');
    expect(composerHtml).not.toContain('data-testid="composer-template-button"');
    expect(composerHtml).toContain('data-testid="prompt-template-picker"');
    expect(composerHtml).toContain("/code-review");

    // Verify TemplateVariablesDialog compiles cleanly with a null template (portal renders on client)
    const closedDialogHtml = renderToStaticMarkup(
      createElement(TemplateVariablesDialog, {
        template: null,
        onClose: () => undefined,
        onInsert: () => undefined,
      }),
    );
    expect(closedDialogHtml).toBe("");
  });
});

describe("Web Global Search Modal (Cmd/Ctrl+Shift+F)", () => {
  it("classifies Cmd/Ctrl+Shift+F globally, blocks IME composition, and documents it in CheatSheet", () => {
    const baseCtx = {
      inspectorOpen: false,
      hasModalOpen: false,
      isEditable: true,
      isTauri: false,
      isMac: true,
    };

    expect(
      classifyCockpitShortcut({ key: "f", metaKey: true, shiftKey: true }, baseCtx),
    ).toBe("toggle_global_search");
    expect(
      classifyCockpitShortcut({ key: "F", ctrlKey: true, shiftKey: true }, { ...baseCtx, isMac: false }),
    ).toBe("toggle_global_search");
    // Cmd+F without shift is reserved for in-conversation Find Bar
    expect(
      classifyCockpitShortcut({ key: "f", metaKey: true, shiftKey: false }, baseCtx),
    ).toBeNull();
    // IME composition must never trigger global search
    expect(
      classifyCockpitShortcut(
        { key: "f", metaKey: true, shiftKey: true, isComposing: true },
        baseCtx,
      ),
    ).toBeNull();

    const groups = buildShortcutGroups(true);
    const navGroup = groups.find((g) => g.id === "navigation");
    expect(navGroup?.items.some((i) => i.label.includes("全局全文搜索"))).toBe(true);
  });

  it("merges instant local matches with remote FTS5 hits and filters across all/messages/workstreams/docs tabs", () => {
    const bots = [makeBot()];
    const sessions = [makeSession()];
    const workstreams = [makeWorkstream()];

    const localItems = buildLocalGlobalSearchItems({
      query: "auth",
      sessions,
      bots,
      workstreams,
    });
    expect(localItems.some((i) => i.kind === "session_local")).toBe(true);
    expect(localItems.some((i) => i.kind === "workstream")).toBe(true);

    const sessionHits: SessionSearchHit[] = [
      {
        sessionId: "sess_1",
        botId: "bot_1",
        sessionTitle: "Refactor auth middleware",
        turnIndex: 3,
        role: "assistant",
        content: "Updated <mark>auth</mark> middleware token validation",
        snippet: "Updated <mark>auth</mark> middleware token validation",
      },
    ];
    const workstreamHits: WorkstreamSearchHit[] = [
      {
        workstreamId: "ws_1",
        title: "Auth Middleware Overhaul",
        status: "active",
        phase: "in_progress",
        briefMd: "Migrate auth",
        updatedAt: 1_700_000_200_000,
        matchSource: "brief",
        snippet: "Migrate legacy <mark>auth</mark> middleware",
      },
      {
        workstreamId: "ws_1",
        title: "Auth Middleware Overhaul",
        status: "active",
        phase: "in_progress",
        briefMd: "Migrate auth",
        updatedAt: 1_700_000_200_000,
        matchSource: "doc",
        matchDocSlug: "auth-spec",
        matchDocTitle: "Auth Spec Doc",
        snippet: "JWT <mark>auth</mark> signing rules",
      },
    ];

    const allItems = mergeGlobalSearchItems({
      localItems,
      sessionHits,
      workstreamHits,
      category: "all",
      sessions,
      bots,
    });
    // Remote hits deduplicate matching local session & workstream items
    expect(allItems.filter((i) => i.sessionId === "sess_1")).toHaveLength(1);
    expect(allItems.find((i) => i.sessionId === "sess_1")?.turnIndex).toBe(3);

    const msgOnly = mergeGlobalSearchItems({
      localItems,
      sessionHits,
      workstreamHits,
      category: "messages",
      sessions,
      bots,
    });
    expect(msgOnly.every((i) => i.category === "messages")).toBe(true);
    expect(msgOnly.some((i) => i.kind === "session_hit")).toBe(true);

    const wsOnly = mergeGlobalSearchItems({
      localItems,
      sessionHits,
      workstreamHits,
      category: "workstreams",
      sessions,
      bots,
    });
    expect(wsOnly.every((i) => i.category === "workstreams")).toBe(true);
    expect(wsOnly).toHaveLength(1);

    const docsOnly = mergeGlobalSearchItems({
      localItems,
      sessionHits,
      workstreamHits,
      category: "docs",
      sessions,
      bots,
    });
    expect(docsOnly).toHaveLength(1);
    expect(docsOnly[0]?.kind).toBe("doc");
    expect(docsOnly[0]?.title).toBe("Auth Spec Doc");
  });

  it("renders accessible GlobalSearchModal with filter tabs and highlighted match snippets", () => {
    expect(GLOBAL_SEARCH_TABS.map((t) => t.id)).toEqual([
      "all",
      "messages",
      "workstreams",
      "docs",
      "knowledge_memory",
      "bookmarks",
    ]);

    const html = renderToStaticMarkup(
      createElement(GlobalSearchModal, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        sessions: [makeSession()],
        bots: [makeBot()],
        workstreams: [makeWorkstream()],
        initialQuery: "auth",
        initialSessionHits: [
          {
            sessionId: "sess_1",
            botId: "bot_1",
            sessionTitle: "Refactor auth middleware",
            turnIndex: 2,
            role: "assistant",
            content: "Check auth middleware",
            snippet: "Check <mark>auth</mark> middleware",
          },
        ],
        initialWorkstreamHits: [
          {
            workstreamId: "ws_1",
            title: "Auth Middleware Overhaul",
            status: "active",
            phase: "in_progress",
            briefMd: "Auth brief",
            updatedAt: 1_700_000_200_000,
            matchSource: "doc",
            matchDocSlug: "auth-spec",
            matchDocTitle: "Auth Spec Doc",
            snippet: "JWT <mark>auth</mark> signing rules",
          },
        ],
        onSelectSession: () => undefined,
        onSelectWorkstream: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="global-search-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-testid="global-search-tab-all"');
    expect(html).toContain('data-testid="global-search-tab-messages"');
    expect(html).toContain('data-testid="global-search-tab-workstreams"');
    expect(html).toContain('data-testid="global-search-tab-docs"');
    expect(html).toContain('<mark class="nous-mark">auth</mark>');
    expect(html).toContain("Auth Spec Doc");
    expect(html).toContain("Turn #2");
  });
});
