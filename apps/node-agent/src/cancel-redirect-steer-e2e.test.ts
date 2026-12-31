import { mkdirSync, rmSync } from "node:fs";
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

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Cancel-and-Redirect Steer E2E (Hub -> NodeAgent -> non-native-steer ACP)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("supports direct strategy='interrupt' and upgrading a queued prompt_followup steer without duplicate user_steer events while preserving nativeSessionRef", async () => {
    const workRoot = join(tmpdir(), `nous-cancel-redirect-e2e-${Date.now()}`);
    const knowledgeDir = join(workRoot, "knowledge");
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
      nodeId: "node-cr-e2e",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "codex-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          extraEnv: { MOCK_STEER_MODE: "none" },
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
          name: "redirect-e2e-bot",
          defaultNodeId: "node-cr-e2e",
          defaultProvider: "codex-acp",
          defaultModel: "gpt-5.4",
          defaultEffort: "medium",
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

    // 1. Start a slow turn ([SLOW_TASK] waits 15s unless cancelled)
    let sawFirstDelta = false;
    const unsubDelta = hub.eventBus.onDelta((evt) => {
      if (evt.sessionId === sessionId && evt.delta.type === "text_delta") {
        sawFirstDelta = true;
      }
    });
    cleanups.push(unsubDelta);

    const t1Res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "cr-e2e-t1" },
      body: JSON.stringify({
        userPrompt: "[SLOW_TASK]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });
    expect(t1Res.status).toBe(202);

    // Wait deterministically until mock-acp-agent emits its first text_delta (session/prompt is live)
    await waitFor(() => sawFirstDelta, 15_000);

    // 2. Send an initial default steer (strategy: "auto") -> prompt_followup
    const followupRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "[INSPECT_STATE]" }),
    });
    expect(followupRes.status).toBe(200);
    const followupJson = (await followupRes.json()) as {
      ok: boolean;
      mode: string;
      steerId: string;
    };
    expect(followupJson.ok).toBe(true);
    expect(followupJson.mode).toBe("prompt_followup");

    // 3. Upgrade that queued steerId to strategy: "interrupt" -> cancel_redirect
    const upgradeRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        steerId: followupJson.steerId,
        strategy: "interrupt",
      }),
    });
    expect(upgradeRes.status).toBe(200);
    const upgradeJson = (await upgradeRes.json()) as {
      ok: boolean;
      mode: string;
      steerId: string;
      upgraded?: boolean;
    };
    expect(upgradeJson.ok).toBe(true);
    expect(upgradeJson.mode).toBe("cancel_redirect");
    expect(upgradeJson.steerId).toBe(followupJson.steerId);
    expect(upgradeJson.upgraded).toBe(true);

    // 4. Turn should finish rapidly (< 5s, NOT waiting 15s for [SLOW_TASK]) with redirected output
    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessionId);
      return s?.status === "idle" && s.turnCount === 1;
    }, 10_000);

    const events = hub.orchestrator.listSessionEvents(sessionId, 100);
    const userSteers = events.filter((e) => e.kind === "user_steer");
    const steerConsumed = events.filter((e) => e.kind === "steer_consumed");
    const assistantFinal = events.find((e) => e.kind === "assistant_final");

    // Exactly 1 user_steer event (no duplicate on upgrade) and 1 steer_consumed with cancel_redirect
    expect(userSteers).toHaveLength(1);
    expect(steerConsumed).toHaveLength(1);
    expect(steerConsumed[0]!.payload).toMatchObject({
      steerId: followupJson.steerId,
      mode: "cancel_redirect",
    });

    const finalText = String((assistantFinal?.payload as { finalText?: string })?.finalText ?? "");
    const jsonStart = finalText.indexOf("{");
    expect(jsonStart).toBeGreaterThan(-1);
    const state = JSON.parse(finalText.slice(jsonStart)) as {
      sessionId: string;
      turnCount: number;
    };
    const sessAfterT1 = hub.orchestrator.getSession(sessionId)!;
    expect(state.sessionId).toBe(sessAfterT1.nativeSessionRef);
    expect(state.turnCount).toBe(2);

    // 5. Turn 2: direct strategy="interrupt" cancel-and-redirect reuses the exact same nativeSessionRef
    sawFirstDelta = false;
    const t2Res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "cr-e2e-t2" },
      body: JSON.stringify({
        userPrompt: "[SLOW_TASK]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });
    expect(t2Res.status).toBe(202);
    await waitFor(() => sawFirstDelta, 15_000);

    const directRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "[PLAIN_REPLY:DIRECT_CANCEL_REDIRECT_DONE]",
        strategy: "interrupt",
      }),
    });
    expect(directRes.status).toBe(200);
    const directJson = (await directRes.json()) as { ok: boolean; mode: string; steerId: string };
    expect(directJson.ok).toBe(true);
    expect(directJson.mode).toBe("cancel_redirect");

    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessionId);
      return s?.status === "idle" && s.turnCount === 2;
    }, 10_000);

    const eventsT2 = hub.orchestrator.listSessionEvents(sessionId, 100);
    const finalT2 = eventsT2.filter((e) => e.kind === "assistant_final")[1];
    expect(String((finalT2?.payload as { finalText?: string })?.finalText ?? "")).toContain(
      "DIRECT_CANCEL_REDIRECT_DONE",
    );
    expect(hub.orchestrator.getSession(sessionId)?.nativeSessionRef).toBe(
      sessAfterT1.nativeSessionRef,
    );
  }, 30_000);
});
