import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createBlindRelayServer,
  createLocalRelayProxyServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
  type BlindRelayServerHandle,
  type LocalRelayProxyServer,
} from "@nous/cloud-relay";
import type { ClientDeviceScope } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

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

async function pairDevice(
  baseUrl: string,
  adminToken: string,
  label: string,
  scopes: ClientDeviceScope[],
) {
  const identity = generateIdentityKeyPair();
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
      publicKeyPem: identity.publicKeyPem,
      signatureB64: signDevicePairing({
        identity,
        ticket,
        label,
        platform: "ios",
      }),
    }),
  });
  expect(pairRes.status).toBe(201);
  const pairJson = (await pairRes.json()) as {
    device: { deviceId: string; scopes: ClientDeviceScope[] };
    deviceToken: string;
  };
  return { identity, device: pairJson.device, deviceToken: pairJson.deviceToken };
}

interface MockBrowserNode {
  ws: WebSocket;
  received: Array<Record<string, unknown>>;
  sendFrame: (profileId: string, viewerId: string, seq: number, data?: string) => void;
}

async function connectMockBrowserNode(wsUrl: string, nodeId: string): Promise<MockBrowserNode> {
  const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
  const received: Array<Record<string, unknown>> = [];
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
      received.push(msg);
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
        const params = msg.params as { profileId: string; viewerId: string; maxFps?: number };
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              profileId: params.profileId,
              viewerId: params.viewerId,
              streamPort: 9999,
              maxFps: params.maxFps ?? 15,
            },
          }),
        );
        return;
      }
      if (msg.method === "browser.stream_stop" && msg.id) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopped: true } }));
        return;
      }
      if (msg.id) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      }
    });
    ws.once("error", reject);
  });

  return {
    ws,
    received,
    sendFrame: (profileId: string, viewerId: string, seq: number, data = "base64-jpeg-frame") => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "stream",
          method: "browser.stream_frame",
          params: {
            type: "frame",
            profileId,
            viewerId,
            seq,
            mimeType: "image/jpeg",
            data,
            metadata: { deviceWidth: 1280, deviceHeight: 720, timestampMs: Date.now() },
          },
        }),
      );
    },
  };
}

function openTrackedWs(url: string) {
  return new Promise<{
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
    waitForMessage: (
      predicate: (m: Record<string, unknown>) => boolean,
      timeoutMs?: number,
    ) => Promise<Record<string, unknown>>;
    waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocket(url);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    ws.on("message", (raw) => {
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        messages.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i]!.predicate(parsed)) {
            const w = waiters.splice(i, 1)[0]!;
            w.resolve(parsed);
          }
        }
      } catch {
        // ignore
      }
    });

    ws.on("close", (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString("utf8") };
      for (const resolveClose of closeWaiters.splice(0)) {
        resolveClose(closedInfo);
      }
    });

    const timer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve({
        ws,
        messages,
        waitForMessage: (predicate, timeoutMs = 5_000) => {
          const hit = messages.find(predicate);
          if (hit) return Promise.resolve(hit);
          return new Promise((resMsg, rejMsg) => {
            const t = setTimeout(
              () => rejMsg(new Error(`WS message timeout; received=${JSON.stringify(messages)}`)),
              timeoutMs,
            );
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(t);
                resMsg(m);
              },
            });
          });
        },
        waitForClose: (timeoutMs = 5_000) => {
          if (closedInfo) return Promise.resolve(closedInfo);
          return new Promise((resClose, rejClose) => {
            const t = setTimeout(() => rejClose(new Error("WS close timeout")), timeoutMs);
            closeWaiters.push((info) => {
              clearTimeout(t);
              resClose(info);
            });
          });
        },
      });
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("@nous/hub: /ws/browser/:nodeId/:profileId via local-proxy (direct & E2EE relay) and RelayTunnel", () => {
  it("streams /ws/browser end-to-end through local-proxy in LAN direct mode with strict real-ack, interactive input, and stop-on-disconnect", async () => {
    const adminToken = "direct-browser-admin-token";
    const relay: BlindRelayServerHandle = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => relay.stop());
    const relayInfo = await relay.start();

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
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const relayStatus = (await (
      await fetch(`${info.baseUrl}/api/v1/relay/status`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).json()) as { hubPublicKeyPem: string };
    const hubPublicKeyPem = relayStatus.hubPublicKeyPem;

    const node = await connectMockBrowserNode(info.wsNodeUrl, "node-direct-br");
    const dev = await pairDevice(info.baseUrl, adminToken, "Direct Mac", ["full"]);

    const proxy: LocalRelayProxyServer = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity: dev.identity,
      hubPublicKeyPem,
      directUrl: info.baseUrl,
      directToken: dev.deviceToken,
      directProbeTimeoutMs: 500,
      directProbeIntervalMs: 0,
      host: "127.0.0.1",
      port: 0,
    });
    cleanups.push(() => proxy.stop());
    const proxyInfo = await proxy.start();
    expect(proxyInfo.transport).toBe("direct");

    const client = await openTrackedWs(
      `ws://127.0.0.1:${proxyInfo.port}/ws/browser/node-direct-br/work-sso?mode=interactive&maxFps=15`,
    );
    const ready = await client.waitForMessage((m) => m.type === "stream_ready");
    expect(ready).toMatchObject({
      type: "stream_ready",
      profileId: "work-sso",
      mode: "interactive",
    });
    const viewerId = String(ready.viewerId);

    // Frame #1 arrives -> strictly ZERO synthetic acks sent to node before client sends ack!
    node.sendFrame("work-sso", viewerId, 1, "direct-frame-1");
    const f1 = await client.waitForMessage((m) => m.type === "frame" && m.seq === 1);
    expect(f1.data).toBe("direct-frame-1");
    await new Promise((r) => setTimeout(r, 60));
    expect(node.received.filter((m) => m.method === "browser.stream_ack")).toHaveLength(0);

    // Client sends real ack after drawImage() -> Node receives browser.stream_ack -> frame #2 flows
    client.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_ack" &&
          (m.params as { viewerId?: string; seq?: number })?.viewerId === viewerId &&
          (m.params as { seq?: number })?.seq === 1,
      ),
    );
    node.sendFrame("work-sso", viewerId, 2, "direct-frame-2");
    const f2 = await client.waitForMessage((m) => m.type === "frame" && m.seq === 2);
    expect(f2.data).toBe("direct-frame-2");

    // Interactive input forwards to Node
    client.ws.send(
      JSON.stringify({
        type: "input_mouse",
        eventType: "mousePressed",
        x: 120,
        y: 240,
        button: "left",
        clickCount: 1,
      }),
    );
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_input" &&
          (m.params as { viewerId?: string })?.viewerId === viewerId,
      ),
    );

    // Disconnect stops upstream screencast cleanly
    client.ws.close();
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_stop" &&
          (m.params as { viewerId?: string })?.viewerId === viewerId,
      ),
    );
  });

  it("streams /ws/browser end-to-end through BlindRelayServer + Hub RelayTunnel + local-proxy in E2EE relay mode with real-ack, concurrent /ws/ui, read_only forceSpectate, device revoke 4001, offline node, and path rejection", async () => {
    const adminToken = "relay-browser-admin-token";
    const relay: BlindRelayServerHandle = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => relay.stop());
    const relayInfo = await relay.start();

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
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const relayStatus = (await (
      await fetch(`${info.baseUrl}/api/v1/relay/status`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).json()) as { hubPublicKeyPem: string };
    const hubPublicKeyPem = relayStatus.hubPublicKeyPem;

    const node = await connectMockBrowserNode(info.wsNodeUrl, "node-relay-br");
    const fullDev = await pairDevice(info.baseUrl, adminToken, "Full Relay Client", ["full"]);
    const roDev = await pairDevice(info.baseUrl, adminToken, "ReadOnly Relay Client", ["read_only"]);

    // 1. Full peer proxy in pure E2EE relay mode (no directUrl)
    const fullProxy: LocalRelayProxyServer = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity: fullDev.identity,
      hubPublicKeyPem,
      localToken: "relay-local-tok",
      host: "127.0.0.1",
      port: 0,
    });
    cleanups.push(() => fullProxy.stop());
    const fullProxyInfo = await fullProxy.start();
    expect(fullProxyInfo.transport).toBe("relay");

    // Keep /ws/ui open concurrently alongside /ws/browser to verify no channel eviction
    const uiClient = await openTrackedWs(`${fullProxyInfo.wsUiUrl}?token=relay-local-tok`);
    await uiClient.waitForMessage(
      (m) => m.scope === "system" && (m.event as { type?: string })?.type === "hello",
    );

    const browserClient = await openTrackedWs(
      `ws://127.0.0.1:${fullProxyInfo.port}/ws/browser/node-relay-br/work-sso?mode=interactive&maxFps=15&token=relay-local-tok`,
    );
    const ready = await browserClient.waitForMessage((m) => m.type === "stream_ready");
    expect(ready).toMatchObject({
      type: "stream_ready",
      profileId: "work-sso",
      mode: "interactive",
    });
    const viewerId = String(ready.viewerId);

    // Real-ack invariant over E2EE relay: frame #1 arrives, zero synthetic acks
    node.sendFrame("work-sso", viewerId, 1, "relay-frame-1");
    const f1 = await browserClient.waitForMessage((m) => m.type === "frame" && m.seq === 1);
    expect(f1.data).toBe("relay-frame-1");
    await new Promise((r) => setTimeout(r, 60));
    expect(node.received.filter((m) => m.method === "browser.stream_ack")).toHaveLength(0);

    // Send real ack -> Node receives browser.stream_ack -> frame #2 arrives
    browserClient.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_ack" &&
          (m.params as { viewerId?: string; seq?: number })?.viewerId === viewerId &&
          (m.params as { seq?: number })?.seq === 1,
      ),
    );
    node.sendFrame("work-sso", viewerId, 2, "relay-frame-2");
    const f2 = await browserClient.waitForMessage((m) => m.type === "frame" && m.seq === 2);
    expect(f2.data).toBe("relay-frame-2");

    // Interactive input works for full scope
    browserClient.ws.send(
      JSON.stringify({
        type: "input_mouse",
        eventType: "mousePressed",
        x: 50,
        y: 60,
        button: "left",
        clickCount: 1,
      }),
    );
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_input" &&
          (m.params as { viewerId?: string })?.viewerId === viewerId,
      ),
    );

    // Offline node over E2EE relay returns NODE_OFFLINE error and closes with 4004
    const offlineClient = await openTrackedWs(
      `ws://127.0.0.1:${fullProxyInfo.port}/ws/browser/node-does-not-exist/default?mode=spectate&token=relay-local-tok`,
    );
    const offlineErr = await offlineClient.waitForMessage((m) => m.type === "error");
    expect(offlineErr.code).toBe("NODE_OFFLINE");
    const offlineClose = await offlineClient.waitForClose();
    expect(offlineClose.code).toBe(4004);

    // 2. read_only peer over E2EE relay: forced to spectate + READ_ONLY_SPECTATE + FORBIDDEN_SCOPE
    const roProxy: LocalRelayProxyServer = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity: roDev.identity,
      hubPublicKeyPem,
      host: "127.0.0.1",
      port: 0,
    });
    cleanups.push(() => roProxy.stop());
    const roProxyInfo = await roProxy.start();

    const roClient = await openTrackedWs(
      `ws://127.0.0.1:${roProxyInfo.port}/ws/browser/node-relay-br/work-sso?mode=interactive`,
    );
    const roReady = await roClient.waitForMessage((m) => m.type === "stream_ready");
    expect(roReady.mode).toBe("spectate");
    const roViewerId = String(roReady.viewerId);

    roClient.ws.send(
      JSON.stringify({
        type: "input_mouse",
        eventType: "mousePressed",
        x: 10,
        y: 10,
        button: "left",
        clickCount: 1,
      }),
    );
    const spectateErr = await roClient.waitForMessage(
      (m) => m.type === "error" && m.code === "READ_ONLY_SPECTATE",
    );
    expect(spectateErr.code).toBe("READ_ONLY_SPECTATE");

    roClient.ws.send(JSON.stringify({ type: "set_mode", mode: "interactive" }));
    const scopeErr = await roClient.waitForMessage(
      (m) => m.type === "error" && m.code === "FORBIDDEN_SCOPE",
    );
    expect(scopeErr.code).toBe("FORBIDDEN_SCOPE");
    expect(
      node.received.filter(
        (m) =>
          m.method === "browser.stream_input" &&
          (m.params as { viewerId?: string })?.viewerId === roViewerId,
      ),
    ).toHaveLength(0);
    roClient.ws.close();
    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_stop" &&
          (m.params as { viewerId?: string })?.viewerId === roViewerId,
      ),
    );

    // 3. Direct Hub RelayTunnel negative path checks (bypassing local-proxy)
    // Use a separate paired peer so we don't replace fullProxy's relay registration
    const negDev = await pairDevice(info.baseUrl, adminToken, "Neg Test Peer", ["full"]);
    const negPeer = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity: negDev.identity,
      hubPublicKeyPem,
    });
    cleanups.push(() => negPeer.close());
    await negPeer.connect();
    await expect(negPeer.openVirtualWs("/ws/browser/%ZZ/default")).rejects.toThrow(
      /INVALID_BROWSER_WS_PATH/,
    );
    await expect(negPeer.openVirtualWs("/ws/browser/node-relay-br/..")).rejects.toThrow(
      /INVALID_BROWSER_WS_PATH/,
    );
    await expect(negPeer.openVirtualWs("/ws/other")).rejects.toThrow(
      /UNSUPPORTED_VIRTUAL_WS_PATH/,
    );

    // 4. Device revoke immediately closes active /ws/browser virtual channel with 4001 and stops screencast
    const browserClosePromise = browserClient.waitForClose(5_000);
    const uiClosePromise = uiClient.waitForClose(5_000);
    const revokeRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${encodeURIComponent(fullDev.device.deviceId)}/revoke`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      },
    );
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as {
      ok: boolean;
      closedBrowserSockets: number;
      closedUiSockets: number;
    };
    expect(revokeJson.ok).toBe(true);
    expect(revokeJson.closedBrowserSockets).toBeGreaterThanOrEqual(1);
    expect(revokeJson.closedUiSockets).toBeGreaterThanOrEqual(1);

    const browserClosed = await browserClosePromise;
    expect(browserClosed.code).toBe(4001);
    const uiClosed = await uiClosePromise;
    expect(uiClosed.code).toBe(4001);

    await waitFor(() =>
      node.received.some(
        (m) =>
          m.method === "browser.stream_stop" &&
          (m.params as { viewerId?: string })?.viewerId === viewerId,
      ),
    );
  });
});
