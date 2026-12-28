import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { buildNousHubMcpServerName } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("PR #13 HubServer multi-machine hardening (P0-1, P0-2, P0-3, P0-4, P1-4)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (hub.stop, rmSync) still run
      }
    }
  });

  it("P0-1: advertises publicBaseUrl (never 0.0.0.0) in MCP config, sandbox allowedDomains, and Artifact downloadUrl", async () => {
    const workRoot = join(tmpdir(), `nous-pr13-p01-${Date.now()}`);
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const hub = new HubServer({
      host: "0.0.0.0",
      port: 0,
      publicBaseUrl: "http://198.51.100.10:8787",
      dbPath: ":memory:",
      knowledgeDir: join(workRoot, "knowledge"),
      artifactDir: join(workRoot, "artifacts"),
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());

    const started = await hub.start();
    expect(started.baseUrl).toBe("http://198.51.100.10:8787");
    expect(started.wsNodeUrl).toBe("ws://198.51.100.10:8787/ws/node");
    expect(started.localWsNodeUrl).toBe(`ws://127.0.0.1:${started.port}/ws/node`);
    expect(started.baseUrl).not.toContain("0.0.0.0");

    // 1. MCP server config uses publicBaseUrl
    const mcp = hub.buildSessionMcpConfig("sess_test");
    expect(mcp.type).toBe("http");
    if (mcp.type === "http") {
      expect(mcp.url).toBe("http://198.51.100.10:8787/mcp/v1/sessions/sess_test");
    }

    // 2. Artifact upload returns publicBaseUrl downloadUrl (never 0.0.0.0)
    const uploadRes = await fetch(`http://127.0.0.1:${started.port}/api/v1/artifacts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "text/plain",
      },
      body: "hello-lan",
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as { downloadUrl: string; artifact: { id: string } };
    expect(uploadJson.downloadUrl).toMatch(/^http:\/\/198\.51\.100\.10:8787\/api\/v1\/artifacts\//);
    expect(uploadJson.downloadUrl).not.toContain("0.0.0.0");

    // 3. Outbox node.run_turn injects publicBaseUrl hostname into allowedDomains (never 0.0.0.0)
    hub.orchestrator.upsertNode({
      id: "node-lan",
      name: "lan-worker",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-lan",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = hub.orchestrator.createBot({
      name: "lan-bot",
      defaultNodeId: "node-lan",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/srv/lan-bot",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-p01",
      sessionId: sess.id,
      cwd: "/srv/lan-bot",
      userPrompt: "ping",
    });

    // Spy on callNodeRpc to capture the enriched payload before dispatch
    let capturedPayload: Record<string, unknown> | null = null;
    hub.callNodeRpc = async (_nodeId, _method, payload) => {
      capturedPayload = payload as Record<string, unknown>;
      return { accepted: true } as never;
    };
    await hub.outbox.drainLane("turn");
    expect(capturedPayload).not.toBeNull();
    expect(capturedPayload!.allowedDomains).toContain("198.51.100.10");
    expect(capturedPayload!.allowedDomains).not.toContain("0.0.0.0");
    const mcpServers = capturedPayload!.mcpServers as Array<{ name: string; url: string }>;
    const expectedHubMcpName = buildNousHubMcpServerName(sess.id);
    expect(mcpServers.find((m) => m.name === expectedHubMcpName)?.url).toContain(
      "http://198.51.100.10:8787/mcp/v1/sessions/",
    );

    // 4. Without publicBaseUrl, resolveRequestBaseUrl derives Host header and baseUrl falls back to 127.0.0.1
    const hubNoPublic = new HubServer({
      host: "0.0.0.0",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts-2"),
      knowledgeDir: join(workRoot, "knowledge-2"),
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hubNoPublic.stop());
    const s2 = await hubNoPublic.start();
    expect(s2.baseUrl).toBe(`http://127.0.0.1:${s2.port}`);
    expect(
      hubNoPublic.resolveRequestBaseUrl({ host: "198.51.100.22:8787", xForwardedProto: "https" }),
    ).toBe("https://198.51.100.22:8787");
  });

  it("P0-2: retries offline node turns briefly, fails job + unlocks session + notifies channel on dead-letter, and recovers orphaned inflight checkpoints across Hub restart", async () => {
    const workRoot = join(tmpdir(), `nous-pr13-p02-${Date.now()}`);
    mkdirSync(workRoot, { recursive: true });
    const dbPath = join(workRoot, "hub.sqlite");
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const sentChannelMessages: string[] = [];
    const mockChannel: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: false,
        attachments: false,
        recall: false,
        maxMessageBytes: 4000,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async (res) => {
        sentChannelMessages.push(res.markdown);
        return { externalMessageId: "ext_1" };
      },
    };

    const hub1 = new HubServer({
      dbPath,
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
      outboxBaseRetryDelayMs: 10,
    });
    hub1.registerChannel(mockChannel);
    await hub1.start();

    hub1.orchestrator.upsertNode({
      id: "node-offline",
      name: "offline-worker",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-off",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
      status: "offline",
    });
    const bot = hub1.orchestrator.createBot({
      name: "retry-bot",
      defaultNodeId: "node-offline",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/srv/retry",
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });
    hub1.orchestrator.upsertChannelBinding("mock-im", "chat-1", sess.id, { conversationKey: "chat-1" });

    const receipt = hub1.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-offline-1",
      sessionId: sess.id,
      cwd: "/srv/retry",
      userPrompt: "will fail because node stays offline",
    });

    // Attempt 1 & 2: NodeNotConnectedError is retryable -> outbox stays pending (NOT immediately dead)
    await hub1.outbox.drainLane("turn");
    const after1 = hub1.coreDb.db
      .prepare("SELECT status, attempts FROM outbox_effects WHERE run_id = ?")
      .get(receipt.runId) as { status: string; attempts: number };
    expect(after1.status).toBe("pending");
    expect(after1.attempts).toBe(1);

    await new Promise((r) => setTimeout(r, 25));
    await hub1.outbox.drainLane("turn");
    const after2 = hub1.coreDb.db
      .prepare("SELECT status, attempts FROM outbox_effects WHERE run_id = ?")
      .get(receipt.runId) as { status: string; attempts: number };
    expect(after2.status).toBe("pending");
    expect(after2.attempts).toBe(2);

    // Attempt 3: maxAttempts(3) reached -> dead-lettered, job failed, session unlocked to idle, error event + IM notice!
    await new Promise((r) => setTimeout(r, 40));
    await hub1.outbox.drainLane("turn");
    await hub1.outbox.drainLane("channel");

    const after3 = hub1.coreDb.db
      .prepare("SELECT status, attempts FROM outbox_effects WHERE run_id = ?")
      .get(receipt.runId) as { status: string; attempts: number };
    expect(after3.status).toBe("dead");
    expect(after3.attempts).toBe(3);

    const jobRow = hub1.coreDb.db
      .prepare("SELECT state, error_text FROM jobs WHERE run_id = ?")
      .get(receipt.runId) as { state: string; error_text: string };
    expect(jobRow.state).toBe("failed");
    expect(jobRow.error_text).toContain("is not connected");

    expect(hub1.orchestrator.getSession(sess.id)?.status).toBe("idle");
    const errEvents = hub1.orchestrator.listSessionEvents(sess.id, 50).filter((e) => e.kind === "error");
    expect(errEvents.length).toBeGreaterThanOrEqual(1);
    expect(sentChannelMessages.some((m) => m.includes("Turn failed"))).toBe(true);

    // Part B: Simulate crash leaving orphaned `inflight` git.checkpoint & channel.send rows on SQLite
    const now = Date.now();
    hub1.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
         VALUES ('eff_orphan_cp', 'checkpoint', ?, 'run_prev', 1, 'git.checkpoint', 'node-offline', '{"sessionId":"x","runId":"run_prev","worktreePath":"/srv/retry","turnIndex":1}', 'inflight', 1, 0, ?, ?)`,
      )
      .run(sess.id, now, now);
    hub1.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
         VALUES ('eff_orphan_ch', 'channel', ?, NULL, 1, 'channel.send', 'mock-im', '{"conversationKey":"chat-1","markdown":"recovered"}', 'inflight', 1, 0, ?, ?)`,
      )
      .run(sess.id, now, now);
    // Also simulate a stale inflight node.run_turn left behind on an offline node past TTL
    hub1.coreDb.db
      .prepare(
        `INSERT INTO jobs (id, run_id, session_id, node_id, generation, state, last_activity_at, created_at)
         VALUES ('job_stale', 'run_stale', ?, 'node-offline', 1, 'running', ?, ?)`,
      )
      .run(sess.id, now - 600_000, now - 600_000);
    hub1.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
         VALUES ('eff_stale_turn', 'turn', ?, 'run_stale', 1, 'node.run_turn', 'node-offline', '{}', 'inflight', 1, 0, ?, ?)`,
      )
      .run(sess.id, now - 600_000, now - 600_000);

    await hub1.stop();

    // Restart HubServer on same SQLite DB -> recoverOrphanedInflightEffects runs automatically before outbox starts
    const hub2 = new HubServer({
      dbPath,
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub2.stop());
    await hub2.start();

    const cpRow = hub2.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = 'eff_orphan_cp'")
      .get() as { status: string };
    const chRow = hub2.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = 'eff_orphan_ch'")
      .get() as { status: string };
    expect(cpRow.status).toBe("pending");
    expect(chRow.status).toBe("pending");

    // Stale inflight node.run_turn is NOT blindly replayed at startup, and TTL sweeper cleanly fails it
    const staleBefore = hub2.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = 'eff_stale_turn'")
      .get() as { status: string };
    expect(staleBefore.status).toBe("inflight");

    const reaped = hub2.orchestrator.reapStaleInflightTurnRuns({
      maxOfflineMs: 300_000,
      isNodeConnected: () => false,
    });
    expect(reaped).toBe(1);
    const staleJob = hub2.coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = 'run_stale'")
      .get() as { state: string };
    expect(staleJob.state).toBe("failed");

    // Once orphan checkpoint finishes, new turns on the same session are NOT deadlocked!
    hub2.orchestrator.markOutboxDone("eff_orphan_cp");
    const nextReceipt = hub2.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-after-recovery",
      sessionId: sess.id,
      cwd: "/srv/retry",
      userPrompt: "follow-up turn unblocked",
    });
    const claimed = hub2.orchestrator.claimPendingOutbox("turn", 5);
    expect(claimed.some((e) => e.runId === nextReceipt.runId)).toBe(true);
  });

  it("P0-3 & P1-4: allows LAN same-origin Host WS/CORS while rejecting cross-origin evil sites, and blocks sibling static dir prefixes", async () => {
    const workRoot = join(tmpdir(), `nous-pr13-p03-${Date.now()}`);
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const webDist = join(workRoot, "dist");
    const siblingSecretDir = join(workRoot, "dist-secret");
    mkdirSync(webDist, { recursive: true });
    mkdirSync(siblingSecretDir, { recursive: true });
    writeFileSync(join(webDist, "index.html"), "<html>ok</html>", "utf-8");
    writeFileSync(join(siblingSecretDir, "secret.txt"), "TOP_SECRET", "utf-8");

    const hub = new HubServer({
      host: "0.0.0.0",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      webDistDir: webDist,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());

    const started = await hub.start();

    // Same-origin Host allowed, cross-origin evil rejected
    expect(hub.isOriginAllowed("http://198.51.100.10:8787", "198.51.100.10:8787")).toBe(true);
    expect(hub.isOriginAllowed("https://hub.internal.local", "hub.internal.local")).toBe(true);
    expect(hub.isOriginAllowed("http://evil.example", "198.51.100.10:8787")).toBe(false);

    // Live /ws/ui upgrade with matching LAN Host + Origin succeeds
    const wsOk = new WebSocket(
      `ws://127.0.0.1:${started.port}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`,
      {
        headers: {
          host: `198.51.100.10:${started.port}`,
          origin: `http://198.51.100.10:${started.port}`,
        },
      },
    );
    const firstMsg = await new Promise<string>((resolveMsg, rejectMsg) => {
      wsOk.once("message", (d) => resolveMsg(d.toString("utf-8")));
      wsOk.once("error", rejectMsg);
    });
    expect(JSON.parse(firstMsg).event.type).toBe("hello");
    wsOk.close();

    // Live /ws/ui upgrade with cross-origin evil Origin rejected with 403
    const evilStatus = await new Promise<number>((resolveStatus) => {
      const wsBad = new WebSocket(
        `ws://127.0.0.1:${started.port}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`,
        {
          headers: {
            host: `198.51.100.10:${started.port}`,
            origin: "http://evil.example",
          },
        },
      );
      wsBad.once("unexpected-response", (_req, res) => {
        resolveStatus(res.statusCode ?? 0);
        wsBad.terminate();
      });
      wsBad.once("error", () => undefined);
    });
    expect(evilStatus).toBe(403);

    // Sibling static prefix escape attempt falls back to index.html, never serves dist-secret/secret.txt
    const staticRes = await fetch(`http://127.0.0.1:${started.port}/../dist-secret/secret.txt`);
    const staticBody = await staticRes.text();
    expect(staticBody).not.toContain("TOP_SECRET");
    expect(staticBody).toContain("<html>ok</html>");
  });
});
