import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { RelayPeerRecord } from "@nous/protocol";
import {
  createBlindRelayServer,
  createLocalRelayProxyServer,
  E2eeRelayCloudPort,
  generateIdentityKeyPair,
  isAllowedLocalProxyHost,
  isAllowedLocalProxyOrigin,
  isClientAbortError,
  isIdempotentHttpMethod,
  isLoopbackBindHost,
  isPerRequestTimeoutError,
  isTransportDisconnectError,
  parseLocalProxyWsPath,
  sanitizeForwardedHttpPath,
  sanitizeForwardedWsPath,
  shouldPreserveUpstreamContentLength,
  type BlindRelayServerHandle,
  type LocalRelayProxyServer,
} from "./index.js";

describe("@nous/cloud-relay local relay proxy security guards", () => {
  it("identifies loopback bind hosts accurately", () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("localhost")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost("[::1]")).toBe(true);
    expect(isLoopbackBindHost("127.0.1.1")).toBe(true);

    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
    expect(isLoopbackBindHost("::")).toBe(false);
    expect(isLoopbackBindHost("192.0.2.10")).toBe(false);
    expect(isLoopbackBindHost("evil.example")).toBe(false);
  });

  it("enforces strict Host header validation to block DNS rebinding", () => {
    expect(isAllowedLocalProxyHost("127.0.0.1:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("localhost:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("[::1]:18787", "127.0.0.1", 18787)).toBe(true);

    // DNS rebinding / mismatched port / missing Host MUST fail
    expect(isAllowedLocalProxyHost(undefined, "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("evil.example:18787", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("127.0.0.1:9999", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("127.0.0.1", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("192.0.2.10:18787", "127.0.0.1", 18787)).toBe(false);

    // Explicit non-loopback bind permits matching bind host as well as loopback
    expect(isAllowedLocalProxyHost("192.0.2.10:18787", "192.0.2.10", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("192.0.2.11:18787", "192.0.2.10", 18787)).toBe(false);
  });

  it("enforces strict Origin allowlist to block CSRF and CSWSH", () => {
    // Same-port loopback & Tauri/Nous desktop shell origins allowed
    expect(isAllowedLocalProxyOrigin("http://127.0.0.1:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://localhost:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://[::1]:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("tauri://localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://tauri.localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("https://tauri.localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("nous-app://localhost", "127.0.0.1", 18787)).toBe(true);

    // Untrusted web origins, null origins, and wrong-port loopback origins rejected
    expect(isAllowedLocalProxyOrigin("https://evil.example", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("http://127.0.0.1:5173", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("null", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("", "127.0.0.1", 18787)).toBe(false);

    // Explicit extraAllowedOrigins opt-in works (case/trailing-slash normalized)
    expect(
      isAllowedLocalProxyOrigin("http://localhost:5173", "127.0.0.1", 18787, [
        "http://localhost:5173/",
      ]),
    ).toBe(true);
  });

  it("refuses binding to non-loopback host unless allowNonLoopback is explicitly true", () => {
    const peerIdentity = generateIdentityKeyPair();
    const hubIdentity = generateIdentityKeyPair();

    expect(() =>
      createLocalRelayProxyServer({
        relayUrl: "ws://127.0.0.1:9999",
        allowLocalInsecureWs: true,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        host: "0.0.0.0",
        port: 0,
      }),
    ).toThrow(/REFUSED_NON_LOOPBACK_BIND/);

    // Explicit opt-in succeeds at construction time
    expect(() =>
      createLocalRelayProxyServer({
        relayUrl: "ws://127.0.0.1:9999",
        allowLocalInsecureWs: true,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        host: "0.0.0.0",
        port: 0,
        allowNonLoopback: true,
      }),
    ).not.toThrow();
  });

  it("classifies idempotent methods, timeouts, transport disconnects, and token query stripping accurately", () => {
    expect(isIdempotentHttpMethod("GET")).toBe(true);
    expect(isIdempotentHttpMethod("head")).toBe(true);
    expect(isIdempotentHttpMethod("OPTIONS")).toBe(true);
    expect(isIdempotentHttpMethod("POST")).toBe(false);
    expect(isIdempotentHttpMethod("PUT")).toBe(false);
    expect(isIdempotentHttpMethod("PATCH")).toBe(false);
    expect(isIdempotentHttpMethod("DELETE")).toBe(false);

    expect(isPerRequestTimeoutError(new Error("TUNNEL_HTTP_TIMEOUT: GET /api/v1/bots"))).toBe(true);
    expect(isPerRequestTimeoutError(new Error("VIRTUAL_WS_OPEN_TIMEOUT: /ws/ui"))).toBe(true);
    expect(isPerRequestTimeoutError(new Error("TUNNEL_DISCONNECTED:RELAY_SOCKET_CLOSED"))).toBe(false);

    expect(isTransportDisconnectError(new Error("E2EE_PEER_NOT_CONNECTED"))).toBe(true);
    expect(isTransportDisconnectError(new Error("RELAY_SOCKET_CLOSED"))).toBe(true);
    expect(isTransportDisconnectError(new Error("TUNNEL_DISCONNECTED:RELAY_SOCKET_CLOSED"))).toBe(true);
    expect(isTransportDisconnectError(new Error("TUNNEL_DISCONNECTED:RELAY_KEEPALIVE_TIMEOUT"))).toBe(true);
    expect(isTransportDisconnectError(new Error("TUNNEL_DISCONNECTED:RELAY_UNDELIVERABLE:OFFLINE"))).toBe(true);
    expect(isTransportDisconnectError(new Error("WebSocket is not open: readyState 3"))).toBe(true);
    const resetErr = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    expect(isTransportDisconnectError(resetErr)).toBe(true);

    expect(isTransportDisconnectError(new Error("TUNNEL_HTTP_TIMEOUT: POST /api/v1/sessions"))).toBe(false);
    expect(isTransportDisconnectError(new Error("VIRTUAL_WS_OPEN_TIMEOUT: /ws/ui"))).toBe(false);
    expect(isTransportDisconnectError(new Error("VIRTUAL_WS_REJECTED:FORBIDDEN"))).toBe(false);
    expect(isTransportDisconnectError(new Error("TUNNEL_DISCONNECTED:PEER_REVOKED"))).toBe(false);
    expect(isTransportDisconnectError(new Error("TUNNEL_DISCONNECTED:PEER_CLOSED"))).toBe(false);
    expect(isTransportDisconnectError(new Error("RELAY_PROXY_STOPPED"))).toBe(false);
    expect(isTransportDisconnectError(new Error("RELAY_INCOMPLETE_RESPONSE: truncated"))).toBe(false);

    const urlWithTokenAndOther = new URL("/api/v1/bots?token=secret&other=1&k=v", "http://127.0.0.1");
    expect(
      sanitizeForwardedHttpPath("/api/v1/bots?token=secret&other=1&k=v", urlWithTokenAndOther, true),
    ).toBe("/api/v1/bots?other=1&k=v");
    expect(
      sanitizeForwardedHttpPath("/api/v1/bots?token=secret&other=1&k=v", urlWithTokenAndOther, false),
    ).toBe("/api/v1/bots?token=secret&other=1&k=v");

    const urlWithOnlyToken = new URL("/api/v1/bots?token=secret", "http://127.0.0.1");
    expect(sanitizeForwardedHttpPath("/api/v1/bots?token=secret", urlWithOnlyToken, true)).toBe(
      "/api/v1/bots",
    );

    // Browser WS path validation & query sanitization
    expect(parseLocalProxyWsPath("/ws/ui", "/ws/ui")).toEqual({ ok: true, kind: "ui" });
    expect(
      parseLocalProxyWsPath("/ws/browser/node-1/work-sso?mode=interactive", "/ws/browser/node-1/work-sso"),
    ).toEqual({
      ok: true,
      kind: "browser",
      nodeId: "node-1",
      profileId: "work-sso",
    });
    expect(
      parseLocalProxyWsPath("/ws/browser/node%201/my%20profile", "/ws/browser/node%201/my%20profile"),
    ).toEqual({
      ok: true,
      kind: "browser",
      nodeId: "node 1",
      profileId: "my profile",
    });

    for (const badBrowserPath of [
      "/ws/browser",
      "/ws/browser/",
      "/ws/browser/node-1",
      "/ws/browser/node-1/",
      "/ws/browser/node-1/prof-1/extra",
      "/ws/browser/%ZZ/default",
      "/ws/browser/node-1/%ZZ",
      "/ws/browser/node-1/..",
      "/ws/browser/node-1/%2e%2e",
      "/ws/browser/a%2Fb/prof-1",
      "/ws/browser/a%5Cb/prof-1",
      "/ws/browser/foo/../bar/prof-1",
    ]) {
      const normalized = new URL(badBrowserPath, "http://127.0.0.1").pathname;
      const res = parseLocalProxyWsPath(badBrowserPath, normalized);
      expect(res.ok, badBrowserPath).toBe(false);
      if (!res.ok) {
        expect(res.status, badBrowserPath).toBe(400);
        expect(res.code, badBrowserPath).toBe("INVALID_BROWSER_WS_PATH");
      }
    }

    const otherRes = parseLocalProxyWsPath("/ws/other", "/ws/other");
    expect(otherRes).toEqual({
      ok: false,
      status: 404,
      statusText: "Not Found",
      code: "UNSUPPORTED_VIRTUAL_WS_PATH",
    });

    const browserQueryUrl = new URL(
      "/ws/browser/node-1/work-sso?mode=interactive&maxFps=15&lease=ls_1&token=locTok&localToken=secret2",
      "http://127.0.0.1",
    );
    expect(sanitizeForwardedWsPath(browserQueryUrl, true)).toBe(
      "/ws/browser/node-1/work-sso?mode=interactive&maxFps=15&lease=ls_1",
    );
    expect(sanitizeForwardedWsPath(browserQueryUrl, false)).toBe(
      "/ws/browser/node-1/work-sso?mode=interactive&maxFps=15&lease=ls_1&token=locTok",
    );
  });
});

describe("@nous/cloud-relay local relay proxy reliability & token isolation", () => {
  const activeRelays: BlindRelayServerHandle[] = [];
  const activePorts: E2eeRelayCloudPort[] = [];
  const activeProxies: LocalRelayProxyServer[] = [];
  const activeSockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of activeSockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const proxy of activeProxies.splice(0)) {
      await proxy.stop();
    }
    for (const port of activePorts.splice(0)) {
      await port.stop();
    }
    for (const relay of activeRelays.splice(0)) {
      await relay.stop();
    }
  });

  function makePeerRecord(peerId: string, identity: ReturnType<typeof generateIdentityKeyPair>): RelayPeerRecord {
    const now = Date.now();
    return {
      peerId,
      label: "Test Peer",
      publicKeyPem: identity.publicKeyPem,
      fingerprint: identity.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: now,
      lastSeenAt: null,
      revokedAt: null,
    };
  }

  function connectWs(url: string): Promise<{
    ws: WebSocket;
    waitForMessage: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      activeSockets.push(ws);
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<{
        predicate: (msg: Record<string, unknown>) => boolean;
        resolve: (msg: Record<string, unknown>) => void;
      }> = [];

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

      const openTimer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 5_000);
      ws.once("open", () => {
        clearTimeout(openTimer);
        resolve({
          ws,
          waitForMessage: (predicate, timeoutMs = 5_000) => {
            const hit = messages.find(predicate);
            if (hit) return Promise.resolve(hit);
            return new Promise((resMsg, rejMsg) => {
              const t = setTimeout(
                () => rejMsg(new Error(`WS msg timeout; got=${JSON.stringify(messages)}`)),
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
        });
      });
      ws.once("error", (err) => {
        clearTimeout(openTimer);
        reject(err);
      });
    });
  }

  function expectWsRejected(url: string): Promise<{ statusCode?: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      activeSockets.push(ws);
      let settled = false;
      ws.once("unexpected-response", (_req, res) => {
        const statusCode = res.statusCode;
        res.resume();
        if (!settled) {
          settled = true;
          resolve({ statusCode });
        }
      });
      ws.once("open", () => {
        ws.close();
        if (!settled) {
          settled = true;
          reject(new Error(`Expected WS upgrade rejection for ${url}`));
        }
      });
      ws.once("error", () => {
        if (!settled) {
          settled = true;
          resolve({});
        }
      });
    });
  }

  async function waitForCloudPortConnected(
    port: E2eeRelayCloudPort,
    relayServer?: BlindRelayServerHandle,
    timeoutMs = 5_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const portReady = port.getStatus().state === "connected";
      const stats = relayServer?.getStats();
      const relayReady =
        !stats || (stats.activeRooms >= 1 && stats.activeConnections >= 1);
      if (portReady && relayReady) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `CloudPort did not reconnect in time: port=${JSON.stringify(port.getStatus())}, relay=${JSON.stringify(relayServer?.getStats() ?? null)}`,
    );
  }

  it("strips local ?token= query parameter before forwarding HTTP requests over E2EE tunnel", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_token_strip", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (id) => (id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null),
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);

    const observedHttpReqs: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type !== "http_req") return;
      const payload = envelope.payload as {
        method?: string;
        path?: string;
        headers?: Record<string, string>;
      };
      observedHttpReqs.push({
        method: String(payload.method ?? "GET"),
        path: String(payload.path ?? "/"),
        headers: payload.headers ?? {},
      });
      void cloudPort.sendToPeer(peerId, {
        type: "http_res",
        id: envelope.id,
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(JSON.stringify({ receivedPath: payload.path }), "utf8").toString("base64"),
        },
        timestamp: Date.now(),
      });
    });

    await cloudPort.start();

    const localToken = "local-proxy-secret-token-never-forward";
    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      localToken,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    // Invalid query token is rejected locally and never reaches Hub
    const badRes = await fetch(`${proxyInfo.listenUrl}/api/v1/bots?token=wrong&other=1`);
    expect(badRes.status).toBe(401);
    expect(observedHttpReqs).toHaveLength(0);

    // Valid ?token=<localToken>&other=1 succeeds and strips token while preserving other=1
    const res1 = await fetch(
      `${proxyInfo.listenUrl}/api/v1/bots?token=${encodeURIComponent(localToken)}&other=1`,
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ receivedPath: "/api/v1/bots?other=1" });
    expect(observedHttpReqs[0]?.path).toBe("/api/v1/bots?other=1");
    expect(observedHttpReqs[0]?.path).not.toContain("token");
    expect(observedHttpReqs[0]?.path).not.toContain(localToken);

    // Token as sole query param leaves clean pathname without dangling '?'
    const res2 = await fetch(
      `${proxyInfo.listenUrl}/api/v1/bots?token=${encodeURIComponent(localToken)}`,
    );
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ receivedPath: "/api/v1/bots" });
    expect(observedHttpReqs[1]?.path).toBe("/api/v1/bots");
  });

  it("preserves active /ws/ui across HTTP/WS timeouts, never retries non-idempotent POST, and recovers idempotent GET after genuine relay drop", async () => {
    let relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_reliability", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      reconnectIntervalMs: 200,
      resolvePeer: (id) => (id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null),
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);

    const reqCounts = new Map<string, number>();
    let ignoreNextWsOpen = false;
    let dropFirstInflightGet = true;

    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type === "ws_open") {
        if (ignoreNextWsOpen) {
          ignoreNextWsOpen = false;
          return;
        }
        void cloudPort.sendToPeer(peerId, {
          type: "ws_opened",
          id: envelope.id,
          payload: { ok: true },
          timestamp: Date.now(),
        });
        void cloudPort.sendToPeer(peerId, {
          type: "ws_frame",
          id: envelope.id,
          payload: { data: JSON.stringify({ type: "hello" }) },
          timestamp: Date.now(),
        });
        return;
      }

      if (envelope.type === "ws_frame") {
        const payload = envelope.payload as { data?: string };
        try {
          const parsed = JSON.parse(String(payload.data ?? "{}")) as { type?: string; seq?: number };
          if (parsed.type === "ping") {
            void cloudPort.sendToPeer(peerId, {
              type: "ws_frame",
              id: envelope.id,
              payload: { data: JSON.stringify({ type: "pong", seq: parsed.seq }) },
              timestamp: Date.now(),
            });
          }
        } catch {
          // ignore
        }
        return;
      }

      if (envelope.type !== "http_req") return;
      const payload = envelope.payload as { method?: string; path?: string };
      const method = String(payload.method ?? "GET").toUpperCase();
      const path = String(payload.path ?? "/");
      const key = `${method} ${path}`;
      const count = (reqCounts.get(key) ?? 0) + 1;
      reqCounts.set(key, count);

      if (path === "/api/v1/slow-get" || path === "/api/v1/slow-post") {
        // Intentionally never respond -> triggers per-request TUNNEL_HTTP_TIMEOUT
        return;
      }
      if (path === "/api/v1/drop-post") {
        // Simulate tunnel drop mid-POST
        cloudPort.disconnectPeer(peerId, "HUB_RESTARTING");
        return;
      }
      if (path === "/api/v1/inflight-drop-get" && dropFirstInflightGet) {
        dropFirstInflightGet = false;
        cloudPort.disconnectPeer(peerId, "HUB_RESTARTING");
        return;
      }

      void cloudPort.sendToPeer(peerId, {
        type: "http_res",
        id: envelope.id,
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(JSON.stringify({ ok: true, path, attempt: count }), "utf8").toString("base64"),
        },
        timestamp: Date.now(),
      });
    });

    await cloudPort.start();

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      timeoutMs: 1_000,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    // 1. Open active bridged /ws/ui connection
    const uiWs = await connectWs(proxyInfo.wsUiUrl);
    await uiWs.waitForMessage((m) => m.type === "hello");
    expect(proxy.getActiveVirtualWsCount()).toBe(1);

    // 2. Timed-out GET returns 504, is NOT retried, and does NOT disconnect active /ws/ui
    const slowGetRes = await fetch(`${proxyInfo.listenUrl}/api/v1/slow-get`);
    expect(slowGetRes.status).toBe(504);
    expect(await slowGetRes.json()).toMatchObject({ error: "GATEWAY_TIMEOUT" });
    expect(reqCounts.get("GET /api/v1/slow-get")).toBe(1);
    expect(uiWs.ws.readyState).toBe(WebSocket.OPEN);
    expect(proxy.getActiveVirtualWsCount()).toBe(1);

    uiWs.ws.send(JSON.stringify({ type: "ping", seq: 1 }));
    expect(await uiWs.waitForMessage((m) => m.type === "pong" && m.seq === 1)).toMatchObject({
      type: "pong",
      seq: 1,
    });

    // 3. Timed-out non-idempotent POST returns 504, is NEVER retried, and preserves /ws/ui
    const slowPostRes = await fetch(`${proxyInfo.listenUrl}/api/v1/slow-post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create" }),
    });
    expect(slowPostRes.status).toBe(504);
    expect(await slowPostRes.json()).toMatchObject({ error: "GATEWAY_TIMEOUT" });
    expect(reqCounts.get("POST /api/v1/slow-post")).toBe(1);
    expect(uiWs.ws.readyState).toBe(WebSocket.OPEN);
    expect(proxy.getActiveVirtualWsCount()).toBe(1);

    uiWs.ws.send(JSON.stringify({ type: "ping", seq: 2 }));
    expect(await uiWs.waitForMessage((m) => m.type === "pong" && m.seq === 2)).toMatchObject({
      type: "pong",
      seq: 2,
    });

    // 4. Single virtual WS open timeout does NOT tear down healthy shared client / active /ws/ui
    ignoreNextWsOpen = true;
    const timedOutWs = await expectWsRejected(proxyInfo.wsUiUrl);
    expect(timedOutWs.statusCode).toBe(504);
    expect(uiWs.ws.readyState).toBe(WebSocket.OPEN);
    expect(proxy.getActiveVirtualWsCount()).toBe(1);

    uiWs.ws.send(JSON.stringify({ type: "ping", seq: 3 }));
    expect(await uiWs.waitForMessage((m) => m.type === "pong" && m.seq === 3)).toMatchObject({
      type: "pong",
      seq: 3,
    });

    // 5. Non-idempotent POST failing on genuine tunnel disconnect is NEVER retried
    const dropPostRes = await fetch(`${proxyInfo.listenUrl}/api/v1/drop-post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "once-only" }),
    });
    expect(dropPostRes.status).toBe(502);
    expect(await dropPostRes.json()).toMatchObject({ error: "RELAY_PROXY_ERROR" });
    expect(reqCounts.get("POST /api/v1/drop-post")).toBe(1);

    // 6. Idempotent GET failing on in-flight tunnel disconnect automatically reconnects and succeeds
    const inflightRecoverRes = await fetch(`${proxyInfo.listenUrl}/api/v1/inflight-drop-get`);
    expect(inflightRecoverRes.status).toBe(200);
    expect(await inflightRecoverRes.json()).toMatchObject({
      ok: true,
      path: "/api/v1/inflight-drop-get",
      attempt: 2,
    });
    expect(reqCounts.get("GET /api/v1/inflight-drop-get")).toBe(2);

    // 7. Idempotent GET after full relay socket drop (relay server restart on same port) recovers cleanly
    await relay.stop();
    activeRelays.pop();
    relay = createBlindRelayServer({ host: "127.0.0.1", port: relayInfo.port });
    activeRelays.push(relay);
    await relay.start();
    await waitForCloudPortConnected(cloudPort, relay);

    const afterRestartRes = await fetch(`${proxyInfo.listenUrl}/api/v1/after-relay-restart`);
    expect(afterRestartRes.status).toBe(200);
    expect(await afterRestartRes.json()).toMatchObject({
      ok: true,
      path: "/api/v1/after-relay-restart",
      attempt: 1,
    });
  });

  it("preserves upstream Content-Length on HEAD/204/304, streams chunks incrementally with inactivity timeout refresh, and sends http_cancel on client abort", async () => {
    expect(shouldPreserveUpstreamContentLength("HEAD", 200)).toBe(true);
    expect(shouldPreserveUpstreamContentLength("head", 206)).toBe(true);
    expect(shouldPreserveUpstreamContentLength("GET", 204)).toBe(true);
    expect(shouldPreserveUpstreamContentLength("GET", 304)).toBe(true);
    expect(shouldPreserveUpstreamContentLength("GET", 200)).toBe(false);
    expect(isClientAbortError(new Error("TUNNEL_HTTP_ABORTED: GET /video"))).toBe(true);
    expect(isTransportDisconnectError(new Error("TUNNEL_HTTP_ABORTED: GET /video"))).toBe(false);

    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_media_stream", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (id) =>
        id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null,
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);

    const receivedCancels: Array<{ id: string; reason?: string }> = [];
    const chunk0 = Buffer.alloc(64 * 1024, 0x61);
    const chunk1 = Buffer.alloc(64 * 1024, 0x62);
    const chunk2 = Buffer.alloc(64 * 1024, 0x63);
    const activeTimers = new Set<NodeJS.Timeout>();

    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type === "ws_open") {
        void cloudPort.sendToPeer(peerId, {
          type: "ws_opened",
          id: envelope.id,
          payload: { ok: true },
          timestamp: Date.now(),
        });
        void cloudPort.sendToPeer(peerId, {
          type: "ws_frame",
          id: envelope.id,
          payload: { data: JSON.stringify({ type: "hello" }) },
          timestamp: Date.now(),
        });
        return;
      }

      if (envelope.type === "ws_frame") {
        const payload = envelope.payload as { data?: string };
        try {
          const parsed = JSON.parse(String(payload.data ?? "{}")) as { type?: string; seq?: number };
          if (parsed.type === "ping") {
            void cloudPort.sendToPeer(peerId, {
              type: "ws_frame",
              id: envelope.id,
              payload: { data: JSON.stringify({ type: "pong", seq: parsed.seq }) },
              timestamp: Date.now(),
            });
          }
        } catch {
          // ignore
        }
        return;
      }

      if (envelope.type === "http_cancel") {
        const payload = (envelope.payload ?? {}) as { reason?: string };
        receivedCancels.push({ id: String(envelope.id ?? ""), reason: payload.reason });
        return;
      }

      if (envelope.type !== "http_req") return;
      const payload = envelope.payload as { method?: string; path?: string };
      const method = String(payload.method ?? "GET").toUpperCase();
      const path = String(payload.path ?? "/");

      // 1. HEAD with full media size Content-Length
      if (method === "HEAD" && path === "/api/v1/media/video.mp4") {
        void cloudPort.sendToPeer(peerId, {
          type: "http_res",
          id: envelope.id,
          payload: {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "accept-ranges": "bytes",
              "content-length": "52428800",
            },
            bodyB64: "",
            chunked: false,
            totalBytes: 0,
          },
          timestamp: Date.now(),
        });
        return;
      }

      // 2. Slow multi-chunk video stream whose total duration (3 * 450ms = 1350ms) exceeds
      //    per-request inactivity timeoutMs (1000ms), proving timer refresh + incremental streaming.
      if (method === "GET" && path === "/api/v1/media/slow-stream.mp4") {
        const chunks = [chunk0, chunk1, chunk2];
        const totalBytes = chunks.reduce((acc, b) => acc + b.byteLength, 0);
        void cloudPort.sendToPeer(peerId, {
          type: "http_res",
          id: envelope.id,
          payload: {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes 0-${totalBytes - 1}/10485760`,
              "accept-ranges": "bytes",
            },
            chunked: true,
            totalBytes,
            totalChunks: chunks.length,
          },
          timestamp: Date.now(),
        });
        chunks.forEach((buf, seq) => {
          const t = setTimeout(() => {
            activeTimers.delete(t);
            void cloudPort.sendToPeer(peerId, {
              type: "http_res_chunk",
              id: envelope.id,
              payload: {
                seq,
                dataB64: buf.toString("base64"),
                final: seq === chunks.length - 1,
              },
              timestamp: Date.now(),
            });
          }, seq === 0 ? 30 : seq * 450);
          activeTimers.add(t);
        });
        return;
      }

      // 3. Stalled stream that emits chunk 0 then waits for client abort
      if (method === "GET" && path === "/api/v1/media/abort-me.mp4") {
        void cloudPort.sendToPeer(peerId, {
          type: "http_res",
          id: envelope.id,
          payload: {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": "bytes 0-131071/10485760",
            },
            chunked: true,
            totalBytes: 128 * 1024,
            totalChunks: 2,
          },
          timestamp: Date.now(),
        });
        const t = setTimeout(() => {
          activeTimers.delete(t);
          void cloudPort.sendToPeer(peerId, {
            type: "http_res_chunk",
            id: envelope.id,
            payload: {
              seq: 0,
              dataB64: chunk0.toString("base64"),
              final: false,
            },
            timestamp: Date.now(),
          });
        }, 20);
        activeTimers.add(t);
      }
    });

    await cloudPort.start();

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      timeoutMs: 1_000,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    const uiWs = await connectWs(proxyInfo.wsUiUrl);
    await uiWs.waitForMessage((m) => m.type === "hello");

    try {
      // A. HEAD preserves upstream Content-Length (52428800, NOT "0")
      const headRes = await fetch(`${proxyInfo.listenUrl}/api/v1/media/video.mp4`, {
        method: "HEAD",
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-length")).toBe("52428800");
      expect(headRes.headers.get("accept-ranges")).toBe("bytes");

      // B. Incremental streaming: chunk 0 arrives immediately (ttfb << total) and total > timeoutMs succeeds
      const streamStart = Date.now();
      let firstByteElapsedMs = -1;
      const receivedParts: Buffer[] = [];
      const streamResult = await new Promise<{
        status: number;
        contentLength?: string;
        body: Buffer;
        totalMs: number;
      }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxyInfo.port,
            method: "GET",
            path: "/api/v1/media/slow-stream.mp4",
          },
          (res) => {
            res.on("data", (d: Buffer) => {
              if (firstByteElapsedMs < 0) {
                firstByteElapsedMs = Date.now() - streamStart;
              }
              receivedParts.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
            });
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                contentLength: res.headers["content-length"],
                body: Buffer.concat(receivedParts),
                totalMs: Date.now() - streamStart,
              });
            });
          },
        );
        req.on("error", reject);
        req.end();
      });

      expect(streamResult.status).toBe(206);
      expect(streamResult.contentLength).toBe(String(192 * 1024));
      expect(streamResult.body.equals(Buffer.concat([chunk0, chunk1, chunk2]))).toBe(true);
      // First chunk arrived well before the final chunk at ~900ms
      expect(firstByteElapsedMs).toBeGreaterThanOrEqual(0);
      expect(firstByteElapsedMs).toBeLessThan(350);
      expect(streamResult.totalMs).toBeGreaterThanOrEqual(800);

      // C. Client abort mid-stream sends `http_cancel` to Hub and keeps /ws/ui alive
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxyInfo.port,
            method: "GET",
            path: "/api/v1/media/abort-me.mp4",
          },
          (res) => {
            res.once("data", () => {
              // Abort local HTTP connection right after receiving chunk 0
              req.destroy();
              resolve();
            });
          },
        );
        req.on("error", () => {
          // Expected on req.destroy()
        });
        req.end();
        setTimeout(() => reject(new Error("Timed out waiting for chunk 0")), 3_000);
      });

      const cancelDeadline = Date.now() + 3_000;
      while (receivedCancels.length === 0 && Date.now() < cancelDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(receivedCancels.length).toBeGreaterThanOrEqual(1);
      expect(receivedCancels[0]?.reason).toBe("CLIENT_ABORTED");

      // Shared E2EE tunnel & /ws/ui remain 100% healthy after client abort
      expect(uiWs.ws.readyState).toBe(WebSocket.OPEN);
      uiWs.ws.send(JSON.stringify({ type: "ping", seq: 99 }));
      expect(await uiWs.waitForMessage((m) => m.type === "pong" && m.seq === 99)).toMatchObject({
        type: "pong",
        seq: 99,
      });
    } finally {
      for (const t of activeTimers) clearTimeout(t);
    }
  });
});

describe("@nous/cloud-relay LAN-direct-first auto-failover & anti-spoofing", () => {
  const activeRelays: BlindRelayServerHandle[] = [];
  const activePorts: E2eeRelayCloudPort[] = [];
  const activeProxies: LocalRelayProxyServer[] = [];
  const activeSockets: WebSocket[] = [];
  const activeLanServers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const ws of activeSockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const proxy of activeProxies.splice(0)) {
      await proxy.stop();
    }
    for (const port of activePorts.splice(0)) {
      await port.stop();
    }
    for (const relay of activeRelays.splice(0)) {
      await relay.stop();
    }
    for (const lan of activeLanServers.splice(0)) {
      await lan.close();
    }
  });

  function makePeerRecord(peerId: string, identity: ReturnType<typeof generateIdentityKeyPair>): RelayPeerRecord {
    const now = Date.now();
    return {
      peerId,
      label: "LAN Test Peer",
      publicKeyPem: identity.publicKeyPem,
      fingerprint: identity.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: now,
      lastSeenAt: null,
      revokedAt: null,
    };
  }

  async function startMockLanHub(opts: {
    port?: number;
    hubFingerprint: string | null;
    requiredToken?: string;
    exposeViaBootstrapOnly?: boolean;
    onAbortObserved?: () => void;
    onAuthHeader?: (auth: string | undefined, path: string) => void;
  }): Promise<{
    port: number;
    baseUrl: string;
    wsConnections: WebSocket[];
    close: () => Promise<void>;
  }> {
    const wsConnections: WebSocket[] = [];
    const wss = new WebSocketServer({ noServer: true });
    const mediaPayload = Buffer.alloc(128 * 1024, 0x41);
    mediaPayload.write("LAN_MEDIA", 0, "ascii");

    const srv: Server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      opts.onAuthHeader?.(auth, url.pathname);

      if (opts.requiredToken && auth !== `Bearer ${opts.requiredToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }

      if (url.pathname === "/api/v1/relay/status") {
        if (opts.exposeViaBootstrapOnly) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "NOT_FOUND" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hubFingerprint: opts.hubFingerprint }));
        return;
      }

      if (url.pathname === "/api/v1/bootstrap") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authenticated: true, hubFingerprint: opts.hubFingerprint }));
        return;
      }

      if (url.pathname === "/api/v1/echo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ via: "lan", auth: Boolean(auth) }));
        return;
      }

      if (url.pathname === "/api/v1/media/clip.mp4") {
        const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "content-type": "video/mp4",
            "accept-ranges": "bytes",
            "content-length": String(mediaPayload.byteLength),
          });
          res.end();
          return;
        }
        if (range === "bytes=0-1023") {
          const slice = mediaPayload.subarray(0, 1024);
          res.writeHead(206, {
            "content-type": "video/mp4",
            "accept-ranges": "bytes",
            "content-range": `bytes 0-1023/${mediaPayload.byteLength}`,
            "content-length": String(slice.byteLength),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(mediaPayload.byteLength),
        });
        res.end(mediaPayload);
        return;
      }

      if (url.pathname === "/api/v1/media/stall") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write(Buffer.alloc(16 * 1024, 0x5a));
        req.once("close", () => {
          opts.onAbortObserved?.();
        });
        res.once("close", () => {
          if (!res.writableFinished) {
            opts.onAbortObserved?.();
          }
        });
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    });

    srv.on("upgrade", (req, socket, head) => {
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (opts.requiredToken && auth !== `Bearer ${opts.requiredToken}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsConnections.push(ws);
        ws.send(JSON.stringify({ type: "hello", via: "lan" }));
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(raw.toString("utf8")) as { type?: string; seq?: number };
            if (msg.type === "ping") {
              ws.send(JSON.stringify({ type: "pong", via: "lan", seq: msg.seq }));
            }
          } catch {
            // ignore
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(opts.port ?? 0, "127.0.0.1", () => {
        srv.off("error", reject);
        resolve();
      });
    });
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const handle = {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      wsConnections,
      close: async () => {
        for (const ws of wsConnections.splice(0)) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        await new Promise<void>((r) => wss.close(() => r()));
        srv.closeAllConnections?.();
        await new Promise<void>((r) => srv.close(() => r()));
      },
    };
    activeLanServers.push(handle);
    return handle;
  }

  function connectWs(url: string): Promise<{
    ws: WebSocket;
    waitForMessage: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
    waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      activeSockets.push(ws);
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<{
        predicate: (msg: Record<string, unknown>) => boolean;
        resolve: (msg: Record<string, unknown>) => void;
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
        for (const w of closeWaiters.splice(0)) w(closedInfo);
      });

      const openTimer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 5_000);
      ws.once("open", () => {
        clearTimeout(openTimer);
        resolve({
          ws,
          waitForMessage: (predicate, timeoutMs = 5_000) => {
            const hit = messages.find(predicate);
            if (hit) return Promise.resolve(hit);
            return new Promise((resMsg, rejMsg) => {
              const t = setTimeout(
                () => rejMsg(new Error(`WS msg timeout; got=${JSON.stringify(messages)}`)),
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
        clearTimeout(openTimer);
        reject(err);
      });
    });
  }

  it("streams direct LAN HTTP (HEAD, Range 206, client abort) & /ws/ui when fingerprint matches, and bypasses proxyUrl", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_lan_direct", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (id) => (id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null),
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);
    await cloudPort.start();

    let abortObserved = false;
    const seenAuths: Array<{ auth: string | undefined; path: string }> = [];
    const lanHub = await startMockLanHub({
      hubFingerprint: hubIdentity.fingerprint,
      requiredToken: "lan-secret-token",
      exposeViaBootstrapOnly: true,
      onAbortObserved: () => {
        abortObserved = true;
      },
      onAuthHeader: (auth, path) => {
        seenAuths.push({ auth, path });
      },
    });

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      // Deliberately point outbound relay proxyUrl at an unreachable port to prove LAN traffic never uses proxyUrl
      proxyUrl: "http://127.0.0.1:1",
      directUrl: lanHub.baseUrl,
      directToken: "lan-secret-token",
      directProbeTimeoutMs: 800,
      directProbeIntervalMs: 0,
      host: "127.0.0.1",
      port: 0,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    expect(proxyInfo.transport).toBe("direct");
    expect(proxyInfo.directConfigured).toBe(true);
    expect(proxyInfo.hubFingerprint).toBe(hubIdentity.fingerprint);

    // /_nous/proxy-status reports direct mode with CORS expose header
    const statusRes = await fetch(`${proxyInfo.listenUrl}/_nous/proxy-status`, {
      headers: { origin: "http://tauri.localhost" },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(statusRes.headers.get("access-control-expose-headers")).toContain("x-nous-proxy-transport");
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      transport: "direct",
      directConfigured: true,
      directHealthy: true,
      hubFingerprint: hubIdentity.fingerprint,
    });

    // Direct HTTP GET injects directToken Bearer auth and sets x-nous-proxy-transport: direct
    const echoRes = await fetch(`${proxyInfo.listenUrl}/api/v1/echo`, {
      headers: { origin: "http://tauri.localhost" },
    });
    expect(echoRes.status).toBe(200);
    expect(echoRes.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(echoRes.headers.get("access-control-expose-headers")).toContain("x-nous-proxy-transport");
    expect(await echoRes.json()).toEqual({ via: "lan", auth: true });
    expect(seenAuths.some((s) => s.path === "/api/v1/echo" && s.auth === "Bearer lan-secret-token")).toBe(true);

    // HEAD preserves upstream Content-Length
    const headRes = await fetch(`${proxyInfo.listenUrl}/api/v1/media/clip.mp4`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(headRes.headers.get("content-length")).toBe(String(128 * 1024));

    // Range request preserves 206 Partial Content & Content-Range
    const rangeRes = await fetch(`${proxyInfo.listenUrl}/api/v1/media/clip.mp4`, {
      headers: { range: "bytes=0-1023" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-1023/${128 * 1024}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.byteLength).toBe(1024);
    expect(rangeBuf.subarray(0, 9).toString("ascii")).toBe("LAN_MEDIA");

    // Client abort propagates immediately to upstream LAN request
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: proxyInfo.port, method: "GET", path: "/api/v1/media/stall" },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => {
        // expected
      });
      req.end();
      setTimeout(() => reject(new Error("Timed out waiting for stall stream chunk")), 3_000);
    });
    const abortDeadline = Date.now() + 2_000;
    while (!abortObserved && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(abortObserved).toBe(true);

    // Direct /ws/ui bridge forwards frames bidirectionally
    const uiWs = await connectWs(proxyInfo.wsUiUrl);
    expect(await uiWs.waitForMessage((m) => m.type === "hello")).toMatchObject({
      type: "hello",
      via: "lan",
    });
    expect(proxy.getActiveVirtualWsCount()).toBe(1);
    uiWs.ws.send(JSON.stringify({ type: "ping", seq: 7 }));
    expect(await uiWs.waitForMessage((m) => m.type === "pong" && m.seq === 7)).toMatchObject({
      type: "pong",
      via: "lan",
      seq: 7,
    });
  });

  it("rejects spoofed LAN servers with mismatched hubFingerprint and stays safely on E2EE Relay", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const attackerIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_anti_spoof", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (id) => (id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null),
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);
    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type !== "http_req") return;
      void cloudPort.sendToPeer(peerId, {
        type: "http_res",
        id: envelope.id,
        payload: {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(JSON.stringify({ via: "relay-safe" }), "utf8").toString("base64"),
        },
        timestamp: Date.now(),
      });
    });
    await cloudPort.start();

    const spoofedLan = await startMockLanHub({
      hubFingerprint: attackerIdentity.fingerprint,
    });

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      directUrl: spoofedLan.baseUrl,
      directProbeTimeoutMs: 500,
      directProbeIntervalMs: 0,
      host: "127.0.0.1",
      port: 0,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    expect(proxyInfo.transport).toBe("relay");
    const statusRes = await fetch(`${proxyInfo.listenUrl}/_nous/proxy-status`);
    expect(statusRes.headers.get("x-nous-proxy-transport")).toBe("relay");
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      transport: "relay",
      directConfigured: true,
      directHealthy: false,
      hubFingerprint: hubIdentity.fingerprint,
    });

    const echoRes = await fetch(`${proxyInfo.listenUrl}/api/v1/echo`);
    expect(echoRes.status).toBe(200);
    expect(echoRes.headers.get("x-nous-proxy-transport")).toBe("relay");
    expect(await echoRes.json()).toEqual({ via: "relay-safe" });
  });

  it("auto-fails over direct -> relay on LAN outage and switches back relay -> direct with WS 1012 TRANSPORT_SWITCHED", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRecord = makePeerRecord("peer_failover_cycle", peerIdentity);

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (id) => (id === peerRecord.peerId || id === peerRecord.fingerprint ? peerRecord : null),
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);
    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type === "ws_open") {
        void cloudPort.sendToPeer(peerId, {
          type: "ws_opened",
          id: envelope.id,
          payload: { ok: true },
          timestamp: Date.now(),
        });
        void cloudPort.sendToPeer(peerId, {
          type: "ws_frame",
          id: envelope.id,
          payload: { data: JSON.stringify({ type: "hello", via: "relay" }) },
          timestamp: Date.now(),
        });
        return;
      }
      if (envelope.type === "http_req") {
        void cloudPort.sendToPeer(peerId, {
          type: "http_res",
          id: envelope.id,
          payload: {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyB64: Buffer.from(JSON.stringify({ via: "relay" }), "utf8").toString("base64"),
          },
          timestamp: Date.now(),
        });
      }
    });
    await cloudPort.start();

    let lanHub = await startMockLanHub({
      hubFingerprint: hubIdentity.fingerprint,
    });
    const lanPort = lanHub.port;

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
      directUrl: lanHub.baseUrl,
      directProbeTimeoutMs: 400,
      directProbeIntervalMs: 120,
      host: "127.0.0.1",
      port: 0,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();
    expect(proxyInfo.transport).toBe("direct");

    // 1. Direct LAN WS + HTTP active
    const directWs = await connectWs(proxyInfo.wsUiUrl);
    expect(await directWs.waitForMessage((m) => m.type === "hello")).toMatchObject({
      type: "hello",
      via: "lan",
    });
    const r1 = await fetch(`${proxyInfo.listenUrl}/api/v1/echo`);
    expect(r1.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(await r1.json()).toMatchObject({ via: "lan" });

    // 2. LAN goes down -> idempotent GET fails over seamlessly to Relay AND direct WS closes with 1012
    const directClosePromise = directWs.waitForClose(4_000);
    await lanHub.close();
    activeLanServers.pop();

    const r2 = await fetch(`${proxyInfo.listenUrl}/api/v1/echo`);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-nous-proxy-transport")).toBe("relay");
    expect(await r2.json()).toEqual({ via: "relay" });

    const directClosed = await directClosePromise;
    expect(directClosed.code).toBe(1012);
    expect(directClosed.reason).toBe("TRANSPORT_SWITCHED");

    const relayStatus = (await (await fetch(`${proxyInfo.listenUrl}/_nous/proxy-status`)).json()) as {
      transport: string;
      directHealthy: boolean;
      lastSwitchAt: number | null;
    };
    expect(relayStatus.transport).toBe("relay");
    expect(relayStatus.directHealthy).toBe(false);
    expect(typeof relayStatus.lastSwitchAt).toBe("number");

    // 3. Reconnect WS over Relay, then bring LAN back -> periodic probe switches back to direct & closes Relay WS with 1012
    const relayWs = await connectWs(proxyInfo.wsUiUrl);
    expect(await relayWs.waitForMessage((m) => m.type === "hello")).toMatchObject({
      type: "hello",
      via: "relay",
    });
    const relayClosePromise = relayWs.waitForClose(5_000);

    lanHub = await startMockLanHub({
      port: lanPort,
      hubFingerprint: hubIdentity.fingerprint,
    });

    const relayClosed = await relayClosePromise;
    expect(relayClosed.code).toBe(1012);
    expect(relayClosed.reason).toBe("TRANSPORT_SWITCHED");

    const r3 = await fetch(`${proxyInfo.listenUrl}/api/v1/echo`);
    expect(r3.status).toBe(200);
    expect(r3.headers.get("x-nous-proxy-transport")).toBe("direct");
    expect(await r3.json()).toMatchObject({ via: "lan" });

    const finalStatus = (await (await fetch(`${proxyInfo.listenUrl}/_nous/proxy-status`)).json()) as {
      transport: string;
      directHealthy: boolean;
    };
    expect(finalStatus.transport).toBe("direct");
    expect(finalStatus.directHealthy).toBe(true);
  });

  it("forwards /ws/browser/:nodeId/:profileId in both direct (with >=4MiB payload) and relay modes, strips localToken, never synthesizes acks, and rejects malformed/unsupported paths", async () => {
    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0, maxFrameBytes: 4 * 1024 * 1024 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const peerRecord = makePeerRecord("peer_browser_ws", peerIdentity);
    const relayOpenedPaths: string[] = [];
    const relayInboundFrames: string[] = [];
    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRecord.peerId || idOrFp === peerRecord.fingerprint ? peerRecord : null,
      listPeers: () => [peerRecord],
    });
    activePorts.push(cloudPort);
    cloudPort.onPeerMessage((peerId, envelope) => {
      if (envelope.type === "ws_open") {
        const path = String((envelope.payload as { path?: unknown })?.path ?? "");
        relayOpenedPaths.push(path);
        void cloudPort.sendToPeer(peerId, {
          type: "ws_opened",
          id: envelope.id,
          payload: { path },
          timestamp: Date.now(),
        });
        void cloudPort.sendToPeer(peerId, {
          type: "ws_frame",
          id: envelope.id,
          payload: { data: JSON.stringify({ type: "stream_ready", via: "relay", path }) },
          timestamp: Date.now(),
        });
        void cloudPort.sendToPeer(peerId, {
          type: "ws_frame",
          id: envelope.id,
          payload: { data: JSON.stringify({ type: "frame", seq: 1, data: "relay-jpeg-1" }) },
          timestamp: Date.now(),
        });
        return;
      }
      if (envelope.type === "ws_frame") {
        const raw = String((envelope.payload as { data?: unknown })?.data ?? "");
        relayInboundFrames.push(raw);
        const parsed = JSON.parse(raw) as { type?: string; seq?: number };
        if (parsed.type === "ack" && parsed.seq === 1) {
          void cloudPort.sendToPeer(peerId, {
            type: "ws_frame",
            id: envelope.id,
            payload: { data: JSON.stringify({ type: "frame", seq: 2, data: "relay-jpeg-2" }) },
            timestamp: Date.now(),
          });
        }
      }
    });
    await cloudPort.start();

    // Custom LAN Hub mock capturing /ws/browser upgrade URL & forwarding large (>1.5 MiB) frame
    const lanReceivedPaths: string[] = [];
    const lanInboundFrames: string[] = [];
    const largeJpegB64 = "A".repeat(1_600_000);
    const lanWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    const lanServer = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/api/v1/relay/status") {
        const payload = JSON.stringify({ ok: true, hubFingerprint: hubIdentity.fingerprint });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    lanServer.on("upgrade", (req, socket, head) => {
      lanReceivedPaths.push(req.url ?? "");
      lanWss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "stream_ready", via: "direct" }));
        ws.send(JSON.stringify({ type: "frame", seq: 1, data: largeJpegB64 }));
        ws.on("message", (raw) => {
          const text = raw.toString("utf8");
          lanInboundFrames.push(text);
          const parsed = JSON.parse(text) as { type?: string; seq?: number };
          if (parsed.type === "ack" && parsed.seq === 1) {
            ws.send(JSON.stringify({ type: "frame", seq: 2, data: "direct-jpeg-2" }));
          }
        });
      });
    });
    await new Promise<void>((resolveListen) => lanServer.listen(0, "127.0.0.1", resolveListen));
    const lanAddr = lanServer.address() as { port: number };
    const lanBaseUrl = `http://127.0.0.1:${lanAddr.port}`;
    const closeLan = async () => {
      await new Promise<void>((r) => lanWss.close(() => r()));
      await new Promise<void>((r) => lanServer.close(() => r()));
    };

    try {
      const proxy = createLocalRelayProxyServer({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        directUrl: lanBaseUrl,
        directToken: "direct-hub-secret",
        localToken: "proxy-local-secret",
        directProbeTimeoutMs: 400,
        directProbeIntervalMs: 0,
        host: "127.0.0.1",
        port: 0,
      });
      activeProxies.push(proxy);
      const info = await proxy.start();
      expect(info.transport).toBe("direct");

      // Negative path checks on upgrade: malformed %ZZ -> 400, unsupported /ws/other -> 404
      const expectUpgradeRejected = (wsPath: string, expectedStatus: number) =>
        new Promise<void>((resolveCheck, rejectCheck) => {
          const badWs = new WebSocket(`ws://127.0.0.1:${info.port}${wsPath}`);
          activeSockets.push(badWs);
          badWs.once("unexpected-response", (_req, res) => {
            res.resume();
            try {
              expect(res.statusCode).toBe(expectedStatus);
              resolveCheck();
            } catch (err) {
              rejectCheck(err);
            }
          });
          badWs.once("open", () => rejectCheck(new Error(`Expected ${expectedStatus} for ${wsPath}`)));
          badWs.once("error", () => {});
        });

      await expectUpgradeRejected("/ws/browser/%ZZ/default?token=proxy-local-secret", 400);
      await expectUpgradeRejected("/ws/other?token=proxy-local-secret", 404);

      // 1. Direct mode: forwards /ws/browser + large >1.5MiB frame + strips local token + real-ack only
      const directWs = await connectWs(
        `ws://127.0.0.1:${info.port}/ws/browser/node-lan/work-sso?mode=interactive&maxFps=15&lease=ls_1&token=proxy-local-secret&localToken=secret2`,
      );
      expect(await directWs.waitForMessage((m) => m.type === "stream_ready")).toMatchObject({
        type: "stream_ready",
        via: "direct",
      });
      const frame1 = await directWs.waitForMessage((m) => m.type === "frame" && m.seq === 1);
      expect((frame1.data as string).length).toBe(largeJpegB64.length);
      expect(lanReceivedPaths[0]).toBe("/ws/browser/node-lan/work-sso?mode=interactive&maxFps=15&lease=ls_1");
      // Strictly zero synthetic acks before client sends real ack!
      await new Promise((r) => setTimeout(r, 40));
      expect(lanInboundFrames).toHaveLength(0);

      directWs.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
      const frame2 = await directWs.waitForMessage((m) => m.type === "frame" && m.seq === 2);
      expect(frame2.data).toBe("direct-jpeg-2");
      expect(lanInboundFrames).toEqual([JSON.stringify({ type: "ack", seq: 1 })]);
      directWs.ws.close();

      // 2. Relay mode: shut down LAN Hub, reprobe -> switch to relay -> verify /ws/browser over E2EE tunnel
      await closeLan();
      expect(await proxy.reprobeDirect()).toBe(false);
      expect(proxy.getStatus().transport).toBe("relay");

      const relayWs = await connectWs(
        `ws://127.0.0.1:${info.port}/ws/browser/node-rel/work-sso?mode=interactive&maxFps=12&leaseId=ls_2&token=proxy-local-secret`,
      );
      expect(await relayWs.waitForMessage((m) => m.type === "stream_ready")).toMatchObject({
        type: "stream_ready",
        via: "relay",
        path: "/ws/browser/node-rel/work-sso?mode=interactive&maxFps=12&leaseId=ls_2",
      });
      expect(relayOpenedPaths).toContain(
        "/ws/browser/node-rel/work-sso?mode=interactive&maxFps=12&leaseId=ls_2",
      );
      expect(await relayWs.waitForMessage((m) => m.type === "frame" && m.seq === 1)).toMatchObject({
        type: "frame",
        seq: 1,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(relayInboundFrames).toHaveLength(0);

      relayWs.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
      expect(await relayWs.waitForMessage((m) => m.type === "frame" && m.seq === 2)).toMatchObject({
        type: "frame",
        seq: 2,
        data: "relay-jpeg-2",
      });
      expect(relayInboundFrames).toEqual([JSON.stringify({ type: "ack", seq: 1 })]);
      relayWs.ws.close();
    } finally {
      await closeLan().catch(() => undefined);
    }
  });
});
