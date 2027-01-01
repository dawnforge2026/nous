import { randomBytes } from "node:crypto";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import type {
  ArtifactBridge,
  ChannelAdapter,
  ChannelAdapterHealthSnapshot,
  NonOwnerPolicyMode,
} from "@nous/channel-sdk";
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
  quotedMessage?: {
    id: string;
    senderName?: string;
    text: string;
  };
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
  callbackData?: string;
  url?: string;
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
  sendPhoto?(params: {
    chatId: string;
    threadId?: string;
    data: Buffer;
    mimeType: string;
    filename?: string;
    caption?: string;
  }): Promise<{ messageId: string }>;
  sendDocument?(params: {
    chatId: string;
    threadId?: string;
    data: Buffer;
    mimeType: string;
    filename?: string;
    caption?: string;
  }): Promise<{ messageId: string }>;
}

export interface TelegramChannelOptions {
  id?: string;
  botToken?: string;
  ownerUserIds: string[];
  artifactBridge?: ArtifactBridge;
  /** Optional custom transport (for offline tests). When omitted, uses grammY Long Polling. */
  transport?: TelegramTransport;
  /** Minimum interval (ms) between streaming message edits for the same editMessageId (default 1000ms). */
  editThrottleMs?: number;
  /** Idle TTL (ms) after which streaming edit states are evicted from memory (default 600_000ms). */
  editStateTtlMs?: number;
  /** Hard cap on concurrent tracked `streamingEdits` entries (default 2000). */
  maxStreamingEditEntries?: number;
  /**
   * Controls pre-auth attachment download behavior for non-owner senders.
   * When `"ignore"` (default), remote media/files from non-owners are never downloaded or uploaded.
   */
  nonOwnerMode?: NonOwnerPolicyMode;
  /**
   * Optional pre-download authorization hook. When provided, overrides `nonOwnerMode` for deciding
   * whether inbound attachments should be downloaded before dispatching the envelope.
   */
  shouldDownloadAttachment?: (ctx: {
    senderId: string;
    isOwner: boolean;
    chatId: string;
  }) => boolean;
}

export const MAX_TELEGRAM_TEXT_LENGTH = 4096;
export const MAX_TELEGRAM_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_EDIT_STATE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_STREAMING_EDIT_ENTRIES = 2_000;
const DEFAULT_TELEGRAM_RATE_LIMIT_RETRIES = 3;
const MAX_TELEGRAM_RETRY_AFTER_MS = 60_000;
const DEFAULT_POLLING_HEALTHY_RESET_MS = 60_000;

export const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: true,
  richCards: false,
  interactiveButtons: true,
  threads: true,
  attachments: true,
  recall: true,
  maxMessageBytes: 3800,
};

function isNonPublicIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return null;
  const parts = host.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function parseIpv6Groups(raw: string): number[] | null {
  const host = raw.split("%")[0] ?? "";
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".") && i === tokens.length - 1) {
        const ipv4 = parseIpv4Octets(tok);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegmentList(doubleColonParts[0]!);
  const right = parseSegmentList(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isNonPublicIpv6(groups: readonly number[]): boolean {
  if (groups.length !== 8) return true;
  const g0 = groups[0]!;
  // :: (unspecified)
  if (groups.every((g) => g === 0)) return true;
  // ::1 (loopback)
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  // fc00::/7 (unique local addresses fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local addresses fe80:: - febf::)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const g6 = groups[6]!;
    const g7 = groups[7]!;
    return isNonPublicIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  return false;
}

/**
 * Returns `true` ONLY for public `http:` / `https:` URLs accepted by Telegram inline URL buttons.
 * Rejects `localhost`, `*.localhost`, `*.local`, bare single-label hostnames, loopback/RFC1918/
 * link-local/ULA IPv4 & IPv6 literals to avoid Telegram API `400 BUTTON_URL_INVALID`.
 */
export function isTelegramPublicHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) return false;

  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    const ipv6 = parseIpv6Groups(rawHost.slice(1, -1));
    if (!ipv6) return false;
    return !isNonPublicIpv6(ipv6);
  }

  const host = rawHost.replace(/\.+$/, "");
  if (!host) return false;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local")
  ) {
    return false;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return !isNonPublicIpv4(ipv4);
  }

  if (host.includes(":")) {
    const ipv6 = parseIpv6Groups(host);
    if (!ipv6) return false;
    return !isNonPublicIpv6(ipv6);
  }

  // Reject bare single-label LAN hostnames (e.g. http://my-nas:4096)
  if (!host.includes(".")) {
    return false;
  }

  return true;
}

export function buildInlineKeyboard(rows?: TelegramButtonSpec[][]): InlineKeyboard | undefined {
  if (!rows || rows.length === 0) return undefined;
  const kb = new InlineKeyboard();
  let addedAny = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.length === 0) continue;
    if (addedAny) kb.row();
    for (const btn of row) {
      if (btn.url) {
        kb.url(btn.text, btn.url);
      } else if (btn.callbackData) {
        kb.text(btn.text, btn.callbackData);
      }
    }
    addedAny = true;
  }
  return addedAny ? kb : undefined;
}

function isTelegramMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /message is not modified/i.test(msg);
}

function isSilentNoReplyMarkdown(markdown: string): boolean {
  const trimmed = markdown.trim();
  return trimmed === "NO_REPLY" || trimmed === "`NO_REPLY`";
}

/**
 * Redacts Telegram Bot API credentials (`bot<token>` and raw `<token>`) from error messages/causes
 * so secrets never leak into logs, session events, or UI notifications.
 */
export function redactTelegramBotToken(text: string, botToken: string): string {
  if (!text) return text;
  let redacted = text;
  if (botToken) {
    redacted = redacted.split(`bot${botToken}`).join("bot[REDACTED]");
    redacted = redacted.split(botToken).join("[REDACTED]");
    const encoded = encodeURIComponent(botToken);
    if (encoded && encoded !== botToken) {
      redacted = redacted.split(`bot${encoded}`).join("bot[REDACTED]");
      redacted = redacted.split(encoded).join("[REDACTED]");
    }
  }
  redacted = redacted.replace(/\bbot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]");
  redacted = redacted.replace(/\bbot\d+%3A[A-Za-z0-9_%-]+/gi, "bot[REDACTED]");
  return redacted;
}

export function sanitizeTelegramError(
  err: unknown,
  botToken: string,
  prefix?: string,
  seen = new WeakSet<object>(),
): Error {
  let rawMsg: string;
  if (err instanceof Error) {
    rawMsg = err.message;
  } else if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message) {
      rawMsg = rec.message;
    } else if (typeof rec.description === "string" && rec.description) {
      rawMsg = rec.description;
    } else {
      rawMsg = String(err);
    }
  } else {
    rawMsg = String(err ?? "unknown error");
  }

  const safeMsg = redactTelegramBotToken(rawMsg, botToken);
  const message = prefix ? `${prefix}: ${safeMsg}` : safeMsg;

  let safeCause: Error | undefined;
  if (err && typeof err === "object" && !seen.has(err)) {
    seen.add(err);
    const rec = err as Record<string, unknown>;
    const nested =
      rec.cause !== undefined
        ? rec.cause
        : rec.error !== undefined && rec.error !== err
          ? rec.error
          : undefined;
    if (nested !== undefined) {
      safeCause = sanitizeTelegramError(nested, botToken, undefined, seen);
    }
  }

  const sanitized = safeCause ? new Error(message, { cause: safeCause }) : new Error(message);

  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const out = sanitized as Error & Record<string, unknown>;
    if (typeof rec.name === "string" && rec.name && rec.name !== "Error") {
      out.name = redactTelegramBotToken(rec.name, botToken);
    }
    if (typeof rec.error_code === "number" && Number.isFinite(rec.error_code)) {
      out.error_code = rec.error_code;
    }
    if (typeof rec.status === "number" && Number.isFinite(rec.status)) {
      out.status = rec.status;
    }
    if (typeof rec.code === "string" || typeof rec.code === "number") {
      out.code =
        typeof rec.code === "string" ? redactTelegramBotToken(rec.code, botToken) : rec.code;
    }
    if (typeof rec.description === "string") {
      out.description = redactTelegramBotToken(rec.description, botToken);
    }
    if (rec.parameters && typeof rec.parameters === "object") {
      const params = rec.parameters as Record<string, unknown>;
      if (typeof params.retry_after === "number" && Number.isFinite(params.retry_after)) {
        out.parameters = { retry_after: params.retry_after };
      }
    }
  }

  return sanitized;
}

function extractTelegramRetryAfterMs(err: unknown, attempt: number): number | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as Record<string, unknown>;
  const params =
    rec.parameters && typeof rec.parameters === "object"
      ? (rec.parameters as Record<string, unknown>)
      : undefined;
  const retryAfterParam = params?.retry_after;
  if (typeof retryAfterParam === "number" && Number.isFinite(retryAfterParam) && retryAfterParam > 0) {
    return Math.min(MAX_TELEGRAM_RETRY_AFTER_MS, Math.ceil(retryAfterParam * 1000));
  }

  const msg = err instanceof Error ? err.message : String(err ?? "");
  const msgMatch = /retry after\s+(\d+)/i.exec(msg);
  if (msgMatch) {
    const sec = Number(msgMatch[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(MAX_TELEGRAM_RETRY_AFTER_MS, Math.ceil(sec * 1000));
    }
  }

  const is429 =
    rec.error_code === 429 ||
    rec.status === 429 ||
    /\b429\b|too many requests/i.test(msg);
  if (!is429) return null;
  return Math.min(15_000, 1_000 * 2 ** attempt);
}

/**
 * Splits text so every chunk respects Telegram's hard 4096-character limit without
 * splitting UTF-16 surrogate pairs in half.
 */
export function splitTelegramText(
  text: string,
  maxChars = MAX_TELEGRAM_TEXT_LENGTH,
): string[] {
  const limit = Math.max(64, Math.trunc(maxChars));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (text.length - offset <= limit) {
      chunks.push(text.slice(offset));
      break;
    }
    let end = offset + limit;
    // Prefer splitting cleanly at a newline within the second half of the window
    const newlineIdx = text.lastIndexOf("\n", end);
    if (newlineIdx > offset + Math.floor(limit / 2)) {
      end = newlineIdx;
    }
    // Avoid splitting a UTF-16 surrogate pair
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && end > offset + 1) {
      end -= 1;
    }
    chunks.push(text.slice(offset, end));
    offset = text[end] === "\n" ? end + 1 : end;
  }
  return chunks;
}

export interface GrammyTransportOptions {
  /** Optional custom Bot instance (for offline testing of start crash guard / reply_to_message). */
  bot?: Bot;
  /** Base backoff delay (ms) before restarting crashed polling loop (default 1000ms). */
  restartBackoffBaseMs?: number;
  /** Duration (ms) polling must remain healthy before resetting `restartAttempt` to 0 (default 60_000ms). */
  healthyResetMs?: number;
  /** Maximum retries on Telegram HTTP 429 (`parameters.retry_after`) (default 3). */
  maxRateLimitRetries?: number;
  /** Maximum streaming download size cap in bytes for `downloadFile` (default 20 MiB). */
  maxDownloadBytes?: number;
  /** Optional custom `fetch` implementation for deterministic offline download tests. */
  fetchImpl?: typeof fetch;
  /** Optional custom sleep function for deterministic offline retry tests. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Optional error hook invoked when `bot.start()` rejects before backoff restart. */
  onPollingError?: (err: unknown, attempt: number, backoffMs: number) => void;
}

/**
 * Production Telegram transport built on `grammY` Long Polling (zero public IP needed).
 */
export function createGrammyTransport(
  botToken: string,
  opts: GrammyTransportOptions = {},
): TelegramTransport {
  const bot = opts.bot ?? new Bot(botToken);
  const restartBackoffBaseMs = Math.max(10, opts.restartBackoffBaseMs ?? 1_000);
  const healthyResetMs = Math.max(10, opts.healthyResetMs ?? DEFAULT_POLLING_HEALTHY_RESET_MS);
  const maxRateLimitRetries = Math.max(
    0,
    Math.trunc(opts.maxRateLimitRetries ?? DEFAULT_TELEGRAM_RATE_LIMIT_RETRIES),
  );
  const maxDownloadBytes = Math.max(
    1,
    Math.trunc(opts.maxDownloadBytes ?? MAX_TELEGRAM_DOWNLOAD_BYTES),
  );
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleepImpl =
    opts.sleepImpl ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
      }));

  let started = false;
  let stopped = false;
  let handlersRegistered = false;
  let activeHandlers: {
    onMessage: (evt: TelegramRawMessage) => Promise<void>;
    onCallback: (evt: TelegramRawCallback) => Promise<void>;
  } | null = null;
  let restartTimer: NodeJS.Timeout | null = null;
  let healthyResetTimer: NodeJS.Timeout | null = null;
  let restartAttempt = 0;

  const clearHealthyResetTimer = (): void => {
    if (healthyResetTimer) {
      clearTimeout(healthyResetTimer);
      healthyResetTimer = null;
    }
  };

  const withRateLimitRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        const delayMs = extractTelegramRetryAfterMs(err, attempt);
        if (delayMs !== null && attempt < maxRateLimitRetries && !stopped) {
          await sleepImpl(delayMs);
          continue;
        }
        throw sanitizeTelegramError(err, botToken);
      }
    }
  };

  const startPollingLoop = (): void => {
    if (stopped) return;
    clearHealthyResetTimer();
    healthyResetTimer = setTimeout(() => {
      healthyResetTimer = null;
      if (!stopped) {
        restartAttempt = 0;
      }
    }, healthyResetMs);
    healthyResetTimer.unref?.();

    void Promise.resolve(bot.start({ drop_pending_updates: false })).catch((err) => {
      clearHealthyResetTimer();
      if (stopped) return;
      restartAttempt += 1;
      const backoffMs = Math.min(30_000, restartBackoffBaseMs * 2 ** Math.min(restartAttempt - 1, 5));
      const safeErr = sanitizeTelegramError(err, botToken);
      if (opts.onPollingError) {
        opts.onPollingError(safeErr, restartAttempt, backoffMs);
      } else {
        console.error(
          `[telegram] polling crashed (attempt ${restartAttempt}); restarting in ${backoffMs}ms:`,
          safeErr.message,
        );
      }
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!stopped) {
          startPollingLoop();
        }
      }, backoffMs);
      restartTimer.unref?.();
    });
  };

  return {
    async start(handlers) {
      stopped = false;
      restartAttempt = 0;
      activeHandlers = handlers;

      if (!handlersRegistered) {
        handlersRegistered = true;

        bot.on("message", async (ctx) => {
          const current = activeHandlers;
          if (!current || stopped) return;
          const msg = ctx.message;
          const from = msg.from;
          const largestPhoto = msg.photo?.[msg.photo.length - 1];
          const doc = msg.document;
          const reply = msg.reply_to_message;
          const quotedMessage = reply
            ? {
                id: `tg_${msg.chat.id}_${reply.message_id}`,
                ...(reply.from?.username || reply.from?.first_name
                  ? { senderName: reply.from.username ?? reply.from.first_name }
                  : {}),
                text:
                  reply.text ??
                  reply.caption ??
                  (reply.photo
                    ? "[image]"
                    : reply.document
                      ? `[file: ${reply.document.file_name ?? "doc"}]`
                      : ""),
              }
            : undefined;

          await current.onMessage({
            messageId: `tg_${msg.chat.id}_${msg.message_id}`,
            chatId: String(msg.chat.id),
            threadId: msg.message_thread_id ? String(msg.message_thread_id) : undefined,
            fromUserId: from ? String(from.id) : "unknown",
            fromName: from?.username ?? from?.first_name ?? "unknown",
            text:
              msg.text ??
              msg.caption ??
              (largestPhoto ? "[image]" : doc ? `[file: ${doc.file_name ?? "doc"}]` : ""),
            fileId: largestPhoto?.file_id ?? doc?.file_id,
            fileKind: largestPhoto ? "image" : doc ? "file" : undefined,
            mimeType: largestPhoto ? "image/jpeg" : doc?.mime_type,
            filename: doc?.file_name,
            ...(quotedMessage ? { quotedMessage } : {}),
            timestampMs: msg.date * 1000,
          });
        });

        bot.on("callback_query:data", async (ctx) => {
          const current = activeHandlers;
          if (!current || stopped) return;
          const cq = ctx.callbackQuery;
          await ctx.answerCallbackQuery().catch(() => undefined);
          const msg = cq.message;
          await current.onCallback({
            callbackQueryId: cq.id,
            chatId: msg ? String(msg.chat.id) : String(cq.from.id),
            messageId: msg ? String(msg.message_id) : undefined,
            threadId:
              msg && "message_thread_id" in msg && msg.message_thread_id
                ? String(msg.message_thread_id)
                : undefined,
            fromUserId: String(cq.from.id),
            fromName: cq.from.username ?? cq.from.first_name ?? "unknown",
            data: cq.data,
          });
        });
      }

      started = true;
      startPollingLoop();
    },

    async stop() {
      stopped = true;
      activeHandlers = null;
      clearHealthyResetTimer();
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (started) {
        try {
          await bot.stop();
        } catch (err) {
          throw sanitizeTelegramError(err, botToken);
        } finally {
          started = false;
        }
      }
    },

    async sendMessage({ chatId, threadId, text, buttons }) {
      try {
        const res = await withRateLimitRetry(() =>
          bot.api.sendMessage(Number(chatId), text, {
            message_thread_id: threadId ? Number(threadId) : undefined,
            reply_markup: buildInlineKeyboard(buttons),
          }),
        );
        return { messageId: `${chatId}:${res.message_id}` };
      } catch (err) {
        throw sanitizeTelegramError(err, botToken);
      }
    },

    async editMessage({ chatId, messageId, text, buttons }) {
      const numericMsgId = Number(messageId.includes(":") ? messageId.split(":")[1] : messageId);
      try {
        await withRateLimitRetry(() =>
          bot.api.editMessageText(Number(chatId), numericMsgId, text, {
            reply_markup: buildInlineKeyboard(buttons),
          }),
        );
      } catch (err) {
        if (isTelegramMessageNotModifiedError(err)) {
          return;
        }
        throw sanitizeTelegramError(err, botToken);
      }
    },

    async deleteMessage({ chatId, messageId }) {
      const numericMsgId = Number(messageId.includes(":") ? messageId.split(":")[1] : messageId);
      try {
        await withRateLimitRetry(() => bot.api.deleteMessage(Number(chatId), numericMsgId));
      } catch (err) {
        throw sanitizeTelegramError(err, botToken);
      }
    },

    async sendPhoto({ chatId, threadId, data, filename, caption }) {
      try {
        const res = await withRateLimitRetry(() =>
          bot.api.sendPhoto(Number(chatId), new InputFile(data, filename ?? "image.png"), {
            message_thread_id: threadId ? Number(threadId) : undefined,
            ...(caption ? { caption } : {}),
          }),
        );
        return { messageId: `${chatId}:${res.message_id}` };
      } catch (err) {
        throw sanitizeTelegramError(err, botToken);
      }
    },

    async sendDocument({ chatId, threadId, data, filename, caption }) {
      try {
        const res = await withRateLimitRetry(() =>
          bot.api.sendDocument(Number(chatId), new InputFile(data, filename ?? "file.bin"), {
            message_thread_id: threadId ? Number(threadId) : undefined,
            ...(caption ? { caption } : {}),
          }),
        );
        return { messageId: `${chatId}:${res.message_id}` };
      } catch (err) {
        throw sanitizeTelegramError(err, botToken);
      }
    },

    async downloadFile(fileId) {
      let file: { file_path?: string };
      try {
        file = await withRateLimitRetry(() => bot.api.getFile(fileId));
      } catch (err) {
        throw sanitizeTelegramError(err, botToken);
      }
      if (!file.file_path) throw new Error(`Telegram file ${fileId} has no file_path`);
      const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
      let res: Response;
      try {
        res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      } catch (err) {
        throw sanitizeTelegramError(err, botToken, "Telegram file download failed");
      }
      if (!res.ok) throw new Error(`Telegram file download failed (${res.status})`);

      const declaredLength = res.headers.get("content-length");
      if (declaredLength !== null) {
        const parsedLength = Number(declaredLength);
        if (Number.isFinite(parsedLength) && parsedLength > maxDownloadBytes) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(
            `Telegram file ${fileId} exceeds maximum size cap of ${maxDownloadBytes} bytes`,
          );
        }
      }

      let data: Buffer;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxDownloadBytes) {
              await reader.cancel().catch(() => undefined);
              throw new Error(
                `Telegram file ${fileId} exceeds maximum size cap of ${maxDownloadBytes} bytes`,
              );
            }
            chunks.push(value);
          }
        } catch (err) {
          throw sanitizeTelegramError(err, botToken);
        } finally {
          reader.releaseLock();
        }
        data = Buffer.concat(chunks, totalBytes);
      } else {
        try {
          const arr = await res.arrayBuffer();
          if (arr.byteLength > maxDownloadBytes) {
            throw new Error(
              `Telegram file ${fileId} exceeds maximum size cap of ${maxDownloadBytes} bytes`,
            );
          }
          data = Buffer.from(arr);
        } catch (err) {
          throw sanitizeTelegramError(err, botToken);
        }
      }

      return {
        data,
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
  allow_tree: "t",
  reject: "r",
};

const CODE_TO_APPROVAL: Record<string, "allow_once" | "allow_session" | "allow_tree" | "reject"> = {
  o: "allow_once",
  s: "allow_session",
  t: "allow_tree",
  r: "reject",
};

/**
 * Encodes standard Nous approval, skill_draft, and browser_takeover button actions into
 * self-contained `<= 64`-byte Telegram `callback_data` tokens so buttons remain functional
 * across Hub restarts.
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

  if (
    payload.kind === "browser_takeover" &&
    typeof payload.takeoverId === "string" &&
    (payload.decision === "complete" || payload.decision === "cancel")
  ) {
    const takeoverId = payload.takeoverId.trim();
    const code = payload.decision === "complete" ? "c" : "x";
    if (takeoverId && !takeoverId.includes(":")) {
      const compact = `t:${code}:${takeoverId}`;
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
              : decision === "allow_tree"
                ? "approve_tree"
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

  if (data.startsWith("t:")) {
    const parts = data.split(":");
    if (parts.length === 3) {
      const [, code, takeoverId] = parts;
      if ((code === "c" || code === "x") && takeoverId) {
        const decision = code === "c" ? "complete" : "cancel";
        return {
          actionId: decision === "complete" ? "complete_takeover" : "cancel_takeover",
          payload: {
            kind: "browser_takeover",
            decision,
            takeoverId,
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
 * - Encodes approval/draft/takeover buttons as self-contained <=64-byte restart-safe `callback_data`,
 *   with TTL+FIFO bounded fallback storage for arbitrary custom actions
 * - Degrades private/localhost URL buttons to plain text lines to prevent Telegram `400 BUTTON_URL_INVALID`
 * - Strict `ownerUserIds` allowlist for `sender.isOwner`
 */
interface StreamingEditState {
  chatId: string;
  lastEditAt: number;
  lastSignature: string | null;
  pending: { text: string; buttons?: TelegramButtonSpec[][]; signature: string } | null;
  timer: NodeJS.Timeout | null;
  cleanupTimer: NodeJS.Timeout | null;
  inFlight: Promise<void> | null;
}

export class TelegramChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = TELEGRAM_CAPABILITIES;

  private readonly ownerSet: Set<string>;
  private readonly botToken: string;
  private readonly configuredAuth: boolean;
  private readonly transport: TelegramTransport;
  private readonly artifactBridge?: ArtifactBridge;
  private readonly callbackPayloads = new Map<string, StoredCallbackEntry>();
  private readonly callbackTtlMs: number;
  private readonly editThrottleMs: number;
  private readonly editStateTtlMs: number;
  private readonly maxStreamingEditEntries: number;
  private readonly nonOwnerMode: NonOwnerPolicyMode;
  private readonly shouldDownloadAttachment?: (ctx: {
    senderId: string;
    isOwner: boolean;
    chatId: string;
  }) => boolean;
  private readonly streamingEdits = new Map<string, StreamingEditState>();
  private connected = false;
  private lastInboundAt: number | null = null;
  private lastOutboundAt: number | null = null;
  private lastError: string | null = null;
  private onInbound?: (env: InboundEnvelope) => Promise<void>;

  constructor(opts: TelegramChannelOptions & { callbackTtlMs?: number }) {
    this.id = opts.id ?? "telegram";
    this.ownerSet = new Set(opts.ownerUserIds);
    this.botToken = opts.botToken ?? "";
    this.configuredAuth = Boolean(opts.transport || opts.botToken);
    this.artifactBridge = opts.artifactBridge;
    this.callbackTtlMs = opts.callbackTtlMs ?? DEFAULT_FALLBACK_CALLBACK_TTL_MS;
    this.editThrottleMs = opts.editThrottleMs ?? 1_000;
    this.editStateTtlMs = opts.editStateTtlMs ?? DEFAULT_EDIT_STATE_TTL_MS;
    this.maxStreamingEditEntries = Math.max(
      1,
      Math.trunc(opts.maxStreamingEditEntries ?? DEFAULT_MAX_STREAMING_EDIT_ENTRIES),
    );
    this.nonOwnerMode = opts.nonOwnerMode ?? "ignore";
    this.shouldDownloadAttachment = opts.shouldDownloadAttachment;
    if (opts.transport) {
      this.transport = opts.transport;
    } else {
      if (!opts.botToken) {
        throw new Error("TelegramChannelAdapter requires either `transport` or `botToken`");
      }
      this.transport = createGrammyTransport(opts.botToken, {
        onPollingError: (err, attempt, backoffMs) => {
          const safeErr = sanitizeTelegramError(err, this.botToken);
          this.lastError = safeErr.message;
          console.error(
            `[telegram] polling crashed (attempt ${attempt}); restarting in ${backoffMs}ms:`,
            safeErr.message,
          );
        },
      });
    }
  }

  public get trackedStreamingEditCount(): number {
    return this.streamingEdits.size;
  }

  public getHealthSnapshot(): ChannelAdapterHealthSnapshot {
    return {
      platform: "telegram",
      connected: this.connected,
      lastInboundAt: this.lastInboundAt,
      lastOutboundAt: this.lastOutboundAt,
      lastError: this.lastError,
      configuredAuth: this.configuredAuth,
    };
  }

  public async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
    try {
      await this.transport.start({
        onMessage: (evt) => this.handleMessage(evt),
        onCallback: (evt) => this.handleCallback(evt),
      });
      this.connected = true;
      this.lastError = null;
    } catch (err) {
      const safeErr = sanitizeTelegramError(err, this.botToken);
      this.connected = false;
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async stop(): Promise<void> {
    await this.flushStreamingEdits();
    for (const [key, state] of this.streamingEdits.entries()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.cleanupTimer) clearTimeout(state.cleanupTimer);
      this.streamingEdits.delete(key);
    }
    this.onInbound = undefined;
    this.connected = false;
    try {
      await this.transport.stop();
    } catch (err) {
      const safeErr = sanitizeTelegramError(err, this.botToken);
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async flushStreamingEdits(messageId?: string): Promise<void> {
    const keys = messageId ? [messageId] : [...this.streamingEdits.keys()];
    for (const key of keys) {
      const state = this.streamingEdits.get(key);
      if (!state) continue;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (state.cleanupTimer) {
        clearTimeout(state.cleanupTimer);
        state.cleanupTimer = null;
      }
      if (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (state.pending) {
        const pending = state.pending;
        state.pending = null;
        await this.dispatchEdit(key, state, pending.text, pending.buttons, pending.signature, true);
      }
      if (!state.timer && !state.inFlight && !state.pending) {
        this.streamingEdits.delete(key);
      }
    }
  }

  private scheduleEditStateEviction(messageId: string, state: StreamingEditState): void {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
    if (this.editStateTtlMs <= 0) return;
    state.cleanupTimer = setTimeout(() => {
      const current = this.streamingEdits.get(messageId);
      if (!current || current !== state) return;
      current.cleanupTimer = null;
      if (!current.timer && !current.inFlight && !current.pending) {
        this.streamingEdits.delete(messageId);
      }
    }, this.editStateTtlMs);
    state.cleanupTimer.unref?.();
  }

  private enforceStreamingEditsCap(): void {
    while (this.streamingEdits.size >= this.maxStreamingEditEntries) {
      // Prefer evicting an idle entry first; fall back to oldest entry if all are busy
      let victimKey: string | undefined;
      for (const [key, st] of this.streamingEdits.entries()) {
        if (!st.timer && !st.inFlight && !st.pending) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = this.streamingEdits.keys().next().value;
      }
      if (victimKey === undefined) break;
      const victim = this.streamingEdits.get(victimKey);
      if (victim) {
        if (victim.timer) clearTimeout(victim.timer);
        if (victim.cleanupTimer) clearTimeout(victim.cleanupTimer);
      }
      this.streamingEdits.delete(victimKey);
    }
  }

  private async dispatchEdit(
    messageId: string,
    state: StreamingEditState,
    text: string,
    buttons: TelegramButtonSpec[][] | undefined,
    signature: string,
    evictWhenIdle: boolean,
  ): Promise<void> {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
    if (state.lastSignature === signature) {
      if (!state.timer && !state.pending && !state.inFlight) {
        if (evictWhenIdle) {
          this.streamingEdits.delete(messageId);
        } else {
          this.scheduleEditStateEviction(messageId, state);
        }
      }
      return;
    }
    state.lastEditAt = Date.now();
    const p = this.transport
      .editMessage({
        chatId: state.chatId,
        messageId,
        text,
        buttons,
      })
      .then(() => {
        state.lastSignature = signature;
      })
      .catch((err) => {
        if (isTelegramMessageNotModifiedError(err)) {
          state.lastSignature = signature;
          return;
        }
        const safeErr = sanitizeTelegramError(err, this.botToken);
        this.lastError = safeErr.message;
        throw safeErr;
      });
    state.inFlight = p;
    try {
      await p;
    } finally {
      if (state.inFlight === p) {
        state.inFlight = null;
      }
      if (
        this.streamingEdits.get(messageId) === state &&
        !state.timer &&
        !state.pending &&
        !state.inFlight
      ) {
        if (evictWhenIdle) {
          this.streamingEdits.delete(messageId);
        } else {
          this.scheduleEditStateEviction(messageId, state);
        }
      }
    }
  }

  private async sendThrottledEdit(
    chatId: string,
    messageId: string,
    text: string,
    buttons: TelegramButtonSpec[][] | undefined,
    isTerminal: boolean,
  ): Promise<void> {
    const signature = JSON.stringify({ text, buttons });
    let state = this.streamingEdits.get(messageId);
    if (!state) {
      this.enforceStreamingEditsCap();
      state = {
        chatId,
        lastEditAt: 0,
        lastSignature: null,
        pending: null,
        timer: null,
        cleanupTimer: null,
        inFlight: null,
      };
      this.streamingEdits.set(messageId, state);
    }

    if (isTerminal || this.editThrottleMs <= 0) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pending = null;
      if (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (this.streamingEdits.get(messageId) !== state) {
        this.streamingEdits.set(messageId, state);
      }
      await this.dispatchEdit(messageId, state, text, buttons, signature, isTerminal);
      return;
    }

    const elapsed = Date.now() - state.lastEditAt;
    if (elapsed >= this.editThrottleMs && !state.timer && !state.inFlight) {
      await this.dispatchEdit(messageId, state, text, buttons, signature, false);
      return;
    }

    state.pending = { text, buttons, signature };
    if (!state.timer) {
      const waitMs = Math.max(1, this.editThrottleMs - elapsed);
      state.timer = setTimeout(() => {
        const st = this.streamingEdits.get(messageId);
        if (!st) return;
        st.timer = null;
        if (st.pending) {
          const latest = st.pending;
          st.pending = null;
          void this.dispatchEdit(
            messageId,
            st,
            latest.text,
            latest.buttons,
            latest.signature,
            false,
          ).catch(() => undefined);
        }
      }, waitMs);
      state.timer.unref?.();
    }
  }

  private async deliverOutboundArtifacts(res: OutboundResponse): Promise<boolean> {
    if (!res.artifactIds || res.artifactIds.length === 0 || !this.artifactBridge) {
      return false;
    }
    let hadError = false;
    for (const artId of res.artifactIds) {
      try {
        const fetched = (await this.artifactBridge.download(artId)) as {
          data: Buffer;
          mimeType: string;
          filename?: string;
        };
        const isImage = fetched.mimeType.toLowerCase().startsWith("image/");
        if (isImage && this.transport.sendPhoto) {
          await this.transport.sendPhoto({
            chatId: res.conversationKey,
            threadId: res.threadKey,
            data: fetched.data,
            mimeType: fetched.mimeType,
            filename: fetched.filename,
          });
        } else if (this.transport.sendDocument) {
          await this.transport.sendDocument({
            chatId: res.conversationKey,
            threadId: res.threadKey,
            data: fetched.data,
            mimeType: fetched.mimeType,
            filename: fetched.filename,
          });
        }
      } catch (err) {
        // Per-artifact isolation: failure on one artifact never blocks remaining artifacts or text
        hadError = true;
        this.lastError = sanitizeTelegramError(err, this.botToken).message;
      }
    }
    return hadError;
  }

  public async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    if (
      isSilentNoReplyMarkdown(res.markdown) &&
      (!res.actions || res.actions.length === 0) &&
      (!res.artifactIds || res.artifactIds.length === 0)
    ) {
      return { externalMessageId: "suppressed_no_reply" };
    }

    const { buttons, fallbackLines } = this.encodeActionRows(res);
    const text =
      fallbackLines.length > 0
        ? `${res.markdown}\n\n${fallbackLines.join("\n")}`
        : res.markdown;
    const chunks = splitTelegramText(text, MAX_TELEGRAM_TEXT_LENGTH);

    try {
      if (res.editMessageId) {
        const isTerminal = Boolean(res.isFinal || (res.actions && res.actions.length > 0));
        const hasOverflow = chunks.length > 1;
        await this.sendThrottledEdit(
          res.conversationKey,
          res.editMessageId,
          chunks[0]!,
          hasOverflow ? undefined : buttons,
          isTerminal,
        );
        if (isTerminal && hasOverflow) {
          for (let i = 1; i < chunks.length; i += 1) {
            const isLast = i === chunks.length - 1;
            await this.transport.sendMessage({
              chatId: res.conversationKey,
              threadId: res.threadKey,
              text: chunks[i]!,
              buttons: isLast ? buttons : undefined,
            });
          }
        }
        let hadArtifactError = false;
        if (isTerminal && res.artifactIds && res.artifactIds.length > 0) {
          hadArtifactError = await this.deliverOutboundArtifacts(res);
        }
        this.lastOutboundAt = Date.now();
        if (!hadArtifactError) this.lastError = null;
        return { externalMessageId: res.editMessageId };
      }

      const hadArtifactError = await this.deliverOutboundArtifacts(res);
      let lastSentId = "";
      for (let i = 0; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        const sent = await this.transport.sendMessage({
          chatId: res.conversationKey,
          threadId: res.threadKey,
          text: chunks[i]!,
          buttons: isLast ? buttons : undefined,
        });
        lastSentId = sent.messageId;
      }
      this.lastOutboundAt = Date.now();
      if (!hadArtifactError) this.lastError = null;
      return { externalMessageId: lastSentId };
    } catch (err) {
      const safeErr = sanitizeTelegramError(err, this.botToken);
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async recall(externalMessageId: string): Promise<void> {
    const [chatId, messageId] = externalMessageId.includes(":")
      ? externalMessageId.split(":", 2)
      : ["0", externalMessageId];
    try {
      await this.transport.deleteMessage({ chatId: chatId!, messageId: messageId! });
    } catch (err) {
      const safeErr = sanitizeTelegramError(err, this.botToken);
      this.lastError = safeErr.message;
      throw safeErr;
    }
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

  private encodeActionRows(
    res: OutboundResponse,
  ): { buttons?: TelegramButtonSpec[][]; fallbackLines: string[] } {
    if (!res.actions || res.actions.length === 0) {
      return { buttons: undefined, fallbackLines: [] };
    }

    const now = Date.now();
    const rendered: TelegramButtonSpec[] = [];
    const fallbackLines: string[] = [];

    for (const act of res.actions) {
      if (typeof act.url === "string" && act.url.trim().length > 0) {
        const cleanUrl = act.url.trim();
        if (isTelegramPublicHttpUrl(cleanUrl)) {
          rendered.push({ text: act.label, url: cleanUrl });
        } else {
          fallbackLines.push(`${act.label}: ${cleanUrl}`);
        }
        continue;
      }

      const compact = encodeCompactTelegramCallback(act.payload);
      if (compact) {
        rendered.push({ text: act.label, callbackData: compact });
        continue;
      }

      this.pruneExpiredCallbacks(now);
      const token = `cb_${randomBytes(8).toString("hex")}`; // Always 19 bytes (well under Telegram's 64-byte cap)
      this.callbackPayloads.set(token, {
        actionId: act.id,
        payload: act.payload,
        expiresAt: now + this.callbackTtlMs,
      });
      rendered.push({ text: act.label, callbackData: token });
    }

    if (rendered.length === 0) {
      return { buttons: undefined, fallbackLines };
    }

    const rows: TelegramButtonSpec[][] = [];
    for (let i = 0; i < rendered.length; i += 2) {
      rows.push(rendered.slice(i, i + 2));
    }
    return { buttons: rows, fallbackLines };
  }

  private async handleMessage(evt: TelegramRawMessage): Promise<void> {
    if (!this.onInbound) return;
    this.lastInboundAt = Date.now();

    const isOwner = this.ownerSet.has(evt.fromUserId);
    const allowMediaDownload = this.shouldDownloadAttachment
      ? this.shouldDownloadAttachment({ senderId: evt.fromUserId, isOwner, chatId: evt.chatId })
      : isOwner || this.nonOwnerMode !== "ignore";

    const attachments: InboundAttachment[] = [];
    if (
      allowMediaDownload &&
      evt.fileId &&
      evt.fileKind &&
      this.transport.downloadFile &&
      this.artifactBridge
    ) {
      try {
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
      } catch (err) {
        // Non-fatal attachment isolation: failed/oversized download or upload must never drop the text message
        const safeErr = sanitizeTelegramError(err, this.botToken);
        this.lastError = safeErr.message;
      }
    }

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: evt.messageId,
      conversationKey: evt.chatId,
      threadKey: evt.threadId,
      sender: {
        id: evt.fromUserId,
        name: evt.fromName,
        isOwner,
      },
      text: evt.text,
      attachments,
      ...(evt.quotedMessage ? { quotedMessage: evt.quotedMessage } : {}),
      timestamp: evt.timestampMs ?? Date.now(),
    });
  }

  private async handleCallback(evt: TelegramRawCallback): Promise<void> {
    if (!this.onInbound) return;
    this.lastInboundAt = Date.now();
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
