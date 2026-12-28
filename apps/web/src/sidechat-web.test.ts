import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RightInspector } from "./components/RightInspector.js";
import { InspectorSidechatPane } from "./components/inspector/InspectorSidechatPane.js";
import {
  buildSidechatStarterChips,
  deriveSidechatDisplayTitle,
  formatCitationsForPrompt,
  formatSidechatBringBackText,
  parseSidechatSlashCommand,
  splitStoredUserCitations,
} from "./components/inspector/sidechat-helpers.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import { parseOpenInspectorTabDetail } from "./hooks/useAppShellEvents.js";
import { isSidechatShortcutEvent, sidechatShortcutLabel } from "./lib/platform.js";
import type { BotSummary, NodeSummary, SessionSummary } from "./lib/api.js";
import type { ConversationTurn } from "./lib/chat-stream.js";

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

  it("formats clean Bring Back Q&A transcript capped at 20,000 chars", () => {
    const turns: ConversationTurn[] = [
      {
        turnIndex: 1,
        userEvent: { text: "Check safety", seq: 1, eventId: "e1", createdAt: 1 },
        assistantFinal: { finalText: "Migration is transactional.", seq: 2, eventId: "e2", createdAt: 2 },
        tools: [],
        steers: [],
        childReports: [],
        approvals: [],
        decisions: [],
        browserTakeovers: [],
      } as unknown as ConversationTurn,
    ];
    const out = formatSidechatBringBackText(turns, "Migration Audit");
    expect(out).toContain("[旁聊带回 · Migration Audit]");
    expect(out).toContain("User: Check safety");
    expect(out).toContain("Assistant: Migration is transactional.");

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
        browserTakeovers: [],
      } as unknown as ConversationTurn,
    ];
    const capped = formatSidechatBringBackText(hugeTurns, "Huge");
    expect(capped.length).toBeLessThanOrEqual(20_000);
    expect(capped).toContain("已截断");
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
    expect(paneHtml).toContain('data-testid="sidechat-can-run-switch"');
    expect(paneHtml).toContain('data-testid="sidechat-model-picker"');
    expect(paneHtml).toContain('data-testid="sidechat-composer-input"');
    expect(paneHtml).toContain('data-testid="sidechat-send-btn"');
    expect(paneHtml).toContain("只读 L0");

    // L0 parent disables sidechat-can-run-switch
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
    expect(l0PaneHtml).toContain("disabled");
    expect(l0PaneHtml).toContain("主会话为只读权限，旁聊不可提权");

    expect(buildSidechatStarterChips(mockSession)).toHaveLength(3);
    expect(buildSidechatStarterChips({ ...mockSession, turnCount: 0 })).toHaveLength(0);
    expect(deriveSidechatDisplayTitle({ title: null, firstUserPreview: "Check diff" })).toBe("Check diff");
  });
});
