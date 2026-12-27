import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v24:
 * - Creates `client_devices` for per-device QR-paired mobile/desktop/web credentials
 *   with SHA-256 `token_hash` storage and Ed25519 identity fingerprints.
 * - Creates `sync_changelog` monotonic change ledger for mobile-optimized delta sync
 *   with bounded retention pruning indexed on `(updated_at)`.
 * - Creates `device_push_channels` for pluggable push notification providers
 *   (`bark`, `webhook`, `apns`) cascaded on device deletion.
 */
export function applyMigrationV24(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS client_devices (
      device_id      TEXT PRIMARY KEY,
      label          TEXT NOT NULL,
      platform       TEXT NOT NULL CHECK(platform IN ('ios', 'android', 'desktop', 'web')),
      public_key_pem TEXT NOT NULL,
      fingerprint    TEXT NOT NULL UNIQUE,
      token_hash     TEXT NOT NULL UNIQUE,
      scopes_json    TEXT NOT NULL DEFAULT '["full"]',
      status         TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
      paired_at      INTEGER NOT NULL,
      last_seen_at   INTEGER,
      revoked_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_client_devices_status
      ON client_devices(status, paired_at DESC);

    CREATE TABLE IF NOT EXISTS sync_changelog (
      sync_seq    INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('bot', 'node', 'session', 'workstream', 'approval', 'decision', 'takeover', 'terminal_attention', 'job')),
      entity_id   TEXT NOT NULL,
      op          TEXT NOT NULL CHECK(op IN ('upsert', 'delete')),
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_changelog_updated_at
      ON sync_changelog(updated_at);

    CREATE TABLE IF NOT EXISTS device_push_channels (
      device_id           TEXT PRIMARY KEY REFERENCES client_devices(device_id) ON DELETE CASCADE,
      provider            TEXT NOT NULL CHECK(provider IN ('bark', 'webhook', 'apns')),
      endpoint_url        TEXT,
      device_key_or_token TEXT,
      encryption_key_b64  TEXT,
      events_json         TEXT NOT NULL DEFAULT '["turn_completed","turn_failed","approval_req","decision_requested"]',
      deep_link_scheme    TEXT NOT NULL DEFAULT 'nous',
      enabled             INTEGER NOT NULL DEFAULT 1,
      updated_at          INTEGER NOT NULL
    );
  `);
}
