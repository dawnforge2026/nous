import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function createPhase3Hub() {
  const dir = join(
    tmpdir(),
    `nous-hub-phase3-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "hub.sqlite"),
    artifactDir: join(dir, "artifacts"),
    knowledgeDir: join(dir, "knowledge"),
    apiToken: "test-phase3-token",
    outboxPollMs: 30,
    cronTickMs: 60_000,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });
  const info = await hub.start();
  cleanups.push(() => hub.stop());

  hub.orchestrator.upsertNode({
    id: "node-p3",
    name: "Phase3 Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_p3",
    capabilities: {
      acpProviders: ["agy-acp", "claude-acp", "codex-acp", "pi-acp"],
      providerModels: {
        "agy-acp": [
          {
            id: "gemini-3-pro",
            label: "Gemini 3 Pro",
            supportedEfforts: ["low", "medium", "high"],
            supportsEffort: true,
          },
        ],
        "claude-acp": [
          {
            id: "claude-opus-4-6",
            label: "Claude Opus 4.6",
            supportedEfforts: ["low", "medium", "high", "max"],
            supportsEffort: true,
          },
          {
            id: "claude-haiku-4-5",
            label: "Claude Haiku 4.5",
            supportedEfforts: [],
            supportsEffort: false,
          },
        ],
        "pi-acp": [
          {
            id: "ollama/qwen2.5:32b",
            label: "Qwen 2.5 32B",
            supportedEfforts: ["off", "minimal", "low", "medium", "high"],
            supportsEffort: true,
          },
          {
            id: "ollama/no-think:7b",
            label: "No-Think 7B",
            supportedEfforts: [],
            supportsEffort: false,
          },
        ],
      },
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
    allowedRoots: [dir],
  });

  const claudeBot = hub.orchestrator.createBot({
    name: "ClaudeMaxBot",
    slug: "claude-max-bot",
    defaultNodeId: "node-p3",
    defaultProvider: "claude-acp",
    defaultModel: "claude-opus-4-6",
    defaultEffort: "max",
    permissionPolicy: "L1",
    homeDir: dir,
  });

  const piBot = hub.orchestrator.createBot({
    name: "PiBot",
    slug: "pi-bot",
    defaultNodeId: "node-p3",
    defaultProvider: "pi-acp",
    defaultModel: "ollama/qwen2.5:32b",
    defaultEffort: "minimal",
    permissionPolicy: "L1",
    homeDir: dir,
  });

  return {
    hub,
    dir,
    baseUrl: info.baseUrl,
    headers: {
      authorization: "Bearer test-phase3-token",
      "content-type": "application/json",
    },
    claudeBot,
    piBot,
  };
}

describe("@nous/hub Phase 3 (PR-D) 4-CLI effort clamping & claude-code-acp alias normalization", () => {
  it("clamps cross-provider effort across POST /sessions, fork, races, recipes, and delegation", async () => {
    const { hub, baseUrl, headers, claudeBot, piBot } = await createPhase3Hub();

    // 1. POST /api/v1/sessions: claude-acp `max` -> pi-acp clamps `max` -> `high`
    const createSessRes = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: claudeBot.id,
        provider: "pi-acp",
        model: "ollama/qwen2.5:32b",
        effort: "max",
      }),
    });
    expect(createSessRes.status).toBe(201);
    const createdSess = ((await createSessRes.json()) as { session: { id: string; effort: string } })
      .session;
    expect(createdSess.effort).toBe("high");

    // Inherited bot default `max` on cross-provider override without explicit effort ALSO clamps
    const inheritedSessRes = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: claudeBot.id,
        provider: "agy-acp",
        model: "gemini-3-pro",
      }),
    });
    expect(inheritedSessRes.status).toBe(201);
    const inheritedSess = (
      (await inheritedSessRes.json()) as { session: { id: string; effort: string } }
    ).session;
    expect(inheritedSess.effort).toBe("high");

    // 2. POST /api/v1/sessions/:id/fork: claude-acp `max` session forked onto pi-acp clamps to `high`
    const claudeSource = hub.orchestrator.createSession({
      botId: claudeBot.id,
      provider: "claude-acp",
      model: "claude-opus-4-6",
      effort: "max",
    });
    const forkRes = await fetch(`${baseUrl}/api/v1/sessions/${claudeSource.id}/fork`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "ollama/qwen2.5:32b",
      }),
    });
    expect(forkRes.status).toBe(201);
    const forked = (
      (await forkRes.json()) as { session: { id: string; provider: string; effort: string } }
    ).session;
    expect(forked.provider).toBe("pi-acp");
    expect(forked.effort).toBe("high");

    // 3. POST /api/v1/races: lane overriding `claude-acp` bot to `pi-acp` with `max` clamps to `high`
    const raceRes = await fetch(`${baseUrl}/api/v1/races`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Compare effort clamping",
        targets: [
          { botId: claudeBot.id, provider: "claude-acp", model: "claude-opus-4-6", effort: "max" },
          { botId: claudeBot.id, provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "max" },
        ],
      }),
    });
    expect(raceRes.status).toBe(201);
    const raceBody = (await raceRes.json()) as {
      race: { lanes: Array<{ provider: string; effort: string; sessionId: string }> };
    };
    const claudeLane = raceBody.race.lanes.find((l) => l.provider === "claude-acp");
    const piLane = raceBody.race.lanes.find((l) => l.provider === "pi-acp");
    expect(claudeLane?.effort).toBe("max");
    expect(piLane?.effort).toBe("high");
    expect(hub.orchestrator.getSession(piLane!.sessionId)?.effort).toBe("high");

    // 4. RecipeRunnerService bot stage: stage specifying `max` against `pi-acp` clamps to `high`
    await hub.knowledge.saveRecipe(
      {
        slug: "phase3-clamp-recipe",
        name: "Phase 3 Effort Clamp Recipe",
        description: "Verifies recipe stage effort clamping",
        inputs: [],
        stages: [
          {
            id: "stage_pi",
            name: "Pi Stage",
            kind: "bot",
            botId: piBot.id,
            provider: "pi-acp",
            model: "ollama/qwen2.5:32b",
            effort: "max",
            promptTemplate: "Say hello",
          },
        ],
      },
      { commitMessage: "test: add phase3-clamp-recipe" },
    );
    const runRes = await fetch(`${baseUrl}/api/v1/recipes/phase3-clamp-recipe/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(runRes.status).toBe(201);
    const runJson = (await runRes.json()) as {
      run: { stages: Array<{ stageId: string; sessionId: string | null }> };
    };
    const stageSessionId = runJson.run.stages.find((s) => s.stageId === "stage_pi")?.sessionId;
    expect(stageSessionId).toBeTruthy();
    expect(hub.orchestrator.getSession(stageSessionId!)?.effort).toBe("high");

    // 5. Delegation MCP tool (`nous_bot_delegate`) & `DelegationService.prepareDelegatedTask`:
    //    delegating with `effort: "max"` onto `pi-acp` clamps to `high`, and `minimal` stays `minimal`
    const delegateSchema = hub.tools.listTools().find((t) => t.name === "nous_bot_delegate");
    const effortEnum = (
      delegateSchema?.inputSchema?.properties as Record<string, { enum?: string[] }> | undefined
    )?.effort?.enum;
    expect(effortEnum).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

    const delRes = await hub.tools.invokeTool(claudeSource.id, "nous_bot_delegate", {
      targetBot: piBot.id,
      prompt: "Check effort clamp",
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
      effort: "max",
    });
    expect(delRes.ok).toBe(true);
    const delChildId = (delRes.result as { childSessionId: string }).childSessionId;
    expect(hub.orchestrator.getSession(delChildId)?.effort).toBe("high");

    const delMinimal = await hub.tools.invokeTool(claudeSource.id, "nous_bot_delegate", {
      targetBot: piBot.id,
      prompt: "Check minimal effort",
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
      effort: "minimal",
    });
    expect(delMinimal.ok).toBe(true);
    const delMinChildId = (delMinimal.result as { childSessionId: string }).childSessionId;
    expect(hub.orchestrator.getSession(delMinChildId)?.effort).toBe("minimal");

    // 6. PATCH /api/v1/bots/:id on a `defaultEffort: "max"` bot (e.g. `nous bots failover`) succeeds
    //    and accepts `off`/`minimal` defaultEffort & colon-model fallbackProviders
    const patchFailoverRes = await fetch(`${baseUrl}/api/v1/bots/${claudeBot.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        fallbackProviders: [
          { provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "minimal", priority: 1 },
          { provider: "pi-acp", model: "openrouter/model:free", effort: "off", priority: 2 },
        ],
      }),
    });
    expect(patchFailoverRes.status).toBe(200);
    const patchedBot = (
      (await patchFailoverRes.json()) as {
        bot: {
          defaultEffort: string;
          fallbackProviders?: Array<{ provider: string; model: string; effort?: string }>;
        };
      }
    ).bot;
    expect(patchedBot.defaultEffort).toBe("max");
    expect(patchedBot.fallbackProviders?.[0]).toMatchObject({
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
      effort: "minimal",
    });
    expect(patchedBot.fallbackProviders?.[1]).toMatchObject({
      provider: "pi-acp",
      model: "openrouter/model:free",
      effort: "off",
    });

    const patchPiOffRes = await fetch(`${baseUrl}/api/v1/bots/${piBot.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ defaultEffort: "off" }),
    });
    expect(patchPiOffRes.status).toBe(200);
    expect(
      ((await patchPiOffRes.json()) as { bot: { defaultEffort: string } }).bot.defaultEffort,
    ).toBe("off");
  });

  it("normalizes claude-code-acp alias in nativeCapabilities and cliQuota services", async () => {
    const { hub, claudeBot } = await createPhase3Hub();
    const hubAny = hub as unknown as {
      ctx: {
        services: {
          nativeCapabilities: {
            recordSnapshot(params: {
              nodeId: string;
              sessionId?: string;
              snapshot: Record<string, unknown>;
            }): unknown;
            getSessionSnapshot(sess: unknown): {
              provider: string;
              source: string;
              availableCommands: Array<{ name: string }>;
            };
          };
          cliQuota: {
            recordPassiveAcpQuotaEvent(
              nodeId: string,
              rawProvider: string,
              payload: Record<string, unknown>,
            ): void;
            getProviderQuota(opts?: { nodeId?: string; provider?: string }): Promise<{
              readings: Array<{ provider: string; status: string }>;
            }>;
          };
        };
      };
    };

    const sessCanonical = hub.orchestrator.createSession({
      botId: claudeBot.id,
      provider: "claude-acp",
      model: "claude-opus-4-6",
    });
    const sessLegacyAlias = hub.orchestrator.createSession({
      botId: claudeBot.id,
      provider: "claude-code-acp",
      model: "claude-opus-4-6",
    });

    // Live capabilities recorded under legacy alias `claude-code-acp` must resolve for canonical `claude-acp` session
    hubAny.ctx.services.nativeCapabilities.recordSnapshot({
      nodeId: "node-p3",
      snapshot: {
        provider: "claude-code-acp",
        source: "live",
        availableCommands: [
          {
            name: "compact",
            description: "Compact context",
            tier: "workflow",
            action: "immediate",
            semanticTags: ["compact"],
          },
        ],
        availableModes: [],
        extraConfigOptions: [],
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });

    const snapCanonical = hubAny.ctx.services.nativeCapabilities.getSessionSnapshot(sessCanonical);
    expect(snapCanonical.source).toBe("live");
    expect(snapCanonical.availableCommands.some((c) => c.name === "compact")).toBe(true);

    const snapLegacy = hubAny.ctx.services.nativeCapabilities.getSessionSnapshot(sessLegacyAlias);
    expect(snapLegacy.source).toBe("live");
    expect(snapLegacy.availableCommands.some((c) => c.name === "compact")).toBe(true);

    // Passive ACP quota recorded under `claude-code-acp` normalizes to `claude` and matches queries for `claude-code-acp` & `claude`
    hubAny.ctx.services.cliQuota.recordPassiveAcpQuotaEvent("node-p3", "claude-code-acp", {
      kind: "quota_status",
      method: "quota_status",
      quotaRemaining: 72,
      timestamp: Date.now(),
    });

    const qByCanonical = await hubAny.ctx.services.cliQuota.getProviderQuota({
      nodeId: "node-p3",
      provider: "claude",
    });
    expect(qByCanonical.readings.some((r) => r.provider === "claude" && r.status === "ok")).toBe(
      true,
    );

    const qByAlias = await hubAny.ctx.services.cliQuota.getProviderQuota({
      nodeId: "node-p3",
      provider: "claude-code-acp",
    });
    expect(qByAlias.readings.some((r) => r.provider === "claude" && r.status === "ok")).toBe(true);
  });
});
