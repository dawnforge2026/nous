import { z } from "zod";

export const ClientDeviceScopeSchema = z.enum(["full", "read_only", "admin"]);
export type ClientDeviceScope = z.infer<typeof ClientDeviceScopeSchema>;

/**
 * Hard isolation error code emitted across all 4 enforcement layers whenever
 * E2EE CloudPort Relay is attempted on a `work` profile or `intranet_only` boundary.
 */
export const CLOUD_PORT_FORBIDDEN_BY_BOUNDARY = "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY" as const;

export interface CloudPortBoundaryOptions {
  /**
   * Explicit operator opt-in required to allow E2EE CloudPort Relay on the managed `work`
   * profile when `networkBoundary === "lan_with_relay"`. Never enabled by default.
   */
  allowManagedProfileRelay?: boolean;
}

export function isCloudPortAllowedForBoundary(
  profile: string,
  networkBoundary: string,
  opts?: CloudPortBoundaryOptions,
): boolean {
  const normProfile = profile.trim().toLowerCase();
  const normBoundary = networkBoundary.trim().toLowerCase();
  // `intranet_only` unconditionally forbids CloudPort regardless of any opt-in flag
  if (normBoundary === "intranet_only") {
    return false;
  }
  if (normProfile === "work") {
    return normBoundary === "lan_with_relay" && opts?.allowManagedProfileRelay === true;
  }
  return true;
}

export function isLoopbackHostname(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

export const HubRelayConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Self-hosted blind relay WebSocket URL (`wss://` required; loopback `ws://127.0.0.1` permitted only when `allowLocalInsecureWs: true`). */
    relayUrl: z.string().url().optional(),
    /** Optional path to Hub's long-term Ed25519 identity private key PEM (`0600`). */
    hubIdentityKeyPath: z.string().min(1).optional(),
    /** Explicitly allow cleartext `ws://` ONLY for loopback (`127.0.0.1` / `localhost` / `::1`) local tests. Defaults to `false`. */
    allowLocalInsecureWs: z.boolean().default(false),
    /**
     * Explicit operator opt-in required alongside `networkBoundary: "lan_with_relay"` to permit
     * E2EE CloudPort relay on the managed `work` profile. NEVER enabled by `profile init`.
     */
    allowManagedProfileRelay: z.boolean().default(false),
    /** Optional outbound HTTP CONNECT proxy URL (e.g. `http://127.0.0.1:7897`) for dialing the blind relay. */
    proxyUrl: z.string().url().optional(),
    /** Optional room ID on the blind relay (defaults to Hub's Ed25519 public key SHA-256 fingerprint). */
    roomId: z.string().min(1).max(128).optional(),
    /** Optional reconnect delay in milliseconds (default 3000ms). */
    reconnectIntervalMs: z.number().int().min(200).max(60_000).default(3_000),
    /** Optional relay keepalive ping interval in milliseconds (default 60000ms; 0 disables). */
    keepaliveIntervalMs: z.number().int().min(0).max(300_000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.proxyUrl) {
      let parsedProxy: URL;
      try {
        parsedProxy = new URL(val.proxyUrl);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proxyUrl"],
          message: "proxyUrl must be a valid http:// or https:// proxy URL",
        });
        return;
      }
      if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proxyUrl"],
          message: `proxyUrl must use http:// or https://; got "${parsedProxy.protocol}"`,
        });
      }
    }
    if (!val.relayUrl) return;
    let parsed: URL;
    try {
      parsed = new URL(val.relayUrl);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relayUrl"],
        message: "relayUrl must be a valid wss:// or ws:// WebSocket URL",
      });
      return;
    }
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relayUrl"],
        message: `relayUrl must use wss:// (or loopback ws:// with allowLocalInsecureWs=true); got "${parsed.protocol}"`,
      });
      return;
    }
    if (parsed.protocol === "ws:") {
      if (!isLoopbackHostname(parsed.hostname)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["relayUrl"],
          message: `Cleartext ws:// relayUrl is forbidden for non-loopback host "${parsed.hostname}"; use wss://`,
        });
      } else if (!val.allowLocalInsecureWs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["relayUrl"],
          message:
            "Loopback ws:// relayUrl requires allowLocalInsecureWs=true; otherwise use wss://",
        });
      }
    }
  });
export type HubRelayConfig = z.infer<typeof HubRelayConfigSchema>;
export type HubRelayConfigInput = z.input<typeof HubRelayConfigSchema>;

export const RelayPeerStatusSchema = z.enum(["active", "revoked"]);
export type RelayPeerStatus = z.infer<typeof RelayPeerStatusSchema>;

export const RelayPeerRecordSchema = z.object({
  peerId: z.string().min(1),
  label: z.string().min(1).max(160),
  publicKeyPem: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-character lowercase SHA-256 hex"),
  scopes: z.array(ClientDeviceScopeSchema).min(1).default(["full"]),
  status: RelayPeerStatusSchema,
  pairedAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive().nullable(),
  revokedAt: z.number().int().positive().nullable(),
});
export type RelayPeerRecord = z.infer<typeof RelayPeerRecordSchema>;
export const RelayPeerSchema = RelayPeerRecordSchema;
export type RelayPeer = RelayPeerRecord;

export const PairRelayPeerInputSchema = z.object({
  peerId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/, "Invalid peerId format")
    .optional(),
  label: z.string().trim().min(1).max(160),
  publicKeyPem: z.string().trim().min(1),
  scopes: z.array(ClientDeviceScopeSchema).min(1).default(["full"]),
});
export type PairRelayPeerInput = z.infer<typeof PairRelayPeerInputSchema>;

export const UpdateRelayPeerInputSchema = z
  .object({
    label: z.string().trim().min(1).max(160).optional(),
    scopes: z.array(ClientDeviceScopeSchema).min(1).optional(),
  })
  .refine((val) => val.label !== undefined || val.scopes !== undefined, {
    message: "At least one of label or scopes must be provided",
  });
export type UpdateRelayPeerInput = z.infer<typeof UpdateRelayPeerInputSchema>;

export const CloudPortKindSchema = z.enum(["null", "e2ee_relay"]);
export type CloudPortKind = z.infer<typeof CloudPortKindSchema>;

export const CloudPortConnectionStateSchema = z.enum([
  "disabled",
  "disconnected",
  "connecting",
  "connected",
  "error",
]);
export type CloudPortConnectionState = z.infer<typeof CloudPortConnectionStateSchema>;

export const CloudPortStatusSchema = z.object({
  allowed: z.boolean(),
  enabled: z.boolean(),
  portKind: CloudPortKindSchema,
  state: CloudPortConnectionStateSchema,
  reason: z.string().optional(),
  relayUrl: z.string().nullable().optional(),
  roomId: z.string().nullable().optional(),
  hubFingerprint: z.string().nullable().optional(),
  hubPublicKeyPem: z.string().nullable().optional(),
  connectedPeerIds: z.array(z.string()).default([]),
  activePeerCount: z.number().int().nonnegative().default(0),
  totalPeerCount: z.number().int().nonnegative().default(0),
  lastError: z.string().nullable().optional(),
});
export type CloudPortStatus = z.infer<typeof CloudPortStatusSchema>;

export const RelayParticipantRoleSchema = z.enum(["hub", "peer"]);
export type RelayParticipantRoleProtocol = z.infer<typeof RelayParticipantRoleSchema>;

export const RelayHandshakeHelloSchema = z.object({
  type: z.literal("handshake_hello"),
  role: RelayParticipantRoleSchema,
  roomId: z.string().min(1).max(128),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-character lowercase SHA-256 hex"),
  expectedPeerFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/, "Expected 64-character lowercase SHA-256 hex"),
  ephemeralPublicKeyB64: z.string().min(1).max(256),
  nonceB64: z.string().min(1).max(256),
  signatureB64: z.string().min(1).max(256),
  /** Opt-in ephemeral pairing bootstrap flag (strictly boolean `true` when requesting pairing-only tunnel). */
  pairing: z.boolean().optional(),
  /** Self-presented Ed25519 SPKI PEM public key (required when `pairing === true`, bound to `fingerprint`). */
  publicKeyPem: z.string().min(1).max(4096).optional(),
});
export type RelayHandshakeHello = z.infer<typeof RelayHandshakeHelloSchema>;

export interface CloudPortEnvelope {
  type: string;
  id?: string;
  payload: unknown;
  timestamp: number;
}

export type PairingTunnelReplyFn = (envelope: CloudPortEnvelope) => Promise<boolean>;
export type PairingTunnelMessageHandler = (
  fingerprint: string,
  envelope: CloudPortEnvelope,
  reply: PairingTunnelReplyFn,
) => void | Promise<void>;

/**
 * Hexagonal Port interface for optional outbound E2EE blind-relay connectivity.
 *
 * Security invariant:
 * - On `work` profiles or `networkBoundary === "intranet_only"`, Hub MUST unconditionally bind
 *   `NullCloudPort` (zero sockets, zero outbound connections) and reject `relay.enabled === true`
 *   with `CLOUD_PORT_FORBIDDEN_BY_BOUNDARY`.
 */
export interface CloudPort {
  readonly kind: CloudPortKind;
  isEnabled(): boolean;
  getStatus(): CloudPortStatus;
  getBufferedAmount(): number;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendToPeer(peerId: string, envelope: CloudPortEnvelope): Promise<boolean>;
  disconnectPeer(peerId: string, reason?: string): void;
  onPeerMessage(handler: (peerId: string, envelope: CloudPortEnvelope) => void): () => void;
  onPeerTunnelReset(handler: (peerId: string, reason: string) => void): () => void;
  onPeerUndeliverable?(handler: (peerId: string, reason: string) => void): () => void;
  onPairingMessage?(handler: PairingTunnelMessageHandler): () => void;
}
