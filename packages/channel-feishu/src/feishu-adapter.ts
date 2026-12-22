import * as lark from "@larksuiteoapi/node-sdk";
import type { ArtifactBridge, ChannelAdapter } from "@nous/channel-sdk";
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

export interface FeishuTransport {
  start(handlers: {
    onMessage: (evt: FeishuRawMessageEvent) => Promise<void>;
    onCardAction: (evt: FeishuRawCardActionEvent) => Promise<void>;
  }): Promise<void>;
  stop(): Promise<void>;
  sendInteractiveCard(params: {
    chatId: string;
    replyToMessageId?: string;
    cardJson: string;
  }): Promise<{ messageId: string }>;
  patchInteractiveCard(params: { messageId: string; cardJson: string }): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  downloadResource?(params: {
    messageId: string;
    fileKey: string;
    type: "image" | "file";
  }): Promise<{ data: Buffer; mimeType: string; filename?: string }>;
  sendImageBuffer?(params: {
    chatId: string;
    replyToMessageId?: string;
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

/**
 * Creates a production Feishu transport using official `@larksuiteoapi/node-sdk`:
 * - Outbound-only `WSClient` long connection (zero public IP / zero inbound webhook ports)
 * - Card 2.0 sending/patching, resource download, quoted/merge-forward message lookup, and 2-minute message recall
 */
export function createLarkSdkTransport(opts: {
  appId: string;
  appSecret: string;
}): FeishuTransport {
  const client = new lark.Client({
    appId: opts.appId,
    appSecret: opts.appSecret,
  });
  let wsClient: lark.WSClient | null = null;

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
          await handlers.onCardAction({
            callbackId: String(data.token ?? `cb_${Date.now()}`),
            chatId: String(context.open_chat_id ?? ""),
            messageId: context.open_message_id ? String(context.open_message_id) : undefined,
            operatorOpenId: String(operator.open_id ?? "unknown"),
            actionValue: (action.value ?? {}) as Record<string, unknown>,
          });
        },
      });

      wsClient = new lark.WSClient({
        appId: opts.appId,
        appSecret: opts.appSecret,
        loggerLevel: lark.LoggerLevel.warn,
      });
      await wsClient.start({ eventDispatcher: dispatcher });
    },

    async stop() {
      wsClient?.close({ force: true });
      wsClient = null;
    },

    async sendInteractiveCard({ chatId, replyToMessageId, cardJson }) {
      if (replyToMessageId) {
        const res = await client.im.message.reply({
          path: { message_id: replyToMessageId },
          data: { msg_type: "interactive", content: cardJson },
        });
        return { messageId: res.data?.message_id ?? `lark_${Date.now()}` };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "interactive",
          content: cardJson,
        },
      });
      return { messageId: res.data?.message_id ?? `lark_${Date.now()}` };
    },

    async patchInteractiveCard({ messageId, cardJson }) {
      await client.im.message.patch({
        path: { message_id: messageId },
        data: { content: cardJson },
      });
    },

    async deleteMessage(messageId) {
      await client.im.message.delete({ path: { message_id: messageId } });
    },

    async downloadResource({ messageId, fileKey, type }) {
      const res = await client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      });
      const stream = res.getReadableStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      return {
        data: Buffer.concat(chunks),
        mimeType: type === "image" ? "image/png" : "application/octet-stream",
      };
    },

    async getMessageText(messageId) {
      const res = await client.im.message.get({
        path: { message_id: messageId },
      });
      const items = (res.data?.items ?? []) as Array<Record<string, unknown>>;
      const first = items[0];
      if (!first) return null;
      const msgType = String(first.msg_type ?? "text");
      const body = (first.body ?? {}) as Record<string, unknown>;
      const content = String(body.content ?? "");
      const summary = extractRawContentSummary(msgType, content);
      return summary || null;
    },

    async listMergeForwardMessages(messageId) {
      const res = await client.im.message.get({
        path: { message_id: messageId },
      });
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
    },
  };
}

interface PendingMediaEntry {
  envelope: InboundEnvelope;
  timer: NodeJS.Timeout;
}

interface StreamingPatchState {
  lastPatchAt: number;
  pendingCardJson: string | null;
  timer: NodeJS.Timeout | null;
  inFlight: Promise<void> | null;
}

/**
 * Feishu / Lark Channel Adapter:
 * - Outbound WSClient long connection (no public webhook exposure)
 * - Card 2.0 adaptive multi-row interactive approval & knowledge proposal cards (`flex_mode: "none"`)
 * - Strict `ownerOpenIds` allowlist for `sender.isOwner`
 * - Inbound images/files uploaded straight to Hub Artifact Store (never giant Base64 in envelopes)
 * - Quoted-message context lookup, recursive `merge_forward` expansion, short-window image+text micro-debounce,
 *   streaming Card PATCH rate-limit throttling (`>= 800ms`), and defense-in-depth `NO_REPLY` suppression.
 */
export class FeishuChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = FEISHU_CAPABILITIES;

  private readonly ownerSet: Set<string>;
  private readonly transport: FeishuTransport;
  private readonly artifactBridge?: ArtifactBridge;
  private readonly mediaDebounceMs: number;
  private readonly patchThrottleMs: number;
  private readonly pendingMedia = new Map<string, PendingMediaEntry>();
  private readonly streamingPatches = new Map<string, StreamingPatchState>();
  private onInbound?: (env: InboundEnvelope) => Promise<void>;

  constructor(opts: FeishuChannelOptions) {
    this.id = opts.id ?? "feishu";
    this.ownerSet = new Set(opts.ownerOpenIds);
    this.artifactBridge = opts.artifactBridge;
    this.mediaDebounceMs = opts.mediaDebounceMs ?? (opts.transport ? 0 : 600);
    this.patchThrottleMs = opts.patchThrottleMs ?? 800;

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

  public async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
    await this.transport.start({
      onMessage: (evt) => this.handleRawMessage(evt),
      onCardAction: (evt) => this.handleRawCardAction(evt),
    });
  }

  public async stop(): Promise<void> {
    await this.flushPendingMedia();
    await this.flushStreamingPatches();
    this.onInbound = undefined;
    await this.transport.stop();
  }

  public async flushPendingMedia(): Promise<void> {
    const entries = [...this.pendingMedia.entries()];
    this.pendingMedia.clear();
    for (const [, entry] of entries) {
      clearTimeout(entry.timer);
      if (this.onInbound) {
        await this.onInbound(entry.envelope);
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
      if (state.inFlight) {
        await state.inFlight.catch(() => undefined);
      }
      if (state.pendingCardJson !== null) {
        const cardJson = state.pendingCardJson;
        state.pendingCardJson = null;
        await this.dispatchCardPatch(key, cardJson, state);
      }
    }
  }

  private async dispatchCardPatch(
    messageId: string,
    cardJson: string,
    state: StreamingPatchState,
  ): Promise<void> {
    state.lastPatchAt = Date.now();
    const p = this.transport.patchInteractiveCard({ messageId, cardJson });
    state.inFlight = p;
    try {
      await p;
    } finally {
      if (state.inFlight === p) {
        state.inFlight = null;
      }
    }
  }

  private async sendThrottledPatch(
    messageId: string,
    cardJson: string,
    bypassThrottle: boolean,
  ): Promise<void> {
    let state = this.streamingPatches.get(messageId);
    if (!state) {
      state = { lastPatchAt: 0, pendingCardJson: null, timer: null, inFlight: null };
      this.streamingPatches.set(messageId, state);
    }

    if (bypassThrottle || this.patchThrottleMs <= 0) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pendingCardJson = null;
      await this.dispatchCardPatch(messageId, cardJson, state);
      return;
    }

    const elapsed = Date.now() - state.lastPatchAt;
    if (elapsed >= this.patchThrottleMs && !state.timer) {
      await this.dispatchCardPatch(messageId, cardJson, state);
      return;
    }

    // Coalesce rapid deltas and schedule a single trailing PATCH after patchThrottleMs
    state.pendingCardJson = cardJson;
    if (!state.timer) {
      const waitMs = Math.max(1, this.patchThrottleMs - elapsed);
      state.timer = setTimeout(() => {
        const st = this.streamingPatches.get(messageId);
        if (!st) return;
        st.timer = null;
        if (st.pendingCardJson !== null) {
          const latest = st.pendingCardJson;
          st.pendingCardJson = null;
          void this.dispatchCardPatch(messageId, latest, st).catch(() => undefined);
        }
      }, waitMs);
      state.timer.unref?.();
    }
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

    if (res.editMessageId) {
      const hasInteractiveButtons = Boolean(res.actions && res.actions.length > 0);
      await this.sendThrottledPatch(res.editMessageId, cardJson, hasInteractiveButtons);
      return { externalMessageId: res.editMessageId };
    }

    // Upload outbound image artifacts if bridge & transport support it
    if (res.artifactIds && res.artifactIds.length > 0 && this.artifactBridge && this.transport.sendImageBuffer) {
      for (const artId of res.artifactIds) {
        const fetched = await this.artifactBridge.download(artId);
        if (fetched.mimeType.startsWith("image/")) {
          await this.transport.sendImageBuffer({
            chatId: res.conversationKey,
            replyToMessageId: res.threadKey,
            data: fetched.data,
            mimeType: fetched.mimeType,
          });
        }
      }
    }

    const sent = await this.transport.sendInteractiveCard({
      chatId: res.conversationKey,
      replyToMessageId: res.threadKey,
      cardJson,
    });
    return { externalMessageId: sent.messageId };
  }

  public async recall(externalMessageId: string): Promise<void> {
    await this.transport.deleteMessage(externalMessageId);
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
    } catch {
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
      if (this.transport.downloadResource && this.artifactBridge) {
        const resource = await this.transport.downloadResource({
          messageId: evt.messageId,
          fileKey: parsed.image_key,
          type: "image",
        });
        const uploaded = await this.artifactBridge.upload({
          data: resource.data,
          mimeType: resource.mimeType,
          filename: resource.filename ?? `${parsed.image_key}.png`,
        });
        attachments.push({
          kind: "image",
          artifactId: uploaded.artifactId,
          mime: uploaded.mimeType,
          filename: resource.filename ?? `${parsed.image_key}.png`,
        });
      }
    } else if (evt.messageType === "file" && typeof parsed.file_key === "string") {
      const filename = typeof parsed.file_name === "string" ? parsed.file_name : parsed.file_key;
      text = `[file: ${filename}]`;
      if (this.transport.downloadResource && this.artifactBridge) {
        const resource = await this.transport.downloadResource({
          messageId: evt.messageId,
          fileKey: parsed.file_key,
          type: "file",
        });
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
      }
    } else if (evt.messageType === "post") {
      text = extractPostPlainText(parsed);
    } else if (evt.messageType === "merge_forward") {
      text = await this.expandMergeForward(evt.messageId, 0, new Set());
    } else {
      text = String(parsed.text ?? `[${evt.messageType}]`);
    }

    // Quoted message enrichment when replying to a parent message
    if (evt.parentId && this.transport.getMessageText) {
      try {
        const quoted = await this.transport.getMessageText(evt.parentId);
        if (quoted && quoted.trim()) {
          text = `[Quoted]: ${quoted.trim()}\n\n${text}`;
        }
      } catch {
        // Non-fatal: deliver message even if quoted parent is recalled or inaccessible
      }
    }

    const threadKey = evt.threadId ?? evt.rootId ?? evt.parentId;
    const envelope: InboundEnvelope = {
      channelId: this.id,
      idempotencyKey: evt.messageId,
      conversationKey: evt.chatId,
      threadKey,
      sender: {
        id: evt.senderOpenId,
        name: evt.senderName ?? evt.senderOpenId,
        isOwner: this.ownerSet.has(evt.senderOpenId),
      },
      text,
      attachments,
      timestamp: evt.createTimeMs ?? Date.now(),
    };

    // Short-window image+text micro-debounce to prevent orphan image double-triggers
    if (this.mediaDebounceMs > 0) {
      const debounceKey = `${evt.chatId}::${evt.senderOpenId}::${threadKey ?? ""}`;
      const existing = this.pendingMedia.get(debounceKey);

      if (evt.messageType === "image") {
        if (existing) {
          clearTimeout(existing.timer);
          existing.envelope.attachments.push(...attachments);
          existing.envelope.idempotencyKey = `${existing.envelope.idempotencyKey}+${evt.messageId}`;
          existing.timer = this.scheduleMediaFlush(debounceKey);
        } else {
          const timer = this.scheduleMediaFlush(debounceKey);
          this.pendingMedia.set(debounceKey, { envelope, timer });
        }
        return;
      }

      if (existing && (evt.messageType === "text" || evt.messageType === "post")) {
        clearTimeout(existing.timer);
        this.pendingMedia.delete(debounceKey);
        envelope.attachments = [...existing.envelope.attachments, ...envelope.attachments];
        envelope.idempotencyKey = `${existing.envelope.idempotencyKey}+${evt.messageId}`;
      }
    }

    await this.onInbound(envelope);
  }

  private scheduleMediaFlush(debounceKey: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const pending = this.pendingMedia.get(debounceKey);
      if (!pending) return;
      this.pendingMedia.delete(debounceKey);
      if (this.onInbound) {
        void this.onInbound(pending.envelope).catch(() => undefined);
      }
    }, this.mediaDebounceMs);
    timer.unref?.();
    return timer;
  }

  private async handleRawCardAction(evt: FeishuRawCardActionEvent): Promise<void> {
    if (!this.onInbound) return;
    const actionId =
      typeof evt.actionValue.actionId === "string" ? evt.actionValue.actionId : "card_action";

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: evt.callbackId,
      conversationKey: evt.chatId,
      threadKey: evt.threadId ?? evt.messageId,
      sender: {
        id: evt.operatorOpenId,
        name: evt.operatorName ?? evt.operatorOpenId,
        isOwner: this.ownerSet.has(evt.operatorOpenId),
      },
      text: "",
      attachments: [],
      actionCallback: {
        actionId,
        payload: evt.actionValue,
      },
      timestamp: Date.now(),
    });
  }
}

function extractPostPlainText(post: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof post.title === "string" && post.title.trim()) {
    lines.push(post.title.trim());
  }
  const content = post.content;
  if (Array.isArray(content)) {
    for (const row of content) {
      if (!Array.isArray(row)) continue;
      const rowText = row
        .map((node: Record<string, unknown>) =>
          typeof node.text === "string" ? node.text : "",
        )
        .join("");
      if (rowText.trim()) lines.push(rowText.trim());
    }
  }
  return lines.join("\n") || "[post]";
}
