import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import { getTerminalStateBadgeMeta } from "./components/inspector/helpers.js";
import { getTerminalAttentionStateMeta, NeedsYouView } from "./views/NeedsYouView.js";

describe("@nous/web Wave 3A: Terminal Attention Needs You UI & Inspector Terminal Badges", () => {
  it("renders Terminal Attention cards in NeedsYouView with agent, state, turn, snippet, inline quick-reply, jump-to-terminal, and dismiss controls", () => {
    const now = Date.now();
    const html = renderToStaticMarkup(
      createElement(NeedsYouView, {
        hubUrl: "http://127.0.0.1:8787",
        bots: [
          {
            id: "bot_1",
            name: "Dev Bot",
            slug: "dev-bot",
            defaultNodeId: "node_1",
            defaultProvider: "codex-acp",
            defaultModel: "gpt-5-codex",
            defaultEffort: "medium",
            permissionPolicy: "L1",
            homeDir: "/workspace",
          },
        ],
        nodes: [
          {
            id: "node_1",
            name: "Build Box",
            platform: "linux",
            arch: "x64",
            status: "online",
            lastHeartbeat: now,
            capabilities: {
              acpProviders: ["codex-acp"],
              herdrCore: true,
              agentBrowser: false,
              osSandbox: "none",
              cow: "none",
            },
          },
        ],
        inbox: {
          generatedAt: now,
          pendingApprovals: [],
          pendingDecisions: [],
          pendingTakeovers: [],
          pendingDrafts: [],
          offlineNodes: [],
          failedJobs: [],
          pendingTerminalAttention: [
            {
              id: "ta_1",
              nodeId: "node_1",
              nodeName: "Build Box",
              terminalAddress: "main/0",
              terminalName: "claude-refactor",
              agentKind: "claude",
              state: "waiting_input",
              turn: 3,
              cwd: "/workspace/repo",
              snippet: "Apply migration v17? [y/N]",
              fingerprint: "fp_1",
              status: "open",
              firstSeenAt: now - 30_000,
              lastSeenAt: now - 5_000,
              resolvedAt: null,
            },
            {
              id: "ta_2",
              nodeId: "node_1",
              nodeName: "Build Box",
              terminalAddress: "main/1",
              terminalName: "codex-build",
              agentKind: "codex",
              state: "needs_approval",
              turn: 5,
              cwd: "/workspace/repo",
              snippet: "Allow running pnpm test? [y/N]",
              fingerprint: "fp_2",
              status: "open",
              firstSeenAt: now - 20_000,
              lastSeenAt: now - 2_000,
              resolvedAt: null,
            },
          ],
          totalCount: 2,
        },
        onOpenSession: () => {},
        onOpenTerminal: () => {},
        onOpenNodes: () => {},
        onRefresh: () => {},
      }),
    );

    expect(html).toContain("needs-you-terminal-attention-section");
    expect(html).toContain("终端 Agent 待回复 (Terminal Attention");
    expect(html).toContain("终端待回复 (2)");
    expect(html).toContain("claude-refactor");
    expect(html).toContain("claude");
    expect(html).toContain("等待输入");
    expect(html).toContain("Turn #3");
    expect(html).toContain("Apply migration v17? [y/N]");
    expect(html).toContain("codex-build");
    expect(html).toContain("待审批");
    expect(html).toContain("Turn #5");
    expect(html).toContain("terminal-attention-reply-input");
    expect(html).toContain("发送回复");
    expect(html).toContain("跳入终端");
    expect(html).toContain("忽略");
  });

  it("maps terminal states to localized badges, routes terminal_attention_updated WS frames to inbox only, and counts pendingTerminalAttention in useCockpitSessions", () => {
    expect(getTerminalAttentionStateMeta("waiting_input").label).toBe("等待输入");
    expect(getTerminalAttentionStateMeta("needs_approval").label).toBe("待审批");
    expect(getTerminalAttentionStateMeta("errored").label).toBe("异常");

    expect(getTerminalStateBadgeMeta("waiting_input")).toMatchObject({
      label: "等待输入",
      badgeClass: "ui-badge-warn",
    });
    expect(getTerminalStateBadgeMeta("needs_approval")).toMatchObject({
      label: "待审批",
      badgeClass: "ui-badge-danger",
    });
    expect(getTerminalStateBadgeMeta("running")).toMatchObject({
      label: "运行中",
      badgeClass: "ui-badge-ok",
    });

    const wsCls = classifyDurableWsEvent({ kind: "terminal_attention_updated" });
    expect(wsCls).toEqual({
      scopes: ["inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });

    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const sessionsHookSrc = readFileSync(join(srcRoot, "hooks", "useCockpitSessions.ts"), "utf8");
    expect(sessionsHookSrc).toContain("pendingTerminalAttention");

    const inspectorPaneSrc = readFileSync(
      join(srcRoot, "components", "inspector", "InspectorTerminalPane.tsx"),
      "utf8",
    );
    expect(inspectorPaneSrc).toContain("inspector-terminal-agent-badge");
    expect(inspectorPaneSrc).toContain("inspector-terminal-state-badge");
    expect(inspectorPaneSrc).toContain("inspector-terminal-turn-badge");
  });
});
