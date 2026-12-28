import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v26:
 * - Creates `cost_budgets` for Global / Bot / Workstream UTC daily & monthly USD spend limits.
 * - Adds `meta_json TEXT` column to `pending_child_reports` for structured `[CHILD_REPORT]` handoff metadata.
 */
export function applyMigrationV26(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_budgets (
      id             TEXT PRIMARY KEY,
      scope_type     TEXT NOT NULL CHECK(scope_type IN ('global', 'bot', 'workstream')),
      scope_id       TEXT,
      window         TEXT NOT NULL CHECK(window IN ('daily', 'monthly')),
      soft_warn_usd  REAL,
      hard_limit_usd REAL,
      action         TEXT NOT NULL DEFAULT 'warn' CHECK(action IN ('warn', 'escalate_l2', 'block')),
      enabled        INTEGER NOT NULL DEFAULT 1,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cost_budgets_scope
      ON cost_budgets(scope_type, scope_id, enabled);
  `);

  const reportCols = db
    .prepare("PRAGMA table_info(pending_child_reports)")
    .all() as Array<{ name: string }>;
  const hasMetaJson = reportCols.some((c) => c.name === "meta_json");
  if (!hasMetaJson) {
    db.exec("ALTER TABLE pending_child_reports ADD COLUMN meta_json TEXT;");
  }
}
