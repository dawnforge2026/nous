import { randomUUID } from "node:crypto";
import {
  LifecycleActionSchema,
  LifecycleOperationIdSchema,
  LifecycleReportStatusSchema,
  LifecycleSourceKindSchema,
  LifecycleTerminalReportStatusSchema,
  type LifecycleAction,
  type LifecycleDrainActiveJob,
  type LifecycleReportStatus,
  type LifecycleSourceKind,
  type LifecycleTerminalReportStatus,
  type PendingLifecycleReportRecord,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError } from "./types.js";

export class LifecycleReportService {
  constructor(
    private readonly ctx: OrchestratorContext
  ) {}

  public createPendingLifecycleReport(params: {
    id?: string;
    action: LifecycleAction;
    profile: string;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    originSessionId?: string | null;
    originBotId?: string | null;
    status?: LifecycleReportStatus;
    summaryMd?: string | null;
    logPath?: string | null;
    createdAt?: number;
    completedAt?: number | null;
  }): PendingLifecycleReportRecord {
    const id = params.id ? LifecycleOperationIdSchema.parse(params.id.trim()) : `lcr_${randomUUID()}`;
    const action = LifecycleActionSchema.parse(params.action);
    const sourceKind = LifecycleSourceKindSchema.parse(params.sourceKind);
    const status = LifecycleReportStatusSchema.parse(params.status ?? "pending");
    const profile = params.profile.trim();
    const fromVersion = params.fromVersion.trim();
    const targetRef = params.targetRef.trim();
    if (!profile) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "profile is required");
    }
    if (!fromVersion) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "fromVersion is required");
    }
    if (!targetRef) {
      throw new GuardrailError("INVALID_LIFECYCLE_REPORT", "targetRef is required");
    }
    const createdAt = params.createdAt ?? Date.now();
    const originSessionId = params.originSessionId?.trim() || null;
    const originBotId = params.originBotId?.trim() || null;
    const summaryMd = params.summaryMd ?? null;
    const logPath = params.logPath?.trim() || null;
    const completedAt = params.completedAt ?? null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO pending_lifecycle_reports (
          id, action, profile, source_kind, from_version, target_ref,
          origin_session_id, origin_bot_id, status, summary_md, log_path,
          created_at, completed_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        action,
        profile,
        sourceKind,
        fromVersion,
        targetRef,
        originSessionId,
        originBotId,
        status,
        summaryMd,
        logPath,
        createdAt,
        completedAt,
      );

    return this.getPendingLifecycleReport(id)!;
  }

  public upsertPendingLifecycleReport(params: {
    id: string;
    action: LifecycleAction;
    profile: string;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    originSessionId?: string | null;
    originBotId?: string | null;
    status: LifecycleReportStatus;
    summaryMd?: string | null;
    logPath?: string | null;
    createdAt?: number;
    completedAt?: number | null;
  }): PendingLifecycleReportRecord {
    const id = LifecycleOperationIdSchema.parse(params.id.trim());
    const action = LifecycleActionSchema.parse(params.action);
    const sourceKind = LifecycleSourceKindSchema.parse(params.sourceKind);
    const status = LifecycleReportStatusSchema.parse(params.status);
    const createdAt = params.createdAt ?? Date.now();
    const originSessionId = params.originSessionId?.trim() || null;
    const originBotId = params.originBotId?.trim() || null;
    const summaryMd = params.summaryMd ?? null;
    const logPath = params.logPath?.trim() || null;
    const completedAt = params.completedAt ?? null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO pending_lifecycle_reports (
          id, action, profile, source_kind, from_version, target_ref,
          origin_session_id, origin_bot_id, status, summary_md, log_path,
          created_at, completed_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          summary_md = COALESCE(excluded.summary_md, pending_lifecycle_reports.summary_md),
          log_path = COALESCE(excluded.log_path, pending_lifecycle_reports.log_path),
          completed_at = COALESCE(excluded.completed_at, pending_lifecycle_reports.completed_at),
          origin_session_id = COALESCE(pending_lifecycle_reports.origin_session_id, excluded.origin_session_id),
          origin_bot_id = COALESCE(pending_lifecycle_reports.origin_bot_id, excluded.origin_bot_id)`,
      )
      .run(
        id,
        action,
        params.profile.trim(),
        sourceKind,
        params.fromVersion.trim(),
        params.targetRef.trim(),
        originSessionId,
        originBotId,
        status,
        summaryMd,
        logPath,
        createdAt,
        completedAt,
      );

    return this.getPendingLifecycleReport(id)!;
  }

  public getPendingLifecycleReport(id: string): PendingLifecycleReportRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM pending_lifecycle_reports WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapLifecycleReportRow(row) : null;
  }

  public listPendingLifecycleReports(
    opts: {
      profile?: string;
      status?: LifecycleReportStatus | LifecycleReportStatus[];
      unconsumedOnly?: boolean;
      limit?: number;
    } = {},
  ): PendingLifecycleReportRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (opts.profile?.trim()) {
      conditions.push("profile = ?");
      args.push(opts.profile.trim());
    }
    if (opts.status !== undefined) {
      const statuses = Array.isArray(opts.status) ? opts.status : [opts.status];
      const valid = statuses.map((s) => LifecycleReportStatusSchema.parse(s));
      if (valid.length > 0) {
        conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
        args.push(...valid);
      }
    }
    if (opts.unconsumedOnly) {
      conditions.push("consumed_at IS NULL");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
    args.push(limit);

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM pending_lifecycle_reports ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLifecycleReportRow(r));
  }

  public listUnconsumedLifecycleReports(limit = 50): PendingLifecycleReportRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM pending_lifecycle_reports
         WHERE consumed_at IS NULL
           AND status IN ('pending', 'succeeded', 'rolled_back', 'failed')
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(bounded) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLifecycleReportRow(r));
  }

  public hasUnconsumedLifecycleReportForSession(sessionId: string): boolean {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 AS ok FROM pending_lifecycle_reports
         WHERE consumed_at IS NULL
           AND origin_session_id = ?
           AND status IN ('pending', 'succeeded', 'rolled_back', 'failed')
         LIMIT 1`,
      )
      .get(sessionId) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  public updatePendingLifecycleReport(
    id: string,
    patch: {
      status?: LifecycleReportStatus;
      summaryMd?: string | null;
      logPath?: string | null;
      completedAt?: number | null;
    },
  ): PendingLifecycleReportRecord | null {
    const existing = this.getPendingLifecycleReport(id);
    if (!existing) return null;
    const nextStatus =
      patch.status !== undefined ? LifecycleReportStatusSchema.parse(patch.status) : existing.status;
    const nextSummary = patch.summaryMd !== undefined ? patch.summaryMd : existing.summaryMd;
    const nextLogPath = patch.logPath !== undefined ? patch.logPath : existing.logPath;
    const nextCompletedAt =
      patch.completedAt !== undefined
        ? patch.completedAt
        : existing.completedAt ??
          (nextStatus === "succeeded" || nextStatus === "rolled_back" || nextStatus === "failed"
            ? Date.now()
            : null);

    this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_lifecycle_reports
         SET status = ?, summary_md = ?, log_path = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(nextStatus, nextSummary, nextLogPath, nextCompletedAt, id);

    return this.getPendingLifecycleReport(id);
  }

  /**
   * Atomically claims an unconsumed terminal lifecycle report (optionally reconciling an in-flight
   * `pending` row to a terminal status in the same transaction) by setting `consumed_at = now`
   * BEFORE dispatching the post-restart resume turn, guaranteeing exact-once delivery.
   */
  public claimLifecycleReportForConsumption(
    id: string,
    opts: {
      now?: number;
      reconcileStatus?: LifecycleTerminalReportStatus;
      summaryMd?: string | null;
      logPath?: string | null;
      completedAt?: number | null;
    } = {},
  ): PendingLifecycleReportRecord | null {
    const now = opts.now ?? Date.now();
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getPendingLifecycleReport(id);
      if (!existing || existing.consumedAt !== null) {
        return null;
      }

      if (existing.status === "pending") {
        if (!opts.reconcileStatus) {
          return null;
        }
        const terminal = LifecycleTerminalReportStatusSchema.parse(opts.reconcileStatus);
        const summary = opts.summaryMd !== undefined ? opts.summaryMd : existing.summaryMd;
        const logPath = opts.logPath !== undefined ? opts.logPath : existing.logPath;
        const completedAt = opts.completedAt ?? existing.completedAt ?? now;
        const reconcileInfo = this.ctx.coreDb.db
          .prepare(
            `UPDATE pending_lifecycle_reports
             SET status = ?, summary_md = ?, log_path = ?, completed_at = ?, consumed_at = ?
             WHERE id = ? AND status = 'pending' AND consumed_at IS NULL`,
          )
          .run(terminal, summary, logPath, completedAt, now, id);
        if (Number(reconcileInfo.changes) !== 1) {
          return null;
        }
        return this.getPendingLifecycleReport(id);
      }

      if (
        existing.status !== "succeeded" &&
        existing.status !== "rolled_back" &&
        existing.status !== "failed"
      ) {
        return null;
      }

      const nextSummary = opts.summaryMd !== undefined ? opts.summaryMd : existing.summaryMd;
      const nextLogPath = opts.logPath !== undefined ? opts.logPath : existing.logPath;
      const claimInfo = this.ctx.coreDb.db
        .prepare(
          `UPDATE pending_lifecycle_reports
           SET summary_md = ?, log_path = ?, consumed_at = ?
           WHERE id = ?
             AND consumed_at IS NULL
             AND status IN ('succeeded', 'rolled_back', 'failed')`,
        )
        .run(nextSummary, nextLogPath, now, id);
      if (Number(claimInfo.changes) !== 1) {
        return null;
      }
      return this.getPendingLifecycleReport(id);
    });
  }

  /**
   * Lists actually in-flight jobs that would be disrupted by a Hub/Node restart:
   * - `jobs.state IN ('running', 'waiting_approval', 'stalled', 'checkpointing')`
   * - plus any session currently in `status = 'checkpointing'` without an active job row above.
   * Explicitly EXCLUDES `jobs.state = 'queued'` (turns not yet dispatched to a node; safely
   * preserved in SQLite `outbox_effects.status = 'pending'` across restarts).
   */
  public listInflightDrainJobs(excludeSessionId?: string): LifecycleDrainActiveJob[] {
    const excluded = excludeSessionId?.trim() || null;
    const jobRows = this.ctx.coreDb.db
      .prepare(
        `SELECT j.id AS job_id,
                j.run_id,
                j.session_id,
                s.bot_id,
                j.node_id,
                j.state,
                s.title AS session_title
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         WHERE j.state IN ('running', 'waiting_approval', 'stalled', 'checkpointing')
         ORDER BY j.created_at ASC`,
      )
      .all() as Array<{
      job_id: string;
      run_id: string;
      session_id: string;
      bot_id: string;
      node_id: string;
      state: string;
      session_title: string | null;
    }>;

    const out: LifecycleDrainActiveJob[] = [];
    const seenSessions = new Set<string>();
    for (const r of jobRows) {
      if (excluded && r.session_id === excluded) continue;
      seenSessions.add(r.session_id);
      out.push({
        jobId: r.job_id,
        runId: r.run_id,
        sessionId: r.session_id,
        botId: r.bot_id,
        nodeId: r.node_id,
        state: r.state,
        sessionTitle: r.session_title ?? null,
      });
    }

    const checkpointRows = this.ctx.coreDb.db
      .prepare(
        `SELECT s.id AS session_id,
                s.bot_id,
                s.node_id,
                s.title AS session_title
         FROM sessions s
         WHERE s.status = 'checkpointing'
         ORDER BY s.updated_at ASC`,
      )
      .all() as Array<{
      session_id: string;
      bot_id: string;
      node_id: string;
      session_title: string | null;
    }>;

    for (const r of checkpointRows) {
      if (excluded && r.session_id === excluded) continue;
      if (seenSessions.has(r.session_id)) continue;
      seenSessions.add(r.session_id);
      out.push({
        jobId: `checkpoint:${r.session_id}`,
        runId: `checkpoint:${r.session_id}`,
        sessionId: r.session_id,
        botId: r.bot_id,
        nodeId: r.node_id,
        state: "checkpointing",
        sessionTitle: r.session_title ?? null,
      });
    }

    return out;
  }

  public countQueuedTurnJobs(): number {
    const row = this.ctx.coreDb.db
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE state = 'queued'")
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private mapLifecycleReportRow(row: Record<string, unknown>): PendingLifecycleReportRecord {
    return {
      id: String(row.id),
      action: String(row.action) as LifecycleAction,
      profile: String(row.profile),
      sourceKind: String(row.source_kind) as LifecycleSourceKind,
      fromVersion: String(row.from_version),
      targetRef: String(row.target_ref),
      originSessionId: (row.origin_session_id as string | null) ?? null,
      originBotId: (row.origin_bot_id as string | null) ?? null,
      status: String(row.status) as LifecycleReportStatus,
      summaryMd: (row.summary_md as string | null) ?? null,
      logPath: (row.log_path as string | null) ?? null,
      createdAt: Number(row.created_at),
      completedAt:
        row.completed_at !== null && row.completed_at !== undefined
          ? Number(row.completed_at)
          : null,
      consumedAt:
        row.consumed_at !== null && row.consumed_at !== undefined
          ? Number(row.consumed_at)
          : null,
    };
  }
}
