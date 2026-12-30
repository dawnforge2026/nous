import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSessionPlanStale, type SessionPlanSnapshot } from "@nous/protocol";
import { CoreDatabase } from "./database.js";
import { CoreEventBus, type DurableEventBroadcast } from "./event-bus.js";
import { CoreOrchestrator } from "./orchestrator.js";

describe("Stale Session Plan semantics, clearSessionPlan & rollover hygiene", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function setupOrchestrator() {
    const dir = join(
      tmpdir(),
      `nous-stale-plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    const coreDb = new CoreDatabase(join(dir, "core.sqlite"));
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);
    cleanups.push(() => {
      coreDb.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const node = orch.upsertNode({
      id: "node-stale-plan",
      name: "Stale Plan Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_stale_plan",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    const bot = orch.createBot({
      name: "planner-bot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      homeDir: dir,
    });

    return { coreDb, eventBus, orch, node, bot };
  }

  it("isSessionPlanStale evaluates turn gap, completion, rollover turnIndex=0, and invalid inputs accurately", () => {
    const unfinishedPlan: SessionPlanSnapshot = {
      entries: [
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "Step 2", status: "in_progress", priority: "high" },
        { content: "Step 3", status: "pending", priority: "medium" },
      ],
      source: "acp",
      turnIndex: 2,
      updatedAt: Date.now(),
    };
    const completedPlan: SessionPlanSnapshot = {
      entries: [
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "Step 2", status: "completed", priority: "medium" },
      ],
      source: "acp",
      turnIndex: 1,
      updatedAt: Date.now(),
    };
    const emptyPlan: SessionPlanSnapshot = {
      entries: [],
      source: "acp",
      turnIndex: 1,
      updatedAt: Date.now(),
    };
    const rolloverPlan: SessionPlanSnapshot = {
      entries: [{ content: "Carried unfinished step", status: "pending", priority: "high" }],
      source: "acp",
      turnIndex: 0,
      updatedAt: Date.now(),
    };

    // Null / empty / invalid inputs -> false
    expect(isSessionPlanStale(null, 10)).toBe(false);
    expect(isSessionPlanStale(undefined, 10)).toBe(false);
    expect(isSessionPlanStale(emptyPlan, 10)).toBe(false);
    expect(isSessionPlanStale(unfinishedPlan, null)).toBe(false);
    expect(isSessionPlanStale(unfinishedPlan, undefined)).toBe(false);
    expect(isSessionPlanStale(unfinishedPlan, Number.NaN)).toBe(false);
    expect(isSessionPlanStale({ entries: unfinishedPlan.entries, turnIndex: undefined }, 10)).toBe(
      false,
    );

    // Completed plans are never stale regardless of turn gap
    expect(isSessionPlanStale(completedPlan, 1)).toBe(false);
    expect(isSessionPlanStale(completedPlan, 3)).toBe(false);
    expect(isSessionPlanStale(completedPlan, 20)).toBe(false);

    // Unfinished plan turn gap edge cases: 0, 1 -> false; >= 2 -> true
    expect(isSessionPlanStale(unfinishedPlan, 2)).toBe(false); // gap 0
    expect(isSessionPlanStale(unfinishedPlan, 3)).toBe(false); // gap 1
    expect(isSessionPlanStale(unfinishedPlan, 4)).toBe(true); // gap 2
    expect(isSessionPlanStale(unfinishedPlan, 7)).toBe(true); // gap 5

    // Rollover carried plan (turnIndex = 0)
    expect(isSessionPlanStale(rolloverPlan, 0)).toBe(false); // gap 0
    expect(isSessionPlanStale(rolloverPlan, 1)).toBe(false); // gap 1
    expect(isSessionPlanStale(rolloverPlan, 2)).toBe(true); // gap 2

    // Custom threshold
    expect(isSessionPlanStale(unfinishedPlan, 4, 3)).toBe(false);
    expect(isSessionPlanStale(unfinishedPlan, 5, 3)).toBe(true);
  });

  it("clearSessionPlan clears latestPlan idempotently, emits durable removed plan_update, and preserves rollback restoration", () => {
    const { eventBus, orch, bot } = setupOrchestrator();
    const durableEvents: DurableEventBroadcast[] = [];
    eventBus.onDurable((evt) => durableEvents.push(evt));

    // Unknown session -> null
    expect(orch.clearSessionPlan("sess_nonexistent")).toBeNull();

    const sess = orch.createSession({ botId: bot.id });

    // Turn 1 emits a 3-step unfinished plan
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "clear-plan-t1",
      sessionId: sess.id,
      userPrompt: "Start multi-step migration",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        planId: "plan-mig",
        entries: [
          { content: "Step 1: Backup schema", status: "completed", priority: "high" },
          { content: "Step 2: Run migration", status: "in_progress", priority: "high" },
          { content: "Step 3: Verify rows", status: "pending", priority: "medium" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 done" },
    });

    // Advance through Turn 2 and Turn 3 without updating plan (gap = 3 - 1 = 2)
    for (const n of [2, 3]) {
      const tn = orch.submitTurn({
        callerId: "test",
        requestId: `clear-plan-t${n}`,
        sessionId: sess.id,
        userPrompt: `Follow-up question ${n}`,
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: tn.runId,
        generation: tn.generation,
        event: { type: "done", finalText: `Reply ${n}` },
      });
    }

    const beforeClear = orch.getSession(sess.id)!;
    expect(beforeClear.turnCount).toBe(3);
    expect(beforeClear.latestPlan?.turnIndex).toBe(1);
    expect(isSessionPlanStale(beforeClear.latestPlan, beforeClear.turnCount)).toBe(true);

    // Clear the stale plan
    durableEvents.length = 0;
    const clearRes1 = orch.clearSessionPlan(sess.id);
    expect(clearRes1).not.toBeNull();
    expect(clearRes1!.cleared).toBe(true);
    expect(clearRes1!.session.latestPlan).toBeNull();
    expect(clearRes1!.event?.kind).toBe("plan_update");
    expect(clearRes1!.event?.turnIndex).toBe(3);
    expect(clearRes1!.event?.payload).toMatchObject({
      type: "plan_update",
      entries: [],
      removed: true,
      source: "system",
      snapshot: null,
    });
    expect(durableEvents).toHaveLength(1);
    expect(durableEvents[0]?.kind).toBe("plan_update");
    expect(orch.getSession(sess.id)?.latestPlan).toBeNull();

    // Idempotent second call
    durableEvents.length = 0;
    const clearRes2 = orch.clearSessionPlan(sess.id);
    expect(clearRes2).not.toBeNull();
    expect(clearRes2!.cleared).toBe(false);
    expect(clearRes2!.event).toBeUndefined();
    expect(clearRes2!.session.latestPlan).toBeNull();
    expect(durableEvents).toHaveLength(0);

    // Rollback integrity: rolling back to Turn 1 restores Turn 1's plan snapshot cleanly
    const rolledBack = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 1,
      supportsNativeRollback: false,
    });
    expect(rolledBack.turnCount).toBe(1);
    expect(rolledBack.latestPlan).not.toBeNull();
    expect(rolledBack.latestPlan?.planId).toBe("plan-mig");
    expect(rolledBack.latestPlan?.turnIndex).toBe(1);
    expect(rolledBack.latestPlan?.entries).toHaveLength(3);
    expect(rolledBack.latestPlan?.entries[1]?.status).toBe("in_progress");
  });

  it("rollover skips stale unfinished plans (turnCount - turnIndex >= 2) while carrying fresh unfinished plans (< 2)", () => {
    const { coreDb, orch, bot } = setupOrchestrator();

    // Case A: Stale unfinished plan (plan at turn 1, session at turn 3 -> gap 2) is NOT carried over
    const staleSess = orch.createSession({ botId: bot.id, title: "Stale Plan Session" });
    const st1 = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-stale-t1",
      sessionId: staleSess.id,
      userPrompt: "Start stale task",
    });
    orch.ingestTurnEvent({
      sessionId: staleSess.id,
      runId: st1.runId,
      generation: st1.generation,
      event: {
        type: "plan_update",
        planId: "plan-stale",
        entries: [
          { content: "Completed old step", status: "completed", priority: "high" },
          { content: "Abandoned stale step", status: "in_progress", priority: "high" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: staleSess.id,
      runId: st1.runId,
      generation: st1.generation,
      event: { type: "done", finalText: "Done turn 1" },
    });

    for (const n of [2, 3]) {
      const tn = orch.submitTurn({
        callerId: "test",
        requestId: `rollover-stale-t${n}`,
        sessionId: staleSess.id,
        userPrompt: `Unrelated chatter ${n}`,
      });
      orch.ingestTurnEvent({
        sessionId: staleSess.id,
        runId: tn.runId,
        generation: tn.generation,
        event: { type: "done", finalText: `Chatter reply ${n}` },
      });
    }

    // Trigger hard rollover on next turn
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(staleSess.id);
    const staleRolled = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-stale-t4",
      sessionId: staleSess.id,
      userPrompt: "Continue in fresh chapter",
    });
    expect(staleRolled.rolledOverFrom).toBe(staleSess.id);
    const staleSuccessor = orch.getSession(staleRolled.sessionId)!;
    expect(staleSuccessor.latestPlan).toBeNull();
    expect(staleSuccessor.continuityBrief ?? "").not.toContain("Unfinished Plan Steps:");
    expect(staleSuccessor.continuityBrief ?? "").not.toContain("Abandoned stale step");

    // Case B: Fresh unfinished plan (plan at turn 1, session at turn 2 -> gap 1 < 2) IS carried over
    const freshSess = orch.createSession({ botId: bot.id });
    const ft1 = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-fresh-t1",
      sessionId: freshSess.id,
      userPrompt: "Start fresh task",
    });
    orch.ingestTurnEvent({
      sessionId: freshSess.id,
      runId: ft1.runId,
      generation: ft1.generation,
      event: {
        type: "plan_update",
        planId: "plan-fresh",
        entries: [
          { content: "Completed fresh step", status: "completed", priority: "high" },
          { content: "Active fresh step", status: "in_progress", priority: "high" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: freshSess.id,
      runId: ft1.runId,
      generation: ft1.generation,
      event: { type: "done", finalText: "Done turn 1" },
    });

    const ft2 = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-fresh-t2",
      sessionId: freshSess.id,
      userPrompt: "Continue step 2",
    });
    orch.ingestTurnEvent({
      sessionId: freshSess.id,
      runId: ft2.runId,
      generation: ft2.generation,
      event: { type: "done", finalText: "Done turn 2" },
    });

    // gap = 2 - 1 = 1 < 2 -> still fresh!
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(freshSess.id);
    const freshRolled = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-fresh-t3",
      sessionId: freshSess.id,
      userPrompt: "Rollover while plan is fresh",
    });
    expect(freshRolled.rolledOverFrom).toBe(freshSess.id);
    const freshSuccessor = orch.getSession(freshRolled.sessionId)!;
    expect(freshSuccessor.latestPlan).not.toBeNull();
    expect(freshSuccessor.latestPlan?.turnIndex).toBe(0);
    expect(freshSuccessor.latestPlan?.priorCompletedCount).toBe(1);
    expect(freshSuccessor.latestPlan?.entries.map((e) => e.content)).toEqual(["Active fresh step"]);
  });
});
