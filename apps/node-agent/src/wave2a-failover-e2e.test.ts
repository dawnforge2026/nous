import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./index.js";

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Wave 2A Real E2E: HubServer <-> NodeAgent <-> Stdio ACP Auto-Failover & Extension Events", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up remaining resources
      }
    }
  });

  it("proves real NodeAgent -> Hub same_turn_retry (0 mutations), next_turn_handoff (>0 mutations), and ACP extension forwarding", async () => {
    const workRoot = join(tmpdir(), `nous-w2a-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const keyDir = join(workRoot, "keys");
    mkdirSync(keyDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;

    const primaryAgentPath = join(workRoot, "primary-acp.mjs");
    writeFileSync(
      primaryAgentPath,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "primary-mock-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "primary-mock-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "prim_1" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (text.includes("ZERO_MUTATION_429")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_ro_1",
          name: "read_file",
          title: "read_file",
          rawInput: { path: "README.md" },
        },
      });
      throw new Error("HTTP 429 Too Many Requests");
    }
    if (text.includes("MUTATING_503")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_mut_1",
          name: "edit_file",
          title: "edit_file",
          rawInput: { path: "app.ts" },
        },
      });
      throw new Error("HTTP 503 Service Unavailable");
    }
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const fallbackAgentPath = join(workRoot, "fallback-acp.mjs");
    writeFileSync(
      fallbackAgentPath,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "fallback-mock-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "fallback-mock-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "fb_1" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp_e2e_1",
        status: "completed",
        _meta: { tokensBefore: 80000, tokensAfter: 16000 },
      },
    });
    await ctx.client.notify("quota/status_update", {
      remaining: 95,
      limit: 100,
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fallback-e2e-success" },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      outboxPollMs: 15,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-w2a-e2e",
      name: "Wave2A Real E2E Node",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      providers: [
        { id: "primary-acp", command: process.execPath, args: [primaryAgentPath], initializeTimeoutMs: 10_000 },
        { id: "fallback-acp", command: process.execPath, args: [fallbackAgentPath], initializeTimeoutMs: 10_000 },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const bot = hub.orchestrator.createBot({
      id: "bot-e2e-w2a",
      name: "Wave2A E2E Bot",
      defaultNodeId: "node-w2a-e2e",
      defaultProvider: "primary-acp",
      defaultModel: "primary-m1",
      homeDir: workRoot,
      fallbackProviders: [{ provider: "fallback-acp", model: "fallback-m1" }],
      failoverPolicy: {
        enabled: true,
        maxFailoversPerTurn: 2,
        cooldownMs: 30_000,
        failureThreshold: 2,
      },
    });

    // 1. Zero-mutation 429 -> automatic same_turn_retry on fallback-acp + ACP extension capture
    const sess1 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-e2e-retry",
      sessionId: sess1.id,
      userPrompt: "ZERO_MUTATION_429",
      cwd: workRoot,
    });

    const completed1 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess1.id);
      return s && s.status === "idle" && s.provider === "fallback-acp" ? s : null;
    });
    expect(completed1.turnCount).toBe(1);
    const events1 = hub.orchestrator.listSessionEvents(sess1.id);
    expect(events1.some((e) => e.kind === "provider_failover" && (e.payload as { mode: string }).mode === "same_turn_retry")).toBe(true);
    expect(events1.some((e) => e.kind === "assistant_final" && (e.payload as { finalText: string }).finalText === "fallback-e2e-success")).toBe(true);
    const exts1 = events1.filter((e) => e.kind === "acp_extension");
    expect(exts1.map((e) => (e.payload as { kind: string }).kind)).toEqual(
      expect.arrayContaining(["compaction_update", "quota_status"]),
    );

    // 2. Mutating tool + 503 -> next_turn_handoff ONLY (no replay!)
    const sess2 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-e2e-handoff",
      sessionId: sess2.id,
      userPrompt: "MUTATING_503",
      cwd: workRoot,
    });

    const handedOff2 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess2.id);
      return s && s.status === "idle" && s.provider === "fallback-acp" ? s : null;
    });
    await new Promise((r) => setTimeout(r, 120));
    const events2 = hub.orchestrator.listSessionEvents(sess2.id);
    expect(events2.some((e) => e.kind === "provider_failover" && (e.payload as { mode: string }).mode === "next_turn_handoff")).toBe(true);
    // MUST NOT have auto-replayed to assistant_final
    expect(events2.some((e) => e.kind === "assistant_final")).toBe(false);
    expect(handedOff2.continuityBrief).toContain("Provider Failover Handoff");
  }, 30_000);
});
