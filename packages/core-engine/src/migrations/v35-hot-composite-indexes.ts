import type { DatabaseSync } from "node:sqlite";

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return Boolean(row);
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * Standalone, 100% idempotent SQLite migration v35:
 * - Creates 6 hot composite indexes to eliminate full table scans on outbox reconciliation,
 *   stalled-job sweeps, bot/sidebar session lists, and observatory event queries:
 *   1. `outbox_effects(run_id, effect_type)`
 *   2. `jobs(node_id, state)`
 *   3. `jobs(state, last_activity_at)`
 *   4. `sessions(bot_id, updated_at DESC)`
 *   5. `sessions(archived, pinned DESC, updated_at DESC)`
 *   6. `session_events(kind, superseded, seq DESC)`
 * - Adds nullable `remote_lane_session_ids_json` column to `external_delegations` so federated
 *   multi-lane races persist all remote lane session IDs for full cancel & liveness reconciliation.
 */
export function applyMigrationV35(db: DatabaseSync): void {
  if (tableExists(db, "outbox_effects")) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_outbox_run_effect
        ON outbox_effects(run_id, effect_type);
    `);
  }

  if (tableExists(db, "jobs")) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_node_state
        ON jobs(node_id, state);
      CREATE INDEX IF NOT EXISTS idx_jobs_state_last_activity
        ON jobs(state, last_activity_at);
    `);
  }

  if (tableExists(db, "sessions")) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated
        ON sessions(bot_id, updated_at DESC);
    `);
    if (columnExists(db, "sessions", "archived") && columnExists(db, "sessions", "pinned")) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_archived_pinned_updated
          ON sessions(archived, pinned DESC, updated_at DESC);
      `);
    }
  }

  if (tableExists(db, "session_events")) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_session_events_kind_superseded_seq
        ON session_events(kind, superseded, seq DESC);
    `);
  }

  if (
    tableExists(db, "external_delegations") &&
    !columnExists(db, "external_delegations", "remote_lane_session_ids_json")
  ) {
    db.exec(`
      ALTER TABLE external_delegations
        ADD COLUMN remote_lane_session_ids_json TEXT;
    `);
  }

  if (tableExists(db, "schema_meta")) {
    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined;
    const current = Number(row?.value ?? 0);
    if (!Number.isFinite(current) || current < 35) {
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '35')").run();
    }
  }
}
