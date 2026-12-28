import type { DatabaseSync } from "node:sqlite";

const SESSIONS_V30_COLUMNS = [
  "id",
  "bot_id",
  "node_id",
  "parent_session_id",
  "root_session_id",
  "edge_kind",
  "logical_lane_id",
  "delegation_depth",
  "entity_key",
  "title",
  "source",
  "project_id",
  "workstream_id",
  "stage_tag",
  "context_mode",
  "worktree_id",
  "worktree_path",
  "branch_name",
  "provider",
  "model",
  "effort",
  "context_window_tokens",
  "last_turn_input_tokens",
  "last_turn_context_tokens",
  "peak_context_tokens",
  "native_session_ref",
  "generation",
  "status",
  "turn_count",
  "step_count",
  "total_input_tokens",
  "total_cached_tokens",
  "total_output_tokens",
  "continuity_brief",
  "rolled_over_to",
  "latest_plan_json",
  "effective_tool_groups_json",
  "forked_from_session_id",
  "forked_at_turn",
  "archived",
  "pinned",
  "sidechat_can_run",
  "sidechat_closed",
  "first_user_preview",
  "last_message_preview",
  "created_at",
  "updated_at",
] as const;

const SESSIONS_V30_COLUMN_SET = new Set<string>(SESSIONS_V30_COLUMNS);

const SESSIONS_V30_NEW_TABLE_SQL = `
CREATE TABLE sessions_v30_new (
  id                         TEXT PRIMARY KEY,
  bot_id                     TEXT NOT NULL REFERENCES bots(id),
  node_id                    TEXT NOT NULL REFERENCES nodes(id),
  parent_session_id          TEXT,
  root_session_id            TEXT NOT NULL,
  edge_kind                  TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover', 'fork', 'sidechat')),
  logical_lane_id            TEXT,
  delegation_depth           INTEGER NOT NULL DEFAULT 0,
  entity_key                 TEXT,
  title                      TEXT,
  source                     TEXT,
  project_id                 TEXT,
  workstream_id              TEXT,
  stage_tag                  TEXT,
  context_mode               TEXT NOT NULL DEFAULT 'standard' CHECK(context_mode IN ('standard', 'minimal')),
  worktree_id                TEXT,
  worktree_path              TEXT,
  branch_name                TEXT,
  provider                   TEXT NOT NULL,
  model                      TEXT NOT NULL,
  effort                     TEXT NOT NULL,
  context_window_tokens      INTEGER NOT NULL DEFAULT 200000,
  last_turn_input_tokens     INTEGER NOT NULL DEFAULT 0,
  last_turn_context_tokens   INTEGER,
  peak_context_tokens        INTEGER NOT NULL DEFAULT 0,
  native_session_ref         TEXT,
  generation                 INTEGER NOT NULL DEFAULT 1,
  status                     TEXT NOT NULL DEFAULT 'idle'
    CHECK(status IN ('idle', 'running', 'awaiting_approval', 'checkpointing', 'paused', 'interrupted_unknown', 'closed')),
  turn_count                 INTEGER NOT NULL DEFAULT 0,
  step_count                 INTEGER NOT NULL DEFAULT 0,
  total_input_tokens         INTEGER NOT NULL DEFAULT 0,
  total_cached_tokens        INTEGER NOT NULL DEFAULT 0,
  total_output_tokens        INTEGER NOT NULL DEFAULT 0,
  continuity_brief           TEXT,
  rolled_over_to             TEXT,
  latest_plan_json           TEXT,
  effective_tool_groups_json TEXT,
  forked_from_session_id     TEXT,
  forked_at_turn             INTEGER,
  archived                   INTEGER NOT NULL DEFAULT 0,
  pinned                     INTEGER NOT NULL DEFAULT 0,
  sidechat_can_run           INTEGER NOT NULL DEFAULT 0,
  sidechat_closed            INTEGER NOT NULL DEFAULT 0,
  first_user_preview         TEXT,
  last_message_preview       TEXT,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);
`;

export interface MigrationV30Result {
  rebuiltSessions: boolean;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function sessionsTableSupportsSidechat(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  const hasSidechatConstraint = /CHECK\s*\(\s*edge_kind\s+IN\s*\([^)]*'sidechat'[^)]*\)\s*\)/i.test(
    sql,
  );
  if (!hasSidechatConstraint) return false;
  const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  return colSet.has("sidechat_can_run") && colSet.has("sidechat_closed");
}

function recreateSessionSyncTriggersIfNeeded(db: DatabaseSync): void {
  if (!tableExists(db, "sync_changelog")) return;
  const nowExpr = "(CAST(strftime('%s', 'now') AS INTEGER) * 1000)";
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sync_sessions_insert AFTER INSERT ON sessions
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('session', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sync_sessions_update AFTER UPDATE ON sessions
    WHEN NEW.status IS NOT OLD.status
      OR NEW.title IS NOT OLD.title
      OR NEW.archived IS NOT OLD.archived
      OR NEW.pinned IS NOT OLD.pinned
      OR NEW.sidechat_can_run IS NOT OLD.sidechat_can_run
      OR NEW.sidechat_closed IS NOT OLD.sidechat_closed
      OR NEW.workstream_id IS NOT OLD.workstream_id
      OR NEW.stage_tag IS NOT OLD.stage_tag
      OR NEW.context_mode IS NOT OLD.context_mode
      OR NEW.project_id IS NOT OLD.project_id
      OR NEW.worktree_id IS NOT OLD.worktree_id
      OR NEW.worktree_path IS NOT OLD.worktree_path
      OR NEW.branch_name IS NOT OLD.branch_name
      OR NEW.provider IS NOT OLD.provider
      OR NEW.model IS NOT OLD.model
      OR NEW.effort IS NOT OLD.effort
      OR NEW.turn_count IS NOT OLD.turn_count
      OR NEW.rolled_over_to IS NOT OLD.rolled_over_to
      OR NEW.latest_plan_json IS NOT OLD.latest_plan_json
      OR NEW.first_user_preview IS NOT OLD.first_user_preview
      OR NEW.last_message_preview IS NOT OLD.last_message_preview
      OR NEW.generation IS NOT OLD.generation
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('session', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sync_sessions_delete AFTER DELETE ON sessions
    BEGIN
      INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
      VALUES ('session', OLD.id, 'delete', ${nowExpr});
    END;
  `);
}

/**
 * Standalone, 100% idempotent SQLite migration v30 (Side Chat / Non-Intrusive Contextual Sidecar):
 * - Transactionally rebuilds `sessions` to expand `edge_kind CHECK` with `'sidechat'` and add
 *   `sidechat_can_run` (default 0) and `sidechat_closed` (default 0), preserving all existing
 *   rows, columns (including v25 inline previews), indexes, v25 sync triggers, and foreign keys.
 * - Creates composite index `idx_sessions_parent_edge_kind` for fast parent-scoped sidechat lookups.
 */
export function applyMigrationV30(db: DatabaseSync): MigrationV30Result {
  const needsRebuild = tableExists(db, "sessions") && !sessionsTableSupportsSidechat(db);

  if (needsRebuild) {
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const hadForeignKeys = fkRow?.foreign_keys !== 0;

    // SQLite ignores PRAGMA foreign_keys changes inside a transaction — MUST run outside BEGIN.
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DROP TABLE IF EXISTS sessions_v30_new;");
        db.exec(SESSIONS_V30_NEW_TABLE_SQL);

        const existingCols = (
          db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
        )
          .map((c) => c.name)
          .filter((name) => SESSIONS_V30_COLUMN_SET.has(name));

        if (existingCols.length > 0) {
          const colList = existingCols.join(", ");
          db.exec(
            `INSERT INTO sessions_v30_new (${colList}) SELECT ${colList} FROM sessions;`,
          );
        }

        db.exec("DROP TABLE sessions;");
        db.exec("ALTER TABLE sessions_v30_new RENAME TO sessions;");

        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_workstream ON sessions(workstream_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_rolled_over_to ON sessions(rolled_over_to);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_logical_lane_id ON sessions(logical_lane_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id);");
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_sessions_parent_edge_kind ON sessions(parent_session_id, edge_kind, updated_at DESC);",
        );

        recreateSessionSyncTriggersIfNeeded(db);

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `SQLite v30 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    } finally {
      if (hadForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_sessions_parent_edge_kind ON sessions(parent_session_id, edge_kind, updated_at DESC);",
  );

  return { rebuiltSessions: needsRebuild };
}
