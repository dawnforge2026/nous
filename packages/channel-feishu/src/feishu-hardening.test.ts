import { ChannelGateway, type ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  buildFeishuCard20,
  createLarkSdkTransport,
  FeishuChannelAdapter,
  MAX_INBOUND_FILE_BYTES,
  sanitizeFeishuError,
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

  it("redacts appSecret, URL-encoded secrets, tenant_access_token, and Bearer tokens from transport errors and adapter/gateway lastError telemetry", async () => {
    const appSecret = "lark_sec/super+secret=42!";
    const encodedSecret = encodeURIComponent(appSecret);

    // 1. Direct sanitizeFeishuError checks (exact secret, URL-encoded secret, JSON/KV token fields, Bearer, Axios config stripping)
    const axiosLikeErr = Object.assign(
      new Error(
        `Request failed: app_secret=${appSecret} encoded=${encodedSecret} Authorization: Bearer t-g104secretTokenXYZ {"tenant_access_token":"t-jsonSecret999"}`,
      ),
      {
        status: 500,
        config: {
          headers: { Authorization: "Bearer t-g104secretTokenXYZ" },
          data: JSON.stringify({ app_id: "cli_1", app_secret: appSecret }),
        },
        cause: new Error(`inner failure app_secret="${appSecret}"`),
      },
    );
    const sanitized = sanitizeFeishuError(axiosLikeErr, appSecret) as Error & Record<string, unknown>;
    expect(sanitized.message).not.toContain(appSecret);
    expect(sanitized.message).not.toContain(encodedSecret);
    expect(sanitized.message).not.toContain("t-g104secretTokenXYZ");
    expect(sanitized.message).not.toContain("t-jsonSecret999");
    expect(sanitized.message).toContain("Bearer [REDACTED]");
    expect(sanitized.config).toBeUndefined();
    expect((sanitized.cause as Error).message).not.toContain(appSecret);

    // 2. All createLarkSdkTransport outbound/API methods redact appSecret & Bearer tokens
    const makeErr = (op: string) =>
      new Error(
        `${op} failed with app_secret=${appSecret} Bearer t-liveToken12345`,
        { cause: new Error(`cause ${encodedSecret}`) },
      );

    const fakeClient: LarkSdkClientLike = {
      im: {
        message: {
          reply: async () => {
            throw makeErr("reply");
          },
          create: async () => {
            throw makeErr("create");
          },
          patch: async () => {
            throw makeErr("patch");
          },
          delete: async () => {
            throw makeErr("delete");
          },
          get: async () => {
            throw makeErr("get");
          },
        },
        image: {
          create: async () => {
            throw makeErr("image.create");
          },
        },
        messageResource: {
          get: async () => {
            throw makeErr("resource.get");
          },
        },
      },
    };

    const transport = createLarkSdkTransport({
      appId: "cli_sec",
      appSecret,
      client: fakeClient,
      maxRateLimitRetries: 0,
      wsClientFactory: () => ({
        async start() {},
        close() {},
      }),
    });

    const transportOps: Array<() => Promise<unknown>> = [
      () => transport.sendInteractiveCard({ chatId: "oc_1", cardJson: "{}" }),
      () => transport.patchInteractiveCard({ messageId: "om_1", cardJson: "{}" }),
      () => transport.deleteMessage("om_1"),
      () =>
        transport.sendImageBuffer!({
          chatId: "oc_1",
          data: Buffer.from("png"),
          mimeType: "image/png",
        }),
      () => transport.downloadResource!({ messageId: "om_1", fileKey: "k1", type: "image" }),
      () => transport.getMessageText!("om_1"),
      () => transport.listMergeForwardMessages!("om_1"),
    ];

    for (const op of transportOps) {
      let thrown: Error | undefined;
      try {
        await op();
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).toBeDefined();
      expect(thrown?.message).not.toContain(appSecret);
      expect(thrown?.message).not.toContain("t-liveToken12345");
      expect(thrown?.message).toContain("[REDACTED]");
      const causeMsg =
        thrown?.cause instanceof Error ? thrown.cause.message : String(thrown?.cause ?? "");
      expect(causeMsg).not.toContain(encodedSecret);
    }

    // 3. FeishuChannelAdapter + ChannelGateway lastError telemetry never leaks appSecret
    const adapter = new FeishuChannelAdapter({
      id: "feishu-sec",
      appId: "cli_sec",
      appSecret,
      ownerOpenIds: ["ou_owner"],
      transport,
      patchThrottleMs: 0,
    });
    const gateway = new ChannelGateway({
      claimIdempotency: () => false,
      resolveOrCreateSession: async () => ({ sessionId: "s1", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "ok" }),
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);
    await gateway.startAll();

    await expect(
      gateway.send("feishu-sec", { conversationKey: "oc_1", markdown: "hello" }),
    ).rejects.toThrow(/\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(appSecret);
    expect(adapter.getHealthSnapshot().lastError).not.toContain("t-liveToken12345");
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(appSecret);

    await expect(
      gateway.send("feishu-sec", {
        conversationKey: "oc_1",
        editMessageId: "om_1",
        markdown: "patch",
        isFinal: true,
      }),
    ).rejects.toThrow(/\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(appSecret);
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(appSecret);

    await expect(adapter.recall("om_1")).rejects.toThrow(/\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(appSecret);

    await gateway.stopAll();
  });

  it("bounds streamingPatches to maxStreamingPatchEntries and clears timers on evicted entries", async () => {
    const patchedIds: string[] = [];
    const transport: FeishuTransport = {
      async start() {},
      async stop() {},
      async sendInteractiveCard() {
        return { messageId: "om_card" };
      },
      async patchInteractiveCard({ messageId }) {
        patchedIds.push(messageId);
      },
      async deleteMessage() {},
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      transport,
      patchThrottleMs: 120,
      patchStateTtlMs: 60_000,
      maxStreamingPatchEntries: 3,
    });
    await adapter.start(async () => undefined);

    // Create 3 active entries with trailing throttle timers pending
    for (let i = 1; i <= 3; i += 1) {
      await adapter.send({
        conversationKey: "oc_chat",
        editMessageId: `om_m${i}`,
        markdown: `first ${i}`,
      });
      await adapter.send({
        conversationKey: "oc_chat",
        editMessageId: `om_m${i}`,
        markdown: `pending ${i}`,
      });
    }
    expect(adapter.trackedStreamingPatchCount).toBe(3);

    // Inserting 2 more busy entries MUST evict oldest busy entries (om_m1, om_m2) and clear their pending timers
    for (const id of ["om_m4", "om_m5"]) {
      await adapter.send({
        conversationKey: "oc_chat",
        editMessageId: id,
        markdown: `first ${id}`,
      });
      await adapter.send({
        conversationKey: "oc_chat",
        editMessageId: id,
        markdown: `pending ${id}`,
      });
    }
    expect(adapter.trackedStreamingPatchCount).toBe(3);

    // Wait past patchThrottleMs -> evicted om_m1 and om_m2 pending trailing PATCHes MUST NOT fire!
    const countBeforeWait = patchedIds.length;
    await new Promise((r) => setTimeout(r, 170));
    const firedAfterWait = patchedIds.slice(countBeforeWait);
    expect(firedAfterWait).not.toContain("om_m1");
    expect(firedAfterWait).not.toContain("om_m2");
    expect(firedAfterWait.sort()).toEqual(["om_m3", "om_m4", "om_m5"]);
    expect(adapter.trackedStreamingPatchCount).toBeLessThanOrEqual(3);

    await adapter.stop();
  });

  it("gates getMessageText, listMergeForwardMessages, and downloadResource behind owner/policy checks for ignored non-owners", async () => {
    let onMsg: ((evt: FeishuRawMessageEvent) => Promise<void>) | undefined;
    let getMessageTextCalls = 0;
    let listMergeForwardCalls = 0;
    let downloadResourceCalls = 0;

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
      async getMessageText() {
        getMessageTextCalls += 1;
        return "Sensitive parent message";
      },
      async listMergeForwardMessages() {
        listMergeForwardCalls += 1;
        return [
          {
            messageId: "om_child_1",
            chatId: "oc_chat",
            senderOpenId: "ou_owner",
            messageType: "text",
            contentJson: JSON.stringify({ text: "Private forwarded item" }),
          },
        ];
      },
      async downloadResource() {
        downloadResourceCalls += 1;
        return { data: Buffer.from("img"), mimeType: "image/png" };
      },
    };

    const artifactBridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        return { artifactId: "art_1", mimeType, byteSize: data.byteLength };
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
      mediaDebounceMs: 0,
    });

    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Ignored non-owner replying to a parentId -> ZERO getMessageText calls
    await onMsg!({
      messageId: "om_guest_reply",
      chatId: "oc_chat",
      parentId: "om_parent_secret",
      senderOpenId: "ou_stranger",
      messageType: "text",
      contentJson: JSON.stringify({ text: "replying as guest" }),
    });

    // 2. Ignored non-owner sending merge_forward (even with parentId) -> ZERO listMergeForwardMessages & ZERO getMessageText calls
    await onMsg!({
      messageId: "om_guest_mf",
      chatId: "oc_chat",
      parentId: "om_parent_secret",
      senderOpenId: "ou_stranger",
      messageType: "merge_forward",
      contentJson: "{}",
    });

    // 3. Ignored non-owner sending image with parentId -> ZERO downloadResource & ZERO getMessageText calls
    await onMsg!({
      messageId: "om_guest_img_reply",
      chatId: "oc_chat",
      parentId: "om_parent_secret",
      senderOpenId: "ou_stranger",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_guest_1" }),
    });

    expect(getMessageTextCalls).toBe(0);
    expect(listMergeForwardCalls).toBe(0);
    expect(downloadResourceCalls).toBe(0);
    expect(received[0]?.text).toBe("replying as guest");
    expect(received[1]?.text).toBe("[merge_forward]");
    expect(received[2]?.attachments).toEqual([]);

    // 4. Owner sending reply + merge_forward still triggers enrichment normally
    await onMsg!({
      messageId: "om_owner_reply",
      chatId: "oc_chat",
      parentId: "om_parent_ok",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "owner reply" }),
    });
    await onMsg!({
      messageId: "om_owner_mf",
      chatId: "oc_chat",
      senderOpenId: "ou_owner",
      messageType: "merge_forward",
      contentJson: "{}",
    });

    expect(getMessageTextCalls).toBe(1);
    expect(listMergeForwardCalls).toBe(1);
    expect(received[3]?.text).toBe("[Quoted]: Sensitive parent message\n\nowner reply");
    expect(received[4]?.text).toContain("Private forwarded item");

    await adapter.stop();
  });

  it("exposes platform='feishu', getHealthSnapshot(), and sendTestMessage() with fallback chat resolution & secret redaction", async () => {
    const appSecret = "feishu-ping-super-secret-xyz";
    let onMsg: ((evt: FeishuRawMessageEvent) => Promise<void>) | undefined;
    const sentCards: Array<{ chatId: string; cardJson: string }> = [];
    let shouldFailSend = false;

    const transport: FeishuTransport = {
      async start(h) {
        onMsg = h.onMessage;
      },
      async stop() {},
      async sendInteractiveCard(params) {
        if (shouldFailSend) {
          throw new Error(`Feishu ping failed with app_secret=${appSecret}`);
        }
        sentCards.push({ chatId: params.chatId, cardJson: params.cardJson });
        return { messageId: `om_ping_${sentCards.length}` };
      },
      async patchInteractiveCard() {},
      async deleteMessage() {},
    };

    const adapter = new FeishuChannelAdapter({
      appId: "cli_ping",
      appSecret,
      ownerOpenIds: ["ou_owner"],
      transport,
    });

    expect(adapter.platform).toBe("feishu");
    expect(adapter.getHealthSnapshot()).toMatchObject({
      platform: "feishu",
      connected: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastError: null,
      configuredAuth: true,
    });

    await adapter.start(async () => undefined);
    expect(adapter.getHealthSnapshot().connected).toBe(true);

    // 1. No targetChatId & no inbound chat -> returns ok: false
    const missing = await adapter.sendTestMessage({});
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(/targetChatId is required/i);

    // 2. Explicit targetChatId with default text
    const explicit = await adapter.sendTestMessage({ targetChatId: "oc_explicit_1" });
    expect(explicit).toEqual({
      ok: true,
      externalMessageId: "om_ping_1",
      targetChatId: "oc_explicit_1",
      message: "Feishu test message delivered",
    });
    expect(sentCards[0]?.chatId).toBe("oc_explicit_1");
    expect(sentCards[0]?.cardJson).toContain("Nous Feishu connectivity test ping");
    expect(adapter.getHealthSnapshot().lastOutboundAt).not.toBeNull();

    // 3. Hydrated binding provides fallback chatId; subsequent inbound message updates lastInboundChatId
    adapter.hydrateBindings([
      { externalKey: "oc_hydrated_1::th_1", meta: { conversationKey: "oc_hydrated_1" } },
    ]);
    const viaHydrated = await adapter.sendTestMessage({ text: "Hydrated ping" });
    expect(viaHydrated.ok).toBe(true);
    expect(viaHydrated.targetChatId).toBe("oc_hydrated_1");
    expect(sentCards[1]?.cardJson).toContain("Hydrated ping");

    await onMsg!({
      messageId: "om_in_1",
      chatId: "oc_live_chat",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "hello" }),
    });
    const viaInbound = await adapter.sendTestMessage();
    expect(viaInbound.ok).toBe(true);
    expect(viaInbound.targetChatId).toBe("oc_live_chat");

    // 4. Transport error sanitizes appSecret in both thrown error and lastError snapshot
    shouldFailSend = true;
    let caught: Error | undefined;
    try {
      await adapter.sendTestMessage({ targetChatId: "oc_fail" });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain(appSecret);
    expect(caught?.message).toContain("[REDACTED]");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(appSecret);
    expect(adapter.getHealthSnapshot().lastError).toContain("[REDACTED]");

    await adapter.stop();
    expect(adapter.getHealthSnapshot().connected).toBe(false);
  });
});
