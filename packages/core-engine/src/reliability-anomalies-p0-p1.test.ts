import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV35,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  HubCronScheduler,
  isPermanentCronTriggerError,
  normalizeObservatoryToolName,
  SCHEMA_VERSION,
} from "./index.js";

const here = dirname(fileURLToPath(import.meta.url));

function setupEngine(opts?: {
  generateContinuityBrief?: (ctx: unknown) => Promise<string | null | undefined>;
}) {
  const db = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus, {
    ...(opts?.generateContinuityBrief
      ? { generateContinuityBrief: opts.generateContinuityBrief as never }
      : {}),
  });
  orch.upsertNode({
    id: "node-1",
    name: "Worker 1",
    platform: "linux",
    arch: "x64",
    publicKey: "pk-node-1",
    capabilities: {
      acpProviders: ["codex-acp", "claude-acp"],
      herdrCore: true,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: ["/workspace"],
    status: "online",
  });
  const bot = orch.createBot({
    name: "worker-bot",
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5-codex",
    homeDir: "/workspace/bot",
  });
  return { db, bus, orch, bot };
}

function insertRawEvent(
  db: CoreDatabase,
  params: {
    eventId: string;
    sessionId: string;
    turnIndex: number;
    kind: string;
    payload: Record<string, unknown>;
    durationMs?: number | null;
    createdAt: number;
  },
) {
  db.db
    .prepare(
      `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      params.eventId,
      params.sessionId,
      params.turnIndex,
      params.kind,
      JSON.stringify(params.payload),
      params.durationMs ?? null,
      params.createdAt,
    );
}

describe("@nous/core-engine P0/P1 Reliability, Anomalies, Rollover, Cron & Observatory", () => {
  it("P0 #1: preserves retryable pre-dispatch turns across reconnect reconcile, supersedes orphaned approvals, bumps generation on interrupted_unknown, reaps stalled jobs, and cleans checkpointing on cancel", () => {
    const { db, orch, bot } = setupEngine();
    try {
      // 1a. Pre-dispatch retryable failure reverts job to 'queued' so reconcileNodeRuns does NOT retire it
      const sQueued = orch.createSession({ botId: bot.id, title: "Pre-dispatch retry" });
      const tQueued = orch.submitTurn({
        callerId: "test",
        requestId: "req-predispatch-1",
        sessionId: sQueued.id,
        userPrompt: "Run after reconnect",
        cwd: "/workspace",
      });
      const claimed = orch.claimPendingOutbox("turn", 10);
      expect(claimed).toHaveLength(1);
      expect(orch.getJob(tQueued.jobId)?.state).toBe("running");

      // Simulate pre-send NodeNotConnectedError (retryable = true)
      const failRes = orch.markOutboxFailed(claimed[0]!.id, "Node node-1 is not connected", true);
      expect(failRes.deadLettered).toBe(false);
      expect(orch.getJob(tQueued.jobId)?.state).toBe("queued");

      // Node reconnects with activeRuns=[] — pre-dispatch queued turn MUST survive!
      const rec1 = orch.reconcileNodeRuns("node-1", []);
      expect(rec1.retiredRunIds).not.toContain(tQueued.runId);
      expect(orch.getJob(tQueued.jobId)?.state).toBe("queued");
      expect(orch.getSession(sQueued.id)?.status).toBe("running");

      // 1b. Reconcile retiring a waiting_approval job supersedes pending approval_requests AND bumps generation
      const sAppr = orch.createSession({ botId: bot.id, title: "Orphaned approval on reconcile" });
      const tAppr = orch.submitTurn({
        callerId: "test",
        requestId: "req-appr-reconcile",
        sessionId: sAppr.id,
        userPrompt: "Needs approval",
        cwd: "/workspace",
      });
      orch.claimPendingOutbox("turn", 10);
      const genBefore = orch.getSession(sAppr.id)!.generation;
      expect(
        orch.recordApprovalRequest({
          approvalId: "appr_orphan_1",
          sessionId: sAppr.id,
          runId: tAppr.runId,
          generation: genBefore,
          source: "acp_permission_request",
          level: "L2",
          toolName: "bash",
          summary: "Dangerous cmd",
          createdAt: Date.now(),
        }),
      ).toBe(true);
      expect(orch.listPendingApprovals()).toHaveLength(1);

      const rec2 = orch.reconcileNodeRuns("node-1", []);
      expect(rec2.retiredRunIds).toContain(tAppr.runId);
      expect(orch.getSession(sAppr.id)?.status).toBe("interrupted_unknown");
      expect(orch.getSession(sAppr.id)?.generation).toBe(genBefore + 1);
      expect(orch.listPendingApprovals()).toHaveLength(0);
      const apprRow = db.db
        .prepare("SELECT status FROM approval_requests WHERE approval_id = 'appr_orphan_1'")
        .get() as { status: string };
      expect(apprRow.status).toBe("superseded");

      // 1c. Terminating a turn via done/error also supersedes orphaned pending approvals
      const sDone = orch.createSession({ botId: bot.id, title: "Done supersedes pending approval" });
      const tDone = orch.submitTurn({
        callerId: "test",
        requestId: "req-done-appr",
        sessionId: sDone.id,
        userPrompt: "Do work",
        cwd: "/workspace",
      });
      orch.recordApprovalRequest({
        approvalId: "appr_orphan_done",
        sessionId: sDone.id,
        runId: tDone.runId,
        generation: tDone.generation,
        source: "acp_permission_request",
        level: "L2",
        toolName: "bash",
        summary: "Test",
        createdAt: Date.now(),
      });
      orch.ingestTurnEvent({
        sessionId: sDone.id,
        runId: tDone.runId,
        generation: tDone.generation,
        event: { type: "done", finalText: "Finished anyway" },
      });
      expect(
        (
          db.db
            .prepare("SELECT status FROM approval_requests WHERE approval_id = 'appr_orphan_done'")
            .get() as { status: string }
        ).status,
      ).toBe("superseded");

      // 1d. markOutboxFailed dead-letter reaps 'stalled' jobs to 'failed'
      const sStalled = orch.createSession({ botId: bot.id, title: "Stalled reap" });
      const tStalled = orch.submitTurn({
        callerId: "test",
        requestId: "req-stalled-reap",
        sessionId: sStalled.id,
        userPrompt: "Stall me",
        cwd: "/workspace",
      });
      const stalledClaim = orch.claimPendingOutbox("turn", 10);
      const stalledEff = stalledClaim.find((c) => c.runId === tStalled.runId)!;
      db.db
        .prepare("UPDATE jobs SET last_activity_at = ? WHERE run_id = ?")
        .run(Date.now() - 300_000, tStalled.runId);
      expect(orch.detectStalledJobs(180_000)).toContain(tStalled.jobId);
      expect(orch.getJob(tStalled.jobId)?.state).toBe("stalled");

      orch.markOutboxFailed(stalledEff.id, "Orphaned turn timed out", false);
      expect(orch.getJob(tStalled.jobId)?.state).toBe("failed");
      expect(orch.getSession(sStalled.id)?.status).toBe("idle");

      // 1e. cancelSessionTree cancels 'checkpointing' jobs and retires 'git.checkpoint' outbox rows
      const sCp = orch.createSession({ botId: bot.id, title: "Checkpointing cancel" });
      const tCp = orch.submitTurn({
        callerId: "test",
        requestId: "req-cp-cancel",
        sessionId: sCp.id,
        userPrompt: "Edit file",
        cwd: "/workspace",
      });
      orch.ingestTurnEvent({
        sessionId: sCp.id,
        runId: tCp.runId,
        generation: tCp.generation,
        event: { type: "tool_start", callId: "c1", name: "edit_file", input: { path: "a.ts" } },
      });
      orch.ingestTurnEvent({
        sessionId: sCp.id,
        runId: tCp.runId,
        generation: tCp.generation,
        event: { type: "done", finalText: "Edited" },
        worktreePath: "/workspace",
      });
      expect(orch.getJob(tCp.jobId)?.state).toBe("checkpointing");
      expect(orch.getSession(sCp.id)?.status).toBe("checkpointing");

      orch.cancelSessionTree(sCp.id, "user_cancel_during_cp");
      expect(orch.getJob(tCp.jobId)?.state).toBe("cancelled");
      expect(orch.getSession(sCp.id)?.status).toBe("idle");
      const pendingCp = db.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM outbox_effects WHERE session_id = ? AND effect_type = 'git.checkpoint' AND status IN ('pending', 'inflight')",
        )
        .get(sCp.id) as { cnt: number };
      expect(pendingCp.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it("P0 #5 (core-engine): resolves active job runId and falls back to session_id when recordApprovalRequest gets a synthetic runId", () => {
    const { db, orch, bot } = setupEngine();
    try {
      const sess = orch.createSession({ botId: bot.id, title: "MCP L2 fallback" });
      const turn = orch.submitTurn({
        callerId: "test",
        requestId: "req-mcp-l2",
        sessionId: sess.id,
        userPrompt: "Call L2 tool",
        cwd: "/workspace",
      });
      orch.claimPendingOutbox("turn", 10);
      expect(orch.getActiveJobRunId(sess.id)).toBe(turn.runId);

      // Even if a caller passes a synthetic runId, recordApprovalRequest updates the active job to waiting_approval
      expect(
        orch.recordApprovalRequest({
          approvalId: "hub_appr_synth_1",
          sessionId: sess.id,
          runId: "hub_tool_hub_appr_synth_1",
          generation: turn.generation,
          source: "hub_controlled_tool",
          level: "L2",
          toolName: "nous_worktree_remove",
          summary: "Force remove worktree",
          createdAt: Date.now(),
        }),
      ).toBe(true);
      expect(orch.getJob(turn.jobId)?.state).toBe("waiting_approval");
      // detectStalledJobs must NOT falsely flag waiting_approval jobs as stalled
      db.db
        .prepare("UPDATE jobs SET last_activity_at = ? WHERE run_id = ?")
        .run(Date.now() - 400_000, turn.runId);
      expect(orch.detectStalledJobs(180_000)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("P0 #6: Anomaly Engine splits LONG_TOOL_RUN fingerprints, auto-resolves on closed/TTL, normalizes multi-step TOKEN_BURN_SPIKE, stops 120s count inflation, deduplicates cross-session storms, and respects resolved watermarks", () => {
    const { db, orch, bot } = setupEngine();
    try {
      const t0 = 1_700_000_000_000;

      // 6a. LONG_TOOL_RUN in-flight vs completed fingerprints do not clobber auto-resolution
      const sLong = orch.createSession({ botId: bot.id, title: "Long tool lifecycle" });
      db.db
        .prepare("UPDATE sessions SET status = 'running', turn_count = 1, updated_at = ? WHERE id = ?")
        .run(t0, sLong.id);
      insertRawEvent(db, {
        eventId: "lt_start",
        sessionId: sLong.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "call_slow_1", name: "bash", input: { command: "cargo build" } },
        createdAt: t0,
      });
      const scanInFlight = orch.scanAgentAnomalies({ sessionId: sLong.id, now: t0 + 200_000 });
      const inflight = scanInFlight.created.find((a) => a.kind === "LONG_TOOL_RUN")!;
      expect(inflight.fingerprint).toBe("long_tool_run:inflight:call_slow_1");
      expect(inflight.evidence.inFlight).toBe(true);

      // Now slow tool_result completes (>= 180s): in-flight auto-resolves, completed gets distinct fingerprint
      insertRawEvent(db, {
        eventId: "lt_end",
        sessionId: sLong.id,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "call_slow_1", output: "ok", isError: false, durationMs: 210_000 },
        durationMs: 210_000,
        createdAt: t0 + 210_000,
      });
      const scanDone = orch.scanAgentAnomalies({ sessionId: sLong.id, now: t0 + 215_000 });
      expect(scanDone.autoResolved.map((a) => a.id)).toContain(inflight.id);
      const completed = scanDone.created.find((a) => a.kind === "LONG_TOOL_RUN")!;
      expect(completed.fingerprint).toBe("long_tool_run:call_slow_1");
      expect(completed.evidence.inFlight).toBe(false);

      // 6b. Multi-step 95%-cached turn does NOT flood TOKEN_BURN_SPIKE; real multi-turn spikes coalesce at session scope
      const sHealthyMulti = orch.createSession({ botId: bot.id, title: "Healthy multi-step turn" });
      for (let i = 1; i <= 15; i++) {
        insertRawEvent(db, {
          eventId: `hm_tc_${i}`,
          sessionId: sHealthyMulti.id,
          turnIndex: 1,
          kind: "tool_call",
          payload: { callId: `hm_${i}`, name: "read_file", input: { path: `src/f${i}.ts` } },
          createdAt: t0 + i * 1000,
        });
      }
      // 16 LLM steps, 2.2M cached + 20k uncached + 5k output => 245k total eq, but only ~15k/step!
      insertRawEvent(db, {
        eventId: "hm_usage",
        sessionId: sHealthyMulti.id,
        turnIndex: 1,
        kind: "usage",
        payload: { inputTokens: 2_220_000, cachedTokens: 2_200_000, outputTokens: 5_000 },
        createdAt: t0 + 20_000,
      });
      const scanHealthy = orch.scanAgentAnomalies({ sessionId: sHealthyMulti.id, now: t0 + 25_000 });
      expect(scanHealthy.created.filter((a) => a.kind === "TOKEN_BURN_SPIKE")).toHaveLength(0);

      // Real multi-turn spike coalesces into ONE row (`token_burn_spike:${sess.id}`)
      const sRealBurn = orch.createSession({ botId: bot.id, title: "Real burn spikes" });
      insertRawEvent(db, {
        eventId: "rb_u1",
        sessionId: sRealBurn.id,
        turnIndex: 1,
        kind: "usage",
        payload: { inputTokens: 200_000, cachedTokens: 0, outputTokens: 5_000 },
        createdAt: t0 + 10_000,
      });
      insertRawEvent(db, {
        eventId: "rb_u2",
        sessionId: sRealBurn.id,
        turnIndex: 2,
        kind: "usage",
        payload: { inputTokens: 220_000, cachedTokens: 0, outputTokens: 6_000 },
        createdAt: t0 + 20_000,
      });
      const scanBurn1 = orch.scanAgentAnomalies({ sessionId: sRealBurn.id, now: t0 + 30_000 });
      const burns = scanBurn1.created.filter((a) => a.kind === "TOKEN_BURN_SPIKE");
      expect(burns).toHaveLength(1);
      expect(burns[0]!.fingerprint).toBe(`token_burn_spike:${sRealBurn.id}`);
      expect(burns[0]!.lastSeenAt).toBe(t0 + 20_000);
      expect(burns[0]!.occurrenceCount).toBe(1);

      // Idempotent repeat scan 120s later: zero updates, occurrenceCount stays 1, lastSeenAt stays t0 + 20_000
      const scanBurn2 = orch.scanAgentAnomalies({ sessionId: sRealBurn.id, now: t0 + 150_000 });
      expect(scanBurn2.updated).toHaveLength(0);
      expect(orch.getAgentAnomaly(burns[0]!.id)?.occurrenceCount).toBe(1);
      expect(orch.getAgentAnomaly(burns[0]!.id)?.lastSeenAt).toBe(t0 + 20_000);

      // 6c. Lifecycle & TTL auto-resolution + runMaintenance >30d pruning
      const scanAfterTtl = orch.scanAgentAnomalies({
        sessionId: sRealBurn.id,
        now: t0 + 20_000 + 25 * 3_600_000, // 25h > 24h warning TTL
      });
      expect(scanAfterTtl.autoResolved.map((a) => a.id)).toContain(burns[0]!.id);
      const maint = orch.runMaintenance({
        now: t0 + 20_000 + 25 * 3_600_000 + 31 * 24 * 3_600_000,
      });
      expect(maint.prunedAnomalies).toBeGreaterThanOrEqual(1);
      expect(orch.getAgentAnomaly(burns[0]!.id)).toBeNull();

      // 6d. Resolved watermark prevents a single new error from reopening TOOL_ERROR_LOOP
      const sLoop = orch.createSession({ botId: bot.id, title: "Watermark test" });
      for (let i = 1; i <= 3; i++) {
        insertRawEvent(db, {
          eventId: `wm_c_${i}`,
          sessionId: sLoop.id,
          turnIndex: 1,
          kind: "tool_call",
          payload: { callId: `wm_${i}`, name: "bash", input: { command: "test" } },
          createdAt: t0 + i * 1000,
        });
        insertRawEvent(db, {
          eventId: `wm_r_${i}`,
          sessionId: sLoop.id,
          turnIndex: 1,
          kind: "tool_result",
          payload: { callId: `wm_${i}`, output: "fail", isError: true, durationMs: 100 },
          durationMs: 100,
          createdAt: t0 + i * 1000 + 100,
        });
      }
      const loopScan1 = orch.scanAgentAnomalies({ sessionId: sLoop.id, now: t0 + 10_000 });
      const loopAnom = loopScan1.created.find((a) => a.kind === "TOOL_ERROR_LOOP")!;
      expect(loopAnom).toBeDefined();
      orch.updateAgentAnomalyStatus(loopAnom.id, "resolved", t0 + 15_000);

      // Add ONE isolated error after resolve — must NOT reopen!
      insertRawEvent(db, {
        eventId: "wm_c_4",
        sessionId: sLoop.id,
        turnIndex: 2,
        kind: "tool_call",
        payload: { callId: "wm_4", name: "bash", input: { command: "test" } },
        createdAt: t0 + 20_000,
      });
      insertRawEvent(db, {
        eventId: "wm_r_4",
        sessionId: sLoop.id,
        turnIndex: 2,
        kind: "tool_result",
        payload: { callId: "wm_4", output: "fail once", isError: true, durationMs: 100 },
        durationMs: 100,
        createdAt: t0 + 20_100,
      });
      const loopScan2 = orch.scanAgentAnomalies({ sessionId: sLoop.id, now: t0 + 25_000 });
      expect(loopScan2.created.filter((a) => a.kind === "TOOL_ERROR_LOOP")).toHaveLength(0);

      // 6e. Cross-session dedup for bot-scoped failover_storm:bot:<botId>
      const sF1 = orch.createSession({ botId: bot.id, title: "Failover A" });
      const sF2 = orch.createSession({ botId: bot.id, title: "Failover B" });
      const sF3 = orch.createSession({ botId: bot.id, title: "Failover C" });
      insertRawEvent(db, {
        eventId: "cf_1",
        sessionId: sF1.id,
        turnIndex: 1,
        kind: "provider_failover",
        payload: { code: "429" },
        createdAt: t0 + 100_000,
      });
      insertRawEvent(db, {
        eventId: "cf_2",
        sessionId: sF1.id,
        turnIndex: 2,
        kind: "provider_failover",
        payload: { code: "429" },
        createdAt: t0 + 105_000,
      });
      insertRawEvent(db, {
        eventId: "cf_3",
        sessionId: sF2.id,
        turnIndex: 1,
        kind: "provider_failover",
        payload: { code: "503" },
        createdAt: t0 + 110_000,
      });
      const stormScan1 = orch.scanAgentAnomalies({ botId: bot.id, now: t0 + 120_000 });
      const botStorms1 = stormScan1.anomalies.filter(
        (a) => a.fingerprint === `failover_storm:bot:${bot.id}`,
      );
      expect(botStorms1).toHaveLength(1);

      // A newer session sF3 also hits failover: MUST update existing bot storm row, NOT create a 2nd open row!
      insertRawEvent(db, {
        eventId: "cf_4",
        sessionId: sF3.id,
        turnIndex: 1,
        kind: "provider_failover",
        payload: { code: "503" },
        createdAt: t0 + 130_000,
      });
      const stormScan2 = orch.scanAgentAnomalies({ botId: bot.id, now: t0 + 140_000 });
      expect(
        stormScan2.anomalies.filter((a) => a.fingerprint === `failover_storm:bot:${bot.id}`),
      ).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("P0 #7 (core-engine): preserves hasNonOwnerTraffic across rollover, migrates external_delegations, deduplicates concurrent prepareContinuityBrief, and dead-letters permanent Cron errors", async () => {
    let briefCalls = 0;
    let releaseBrief!: () => void;
    const briefGate = new Promise<void>((r) => {
      releaseBrief = r;
    });
    const { db, orch, bot } = setupEngine({
      generateContinuityBrief: async () => {
        briefCalls += 1;
        await briefGate;
        return "Concise deduped brief";
      },
    });
    try {
      // 7a. Rollover preserves isReadOnlyOrNonOwnerSession(S1) AND migrates active external_delegations
      const s1 = orch.createSession({ botId: bot.id, title: "Group Non-Owner Session" });
      orch.upsertChannelBinding("webhook", "chat-non-owner-1", s1.id, {
        hasNonOwnerTraffic: true,
      });
      const ext = orch.createExternalDelegation({
        parentSessionId: s1.id,
        wakePolicy: "immediate",
        targetHubLabel: "Peer",
        targetBotName: "remote-bot",
        remoteSessionId: "rem_sess_1",
        title: "Remote work",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: true,
      });
      expect(orch.isReadOnlyOrNonOwnerSession(s1.id)).toBe(true);

      // Force hard rollover on s1 via submitTurn
      db.db.prepare("UPDATE sessions SET step_count = 999 WHERE id = ?").run(s1.id);
      const rolled = orch.submitTurn({
        callerId: "test",
        requestId: "req-rollover-non-owner",
        sessionId: s1.id,
        userPrompt: "Continue in successor",
        cwd: "/workspace",
        precomputedContinuityBrief: "Carry over context",
      });
      const s2Id = rolled.sessionId;
      expect(s2Id).not.toBe(s1.id);
      expect(orch.isReadOnlyOrNonOwnerSession(s1.id)).toBe(true);
      expect(orch.isReadOnlyOrNonOwnerSession(s2Id)).toBe(true);
      expect(orch.getExternalDelegation(ext.record.id)?.parentSessionId).toBe(s2Id);

      // 7b. Concurrent submitTurnAsync rollover deduplicates prepareContinuityBrief per sessionId
      const sRace = orch.createSession({ botId: bot.id, title: "Concurrent Rollover Dedup" });
      db.db
        .prepare("UPDATE sessions SET step_count = 999 WHERE id = ?")
        .run(sRace.id);
      const p1 = orch.submitTurnAsync({
        callerId: "test",
        requestId: "ro-dedup-1",
        sessionId: sRace.id,
        userPrompt: "Trigger rollover 1",
        cwd: "/workspace",
      });
      const p2 = orch.submitTurnAsync({
        callerId: "test",
        requestId: "ro-dedup-2",
        sessionId: sRace.id,
        userPrompt: "Trigger rollover 2",
        cwd: "/workspace",
      });
      await new Promise((r) => setTimeout(r, 15));
      releaseBrief();
      const [r1, r2] = await Promise.allSettled([p1, p2]);
      expect(briefCalls).toBe(1);
      expect([r1.status, r2.status]).toContain("fulfilled");

      // 7c. CronScheduler dead-letters permanent errors immediately and caps transient retries
      const deferredCalls: number[] = [];
      const deadLettered: Array<{ id: string; attempts: number }> = [];
      const dueAt = Date.now() + 5_000;
      const permJob = orch.createCronJob({
        name: "Permanent failure wakeup",
        scheduleMode: "once",
        runAt: dueAt,
        kind: "turn",
        prompt: "Will hit budget",
        botId: bot.id,
      });
      const schedulerPerm = new HubCronScheduler({
        listJobs: () => [permJob],
        markJobRan: () => {},
        claimOneShotJob: () => true,
        deferOneShotJob: (_job, nextRunAt) => {
          deferredCalls.push(nextRunAt);
        },
        onOneShotDeadLettered: (job, _err, attempts) => {
          deadLettered.push({ id: job.id, attempts });
        },
        onTrigger: async () => {
          throw new GuardrailError("BUDGET_LIMIT_EXCEEDED", "Daily budget exhausted");
        },
      });
      expect(isPermanentCronTriggerError(new GuardrailError("BUDGET_LIMIT_EXCEEDED", "x"))).toBe(
        true,
      );
      await schedulerPerm.tick(new Date(dueAt + 1_000));
      expect(deferredCalls).toHaveLength(0);
      expect(deadLettered).toEqual([{ id: permJob.id, attempts: 1 }]);

      // Transient retries capped at maxOneShotRetries = 2
      const transJob = orch.createCronJob({
        name: "Transient failure wakeup",
        scheduleMode: "once",
        runAt: dueAt,
        kind: "turn",
        prompt: "Transient error",
        botId: bot.id,
      });
      const transDeferred: number[] = [];
      const transDead: number[] = [];
      const schedulerTrans = new HubCronScheduler({
        listJobs: () => [transJob],
        markJobRan: () => {},
        claimOneShotJob: () => true,
        maxOneShotRetries: 2,
        deferOneShotJob: (_j, nextRunAt) => transDeferred.push(nextRunAt),
        onOneShotDeadLettered: (_j, _e, attempts) => transDead.push(attempts),
        onTrigger: async () => {
          throw new Error("Temporary network blip");
        },
      });
      await schedulerTrans.tick(new Date(dueAt + 1_000));
      await schedulerTrans.tick(new Date(dueAt + 2_000));
      await schedulerTrans.tick(new Date(dueAt + 3_000));
      expect(transDeferred).toHaveLength(2);
      expect(transDead).toEqual([3]);
    } finally {
      db.close();
    }
  });

  it("P1 #8 (core-engine): Observatory normalization, 6 hot indexes EXPLAIN QUERY PLAN, budget fallback, searchGlobal filters, compactColdToolResults idempotency, and zero win32 in core-engine", () => {
    const { db, orch, bot } = setupEngine();
    try {
      // 8a. Observatory tool-name normalization & scoped callId
      expect(normalizeObservatoryToolName("tool")).toBe("Unknown Tool");
      expect(normalizeObservatoryToolName("")).toBe("Unknown Tool");
      expect(normalizeObservatoryToolName("Run nous_memory_read")).toBe("MCP: nous_memory_read");
      expect(normalizeObservatoryToolName("Run mcp__nous-hub__nous_session_status")).toBe(
        "MCP: nous_session_status",
      );
      expect(normalizeObservatoryToolName("Run read_file")).toBe("Read File");
      expect(normalizeObservatoryToolName("Run update_plan")).toBe("Plan");
      expect(normalizeObservatoryToolName("NODE_ENV=test pnpm test")).toBe("Shell");
      expect(normalizeObservatoryToolName("uv run pytest -q")).toBe("Shell");
      expect(normalizeObservatoryToolName("./scripts/build.sh --release")).toBe("Shell");
      expect(normalizeObservatoryToolName("/workspace/src/app.ts")).toBe("File");

      // Cross-session callId isolation + category derivation
      const sA = orch.createSession({ botId: bot.id, title: "Obs A" });
      const sB = orch.createSession({ botId: bot.id, title: "Obs B" });
      const now = Date.now();
      insertRawEvent(db, {
        eventId: "obs_c_a",
        sessionId: sA.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "shared_call_1", name: "bash", toolCategory: "shell" },
        createdAt: now - 5000,
      });
      insertRawEvent(db, {
        eventId: "obs_r_b",
        sessionId: sB.id,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "shared_call_1", durationMs: 25, isError: false },
        durationMs: 25,
        createdAt: now - 4000,
      });
      const overview = orch.getObservatoryOverview({ botId: bot.id });
      // Session B's tool_result with shared_call_1 must NOT steal Session A's "bash" name!
      expect(overview.toolStats.some((t) => t.toolName === "Unknown Tool")).toBe(true);
      expect(overview.toolStats.some((t) => t.toolName === "Shell")).toBe(false);

      // 8b. Migration v35 creates all 6 hot composite indexes and EXPLAIN QUERY PLAN uses them
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(35);
      applyMigrationV35(db.db); // idempotent re-run
      const plans = [
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM outbox_effects WHERE run_id = 'r1' AND effect_type = 'node.run_turn'")
          .all(),
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE node_id = 'node-1' AND state = 'running'")
          .all(),
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE state = 'running' AND last_activity_at < 100")
          .all(),
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM sessions WHERE bot_id = 'b1' ORDER BY updated_at DESC")
          .all(),
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM sessions WHERE archived = 0 ORDER BY pinned DESC, updated_at DESC")
          .all(),
        db.db
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM session_events WHERE kind = 'tool_call' AND superseded = 0 ORDER BY seq DESC")
          .all(),
      ];
      const expectedIndexes = [
        "idx_outbox_run_effect",
        "idx_jobs_node_state",
        "idx_jobs_state_last_activity",
        "idx_sessions_bot_updated",
        "idx_sessions_archived_pinned_updated",
        "idx_session_events_kind_superseded_seq",
      ];
      plans.forEach((rows, idx) => {
        const detail = (rows as Array<{ detail: string }>).map((r) => r.detail).join(" ");
        expect(detail).toContain(expectedIndexes[idx]!);
      });

      // 8c. Budget multi-day fallback excludes old sessions with historical usage events
      const sOld = orch.createSession({ botId: bot.id, title: "Old big session" });
      const threeDaysAgo = now - 3 * 24 * 3_600_000;
      db.db
        .prepare(
          "UPDATE sessions SET created_at = ?, updated_at = ?, total_input_tokens = 5000000, total_output_tokens = 500000 WHERE id = ?",
        )
        .run(threeDaysAgo, now, sOld.id);
      insertRawEvent(db, {
        eventId: "old_usage_1",
        sessionId: sOld.id,
        turnIndex: 1,
        kind: "usage",
        payload: { inputTokens: 5_000_000, cachedTokens: 0, outputTokens: 500_000 },
        createdAt: threeDaysAgo,
      });
      orch.createCostBudget({
        scopeType: "bot",
        scopeId: bot.id,
        window: "daily",
        hardLimitUsd: 1,
        action: "block",
      });
      const budgetStatus = orch.getCostBudgetsStatus(now);
      expect(budgetStatus.budgets[0]!.currentSpendUsd).toBe(0);

      // 8d. searchGlobal honors botId & workstreamId filters
      const bot2 = orch.createBot({
        name: "other-bot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5-codex",
        homeDir: "/workspace/bot2",
      });
      const ws1 = orch.createWorkstream({ title: "Alpha Quantum Stream", briefMd: "Quantum work" });
      const ws2 = orch.createWorkstream({ title: "Beta Quantum Stream", briefMd: "Quantum work" });
      const sWs1 = orch.createSession({
        botId: bot.id,
        workstreamId: ws1.id,
        title: "Quantum Task One",
      });
      orch.createSession({
        botId: bot2.id,
        workstreamId: ws2.id,
        title: "Quantum Task Two",
      });
      const filteredHits = orch.searchGlobal("Quantum", {
        botId: bot.id,
        workstreamId: ws1.id,
      });
      expect(filteredHits.length).toBeGreaterThanOrEqual(1);
      expect(filteredHits.every((h) => !h.botId || h.botId === bot.id)).toBe(true);
      expect(filteredHits.every((h) => !h.workstreamId || h.workstreamId === ws1.id)).toBe(true);
      expect(filteredHits.some((h) => h.sessionId === sWs1.id)).toBe(true);

      // 8e. compactColdToolResults is idempotent (2nd run compacts 0 rows)
      const sClosed = orch.createSession({ botId: bot.id, title: "Closed old" });
      db.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sClosed.id);
      insertRawEvent(db, {
        eventId: "cold_tr_1",
        sessionId: sClosed.id,
        turnIndex: 1,
        kind: "tool_result",
        payload: {
          callId: "c_cold",
          output: "X".repeat(2000),
          extraMeta: "M".repeat(600),
        },
        createdAt: now - 40 * 24 * 3_600_000,
      });
      expect(orch.compactColdToolResults(30 * 24 * 3_600_000, now)).toBe(1);
      expect(orch.compactColdToolResults(30 * 24 * 3_600_000, now)).toBe(0);

      // 8f. AGENTS.md §4.3 purity: ZERO `win32` branching in session-worktrees.ts + normalized upsert dedup
      const wtSource = readFileSync(resolve(here, "orchestrator/session-worktrees.ts"), "utf8");
      expect(wtSource).not.toMatch(/win32/i);

      const sWt = orch.createSession({ botId: bot.id, title: "Normalized WT" });
      orch.upsertSessionWorktree({
        sessionId: sWt.id,
        nodeId: "node-1",
        repoPath: "/workspace/repo",
        worktreePath: "/workspace/repo/wt-a",
        isPrimary: true,
      });
      orch.upsertSessionWorktree({
        sessionId: sWt.id,
        nodeId: "node-1",
        repoPath: "/workspace/repo/",
        worktreePath: "/workspace/repo/wt-a/",
        branchName: "feat/norm",
      });
      const wtList = orch.listSessionWorktrees(sWt.id);
      expect(wtList).toHaveLength(1);
      expect(wtList[0]!.branchName).toBe("feat/norm");
    } finally {
      db.close();
    }
  });
});
