import { createHmac } from "node:crypto";
import type { Context, Hono } from "hono";
import { parseCookieValue, timingSafeTokenEqual } from "../auth.js";
import type { HubContext } from "../context.js";
import { getRequestScheme } from "../utils/http-helpers.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

export const NODE_PROXY_COOKIE_NAME = "nous_node_proxy";
export const NODE_PROXY_TICKET_QUERY_PARAM = "__nous_proxy_ticket";
export const MIN_NODE_PROXY_PORT = 1024;
export const MAX_NODE_PROXY_PORT = 65535;
export const DEFAULT_PROXY_TICKET_TTL_SECONDS = 30 * 60; // 30 minutes
export const MIN_PROXY_TICKET_TTL_SECONDS = 60;
export const MAX_PROXY_TICKET_TTL_SECONDS = 60 * 60;
export const MAX_HUB_PROXY_REQUEST_BYTES = 10 * 1024 * 1024; // 10 MiB
export const NODE_PROXY_DOCUMENT_CSP_SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups";

const PROXIED_DOCUMENT_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
]);

/**
 * Returns true when an upstream response Content-Type represents an HTML, XHTML,
 * SVG, or XML document that a browser could render in an active document context.
 */
export function isProxiedDocumentContentType(
  contentType: string | null | undefined,
): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  return PROXIED_DOCUMENT_MIME_TYPES.has(mime) || mime.endsWith("+xml");
}

/**
 * Enforces `sandbox allow-scripts allow-forms allow-popups` (explicitly WITHOUT
 * `allow-same-origin`) on proxied document responses so upstream pages cannot access
 * `window.parent`, `localStorage`, Hub cookies, or Hub APIs on the Hub origin.
 * Any upstream `sandbox` directive is stripped and replaced while preserving other
 * upstream CSP directives.
 */
export function enforceProxyDocumentCsp(
  existingCsp: string | null | undefined,
): string {
  if (!existingCsp || !existingCsp.trim()) {
    return NODE_PROXY_DOCUMENT_CSP_SANDBOX;
  }
  const sanitizedPolicies = existingCsp
    .split(",")
    .map((policy) =>
      policy
        .split(";")
        .map((dir) => dir.trim())
        .filter((dir) => dir.length > 0 && !/^sandbox(?:\s|$)/i.test(dir))
        .join("; "),
    )
    .filter((policy) => policy.length > 0);
  if (sanitizedPolicies.length === 0) {
    return NODE_PROXY_DOCUMENT_CSP_SANDBOX;
  }
  if (sanitizedPolicies.length === 1) {
    return `${sanitizedPolicies[0]}; ${NODE_PROXY_DOCUMENT_CSP_SANDBOX}`;
  }
  return `${sanitizedPolicies.join(", ")}, ${NODE_PROXY_DOCUMENT_CSP_SANDBOX}`;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
]);

const STRIPPED_UPSTREAM_REQ_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "authorization",
  "content-length",
  "accept-encoding",
]);

const STRIPPED_UPSTREAM_RES_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "content-length",
  "content-encoding",
]);

const NOUS_AUTH_COOKIES = new Set(["nous_session", NODE_PROXY_COOKIE_NAME]);

export interface NodeHttpProxyRpcResult {
  status: number;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
}

export function validateProxyPort(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= MIN_NODE_PROXY_PORT && raw <= MAX_NODE_PROXY_PORT) {
      return raw;
    }
    return null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d{4,5}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (Number.isInteger(parsed) && parsed >= MIN_NODE_PROXY_PORT && parsed <= MAX_NODE_PROXY_PORT) {
      return parsed;
    }
  }
  return null;
}

export function signNodeProxyTicket(
  secret: string,
  nodeId: string,
  port: number,
  expiresAtMs: number,
): string {
  const payload = `v1.${encodeURIComponent(nodeId)}.${Math.trunc(port)}.${Math.trunc(expiresAtMs)}`;
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function verifyNodeProxyTicket(
  secret: string,
  ticket: string,
  expectedNodeId: string,
  expectedPort: number,
  nowMs = Date.now(),
): { valid: boolean; expiresAtMs?: number } {
  if (!ticket) return { valid: false };
  const parts = ticket.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return { valid: false };
  const encodedNodeId = parts[1] ?? "";
  const port = Number(parts[2]);
  const expiresAtMs = Number(parts[3]);
  const sig = parts[4] ?? "";
  if (encodedNodeId !== encodeURIComponent(expectedNodeId)) return { valid: false };
  if (!Number.isInteger(port) || port !== expectedPort) return { valid: false };
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return { valid: false };
  const payload = `${parts[0]}.${encodedNodeId}.${parts[2]}.${parts[3]}`;
  const expectedSig = createHmac("sha256", secret).update(payload).digest("hex");
  if (!timingSafeTokenEqual(sig, expectedSig)) {
    return { valid: false };
  }
  return { valid: true, expiresAtMs };
}

/**
 * Rewrites upstream `Location` redirect headers targeting `127.0.0.1:<port>` /
 * `localhost:<port>` / `[::1]:<port>` or root-relative `/...` back into the Hub proxy prefix.
 */
export function rewriteProxyLocationHeader(
  rawLocation: string,
  nodeId: string,
  port: number,
): string {
  const trimmed = rawLocation.trim();
  if (!trimmed) return rawLocation;
  const proxyPrefix = `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy/${port}`;

  // Root-relative redirect (`/login`, `/app/dashboard`) -> prefix with proxy base
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (trimmed === proxyPrefix || trimmed.startsWith(`${proxyPrefix}/`) || trimmed.startsWith(`${proxyPrefix}?`)) {
      return trimmed;
    }
    return `${proxyPrefix}${trimmed}`;
  }

  // Absolute loopback URL targeting the exact proxied port
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
      const targetPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      if (isLoopback && targetPort === port) {
        const path = parsed.pathname || "/";
        return `${proxyPrefix}${path}${parsed.search}${parsed.hash}`;
      }
    } catch {
      // Leave unparseable Location unchanged
    }
  }

  return rawLocation;
}

function stripNousAuthCookies(rawCookie: string): string | null {
  const kept: string[] = [];
  for (const part of rawCookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const key = (eqIdx > 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
    if (NOUS_AUTH_COOKIES.has(key)) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

function extractProxySubPathAndQuery(reqUrl: string, nodeId: string, port: number): string {
  const parsed = new URL(reqUrl, "http://127.0.0.1");
  const encodedPrefix = `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy/${port}`;
  const rawPrefix = `/api/v1/nodes/${nodeId}/proxy/${port}`;

  let subPath = "/";
  if (parsed.pathname.startsWith(encodedPrefix)) {
    subPath = parsed.pathname.slice(encodedPrefix.length) || "/";
  } else if (parsed.pathname.startsWith(rawPrefix)) {
    subPath = parsed.pathname.slice(rawPrefix.length) || "/";
  }
  if (!subPath.startsWith("/")) {
    subPath = `/${subPath}`;
  }

  // Strip the Hub proxy ticket query parameter before forwarding upstream
  parsed.searchParams.delete(NODE_PROXY_TICKET_QUERY_PARAM);
  const queryStr = parsed.searchParams.toString();
  return queryStr ? `${subPath}?${queryStr}` : subPath;
}

function mapProxyRpcError(
  err: unknown,
): { status: 400 | 413 | 502 | 503 | 504; body: { error: string; message: string } } | null {
  if (err instanceof NodeNotConnectedError) {
    return { status: 503, body: { error: "NODE_OFFLINE", message: err.message } };
  }
  if (err instanceof Error) {
    const msg = err.message;
    if (/\b(?:INVALID_PORT|INVALID_METHOD|INVALID_PATH|INVALID_HEADER|INVALID_PARAMS|FORBIDDEN_HOST)\b/.test(msg)) {
      return { status: 400, body: { error: "INVALID_PROXY_REQUEST", message: msg } };
    }
    if (/\bREQUEST_TOO_LARGE\b/.test(msg)) {
      return { status: 413, body: { error: "REQUEST_TOO_LARGE", message: msg } };
    }
    if (/\bRESPONSE_TOO_LARGE\b/.test(msg)) {
      return { status: 502, body: { error: "RESPONSE_TOO_LARGE", message: msg } };
    }
    if (/\bPROXY_TIMEOUT\b/.test(msg)) {
      return { status: 504, body: { error: "PROXY_TIMEOUT", message: msg } };
    }
    if (/\bPROXY_UPSTREAM_ERROR\b/.test(msg)) {
      return { status: 502, body: { error: "PROXY_UPSTREAM_ERROR", message: msg } };
    }
  }
  return null;
}

function applyAllowedCorsHeaders(c: Context, ctx: HubContext, resHeaders: Headers): void {
  const origin = c.req.header("origin");
  if (origin && ctx.isOriginAllowed(origin, c.req.header("host"), getRequestScheme(c))) {
    resHeaders.set("Access-Control-Allow-Origin", origin);
    resHeaders.set("Access-Control-Allow-Credentials", "true");
    const existingVary = resHeaders.get("vary");
    if (!existingVary) {
      resHeaders.set("Vary", "Origin");
    } else if (!existingVary.toLowerCase().includes("origin")) {
      resHeaders.set("Vary", `${existingVary}, Origin`);
    }
  }
}

/**
 * Registers the data-plane remote-node localhost reverse proxy endpoints BEFORE the
 * global `/api/v1/*` auth + gzip middleware so requests can authenticate via:
 *   1. Standard Hub Bearer token or `nous_session` cookie
 *   2. Short-lived HMAC-signed scoped ticket (`?__nous_proxy_ticket=...`), which sets a
 *      strictly path-scoped HttpOnly `nous_node_proxy` cookie for seamless relative asset loading
 *   3. Scoped `nous_node_proxy` cookie previously set by a valid ticket
 */
export function registerNodeProxyDataRoutes(app: Hono, ctx: HubContext): void {
  const handleProxyRequest = async (c: Context): Promise<Response> => {
    const origin = c.req.header("origin");
    const allowedOrigin =
      origin && ctx.isOriginAllowed(origin, c.req.header("host"), getRequestScheme(c))
        ? origin
        : null;
    if (c.req.method === "OPTIONS") {
      if (origin && !allowedOrigin) {
        return c.json({ error: "CORS_ORIGIN_DENIED" }, 403);
      }
      const headers = new Headers();
      if (allowedOrigin) {
        headers.set("Access-Control-Allow-Origin", allowedOrigin);
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.set("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
        headers.set("Access-Control-Allow-Headers", "content-type,authorization");
        headers.set("Vary", "Origin");
      }
      return new Response(null, { status: 204, headers });
    }

    const nodeId = c.req.param("nodeId") ?? "";
    const rawPort = c.req.param("port") ?? "";
    const port = validateProxyPort(rawPort);

    // 1. Authenticate via Hub token/session cookie, scoped ticket query param, or scoped proxy cookie
    const controlAuthed = ctx.isControlRequestAuthorized({
      authorization: c.req.header("authorization"),
      cookie: c.req.header("cookie"),
    });

    let ticketGrant: { ticket: string; expiresAtMs: number } | null = null;
    let cookieAuthed = false;

    if (!controlAuthed && port !== null) {
      const queryTicket = c.req.query(NODE_PROXY_TICKET_QUERY_PARAM) ?? "";
      if (queryTicket) {
        const verified = verifyNodeProxyTicket(ctx.cookieSecret, queryTicket, nodeId, port);
        if (verified.valid && verified.expiresAtMs) {
          ticketGrant = { ticket: queryTicket, expiresAtMs: verified.expiresAtMs };
        }
      }
      if (!ticketGrant) {
        const proxyCookie = parseCookieValue(c.req.header("cookie"), NODE_PROXY_COOKIE_NAME) ?? "";
        if (proxyCookie) {
          const verified = verifyNodeProxyTicket(ctx.cookieSecret, proxyCookie, nodeId, port);
          if (verified.valid) {
            cookieAuthed = true;
          }
        }
      }
    }

    if (!controlAuthed && !ticketGrant && !cookieAuthed) {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      applyAllowedCorsHeaders(c, ctx, headers);
      return new Response(
        JSON.stringify({
          error: "UNAUTHORIZED",
          message: "Valid Hub API Bearer token, session cookie, or scoped proxy ticket required",
        }),
        { status: 401, headers },
      );
    }

    // 2. Strictly validate port (1024..65535) and node existence
    if (port === null) {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      applyAllowedCorsHeaders(c, ctx, headers);
      return new Response(
        JSON.stringify({
          error: "INVALID_PROXY_PORT",
          message: `Proxy port must be an integer between ${MIN_NODE_PROXY_PORT} and ${MAX_NODE_PROXY_PORT}`,
        }),
        { status: 400, headers },
      );
    }

    const node = ctx.orchestrator.getNode(nodeId);
    if (!node) {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      applyAllowedCorsHeaders(c, ctx, headers);
      return new Response(
        JSON.stringify({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }),
        { status: 404, headers },
      );
    }

    // 3. Build sanitized upstream request parameters
    const pathAndQuery = extractProxySubPathAndQuery(c.req.url, nodeId, port);
    const reqHeaders: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_UPSTREAM_REQ_HEADERS.has(lower)) return;
      if (lower === "cookie") {
        const cleaned = stripNousAuthCookies(value);
        if (cleaned) reqHeaders[lower] = cleaned;
        return;
      }
      reqHeaders[lower] = value;
    });
    reqHeaders["accept-encoding"] = "identity";

    let bodyBase64: string | undefined;
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      const rawBuf = Buffer.from(await c.req.arrayBuffer());
      if (rawBuf.byteLength > MAX_HUB_PROXY_REQUEST_BYTES) {
        const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
        applyAllowedCorsHeaders(c, ctx, headers);
        return new Response(
          JSON.stringify({
            error: "REQUEST_TOO_LARGE",
            message: `Proxy request body exceeds ${MAX_HUB_PROXY_REQUEST_BYTES} bytes limit`,
          }),
          { status: 413, headers },
        );
      }
      if (rawBuf.byteLength > 0) {
        bodyBase64 = rawBuf.toString("base64");
      }
    }

    try {
      const upstream = await ctx.nodeBridge.callNodeRpc<NodeHttpProxyRpcResult>(
        nodeId,
        "node.http_proxy",
        {
          port,
          method,
          pathAndQuery,
          headers: reqHeaders,
          ...(bodyBase64 ? { bodyBase64 } : {}),
        },
        { priority: "normal", timeoutMs: 20_000 },
      );

      const outHeaders = new Headers();
      for (const [key, val] of Object.entries(upstream.headers ?? {})) {
        const lower = key.toLowerCase();
        if (STRIPPED_UPSTREAM_RES_HEADERS.has(lower)) continue;
        if (lower === "location") {
          const locVal = Array.isArray(val) ? val[0] : val;
          if (typeof locVal === "string") {
            outHeaders.set("location", rewriteProxyLocationHeader(locVal, nodeId, port));
          }
          continue;
        }
        if (Array.isArray(val)) {
          for (const item of val) {
            outHeaders.append(key, item);
          }
        } else if (typeof val === "string") {
          outHeaders.set(key, val);
        }
      }

      const bodyBytes = Buffer.from(upstream.bodyBase64 ?? "", "base64");
      outHeaders.set("Content-Length", String(bodyBytes.byteLength));
      outHeaders.set("Referrer-Policy", "no-referrer");
      outHeaders.set("X-Nous-Proxied-Node", nodeId);
      if (isProxiedDocumentContentType(outHeaders.get("content-type"))) {
        outHeaders.set(
          "Content-Security-Policy",
          enforceProxyDocumentCsp(outHeaders.get("content-security-policy")),
        );
      }
      applyAllowedCorsHeaders(c, ctx, outHeaders);

      if (ticketGrant) {
        const proxyPath = `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy/${port}`;
        const remainingSec = Math.max(1, Math.floor((ticketGrant.expiresAtMs - Date.now()) / 1000));
        const isHttps =
          c.req.header("x-forwarded-proto") === "https" || c.req.url.startsWith("https://");
        const securePart = isHttps ? "; Secure" : "";
        outHeaders.append(
          "Set-Cookie",
          `${NODE_PROXY_COOKIE_NAME}=${encodeURIComponent(ticketGrant.ticket)}; HttpOnly; SameSite=Lax; Path=${proxyPath}; Max-Age=${remainingSec}${securePart}`,
        );
      }

      const status =
        typeof upstream.status === "number" && upstream.status >= 100 && upstream.status <= 599
          ? upstream.status
          : 502;
      const bodyPayload =
        method === "HEAD" || status === 204 || status === 304 ? null : new Uint8Array(bodyBytes);
      return new Response(bodyPayload, { status, headers: outHeaders });
    } catch (err) {
      const mapped = mapProxyRpcError(err);
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      applyAllowedCorsHeaders(c, ctx, headers);
      if (mapped) {
        return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers });
      }
      return new Response(
        JSON.stringify({
          error: "PROXY_UPSTREAM_ERROR",
          message: err instanceof Error ? err.message : "Failed to proxy request to node",
        }),
        { status: 502, headers },
      );
    }
  };

  app.all("/api/v1/nodes/:nodeId/proxy/:port", handleProxyRequest);
  app.all("/api/v1/nodes/:nodeId/proxy/:port/*", handleProxyRequest);
}

/**
 * Registers control-plane proxy ticket issuance AFTER global `/api/v1/*` auth middleware
 * so only fully authenticated Hub callers can mint short-lived scoped proxy tickets.
 */
export function registerNodeProxyControlRoutes(app: Hono, ctx: HubContext): void {
  app.post("/api/v1/nodes/:nodeId/proxy-ticket", async (c) => {
    const nodeId = c.req.param("nodeId");
    const node = ctx.orchestrator.getNode(nodeId);
    if (!node) {
      return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      port?: unknown;
      ttlSeconds?: unknown;
    };
    const port = validateProxyPort(body.port);
    if (port === null) {
      return c.json(
        {
          error: "INVALID_PROXY_PORT",
          message: `port must be an integer between ${MIN_NODE_PROXY_PORT} and ${MAX_NODE_PROXY_PORT}`,
        },
        400,
      );
    }

    const rawTtl =
      typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
        ? Math.trunc(body.ttlSeconds)
        : DEFAULT_PROXY_TICKET_TTL_SECONDS;
    const ttlSeconds = Math.max(
      MIN_PROXY_TICKET_TTL_SECONDS,
      Math.min(MAX_PROXY_TICKET_TTL_SECONDS, rawTtl),
    );
    const expiresAt = Date.now() + ttlSeconds * 1000;
    const ticket = signNodeProxyTicket(ctx.cookieSecret, nodeId, port, expiresAt);

    const baseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const proxyBasePath = `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy/${port}`;
    const proxyBaseUrl = `${baseUrl}${proxyBasePath}`;
    const proxyEntryUrl = `${proxyBaseUrl}/?${NODE_PROXY_TICKET_QUERY_PARAM}=${encodeURIComponent(ticket)}`;

    return c.json(
      {
        ok: true,
        nodeId,
        port,
        ticket,
        expiresAt,
        proxyBasePath,
        proxyBaseUrl,
        proxyEntryUrl,
      },
      200,
    );
  });
}
