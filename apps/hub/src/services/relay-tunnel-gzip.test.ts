import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  RELAY_TUNNEL_ACCEPT_ENCODING_HEADER,
  type CloudPortEnvelope,
  type RelayPeerRecord,
} from "@nous/protocol";
import {
  createBlindRelayServer,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
} from "@nous/cloud-relay";
import type { HubContext } from "../context.js";
import {
  acceptsRelayTunnelGzip,
  isCompressibleRelayTunnelContentType,
  RELAY_TUNNEL_HTTP_CHUNK_BYTES,
  RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES,
  RelayTunnelService,
} from "./relay-tunnel.js";

describe("RelayTunnelService conditional inner gzip compression", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function createFakeTunnel(app: Hono) {
    const sentEnvelopes: CloudPortEnvelope[] = [];
    const fakeCtx = {
      cloudPort: {
        isEnabled: () => true,
        getBufferedAmount: () => 0,
        sendToPeer: async (_peerId: string, env: CloudPortEnvelope) => {
          sentEnvelopes.push(env);
          return true;
        },
        disconnectPeer: () => {},
        onPeerMessage: () => () => {},
        onPeerTunnelReset: () => () => {},
      },
      uiSockets: {
        disconnectPeer: () => {},
        touchPeerVirtualClients: () => {},
      },
      orchestrator: {
        getRelayPeer: () => ({
          peerId: "peer-1",
          fingerprint: "fp-1",
          status: "active",
        }),
        getClientDeviceByFingerprint: () => null,
      },
    } as unknown as HubContext;

    const tunnel = new RelayTunnelService(fakeCtx, () => app, "internal-secret");
    const handleHttpRequest = (
      tunnel as unknown as {
        handleHttpRequest: (
          identity: { peerId: string; fingerprint: string },
          env: CloudPortEnvelope,
        ) => Promise<void>;
      }
    ).handleHttpRequest.bind(tunnel);

    return { tunnel, sentEnvelopes, handleHttpRequest };
  }

  it("parses x-nous-tunnel-accept-encoding case-insensitively and allowlists compressible content-types", () => {
    expect(acceptsRelayTunnelGzip(undefined)).toBe(false);
    expect(acceptsRelayTunnelGzip({})).toBe(false);
    expect(acceptsRelayTunnelGzip({ "x-nous-tunnel-accept-encoding": "gzip" })).toBe(true);
    expect(acceptsRelayTunnelGzip({ "X-Nous-Tunnel-Accept-Encoding": "deflate, GZIP;q=0.8" })).toBe(
      true,
    );
    expect(acceptsRelayTunnelGzip({ "x-nous-tunnel-accept-encoding": "gzip;q=0" })).toBe(false);
    expect(acceptsRelayTunnelGzip({ "x-nous-tunnel-accept-encoding": "br, deflate" })).toBe(false);

    // Compressible types
    expect(isCompressibleRelayTunnelContentType("application/json")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/json; charset=utf-8")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("text/plain")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("text/html; charset=utf-8")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/javascript")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/xml")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("image/svg+xml")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/x-ndjson")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/problem+json")).toBe(true);
    expect(isCompressibleRelayTunnelContentType("application/atom+xml")).toBe(true);

    // Non-compressible / already-compressed types
    for (const mime of [
      null,
      undefined,
      "",
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "video/mp4",
      "audio/mpeg",
      "application/gzip",
      "application/zip",
      "application/pdf",
      "application/octet-stream",
    ]) {
      expect(isCompressibleRelayTunnelContentType(mime)).toBe(false);
    }
  });

  it("negotiates opt-in gzip, strips internal negotiation header, and preserves legacy wire format", async () => {
    let observedInnerAcceptHeader: string | undefined = "sentinel";
    const bigJsonObj = {
      ok: true,
      records: Array.from({ length: 80 }, (_, idx) => ({
        id: `rec_${idx}`,
        title: "Repeated compressible JSON payload for relay tunnel",
      })),
    };
    const bigJsonStr = JSON.stringify(bigJsonObj);
    expect(Buffer.byteLength(bigJsonStr)).toBeGreaterThan(RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES);

    const exact1024Body = "x".repeat(RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES);
    const pngCompressible = Buffer.alloc(4096, 0x00);
    const preEncodedBody = gzipSync(Buffer.from(bigJsonStr, "utf8"));
    // High-entropy raw bytes declared as text/plain: gzip cannot shrink by >10%
    const incompressibleText = randomBytes(2048);

    const app = new Hono();
    app.get("/big-json", (c) => {
      observedInnerAcceptHeader = c.req.header(RELAY_TUNNEL_ACCEPT_ENCODING_HEADER);
      return c.json(bigJsonObj);
    });
    app.get("/small-json", (c) =>
      c.body(exact1024Body, 200, { "content-type": "text/plain; charset=utf-8" }),
    );
    app.get("/image-png", (c) =>
      c.body(pngCompressible, 200, { "content-type": "image/png" }),
    );
    app.get("/already-encoded", (c) =>
      c.body(preEncodedBody, 200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      }),
    );
    app.get("/incompressible", (c) =>
      c.body(incompressibleText, 200, { "content-type": "text/plain" }),
    );

    const { sentEnvelopes, handleHttpRequest } = createFakeTunnel(app);

    // 1. Legacy client (no x-nous-tunnel-accept-encoding header) -> uncompressed, NO bodyEncoding field
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_legacy",
        payload: { method: "GET", path: "/big-json" },
        timestamp: Date.now(),
      },
    );
    const legacyRes = sentEnvelopes.find((e) => e.id === "req_legacy")!;
    const legacyPayload = legacyRes.payload as Record<string, unknown>;
    expect(legacyPayload.bodyEncoding).toBeUndefined();
    expect("bodyEncoding" in legacyPayload).toBe(false);
    expect(legacyPayload.chunked).toBe(false);
    expect(legacyPayload.totalBytes).toBe(Buffer.byteLength(bigJsonStr));
    expect(Buffer.from(String(legacyPayload.bodyB64), "base64").toString("utf8")).toBe(bigJsonStr);

    // 2. Opt-in gzip client -> compressed, bodyEncoding="gzip", header stripped from inner Hono req
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_gzip",
        payload: {
          method: "GET",
          path: "/big-json",
          headers: { "X-Nous-Tunnel-Accept-Encoding": "gzip" },
        },
        timestamp: Date.now(),
      },
    );
    expect(observedInnerAcceptHeader).toBeUndefined();
    const gzipRes = sentEnvelopes.find((e) => e.id === "req_gzip")!;
    const gzipPayload = gzipRes.payload as Record<string, unknown>;
    expect(gzipPayload.bodyEncoding).toBe("gzip");
    expect(gzipPayload.chunked).toBe(false);
    const compressedWire = Buffer.from(String(gzipPayload.bodyB64), "base64");
    expect(gzipPayload.totalBytes).toBe(compressedWire.byteLength);
    expect(compressedWire.byteLength).toBeLessThan(Math.floor(Buffer.byteLength(bigJsonStr) * 0.9));
    expect(gunzipSync(compressedWire).toString("utf8")).toBe(bigJsonStr);

    // 3. Small payload (== 1024 bytes) -> skipped
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_small",
        payload: {
          method: "GET",
          path: "/small-json",
          headers: { [RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]: "gzip" },
        },
        timestamp: Date.now(),
      },
    );
    const smallPayload = sentEnvelopes.find((e) => e.id === "req_small")!
      .payload as Record<string, unknown>;
    expect(smallPayload.bodyEncoding).toBeUndefined();
    expect(smallPayload.totalBytes).toBe(1024);

    // 4. Non-compressible media (image/png) -> skipped even though zeros compress to ~40 bytes
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_png",
        payload: {
          method: "GET",
          path: "/image-png",
          headers: { [RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]: "gzip" },
        },
        timestamp: Date.now(),
      },
    );
    const pngPayload = sentEnvelopes.find((e) => e.id === "req_png")!
      .payload as Record<string, unknown>;
    expect(pngPayload.bodyEncoding).toBeUndefined();
    expect(pngPayload.totalBytes).toBe(pngCompressible.byteLength);

    // 5. Response with existing content-encoding -> skipped
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_pre_encoded",
        payload: {
          method: "GET",
          path: "/already-encoded",
          headers: { [RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]: "gzip" },
        },
        timestamp: Date.now(),
      },
    );
    const preEncodedPayload = sentEnvelopes.find((e) => e.id === "req_pre_encoded")!
      .payload as Record<string, unknown>;
    expect(preEncodedPayload.bodyEncoding).toBeUndefined();

    // 6. Incompressible text (compressed >= 90% of raw) -> skipped
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_incomp",
        payload: {
          method: "GET",
          path: "/incompressible",
          headers: { [RELAY_TUNNEL_ACCEPT_ENCODING_HEADER]: "gzip" },
        },
        timestamp: Date.now(),
      },
    );
    const incompPayload = sentEnvelopes.find((e) => e.id === "req_incomp")!
      .payload as Record<string, unknown>;
    expect(incompPayload.bodyEncoding).toBeUndefined();
    expect(Buffer.from(String(incompPayload.bodyB64), "base64").equals(incompressibleText)).toBe(
      true,
    );
  });

  it("round-trips both single-frame and multi-chunk compressed JSON end-to-end with E2eeRelayPeerClient", async () => {
    const relay = createBlindRelayServer({ port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_e2e_gzip",
      label: "E2E Gzip Peer",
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

    // Build a JSON payload whose gzipped size is > 256 KiB AND < 90% of uncompressed size
    // Mix random base64 (takes space after gzip) with structured repeated JSON fields (keeps ratio < 0.9)
    const multiChunkRecords = Array.from({ length: 950 }, (_, i) => ({
      index: i,
      category: "relay_tunnel_multi_chunk_compression_verification_entry",
      status: "completed",
      summary: "This repeated structured field guarantees compression ratio well below 90 percent.",
      entropy: randomBytes(320).toString("base64"),
    }));
    const multiChunkJson = JSON.stringify({ ok: true, count: multiChunkRecords.length, records: multiChunkRecords });
    const expectedMultiGz = gzipSync(Buffer.from(multiChunkJson, "utf8"), { level: 6 });
    expect(expectedMultiGz.byteLength).toBeGreaterThan(RELAY_TUNNEL_HTTP_CHUNK_BYTES);
    expect(expectedMultiGz.byteLength).toBeLessThan(Math.floor(Buffer.byteLength(multiChunkJson) * 0.9));

    const singleJson = JSON.stringify({
      ok: true,
      items: Array.from({ length: 60 }, (_, i) => ({ id: i, label: "single-frame-gzip-item" })),
    });

    const app = new Hono();
    app.get("/single", (c) => c.body(singleJson, 200, { "content-type": "application/json" }));
    app.get("/multi", (c) => c.body(multiChunkJson, 200, { "content-type": "application/json" }));

    const fakeCtx = {
      cloudPort,
      uiSockets: {
        disconnectPeer: () => {},
        touchPeerVirtualClients: () => {},
      },
      orchestrator: {
        getRelayPeer: (id: string) => (id === peerRec.peerId ? peerRec : null),
        getClientDeviceByFingerprint: () => null,
      },
    } as unknown as HubContext;

    const tunnel = new RelayTunnelService(fakeCtx, () => app, "internal-secret");
    tunnel.start();
    cleanups.push(() => tunnel.dispose());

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

    const observedInbound: CloudPortEnvelope[] = [];
    peerClient.onMessage((env) => observedInbound.push(env));

    // Single-frame compressed round-trip
    const singleRes = await peerClient.requestHttp("GET", "/single");
    expect(singleRes.status).toBe(200);
    expect(singleRes.text()).toBe(singleJson);
    const singleWire = observedInbound.find((e) => e.type === "http_res");
    expect((singleWire?.payload as Record<string, unknown>)?.bodyEncoding).toBe("gzip");
    expect((singleWire?.payload as Record<string, unknown>)?.chunked).toBe(false);

    // Multi-chunk compressed round-trip (>256 KiB compressed -> >=2 chunks)
    observedInbound.length = 0;
    const multiRes = await peerClient.requestHttp("GET", "/multi");
    expect(multiRes.status).toBe(200);
    expect(multiRes.text()).toBe(multiChunkJson);
    const multiHeader = observedInbound.find((e) => e.type === "http_res");
    const multiChunks = observedInbound.filter((e) => e.type === "http_res_chunk");
    expect((multiHeader?.payload as Record<string, unknown>)?.bodyEncoding).toBe("gzip");
    expect((multiHeader?.payload as Record<string, unknown>)?.chunked).toBe(true);
    expect((multiHeader?.payload as Record<string, unknown>)?.totalBytes).toBe(
      expectedMultiGz.byteLength,
    );
    expect(multiChunks.length).toBeGreaterThanOrEqual(2);
  });
});
