import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v38:
 * - Creates `workflow_runs`, `workflow_stage_runs`, and `workflow_hook_cooldowns`
 *   tables + indexes for executable multi-step Workflow Recipes and event-driven
 *   `run_recipe` observer hook cooldown/loop-breaker tracking.
 */
export function applyMigrationV38(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id                   TEXT PRIMARY KEY,
      recipe_slug          TEXT NOT NULL,
      recipe_name          TEXT NOT NULL,
      recipe_snapshot_json TEXT NOT NULL,
      workstream_id        TEXT NOT NULL,
      status               TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('running', 'waiting_gate', 'completed', 'failed', 'cancelled')),
      origin               TEXT NOT NULL DEFAULT 'manual'
        CHECK(origin IN ('manual', 'hook_recipe', 'cli')),
      trigger_hook_id      TEXT,
      inputs_json          TEXT NOT NULL DEFAULT '{}',
      current_stage_id     TEXT,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      finished_at          INTEGER,
      error_text           TEXT
    );

    CREATE TABLE IF NOT EXISTS workflow_stage_runs (
      run_id               TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      stage_id             TEXT NOT NULL,
      stage_name           TEXT NOT NULL,
      stage_index          INTEGER NOT NULL,
      status               TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'running', 'waiting_gate', 'completed', 'failed', 'cancelled')),
      session_id           TEXT,
      bot_id               TEXT,
      decision_id          TEXT,
      approval_gate        INTEGER NOT NULL DEFAULT 0,
      depends_on_json      TEXT NOT NULL DEFAULT '[]',
      retry_count          INTEGER NOT NULL DEFAULT 0,
      max_retries          INTEGER NOT NULL DEFAULT 0,
      summary_text         TEXT,
      error_text           TEXT,
      started_at           INTEGER,
      finished_at          INTEGER,
      PRIMARY KEY (run_id, stage_id)
    );

    CREATE TABLE IF NOT EXISTS workflow_hook_cooldowns (
      hook_id              TEXT PRIMARY KEY,
      last_triggered_at    INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_runs_workstream
      ON workflow_runs(workstream_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_recipe
      ON workflow_runs(recipe_slug, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_status
      ON workflow_runs(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_stage_runs_session
      ON workflow_stage_runs(session_id);
    CREATE INDEX IF NOT EXISTS idx_workflow_stage_runs_decision
      ON workflow_stage_runs(decision_id);
  `);
}
