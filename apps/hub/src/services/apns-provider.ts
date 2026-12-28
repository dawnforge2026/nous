import { sign } from "node:crypto";
import { readFileSync } from "node:fs";
import * as http2 from "node:http2";
import type { MobilePushEventKind } from "@nous/protocol";
import type {
  ApnsPushProvider,
  ApnsPushSendResult,
  MobilePushPayload,
} from "./mobile-push.js";

/** Apple allows APNs provider tokens for up to 60 minutes; cache safely for 50 minutes. */
export const APNS_JWT_CACHE_TTL_MS = 50 * 60 * 1000;
export const APNS_PRODUCTION_BASE_URL = "https://api.push.apple.com";
export const APNS_SANDBOX_BASE_URL = "https://api.sandbox.push.apple.com";
const DEFAULT_APNS_TIMEOUT_MS = 8_000;

/** Interactive iOS `UNNotificationCategory` identifiers tagged into `aps.category`. */
export const APNS_CATEGORY_APPROVAL_SOFT_L2 = "NOUS_APPROVAL_SOFT_L2";
export const APNS_CATEGORY_APPROVAL_HARD_L2 = "NOUS_APPROVAL_HARD_L2";
export const APNS_CATEGORY_DECISION_PROMPT = "NOUS_DECISION_PROMPT";

export type ApnsMobilePushPayload = MobilePushPayload & {
  /** Optional explicit approval risk tier (`"soft_l2"` | `"hard_l2"`). */
  riskTier?: string;
  /** Optional explicit approval ID (falls back to `entityId`). */
  approvalId?: string;
  /** Optional explicit decision ID (falls back to `entityId`). */
  decisionId?: string;
};

export interface ResolvedApnsCategory {
  apsCategory: string;
  isHardL2: boolean;
  riskTier?: "soft_l2" | "hard_l2";
}

/**
 * Resolves the iOS `aps.category` identifier for an outbound APNs notification.
 * Fail-safe invariant: `approval_req` ALWAYS resolves to `NOUS_APPROVAL_HARD_L2`
 * unless explicitly classified as Soft L2 (`riskTier === "soft_l2"` or
 * `riskTier === undefined && isHardL2 === false`) and `isHardL2 !== true`.
 */
export function resolveApnsInteractiveCategory(
  category: MobilePushEventKind,
  payload: ApnsMobilePushPayload,
): ResolvedApnsCategory {
  const effectiveKind = payload.kind ?? category;
  if (effectiveKind === "approval_req") {
    const normalizedTier =
      typeof payload.riskTier === "string"
        ? payload.riskTier.trim().toLowerCase()
        : undefined;
    const isExplicitSoftL2 =
      payload.isHardL2 !== true &&
      (normalizedTier === "soft_l2" ||
        (normalizedTier === undefined && payload.isHardL2 === false));

    if (isExplicitSoftL2) {
      return {
        apsCategory: APNS_CATEGORY_APPROVAL_SOFT_L2,
        isHardL2: false,
        riskTier: "soft_l2",
      };
    }
    return {
      apsCategory: APNS_CATEGORY_APPROVAL_HARD_L2,
      isHardL2: true,
      riskTier: "hard_l2",
    };
  }

  if (effectiveKind === "decision_requested") {
    return {
      apsCategory: APNS_CATEGORY_DECISION_PROMPT,
      isHardL2: false,
    };
  }

  return {
    apsCategory: category,
    isHardL2: Boolean(payload.isHardL2),
  };
}

export interface NodeHttp2ApnsProviderConfig {
  teamId: string;
  keyId: string;
  privateKeyPem: string;
  bundleId: string;
  sandbox?: boolean;
  /** Optional authority override (e.g. `http://127.0.0.1:<port>`) for local HTTP/2 tests. */
  baseUrlOverride?: string;
  timeoutMs?: number;
  /** Optional injectable HTTP/2 session factory for deterministic offline testing. */
  connectHttp2?: (authority: string) => http2.ClientHttp2Session;
  /** Optional clock for deterministic JWT cache testing. */
  now?: () => number;
}

export interface ApnsJwtResult {
  token: string;
  issuedAtSec: number;
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function parseEnvBooleanFlag(raw: string | undefined): boolean | undefined {
  const norm = raw?.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

/**
 * Pure Node `node:crypto` ES256 JWT signer for Apple APNs token-based authentication.
 * Signs `{ alg: "ES256", kid: keyId }` + `{ iss: teamId, iat }` using IEEE P1363 raw `r||s`.
 */
export function createApnsJwt(params: {
  teamId: string;
  keyId: string;
  privateKeyPem: string;
  issuedAtSec?: number;
}): ApnsJwtResult {
  const teamId = params.teamId.trim();
  const keyId = params.keyId.trim();
  const privateKeyPem = params.privateKeyPem.trim();
  if (!teamId || !keyId || !privateKeyPem) {
    throw new Error("APNS_INVALID_CONFIG: teamId, keyId, and privateKeyPem are required");
  }
  const issuedAtSec =
    params.issuedAtSec !== undefined
      ? Math.trunc(params.issuedAtSec)
      : Math.floor(Date.now() / 1000);

  const headerB64 = toBase64Url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claimsB64 = toBase64Url(JSON.stringify({ iss: teamId, iat: issuedAtSec }));
  const signingInput = `${headerB64}.${claimsB64}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return {
    token: `${signingInput}.${toBase64Url(signature)}`,
    issuedAtSec,
  };
}

/**
 * Resolves native APNs HTTP/2 provider configuration from environment variables:
 * - `NOUS_APNS_TEAM_ID`
 * - `NOUS_APNS_KEY_ID`
 * - `NOUS_APNS_BUNDLE_ID`
 * - `NOUS_APNS_PRIVATE_KEY_PATH` (or `NOUS_APNS_PRIVATE_KEY_PEM`)
 * - `NOUS_APNS_SANDBOX` (optional boolean)
 * - `NOUS_APNS_BASE_URL` (optional override)
 */
export function resolveApnsProviderConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeHttp2ApnsProviderConfig | null {
  const teamId = env.NOUS_APNS_TEAM_ID?.trim();
  const keyId = env.NOUS_APNS_KEY_ID?.trim();
  const bundleId = env.NOUS_APNS_BUNDLE_ID?.trim();
  const keyPath = env.NOUS_APNS_PRIVATE_KEY_PATH?.trim();
  const inlinePem = env.NOUS_APNS_PRIVATE_KEY_PEM?.trim();

  if (!teamId || !keyId || !bundleId) {
    return null;
  }

  let privateKeyPem = inlinePem || "";
  if (!privateKeyPem && keyPath) {
    privateKeyPem = readFileSync(keyPath, "utf8").trim();
  }
  if (!privateKeyPem) {
    return null;
  }

  return {
    teamId,
    keyId,
    bundleId,
    privateKeyPem,
    sandbox: parseEnvBooleanFlag(env.NOUS_APNS_SANDBOX) ?? false,
    ...(env.NOUS_APNS_BASE_URL?.trim()
      ? { baseUrlOverride: env.NOUS_APNS_BASE_URL.trim() }
      : {}),
  };
}

/**
 * Native zero-dependency Apple Push Notification service (APNs) HTTP/2 provider
 * built strictly on Node.js built-ins (`node:http2`, `node:crypto`).
 */
export class NodeHttp2ApnsProvider implements ApnsPushProvider {
  private readonly teamId: string;
  private readonly keyId: string;
  private readonly privateKeyPem: string;
  private readonly bundleId: string;
  private readonly authority: string;
  private readonly timeoutMs: number;
  private readonly connectHttp2: (authority: string) => http2.ClientHttp2Session;
  private readonly now: () => number;

  private cachedJwt: { token: string; createdAtMs: number } | null = null;
  private session: http2.ClientHttp2Session | null = null;

  constructor(config: NodeHttp2ApnsProviderConfig) {
    this.teamId = config.teamId.trim();
    this.keyId = config.keyId.trim();
    this.privateKeyPem = config.privateKeyPem.trim();
    this.bundleId = config.bundleId.trim();
    if (!this.teamId || !this.keyId || !this.privateKeyPem || !this.bundleId) {
      throw new Error(
        "APNS_INVALID_CONFIG: teamId, keyId, privateKeyPem, and bundleId are required",
      );
    }
    this.authority = (
      config.baseUrlOverride?.trim() ||
      (config.sandbox ? APNS_SANDBOX_BASE_URL : APNS_PRODUCTION_BASE_URL)
    ).replace(/\/+$/, "");
    this.timeoutMs = Math.max(500, config.timeoutMs ?? DEFAULT_APNS_TIMEOUT_MS);
    this.connectHttp2 = config.connectHttp2 ?? ((authority) => http2.connect(authority));
    this.now = config.now ?? (() => Date.now());
  }

  /**
   * Returns a cached ES256 provider JWT if minted within the last 50 minutes,
   * otherwise generates and caches a fresh token.
   */
  public getJwt(nowMs = this.now()): string {
    if (
      this.cachedJwt &&
      nowMs >= this.cachedJwt.createdAtMs &&
      nowMs - this.cachedJwt.createdAtMs < APNS_JWT_CACHE_TTL_MS
    ) {
      return this.cachedJwt.token;
    }
    const { token } = createApnsJwt({
      teamId: this.teamId,
      keyId: this.keyId,
      privateKeyPem: this.privateKeyPem,
      issuedAtSec: Math.floor(nowMs / 1000),
    });
    this.cachedJwt = { token, createdAtMs: nowMs };
    return token;
  }

  private getOrCreateSession(): http2.ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const client = this.connectHttp2(this.authority);
    client.on("error", () => {
      if (this.session === client) {
        this.session = null;
      }
    });
    client.on("close", () => {
      if (this.session === client) {
        this.session = null;
      }
    });
    client.on("goaway", () => {
      if (this.session === client) {
        this.session = null;
      }
    });
    this.session = client;
    return client;
  }

  public close(): void {
    const client = this.session;
    this.session = null;
    if (client && !client.closed && !client.destroyed) {
      try {
        client.close();
      } catch {
        client.destroy();
      }
    }
  }

  public async send(params: {
    deviceToken: string;
    title: string;
    subtitle?: string;
    body: string;
    badge?: number;
    deepLinkUrl: string;
    interruptionLevel: "active" | "time-sensitive";
    category: MobilePushEventKind;
    payload: ApnsMobilePushPayload;
  }): Promise<ApnsPushSendResult> {
    const token = params.deviceToken.trim();
    if (!/^[0-9a-fA-F]{8,512}$/.test(token)) {
      return {
        ok: false,
        status: 400,
        reason: "BadDeviceToken",
        invalidToken: true,
        unregistered: false,
        error: "APNS_400_BadDeviceToken",
      };
    }

    const jwt = this.getJwt();
    const resolvedCategory = resolveApnsInteractiveCategory(params.category, params.payload);
    const isUrgent =
      params.interruptionLevel === "time-sensitive" ||
      Boolean(params.payload.urgent) ||
      resolvedCategory.isHardL2;
    const interruptionLevel: "active" | "time-sensitive" =
      resolvedCategory.isHardL2 || params.interruptionLevel === "time-sensitive"
        ? "time-sensitive"
        : "active";

    const alert: Record<string, string> = {
      title: params.title,
      body: params.body,
    };
    if (params.subtitle && params.subtitle.trim()) {
      alert.subtitle = params.subtitle.trim();
    }

    const aps: Record<string, unknown> = {
      alert,
      sound: "default",
      "interruption-level": interruptionLevel,
      category: resolvedCategory.apsCategory,
    };
    if (typeof params.badge === "number" && Number.isFinite(params.badge) && params.badge >= 0) {
      aps.badge = Math.trunc(params.badge);
    }
    if (params.payload.sessionId && params.payload.sessionId.trim()) {
      aps["thread-id"] = params.payload.sessionId.trim();
    }

    const nous: Record<string, unknown> = {
      deepLink: params.deepLinkUrl,
      hub: params.payload.hubId,
      sessionId: params.payload.sessionId,
      kind: params.payload.kind,
    };
    if (params.payload.entityId) {
      nous.entityId = params.payload.entityId;
    }
    if (params.payload.workstreamId) {
      nous.workstreamId = params.payload.workstreamId;
    }
    if (params.payload.botName) {
      nous.botName = params.payload.botName;
    }
    if (
      resolvedCategory.apsCategory === APNS_CATEGORY_APPROVAL_SOFT_L2 ||
      resolvedCategory.apsCategory === APNS_CATEGORY_APPROVAL_HARD_L2
    ) {
      const approvalId =
        params.payload.approvalId?.trim() || params.payload.entityId?.trim();
      if (approvalId) {
        nous.approvalId = approvalId;
      }
      if (resolvedCategory.riskTier) {
        nous.riskTier = resolvedCategory.riskTier;
      }
    } else if (resolvedCategory.apsCategory === APNS_CATEGORY_DECISION_PROMPT) {
      const decisionId =
        params.payload.decisionId?.trim() || params.payload.entityId?.trim();
      if (decisionId) {
        nous.decisionId = decisionId;
      }
    }

    const bodyBuf = Buffer.from(JSON.stringify({ aps, nous }), "utf8");
    const headers: http2.OutgoingHttpHeaders = {
      [http2.constants.HTTP2_HEADER_METHOD]: "POST",
      [http2.constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": this.bundleId,
      "apns-push-type": "alert",
      "apns-priority": isUrgent ? "10" : "5",
      "content-type": "application/json",
      "content-length": String(bodyBuf.byteLength),
    };

    const client = this.getOrCreateSession();

    return new Promise<ApnsPushSendResult>((resolve) => {
      let settled = false;
      const finish = (result: ApnsPushSendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      let req: http2.ClientHttp2Stream;
      try {
        req = client.request(headers);
      } catch (err) {
        finish({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const timer = setTimeout(() => {
        try {
          req.close(http2.constants.NGHTTP2_CANCEL);
        } catch {
          // Ignore close errors
        }
        finish({
          ok: false,
          error: `APNS_TIMEOUT_${this.timeoutMs}MS`,
        });
      }, this.timeoutMs);
      timer.unref?.();

      let statusCode = 0;
      let apnsId: string | undefined;
      const chunks: Buffer[] = [];

      req.on("response", (resHeaders) => {
        const rawStatus = resHeaders[http2.constants.HTTP2_HEADER_STATUS];
        statusCode = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 0);
        const rawApnsId = resHeaders["apns-id"];
        if (typeof rawApnsId === "string" && rawApnsId.trim()) {
          apnsId = rawApnsId.trim();
        }
      });

      req.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });

      req.on("error", (err) => {
        finish({
          ok: false,
          ...(statusCode > 0 ? { status: statusCode } : {}),
          ...(apnsId ? { apnsId } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      });

      req.on("end", () => {
        if (statusCode >= 200 && statusCode < 300) {
          finish({
            ok: true,
            status: statusCode,
            ...(apnsId ? { apnsId } : {}),
          });
          return;
        }

        let reason: string | undefined;
        let timestamp: number | undefined;
        const rawBody = Buffer.concat(chunks).toString("utf8").trim();
        if (rawBody) {
          try {
            const parsed = JSON.parse(rawBody) as { reason?: unknown; timestamp?: unknown };
            if (typeof parsed.reason === "string" && parsed.reason.trim()) {
              reason = parsed.reason.trim();
            }
            if (typeof parsed.timestamp === "number" && Number.isFinite(parsed.timestamp)) {
              timestamp = parsed.timestamp;
            }
          } catch {
            // Non-JSON error body
          }
        }

        if (statusCode === 403 && reason === "ExpiredProviderToken") {
          this.cachedJwt = null;
        }

        const unregistered = statusCode === 410 || reason === "Unregistered";
        const invalidToken =
          unregistered ||
          (statusCode === 400 &&
            (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));

        finish({
          ok: false,
          ...(statusCode > 0 ? { status: statusCode } : {}),
          ...(apnsId ? { apnsId } : {}),
          ...(reason ? { reason } : {}),
          ...(timestamp !== undefined ? { timestamp } : {}),
          invalidToken,
          unregistered,
          error: reason
            ? `APNS_${statusCode}_${reason}`
            : statusCode > 0
              ? `APNS_HTTP_${statusCode}`
              : "APNS_REQUEST_FAILED",
        });
      });

      req.end(bodyBuf);
    });
  }
}
