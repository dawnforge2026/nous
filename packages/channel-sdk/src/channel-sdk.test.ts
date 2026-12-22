import type { ChannelCapabilities, InboundEnvelope, OutboundResponse } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  adaptOutboundForCapabilities,
  buildApprovalCard,
  ChannelGateway,
  resolveChannelRoute,
  splitMarkdownLossless,
  verifyChannelAdapterContract,
  type ChannelAdapter,
} from "./index.js";

class InMemoryAdapter implements ChannelAdapter {
  public readonly sent: OutboundResponse[] = [];
  public readonly recalled: string[] = [];
  private onInbound?: (env: InboundEnvelope) => Promise<void>;

  constructor(
    public readonly id: string,
    public readonly capabilities: ChannelCapabilities,
  ) {}

  async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
  }
  async stop(): Promise<void> {
    this.onInbound = undefined;
  }
  async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    this.sent.push(res);
    return { externalMessageId: `ext_${this.sent.length}` };
  }
  async recall(externalMessageId: string): Promise<void> {
    this.recalled.push(externalMessageId);
  }
  async pushInbound(env: InboundEnvelope): Promise<void> {
    if (!this.onInbound) throw new Error("Adapter not started");
    await this.onInbound(env);
  }
}

describe("@nous/channel-sdk", () => {
  it("splits oversized Markdown by UTF-8 bytes without breaking fenced code blocks or Chinese chars", () => {
    const md = [
      "前面是一段中文说明，用来测试多字节 UTF-8 截断安全性。",
      "```ts",
      "const a = 'line-one-value';",
      "const b = 'line-two-value';",
      "const c = 'line-three-value';",
      "const d = 'line-four-value';",
      "```",
      "尾部总结完成。",
    ].join("\n");

    const chunks = splitMarkdownLossless(md, 140);
    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, "utf-8")).toBeLessThanOrEqual(140);
      // Every chunk must have balanced ``` fence pairs!
      const fenceCount = (chunk.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
    // Reopened code chunk preserves language tag
    expect(chunks.some((c) => c.startsWith("```ts\n"))).toBe(true);
  });

  it("degrades interactive buttons into text commands when channel lacks interactiveButtons", () => {
    const card = buildApprovalCard("conv-1", {
      approvalId: "appr-9",
      sessionId: "sess-1",
      runId: "run-1",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      toolName: "nous_channel_send",
      summary: "Send notice to group",
      createdAt: Date.now(),
    });

    const plainCaps: ChannelCapabilities = {
      streamingEdit: false,
      richCards: false,
      interactiveButtons: false,
      threads: false,
      attachments: false,
      recall: false,
      maxMessageBytes: 4000,
    };

    const adapted = adaptOutboundForCapabilities(card, plainCaps);
    expect(adapted).toHaveLength(1);
    expect(adapted[0]?.actions).toBeUndefined();
    expect(adapted[0]?.markdown).toContain("/approve appr-9 allow_once");
    expect(adapted[0]?.markdown).toContain("/reject appr-9");
  });

  it("enforces isOwner hard gate, idempotencyKey dedupe, topic isolation, and owner-only approvals", async () => {
    const seenIds = new Set<string>();
    const sessionsByKey = new Map<string, string>();
    const submittedTurns: Array<{ sessionId: string; permissionLevel: string; prompt: string }> = [];
    const resolvedApprovals: Array<{ approvalId: string; decision: string }> = [];

    const gateway = new ChannelGateway(
      {
        claimIdempotency: (ch, key) => {
          const k = `${ch}:${key}`;
          if (seenIds.has(k)) return true;
          seenIds.add(k);
          return false;
        },
        resolveOrCreateSession: async ({ externalKey }) => {
          let sid = sessionsByKey.get(externalKey);
          if (!sid) {
            sid = `sess_${sessionsByKey.size + 1}`;
            sessionsByKey.set(externalKey, sid);
          }
          return { sessionId: sid, cwd: "/tmp" };
        },
        submitTurn: async ({ sessionId, permissionLevel, userPrompt }) => {
          submittedTurns.push({ sessionId, permissionLevel, prompt: userPrompt });
        },
        resolveApproval: async ({ approvalId, decision }) => {
          resolvedApprovals.push({ approvalId, decision });
        },
        reviewSkillDraft: async () => ({ status: "applied", commitOid: "abc123" }),
        cancelSession: async () => undefined,
      },
      { nonOwnerMode: "read_only_l0" },
    );

    const baseEnv = {
      channelId: "mock",
      conversationKey: "grp-1",
      attachments: [],
      timestamp: Date.now(),
    };

    // 1. Owner Topic A & Topic B -> two isolated sessions
    const r1 = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-1",
      threadKey: "topic-a",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "Fix bug A",
    });
    const r2 = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-2",
      threadKey: "topic-b",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "Fix bug B",
    });
    expect(r1.sessionId).not.toBe(r2.sessionId);

    // 2. Duplicate message_id 100% idempotently dropped
    const dup = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-1",
      threadKey: "topic-a",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "Fix bug A",
    });
    expect(dup.status).toBe("duplicate_ignored");

    // 3. Non-owner message locked strictly to L0
    const guestMsg = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-3",
      threadKey: "topic-a",
      sender: { id: "u-guest", name: "Guest", isOwner: false },
      text: "Please delete everything",
    });
    expect(guestMsg.permissionLevel).toBe("L0");
    expect(submittedTurns.at(-1)?.permissionLevel).toBe("L0");

    // 4. Non-owner trying to click Approve button or type /approve -> BLOCKED
    const guestApprove = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-4",
      sender: { id: "u-guest", name: "Guest", isOwner: false },
      text: "",
      actionCallback: {
        actionId: "approve_once:appr-1",
        payload: { kind: "approval", approvalId: "appr-1", sessionId: r1.sessionId, decision: "allow_once" },
      },
    });
    expect(guestApprove.status).toBe("non_owner_action_blocked");
    expect(resolvedApprovals).toHaveLength(0);

    // 5. Owner clicking Approve succeeds
    const ownerApprove = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-5",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "",
      actionCallback: {
        actionId: "approve_once:appr-1",
        payload: { kind: "approval", approvalId: "appr-1", sessionId: r1.sessionId, decision: "allow_once" },
      },
    });
    expect(ownerApprove.status).toBe("action_handled");
    expect(resolvedApprovals).toEqual([{ approvalId: "appr-1", decision: "allow_once" }]);
  });

  it("passes the reusable offline channel contract suite", async () => {
    const res = await verifyChannelAdapterContract(() => {
      const adapter = new InMemoryAdapter("mock", {
        streamingEdit: true,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: true,
        recall: true,
        maxMessageBytes: 8000,
      });
      return {
        adapter,
        emitOwnerInbound: (o) =>
          adapter.pushInbound({
            channelId: "mock",
            idempotencyKey: o.idempotencyKey,
            conversationKey: o.conversationKey,
            threadKey: o.threadKey,
            sender: { id: "owner", name: "Owner", isOwner: true },
            text: o.text,
            attachments: [],
            timestamp: Date.now(),
          }),
        emitNonOwnerInbound: (o) =>
          adapter.pushInbound({
            channelId: "mock",
            idempotencyKey: o.idempotencyKey,
            conversationKey: o.conversationKey,
            sender: { id: "guest", name: "Guest", isOwner: false },
            text: o.text,
            attachments: [],
            timestamp: Date.now(),
          }),
        getSentOutbound: () => adapter.sent,
      };
    });
    expect(res.inboundVerified).toBe(2);
    expect(res.outboundVerified).toBe(1);
    expect(res.recallVerified).toBe(true);
  });

  it("resolves multi-channel routes deterministically by specificity (mention > conversation > channel > defaults)", () => {
    const rules = [
      { channelId: "feishu-dev", botId: "bot-dev" },
      { channelId: "feishu-dev", conversationKey: "oc_release", botId: "bot-release" },
      { channelId: "feishu-dev", mentionPattern: "@sec\\b", botId: "bot-sec" },
    ];
    const channelDefaultBots = { "feishu-ops": "bot-ops" };

    expect(
      resolveChannelRoute({
        rules,
        channelDefaultBots,
        hubDefaultBotId: "bot-fallback",
        channelId: "feishu-dev",
        conversationKey: "oc_release",
        text: "@sec audit release",
      }),
    ).toMatchObject({ botRef: "bot-sec", matchedBy: "rule", matchedMention: true });

    expect(
      resolveChannelRoute({
        rules,
        channelDefaultBots,
        hubDefaultBotId: "bot-fallback",
        channelId: "feishu-dev",
        conversationKey: "oc_release",
        text: "cut v0.4.2",
      }),
    ).toMatchObject({ botRef: "bot-release", matchedBy: "rule", matchedMention: false });

    expect(
      resolveChannelRoute({
        rules,
        channelDefaultBots,
        hubDefaultBotId: "bot-fallback",
        channelId: "feishu-dev",
        conversationKey: "oc_other",
        text: "hello",
      }),
    ).toMatchObject({ botRef: "bot-dev", matchedBy: "rule", matchedMention: false });

    expect(
      resolveChannelRoute({
        rules,
        channelDefaultBots,
        hubDefaultBotId: "bot-fallback",
        channelId: "feishu-ops",
        conversationKey: "oc_any",
        text: "status",
      }),
    ).toMatchObject({ botRef: "bot-ops", matchedBy: "channel_default", matchedMention: false });

    expect(
      resolveChannelRoute({
        rules,
        channelDefaultBots,
        hubDefaultBotId: "bot-fallback",
        channelId: "telegram-home",
        conversationKey: "tg_1",
        text: "hi",
      }),
    ).toMatchObject({ botRef: "bot-fallback", matchedBy: "hub_default", matchedMention: false });
  });
});
