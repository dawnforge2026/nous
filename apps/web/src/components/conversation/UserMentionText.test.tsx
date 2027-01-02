// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotSummary, NodeSummary, SessionSummary } from "../../lib/api.js";
import type { ConversationTurn } from "../../lib/chat-stream.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { SidechatTurnItem } from "../inspector/InspectorSidechatPane.js";
import { ConversationTurnBlock, TurnUserMessageBlock } from "./TurnBlock.js";
import {
  buildBotMentionTitle,
  parseUserMessageMentions,
  UserMentionText,
} from "./UserMentionText.js";

afterEach(() => {
  cleanup();
});

function makeNode(overrides: Partial<NodeSummary> & { id: string; name: string }): NodeSummary {
  return {
    platform: "darwin",
    arch: "arm64",
    status: "online",
    lastHeartbeat: Date.now(),
    capabilities: {
      acpProviders: ["codex"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> & { id: string; name: string }): BotSummary {
  return {
    defaultNodeId: "node_mac",
    defaultProvider: "codex",
    defaultModel: "gpt-5",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/tmp/bot-home",
    ...overrides,
  };
}

const NODE_ONLINE = makeNode({ id: "node_mac", name: "Mac Studio", status: "online" });
const NODE_OFFLINE = makeNode({ id: "node_linux", name: "Linux Box", status: "offline", platform: "linux", arch: "x64" });

const BOT_CODER = makeBot({
  id: "bot_coder",
  name: "研发助手",
  slug: "coder",
  defaultNodeId: "node_mac",
});

const BOT_CODER_PRO = makeBot({
  id: "bot_coder_pro",
  name: "架构专家",
  slug: "coder-pro",
  defaultNodeId: "node_linux",
});

const BOT_NO_SLUG = makeBot({
  id: "bot_qa",
  name: "AlphaBot",
  defaultNodeId: "node_mac",
});

const SAMPLE_BOTS: BotSummary[] = [BOT_CODER, BOT_CODER_PRO, BOT_NO_SLUG];
const SAMPLE_NODE_BY_ID = new Map<string, NodeSummary>([
  [NODE_ONLINE.id, NODE_ONLINE],
  [NODE_OFFLINE.id, NODE_OFFLINE],
]);

describe("parseUserMessageMentions", () => {
  it("matches @bot case-insensitively by slug and name with longest match first", () => {
    const segs = parseUserMessageMentions(
      "请 @CODER-PRO 和 @coder 联调，顺便通知 @alphabot 与 @研发助手",
      { bots: SAMPLE_BOTS },
    );

    const botSegs = segs.filter((s) => s.kind === "bot");
    expect(botSegs).toHaveLength(4);
    expect(botSegs[0]).toMatchObject({ kind: "bot", raw: "@CODER-PRO", bot: BOT_CODER_PRO, matchedBy: "slug" });
    expect(botSegs[1]).toMatchObject({ kind: "bot", raw: "@coder", bot: BOT_CODER, matchedBy: "slug" });
    expect(botSegs[2]).toMatchObject({ kind: "bot", raw: "@alphabot", bot: BOT_NO_SLUG, matchedBy: "name" });
    expect(botSegs[3]).toMatchObject({ kind: "bot", raw: "@研发助手", bot: BOT_CODER, matchedBy: "name" });
  });

  it("parses all 4 mention categories accurately and preserves trailing punctuation", () => {
    const segs = parseUserMessageMentions(
      "请 @coder 同步 (@workstream:mobile-polish)，在 @node:mac-studio 检查 @apps/web/src/foo.tsx、@./bar.ts 和 @package.json。",
      { bots: SAMPLE_BOTS },
    );

    expect(segs.filter((s) => s.kind !== "text")).toEqual([
      { kind: "bot", raw: "@coder", bot: BOT_CODER, matchedBy: "slug" },
      { kind: "workstream", raw: "@workstream:mobile-polish", title: "mobile-polish" },
      { kind: "node", raw: "@node:mac-studio", label: "mac-studio" },
      { kind: "file", raw: "@apps/web/src/foo.tsx", filePath: "apps/web/src/foo.tsx" },
      { kind: "file", raw: "@./bar.ts", filePath: "./bar.ts" },
      { kind: "file", raw: "@package.json", filePath: "package.json" },
    ]);
  });

  it("strictly protects emails, inline code spans, fenced code blocks, scoped npm names, and unknown @tokens", () => {
    const input = [
      "Contact user@example.com or foo.bar@domain.org.",
      "Do not match `@coder` or `@apps/web/src/foo.tsx` or ``@workstream:demo``.",
      "Also ignore @randomword, @coders, @nous/web, and @../secret.env.",
      "```ts",
      "// @coder @node:mac-studio @apps/web/src/foo.tsx",
      "```",
      "Only match @coder here.",
    ].join("\n");

    const segs = parseUserMessageMentions(input, { bots: SAMPLE_BOTS });
    const nonText = segs.filter((s) => s.kind !== "text");
    expect(nonText).toEqual([
      { kind: "bot", raw: "@coder", bot: BOT_CODER, matchedBy: "slug" },
    ]);
    // Ensure untouched text reconstructs exact original input
    const reconstructed = segs
      .map((s) => (s.kind === "text" ? s.text : s.raw))
      .join("");
    expect(reconstructed).toBe(input);
  });

  it("formats bot hover title with display name, slug, and online/offline node status", () => {
    expect(buildBotMentionTitle(BOT_CODER, SAMPLE_NODE_BY_ID)).toBe(
      "研发助手 · @coder · Mac Studio · macOS (在线)",
    );
    expect(buildBotMentionTitle(BOT_CODER_PRO, SAMPLE_NODE_BY_ID)).toBe(
      "架构专家 · @coder-pro · Linux Box · Linux (离线)",
    );
    expect(buildBotMentionTitle(BOT_NO_SLUG, undefined)).toBe("AlphaBot");
  });
});

describe("UserMentionText & TurnUserMessageBlock rendering", () => {
  it("renders all 4 mention chips in plain-text mode and invokes onOpenFile on file chip click", () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <TurnUserMessageBlock
        rawText="请 @coder 和 @coder-pro 看 @workstream:Q2计划、@node:mac-studio 及 @apps/web/src/foo.tsx 和 @./bar.ts 和 @package.json"
        turnIndex={1}
        createdAt={1_750_000_000_000}
        eventId="ev_plain_1"
        theme="light"
        bots={SAMPLE_BOTS}
        nodeById={SAMPLE_NODE_BY_ID}
        copyKey="k1"
        copiedKey={null}
        onCopyText={async () => undefined}
        onOpenFile={onOpenFile}
      />,
    );

    const chips = Array.from(container.querySelectorAll('[data-testid="user-mention-chip"]'));
    expect(chips).toHaveLength(7);

    // 1. @coder -> friendly bot.name + monogram + hover title (online)
    const coderChip = chips[0] as HTMLElement;
    expect(coderChip.dataset.mentionKind).toBe("bot");
    expect(coderChip.textContent).toContain("@研发助手");
    expect(coderChip.textContent).not.toContain("@coder");
    expect(coderChip.querySelector(".nous-mention-bot-avatar")?.textContent).toBe("研");
    expect(coderChip.getAttribute("title")).toBe("研发助手 · @coder · Mac Studio · macOS (在线)");

    // 2. @coder-pro -> offline node tooltip
    const coderProChip = chips[1] as HTMLElement;
    expect(coderProChip.dataset.mentionKind).toBe("bot");
    expect(coderProChip.textContent).toContain("@架构专家");
    expect(coderProChip.getAttribute("title")).toBe("架构专家 · @coder-pro · Linux Box · Linux (离线)");

    // 3. @workstream:Q2计划
    const wsChip = chips[2] as HTMLElement;
    expect(wsChip.dataset.mentionKind).toBe("workstream");
    expect(wsChip.textContent).toContain("@workstream:Q2计划");

    // 4. @node:mac-studio
    const nodeChip = chips[3] as HTMLElement;
    expect(nodeChip.dataset.mentionKind).toBe("node");
    expect(nodeChip.textContent).toContain("@node:mac-studio");

    // 5-7. Interactive file chips -> <button type="button"> invoking onOpenFile without leading @
    const fileChip1 = chips[4] as HTMLButtonElement;
    const fileChip2 = chips[5] as HTMLButtonElement;
    const fileChip3 = chips[6] as HTMLButtonElement;
    expect(fileChip1.tagName).toBe("BUTTON");
    expect(fileChip1.type).toBe("button");
    expect(fileChip1.dataset.mentionFilePath).toBe("apps/web/src/foo.tsx");

    fireEvent.click(fileChip1);
    fireEvent.click(fileChip2);
    fireEvent.click(fileChip3);
    expect(onOpenFile).toHaveBeenNthCalledWith(1, "apps/web/src/foo.tsx");
    expect(onOpenFile).toHaveBeenNthCalledWith(2, "./bar.ts");
    expect(onOpenFile).toHaveBeenNthCalledWith(3, "package.json");
  });

  it("renders file mention as non-interactive span when onOpenFile is omitted", () => {
    const { container } = render(
      <UserMentionText text="查看 @apps/web/src/foo.tsx" bots={SAMPLE_BOTS} />,
    );
    const chip = container.querySelector('[data-testid="user-mention-chip"]') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.tagName).toBe("SPAN");
    expect(chip.dataset.mentionKind).toBe("file");
  });

  it("renders mentions in Markdown mode while protecting inline code, fenced code, links, emails, and unknown tokens", () => {
    const onOpenFile = vi.fn();
    const markdownBody = [
      "### 请 **@coder** 处理以下任务",
      "",
      "- 同步 @workstream:release-v1 与 @node:linux-box",
      "- 检查 @apps/web/src/TurnBlock.tsx",
      "- 忽略邮箱 user@example.com 与未知 @unknown_user",
      "- 忽略行内代码 `@coder` 与 `@apps/web/src/ignored.ts`",
      "- 忽略链接 [联系 @coder](https://example.com) 与 [**@coder**](https://example.com)",
      "",
      "```ts",
      "const mention = '@coder @workstream:code @apps/web/src/code.ts';",
      "```",
    ].join("\n");

    const { container } = render(
      <TurnUserMessageBlock
        rawText={markdownBody}
        turnIndex={2}
        createdAt={1_750_000_000_000}
        eventId="ev_md_1"
        theme="dark"
        bots={SAMPLE_BOTS}
        nodeById={SAMPLE_NODE_BY_ID}
        copyKey="k2"
        copiedKey={null}
        onCopyText={async () => undefined}
        onOpenFile={onOpenFile}
      />,
    );

    const chips = Array.from(container.querySelectorAll('[data-testid="user-mention-chip"]')) as HTMLElement[];
    expect(chips.map((el) => `${el.dataset.mentionKind}:${el.dataset.mentionRaw}`)).toEqual([
      "bot:@coder",
      "workstream:@workstream:release-v1",
      "node:@node:linux-box",
      "file:@apps/web/src/TurnBlock.tsx",
    ]);

    // Ensure inline code and fenced code blocks contain zero mention chips
    expect(container.querySelectorAll("code [data-testid='user-mention-chip']")).toHaveLength(0);
    expect(container.querySelectorAll("pre [data-testid='user-mention-chip']")).toHaveLength(0);
    // Ensure links contain zero mention chips
    expect(container.querySelectorAll("a [data-testid='user-mention-chip']")).toHaveLength(0);

    // Click the file chip rendered inside Markdown list item
    const fileBtn = chips.find((el) => el.dataset.mentionKind === "file")!;
    fireEvent.click(fileBtn);
    expect(onOpenFile).toHaveBeenCalledWith("apps/web/src/TurnBlock.tsx");
  });

  it("does NOT transform @mentions in assistant MarkdownRenderer when userMentionContext is omitted", () => {
    const { container } = render(
      <MarkdownRenderer
        content="Assistant reply mentioning @coder and @workstream:alpha and @package.json"
        eventId="ev_assistant_1"
        theme="light"
      />,
    );
    expect(container.querySelectorAll('[data-testid="user-mention-chip"]')).toHaveLength(0);
    expect(container.textContent).toContain("@coder");
  });

  it("preserves exact raw text for Copy, Edit-Resend, Save-as-Template, and Quick-Capture callbacks", () => {
    const rawPrompt = "请 @coder 检查 @apps/web/src/App.tsx 并同步 @workstream:v1";
    const onCopyText = vi.fn(async () => undefined);
    const onStartRollbackEdit = vi.fn();
    const onSaveAsTemplate = vi.fn();
    const onQuickCapture = vi.fn();

    const session: SessionSummary = {
      id: "sess_1",
      title: "Mention Test",
      botId: BOT_CODER.id,
      nodeId: NODE_ONLINE.id,
      status: "idle",
      provider: "codex",
      model: "gpt-5",
      effort: "medium",
      turnCount: 1,
      generation: 1,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      createdAt: 1_750_000_000_000,
      updatedAt: 1_750_000_000_000,
    };

    const turn: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "ev_u_1",
        text: rawPrompt,
        permissionLevel: "L1",
        artifacts: [],
        createdAt: 1_750_000_000_000,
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
        eventId: "ev_a_1",
        seq: 2,
        finalText: "收到",
        createdAt: 1_750_000_001_000,
      },
    };

    const { container, getByTitle, getByTestId } = render(
      <ConversationTurnBlock
        turn={turn}
        turnEvents={[]}
        segmentSessionId={session.id}
        readOnly={false}
        isCurrentSegment={true}
        hubUrl="http://127.0.0.1:8787"
        theme="light"
        session={session}
        bot={BOT_CODER}
        bots={SAMPLE_BOTS}
        botById={new Map(SAMPLE_BOTS.map((b) => [b.id, b]))}
        nodeById={SAMPLE_NODE_BY_ID}
        childSessionById={new Map()}
        activeStreamSessionId={session.id}
        flashedTurn={null}
        liveAttachesToLastTurn={false}
        lastTurnIndex={1}
        latestFinalTurnIndex={1}
        isRunning={false}
        sending={false}
        rollingBackTurn={null}
        runningElapsedMs={0}
        liveText=""
        liveThinking=""
        copiedKey={null}
        cancellingTakeoverId={null}
        busyDecisionId={null}
        liveTakeoverStatusById={new Map()}
        liveDecisionById={new Map()}
        resolveBotIdForChildReport={() => undefined}
        onOpenInspector={() => undefined}
        onOpenFile={() => undefined}
        onCopyText={onCopyText}
        onSaveAsTemplate={onSaveAsTemplate}
        onQuickCapture={onQuickCapture}
        onStartRollbackEdit={onStartRollbackEdit}
        onQuickReply={async () => undefined}
        onResolveApproval={async () => undefined}
        onCancelTakeover={async () => undefined}
        onAnswerDecision={async () => undefined}
        onDismissDecision={async () => undefined}
        onInlineRollback={async () => undefined}
        onRollbackAndResend={async () => undefined}
      />,
    );

    // Bubble displays friendly bot name chip
    const botChip = container.querySelector('[data-mention-kind="bot"]') as HTMLElement;
    expect(botChip).not.toBeNull();
    expect(botChip.textContent).toContain("@研发助手");

    // Copy prompt receives raw `@coder` text
    fireEvent.click(getByTitle("复制提问"));
    expect(onCopyText).toHaveBeenCalledWith("sess_1_u_1", rawPrompt);

    // Edit & resend receives raw `@coder` text
    fireEvent.click(getByTestId("edit-resend-turn-btn"));
    expect(onStartRollbackEdit).toHaveBeenCalledWith({
      turnIndex: 1,
      text: rawPrompt,
      artifacts: [],
    });

    // Save as template receives raw `@coder` text
    fireEvent.click(getByTestId("save-as-template-btn"));
    expect(onSaveAsTemplate).toHaveBeenCalledWith(rawPrompt);

    // Quick capture receives raw `@coder` text
    fireEvent.click(getByTestId("user-quick-capture-btn"));
    expect(onQuickCapture).toHaveBeenCalledTimes(1);
    expect(onQuickCapture.mock.calls[0]![0]).toMatchObject({
      excerpt: rawPrompt,
    });
  });

  it("renders inline mention chips inside SidechatTurnItem bubbles", () => {
    const onOpenFile = vi.fn();
    const turn: ConversationTurn = {
      turnIndex: 1,
      userEvent: {
        eventId: "sc_u_1",
        text: "请 @coder 核查 @apps/web/src/App.tsx",
        permissionLevel: "L0",
        artifacts: [],
        createdAt: 1_750_000_000_000,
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
    };

    const { container } = render(
      <SidechatTurnItem
        turn={turn}
        hubUrl="http://127.0.0.1:8787"
        sessionId="sc_1"
        theme="light"
        bots={SAMPLE_BOTS}
        nodeById={SAMPLE_NODE_BY_ID}
        onOpenFile={onOpenFile}
      />,
    );

    const botChip = container.querySelector('[data-mention-kind="bot"]') as HTMLElement;
    const fileChip = container.querySelector('[data-mention-kind="file"]') as HTMLButtonElement;
    expect(botChip?.textContent).toContain("@研发助手");
    expect(botChip?.getAttribute("title")).toBe("研发助手 · @coder · Mac Studio · macOS (在线)");
    expect(fileChip).not.toBeNull();
    fireEvent.click(fileChip);
    expect(onOpenFile).toHaveBeenCalledWith("apps/web/src/App.tsx");
  });
});
