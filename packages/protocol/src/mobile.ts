import { z } from "zod";
import { ClientDeviceScopeSchema, type ClientDeviceScope } from "./cloud-port.js";
import { NetworkBoundarySchema } from "./profile.js";

export { ClientDeviceScopeSchema, type ClientDeviceScope };

export const ClientDevicePlatformSchema = z.enum(["ios", "android", "desktop", "web"]);
export type ClientDevicePlatform = z.infer<typeof ClientDevicePlatformSchema>;

export const ClientDeviceStatusSchema = z.enum(["active", "revoked"]);
export type ClientDeviceStatus = z.infer<typeof ClientDeviceStatusSchema>;

/**
 * Sanitized paired client device record (NEVER includes `tokenHash`).
 */
export const ClientDeviceRecordSchema = z.object({
  deviceId: z.string().min(1),
  label: z.string().min(1).max(160),
  platform: ClientDevicePlatformSchema,
  publicKeyPem: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-character lowercase SHA-256 hex"),
  scopes: z.array(ClientDeviceScopeSchema).min(1),
  status: ClientDeviceStatusSchema,
  pairedAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive().nullable(),
  revokedAt: z.number().int().positive().nullable(),
});
export type ClientDeviceRecord = z.infer<typeof ClientDeviceRecordSchema>;

export const UpdateClientDeviceInputSchema = z
  .object({
    label: z.string().trim().min(1).max(160).optional(),
    scopes: z.array(ClientDeviceScopeSchema).min(1).optional(),
  })
  .refine((val) => val.label !== undefined || val.scopes !== undefined, {
    message: "At least one of label or scopes must be provided",
  });
export type UpdateClientDeviceInput = z.infer<typeof UpdateClientDeviceInputSchema>;

export const CreatePairingTicketInputSchema = z.object({
  ttlSec: z.number().int().min(15).max(300).default(60),
  scopes: z.array(ClientDeviceScopeSchema).min(1).default(["full"]),
  hubName: z.string().trim().min(1).max(120).optional(),
});
export type CreatePairingTicketInput = z.infer<typeof CreatePairingTicketInputSchema>;

export const PairingQrRelayInfoSchema = z.object({
  url: z.string().min(1),
  roomId: z.string().min(1),
  hubFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  hubPublicKeyPem: z.string().min(1),
});
export type PairingQrRelayInfo = z.infer<typeof PairingQrRelayInfoSchema>;

export const PairingQrPayloadSchema = z.object({
  v: z.literal(1),
  hubName: z.string().min(1),
  profile: z.string().min(1),
  networkBoundary: NetworkBoundarySchema,
  directUrls: z.array(z.string().min(1)),
  relay: PairingQrRelayInfoSchema.nullable(),
  ticket: z.string().min(1),
  exp: z.number().int().positive(),
});
export type PairingQrPayload = z.infer<typeof PairingQrPayloadSchema>;

export const PairingTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number().int().positive(),
  qrPayload: PairingQrPayloadSchema,
});
export type PairingTicketResponse = z.infer<typeof PairingTicketResponseSchema>;

export const PairDeviceInputSchema = z.object({
  ticket: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(160),
  platform: ClientDevicePlatformSchema,
  publicKeyPem: z.string().trim().min(1),
  signatureB64: z.string().trim().min(1),
});
export type PairDeviceInput = z.infer<typeof PairDeviceInputSchema>;

export const PairDeviceResponseSchema = z.object({
  device: ClientDeviceRecordSchema,
  deviceToken: z.string().min(1),
  hubFingerprint: z.string().nullable(),
  hubName: z.string().min(1).optional(),
  profileName: z.string().min(1).optional(),
  hubInstanceId: z.string().min(1).optional(),
  latestSyncSeq: z.number().int().nonnegative(),
});
export type PairDeviceResponse = z.infer<typeof PairDeviceResponseSchema>;

export const SyncEntityTypeSchema = z.enum([
  "bot",
  "node",
  "session",
  "workstream",
  "approval",
  "decision",
  "takeover",
  "terminal_attention",
  "job",
  "draft",
]);
export type SyncEntityType = z.infer<typeof SyncEntityTypeSchema>;

export const SyncOpSchema = z.enum(["upsert", "delete"]);
export type SyncOp = z.infer<typeof SyncOpSchema>;

export const SyncChangelogEntrySchema = z.object({
  syncSeq: z.number().int().positive(),
  entityType: SyncEntityTypeSchema,
  entityId: z.string().min(1),
  op: SyncOpSchema,
  updatedAt: z.number().int().positive(),
});
export type SyncChangelogEntry = z.infer<typeof SyncChangelogEntrySchema>;

export const UiWsEphemeralModeSchema = z.enum(["all", "active_only", "none"]);
export type UiWsEphemeralMode = z.infer<typeof UiWsEphemeralModeSchema>;

export const UiWsSubscribeMessageSchema = z.object({
  type: z.literal("subscribe"),
  activeSessionId: z.string().trim().min(1).nullable().optional(),
  ephemeralMode: UiWsEphemeralModeSchema.optional(),
});
export type UiWsSubscribeMessage = z.infer<typeof UiWsSubscribeMessageSchema>;

export const WebBundleUpdatedPayloadSchema = z.object({
  bundleId: z.string().min(1).nullable(),
  updatedAt: z.number().int().positive(),
});
export type WebBundleUpdatedPayload = z.infer<typeof WebBundleUpdatedPayloadSchema>;

export const WebBundleUpdatedWsEventSchema = z.object({
  kind: z.literal("web_bundle_updated"),
  payload: WebBundleUpdatedPayloadSchema,
  createdAt: z.number().int().positive(),
});
export type WebBundleUpdatedWsEvent = z.infer<typeof WebBundleUpdatedWsEventSchema>;

export const WebBundleRefreshResponseSchema = z.object({
  ok: z.literal(true),
  available: z.boolean(),
  bundleId: z.string().min(1).nullable(),
  updatedAt: z.number().int().positive(),
});
export type WebBundleRefreshResponse = z.infer<typeof WebBundleRefreshResponseSchema>;

export const DevicePushProviderSchema = z.enum(["bark", "webhook", "apns"]);
export type DevicePushProvider = z.infer<typeof DevicePushProviderSchema>;

export const MobilePushEventKindSchema = z.enum([
  "turn_completed",
  "turn_failed",
  "approval_req",
  "decision_requested",
  "anomaly_critical",
  "browser_takeover_req",
  "terminal_attention_opened",
]);
export type MobilePushEventKind = z.infer<typeof MobilePushEventKindSchema>;

export const DEFAULT_MOBILE_PUSH_EVENTS: MobilePushEventKind[] = [
  "turn_completed",
  "turn_failed",
  "approval_req",
  "decision_requested",
  "browser_takeover_req",
  "terminal_attention_opened",
];

export const MAX_MUTED_PUSH_SESSIONS = 200;

export const PushQuietHoursSchema = z.object({
  enabled: z.boolean().default(false),
  startHour: z.number().int().min(0).max(23),
  startMinute: z.number().int().min(0).max(59),
  endHour: z.number().int().min(0).max(23),
  endMinute: z.number().int().min(0).max(59),
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
        return true;
      } catch {
        return false;
      }
    }, "Invalid IANA timezone"),
  bypassHardL2: z.boolean().default(true),
});
export type PushQuietHours = z.infer<typeof PushQuietHoursSchema>;

export const DevicePushPreferencesSchema = z.object({
  quietHours: PushQuietHoursSchema.nullable().optional(),
  mutedSessionIds: z
    .array(z.string().trim().min(1).max(128))
    .max(MAX_MUTED_PUSH_SESSIONS)
    .optional(),
});
export type DevicePushPreferences = z.infer<typeof DevicePushPreferencesSchema>;

/**
 * Decodes a Bark AES-256-CBC encryption key in either:
 * - Official Bark iOS 32-byte UTF-8 ASCII format (e.g. 32 printable alphanumeric chars), OR
 * - Standard Base64 encoding of 32 raw bytes (43–44 chars).
 * Returns `null` if the input does not resolve to exactly 32 bytes.
 */
export function decodeBarkAes256Key(rawKey: string): Buffer | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const utf8Buf = Buffer.from(trimmed, "utf8");
  if (utf8Buf.byteLength === 32) {
    return utf8Buf;
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length >= 43 && trimmed.length <= 44) {
    const b64Buf = Buffer.from(trimmed, "base64");
    if (b64Buf.byteLength === 32) {
      return b64Buf;
    }
  }
  return null;
}

export const UpsertDevicePushChannelInputSchema = z
  .object({
    provider: DevicePushProviderSchema,
    endpointUrl: z.string().trim().url().nullable().optional(),
    deviceKeyOrToken: z.string().trim().min(1).max(1024).nullable().optional(),
    encryptionKeyB64: z.string().trim().max(512).nullable().optional(),
    clearEncryptionKey: z.boolean().optional(),
    events: z.array(MobilePushEventKindSchema).min(1).optional(),
    deepLinkScheme: z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9+.-]{0,31}$/, "Invalid deepLinkScheme")
      .optional(),
    enabled: z.boolean().optional(),
    quietHours: PushQuietHoursSchema.nullable().optional(),
    mutedSessionIds: z
      .array(z.string().trim().min(1).max(128))
      .max(MAX_MUTED_PUSH_SESSIONS)
      .optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.provider === "bark" || val.provider === "webhook") && val.endpointUrl) {
      try {
        const parsed = new URL(val.endpointUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["endpointUrl"],
            message: "endpointUrl must use http:// or https://",
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endpointUrl"],
          message: "endpointUrl must be a valid URL",
        });
      }
    }
    if (val.clearEncryptionKey !== true && val.encryptionKeyB64 && val.encryptionKeyB64.length > 0) {
      if (!decodeBarkAes256Key(val.encryptionKeyB64)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["encryptionKeyB64"],
          message:
            "encryptionKeyB64 must be a 32-byte UTF-8 key (Bark iOS format) or Base64 encoding of 32 bytes (AES-256)",
        });
      }
    }
  });
export type UpsertDevicePushChannelInput = z.infer<typeof UpsertDevicePushChannelInputSchema>;

/**
 * Masked summary returned by `GET /api/v1/devices/:deviceId/push`.
 * NEVER exposes plaintext `deviceKeyOrToken` or `encryptionKeyB64`.
 */
export const DevicePushChannelSummarySchema = z.object({
  deviceId: z.string().min(1),
  provider: DevicePushProviderSchema,
  endpointUrl: z.string().nullable(),
  hasDeviceKeyOrToken: z.boolean(),
  deviceKeyHint: z.string().nullable(),
  hasEncryptionKey: z.boolean(),
  events: z.array(MobilePushEventKindSchema),
  deepLinkScheme: z.string().min(1),
  enabled: z.boolean(),
  quietHours: PushQuietHoursSchema.nullable(),
  mutedSessionIds: z.array(z.string().min(1)),
  updatedAt: z.number().int().positive(),
});
export type DevicePushChannelSummary = z.infer<typeof DevicePushChannelSummarySchema>;

export const MuteDevicePushSessionInputSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  muted: z.boolean(),
});
export type MuteDevicePushSessionInput = z.infer<typeof MuteDevicePushSessionInputSchema>;

export const RotateDeviceTokenResponseSchema = z.object({
  device: ClientDeviceRecordSchema,
  deviceToken: z.string().min(1),
});
export type RotateDeviceTokenResponse = z.infer<typeof RotateDeviceTokenResponseSchema>;

export const DeviceMeResponseSchema = z.object({
  kind: z.enum(["device", "admin"]).optional(),
  device: ClientDeviceRecordSchema,
  scopes: z.array(ClientDeviceScopeSchema).optional(),
  push: DevicePushChannelSummarySchema.nullable(),
});
export type DeviceMeResponse = z.infer<typeof DeviceMeResponseSchema>;

// ---------- E2EE Business Tunnel Multiplexer Contracts ----------

export const RELAY_TUNNEL_ACCEPT_ENCODING_HEADER = "x-nous-tunnel-accept-encoding";

export const RelayTunnelBodyEncodingSchema = z.enum(["gzip"]);
export type RelayTunnelBodyEncoding = z.infer<typeof RelayTunnelBodyEncodingSchema>;

export const RelayTunnelHttpReqPayloadSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]),
  path: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  bodyB64: z.string().optional(),
});
export type RelayTunnelHttpReqPayload = z.infer<typeof RelayTunnelHttpReqPayloadSchema>;

export const RelayTunnelHttpResPayloadSchema = z.object({
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()),
  bodyB64: z.string().optional(),
  bodyEncoding: RelayTunnelBodyEncodingSchema.optional(),
  chunked: z.boolean().default(false),
  totalBytes: z.number().int().nonnegative().optional(),
  totalChunks: z.number().int().nonnegative().optional(),
});
export type RelayTunnelHttpResPayload = z.infer<typeof RelayTunnelHttpResPayloadSchema>;

export const RelayTunnelHttpResChunkPayloadSchema = z.object({
  seq: z.number().int().nonnegative(),
  dataB64: z.string(),
  final: z.boolean(),
});
export type RelayTunnelHttpResChunkPayload = z.infer<typeof RelayTunnelHttpResChunkPayloadSchema>;

export const RelayTunnelHttpCancelPayloadSchema = z.object({
  reason: z.string().max(128).optional(),
});
export type RelayTunnelHttpCancelPayload = z.infer<typeof RelayTunnelHttpCancelPayloadSchema>;

export const RelayTunnelWsOpenPayloadSchema = z.object({
  path: z.string().min(1),
});
export type RelayTunnelWsOpenPayload = z.infer<typeof RelayTunnelWsOpenPayloadSchema>;

export const RelayTunnelWsFramePayloadSchema = z.object({
  data: z.string(),
});
export type RelayTunnelWsFramePayload = z.infer<typeof RelayTunnelWsFramePayloadSchema>;

export const RelayTunnelWsClosePayloadSchema = z.object({
  code: z.number().int().optional(),
  reason: z.string().optional(),
});
export type RelayTunnelWsClosePayload = z.infer<typeof RelayTunnelWsClosePayloadSchema>;

export const RelayTunnelBlobInitPayloadSchema = z.object({
  uploadId: z.string().min(1).max(128),
  mimeType: z.string().min(1).max(200),
  totalBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sessionId: z.string().min(1).optional(),
  filename: z.string().max(255).optional(),
});
export type RelayTunnelBlobInitPayload = z.infer<typeof RelayTunnelBlobInitPayloadSchema>;

export const RelayTunnelBlobChunkPayloadSchema = z.object({
  uploadId: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  dataB64: z.string(),
});
export type RelayTunnelBlobChunkPayload = z.infer<typeof RelayTunnelBlobChunkPayloadSchema>;

export const RelayTunnelBlobDonePayloadSchema = z.object({
  uploadId: z.string().min(1).max(128),
  totalChunks: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type RelayTunnelBlobDonePayload = z.infer<typeof RelayTunnelBlobDonePayloadSchema>;
