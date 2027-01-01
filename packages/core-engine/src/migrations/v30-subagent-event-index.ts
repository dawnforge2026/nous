import type { DatabaseSync } from "node:sqlite";
import { isNativeSubagentSpawnTool, parseSubagentCallId } from "@nous/protocol";

export interface MigrationV30Result {
  addedSubagentIdColumn: boolean;
  backfilledRows: number;
}

export interface ApplyMigrationV30Options {
  /** Schema version prior to upgrading (when omitted, read from `schema_meta` if present). */
  prevSchemaVersion?: number;
  /** Explicitly force running the legacy `subagent_id` backfill even when already >= v30. */
  forceBackfill?: boolean;
}

function readSchemaVersionOrZero(db: DatabaseSync): number {
  const hasMeta = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta' LIMIT 1")
    .get();
  if (!hasMeta) return 0;
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value?: string } | undefined;
  return row?.value ? Number.parseInt(row.value, 10) || 0 : 0;
}

/**
 * Standalone, 100% idempotent SQLite migration v30 (Subagent Event Indexing & Pagination Decoupling):
 * - Adds nullable column `subagent_id TEXT` to `session_events`.
 * - Adds composite index `idx_session_events_session_subagent (session_id, subagent_id, seq)`.
 * - Safely backfills pre-existing granular internal subagent execution rows ONLY when migrating
 *   from `< v30` or when `subagent_id` was newly added (`tool_call`, `tool_result`, `thinking`,
 *   `text_delta`), while preserving `subagent_id = NULL` on lifecycle summary rows
 *   (`subagent_spawn`, `subagent_progress`, `subagent_done`) and parent-level subagent launcher
 *   tool calls (`invoke_subagent`, `Agent`, `Task`, `swarm`).
 */
export function applyMigrationV30(
  db: DatabaseSync,
  options?: ApplyMigrationV30Options,
): MigrationV30Result {
  const cols = db.prepare("PRAGMA table_info(session_events)").all() as Array<{ name: string }>;
  let addedSubagentIdColumn = false;
  if (!cols.some((c) => c.name === "subagent_id")) {
    db.exec("ALTER TABLE session_events ADD COLUMN subagent_id TEXT;");
    addedSubagentIdColumn = true;
  }

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_events_session_subagent ON session_events(session_id, subagent_id, seq);",
  );

  const effectivePrevVersion =
    options?.prevSchemaVersion !== undefined
      ? options.prevSchemaVersion
      : readSchemaVersionOrZero(db);
  const shouldBackfill =
    options?.forceBackfill === true || addedSubagentIdColumn || effectivePrevVersion < 30;
  if (!shouldBackfill) {
    return { addedSubagentIdColumn, backfilledRows: 0 };
  }

  // Identify pre-existing candidate rows that actually carry subagent metadata (`"subagentId"` /
  // `"subagent_id"`) or a prefixed subagent `callId` (`<subagentId>:<innerCallId>`), avoiding any
  // catch-all JSON colon scan over unrelated rows.
  const candidateRows = db
    .prepare(
      `SELECT seq, session_id, kind, payload_json
       FROM session_events
       WHERE subagent_id IS NULL
         AND kind IN ('tool_call', 'tool_result', 'thinking', 'text_delta')
         AND (
           payload_json LIKE '%"subagentId"%'
           OR payload_json LIKE '%"subagent_id"%'
           OR (
             kind IN ('tool_call', 'tool_result')
             AND payload_json LIKE '%"callId"%'
             AND CASE
               WHEN json_valid(payload_json)
                 THEN COALESCE(json_extract(payload_json, '$.callId'), '') LIKE '%:%'
               ELSE 0
             END
           )
         )
       ORDER BY seq ASC`,
    )
    .all() as Array<{
    seq: number;
    session_id: string;
    kind: string;
    payload_json: string;
  }>;

  if (candidateRows.length === 0) {
    return { addedSubagentIdColumn, backfilledRows: 0 };
  }

  const parentSpawnCallKeys = new Set<string>();
  const updates: Array<{ seq: number; subagentId: string }> = [];

  for (const row of candidateRows) {
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      payload = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const rawCallId = typeof payload.callId === "string" ? payload.callId : undefined;
    const parsedCall = parseSubagentCallId(rawCallId);
    const isExplicitSubagentTool = payload.isSubagentTool === true;
    const rawSubagentId =
      typeof payload.subagentId === "string" && payload.subagentId.trim().length > 0
        ? payload.subagentId.trim()
        : typeof payload.subagent_id === "string" && payload.subagent_id.trim().length > 0
          ? payload.subagent_id.trim()
          : undefined;

    if (row.kind === "tool_call") {
      if (parsedCall) {
        updates.push({ seq: Number(row.seq), subagentId: parsedCall.subagentId });
        continue;
      }
      const isParentSpawn =
        !isExplicitSubagentTool &&
        isNativeSubagentSpawnTool(
          typeof payload.name === "string" ? payload.name : undefined,
          typeof payload.title === "string" ? payload.title : undefined,
          payload.input,
        );
      if (isParentSpawn) {
        if (rawCallId) {
          parentSpawnCallKeys.add(`${row.session_id}::${rawCallId}`);
        }
        continue;
      }
      if (rawSubagentId) {
        updates.push({ seq: Number(row.seq), subagentId: rawSubagentId });
      }
      continue;
    }

    if (row.kind === "tool_result") {
      if (parsedCall) {
        updates.push({ seq: Number(row.seq), subagentId: parsedCall.subagentId });
        continue;
      }
      if (
        !isExplicitSubagentTool &&
        rawCallId &&
        parentSpawnCallKeys.has(`${row.session_id}::${rawCallId}`)
      ) {
        continue;
      }
      if (rawSubagentId) {
        updates.push({ seq: Number(row.seq), subagentId: rawSubagentId });
      }
      continue;
    }

    // `thinking` / `text_delta`
    if (rawSubagentId) {
      updates.push({ seq: Number(row.seq), subagentId: rawSubagentId });
    }
  }

  if (updates.length > 0) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const stmt = db.prepare(
        "UPDATE session_events SET subagent_id = ? WHERE seq = ? AND subagent_id IS NULL",
      );
      for (const item of updates) {
        stmt.run(item.subagentId, item.seq);
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }

  return {
    addedSubagentIdColumn,
    backfilledRows: updates.length,
  };
}
