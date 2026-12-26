import type { DatabaseSync } from "node:sqlite";

/**
 * Standalone, 100% idempotent SQLite migration v16:
 * - Creates `agent_anomalies` table with partial unique deduplication index on `status = 'open'`
 *   plus supporting query indexes for AgentOps anomaly scanning and triage.
 * - Extends `skill_drafts` with `source_kind` and `anomaly_id` columns for trajectory friction
 *   distillation provenance and anomaly linkage.
 *
 * Designed to apply cleanly on top of v14 (isolated Wave 2C branch) AND v15 (integrated Wave 2B+2C).
 */
export function applyMigrationV16(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_anomalies (
      id               TEXT PRIMARY KEY,
      kind             TEXT NOT NULL,
      severity         TEXT NOT NULL CHECK(severity IN ('info', 'warning', 'critical')),
      status           TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
      session_id       TEXT NOT NULL,
      bot_id           TEXT NOT NULL,
      root_session_id  TEXT,
      fingerprint      TEXT NOT NULL,
      title            TEXT NOT NULL,
      summary          TEXT NOT NULL,
      evidence_json    TEXT NOT NULL DEFAULT '{}',
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      first_seen_at    INTEGER NOT NULL,
      last_seen_at     INTEGER NOT NULL,
      resolved_at      INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_anomalies_open_dedup
      ON agent_anomalies(session_id, kind, fingerprint) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS idx_agent_anomalies_status_severity_last_seen
      ON agent_anomalies(status, severity, last_seen_at);
    CREATE INDEX IF NOT EXISTS idx_agent_anomalies_bot_last_seen
      ON agent_anomalies(bot_id, last_seen_at);
  `);

  const draftCols = db.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>;
  if (!draftCols.some((c) => c.name === "source_kind")) {
    db.exec(
      "ALTER TABLE skill_drafts ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill'));",
    );
  }
  if (!draftCols.some((c) => c.name === "anomaly_id")) {
    db.exec("ALTER TABLE skill_drafts ADD COLUMN anomaly_id TEXT;");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_skill_drafts_anomaly_id ON skill_drafts(anomaly_id);");
}
