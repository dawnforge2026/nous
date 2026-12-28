import { randomUUID } from "node:crypto";
import {
  ChildReportMetaSchema,
  DelegationWakePolicySchema,
  type ChildReportMeta,
  type DelegationWakePolicy,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type BotRecord,
  type DelegationBatchRecord,
  type PendingChildReport,
  type SessionRecord,
} from "./types.js";

export interface DelegationServiceDeps {
  getBot(botId: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
}

export class DelegationService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: DelegationServiceDeps,
  ) {}

  private mapDelegationBatchRow(row: Record<string, unknown>): DelegationBatchRecord {
    const parseStringArray = (raw: unknown): string[] => {
      try {
        const parsed = JSON.parse(String(raw ?? "[]"));
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    };
    return {
      id: String(row.id),
      parentSessionId: String(row.parent_session_id),
      workstreamId: (row.workstream_id as string | null) ?? null,
      wakePolicy: row.wake_policy as DelegationWakePolicy,
      expectedSessions: parseStringArray(row.expected_sessions),
      completedSessions: parseStringArray(row.completed_sessions),
      status: row.status as "open" | "flushed" | "cancelled",
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public createDelegationBatch(params: {
    parentSessionId: string;
    workstreamId?: string | null;
    wakePolicy: DelegationWakePolicy;
    expectedSessions: string[];
  }): DelegationBatchRecord {
    const wakePolicy = DelegationWakePolicySchema.parse(params.wakePolicy);
    const expected = [...new Set(params.expectedSessions.map((s) => s.trim()).filter(Boolean))];
    const id = `batch_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO delegation_batches (
           id, parent_session_id, workstream_id, wake_policy,
           expected_sessions, completed_sessions, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, '[]', 'open', ?, ?)`,
      )
      .run(
        id,
        params.parentSessionId,
        params.workstreamId ?? null,
        wakePolicy,
        JSON.stringify(expected),
        now,
        now,
      );
    return this.getDelegationBatch(id)!;
  }

  public getDelegationBatch(batchId: string): DelegationBatchRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM delegation_batches WHERE id = ?")
      .get(batchId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapDelegationBatchRow(row);
  }

  public listDelegationBatches(filter?: {
    parentSessionId?: string;
    parentSessionIds?: string[];
    workstreamId?: string;
    status?: "open" | "flushed" | "cancelled" | "all";
    limit?: number;
  }): DelegationBatchRecord[] {
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.parentSessionIds && filter.parentSessionIds.length > 0) {
      const unique = [...new Set(filter.parentSessionIds.map((s) => s.trim()).filter(Boolean))];
      if (unique.length > 0) {
        conds.push(`parent_session_id IN (${unique.map(() => "?").join(", ")})`);
        args.push(...unique);
      }
    } else if (filter?.parentSessionId) {
      conds.push("parent_session_id = ?");
      args.push(filter.parentSessionId);
    }
    if (filter?.workstreamId) {
      conds.push("workstream_id = ?");
      args.push(filter.workstreamId);
    }
    if (filter?.status && filter.status !== "all") {
      conds.push("status = ?");
      args.push(filter.status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(filter?.limit ?? 50)));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         ${where}
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDelegationBatchRow(r));
  }

  public flushDelegationBatch(batchId: string): {
    batch: DelegationBatchRecord;
    remainingSessions: string[];
    wasAlreadyClosed: boolean;
  } {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getDelegationBatch(batchId);
      if (!existing) {
        throw new GuardrailError("DELEGATION_BATCH_NOT_FOUND", `Unknown delegation batch: ${batchId}`);
      }
      const completedSet = new Set(existing.completedSessions);
      const remainingSessions = existing.expectedSessions.filter((sid) => !completedSet.has(sid));
      if (existing.status === "cancelled") {
        return { batch: existing, remainingSessions, wasAlreadyClosed: true };
      }
      const now = Date.now();
      if (existing.status !== "flushed") {
        this.ctx.coreDb.db
          .prepare("UPDATE delegation_batches SET status = 'flushed', updated_at = ? WHERE id = ?")
          .run(now, batchId);
      }
      return {
        batch: this.getDelegationBatch(batchId)!,
        remainingSessions,
        wasAlreadyClosed: existing.status === "flushed",
      };
    });
  }

  public cancelDelegationBatch(batchId: string): {
    batch: DelegationBatchRecord;
    pendingSessions: string[];
  } {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getDelegationBatch(batchId);
      if (!existing) {
        throw new GuardrailError("DELEGATION_BATCH_NOT_FOUND", `Unknown delegation batch: ${batchId}`);
      }
      const completedSet = new Set(existing.completedSessions);
      const pendingSessions = existing.expectedSessions.filter((sid) => !completedSet.has(sid));
      const now = Date.now();
      this.ctx.coreDb.db
        .prepare("UPDATE delegation_batches SET status = 'cancelled', updated_at = ? WHERE id = ?")
        .run(now, batchId);
      return {
        batch: this.getDelegationBatch(batchId)!,
        pendingSessions,
      };
    });
  }

  public listChildReportsByBatch(batchId: string): PendingChildReport[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, parent_session_id, child_session_id, bot_name, status, summary_text, batch_id, meta_json, created_at
         FROM pending_child_reports
         WHERE batch_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(batchId) as Array<{
      id: string;
      parent_session_id: string;
      child_session_id: string;
      bot_name: string;
      status: string;
      summary_text: string;
      batch_id: string | null;
      meta_json: string | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      parentSessionId: r.parent_session_id,
      childSessionId: r.child_session_id,
      botName: r.bot_name,
      status: r.status,
      summaryText: r.summary_text,
      batchId: r.batch_id ?? null,
      meta: this.parseChildReportMeta(r.meta_json),
      createdAt: r.created_at,
    }));
  }

  private parseChildReportMeta(raw: string | null | undefined): ChildReportMeta | null {
    if (!raw) return null;
    try {
      const parsed = ChildReportMetaSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  public findOpenBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM delegation_batches WHERE status = 'open' ORDER BY created_at DESC, rowid DESC")
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (batch.expectedSessions.includes(childSessionId)) {
        return batch;
      }
    }
    return null;
  }

  /**
   * Matches active `'open'` and incomplete `'flushed'` batches for a delegated child session
   * (preferring `'open'` first, newest first) ONLY when `childSessionId` is still pending
   * (i.e. present in `expectedSessions` and NOT yet in `completedSessions`), so post-error
   * sibling completions under `wait_all_or_error` still record while follow-up turns or
   * retries on already-completed children never get swallowed by historical flushed batches.
   */
  public findBatchForChild(childSessionId: string): DelegationBatchRecord | null {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         WHERE status IN ('open', 'flushed')
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (!batch.expectedSessions.includes(childSessionId)) continue;
      if (batch.completedSessions.includes(childSessionId)) continue;
      return batch;
    }
    return null;
  }

  public recordBatchChildCompletionInTx(
    batchId: string,
    childSessionId: string,
    childStatus: "succeeded" | "failed",
  ): { batch: DelegationBatchRecord; shouldWakeParent: boolean } {
    const existing = this.getDelegationBatch(batchId);
    if (!existing) {
      throw new GuardrailError("DELEGATION_BATCH_NOT_FOUND", `Unknown delegation batch: ${batchId}`);
    }
    if (existing.status === "cancelled") {
      return { batch: existing, shouldWakeParent: false };
    }

    const alreadyCompleted = existing.completedSessions.includes(childSessionId);
    const nextCompleted = alreadyCompleted
      ? existing.completedSessions
      : [...existing.completedSessions, childSessionId];
    const allCompleted = existing.expectedSessions.every((sid) => nextCompleted.includes(sid));
    const now = Date.now();

    if (existing.status === "flushed") {
      if (!alreadyCompleted) {
        this.ctx.coreDb.db
          .prepare("UPDATE delegation_batches SET completed_sessions = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextCompleted), now, batchId);
      }
      // For already-flushed batches:
      // - `immediate`: wake on every newly completed child.
      // - `wait_all_or_error`: coalesce remaining siblings after first-error flush and wake ONCE when all complete.
      // - `wait_all` / duplicate completions: do not wake again.
      const shouldWakeParent = alreadyCompleted
        ? false
        : existing.wakePolicy === "immediate"
          ? true
          : existing.wakePolicy === "wait_all_or_error"
            ? allCompleted
            : false;
      return {
        batch: this.getDelegationBatch(batchId)!,
        shouldWakeParent,
      };
    }

    let shouldWakeParent = false;
    if (existing.wakePolicy === "immediate") {
      shouldWakeParent = true;
    } else if (existing.wakePolicy === "wait_all") {
      shouldWakeParent = allCompleted;
    } else if (existing.wakePolicy === "wait_all_or_error") {
      shouldWakeParent = childStatus === "failed" || allCompleted;
    }

    const nextStatus: "open" | "flushed" = shouldWakeParent ? "flushed" : "open";
    this.ctx.coreDb.db
      .prepare(
        "UPDATE delegation_batches SET completed_sessions = ?, status = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(nextCompleted), nextStatus, now, batchId);

    return {
      batch: this.getDelegationBatch(batchId)!,
      shouldWakeParent,
    };
  }

  public recordBatchChildCompletion(
    batchId: string,
    childSessionId: string,
    childStatus: "succeeded" | "failed",
  ): { batch: DelegationBatchRecord; shouldWakeParent: boolean } {
    return this.ctx.coreDb.transaction(() =>
      this.recordBatchChildCompletionInTx(batchId, childSessionId, childStatus),
    );
  }

  public mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[] {
    const byKey = new Map<string, AffectedBatchParent>();
    for (const entry of entries) {
      const key = `${entry.parentSessionId}::${entry.batchId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.shouldWakeParent = existing.shouldWakeParent || entry.shouldWakeParent;
      } else {
        byKey.set(key, { ...entry });
      }
    }
    return [...byKey.values()];
  }

  public advanceOpenBatchesForDisruptedChildInTx(
    childSessionId: string,
    reason: string,
    opts?: { excludeParentIds?: Set<string>; botNameHint?: string },
  ): AffectedBatchParent[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM delegation_batches
         WHERE status IN ('open', 'flushed')
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const affected: AffectedBatchParent[] = [];
    let resolvedBotName: string | undefined = opts?.botNameHint;

    for (const row of rows) {
      const batch = this.mapDelegationBatchRow(row);
      if (!batch.expectedSessions.includes(childSessionId)) continue;
      if (batch.completedSessions.includes(childSessionId)) continue;
      if (opts?.excludeParentIds?.has(batch.parentSessionId)) continue;

      const parentSess = this.deps.getSession(batch.parentSessionId);
      if (!parentSess || parentSess.status === "closed") continue;

      if (!resolvedBotName) {
        const childSess = this.deps.getSession(childSessionId);
        const childBot = childSess ? this.deps.getBot(childSess.botId) : null;
        resolvedBotName = childBot?.name ?? childSess?.botId ?? "child-bot";
      }

      this.enqueuePendingChildReport({
        parentSessionId: batch.parentSessionId,
        childSessionId,
        botName: resolvedBotName,
        status: "failed",
        summaryText: `Child session ${childSessionId} terminated (${reason}) before completing its delegated task.`,
        batchId: batch.id,
      });

      const res = this.recordBatchChildCompletionInTx(batch.id, childSessionId, "failed");
      affected.push({
        parentSessionId: batch.parentSessionId,
        batchId: batch.id,
        shouldWakeParent: res.shouldWakeParent,
      });
    }

    return affected;
  }

  public advanceOpenBatchesForDisruptedChild(
    childSessionId: string,
    reason: string,
  ): AffectedBatchParent[] {
    return this.ctx.coreDb.transaction(() =>
      this.mergeAffectedBatchParents(this.advanceOpenBatchesForDisruptedChildInTx(childSessionId, reason)),
    );
  }

  public hasPendingUnreadyBatch(parentSessionId: string): boolean {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 FROM delegation_batches
         WHERE parent_session_id = ? AND status = 'open'
         LIMIT 1`,
      )
      .get(parentSessionId);
    return Boolean(row);
  }

  public enqueuePendingChildReport(params: {
    parentSessionId: string;
    childSessionId: string;
    botName: string;
    status: string;
    summaryText: string;
    batchId?: string | null;
    meta?: ChildReportMeta | null;
  }): PendingChildReport {
    const id = `crep_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    const batchId = params.batchId ?? null;
    const safeMeta = params.meta ? ChildReportMetaSchema.parse(params.meta) : null;
    const metaJson = safeMeta ? JSON.stringify(safeMeta) : null;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO pending_child_reports (id, parent_session_id, child_session_id, bot_name, status, summary_text, batch_id, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.parentSessionId,
        params.childSessionId,
        params.botName,
        params.status,
        params.summaryText,
        batchId,
        metaJson,
        now,
      );
    return {
      id,
      parentSessionId: params.parentSessionId,
      childSessionId: params.childSessionId,
      botName: params.botName,
      status: params.status,
      summaryText: params.summaryText,
      batchId,
      meta: safeMeta,
      createdAt: now,
    };
  }

  public peekPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean; forceBatchId?: string },
  ): PendingChildReport[] {
    type ReportRow = {
      id: string;
      parent_session_id: string;
      child_session_id: string;
      bot_name: string;
      status: string;
      summary_text: string;
      batch_id: string | null;
      meta_json: string | null;
      created_at: number;
      batch_wake_policy?: string | null;
      batch_status?: string | null;
      batch_expected_sessions?: string | null;
      batch_completed_sessions?: string | null;
    };

    const parseSessionList = (raw: string | null | undefined): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    };

    const FAILURE_REPORT_STATUSES = new Set(["failed", "error", "cancelled"]);

    const rows: ReportRow[] = opts?.readyOnly
      ? (this.ctx.coreDb.db
          .prepare(
            `SELECT r.id, r.parent_session_id, r.child_session_id, r.bot_name, r.status, r.summary_text, r.batch_id, r.meta_json, r.created_at,
                    b.wake_policy AS batch_wake_policy,
                    b.status AS batch_status,
                    b.expected_sessions AS batch_expected_sessions,
                    b.completed_sessions AS batch_completed_sessions
             FROM pending_child_reports r
             LEFT JOIN delegation_batches b ON b.id = r.batch_id
             WHERE r.parent_session_id = ?
               AND r.consumed_at IS NULL
               AND (r.batch_id IS NULL OR b.status IS NULL OR b.status = 'flushed')
             ORDER BY r.created_at ASC, r.rowid ASC`,
          )
          .all(parentSessionId) as ReportRow[])
      : (this.ctx.coreDb.db
          .prepare(
            `SELECT id, parent_session_id, child_session_id, bot_name, status, summary_text, batch_id, meta_json, created_at
             FROM pending_child_reports
             WHERE parent_session_id = ? AND consumed_at IS NULL
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(parentSessionId) as ReportRow[]);

    const filteredRows = opts?.readyOnly
      ? rows.filter((r) => {
          if (opts.forceBatchId && r.batch_id === opts.forceBatchId) {
            return true;
          }
          if (
            r.batch_id !== null &&
            r.batch_status === "flushed" &&
            r.batch_wake_policy === "wait_all_or_error"
          ) {
            const expected = parseSessionList(r.batch_expected_sessions);
            const completed = parseSessionList(r.batch_completed_sessions);
            const allCompleted =
              expected.length === 0 || expected.every((sid) => completed.includes(sid));
            if (!allCompleted) {
              return FAILURE_REPORT_STATUSES.has(r.status.toLowerCase());
            }
          }
          return true;
        })
      : rows;

    return filteredRows.map((r) => ({
      id: r.id,
      parentSessionId: r.parent_session_id,
      childSessionId: r.child_session_id,
      botName: r.bot_name,
      status: r.status,
      summaryText: r.summary_text,
      batchId: r.batch_id ?? null,
      meta: this.parseChildReportMeta(r.meta_json),
      createdAt: r.created_at,
    }));
  }

  public markPendingChildReportsConsumed(reportIds: string[]): number {
    const uniqueIds = [...new Set(reportIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    return this.ctx.coreDb.transaction(() => {
      const now = Date.now();
      const stmt = this.ctx.coreDb.db.prepare(
        "UPDATE pending_child_reports SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      );
      let updated = 0;
      for (const id of uniqueIds) {
        const info = stmt.run(now, id);
        updated += Number(info.changes);
      }
      return updated;
    });
  }

  public drainPendingChildReports(
    parentSessionId: string,
    opts?: { readyOnly?: boolean },
  ): PendingChildReport[] {
    return this.ctx.coreDb.transaction(() => {
      const reports = this.peekPendingChildReports(parentSessionId, opts);
      if (reports.length === 0) return [];
      const now = Date.now();
      const markConsumed = this.ctx.coreDb.db.prepare(
        "UPDATE pending_child_reports SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      );
      for (const r of reports) {
        markConsumed.run(now, r.id);
      }
      return reports;
    });
  }
}
