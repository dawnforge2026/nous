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
 * Standalone, 100% idempotent, zero-downtime SQLite migration v47:
 * Adds `scopes_json TEXT NOT NULL DEFAULT '["full"]'` to `relay_peers` so standalone
 * E2EE relay peers (e.g. `nous relay proxy`) support controlled opt-in `admin` scope
 * while preserving all existing rows safely as `["full"]`.
 */
export function applyMigrationV47(db: DatabaseSync): void {
  if (!tableExists(db, "relay_peers")) {
    return;
  }

  if (!columnExists(db, "relay_peers", "scopes_json")) {
    db.exec(`ALTER TABLE relay_peers ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '["full"]';`);
  }
}
