import {
  buildBrowserTakeoverCard,
  parseBrowserTakeoverChannelCommand,
  verifyChannelAdapterContract,
} from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  buildInlineKeyboard,
  decodeCompactTelegramCallback,
  encodeCompactTelegramCallback,
  isTelegramPublicHttpUrl,
  TelegramChannelAdapter,
  type TelegramButtonSpec,
  type TelegramRawCallback,
  type TelegramRawMessage,
  type TelegramTransport,
} from "./index.js";

function createMockTelegramTransport() {
  let msgHandler: ((evt: TelegramRawMessage) => Promise<void>) | null = null;
  let cbHandler: ((evt: TelegramRawCallback) => Promise<void>) | null = null;
  const sent: Array<{ chatId: string; threadId?: string; text: string; buttons?: TelegramButtonSpec[][] }> = [];
  const deleted: Array<{ chatId: string; messageId: string }> = [];

  const transport: TelegramTransport = {
    async start(handlers) {
      msgHandler = handlers.onMessage;
      cbHandler = handlers.onCallback;
    },
    async stop() {
      msgHandler = null;
      cbHandler = null;
    },
    async sendMessage(params) {
      sent.push(params);
      return { messageId: `${params.chatId}:${sent.length}` };
    },
    async editMessage() {
      // no-op in mock
    },
    async deleteMessage(params) {
      deleted.push(params);
    },
  };

  return {
    transport,
    sent,
    deleted,
    emitMessage: (evt: TelegramRawMessage) => msgHandler!(evt),
    emitCallback: (evt: TelegramRawCallback) => cbHandler!(evt),
  };
}

describe("@nous/channel-telegram", () => {
  it("passes the @nous/channel-sdk offline contract suite", async () => {
    const res = await verifyChannelAdapterContract(() => {
      const mock = createMockTelegramTransport();
      const adapter = new TelegramChannelAdapter({
        ownerUserIds: ["10001"],
        transport: mock.transport,
      });
      return {
        adapter,
        emitOwnerInbound: (o) =>
          mock.emitMessage({
            messageId: o.idempotencyKey,
            chatId: o.conversationKey,
            threadId: o.threadKey,
            fromUserId: "10001",
            fromName: "owner",
            text: o.text,
          }),
        emitNonOwnerInbound: (o) =>
          mock.emitMessage({
            messageId: o.idempotencyKey,
            chatId: o.conversationKey,
            fromUserId: "99999",
            fromName: "guest",
            text: o.text,
          }),
        getSentOutbound: () => mock.sent,
      };
    });

    expect(res.adapterId).toBe("telegram");
    expect(res.inboundVerified).toBe(2);
    expect(res.recallVerified).toBe(true);
  });

  it("compacts large approval payloads under Telegram's 64-byte callback_data limit and resolves callback round-trip", async () => {
    const mock = createMockTelegramTransport();
    const adapter = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: mock.transport,
    });

    const inbound: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      inbound.push(env);
    });

    await adapter.send({
      conversationKey: "-100123456",
      threadKey: "42",
      markdown: "Approve L2 operation?",
      actions: [
        {
          id: "approve_once:appr-very-long-identifier-1234567890",
          label: "Allow Once",
          style: "primary",
          payload: {
            kind: "approval",
            approvalId: "appr-very-long-identifier-1234567890",
            sessionId: "sess_very_long_session_id_abcdef",
            decision: "allow_once",
          },
        },
      ],
    });

    const cbData = mock.sent[0]?.buttons?.[0]?.[0]?.callbackData ?? "";
    expect(Buffer.byteLength(cbData, "utf-8")).toBeLessThanOrEqual(64);

    await mock.emitCallback({
      callbackQueryId: "cq_1",
      chatId: "-100123456",
      threadId: "42",
      fromUserId: "10001",
      fromName: "owner",
      data: cbData,
    });

    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.sender.isOwner).toBe(true);
    expect(inbound[0]?.threadKey).toBe("42");
    expect(inbound[0]?.actionCallback?.payload.approvalId).toBe(
      "appr-very-long-identifier-1234567890",
    );
    await adapter.stop();
  });

  it("P1-3: encodes approval and skill_draft buttons as <=64B restart-safe callback_data and expires fallback custom callbacks by TTL", async () => {
    const mock1 = createMockTelegramTransport();
    const adapter1 = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: mock1.transport,
      callbackTtlMs: 60,
    });
    await adapter1.start(async () => undefined);

    await adapter1.send({
      conversationKey: "-100999",
      threadKey: "7",
      markdown: "Approve L2 tool call?",
      actions: [
        {
          id: "approve_once:appr_a1b2c3d4e5f6",
          label: "Allow Once",
          style: "primary",
          payload: {
            kind: "approval",
            approvalId: "appr_a1b2c3d4e5f6",
            sessionId: "sess_112233445566",
            decision: "allow_once",
          },
        },
        {
          id: "draft_approve:draft_9988776655",
          label: "Approve Draft",
          style: "default",
          payload: {
            kind: "skill_draft",
            action: "approve",
            draftId: "draft_9988776655",
          },
        },
      ],
    });

    const apprData = mock1.sent[0]?.buttons?.[0]?.[0]?.callbackData ?? "";
    const draftData = mock1.sent[0]?.buttons?.[0]?.[1]?.callbackData ?? "";
    expect(apprData).toBe("a:o:appr_a1b2c3d4e5f6:sess_112233445566");
    expect(draftData).toBe("d:a:draft_9988776655");
    expect(Buffer.byteLength(apprData, "utf-8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(draftData, "utf-8")).toBeLessThanOrEqual(64);
    await adapter1.stop();

    // Simulate Hub restart: brand-new TelegramChannelAdapter with empty in-memory map!
    const mock2 = createMockTelegramTransport();
    const adapter2 = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: mock2.transport,
      callbackTtlMs: 60,
    });
    const receivedAfterRestart: InboundEnvelope[] = [];
    await adapter2.start(async (env) => {
      receivedAfterRestart.push(env);
    });

    await mock2.emitCallback({
      callbackQueryId: "cq_restart_1",
      chatId: "-100999",
      threadId: "7",
      fromUserId: "10001",
      fromName: "owner",
      data: apprData,
    });
    await mock2.emitCallback({
      callbackQueryId: "cq_restart_2",
      chatId: "-100999",
      threadId: "7",
      fromUserId: "10001",
      fromName: "owner",
      data: draftData,
    });

    expect(receivedAfterRestart).toHaveLength(2);
    expect(receivedAfterRestart[0]?.actionCallback?.payload).toEqual({
      kind: "approval",
      approvalId: "appr_a1b2c3d4e5f6",
      sessionId: "sess_112233445566",
      decision: "allow_once",
    });
    expect(receivedAfterRestart[1]?.actionCallback?.payload).toEqual({
      kind: "skill_draft",
      action: "approve",
      draftId: "draft_9988776655",
    });

    // Fallback arbitrary custom action respects TTL eviction
    await adapter2.send({
      conversationKey: "-100999",
      markdown: "Custom action",
      actions: [
        {
          id: "custom:1",
          label: "Custom",
          style: "default",
          payload: { kind: "custom_ephemeral", extra: "x".repeat(80) },
        },
      ],
    });
    const customToken = mock2.sent[0]?.buttons?.[0]?.[0]?.callbackData ?? "";
    expect(customToken.startsWith("cb_")).toBe(true);
    await new Promise((r) => setTimeout(r, 85));
    await mock2.emitCallback({
      callbackQueryId: "cq_expired",
      chatId: "-100999",
      fromUserId: "10001",
      fromName: "owner",
      data: customToken,
    });
    // Expired token is silently dropped
    expect(receivedAfterRestart).toHaveLength(2);

    await adapter2.stop();
  });

  it("validates public HTTP(S) URLs strictly via isTelegramPublicHttpUrl", () => {
    // Public HTTP(S) URLs -> true
    expect(isTelegramPublicHttpUrl("https://hub.example.com/#/browser?takeover=tk_1")).toBe(true);
    expect(isTelegramPublicHttpUrl("http://203.0.113.10:4096/#/browser")).toBe(true);
    expect(isTelegramPublicHttpUrl("https://my-mac.tail1234.ts.net/#/browser")).toBe(true);
    expect(isTelegramPublicHttpUrl("http://172.15.0.1:4096")).toBe(true);
    expect(isTelegramPublicHttpUrl("http://172.32.0.1:4096")).toBe(true);
    expect(isTelegramPublicHttpUrl("http://[2001:db8::1]:4096/#/browser")).toBe(true);

    // Localhost, .localhost, .local, loopback, RFC1918, link-local, ULA, non-HTTP -> false
    const privateOrInvalid = [
      "http://localhost:4096/#/browser",
      "https://sub.localhost:4096/#/browser",
      "http://my-macbook.local:4096/#/browser",
      "http://127.0.0.1:4096/#/browser",
      "http://127.255.0.1:4096",
      "http://0.0.0.0:4096",
      "http://[::1]:4096/#/browser",
      "http://[::]:4096",
      "http://10.0.0.5:4096/#/browser",
      "http://192.168.1.42:4096/#/browser",
      "http://172.16.0.1:4096",
      "http://172.31.255.254:4096",
      "http://169.254.169.254/latest/meta-data",
      "http://[fc00::1]:4096",
      "http://[fd12:3456:789a::1]:4096",
      "http://[fe80::1]:4096",
      "http://[febf::1]:4096",
      "http://[::ffff:127.0.0.1]:4096",
      "http://[::ffff:192.168.1.10]:4096",
      "http://my-nas:4096",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://hub.example.com/file",
      "not-a-url",
      "",
    ];
    for (const url of privateOrInvalid) {
      expect(isTelegramPublicHttpUrl(url), `expected false for ${url}`).toBe(false);
    }
  });

  it("renders public URL as kb.url, degrades localhost/RFC1918 URLs to text fallback with zero URL button, and round-trips <=64B t:c:/t:x: callbacks across restarts", async () => {
    // 1. Direct compact callback encoding/decoding <= 64 bytes
    const completeCode = encodeCompactTelegramCallback({
      kind: "browser_takeover",
      decision: "complete",
      takeoverId: "tk_0195a7e2c3f4",
    });
    const cancelCode = encodeCompactTelegramCallback({
      kind: "browser_takeover",
      decision: "cancel",
      takeoverId: "tk_0195a7e2c3f4",
    });
    expect(completeCode).toBe("t:c:tk_0195a7e2c3f4");
    expect(cancelCode).toBe("t:x:tk_0195a7e2c3f4");
    expect(Buffer.byteLength(completeCode!, "utf-8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(cancelCode!, "utf-8")).toBeLessThanOrEqual(64);
    expect(decodeCompactTelegramCallback(completeCode!)).toEqual({
      actionId: "complete_takeover",
      payload: {
        kind: "browser_takeover",
        decision: "complete",
        takeoverId: "tk_0195a7e2c3f4",
      },
    });
    expect(decodeCompactTelegramCallback(cancelCode!)).toEqual({
      actionId: "cancel_takeover",
      payload: {
        kind: "browser_takeover",
        decision: "cancel",
        takeoverId: "tk_0195a7e2c3f4",
      },
    });

    // 2. Public URL -> emits kb.url button + 2 compact callback buttons
    const mock1 = createMockTelegramTransport();
    const adapter1 = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: mock1.transport,
    });
    await adapter1.start(async () => undefined);

    const publicCard = buildBrowserTakeoverCard(
      "-100777",
      {
        id: "tk_pub_1",
        reason: "SSO login required",
        nodeId: "node-1",
        profileId: "work-sso",
      },
      {
        takeoverUrl: "https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_pub_1",
        threadKey: "12",
      },
    );
    await adapter1.send(publicCard);

    const pubSent = mock1.sent[0]!;
    expect(pubSent.text).not.toContain("立即接管登录:");
    const pubButtonsFlat = (pubSent.buttons ?? []).flat();
    expect(pubButtonsFlat).toEqual([
      {
        text: "立即接管登录",
        url: "https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_pub_1",
      },
      { text: "我已完成，交还 Bot 继续", callbackData: "t:c:tk_pub_1" },
      { text: "取消接管", callbackData: "t:x:tk_pub_1" },
    ]);

    // Verify grammY InlineKeyboard emits a true URL button via kb.url
    const pubKb = buildInlineKeyboard(pubSent.buttons);
    expect(pubKb?.inline_keyboard.flat()).toEqual([
      {
        text: "立即接管登录",
        url: "https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_pub_1",
      },
      { text: "我已完成，交还 Bot 继续", callback_data: "t:c:tk_pub_1" },
      { text: "取消接管", callback_data: "t:x:tk_pub_1" },
    ]);

    // 3. Localhost & RFC1918 URLs -> zero URL button, readable text line appended
    for (const privateUrl of [
      "http://localhost:4096/#/browser?node=node-1&profile=work-sso&takeover=tk_priv_1",
      "http://192.168.1.25:4096/#/browser?node=node-1&profile=work-sso&takeover=tk_priv_1",
    ]) {
      const privCard = buildBrowserTakeoverCard(
        "-100777",
        {
          id: "tk_priv_1",
          reason: "Local LAN login",
          nodeId: "node-1",
          profileId: "work-sso",
        },
        { takeoverUrl: privateUrl },
      );
      await adapter1.send(privCard);
      const privSent = mock1.sent.at(-1)!;
      const privButtonsFlat = (privSent.buttons ?? []).flat();
      expect(privButtonsFlat.some((b) => Boolean(b.url))).toBe(false);
      expect(privButtonsFlat).toEqual([
        { text: "我已完成，交还 Bot 继续", callbackData: "t:c:tk_priv_1" },
        { text: "取消接管", callbackData: "t:x:tk_priv_1" },
      ]);
      expect(privSent.text).toContain(`立即接管登录: ${privateUrl}`);

      const privKb = buildInlineKeyboard(privSent.buttons);
      expect(privKb?.inline_keyboard.flat().some((b) => "url" in b)).toBe(false);
    }

    // 4. URL-only private action omits keyboard completely (buttons === undefined)
    await adapter1.send({
      conversationKey: "-100777",
      markdown: "Open locally",
      actions: [
        {
          id: "open_only",
          label: "打开本地控制台",
          style: "primary",
          url: "http://127.0.0.1:4096/#/browser",
          payload: {},
        },
      ],
    });
    expect(mock1.sent.at(-1)?.buttons).toBeUndefined();
    expect(mock1.sent.at(-1)?.text).toContain("打开本地控制台: http://127.0.0.1:4096/#/browser");

    await adapter1.stop();

    // 5. Simulate restart: brand-new TelegramChannelAdapter decodes t:c: and t:x: statelessly
    const mock2 = createMockTelegramTransport();
    const adapter2 = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: mock2.transport,
    });
    const received: InboundEnvelope[] = [];
    await adapter2.start(async (env) => {
      received.push(env);
    });

    await mock2.emitCallback({
      callbackQueryId: "cq_tk_c",
      chatId: "-100777",
      threadId: "12",
      fromUserId: "10001",
      fromName: "owner",
      data: "t:c:tk_pub_1",
    });
    await mock2.emitCallback({
      callbackQueryId: "cq_tk_x",
      chatId: "-100777",
      threadId: "12",
      fromUserId: "99999",
      fromName: "guest",
      data: "t:x:tk_pub_1",
    });

    expect(received).toHaveLength(2);
    expect(parseBrowserTakeoverChannelCommand(received[0]!)).toEqual({
      takeoverId: "tk_pub_1",
      decision: "complete",
    });
    // Non-owner rejected by strict owner guard!
    expect(parseBrowserTakeoverChannelCommand(received[1]!)).toBeNull();

    await adapter2.stop();
  });
});
