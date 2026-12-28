import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "./hub-server.js";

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
});
