import { randomUUID } from "node:crypto";
import {
  isSessionPlanStale,
  type McpToolGroup,
  type SessionPlanSnapshot,
  type WorkstreamRecord,
} from "@nous/protocol";
import {
  buildDeterministicContinuityBrief,
  clipContinuityBriefText,
  redactContinuitySecrets,
  resolveContinuityBrief,
  resolveContinuityBriefMaxChars,
  stripPriorBriefMarkers,
  type ContinuityBriefContext,
} from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { resolveEffectiveContextWindowTokens, resolveRolloverStepThresholds } from "./helpers.js";
import {
  GuardrailError,
  type BotRecord,
  type ListSessionEventsOptions,
  type RolloverAssessment,
  type SessionRecord,
} from "./types.js";

export interface RolloverServiceDeps {
  computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[];
  getBot(botId: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  getWorkstream(id: string): WorkstreamRecord | null;
  isNonOwnerLockedSession?(sessionId: string): boolean;
  listSessionEvents(sessionId: string, limitOrOpts?: number | ListSessionEventsOptions, beforeSeqArg?: number): DurableEventBroadcast[];
  maybeAutoEvolveTitleInTx?(params: {
    session: SessionRecord;
    trigger: "rollover";
    plan?: SessionPlanSnapshot | null;
    continuityBrief?: string | null;
    now: number;
  }): { updated: boolean; title: string | null; event?: DurableEventBroadcast };
}

export class RolloverService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RolloverServiceDeps,
  ) {}

  private resolveRolloverContextTokens(sess: SessionRecord): number {
    // Prioritize active context occupancy (`lastTurnContextTokens`) so post-compaction
    // drops (e.g. 160K -> 25K) prevent false hard rollovers while keeping `peakContextTokens`
    // intact as historical peak telemetry.
    if (typeof sess.lastTurnContextTokens === "number" && sess.lastTurnContextTokens > 0) {
      return sess.lastTurnContextTokens;
    }
    // Pre-v8 compatibility: inspect latest non-superseded usage event so pre-v8 sessions never divide
    // cumulative multi-tool gross input (including prompt cache reads across steps) by effectiveWindow.
    const latestUsage = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind = 'usage' AND superseded = 0
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sess.id) as { payload_json: string } | undefined;
    if (latestUsage) {
      try {
        const p = JSON.parse(latestUsage.payload_json) as {
          peakContextTokens?: unknown;
          currentContextTokens?: unknown;
          inputTokens?: unknown;
          cachedTokens?: unknown;
          outputTokens?: unknown;
        };
        if (
          typeof p.currentContextTokens === "number" &&
          Number.isFinite(p.currentContextTokens) &&
          p.currentContextTokens > 0
        ) {
          return Math.trunc(p.currentContextTokens);
        }
        if (
          typeof p.peakContextTokens === "number" &&
          Number.isFinite(p.peakContextTokens) &&
          p.peakContextTokens > 0
        ) {
          return Math.trunc(p.peakContextTokens);
        }
        const rawInput = typeof p.inputTokens === "number" && Number.isFinite(p.inputTokens) ? p.inputTokens : 0;
        const cached = typeof p.cachedTokens === "number" && Number.isFinite(p.cachedTokens) ? p.cachedTokens : 0;
        const output = typeof p.outputTokens === "number" && Number.isFinite(p.outputTokens) ? p.outputTokens : 0;
        const effectiveInput = cached > rawInput ? rawInput + cached : rawInput;
        return Math.max(0, Math.trunc(Math.max(0, effectiveInput - cached) + output));
      } catch {
        // Fall through to legacy column if malformed
      }
    }
    if (sess.peakContextTokens > 0) {
      return sess.peakContextTokens;
    }
    if (sess.lastTurnContextTokens !== null && sess.lastTurnContextTokens !== undefined) {
      return Math.max(0, sess.lastTurnContextTokens);
    }
    return Math.max(0, sess.lastTurnInputTokens);
  }

  private resolveEffectiveContinuityBriefMaxChars(override?: number): number {
    return resolveContinuityBriefMaxChars(override ?? this.ctx.options.continuityBriefMaxChars);
  }

  public assessRollover(sessionId: string): RolloverAssessment {
    const sess = this.deps.getSession(sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    const contextTokens = this.resolveRolloverContextTokens(sess);
    const effectiveWindow = resolveEffectiveContextWindowTokens(sess);
    const windowRatio = effectiveWindow > 0 ? contextTokens / effectiveWindow : 0;
    const { softWarnSteps, hardRolloverSteps } = resolveRolloverStepThresholds(
      effectiveWindow,
      this.ctx.options.rolloverStepLimits,
    );

    if (windowRatio >= 0.8 || sess.stepCount >= hardRolloverSteps) {
      return {
        level: "hard_rollover",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.8
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 80%`
            : `Step count ${sess.stepCount} >= ${hardRolloverSteps}`,
      };
    }
    if (windowRatio >= 0.65 || sess.stepCount >= softWarnSteps) {
      return {
        level: "soft_warn",
        windowRatio,
        stepCount: sess.stepCount,
        reason:
          windowRatio >= 0.65
            ? `Context window ratio ${(windowRatio * 100).toFixed(1)}% >= 65%`
            : `Step count ${sess.stepCount} >= ${softWarnSteps}`,
      };
    }
    return { level: "ok", windowRatio, stepCount: sess.stepCount };
  }

  private buildContinuityBriefContext(
    sess: SessionRecord,
    opts?: { reason?: string; maxChars?: number },
  ): ContinuityBriefContext {
    const recentEvents = this.deps.listSessionEvents(sess.id, { tail: 100 });
    const workstream = sess.workstreamId ? this.deps.getWorkstream(sess.workstreamId) : null;
    return {
      sessionId: sess.id,
      title: sess.title,
      existingBrief: sess.continuityBrief,
      rolloverReason: opts?.reason ?? null,
      workstreamTitle: workstream?.title ?? null,
      workstreamBriefMd: workstream?.briefMd ?? null,
      latestPlan: isSessionPlanStale(sess.latestPlan, sess.turnCount) ? null : sess.latestPlan,
      events: recentEvents,
      maxChars: this.resolveEffectiveContinuityBriefMaxChars(opts?.maxChars),
    };
  }

  private redactContinuityText(text: string): string {
    let out = redactContinuitySecrets(text);
    if (this.ctx.options.redactSecrets) {
      out = this.ctx.options.redactSecrets(out);
    }
    return out;
  }

  /**
   * Generates a structured Continuity Brief for an upcoming rollover, invoking the optional
   * async Fast-Tier `options.generateContinuityBrief` hook (with timeout circuit breaker) when
   * configured, redacting all secrets, and cleanly falling back to the deterministic structured
   * 4-section brief on timeout, error, or empty output.
   */
  public async prepareContinuityBrief(
    sessionId: string,
    opts?: { reason?: string; maxChars?: number },
  ): Promise<string> {
    const sess = this.deps.getSession(sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    const ctx = this.buildContinuityBriefContext(sess, opts);
    return await resolveContinuityBrief(ctx, this.ctx.options.generateContinuityBrief, {
      timeoutMs: this.ctx.options.continuityBriefTimeoutMs,
      redact: this.ctx.options.redactSecrets,
    });
  }

  public rolloverSessionInTx(params: {
    initialSess: SessionRecord;
    reason: string;
    newRoot: boolean;
    now: number;
    precomputedBrief?: string;
  }): {
    successor: SessionRecord;
    brief: string;
    event: DurableEventBroadcast;
    carriedPlanEvent?: DurableEventBroadcast;
    titleUpdatedEvent?: DurableEventBroadcast;
    newRootSessionId?: string;
  } {
    const { initialSess, reason, newRoot, now, precomputedBrief } = params;
    if (initialSess.status === "closed" || initialSess.rolledOverTo !== null) {
      throw new GuardrailError(
        "SESSION_ALREADY_ROLLED_OVER",
        `Session ${initialSess.id} is already closed or rolled over`,
      );
    }

    // Carry unfinished micro-plan entries into successor session while preserving prior completed step counts,
    // skipping abandoned stale plans (turnCount - plan.turnIndex >= 2)
    let carriedPlan: SessionPlanSnapshot | null = null;
    if (
      initialSess.latestPlan &&
      initialSess.latestPlan.entries.length > 0 &&
      !isSessionPlanStale(initialSess.latestPlan, initialSess.turnCount)
    ) {
      const completedEntries = initialSess.latestPlan.entries.filter((entry) => entry.status === "completed");
      const unfinished = initialSess.latestPlan.entries.filter((entry) => entry.status !== "completed");
      const prevPriorCount = Math.max(0, initialSess.latestPlan.priorCompletedCount ?? 0);
      const prevPriorSummaries = Array.isArray(initialSess.latestPlan.priorCompletedSummaries)
        ? initialSess.latestPlan.priorCompletedSummaries
        : [];
      const priorCompletedCount = prevPriorCount + completedEntries.length;
      const priorCompletedSummaries = [
        ...prevPriorSummaries,
        ...completedEntries.map((entry) => entry.content.slice(0, 256)),
      ].slice(-64);
      if (unfinished.length > 0) {
        carriedPlan = {
          ...(initialSess.latestPlan.planId ? { planId: initialSess.latestPlan.planId.slice(0, 128) } : {}),
          entries: unfinished.slice(0, 64).map((entry) => ({
            ...entry,
            content: entry.content.slice(0, 512),
            ...(entry.activeForm ? { activeForm: entry.activeForm.slice(0, 256) } : {}),
          })),
          source: initialSess.latestPlan.source,
          turnIndex: 0,
          updatedAt: now,
          ...(priorCompletedCount > 0 ? { priorCompletedCount } : {}),
          ...(priorCompletedSummaries.length > 0 ? { priorCompletedSummaries } : {}),
        };
      }
    }

    const briefMaxChars = this.resolveEffectiveContinuityBriefMaxChars();
    const cleanPrecomputed =
      typeof precomputedBrief === "string" && precomputedBrief.trim().length > 0
        ? (() => {
            const normalized = stripPriorBriefMarkers(
              this.redactContinuityText(precomputedBrief.trim()),
            );
            return normalized.length > 0
              ? clipContinuityBriefText(normalized, briefMaxChars)
              : undefined;
          })()
        : undefined;
    const brief =
      cleanPrecomputed ??
      this.redactContinuityText(
        buildDeterministicContinuityBrief(
          this.buildContinuityBriefContext(initialSess, { reason, maxChars: briefMaxChars }),
          { redact: this.ctx.options.redactSecrets },
        ),
      );

    const nextSessionId = `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const nextParentSessionId = newRoot ? null : initialSess.id;
    const nextRootSessionId = newRoot ? nextSessionId : initialSess.rootSessionId;
    const nextDelegationDepth = newRoot ? 0 : initialSess.delegationDepth;
    const nextLogicalLaneId = initialSess.logicalLaneId || initialSess.id;

    const rolloverBot = this.deps.getBot(initialSess.botId);
    const computedGroups = rolloverBot
      ? this.deps.computeEffectiveToolGroups(rolloverBot)
      : null;
    const nextEffectiveToolGroups: McpToolGroup[] =
      computedGroups && computedGroups.length > 0
        ? computedGroups
        : initialSess.effectiveToolGroups && initialSess.effectiveToolGroups.length > 0
          ? [...new Set<McpToolGroup>(["core", ...initialSess.effectiveToolGroups])].sort((a, b) =>
              a < b ? -1 : a > b ? 1 : 0,
            )
          : ["core"];

    const nextOwnerLocked =
      initialSess.ownerLockedReadonly ||
      Boolean(this.deps.isNonOwnerLockedSession?.(initialSess.id));
    const nextPermissionMode = nextOwnerLocked
      ? "read_only"
      : (initialSess.permissionMode ?? null);

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode, parent_wakeup_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, latest_plan_json, effective_tool_groups_json, current_mode_id, extra_config_options_json,
          permission_mode, owner_locked_readonly,
          queue_paused, queue_pause_reason,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nextSessionId,
        initialSess.botId,
        initialSess.nodeId,
        nextParentSessionId,
        nextRootSessionId,
        "rollover",
        nextLogicalLaneId,
        nextDelegationDepth,
        initialSess.entityKey,
        initialSess.title,
        initialSess.source,
        initialSess.projectId,
        initialSess.workstreamId,
        initialSess.stageTag,
        initialSess.contextMode,
        initialSess.parentWakeupMode ?? "delegated_only",
        initialSess.worktreeId,
        initialSess.worktreePath,
        initialSess.branchName,
        initialSess.provider,
        initialSess.model,
        initialSess.effort,
        initialSess.contextWindowTokens,
        0,
        brief,
        carriedPlan ? JSON.stringify(carriedPlan) : null,
        nextEffectiveToolGroups ? JSON.stringify(nextEffectiveToolGroups) : null,
        initialSess.currentModeId ?? null,
        initialSess.extraConfigOptions && Object.keys(initialSess.extraConfigOptions).length > 0
          ? JSON.stringify(initialSess.extraConfigOptions)
          : null,
        nextPermissionMode,
        nextOwnerLocked ? 1 : 0,
        initialSess.queuePaused ? 1 : 0,
        initialSess.queuePauseReason ?? null,
        now,
        now,
      );

    // Record carriedPlan durably at turn_index = 0 so rolling back to Turn 0 restores it instead of null
    let carriedPlanEvent: DurableEventBroadcast | undefined;
    if (carriedPlan) {
      carriedPlanEvent = this.ctx.appendEventInTx(
        nextSessionId,
        0,
        1,
        "plan_update",
        {
          type: "plan_update",
          ...(carriedPlan.planId ? { planId: carriedPlan.planId } : {}),
          entries: carriedPlan.entries,
          source: carriedPlan.source,
          snapshot: carriedPlan,
        },
        now,
      );
    }

    // Migrate channel_bindings atomically from old session to successor session
    this.ctx.coreDb.db
      .prepare("UPDATE channel_bindings SET session_id = ?, updated_at = ? WHERE session_id = ?")
      .run(nextSessionId, now, initialSess.id);

    // Migrate pending unfired one-shot wakeups atomically from old session to successor session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE cron_jobs
         SET session_id = ?
         WHERE session_id = ? AND schedule_mode = 'once' AND enabled = 1 AND fired_at IS NULL`,
      )
      .run(nextSessionId, initialSess.id);

    // Migrate active (non-terminal) completion callbacks atomically to successor session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE session_completion_callbacks
         SET session_id = ?, updated_at = ?
         WHERE session_id = ? AND terminal_sent_at IS NULL`,
      )
      .run(nextSessionId, now, initialSess.id);

    // Migrate multi-repo session_worktrees bindings atomically to successor session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE session_worktrees
         SET session_id = ?, last_seen_at = ?
         WHERE session_id = ?`,
      )
      .run(nextSessionId, now, initialSess.id);

    // Migrate pending steer recoveries atomically to successor session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_steer_recoveries
         SET session_id = ?
         WHERE session_id = ? AND status IN ('pending', 'claiming')`,
      )
      .run(nextSessionId, initialSess.id);

    // Migrate queued follow-up turns atomically to successor session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE session_queued_turns
         SET session_id = ?, updated_at = ?
         WHERE session_id = ? AND status = 'queued'`,
      )
      .run(nextSessionId, now, initialSess.id);

    // Migrate attached SideChat sessions atomically to successor session (preventing orphaned SideChats)
    this.ctx.coreDb.db
      .prepare(
        `UPDATE sessions
         SET parent_session_id = ?, root_session_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND edge_kind = 'sidechat'`,
      )
      .run(nextSessionId, nextRootSessionId, now, initialSess.id);

    // Migrate unconsumed child reports & active delegation batches if this rolled-over session is a parent
    this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_child_reports SET parent_session_id = ?
         WHERE parent_session_id = ? AND consumed_at IS NULL`,
      )
      .run(nextSessionId, initialSess.id);
    this.ctx.coreDb.db
      .prepare(
        `UPDATE delegation_batches SET parent_session_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
      )
      .run(nextSessionId, now, initialSess.id);
    // Migrate active cross-Hub external delegations owned by this rolled-over parent session
    this.ctx.coreDb.db
      .prepare(
        `UPDATE external_delegations SET parent_session_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND status IN ('pending', 'running')`,
      )
      .run(nextSessionId, now, initialSess.id);

    // Rewrite pending expected session IDs in any open/flushed delegation batch if this rolled-over
    // session is still an UNCOMPLETED batch child; skip any batch where initialSess.id already completed
    // so historical completed batch slots are never mutated.
    const activeBatches = this.ctx.coreDb.db
      .prepare(
        "SELECT id, expected_sessions, completed_sessions FROM delegation_batches WHERE status IN ('open', 'flushed')",
      )
      .all() as Array<{ id: string; expected_sessions: string; completed_sessions: string }>;
    if (activeBatches.length > 0) {
      const updateBatchSessions = this.ctx.coreDb.db.prepare(
        "UPDATE delegation_batches SET expected_sessions = ?, updated_at = ? WHERE id = ?",
      );
      for (const b of activeBatches) {
        let expected: string[] = [];
        let completed: string[] = [];
        try {
          const parsed = JSON.parse(b.expected_sessions);
          if (Array.isArray(parsed)) expected = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          expected = [];
        }
        try {
          const parsed = JSON.parse(b.completed_sessions);
          if (Array.isArray(parsed)) completed = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          completed = [];
        }
        if (completed.includes(initialSess.id)) continue;
        if (!expected.includes(initialSess.id)) continue;
        const nextExpected = [...new Set(expected.map((sid) => (sid === initialSess.id ? nextSessionId : sid)))];
        updateBatchSessions.run(JSON.stringify(nextExpected), now, b.id);
      }
    }

    // Close old session atomically (refusing double-rollover / overwriting rolled_over_to)
    const closeInfo = this.ctx.coreDb.db
      .prepare(
        `UPDATE sessions
         SET status = 'closed', rolled_over_to = ?, continuity_brief = ?, updated_at = ?
         WHERE id = ? AND status != 'closed' AND rolled_over_to IS NULL`,
      )
      .run(nextSessionId, brief, now, initialSess.id);
    if (Number(closeInfo.changes) !== 1) {
      throw new GuardrailError(
        "SESSION_ALREADY_ROLLED_OVER",
        `Session ${initialSess.id} is already closed or rolled over; refusing duplicate rollover`,
      );
    }
    this.ctx.coreDb.db
      .prepare(
        `UPDATE browser_takeovers
         SET status = 'superseded',
             resolved_by = COALESCE(resolved_by, 'system:session_rollover'),
             resolution_note = COALESCE(resolution_note, ?),
             updated_at = ?
         WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
      )
      .run(`Superseded by rollover to ${nextSessionId}`, now, initialSess.id);
    this.ctx.coreDb.db
      .prepare(
        `UPDATE decision_requests
         SET status = 'superseded',
             answered_by = COALESCE(answered_by, 'system:session_rollover'),
             answered_at = COALESCE(answered_at, ?)
         WHERE session_id = ? AND status = 'pending'`,
      )
      .run(now, initialSess.id);
    this.ctx.coreDb.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'superseded',
             resolved_at = COALESCE(resolved_at, ?)
         WHERE session_id = ? AND status = 'pending'`,
      )
      .run(now, initialSess.id);
    this.ctx.clearLiveStepState(initialSess.id);

    const event = this.ctx.appendEventInTx(
      initialSess.id,
      initialSess.turnCount,
      initialSess.generation,
      "session_rolled_over",
      {
        successorSessionId: nextSessionId,
        fromSessionId: initialSess.id,
        logicalLaneId: nextLogicalLaneId,
        ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
        reason,
        rolloverReason: reason,
        continuityBrief: brief,
      },
      now,
    );

    const successorBeforeTitle = this.deps.getSession(nextSessionId)!;
    const evolvedTitle = this.deps.maybeAutoEvolveTitleInTx?.({
      session: successorBeforeTitle,
      trigger: "rollover",
      plan: carriedPlan,
      continuityBrief: brief,
      now,
    });

    return {
      successor: this.deps.getSession(nextSessionId)!,
      brief,
      event,
      ...(carriedPlanEvent ? { carriedPlanEvent } : {}),
      ...(evolvedTitle?.event ? { titleUpdatedEvent: evolvedTitle.event } : {}),
      ...(newRoot ? { newRootSessionId: nextSessionId } : {}),
    };
  }
}
