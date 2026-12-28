import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuardrailError } from "@nous/core-engine";
import { SessionBroadcastResponseSchema } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("POST /api/v1/sessions/broadcast — Multi-Bot Parallel Broadcast", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleanup
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-broadcast-hub");
    const token = "broadcast-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    return { hub, baseUrl: started.baseUrl, dir, token };
  }

  function seedBots(hub: HubServer, dir: string, count: number) {
    hub.orchestrator.upsertNode({
      id: "node-alpha",
      name: "Node Alpha",
      platform: "linux",
      arch: "x64",
      status: "online",
      publicKey: "pub-alpha",
      allowedRoots: [dir],
      capabilities: {
        acpProviders: ["claude-code-acp", "codex-acp", "gemini-cli"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bots = [];
    for (let i = 0; i < count; i++) {
      bots.push(
        hub.orchestrator.createBot({
          id: `bot-${i + 1}`,
          name: `Specialist ${i + 1}`,
          defaultNodeId: "node-alpha",
          defaultProvider: i % 2 === 0 ? "claude-code-acp" : "codex-acp",
          defaultModel: i % 2 === 0 ? "claude-sonnet-4-6" : "gpt-5.4",
          defaultEffort: "medium",
          permissionPolicy: i === 2 ? "L0" : "L1",
          homeDir: dir,
        }),
      );
    }
    return bots;
  }

  it("creates independent sessions for 3 Bots, submits turns concurrently, binds workstream & modelOverrides, and enforces L0", async () => {
    const { hub, baseUrl, dir, token } = await startHub();
    const bots = seedBots(hub, dir, 3);
    const ws = hub.orchestrator.createWorkstream({
      title: "Architecture A/B Compare",
      briefMd: "# Goals\nEvaluate two storage approaches.",
    });

    const res = await fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": "idem-bcast-001",
      },
      body: JSON.stringify({
        botIds: [bots[0]!.id, bots[1]!.id, bots[2]!.id],
        prompt: "Compare event sourcing vs direct SQLite WAL snapshots.",
        title: "Storage Tradeoff",
        workstreamId: ws.id,
        permissionLevel: "L1",
        modelOverrides: {
          [bots[0]!.id]: { model: "claude-opus-4-6", effort: "high" },
        },
      }),
    });

    expect(res.status).toBe(201);
    const payload = SessionBroadcastResponseSchema.parse(await res.json());
    expect(payload.broadcastId).toMatch(/^bcast_/);
    expect(payload.errors).toEqual([]);
    expect(payload.created).toHaveLength(3);

    const uniqueSessionIds = new Set(payload.created.map((c) => c.sessionId));
    expect(uniqueSessionIds.size).toBe(3);

    // Check first Bot got modelOverrides and clean title
    expect(payload.created[0]).toMatchObject({
      botId: bots[0]!.id,
      botName: "Specialist 1",
      model: "claude-opus-4-6",
      effort: "high",
    });
    expect(payload.created[0]!.title).toContain("Storage Tradeoff");
    expect(payload.created[0]!.title).toContain("Specialist 1");

    // Verify all 3 sessions are bound to the workstream and received the user_msg turn
    for (const item of payload.created) {
      const sess = hub.orchestrator.getSession(item.sessionId);
      expect(sess?.workstreamId).toBe(ws.id);
      const events = hub.orchestrator.listSessionEvents(item.sessionId);
      const userEv = events.find((e) => e.kind === "user_msg");
      expect(userEv).toBeDefined();
      expect((userEv?.payload as { text?: string })?.text).toBe(
        "Compare event sourcing vs direct SQLite WAL snapshots.",
      );
    }

    // Verify Bot 3 (L0 policy) was strictly clamped to L0 even when request asked for L1
    const l0Events = hub.orchestrator.listSessionEvents(payload.created[2]!.sessionId);
    const l0UserEv = l0Events.find((e) => e.kind === "user_msg");
    expect((l0UserEv?.payload as { permissionLevel?: string })?.permissionLevel).toBe("L0");

    // Verify Idempotency-Key replay returns exact same broadcastId & sessions without duplicates
    const replayRes = await fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": "idem-bcast-001",
      },
      body: JSON.stringify({
        botIds: [bots[0]!.id, bots[1]!.id, bots[2]!.id],
        prompt: "Compare event sourcing vs direct SQLite WAL snapshots.",
        title: "Storage Tradeoff",
        workstreamId: ws.id,
        permissionLevel: "L1",
        modelOverrides: {
          [bots[0]!.id]: { model: "claude-opus-4-6", effort: "high" },
        },
      }),
    });
    expect(replayRes.status).toBe(201);
    const replayPayload = SessionBroadcastResponseSchema.parse(await replayRes.json());
    expect(replayPayload).toEqual(payload);
    expect(hub.orchestrator.listSessions()).toHaveLength(3);

    // Verify conflicting payload on same Idempotency-Key returns 409
    const conflictRes = await fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": "idem-bcast-001",
      },
      body: JSON.stringify({
        botIds: [bots[0]!.id, bots[1]!.id],
        prompt: "Different prompt!",
      }),
    });
    expect(conflictRes.status).toBe(409);
  });

  it("validates auth, botIds bounds (<2, >6, duplicate, unknown bot), empty prompt, and archived workstream", async () => {
    const { hub, baseUrl, dir, token } = await startHub();
    const bots = seedBots(hub, dir, 7);

    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botIds: [bots[0]!.id, bots[1]!.id], prompt: "Hello" }),
    });
    expect(unauth.status).toBe(401);

    const post = (body: unknown) =>
      fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // < 2 bots -> 400
    expect((await post({ botIds: [bots[0]!.id], prompt: "Hi" })).status).toBe(400);

    // > 6 bots -> 400
    expect(
      (await post({ botIds: bots.map((b) => b.id), prompt: "Hi" })).status,
    ).toBe(400);

    // duplicate bot -> 400
    expect(
      (await post({ botIds: [bots[0]!.id, bots[0]!.id], prompt: "Hi" })).status,
    ).toBe(400);

    // unknown bot -> 400
    const unknownRes = await post({ botIds: [bots[0]!.id, "bot-does-not-exist"], prompt: "Hi" });
    expect(unknownRes.status).toBe(400);
    const unknownJson = (await unknownRes.json()) as { error?: string };
    expect(unknownJson.error).toBe("BOT_NOT_FOUND");

    // empty prompt -> 400
    expect(
      (await post({ botIds: [bots[0]!.id, bots[1]!.id], prompt: "   " })).status,
    ).toBe(400);

    // archived workstream -> 400
    const ws = hub.orchestrator.createWorkstream({ title: "Done WS" });
    hub.orchestrator.archiveWorkstream(ws.id, { closureSummary: "Done" });
    const archivedWsRes = await post({
      botIds: [bots[0]!.id, bots[1]!.id],
      prompt: "Test",
      workstreamId: ws.id,
    });
    expect(archivedWsRes.status).toBe(400);
    expect(((await archivedWsRes.json()) as { error?: string }).error).toBe("WORKSTREAM_ARCHIVED");
  });

  it("handles partial per-bot errors gracefully while returning HTTP 201 for succeeded Bots", async () => {
    const { hub, baseUrl, dir, token } = await startHub();
    const bots = seedBots(hub, dir, 2);

    // Simulate a per-bot failure during turn submission for bot-2 while bot-1 succeeds
    const origSubmit = hub.orchestrator.submitTurnAsync.bind(hub.orchestrator);
    const spy = vi.spyOn(hub.orchestrator, "submitTurnAsync").mockImplementation(async (params) => {
      const sess = hub.orchestrator.getSession(params.sessionId);
      if (sess?.botId === bots[1]!.id) {
        throw new GuardrailError("NODE_OFFLINE", "Target node offline for Specialist 2");
      }
      return origSubmit(params);
    });
    cleanups.push(() => spy.mockRestore());

    const res = await fetch(`${baseUrl}/api/v1/sessions/broadcast`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        botIds: [bots[0]!.id, bots[1]!.id],
        prompt: "Compare approaches even if one bot fails.",
      }),
    });

    expect(res.status).toBe(201);
    const payload = SessionBroadcastResponseSchema.parse(await res.json());
    expect(payload.created).toHaveLength(1);
    expect(payload.created[0]!.botId).toBe(bots[0]!.id);
    expect(payload.errors).toHaveLength(1);
    expect(payload.errors[0]).toMatchObject({
      botId: bots[1]!.id,
      botName: bots[1]!.name,
      code: "NODE_OFFLINE",
    });
    expect(payload.errors[0]!.sessionId).toBeTruthy();
    expect(payload.errors[0]!.error).toContain("Target node offline");
  });
});
