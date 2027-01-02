import {
  buildBrowserTakeoverCard,
  buildDecisionCard,
  ChannelGateway,
  parseBrowserTakeoverChannelCommand,
  verifyChannelAdapterContract,
  type ArtifactBridge,
} from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  buildFeishuCard20,
  createLarkSdkTransport,
  extractInteractiveCardText,
  FeishuChannelAdapter,
  type FeishuRawCardActionEvent,
  type FeishuRawMessageEvent,
  type FeishuTransport,
  type LarkSdkClientLike,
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

  it("P0-2 & P1-3: replies to Feishu topics with om_root + reply_in_thread, implements sendImageBuffer + card toast + error checks, degrades failed media downloads, and evicts streamingPatches", async () => {
    // 1. Test FeishuChannelAdapter topic reply mapping (omt_ -> om_root + replyInThread=true)
    //    and graceful inbound image/file downloadResource degradation + streamingPatches eviction
    const replyCalls: Array<{ chatId: string; replyToMessageId?: string; replyInThread?: boolean }> = [];
    const imageCalls: Array<{ chatId: string; replyToMessageId?: string; replyInThread?: boolean }> = [];
    let msgHandler: ((evt: FeishuRawMessageEvent) => Promise<void>) | null = null;

    const bridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        return { artifactId: "art_ok", mimeType, byteSize: data.byteLength };
      },
      async download() {
        return { data: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };

    const customTransport: FeishuTransport = {
      async start(handlers) {
        msgHandler = handlers.onMessage;
      },
      async stop() {
        msgHandler = null;
      },
      async sendInteractiveCard(params) {
        replyCalls.push(params);
        return { messageId: `om_reply_${replyCalls.length}` };
      },
      async sendImageBuffer(params) {
        imageCalls.push(params);
        return { messageId: `om_img_out_${imageCalls.length}` };
      },
      async patchInteractiveCard() {
        // ok
      },
      async deleteMessage() {
        // ok
      },
      async downloadResource() {
        throw new Error("expired file_key 234001");
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      artifactBridge: bridge,
      transport: customTransport,
      patchThrottleMs: 100,
      patchStateTtlMs: 80,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // Topic message carrying threadId=omt_topic_1 + rootId=om_root_99 + messageId=om_msg_100
    await msgHandler!({
      messageId: "om_msg_100",
      chatId: "oc_group_1",
      threadId: "omt_topic_1",
      rootId: "om_root_99",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "Topic question" }),
    });
    expect(received[0]?.threadKey).toBe("omt_topic_1");

    // Outbound card & image reply MUST pass om_root_99 (NEVER omt_topic_1) + replyInThread=true!
    await adapter.send({
      conversationKey: "oc_group_1",
      threadKey: "omt_topic_1",
      markdown: "Here is the chart",
      artifactIds: ["art_chart_1"],
    });
    expect(imageCalls[0]).toMatchObject({
      chatId: "oc_group_1",
      replyToMessageId: "om_root_99",
      replyInThread: true,
    });
    expect(replyCalls[0]).toMatchObject({
      chatId: "oc_group_1",
      replyToMessageId: "om_root_99",
      replyInThread: true,
    });

    // Inbound image/file downloadResource failure MUST degrade gracefully without throwing
    await msgHandler!({
      messageId: "om_bad_img",
      chatId: "oc_group_1",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_expired" }),
    });
    await msgHandler!({
      messageId: "om_bad_file",
      chatId: "oc_group_1",
      senderOpenId: "ou_owner",
      messageType: "file",
      contentJson: JSON.stringify({ file_key: "file_expired", file_name: "report.pdf" }),
    });
    expect(received[1]?.text).toBe("[image: download failed]");
    expect(received[2]?.text).toBe("[file: report.pdf (download failed)]");

    // P1-3: streamingPatches evicts immediately on terminal PATCH (isFinal=true) and after idle TTL
    await adapter.send({
      conversationKey: "oc_group_1",
      editMessageId: "om_stream_1",
      markdown: "chunk 1",
    });
    expect(adapter.trackedStreamingPatchCount).toBe(1);
    await adapter.send({
      conversationKey: "oc_group_1",
      editMessageId: "om_stream_1",
      markdown: "final chunk",
      isFinal: true,
    });
    expect(adapter.trackedStreamingPatchCount).toBe(0);

    await adapter.send({
      conversationKey: "oc_group_1",
      editMessageId: "om_stream_ttl",
      markdown: "idle chunk",
    });
    expect(adapter.trackedStreamingPatchCount).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    expect(adapter.trackedStreamingPatchCount).toBe(0);
    await adapter.stop();

    // 2. Test production createLarkSdkTransport directly with injected mock SDK client & WS factory
    const sdkReplies: Array<Record<string, unknown>> = [];
    const sdkCreates: Array<Record<string, unknown>> = [];
    const sdkImages: Array<Record<string, unknown>> = [];
    let capturedDispatcher: { invoke: (payload: Record<string, unknown>) => Promise<unknown> } | null = null;
    let nextReplyCode = 0;

    const fakeLarkClient: LarkSdkClientLike = {
      im: {
        message: {
          async reply(payload) {
            sdkReplies.push(payload);
            return { code: nextReplyCode, msg: nextReplyCode ? "invalid message_id" : "ok", data: { message_id: "om_lark_reply" } };
          },
          async create(payload) {
            sdkCreates.push(payload);
            return { code: 0, data: { message_id: "om_lark_create" } };
          },
          async patch() {
            return { code: 0 };
          },
          async delete() {
            return { code: 0 };
          },
          async get() {
            return { code: 0, data: { items: [] } };
          },
        },
        image: {
          async create(payload) {
            sdkImages.push(payload);
            return { code: 0, image_key: "img_v3_uploaded_1" };
          },
        },
        messageResource: {
          async get() {
            return {
              async *getReadableStream() {
                yield Buffer.from("img");
              },
            };
          },
        },
      },
    };

    const sdkTransport = createLarkSdkTransport({
      appId: "cli_test",
      appSecret: "sec_test",
      client: fakeLarkClient,
      wsClientFactory: () => ({
        async start({ eventDispatcher }) {
          capturedDispatcher = eventDispatcher as unknown as {
            invoke: (payload: Record<string, unknown>) => Promise<unknown>;
          };
        },
        close() {
          // no-op
        },
      }),
    });

    const cardEvents: FeishuRawCardActionEvent[] = [];
    await sdkTransport.start({
      onMessage: async () => undefined,
      onCardAction: async (evt) => {
        cardEvents.push(evt);
      },
    });

    // Passing omt_... directly MUST fall back to im.message.create (NEVER im.message.reply!)
    await sdkTransport.sendInteractiveCard({
      chatId: "oc_chat_sdk",
      replyToMessageId: "omt_never_reply",
      replyInThread: true,
      cardJson: "{}",
    });
    expect(sdkReplies).toHaveLength(0);
    expect(sdkCreates).toHaveLength(1);

    // Passing valid om_... + replyInThread=true calls im.message.reply with reply_in_thread: true
    await sdkTransport.sendInteractiveCard({
      chatId: "oc_chat_sdk",
      replyToMessageId: "om_root_sdk",
      replyInThread: true,
      cardJson: "{}",
    });
    expect(sdkReplies[0]).toMatchObject({
      path: { message_id: "om_root_sdk" },
      data: { msg_type: "interactive", reply_in_thread: true },
    });

    // sendImageBuffer uploads via im.image.create and replies with msg_type: "image" + reply_in_thread: true
    expect(sdkTransport.sendImageBuffer).toBeTypeOf("function");
    await sdkTransport.sendImageBuffer!({
      chatId: "oc_chat_sdk",
      replyToMessageId: "om_root_sdk",
      replyInThread: true,
      data: Buffer.from("png-data"),
      mimeType: "image/png",
    });
    expect(sdkImages).toHaveLength(1);
    expect(sdkReplies[1]).toMatchObject({
      path: { message_id: "om_root_sdk" },
      data: {
        msg_type: "image",
        content: JSON.stringify({ image_key: "img_v3_uploaded_1" }),
        reply_in_thread: true,
      },
    });

    // card.action.trigger MUST return valid Card 2.0 toast response
    const cardResp = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "tok_cb_1",
        operator: { open_id: "ou_owner" },
        context: { open_chat_id: "oc_chat_sdk", open_message_id: "om_card_1" },
        action: { value: { actionId: "approve_once:a1", kind: "approval" } },
      },
    });
    expect(cardEvents).toHaveLength(1);
    expect(cardResp).toMatchObject({ toast: { type: "info" } });

    // Non-zero SDK response code MUST throw explicitly
    nextReplyCode = 230001;
    await expect(
      sdkTransport.sendInteractiveCard({
        chatId: "oc_chat_sdk",
        replyToMessageId: "om_root_sdk",
        cardJson: "{}",
      }),
    ).rejects.toThrow(/code 230001/);

    await sdkTransport.stop();
  });

  it("renders buildBrowserTakeoverCard as Feishu Card 2.0 with open_url button and 2 callback buttons (complete & cancel)", async () => {
    const takeoverCard = buildBrowserTakeoverCard(
      "oc_chat_takeover",
      {
        id: "tk_feishu_1",
        reason: "Need SSO MFA login",
        nodeId: "node-mac-1",
        profileId: "work-sso",
        botName: "ops-bot",
        hintUrl: "https://sso.example.com/login?token=SHOULD_STRIP",
      },
      {
        takeoverUrl:
          "https://hub.example.com/#/browser?node=node-mac-1&profile=work-sso&takeover=tk_feishu_1&api_token=SECRET",
        threadKey: "om_root_1",
        artifactIds: ["art_thumb_feishu"],
      },
    );

    const card = buildFeishuCard20(takeoverCard);
    expect(card.schema).toBe("2.0");

    // Extract all button elements across column_set rows
    const buttons: Array<Record<string, unknown>> = [];
    for (const el of card.body.elements) {
      if (el.tag === "column_set" && Array.isArray(el.columns)) {
        for (const col of el.columns as Array<Record<string, unknown>>) {
          if (Array.isArray(col.elements)) {
            for (const child of col.elements as Array<Record<string, unknown>>) {
              if (child.tag === "button") buttons.push(child);
            }
          }
        }
      }
    }

    expect(buttons).toHaveLength(3);

    // 1. Primary URL button emits Feishu Card 2.0 open_url behavior (no callback, no token)
    expect(buttons[0]).toMatchObject({
      tag: "button",
      type: "primary",
      text: { tag: "plain_text", content: "立即接管登录" },
      behaviors: [
        {
          type: "open_url",
          default_url:
            "https://hub.example.com/#/browser?node=node-mac-1&profile=work-sso&takeover=tk_feishu_1",
        },
      ],
    });

    // 2. Complete takeover button emits callback behavior
    expect(buttons[1]).toMatchObject({
      tag: "button",
      type: "primary",
      text: { tag: "plain_text", content: "我已完成，交还 Bot 继续" },
      behaviors: [
        {
          type: "callback",
          value: {
            actionId: "complete_takeover",
            kind: "browser_takeover",
            decision: "complete",
            takeoverId: "tk_feishu_1",
          },
        },
      ],
    });

    // 3. Cancel takeover button emits callback behavior
    expect(buttons[2]).toMatchObject({
      tag: "button",
      type: "danger",
      text: { tag: "plain_text", content: "取消接管" },
      behaviors: [
        {
          type: "callback",
          value: {
            actionId: "cancel_takeover",
            kind: "browser_takeover",
            decision: "cancel",
            takeoverId: "tk_feishu_1",
          },
        },
      ],
    });

    // 4. Verify callback round-trip through FeishuChannelAdapter + strict owner check
    const mock = createMockFeishuTransport();
    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport: mock.transport,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    await mock.emitCardAction({
      callbackId: "cb_tk_guest",
      chatId: "oc_chat_takeover",
      operatorOpenId: "ou_guest",
      actionValue: {
        actionId: "complete_takeover",
        kind: "browser_takeover",
        decision: "complete",
        takeoverId: "tk_feishu_1",
      },
    });
    await mock.emitCardAction({
      callbackId: "cb_tk_owner",
      chatId: "oc_chat_takeover",
      operatorOpenId: "ou_owner",
      actionValue: {
        actionId: "cancel_takeover",
        kind: "browser_takeover",
        decision: "cancel",
        takeoverId: "tk_feishu_1",
      },
    });

    expect(parseBrowserTakeoverChannelCommand(received[0]!)).toBeNull();
    expect(parseBrowserTakeoverChannelCommand(received[1]!)).toEqual({
      takeoverId: "tk_feishu_1",
      decision: "cancel",
    });

    await adapter.stop();
  });

  it("renders Card 2.0 decision cards (single-select, multi-select, customText, dismiss) and enforces owner-only form_value callbacks with Unauthorized toast", async () => {
    // 1. Single-select + allowCustomText: true -> direct buttons + custom input form + Dismiss button
    const singleCard = buildFeishuCard20(
      buildDecisionCard(
        "oc_dec_1",
        {
          id: "dec_single",
          title: "Release Gate",
          contextMd: "All CI shards are green.",
          question: "Ship to production?",
          options: [
            { id: "ship", label: "Ship Now", recommended: true },
            { id: "hold", label: "Hold" },
          ],
          multiSelect: false,
          allowCustomText: true,
        },
        { threadKey: "om_root_dec" },
      ),
    );
    expect(singleCard.schema).toBe("2.0");
    expect(singleCard.header?.title.content).toContain("Release Gate");
    expect(singleCard.header?.template).toBe("blue");
    const singleForm = singleCard.body.elements.find((e) => e.tag === "form") as
      | { elements?: Array<Record<string, unknown>> }
      | undefined;
    expect(singleForm).toBeDefined();
    expect(singleForm?.elements?.some((e) => e.tag === "input" && e.name === "custom_text")).toBe(true);
    expect(singleForm?.elements?.some((e) => e.tag === "multi_select_static")).toBe(false);

    // 2. Multi-select + allowCustomText: true -> form with multi_select_static + input + submit + Dismiss
    const multiCard = buildFeishuCard20(
      buildDecisionCard("oc_dec_1", {
        id: "dec_multi",
        title: "Target Environments",
        contextMd: "Select environments to deploy.",
        question: "Which clusters?",
        options: [
          { id: "us_east", label: "US East", recommended: true },
          { id: "eu_west", label: "EU West" },
          { id: "ap_sg", label: "AP Singapore" },
        ],
        multiSelect: true,
        allowCustomText: true,
      }),
    );
    const multiForm = multiCard.body.elements.find((e) => e.tag === "form") as
      | { elements?: Array<Record<string, unknown>> }
      | undefined;
    expect(multiForm?.elements?.some((e) => e.tag === "multi_select_static" && e.name === "selected_options")).toBe(true);
    expect(multiForm?.elements?.some((e) => e.tag === "input" && e.name === "custom_text")).toBe(true);
    expect(multiForm?.elements?.some((e) => e.tag === "button" && e.form_action_type === "submit")).toBe(true);

    // 3. Single-select + allowCustomText: false -> NO form, just direct buttons + Dismiss
    const simpleCard = buildFeishuCard20(
      buildDecisionCard("oc_dec_1", {
        id: "dec_simple",
        title: "Confirm",
        contextMd: null,
        question: "Continue?",
        options: [
          { id: "yes", label: "Yes", recommended: true },
          { id: "no", label: "No" },
        ],
        multiSelect: false,
        allowCustomText: false,
      }),
    );
    expect(simpleCard.body.elements.some((e) => e.tag === "form")).toBe(false);

    // 4. Live Lark SDK transport `card.action.trigger` with `form_value` + owner-only toast guard
    let capturedDispatcher: { invoke: (data: Record<string, unknown>) => Promise<unknown> } | null =
      null;
    const mockSdkClient: LarkSdkClientLike = {
      im: {
        message: {
          reply: async () => ({ code: 0, data: { message_id: "om_reply_dec" } }),
          create: async () => ({ code: 0, data: { message_id: "om_create_dec" } }),
          patch: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        image: { create: async () => ({ code: 0, data: { image_key: "img_1" } }) },
        messageResource: {
          get: async () => ({
            getReadableStream: () =>
              (async function* () {
                yield Buffer.from("ok");
              })(),
          }),
        },
      },
    };
    const transport = createLarkSdkTransport({
      appId: "cli_dec_test",
      appSecret: "sec_dec_test",
      client: mockSdkClient,
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          capturedDispatcher = eventDispatcher as unknown as {
            invoke: (data: Record<string, unknown>) => Promise<unknown>;
          };
        },
        close: () => undefined,
      }),
    });

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner_dec"],
      transport,
    });
    const resolvedDecisions: Array<{
      decisionId: string;
      action: string;
      selectedOptionIds?: string[];
      customText?: string;
    }> = [];
    const gateway = new ChannelGateway({
      claimIdempotency: () => false,
      resolveOrCreateSession: async () => ({ sessionId: "sess_dec", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "applied" }),
      resolveDecision: async (params) => {
        resolvedDecisions.push({
          decisionId: params.decisionId,
          action: params.action,
          selectedOptionIds: params.selectedOptionIds,
          customText: params.customText,
        });
        return { status: "answered" };
      },
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);
    await gateway.startAll();

    // Non-owner clicking decision form -> blocked with Unauthorized toast
    const nonOwnerToast = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "cb_dec_guest",
        operator: { open_id: "ou_stranger" },
        context: { open_chat_id: "oc_dec_1", open_message_id: "om_card_1" },
        action: {
          value: { actionId: "decision_submit:dec_multi", kind: "decision", action: "answer", decisionId: "dec_multi" },
          form_value: { selected_options: ["us_east"], custom_text: "hijack" },
        },
      },
    });
    expect(nonOwnerToast).toEqual({ toast: { type: "warning", content: "Unauthorized" } });
    expect(resolvedDecisions).toHaveLength(0);

    // Owner submitting multi-select + custom_text form_value -> accepted and forwarded cleanly
    const ownerToast = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "cb_dec_owner",
        operator: { open_id: "ou_owner_dec" },
        context: { open_chat_id: "oc_dec_1", open_message_id: "om_card_1" },
        action: {
          value: { actionId: "decision_submit:dec_multi", kind: "decision", action: "answer", decisionId: "dec_multi" },
          form_value: { selected_options: ["us_east", "ap_sg"], custom_text: "Start with canary" },
        },
      },
    });
    expect(ownerToast).toEqual({ toast: { type: "info", content: "Action received" } });
    expect(resolvedDecisions).toEqual([
      {
        decisionId: "dec_multi",
        action: "answer",
        selectedOptionIds: ["us_east", "ap_sg"],
        customText: "Start with canary",
      },
    ]);

    await gateway.stopAll();
  });

  it("parses inbound interactive cards cleanly (Card 1.0, Card 2.0, flattened inbound, safe URLs, bounded size, malformed fallback)", async () => {
    // 1. Card 1.0 JSON
    const card10 = JSON.stringify({
      config: { wide_screen_mode: true },
      header: {
        title: { tag: "plain_text", content: "CI Alert" },
      },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: "**Build failed** on `main`" },
          fields: [
            { is_short: true, text: { tag: "lark_md", content: "**Job**\nunit-tests" } },
          ],
        },
        {
          tag: "note",
          elements: [{ tag: "plain_text", content: "Triggered by push" }],
        },
        {
          tag: "action",
          actions: [
            { tag: "button", text: { tag: "plain_text", content: "View Logs" }, url: "https://ci.example.com/run/99" },
            { tag: "button", text: { tag: "plain_text", content: "Bad Link" }, url: "javascript:alert(1)" },
          ],
        },
      ],
    });
    const parsed10 = extractInteractiveCardText(card10);
    expect(parsed10).toContain("[Card: CI Alert]");
    expect(parsed10).toContain("**Build failed** on `main`");
    expect(parsed10).toContain("unit-tests");
    expect(parsed10).toContain("Triggered by push");
    expect(parsed10).toContain("View Logs (https://ci.example.com/run/99)");
    expect(parsed10).not.toContain("javascript:");

    // 2. Card 2.0 JSON
    const card20 = JSON.stringify({
      schema: "2.0",
      header: {
        title: { tag: "plain_text", content: "PR Review" },
        subtitle: { tag: "plain_text", content: "repo #128" },
      },
      body: {
        direction: "vertical",
        elements: [
          { tag: "markdown", content: "Summary of changes in `gateway.ts`" },
          {
            tag: "column_set",
            columns: [
              {
                tag: "column",
                elements: [{ tag: "plain_text", content: "Checks: 12/12 passed" }],
              },
            ],
          },
        ],
      },
    });
    const parsed20 = extractInteractiveCardText(card20);
    expect(parsed20).toContain("[Card: PR Review — repo #128]");
    expect(parsed20).toContain("Summary of changes in `gateway.ts`");
    expect(parsed20).toContain("Checks: 12/12 passed");

    // 3. Flattened inbound Feishu format with `a` hrefs
    const flattened = JSON.stringify({
      title: "Release Summary",
      elements: [
        [
          { tag: "text", text: "Published v1.4 —" },
          { tag: "a", text: "Release Notes", href: "https://github.com/org/repo/releases/v1.4" },
        ],
      ],
    });
    const parsedFlat = extractInteractiveCardText(flattened);
    expect(parsedFlat).toContain("[Card: Release Summary]");
    expect(parsedFlat).toContain("Release Notes (https://github.com/org/repo/releases/v1.4)");

    // 4. Malformed JSON & empty card gracefully fall back to "[interactive]"
    expect(extractInteractiveCardText("{not valid json")).toBe("[interactive]");
    expect(extractInteractiveCardText("{}")).toBe("[interactive]");

    // 5. Bounded truncation
    const huge = JSON.stringify({
      header: { title: { tag: "plain_text", content: "Huge" } },
      body: { elements: [{ tag: "markdown", content: "A".repeat(2000) }] },
    });
    const bounded = extractInteractiveCardText(huge, { maxChars: 120 });
    expect(bounded.length).toBeLessThanOrEqual(120);
    expect(bounded.endsWith("…")).toBe(true);

    // 6. End-to-end FeishuChannelAdapter inbound message -> envelope.text has parsed card content
    const mock = createMockFeishuTransport();
    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport: mock.transport,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });
    await mock.emitMessage({
      messageId: "om_inter_1",
      chatId: "oc_chat_inter",
      senderOpenId: "ou_owner",
      messageType: "interactive",
      contentJson: card20,
    });
    expect(received[0]?.text).toContain("[Card: PR Review — repo #128]");
    expect(received[0]?.text).toContain("Summary of changes in `gateway.ts`");
    await adapter.stop();
  });
});
