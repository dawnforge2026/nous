import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type { InboundEnvelope, OutboundResponse } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

describe("PR #15 HubServer hardening (P0-1, P1-1, P1-3, P2-1, P2-3)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("P0-1: detects dead/silent node sockets via WS ping/pong, marks node offline, rejects pending RPCs immediately, and expires stale SQLite nodes", async () => {
    const dir = makeDir("nous-pr15-ws-health");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      nodePingIntervalMs: 60,
      nodeMaxMissedPongs: 2,
      nodeHeartbeatTimeoutMs: 2_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    // Pre-insert a stale SQLite node that is 'online' with an old heartbeat -> should be expired automatically
    hub.coreDb.db
      .prepare(
        `INSERT INTO nodes (id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat)
         VALUES ('node-stale-db', 'Stale DB Node', 'linux', 'x64', 'pk', 'online', '{"acpProviders":[],"herdrCore":false,"agentBrowser":false,"osSandbox":"none","cow":"none"}', '[]', ?)`,
      )
      .run(Date.now() - 60_000);

    // Connect a raw WS client with autoPong: false (simulates frozen/blackholed remote host)
    const { publicKeyPem: pubPem, privateKeyPem: privPem } = generateEd25519KeyPair();

    const ws = new WebSocket(info.localWsNodeUrl, { autoPong: false });
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("handshake timeout")), 5000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: { nonce?: string };
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && msg.params?.nonce) {
          const sig = signChallenge(msg.params.nonce, "node-silent", privPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-silent",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-silent",
                name: "Silent Node",
                platform: "linux",
                arch: "x64",
                publicKey: pubPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: [],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-silent" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on("error", reject);
    });

    expect(hub.isNodeConnected("node-silent")).toBe(true);
    expect(hub.orchestrator.getNode("node-silent")?.status).toBe("online");

    // Start a long-timeout RPC that the silent node never answers — eviction MUST reject it quickly!
    const rpcStarted = Date.now();
    const rpcPromise = hub.callNodeRpc("node-silent", "host.exec", { test: true }, { timeoutMs: 20_000 });

    await expect(rpcPromise).rejects.toThrow(/unresponsive|disconnected/i);
    expect(Date.now() - rpcStarted).toBeLessThan(3_000);
    expect(hub.isNodeConnected("node-silent")).toBe(false);
    expect(hub.orchestrator.getNode("node-silent")?.status).toBe("offline");
    expect(hub.orchestrator.getNode("node-stale-db")?.status).toBe("offline");
  }, 15_000);

  it("P1-1/P1-3/P2-1/P2-3: supports CORS PATCH, PATCH bots/sessions/cron, events afterSeq/tail, exec defaultUseSandbox inheritance, and native MCP bot/worktree tools", async () => {
    const dir = makeDir("nous-pr15-rest-mcp");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      defaultUseSandbox: false,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. CORS OPTIONS preflight includes PATCH
    const corsRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "OPTIONS",
      headers: { origin: `http://127.0.0.1:${info.port}` },
    });
    expect(corsRes.status).toBe(204);
    expect(corsRes.headers.get("access-control-allow-methods")).toContain("PATCH");

    // 2. Create node + bot, then PATCH /api/v1/bots/:id
    hub.orchestrator.upsertNode({
      id: "node-ops",
      name: "Ops Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-ops",
      capabilities: {
        acpProviders: ["agy-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [],
      status: "online",
    });

    const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "ops-bot",
        defaultNodeId: "node-ops",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-2.5-flash",
        homeDir: "/srv/ops",
      }),
    });
    expect(createBotRes.status).toBe(201);
    const { bot } = (await createBotRes.json()) as { bot: { id: string } };

    const patchBotRes = await fetch(`${info.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        defaultModel: "gemini-2.5-pro",
        defaultEffort: "high",
        acpPermissionPolicy: "bypass",
        enabledSkills: ["ops-skill"],
      }),
    });
    expect(patchBotRes.status).toBe(200);
    const patchedBot = ((await patchBotRes.json()) as {
      bot: { defaultModel: string; defaultEffort: string; acpPermissionPolicy?: string; enabledSkills: string[] };
    }).bot;
    expect(patchedBot.defaultModel).toBe("gemini-2.5-pro");
    expect(patchedBot.defaultEffort).toBe("high");
    expect(patchedBot.acpPermissionPolicy).toBe("bypass");
    expect(patchedBot.enabledSkills).toEqual(["ops-skill"]);

    const missingBotRes = await fetch(`${info.baseUrl}/api/v1/bots/does-not-exist`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ defaultModel: "x" }),
    });
    expect(missingBotRes.status).toBe(404);

    // 3. Create session with title, PATCH session title, and test GET /events?tail & ?afterSeq
    const createSessRes = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ botId: bot.id, title: "Release v0.5.4" }),
    });
    expect(createSessRes.status).toBe(201);
    const { session } = (await createSessRes.json()) as { session: { id: string; title: string | null } };
    expect(session.title).toBe("Release v0.5.4");

    const patchSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ title: "PR #15 Hardening" }),
    });
    expect(patchSessRes.status).toBe(200);
    expect(((await patchSessRes.json()) as { session: { title: string | null } }).session.title).toBe(
      "PR #15 Hardening",
    );

    for (let i = 1; i <= 15; i++) {
      const t = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `ev-${i}`,
        sessionId: session.id,
        cwd: "/srv/ops",
        userPrompt: `Turn ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: session.id,
        runId: t.runId,
        generation: t.generation,
        event: { type: "done", finalText: `Reply ${i}` },
      });
    }

    const tailRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}/events?tail=4`, {
      headers: authHeaders,
    });
    expect(tailRes.status).toBe(200);
    const tailJson = (await tailRes.json()) as { events: Array<{ seq: number; payload: unknown }> };
    expect(tailJson.events).toHaveLength(4);
    expect(JSON.stringify(tailJson.events)).toContain("Reply 15");
    expect(tailJson.events[0]!.seq).toBeLessThan(tailJson.events[3]!.seq);

    const afterRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?afterSeq=${tailJson.events[1]!.seq}`,
      { headers: authHeaders },
    );
    const afterJson = (await afterRes.json()) as { events: Array<{ seq: number }> };
    expect(afterJson.events.map((e) => e.seq)).toEqual(tailJson.events.slice(2).map((e) => e.seq));

    // 4. Cron timezone creation, validation error (400), and PATCH /api/v1/cron/:id
    const badCronRes = await fetch(`${info.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "bad-tz",
        cronExpr: "30 9 * * *",
        timezone: "Invalid/Zone",
        kind: "compaction",
      }),
    });
    expect(badCronRes.status).toBe(400);

    const createCronRes = await fetch(`${info.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "daily-brief",
        cronExpr: "30 9 * * 1-5",
        timezone: "Asia/Shanghai",
        kind: "turn",
        botId: bot.id,
        prompt: "Morning summary",
      }),
    });
    expect(createCronRes.status).toBe(201);
    const { job } = (await createCronRes.json()) as { job: { id: string; timezone?: string } };
    expect(job.timezone).toBe("Asia/Shanghai");

    const patchCronRes = await fetch(`${info.baseUrl}/api/v1/cron/${job.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ cronExpr: "0 10 * * 1-5", enabled: false }),
    });
    expect(patchCronRes.status).toBe(200);
    const patchedCron = ((await patchCronRes.json()) as {
      job: { cronExpr: string; enabled: boolean; timezone?: string };
    }).job;
    expect(patchedCron.cronExpr).toBe("0 10 * * 1-5");
    expect(patchedCron.enabled).toBe(false);
    expect(patchedCron.timezone).toBe("Asia/Shanghai");

    // 5. POST /api/v1/nodes/:nodeId/exec inherits Hub defaultUseSandbox (false) unless explicitly overridden
    const rpcCalls: Array<{ nodeId: string; method: string; params: Record<string, unknown> }> = [];
    hub.callNodeRpc = async (nodeId, method, params) => {
      rpcCalls.push({ nodeId, method, params: params as Record<string, unknown> });
      return { ok: true, worktrees: [] } as never;
    };

    const execDefaultRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "echo", args: ["hi"], cwd: "/srv/ops" }),
    });
    expect(execDefaultRes.status).toBe(200);
    expect(rpcCalls[0]?.method).toBe("host.exec");
    expect(rpcCalls[0]?.params.useSandbox).toBe(false);

    const execExplicitRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "echo", args: ["hi"], cwd: "/srv/ops", useSandbox: true }),
    });
    expect(execExplicitRes.status).toBe(200);
    expect(rpcCalls[1]?.params.useSandbox).toBe(true);

    // 6. Native Hub MCP tools: nous_bot_list & nous_worktree_{list,create,remove}
    const mcpToken = hub.tools.signSessionToken(session.id);
    const callMcpTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${info.baseUrl}/mcp/v1/sessions/${encodeURIComponent(session.id)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${mcpToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `mcp-${name}`,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      expect(body.result.isError).not.toBe(true);
      return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>;
    };

    const botListOut = await callMcpTool("nous_bot_list", {});
    const listedBots = botListOut.bots as Array<{ id: string; nodeStatus: string; acpPermissionPolicy: string }>;
    expect(listedBots).toHaveLength(1);
    expect(listedBots[0]).toMatchObject({
      id: bot.id,
      nodeStatus: "online",
      acpPermissionPolicy: "bypass",
    });

    await callMcpTool("nous_worktree_list", { repoPath: "/srv/ops/repo" });
    const createdWt = await callMcpTool("nous_worktree_create", {
      repoPath: "/srv/ops/repo",
      worktreePath: "/srv/ops/wt-feat",
      branch: "feat/test",
    });
    expect(typeof createdWt.worktreeId).toBe("string");
    expect(hub.orchestrator.getWorktree(String(createdWt.worktreeId))?.status).toBe("active");

    await callMcpTool("nous_worktree_remove", {
      repoPath: "/srv/ops/repo",
      worktreePath: "/srv/ops/wt-feat",
      force: false,
    });
    expect(hub.orchestrator.getWorktree(String(createdWt.worktreeId))?.status).toBe("cleaned");

    const wtMethods = rpcCalls.slice(2).map((c) => `${c.nodeId}:${c.method}`);
    expect(wtMethods).toEqual([
      "node-ops:worktree.list",
      "node-ops:worktree.create",
      "node-ops:worktree.remove",
    ]);
  });

  it("P2-3: persists opaque channelMeta in channel_bindings.meta and hydrates adapters across Hub restarts", async () => {
    const dir = makeDir("nous-pr15-channel-meta");
    const dbPath = join(dir, "hub.sqlite");

    let emitInbound1: ((env: InboundEnvelope) => Promise<void>) | null = null;
    const sent1: OutboundResponse[] = [];
    const adapter1: ChannelAdapter = {
      id: "generic-im",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 4000,
      },
      start: async (cb) => {
        emitInbound1 = cb;
      },
      stop: async () => undefined,
      send: async (res) => {
        sent1.push(res);
        return { externalMessageId: "m1" };
      },
    };

    const hub1 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    hub1.registerChannel(adapter1);
    await hub1.start();

    hub1.orchestrator.upsertNode({
      id: "node-im",
      name: "IM Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = hub1.orchestrator.createBot({
      name: "im-bot",
      defaultNodeId: "node-im",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/tmp",
    });

    await emitInbound1!({
      channelId: "generic-im",
      idempotencyKey: "msg-thread-1",
      conversationKey: "chat_100",
      threadKey: "omt_topic_42",
      channelMeta: { replyMessageId: "om_anchor_999", replyInThread: true },
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: "Hello thread",
      attachments: [],
      timestamp: Date.now(),
    });

    const bindingsBeforeRestart = hub1.orchestrator.listChannelBindingsByChannel("generic-im");
    expect(bindingsBeforeRestart).toHaveLength(1);
    expect(bindingsBeforeRestart[0]?.meta.channelMeta).toEqual({
      replyMessageId: "om_anchor_999",
      replyInThread: true,
    });
    const boundSessionId = bindingsBeforeRestart[0]!.sessionId;

    await hub1.stop();

    // Restart Hub on same SQLite DB -> adapter2 MUST receive hydrated bindings and channelMeta on outbound replies
    const hydrated: Array<{ externalKey: string; meta: Record<string, unknown> }> = [];
    const sent2: OutboundResponse[] = [];
    const adapter2: ChannelAdapter = {
      ...adapter1,
      start: async () => undefined,
      hydrateBindings: (bindings) => {
        hydrated.push(...bindings);
      },
      send: async (res) => {
        sent2.push(res);
        return { externalMessageId: "m2" };
      },
    };

    const hub2 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub2.stop());
    hub2.registerChannel(adapter2);
    await hub2.start();

    expect(hydrated.length).toBeGreaterThanOrEqual(1);
    expect(hydrated[0]?.meta.channelMeta).toEqual({
      replyMessageId: "om_anchor_999",
      replyInThread: true,
    });

    // Emit assistant_final after restart -> outbound reply carries persisted channelMeta
    const sess = hub2.orchestrator.getSession(boundSessionId)!;
    const t2 = hub2.orchestrator.submitTurn({
      callerId: "test",
      requestId: "after-restart-turn",
      sessionId: sess.id,
      cwd: bot.homeDir,
      userPrompt: "Follow-up",
    });
    hub2.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Reply in thread after Hub restart" },
    });
    await hub2.outbox.drainLane("channel");

    expect(sent2).toHaveLength(1);
    expect(sent2[0]?.channelMeta).toEqual({
      replyMessageId: "om_anchor_999",
      replyInThread: true,
    });
  });
});
