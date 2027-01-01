import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  RELAY_TUNNEL_ACCEPT_ENCODING_HEADER,
  RelayTunnelHttpResPayloadSchema,
  type CloudPortEnvelope,
  type RelayPeerRecord,
} from "@nous/protocol";
import {
  createBlindRelayServer,
  DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS,
  DEFAULT_RELAY_MAX_DECOMPRESSED_HTTP_BYTES,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
} from "./index.js";

describe("@nous/cloud-relay: inner gzip tunnel responses & 20s keepalive default", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("sets DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS to 20_000 on both CloudPort and PeerClient", () => {
    expect(DEFAULT_RELAY_KEEPALIVE_INTERVAL_MS).toBe(20_000);
    expect(DEFAULT_RELAY_MAX_DECOMPRESSED_HTTP_BYTES).toBe(16 * 1024 * 1024);

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: "ws://127.0.0.1:1",
      identity: hubId,
      allowLocalInsecureWs: true,
      resolvePeer: () => null,
      listPeers: () => [],
    });
    const peerClient = new E2eeRelayPeerClient({
      relayUrl: "ws://127.0.0.1:1",
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      allowLocalInsecureWs: true,
    });

    expect((cloudPort as unknown as { keepaliveIntervalMs: number }).keepaliveIntervalMs).toBe(
      20_000,
    );
    expect((peerClient as unknown as { keepaliveIntervalMs: number }).keepaliveIntervalMs).toBe(
      20_000,
    );
  });

  it("protocol schema accepts optional bodyEncoding='gzip' while preserving legacy payloads", () => {
    const legacy = RelayTunnelHttpResPayloadSchema.parse({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyB64: Buffer.from("{}").toString("base64"),
      chunked: false,
      totalBytes: 2,
    });
    expect(legacy.bodyEncoding).toBeUndefined();

    const gzipped = RelayTunnelHttpResPayloadSchema.parse({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyB64: gzipSync(Buffer.from("{}")).toString("base64"),
      bodyEncoding: "gzip",
      chunked: false,
    });
    expect(gzipped.bodyEncoding).toBe("gzip");

    expect(
      RelayTunnelHttpResPayloadSchema.safeParse({
        status: 200,
        headers: {},
        bodyEncoding: "br",
        chunked: false,
      }).success,
    ).toBe(false);
  });

  it("advertises x-nous-tunnel-accept-encoding: gzip and decompresses single-frame and multi-chunk gzip responses", async () => {
    const relay = createBlindRelayServer({ port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_gzip_1",
      label: "Gzip Peer",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      identity: hubId,
      allowLocalInsecureWs: true,
      keepaliveIntervalMs: 0,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
    });
    cleanups.push(() => cloudPort.stop());

    const observedReqHeaders: Array<Record<string, string> | undefined> = [];
    const singlePlain = Buffer.from(
      JSON.stringify({ ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: "hello-gzip" })) }),
      "utf8",
    );
    const chunkedPlain = Buffer.from(
      JSON.stringify({
        ok: true,
        entries: Array.from({ length: 500 }, (_, i) => ({ idx: i, msg: `chunked-gzip-payload-${i}` })),
      }),
      "utf8",
    );

    cloudPort.onPeerMessage((pid, env: CloudPortEnvelope) => {
      if (env.type !== "http_req") return;
      const payload = env.payload as { path?: string; headers?: Record<string, string> };
      observedReqHeaders.push(payload.headers);

      if (payload.path === "/single-gzip") {
        const gz = gzipSync(singlePlain, { level: 6 });
        void cloudPort.sendToPeer(pid, {
          type: "http_res",
          id: env.id,
          payload: {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyB64: gz.toString("base64"),
            bodyEncoding: "gzip",
            chunked: false,
            totalBytes: gz.byteLength,
          },
          timestamp: Date.now(),
        });
        return;
      }

      if (payload.path === "/chunked-gzip") {
        const gz = gzipSync(chunkedPlain, { level: 6 });
        const mid = Math.max(1, Math.floor(gz.byteLength / 2));
        const part0 = gz.subarray(0, mid);
        const part1 = gz.subarray(mid);
        void (async () => {
          await cloudPort.sendToPeer(pid, {
            type: "http_res",
            id: env.id,
            payload: {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyEncoding: "gzip",
              chunked: true,
              totalBytes: gz.byteLength,
              totalChunks: 2,
            },
            timestamp: Date.now(),
          });
          await cloudPort.sendToPeer(pid, {
            type: "http_res_chunk",
            id: env.id,
            payload: { seq: 0, dataB64: part0.toString("base64"), final: false },
            timestamp: Date.now(),
          });
          await cloudPort.sendToPeer(pid, {
            type: "http_res_chunk",
            id: env.id,
            payload: { seq: 1, dataB64: part1.toString("base64"), final: true },
            timestamp: Date.now(),
          });
        })();
        return;
      }

      if (payload.path === "/legacy-raw") {
        const raw = Buffer.from(JSON.stringify({ legacy: true }), "utf8");
        void cloudPort.sendToPeer(pid, {
          type: "http_res",
          id: env.id,
          payload: {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyB64: raw.toString("base64"),
            chunked: false,
            totalBytes: raw.byteLength,
          },
          timestamp: Date.now(),
        });
      }
    });

    await cloudPort.start();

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

    const singleRes = await peerClient.requestHttp("GET", "/single-gzip");
    expect(singleRes.status).toBe(200);
    expect(singleRes.body.equals(singlePlain)).toBe(true);

    const chunkedRes = await peerClient.requestHttp("GET", "/chunked-gzip", {
      headers: { "x-custom": "keep-me" },
    });
    expect(chunkedRes.status).toBe(200);
    expect(chunkedRes.body.equals(chunkedPlain)).toBe(true);

    const legacyRes = await peerClient.requestHttp("GET", "/legacy-raw");
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.json()).toEqual({ legacy: true });

    expect(observedReqHeaders).toHaveLength(3);
    expect(observedReqHeaders[0]?.[RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]).toBe("gzip");
    expect(observedReqHeaders[1]?.[RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]).toBe("gzip");
    expect(observedReqHeaders[1]?.["x-custom"]).toBe("keep-me");
  });

  it("rejects corrupt gzip, unsupported bodyEncoding, and zip-bomb payloads cleanly", () => {
    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();

    const driveEnvelope = (
      client: E2eeRelayPeerClient,
      reqId: string,
      envelopes: CloudPortEnvelope[],
    ): { res: unknown; err: Error | null } => {
      let res: unknown = null;
      let err: Error | null = null;
      const internal = client as unknown as {
        pendingHttp: Map<string, Record<string, unknown>>;
        handleTunnelEnvelope: (env: CloudPortEnvelope) => void;
      };
      const timer = setTimeout(() => {}, 10_000);
      timer.unref?.();
      internal.pendingHttp.set(reqId, {
        status: 0,
        headers: {},
        chunked: false,
        chunks: new Map<number, Buffer>(),
        timer,
        resolve: (v: unknown) => {
          res = v;
        },
        reject: (e: Error) => {
          err = e;
        },
      });
      for (const env of envelopes) {
        internal.handleTunnelEnvelope(env);
      }
      return { res, err };
    };

    const client = new E2eeRelayPeerClient({
      relayUrl: "ws://127.0.0.1:1",
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      allowLocalInsecureWs: true,
    });

    // 1. Corrupt single-frame gzip
    const corruptBuf = Buffer.from("definitely-not-valid-gzip-bytes", "utf8");
    const rCorrupt = driveEnvelope(client, "req_corrupt_single", [
      {
        type: "http_res",
        id: "req_corrupt_single",
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyB64: corruptBuf.toString("base64"),
          bodyEncoding: "gzip",
          chunked: false,
          totalBytes: corruptBuf.byteLength,
        },
        timestamp: Date.now(),
      },
    ]);
    expect(rCorrupt.res).toBeNull();
    expect(rCorrupt.err?.message).toContain("RELAY_DECOMPRESS_ERROR");

    // 2. Corrupt multi-chunk gzip
    const rCorruptChunk = driveEnvelope(client, "req_corrupt_chunk", [
      {
        type: "http_res",
        id: "req_corrupt_chunk",
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyEncoding: "gzip",
          chunked: true,
          totalBytes: corruptBuf.byteLength,
          totalChunks: 1,
        },
        timestamp: Date.now(),
      },
      {
        type: "http_res_chunk",
        id: "req_corrupt_chunk",
        payload: { seq: 0, dataB64: corruptBuf.toString("base64"), final: true },
        timestamp: Date.now(),
      },
    ]);
    expect(rCorruptChunk.res).toBeNull();
    expect(rCorruptChunk.err?.message).toContain("RELAY_DECOMPRESS_ERROR");

    // 3. Unsupported bodyEncoding
    const rUnsupported = driveEnvelope(client, "req_unsupported", [
      {
        type: "http_res",
        id: "req_unsupported",
        payload: {
          status: 200,
          headers: {},
          bodyB64: Buffer.from("abc").toString("base64"),
          bodyEncoding: "br",
          chunked: false,
          totalBytes: 3,
        },
        timestamp: Date.now(),
      },
    ]);
    expect(rUnsupported.res).toBeNull();
    expect(rUnsupported.err?.message).toContain("RELAY_UNSUPPORTED_BODY_ENCODING");

    // 4. Zip-bomb exceeding default 16 MiB cap (~17 MiB of zeros compresses to ~17 KiB)
    const zipBomb17MiB = gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x41), { level: 9 });
    expect(zipBomb17MiB.byteLength).toBeLessThan(64 * 1024);
    const rZipBomb = driveEnvelope(client, "req_zipbomb_default", [
      {
        type: "http_res",
        id: "req_zipbomb_default",
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyB64: zipBomb17MiB.toString("base64"),
          bodyEncoding: "gzip",
          chunked: false,
          totalBytes: zipBomb17MiB.byteLength,
        },
        timestamp: Date.now(),
      },
    ]);
    expect(rZipBomb.res).toBeNull();
    expect(rZipBomb.err?.message).toContain("RELAY_DECOMPRESS_LIMIT_EXCEEDED");

    // 5. Zip-bomb on chunked path with custom tight cap
    const tightClient = new E2eeRelayPeerClient({
      relayUrl: "ws://127.0.0.1:1",
      peerIdentity: peerId,
      hubPublicKeyPem: hubId.publicKeyPem,
      allowLocalInsecureWs: true,
      maxDecompressedHttpBytes: 4096,
    });
    const smallBomb = gzipSync(Buffer.alloc(16_384, 0x42), { level: 9 });
    const rTightBomb = driveEnvelope(tightClient, "req_zipbomb_chunked", [
      {
        type: "http_res",
        id: "req_zipbomb_chunked",
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyEncoding: "gzip",
          chunked: true,
          totalBytes: smallBomb.byteLength,
          totalChunks: 1,
        },
        timestamp: Date.now(),
      },
      {
        type: "http_res_chunk",
        id: "req_zipbomb_chunked",
        payload: { seq: 0, dataB64: smallBomb.toString("base64"), final: true },
        timestamp: Date.now(),
      },
    ]);
    expect(rTightBomb.res).toBeNull();
    expect(rTightBomb.err?.message).toContain("RELAY_DECOMPRESS_LIMIT_EXCEEDED");
  });
});
