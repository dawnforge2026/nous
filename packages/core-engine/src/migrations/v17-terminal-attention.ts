import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v17:
 * - Creates `terminal_attention` table for persisting `herdr-core` (`hc`) terminal
 *   agent attention items surfaced in the unified "Needs You" inbox.
 * - Creates unique `(node_id, terminal_address)` index for fingerprint-aware upsert
 *   and `(status, last_seen_at)` index for fast inbox queries.
 */
export function applyMigrationV17(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_attention (
      id               TEXT PRIMARY KEY,
      node_id          TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      terminal_address TEXT NOT NULL,
      terminal_name    TEXT,
      agent_kind       TEXT,
      state            TEXT NOT NULL,
      turn             INTEGER,
      cwd              TEXT,
      snippet          TEXT,
      fingerprint      TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'replied', 'dismissed', 'resolved')),
      first_seen_at    INTEGER NOT NULL,
      last_seen_at     INTEGER NOT NULL,
      resolved_at      INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_attention_node_addr
      ON terminal_attention(node_id, terminal_address);
    CREATE INDEX IF NOT EXISTS idx_terminal_attention_status_seen
      ON terminal_attention(status, last_seen_at);
  `);
}
