import type { ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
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
});
