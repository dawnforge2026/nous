import { randomBytes } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import type { ArtifactBridge, ChannelAdapter } from "@nous/channel-sdk";
import type {
  ChannelCapabilities,
  InboundAttachment,
  InboundEnvelope,
  OutboundResponse,
} from "@nous/protocol";

export interface TelegramRawMessage {
  messageId: string;
  chatId: string;
  threadId?: string;
  fromUserId: string;
  fromName: string;
  text: string;
  fileId?: string;
  fileKind?: "image" | "file";
  mimeType?: string;
  filename?: string;
  timestampMs?: number;
}

export interface TelegramRawCallback {
  callbackQueryId: string;
  chatId: string;
  messageId?: string;
  threadId?: string;
  fromUserId: string;
  fromName: string;
  data: string;
}

export interface TelegramButtonSpec {
  text: string;
  callbackData: string;
}

export interface TelegramTransport {
  start(handlers: {
    onMessage: (evt: TelegramRawMessage) => Promise<void>;
    onCallback: (evt: TelegramRawCallback) => Promise<void>;
  }): Promise<void>;
  stop(): Promise<void>;
  sendMessage(params: {
    chatId: string;
    threadId?: string;
    text: string;
    buttons?: TelegramButtonSpec[][];
  }): Promise<{ messageId: string }>;
  editMessage(params: {
    chatId: string;
    messageId: string;
    text: string;
    buttons?: TelegramButtonSpec[][];
  }): Promise<void>;
  deleteMessage(params: { chatId: string; messageId: string }): Promise<void>;
  downloadFile?(fileId: string): Promise<{ data: Buffer; mimeType: string }>;
}

export interface TelegramChannelOptions {
  id?: string;
  botToken?: string;
  ownerUserIds: string[];
  artifactBridge?: ArtifactBridge;
  /** Optional custom transport (for offline tests). When omitted, uses grammY Long Polling. */
  transport?: TelegramTransport;
}

export const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: true,
  richCards: false,
  interactiveButtons: true,
  threads: true,
  attachments: true,
  recall: true,
  maxMessageBytes: 3800,
};

function buildInlineKeyboard(rows?: TelegramButtonSpec[][]): InlineKeyboard | undefined {
  if (!rows || rows.length === 0) return undefined;
  const kb = new InlineKeyboard();
  for (let i = 0; i < rows.length; i++) {
    for (const btn of rows[i]!) {
      kb.text(btn.text, btn.callbackData);
    }
    if (i < rows.length - 1) kb.row();
  }
  return kb;
}

/**
 * Production Telegram transport built on `grammY` Long Polling (zero public IP needed).
 */
export function createGrammyTransport(botToken: string): TelegramTransport {
  const bot = new Bot(botToken);
  let started = false;

  return {
    async start(handlers) {
      bot.on("message", async (ctx) => {
        const msg = ctx.message;
        const from = msg.from;
        const largestPhoto = msg.photo?.[msg.photo.length - 1];
        const doc = msg.document;

        await handlers.onMessage({
          messageId: `tg_${msg.chat.id}_${msg.message_id}`,
          chatId: String(msg.chat.id),
          threadId: msg.message_thread_id ? String(msg.message_thread_id) : undefined,
          fromUserId: from ? String(from.id) : "unknown",
          fromName: from?.username ?? from?.first_name ?? "unknown",
          text: msg.text ?? msg.caption ?? (largestPhoto ? "[image]" : doc ? `[file: ${doc.file_name ?? "doc"}]` : ""),
          fileId: largestPhoto?.file_id ?? doc?.file_id,
          fileKind: largestPhoto ? "image" : doc ? "file" : undefined,
          mimeType: largestPhoto ? "image/jpeg" : doc?.mime_type,
          filename: doc?.file_name,
          timestampMs: msg.date * 1000,
        });
      });

      bot.on("callback_query:data", async (ctx) => {
        const cq = ctx.callbackQuery;
        await ctx.answerCallbackQuery().catch(() => undefined);
        const msg = cq.message;
        await handlers.onCallback({
          callbackQueryId: cq.id,
          chatId: msg ? String(msg.chat.id) : String(cq.from.id),
          messageId: msg ? String(msg.message_id) : undefined,
          threadId: msg && "message_thread_id" in msg && msg.message_thread_id ? String(msg.message_thread_id) : undefined,
          fromUserId: String(cq.from.id),
          fromName: cq.from.username ?? cq.from.first_name ?? "unknown",
          data: cq.data,
        });
      });

      started = true;
      void bot.start({ drop_pending_updates: false });
    },

    async stop() {
      if (started) {
        await bot.stop();
        started = false;
      }
    },

    async sendMessage({ chatId, threadId, text, buttons }) {
      const res = await bot.api.sendMessage(Number(chatId), text, {
        message_thread_id: threadId ? Number(threadId) : undefined,
        reply_markup: buildInlineKeyboard(buttons),
      });
      return { messageId: `${chatId}:${res.message_id}` };
    },

    async editMessage({ chatId, messageId, text, buttons }) {
      const numericMsgId = Number(messageId.includes(":") ? messageId.split(":")[1] : messageId);
      await bot.api.editMessageText(Number(chatId), numericMsgId, text, {
        reply_markup: buildInlineKeyboard(buttons),
      });
    },

    async deleteMessage({ chatId, messageId }) {
      const numericMsgId = Number(messageId.includes(":") ? messageId.split(":")[1] : messageId);
      await bot.api.deleteMessage(Number(chatId), numericMsgId);
    },

    async downloadFile(fileId) {
      const file = await bot.api.getFile(fileId);
      if (!file.file_path) throw new Error(`Telegram file ${fileId} has no file_path`);
      const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Telegram file download failed (${res.status})`);
      return {
        data: Buffer.from(await res.arrayBuffer()),
        mimeType: res.headers.get("content-type") ?? "application/octet-stream",
      };
    },
  };
}

const MAX_TELEGRAM_CALLBACK_BYTES = 64;
const MAX_FALLBACK_CALLBACK_ENTRIES = 2048;
const DEFAULT_FALLBACK_CALLBACK_TTL_MS = 24 * 60 * 60_000;

interface StoredCallbackEntry {
  actionId: string;
  payload: Record<string, unknown>;
  expiresAt: number;
}

const APPROVAL_TO_CODE: Record<string, string> = {
  allow_once: "o",
  allow_session: "s",
  reject: "r",
};

const CODE_TO_APPROVAL: Record<string, "allow_once" | "allow_session" | "reject"> = {
  o: "allow_once",
  s: "allow_session",
  r: "reject",
};

/**
 * Encodes standard Nous approval and skill_draft button actions into self-contained
 * `<= 64`-byte Telegram `callback_data` tokens so buttons remain functional across Hub restarts.
 * Returns `null` when an action uses a custom/oversized payload requiring in-memory lookup.
 */
export function encodeCompactTelegramCallback(
  payload: Record<string, unknown>,
): string | null {
  if (
    payload.kind === "approval" &&
    typeof payload.approvalId === "string" &&
    typeof payload.decision === "string"
  ) {
    const code = APPROVAL_TO_CODE[payload.decision];
    const approvalId = payload.approvalId.trim();
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    if (code && approvalId && !approvalId.includes(":") && !sessionId.includes(":")) {
      const compact = `a:${code}:${approvalId}:${sessionId}`;
      if (Buffer.byteLength(compact, "utf-8") <= MAX_TELEGRAM_CALLBACK_BYTES) {
        return compact;
      }
    }
  }

  if (
    payload.kind === "skill_draft" &&
    typeof payload.draftId === "string" &&
    (payload.action === "approve" || payload.action === "reject")
  ) {
    const draftId = payload.draftId.trim();
    const code = payload.action === "approve" ? "a" : "r";
    if (draftId && !draftId.includes(":")) {
      const compact = `d:${code}:${draftId}`;
      if (Buffer.byteLength(compact, "utf-8") <= MAX_TELEGRAM_CALLBACK_BYTES) {
        return compact;
      }
    }
  }

  return null;
}

/**
 * Decodes self-contained `<= 64`-byte Telegram `callback_data` tokens without requiring
 * any in-memory state (survives Hub/adapter restarts cleanly).
 */
export function decodeCompactTelegramCallback(
  data: string,
): { actionId: string; payload: Record<string, unknown> } | null {
  if (data.startsWith("a:")) {
    const parts = data.split(":");
    if (parts.length === 4) {
      const [, code, approvalId, sessionId] = parts;
      const decision = code ? CODE_TO_APPROVAL[code] : undefined;
      if (decision && approvalId) {
        const actionPrefix =
          decision === "allow_once"
            ? "approve_once"
            : decision === "allow_session"
              ? "approve_session"
              : "reject";
        return {
          actionId: `${actionPrefix}:${approvalId}`,
          payload: {
            kind: "approval",
            approvalId,
            ...(sessionId ? { sessionId } : {}),
            decision,
          },
        };
      }
    }
  }

  if (data.startsWith("d:")) {
    const parts = data.split(":");
    if (parts.length === 3) {
      const [, code, draftId] = parts;
      if ((code === "a" || code === "r") && draftId) {
        const action = code === "a" ? "approve" : "reject";
        return {
          actionId: `draft_${action}:${draftId}`,
          payload: {
            kind: "skill_draft",
            action,
            draftId,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Telegram Channel Adapter (Personal/Home primary):
 * - grammY Long Polling (NAT-friendly, no public domain required)
 * - Maps Telegram Forum Topics (`message_thread_id`) to isolated Sessions
 * - Encodes approval/draft buttons as self-contained <=64-byte restart-safe `callback_data`,
 *   with TTL+FIFO bounded fallback storage for arbitrary custom actions
 * - Strict `ownerUserIds` allowlist for `sender.isOwner`
 */
export class TelegramChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = TELEGRAM_CAPABILITIES;

  private readonly ownerSet: Set<string>;
  private readonly transport: TelegramTransport;
  private readonly artifactBridge?: ArtifactBridge;
  private readonly callbackPayloads = new Map<string, StoredCallbackEntry>();
  private readonly callbackTtlMs: number;
  private onInbound?: (env: InboundEnvelope) => Promise<void>;

  constructor(opts: TelegramChannelOptions & { callbackTtlMs?: number }) {
    this.id = opts.id ?? "telegram";
    this.ownerSet = new Set(opts.ownerUserIds);
    this.artifactBridge = opts.artifactBridge;
    this.callbackTtlMs = opts.callbackTtlMs ?? DEFAULT_FALLBACK_CALLBACK_TTL_MS;
    if (opts.transport) {
      this.transport = opts.transport;
    } else {
      if (!opts.botToken) {
        throw new Error("TelegramChannelAdapter requires either `transport` or `botToken`");
      }
      this.transport = createGrammyTransport(opts.botToken);
    }
  }

  public async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
    await this.transport.start({
      onMessage: (evt) => this.handleMessage(evt),
      onCallback: (evt) => this.handleCallback(evt),
    });
  }

  public async stop(): Promise<void> {
    this.onInbound = undefined;
    await this.transport.stop();
  }

  public async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    const buttons = this.encodeActionRows(res);

    if (res.editMessageId) {
      await this.transport.editMessage({
        chatId: res.conversationKey,
        messageId: res.editMessageId,
        text: res.markdown,
        buttons,
      });
      return { externalMessageId: res.editMessageId };
    }

    const sent = await this.transport.sendMessage({
      chatId: res.conversationKey,
      threadId: res.threadKey,
      text: res.markdown,
      buttons,
    });
    return { externalMessageId: sent.messageId };
  }

  public async recall(externalMessageId: string): Promise<void> {
    const [chatId, messageId] = externalMessageId.includes(":")
      ? externalMessageId.split(":", 2)
      : ["0", externalMessageId];
    await this.transport.deleteMessage({ chatId: chatId!, messageId: messageId! });
  }

  private pruneExpiredCallbacks(now: number): void {
    for (const [k, entry] of this.callbackPayloads.entries()) {
      if (entry.expiresAt <= now) {
        this.callbackPayloads.delete(k);
      }
    }
    while (this.callbackPayloads.size >= MAX_FALLBACK_CALLBACK_ENTRIES) {
      const oldest = this.callbackPayloads.keys().next().value;
      if (oldest === undefined) break;
      this.callbackPayloads.delete(oldest);
    }
  }

  private encodeActionRows(res: OutboundResponse): TelegramButtonSpec[][] | undefined {
    if (!res.actions || res.actions.length === 0) return undefined;

    const now = Date.now();
    const rows: TelegramButtonSpec[][] = [];
    for (let i = 0; i < res.actions.length; i += 2) {
      const slice = res.actions.slice(i, i + 2);
      rows.push(
        slice.map((act) => {
          const compact = encodeCompactTelegramCallback(act.payload);
          if (compact) {
            return { text: act.label, callbackData: compact };
          }
          this.pruneExpiredCallbacks(now);
          const token = `cb_${randomBytes(8).toString("hex")}`; // Always 19 bytes (well under Telegram's 64-byte cap)
          this.callbackPayloads.set(token, {
            actionId: act.id,
            payload: act.payload,
            expiresAt: now + this.callbackTtlMs,
          });
          return { text: act.label, callbackData: token };
        }),
      );
    }
    return rows;
  }

  private async handleMessage(evt: TelegramRawMessage): Promise<void> {
    if (!this.onInbound) return;

    const attachments: InboundAttachment[] = [];
    if (evt.fileId && evt.fileKind && this.transport.downloadFile && this.artifactBridge) {
      const file = await this.transport.downloadFile(evt.fileId);
      const uploaded = await this.artifactBridge.upload({
        data: file.data,
        mimeType: evt.mimeType ?? file.mimeType,
        filename: evt.filename,
      });
      attachments.push({
        kind: evt.fileKind,
        artifactId: uploaded.artifactId,
        mime: uploaded.mimeType,
        filename: evt.filename,
      });
    }

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: evt.messageId,
      conversationKey: evt.chatId,
      threadKey: evt.threadId,
      sender: {
        id: evt.fromUserId,
        name: evt.fromName,
        isOwner: this.ownerSet.has(evt.fromUserId),
      },
      text: evt.text,
      attachments,
      timestamp: evt.timestampMs ?? Date.now(),
    });
  }

  private async handleCallback(evt: TelegramRawCallback): Promise<void> {
    if (!this.onInbound) return;
    const now = Date.now();
    let resolved = decodeCompactTelegramCallback(evt.data);
    if (!resolved) {
      const stored = this.callbackPayloads.get(evt.data);
      if (!stored) return;
      if (stored.expiresAt <= now) {
        this.callbackPayloads.delete(evt.data);
        return;
      }
      resolved = { actionId: stored.actionId, payload: stored.payload };
    }

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: `tg_cb_${evt.callbackQueryId}`,
      conversationKey: evt.chatId,
      threadKey: evt.threadId,
      sender: {
        id: evt.fromUserId,
        name: evt.fromName,
        isOwner: this.ownerSet.has(evt.fromUserId),
      },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: resolved.actionId,
        payload: resolved.payload,
      },
      timestamp: now,
    });
  }
}
