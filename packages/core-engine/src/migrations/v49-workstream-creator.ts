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
 * Standalone, 100% idempotent, zero-downtime SQLite migration v49:
 * Adds nullable `creator_session_id` and `creator_bot_id` columns to `workstreams`
 * so a session that creates a workstream (even while assigning another Bot as
 * `coordinatorBotId`) retains initial creator participant/write authorization cleanly
 * without weakening cross-workstream isolation for unrelated sessions.
 */
export function applyMigrationV49(db: DatabaseSync): void {
  if (!tableExists(db, "workstreams")) {
    return;
  }

  if (!columnExists(db, "workstreams", "creator_session_id")) {
    db.exec(`ALTER TABLE workstreams ADD COLUMN creator_session_id TEXT;`);
  }

  if (!columnExists(db, "workstreams", "creator_bot_id")) {
    db.exec(`ALTER TABLE workstreams ADD COLUMN creator_bot_id TEXT;`);
  }
}
