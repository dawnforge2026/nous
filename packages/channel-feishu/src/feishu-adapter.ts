import * as lark from "@larksuiteoapi/node-sdk";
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
import { buildFeishuCard20 } from "./card-builder.js";

export interface FeishuRawMessageEvent {
  messageId: string;
  chatId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  senderOpenId: string;
  senderName?: string;
  messageType: string;
  contentJson: string;
  createTimeMs?: number;
}

export interface FeishuRawCardActionEvent {
  callbackId: string;
  chatId: string;
  messageId?: string;
  threadId?: string;
  operatorOpenId: string;
  operatorName?: string;
  actionValue: Record<string, unknown>;
}

export type FeishuCardActionOutcome = "accepted" | "blocked" | "duplicate" | "failed";

export interface FeishuTransport {
  start(handlers: {
    onMessage: (evt: FeishuRawMessageEvent) => Promise<void>;
    onCardAction: (evt: FeishuRawCardActionEvent) => Promise<void>;
    /** Optional structured callback handler returning outcome for Card 2.0 toast rendering. */
    onCardActionWithOutcome?: (evt: FeishuRawCardActionEvent) => Promise<FeishuCardActionOutcome>;
  }): Promise<void>;
  stop(): Promise<void>;
  sendInteractiveCard(params: {
    chatId: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    cardJson: string;
  }): Promise<{ messageId: string }>;
  patchInteractiveCard(params: { messageId: string; cardJson: string }): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  downloadResource?(params: {
    messageId: string;
    fileKey: string;
    type: "image" | "file";
    maxBytes?: number;
  }): Promise<{ data: Buffer; mimeType: string; filename?: string }>;
  sendImageBuffer?(params: {
    chatId: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    data: Buffer;
    mimeType: string;
  }): Promise<{ messageId: string }>;
  /** Fetch plain text summary of a quoted/replied parent message (`parent_id`). */
  getMessageText?(messageId: string): Promise<string | null>;
  /** Fetch child message items inside a `merge_forward` container message. */
  listMergeForwardMessages?(messageId: string): Promise<FeishuRawMessageEvent[]>;
}

export interface FeishuChannelOptions {
  id?: string;
  appId?: string;
  appSecret?: string;
  ownerOpenIds: string[];
  artifactBridge?: ArtifactBridge;
  /** Optional custom transport (for offline contract tests). When omitted, uses official @larksuiteoapi/node-sdk WSClient. */
  transport?: FeishuTransport;
  /**
   * Short-window debounce (ms) merging an inbound image with an immediately following text
   * message from the same sender/chat/thread into one envelope (prevents orphan-image double triggers).
   * Defaults to `600` ms for live Lark SDK transport, `0` when using a custom mock transport unless set.
   */
  mediaDebounceMs?: number;
  /**
   * Minimum interval (ms) between streaming Card 2.0 PATCH updates for the same `editMessageId`
   * to respect Feishu API rate limits. Defaults to `800` ms.
   */
  patchThrottleMs?: number;
  /**
   * Idle TTL (ms) after which finished streaming PATCH state entries are evicted from memory.
   * Defaults to `600_000` (10 minutes).
   */
  patchStateTtlMs?: number;
  /** Hard cap on concurrent tracked `streamingPatches` entries (default 2000). */
  maxStreamingPatchEntries?: number;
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

export const FEISHU_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: true,
  richCards: true,
  interactiveButtons: true,
  threads: true,
  attachments: true,
  recall: true,
  maxMessageBytes: 24_000,
};

const MAX_MERGE_FORWARD_DEPTH = 4;
const MAX_THREAD_REPLY_TARGETS = 5_000;
const MAX_RECENT_MERGED_MESSAGE_IDS = 2_000;
const DEFAULT_MAX_STREAMING_PATCH_ENTRIES = 2_000;
const CARD_ACTION_CALLBACK_BUDGET_MS = 1_500;
const LARK_RATE_LIMIT_CODE = 99991400;
const DEFAULT_LARK_RATE_LIMIT_RETRIES = 3;
const DEFAULT_LARK_RATE_LIMIT_BASE_DELAY_MS = 500;
const MAX_LARK_RATE_LIMIT_DELAY_MS = 30_000;
export const MAX_POST_EMBEDDED_IMAGES = 10;
export const MAX_INBOUND_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_INBOUND_FILE_BYTES = 50 * 1024 * 1024;

function detectImageMimeFromBytes(data: Buffer, fallback = "image/png"): string {
  if (data.byteLength >= 8) {
    if (
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    ) {
      return "image/png";
    }
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      data[0] === 0x47 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x38
    ) {
      return "image/gif";
    }
    if (
      data.byteLength >= 12 &&
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50
    ) {
      return "image/webp";
    }
  }
  return fallback;
}

function imageExtensionForMime(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpeg" || base === "image/jpg") return "jpg";
  if (base === "image/webp") return "webp";
  if (base === "image/gif") return "gif";
  return "png";
}

interface LarkApiResponseLike {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
  image_key?: string;
}

export interface LarkSdkClientLike {
  im: {
    message: {
      reply: (payload: {
        path: { message_id: string };
        data: { msg_type: string; content: string; reply_in_thread?: boolean };
      }) => Promise<LarkApiResponseLike>;
      create: (payload: {
        params: { receive_id_type: "chat_id" };
        data: { receive_id: string; msg_type: string; content: string };
      }) => Promise<LarkApiResponseLike>;
      patch: (payload: {
        path: { message_id: string };
        data: { content: string };
      }) => Promise<LarkApiResponseLike>;
      delete: (payload: { path: { message_id: string } }) => Promise<LarkApiResponseLike>;
      get: (payload: { path: { message_id: string } }) => Promise<LarkApiResponseLike>;
    };
    image: {
      create: (payload: {
        data: { image_type: "message" | "avatar"; image: Buffer };
      }) => Promise<LarkApiResponseLike | null>;
    };
    messageResource: {
      get: (payload: {
        path: { message_id: string; file_key: string };
        params: { type: string };
      }) => Promise<{ getReadableStream: () => AsyncIterable<Buffer | Uint8Array> }>;
    };
  };
}

export interface LarkWsClientLike {
  start: (params: { eventDispatcher: lark.EventDispatcher }) => Promise<void>;
  close: (params?: { force?: boolean }) => void;
}

function isFeishuLarkMessageId(id: string | undefined): id is string {
  return Boolean(id && id.startsWith("om_") && !id.startsWith("omt_"));
}

function assertLarkApiOk(operation: string, res: LarkApiResponseLike | null | undefined): void {
  if (res && typeof res.code === "number" && res.code !== 0) {
    throw new Error(`Feishu SDK ${operation} failed (code ${res.code}): ${res.msg ?? "unknown error"}`);
  }
}

function extractRawContentSummary(messageType: string, contentJson: string): string {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(contentJson) as Record<string, unknown>;
  } catch {
    return contentJson.trim();
  }
  if (messageType === "text") {
    return String(parsed.text ?? "").trim();
  }
  if (messageType === "post") {
    return extractPostPlainText(parsed);
  }
  if (messageType === "image") {
    return "[image]";
  }
  if (messageType === "file") {
    const filename = typeof parsed.file_name === "string" ? parsed.file_name : String(parsed.file_key ?? "file");
    return `[file: ${filename}]`;
  }
  if (messageType === "merge_forward") {
    return "[merge_forward]";
  }
  return String(parsed.text ?? `[${messageType}]`).trim();
}

function isSilentNoReplyMarkdown(markdown: string): boolean {
  const trimmed = markdown.trim();
  return trimmed === "NO_REPLY" || trimmed === "`NO_REPLY`";
}

function parseRetryAfterHeaderMs(rawHeader: unknown): number | null {
  if (typeof rawHeader === "number" && Number.isFinite(rawHeader) && rawHeader >= 0) {
    return Math.min(MAX_LARK_RATE_LIMIT_DELAY_MS, Math.ceil(rawHeader * 1000));
  }
  if (typeof rawHeader === "string") {
    const trimmed = rawHeader.trim();
    if (!trimmed) return null;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber) && asNumber >= 0) {
      return Math.min(MAX_LARK_RATE_LIMIT_DELAY_MS, Math.ceil(asNumber * 1000));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.min(MAX_LARK_RATE_LIMIT_DELAY_MS, Math.max(0, parsedDate - Date.now()));
    }
  }
  return null;
}

function extractHeaderCaseInsensitive(
  headers: unknown,
  targetName: string,
): unknown {
  if (!headers || typeof headers !== "object") return undefined;
  const lower = targetName.toLowerCase();
  if ("get" in headers && typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get: (k: string) => unknown }).get(lower);
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function getLarkRateLimitDelayMs(
  errOrRes: unknown,
  attempt: number,
  baseDelayMs: number,
): number | null {
  if (!errOrRes || typeof errOrRes !== "object") return null;
  const rec = errOrRes as Record<string, unknown>;
  const resp =
    rec.response && typeof rec.response === "object"
      ? (rec.response as Record<string, unknown>)
      : undefined;
  const respData =
    resp?.data && typeof resp.data === "object"
      ? (resp.data as Record<string, unknown>)
      : undefined;

  const isRateLimited =
    rec.code === LARK_RATE_LIMIT_CODE ||
    rec.status === 429 ||
    resp?.status === 429 ||
    respData?.code === LARK_RATE_LIMIT_CODE ||
    (errOrRes instanceof Error && /\b429\b|99991400|rate.?limit/i.test(errOrRes.message));

  if (!isRateLimited) return null;

  const retryAfterRaw =
    extractHeaderCaseInsensitive(resp?.headers, "retry-after") ??
    extractHeaderCaseInsensitive(rec.headers, "retry-after") ??
    rec.retryAfter;
  const retryAfterMs = parseRetryAfterHeaderMs(retryAfterRaw);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  return Math.min(MAX_LARK_RATE_LIMIT_DELAY_MS, baseDelayMs * 2 ** attempt);
}

function isFeishuCardActionOutcome(val: unknown): val is FeishuCardActionOutcome {
  return val === "accepted" || val === "blocked" || val === "duplicate" || val === "failed";
}

/**
 * Redacts Feishu/Lark credentials (`appSecret`, URL-encoded form, `app_secret`,
 * `tenant_access_token`, `app_access_token`, `Bearer ...`, etc.) from strings
 * so secrets never leak into thrown errors, logs, or `/api/v1/channels` telemetry.
 */
export function redactFeishuSecret(text: string, appSecret?: string): string {
  if (!text) return text;
  let redacted = text;
  if (appSecret) {
    redacted = redacted.split(appSecret).join("[REDACTED]");
    const encoded = encodeURIComponent(appSecret);
    if (encoded && encoded !== appSecret) {
      redacted = redacted.split(encoded).join("[REDACTED]");
    }
  }
  redacted = redacted.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  redacted = redacted.replace(
    /("(?:app_secret|tenant_access_token|app_access_token|user_access_token|verification_token|encrypt_key)"\s*:\s*")([^"]*)(")/gi,
    "$1[REDACTED]$3",
  );
  redacted = redacted.replace(
    /(\b(?:app_secret|tenant_access_token|app_access_token|user_access_token|verification_token|encrypt_key)\s*[=:]\s*)([^\s,&;"'})\]]+)/gi,
    "$1[REDACTED]",
  );
  return redacted;
}

/**
 * Returns a fresh Error whose message, cause, and scalar metadata have all Feishu secrets
 * stripped (and drops Axios-style `config`/`request`/`response` objects that may carry credentials).
 */
export function sanitizeFeishuError(
  err: unknown,
  appSecret?: string,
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
    } else if (typeof rec.msg === "string" && rec.msg) {
      rawMsg = rec.msg;
    } else {
      rawMsg = String(err);
    }
  } else {
    rawMsg = String(err ?? "unknown error");
  }

  const safeMsg = redactFeishuSecret(rawMsg, appSecret);
  const message = prefix ? `${prefix}: ${safeMsg}` : safeMsg;

  let safeCause: Error | undefined;
  if (err && typeof err === "object" && !seen.has(err)) {
    seen.add(err);
    const rec = err as Record<string, unknown>;
    if (rec.cause !== undefined) {
      safeCause = sanitizeFeishuError(rec.cause, appSecret, undefined, seen);
    }
  }

  const sanitized = safeCause ? new Error(message, { cause: safeCause }) : new Error(message);

  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const out = sanitized as Error & Record<string, unknown>;
    if (typeof rec.name === "string" && rec.name && rec.name !== "Error") {
      out.name = redactFeishuSecret(rec.name, appSecret);
    }
    if (typeof rec.code === "string" || typeof rec.code === "number") {
      out.code =
        typeof rec.code === "string" ? redactFeishuSecret(rec.code, appSecret) : rec.code;
    }
    if (typeof rec.status === "number" && Number.isFinite(rec.status)) {
      out.status = rec.status;
    }
  }

  return sanitized;
}

function toastForCardActionOutcome(outcome: FeishuCardActionOutcome): {
  type: "info" | "warning" | "error";
  content: string;
} {
  switch (outcome) {
    case "blocked":
      return { type: "warning", content: "Unauthorized" };
    case "duplicate":
      return { type: "info", content: "Action already processed" };
    case "failed":
      return { type: "error", content: "Action failed" };
    case "accepted":
    default:
      return { type: "info", content: "Action received" };
  }
}

/**
 * Creates a production Feishu transport using official `@larksuiteoapi/node-sdk`:
 * - Outbound-only `WSClient` long connection (zero public IP / zero inbound webhook ports)
 * - Card 2.0 sending/patching (`reply_in_thread`, never passing `omt_...` to `im.message.reply`),
 *   outbound image upload (`im.image.create`), Card 2.0 callback `toast` ack, resource download,
 *   quoted/merge-forward message lookup, bounded 429/`99991400` retry with `Retry-After` backoff,
 *   strict SDK `code !== 0` checking, and 2-minute message recall.
 */
export function createLarkSdkTransport(opts: {
  appId: string;
  appSecret: string;
  /** Optional injected Lark SDK client (for deterministic unit testing without live network calls). */
  client?: LarkSdkClientLike;
  /** Optional WSClient factory (for testing registered event dispatcher handlers offline). */
  wsClientFactory?: () => LarkWsClientLike;
  /** Maximum retries on HTTP 429 or Lark rate-limit code 99991400 (default 3). */
  maxRateLimitRetries?: number;
  /** Base exponential backoff delay (ms) when Retry-After header is absent (default 500ms). */
  rateLimitBaseDelayMs?: number;
  /** Optional custom sleep function for deterministic offline tests. */
  sleepImpl?: (ms: number) => Promise<void>;
}): FeishuTransport {
  const client: LarkSdkClientLike =
    opts.client ??
    (new lark.Client({
      appId: opts.appId,
      appSecret: opts.appSecret,
    }) as unknown as LarkSdkClientLike);
  const maxRateLimitRetries = Math.max(0, Math.trunc(opts.maxRateLimitRetries ?? DEFAULT_LARK_RATE_LIMIT_RETRIES));
  const rateLimitBaseDelayMs = Math.max(1, opts.rateLimitBaseDelayMs ?? DEFAULT_LARK_RATE_LIMIT_BASE_DELAY_MS);
  const sleepImpl =
    opts.sleepImpl ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
      }));
  let wsClient: LarkWsClientLike | null = null;

  const withRateLimitRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await fn();
        const delayMs = getLarkRateLimitDelayMs(res, attempt, rateLimitBaseDelayMs);
        if (delayMs !== null && attempt < maxRateLimitRetries) {
          await sleepImpl(delayMs);
          continue;
        }
        return res;
      } catch (err) {
        const delayMs = getLarkRateLimitDelayMs(err, attempt, rateLimitBaseDelayMs);
        if (delayMs !== null && attempt < maxRateLimitRetries) {
          await sleepImpl(delayMs);
          continue;
        }
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    }
  };

  return {
    async start(handlers) {
      const dispatcher = new lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data: Record<string, unknown>) => {
          const message = (data.message ?? {}) as Record<string, unknown>;
          const sender = (data.sender ?? {}) as Record<string, unknown>;
          const senderId = (sender.sender_id ?? {}) as Record<string, unknown>;
          await handlers.onMessage({
            messageId: String(message.message_id ?? ""),
            chatId: String(message.chat_id ?? ""),
            rootId: message.root_id ? String(message.root_id) : undefined,
            parentId: message.parent_id ? String(message.parent_id) : undefined,
            threadId: message.thread_id ? String(message.thread_id) : undefined,
            senderOpenId: String(senderId.open_id ?? "unknown"),
            messageType: String(message.message_type ?? "text"),
            contentJson: String(message.content ?? "{}"),
            createTimeMs: message.create_time ? Number(message.create_time) : Date.now(),
          });
        },
        "card.action.trigger": async (data: Record<string, unknown>) => {
          const operator = (data.operator ?? {}) as Record<string, unknown>;
          const action = (data.action ?? {}) as Record<string, unknown>;
          const context = (data.context ?? {}) as Record<string, unknown>;
          const actionValue = (action.value ?? {}) as Record<string, unknown>;
          const embeddedThreadKey =
            typeof actionValue.threadKey === "string" && actionValue.threadKey.trim()
              ? actionValue.threadKey.trim()
              : undefined;
          const payload: FeishuRawCardActionEvent = {
            callbackId: String(data.token ?? `cb_${Date.now()}`),
            chatId: String(context.open_chat_id ?? ""),
            messageId: context.open_message_id ? String(context.open_message_id) : undefined,
            threadId: context.open_thread_id
              ? String(context.open_thread_id)
              : embeddedThreadKey,
            operatorOpenId: String(operator.open_id ?? "unknown"),
            actionValue,
          };

          // Feishu Card 2.0 requires a valid callback payload within 3s; bound await and always return an accurate toast.
          let outcome: FeishuCardActionOutcome = "accepted";
          let budgetTimer: NodeJS.Timeout | undefined;
          const cardHandler = handlers.onCardActionWithOutcome ?? handlers.onCardAction;
          const actionPromise = (async () => {
            try {
              const res = await cardHandler(payload);
              if (isFeishuCardActionOutcome(res)) {
                outcome = res;
              }
            } catch {
              outcome = "failed";
            }
          })();
          try {
            await Promise.race([
              actionPromise,
              new Promise<void>((resolveWait) => {
                budgetTimer = setTimeout(resolveWait, CARD_ACTION_CALLBACK_BUDGET_MS);
                budgetTimer.unref?.();
              }),
            ]);
          } finally {
            if (budgetTimer) clearTimeout(budgetTimer);
          }

          return {
            toast: toastForCardActionOutcome(outcome),
          };
        },
      });

      wsClient =
        opts.wsClientFactory?.() ??
        (new lark.WSClient({
          appId: opts.appId,
          appSecret: opts.appSecret,
          loggerLevel: lark.LoggerLevel.warn,
        }) as unknown as LarkWsClientLike);
      try {
        await wsClient.start({ eventDispatcher: dispatcher });
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async stop() {
      try {
        wsClient?.close({ force: true });
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      } finally {
        wsClient = null;
      }
    },

    async sendInteractiveCard({ chatId, replyToMessageId, replyInThread, cardJson }) {
      try {
        const validReplyId = isFeishuLarkMessageId(replyToMessageId) ? replyToMessageId : undefined;
        if (validReplyId) {
          const res = await withRateLimitRetry(() =>
            client.im.message.reply({
              path: { message_id: validReplyId },
              data: {
                msg_type: "interactive",
                content: cardJson,
                ...(replyInThread ? { reply_in_thread: true } : {}),
              },
            }),
          );
          assertLarkApiOk("im.message.reply", res);
          return { messageId: String(res.data?.message_id ?? `lark_${Date.now()}`) };
        }
        const res = await withRateLimitRetry(() =>
          client.im.message.create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: chatId,
              msg_type: "interactive",
              content: cardJson,
            },
          }),
        );
        assertLarkApiOk("im.message.create", res);
        return { messageId: String(res.data?.message_id ?? `lark_${Date.now()}`) };
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async sendImageBuffer({ chatId, replyToMessageId, replyInThread, data }) {
      try {
        const uploaded = await withRateLimitRetry(() =>
          client.im.image.create({
            data: {
              image_type: "message",
              image: data,
            },
          }),
        );
        assertLarkApiOk("im.image.create", uploaded);
        const imageKey =
          (typeof uploaded?.image_key === "string" && uploaded.image_key) ||
          (typeof uploaded?.data?.image_key === "string" && uploaded.data.image_key) ||
          "";
        if (!imageKey) {
          throw new Error("Feishu SDK im.image.create returned empty image_key");
        }

        const content = JSON.stringify({ image_key: imageKey });
        const validReplyId = isFeishuLarkMessageId(replyToMessageId) ? replyToMessageId : undefined;
        if (validReplyId) {
          const res = await withRateLimitRetry(() =>
            client.im.message.reply({
              path: { message_id: validReplyId },
              data: {
                msg_type: "image",
                content,
                ...(replyInThread ? { reply_in_thread: true } : {}),
              },
            }),
          );
          assertLarkApiOk("im.message.reply(image)", res);
          return { messageId: String(res.data?.message_id ?? `lark_img_${Date.now()}`) };
        }
        const res = await withRateLimitRetry(() =>
          client.im.message.create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: chatId,
              msg_type: "image",
              content,
            },
          }),
        );
        assertLarkApiOk("im.message.create(image)", res);
        return { messageId: String(res.data?.message_id ?? `lark_img_${Date.now()}`) };
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async patchInteractiveCard({ messageId, cardJson }) {
      try {
        const res = await withRateLimitRetry(() =>
          client.im.message.patch({
            path: { message_id: messageId },
            data: { content: cardJson },
          }),
        );
        assertLarkApiOk("im.message.patch", res);
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async deleteMessage(messageId) {
      try {
        const res = await withRateLimitRetry(() =>
          client.im.message.delete({ path: { message_id: messageId } }),
        );
        assertLarkApiOk("im.message.delete", res);
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async downloadResource({ messageId, fileKey, type, maxBytes }) {
      try {
        const byteCap = Math.max(
          1,
          Math.trunc(maxBytes ?? (type === "image" ? MAX_INBOUND_IMAGE_BYTES : MAX_INBOUND_FILE_BYTES)),
        );
        const res = await withRateLimitRetry(() =>
          client.im.messageResource.get({
            path: { message_id: messageId, file_key: fileKey },
            params: { type },
          }),
        );
        const stream = res.getReadableStream() as AsyncIterable<Buffer | Uint8Array> & {
          destroy?: () => void;
        };
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          totalBytes += buf.byteLength;
          if (totalBytes > byteCap) {
            stream.destroy?.();
            throw new Error(
              `Feishu resource "${fileKey}" (${type}) exceeds maximum size cap of ${byteCap} bytes`,
            );
          }
          chunks.push(buf);
        }
        const data = Buffer.concat(chunks, totalBytes);
        return {
          data,
          mimeType: type === "image" ? detectImageMimeFromBytes(data, "image/png") : "application/octet-stream",
        };
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async getMessageText(messageId) {
      try {
        const res = await withRateLimitRetry(() =>
          client.im.message.get({
            path: { message_id: messageId },
          }),
        );
        assertLarkApiOk("im.message.get", res);
        const items = (res.data?.items ?? []) as Array<Record<string, unknown>>;
        const first = items[0];
        if (!first) return null;
        const msgType = String(first.msg_type ?? "text");
        const body = (first.body ?? {}) as Record<string, unknown>;
        const content = String(body.content ?? "");
        const summary = extractRawContentSummary(msgType, content);
        return summary || null;
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },

    async listMergeForwardMessages(messageId) {
      try {
        const res = await withRateLimitRetry(() =>
          client.im.message.get({
            path: { message_id: messageId },
          }),
        );
        assertLarkApiOk("im.message.get(merge_forward)", res);
        const items = (res.data?.items ?? []) as Array<Record<string, unknown>>;
        // First item in Feishu's response is the container merge_forward message itself
        return items
          .filter((item) => String(item.message_id ?? "") !== messageId)
          .map((item) => {
            const sender = (item.sender ?? {}) as Record<string, unknown>;
            const body = (item.body ?? {}) as Record<string, unknown>;
            return {
              messageId: String(item.message_id ?? ""),
              chatId: String(item.chat_id ?? ""),
              parentId: item.parent_id ? String(item.parent_id) : undefined,
              senderOpenId: String(sender.id ?? "unknown"),
              messageType: String(item.msg_type ?? "text"),
              contentJson: String(body.content ?? "{}"),
              createTimeMs: item.create_time ? Number(item.create_time) : undefined,
            };
          });
      } catch (err) {
        throw sanitizeFeishuError(err, opts.appSecret);
      }
    },
  };
}

interface PendingMediaEntry {
  envelope: InboundEnvelope;
  timer: NodeJS.Timeout;
  seenMessageIds: Set<string>;
  sourceMessageIds: string[];
}

interface StreamingPatchState {
  lastPatchAt: number;
  pendingCardJson: string | null;
  timer: NodeJS.Timeout | null;
  cleanupTimer: NodeJS.Timeout | null;
  inFlight: Promise<void> | null;
  version: number;
}

interface ThreadReplyTarget {
  replyMessageId: string;
  replyInThread: boolean;
}

/**
 * Feishu / Lark Channel Adapter:
 * - Outbound WSClient long connection (no public webhook exposure)
 * - Card 2.0 adaptive multi-row interactive approval & knowledge proposal cards (`flex_mode: "none"`)
 * - Strict `ownerOpenIds` allowlist for `sender.isOwner`
 * - Inbound images/files uploaded straight to Hub Artifact Store (never giant Base64 in envelopes)
 * - Quoted-message context lookup, recursive `merge_forward` expansion, short-window image+text micro-debounce,
 *   streaming Card PATCH rate-limit throttling (`>= 800ms`) with terminal/TTL memory cleanup, and `NO_REPLY` suppression.
 */
export class FeishuChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = FEISHU_CAPABILITIES;

  private readonly ownerSet: Set<string>;
  private readonly appSecret: string;
  private readonly configuredAuth: boolean;
  private readonly transport: FeishuTransport;
  private readonly artifactBridge?: ArtifactBridge;
  private readonly mediaDebounceMs: number;
  private readonly patchThrottleMs: number;
  private readonly patchStateTtlMs: number;
  private readonly maxStreamingPatchEntries: number;
  private readonly nonOwnerMode: NonOwnerPolicyMode;
  private readonly shouldDownloadAttachment?: (ctx: {
    senderId: string;
    isOwner: boolean;
    chatId: string;
  }) => boolean;
  private readonly pendingMedia = new Map<string, PendingMediaEntry>();
  private readonly recentMergedMessageIds = new Set<string>();
  private readonly streamingPatches = new Map<string, StreamingPatchState>();
  private readonly threadReplyTargets = new Map<string, ThreadReplyTarget>();
  private connected = false;
  private lastInboundAt: number | null = null;
  private lastOutboundAt: number | null = null;
  private lastError: string | null = null;
  private onInbound?: (env: InboundEnvelope) => Promise<unknown>;

  constructor(opts: FeishuChannelOptions) {
    this.id = opts.id ?? "feishu";
    this.ownerSet = new Set(opts.ownerOpenIds);
    this.appSecret = opts.appSecret ?? "";
    this.configuredAuth = Boolean(opts.transport || (opts.appId && opts.appSecret));
    this.artifactBridge = opts.artifactBridge;
    this.mediaDebounceMs = opts.mediaDebounceMs ?? (opts.transport ? 0 : 600);
    this.patchThrottleMs = opts.patchThrottleMs ?? 800;
    this.patchStateTtlMs = opts.patchStateTtlMs ?? 10 * 60_000;
    this.maxStreamingPatchEntries = Math.max(
      1,
      Math.trunc(opts.maxStreamingPatchEntries ?? DEFAULT_MAX_STREAMING_PATCH_ENTRIES),
    );
    this.nonOwnerMode = opts.nonOwnerMode ?? "ignore";
    this.shouldDownloadAttachment = opts.shouldDownloadAttachment;

    if (opts.transport) {
      this.transport = opts.transport;
    } else {
      if (!opts.appId || !opts.appSecret) {
        throw new Error("FeishuChannelAdapter requires either `transport` or `appId` + `appSecret`");
      }
      this.transport = createLarkSdkTransport({
        appId: opts.appId,
        appSecret: opts.appSecret,
      });
    }
  }

  public get trackedStreamingPatchCount(): number {
    return this.streamingPatches.size;
  }

  public getHealthSnapshot(): ChannelAdapterHealthSnapshot {
    return {
      platform: "feishu",
      connected: this.connected,
      lastInboundAt: this.lastInboundAt,
      lastOutboundAt: this.lastOutboundAt,
      lastError: this.lastError,
      configuredAuth: this.configuredAuth,
    };
  }

  public async start(onInbound: (env: InboundEnvelope) => Promise<unknown>): Promise<void> {
    this.onInbound = onInbound;
    try {
      await this.transport.start({
        onMessage: (evt) => this.handleRawMessage(evt),
        onCardAction: async (evt) => {
          await this.handleRawCardAction(evt);
        },
        onCardActionWithOutcome: (evt) => this.handleRawCardAction(evt),
      });
      this.connected = true;
      this.lastError = null;
    } catch (err) {
      const safeErr = sanitizeFeishuError(err, this.appSecret);
      this.connected = false;
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async stop(): Promise<void> {
    await this.flushPendingMedia();
    await this.flushStreamingPatches();
    for (const [key, state] of this.streamingPatches.entries()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.cleanupTimer) clearTimeout(state.cleanupTimer);
      this.streamingPatches.delete(key);
    }
    this.onInbound = undefined;
    this.connected = false;
    try {
      await this.transport.stop();
    } catch (err) {
      const safeErr = sanitizeFeishuError(err, this.appSecret);
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async flushPendingMedia(): Promise<void> {
    const entries = [...this.pendingMedia.entries()];
    this.pendingMedia.clear();
    for (const [, entry] of entries) {
      clearTimeout(entry.timer);
      if (entry.sourceMessageIds.length > 1) {
        this.rememberMergedMessageIds(entry.sourceMessageIds);
      }
      if (this.onInbound) {
        await this.onInbound(entry.envelope);
      }
    }
  }

  private rememberMergedMessageIds(ids: readonly string[]): void {
    for (const id of ids) {
      if (!id) continue;
      if (this.recentMergedMessageIds.has(id)) {
        this.recentMergedMessageIds.delete(id);
      }
      this.recentMergedMessageIds.add(id);
      while (this.recentMergedMessageIds.size > MAX_RECENT_MERGED_MESSAGE_IDS) {
        const oldest = this.recentMergedMessageIds.values().next().value;
        if (oldest === undefined) break;
        this.recentMergedMessageIds.delete(oldest);
      }
    }
  }

  public async flushStreamingPatches(messageId?: string): Promise<void> {
    const keys = messageId ? [messageId] : [...this.streamingPatches.keys()];
    for (const key of keys) {
      const state = this.streamingPatches.get(key);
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
      if (state.pendingCardJson !== null) {
        const cardJson = state.pendingCardJson;
        state.pendingCardJson = null;
        await this.dispatchCardPatch(key, cardJson, state, true);
      }
      if (!state.timer && !state.inFlight && state.pendingCardJson === null) {
        this.streamingPatches.delete(key);
      }
    }
  }

  private schedulePatchStateEviction(messageId: string, state: StreamingPatchState): void {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
    if (this.patchStateTtlMs <= 0) return;
    state.cleanupTimer = setTimeout(() => {
      const current = this.streamingPatches.get(messageId);
      if (!current || current !== state) return;
      current.cleanupTimer = null;
      if (!current.timer && !current.inFlight && current.pendingCardJson === null) {
        this.streamingPatches.delete(messageId);
      }
    }, this.patchStateTtlMs);
    state.cleanupTimer.unref?.();
  }

  private enforceStreamingPatchesCap(): void {
    while (this.streamingPatches.size >= this.maxStreamingPatchEntries) {
      // Prefer evicting an idle entry first; fall back to oldest entry if all are busy
      let victimKey: string | undefined;
      for (const [key, st] of this.streamingPatches.entries()) {
        if (!st.timer && !st.inFlight && st.pendingCardJson === null) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = this.streamingPatches.keys().next().value;
      }
      if (victimKey === undefined) break;
      const victim = this.streamingPatches.get(victimKey);
      if (victim) {
        if (victim.timer) {
          clearTimeout(victim.timer);
          victim.timer = null;
        }
        if (victim.cleanupTimer) {
          clearTimeout(victim.cleanupTimer);
          victim.cleanupTimer = null;
        }
        victim.pendingCardJson = null;
      }
      this.streamingPatches.delete(victimKey);
    }
  }

  private async dispatchCardPatch(
    messageId: string,
    cardJson: string,
    state: StreamingPatchState,
    evictWhenIdle: boolean,
  ): Promise<void> {
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
    state.lastPatchAt = Date.now();
    const p = this.transport.patchInteractiveCard({ messageId, cardJson }).catch((err) => {
      const safeErr = sanitizeFeishuError(err, this.appSecret);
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
      if (this.streamingPatches.get(messageId) === state && !state.timer && state.pendingCardJson === null && !state.inFlight) {
        if (evictWhenIdle) {
          this.streamingPatches.delete(messageId);
        } else {
          this.schedulePatchStateEviction(messageId, state);
        }
      }
    }
  }

  private async sendThrottledPatch(
    messageId: string,
    cardJson: string,
    isTerminal: boolean,
  ): Promise<void> {
    let state = this.streamingPatches.get(messageId);
    if (!state) {
      this.enforceStreamingPatchesCap();
      state = {
        lastPatchAt: 0,
        pendingCardJson: null,
        timer: null,
        cleanupTimer: null,
        inFlight: null,
        version: 0,
      };
      this.streamingPatches.set(messageId, state);
    }

    if (isTerminal || this.patchThrottleMs <= 0) {
      state.version += 1;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pendingCardJson = null;
      while (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (this.streamingPatches.get(messageId) !== state) {
        if (!this.streamingPatches.has(messageId)) {
          this.enforceStreamingPatchesCap();
        }
        this.streamingPatches.set(messageId, state);
      }
      await this.dispatchCardPatch(messageId, cardJson, state, isTerminal);
      return;
    }

    const elapsed = Date.now() - state.lastPatchAt;
    if (elapsed >= this.patchThrottleMs && !state.timer && !state.inFlight) {
      state.version += 1;
      await this.dispatchCardPatch(messageId, cardJson, state, false);
      return;
    }

    // Coalesce rapid deltas and schedule a single trailing PATCH after patchThrottleMs
    state.pendingCardJson = cardJson;
    if (!state.timer) {
      const waitMs = Math.max(1, this.patchThrottleMs - elapsed);
      const scheduledVersion = state.version;
      state.timer = setTimeout(() => {
        const st = this.streamingPatches.get(messageId);
        if (!st) return;
        st.timer = null;
        if (st.pendingCardJson !== null) {
          const latest = st.pendingCardJson;
          st.pendingCardJson = null;
          void (async () => {
            while (st.inFlight) {
              await st.inFlight.catch(() => undefined);
            }
            if (st.version !== scheduledVersion) return;
            await this.dispatchCardPatch(messageId, latest, st, false);
          })().catch(() => undefined);
        }
      }, waitMs);
      state.timer.unref?.();
    }
  }

  public hydrateBindings(
    bindings: Array<{ externalKey: string; meta: Record<string, unknown> }>,
  ): void {
    for (const b of bindings) {
      const meta = b.meta;
      const chatId =
        typeof meta.conversationKey === "string" && meta.conversationKey
          ? meta.conversationKey
          : b.externalKey.split("::")[0];
      const threadKey = typeof meta.threadKey === "string" ? meta.threadKey : undefined;
      const cm =
        meta.channelMeta && typeof meta.channelMeta === "object"
          ? (meta.channelMeta as Record<string, unknown>)
          : null;
      const replyMessageId =
        typeof cm?.replyMessageId === "string"
          ? cm.replyMessageId
          : typeof meta.replyMessageId === "string"
            ? meta.replyMessageId
            : undefined;
      const replyInThread =
        typeof cm?.replyInThread === "boolean"
          ? cm.replyInThread
          : typeof meta.replyInThread === "boolean"
            ? meta.replyInThread
            : false;
      if (chatId && threadKey && replyMessageId) {
        this.rememberThreadReplyTarget(chatId, threadKey, replyMessageId, replyInThread);
      }
    }
  }

  private rememberThreadReplyTarget(
    chatId: string,
    threadKey: string | undefined,
    replyMessageId: string | undefined,
    replyInThread: boolean,
  ): void {
    if (!threadKey || !replyMessageId || replyMessageId.startsWith("omt_")) return;
    const mapKey = `${chatId}::${threadKey}`;
    if (this.threadReplyTargets.has(mapKey)) {
      this.threadReplyTargets.delete(mapKey);
    }
    this.threadReplyTargets.set(mapKey, { replyMessageId, replyInThread });
    if (this.threadReplyTargets.size > MAX_THREAD_REPLY_TARGETS) {
      const oldestKey = this.threadReplyTargets.keys().next().value;
      if (oldestKey !== undefined) {
        this.threadReplyTargets.delete(oldestKey);
      }
    }
  }

  private resolveOutboundReplyTarget(
    chatId: string,
    threadKey: string | undefined,
    channelMeta?: Record<string, unknown>,
  ): { replyToMessageId?: string; replyInThread: boolean } {
    if (!threadKey) {
      return { replyToMessageId: undefined, replyInThread: false };
    }
    const mapped = this.threadReplyTargets.get(`${chatId}::${threadKey}`);
    if (mapped) {
      return {
        replyToMessageId: mapped.replyMessageId,
        replyInThread: mapped.replyInThread,
      };
    }
    // Restore persisted thread reply anchor from channel_bindings.meta (survives Hub restarts!)
    if (channelMeta) {
      const persistedId =
        typeof channelMeta.replyMessageId === "string" ? channelMeta.replyMessageId : undefined;
      const persistedInThread = Boolean(channelMeta.replyInThread);
      if (persistedId && !persistedId.startsWith("omt_")) {
        this.rememberThreadReplyTarget(chatId, threadKey, persistedId, persistedInThread);
        return {
          replyToMessageId: persistedId,
          replyInThread: persistedInThread,
        };
      }
    }
    // Never pass Feishu topic ID (`omt_...`) as `message_id` to `im.message.reply` (triggers 230001).
    if (threadKey.startsWith("omt_")) {
      return { replyToMessageId: undefined, replyInThread: false };
    }
    return { replyToMessageId: threadKey, replyInThread: false };
  }

  private async deliverOutboundArtifacts(
    res: OutboundResponse,
    replyToMessageId: string | undefined,
    replyInThread: boolean,
  ): Promise<boolean> {
    if (
      !res.artifactIds ||
      res.artifactIds.length === 0 ||
      !this.artifactBridge ||
      !this.transport.sendImageBuffer
    ) {
      return false;
    }
    let hadError = false;
    for (const artId of res.artifactIds) {
      try {
        const fetched = await this.artifactBridge.download(artId);
        if (fetched.mimeType.startsWith("image/")) {
          await this.transport.sendImageBuffer({
            chatId: res.conversationKey,
            replyToMessageId,
            replyInThread,
            data: fetched.data,
            mimeType: fetched.mimeType,
          });
        }
      } catch (err) {
        // Non-fatal per-artifact error isolation: never fail card delivery or sibling artifacts
        hadError = true;
        this.lastError = sanitizeFeishuError(err, this.appSecret).message;
      }
    }
    return hadError;
  }

  public async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    // Defense-in-depth NO_REPLY sentinel filter
    if (
      isSilentNoReplyMarkdown(res.markdown) &&
      (!res.actions || res.actions.length === 0) &&
      (!res.artifactIds || res.artifactIds.length === 0)
    ) {
      return { externalMessageId: "suppressed_no_reply" };
    }

    const cardJson = JSON.stringify(buildFeishuCard20(res));

    try {
      if (res.editMessageId) {
        const isTerminal = Boolean(res.isFinal || (res.actions && res.actions.length > 0));
        await this.sendThrottledPatch(res.editMessageId, cardJson, isTerminal);
        let hadArtifactError = false;
        if (isTerminal && res.artifactIds && res.artifactIds.length > 0) {
          const { replyToMessageId, replyInThread } = this.resolveOutboundReplyTarget(
            res.conversationKey,
            res.threadKey,
            res.channelMeta,
          );
          hadArtifactError = await this.deliverOutboundArtifacts(
            res,
            replyToMessageId,
            replyInThread,
          );
        }
        this.lastOutboundAt = Date.now();
        if (!hadArtifactError) this.lastError = null;
        return { externalMessageId: res.editMessageId };
      }

      const { replyToMessageId, replyInThread } = this.resolveOutboundReplyTarget(
        res.conversationKey,
        res.threadKey,
        res.channelMeta,
      );

      // Upload outbound image artifacts if bridge & transport support it (graceful per-artifact fallback)
      const hadArtifactError = await this.deliverOutboundArtifacts(
        res,
        replyToMessageId,
        replyInThread,
      );

      const sent = await this.transport.sendInteractiveCard({
        chatId: res.conversationKey,
        replyToMessageId,
        replyInThread,
        cardJson,
      });
      this.lastOutboundAt = Date.now();
      if (!hadArtifactError) this.lastError = null;
      return { externalMessageId: sent.messageId };
    } catch (err) {
      const safeErr = sanitizeFeishuError(err, this.appSecret);
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  public async recall(externalMessageId: string): Promise<void> {
    try {
      await this.transport.deleteMessage(externalMessageId);
    } catch (err) {
      const safeErr = sanitizeFeishuError(err, this.appSecret);
      this.lastError = safeErr.message;
      throw safeErr;
    }
  }

  private async expandMergeForward(
    messageId: string,
    depth: number,
    visited: Set<string>,
  ): Promise<string> {
    if (!this.transport.listMergeForwardMessages) return "[merge_forward]";
    if (depth > MAX_MERGE_FORWARD_DEPTH || visited.has(messageId)) {
      return "[merge_forward: max depth reached]";
    }
    visited.add(messageId);
    let items: FeishuRawMessageEvent[];
    try {
      items = await this.transport.listMergeForwardMessages(messageId);
    } catch (err) {
      this.lastError = sanitizeFeishuError(err, this.appSecret).message;
      return "[merge_forward]";
    }
    if (items.length === 0) return "[merge_forward]";

    const indent = "  ".repeat(depth);
    const lines: string[] = [];
    for (const item of items) {
      const sender = item.senderName ?? item.senderOpenId;
      if (item.messageType === "merge_forward" && item.messageId) {
        const nested = await this.expandMergeForward(item.messageId, depth + 1, visited);
        lines.push(`${indent}- ${sender}:\n${nested}`);
      } else {
        const summary = extractRawContentSummary(item.messageType, item.contentJson);
        lines.push(`${indent}- ${sender}: ${summary}`);
      }
    }
    return depth === 0 ? `[Merge Forward]\n${lines.join("\n")}` : lines.join("\n");
  }

  private async handleRawMessage(evt: FeishuRawMessageEvent): Promise<void> {
    if (!this.onInbound) return;
    this.lastInboundAt = Date.now();

    const threadKey = evt.threadId ?? evt.rootId ?? evt.parentId;
    const debounceKey = `${evt.chatId}::${evt.senderOpenId}::${threadKey ?? ""}`;
    if (this.mediaDebounceMs > 0) {
      if (this.recentMergedMessageIds.has(evt.messageId)) {
        return;
      }
      if (this.pendingMedia.get(debounceKey)?.seenMessageIds.has(evt.messageId)) {
        return;
      }
    }

    const isOwner = this.ownerSet.has(evt.senderOpenId);
    const allowMediaDownload = this.shouldDownloadAttachment
      ? this.shouldDownloadAttachment({ senderId: evt.senderOpenId, isOwner, chatId: evt.chatId })
      : isOwner || this.nonOwnerMode !== "ignore";

    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(evt.contentJson) as Record<string, unknown>;
    } catch {
      parsed = { text: evt.contentJson };
    }

    let text = "";
    const attachments: InboundAttachment[] = [];

    if (evt.messageType === "text") {
      text = String(parsed.text ?? "").trim();
    } else if (evt.messageType === "image" && typeof parsed.image_key === "string") {
      text = "[image]";
      if (allowMediaDownload && this.transport.downloadResource && this.artifactBridge) {
        try {
          const resource = await this.transport.downloadResource({
            messageId: evt.messageId,
            fileKey: parsed.image_key,
            type: "image",
          });
          if (resource.data.byteLength <= MAX_INBOUND_IMAGE_BYTES) {
            const filename =
              resource.filename ??
              `${parsed.image_key}.${imageExtensionForMime(resource.mimeType)}`;
            const uploaded = await this.artifactBridge.upload({
              data: resource.data,
              mimeType: resource.mimeType,
              filename,
            });
            attachments.push({
              kind: "image",
              artifactId: uploaded.artifactId,
              mime: uploaded.mimeType,
              filename,
            });
          } else {
            text = "[image: skipped oversized attachment]";
          }
        } catch (err) {
          this.lastError = sanitizeFeishuError(err, this.appSecret).message;
          text = "[image: download failed]";
        }
      }
    } else if (evt.messageType === "file" && typeof parsed.file_key === "string") {
      const filename = typeof parsed.file_name === "string" ? parsed.file_name : parsed.file_key;
      text = `[file: ${filename}]`;
      if (allowMediaDownload && this.transport.downloadResource && this.artifactBridge) {
        try {
          const resource = await this.transport.downloadResource({
            messageId: evt.messageId,
            fileKey: parsed.file_key,
            type: "file",
            maxBytes: MAX_INBOUND_FILE_BYTES,
          });
          if (resource.data.byteLength <= MAX_INBOUND_FILE_BYTES) {
            const uploaded = await this.artifactBridge.upload({
              data: resource.data,
              mimeType: resource.mimeType,
              filename,
            });
            attachments.push({
              kind: "file",
              artifactId: uploaded.artifactId,
              mime: uploaded.mimeType,
              filename,
            });
          } else {
            text = `[file: ${filename} (skipped oversized attachment)]`;
          }
        } catch (err) {
          const safeErr = sanitizeFeishuError(err, this.appSecret);
          this.lastError = safeErr.message;
          text = /exceeds maximum size/i.test(safeErr.message)
            ? `[file: ${filename} (skipped oversized attachment)]`
            : `[file: ${filename} (download failed)]`;
        }
      }
    } else if (evt.messageType === "post") {
      const extracted = extractPostContent(parsed);
      if (
        allowMediaDownload &&
        extracted.imageKeys.length > 0 &&
        this.transport.downloadResource &&
        this.artifactBridge
      ) {
        for (const imageKey of extracted.imageKeys) {
          try {
            const resource = await this.transport.downloadResource({
              messageId: evt.messageId,
              fileKey: imageKey,
              type: "image",
            });
            if (resource.data.byteLength > MAX_INBOUND_IMAGE_BYTES) {
              continue;
            }
            const filename =
              resource.filename ?? `${imageKey}.${imageExtensionForMime(resource.mimeType)}`;
            const uploaded = await this.artifactBridge.upload({
              data: resource.data,
              mimeType: resource.mimeType,
              filename,
            });
            attachments.push({
              kind: "image",
              artifactId: uploaded.artifactId,
              mime: uploaded.mimeType,
              filename,
            });
          } catch (err) {
            // Non-fatal: continue downloading remaining embedded post images and preserve text
            this.lastError = sanitizeFeishuError(err, this.appSecret).message;
          }
        }
      }
      text = extracted.text || (attachments.length > 0 ? "[image]" : "[post]");
    } else if (evt.messageType === "merge_forward") {
      text = allowMediaDownload
        ? await this.expandMergeForward(evt.messageId, 0, new Set())
        : "[merge_forward]";
    } else {
      text = String(parsed.text ?? `[${evt.messageType}]`);
    }

    // Quoted message enrichment when replying to a parent message (gated behind owner/policy check)
    if (allowMediaDownload && evt.parentId && this.transport.getMessageText) {
      try {
        const quoted = await this.transport.getMessageText(evt.parentId);
        if (quoted && quoted.trim()) {
          text = `[Quoted]: ${quoted.trim()}\n\n${text}`;
        }
      } catch (err) {
        // Non-fatal: deliver message even if quoted parent is recalled or inaccessible
        this.lastError = sanitizeFeishuError(err, this.appSecret).message;
      }
    }

    const replyTargetMessageId = evt.rootId ?? evt.parentId ?? evt.messageId;
    const replyInThread = Boolean(evt.threadId || evt.rootId);
    this.rememberThreadReplyTarget(
      evt.chatId,
      threadKey,
      replyTargetMessageId,
      replyInThread,
    );

    const channelMeta =
      threadKey && replyTargetMessageId && !replyTargetMessageId.startsWith("omt_")
        ? { replyMessageId: replyTargetMessageId, replyInThread }
        : undefined;

    const envelope: InboundEnvelope = {
      channelId: this.id,
      idempotencyKey: evt.messageId,
      conversationKey: evt.chatId,
      threadKey,
      sender: {
        id: evt.senderOpenId,
        name: evt.senderName ?? evt.senderOpenId,
        isOwner,
      },
      text,
      attachments,
      ...(channelMeta ? { channelMeta } : {}),
      timestamp: evt.createTimeMs ?? Date.now(),
    };

    // Short-window image+text micro-debounce to prevent orphan image double-triggers
    if (this.mediaDebounceMs > 0) {
      const existing = this.pendingMedia.get(debounceKey);

      if (evt.messageType === "image") {
        if (existing) {
          if (existing.seenMessageIds.has(evt.messageId)) {
            return;
          }
          clearTimeout(existing.timer);
          existing.seenMessageIds.add(evt.messageId);
          existing.sourceMessageIds.push(evt.messageId);
          existing.envelope.attachments.push(...attachments);
          existing.envelope.idempotencyKey = existing.sourceMessageIds.join("+");
          existing.envelope.channelMeta = {
            ...(existing.envelope.channelMeta ?? {}),
            sourceMessageIds: [...existing.sourceMessageIds],
          };
          existing.timer = this.scheduleMediaFlush(debounceKey);
        } else {
          const seenMessageIds = new Set<string>([evt.messageId]);
          const sourceMessageIds = [evt.messageId];
          envelope.channelMeta = {
            ...(envelope.channelMeta ?? {}),
            sourceMessageIds: [...sourceMessageIds],
          };
          const timer = this.scheduleMediaFlush(debounceKey);
          this.pendingMedia.set(debounceKey, {
            envelope,
            timer,
            seenMessageIds,
            sourceMessageIds,
          });
        }
        return;
      }

      if (existing && (evt.messageType === "text" || evt.messageType === "post")) {
        clearTimeout(existing.timer);
        this.pendingMedia.delete(debounceKey);
        const mergedSourceIds = [...existing.sourceMessageIds];
        if (!existing.seenMessageIds.has(evt.messageId)) {
          mergedSourceIds.push(evt.messageId);
        }
        this.rememberMergedMessageIds(mergedSourceIds);
        envelope.attachments = [...existing.envelope.attachments, ...envelope.attachments];
        envelope.idempotencyKey = mergedSourceIds.join("+");
        envelope.channelMeta = {
          ...(envelope.channelMeta ?? {}),
          sourceMessageIds: mergedSourceIds,
        };
      }
    }

    await this.onInbound(envelope);
  }

  private scheduleMediaFlush(debounceKey: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const pending = this.pendingMedia.get(debounceKey);
      if (!pending) return;
      this.pendingMedia.delete(debounceKey);
      if (pending.sourceMessageIds.length > 1) {
        this.rememberMergedMessageIds(pending.sourceMessageIds);
      }
      if (this.onInbound) {
        void this.onInbound(pending.envelope).catch(() => undefined);
      }
    }, this.mediaDebounceMs);
    timer.unref?.();
    return timer;
  }

  private async handleRawCardAction(evt: FeishuRawCardActionEvent): Promise<FeishuCardActionOutcome> {
    if (!this.onInbound) return "failed";
    this.lastInboundAt = Date.now();
    const isOwner = this.ownerSet.has(evt.operatorOpenId);
    const actionId =
      typeof evt.actionValue.actionId === "string" ? evt.actionValue.actionId : "card_action";
    const embeddedThreadKey =
      typeof evt.actionValue.threadKey === "string" && evt.actionValue.threadKey.trim()
        ? evt.actionValue.threadKey.trim()
        : undefined;
    const resolvedThreadKey = evt.threadId ?? embeddedThreadKey ?? evt.messageId;

    if (
      resolvedThreadKey &&
      evt.messageId &&
      !this.threadReplyTargets.has(`${evt.chatId}::${resolvedThreadKey}`)
    ) {
      this.rememberThreadReplyTarget(evt.chatId, resolvedThreadKey, evt.messageId, true);
    }

    const cardChannelMeta =
      resolvedThreadKey && evt.messageId && !evt.messageId.startsWith("omt_")
        ? { replyMessageId: evt.messageId, replyInThread: true }
        : undefined;

    try {
      const result = await this.onInbound({
        channelId: this.id,
        idempotencyKey: evt.callbackId,
        conversationKey: evt.chatId,
        threadKey: resolvedThreadKey,
        sender: {
          id: evt.operatorOpenId,
          name: evt.operatorName ?? evt.operatorOpenId,
          isOwner,
        },
        text: "",
        attachments: [],
        actionCallback: {
          actionId,
          payload: evt.actionValue,
        },
        ...(cardChannelMeta ? { channelMeta: cardChannelMeta } : {}),
        timestamp: Date.now(),
      });

      if (result && typeof result === "object" && "status" in result) {
        const status = (result as { status?: unknown }).status;
        if (status === "non_owner_action_blocked" || status === "non_owner_ignored") {
          return "blocked";
        }
        if (status === "duplicate_ignored") {
          return "duplicate";
        }
        if (status === "action_handled" || status === "turn_submitted") {
          return "accepted";
        }
      }
      return isOwner ? "accepted" : "blocked";
    } catch {
      return "failed";
    }
  }
}

function resolvePostLocaleBody(post: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(post.content) || typeof post.title === "string") {
    return post;
  }
  const preferredKeys = ["zh_cn", "en_us", "ja_jp"];
  for (const key of preferredKeys) {
    const cand = post[key];
    if (cand && typeof cand === "object" && !Array.isArray(cand)) {
      const rec = cand as Record<string, unknown>;
      if (Array.isArray(rec.content) || typeof rec.title === "string") {
        return rec;
      }
    }
  }
  for (const value of Object.values(post)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (Array.isArray(rec.content) || typeof rec.title === "string") {
        return rec;
      }
    }
  }
  return post;
}

export function extractPostContent(
  post: Record<string, unknown>,
  maxImages = MAX_POST_EMBEDDED_IMAGES,
): { text: string; imageKeys: string[] } {
  const body = resolvePostLocaleBody(post);
  const lines: string[] = [];
  const imageKeys: string[] = [];
  const seenImageKeys = new Set<string>();

  if (typeof body.title === "string" && body.title.trim()) {
    lines.push(body.title.trim());
  }

  const content = body.content;
  if (Array.isArray(content)) {
    for (const row of content) {
      if (!Array.isArray(row)) continue;
      const fragments: string[] = [];
      for (const rawNode of row) {
        if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
        const node = rawNode as Record<string, unknown>;
        const tag = typeof node.tag === "string" ? node.tag.trim().toLowerCase() : "";

        if (tag === "img" || (!tag && typeof node.image_key === "string")) {
          const imageKey = typeof node.image_key === "string" ? node.image_key.trim() : "";
          if (imageKey && !seenImageKeys.has(imageKey) && imageKeys.length < maxImages) {
            seenImageKeys.add(imageKey);
            imageKeys.push(imageKey);
          }
          continue;
        }

        if (tag === "a") {
          const label = typeof node.text === "string" ? node.text.trim() : "";
          const href = typeof node.href === "string" ? node.href.trim() : "";
          if (label && href && label !== href) {
            fragments.push(`${label} (${href})`);
          } else if (label || href) {
            fragments.push(label || href);
          }
          continue;
        }

        if (tag === "at") {
          const userName =
            typeof node.user_name === "string" && node.user_name.trim()
              ? `@${node.user_name.trim()}`
              : typeof node.text === "string"
                ? node.text
                : "";
          if (userName) fragments.push(userName);
          continue;
        }

        if (typeof node.text === "string") {
          fragments.push(node.text);
        }
      }
      const rowText = fragments.join("").trim();
      if (rowText) {
        lines.push(rowText);
      }
    }
  }

  return {
    text: lines.join("\n"),
    imageKeys,
  };
}

function extractPostPlainText(post: Record<string, unknown>): string {
  return extractPostContent(post).text || "[post]";
}
