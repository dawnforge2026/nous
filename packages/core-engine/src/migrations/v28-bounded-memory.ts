import type { DatabaseSync } from "node:sqlite";

const SKILL_DRAFTS_V28_COLUMNS = [
  "id",
  "kind",
  "source_session",
  "title",
  "content_md",
  "status",
  "source_kind",
  "anomaly_id",
  "created_at",
  "reviewed_at",
] as const;

const SKILL_DRAFTS_V28_COLUMN_SET = new Set<string>(SKILL_DRAFTS_V28_COLUMNS);

const SKILL_DRAFTS_V28_NEW_TABLE_SQL = `
CREATE TABLE skill_drafts_v28_new (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
  source_session  TEXT NOT NULL,
  title           TEXT NOT NULL,
  content_md      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
  source_kind     TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote')),
  anomaly_id      TEXT,
  created_at      INTEGER NOT NULL,
  reviewed_at     INTEGER
);
`;

export interface MigrationV28Result {
  rebuiltSkillDrafts: boolean;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function skillDraftsSupportsMemoryPromote(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'skill_drafts'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  const hasMemoryPromote =
    /CHECK\s*\(\s*source_kind\s+IN\s*\([^)]*'memory_promote'[^)]*\)\s*\)/i.test(sql);
  if (!hasMemoryPromote) return false;
  const cols = db.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  return colSet.has("source_kind") && colSet.has("anomaly_id");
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
 * Standalone, 100% idempotent SQLite migration v28 (Bounded State Memory Core):
 * - Creates `memory_card_stats` table to track hit counts, last hit timestamps, and stale flags.
 * - Creates `memory_consolidation_runs` table with `(created_at DESC)` and `(session_id)` indexes.
 * - Safely rebuilds `skill_drafts` when its `source_kind` CHECK constraint lacks `'memory_promote'`,
 *   preserving all existing rows, indexes, v25 sync triggers, and verifying `PRAGMA foreign_key_check = 0`.
 */
export function applyMigrationV28(db: DatabaseSync): MigrationV28Result {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_card_stats (
      card_key         TEXT PRIMARY KEY,
      scope            TEXT NOT NULL CHECK(scope IN ('global', 'project', 'bot')),
      scope_id         TEXT NOT NULL DEFAULT '',
      category         TEXT NOT NULL CHECK(category IN ('preference', 'env', 'map', 'pitfall')),
      key              TEXT NOT NULL,
      hit_count        INTEGER NOT NULL DEFAULT 0,
      last_hit_at      INTEGER,
      stale_flagged_at INTEGER,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_card_stats_scope
      ON memory_card_stats(scope, scope_id, category);

    CREATE TABLE IF NOT EXISTS memory_consolidation_runs (
      id              TEXT PRIMARY KEY,
      session_id      TEXT,
      bot_id          TEXT,
      project_id      TEXT,
      trigger_reason  TEXT NOT NULL,
      status          TEXT NOT NULL CHECK(status IN ('succeeded', 'failed', 'skipped', 'noop')),
      ops_json        TEXT NOT NULL DEFAULT '[]',
      op_count        INTEGER NOT NULL DEFAULT 0,
      commit_oid      TEXT,
      error_message   TEXT,
      duration_ms     INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_consolidation_runs_created_at
      ON memory_consolidation_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_consolidation_runs_session_id
      ON memory_consolidation_runs(session_id);
  `);

  const needsRebuild = tableExists(db, "skill_drafts") && !skillDraftsSupportsMemoryPromote(db);

  if (needsRebuild) {
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const hadForeignKeys = fkRow?.foreign_keys !== 0;

    // SQLite ignores PRAGMA foreign_keys changes inside a transaction — MUST run outside BEGIN.
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DROP TABLE IF EXISTS skill_drafts_v28_new;");
        db.exec(SKILL_DRAFTS_V28_NEW_TABLE_SQL);

        const existingCols = (
          db.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>
        )
          .map((c) => c.name)
          .filter((name) => SKILL_DRAFTS_V28_COLUMN_SET.has(name));

        if (existingCols.length > 0) {
          const colList = existingCols.join(", ");
          db.exec(
            `INSERT INTO skill_drafts_v28_new (${colList}) SELECT ${colList} FROM skill_drafts;`,
          );
        }

        db.exec("DROP TABLE skill_drafts;");
        db.exec("ALTER TABLE skill_drafts_v28_new RENAME TO skill_drafts;");
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_skill_drafts_anomaly_id ON skill_drafts(anomaly_id);",
        );
        recreateSkillDraftSyncTriggersIfNeeded(db);

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `SQLite v28 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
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

  return { rebuiltSkillDrafts: needsRebuild };
}
