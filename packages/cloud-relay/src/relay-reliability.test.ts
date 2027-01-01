import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { RelayPeerRecord } from "@nous/protocol";
import {
  createBlindRelayServer,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signRelayRegistration,
} from "./index.js";

describe("@nous/cloud-relay P0 #4: Chunk integrity, handshake timeout, missed pongs, and undeliverable propagation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function startCustomRelay(
    onConnection: (ws: import("ws").WebSocket, wss: WebSocketServer) => void,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    return new Promise((resolveStart) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      wss.on("connection", (ws) => onConnection(ws, wss));
      wss.once("listening", () => {
        const addr = wss.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const close = () =>
          new Promise<void>((res) => {
            for (const c of wss.clients) c.terminate();
            wss.close(() => res());
          });
        cleanups.push(close);
        resolveStart({ url: `ws://127.0.0.1:${port}`, close });
      });
    });
  }

  it("times out connectOnce when relay stays silent (RELAY_HANDSHAKE_TIMEOUT)", async () => {
    const relay = await startCustomRelay(() => {
      // Intentionally send nothing (half-open/silent relay)
    });
    const hubId = generateIdentityKeyPair();
    const port = new E2eeRelayCloudPort({
      relayUrl: relay.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      handshakeTimeoutMs: 200,
      reconnectIntervalMs: 5_000,
      keepaliveIntervalMs: 0,
      resolvePeer: () => null,
      listPeers: () => [],
    });
    cleanups.push(() => port.stop());

    await expect(port.start()).rejects.toThrow(/RELAY_HANDSHAKE_TIMEOUT/);
  });

  it("terminates half-open connection and reconnects after 2 missed pongs", async () => {
    let connections = 0;
    const relay = await startCustomRelay((ws) => {
      connections += 1;
      ws.send(JSON.stringify({ type: "challenge", nonceB64: Buffer.from("nonce-123456").toString("base64") }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string };
        if (msg.type === "register") {
          ws.send(JSON.stringify({ type: "registered" }));
        }
        // Intentionally ignore `{ type: "ping" }` on connection #1 to simulate half-open socket!
        if (msg.type === "ping" && connections >= 2) {
          ws.send(JSON.stringify({ type: "pong" }));
        }
      });
    });

    const hubId = generateIdentityKeyPair();
    const port = new E2eeRelayCloudPort({
      relayUrl: relay.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 40,
      maxMissedPongs: 2,
      reconnectIntervalMs: 200,
      resolvePeer: () => null,
      listPeers: () => [],
    });
    cleanups.push(() => port.stop());

    await port.start();
    expect(connections).toBe(1);

    // Wait for 2 missed pongs + reconnect
    const deadline = Date.now() + 5_000;
    while (connections < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(connections).toBeGreaterThanOrEqual(2);
  }, 15_000);

  it("rejects truncated chunked HTTP responses with RELAY_INCOMPLETE_RESPONSE instead of resolving partial body", async () => {
    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const client = new E2eeRelayPeerClient({
      relayUrl: "ws://127.0.0.1:1",
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      allowLocalInsecureWs: true,
    });

    // Inject a pending HTTP request and drive handleTunnelEnvelope directly with missing chunk #1
    let capturedErr: Error | null = null;
    let capturedRes: unknown = null;
    const pendingMap = (client as unknown as {
      pendingHttp: Map<string, Record<string, unknown>>;
      handleTunnelEnvelope: (env: unknown) => void;
    });
    const timer = setTimeout(() => {}, 10_000);
    timer.unref?.();
    pendingMap.pendingHttp.set("req_trunc_1", {
      status: 0,
      headers: {},
      chunked: false,
      chunks: new Map<number, Buffer>(),
      timer,
      resolve: (res: unknown) => {
        capturedRes = res;
      },
      reject: (err: Error) => {
        capturedErr = err;
      },
    });

    pendingMap.handleTunnelEnvelope({
      type: "http_res",
      id: "req_trunc_1",
      payload: { status: 200, headers: {}, chunked: true, totalBytes: 9, totalChunks: 3 },
      timestamp: Date.now(),
    });
    pendingMap.handleTunnelEnvelope({
      type: "http_res_chunk",
      id: "req_trunc_1",
      payload: { seq: 0, dataB64: Buffer.from("abc").toString("base64"), final: false },
      timestamp: Date.now(),
    });
    // Skip seq 1, send seq 2 final=true!
    pendingMap.handleTunnelEnvelope({
      type: "http_res_chunk",
      id: "req_trunc_1",
      payload: { seq: 2, dataB64: Buffer.from("ghi").toString("base64"), final: true },
      timestamp: Date.now(),
    });

    expect(capturedRes).toBeNull();
    expect(capturedErr).toBeInstanceOf(Error);
    expect(capturedErr!.message).toContain("RELAY_INCOMPLETE_RESPONSE");
  });

  it("P1 stale-socket guard: E2eeRelayCloudPort ignores stale socket close/error without clearing active tunnels or state", async () => {
    const relay = createBlindRelayServer({ port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_live",
      label: "Live Mobile",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const port = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 0,
      reconnectIntervalMs: 5_000,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
    });
    cleanups.push(() => port.stop());

    const resetEvents: Array<{ peerId: string; reason: string }> = [];
    port.onPeerTunnelReset((pid, reason) => resetEvents.push({ peerId: pid, reason }));

    await port.start();

    const peerClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      roomId: hubId.fingerprint,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 0,
    });
    cleanups.push(() => peerClient.close());
    await peerClient.connect();

    expect(port.getStatus().state).toBe("connected");
    expect(port.getStatus().connectedPeerIds).toEqual(["peer_live"]);

    // Capture the first live socket, then start a replacement connection on the same port
    const internal = port as unknown as {
      ws: WebSocket | null;
      reconnectTimer: NodeJS.Timeout | null;
      connectOnce: () => Promise<void>;
    };
    const staleWs = internal.ws!;
    expect(staleWs).toBeTruthy();

    // Open a replacement connection (simulating reconnect racing with stale socket teardown)
    await internal.connectOnce();
    const liveWs = internal.ws!;
    expect(liveWs).not.toBe(staleWs);
    expect(port.getStatus().state).toBe("connected");

    // Emit error and close on the STALE socket -> MUST NOT clobber live state, tunnels, or schedule reconnect!
    staleWs.emit("error", new Error("STALE_ECONNRESET"));
    staleWs.emit("close");

    expect(internal.ws).toBe(liveWs);
    expect(port.getStatus().state).toBe("connected");
    expect(port.getStatus().lastError).toBeNull();
    expect(port.getStatus().connectedPeerIds).toEqual(["peer_live"]);
    expect(resetEvents).toEqual([]);
    expect(internal.reconnectTimer).toBeNull();

    // Verify unsettled stale connectOnce attempt still rejects cleanly if replaced before completing
    const silentRelay = await startCustomRelay(() => {
      // Never sends challenge -> stays unsettled
    });
    const port2 = new E2eeRelayCloudPort({
      relayUrl: silentRelay.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      handshakeTimeoutMs: 10_000,
      keepaliveIntervalMs: 0,
      reconnectIntervalMs: 60_000,
      resolvePeer: () => null,
      listPeers: () => [],
    });
    cleanups.push(() => port2.stop());
    const p2Internal = port2 as unknown as {
      ws: WebSocket | null;
      stopped: boolean;
      connectOnce: () => Promise<void>;
    };
    p2Internal.stopped = false;
    const staleAttempt = p2Internal.connectOnce();
    const staleAttemptWs = p2Internal.ws!;
    // Replace this.ws with a different dummy reference before closing staleAttemptWs
    p2Internal.ws = liveWs;
    staleAttemptWs.terminate();
    await expect(staleAttempt).rejects.toThrow(/closed before registration|ECONNRESET|closed/i);
    // Live replacement reference must still be untouched
    expect(p2Internal.ws).toBe(liveWs);
  });

  it("P1 stale-socket guard: E2eeRelayPeerClient ignores stale socket close/error without failing live pending requests", async () => {
    const relay = createBlindRelayServer({ port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_client_stale",
      label: "Stale Guard Peer",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const port = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 0,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
    });
    cleanups.push(() => port.stop());
    port.onPeerMessage((pid, env) => {
      if (env.type === "tunnel_ping") {
        setTimeout(() => {
          void port.sendToPeer(pid, {
            type: "tunnel_pong",
            id: env.id,
            payload: { timestamp: Date.now() },
            timestamp: Date.now(),
          });
        }, 40);
      }
    });
    await port.start();

    const peerClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      roomId: hubId.fingerprint,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 0,
    });
    cleanups.push(() => peerClient.close());

    await peerClient.connect();
    const internal = peerClient as unknown as { ws: WebSocket | null };
    const staleWs = internal.ws!;

    // Reconnect -> installs a new live socket on peerClient
    await peerClient.connect();
    const liveWs = internal.ws!;
    expect(liveWs).not.toBe(staleWs);

    // Start an in-flight tunnel ping over the live socket
    const pingPromise = peerClient.pingTunnel(3_000);

    // Fire error + close on the stale socket while ping is in flight
    staleWs.emit("error", new Error("STALE_PEER_ERR"));
    staleWs.emit("close");

    // Live ping MUST still resolve cleanly and live socket must remain intact!
    const pong = await pingPromise;
    expect(pong.rttMs).toBeGreaterThanOrEqual(0);
    expect(internal.ws).toBe(liveWs);
    expect(peerClient.activeCipher).not.toBeNull();
  });

  it("P1 registration CPU DoS cap: closes socket at maxFailedRegisterAttempts and blocks further Ed25519 verifications", async () => {
    const relay = createBlindRelayServer({
      port: 0,
      maxFailedRegisterAttempts: 5,
      maxConnectionsPerIp: 1,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const attackerId = generateIdentityKeyPair();
    const badSig = Buffer.alloc(64, 0xaa).toString("base64");

    // 1. Mixed invalid-field + forged-signature failures increment the same counter and close at 5
    const result = await new Promise<{
      errors: string[];
      closeCode: number;
      closeReason: string;
    }>((resolveTest, rejectTest) => {
      const ws = new WebSocket(relayInfo.url);
      cleanups.push(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
      const errors: string[] = [];
      let sent = 0;

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; code?: string };
        if (msg.type === "challenge") {
          // Send 2 invalid-field attempts + 10 forged-signature attempts in a pipelined burst
          for (let i = 0; i < 2; i += 1) {
            sent += 1;
            ws.send(JSON.stringify({ type: "register", role: "peer", roomId: "", clientId: "" }));
          }
          for (let i = 0; i < 10; i += 1) {
            sent += 1;
            ws.send(
              JSON.stringify({
                type: "register",
                role: "peer",
                roomId: attackerId.fingerprint,
                clientId: attackerId.fingerprint,
                publicKeyPem: attackerId.publicKeyPem,
                signatureB64: badSig,
              }),
            );
          }
          return;
        }
        if (msg.type === "error" && typeof msg.code === "string") {
          errors.push(msg.code);
        }
      });

      ws.once("close", (code, reasonBuf) => {
        resolveTest({ errors, closeCode: code, closeReason: reasonBuf.toString("utf8") });
      });
      ws.once("error", (err) => rejectTest(err));
    });

    expect(result.closeCode).toBe(1008);
    expect(result.closeReason).toBe("TOO_MANY_FAILED_REGISTRATIONS");
    // Exactly 5 errors returned (2 INVALID_REGISTRATION + 2 INVALID_REGISTRATION_SIGNATURE + 1 TOO_MANY_FAILED_REGISTRATIONS)
    // Remaining 7 pipelined attempts MUST NOT trigger further error responses or Ed25519 verifications!
    expect(result.errors).toEqual([
      "INVALID_REGISTRATION",
      "INVALID_REGISTRATION",
      "INVALID_REGISTRATION_SIGNATURE",
      "INVALID_REGISTRATION_SIGNATURE",
      "TOO_MANY_FAILED_REGISTRATIONS",
    ]);

    // 2. IP connection count was cleanly released on eviction (maxConnectionsPerIp=1 allows a fresh valid client)
    const legitId = generateIdentityKeyPair();
    const registered = await new Promise<boolean>((resolveLegit, rejectLegit) => {
      const ws = new WebSocket(relayInfo.url);
      cleanups.push(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; nonceB64?: string };
        if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
          const signatureB64 = signRelayRegistration({
            identity: legitId,
            role: "hub",
            roomId: legitId.fingerprint,
            clientId: legitId.fingerprint,
            nonceB64: msg.nonceB64,
          });
          ws.send(
            JSON.stringify({
              type: "register",
              role: "hub",
              roomId: legitId.fingerprint,
              clientId: legitId.fingerprint,
              publicKeyPem: legitId.publicKeyPem,
              signatureB64,
            }),
          );
          return;
        }
        if (msg.type === "registered") {
          ws.close();
          resolveLegit(true);
        }
      });
      ws.once("error", rejectLegit);
      ws.once("unexpected-response", (_req, res) =>
        rejectLegit(new Error(`Unexpected HTTP ${res.statusCode}`)),
      );
    });
    expect(registered).toBe(true);
  });
});
