import { verifyChannelAdapterContract } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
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
});
