import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV50,
  classifyTurnWakeParentCaller,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("v50 delegation parent wakeup control (CoreEngine)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function setupOrchestrator() {
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);
    cleanups.push(() => db.close());

    orch.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-1",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: ["/tmp"],
      status: "online",
    });
    const coordinator = orch.createBot({
      name: "coordinator",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/tmp",
    });
    const worker = orch.createBot({
      name: "worker",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/tmp",
    });
    return { db, bus, orch, coordinator, worker };
  }

  function completeJob(orch: CoreOrchestrator, sessionId: string, runId: string, generation = 1, text = "Done.") {
    orch.ingestTurnEvent({
      sessionId,
      runId,
      generation,
      event: { type: "done", finalText: text },
    });
  }

  it("applies migration v50 idempotently on pre-v50 DBs and exposes SCHEMA_VERSION >= 50", () => {
    const raw = new DatabaseSync(":memory:");
    cleanups.push(() => raw.close());
    raw.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'idle');
      CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, session_id TEXT NOT NULL, state TEXT NOT NULL);
      INSERT INTO sessions (id, status) VALUES ('sess_legacy', 'idle');
      INSERT INTO jobs (id, run_id, session_id, state) VALUES ('job_legacy', 'run_legacy', 'sess_legacy', 'succeeded');
    `);

    applyMigrationV50(raw);
    applyMigrationV50(raw); // idempotent second call

    const sessRow = raw
      .prepare("SELECT parent_wakeup_mode FROM sessions WHERE id = 'sess_legacy'")
      .get() as { parent_wakeup_mode: string };
    expect(sessRow.parent_wakeup_mode).toBe("delegated_only");

    const jobRow = raw
      .prepare("SELECT caller_id, wake_parent FROM jobs WHERE id = 'job_legacy'")
      .get() as { caller_id: string | null; wake_parent: number | null };
    expect(jobRow.caller_id).toBeNull();
    expect(jobRow.wake_parent).toBeNull();

    const fresh = new CoreDatabase(":memory:");
    cleanups.push(() => fresh.close());
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(50);
    const verRow = fresh.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(Number(verRow.value)).toBe(SCHEMA_VERSION);
    const fkErrors = fresh.db.prepare("PRAGMA foreign_key_check").all();
    expect(fkErrors).toHaveLength(0);
  });

  it("classifies delegated, continuation/recovery, and direct human callerIds accurately", () => {
    for (const cid of [
      "delegate",
      "delegate:sess_1",
      "delegate_batch:batch_1:sess_1",
      "session_send:sess_1",
      "hub:recipe:audit",
      "hub:recipe_wakeup",
    ]) {
      expect(classifyTurnWakeParentCaller(cid), cid).toBe("delegated");
    }

    for (const cid of [
      "hub:decision_resume",
      "hub:browser_takeover",
      "hub:child_wakeup",
      "hub:external_delegation_wakeup",
      "cron:cj_123",
      "hub:lifecycle_resume",
      "hub:steer_recovery",
      "hub:session_queue",
      "http:retry",
      "needs-you-retry",
      "http:compact",
    ]) {
      expect(classifyTurnWakeParentCaller(cid), cid).toBe("inherit");
    }

    for (const cid of [
      "http",
      "http:queue",
      "http:queue_resume",
      "channel:feishu",
      "channel:telegram",
      "nous-cockpit",
      "cli",
    ]) {
      expect(classifyTurnWakeParentCaller(cid), cid).toBe("direct");
    }
  });

  it("attributes jobs.wake_parent by turn origin, inherits across continuations & legacy NULL jobs, and preserves mode across rollover", () => {
    const { db, orch, coordinator, worker } = setupOrchestrator();
    const parent = orch.createSession({ botId: coordinator.id, title: "Parent" });
    const child = orch.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Delegated Child",
    });
    expect(child.parentWakeupMode).toBe("delegated_only");

    // Non-delegation root session always gets wake_parent = 0
    const rootTurn = orch.submitTurn({
      callerId: "delegate:fake",
      requestId: "root-1",
      sessionId: parent.id,
      userPrompt: "Root prompt",
    });
    expect(orch.getJobWakeupInfo(parent.id, rootTurn.runId)?.wakeParent).toBe(0);
    completeJob(orch, parent.id, rootTurn.runId);

    // Turn 1: delegated -> wake_parent = 1
    const t1 = orch.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "c-t1",
      sessionId: child.id,
      userPrompt: "Do delegated task",
    });
    expect(orch.getJobWakeupInfo(child.id, t1.runId)).toMatchObject({
      callerId: `delegate:${parent.id}`,
      wakeParent: 1,
    });
    completeJob(orch, child.id, t1.runId);

    // Continuation after delegated Turn 1 -> inherits 1
    const t1Resume = orch.submitTurn({
      callerId: "hub:decision_resume",
      requestId: "c-t1-resume",
      sessionId: child.id,
      userPrompt: "Decision answered",
    });
    expect(orch.getJobWakeupInfo(child.id, t1Resume.runId)?.wakeParent).toBe(1);
    completeJob(orch, child.id, t1Resume.runId);

    // Direct owner follow-up Turn 2 -> wake_parent = 0
    const t2 = orch.submitTurn({
      callerId: "http",
      requestId: "c-t2",
      sessionId: child.id,
      userPrompt: "Owner direct follow-up",
    });
    expect(orch.getJobWakeupInfo(child.id, t2.runId)).toMatchObject({
      callerId: "http",
      wakeParent: 0,
    });
    completeJob(orch, child.id, t2.runId);

    // Continuation (cron wakeup / grandchild wakeup / retry) after owner Turn 2 -> inherits 0!
    const t2Cron = orch.submitTurn({
      callerId: "cron:wk_owner",
      requestId: "c-t2-cron",
      sessionId: child.id,
      userPrompt: "Scheduled follow-up from owner turn",
    });
    expect(orch.getJobWakeupInfo(child.id, t2Cron.runId)?.wakeParent).toBe(0);
    completeJob(orch, child.id, t2Cron.runId);

    // Legacy pre-v50 NULL wake_parent job -> continuation falls back to 1
    db.db.prepare("UPDATE jobs SET wake_parent = NULL WHERE run_id = ?").run(t2Cron.runId);
    const tLegacyResume = orch.submitTurn({
      callerId: "http:retry",
      requestId: "c-legacy-retry",
      sessionId: child.id,
      userPrompt: "Retry legacy job",
    });
    expect(orch.getJobWakeupInfo(child.id, tLegacyResume.runId)?.wakeParent).toBe(1);
    completeJob(orch, child.id, tLegacyResume.runId);

    // Switch child to muted, trigger rollover, and verify muted persists on successor!
    const mutedChild = orch.updateSession(child.id, { parentWakeupMode: "muted" });
    expect(mutedChild?.parentWakeupMode).toBe("muted");
    db.db
      .prepare("UPDATE sessions SET last_turn_context_tokens = context_window_tokens WHERE id = ?")
      .run(child.id);
    const rolledTurn = orch.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "c-rollover",
      sessionId: child.id,
      userPrompt: "Triggers rollover",
    });
    expect(rolledTurn.rolledOverFrom).toBe(child.id);
    const successor = orch.getSession(rolledTurn.sessionId)!;
    expect(successor.parentWakeupMode).toBe("muted");
    expect(orch.getJobWakeupInfo(successor.id, rolledTurn.runId)?.wakeParent).toBe(0);
  });

  it("keeps parent derivedState & completion-callbacks calm for muted or owner-taken-over child turns, and guards open delegation_batches", () => {
    const { orch, coordinator, worker } = setupOrchestrator();
    const parent = orch.createSession({ botId: coordinator.id, title: "Parent" });

    // 1. Muted child running -> parent stays idle (NOT waiting_delegation) & completion-callbacks not blocked
    const mutedChild = orch.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      parentWakeupMode: "muted",
      title: "Muted Handoff",
    });
    const mTurn = orch.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "m-1",
      sessionId: mutedChild.id,
      userPrompt: "One-way handoff",
    });
    expect(orch.getJobWakeupInfo(mutedChild.id, mTurn.runId)?.wakeParent).toBe(0);

    const parentStateMuted = orch.computeSessionDerivedState(parent.id);
    expect(parentStateMuted?.derivedState).toBe("idle");
    expect(parentStateMuted?.activeDelegationsCount).toBe(0);
    expect(orch.hasPendingAsyncContinuation(parent.id).waiting).toBe(false);

    // 2. Delegated child running Turn 1 (wake_parent = 1) -> parent IS waiting_delegation
    const child = orch.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Active Child",
    });
    const dTurn = orch.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "d-1",
      sessionId: child.id,
      userPrompt: "Delegated Turn 1",
    });
    const parentStateWaiting = orch.computeSessionDerivedState(parent.id);
    expect(parentStateWaiting?.derivedState).toBe("waiting_delegation");
    expect(parentStateWaiting?.activeDelegationsCount).toBe(1);
    expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
      waiting: true,
      reason: "active_child_delegation",
    });

    // Complete Turn 1, then owner starts Turn 2 (wake_parent = 0) -> parent stays idle!
    completeJob(orch, child.id, dTurn.runId);
    const ownerTurn = orch.submitTurn({
      callerId: "http",
      requestId: "d-owner-2",
      sessionId: child.id,
      userPrompt: "Owner direct follow-up",
    });
    expect(orch.getJobWakeupInfo(child.id, ownerTurn.runId)?.wakeParent).toBe(0);
    const parentStateOwnerFollowup = orch.computeSessionDerivedState(parent.id);
    expect(parentStateOwnerFollowup?.derivedState).toBe("idle");
    expect(parentStateOwnerFollowup?.activeDelegationsCount).toBe(0);
    expect(orch.hasPendingAsyncContinuation(parent.id).waiting).toBe(false);
    completeJob(orch, child.id, ownerTurn.runId);

    // 3. Batch deadlock guard: uncompleted child in open delegation_batches keeps wake_parent = 1 on owner turn
    const batchChild = orch.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Batch Child",
    });
    orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [batchChild.id],
    });
    const batchOwnerTurn = orch.submitTurn({
      callerId: "http",
      requestId: "batch-owner-1",
      sessionId: batchChild.id,
      userPrompt: "Owner intervenes mid-batch",
    });
    expect(orch.getJobWakeupInfo(batchChild.id, batchOwnerTurn.runId)?.wakeParent).toBe(1);
  });
});
