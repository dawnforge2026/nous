import { mkdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createBlindRelayServer,
  createLocalRelayProxyServer,
  generateIdentityKeyPair,
  type LocalRelayProxyServer,
} from "@nous/cloud-relay";
import { HubServer } from "./hub-server.js";

const activeHubs: HubServer[] = [];
const activeRelays: Array<ReturnType<typeof createBlindRelayServer>> = [];
const activeProxies: LocalRelayProxyServer[] = [];
const activeSockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempKeysDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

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
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
  for (const relay of activeRelays.splice(0)) {
    await relay.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function rawHttpCall(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function connectWsAndCollect(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitForMessage: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    activeSockets.push(ws);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    // Attach message/close listeners BEFORE open to avoid missing immediate hello frame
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
        // ignore non-JSON
      }
    });

    ws.on("close", (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString("utf8") };
      for (const w of closeWaiters.splice(0)) {
        w(closedInfo);
      }
    });

    const openTimer = setTimeout(() => {
      reject(new Error(`WS connect timeout: ${url}`));
    }, 5_000);

    ws.once("open", () => {
      clearTimeout(openTimer);
      resolve({
        ws,
        messages,
        waitForMessage: (predicate, timeoutMs = 5_000) => {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resMsg, rejMsg) => {
            const t = setTimeout(
              () => rejMsg(new Error(`WS message timeout; received: ${JSON.stringify(messages)}`)),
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

function expectWsRejected(
  url: string,
  headers?: Record<string, string>,
): Promise<{ statusCode?: number; error?: Error }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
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
        reject(new Error(`Expected WS upgrade rejection for ${url}, but connection opened`));
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        resolve({ error: err });
      }
    });
  });
}

async function waitForRelayConnected(hub: HubServer, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hub.cloudPort.getStatus().state === "connected") return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Hub cloudPort did not connect in time: ${JSON.stringify(hub.cloudPort.getStatus())}`);
}

describe("@nous/hub + @nous/cloud-relay LocalRelayProxy E2E (HTTP + /ws/ui + Anti-Hijack Guards)", () => {
  it("bridges HTTP APIs and live bidirectional /ws/ui streaming over E2EE Blind Relay while enforcing Host/Origin/path guards and peer revocation", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-hub-secret-never-sent-by-local-client",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: makeTempKeysDir("nous-local-proxy-e2e-1"),
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 250,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(hub);
    const hubInfo = await hub.start();
    await waitForRelayConnected(hub);

    const hubPubPem = hub.cloudPort.getStatus().hubPublicKeyPem!;
    const peerIdentity = generateIdentityKeyPair();
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-hub-secret-never-sent-by-local-client",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "peer_desktop_proxy",
        label: "Company Desktop Proxy",
        publicKeyPem: peerIdentity.publicKeyPem,
      }),
    });
    expect(pairRes.status).toBe(201);

    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hubPubPem,
      host: "127.0.0.1",
      port: 0,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();

    // 1. Direct loopback HTTP API works without exposing Hub API token
    const healthRes = await fetch(`${proxyInfo.listenUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()) as { ok: boolean }).toMatchObject({ ok: true });

    const botsRes = await fetch(`${proxyInfo.listenUrl}/api/v1/bots`);
    expect(botsRes.status).toBe(200);
    expect(((await botsRes.json()) as { bots: unknown[] }).bots).toEqual([]);

    // 2. Trusted Tauri Desktop origin succeeds on CORS preflight + HTTP + /ws/ui upgrade
    const tauriPreflight = await rawHttpCall({
      port: proxyInfo.port,
      method: "OPTIONS",
      path: "/api/v1/bots",
      headers: {
        host: `127.0.0.1:${proxyInfo.port}`,
        origin: "http://tauri.localhost",
      },
    });
    expect(tauriPreflight.status).toBe(204);
    expect(tauriPreflight.headers["access-control-allow-origin"]).toBe("http://tauri.localhost");

    const tauriGet = await rawHttpCall({
      port: proxyInfo.port,
      method: "GET",
      path: "/api/v1/bots",
      headers: {
        host: `127.0.0.1:${proxyInfo.port}`,
        origin: "http://tauri.localhost",
      },
    });
    expect(tauriGet.status).toBe(200);
    expect(tauriGet.headers["access-control-allow-origin"]).toBe("http://tauri.localhost");

    // 3. Anti-hijack guards: DNS rebinding Host and untrusted Origin are blocked on BOTH HTTP and WS
    const evilHostHttp = await rawHttpCall({
      port: proxyInfo.port,
      method: "GET",
      path: "/api/v1/bots",
      headers: { host: `evil.example:${proxyInfo.port}` },
    });
    expect(evilHostHttp.status).toBe(403);
    expect(JSON.parse(evilHostHttp.body)).toMatchObject({ error: "FORBIDDEN_HOST" });

    const evilOriginHttp = await rawHttpCall({
      port: proxyInfo.port,
      method: "GET",
      path: "/api/v1/bots",
      headers: {
        host: `127.0.0.1:${proxyInfo.port}`,
        origin: "https://evil.example",
      },
    });
    expect(evilOriginHttp.status).toBe(403);
    expect(JSON.parse(evilOriginHttp.body)).toMatchObject({ error: "CORS_ORIGIN_DENIED" });

    const evilHostWs = await expectWsRejected(proxyInfo.wsUiUrl, {
      host: `evil.example:${proxyInfo.port}`,
    });
    expect(evilHostWs.statusCode).toBe(403);

    const evilOriginWs = await expectWsRejected(proxyInfo.wsUiUrl, {
      origin: "https://evil.example",
    });
    expect(evilOriginWs.statusCode).toBe(403);

    const unsupportedWsPath = await expectWsRejected(
      `ws://127.0.0.1:${proxyInfo.port}/ws/pty/node-1/main`,
    );
    expect(unsupportedWsPath.statusCode).toBe(404);

    // 4. Live bidirectional /ws/ui streaming through the local proxy
    const uiClient = await connectWsAndCollect(proxyInfo.wsUiUrl, {
      origin: "http://tauri.localhost",
    });
    expect(proxy.getActiveVirtualWsCount()).toBe(1);

    const hello = await uiClient.waitForMessage(
      (m) => m.scope === "system" && (m.event as { type?: string } | undefined)?.type === "hello",
    );
    expect((hello.event as { supportsSubscribe?: boolean }).supportsSubscribe).toBe(true);

    // Bidirectional client -> Hub -> client ping/pong and subscribe over virtual /ws/ui
    uiClient.ws.send(JSON.stringify({ type: "ping" }));
    const pong = await uiClient.waitForMessage((m) => m.type === "pong");
    expect(pong.type).toBe("pong");

    uiClient.ws.send(
      JSON.stringify({
        type: "subscribe",
        activeSessionId: "sess_relay_live",
        ephemeralMode: "active_only",
      }),
    );
    await uiClient.waitForMessage(
      (m) => m.scope === "system" && (m.event as { type?: string } | undefined)?.type === "subscribed",
    );

    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Relay Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_local_relay_test",
      capabilities: {
        acpProviders: ["agy-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [tmpdir()],
    });

    const seedBotRes = await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-hub-secret-never-sent-by-local-client",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Remote Relay Bot",
        description: "Test bot for local relay proxy E2E",
        defaultNodeId: "node-local",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-4-neon",
        homeDir: join(tmpdir(), "nous-remote-relay-bot"),
      }),
    });
    expect(seedBotRes.status).toBe(201);
    const { bot } = (await seedBotRes.json()) as { bot: { id: string } };

    // Defense-in-depth: admin-only mutations remain 403 FORBIDDEN_SCOPE over relay peer
    const adminBotRes = await fetch(`${proxyInfo.listenUrl}/api/v1/bots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Unauthorized Admin Bot",
        defaultNodeId: "node-local",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-4-neon",
        homeDir: join(tmpdir(), "nous-unauth-bot"),
      }),
    });
    expect(adminBotRes.status).toBe(403);

    // Regular interactive session creation works over the proxy and broadcasts on /ws/ui
    const createSessionRes = await fetch(`${proxyInfo.listenUrl}/api/v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: bot.id,
        title: "Relay Proxy Live Chat",
      }),
    });
    expect(createSessionRes.status).toBe(201);
    const createdSessionPayload = (await createSessionRes.json()) as {
      id?: string;
      session?: { id: string };
    };
    expect(createdSessionPayload.id ?? createdSessionPayload.session?.id).toBeTruthy();

    // Verify real-time ephemeral streaming frames broadcast over /ws/ui via CoreEventBus
    hub.eventBus.emitDelta({
      sessionId: "sess_relay_live",
      runId: "run_relay_live",
      generation: 1,
      delta: { type: "text_delta", text: "Hello over E2EE Relay WS!" },
      timestamp: Date.now(),
    });
    const deltaMsg = await uiClient.waitForMessage(
      (m) =>
        m.scope === "ephemeral" &&
        (m.event as { sessionId?: string; delta?: { type?: string; text?: string } } | undefined)
          ?.sessionId === "sess_relay_live" &&
        (m.event as { delta?: { type?: string; text?: string } } | undefined)?.delta?.type ===
          "text_delta",
    );
    expect(
      (deltaMsg.event as { delta?: { text?: string } }).delta?.text,
    ).toBe("Hello over E2EE Relay WS!");

    // 5. Instant revocation on Hub disconnects the live proxied /ws/ui socket
    const closePromise = uiClient.waitForClose(5_000);
    const revokeRes = await fetch(`${hubInfo.baseUrl}/api/v1/relay/peers/peer_desktop_proxy/revoke`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-hub-secret-never-sent-by-local-client",
      },
    });
    expect(revokeRes.status).toBe(200);
    await closePromise;
    expect(proxy.getActiveVirtualWsCount()).toBe(0);
  });

  it("enforces optional localToken via Bearer header, /ws/ui?token=..., and /api/v1/auth/session HttpOnly cookie", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relay);
    const relayInfo = await relay.start();

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-hub-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: makeTempKeysDir("nous-local-proxy-e2e-2"),
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 250,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(hub);
    const hubInfo = await hub.start();
    await waitForRelayConnected(hub);

    const peerIdentity = generateIdentityKeyPair();
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-hub-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "peer_token_proxy",
        label: "Token-Guarded Proxy",
        publicKeyPem: peerIdentity.publicKeyPem,
      }),
    });
    expect(pairRes.status).toBe(201);

    const localToken = "local-proxy-secret-token";
    const proxy = createLocalRelayProxyServer({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      peerIdentity,
      hubPublicKeyPem: hub.cloudPort.getStatus().hubPublicKeyPem!,
      host: "127.0.0.1",
      port: 0,
      localToken,
    });
    activeProxies.push(proxy);
    const proxyInfo = await proxy.start();
    expect(proxyInfo.localAuthEnabled).toBe(true);

    // /health remains accessible; /api/v1/* and /ws/ui require localToken
    expect((await fetch(`${proxyInfo.listenUrl}/health`)).status).toBe(200);
    expect((await fetch(`${proxyInfo.listenUrl}/api/v1/bots`)).status).toBe(401);
    expect((await expectWsRejected(proxyInfo.wsUiUrl)).statusCode).toBe(401);

    // Bearer header works for HTTP API
    const bearerRes = await fetch(`${proxyInfo.listenUrl}/api/v1/bots`, {
      headers: { authorization: `Bearer ${localToken}` },
    });
    expect(bearerRes.status).toBe(200);

    // Query token authenticates HTTP API while stripping ?token= before forwarding to Hub
    const queryHttpRes = await fetch(
      `${proxyInfo.listenUrl}/api/v1/bots?token=${encodeURIComponent(localToken)}&other=1`,
    );
    expect(queryHttpRes.status).toBe(200);
    expect(((await queryHttpRes.json()) as { bots: unknown[] }).bots).toEqual([]);

    // Query token works for /ws/ui
    const queryWs = await connectWsAndCollect(
      `${proxyInfo.wsUiUrl}?token=${encodeURIComponent(localToken)}`,
    );
    const hello1 = await queryWs.waitForMessage(
      (m) => m.scope === "system" && (m.event as { type?: string } | undefined)?.type === "hello",
    );
    expect((hello1.event as { type?: string }).type).toBe("hello");
    queryWs.ws.close();
    await queryWs.waitForClose();

    // POST /api/v1/auth/session rejects invalid token and issues HttpOnly cookie for valid token
    const badLogin = await fetch(`${proxyInfo.listenUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await rawHttpCall({
      port: proxyInfo.port,
      method: "POST",
      path: "/api/v1/auth/session",
      headers: {
        host: `127.0.0.1:${proxyInfo.port}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: localToken }),
    });
    expect(goodLogin.status).toBe(200);
    const setCookieHeader = Array.isArray(goodLogin.headers["set-cookie"])
      ? goodLogin.headers["set-cookie"][0]
      : goodLogin.headers["set-cookie"];
    expect(setCookieHeader).toContain("nous_relay_proxy_session=");
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Strict");

    const cookiePair = setCookieHeader!.split(";")[0]!;

    // Cookie authenticates both HTTP API and /ws/ui
    const cookieHttp = await rawHttpCall({
      port: proxyInfo.port,
      method: "GET",
      path: "/api/v1/bots",
      headers: {
        host: `127.0.0.1:${proxyInfo.port}`,
        cookie: cookiePair,
      },
    });
    expect(cookieHttp.status).toBe(200);

    const cookieWs = await connectWsAndCollect(proxyInfo.wsUiUrl, { cookie: cookiePair });
    const hello2 = await cookieWs.waitForMessage(
      (m) => m.scope === "system" && (m.event as { type?: string } | undefined)?.type === "hello",
    );
    expect((hello2.event as { type?: string }).type).toBe("hello");
    cookieWs.ws.close();
    await cookieWs.waitForClose();

    // DELETE /api/v1/auth/session clears cookie
    const logoutRes = await rawHttpCall({
      port: proxyInfo.port,
      method: "DELETE",
      path: "/api/v1/auth/session",
      headers: { host: `127.0.0.1:${proxyInfo.port}` },
    });
    expect(logoutRes.status).toBe(200);
    const clearCookie = Array.isArray(logoutRes.headers["set-cookie"])
      ? logoutRes.headers["set-cookie"][0]
      : logoutRes.headers["set-cookie"];
    expect(clearCookie).toContain("Max-Age=0");
  });
});
