import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type { ChannelCapabilities, InboundEnvelope, OutboundResponse } from "@nous/protocol";

export interface WebhookAdapterOptions {
  id?: string;
  /** Shared HMAC-SHA256 secret used to authenticate incoming and outgoing webhook payloads. */
  hmacSecret: string;
  /** Allowlist of sender IDs treated as owner (default empty => untrusted webhooks stay non-owner). */
  trustedSenderIds?: string[];
  /** Optional outbound HTTP callback URL receiving HMAC-signed POST payloads (`x-nous-signature` + `x-nous-timestamp`). */
  callbackUrl?: string;
  /** Optional timeout (ms) for outbound `callbackUrl` POST requests (default 15_000 ms). */
  callbackTimeoutMs?: number;
  /** Optional anti-replay skew window (seconds) validated against inbound `x-nous-timestamp`. */
  maxReplaySkewSec?: number;
  /** Optional custom `fetch` implementation (for deterministic offline tests). */
  fetchImpl?: typeof fetch;
  /** Optional clock override (for deterministic offline tests). */
  nowMs?: () => number;
  /** Optional outbound callback dispatcher (takes precedence over `callbackUrl` when provided). */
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

function parseTimestampEpochSec(rawHeader: string | undefined): number | null {
  if (!rawHeader) return null;
  const trimmed = rawHeader.trim();
  if (!/^\d{9,16}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
}

/**
 * Generic HMAC-authenticated Webhook channel adapter for GitHub / GitLab / CI / monitoring alerts.
 */
export class WebhookChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly capabilities: ChannelCapabilities = WEBHOOK_CAPABILITIES;

  private readonly hmacSecret: string;
  private readonly trustedSenders: Set<string>;
  private readonly callbackUrl?: string;
  private readonly callbackTimeoutMs: number;
  private readonly maxReplaySkewSec?: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly onOutbound?: (res: OutboundResponse) => Promise<{ externalMessageId: string }>;
  private onInbound?: (env: InboundEnvelope) => Promise<void>;
  private sentCount = 0;

  constructor(opts: WebhookAdapterOptions) {
    this.id = opts.id ?? "webhook";
    this.hmacSecret = opts.hmacSecret;
    this.trustedSenders = new Set(opts.trustedSenderIds ?? []);
    this.callbackUrl = opts.callbackUrl?.trim() || undefined;
    this.callbackTimeoutMs = Math.max(500, opts.callbackTimeoutMs ?? 15_000);
    this.maxReplaySkewSec = opts.maxReplaySkewSec;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.nowMs = opts.nowMs ?? Date.now;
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
    if (this.callbackUrl) {
      const body = JSON.stringify({
        channelId: this.id,
        conversationKey: res.conversationKey,
        ...(res.threadKey ? { threadKey: res.threadKey } : {}),
        markdown: res.markdown,
        ...(res.artifactIds ? { artifactIds: res.artifactIds } : {}),
        ...(res.actions ? { actions: res.actions } : {}),
        ...(res.editMessageId ? { editMessageId: res.editMessageId } : {}),
        ...(res.isFinal !== undefined ? { isFinal: res.isFinal } : {}),
      });
      const timestamp = String(Math.floor(this.nowMs() / 1000));
      const signature = computeWebhookSignature(body, this.hmacSecret);
      const response = await this.fetchImpl(this.callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nous-signature": signature,
          "x-nous-timestamp": timestamp,
        },
        body,
        signal: AbortSignal.timeout(this.callbackTimeoutMs),
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `Webhook outbound callback POST failed (${response.status}): ${errText.slice(0, 200)}`,
        );
      }
      this.sentCount += 1;
      try {
        const parsed = (await response.json()) as { externalMessageId?: unknown; id?: unknown };
        if (typeof parsed.externalMessageId === "string" && parsed.externalMessageId) {
          return { externalMessageId: parsed.externalMessageId };
        }
        if (typeof parsed.id === "string" && parsed.id) {
          return { externalMessageId: parsed.id };
        }
      } catch {
        // Non-JSON 2xx acknowledgement is valid
      }
      return { externalMessageId: `wh_out_${this.sentCount}` };
    }
    this.sentCount += 1;
    return { externalMessageId: `wh_out_${this.sentCount}` };
  }

  /**
   * Verifies HMAC-SHA256 signature (and optional anti-replay timestamp skew) and normalizes
   * incoming HTTP webhook payload into an InboundEnvelope.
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

    if (this.maxReplaySkewSec !== undefined && this.maxReplaySkewSec >= 0) {
      const tsSec = parseTimestampEpochSec(lowerHeaders["x-nous-timestamp"]);
      if (tsSec === null) {
        return { accepted: false, reason: "INVALID_TIMESTAMP" };
      }
      const nowSec = Math.floor(this.nowMs() / 1000);
      if (Math.abs(nowSec - tsSec) > this.maxReplaySkewSec) {
        return { accepted: false, reason: "REPLAY_TIMESTAMP_SKEW" };
      }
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
      timestamp: this.nowMs(),
    });

    return { accepted: true };
  }
}
