import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  GuardrailError,
  isSilentNoReply,
  type DevicePushChannelInternalRecord,
} from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  decodeBarkAes256Key,
  isHardL2Rule,
  type ApprovalRequest,
  type MobilePushEventKind,
  type PushQuietHours,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { buildInboxPayload } from "../routes/health-bootstrap.js";
import {
  assertSafeOutboundUrl,
  defaultOutboundDnsLookup,
  safeOutboundFetch,
  type OutboundDnsLookup,
} from "../utils/outbound-url.js";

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
  /** Optional direct `fetch` fallback used when `proxyUrl` fails with a transient proxy/TLS transport error. */
  directFetchImpl?: typeof fetch;
  /** Optional injectable DNS lookup for SSRF & networkBoundary IP validation. */
  dnsLookup?: OutboundDnsLookup;
  apnsProvider?: ApnsPushProvider;
  /** Optional outbound HTTP/HTTPS proxy URL (e.g. `hub.relay.proxyUrl`) for Bark & Webhook push delivery. */
  proxyUrl?: string;
  timeoutMs?: number;
  /** Backoff delays (ms) between transient retry attempts (default: `[250, 600]`, up to 2 retries). */
  retryDelaysMs?: readonly number[];
  /** Optional injectable sleep helper for deterministic retry tests. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Max concurrent in-flight outbound pushes per device channel (default: 4). */
  maxConcurrentPerChannel?: number;
  /** Sliding burst window (ms) for coalescing `anomaly_critical` bursts per channel (default: 10000; 0 disables). */
  anomalyBurstWindowMs?: number;
  /** Max individual `anomaly_critical` pushes per channel per burst window before coalescing (default: 5). */
  anomalyBurstMaxPerWindow?: number;
  /** Coalesce flush delay (ms) for excess `anomaly_critical` bursts (default: 200). */
  anomalyCoalesceDelayMs?: number;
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
 * (either official Bark iOS 32-byte UTF-8 ASCII format or 44-char Base64 encoding of 32 bytes)
 * and a 16-byte ASCII IV (`iv`), matching Bark's official `ciphertext` + `iv` E2EE protocol
 * so Apple APNs never sees plaintext notification content or deep links.
 */
export function encryptBarkPayloadAes256Cbc(
  plainJson: Record<string, unknown>,
  encryptionKeyB64: string,
  fixedIvAscii16?: string,
): { ciphertext: string; iv: string } {
  const keyBuf = decodeBarkAes256Key(encryptionKeyB64);
  if (!keyBuf || keyBuf.byteLength !== 32) {
    throw new Error(
      "BARK_INVALID_ENCRYPTION_KEY: expected 32-byte UTF-8 key or Base64-encoded 32-byte AES-256 key",
    );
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

function normalizeHeadersObject(headersInit?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const pair of headersInit) {
      const k = pair[0];
      const v = pair[1];
      if (k !== undefined && v !== undefined) {
        out[k] = v;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function buildProxyAuthHeader(parsedProxy: URL): string | null {
  if (!parsedProxy.username && !parsedProxy.password) return null;
  const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
  return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
}

const TRANSIENT_PUSH_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TRANSIENT_PUSH_MESSAGE_PATTERNS: readonly RegExp[] = [
  /PROXY_CONNECT_CLOSED_EARLY/i,
  /PROXY_TLS_CLOSED_BEFORE_HANDSHAKE/i,
  /PROXY_REQUEST_ABORTED/i,
  /PROXY_RESPONSE_CLOSED_EARLY/i,
  /PROXY_CONNECT_FAILED/i,
  /before secure tls connection was established/i,
  /network socket disconnected/i,
  /socket hang up/i,
  /fetch failed/i,
  /\b(ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|ECONNABORTED)\b/i,
  /\b(aborted|timed out|timeout)\b/i,
];

const NON_TRANSIENT_PUSH_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bunexpected redirect\b/i,
  /\bredirect\b.*(?:error|blocked|disallowed)/i,
];

/**
 * Classifies whether a thrown push transport error represents a transient network/proxy/TLS
 * failure eligible for bounded retry and (when using a proxy) direct-connection fallback.
 * Never classifies SSRF/guardrail rejections, blocked redirects, or non-transient application errors as retryable.
 */
export function isTransientPushTransportError(err: unknown): boolean {
  if (!err || err instanceof GuardrailError) return false;
  // First pass: check entire cause chain for non-retryable guardrail/redirect errors
  let inspect: unknown = err;
  for (let depth = 0; depth < 6 && inspect && typeof inspect === "object"; depth += 1) {
    if (inspect instanceof GuardrailError) return false;
    const rec = inspect as { message?: unknown; cause?: unknown };
    if (typeof rec.message === "string") {
      for (const pattern of NON_TRANSIENT_PUSH_MESSAGE_PATTERNS) {
        if (pattern.test(rec.message)) return false;
      }
    }
    inspect = rec.cause;
  }
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const rec = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && TRANSIENT_PUSH_ERROR_CODES.has(rec.code.toUpperCase())) {
      return true;
    }
    if (rec.name === "AbortError" || rec.name === "TimeoutError") {
      return true;
    }
    if (typeof rec.message === "string") {
      for (const pattern of TRANSIENT_PUSH_MESSAGE_PATTERNS) {
        if (pattern.test(rec.message)) return true;
      }
    }
    current = rec.cause;
  }
  if (typeof err === "string") {
    if (NON_TRANSIENT_PUSH_MESSAGE_PATTERNS.some((pattern) => pattern.test(err))) return false;
    return TRANSIENT_PUSH_MESSAGE_PATTERNS.some((pattern) => pattern.test(err));
  }
  return false;
}

function stripConnectionHeader(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "connection") continue;
    out[k] = v;
  }
  return out;
}

const noopSocketError = (): void => {
  // Intentional sink to prevent unhandled 'error' events during socket handoff or teardown.
};

interface HttpConnectTunnelResult {
  socket: net.Socket;
  takeHandoffState: () => { error: Error | null; closed: boolean };
}

function openHttpConnectTunnel(
  parsedProxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null,
  rejectUnauthorized?: boolean,
): Promise<HttpConnectTunnelResult> {
  return new Promise<HttpConnectTunnelResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("PROXY_REQUEST_ABORTED"));
      return;
    }
    const proxyHost = parsedProxy.hostname;
    const proxyPort = parsedProxy.port
      ? Number.parseInt(parsedProxy.port, 10)
      : parsedProxy.protocol === "https:"
        ? 443
        : 80;
    const authority = targetHost.includes(":")
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;
    const proxyAuth = buildProxyAuthHeader(parsedProxy);

    const rawSocket: net.Socket =
      parsedProxy.protocol === "https:"
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const cleanup = () => {
      rawSocket.removeListener("data", onData);
      rawSocket.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      // Attach silent error sink BEFORE removing onError so destroy() can never emit an uncaught error
      rawSocket.on("error", noopSocketError);
      rawSocket.removeListener("error", onError);
      cleanup();
      rawSocket.destroy();
      reject(err);
    };

    const onAbort = () => fail(new Error("PROXY_REQUEST_ABORTED"));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("PROXY_CONNECT_CLOSED_EARLY"));

    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) {
        if (headerBuf.byteLength > 16_384) {
          fail(new Error("PROXY_CONNECT_HEADER_TOO_LARGE"));
        }
        return;
      }
      const headerText = headerBuf.subarray(0, sepIdx).toString("latin1");
      const remainder = headerBuf.subarray(sepIdx + 4);
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine);
      const statusCode = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`PROXY_CONNECT_FAILED: ${statusLine || "Invalid proxy response"}`));
        return;
      }
      settled = true;
      cleanup();

      // Guard rawSocket across the Promise resolution microtask gap so an immediate
      // upstream TCP RST/FIN after HTTP 200 can never emit an unhandled 'error' event.
      let handoffError: Error | null = null;
      let handoffClosed = false;
      const onHandoffError = (err: Error) => {
        if (!handoffError) handoffError = err;
      };
      const onHandoffClose = () => {
        handoffClosed = true;
      };
      rawSocket.on("error", onHandoffError);
      rawSocket.on("close", onHandoffClose);
      rawSocket.removeListener("error", onError);

      if (remainder.byteLength > 0) {
        rawSocket.unshift(remainder);
      }

      resolve({
        socket: rawSocket,
        takeHandoffState: () => {
          rawSocket.removeListener("error", onHandoffError);
          rawSocket.removeListener("close", onHandoffClose);
          return { error: handoffError, closed: handoffClosed };
        },
      });
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    rawSocket.on("error", onError);
    rawSocket.on("close", onClose);
    rawSocket.on("data", onData);

    const connectEvent = parsedProxy.protocol === "https:" ? "secureConnect" : "connect";
    rawSocket.once(connectEvent, () => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
        "Connection: keep-alive",
        "",
        "",
      ];
      rawSocket.write(lines.join("\r\n"));
    });
  });
}

export interface ProxyAwarePushFetchOptions {
  /** Whether to verify TLS certificates (defaults to `true`). */
  rejectUnauthorized?: boolean;
}

/**
 * Zero-dependency outbound HTTP/HTTPS proxy `fetch` adapter for `MobilePushService`
 * (honoring `hub.relay.proxyUrl`). Supports plain `http://` targets via forward proxy
 * and `https://` targets via HTTP `CONNECT` + TLS tunneling.
 */
export function createProxyAwarePushFetch(
  proxyUrl: string,
  fetchOpts: ProxyAwarePushFetchOptions = {},
): typeof fetch {
  const parsedProxy = new URL(proxyUrl);
  if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
    throw new Error(`Unsupported proxy protocol "${parsedProxy.protocol}" (expected http: or https:)`);
  }
  const proxyHost = parsedProxy.hostname;
  const proxyPort = parsedProxy.port
    ? Number.parseInt(parsedProxy.port, 10)
    : parsedProxy.protocol === "https:"
      ? 443
      : 80;
  const proxyAuth = buildProxyAuthHeader(parsedProxy);

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const target = new URL(rawUrl);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = normalizeHeadersObject(init?.headers);
    const bodyBuf =
      init?.body === undefined || init?.body === null
        ? null
        : typeof init.body === "string"
          ? Buffer.from(init.body, "utf8")
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : Buffer.from(String(init.body), "utf8");
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }
    const signal = init?.signal;

    if (target.protocol === "http:") {
      const reqHeaders: Record<string, string> = {
        ...stripConnectionHeader(headers),
        host: target.host,
        connection: "close",
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      };
      return await new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("PROXY_REQUEST_ABORTED"));
          return;
        }
        let settled = false;
        const transport = parsedProxy.protocol === "https:" ? https : http;
        const req = transport.request(
          {
            host: proxyHost,
            port: proxyPort,
            method,
            path: target.href,
            headers: reqHeaders,
            agent: false,
            ...(parsedProxy.protocol === "https:" && fetchOpts.rejectUnauthorized !== undefined
              ? { rejectUnauthorized: fetchOpts.rejectUnauthorized }
              : {}),
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("error", (err) => fail(err));
            res.on("close", () => {
              if (!settled) {
                fail(new Error("PROXY_RESPONSE_CLOSED_EARLY"));
              }
            });
            res.on("data", (chunk: Buffer | string) => {
              chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
            });
            res.on("end", () => {
              if (settled) return;
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              req.on("error", noopSocketError);
              const bodyBuffer = Buffer.concat(chunks);
              const outHeaders = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (Array.isArray(v)) {
                  for (const item of v) outHeaders.append(k, item);
                } else if (v !== undefined) {
                  outHeaders.set(k, v);
                }
              }
              req.socket?.destroy();
              const statusCode = res.statusCode ?? 502;
              if (init?.redirect === "error" && statusCode >= 300 && statusCode < 400) {
                reject(new TypeError(`Redirect blocked (HTTP ${statusCode})`));
                return;
              }
              resolve(
                new Response(bodyBuffer, {
                  status: statusCode,
                  statusText: res.statusMessage ?? "",
                  headers: outHeaders,
                }),
              );
            });
          },
        );
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          req.on("error", noopSocketError);
          req.destroy();
          reject(err);
        };
        const onAbort = () => fail(new Error("PROXY_REQUEST_ABORTED"));
        signal?.addEventListener("abort", onAbort, { once: true });
        req.on("error", fail);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });
    }

    if (target.protocol === "https:") {
      const targetPort = target.port ? Number.parseInt(target.port, 10) : 443;
      const tunnel = await openHttpConnectTunnel(
        parsedProxy,
        target.hostname,
        targetPort,
        signal,
        fetchOpts.rejectUnauthorized,
      );
      const tunnelSocket = tunnel.socket;

      return await new Promise<Response>((resolve, reject) => {
        let settled = false;
        let tlsSocket: tls.TLSSocket | null = null;
        let req: http.ClientRequest | null = null;

        const attachTeardownSinks = () => {
          tunnelSocket.on("error", noopSocketError);
          tunnelSocket.removeListener("error", onError);
          if (tlsSocket) {
            tlsSocket.on("error", noopSocketError);
            tlsSocket.removeListener("error", onError);
            tlsSocket.removeListener("close", onTlsCloseBeforeConnect);
          }
          if (req) {
            req.on("error", noopSocketError);
            req.removeListener("error", onError);
          }
        };

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          attachTeardownSinks();
          req?.destroy();
          tlsSocket?.destroy();
          tunnelSocket.destroy();
          reject(err);
        };

        const onError = (err: Error) => fail(err);
        const onAbort = () => fail(new Error("PROXY_REQUEST_ABORTED"));
        const onTlsCloseBeforeConnect = () =>
          fail(new Error("PROXY_TLS_CLOSED_BEFORE_HANDSHAKE"));

        // Attach permanent error listener on tunnelSocket BEFORE detaching handoff guard
        // so listenerCount('error') never drops to 0.
        tunnelSocket.on("error", onError);
        const handoff = tunnel.takeHandoffState();

        if (signal?.aborted) {
          fail(new Error("PROXY_REQUEST_ABORTED"));
          return;
        }
        if (handoff.error) {
          fail(handoff.error);
          return;
        }
        if (handoff.closed || tunnelSocket.destroyed) {
          fail(new Error("PROXY_CONNECT_CLOSED_EARLY"));
          return;
        }

        signal?.addEventListener("abort", onAbort, { once: true });

        tlsSocket = tls.connect({
          socket: tunnelSocket,
          ...(net.isIP(target.hostname) ? {} : { servername: target.hostname }),
          ...(fetchOpts.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: fetchOpts.rejectUnauthorized }
            : {}),
        });
        tlsSocket.on("error", onError);
        tlsSocket.on("close", onTlsCloseBeforeConnect);

        tlsSocket.once("secureConnect", () => {
          if (settled) return;
          if (signal?.aborted) {
            fail(new Error("PROXY_REQUEST_ABORTED"));
            return;
          }
          tlsSocket!.removeListener("close", onTlsCloseBeforeConnect);

          const activeTlsSocket = tlsSocket!;
          req = https.request(
            {
              hostname: target.hostname,
              port: targetPort,
              method,
              path: `${target.pathname}${target.search}`,
              headers: {
                ...stripConnectionHeader(headers),
                host: target.host,
                connection: "close",
              },
              createConnection: () => activeTlsSocket,
              agent: false,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("error", onError);
              res.on("close", () => {
                if (!settled) {
                  fail(new Error("PROXY_RESPONSE_CLOSED_EARLY"));
                }
              });
              res.on("data", (chunk: Buffer | string) => {
                chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
              });
              res.on("end", () => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                attachTeardownSinks();
                const bodyBuffer = Buffer.concat(chunks);
                const outHeaders = new Headers();
                for (const [k, v] of Object.entries(res.headers)) {
                  if (Array.isArray(v)) {
                    for (const item of v) outHeaders.append(k, item);
                  } else if (v !== undefined) {
                    outHeaders.set(k, v);
                  }
                }
                tlsSocket?.destroy();
                tunnelSocket.destroy();
                const statusCode = res.statusCode ?? 502;
                if (init?.redirect === "error" && statusCode >= 300 && statusCode < 400) {
                  reject(new TypeError(`Redirect blocked (HTTP ${statusCode})`));
                  return;
                }
                resolve(
                  new Response(bodyBuffer, {
                    status: statusCode,
                    statusText: res.statusMessage ?? "",
                    headers: outHeaders,
                  }),
                );
              });
            },
          );
          req.on("error", onError);
          if (bodyBuf) req.write(bodyBuf);
          req.end();
        });
      });
    }

    throw new Error(`Unsupported target URL protocol "${target.protocol}"`);
  }) as typeof fetch;
}

const DEFAULT_MAX_CONCURRENT_PUSHES_PER_CHANNEL = 4;
const DEFAULT_ANOMALY_BURST_WINDOW_MS = 10_000;
const DEFAULT_ANOMALY_BURST_MAX_PER_WINDOW = 5;
const DEFAULT_ANOMALY_COALESCE_DELAY_MS = 200;
const DEFAULT_PUSH_RETRY_DELAYS_MS: readonly number[] = [250, 600];

interface ChannelPushQueue {
  active: number;
  pending: Array<() => void>;
}

interface ChannelAnomalyBurstState {
  recentTimestamps: number[];
  coalescedCount: number;
  latestPayload: MobilePushPayload | null;
  latestChannel: DevicePushChannelInternalRecord | null;
  timer: NodeJS.Timeout | null;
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
  private readonly directFetchImpl?: typeof fetch;
  private readonly hasProxy: boolean;
  private readonly primaryDnsLookup: OutboundDnsLookup | null;
  private readonly directDnsLookup: OutboundDnsLookup | null;
  private readonly apnsProvider?: ApnsPushProvider;
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly maxConcurrentPerChannel: number;
  private readonly anomalyBurstWindowMs: number;
  private readonly anomalyBurstMaxPerWindow: number;
  private readonly anomalyCoalesceDelayMs: number;
  private readonly now: () => number;
  private readonly inflight = new Set<Promise<void>>();
  private readonly channelQueues = new Map<string, ChannelPushQueue>();
  private readonly anomalyBurstState = new Map<string, ChannelAnomalyBurstState>();
  private unsubscribeDurable: (() => void) | null = null;

  constructor(
    private readonly ctx: HubContext,
    opts: MobilePushServiceOptions = {},
  ) {
    const trimmedProxy = opts.proxyUrl?.trim();
    this.hasProxy = Boolean(trimmedProxy);
    const hasCustomFetch = Boolean(opts.fetchImpl);
    const hasCustomDirectFetch = Boolean(opts.directFetchImpl);
    this.fetchImpl =
      opts.fetchImpl ?? (trimmedProxy ? createProxyAwarePushFetch(trimmedProxy) : fetch);
    this.directFetchImpl = opts.directFetchImpl ?? (this.hasProxy ? fetch : undefined);
    this.primaryDnsLookup =
      opts.dnsLookup ?? (hasCustomFetch || this.hasProxy ? null : defaultOutboundDnsLookup);
    this.directDnsLookup =
      opts.dnsLookup ?? (hasCustomDirectFetch ? null : defaultOutboundDnsLookup);
    this.apnsProvider = opts.apnsProvider;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 8_000);
    this.retryDelaysMs = opts.retryDelaysMs
      ? opts.retryDelaysMs.slice(0, 2).map((ms) => Math.max(0, Math.trunc(ms)))
      : DEFAULT_PUSH_RETRY_DELAYS_MS;
    this.sleepImpl =
      opts.sleepImpl ??
      ((ms: number) =>
        ms <= 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const t = setTimeout(resolve, ms);
              t.unref?.();
            }));
    this.maxConcurrentPerChannel = Math.max(
      1,
      Math.trunc(opts.maxConcurrentPerChannel ?? DEFAULT_MAX_CONCURRENT_PUSHES_PER_CHANNEL),
    );
    this.anomalyBurstWindowMs = Math.max(
      0,
      Math.trunc(opts.anomalyBurstWindowMs ?? DEFAULT_ANOMALY_BURST_WINDOW_MS),
    );
    this.anomalyBurstMaxPerWindow = Math.max(
      1,
      Math.trunc(opts.anomalyBurstMaxPerWindow ?? DEFAULT_ANOMALY_BURST_MAX_PER_WINDOW),
    );
    this.anomalyCoalesceDelayMs = Math.max(
      0,
      Math.trunc(opts.anomalyCoalesceDelayMs ?? DEFAULT_ANOMALY_COALESCE_DELAY_MS),
    );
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
    for (const state of this.anomalyBurstState.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    this.anomalyBurstState.clear();
    this.apnsProvider?.close?.();
  }

  public async flushPending(): Promise<void> {
    for (const deviceId of [...this.anomalyBurstState.keys()]) {
      this.flushCoalescedAnomaliesForChannel(deviceId);
    }
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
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

  private enqueueChannelDispatch(
    channel: DevicePushChannelInternalRecord,
    payload: MobilePushPayload,
  ): void {
    const key = channel.deviceId;
    let queue = this.channelQueues.get(key);
    if (!queue) {
      queue = { active: 0, pending: [] };
      this.channelQueues.set(key, queue);
    }

    let resolveTask!: () => void;
    const task = new Promise<void>((resolve) => {
      resolveTask = resolve;
    });
    this.inflight.add(task);

    const run = () => {
      const q = this.channelQueues.get(key);
      if (!q) {
        this.inflight.delete(task);
        resolveTask();
        return;
      }
      q.active += 1;
      void this.dispatchToChannel(channel, payload)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          q.active = Math.max(0, q.active - 1);
          this.inflight.delete(task);
          resolveTask();
          const next = q.pending.shift();
          if (next) {
            next();
          } else if (q.active === 0) {
            this.channelQueues.delete(key);
          }
        });
    };

    if (queue.active < this.maxConcurrentPerChannel) {
      run();
    } else {
      queue.pending.push(run);
    }
  }

  private flushCoalescedAnomaliesForChannel(deviceId: string): void {
    const state = this.anomalyBurstState.get(deviceId);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const count = state.coalescedCount;
    const latestPayload = state.latestPayload;
    const latestChannel = state.latestChannel;
    state.coalescedCount = 0;
    state.latestPayload = null;
    state.latestChannel = null;
    if (count <= 0 || !latestPayload || !latestChannel) return;

    const coalescedPayload: MobilePushPayload =
      count === 1
        ? latestPayload
        : {
            ...latestPayload,
            title: sanitizeAndTruncatePushText(
              `Critical Alert · ${count} additional anomalies`,
              100,
            ),
            body: sanitizeAndTruncatePushText(
              `Coalesced ${count} critical anomaly alerts. Latest: ${latestPayload.body}`,
              160,
            ),
            timestamp: this.now(),
          };
    this.enqueueChannelDispatch(latestChannel, coalescedPayload);
  }

  private dispatchEventNonBlocking(payload: MobilePushPayload): void {
    const channels = this.ctx.orchestrator.listEnabledDevicePushChannelsForEvent(payload.kind);
    if (channels.length === 0) return;

    const nowMs = this.now();
    for (const channel of channels) {
      if (payload.kind === "anomaly_critical" && this.anomalyBurstWindowMs > 0) {
        let burst = this.anomalyBurstState.get(channel.deviceId);
        if (!burst) {
          burst = {
            recentTimestamps: [],
            coalescedCount: 0,
            latestPayload: null,
            latestChannel: null,
            timer: null,
          };
          this.anomalyBurstState.set(channel.deviceId, burst);
        }
        const cutoff = nowMs - this.anomalyBurstWindowMs;
        burst.recentTimestamps = burst.recentTimestamps.filter((ts) => ts >= cutoff);

        if (burst.recentTimestamps.length >= this.anomalyBurstMaxPerWindow) {
          burst.coalescedCount += 1;
          burst.latestPayload = payload;
          burst.latestChannel = channel;
          if (!burst.timer) {
            burst.timer = setTimeout(() => {
              this.flushCoalescedAnomaliesForChannel(channel.deviceId);
            }, this.anomalyCoalesceDelayMs);
            burst.timer.unref?.();
          }
          continue;
        }
        burst.recentTimestamps.push(nowMs);
      }

      this.enqueueChannelDispatch(channel, payload);
    }
  }

  private async executePushHttpPost(
    safeUrl: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<Response> {
    const runSingleAttempt = async (
      transport: typeof fetch,
      targetUrl: string,
      dnsLookup: OutboundDnsLookup | null,
    ): Promise<Response> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        return await safeOutboundFetch(
          targetUrl,
          {
            method: "POST",
            headers,
            body,
            signal: controller.signal,
          },
          {
            networkBoundary: this.ctx.networkBoundary,
            label: "Push endpointUrl",
            fetchImpl: transport,
            dnsLookup,
          },
        );
      } finally {
        clearTimeout(timer);
      }
    };

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt += 1) {
      try {
        return await runSingleAttempt(this.fetchImpl, safeUrl, this.primaryDnsLookup);
      } catch (err) {
        lastError = err;
        if (!isTransientPushTransportError(err)) {
          throw err;
        }
        if (attempt < this.retryDelaysMs.length) {
          await this.sleepImpl(this.retryDelaysMs[attempt]!);
        }
      }
    }

    if (this.hasProxy && this.directFetchImpl) {
      return await runSingleAttempt(this.directFetchImpl, safeUrl, this.directDnsLookup);
    }

    throw lastError;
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

      try {
        const res = await this.executePushHttpPost(
          pushUrl,
          { "content-type": "application/json; charset=utf-8" },
          JSON.stringify(requestBody),
        );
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
          error:
            err instanceof GuardrailError
              ? err.code
              : err instanceof Error
                ? err.message
                : String(err),
        };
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

    try {
      const res = await this.executePushHttpPost(safeWebhookEndpoint, headers, webhookBody);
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
        error:
          err instanceof GuardrailError
            ? err.code
            : err instanceof Error
              ? err.message
              : String(err),
      };
    }
  }
}
