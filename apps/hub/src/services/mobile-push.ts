import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import {
  GuardrailError,
  isSilentNoReply,
  type DevicePushChannelInternalRecord,
} from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  isHardL2Rule,
  type ApprovalRequest,
  type MobilePushEventKind,
  type PushQuietHours,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { buildInboxPayload } from "../routes/health-bootstrap.js";
import { assertSafeOutboundUrl } from "../utils/outbound-url.js";

export interface MobilePushPayload {
  kind: MobilePushEventKind;
  hubId: string;
  sessionId: string;
  title: string;
  subtitle?: string;
  body: string;
  urgent: boolean;
  isHardL2?: boolean;
  entityId?: string;
  workstreamId?: string;
  botName?: string;
  badge?: number;
  timestamp: number;
}

export interface MobilePushDeliveryResult {
  ok: boolean;
  provider: DevicePushChannelInternalRecord["provider"];
  status?: number;
  encrypted?: boolean;
  deepLinkUrl: string;
  stub?: boolean;
  suppressed?: boolean;
  suppressedReason?: "muted_session" | "quiet_hours";
  apnsId?: string;
  apnsReason?: string;
  invalidToken?: boolean;
  unregistered?: boolean;
  error?: string;
}

export interface ApnsPushSendResult {
  ok: boolean;
  status?: number;
  apnsId?: string;
  reason?: string;
  invalidToken?: boolean;
  unregistered?: boolean;
  timestamp?: number;
  error?: string;
}

/**
 * Clean typed interface for direct Apple APNs HTTP/2 `.p8` provider integration.
 */
export interface ApnsPushProvider {
  send(params: {
    deviceToken: string;
    title: string;
    subtitle?: string;
    body: string;
    badge?: number;
    deepLinkUrl: string;
    interruptionLevel: "active" | "time-sensitive";
    category: MobilePushEventKind;
    payload: MobilePushPayload;
  }): Promise<ApnsPushSendResult>;
  close?(): void;
}

export interface MobilePushServiceOptions {
  fetchImpl?: typeof fetch;
  apnsProvider?: ApnsPushProvider;
  timeoutMs?: number;
  /** Optional clock for deterministic Quiet Hours testing. */
  now?: () => number;
}

export interface DispatchPushOptions {
  bypassSuppression?: boolean;
  nowMs?: number;
}

export function buildMobilePushDeepLink(
  scheme: string,
  hubId: string,
  sessionId: string,
  kind: MobilePushEventKind,
  extra?: {
    entityId?: string;
    workstreamId?: string;
  },
): string {
  const safeScheme = scheme.trim() || "nous";
  const qs = new URLSearchParams({
    hub: hubId,
    session: sessionId,
    kind,
  });
  if (extra?.entityId && extra.entityId.trim()) {
    qs.set("entityId", extra.entityId.trim());
  }
  if (extra?.workstreamId && extra.workstreamId.trim()) {
    qs.set("workstreamId", extra.workstreamId.trim());
  }
  return `${safeScheme}://open?${qs.toString()}`;
}

/**
 * Pure helper evaluating whether `nowMs` falls within a device's configured Quiet Hours
 * (Do-Not-Disturb) window in its IANA timezone. Accurately handles both daytime windows
 * (e.g. `09:00 -> 17:00`) and overnight wrap-around windows (e.g. `23:00 -> 07:30`).
 */
export function isInQuietHours(
  quietHours: PushQuietHours | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!quietHours || !quietHours.enabled) return false;

  const startMinutes = quietHours.startHour * 60 + quietHours.startMinute;
  const endMinutes = quietHours.endHour * 60 + quietHours.endMinute;
  if (startMinutes === endMinutes) {
    return true;
  }

  let hour = 0;
  let minute = 0;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: quietHours.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(new Date(nowMs));
    const hourPart = parts.find((p) => p.type === "hour")?.value;
    const minutePart = parts.find((p) => p.type === "minute")?.value;
    hour = Number.parseInt(hourPart ?? "0", 10) % 24;
    minute = Number.parseInt(minutePart ?? "0", 10);
  } catch {
    const d = new Date(nowMs);
    hour = d.getUTCHours();
    minute = d.getUTCMinutes();
  }

  const currentMinutes = hour * 60 + minute;
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  // Overnight wrap-around window (e.g. 23:00 -> 07:30)
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

/**
 * Classifies whether an `approval_req` payload represents a Hard L2 approval
 * (eligible for `time-sensitive` interruption and Quiet Hours / Mute `bypassHardL2`).
 */
export function isHardL2ApprovalPayload(req: Partial<ApprovalRequest>): boolean {
  if (req.riskTier === "hard_l2") return true;
  if (req.riskTier === "soft_l2") return false;
  if (req.denyAllowSession === true) return true;
  if (req.denyAllowSession === false) return false;
  if (req.matchedRule && isHardL2Rule(req.matchedRule)) return true;
  if (req.toolName && isHardL2Rule(req.toolName)) return true;
  return false;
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

function sanitizeAndTruncatePushText(text: string, maxLen: number): string {
  const redacted = redactSecrets(text);
  const clean = redacted.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Pluggable Mobile Push Notification Dispatcher:
 * - Subscribes to durable Hub events (`assistant_final`, `error`, `approval_req`,
 *   `decision_requested`, `browser_takeover_req`, `terminal_attention_updated`/`terminal_attention_opened`)
 * - Suppresses `NO_REPLY`, redacts secrets via `redactSecrets(...)`, enforces Quiet Hours (DND)
 *   and per-session mute (with Hard L2 bypass), and attaches live `badge` + rich `entityId`/`workstreamId`
 * - Dispatches non-blocking notifications to enabled `device_push_channels`
 *   (native HTTP/2 APNs, self-hosted Bark with optional AES-256-CBC E2EE, signed JSON Webhooks)
 */
export class MobilePushService {
  private readonly fetchImpl: typeof fetch;
  private readonly apnsProvider?: ApnsPushProvider;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly inflight = new Set<Promise<void>>();
  private unsubscribeDurable: (() => void) | null = null;

  constructor(
    private readonly ctx: HubContext,
    opts: MobilePushServiceOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.apnsProvider = opts.apnsProvider;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 8_000);
    this.now = opts.now ?? (() => Date.now());
  }

  public start(): void {
    if (this.unsubscribeDurable) return;
    this.unsubscribeDurable = this.ctx.eventBus.onDurable((evt) => {
      const notifications = this.mapDurableEventToPushes(evt);
      for (const notification of notifications) {
        this.dispatchEventNonBlocking(notification);
      }
    });
  }

  public stop(): void {
    if (this.unsubscribeDurable) {
      this.unsubscribeDurable();
      this.unsubscribeDurable = null;
    }
    this.apnsProvider?.close?.();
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
      badge: this.computeLiveBadgeCount(),
      timestamp: this.now(),
    };
    return this.dispatchToChannel(channel, payload, { bypassSuppression: true });
  }

  private resolveHubId(): string {
    if (this.ctx.cloudPortAllowed) {
      const fp = this.ctx.cloudPort.getStatus().hubFingerprint;
      if (fp) return fp.slice(0, 16);
    }
    return this.ctx.profileName || "default";
  }

  private computeLiveBadgeCount(): number {
    try {
      const inbox = buildInboxPayload(this.ctx);
      return inbox.actionableCount;
    } catch {
      return 0;
    }
  }

  private mapDurableEventToPushes(evt: {
    sessionId: string;
    kind: string;
    payload: unknown;
    createdAt: number;
  }): MobilePushPayload[] {
    const hubId = this.resolveHubId();
    const sess = evt.sessionId ? this.ctx.orchestrator.getSession(evt.sessionId) : null;
    const bot = sess ? this.ctx.orchestrator.getBot(sess.botId) : null;
    const botName = bot?.name ? redactSecrets(bot.name) : undefined;
    const prefix = botName ?? "Nous";
    const sessionLabel = sess?.title ? `${prefix} · ${redactSecrets(sess.title)}` : prefix;
    const workstreamId = sess?.workstreamId ?? undefined;

    if (evt.kind === "assistant_final") {
      const p = (evt.payload ?? {}) as { finalText?: unknown };
      const rawText = typeof p.finalText === "string" ? p.finalText : "";
      if (rawText && isSilentNoReply(rawText)) {
        return [];
      }
      const snippet = rawText.trim()
        ? sanitizeAndTruncatePushText(rawText, 140)
        : "Turn completed.";
      return [
        {
          kind: "turn_completed",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(sessionLabel, 100),
          body: snippet,
          urgent: false,
          isHardL2: false,
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "error") {
      const p = (evt.payload ?? {}) as { message?: unknown };
      const msg =
        typeof p.message === "string" && p.message.trim()
          ? sanitizeAndTruncatePushText(p.message, 140)
          : "Turn failed.";
      return [
        {
          kind: "turn_failed",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(`${sessionLabel} (Error)`, 100),
          body: msg,
          urgent: true,
          isHardL2: false,
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "approval_req") {
      const req = (evt.payload ?? {}) as Partial<ApprovalRequest>;
      const tool = req.toolName ? String(req.toolName) : "Tool";
      const summary = req.summary
        ? sanitizeAndTruncatePushText(String(req.summary), 120)
        : sanitizeAndTruncatePushText(`Approval required for ${tool}`, 120);
      const isHardL2 = isHardL2ApprovalPayload(req);
      const entityId =
        typeof req.approvalId === "string" && req.approvalId.trim()
          ? req.approvalId.trim()
          : undefined;
      return [
        {
          kind: "approval_req",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(`Approval Needed · ${prefix}`, 100),
          ...(sess?.title ? { subtitle: sanitizeAndTruncatePushText(sess.title, 80) } : {}),
          body: summary,
          urgent: true,
          isHardL2,
          ...(entityId ? { entityId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "decision_requested") {
      const p = (evt.payload ?? {}) as {
        decisionId?: unknown;
        id?: unknown;
        title?: unknown;
        question?: unknown;
      };
      const rawTitle =
        typeof p.title === "string" && p.title.trim() ? p.title.trim() : "Decision Needed";
      const body =
        typeof p.question === "string" && p.question.trim()
          ? sanitizeAndTruncatePushText(p.question, 140)
          : "An agent is waiting for your decision.";
      const rawEntityId =
        typeof p.decisionId === "string" && p.decisionId.trim()
          ? p.decisionId.trim()
          : typeof p.id === "string" && p.id.trim()
            ? p.id.trim()
            : undefined;
      return [
        {
          kind: "decision_requested",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(`${rawTitle} · ${prefix}`, 100),
          ...(sess?.title ? { subtitle: sanitizeAndTruncatePushText(sess.title, 80) } : {}),
          body,
          urgent: true,
          isHardL2: false,
          ...(rawEntityId ? { entityId: rawEntityId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "anomaly_detected") {
      const p = (evt.payload ?? {}) as {
        severity?: unknown;
        kind?: unknown;
        title?: unknown;
        summary?: unknown;
      };
      if (p.severity !== "critical") return [];
      const anomKind = typeof p.kind === "string" && p.kind.trim() ? p.kind.trim() : "ANOMALY";
      const rawTitle =
        typeof p.title === "string" && p.title.trim()
          ? redactSecrets(p.title.trim())
          : `Critical Anomaly (${anomKind})`;
      const rawBody =
        typeof p.summary === "string" && p.summary.trim()
          ? sanitizeAndTruncatePushText(p.summary.trim(), 160)
          : `Critical AgentOps anomaly ${anomKind} detected on ${sessionLabel}.`;
      return [
        {
          kind: "anomaly_critical",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(`Critical Alert · ${rawTitle}`, 100),
          body: rawBody,
          urgent: true,
          isHardL2: false,
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "browser_takeover_req") {
      const p = (evt.payload ?? {}) as {
        takeoverId?: unknown;
        id?: unknown;
        origin?: unknown;
        reason?: unknown;
        hintUrl?: unknown;
        tabLabel?: unknown;
      };
      const entityId =
        typeof p.takeoverId === "string" && p.takeoverId.trim()
          ? p.takeoverId.trim()
          : typeof p.id === "string" && p.id.trim()
            ? p.id.trim()
            : undefined;
      const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : "";
      const subtitleSource =
        (typeof p.tabLabel === "string" && p.tabLabel.trim()) ||
        (typeof p.hintUrl === "string" && p.hintUrl.trim()) ||
        "";
      const bodyText =
        reason ||
        (subtitleSource
          ? `Manual sign-in required for ${subtitleSource}`
          : "Browser takeover requested.");
      return [
        {
          kind: "browser_takeover_req",
          hubId,
          sessionId: evt.sessionId,
          title: sanitizeAndTruncatePushText(`Browser Takeover · ${prefix}`, 100),
          ...(subtitleSource ? { subtitle: sanitizeAndTruncatePushText(subtitleSource, 80) } : {}),
          body: sanitizeAndTruncatePushText(bodyText, 140),
          urgent: true,
          isHardL2: false,
          ...(entityId ? { entityId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge: this.computeLiveBadgeCount(),
          timestamp: evt.createdAt,
        },
      ];
    }

    if (evt.kind === "terminal_attention_updated" || evt.kind === "terminal_attention_opened") {
      const p = (evt.payload ?? {}) as {
        opened?: unknown;
        id?: unknown;
        attentionId?: unknown;
        nodeId?: unknown;
        nodeName?: unknown;
        terminalName?: unknown;
        terminalAddress?: unknown;
        state?: unknown;
        snippet?: unknown;
      };
      const openedList: Array<Record<string, unknown>> =
        evt.kind === "terminal_attention_updated"
          ? Array.isArray(p.opened)
            ? p.opened.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
            : []
          : [p as Record<string, unknown>];
      if (openedList.length === 0) return [];

      const badge = this.computeLiveBadgeCount();
      return openedList.map((item) => {
        const entityId =
          typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : typeof item.attentionId === "string" && item.attentionId.trim()
              ? item.attentionId.trim()
              : undefined;
        const nodeLabel =
          (typeof item.nodeName === "string" && item.nodeName.trim()) ||
          (typeof p.nodeName === "string" && p.nodeName.trim()) ||
          (typeof item.nodeId === "string" && item.nodeId.trim()) ||
          (typeof p.nodeId === "string" && p.nodeId.trim()) ||
          "Node";
        const termLabel =
          (typeof item.terminalName === "string" && item.terminalName.trim()) ||
          (typeof item.terminalAddress === "string" && item.terminalAddress.trim()) ||
          "Terminal";
        const stateLabel =
          typeof item.state === "string" && item.state.trim() ? item.state.trim() : "attention";
        const rawSnippet =
          typeof item.snippet === "string" && item.snippet.trim()
            ? item.snippet.trim()
            : `${termLabel} needs attention (${stateLabel}).`;

        return {
          kind: "terminal_attention_opened" as const,
          hubId,
          sessionId: evt.sessionId || "",
          title: sanitizeAndTruncatePushText(`Terminal Attention · ${nodeLabel}`, 100),
          subtitle: sanitizeAndTruncatePushText(termLabel, 80),
          body: sanitizeAndTruncatePushText(rawSnippet, 140),
          urgent: true,
          isHardL2: false,
          ...(entityId ? { entityId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(botName ? { botName } : {}),
          badge,
          timestamp: evt.createdAt,
        };
      });
    }

    return [];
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
    rawPayload: MobilePushPayload,
    opts: DispatchPushOptions = {},
  ): Promise<MobilePushDeliveryResult> {
    // Belt-and-suspenders secret redaction before leaving the Hub
    const payload: MobilePushPayload = {
      ...rawPayload,
      title: redactSecrets(rawPayload.title),
      ...(rawPayload.subtitle !== undefined ? { subtitle: redactSecrets(rawPayload.subtitle) } : {}),
      body: redactSecrets(rawPayload.body),
      ...(rawPayload.botName !== undefined ? { botName: redactSecrets(rawPayload.botName) } : {}),
    };

    const deepLinkUrl = buildMobilePushDeepLink(
      channel.deepLinkScheme,
      payload.hubId,
      payload.sessionId,
      payload.kind,
      {
        ...(payload.entityId ? { entityId: payload.entityId } : {}),
        ...(payload.workstreamId ? { workstreamId: payload.workstreamId } : {}),
      },
    );

    const nowMs = opts.nowMs ?? this.now();
    const allowHardL2Bypass = Boolean(
      payload.isHardL2 && (channel.quietHours?.bypassHardL2 ?? true),
    );
    if (!opts.bypassSuppression && !allowHardL2Bypass) {
      if (payload.sessionId && channel.mutedSessionIds.includes(payload.sessionId)) {
        return {
          ok: true,
          provider: channel.provider,
          deepLinkUrl,
          suppressed: true,
          suppressedReason: "muted_session",
        };
      }
      if (isInQuietHours(channel.quietHours, nowMs)) {
        return {
          ok: true,
          provider: channel.provider,
          deepLinkUrl,
          suppressed: true,
          suppressedReason: "quiet_hours",
        };
      }
    }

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
        ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
        body: payload.body,
        ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
        deepLinkUrl,
        interruptionLevel: payload.isHardL2 ? "time-sensitive" : "active",
        category: payload.kind,
        payload,
      });
      return {
        ok: res.ok,
        provider: "apns",
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.apnsId ? { apnsId: res.apnsId } : {}),
        ...(res.reason ? { apnsReason: res.reason } : {}),
        ...(res.invalidToken !== undefined ? { invalidToken: res.invalidToken } : {}),
        ...(res.unregistered !== undefined ? { unregistered: res.unregistered } : {}),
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
      const level = payload.urgent || payload.isHardL2 ? "timeSensitive" : "active";
      const barkMessage: Record<string, unknown> = {
        title: payload.title,
        ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
        body: payload.body,
        group: "Nous",
        level,
        url: deepLinkUrl,
        ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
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
      ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
      body: payload.body,
      level: payload.urgent || payload.isHardL2 ? "timeSensitive" : "active",
      isHardL2: Boolean(payload.isHardL2),
      ...(payload.entityId ? { entityId: payload.entityId } : {}),
      ...(payload.workstreamId ? { workstreamId: payload.workstreamId } : {}),
      ...(payload.botName ? { botName: payload.botName } : {}),
      ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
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
