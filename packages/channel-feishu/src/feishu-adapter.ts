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
}

export interface FeishuChannelOptions {
  id?: string;
  appId?: string;
  appSecret?: string;
  ownerOpenIds: string[];
  artifactBridge?: ArtifactBridge;
  /** Optional custom transport (for offline contract tests). When omitted, uses official @larksuiteoapi/node-sdk WSClient. */
  transport?: FeishuTransport;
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

/**
 * Creates a production Feishu transport using official `@larksuiteoapi/node-sdk`:
 * - Outbound-only `WSClient` long connection (zero public IP / zero inbound webhook ports)
 * - Card 2.0 sending/patching, resource download, and 2-minute message recall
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
  };
}

/**
 * Feishu / Lark Channel Adapter:
 * - Outbound WSClient long connection (no public webhook exposure)
 * - Card 2.0 adaptive multi-row interactive approval & knowledge proposal cards
 * - Strict `ownerOpenIds` allowlist for `sender.isOwner`
 * - Inbound images/files uploaded straight to Hub Artifact Store (never giant Base64 in envelopes)
 */
export class FeishuChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = FEISHU_CAPABILITIES;

  private readonly ownerSet: Set<string>;
  private readonly transport: FeishuTransport;
  private readonly artifactBridge?: ArtifactBridge;
  private onInbound?: (env: InboundEnvelope) => Promise<void>;

  constructor(opts: FeishuChannelOptions) {
    this.id = opts.id ?? "feishu";
    this.ownerSet = new Set(opts.ownerOpenIds);
    this.artifactBridge = opts.artifactBridge;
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
    this.onInbound = undefined;
    await this.transport.stop();
  }

  public async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    const cardJson = JSON.stringify(buildFeishuCard20(res));

    if (res.editMessageId) {
      await this.transport.patchInteractiveCard({
        messageId: res.editMessageId,
        cardJson,
      });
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
    } else {
      text = String(parsed.text ?? `[${evt.messageType}]`);
    }

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: evt.messageId,
      conversationKey: evt.chatId,
      threadKey: evt.threadId ?? evt.rootId ?? evt.parentId,
      sender: {
        id: evt.senderOpenId,
        name: evt.senderName ?? evt.senderOpenId,
        isOwner: this.ownerSet.has(evt.senderOpenId),
      },
      text,
      attachments,
      timestamp: evt.createTimeMs ?? Date.now(),
    });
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
