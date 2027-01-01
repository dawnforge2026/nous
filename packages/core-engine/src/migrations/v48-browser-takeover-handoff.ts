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
 * Standalone, 100% idempotent, zero-downtime SQLite migration v48:
 * Adds `handoff_kind`, `launch_mode`, and `auto_resume_on_clear` columns to `browser_takeovers`
 * to support native-window human takeover handoff and bounded auto-resume while preserving
 * all legacy rows safely as `canvas_stream` / `NULL` / `0`.
 */
export function applyMigrationV48(db: DatabaseSync): void {
  if (!tableExists(db, "browser_takeovers")) {
    return;
  }

  if (!columnExists(db, "browser_takeovers", "handoff_kind")) {
    db.exec(
      `ALTER TABLE browser_takeovers ADD COLUMN handoff_kind TEXT NOT NULL DEFAULT 'canvas_stream';`,
    );
  }

  if (!columnExists(db, "browser_takeovers", "launch_mode")) {
    db.exec(`ALTER TABLE browser_takeovers ADD COLUMN launch_mode TEXT;`);
  }

  if (!columnExists(db, "browser_takeovers", "auto_resume_on_clear")) {
    db.exec(
      `ALTER TABLE browser_takeovers ADD COLUMN auto_resume_on_clear INTEGER NOT NULL DEFAULT 0;`,
    );
  }
}
