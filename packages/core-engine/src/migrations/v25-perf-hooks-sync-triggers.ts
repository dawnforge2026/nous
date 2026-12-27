import type { DatabaseSync } from "node:sqlite";
import { cleanSessionPreviewText } from "../orchestrator/helpers.js";

function extractCleanPreviewFromJson(kind: string, payloadJson: string, maxChars = 120): string | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    const raw =
      kind === "assistant_final"
        ? typeof payload.finalText === "string"
          ? payload.finalText
          : ""
        : typeof payload.text === "string"
          ? payload.text
          : "";
    if (!raw) return null;
    const cleaned = cleanSessionPreviewText(raw).replace(/\s+/g, " ").trim();
    if (!cleaned) return null;
    return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
  } catch {
    return null;
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

/**
 * Standalone, 100% idempotent SQLite migration v25:
 * 1. Adds `first_user_preview` and `last_message_preview` columns on `sessions` + idempotent backfill
 *    (eliminating full-table `session_events` scans in `listSessions`).
 * 2. Creates indexed `approval_requests` table + idempotent backfill from `session_events`
 *    (eliminating unbounded scans and `LIMIT` starvation in `listPendingApprovals`).
 * 3. Adds composite index `idx_events_session_kind_superseded_seq` and durable `(run_id, node_seq)`
 *    dedup columns + partial unique index on `session_events`.
 * 4. Creates `hub_hooks` table for durable runtime hook persistence across Hub restarts.
 * 5. Extends `sync_changelog` `CHECK` constraint with `'draft'` and installs SQLite
 *    `AFTER INSERT / UPDATE / DELETE` triggers across all 10 synced tables with narrow `WHEN`
 *    clauses ignoring noisy heartbeat/activity/token-flush ticks.
 */
export function applyMigrationV25(db: DatabaseSync): void {
  const nowExpr = "(CAST(strftime('%s', 'now') AS INTEGER) * 1000)";

  // 1. Sessions inline preview columns + backfill (BEFORE triggers so backfill doesn't spam sync_changelog)
  if (tableExists(db, "sessions")) {
    const sessionCols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    let addedPreviewCol = false;
    if (!sessionCols.some((c) => c.name === "first_user_preview")) {
      db.exec("ALTER TABLE sessions ADD COLUMN first_user_preview TEXT;");
      addedPreviewCol = true;
    }
    if (!sessionCols.some((c) => c.name === "last_message_preview")) {
      db.exec("ALTER TABLE sessions ADD COLUMN last_message_preview TEXT;");
      addedPreviewCol = true;
    }

    if (addedPreviewCol && tableExists(db, "session_events")) {
      const firstBySession = new Map<string, string>();
      const firstRows = db
        .prepare(
          `SELECT e.session_id, e.kind, e.payload_json
           FROM session_events e
           JOIN (
             SELECT session_id, MIN(seq) AS min_seq
             FROM session_events
             WHERE kind = 'user_msg' AND superseded = 0
             GROUP BY session_id
           ) m ON e.session_id = m.session_id AND e.seq = m.min_seq`,
        )
        .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
      for (const r of firstRows) {
        const preview = extractCleanPreviewFromJson(r.kind, r.payload_json, 120);
        if (preview) firstBySession.set(r.session_id, preview);
      }

      const lastBySession = new Map<string, string>();
      const lastRows = db
        .prepare(
          `SELECT e.session_id, e.kind, e.payload_json
           FROM session_events e
           JOIN (
             SELECT session_id, MAX(seq) AS max_seq
             FROM session_events
             WHERE kind IN ('user_msg', 'assistant_final', 'child_report') AND superseded = 0
             GROUP BY session_id
           ) m ON e.session_id = m.session_id AND e.seq = m.max_seq`,
        )
        .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
      for (const r of lastRows) {
        const preview = extractCleanPreviewFromJson(r.kind, r.payload_json, 120);
        if (preview) lastBySession.set(r.session_id, preview);
      }

      const sessionIds = new Set<string>([...firstBySession.keys(), ...lastBySession.keys()]);
      if (sessionIds.size > 0) {
        const upd = db.prepare(
          `UPDATE sessions
           SET first_user_preview = COALESCE(first_user_preview, ?),
               last_message_preview = COALESCE(last_message_preview, ?)
           WHERE id = ?`,
        );
        for (const sid of sessionIds) {
          const first = firstBySession.get(sid) ?? null;
          const last = lastBySession.get(sid) ?? first;
          upd.run(first, last, sid);
        }
      }
    }
  }

  // 2. Indexed approval_requests table + backfill from session_events
  const approvalTableExisted = tableExists(db, "approval_requests");
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_requests (
      approval_id  TEXT PRIMARY KEY,
      session_id   TEXT NOT NULL,
      run_id       TEXT NOT NULL,
      generation   INTEGER NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'resolved', 'superseded')),
      payload_json TEXT NOT NULL,
      resolved_at  INTEGER,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approval_requests_status_created
      ON approval_requests(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_approval_requests_session_status
      ON approval_requests(session_id, status);
  `);

  if (!approvalTableExisted && tableExists(db, "session_events") && tableExists(db, "sessions")) {
    const reqRows = db
      .prepare(
        `SELECT e.session_id, e.generation AS ev_generation, e.payload_json, e.superseded, e.created_at,
                s.status AS sess_status, s.generation AS sess_generation
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.kind = 'approval_req'
         ORDER BY e.seq ASC`,
      )
      .all() as Array<{
      session_id: string;
      ev_generation: number;
      payload_json: string;
      superseded: number;
      created_at: number;
      sess_status: string;
      sess_generation: number;
    }>;

    if (reqRows.length > 0) {
      const resolvedMap = new Map<string, number>();
      const resRows = db
        .prepare("SELECT payload_json, created_at FROM session_events WHERE kind = 'approval_res'")
        .all() as Array<{ payload_json: string; created_at: number }>;
      for (const r of resRows) {
        try {
          const p = JSON.parse(r.payload_json) as { approvalId?: string; resolvedAt?: number };
          if (p.approvalId) {
            resolvedMap.set(p.approvalId, typeof p.resolvedAt === "number" ? p.resolvedAt : Number(r.created_at));
          }
        } catch {
          // ignore malformed legacy payload
        }
      }

      const ins = db.prepare(
        `INSERT OR IGNORE INTO approval_requests (
           approval_id, session_id, run_id, generation, status, payload_json, resolved_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of reqRows) {
        try {
          const p = JSON.parse(row.payload_json) as { approvalId?: string; runId?: string };
          const approvalId = typeof p.approvalId === "string" ? p.approvalId.trim() : "";
          if (!approvalId) continue;
          const runId = typeof p.runId === "string" ? p.runId : "";
          const resolvedAt = resolvedMap.get(approvalId) ?? null;
          const status =
            resolvedAt !== null
              ? "resolved"
              : row.superseded === 1 ||
                  row.sess_status === "closed" ||
                  Number(row.ev_generation) < Number(row.sess_generation)
                ? "superseded"
                : "pending";
          ins.run(
            approvalId,
            row.session_id,
            runId,
            Number(row.ev_generation),
            status,
            row.payload_json,
            resolvedAt,
            Number(row.created_at),
          );
        } catch {
          // ignore malformed legacy payload
        }
      }
    }
  }

  // 3. Composite index + durable (run_id, node_seq) dedup columns on session_events
  if (tableExists(db, "session_events")) {
    const eventCols = db.prepare("PRAGMA table_info(session_events)").all() as Array<{ name: string }>;
    if (!eventCols.some((c) => c.name === "run_id")) {
      db.exec("ALTER TABLE session_events ADD COLUMN run_id TEXT;");
    }
    if (!eventCols.some((c) => c.name === "node_seq")) {
      db.exec("ALTER TABLE session_events ADD COLUMN node_seq INTEGER;");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_events_session_kind_superseded_seq
        ON session_events(session_id, kind, superseded, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_run_node_seq_dedup
        ON session_events(run_id, node_seq)
        WHERE run_id IS NOT NULL AND node_seq IS NOT NULL AND node_seq > 0;
    `);
  }

  // 4. Durable hub_hooks table
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_hooks (
      id              TEXT PRIMARY KEY,
      definition_json TEXT NOT NULL,
      webhook_secret  TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
  `);

  // 5. Extend sync_changelog CHECK constraint with 'draft' (preserving sync_seq & sqlite_sequence)
  if (tableExists(db, "sync_changelog")) {
    const syncTableRow = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sync_changelog'")
      .get() as { sql?: string } | undefined;
    if (syncTableRow?.sql && !syncTableRow.sql.includes("'draft'")) {
      const seqRow = db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog'")
        .get() as { seq?: number } | undefined;
      const prevSeq = typeof seqRow?.seq === "number" ? seqRow.seq : 0;

      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(`
          CREATE TABLE sync_changelog_v25 (
            sync_seq    INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_type TEXT NOT NULL CHECK(entity_type IN ('bot', 'node', 'session', 'workstream', 'approval', 'decision', 'takeover', 'terminal_attention', 'job', 'draft')),
            entity_id   TEXT NOT NULL,
            op          TEXT NOT NULL CHECK(op IN ('upsert', 'delete')),
            updated_at  INTEGER NOT NULL
          );
          INSERT INTO sync_changelog_v25 (sync_seq, entity_type, entity_id, op, updated_at)
          SELECT sync_seq, entity_type, entity_id, op, updated_at FROM sync_changelog;
          DROP TABLE sync_changelog;
          ALTER TABLE sync_changelog_v25 RENAME TO sync_changelog;
          CREATE INDEX IF NOT EXISTS idx_sync_changelog_updated_at
            ON sync_changelog(updated_at);
        `);
        if (prevSeq > 0) {
          const curSeqRow = db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog'")
            .get() as { seq?: number } | undefined;
          const curSeq = typeof curSeqRow?.seq === "number" ? curSeqRow.seq : 0;
          if (curSeq < prevSeq) {
            if (curSeqRow) {
              db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'sync_changelog'").run(prevSeq);
            } else {
              db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('sync_changelog', ?)").run(prevSeq);
            }
          }
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    }
  } else {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_changelog (
        sync_seq    INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('bot', 'node', 'session', 'workstream', 'approval', 'decision', 'takeover', 'terminal_attention', 'job', 'draft')),
        entity_id   TEXT NOT NULL,
        op          TEXT NOT NULL CHECK(op IN ('upsert', 'delete')),
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_changelog_updated_at
        ON sync_changelog(updated_at);
    `);
  }

  // 6. Install SQLite AFTER INSERT / UPDATE / DELETE triggers across all 10 synced tables
  if (tableExists(db, "sessions")) {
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

  if (tableExists(db, "bots")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_bots_insert AFTER INSERT ON bots
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('bot', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_bots_update AFTER UPDATE ON bots
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('bot', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_bots_delete AFTER DELETE ON bots
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('bot', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "nodes")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_nodes_insert AFTER INSERT ON nodes
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('node', NEW.id, 'upsert', COALESCE(NEW.last_heartbeat, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_nodes_update AFTER UPDATE ON nodes
      WHEN NEW.name IS NOT OLD.name
        OR NEW.status IS NOT OLD.status
        OR NEW.capabilities IS NOT OLD.capabilities
        OR NEW.allowed_roots IS NOT OLD.allowed_roots
        OR NEW.agent_version IS NOT OLD.agent_version
        OR NEW.offline_dismissed_at IS NOT OLD.offline_dismissed_at
        OR NEW.platform IS NOT OLD.platform
        OR NEW.arch IS NOT OLD.arch
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('node', NEW.id, 'upsert', COALESCE(NEW.last_heartbeat, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_nodes_delete AFTER DELETE ON nodes
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('node', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "workstreams")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_workstreams_insert AFTER INSERT ON workstreams
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('workstream', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_workstreams_update AFTER UPDATE ON workstreams
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('workstream', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_workstreams_delete AFTER DELETE ON workstreams
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('workstream', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "decision_requests")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_decisions_insert AFTER INSERT ON decision_requests
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('decision', NEW.id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_decisions_update AFTER UPDATE ON decision_requests
      WHEN NEW.status IS NOT OLD.status
        OR NEW.answered_at IS NOT OLD.answered_at
        OR NEW.selected_option_ids_json IS NOT OLD.selected_option_ids_json
        OR NEW.custom_text IS NOT OLD.custom_text
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('decision', NEW.id, 'upsert', COALESCE(NEW.answered_at, NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_decisions_delete AFTER DELETE ON decision_requests
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('decision', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "browser_takeovers")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_takeovers_insert AFTER INSERT ON browser_takeovers
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('takeover', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_takeovers_update AFTER UPDATE ON browser_takeovers
      WHEN NEW.status IS NOT OLD.status
        OR NEW.resolved_by IS NOT OLD.resolved_by
        OR NEW.sso_status IS NOT OLD.sso_status
        OR NEW.expires_at IS NOT OLD.expires_at
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('takeover', NEW.id, 'upsert', COALESCE(NEW.updated_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_takeovers_delete AFTER DELETE ON browser_takeovers
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('takeover', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "terminal_attention")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_terminal_attention_insert AFTER INSERT ON terminal_attention
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('terminal_attention', NEW.id, 'upsert', COALESCE(NEW.last_seen_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_terminal_attention_update AFTER UPDATE ON terminal_attention
      WHEN NEW.status IS NOT OLD.status
        OR NEW.state IS NOT OLD.state
        OR NEW.snippet IS NOT OLD.snippet
        OR NEW.resolved_at IS NOT OLD.resolved_at
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('terminal_attention', NEW.id, 'upsert', COALESCE(NEW.last_seen_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_terminal_attention_delete AFTER DELETE ON terminal_attention
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('terminal_attention', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "jobs")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_jobs_insert AFTER INSERT ON jobs
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('job', NEW.id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_jobs_update AFTER UPDATE ON jobs
      WHEN NEW.state IS NOT OLD.state
        OR NEW.dismissed_at IS NOT OLD.dismissed_at
        OR NEW.error_text IS NOT OLD.error_text
        OR NEW.finished_at IS NOT OLD.finished_at
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('job', NEW.id, 'upsert', COALESCE(NEW.finished_at, NEW.dismissed_at, NEW.last_activity_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_jobs_delete AFTER DELETE ON jobs
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('job', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "skill_drafts")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_insert AFTER INSERT ON skill_drafts
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('draft', NEW.id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_update AFTER UPDATE ON skill_drafts
      WHEN NEW.status IS NOT OLD.status
        OR NEW.title IS NOT OLD.title
        OR NEW.reviewed_at IS NOT OLD.reviewed_at
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('draft', NEW.id, 'upsert', COALESCE(NEW.reviewed_at, NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_drafts_delete AFTER DELETE ON skill_drafts
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('draft', OLD.id, 'delete', ${nowExpr});
      END;
    `);
  }

  if (tableExists(db, "approval_requests")) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_approvals_insert AFTER INSERT ON approval_requests
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('approval', NEW.approval_id, 'upsert', COALESCE(NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_approvals_update AFTER UPDATE ON approval_requests
      WHEN NEW.status IS NOT OLD.status
        OR NEW.resolved_at IS NOT OLD.resolved_at
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('approval', NEW.approval_id, 'upsert', COALESCE(NEW.resolved_at, NEW.created_at, ${nowExpr}));
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_approvals_delete AFTER DELETE ON approval_requests
      BEGIN
        INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
        VALUES ('approval', OLD.approval_id, 'delete', ${nowExpr});
      END;
    `);
  }
}
