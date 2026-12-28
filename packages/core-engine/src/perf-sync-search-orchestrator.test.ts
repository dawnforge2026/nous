import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  HubCronScheduler,
  OutboxWorker,
  SCHEMA_VERSION,
} from "./index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    fn();
  }
});

function createEnv(dbPath = ":memory:") {
  const coreDb = new CoreDatabase(dbPath);
  const eventBus = new CoreEventBus();
  const orchestrator = new CoreOrchestrator(coreDb, eventBus);
  cleanups.push(() => coreDb.close());

  orchestrator.upsertNode({
    id: "node_perf",
    name: "Perf Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_perf",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: ["/tmp/nous-perf"],
    status: "online",
  });
  const bot = orchestrator.createBot({
    name: "PerfBot",
    defaultNodeId: "node_perf",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    permissionPolicy: "L1",
    homeDir: "/tmp/nous-perf",
  });
  return { coreDb, eventBus, orchestrator, bot };
}

describe("@nous/core-engine: SQLite Performance, Schema v25 Triggers, Multi-Word Search & Orchestrator Correctness", () => {
  it("throttles jobs.last_activity_at to <= 1 UPDATE jobs across 1,000 text_delta events", () => {
    const { coreDb, orchestrator, bot } = createEnv();
    const sess = orchestrator.createSession({ botId: bot.id, title: "Delta Perf" });
    const sub = orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_delta_1000",
      sessionId: sess.id,
      userPrompt: "Stream 1000 chunks",
      cwd: "/tmp/nous-perf",
    });

    let jobUpdates = 0;
    const origPrepare = coreDb.db.prepare.bind(coreDb.db);
    coreDb.db.prepare = ((sql: string) => {
      if (/\bUPDATE\s+jobs\b/i.test(sql)) {
        jobUpdates += 1;
      }
      return origPrepare(sql);
    }) as typeof coreDb.db.prepare;

    try {
      for (let i = 0; i < 1_000; i += 1) {
        orchestrator.ingestTurnEvent({
          sessionId: sess.id,
          runId: sub.runId,
          generation: sub.generation,
          event: { type: "text_delta", text: `c${i} ` },
        });
      }
    } finally {
      coreDb.db.prepare = origPrepare;
    }

    expect(jobUpdates).toBeLessThanOrEqual(1);
    const job = coreDb.db
      .prepare("SELECT state, last_activity_at FROM jobs WHERE run_id = ?")
      .get(sub.runId) as { state: string; last_activity_at: number };
    expect(job.state).toBe("running");
    expect(job.last_activity_at).toBeGreaterThan(0);
  });

  it("performs 0 BEGIN IMMEDIATE write transactions during idle OutboxWorker polling", async () => {
    const { coreDb, orchestrator } = createEnv();
    let txCount = 0;
    const origTx = coreDb.transaction.bind(coreDb);
    coreDb.transaction = (<T>(fn: () => T): T => {
      txCount += 1;
      return origTx(fn);
    }) as typeof coreDb.transaction;

    const worker = new OutboxWorker(orchestrator, { pollIntervalMs: 20 });
    worker.start();
    try {
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      worker.stop();
      coreDb.transaction = origTx;
    }

    expect(txCount).toBe(0);
  });

  it("returns live pending approval even after 300 resolved approvals (no LIMIT starvation)", () => {
    const { orchestrator, bot } = createEnv();
    const sess = orchestrator.createSession({ botId: bot.id, title: "Approval Index Test" });

    // Record 1 pending approval first (oldest)
    orchestrator.recordApprovalRequest({
      approvalId: "appr_live_oldest",
      sessionId: sess.id,
      runId: "run_live",
      generation: 1,
      toolName: "shell_exec",
      summary: "Run deploy script",
      level: "L2",
      source: "acp_permission_request",
      createdAt: Date.now(),
    });

    // Record and resolve 300 newer approvals
    for (let i = 0; i < 300; i += 1) {
      const id = `appr_resolved_${i}`;
      orchestrator.recordApprovalRequest({
        approvalId: id,
        sessionId: sess.id,
        runId: `run_${i}`,
        generation: 1,
        toolName: "write_file",
        summary: `Resolved #${i}`,
        level: "L2",
        source: "acp_permission_request",
        createdAt: Date.now(),
      });
      orchestrator.resolveApproval({
        approvalId: id,
        sessionId: sess.id,
        decision: "allow_once",
        resolvedBy: "owner",
        dispatchToNode: false,
      });
    }

    const pending = orchestrator.listPendingApprovals(50);
    expect(pending.map((a) => a.approvalId)).toEqual(["appr_live_oldest"]);
  });

  it("deduplicates durable (run_id, node_seq) replays across CoreOrchestrator restarts and maintains inline session previews", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-core-dedup-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.sqlite");

    const db1 = new CoreDatabase(dbPath);
    const orch1 = new CoreOrchestrator(db1, new CoreEventBus());
    orch1.upsertNode({
      id: "node_d",
      name: "D",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "online",
    });
    const bot = orch1.createBot({
      name: "DedupBot",
      defaultNodeId: "node_d",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const sess = orch1.createSession({ botId: bot.id });
    const sub = orch1.submitTurn({
      callerId: "test",
      requestId: "req_dedup",
      sessionId: sess.id,
      userPrompt: "First user message preview check",
      cwd: dir,
    });

    const first = orch1.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      nodeSeq: 7,
      event: { type: "tool_start", callId: "c7", name: "ls", input: {} },
    });
    expect(first.accepted).toBe(true);

    // Check inline session preview columns populated without scanning session_events
    const s1 = orch1.getSession(sess.id)!;
    expect(s1.firstUserPreview).toContain("First user message preview check");
    expect(s1.lastMessagePreview).toContain("First user message preview check");
    db1.close();

    // Reopen SQLite DB (simulated Hub restart) and replay the exact same (runId, nodeSeq=7)
    const db2 = new CoreDatabase(dbPath);
    cleanups.push(() => db2.close());
    const orch2 = new CoreOrchestrator(db2, new CoreEventBus());
    const replayed = orch2.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      nodeSeq: 7,
      event: { type: "tool_start", callId: "c7", name: "ls", input: {} },
    });
    expect(replayed.accepted).toBe(false);
    expect(replayed.reason).toBe("duplicate_node_seq");

    const toolCalls = db2.db
      .prepare("SELECT COUNT(*) as c FROM session_events WHERE session_id = ? AND kind = 'tool_call'")
      .get(sess.id) as { c: number };
    expect(toolCalls.c).toBe(1);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(25);
  });

  it("converges sync_changelog via v25 SQLite triggers across rollover, fork, cancel, rollback, workstream bind, and draft review", () => {
    const { coreDb, orchestrator, bot } = createEnv();
    const baseWatermark = orchestrator.getSyncWatermarks().latestSyncSeq;

    const ws = orchestrator.createWorkstream({
      title: "Trigger Convergence WS",
      coordinatorBotId: bot.id,
      briefMd: "Track sync convergence",
    });
    const sess = orchestrator.createSession({ botId: bot.id, title: "Main Session" });
    orchestrator.bindSessionToWorkstream(sess.id, ws.id);

    // Submit turn & complete
    const sub1 = orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_sync_1",
      sessionId: sess.id,
      userPrompt: "Turn 1",
      cwd: "/tmp/nous-perf",
    });
    orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub1.runId,
      generation: sub1.generation,
      event: { type: "done", finalText: "Answer 1" },
    });

    // Fork
    const forked = orchestrator.forkSession({
      sourceSessionId: sess.id,
      title: "Forked Session",
    });

    // Submit & cancel on forked session
    orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_sync_2",
      sessionId: forked.session.id,
      userPrompt: "Cancel me",
      cwd: "/tmp/nous-perf",
    });
    orchestrator.cancelSessionTree(forked.session.id, "user_cancel");

    // Rollback main session to turn 0
    orchestrator.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
    });

    // Trigger rollover via budget threshold on next submitTurn
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = 195000, context_window_tokens = 200000 WHERE id = ?")
      .run(sess.id);
    const rolled = orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_sync_rollover",
      sessionId: sess.id,
      userPrompt: "Continue after rollover",
      cwd: "/tmp/nous-perf",
    });
    expect(rolled.rolledOverFrom).toBe(sess.id);
    expect(rolled.sessionId).not.toBe(sess.id);

    // Propose & review skill draft -> should emit "draft" changelog entries
    const draft = orchestrator.createSkillDraft({
      sourceSession: rolled.sessionId,
      kind: "skill",
      title: "trigger-test-skill",
      contentMd: "# Trigger Test Skill\n",
    });
    orchestrator.updateSkillDraftStatus(draft.id, "approved");

    const delta = orchestrator.listSyncChangesAfter(baseWatermark, 500);
    expect(delta.reset).toBe(false);
    const entityTypes = new Set(delta.entries.map((e) => e.entityType));
    expect(entityTypes.has("workstream")).toBe(true);
    expect(entityTypes.has("session")).toBe(true);
    expect(entityTypes.has("job")).toBe(true);
    expect(entityTypes.has("draft")).toBe(true);

    // Verify all mutated session IDs appear in sync_changelog
    const changedSessionIds = new Set(
      delta.entries.filter((e) => e.entityType === "session").map((e) => e.entityId),
    );
    expect(changedSessionIds.has(sess.id)).toBe(true);
    expect(changedSessionIds.has(forked.session.id)).toBe(true);
    expect(changedSessionIds.has(rolled.sessionId)).toBe(true);

    // Verify job entityId is canonical `jobs.id` (starts with `job_`, not `run_`)
    const jobIds = delta.entries
      .filter((e) => e.entityType === "job")
      .map((e) => e.entityId);
    expect(jobIds.length).toBeGreaterThan(0);
    for (const jid of jobIds) {
      expect(jid.startsWith("job_")).toBe(true);
    }

    // Verify maintenance pruning works without breaking live rows
    const oldTs = Date.now() - 40 * 24 * 60 * 60_000;
    coreDb.db
      .prepare(
        `INSERT INTO hub_hook_runs (id, hook_id, hook_kind, event_name, outcome, duration_ms, created_at)
         VALUES ('hkr_old_1', 'hk_1', 'observer', 'after_turn', 'observed', 5, ?)`,
      )
      .run(oldTs);
    const maint = orchestrator.runMaintenance();
    expect(maint.prunedHookRuns).toBeGreaterThanOrEqual(1);
  });

  it("supports multi-word non-contiguous FTS5 search (EN & CJK) and unified searchGlobal", () => {
    const { orchestrator, bot } = createEnv();
    const ws = orchestrator.createWorkstream({
      title: "Auth Resilience Workstream",
      coordinatorBotId: bot.id,
      briefMd: "Eliminate OAuth handshake timeout under load.",
    });
    orchestrator.upsertWorkstreamDoc(ws.id, "timeout-runbook", {
      title: "鉴权超时排查手册",
      contentMd: "当网关出现鉴权失败并触发上游超时重试时的标准步骤。",
    });

    const sess = orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "Gateway Auth Investigation",
    });
    const sub = orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_search_1",
      sessionId: sess.id,
      userPrompt: "Please investigate why the authentication middleware hits a request timeout.",
      cwd: "/tmp/nous-perf",
    });
    orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: sub.runId,
      generation: sub.generation,
      event: {
        type: "done",
        finalText: "定位到鉴权服务在高并发下发生连接超时，建议开启连接池复用。",
      },
    });

    // Multi-word non-contiguous EN search
    const enHits = orchestrator.searchHistory("auth timeout", 10);
    expect(enHits.length).toBeGreaterThanOrEqual(1);
    expect(enHits.some((h) => h.sessionId === sess.id)).toBe(true);

    // Multi-word non-contiguous CJK search (2-char tokens fall back to parameterized LIKE)
    const cjkHits = orchestrator.searchHistory("鉴权 超时", 10);
    expect(cjkHits.length).toBeGreaterThanOrEqual(1);
    expect(cjkHits.some((h) => h.sessionId === sess.id)).toBe(true);

    // Unified global search across sessions, messages, workstreams, docs
    const globalEn = orchestrator.searchGlobal("auth timeout", { limit: 20 });
    const typesEn = new Set(globalEn.map((h) => h.type));
    expect(typesEn.has("message")).toBe(true);
    expect(typesEn.has("workstream")).toBe(true);

    const globalCjk = orchestrator.searchGlobal("鉴权 超时", { limit: 20 });
    const typesCjk = new Set(globalCjk.map((h) => h.type));
    expect(typesCjk.has("message")).toBe(true);
    expect(typesCjk.has("doc")).toBe(true);
  });

  it("isolates Cron job failures in tick() and preserves/retries one-shot wakeups on transient dispatch failure", async () => {
    const { orchestrator, bot } = createEnv();
    const sess = orchestrator.createSession({ botId: bot.id, title: "Cron Isolation" });
    const futureRunAt = Date.now() + 5_000;

    const job1 = orchestrator.createCronJob({
      name: "Failing Once Wakeup",
      scheduleMode: "once",
      runAt: futureRunAt,
      autoDelete: true,
      kind: "turn",
      botId: bot.id,
      sessionId: sess.id,
      prompt: "Retry me after transient error",
    });
    const job2 = orchestrator.createCronJob({
      name: "Healthy Once Wakeup",
      scheduleMode: "once",
      runAt: futureRunAt,
      autoDelete: false,
      kind: "turn",
      botId: bot.id,
      sessionId: sess.id,
      prompt: "Run cleanly",
    });

    let job1Attempts = 0;
    const succeededIds: string[] = [];
    const errors: string[] = [];

    const scheduler = new HubCronScheduler({
      listJobs: () => orchestrator.listCronJobs(),
      markJobRan: (id, now) => orchestrator.markCronJobRan(id, now),
      claimOneShotJob: (id, now) => orchestrator.claimOneShotCronJob(id, now),
      deferOneShotJob: (job, nextRunAt) => {
        orchestrator.restoreClaimedOneShotWakeup(job, nextRunAt);
      },
      onJobError: (job, err) => {
        errors.push(`${job.id}:${err instanceof Error ? err.message : String(err)}`);
      },
      onTrigger: async (job) => {
        if (job.id === job1.id) {
          job1Attempts += 1;
          if (job1Attempts === 1) {
            throw new Error("TRANSIENT_NODE_DISCONNECT");
          }
        }
        succeededIds.push(job.id);
      },
    });

    // Tick #1: job1 fails transiently, MUST NOT block job2, and MUST be restored for retry
    const tick1At = futureRunAt + 1_000;
    const t1 = await scheduler.tick(new Date(tick1At));
    expect(t1).toContain(job2.id);
    expect(succeededIds).toEqual([job2.id]);
    expect(errors.length).toBe(1);

    const restoredJob1 = orchestrator.getCronJob(job1.id);
    expect(restoredJob1).not.toBeNull();
    expect(restoredJob1!.enabled).toBe(true);
    expect(restoredJob1!.firedAt).toBeNull();
    expect(restoredJob1!.runAt).toBeGreaterThan(tick1At);

    // Tick #2 (after backoff window): restored job1 succeeds!
    const t2 = await scheduler.tick(new Date((restoredJob1!.runAt ?? Date.now()) + 1_000));
    expect(t2).toEqual([job1.id]);
    expect(succeededIds).toEqual([job2.id, job1.id]);
  });

  it("atomically migrates session_worktrees and pending_steer_recoveries during RolloverService rollover", () => {
    const { coreDb, orchestrator, bot } = createEnv();
    const proj = orchestrator.createProject({
      name: "RolloverRepo",
      nodeId: "node_perf",
      repoPath: "/tmp/nous-perf/repo",
      defaultBranch: "main",
    });
    const wt = orchestrator.recordWorktree({
      projectId: proj.id,
      nodeId: "node_perf",
      repoPath: "/tmp/nous-perf/repo",
      worktreePath: "/tmp/nous-perf/wt-rollover",
      branch: "feat/rollover-wt",
      baseRef: "main",
      status: "active",
    });
    const sess = orchestrator.createSession({
      botId: bot.id,
      projectId: proj.id,
      worktreeId: wt.id,
      worktreePath: wt.worktreePath,
      branchName: wt.branch,
    });
    orchestrator.upsertSessionWorktree({
      sessionId: sess.id,
      nodeId: "node_perf",
      repoPath: proj.repoPath,
      worktreePath: wt.worktreePath,
      branchName: wt.branch,
      isPrimary: true,
    });
    const prevTurn = orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_before_rollover",
      sessionId: sess.id,
      userPrompt: "Initial work",
      cwd: wt.worktreePath,
    });
    orchestrator.recordSteerEvent({
      sessionId: sess.id,
      runId: prevTurn.runId,
      generation: prevTurn.generation,
      steerId: "str_rollover_1",
      text: "Follow up after rollover",
      mode: "prompt_followup",
    });
    orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: prevTurn.runId,
      generation: prevTurn.generation,
      event: { type: "error", code: "TIMEOUT", message: "interrupted", retryable: true },
    });
    const enqueuedSteers = orchestrator.enqueueUnconsumedSteersForRecovery(sess.id, {
      runId: prevTurn.runId,
    });
    expect(enqueuedSteers).toHaveLength(1);
    expect(orchestrator.listPendingSteerRecoveries(sess.id)).toHaveLength(1);

    // Force context budget rollover on next submitTurn
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = 195000, context_window_tokens = 200000 WHERE id = ?")
      .run(sess.id);
    const rolled = orchestrator.submitTurn({
      callerId: "test",
      requestId: "r_trigger_rollover",
      sessionId: sess.id,
      userPrompt: "Continue in successor",
      cwd: wt.worktreePath,
    });
    expect(rolled.rolledOverFrom).toBe(sess.id);
    const newId = rolled.sessionId;

    // session_worktrees migrated to successor session
    const oldSw = coreDb.db
      .prepare("SELECT * FROM session_worktrees WHERE session_id = ?")
      .all(sess.id);
    const newSw = coreDb.db
      .prepare("SELECT * FROM session_worktrees WHERE session_id = ?")
      .all(newId) as Array<{ worktree_path: string }>;
    expect(oldSw).toHaveLength(0);
    expect(newSw).toHaveLength(1);
    expect(newSw[0]!.worktree_path).toBe(wt.worktreePath);

    // pending_steer_recoveries migrated to successor session
    expect(orchestrator.listPendingSteerRecoveries(sess.id)).toHaveLength(0);
    const migratedSteers = orchestrator.listPendingSteerRecoveries(newId);
    expect(migratedSteers).toHaveLength(1);
    expect(migratedSteers[0]!.text).toBe("Follow up after rollover");
  });
});
