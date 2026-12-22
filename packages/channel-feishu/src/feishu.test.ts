import { verifyChannelAdapterContract, type ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  buildFeishuCard20,
  FeishuChannelAdapter,
  type FeishuRawCardActionEvent,
  type FeishuRawMessageEvent,
  type FeishuTransport,
} from "./index.js";

function createMockFeishuTransport() {
  let msgHandler: ((evt: FeishuRawMessageEvent) => Promise<void>) | null = null;
  let cardHandler: ((evt: FeishuRawCardActionEvent) => Promise<void>) | null = null;
  const sentCards: Array<{ chatId: string; replyToMessageId?: string; cardJson: string }> = [];
  const patchedCards: Array<{ messageId: string; cardJson: string }> = [];
  const deletedMessages: string[] = [];

  const transport: FeishuTransport = {
    async start(handlers) {
      msgHandler = handlers.onMessage;
      cardHandler = handlers.onCardAction;
    },
    async stop() {
      msgHandler = null;
      cardHandler = null;
    },
    async sendInteractiveCard(params) {
      sentCards.push(params);
      return { messageId: `om_out_${sentCards.length}` };
    },
    async patchInteractiveCard(params) {
      patchedCards.push(params);
    },
    async deleteMessage(messageId) {
      deletedMessages.push(messageId);
    },
    async downloadResource({ fileKey }) {
      return {
        data: Buffer.from(`png-bytes-${fileKey}`),
        mimeType: "image/png",
        filename: `${fileKey}.png`,
      };
    },
  };

  return {
    transport,
    sentCards,
    patchedCards,
    deletedMessages,
    emitMessage: (evt: FeishuRawMessageEvent) => msgHandler!(evt),
    emitCardAction: (evt: FeishuRawCardActionEvent) => cardHandler!(evt),
  };
}

describe("@nous/channel-feishu", () => {
  it("passes the @nous/channel-sdk offline contract suite", async () => {
    const res = await verifyChannelAdapterContract(() => {
      const mock = createMockFeishuTransport();
      const adapter = new FeishuChannelAdapter({
        ownerOpenIds: ["ou_owner_01"],
        transport: mock.transport,
      });

      return {
        adapter,
        emitOwnerInbound: (o) =>
          mock.emitMessage({
            messageId: o.idempotencyKey,
            chatId: o.conversationKey,
            threadId: o.threadKey,
            senderOpenId: "ou_owner_01",
            messageType: "text",
            contentJson: JSON.stringify({ text: o.text }),
          }),
        emitNonOwnerInbound: (o) =>
          mock.emitMessage({
            messageId: o.idempotencyKey,
            chatId: o.conversationKey,
            senderOpenId: "ou_guest_99",
            messageType: "text",
            contentJson: JSON.stringify({ text: o.text }),
          }),
        getSentOutbound: () => mock.sentCards,
      };
    });

    expect(res.adapterId).toBe("feishu");
    expect(res.inboundVerified).toBe(2);
    expect(res.outboundVerified).toBe(1);
    expect(res.recallVerified).toBe(true);
  });

  it("uploads inbound images to Artifact Store, renders Card 2.0 adaptive rows, and routes card callbacks", async () => {
    const mock = createMockFeishuTransport();
    const uploadedBlobs: Array<{ data: Buffer; mimeType: string }> = [];
    const bridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        uploadedBlobs.push({ data, mimeType });
        return { artifactId: `art_lark_${uploadedBlobs.length}`, mimeType, byteSize: data.byteLength };
      },
      async download() {
        return { data: Buffer.from("img"), mimeType: "image/png" };
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      artifactBridge: bridge,
      transport: mock.transport,
    });

    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // Inbound image -> stored in Hub Artifact Store, only artifactId in envelope
    await mock.emitMessage({
      messageId: "om_img_1",
      chatId: "oc_chat_1",
      rootId: "om_root_1",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_v3_abc" }),
    });
    expect(received[0]?.attachments).toEqual([
      { kind: "image", artifactId: "art_lark_1", mime: "image/png", filename: "img_v3_abc.png" },
    ]);
    expect(received[0]?.threadKey).toBe("om_root_1");

    // Card callback from non-owner carries isOwner=false
    await mock.emitCardAction({
      callbackId: "cb_1",
      chatId: "oc_chat_1",
      operatorOpenId: "ou_stranger",
      actionValue: { actionId: "approve_once:a1", kind: "approval", approvalId: "a1", decision: "allow_once" },
    });
    expect(received[1]?.sender.isOwner).toBe(false);
    expect(received[1]?.actionCallback?.actionId).toBe("approve_once:a1");

    // Card 2.0 splits 3 buttons into 2 adaptive rows (2 + 1)
    const card = buildFeishuCard20({
      conversationKey: "oc_chat_1",
      markdown: "Approve action?",
      actions: [
        { id: "a", label: "Allow Once", style: "primary", payload: {} },
        { id: "b", label: "Allow Session", style: "default", payload: {} },
        { id: "c", label: "Reject", style: "danger", payload: {} },
      ],
    });
    expect(card.schema).toBe("2.0");
    expect(card.body.elements.filter((e) => e.tag === "column_set")).toHaveLength(2);

    // Streaming edit uses patchInteractiveCard
    await adapter.send({
      conversationKey: "oc_chat_1",
      editMessageId: "om_existing",
      markdown: "Updated stream chunk",
    });
    expect(mock.patchedCards).toHaveLength(1);
    await adapter.stop();
  });
});
