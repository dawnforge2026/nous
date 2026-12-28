import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v35:
 * - Creates `session_queued_turns` table + composite FIFO lookup index for non-interrupting
 *   multi-turn follow-up staging across Hub restarts and session rollovers.
 * - Adds `queue_paused` and `queue_pause_reason` columns to `sessions` so error/cancel/budget
 *   safety pauses persist cleanly across restarts.
 */
export function applyMigrationV35(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_queued_turns (
      id             TEXT PRIMARY KEY,
      session_id     TEXT NOT NULL,
      position       INTEGER NOT NULL,
      user_prompt    TEXT NOT NULL,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      cwd            TEXT,
      status         TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'dispatched', 'cancelled')),
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_turns_session_pos
      ON session_queued_turns(session_id, status, position ASC);
  `);

  const sessionColumns = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  const existing = new Set(sessionColumns.map((col) => col.name));
  if (!existing.has("queue_paused")) {
    db.exec("ALTER TABLE sessions ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0;");
  }
  if (!existing.has("queue_pause_reason")) {
    db.exec("ALTER TABLE sessions ADD COLUMN queue_pause_reason TEXT;");
  }
}
