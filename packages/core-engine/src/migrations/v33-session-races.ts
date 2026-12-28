import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v33:
 * - Creates `session_races` and `session_race_lanes` tables for unified Multi-Lane Race / Compare (Arena).
 * - Adds nullable `race_id` and `race_lane_id` columns + `idx_sessions_race_id` index on `sessions`
 *   so `SessionSummary` exposes race membership without N+1 queries.
 */
export function applyMigrationV33(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_races (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      initial_prompt    TEXT NOT NULL,
      source_session_id TEXT,
      source_turn_index INTEGER,
      parent_session_id TEXT,
      workstream_id     TEXT,
      project_id        TEXT,
      isolation_mode    TEXT NOT NULL DEFAULT 'auto_isolated'
        CHECK(isolation_mode IN ('auto_isolated', 'cow_clone', 'new_worktree', 'shared_readonly')),
      blind_mode        INTEGER NOT NULL DEFAULT 0,
      blind_revealed_at INTEGER,
      status            TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('running', 'completed', 'decided', 'archived')),
      winner_lane_id    TEXT,
      winner_session_id TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_race_lanes (
      race_id           TEXT NOT NULL REFERENCES session_races(id) ON DELETE CASCADE,
      lane_id           TEXT NOT NULL,
      lane_index        INTEGER NOT NULL,
      label             TEXT NOT NULL,
      blind_alias       TEXT NOT NULL,
      bot_id            TEXT NOT NULL,
      node_id           TEXT NOT NULL,
      session_id        TEXT NOT NULL,
      provider          TEXT NOT NULL,
      model             TEXT NOT NULL,
      effort            TEXT NOT NULL,
      worktree_id       TEXT,
      worktree_path     TEXT,
      branch_name       TEXT,
      status            TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'eliminated', 'winner', 'failed')),
      eliminated_at     INTEGER,
      eliminated_reason TEXT,
      created_at        INTEGER NOT NULL,
      PRIMARY KEY (race_id, lane_id)
    );

    CREATE INDEX IF NOT EXISTS idx_session_races_parent
      ON session_races(parent_session_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_races_workstream
      ON session_races(workstream_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_race_lanes_session
      ON session_race_lanes(session_id);
  `);

  const sessionColumns = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  const existing = new Set(sessionColumns.map((col) => col.name));
  if (!existing.has("race_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN race_id TEXT;");
  }
  if (!existing.has("race_lane_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN race_lane_id TEXT;");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_race_id ON sessions(race_id);");
}
