import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { CoreOrchestrator, GuardrailError } from "./orchestrator.js";

describe("Rollover concurrency guards, closed-session invariant, and wakeup migration", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore cleanup races
      }
    }
  });

  function setupEngine(opts?: {
    rolloverStepLimits?: { standardSoftWarnSteps?: number; standardHardRolloverSteps?: number };
    tokenBudgetPerRoot?: number;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "nous-rollover-race-"));
    dirs.push(dir);
    const db = new CoreDatabase(join(dir, "core.db"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus, {
      ...(opts?.rolloverStepLimits ? { rolloverStepLimits: opts.rolloverStepLimits } : {}),
    });
    orch.upsertNode({
      id: "node-local",
      name: "Local Runner",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_rollover_test",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = orch.createBot({
      name: "worker-bot",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      permissionPolicy: "L1",
      tokenBudgetPerRoot: opts?.tokenBudgetPerRoot ?? 10_000_000,
      homeDir: dir,
    });
    return { dir, db, bus, orch, bot };
  }

  it("rejects hard rollover with SESSION_BUSY while a run is active (running / awaiting_approval / checkpointing) and rolls over cleanly once idle", () => {
    const { db, orch, bot } = setupEngine({
      rolloverStepLimits: { standardSoftWarnSteps: 2, standardHardRolloverSteps: 3 },
    });

    const sess = orch.createSession({ botId: bot.id, title: "Long Running Task" });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "busy-t1",
      sessionId: sess.id,
      userPrompt: "Execute long multi-step workflow",
    });

    // Cross hardRolloverSteps while turn 1 is still actively executing
    for (let i = 1; i <= 4; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: {
          type: "tool_start",
          callId: `call_${i}`,
          name: "read_file",
          input: { path: `file_${i}.ts` },
        },
      });
    }
    expect(orch.assessRollover(sess.id).level).toBe("hard_rollover");
    expect(orch.isSessionBusy(sess.id)).toBe(true);

    // Arriving turn while running MUST throw SESSION_BUSY and NEVER close/roll over the active session
    try {
      orch.submitTurn({
        callerId: "cron:wkp_1",
        requestId: "busy-wakeup-1",
        sessionId: sess.id,
        userPrompt: "Wakeup arriving mid-turn",
      });
      expect.unreachable("expected SESSION_BUSY");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("SESSION_BUSY");
    }

    const stillRunning = orch.getSession(sess.id)!;
    expect(stillRunning.status).toBe("running");
    expect(stillRunning.rolledOverTo).toBeNull();
    expect(orch.listSessions({ botId: bot.id })).toHaveLength(1);

    // Also blocks while awaiting_approval
    orch.recordApprovalRequest({
      approvalId: "appr_busy_1",
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "shell",
      summary: "Needs approval",
      createdAt: Date.now(),
    });
    expect(orch.getSession(sess.id)?.status).toBe("awaiting_approval");
    expect(() =>
      orch.submitTurn({
        callerId: "cron:wkp_2",
        requestId: "busy-wakeup-2",
        sessionId: sess.id,
        userPrompt: "Wakeup while awaiting approval",
      }),
    ).toThrow(/active run/i);

    // Finish turn 1 with worktreePath -> enters checkpointing -> still busy!
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      worktreePath: "/workspace/wt-busy",
      event: { type: "done", finalText: "Step 1 done" },
    });
    expect(orch.getSession(sess.id)?.status).toBe("checkpointing");
    expect(() =>
      orch.submitTurn({
        callerId: "cron:wkp_3",
        requestId: "busy-wakeup-3",
        sessionId: sess.id,
        userPrompt: "Wakeup while checkpointing",
      }),
    ).toThrow(/active run/i);

    // Complete checkpoint -> session becomes idle -> next turn rolls over cleanly!
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/nous/checkpoints/t1",
        commitOid: "abcdef1234567",
      },
    });
    expect(orch.getSession(sess.id)?.status).toBe("idle");
    expect(orch.isSessionBusy(sess.id)).toBe(false);

    const t2 = orch.submitTurn({
      callerId: "cron:wkp_4",
      requestId: "idle-wakeup-4",
      sessionId: sess.id,
      userPrompt: "Now safe to roll over",
    });
    expect(t2.rolledOverFrom).toBe(sess.id);
    expect(t2.sessionId).not.toBe(sess.id);
    expect(orch.getSession(sess.id)?.status).toBe("closed");
    expect(orch.getSession(sess.id)?.rolledOverTo).toBe(t2.sessionId);

    db.close();
  }, 20_000);

  it("rejects budget_new_root rollover while busy and rejects submitTurn on closed/rolled-over sessions with SESSION_CLOSED", () => {
    const { db, orch, bot } = setupEngine({ tokenBudgetPerRoot: 1_000 });

    const sess = orch.createSession({ botId: bot.id, title: "Budget Busy" });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "bud-1",
      sessionId: sess.id,
      userPrompt: "Consume budget mid-turn",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 2_000, cachedTokens: 0, outputTokens: 500 },
    });

    // Busy + budget exceeded + allowNewRootOnBudgetExceeded -> MUST throw SESSION_BUSY
    try {
      orch.submitTurn({
        callerId: "test",
        requestId: "bud-2-busy",
        sessionId: sess.id,
        userPrompt: "Try new root while running",
        allowNewRootOnBudgetExceeded: true,
      });
      expect.unreachable("expected SESSION_BUSY");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("SESSION_BUSY");
    }

    // Complete turn 1 -> now idle -> allowNewRootOnBudgetExceeded rolls over cleanly
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done" },
    });
    const rolled = orch.submitTurn({
      callerId: "test",
      requestId: "bud-2-idle",
      sessionId: sess.id,
      userPrompt: "Roll over into fresh root",
      allowNewRootOnBudgetExceeded: true,
    });
    expect(rolled.rolledOverFrom).toBe(sess.id);

    // Even if status were somehow corrupted back to 'idle' while rolled_over_to is set, submitTurn MUST reject with SESSION_CLOSED
    db.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sess.id);
    try {
      orch.submitTurn({
        callerId: "test",
        requestId: "bud-3-reopened",
        sessionId: sess.id,
        userPrompt: "Must fail",
      });
      expect.unreachable("expected SESSION_CLOSED");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("SESSION_CLOSED");
    }

    db.close();
  }, 20_000);

  it("never reopens closed or rolled-over sessions on late done, checkpoint, error, or cancelSessionTree events", () => {
    const { db, orch, bot } = setupEngine({
      rolloverStepLimits: { standardSoftWarnSteps: 1, standardHardRolloverSteps: 2 },
    });

    const s1 = orch.createSession({ botId: bot.id, title: "Late Terminal Events" });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "late-1",
      sessionId: s1.id,
      userPrompt: "Run 1",
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "ok" },
    });

    // Roll over s1 -> s2
    db.db.prepare("UPDATE sessions SET step_count = 5 WHERE id = ?").run(s1.id);
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "late-2",
      sessionId: s1.id,
      userPrompt: "Roll over",
    });
    expect(t2.rolledOverFrom).toBe(s1.id);
    expect(orch.getSession(s1.id)?.status).toBe("closed");
    expect(orch.getSession(s1.id)?.rolledOverTo).toBe(t2.sessionId);

    // 1. Late `done` event on closed/rolled-over s1 (even with worktreePath) MUST NOT reopen to idle or checkpointing
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      worktreePath: "/workspace/wt-late",
      event: { type: "done", finalText: "Late done after rollover" },
    });
    expect(orch.getSession(s1.id)?.status).toBe("closed");

    // 2. Late `error` event on closed/rolled-over s1 MUST NOT reopen to idle
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "error", code: "LATE_ERR", message: "Late error", retryable: false },
    });
    expect(orch.getSession(s1.id)?.status).toBe("closed");

    // 3. Late `checkpoint` completion on a rolled-over session forced into checkpointing MUST transition to closed
    db.db.prepare("UPDATE sessions SET status = 'checkpointing' WHERE id = ?").run(s1.id);
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/nous/checkpoints/late",
        commitOid: "1234567890abc",
      },
    });
    expect(orch.getSession(s1.id)?.status).toBe("closed");

    // 4. `cancelSessionTree` on root s1 MUST preserve s1.status === 'closed' while cancelling active s2
    orch.cancelSessionTree(s1.id, "user_cancelled");
    expect(orch.getSession(s1.id)?.status).toBe("closed");
    expect(orch.getSession(t2.sessionId)?.status).toBe("idle");

    db.close();
  }, 20_000);

  it("atomically migrates pending one-shot wakeups on rollover and restores autoDelete wakeups on deferOneShotCronJob", () => {
    const { db, orch, bot } = setupEngine({
      rolloverStepLimits: { standardSoftWarnSteps: 1, standardHardRolloverSteps: 2 },
    });

    const s1 = orch.createSession({ botId: bot.id, title: "Wakeup Migration" });
    const futureMs = Date.now() + 120_000;

    // 1. Active pending one-shot wakeup (MUST migrate to successor)
    const pendingOnce = orch.createCronJob({
      name: "Pending wakeup",
      scheduleMode: "once",
      runAt: futureMs,
      autoDelete: true,
      sessionId: s1.id,
      botId: bot.id,
      prompt: "Check build status",
    });

    // 2. Cancelled (disabled) one-shot wakeup (MUST stay on s1)
    const cancelledOnce = orch.createCronJob({
      name: "Cancelled wakeup",
      scheduleMode: "once",
      runAt: futureMs + 10_000,
      autoDelete: false,
      sessionId: s1.id,
      botId: bot.id,
      prompt: "Do not migrate cancelled",
    });
    orch.cancelOneShotWakeup(cancelledOnce.id);

    // 3. Already-fired one-shot wakeup (MUST stay on s1)
    const firedOnce = orch.createCronJob({
      name: "Already fired",
      scheduleMode: "once",
      runAt: futureMs + 20_000,
      autoDelete: false,
      sessionId: s1.id,
      botId: bot.id,
      prompt: "Already ran",
    });
    orch.claimManualOneShotCronJob(firedOnce.id, Date.now());

    // 4. Recurring cron job bound to s1 (MUST stay untouched by once-only migration)
    const recurring = orch.createCronJob({
      name: "Recurring ping",
      scheduleMode: "recurring",
      cronExpr: "0 9 * * *",
      sessionId: s1.id,
      botId: bot.id,
      prompt: "Morning summary",
    });

    // Trigger hard rollover s1 -> s2
    db.db.prepare("UPDATE sessions SET step_count = 5 WHERE id = ?").run(s1.id);
    const rolled = orch.submitTurn({
      callerId: "test",
      requestId: "wkp-mig-1",
      sessionId: s1.id,
      userPrompt: "Continue in s2",
    });
    expect(rolled.rolledOverFrom).toBe(s1.id);
    const s2Id = rolled.sessionId;

    expect(orch.getCronJob(pendingOnce.id)?.sessionId).toBe(s2Id);
    expect(orch.getCronJob(cancelledOnce.id)?.sessionId).toBe(s1.id);
    expect(orch.getCronJob(firedOnce.id)?.sessionId).toBe(s1.id);
    expect(orch.getCronJob(recurring.id)?.sessionId).toBe(s1.id);

    // Claiming an autoDelete: true wakeup deletes the row; deferOneShotCronJob MUST restore it cleanly!
    const snapshotBeforeClaim = orch.getCronJob(pendingOnce.id)!;
    const claimed = orch.claimManualOneShotCronJob(pendingOnce.id, Date.now());
    expect(claimed.claimed).toBe(true);
    expect(claimed.deleted).toBe(true);
    expect(orch.getCronJob(pendingOnce.id)).toBeNull();

    const deferredRunAt = Date.now() + 15_000;
    const restored = orch.deferOneShotCronJob(snapshotBeforeClaim, deferredRunAt, {
      sessionId: s2Id,
    });
    expect(restored.id).toBe(pendingOnce.id);
    expect(restored.enabled).toBe(true);
    expect(restored.firedAt).toBeNull();
    expect(restored.runAt).toBe(deferredRunAt);
    expect(restored.sessionId).toBe(s2Id);
    expect(restored.autoDelete).toBe(true);

    db.close();
  }, 20_000);

  it("refuses duplicate rollover atomically without overwriting rolled_over_to or leaving an orphan successor", () => {
    const { db, orch, bot } = setupEngine({
      rolloverStepLimits: { standardSoftWarnSteps: 1, standardHardRolloverSteps: 2 },
    });

    const s1 = orch.createSession({ botId: bot.id, title: "Atomic Rollover Guard" });
    db.db.prepare("UPDATE sessions SET step_count = 5 WHERE id = ?").run(s1.id);

    // First rollover succeeds cleanly
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "atomic-ro-1",
      sessionId: s1.id,
      userPrompt: "First rollover",
    });
    expect(t1.rolledOverFrom).toBe(s1.id);
    const firstSuccessorId = t1.sessionId;
    expect(orch.getSession(s1.id)?.rolledOverTo).toBe(firstSuccessorId);

    // Simulate a stale in-memory SessionRecord snapshot attempting a second rollover inside a transaction
    const staleSnapshot = {
      ...orch.getSession(s1.id)!,
      status: "idle" as const,
      rolledOverTo: null,
    };
    const rolloverService = (
      orch as unknown as {
        rollover: {
          rolloverSessionInTx: (params: {
            initialSess: typeof staleSnapshot;
            reason: string;
            newRoot: boolean;
            now: number;
          }) => unknown;
        };
      }
    ).rollover;

    expect(() =>
      db.transaction(() => {
        rolloverService.rolloverSessionInTx({
          initialSess: staleSnapshot,
          reason: "duplicate_race",
          newRoot: false,
          now: Date.now(),
        });
      }),
    ).toThrow(GuardrailError);

    // Transaction rolled back cleanly: rolled_over_to still points to firstSuccessorId and no orphan 3rd session exists!
    expect(orch.getSession(s1.id)?.rolledOverTo).toBe(firstSuccessorId);
    expect(orch.listSessions({ botId: bot.id })).toHaveLength(2);

    db.close();
  }, 20_000);
});
