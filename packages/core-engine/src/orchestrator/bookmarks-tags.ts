import { randomUUID } from "node:crypto";
import {
  BULK_SESSIONS_MAX_IDS,
  BulkSessionsRequestSchema,
  normalizeSessionTag,
  normalizeSessionTags,
  TURN_BOOKMARK_NOTE_MAX_LENGTH,
  type BulkSessionsAction,
  type BulkSessionsResult,
  type BulkSessionSkipReason,
  type TurnBookmark,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { escapeSqlLike, sanitizeSearchQuery } from "./helpers.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export interface BookmarksTagsServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
  updateSession(
    sessionId: string,
    patch: {
      archived?: boolean;
      tags?: string[];
    },
  ): SessionRecord | null;
  deleteSession(sessionId: string): { deleted: boolean };
  cancelPendingWakeupsForSessions?(sessionIds: readonly string[]): number;
}

export interface ListTurnBookmarksOptions {
  sessionId?: string;
  query?: string;
  limit?: number;
}

export interface UpsertTurnBookmarkParams {
  sessionId: string;
  turnIndex: number;
  note?: string;
}

export interface DeleteTurnBookmarkParams {
  sessionId: string;
  turnIndex: number;
}

export interface BulkOperateSessionsParams {
  sessionIds: readonly string[];
  action: BulkSessionsAction;
  tag?: string;
  cancelPendingWakeups?: boolean;
}

function mapBookmarkRow(row: Record<string, unknown>): TurnBookmark {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    turnIndex: Number(row.turn_index),
    note: typeof row.note === "string" ? row.note : "",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class BookmarksTagsService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: BookmarksTagsServiceDeps,
  ) {}

  public listTurnBookmarks(opts: ListTurnBookmarksOptions = {}): TurnBookmark[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (opts.sessionId && opts.sessionId.trim()) {
      conditions.push("b.session_id = ?");
      args.push(opts.sessionId.trim());
    }

    const cleanQuery = opts.query ? sanitizeSearchQuery(opts.query) : "";
    if (cleanQuery) {
      const tokens = [...new Set(cleanQuery.split(/\s+/).filter(Boolean))].slice(0, 12);
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        conditions.push("(b.note LIKE ? ESCAPE '\\' OR COALESCE(s.title, '') LIKE ? ESCAPE '\\')");
        args.push(pat, pat);
      }
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rawLimit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 200;
    const limit = Math.max(1, Math.min(500, rawLimit));

    const orderBy = opts.sessionId
      ? "ORDER BY b.turn_index ASC, b.created_at ASC"
      : "ORDER BY b.updated_at DESC, b.turn_index ASC";

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT b.id, b.session_id, b.turn_index, b.note, b.created_at, b.updated_at
         FROM turn_bookmarks b
         LEFT JOIN sessions s ON s.id = b.session_id
         ${whereSql}
         ${orderBy}
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map(mapBookmarkRow);
  }

  public upsertTurnBookmark(params: UpsertTurnBookmarkParams): TurnBookmark {
    const sessionId = params.sessionId.trim();
    if (!sessionId) {
      throw new GuardrailError("VALIDATION_ERROR", "sessionId is required");
    }
    const sess = this.deps.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    if (
      typeof params.turnIndex !== "number" ||
      !Number.isInteger(params.turnIndex) ||
      params.turnIndex < 0
    ) {
      throw new GuardrailError("VALIDATION_ERROR", "turnIndex must be a non-negative integer");
    }

    const rawNote = typeof params.note === "string" ? params.note.trim() : "";
    const redactedNote =
      rawNote && this.ctx.options.redactSecrets
        ? this.ctx.options.redactSecrets(rawNote)
        : rawNote;
    const cleanNote = redactedNote.slice(0, TURN_BOOKMARK_NOTE_MAX_LENGTH);
    const now = Date.now();

    const existing = this.ctx.coreDb.db
      .prepare("SELECT id, created_at FROM turn_bookmarks WHERE session_id = ? AND turn_index = ?")
      .get(sessionId, params.turnIndex) as { id: string; created_at: number } | undefined;

    if (existing) {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE turn_bookmarks
           SET note = ?, updated_at = ?
           WHERE session_id = ? AND turn_index = ?`,
        )
        .run(cleanNote, now, sessionId, params.turnIndex);
      return {
        id: existing.id,
        sessionId,
        turnIndex: params.turnIndex,
        note: cleanNote,
        createdAt: Number(existing.created_at),
        updatedAt: now,
      };
    }

    const id = `bmk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO turn_bookmarks (id, session_id, turn_index, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sessionId, params.turnIndex, cleanNote, now, now);

    return {
      id,
      sessionId,
      turnIndex: params.turnIndex,
      note: cleanNote,
      createdAt: now,
      updatedAt: now,
    };
  }

  public deleteTurnBookmark(params: DeleteTurnBookmarkParams): { deleted: boolean } {
    const sessionId = params.sessionId.trim();
    if (
      !sessionId ||
      typeof params.turnIndex !== "number" ||
      !Number.isInteger(params.turnIndex) ||
      params.turnIndex < 0
    ) {
      return { deleted: false };
    }
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM turn_bookmarks WHERE session_id = ? AND turn_index = ?")
      .run(sessionId, params.turnIndex);
    return { deleted: Number(info.changes ?? 0) > 0 };
  }

  private getDestructiveSkipReason(sess: SessionRecord): BulkSessionSkipReason | null {
    const hasPendingApproval = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 AS hit FROM approval_requests
         WHERE session_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(sess.id) as { hit: number } | undefined;
    if (hasPendingApproval) return "PENDING_APPROVAL";

    const hasPendingDecision = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 AS hit FROM decision_requests
         WHERE session_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(sess.id) as { hit: number } | undefined;
    if (hasPendingDecision) return "PENDING_APPROVAL";

    if (sess.status === "awaiting_approval") {
      return "PENDING_APPROVAL";
    }

    const activeJob = this.ctx.coreDb.db
      .prepare(
        `SELECT state FROM jobs
         WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'checkpointing')
         LIMIT 1`,
      )
      .get(sess.id) as { state: string } | undefined;
    if (activeJob) {
      return activeJob.state === "waiting_approval" ? "PENDING_APPROVAL" : "ACTIVE_RUN";
    }

    if (sess.status === "running" || sess.status === "checkpointing") {
      return "ACTIVE_RUN";
    }

    return null;
  }

  public bulkOperateSessions(params: BulkOperateSessionsParams): BulkSessionsResult {
    const parsed = BulkSessionsRequestSchema.parse({
      sessionIds: params.sessionIds,
      action: params.action,
      ...(params.tag !== undefined ? { tag: params.tag } : {}),
      ...(params.cancelPendingWakeups !== undefined
        ? { cancelPendingWakeups: params.cancelPendingWakeups }
        : {}),
    });

    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of parsed.sessionIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
      if (uniqueIds.length >= BULK_SESSIONS_MAX_IDS) break;
    }

    const normalizedTag = parsed.tag ? normalizeSessionTag(parsed.tag) : null;
    const succeededIds: string[] = [];
    const skipped: Array<{ sessionId: string; reason: BulkSessionSkipReason }> = [];

    for (const sessionId of uniqueIds) {
      const sess = this.deps.getSession(sessionId);
      if (!sess) {
        skipped.push({ sessionId, reason: "NOT_FOUND" });
        continue;
      }

      if (parsed.action === "archive" || parsed.action === "delete") {
        const skipReason = this.getDestructiveSkipReason(sess);
        if (skipReason) {
          skipped.push({ sessionId, reason: skipReason });
          continue;
        }
      }

      if (parsed.action === "archive") {
        const updated = this.deps.updateSession(sessionId, { archived: true });
        if (!updated) {
          skipped.push({ sessionId, reason: "NOT_FOUND" });
          continue;
        }
        if (parsed.cancelPendingWakeups && this.deps.cancelPendingWakeupsForSessions) {
          this.deps.cancelPendingWakeupsForSessions([sessionId]);
        }
        succeededIds.push(sessionId);
      } else if (parsed.action === "unarchive") {
        const updated = this.deps.updateSession(sessionId, { archived: false });
        if (!updated) {
          skipped.push({ sessionId, reason: "NOT_FOUND" });
          continue;
        }
        succeededIds.push(sessionId);
      } else if (parsed.action === "delete") {
        const res = this.deps.deleteSession(sessionId);
        if (res.deleted) {
          succeededIds.push(sessionId);
        } else {
          skipped.push({ sessionId, reason: "NOT_FOUND" });
        }
      } else if (parsed.action === "add_tag") {
        if (!normalizedTag) {
          throw new GuardrailError("VALIDATION_ERROR", "tag is required for add_tag");
        }
        const nextTags = normalizeSessionTags([...sess.tags, normalizedTag]);
        const updated = this.deps.updateSession(sessionId, { tags: nextTags });
        if (updated) {
          succeededIds.push(sessionId);
        } else {
          skipped.push({ sessionId, reason: "NOT_FOUND" });
        }
      } else if (parsed.action === "remove_tag") {
        if (!normalizedTag) {
          throw new GuardrailError("VALIDATION_ERROR", "tag is required for remove_tag");
        }
        const nextTags = sess.tags.filter((t) => t !== normalizedTag);
        const updated = this.deps.updateSession(sessionId, { tags: nextTags });
        if (updated) {
          succeededIds.push(sessionId);
        } else {
          skipped.push({ sessionId, reason: "NOT_FOUND" });
        }
      }
    }

    return {
      action: parsed.action,
      succeededIds,
      skipped,
    };
  }
}
