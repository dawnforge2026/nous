import type { ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  createGrammyTransport,
  decodeCompactTelegramCallback,
  encodeCompactTelegramCallback,
  TelegramChannelAdapter,
  type TelegramRawMessage,
  type TelegramTransport,
} from "./index.js";

describe("@nous/channel-telegram P1 ergonomics & resilience", () => {
  it("round-trips allow_tree compact callback (`a:t:...`), suppresses NO_REPLY, and delivers photo/doc artifacts with per-artifact error isolation", async () => {
    const compact = encodeCompactTelegramCallback({
      kind: "approval",
      approvalId: "apr_42",
      sessionId: "sess_9",
      decision: "allow_tree",
    });
    expect(compact).toBe("a:t:apr_42:sess_9");
    const decoded = decodeCompactTelegramCallback(compact!);
    expect(decoded).toEqual({
      actionId: "approve_tree:apr_42",
      payload: {
        kind: "approval",
        approvalId: "apr_42",
        sessionId: "sess_9",
        decision: "allow_tree",
      },
    });

    const sentMsgs: Array<{ text: string }> = [];
    const sentPhotos: Array<{ filename?: string }> = [];
    const sentDocs: Array<{ filename?: string }> = [];
    let onMessageCb: ((evt: TelegramRawMessage) => Promise<void>) | undefined;

    const transport: TelegramTransport = {
      async start(h) {
        onMessageCb = h.onMessage;
      },
      async stop() {},
      async sendMessage(p) {
        sentMsgs.push({ text: p.text });
        return { messageId: `${p.chatId}:${sentMsgs.length}` };
      },
      async editMessage() {},
      async deleteMessage() {},
      async sendPhoto(p) {
        sentPhotos.push({ filename: p.filename });
        return { messageId: `${p.chatId}:photo` };
      },
      async sendDocument(p) {
        sentDocs.push({ filename: p.filename });
        return { messageId: `${p.chatId}:doc` };
      },
    };

    const artifactBridge: ArtifactBridge = {
      async upload() {
        return { artifactId: "art_in", mimeType: "image/png", byteSize: 3 };
      },
      async download(id) {
        if (id === "art_broken") throw new Error("artifact missing");
        if (id === "art_img") return { data: Buffer.from([1, 2, 3]), mimeType: "image/png" };
        return { data: Buffer.from("pdf-data"), mimeType: "application/pdf" };
      },
    };

    const adapter = new TelegramChannelAdapter({
      ownerUserIds: ["100"],
      transport,
      artifactBridge,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. NO_REPLY suppression
    const suppressed = await adapter.send({
      conversationKey: "100",
      markdown: "NO_REPLY",
    });
    expect(suppressed.externalMessageId).toBe("suppressed_no_reply");
    expect(sentMsgs).toHaveLength(0);

    // 2. Artifact delivery: one broken artifact does not block photo, doc, or text message
    await adapter.send({
      conversationKey: "100",
      markdown: "Here are your files",
      artifactIds: ["art_broken", "art_img", "art_pdf"],
    });
    expect(sentPhotos).toHaveLength(1);
    expect(sentDocs).toHaveLength(1);
    expect(sentMsgs).toHaveLength(1);

    // 3. Quoted message forwarding
    await onMessageCb!({
      messageId: "tg_100_2",
      chatId: "100",
      fromUserId: "100",
      fromName: "owner",
      text: "Follow up on this",
      quotedMessage: { id: "tg_100_1", senderName: "alice", text: "Original message" },
    });
    expect(received[0]?.quotedMessage).toEqual({
      id: "tg_100_1",
      senderName: "alice",
      text: "Original message",
    });

    await adapter.stop();
  });

  it("throttles rapid edits (>=1000ms), flushes terminal isFinal edits, and swallows 400 message is not modified", async () => {
    const edits: string[] = [];
    let throwNotModified = false;

    const transport: TelegramTransport = {
      async start() {},
      async stop() {},
      async sendMessage() {
        return { messageId: "100:1" };
      },
      async editMessage(p) {
        if (throwNotModified) {
          throw new Error("400: Bad Request: message is not modified");
        }
        edits.push(p.text);
      },
      async deleteMessage() {},
    };

    const adapter = new TelegramChannelAdapter({
      ownerUserIds: ["100"],
      transport,
      editThrottleMs: 1000,
    });
    await adapter.start(async () => undefined);

    // First streaming delta fires immediately; next 2 within 1000ms coalesce
    await adapter.send({ conversationKey: "100", editMessageId: "100:1", markdown: "step 1" });
    await adapter.send({ conversationKey: "100", editMessageId: "100:1", markdown: "step 2" });
    await adapter.send({ conversationKey: "100", editMessageId: "100:1", markdown: "step 3" });
    expect(edits).toEqual(["step 1"]);

    // Terminal isFinal edit flushes immediately
    await adapter.send({
      conversationKey: "100",
      editMessageId: "100:1",
      markdown: "final text",
      isFinal: true,
    });
    expect(edits).toEqual(["step 1", "final text"]);

    // 400 message is not modified is swallowed cleanly
    throwNotModified = true;
    await expect(
      adapter.send({
        conversationKey: "100",
        editMessageId: "100:1",
        markdown: "final text v2",
        isFinal: true,
      }),
    ).resolves.toEqual({ externalMessageId: "100:1" });

    await adapter.stop();
  });

  it("guards bot.start() crashes with backoff restart and extracts quotedMessage from reply_to_message", async () => {
    let startCalls = 0;
    const errors: Array<{ attempt: number; backoffMs: number }> = [];
    let messageHandler: ((ctx: unknown) => Promise<void>) | undefined;

    const fakeBot = {
      on(event: string, fn: (ctx: unknown) => Promise<void>) {
        if (event === "message") messageHandler = fn;
      },
      start: vi.fn(async () => {
        startCalls += 1;
        if (startCalls === 1) {
          throw new Error("ETIMEDOUT polling");
        }
        // 2nd call stays alive until stop
        await new Promise(() => undefined);
      }),
      stop: vi.fn(async () => undefined),
      api: {
        sendMessage: vi.fn(),
        editMessageText: vi.fn(),
        deleteMessage: vi.fn(),
        sendPhoto: vi.fn(),
        sendDocument: vi.fn(),
        getFile: vi.fn(),
      },
    };

    const transport = createGrammyTransport("fake-token", {
      bot: fakeBot as never,
      restartBackoffBaseMs: 25,
      onPollingError: (_err, attempt, backoffMs) => {
        errors.push({ attempt, backoffMs });
      },
    });

    const received: TelegramRawMessage[] = [];
    await transport.start({
      onMessage: async (m) => {
        received.push(m);
      },
      onCallback: async () => undefined,
    });

    // Wait for backoff restart to fire
    await new Promise((r) => setTimeout(r, 80));
    expect(errors).toEqual([{ attempt: 1, backoffMs: 25 }]);
    expect(startCalls).toBeGreaterThanOrEqual(2);

    // Emit message with reply_to_message
    await messageHandler!({
      message: {
        message_id: 22,
        chat: { id: -10055 },
        from: { id: 7, username: "bob" },
        text: "my reply",
        date: 1735344000,
        reply_to_message: {
          message_id: 21,
          from: { id: 8, first_name: "Alice" },
          text: "quoted parent",
        },
      },
    });
    expect(received[0]?.quotedMessage).toEqual({
      id: "tg_-10055_21",
      senderName: "Alice",
      text: "quoted parent",
    });

    await transport.stop();
  });
});
