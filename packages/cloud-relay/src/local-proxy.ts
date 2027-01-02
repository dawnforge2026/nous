import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { E2eeRelayPeerClient, type RelayVirtualWsChannel } from "./cloud-port.js";
import { computePublicKeyFingerprint, type IdentityKeyPair } from "./crypto.js";

const DEFAULT_MAX_HTTP_REQUEST_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_WS_PAYLOAD_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_BROWSER_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_VIRTUAL_WS_CONNECTIONS = 12;
const DEFAULT_DIRECT_PROBE_TIMEOUT_MS = 800;
const DEFAULT_DIRECT_PROBE_INTERVAL_MS = 10_000;
const MAX_PROBE_RESPONSE_BYTES = 512 * 1024;
const SESSION_COOKIE_NAME = "nous_relay_proxy_session";
const SESSION_COOKIE_MAX_AGE_SEC = 7 * 24 * 60 * 60;
export const PROXY_TRANSPORT_HEADER = "x-nous-proxy-transport";
export const PROXY_STATUS_PATH = "/_nous/proxy-status";

export type LocalProxyTransportMode = "direct" | "relay";

const TRUSTED_DESKTOP_ORIGINS = new Set<string>([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "nous-app://localhost",
  "http://nous-app.localhost",
  "https://nous-app.localhost",
]);

const ALLOWED_CORS_METHODS = "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS";
const ALLOWED_CORS_HEADERS =
  "content-type,authorization,idempotency-key,x-caller-id,x-session-id,x-filename,range";
const IDEMPOTENT_HTTP_METHODS = new Set<string>(["GET", "HEAD", "OPTIONS"]);

export function isIdempotentHttpMethod(method: string): boolean {
  return IDEMPOTENT_HTTP_METHODS.has(method.trim().toUpperCase());
}

export function isPerRequestTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.startsWith("TUNNEL_HTTP_TIMEOUT:") ||
    msg.startsWith("VIRTUAL_WS_OPEN_TIMEOUT:")
  );
}

export function isClientAbortError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.startsWith("TUNNEL_HTTP_ABORTED:");
}

export function shouldPreserveUpstreamContentLength(method: string, status: number): boolean {
  return method.trim().toUpperCase() === "HEAD" || status === 204 || status === 304;
}

export function isTransportDisconnectError(err: unknown): boolean {
  if (isPerRequestTimeoutError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "RELAY_PROXY_STOPPED") return false;
  if (
    msg === "E2EE_PEER_NOT_CONNECTED" ||
    msg === "RELAY_SOCKET_CLOSED" ||
    msg.includes("WebSocket is not open")
  ) {
    return true;
  }
  if (msg.startsWith("TUNNEL_DISCONNECTED:")) {
    const reason = msg.slice("TUNNEL_DISCONNECTED:".length);
    if (reason === "PEER_REVOKED" || reason === "PEER_CLOSED") {
      return false;
    }
    return true;
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ENOTCONN" ||
    code === "ECONNABORTED"
  ) {
    return true;
  }
  return false;
}

export function sanitizeForwardedHttpPath(
  rawPath: string,
  parsedUrl: URL,
  stripLocalTokenQuery: boolean,
): string {
  const hasLocalToken = parsedUrl.searchParams.has("localToken");
  const shouldStripToken = stripLocalTokenQuery && parsedUrl.searchParams.has("token");
  if (!shouldStripToken && !hasLocalToken) {
    return rawPath;
  }
  const sanitizedParams = new URLSearchParams(parsedUrl.searchParams);
  if (shouldStripToken) {
    sanitizedParams.delete("token");
  }
  if (hasLocalToken) {
    sanitizedParams.delete("localToken");
  }
  const sanitizedQuery = sanitizedParams.toString();
  const sanitizedSearch = sanitizedQuery ? `?${sanitizedQuery}` : "";
  return `${parsedUrl.pathname}${sanitizedSearch}`;
}

export type LocalProxyWsTarget =
  | { ok: true; kind: "ui" }
  | { ok: true; kind: "browser"; nodeId: string; profileId: string }
  | { ok: false; status: 400 | 404; statusText: "Bad Request" | "Not Found"; code: string };

function isSafeBrowserWsSegment(decoded: string): boolean {
  if (!decoded || !decoded.trim() || decoded.length > 256) return false;
  if (decoded === "." || decoded === "..") return false;
  if (decoded.includes("/") || decoded.includes("\\")) return false;
  if (/[\x00-\x1f\x7f]/.test(decoded)) return false;
  return true;
}

/**
 * Strictly validates virtual WebSocket upgrade paths accepted by `local-proxy`.
 * Supports `/ws/ui` and `/ws/browser/:nodeId/:profileId` (exact 2 non-empty segments,
 * valid `decodeURIComponent`, no path traversal or control characters).
 */
export function parseLocalProxyWsPath(rawUrl: string, pathname: string): LocalProxyWsTarget {
  const rawPathname = rawUrl.split("?")[0]?.split("#")[0] ?? "";
  if (rawPathname.includes("\\") || rawPathname.split("/").some((seg) => seg === "." || seg === "..")) {
    if (rawPathname.startsWith("/ws/browser")) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        code: "INVALID_BROWSER_WS_PATH",
      };
    }
    return {
      ok: false,
      status: 404,
      statusText: "Not Found",
      code: "UNSUPPORTED_VIRTUAL_WS_PATH",
    };
  }

  if (pathname === "/ws/ui") {
    return { ok: true, kind: "ui" };
  }

  if (pathname === "/ws/browser" || pathname.startsWith("/ws/browser/")) {
    const match = /^\/ws\/browser\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (!match) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        code: "INVALID_BROWSER_WS_PATH",
      };
    }
    let nodeId: string;
    let profileId: string;
    try {
      nodeId = decodeURIComponent(match[1]!);
      profileId = decodeURIComponent(match[2]!);
    } catch {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        code: "INVALID_BROWSER_WS_PATH",
      };
    }
    if (!isSafeBrowserWsSegment(nodeId) || !isSafeBrowserWsSegment(profileId)) {
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        code: "INVALID_BROWSER_WS_PATH",
      };
    }
    return { ok: true, kind: "browser", nodeId, profileId };
  }

  return {
    ok: false,
    status: 404,
    statusText: "Not Found",
    code: "UNSUPPORTED_VIRTUAL_WS_PATH",
  };
}

export function sanitizeForwardedWsPath(parsedUrl: URL, stripTokenQuery: boolean): string {
  const rawPath = `${parsedUrl.pathname}${parsedUrl.search}`;
  return sanitizeForwardedHttpPath(rawPath, parsedUrl, stripTokenQuery);
}

export interface LocalRelayProxyOptions {
  relayUrl: string;
  peerIdentity: IdentityKeyPair;
  hubPublicKeyPem: string;
  roomId?: string;
  proxyUrl?: string;
  allowLocalInsecureWs?: boolean;
  /** Local bind host (defaults to `127.0.0.1`). Non-loopback requires `allowNonLoopback: true`. */
  host?: string;
  /** Local bind port (defaults to `18787`; `0` selects an ephemeral port). */
  port?: number;
  /** Explicitly allow binding to a non-loopback address (default `false`). */
  allowNonLoopback?: boolean;
  /** Per-request HTTP and virtual WS open timeout in milliseconds (default `30000`). */
  timeoutMs?: number;
  /** Relay keepalive ping interval in milliseconds (default `20000`; `0` disables). */
  keepaliveIntervalMs?: number;
  /** Additional trusted browser origins permitted by the proxy CORS & WS Origin guard. */
  allowedOrigins?: string[];
  /**
   * Optional local bearer/cookie access token protecting `/api/*`, `/mcp/*`, `/ws/ui`,
   * and `/ws/browser/*` on the local proxy port. Never forwarded over the E2EE relay wire.
   */
  localToken?: string;
  /** Maximum buffered incoming HTTP request body size in bytes (default 16 MiB). */
  maxHttpRequestBytes?: number;
  /** Maximum incoming WebSocket frame payload in bytes for `/ws/ui` (default 1 MiB). */
  maxWsPayloadBytes?: number;
  /** Maximum WebSocket frame payload in bytes for `/ws/browser/*` (default 4 MiB). */
  maxBrowserWsPayloadBytes?: number;
  /** Maximum concurrent local virtual WebSocket connections bridged through this proxy (default 12). */
  maxVirtualWsConnections?: number;
  /** Optional direct LAN Hub HTTP(S) base URL for LAN-direct-first auto-failover. */
  directUrl?: string;
  /** Optional Hub API Bearer token used for direct LAN requests & probes (never logged). */
  directToken?: string;
  /** Timeout in ms for direct LAN health/identity probes (default `800`). */
  directProbeTimeoutMs?: number;
  /** Background periodic LAN re-probe interval in ms (default `10000`; `0` disables). */
  directProbeIntervalMs?: number;
  /** Allow direct LAN targets that do not expose a `hubFingerprint` field (default `false`, for tests). */
  allowUnverifiedDirectFingerprint?: boolean;
}

export interface LocalRelayProxyStatus {
  ok: true;
  transport: LocalProxyTransportMode;
  directConfigured: boolean;
  directHealthy: boolean;
  hubFingerprint: string;
  lastProbeAt: number | null;
  lastSwitchAt: number | null;
}

export interface LocalRelayProxyStartResult {
  host: string;
  port: number;
  listenUrl: string;
  wsUiUrl: string;
  relayUrl: string;
  peerFingerprint: string;
  hubFingerprint: string;
  transport: LocalProxyTransportMode;
  directConfigured: boolean;
  localAuthEnabled: boolean;
}

export interface LocalRelayProxyServer {
  start(): Promise<LocalRelayProxyStartResult>;
  stop(): Promise<void>;
  getActiveVirtualWsCount(): number;
  getStatus(): LocalRelayProxyStatus;
  reprobeDirect(): Promise<boolean>;
}

function normalizeHostLiteral(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isLoopbackBindHost(host: string): boolean {
  const norm = normalizeHostLiteral(host);
  if (norm === "localhost" || norm === "::1" || norm === "127.0.0.1") {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(norm);
}

function isWildcardBindHost(host: string): boolean {
  const norm = normalizeHostLiteral(host);
  return norm === "0.0.0.0" || norm === "::" || norm === "";
}

function formatHostForUrl(host: string): string {
  const norm = normalizeHostLiteral(host);
  return norm.includes(":") ? `[${norm}]` : norm;
}

function parseHostHeader(rawHost: string): { hostname: string; port?: number } | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    const hostname = normalizeHostLiteral(parsed.hostname);
    if (!hostname) return null;
    if (!parsed.port) {
      return { hostname };
    }
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname, port };
  } catch {
    return null;
  }
}

/**
 * Validates the HTTP `Host` header against DNS rebinding attacks.
 * When bound to loopback, ONLY loopback hostnames (`127.0.0.1`, `localhost`, `::1`)
 * matching the bound port are accepted.
 */
export function isAllowedLocalProxyHost(
  hostHeader: string | undefined,
  listenHost: string,
  boundPort: number,
): boolean {
  if (!hostHeader || !hostHeader.trim()) return false;
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;

  const effectivePort = parsed.port ?? 80;
  if (boundPort > 0 && effectivePort !== boundPort) {
    return false;
  }

  if (isLoopbackBindHost(listenHost)) {
    return isLoopbackBindHost(parsed.hostname);
  }
  if (isWildcardBindHost(listenHost)) {
    return true;
  }
  return (
    isLoopbackBindHost(parsed.hostname) ||
    parsed.hostname === normalizeHostLiteral(listenHost)
  );
}

/**
 * Validates the HTTP/WS `Origin` header to block CSRF and Cross-Site WebSocket Hijacking (CSWSH).
 */
export function isAllowedLocalProxyOrigin(
  origin: string,
  listenHost: string,
  boundPort: number,
  extraAllowedOrigins?: Iterable<string>,
): boolean {
  const norm = origin.trim().replace(/\/$/, "").toLowerCase();
  if (!norm || norm === "null") return false;
  if (TRUSTED_DESKTOP_ORIGINS.has(norm)) return true;

  if (extraAllowedOrigins) {
    for (const candidate of extraAllowedOrigins) {
      if (candidate.trim().replace(/\/$/, "").toLowerCase() === norm) {
        return true;
      }
    }
  }

  if (boundPort > 0) {
    if (
      norm === `http://127.0.0.1:${boundPort}` ||
      norm === `http://localhost:${boundPort}` ||
      norm === `http://[::1]:${boundPort}`
    ) {
      return true;
    }
    if (!isWildcardBindHost(listenHost) && !isLoopbackBindHost(listenHost)) {
      if (norm === `http://${formatHostForUrl(listenHost)}:${boundPort}`) {
        return true;
      }
    }
  }

  return false;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

function signProxySessionCookie(secret: Buffer, expiresAt: number): string {
  const payload = String(expiresAt);
  const mac = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return `${payload}.${mac}`;
}

function verifyProxySessionCookie(secret: Buffer, cookieValue: string, now = Date.now()): boolean {
  const dotIdx = cookieValue.indexOf(".");
  if (dotIdx <= 0) return false;
  const payload = cookieValue.slice(0, dotIdx);
  const providedMac = cookieValue.slice(dotIdx + 1);
  if (!providedMac) return false;
  const expiresAt = Number(payload);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  const expectedMac = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return timingSafeStringEqual(providedMac, expectedMac);
}

function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const trimmed = authorizationHeader.trim();
  if (trimmed.toLowerCase().startsWith("bearer ")) {
    const token = trimmed.slice(7).trim();
    return token || null;
  }
  return null;
}

function sanitizeWsCloseCode(code?: number): number {
  if (
    typeof code === "number" &&
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999))
  ) {
    return code;
  }
  return 1000;
}

function sanitizeWsCloseReason(reason?: string): string {
  if (!reason) return "";
  return reason.slice(0, 120);
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function mergeVaryOrigin(existing: string | undefined): string {
  if (!existing || !existing.trim()) return "Origin";
  const parts = existing
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === "origin")) {
    parts.push("Origin");
  }
  return parts.join(", ");
}

function mergeExposeHeaders(existing: string | undefined, headerName: string): string {
  const targetLower = headerName.toLowerCase();
  if (!existing || !existing.trim()) return headerName;
  const parts = existing
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === targetLower)) {
    parts.push(headerName);
  }
  return parts.join(", ");
}

export function isDirectTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    const msg = String(err ?? "").toLowerCase();
    return msg.includes("socket hang up") || msg.includes("direct_upstream_timeout");
  }
  const e = err as NodeJS.ErrnoException;
  const code = e.code;
  if (
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ENOTFOUND" ||
    code === "ECONNABORTED" ||
    code === "ERR_SOCKET_CLOSED" ||
    code === "EHOSTDOWN"
  ) {
    return true;
  }
  const msg = (e.message ?? "").toLowerCase();
  return (
    msg.includes("socket hang up") ||
    msg.includes("direct_upstream_timeout") ||
    msg.includes("econnrefused") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    msg.includes("etimedout")
  );
}

interface ParsedDirectEndpoint {
  rawUrl: string;
  url: URL;
  basePath: string;
  isHttps: boolean;
  hostname: string;
  port: number;
}

function parseDirectEndpoint(rawDirectUrl: string): ParsedDirectEndpoint {
  const trimmed = rawDirectUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`INVALID_DIRECT_URL: "${rawDirectUrl}" is not a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `INVALID_DIRECT_URL: directUrl must use http:// or https:// (got "${parsed.protocol}")`,
    );
  }
  const isHttps = parsed.protocol === "https:";
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const basePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return {
    rawUrl: trimmed,
    url: parsed,
    basePath,
    isHttps,
    hostname: normalizeHostLiteral(parsed.hostname),
    port,
  };
}

interface DirectProbeJsonResult {
  ok: true;
  status: number;
  json: Record<string, unknown> | null;
}

function requestDirectProbeJson(
  endpoint: ParsedDirectEndpoint,
  path: string,
  directToken: string | undefined,
  timeoutMs: number,
): Promise<DirectProbeJsonResult | { ok: false; reason: "timeout" | "unreachable" }> {
  const boundedTimeout = Math.max(20, Math.trunc(timeoutMs));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result: DirectProbeJsonResult | { ok: false; reason: "timeout" | "unreachable" },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const reqFn = endpoint.isHttps ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (directToken) {
      headers.authorization = `Bearer ${directToken}`;
    }

    const req = reqFn(
      {
        hostname: endpoint.hostname,
        port: endpoint.port,
        method: "GET",
        path: `${endpoint.basePath}${path}`,
        headers,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_PROBE_RESPONSE_BYTES) {
            req.destroy();
            res.destroy();
            finish({ ok: false, reason: "unreachable" });
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          let json: Record<string, unknown> | null = null;
          if (chunks.length > 0) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                json = parsed as Record<string, unknown>;
              }
            } catch {
              json = null;
            }
          }
          finish({ ok: true, status, json });
        });
        res.on("error", () => {
          finish({ ok: false, reason: "unreachable" });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, reason: "timeout" });
    }, boundedTimeout);

    req.on("error", () => {
      finish({ ok: false, reason: "unreachable" });
    });
    req.end();
  });
}

async function probeDirectLanIdentity(params: {
  endpoint: ParsedDirectEndpoint;
  expectedHubFingerprint: string;
  directToken?: string;
  timeoutMs: number;
  allowUnverifiedDirectFingerprint: boolean;
}): Promise<{ ok: boolean; reason: string }> {
  const deadline = Date.now() + params.timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  const expectedLower = params.expectedHubFingerprint.toLowerCase();

  const checkCandidate = (
    res: DirectProbeJsonResult | { ok: false; reason: "timeout" | "unreachable" },
  ): "match" | "reject" | "fallback" => {
    if (!res.ok) return "reject";
    if (res.status === 401 || res.status === 403) return "reject";
    if (res.status === 404) return "fallback";
    if (res.status < 200 || res.status >= 300) return "reject";

    const rawFp =
      res.json && typeof res.json.hubFingerprint === "string"
        ? res.json.hubFingerprint.trim()
        : "";
    if (rawFp) {
      return timingSafeStringEqual(rawFp.toLowerCase(), expectedLower) ? "match" : "reject";
    }
    return "fallback";
  };

  // 1. Prefer lightweight /api/v1/relay/status first (returns hubFingerprint without full snapshot)
  const relayStatusRes = await requestDirectProbeJson(
    params.endpoint,
    "/api/v1/relay/status",
    params.directToken,
    remaining(),
  );
  const relayVerdict = checkCandidate(relayStatusRes);
  if (relayVerdict === "match") return { ok: true, reason: "fingerprint_verified" };
  if (relayVerdict === "reject") return { ok: false, reason: "relay_status_rejected" };

  // 2. Fallback to /api/v1/bootstrap (e.g. mock or Hub exposing hubFingerprint on bootstrap)
  const remAfterStatus = remaining();
  if (remAfterStatus <= 10) return { ok: false, reason: "timeout" };
  const bootstrapRes = await requestDirectProbeJson(
    params.endpoint,
    "/api/v1/bootstrap",
    params.directToken,
    remAfterStatus,
  );
  const bootVerdict = checkCandidate(bootstrapRes);
  if (bootVerdict === "match") return { ok: true, reason: "fingerprint_verified" };
  if (bootVerdict === "reject") return { ok: false, reason: "bootstrap_rejected" };

  if (
    params.allowUnverifiedDirectFingerprint &&
    ((relayStatusRes.ok && relayStatusRes.status >= 200 && relayStatusRes.status < 300) ||
      (bootstrapRes.ok && bootstrapRes.status >= 200 && bootstrapRes.status < 300))
  ) {
    return { ok: true, reason: "unverified_allowed" };
  }

  // 3. If explicitly opted-in to allowUnverifiedDirectFingerprint, accept /health 200 OK
  if (params.allowUnverifiedDirectFingerprint) {
    const remAfterBoot = remaining();
    if (remAfterBoot <= 10) return { ok: false, reason: "timeout" };
    const healthRes = await requestDirectProbeJson(
      params.endpoint,
      "/health",
      params.directToken,
      remAfterBoot,
    );
    if (healthRes.ok && healthRes.status >= 200 && healthRes.status < 300) {
      return { ok: true, reason: "health_unverified_allowed" };
    }
  }

  return { ok: false, reason: "missing_fingerprint" };
}

function writeJsonResponse(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function rejectRawUpgrade(socket: Duplex, status: number, statusText: string, body?: string): void {
  const payload = body ?? statusText;
  const response =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n` +
    `Connection: close\r\n\r\n` +
    payload;
  try {
    socket.write(response);
  } catch {
    // ignore broken pipe
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

function requiresLocalTokenForHttpPath(pathname: string): boolean {
  return pathname.startsWith("/api/") || pathname.startsWith("/mcp/");
}

function buildCorsHeaders(allowedOrigin: string): Record<string, string> {
  return {
    "access-control-allow-origin": allowedOrigin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": ALLOWED_CORS_METHODS,
    "access-control-allow-headers": ALLOWED_CORS_HEADERS,
    "access-control-expose-headers": PROXY_TRANSPORT_HEADER,
    vary: "Origin",
  };
}

interface BridgedWsEntry {
  transport: LocalProxyTransportMode;
  localWs: WebSocket;
  closeRemote: (code: number, reason: string) => void;
  cleanup: () => void;
}

export function createLocalRelayProxyServer(
  options: LocalRelayProxyOptions,
): LocalRelayProxyServer {
  const listenHost = (options.host ?? "127.0.0.1").trim() || "127.0.0.1";
  const requestedPort = options.port ?? 18787;
  if (!isLoopbackBindHost(listenHost) && !options.allowNonLoopback) {
    throw new Error(
      `REFUSED_NON_LOOPBACK_BIND: Refusing to bind local relay proxy to non-loopback host "${listenHost}" without explicit allowNonLoopback opt-in`,
    );
  }

  const timeoutMs = Math.max(1000, Math.trunc(options.timeoutMs ?? 30_000));
  const maxHttpRequestBytes = Math.max(
    1024,
    Math.trunc(options.maxHttpRequestBytes ?? DEFAULT_MAX_HTTP_REQUEST_BYTES),
  );
  const maxWsPayloadBytes = Math.max(
    1024,
    Math.trunc(options.maxWsPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES),
  );
  const maxBrowserWsPayloadBytes = Math.max(
    DEFAULT_MAX_BROWSER_WS_PAYLOAD_BYTES,
    maxWsPayloadBytes,
    Math.trunc(options.maxBrowserWsPayloadBytes ?? DEFAULT_MAX_BROWSER_WS_PAYLOAD_BYTES),
  );
  const maxVirtualWsConnections = Math.max(
    1,
    Math.trunc(options.maxVirtualWsConnections ?? DEFAULT_MAX_VIRTUAL_WS_CONNECTIONS),
  );
  const localToken = options.localToken?.trim() || undefined;
  const expectedHubFingerprint = computePublicKeyFingerprint(options.hubPublicKeyPem.trim());
  const directEndpoint = options.directUrl?.trim() ? parseDirectEndpoint(options.directUrl) : null;
  const directToken = options.directToken?.trim() || undefined;
  const directProbeTimeoutMs = Math.max(
    100,
    Math.trunc(options.directProbeTimeoutMs ?? DEFAULT_DIRECT_PROBE_TIMEOUT_MS),
  );
  const directProbeIntervalMs = Math.max(
    0,
    Math.trunc(options.directProbeIntervalMs ?? DEFAULT_DIRECT_PROBE_INTERVAL_MS),
  );
  const allowUnverifiedDirectFingerprint = Boolean(options.allowUnverifiedDirectFingerprint);
  const cookieSecret = randomBytes(32);
  const extraAllowedOrigins = new Set(
    (options.allowedOrigins ?? [])
      .map((o) => o.trim().replace(/\/$/, "").toLowerCase())
      .filter(Boolean),
  );

  let server: Server | null = null;
  let uiWss: WebSocketServer | null = null;
  let browserWss: WebSocketServer | null = null;
  let boundPort = requestedPort;
  let activeClient: E2eeRelayPeerClient | null = null;
  let connectPromise: Promise<E2eeRelayPeerClient> | null = null;
  let stopped = false;

  let activeTransport: LocalProxyTransportMode = "relay";
  let directHealthy = false;
  let lastProbeAt: number | null = null;
  let lastSwitchAt: number | null = null;
  let probeTimer: NodeJS.Timeout | null = null;
  let probeInFlight: Promise<boolean> | null = null;

  const activeBridgedWs = new Set<BridgedWsEntry>();

  const closeBridgedWs = (
    code: number,
    reason: string,
    filterTransport?: LocalProxyTransportMode,
  ): void => {
    const safeCode = sanitizeWsCloseCode(code);
    const safeReason = sanitizeWsCloseReason(reason);
    for (const entry of [...activeBridgedWs]) {
      if (filterTransport && entry.transport !== filterTransport) {
        continue;
      }
      activeBridgedWs.delete(entry);
      entry.cleanup();
      try {
        entry.closeRemote(safeCode, safeReason);
      } catch {
        // ignore
      }
      try {
        if (
          entry.localWs.readyState === WebSocket.OPEN ||
          entry.localWs.readyState === WebSocket.CONNECTING
        ) {
          entry.localWs.close(safeCode, safeReason);
        }
      } catch {
        // ignore
      }
    }
  };

  const switchTransport = (nextTransport: LocalProxyTransportMode): void => {
    if (nextTransport === "relay") {
      directHealthy = false;
    } else {
      directHealthy = true;
    }
    if (activeTransport === nextTransport) return;
    const prevTransport = activeTransport;
    activeTransport = nextTransport;
    lastSwitchAt = Date.now();
    closeBridgedWs(1012, "TRANSPORT_SWITCHED", prevTransport);
  };

  const reprobeDirect = async (): Promise<boolean> => {
    if (!directEndpoint || stopped) {
      directHealthy = false;
      if (activeTransport === "direct") {
        switchTransport("relay");
      }
      return false;
    }
    if (probeInFlight) return probeInFlight;
    probeInFlight = (async () => {
      const result = await probeDirectLanIdentity({
        endpoint: directEndpoint,
        expectedHubFingerprint,
        directToken,
        timeoutMs: directProbeTimeoutMs,
        allowUnverifiedDirectFingerprint,
      });
      if (stopped) return false;
      lastProbeAt = Date.now();
      if (result.ok) {
        switchTransport("direct");
        return true;
      }
      directHealthy = false;
      if (activeTransport === "direct") {
        switchTransport("relay");
      }
      return false;
    })().finally(() => {
      probeInFlight = null;
    });
    return probeInFlight;
  };

  const getStatus = (): LocalRelayProxyStatus => ({
    ok: true,
    transport: activeTransport,
    directConfigured: Boolean(directEndpoint),
    directHealthy,
    hubFingerprint: expectedHubFingerprint,
    lastProbeAt,
    lastSwitchAt,
  });

  const createRelayClient = () =>
    new E2eeRelayPeerClient({
      relayUrl: options.relayUrl.trim(),
      peerIdentity: options.peerIdentity,
      hubPublicKeyPem: options.hubPublicKeyPem.trim(),
      ...(options.roomId ? { roomId: options.roomId.trim() } : {}),
      ...(options.proxyUrl ? { proxyUrl: options.proxyUrl.trim() } : {}),
      allowLocalInsecureWs: Boolean(options.allowLocalInsecureWs),
      ...(options.keepaliveIntervalMs !== undefined
        ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
        : {}),
    });

  const getConnectedClient = async (): Promise<E2eeRelayPeerClient> => {
    if (stopped) {
      throw new Error("RELAY_PROXY_STOPPED");
    }
    if (activeClient) return activeClient;
    if (connectPromise) return connectPromise;
    connectPromise = (async () => {
      const client = createRelayClient();
      client.onDisconnected(() => {
        if (activeClient === client) {
          activeClient = null;
          closeBridgedWs(1012, "RELAY_DISCONNECTED", "relay");
        }
      });
      await client.connect();
      if (stopped) {
        client.close();
        throw new Error("RELAY_PROXY_STOPPED");
      }
      activeClient = client;
      return client;
    })().finally(() => {
      connectPromise = null;
    });
    return connectPromise;
  };

  const resetActiveClient = (): void => {
    if (activeClient) {
      const prev = activeClient;
      activeClient = null;
      try {
        void prev.close().catch(() => {
          // ignore
        });
      } catch {
        // ignore
      }
    }
  };

  const resetActiveClientIfMatch = (target: E2eeRelayPeerClient): void => {
    if (activeClient === target) {
      resetActiveClient();
    }
  };

  const isLocalRequestAuthorized = (
    req: IncomingMessage,
    queryToken?: string | null,
  ): boolean => {
    if (!localToken) return true;
    const bearer = extractBearerToken(
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    );
    if (bearer && timingSafeStringEqual(bearer, localToken)) return true;

    if (queryToken && timingSafeStringEqual(queryToken.trim(), localToken)) return true;

    const cookieVal = extractCookieValue(
      typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
      SESSION_COOKIE_NAME,
    );
    if (cookieVal && verifyProxySessionCookie(cookieSecret, cookieVal)) return true;

    return false;
  };

  const readRequestBodyBounded = async (
    req: IncomingMessage,
  ): Promise<{ ok: true; body?: Buffer } | { ok: false }> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxHttpRequestBytes) {
        return { ok: false };
      }
      chunks.push(buf);
    }
    return { ok: true, ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}) };
  };

  const forwardHttpDirect = (params: {
    req: IncomingMessage;
    res: ServerResponse;
    method: string;
    forwardPath: string;
    allowedOrigin?: string;
    endpoint: ParsedDirectEndpoint;
  }): Promise<"completed" | "failover_relay"> => {
    const { req, res, method, forwardPath, allowedOrigin, endpoint } = params;
    return new Promise((resolveForward, rejectForward) => {
      let settled = false;
      let headersCommitted = false;
      let clientAborted = false;
      let upstreamResRef: IncomingMessage | null = null;

      const finish = (outcome: "completed" | "failover_relay") => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolveForward(outcome);
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectForward(err);
      };

      const upstreamHeaders: Record<string, string> = {};
      const incomingAuth =
        typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";

      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === "host" ||
          lower === "connection" ||
          lower === "keep-alive" ||
          lower === "upgrade" ||
          lower === "origin" ||
          lower.startsWith("x-nous-internal-")
        ) {
          continue;
        }
        // When localToken is enabled, strip local proxy credentials so they never leak to the Hub
        if (localToken && (lower === "authorization" || lower === "cookie")) {
          continue;
        }
        if (typeof v === "string") upstreamHeaders[lower] = v;
        else if (Array.isArray(v)) upstreamHeaders[lower] = v.join(", ");
      }

      if (directToken && (localToken || !incomingAuth)) {
        upstreamHeaders.authorization = `Bearer ${directToken}`;
      }

      const reqFn = endpoint.isHttps ? httpsRequest : httpRequest;
      const upstreamReq = reqFn(
        {
          hostname: endpoint.hostname,
          port: endpoint.port,
          method,
          path: `${endpoint.basePath}${forwardPath}`,
          headers: upstreamHeaders,
          agent: false,
        },
        (upstreamRes) => {
          upstreamResRef = upstreamRes;
          if (clientAborted || res.writableEnded || res.destroyed) {
            upstreamRes.destroy();
            finish("completed");
            return;
          }

          const status = upstreamRes.statusCode ?? 502;
          const resHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            if (
              lower === "transfer-encoding" ||
              lower === "connection" ||
              lower === "keep-alive" ||
              lower === "upgrade" ||
              lower.startsWith("access-control-")
            ) {
              continue;
            }
            resHeaders[lower] = v;
          }
          resHeaders[PROXY_TRANSPORT_HEADER] = "direct";
          if (allowedOrigin) {
            resHeaders["access-control-allow-origin"] = allowedOrigin;
            resHeaders["access-control-allow-credentials"] = "true";
            const existingExpose =
              typeof resHeaders["access-control-expose-headers"] === "string"
                ? resHeaders["access-control-expose-headers"]
                : undefined;
            resHeaders["access-control-expose-headers"] = mergeExposeHeaders(
              existingExpose,
              PROXY_TRANSPORT_HEADER,
            );
            const existingVary =
              typeof resHeaders["vary"] === "string" ? resHeaders["vary"] : undefined;
            resHeaders["vary"] = mergeVaryOrigin(existingVary);
          }

          headersCommitted = true;
          res.writeHead(status, resHeaders);
          res.flushHeaders?.();

          if (shouldPreserveUpstreamContentLength(method, status)) {
            upstreamRes.resume();
            res.end();
            finish("completed");
            return;
          }

          upstreamRes.on("error", () => {
            if (!res.writableEnded && !res.destroyed) {
              res.destroy();
            }
            finish("completed");
          });
          res.once("finish", () => {
            finish("completed");
          });
          upstreamRes.pipe(res);
        },
      );

      upstreamReq.setTimeout(timeoutMs, () => {
        upstreamReq.destroy(
          Object.assign(new Error(`DIRECT_UPSTREAM_TIMEOUT: ${method} ${forwardPath}`), {
            code: "ETIMEDOUT",
          }),
        );
      });

      const onClientAbort = () => {
        if (res.writableFinished || clientAborted) return;
        clientAborted = true;
        upstreamReq.destroy();
        upstreamResRef?.destroy();
        finish("completed");
      };

      const cleanupListeners = () => {
        req.off("aborted", onClientAbort);
        res.off("close", onClientAbort);
      };

      req.once("aborted", onClientAbort);
      res.once("close", onClientAbort);

      upstreamReq.on("error", (err) => {
        if (clientAborted) {
          finish("completed");
          return;
        }
        if (!headersCommitted && isDirectTransportError(err)) {
          switchTransport("relay");
          if (isIdempotentHttpMethod(method) && !stopped && !clientAborted) {
            finish("failover_relay");
            return;
          }
        }
        if (headersCommitted) {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
          finish("completed");
          return;
        }
        fail(err);
      });

      if (isIdempotentHttpMethod(method)) {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
      }
    });
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let corsHeaders: Record<string, string> = {};
    try {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isAllowedLocalProxyHost(hostHeader, listenHost, boundPort)) {
        writeJsonResponse(res, 403, {
          error: "FORBIDDEN_HOST",
          message: "Untrusted Host header rejected by local relay proxy",
        });
        return;
      }

      const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      let allowedOrigin: string | undefined;
      if (rawOrigin !== undefined) {
        if (!isAllowedLocalProxyOrigin(rawOrigin, listenHost, boundPort, extraAllowedOrigins)) {
          writeJsonResponse(res, 403, {
            error: "CORS_ORIGIN_DENIED",
            message: "Untrusted Origin rejected by local relay proxy",
          });
          return;
        }
        allowedOrigin = rawOrigin;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") {
        const headers: Record<string, string> = allowedOrigin ? buildCorsHeaders(allowedOrigin) : {};
        res.writeHead(204, headers);
        res.end();
        return;
      }

      const rawPath = req.url && req.url.startsWith("/") ? req.url : "/";
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawPath, "http://127.0.0.1");
      } catch {
        writeJsonResponse(res, 400, { error: "INVALID_REQUEST_URL" });
        return;
      }

      corsHeaders = allowedOrigin
        ? {
            "access-control-allow-origin": allowedOrigin,
            "access-control-allow-credentials": "true",
            "access-control-expose-headers": PROXY_TRANSPORT_HEADER,
            vary: "Origin",
          }
        : {};

      // Local sanitized transport status endpoint (loopback-protected, never forwarded to Hub)
      if (parsedUrl.pathname === PROXY_STATUS_PATH && method === "GET") {
        const status = getStatus();
        writeJsonResponse(
          res,
          200,
          status as unknown as Record<string, unknown>,
          {
            ...corsHeaders,
            [PROXY_TRANSPORT_HEADER]: status.transport,
            "cache-control": "no-store",
          },
        );
        return;
      }

      // Handle local proxy token session login/logout locally when localToken is enabled
      if (localToken && parsedUrl.pathname === "/api/v1/auth/session") {
        if (method === "DELETE") {
          writeJsonResponse(
            res,
            200,
            { ok: true },
            {
              ...corsHeaders,
              [PROXY_TRANSPORT_HEADER]: activeTransport,
              "set-cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
            },
          );
          return;
        }
        if (method === "POST") {
          const read = await readRequestBodyBounded(req);
          if (!read.ok) {
            writeJsonResponse(res, 413, { error: "PAYLOAD_TOO_LARGE" }, corsHeaders);
            return;
          }
          let token = "";
          try {
            const parsed = JSON.parse((read.body ?? Buffer.alloc(0)).toString("utf8")) as {
              token?: unknown;
            };
            token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
          } catch {
            writeJsonResponse(res, 400, { error: "VALIDATION_ERROR", message: "Invalid JSON body" }, corsHeaders);
            return;
          }
          if (!token || !timingSafeStringEqual(token, localToken)) {
            writeJsonResponse(res, 401, { error: "UNAUTHORIZED" }, corsHeaders);
            return;
          }
          const expiresAt = Date.now() + SESSION_COOKIE_MAX_AGE_SEC * 1000;
          const signed = signProxySessionCookie(cookieSecret, expiresAt);
          writeJsonResponse(
            res,
            200,
            { ok: true, expiresAt },
            {
              ...corsHeaders,
              [PROXY_TRANSPORT_HEADER]: activeTransport,
              "set-cookie": `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
            },
          );
          return;
        }
      }

      if (
        localToken &&
        requiresLocalTokenForHttpPath(parsedUrl.pathname) &&
        !isLocalRequestAuthorized(req, parsedUrl.searchParams.get("token"))
      ) {
        writeJsonResponse(res, 401, { error: "UNAUTHORIZED" }, corsHeaders);
        return;
      }

      const forwardPath = sanitizeForwardedHttpPath(rawPath, parsedUrl, Boolean(localToken));

      // LAN-direct streaming reverse proxy path (zero full-body buffering + auto-failover to Relay)
      if (activeTransport === "direct" && directEndpoint) {
        const directOutcome = await forwardHttpDirect({
          req,
          res,
          method,
          forwardPath,
          allowedOrigin,
          endpoint: directEndpoint,
        });
        if (directOutcome === "completed") {
          return;
        }
        // Idempotent pre-header failover -> fall through seamlessly to E2EE Relay below
      }

      const bodyRead = await readRequestBodyBounded(req);
      if (!bodyRead.ok) {
        writeJsonResponse(res, 413, { error: "PAYLOAD_TOO_LARGE" }, corsHeaders);
        return;
      }
      const bodyBuf = bodyRead.body;

      const reqHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        // Never forward hop-by-hop headers, local Origin, local auth credentials, or internal headers
        if (
          lower === "host" ||
          lower === "connection" ||
          lower === "keep-alive" ||
          lower === "upgrade" ||
          lower === "content-length" ||
          lower === "authorization" ||
          lower === "cookie" ||
          lower === "origin" ||
          lower.startsWith("x-nous-internal-")
        ) {
          continue;
        }
        if (typeof v === "string") reqHeaders[lower] = v;
        else if (Array.isArray(v)) reqHeaders[lower] = v.join(", ");
      }

      let clientAborted = false;
      const abortController = new AbortController();
      const onClientAbort = () => {
        if (res.writableFinished || clientAborted) return;
        clientAborted = true;
        abortController.abort();
      };
      req.once("aborted", onClientAbort);
      res.once("close", onClientAbort);

      try {
        if (clientAborted || res.destroyed) {
          return;
        }

        let usedClient: E2eeRelayPeerClient | null = null;
        let headersCommitted = false;
        let omitBody = false;

        const runReq = async () => {
          const client = await getConnectedClient();
          usedClient = client;
          return client.requestHttpStream(method, forwardPath, {
            headers: reqHeaders,
            ...(bodyBuf ? { body: bodyBuf } : {}),
            timeoutMs,
            signal: abortController.signal,
            onHeaders: ({ status, headers, totalBytes }) => {
              if (clientAborted || res.writableEnded || res.destroyed) {
                throw new Error(`TUNNEL_HTTP_ABORTED: ${method} ${forwardPath}`);
              }
              const resHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(headers)) {
                const lower = k.toLowerCase();
                if (
                  lower === "transfer-encoding" ||
                  lower === "connection" ||
                  lower === "keep-alive" ||
                  lower === "upgrade" ||
                  lower.startsWith("access-control-")
                ) {
                  continue;
                }
                resHeaders[lower] = v;
              }
              resHeaders[PROXY_TRANSPORT_HEADER] = "relay";
              if (allowedOrigin) {
                resHeaders["access-control-allow-origin"] = allowedOrigin;
                resHeaders["access-control-allow-credentials"] = "true";
                resHeaders["access-control-expose-headers"] = mergeExposeHeaders(
                  resHeaders["access-control-expose-headers"],
                  PROXY_TRANSPORT_HEADER,
                );
                resHeaders["vary"] = mergeVaryOrigin(resHeaders["vary"]);
              }
              omitBody = shouldPreserveUpstreamContentLength(method, status);
              if (!omitBody) {
                if (totalBytes !== undefined) {
                  resHeaders["content-length"] = String(totalBytes);
                } else {
                  delete resHeaders["content-length"];
                }
              }
              headersCommitted = true;
              res.writeHead(status, resHeaders);
              res.flushHeaders?.();
            },
            onChunk: (chunk) => {
              if (omitBody) return;
              if (clientAborted || res.writableEnded || res.destroyed) {
                throw new Error(`TUNNEL_HTTP_ABORTED: ${method} ${forwardPath}`);
              }
              res.write(chunk);
            },
          });
        };

        try {
          await runReq();
        } catch (err) {
          if (clientAborted || isClientAbortError(err)) {
            if (headersCommitted && !res.writableEnded && !res.destroyed) {
              res.destroy();
            }
            return;
          }
          if (isTransportDisconnectError(err)) {
            if (usedClient) {
              resetActiveClientIfMatch(usedClient);
            } else if (activeBridgedWs.size === 0) {
              resetActiveClient();
            }
            if (!headersCommitted && isIdempotentHttpMethod(method) && !stopped && !clientAborted) {
              usedClient = null;
              await runReq();
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }

        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } finally {
        req.off("aborted", onClientAbort);
        res.off("close", onClientAbort);
      }
    } catch (err) {
      if (isClientAbortError(err)) {
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        return;
      }
      if (res.headersSent || res.writableEnded) {
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isPerRequestTimeoutError(err)) {
        writeJsonResponse(
          res,
          504,
          { error: "GATEWAY_TIMEOUT", message: msg },
          { ...corsHeaders, [PROXY_TRANSPORT_HEADER]: activeTransport },
        );
        return;
      }
      writeJsonResponse(
        res,
        502,
        { error: "RELAY_PROXY_ERROR", message: msg },
        { ...corsHeaders, [PROXY_TRANSPORT_HEADER]: activeTransport },
      );
    }
  };

  const openVirtualWsWithRetry = async (path: string): Promise<RelayVirtualWsChannel> => {
    let usedClient: E2eeRelayPeerClient | null = null;
    const attempt = async () => {
      const client = await getConnectedClient();
      usedClient = client;
      return client.openVirtualWs(path, { timeoutMs });
    };
    try {
      return await attempt();
    } catch (err) {
      if (stopped) {
        throw err;
      }
      if (isTransportDisconnectError(err)) {
        if (usedClient) {
          resetActiveClientIfMatch(usedClient);
        } else if (activeBridgedWs.size === 0) {
          resetActiveClient();
        }
        usedClient = null;
        return attempt();
      }
      if (isPerRequestTimeoutError(err) && activeBridgedWs.size === 0) {
        if (usedClient) {
          resetActiveClientIfMatch(usedClient);
        } else {
          resetActiveClient();
        }
        usedClient = null;
        return attempt();
      }
      throw err;
    }
  };

  const openDirectUpstreamWs = (
    req: IncomingMessage,
    parsedUrl: URL,
    endpoint: ParsedDirectEndpoint,
    upstreamMaxPayload: number,
  ): Promise<{
    upstreamWs: WebSocket;
    bufferedFrames: Array<{ data: RawData; isBinary: boolean }>;
  }> => {
    const wsProto = endpoint.isHttps ? "wss:" : "ws:";
    const forwardWsPath = sanitizeForwardedWsPath(parsedUrl, Boolean(localToken));
    const upstreamWsUrl = `${wsProto}//${endpoint.url.host}${endpoint.basePath}${forwardWsPath}`;
    const wsHeaders: Record<string, string> = {};
    const incomingAuth =
      typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    if (directToken && (localToken || !incomingAuth)) {
      wsHeaders.authorization = `Bearer ${directToken}`;
    } else if (!localToken && incomingAuth) {
      wsHeaders.authorization = incomingAuth;
    }

    return new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const bufferedFrames: Array<{ data: RawData; isBinary: boolean }> = [];
      const upstreamWs = new WebSocket(upstreamWsUrl, {
        headers: wsHeaders,
        maxPayload: upstreamMaxPayload,
        handshakeTimeout: Math.min(timeoutMs, Math.max(1500, directProbeTimeoutMs * 3)),
      });

      const onEarlyMessage = (data: RawData, isBinary: boolean) => {
        bufferedFrames.push({ data, isBinary });
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        upstreamWs.off("error", onEarlyError);
        upstreamWs.off("unexpected-response", onUnexpectedResponse);
        upstreamWs.off("close", onEarlyClose);
        // Keep buffering until handleUpgrade finishes attaching the live message listener
        resolveOpen({ upstreamWs, bufferedFrames });
      };

      const onEarlyError = (err: Error) => {
        if (settled) return;
        settled = true;
        upstreamWs.off("message", onEarlyMessage);
        upstreamWs.off("open", onOpen);
        upstreamWs.off("unexpected-response", onUnexpectedResponse);
        upstreamWs.off("close", onEarlyClose);
        rejectOpen(err);
      };

      const onUnexpectedResponse = (_req: IncomingMessage, res: IncomingMessage) => {
        res.resume();
        if (settled) return;
        settled = true;
        upstreamWs.off("message", onEarlyMessage);
        upstreamWs.off("open", onOpen);
        upstreamWs.off("error", onEarlyError);
        upstreamWs.off("close", onEarlyClose);
        rejectOpen(new Error(`DIRECT_WS_UNEXPECTED_RESPONSE:${res.statusCode ?? 0}`));
      };

      const onEarlyClose = (code: number) => {
        if (settled) return;
        settled = true;
        upstreamWs.off("message", onEarlyMessage);
        upstreamWs.off("open", onOpen);
        upstreamWs.off("error", onEarlyError);
        upstreamWs.off("unexpected-response", onUnexpectedResponse);
        rejectOpen(new Error(`DIRECT_WS_CLOSED_BEFORE_OPEN:${code}`));
      };

      // Attach listeners BEFORE open to prevent immediate hello-frame races
      upstreamWs.on("message", onEarlyMessage);
      upstreamWs.once("open", onOpen);
      upstreamWs.once("error", onEarlyError);
      upstreamWs.once("unexpected-response", onUnexpectedResponse);
      upstreamWs.once("close", onEarlyClose);
    });
  };

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isAllowedLocalProxyHost(hostHeader, listenHost, boundPort)) {
      rejectRawUpgrade(socket, 403, "Forbidden", "FORBIDDEN_HOST");
      return;
    }

    const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (
      rawOrigin !== undefined &&
      !isAllowedLocalProxyOrigin(rawOrigin, listenHost, boundPort, extraAllowedOrigins)
    ) {
      rejectRawUpgrade(socket, 403, "Forbidden", "CORS_ORIGIN_DENIED");
      return;
    }

    const rawReqUrl = req.url || "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawReqUrl, "http://127.0.0.1");
    } catch {
      rejectRawUpgrade(socket, 400, "Bad Request", "INVALID_WS_URL");
      return;
    }

    const wsTarget = parseLocalProxyWsPath(rawReqUrl, parsedUrl.pathname);
    if (!wsTarget.ok) {
      rejectRawUpgrade(socket, wsTarget.status, wsTarget.statusText, wsTarget.code);
      return;
    }

    const targetWss = wsTarget.kind === "browser" ? browserWss : uiWss;
    const upstreamMaxPayload =
      wsTarget.kind === "browser" ? maxBrowserWsPayloadBytes : maxWsPayloadBytes;

    if (
      !isLocalRequestAuthorized(
        req,
        parsedUrl.searchParams.get("token") ?? parsedUrl.searchParams.get("localToken"),
      )
    ) {
      rejectRawUpgrade(socket, 401, "Unauthorized", "UNAUTHORIZED");
      return;
    }

    if (activeBridgedWs.size >= maxVirtualWsConnections) {
      rejectRawUpgrade(socket, 429, "Too Many Requests", "TOO_MANY_CONNECTIONS");
      return;
    }

    let socketAborted = false;
    const onPreUpgradeClose = () => {
      socketAborted = true;
    };
    socket.once("close", onPreUpgradeClose);

    // Direct LAN WebSocket bridge path with seamless failover to E2EE Relay
    if (activeTransport === "direct" && directEndpoint) {
      let openedDirect: {
        upstreamWs: WebSocket;
        bufferedFrames: Array<{ data: RawData; isBinary: boolean }>;
      } | null = null;
      try {
        openedDirect = await openDirectUpstreamWs(
          req,
          parsedUrl,
          directEndpoint,
          upstreamMaxPayload,
        );
      } catch {
        // Direct LAN WebSocket failed -> failover to Relay cleanly
        switchTransport("relay");
      }

      if (openedDirect) {
        const { upstreamWs, bufferedFrames } = openedDirect;
        socket.off("close", onPreUpgradeClose);
        if (stopped || socketAborted || socket.destroyed || !targetWss) {
          try {
            upstreamWs.close(1001, "CLIENT_ABORTED");
          } catch {
            // ignore
          }
          return;
        }

        let remoteClosed = upstreamWs.readyState === WebSocket.CLOSED || upstreamWs.readyState === WebSocket.CLOSING;
        let remoteCloseCode = 1000;
        let remoteCloseReason = "";
        let localWsRef: WebSocket | null = null;
        let entryRef: BridgedWsEntry | null = null;

        const onUpstreamClose = (code: number, reasonBuf: Buffer) => {
          remoteClosed = true;
          const isAbnormalDirectDrop = code === 1006 || code === 1005;
          if (isAbnormalDirectDrop && activeTransport === "direct" && !stopped) {
            remoteCloseCode = 1012;
            remoteCloseReason = "TRANSPORT_SWITCHED";
            switchTransport("relay");
            if (entryRef && activeBridgedWs.has(entryRef)) {
              activeBridgedWs.delete(entryRef);
              entryRef.cleanup();
            }
            if (
              localWsRef &&
              (localWsRef.readyState === WebSocket.OPEN ||
                localWsRef.readyState === WebSocket.CONNECTING)
            ) {
              try {
                localWsRef.close(1012, "TRANSPORT_SWITCHED");
              } catch {
                // ignore
              }
            }
            return;
          }
          remoteCloseCode = code;
          remoteCloseReason = reasonBuf.toString("utf8");
          if (entryRef) {
            activeBridgedWs.delete(entryRef);
            entryRef.cleanup();
          }
          if (
            localWsRef &&
            (localWsRef.readyState === WebSocket.OPEN ||
              localWsRef.readyState === WebSocket.CONNECTING)
          ) {
            try {
              localWsRef.close(
                sanitizeWsCloseCode(code),
                sanitizeWsCloseReason(remoteCloseReason),
              );
            } catch {
              // ignore
            }
          }
        };

        const onUpstreamError = () => {
          if (activeTransport === "direct" && !stopped) {
            switchTransport("relay");
          }
          if (entryRef) {
            activeBridgedWs.delete(entryRef);
            entryRef.cleanup();
          }
          if (
            localWsRef &&
            (localWsRef.readyState === WebSocket.OPEN ||
              localWsRef.readyState === WebSocket.CONNECTING)
          ) {
            try {
              localWsRef.close(1012, "TRANSPORT_SWITCHED");
            } catch {
              // ignore
            }
          }
        };

        upstreamWs.on("close", onUpstreamClose);
        upstreamWs.on("error", onUpstreamError);

        targetWss.handleUpgrade(req, socket, head, (ws) => {
          localWsRef = ws;
          let cleaned = false;

          const onUpstreamMessage = (data: RawData, isBinary: boolean) => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(data, { binary: isBinary });
              } catch {
                // ignore
              }
            }
          };

          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            upstreamWs.off("close", onUpstreamClose);
            upstreamWs.off("error", onUpstreamError);
            upstreamWs.off("message", onUpstreamMessage);
          };

          if (remoteClosed || stopped) {
            cleanup();
            if (!stopped) {
              for (const frame of bufferedFrames.splice(0)) {
                onUpstreamMessage(frame.data, frame.isBinary);
              }
            }
            try {
              ws.close(
                sanitizeWsCloseCode(remoteCloseCode),
                sanitizeWsCloseReason(remoteCloseReason || "CLOSED"),
              );
            } catch {
              // ignore
            }
            return;
          }

          const entry: BridgedWsEntry = {
            transport: "direct",
            localWs: ws,
            closeRemote: (code, reason) => {
              if (
                upstreamWs.readyState === WebSocket.OPEN ||
                upstreamWs.readyState === WebSocket.CONNECTING
              ) {
                upstreamWs.close(code, reason);
              }
            },
            cleanup,
          };
          entryRef = entry;
          activeBridgedWs.add(entry);

          ws.on("message", (raw, isBinary) => {
            if (upstreamWs.readyState === WebSocket.OPEN) {
              try {
                upstreamWs.send(raw, { binary: isBinary });
              } catch {
                activeBridgedWs.delete(entry);
                cleanup();
                try {
                  ws.close(1011, "DIRECT_SEND_FAILED");
                } catch {
                  // ignore
                }
              }
            }
          });

          ws.on("close", (code, reasonBuf) => {
            activeBridgedWs.delete(entry);
            cleanup();
            const reason =
              reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString("utf8") : "CLIENT_CLOSED";
            try {
              if (
                upstreamWs.readyState === WebSocket.OPEN ||
                upstreamWs.readyState === WebSocket.CONNECTING
              ) {
                upstreamWs.close(sanitizeWsCloseCode(code), sanitizeWsCloseReason(reason));
              }
            } catch {
              // ignore
            }
          });

          ws.on("error", () => {
            activeBridgedWs.delete(entry);
            cleanup();
            try {
              upstreamWs.terminate();
            } catch {
              // ignore
            }
          });

          // Replace early buffering listener with live forwarding and flush buffered frames
          upstreamWs.removeAllListeners("message");
          upstreamWs.on("message", onUpstreamMessage);
          for (const frame of bufferedFrames.splice(0)) {
            onUpstreamMessage(frame.data, frame.isBinary);
          }
        });
        return;
      }
    }

    const relayWsPath = sanitizeForwardedWsPath(parsedUrl, true);
    let virtualWs: RelayVirtualWsChannel;
    try {
      virtualWs = await openVirtualWsWithRetry(relayWsPath);
    } catch (err) {
      socket.off("close", onPreUpgradeClose);
      if (!socket.destroyed) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPerRequestTimeoutError(err)) {
          rejectRawUpgrade(socket, 504, "Gateway Timeout", `RELAY_WS_TIMEOUT: ${msg}`);
        } else {
          rejectRawUpgrade(socket, 502, "Bad Gateway", `RELAY_WS_UNAVAILABLE: ${msg}`);
        }
      }
      return;
    }

    socket.off("close", onPreUpgradeClose);
    if (stopped || socketAborted || socket.destroyed || !targetWss) {
      virtualWs.close(1001, "CLIENT_ABORTED");
      return;
    }

    let remoteClosed = false;
    let remoteCloseInfo: { code?: number; reason?: string } = {};
    let localWsRef: WebSocket | null = null;
    let entryRef: BridgedWsEntry | null = null;

    const unsubRemoteClose = virtualWs.onClose((info) => {
      remoteClosed = true;
      remoteCloseInfo = info;
      if (entryRef) {
        activeBridgedWs.delete(entryRef);
        entryRef.cleanup();
      }
      if (
        localWsRef &&
        (localWsRef.readyState === WebSocket.OPEN || localWsRef.readyState === WebSocket.CONNECTING)
      ) {
        try {
          localWsRef.close(
            sanitizeWsCloseCode(info.code),
            sanitizeWsCloseReason(info.reason),
          );
        } catch {
          // ignore
        }
      }
    });

    targetWss.handleUpgrade(req, socket, head, (ws) => {
      localWsRef = ws;
      let unsubRemoteMsg: (() => void) | null = null;
      let cleaned = false;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unsubRemoteClose();
        unsubRemoteMsg?.();
      };

      if (remoteClosed || stopped) {
        if (!stopped) {
          const flushUnsub = virtualWs.onMessage((data) => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(data);
              } catch {
                // ignore
              }
            }
          });
          flushUnsub();
        }
        cleanup();
        try {
          ws.close(
            sanitizeWsCloseCode(remoteCloseInfo.code),
            sanitizeWsCloseReason(remoteCloseInfo.reason || "CLOSED"),
          );
        } catch {
          // ignore
        }
        return;
      }

      const entry: BridgedWsEntry = {
        transport: "relay",
        localWs: ws,
        closeRemote: (code, reason) => virtualWs.close(code, reason),
        cleanup,
      };
      entryRef = entry;
      activeBridgedWs.add(entry);

      ws.on("message", (raw) => {
        const text = rawDataToUtf8(raw);
        try {
          virtualWs.send(text);
        } catch {
          activeBridgedWs.delete(entry);
          cleanup();
          try {
            ws.close(1011, "RELAY_SEND_FAILED");
          } catch {
            // ignore
          }
        }
      });

      ws.on("close", (code, reasonBuf) => {
        activeBridgedWs.delete(entry);
        cleanup();
        const reason = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString("utf8") : "CLIENT_CLOSED";
        try {
          virtualWs.close(sanitizeWsCloseCode(code), sanitizeWsCloseReason(reason));
        } catch {
          // ignore
        }
      });

      ws.on("error", () => {
        activeBridgedWs.delete(entry);
        cleanup();
        try {
          virtualWs.close(1011, "LOCAL_WS_ERROR");
        } catch {
          // ignore
        }
      });

      // Attach onMessage after local ws listeners are armed; any buffered immediate
      // frames (such as `/ws/ui` `hello`) are flushed synchronously to `ws`.
      unsubRemoteMsg = virtualWs.onMessage((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(data);
          } catch {
            // ignore transient send error; close handler will clean up
          }
        }
      });
    });
  };

  return {
    async start(): Promise<LocalRelayProxyStartResult> {
      if (server) {
        const formattedHost = formatHostForUrl(listenHost);
        return {
          host: listenHost,
          port: boundPort,
          listenUrl: `http://${formattedHost}:${boundPort}`,
          wsUiUrl: `ws://${formattedHost}:${boundPort}/ws/ui`,
          relayUrl: options.relayUrl.trim(),
          peerFingerprint: options.peerIdentity.fingerprint,
          hubFingerprint: expectedHubFingerprint,
          transport: activeTransport,
          directConfigured: Boolean(directEndpoint),
          localAuthEnabled: Boolean(localToken),
        };
      }

      stopped = false;
      if (directEndpoint) {
        const directOk = await reprobeDirect();
        if (!directOk) {
          // Direct LAN unavailable or fingerprint mismatch -> verify E2EE Relay before binding
          await getConnectedClient();
        }
      } else {
        // Verify initial E2EE handshake before binding the local proxy port
        await getConnectedClient();
      }

      uiWss = new WebSocketServer({ noServer: true, maxPayload: maxWsPayloadBytes });
      browserWss = new WebSocketServer({ noServer: true, maxPayload: maxBrowserWsPayloadBytes });
      server = createServer((req, res) => {
        void handleHttpRequest(req, res);
      });
      server.on("upgrade", (req, socket, head) => {
        void handleUpgrade(req, socket, head);
      });

      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          server!.once("error", rejectListen);
          server!.listen(requestedPort, listenHost, () => {
            server!.off("error", rejectListen);
            resolveListen();
          });
        });
      } catch (err) {
        resetActiveClient();
        uiWss.close();
        uiWss = null;
        browserWss.close();
        browserWss = null;
        server = null;
        throw err;
      }

      if (directEndpoint && directProbeIntervalMs > 0) {
        probeTimer = setInterval(() => {
          void reprobeDirect();
        }, directProbeIntervalMs);
      }

      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : requestedPort;
      const formattedHost = formatHostForUrl(listenHost);
      return {
        host: listenHost,
        port: boundPort,
        listenUrl: `http://${formattedHost}:${boundPort}`,
        wsUiUrl: `ws://${formattedHost}:${boundPort}/ws/ui`,
        relayUrl: options.relayUrl.trim(),
        peerFingerprint: options.peerIdentity.fingerprint,
        hubFingerprint: expectedHubFingerprint,
        transport: activeTransport,
        directConfigured: Boolean(directEndpoint),
        localAuthEnabled: Boolean(localToken),
      };
    },

    async stop(): Promise<void> {
      stopped = true;
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
      closeBridgedWs(1001, "PROXY_SHUTDOWN");
      resetActiveClient();

      const activeUiWss = uiWss;
      uiWss = null;
      if (activeUiWss) {
        await new Promise<void>((resolveWss) => {
          activeUiWss.close(() => resolveWss());
        });
      }

      const activeBrowserWss = browserWss;
      browserWss = null;
      if (activeBrowserWss) {
        await new Promise<void>((resolveWss) => {
          activeBrowserWss.close(() => resolveWss());
        });
      }

      const activeServer = server;
      server = null;
      if (activeServer) {
        activeServer.closeAllConnections?.();
        await new Promise<void>((resolveSrv) => {
          activeServer.close(() => resolveSrv());
        });
      }
    },

    getActiveVirtualWsCount(): number {
      return activeBridgedWs.size;
    },

    getStatus,

    reprobeDirect,
  };
}
