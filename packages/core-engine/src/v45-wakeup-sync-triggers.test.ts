import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { applyMigrationV45 } from "./migrations/v45-wakeup-sync-triggers.js";
import { CoreOrchestrator } from "./orchestrator.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFixture(dbPath = ":memory:") {
  const coreDb = new CoreDatabase(dbPath);
  const orch = new CoreOrchestrator(coreDb);
  const node = orch.upsertNode({
    id: "node-v45",
    name: "V45 Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-v45",
    allowedRoots: ["/tmp"],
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
    name: "v45-bot",
    defaultNodeId: node.id,
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5",
    homeDir: "/tmp/v45-bot",
  });
  const session = orch.createSession({
    botId: bot.id,
    nodeId: node.id,
    title: "Wakeup Trigger Session",
  });
  return { coreDb, orch, node, bot, session };
}

describe("v45 migration: cron_jobs one-shot wakeup & delegation sync_changelog triggers", () => {
  it("bumps SCHEMA_VERSION to >= 45, runs idempotently, and passes PRAGMA foreign_key_check", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v45-sync-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "hub.sqlite");

    const db1 = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(45);
      const verRow = db1.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(verRow.value)).toBe(SCHEMA_VERSION);

      // Re-running v45 standalone is 100% idempotent
      applyMigrationV45(db1.db);
      applyMigrationV45(db1.db);

      const fkErrors = db1.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkErrors).toEqual([]);

      const triggers = db1.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_sync_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      const triggerNames = triggers.map((t) => t.name);
      expect(triggerNames).toContain("trg_sync_cron_wakeups_insert");
      expect(triggerNames).toContain("trg_sync_cron_wakeups_update");
      expect(triggerNames).toContain("trg_sync_cron_wakeups_delete");
      expect(triggerNames).toContain("trg_sync_external_delegations_insert");
      expect(triggerNames).toContain("trg_sync_external_delegations_update");
      expect(triggerNames).toContain("trg_sync_external_delegations_delete");
      expect(triggerNames).toContain("trg_sync_delegation_batches_insert");
      expect(triggerNames).toContain("trg_sync_delegation_batches_update");
      expect(triggerNames).toContain("trg_sync_delegation_batches_delete");
    } finally {
      db1.close();
    }

    // Reopen persisted DB to verify clean restart
    const db2 = new CoreDatabase(dbPath);
    try {
      const fkErrors = db2.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkErrors).toEqual([]);
    } finally {
      db2.close();
    }
  });

  it("records ('session', sessionId, 'upsert') on create, defer/reschedule, cancel, fire (autoDelete=false), fire+delete (autoDelete=true), and rollover reassignment", () => {
    const { coreDb, orch, bot, node, session } = createFixture();
    try {
      const session2 = orch.createSession({
        botId: bot.id,
        nodeId: node.id,
        title: "Rollover Successor Session",
      });

      const now = Date.now();

      // 1. Recurring cron job MUST NOT emit a session sync_changelog entry
      let cursor = orch.getSyncWatermarks().latestSyncSeq;
      orch.createCronJob({
        name: "Daily recurring",
        scheduleMode: "recurring",
        cronExpr: "0 9 * * *",
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Daily digest",
      });
      expect(orch.listSyncChangesAfter(cursor, 50).entries).toEqual([]);

      // 2. Creating a one-shot wakeup appends ('session', sessionId, 'upsert')
      cursor = orch.getSyncWatermarks().latestSyncSeq;
      const wakeupAutoDel = orch.createCronJob({
        name: "Check CI auto-delete",
        scheduleMode: "once",
        runAt: now + 60_000,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Check CI status",
      });
      let delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 3. Rescheduling / deferring appends ('session', sessionId, 'upsert')
      cursor = delta.latestSyncSeq;
      orch.reschedulePendingOneShotWakeup(wakeupAutoDel.id, now + 120_000);
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 4. Firing with autoDelete=true (DELETE FROM cron_jobs) appends ('session', sessionId, 'upsert')
      cursor = delta.latestSyncSeq;
      const claimedAuto = orch.claimManualOneShotCronJob(wakeupAutoDel.id, now + 121_000);
      expect(claimedAuto.claimed).toBe(true);
      expect(claimedAuto.deleted).toBe(true);
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 5. Firing with autoDelete=false (UPDATE fired_at, enabled=0) appends ('session', sessionId, 'upsert')
      const wakeupRetained = orch.createCronJob({
        name: "Check CI retained",
        scheduleMode: "once",
        runAt: now + 60_000,
        autoDelete: false,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Check CI retained",
      });
      cursor = orch.getSyncWatermarks().latestSyncSeq;
      const claimedRetained = orch.claimManualOneShotCronJob(wakeupRetained.id, now + 61_000);
      expect(claimedRetained.claimed).toBe(true);
      expect(claimedRetained.deleted).toBe(false);
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 6. Cancelling a one-shot wakeup appends ('session', sessionId, 'upsert')
      const wakeupToCancel = orch.createCronJob({
        name: "Check CI cancel",
        scheduleMode: "once",
        runAt: now + 90_000,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Cancel me",
      });
      cursor = orch.getSyncWatermarks().latestSyncSeq;
      const cancelRes = orch.cancelOneShotWakeup(wakeupToCancel.id, {
        sessionId: session.id,
        reason: "no longer needed",
      });
      expect(cancelRes.cancelled).toBe(true);
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 7. Reassigning session_id emits upserts for BOTH OLD.session_id and NEW.session_id
      const wakeupToMove = orch.createCronJob({
        name: "Move across rollover",
        scheduleMode: "once",
        runAt: now + 180_000,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Continue on successor",
      });
      cursor = orch.getSyncWatermarks().latestSyncSeq;
      orch.updateCronJob(wakeupToMove.id, { sessionId: session2.id });
      delta = orch.listSyncChangesAfter(cursor, 50);
      const changedIds = delta.entries
        .filter((e) => e.entityType === "session" && e.op === "upsert")
        .map((e) => e.entityId);
      expect(changedIds).toContain(session.id);
      expect(changedIds).toContain(session2.id);
    } finally {
      coreDb.close();
    }
  });

  it("records ('session', parentSessionId, 'upsert') for external_delegations and delegation_batches lifecycle changes", () => {
    const { coreDb, orch, session } = createFixture();
    try {
      // 1. external_delegations insert -> status update -> delete
      let cursor = orch.getSyncWatermarks().latestSyncSeq;
      const ext = orch.createExternalDelegation({
        parentSessionId: session.id,
        targetHubLabel: "Remote OSS Hub",
        targetBotName: "builder",
        remoteSessionId: "rem_sess_1",
        title: "Build release artifacts",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: true,
        wakePolicy: "immediate",
      });
      let delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      cursor = delta.latestSyncSeq;
      orch.updateExternalDelegation(ext.record.id, {
        status: "completed",
        summary: "All checks green",
      });
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      // 2. delegation_batches insert -> update -> delete
      cursor = delta.latestSyncSeq;
      const now = Date.now();
      coreDb.db
        .prepare(
          `INSERT INTO delegation_batches (
             id, parent_session_id, wake_policy, expected_sessions, completed_sessions, status, created_at, updated_at
           ) VALUES (?, ?, 'wait_all', ?, '[]', 'open', ?, ?)`,
        )
        .run("batch_v45_1", session.id, JSON.stringify(["child_1"]), now, now);
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );

      cursor = delta.latestSyncSeq;
      coreDb.db
        .prepare(
          "UPDATE delegation_batches SET status = 'flushed', completed_sessions = ?, updated_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(["child_1"]), now + 1000, "batch_v45_1");
      delta = orch.listSyncChangesAfter(cursor, 50);
      expect(delta.entries).toContainEqual(
        expect.objectContaining({
          entityType: "session",
          entityId: session.id,
          op: "upsert",
        }),
      );
    } finally {
      coreDb.close();
    }
  });
});
