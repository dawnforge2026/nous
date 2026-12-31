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
 * Standalone, 100% idempotent, zero-downtime SQLite migration v46:
 * Adds session-level permission mode override (`permission_mode TEXT`) and irreversible
 * non-owner guest lock (`owner_locked_readonly INTEGER NOT NULL DEFAULT 0`) to `sessions`
 * via pure `ALTER TABLE ... ADD COLUMN` statements (never rebuilding `sessions` or `bots`).
 */
export function applyMigrationV46(db: DatabaseSync): void {
  if (!tableExists(db, "sessions")) {
    return;
  }

  if (!columnExists(db, "sessions", "permission_mode")) {
    db.exec("ALTER TABLE sessions ADD COLUMN permission_mode TEXT;");
  }

  if (!columnExists(db, "sessions", "owner_locked_readonly")) {
    db.exec("ALTER TABLE sessions ADD COLUMN owner_locked_readonly INTEGER NOT NULL DEFAULT 0;");
  }
}
