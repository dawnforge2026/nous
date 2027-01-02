import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { E2eeRelayPeerClient, type RelayVirtualWsChannel } from "./cloud-port.js";
import type { IdentityKeyPair } from "./crypto.js";

const DEFAULT_MAX_HTTP_REQUEST_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_WS_PAYLOAD_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_VIRTUAL_WS_CONNECTIONS = 8;
const SESSION_COOKIE_NAME = "nous_relay_proxy_session";
const SESSION_COOKIE_MAX_AGE_SEC = 7 * 24 * 60 * 60;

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
  if (!stripLocalTokenQuery || !parsedUrl.searchParams.has("token")) {
    return rawPath;
  }
  const sanitizedParams = new URLSearchParams(parsedUrl.searchParams);
  sanitizedParams.delete("token");
  const sanitizedQuery = sanitizedParams.toString();
  const sanitizedSearch = sanitizedQuery ? `?${sanitizedQuery}` : "";
  return `${parsedUrl.pathname}${sanitizedSearch}`;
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
   * Optional local bearer/cookie access token protecting `/api/*`, `/mcp/*`, and `/ws/ui`
   * on the local proxy port. Never forwarded over the E2EE relay wire.
   */
  localToken?: string;
  /** Maximum buffered incoming HTTP request body size in bytes (default 16 MiB). */
  maxHttpRequestBytes?: number;
  /** Maximum incoming WebSocket frame payload in bytes (default 1 MiB). */
  maxWsPayloadBytes?: number;
  /** Maximum concurrent local `/ws/ui` WebSocket connections bridged through this proxy (default 8). */
  maxVirtualWsConnections?: number;
}

export interface LocalRelayProxyStartResult {
  host: string;
  port: number;
  listenUrl: string;
  wsUiUrl: string;
  relayUrl: string;
  peerFingerprint: string;
  localAuthEnabled: boolean;
}

export interface LocalRelayProxyServer {
  start(): Promise<LocalRelayProxyStartResult>;
  stop(): Promise<void>;
  getActiveVirtualWsCount(): number;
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
    vary: "Origin",
  };
}

interface BridgedWsEntry {
  localWs: WebSocket;
  virtualWs: RelayVirtualWsChannel;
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
  const maxVirtualWsConnections = Math.max(
    1,
    Math.trunc(options.maxVirtualWsConnections ?? DEFAULT_MAX_VIRTUAL_WS_CONNECTIONS),
  );
  const localToken = options.localToken?.trim() || undefined;
  const cookieSecret = randomBytes(32);
  const extraAllowedOrigins = new Set(
    (options.allowedOrigins ?? [])
      .map((o) => o.trim().replace(/\/$/, "").toLowerCase())
      .filter(Boolean),
  );

  let server: Server | null = null;
  let wss: WebSocketServer | null = null;
  let boundPort = requestedPort;
  let activeClient: E2eeRelayPeerClient | null = null;
  let connectPromise: Promise<E2eeRelayPeerClient> | null = null;
  let stopped = false;

  const activeBridgedWs = new Set<BridgedWsEntry>();

  const closeAllBridgedWs = (code: number, reason: string): void => {
    const safeCode = sanitizeWsCloseCode(code);
    const safeReason = sanitizeWsCloseReason(reason);
    for (const entry of [...activeBridgedWs]) {
      activeBridgedWs.delete(entry);
      entry.cleanup();
      try {
        entry.virtualWs.close(safeCode, safeReason);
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
          closeAllBridgedWs(1012, "RELAY_DISCONNECTED");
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
            vary: "Origin",
          }
        : {};

      // Handle local proxy token session login/logout locally when localToken is enabled
      if (localToken && parsedUrl.pathname === "/api/v1/auth/session") {
        if (method === "DELETE") {
          writeJsonResponse(
            res,
            200,
            { ok: true },
            {
              ...corsHeaders,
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

      const forwardPath = sanitizeForwardedHttpPath(rawPath, parsedUrl, Boolean(localToken));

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
              if (allowedOrigin) {
                resHeaders["access-control-allow-origin"] = allowedOrigin;
                resHeaders["access-control-allow-credentials"] = "true";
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
        writeJsonResponse(res, 504, { error: "GATEWAY_TIMEOUT", message: msg }, corsHeaders);
        return;
      }
      writeJsonResponse(res, 502, { error: "RELAY_PROXY_ERROR", message: msg }, corsHeaders);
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

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      rejectRawUpgrade(socket, 400, "Bad Request", "INVALID_WS_URL");
      return;
    }

    if (parsedUrl.pathname !== "/ws/ui") {
      rejectRawUpgrade(socket, 404, "Not Found", "UNSUPPORTED_VIRTUAL_WS_PATH");
      return;
    }

    if (!isLocalRequestAuthorized(req, parsedUrl.searchParams.get("token"))) {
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

    let virtualWs: RelayVirtualWsChannel;
    try {
      virtualWs = await openVirtualWsWithRetry("/ws/ui");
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
    if (stopped || socketAborted || socket.destroyed || !wss) {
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

    wss.handleUpgrade(req, socket, head, (ws) => {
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
        localWs: ws,
        virtualWs,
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
          localAuthEnabled: Boolean(localToken),
        };
      }

      stopped = false;
      // Verify initial E2EE handshake before binding the local proxy port
      await getConnectedClient();

      wss = new WebSocketServer({ noServer: true, maxPayload: maxWsPayloadBytes });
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
        wss.close();
        wss = null;
        server = null;
        throw err;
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
        localAuthEnabled: Boolean(localToken),
      };
    },

    async stop(): Promise<void> {
      stopped = true;
      closeAllBridgedWs(1001, "PROXY_SHUTDOWN");
      resetActiveClient();

      const activeWss = wss;
      wss = null;
      if (activeWss) {
        await new Promise<void>((resolveWss) => {
          activeWss.close(() => resolveWss());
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
  };
}
