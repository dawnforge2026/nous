import { randomUUID } from "node:crypto";
import {
  CowStrategySchema,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamPhaseSchema,
  WorkstreamUpdateInputSchema,
  WorktreeRecordStatusSchema,
  computeTokenQuadrant,
  estimateTokenCostUsd,
  type CowStrategy,
  type WorkstreamCreateInput,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamDocUpsertInput,
  type WorkstreamPhase,
  type WorkstreamRecord,
  type WorkstreamSearchHit,
  type WorkstreamSearchMatchSource,
  type WorkstreamStatus,
  type WorkstreamUpdateInput,
  type WorktreeRecord,
  type WorktreeRecordStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import {
  addCostCoverageSlice,
  buildBoundaryAwareSnippet,
  createCostCoverageAccumulator,
  escapeSqlLike,
  finalizeCostCoverage,
  sanitizeSearchQuery,
  utf8ByteLength,
  type CostCoverageAccumulator,
} from "./helpers.js";
import { GuardrailError, type BotRecord } from "./types.js";

export interface WorkstreamServiceDeps {
  getBotByNameOrId(idOrName: string): BotRecord | null;
}

export class WorkstreamService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: WorkstreamServiceDeps,
  ) {}

  private mapWorkstreamRow(row: Record<string, unknown>): WorkstreamRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags_json ?? "[]"));
      if (Array.isArray(parsed)) {
        tags = parsed.filter((t): t is string => typeof t === "string");
      }
    } catch {
      tags = [];
    }
    const parsedPhase = WorkstreamPhaseSchema.safeParse(row.phase);
    const phase: WorkstreamPhase = parsedPhase.success ? parsedPhase.data : "in_progress";
    return {
      id: String(row.id),
      title: String(row.title),
      status: row.status as WorkstreamStatus,
      phase,
      coordinatorBotId: (row.coordinator_bot_id as string | null) ?? null,
      creatorSessionId: (row.creator_session_id as string | null) ?? null,
      creatorBotId: (row.creator_bot_id as string | null) ?? null,
      briefMd: String(row.brief_md ?? ""),
      closureSummary: (row.closure_summary as string | null) ?? null,
      tags,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at !== null && row.archived_at !== undefined ? Number(row.archived_at) : null,
    };
  }

  private mapWorkstreamDocRow(row: Record<string, unknown>): WorkstreamDoc {
    const contentMd = String(row.content_md ?? "");
    return {
      id: String(row.id),
      workstreamId: String(row.workstream_id),
      slug: String(row.slug),
      title: String(row.title),
      authorBotId: (row.author_bot_id as string | null) ?? null,
      byteSize: utf8ByteLength(contentMd),
      updatedAt: Number(row.updated_at),
      contentMd,
    };
  }

  private reindexWorkstreamFtsInTx(ws: {
    id: string;
    title: string;
    briefMd: string;
    closureSummary: string | null;
  }): void {
    this.ctx.coreDb.db.prepare("DELETE FROM workstream_fts WHERE workstream_id = ?").run(ws.id);
    this.ctx.coreDb.db
      .prepare(
        "INSERT INTO workstream_fts (workstream_id, title, brief_md, closure_summary) VALUES (?, ?, ?, ?)",
      )
      .run(ws.id, ws.title, ws.briefMd, ws.closureSummary ?? "");
  }

  private reindexWorkstreamDocFtsInTx(doc: {
    id: string;
    workstreamId: string;
    slug: string;
    title: string;
    contentMd: string;
  }): void {
    this.ctx.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE doc_id = ?").run(doc.id);
    this.ctx.coreDb.db
      .prepare(
        "INSERT INTO workstream_docs_fts (doc_id, workstream_id, slug, title, content_md) VALUES (?, ?, ?, ?, ?)",
      )
      .run(doc.id, doc.workstreamId, doc.slug, doc.title, doc.contentMd);
  }

  public createWorkstream(
    raw: WorkstreamCreateInput,
    opts?: {
      starterDocs?: ReadonlyArray<{
        slug: string;
        title: string;
        contentMd: string;
        authorBotId?: string | null;
      }>;
      creatorSessionId?: string | null;
      creatorBotId?: string | null;
    },
  ): WorkstreamRecord {
    const parsed = WorkstreamCreateInputSchema.parse(raw);
    const briefMd = parsed.briefMd ?? "";
    if (utf8ByteLength(briefMd) > WORKSTREAM_BRIEF_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_BRIEF_TOO_LARGE",
        `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
      );
    }

    let coordinatorBotId: string | null = null;
    if (parsed.coordinatorBotId) {
      const bot = this.deps.getBotByNameOrId(parsed.coordinatorBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown coordinator bot: ${parsed.coordinatorBotId}`);
      }
      coordinatorBotId = bot.id;
    }

    const validatedStarterDocs = (opts?.starterDocs ?? []).map((doc) => {
      const validSlug = WorkstreamDocSlugSchema.parse(doc.slug);
      const validDoc = WorkstreamDocUpsertInputSchema.parse({
        title: doc.title,
        contentMd: doc.contentMd,
        authorBotId: doc.authorBotId ?? null,
      });
      if (utf8ByteLength(validDoc.contentMd) > WORKSTREAM_DOC_MAX_BYTES) {
        throw new GuardrailError(
          "WORKSTREAM_DOC_TOO_LARGE",
          `contentMd must not exceed ${WORKSTREAM_DOC_MAX_BYTES} bytes`,
        );
      }
      return {
        slug: validSlug,
        title: validDoc.title,
        contentMd: validDoc.contentMd,
        authorBotId: validDoc.authorBotId ?? null,
      };
    });

    const phase: WorkstreamPhase = parsed.phase ?? "in_progress";
    const tags = [...new Set(parsed.tags ?? [])];
    const id = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    const creatorSessionId = opts?.creatorSessionId?.trim() || null;
    const creatorBotId = opts?.creatorBotId?.trim() || null;

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO workstreams (
             id, title, status, phase, coordinator_bot_id, creator_session_id, creator_bot_id,
             brief_md, closure_summary, tags_json, created_at, updated_at, archived_at
           ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          parsed.title,
          phase,
          coordinatorBotId,
          creatorSessionId,
          creatorBotId,
          briefMd,
          JSON.stringify(tags),
          now,
          now,
        );
      this.reindexWorkstreamFtsInTx({
        id,
        title: parsed.title,
        briefMd,
        closureSummary: null,
      });
      const insertDocStmt = this.ctx.coreDb.db.prepare(
        `INSERT INTO workstream_docs (id, workstream_id, slug, title, content_md, author_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workstream_id, slug) DO UPDATE SET
           title = excluded.title,
           content_md = excluded.content_md,
           author_bot_id = excluded.author_bot_id,
           updated_at = excluded.updated_at`,
      );
      for (const doc of validatedStarterDocs) {
        const docId = `wsdoc_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        insertDocStmt.run(docId, id, doc.slug, doc.title, doc.contentMd, doc.authorBotId, now);
        this.reindexWorkstreamDocFtsInTx({
          id: docId,
          workstreamId: id,
          slug: doc.slug,
          title: doc.title,
          contentMd: doc.contentMd,
        });
      }
    });

    return this.getWorkstream(id)!;
  }

  public getWorkstream(id: string): WorkstreamRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM workstreams WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorkstreamRow(row);
  }

  public listWorkstreams(opts?: {
    status?: "active" | "archived" | "all";
  }): Array<
    WorkstreamRecord & {
      activeSessionCount: number;
      totalSessionCount: number;
      activeWorktreeCount: number;
      docCount: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      knownCostUsd: number | null;
      costCoverageRatio: number;
      pendingAttentionCount: number;
      openBatchCount: number;
    }
  > {
    const statusFilter = opts?.status && opts.status !== "all" ? opts.status : null;
    const whereClause = statusFilter ? "WHERE status = ?" : "";
    const wsRows = (
      statusFilter
        ? this.ctx.coreDb.db
            .prepare(
              `SELECT * FROM workstreams
               ${whereClause}
               ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, updated_at DESC`,
            )
            .all(statusFilter)
        : this.ctx.coreDb.db
            .prepare(
              `SELECT * FROM workstreams
               ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, updated_at DESC`,
            )
            .all()
    ) as Array<Record<string, unknown>>;

    if (wsRows.length === 0) return [];

    // Batched aggregations (zero per-row correlated subqueries!)
    const sessAgg = new Map<
      string,
      {
        activeCount: number;
        totalCount: number;
        totalTokens: number;
        costAcc: CostCoverageAccumulator;
      }
    >();
    const sessGroupRows = this.ctx.coreDb.db
      .prepare(
        `SELECT
           workstream_id,
           model,
           SUM(CASE WHEN archived = 0 AND status != 'closed' THEN 1 ELSE 0 END) AS active_cnt,
           COUNT(*) AS total_cnt,
           SUM(total_input_tokens) AS sum_in,
           SUM(total_cached_tokens) AS sum_cached,
           SUM(total_output_tokens) AS sum_out
         FROM sessions
         WHERE workstream_id IS NOT NULL
         GROUP BY workstream_id, model`,
      )
      .all() as Array<{
      workstream_id: string;
      model: string;
      active_cnt: number;
      total_cnt: number;
      sum_in: number;
      sum_cached: number;
      sum_out: number;
    }>;

    for (const r of sessGroupRows) {
      let agg = sessAgg.get(r.workstream_id);
      if (!agg) {
        agg = {
          activeCount: 0,
          totalCount: 0,
          totalTokens: 0,
          costAcc: createCostCoverageAccumulator(),
        };
        sessAgg.set(r.workstream_id, agg);
      }
      agg.activeCount += Number(r.active_cnt ?? 0);
      agg.totalCount += Number(r.total_cnt ?? 0);
      const q = computeTokenQuadrant({
        inputTokens: Number(r.sum_in ?? 0),
        cachedTokens: Number(r.sum_cached ?? 0),
        outputTokens: Number(r.sum_out ?? 0),
      });
      agg.totalTokens += q.grossInput + q.output;
      const usd = estimateTokenCostUsd({
        model: r.model,
        uncachedInputTokens: q.uncachedInput,
        cachedTokens: q.cachedInput,
        outputTokens: q.output,
      });
      addCostCoverageSlice(agg.costAcc, {
        uncachedInput: q.uncachedInput,
        cachedInput: q.cachedInput,
        output: q.output,
        costUsd: usd,
        model: r.model,
      });
    }

    const worktreeCounts = new Map<string, number>();
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT workstream_id, COUNT(*) AS cnt
         FROM worktrees
         WHERE workstream_id IS NOT NULL AND status = 'active'
         GROUP BY workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      worktreeCounts.set(r.workstream_id, Number(r.cnt ?? 0));
    }

    const docCounts = new Map<string, number>();
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT workstream_id, COUNT(*) AS cnt
         FROM workstream_docs
         GROUP BY workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      docCounts.set(r.workstream_id, Number(r.cnt ?? 0));
    }

    const openBatchCounts = new Map<string, number>();
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT workstream_id, COUNT(*) AS cnt
         FROM delegation_batches
         WHERE workstream_id IS NOT NULL AND status = 'open'
         GROUP BY workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      openBatchCounts.set(r.workstream_id, Number(r.cnt ?? 0));
    }

    const pendingAttentionCounts = new Map<string, number>();
    const addAttention = (wsId: string, cnt: number) => {
      if (!wsId || cnt <= 0) return;
      pendingAttentionCounts.set(wsId, (pendingAttentionCounts.get(wsId) ?? 0) + cnt);
    };

    // Pending decisions per workstream
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT s.workstream_id, COUNT(*) AS cnt
         FROM decision_requests d
         JOIN sessions s ON s.id = d.session_id
         WHERE s.workstream_id IS NOT NULL AND d.status = 'pending'
         GROUP BY s.workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      addAttention(r.workstream_id, Number(r.cnt ?? 0));
    }

    // Active browser takeovers per workstream
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT s.workstream_id, COUNT(*) AS cnt
         FROM browser_takeovers t
         JOIN sessions s ON s.id = t.session_id
         WHERE s.workstream_id IS NOT NULL AND t.status IN ('waiting_human', 'in_progress')
         GROUP BY s.workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      addAttention(r.workstream_id, Number(r.cnt ?? 0));
    }

    // Awaiting-approval sessions per workstream
    for (const r of this.ctx.coreDb.db
      .prepare(
        `SELECT workstream_id, COUNT(*) AS cnt
         FROM sessions
         WHERE workstream_id IS NOT NULL AND archived = 0 AND status = 'awaiting_approval'
         GROUP BY workstream_id`,
      )
      .all() as Array<{ workstream_id: string; cnt: number }>) {
      addAttention(r.workstream_id, Number(r.cnt ?? 0));
    }

    return wsRows.map((row) => {
      const ws = this.mapWorkstreamRow(row);
      const sAgg = sessAgg.get(ws.id);
      const totalTokens = sAgg?.totalTokens ?? 0;
      const cost = sAgg ? finalizeCostCoverage(sAgg.costAcc) : null;
      return {
        ...ws,
        activeSessionCount: sAgg?.activeCount ?? 0,
        totalSessionCount: sAgg?.totalCount ?? 0,
        activeWorktreeCount: worktreeCounts.get(ws.id) ?? 0,
        docCount: docCounts.get(ws.id) ?? 0,
        totalTokens,
        estimatedCostUsd: cost ? cost.estimatedCostUsd : 0,
        knownCostUsd: cost ? cost.knownCostUsd : 0,
        costCoverageRatio: cost ? cost.costCoverageRatio : 1,
        pendingAttentionCount: pendingAttentionCounts.get(ws.id) ?? 0,
        openBatchCount: openBatchCounts.get(ws.id) ?? 0,
      };
    });
  }

  public updateWorkstream(id: string, raw: WorkstreamUpdateInput): WorkstreamRecord | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;
    if (existing.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${id} is archived; reopen it before modifying`,
      );
    }
    const patch = WorkstreamUpdateInputSchema.parse(raw);

    if (patch.briefMd !== undefined && utf8ByteLength(patch.briefMd) > WORKSTREAM_BRIEF_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_BRIEF_TOO_LARGE",
        `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
      );
    }

    let nextCoordinatorBotId: string | null = existing.coordinatorBotId ?? null;
    if (patch.coordinatorBotId === null) {
      nextCoordinatorBotId = null;
    } else if (patch.coordinatorBotId !== undefined) {
      const bot = this.deps.getBotByNameOrId(patch.coordinatorBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown coordinator bot: ${patch.coordinatorBotId}`);
      }
      nextCoordinatorBotId = bot.id;
    }

    const nextTitle = patch.title ?? existing.title;
    const nextPhase: WorkstreamPhase = patch.phase ?? existing.phase;
    const nextBriefMd = patch.briefMd ?? existing.briefMd;
    const nextTags = patch.tags !== undefined ? [...new Set(patch.tags)] : existing.tags;
    const now = Date.now();

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             title = ?,
             phase = ?,
             coordinator_bot_id = ?,
             brief_md = ?,
             tags_json = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextPhase, nextCoordinatorBotId, nextBriefMd, JSON.stringify(nextTags), now, id);
      this.reindexWorkstreamFtsInTx({
        id,
        title: nextTitle,
        briefMd: nextBriefMd,
        closureSummary: existing.closureSummary ?? null,
      });
    });

    return this.getWorkstream(id);
  }

  public archiveWorkstream(
    id: string,
    opts?: { closureSummary?: string; closeSessions?: boolean },
  ): { workstream: WorkstreamRecord; archivedSessionIds: string[] } | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;

    if (
      opts?.closureSummary !== undefined &&
      utf8ByteLength(opts.closureSummary) > WORKSTREAM_CLOSURE_MAX_BYTES
    ) {
      throw new GuardrailError(
        "WORKSTREAM_CLOSURE_TOO_LARGE",
        `closureSummary must not exceed ${WORKSTREAM_CLOSURE_MAX_BYTES} bytes`,
      );
    }

    const nextClosureSummary =
      opts?.closureSummary !== undefined ? opts.closureSummary : (existing.closureSummary ?? null);
    const closeSessions = opts?.closeSessions !== false;
    const now = Date.now();
    const archivedSessionIds: string[] = [];

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             status = 'archived',
             closure_summary = ?,
             archived_at = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(nextClosureSummary, now, now, id);

      this.reindexWorkstreamFtsInTx({
        id,
        title: existing.title,
        briefMd: existing.briefMd,
        closureSummary: nextClosureSummary,
      });

      if (closeSessions) {
        const rows = this.ctx.coreDb.db
          .prepare("SELECT id FROM sessions WHERE workstream_id = ? AND archived = 0")
          .all(id) as Array<{ id: string }>;
        for (const r of rows) {
          archivedSessionIds.push(r.id);
        }
        if (archivedSessionIds.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 archived = 1,
                 status = CASE WHEN status IN ('idle', 'paused', 'interrupted_unknown') THEN 'closed' ELSE status END,
                 updated_at = ?
               WHERE workstream_id = ? AND archived = 0`,
            )
            .run(now, id);
          const supersedeTakeover = this.ctx.coreDb.db.prepare(
            `UPDATE browser_takeovers
             SET status = 'superseded',
                 resolved_by = COALESCE(resolved_by, 'system:workstream_archived'),
                 resolution_note = COALESCE(resolution_note, 'Workstream archived'),
                 updated_at = ?
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
          );
          const supersedeDecision = this.ctx.coreDb.db.prepare(
            `UPDATE decision_requests
             SET status = 'superseded',
                 answered_by = COALESCE(answered_by, 'system:workstream_archived'),
                 answered_at = COALESCE(answered_at, ?)
             WHERE session_id = ? AND status = 'pending'`,
          );
          for (const sid of archivedSessionIds) {
            supersedeTakeover.run(now, sid);
            supersedeDecision.run(now, sid);
          }
        }
      }
    });

    return { workstream: this.getWorkstream(id)!, archivedSessionIds };
  }

  public reopenWorkstream(
    id: string,
    opts?: { restoreSessions?: boolean },
  ): { workstream: WorkstreamRecord; restoredSessionIds: string[] } | null {
    const existing = this.getWorkstream(id);
    if (!existing) return null;

    const restoreSessions = Boolean(opts?.restoreSessions);
    const now = Date.now();
    const restoredSessionIds: string[] = [];

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE workstreams SET
             status = 'active',
             archived_at = NULL,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id);

      this.reindexWorkstreamFtsInTx({
        id,
        title: existing.title,
        briefMd: existing.briefMd,
        closureSummary: existing.closureSummary ?? null,
      });

      if (restoreSessions) {
        const rows = this.ctx.coreDb.db
          .prepare("SELECT id FROM sessions WHERE workstream_id = ? AND archived = 1")
          .all(id) as Array<{ id: string }>;
        for (const r of rows) {
          restoredSessionIds.push(r.id);
        }
        if (restoredSessionIds.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 archived = 0,
                 status = CASE
                   WHEN status = 'closed' AND rolled_over_to IS NULL AND NOT EXISTS (
                     SELECT 1 FROM session_events e WHERE e.session_id = sessions.id AND e.kind = 'session_rolled_over'
                   ) THEN 'idle'
                   ELSE status
                 END,
                 updated_at = ?
               WHERE workstream_id = ? AND archived = 1`,
            )
            .run(now, id);
        }
      }
    });

    return { workstream: this.getWorkstream(id)!, restoredSessionIds };
  }

  public deleteWorkstream(id: string): boolean {
    return this.ctx.coreDb.transaction(() => {
      const now = Date.now();
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET workstream_id = NULL, updated_at = ? WHERE workstream_id = ?")
        .run(now, id);
      this.ctx.coreDb.db
        .prepare("UPDATE worktrees SET workstream_id = NULL WHERE workstream_id = ?")
        .run(id);
      this.ctx.coreDb.db
        .prepare("UPDATE delegation_batches SET workstream_id = NULL, updated_at = ? WHERE workstream_id = ?")
        .run(now, id);
      this.ctx.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE workstream_id = ?").run(id);
      this.ctx.coreDb.db.prepare("DELETE FROM workstream_fts WHERE workstream_id = ?").run(id);
      const info = this.ctx.coreDb.db.prepare("DELETE FROM workstreams WHERE id = ?").run(id);
      return Number(info.changes) > 0;
    });
  }

  public upsertWorkstreamDoc(
    workstreamId: string,
    slug: string,
    raw: WorkstreamDocUpsertInput,
  ): WorkstreamDoc {
    const ws = this.getWorkstream(workstreamId);
    if (!ws) {
      throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${workstreamId}`);
    }
    if (ws.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${workstreamId} is archived; reopen it before editing documents`,
      );
    }
    const validSlug = WorkstreamDocSlugSchema.parse(slug);
    const parsed = WorkstreamDocUpsertInputSchema.parse(raw);
    if (utf8ByteLength(parsed.contentMd) > WORKSTREAM_DOC_MAX_BYTES) {
      throw new GuardrailError(
        "WORKSTREAM_DOC_TOO_LARGE",
        `contentMd must not exceed ${WORKSTREAM_DOC_MAX_BYTES} bytes`,
      );
    }

    const id = `wsdoc_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO workstream_docs (id, workstream_id, slug, title, content_md, author_bot_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workstream_id, slug) DO UPDATE SET
             title = excluded.title,
             content_md = excluded.content_md,
             author_bot_id = excluded.author_bot_id,
             updated_at = excluded.updated_at`,
        )
        .run(id, workstreamId, validSlug, parsed.title, parsed.contentMd, parsed.authorBotId ?? null, now);
      const actualRow = this.ctx.coreDb.db
        .prepare("SELECT id FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
        .get(workstreamId, validSlug) as { id: string } | undefined;
      this.reindexWorkstreamDocFtsInTx({
        id: actualRow?.id ?? id,
        workstreamId,
        slug: validSlug,
        title: parsed.title,
        contentMd: parsed.contentMd,
      });
      this.ctx.coreDb.db
        .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
        .run(now, workstreamId);
    });

    return this.getWorkstreamDoc(workstreamId, validSlug)!;
  }

  public getWorkstreamDoc(workstreamId: string, slug: string): WorkstreamDoc | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
      .get(workstreamId, slug) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorkstreamDocRow(row);
  }

  public listWorkstreamDocs(workstreamId: string): WorkstreamDocSummary[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, workstream_id, slug, title, author_bot_id,
                LENGTH(CAST(content_md AS BLOB)) AS byte_size,
                updated_at
         FROM workstream_docs
         WHERE workstream_id = ?
         ORDER BY updated_at DESC, slug ASC`,
      )
      .all(workstreamId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workstreamId: String(row.workstream_id),
      slug: String(row.slug),
      title: String(row.title),
      authorBotId: (row.author_bot_id as string | null) ?? null,
      byteSize: Number(row.byte_size ?? 0),
      updatedAt: Number(row.updated_at),
    }));
  }

  public deleteWorkstreamDoc(workstreamId: string, slug: string): boolean {
    const ws = this.getWorkstream(workstreamId);
    if (ws && ws.status === "archived") {
      throw new GuardrailError(
        "WORKSTREAM_ARCHIVED",
        `Workstream ${workstreamId} is archived; reopen it before deleting documents`,
      );
    }
    return this.ctx.coreDb.transaction(() => {
      const existingDoc = this.ctx.coreDb.db
        .prepare("SELECT id FROM workstream_docs WHERE workstream_id = ? AND slug = ?")
        .get(workstreamId, slug) as { id: string } | undefined;
      if (!existingDoc) return false;
      this.ctx.coreDb.db.prepare("DELETE FROM workstream_docs_fts WHERE doc_id = ?").run(existingDoc.id);
      const info = this.ctx.coreDb.db
        .prepare("DELETE FROM workstream_docs WHERE id = ?")
        .run(existingDoc.id);
      const deleted = Number(info.changes) > 0;
      if (deleted) {
        this.ctx.coreDb.db
          .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
          .run(Date.now(), workstreamId);
      }
      return deleted;
    });
  }

  public searchWorkstreams(
    query: string,
    opts?: { limit?: number; status?: "active" | "archived" | "all" },
  ): WorkstreamSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 20) || 20));
    const fetchLimit = Math.max(safeLimit * 2, 40);
    const statusFilter = opts?.status && opts.status !== "all" ? opts.status : null;

    type RawWsSearchRow = {
      id: string;
      title: string;
      status: WorkstreamStatus;
      phase: string | null;
      brief_md: string;
      closure_summary: string | null;
      archived_at: number | null;
      updated_at: number;
      rank: number;
    };

    type RawWsDocSearchRow = {
      id: string;
      title: string;
      status: WorkstreamStatus;
      phase: string | null;
      brief_md: string;
      closure_summary: string | null;
      archived_at: number | null;
      updated_at: number;
      doc_slug: string;
      doc_title: string;
      doc_content_md: string;
      rank: number;
    };

    const runLikeSearch = (): { wsRows: RawWsSearchRow[]; docRows: RawWsDocSearchRow[] } => {
      const wsWhereParts: string[] = [];
      const wsArgs: Array<string | number> = [];
      for (const tok of tokens) {
        const likePattern = `%${escapeSqlLike(tok)}%`;
        wsWhereParts.push(
          "(w.title LIKE ? ESCAPE '\\' OR w.brief_md LIKE ? ESCAPE '\\' OR COALESCE(w.closure_summary, '') LIKE ? ESCAPE '\\')",
        );
        wsArgs.push(likePattern, likePattern, likePattern);
      }
      if (statusFilter) {
        wsWhereParts.push("w.status = ?");
        wsArgs.push(statusFilter);
      }
      wsArgs.push(fetchLimit);
      const fallbackWsRows = this.ctx.coreDb.db
        .prepare(
          `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                  -1.0 AS rank
           FROM workstreams w
           WHERE ${wsWhereParts.join(" AND ")}
           ORDER BY w.updated_at DESC
           LIMIT ?`,
        )
        .all(...wsArgs) as RawWsSearchRow[];

      const docWhereParts: string[] = [];
      const docArgs: Array<string | number> = [];
      for (const tok of tokens) {
        const likePattern = `%${escapeSqlLike(tok)}%`;
        docWhereParts.push(
          "(d.slug LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\' OR d.content_md LIKE ? ESCAPE '\\')",
        );
        docArgs.push(likePattern, likePattern, likePattern);
      }
      if (statusFilter) {
        docWhereParts.push("w.status = ?");
        docArgs.push(statusFilter);
      }
      docArgs.push(fetchLimit);
      const fallbackDocRows = this.ctx.coreDb.db
        .prepare(
          `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                  d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                  0.0 AS rank
           FROM workstream_docs d
           JOIN workstreams w ON w.id = d.workstream_id
           WHERE ${docWhereParts.join(" AND ")}
           ORDER BY d.updated_at DESC
           LIMIT ?`,
        )
        .all(...docArgs) as RawWsDocSearchRow[];

      return { wsRows: fallbackWsRows, docRows: fallbackDocRows };
    };

    const useFts = tokens.every((tok) => [...tok].length >= 3);
    let wsRows: RawWsSearchRow[] = [];
    let docRows: RawWsDocSearchRow[] = [];
    let ftsSucceeded = false;

    if (useFts) {
      try {
        const ftsQuery = tokens.map((tok) => `"${tok.replaceAll('"', '""')}"`).join(" AND ");
        if (statusFilter) {
          wsRows = this.ctx.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      bm25(workstream_fts) AS rank
               FROM workstream_fts
               JOIN workstreams w ON w.id = workstream_fts.workstream_id
               WHERE workstream_fts MATCH ? AND w.status = ?
               ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, statusFilter, fetchLimit) as RawWsSearchRow[];
          docRows = this.ctx.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                      bm25(workstream_docs_fts) AS rank
               FROM workstream_docs_fts
               JOIN workstream_docs d ON d.id = workstream_docs_fts.doc_id
               JOIN workstreams w ON w.id = d.workstream_id
               WHERE workstream_docs_fts MATCH ? AND w.status = ?
               ORDER BY bm25(workstream_docs_fts) ASC, d.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, statusFilter, fetchLimit) as RawWsDocSearchRow[];
        } else {
          wsRows = this.ctx.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      bm25(workstream_fts) AS rank
               FROM workstream_fts
               JOIN workstreams w ON w.id = workstream_fts.workstream_id
               WHERE workstream_fts MATCH ?
               ORDER BY bm25(workstream_fts) ASC, w.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, fetchLimit) as RawWsSearchRow[];
          docRows = this.ctx.coreDb.db
            .prepare(
              `SELECT w.id, w.title, w.status, w.phase, w.brief_md, w.closure_summary, w.archived_at, w.updated_at,
                      d.slug AS doc_slug, d.title AS doc_title, d.content_md AS doc_content_md,
                      bm25(workstream_docs_fts) AS rank
               FROM workstream_docs_fts
               JOIN workstream_docs d ON d.id = workstream_docs_fts.doc_id
               JOIN workstreams w ON w.id = d.workstream_id
               WHERE workstream_docs_fts MATCH ?
               ORDER BY bm25(workstream_docs_fts) ASC, d.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQuery, fetchLimit) as RawWsDocSearchRow[];
        }
        ftsSucceeded = true;
      } catch {
        ftsSucceeded = false;
      }
    }

    if (!ftsSucceeded) {
      const fallback = runLikeSearch();
      wsRows = fallback.wsRows;
      docRows = fallback.docRows;
    }

    const countTokenHits = (text: string): number => {
      if (!text) return 0;
      const lower = text.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (lower.includes(tok.toLowerCase())) hits += 1;
      }
      return hits;
    };

    const parsePhase = (raw: string | null): WorkstreamPhase => {
      const parsed = WorkstreamPhaseSchema.safeParse(raw);
      return parsed.success ? parsed.data : "in_progress";
    };

    type RankedHit = { rank: number; updatedAt: number; hit: WorkstreamSearchHit };
    const bestByWorkstream = new Map<string, RankedHit>();

    for (const r of wsRows) {
      const titleText = String(r.title ?? "");
      const briefText = String(r.brief_md ?? "");
      const closureText = String(r.closure_summary ?? "");

      const candidates: Array<{ source: WorkstreamSearchMatchSource; text: string; hits: number }> = [
        { source: "title", text: titleText, hits: countTokenHits(titleText) },
        { source: "brief", text: briefText, hits: countTokenHits(briefText) },
        { source: "closure", text: closureText, hits: countTokenHits(closureText) },
      ];
      // Pick the field matching the most tokens; prefer brief/closure for rich snippet when title ties with partial hit
      candidates.sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        const prio: Record<WorkstreamSearchMatchSource, number> = {
          title: 0,
          brief: 1,
          closure: 2,
          doc: 3,
        };
        return prio[a.source] - prio[b.source];
      });
      const winner = candidates[0]!;
      const snippetSource =
        winner.hits > 0
          ? winner.text
          : briefText || closureText || titleText;
      const snippet = buildBoundaryAwareSnippet(snippetSource, tokens);
      const hit: WorkstreamSearchHit = {
        workstreamId: String(r.id),
        title: titleText,
        status: r.status,
        phase: parsePhase(r.phase),
        briefMd: briefText,
        closureSummary: r.closure_summary ?? null,
        archivedAt: r.archived_at !== null && r.archived_at !== undefined ? Number(r.archived_at) : null,
        updatedAt: Number(r.updated_at),
        matchSource: winner.source,
        ...(snippet ? { snippet } : {}),
      };
      const rank = Number.isFinite(Number(r.rank)) ? Number(r.rank) : 0;
      const existing = bestByWorkstream.get(hit.workstreamId);
      if (!existing || rank < existing.rank) {
        bestByWorkstream.set(hit.workstreamId, { rank, updatedAt: hit.updatedAt, hit });
      }
    }

    for (const r of docRows) {
      const docContent = String(r.doc_content_md ?? "");
      const docTitle = String(r.doc_title ?? "");
      const docSlug = String(r.doc_slug ?? "");
      const contentHits = countTokenHits(docContent);
      const titleHits = countTokenHits(docTitle);
      const snippetText =
        contentHits >= titleHits && contentHits > 0
          ? docContent
          : titleHits > 0
            ? docTitle
            : docContent || docTitle || docSlug;
      const snippet = buildBoundaryAwareSnippet(snippetText, tokens);
      const hit: WorkstreamSearchHit = {
        workstreamId: String(r.id),
        title: String(r.title ?? ""),
        status: r.status,
        phase: parsePhase(r.phase),
        briefMd: String(r.brief_md ?? ""),
        closureSummary: r.closure_summary ?? null,
        archivedAt: r.archived_at !== null && r.archived_at !== undefined ? Number(r.archived_at) : null,
        updatedAt: Number(r.updated_at),
        matchSource: "doc",
        ...(docSlug ? { matchDocSlug: docSlug } : {}),
        ...(docTitle ? { matchDocTitle: docTitle } : {}),
        ...(snippet ? { snippet } : {}),
      };
      const rank = Number.isFinite(Number(r.rank)) ? Number(r.rank) : 0;
      const existing = bestByWorkstream.get(hit.workstreamId);
      if (!existing || rank < existing.rank) {
        bestByWorkstream.set(hit.workstreamId, { rank, updatedAt: hit.updatedAt, hit });
      }
    }

    return [...bestByWorkstream.values()]
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, safeLimit)
      .map((entry) => entry.hit);
  }

  private mapWorktreeRow(row: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      projectId: (row.project_id as string | null) ?? null,
      workstreamId: (row.workstream_id as string | null) ?? null,
      repoPath: String(row.repo_path),
      worktreePath: String(row.worktree_path),
      branch: String(row.branch),
      baseRef: String(row.base_ref ?? ""),
      cowStrategy: row.cow_strategy as CowStrategy,
      clonedFromWorktreeId: (row.cloned_from_worktree_id as string | null) ?? null,
      worktreePoolSlot: (row.worktree_pool_slot as string | null) ?? null,
      status: row.status as WorktreeRecordStatus,
      lastUsedAt: Number(row.last_used_at),
      createdAt: Number(row.created_at),
    };
  }

  public recordWorktree(params: {
    id?: string;
    nodeId: string;
    projectId?: string | null;
    workstreamId?: string | null;
    repoPath: string;
    worktreePath: string;
    branch: string;
    baseRef: string;
    cowStrategy?: CowStrategy;
    clonedFromWorktreeId?: string | null;
    worktreePoolSlot?: string | null;
    status?: WorktreeRecordStatus;
  }): WorktreeRecord {
    const cowStrategy = CowStrategySchema.parse(params.cowStrategy ?? "none");
    const status = WorktreeRecordStatusSchema.parse(params.status ?? "active");
    const now = Date.now();

    const recordId = this.ctx.coreDb.transaction(() => {
      let existingRow: Record<string, unknown> | undefined;
      if (params.id) {
        existingRow = this.ctx.coreDb.db
          .prepare("SELECT * FROM worktrees WHERE id = ?")
          .get(params.id) as Record<string, unknown> | undefined;
      }
      if (!existingRow) {
        existingRow = this.ctx.coreDb.db
          .prepare(
            `SELECT * FROM worktrees
             WHERE node_id = ? AND worktree_path = ? AND status = 'active'
             ORDER BY last_used_at DESC LIMIT 1`,
          )
          .get(params.nodeId, params.worktreePath) as Record<string, unknown> | undefined;
      }

      if (existingRow) {
        const existingId = String(existingRow.id);
        const nextProjectId =
          params.projectId !== undefined ? params.projectId : ((existingRow.project_id as string | null) ?? null);
        const nextWorkstreamId =
          params.workstreamId !== undefined
            ? params.workstreamId
            : ((existingRow.workstream_id as string | null) ?? null);
        const nextCow =
          params.cowStrategy !== undefined ? cowStrategy : (existingRow.cow_strategy as CowStrategy);
        const nextClonedFrom =
          params.clonedFromWorktreeId !== undefined
            ? params.clonedFromWorktreeId
            : ((existingRow.cloned_from_worktree_id as string | null) ?? null);
        const nextPoolSlot =
          params.worktreePoolSlot !== undefined
            ? params.worktreePoolSlot
            : ((existingRow.worktree_pool_slot as string | null) ?? null);
        const nextStatus =
          params.status !== undefined ? status : (existingRow.status as WorktreeRecordStatus);
        this.ctx.coreDb.db
          .prepare(
            `UPDATE worktrees SET
               node_id = ?,
               project_id = ?,
               workstream_id = ?,
               repo_path = ?,
               worktree_path = ?,
               branch = ?,
               base_ref = ?,
               cow_strategy = ?,
               cloned_from_worktree_id = ?,
               worktree_pool_slot = ?,
               status = ?,
               last_used_at = ?
             WHERE id = ?`,
          )
          .run(
            params.nodeId,
            nextProjectId,
            nextWorkstreamId,
            params.repoPath,
            params.worktreePath,
            params.branch,
            params.baseRef,
            nextCow,
            nextClonedFrom,
            nextPoolSlot,
            nextStatus,
            now,
            existingId,
          );
        return existingId;
      }

      const id = params.id ?? `wt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO worktrees (
             id, node_id, project_id, workstream_id, repo_path, worktree_path,
             branch, base_ref, cow_strategy, cloned_from_worktree_id, worktree_pool_slot, status, last_used_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.nodeId,
          params.projectId ?? null,
          params.workstreamId ?? null,
          params.repoPath,
          params.worktreePath,
          params.branch,
          params.baseRef,
          cowStrategy,
          params.clonedFromWorktreeId ?? null,
          params.worktreePoolSlot ?? null,
          status,
          now,
          now,
        );
      return id;
    });

    return this.getWorktree(recordId)!;
  }

  public getWorktree(id: string): WorktreeRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorktreeRow(row);
  }

  public listWorktrees(opts?: {
    workstreamId?: string;
    projectId?: string;
    nodeId?: string;
    status?: WorktreeRecordStatus | "all";
  }): WorktreeRecord[] {
    const conditions: string[] = [];
    const args: Array<string> = [];
    if (opts?.workstreamId) {
      conditions.push("workstream_id = ?");
      args.push(opts.workstreamId);
    }
    if (opts?.projectId) {
      conditions.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts?.nodeId) {
      conditions.push("node_id = ?");
      args.push(opts.nodeId);
    }
    if (opts?.status && opts.status !== "all") {
      conditions.push("status = ?");
      args.push(opts.status);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM worktrees ${whereClause} ORDER BY last_used_at DESC, created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorktreeRow(r));
  }

  public markWorktreeStatus(id: string, status: WorktreeRecordStatus): WorktreeRecord | null {
    const validStatus = WorktreeRecordStatusSchema.parse(status);
    const existing = this.getWorktree(id);
    if (!existing) return null;
    this.ctx.coreDb.db
      .prepare("UPDATE worktrees SET status = ?, last_used_at = ? WHERE id = ?")
      .run(validStatus, Date.now(), id);
    return this.getWorktree(id);
  }
}
