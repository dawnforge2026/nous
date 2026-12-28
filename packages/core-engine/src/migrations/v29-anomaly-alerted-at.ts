import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v29:
 * - Adds `alerted_at INTEGER` to `agent_anomalies` to durably track whether a
 *   critical anomaly has already dispatched its alert across Hub restarts.
 * - Backfills pre-existing open critical anomalies during initial column addition
 *   so upgrading/restarting a Hub never triggers a historical notification storm.
 */
export function applyMigrationV29(db: DatabaseSync): void {
  const columns = db
    .prepare("PRAGMA table_info(agent_anomalies)")
    .all() as Array<{ name: string }>;
  const hasAlertedAt = columns.some((col) => col.name === "alerted_at");
  if (!hasAlertedAt) {
    db.exec("ALTER TABLE agent_anomalies ADD COLUMN alerted_at INTEGER;");
    db.exec(
      `UPDATE agent_anomalies
       SET alerted_at = COALESCE(last_seen_at, first_seen_at)
       WHERE status = 'open' AND severity = 'critical' AND alerted_at IS NULL;`,
    );
  }
}
