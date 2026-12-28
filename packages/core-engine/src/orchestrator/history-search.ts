import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { buildBoundaryAwareSnippet, escapeSqlLike, sanitizeSearchQuery } from "./helpers.js";
import type { ListSessionEventsOptions, SessionSearchHit } from "./types.js";

export type GlobalSearchEntityType = "sessions" | "messages" | "workstreams" | "docs";

export interface GlobalSearchHit {
  type: "session" | "message" | "workstream" | "doc";
  id: string;
  title: string;
  snippet: string;
  score: number;
  updatedAt: number;
  sessionId?: string;
  workstreamId?: string;
  slug?: string;
  botId?: string;
  turnIndex?: number;
  role?: string;
}

export interface GlobalSearchOptions {
  types?: GlobalSearchEntityType[];
  limit?: number;
  includeArchived?: boolean;
}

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
    const useTurnsLimit =
      opts.turnsLimit !== undefined &&
      Number.isFinite(opts.turnsLimit) &&
      opts.afterSeq === undefined;

    if (useTurnsLimit) {
      const clampedTurns = Math.max(1, Math.min(50, Math.trunc(opts.turnsLimit!)));
      const maxEvents = clamp(opts.maxEvents, 1200);
      const hasBefore = opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq);
      const beforeSeqVal = hasBefore ? Math.trunc(opts.beforeSeq!) : 0;

      const turnRows = (
        hasBefore
          ? this.ctx.coreDb.db
              .prepare(
                `SELECT DISTINCT turn_index
                 FROM session_events
                 WHERE session_id = ? AND seq < ?${supersededFilter}
                 ORDER BY turn_index DESC
                 LIMIT ?`,
              )
              .all(sessionId, beforeSeqVal, clampedTurns)
          : this.ctx.coreDb.db
              .prepare(
                `SELECT DISTINCT turn_index
                 FROM session_events
                 WHERE session_id = ?${supersededFilter}
                 ORDER BY turn_index DESC
                 LIMIT ?`,
              )
              .all(sessionId, clampedTurns)
      ) as Array<{ turn_index: number }>;

      if (turnRows.length === 0) {
        rows = [];
      } else {
        const turnIndices = turnRows.map((r) => Number(r.turn_index));
        const placeholders = turnIndices.map(() => "?").join(", ");
        const descRows = (
          hasBefore
            ? this.ctx.coreDb.db
                .prepare(
                  `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
                   FROM session_events
                   WHERE session_id = ? AND seq < ? AND turn_index IN (${placeholders})${supersededFilter}
                   ORDER BY seq DESC
                   LIMIT ?`,
                )
                .all(sessionId, beforeSeqVal, ...turnIndices, maxEvents + 1)
            : this.ctx.coreDb.db
                .prepare(
                  `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
                   FROM session_events
                   WHERE session_id = ? AND turn_index IN (${placeholders})${supersededFilter}
                   ORDER BY seq DESC
                   LIMIT ?`,
                )
                .all(sessionId, ...turnIndices, maxEvents + 1)
        ) as EventRow[];

        if (descRows.length <= maxEvents) {
          rows = descRows.reverse();
        } else {
          // Exceeded maxEvents cap: drop the partially-clipped oldest turn so tool chains are never split in half
          // (unless all maxEvents events belong to a single turn, in which case return those maxEvents events).
          const bounded = descRows.slice(0, maxEvents);
          const clippedTurnIndex = descRows[maxEvents]!.turn_index;
          const newestTurnIndex = bounded[0]!.turn_index;
          if (clippedTurnIndex !== newestTurnIndex) {
            const aligned = bounded.filter((r) => r.turn_index !== clippedTurnIndex);
            rows = (aligned.length > 0 ? aligned : bounded).reverse();
          } else {
            rows = bounded.reverse();
          }
        }
      }
    } else if (opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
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
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const fetchLimit = Math.max(safeLimit * 6, 100);

    type RawSearchRow = {
      session_id: string;
      bot_id: string;
      turn_index: number;
      role: string;
      content: string;
      session_title: string | null;
      updated_at: number;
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

    const runLikeSearch = (): RawSearchRow[] => {
      const likeClauses = tokens.map(() => "session_fts.content LIKE ? ESCAPE '\\'");
      const likeArgs = tokens.map((tok) => `%${escapeSqlLike(tok)}%`);
      return this.ctx.coreDb.db
        .prepare(
          `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                  session_fts.role, session_fts.content,
                  s.title AS session_title, s.updated_at
           FROM session_fts
           JOIN sessions s ON s.id = session_fts.session_id
           WHERE ${likeClauses.join(" AND ")}${extraWhereSql}
           ORDER BY s.updated_at DESC
           LIMIT ?`,
        )
        .all(...likeArgs, ...extraParams, fetchLimit) as RawSearchRow[];
    };

    const ftsTokens = tokens.filter((tok) => [...tok].length >= 3);
    const shortTokens = tokens.filter((tok) => [...tok].length < 3);

    let rows: RawSearchRow[];
    if (ftsTokens.length > 0) {
      try {
        const matchExpr = ftsTokens.map((tok) => `"${tok.replaceAll('"', '""')}"`).join(" AND ");
        const shortLikeSql =
          shortTokens.length > 0
            ? ` AND ${shortTokens.map(() => "session_fts.content LIKE ? ESCAPE '\\'").join(" AND ")}`
            : "";
        const shortLikeArgs = shortTokens.map((tok) => `%${escapeSqlLike(tok)}%`);
        rows = this.ctx.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title, s.updated_at
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE session_fts MATCH ?${shortLikeSql}${extraWhereSql}
             ORDER BY bm25(session_fts) ASC, s.updated_at DESC
             LIMIT ?`,
          )
          .all(matchExpr, ...shortLikeArgs, ...extraParams, fetchLimit) as RawSearchRow[];
      } catch {
        rows = runLikeSearch();
      }
    } else {
      rows = runLikeSearch();
    }

    const snippetTokens = [trimmed, ...tokens].slice(0, 16);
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
   * Unified ranked global search across session titles/briefs, messages, workstreams, and workstream docs.
   * Supports multi-word EN and CJK queries (1-2 char + 3+ char tokens).
   */
  public searchGlobal(query: string, opts: GlobalSearchOptions = {}): GlobalSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];

    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 20) || 20));
    const types = new Set<GlobalSearchEntityType>(
      opts.types && opts.types.length > 0
        ? opts.types
        : ["sessions", "messages", "workstreams", "docs"],
    );
    const includeArchived = opts.includeArchived !== false;
    const lowerQuery = trimmed.toLowerCase();
    const snippetTokens = [trimmed, ...tokens].slice(0, 16);
    const hits: GlobalSearchHit[] = [];

    const scoreTitleAndBody = (title: string, body: string, baseScore: number): number => {
      const lowerTitle = title.toLowerCase();
      let score = baseScore;
      if (lowerTitle === lowerQuery) score += 100;
      else if (lowerTitle.includes(lowerQuery)) score += 60;
      else if (tokens.every((t) => lowerTitle.includes(t.toLowerCase()))) score += 45;
      else if (tokens.some((t) => lowerTitle.includes(t.toLowerCase()))) score += 20;
      if (body.toLowerCase().includes(lowerQuery)) score += 15;
      return score;
    };

    if (types.has("sessions")) {
      const clauses = tokens.map(
        () =>
          "(COALESCE(title, '') LIKE ? ESCAPE '\\' OR COALESCE(continuity_brief, '') LIKE ? ESCAPE '\\' OR COALESCE(first_user_preview, '') LIKE ? ESCAPE '\\' OR COALESCE(last_message_preview, '') LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("archived = 0");
      }
      const sessRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, bot_id, workstream_id, title, continuity_brief, first_user_preview, last_message_preview, updated_at
           FROM sessions
           WHERE ${clauses.join(" AND ")}
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 2) as Array<{
        id: string;
        bot_id: string;
        workstream_id: string | null;
        title: string | null;
        continuity_brief: string | null;
        first_user_preview: string | null;
        last_message_preview: string | null;
        updated_at: number;
      }>;

      for (const s of sessRows) {
        const title = s.title?.trim() || s.id;
        const body = [s.title ?? "", s.continuity_brief ?? "", s.first_user_preview ?? "", s.last_message_preview ?? ""]
          .filter(Boolean)
          .join(" ");
        hits.push({
          type: "session",
          id: s.id,
          sessionId: s.id,
          botId: s.bot_id,
          ...(s.workstream_id ? { workstreamId: s.workstream_id } : {}),
          title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(title, body, 50),
          updatedAt: Number(s.updated_at),
        });
      }
    }

    if (types.has("messages")) {
      const msgHits = this.searchHistory(trimmed, safeLimit * 2, { includeArchived });
      const updatedMap = new Map<string, number>();
      if (msgHits.length > 0) {
        const ids = [...new Set(msgHits.map((m) => m.sessionId))];
        const placeholders = ids.map(() => "?").join(", ");
        const uRows = this.ctx.coreDb.db
          .prepare(`SELECT id, updated_at FROM sessions WHERE id IN (${placeholders})`)
          .all(...ids) as Array<{ id: string; updated_at: number }>;
        for (const u of uRows) updatedMap.set(u.id, Number(u.updated_at));
      }
      for (const m of msgHits) {
        const title = m.sessionTitle?.trim() || m.sessionId;
        hits.push({
          type: "message",
          id: `${m.sessionId}:${m.turnIndex}:${m.role}`,
          sessionId: m.sessionId,
          botId: m.botId,
          turnIndex: m.turnIndex,
          role: m.role,
          title,
          snippet: m.snippet,
          score: scoreTitleAndBody(title, m.content, 40),
          updatedAt: updatedMap.get(m.sessionId) ?? 0,
        });
      }
    }

    if (types.has("workstreams")) {
      const clauses = tokens.map(
        () =>
          "(title LIKE ? ESCAPE '\\' OR brief_md LIKE ? ESCAPE '\\' OR COALESCE(closure_summary, '') LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("status = 'active'");
      }
      const wsRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, title, brief_md, closure_summary, updated_at
           FROM workstreams
           WHERE ${clauses.join(" AND ")}
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 2) as Array<{
        id: string;
        title: string;
        brief_md: string;
        closure_summary: string | null;
        updated_at: number;
      }>;
      for (const w of wsRows) {
        const body = [w.title, w.brief_md, w.closure_summary ?? ""].filter(Boolean).join(" ");
        hits.push({
          type: "workstream",
          id: w.id,
          workstreamId: w.id,
          title: w.title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(w.title, body, 55),
          updatedAt: Number(w.updated_at),
        });
      }
    }

    if (types.has("docs")) {
      const clauses = tokens.map(
        () => "(d.slug LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\' OR d.content_md LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("w.status = 'active'");
      }
      const docRows = this.ctx.coreDb.db
        .prepare(
          `SELECT d.id, d.workstream_id, d.slug, d.title, d.content_md, d.updated_at
           FROM workstream_docs d
           JOIN workstreams w ON w.id = d.workstream_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY d.updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 2) as Array<{
        id: string;
        workstream_id: string;
        slug: string;
        title: string;
        content_md: string;
        updated_at: number;
      }>;
      for (const d of docRows) {
        const body = [d.slug, d.title, d.content_md].filter(Boolean).join(" ");
        hits.push({
          type: "doc",
          id: d.id,
          workstreamId: d.workstream_id,
          slug: d.slug,
          title: d.title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(d.title, body, 45),
          updatedAt: Number(d.updated_at),
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return hits.slice(0, safeLimit);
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
