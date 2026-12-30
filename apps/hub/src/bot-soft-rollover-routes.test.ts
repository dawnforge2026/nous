import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub REST API & TurnLifecycle consistency for Bot softRolloverSteps", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startTestHub() {
    const dir = join(
      tmpdir(),
      `nous-hub-soft-rollover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-soft-rollover-token",
      outboxPollMs: 50,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    hub.orchestrator.upsertNode({
      id: "node-dev",
      name: "Dev Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-dev",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    return { dir, hub, info, headers };
  }

  it("exposes, updates, preserves across unrelated PATCHes, clears, validates (400 INVALID_BOT_CONFIG), and stays synced with TurnLifecycle", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    // 1. POST /api/v1/bots rejects invalid softRolloverSteps with 400 INVALID_BOT_CONFIG
    const badCreateRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-bot",
        defaultNodeId: "node-dev",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        softRolloverSteps: 49,
      }),
    });
    expect(badCreateRes.status).toBe(400);
    const badCreateJson = (await badCreateRes.json()) as { error?: string };
    expect(badCreateJson.error).toBe("INVALID_BOT_CONFIG");

    // 2. POST /api/v1/bots succeeds without softRolloverSteps
    const createRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "dev-bot",
        defaultNodeId: "node-dev",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      bot: { id: string; softRolloverSteps?: number; description?: string };
    };
    expect(created.bot.softRolloverSteps).toBeUndefined();
    const botId = created.bot.id;

    // 3. PATCH /api/v1/bots/:id sets softRolloverSteps = 180
    const patchSetRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ softRolloverSteps: 180 }),
    });
    expect(patchSetRes.status).toBe(200);
    const patchSetJson = (await patchSetRes.json()) as { bot: { softRolloverSteps?: number } };
    expect(patchSetJson.bot.softRolloverSteps).toBe(180);

    // GET /api/v1/bots exposes softRolloverSteps = 180
    const listRes1 = await fetch(`${info.baseUrl}/api/v1/bots`, { headers });
    expect(listRes1.status).toBe(200);
    const listJson1 = (await listRes1.json()) as {
      bots: Array<{ id: string; softRolloverSteps?: number }>;
    };
    expect(listJson1.bots.find((b) => b.id === botId)?.softRolloverSteps).toBe(180);
    expect(hub.getBotSoftRolloverSteps(botId)).toBe(180);

    // 4. Unrelated PATCH (description / failoverPolicy) preserves softRolloverSteps (silent wipe regression)
    const patchUnrelatedRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          description: "Maintainer bot",
          failoverPolicy: { enabled: true, maxFailoversPerTurn: 1 },
        }),
      },
    );
    expect(patchUnrelatedRes.status).toBe(200);
    const patchUnrelatedJson = (await patchUnrelatedRes.json()) as {
      bot: { description?: string; softRolloverSteps?: number };
    };
    expect(patchUnrelatedJson.bot.description).toBe("Maintainer bot");
    expect(patchUnrelatedJson.bot.softRolloverSteps).toBe(180);

    // 5. Invalid PATCH values return 400 INVALID_BOT_CONFIG and preserve existing value
    for (const bad of [49, 501, 100.5, "180"]) {
      const badPatchRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ softRolloverSteps: bad }),
      });
      expect(badPatchRes.status).toBe(400);
      const badPatchJson = (await badPatchRes.json()) as { error?: string };
      expect(badPatchJson.error).toBe("INVALID_BOT_CONFIG");
    }
    expect(hub.getBotSoftRolloverSteps(botId)).toBe(180);

    // 6. Consistency with assessEffectiveRollover and setBotSoftRolloverSteps
    const sess = hub.orchestrator.createSession({
      botId,
      nodeId: "node-dev",
    });
    hub.coreDb.db
      .prepare("UPDATE sessions SET turn_count = 4, step_count = 75 WHERE id = ?")
      .run(sess.id);

    // At 75 steps with softRolloverSteps=180 -> ok, exposes softRolloverSteps=180
    const assessed180 = hub.assessEffectiveRollover(sess.id);
    expect(assessed180.level).toBe("ok");
    expect(assessed180.softRolloverSteps).toBe(180);

    // Update via TurnLifecycle helper to 60 -> immediately reflected in BotRecord & GET /api/v1/bots
    expect(hub.setBotSoftRolloverSteps(botId, 60)).toBe(60);
    expect(hub.orchestrator.getBot(botId)?.softRolloverSteps).toBe(60);
    const assessed60 = hub.assessEffectiveRollover(sess.id);
    expect(assessed60.level).toBe("soft_warn");
    expect(assessed60.softRolloverSteps).toBe(60);

    // Unrelated PATCH after setBotSoftRolloverSteps still preserves 60
    const patchEffortRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ defaultEffort: "high" }),
    });
    expect(patchEffortRes.status).toBe(200);
    const patchEffortJson = (await patchEffortRes.json()) as {
      bot: { defaultEffort?: string; softRolloverSteps?: number };
    };
    expect(patchEffortJson.bot.defaultEffort).toBe("high");
    expect(patchEffortJson.bot.softRolloverSteps).toBe(60);

    // 7. PATCH { softRolloverSteps: null } clears it cleanly across API & TurnLifecycle
    const patchClearRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ softRolloverSteps: null }),
    });
    expect(patchClearRes.status).toBe(200);
    const patchClearJson = (await patchClearRes.json()) as { bot: { softRolloverSteps?: number } };
    expect(patchClearJson.bot.softRolloverSteps).toBeUndefined();
    expect(hub.getBotSoftRolloverSteps(botId)).toBeNull();
    expect(hub.assessEffectiveRollover(sess.id).level).toBe("ok");

    const listRes2 = await fetch(`${info.baseUrl}/api/v1/bots`, { headers });
    const listJson2 = (await listRes2.json()) as {
      bots: Array<{ id: string; softRolloverSteps?: number }>;
    };
    expect(listJson2.bots.find((b) => b.id === botId)?.softRolloverSteps).toBeUndefined();
  });
});
