import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { CloudPortEnvelope } from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  RELAY_TUNNEL_HTTP_CHUNK_BYTES,
  RelayTunnelService,
  type RelayTunnelServiceOptions,
} from "./relay-tunnel.js";

describe("RelayTunnelService http_cancel, chunked transfer pacing, and TARGET_BACKPRESSURE handling", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function createHarness(app: Hono, opts?: RelayTunnelServiceOptions) {
    const sentEnvelopes: CloudPortEnvelope[] = [];
    let peerMessageHandler: ((peerId: string, env: CloudPortEnvelope) => void) | null = null;
    let undeliverableHandler: ((peerId: string, reason: string) => void) | null = null;
    let bufferedBytes = 0;

    const fakeCtx = {
      cloudPortAllowed: false,
      cloudPort: {
        isEnabled: () => true,
        getBufferedAmount: () => bufferedBytes,
        sendToPeer: async (_peerId: string, env: CloudPortEnvelope) => {
          sentEnvelopes.push(env);
          return true;
        },
        disconnectPeer: () => {},
        onPeerMessage: (handler: (peerId: string, env: CloudPortEnvelope) => void) => {
          peerMessageHandler = handler;
          return () => {
            peerMessageHandler = null;
          };
        },
        onPeerTunnelReset: () => () => {},
        onPeerUndeliverable: (handler: (peerId: string, reason: string) => void) => {
          undeliverableHandler = handler;
          return () => {
            undeliverableHandler = null;
          };
        },
      },
      uiSockets: {
        disconnectPeer: () => {},
        touchPeerVirtualClients: () => {},
      },
      orchestrator: {
        getRelayPeer: (id: string) =>
          id === "peer-1"
            ? {
                peerId: "peer-1",
                fingerprint: "fp-1",
                status: "active",
              }
            : null,
        getClientDeviceByFingerprint: () => null,
      },
    } as unknown as HubContext;

    const tunnel = new RelayTunnelService(fakeCtx, () => app, "internal-secret", opts);
    tunnel.start();
    cleanups.push(() => tunnel.dispose());

    return {
      tunnel,
      sentEnvelopes,
      setBufferedBytes: (n: number) => {
        bufferedBytes = n;
      },
      emitFromPeer: (env: CloudPortEnvelope) => {
        peerMessageHandler?.("peer-1", env);
      },
      emitUndeliverable: (reason: string) => {
        undeliverableHandler?.("peer-1", reason);
      },
    };
  }

  it("stops chunk emission immediately when peer sends http_cancel mid-stream", async () => {
    // 6 chunks (1.5 MiB) of incompressible binary video data
    const videoBuf = Buffer.alloc(RELAY_TUNNEL_HTTP_CHUNK_BYTES * 6, 0x77);
    const app = new Hono();
    app.get("/video", () =>
      new Response(new Uint8Array(videoBuf), {
        status: 206,
        headers: { "content-type": "video/mp4" },
      }),
    );

    const h = createHarness(app, { chunkYieldMs: 40 });
    h.emitFromPeer({
      type: "http_req",
      id: "req_cancel_1",
      payload: { method: "GET", path: "/video" },
      timestamp: Date.now(),
    });

    // Wait until chunk 0 is emitted, then immediately cancel
    const waitDeadline = Date.now() + 2_000;
    while (
      !h.sentEnvelopes.some((e) => e.id === "req_cancel_1" && e.type === "http_res_chunk") &&
      Date.now() < waitDeadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }

    h.emitFromPeer({
      type: "http_cancel",
      id: "req_cancel_1",
      payload: { reason: "CLIENT_ABORTED" },
      timestamp: Date.now(),
    });

    await new Promise((r) => setTimeout(r, 180));
    const emittedChunks = h.sentEnvelopes.filter(
      (e) => e.id === "req_cancel_1" && e.type === "http_res_chunk",
    );
    // Must stop well short of all 6 chunks
    expect(emittedChunks.length).toBeGreaterThanOrEqual(1);
    expect(emittedChunks.length).toBeLessThan(4);
    expect(
      emittedChunks.some((e) => (e.payload as { final?: boolean })?.final === true),
    ).toBe(false);
  });

  it("serializes concurrent bulk chunked transfers per peer while allowing control APIs and tunnel_ping to interleave immediately", async () => {
    const bulkBuf = Buffer.alloc(RELAY_TUNNEL_HTTP_CHUNK_BYTES * 3, 0x33); // 3 chunks = 768 KiB
    const app = new Hono();
    app.get("/bulk-a", () =>
      new Response(new Uint8Array(bulkBuf), {
        status: 206,
        headers: { "content-type": "video/mp4" },
      }),
    );
    app.get("/bulk-b", () =>
      new Response(new Uint8Array(bulkBuf), {
        status: 206,
        headers: { "content-type": "video/mp4" },
      }),
    );
    app.get("/control", (c) => c.json({ ok: true }));

    const h = createHarness(app, { maxConcurrentChunkedPerPeer: 1, chunkYieldMs: 25 });

    // Launch two concurrent bulk video transfers
    h.emitFromPeer({
      type: "http_req",
      id: "req_bulk_a",
      payload: { method: "GET", path: "/bulk-a" },
      timestamp: Date.now(),
    });
    h.emitFromPeer({
      type: "http_req",
      id: "req_bulk_b",
      payload: { method: "GET", path: "/bulk-b" },
      timestamp: Date.now(),
    });

    // Wait for first chunk of bulk-a to emit, then issue control REST + tunnel_ping
    const startWait = Date.now() + 2_000;
    while (
      !h.sentEnvelopes.some((e) => e.id === "req_bulk_a" && e.type === "http_res_chunk") &&
      Date.now() < startWait
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }

    h.emitFromPeer({
      type: "http_req",
      id: "req_ctrl",
      payload: { method: "GET", path: "/control" },
      timestamp: Date.now(),
    });
    h.emitFromPeer({
      type: "tunnel_ping",
      id: "ping_ctrl",
      payload: { timestamp: Date.now() },
      timestamp: Date.now(),
    });

    // Wait for all transfers to complete
    const finishWait = Date.now() + 3_000;
    while (
      !h.sentEnvelopes.some(
        (e) =>
          e.id === "req_bulk_b" &&
          e.type === "http_res_chunk" &&
          (e.payload as { final?: boolean })?.final === true,
      ) &&
      Date.now() < finishWait
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const bulkAFinalIdx = h.sentEnvelopes.findIndex(
      (e) =>
        e.id === "req_bulk_a" &&
        e.type === "http_res_chunk" &&
        (e.payload as { final?: boolean })?.final === true,
    );
    const bulkBStartIdx = h.sentEnvelopes.findIndex(
      (e) => e.id === "req_bulk_b" && e.type === "http_res",
    );
    const ctrlResIdx = h.sentEnvelopes.findIndex(
      (e) => e.id === "req_ctrl" && e.type === "http_res",
    );
    const pongIdx = h.sentEnvelopes.findIndex(
      (e) => e.id === "ping_ctrl" && e.type === "tunnel_pong",
    );

    expect(bulkAFinalIdx).toBeGreaterThan(-1);
    expect(bulkBStartIdx).toBeGreaterThan(bulkAFinalIdx); // bulk-b waited for bulk-a slot!
    expect(ctrlResIdx).toBeGreaterThan(-1);
    expect(ctrlResIdx).toBeLessThan(bulkBStartIdx); // control REST interleaved BEFORE bulk-b!
    expect(pongIdx).toBeGreaterThan(-1);
    expect(pongIdx).toBeLessThan(bulkBStartIdx); // tunnel_ping interleaved BEFORE bulk-b!
  });

  it("halts active chunked transfer and emits fail-fast http_cancel on relay TARGET_BACKPRESSURE feedback", async () => {
    const videoBuf = Buffer.alloc(RELAY_TUNNEL_HTTP_CHUNK_BYTES * 5, 0x88);
    const app = new Hono();
    app.get("/video-bp", () =>
      new Response(new Uint8Array(videoBuf), {
        status: 206,
        headers: { "content-type": "video/mp4" },
      }),
    );

    const h = createHarness(app, { chunkYieldMs: 35, backpressureCooldownMs: 80 });
    h.emitFromPeer({
      type: "http_req",
      id: "req_bp_1",
      payload: { method: "GET", path: "/video-bp" },
      timestamp: Date.now(),
    });

    const waitDeadline = Date.now() + 2_000;
    while (
      !h.sentEnvelopes.some((e) => e.id === "req_bp_1" && e.type === "http_res_chunk") &&
      Date.now() < waitDeadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Relay signals TARGET_BACKPRESSURE
    h.emitUndeliverable("TARGET_BACKPRESSURE");

    await new Promise((r) => setTimeout(r, 150));
    const bpChunks = h.sentEnvelopes.filter(
      (e) => e.id === "req_bp_1" && e.type === "http_res_chunk",
    );
    const bpCancel = h.sentEnvelopes.find(
      (e) => e.id === "req_bp_1" && e.type === "http_cancel",
    );

    expect(bpChunks.length).toBeGreaterThanOrEqual(1);
    expect(bpChunks.length).toBeLessThan(4);
    expect(bpCancel).toBeTruthy();
    expect((bpCancel?.payload as { reason?: string })?.reason).toBe("TARGET_BACKPRESSURE");
  });
});
