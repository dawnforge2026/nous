import type { DatabaseSync } from "node:sqlite";

export interface MigrationV52Result {
  rebuiltSessions: boolean;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function sessionsTableSupportsRoomLane(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  return /CHECK\s*\(\s*edge_kind\s+IN\s*\([^)]*'room_lane'[^)]*\)\s*\)/i.test(sql);
}

function buildRebuiltSessionsTableSql(existingSql: string): string {
  // Replace table name `sessions` with `sessions_v52_new`
  const renamed = existingSql.replace(
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?sessions"?|`?sessions`?)/i,
    "CREATE TABLE sessions_v52_new",
  );
  // Expand the `edge_kind` CHECK constraint to include `'room_lane'`
  const expanded = renamed.replace(
    /CHECK\s*\(\s*edge_kind\s+IN\s*\(([^)]+)\)\s*\)/i,
    (_full, inner: string) => {
      if (/'room_lane'/i.test(inner)) {
        return `CHECK(edge_kind IN (${inner}))`;
      }
      return `CHECK(edge_kind IN (${inner.trim()}, 'room_lane'))`;
    },
  );
  if (expanded === renamed) {
    throw new Error(
      "Failed to expand sessions edge_kind CHECK constraint for v52 room_lane migration",
    );
  }
  return expanded;
}

/**
 * Standalone, 100% idempotent, zero-downtime SQLite migration v52:
 * 1. Creates unified CollabRoom persistence tables:
 *    - `collab_rooms`
 *    - `collab_room_members`
 *    - `collab_room_posts`
 *    - `collab_room_tasks`
 * 2. Transactionally expands `sessions.edge_kind` CHECK constraint to allow `'room_lane'`
 *    for unlisted Bot private lane sessions, preserving all existing columns, rows, indexes,
 *    sync triggers, and foreign-key integrity.
 */
export function applyMigrationV52(db: DatabaseSync): MigrationV52Result {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collab_rooms (
      id                      TEXT PRIMARY KEY,
      kind                    TEXT NOT NULL,
      title                   TEXT NOT NULL,
      floor_policy            TEXT NOT NULL,
      status                  TEXT NOT NULL DEFAULT 'active',
      council_stage           TEXT NOT NULL DEFAULT 'idle',
      active_blind_round_id   TEXT,
      workstream_id           TEXT,
      project_id              TEXT,
      parent_session_id       TEXT,
      goal_json               TEXT NOT NULL DEFAULT '{}',
      config_json             TEXT NOT NULL DEFAULT '{}',
      next_seq                INTEGER NOT NULL DEFAULT 1,
      bot_turns_since_owner   INTEGER NOT NULL DEFAULT 0,
      auto_hops_since_owner   INTEGER NOT NULL DEFAULT 0,
      watchdog_state_json     TEXT NOT NULL DEFAULT '{}',
      created_at              INTEGER NOT NULL,
      updated_at              INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_collab_rooms_status_updated
      ON collab_rooms(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_collab_rooms_workstream
      ON collab_rooms(workstream_id);
    CREATE INDEX IF NOT EXISTS idx_collab_rooms_parent_session
      ON collab_rooms(parent_session_id);

    CREATE TABLE IF NOT EXISTS collab_room_members (
      room_id             TEXT NOT NULL REFERENCES collab_rooms(id) ON DELETE CASCADE,
      member_id           TEXT NOT NULL,
      handle              TEXT NOT NULL,
      display_name        TEXT NOT NULL,
      role                TEXT NOT NULL,
      runtime_kind        TEXT NOT NULL,
      bot_id              TEXT,
      node_id             TEXT,
      peer_id             TEXT,
      private_session_id  TEXT,
      provider            TEXT,
      model               TEXT,
      effort              TEXT,
      workspace_mode      TEXT NOT NULL DEFAULT 'inherit',
      worktree_branch     TEXT,
      channels_json       TEXT NOT NULL DEFAULT '["main"]',
      state               TEXT NOT NULL DEFAULT 'idle',
      last_read_seq       INTEGER NOT NULL DEFAULT 0,
      last_post_seq       INTEGER NOT NULL DEFAULT 0,
      last_activity_at    INTEGER NOT NULL,
      usage_json          TEXT,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (room_id, member_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_room_members_room_handle
      ON collab_room_members(room_id, handle);
    CREATE INDEX IF NOT EXISTS idx_collab_room_members_private_session
      ON collab_room_members(private_session_id);

    CREATE TABLE IF NOT EXISTS collab_room_posts (
      room_id             TEXT NOT NULL REFERENCES collab_rooms(id) ON DELETE CASCADE,
      seq                 INTEGER NOT NULL,
      channel             TEXT NOT NULL DEFAULT 'main',
      author_id           TEXT NOT NULL,
      author_handle       TEXT NOT NULL,
      author_display_name TEXT NOT NULL,
      author_model_badge  TEXT,
      kind                TEXT NOT NULL DEFAULT 'chat',
      mentions_json       TEXT NOT NULL DEFAULT '[]',
      blind_round_id      TEXT,
      revealed            INTEGER NOT NULL DEFAULT 1,
      content             TEXT NOT NULL,
      private_trace_json  TEXT,
      created_at          INTEGER NOT NULL,
      PRIMARY KEY (room_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_collab_room_posts_room_channel_seq
      ON collab_room_posts(room_id, channel, seq);

    CREATE TABLE IF NOT EXISTS collab_room_tasks (
      room_id             TEXT NOT NULL REFERENCES collab_rooms(id) ON DELETE CASCADE,
      task_id             TEXT NOT NULL,
      title               TEXT NOT NULL,
      assignee_handle     TEXT,
      depends_on_json     TEXT NOT NULL DEFAULT '[]',
      status              TEXT NOT NULL DEFAULT 'todo',
      execution_ref_json  TEXT,
      verify_command      TEXT,
      verify_passed       INTEGER,
      summary             TEXT,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (room_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collab_room_tasks_status
      ON collab_room_tasks(room_id, status);
  `);

  const needsRebuild = tableExists(db, "sessions") && !sessionsTableSupportsRoomLane(db);
  if (!needsRebuild) {
    return { rebuiltSessions: false };
  }

  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined;
  if (!tableRow?.sql) {
    return { rebuiltSessions: false };
  }

  const newTableSql = buildRebuiltSessionsTableSql(tableRow.sql);

  // Capture all explicit indexes and triggers on `sessions` before dropping
  const schemaObjects = db
    .prepare(
      `SELECT type, sql FROM sqlite_master
       WHERE tbl_name = 'sessions' AND type IN ('index', 'trigger') AND sql IS NOT NULL`,
    )
    .all() as Array<{ type: string; sql: string }>;

  const existingCols = (
    db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
  ).map((c) => c.name);

  const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  const hadForeignKeys = fkRow?.foreign_keys !== 0;

  // SQLite ignores PRAGMA foreign_keys changes inside a transaction — MUST run outside BEGIN.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec("DROP TABLE IF EXISTS sessions_v52_new;");
      db.exec(newTableSql);

      if (existingCols.length > 0) {
        const quotedCols = existingCols.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
        db.exec(
          `INSERT INTO sessions_v52_new (${quotedCols}) SELECT ${quotedCols} FROM sessions;`,
        );
      }

      db.exec("DROP TABLE sessions;");
      db.exec("ALTER TABLE sessions_v52_new RENAME TO sessions;");

      for (const obj of schemaObjects) {
        db.exec(`${obj.sql};`);
      }

      const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        throw new Error(
          `SQLite v52 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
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

  return { rebuiltSessions: true };
}
