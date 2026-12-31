import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  DurableEventRecord,
  NodeSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import {
  extractOutboundDrafts,
  type ConversationTurn,
  type NativeSubagentLane,
  type ToolExecutionStep,
} from "./lib/chat-stream.js";
import {
  IME_POST_COMPOSITION_ENTER_GUARD_MS,
  isImeComposingKeyEvent,
  shouldTriggerComposerSend,
} from "./lib/ime.js";
import {
  MarkdownRenderer,
  serializeTableToCsv,
  serializeTableToMarkdown,
} from "./components/MarkdownRenderer.js";
import { SessionPlanBar } from "./components/SessionPlanBar.js";
import {
  applyMentionInsertion,
  buildComposerMentionItems,
  ConversationComposer,
  detectActiveMentionQuery,
  filterMentionItems,
  resolveSendShortcutFromWindowEvent,
  SEND_SHORTCUT_CHANGED_EVENT,
  type ComposerMentionItem,
} from "./components/conversation/ConversationComposer.js";
import {
  computeWindowedTurnSlice,
  ConversationStreamList,
  extractTurnSearchableText,
  findMatchingTurnKeys,
  shouldAutoExpandWindowedTurns,
  stepSearchMatchIndex,
  TURN_WINDOW_INITIAL_COUNT,
  TURN_WINDOW_THRESHOLD,
} from "./components/conversation/ConversationStreamList.js";
import {
  sanitizeInternalIds,
  SubagentSwimlanes,
} from "./components/conversation/SubagentSwimlanes.js";
import {
  classifyToolTimelineErrors,
  formatHumanToolSummary,
  ThinkingBlock,
  ToolTimelineGroup,
} from "./components/conversation/ToolTimelineGroup.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

const BASE_SESSION: SessionSummary = {
  id: "sess_uiv2_main",
  botId: "bot_coord",
  nodeId: "node_local",
  title: "UI v2 Core Conversation",
  branchName: "feat/ui-v2-core",
  worktreePath: "/workspace/wt/feat-ui-v2-core",
  provider: "mock-acp",
  model: "claude-sonnet-4",
  effort: "high",
  generation: 1,
  status: "idle",
  turnCount: 2,
  stepCount: 5,
  totalInputTokens: 3200,
  totalCachedTokens: 1200,
  totalOutputTokens: 800,
  createdAt: 1_750_000_000_000,
  updatedAt: 1_750_000_040_000,
};

function makeTool(overrides: Partial<ToolExecutionStep> = {}): ToolExecutionStep {
  return {
    id: `tool_${Math.random().toString(36).slice(2, 7)}`,
    callId: `call_${Math.random().toString(36).slice(2, 7)}`,
    name: "read_file",
    label: "读取与检索",
    detail: "apps/web/src/components/MarkdownRenderer.tsx",
    category: "read",
    input: { path: "apps/web/src/components/MarkdownRenderer.tsx" },
    status: "done",
    durationMs: 120,
    ...overrides,
  };
}

function makeTurn(turnIndex: number, userText: string, assistantText: string): ConversationTurn {
  return {
    turnIndex,
    userEvent: {
      eventId: `ev_u_${turnIndex}`,
      text: userText,
      permissionLevel: "L1",
      artifacts: [],
      createdAt: 1_750_000_000_000 + turnIndex * 10_000,
    },
    childReports: [],
    steers: [],
    tools: [],
    failovers: [],
    acpExtensions: [],
    approvals: [],
    takeovers: [],
    decisions: [],
    delegations: [],
    assistantFinal: {
      eventId: `ev_a_${turnIndex}`,
      seq: turnIndex * 2,
      finalText: assistantText,
      createdAt: 1_750_000_005_000 + turnIndex * 10_000,
    },
  };
}

function makeComposerProps(
  overrides: Partial<Parameters<typeof ConversationComposer>[0]> = {},
): Parameters<typeof ConversationComposer>[0] {
  return {
    session: BASE_SESSION,
    isRunning: false,
    sending: false,
    isViewingOlderSegment: false,
    prompt: "",
    setPromptState: () => {},
    setPromptProgrammatically: () => {},
    syncTextareaHeight: () => {},
    textareaRef: { current: null },
    fileInputRef: { current: null },
    attachments: [],
    onRemoveAttachment: () => {},
    onUploadFiles: async () => {},
    onPaste: () => {},
    matchedSlashCommands: [],
    showSlashHints: false,
    slashActiveIdx: 0,
    setSlashActiveIdx: () => {},
    executeSlashCommand: () => false,
    modelGroups: {
      primary: [{ id: "claude-sonnet-4", label: "claude-sonnet-4" }],
      others: [],
    },
    customModelInput: "claude-sonnet-4",
    setCustomModelInput: () => {},
    onSwitchModel: async () => {},
    permissionLevel: "L1",
    setPermissionLevel: () => {},
    botPermissionCeiling: 1,
    botPermissionBadgeShortLabel: "L1",
    pasteShortcutLabel: "⌘V",
    onCancel: async () => {},
    onSendOrSteer: async () => {},
    ...overrides,
  };
}

describe("@nous/web UI v2: Core Conversation, Markdown 2.0, Timelines, Plan Tray & Composer 2.0", () => {
  // =========================================================================
  // 1. Markdown Engine 2.0: Safe <br>, Table Copy, Clean Links & Draft Filter
  // =========================================================================

  it("renders standalone <br>/<br/>/<br /> as real <br/> elements in GFM tables and prose while keeping code untouched and blocking XSS HTML", () => {
    const md = [
      "| 平台 | 说明 | 编号 |",
      "| --- | --- | --- |",
      "| Harmony | 第一行<br>第二行<br/>第三行 | #7406957022 |",
      "",
      "正文第一行<br />正文第二行",
      "",
      "行内代码保留字面量：`<br>` 与 `<br/>`",
      "",
      "```html",
      "<div><br></div>",
      "```",
      "",
      "危险脚本：<script>alert(1)</script> 和 <img src=x onerror=alert(1)>",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: md,
        eventId: "evt_md_br",
        onFileClick: () => {},
        onWebPreviewClick: () => {},
      }),
    );

    // Table cells & prose render actual <br/> elements with zero literal &lt;br&gt;
    expect(html).toMatch(/<td>第一行<br\/>\s*第二行<br\/>\s*第三行<\/td>/);
    expect(html).toMatch(/<p>正文第一行<br\/>\s*正文第二行<\/p>/);
    expect(html).not.toContain("第一行&lt;br&gt;");
    expect(html).toContain('data-testid="md-table-toolbar"');
    expect(html).toContain("Markdown");
    expect(html).toContain("CSV");

    // Inline code and fenced code blocks keep literal <br> escaped verbatim (React SSR escapes `<` as `&lt;`)
    expect(html).toMatch(/<code>&lt;br(?:&gt;|>)<\/code>/);
    expect(html).toMatch(/<code>&lt;br\/(?:&gt;|>)<\/code>/);
    expect(html).toContain("&lt;br");

    // Strict zero-rehype-raw XSS guarantee: <script> and <img onerror> are NEVER rendered as live HTML tags
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).toMatch(/&lt;script(?:&gt;|>)alert\(1\)&lt;\/script(?:&gt;|>)/);
    expect(html).toMatch(/&lt;img src=x onerror=alert\(1\)(?:&gt;|>)/);

    // Verify Markdown & CSV table serializers
    const rows = [
      ["Platform", "Notes", "ID"],
      ["Harmony", "Line 1\nLine 2 | pipe", "#7406957022"],
      ["Web", 'Quote "ok", comma', "42"],
    ];
    expect(serializeTableToMarkdown(rows)).toBe(
      [
        "| Platform | Notes | ID |",
        "| --- | --- | --- |",
        "| Harmony | Line 1<br>Line 2 \\| pipe | #7406957022 |",
        '| Web | Quote "ok", comma | 42 |',
      ].join("\n"),
    );
    expect(serializeTableToCsv(rows)).toBe(
      [
        "Platform,Notes,ID",
        'Harmony,"Line 1\nLine 2 | pipe",#7406957022',
        'Web,"Quote ""ok"", comma",42',
      ].join("\n"),
    );

    // Verify CSS rules for anti-mid-word-wrap, wide breakout, and clean table links
    const css = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8");
    expect(css).toContain("word-break: normal;");
    expect(css).toContain("overflow-wrap: break-word;");
    expect(css).toContain("@container conv-stage (min-width: 1180px)");
    expect(css).toContain(".nous-markdown table .nous-md-link-hover-pill");
    expect(css).toContain("content-visibility: auto;");
  });

  it("extractOutboundDrafts ignores bare placeholders, empty payloads, and code-quoted syntax examples", () => {
    // 1. Bare placeholder prose & empty JSON objects must NOT emit draft cards
    const proseWithPlaceholders = [
      "如需外发消息，请输出 `<!-- OUTBOUND_DRAFT {\"content\":\"hello\"} -->` 格式。",
      "",
      "示例占位：<!-- OUTBOUND_DRAFT ... -->",
      "",
      '空草稿：<!-- OUTBOUND_DRAFT {"target":"...","content":"..."} -->',
      "",
      "空对象：<!-- OUTBOUND_DRAFT {} -->",
      "",
      "```markdown",
      '<!-- OUTBOUND_DRAFT {"channel":"feishu","target":"Group","content":"Code block example"} -->',
      "```",
    ].join("\n");

    const noDrafts = extractOutboundDrafts(proseWithPlaceholders);
    expect(noDrafts.drafts).toHaveLength(0);
    expect(noDrafts.cleanMarkdown).toContain("`<!-- OUTBOUND_DRAFT");

    // 2. Real structured payload emits exactly one clean draft card
    const realDraft = [
      "已生成发布通告。",
      '<!-- OUTBOUND_DRAFT {"channel":"feishu","target":"Release Group","title":"v0.10.0 发布","content":"全部回归验证通过。"} -->',
    ].join("\n\n");
    const extracted = extractOutboundDrafts(realDraft);
    expect(extracted.drafts).toHaveLength(1);
    expect(extracted.drafts[0]).toMatchObject({
      channel: "feishu",
      target: "Release Group",
      title: "v0.10.0 发布",
      content: "全部回归验证通过。",
    });
    expect(extracted.cleanMarkdown).toBe("已生成发布通告。");
  });

  // =========================================================================
  // 2. Thinking Stream, Semantic Tool Timeline & Delegation / Subagent Cards
  // =========================================================================

  it("formats semantic human-readable tool summaries and distinguishes recovered vs fatal tool errors", () => {
    const tools: ToolExecutionStep[] = [
      ...Array.from({ length: 7 }, (_, i) => makeTool({ id: `r${i}`, category: "read" })),
      ...Array.from({ length: 3 }, (_, i) => makeTool({ id: `e${i}`, category: "edit", name: "edit_file" })),
      ...Array.from({ length: 2 }, (_, i) => makeTool({ id: `x${i}`, category: "exec", name: "run_command" })),
      ...Array.from({ length: 10 }, (_, i) =>
        makeTool({ id: `m${i}`, category: "other", name: `mcp__hub__tool_${i}` }),
      ),
    ];

    expect(formatHumanToolSummary(tools)).toBe(
      "读取 7 个文件 · 编辑 3 处 · 执行 2 条命令 · 10 次扩展调用",
    );

    // Low-rate transient error: 1 of 4 steps errored (25% < 30%, 1 consecutive < 5) and later succeeded -> calm recovered
    const recoveredSteps: ToolExecutionStep[] = [
      makeTool({ id: "s1", category: "exec", name: "run_command", status: "error", isError: true }),
      makeTool({ id: "s2", category: "exec", name: "run_command", status: "done", isError: false }),
      makeTool({ id: "s3", category: "exec", name: "run_command", status: "done", isError: false }),
      makeTool({ id: "s4", category: "exec", name: "run_command", status: "done", isError: false }),
    ];
    expect(classifyToolTimelineErrors(recoveredSteps)).toEqual({
      severity: "recovered",
      errorCount: 1,
      recoveredCount: 1,
      errorRate: 0.25,
      maxConsecutiveErrors: 1,
    });
    const recoveredHtml = renderToStaticMarkup(
      createElement(ToolTimelineGroup, { tools: recoveredSteps }),
    );
    expect(recoveredHtml).toContain("执行 3 条命令 · 1 次失败");
    expect(recoveredHtml).toContain('data-error-severity="recovered"');
    expect(recoveredHtml).toContain('data-testid="tool-recovered-note"');
    expect(recoveredHtml).not.toContain('data-testid="tool-fatal-badge"');
    expect(recoveredHtml).not.toContain("ui-badge-danger");

    // Fatal trailing error: final step failed -> danger red badge
    const fatalSteps: ToolExecutionStep[] = [
      makeTool({ id: "f1", category: "read", status: "done" }),
      makeTool({ id: "f2", category: "exec", name: "run_command", status: "error", isError: true }),
    ];
    expect(classifyToolTimelineErrors(fatalSteps)).toEqual({
      severity: "fatal",
      errorCount: 1,
      recoveredCount: 0,
      errorRate: 0.5,
      maxConsecutiveErrors: 1,
    });
    const fatalHtml = renderToStaticMarkup(createElement(ToolTimelineGroup, { tools: fatalSteps }));
    expect(fatalHtml).toContain('data-error-severity="fatal"');
    expect(fatalHtml).toContain('data-testid="tool-fatal-badge"');
    expect(fatalHtml).toContain("ui-badge-danger");
  });

  it("ThinkingBlock renders a unified compact single-row disclosure header in both live and completed states", () => {
    const liveHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: "分析第 1 步\n分析第 2 步\n分析第 3 步\n分析第 4 步\n分析第 5 步",
        live: true,
      }),
    );
    expect(liveHtml).toContain('data-live="true"');
    expect(liveHtml).toContain("nous-thinking-header");
    expect(liveHtml).toContain("正在深度思考…");
    expect(liveHtml).toContain('data-testid="thinking-inline-preview"');
    expect(liveHtml).toContain("分析第 5 步");
    expect(liveHtml).not.toContain("nous-thinking-live-viewport");

    const doneHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: "已完成的思考内容",
        durationMs: 12_000,
        live: false,
      }),
    );
    expect(doneHtml).toContain('data-live="false"');
    expect(doneHtml).toContain("nous-thinking-header");
    expect(doneHtml).toContain("已深度思考 · 12s");
    expect(doneHtml).not.toContain('data-testid="thinking-inline-preview"');
    expect(doneHtml).not.toContain("已完成的思考内容");
  });

  it("hides raw internal IDs and 0 tokens on Delegation & Subagent cards and renders responsive 2-column grids", () => {
    expect(sanitizeInternalIds("ws_98b7a1c2 · 审查接口")).toBe("审查接口");
    expect(sanitizeInternalIds("Subagent 123e4567-e89b-12d3-a456-426614174000")).toBe("Subagent");

    const lanes: NativeSubagentLane[] = [
      {
        subagentId: "123e4567-e89b-12d3-a456-426614174000",
        role: "Code Researcher ws_98b7a1c2",
        promptPreview: "检查 sess_deadbeef01 的边界用例",
        status: "done",
        startedAt: 1000,
        finishedAt: 5000,
        tools: [makeTool({ id: "t1", category: "read" }), makeTool({ id: "t2", category: "read" })],
      },
      {
        subagentId: "abcdef12-3456-7890-abcd-ef1234567890",
        role: "QA Verifier",
        promptPreview: "验证 Playwright 暗色模式",
        status: "running",
        startedAt: 2000,
        tools: [makeTool({ id: "t3", category: "exec", status: "running" })],
      },
    ];

    const lanesHtml = renderToStaticMarkup(createElement(SubagentSwimlanes, { lanes }));
    const lanesVisibleText = lanesHtml.replace(/<[^>]+>/g, " ");
    expect(lanesHtml).toContain('class="nous-subagent-grid"');
    expect(lanesHtml).toContain('data-compact="false"');
    expect(lanesVisibleText).toContain("Code Researcher");
    expect(lanesVisibleText).not.toContain("ws_98b7a1c2");
    expect(lanesVisibleText).not.toContain("sess_deadbeef01");
    expect(lanesVisibleText).not.toContain("123e4567-e89b-12d3-a456-426614174000");

    // TurnBlock delegation cards: hide 0 tokens and raw ws_ IDs
    const zeroTokenChild: SessionSummary = {
      ...BASE_SESSION,
      id: "sess_child_1",
      botId: "bot_qa",
      title: "ws_98b7a1c2 验证登录流程",
      status: "running",
      turnCount: 1,
      stepCount: 4,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      createdAt: 1_750_000_000_000,
      updatedAt: 1_750_000_015_000,
    };
    const secondChild: SessionSummary = {
      ...zeroTokenChild,
      id: "sess_child_2",
      title: "性能基准测试",
      totalInputTokens: 1200,
      totalOutputTokens: 300,
    };
    const turnWithDelegations: ConversationTurn = {
      ...makeTurn(1, "并行验证", "正在汇总结果"),
      delegations: [zeroTokenChild, secondChild],
    };
    const turnHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: turnWithDelegations,
        turnEvents: [] as DurableEventRecord[],
        segmentSessionId: BASE_SESSION.id,
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: BASE_SESSION,
        bot: null,
        bots: [],
        botById: new Map([
          [
            "bot_qa",
            {
              id: "bot_qa",
              slug: "qa",
              name: "QA Bot",
              defaultNodeId: "node_local",
              defaultProvider: "mock-acp",
              defaultModel: "claude-sonnet-4",
              defaultEffort: "high",
              permissionPolicy: "L1",
              homeDir: "/workspace",
              updatedAt: 1,
            },
          ],
        ]),
        nodeById: new Map(),
        childSessionById: new Map(),
        activeStreamSessionId: BASE_SESSION.id,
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
        onOpenInspector: () => {},
        onOpenFile: () => {},
        onCopyText: async () => {},
        onQuickReply: async () => {},
        onResolveApproval: async () => {},
        onCancelTakeover: async () => {},
        onAnswerDecision: async () => {},
        onDismissDecision: async () => {},
        onInlineRollback: async () => {},
        onRollbackAndResend: async () => {},
      }),
    );
    expect(turnHtml).toContain('data-testid="delegation-cards-grid"');
    expect(turnHtml).toContain('data-multi="true"');
    expect(turnHtml).toContain("QA Bot");
    expect(turnHtml).toContain("验证登录流程");
    expect(turnHtml).not.toContain("ws_98b7a1c2");
    expect(turnHtml).not.toContain("0 tokens");
    expect(turnHtml).toContain("1.5k tokens");
  });

  // =========================================================================
  // 3. Docked Plan Tray + Composer 2.0 (@ Mentions, Shortcut Sync, IME)
  // =========================================================================

  it("SessionPlanBar renders docked floating tray and collapses completed idle plans into an ultra-compact pill", () => {
    const donePlan = {
      entries: [
        { content: "Step 1", status: "completed" as const, priority: "medium" as const },
        { content: "Step 2", status: "completed" as const, priority: "medium" as const },
        { content: "Step 3", status: "completed" as const, priority: "medium" as const },
      ],
      turnIndex: 3,
      updatedAt: 1000,
    };

    const pillHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, { plan: donePlan, sessionStatus: "idle" }),
    );
    expect(pillHtml).toContain("nous-plan-tray-wrap");
    expect(pillHtml).toContain("nous-plan-pill-complete");
    expect(pillHtml).toContain('data-compact-pill="true"');
    expect(pillHtml).toContain("已完成 3/3");
    expect(pillHtml).toContain("· 展开");

    const runningHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: {
          entries: [
            { content: "Step 1", status: "completed" as const, priority: "medium" as const },
            { content: "Step 2", status: "in_progress" as const, priority: "high" as const },
          ],
          turnIndex: 2,
          updatedAt: 2000,
        },
        sessionStatus: "running",
      }),
    );
    expect(runningHtml).toContain("nous-plan-floating");
    expect(runningHtml).toContain('data-compact-pill="false"');
  });

  it("Composer 2.0 declutters toolbar, syncs nous:send-shortcut-changed live, supports @ context mentions and IME guard", () => {
    // 1. Live window event parsing for `nous:send-shortcut-changed`
    expect(SEND_SHORTCUT_CHANGED_EVENT).toBe("nous:send-shortcut-changed");
    const evtStr = new CustomEvent(SEND_SHORTCUT_CHANGED_EVENT, { detail: "mod_enter" });
    expect(resolveSendShortcutFromWindowEvent(evtStr)).toBe("mod_enter");
    const evtObj = new CustomEvent(SEND_SHORTCUT_CHANGED_EVENT, {
      detail: { shortcut: "enter" },
    });
    expect(resolveSendShortcutFromWindowEvent(evtObj)).toBe("enter");

    // 2. `@` Mention detection, filtering & insertion
    expect(detectActiveMentionQuery("请让 @qab", 7)).toEqual({
      start: 3,
      end: 7,
      query: "qab",
    });
    // Must NEVER trigger inside email addresses
    expect(detectActiveMentionQuery("contact user@example.com", 24)).toBeNull();
    // Trailing space closes mention query
    expect(detectActiveMentionQuery("@qabot check", 12)).toBeNull();

    const bots: BotSummary[] = [
      {
        id: "b1",
        slug: "qabot",
        name: "QA Verifier",
        defaultNodeId: "n1",
        defaultProvider: "mock-acp",
        defaultModel: "claude-sonnet-4",
        defaultEffort: "high",
        permissionPolicy: "L1",
        homeDir: "/workspace",
        updatedAt: 1,
      },
    ];
    const workstreams: WorkstreamSummary[] = [
      {
        id: "ws_1",
        title: "UI v2 Polish",
        phase: "in_progress",
        status: "active",
        briefMd: "",
        tags: [],
        activeSessionCount: 1,
        totalSessionCount: 2,
        activeWorktreeCount: 1,
        docCount: 0,
        createdAt: 1,
        updatedAt: 2,
      },
    ];
    const nodes: NodeSummary[] = [
      {
        id: "n1",
        name: "dev-linux",
        platform: "linux",
        arch: "x64",
        status: "online",
        lastHeartbeat: 1,
        capabilities: {
          acpProviders: [],
          herdrCore: true,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
      },
    ];
    const turnWithFile: ConversationTurn = {
      ...makeTurn(1, "read", "ok"),
      tools: [makeTool({ detail: "read_file · apps/web/src/components/MarkdownRenderer.tsx" })],
    };
    const items: ComposerMentionItem[] = buildComposerMentionItems({
      bots,
      workstreams,
      nodes,
      turns: [turnWithFile],
    });
    expect(items.map((x) => x.kind)).toEqual(["bot", "workstream", "node", "file"]);

    const matched = filterMentionItems(items, "qabot");
    expect(matched).toHaveLength(1);
    expect(matched[0]!.insertText).toBe("@qabot");

    const inserted = applyMentionInsertion("请让 @qab 验收", { start: 3, end: 7 }, matched[0]!);
    expect(inserted.nextText).toBe("请让 @qabot 验收");
    expect(inserted.nextCaret).toBe(9);

    // 3. Composer 2.0 rendered DOM: merged Model·Effort pill, Shield pill, branch chip, NO permanent send-shortcut dropdown, @ mention menu visible when typing @
    const html = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({
          prompt: "请让 @qab",
          sendShortcut: "mod_enter",
          isMac: true,
          mentionItems: items,
        }),
      ),
    );
    expect(html).toContain('data-testid="composer-card"');
    expect(html).toContain('data-testid="composer-attach-btn"');
    expect(html).not.toContain('data-testid="composer-slash-btn"');
    expect(html).not.toContain("nous-composer-toolbar-divider");
    expect(html).toContain('data-testid="composer-model-effort-trigger"');
    expect(html).toContain("claude-sonnet-4");
    expect(html).toContain("high");
    expect(html).toContain('data-testid="composer-permission-trigger"');
    expect(html).toContain('data-testid="session-permission-mode-select"');
    expect(html).toContain("Full Access");
    expect(html).toContain("Auto Edit");
    expect(html).toContain("Ask");
    expect(html).toContain("Read Only");
    // Bottom Git branch chip removed (ConversationHeaderGitPill renders live branch/dirty/PR status in header)
    expect(html).not.toContain('data-testid="composer-context-chip"');
    // Voice button sits in the right action group after permission trigger and before send button
    expect(html.indexOf('data-testid="composer-permission-trigger"')).toBeLessThan(
      html.indexOf('data-testid="composer-voice-btn"'),
    );
    expect(html.indexOf('data-testid="composer-voice-btn"')).toBeLessThan(
      html.indexOf('id="send-turn-btn"'),
    );
    expect(html).not.toContain('data-testid="send-shortcut-toggle"');
    expect(html).toContain('data-send-shortcut="mod_enter"');
    expect(html).toContain("⌘+Enter 发送，Enter 换行");
    expect(html).toContain('data-testid="composer-mention-menu"');
    expect(html).toContain("QA Verifier");

    // 4. IME composition safety holds across Enter & post-compositionend guard
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        { composing: false, lastCompositionEndAt: 1000, now: 1000 + IME_POST_COMPOSITION_ENTER_GUARD_MS - 5 },
      ),
    ).toBe(true);
    expect(shouldTriggerComposerSend({ key: "Enter", isComposing: true }, "enter")).toBe(false);
    expect(
      shouldTriggerComposerSend({ key: "Enter", metaKey: true, keyCode: 229 }, "mod_enter"),
    ).toBe(false);
  });

  // =========================================================================
  // 4. In-Conversation Search (Cmd/Ctrl+F) & Long-Session Turn Windowing
  // =========================================================================

  it("supports Cmd+F match stepping and progressive turn windowing (>24 turns -> latest 20 with sticky expand pill)", () => {
    const turns = Array.from({ length: 30 }, (_, i) =>
      makeTurn(
        i + 1,
        `用户提问第 ${i + 1} 轮${i === 2 ? " 包含关键词 AlphaTarget" : ""}`,
        `助手回复第 ${i + 1} 轮${i === 27 ? " 命中 ALPHATARGET 结论" : ""}`,
      ),
    );

    // 1. Pure windowing helper: <=24 renders all; >24 collapses to latest 20
    expect(TURN_WINDOW_THRESHOLD).toBe(24);
    expect(TURN_WINDOW_INITIAL_COUNT).toBe(20);
    const smallSlice = computeWindowedTurnSlice(turns.slice(0, 24), 20);
    expect(smallSlice.hiddenCount).toBe(0);
    expect(smallSlice.visibleTurns).toHaveLength(24);

    const largeSlice = computeWindowedTurnSlice(turns, 20);
    expect(largeSlice.hiddenCount).toBe(10);
    expect(largeSlice.visibleTurns).toHaveLength(20);
    expect(largeSlice.visibleTurns[0]!.turnIndex).toBe(11);
    expect(largeSlice.visibleTurns[19]!.turnIndex).toBe(30);

    // Expanding window reveals earlier turns cleanly
    const expandedSlice = computeWindowedTurnSlice(turns, 40);
    expect(expandedSlice.hiddenCount).toBe(0);
    expect(expandedSlice.visibleTurns).toHaveLength(30);

    // Scroll auto-expand guard: initial downward smooth scroll (0 -> 40 -> 90) MUST NOT auto-expand;
    // genuine upward scroll after settling away from top (2400 -> 80) MUST auto-expand!
    expect(
      shouldAutoExpandWindowedTurns({
        loadingEvents: false,
        hiddenCount: 8,
        scrollTop: 40,
        prevScrollTop: 0,
        hasScrolledAwayFromTop: false,
        nowMs: 1000,
        lastAutoExpandAtMs: 0,
      }),
    ).toBe(false);
    expect(
      shouldAutoExpandWindowedTurns({
        loadingEvents: false,
        hiddenCount: 8,
        scrollTop: 90,
        prevScrollTop: 40,
        hasScrolledAwayFromTop: true,
        nowMs: 1000,
        lastAutoExpandAtMs: 0,
      }),
    ).toBe(false);
    expect(
      shouldAutoExpandWindowedTurns({
        loadingEvents: false,
        hiddenCount: 8,
        scrollTop: 80,
        prevScrollTop: 2400,
        hasScrolledAwayFromTop: true,
        nowMs: 1000,
        lastAutoExpandAtMs: 0,
      }),
    ).toBe(true);
    // Respects cooldown window to avoid runaway expansion in a single wheel gesture
    expect(
      shouldAutoExpandWindowedTurns({
        loadingEvents: false,
        hiddenCount: 8,
        scrollTop: 40,
        prevScrollTop: 80,
        hasScrolledAwayFromTop: true,
        nowMs: 1100,
        lastAutoExpandAtMs: 1000,
      }),
    ).toBe(false);

    // 2. Search helpers match case-insensitively across all turns (including collapsed ones!)
    const entries = turns.map((t) => ({ key: `${BASE_SESSION.id}:${t.turnIndex}`, turn: t }));
    expect(extractTurnSearchableText(turns[2]!)).toContain("AlphaTarget");
    const matches = findMatchingTurnKeys(entries, "alphatarget");
    expect(matches).toEqual([`${BASE_SESSION.id}:3`, `${BASE_SESSION.id}:28`]);

    // Step forward/backward with wrap-around
    expect(stepSearchMatchIndex(0, 2, 1)).toBe(1);
    expect(stepSearchMatchIndex(1, 2, 1)).toBe(0);
    expect(stepSearchMatchIndex(0, 2, -1)).toBe(1);
    expect(stepSearchMatchIndex(0, 0, 1)).toBe(-1);

    // 3. ConversationStreamList SSR verifies both turn windowing pill and Cmd+F floating bar
    const eventsByTurn = new Map<number, DurableEventRecord[]>();
    const streamHtml = renderToStaticMarkup(
      createElement(ConversationStreamList, {
        scrollContainerRef: { current: null },
        onContainerScroll: () => {},
        showScrollBottomBtn: false,
        onScrollToBottom: () => {},
        theme: "light",
        session: BASE_SESSION,
        bot: null,
        node: null,
        project: null,
        effectiveCwd: "/workspace",
        pasteShortcutLabel: "⌘V",
        activeStreamSessionId: BASE_SESSION.id,
        isViewingOlderSegment: false,
        unloadedPriorGenerationsCount: 0,
        loadingPriorGen: false,
        unloadedPriorAnchorLabel: "",
        onLoadPriorGeneration: async () => {},
        priorSegmentTimelines: [],
        priorChainGenerations: [],
        currentChainGen: null,
        resolveRolloverDividerMeta: () => ({
          fromSessionId: "",
          toSessionId: "",
          toGenerationIndex: 1,
          isJustNow: false,
          rolloverReason: null,
          continuityBrief: null,
        }),
        hasMoreEvents: false,
        loadingEvents: false,
        loadingEarlierEvents: false,
        onLoadEarlierEvents: async () => {},
        eventsLength: 60,
        loadedPriorSegmentsLength: 0,
        turns,
        eventsByTurn,
        optimisticMsg: null,
        hasLiveStream: false,
        liveAttachesToLastTurn: false,
        liveText: "",
        liveThinking: "",
        runningElapsedMs: 0,
        onOpenFile: () => {},
        initialFindOpen: true,
        initialFindQuery: "alphatarget",
        sharedTurnProps: {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          session: BASE_SESSION,
          bot: null,
          bots: [],
          botById: new Map(),
          nodeById: new Map(),
          childSessionById: new Map(),
          activeStreamSessionId: BASE_SESSION.id,
          flashedTurn: null,
          liveAttachesToLastTurn: false,
          lastTurnIndex: 30,
          latestFinalTurnIndex: 30,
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
          onOpenInspector: () => {},
          onOpenFile: () => {},
          onCopyText: async () => {},
          onQuickReply: async () => {},
          onResolveApproval: async () => {},
          onCancelTakeover: async () => {},
          onAnswerDecision: async () => {},
          onDismissDecision: async () => {},
          onInlineRollback: async () => {},
          onRollbackAndResend: async () => {},
        },
      }),
    );

    expect(streamHtml).toContain('data-testid="expand-earlier-turns-btn"');
    expect(streamHtml).toContain("显示更早的 10 轮对话");
    // Turn 11..30 rendered (20 turns), Turn 1..10 collapsed initially
    expect(streamHtml).toContain('data-turn-index="11"');
    expect(streamHtml).toContain('data-turn-index="30"');
    expect(streamHtml).not.toContain('data-turn-index="1"');

    // Floating Find Bar rendered with accurate 1 / 2 counter and search match highlight on visible Turn 28
    expect(streamHtml).toContain('data-testid="conversation-find-bar"');
    expect(streamHtml).toContain('data-testid="conversation-find-counter"');
    expect(streamHtml).toContain("1 / 2");
    expect(streamHtml).toContain(`data-turn-key="${BASE_SESSION.id}:28"`);
    expect(streamHtml).toContain('data-search-match="true"');
  });
});
