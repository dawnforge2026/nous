import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { WebSocket, type ClientOptions } from "ws";
import {
  isLoopbackHostname,
  RELAY_TUNNEL_ACCEPT_ENCODING_HEADER,
  type CloudPort,
  type CloudPortConnectionState,
  type CloudPortEnvelope,
  type CloudPortStatus,
  type RelayPeerRecord,
  type UiWsEphemeralMode,
} from "@nous/protocol";
import {
  computePublicKeyFingerprint,
  createSignedHandshakeHello,
  deriveSessionKeys,
  E2eeSessionCipher,
  signRelayRegistration,
  verifySignedHandshakeHello,
  type EncryptedRelayFrame,
  type HandshakeHelloMessage,
  type IdentityKeyPair,
  type LocalHandshakeState,
} from "./crypto.js";
import { createHttpConnectProxyAgent } from "./proxy-agent.js";

export interface NullCloudPortOptions {
  allowed: boolean;
  reason?: string;
  getPeerCounts?: () => { activePeerCount: number; totalPeerCount: number };
}

/**
 * Zero-network hexagonal `CloudPort` implementation.
 * Unconditionally bound when `profile === "work"` without dual opt-in, `networkBoundary === "intranet_only"`,
 * or when E2EE relay is disabled on a non-work profile.
 */
export class NullCloudPort implements CloudPort {
  public readonly kind = "null" as const;

  constructor(private readonly opts: NullCloudPortOptions) {}

  public isEnabled(): boolean {
    return false;
  }

  public getStatus(): CloudPortStatus {
    const counts = this.opts.getPeerCounts?.() ?? { activePeerCount: 0, totalPeerCount: 0 };
    return {
      allowed: this.opts.allowed,
      enabled: false,
      portKind: "null",
      state: "disabled",
      ...(this.opts.reason ? { reason: this.opts.reason } : {}),
      relayUrl: null,
      roomId: null,
      hubFingerprint: null,
      hubPublicKeyPem: null,
      connectedPeerIds: [],
      activePeerCount: counts.activePeerCount,
      totalPeerCount: counts.totalPeerCount,
      lastError: null,
    };
  }

  public async start(): Promise<void> {
    // Intentionally zero-op: never creates sockets or timers
  }

  public async stop(): Promise<void> {
    // Intentionally zero-op
  }

  public async sendToPeer(_peerId: string, _envelope: CloudPortEnvelope): Promise<boolean> {
    return false;
  }

  public disconnectPeer(_peerId: string, _reason?: string): void {
    // Intentionally zero-op
  }

  public onPeerMessage(
    _handler: (peerId: string, envelope: CloudPortEnvelope) => void,
  ): () => void {
    return () => {};
  }

  public onPeerTunnelReset(_handler: (peerId: string, reason: string) => void): () => void {
    return () => {};
  }

  public getBufferedAmount(): number {
    return 0;
  }
}

function assertRelayUrlTransportAllowed(
  relayUrl: string,
  allowLocalInsecureWs: boolean,
): "ws:" | "wss:" {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "wss:") return "wss:";
  if (parsed.protocol === "ws:") {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error(
        `RELAY_INSECURE_TRANSPORT: Non-loopback ws:// relayUrl "${relayUrl}" is forbidden; use wss://`,
      );
    }
    if (!allowLocalInsecureWs) {
      throw new Error(
        `RELAY_INSECURE_TRANSPORT: Loopback ws:// relayUrl "${relayUrl}" requires allowLocalInsecureWs=true`,
      );
    }
    return "ws:";
  }
  throw new Error(`RELAY_INVALID_URL: Unsupported relay protocol "${parsed.protocol}"`);
}

function buildWsClientOptions(
  targetProtocol: "ws:" | "wss:",
  proxyUrl?: string,
  rejectUnauthorized?: boolean,
): ClientOptions | undefined {
  const opts: ClientOptions = {};
  if (proxyUrl?.trim()) {
    opts.agent = createHttpConnectProxyAgent(proxyUrl.trim(), targetProtocol, {
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    });
  }
  if (rejectUnauthorized !== undefined) {
    opts.rejectUnauthorized = rejectUnauthorized;
  }
  return Object.keys(opts).length > 0 ? opts : undefined;
}

export interface E2eeRelayCloudPortOptions {
  relayUrl: string;
  identity: IdentityKeyPair;
  roomId?: string;
  allowLocalInsecureWs?: boolean;
  /** Optional outbound HTTP CONNECT proxy URL (e.g. `http://127.0.0.1:7897`). */
  proxyUrl?: string;
  /** Optional TLS verification toggle (defaults to `true`; override only in self-signed local TLS tests). */
  rejectUnauthorized?: boolean;
  reconnectIntervalMs?: number;
  /** Periodic relay `{ type: "ping" }` keepalive interval in ms (default 20_000; 0 disables). */
  keepaliveIntervalMs?: number;
  /** Registration handshake timeout in ms (default 15_000). */
  handshakeTimeoutMs?: number;
  /** Terminate and reconnect after this many consecutive missed pongs (default 2). */
  maxMissedPongs?: number;
  /** Live lookup by peerId OR SHA-256 fingerprint (must reflect revocations immediately). */
  resolvePeer: (peerIdOrFingerprint: string) => RelayPeerRecord | null;
  listPeers: () => RelayPeerRecord[];
  onPeerSeen?: (peerId: string, now: number) => void;
  onSecurityRejection?: (info: { from: string; reason: string }) => void;
}

interface ActivePeerTunnel {
  peerId: string;
  fingerprint: string;
  cipher: E2eeSessionCipher;
  pendingCipher?: E2eeSessionCipher;
}

export const DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS = 20_000;
export const DEFAULT_RELAY_MAX_DECOMPRESSED_HTTP_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const MAX_SEEN_HANDSHAKE_NONCES = 2048;

/**
 * Self-hosted Zero-Knowledge E2EE `CloudPort` implementation for allowed Hubs.
 * - Connects outbound to a blind WebSocket relay (optionally via HTTP CONNECT proxy)
 * - Authenticates registration via Ed25519 challenge-response (`nous-relay-reg-v1`)
 * - Authenticates remote peers via Ed25519 signatures over ephemeral X25519 ECDH handshakes
 * - Encrypts/decrypts all envelopes with HKDF-SHA256 + AES-256-GCM + strict monotonic sequence numbers
 * - Enforces immediate peer revocation on both handshake and active tunnels
 */
export class E2eeRelayCloudPort implements CloudPort {
  public readonly kind = "e2ee_relay" as const;

  private readonly relayUrl: string;
  private readonly targetProtocol: "ws:" | "wss:";
  private readonly proxyUrl?: string;
  private readonly rejectUnauthorized?: boolean;
  private readonly identity: IdentityKeyPair;
  private readonly roomId: string;
  private readonly reconnectIntervalMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxMissedPongs: number;
  private readonly resolvePeer: E2eeRelayCloudPortOptions["resolvePeer"];
  private readonly listPeers: E2eeRelayCloudPortOptions["listPeers"];
  private readonly onPeerSeen?: E2eeRelayCloudPortOptions["onPeerSeen"];
  private readonly onSecurityRejection?: E2eeRelayCloudPortOptions["onSecurityRejection"];

  private ws: WebSocket | null = null;
  private state: CloudPortConnectionState = "disconnected";
  private lastError: string | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private missedPongs = 0;

  private readonly tunnelsByPeerId = new Map<string, ActivePeerTunnel>();
  private readonly peerIdByFingerprint = new Map<string, string>();
  private readonly seenHandshakeNonces = new Set<string>();
  private readonly messageHandlers = new Set<
    (peerId: string, envelope: CloudPortEnvelope) => void
  >();
  private readonly tunnelResetHandlers = new Set<(peerId: string, reason: string) => void>();

  constructor(opts: E2eeRelayCloudPortOptions) {
    this.targetProtocol = assertRelayUrlTransportAllowed(
      opts.relayUrl,
      Boolean(opts.allowLocalInsecureWs),
    );
    this.relayUrl = opts.relayUrl;
    this.proxyUrl = opts.proxyUrl?.trim() || undefined;
    this.rejectUnauthorized = opts.rejectUnauthorized;
    this.identity = opts.identity;
    this.roomId = opts.roomId?.trim() || opts.identity.fingerprint;
    this.reconnectIntervalMs = Math.max(200, opts.reconnectIntervalMs ?? 3_000);
    this.keepaliveIntervalMs =
      opts.keepaliveIntervalMs !== undefined
        ? Math.max(0, Math.trunc(opts.keepaliveIntervalMs))
        : DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS;
    this.handshakeTimeoutMs = Math.max(
      100,
      Math.trunc(opts.handshakeTimeoutMs ?? DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS),
    );
    this.maxMissedPongs = Math.max(1, Math.trunc(opts.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS));
    this.resolvePeer = opts.resolvePeer;
    this.listPeers = opts.listPeers;
    this.onPeerSeen = opts.onPeerSeen;
    this.onSecurityRejection = opts.onSecurityRejection;
  }

  public isEnabled(): boolean {
    return true;
  }

  public getStatus(): CloudPortStatus {
    const peers = this.listPeers();
    const activePeerCount = peers.filter((p) => p.status === "active").length;
    return {
      allowed: true,
      enabled: true,
      portKind: "e2ee_relay",
      state: this.state,
      relayUrl: this.relayUrl,
      roomId: this.roomId,
      hubFingerprint: this.identity.fingerprint,
      hubPublicKeyPem: this.identity.publicKeyPem,
      connectedPeerIds: [...this.tunnelsByPeerId.keys()],
      activePeerCount,
      totalPeerCount: peers.length,
      lastError: this.lastError,
    };
  }

  public async start(): Promise<void> {
    this.stopped = false;
    try {
      await this.connectOnce();
    } catch (err) {
      if (!this.stopped) {
        this.scheduleReconnect();
      }
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.stopKeepalive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearAllTunnels("HUB_STOPPING");
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      await new Promise<void>((resolveClose) => {
        if (sock.readyState === WebSocket.CLOSED) {
          resolveClose();
          return;
        }
        const timer = setTimeout(() => resolveClose(), 500);
        timer.unref?.();
        sock.once("close", () => {
          clearTimeout(timer);
          resolveClose();
        });
        try {
          sock.close(1000, "HUB_STOPPING");
        } catch {
          clearTimeout(timer);
          resolveClose();
        }
      });
    }
    this.state = "disconnected";
  }

  public async sendToPeer(peerId: string, envelope: CloudPortEnvelope): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const peer = this.resolvePeer(peerId);
    if (!peer || peer.status !== "active") {
      this.disconnectPeer(peerId, "PEER_REVOKED");
      return false;
    }
    const tunnel = this.tunnelsByPeerId.get(peer.peerId);
    if (!tunnel) return false;
    const encrypted = tunnel.cipher.encryptEnvelope(envelope);
    this.ws.send(
      JSON.stringify({
        type: "forward",
        to: tunnel.fingerprint,
        data: encrypted,
      }),
    );
    return true;
  }

  public disconnectPeer(peerId: string, reason = "PEER_REVOKED"): void {
    const tunnel = this.tunnelsByPeerId.get(peerId);
    if (!tunnel) return;
    this.tunnelsByPeerId.delete(peerId);
    this.peerIdByFingerprint.delete(tunnel.fingerprint);
    tunnel.cipher.destroy();
    tunnel.pendingCipher?.destroy();
    this.emitPeerTunnelReset(peerId, reason);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "forward",
          to: tunnel.fingerprint,
          data: { type: "peer_disconnected", reason },
        }),
      );
    }
  }

  public onPeerMessage(
    handler: (peerId: string, envelope: CloudPortEnvelope) => void,
  ): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  public onPeerTunnelReset(handler: (peerId: string, reason: string) => void): () => void {
    this.tunnelResetHandlers.add(handler);
    return () => {
      this.tunnelResetHandlers.delete(handler);
    };
  }

  public getBufferedAmount(): number {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return 0;
    return this.ws.bufferedAmount;
  }

  private emitPeerTunnelReset(peerId: string, reason: string): void {
    for (const handler of this.tunnelResetHandlers) {
      try {
        handler(peerId, reason);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private startKeepalive(ws: WebSocket): void {
    this.stopKeepalive();
    this.missedPongs = 0;
    if (this.keepaliveIntervalMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPongs >= this.maxMissedPongs) {
        this.lastError = "RELAY_KEEPALIVE_TIMEOUT";
        this.stopKeepalive();
        try {
          ws.terminate();
        } catch {
          // Best-effort terminate on half-open socket
        }
        return;
      }
      this.missedPongs += 1;
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {
        // Best-effort keepalive
      }
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private stopKeepalive(): void {
    this.missedPongs = 0;
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private clearAllTunnels(reason = "RELAY_SOCKET_CLOSED"): void {
    const activePeerIds = [...this.tunnelsByPeerId.keys()];
    for (const tunnel of this.tunnelsByPeerId.values()) {
      tunnel.cipher.destroy();
      tunnel.pendingCipher?.destroy();
    }
    this.tunnelsByPeerId.clear();
    this.peerIdByFingerprint.clear();
    for (const peerId of activePeerIds) {
      this.emitPeerTunnelReset(peerId, reason);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.connectOnce().catch(() => {
        this.scheduleReconnect();
      });
    }, this.reconnectIntervalMs);
    this.reconnectTimer.unref?.();
  }

  private connectOnce(): Promise<void> {
    return new Promise<void>((resolveReady, rejectReady) => {
      if (this.stopped) {
        resolveReady();
        return;
      }
      this.state = "connecting";
      const wsOpts = buildWsClientOptions(
        this.targetProtocol,
        this.proxyUrl,
        this.rejectUnauthorized,
      );
      let ws: WebSocket;
      try {
        ws = wsOpts ? new WebSocket(this.relayUrl, wsOpts) : new WebSocket(this.relayUrl);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.state = "error";
        this.lastError = error.message;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
        rejectReady(error);
        return;
      }
      this.ws = ws;
      let settled = false;

      const handshakeTimer = setTimeout(() => {
        if (!settled) {
          if (this.ws === ws) {
            this.state = "error";
            this.lastError = "RELAY_HANDSHAKE_TIMEOUT";
          }
          finishErr(new Error("RELAY_HANDSHAKE_TIMEOUT"));
          try {
            ws.terminate();
          } catch {
            // Best effort
          }
        }
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref?.();

      const finishOk = () => {
        if (!settled) {
          settled = true;
          clearTimeout(handshakeTimer);
          resolveReady();
        }
      };
      const finishErr = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(handshakeTimer);
          rejectReady(err);
        }
      };

      ws.on("pong", () => {
        if (this.ws === ws) {
          this.missedPongs = 0;
        }
      });

      // Attach message listener immediately to never miss server's immediate `challenge` frame
      ws.on("message", (raw) => {
        if (this.ws !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
          const signatureB64 = signRelayRegistration({
            identity: this.identity,
            role: "hub",
            roomId: this.roomId,
            clientId: this.identity.fingerprint,
            nonceB64: msg.nonceB64,
          });
          ws.send(
            JSON.stringify({
              type: "register",
              roomId: this.roomId,
              role: "hub",
              clientId: this.identity.fingerprint,
              publicKeyPem: this.identity.publicKeyPem,
              signatureB64,
            }),
          );
          return;
        }

        if (msg.type === "pong") {
          this.missedPongs = 0;
          return;
        }

        if (msg.type === "registered") {
          this.state = "connected";
          this.lastError = null;
          this.startKeepalive(ws);
          finishOk();
          return;
        }

        if (msg.type === "error") {
          const code = String(msg.code ?? "RELAY_ERROR");
          this.lastError = code;
          if (!settled) {
            this.state = "error";
            finishErr(new Error(`Blind relay rejected registration: ${code}`));
          }
          return;
        }

        if (msg.type === "forward") {
          const from = typeof msg.from === "string" ? msg.from : "";
          this.handleForwardedFromPeer(from, msg.data);
        }
      });

      ws.on("error", (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        finishErr(error);
        if (this.ws !== ws) return;
        this.state = "error";
        this.lastError = error.message;
      });

      ws.on("close", () => {
        if (!settled) {
          finishErr(new Error("Relay connection closed before registration completed"));
        }
        if (this.ws !== ws) return;
        this.ws = null;
        this.stopKeepalive();
        this.clearAllTunnels("RELAY_SOCKET_CLOSED");
        if (!this.stopped) {
          this.state = "disconnected";
          this.scheduleReconnect();
        }
      });
    });
  }

  private rejectPeerFrame(from: string, reason: string): void {
    this.onSecurityRejection?.({ from, reason });
    if (this.ws && this.ws.readyState === WebSocket.OPEN && from) {
      this.ws.send(
        JSON.stringify({
          type: "forward",
          to: from,
          data: { type: "handshake_reject", reason },
        }),
      );
    }
  }

  private recordSeenHandshakeNonce(key: string): boolean {
    if (this.seenHandshakeNonces.has(key)) {
      return false;
    }
    this.seenHandshakeNonces.add(key);
    if (this.seenHandshakeNonces.size > MAX_SEEN_HANDSHAKE_NONCES) {
      const oldest = this.seenHandshakeNonces.values().next().value;
      if (oldest !== undefined) {
        this.seenHandshakeNonces.delete(oldest);
      }
    }
    return true;
  }

  private handleForwardedFromPeer(from: string, rawData: unknown): void {
    if (!rawData || typeof rawData !== "object") return;
    const data = rawData as Record<string, unknown>;

    if (data.type === "handshake_hello") {
      const peerHello = data as unknown as HandshakeHelloMessage;
      // Cryptographically bind relay `from` header to the signed hello's fingerprint
      if (!from || from !== peerHello.fingerprint) {
        this.rejectPeerFrame(from, "SENDER_FINGERPRINT_MISMATCH");
        return;
      }
      const peer = this.resolvePeer(peerHello.fingerprint);
      if (!peer) {
        this.rejectPeerFrame(from, "PEER_NOT_PAIRED");
        return;
      }
      if (peer.status !== "active") {
        this.disconnectPeer(peer.peerId, "PEER_REVOKED");
        this.rejectPeerFrame(from, "PEER_REVOKED");
        return;
      }

      const nonceKey = `${peerHello.fingerprint}:${peerHello.nonceB64}`;
      if (this.seenHandshakeNonces.has(nonceKey)) {
        this.rejectPeerFrame(from, "HANDSHAKE_NONCE_REPLAY");
        return;
      }

      const verified = verifySignedHandshakeHello({
        hello: peerHello,
        expectedRole: "peer",
        expectedRoomId: this.roomId,
        expectedLocalFingerprint: this.identity.fingerprint,
        remoteIdentityPublicKeyPem: peer.publicKeyPem,
      });
      if (!verified.ok) {
        this.rejectPeerFrame(from, verified.reason);
        return;
      }

      // Record nonce ONLY after Ed25519 signature verification passes
      this.recordSeenHandshakeNonce(nonceKey);

      const hubHandshake = createSignedHandshakeHello({
        identity: this.identity,
        role: "hub",
        roomId: this.roomId,
        expectedPeerFingerprint: peer.fingerprint,
      });

      const keys = deriveSessionKeys({
        localRole: "hub",
        roomId: this.roomId,
        hubHello: hubHandshake.hello,
        peerHello,
        localEphemeralPrivateKey: hubHandshake.ephemeralPrivateKey,
        remoteEphemeralPublicKey: verified.remoteEphemeralPublicKey,
      });

      const newCipher = new E2eeSessionCipher(keys);
      const prev = this.tunnelsByPeerId.get(peer.peerId);
      if (prev) {
        // Hold newly derived cipher as `pendingCipher` without destroying the live active cipher
        // until the peer proves key possession with a valid authenticated `cipher` frame (`seq === 1`).
        prev.pendingCipher?.destroy();
        prev.pendingCipher = newCipher;
      } else {
        this.tunnelsByPeerId.set(peer.peerId, {
          peerId: peer.peerId,
          fingerprint: peer.fingerprint,
          cipher: newCipher,
        });
      }
      this.peerIdByFingerprint.set(peer.fingerprint, peer.peerId);
      this.onPeerSeen?.(peer.peerId, Date.now());

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: "forward",
            to: from,
            data: hubHandshake.hello,
          }),
        );
      }
      return;
    }

    if (data.type === "cipher") {
      const mappedPeerId = this.peerIdByFingerprint.get(from);
      if (!mappedPeerId) {
        this.rejectPeerFrame(from, "NO_ACTIVE_SESSION");
        return;
      }
      const peer = this.resolvePeer(mappedPeerId);
      if (!peer || peer.status !== "active") {
        this.disconnectPeer(mappedPeerId, "PEER_REVOKED");
        this.rejectPeerFrame(from, "PEER_REVOKED");
        return;
      }
      const tunnel = this.tunnelsByPeerId.get(mappedPeerId);
      if (!tunnel) {
        this.rejectPeerFrame(from, "NO_ACTIVE_SESSION");
        return;
      }

      const frame = data as unknown as EncryptedRelayFrame;
      let envelope: CloudPortEnvelope;
      let promotedPending = false;
      try {
        if (
          tunnel.pendingCipher &&
          frame.sessionId === tunnel.pendingCipher.sessionId &&
          frame.seq === 1
        ) {
          envelope = tunnel.pendingCipher.decryptEnvelope(frame);
          // Authenticated `seq === 1` decrypted validly: promote pendingCipher and destroy old active cipher
          const oldCipher = tunnel.cipher;
          tunnel.cipher = tunnel.pendingCipher;
          tunnel.pendingCipher = undefined;
          oldCipher.destroy();
          promotedPending = true;
        } else {
          envelope = tunnel.cipher.decryptEnvelope(frame);
        }
      } catch (err) {
        this.onSecurityRejection?.({
          from,
          reason: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (promotedPending) {
        this.emitPeerTunnelReset(peer.peerId, "PEER_REHANDSHAKE");
      }

      this.onPeerSeen?.(peer.peerId, Date.now());
      for (const handler of this.messageHandlers) {
        try {
          handler(peer.peerId, envelope);
        } catch {
          // Isolate subscriber errors
        }
      }
    }
  }
}

export interface E2eeRelayPeerClientOptions {
  relayUrl: string;
  peerIdentity: IdentityKeyPair;
  hubPublicKeyPem: string;
  roomId?: string;
  allowLocalInsecureWs?: boolean;
  /** Optional outbound HTTP CONNECT proxy URL (e.g. `http://127.0.0.1:7897`). */
  proxyUrl?: string;
  /** Optional TLS verification toggle (defaults to `true`; override only in self-signed local TLS tests). */
  rejectUnauthorized?: boolean;
  handshakeTimeoutMs?: number;
  /** Periodic relay `{ type: "ping" }` keepalive interval in ms (default 20_000; 0 disables). */
  keepaliveIntervalMs?: number;
  /** Maximum allowed decompressed HTTP tunnel response body in bytes (default 16 MiB). */
  maxDecompressedHttpBytes?: number;
}

export interface RelayTunnelHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text(): string;
  json<T = unknown>(): T;
}

export interface RelayVirtualWsChannel {
  readonly channelId: string;
  send(data: string | Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: string) => void): () => void;
  onClose(handler: (info: { code?: number; reason?: string }) => void): () => void;
}

export interface RelayBlobUploadResult {
  uploadId: string;
  artifact: {
    id: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
    sessionId?: string | null;
    createdAt: number;
  };
  token: string;
  downloadUrl: string;
  relativeDownloadPath?: string;
}

interface PendingHttpRequest {
  status: number;
  headers: Record<string, string>;
  bodyEncoding?: string;
  chunked: boolean;
  expectedTotalBytes?: number;
  expectedTotalChunks?: number;
  chunks: Map<number, Buffer>;
  timer: NodeJS.Timeout;
  resolve: (res: RelayTunnelHttpResponse) => void;
  reject: (err: Error) => void;
}

interface PendingVirtualWsOpen {
  timer: NodeJS.Timeout;
  resolve: (channel: RelayVirtualWsChannel) => void;
  reject: (err: Error) => void;
}

interface ActiveVirtualWsState {
  channelId: string;
  closed: boolean;
  bufferedMessages: string[];
  messageHandlers: Set<(data: string) => void>;
  closeHandlers: Set<(info: { code?: number; reason?: string }) => void>;
}

interface PendingBlobUpload {
  timer: NodeJS.Timeout;
  resolve: (res: RelayBlobUploadResult) => void;
  reject: (err: Error) => void;
}

interface PendingTunnelPing {
  sentAt: number;
  timer: NodeJS.Timeout;
  resolve: (res: { rttMs: number; serverTimestamp: number }) => void;
  reject: (err: Error) => void;
}

const DEFAULT_BLOB_CHUNK_BYTES = 256 * 1024; // 256 KiB

/**
 * Remote peer E2EE client that connects through a blind relay, performs the Ed25519-authenticated
 * ephemeral X25519 handshake with a pinned Hub public key, and multiplexes HTTP, virtual `/ws/ui`,
 * chunked blob uploads, and liveness pings over AES-256-GCM encrypted envelopes.
 */
export class E2eeRelayPeerClient {
  private readonly relayUrl: string;
  private readonly targetProtocol: "ws:" | "wss:";
  private readonly proxyUrl?: string;
  private readonly rejectUnauthorized?: boolean;
  private readonly peerIdentity: IdentityKeyPair;
  private readonly hubPublicKeyPem: string;
  private readonly hubFingerprint: string;
  private readonly roomId: string;
  private readonly handshakeTimeoutMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly maxDecompressedHttpBytes: number;
  private readonly maxMissedPongs = DEFAULT_MAX_MISSED_PONGS;

  private ws: WebSocket | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private missedPongs = 0;
  private cipher: E2eeSessionCipher | null = null;
  private pendingHandshake: LocalHandshakeState | null = null;
  private readonly messageHandlers = new Set<(envelope: CloudPortEnvelope) => void>();
  private readonly disconnectHandlers = new Set<(reason: string) => void>();

  private readonly pendingHttp = new Map<string, PendingHttpRequest>();
  private readonly pendingWsOpens = new Map<string, PendingVirtualWsOpen>();
  private readonly activeVirtualWs = new Map<string, ActiveVirtualWsState>();
  private readonly pendingBlobs = new Map<string, PendingBlobUpload>();
  private readonly pendingPings = new Map<string, PendingTunnelPing>();

  constructor(opts: E2eeRelayPeerClientOptions) {
    this.targetProtocol = assertRelayUrlTransportAllowed(
      opts.relayUrl,
      Boolean(opts.allowLocalInsecureWs),
    );
    this.relayUrl = opts.relayUrl;
    this.proxyUrl = opts.proxyUrl?.trim() || undefined;
    this.rejectUnauthorized = opts.rejectUnauthorized;
    this.peerIdentity = opts.peerIdentity;
    this.hubPublicKeyPem = opts.hubPublicKeyPem;
    this.hubFingerprint = computePublicKeyFingerprint(opts.hubPublicKeyPem);
    this.roomId = opts.roomId?.trim() || this.hubFingerprint;
    this.handshakeTimeoutMs = Math.max(500, opts.handshakeTimeoutMs ?? 5_000);
    this.keepaliveIntervalMs =
      opts.keepaliveIntervalMs !== undefined
        ? Math.max(0, Math.trunc(opts.keepaliveIntervalMs))
        : DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS;
    this.maxDecompressedHttpBytes = Math.max(
      1,
      Math.trunc(opts.maxDecompressedHttpBytes ?? DEFAULT_RELAY_MAX_DECOMPRESSED_HTTP_BYTES),
    );
  }

  private startKeepalive(ws: WebSocket): void {
    this.stopKeepalive();
    this.missedPongs = 0;
    if (this.keepaliveIntervalMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPongs >= this.maxMissedPongs) {
        this.stopKeepalive();
        this.failAllPendingRequests("RELAY_KEEPALIVE_TIMEOUT");
        try {
          ws.terminate();
        } catch {
          // Best-effort terminate on half-open socket
        }
        return;
      }
      this.missedPongs += 1;
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {
        // Best-effort keepalive
      }
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private stopKeepalive(): void {
    this.missedPongs = 0;
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  public get activeCipher(): E2eeSessionCipher | null {
    return this.cipher;
  }

  public onMessage(handler: (envelope: CloudPortEnvelope) => void): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  public onDisconnected(handler: (reason: string) => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }

  public connect(): Promise<{ sessionId: string }> {
    return new Promise<{ sessionId: string }>((resolveReady, rejectReady) => {
      const wsOpts = buildWsClientOptions(
        this.targetProtocol,
        this.proxyUrl,
        this.rejectUnauthorized,
      );
      const ws = wsOpts ? new WebSocket(this.relayUrl, wsOpts) : new WebSocket(this.relayUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // Best effort
          }
          rejectReady(new Error("E2EE_HANDSHAKE_TIMEOUT"));
        }
      }, this.handshakeTimeoutMs);
      timer.unref?.();

      const finishOk = (sessionId: string) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolveReady({ sessionId });
        }
      };
      const finishErr = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectReady(err);
        }
      };

      // Attach message listener immediately to never miss server's immediate `challenge` frame
      ws.on("message", (raw) => {
        if (this.ws !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
          const signatureB64 = signRelayRegistration({
            identity: this.peerIdentity,
            role: "peer",
            roomId: this.roomId,
            clientId: this.peerIdentity.fingerprint,
            nonceB64: msg.nonceB64,
          });
          ws.send(
            JSON.stringify({
              type: "register",
              roomId: this.roomId,
              role: "peer",
              clientId: this.peerIdentity.fingerprint,
              publicKeyPem: this.peerIdentity.publicKeyPem,
              signatureB64,
            }),
          );
          return;
        }

        if (msg.type === "error") {
          finishErr(new Error(`RELAY_ERROR:${String(msg.code ?? "UNKNOWN")}`));
          return;
        }

        if (msg.type === "pong") {
          this.missedPongs = 0;
          return;
        }

        if (msg.type === "registered") {
          this.startKeepalive(ws);
          const localHs = createSignedHandshakeHello({
            identity: this.peerIdentity,
            role: "peer",
            roomId: this.roomId,
            expectedPeerFingerprint: this.hubFingerprint,
          });
          this.pendingHandshake = localHs;
          ws.send(
            JSON.stringify({
              type: "forward",
              to: this.hubFingerprint,
              data: localHs.hello,
            }),
          );
          return;
        }

        if (msg.type === "undeliverable") {
          const reason = `RELAY_UNDELIVERABLE:${String(msg.reason ?? "UNKNOWN")}`;
          if (!settled) {
            finishErr(new Error(reason));
          } else {
            this.failAllPendingRequests(reason);
          }
          return;
        }

        if (msg.type !== "forward" || !msg.data || typeof msg.data !== "object") {
          return;
        }
        const data = msg.data as Record<string, unknown>;

        if (data.type === "handshake_reject") {
          finishErr(new Error(`HANDSHAKE_REJECTED:${String(data.reason ?? "UNKNOWN")}`));
          return;
        }

        if (data.type === "peer_disconnected") {
          const reason = String(data.reason ?? "DISCONNECTED");
          this.cipher?.destroy();
          this.cipher = null;
          this.failAllPendingRequests(reason);
          for (const h of this.disconnectHandlers) {
            try {
              h(reason);
            } catch {
              // Isolate handler errors
            }
          }
          return;
        }

        if (data.type === "handshake_hello" && this.pendingHandshake) {
          const hubHello = data as unknown as HandshakeHelloMessage;
          const verified = verifySignedHandshakeHello({
            hello: hubHello,
            expectedRole: "hub",
            expectedRoomId: this.roomId,
            expectedLocalFingerprint: this.peerIdentity.fingerprint,
            remoteIdentityPublicKeyPem: this.hubPublicKeyPem,
          });
          if (!verified.ok) {
            finishErr(new Error(`HUB_HANDSHAKE_INVALID:${verified.reason}`));
            return;
          }

          const keys = deriveSessionKeys({
            localRole: "peer",
            roomId: this.roomId,
            hubHello,
            peerHello: this.pendingHandshake.hello,
            localEphemeralPrivateKey: this.pendingHandshake.ephemeralPrivateKey,
            remoteEphemeralPublicKey: verified.remoteEphemeralPublicKey,
          });
          this.pendingHandshake = null;
          this.cipher?.destroy();
          this.cipher = new E2eeSessionCipher(keys);
          finishOk(this.cipher.sessionId);
          return;
        }

        if (data.type === "cipher" && this.cipher) {
          try {
            const envelope = this.cipher.decryptEnvelope(data as unknown as EncryptedRelayFrame);
            this.handleTunnelEnvelope(envelope);
            for (const h of this.messageHandlers) {
              try {
                h(envelope);
              } catch {
                // Isolate handler errors
              }
            }
          } catch {
            // Drop invalid/tampered/replayed frame silently on client side
          }
        }
      });

      ws.on("error", (err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
        if (this.ws !== ws) return;
      });
      ws.on("close", () => {
        finishErr(new Error("RELAY_SOCKET_CLOSED"));
        if (this.ws !== ws) return;
        this.ws = null;
        this.stopKeepalive();
        this.failAllPendingRequests("RELAY_SOCKET_CLOSED");
      });
    });
  }

  public sendEnvelope(envelope: CloudPortEnvelope): EncryptedRelayFrame {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.cipher) {
      throw new Error("E2EE_PEER_NOT_CONNECTED");
    }
    const frame = this.cipher.encryptEnvelope(envelope);
    this.ws.send(
      JSON.stringify({
        type: "forward",
        to: this.hubFingerprint,
        data: frame,
      }),
    );
    return frame;
  }

  public pingTunnel(timeoutMs = 5_000): Promise<{ rttMs: number; serverTimestamp: number }> {
    const id = `ping_${randomUUID().slice(0, 12)}`;
    const sentAt = Date.now();
    return new Promise((resolvePing, rejectPing) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        rejectPing(new Error("TUNNEL_PING_TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();
      this.pendingPings.set(id, { sentAt, timer, resolve: resolvePing, reject: rejectPing });
      try {
        this.sendEnvelope({
          type: "tunnel_ping",
          id,
          payload: { timestamp: sentAt },
          timestamp: sentAt,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingPings.delete(id);
        rejectPing(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public requestHttp(
    method: string,
    path: string,
    opts: {
      headers?: Record<string, string>;
      body?: string | Buffer | Uint8Array;
      timeoutMs?: number;
    } = {},
  ): Promise<RelayTunnelHttpResponse> {
    const id = `http_${randomUUID().slice(0, 12)}`;
    const timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : typeof opts.body === "string"
          ? Buffer.from(opts.body, "utf8")
          : Buffer.from(opts.body);

    return new Promise<RelayTunnelHttpResponse>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pendingHttp.delete(id);
        rejectReq(new Error(`TUNNEL_HTTP_TIMEOUT: ${method} ${path}`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingHttp.set(id, {
        status: 0,
        headers: {},
        chunked: false,
        chunks: new Map(),
        timer,
        resolve: resolveReq,
        reject: rejectReq,
      });

      try {
        const outboundHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
        const hasAcceptEncoding = Object.keys(outboundHeaders).some(
          (k) => k.toLowerCase() === RELAY_TUNNEL_ACCEPT_ENCODING_HEADER,
        );
        if (!hasAcceptEncoding) {
          outboundHeaders[RELAY_TUNNEL_ACCEPT_ENCODING_HEADER] = "gzip";
        }
        this.sendEnvelope({
          type: "http_req",
          id,
          payload: {
            method: method.toUpperCase(),
            path,
            headers: outboundHeaders,
            ...(bodyBuf ? { bodyB64: bodyBuf.toString("base64") } : {}),
          },
          timestamp: Date.now(),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingHttp.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async openVirtualWs(
    path: string,
    opts: {
      subscribe?: { activeSessionId?: string | null; ephemeralMode?: UiWsEphemeralMode };
      onMessage?: (data: string) => void;
      onClose?: (info: { code?: number; reason?: string }) => void;
      timeoutMs?: number;
    } = {},
  ): Promise<RelayVirtualWsChannel> {
    const channelId = `vws_${randomUUID().slice(0, 12)}`;
    const timeoutMs = Math.max(500, opts.timeoutMs ?? 10_000);

    const state: ActiveVirtualWsState = {
      channelId,
      closed: false,
      bufferedMessages: [],
      messageHandlers: new Set(opts.onMessage ? [opts.onMessage] : []),
      closeHandlers: new Set(opts.onClose ? [opts.onClose] : []),
    };
    this.activeVirtualWs.set(channelId, state);

    const channel: RelayVirtualWsChannel = {
      channelId,
      send: (data) => {
        if (state.closed) {
          throw new Error("VIRTUAL_WS_CLOSED");
        }
        const serialized = typeof data === "string" ? data : JSON.stringify(data);
        this.sendEnvelope({
          type: "ws_frame",
          id: channelId,
          payload: { data: serialized },
          timestamp: Date.now(),
        });
      },
      close: (code = 1000, reason = "CLIENT_CLOSED") => {
        if (state.closed) return;
        state.closed = true;
        this.activeVirtualWs.delete(channelId);
        try {
          this.sendEnvelope({
            type: "ws_close",
            id: channelId,
            payload: { code, reason },
            timestamp: Date.now(),
          });
        } catch {
          // Best effort
        }
        for (const h of state.closeHandlers) {
          try {
            h({ code, reason });
          } catch {
            // Isolate
          }
        }
      },
      onMessage: (handler) => {
        state.messageHandlers.add(handler);
        if (state.bufferedMessages.length > 0) {
          const queued = state.bufferedMessages.splice(0);
          for (const msg of queued) {
            try {
              handler(msg);
            } catch {
              // Isolate handler errors
            }
          }
        }
        return () => {
          state.messageHandlers.delete(handler);
        };
      },
      onClose: (handler) => {
        state.closeHandlers.add(handler);
        return () => {
          state.closeHandlers.delete(handler);
        };
      },
    };

    await new Promise<RelayVirtualWsChannel>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        this.pendingWsOpens.delete(channelId);
        this.activeVirtualWs.delete(channelId);
        rejectOpen(new Error(`VIRTUAL_WS_OPEN_TIMEOUT: ${path}`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingWsOpens.set(channelId, {
        timer,
        resolve: resolveOpen,
        reject: rejectOpen,
      });

      try {
        this.sendEnvelope({
          type: "ws_open",
          id: channelId,
          payload: { path },
          timestamp: Date.now(),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingWsOpens.delete(channelId);
        this.activeVirtualWs.delete(channelId);
        rejectOpen(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (opts.subscribe) {
      channel.send({
        type: "subscribe",
        ...(opts.subscribe.activeSessionId !== undefined
          ? { activeSessionId: opts.subscribe.activeSessionId }
          : {}),
        ...(opts.subscribe.ephemeralMode !== undefined
          ? { ephemeralMode: opts.subscribe.ephemeralMode }
          : {}),
      });
    }

    return channel;
  }

  public uploadBlob(params: {
    data: Buffer | Uint8Array;
    mimeType: string;
    sessionId?: string;
    filename?: string;
    chunkSize?: number;
    timeoutMs?: number;
  }): Promise<RelayBlobUploadResult> {
    const uploadId = `blob_${randomUUID().slice(0, 12)}`;
    const buf = Buffer.isBuffer(params.data) ? params.data : Buffer.from(params.data);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const chunkSize = Math.max(1024, Math.min(256 * 1024, params.chunkSize ?? DEFAULT_BLOB_CHUNK_BYTES));
    const timeoutMs = Math.max(1_000, params.timeoutMs ?? 30_000);

    return new Promise<RelayBlobUploadResult>((resolveUpload, rejectUpload) => {
      const timer = setTimeout(() => {
        this.pendingBlobs.delete(uploadId);
        rejectUpload(new Error(`BLOB_UPLOAD_TIMEOUT: ${uploadId}`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingBlobs.set(uploadId, {
        timer,
        resolve: resolveUpload,
        reject: rejectUpload,
      });

      try {
        this.sendEnvelope({
          type: "blob_init",
          id: uploadId,
          payload: {
            uploadId,
            mimeType: params.mimeType,
            totalBytes: buf.byteLength,
            sha256,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            ...(params.filename ? { filename: params.filename } : {}),
          },
          timestamp: Date.now(),
        });

        let seq = 0;
        for (let offset = 0; offset < buf.byteLength; offset += chunkSize) {
          const slice = buf.subarray(offset, Math.min(buf.byteLength, offset + chunkSize));
          this.sendEnvelope({
            type: "blob_chunk",
            id: uploadId,
            payload: {
              uploadId,
              seq,
              dataB64: slice.toString("base64"),
            },
            timestamp: Date.now(),
          });
          seq += 1;
        }

        this.sendEnvelope({
          type: "blob_done",
          id: uploadId,
          payload: {
            uploadId,
            totalChunks: seq,
            sha256,
          },
          timestamp: Date.now(),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBlobs.delete(uploadId);
        rejectUpload(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Low-level forward helper for adversarial / replay / tamper verification tests.
   */
  public sendRawFrameToHub(data: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("E2EE_PEER_NOT_CONNECTED");
    }
    this.ws.send(
      JSON.stringify({
        type: "forward",
        to: this.hubFingerprint,
        data,
      }),
    );
  }

  public async close(): Promise<void> {
    this.stopKeepalive();
    this.cipher?.destroy();
    this.cipher = null;
    this.pendingHandshake = null;
    this.failAllPendingRequests("PEER_CLOSED");
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      await new Promise<void>((resolveClose) => {
        if (sock.readyState === WebSocket.CLOSED) {
          resolveClose();
          return;
        }
        const timer = setTimeout(() => resolveClose(), 500);
        timer.unref?.();
        sock.once("close", () => {
          clearTimeout(timer);
          resolveClose();
        });
        try {
          sock.close(1000, "PEER_CLOSED");
        } catch {
          clearTimeout(timer);
          resolveClose();
        }
      });
    }
  }

  private decodeHttpResponseBody(raw: Buffer, bodyEncoding?: string): Buffer {
    if (bodyEncoding === undefined) {
      return raw;
    }
    if (bodyEncoding !== "gzip") {
      throw new Error(`RELAY_UNSUPPORTED_BODY_ENCODING: ${bodyEncoding}`);
    }
    try {
      return gunzipSync(raw, { maxOutputLength: this.maxDecompressedHttpBytes });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(
          `RELAY_DECOMPRESS_LIMIT_EXCEEDED: decompressed response exceeds ${this.maxDecompressedHttpBytes} bytes`,
        );
      }
      throw new Error(
        `RELAY_DECOMPRESS_ERROR: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private makeHttpResponse(
    status: number,
    headers: Record<string, string>,
    body: Buffer,
  ): RelayTunnelHttpResponse {
    return {
      status,
      headers,
      body,
      text: () => body.toString("utf8"),
      json: <T = unknown>() => JSON.parse(body.toString("utf8")) as T,
    };
  }

  private handleTunnelEnvelope(envelope: CloudPortEnvelope): void {
    const id = envelope.id ?? "";
    const payload = (envelope.payload ?? {}) as Record<string, unknown>;

    if (envelope.type === "tunnel_pong") {
      const pending = this.pendingPings.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingPings.delete(id);
      const now = Date.now();
      pending.resolve({
        rttMs: Math.max(0, now - pending.sentAt),
        serverTimestamp: Number(payload.timestamp ?? now),
      });
      return;
    }

    if (envelope.type === "http_res") {
      const pending = this.pendingHttp.get(id);
      if (!pending) return;
      const status = Number(payload.status ?? 500);
      const headers =
        payload.headers && typeof payload.headers === "object"
          ? (payload.headers as Record<string, string>)
          : {};
      const chunked = Boolean(payload.chunked);
      const rawBodyEncoding = payload.bodyEncoding;
      if (rawBodyEncoding !== undefined && typeof rawBodyEncoding !== "string") {
        clearTimeout(pending.timer);
        this.pendingHttp.delete(id);
        pending.reject(new Error("RELAY_UNSUPPORTED_BODY_ENCODING: non-string bodyEncoding"));
        return;
      }
      const bodyEncoding = rawBodyEncoding;
      if (!chunked) {
        clearTimeout(pending.timer);
        this.pendingHttp.delete(id);
        const rawBody =
          typeof payload.bodyB64 === "string"
            ? Buffer.from(payload.bodyB64, "base64")
            : Buffer.alloc(0);
        if (
          typeof payload.totalBytes === "number" &&
          Number.isFinite(payload.totalBytes) &&
          rawBody.byteLength !== Math.trunc(payload.totalBytes)
        ) {
          pending.reject(
            new Error(
              `RELAY_INCOMPLETE_RESPONSE: expected ${Math.trunc(payload.totalBytes)} bytes, received ${rawBody.byteLength}`,
            ),
          );
          return;
        }
        try {
          const decodedBody = this.decodeHttpResponseBody(rawBody, bodyEncoding);
          pending.resolve(this.makeHttpResponse(status, headers, decodedBody));
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      } else {
        pending.status = status;
        pending.headers = headers;
        pending.bodyEncoding = bodyEncoding;
        pending.chunked = true;
        pending.expectedTotalBytes =
          typeof payload.totalBytes === "number" && Number.isFinite(payload.totalBytes)
            ? Math.trunc(payload.totalBytes)
            : undefined;
        pending.expectedTotalChunks =
          typeof payload.totalChunks === "number" && Number.isFinite(payload.totalChunks)
            ? Math.trunc(payload.totalChunks)
            : undefined;
      }
      return;
    }

    if (envelope.type === "http_res_chunk") {
      const pending = this.pendingHttp.get(id);
      if (!pending || !pending.chunked) return;
      const seq = Number(payload.seq ?? 0);
      const chunkBuf =
        typeof payload.dataB64 === "string"
          ? Buffer.from(payload.dataB64, "base64")
          : Buffer.alloc(0);
      pending.chunks.set(seq, chunkBuf);
      if (payload.final === true) {
        clearTimeout(pending.timer);
        this.pendingHttp.delete(id);
        const expectedChunks = pending.expectedTotalChunks ?? seq + 1;
        if (
          !Number.isInteger(expectedChunks) ||
          expectedChunks <= 0 ||
          pending.chunks.size !== expectedChunks
        ) {
          pending.reject(
            new Error(
              `RELAY_INCOMPLETE_RESPONSE: expected ${expectedChunks} chunks, received ${pending.chunks.size}`,
            ),
          );
          return;
        }
        const ordered: Buffer[] = [];
        for (let i = 0; i < expectedChunks; i += 1) {
          const part = pending.chunks.get(i);
          if (!part) {
            pending.reject(
              new Error(`RELAY_INCOMPLETE_RESPONSE: missing chunk index ${i} of ${expectedChunks}`),
            );
            return;
          }
          ordered.push(part);
        }
        const rawBody = Buffer.concat(ordered);
        if (
          pending.expectedTotalBytes !== undefined &&
          rawBody.byteLength !== pending.expectedTotalBytes
        ) {
          pending.reject(
            new Error(
              `RELAY_INCOMPLETE_RESPONSE: expected ${pending.expectedTotalBytes} bytes, received ${rawBody.byteLength}`,
            ),
          );
          return;
        }
        try {
          const decodedBody = this.decodeHttpResponseBody(rawBody, pending.bodyEncoding);
          pending.resolve(this.makeHttpResponse(pending.status, pending.headers, decodedBody));
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return;
    }

    if (envelope.type === "ws_opened") {
      const pending = this.pendingWsOpens.get(id);
      const state = this.activeVirtualWs.get(id);
      if (!pending || !state) return;
      clearTimeout(pending.timer);
      this.pendingWsOpens.delete(id);
      pending.resolve({
        channelId: state.channelId,
        send: () => {},
        close: () => {},
        onMessage: () => () => {},
        onClose: () => () => {},
      });
      return;
    }

    if (envelope.type === "ws_frame") {
      const state = this.activeVirtualWs.get(id);
      if (!state || state.closed) return;
      const data = typeof payload.data === "string" ? payload.data : "";
      if (state.messageHandlers.size === 0) {
        // Buffer immediate post-open frames (e.g. /ws/ui `hello`) until first subscriber attaches
        if (state.bufferedMessages.length < 128) {
          state.bufferedMessages.push(data);
        }
        return;
      }
      for (const h of state.messageHandlers) {
        try {
          h(data);
        } catch {
          // Isolate handler errors
        }
      }
      return;
    }

    if (envelope.type === "ws_close") {
      const code = typeof payload.code === "number" ? payload.code : undefined;
      const reason = typeof payload.reason === "string" ? payload.reason : undefined;
      const pending = this.pendingWsOpens.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingWsOpens.delete(id);
        this.activeVirtualWs.delete(id);
        pending.reject(new Error(`VIRTUAL_WS_REJECTED:${reason ?? code ?? "CLOSED"}`));
        return;
      }
      const state = this.activeVirtualWs.get(id);
      if (!state || state.closed) return;
      state.closed = true;
      this.activeVirtualWs.delete(id);
      for (const h of state.closeHandlers) {
        try {
          h({ code, reason });
        } catch {
          // Isolate
        }
      }
      return;
    }

    if (envelope.type === "blob_result") {
      const uploadId = typeof payload.uploadId === "string" ? payload.uploadId : id;
      const pending = this.pendingBlobs.get(uploadId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingBlobs.delete(uploadId);
      pending.resolve(payload as unknown as RelayBlobUploadResult);
      return;
    }

    if (envelope.type === "blob_error") {
      const uploadId = typeof payload.uploadId === "string" ? payload.uploadId : id;
      const pending = this.pendingBlobs.get(uploadId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingBlobs.delete(uploadId);
      pending.reject(
        new Error(
          `BLOB_UPLOAD_ERROR:${String(payload.error ?? "UNKNOWN")}:${String(payload.message ?? "")}`,
        ),
      );
    }
  }

  private failAllPendingRequests(reason: string): void {
    const err = new Error(`TUNNEL_DISCONNECTED:${reason}`);
    for (const [id, pending] of this.pendingHttp.entries()) {
      clearTimeout(pending.timer);
      this.pendingHttp.delete(id);
      pending.reject(err);
    }
    for (const [id, pending] of this.pendingWsOpens.entries()) {
      clearTimeout(pending.timer);
      this.pendingWsOpens.delete(id);
      pending.reject(err);
    }
    for (const [id, state] of this.activeVirtualWs.entries()) {
      if (state.closed) continue;
      state.closed = true;
      this.activeVirtualWs.delete(id);
      for (const h of state.closeHandlers) {
        try {
          h({ code: 4001, reason });
        } catch {
          // Isolate
        }
      }
    }
    for (const [id, pending] of this.pendingBlobs.entries()) {
      clearTimeout(pending.timer);
      this.pendingBlobs.delete(id);
      pending.reject(err);
    }
    for (const [id, pending] of this.pendingPings.entries()) {
      clearTimeout(pending.timer);
      this.pendingPings.delete(id);
      pending.reject(err);
    }
  }
}
