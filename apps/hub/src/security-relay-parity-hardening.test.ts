import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
} from "@nous/cloud-relay";
import type { ClientDeviceScope } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import { NODE_WS_STREAM_BACKPRESSURE_BYTES } from "./ws/node-bridge.js";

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

async function pairTestDevice(
  baseUrl: string,
  adminToken: string,
  label: string,
  scopes: ClientDeviceScope[],
) {
  const id = generateIdentityKeyPair();
  const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSec: 60, scopes }),
  });
  expect(ticketRes.status).toBe(201);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const pairRes = await fetch(`${baseUrl}/api/v1/devices/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ticket,
      label,
      platform: "ios",
      publicKeyPem: id.publicKeyPem,
      signatureB64: signDevicePairing({
        identity: id,
        ticket,
        label,
        platform: "ios",
      }),
    }),
  });
  expect(pairRes.status).toBe(201);
  const pairJson = (await pairRes.json()) as {
    device: { deviceId: string; scopes: ClientDeviceScope[]; label: string };
    deviceToken: string;
  };
  return { identity: id, device: pairJson.device, deviceToken: pairJson.deviceToken };
}

async function connectMockNode(wsUrl: string, nodeId: string) {
  const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
  const receivedFrames: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(wsUrl);
  cleanups.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5_000);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      receivedFrames.push(msg);
      if (msg.method === "node.challenge") {
        const nonce = String((msg.params as { nonce: string }).nonce);
        const sig = signChallenge(nonce, nodeId, privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `reg_${nodeId}`,
            priority: "control",
            method: "node.register",
            params: {
              nodeId,
              name: nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: publicKeyPem,
              challengeSignature: sig,
              capabilities: {
                acpProviders: ["mock-acp"],
                herdrCore: true,
                agentBrowser: true,
                osSandbox: "none",
                cow: "none",
              },
              allowedRoots: ["/tmp/nous-test"],
              activeRuns: [],
              activeBrowserLeases: [],
            },
          }),
        );
        return;
      }
      if (msg.id === `reg_${nodeId}`) {
        clearTimeout(timer);
        resolve();
        return;
      }
      if (msg.method === "browser.stream_start" && msg.id) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              profileId: (msg.params as { profileId: string }).profileId,
              viewerId: (msg.params as { viewerId: string }).viewerId,
              streamPort: 9999,
            },
          }),
        );
      } else if (msg.method === "pty.attach" && msg.id) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              name: (msg.params as { name: string }).name,
              backend: "builtin",
              status: "running",
              history: "$ ",
            },
          }),
        );
      } else if (msg.method === "session.run_turn" && msg.id) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
      } else if (msg.id) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      }
    });
    ws.once("error", reject);
  });
  return { ws, receivedFrames };
}

describe("@nous/hub: Security AuthZ, Revocation, E2EE Relay Hardening, Backpressure, Hooks & Mobile Parity", () => {
  it("enforces read_only & admin device scopes on HTTP/WS and disconnects /ws/ui, /ws/pty, /ws/browser with 4001 on revoke", async () => {
    const adminToken = "sec-admin-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    await connectMockNode(info.wsNodeUrl, "node_sec");
    const bot = hub.orchestrator.createBot({
      name: "SecBot",
      defaultNodeId: "node_sec",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: "/tmp/nous-test",
    });

    // Pair read_only device and full (non-admin) device
    const roDev = await pairTestDevice(info.baseUrl, adminToken, "ReadOnly iPad", ["read_only"]);
    const fullDev = await pairTestDevice(info.baseUrl, adminToken, "Full iPhone", ["full"]);

    // 1. read_only allows GET/HEAD, rejects HTTP mutations with 403 FORBIDDEN_SCOPE
    const roGet = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      headers: { authorization: `Bearer ${roDev.deviceToken}` },
    });
    expect(roGet.status).toBe(200);

    const roPost = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roDev.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ botId: bot.id }),
    });
    expect(roPost.status).toBe(403);
    expect(((await roPost.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    // 2. read_only rejects /ws/pty with 403
    const wsBase = info.baseUrl.replace(/^http:/, "ws:");
    const ptyStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/pty/node_sec/shell1`, {
        headers: { authorization: `Bearer ${roDev.deviceToken}` },
      });
      cleanups.push(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
      ws.once("open", () => resolve(101));
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("error", () => {
        // handled
      });
    });
    expect(ptyStatus).toBe(403);

    // 3. read_only forces mode="spectate" on /ws/browser even when ?mode=interactive is requested,
    //    and blocks runtime set_mode="interactive" with FORBIDDEN_SCOPE
    const roBrowserMsgs: Array<Record<string, unknown>> = [];
    const roBrowserWs = new WebSocket(
      `${wsBase}/ws/browser/node_sec/default?mode=interactive`,
      { headers: { authorization: `Bearer ${roDev.deviceToken}` } },
    );
    cleanups.push(() => {
      try {
        roBrowserWs.terminate();
      } catch {
        // ignore
      }
    });
    roBrowserWs.on("message", (raw) => {
      roBrowserMsgs.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    });
    await waitFor(() => roBrowserMsgs.some((m) => m.type === "stream_ready"));
    expect(roBrowserMsgs.find((m) => m.type === "stream_ready")?.mode).toBe("spectate");

    roBrowserWs.send(JSON.stringify({ type: "set_mode", mode: "interactive" }));
    await waitFor(() =>
      roBrowserMsgs.some((m) => m.type === "error" && m.code === "FORBIDDEN_SCOPE"),
    );

    // 4. full (non-admin) device is blocked on admin-only mutating routes with 403 FORBIDDEN_SCOPE
    const fullHeaders = {
      authorization: `Bearer ${fullDev.deviceToken}`,
      "content-type": "application/json",
    };
    const hookDenied = await fetch(`${info.baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({
        id: "hk_denied",
        name: "Denied",
        kind: "guard",
        events: ["before_turn"],
        decision: "allow",
      }),
    });
    expect(hookDenied.status).toBe(403);
    expect(((await hookDenied.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    const enrollDenied = await fetch(`${info.baseUrl}/api/v1/nodes/enroll-token`, {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({}),
    });
    expect(enrollDenied.status).toBe(403);

    const botDeleteDenied = await fetch(`${info.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "DELETE",
      headers: fullHeaders,
    });
    expect(botDeleteDenied.status).toBe(403);

    // 5. Open active /ws/ui, /ws/pty, and /ws/browser sockets for fullDev, then REVOKE fullDev -> all 3 close with 4001!
    let uiCloseCode = 0;
    let ptyCloseCode = 0;
    let browserCloseCode = 0;

    const fullUiWs = new WebSocket(`${wsBase}/ws/ui`, {
      headers: { authorization: `Bearer ${fullDev.deviceToken}` },
    });
    let uiReady = false;
    fullUiWs.on("message", () => {
      uiReady = true;
    });
    fullUiWs.on("close", (code) => {
      uiCloseCode = code;
    });

    const fullPtyWs = new WebSocket(`${wsBase}/ws/pty/node_sec/shell1`, {
      headers: { authorization: `Bearer ${fullDev.deviceToken}` },
    });
    let ptyReady = false;
    fullPtyWs.on("message", (raw) => {
      const m = JSON.parse(raw.toString("utf8")) as { type?: string };
      if (m.type === "ready") ptyReady = true;
    });
    fullPtyWs.on("close", (code) => {
      ptyCloseCode = code;
    });

    const fullBrowserWs = new WebSocket(`${wsBase}/ws/browser/node_sec/default?mode=interactive`, {
      headers: { authorization: `Bearer ${fullDev.deviceToken}` },
    });
    let browserReady = false;
    fullBrowserWs.on("message", (raw) => {
      const m = JSON.parse(raw.toString("utf8")) as { type?: string };
      if (m.type === "stream_ready") browserReady = true;
    });
    fullBrowserWs.on("close", (code) => {
      browserCloseCode = code;
    });

    await waitFor(() => uiReady && ptyReady && browserReady);

    const revokeRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${fullDev.device.deviceId}/revoke`,
      { method: "POST", headers: adminHeaders },
    );
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as {
      closedUiSockets: number;
      closedBrowserSockets: number;
      closedPtySockets: number;
    };
    expect(revokeJson.closedUiSockets).toBe(1);
    expect(revokeJson.closedBrowserSockets).toBe(1);
    expect(revokeJson.closedPtySockets).toBe(1);

    await waitFor(() => uiCloseCode === 4001 && ptyCloseCode === 4001 && browserCloseCode === 4001);
  });

  it("serves GET/HEAD /api/v1/artifacts/:id (200 without ?token=) over E2EE Relay and leaves virtualClients === 1 after 5 abrupt peer reconnects", async () => {
    const relay = createBlindRelayServer({ port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const adminToken = "relay-art-admin";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        keepaliveIntervalMs: 5_000,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const paired = await pairTestDevice(info.baseUrl, adminToken, "Relay iPhone", ["full"]);
    const status = hub.cloudPort.getStatus();
    expect(status.state).toBe("connected");

    // Upload an artifact via direct HTTP -> verify relativeDownloadPath is included
    const payloadBytes = Buffer.from("hello-relay-artifact-payload");
    const uploadRes = await fetch(`${info.baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "text/plain",
      },
      body: payloadBytes,
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      artifact: { id: string };
      relativeDownloadPath: string;
    };
    expect(uploadJson.relativeDownloadPath).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);

    // Connect peer client and download GET & HEAD /api/v1/artifacts/:id WITHOUT ?token= over E2EE Relay!
    const peer = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId: status.roomId!,
      hubPublicKeyPem: status.hubPublicKeyPem!,
      peerIdentity: paired.identity,
    });
    cleanups.push(() => peer.close());
    await peer.connect();

    const getRes = await peer.requestHttp("GET", `/api/v1/artifacts/${uploadJson.artifact.id}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.toString("utf8")).toBe("hello-relay-artifact-payload");

    const headRes = await peer.requestHttp("HEAD", `/api/v1/artifacts/${uploadJson.artifact.id}`);
    expect(headRes.status).toBe(200);

    // Also verify blob upload over E2EE Relay returns relativeDownloadPath
    const blobResult = await peer.uploadBlob({
      data: Buffer.from("blob-bytes-over-relay"),
      mimeType: "text/plain",
    });
    expect(blobResult.relativeDownloadPath).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);
    await peer.close();

    // Perform 5 abrupt peer reconnects, opening a virtual /ws/ui channel each time -> virtualClientCount MUST stay 1!
    let lastClient: E2eeRelayPeerClient | null = null;
    for (let i = 0; i < 5; i += 1) {
      const client = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        roomId: status.roomId!,
        hubPublicKeyPem: status.hubPublicKeyPem!,
        peerIdentity: paired.identity,
      });
      await client.connect();
      const received: string[] = [];
      await client.openVirtualWs("/ws/ui", {
        onMessage: (data) => received.push(data),
      });
      await waitFor(() => received.some((raw) => raw.includes('"hello"')));

      if (i < 4) {
        // Abrupt disconnect WITHOUT sending ws_close!
        await client.close();
      } else {
        lastClient = client;
        cleanups.push(() => client.close());
      }
    }

    expect(lastClient).not.toBeNull();
    const uiSockets = (hub as unknown as { uiSockets: { virtualClientCount: number } }).uiSockets;
    expect(uiSockets.virtualClientCount).toBe(1);
  });

  it("enforces NodeWsBridge priority queue backpressure: drops excess stream frames while delivering control frames immediately", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "bp-token",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    await connectMockNode(info.wsNodeUrl, "node_bp");

    // Inspect internal ConnectedNode and simulate high bufferedAmount (> 256 KiB)
    const rawBridge = (hub as unknown as {
      rawNodeBridge: {
        nodes: Map<
          string,
          {
            ws: WebSocket;
            controlQueue: string[];
            normalQueue: string[];
            streamQueue: string[];
          }
        >;
      };
    }).rawNodeBridge;
    const conn = rawBridge.nodes.get("node_bp")!;
    const sentMethods: string[] = [];
    const origSend = conn.ws.send.bind(conn.ws);
    let simulatedBuffered = NODE_WS_STREAM_BACKPRESSURE_BYTES + 1024;
    Object.defineProperty(conn.ws, "bufferedAmount", {
      configurable: true,
      get: () => simulatedBuffered,
    });
    conn.ws.send = ((data: unknown) => {
      const parsed = JSON.parse(String(data)) as { method?: string };
      if (parsed.method) sentMethods.push(parsed.method);
    }) as typeof conn.ws.send;

    try {
      // Flood 100 stream frames under backpressure -> MUST NOT send yet, MUST cap streamQueue at 64
      for (let i = 0; i < 100; i += 1) {
        hub.sendNodeNotification("node_bp", `stream.frame.${i}`, { i }, "stream");
      }
      expect(sentMethods).toHaveLength(0);
      expect(conn.streamQueue.length).toBeLessThanOrEqual(64);

      // Send a control frame under the exact same >256 KiB backpressure -> MUST deliver IMMEDIATELY!
      hub.sendNodeNotification("node_bp", "session.cancel", { reason: "urgent" }, "control");
      expect(sentMethods).toEqual(["session.cancel"]);

      // Once buffer drains below threshold, queued stream frames flush via 16ms drain timer
      simulatedBuffered = 0;
      await waitFor(() => sentMethods.length > 1, 1_000);
      expect(sentMethods.length).toBeLessThanOrEqual(65); // 1 control + <= 64 retained stream frames
    } finally {
      conn.ws.send = origSend;
    }
  });

  it("persists hooks across Hub restart, blocks SSRF metadata URLs, signs webhooks with HMAC + redaction, and suppresses NO_REPLY / redacts secrets in mobile push", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hooks-persist-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.sqlite");
    const adminToken = "hooks-admin-tok";
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const webhookCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockHookFetch: typeof fetch = async (input, init) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
      }
      webhookCalls.push({
        url: String(input),
        headers: headersObj,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ decision: "allow" }), { status: 200 });
    };

    const pushCalls: Array<{ url: string; body: string }> = [];
    const mockPushFetch: typeof fetch = async (input, init) => {
      pushCalls.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // Boot Hub #1
    const hub1 = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      hookWebhookFetch: mockHookFetch,
      pushFetch: mockPushFetch,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info1 = await hub1.start();

    // 1. SSRF metadata & link-local URLs MUST be blocked on BOTH /api/v1/hooks and /api/v1/devices/:id/push
    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/hook",
      "http://0.0.0.0/hook",
      "http://metadata.google.internal/computeMetadata/v1/",
    ]) {
      const badHook = await fetch(`${info1.baseUrl}/api/v1/hooks`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "hk_ssrf",
          name: "SSRF",
          kind: "observer",
          handlerType: "webhook",
          webhookUrl: badUrl,
          events: ["after_turn"],
        }),
      });
      expect(badHook.status).toBe(400);
      expect(((await badHook.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");
    }

    const pushDev = await pairTestDevice(info1.baseUrl, adminToken, "Push Phone", ["full"]);
    const badPush = await fetch(`${info1.baseUrl}/api/v1/devices/${pushDev.device.deviceId}/push`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        provider: "webhook",
        endpointUrl: "http://169.254.169.254/latest/meta-data/",
        events: ["turn_completed"],
        enabled: true,
      }),
    });
    expect(badPush.status).toBe(400);
    expect(((await badPush.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");

    // 2. Register a valid signed webhook observer hook with explicit secret (secret MUST NOT echo on GET)
    const hookSecret = "hook_hmac_secret_12345";
    const createHookRes = await fetch(`${info1.baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        id: "hk_persist_signed",
        name: "Signed Observer",
        kind: "observer",
        handlerType: "webhook",
        webhookUrl: "https://hooks.example.org/nous",
        webhookSecret: hookSecret,
        events: ["after_turn"],
      }),
    });
    expect(createHookRes.status).toBe(201);
    const createdText = await createHookRes.text();
    expect(createdText).not.toContain(hookSecret);

    // Configure valid push webhook on pushDev
    const okPush = await fetch(`${info1.baseUrl}/api/v1/devices/${pushDev.device.deviceId}/push`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        provider: "webhook",
        endpointUrl: "https://push.example.org/notify",
        deviceKeyOrToken: "push_secret_abc",
        events: ["turn_completed", "turn_failed"],
        enabled: true,
      }),
    });
    expect(okPush.status).toBe(200);

    // Stop Hub #1 and restart Hub #2 on the SAME SQLite file
    await hub1.stop();

    const hub2 = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      hookWebhookFetch: mockHookFetch,
      pushFetch: mockPushFetch,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info2 = await hub2.start();
    cleanups.push(() => hub2.stop());

    // Verify hook survived restart!
    const listHooksRes = await fetch(`${info2.baseUrl}/api/v1/hooks`, { headers: adminHeaders });
    const listHooksJson = (await listHooksRes.json()) as { hooks: Array<{ id: string }> };
    expect(listHooksJson.hooks.some((h) => h.id === "hk_persist_signed")).toBe(true);

    // Dispatch observer with a secret in payload -> verify HMAC signature + X-Nous-Timestamp + redaction!
    const rawSecret = "sk-1234567890abcdef1234567890abcdef";
    hub2.hooks.dispatchObserver("after_turn", {
      sessionId: "sess_hk_1",
      payload: { token: rawSecret, note: `Bearer ${rawSecret}` },
    });
    await hub2.hooks.flushObservers();
    expect(webhookCalls).toHaveLength(1);
    const call = webhookCalls[0]!;
    expect(call.body).not.toContain(rawSecret);
    expect(call.body).toContain("[REDACTED_SECRET]");
    const ts = call.headers["x-nous-timestamp"];
    expect(ts).toMatch(/^\d+$/);
    const expectedSig = `sha256=${createHmac("sha256", hookSecret).update(`${ts}.${call.body}`, "utf8").digest("hex")}`;
    expect(call.headers["x-nous-signature"]).toBe(expectedSig);

    // 3. MobilePushService: suppress NO_REPLY & redact secrets!
    hub2.orchestrator.upsertNode({
      id: "node_p",
      name: "P",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["mock"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "online",
    });
    const bot = hub2.orchestrator.createBot({
      name: "PushBot",
      defaultNodeId: "node_p",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
    });
    const sess = hub2.orchestrator.createSession({ botId: bot.id, title: "Push Session" });

    // NO_REPLY turn -> 0 pushes
    const subNoReply = hub2.orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_noreply",
      sessionId: sess.id,
      userPrompt: "Silent check",
      cwd: dir,
    });
    hub2.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: subNoReply.runId,
      generation: subNoReply.generation,
      event: { type: "done", finalText: "NO_REPLY" },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(pushCalls).toHaveLength(0);

    // Secret-bearing reply -> pushed with secret redacted
    const subSecret = hub2.orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_secret_push",
      sessionId: sess.id,
      userPrompt: "Reply with key",
      cwd: dir,
    });
    hub2.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: subSecret.runId,
      generation: subSecret.generation,
      event: { type: "done", finalText: `Done! api_key=${rawSecret}` },
    });
    await waitFor(() => pushCalls.length === 1);
    expect(pushCalls[0]!.body).not.toContain(rawSecret);
    expect(pushCalls[0]!.body).toContain("[REDACTED_SECRET]");
  });

  it("exposes mobile API parity: liveText/contextMeter, planSummary, retry, devices/me, PATCH devices/:id, search/global, and non-monkey-patched workstream trace", async () => {
    const adminToken = "parity-admin-tok";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    await connectMockNode(info.wsNodeUrl, "node_parity");
    const bot = hub.orchestrator.createBot({
      name: "ParityBot",
      defaultNodeId: "node_parity",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: "/tmp/nous-test",
    });
    const ws = hub.orchestrator.createWorkstream({
      title: "Mobile Parity Workstream",
      coordinatorBotId: bot.id,
      briefMd: "Ensure auth timeout telemetry and global search work smoothly.",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "Parity Session",
    });

    // Submit turn and stream text_delta + thinking_delta + plan_update
    const sub = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_parity_1",
      sessionId: sess.id,
      userPrompt: "Analyze auth timeout issues",
      cwd: "/tmp/nous-test",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      event: { type: "thinking_delta", text: "Checking auth logs..." },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      event: { type: "text_delta", text: "Partial live answer" },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      event: {
        type: "plan_update",
        entries: [
          { content: "Step 1", status: "completed", priority: "medium" },
          { content: "Step 2", status: "in_progress", priority: "medium" },
          { content: "Step 3", status: "pending", priority: "medium" },
        ],
      },
    });

    // GET /api/v1/sessions/:id & /events return liveText, liveThinking, contextMeter while running
    const sessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      headers: adminHeaders,
    });
    expect(sessRes.status).toBe(200);
    const sessJson = (await sessRes.json()) as {
      liveText?: string;
      liveThinking?: string;
      contextMeter?: { usedTokens: number; windowTokens: number; pct: number; level: string };
    };
    expect(sessJson.liveText).toBe("Partial live answer");
    expect(sessJson.liveThinking).toBe("Checking auth logs...");
    expect(sessJson.contextMeter?.windowTokens).toBeGreaterThan(0);

    const eventsRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/events`, {
      headers: adminHeaders,
    });
    const eventsJson = (await eventsRes.json()) as {
      liveText?: string;
      liveThinking?: string;
      contextMeter?: { windowTokens: number };
    };
    expect(eventsJson.liveText).toBe("Partial live answer");
    expect(eventsJson.contextMeter?.windowTokens).toBeGreaterThan(0);

    // GET /api/v1/bootstrap?view=mobile includes planSummary: { completed: 1, total: 3 }
    const bootRes = await fetch(`${info.baseUrl}/api/v1/bootstrap?view=mobile`, {
      headers: adminHeaders,
    });
    const bootJson = (await bootRes.json()) as {
      sessions: Array<{
        id: string;
        latestPlan: unknown;
        planSummary: { completed: number; total: number } | null;
      }>;
    };
    const mobileSess = bootJson.sessions.find((s) => s.id === sess.id)!;
    expect(mobileSess.latestPlan).toBeNull();
    expect(mobileSess.planSummary).toEqual({ completed: 1, total: 3 });

    // Finish turn -> liveText & liveThinking clear, POST /api/v1/sessions/:id/retry resubmits last user prompt!
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      event: { type: "error", message: "transient failure", code: "UPSTREAM_503", retryable: true },
    });
    const afterErrRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      headers: adminHeaders,
    });
    const afterErrJson = (await afterErrRes.json()) as { liveText?: string; liveThinking?: string };
    expect(afterErrJson.liveText).toBeUndefined();
    expect(afterErrJson.liveThinking).toBeUndefined();

    const retryRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/retry`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(202);
    const retryJson = (await retryRes.json()) as { runId: string; turnIndex: number };
    expect(retryJson.turnIndex).toBe(2);

    // GET /api/v1/devices/me & PATCH /api/v1/devices/:deviceId
    const dev = await pairTestDevice(info.baseUrl, adminToken, "Old Label", ["full"]);
    const meRes = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${dev.deviceToken}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      kind: string;
      device: { deviceId: string; label: string };
      scopes: string[];
    };
    expect(meJson.kind).toBe("device");
    expect(meJson.device.deviceId).toBe(dev.device.deviceId);
    expect(meJson.scopes).toEqual(["full"]);

    // Device can rename itself, CANNOT elevate its own scopes
    const selfRename = await fetch(`${info.baseUrl}/api/v1/devices/${dev.device.deviceId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${dev.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "Renamed Phone" }),
    });
    expect(selfRename.status).toBe(200);
    expect(((await selfRename.json()) as { device: { label: string } }).device.label).toBe(
      "Renamed Phone",
    );

    const selfEscalate = await fetch(`${info.baseUrl}/api/v1/devices/${dev.device.deviceId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${dev.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["admin"] }),
    });
    expect(selfEscalate.status).toBe(403);

    // Admin CAN update device scopes
    const adminScopeUpd = await fetch(`${info.baseUrl}/api/v1/devices/${dev.device.deviceId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ scopes: ["read_only"] }),
    });
    expect(adminScopeUpd.status).toBe(200);
    expect(((await adminScopeUpd.json()) as { device: { scopes: string[] } }).device.scopes).toEqual([
      "read_only",
    ]);

    // GET /api/v1/search/global returns hits across messages & workstreams
    const searchRes = await fetch(
      `${info.baseUrl}/api/v1/search/global?q=${encodeURIComponent("auth timeout")}&types=sessions,messages,workstreams,docs`,
      { headers: adminHeaders },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: Array<{ type: string }> };
    expect(searchJson.hits.some((h) => h.type === "message")).toBe(true);
    expect(searchJson.hits.some((h) => h.type === "workstream")).toBe(true);

    // GET /api/v1/workstreams/:id/trace succeeds cleanly without app.fetch monkey-patch
    const traceRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/trace`, {
      headers: adminHeaders,
    });
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as { summary: { sessionCount: number } };
    expect(traceJson.summary.sessionCount).toBe(1);
  });

  it("enforces requiresAdminScope (403 FORBIDDEN_SCOPE) on privileged node, channel config, and bot mutations for non-admin full-scope devices", async () => {
    const adminToken = "sec-admin-scope-gap-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    await connectMockNode(info.wsNodeUrl, "node_priv_online");
    hub.orchestrator.upsertNode({
      id: "node_priv_offline",
      name: "Offline Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_offline_node",
      capabilities: {
        acpProviders: [],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "offline",
    });

    const bot = hub.orchestrator.createBot({
      name: "ScopeGapBot",
      defaultNodeId: "node_priv_online",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: "/tmp/nous-test",
    });

    const fullDev = await pairTestDevice(info.baseUrl, adminToken, "Full Phone", ["full"]);
    const adminDev = await pairTestDevice(info.baseUrl, adminToken, "Admin iPad", ["full", "admin"]);

    const fullHeaders = {
      authorization: `Bearer ${fullDev.deviceToken}`,
      "content-type": "application/json",
    };
    const adminDevHeaders = {
      authorization: `Bearer ${adminDev.deviceToken}`,
      "content-type": "application/json",
    };

    const privilegedMutations: Array<{
      name: string;
      method: string;
      path: string;
      body?: Record<string, unknown>;
    }> = [
      {
        name: "DELETE /api/v1/nodes/:id",
        method: "DELETE",
        path: "/api/v1/nodes/node_priv_offline",
      },
      {
        name: "POST /api/v1/nodes/:id/handover-drain",
        method: "POST",
        path: "/api/v1/nodes/node_priv_online/handover-drain",
        body: { reason: "upgrade" },
      },
      {
        name: "POST /api/v1/nodes/:nodeId/exec",
        method: "POST",
        path: "/api/v1/nodes/node_priv_online/exec",
        body: { command: "echo", args: ["hi"], cwd: "/tmp" },
      },
      {
        name: "POST /api/v1/nodes/:nodeId/doctor",
        method: "POST",
        path: "/api/v1/nodes/node_priv_online/doctor",
      },
      {
        name: "POST /api/v1/nodes/:nodeId/doctor/sync",
        method: "POST",
        path: "/api/v1/nodes/node_priv_online/doctor/sync",
        body: {},
      },
      {
        name: "PATCH /api/v1/channels/config",
        method: "PATCH",
        path: "/api/v1/channels/config",
        body: { nonOwnerMode: "ignore" },
      },
      {
        name: "POST /api/v1/bots",
        method: "POST",
        path: "/api/v1/bots",
        body: {
          name: "UnauthorizedBot",
          defaultNodeId: "node_priv_online",
          defaultProvider: "mock-acp",
          defaultModel: "m1",
          homeDir: "/tmp/nous-test",
          allowLifecycleTools: true,
        },
      },
      {
        name: "PATCH /api/v1/bots/:id",
        method: "PATCH",
        path: `/api/v1/bots/${encodeURIComponent(bot.id)}`,
        body: {
          allowLifecycleTools: true,
          permissionMode: "full_access",
        },
      },
    ];

    // 1. Non-admin `full`-scope device token MUST receive 403 FORBIDDEN_SCOPE on ALL privileged mutations
    for (const mut of privilegedMutations) {
      const res = await fetch(`${info.baseUrl}${mut.path}`, {
        method: mut.method,
        headers: fullHeaders,
        ...(mut.body !== undefined ? { body: JSON.stringify(mut.body) } : {}),
      });
      expect(res.status, `${mut.name} should return 403 for full-scope device`).toBe(403);
      const json = (await res.json()) as { error?: string };
      expect(json.error, `${mut.name} should return FORBIDDEN_SCOPE`).toBe("FORBIDDEN_SCOPE");
    }

    // 2. Admin-scope device token is permitted through the scope guard (never 403 FORBIDDEN_SCOPE)
    const createBotAdmin = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: adminDevHeaders,
      body: JSON.stringify({
        name: "AdminCreatedBot",
        defaultNodeId: "node_priv_online",
        defaultProvider: "mock-acp",
        defaultModel: "m1",
        homeDir: "/tmp/nous-test",
      }),
    });
    expect(createBotAdmin.status).toBe(201);

    const patchBotAdmin = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      headers: adminDevHeaders,
      body: JSON.stringify({ permissionMode: "full_access" }),
    });
    expect(patchBotAdmin.status).toBe(200);

    const patchChanAdmin = await fetch(`${info.baseUrl}/api/v1/channels/config`, {
      method: "PATCH",
      headers: adminDevHeaders,
      body: JSON.stringify({ nonOwnerMode: "ignore" }),
    });
    expect(patchChanAdmin.status).toBe(200);

    const deleteOfflineNodeAdmin = await fetch(`${info.baseUrl}/api/v1/nodes/node_priv_offline`, {
      method: "DELETE",
      headers: adminDevHeaders,
    });
    expect(deleteOfflineNodeAdmin.status).toBe(200);

    // Offline node calls with admin scope reach route handlers (503 NODE_OFFLINE, not 403 FORBIDDEN_SCOPE)
    for (const path of [
      "/api/v1/nodes/node_priv_offline/handover-drain",
      "/api/v1/nodes/node_priv_offline/doctor",
      "/api/v1/nodes/node_priv_offline/doctor/sync",
    ]) {
      const res = await fetch(`${info.baseUrl}${path}`, {
        method: "POST",
        headers: adminDevHeaders,
        body: JSON.stringify({}),
      });
      expect(res.status).not.toBe(403);
    }
    const execAdminOffline = await fetch(`${info.baseUrl}/api/v1/nodes/node_priv_offline/exec`, {
      method: "POST",
      headers: adminDevHeaders,
      body: JSON.stringify({ command: "echo", args: ["hi"], cwd: "/tmp" }),
    });
    expect(execAdminOffline.status).not.toBe(403);
  });
});
