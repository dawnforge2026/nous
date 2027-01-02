import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  InspectorSidechatPane,
  SidechatTurnItem,
} from "./components/inspector/InspectorSidechatPane.js";
import { NeedsYouTriageEngine } from "./components/needs-you/NeedsYouTriageEngine.js";
import type {
  BotSummary,
  InboxPayload,
  NodeSummary,
  SessionSummary,
} from "./lib/api.js";
import type { ConversationTurn } from "./lib/chat-stream.js";

const mockBot: BotSummary = {
  id: "bot_1",
  slug: "dev",
  name: "DevBot",
  defaultNodeId: "node_1",
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5.4",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  permissionMode: "full_access",
  homeDir: "/workspace",
};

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

const mockParentSession: SessionSummary = {
  id: "sess_parent_1",
  botId: mockBot.id,
  nodeId: mockNode.id,
  rootSessionId: "sess_parent_1",
  title: "Implement Feature X",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "running",
  permissionMode: "full_access",
  turnCount: 3,
  stepCount: 5,
  totalInputTokens: 1000,
  totalCachedTokens: 0,
  totalOutputTokens: 200,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
};

describe("PR 2 Web SideChat Permission Inheritance, Inline Cards, Concurrency Banner & NeedsYou Routing", () => {
  it("renders inline StructuredApprovalCard and DecisionCard inside SidechatTurnItem", () => {
    const turn: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "ev_1",
        text: "Please check migrations and ask me which path to take",
        permissionLevel: "L1",
        artifacts: [],
        createdAt: Date.now() - 5_000,
      },
      tools: [],
      subagents: [],
      approvals: [
        {
          approvalId: "appr_side_99",
          toolName: "Bash",
          summary: "Run schema verification script",
          commandPreview: "pnpm --filter @nous/core-engine test",
          level: "L2",
          createdAt: Date.now() - 2_000,
        },
      ],
      decisions: [
        {
          decisionId: "dec_side_99",
          title: "Choose migration strategy",
          question: "Apply additive column or rebuild table?",
          options: [
            { id: "opt_a", label: "Additive column", recommended: true },
            { id: "opt_b", label: "Rebuild table" },
          ],
          multiSelect: false,
          allowCustomText: true,
          status: "pending",
          createdAt: Date.now() - 1_500,
        },
      ],
      takeovers: [],
      failovers: [],
      acpExtensions: [],
      childReports: [],
      steers: [],
      delegations: [],
    };

    const html = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn,
        hubUrl: "http://127.0.0.1:8787",
        sessionId: "side_99",
        theme: "dark",
        canRun: true,
        parentIsReadOnly: false,
      }),
    );

    expect(html).toContain('data-testid="sidechat-turn-approvals-1"');
    expect(html).toContain("Run schema verification script");
    expect(html).toContain('data-testid="sidechat-turn-decisions-1"');
    expect(html).toContain("Choose migration strategy");
    expect(html).toContain("Additive column");
  });

  it("renders concrete effective permission trigger (without redundant inherit/跟随 label) and shared-workspace concurrency banner when parent is active", () => {
    const html = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "dark",
        session: mockParentSession,
        bot: mockBot,
        node: mockNode,
        bots: [mockBot],
      }),
    );

    expect(html).toContain('data-permission-mode="full_access"');
    expect(html).toContain('data-effective-permission-mode="full_access"');
    expect(html).not.toContain('data-permission-mode="inherit"');
    expect(html).not.toContain("跟随主会话");
    expect(html).toContain('data-testid="sidechat-shared-workspace-badge"');
    expect(html).toContain('data-testid="sidechat-shared-ws-readonly-btn"');
    expect(html).toContain('data-testid="sidechat-shared-ws-fork-btn"');
  });

  it("renders SideChat badge and Open SideChat CTA in NeedsYouTriageEngine for SideChat approvals and decisions", () => {
    const inbox: InboxPayload = {
      pendingApprovals: [
        {
          approvalId: "appr_side_1",
          sessionId: "side_abc",
          botId: mockBot.id,
          nodeId: mockNode.id,
          sessionTitle: "SideChat audit",
          edgeKind: "sidechat",
          parentSessionId: mockParentSession.id,
          toolName: "Bash",
          summary: "Execute test runner in sidechat",
          level: "L2",
          createdAt: Date.now() - 1_000,
        },
      ],
      pendingDecisions: [
        {
          id: "dec_side_1",
          sessionId: "side_abc",
          botId: mockBot.id,
          botName: mockBot.name,
          sessionTitle: "SideChat audit",
          edgeKind: "sidechat",
          parentSessionId: mockParentSession.id,
          title: "Pick output format",
          question: "JSON or Markdown?",
          options: [
            { id: "json", label: "JSON" },
            { id: "md", label: "Markdown" },
          ],
          multiSelect: false,
          allowCustomText: true,
          status: "pending",
          requestedGeneration: 1,
          createdAt: Date.now() - 1_000,
        },
      ],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      failedJobs: [],
      offlineNodes: [],
      generatedAt: Date.now(),
      totalCount: 2,
    };

    const html = renderToStaticMarkup(
      createElement(NeedsYouTriageEngine, {
        mode: "full",
        hubUrl: "http://127.0.0.1:8787",
        inbox,
        bots: [mockBot],
        nodes: [mockNode],
        theme: "dark",
        onOpenSession: () => {},
      }),
    );

    expect(html).toContain('data-testid="needs-you-sidechat-badge"');
    expect(html).toContain("旁聊");
    expect(html).toContain("打开旁聊");
  });
});
