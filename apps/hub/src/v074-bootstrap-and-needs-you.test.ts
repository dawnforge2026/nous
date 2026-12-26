import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { HubServer } from "./hub-server.js";

function rawHttpGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          headers: res.headers,
          rawBody: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", rejectPromise);
  });
}

describe("v0.7.4 Hub /api/v1/bootstrap, gzip compression, auto-dismiss WS & job retry", () => {
  const dirs: string[] = [];
  const servers: HubServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => undefined);
    }
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
  });

  async function startTestHub() {
    const dir = mkdtempSync(join(tmpdir(), "nous-v074-hub-"));
    dirs.push(dir);
    const token = "v074_test_token_secret";
    const hub = new HubServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
    });
    servers.push(hub);
    const info = await hub.start();
    hub.orchestrator.upsertNode({
      id: "node-alpha",
      name: "Alpha Mac",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk_alpha",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "seatbelt",
        cow: "apfs",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-alpha",
      name: "Alpha Bot",
      defaultNodeId: "node-alpha",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    return { dir, hub, info, token, bot };
  }

  it("enforces 401 on GET /api/v1/bootstrap, returns full bootstrap payload on 200, and gzips JSON >= 2KB", async () => {
    const { hub, info, token, bot } = await startTestHub();

    // 1. Unauthorized without token
    const unauth = await fetch(`${info.baseUrl}/api/v1/bootstrap`);
    expect(unauth.status).toBe(401);

    // 2. Seed enough sessions + a workstream so payload exceeds 2 KB gzip threshold
    const ws = hub.orchestrator.createWorkstream({
      title: "v0.7.4 Release Stream",
      briefMd: "Cross-platform CUA fixes, instant Hub switching, and Prism Facet icons.",
    });
    for (let i = 0; i < 12; i++) {
      hub.orchestrator.createSession({
        botId: bot.id,
        workstreamId: ws.id,
        title: `Session #${i + 1} with sufficiently descriptive title for payload compression verification`,
      });
    }

    // 3. Authenticated raw GET with Accept-Encoding: gzip -> verify real gzip wire encoding!
    const gzipRes = await rawHttpGet(`${info.baseUrl}/api/v1/bootstrap`, {
      authorization: `Bearer ${token}`,
      "accept-encoding": "gzip, deflate",
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers["content-encoding"]).toBe("gzip");
    expect(String(gzipRes.headers["vary"] ?? "").toLowerCase()).toContain("accept-encoding");

    const decompressed = gunzipSync(gzipRes.rawBody);
    expect(decompressed.byteLength).toBeGreaterThanOrEqual(2048);
    expect(gzipRes.rawBody.byteLength).toBeLessThan(decompressed.byteLength);

    const payload = JSON.parse(decompressed.toString("utf8")) as {
      authenticated: boolean;
      nodes: Array<{ id: string }>;
      bots: Array<{ id: string }>;
      sessions: Array<{ id: string }>;
      projects: unknown[];
      workstreams: Array<{ id: string }>;
      inbox: { totalCount: number; failedJobs: unknown[] };
    };
    expect(payload.authenticated).toBe(true);
    expect(payload.nodes.map((n) => n.id)).toEqual(["node-alpha"]);
    expect(payload.bots.map((b) => b.id)).toEqual(["bot-alpha"]);
    expect(payload.sessions).toHaveLength(12);
    expect(Array.isArray(payload.projects)).toBe(true);
    expect(payload.workstreams.map((w) => w.id)).toEqual([ws.id]);
    expect(payload.inbox).toMatchObject({ totalCount: 0, failedJobs: [] });

    // 4. Without Accept-Encoding: gzip -> returns plain uncompressed JSON
    const plainRes = await rawHttpGet(`${info.baseUrl}/api/v1/bootstrap`, {
      authorization: `Bearer ${token}`,
      "accept-encoding": "identity",
    });
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers["content-encoding"]).toBeUndefined();
    const plainPayload = JSON.parse(plainRes.rawBody.toString("utf8")) as { authenticated: boolean };
    expect(plainPayload.authenticated).toBe(true);
  });

  it("broadcasts jobs_updated over /ws/ui on auto-dismissal and supports POST /api/v1/jobs/:id/retry", async () => {
    const { hub, info, token, bot } = await startTestHub();

    // Connect UI WebSocket client
    const wsUrl = `${info.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const client = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      client.once("open", () => res());
      client.once("error", rej);
    });

    const receivedEvents: Array<Record<string, unknown>> = [];
    client.on("message", (raw) => {
      try {
        receivedEvents.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });

    // Create session + failed turn
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Retryable Session" });
    const t1 = hub.orchestrator.submitTurn({
      callerId: "web",
      requestId: "req-fail-1",
      sessionId: sess.id,
      userPrompt: "Check production metrics",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: 1,
      event: { type: "error", code: "TRANSIENT_ERR", message: "Network hiccup", retryable: true },
    });

    // Confirm inbox lists the failed job
    const inboxBefore = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { failedJobs: Array<{ jobId: string }> };
    expect(inboxBefore.failedJobs.map((j) => j.jobId)).toEqual([t1.jobId]);

    // Trigger one-click retry via POST /api/v1/jobs/:id/retry
    const retryRes = await fetch(`${info.baseUrl}/api/v1/jobs/${encodeURIComponent(t1.jobId)}/retry`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      ok: boolean;
      jobId: string;
      sessionId: string;
      runId: string;
    };
    expect(retryJson.ok).toBe(true);
    expect(retryJson.sessionId).toBe(sess.id);
    expect(retryJson.runId).toBeTruthy();

    // Complete the retried turn -> should auto-dismiss t1 AND broadcast jobs_updated over /ws/ui!
    const waitForAutoDismissWs = new Promise<Record<string, unknown>>((resolveEvt, rejectEvt) => {
      const timer = setTimeout(() => rejectEvt(new Error("Timed out waiting for jobs_updated WS event")), 3000);
      const check = () => {
        const found = receivedEvents.find((msg) => {
          const ev = msg.event as Record<string, unknown> | undefined;
          const payload = ev?.payload as Record<string, unknown> | undefined;
          return ev?.kind === "jobs_updated" && payload?.action === "auto_dismiss";
        });
        if (found) {
          clearTimeout(timer);
          resolveEvt(found);
        }
      };
      client.on("message", check);
      check();
    });

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: retryJson.runId,
      generation: 1,
      event: { type: "done", finalText: "Metrics look healthy!" },
    });

    const wsMsg = await waitForAutoDismissWs;
    expect((wsMsg.event as { payload: { dismissedCount: number } }).payload.dismissedCount).toBe(1);

    const inboxAfter = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(inboxAfter.failedJobs).toHaveLength(0);
    expect(inboxAfter.totalCount).toBe(0);

    client.close();
  });

  it("replies {\"type\":\"pong\"} to client {\"type\":\"ping\"} frames on /ws/ui and advertises supportsPing in hello", async () => {
    const { info, token } = await startTestHub();
    const wsUrl = `${info.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const client = new WebSocket(wsUrl);

    const nextJsonMessage = () =>
      new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => rejectMsg(new Error("Timed out waiting for /ws/ui frame")), 3000);
        client.once("message", (raw) => {
          clearTimeout(timer);
          resolveMsg(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
        });
      });

    const helloPromise = nextJsonMessage();
    await new Promise<void>((resolveOpen, rejectOpen) => {
      client.once("open", () => resolveOpen());
      client.once("error", rejectOpen);
    });

    const hello = await helloPromise;
    expect(hello.scope).toBe("system");
    expect((hello.event as { type?: string; supportsPing?: boolean }).type).toBe("hello");
    expect((hello.event as { type?: string; supportsPing?: boolean }).supportsPing).toBe(true);

    const pongPromise = nextJsonMessage();
    client.send(JSON.stringify({ type: "ping" }));
    const pong = await pongPromise;
    expect(pong).toEqual({ type: "pong" });

    client.close();
  });
});
