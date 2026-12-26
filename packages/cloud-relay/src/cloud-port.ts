import { WebSocket } from "ws";
import {
  isLoopbackHostname,
  type CloudPort,
  type CloudPortConnectionState,
  type CloudPortEnvelope,
  type CloudPortStatus,
  type RelayPeerRecord,
} from "@nous/protocol";
import {
  computePublicKeyFingerprint,
  createSignedHandshakeHello,
  deriveSessionKeys,
  E2eeSessionCipher,
  verifySignedHandshakeHello,
  type EncryptedRelayFrame,
  type HandshakeHelloMessage,
  type IdentityKeyPair,
  type LocalHandshakeState,
} from "./crypto.js";

export interface NullCloudPortOptions {
  allowed: boolean;
  reason?: string;
  getPeerCounts?: () => { activePeerCount: number; totalPeerCount: number };
}

/**
 * Zero-network hexagonal `CloudPort` implementation.
 * Unconditionally bound when `profile === "work"`, `networkBoundary === "intranet_only"`,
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
}

function assertRelayUrlTransportAllowed(relayUrl: string, allowLocalInsecureWs: boolean): void {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "wss:") return;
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
    return;
  }
  throw new Error(`RELAY_INVALID_URL: Unsupported relay protocol "${parsed.protocol}"`);
}

export interface E2eeRelayCloudPortOptions {
  relayUrl: string;
  identity: IdentityKeyPair;
  roomId?: string;
  allowLocalInsecureWs?: boolean;
  reconnectIntervalMs?: number;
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
}

/**
 * Self-hosted Zero-Knowledge E2EE `CloudPort` implementation for `home`/non-work Hubs.
 * - Connects outbound to a blind WebSocket relay
 * - Authenticates remote peers via Ed25519 signatures over ephemeral X25519 ECDH handshakes
 * - Encrypts/decrypts all envelopes with HKDF-SHA256 + AES-256-GCM + strict monotonic sequence numbers
 * - Enforces immediate peer revocation on both handshake and active tunnels
 */
export class E2eeRelayCloudPort implements CloudPort {
  public readonly kind = "e2ee_relay" as const;

  private readonly relayUrl: string;
  private readonly identity: IdentityKeyPair;
  private readonly roomId: string;
  private readonly reconnectIntervalMs: number;
  private readonly resolvePeer: E2eeRelayCloudPortOptions["resolvePeer"];
  private readonly listPeers: E2eeRelayCloudPortOptions["listPeers"];
  private readonly onPeerSeen?: E2eeRelayCloudPortOptions["onPeerSeen"];
  private readonly onSecurityRejection?: E2eeRelayCloudPortOptions["onSecurityRejection"];

  private ws: WebSocket | null = null;
  private state: CloudPortConnectionState = "disconnected";
  private lastError: string | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;

  private readonly tunnelsByPeerId = new Map<string, ActivePeerTunnel>();
  private readonly peerIdByFingerprint = new Map<string, string>();
  private readonly messageHandlers = new Set<
    (peerId: string, envelope: CloudPortEnvelope) => void
  >();

  constructor(opts: E2eeRelayCloudPortOptions) {
    assertRelayUrlTransportAllowed(opts.relayUrl, Boolean(opts.allowLocalInsecureWs));
    this.relayUrl = opts.relayUrl;
    this.identity = opts.identity;
    this.roomId = opts.roomId?.trim() || opts.identity.fingerprint;
    this.reconnectIntervalMs = Math.max(200, opts.reconnectIntervalMs ?? 3_000);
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
    await this.connectOnce();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearAllTunnels();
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

  private clearAllTunnels(): void {
    for (const tunnel of this.tunnelsByPeerId.values()) {
      tunnel.cipher.destroy();
    }
    this.tunnelsByPeerId.clear();
    this.peerIdByFingerprint.clear();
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
      this.lastError = null;
      const ws = new WebSocket(this.relayUrl);
      this.ws = ws;
      let settled = false;

      const finishOk = () => {
        if (!settled) {
          settled = true;
          resolveReady();
        }
      };
      const finishErr = (err: Error) => {
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
      };

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "register",
            roomId: this.roomId,
            role: "hub",
            clientId: this.identity.fingerprint,
          }),
        );
      });

      ws.on("message", (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "registered") {
          this.state = "connected";
          this.lastError = null;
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
        this.state = "error";
        this.lastError = err instanceof Error ? err.message : String(err);
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });

      ws.on("close", () => {
        if (this.ws === ws) {
          this.ws = null;
        }
        this.clearAllTunnels();
        if (!this.stopped) {
          this.state = "disconnected";
          this.scheduleReconnect();
        }
        if (!settled) {
          finishErr(new Error("Relay connection closed before registration completed"));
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

  private handleForwardedFromPeer(from: string, rawData: unknown): void {
    if (!rawData || typeof rawData !== "object") return;
    const data = rawData as Record<string, unknown>;

    if (data.type === "handshake_hello") {
      const peerHello = data as unknown as HandshakeHelloMessage;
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

      // Replace any previous tunnel for this peer cleanly
      const prev = this.tunnelsByPeerId.get(peer.peerId);
      if (prev) prev.cipher.destroy();

      const cipher = new E2eeSessionCipher(keys);
      this.tunnelsByPeerId.set(peer.peerId, {
        peerId: peer.peerId,
        fingerprint: peer.fingerprint,
        cipher,
      });
      this.peerIdByFingerprint.set(peer.fingerprint, peer.peerId);
      this.onPeerSeen?.(peer.peerId, Date.now());

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: "forward",
            to: from || peer.fingerprint,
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

      let envelope: CloudPortEnvelope;
      try {
        envelope = tunnel.cipher.decryptEnvelope(data as unknown as EncryptedRelayFrame);
      } catch (err) {
        this.onSecurityRejection?.({
          from,
          reason: err instanceof Error ? err.message : String(err),
        });
        return;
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
  handshakeTimeoutMs?: number;
}

/**
 * Remote peer E2EE client that connects through a blind relay, performs the Ed25519-authenticated
 * ephemeral X25519 handshake with a pinned Hub public key, and exchanges encrypted envelopes.
 */
export class E2eeRelayPeerClient {
  private readonly relayUrl: string;
  private readonly peerIdentity: IdentityKeyPair;
  private readonly hubPublicKeyPem: string;
  private readonly hubFingerprint: string;
  private readonly roomId: string;
  private readonly handshakeTimeoutMs: number;

  private ws: WebSocket | null = null;
  private cipher: E2eeSessionCipher | null = null;
  private pendingHandshake: LocalHandshakeState | null = null;
  private readonly messageHandlers = new Set<(envelope: CloudPortEnvelope) => void>();
  private readonly disconnectHandlers = new Set<(reason: string) => void>();

  constructor(opts: E2eeRelayPeerClientOptions) {
    assertRelayUrlTransportAllowed(opts.relayUrl, Boolean(opts.allowLocalInsecureWs));
    this.relayUrl = opts.relayUrl;
    this.peerIdentity = opts.peerIdentity;
    this.hubPublicKeyPem = opts.hubPublicKeyPem;
    this.hubFingerprint = computePublicKeyFingerprint(opts.hubPublicKeyPem);
    this.roomId = opts.roomId?.trim() || this.hubFingerprint;
    this.handshakeTimeoutMs = Math.max(500, opts.handshakeTimeoutMs ?? 5_000);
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
      const ws = new WebSocket(this.relayUrl);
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

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "register",
            roomId: this.roomId,
            role: "peer",
            clientId: this.peerIdentity.fingerprint,
          }),
        );
      });

      ws.on("message", (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "registered") {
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
          finishErr(new Error(`RELAY_UNDELIVERABLE:${String(msg.reason ?? "UNKNOWN")}`));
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
      });
      ws.on("close", () => {
        finishErr(new Error("RELAY_SOCKET_CLOSED"));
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
    this.cipher?.destroy();
    this.cipher = null;
    this.pendingHandshake = null;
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
}
