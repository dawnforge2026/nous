import type { Hono } from "hono";
import { z } from "zod";
import { WebhookChannelAdapter } from "@nous/channel-webhook";
import { GuardrailError, IdempotencyConflictError } from "@nous/core-engine";
import { KnowledgeGuardError } from "@nous/knowledge";
import {
  SESSION_COOKIE_NAME,
  signSessionCookie,
  timingSafeTokenEqual,
} from "../auth.js";
import type { HubContext } from "../context.js";
import {
  INTERNAL_RELAY_DEVICE_HEADER,
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "../services/relay-tunnel.js";
import {
  acceptsGzipEncoding,
  getRequestClientIp,
  getRequestScheme,
  gzipAsync,
  HUB_JSON_GZIP_MIN_BYTES,
  isRequestHttps,
  parseJsonObjectBody,
  SlidingWindowRateLimiter,
} from "../utils/http-helpers.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

const AuthSessionBodySchema = z.object({
  token: z.string().optional(),
});

const McpJsonRpcItemSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const McpJsonRpcBodySchema = z.union([
  McpJsonRpcItemSchema,
  z.array(McpJsonRpcItemSchema).min(1),
]);

export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB

async function readBodyWithByteLimit(req: Request, maxBytes: number): Promise<Buffer | null> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await req.body?.cancel().catch(() => undefined);
      return null;
    }
  }

  if (!req.body) {
    return Buffer.alloc(0);
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

function mergeVaryOrigin(existing: string | null): string {
  if (!existing || !existing.trim()) return "Origin";
  const parts = existing
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => part.toLowerCase() === "origin")) {
    return parts.join(", ");
  }
  return [...parts, "Origin"].join(", ");
}

/**
 * Registers global error handling, strict Origin CORS, pre-auth routes
 * (`/health`, `/mcp/v1/sessions/:sessionId`, `POST/DELETE /api/v1/auth/session`,
 * `POST /api/v1/webhooks/:channelId`), `/api/v1/*` JSON gzip compression
 * (exempting `/api/v1/web-bundle/file`), and mandatory `/api/v1/*` control-plane auth
 * (exempting signed `GET`/`HEAD /api/v1/artifacts/:id?token=...`).
 */
export function registerMiddlewareAndPreAuthRoutes(app: Hono, ctx: HubContext): void {
  const authSessionFailureLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 15,
  });
  const authSessionTotalLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 60,
  });

  app.onError((err, c) => {
    if (err instanceof IdempotencyConflictError) {
      return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
    }
    if (err instanceof NodeNotConnectedError) {
      return c.json({ error: "NODE_OFFLINE", message: err.message }, 503);
    }
    if (err instanceof KnowledgeGuardError) {
      const status = err.code === "KNOWLEDGE_FILE_NOT_FOUND" ? 404 : 400;
      return c.json({ error: err.code, message: err.message }, status);
    }
    if (err instanceof GuardrailError) {
      const status =
        err.code === "NODE_OFFLINE" || err.code === "LIFECYCLE_LAUNCHER_UNAVAILABLE"
          ? 503
          : err.code.endsWith("_NOT_FOUND")
            ? 404
            : err.code.startsWith("FORBIDDEN_") ||
                err.code.endsWith("_FORBIDDEN") ||
                err.code === "PERMISSION_DENIED"
              ? 403
              : 400;
      return c.json({ error: err.code, message: err.message }, status);
    }
    if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
      return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
    }
    console.error("[nous hub] Unhandled HTTP error:", err);
    return c.json({ error: "INTERNAL_ERROR", message: "Internal server error" }, 500);
  });

  // Strict Origin allowlist CORS (never reflect arbitrary untrusted Origins)
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const reqScheme = getRequestScheme(c);
    const allowedOrigin =
      origin && ctx.isOriginAllowed(origin, c.req.header("host"), reqScheme) ? origin : null;
    if (origin) {
      if (allowedOrigin) {
        c.header("Access-Control-Allow-Origin", allowedOrigin);
        c.header("Access-Control-Allow-Credentials", "true");
        c.header("Vary", "Origin");
        c.header("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
        c.header(
          "Access-Control-Allow-Headers",
          "content-type,authorization,idempotency-key,x-caller-id,x-session-id,x-filename,range",
        );
        if (c.req.method === "OPTIONS") {
          return c.body(null, 204);
        }
      } else if (c.req.method === "OPTIONS") {
        return c.json({ error: "CORS_ORIGIN_DENIED" }, 403);
      }
    } else if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }
    await next();
    // Enforce CORS headers on c.res after downstream handlers run so raw `new Response(...)` /
    // `Response.json(...)` and error responses never drop `Access-Control-Allow-Origin`.
    if (allowedOrigin && c.res) {
      const mergedVary = mergeVaryOrigin(c.res.headers.get("vary"));
      try {
        c.res.headers.set("Access-Control-Allow-Origin", allowedOrigin);
        c.res.headers.set("Access-Control-Allow-Credentials", "true");
        c.res.headers.set("Vary", mergedVary);
      } catch {
        const headers = new Headers(c.res.headers);
        headers.set("Access-Control-Allow-Origin", allowedOrigin);
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.set("Vary", mergedVary);
        c.res = new Response(c.res.body, {
          status: c.res.status,
          statusText: c.res.statusText,
          headers,
        });
      }
    }
  });

  // Minimal liveness probe (zero topology/channel leakage)
  app.get("/health", (c) =>
    c.json({
      ok: true,
      timestamp: Date.now(),
    }),
  );

  // Session-scoped MCP-over-ACP HTTP JSON-RPC 2.0 endpoint (credential-isolated Hub tools!)
  app.post("/mcp/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!ctx.tools.verifySessionToken(sessionId, token)) {
      return c.json({ error: "UNAUTHORIZED_MCP_SESSION" }, 401);
    }
    let parsedJson: unknown;
    try {
      parsedJson = await c.req.json();
    } catch (err) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: err instanceof Error ? err.message : "Invalid JSON body",
        },
        400,
      );
    }
    const validated = McpJsonRpcBodySchema.safeParse(parsedJson);
    if (!validated.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    const rawBody = validated.data;
    if (Array.isArray(rawBody)) {
      const responses: Array<Record<string, unknown>> = [];
      for (const item of rawBody) {
        const res = await ctx.tools.handleMcpJsonRpc(sessionId, item);
        if (
          !(
            item.id === undefined &&
            typeof item.method === "string" &&
            item.method.startsWith("notifications/")
          )
        ) {
          responses.push(res);
        }
      }
      if (responses.length === 0) return c.body(null, 202);
      return c.json(responses);
    }
    const response = await ctx.tools.handleMcpJsonRpc(sessionId, rawBody);
    if (
      rawBody.id === undefined &&
      typeof rawBody.method === "string" &&
      rawBody.method.startsWith("notifications/")
    ) {
      return c.body(null, 202);
    }
    return c.json(response);
  });

  // MCP Streamable HTTP compliance: return 405 on GET (no SSE stream) and 204 on DELETE
  // instead of falling through to the SPA catch-all HTML response.
  app.get("/mcp/v1/sessions/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId");
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!ctx.tools.verifySessionToken(sessionId, token)) {
      return c.json({ error: "UNAUTHORIZED_MCP_SESSION" }, 401);
    }
    c.header("Allow", "POST, DELETE");
    return c.json({ error: "METHOD_NOT_ALLOWED" }, 405);
  });

  app.delete("/mcp/v1/sessions/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId");
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!ctx.tools.verifySessionToken(sessionId, token)) {
      return c.json({ error: "UNAUTHORIZED_MCP_SESSION" }, 401);
    }
    return c.body(null, 204);
  });

  // Lightweight session-scoped MCP readiness probe used by ACP adapter after session/new, session/resume, or session/load
  app.get("/mcp/v1/sessions/:sessionId/ready", (c) => {
    const sessionId = c.req.param("sessionId");
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!ctx.tools.verifySessionToken(sessionId, token)) {
      return c.json({ error: "UNAUTHORIZED_MCP_SESSION" }, 401);
    }
    const rawSince = c.req.query("since");
    let sinceMs: number | undefined;
    if (rawSince !== undefined && rawSince.trim() !== "") {
      const parsedSince = Number(rawSince.trim());
      if (Number.isFinite(parsedSince) && parsedSince > 0) {
        sinceMs = Math.trunc(parsedSince);
      }
    }
    const readiness = ctx.tools.getMcpSessionReadiness(
      sessionId,
      sinceMs !== undefined ? { sinceMs } : undefined,
    );
    if (!readiness.sessionExists) {
      return c.json({ ok: false, error: "SESSION_NOT_FOUND", ...readiness }, 404);
    }
    return c.json({ ok: true, sessionId, ...readiness });
  });

  // One-time Token -> HttpOnly Session Cookie login endpoint for Web PWA / Tauri
  app.post("/api/v1/auth/session", async (c) => {
    const clientIp = getRequestClientIp(c);
    const failCheck = authSessionFailureLimiter.check(clientIp);
    const totalCheck = authSessionTotalLimiter.check(clientIp);
    if (!failCheck.allowed || !totalCheck.allowed) {
      const retryAfter = Math.max(failCheck.retryAfterSec, totalCheck.retryAfterSec, 1);
      c.header("Retry-After", String(retryAfter));
      return c.json(
        {
          error: "RATE_LIMITED",
          message: "Too many authentication attempts; please retry later",
        },
        429,
      );
    }
    authSessionTotalLimiter.record(clientIp);

    const parsedObj = await parseJsonObjectBody(c);
    if (!parsedObj.ok) {
      authSessionFailureLimiter.record(clientIp);
      return parsedObj.response;
    }
    const validated = AuthSessionBodySchema.safeParse(parsedObj.value);
    if (!validated.success) {
      authSessionFailureLimiter.record(clientIp);
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }

    const provided = typeof validated.data.token === "string" ? validated.data.token.trim() : "";
    if (!provided || !timingSafeTokenEqual(provided, ctx.apiToken)) {
      authSessionFailureLimiter.record(clientIp);
      return c.json({ error: "UNAUTHORIZED" }, 401);
    }
    const maxAgeSec = 7 * 24 * 60 * 60;
    const expiresAt = Date.now() + maxAgeSec * 1000;
    const signed = signSessionCookie(ctx.cookieSecret, expiresAt);
    const securePart = isRequestHttps(c) ? "; Secure" : "";
    c.header(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${securePart}`,
    );
    return c.json({ ok: true, expiresAt });
  });

  app.delete("/api/v1/auth/session", (c) => {
    const securePart = isRequestHttps(c) ? "; Secure" : "";
    c.header(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${securePart}`,
    );
    return c.json({ ok: true });
  });

  // Webhook channel ingress (authenticates via per-webhook HMAC signature; strict 1 MiB streaming cap)
  app.post("/api/v1/webhooks/:channelId", async (c) => {
    const channelId = c.req.param("channelId");
    const adapter = ctx.channels.getAdapter(channelId);
    if (!adapter || !(adapter instanceof WebhookChannelAdapter)) {
      return c.json({ error: "WEBHOOK_CHANNEL_NOT_FOUND" }, 404);
    }
    const rawBody = await readBodyWithByteLimit(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (rawBody === null) {
      return c.json(
        { error: "PAYLOAD_TOO_LARGE", message: "Webhook payload exceeds 1 MiB limit" },
        413,
      );
    }
    const headers: Record<string, string | undefined> = {};
    c.req.raw.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const res = await adapter.handleHttpRequest({ rawBody, headers });
    if (!res.accepted) {
      const status =
        res.reason === "INVALID_JSON" ? 400 : res.reason === "ADAPTER_NOT_STARTED" ? 503 : 401;
      return c.json({ error: res.reason ?? "REJECTED" }, status);
    }
    return c.json({ ok: true }, 202);
  });

  // Lightweight gzip response compression for JSON responses >= 2 KB on /api/v1/*
  app.use("/api/v1/*", async (c, next) => {
    await next();
    if (c.req.path === "/api/v1/web-bundle/file") return;
    if (!acceptsGzipEncoding(c.req.header("accept-encoding"))) return;
    const res = c.res;
    if (!res || res.status !== 200 || !res.body) return;
    if (res.headers.has("content-encoding")) return;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) return;
    const declaredLength = Number(res.headers.get("content-length"));
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > 0 &&
      declaredLength < HUB_JSON_GZIP_MIN_BYTES
    ) {
      return;
    }
    const rawBuf = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (rawBuf.byteLength < HUB_JSON_GZIP_MIN_BYTES) {
      c.res = new Response(rawBuf, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      return;
    }
    const compressed = await gzipAsync(rawBuf);
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(compressed.byteLength));
    const existingVary = headers.get("vary");
    if (!existingVary) {
      headers.set("vary", "Accept-Encoding");
    } else if (!existingVary.toLowerCase().includes("accept-encoding")) {
      headers.set("vary", `${existingVary}, Accept-Encoding`);
    }
    c.res = new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });

  // Mandatory control-plane authentication for all remaining /api/v1/* endpoints
  app.use("/api/v1/*", async (c, next) => {
    const reqPath = c.req.path;
    // Signed artifact download/media URLs carry their own short-lived HMAC query token
    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      /^\/api\/v1\/artifacts\/[^/]+$/.test(reqPath) &&
      Boolean(c.req.query("token"))
    ) {
      await next();
      return;
    }
    // Signed file preview raw media URLs carry their own short-lived HMAC query token
    // (validated against target nodeId + canonicalPath + exp + allowedRoots inside files-preview route)
    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      /^\/api\/v1\/(?:nodes|sessions)\/[^/]+\/files\/raw$/.test(reqPath) &&
      Boolean(c.req.query("mediaToken"))
    ) {
      await next();
      return;
    }
    // Pre-auth device pairing endpoint is strictly authenticated by one-time ticket + Ed25519 signature
    if (c.req.method === "POST" && reqPath === "/api/v1/devices/pair") {
      await next();
      return;
    }
    const authRes = ctx.resolveControlAuth({
      authorization: c.req.header("authorization"),
      cookie: c.req.header("cookie"),
      internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
      internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
      internalRelayDeviceId: c.req.header(INTERNAL_RELAY_DEVICE_HEADER),
    });
    if (!authRes.authorized) {
      return c.json(
        { error: "UNAUTHORIZED", message: "Valid Hub API Bearer token, device token, or session cookie required" },
        401,
      );
    }

    // Store resolved control auth on Hono context for downstream handlers (artifacts, devices/me, etc.)
    c.set("controlAuth" as never, authRes as never);

    const method = c.req.method.toUpperCase();
    const isReadMethod = method === "GET" || method === "HEAD";
    const isAdmin = authRes.kind === "admin" || authRes.scopes.includes("admin");
    const isReadOnlyDevice =
      authRes.kind === "device" &&
      !authRes.scopes.includes("full") &&
      !authRes.scopes.includes("admin");

    const isSelfTokenRotation =
      method === "POST" &&
      authRes.kind === "device" &&
      Boolean(authRes.deviceId) &&
      reqPath === `/api/v1/devices/${encodeURIComponent(authRes.deviceId!)}/rotate-token`;

    if (isReadOnlyDevice && !isReadMethod && !isSelfTokenRotation) {
      return c.json(
        {
          error: "FORBIDDEN_SCOPE",
          message: `Device scope "read_only" does not permit ${method} requests`,
        },
        403,
      );
    }

    const isReadOnlyHooksDryRun = method === "POST" && reqPath === "/api/v1/hooks/dry-run";
    const requiresAdminScope =
      (!isReadMethod &&
        !isReadOnlyHooksDryRun &&
        (reqPath === "/api/v1/hooks" ||
          reqPath.startsWith("/api/v1/hooks/") ||
          reqPath === "/api/v1/relay" ||
          reqPath.startsWith("/api/v1/relay/") ||
          reqPath === "/api/v1/lifecycle" ||
          reqPath.startsWith("/api/v1/lifecycle/") ||
          reqPath === "/api/v1/nodes/enroll-token" ||
          /^\/api\/v1\/nodes\/[^/]+\/cli-versions\/update$/.test(reqPath) ||
          /^\/api\/v1\/nodes\/[^/]+\/handover-drain$/.test(reqPath) ||
          /^\/api\/v1\/nodes\/[^/]+\/exec$/.test(reqPath) ||
          /^\/api\/v1\/nodes\/[^/]+\/doctor(?:\/sync)?$/.test(reqPath) ||
          reqPath === "/api/v1/channels/config" ||
          reqPath === "/api/v1/settings/provider-quota" ||
          reqPath === "/api/v1/cli-quota/custom-providers" ||
          reqPath.startsWith("/api/v1/cli-quota/custom-providers/") ||
          reqPath === "/api/v1/observatory/compact" ||
          reqPath === "/api/v1/plugins/reload" ||
          /^\/api\/v1\/plugins\/[^/]+\/approve$/.test(reqPath) ||
          reqPath === "/api/v1/devices/pairing-tickets" ||
          /^\/api\/v1\/devices\/[^/]+\/revoke$/.test(reqPath))) ||
      (method === "DELETE" && /^\/api\/v1\/nodes\/[^/]+$/.test(reqPath)) ||
      (method === "POST" && reqPath === "/api/v1/bots") ||
      ((method === "PATCH" || method === "DELETE") && /^\/api\/v1\/bots\/[^/]+$/.test(reqPath));

    if (requiresAdminScope && !isAdmin) {
      return c.json(
        {
          error: "FORBIDDEN_SCOPE",
          message: `Admin scope is required for ${method} ${reqPath}`,
        },
        403,
      );
    }

    await next();
  });
}
