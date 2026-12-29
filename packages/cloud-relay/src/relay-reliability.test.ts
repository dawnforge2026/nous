import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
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
});
