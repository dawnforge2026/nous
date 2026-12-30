import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { NodeCapabilities } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import { lintDecisionCardQuality } from "./mcp/channel-schedule-decision.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Wave A3: Derived Session State, Scoped Wakeups, Archive Leak-Guard, Decision Quality & Title Refresh", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue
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
    const dir = makeTempDir("nous-wave-a3");
    const token = "wave-a3-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    return { hub, baseUrl: started.baseUrl, wsNodeUrl: started.wsNodeUrl, dir, token };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    capabilities?: Partial<NodeCapabilities>;
  }) {
    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Mock node connect timeout")), 5_000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                allowedRoots: opts.allowedRoots,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                  ...(opts.capabilities ?? {}),
                },
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timeout);
          resolve();
          return;
        }
        if (msg.id !== undefined && typeof msg.method === "string") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
    const sessionToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = json.result?.content?.[0]?.text ?? "";
    let data: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // plain text
    }
    return { isError: Boolean(json.result?.isError), text, data };
  }

  it("defaults nous_schedule_wakeup to autoDelete: true, splits GET /api/v1/cron by scheduleMode & rollover chain, and claims manual runs once", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    await connectMockNode({ wsUrl: wsNodeUrl, nodeId: "node-a3", allowedRoots: [dir] });

    const bot = hub.orchestrator.createBot({
      name: "cron-bot",
      defaultNodeId: "node-a3",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Create 1 recurring cron job
    const recurring = hub.orchestrator.createCronJob({
      name: "Daily Digest",
      scheduleMode: "recurring",
      cronExpr: "0 9 * * *",
      botId: bot.id,
      prompt: "Summarize daily status",
    });

    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Long Task" });

    // Schedule one-shot wakeup without passing autoDelete -> MUST default to autoDelete: true
    const wkpRes = await callMcpTool(baseUrl, hub, sess.id, "nous_schedule_wakeup", {
      delaySeconds: 120,
      title: "Check deploy",
      prompt: "Verify rollout metrics",
    });
    expect(wkpRes.isError).toBe(false);
    expect(wkpRes.data?.autoDelete).toBe(true);
    const wkpId = String(wkpRes.data?.wakeupId);
    expect(hub.orchestrator.getCronJob(wkpId)?.autoDelete).toBe(true);

    // Bootstrap & session endpoints expose derivedState = waiting_wakeup
    const detailJson = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${sess.id}`, { headers: authHeaders })
    ).json()) as { session: { derivedState: string; pendingWakeupsCount: number; nextWakeupAt: number } };
    expect(detailJson.session.derivedState).toBe("waiting_wakeup");
    expect(detailJson.session.pendingWakeupsCount).toBe(1);
    expect(detailJson.session.nextWakeupAt).toBeGreaterThan(Date.now());

    // GET /api/v1/cron?scheduleMode=recurring excludes one-shot wakeups
    const recurringList = (await (
      await fetch(`${baseUrl}/api/v1/cron?scheduleMode=recurring`, { headers: authHeaders })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(recurringList.jobs.map((j) => j.id)).toEqual([recurring.id]);

    // GET /api/v1/cron?scheduleMode=once returns active one-shot wakeups only
    const onceList = (await (
      await fetch(`${baseUrl}/api/v1/cron?scheduleMode=once`, { headers: authHeaders })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(onceList.jobs.map((j) => j.id)).toEqual([wkpId]);

    // Rollover sess -> sess2 and verify ?sessionId=sess2&includeRolloverChain=true finds wkpId
    hub.coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(sess.id);
    const rolledTurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "a3-rollover-1",
      sessionId: sess.id,
      userPrompt: "Continue after rollover",
    });
    const sess2Id = rolledTurn.sessionId;
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess2Id,
      runId: rolledTurn.runId,
      generation: rolledTurn.generation,
      event: { type: "done", finalText: "Waiting." },
    });

    const chainWakeups = (await (
      await fetch(
        `${baseUrl}/api/v1/cron?sessionId=${encodeURIComponent(sess2Id)}&includeRolloverChain=true`,
        { headers: authHeaders },
      )
    ).json()) as { jobs: Array<{ id: string }> };
    expect(chainWakeups.jobs.map((j) => j.id)).toEqual([wkpId]);

    // Trigger now via POST /api/v1/cron/:id/run -> lands in sess2, deletes autoDelete row, and never double-fires on tick!
    const manualRunRes = await fetch(`${baseUrl}/api/v1/cron/${encodeURIComponent(wkpId)}/run`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(manualRunRes.status).toBe(200);
    const manualRunJson = (await manualRunRes.json()) as {
      ok: boolean;
      deleted?: boolean;
      sessionId?: string;
    };
    expect(manualRunJson.ok).toBe(true);
    expect(manualRunJson.deleted).toBe(true);
    expect(manualRunJson.sessionId).toBe(sess2Id);
    expect(hub.orchestrator.getCronJob(wkpId)).toBeNull();

    // Audit event preserved in sess2's session_events
    const events = hub.orchestrator.listSessionEvents(sess2Id, 50);
    expect(
      events.some(
        (e) =>
          e.kind === "user_msg" &&
          String((e.payload as { text?: string }).text ?? "").includes(`[SCHEDULED_WAKEUP id=${wkpId}`),
      ),
    ).toBe(true);

    // Subsequent tick at/after runAt must NOT fire again
    expect(await hub.cron.tick(new Date(Date.now() + 300_000))).toEqual([]);
  });

  it("reports Archive Leak-Guard counts on Workstream and Session previews and cancels pending wakeups on archive", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    await connectMockNode({ wsUrl: wsNodeUrl, nodeId: "node-a3-ws", allowedRoots: [dir] });
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const bot = hub.orchestrator.createBot({
      name: "ws-bot",
      defaultNodeId: "node-a3-ws",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
    });
    const ws = hub.orchestrator.createWorkstream({ title: "Payment Rewrite" });
    const parentSess = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "Coordinator",
    });
    const childSess = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: parentSess.id,
      workstreamId: ws.id,
      title: "Child Worker",
    });

    // Active delegation child running
    hub.orchestrator.submitTurn({
      callerId: "delegate",
      requestId: "a3-del-1",
      sessionId: childSess.id,
      userPrompt: "Run benchmark",
    });
    // Pending wakeup on parent
    const wakeup = hub.orchestrator.createCronJob({
      name: "Recheck benchmark",
      scheduleMode: "once",
      runAt: Date.now() + 300_000,
      sessionId: parentSess.id,
      botId: bot.id,
      prompt: "Check benchmark results",
    });
    // Pending decision on parent
    hub.orchestrator.createDecisionRequest({
      sessionId: parentSess.id,
      botId: bot.id,
      title: "Rollout Gate",
      question: "Approve canary rollout?",
      options: [{ label: "Yes" }, { label: "No" }],
    });

    // 1. Session archive-preview
    const sessPreviewRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/archive-preview`,
      { headers: authHeaders },
    );
    expect(sessPreviewRes.status).toBe(200);
    const sessPreview = (await sessPreviewRes.json()) as {
      pendingWakeupsCount: number;
      pendingDecisionsCount: number;
      activeDelegationsCount: number;
      hasRisks: boolean;
    };
    expect(sessPreview.pendingWakeupsCount).toBe(1);
    expect(sessPreview.pendingDecisionsCount).toBe(1);
    expect(sessPreview.activeDelegationsCount).toBe(1);
    expect(sessPreview.hasRisks).toBe(true);

    // 2. Workstream archive-preview
    const wsPreviewRes = await fetch(
      `${baseUrl}/api/v1/workstreams/${encodeURIComponent(ws.id)}/archive-preview`,
      { headers: authHeaders },
    );
    expect(wsPreviewRes.status).toBe(200);
    const wsPreview = (await wsPreviewRes.json()) as {
      pendingWakeupsCount: number;
      pendingDecisionsCount: number;
      activeDelegationsCount: number;
    };
    expect(wsPreview.pendingWakeupsCount).toBe(1);
    expect(wsPreview.pendingDecisionsCount).toBe(1);
    expect(wsPreview.activeDelegationsCount).toBe(1);

    // 3. Archive workstream with cancelPendingWakeups: true cancels the pending wakeup
    const archiveRes = await fetch(
      `${baseUrl}/api/v1/workstreams/${encodeURIComponent(ws.id)}/archive`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ closeSessions: true, cancelPendingWakeups: true }),
      },
    );
    expect(archiveRes.status).toBe(200);
    const archiveJson = (await archiveRes.json()) as { cancelledWakeupsCount: number };
    expect(archiveJson.cancelledWakeupsCount).toBe(1);
    expect(hub.orchestrator.getCronJob(wakeup.id)?.enabled).toBe(false);
  });

  it("enforces nous_ask_decision quality lint warnings, hard rejects prose-only empty options, and supports POST /refresh-title", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    await connectMockNode({ wsUrl: wsNodeUrl, nodeId: "node-a3-dec", allowedRoots: [dir] });
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const bot = hub.orchestrator.createBot({
      name: "dec-bot",
      defaultNodeId: "node-a3-dec",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Pure quality lint checks (> 500 chars, raw IDs/UUIDs/40-char git SHAs, prose-only numbered choices)
    const longLint = lintDecisionCardQuality({
      title: "Check sess_1234567890ab",
      question: `1. Option A\n2. Option B\n${"x".repeat(520)}`,
      options: [],
      allowCustomText: false,
    });
    expect(longLint.hardErrors.length).toBeGreaterThanOrEqual(2);
    expect(longLint.warnings.some((w) => w.includes("> 500"))).toBe(true);
    expect(longLint.warnings.some((w) => w.includes("sess_1234567890ab"))).toBe(true);

    // 1. MCP hard rejection for prose-only numbered choices with 0 structured options
    const badProseRes = await callMcpTool(baseUrl, hub, sess.id, "nous_ask_decision", {
      title: "Pick strategy",
      question: "Choose one: 1. Fast deploy 2. Safe canary",
      options: [],
      allowCustomText: false,
    });
    expect(badProseRes.isError).toBe(true);
    expect(badProseRes.text).toContain("structured");

    // 2. Non-breaking qualityWarnings returned when title/question leaks internal IDs or 40-char git SHA
    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const warnRes = await callMcpTool(baseUrl, hub, sess.id, "nous_ask_decision", {
      title: `Confirm merge of ${sha40}`,
      question: `Should we resume dec_abc123456789 for session ${sess.id}?`,
      options: [{ label: "Proceed" }, { label: "Wait" }],
    });
    expect(warnRes.isError).toBe(false);
    expect(warnRes.data?.ok).toBe(true);
    const warnings = warnRes.data?.qualityWarnings as string[];
    expect(Array.isArray(warnings)).toBe(true);
    expect(warnings.some((w) => w.includes(sha40) || w.includes("raw internal IDs"))).toBe(true);

    // 3. POST /api/v1/sessions/:id/refresh-title refreshes title from active plan goal
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "a3-refresh-title-1",
      sessionId: sess.id,
      userPrompt: "https://example.com/pr/1",
    });
    hub.orchestrator.updateSession(sess.id, { title: "Temporary Manual Name" });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "plan_update",
        entries: [
          { content: "Ship Scoped Wakeups Inspector", status: "in_progress", priority: "high" },
          { content: "Verify 3-OS compatibility", status: "pending", priority: "medium" },
        ],
      },
    });
    // Still manually locked
    expect(hub.orchestrator.getSession(sess.id)?.title).toBe("Temporary Manual Name");

    // User clicks "按当前目标更新标题"
    const refreshRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/refresh-title`,
      { method: "POST", headers: authHeaders },
    );
    expect(refreshRes.status).toBe(200);
    const refreshJson = (await refreshRes.json()) as { updated: boolean; title: string };
    expect(refreshJson.updated).toBe(true);
    expect(refreshJson.title).toBe("Ship Scoped Wakeups Inspector");
  });

  it("DELETE /api/v1/sessions/:id/plan clears latestPlan idempotently, returns 404 for unknown sessions, and broadcasts plan_update + session_updated over /ws/ui", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    const authHeaders = { Authorization: `Bearer ${token}` };

    await connectMockNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-clear-plan",
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "clear-plan-bot",
      defaultNodeId: "node-clear-plan",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      homeDir: dir,
    });

    // 404 on unknown session
    const missingRes = await fetch(`${baseUrl}/api/v1/sessions/sess_does_not_exist/plan`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(missingRes.status).toBe(404);

    // Seed session with an active unfinished plan
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Plan Clear E2E" });
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "clear-plan-hub-1",
      sessionId: sess.id,
      userPrompt: "Create checklist",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "plan_update",
        planId: "plan-hub-clear",
        entries: [
          { content: "Step 1", status: "completed", priority: "high" },
          { content: "Step 2", status: "in_progress", priority: "high" },
        ],
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "Done" },
    });
    expect(hub.orchestrator.getSession(sess.id)?.latestPlan?.entries).toHaveLength(2);

    // Connect /ws/ui listener (attach message listener BEFORE awaiting open!)
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const uiWs = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        uiWs.terminate();
      } catch {
        // ignore
      }
    });
    const receivedFrames: Array<{
      scope?: string;
      event?: { kind?: string; sessionId?: string; payload?: Record<string, unknown> };
    }> = [];
    uiWs.on("message", (raw) => {
      try {
        receivedFrames.push(JSON.parse(raw.toString("utf-8")) as (typeof receivedFrames)[number]);
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("/ws/ui connect timeout")), 5_000);
      uiWs.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      uiWs.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // First DELETE clears latestPlan and broadcasts durable plan_update + session_updated
    const delRes1 = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/plan`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delRes1.status).toBe(200);
    const delJson1 = (await delRes1.json()) as {
      ok: boolean;
      sessionId: string;
      cleared: boolean;
      session: { id: string; latestPlan: unknown };
    };
    expect(delJson1.ok).toBe(true);
    expect(delJson1.sessionId).toBe(sess.id);
    expect(delJson1.cleared).toBe(true);
    expect(delJson1.session.latestPlan).toBeNull();

    // Wait briefly for WS frames to arrive
    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      !(
        receivedFrames.some(
          (f) => f.scope === "durable" && f.event?.kind === "plan_update" && f.event.sessionId === sess.id,
        ) &&
        receivedFrames.some(
          (f) =>
            f.scope === "durable" && f.event?.kind === "session_updated" && f.event.sessionId === sess.id,
        )
      )
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const planUpdateFrame = receivedFrames.find(
      (f) => f.scope === "durable" && f.event?.kind === "plan_update" && f.event.sessionId === sess.id,
    );
    expect(planUpdateFrame).toBeDefined();
    expect(planUpdateFrame?.event?.payload).toMatchObject({
      type: "plan_update",
      entries: [],
      removed: true,
      source: "system",
      snapshot: null,
    });

    const sessionUpdatedFrame = receivedFrames.find(
      (f) =>
        f.scope === "durable" && f.event?.kind === "session_updated" && f.event.sessionId === sess.id,
    );
    expect(sessionUpdatedFrame).toBeDefined();
    expect(sessionUpdatedFrame?.event?.payload).toMatchObject({
      action: "plan_cleared",
      sessionId: sess.id,
      latestPlan: null,
    });

    // Second DELETE is idempotent
    const delRes2 = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/plan`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delRes2.status).toBe(200);
    const delJson2 = (await delRes2.json()) as {
      ok: boolean;
      sessionId: string;
      cleared: boolean;
      session: { id: string; latestPlan: unknown };
    };
    expect(delJson2.ok).toBe(true);
    expect(delJson2.cleared).toBe(false);
    expect(delJson2.session.latestPlan).toBeNull();

    // GET session confirms persisted null
    const getRes = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
      headers: authHeaders,
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { session: { latestPlan: unknown } };
    expect(getJson.session.latestPlan).toBeNull();
  });
});
