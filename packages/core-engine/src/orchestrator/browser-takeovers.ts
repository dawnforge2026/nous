import { randomUUID } from "node:crypto";
import {
  BrowserLaunchModeSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserSsoStatusSchema,
  BrowserTakeoverHandoffKindSchema,
  BrowserTakeoverOriginSchema,
  BrowserTakeoverStatusSchema,
  type BrowserLaunchMode,
  type BrowserProfileMeta,
  type BrowserProfileMetaUpsert,
  type BrowserSsoStatus,
  type BrowserTakeoverHandoffKind,
  type BrowserTakeoverRecord,
  type BrowserTakeoverStatus,
} from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  DEFAULT_BROWSER_TAKEOVER_TTL_MS,
  GuardrailError,
  type BrowserTakeoverListFilter,
  type CreateBrowserTakeoverParams,
  type PendingBrowserTakeoverFilter,
  type ResolveBrowserTakeoverParams,
  type ResolveBrowserTakeoverResult,
  type SessionRecord,
  type UpdateBrowserTakeoverHandoffParams,
} from "./types.js";

export interface BrowserTakeoverServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export class BrowserTakeoverService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: BrowserTakeoverServiceDeps,
  ) {}

  public createBrowserTakeover(params: CreateBrowserTakeoverParams): BrowserTakeoverRecord {
    const origin = BrowserTakeoverOriginSchema.parse(params.origin);
    const nodeId = params.nodeId.trim();
    const profileId = params.profileId.trim();
    if (!nodeId || !profileId) {
      throw new GuardrailError(
        "INVALID_TAKEOVER_PARAMS",
        "nodeId and profileId must be non-empty strings",
      );
    }

    let published: DurableEventBroadcast | null = null;
    const record = this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }
      if (sess.status === "closed" || sess.rolledOverTo !== null) {
        throw new GuardrailError(
          "SESSION_CLOSED",
          sess.rolledOverTo !== null
            ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo}`
            : `Session ${sess.id} is closed`,
        );
      }

      const now = Date.now();
      const id = params.id?.trim() || `btk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const botId = params.botId?.trim() || sess.botId || null;
      const leaseId = params.leaseId?.trim() || null;
      const tabLabel = params.tabLabel?.trim() || null;
      const status: BrowserTakeoverStatus =
        origin === "human_interrupt" ? "in_progress" : "waiting_human";
      const reason = params.reason.trim();
      const hintUrl = params.hintUrl?.trim() || null;
      const checkUrl = params.checkUrl?.trim() || null;
      const loginUrlPattern = params.loginUrlPattern?.trim() || null;
      const screenshotArtifactId = params.screenshotArtifactId?.trim() || null;
      const handoffKind: BrowserTakeoverHandoffKind =
        params.handoffKind !== undefined
          ? BrowserTakeoverHandoffKindSchema.parse(params.handoffKind)
          : "canvas_stream";
      const launchMode: BrowserLaunchMode | null =
        params.launchMode !== undefined && params.launchMode !== null
          ? BrowserLaunchModeSchema.parse(params.launchMode)
          : null;
      const autoResumeOnClear = params.autoResumeOnClear === true ? 1 : 0;
      const requestedGeneration = sess.generation;
      const turnIndex =
        params.turnIndex !== undefined && Number.isFinite(params.turnIndex)
          ? Math.max(0, Math.trunc(params.turnIndex))
          : sess.turnCount;
      const ttlMs =
        params.expiresInMs !== undefined && Number.isFinite(params.expiresInMs)
          ? Math.trunc(params.expiresInMs)
          : DEFAULT_BROWSER_TAKEOVER_TTL_MS;
      const expiresAt = now + ttlMs;

      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO browser_takeovers (
             id, session_id, bot_id, node_id, profile_id, lease_id, tab_label,
             origin, status, reason, hint_url, check_url, login_url_pattern,
             screenshot_artifact_id, requested_generation, turn_index,
             created_at, updated_at, expires_at,
             handoff_kind, launch_mode, auto_resume_on_clear
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sess.id,
          botId,
          nodeId,
          profileId,
          leaseId,
          tabLabel,
          origin,
          status,
          reason,
          hintUrl,
          checkUrl,
          loginUrlPattern,
          screenshotArtifactId,
          requestedGeneration,
          turnIndex,
          now,
          now,
          expiresAt,
          handoffKind,
          launchMode,
          autoResumeOnClear,
        );

      published = this.ctx.appendEventInTx(
        sess.id,
        turnIndex,
        requestedGeneration,
        "browser_takeover_req",
        {
          takeoverId: id,
          nodeId,
          profileId,
          ...(leaseId ? { leaseId } : {}),
          ...(tabLabel ? { tabLabel } : {}),
          origin,
          status,
          reason,
          ...(hintUrl ? { hintUrl } : {}),
          ...(checkUrl ? { checkUrl } : {}),
          ...(loginUrlPattern ? { loginUrlPattern } : {}),
          ...(screenshotArtifactId ? { screenshotArtifactId } : {}),
          handoffKind,
          ...(launchMode ? { launchMode } : {}),
          ...(autoResumeOnClear === 1 ? { autoResumeOnClear: true } : {}),
          requestedGeneration,
          expiresAt,
        },
        now,
      );

      return this.getBrowserTakeover(id)!;
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    return record;
  }

  public markBrowserTakeoverInProgress(takeoverId: string): BrowserTakeoverRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const now = Date.now();
      this.ctx.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'in_progress', updated_at = ?
           WHERE id = ? AND status = 'waiting_human'`,
        )
        .run(now, takeoverId);
      return this.getBrowserTakeover(takeoverId);
    });
  }

  public updateBrowserTakeoverHandoff(
    takeoverId: string,
    patch: UpdateBrowserTakeoverHandoffParams,
  ): BrowserTakeoverRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getBrowserTakeover(takeoverId);
      if (!existing) return null;
      const nextHandoffKind: BrowserTakeoverHandoffKind =
        patch.handoffKind !== undefined
          ? BrowserTakeoverHandoffKindSchema.parse(patch.handoffKind)
          : (existing.handoffKind ?? "canvas_stream");
      const nextLaunchMode: BrowserLaunchMode | null =
        patch.launchMode !== undefined
          ? patch.launchMode === null
            ? null
            : BrowserLaunchModeSchema.parse(patch.launchMode)
          : (existing.launchMode ?? null);
      const nextAutoResume =
        patch.autoResumeOnClear !== undefined
          ? patch.autoResumeOnClear
            ? 1
            : 0
          : existing.autoResumeOnClear
            ? 1
            : 0;
      const now = Date.now();
      this.ctx.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET handoff_kind = ?, launch_mode = ?, auto_resume_on_clear = ?, updated_at = ?
           WHERE id = ? AND status IN ('waiting_human', 'in_progress')`,
        )
        .run(nextHandoffKind, nextLaunchMode, nextAutoResume, now, takeoverId);
      return this.getBrowserTakeover(takeoverId);
    });
  }

  public resolveBrowserTakeover(
    takeoverId: string,
    params: ResolveBrowserTakeoverParams,
  ): ResolveBrowserTakeoverResult {
    if (params.status !== "completed" && params.status !== "cancelled") {
      throw new GuardrailError(
        "INVALID_TAKEOVER_STATUS",
        `Invalid takeover resolution status: ${String(params.status)}`,
      );
    }
    const ssoStatus: BrowserSsoStatus | null =
      params.ssoStatus !== undefined ? BrowserSsoStatusSchema.parse(params.ssoStatus) : null;
    const resolvedBy = params.resolvedBy.trim() || "human";
    const resolutionNote = params.resolutionNote?.trim() || null;
    const resolvedUrl = params.resolvedUrl?.trim() || null;

    let published: DurableEventBroadcast | null = null;
    const result = this.ctx.coreDb.transaction((): ResolveBrowserTakeoverResult => {
      const existing = this.getBrowserTakeover(takeoverId);
      if (!existing) {
        throw new GuardrailError("TAKEOVER_NOT_FOUND", `Unknown browser takeover: ${takeoverId}`);
      }

      const now = Date.now();
      const sess = this.deps.getSession(existing.sessionId);
      let supersededReason: string | undefined;
      if (!sess) {
        supersededReason = "session_not_found";
      } else if (sess.rolledOverTo !== null) {
        supersededReason = "session_rolled_over";
      } else if (sess.status === "closed") {
        supersededReason = "session_closed";
      } else if (sess.generation > existing.requestedGeneration) {
        supersededReason = "generation_advanced";
      }

      const nextStatus: BrowserTakeoverStatus = supersededReason ? "superseded" : params.status;
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = ?,
               resolved_by = ?,
               resolution_note = ?,
               resolved_url = ?,
               sso_status = ?,
               updated_at = ?
           WHERE id = ? AND status IN ('waiting_human', 'in_progress')`,
        )
        .run(nextStatus, resolvedBy, resolutionNote, resolvedUrl, ssoStatus, now, takeoverId);

      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "TAKEOVER_ALREADY_RESOLVED",
          `Browser takeover ${takeoverId} is already resolved (${existing.status})`,
        );
      }

      const takeover = this.getBrowserTakeover(takeoverId)!;
      if (supersededReason) {
        return {
          takeover,
          shouldResume: false,
          supersededReason,
        };
      }

      published = this.ctx.appendEventInTx(
        sess!.id,
        takeover.turnIndex ?? sess!.turnCount,
        sess!.generation,
        "browser_takeover_res",
        {
          takeoverId: takeover.id,
          nodeId: takeover.nodeId,
          profileId: takeover.profileId,
          ...(takeover.leaseId ? { leaseId: takeover.leaseId } : {}),
          status: takeover.status,
          resolvedBy,
          ...(resolvedUrl ? { resolvedUrl } : {}),
          ...(ssoStatus ? { ssoStatus } : {}),
          ...(resolutionNote ? { resolutionNote } : {}),
        },
        now,
      );

      return {
        takeover,
        shouldResume: true,
      };
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    return result;
  }

  public getBrowserTakeover(takeoverId: string): BrowserTakeoverRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM browser_takeovers WHERE id = ?")
      .get(takeoverId) as Record<string, unknown> | undefined;
    return row ? this.mapBrowserTakeoverRow(row) : null;
  }

  public listPendingBrowserTakeovers(
    filter?: PendingBrowserTakeoverFilter,
  ): BrowserTakeoverRecord[] {
    const conditions: string[] = ["status IN ('waiting_human', 'in_progress')"];
    const sqlParams: Array<string | number> = [];
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      sqlParams.push(filter.sessionId);
    }
    if (filter?.nodeId) {
      conditions.push("node_id = ?");
      sqlParams.push(filter.nodeId);
    }
    if (filter?.profileId) {
      conditions.push("profile_id = ?");
      sqlParams.push(filter.profileId);
    }
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT *
         FROM browser_takeovers
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...sqlParams) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public listBrowserTakeovers(filter?: BrowserTakeoverListFilter): BrowserTakeoverRecord[] {
    const conditions: string[] = [];
    const sqlParams: Array<string | number> = [];
    const statusFilter = filter?.status;

    if (statusFilter === "open") {
      conditions.push("status IN ('waiting_human', 'in_progress')");
    } else if (statusFilter !== undefined && statusFilter !== "all") {
      const validStatus = BrowserTakeoverStatusSchema.parse(statusFilter);
      conditions.push("status = ?");
      sqlParams.push(validStatus);
    }
    if (filter?.sessionId) {
      conditions.push("session_id = ?");
      sqlParams.push(filter.sessionId);
    }
    if (filter?.nodeId) {
      conditions.push("node_id = ?");
      sqlParams.push(filter.nodeId);
    }
    if (filter?.profileId) {
      conditions.push("profile_id = ?");
      sqlParams.push(filter.profileId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const isOpenOrder =
      statusFilter === "open" || statusFilter === "waiting_human" || statusFilter === "in_progress";
    const orderClause = isOpenOrder
      ? "ORDER BY created_at ASC, rowid ASC"
      : "ORDER BY created_at DESC, rowid DESC";
    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(1000, Math.trunc(filter.limit)))
        : 200;
    sqlParams.push(limit);

    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM browser_takeovers ${whereClause} ${orderClause} LIMIT ?`)
      .all(...sqlParams) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public hasOpenBrowserTakeover(sessionId: string): boolean {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 AS has_open
         FROM browser_takeovers
         WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')
         LIMIT 1`,
      )
      .get(sessionId) as { has_open: number } | undefined;
    return Boolean(row);
  }

  public transitionSessionToPausedIfTakeoverOpen(sessionId: string): boolean {
    return this.ctx.coreDb.transaction(() => {
      if (!this.hasOpenBrowserTakeover(sessionId)) {
        return false;
      }
      const now = Date.now();
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions
           SET status = 'paused', updated_at = ?
           WHERE id = ? AND status IN ('idle', 'running') AND rolled_over_to IS NULL`,
        )
        .run(now, sessionId);
      return Number(info.changes) > 0;
    });
  }

  public peekUndispatchedTakeoverResumes(sessionId: string): BrowserTakeoverRecord[] {
    const sess = this.deps.getSession(sessionId);
    if (!sess || sess.status === "closed" || sess.rolledOverTo !== null) {
      return [];
    }
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT *
         FROM browser_takeovers
         WHERE session_id = ?
           AND status IN ('completed', 'cancelled')
           AND resume_dispatched_at IS NULL
           AND requested_generation = ?
         ORDER BY updated_at ASC, created_at ASC, rowid ASC`,
      )
      .all(sess.id, sess.generation) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBrowserTakeoverRow(row));
  }

  public markTakeoverResumeDispatched(takeoverId: string): boolean {
    const now = Date.now();
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE browser_takeovers
         SET resume_dispatched_at = ?, updated_at = ?
         WHERE id = ? AND resume_dispatched_at IS NULL`,
      )
      .run(now, now, takeoverId);
    return Number(info.changes) > 0;
  }

  public expireStaleBrowserTakeovers(now = Date.now()): BrowserTakeoverRecord[] {
    const published: DurableEventBroadcast[] = [];
    const expiredRecords: BrowserTakeoverRecord[] = [];

    this.ctx.coreDb.transaction(() => {
      const staleRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id
           FROM browser_takeovers
           WHERE status IN ('waiting_human', 'in_progress')
             AND expires_at IS NOT NULL
             AND expires_at <= ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(now) as Array<{ id: string }>;

      if (staleRows.length === 0) return;

      const updTakeover = this.ctx.coreDb.db.prepare(
        `UPDATE browser_takeovers
         SET status = 'expired',
             resolved_by = COALESCE(resolved_by, 'system:expired'),
             resolution_note = COALESCE(resolution_note, 'Takeover expired before human completion'),
             updated_at = ?
         WHERE id = ? AND status IN ('waiting_human', 'in_progress')`,
      );
      const affectedSessionIds = new Set<string>();

      for (const stale of staleRows) {
        const info = updTakeover.run(now, stale.id);
        if (Number(info.changes) === 0) continue;
        const record = this.getBrowserTakeover(stale.id);
        if (!record) continue;
        expiredRecords.push(record);
        affectedSessionIds.add(record.sessionId);

        const sess = this.deps.getSession(record.sessionId);
        if (sess) {
          published.push(
            this.ctx.appendEventInTx(
              sess.id,
              record.turnIndex ?? sess.turnCount,
              sess.generation,
              "browser_takeover_res",
              {
                takeoverId: record.id,
                nodeId: record.nodeId,
                profileId: record.profileId,
                ...(record.leaseId ? { leaseId: record.leaseId } : {}),
                status: "expired",
                resolvedBy: record.resolvedBy ?? "system:expired",
                ...(record.resolutionNote ? { resolutionNote: record.resolutionNote } : {}),
              },
              now,
            ),
          );
        }
      }

      const resumeSessionStmt = this.ctx.coreDb.db.prepare(
        `UPDATE sessions
         SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
             updated_at = ?
         WHERE id = ? AND status = 'paused' AND rolled_over_to IS NULL`,
      );
      for (const sessionId of affectedSessionIds) {
        if (!this.ctx.hasBlockingInteractivePause(sessionId)) {
          resumeSessionStmt.run(now, sessionId);
        }
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }

    return expiredRecords;
  }

  public upsertBrowserProfileMeta(
    nodeId: string,
    profileId: string,
    patch: BrowserProfileMetaUpsert,
  ): BrowserProfileMeta {
    const cleanNodeId = nodeId.trim();
    const cleanProfileId = profileId.trim();
    if (!cleanNodeId || !cleanProfileId) {
      throw new GuardrailError(
        "INVALID_BROWSER_PROFILE_META",
        "nodeId and profileId must be non-empty strings",
      );
    }
    const parsed = BrowserProfileMetaUpsertSchema.parse(patch);
    const now = Date.now();

    return this.ctx.coreDb.transaction(() => {
      const existing = this.getBrowserProfileMeta(cleanNodeId, cleanProfileId);
      const nextCheckUrl =
        parsed.checkUrl !== undefined
          ? parsed.checkUrl?.trim() || null
          : (existing?.checkUrl ?? null);
      const nextLoginUrlPattern =
        parsed.loginUrlPattern !== undefined
          ? parsed.loginUrlPattern?.trim() || null
          : (existing?.loginUrlPattern ?? null);
      const nextLastSsoStatus =
        parsed.lastSsoStatus !== undefined
          ? parsed.lastSsoStatus
          : (existing?.lastSsoStatus ?? null);
      const nextLastSsoUrl =
        parsed.lastSsoUrl !== undefined
          ? parsed.lastSsoUrl?.trim() || null
          : (existing?.lastSsoUrl ?? null);
      const nextLastSsoDetail =
        parsed.lastSsoDetail !== undefined
          ? parsed.lastSsoDetail
          : (existing?.lastSsoDetail ?? null);
      const nextLastCheckedAt =
        parsed.lastCheckedAt !== undefined
          ? parsed.lastCheckedAt
          : (existing?.lastCheckedAt ?? null);

      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO browser_profiles_meta (
             node_id, profile_id, check_url, login_url_pattern,
             last_sso_status, last_sso_url, last_sso_detail, last_checked_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id, profile_id) DO UPDATE SET
             check_url = excluded.check_url,
             login_url_pattern = excluded.login_url_pattern,
             last_sso_status = excluded.last_sso_status,
             last_sso_url = excluded.last_sso_url,
             last_sso_detail = excluded.last_sso_detail,
             last_checked_at = excluded.last_checked_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          cleanNodeId,
          cleanProfileId,
          nextCheckUrl,
          nextLoginUrlPattern,
          nextLastSsoStatus,
          nextLastSsoUrl,
          nextLastSsoDetail,
          nextLastCheckedAt,
          now,
        );

      return this.getBrowserProfileMeta(cleanNodeId, cleanProfileId)!;
    });
  }

  public getBrowserProfileMeta(nodeId: string, profileId: string): BrowserProfileMeta | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM browser_profiles_meta WHERE node_id = ? AND profile_id = ?")
      .get(nodeId, profileId) as Record<string, unknown> | undefined;
    return row ? this.mapBrowserProfileMetaRow(row) : null;
  }

  public listBrowserProfilesMeta(nodeId?: string): BrowserProfileMeta[] {
    const rows = nodeId
      ? (this.ctx.coreDb.db
          .prepare(
            "SELECT * FROM browser_profiles_meta WHERE node_id = ? ORDER BY profile_id ASC",
          )
          .all(nodeId) as Array<Record<string, unknown>>)
      : (this.ctx.coreDb.db
          .prepare("SELECT * FROM browser_profiles_meta ORDER BY node_id ASC, profile_id ASC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapBrowserProfileMetaRow(row));
  }

  private mapBrowserTakeoverRow(row: Record<string, unknown>): BrowserTakeoverRecord {
    const originParsed = BrowserTakeoverOriginSchema.safeParse(row.origin);
    const statusParsed = BrowserTakeoverStatusSchema.safeParse(row.status);
    const ssoParsed =
      typeof row.sso_status === "string"
        ? BrowserSsoStatusSchema.safeParse(row.sso_status)
        : null;
    const handoffParsed =
      typeof row.handoff_kind === "string"
        ? BrowserTakeoverHandoffKindSchema.safeParse(row.handoff_kind)
        : null;
    const launchModeParsed =
      typeof row.launch_mode === "string"
        ? BrowserLaunchModeSchema.safeParse(row.launch_mode)
        : null;

    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      botId: typeof row.bot_id === "string" && row.bot_id.length > 0 ? row.bot_id : null,
      nodeId: String(row.node_id),
      profileId: String(row.profile_id),
      leaseId: typeof row.lease_id === "string" && row.lease_id.length > 0 ? row.lease_id : null,
      tabLabel:
        typeof row.tab_label === "string" && row.tab_label.length > 0 ? row.tab_label : null,
      origin: originParsed.success ? originParsed.data : "bot_request",
      status: statusParsed.success ? statusParsed.data : "waiting_human",
      reason: String(row.reason ?? ""),
      hintUrl: typeof row.hint_url === "string" ? row.hint_url : null,
      checkUrl: typeof row.check_url === "string" ? row.check_url : null,
      loginUrlPattern: typeof row.login_url_pattern === "string" ? row.login_url_pattern : null,
      screenshotArtifactId:
        typeof row.screenshot_artifact_id === "string" && row.screenshot_artifact_id.length > 0
          ? row.screenshot_artifact_id
          : null,
      requestedGeneration: Number(row.requested_generation),
      turnIndex:
        row.turn_index !== null && row.turn_index !== undefined ? Number(row.turn_index) : null,
      resolvedBy:
        typeof row.resolved_by === "string" && row.resolved_by.length > 0 ? row.resolved_by : null,
      resolutionNote: typeof row.resolution_note === "string" ? row.resolution_note : null,
      resolvedUrl: typeof row.resolved_url === "string" ? row.resolved_url : null,
      ssoStatus: ssoParsed && ssoParsed.success ? ssoParsed.data : null,
      resumeDispatchedAt:
        row.resume_dispatched_at !== null && row.resume_dispatched_at !== undefined
          ? Number(row.resume_dispatched_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      expiresAt:
        row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
      handoffKind: handoffParsed && handoffParsed.success ? handoffParsed.data : "canvas_stream",
      launchMode: launchModeParsed && launchModeParsed.success ? launchModeParsed.data : null,
      autoResumeOnClear: Boolean(row.auto_resume_on_clear),
    };
  }

  private mapBrowserProfileMetaRow(row: Record<string, unknown>): BrowserProfileMeta {
    const ssoParsed =
      typeof row.last_sso_status === "string"
        ? BrowserSsoStatusSchema.safeParse(row.last_sso_status)
        : null;

    return {
      nodeId: String(row.node_id),
      profileId: String(row.profile_id),
      checkUrl: typeof row.check_url === "string" ? row.check_url : null,
      loginUrlPattern: typeof row.login_url_pattern === "string" ? row.login_url_pattern : null,
      lastSsoStatus: ssoParsed && ssoParsed.success ? ssoParsed.data : null,
      lastSsoUrl: typeof row.last_sso_url === "string" ? row.last_sso_url : null,
      lastSsoDetail: typeof row.last_sso_detail === "string" ? row.last_sso_detail : null,
      lastCheckedAt:
        row.last_checked_at !== null && row.last_checked_at !== undefined
          ? Number(row.last_checked_at)
          : null,
      updatedAt: Number(row.updated_at),
    };
  }
}
