import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV22,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

function seedSession(orch: CoreOrchestrator) {
  orch.upsertNode({
    id: "node-cb-1",
    name: "Target Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-cb-1",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  const bot = orch.createBot({
    name: "MaintainerBot",
    defaultNodeId: "node-cb-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    permissionPolicy: "L1",
    homeDir: "/workspaces/target",
    tokenBudgetPerRoot: 0,
  });
  const session = orch.createSession({
    botId: bot.id,
    title: "Target Federated Session",
    branchName: "feat/callback-v22",
  });
  return { bot, session };
}

describe("@nous/core-engine SQLite v22: session_completion_callbacks, rollover migration & outbox serialization", () => {
  it("applies v22 migration cleanly and idempotently with zero PRAGMA foreign_key_check errors and SCHEMA_VERSION = 22", () => {
    const standalone = new DatabaseSync(":memory:");
    try {
      standalone.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY);");
      applyMigrationV22(standalone);
      applyMigrationV22(standalone);

      const cols = (
        standalone.prepare("PRAGMA table_info(session_completion_callbacks)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(cols).toEqual([
        "id",
        "session_id",
        "callback_url",
        "callback_token",
        "last_sent_step_count",
        "last_sent_at",
        "terminal_sent_at",
        "created_at",
        "updated_at",
      ]);

      const indexes = (
        standalone
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain("idx_session_completion_callbacks_session");

      const fkCheck = standalone.prepare("PRAGMA foreign_key_check").all();
      expect(fkCheck).toEqual([]);
    } finally {
      standalone.close();
    }

    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(22);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(meta.value)).toBeGreaterThanOrEqual(22);
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  }, 20_000);

  it("supports callback CRUD, rejects unsafe URLs/empty tokens, throttles progress callbacks, retires pending progress on terminal, and wipes callback_token on terminal delivery", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { session } = seedSession(orch);

      // Unsafe URL or empty token rejected
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "javascript:alert(1)",
          token: "extcb_123",
        }),
      ).toThrow();
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "https://user:pass@caller.example.com/api/v1/federation/callbacks/extdel_1",
          token: "extcb_123",
        }),
      ).toThrow();
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
          token: "   ",
        }),
      ).toThrow();

      // Register & idempotent token refresh for same (sessionId, callbackUrl)
      const cb1 = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
        token: "extcb_first_token",
        now: 1_000,
      });
      const cb1Updated = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
        token: "extcb_refreshed_token",
        now: 1_500,
      });
      expect(cb1Updated.id).toBe(cb1.id);
      expect(cb1Updated.callbackToken).toBe("extcb_refreshed_token");
      expect(orch.listSessionCompletionCallbacks(session.id, { activeOnly: true })).toHaveLength(1);

      // First step advance enqueues immediately (last_sent_at was null)
      const p1 = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: session.id,
        generation: 1,
        stepCount: 1,
        branchName: "feat/callback-v22",
        minIntervalMs: 15_000,
        now: 2_000,
      });
      expect(p1).toHaveLength(1);

      // Verify callback_token is NEVER persisted in outbox_effects.payload_json
      const rawOutbox = coreDb.db
        .prepare("SELECT payload_json, status FROM outbox_effects WHERE id = ?")
        .get(p1[0]!) as { payload_json: string; status: string };
      expect(rawOutbox.payload_json).not.toContain("extcb_refreshed_token");
      expect(JSON.parse(rawOutbox.payload_json)).toMatchObject({
        callbackId: cb1.id,
        sessionId: session.id,
        terminal: false,
        body: { status: "running", stepCount: 1, branchName: "feat/callback-v22" },
      });

      // Step 2 within 15s throttle window -> skipped
      const p2 = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: session.id,
        generation: 1,
        stepCount: 2,
        minIntervalMs: 15_000,
        now: 10_000,
      });
      expect(p2).toEqual([]);

      // Enqueueing terminal callback retires superseded pending progress effect and inserts terminal effect
      const term = orch.enqueueFederationTerminalCallbacksForSession({
        sessionId: session.id,
        generation: 1,
        status: "completed",
        stepCount: 4,
        summary: "Finished cleanly",
        branchName: "feat/callback-v22",
        prUrl: "https://github.com/example/nous/pull/77",
        now: 12_000,
      });
      expect(term).toHaveLength(1);

      const retiredProgress = coreDb.db
        .prepare("SELECT status FROM outbox_effects WHERE id = ?")
        .get(p1[0]!) as { status: string };
      expect(retiredProgress.status).toBe("retired");

      // Duplicate terminal call while terminal effect is pending -> deduplicated
      const dupTerm = orch.enqueueFederationTerminalCallbacksForSession({
        sessionId: session.id,
        generation: 1,
        status: "cancelled",
        stepCount: 4,
        now: 12_500,
      });
      expect(dupTerm).toEqual([]);

      // Claiming outbox delivers terminal effect, then marking delivered wipes callback_token = ""
      const claimed = orch.claimPendingOutbox("channel", 10, 12_600);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.effectType).toBe("federation.notify_callback");
      expect(JSON.stringify(claimed[0]!.payload)).not.toContain("extcb_refreshed_token");

      expect(orch.markSessionCompletionCallbackTerminalDelivered(cb1.id, 13_000)).toBe(true);
      const afterWipe = orch.getSessionCompletionCallback(cb1.id)!;
      expect(afterWipe.terminalSentAt).toBe(13_000);
      expect(afterWipe.callbackToken).toBe("");
      expect(orch.listSessionCompletionCallbacks(session.id, { activeOnly: true })).toEqual([]);
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });

  it("atomically migrates active completion callbacks to successor session during hard rollover while leaving delivered rows on predecessor", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { session } = seedSession(orch);

      // Register one delivered (historical) callback and one active callback
      const deliveredCb = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_old",
        token: "extcb_old_token",
        now: 1_000,
      });
      orch.markSessionCompletionCallbackTerminalDelivered(deliveredCb.id, 1_500);

      const activeCb = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_live",
        token: "extcb_live_token",
        now: 2_000,
      });

      // Push session over 80% context window so next submitTurn triggers automatic hard rollover
      coreDb.db
        .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
        .run(session.id);

      const receipt = orch.submitTurn({
        callerId: "test",
        requestId: "req-rollover-cb-1",
        sessionId: session.id,
        userPrompt: "Continue after rollover",
        cwd: "/workspaces/target",
      });

      expect(receipt.rolledOverFrom).toBe(session.id);
      expect(receipt.sessionId).not.toBe(session.id);

      // Active callback migrated to successor; delivered callback stayed on predecessor
      const oldCbs = orch.listSessionCompletionCallbacks(session.id);
      expect(oldCbs.map((c) => c.id)).toEqual([deliveredCb.id]);
      expect(oldCbs[0]!.callbackToken).toBe("");

      const newCbs = orch.listSessionCompletionCallbacks(receipt.sessionId);
      expect(newCbs.map((c) => c.id)).toEqual([activeCb.id]);
      expect(newCbs[0]!.callbackToken).toBe("extcb_live_token");
      expect(newCbs[0]!.terminalSentAt).toBeNull();

      // Submitting a follow-up turn with completionCallback on rolled-over successor attaches atomically
      // without leaking callback token into session_events, mutation_receipts, or turn outbox
      const turn2Sess = orch.createSession({ botId: session.botId, title: "Turn Callback Atomic" });
      const t2 = orch.submitTurn({
        callerId: "test",
        requestId: "req-turn-cb-atomic",
        sessionId: turn2Sess.id,
        userPrompt: "Run task",
        cwd: "/workspaces/target",
        completionCallback: {
          url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_atomic",
          token: "extcb_super_secret_atomic_token",
        },
      });
      expect(JSON.stringify(t2)).not.toContain("extcb_super_secret_atomic_token");

      const allEventsRaw = JSON.stringify(
        coreDb.db.prepare("SELECT payload_json FROM session_events WHERE session_id = ?").all(turn2Sess.id),
      );
      expect(allEventsRaw).not.toContain("extcb_super_secret_atomic_token");

      const allReceiptsRaw = JSON.stringify(
        coreDb.db.prepare("SELECT receipt_json FROM mutation_receipts WHERE request_id = ?").all("req-turn-cb-atomic"),
      );
      expect(allReceiptsRaw).not.toContain("extcb_super_secret_atomic_token");

      const turnOutboxRaw = JSON.stringify(
        coreDb.db.prepare("SELECT payload_json FROM outbox_effects WHERE session_id = ?").all(turn2Sess.id),
      );
      expect(turnOutboxRaw).not.toContain("extcb_super_secret_atomic_token");

      const registeredOnTurn2 = orch.listSessionCompletionCallbacks(turn2Sess.id, { activeOnly: true });
      expect(registeredOnTurn2).toHaveLength(1);
      expect(registeredOnTurn2[0]!.callbackToken).toBe("extcb_super_secret_atomic_token");

      // Deleting session cleans up completion callbacks cleanly
      orch.deleteSession(turn2Sess.id);
      expect(orch.listSessionCompletionCallbacks(turn2Sess.id)).toEqual([]);
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });

  it("detects pending async continuations accurately across child sessions, batches, child reports, wakeups, decisions, browser takeovers, and chained external delegations", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { bot, session: parent } = seedSession(orch);

      // Baseline idle session with no async work -> not waiting
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });
      expect(orch.hasPendingAsyncContinuation("sess_nonexistent")).toEqual({ waiting: false });

      // 1. Active delegated child session (running / awaiting_approval / checkpointing / paused)
      const child = orch.createSession({
        botId: bot.id,
        parentSessionId: parent.id,
        title: "QA Child",
      });
      // Idle child does NOT block
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      for (const activeStatus of ["running", "awaiting_approval", "checkpointing", "paused"] as const) {
        coreDb.db
          .prepare("UPDATE sessions SET status = ? WHERE id = ?")
          .run(activeStatus, child.id);
        expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
          waiting: true,
          reason: "active_child_delegation",
        });
      }

      // Completed (idle), closed, or failed child does NOT block
      coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(child.id);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // Rolled-over child whose successor is still running DOES block
      coreDb.db
        .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
        .run(child.id);
      const childTurn = orch.submitTurn({
        callerId: `delegate:${parent.id}`,
        requestId: "req-child-rollover-1",
        sessionId: child.id,
        userPrompt: "Continue child after rollover",
        cwd: "/workspaces/target",
      });
      expect(childTurn.rolledOverFrom).toBe(child.id);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "active_child_delegation",
      });

      // Mark rolled-over child failed -> no longer active -> not waiting
      orch.ingestTurnEvent({
        sessionId: childTurn.sessionId,
        runId: childTurn.runId,
        generation: 1,
        event: { type: "error", code: "CHILD_FAILED", message: "Child failed", retryable: false },
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 2. Open delegation batch blocks until flushed/completed/cancelled
      const batchChild1 = orch.createSession({
        botId: bot.id,
        parentSessionId: parent.id,
        title: "Batch Child 1",
      });
      const batchChild2 = orch.createSession({
        botId: bot.id,
        parentSessionId: parent.id,
        title: "Batch Child 2",
      });
      const batch = orch.createDelegationBatch({
        parentSessionId: parent.id,
        wakePolicy: "wait_all",
        expectedSessions: [batchChild1.id, batchChild2.id],
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "open_delegation_batch",
      });
      orch.recordBatchChildCompletion(batch.id, batchChild1.id, "succeeded");
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "open_delegation_batch",
      });
      orch.recordBatchChildCompletion(batch.id, batchChild2.id, "succeeded");
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 3. Undelivered pending child report blocks until consumed
      const report = orch.enqueuePendingChildReport({
        parentSessionId: parent.id,
        childSessionId: batchChild1.id,
        botName: "MaintainerBot",
        status: "succeeded",
        summaryText: "Child finished",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_child_report",
      });
      orch.markPendingChildReportsConsumed([report.id]);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 4. Unfired one-shot wakeup blocks; recurring cron & fired/cancelled one-shot do NOT
      const recurring = orch.createCronJob({
        name: "Recurring Check",
        scheduleMode: "recurring",
        cronExpr: "*/5 * * * *",
        sessionId: parent.id,
        prompt: "Periodic check",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      const wakeup = orch.createCronJob({
        name: "Delayed Resume",
        scheduleMode: "once",
        runAt: Date.now() + 60_000,
        sessionId: parent.id,
        prompt: "Resume after delay",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_one_shot_wakeup",
      });
      orch.cancelOneShotWakeup(wakeup.id, { sessionId: parent.id });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });
      orch.deleteCronJob(recurring.id);

      // 5. Pending decision (and answered-but-undispatched decision) blocks until resume dispatched or dismissed
      const decision = orch.createDecisionRequest({
        sessionId: parent.id,
        title: "Choose deployment strategy",
        question: "Proceed with canary?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_decision",
      });
      orch.answerDecisionRequest(decision.id, { selectedOptionIds: ["yes"] });
      // Answered while resume not yet dispatched -> still pending continuation
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_decision",
      });
      orch.markDecisionResumeDispatched(decision.id);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      const dismissedDec = orch.createDecisionRequest({
        sessionId: parent.id,
        title: "Optional confirm",
        question: "Continue?",
        options: [
          { id: "ok", label: "OK" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      orch.dismissDecisionRequest(dismissedDec.id);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 6. Active browser takeover blocks until resolved & resume dispatched
      const takeover = orch.createBrowserTakeover({
        sessionId: parent.id,
        nodeId: "node-cb-1",
        profileId: "default",
        origin: "bot_request",
        reason: "SSO login needed",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_browser_takeover",
      });
      orch.resolveBrowserTakeover(takeover.id, {
        status: "completed",
        resolvedBy: "owner",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "pending_browser_takeover",
      });
      orch.markTakeoverResumeDispatched(takeover.id);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 7. Chained external delegation: ONLY blocks when running/pending AND wakeParentOnComplete = true
      const nonWakingExt = orch.createExternalDelegation({
        parentSessionId: parent.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "RemoteWorker",
        remoteSessionId: "sess_remote_nowake",
        title: "Fire-and-forget external task",
        wakePolicy: "immediate",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: false,
      });
      expect(nonWakingExt.record.wakeParentOnComplete).toBe(false);
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      const wakingExt = orch.createExternalDelegation({
        parentSessionId: parent.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "RemoteWorker",
        remoteSessionId: "sess_remote_wake",
        title: "Blocking external task",
        wakePolicy: "immediate",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: true,
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({
        waiting: true,
        reason: "active_external_delegation",
      });

      orch.updateExternalDelegation(wakingExt.record.id, {
        status: "completed",
        summary: "Remote task completed",
      });
      expect(orch.hasPendingAsyncContinuation(parent.id)).toEqual({ waiting: false });

      // 8. Forced progress callback (`minIntervalMs: 0, force: true`) updates summary & supersedes stale pending progress without wiping token
      const cb = orch.registerSessionCompletionCallback({
        sessionId: parent.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_defer",
        token: "extcb_keep_alive_token",
        now: 10_000,
      });
      const firstProg = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: parent.id,
        generation: 1,
        stepCount: 2,
        minIntervalMs: 15_000,
        now: 11_000,
      });
      expect(firstProg).toHaveLength(1);

      const syntheticSecret = ["ghp", "_progressSecret1234567890"].join("");
      const forcedProg = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: parent.id,
        generation: 1,
        stepCount: 2, // same stepCount as last sent!
        summary: `Waiting for child QA (redacted ${syntheticSecret})`,
        branchName: "feat/callback-v22",
        minIntervalMs: 0,
        force: true,
        now: 11_050,
      });
      expect(forcedProg).toHaveLength(1);
      const retiredOld = coreDb.db
        .prepare("SELECT status FROM outbox_effects WHERE id = ?")
        .get(firstProg[0]!) as { status: string };
      expect(retiredOld.status).toBe("retired");

      const forcedRow = coreDb.db
        .prepare("SELECT payload_json FROM outbox_effects WHERE id = ?")
        .get(forcedProg[0]!) as { payload_json: string };
      expect(forcedRow.payload_json).not.toContain(syntheticSecret);
      expect(forcedRow.payload_json).not.toContain("extcb_keep_alive_token");
      expect(JSON.parse(forcedRow.payload_json)).toMatchObject({
        callbackId: cb.id,
        terminal: false,
        body: {
          status: "running",
          stepCount: 2,
          branchName: "feat/callback-v22",
        },
      });
      expect(JSON.parse(forcedRow.payload_json).body.summary).toContain("Waiting for child QA");

      const cbAfterProgress = orch.getSessionCompletionCallback(cb.id)!;
      expect(cbAfterProgress.terminalSentAt).toBeNull();
      expect(cbAfterProgress.callbackToken).toBe("extcb_keep_alive_token");

      // 9. Forced progress callback MUST NOT be dropped when an earlier non-terminal progress
      //    callback is currently inflight; OutboxService serializes delivery per session, while a
      //    queued/inflight terminal callback still blocks any forced progress ping.
      const claimedFirst = orch.claimPendingOutbox("channel", 10, 11_060);
      expect(claimedFirst).toHaveLength(1);
      expect(claimedFirst[0]!.id).toBe(forcedProg[0]!);
      expect(claimedFirst[0]!.status).toBe("inflight");

      // Non-forced progress still skips while prior progress is inflight
      expect(
        orch.enqueueFederationProgressCallbacksIfDue({
          sessionId: parent.id,
          generation: 1,
          stepCount: 3,
          minIntervalMs: 0,
          now: 11_070,
        }),
      ).toEqual([]);

      // Forced progress enqueues cleanly behind the inflight progress callback
      const forcedBehindInflight = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: parent.id,
        generation: 1,
        stepCount: 3,
        summary: "Turn 1 complete: waiting for ChildBot QA verdict.",
        minIntervalMs: 0,
        force: true,
        now: 11_080,
      });
      expect(forcedBehindInflight).toHaveLength(1);

      // Per-session barrier holds the newly queued progress until the inflight one finishes
      expect(orch.claimPendingOutbox("channel", 10, 11_090)).toEqual([]);
      orch.markOutboxDone(claimedFirst[0]!.id);

      const claimedSecond = orch.claimPendingOutbox("channel", 10, 11_100);
      expect(claimedSecond).toHaveLength(1);
      expect(claimedSecond[0]!.id).toBe(forcedBehindInflight[0]!);
      expect(claimedSecond[0]!.payload).toMatchObject({
        callbackId: cb.id,
        terminal: false,
        body: {
          status: "running",
          stepCount: 3,
          summary: "Turn 1 complete: waiting for ChildBot QA verdict.",
        },
      });
      orch.markOutboxDone(claimedSecond[0]!.id);

      // Once a terminal callback is queued/inflight, even force: true must NEVER enqueue progress
      const termIds = orch.enqueueFederationTerminalCallbacksForSession({
        sessionId: parent.id,
        generation: 1,
        status: "completed",
        stepCount: 4,
        summary: "Final turn done",
        now: 11_200,
      });
      expect(termIds).toHaveLength(1);
      expect(
        orch.enqueueFederationProgressCallbacksIfDue({
          sessionId: parent.id,
          generation: 1,
          stepCount: 4,
          summary: "Should not queue after terminal",
          minIntervalMs: 0,
          force: true,
          now: 11_210,
        }),
      ).toEqual([]);
    } finally {
      coreDb.close();
    }
  });
});
