import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v39 (Workflow Engine v2):
 * - Extends `workflow_runs` with `shared_worktree_id`, `shared_worktree_path`,
 *   `parent_session_id`, and `wake_parent_on_complete`.
 * - Extends `workflow_stage_runs` with `kind`, `outputs_json`, and `iteration_count`.
 * - Adds index `idx_workflow_runs_parent_session` for parent wakeup lookups.
 */
export function applyMigrationV39(db: DatabaseSync): void {
  const runCols = db
    .prepare("PRAGMA table_info(workflow_runs)")
    .all() as Array<{ name: string }>;
  const existingRunCols = new Set(runCols.map((c) => c.name));

  if (!existingRunCols.has("shared_worktree_id")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN shared_worktree_id TEXT;");
  }
  if (!existingRunCols.has("shared_worktree_path")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN shared_worktree_path TEXT;");
  }
  if (!existingRunCols.has("parent_session_id")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN parent_session_id TEXT;");
  }
  if (!existingRunCols.has("wake_parent_on_complete")) {
    db.exec(
      "ALTER TABLE workflow_runs ADD COLUMN wake_parent_on_complete INTEGER NOT NULL DEFAULT 0;",
    );
  }

  const stageCols = db
    .prepare("PRAGMA table_info(workflow_stage_runs)")
    .all() as Array<{ name: string }>;
  const existingStageCols = new Set(stageCols.map((c) => c.name));

  if (!existingStageCols.has("kind")) {
    db.exec("ALTER TABLE workflow_stage_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'bot';");
  }
  if (!existingStageCols.has("outputs_json")) {
    db.exec("ALTER TABLE workflow_stage_runs ADD COLUMN outputs_json TEXT;");
  }
  if (!existingStageCols.has("iteration_count")) {
    db.exec(
      "ALTER TABLE workflow_stage_runs ADD COLUMN iteration_count INTEGER NOT NULL DEFAULT 0;",
    );
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_session
      ON workflow_runs(parent_session_id);
  `);
}
