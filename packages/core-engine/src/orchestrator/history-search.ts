import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { buildBoundaryAwareSnippet, escapeSqlLike, sanitizeSearchQuery } from "./helpers.js";
import type { ListSessionEventsOptions, SessionSearchHit } from "./types.js";

export class HistorySearchService {
  constructor(
    private readonly ctx: OrchestratorContext
  ) {}

  public listSessionEvents(
    sessionId: string,
    limitOrOpts: number | ListSessionEventsOptions = 100,
    beforeSeqArg?: number,
  ): DurableEventBroadcast[] {
    const opts: ListSessionEventsOptions =
      typeof limitOrOpts === "number"
        ? {
            limit: limitOrOpts,
            ...(beforeSeqArg !== undefined && Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          }
        : {
            ...limitOrOpts,
            ...(limitOrOpts.beforeSeq === undefined &&
            beforeSeqArg !== undefined &&
            Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          };

    const clamp = (raw: number | undefined, fallback: number): number => {
      const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
      return Math.max(1, Math.min(2000, n));
    };

    const supersededFilter = opts.includeSuperseded ? "" : " AND superseded = 0";

    type EventRow = {
      seq: number;
      event_id: string;
      session_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
      created_at: number;
    };

    let rows: EventRow[];
    if (opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
      const lim = clamp(opts.limit ?? opts.tail, 100);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ? AND seq < ?${supersededFilter} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, Math.trunc(opts.beforeSeq), lim) as EventRow[]
      ).reverse();
    } else if (opts.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      const lim = clamp(opts.limit, 100);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ? AND seq > ?${supersededFilter} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, Math.trunc(opts.afterSeq), lim) as EventRow[];
    } else if (opts.tail !== undefined && Number.isFinite(opts.tail)) {
      const lim = clamp(opts.tail, 100);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ?${supersededFilter} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, lim) as EventRow[]
      ).reverse();
    } else {
      const lim = clamp(opts.limit, 100);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ?${supersededFilter} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, lim) as EventRow[];
    }

    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      generation: r.generation,
      kind: r.kind,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));
  }

  public countSessionEventsBefore(
    sessionId: string,
    beforeSeq: number,
    opts?: { includeSuperseded?: boolean },
  ): number {
    if (!Number.isFinite(beforeSeq)) return 0;
    const supersededFilter = opts?.includeSuperseded ? "" : " AND superseded = 0";
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND seq < ?${supersededFilter}`,
      )
      .get(sessionId, Math.trunc(beforeSeq)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Bilingual Chinese + code search using SQLite FTS5 (trigram >=3 chars) with automatic
   * parameterized LIKE fallback (short queries or FTS5 syntax errors) and boundary-aware snippets,
   * deduplicating by sessionId (keeping best match per session).
   */
  public searchHistory(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const fetchLimit = Math.max(safeLimit * 6, 100);

    type RawSearchRow = {
      session_id: string;
      bot_id: string;
      turn_index: number;
      role: string;
      content: string;
      session_title: string | null;
    };

    const extraConditions: string[] = [];
    const extraParams: Array<string | number> = [];
    if (opts?.botId !== undefined) {
      extraConditions.push("s.bot_id = ?");
      extraParams.push(opts.botId);
    }
    if (opts?.workstreamId !== undefined) {
      extraConditions.push("s.workstream_id = ?");
      extraParams.push(opts.workstreamId);
    }
    if (opts?.rootSessionId !== undefined) {
      extraConditions.push("s.root_session_id = ?");
      extraParams.push(opts.rootSessionId);
    }
    if (opts?.includeArchived === false) {
      extraConditions.push("s.archived = 0");
    }
    const extraWhereSql = extraConditions.length > 0 ? ` AND ${extraConditions.join(" AND ")}` : "";

    const runLikeSearch = (): RawSearchRow[] =>
      this.ctx.coreDb.db
        .prepare(
          `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                  session_fts.role, session_fts.content,
                  s.title AS session_title
           FROM session_fts
           JOIN sessions s ON s.id = session_fts.session_id
           WHERE session_fts.content LIKE ? ESCAPE '\\'${extraWhereSql}
           ORDER BY s.updated_at DESC
           LIMIT ?`,
        )
        .all(`%${escapeSqlLike(trimmed)}%`, ...extraParams, fetchLimit) as RawSearchRow[];

    let rows: RawSearchRow[];
    if ([...trimmed].length >= 3) {
      try {
        rows = this.ctx.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE session_fts MATCH ?${extraWhereSql}
             ORDER BY bm25(session_fts) ASC
             LIMIT ?`,
          )
          .all(`"${trimmed.replaceAll('"', '""')}"`, ...extraParams, fetchLimit) as RawSearchRow[];
      } catch {
        rows = runLikeSearch();
      }
    } else {
      rows = runLikeSearch();
    }

    const snippetTokens = [trimmed, ...trimmed.split(/\s+/).filter(Boolean)].slice(0, 16);
    const deduped: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();
    for (const r of rows) {
      if (seenSessions.has(r.session_id)) continue;
      seenSessions.add(r.session_id);
      const rawSnippet = buildBoundaryAwareSnippet(r.content, snippetTokens);
      deduped.push({
        sessionId: r.session_id,
        botId: r.bot_id,
        sessionTitle: r.session_title ?? null,
        turnIndex: Number(r.turn_index),
        role: r.role,
        snippet: rawSnippet,
        content: r.content,
      });
      if (deduped.length >= safeLimit) break;
    }

    return deduped;
  }

  public searchSessionEvents(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    return this.searchHistory(sanitizeSearchQuery(query), limit, opts);
  }

  /**
   * 30-day cold compaction: shrinks oversized tool_result payloads on closed sessions to keep SQLite compact.
   */
  public compactColdToolResults(olderThanMs = 30 * 24 * 60 * 60 * 1000, now = Date.now()): number {
    const cutoff = now - olderThanMs;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.seq, e.payload_json
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE s.status = 'closed' AND e.kind = 'tool_result' AND e.created_at < ?
           AND length(e.payload_json) > 512`,
      )
      .all(cutoff) as Array<{ seq: number; payload_json: string }>;

    if (rows.length === 0) return 0;

    this.ctx.coreDb.transaction(() => {
      const upd = this.ctx.coreDb.db.prepare("UPDATE session_events SET payload_json = ? WHERE seq = ?");
      for (const r of rows) {
        const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
        const outputStr = typeof parsed.output === "string" ? parsed.output : "";
        upd.run(
          JSON.stringify({
            ...parsed,
            output: `${outputStr.slice(0, 200)}...[compacted ${outputStr.length} chars]`,
            compacted: true,
          }),
          r.seq,
        );
      }
    });

    return rows.length;
  }
}
