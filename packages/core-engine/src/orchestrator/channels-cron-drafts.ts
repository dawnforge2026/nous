import { randomUUID } from "node:crypto";
import {
  CronScheduleModeSchema,
  SkillDraftQualityReportSchema,
  WAKEUP_CANCELLED_EVENT_KIND,
  type CronJob,
  type CronScheduleMode,
  type OutboundResponse,
  type SkillDraft,
  type SkillDraftKind,
  type SkillDraftMode,
  type SkillDraftQualityReport,
  type SkillDraftSourceKind,
  type SkillDraftStatus,
  type WakeupCancelledEventPayload,
} from "@nous/protocol";
import { validateCronExpression, validateCronTimezone } from "../cron.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { sha256Json } from "./helpers.js";
import {
  GuardrailError,
  MAX_PENDING_WAKEUPS_PER_SESSION,
  type ChannelBindingRecord,
} from "./types.js";

export interface CancelOneShotWakeupScope {
  sessionId?: string;
  botId?: string;
  reason?: string;
  now?: number;
}

export interface CancelOneShotWakeupResult {
  cancelled: boolean;
  alreadyFired?: boolean;
  job: CronJob;
  crossSessionNotified: boolean;
  noticeEvent?: DurableEventBroadcast;
}

export class ChannelCronDraftService {
  constructor(
    private readonly ctx: OrchestratorContext
  ) {}

  /**
   * Atomically claims `(channelId, idempotencyKey)` in `mutation_receipts`.
   * Returns `true` if already delivered (duplicate), `false` on first delivery.
   */
  public claimChannelIdempotency(channelId: string, idempotencyKey: string): boolean {
    const callerId = `channel_ingress:${channelId}`;
    const now = Date.now();
    return this.ctx.coreDb.transaction(() => {
      const existing = this.ctx.coreDb.db
        .prepare("SELECT 1 FROM mutation_receipts WHERE caller_id = ? AND request_id = ?")
        .get(callerId, idempotencyKey);
      if (existing) return true;
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO mutation_receipts (caller_id, request_id, method, payload_hash, state, receipt_json, created_at)
           VALUES (?, ?, 'channel.inbound', ?, 'completed', '{}', ?)`,
        )
        .run(callerId, idempotencyKey, sha256Json({ channelId, idempotencyKey }), now);
      return false;
    });
  }

  public getChannelBinding(channelId: string, externalKey: string): ChannelBindingRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE channel_id = ? AND external_key = ?")
      .get(channelId, externalKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    };
  }

  public upsertChannelBinding(
    channelId: string,
    externalKey: string,
    sessionId: string,
    meta: Record<string, unknown> = {},
  ): ChannelBindingRecord {
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO channel_bindings (channel_id, external_key, session_id, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, external_key) DO UPDATE SET
           session_id = excluded.session_id,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(channelId, externalKey, sessionId, JSON.stringify(meta), now);
    return { channelId, externalKey, sessionId, meta, updatedAt: now };
  }

  public listChannelBindingsBySession(sessionId: string): ChannelBindingRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE session_id = ? ORDER BY updated_at DESC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  public listChannelBindingsByChannel(channelId: string): ChannelBindingRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM channel_bindings WHERE channel_id = ? ORDER BY updated_at DESC")
      .all(channelId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  public listAllChannelBindings(): ChannelBindingRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM channel_bindings ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      externalKey: String(row.external_key),
      sessionId: String(row.session_id),
      meta: JSON.parse(String(row.meta_json)),
      updatedAt: Number(row.updated_at),
    }));
  }

  public deleteChannelBinding(channelId: string, externalKey: string): boolean {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM channel_bindings WHERE channel_id = ? AND external_key = ?")
      .run(channelId, externalKey);
    return Number(info.changes) > 0;
  }

  public enqueueChannelOutbound(
    sessionId: string,
    channelId: string,
    generation: number,
    response: OutboundResponse,
  ): string {
    const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
         VALUES (?, 'channel', ?, ?, 'channel.send', ?, ?, 'pending', ?, ?)`,
      )
      .run(effId, sessionId, generation, channelId, JSON.stringify(response), now, now);
    this.ctx.notifyOutboxEnqueued("channel");
    return effId;
  }

  public createSkillDraft(params: {
    id?: string;
    kind: SkillDraftKind;
    sourceSession: string;
    title: string;
    contentMd: string;
    sourceKind?: SkillDraftSourceKind;
    anomalyId?: string | null;
    draftMode?: SkillDraftMode;
    targetSkillName?: string | null;
    qualityReport?: SkillDraftQualityReport | null;
  }): SkillDraft {
    const id = params.id ?? `draft_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const now = Date.now();
    const sourceKind: SkillDraftSourceKind = params.sourceKind ?? "manual";
    const anomalyId = params.anomalyId?.trim() || null;
    const draftMode: SkillDraftMode = params.draftMode === "patch" ? "patch" : "new";
    const targetSkillName = params.targetSkillName?.trim() || null;
    const qualityReport = params.qualityReport
      ? SkillDraftQualityReportSchema.parse(params.qualityReport)
      : null;
    const qualityReportJson = qualityReport ? JSON.stringify(qualityReport) : null;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO skill_drafts (
          id, kind, source_session, title, content_md, status, source_kind, anomaly_id,
          draft_mode, target_skill_name, quality_report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.kind,
        params.sourceSession,
        params.title,
        params.contentMd,
        sourceKind,
        anomalyId,
        draftMode,
        targetSkillName,
        qualityReportJson,
        now,
      );
    return {
      id,
      kind: params.kind,
      sourceSession: params.sourceSession,
      title: params.title,
      contentMd: params.contentMd,
      status: "proposed",
      sourceKind,
      anomalyId,
      draftMode,
      targetSkillName,
      qualityReport,
      createdAt: now,
      reviewedAt: null,
    };
  }

  public getSkillDraft(id: string): SkillDraft | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM skill_drafts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSkillDraftRow(row) : null;
  }

  public listSkillDrafts(status?: SkillDraftStatus): SkillDraft[] {
    const rows = status
      ? (this.ctx.coreDb.db
          .prepare("SELECT * FROM skill_drafts WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Array<Record<string, unknown>>)
      : (this.ctx.coreDb.db
          .prepare("SELECT * FROM skill_drafts ORDER BY created_at DESC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSkillDraftRow(r));
  }

  public updateSkillDraftStatus(id: string, status: SkillDraftStatus): SkillDraft | null {
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare("UPDATE skill_drafts SET status = ?, reviewed_at = ? WHERE id = ?")
      .run(status, now, id);
    return this.getSkillDraft(id);
  }

  private mapSkillDraftRow(row: Record<string, unknown>): SkillDraft {
    const rawSourceKind = row.source_kind;
    const sourceKind: SkillDraftSourceKind =
      rawSourceKind === "explicit_friction" ||
      rawSourceKind === "trajectory_distill" ||
      rawSourceKind === "memory_promote" ||
      rawSourceKind === "sleep_reflection"
        ? rawSourceKind
        : "manual";
    const draftMode: SkillDraftMode = row.draft_mode === "patch" ? "patch" : "new";
    const targetSkillName =
      typeof row.target_skill_name === "string" && row.target_skill_name.trim().length > 0
        ? row.target_skill_name.trim()
        : null;
    let qualityReport: SkillDraftQualityReport | null = null;
    if (typeof row.quality_report_json === "string" && row.quality_report_json.trim().length > 0) {
      try {
        const parsed = SkillDraftQualityReportSchema.safeParse(JSON.parse(row.quality_report_json));
        if (parsed.success) {
          qualityReport = parsed.data;
        }
      } catch {
        qualityReport = null;
      }
    }
    return {
      id: String(row.id),
      kind: row.kind as SkillDraftKind,
      sourceSession: String(row.source_session),
      title: String(row.title),
      contentMd: String(row.content_md),
      status: row.status as SkillDraftStatus,
      sourceKind,
      anomalyId:
        typeof row.anomaly_id === "string" && row.anomaly_id.trim().length > 0
          ? row.anomaly_id
          : null,
      draftMode,
      targetSkillName,
      qualityReport,
      createdAt: Number(row.created_at),
      reviewedAt: (row.reviewed_at as number | null) ?? null,
    };
  }

  private sanitizeCancelReason(rawReason?: string): string | null {
    if (typeof rawReason !== "string") return null;
    const trimmed = rawReason.trim();
    if (!trimmed) return null;
    const redacted = this.ctx.options.redactSecrets
      ? this.ctx.options.redactSecrets(trimmed).trim()
      : trimmed;
    if (!redacted) return null;
    return redacted.slice(0, 1000);
  }

  private mapCronJobRow(r: Record<string, unknown>): CronJob {
    const scheduleMode: CronScheduleMode = r.schedule_mode === "once" ? "once" : "recurring";
    return {
      id: String(r.id),
      name: String(r.name),
      scheduleMode,
      cronExpr: String(r.cron_expression ?? ""),
      timezone: (r.timezone as string | null) ?? undefined,
      runAt: r.run_at !== null && r.run_at !== undefined ? Number(r.run_at) : null,
      autoDelete: Number(r.auto_delete ?? 0) === 1,
      firedAt: r.fired_at !== null && r.fired_at !== undefined ? Number(r.fired_at) : null,
      cancelledAt:
        r.cancelled_at !== null && r.cancelled_at !== undefined ? Number(r.cancelled_at) : null,
      cancelledBySessionId:
        typeof r.cancelled_by_session_id === "string" && r.cancelled_by_session_id.trim().length > 0
          ? r.cancelled_by_session_id
          : null,
      cancelReason:
        typeof r.cancel_reason === "string" && r.cancel_reason.length > 0
          ? r.cancel_reason
          : null,
      kind: r.kind as CronJob["kind"],
      botId: (r.bot_id as string | null) ?? undefined,
      sessionId: (r.session_id as string | null) ?? undefined,
      cwd: (r.cwd as string | null) ?? undefined,
      prompt: (r.prompt as string | null) ?? undefined,
      enabled: Number(r.enabled) === 1,
      lastRunAt: (r.last_run_at as number | null) ?? null,
      createdAt: Number(r.created_at),
    };
  }

  public countPendingOneShotWakeups(filter: { sessionId?: string; botId?: string }): number {
    const conditions: string[] = ["schedule_mode = 'once'", "enabled = 1", "fired_at IS NULL"];
    const args: Array<string | number> = [];
    if (filter.sessionId) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter.botId) {
      conditions.push("bot_id = ?");
      args.push(filter.botId);
    }
    const row = this.ctx.coreDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM cron_jobs WHERE ${conditions.join(" AND ")}`)
      .get(...args) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  public createCronJob(params: {
    id?: string;
    name: string;
    scheduleMode?: CronScheduleMode;
    mode?: CronScheduleMode;
    cronExpr?: string;
    timezone?: string;
    runAt?: number | null;
    autoDelete?: boolean;
    kind?: CronJob["kind"];
    botId?: string;
    sessionId?: string;
    cwd?: string;
    prompt?: string;
    enabled?: boolean;
  }): CronJob {
    const rawMode = params.scheduleMode ?? params.mode ?? "recurring";
    const parsedMode = CronScheduleModeSchema.safeParse(rawMode);
    if (!parsedMode.success) {
      throw new GuardrailError("INVALID_SCHEDULE_MODE", `Invalid schedule mode: "${String(rawMode)}"`);
    }
    const scheduleMode = parsedMode.data;
    const now = Date.now();
    const kind: CronJob["kind"] = params.kind ?? (scheduleMode === "once" ? "turn" : "turn");

    let normalizedCronExpr = (params.cronExpr ?? "").trim();
    let normalizedTimezone: string | undefined;
    let normalizedRunAt: number | null = null;

    if (scheduleMode === "recurring") {
      if (!normalizedCronExpr) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          "Recurring cron jobs require a valid 5-field cronExpr",
        );
      }
      try {
        validateCronExpression(normalizedCronExpr);
      } catch (err) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          err instanceof Error ? err.message : String(err),
        );
      }
      if (params.timezone !== undefined && params.timezone.trim()) {
        try {
          normalizedTimezone = validateCronTimezone(params.timezone);
        } catch (err) {
          throw new GuardrailError(
            "INVALID_TIMEZONE",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    } else {
      // One-shot delayed wakeup: requires future runAt; cronExpr may be empty or "@once"
      if (
        typeof params.runAt !== "number" ||
        !Number.isFinite(params.runAt) ||
        Math.trunc(params.runAt) <= now
      ) {
        throw new GuardrailError(
          "INVALID_RUN_AT",
          `One-shot wakeup requires a future runAt epoch timestamp (> ${now})`,
        );
      }
      normalizedRunAt = Math.trunc(params.runAt);
      if (normalizedCronExpr && normalizedCronExpr !== "@once") {
        // Ignore arbitrary cron expression or normalize sentinel cleanly
        normalizedCronExpr = "@once";
      }
      if (params.sessionId) {
        const activeCount = this.countPendingOneShotWakeups({ sessionId: params.sessionId });
        if (activeCount >= MAX_PENDING_WAKEUPS_PER_SESSION) {
          throw new GuardrailError(
            "WAKEUP_LIMIT_EXCEEDED",
            `Session ${params.sessionId} reached maximum pending one-shot wakeups (${MAX_PENDING_WAKEUPS_PER_SESSION})`,
          );
        }
      }
    }

    const id =
      params.id ??
      `${scheduleMode === "once" ? "wkp" : "cron"}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const enabled = params.enabled ?? true;
    const autoDelete = Boolean(params.autoDelete);

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO cron_jobs (
           id, name, schedule_mode, cron_expression, timezone, run_at, auto_delete, fired_at,
           kind, bot_id, session_id, cwd, prompt, enabled, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.name,
        scheduleMode,
        normalizedCronExpr,
        normalizedTimezone ?? null,
        normalizedRunAt,
        autoDelete ? 1 : 0,
        kind,
        params.botId ?? null,
        params.sessionId ?? null,
        params.cwd ?? null,
        params.prompt ?? null,
        enabled ? 1 : 0,
        now,
      );
    return this.getCronJob(id)!;
  }

  public getCronJob(id: string): CronJob | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM cron_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCronJobRow(row) : null;
  }

  public updateCronJob(
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      cronExpr?: string;
      timezone?: string | null;
      runAt?: number | null;
      autoDelete?: boolean;
      prompt?: string | null;
      cwd?: string | null;
      botId?: string | null;
      sessionId?: string | null;
    },
  ): CronJob | null {
    const existing = this.getCronJob(id);
    if (!existing) return null;

    let nextCronExpr = existing.cronExpr;
    if (patch.cronExpr !== undefined && existing.scheduleMode === "recurring") {
      try {
        validateCronExpression(patch.cronExpr);
      } catch (err) {
        throw new GuardrailError(
          "INVALID_CRON_EXPRESSION",
          err instanceof Error ? err.message : String(err),
        );
      }
      nextCronExpr = patch.cronExpr.trim();
    }

    let nextRunAt: number | null = existing.runAt ?? null;
    if (patch.runAt !== undefined && existing.scheduleMode === "once") {
      if (
        typeof patch.runAt !== "number" ||
        !Number.isFinite(patch.runAt) ||
        Math.trunc(patch.runAt) <= Date.now()
      ) {
        throw new GuardrailError("INVALID_RUN_AT", "One-shot wakeup runAt must be a future epoch timestamp");
      }
      nextRunAt = Math.trunc(patch.runAt);
    }

    let nextTimezone: string | null = existing.timezone ?? null;
    if (patch.timezone !== undefined) {
      if (patch.timezone === null || patch.timezone.trim() === "") {
        nextTimezone = null;
      } else {
        try {
          nextTimezone = validateCronTimezone(patch.timezone);
        } catch (err) {
          throw new GuardrailError(
            "INVALID_TIMEZONE",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextAutoDelete = patch.autoDelete !== undefined ? patch.autoDelete : existing.autoDelete;
    const nextPrompt = patch.prompt !== undefined ? patch.prompt : (existing.prompt ?? null);
    const nextCwd = patch.cwd !== undefined ? patch.cwd : (existing.cwd ?? null);
    const nextBotId = patch.botId !== undefined ? patch.botId : (existing.botId ?? null);
    const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : (existing.sessionId ?? null);

    const clearCancelAudit = patch.enabled === true && existing.scheduleMode === "once";

    this.ctx.coreDb.db
      .prepare(
        `UPDATE cron_jobs SET
           name = ?,
           cron_expression = ?,
           timezone = ?,
           run_at = ?,
           auto_delete = ?,
           bot_id = ?,
           session_id = ?,
           cwd = ?,
           prompt = ?,
           enabled = ?${
             clearCancelAudit
               ? ", cancelled_at = NULL, cancelled_by_session_id = NULL, cancel_reason = NULL"
               : ""
           }
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextCronExpr,
        nextTimezone,
        nextRunAt,
        nextAutoDelete ? 1 : 0,
        nextBotId,
        nextSessionId,
        nextCwd,
        nextPrompt,
        nextEnabled ? 1 : 0,
        id,
      );

    return this.getCronJob(id);
  }

  public listCronJobs(filter?: {
    scheduleMode?: CronScheduleMode;
    sessionId?: string;
    sessionIds?: readonly string[];
    botId?: string;
    activeOnly?: boolean;
    excludeFiredOnce?: boolean;
  }): CronJob[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.scheduleMode) {
      conditions.push("schedule_mode = ?");
      args.push(filter.scheduleMode);
    }
    const cleanSessionIds = filter?.sessionIds
      ? [...new Set(filter.sessionIds.map((s) => s.trim()).filter(Boolean))]
      : [];
    if (cleanSessionIds.length > 0) {
      conditions.push(`session_id IN (${cleanSessionIds.map(() => "?").join(", ")})`);
      args.push(...cleanSessionIds);
    } else if (filter?.sessionId) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.botId) {
      conditions.push("bot_id = ?");
      args.push(filter.botId);
    }
    if (filter?.activeOnly) {
      conditions.push("enabled = 1");
      conditions.push("fired_at IS NULL");
    } else if (filter?.excludeFiredOnce) {
      conditions.push("NOT (schedule_mode = 'once' AND (fired_at IS NOT NULL OR enabled = 0))");
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM cron_jobs ${whereClause} ORDER BY created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCronJobRow(r));
  }

  /**
   * Atomically claims a pending `schedule_mode = 'once'` job when manually triggered early
   * ("trigger now") so a subsequent scheduler tick can NEVER double-fire it.
   */
  public claimManualOneShotCronJob(
    id: string,
    now = Date.now(),
  ): { claimed: boolean; deleted: boolean; job: CronJob | null } {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getCronJob(id);
      if (!existing || existing.scheduleMode !== "once") {
        return { claimed: false, deleted: false, job: existing };
      }
      if (!existing.enabled || (existing.firedAt !== null && existing.firedAt !== undefined)) {
        return { claimed: false, deleted: false, job: existing };
      }
      if (existing.autoDelete) {
        const info = this.ctx.coreDb.db
          .prepare(
            `DELETE FROM cron_jobs
             WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
          )
          .run(id);
        return { claimed: Number(info.changes) > 0, deleted: Number(info.changes) > 0, job: null };
      }
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 0, fired_at = ?, last_run_at = ?
           WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
        )
        .run(now, now, id);
      return {
        claimed: Number(info.changes) > 0,
        deleted: false,
        job: this.getCronJob(id),
      };
    });
  }

  /**
   * Cancels (disables) all pending unfired one-shot wakeups bound to the specified session IDs.
   * Used by archive leak-guard when the user opts to cancel pending wakeups on archive.
   */
  public cancelPendingWakeupsForSessions(
    sessionIds: readonly string[],
    opts?: { reason?: string; cancelledBySessionId?: string | null; now?: number },
  ): number {
    const clean = [...new Set(sessionIds.map((s) => s.trim()).filter(Boolean))];
    if (clean.length === 0) return 0;
    const now =
      typeof opts?.now === "number" && Number.isFinite(opts.now) && opts.now > 0
        ? Math.trunc(opts.now)
        : Date.now();
    const cancelReason = this.sanitizeCancelReason(opts?.reason) ?? "session_archived";
    const cancelledBySessionId =
      typeof opts?.cancelledBySessionId === "string" && opts.cancelledBySessionId.trim().length > 0
        ? opts.cancelledBySessionId.trim()
        : null;
    const placeholders = clean.map(() => "?").join(", ");
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE cron_jobs
         SET enabled = 0,
             cancelled_at = ?,
             cancelled_by_session_id = ?,
             cancel_reason = ?
         WHERE schedule_mode = 'once'
           AND enabled = 1
           AND fired_at IS NULL
           AND session_id IN (${placeholders})`,
      )
      .run(now, cancelledBySessionId, cancelReason, ...clean);
    return Number(info.changes);
  }

  /**
   * Atomically claims a due `schedule_mode = 'once'` job before turn dispatch so concurrent
   * ticks or restarts can NEVER double-fire a one-shot wakeup.
   */
  public claimOneShotCronJob(id: string, now = Date.now()): boolean {
    return this.ctx.coreDb.transaction(() => {
      const row = this.ctx.coreDb.db
        .prepare(
          `SELECT auto_delete FROM cron_jobs
           WHERE id = ?
             AND schedule_mode = 'once'
             AND enabled = 1
             AND fired_at IS NULL
             AND run_at IS NOT NULL
             AND run_at <= ?`,
        )
        .get(id, now) as { auto_delete: number } | undefined;
      if (!row) return false;
      if (Number(row.auto_delete) === 1) {
        const info = this.ctx.coreDb.db
          .prepare(
            `DELETE FROM cron_jobs
             WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
          )
          .run(id);
        return Number(info.changes) > 0;
      }
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 0, fired_at = ?, last_run_at = ?
           WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
        )
        .run(now, now, id);
      return Number(info.changes) > 0;
    });
  }

  /**
   * Reschedules a still-pending unfired one-shot wakeup (`enabled = 1 AND fired_at IS NULL`)
   * without touching already-fired or cancelled jobs.
   */
  public reschedulePendingOneShotWakeup(
    id: string,
    nextRunAt: number,
    opts?: { sessionId?: string },
  ): CronJob | null {
    return this.ctx.coreDb.transaction(() => {
      const targetRunAt = Math.trunc(nextRunAt);
      const info =
        opts?.sessionId !== undefined
          ? this.ctx.coreDb.db
              .prepare(
                `UPDATE cron_jobs
                 SET run_at = ?, session_id = ?
                 WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
              )
              .run(targetRunAt, opts.sessionId, id)
          : this.ctx.coreDb.db
              .prepare(
                `UPDATE cron_jobs
                 SET run_at = ?
                 WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
              )
              .run(targetRunAt, id);
      if (Number(info.changes) === 0) return null;
      return this.getCronJob(id);
    });
  }

  /**
   * Restores a claimed `schedule_mode = 'once'` wakeup after a transient dispatch failure
   * (handling both `auto_delete = 1` deleted rows and `auto_delete = 0` updated rows).
   */
  public restoreClaimedOneShotWakeup(job: CronJob, nextRunAt: number): CronJob | null {
    if (job.scheduleMode !== "once") return null;
    const targetRunAt = Math.trunc(nextRunAt);
    return this.ctx.coreDb.transaction(() => {
      const updated = this.ctx.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 1, fired_at = NULL, run_at = ?
           WHERE id = ? AND schedule_mode = 'once'`,
        )
        .run(targetRunAt, job.id);
      if (Number(updated.changes) === 0) {
        this.ctx.coreDb.db
          .prepare(
            `INSERT OR IGNORE INTO cron_jobs (
               id, name, schedule_mode, cron_expression, timezone, run_at, auto_delete, fired_at,
               kind, bot_id, session_id, cwd, prompt, enabled, last_run_at, created_at
             ) VALUES (?, ?, 'once', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            job.id,
            job.name,
            job.cronExpr,
            job.timezone ?? null,
            targetRunAt,
            job.autoDelete ? 1 : 0,
            job.kind,
            job.botId ?? null,
            job.sessionId ?? null,
            job.cwd ?? null,
            job.prompt ?? null,
            job.lastRunAt ?? null,
            job.createdAt ?? Date.now(),
          );
      }
      return this.getCronJob(job.id);
    });
  }

  /**
   * Safely defers a one-shot wakeup (even if already claimed or auto-deleted right before execution
   * hit a busy session) by setting `enabled = 1, fired_at = NULL, run_at = nextRunAt`.
   */
  public deferOneShotCronJob(
    job: CronJob,
    nextRunAt: number,
    opts?: { sessionId?: string },
  ): CronJob {
    return this.ctx.coreDb.transaction(() => {
      const targetRunAt = Math.trunc(nextRunAt);
      const targetSessionId =
        opts?.sessionId !== undefined ? opts.sessionId : (job.sessionId ?? null);
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 1, fired_at = NULL, run_at = ?, session_id = ?
           WHERE id = ? AND schedule_mode = 'once'`,
        )
        .run(targetRunAt, targetSessionId, job.id);
      if (Number(info.changes) === 0) {
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO cron_jobs (
               id, name, schedule_mode, cron_expression, timezone, run_at, auto_delete, fired_at,
               kind, bot_id, session_id, cwd, prompt, enabled, last_run_at, created_at
             )
             VALUES (?, ?, 'once', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            job.id,
            job.name,
            job.cronExpr ?? "",
            job.timezone ?? null,
            targetRunAt,
            job.autoDelete ? 1 : 0,
            job.kind,
            job.botId ?? null,
            targetSessionId,
            job.cwd ?? null,
            job.prompt ?? null,
            job.lastRunAt ?? null,
            job.createdAt,
          );
      }
      return this.getCronJob(job.id)!;
    });
  }

  public cancelOneShotWakeup(
    id: string,
    scope?: CancelOneShotWakeupScope,
  ): CancelOneShotWakeupResult {
    const outcome = this.ctx.coreDb.transaction((): CancelOneShotWakeupResult => {
      const existing = this.getCronJob(id);
      if (!existing || existing.scheduleMode !== "once") {
        throw new GuardrailError("WAKEUP_NOT_FOUND", `Unknown one-shot wakeup: "${id}"`);
      }
      const callerSessionId =
        typeof scope?.sessionId === "string" && scope.sessionId.trim().length > 0
          ? scope.sessionId.trim()
          : null;
      const callerBotId =
        typeof scope?.botId === "string" && scope.botId.trim().length > 0
          ? scope.botId.trim()
          : null;
      if (callerSessionId || callerBotId) {
        const sameSession = Boolean(callerSessionId && existing.sessionId === callerSessionId);
        const sameBot = Boolean(callerBotId && existing.botId === callerBotId);
        if (!sameSession && !sameBot) {
          throw new GuardrailError(
            "FORBIDDEN_WAKEUP_SCOPE",
            `One-shot wakeup "${id}" does not belong to the caller's session or bot`,
          );
        }
      }
      if (existing.firedAt !== null && existing.firedAt !== undefined) {
        return {
          cancelled: false,
          alreadyFired: true,
          job: existing,
          crossSessionNotified: false,
        };
      }
      if (!existing.enabled) {
        return {
          cancelled: false,
          job: existing,
          crossSessionNotified: false,
        };
      }

      const now =
        typeof scope?.now === "number" && Number.isFinite(scope.now) && scope.now > 0
          ? Math.trunc(scope.now)
          : Date.now();
      const sanitizedReason = this.sanitizeCancelReason(scope?.reason);

      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE cron_jobs
           SET enabled = 0,
               cancelled_at = ?,
               cancelled_by_session_id = ?,
               cancel_reason = ?
           WHERE id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
        )
        .run(now, callerSessionId, sanitizedReason, id);

      const updated = this.getCronJob(id)!;
      if (Number(info.changes) === 0) {
        return {
          cancelled: false,
          ...(updated.firedAt !== null && updated.firedAt !== undefined
            ? { alreadyFired: true }
            : {}),
          job: updated,
          crossSessionNotified: false,
        };
      }

      // Cross-session / external operator read-only timeline notice (zero LLM turn burn):
      // Emit ONLY when bound to a targetSessionId and cancelled by a different session or external operator.
      const targetSessionId = updated.sessionId?.trim() || null;
      let noticeEvent: DurableEventBroadcast | undefined;
      if (targetSessionId && callerSessionId !== targetSessionId) {
        const targetSess = this.ctx.coreDb.db
          .prepare("SELECT id, turn_count, generation FROM sessions WHERE id = ?")
          .get(targetSessionId) as
          | { id: string; turn_count: number; generation: number }
          | undefined;
        if (targetSess) {
          let cancelledBySessionTitle: string | null = null;
          if (callerSessionId) {
            const callerRow = this.ctx.coreDb.db
              .prepare("SELECT title FROM sessions WHERE id = ?")
              .get(callerSessionId) as { title: string | null } | undefined;
            const rawTitle = callerRow?.title?.trim() || "";
            if (rawTitle) {
              const safeTitle = this.ctx.options.redactSecrets
                ? this.ctx.options.redactSecrets(rawTitle).trim()
                : rawTitle;
              if (safeTitle) {
                cancelledBySessionTitle = safeTitle.slice(0, 200);
              }
            }
          }
          const payload: WakeupCancelledEventPayload = {
            wakeupId: updated.id,
            wakeupName: updated.name,
            cancelledAt: now,
            cancelledBySessionId: callerSessionId,
            ...(cancelledBySessionTitle ? { cancelledBySessionTitle } : {}),
            ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          };
          noticeEvent = this.ctx.appendEventInTx(
            targetSess.id,
            Number(targetSess.turn_count ?? 0),
            Number(targetSess.generation ?? 1),
            WAKEUP_CANCELLED_EVENT_KIND,
            payload,
            now,
          );
        }
      }

      return {
        cancelled: true,
        job: updated,
        crossSessionNotified: Boolean(noticeEvent),
        ...(noticeEvent ? { noticeEvent } : {}),
      };
    });

    if (outcome.noticeEvent) {
      this.ctx.eventBus.emitDurable(outcome.noticeEvent);
    }

    return outcome;
  }

  public setCronJobEnabled(id: string, enabled: boolean): boolean {
    const info = this.ctx.coreDb.db
      .prepare("UPDATE cron_jobs SET enabled = ? WHERE id = ?")
      .run(enabled ? 1 : 0, id);
    return Number(info.changes) > 0;
  }

  public markCronJobRan(id: string, now = Date.now()): void {
    this.ctx.coreDb.db.prepare("UPDATE cron_jobs SET last_run_at = ? WHERE id = ?").run(now, id);
  }

  public deleteCronJob(id: string): boolean {
    const info = this.ctx.coreDb.db.prepare("DELETE FROM cron_jobs WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }
}
