import type { DatabaseSync } from "node:sqlite";

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function columnExists(db: DatabaseSync, tableName: string, columnName: string): boolean {
  const cols = db.prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`).all() as Array<{
    name: string;
  }>;
  return cols.some((c) => c.name === columnName);
}

/**
 * Standalone, 100% idempotent SQLite migration v45:
 * Installs narrow `sync_changelog` triggers for tables whose mutations directly change a
 * session's derived state (`waiting_wakeup` / `waiting_delegation`) without necessarily
 * mutating a tracked column on `sessions`:
 * 1. `cron_jobs` (one-shot wakeups: `schedule_mode = 'once'`): emits `('session', session_id, 'upsert')`
 *    on insert, update (when wakeup lifecycle/schedule columns change, emitting for both old & new
 *    `session_id` if reassigned), and delete (e.g. `auto_delete = 1` on fire or manual cancel).
 * 2. `external_delegations` & `delegation_batches`: emits `('session', parent_session_id, 'upsert')`
 *    on insert, lifecycle/completion update, or delete so `waiting_delegation` transitions propagate
 *    reliably over `GET /api/v1/sync/delta`.
 */
export function applyMigrationV45(db: DatabaseSync): void {
  if (!tableExists(db, "sync_changelog")) {
    return;
  }

  const nowExpr = "(CAST(strftime('%s', 'now') AS INTEGER) * 1000)";

  if (
    tableExists(db, "cron_jobs") &&
    columnExists(db, "cron_jobs", "schedule_mode") &&
    columnExists(db, "cron_jobs", "cancelled_at")
  ) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_cron_wakeups_insert AFTER INSERT ON cron_jobs
      WHEN NEW.schedule_mode = 'once' AND NEW.session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', NEW.session_id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_cron_wakeups_update AFTER UPDATE ON cron_jobs
      WHEN (NEW.schedule_mode = 'once' OR OLD.schedule_mode = 'once')
        AND (NEW.session_id IS NOT NULL OR OLD.session_id IS NOT NULL)
        AND (
          NEW.schedule_mode IS NOT OLD.schedule_mode
          OR NEW.enabled IS NOT OLD.enabled
          OR NEW.fired_at IS NOT OLD.fired_at
          OR NEW.run_at IS NOT OLD.run_at
          OR NEW.cancelled_at IS NOT OLD.cancelled_at
          OR NEW.session_id IS NOT OLD.session_id
          OR NEW.name IS NOT OLD.name
        )
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', NEW.session_id, 'upsert', COALESCE(NEW.fired_at, NEW.cancelled_at, ${nowExpr})
        WHERE NEW.schedule_mode = 'once' AND NEW.session_id IS NOT NULL;

        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', OLD.session_id, 'upsert', COALESCE(NEW.fired_at, NEW.cancelled_at, ${nowExpr})
        WHERE OLD.schedule_mode = 'once' AND OLD.session_id IS NOT NULL
          AND (NEW.session_id IS NOT OLD.session_id OR NEW.schedule_mode IS NOT OLD.schedule_mode);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_cron_wakeups_delete AFTER DELETE ON cron_jobs
      WHEN OLD.schedule_mode = 'once' AND OLD.session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', OLD.session_id, 'upsert', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "external_delegations")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_external_delegations_insert AFTER INSERT ON external_delegations
      WHEN NEW.parent_session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', NEW.parent_session_id, 'upsert', COALESCE(NEW.updated_at, NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_external_delegations_update AFTER UPDATE ON external_delegations
      WHEN (NEW.parent_session_id IS NOT NULL OR OLD.parent_session_id IS NOT NULL)
        AND (
          NEW.status IS NOT OLD.status
          OR NEW.completed_at IS NOT OLD.completed_at
          OR NEW.parent_session_id IS NOT OLD.parent_session_id
          OR NEW.target_bot_name IS NOT OLD.target_bot_name
          OR NEW.target_hub_label IS NOT OLD.target_hub_label
        )
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', NEW.parent_session_id, 'upsert', COALESCE(NEW.updated_at, NEW.completed_at, ${nowExpr})
        WHERE NEW.parent_session_id IS NOT NULL;

        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', OLD.parent_session_id, 'upsert', COALESCE(NEW.updated_at, NEW.completed_at, ${nowExpr})
        WHERE OLD.parent_session_id IS NOT NULL
          AND NEW.parent_session_id IS NOT OLD.parent_session_id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_external_delegations_delete AFTER DELETE ON external_delegations
      WHEN OLD.parent_session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', OLD.parent_session_id, 'upsert', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "delegation_batches")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_delegation_batches_insert AFTER INSERT ON delegation_batches
      WHEN NEW.parent_session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', NEW.parent_session_id, 'upsert', COALESCE(NEW.updated_at, NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_delegation_batches_update AFTER UPDATE ON delegation_batches
      WHEN (NEW.parent_session_id IS NOT NULL OR OLD.parent_session_id IS NOT NULL)
        AND (
          NEW.status IS NOT OLD.status
          OR NEW.completed_sessions IS NOT OLD.completed_sessions
          OR NEW.expected_sessions IS NOT OLD.expected_sessions
          OR NEW.parent_session_id IS NOT OLD.parent_session_id
        )
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', NEW.parent_session_id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr})
        WHERE NEW.parent_session_id IS NOT NULL;

        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        SELECT 'session', OLD.parent_session_id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr})
        WHERE OLD.parent_session_id IS NOT NULL
          AND NEW.parent_session_id IS NOT OLD.parent_session_id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_delegation_batches_delete AFTER DELETE ON delegation_batches
      WHEN OLD.parent_session_id IS NOT NULL
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('session', OLD.parent_session_id, 'upsert', ${nowExpr});
      END;
    `);
  }
}
