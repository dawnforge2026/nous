import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v21:
 * - Creates `external_delegations` table tracking cross-profile / cross-hub federated
 *   delegations with strict one-way isolation (only SHA-256 `callback_token_hash` is persisted;
 *   never plaintext callback tokens or remote Hub admin credentials).
 * - Creates indexes on `(parent_session_id)`, `(root_session_id)`, `(remote_session_id)`,
 *   and `(batch_key)` for fast trace aggregation, callback lookup, and `wait_all` barrier checks.
 */
export function applyMigrationV21(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_delegations (
      id                      TEXT PRIMARY KEY,
      parent_session_id       TEXT NOT NULL,
      root_session_id         TEXT NOT NULL,
      workstream_id           TEXT,
      batch_key               TEXT,
      wake_policy             TEXT NOT NULL DEFAULT 'immediate'
        CHECK(wake_policy IN ('immediate', 'wait_all')),
      target_hub_label        TEXT NOT NULL,
      target_profile          TEXT,
      target_bot_name         TEXT NOT NULL,
      remote_session_id       TEXT NOT NULL,
      remote_hub_url          TEXT,
      title                   TEXT NOT NULL,
      branch_name             TEXT,
      status                  TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
      step_count              INTEGER NOT NULL DEFAULT 0,
      summary                 TEXT,
      pr_url                  TEXT,
      callback_token_hash     TEXT NOT NULL,
      wake_parent_on_complete INTEGER NOT NULL DEFAULT 1,
      wake_dispatched_at      INTEGER,
      created_at              INTEGER NOT NULL,
      updated_at              INTEGER NOT NULL,
      completed_at            INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_external_delegations_parent
      ON external_delegations(parent_session_id);
    CREATE INDEX IF NOT EXISTS idx_external_delegations_root
      ON external_delegations(root_session_id);
    CREATE INDEX IF NOT EXISTS idx_external_delegations_remote_session
      ON external_delegations(remote_session_id);
    CREATE INDEX IF NOT EXISTS idx_external_delegations_batch
      ON external_delegations(batch_key);
  `);
}
