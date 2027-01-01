import { ChannelGateway, type ArtifactBridge } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  createGrammyTransport,
  decodeCompactTelegramCallback,
  encodeCompactTelegramCallback,
  MAX_TELEGRAM_TEXT_LENGTH,
  sanitizeTelegramError,
  TelegramChannelAdapter,
  type TelegramButtonSpec,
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

  it("redacts botToken from downloadFile network errors and enforces streaming byte cap", async () => {
    const secretToken = "9988776655:AAH_SUPER_SECRET_BOT_TOKEN_XYZ";
    const fakeBot = {
      on: vi.fn(),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      api: {
        getFile: vi.fn(async () => ({ file_path: "photos/file_0.jpg" })),
        sendMessage: vi.fn(),
        editMessageText: vi.fn(),
        deleteMessage: vi.fn(),
        sendPhoto: vi.fn(),
        sendDocument: vi.fn(),
      },
    };

    // 1. Network error containing full URL in both message and cause -> token MUST be redacted everywhere
    const failingTransport = createGrammyTransport(secretToken, {
      bot: fakeBot as never,
      fetchImpl: (async (url: string | URL | Request) => {
        const inner = new Error(`ECONNRESET fetching ${String(url)}`);
        throw new Error(`fetch failed for ${String(url)}`, { cause: inner });
      }) as typeof fetch,
    });

    let caughtErr: Error | undefined;
    try {
      await failingTransport.downloadFile!("file_1");
    } catch (err) {
      caughtErr = err as Error;
    }
    expect(caughtErr).toBeDefined();
    expect(caughtErr?.message).not.toContain(secretToken);
    expect(caughtErr?.message).toContain("bot[REDACTED]");
    const causeMsg =
      caughtErr?.cause instanceof Error ? caughtErr.cause.message : String(caughtErr?.cause ?? "");
    expect(causeMsg).not.toContain(secretToken);
    expect(causeMsg).toContain("bot[REDACTED]");

    // 2. Streaming download exceeding byte cap aborts early and rejects
    let chunksEmitted = 0;
    const cappedTransport = createGrammyTransport(secretToken, {
      bot: fakeBot as never,
      maxDownloadBytes: 1024,
      fetchImpl: (async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksEmitted += 1;
            if (chunksEmitted > 20) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(512));
          },
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch,
    });

    await expect(cappedTransport.downloadFile!("file_huge")).rejects.toThrow(
      /exceeds maximum size cap of 1024 bytes/,
    );
    expect(chunksEmitted).toBeLessThanOrEqual(4);
  });

  it("skips non-owner media downloads in ignore mode, splits >4096 fallbackLines cleanly, and evicts streamingEdits after TTL", async () => {
    let onMessageCb: ((evt: TelegramRawMessage) => Promise<void>) | undefined;
    let downloadCalls = 0;
    let uploadCalls = 0;
    const sentMessages: Array<{ text: string; buttons?: TelegramButtonSpec[][] }> = [];

    const transport: TelegramTransport = {
      async start(h) {
        onMessageCb = h.onMessage;
      },
      async stop() {},
      async sendMessage(p) {
        sentMessages.push({ text: p.text, buttons: p.buttons });
        return { messageId: `${p.chatId}:${sentMessages.length}` };
      },
      async editMessage() {},
      async deleteMessage() {},
      async downloadFile() {
        downloadCalls += 1;
        return { data: Buffer.from("img-bytes"), mimeType: "image/jpeg" };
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

    const adapter = new TelegramChannelAdapter({
      ownerUserIds: ["100"],
      nonOwnerMode: "ignore",
      transport,
      artifactBridge,
      editThrottleMs: 100,
      editStateTtlMs: 60,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. Non-owner attachment in ignore mode -> ZERO downloads and ZERO uploads
    await onMessageCb!({
      messageId: "tg_100_guest",
      chatId: "100",
      fromUserId: "999",
      fromName: "guest",
      text: "[image]",
      fileId: "file_guest_dos",
      fileKind: "image",
    });
    expect(downloadCalls).toBe(0);
    expect(uploadCalls).toBe(0);
    expect(received[0]?.attachments).toEqual([]);

    // 2. Overflow >4096 chars when fallbackLines are appended splits cleanly into <=4096 messages
    await adapter.send({
      conversationKey: "100",
      markdown: "A".repeat(3900),
      actions: [
        {
          id: "open_local_1",
          label: "Local Dashboard 1",
          style: "primary",
          url: `http://localhost:4096/#/browser?token=none&pad=${"x".repeat(250)}`,
          payload: {},
        },
        {
          id: "approve_1",
          label: "Confirm",
          style: "primary",
          payload: { kind: "approval", approvalId: "a1", sessionId: "s1", decision: "allow_once" },
        },
      ],
    });
    expect(sentMessages.length).toBeGreaterThan(1);
    for (const msg of sentMessages) {
      expect(msg.text.length).toBeLessThanOrEqual(MAX_TELEGRAM_TEXT_LENGTH);
    }
    // Buttons attached strictly to the final overflow message
    expect(sentMessages[0]?.buttons).toBeUndefined();
    expect(sentMessages.at(-1)?.buttons).toBeDefined();

    // 3. streamingEdits evicts after idle TTL even if terminal isFinal never arrives
    await adapter.send({
      conversationKey: "100",
      editMessageId: "100:55",
      markdown: "partial chunk",
      isFinal: false,
    });
    expect(adapter.trackedStreamingEditCount).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(adapter.trackedStreamingEditCount).toBe(0);

    await adapter.stop();
  });

  it("prevents duplicate handler registration across start->stop->start, retries 429 retry_after, and resets polling restartAttempt after healthy period", async () => {
    const messageListeners: Array<(ctx: unknown) => Promise<void>> = [];
    const sleeps: number[] = [];
    let sendAttempts = 0;
    let startRejectNext = false;
    let startResolve: (() => void) | null = null;
    const pollingErrors: Array<{ attempt: number; backoffMs: number }> = [];

    const fakeBot = {
      on(event: string, fn: (ctx: unknown) => Promise<void>) {
        if (event === "message") messageListeners.push(fn);
      },
      start: vi.fn(async () => {
        if (startRejectNext) {
          startRejectNext = false;
          throw new Error("Transient polling error");
        }
        await new Promise<void>((resolve) => {
          startResolve = resolve;
        });
      }),
      stop: vi.fn(async () => {
        startResolve?.();
        startResolve = null;
      }),
      api: {
        sendMessage: vi.fn(async () => {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            throw Object.assign(new Error("Too Many Requests: retry after 2"), {
              error_code: 429,
              parameters: { retry_after: 2 },
            });
          }
          return { message_id: 77 };
        }),
        editMessageText: vi.fn(),
        deleteMessage: vi.fn(),
        sendPhoto: vi.fn(),
        sendDocument: vi.fn(),
        getFile: vi.fn(),
      },
    };

    const transport = createGrammyTransport("123456:TEST_TOKEN", {
      bot: fakeBot as never,
      restartBackoffBaseMs: 20,
      healthyResetMs: 40,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      onPollingError: (_err, attempt, backoffMs) => {
        pollingErrors.push({ attempt, backoffMs });
      },
    });

    const received: TelegramRawMessage[] = [];
    const handlers = {
      onMessage: async (m: TelegramRawMessage) => {
        received.push(m);
      },
      onCallback: async () => undefined,
    };

    // 1. start -> stop -> start registers message listener only ONCE
    await transport.start(handlers);
    await transport.stop();
    await transport.start(handlers);
    expect(messageListeners).toHaveLength(1);

    // Firing the listener delivers the message exactly ONCE
    for (const listener of messageListeners) {
      await listener({
        message: {
          message_id: 9,
          chat: { id: 100 },
          from: { id: 100, username: "owner" },
          text: "hello once",
          date: 1735344000,
        },
      });
    }
    expect(received).toHaveLength(1);

    // 2. 429 parameters.retry_after triggers bounded retry with exact retry_after ms
    const sent = await transport.sendMessage({ chatId: "100", text: "ping" });
    expect(sent.messageId).toBe("100:77");
    expect(sendAttempts).toBe(2);
    expect(sleeps).toEqual([2000]);

    // 3. Healthy polling past healthyResetMs resets restartAttempt to 0
    await transport.stop();
    startRejectNext = true;
    await transport.start(handlers);
    await new Promise((r) => setTimeout(r, 90)); // crash #1 (attempt 1) -> restarts -> healthy >40ms -> reset!
    expect(pollingErrors).toEqual([{ attempt: 1, backoffMs: 20 }]);

    await transport.stop();
  });

  it("redacts botToken from sendMessage, editMessage, deleteMessage, sendPhoto, sendDocument errors and adapter/gateway lastError telemetry while preserving 429 retry metadata", async () => {
    const secretToken = "7766554433:AAH_TOP_SECRET_BOT_KEY_987";
    const encodedToken = encodeURIComponent(secretToken);

    // 1. Direct sanitizeTelegramError checks: Error, string, grammY description/error, nested cause, retry metadata
    const grammyLikeErr = Object.assign(
      new Error(`Call to https://api.telegram.org/bot${secretToken}/sendMessage failed (429)`),
      {
        error_code: 429,
        description: `Too Many Requests at bot${secretToken} (encoded ${encodedToken})`,
        parameters: { retry_after: 5 },
        error: new Error(`socket hang up bot${secretToken}`),
      },
    );
    const sanitized = sanitizeTelegramError(grammyLikeErr, secretToken) as Error & {
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    expect(sanitized.message).not.toContain(secretToken);
    expect(sanitized.message).toContain("bot[REDACTED]");
    expect(sanitized.description).not.toContain(secretToken);
    expect(sanitized.description).not.toContain(encodedToken);
    expect(sanitized.error_code).toBe(429);
    expect(sanitized.parameters).toEqual({ retry_after: 5 });
    expect((sanitized.cause as Error).message).not.toContain(secretToken);

    const fromPlainString = sanitizeTelegramError(
      `network failure on bot123456:OTHER_SECRET_TOKEN/getUpdates`,
      secretToken,
    );
    expect(fromPlainString.message).not.toContain("OTHER_SECRET_TOKEN");
    expect(fromPlainString.message).toContain("bot[REDACTED]");

    // 2. All outbound createGrammyTransport methods redact botToken in thrown errors
    const makeSecretErr = (method: string) =>
      new Error(`Request to https://api.telegram.org/bot${secretToken}/${method} failed`, {
        cause: new Error(`ECONNRESET bot${secretToken}`),
      });

    const fakeBot = {
      on: vi.fn(),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      api: {
        sendMessage: vi.fn<() => Promise<{ message_id: number }>>(async () => {
          throw makeSecretErr("sendMessage");
        }),
        editMessageText: vi.fn(async () => {
          throw makeSecretErr("editMessageText");
        }),
        deleteMessage: vi.fn(async () => {
          throw makeSecretErr("deleteMessage");
        }),
        sendPhoto: vi.fn(async () => {
          throw makeSecretErr("sendPhoto");
        }),
        sendDocument: vi.fn(async () => {
          throw makeSecretErr("sendDocument");
        }),
        getFile: vi.fn(),
      },
    };

    const transport = createGrammyTransport(secretToken, {
      bot: fakeBot as never,
      maxRateLimitRetries: 0,
    });

    const ops: Array<() => Promise<unknown>> = [
      () => transport.sendMessage({ chatId: "100", text: "hi" }),
      () => transport.editMessage({ chatId: "100", messageId: "100:1", text: "edit" }),
      () => transport.deleteMessage({ chatId: "100", messageId: "100:1" }),
      () =>
        transport.sendPhoto!({
          chatId: "100",
          data: Buffer.from("img"),
          mimeType: "image/png",
          filename: "a.png",
        }),
      () =>
        transport.sendDocument!({
          chatId: "100",
          data: Buffer.from("doc"),
          mimeType: "application/pdf",
          filename: "a.pdf",
        }),
    ];

    for (const op of ops) {
      let thrown: Error | undefined;
      try {
        await op();
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).toBeDefined();
      expect(thrown?.message).not.toContain(secretToken);
      expect(thrown?.message).toContain("bot[REDACTED]");
      const causeMsg =
        thrown?.cause instanceof Error ? thrown.cause.message : String(thrown?.cause ?? "");
      expect(causeMsg).not.toContain(secretToken);
    }

    // 3. ChannelGateway + TelegramChannelAdapter health snapshot & lastError never leak botToken
    const artifactBridge: ArtifactBridge = {
      async upload() {
        return { artifactId: "art_1", mimeType: "image/png", byteSize: 3 };
      },
      async download(id) {
        return id === "art_img"
          ? { data: Buffer.from("img"), mimeType: "image/png" }
          : { data: Buffer.from("doc"), mimeType: "application/pdf" };
      },
    };

    const adapter = new TelegramChannelAdapter({
      id: "tg-sec",
      botToken: secretToken,
      ownerUserIds: ["100"],
      transport,
      artifactBridge,
      editThrottleMs: 0,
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

    // Failing sendMessage
    await expect(
      gateway.send("tg-sec", { conversationKey: "100", markdown: "hello" }),
    ).rejects.toThrow(/bot\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);
    expect(adapter.getHealthSnapshot().lastError).toContain("bot[REDACTED]");
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(secretToken);
    expect(gateway.getAdapterStatuses()[0]?.lastError).toContain("bot[REDACTED]");

    // Failing editMessage
    await expect(
      gateway.send("tg-sec", {
        conversationKey: "100",
        editMessageId: "100:1",
        markdown: "updated",
        isFinal: true,
      }),
    ).rejects.toThrow(/bot\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(secretToken);

    // Failing recall (deleteMessage)
    await expect(adapter.recall("100:1")).rejects.toThrow(/bot\[REDACTED\]/);
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);

    // Failing sendPhoto / sendDocument during outbound artifact delivery records redacted lastError
    fakeBot.api.sendMessage.mockImplementationOnce(async () => ({ message_id: 99 }));
    await gateway.send("tg-sec", {
      conversationKey: "100",
      markdown: "with photo",
      artifactIds: ["art_img"],
    });
    expect(adapter.getHealthSnapshot().lastError).toContain("sendPhoto");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(secretToken);

    fakeBot.api.sendMessage.mockImplementationOnce(async () => ({ message_id: 100 }));
    await gateway.send("tg-sec", {
      conversationKey: "100",
      markdown: "with doc",
      artifactIds: ["art_doc"],
    });
    expect(adapter.getHealthSnapshot().lastError).toContain("sendDocument");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);
    expect(gateway.getAdapterStatuses()[0]?.lastError).not.toContain(secretToken);

    await gateway.stopAll();
  });

  it("isolates attachment downloadFile and artifactBridge.upload errors so user text/caption is still delivered", async () => {
    const secretToken = "5544332211:AAH_MEDIA_ERR_SECRET";
    let onMessageCb: ((evt: TelegramRawMessage) => Promise<void>) | undefined;
    let downloadMode: "oversized" | "ok" = "oversized";
    let uploadShouldThrow = false;

    const transport: TelegramTransport = {
      async start(h) {
        onMessageCb = h.onMessage;
      },
      async stop() {},
      async sendMessage() {
        return { messageId: "100:1" };
      },
      async editMessage() {},
      async deleteMessage() {},
      async downloadFile(fileId) {
        if (downloadMode === "oversized") {
          throw new Error(
            `Telegram file ${fileId} at https://api.telegram.org/file/bot${secretToken}/big.bin exceeds maximum size cap`,
          );
        }
        return { data: Buffer.from("media-bytes"), mimeType: "image/jpeg" };
      },
    };

    const artifactBridge: ArtifactBridge = {
      async upload() {
        if (uploadShouldThrow) {
          throw new Error(`Artifact upload timeout for bot${secretToken}`);
        }
        return { artifactId: "art_ok", mimeType: "image/jpeg", byteSize: 11 };
      },
      async download() {
        return { data: Buffer.alloc(0), mimeType: "image/jpeg" };
      },
    };

    const adapter = new TelegramChannelAdapter({
      botToken: secretToken,
      ownerUserIds: ["100"],
      transport,
      artifactBridge,
    });
    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(env);
    });

    // 1. downloadFile throws oversized error -> caption text STILL delivered, lastError sanitized
    await expect(
      onMessageCb!({
        messageId: "tg_100_10",
        chatId: "100",
        fromUserId: "100",
        fromName: "owner",
        text: "Please check this huge screenshot",
        fileId: "file_huge",
        fileKind: "image",
      }),
    ).resolves.toBeUndefined();

    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("Please check this huge screenshot");
    expect(received[0]?.attachments).toEqual([]);
    expect(adapter.getHealthSnapshot().lastError).toContain("exceeds maximum size cap");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);

    // 2. artifactBridge.upload throws -> caption text STILL delivered, lastError sanitized
    downloadMode = "ok";
    uploadShouldThrow = true;
    await expect(
      onMessageCb!({
        messageId: "tg_100_11",
        chatId: "100",
        fromUserId: "100",
        fromName: "owner",
        text: "Analyze attached log",
        fileId: "file_log",
        fileKind: "file",
        filename: "app.log",
      }),
    ).resolves.toBeUndefined();

    expect(received).toHaveLength(2);
    expect(received[1]?.text).toBe("Analyze attached log");
    expect(received[1]?.attachments).toEqual([]);
    expect(adapter.getHealthSnapshot().lastError).toContain("Artifact upload timeout");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);

    // 3. Empty text with failed attachment still dispatches cleanly without throwing
    await expect(
      onMessageCb!({
        messageId: "tg_100_12",
        chatId: "100",
        fromUserId: "100",
        fromName: "owner",
        text: "",
        fileId: "file_empty_caption",
        fileKind: "image",
      }),
    ).resolves.toBeUndefined();

    expect(received).toHaveLength(3);
    expect(received[2]?.text).toBe("");
    expect(received[2]?.attachments).toEqual([]);

    await adapter.stop();
  });

  it("guards streaming edits with version + while(inFlight) barrier so stale trailing timers never overwrite terminal isFinal edits", async () => {
    const editLog: string[] = [];
    let releaseFirstEdit: (() => void) | null = null;
    let editCallCount = 0;

    const transport: TelegramTransport = {
      async start() {},
      async stop() {},
      async sendMessage() {
        return { messageId: "100:1" };
      },
      async editMessage({ text }) {
        editCallCount += 1;
        if (editCallCount === 1) {
          editLog.push(`start:${text}`);
          await new Promise<void>((resolve) => {
            releaseFirstEdit = resolve;
          });
          editLog.push(`finish:${text}`);
          return;
        }
        editLog.push(`run:${text}`);
      },
      async deleteMessage() {},
    };

    const adapter = new TelegramChannelAdapter({
      ownerUserIds: ["100"],
      transport,
      editThrottleMs: 25,
    });
    await adapter.start(async () => undefined);

    // 1. Slow intermediate edit stays in-flight
    const firstPromise = adapter.send({
      conversationKey: "100",
      editMessageId: "100:1",
      markdown: "draft-1",
      isFinal: false,
    });
    // 2. Rapid intermediate delta queues a 25ms trailing timer
    await adapter.send({
      conversationKey: "100",
      editMessageId: "100:1",
      markdown: "draft-2-stale",
      isFinal: false,
    });
    // Wait past 25ms so trailing timer fires and waits on `while (st.inFlight)`
    await new Promise((r) => setTimeout(r, 45));
    expect(editLog).toEqual(["start:draft-1"]);

    // 3. Terminal edit arrives while draft-1 is still in-flight and draft-2-stale timer is queued
    const finalPromise = adapter.send({
      conversationKey: "100",
      editMessageId: "100:1",
      markdown: "final-verified",
      isFinal: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(editLog).toEqual(["start:draft-1"]);

    // 4. Release slow first edit -> stale draft-2-stale is dropped; final-verified runs strictly after draft-1!
    releaseFirstEdit!();
    await Promise.all([firstPromise, finalPromise]);
    expect(editLog).toEqual(["start:draft-1", "finish:draft-1", "run:final-verified"]);
    expect(adapter.trackedStreamingEditCount).toBe(0);

    await adapter.stop();
  });

  it("exposes platform='telegram', getHealthSnapshot(), and sendTestMessage() with inbound/owner fallbacks & botToken redaction", async () => {
    const secretToken = "7788990011:AAH_PING_SECRET_TOKEN_ABC";
    let onMsg: ((evt: TelegramRawMessage) => Promise<void>) | undefined;
    const sent: Array<{ chatId: string; text: string }> = [];
    let shouldFailSend = false;

    const transport: TelegramTransport = {
      async start(h) {
        onMsg = h.onMessage;
      },
      async stop() {},
      async sendMessage(params) {
        if (shouldFailSend) {
          throw new Error(`POST https://api.telegram.org/bot${secretToken}/sendMessage failed`);
        }
        sent.push({ chatId: params.chatId, text: params.text });
        return { messageId: `${params.chatId}:${sent.length}` };
      },
      async editMessage() {},
      async deleteMessage() {},
    };

    // 1. Adapter with ownerUserIds falls back to first owner userId
    const adapter = new TelegramChannelAdapter({
      botToken: secretToken,
      ownerUserIds: ["10001", "10002"],
      transport,
    });
    expect(adapter.platform).toBe("telegram");
    expect(adapter.getHealthSnapshot()).toMatchObject({
      platform: "telegram",
      connected: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastError: null,
      configuredAuth: true,
    });

    await adapter.start(async () => undefined);
    expect(adapter.getHealthSnapshot().connected).toBe(true);

    const viaOwner = await adapter.sendTestMessage();
    expect(viaOwner).toEqual({
      ok: true,
      externalMessageId: "10001:1",
      targetChatId: "10001",
      message: "Telegram test message delivered",
    });
    expect(sent[0]).toEqual({
      chatId: "10001",
      text: "Nous Telegram connectivity test ping",
    });

    // 2. Inbound message updates lastInboundChatId (takes precedence over ownerSet)
    await onMsg!({
      messageId: "tg_in_1",
      chatId: "-100888999",
      fromUserId: "10001",
      fromName: "owner",
      text: "ping check",
    });
    const viaInbound = await adapter.sendTestMessage({ text: "Custom TG ping" });
    expect(viaInbound).toEqual({
      ok: true,
      externalMessageId: "-100888999:2",
      targetChatId: "-100888999",
      message: "Telegram test message delivered",
    });
    expect(sent[1]).toEqual({ chatId: "-100888999", text: "Custom TG ping" });

    // 3. Explicit targetChatId overrides lastInboundChatId
    const viaExplicit = await adapter.sendTestMessage({ targetChatId: "55555" });
    expect(viaExplicit.targetChatId).toBe("55555");

    // 4. Error sanitization strips botToken from thrown error and health snapshot
    shouldFailSend = true;
    let caught: Error | undefined;
    try {
      await adapter.sendTestMessage({ targetChatId: "55555" });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain(secretToken);
    expect(caught?.message).toContain("bot[REDACTED]");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secretToken);
    expect(adapter.getHealthSnapshot().lastError).toContain("bot[REDACTED]");
    await adapter.stop();

    // 5. No ownerUserIds, no inbound chat, and no explicit targetChatId -> returns ok: false
    const emptyOwnerAdapter = new TelegramChannelAdapter({
      ownerUserIds: [],
      transport,
    });
    const missing = await emptyOwnerAdapter.sendTestMessage({});
    expect(missing).toEqual({
      ok: false,
      message: "targetChatId is required to send a Telegram test message",
    });
  });
});
