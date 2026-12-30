import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v40 (Project Worktree Pool wiring):
 * - Adds optional `worktree_pool_root TEXT` to `projects` for configuring a pre-warmed
 *   Git worktree pool root directory per registered project.
 * - Adds optional `worktree_pool_slot TEXT` to `worktrees` so pooled worktrees are tracked
 *   and cleanly released back to `idle` via `worktree.pool.release` on archive/cleanup.
 */
export function applyMigrationV40(db: DatabaseSync): void {
  const projectCols = db
    .prepare("PRAGMA table_info(projects)")
    .all() as Array<{ name: string }>;
  const existingProjectCols = new Set(projectCols.map((c) => c.name));

  if (!existingProjectCols.has("worktree_pool_root")) {
    db.exec("ALTER TABLE projects ADD COLUMN worktree_pool_root TEXT;");
  }

  const worktreeCols = db
    .prepare("PRAGMA table_info(worktrees)")
    .all() as Array<{ name: string }>;
  const existingWorktreeCols = new Set(worktreeCols.map((c) => c.name));

  if (!existingWorktreeCols.has("worktree_pool_slot")) {
    db.exec("ALTER TABLE worktrees ADD COLUMN worktree_pool_slot TEXT;");
  }
}
