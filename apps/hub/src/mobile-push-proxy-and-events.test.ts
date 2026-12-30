import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "./hub-server.js";
import {
  isTransientPushTransportError,
  MobilePushService,
} from "./services/mobile-push.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startLocalForwardProxy() {
  const seenRequests: Array<{
    method: string;
    url: string;
    proxyAuth?: string;
    body: string;
  }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      seenRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        proxyAuth:
          typeof req.headers["proxy-authorization"] === "string"
            ? req.headers["proxy-authorization"]
            : undefined,
        body: bodyStr,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 200, message: "proxied-ok" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return {
    proxyUrl: `http://proxyuser:proxypass@127.0.0.1:${port}`,
    seenRequests,
  };
}

describe("MobilePushService outbound proxy & session events afterSeq hasMore", () => {
  it("dispatches Bark and Webhook pushes through configured hub.relay.proxyUrl", async () => {
    const proxy = await startLocalForwardProxy();
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-proxy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-proxy-test",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: false,
        proxyUrl: proxy.proxyUrl,
      },
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token-proxy-test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 60, scopes: ["full"] }),
    });
    expect(ticketRes.status).toBe(201);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const identity = generateIdentityKeyPair();
    const pairRes = await fetch(`${baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        label: "iOS Proxy Test",
        platform: "ios",
        publicKeyPem: identity.publicKeyPem,
        signatureB64: signDevicePairing({
          identity,
          ticket,
          label: "iOS Proxy Test",
          platform: "ios",
        }),
      }),
    });
    expect(pairRes.status).toBe(201);
    const paired = (await pairRes.json()) as {
      device: { deviceId: string };
      deviceToken: string;
    };

    // Configure Bark push pointing to an external URL (delivered via local HTTP proxy!)
    const putBarkRes = await fetch(
      `${baseUrl}/api/v1/devices/${paired.device.deviceId}/push`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "bark",
          endpointUrl: "http://bark.example.com",
          deviceKeyOrToken: "bark_key_123456",
          events: ["turn_completed", "approval_req"],
          enabled: true,
        }),
      },
    );
    expect(putBarkRes.status).toBe(200);

    const testBarkRes = await fetch(
      `${baseUrl}/api/v1/devices/${paired.device.deviceId}/push/test`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(testBarkRes.status).toBe(200);
    const testBarkJson = (await testBarkRes.json()) as { ok: boolean; status?: number };
    expect(testBarkJson.ok).toBe(true);
    expect(testBarkJson.status).toBe(200);

    expect(proxy.seenRequests.length).toBe(1);
    expect(proxy.seenRequests[0]!.method).toBe("POST");
    expect(proxy.seenRequests[0]!.url).toBe("http://bark.example.com/push");
    expect(proxy.seenRequests[0]!.proxyAuth).toBe(
      `Basic ${Buffer.from("proxyuser:proxypass").toString("base64")}`,
    );
    const barkBody = JSON.parse(proxy.seenRequests[0]!.body) as {
      device_key: string;
      title: string;
    };
    expect(barkBody.device_key).toBe("bark_key_123456");
    expect(barkBody.title).toBe("Nous Test Notification");

    // Also verify webhook delivery through the same proxy
    const putWebhookRes = await fetch(
      `${baseUrl}/api/v1/devices/${paired.device.deviceId}/push`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "webhook",
          endpointUrl: "http://hooks.example.com/notify",
          deviceKeyOrToken: "wh_secret",
          events: ["turn_completed"],
          enabled: true,
        }),
      },
    );
    expect(putWebhookRes.status).toBe(200);

    const testWhRes = await fetch(
      `${baseUrl}/api/v1/devices/${paired.device.deviceId}/push/test`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(testWhRes.status).toBe(200);
    expect(proxy.seenRequests.length).toBe(2);
    expect(proxy.seenRequests[1]!.url).toBe("http://hooks.example.com/notify");
  });

  it("preserves hasMore=true on /api/v1/sessions/:id/events?afterSeq=<maxSeq> when prior events exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-afterseq-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-events-test",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node_local",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_local_test",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "Test Bot",
      slug: "test-bot",
      defaultNodeId: "node_local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "History Check",
    });

    for (let i = 1; i <= 3; i += 1) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `afterseq-${i}`,
        sessionId: session.id,
        cwd: dir,
        userPrompt: `Turn prompt ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: session.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "done", finalText: `Reply ${i}` },
      });
    }

    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const tailRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events?tail=2`, {
      headers: { authorization: "Bearer admin-token-events-test" },
    });
    expect(tailRes.status).toBe(200);
    const tailJson = (await tailRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(tailJson.events.length).toBe(2);
    expect(tailJson.hasMore).toBe(true);

    const maxSeq = tailJson.events[tailJson.events.length - 1]!.seq;
    const deltaRes = await fetch(
      `${baseUrl}/api/v1/sessions/${session.id}/events?afterSeq=${maxSeq}`,
      {
        headers: { authorization: "Bearer admin-token-events-test" },
      },
    );
    expect(deltaRes.status).toBe(200);
    const deltaJson = (await deltaRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(deltaJson.events).toEqual([]);
    expect(deltaJson.hasMore).toBe(true);
  });

  it("retries transient TLS / ECONNRESET disconnects with exponential backoff and recovers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-retry-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-retry-test",
      networkBoundary: "lan_with_relay",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const sleepCalls: number[] = [];
    let attempts = 0;
    const flakyFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error(
          "Client network socket disconnected before secure TLS connection was established",
        ) as Error & { code?: string };
        err.code = "ECONNRESET";
        throw err;
      }
      if (attempts === 2) {
        throw new Error("PROXY_TLS_CLOSED_BEFORE_HANDSHAKE");
      }
      return new Response(JSON.stringify({ code: 200, message: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const pushService = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      fetchImpl: flakyFetch,
      retryDelaysMs: [250, 600],
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const result = await pushService.dispatchToChannel(
      {
        deviceId: "dev_retry_1",
        provider: "bark",
        endpointUrl: "https://bark.example.com",
        deviceKeyOrToken: "bark_key_retry",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_1",
        title: "Retry Test",
        body: "Recovered after transient TLS disconnect",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(attempts).toBe(3);
    expect(sleepCalls).toEqual([250, 600]);
  });

  it("automatically falls back to direct fetch when proxyUrl fails with transient proxy/TLS errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-fallback-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Spin up a real local TCP proxy that accepts CONNECT and immediately closes before TLS handshake
    let connectCount = 0;
    const brokenProxy = net.createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      let responded = false;
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("latin1");
        if (!responded && buf.includes("\r\n\r\n")) {
          responded = true;
          connectCount += 1;
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          socket.end();
        }
      });
    });
    await new Promise<void>((resolve) => brokenProxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (brokenProxy.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => brokenProxy.close(() => resolve())));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-fallback-test",
      networkBoundary: "lan_with_relay",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const directCalls: Array<{ url: string; body: string }> = [];
    const sleepCalls: number[] = [];
    const directFetch: typeof fetch = async (input, init) => {
      directCalls.push({
        url: typeof input === "string" ? input : input.toString(),
        body: String(init?.body ?? ""),
      });
      return new Response(JSON.stringify({ code: 200, message: "direct-ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const pushService = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      directFetchImpl: directFetch,
      retryDelaysMs: [10, 20],
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const res = await pushService.dispatchToChannel(
      {
        deviceId: "dev_fallback_1",
        provider: "bark",
        endpointUrl: "https://bark.example.com",
        deviceKeyOrToken: "bark_key_fallback",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_fb",
        title: "Proxy Fallback Test",
        body: "Should fall back to direct fetch",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    // 1 initial proxied attempt + 2 retries = 3 proxy CONNECT attempts, then 1 direct fallback
    expect(connectCount).toBe(3);
    expect(sleepCalls).toEqual([10, 20]);
    expect(directCalls).toHaveLength(1);
    expect(directCalls[0]!.url).toBe("https://bark.example.com/push");
  });

  it("never retries or falls back on HTTP 4xx application rejections or SSRF guardrail errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-noretry-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-noretry-test",
      networkBoundary: "lan_with_relay",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    let primaryAttempts = 0;
    let directAttempts = 0;
    const sleepCalls: number[] = [];

    const pushService = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      proxyUrl: "http://127.0.0.1:9999",
      fetchImpl: async () => {
        primaryAttempts += 1;
        return new Response(JSON.stringify({ code: 400, message: "bad device key" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
      directFetchImpl: async () => {
        directAttempts += 1;
        return new Response("ok", { status: 200 });
      },
      retryDelaysMs: [10, 20],
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    // 4xx Webhook rejection must NOT retry and must NOT trigger direct fallback
    const res400 = await pushService.dispatchToChannel(
      {
        deviceId: "dev_400",
        provider: "webhook",
        endpointUrl: "https://hooks.example.com/notify",
        deviceKeyOrToken: "wh_secret",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_400",
        title: "4xx Test",
        body: "No retry on 4xx",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );

    expect(res400.ok).toBe(false);
    expect(res400.status).toBe(400);
    expect(res400.error).toBe("HTTP_400");
    expect(primaryAttempts).toBe(1);
    expect(directAttempts).toBe(0);
    expect(sleepCalls).toEqual([]);

    // SSRF cloud metadata URL must be rejected immediately with zero network attempts
    const resSsrf = await pushService.dispatchToChannel(
      {
        deviceId: "dev_ssrf",
        provider: "bark",
        endpointUrl: "http://169.254.169.254/latest/meta-data",
        deviceKeyOrToken: "bark_key",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_ssrf",
        title: "SSRF Test",
        body: "Blocked",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );

    expect(resSsrf.ok).toBe(false);
    expect(resSsrf.error).toBe("SSRF_URL_BLOCKED");
    expect(primaryAttempts).toBe(1);
    expect(directAttempts).toBe(0);

    // Classifier sanity checks
    expect(
      isTransientPushTransportError(
        new Error("Client network socket disconnected before secure TLS connection was established"),
      ),
    ).toBe(true);
    expect(isTransientPushTransportError(new Error("HTTP_400"))).toBe(false);
    expect(isTransientPushTransportError(new Error("CERT_HAS_EXPIRED"))).toBe(false);
  });

  it("sets Connection: close on proxied forward HTTP push requests and cleans up sockets cleanly", async () => {
    const seenConnectionHeaders: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seenConnectionHeaders.push(
        typeof req.headers.connection === "string" ? req.headers.connection : undefined,
      );
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 200, message: "ok" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-connclose-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "admin-token-connclose-test",
      networkBoundary: "lan_with_relay",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const pushService = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      proxyUrl: `http://127.0.0.1:${port}`,
    });

    const res = await pushService.dispatchToChannel(
      {
        deviceId: "dev_connclose",
        provider: "bark",
        endpointUrl: "http://bark.example.com",
        deviceKeyOrToken: "bark_key_close",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_close",
        title: "Connection Close Test",
        body: "Ensures no stale keep-alive reuse",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );

    expect(res.ok).toBe(true);
    expect(seenConnectionHeaders).toEqual(["close"]);
  });
});
