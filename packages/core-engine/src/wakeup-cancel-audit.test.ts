import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { WAKEUP_CANCELLED_EVENT_KIND, WakeupCancelledEventPayloadSchema } from "@nous/protocol";
import {
  applyMigrationV32,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
  type DurableEventBroadcast,
} from "./index.js";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempOrchestrator(opts?: { redactSecrets?: (text: string) => string }) {
  const dir = mkdtempSync(join(tmpdir(), "nous-wkp-cancel-audit-"));
  cleanupDirs.push(dir);
  const coreDb = new CoreDatabase(join(dir, "core.db"));
  const eventBus = new CoreEventBus();
  const orch = new CoreOrchestrator(coreDb, eventBus, opts);

  orch.upsertNode({
    id: "node-1",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_test",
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
    name: "scheduler-bot",
    defaultNodeId: "node-1",
    defaultProvider: "mock-acp",
    defaultModel: "mock-m1",
    homeDir: dir,
  });

  return { dir, coreDb, eventBus, orch, bot };
}

describe("Migration v32 & One-Shot Wakeup Cancellation Audit + Cross-Session Notice", () => {
  it("applies migration v32 idempotently on a legacy v31 DB and sets SCHEMA_VERSION >= 32", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v32-mig-"));
    cleanupDirs.push(dir);
    const dbPath = join(dir, "legacy-v31.db");

    // 1. Seed a legacy v31 DB without cancelled_at / cancelled_by_session_id / cancel_reason
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '31');
      CREATE TABLE cron_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule_mode TEXT NOT NULL DEFAULT 'recurring',
        cron_expression TEXT NOT NULL,
        timezone TEXT,
        run_at INTEGER,
        auto_delete INTEGER NOT NULL DEFAULT 0,
        fired_at INTEGER,
        kind TEXT NOT NULL,
        bot_id TEXT,
        session_id TEXT,
        cwd TEXT,
        prompt TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL
      );
      INSERT INTO cron_jobs (id, name, schedule_mode, cron_expression, run_at, kind, enabled, created_at)
      VALUES ('wkp_legacy', 'Legacy wakeup', 'once', '', 1900000000000, 'turn', 1, 1766000000000);
    `);

    // 2. Apply v32 migration twice (must be 100% idempotent)
    applyMigrationV32(raw);
    applyMigrationV32(raw);

    const cols = (raw.prepare("PRAGMA table_info(cron_jobs)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toContain("cancelled_at");
    expect(cols).toContain("cancelled_by_session_id");
    expect(cols).toContain("cancel_reason");
    raw.close();

    // 3. Reopen via full CoreDatabase bootstrap and verify SCHEMA_VERSION & preserved row
    const upgraded = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(32);
      const ver = upgraded.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(ver.value)).toBe(SCHEMA_VERSION);
      const fkErrors = upgraded.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkErrors).toEqual([]);
      const row = upgraded.db
        .prepare("SELECT id, cancelled_at, cancelled_by_session_id, cancel_reason FROM cron_jobs WHERE id = 'wkp_legacy'")
        .get() as Record<string, unknown>;
      expect(row.id).toBe("wkp_legacy");
      expect(row.cancelled_at).toBeNull();
      expect(row.cancelled_by_session_id).toBeNull();
      expect(row.cancel_reason).toBeNull();
    } finally {
      upgraded.close();
    }
  });

  it("same-session cancelOneShotWakeup persists audit metadata without emitting a cross-session notice", () => {
    const { coreDb, eventBus, orch, bot } = createTempOrchestrator();
    try {
      const durableEvents: DurableEventBroadcast[] = [];
      const unsub = eventBus.onDurable((evt) => durableEvents.push(evt));

      const sessA = orch.createSession({ botId: bot.id, title: "CI Watcher" });
      const wakeup = orch.createCronJob({
        name: "Poll CI build",
        scheduleMode: "once",
        runAt: Date.now() + 120_000,
        botId: bot.id,
        sessionId: sessA.id,
        prompt: "Check CI",
      });

      const cancelTs = Date.now() + 5_000;
      const res = orch.cancelOneShotWakeup(wakeup.id, {
        sessionId: sessA.id,
        botId: bot.id,
        reason: "  Build already finished early  ",
        now: cancelTs,
      });

      unsub();

      expect(res.cancelled).toBe(true);
      expect(res.crossSessionNotified).toBe(false);
      expect(res.noticeEvent).toBeUndefined();
      expect(res.job.enabled).toBe(false);
      expect(res.job.cancelledAt).toBe(cancelTs);
      expect(res.job.cancelledBySessionId).toBe(sessA.id);
      expect(res.job.cancelReason).toBe("Build already finished early");

      // Re-reading from SQLite hydrates identical audit fields
      const reloaded = orch.getCronJob(wakeup.id)!;
      expect(reloaded.cancelledAt).toBe(cancelTs);
      expect(reloaded.cancelledBySessionId).toBe(sessA.id);
      expect(reloaded.cancelReason).toBe("Build already finished early");

      // No redundant cross-session notice appended or broadcast
      const notices = orch
        .listSessionEvents(sessA.id, 50)
        .filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND);
      expect(notices).toHaveLength(0);
      expect(durableEvents.filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND)).toHaveLength(0);
    } finally {
      coreDb.close();
    }
  });

  it("cross-session cancelOneShotWakeup persists audit metadata, appends read-only notice without burning turns, and clears waiting_wakeup", () => {
    const { coreDb, eventBus, orch, bot } = createTempOrchestrator({
      redactSecrets: (s) => s.replace(/sk-[a-zA-Z0-9_-]{8,}/g, "[REDACTED]"),
    });
    try {
      const durableEvents: DurableEventBroadcast[] = [];
      const unsub = eventBus.onDurable((evt) => durableEvents.push(evt));

      const sessA = orch.createSession({ botId: bot.id, title: "Deploy Watch A" });
      const sessB = orch.createSession({ botId: bot.id, title: "Release Coordinator B" });

      // Simulate Session A having completed 1 turn cleanly so turn_count = 1
      coreDb.db.prepare("UPDATE sessions SET turn_count = 1, status = 'idle' WHERE id = ?").run(sessA.id);

      const wakeup = orch.createCronJob({
        name: "Check Canary Metrics",
        scheduleMode: "once",
        runAt: Date.now() + 180_000,
        botId: bot.id,
        sessionId: sessA.id,
        prompt: "Check canary error rate",
      });

      // Verify derivedState is waiting_wakeup before cancellation
      expect(orch.computeSessionDerivedState(sessA.id)?.derivedState).toBe("waiting_wakeup");

      const cancelTs = Date.now() + 10_000;
      const res = orch.cancelOneShotWakeup(wakeup.id, {
        sessionId: sessB.id,
        botId: bot.id,
        reason: "Merged into Release Coordinator B (token sk-secret12345678)",
        now: cancelTs,
      });

      unsub();

      expect(res.cancelled).toBe(true);
      expect(res.crossSessionNotified).toBe(true);
      expect(res.noticeEvent).toBeDefined();
      expect(res.job.enabled).toBe(false);
      expect(res.job.cancelledAt).toBe(cancelTs);
      expect(res.job.cancelledBySessionId).toBe(sessB.id);
      expect(res.job.cancelReason).toBe("Merged into Release Coordinator B (token [REDACTED])");

      // Session A derivedState leaves waiting_wakeup -> idle
      const derivedAfter = orch.computeSessionDerivedState(sessA.id);
      expect(derivedAfter?.derivedState).toBe("idle");
      expect(derivedAfter?.pendingWakeupsCount).toBe(0);

      // Zero turn burn: status remains idle, turn_count stays 1, zero jobs & zero outbox turn effects enqueued
      const sessAAfter = orch.getSession(sessA.id)!;
      expect(sessAAfter.status).toBe("idle");
      expect(sessAAfter.turnCount).toBe(1);
      const jobsCount = coreDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE session_id = ?")
        .get(sessA.id) as { cnt: number };
      expect(Number(jobsCount.cnt)).toBe(0);
      const outboxCount = coreDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM outbox_effects WHERE session_id = ?")
        .get(sessA.id) as { cnt: number };
      expect(Number(outboxCount.cnt)).toBe(0);

      // Persisted read-only notice event in Session A's timeline matches Zod schema
      const eventsA = orch.listSessionEvents(sessA.id, 50);
      const notices = eventsA.filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.turnIndex).toBe(1);
      const parsedPayload = WakeupCancelledEventPayloadSchema.parse(notices[0]!.payload);
      expect(parsedPayload).toEqual({
        wakeupId: wakeup.id,
        wakeupName: "Check Canary Metrics",
        cancelledAt: cancelTs,
        cancelledBySessionId: sessB.id,
        cancelledBySessionTitle: "Release Coordinator B",
        reason: "Merged into Release Coordinator B (token [REDACTED])",
      });

      // EventBus broadcasted durable notice event for real-time clients
      expect(
        durableEvents.filter(
          (e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND && e.sessionId === sessA.id,
        ),
      ).toHaveLength(1);

      // Idempotent re-cancel: must NOT overwrite original audit metadata or emit duplicate notices
      const repeat = orch.cancelOneShotWakeup(wakeup.id, {
        sessionId: sessB.id,
        botId: bot.id,
        reason: "Overwrite attempt",
        now: cancelTs + 99_999,
      });
      expect(repeat.cancelled).toBe(false);
      expect(repeat.alreadyFired).toBeUndefined();
      expect(repeat.crossSessionNotified).toBe(false);
      expect(repeat.job.cancelledAt).toBe(cancelTs);
      expect(repeat.job.cancelReason).toBe("Merged into Release Coordinator B (token [REDACTED])");
      expect(
        orch.listSessionEvents(sessA.id, 50).filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND),
      ).toHaveLength(1);
    } finally {
      coreDb.close();
    }
  });

  it("external operator cancelOneShotWakeup (no caller session) notifies target session cleanly, and already-fired cancel stays idempotent", () => {
    const { coreDb, orch, bot } = createTempOrchestrator();
    try {
      const sessA = orch.createSession({ botId: bot.id, title: "Target Session" });
      const wakeupExternal = orch.createCronJob({
        name: "Manual cancel target",
        scheduleMode: "once",
        runAt: Date.now() + 60_000,
        botId: bot.id,
        sessionId: sessA.id,
        prompt: "Ping",
      });

      const res = orch.cancelOneShotWakeup(wakeupExternal.id, {
        reason: "Operator cancelled via CLI",
      });
      expect(res.cancelled).toBe(true);
      expect(res.crossSessionNotified).toBe(true);
      expect(res.job.cancelledBySessionId).toBeNull();
      expect(res.job.cancelReason).toBe("Operator cancelled via CLI");

      const notices = orch
        .listSessionEvents(sessA.id, 50)
        .filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.turnIndex).toBe(0);
      expect(WakeupCancelledEventPayloadSchema.parse(notices[0]!.payload)).toMatchObject({
        wakeupId: wakeupExternal.id,
        cancelledBySessionId: null,
        reason: "Operator cancelled via CLI",
      });

      // Already-fired wakeup remains idempotent and preserves NULL cancellation fields
      const wakeupFired = orch.createCronJob({
        name: "Already fired wakeup",
        scheduleMode: "once",
        runAt: Date.now() + 60_000,
        autoDelete: false,
        botId: bot.id,
        sessionId: sessA.id,
        prompt: "Ping 2",
      });
      const claim = orch.claimManualOneShotCronJob(wakeupFired.id, Date.now());
      expect(claim.claimed).toBe(true);

      const cancelFired = orch.cancelOneShotWakeup(wakeupFired.id, {
        sessionId: sessA.id,
        botId: bot.id,
        reason: "Too late",
      });
      expect(cancelFired.cancelled).toBe(false);
      expect(cancelFired.alreadyFired).toBe(true);
      expect(cancelFired.crossSessionNotified).toBe(false);
      expect(cancelFired.job.cancelledAt).toBeNull();
      expect(cancelFired.job.cancelReason).toBeNull();
    } finally {
      coreDb.close();
    }
  });

  it("cancelPendingWakeupsForSessions sets cancelledAt and default 'session_archived' reason", () => {
    const { coreDb, orch, bot } = createTempOrchestrator();
    try {
      const sess = orch.createSession({ botId: bot.id, title: "Archive Me" });
      const w1 = orch.createCronJob({
        name: "Wakeup 1",
        scheduleMode: "once",
        runAt: Date.now() + 60_000,
        botId: bot.id,
        sessionId: sess.id,
        prompt: "Task 1",
      });
      const w2 = orch.createCronJob({
        name: "Wakeup 2",
        scheduleMode: "once",
        runAt: Date.now() + 120_000,
        botId: bot.id,
        sessionId: sess.id,
        prompt: "Task 2",
      });

      const archiveTs = Date.now() + 2_000;
      const count = orch.cancelPendingWakeupsForSessions([sess.id], { now: archiveTs });
      expect(count).toBe(2);

      for (const id of [w1.id, w2.id]) {
        const job = orch.getCronJob(id)!;
        expect(job.enabled).toBe(false);
        expect(job.cancelledAt).toBe(archiveTs);
        expect(job.cancelledBySessionId).toBeNull();
        expect(job.cancelReason).toBe("session_archived");
      }
    } finally {
      coreDb.close();
    }
  });
});
