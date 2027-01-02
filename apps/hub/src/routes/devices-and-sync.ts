import { randomBytes } from "node:crypto";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { Context, Hono } from "hono";
import { verifyDevicePairing } from "@nous/cloud-relay";
import { GuardrailError, hashClientDeviceToken, type SessionRecord } from "@nous/core-engine";
import {
  CreatePairingTicketInputSchema,
  isLoopbackHostname,
  MuteDevicePushSessionInputSchema,
  PairDeviceInputSchema,
  UpdateClientDeviceInputSchema,
  UpsertDevicePushChannelInputSchema,
  type ClientDeviceScope,
  type PairingQrPayload,
  type PairingQrRelayInfo,
  type SyncEntityType,
} from "@nous/protocol";
import { timingSafeTokenEqual } from "../auth.js";
import type { ControlAuthResult, HubContext } from "../context.js";
import {
  INTERNAL_RELAY_DEVICE_HEADER,
  INTERNAL_RELAY_PAIRING_FINGERPRINT_HEADER,
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "../services/relay-tunnel.js";
import {
  getRequestClientIp,
  parseJsonObjectBody,
  sha256Utf8,
  SlidingWindowRateLimiter,
} from "../utils/http-helpers.js";
import { assertSafeOutboundUrl } from "../utils/outbound-url.js";
import { buildInboxPayload, trimSessionForMobile, trimWorkstreamForMobile } from "./health-bootstrap.js";

const MAX_ACTIVE_PAIRING_TICKETS = 32;
const MAX_PAIRING_TICKET_FAILED_ATTEMPTS = 3;

interface ActivePairingTicket {
  ticket: string;
  expiresAt: number;
  scopes: ClientDeviceScope[];
  hubName: string;
  createdAt: number;
  failedAttempts: number;
}

const INBOX_TRIGGER_ENTITY_TYPES = new Set<SyncEntityType>([
  "approval",
  "decision",
  "draft",
  "takeover",
  "terminal_attention",
  "job",
  "node",
]);

function readAuthFromContext(
  ctx: HubContext,
  req: { header: (name: string) => string | undefined },
): ControlAuthResult {
  return ctx.resolveControlAuth({
    authorization: req.header("authorization"),
    cookie: req.header("cookie"),
    internalRelaySecret: req.header(INTERNAL_RELAY_SECRET_HEADER),
    internalRelayPeerId: req.header(INTERNAL_RELAY_PEER_HEADER),
    internalRelayDeviceId: req.header(INTERNAL_RELAY_DEVICE_HEADER),
  });
}

function isNonLoopbackUrl(rawUrl: string): boolean {
  try {
    return !isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Builds an ordered list of direct Hub URLs for mobile pairing:
 * - Includes request/configured base URLs plus non-internal IPv4 LAN interfaces on the Hub's port
 * - Strictly orders non-loopback LAN/VPN URLs BEFORE loopback URLs so physical phones succeed on first dial
 *   while keeping loopback fallback for iOS Simulator.
 */
export function buildPairingDirectUrls(
  candidates: Array<string | null | undefined>,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const uniqueUrls = new Set<string>();
  let referenceProto = "http:";
  let referencePort = "";

  for (const raw of candidates) {
    const trimmed = raw?.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      uniqueUrls.add(parsed.origin);
      if (!referencePort && parsed.port) {
        referenceProto = parsed.protocol;
        referencePort = parsed.port;
      } else if (!referencePort) {
        referenceProto = parsed.protocol;
      }
    } catch {
      // Ignore malformed candidate URLs
    }
  }

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const isV4 = entry.family === "IPv4" || (entry.family as unknown) === 4;
      if (!isV4 || entry.internal) continue;
      const addr = entry.address.trim();
      if (!addr || addr.startsWith("169.254.") || isLoopbackHostname(addr)) continue;
      const lanOrigin = `${referenceProto}//${addr}${referencePort ? `:${referencePort}` : ""}`;
      uniqueUrls.add(lanOrigin);
    }
  }

  const nonLoopback: string[] = [];
  const loopback: string[] = [];
  for (const u of uniqueUrls) {
    if (isNonLoopbackUrl(u)) {
      nonLoopback.push(u);
    } else {
      loopback.push(u);
    }
  }
  return [...nonLoopback, ...loopback];
}

function isRawHostPortLabel(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(trimmed)) return true;
  if (/^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(trimmed)) return true;
  if (/^[a-zA-Z0-9.-]+:\d{1,5}$/.test(trimmed)) return true;
  return false;
}

export function resolveFriendlyHubName(ctx: Pick<HubContext, "hubDisplayName" | "profileName">, requestedHubName?: string | null): string {
  const cleanedRequested = requestedHubName?.trim();
  if (cleanedRequested && !isRawHostPortLabel(cleanedRequested)) {
    return cleanedRequested;
  }
  const configured = ctx.hubDisplayName?.trim();
  if (configured && !isRawHostPortLabel(configured)) {
    return configured;
  }
  return `Nous (${ctx.profileName})`;
}

function isAdminAuth(auth: ControlAuthResult): boolean {
  return auth.authorized && (auth.kind === "admin" || auth.scopes.includes("admin"));
}

/**
 * Registers Mobile Client Foundation REST routes:
 * - `POST /api/v1/devices/pairing-tickets` (admin-only, 60s single-use QR ticket)
 * - `POST /api/v1/devices/pair` (pre-auth, ticket + Ed25519 signature -> scoped deviceToken + optional 1-step relay peer activation)
 * - `GET /api/v1/devices` (sanitized list, never exposes `token_hash` or push secrets)
 * - `GET /api/v1/devices/me` (calling paired device metadata & push summary)
 * - `PATCH /api/v1/devices/:deviceId` (rename `label`, or admin-only `scopes` update)
 * - `POST /api/v1/devices/:deviceId/rotate-token` (atomic zero-downtime token rotation)
 * - `POST /api/v1/devices/:deviceId/revoke` (admin-only, instant WS + E2EE relay + push teardown)
 * - `GET / PUT / POST /test / POST /mute-session` for `/api/v1/devices/:deviceId/push`
 * - `GET /api/v1/sync/delta` (monotonic delta sync with pruning reset detection)
 */
export function registerDevicesAndSyncRoutes(app: Hono, ctx: HubContext): void {
  // Keyed by SHA-256 digest of the ticket to avoid timing leaks on raw-secret map lookups.
  const pairingTickets = new Map<string, ActivePairingTicket>();
  const pairFailureLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 15,
  });
  const pairTotalLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxAttempts: 60,
  });

  function pruneExpiredTickets(now = Date.now()): void {
    for (const [k, v] of pairingTickets.entries()) {
      if (v.expiresAt <= now) {
        pairingTickets.delete(k);
      }
    }
  }

  ctx.setActivePairingTicketsChecker(() => {
    pruneExpiredTickets();
    return pairingTickets.size > 0;
  });

  // 1. Issue 60s single-use pairing ticket + QR payload (admin-only)
  app.post("/api/v1/devices/pairing-tickets", async (c) => {
    const auth = readAuthFromContext(ctx, c.req);
    if (!isAdminAuth(auth)) {
      return c.json(
        {
          error: "ADMIN_SCOPE_REQUIRED",
          message: "Primary Hub admin auth or admin device scope is required to mint pairing tickets",
        },
        403,
      );
    }

    const parsedBody = await parseJsonObjectBody(c, { allowEmpty: true });
    if (!parsedBody.ok) return parsedBody.response;
    const parsed = CreatePairingTicketInputSchema.parse(parsedBody.value);
    const now = Date.now();
    pruneExpiredTickets(now);
    while (pairingTickets.size >= MAX_ACTIVE_PAIRING_TICKETS) {
      const oldestKey = pairingTickets.keys().next().value;
      if (oldestKey === undefined) break;
      pairingTickets.delete(oldestKey);
    }

    const ticket = randomBytes(32).toString("hex");
    const ticketKey = sha256Utf8(ticket);
    const expiresAt = now + parsed.ttlSec * 1000;
    const hubName = resolveFriendlyHubName(ctx, parsed.hubName);

    const reqBase = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const configuredBase = ctx.getBaseUrl();
    const directUrls = buildPairingDirectUrls([reqBase, configuredBase]);

    let relayInfo: PairingQrRelayInfo | null = null;
    if (ctx.cloudPortAllowed && ctx.cloudPort.isEnabled()) {
      const status = ctx.cloudPort.getStatus();
      if (status.relayUrl && status.hubFingerprint && status.hubPublicKeyPem) {
        relayInfo = {
          url: status.relayUrl,
          roomId: status.roomId || status.hubFingerprint,
          hubFingerprint: status.hubFingerprint,
          hubPublicKeyPem: status.hubPublicKeyPem,
        };
      }
    }

    const qrPayload: PairingQrPayload = {
      v: 1,
      hubName,
      profile: ctx.profileName,
      networkBoundary: ctx.networkBoundary,
      directUrls,
      relay: relayInfo,
      ticket,
      exp: expiresAt,
    };

    pairingTickets.set(ticketKey, {
      ticket,
      expiresAt,
      scopes: parsed.scopes,
      hubName,
      createdAt: now,
      failedAttempts: 0,
    });

    return c.json(
      {
        ticket,
        expiresAt,
        qrPayload,
      },
      201,
    );
  });

  // 2. Pre-auth device pairing (strictly authenticated by single-use ticket + Ed25519 signature)
  app.post("/api/v1/devices/pair", async (c) => {
    const relayPairingFp = ctx.resolveTrustedRelayPairingFingerprint({
      internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
      internalRelayPairingFingerprint: c.req.header(INTERNAL_RELAY_PAIRING_FINGERPRINT_HEADER),
    });
    const rateLimitKey = relayPairingFp ? `relay:${relayPairingFp}` : getRequestClientIp(c);
    const failCheck = pairFailureLimiter.check(rateLimitKey);
    const totalCheck = pairTotalLimiter.check(rateLimitKey);
    if (!failCheck.allowed || !totalCheck.allowed) {
      const retryAfter = Math.max(failCheck.retryAfterSec, totalCheck.retryAfterSec, 1);
      c.header("Retry-After", String(retryAfter));
      return c.json(
        {
          error: "RATE_LIMITED",
          message: "Too many device pairing attempts; please retry later",
        },
        429,
      );
    }
    pairTotalLimiter.record(rateLimitKey);

    const parsedBody = await parseJsonObjectBody(c);
    if (!parsedBody.ok) {
      pairFailureLimiter.record(rateLimitKey);
      return parsedBody.response;
    }
    const parsedInput = PairDeviceInputSchema.safeParse(parsedBody.value);
    if (!parsedInput.success) {
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parsedInput.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    const input = parsedInput.data;
    const now = Date.now();
    pruneExpiredTickets(now);

    const ticketKey = sha256Utf8(input.ticket);
    const entry = pairingTickets.get(ticketKey);
    if (!entry || !timingSafeTokenEqual(input.ticket, entry.ticket)) {
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        { error: "INVALID_OR_EXPIRED_TICKET", message: "Pairing ticket is unknown or already used" },
        401,
      );
    }
    if (entry.expiresAt <= now) {
      pairingTickets.delete(ticketKey);
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        { error: "PAIRING_TICKET_EXPIRED", message: "Pairing ticket has expired" },
        401,
      );
    }

    const verified = verifyDevicePairing({
      ticket: input.ticket,
      label: input.label,
      platform: input.platform,
      publicKeyPem: input.publicKeyPem,
      signatureB64: input.signatureB64,
    });
    if (!verified.ok) {
      entry.failedAttempts += 1;
      if (entry.failedAttempts >= MAX_PAIRING_TICKET_FAILED_ATTEMPTS) {
        pairingTickets.delete(ticketKey);
      }
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        {
          error: verified.reason,
          message: `Device pairing signature verification failed (${verified.reason})`,
        },
        401,
      );
    }

    // Cryptographically bind the relay pairing tunnel peer identity to the device public key being paired
    if (relayPairingFp && verified.fingerprint !== relayPairingFp) {
      entry.failedAttempts += 1;
      if (entry.failedAttempts >= MAX_PAIRING_TICKET_FAILED_ATTEMPTS) {
        pairingTickets.delete(ticketKey);
      }
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        {
          error: "PAIRING_FINGERPRINT_MISMATCH",
          message: "Device public key fingerprint does not match the E2EE relay pairing peer",
        },
        401,
      );
    }

    // Atomically consume & invalidate single-use ticket synchronously before persistence
    if (!pairingTickets.delete(ticketKey)) {
      pairFailureLimiter.record(rateLimitKey);
      return c.json(
        { error: "INVALID_OR_EXPIRED_TICKET", message: "Pairing ticket was already consumed" },
        401,
      );
    }

    const deviceToken = `nous_dev_${randomBytes(32).toString("hex")}`;
    const tokenHash = hashClientDeviceToken(deviceToken);

    const device = ctx.orchestrator.registerClientDevice({
      label: input.label,
      platform: input.platform,
      publicKeyPem: input.publicKeyPem,
      fingerprint: verified.fingerprint,
      tokenHash,
      scopes: entry.scopes,
      pairedAt: now,
    });

    // When CloudPort is allowed, activate matching relay_peers entry in 1 step
    if (ctx.cloudPortAllowed) {
      ctx.orchestrator.upsertActiveRelayPeer({
        label: input.label,
        publicKeyPem: input.publicKeyPem,
        fingerprint: verified.fingerprint,
        scopes: entry.scopes,
        pairedAt: now,
      });
    }

    const hubFingerprint =
      ctx.cloudPortAllowed ? (ctx.cloudPort.getStatus().hubFingerprint ?? null) : null;
    const hubName = resolveFriendlyHubName(ctx, entry.hubName);
    const { latestSyncSeq } = ctx.orchestrator.getSyncWatermarks();

    return c.json(
      {
        device,
        deviceToken,
        hubFingerprint,
        hubName,
        profileName: ctx.profileName,
        hubInstanceId: ctx.hubInstanceId,
        latestSyncSeq,
      },
      201,
    );
  });

  // Helper enforcing admin OR self-device access for device-scoped endpoints
  const ensureDeviceAccess = (c: Context, deviceId: string): Response | null => {
    const auth = readAuthFromContext(ctx, c.req);
    if (isAdminAuth(auth)) return null;
    if (auth.authorized && auth.kind === "device" && auth.deviceId === deviceId) {
      return null;
    }
    return c.json(
      {
        error: "FORBIDDEN_DEVICE_ACCESS",
        message: "Devices may only access or update their own configuration",
      },
      403,
    );
  };

  // 3. List paired devices (sanitized: never returns token_hash or push secrets)
  app.get("/api/v1/devices", (c) => {
    const statusParam = c.req.query("status")?.trim();
    const status =
      statusParam === "active" || statusParam === "revoked" || statusParam === "all"
        ? statusParam
        : "all";
    const devices = ctx.orchestrator.listClientDevices({ status }).map((d) => ({
      ...d,
      push: ctx.orchestrator.getDevicePushChannelSummary(d.deviceId),
    }));
    return c.json({ devices });
  });

  // 3b. Calling paired device self-service metadata & push summary (MUST be registered before /:deviceId!)
  app.get("/api/v1/devices/me", (c) => {
    const auth = readAuthFromContext(ctx, c.req);
    if (!auth.authorized || auth.kind !== "device" || !auth.deviceId) {
      return c.json(
        {
          error: "DEVICE_AUTH_REQUIRED",
          message: "GET /api/v1/devices/me requires a paired device bearer token",
        },
        400,
      );
    }
    const device = ctx.orchestrator.getClientDevice(auth.deviceId);
    if (!device || device.status !== "active") {
      return c.json(
        { error: "DEVICE_NOT_FOUND", message: `Unknown or revoked device: ${auth.deviceId}` },
        404,
      );
    }
    const push = ctx.orchestrator.getDevicePushChannelSummary(device.deviceId);
    return c.json({
      kind: "device",
      device,
      scopes: auth.scopes,
      push,
    });
  });

  // 3c. Rename device label (self or admin) or update scopes (admin-only)
  app.patch("/api/v1/devices/:deviceId", async (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    try {
      const rawBody = await c.req.json();
      const input = UpdateClientDeviceInputSchema.parse(rawBody);
      if (input.scopes !== undefined) {
        const auth = readAuthFromContext(ctx, c.req);
        if (!isAdminAuth(auth)) {
          return c.json(
            {
              error: "FORBIDDEN_SCOPE",
              message: "Primary Hub admin auth or admin device scope is required to update device scopes",
            },
            403,
          );
        }
      }
      const updated = ctx.orchestrator.updateClientDevice(deviceId, input);
      if (!updated) {
        return c.json({ error: "DEVICE_NOT_FOUND", message: `Unknown device: ${deviceId}` }, 404);
      }
      return c.json({
        ok: true,
        device: updated,
        push: ctx.orchestrator.getDevicePushChannelSummary(updated.deviceId),
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "DEVICE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  // 3d. Atomic zero-downtime device token rotation (admin OR the paired device itself)
  app.post("/api/v1/devices/:deviceId/rotate-token", (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    try {
      const deviceToken = `nous_dev_${randomBytes(32).toString("hex")}`;
      const tokenHash = hashClientDeviceToken(deviceToken);
      const updated = ctx.orchestrator.rotateClientDeviceToken(deviceId, tokenHash);
      if (!updated) {
        return c.json({ error: "DEVICE_NOT_FOUND", message: `Unknown device: ${deviceId}` }, 404);
      }
      return c.json({
        device: updated,
        deviceToken,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "DEVICE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });
  // 4. Instant device revocation (admin-only)
  app.post("/api/v1/devices/:deviceId/revoke", (c) => {
    const auth = readAuthFromContext(ctx, c.req);
    if (!isAdminAuth(auth)) {
      return c.json(
        {
          error: "ADMIN_SCOPE_REQUIRED",
          message: "Primary Hub admin auth or admin device scope is required to revoke devices",
        },
        403,
      );
    }

    const deviceId = c.req.param("deviceId");
    const revoked = ctx.orchestrator.revokeClientDevice(deviceId);
    if (!revoked) {
      return c.json({ error: "DEVICE_NOT_FOUND", message: `Unknown device: ${deviceId}` }, 404);
    }

    // Disconnect all direct & virtual /ws/ui, /ws/browser, /ws/mobile, and /ws/pty sockets
    // bound to this device with code 4001 BEFORE severing the relay peer tunnel so virtual
    // relay channels receive explicit ws_close(4001) and are counted accurately.
    const closedUiSockets = ctx.uiSockets.disconnectDevice(deviceId, 4001, "DEVICE_REVOKED");
    const closedBrowserSockets = ctx.browserStream.disconnectDevice(
      deviceId,
      4001,
      "DEVICE_REVOKED",
    );
    const closedMobileSockets = ctx.mobileStream.disconnectDevice(
      deviceId,
      4001,
      "DEVICE_REVOKED",
    );
    const closedPtySockets = ctx.ptyProxy.disconnectDevice(deviceId, 4001, "DEVICE_REVOKED");

    // Revoke matching relay peer if present & sever active E2EE tunnel immediately
    const matchingPeer = ctx.orchestrator.getRelayPeerByFingerprint(revoked.fingerprint);
    if (matchingPeer) {
      ctx.orchestrator.revokeRelayPeer(matchingPeer.peerId);
      ctx.cloudPort.disconnectPeer(matchingPeer.peerId, "DEVICE_REVOKED");
      ctx.services.relayTunnel.disconnectPeerChannels(matchingPeer.peerId, "DEVICE_REVOKED");
    }

    return c.json({
      ok: true,
      device: revoked,
      closedUiSockets,
      closedBrowserSockets,
      closedMobileSockets,
      closedPtySockets,
      relayPeerRevoked: Boolean(matchingPeer),
    });
  });

  // 5. Push channel endpoints (admin OR the paired device itself; NEVER echoes secrets in plaintext)
  app.get("/api/v1/devices/:deviceId/push", (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    const device = ctx.orchestrator.getClientDevice(deviceId);
    if (!device) {
      return c.json({ error: "DEVICE_NOT_FOUND", message: `Unknown device: ${deviceId}` }, 404);
    }
    const channel = ctx.orchestrator.getDevicePushChannelSummary(deviceId);
    return c.json({
      configured: Boolean(channel),
      channel,
    });
  });

  app.put("/api/v1/devices/:deviceId/push", async (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    try {
      const rawBody = await c.req.json();
      const input = UpsertDevicePushChannelInputSchema.parse(rawBody);
      if (input.endpointUrl) {
        assertSafeOutboundUrl(input.endpointUrl, {
          networkBoundary: ctx.networkBoundary,
          label: "Push endpointUrl",
        });
      }
      const channel = ctx.orchestrator.upsertDevicePushChannel(deviceId, input);
      return c.json({ ok: true, channel });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "DEVICE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/devices/:deviceId/push/mute-session", async (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    try {
      const rawBody = await c.req.json();
      const input = MuteDevicePushSessionInputSchema.parse(rawBody);
      const channel = ctx.orchestrator.setDevicePushSessionMuted(
        deviceId,
        input.sessionId,
        input.muted,
      );
      return c.json({ ok: true, channel });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "DEVICE_NOT_FOUND" || err.code === "PUSH_CHANNEL_NOT_CONFIGURED"
            ? 404
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/devices/:deviceId/push/test", async (c) => {
    const deviceId = c.req.param("deviceId");
    const denied = ensureDeviceAccess(c, deviceId);
    if (denied) return denied;

    const device = ctx.orchestrator.getClientDevice(deviceId);
    if (!device) {
      return c.json({ error: "DEVICE_NOT_FOUND", message: `Unknown device: ${deviceId}` }, 404);
    }
    const result = await ctx.services.mobilePush.sendTestNotification(deviceId);
    const status = result.error === "PUSH_CHANNEL_NOT_CONFIGURED" ? 404 : 200;
    return c.json(result, status);
  });

  // 6. Mobile-optimized Delta Sync endpoint
  app.get("/api/v1/sync/delta", (c) => {
    const rawAfter = c.req.query("afterSyncSeq");
    const rawLimit = c.req.query("limit");
    const mobileView = c.req.query("view")?.trim().toLowerCase() === "mobile";

    const afterSyncSeq =
      rawAfter !== undefined && /^-?\d+$/.test(rawAfter.trim())
        ? Number.parseInt(rawAfter.trim(), 10)
        : Number.NaN;
    const parsedLimit =
      rawLimit !== undefined && /^\d+$/.test(rawLimit.trim())
        ? Number.parseInt(rawLimit.trim(), 10)
        : 200;
    const limit = Math.min(500, Math.max(1, parsedLimit));

    const delta = ctx.orchestrator.listSyncChangesAfter(afterSyncSeq, limit);
    if (delta.reset) {
      return c.json({
        reset: true,
        latestSyncSeq: delta.latestSyncSeq,
      });
    }

    // Coalesce latest op per (entityType, entityId)
    const latestOpByKey = new Map<
      string,
      { entityType: SyncEntityType; entityId: string; op: "upsert" | "delete" }
    >();
    let inboxDirty = false;
    for (const entry of delta.entries) {
      if (INBOX_TRIGGER_ENTITY_TYPES.has(entry.entityType)) {
        inboxDirty = true;
      }
      latestOpByKey.set(`${entry.entityType}:${entry.entityId}`, {
        entityType: entry.entityType,
        entityId: entry.entityId,
        op: entry.op,
      });
    }

    const bots: ReturnType<typeof ctx.orchestrator.listBots> = [];
    const nodes: ReturnType<typeof ctx.orchestrator.listNodes> = [];
    const upsertedSessionsById = new Map<string, SessionRecord>();
    const sessions: Array<
      (SessionRecord & { activeTurnStartedAt?: number }) | ReturnType<typeof trimSessionForMobile>
    > = [];
    const workstreams: ReturnType<typeof ctx.orchestrator.listWorkstreams> = [];
    const deletes: Array<{ entityType: SyncEntityType; entityId: string }> = [];

    const resolveActiveParentForSidechat = (
      parentId: string | null | undefined,
    ): SessionRecord | null => {
      if (!parentId) return null;
      let target = ctx.orchestrator.getSession(parentId);
      const visited = new Set<string>();
      while (target && target.rolledOverTo !== null && !visited.has(target.id)) {
        visited.add(target.id);
        const next = ctx.orchestrator.getSession(target.rolledOverTo);
        if (!next) break;
        target = next;
      }
      if (!target || target.edgeKind === "sidechat" || target.edgeKind === "room_lane") return null;
      return target;
    };

    const allWorkstreamsById = new Map<
      string,
      ReturnType<typeof ctx.orchestrator.listWorkstreams>[number]
    >();
    let loadedWorkstreams = false;
    const ensureWorkstreamsMap = () => {
      if (loadedWorkstreams) return;
      loadedWorkstreams = true;
      for (const ws of ctx.orchestrator.listWorkstreams({ status: "all" })) {
        allWorkstreamsById.set(ws.id, ws);
      }
    };

    for (const item of latestOpByKey.values()) {
      if (item.op === "delete") {
        // SideChat sessions are never included in main session lists; skip noisy side_* delete tombstones.
        if (item.entityType === "session" && item.entityId.startsWith("side_")) {
          continue;
        }
        deletes.push({ entityType: item.entityType, entityId: item.entityId });
        continue;
      }
      if (item.entityType === "bot") {
        const bot = ctx.orchestrator.getBot(item.entityId);
        if (bot) bots.push(bot);
        else deletes.push({ entityType: "bot", entityId: item.entityId });
      } else if (item.entityType === "node") {
        const node = ctx.orchestrator.getNode(item.entityId);
        if (node) nodes.push(node);
        else deletes.push({ entityType: "node", entityId: item.entityId });
      } else if (item.entityType === "session") {
        const sess = ctx.orchestrator.getSession(item.entityId);
        if (sess) {
          if (sess.edgeKind === "sidechat") {
            // Never leak sidechat rows into main delta upserts; instead refresh the active parent
            // session so clients receive its updated `activeSidechatsCount` in real time.
            const activeParent = resolveActiveParentForSidechat(sess.parentSessionId);
            if (activeParent && !upsertedSessionsById.has(activeParent.id)) {
              upsertedSessionsById.set(activeParent.id, activeParent);
            }
          } else if (sess.edgeKind === "room_lane") {
            // Never leak unlisted private CollabRoom lane sessions into mobile root session sync
          } else {
            upsertedSessionsById.set(sess.id, sess);
          }
        } else if (!item.entityId.startsWith("side_")) {
          deletes.push({ entityType: "session", entityId: item.entityId });
        }
      } else if (item.entityType === "workstream") {
        ensureWorkstreamsMap();
        const ws = allWorkstreamsById.get(item.entityId);
        if (ws) {
          workstreams.push(mobileView ? trimWorkstreamForMobile(ws) : ws);
        } else {
          deletes.push({ entityType: "workstream", entityId: item.entityId });
        }
      }
    }

    const rawUpsertedSessions = [...upsertedSessionsById.values()];
    if (rawUpsertedSessions.length > 0) {
      const enrichedSessions = ctx.orchestrator.attachSessionDerivedStates(rawUpsertedSessions);
      const activeIds = enrichedSessions
        .filter(
          (s) =>
            s.status === "running" ||
            s.status === "awaiting_approval" ||
            s.status === "checkpointing",
        )
        .map((s) => s.id);
      const activeStarts = ctx.orchestrator.getActiveTurnStartedAtMap(activeIds);
      for (const sess of enrichedSessions) {
        const merged = ctx.services.turnLifecycle.mergeLiveSessionUsage(sess);
        const startedAt = activeStarts.get(sess.id);
        const hydrated =
          startedAt !== undefined ? { ...merged, activeTurnStartedAt: startedAt } : merged;
        sessions.push(mobileView ? trimSessionForMobile(hydrated) : hydrated);
      }
    }

    return c.json({
      reset: false,
      latestSyncSeq: delta.latestSyncSeq,
      hasMore: delta.hasMore,
      upserts: {
        bots,
        nodes,
        sessions,
        workstreams,
      },
      deletes,
      inbox: inboxDirty ? buildInboxPayload(ctx) : null,
    });
  });
}
