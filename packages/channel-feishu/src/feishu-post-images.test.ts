import type { ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  createLarkSdkTransport,
  extractPostContent,
  FeishuChannelAdapter,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_POST_EMBEDDED_IMAGES,
  type FeishuRawMessageEvent,
  type FeishuTransport,
  type LarkSdkClientLike,
} from "./index.js";

describe("@nous/channel-feishu Wave A4: Feishu post rich-text embedded images", () => {
  it("extracts text and deduplicated embedded img image_keys from both direct and locale-wrapped post payloads", () => {
    const direct = extractPostContent({
      title: "部署排查",
      content: [
        [
          { tag: "text", text: "报错截图如下：" },
          { tag: "img", image_key: "img_v3_001" },
        ],
        [
          { tag: "at", user_id: "ou_1", user_name: "Alice" },
          { tag: "text", text: " 请看 " },
          { tag: "a", text: "日志链接", href: "https://example.com/logs" },
          { tag: "img", image_key: "img_v3_002" },
          { tag: "img", image_key: "img_v3_001" }, // duplicate
        ],
      ],
    });

    expect(direct.imageKeys).toEqual(["img_v3_001", "img_v3_002"]);
    expect(direct.text).toBe(
      "部署排查\n报错截图如下：\n@Alice 请看 日志链接 (https://example.com/logs)",
    );
    expect(direct.text).not.toContain("img_v3_001");
    expect(direct.text).not.toContain("undefined");

    const localized = extractPostContent({
      zh_cn: {
        title: "周报",
        content: [
          [{ tag: "img", image_key: "img_v3_locale_1" }],
          [{ tag: "text", text: "指标正常" }],
        ],
      },
    });
    expect(localized.imageKeys).toEqual(["img_v3_locale_1"]);
    expect(localized.text).toBe("周报\n指标正常");
  });

  it("downloads embedded post images into InboundEnvelope.attachments with dedup, count cap, size guard, and partial-failure resilience", async () => {
    let msgHandler: ((evt: FeishuRawMessageEvent) => Promise<void>) | null = null;
    const downloadCalls: Array<{ messageId: string; fileKey: string; type: string }> = [];

    const transport: FeishuTransport = {
      async start(handlers) {
        msgHandler = handlers.onMessage;
      },
      async stop() {
        msgHandler = null;
      },
      async sendInteractiveCard() {
        return { messageId: "om_out_1" };
      },
      async patchInteractiveCard() {},
      async deleteMessage() {},
      async downloadResource(params) {
        downloadCalls.push(params);
        if (params.fileKey === "img_fail") {
          throw new Error("Feishu 404 resource expired");
        }
        if (params.fileKey === "img_huge") {
          return {
            data: Buffer.alloc(MAX_INBOUND_IMAGE_BYTES + 1),
            mimeType: "image/png",
          };
        }
        return {
          data: Buffer.from(`bytes-${params.fileKey}`),
          mimeType: params.fileKey === "img_jpg" ? "image/jpeg" : "image/png",
        };
      },
    };

    let uploadCounter = 0;
    const bridge: ArtifactBridge = {
      async upload({ data, mimeType }) {
        uploadCounter += 1;
        return {
          artifactId: `art_post_${uploadCounter}`,
          mimeType,
          byteSize: data.byteLength,
        };
      },
      async download() {
        return { data: Buffer.alloc(0), mimeType: "image/png" };
      },
    };

    const adapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      artifactBridge: bridge,
      transport,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Mixed text + images + duplicate + failing image + oversized image
    await msgHandler!({
      messageId: "om_post_1",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "post",
      contentJson: JSON.stringify({
        title: "UI 问题",
        content: [
          [
            { tag: "text", text: "看这两张图" },
            { tag: "img", image_key: "img_ok_1" },
            { tag: "img", image_key: "img_fail" },
            { tag: "img", image_key: "img_huge" },
            { tag: "img", image_key: "img_jpg" },
            { tag: "img", image_key: "img_ok_1" }, // deduped
          ],
          [{ tag: "text", text: "请帮忙定位根因" }],
        ],
      }),
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("UI 问题\n看这两张图\n请帮忙定位根因");
    expect(received[0]?.attachments).toEqual([
      { kind: "image", artifactId: "art_post_1", mime: "image/png", filename: "img_ok_1.png" },
      { kind: "image", artifactId: "art_post_2", mime: "image/jpeg", filename: "img_jpg.jpg" },
    ]);
    // Dedup prevented downloading img_ok_1 twice
    expect(downloadCalls.map((c) => c.fileKey)).toEqual([
      "img_ok_1",
      "img_fail",
      "img_huge",
      "img_jpg",
    ]);
    expect(downloadCalls.every((c) => c.type === "image")).toBe(true);

    // 2. Image-only post without text falls back to "[image]" and caps count at MAX_POST_EMBEDDED_IMAGES
    const manyImgs = Array.from({ length: MAX_POST_EMBEDDED_IMAGES + 4 }, (_, i) => ({
      tag: "img",
      image_key: `img_cap_${i}`,
    }));
    await msgHandler!({
      messageId: "om_post_2",
      chatId: "oc_chat_1",
      senderOpenId: "ou_owner",
      messageType: "post",
      contentJson: JSON.stringify({ content: [manyImgs] }),
    });

    expect(received).toHaveLength(2);
    expect(received[1]?.text).toBe("[image]");
    expect(received[1]?.attachments).toHaveLength(MAX_POST_EMBEDDED_IMAGES);

    await adapter.stop();
  });

  it("sniffs real JPEG/WebP/PNG raster MIME types in createLarkSdkTransport.downloadResource", async () => {
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const mockClient: LarkSdkClientLike = {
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
                yield jpegHeader;
              })(),
          }),
        },
      },
    };

    const transport = createLarkSdkTransport({
      appId: "cli_test",
      appSecret: "sec_test",
      client: mockClient,
    });
    const res = await transport.downloadResource!({
      messageId: "om_1",
      fileKey: "img_jpeg_1",
      type: "image",
    });
    expect(res.mimeType).toBe("image/jpeg");
    expect(res.data.equals(jpegHeader)).toBe(true);
  });
});
