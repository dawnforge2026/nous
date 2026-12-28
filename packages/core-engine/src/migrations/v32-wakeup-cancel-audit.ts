import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v32:
 * - Adds nullable cancellation audit columns (`cancelled_at`, `cancelled_by_session_id`,
 *   `cancel_reason`) to `cron_jobs` so cancelled one-shot wakeups record when, by whom,
 *   and why they were cancelled instead of appearing indistinguishable from stalled jobs.
 */
export function applyMigrationV32(db: DatabaseSync): void {
  const columns = db
    .prepare("PRAGMA table_info(cron_jobs)")
    .all() as Array<{ name: string }>;
  const existing = new Set(columns.map((col) => col.name));
  if (!existing.has("cancelled_at")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN cancelled_at INTEGER;");
  }
  if (!existing.has("cancelled_by_session_id")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN cancelled_by_session_id TEXT;");
  }
  if (!existing.has("cancel_reason")) {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN cancel_reason TEXT;");
  }
}
