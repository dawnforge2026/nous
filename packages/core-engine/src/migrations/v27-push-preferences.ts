import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v27:
 * - Adds `preferences_json TEXT NOT NULL DEFAULT '{}'` to `device_push_channels`
 *   to persist per-device Quiet Hours (DND) windows and muted session IDs.
 */
export function applyMigrationV27(db: DatabaseSync): void {
  const columns = db
    .prepare("PRAGMA table_info(device_push_channels)")
    .all() as Array<{ name: string }>;
  const hasPreferencesJson = columns.some((col) => col.name === "preferences_json");
  if (!hasPreferencesJson) {
    db.exec(
      "ALTER TABLE device_push_channels ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';",
    );
  }
}
