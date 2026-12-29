import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v35:
 * - Adds `tags_json TEXT NOT NULL DEFAULT '[]'` column to `sessions` for user-managed session tags.
 * - Creates `turn_bookmarks` table & composite index for server-synced per-turn bookmarks.
 */
export function applyMigrationV35(db: DatabaseSync): void {
  const sessionColumns = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  const existing = new Set(sessionColumns.map((col) => col.name));
  if (!existing.has("tags_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS turn_bookmarks (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      note       TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(session_id, turn_index)
    );
    CREATE INDEX IF NOT EXISTS idx_turn_bookmarks_session
      ON turn_bookmarks(session_id, turn_index ASC);
  `);
}
