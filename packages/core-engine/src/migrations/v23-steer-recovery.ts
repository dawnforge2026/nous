import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v23:
 * - Creates `pending_steer_recoveries` table to durably queue unconsumed `user_steer`
 *   (`mode = 'prompt_followup'`) messages whose active turn was interrupted (e.g., node
 *   crash/disconnect reconcile to `interrupted_unknown` or Hub lifecycle restart/upgrade).
 * - Enforces exact-once recovery per original steer via `UNIQUE(steer_event_id)` and
 *   atomic `pending -> claiming -> dispatched` state transitions.
 */
export function applyMigrationV23(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_steer_recoveries (
      id                TEXT PRIMARY KEY,
      session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      steer_event_id    TEXT NOT NULL UNIQUE,
      steer_id          TEXT NOT NULL,
      origin_run_id     TEXT NOT NULL,
      origin_turn       INTEGER NOT NULL,
      origin_gen        INTEGER NOT NULL,
      text              TEXT NOT NULL,
      artifacts_json    TEXT NOT NULL DEFAULT '[]',
      status            TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'claiming', 'dispatched', 'cancelled')),
      dispatched_run_id TEXT,
      created_at        INTEGER NOT NULL,
      dispatched_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_pending_steer_recoveries_session
      ON pending_steer_recoveries(session_id, status, created_at);
  `);
}
