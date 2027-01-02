import type { DatabaseSync } from "node:sqlite";

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function columnExists(db: DatabaseSync, tableName: string, columnName: string): boolean {
  const cols = db.prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`).all() as Array<{
    name: string;
  }>;
  return cols.some((c) => c.name === columnName);
}

/**
 * Standalone, 100% idempotent, zero-downtime SQLite migration v50:
 * - Adds `parent_wakeup_mode TEXT NOT NULL DEFAULT 'delegated_only' CHECK(parent_wakeup_mode IN ('delegated_only', 'always', 'muted'))`
 *   to `sessions` for fine-grained delegated child-to-parent wakeup control.
 * - Adds `caller_id TEXT` and `wake_parent INTEGER CHECK(wake_parent IS NULL OR wake_parent IN (0, 1))`
 *   to `jobs` so Hub attributes each turn's wakeup intent cleanly (legacy pre-v50 jobs remain `NULL`).
 */
export function applyMigrationV50(db: DatabaseSync): void {
  if (tableExists(db, "sessions") && !columnExists(db, "sessions", "parent_wakeup_mode")) {
    db.exec(
      `ALTER TABLE sessions ADD COLUMN parent_wakeup_mode TEXT NOT NULL DEFAULT 'delegated_only' CHECK(parent_wakeup_mode IN ('delegated_only', 'always', 'muted'));`,
    );
  }

  if (tableExists(db, "jobs")) {
    if (!columnExists(db, "jobs", "caller_id")) {
      db.exec(`ALTER TABLE jobs ADD COLUMN caller_id TEXT;`);
    }
    if (!columnExists(db, "jobs", "wake_parent")) {
      db.exec(
        `ALTER TABLE jobs ADD COLUMN wake_parent INTEGER CHECK(wake_parent IS NULL OR wake_parent IN (0, 1));`,
      );
    }
  }
}
