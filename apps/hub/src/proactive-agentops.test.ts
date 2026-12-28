import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

function authHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Proactive AgentOps Hub E2E (Anomalies, USD Budgets, Export, Batch Control, Auto-Distill & Diagnostics)", () => {
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0).reverse()) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0).reverse()) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  async function createTestHub(opts: {
    anomalyScanIntervalMs?: number;
    pushFetch?: typeof fetch;
    knowledgeDir?: string;
    externalSkillDirs?: string[];
  } = {}) {
    const apiToken = "nous_test_proactive_ops_token";
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken,
      networkBoundary: "lan_with_relay",
      anomalyScanIntervalMs: opts.anomalyScanIntervalMs ?? 0,
      pushFetch: opts.pushFetch,
      knowledgeDir: opts.knowledgeDir,
      externalSkillDirs: opts.externalSkillDirs,
      outboxPollMs: 25,
    });
    hubs.push(hub);
    const started = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-node-1",
      capabilities: { acpProviders: ["claude-acp"], agentBrowser: false, herdrCore: false, osSandbox: "none", cow: "none" },
      allowedRoots: ["/tmp"],
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-main",
      name: "Maintainer",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/maintainer",
      permissionPolicy: "L1",
    });

    const l0Bot = hub.orchestrator.createBot({
      id: "bot-readonly",
      name: "Viewer",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/viewer",
      permissionPolicy: "L0",
    });

    const workerBot = hub.orchestrator.createBot({
      id: "bot-worker",
      name: "Worker",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/worker",
      permissionPolicy: "L1",
    });

    return { hub, baseUrl: started.baseUrl, apiToken, bot, l0Bot, workerBot };
  }

  it("1. Proactive background anomaly sweep detects critical TOOL_ERROR_LOOP and dispatches deduped observer hook + anomaly_critical mobile push", async () => {
    const pushedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockPushFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      pushedRequests.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { hub, bot } = await createTestHub({
      anomalyScanIntervalMs: 80,
      pushFetch: mockPushFetch,
    });

    // Register paired mobile device subscribed to `anomaly_critical`
    const kp = generateKeyPairSync("ed25519");
    const pubPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
    const fp = createHash("sha256").update(pubPem).digest("hex");
    const dev = hub.orchestrator.registerClientDevice({
      label: "Owner iPhone",
      platform: "ios",
      publicKeyPem: pubPem,
      fingerprint: fp,
      tokenHash: createHash("sha256").update("dev_tok_1").digest("hex"),
      scopes: ["full"],
    });
    hub.orchestrator.upsertDevicePushChannel(dev.deviceId, {
      provider: "webhook",
      endpointUrl: "https://push.example.test/hook",
      events: ["anomaly_critical"],
      enabled: true,
    });

    // Register local observer hook for `anomaly_detected`
    const observedAnomalies: Array<Record<string, unknown>> = [];
    hub.hooks.registerHook(
      {
        id: "obs-anomaly-alert",
        kind: "observer",
        events: ["anomaly_detected"],
      },
      {
        localObserver: (ctx) => {
          observedAnomalies.push(ctx.payload ?? {});
        },
      },
    );

    const durableAnomalies: unknown[] = [];
    hub.eventBus.onDurable((evt) => {
      if (evt.kind === "anomaly_detected") durableAnomalies.push(evt.payload);
    });

    // Seed 5 consecutive tool errors for the same tool => triggers critical TOOL_ERROR_LOOP
    const fakeLoopSecret = ["sk", "-", "1234567890abcdef1234567890abcdef"].join("");
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Looping Task" });
    const now = Date.now();
    for (let i = 1; i <= 5; i += 1) {
      const callId = `call_${i}`;
      hub.coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
           VALUES (?, ?, 1, 1, 'tool_call', ?, ?)`,
        )
        .run(
          `ev_tc_${i}`,
          sess.id,
          JSON.stringify({ callId, name: "run_command", input: { cmd: "pnpm test" } }),
          now - (6 - i) * 1000,
        );
      hub.coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
           VALUES (?, ?, 1, 1, 'tool_result', ?, 120, ?)`,
        )
        .run(
          `ev_tr_${i}`,
          sess.id,
          JSON.stringify({
            callId,
            output: `Error: ENOENT token=${fakeLoopSecret}`,
            isError: true,
            durationMs: 120,
          }),
          now - (6 - i) * 1000 + 50,
        );
    }

    // Wait for background sweep to fire
    await waitFor(() => observedAnomalies.length >= 1 && pushedRequests.length >= 1, 3000);
    await hub.hooks.flushObservers();

    // Let 2 more sweep intervals pass to prove deduplication (no repeat spam!)
    await new Promise((r) => setTimeout(r, 220));
    await hub.hooks.flushObservers();

    expect(durableAnomalies).toHaveLength(1);
    expect(observedAnomalies).toHaveLength(1);
    expect(observedAnomalies[0]?.kind).toBe("TOOL_ERROR_LOOP");
    expect(observedAnomalies[0]?.severity).toBe("critical");
    expect(pushedRequests).toHaveLength(1);
    expect(pushedRequests[0]?.body.event).toBe("anomaly_critical");
    expect(JSON.stringify(pushedRequests[0]?.body)).not.toContain(fakeLoopSecret);
  });

  it("2. USD Cost Budgets enforce soft warning alerts, 429 BUDGET_LIMIT_EXCEEDED hard block, and accurate /budgets/status", async () => {
    const { hub, baseUrl, apiToken, bot } = await createTestHub();
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Budget Session" });

    // Record usage: 1,000,000 uncached input ($3) + 200,000 output ($3) = $6.00
    const now = Date.now();
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES ('ev_u1', ?, 1, 1, 'usage', ?, ?)`,
      )
      .run(sess.id, JSON.stringify({ inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 200_000 }), now);
    hub.coreDb.db
      .prepare("UPDATE sessions SET total_input_tokens = 1000000, total_output_tokens = 200000, updated_at = ? WHERE id = ?")
      .run(now, sess.id);

    const budgetHookPayloads: Array<Record<string, unknown>> = [];
    hub.hooks.registerHook(
      {
        id: "obs-budget-threshold",
        kind: "observer",
        events: ["budget_threshold_reached"],
      },
      {
        localObserver: (ctx) => {
          budgetHookPayloads.push(ctx.payload ?? {});
        },
      },
    );

    // Create global daily budget: soft $5, hard $10, action: warn
    const createRes = await fetch(`${baseUrl}/api/v1/budgets`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({
        scopeType: "global",
        window: "daily",
        softWarnUsd: 5,
        hardLimitUsd: 10,
        action: "warn",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { budget: { id: string } };

    // Verify /api/v1/budgets/status matches $6.00 spend
    const statusRes = await fetch(`${baseUrl}/api/v1/budgets/status`, {
      headers: authHeaders(apiToken),
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      totalDailySpendUsd: number;
      budgets: Array<{ id: string; currentSpendUsd: number; softWarnReached: boolean; hardLimitReached: boolean }>;
    };
    expect(statusJson.totalDailySpendUsd).toBe(6);
    expect(statusJson.budgets[0]?.currentSpendUsd).toBe(6);
    expect(statusJson.budgets[0]?.softWarnReached).toBe(true);
    expect(statusJson.budgets[0]?.hardLimitReached).toBe(false);

    // Submitting a turn crosses softWarnUsd -> succeeds (202) and fires observer hook once
    const turn1Res = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ userPrompt: "Proceed under soft warn", cwd: "/tmp" }),
    });
    expect(turn1Res.status).toBe(202);
    const turn1Body = (await turn1Res.json()) as { sessionId: string };
    const activeSessId = turn1Body.sessionId || sess.id;
    await hub.hooks.flushObservers();
    expect(budgetHookPayloads).toHaveLength(1);
    expect(budgetHookPayloads[0]?.level).toBe("soft");

    // Reset active session to idle and tighten budget to hardLimitUsd: 5 with action: "block"
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(activeSessId);
    hub.coreDb.db.prepare("UPDATE jobs SET state = 'succeeded' WHERE session_id = ?").run(activeSessId);

    const patchRes = await fetch(`${baseUrl}/api/v1/budgets/${created.budget.id}`, {
      method: "PATCH",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ softWarnUsd: 3, hardLimitUsd: 5, action: "block" }),
    });
    expect(patchRes.status).toBe(200);

    // Next turn MUST be rejected with 429 BUDGET_LIMIT_EXCEEDED
    const blockedRes = await fetch(`${baseUrl}/api/v1/sessions/${activeSessId}/turns`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ userPrompt: "Should be blocked", cwd: "/tmp" }),
    });
    expect(blockedRes.status).toBe(429);
    const blockedBody = (await blockedRes.json()) as { error: string; budget?: { currentSpendUsd: number; hardLimitUsd: number } };
    expect(blockedBody.error).toBe("BUDGET_LIMIT_EXCEEDED");
    expect(blockedBody.budget?.currentSpendUsd).toBe(6);
    expect(blockedBody.budget?.hardLimitUsd).toBe(5);
  });

  it("3. Session Export produces secret-redacted markdown, jsonl, and trace_bundle across a 2-generation rollover chain", async () => {
    const { hub, baseUrl, apiToken, bot } = await createTestHub();

    const secretApiKey = ["sk", "-ant-api03-", "SYNTHETICTESTKEYVALUE99999999999999999"].join("");
    const secretGhToken = ["ghp", "_", "1234567890abcdefghijklmnopqrstuvwxyzABCD"].join("");

    const gen1 = hub.orchestrator.createSession({
      botId: bot.id,
      title: `Audit Session ${secretGhToken}`,
      branchName: "feat/export-test",
    });

    const now = Date.now();
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES
           ('ev_g1_u', ?, 1, 1, 'user_msg', ?, ?),
           ('ev_g1_tc', ?, 1, 1, 'tool_call', ?, ?),
           ('ev_g1_tr', ?, 1, 1, 'tool_result', ?, ?),
           ('ev_g1_a', ?, 1, 1, 'assistant_final', ?, ?),
           ('ev_g1_cp', ?, 1, 1, 'checkpoint', ?, ?)`,
      )
      .run(
        gen1.id, JSON.stringify({ text: `Use token ${secretApiKey}` }), now - 5000,
        gen1.id, JSON.stringify({ callId: "c1", name: "run_command", input: { env: `GITHUB_TOKEN=${secretGhToken}` } }), now - 4500,
        gen1.id, JSON.stringify({ callId: "c1", output: `Authorization: Bearer ${secretApiKey}`, isError: false, durationMs: 42 }), now - 4000,
        gen1.id, JSON.stringify({ finalText: `Completed gen1 with ${secretGhToken}` }), now - 3500,
        gen1.id, JSON.stringify({ turnIndex: 1, refName: "refs/nous/cp/1", commitOid: "abcdef1234567", filesChanged: 2 }), now - 3000,
      );

    // Create gen2 rollover successor linked to gen1
    const gen2 = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Audit Session Gen2",
      branchName: "feat/export-test",
    });
    hub.coreDb.db
      .prepare("UPDATE sessions SET rolled_over_to = ?, status = 'closed', turn_count = 1, total_input_tokens = 100000, total_output_tokens = 10000 WHERE id = ?")
      .run(gen2.id, gen1.id);
    hub.coreDb.db
      .prepare(
        `UPDATE sessions
         SET edge_kind = 'rollover', logical_lane_id = ?, parent_session_id = ?, root_session_id = ?,
             continuity_brief = ?, turn_count = 1, total_input_tokens = 50000, total_output_tokens = 5000
         WHERE id = ?`,
      )
      .run(gen1.id, gen1.id, gen1.id, `Handoff note with ${secretApiKey}`, gen2.id);
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES ('ev_g2_a', ?, 1, 1, 'assistant_final', ?, ?)`,
      )
      .run(gen2.id, JSON.stringify({ finalText: "Gen2 final summary ready." }), now - 1000);

    // 1. Markdown export (full rollover chain)
    const mdRes = await fetch(
      `${baseUrl}/api/v1/sessions/${gen2.id}/export?format=markdown&includeRolloverChain=true`,
      { headers: authHeaders(apiToken) },
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-disposition")).toContain(`nous-session-${gen2.id}.md`);
    const mdText = await mdRes.text();
    expect(mdText).toContain("## Generation 1");
    expect(mdText).toContain("## Generation 2");
    expect(mdText).toContain("### Continuity Brief");
    expect(mdText).toContain("Gen2 final summary ready.");
    expect(mdText).toContain("[REDACTED_SECRET]");
    expect(mdText).not.toContain(secretApiKey);
    expect(mdText).not.toContain(secretGhToken);

    // 2. JSONL export
    const jsonlRes = await fetch(
      `${baseUrl}/api/v1/sessions/${gen2.id}/export?format=jsonl&includeRolloverChain=true`,
      { headers: authHeaders(apiToken) },
    );
    expect(jsonlRes.status).toBe(200);
    expect(jsonlRes.headers.get("content-disposition")).toContain(`nous-session-${gen2.id}.jsonl`);
    const jsonlText = await jsonlRes.text();
    expect(jsonlText).not.toContain(secretApiKey);
    expect(jsonlText).not.toContain(secretGhToken);
    const parsedLines = jsonlText.trim().split("\n").map((l) => JSON.parse(l) as { sessionId: string; kind: string });
    expect(parsedLines.some((e) => e.sessionId === gen1.id && e.kind === "checkpoint")).toBe(true);
    expect(parsedLines.some((e) => e.sessionId === gen2.id && e.kind === "assistant_final")).toBe(true);

    // 3. Trace bundle export
    const bundleRes = await fetch(
      `${baseUrl}/api/v1/sessions/${gen2.id}/export?format=trace_bundle&includeRolloverChain=true`,
      { headers: authHeaders(apiToken) },
    );
    expect(bundleRes.status).toBe(200);
    const bundleRaw = await bundleRes.text();
    expect(bundleRaw).not.toContain(secretApiKey);
    expect(bundleRaw).not.toContain(secretGhToken);
    const bundle = JSON.parse(bundleRaw) as {
      sessions: Array<{ sessionId: string }>;
      checkpoints: unknown[];
      estimatedCostUsd: number;
    };
    expect(bundle.sessions).toHaveLength(2);
    expect(bundle.checkpoints).toHaveLength(1);
    expect(bundle.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("4. Delegation Batch Observability tracks 0/3 -> 1/3 -> 2/3, Flush wakes parent with structured Meta in [CHILD_REPORT], and Cancel cancels pending children only", async () => {
    const { hub, baseUrl, apiToken, bot, workerBot } = await createTestHub();

    const ws = hub.orchestrator.createWorkstream({ title: "Parallel Track Sprint" });
    const parent = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "Coordinator Parent",
    });

    const makeChild = (title: string, branchName: string) => {
      const s = hub.orchestrator.createSession({
        botId: workerBot.id,
        parentSessionId: parent.id,
        workstreamId: ws.id,
        title,
        branchName,
      });
      // Mark as running with an active job
      hub.coreDb.db.prepare("UPDATE sessions SET status = 'running', total_input_tokens = 4000, total_output_tokens = 1000 WHERE id = ?").run(s.id);
      hub.coreDb.db
        .prepare(
          `INSERT INTO jobs (id, run_id, session_id, node_id, generation, permission_level, state, last_activity_at, created_at)
           VALUES (?, ?, ?, 'node-1', 1, 'L1', 'running', ?, ?)`,
        )
        .run(`job_${s.id}`, `run_${s.id}`, s.id, Date.now(), Date.now() - 2500);
      return s;
    };

    const c1 = makeChild("Track A", "feat/track-a");
    const c2 = makeChild("Track B", "feat/track-b");
    const c3 = makeChild("Track C", "feat/track-c");

    // Seed structured metadata on c1: checkpoint, artifact, workstream doc
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES ('ev_c1_cp', ?, 1, 1, 'checkpoint', ?, ?)`,
      )
      .run(c1.id, JSON.stringify({ turnIndex: 1, refName: "refs/nous/cp/c1", commitOid: "deadbeef1234", filesChanged: 4 }), Date.now());
    hub.coreDb.db
      .prepare(
        `INSERT INTO artifacts (id, session_id, mime_type, byte_size, sha256, storage_path, created_at)
         VALUES ('art_c1_report', ?, 'text/plain', 128, ?, '/tmp/a', ?)`,
      )
      .run(c1.id, "0".repeat(64), Date.now());
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "track-a-spec", {
      title: "Track A Spec",
      contentMd: "# Track A\nSpec details here.",
      authorBotId: workerBot.id,
    });

    const batch = hub.orchestrator.createDelegationBatch({
      parentSessionId: parent.id,
      workstreamId: ws.id,
      wakePolicy: "wait_all",
      expectedSessions: [c1.id, c2.id, c3.id],
    });

    // Check 0/3 via session & workstream endpoints
    const getBatches = async () => {
      const res = await fetch(`${baseUrl}/api/v1/sessions/${parent.id}/delegation-batches`, {
        headers: authHeaders(apiToken),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { batches: Array<{ id: string; completedCount: number; expectedCount: number; status: string }> }).batches;
    };

    expect((await getBatches())[0]).toMatchObject({ id: batch.id, completedCount: 0, expectedCount: 3, status: "open" });

    // Complete c1 -> 1/3 (parent stays idle, not woken yet)
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(c1.id);
    hub.coreDb.db.prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE session_id = ?").run(Date.now(), c1.id);
    hub.eventBus.emitDurable({
      seq: 1,
      eventId: "ev_c1_done",
      sessionId: c1.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Track A finished cleanly." },
      createdAt: Date.now(),
    });
    expect((await getBatches())[0]).toMatchObject({ completedCount: 1, expectedCount: 3, status: "open" });

    // Complete c2 -> 2/3 (parent still waiting on c3)
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(c2.id);
    hub.coreDb.db.prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE session_id = ?").run(Date.now(), c2.id);
    hub.eventBus.emitDurable({
      seq: 2,
      eventId: "ev_c2_done",
      sessionId: c2.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Track B finished cleanly." },
      createdAt: Date.now(),
    });
    expect((await getBatches())[0]).toMatchObject({ completedCount: 2, expectedCount: 3, status: "open" });
    expect(hub.orchestrator.getSession(parent.id)?.status).toBe("idle");

    // Verify workstream endpoint also returns 2/3
    const wsBatchesRes = await fetch(`${baseUrl}/api/v1/workstreams/${ws.id}/delegation-batches`, {
      headers: authHeaders(apiToken),
    });
    expect(wsBatchesRes.status).toBe(200);
    const wsBatches = ((await wsBatchesRes.json()) as { batches: Array<{ completedCount: number }> }).batches;
    expect(wsBatches[0]?.completedCount).toBe(2);

    // Owner Override: POST /flush wakes parent immediately with structured Meta in [CHILD_REPORT]
    const flushRes = await fetch(`${baseUrl}/api/v1/delegation-batches/${batch.id}/flush`, {
      method: "POST",
      headers: authHeaders(apiToken),
    });
    expect(flushRes.status).toBe(200);
    const flushBody = (await flushRes.json()) as { ok: true; woken: boolean; remainingSessions: string[] };
    expect(flushBody.woken).toBe(true);
    expect(flushBody.remainingSessions).toEqual([c3.id]);

    const parentEvents = hub.orchestrator.listSessionEvents(parent.id);
    const childReportEvt = parentEvents.find((e) => e.kind === "child_report");
    expect(childReportEvt).toBeDefined();
    const promptText = String((childReportEvt?.payload as { text?: string })?.text ?? "");
    expect(promptText).toContain("[BATCH_OVERRIDE");
    expect(promptText).toContain("branch=feat/track-a");
    expect(promptText).toContain("checkpoint=deadbeef1234 (4 files)");
    expect(promptText).toContain("artifacts=art_c1_report");
    expect(promptText).toContain("docs=track-a-spec");
    expect(promptText).toContain("Track A finished cleanly.");
    expect(promptText).toContain("Track B finished cleanly.");

    // Owner Override: Create second 2-child batch where 1 is complete and 1 is running -> Cancel cancels pending child ONLY
    const d1 = makeChild("Done Child", "feat/done-child");
    const d2 = makeChild("Pending Child", "feat/pending-child");
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(d1.id);
    hub.coreDb.db.prepare("UPDATE jobs SET state = 'succeeded' WHERE session_id = ?").run(d1.id);

    const batch2 = hub.orchestrator.createDelegationBatch({
      parentSessionId: parent.id,
      workstreamId: ws.id,
      wakePolicy: "wait_all",
      expectedSessions: [d1.id, d2.id],
    });
    hub.orchestrator.recordBatchChildCompletion(batch2.id, d1.id, "succeeded");

    const cancelRes = await fetch(`${baseUrl}/api/v1/delegation-batches/${batch2.id}/cancel`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ reason: "owner_stop" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as { ok: true; cancelledSessionIds: string[]; batch: { status: string } };
    expect(cancelBody.batch.status).toBe("cancelled");
    expect(cancelBody.cancelledSessionIds).toContain(d2.id);
    expect(cancelBody.cancelledSessionIds).not.toContain(d1.id);
  });

  it("5. Auto post-turn trajectory distillation (non-L0 only), valid closure skill frontmatter approval, and knowledge diagnostics", async () => {
    const knowledgeDir = mkdtempSync(join(tmpdir(), "nous-proactive-know-"));
    const extSkillDir = mkdtempSync(join(tmpdir(), "nous-proactive-ext-"));
    tempDirs.push(knowledgeDir, extSkillDir);

    const { hub, baseUrl, apiToken, bot, l0Bot } = await createTestHub({
      knowledgeDir,
      externalSkillDirs: [extSkillDir],
    });

    // 5a. Auto post-turn trajectory distillation after tool error + recovery (no ## Friction heading)
    const l1Sess = hub.orchestrator.createSession({ botId: bot.id, title: "Auto Distill L1" });
    const l0Sess = hub.orchestrator.createSession({ botId: l0Bot.id, title: "Auto Distill L0" });

    const seedErrorRecoveryTurn = (sessionId: string, prefix: string) => {
      const now = Date.now();
      hub.coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
           VALUES
             (?, ?, 1, 1, 'tool_call', ?, NULL, ?),
             (?, ?, 1, 1, 'tool_result', ?, 50, ?),
             (?, ?, 1, 1, 'tool_call', ?, NULL, ?),
             (?, ?, 1, 1, 'tool_result', ?, 40, ?),
             (?, ?, 1, 1, 'assistant_final', ?, NULL, ?)`,
        )
        .run(
          `${prefix}_1`, sessionId, JSON.stringify({ callId: "c1", name: "run_command", input: { command: "pnpm build --missing-flag" } }), now - 4000,
          `${prefix}_2`, sessionId, JSON.stringify({ callId: "c1", output: "Error: unknown option --missing-flag", isError: true, durationMs: 50 }), now - 3500,
          `${prefix}_3`, sessionId, JSON.stringify({ callId: "c2", name: "run_command", input: { command: "pnpm build" } }), now - 2500,
          `${prefix}_4`, sessionId, JSON.stringify({ callId: "c2", output: "Build succeeded", isError: false, durationMs: 40 }), now - 2000,
          `${prefix}_5`, sessionId, JSON.stringify({ finalText: "Fixed build by dropping the invalid flag." }), now - 1000,
        );
      hub.eventBus.emitDurable({
        seq: 10,
        eventId: `${prefix}_5`,
        sessionId,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Fixed build by dropping the invalid flag." },
        createdAt: now - 1000,
      });
    };

    seedErrorRecoveryTurn(l1Sess.id, "l1");
    seedErrorRecoveryTurn(l0Sess.id, "l0");

    await waitFor(
      () => hub.orchestrator.listSkillDrafts("proposed").some((d) => d.sourceSession === l1Sess.id),
      3000,
    );
    await new Promise((r) => setTimeout(r, 100));

    const proposedDrafts = hub.orchestrator.listSkillDrafts("proposed");
    expect(proposedDrafts.filter((d) => d.sourceSession === l1Sess.id)).toHaveLength(1);
    expect(proposedDrafts.filter((d) => d.sourceSession === l0Sess.id)).toHaveLength(0);

    // 5b. Workstream closure suggested kind: "skill" draft has valid YAML frontmatter and approves cleanly!
    const ws = hub.orchestrator.createWorkstream({
      title: "发布流水线优化",
      briefMd: "# 目标\n优化发布脚本与回滚校验流程。",
      coordinatorBotId: bot.id,
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "release-runbook", {
      title: "Release Runbook",
      contentMd: "# Release Runbook\n\nAlways verify checksums and run preflight before tagging a release.",
      authorBotId: bot.id,
    });

    const closureRes = await fetch(`${baseUrl}/api/v1/workstreams/${ws.id}/generate-closure-summary`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ mode: "deterministic" }),
    });
    expect(closureRes.status).toBe(200);
    const closureJson = (await closureRes.json()) as {
      suggestedDrafts: Array<{ title: string; contentMd: string; kind: string }>;
    };
    const skillSuggestion = closureJson.suggestedDrafts.find((d) => d.kind === "skill");
    expect(skillSuggestion).toBeDefined();
    expect(skillSuggestion!.contentMd.startsWith("---\n")).toBe(true);

    const createDraftRes = await fetch(`${baseUrl}/api/v1/drafts`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({
        kind: "skill",
        title: skillSuggestion!.title,
        contentMd: skillSuggestion!.contentMd,
        sourceSession: l1Sess.id,
      }),
    });
    expect(createDraftRes.status).toBe(201);
    const { draft } = (await createDraftRes.json()) as { draft: { id: string } };

    const reviewRes = await fetch(`${baseUrl}/api/v1/drafts/${draft.id}/review`, {
      method: "POST",
      headers: authHeaders(apiToken),
      body: JSON.stringify({ approve: true, scope: "bot" }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewJson = (await reviewRes.json()) as { status: string; commitOid?: string; filePath?: string };
    expect(reviewJson.status).toBe("applied");
    expect(reviewJson.commitOid).toBeTruthy();

    // 5c. Knowledge diagnostics detects invalid skills, shadowed skills, and stale invariants (>90d)
    mkdirSync(join(knowledgeDir, "global", "skills", "broken-skill"), { recursive: true });
    writeFileSync(
      join(knowledgeDir, "global", "skills", "broken-skill", "SKILL.md"),
      "# Missing Frontmatter\nNo YAML header here.\n",
      "utf-8",
    );
    mkdirSync(join(knowledgeDir, "global", "skills", "shared-tool"), { recursive: true });
    writeFileSync(
      join(knowledgeDir, "global", "skills", "shared-tool", "SKILL.md"),
      "---\nname: shared-tool\ndescription: Global version\n---\n\n# Global\n",
      "utf-8",
    );
    mkdirSync(join(extSkillDir, "shared-tool"), { recursive: true });
    writeFileSync(
      join(extSkillDir, "shared-tool", "SKILL.md"),
      "---\nname: shared-tool\ndescription: External shadowed version\n---\n\n# External\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "INVARIANTS.md"),
      "# INVARIANTS\n\n- [old-inv] (verified_at: 2025-01-01) Stale rule older than 90 days.\n",
      "utf-8",
    );

    const diagRes = await fetch(`${baseUrl}/api/v1/knowledge/diagnostics`, {
      headers: authHeaders(apiToken),
    });
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as {
      ok: boolean;
      summary: { invalidSkillsCount: number; shadowedSkillsCount: number; staleInvariantsCount: number };
      invalidSkills: Array<{ path: string; errorCode: string }>;
      shadowedSkills: Array<{ name: string; winnerScope: string; shadowedScope: string }>;
      staleInvariants: Array<{ id: string; ageDays: number }>;
    };
    expect(diag.ok).toBe(false);
    expect(diag.summary.invalidSkillsCount).toBeGreaterThanOrEqual(1);
    expect(
      diag.invalidSkills.some(
        (s) => s.path.includes("broken-skill") && s.errorCode === "INVALID_SKILL_FRONTMATTER",
      ),
    ).toBe(true);
    expect(diag.summary.shadowedSkillsCount).toBeGreaterThanOrEqual(1);
    expect(
      diag.shadowedSkills.some(
        (s) => s.name === "shared-tool" && s.winnerScope === "global" && s.shadowedScope === "external",
      ),
    ).toBe(true);
    expect(diag.summary.staleInvariantsCount).toBe(1);
    expect(diag.staleInvariants[0]?.id).toBe("old-inv");
    expect(diag.staleInvariants[0]!.ageDays).toBeGreaterThan(90);
  });
});
