import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  type JobsAutoDismissedNotification,
} from "./index.js";

describe("v0.7.4 Needs-You auto-resolution of stale failed jobs", () => {
  const dirs: string[] = [];
  const dbs: CoreDatabase[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
  });

  function setupHarness() {
    const dir = mkdtempSync(join(tmpdir(), "nous-auto-dismiss-"));
    dirs.push(dir);
    const db = new CoreDatabase(join(dir, "core.db"));
    dbs.push(db);
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);
    orch.upsertNode({
      id: "node-local",
      name: "Local Node",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk_test",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "seatbelt",
        cow: "apfs",
      },
      status: "online",
    });
    const bot = orch.createBot({
      id: "bot-dev",
      name: "Dev Bot",
      defaultNodeId: "node-local",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    return { dir, db, orch, bot };
  }

  it("auto-dismisses earlier failed/stalled jobs on the same session when a retry turn succeeds, leaving other sessions intact", () => {
    const { db, orch, bot } = setupHarness();
    const notifications: JobsAutoDismissedNotification[] = [];
    orch.onJobsAutoDismissed((info) => notifications.push(info));

    const sessA = orch.createSession({ botId: bot.id, title: "Session A" });
    const sessB = orch.createSession({ botId: bot.id, title: "Session B" });

    // Session A Turn 1 fails
    const tA1 = orch.submitTurn({
      callerId: "web",
      requestId: "req-a1",
      sessionId: sessA.id,
      userPrompt: "Run tests",
    });
    orch.ingestTurnEvent({
      sessionId: sessA.id,
      runId: tA1.runId,
      generation: 1,
      event: { type: "error", code: "NODE_OFFLINE", message: "Node disconnected mid-turn", retryable: true },
    });

    // Session B Turn 1 also fails (must NOT be dismissed when Session A recovers)
    const tB1 = orch.submitTurn({
      callerId: "web",
      requestId: "req-b1",
      sessionId: sessB.id,
      userPrompt: "Build release",
    });
    orch.ingestTurnEvent({
      sessionId: sessB.id,
      runId: tB1.runId,
      generation: 1,
      event: { type: "error", code: "EXEC_FAIL", message: "Build error", retryable: false },
    });

    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId).sort()).toEqual(
      [tA1.jobId, tB1.jobId].sort(),
    );

    // Session A Turn 2 succeeds -> should auto-dismiss tA1 and emit notification
    const tA2 = orch.submitTurn({
      callerId: "web",
      requestId: "req-a2",
      sessionId: sessA.id,
      userPrompt: "Run tests again",
    });
    orch.ingestTurnEvent({
      sessionId: sessA.id,
      runId: tA2.runId,
      generation: 1,
      event: { type: "done", finalText: "All tests passed!" },
    });

    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId)).toEqual([tB1.jobId]);
    expect(orch.getJob(tA1.jobId)?.dismissedAt).not.toBeNull();
    expect(orch.getJob(tB1.jobId)?.dismissedAt).toBeNull();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      sessionId: sessA.id,
      runId: tA2.runId,
      cronJobId: null,
      dismissedCount: 1,
    });

    // Worktree session: fails once, then completes via done -> checkpoint
    const sessW = orch.createSession({
      botId: bot.id,
      title: "Worktree Session",
      worktreePath: "/tmp/wt-auto-dismiss",
    });
    const tW1 = orch.submitTurn({
      callerId: "web",
      requestId: "req-w1",
      sessionId: sessW.id,
      userPrompt: "Fix bug",
    });
    orch.ingestTurnEvent({
      sessionId: sessW.id,
      runId: tW1.runId,
      generation: 1,
      event: { type: "error", code: "CRASH", message: "Temporary glitch", retryable: true },
    });
    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId)).toContain(tW1.jobId);

    const tW2 = orch.submitTurn({
      callerId: "web",
      requestId: "req-w2",
      sessionId: sessW.id,
      userPrompt: "Retry fix bug",
    });
    orch.ingestTurnEvent({
      sessionId: sessW.id,
      runId: tW2.runId,
      generation: 1,
      worktreePath: "/tmp/wt-auto-dismiss",
      event: { type: "done", finalText: "Fixed!" },
    });
    // Still checkpointing -> not yet dismissed until checkpoint completes
    expect(orch.getJob(tW1.jobId)?.dismissedAt).toBeNull();

    orch.ingestTurnEvent({
      sessionId: sessW.id,
      runId: tW2.runId,
      generation: 1,
      event: { type: "checkpoint", turnIndex: 2, refName: "refs/nous/checkpoints/test/2", commitOid: "abc1234" },
    });
    expect(orch.getJob(tW1.jobId)?.dismissedAt).not.toBeNull();
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toMatchObject({
      sessionId: sessW.id,
      dismissedCount: 1,
    });

    db.close();
  });

  it("auto-dismisses earlier failed runs across sessions belonging to the same cron_job_id when a newer cron run succeeds", () => {
    const { db, orch, bot } = setupHarness();
    const notifications: JobsAutoDismissedNotification[] = [];
    orch.onJobsAutoDismissed((info) => notifications.push(info));

    const cronNightly = orch.createCronJob({
      name: "Nightly Audit",
      cronExpr: "0 2 * * *",
      kind: "turn",
      botId: bot.id,
      prompt: "Run nightly audit",
    });
    const cronOther = orch.createCronJob({
      name: "Weekly Digest",
      cronExpr: "0 8 * * 1",
      kind: "turn",
      botId: bot.id,
      prompt: "Summarize week",
    });

    // Nightly Run 1 fails in Session 1
    const cronSess1 = orch.createSession({
      botId: bot.id,
      entityKey: `cron:${cronNightly.id}`,
      title: "定时任务 · Nightly Audit",
      source: "cron",
    });
    const run1 = orch.submitTurn({
      callerId: `cron:${cronNightly.id}`,
      cronJobId: cronNightly.id,
      requestId: "cron-1",
      sessionId: cronSess1.id,
      userPrompt: "Run nightly audit",
    });
    orch.ingestTurnEvent({
      sessionId: cronSess1.id,
      runId: run1.runId,
      generation: 1,
      event: { type: "error", code: "NODE_OFFLINE", message: "Offline at 02:00", retryable: true },
    });

    // Different cron job fails in its own session (must remain active!)
    const otherSess = orch.createSession({
      botId: bot.id,
      entityKey: `cron:${cronOther.id}`,
      title: "定时任务 · Weekly Digest",
      source: "cron",
    });
    const otherRun = orch.submitTurn({
      callerId: `cron:${cronOther.id}`,
      cronJobId: cronOther.id,
      requestId: "cron-other-1",
      sessionId: otherSess.id,
      userPrompt: "Summarize week",
    });
    orch.ingestTurnEvent({
      sessionId: otherSess.id,
      runId: otherRun.runId,
      generation: 1,
      event: { type: "error", code: "TIMEOUT", message: "Timed out", retryable: true },
    });

    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId).sort()).toEqual(
      [run1.jobId, otherRun.jobId].sort(),
    );

    // Nightly Run 2 runs in a BRAND NEW Session 2 and succeeds -> must auto-dismiss Run 1!
    const cronSess2 = orch.createSession({
      botId: bot.id,
      entityKey: `cron:${cronNightly.id}`,
      title: "定时任务 · Nightly Audit",
      source: "cron",
    });
    const run2 = orch.submitTurn({
      callerId: `cron:${cronNightly.id}`,
      cronJobId: cronNightly.id,
      requestId: "cron-2",
      sessionId: cronSess2.id,
      userPrompt: "Run nightly audit",
    });
    orch.ingestTurnEvent({
      sessionId: cronSess2.id,
      runId: run2.runId,
      generation: 1,
      event: { type: "done", finalText: "Nightly audit succeeded." },
    });

    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId)).toEqual([otherRun.jobId]);
    expect(orch.getJob(run1.jobId)?.dismissedAt).not.toBeNull();
    expect(orch.getJob(otherRun.jobId)?.dismissedAt).toBeNull();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      sessionId: cronSess2.id,
      cronJobId: cronNightly.id,
      dismissedCount: 1,
    });

    db.close();
  });
});
