import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import type { ProviderNativeCapabilitiesSnapshot } from "@nous/protocol";
import { NodeAgent } from "./node-agent.js";

describe("Full E2E (Hub <-> NodeAgent <-> ACP): Native Slash Commands, Modes, ConfigOptions & Compact-Rollover Synergy", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("flows pre-turn available_commands_update, live set_mode/set_config_option, Two-Block /compact, and compaction_update occupancy sync end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-e2e-native-cap-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "e2e-native-agent.mjs");
    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let currentMode = "default";
let currentFast = "off";

const makeConfigOptions = () => [
  {
    id: "fast",
    name: "Fast Mode",
    type: "select",
    currentValue: currentFast,
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  },
];

await acp
  .agent({ name: "e2e-native-agent", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
    agentInfo: { name: "e2e-native-agent", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    setImmediate(() => {
      void ctx.client.notify(acp.methods.client.session.update, {
        sessionId: "e2e_native_sess_1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "plan", description: "Switch to plan mode" },
            { name: "goal", description: "Autonomous goal", input: { hint: "<objective>" } },
            { name: "logout", description: "Logout" },
          ],
        },
      });
    });
    return {
      sessionId: "e2e_native_sess_1",
      modes: {
        currentModeId: currentMode,
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
          { id: "accept-edits", name: "Accept Edits" },
        ],
      },
      configOptions: makeConfigOptions(),
    };
  })
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    currentMode = ctx.params.modeId;
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: currentMode },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === "fast") currentFast = ctx.params.value;
    return { configOptions: makeConfigOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const firstBlock = ctx.params.prompt[0]?.type === "text" ? ctx.params.prompt[0].text : "";
    if (firstBlock === "/compact") {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "cmp_e2e_1",
          status: "completed",
          _meta: { tokensBefore: 170000, tokensAfter: 25000 },
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ compacted: true, firstBlock, currentMode, currentFast }) },
        },
      });
      return { stopReason: "end_turn" };
    }
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 170000,
        size: 200000,
        _meta: { inputTokens: 170000, cachedTokens: 100000, outputTokens: 1500, peakContextTokens: 170000 },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ firstBlock, currentMode, currentFast }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "e2e-token",
      outboxPollMs: 40,
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const node = new NodeAgent({
      nodeId: "node-e2e-native",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      providers: [
        {
          id: "agy-acp",
          command: process.execPath,
          args: [agentScript],
          initializeTimeoutMs: 10_000,
        },
      ],
    });
    await node.start(10_000);
    cleanups.push(async () => {
      await node.stop();
    });

    const bot = hub.orchestrator.createBot({
      name: "e2e-dev",
      defaultNodeId: "node-e2e-native",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      contextWindowTokens: 200_000,
    });

    const headers = {
      authorization: "Bearer e2e-token",
      "content-type": "application/json",
    };

    const waitForIdle = async (sessionId: string) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const cur = hub.orchestrator.getSession(sessionId);
        if (cur && cur.status === "idle" && !hub.orchestrator.isSessionBusy(sessionId)) {
          return cur;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for session ${sessionId} to become idle`);
    };

    // Turn 1: warms ACP session, captures available_commands_update + modes + configOptions, hits 170K occupancy
    const t1Res = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Heavy initial analysis", cwd: dir }),
    });
    expect(t1Res.status).toBe(202);
    const afterT1 = await waitForIdle(sess.id);
    expect(afterT1.nativeSessionRef).toBe("e2e_native_sess_1");
    expect(hub.orchestrator.assessRollover(sess.id).level).toBe("hard_rollover");

    // Verify GET /native-capabilities reflects commands & modes captured from real ACP server
    const capRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/native-capabilities`, { headers });
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(caps.supportsCompact).toBe(true);
    expect(caps.availableCommands.find((c) => c.name === "compact")?.tier).toBe("workflow");
    expect(caps.availableCommands.find((c) => c.name === "logout")?.action).toBe("blocked");
    expect(caps.availableModes.map((m) => m.id)).toEqual(["default", "plan", "accept-edits"]);

    // Live mode switch + config option switch through Hub -> NodeAgent -> warm ACP process
    const modeRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "plan" }),
    });
    expect(modeRes.status).toBe(200);
    expect(((await modeRes.json()) as { appliedLive: boolean }).appliedLive).toBe(true);

    const cfgRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "fast", value: "on" }),
    });
    expect(cfgRes.status).toBe(200);
    expect(((await cfgRes.json()) as { appliedLive: boolean }).appliedLive).toBe(true);

    // Trigger native /compact -> compresses 170K -> 25K (NOTE: session is at 85% before compact,
    // wait: if submitTurn checks assessRollover BEFORE /compact, would /compact itself roll over?!)
    // Let's check!
    const compactRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: dir }),
    });
    expect(compactRes.status).toBe(202);
    const compactReceipt = (await compactRes.json()) as { sessionId: string; rolledOverFrom?: string };
    expect(compactReceipt.sessionId).toBe(sess.id);
    expect(compactReceipt.rolledOverFrom).toBeUndefined();

    const afterCompact = await waitForIdle(sess.id);
    expect(afterCompact.lastTurnContextTokens).toBe(25_000);
    expect(afterCompact.peakContextTokens).toBe(170_000);
    expect(hub.orchestrator.assessRollover(sess.id).level).toBe("ok");
  });
});
