import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent, zero-downtime SQLite migration v50:
 * Adds generic Plugin System persistence tables:
 * - `plugin_states`: enabled state, approved permissions fingerprint hash, non-secret config & slot defaults
 * - `plugin_snapshots`: SWR-cached data source snapshots & redacted summary badges
 * - `plugin_kv`: plugin-private key-value storage
 */
export function applyMigrationV50(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_states (
      plugin_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      approved_permissions_hash TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      slot_defaults_json TEXT NOT NULL DEFAULT '{}',
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_snapshots (
      plugin_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      scope_key TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      payload_json TEXT,
      summary_json TEXT,
      error TEXT,
      fetched_at INTEGER NOT NULL,
      expires_at INTEGER,
      duration_ms INTEGER,
      PRIMARY KEY (plugin_id, source_id, scope_key)
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_snapshots_plugin
      ON plugin_snapshots(plugin_id, fetched_at DESC);

    CREATE TABLE IF NOT EXISTS plugin_kv (
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, key)
    );
  `);
}
