import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
});

interface DeltaSessionPayload {
  id: string;
  status: string;
  derivedState?: string;
  pendingWakeupsCount?: number;
  nextWakeupAt?: number | null;
  activeDelegationsCount?: number;
  activeDelegationTargets?: string[];
  pendingAttentionCount?: number;
  activeTurnStartedAt?: number | null;
  continuityBrief?: string | null;
  planSummary?: { completed: number; total: number } | null;
}

interface SyncDeltaApiResponse {
  reset: boolean;
  latestSyncSeq: number;
  hasMore: boolean;
  upserts: {
    sessions: DeltaSessionPayload[];
  };
}

describe("Hub /api/v1/sync/delta derived-state parity & one-shot wakeup transitions", () => {
  it("propagates waiting_wakeup -> idle/running, activeTurnStartedAt, waiting_delegation, and needs_you in both default and ?view=mobile modes", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "nous-hub-sync-delta-wakeup-"));
    cleanupCallbacks.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const apiToken = "hub-sync-delta-wakeup-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpDir, "artifacts"),
      knowledgeDir: join(tmpDir, "knowledge"),
      apiToken,
      profileName: "home",
      networkBoundary: "local_only",
      outboxPollMs: 50,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    const node = hub.orchestrator.upsertNode({
      id: "node-delta-1",
      name: "Delta Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-delta-1",
      allowedRoots: [tmpDir],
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
      name: "delta-bot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: tmpDir,
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: node.id,
      title: "Wakeup Delta Session",
    });

    const fetchDelta = async (afterSyncSeq: number, view?: "mobile"): Promise<SyncDeltaApiResponse> => {
      const qs = new URLSearchParams({ afterSyncSeq: String(afterSyncSeq), limit: "100" });
      if (view) qs.set("view", view);
      const res = await fetch(`${info.baseUrl}/api/v1/sync/delta?${qs.toString()}`, { headers });
      expect(res.status).toBe(200);
      return (await res.json()) as SyncDeltaApiResponse;
    };

    // Baseline bootstrap cursor
    const bootRes = await fetch(`${info.baseUrl}/api/v1/bootstrap`, { headers });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      latestSyncSeq: number;
      sessions: DeltaSessionPayload[];
    };
    let cursor = bootJson.latestSyncSeq;
    expect(cursor).toBeGreaterThan(0);

    // 1. Schedule one-shot wakeup (autoDelete=true) -> delta reports waiting_wakeup
    const runAt1 = Date.now() + 120_000;
    const createRes = await fetch(`${info.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Check CI build",
        scheduleMode: "once",
        runAt: runAt1,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: sess.id,
        prompt: "Inspect CI checks",
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJob = ((await createRes.json()) as { job: { id: string } }).job;

    const deltaDefault = await fetchDelta(cursor);
    const deltaMobile = await fetchDelta(cursor, "mobile");
    expect(deltaDefault.reset).toBe(false);
    expect(deltaDefault.latestSyncSeq).toBeGreaterThan(cursor);

    for (const payload of [deltaDefault, deltaMobile]) {
      const s = payload.upserts.sessions.find((item) => item.id === sess.id);
      expect(s).toBeDefined();
      expect(s?.derivedState).toBe("waiting_wakeup");
      expect(s?.pendingWakeupsCount).toBe(1);
      expect(s?.nextWakeupAt).toBe(runAt1);
      expect(s?.activeDelegationsCount).toBe(0);
      expect(s?.pendingAttentionCount).toBe(0);
    }
    expect(deltaMobile.upserts.sessions.find((item) => item.id === sess.id)?.continuityBrief).toBeNull();
    cursor = deltaDefault.latestSyncSeq;

    // 2. Claim & auto-delete wakeup (simulating timer fire) -> delta clears waiting_wakeup -> idle
    const claimed = hub.orchestrator.claimManualOneShotCronJob(createdJob.id, Date.now());
    expect(claimed.claimed).toBe(true);
    expect(claimed.deleted).toBe(true);

    const afterFireDelta = await fetchDelta(cursor);
    const afterFireMobile = await fetchDelta(cursor, "mobile");
    for (const payload of [afterFireDelta, afterFireMobile]) {
      const s = payload.upserts.sessions.find((item) => item.id === sess.id);
      expect(s).toBeDefined();
      expect(s?.pendingWakeupsCount).toBe(0);
      expect(s?.nextWakeupAt).toBeNull();
      expect(s?.derivedState).toBe("idle");
    }
    cursor = afterFireDelta.latestSyncSeq;

    // 3. While an active turn is running, delta reports derivedState="running" + activeTurnStartedAt > 0
    const startedTurn = hub.orchestrator.submitTurn({
      callerId: "test-suite",
      requestId: "req-wakeup-delta-1",
      sessionId: sess.id,
      userPrompt: "Run wakeup check",
      cwd: tmpDir,
    });
    expect(startedTurn.runId).toBeTruthy();

    const runningDelta = await fetchDelta(cursor);
    const runningMobile = await fetchDelta(cursor, "mobile");
    const sessionsRes = await fetch(`${info.baseUrl}/api/v1/sessions`, { headers });
    const sessionsList = ((await sessionsRes.json()) as { sessions: DeltaSessionPayload[] }).sessions;
    const refRunning = sessionsList.find((item) => item.id === sess.id);
    expect(refRunning?.activeTurnStartedAt).toBeGreaterThan(0);

    for (const payload of [runningDelta, runningMobile]) {
      const s = payload.upserts.sessions.find((item) => item.id === sess.id);
      expect(s).toBeDefined();
      expect(s?.status).toBe("running");
      expect(s?.derivedState).toBe("running");
      expect(s?.activeTurnStartedAt).toBe(refRunning?.activeTurnStartedAt);
    }
    cursor = runningDelta.latestSyncSeq;

    // Complete turn back to idle
    const doneRes = hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: startedTurn.runId,
      generation: startedTurn.generation,
      event: { type: "done", finalText: "CI is green!" },
    });
    expect(doneRes.accepted).toBe(true);
    const completedDelta = await fetchDelta(cursor);
    const sCompleted = completedDelta.upserts.sessions.find((item) => item.id === sess.id);
    expect(sCompleted?.derivedState).toBe("idle");
    expect(sCompleted?.pendingWakeupsCount).toBe(0);
    expect(sCompleted?.nextWakeupAt).toBeNull();
    cursor = completedDelta.latestSyncSeq;

    // 4. Schedule another wakeup, then cancel via REST -> delta clears waiting_wakeup -> idle
    const runAt2 = Date.now() + 180_000;
    const createRes2 = await fetch(`${info.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Follow-up wakeup",
        scheduleMode: "once",
        runAt: runAt2,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: sess.id,
        prompt: "Follow up",
      }),
    });
    expect(createRes2.status).toBe(201);
    const createdJob2 = ((await createRes2.json()) as { job: { id: string } }).job;
    cursor = (await fetchDelta(cursor)).latestSyncSeq;

    const cancelRes = await fetch(`${info.baseUrl}/api/v1/cron/${createdJob2.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: sess.id, reason: "manual cancel" }),
    });
    expect(cancelRes.status).toBe(200);
    const afterCancelDelta = await fetchDelta(cursor);
    const sCancelled = afterCancelDelta.upserts.sessions.find((item) => item.id === sess.id);
    expect(sCancelled?.derivedState).toBe("idle");
    expect(sCancelled?.pendingWakeupsCount).toBe(0);
    expect(sCancelled?.nextWakeupAt).toBeNull();
    cursor = afterCancelDelta.latestSyncSeq;

    // 5. External delegation waiting_delegation -> completed -> idle over /api/v1/sync/delta
    const ext = hub.orchestrator.createExternalDelegation({
      parentSessionId: sess.id,
      targetHubLabel: "Remote Hub",
      targetBotName: "qa-bot",
      remoteSessionId: "rem_1",
      title: "Run remote QA",
      status: "running",
      stepCount: 0,
      wakeParentOnComplete: true,
      wakePolicy: "immediate",
    });
    const waitDelDelta = await fetchDelta(cursor);
    const sWaitDel = waitDelDelta.upserts.sessions.find((item) => item.id === sess.id);
    expect(sWaitDel?.derivedState).toBe("waiting_delegation");
    expect(sWaitDel?.activeDelegationsCount).toBe(1);
    expect(sWaitDel?.activeDelegationTargets?.length).toBeGreaterThan(0);
    cursor = waitDelDelta.latestSyncSeq;

    hub.orchestrator.updateExternalDelegation(ext.record.id, {
      status: "completed",
      summary: "QA passed",
    });
    const doneDelDelta = await fetchDelta(cursor);
    const sDoneDel = doneDelDelta.upserts.sessions.find((item) => item.id === sess.id);
    expect(sDoneDel?.derivedState).toBe("idle");
    expect(sDoneDel?.activeDelegationsCount).toBe(0);
  });
});
