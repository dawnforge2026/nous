import type { DatabaseSync } from "node:sqlite";

const SKILL_DRAFTS_V43_COLUMNS = [
  "id",
  "kind",
  "source_session",
  "title",
  "content_md",
  "status",
  "source_kind",
  "anomaly_id",
  "draft_mode",
  "target_skill_name",
  "quality_report_json",
  "created_at",
  "reviewed_at",
] as const;

const SKILL_DRAFTS_V43_COLUMN_SET = new Set<string>(SKILL_DRAFTS_V43_COLUMNS);

const SKILL_DRAFTS_V43_NEW_TABLE_SQL = `
CREATE TABLE skill_drafts_v43_new (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
  source_session      TEXT NOT NULL,
  title               TEXT NOT NULL,
  content_md          TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
  source_kind         TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote', 'sleep_reflection')),
  anomaly_id          TEXT,
  draft_mode          TEXT NOT NULL DEFAULT 'new',
  target_skill_name   TEXT,
  quality_report_json TEXT,
  created_at          INTEGER NOT NULL,
  reviewed_at         INTEGER
);
`;

export interface MigrationV43Result {
  rebuiltSkillDrafts: boolean;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function skillDraftsSupportsV43(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'skill_drafts'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  const hasSleepReflection =
    /CHECK\s*\(\s*source_kind\s+IN\s*\([^)]*'sleep_reflection'[^)]*\)\s*\)/i.test(sql);
  if (!hasSleepReflection) return false;
  const cols = db.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  return (
    colSet.has("draft_mode") &&
    colSet.has("target_skill_name") &&
    colSet.has("quality_report_json")
  );
}

function recreateSkillDraftSyncTriggersIfNeeded(db: DatabaseSync): void {
  if (!tableExists(db, "sync_changelog")) return;
  const nowExpr = "CAST(unixepoch('now') * 1000 AS INTEGER)";
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_insert AFTER INSERT ON skill_drafts
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('draft', NEW.id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_update AFTER UPDATE ON skill_drafts
    WHEN NEW.status IS NOT OLD.status
      OR NEW.title IS NOT OLD.title
      OR NEW.reviewed_at IS NOT OLD.reviewed_at
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('draft', NEW.id, 'upsert', COALESCE(NEW.reviewed_at, NEW.created_at, ${nowExpr}));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_delete AFTER DELETE ON skill_drafts
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('draft', OLD.id, 'delete', ${nowExpr});
    END;
  `);
}

/**
 * Standalone, 100% idempotent SQLite migration v43 (Knowledge & Memory OS v2 — Phase 3):
 * 1. Safely rebuilds `skill_drafts` when its `source_kind` CHECK lacks `'sleep_reflection'`
 *    or columns `draft_mode`, `target_skill_name`, `quality_report_json` are missing, preserving
 *    all existing rows, indexes, and sync triggers with `PRAGMA foreign_key_check`.
 * 2. Creates `knowledge_reflection_runs` table for nightly/manual Sleep Reflection audits.
 * 3. Creates `knowledge_attribution_events` table + composite indexes for closed-loop utility attribution.
 */
export function applyMigrationV43(db: DatabaseSync): MigrationV43Result {
  const needsRebuild = tableExists(db, "skill_drafts") && !skillDraftsSupportsV43(db);

  if (!tableExists(db, "skill_drafts")) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS skill_drafts (
        id                  TEXT PRIMARY KEY,
        kind                TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
        source_session      TEXT NOT NULL,
        title               TEXT NOT NULL,
        content_md          TEXT NOT NULL,
        status              TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
        source_kind         TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote', 'sleep_reflection')),
        anomaly_id          TEXT,
        draft_mode          TEXT NOT NULL DEFAULT 'new',
        target_skill_name   TEXT,
        quality_report_json TEXT,
        created_at          INTEGER NOT NULL,
        reviewed_at         INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_skill_drafts_anomaly_id ON skill_drafts(anomaly_id);
    `);
  } else if (needsRebuild) {
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const hadForeignKeys = fkRow?.foreign_keys !== 0;

    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DROP TABLE IF EXISTS skill_drafts_v43_new;");
        db.exec(SKILL_DRAFTS_V43_NEW_TABLE_SQL);

        const existingCols = (
          db.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>
        )
          .map((c) => c.name)
          .filter((name) => SKILL_DRAFTS_V43_COLUMN_SET.has(name));

        if (existingCols.length > 0) {
          const colList = existingCols.join(", ");
          db.exec(
            `INSERT INTO skill_drafts_v43_new (${colList}) SELECT ${colList} FROM skill_drafts;`,
          );
        }

        db.exec("DROP TABLE skill_drafts;");
        db.exec("ALTER TABLE skill_drafts_v43_new RENAME TO skill_drafts;");
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_skill_drafts_anomaly_id ON skill_drafts(anomaly_id);",
        );
        recreateSkillDraftSyncTriggersIfNeeded(db);

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `SQLite v43 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    } finally {
      if (hadForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_reflection_runs (
      id                      TEXT PRIMARY KEY,
      trigger_reason          TEXT NOT NULL,
      window_start            INTEGER NOT NULL,
      window_end              INTEGER NOT NULL,
      status                  TEXT NOT NULL CHECK(status IN ('succeeded','noop','failed','skipped')),
      clusters_found          INTEGER NOT NULL DEFAULT 0,
      drafts_proposed         INTEGER NOT NULL DEFAULT 0,
      drafts_rejected_by_gate INTEGER NOT NULL DEFAULT 0,
      patches_auto_applied    INTEGER NOT NULL DEFAULT 0,
      memory_pruned           INTEGER NOT NULL DEFAULT 0,
      summary_json            TEXT NOT NULL DEFAULT '{}',
      error_message           TEXT,
      duration_ms             INTEGER NOT NULL DEFAULT 0,
      created_at              INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_reflection_runs_created
      ON knowledge_reflection_runs(created_at DESC);

    CREATE TABLE IF NOT EXISTS knowledge_attribution_events (
      id              TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL,
      turn_index      INTEGER NOT NULL,
      bot_id          TEXT,
      item_kind       TEXT NOT NULL CHECK(item_kind IN ('memory','skill','pitfall_hint')),
      item_key        TEXT NOT NULL,
      injection_mode  TEXT NOT NULL CHECK(injection_mode IN ('jit_recall','mcp_read','skill_route','skill_load','pitfall_hint')),
      helped          INTEGER NOT NULL DEFAULT 0,
      error_prevented INTEGER NOT NULL DEFAULT 0,
      user_corrected  INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_attribution_item
      ON knowledge_attribution_events(item_kind, item_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_knowledge_attribution_session_turn
      ON knowledge_attribution_events(session_id, turn_index);
  `);

  return { rebuiltSkillDrafts: needsRebuild };
}
