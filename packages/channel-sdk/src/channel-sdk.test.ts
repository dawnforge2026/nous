import { OutboundResponseSchema, type ChannelCapabilities, type InboundEnvelope, type OutboundResponse } from "@nous/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  adaptOutboundForCapabilities,
  buildApprovalCard,
  buildBrowserTakeoverCard,
  buildDecisionCard,
  buildResolvedApprovalCard,
  buildResolvedDecisionCard,
  ChannelGateway,
  HttpArtifactBridge,
  isAuthorizedOwner,
  isSilentNoReplyMarkdown,
  parseBrowserTakeoverChannelCommand,
  resolveChannelRoute,
  sanitizeTakeoverUrl,
  splitMarkdownLossless,
  StreamingEditController,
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

  it("enforces splitMarkdownLossless fence boundary invariants across fuzz limits (<= limit bytes, balanced fences, zero empty code blocks)", () => {
    const emptyCodeBlockRe = /(?:^|\n)(`{3,}|~{3,})[^\n]*\n\1(?:\n|$)/;
    const samples = [
      // Exact opening fence right at boundary + body line
      `${"a".repeat(60)}\n\`\`\`ts\nconst x = 1;\nconst y = 2;\n\`\`\`\nend`,
      // Exact closing fence right at boundary (would previously flush empty ```ts\n``` chunk)
      `\`\`\`ts\n${"x".repeat(52)}\n\`\`\`\ntrailing`,
      // Indented closing fence + tilde fences + multi-byte CJK
      `前面说明文字\n~~~python\ndef greet():\n    print("你好世界，测试边界切分")\n    return 42\n~~~\n后续总结\n\`\`\`json\n{"key": "value-1234567890", "other": "中文内容"}\n\`\`\``,
      // Single very long line inside a fenced code block
      `Intro\n\`\`\`bash\n${"echo_very_long_segment_".repeat(12)}\n\`\`\`\nDone`,
    ];

    for (const sample of samples) {
      for (const limit of [64, 65, 66, 67, 68, 70, 72, 75, 80, 96, 120]) {
        const chunks = splitMarkdownLossless(sample, limit);
        expect(chunks.length).toBeGreaterThanOrEqual(1);
        for (const chunk of chunks) {
          expect(
            Buffer.byteLength(chunk, "utf-8"),
            `chunk exceeded limit=${limit}: ${JSON.stringify(chunk)}`,
          ).toBeLessThanOrEqual(limit);
          expect(
            emptyCodeBlockRe.test(chunk),
            `spurious empty code block at limit=${limit}: ${JSON.stringify(chunk)}`,
          ).toBe(false);
          const backtickFences = (chunk.match(/^`{3,}/gm) ?? []).length;
          const tildeFences = (chunk.match(/^~{3,}/gm) ?? []).length;
          expect(backtickFences % 2).toBe(0);
          expect(tildeFences % 2).toBe(0);
        }
      }
    }
  });

  it("parses @botname suffix on /approve, /reject, /draft, /cancel, isolates non-owner L0 sessions, and releases idempotency with user feedback on SESSION_BUSY/budget errors", async () => {
    const seenIds = new Set<string>();
    const resolvedKeys: Array<{ externalKey: string; conversationKey: string; threadKey?: string }> = [];
    const approvals: Array<{ approvalId: string; decision: string }> = [];
    const drafts: Array<{ draftId: string; approve: boolean }> = [];
    const cancelled: string[] = [];
    let submitBehavior: "ok" | "busy" | "budget" = "ok";
    let submitCount = 0;

    const adapter = new InMemoryAdapter("mock", {
      streamingEdit: true,
      richCards: true,
      interactiveButtons: true,
      threads: true,
      attachments: true,
      recall: true,
      maxMessageBytes: 4000,
    });

    const sessionsByKey = new Map<string, string>();
    const gateway = new ChannelGateway(
      {
        claimIdempotency: (ch, key) => {
          const k = `${ch}:${key}`;
          if (seenIds.has(k)) return true;
          seenIds.add(k);
          return false;
        },
        releaseIdempotency: (ch, key) => {
          seenIds.delete(`${ch}:${key}`);
        },
        resolveOrCreateSession: async ({ externalKey, conversationKey, threadKey }) => {
          resolvedKeys.push({ externalKey, conversationKey, threadKey });
          let sid = sessionsByKey.get(externalKey);
          if (!sid) {
            sid = `sess_${sessionsByKey.size + 1}`;
            sessionsByKey.set(externalKey, sid);
          }
          return { sessionId: sid, cwd: "/tmp" };
        },
        submitTurn: async () => {
          submitCount += 1;
          if (submitBehavior === "busy") {
            const err = new Error("Session already has an active run") as Error & { code: string };
            err.code = "SESSION_BUSY";
            throw err;
          }
          if (submitBehavior === "budget") {
            const err = new Error("Daily budget exceeded") as Error & { code: string };
            err.code = "BUDGET_EXCEEDED";
            throw err;
          }
        },
        resolveApproval: async ({ approvalId, decision }) => {
          approvals.push({ approvalId, decision });
        },
        reviewSkillDraft: async ({ draftId, approve }) => {
          drafts.push({ draftId, approve });
          return { status: approve ? "applied" : "rejected", commitOid: "deadbeef" };
        },
        cancelSession: async (sessionId) => {
          cancelled.push(sessionId);
        },
      },
      { nonOwnerMode: "read_only_l0" },
    );
    gateway.register(adapter);

    const baseEnv = {
      channelId: "mock",
      conversationKey: "grp-shared",
      threadKey: "topic-1",
      attachments: [],
      timestamp: Date.now(),
    };

    // 1. Non-owner L0 group message uses isolated guest binding key (never shares owner session)
    const ownerTurn = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-owner-1",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "Owner secret context",
    });
    const guestTurn = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "m-guest-1",
      sender: { id: "u-guest-42", name: "Guest", isOwner: false },
      text: "Guest question in same group",
    });
    expect(ownerTurn.sessionId).not.toBe(guestTurn.sessionId);
    expect(resolvedKeys[0]?.externalKey).toBe("grp-shared::topic-1");
    expect(resolvedKeys[1]?.externalKey).toBe("grp-shared::topic-1::guest:u-guest-42");
    expect(resolvedKeys[1]?.conversationKey).toBe("grp-shared");
    expect(resolvedKeys[1]?.threadKey).toBe("topic-1");

    // 2. @botname suffix on /approve, /reject, /draft, /cancel
    await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "cmd-1",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "/approve@nous_bot appr-10 allow_session",
    });
    await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "cmd-2",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "/reject@nous_bot appr-11",
    });
    await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "cmd-3",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "/draft@nous_bot approve draft-7",
    });
    await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "cmd-4",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "/cancel@nous_bot",
    });
    expect(approvals).toEqual([
      { approvalId: "appr-10", decision: "allow_session" },
      { approvalId: "appr-11", decision: "reject" },
    ]);
    expect(drafts).toEqual([{ draftId: "draft-7", approve: true }]);
    expect(cancelled).toEqual([ownerTurn.sessionId!]);

    // 3. SESSION_BUSY releases idempotency key + sends user feedback, allowing retry with same key
    adapter.sent.length = 0;
    submitBehavior = "busy";
    await expect(
      gateway.handleInbound({
        ...baseEnv,
        idempotencyKey: "retry-key-1",
        sender: { id: "u-owner", name: "Owner", isOwner: true },
        text: "Run while busy",
      }),
    ).rejects.toThrow(/active run/i);
    expect(adapter.sent.at(-1)?.markdown).toMatch(/currently busy/i);
    expect(seenIds.has("mock:retry-key-1")).toBe(false);

    // Retry with the exact same idempotencyKey now succeeds!
    submitBehavior = "ok";
    const retried = await gateway.handleInbound({
      ...baseEnv,
      idempotencyKey: "retry-key-1",
      sender: { id: "u-owner", name: "Owner", isOwner: true },
      text: "Run while busy",
    });
    expect(retried.status).toBe("turn_submitted");
    expect(seenIds.has("mock:retry-key-1")).toBe(true);

    // 4. BUDGET_EXCEEDED releases idempotency + sends clear budget feedback
    adapter.sent.length = 0;
    submitBehavior = "budget";
    await expect(
      gateway.handleInbound({
        ...baseEnv,
        idempotencyKey: "budget-key-1",
        sender: { id: "u-owner", name: "Owner", isOwner: true },
        text: "Run over budget",
      }),
    ).rejects.toThrow(/budget/i);
    expect(adapter.sent.at(-1)?.markdown).toMatch(/budget limit/i);
    expect(seenIds.has("mock:budget-key-1")).toBe(false);
    expect(submitCount).toBeGreaterThanOrEqual(5);
  });

  it("identifies NO_REPLY sentinel markdown accurately with isSilentNoReplyMarkdown", () => {
    expect(isSilentNoReplyMarkdown("NO_REPLY")).toBe(true);
    expect(isSilentNoReplyMarkdown("  NO_REPLY \n")).toBe(true);
    expect(isSilentNoReplyMarkdown("`NO_REPLY`")).toBe(true);
    expect(isSilentNoReplyMarkdown("  `NO_REPLY`  ")).toBe(true);
    expect(isSilentNoReplyMarkdown("")).toBe(false);
    expect(isSilentNoReplyMarkdown("no_reply")).toBe(false);
    expect(isSilentNoReplyMarkdown("NO_REPLY with explanation")).toBe(false);
  });

  it("StreamingEditController throttles, coalesces, guards version+inFlight terminal races, deduplicates signatures, and bounds/evicts entries", async () => {
    // 1. Version + while(inFlight) race: terminal edit overtakes a trailing timer waiting on slow in-flight edit
    const events: string[] = [];
    let releaseFirst: (() => void) | null = null;
    let calls = 0;

    const raceCtrl = new StreamingEditController<{ text: string }>({
      throttleMs: 25,
      stateTtlMs: 60_000,
      maxEntries: 10,
      getSignature: (p) => p.text,
      dispatch: async (_key, payload) => {
        calls += 1;
        if (calls === 1) {
          events.push(`start:${payload.text}`);
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          events.push(`end:${payload.text}`);
          return;
        }
        events.push(`run:${payload.text}`);
      },
    });

    // Delta 1 starts immediately and stays in-flight
    const p1 = raceCtrl.enqueue("msg_1", { text: "delta-1" }, false);
    // Delta 2 & 3 coalesce onto a 25ms trailing timer
    await raceCtrl.enqueue("msg_1", { text: "delta-2" }, false);
    await raceCtrl.enqueue("msg_1", { text: "delta-3" }, false);
    // Wait past 25ms so the trailing timer fires and enters `while (st.inFlight)` waiting on delta-1
    await new Promise((r) => setTimeout(r, 45));
    expect(events).toEqual(["start:delta-1"]);

    // Terminal edit overtakes the waiting trailing timer!
    const pFinal = raceCtrl.enqueue("msg_1", { text: "final-answer" }, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toEqual(["start:delta-1"]);

    // Release delta-1 -> stale delta-3 timer MUST bail out on version mismatch; only final-answer runs!
    releaseFirst!();
    await Promise.all([p1, pFinal]);
    expect(events).toEqual(["start:delta-1", "end:delta-1", "run:final-answer"]);
    expect(raceCtrl.size).toBe(0);
    await raceCtrl.stop();

    // 2. Signature deduplication + isSameAsLast / markCommitted + flush() + TTL eviction
    const dispatched: Array<{ key: string; text: string }> = [];
    const dedupeCtrl = new StreamingEditController<{ text: string }>({
      throttleMs: 40,
      stateTtlMs: 60,
      maxEntries: 10,
      getSignature: (p) => p.text,
      dispatch: async (key, payload) => {
        dispatched.push({ key, text: payload.text });
      },
    });

    await dedupeCtrl.enqueue("m1", { text: "hello" }, false);
    expect(dedupeCtrl.isSameAsLast("m1", { text: "hello" })).toBe(true);
    expect(dedupeCtrl.isSameAsLast("m1", { text: "hello world" })).toBe(false);
    // Identical terminal payload is deduplicated without calling dispatch
    await dedupeCtrl.enqueue("m1", { text: "hello" }, true);
    expect(dispatched).toEqual([{ key: "m1", text: "hello" }]);
    expect(dedupeCtrl.size).toBe(0);

    // Pending edit flushed explicitly via flush()
    await dedupeCtrl.enqueue("m2", { text: "v1" }, false);
    await dedupeCtrl.enqueue("m2", { text: "v2" }, false);
    expect(dispatched).toHaveLength(2);
    await dedupeCtrl.flush("m2");
    expect(dispatched).toEqual([
      { key: "m1", text: "hello" },
      { key: "m2", text: "v1" },
      { key: "m2", text: "v2" },
    ]);
    expect(dedupeCtrl.size).toBe(0);

    // Idle entry evicts after stateTtlMs
    await dedupeCtrl.enqueue("m3", { text: "idle-entry" }, false);
    dedupeCtrl.markCommitted("m3", { text: "marked-custom" });
    expect(dedupeCtrl.isSameAsLast("m3", { text: "marked-custom" })).toBe(true);
    expect(dedupeCtrl.size).toBe(1);
    await new Promise((r) => setTimeout(r, 95));
    expect(dedupeCtrl.size).toBe(0);
    await dedupeCtrl.stop();

    // 3. maxEntries cap prefers evicting idle entries first, then oldest busy entry (clearing its timer)
    const capDispatched: string[] = [];
    const capCtrl = new StreamingEditController<string>({
      throttleMs: 80,
      stateTtlMs: 60_000,
      maxEntries: 2,
      dispatch: async (key, payload) => {
        capDispatched.push(`${key}:${payload}`);
      },
    });

    // k1 is idle (sent once, no pending timer); k2 is busy (pending trailing timer)
    await capCtrl.enqueue("k1", "a1", false);
    await capCtrl.enqueue("k2", "b1", false);
    await capCtrl.enqueue("k2", "b2", false);
    expect(capCtrl.size).toBe(2);

    // Inserting k3 should evict idle k1 (NOT busy k2!)
    await capCtrl.enqueue("k3", "c1", false);
    await capCtrl.enqueue("k3", "c2", false);
    expect(capCtrl.size).toBe(2);

    // Inserting k4 when both k2 and k3 are busy evicts oldest busy entry (k2) and clears k2's timer
    await capCtrl.enqueue("k4", "d1", false);
    expect(capCtrl.size).toBe(2);

    await new Promise((r) => setTimeout(r, 110));
    expect(capDispatched).not.toContain("k2:b2");
    expect(capDispatched).toContain("k3:c2");
    await capCtrl.stop();
    expect(capCtrl.size).toBe(0);
  });

  it("bounds HttpArtifactBridge token cache with FIFO cap and TTL expiration", async () => {
    let now = 1_000;
    const requestedUrls: string[] = [];
    let uploadSeq = 0;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/v1/artifacts")) {
        uploadSeq += 1;
        return new Response(
          JSON.stringify({
            artifact: { id: `art_${uploadSeq}`, mimeType: "text/plain", byteSize: 4 },
            token: `tok_${uploadSeq}`,
            downloadUrl: `/api/v1/artifacts/art_${uploadSeq}?token=tok_${uploadSeq}`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });

    try {
      const bridge = new HttpArtifactBridge("http://127.0.0.1:4096", "api-token", {
        maxTokens: 2,
        tokenTtlMs: 5_000,
        nowMs: () => now,
      });

      // Upload 3 artifacts at t=1000 -> FIFO cap of 2 evicts art_1
      await bridge.upload({ data: Buffer.from("aaaa"), mimeType: "text/plain" });
      await bridge.upload({ data: Buffer.from("bbbb"), mimeType: "text/plain" });
      expect(bridge.cachedTokenCount).toBe(2);

      await bridge.upload({ data: Buffer.from("cccc"), mimeType: "text/plain" });
      expect(bridge.cachedTokenCount).toBe(2);

      // Downloading evicted art_1 has empty token; art_2 and art_3 retain cached tokens
      await bridge.download("art_1");
      await bridge.download("art_2");
      await bridge.download("art_3");
      expect(requestedUrls.slice(-3)).toEqual([
        "http://127.0.0.1:4096/api/v1/artifacts/art_1?token=",
        "http://127.0.0.1:4096/api/v1/artifacts/art_2?token=tok_2",
        "http://127.0.0.1:4096/api/v1/artifacts/art_3?token=tok_3",
      ]);

      // Advance clock past tokenTtlMs -> cached tokens expire and are pruned
      now += 5_001;
      await bridge.download("art_2");
      expect(requestedUrls.at(-1)).toBe("http://127.0.0.1:4096/api/v1/artifacts/art_2?token=");
      expect(bridge.cachedTokenCount).toBe(0);

      // Explicit token override still works even after cache expiration
      await bridge.download("art_2", "explicit_tok");
      expect(requestedUrls.at(-1)).toBe(
        "http://127.0.0.1:4096/api/v1/artifacts/art_2?token=explicit_tok",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("builds decision cards, degrades to /decision slash commands, and enforces owner-only decision callbacks", async () => {
    const decisionCard = buildDecisionCard(
      "chat-dec",
      {
        id: "dec_42",
        title: "Choose Deployment Strategy",
        contextMd: "Staging passed all checks.",
        question: "How should we roll out v1.2?",
        options: [
          { id: "opt_canary", label: "Canary 10%", description: "Safe staged rollout", recommended: true },
          { id: "opt_full", label: "Full Rollout" },
        ],
        multiSelect: false,
        allowCustomText: true,
      },
      { threadKey: "th_1" },
    );

    expect(decisionCard.markdown).toContain("Choose Deployment Strategy");
    expect(decisionCard.markdown).toContain("Staging passed all checks.");
    expect(decisionCard.markdown).toContain("How should we roll out v1.2?");
    expect(decisionCard.actions).toHaveLength(3);
    expect((decisionCard.channelMeta as Record<string, unknown>).decisionCard).toMatchObject({
      decisionId: "dec_42",
      multiSelect: false,
      allowCustomText: true,
    });

    // Degrade for channels lacking interactiveButtons
    const degraded = adaptOutboundForCapabilities(decisionCard, {
      streamingEdit: false,
      richCards: false,
      interactiveButtons: false,
      threads: false,
      attachments: false,
      recall: false,
      maxMessageBytes: 4000,
    });
    expect(degraded[0]?.actions).toBeUndefined();
    expect(degraded[0]?.markdown).toContain("/decision answer dec_42 opt_canary");
    expect(degraded[0]?.markdown).toContain("/decision dismiss dec_42");

    const seen = new Set<string>();
    const resolvedCalls: Array<{
      decisionId: string;
      action: string;
      selectedOptionIds?: string[];
      customText?: string;
      reason?: string;
      resolvedBy: string;
    }> = [];
    const gateway = new ChannelGateway({
      claimIdempotency: (ch, k) => {
        const key = `${ch}:${k}`;
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      },
      resolveOrCreateSession: async () => ({ sessionId: "s1", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "applied" }),
      resolveDecision: async (params) => {
        resolvedCalls.push({
          decisionId: params.decisionId,
          action: params.action,
          selectedOptionIds: params.selectedOptionIds,
          customText: params.customText,
          reason: params.reason,
          resolvedBy: params.resolvedBy,
        });
        return { status: params.action === "dismiss" ? "dismissed" : "answered" };
      },
      cancelSession: async () => undefined,
    });

    // Non-owner callback & slash command are strictly blocked
    const blockedCb = await gateway.handleInbound({
      channelId: "feishu",
      idempotencyKey: "cb_guest_dec",
      conversationKey: "chat-dec",
      sender: { id: "guest-1", name: "Guest", isOwner: false },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: "decision_select:dec_42:opt_canary",
        payload: { kind: "decision", action: "answer", decisionId: "dec_42", selectedOptionIds: ["opt_canary"] },
      },
      timestamp: Date.now(),
    });
    expect(blockedCb.status).toBe("non_owner_action_blocked");

    const blockedSlash = await gateway.handleInbound({
      channelId: "feishu",
      idempotencyKey: "msg_guest_dec",
      conversationKey: "chat-dec",
      sender: { id: "guest-1", name: "Guest", isOwner: false },
      text: "/decision answer dec_42 opt_canary",
      attachments: [],
      timestamp: Date.now(),
    });
    expect(blockedSlash.status).toBe("non_owner_action_blocked");
    expect(resolvedCalls).toHaveLength(0);

    // Owner form callback with multi-select + customText succeeds
    const ownerCb = await gateway.handleInbound({
      channelId: "feishu",
      idempotencyKey: "cb_owner_dec",
      conversationKey: "chat-dec",
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: "decision_submit:dec_42",
        payload: {
          kind: "decision",
          action: "answer",
          decisionId: "dec_42",
          formValue: { selected_options: ["opt_canary", "opt_full"], custom_text: "Monitor error rate" },
        },
      },
      timestamp: Date.now(),
    });
    expect(ownerCb.status).toBe("action_handled");

    // Owner slash /decision dismiss works too
    const ownerDismiss = await gateway.handleInbound({
      channelId: "feishu",
      idempotencyKey: "msg_owner_dismiss",
      conversationKey: "chat-dec",
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: "/decision dismiss dec_43 not needed",
      attachments: [],
      timestamp: Date.now(),
    });
    expect(ownerDismiss.status).toBe("action_handled");

    expect(resolvedCalls).toEqual([
      {
        decisionId: "dec_42",
        action: "answer",
        selectedOptionIds: ["opt_canary", "opt_full"],
        customText: "Monitor error rate",
        reason: undefined,
        resolvedBy: "feishu:owner-1",
      },
      {
        decisionId: "dec_43",
        action: "dismiss",
        selectedOptionIds: undefined,
        customText: undefined,
        reason: "not needed",
        resolvedBy: "feishu:owner-1",
      },
    ]);
  });

  it("tracks pushed approval & decision cards and patches them in-place for all resolution outcomes (including race protection)", async () => {
    const adapter = new InMemoryAdapter("feishu", {
      streamingEdit: true,
      richCards: true,
      interactiveButtons: true,
      threads: true,
      attachments: true,
      recall: true,
      maxMessageBytes: 24_000,
    });
    const gateway = new ChannelGateway({
      claimIdempotency: () => false,
      resolveOrCreateSession: async () => ({ sessionId: "s1", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "applied" }),
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);

    const outcomes: Array<{
      id: string;
      decision: "allow_once" | "allow_session" | "allow_tree" | "reject" | "timeout";
      reason?: string;
      resolvedBy?: string;
      expectedToken: string;
    }> = [
      { id: "appr_once", decision: "allow_once", resolvedBy: "web:owner", expectedToken: "allow_once" },
      { id: "appr_sess", decision: "allow_session", resolvedBy: "ios:owner", expectedToken: "allow_session" },
      { id: "appr_tree", decision: "allow_tree", resolvedBy: "desktop:owner", expectedToken: "allow_tree" },
      { id: "appr_rej", decision: "reject", resolvedBy: "web:owner", expectedToken: "reject" },
      {
        id: "appr_to",
        decision: "reject",
        reason: "timeout",
        resolvedBy: "system:timeout",
        expectedToken: "timeout",
      },
    ];

    for (const item of outcomes) {
      const card = buildApprovalCard("conv-1", {
        approvalId: item.id,
        sessionId: "sess-1",
        runId: "run-1",
        generation: 1,
        source: "hub_controlled_tool",
        level: "L2",
        toolName: "shell_exec",
        summary: `Run ${item.id}`,
        createdAt: Date.now(),
      });
      const sent = await gateway.send("feishu", {
        ...card,
        channelMeta: { approvalCard: { approvalId: item.id, toolName: "shell_exec", summary: `Run ${item.id}` } },
      });
      expect(gateway.getTrackedInteractiveCards("approval", item.id)).toHaveLength(1);

      const patchedCount = await gateway.patchApprovalCardResolved({
        approvalId: item.id,
        decision: item.decision,
        reason: item.reason,
        resolvedBy: item.resolvedBy,
      });
      expect(patchedCount).toBe(1);
      expect(gateway.getTrackedInteractiveCards("approval", item.id)).toHaveLength(0);

      const lastSent = adapter.sent.at(-1)!;
      expect(lastSent.editMessageId).toBe(sent[0]!.externalMessageId);
      expect(lastSent.isFinal).toBe(true);
      expect(lastSent.actions).toBeUndefined();
      expect(lastSent.markdown).toContain(item.expectedToken);
      expect(lastSent.markdown).toContain("shell_exec");
    }

    // Decision card tracking & in-place resolved patch
    const decCard = buildDecisionCard("conv-1", {
      id: "dec_patch_1",
      title: "DB Engine",
      contextMd: "Pick storage",
      question: "Which engine?",
      options: [
        { id: "sqlite", label: "SQLite WAL", recommended: true },
        { id: "pg", label: "Postgres" },
      ],
      multiSelect: false,
      allowCustomText: false,
    });
    const sentDec = await gateway.send("feishu", decCard);
    const patchedDec = await gateway.patchDecisionCardResolved({
      decisionId: "dec_patch_1",
      status: "answered",
      selectedOptionIds: ["sqlite"],
      answeredBy: "web:owner",
    });
    expect(patchedDec).toBe(1);
    const lastDec = adapter.sent.at(-1)!;
    expect(lastDec.editMessageId).toBe(sentDec[0]!.externalMessageId);
    expect(lastDec.isFinal).toBe(true);
    expect(lastDec.actions).toBeUndefined();
    expect(lastDec.markdown).toContain("SQLite WAL");
    expect(lastDec.markdown).toContain("web:owner");

    // Race protection: resolved BEFORE send() arrives delivers already-resolved card with zero buttons
    await gateway.patchApprovalCardResolved({
      approvalId: "appr_raced",
      decision: "allow_once",
      resolvedBy: "web:fast",
    });
    const racedCard = buildApprovalCard("conv-1", {
      approvalId: "appr_raced",
      sessionId: "sess-1",
      runId: "run-1",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      toolName: "git_push",
      summary: "Push branch",
      createdAt: Date.now(),
    });
    await gateway.send("feishu", racedCard);
    const sentRaced = adapter.sent.at(-1)!;
    expect(sentRaced.actions).toBeUndefined();
    expect(sentRaced.markdown).toContain("allow_once");

    // Helper exports buildResolvedApprovalCard & buildResolvedDecisionCard preserve isFinal on split edit chunk 0
    const directResolved = buildResolvedDecisionCard("conv-1", {
      decisionId: "dec_x",
      status: "dismissed",
      reason: "no longer needed",
    });
    expect(directResolved.isFinal).toBe(true);
    expect(directResolved.markdown).toContain("Dismissed");

    const directAppr = buildResolvedApprovalCard("conv-1", {
      approvalId: "appr_x",
      decision: "timeout",
    });
    expect(directAppr.markdown).toContain("timeout");

    // Chunk 0 of a split final edit carries BOTH editMessageId and isFinal: true
    const splitFinal = adaptOutboundForCapabilities(
      {
        conversationKey: "conv-1",
        editMessageId: "om_stream_1",
        isFinal: true,
        markdown: `${"```ts\n"}${"const x = 1;\n".repeat(25)}${"```"}`,
      },
      {
        streamingEdit: true,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: true,
        recall: true,
        maxMessageBytes: 120,
      },
    );
    expect(splitFinal.length).toBeGreaterThan(1);
    expect(splitFinal[0]?.editMessageId).toBe("om_stream_1");
    expect(splitFinal[0]?.isFinal).toBe(true);
    expect(splitFinal[1]?.editMessageId).toBeUndefined();
    expect(splitFinal.at(-1)?.isFinal).toBe(true);
  });
});
