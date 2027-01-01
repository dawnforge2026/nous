import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { CloudPortEnvelope, RelayPeerRecord } from "@nous/protocol";
import {
  createBlindRelayServer,
  createHttpConnectProxyAgent,
  createSignedHandshakeHello,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  type BlindRelayObservedFrame,
} from "./index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("@nous/cloud-relay: Keepalive, TrustProxy, Handshake Replay & Tunnel Reset Hardening", () => {
  it("keeps Hub and Peer connections alive past idleTimeoutMs via periodic ping keepalive", async () => {
    // Blind relay sweeps at max(1000, floor(idleTimeoutMs/2)) -> use 1200ms idle timeout & 250ms keepalive
    const relay = createBlindRelayServer({
      port: 0,
      idleTimeoutMs: 1_200,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_keepalive",
      label: "Keepalive Mobile",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const hubPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubId,
      keepaliveIntervalMs: 250,
      reconnectIntervalMs: 5_000,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
    });
    cleanups.push(() => hubPort.stop());

    const receivedOnHub: CloudPortEnvelope[] = [];
    hubPort.onPeerMessage((_pid, env) => receivedOnHub.push(env));
    await hubPort.start();

    const peerClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId: hubId.fingerprint,
      hubPublicKeyPem: hubId.publicKeyPem,
      peerIdentity: peerId,
      keepaliveIntervalMs: 250,
    });
    cleanups.push(() => peerClient.close());
    await peerClient.connect();

    // Sleep past idleTimeoutMs (1200ms) — keepalive pings (250ms) MUST prevent idle eviction!
    await new Promise((r) => setTimeout(r, 1_500));
    expect(hubPort.getStatus().state).toBe("connected");

    peerClient.sendEnvelope({
      type: "post_idle_ping",
      id: "ka_1",
      payload: { ok: true },
      timestamp: Date.now(),
    });
    await waitFor(() => receivedOnHub.some((e) => e.id === "ka_1"));
    expect(receivedOnHub.find((e) => e.id === "ka_1")?.type).toBe("post_idle_ping");
  });

  it("defaults trustProxy to false so spoofed X-Forwarded-For headers cannot bypass per-IP upgrade rate limits", async () => {
    const relay = createBlindRelayServer({
      port: 0,
      rateLimitPerMinute: 2,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const attemptUpgrade = (spoofedIp: string): Promise<number> =>
      new Promise((resolve) => {
        const ws = new WebSocket(relayInfo.url, {
          headers: { "x-forwarded-for": spoofedIp },
        });
        cleanups.push(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        ws.once("open", () => {
          ws.close();
          resolve(101);
        });
        ws.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        ws.once("error", () => {
          // handled via unexpected-response
        });
      });

    expect(await attemptUpgrade("198.51.100.1")).toBe(101);
    expect(await attemptUpgrade("198.51.100.2")).toBe(101);
    // 3rd attempt with a brand-new spoofed X-Forwarded-For MUST still hit the loopback IP rate limit (429)!
    expect(await attemptUpgrade("198.51.100.3")).toBe(429);
  });

  it("rejects replayed handshake_hello and unpromoted handshake without killing active peer cipher, and emits onPeerTunnelReset on valid re-handshake", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      port: 0,
      onOpaqueFrame: (f) => observedFrames.push(f),
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_replay",
      label: "Replay Protected Peer",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const securityRejections: Array<{ from: string; reason: string }> = [];
    const hubPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubId,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
      onSecurityRejection: (info) => securityRejections.push(info),
    });
    cleanups.push(() => hubPort.stop());

    const receivedOnHub: CloudPortEnvelope[] = [];
    const tunnelResets: Array<{ peerId: string; reason: string }> = [];
    hubPort.onPeerMessage((_pid, env) => receivedOnHub.push(env));
    hubPort.onPeerTunnelReset((pid, reason) => tunnelResets.push({ peerId: pid, reason }));
    await hubPort.start();

    const peer1 = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId: hubId.fingerprint,
      hubPublicKeyPem: hubId.publicKeyPem,
      peerIdentity: peerId,
    });
    cleanups.push(() => peer1.close());
    await peer1.connect();

    // Send first authenticated message over active cipher
    peer1.sendEnvelope({ type: "msg", id: "m1", payload: { n: 1 }, timestamp: Date.now() });
    await waitFor(() => receivedOnHub.some((e) => e.id === "m1"));

    // Extract peer1's original handshake_hello wire payload from observed relay frames
    const origHelloFrame = observedFrames.find((f) => {
      if (f.fromId !== peerId.fingerprint) return false;
      try {
        const parsed = JSON.parse(f.rawPayload) as { data?: { type?: string } };
        return parsed.data?.type === "handshake_hello";
      } catch {
        return false;
      }
    });
    expect(origHelloFrame).toBeDefined();
    const origHelloData = (JSON.parse(origHelloFrame!.rawPayload) as { data: unknown }).data;

    // 1. Replay the EXACT SAME handshake_hello over the wire -> MUST be rejected (HANDSHAKE_NONCE_REPLAY)
    //    and MUST NOT kill peer1's active cipher!
    peer1.sendRawFrameToHub(origHelloData);
    await waitFor(() =>
      securityRejections.some((r) => r.reason === "HANDSHAKE_NONCE_REPLAY"),
    );

    // 2. Send a brand-new validly signed handshake_hello WITHOUT ever sending seq=1 cipher frame
    //    -> MUST stay in pendingCipher and NOT kill peer1's active cipher!
    const unpromoted = createSignedHandshakeHello({
      identity: peerId,
      role: "peer",
      roomId: hubId.fingerprint,
      expectedPeerFingerprint: hubId.fingerprint,
    });
    peer1.sendRawFrameToHub({
      type: "handshake_hello",
      hello: unpromoted.hello,
    });
    await new Promise((r) => setTimeout(r, 40));

    // Active cipher from peer1 STILL decrypts cleanly!
    peer1.sendEnvelope({ type: "msg", id: "m2", payload: { n: 2 }, timestamp: Date.now() });
    await waitFor(() => receivedOnHub.some((e) => e.id === "m2"));
    expect(receivedOnHub.find((e) => e.id === "m2")?.payload).toEqual({ n: 2 });
    expect(tunnelResets.length).toBe(0);

    // 3. Genuine peer reconnect (peer2) sends authenticated seq=1 cipher frame -> Hub promotes pendingCipher
    //    and emits onPeerTunnelReset("peer_replay", "PEER_REHANDSHAKE")!
    await peer1.close();
    const peer2 = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId: hubId.fingerprint,
      hubPublicKeyPem: hubId.publicKeyPem,
      peerIdentity: peerId,
    });
    cleanups.push(() => peer2.close());
    await peer2.connect();
    peer2.sendEnvelope({ type: "msg", id: "m3", payload: { n: 3 }, timestamp: Date.now() });
    await waitFor(() => receivedOnHub.some((e) => e.id === "m3"));
    expect(
      tunnelResets.some(
        (r) => r.peerId === "peer_replay" && r.reason === "PEER_REHANDSHAKE",
      ),
    ).toBe(true);
  });

  it("createHttpConnectProxyAgent handles immediate proxy TCP RST/FIN after HTTP 200 without uncaught TLSSocket errors", async () => {
    const startResettingConnectProxy = async (mode: "rst" | "fin") => {
      const server = net.createServer((socket) => {
        socket.on("error", () => {});
        let buf = "";
        socket.on("data", (chunk) => {
          buf += chunk.toString("latin1");
          if (buf.includes("\r\n\r\n")) {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => {
              if (mode === "rst") {
                socket.resetAndDestroy();
              } else {
                socket.end();
              }
            });
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      return `http://127.0.0.1:${port}`;
    };

    const uncaughtErrors: Error[] = [];
    const onUncaught = (err: Error) => uncaughtErrors.push(err);
    process.on("uncaughtException", onUncaught);
    cleanups.push(() => {
      process.removeListener("uncaughtException", onUncaught);
    });

    for (const mode of ["rst", "fin"] as const) {
      const proxyUrl = await startResettingConnectProxy(mode);
      const agent = createHttpConnectProxyAgent(proxyUrl, "wss:");

      // Fire 10 concurrent WebSocket dials AND 5 https.request dials through the resetting proxy
      const wsPromises = Array.from({ length: 10 }, () =>
        new Promise<Error>((resolve, reject) => {
          const ws = new WebSocket("wss://relay.example.test/ws", { agent });
          ws.once("open", () => {
            ws.terminate();
            reject(new Error("Expected wss connection through resetting proxy to fail"));
          });
          ws.once("error", (err) => {
            resolve(err);
          });
        }),
      );

      const httpsPromises = Array.from({ length: 5 }, () =>
        new Promise<Error>((resolve, reject) => {
          const req = https.request(
            {
              hostname: "relay.example.test",
              port: 443,
              path: "/health",
              method: "GET",
              agent,
            },
            () => {
              req.destroy();
              reject(new Error("Expected https request through resetting proxy to fail"));
            },
          );
          req.once("error", (err) => resolve(err));
          req.end();
        }),
      );

      const results = await Promise.all([...wsPromises, ...httpsPromises]);
      expect(results).toHaveLength(15);
      for (const err of results) {
        expect(err).toBeInstanceOf(Error);
      }
    }

    // Give any queued nextTick / IO callbacks a chance to fire and confirm ZERO uncaught exceptions
    await new Promise((r) => setTimeout(r, 50));
    expect(uncaughtErrors).toEqual([]);
  });
});
