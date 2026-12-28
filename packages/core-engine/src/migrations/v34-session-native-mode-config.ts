import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v34:
 * - Adds nullable `current_mode_id` and `extra_config_options_json` columns to `sessions`
 *   so native ACP mode selections and provider-specific config options persist across turns
 *   and rollovers.
 */
export function applyMigrationV34(db: DatabaseSync): void {
  const sessionColumns = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  const existing = new Set(sessionColumns.map((col) => col.name));
  if (!existing.has("current_mode_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN current_mode_id TEXT;");
  }
  if (!existing.has("extra_config_options_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN extra_config_options_json TEXT;");
  }
}
