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

    // Card 2.0 splits 3 buttons into 2 adaptive rows (2 + 1) using flex_mode: "none"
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
    const colSets = card.body.elements.filter((e) => e.tag === "column_set");
    expect(colSets).toHaveLength(2);
    for (const cs of colSets) {
      expect(cs.flex_mode).toBe("none");
    }

    // Streaming edit uses patchInteractiveCard
    await adapter.send({
      conversationKey: "oc_chat_1",
      editMessageId: "om_existing",
      markdown: "Updated stream chunk",
    });
    expect(mock.patchedCards).toHaveLength(1);
    await adapter.stop();
  });

  it("enriches quoted messages, expands nested merge_forward messages, and suppresses bare NO_REPLY", async () => {
    const mock = createMockFeishuTransport();
    mock.transport.getMessageText = async (messageId) =>
      messageId === "om_parent_42" ? "Deploy v0.4.2 to staging?" : null;
    mock.transport.listMergeForwardMessages = async (messageId) => {
      if (messageId === "om_mf_root") {
        return [
          {
            messageId: "om_mf_1",
            chatId: "oc_chat_1",
            senderOpenId: "ou_alice",
            senderName: "Alice",
            messageType: "text",
            contentJson: JSON.stringify({ text: "Build failed on step 3" }),
          },
          {
            messageId: "om_mf_nested",
            chatId: "oc_chat_1",
            senderOpenId: "ou_bob",
            senderName: "Bob",
            messageType: "merge_forward",
            contentJson: "{}",
          },
        ];
      }
      if (messageId === "om_mf_nested") {
        return [
          {
            messageId: "om_mf_nested_1",
            chatId: "oc_chat_1",
            senderOpenId: "ou_carol",
            senderName: "Carol",
            messageType: "text",
            contentJson: JSON.stringify({ text: "Root cause: missing env var" }),
          },
        ];
      }
      return [];
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport: mock.transport,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Quoted reply
    await mock.emitMessage({
      messageId: "om_reply_1",
      chatId: "oc_chat_1",
      parentId: "om_parent_42",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "Yes, proceed now" }),
    });
    expect(received[0]?.text).toBe("[Quoted]: Deploy v0.4.2 to staging?\n\nYes, proceed now");

    // 2. Recursive merge_forward
    await mock.emitMessage({
      messageId: "om_mf_root",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "merge_forward",
      contentJson: "{}",
    });
    expect(received[1]?.text).toContain("[Merge Forward]");
    expect(received[1]?.text).toContain("Alice: Build failed on step 3");
    expect(received[1]?.text).toContain("Carol: Root cause: missing env var");

    // 3. Defense-in-depth NO_REPLY suppression
    const silentRes = await adapter.send({
      conversationKey: "oc_chat_1",
      markdown: "NO_REPLY",
    });
    expect(silentRes.externalMessageId).toBe("suppressed_no_reply");
    expect(mock.sentCards).toHaveLength(0);

    await adapter.stop();
  });

  it("debounces image+text into a single envelope and throttles rapid streaming card PATCHes", async () => {
    const mock = createMockFeishuTransport();
    const bridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        return { artifactId: "art_img_debounce", mimeType, byteSize: data.byteLength };
      },
      async download() {
        return { data: Buffer.from("img"), mimeType: "image/png" };
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      artifactBridge: bridge,
      transport: mock.transport,
      mediaDebounceMs: 80,
      patchThrottleMs: 100,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Image followed immediately by text -> merged into ONE envelope!
    await mock.emitMessage({
      messageId: "om_img_d1",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_k1" }),
    });
    expect(received).toHaveLength(0); // Buffered during micro-debounce window

    await mock.emitMessage({
      messageId: "om_txt_d2",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "Please explain this screenshot" }),
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("Please explain this screenshot");
    expect(received[0]?.attachments).toHaveLength(1);
    expect(received[0]?.attachments[0]?.artifactId).toBe("art_img_debounce");

    // 2. Orphan image with no follow-up text flushes automatically after debounce window
    await mock.emitMessage({
      messageId: "om_img_orphan",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_orphan" }),
    });
    await new Promise((r) => setTimeout(r, 130));
    expect(received).toHaveLength(2);
    expect(received[1]?.text).toBe("[image]");
    expect(received[1]?.attachments).toHaveLength(1);

    // 3. High-concurrency streaming deltas coalesced via throttle (10 sends -> 2 PATCHes: leading + trailing!)
    for (let i = 1; i <= 10; i += 1) {
      await adapter.send({
        conversationKey: "oc_chat_1",
        editMessageId: "om_stream_card",
        markdown: `Streaming chunk #${i}`,
      });
    }
    expect(mock.patchedCards).toHaveLength(1); // Only leading-edge dispatched immediately
    expect(mock.patchedCards[0]?.cardJson).toContain("Streaming chunk #1");

    await new Promise((r) => setTimeout(r, 140));
    expect(mock.patchedCards).toHaveLength(2); // Single coalesced trailing PATCH with latest text!
    expect(mock.patchedCards[1]?.cardJson).toContain("Streaming chunk #10");

    await adapter.stop();
  });
});
