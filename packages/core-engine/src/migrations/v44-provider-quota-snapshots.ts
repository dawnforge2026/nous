import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v44:
 * Adds `provider_quota_snapshots` to persist sanitized provider quota readings across Hub restarts
 * so UI opens stay <50ms warm via Stale-While-Revalidate (SWR).
 */
export function applyMigrationV44(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
      node_id             TEXT NOT NULL,
      provider            TEXT NOT NULL,
      account_fingerprint TEXT,
      reading_json        TEXT NOT NULL,
      fetched_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (node_id, provider)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_quota_snapshots_fp
      ON provider_quota_snapshots(provider, account_fingerprint);
  `);
}
