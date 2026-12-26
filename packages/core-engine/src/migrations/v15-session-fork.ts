import type { DatabaseSync } from "node:sqlite";

const SESSIONS_V15_COLUMNS = [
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
  "created_at",
  "updated_at",
] as const;

const SESSIONS_V15_COLUMN_SET = new Set<string>(SESSIONS_V15_COLUMNS);

const SESSIONS_V15_NEW_TABLE_SQL = `
CREATE TABLE sessions_v15_new (
  id                         TEXT PRIMARY KEY,
  bot_id                     TEXT NOT NULL REFERENCES bots(id),
  node_id                    TEXT NOT NULL REFERENCES nodes(id),
  parent_session_id          TEXT,
  root_session_id            TEXT NOT NULL,
  edge_kind                  TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover', 'fork')),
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
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);
`;

export interface MigrationV15Result {
  rebuiltSessions: boolean;
  addedWorktreesColumn: boolean;
}

function sessionsTableSupportsFork(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  const hasForkConstraint = /CHECK\s*\(\s*edge_kind\s+IN\s*\([^)]*'fork'[^)]*\)\s*\)/i.test(sql);
  if (!hasForkConstraint) return false;
  const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  return colSet.has("forked_from_session_id") && colSet.has("forked_at_turn");
}

function worktreesHasClonedFromColumn(db: DatabaseSync): boolean {
  const cols = db.prepare("PRAGMA table_info(worktrees)").all() as Array<{ name: string }>;
  return cols.some((c) => c.name === "cloned_from_worktree_id");
}

/**
 * Idempotent SQLite v15 migration for Non-Destructive Session Forking + CoW Worktree Cloning:
 * - Transactionally rebuilds `sessions` to expand `edge_kind CHECK(edge_kind IN ('root', 'delegation', 'rollover', 'fork'))`
 *   and add nullable `forked_from_session_id TEXT` and `forked_at_turn INTEGER` columns while preserving
 *   every column, row, index, foreign key reference, and FTS5 linkage.
 * - Properly toggles `PRAGMA foreign_keys = OFF` outside the transaction, validates `PRAGMA foreign_key_check`
 *   before committing, and restores `PRAGMA foreign_keys = ON` in a `finally` block.
 * - Adds nullable `cloned_from_worktree_id TEXT` on `worktrees`.
 */
export function applyMigrationV15(db: DatabaseSync): MigrationV15Result {
  const needsSessionsRebuild = !sessionsTableSupportsFork(db);
  const needsWorktreesColumn = !worktreesHasClonedFromColumn(db);

  if (needsSessionsRebuild) {
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const hadForeignKeys = fkRow?.foreign_keys !== 0;

    // SQLite ignores PRAGMA foreign_keys changes inside a transaction — MUST run outside BEGIN.
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DROP TABLE IF EXISTS sessions_v15_new;");
        db.exec(SESSIONS_V15_NEW_TABLE_SQL);

        const existingCols = (
          db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
        )
          .map((c) => c.name)
          .filter((name) => SESSIONS_V15_COLUMN_SET.has(name));

        if (existingCols.length > 0) {
          const colList = existingCols.join(", ");
          db.exec(
            `INSERT INTO sessions_v15_new (${colList}) SELECT ${colList} FROM sessions;`,
          );
        }

        db.exec("DROP TABLE sessions;");
        db.exec("ALTER TABLE sessions_v15_new RENAME TO sessions;");

        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_workstream ON sessions(workstream_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_rolled_over_to ON sessions(rolled_over_to);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_logical_lane_id ON sessions(logical_lane_id);");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id);");

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `SQLite v15 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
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

  if (needsWorktreesColumn) {
    db.exec("ALTER TABLE worktrees ADD COLUMN cloned_from_worktree_id TEXT;");
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_worktrees_cloned_from ON worktrees(cloned_from_worktree_id);");

  return {
    rebuiltSessions: needsSessionsRebuild,
    addedWorktreesColumn: needsWorktreesColumn,
  };
}
