import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("PR #8 E2E: Hub -> Node -> Warm ACP full lifecycle (systemPrompt, nativeSessionRef, model/effort, usage, steer, PID reuse)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("propagates systemPrompt, nativeSessionRef, model/effort, usage telemetry, live steer, and reuses the same warm ACP child PID", async () => {
    const workRoot = join(tmpdir(), `nous-pr8-e2e-${Date.now()}`);
    const knowledgeDir = join(workRoot, "knowledge");
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    writeFileSync(
      join(knowledgeDir, "SOUL.md"),
      "# SOUL\nYou are Nous Sentinel Bot.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "INVARIANTS.md"),
      "# INVARIANTS\n- [inv-sec] (verified_at: 2026-12-22) Always verify signatures.\n",
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir,
      port: 0,
      outboxPollMs: 20,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const agent = new NodeAgent({
      nodeId: "node-pr8-1",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    const botRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "sentinel-bot",
          defaultNodeId: "node-pr8-1",
          defaultProvider: "mock-acp",
          defaultModel: "gpt-5.4",
          defaultEffort: "high",
          homeDir: join(workRoot, "bot-home"),
        }),
      })
    ).json()) as { bot: { id: string } };

    const sessRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ botId: botRes.bot.id }),
      })
    ).json()) as { session: { id: string } };
    const sessionId = sessRes.session.id;

    // Turn 1: Verify Hub-compiled systemPrompt, model, effort, and usage flow through Node -> ACP
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "pr8-t1" },
      body: JSON.stringify({
        userPrompt: "[INSPECT_STATE]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    const t1Final = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sessionId);
      const finals = evts.filter((e) => e.kind === "assistant_final");
      return finals.length >= 1 ? (finals[0]!.payload as { finalText: string; nativeSessionRef?: string }) : null;
    });

    const state1 = JSON.parse(t1Final.finalText) as {
      pid: number;
      sessionId: string;
      turnCount: number;
      model: string;
      effort: string;
      systemPrompt: string;
    };
    expect(state1.pid).toBeGreaterThan(0);
    expect(state1.turnCount).toBe(1);
    expect(state1.model).toBe("gpt-5.4");
    expect(state1.effort).toBe("high");
    expect(state1.systemPrompt).toContain("Nous Sentinel Bot");
    expect(state1.systemPrompt).toContain("Always verify signatures");
    expect(hub.orchestrator.getSession(sessionId)?.nativeSessionRef).toBe(state1.sessionId);

    // Switch model & effort on the SAME provider -> nativeSessionRef stays intact, ACP setConfigOption applies
    const switchRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/switch-model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "claude-opus-4-6", effort: "xhigh" }),
    });
    expect(switchRes.status).toBe(200);

    // Turn 2: Same warm ACP process PID + nativeSessionRef resumed + updated model/effort!
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "pr8-t2" },
      body: JSON.stringify({
        userPrompt: "[INSPECT_STATE]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    const t2Final = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sessionId);
      const finals = evts.filter((e) => e.kind === "assistant_final");
      return finals.length >= 2 ? (finals[1]!.payload as { finalText: string }) : null;
    });

    const state2 = JSON.parse(t2Final.finalText) as {
      pid: number;
      sessionId: string;
      turnCount: number;
      model: string;
      effort: string;
    };
    expect(state2.pid).toBe(state1.pid); // PROVEN: warm ACP child process PID reused!
    expect(state2.sessionId).toBe(state1.sessionId); // PROVEN: nativeSessionRef continued!
    expect(state2.turnCount).toBe(2);
    expect(state2.model).toBe("claude-opus-4-6");
    expect(state2.effort).toBe("xhigh");

    // Verify usage telemetry reached Observatory (non-zero tokens + cache hit ratio!)
    const obsRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/observatory`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      })
    ).json()) as {
      tokens: { totalInput: number; totalCached: number; totalOutput: number; cacheHitRatio: number };
    };
    expect(obsRes.tokens.totalInput).toBeGreaterThan(0);
    expect(obsRes.tokens.totalCached).toBeGreaterThan(0);
    expect(obsRes.tokens.totalOutput).toBeGreaterThan(0);
    expect(obsRes.tokens.cacheHitRatio).toBeGreaterThan(0);

    // Turn 3: Live mid-turn session.steer via Hub REST -> NodeAgent -> ACP!
    let sawStreamStart = false;
    const unsubDelta = hub.eventBus.onDelta((evt) => {
      if (evt.sessionId === sessionId && evt.delta.type === "text_delta" && evt.delta.text.includes("awaiting live steer")) {
        sawStreamStart = true;
      }
    });
    cleanups.push(unsubDelta);

    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "pr8-t3-steer" },
      body: JSON.stringify({
        userPrompt: "[STEER_TEST]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    await waitFor(() => sawStreamStart, 8_000);

    const steerHttp = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Switch focus to audit logs" }),
    });
    expect(steerHttp.status).toBe(200);
    const steerBody = (await steerHttp.json()) as { ok: boolean; mode: string };
    expect(steerBody.ok).toBe(true);
    expect(steerBody.mode).toBe("native_steer");

    const t3Final = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sessionId);
      const finals = evts.filter((e) => e.kind === "assistant_final");
      return finals.length >= 3 ? (finals[2]!.payload as { finalText: string }) : null;
    });
    expect(t3Final.finalText).toContain("STEER_APPLIED:Switch focus to audit logs");

    const allEvents = hub.orchestrator.listSessionEvents(sessionId);
    expect(allEvents.some((e) => e.kind === "user_steer")).toBe(true);
  }, 30_000);
});
