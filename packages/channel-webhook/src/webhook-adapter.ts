import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type { ChannelCapabilities, InboundEnvelope, OutboundResponse } from "@nous/protocol";

export interface WebhookAdapterOptions {
  id?: string;
  /** Shared HMAC-SHA256 secret used to authenticate incoming webhook payloads. */
  hmacSecret: string;
  /** Allowlist of sender IDs treated as owner (default empty => untrusted webhooks stay non-owner). */
  trustedSenderIds?: string[];
  /** Optional outbound callback dispatcher (defaults to recording or HTTP POST if callbackUrl set). */
  onOutbound?: (res: OutboundResponse) => Promise<{ externalMessageId: string }>;
}

export interface IncomingWebhookRequest {
  rawBody: string | Buffer;
  headers: Record<string, string | undefined>;
}

export const WEBHOOK_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: false,
  richCards: false,
  interactiveButtons: false,
  threads: true,
  attachments: false,
  recall: false,
  maxMessageBytes: 16_000,
};

export function computeWebhookSignature(rawBody: string | Buffer, secret: string): string {
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = computeWebhookSignature(rawBody, secret);
  const a = Buffer.from(signatureHeader.trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Generic HMAC-authenticated Webhook channel adapter for GitHub / GitLab / CI / monitoring alerts.
 */
export class WebhookChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = WEBHOOK_CAPABILITIES;

  private readonly hmacSecret: string;
  private readonly trustedSenders: Set<string>;
  private readonly onOutbound?: (res: OutboundResponse) => Promise<{ externalMessageId: string }>;
  private onInbound?: (env: InboundEnvelope) => Promise<void>;
  private sentCount = 0;

  constructor(opts: WebhookAdapterOptions) {
    this.id = opts.id ?? "webhook";
    this.hmacSecret = opts.hmacSecret;
    this.trustedSenders = new Set(opts.trustedSenderIds ?? []);
    this.onOutbound = opts.onOutbound;
  }

  public async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
  }

  public async stop(): Promise<void> {
    this.onInbound = undefined;
  }

  public async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    if (this.onOutbound) {
      return this.onOutbound(res);
    }
    this.sentCount += 1;
    return { externalMessageId: `wh_out_${this.sentCount}` };
  }

  /**
   * Verifies HMAC-SHA256 signature and normalizes incoming HTTP webhook payload into an InboundEnvelope.
   */
  public async handleHttpRequest(req: IncomingWebhookRequest): Promise<{ accepted: boolean; reason?: string }> {
    const lowerHeaders: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    const sig = lowerHeaders["x-hub-signature-256"] ?? lowerHeaders["x-nous-signature"];
    if (!verifyWebhookSignature(req.rawBody, sig, this.hmacSecret)) {
      return { accepted: false, reason: "INVALID_HMAC_SIGNATURE" };
    }

    if (!this.onInbound) {
      return { accepted: false, reason: "ADAPTER_NOT_STARTED" };
    }

    const bodyStr = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString("utf-8") : req.rawBody;
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(bodyStr);
    } catch {
      return { accepted: false, reason: "INVALID_JSON" };
    }
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return { accepted: false, reason: "INVALID_JSON" };
    }
    const payload = parsedRaw as Record<string, unknown>;

    const deliveryId =
      lowerHeaders["x-github-delivery"] ??
      lowerHeaders["x-delivery-id"] ??
      (typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined) ??
      `wh_${createHash("sha256").update(bodyStr).digest("hex").slice(0, 16)}`;

    const eventType = lowerHeaders["x-github-event"] ?? String(payload.event ?? "webhook");
    const senderId = String(payload.senderId ?? (payload.sender as { login?: string } | undefined)?.login ?? "webhook");
    const senderName = String(payload.senderName ?? senderId);
    const conversationKey = String(
      payload.conversationKey ??
        (payload.repository as { full_name?: string } | undefined)?.full_name ??
        `webhook:${eventType}`,
    );
    const threadKey = typeof payload.threadKey === "string" ? payload.threadKey : undefined;
    const text =
      typeof payload.text === "string"
        ? payload.text
        : `[webhook:${eventType}] ${JSON.stringify(payload).slice(0, 2000)}`;

    await this.onInbound({
      channelId: this.id,
      idempotencyKey: deliveryId,
      conversationKey,
      threadKey,
      sender: {
        id: senderId,
        name: senderName,
        isOwner: this.trustedSenders.has(senderId),
      },
      text,
      attachments: [],
      timestamp: Date.now(),
    });

    return { accepted: true };
  }
}
