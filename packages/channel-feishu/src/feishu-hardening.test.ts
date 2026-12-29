import { ChannelGateway, type ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  buildFeishuCard20,
  createLarkSdkTransport,
  FeishuChannelAdapter,
  MAX_INBOUND_FILE_BYTES,
  type FeishuRawMessageEvent,
  type FeishuTransport,
  type LarkSdkClientLike,
} from "./index.js";

describe("@nous/channel-feishu P1 hardening", () => {
  it("enforces streaming byte cap inside createLarkSdkTransport.downloadResource for both image and file", async () => {
    const fakeClient: LarkSdkClientLike = {
      im: {
        message: {
          reply: async () => ({ code: 0, data: { message_id: "om_1" } }),
          create: async () => ({ code: 0, data: { message_id: "om_1" } }),
          patch: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        image: {
          create: async () => ({ code: 0, data: { image_key: "img_1" } }),
        },
        messageResource: {
          get: async () => ({
            getReadableStream: () =>
              (async function* () {
                yield Buffer.alloc(600, 0x41);
                yield Buffer.alloc(600, 0x42);
              })(),
          }),
        },
      },
    };

    const transport = createLarkSdkTransport({
      appId: "app_test",
      appSecret: "sec_test",
      client: fakeClient,
    });

    await expect(
      transport.downloadResource!({
        messageId: "om_1",
        fileKey: "file_huge",
        type: "file",
        maxBytes: 1000,
      }),
    ).rejects.toThrow(/exceeds maximum size cap of 1000 bytes/);

    // Within cap succeeds
    const okRes = await transport.downloadResource!({
      messageId: "om_1",
      fileKey: "file_ok",
      type: "file",
      maxBytes: 2000,
    });
    expect(okRes.data.byteLength).toBe(1200);
  });

  it("isolates artifactBridge.download errors with graceful fallback and delivers artifactIds on terminal isFinal edits", async () => {
    const sentImages: Buffer[] = [];
    const sentCards: string[] = [];
    const patchedCards: string[] = [];
    let onMsg: ((evt: FeishuRawMessageEvent) => Promise<void>) | undefined;

    const transport: FeishuTransport = {
      async start(h) {
        onMsg = h.onMessage;
      },
      async stop() {},
      async sendInteractiveCard(p) {
        sentCards.push(p.cardJson);
        return { messageId: "om_card_1" };
      },
      async patchInteractiveCard(p) {
        patchedCards.push(p.cardJson);
      },
      async deleteMessage() {},
      async sendImageBuffer(p) {
        sentImages.push(p.data);
        return { messageId: "om_img_1" };
      },
      async downloadResource({ fileKey }) {
        if (fileKey === "oversized_file") {
          throw new Error(`Feishu resource exceeds maximum size cap of ${MAX_INBOUND_FILE_BYTES} bytes`);
        }
        return { data: Buffer.from("ok"), mimeType: "application/octet-stream" };
      },
    };

    const artifactBridge: ArtifactBridge = {
      async upload() {
        return { artifactId: "art_up", mimeType: "application/octet-stream", byteSize: 2 };
      },
      async download(id) {
        if (id === "art_missing") throw new Error("404 artifact missing");
        return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: "image/png" };
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport,
      artifactBridge,
      patchThrottleMs: 0,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Fresh send with one broken artifact + one valid image -> delivers valid image AND card without throwing
    await adapter.send({
      conversationKey: "oc_chat",
      markdown: "Initial card",
      artifactIds: ["art_missing", "art_ok_1"],
    });
    expect(sentImages).toHaveLength(1);
    expect(sentCards).toHaveLength(1);

    // 2. Non-final edit does NOT send artifacts; terminal isFinal edit DOES deliver artifactIds
    await adapter.send({
      conversationKey: "oc_chat",
      editMessageId: "om_card_1",
      markdown: "Streaming...",
      isFinal: false,
      artifactIds: ["art_ok_2"],
    });
    expect(sentImages).toHaveLength(1);

    await adapter.send({
      conversationKey: "oc_chat",
      editMessageId: "om_card_1",
      markdown: "Completed!",
      isFinal: true,
      artifactIds: ["art_missing", "art_ok_2"],
    });
    expect(patchedCards).toHaveLength(2);
    expect(sentImages).toHaveLength(2);

    // 3. Oversized inbound file gracefully records skipped note
    await onMsg!({
      messageId: "om_f1",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "file",
      contentJson: JSON.stringify({ file_key: "oversized_file", file_name: "dump.bin" }),
    });
    expect(received[0]?.text).toContain("skipped oversized attachment");
    expect(received[0]?.attachments).toHaveLength(0);

    await adapter.stop();
  });

  it("awaits in-flight intermediate PATCH before terminal Card 2.0 PATCH so final answer is never overwritten", async () => {
    const patchLog: string[] = [];
    let releaseFirstPatch: (() => void) | null = null;
    let patchCallCount = 0;

    const transport: FeishuTransport = {
      async start() {},
      async stop() {},
      async sendInteractiveCard() {
        return { messageId: "om_card_race" };
      },
      async patchInteractiveCard({ cardJson }) {
        patchCallCount += 1;
        const idx = patchCallCount;
        if (idx === 1) {
          patchLog.push("start:intermediate");
          await new Promise<void>((resolve) => {
            releaseFirstPatch = resolve;
          });
          patchLog.push(`finish:intermediate:${JSON.parse(cardJson).body.elements[0].content}`);
          return;
        }
        patchLog.push(`start+finish:terminal:${JSON.parse(cardJson).body.elements[0].content}`);
      },
      async deleteMessage() {},
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport,
      patchThrottleMs: 500,
    });
    await adapter.start(async () => undefined);

    // Kick off slow intermediate PATCH (stays in-flight)
    const intermediatePromise = adapter.send({
      conversationKey: "oc_chat",
      editMessageId: "om_card_race",
      markdown: "Streaming draft...",
      isFinal: false,
    });

    // Immediately fire terminal PATCH while intermediate is still in-flight
    const terminalPromise = adapter.send({
      conversationKey: "oc_chat",
      editMessageId: "om_card_race",
      markdown: "Final verified answer",
      isFinal: true,
    });

    // Give microtasks a tick — terminal PATCH MUST NOT have started yet!
    await new Promise((r) => setTimeout(r, 20));
    expect(patchLog).toEqual(["start:intermediate"]);

    // Release slow intermediate PATCH -> terminal PATCH runs strictly AFTER it completes!
    releaseFirstPatch!();
    await Promise.all([intermediatePromise, terminalPromise]);

    expect(patchLog).toEqual([
      "start:intermediate",
      "finish:intermediate:Streaming draft...",
      "start+finish:terminal:Final verified answer",
    ]);
    expect(adapter.trackedStreamingPatchCount).toBe(0);
    await adapter.stop();
  });

  it("returns warning 'Unauthorized' toast for non-owner card clicks, preserves threadKey in card callbacks, and retries 429/99991400 with Retry-After", async () => {
    let capturedDispatcher: { invoke: (payload: Record<string, unknown>) => Promise<unknown> } | null = null;
    const sleeps: number[] = [];
    let createCalls = 0;

    const fakeClient: LarkSdkClientLike = {
      im: {
        message: {
          reply: async () => ({ code: 0, data: { message_id: "om_r" } }),
          create: async () => {
            createCalls += 1;
            if (createCalls === 1) {
              return { code: 99991400, msg: "rate limit" };
            }
            if (createCalls === 2) {
              const err = Object.assign(new Error("HTTP 429 Too Many Requests"), {
                response: { status: 429, headers: { "retry-after": "2" } },
              });
              throw err;
            }
            return { code: 0, data: { message_id: "om_after_retry" } };
          },
          patch: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        image: {
          create: async () => ({ code: 0, data: { image_key: "img_1" } }),
        },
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
      appId: "cli_test",
      appSecret: "sec_test",
      client: fakeClient,
      maxRateLimitRetries: 3,
      rateLimitBaseDelayMs: 120,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      wsClientFactory: () => ({
        async start({ eventDispatcher }) {
          capturedDispatcher = eventDispatcher as unknown as {
            invoke: (payload: Record<string, unknown>) => Promise<unknown>;
          };
        },
        close() {},
      }),
    });

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport,
    });

    const seenIds = new Set<string>();
    const resolvedApprovals: Array<{ approvalId: string; decision: string }> = [];
    const gateway = new ChannelGateway({
      claimIdempotency: (ch, key) => {
        const k = `${ch}:${key}`;
        if (seenIds.has(k)) return true;
        seenIds.add(k);
        return false;
      },
      resolveOrCreateSession: async () => ({ sessionId: "sess_feishu", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async ({ approvalId, decision }) => {
        resolvedApprovals.push({ approvalId, decision });
      },
      reviewSkillDraft: async () => ({ status: "ok" }),
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);
    await gateway.startAll();

    // 1. 99991400 + HTTP 429 Retry-After backoff succeeds on 3rd attempt
    const cardResp = await adapter.send({
      conversationKey: "oc_chat",
      threadKey: "omt_topic_77",
      markdown: "Approve deploy?",
      actions: [
        {
          id: "approve_once:a77",
          label: "Allow Once",
          style: "primary",
          payload: { kind: "approval", approvalId: "a77", sessionId: "sess_feishu", decision: "allow_once" },
        },
      ],
    });
    expect(cardResp.externalMessageId).toBe("om_after_retry");
    expect(createCalls).toBe(3);
    expect(sleeps).toEqual([120, 2000]);

    // 2. buildFeishuCard20 embeds threadKey inside button callback value
    const builtCard = buildFeishuCard20({
      conversationKey: "oc_chat",
      threadKey: "omt_topic_77",
      markdown: "Approve deploy?",
      actions: [
        {
          id: "approve_once:a77",
          label: "Allow Once",
          style: "primary",
          payload: { kind: "approval", approvalId: "a77", sessionId: "sess_feishu", decision: "allow_once" },
        },
      ],
    });
    const colSet = builtCard.body.elements.find((e) => e.tag === "column_set") as {
      columns: Array<{ elements: Array<{ behaviors: Array<{ value: Record<string, unknown> }> }> }>;
    };
    const btnValue = colSet.columns[0]!.elements[0]!.behaviors[0]!.value;
    expect(btnValue.threadKey).toBe("omt_topic_77");

    // 3. Non-owner click returns warning "Unauthorized" toast (NOT "Action received")
    const guestToast = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "cb_guest_unauth",
        operator: { open_id: "ou_stranger" },
        context: { open_chat_id: "oc_chat", open_message_id: "om_card_77" },
        action: { value: btnValue },
      },
    });
    expect(guestToast).toEqual({ toast: { type: "warning", content: "Unauthorized" } });
    expect(resolvedApprovals).toHaveLength(0);

    // 4. Owner click returns "Action received" and duplicate click returns "Action already processed"
    const ownerToast = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "cb_owner_ok",
        operator: { open_id: "ou_owner" },
        context: { open_chat_id: "oc_chat", open_message_id: "om_card_77" },
        action: { value: btnValue },
      },
    });
    expect(ownerToast).toEqual({ toast: { type: "info", content: "Action received" } });
    expect(resolvedApprovals).toEqual([{ approvalId: "a77", decision: "allow_once" }]);

    const dupToast = await capturedDispatcher!.invoke({
      schema: "2.0",
      header: { event_type: "card.action.trigger" },
      event: {
        token: "cb_owner_ok",
        operator: { open_id: "ou_owner" },
        context: { open_chat_id: "oc_chat", open_message_id: "om_card_77" },
        action: { value: btnValue },
      },
    });
    expect(dupToast).toEqual({ toast: { type: "info", content: "Action already processed" } });

    await gateway.stopAll();
  });

  it("skips pre-auth media downloads for non-owners in ignore mode and deduplicates retried messageIds inside mediaDebounceMs", async () => {
    let onMsg: ((evt: FeishuRawMessageEvent) => Promise<void>) | undefined;
    let downloadCalls = 0;
    let uploadCalls = 0;

    const transport: FeishuTransport = {
      async start(h) {
        onMsg = h.onMessage;
      },
      async stop() {},
      async sendInteractiveCard() {
        return { messageId: "om_1" };
      },
      async patchInteractiveCard() {},
      async deleteMessage() {},
      async downloadResource({ fileKey }) {
        downloadCalls += 1;
        return { data: Buffer.from(`img-${fileKey}`), mimeType: "image/png" };
      },
    };

    const artifactBridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        uploadCalls += 1;
        return { artifactId: `art_${uploadCalls}`, mimeType, byteSize: data.byteLength };
      },
      async download() {
        return { data: Buffer.alloc(0), mimeType: "image/png" };
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      nonOwnerMode: "ignore",
      transport,
      artifactBridge,
      mediaDebounceMs: 80,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Non-owner image/file/post in ignore mode -> ZERO downloads and ZERO uploads!
    await onMsg!({
      messageId: "om_guest_img",
      chatId: "oc_chat",
      senderOpenId: "ou_guest",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_guest_dos" }),
    });
    await onMsg!({
      messageId: "om_guest_file",
      chatId: "oc_chat",
      senderOpenId: "ou_guest",
      messageType: "file",
      contentJson: JSON.stringify({ file_key: "file_guest_dos", file_name: "huge.zip" }),
    });
    expect(downloadCalls).toBe(0);
    expect(uploadCalls).toBe(0);

    // 2. Owner image retried within 80ms debounce window -> deduplicated, single attachment, clean key!
    await onMsg!({
      messageId: "om_img_dup_1",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_real_1" }),
    });
    // Retry of the EXACT same messageId within debounce window
    await onMsg!({
      messageId: "om_img_dup_1",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_real_1" }),
    });
    await onMsg!({
      messageId: "om_txt_after_1",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "Explain this" }),
    });

    const merged = received.find((e) => e.text === "Explain this");
    expect(merged).toBeDefined();
    expect(downloadCalls).toBe(1);
    expect(uploadCalls).toBe(1);
    expect(merged?.attachments).toHaveLength(1);
    expect(merged?.idempotencyKey).toBe("om_img_dup_1+om_txt_after_1");
    expect(merged?.channelMeta?.sourceMessageIds).toEqual(["om_img_dup_1", "om_txt_after_1"]);

    // 3. Late retry of om_img_dup_1 after flush is also dropped cleanly
    await onMsg!({
      messageId: "om_img_dup_1",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_real_1" }),
    });
    expect(downloadCalls).toBe(1);

    await adapter.stop();
  });
});
