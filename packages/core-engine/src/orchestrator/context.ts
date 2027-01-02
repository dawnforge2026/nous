import { randomUUID } from "node:crypto";
import {
  McpToolGroupSchema,
  normalizeSessionTags,
  ParentWakeupModeSchema,
  SessionPermissionModeSchema,
  SessionPlanSnapshotSchema,
  type EffortLevel,
  type McpToolGroup,
  type OutboxLane,
  type ParentWakeupMode,
  type SessionPermissionMode,
  type SessionPlanSnapshot,
  type SessionStatus,
  type SyncEntityType,
  type SyncOp,
} from "@nous/protocol";
import type { CoreDatabase } from "../database.js";
import { CoreEventBus, type DurableEventBroadcast } from "../event-bus.js";
import type {
  CoreOrchestratorOptions,
  JobsAutoDismissedNotification,
  LiveStepUsage,
  SessionMetricsUpdatedNotification,
  SessionRecord,
} from "./types.js";

export interface LiveStepFlushState {
  runId: string;
  flushedInputTokens: number;
  flushedCachedTokens: number;
  flushedOutputTokens: number;
  flushedPeakContextTokens: number;
  startedAt: number;
  lastFlushedAt: number;
  toolStepsSinceFlush: number;
  usageStepsSinceFlush: number;
  subagentStepCount: number;
}

export class OrchestratorContext {
  public readonly liveStepUsageBySession = new Map<
    string,
    LiveStepUsage & {
      peakContextTokens: number;
      flushedInputTokens: number;
      flushedCachedTokens: number;
      flushedOutputTokens: number;
      subagentStepCount: number;
      updatedAt: number;
    }
  >();
  public readonly liveStepFlushBySession = new Map<string, LiveStepFlushState>();
  /** Bounded FIFO set of `(sessionId:runId:turnIndex)` keys whose final `usage` has been reconciled. */
  public readonly reconciledUsageRunIds = new Set<string>();
  /** Tracks conservatively mutating tool call IDs per active runId for Zero-Mutation Failover Gate. */
  public readonly mutatingToolCallsByRun = new Map<string, Set<string>>();
  private readonly jobsAutoDismissedListeners = new Set<
    (info: JobsAutoDismissedNotification) => void
  >();
  private readonly sessionMetricsUpdatedListeners = new Set<
    (info: SessionMetricsUpdatedNotification) => void
  >();
  private readonly outboxEnqueuedListeners = new Set<(lane: OutboxLane) => void>();
  private syncInsertsSincePrune = 0;

  constructor(
    public readonly coreDb: CoreDatabase,
    public readonly eventBus: CoreEventBus,
    public readonly options: CoreOrchestratorOptions,
  ) {}

  /**
   * Atomically appends a monotonic `sync_changelog` entry inside the caller's SQLite transaction.
   * Performs periodic bounded retention pruning (latest 50,000 rows and 7 days).
   */
  public recordSyncChangeInTx(
    entityType: SyncEntityType,
    entityId: string,
    op: SyncOp = "upsert",
    updatedAt = Date.now(),
  ): number {
    const id = entityId.trim();
    if (!id) return 0;
    const info = this.coreDb.db
      .prepare(
        `INSERT INTO sync_changelog (entity_type, entity_id, op, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(entityType, id, op, updatedAt);
    this.syncInsertsSincePrune += 1;
    if (this.syncInsertsSincePrune >= 200) {
      this.syncInsertsSincePrune = 0;
      this.pruneSyncChangelogInTx({ now: updatedAt });
    }
    return Number(info.lastInsertRowid);
  }

  public pruneSyncChangelogInTx(opts?: {
    maxRows?: number;
    maxAgeMs?: number;
    now?: number;
  }): number {
    const maxRows = Math.max(1, Math.trunc(opts?.maxRows ?? 50_000));
    const maxAgeMs = Math.max(1_000, Math.trunc(opts?.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000));
    const now = opts?.now ?? Date.now();
    const cutoff = now - maxAgeMs;
    const byAge = this.coreDb.db
      .prepare("DELETE FROM sync_changelog WHERE updated_at < ?")
      .run(cutoff);
    const byCount = this.coreDb.db
      .prepare(
        `DELETE FROM sync_changelog
         WHERE sync_seq <= (
           SELECT sync_seq FROM sync_changelog
           ORDER BY sync_seq DESC
           LIMIT 1 OFFSET ?
         )`,
      )
      .run(maxRows);
    return Number(byAge.changes ?? 0) + Number(byCount.changes ?? 0);
  }

  public clearLiveStepState(sessionId: string): void {
    this.liveStepUsageBySession.delete(sessionId);
    this.liveStepFlushBySession.delete(sessionId);
  }

  public clearMutatingToolCallsForRun(runId: string | null | undefined): void {
    if (!runId) return;
    this.mutatingToolCallsByRun.delete(runId);
  }

  public clearMutatingToolCallsForSessionInTx(sessionId: string): void {
    if (this.mutatingToolCallsByRun.size === 0) return;
    const rows = this.coreDb.db
      .prepare("SELECT run_id FROM jobs WHERE session_id = ?")
      .all(sessionId) as Array<{ run_id: string }>;
    for (const row of rows) {
      this.mutatingToolCallsByRun.delete(row.run_id);
    }
  }

  public onSessionMetricsUpdated(
    listener: (info: SessionMetricsUpdatedNotification) => void,
  ): () => void {
    this.sessionMetricsUpdatedListeners.add(listener);
    return () => {
      this.sessionMetricsUpdatedListeners.delete(listener);
    };
  }

  public emitSessionMetricsUpdated(info: SessionMetricsUpdatedNotification): void {
    for (const listener of this.sessionMetricsUpdatedListeners) {
      try {
        listener(info);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  public onJobsAutoDismissed(
    listener: (info: JobsAutoDismissedNotification) => void,
  ): () => void {
    this.jobsAutoDismissedListeners.add(listener);
    return () => {
      this.jobsAutoDismissedListeners.delete(listener);
    };
  }

  public emitJobsAutoDismissed(info: JobsAutoDismissedNotification): void {
    if (info.dismissedCount <= 0) return;
    for (const listener of this.jobsAutoDismissedListeners) {
      try {
        listener(info);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  public onOutboxEnqueued(listener: (lane: OutboxLane) => void): () => void {
    this.outboxEnqueuedListeners.add(listener);
    return () => {
      this.outboxEnqueuedListeners.delete(listener);
    };
  }

  public notifyOutboxEnqueued(lane: OutboxLane): void {
    for (const listener of this.outboxEnqueuedListeners) {
      try {
        listener(lane);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  public appendEventInTx(
    sessionId: string,
    turnIndex: number,
    generation: number,
    kind: string,
    payload: unknown,
    createdAt: number,
    durationMs?: number,
    dedup?: { runId?: string; nodeSeq?: number },
    subagentId?: string | null,
  ): DurableEventBroadcast {
    const eventId = `evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const runId = dedup?.runId && dedup.nodeSeq && dedup.nodeSeq > 0 ? dedup.runId : null;
    const nodeSeq = runId && dedup?.nodeSeq && dedup.nodeSeq > 0 ? Math.trunc(dedup.nodeSeq) : null;
    const normalizedSubagentId =
      typeof subagentId === "string" && subagentId.trim().length > 0 ? subagentId.trim() : null;
    const info = this.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at, run_id, node_seq, subagent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        sessionId,
        turnIndex,
        generation,
        kind,
        JSON.stringify(payload),
        durationMs ?? null,
        createdAt,
        runId,
        nodeSeq,
        normalizedSubagentId,
      );

    return {
      seq: Number(info.lastInsertRowid),
      eventId,
      sessionId,
      ...(dedup?.runId ? { runId: dedup.runId } : {}),
      turnIndex,
      generation,
      kind,
      payload,
      createdAt,
    };
  }

  public indexFtsInTx(
    sessionId: string,
    botId: string,
    turnIndex: number,
    role: string,
    content: string,
  ): void {
    this.coreDb.db
      .prepare(
        "INSERT INTO session_fts (session_id, bot_id, turn_index, role, content) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionId, botId, turnIndex, role, content);
  }

  /**
   * Automatically dismisses stale failed/stalled/interrupted jobs belonging to the same session
   * (or the same `cron_job_id`) once a newer turn/run completes successfully.
   */
  public autoDismissPriorFailedJobsInTx(opts: {
    sessionId: string;
    runId?: string | null;
    now: number;
  }): JobsAutoDismissedNotification {
    const jobRow = opts.runId
      ? (this.coreDb.db
          .prepare("SELECT cron_job_id FROM jobs WHERE run_id = ?")
          .get(opts.runId) as { cron_job_id: string | null } | undefined)
      : undefined;
    const sessRow = this.coreDb.db
      .prepare("SELECT entity_key FROM sessions WHERE id = ?")
      .get(opts.sessionId) as { entity_key: string | null } | undefined;

    const cronJobId =
      jobRow?.cron_job_id?.trim() ||
      (sessRow?.entity_key?.startsWith("cron:")
        ? sessRow.entity_key.slice("cron:".length).trim()
        : "") ||
      null;

    let dismissedCount = 0;

    // 1. Dismiss earlier failed jobs on the same session
    const sessInfo = this.coreDb.db
      .prepare(
        `UPDATE jobs SET dismissed_at = ?
         WHERE session_id = ?
           AND state IN ('failed', 'stalled', 'interrupted_unknown')
           AND dismissed_at IS NULL`,
      )
      .run(opts.now, opts.sessionId);
    dismissedCount += Number(sessInfo.changes);

    // 2. If this run belongs to a cron job, also dismiss earlier failed runs of the same cron job
    if (cronJobId) {
      const cronEntityKey = `cron:${cronJobId}`;
      const cronInfo = this.coreDb.db
        .prepare(
          `UPDATE jobs SET dismissed_at = ?
           WHERE state IN ('failed', 'stalled', 'interrupted_unknown')
             AND dismissed_at IS NULL
             AND (
               cron_job_id = ?
               OR session_id IN (SELECT id FROM sessions WHERE entity_key = ?)
             )`,
        )
        .run(opts.now, cronJobId, cronEntityKey);
      dismissedCount += Number(cronInfo.changes);
    }

    return {
      sessionId: opts.sessionId,
      runId: opts.runId ?? null,
      cronJobId,
      dismissedCount,
      timestamp: opts.now,
    };
  }

  public mapSessionRow(row: Record<string, unknown>): SessionRecord {
    let latestPlan: SessionPlanSnapshot | null = null;
    if (typeof row.latest_plan_json === "string" && row.latest_plan_json.trim().length > 0) {
      try {
        const parsed = SessionPlanSnapshotSchema.safeParse(JSON.parse(row.latest_plan_json));
        if (parsed.success) latestPlan = parsed.data;
      } catch {
        latestPlan = null;
      }
    }
    let effectiveToolGroups: McpToolGroup[] | null = null;
    if (
      typeof row.effective_tool_groups_json === "string" &&
      row.effective_tool_groups_json.trim().length > 0
    ) {
      try {
        const parsed = JSON.parse(row.effective_tool_groups_json);
        if (Array.isArray(parsed)) {
          const valid: McpToolGroup[] = [];
          for (const g of parsed) {
            const p = McpToolGroupSchema.safeParse(g);
            if (p.success) valid.push(p.data);
          }
          effectiveToolGroups = valid;
        }
      } catch {
        effectiveToolGroups = null;
      }
    }
    let extraConfigOptions: Record<string, string> = {};
    if (
      typeof row.extra_config_options_json === "string" &&
      row.extra_config_options_json.trim().length > 0
    ) {
      try {
        const parsed = JSON.parse(row.extra_config_options_json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const valid: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof k === "string" && k.trim() && typeof v === "string") {
              valid[k.trim()] = v;
            }
          }
          extraConfigOptions = valid;
        }
      } catch {
        extraConfigOptions = {};
      }
    }
    let tags: string[] = [];
    if (typeof row.tags_json === "string" && row.tags_json.trim().length > 0) {
      try {
        const parsed = JSON.parse(row.tags_json) as unknown;
        if (Array.isArray(parsed)) {
          tags = normalizeSessionTags(parsed.filter((item): item is string => typeof item === "string"));
        }
      } catch {
        tags = [];
      }
    }
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      nodeId: String(row.node_id),
      parentSessionId: (row.parent_session_id as string | null) ?? null,
      rootSessionId: String(row.root_session_id),
      edgeKind:
        row.edge_kind === "delegation" ||
        row.edge_kind === "rollover" ||
        row.edge_kind === "fork" ||
        row.edge_kind === "sidechat" ||
        row.edge_kind === "room_lane"
          ? row.edge_kind
          : "root",
      logicalLaneId:
        typeof row.logical_lane_id === "string" && row.logical_lane_id.trim().length > 0
          ? row.logical_lane_id.trim()
          : String(row.id),
      delegationDepth: Number(row.delegation_depth),
      entityKey: (row.entity_key as string | null) ?? null,
      title: (row.title as string | null) ?? null,
      source: (row.source as string | null) ?? null,
      projectId: (row.project_id as string | null) ?? null,
      workstreamId: (row.workstream_id as string | null) ?? null,
      stageTag: (row.stage_tag as string | null) ?? null,
      contextMode: row.context_mode === "minimal" ? "minimal" : "standard",
      parentWakeupMode:
        typeof row.parent_wakeup_mode === "string" &&
        ParentWakeupModeSchema.safeParse(row.parent_wakeup_mode).success
          ? (row.parent_wakeup_mode as ParentWakeupMode)
          : "delegated_only",
      worktreeId: (row.worktree_id as string | null) ?? null,
      worktreePath: (row.worktree_path as string | null) ?? null,
      branchName: (row.branch_name as string | null) ?? null,
      provider: String(row.provider),
      model: String(row.model),
      effort: row.effort as EffortLevel,
      contextWindowTokens: Number(row.context_window_tokens),
      lastTurnInputTokens: Number(row.last_turn_input_tokens),
      lastTurnContextTokens:
        row.last_turn_context_tokens !== null && row.last_turn_context_tokens !== undefined
          ? Number(row.last_turn_context_tokens)
          : null,
      peakContextTokens: Number(row.peak_context_tokens ?? 0),
      nativeSessionRef: (row.native_session_ref as string | null) ?? null,
      generation: Number(row.generation),
      status: row.status as SessionStatus,
      turnCount: Number(row.turn_count),
      stepCount: Number(row.step_count),
      totalInputTokens: Number(row.total_input_tokens),
      totalCachedTokens: Number(row.total_cached_tokens),
      totalOutputTokens: Number(row.total_output_tokens),
      continuityBrief: (row.continuity_brief as string | null) ?? null,
      rolledOverTo: (row.rolled_over_to as string | null) ?? null,
      forkedFromSessionId: (row.forked_from_session_id as string | null) ?? null,
      forkedAtTurn:
        row.forked_at_turn !== null && row.forked_at_turn !== undefined
          ? Number(row.forked_at_turn)
          : null,
      raceId: (row.race_id as string | null) ?? null,
      raceLaneId: (row.race_lane_id as string | null) ?? null,
      latestPlan,
      effectiveToolGroups,
      currentModeId: (row.current_mode_id as string | null) ?? null,
      extraConfigOptions,
      permissionMode:
        typeof row.permission_mode === "string" &&
        SessionPermissionModeSchema.safeParse(row.permission_mode).success
          ? (row.permission_mode as SessionPermissionMode)
          : null,
      ownerLockedReadonly: Boolean(row.owner_locked_readonly),
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
      tags,
      sidechatCanRun: Boolean(row.sidechat_can_run),
      sidechatClosed: Boolean(row.sidechat_closed),
      queuePaused: Boolean(row.queue_paused),
      queuePauseReason: (row.queue_pause_reason as string | null) ?? null,
      firstUserPreview: (row.first_user_preview as string | null) ?? null,
      lastMessagePreview:
        (row.last_message_preview as string | null) ??
        (row.first_user_preview as string | null) ??
        null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * Returns true if the session currently has any unresolved interactive pause blocker
   * (either an open browser takeover or a pending structured decision request).
   * Lives on OrchestratorContext to keep BrowserTakeoverService and DecisionService acyclic.
   */
  public hasBlockingInteractivePause(sessionId: string): boolean {
    const takeover = this.coreDb.db
      .prepare(
        `SELECT 1 AS has_open
         FROM browser_takeovers
         WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')
         LIMIT 1`,
      )
      .get(sessionId) as { has_open: number } | undefined;
    if (takeover) return true;
    const decision = this.coreDb.db
      .prepare(
        `SELECT 1 AS has_pending
         FROM decision_requests
         WHERE session_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(sessionId) as { has_pending: number } | undefined;
    return Boolean(decision);
  }
}
