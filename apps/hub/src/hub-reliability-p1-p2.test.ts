import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "./hub-server.js";
import {
  RELAY_TUNNEL_HTTP_MAX_RESPONSE_BYTES,
  RelayTunnelService,
} from "./services/relay-tunnel.js";
import {
  MOBILE_WS_MAX_EARLY_FRAME_BYTES,
  MOBILE_WS_MAX_EARLY_FRAMES,
  MobileStreamProxy,
} from "./ws/mobile-stream.js";

class FakeWs extends EventEmitter {
  public readonly OPEN = 1;
  public readyState = 1;
  public bufferedAmount = 0;
  public sent: string[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;

  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = { code, reason };
    this.emit("close");
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
  ping() {}
}

describe("@nous/hub P1/P2 Reliability: Relay HTTP limit, Session/Device cleanup, Mobile earlyFrames cap", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  }

  async function startHub() {
    const dir = makeDir("nous-hub-p1p2");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      apiToken: "test-admin-token-p1p2",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    await hub.start();
    cleanups.push(() => hub.stop());
    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-local",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "alpha-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    const headers = {
      authorization: "Bearer test-admin-token-p1p2",
      "content-type": "application/json",
    };
    return { dir, hub, bot, baseUrl: `http://127.0.0.1:${hub.port}`, headers };
  }

  it("P1 RelayTunnelService enforces max HTTP response body bytes (with and without Content-Length) and cancels oversized streams", async () => {
    expect(RELAY_TUNNEL_HTTP_MAX_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
    const { hub } = await startHub();
    const ctx = (hub as unknown as { ctx: import("./context.js").HubContext }).ctx;

    let streamChunksEmitted = 0;
    let streamCancelled = false;
    let declaredStreamCancelled = false;

    const testApp = new Hono();
    testApp.get("/ok", (c) => c.json({ ok: true, payload: "a".repeat(256) }));
    testApp.get("/big-head", () => {
      return new Response(null, {
        status: 200,
        headers: { "content-length": "99999999" },
      });
    });
    testApp.get("/oversized-declared", () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024).fill(65));
        },
        cancel() {
          declaredStreamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "5000",
        },
      });
    });
    testApp.get("/oversized-stream", () => {
      streamChunksEmitted = 0;
      streamCancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          streamChunksEmitted += 1;
          if (streamChunksEmitted > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(400).fill(66));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    });

    const sentEnvelopes: Array<{ type: string; id?: string; payload?: Record<string, unknown> }> = [];
    const fakeCloudPort = {
      isEnabled: () => true,
      getBufferedAmount: () => 0,
      sendToPeer: async (_peerId: string, env: { type: string; id?: string; payload?: Record<string, unknown> }) => {
        sentEnvelopes.push(env);
        return true;
      },
      onPeerMessage: () => () => {},
      onPeerTunnelReset: () => () => {},
    };
    const tunnelCtx = { ...ctx, cloudPort: fakeCloudPort };
    const tunnel = new RelayTunnelService(
      tunnelCtx as unknown as import("./context.js").HubContext,
      () => testApp,
      "internal-secret",
      { maxHttpResponseBytes: 1024 },
    );

    const handleHttpRequest = (
      tunnel as unknown as {
        handleHttpRequest: (
          identity: { peerId: string; fingerprint: string },
          env: unknown,
        ) => Promise<void>;
      }
    ).handleHttpRequest.bind(tunnel);

    // 1. Response within limit succeeds cleanly
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      { type: "http_req", id: "req_ok", payload: { method: "GET", path: "/ok" }, timestamp: Date.now() },
    );
    const okMsg = sentEnvelopes.find((e) => e.id === "req_ok")!;
    expect(okMsg.type).toBe("http_res");
    expect(okMsg.payload?.status).toBe(200);
    expect(okMsg.payload?.chunked).toBe(false);
    const okJson = JSON.parse(Buffer.from(String(okMsg.payload?.bodyB64), "base64").toString("utf8")) as {
      ok: boolean;
    };
    expect(okJson.ok).toBe(true);

    // 2. Oversized response with Content-Length header rejected upfront & stream cancelled
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_declared",
        payload: { method: "GET", path: "/oversized-declared" },
        timestamp: Date.now(),
      },
    );
    const declaredMsg = sentEnvelopes.find((e) => e.id === "req_declared")!;
    expect(declaredMsg.type).toBe("http_res");
    expect(declaredMsg.payload?.status).toBe(502);
    expect(declaredMsg.payload?.chunked).toBe(false);
    expect(declaredStreamCancelled).toBe(true);
    const declaredErr = JSON.parse(
      Buffer.from(String(declaredMsg.payload?.bodyB64), "base64").toString("utf8"),
    ) as { error: string; maxBytes: number };
    expect(declaredErr.error).toBe("RELAY_RESPONSE_TOO_LARGE");
    expect(declaredErr.maxBytes).toBe(1024);

    // 3. Oversized streaming response WITHOUT Content-Length aborts early once >1024 bytes
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_stream",
        payload: { method: "GET", path: "/oversized-stream" },
        timestamp: Date.now(),
      },
    );
    const streamMsg = sentEnvelopes.find((e) => e.id === "req_stream")!;
    expect(streamMsg.type).toBe("http_res");
    expect(streamMsg.payload?.status).toBe(502);
    expect(streamMsg.payload?.chunked).toBe(false);
    expect(streamCancelled).toBe(true);
    // 3 chunks of 400 bytes = 1200 > 1024 -> stopped well before all 20 chunks!
    expect(streamChunksEmitted).toBeLessThanOrEqual(4);
    const streamErr = JSON.parse(
      Buffer.from(String(streamMsg.payload?.bodyB64), "base64").toString("utf8"),
    ) as { error: string };
    expect(streamErr.error).toBe("RELAY_RESPONSE_TOO_LARGE");

    // 4. HEAD response with large Content-Length and empty body succeeds (not rejected)
    await handleHttpRequest(
      { peerId: "peer-1", fingerprint: "fp-1" },
      {
        type: "http_req",
        id: "req_head",
        payload: { method: "HEAD", path: "/big-head" },
        timestamp: Date.now(),
      },
    );
    const headMsg = sentEnvelopes.find((e) => e.id === "req_head")!;
    expect(headMsg.payload?.status).toBe(200);
    expect(headMsg.payload?.chunked).toBe(false);
  });

  it("P2 archiving/closing sessions cleans up all HubServer and ControlledToolGateway per-session maps, and revoking devices prunes deviceLastSeenTouchAt", async () => {
    const { hub, bot, baseUrl, headers } = await startHub();
    const sArchive = hub.orchestrator.createSession({ botId: bot.id, title: "Archive Cleanup" });
    const sKeep = hub.orchestrator.createSession({ botId: bot.id, title: "Still Active" });
    const ws = hub.orchestrator.createWorkstream({ title: "Archive WS" });
    const sWs = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "WS Session Cleanup",
    });

    // Populate HubServer per-session maps/sets for sArchive, sWs, and sKeep
    const hubInternal = hub as unknown as {
      sessionLastCwd: Map<string, string>;
      sessionBriefHashes: Map<string, string>;
      sessionKnowledgeHashes: Map<string, string>;
      injectedMemoryKeys: Map<string, Map<string, string>>;
      pendingPitfallHints: Map<string, string[]>;
      hintedPitfallKeysBySession: Map<string, Set<string>>;
      toolCallCategoriesBySession: Map<string, Map<string, string>>;
      childReportFlushInFlight: Set<string>;
      takeoverResumeInFlight: Set<string>;
      decisionResumeInFlight: Set<string>;
      deviceLastSeenTouchAt: Map<string, number>;
    };
    for (const sid of [sArchive.id, sWs.id, sKeep.id]) {
      hubInternal.sessionLastCwd.set(sid, "/tmp/work");
      hubInternal.sessionBriefHashes.set(sid, "hash-brief");
      hubInternal.sessionKnowledgeHashes.set(sid, "hash-know");
      hubInternal.injectedMemoryKeys.set(sid, new Map([["k1", "h1"]]));
      hubInternal.pendingPitfallHints.set(sid, ["hint-1"]);
      hubInternal.hintedPitfallKeysBySession.set(sid, new Set(["pitfall-1"]));
      hubInternal.toolCallCategoriesBySession.set(sid, new Map([["tc-1", "read"]]));
      hubInternal.childReportFlushInFlight.add(sid);
      hubInternal.takeoverResumeInFlight.add(sid);
      hubInternal.decisionResumeInFlight.add(sid);
    }

    // Populate ControlledToolGateway per-session state (readiness, cached token, sessionAllowedL2, pending approval)
    hub.tools.registerTool(
      {
        name: "test_cleanup_l2",
        description: "Test cleanup L2 tool",
        level: "L2",
        group: "core",
        inputSchema: { type: "object", properties: {} },
      },
      async () => ({ ok: true }),
    );
    for (const sid of [sArchive.id, sWs.id, sKeep.id]) {
      await hub.tools.handleMcpJsonRpc(sid, { jsonrpc: "2.0", id: 1, method: "initialize" });
      hub.tools.signSessionToken(sid);
      (hub.tools as unknown as { sessionAllowedL2: Set<string> }).sessionAllowedL2.add(
        `${sid}:test_cleanup_l2:*`,
      );
    }
    const pendingToolPromise = hub.tools.invokeTool(sArchive.id, "test_cleanup_l2", {
      unique: true,
    });
    // Actually invoke a distinct non-cached L2 tool so it creates a pending approval
    hub.tools.registerTool(
      {
        name: "test_cleanup_pending_l2",
        description: "Pending L2",
        level: "L2",
        allowSessionCache: false,
        group: "core",
        inputSchema: { type: "object", properties: {} },
      },
      async () => ({ ok: true }),
    );
    const pendingApprovalCall = hub.tools.invokeTool(sArchive.id, "test_cleanup_pending_l2", {});
    await new Promise((r) => setTimeout(r, 15));
    await pendingToolPromise; // cached one resolves immediately

    const toolsInternal = hub.tools as unknown as {
      mcpSessionReadiness: Map<string, unknown>;
      cachedSessionTokens: Map<string, unknown>;
      sessionAllowedL2: Set<string>;
      pendingApprovals: Map<string, { sessionId: string }>;
    };
    expect(toolsInternal.mcpSessionReadiness.has(sArchive.id)).toBe(true);
    expect(toolsInternal.cachedSessionTokens.has(sArchive.id)).toBe(true);
    expect(toolsInternal.sessionAllowedL2.has(`${sArchive.id}:test_cleanup_l2:*`)).toBe(true);
    expect([...toolsInternal.pendingApprovals.values()].some((p) => p.sessionId === sArchive.id)).toBe(true);

    // 1. Archive sArchive -> MUST clean all per-session maps in HubServer & ControlledToolGateway
    hub.orchestrator.updateSession(sArchive.id, { archived: true });

    const pendingOutcome = await pendingApprovalCall;
    expect(pendingOutcome.ok).toBe(false);
    expect(pendingOutcome.error).toContain("L2_APPROVAL_REJECTED");

    expect(hubInternal.sessionLastCwd.has(sArchive.id)).toBe(false);
    expect(hubInternal.sessionBriefHashes.has(sArchive.id)).toBe(false);
    expect(hubInternal.sessionKnowledgeHashes.has(sArchive.id)).toBe(false);
    expect(hubInternal.injectedMemoryKeys.has(sArchive.id)).toBe(false);
    expect(hubInternal.pendingPitfallHints.has(sArchive.id)).toBe(false);
    expect(hubInternal.hintedPitfallKeysBySession.has(sArchive.id)).toBe(false);
    expect(hubInternal.toolCallCategoriesBySession.has(sArchive.id)).toBe(false);
    expect(hubInternal.childReportFlushInFlight.has(sArchive.id)).toBe(false);
    expect(hubInternal.takeoverResumeInFlight.has(sArchive.id)).toBe(false);
    expect(hubInternal.decisionResumeInFlight.has(sArchive.id)).toBe(false);

    expect(toolsInternal.mcpSessionReadiness.has(sArchive.id)).toBe(false);
    expect(toolsInternal.cachedSessionTokens.has(sArchive.id)).toBe(false);
    expect(toolsInternal.sessionAllowedL2.has(`${sArchive.id}:test_cleanup_l2:*`)).toBe(false);
    expect([...toolsInternal.pendingApprovals.values()].some((p) => p.sessionId === sArchive.id)).toBe(false);

    // Active sibling session sKeep MUST remain untouched
    expect(hubInternal.sessionLastCwd.has(sKeep.id)).toBe(true);
    expect(toolsInternal.mcpSessionReadiness.has(sKeep.id)).toBe(true);
    expect(toolsInternal.cachedSessionTokens.has(sKeep.id)).toBe(true);
    expect(toolsInternal.sessionAllowedL2.has(`${sKeep.id}:test_cleanup_l2:*`)).toBe(true);

    // 2. Archive workstream with closeSessions: true -> cleans sWs maps too
    hub.orchestrator.archiveWorkstream(ws.id, { closeSessions: true });
    expect(hubInternal.sessionLastCwd.has(sWs.id)).toBe(false);
    expect(hubInternal.childReportFlushInFlight.has(sWs.id)).toBe(false);
    expect(toolsInternal.mcpSessionReadiness.has(sWs.id)).toBe(false);
    expect(toolsInternal.sessionAllowedL2.has(`${sWs.id}:test_cleanup_l2:*`)).toBe(false);

    // 3. deviceLastSeenTouchAt pruning on device revocation (REST + direct orchestrator + maintenance sweep)
    const pairDevice = async (label: string) => {
      const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers,
        body: JSON.stringify({ label }),
      });
      expect(ticketRes.status).toBe(201);
      const ticketJson = (await ticketRes.json()) as { ticket: string };
      const devId = generateIdentityKeyPair();
      const sig = signDevicePairing({
        identity: devId,
        ticket: ticketJson.ticket,
        label,
        platform: "ios",
      });
      const claimRes = await fetch(`${baseUrl}/api/v1/devices/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket: ticketJson.ticket,
          label,
          platform: "ios",
          publicKeyPem: devId.publicKeyPem,
          signatureB64: sig,
        }),
      });
      expect(claimRes.status).toBe(201);
      return (await claimRes.json()) as {
        device: { deviceId: string };
        deviceToken: string;
      };
    };

    const dev1 = await pairDevice("Phone Revoke REST");
    const dev2 = await pairDevice("Phone Stay Active");
    // Authenticate both devices so deviceLastSeenTouchAt populates both entries
    const ping1 = await fetch(`${baseUrl}/api/v1/sessions`, {
      headers: { authorization: `Bearer ${dev1.deviceToken}` },
    });
    expect(ping1.status).toBe(200);
    const ping2 = await fetch(`${baseUrl}/api/v1/sessions`, {
      headers: { authorization: `Bearer ${dev2.deviceToken}` },
    });
    expect(ping2.status).toBe(200);

    expect(hubInternal.deviceLastSeenTouchAt.has(dev1.device.deviceId)).toBe(true);
    expect(hubInternal.deviceLastSeenTouchAt.has(dev2.device.deviceId)).toBe(true);

    // Revoke dev1 via REST -> IMMEDIATELY pruned from deviceLastSeenTouchAt
    const revokeRes = await fetch(`${baseUrl}/api/v1/devices/${dev1.device.deviceId}/revoke`, {
      method: "POST",
      headers,
    });
    expect(revokeRes.status).toBe(200);
    expect(hubInternal.deviceLastSeenTouchAt.has(dev1.device.deviceId)).toBe(false);
    expect(hubInternal.deviceLastSeenTouchAt.has(dev2.device.deviceId)).toBe(true);

    // Maintenance sweep prunes stale TTL entries and orphaned non-existent device IDs
    hubInternal.deviceLastSeenTouchAt.set("dev_deleted_ghost", Date.now());
    hubInternal.deviceLastSeenTouchAt.set(dev2.device.deviceId, Date.now() - 2 * 60 * 60_000);
    const pruned = hub.pruneDeviceLastSeenCache(Date.now());
    expect(pruned).toBe(2);
    expect(hubInternal.deviceLastSeenTouchAt.size).toBe(0);
  });

  it("P2 MobileStreamProxy caps viewer.earlyFrames by count & bytes and closes with 1008 without fabricating synthetic acks", async () => {
    const sentNotifications: Array<{ method: string; params: unknown }> = [];
    const stopCalls: Array<Record<string, unknown>> = [];
    let resolveStreamStart!: (val: unknown) => void;

    const fakeNodeBridge = {
      isNodeConnected: () => true,
      assertMobileCuaTransportAllowed: () => {},
      callMobileCuaRpc: (_nodeId: string, method: string, params: Record<string, unknown>) => {
        if (method === "mobile.stream_start") {
          return new Promise((res) => {
            resolveStreamStart = res;
          });
        }
        if (method === "mobile.stream_stop") {
          stopCalls.push(params);
          return Promise.resolve({ ok: true });
        }
        return Promise.resolve({});
      },
      sendNodeNotification: (_nodeId: string, method: string, params: unknown) => {
        sentNotifications.push({ method, params });
        return true;
      },
    } as never;

    const proxy = new MobileStreamProxy({ nodeBridge: fakeNodeBridge, pingIntervalMs: 0 });
    const getViewer = () => {
      const map = (proxy as unknown as { viewersByStreamId: Map<string, { streamId: string; earlyFrames: unknown[] }> })
        .viewersByStreamId;
      return [...map.values()][0];
    };

    // 1. Under cap: queues frames before hello and delivers all in order after hello
    const wsOk = new FakeWs();
    const startOk = proxy.handleMobileProxySocket(wsOk as unknown as WebSocket, "node-1", "dev-1", {
      maxFps: 10,
      quality: 75,
      maxWidth: 720,
      format: "jpeg",
    });
    const viewerOk = getViewer()!;
    expect(viewerOk).toBeTruthy();

    for (let seq = 1; seq <= MOBILE_WS_MAX_EARLY_FRAMES; seq += 1) {
      proxy.handleStreamFrame("node-1", {
        streamId: viewerOk.streamId,
        deviceId: "dev-1",
        seq,
        mimeType: "image/jpeg",
        dataBase64: "AAAA",
        width: 100,
        height: 200,
        timestampMs: 1000 + seq,
      });
    }
    expect(viewerOk.earlyFrames).toHaveLength(MOBILE_WS_MAX_EARLY_FRAMES);
    expect(wsOk.closedWith).toBeNull();

    resolveStreamStart({ streamId: viewerOk.streamId, deviceId: "dev-1", maxFps: 10, format: "jpeg" });
    await startOk;
    expect(wsOk.sent).toHaveLength(1 + MOBILE_WS_MAX_EARLY_FRAMES); // 1 hello + 16 frames
    expect(JSON.parse(wsOk.sent[0]!).type).toBe("hello");
    expect(JSON.parse(wsOk.sent[1]!).seq).toBe(1);
    expect(JSON.parse(wsOk.sent[MOBILE_WS_MAX_EARLY_FRAMES]!).seq).toBe(MOBILE_WS_MAX_EARLY_FRAMES);
    wsOk.close();

    // 2. Exceeding frame count cap closes viewer cleanly with 1008 backpressure_timeout & ZERO synthetic acks
    const wsCountOverflow = new FakeWs();
    const startOverflow = proxy.handleMobileProxySocket(
      wsCountOverflow as unknown as WebSocket,
      "node-1",
      "dev-2",
      { maxFps: 10, quality: 75, maxWidth: 720, format: "jpeg" },
    );
    const viewerOverflow = getViewer()!;
    expect(viewerOverflow).toBeTruthy();

    for (let seq = 1; seq <= MOBILE_WS_MAX_EARLY_FRAMES + 1; seq += 1) {
      proxy.handleStreamFrame("node-1", {
        streamId: viewerOverflow.streamId,
        deviceId: "dev-2",
        seq,
        mimeType: "image/jpeg",
        dataBase64: "AAAA",
        width: 100,
        height: 200,
        timestampMs: 2000 + seq,
      });
    }
    expect(wsCountOverflow.closedWith).toEqual({ code: 1008, reason: "backpressure_timeout" });
    expect(viewerOverflow.earlyFrames).toHaveLength(0);
    // Resolve pending stream_start -> must issue mobile.stream_stop and NOT send hello/frames
    resolveStreamStart({ streamId: viewerOverflow.streamId, deviceId: "dev-2", maxFps: 10, format: "jpeg" });
    await startOverflow;
    expect(wsCountOverflow.sent).toHaveLength(0);
    expect(stopCalls.some((c) => c.streamId === viewerOverflow.streamId)).toBe(true);

    // 3. Exceeding byte cap before hello closes cleanly with 1008 backpressure_timeout
    const wsByteOverflow = new FakeWs();
    const startByteOverflow = proxy.handleMobileProxySocket(
      wsByteOverflow as unknown as WebSocket,
      "node-1",
      "dev-3",
      { maxFps: 10, quality: 75, maxWidth: 720, format: "jpeg" },
    );
    const viewerByteOverflow = getViewer()!;
    const hugeChunk = "A".repeat(Math.floor(MOBILE_WS_MAX_EARLY_FRAME_BYTES / 2) + 128);
    proxy.handleStreamFrame("node-1", {
      streamId: viewerByteOverflow.streamId,
      deviceId: "dev-3",
      seq: 1,
      mimeType: "image/jpeg",
      dataBase64: hugeChunk,
      width: 100,
      height: 200,
      timestampMs: 3001,
    });
    expect(wsByteOverflow.closedWith).toBeNull();
    proxy.handleStreamFrame("node-1", {
      streamId: viewerByteOverflow.streamId,
      deviceId: "dev-3",
      seq: 2,
      mimeType: "image/jpeg",
      dataBase64: hugeChunk,
      width: 100,
      height: 200,
      timestampMs: 3002,
    });
    expect(wsByteOverflow.closedWith).toEqual({ code: 1008, reason: "backpressure_timeout" });
    expect(viewerByteOverflow.earlyFrames).toHaveLength(0);
    resolveStreamStart({ streamId: viewerByteOverflow.streamId, deviceId: "dev-3", maxFps: 10, format: "jpeg" });
    await startByteOverflow;

    // Strictly ZERO synthetic ack notifications were ever emitted!
    expect(sentNotifications.some((n) => n.method.includes("ack"))).toBe(false);
  });
});
