import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v19:
 * - Creates `approval_grants` table for persistent scoped Soft L2 approval grants
 *   (`lane` for `allow_session` surviving Auto-Rollover, `tree` for `allow_tree` across
 *   delegated task trees, and `bot` for bot-level grants).
 * - Adds unique index on `(scope_kind, scope_id, matched_rule, target_scope)` plus
 *   lookup indexes on `(scope_kind, scope_id)` and `(bot_id)`.
 */
export function applyMigrationV19(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_grants (
      id           TEXT PRIMARY KEY,
      scope_kind   TEXT NOT NULL CHECK(scope_kind IN ('lane', 'tree', 'bot')),
      scope_id     TEXT NOT NULL,
      bot_id       TEXT,
      matched_rule TEXT NOT NULL,
      target_scope TEXT NOT NULL DEFAULT '*',
      granted_by   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_grants_unique
      ON approval_grants(scope_kind, scope_id, matched_rule, target_scope);
    CREATE INDEX IF NOT EXISTS idx_approval_grants_scope
      ON approval_grants(scope_kind, scope_id);
    CREATE INDEX IF NOT EXISTS idx_approval_grants_bot
      ON approval_grants(bot_id);
  `);
}
