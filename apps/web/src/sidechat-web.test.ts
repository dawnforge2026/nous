import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RightInspector } from "./components/RightInspector.js";
import {
  InspectorSidechatPane,
  SidechatTurnItem,
} from "./components/inspector/InspectorSidechatPane.js";
import {
  buildSidechatStarterChips,
  classifySidechatTools,
  deriveSidechatDisplayTitle,
  formatCitationsForPrompt,
  formatSidechatBringBackText,
  formatSidechatSingleReplyBringBackText,
  getValidSidechatTurns,
  parseSidechatSlashCommand,
  splitStoredUserCitations,
} from "./components/inspector/sidechat-helpers.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import { parseOpenInspectorTabDetail } from "./hooks/useAppShellEvents.js";
import { isSidechatShortcutEvent, sidechatShortcutLabel } from "./lib/platform.js";
import type { BotSummary, DurableEventRecord, NodeSummary, SessionSummary } from "./lib/api.js";
import {
  buildConversationTimeline,
  type ConversationTurn,
  type ToolExecutionStep,
} from "./lib/chat-stream.js";

const mockNode: NodeSummary = {
  id: "node_1",
  name: "Dev Machine",
  platform: "linux",
  arch: "x64",
  status: "online",
  capabilities: { acpProviders: ["codex-acp", "claude-code-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
  allowedRoots: ["/workspace"],
  lastHeartbeat: Date.now(),
};

const mockBotL1: BotSummary = {
  id: "bot_1",
  name: "Builder",
  defaultNodeId: "node_1",
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5.4",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  homeDir: "/workspace",
};

const mockBotL0: BotSummary = {
  ...mockBotL1,
  id: "bot_ro",
  name: "Reader",
  permissionPolicy: "L0",
};

const mockSession: SessionSummary = {
  id: "sess_parent",
  botId: "bot_1",
  nodeId: "node_1",
  rootSessionId: "sess_parent",
  edgeKind: "root",
  title: "Main Coding Task",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "idle",
  turnCount: 3,
  totalInputTokens: 1200,
  totalCachedTokens: 200,
  totalOutputTokens: 400,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
};

describe("Web UI Side Chat (helpers, shortcuts, SSR contract & L0 ceiling)", () => {
  it("parses /side and /btw slash commands cleanly", () => {
    expect(parseSidechatSlashCommand("/side Why did tests fail?")).toEqual({
      matched: true,
      command: "/side",
      question: "Why did tests fail?",
    });
    expect(parseSidechatSlashCommand("  /BTW   check migration v29\nline 2 ")).toEqual({
      matched: true,
      command: "/btw",
      question: "check migration v29\nline 2",
    });
    expect(parseSidechatSlashCommand("/side")).toEqual({
      matched: true,
      command: "/side",
      question: "",
    });
    expect(parseSidechatSlashCommand("/diff")).toBeNull();
    expect(parseSidechatSlashCommand("hello /side world")).toBeNull();
  });

  it("formats stackable citations at send time and splits them cleanly for display", () => {
    const prompt = formatCitationsForPrompt(
      [
        { id: "c1", text: "First selected passage" },
        { id: "c2", text: "Second selected passage" },
      ],
      "What is the difference between these two?",
    );
    expect(prompt).toContain("<quoted_context>");
    expect(prompt).toContain("First selected passage");
    expect(prompt).toContain("Second selected passage");
    expect(prompt).not.toContain("> First selected passage");

    const parsed = splitStoredUserCitations(prompt);
    expect(parsed.citations).toEqual(["First selected passage", "Second selected passage"]);
    expect(parsed.question).toBe("What is the difference between these two?");
  });

  it("formats clean Bring Back Q&A transcript skipping empty/failed turns and supports single-reply Bring Back capped at 20,000 chars", () => {
    const turns: ConversationTurn[] = [
      // Failed / empty policy-rejected turn (must be filtered out!)
      {
        turnIndex: 1,
        userEvent: { text: "审查当前改动风险", seq: 1, eventId: "e0", createdAt: 1 },
        assistantFinal: {
          finalText: "",
          policyRejections: [
            { reason: "l0_write_or_exec_denied", toolName: "execute", summary: "ls -la" },
          ],
          seq: 2,
          eventId: "e0b",
          createdAt: 2,
        },
        tools: [],
        steers: [],
        childReports: [],
        approvals: [],
        decisions: [],
        takeovers: [],
        failovers: [],
        acpExtensions: [],
        delegations: [],
      } as unknown as ConversationTurn,
      // Valid turn
      {
        turnIndex: 2,
        userEvent: { text: "Check safety", seq: 3, eventId: "e1", createdAt: 3 },
        assistantFinal: { finalText: "Migration is transactional.", seq: 4, eventId: "e2", createdAt: 4 },
        tools: [],
        steers: [],
        childReports: [],
        approvals: [],
        decisions: [],
        takeovers: [],
        failovers: [],
        acpExtensions: [],
        delegations: [],
      } as unknown as ConversationTurn,
      // Error-only turn (must be filtered out!)
      {
        turnIndex: 3,
        userEvent: { text: "没有返回了吗", seq: 5, eventId: "e3", createdAt: 5 },
        error: { eventId: "e4", code: "ERR", message: "aborted" },
        tools: [],
        steers: [],
        childReports: [],
        approvals: [],
        decisions: [],
        takeovers: [],
        failovers: [],
        acpExtensions: [],
        delegations: [],
      } as unknown as ConversationTurn,
    ];

    expect(getValidSidechatTurns(turns)).toHaveLength(1);
    const out = formatSidechatBringBackText(turns, "Migration Audit");
    expect(out).toContain("[旁聊带回 · Migration Audit]");
    expect(out).toContain("User: Check safety");
    expect(out).toContain("Assistant: Migration is transactional.");
    expect(out).not.toContain("审查当前改动风险");
    expect(out).not.toContain("没有返回了吗");

    const single = formatSidechatSingleReplyBringBackText(
      "Migration is transactional.",
      "Migration Audit",
    );
    expect(single).toBe("[旁聊结论 · Migration Audit]\nMigration is transactional.");
    expect(formatSidechatSingleReplyBringBackText("   ", "Migration Audit")).toBe("");

    const cappedSingle = formatSidechatSingleReplyBringBackText("B".repeat(25_000), "Huge");
    expect(cappedSingle.length).toBeLessThanOrEqual(20_000);
    expect(cappedSingle).toContain("已截断");

    const hugeTurns: ConversationTurn[] = [
      {
        turnIndex: 1,
        userEvent: { text: "Q", seq: 1, eventId: "e1", createdAt: 1 },
        assistantFinal: { finalText: "A".repeat(25_000), seq: 2, eventId: "e2", createdAt: 2 },
        tools: [],
        steers: [],
        childReports: [],
        approvals: [],
        decisions: [],
        takeovers: [],
        failovers: [],
        acpExtensions: [],
        delegations: [],
      } as unknown as ConversationTurn,
    ];
    const capped = formatSidechatBringBackText(hugeTurns, "Huge");
    expect(capped.length).toBeLessThanOrEqual(20_000);
    expect(capped).toContain("已截断");
  });

  it("classifies tool pills accurately and renders Wave 3.8 policy-rejection & empty-turn diagnostic cards in SidechatTurnItem", () => {
    const blockedShellTool: ToolExecutionStep = {
      id: "t1",
      callId: "call_ls",
      name: "execute",
      label: "execute",
      detail: "ls -la",
      category: "exec",
      input: { command: "ls -la" },
      output: "Denied by L0 policy: l0_write_or_exec_denied",
      isError: true,
      status: "error",
    };
    const readTool: ToolExecutionStep = {
      id: "t2",
      callId: "call_read",
      name: "read_file",
      label: "read_file",
      detail: "src/index.ts",
      category: "read",
      input: { path: "src/index.ts" },
      status: "done",
    };

    expect(
      classifySidechatTools([blockedShellTool], { canRun: false, policyRejectionCount: 1 }),
    ).toMatchObject({
      label: "1 次调用被拦截",
      tone: "warn",
      errorCount: 1,
    });
    expect(
      classifySidechatTools([readTool, blockedShellTool], { canRun: false, policyRejectionCount: 1 }),
    ).toMatchObject({
      label: "2 次工具调用（1 次被拦截/失败）",
      tone: "warn",
      errorCount: 1,
    });
    expect(
      classifySidechatTools([readTool], { canRun: false, policyRejectionCount: 0 }),
    ).toMatchObject({
      label: "1 次只读检查",
      tone: "neutral",
      errorCount: 0,
    });
    expect(
      classifySidechatTools([readTool], { canRun: true, policyRejectionCount: 0 }),
    ).toMatchObject({
      label: "1 次工具调用",
      tone: "neutral",
    });

    // 1. L0 policy-rejected empty turn on non-L0 parent -> diagnostic card + warn tool pill + quick enable/retry buttons
    const rejectedTurn = {
      turnIndex: 1,
      userEvent: { eventId: "u1", text: "审查当前改动风险", permissionLevel: "L0", artifacts: [], createdAt: 1 },
      tools: [blockedShellTool],
      assistantFinal: {
        eventId: "a1",
        seq: 2,
        finalText: "",
        policyRejections: [
          { reason: "l0_write_or_exec_denied", toolName: "execute", summary: "ls -la" },
        ],
        createdAt: 2,
      },
      childReports: [],
      steers: [],
      failovers: [],
      acpExtensions: [],
      approvals: [],
      takeovers: [],
      decisions: [],
      delegations: [],
    } as unknown as ConversationTurn;

    const rejectedHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn: rejectedTurn,
        theme: "dark",
        canRun: false,
        parentIsReadOnly: false,
        onEnableCanRun: () => undefined,
        onEnableCanRunAndRetry: () => undefined,
      }),
    );
    expect(rejectedHtml).toContain('data-testid="sidechat-empty-diagnostic-card"');
    expect(rejectedHtml).toContain('data-diagnostic-kind="policy_rejection"');
    expect(rejectedHtml).toContain("触发安全策略拦截，本轮提前结束且未返回正文回复");
    expect(rejectedHtml).toContain("L0 只读模式写入拦截");
    expect(rejectedHtml).toContain("l0_write_or_exec_denied");
    expect(rejectedHtml).toContain("ls -la");
    // Renders shared main-stage ToolTimelineGroup (NOT legacy TurnCompactToolList)
    expect(rejectedHtml).toContain('data-testid="tool-timeline-group"');
    expect(rejectedHtml).toContain('data-error-severity="fatal"');
    expect(rejectedHtml).toContain('data-testid="sidechat-tool-pill-1"');
    expect(rejectedHtml).toContain('data-testid="tool-fatal-badge"');
    expect(rejectedHtml).toContain("1 次失败");
    expect(rejectedHtml).not.toContain("次只读检查");
    expect(rejectedHtml).not.toContain("sidechat-tool-pill--warn");
    expect(rejectedHtml).toContain('data-testid="sidechat-enable-can-run-retry-btn"');
    expect(rejectedHtml).toContain("开启「L1 自动」并重试");
    expect(rejectedHtml).toContain('data-testid="sidechat-enable-can-run-btn"');
    expect(rejectedHtml).toContain("开启「L1 自动」");
    // Unified user bubble & assistant shell classes
    expect(rejectedHtml).toContain('class="nous-user-message-bubble"');
    expect(rejectedHtml).toContain('data-testid="user-message-bubble"');
    expect(rejectedHtml).toContain('class="nous-assistant-turn-shell"');
    expect(rejectedHtml).toContain('class="nous-turn-diagnostic-card nous-turn-diagnostic-card--warn"');

    // Same rejected turn on L0 read-only parent must NOT offer enable button
    const l0ParentRejectedHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn: rejectedTurn,
        theme: "light",
        canRun: false,
        parentIsReadOnly: true,
        onEnableCanRun: () => undefined,
        onEnableCanRunAndRetry: () => undefined,
      }),
    );
    expect(l0ParentRejectedHtml).not.toContain('data-testid="sidechat-enable-can-run-retry-btn"');
    expect(l0ParentRejectedHtml).toContain("主会话为只读权限（L0），旁聊不可开启命令执行");

    // 2. Non-empty reply with policy rejections -> inline notice + per-message `带回此条` button
    const partialTurn = {
      ...rejectedTurn,
      turnIndex: 2,
      assistantFinal: {
        ...rejectedTurn.assistantFinal!,
        finalText: "结合主会话记录，主要回归风险在并发幂等校验。",
      },
    } as unknown as ConversationTurn;
    const partialHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn: partialTurn,
        theme: "light",
        canRun: false,
        parentIsReadOnly: false,
        onBringBackSingle: () => undefined,
      }),
    );
    expect(partialHtml).toContain('data-testid="sidechat-policy-inline-notice"');
    expect(partialHtml).toContain("结合主会话记录，主要回归风险在并发幂等校验。");
    expect(partialHtml).toContain('data-testid="sidechat-bring-back-turn-2"');
    expect(partialHtml).toContain("带回此条");

    // 3. Tool-error empty turn (without policyRejections)
    const toolErrTurn = {
      ...rejectedTurn,
      turnIndex: 3,
      assistantFinal: { eventId: "a3", seq: 6, finalText: "", createdAt: 6 },
    } as unknown as ConversationTurn;
    const toolErrHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, { turn: toolErrTurn, theme: "light" }),
    );
    expect(toolErrHtml).toContain('data-diagnostic-kind="tool_error"');
    expect(toolErrHtml).toContain("本轮因工具执行报错提前结束，未返回正文回复");

    // 4. Plain empty turn
    const plainEmptyTurn = {
      ...rejectedTurn,
      turnIndex: 4,
      tools: [],
      assistantFinal: { eventId: "a4", seq: 8, finalText: "", stopReason: "end_turn", createdAt: 8 },
    } as unknown as ConversationTurn;
    const plainEmptyHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, { turn: plainEmptyTurn, theme: "light" }),
    );
    expect(plainEmptyHtml).toContain('data-diagnostic-kind="empty"');
    expect(plainEmptyHtml).toContain("本轮执行已结束，未返回正文内容");
    expect(plainEmptyHtml).toContain("end_turn");

    // 5. Synthetic system turns MUST render SystemEventCard, NEVER a right-aligned user bubble
    const lifecycleTurn = {
      ...plainEmptyTurn,
      turnIndex: 5,
      userEvent: {
        eventId: "u_sys_lc",
        text: [
          '[LIFECYCLE_REPORT action="upgrade" status="succeeded" profile="work" fromVersion="0.8.0" toVersion="0.9.0" rollback="none"]',
          "All nodes are healthy.",
          "[/LIFECYCLE_REPORT]",
        ].join("\n"),
        permissionLevel: "L0",
        artifacts: [],
        createdAt: 1_710_000_000_000,
      },
      assistantFinal: { eventId: "a_sys_lc", seq: 10, finalText: "升级已确认。", createdAt: 1_710_000_001_000 },
    } as unknown as ConversationTurn;
    const lifecycleHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, { turn: lifecycleTurn, theme: "dark" }),
    );
    expect(lifecycleHtml).toContain('data-testid="system-event-card"');
    expect(lifecycleHtml).toContain('data-system-kind="lifecycle_report"');
    expect(lifecycleHtml).not.toContain('data-testid="user-message-bubble"');
    expect(lifecycleHtml).toContain("系统自升级完成");

    const wakeupTurn = {
      ...plainEmptyTurn,
      turnIndex: 6,
      userEvent: {
        eventId: "u_sys_wk",
        text: '[SCHEDULED_WAKEUP id="wk_42" title="Check CI Status" scheduledAt="2026-12-30T08:00:00Z"]\nPlease inspect PR checks.\n[/SCHEDULED_WAKEUP]',
        permissionLevel: "L0",
        artifacts: [],
        createdAt: 1_710_000_002_000,
      },
      assistantFinal: { eventId: "a_sys_wk", seq: 12, finalText: "CI 全部通过。", createdAt: 1_710_000_003_000 },
    } as unknown as ConversationTurn;
    const wakeupHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, { turn: wakeupTurn, theme: "light" }),
    );
    expect(wakeupHtml).toContain('data-testid="system-event-card"');
    expect(wakeupHtml).toContain('data-system-kind="scheduled_wakeup"');
    expect(wakeupHtml).not.toContain('data-testid="user-message-bubble"');
    expect(wakeupHtml).toContain("Check CI Status");

    // 6. Quoted citations render cleanly above the unified user bubble
    const citedTurn = {
      ...plainEmptyTurn,
      turnIndex: 7,
      userEvent: {
        eventId: "u_cite",
        text: formatCitationsForPrompt([{ id: "c1", text: "Highlighted main passage" }], "Explain this"),
        permissionLevel: "L0",
        artifacts: [],
        createdAt: 1_710_000_004_000,
      },
      assistantFinal: { eventId: "a_cite", seq: 14, finalText: "Here is the explanation.", createdAt: 1_710_000_005_000 },
    } as unknown as ConversationTurn;
    const citedHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, { turn: citedTurn, theme: "light" }),
    );
    expect(citedHtml).toContain('data-testid="user-message-citations"');
    expect(citedHtml).toContain("Highlighted main passage");
    expect(citedHtml).toContain('data-testid="user-message-bubble"');
    expect(citedHtml).toContain("Explain this");
  });

  it("matches Cmd+Opt+S (including macOS Option+S 'ß') and Ctrl+Alt+S with IME protection", () => {
    expect(sidechatShortcutLabel(true)).toBe("⌘⌥S");
    expect(sidechatShortcutLabel(false)).toBe("Ctrl+Alt+S");

    expect(
      isSidechatShortcutEvent(
        { metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, key: "ß", code: "KeyS" },
        true,
      ),
    ).toBe(true);
    expect(
      isSidechatShortcutEvent(
        { metaKey: false, ctrlKey: true, altKey: true, shiftKey: false, key: "s", code: "KeyS" },
        false,
      ),
    ).toBe(true);

    expect(
      classifyCockpitShortcut(
        { key: "ß", code: "KeyS", metaKey: true, altKey: true },
        { inspectorOpen: false, hasModalOpen: false, isEditable: true, isTauri: false, isMac: true },
      ),
    ).toBe("toggle_sidechat");

    // IME composition must never trigger shortcut
    expect(
      classifyCockpitShortcut(
        { key: "s", code: "KeyS", ctrlKey: true, altKey: true, isComposing: true },
        { inspectorOpen: false, hasModalOpen: false, isEditable: true, isTauri: false, isMac: false },
      ),
    ).toBeNull();

    expect(parseOpenInspectorTabDetail({ tab: "sidechat", toggle: true })).toEqual({
      tab: "sidechat",
      toggle: true,
    });
  });

  it("renders RightInspector with inspector-tab-sidechat and InspectorSidechatPane with all required data-testids", () => {
    const inspectorHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "sidechat",
        onChangeTab: () => undefined,
        maximized: false,
        onToggleMaximize: () => undefined,
        onClose: () => undefined,
        session: mockSession,
        bot: mockBotL1,
        node: mockNode,
        nodes: [mockNode],
        bots: [mockBotL1],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => undefined,
        onPromoteChildToMain: () => undefined,
        onEditBotKnowledge: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(inspectorHtml).toContain('data-testid="inspector-tab-sidechat"');
    expect(inspectorHtml).toContain("旁聊");

    const paneHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "dark",
        session: mockSession,
        bot: mockBotL1,
        node: mockNode,
        bots: [mockBotL1],
      }),
    );
    expect(paneHtml).toContain('data-testid="sidechat-pane"');
    expect(paneHtml).toContain('data-testid="sidechat-empty-state"');
    expect(paneHtml).toContain('data-testid="sidechat-starter-chip"');
    expect(paneHtml).toContain('data-testid="sidechat-context-badge"');
    // Empty SideChat hides .sidechat-action-bar completely (0px height) and moves L0/L1 shield pill into bottom toolbar
    expect(paneHtml).not.toContain('data-testid="sidechat-action-bar"');
    expect(paneHtml).not.toContain('data-testid="sidechat-can-run-switch"');
    expect(paneHtml).not.toContain("允许执行");
    expect(paneHtml).toContain('data-testid="sidechat-model-picker"');
    expect(paneHtml).toContain('data-testid="sidechat-permission-trigger"');
    expect(paneHtml).toContain('data-permission-level="L0"');
    expect(paneHtml).toContain('data-testid="sidechat-composer-input"');
    expect(paneHtml).toContain('data-testid="sidechat-send-btn"');
    expect(paneHtml.indexOf('data-testid="sidechat-model-picker"')).toBeLessThan(
      paneHtml.indexOf('data-testid="sidechat-permission-trigger"'),
    );
    const permTriggerMatch =
      /<button[^>]*data-testid="sidechat-permission-trigger"[^>]*>[\s\S]*?<\/button>/.exec(
        paneHtml,
      )?.[0] ?? "";
    expect(permTriggerMatch).toContain("L0");
    expect(permTriggerMatch).toContain("只读");
    expect(permTriggerMatch).toContain("nous-composer-pill");

    // L0 parent marks sidechat-permission-trigger as parent-readonly (L1 option disabled in dropdown)
    const l0PaneHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: { ...mockSession, botId: mockBotL0.id },
        bot: mockBotL0,
        node: mockNode,
        bots: [mockBotL0],
      }),
    );
    expect(l0PaneHtml).toContain('data-parent-readonly="true"');
    expect(l0PaneHtml).toContain("主会话为 L0 只读，不可提权");

    const starterChips = buildSidechatStarterChips(mockSession);
    expect(starterChips).toHaveLength(3);
    const riskChip = starterChips.find((c) => c.id === "risk");
    expect(riskChip?.prompt).toContain("请结合主会话记录");
    expect(buildSidechatStarterChips({ ...mockSession, turnCount: 0 })).toHaveLength(0);
    expect(deriveSidechatDisplayTitle({ title: null, firstUserPreview: "Check diff" })).toBe("Check diff");
  });

  it("renders SidechatTurnItem preserved partialText above sidechat-error-box and omits it when absent", () => {
    const partialHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        theme: "light",
        turn: {
          turnIndex: 1,
          userEvent: {
            eventId: "u_sc_1",
            text: "帮我查一下异常",
            permissionLevel: "L0",
            artifacts: [],
            createdAt: 1_700_000_000_000,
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
          error: {
            eventId: "e_sc_1",
            code: "ACP_TURN_FAILED",
            message: "ACP turn inactivity timeout (300000ms)",
            partialText: "已定位到根因位于 `acp-adapter.ts`。",
          },
        },
      }),
    );
    const partialPos = partialHtml.indexOf('data-testid="sidechat-error-partial-text"');
    const errPos = partialHtml.indexOf('data-testid="sidechat-error-box"');
    expect(partialPos).toBeGreaterThan(-1);
    expect(errPos).toBeGreaterThan(partialPos);
    expect(partialHtml).toContain('data-testid="sidechat-copy-partial-text-btn"');
    expect(partialHtml).toContain("已定位到根因位于");

    const plainErrHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        theme: "light",
        turn: {
          turnIndex: 1,
          childReports: [],
          steers: [],
          tools: [],
          failovers: [],
          acpExtensions: [],
          approvals: [],
          takeovers: [],
          decisions: [],
          delegations: [],
          error: {
            eventId: "e_sc_2",
            code: "ACP_TURN_FAILED",
            message: "Network dropped",
          },
        },
      }),
    );
    expect(plainErrHtml).not.toContain('data-testid="sidechat-error-partial-text"');
    expect(plainErrHtml).toContain('data-testid="sidechat-error-box"');
    expect(plainErrHtml).toContain("Network dropped");

    // End-to-end timeline build -> SidechatTurnItem for job_state(interrupted_unknown) WITH & WITHOUT partialText
    const t0 = 1_700_000_050_000;
    const interruptedEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "u_sc_int_1",
        sessionId: "side_int_1",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "解释这段代码" },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "tc_sc_int_1",
        sessionId: "side_int_1",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "sc_call_1", name: "read_file", input: { path: "nodes.ts" } },
        createdAt: t0 + 500,
      },
      {
        seq: 3,
        eventId: "js_sc_int_1",
        sessionId: "side_int_1",
        turnIndex: 1,
        generation: 2,
        kind: "job_state",
        payload: {
          runId: "run_sc_int_1",
          state: "interrupted_unknown",
          reason: "node_reconcile_missing",
          message: "Node reconnected without active run; retired without blind replay",
          partialText: "已读取 `nodes.ts`，正在总结对账流程。",
        },
        createdAt: t0 + 1_500,
      },
    ];
    const interruptedTurns = buildConversationTimeline(interruptedEvents, []);
    expect(interruptedTurns).toHaveLength(1);
    expect(interruptedTurns[0]!.tools[0]?.status).toBe("error");
    const scIntHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        theme: "light",
        turn: interruptedTurns[0]!,
      }),
    );
    const scIntPartialPos = scIntHtml.indexOf('data-testid="sidechat-error-partial-text"');
    const scIntErrPos = scIntHtml.indexOf('data-testid="sidechat-error-box"');
    expect(scIntPartialPos).toBeGreaterThan(-1);
    expect(scIntErrPos).toBeGreaterThan(scIntPartialPos);
    expect(scIntHtml).toContain("正在总结对账流程");
    expect(scIntHtml).toContain("Node reconnected without active run; retired without blind replay");

    const legacyInterruptedEvents: DurableEventRecord[] = [
      interruptedEvents[0]!,
      {
        seq: 2,
        eventId: "js_sc_legacy_1",
        sessionId: "side_int_1",
        turnIndex: 1,
        generation: 2,
        kind: "job_state",
        payload: {
          runId: "run_sc_legacy_1",
          state: "interrupted_unknown",
          reason: "node_reconcile_missing",
        },
        createdAt: t0 + 1_500,
      },
    ];
    const legacyScTurn = buildConversationTimeline(legacyInterruptedEvents, [])[0]!;
    const legacyScHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        theme: "light",
        turn: legacyScTurn,
      }),
    );
    expect(legacyScHtml).not.toContain('data-testid="sidechat-error-partial-text"');
    expect(legacyScHtml).toContain('data-testid="sidechat-error-box"');
    expect(legacyScHtml).toContain(
      "Node reconnected without active run; retired without blind replay",
    );
  });
});
