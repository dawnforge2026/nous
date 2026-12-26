import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v18:
 * - Creates `hub_hook_runs` audit ledger for Hub Lifecycle Hooks (Guard + Observer)
 *   with supporting query indexes on `(event_name, created_at)` and `(session_id, created_at)`.
 * - Creates `relay_peers` table for `home`-only optional self-hosted E2EE blind relay peer pairing
 *   and immediate revocation enforcement.
 *
 * Designed to apply cleanly on top of v16 (isolated Wave 3B branch) AND v17 (integrated Wave 3A+3B).
 */
export function applyMigrationV18(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_hook_runs (
      id          TEXT PRIMARY KEY,
      hook_id     TEXT NOT NULL,
      hook_kind   TEXT NOT NULL CHECK(hook_kind IN ('guard', 'observer')),
      event_name  TEXT NOT NULL,
      session_id  TEXT,
      bot_id      TEXT,
      tool_name   TEXT,
      outcome     TEXT NOT NULL CHECK(outcome IN ('allow', 'deny', 'escalate_l2', 'observed', 'timeout', 'error')),
      reason      TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hub_hook_runs_event_created
      ON hub_hook_runs(event_name, created_at);
    CREATE INDEX IF NOT EXISTS idx_hub_hook_runs_session_created
      ON hub_hook_runs(session_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_peers (
      peer_id        TEXT PRIMARY KEY,
      label          TEXT NOT NULL,
      public_key_pem TEXT NOT NULL,
      fingerprint    TEXT NOT NULL UNIQUE,
      status         TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
      paired_at      INTEGER NOT NULL,
      last_seen_at   INTEGER,
      revoked_at     INTEGER
    );
  `);
}
