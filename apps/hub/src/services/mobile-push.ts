import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import {
  GuardrailError,
  isSilentNoReply,
  type DevicePushChannelInternalRecord,
} from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import type { ApprovalRequest, MobilePushEventKind } from "@nous/protocol";
import type { HubContext } from "../context.js";
import { assertSafeOutboundUrl } from "../utils/outbound-url.js";

export interface MobilePushPayload {
  kind: MobilePushEventKind;
  hubId: string;
  sessionId: string;
  title: string;
  body: string;
  urgent: boolean;
  timestamp: number;
}

export interface MobilePushDeliveryResult {
  ok: boolean;
  provider: DevicePushChannelInternalRecord["provider"];
  status?: number;
  encrypted?: boolean;
  deepLinkUrl: string;
  stub?: boolean;
  error?: string;
}

/**
 * Clean typed interface reserved for direct Apple APNs HTTP/2 `.p8` provider integration.
 */
export interface ApnsPushProvider {
  send(params: {
    deviceToken: string;
    title: string;
    body: string;
    deepLinkUrl: string;
    interruptionLevel: "active" | "time-sensitive";
    category: MobilePushEventKind;
    payload: MobilePushPayload;
  }): Promise<{ ok: boolean; status?: number; error?: string }>;
}

export interface MobilePushServiceOptions {
  fetchImpl?: typeof fetch;
  apnsProvider?: ApnsPushProvider;
  timeoutMs?: number;
}

export function buildMobilePushDeepLink(
  scheme: string,
  hubId: string,
  sessionId: string,
  kind: MobilePushEventKind,
): string {
  const safeScheme = scheme.trim() || "nous";
  const qs = new URLSearchParams({
    hub: hubId,
    session: sessionId,
    kind,
  });
  return `${safeScheme}://open?${qs.toString()}`;
}

/**
 * Encrypts a Bark push JSON payload with AES-256-CBC (PKCS7 padding) using a 32-byte key
 * and a 16-byte ASCII IV (`iv`), matching Bark's official `ciphertext` + `iv` E2EE protocol
 * so Apple APNs never sees plaintext notification content or deep links.
 */
export function encryptBarkPayloadAes256Cbc(
  plainJson: Record<string, unknown>,
  encryptionKeyB64: string,
  fixedIvAscii16?: string,
): { ciphertext: string; iv: string } {
  const keyBuf = Buffer.from(encryptionKeyB64, "base64");
  if (keyBuf.byteLength !== 32) {
    throw new Error("BARK_INVALID_ENCRYPTION_KEY: expected 32-byte AES-256 key");
  }
  const iv = fixedIvAscii16 ?? randomBytes(8).toString("hex"); // 16 ASCII bytes
  const ivBuf = Buffer.from(iv, "utf8");
  if (ivBuf.byteLength !== 16) {
    throw new Error("BARK_INVALID_IV: expected 16-byte IV");
  }
  const cipher = createCipheriv("aes-256-cbc", keyBuf, ivBuf);
  const plaintext = Buffer.from(JSON.stringify(plainJson), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext: encrypted.toString("base64"),
    iv,
  };
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Pluggable Mobile Push Notification Dispatcher:
 * - Subscribes to durable Hub events (`assistant_final`, `error`, `approval_req`, `decision_requested`)
 * - Dispatches non-blocking notifications to enabled `device_push_channels`
 * - Supports self-hosted Bark (with optional AES-256-CBC PKCS7 E2EE), signed JSON Webhooks, and typed APNs interface stub
 */
export class MobilePushService {
  private readonly fetchImpl: typeof fetch;
  private readonly apnsProvider?: ApnsPushProvider;
  private readonly timeoutMs: number;
  private readonly inflight = new Set<Promise<void>>();
  private unsubscribeDurable: (() => void) | null = null;

  constructor(
    private readonly ctx: HubContext,
    opts: MobilePushServiceOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.apnsProvider = opts.apnsProvider;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 8_000);
  }

  public start(): void {
    if (this.unsubscribeDurable) return;
    this.unsubscribeDurable = this.ctx.eventBus.onDurable((evt) => {
      const notification = this.mapDurableEventToPush(evt);
      if (!notification) return;
      this.dispatchEventNonBlocking(notification);
    });
  }

  public stop(): void {
    if (this.unsubscribeDurable) {
      this.unsubscribeDurable();
      this.unsubscribeDurable = null;
    }
  }

  public async flushPending(): Promise<void> {
    if (this.inflight.size === 0) return;
    await Promise.allSettled([...this.inflight]);
  }

  public async sendTestNotification(deviceId: string): Promise<MobilePushDeliveryResult> {
    const channel = this.ctx.orchestrator.getDevicePushChannelInternal(deviceId);
    if (!channel) {
      return {
        ok: false,
        provider: "bark",
        deepLinkUrl: buildMobilePushDeepLink("nous", this.resolveHubId(), "test", "turn_completed"),
        error: "PUSH_CHANNEL_NOT_CONFIGURED",
      };
    }
    const payload: MobilePushPayload = {
      kind: "turn_completed",
      hubId: this.resolveHubId(),
      sessionId: "test",
      title: "Nous Test Notification",
      body: `Connected to Hub (${this.ctx.profileName})`,
      urgent: false,
      timestamp: Date.now(),
    };
    return this.dispatchToChannel(channel, payload);
  }

  private resolveHubId(): string {
    if (this.ctx.cloudPortAllowed) {
      const fp = this.ctx.cloudPort.getStatus().hubFingerprint;
      if (fp) return fp.slice(0, 16);
    }
    return this.ctx.profileName || "default";
  }

  private mapDurableEventToPush(evt: {
    sessionId: string;
    kind: string;
    payload: unknown;
    createdAt: number;
  }): MobilePushPayload | null {
    const hubId = this.resolveHubId();
    const sess = this.ctx.orchestrator.getSession(evt.sessionId);
    const bot = sess ? this.ctx.orchestrator.getBot(sess.botId) : null;
    const prefix = bot?.name ? redactSecrets(bot.name) : "Nous";
    const sessionLabel = sess?.title ? `${prefix} · ${redactSecrets(sess.title)}` : prefix;

    if (evt.kind === "assistant_final") {
      const p = (evt.payload ?? {}) as { finalText?: unknown };
      if (typeof p.finalText === "string" && isSilentNoReply(p.finalText)) {
        return null;
      }
      const snippet = typeof p.finalText === "string" && p.finalText.trim()
        ? truncateText(redactSecrets(p.finalText), 140)
        : "Turn completed.";
      return {
        kind: "turn_completed",
        hubId,
        sessionId: evt.sessionId,
        title: `${sessionLabel}`,
        body: snippet,
        urgent: false,
        timestamp: evt.createdAt,
      };
    }

    if (evt.kind === "error") {
      const p = (evt.payload ?? {}) as { message?: unknown };
      const msg = typeof p.message === "string" && p.message.trim()
        ? truncateText(redactSecrets(p.message), 140)
        : "Turn failed.";
      return {
        kind: "turn_failed",
        hubId,
        sessionId: evt.sessionId,
        title: `${sessionLabel} (Error)`,
        body: msg,
        urgent: true,
        timestamp: evt.createdAt,
      };
    }

    if (evt.kind === "approval_req") {
      const req = (evt.payload ?? {}) as Partial<ApprovalRequest>;
      const tool = req.toolName ? redactSecrets(String(req.toolName)) : "Tool";
      const summary = req.summary
        ? truncateText(redactSecrets(String(req.summary)), 120)
        : `Approval required for ${tool}`;
      return {
        kind: "approval_req",
        hubId,
        sessionId: evt.sessionId,
        title: `Approval Needed · ${prefix}`,
        body: summary,
        urgent: true,
        timestamp: evt.createdAt,
      };
    }

    if (evt.kind === "decision_requested") {
      const p = (evt.payload ?? {}) as { title?: unknown; question?: unknown };
      const title = typeof p.title === "string" && p.title.trim()
        ? redactSecrets(p.title.trim())
        : "Decision Needed";
      const body = typeof p.question === "string" && p.question.trim()
        ? truncateText(redactSecrets(p.question), 140)
        : "An agent is waiting for your decision.";
      return {
        kind: "decision_requested",
        hubId,
        sessionId: evt.sessionId,
        title: `${title} · ${prefix}`,
        body,
        urgent: true,
        timestamp: evt.createdAt,
      };
    }

    if (evt.kind === "anomaly_detected") {
      const p = (evt.payload ?? {}) as {
        severity?: unknown;
        kind?: unknown;
        title?: unknown;
        summary?: unknown;
      };
      if (p.severity !== "critical") return null;
      const anomKind = typeof p.kind === "string" && p.kind.trim() ? p.kind.trim() : "ANOMALY";
      const rawTitle =
        typeof p.title === "string" && p.title.trim()
          ? redactSecrets(p.title.trim())
          : `Critical Anomaly (${anomKind})`;
      const rawBody =
        typeof p.summary === "string" && p.summary.trim()
          ? truncateText(redactSecrets(p.summary.trim()), 160)
          : `Critical AgentOps anomaly ${anomKind} detected on ${sessionLabel}.`;
      return {
        kind: "anomaly_critical",
        hubId,
        sessionId: evt.sessionId,
        title: `Critical Alert · ${truncateText(rawTitle, 80)}`,
        body: rawBody,
        urgent: true,
        timestamp: evt.createdAt,
      };
    }

    return null;
  }

  private dispatchEventNonBlocking(payload: MobilePushPayload): void {
    const channels = this.ctx.orchestrator.listEnabledDevicePushChannelsForEvent(payload.kind);
    if (channels.length === 0) return;

    for (const channel of channels) {
      const task = this.dispatchToChannel(channel, payload)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.inflight.delete(task);
        });
      this.inflight.add(task);
    }
  }

  public async dispatchToChannel(
    channel: DevicePushChannelInternalRecord,
    payload: MobilePushPayload,
  ): Promise<MobilePushDeliveryResult> {
    const deepLinkUrl = buildMobilePushDeepLink(
      channel.deepLinkScheme,
      payload.hubId,
      payload.sessionId,
      payload.kind,
    );

    if (channel.provider === "apns") {
      if (!this.apnsProvider) {
        return {
          ok: false,
          provider: "apns",
          deepLinkUrl,
          stub: true,
          error: "APNS_PROVIDER_NOT_CONFIGURED",
        };
      }
      if (!channel.deviceKeyOrToken) {
        return {
          ok: false,
          provider: "apns",
          deepLinkUrl,
          error: "APNS_DEVICE_TOKEN_MISSING",
        };
      }
      const res = await this.apnsProvider.send({
        deviceToken: channel.deviceKeyOrToken,
        title: payload.title,
        body: payload.body,
        deepLinkUrl,
        interruptionLevel: payload.urgent ? "time-sensitive" : "active",
        category: payload.kind,
        payload,
      });
      return {
        ok: res.ok,
        provider: "apns",
        status: res.status,
        deepLinkUrl,
        ...(res.error ? { error: res.error } : {}),
      };
    }

    if (channel.provider === "bark") {
      if (!channel.endpointUrl || !channel.deviceKeyOrToken) {
        return {
          ok: false,
          provider: "bark",
          deepLinkUrl,
          error: "BARK_ENDPOINT_OR_KEY_MISSING",
        };
      }
      let safeEndpoint: string;
      try {
        safeEndpoint = assertSafeOutboundUrl(channel.endpointUrl, {
          networkBoundary: this.ctx.networkBoundary,
          label: "Push endpointUrl",
        });
      } catch (err) {
        return {
          ok: false,
          provider: "bark",
          deepLinkUrl,
          error: err instanceof GuardrailError ? err.code : "SSRF_URL_BLOCKED",
        };
      }
      const base = safeEndpoint.replace(/\/+$/, "");
      const pushUrl = base.endsWith("/push") ? base : `${base}/push`;
      const level = payload.urgent ? "timeSensitive" : "active";
      const barkMessage: Record<string, unknown> = {
        title: payload.title,
        body: payload.body,
        group: "Nous",
        level,
        url: deepLinkUrl,
      };

      let requestBody: Record<string, unknown>;
      let encrypted = false;
      if (channel.encryptionKeyB64) {
        const enc = encryptBarkPayloadAes256Cbc(barkMessage, channel.encryptionKeyB64);
        requestBody = {
          device_key: channel.deviceKeyOrToken,
          ciphertext: enc.ciphertext,
          iv: enc.iv,
        };
        encrypted = true;
      } else {
        requestBody = {
          device_key: channel.deviceKeyOrToken,
          ...barkMessage,
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(pushUrl, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        return {
          ok: res.ok,
          provider: "bark",
          status: res.status,
          encrypted,
          deepLinkUrl,
          ...(res.ok ? {} : { error: `HTTP_${res.status}` }),
        };
      } catch (err) {
        return {
          ok: false,
          provider: "bark",
          encrypted,
          deepLinkUrl,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Generic signed JSON webhook provider
    if (!channel.endpointUrl) {
      return {
        ok: false,
        provider: "webhook",
        deepLinkUrl,
        error: "WEBHOOK_ENDPOINT_MISSING",
      };
    }
    let safeWebhookEndpoint: string;
    try {
      safeWebhookEndpoint = assertSafeOutboundUrl(channel.endpointUrl, {
        networkBoundary: this.ctx.networkBoundary,
        label: "Push endpointUrl",
      });
    } catch (err) {
      return {
        ok: false,
        provider: "webhook",
        deepLinkUrl,
        error: err instanceof GuardrailError ? err.code : "SSRF_URL_BLOCKED",
      };
    }

    const webhookBody = JSON.stringify({
      event: payload.kind,
      hubId: payload.hubId,
      sessionId: payload.sessionId,
      title: payload.title,
      body: payload.body,
      level: payload.urgent ? "timeSensitive" : "active",
      deepLinkUrl,
      timestamp: payload.timestamp,
    });
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
    };
    if (channel.deviceKeyOrToken) {
      const sig = createHmac("sha256", channel.deviceKeyOrToken)
        .update(webhookBody, "utf8")
        .digest("hex");
      headers["x-nous-signature"] = `sha256=${sig}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(safeWebhookEndpoint, {
        method: "POST",
        headers,
        body: webhookBody,
        signal: controller.signal,
      });
      return {
        ok: res.ok,
        provider: "webhook",
        status: res.status,
        deepLinkUrl,
        ...(res.ok ? {} : { error: `HTTP_${res.status}` }),
      };
    } catch (err) {
      return {
        ok: false,
        provider: "webhook",
        deepLinkUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
