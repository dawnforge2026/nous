import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v20:
 * - Creates `session_worktrees` table tracking all Git worktrees / repositories associated
 *   with a session (primary + secondary repos/worktrees) with PK `(session_id, worktree_path)`.
 * - Creates supporting indexes for fast primary lookup, worktree ledger joins, and project joins.
 * - Idempotently backfills existing sessions that already have a non-empty `worktree_path`.
 *
 * Designed to apply cleanly on top of v18 (isolated branch) AND after v19 (integrated Wave A1+A4).
 */
export function applyMigrationV20(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_worktrees (
      session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      node_id       TEXT NOT NULL,
      repo_path     TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      project_id    TEXT,
      worktree_id   TEXT,
      branch_name   TEXT,
      base_ref      TEXT,
      is_primary    INTEGER NOT NULL DEFAULT 0,
      source        TEXT NOT NULL DEFAULT 'manual',
      first_seen_at INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      PRIMARY KEY (session_id, worktree_path)
    );
    CREATE INDEX IF NOT EXISTS idx_session_worktrees_session_primary
      ON session_worktrees(session_id, is_primary DESC, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_worktrees_worktree_id
      ON session_worktrees(worktree_id);
    CREATE INDEX IF NOT EXISTS idx_session_worktrees_project_id
      ON session_worktrees(project_id);
  `);

  const hasSessions = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1")
      .get(),
  );
  if (!hasSessions) return;

  const hasWorktrees = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktrees' LIMIT 1")
      .get(),
  );
  const hasProjects = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects' LIMIT 1")
      .get(),
  );

  if (hasWorktrees && hasProjects) {
    // Strictly standard SQLite 3.x scalar subqueries (no outer-table references inside ORDER BY,
    // which SQLite <= 3.51 rejects with "no such column: s.worktree_id").
    db.exec(`
      INSERT OR IGNORE INTO session_worktrees (
        session_id, node_id, repo_path, worktree_path, project_id, worktree_id,
        branch_name, base_ref, is_primary, source, first_seen_at, last_seen_at
      )
      SELECT
        s.id,
        s.node_id,
        COALESCE(
          (SELECT w.repo_path FROM worktrees w
           WHERE s.worktree_id IS NOT NULL AND w.id = s.worktree_id
           LIMIT 1),
          (SELECT w.repo_path FROM worktrees w
           WHERE w.node_id = s.node_id AND w.worktree_path = s.worktree_path
           ORDER BY w.last_used_at DESC
           LIMIT 1),
          (SELECT p.repo_path FROM projects p WHERE p.id = s.project_id LIMIT 1),
          s.worktree_path
        ),
        s.worktree_path,
        COALESCE(
          s.project_id,
          (SELECT w.project_id FROM worktrees w
           WHERE s.worktree_id IS NOT NULL AND w.id = s.worktree_id
           LIMIT 1),
          (SELECT w.project_id FROM worktrees w
           WHERE w.node_id = s.node_id AND w.worktree_path = s.worktree_path
           ORDER BY w.last_used_at DESC
           LIMIT 1)
        ),
        COALESCE(
          s.worktree_id,
          (SELECT w.id FROM worktrees w
           WHERE w.node_id = s.node_id AND w.worktree_path = s.worktree_path
           ORDER BY w.last_used_at DESC
           LIMIT 1)
        ),
        COALESCE(
          s.branch_name,
          (SELECT w.branch FROM worktrees w
           WHERE s.worktree_id IS NOT NULL AND w.id = s.worktree_id
           LIMIT 1),
          (SELECT w.branch FROM worktrees w
           WHERE w.node_id = s.node_id AND w.worktree_path = s.worktree_path
           ORDER BY w.last_used_at DESC
           LIMIT 1)
        ),
        COALESCE(
          (SELECT NULLIF(TRIM(w.base_ref), '') FROM worktrees w
           WHERE s.worktree_id IS NOT NULL AND w.id = s.worktree_id
           LIMIT 1),
          (SELECT NULLIF(TRIM(w.base_ref), '') FROM worktrees w
           WHERE w.node_id = s.node_id AND w.worktree_path = s.worktree_path
           ORDER BY w.last_used_at DESC
           LIMIT 1),
          (SELECT NULLIF(TRIM(p.default_branch), '') FROM projects p WHERE p.id = s.project_id LIMIT 1)
        ),
        1,
        'session_init',
        s.created_at,
        s.updated_at
      FROM sessions s
      WHERE s.worktree_path IS NOT NULL AND TRIM(s.worktree_path) != '';
    `);
  } else {
    db.exec(`
      INSERT OR IGNORE INTO session_worktrees (
        session_id, node_id, repo_path, worktree_path, project_id, worktree_id,
        branch_name, base_ref, is_primary, source, first_seen_at, last_seen_at
      )
      SELECT
        s.id,
        s.node_id,
        s.worktree_path,
        s.worktree_path,
        s.project_id,
        s.worktree_id,
        s.branch_name,
        NULL,
        1,
        'session_init',
        s.created_at,
        s.updated_at
      FROM sessions s
      WHERE s.worktree_path IS NOT NULL AND TRIM(s.worktree_path) != '';
    `);
  }
}
