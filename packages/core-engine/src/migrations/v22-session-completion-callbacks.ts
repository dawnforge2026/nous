import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v22:
 * - Creates `session_completion_callbacks` table on Target Hubs to persist scoped outbound
 *   completion/progress callback registrations per session.
 * - `callback_token` is wiped to `""` immediately after successful terminal callback delivery
 *   so spent tokens never linger at rest.
 * - Creates index on `(session_id)` for fast event-driven lookup and atomic rollover migration.
 */
export function applyMigrationV22(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_completion_callbacks (
      id                   TEXT PRIMARY KEY,
      session_id           TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      callback_url         TEXT NOT NULL,
      callback_token       TEXT NOT NULL,
      last_sent_step_count INTEGER NOT NULL DEFAULT 0,
      last_sent_at         INTEGER,
      terminal_sent_at     INTEGER,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_completion_callbacks_session
      ON session_completion_callbacks(session_id);
  `);
}
