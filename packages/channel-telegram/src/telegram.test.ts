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
});
