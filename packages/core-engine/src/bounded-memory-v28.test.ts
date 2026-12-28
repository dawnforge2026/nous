import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV28,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("@nous/core-engine SQLite v28 bounded state memory migration & stats", () => {
  const tempDirs: string[] = [];

  function makeTempDbPath(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), "nous-v28-"));
    tempDirs.push(dir);
    return join(dir, name);
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("upgrades an authentic v27 DB with legacy skill_drafts rows cleanly with PRAGMA foreign_key_check = 0", () => {
    const dbPath = makeTempDbPath("v27-upgrade.sqlite");

    // 1. Bootstrap a full DB then revert skill_drafts to the exact v27 schema (without 'memory_promote')
    const initial = new CoreDatabase(dbPath);
    initial.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = OFF;");
    raw.exec("DROP TABLE IF EXISTS memory_card_stats;");
    raw.exec("DROP TABLE IF EXISTS memory_consolidation_runs;");
    raw.exec("DROP TABLE IF EXISTS skill_drafts;");
    raw.exec(`
      CREATE TABLE skill_drafts (
        id              TEXT PRIMARY KEY,
        kind            TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
        source_session  TEXT NOT NULL,
        title           TEXT NOT NULL,
        content_md      TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
        source_kind     TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill')),
        anomaly_id      TEXT,
        created_at      INTEGER NOT NULL,
        reviewed_at     INTEGER
      );
      CREATE INDEX idx_skill_drafts_anomaly_id ON skill_drafts(anomaly_id);
      INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, source_kind, anomaly_id, created_at, reviewed_at)
      VALUES
        ('draft_legacy_1', 'skill', 'sess_legacy', 'Legacy Manual', '---\nname: legacy-manual\ndescription: Legacy\n---\nBody', 'proposed', 'manual', NULL, 1766000000000, NULL),
        ('draft_legacy_2', 'invariant', 'sess_legacy', 'Legacy Distill', '- [inv-1] (verified_at: 2026-12-20) Keep green.', 'applied', 'trajectory_distill', 'anom_1', 1766000001000, 1766000002000);
      INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '27');
    `);
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.close();

    // 2. Re-open with CoreDatabase (triggers applyMigrationV28)
    const upgraded = new CoreDatabase(dbPath);
    try {
      const versionRow = upgraded.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(versionRow.value)).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(28);

      // PRAGMA foreign_key_check must return 0 violations
      expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // Re-running migration directly is 100% idempotent
      const secondRun = applyMigrationV28(upgraded.db);
      expect(secondRun.rebuiltSkillDrafts).toBe(false);

      const orch = new CoreOrchestrator(upgraded, new CoreEventBus());

      // Legacy drafts preserved intact
      const d1 = orch.getSkillDraft("draft_legacy_1");
      expect(d1?.sourceKind).toBe("manual");
      expect(d1?.title).toBe("Legacy Manual");

      const d2 = orch.getSkillDraft("draft_legacy_2");
      expect(d2?.sourceKind).toBe("trajectory_distill");
      expect(d2?.anomalyId).toBe("anom_1");
      expect(d2?.status).toBe("applied");

      // New memory_promote draft succeeds and fires recreated v25 sync trigger
      const beforeSync = Number(
        (
          upgraded.db
            .prepare("SELECT COUNT(*) AS cnt FROM sync_changelog WHERE entity_type = 'draft'")
            .get() as { cnt: number }
        ).cnt,
      );
      const promoted = orch.createSkillDraft({
        kind: "invariant",
        sourceSession: "sess_mem",
        title: "Promoted from L4 memory",
        contentMd: "- [inv-mem] (verified_at: 2026-12-28) Always verify.\n",
        sourceKind: "memory_promote",
      });
      expect(promoted.sourceKind).toBe("memory_promote");
      expect(orch.getSkillDraft(promoted.id)?.sourceKind).toBe("memory_promote");

      const afterSync = Number(
        (
          upgraded.db
            .prepare("SELECT COUNT(*) AS cnt FROM sync_changelog WHERE entity_type = 'draft'")
            .get() as { cnt: number }
        ).cnt,
      );
      expect(afterSync).toBe(beforeSync + 1);
      expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  });

  it("records, lists, flags, and deletes memory_card_stats and memory_consolidation_runs", () => {
    const coreDb = new CoreDatabase(":memory:");
    try {
      const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

      const hit1 = orch.recordMemoryCardHit({
        scope: "project",
        scopeId: "nous",
        category: "map",
        key: "architecture",
        now: 1_766_900_000_000,
      });
      expect(hit1.hitCount).toBe(1);
      expect(hit1.lastHitAt).toBe(1_766_900_000_000);

      const hit2 = orch.recordMemoryCardHit({
        scope: "project",
        scopeId: "nous",
        category: "map",
        key: "architecture",
        now: 1_766_900_060_000,
      });
      expect(hit2.hitCount).toBe(2);
      expect(hit2.lastHitAt).toBe(1_766_900_060_000);

      const flagged = orch.flagMemoryCardStale({
        scope: "project",
        scopeId: "nous",
        category: "map",
        key: "architecture",
        staleFlaggedAt: 1_766_900_120_000,
      });
      expect(flagged.staleFlaggedAt).toBe(1_766_900_120_000);
      expect(flagged.hitCount).toBe(2);

      const stats = orch.listMemoryCardStats({ scope: "project", scopeId: "nous" });
      expect(stats).toHaveLength(1);
      expect(stats[0]?.key).toBe("architecture");

      expect(
        orch.deleteMemoryCardStat({
          scope: "project",
          scopeId: "nous",
          category: "map",
          key: "architecture",
        }),
      ).toBe(true);
      expect(orch.listMemoryCardStats({ scope: "project", scopeId: "nous" })).toEqual([]);

      // Consolidation runs
      const run1 = orch.recordMemoryConsolidationRun({
        sessionId: "sess_1",
        botId: "bot_1",
        projectId: "proj_1",
        triggerReason: "session_idle",
        status: "succeeded",
        ops: [
          {
            op: "upsert",
            scope: "project",
            category: "map",
            key: "routes",
            summary: "Hub routes live in apps/hub/src/routes",
            content: "Routes registered in apps/hub/src/routes/index.ts",
          },
        ],
        commitOid: "1234567890abcdef",
        durationMs: 320,
        createdAt: 1_766_900_000_000,
      });
      expect(run1.opCount).toBe(1);
      expect(run1.ops).toHaveLength(1);

      const run2 = orch.recordMemoryConsolidationRun({
        sessionId: "sess_2",
        botId: "bot_1",
        triggerReason: "daily_gc",
        status: "noop",
        ops: [],
        durationMs: 45,
        createdAt: 1_766_900_050_000,
      });
      expect(run2.status).toBe("noop");

      const allRuns = orch.listMemoryConsolidationRuns();
      expect(allRuns.map((r) => r.id)).toEqual([run2.id, run1.id]);

      const sess1Runs = orch.listMemoryConsolidationRuns({ sessionId: "sess_1" });
      expect(sess1Runs).toHaveLength(1);
      expect(sess1Runs[0]?.commitOid).toBe("1234567890abcdef");
    } finally {
      coreDb.close();
    }
  });
});
