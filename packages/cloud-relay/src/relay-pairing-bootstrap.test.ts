import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createBlindRelayServer,
  createSignedHandshakeHello,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  PAIRING_TUNNEL_ALLOWED_PATH,
  signRelayRegistration,
  type HandshakeHelloMessage,
} from "./index.js";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendRawPeerHelloAndAwaitReply(params: {
  relayUrl: string;
  roomId: string;
  hubFingerprint: string;
  peerIdentity: ReturnType<typeof generateIdentityKeyPair>;
  helloOverride?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(params.relayUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error("RAW_HELLO_TIMEOUT"));
    }, 5_000);

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
        const sig = signRelayRegistration({
          identity: params.peerIdentity,
          role: "peer",
          roomId: params.roomId,
          clientId: params.peerIdentity.fingerprint,
          nonceB64: msg.nonceB64,
        });
        ws.send(
          JSON.stringify({
            type: "register",
            roomId: params.roomId,
            role: "peer",
            clientId: params.peerIdentity.fingerprint,
            publicKeyPem: params.peerIdentity.publicKeyPem,
            signatureB64: sig,
          }),
        );
        return;
      }
      if (msg.type === "registered") {
        const base = createSignedHandshakeHello({
          identity: params.peerIdentity,
          role: "peer",
          roomId: params.roomId,
          expectedPeerFingerprint: params.hubFingerprint,
          pairing: true,
        });
        ws.send(
          JSON.stringify({
            type: "forward",
            to: params.hubFingerprint,
            data: params.helloOverride ?? base.hello,
          }),
        );
        return;
      }
      if (msg.type === "forward" && msg.data && typeof msg.data === "object") {
        clearTimeout(timer);
        ws.close();
        resolve(msg.data as Record<string, unknown>);
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("E2eeRelayCloudPort ephemeral pairing bootstrap channel", () => {
  it("enforces idle gate, normal peer rejection, crypto binding, nonce replay, route allowlist, and one-shot teardown", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    const hubId = generateIdentityKeyPair();
    let activeTickets = false;
    const rejections: Array<{ from: string; reason: string }> = [];

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubId,
      keepaliveIntervalMs: 0,
      resolvePeer: () => null,
      listPeers: () => [],
      hasActivePairingTickets: () => activeTickets,
      onSecurityRejection: (info) => rejections.push(info),
    });

    let pairingDispatchCount = 0;
    cloudPort.onPairingMessage(async (fingerprint, envelope, reply) => {
      pairingDispatchCount += 1;
      const body = Buffer.from(
        JSON.stringify({ ok: true, fingerprint, path: (envelope.payload as { path?: string }).path }),
        "utf8",
      );
      await reply({
        type: "http_res",
        id: envelope.id,
        payload: {
          status: 201,
          headers: { "content-type": "application/json" },
          bodyB64: body.toString("base64"),
          chunked: false,
          totalBytes: body.byteLength,
        },
        timestamp: Date.now(),
      });
    });

    try {
      await cloudPort.start();

      // 1. Unpaired normal handshake_hello (without pairing: true) -> PEER_NOT_PAIRED even with active ticket
      activeTickets = true;
      const normalUnpaired = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        keepaliveIntervalMs: 0,
      });
      await expect(normalUnpaired.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PEER_NOT_PAIRED");
      await normalUnpaired.close();

      // 2. pairing: true when Hub has ZERO active tickets -> PAIRING_UNAVAILABLE
      activeTickets = false;
      const idlePeer = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      await expect(idlePeer.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PAIRING_UNAVAILABLE");
      await idlePeer.close();
      expect(cloudPort.getActivePairingTunnelCount()).toBe(0);

      // Activate pairing tickets for remaining checks
      activeTickets = true;

      // 3a. Tampered fingerprint (`from !== hello.fingerprint`) -> SENDER_FINGERPRINT_MISMATCH
      const peerA = generateIdentityKeyPair();
      const peerB = generateIdentityKeyPair();
      const hsA = createSignedHandshakeHello({
        identity: peerA,
        role: "peer",
        roomId: hubId.fingerprint,
        expectedPeerFingerprint: hubId.fingerprint,
        pairing: true,
      });
      const mismatchReply = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: peerA,
        helloOverride: { ...hsA.hello, fingerprint: peerB.fingerprint },
      });
      expect(mismatchReply).toMatchObject({
        type: "handshake_reject",
        reason: "SENDER_FINGERPRINT_MISMATCH",
      });

      // 3b. Self-presented publicKeyPem mismatch -> SENDER_FINGERPRINT_MISMATCH
      const pubMismatchReply = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: peerA,
        helloOverride: { ...hsA.hello, publicKeyPem: peerB.publicKeyPem },
      });
      expect(pubMismatchReply).toMatchObject({
        type: "handshake_reject",
        reason: "SENDER_FINGERPRINT_MISMATCH",
      });

      // 3c. Invalid Ed25519 signature -> INVALID_ED25519_SIGNATURE
      const badSigReply = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: peerA,
        helloOverride: {
          ...hsA.hello,
          signatureB64: Buffer.alloc(64, 0xaa).toString("base64"),
        },
      });
      expect(badSigReply).toMatchObject({
        type: "handshake_reject",
        reason: "INVALID_ED25519_SIGNATURE",
      });

      // 3d. Non-boolean `pairing` field -> INVALID_PAIRING_HANDSHAKE
      const badTypeReply = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: peerA,
        helloOverride: { ...hsA.hello, pairing: "true" },
      });
      expect(badTypeReply).toMatchObject({
        type: "handshake_reject",
        reason: "INVALID_PAIRING_HANDSHAKE",
      });

      // 3e. Nonce replay on valid pairing hello -> first succeeds, replay fails with HANDSHAKE_NONCE_REPLAY
      const replayPeer = generateIdentityKeyPair();
      const replayHs = createSignedHandshakeHello({
        identity: replayPeer,
        role: "peer",
        roomId: hubId.fingerprint,
        expectedPeerFingerprint: hubId.fingerprint,
        pairing: true,
      });
      const firstOk = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: replayPeer,
        helloOverride: replayHs.hello as unknown as Record<string, unknown>,
      });
      expect(firstOk.type).toBe("handshake_hello");
      // Pairing tunnel must NEVER leak into `connectedPeerIds` (`tunnelsByPeerId`)
      expect(cloudPort.getStatus().connectedPeerIds).toEqual([]);

      const replayReject = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: replayPeer,
        helloOverride: replayHs.hello as unknown as Record<string, unknown>,
      });
      expect(replayReject).toMatchObject({
        type: "handshake_reject",
        reason: "HANDSHAKE_NONCE_REPLAY",
      });

      // 4. Hard single-route allowlist: disallowed HTTP routes return encrypted 403 and destroy tunnel
      const disallowedCases: Array<{ method: string; path: string }> = [
        { method: "GET", path: "/api/v1/bootstrap" },
        { method: "GET", path: PAIRING_TUNNEL_ALLOWED_PATH },
        { method: "POST", path: "/api/v1/devices/pair/../bootstrap" },
        { method: "POST", path: "/api/v1/devices/pair?foo=bar" },
        { method: "POST", path: "/api/v1/devices/pair/" },
        { method: "POST", path: "/api/v1/devices/pair%2f..%2fbootstrap" },
      ];
      for (const tc of disallowedCases) {
        const probeClient = new E2eeRelayPeerClient({
          relayUrl: relayInfo.url,
          allowLocalInsecureWs: true,
          peerIdentity: generateIdentityKeyPair(),
          hubPublicKeyPem: hubId.publicKeyPem,
          pairingMode: true,
        });
        await probeClient.connect();
        const res = await probeClient.requestHttp(tc.method, tc.path);
        expect(res.status).toBe(403);
        expect(res.json<{ error: string }>().error).toBe("PAIRING_ROUTE_FORBIDDEN");
        // Tunnel must be destroyed immediately so a 2nd request fails
        await expect(
          probeClient.requestHttp("POST", PAIRING_TUNNEL_ALLOWED_PATH, {
            body: "{}",
            timeoutMs: 1_500,
          }),
        ).rejects.toThrow("NO_ACTIVE_SESSION");
        await probeClient.close();
      }
      expect(pairingDispatchCount).toBe(0);

      // 4b. Non-http_req envelopes (`ws_open`, `blob_init`) -> rejected & destroyed immediately
      const wsProbe = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      await wsProbe.connect();
      await expect(wsProbe.openVirtualWs("/ws/ui", { timeoutMs: 2_000 })).rejects.toThrow(
        "PAIRING_ENVELOPE_FORBIDDEN",
      );
      await wsProbe.close();

      const blobProbe = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      await blobProbe.connect();
      await expect(
        blobProbe.uploadBlob({
          data: Buffer.from("forbidden-blob"),
          mimeType: "text/plain",
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow("PAIRING_ENVELOPE_FORBIDDEN");
      await blobProbe.close();

      // 5. Valid POST /api/v1/devices/pair -> dispatched once, encrypted response returned, tunnel destroyed
      const goodPeer = generateIdentityKeyPair();
      const goodClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: goodPeer,
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      await goodClient.connect();
      const okRes = await goodClient.requestHttp("POST", PAIRING_TUNNEL_ALLOWED_PATH, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ test: true }),
      });
      expect(okRes.status).toBe(201);
      expect(okRes.json<{ ok: boolean; fingerprint: string }>()).toMatchObject({
        ok: true,
        fingerprint: goodPeer.fingerprint,
      });
      expect(pairingDispatchCount).toBe(1);

      // One-shot enforcement: 2nd request on same tunnel must fail immediately
      await expect(
        goodClient.requestHttp("POST", PAIRING_TUNNEL_ALLOWED_PATH, {
          headers: { "content-type": "application/json" },
          body: "{}",
          timeoutMs: 1_500,
        }),
      ).rejects.toThrow("NO_ACTIVE_SESSION");
      await goodClient.close();
      expect(rejections.length).toBeGreaterThan(0);
    } finally {
      await cloudPort.stop();
      await relay.stop();
    }
  });

  it("enforces max concurrent pairing tunnels, short auto-expiry TTL, and handshake rate limits", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    const hubId = generateIdentityKeyPair();

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubId,
      keepaliveIntervalMs: 0,
      resolvePeer: () => null,
      listPeers: () => [],
      hasActivePairingTickets: () => true,
      maxConcurrentPairingTunnels: 2,
      pairingTunnelTtlMs: 250,
      pairingHandshakeRateLimitPerPeerPerMin: 2,
      pairingHandshakeRateLimitGlobalPerMin: 20,
    });

    const clients: E2eeRelayPeerClient[] = [];
    try {
      await cloudPort.start();

      // Fill maxConcurrentPairingTunnels = 2
      const c1 = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      const c2 = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      clients.push(c1, c2);
      await c1.connect();
      await c2.connect();
      expect(cloudPort.getActivePairingTunnelCount()).toBe(2);

      // 3rd concurrent ephemeral tunnel rejected with PAIRING_CAPACITY_EXCEEDED
      const c3 = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: generateIdentityKeyPair(),
        hubPublicKeyPem: hubId.publicKeyPem,
        pairingMode: true,
      });
      clients.push(c3);
      await expect(c3.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PAIRING_CAPACITY_EXCEEDED");

      // Wait for short auto-expiry TTL (250ms) -> tunnels self-clean to 0
      await wait(350);
      expect(cloudPort.getActivePairingTunnelCount()).toBe(0);

      // Per-peer handshake rate limit (max 2 per minute)
      const rateLimitedIdentity = generateIdentityKeyPair();
      for (let i = 0; i < 2; i += 1) {
        const hs = createSignedHandshakeHello({
          identity: rateLimitedIdentity,
          role: "peer",
          roomId: hubId.fingerprint,
          expectedPeerFingerprint: hubId.fingerprint,
          pairing: true,
        });
        const reply = await sendRawPeerHelloAndAwaitReply({
          relayUrl: relayInfo.url,
          roomId: hubId.fingerprint,
          hubFingerprint: hubId.fingerprint,
          peerIdentity: rateLimitedIdentity,
          helloOverride: hs.hello as unknown as Record<string, unknown>,
        });
        expect((reply as unknown as HandshakeHelloMessage).type).toBe("handshake_hello");
      }

      const thirdHs = createSignedHandshakeHello({
        identity: rateLimitedIdentity,
        role: "peer",
        roomId: hubId.fingerprint,
        expectedPeerFingerprint: hubId.fingerprint,
        pairing: true,
      });
      const rateLimitedReply = await sendRawPeerHelloAndAwaitReply({
        relayUrl: relayInfo.url,
        roomId: hubId.fingerprint,
        hubFingerprint: hubId.fingerprint,
        peerIdentity: rateLimitedIdentity,
        helloOverride: thirdHs.hello as unknown as Record<string, unknown>,
      });
      expect(rateLimitedReply).toMatchObject({
        type: "handshake_reject",
        reason: "PAIRING_RATE_LIMITED",
      });
    } finally {
      for (const c of clients) {
        await c.close();
      }
      await cloudPort.stop();
      await relay.stop();
    }
  });
});
