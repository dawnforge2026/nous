import { OutboundResponseSchema, type ChannelCapabilities, type InboundEnvelope, type OutboundResponse } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  adaptOutboundForCapabilities,
  buildApprovalCard,
  buildBrowserTakeoverCard,
  ChannelGateway,
  isAuthorizedOwner,
  parseBrowserTakeoverChannelCommand,
  resolveChannelRoute,
  sanitizeTakeoverUrl,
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

  it("builds browser takeover cards with stripped credentials, degrades url/takeover actions, and parses commands with strict owner guard", async () => {
    // 1. Credential stripping in query string, hash-route query string, OAuth fragment, and userinfo
    expect(
      sanitizeTakeoverUrl(
        "https://admin:hunter2@hub.example.com/?api_token=NOUS_SECRET&keep=1#/browser?node=mac-1&profile=work-sso&takeover=tk_42&token=LEAK2&access_token=LEAK3",
      ),
    ).toBe("https://hub.example.com/?keep=1#/browser?node=mac-1&profile=work-sso&takeover=tk_42");
    expect(
      sanitizeTakeoverUrl("https://sso.example.com/callback#access_token=SECRET_FRAG&id_token=ID_SECRET&state=ok"),
    ).toBe("https://sso.example.com/callback#state=ok");
    expect(sanitizeTakeoverUrl("javascript:alert(1)")).toBeUndefined();

    // 2. buildBrowserTakeoverCard (standalone & ChannelGateway static/instance)
    const card = buildBrowserTakeoverCard(
      "conv-takeover",
      {
        id: "tk_42",
        reason: "Corporate SSO QR scan required",
        nodeId: "node-mac",
        profileId: "work-sso",
        botName: "deploy-bot",
        hintUrl: "https://sso.corp.example/login?next=/app&apiToken=HIDDEN",
      },
      {
        takeoverUrl:
          "https://hub.example.com/#/browser?node=node-mac&profile=work-sso&takeover=tk_42&api_token=TOP_SECRET",
        threadKey: "th-9",
        artifactIds: ["art_thumb_42"],
      },
    );

    const parsedCard = OutboundResponseSchema.parse(card);
    expect(parsedCard.conversationKey).toBe("conv-takeover");
    expect(parsedCard.threadKey).toBe("th-9");
    expect(parsedCard.artifactIds).toEqual(["art_thumb_42"]);
    expect(parsedCard.markdown).toContain("work-sso");
    expect(parsedCard.markdown).toContain("deploy-bot");
    expect(parsedCard.markdown).toContain("tk_42");
    expect(parsedCard.markdown).not.toContain("TOP_SECRET");
    expect(parsedCard.markdown).not.toContain("HIDDEN");
    expect(parsedCard.actions).toEqual([
      {
        id: "open_takeover",
        label: "立即接管登录",
        style: "primary",
        url: "https://hub.example.com/#/browser?node=node-mac&profile=work-sso&takeover=tk_42",
        payload: {},
      },
      {
        id: "complete_takeover",
        label: "我已完成，交还 Bot 继续",
        style: "primary",
        payload: {
          kind: "browser_takeover",
          decision: "complete",
          takeoverId: "tk_42",
        },
      },
      {
        id: "cancel_takeover",
        label: "取消接管",
        style: "danger",
        payload: {
          kind: "browser_takeover",
          decision: "cancel",
          takeoverId: "tk_42",
        },
      },
    ]);

    // Without takeoverUrl (or unsafe scheme) -> omits open_takeover button
    const cardNoUrl = ChannelGateway.buildBrowserTakeoverCard(
      "conv-takeover",
      { id: "tk_43", reason: "2FA", nodeId: "n1", profileId: "p1" },
      { takeoverUrl: "javascript:void(0)" },
    );
    expect(cardNoUrl.actions).toHaveLength(2);
    expect(cardNoUrl.actions?.map((a) => a.id)).toEqual(["complete_takeover", "cancel_takeover"]);

    // 3. Text degradation for non-interactive channels
    const plainCaps: ChannelCapabilities = {
      streamingEdit: false,
      richCards: false,
      interactiveButtons: false,
      threads: false,
      attachments: false,
      recall: false,
      maxMessageBytes: 4000,
    };
    const degraded = adaptOutboundForCapabilities(parsedCard, plainCaps);
    expect(degraded).toHaveLength(1);
    expect(degraded[0]?.actions).toBeUndefined();
    expect(degraded[0]?.markdown).toContain(
      "- 立即接管登录: https://hub.example.com/#/browser?node=node-mac&profile=work-sso&takeover=tk_42",
    );
    expect(degraded[0]?.markdown).toContain("/takeover complete tk_42");
    expect(degraded[0]?.markdown).toContain("/takeover cancel tk_42");

    // 4. parseBrowserTakeoverChannelCommand + isAuthorizedOwner
    const ownerBase = {
      sender: { id: "u-owner", name: "Owner", isOwner: true },
    };
    const guestBase = {
      sender: { id: "u-guest", name: "Guest", isOwner: false },
    };
    expect(isAuthorizedOwner(ownerBase)).toBe(true);
    expect(isAuthorizedOwner(guestBase)).toBe(false);

    // Callback payload (owner succeeds, non-owner returns null by default)
    const cbCompleteEnv = {
      ...ownerBase,
      text: "",
      actionCallback: {
        actionId: "complete_takeover",
        payload: { kind: "browser_takeover", decision: "complete", takeoverId: "tk_42" },
      },
    };
    expect(parseBrowserTakeoverChannelCommand(cbCompleteEnv)).toEqual({
      takeoverId: "tk_42",
      decision: "complete",
    });
    expect(
      parseBrowserTakeoverChannelCommand({
        ...guestBase,
        text: "",
        actionCallback: cbCompleteEnv.actionCallback,
      }),
    ).toBeNull();
    expect(
      parseBrowserTakeoverChannelCommand(
        { ...guestBase, text: "", actionCallback: cbCompleteEnv.actionCallback },
        { requireOwner: false },
      ),
    ).toEqual({ takeoverId: "tk_42", decision: "complete" });

    // Slash commands (with optional note/reason and Telegram @bot suffix)
    expect(
      parseBrowserTakeoverChannelCommand({
        ...ownerBase,
        text: "/takeover complete tk_42 QR scanned and verified",
      }),
    ).toEqual({
      takeoverId: "tk_42",
      decision: "complete",
      note: "QR scanned and verified",
    });
    expect(
      parseBrowserTakeoverChannelCommand({
        ...ownerBase,
        text: "/takeover@nous_bot cancel tk_42 wrong workspace",
      }),
    ).toEqual({
      takeoverId: "tk_42",
      decision: "cancel",
      note: "wrong workspace",
    });
    expect(
      parseBrowserTakeoverChannelCommand({
        ...guestBase,
        text: "/takeover complete tk_42 spoofed",
      }),
    ).toBeNull();
    expect(
      parseBrowserTakeoverChannelCommand({
        ...ownerBase,
        text: "please run /takeover complete tk_42 later",
      }),
    ).toBeNull();

    // 5. ChannelGateway end-to-end dispatch & owner blocking
    const seenIds = new Set<string>();
    const resolvedTakeovers: Array<{
      takeoverId: string;
      decision: string;
      note?: string;
      resolvedBy: string;
    }> = [];
    const adapter = new InMemoryAdapter("mock", {
      streamingEdit: true,
      richCards: true,
      interactiveButtons: true,
      threads: true,
      attachments: true,
      recall: true,
      maxMessageBytes: 4000,
    });
    const gateway = new ChannelGateway(
      {
        claimIdempotency: (ch, key) => {
          const k = `${ch}:${key}`;
          if (seenIds.has(k)) return true;
          seenIds.add(k);
          return false;
        },
        resolveOrCreateSession: async () => ({ sessionId: "sess_tk_1", cwd: "/tmp" }),
        submitTurn: async () => undefined,
        resolveApproval: async () => undefined,
        reviewSkillDraft: async () => ({ status: "ok" }),
        resolveBrowserTakeover: async (params) => {
          resolvedTakeovers.push({
            takeoverId: params.takeoverId,
            decision: params.decision,
            note: params.note,
            resolvedBy: params.resolvedBy,
          });
          return { status: "completed", message: `Takeover ${params.takeoverId} ${params.decision}` };
        },
        cancelSession: async () => undefined,
      },
      { nonOwnerMode: "read_only_l0" },
    );
    gateway.register(adapter);

    // Instance method matches standalone helper
    expect(
      gateway.buildBrowserTakeoverCard("conv-takeover", {
        id: "tk_42",
        reason: "SSO",
        nodeId: "n1",
        profileId: "p1",
      }).actions,
    ).toHaveLength(2);

    const envBase = {
      channelId: "mock",
      conversationKey: "conv-takeover",
      attachments: [],
      timestamp: Date.now(),
    };

    // Non-owner slash command blocked
    const guestSlash = await gateway.handleInbound({
      ...envBase,
      idempotencyKey: "tk_msg_1",
      sender: { id: "u-guest", name: "Guest", isOwner: false },
      text: "/takeover complete tk_42",
    });
    expect(guestSlash.status).toBe("non_owner_action_blocked");
    expect(resolvedTakeovers).toHaveLength(0);

    // Owner callback handled and feedback sent
    const ownerCb = await gateway.handleInbound({
      ...envBase,
      idempotencyKey: "tk_msg_2",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "",
      actionCallback: {
        actionId: "complete_takeover",
        payload: { kind: "browser_takeover", decision: "complete", takeoverId: "tk_42" },
      },
    });
    expect(ownerCb.status).toBe("action_handled");

    // Owner cancel slash command with reason handled
    const ownerCancel = await gateway.handleInbound({
      ...envBase,
      idempotencyKey: "tk_msg_3",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "/takeover cancel tk_43 user aborted",
    });
    expect(ownerCancel.status).toBe("action_handled");

    expect(resolvedTakeovers).toEqual([
      { takeoverId: "tk_42", decision: "complete", note: undefined, resolvedBy: "mock:u-owner" },
      { takeoverId: "tk_43", decision: "cancel", note: "user aborted", resolvedBy: "mock:u-owner" },
    ]);
    expect(adapter.sent.map((m) => m.markdown)).toEqual([
      "Takeover tk_42 complete",
      "Takeover tk_43 cancel",
    ]);
  });
});
