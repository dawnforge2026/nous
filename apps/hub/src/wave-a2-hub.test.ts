import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Wave A2 Hub integration: wakeup delegation hygiene, rollover MCP race, live metrics & thinking replay", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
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
    const dir = makeTempDir("nous-wave-a2-hub");
    const token = "wave-a2-hub-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    hub.orchestrator.upsertNode({
      id: "node-wave-a2",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-wave-a2",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "WaveA2Bot",
      defaultNodeId: "node-wave-a2",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    return { hub, baseUrl: started.baseUrl, token, bot, dir };
  }

  async function mcpRpc(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ) {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      result?: { isError?: boolean; tools?: Array<{ name: string }>; content?: Array<{ text: string }> };
      error?: unknown;
    };
  }

  it("rolls over a session and immediately serves MCP initialize, tools/list, /ready, and nous_schedule_wakeup without race", async () => {
    const { hub, baseUrl, bot } = await startHub();
    const sess1 = hub.orchestrator.createSession({ botId: bot.id, title: "Gen 1" });

    // Force Gen 1 past hard rollover threshold (>= 80% context window)
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "ro-t1",
      sessionId: sess1.id,
      userPrompt: "Fill context",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 240_000,
        cachedTokens: 0,
        outputTokens: 2_000,
        peakContextTokens: 242_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done Gen 1" },
    });

    // Submit Turn 2 -> hard rollover creates Gen 2 successor deterministically!
    const t2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "ro-t2",
      sessionId: sess1.id,
      userPrompt: "Schedule a wakeup immediately after rollover",
    });
    expect(t2.rolledOverFrom).toBe(sess1.id);
    const gen2Id = t2.sessionId;
    expect(gen2Id).not.toBe(sess1.id);

    const gen2 = hub.orchestrator.getSession(gen2Id);
    expect(gen2).not.toBeNull();
    expect(gen2!.effectiveToolGroups).toContain("scheduling");

    // Verify Streamable HTTP GET -> 405 & DELETE -> 204 & /ready before/after MCP handshake
    const mcpToken = hub.tools.signSessionToken(gen2Id);
    const getRes = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    expect(getRes.status).toBe(405);

    const readyBefore = await fetch(
      `${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}/ready`,
      { headers: { authorization: `Bearer ${mcpToken}` } },
    );
    expect(readyBefore.status).toBe(200);
    expect(await readyBefore.json()).toMatchObject({
      ok: true,
      sessionExists: true,
      initialized: false,
      toolsListed: false,
    });

    // Immediate initialize -> tools/list -> tools/call nous_schedule_wakeup on Gen 2
    await mcpRpc(baseUrl, hub, gen2Id, "initialize");
    const listResp = await mcpRpc(baseUrl, hub, gen2Id, "tools/list");
    const tools = listResp.result?.tools ?? [];
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("nous_schedule_wakeup");
    const wakeupTool = (tools as Array<{ name: string; description?: string }>).find(
      (t) => t.name === "nous_schedule_wakeup",
    );
    expect(wakeupTool?.description).toContain("non-blocking");
    expect(wakeupTool?.description).toContain("client-native");

    const readyAfter = await fetch(
      `${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}/ready`,
      { headers: { authorization: `Bearer ${mcpToken}` } },
    );
    const readyAfterJson = (await readyAfter.json()) as {
      ok: boolean;
      initialized: boolean;
      toolsListed: boolean;
      initializedAt: number | null;
      toolsListedAt: number | null;
    };
    expect(readyAfterJson).toMatchObject({
      ok: true,
      initialized: true,
      toolsListed: true,
    });
    expect(typeof readyAfterJson.toolsListedAt).toBe("number");

    // Verify `?since=sinceTimestampMs` rejects stale readiness from t1 until a fresh handshake arrives at t3 >= sinceTimestampMs
    const sinceTimestampMs = (readyAfterJson.toolsListedAt ?? Date.now()) + 15;
    const readyStale = await fetch(
      `${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}/ready?since=${sinceTimestampMs}`,
      { headers: { authorization: `Bearer ${mcpToken}` } },
    );
    const readyStaleJson = (await readyStale.json()) as {
      ok: boolean;
      initialized: boolean;
      toolsListed: boolean;
      initializedAt: number | null;
      toolsListedAt: number | null;
    };
    expect(readyStaleJson).toMatchObject({
      ok: true,
      initialized: false,
      toolsListed: false,
      initializedAt: readyAfterJson.initializedAt,
      toolsListedAt: readyAfterJson.toolsListedAt,
    });

    await new Promise((r) => setTimeout(r, 25));
    await mcpRpc(baseUrl, hub, gen2Id, "initialize");
    await mcpRpc(baseUrl, hub, gen2Id, "tools/list");

    const readyFresh = await fetch(
      `${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}/ready?since=${sinceTimestampMs}`,
      { headers: { authorization: `Bearer ${mcpToken}` } },
    );
    const readyFreshJson = (await readyFresh.json()) as {
      ok: boolean;
      initialized: boolean;
      toolsListed: boolean;
      toolsListedAt: number | null;
    };
    expect(readyFreshJson).toMatchObject({
      ok: true,
      initialized: true,
      toolsListed: true,
    });
    expect(readyFreshJson.toolsListedAt!).toBeGreaterThanOrEqual(sinceTimestampMs);

    const callResp = await mcpRpc(baseUrl, hub, gen2Id, "tools/call", {
      name: "nous_schedule_wakeup",
      arguments: { delaySeconds: 120, prompt: "Verify post-rollover check" },
    });
    expect(callResp.result?.isError).toBe(false);
    const parsedOut = JSON.parse(callResp.result!.content![0]!.text) as {
      ok: boolean;
      wakeupId: string;
      targetSessionId: string;
    };
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.targetSessionId).toBe(gen2Id);

    // Ensure DELETE returns 204
    const delRes = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(gen2Id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    expect(delRes.status).toBe(204);
  });

  it("never tags nous_schedule_wakeup targetSessionId as delegatedSessionId on Hub turn ingestion", async () => {
    const { hub, bot } = await startHub();
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Wakeup session" });
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "wakeup-tag-1",
      sessionId: sess.id,
      userPrompt: "Schedule wakeup",
    });

    const ctxTurnLifecycle = (hub as unknown as { ctx: { services: { turnLifecycle: { enrichIncomingTurnEvent: Function } } } })
      .ctx.services.turnLifecycle;

    const startEvt = ctxTurnLifecycle.enrichIncomingTurnEvent(sess.id, {
      type: "tool_start",
      callId: "call_w_1",
      name: "nous_schedule_wakeup",
      input: { delaySeconds: 60, prompt: "Ping", targetSessionId: sess.id },
      toolCategory: "mcp",
    });
    const endEvt = ctxTurnLifecycle.enrichIncomingTurnEvent(sess.id, {
      type: "tool_end",
      callId: "call_w_1",
      output: JSON.stringify({
        ok: true,
        wakeupId: "cron_w_1",
        targetSessionId: sess.id,
        mode: "once",
      }),
      isError: false,
      durationMs: 12,
    });

    expect(startEvt.delegatedSessionId).toBeUndefined();
    expect(endEvt.delegatedSessionId).toBeUndefined();
    expect(endEvt.toolCategory).toBe("mcp");

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: startEvt,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: endEvt,
    });

    const events = hub.orchestrator.listSessionEvents(sess.id);
    const toolResult = events.find((e) => e.kind === "tool_result")!;
    expect((toolResult.payload as Record<string, unknown>).delegatedSessionId).toBeUndefined();
  });

  it("replays bounded 16 KiB live thinking snapshot & activeTurnStartedAt on /events and broadcasts session_metrics_updated without double-counting", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Live metrics & thinking" });

    // Connect UI WS client to observe session_metrics_updated
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(wsUrl);
    const wsFrames: Array<{ scope?: string; event?: { kind?: string; sessionId?: string; payload?: Record<string, unknown> } }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    cleanups.push(() => {
      ws.close();
    });
    ws.on("message", (raw) => {
      try {
        wsFrames.push(JSON.parse(raw.toString("utf-8")));
      } catch {
        // ignore
      }
    });

    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "live-snap-1",
      sessionId: sess.id,
      userPrompt: "Think deeply and run tools",
    });

    // Stream >16 KiB of thinking chunks to verify bounding + replay
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "thinking_delta", text: "Initial reasoning: " },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "thinking_delta", text: "X".repeat(20_000) },
    });

    // Fetch /events while running -> receives bounded liveThinking + exact activeTurnStartedAt
    const eventsRes = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/events`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(eventsRes.status).toBe(200);
    const eventsJson = (await eventsRes.json()) as {
      liveThinking?: string;
      activeTurnStartedAt?: number;
      session?: { activeTurnStartedAt?: number; totalInputTokens: number };
      events: Array<{ kind: string; createdAt: number }>;
    };
    expect(eventsJson.liveThinking).toBeDefined();
    expect(eventsJson.liveThinking!.startsWith("Initial reasoning: ")).toBe(true);
    expect(Buffer.byteLength(eventsJson.liveThinking!, "utf-8")).toBeLessThanOrEqual(16 * 1024);
    const userMsgEvt = eventsJson.events.find((e) => e.kind === "user_msg")!;
    expect(eventsJson.activeTurnStartedAt).toBe(userMsgEvt.createdAt);
    expect(eventsJson.session?.activeTurnStartedAt).toBe(userMsgEvt.createdAt);

    // Trigger live step_usage + 5 tool steps to flush to SQLite & emit session_metrics_updated
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "step_usage",
        inputTokens: 32_000,
        cachedTokens: 20_000,
        uncachedInputTokens: 12_000,
        outputTokens: 800,
        currentContextTokens: 32_800,
        stepIndex: 1,
      },
    });
    for (let i = 1; i <= 5; i++) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: { type: "tool_start", callId: `m_${i}`, name: "read_file", input: {} },
      });
    }

    // Wait briefly for WS frame delivery
    await new Promise((r) => setTimeout(r, 40));
    const metricsFrame = wsFrames.find(
      (f) => f.scope === "durable" && f.event?.kind === "session_metrics_updated" && f.event.sessionId === sess.id,
    );
    expect(metricsFrame).toBeDefined();
    expect(metricsFrame!.event!.payload?.totalInputTokens).toBe(32_000);
    expect(metricsFrame!.event!.payload?.peakContextTokens).toBe(32_800);

    // GET /api/v1/sessions/:id MUST NOT double-count flushed tokens!
    const sessRes = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const sessJson = (await sessRes.json()) as { session: { totalInputTokens: number; peakContextTokens: number } };
    expect(sessJson.session.totalInputTokens).toBe(32_000);
    expect(sessJson.session.peakContextTokens).toBe(32_800);

    // Complete turn -> thinking snapshot cleared, final usage reconciled with zero double-counting
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "usage", inputTokens: 40_000, cachedTokens: 25_000, outputTokens: 1_200, peakContextTokens: 35_000 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "All done" },
    });

    const afterDoneEvents = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/events`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as {
      liveThinking?: string;
      activeTurnStartedAt?: number;
      session: { totalInputTokens: number };
    };
    expect(afterDoneEvents.liveThinking).toBeUndefined();
    expect(afterDoneEvents.activeTurnStartedAt).toBeUndefined();
    expect(afterDoneEvents.session.totalInputTokens).toBe(40_000);
  });
});
