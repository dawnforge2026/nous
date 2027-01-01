import { randomUUID } from "node:crypto";
import {
  EffortLevelSchema,
  parseSubagentCallId,
  SessionPlanSnapshotSchema,
  type EffortLevel,
  type CronRunHistoryItem,
  type PermissionLevel,
  type RollbackSkipReason,
} from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  formatSessionPreviewText,
  resolveNodeModelContextWindowTokens,
} from "./helpers.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type FailedJobSummary,
  type JobRecord,
  type SessionRecord,
} from "./types.js";

export interface SessionControlServiceDeps {
  advanceOpenBatchesForDisruptedChildInTx(childSessionId: string, reason: string, opts?: { excludeParentIds?: Set<string>; botNameHint?: string }): AffectedBatchParent[];
  getSession(sessionId: string): SessionRecord | null;
  mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[];
}

export class SessionControlService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionControlServiceDeps,
  ) {}

  public switchModel(params: {
    sessionId: string;
    provider?: string;
    model: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
  }): SessionRecord {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    const nextProvider = params.provider ?? sess.provider;
    const providerChanged = nextProvider !== sess.provider;
    const modelChanged = params.model !== sess.model;
    const rawEffort = params.effort as unknown;
    let requestedEffort: EffortLevel | undefined;
    if (rawEffort !== undefined && rawEffort !== null && rawEffort !== "") {
      const parsedEffort = EffortLevelSchema.safeParse(rawEffort);
      if (!parsedEffort.success) {
        throw new GuardrailError(
          "INVALID_EFFORT",
          `Invalid effort level "${String(rawEffort)}". Expected one of: ${EffortLevelSchema.options.join(", ")}`,
        );
      }
      requestedEffort = parsedEffort.data;
    }
    const existingEffort = EffortLevelSchema.safeParse(sess.effort);
    const nextEffort: EffortLevel =
      requestedEffort ?? (existingEffort.success ? existingEffort.data : "medium");
    const resolvedContextWindow =
      typeof params.contextWindowTokens === "number" &&
      Number.isFinite(params.contextWindowTokens) &&
      params.contextWindowTokens > 0
        ? Math.trunc(params.contextWindowTokens)
        : providerChanged || modelChanged
          ? resolveNodeModelContextWindowTokens(
              this.ctx.coreDb,
              sess.nodeId,
              nextProvider,
              params.model,
            )
          : null;
    const nextGen = sess.generation + 1;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;

    this.ctx.coreDb.transaction(() => {
      // Switching across providers clears native_session_ref, current_mode_id, and extra_config_options_json
      // so incompatible provider-specific state never leaks onto the next turn.
      this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions SET
             provider = ?,
             model = ?,
             effort = ?,
             context_window_tokens = COALESCE(?, context_window_tokens),
             native_session_ref = CASE WHEN ? THEN NULL ELSE native_session_ref END,
             current_mode_id = CASE WHEN ? THEN NULL ELSE current_mode_id END,
             extra_config_options_json = CASE WHEN ? THEN '{}' ELSE extra_config_options_json END,
             generation = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextProvider,
          params.model,
          nextEffort,
          resolvedContextWindow,
          providerChanged ? 1 : 0,
          providerChanged ? 1 : 0,
          providerChanged ? 1 : 0,
          nextGen,
          now,
          sess.id,
        );

      published = this.ctx.appendEventInTx(
        sess.id,
        sess.turnCount,
        nextGen,
        "model_switch",
        {
          type: "model_switch",
          fromProvider: sess.provider,
          toProvider: nextProvider,
          model: params.model,
          effort: nextEffort,
        },
        now,
      );
    });

    if (published) this.ctx.eventBus.emitDurable(published);
    return this.deps.getSession(sess.id)!;
  }

  /**
   * Read-only pre-flight check verifying that a session is eligible to roll back to `targetTurn`.
   * Reused both before external side effects (e.g. `worktree.restore`) and inside `prepareRollback`.
   */
  public assertCanRollback(sessionId: string, targetTurn: number): SessionRecord {
    const sess = this.deps.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    if (sess.status === "closed" || sess.rolledOverTo !== null) {
      throw new GuardrailError(
        "SESSION_CLOSED",
        sess.rolledOverTo !== null
          ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo} and cannot be rolled back`
          : `Session ${sess.id} is closed and cannot be rolled back`,
      );
    }
    if (sess.status === "checkpointing") {
      throw new GuardrailError("CHECKPOINT_IN_PROGRESS", "Wait for active checkpoint barrier before rollback");
    }
    if (!Number.isInteger(targetTurn) || targetTurn < 0 || targetTurn > sess.turnCount) {
      throw new GuardrailError(
        "INVALID_ROLLBACK_TARGET",
        `targetTurn must be an integer between 0 and ${sess.turnCount} (got ${String(targetTurn)})`,
      );
    }
    return sess;
  }

  /**
   * Looks up the latest non-superseded Git checkpoint event recorded for `(sessionId, turnIndex)`.
   */
  public getLatestCheckpointForTurn(
    sessionId: string,
    turnIndex: number,
  ): { refName: string; commitOid?: string } | null {
    if (!Number.isInteger(turnIndex) || turnIndex < 0) return null;
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id = ? AND turn_index = ? AND kind = 'checkpoint' AND superseded = 0
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(sessionId, turnIndex) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as {
        refName?: unknown;
        commitOid?: unknown;
      };
      const refName = typeof parsed.refName === "string" ? parsed.refName.trim() : "";
      if (!refName) return null;
      const commitOid =
        typeof parsed.commitOid === "string" && parsed.commitOid.trim().length > 0
          ? parsed.commitOid.trim()
          : undefined;
      return commitOid ? { refName, commitOid } : { refName };
    } catch {
      return null;
    }
  }

  /**
   * Prepare session state for "Edit from here" rollback to turn N (including 0 for baseline).
   * Marks post-rollback events as superseded, removes their FTS5 entries, cancels active runs
   * (enqueuing a control-lane `node.cancel` when needed), retires stale outbox effects,
   * recomputes step_count/usage/plan projections, records a durable `rollback` event,
   * and increments generation so subsequent turns never collide with rolled-back turn indices.
   */
  public prepareRollback(params: {
    sessionId: string;
    targetTurn: number;
    supportsNativeRollback: boolean;
    refName?: string;
    restoredFiles?: number;
    removedExtraFiles?: string[];
    restoreSkippedReason?: RollbackSkipReason;
  }): SessionRecord {
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    let resolvedSessionId = params.sessionId;
    let enqueuedControlCancel = false;

    this.ctx.coreDb.transaction(() => {
      const sess = this.assertCanRollback(params.sessionId, params.targetTurn);
      resolvedSessionId = sess.id;
      const nextGen = sess.generation + 1;

      // Mark superseded events after targetTurn so continuing from a rolled-back turn never collides
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_events SET superseded = 1
           WHERE session_id = ? AND turn_index > ? AND superseded = 0`,
        )
        .run(sess.id, params.targetTurn);

      // Remove rolled-back turns from FTS5 index
      this.ctx.coreDb.db
        .prepare("DELETE FROM session_fts WHERE session_id = ? AND turn_index > ?")
        .run(sess.id, params.targetTurn);

      // Supersede any open browser_takeovers belonging to rolled-back turns (or unturned)
      this.ctx.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'superseded',
               resolved_by = COALESCE(resolved_by, 'system:rollback'),
               resolution_note = COALESCE(resolution_note, ?),
               updated_at = ?
           WHERE session_id = ?
             AND status IN ('waiting_human', 'in_progress')
             AND (turn_index IS NULL OR turn_index > ?)`,
        )
        .run(`Superseded by rollback to turn ${params.targetTurn}`, now, sess.id, params.targetTurn);

      // Supersede any pending decision_requests belonging to rolled-back turns (or unturned)
      this.ctx.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = 'superseded',
               answered_by = COALESCE(answered_by, 'system:rollback'),
               answered_at = COALESCE(answered_at, ?)
           WHERE session_id = ?
             AND status = 'pending'
             AND (turn_index IS NULL OR turn_index > ?)`,
        )
        .run(now, sess.id, params.targetTurn);

      // Supersede any pending approval_requests on this session
      this.ctx.coreDb.db
        .prepare(
          `UPDATE approval_requests
           SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
           WHERE session_id = ? AND status = 'pending'`,
        )
        .run(now, sess.id);

      // Cancel any pending steer recoveries belonging to rolled-back turns
      this.ctx.coreDb.db
        .prepare(
          `UPDATE pending_steer_recoveries
           SET status = 'cancelled'
           WHERE session_id = ? AND status IN ('pending', 'claiming') AND origin_turn > ?`,
        )
        .run(sess.id, params.targetTurn);

      // Detect whether an active run exists before cancelling jobs so we can emit a control-lane node.cancel
      const activeRunRow = this.ctx.coreDb.db
        .prepare(
          `SELECT 1 AS has_active FROM jobs
           WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled')
           LIMIT 1`,
        )
        .get(sess.id) as { has_active: number } | undefined;
      const hadActiveRun = Boolean(activeRunRow);

      // Cancel any in-flight, stalled, or interrupted_unknown jobs
      this.ctx.coreDb.db
        .prepare(
          `UPDATE jobs SET state = 'cancelled', error_text = 'rollback', finished_at = ?
           WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled', 'interrupted_unknown')`,
        )
        .run(now, sess.id);

      // Retire stale pending/inflight turn, approval, and checkpoint outbox effects
      this.ctx.coreDb.db
        .prepare(
          `UPDATE outbox_effects SET status = 'retired', last_error = 'rollback', updated_at = ?
           WHERE session_id = ?
             AND effect_type IN ('node.run_turn', 'policy.approval_resolve', 'git.checkpoint')
             AND status IN ('pending', 'inflight')`,
        )
        .run(now, sess.id);

      // If an active run was cancelled, enqueue a high-priority control-lane node.cancel in the same transaction
      if (hadActiveRun) {
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'node.cancel', ?, ?, 'pending', ?, ?)`,
          )
          .run(
            effId,
            sess.id,
            nextGen,
            sess.nodeId,
            JSON.stringify({ sessionId: sess.id, newGeneration: nextGen, reason: "rollback" }),
            now,
            now,
          );
        enqueuedControlCancel = true;
      }

      // Restore latest_plan_json from the last non-superseded plan_update at or before targetTurn
      const lastPlanRow = this.ctx.coreDb.db
        .prepare(
          `SELECT turn_index, payload_json, created_at
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'plan_update'
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as
        | { turn_index: number; payload_json: string; created_at: number }
        | undefined;

      let restoredPlanJson: string | null = null;
      if (lastPlanRow) {
        try {
          const payload = JSON.parse(lastPlanRow.payload_json) as Record<string, unknown>;
          if (payload.removed !== true) {
            const candidate =
              payload.snapshot && typeof payload.snapshot === "object"
                ? payload.snapshot
                : {
                    ...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
                    entries: Array.isArray(payload.entries) ? payload.entries : [],
                    ...(typeof payload.markdown === "string" && payload.markdown.trim().length > 0
                      ? { markdown: payload.markdown.slice(0, 16_384) }
                      : {}),
                    source: payload.source === "tool" ? "tool" : "acp",
                    turnIndex: Number(lastPlanRow.turn_index),
                    updatedAt: Number(lastPlanRow.created_at),
                  };
            const parsedPlan = SessionPlanSnapshotSchema.safeParse(candidate);
            if (
              parsedPlan.success &&
              (parsedPlan.data.entries.length > 0 ||
                (parsedPlan.data.markdown && parsedPlan.data.markdown.trim().length > 0))
            ) {
              restoredPlanJson = JSON.stringify(parsedPlan.data);
            }
          }
        } catch {
          restoredPlanJson = null;
        }
      }

      // Restore last_turn_input_tokens, last_turn_context_tokens, and peak_context_tokens
      // from the last non-superseded usage event at or before targetTurn (resetting to 0 if none, e.g. Turn 0).
      const lastUsageRow = this.ctx.coreDb.db
        .prepare(
          `SELECT payload_json
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'usage'
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as { payload_json: string } | undefined;

      let restoredInputTokens = 0;
      let restoredContextTokens = 0;
      if (lastUsageRow) {
        try {
          const p = JSON.parse(lastUsageRow.payload_json) as {
            peakContextTokens?: unknown;
            inputTokens?: unknown;
            cachedTokens?: unknown;
            outputTokens?: unknown;
          };
          const rawInput =
            typeof p.inputTokens === "number" && Number.isFinite(p.inputTokens)
              ? Math.max(0, Math.trunc(p.inputTokens))
              : 0;
          const cached =
            typeof p.cachedTokens === "number" && Number.isFinite(p.cachedTokens)
              ? Math.max(0, Math.trunc(p.cachedTokens))
              : 0;
          const output =
            typeof p.outputTokens === "number" && Number.isFinite(p.outputTokens)
              ? Math.max(0, Math.trunc(p.outputTokens))
              : 0;
          const effectiveInput = cached > rawInput ? rawInput + cached : rawInput;
          restoredInputTokens = effectiveInput;
          if (
            typeof p.peakContextTokens === "number" &&
            Number.isFinite(p.peakContextTokens) &&
            p.peakContextTokens > 0
          ) {
            restoredContextTokens = Math.trunc(p.peakContextTokens);
          } else {
            restoredContextTokens = Math.max(0, Math.trunc(Math.max(0, effectiveInput - cached) + output));
          }
        } catch {
          restoredInputTokens = 0;
          restoredContextTokens = 0;
        }
      }

      // Recompute parent step_count from non-superseded tool_call events at or before targetTurn
      // (excluding isolated provider-native subagent tool calls!)
      const toolCallRows = this.ctx.coreDb.db
        .prepare(
          `SELECT payload_json
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'tool_call'`,
        )
        .all(sess.id, params.targetTurn) as Array<{ payload_json: string }>;
      let restoredStepCount = 0;
      for (const row of toolCallRows) {
        try {
          const p = JSON.parse(row.payload_json) as { isSubagentTool?: unknown; callId?: unknown };
          if (p.isSubagentTool === true) continue;
          if (typeof p.callId === "string" && parseSubagentCallId(p.callId)) continue;
        } catch {
          // treat malformed payload conservatively as parent tool call
        }
        restoredStepCount += 1;
      }

      // Recompute inline session previews from non-superseded events at or before targetTurn
      const firstPreviewRow = this.ctx.coreDb.db
        .prepare(
          `SELECT payload_json FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0 AND kind = 'user_msg'
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as { payload_json: string } | undefined;
      let restoredFirstPreview: string | null = null;
      if (firstPreviewRow) {
        try {
          const p = JSON.parse(firstPreviewRow.payload_json) as { text?: unknown };
          if (typeof p.text === "string") {
            restoredFirstPreview = formatSessionPreviewText(p.text, 120);
          }
        } catch {
          restoredFirstPreview = null;
        }
      }
      const lastPreviewRow = this.ctx.coreDb.db
        .prepare(
          `SELECT kind, payload_json FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0
             AND kind IN ('user_msg', 'assistant_final', 'child_report')
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sess.id, params.targetTurn) as { kind: string; payload_json: string } | undefined;
      let restoredLastPreview: string | null = restoredFirstPreview;
      if (lastPreviewRow) {
        try {
          const p = JSON.parse(lastPreviewRow.payload_json) as { text?: unknown; finalText?: unknown };
          const rawText =
            lastPreviewRow.kind === "assistant_final"
              ? typeof p.finalText === "string"
                ? p.finalText
                : ""
              : typeof p.text === "string"
                ? p.text
                : "";
          const formatted = formatSessionPreviewText(rawText, 120);
          if (formatted) restoredLastPreview = formatted;
        } catch {
          // keep fallback
        }
      }

      this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions SET
             turn_count = ?,
             step_count = ?,
             generation = ?,
             status = 'idle',
             native_session_ref = CASE WHEN ? THEN native_session_ref ELSE NULL END,
             latest_plan_json = ?,
             last_turn_input_tokens = ?,
             last_turn_context_tokens = ?,
             peak_context_tokens = ?,
             first_user_preview = ?,
             last_message_preview = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.targetTurn,
          restoredStepCount,
          nextGen,
          params.supportsNativeRollback ? 1 : 0,
          restoredPlanJson,
          restoredInputTokens,
          restoredContextTokens,
          restoredContextTokens,
          restoredFirstPreview,
          restoredLastPreview,
          now,
          sess.id,
        );
      this.ctx.clearLiveStepState(sess.id);
      this.ctx.clearMutatingToolCallsForSessionInTx(sess.id);

      const trimmedRefName = params.refName?.trim();
      published = this.ctx.appendEventInTx(
        sess.id,
        params.targetTurn,
        nextGen,
        "rollback",
        {
          targetTurnIndex: params.targetTurn,
          previousTurnCount: sess.turnCount,
          ...(trimmedRefName ? { refName: trimmedRefName } : {}),
          ...(params.restoreSkippedReason ? { restoreSkippedReason: params.restoreSkippedReason } : {}),
          ...(params.restoredFiles !== undefined ? { restoredFiles: params.restoredFiles } : {}),
          ...(params.removedExtraFiles !== undefined ? { removedExtraFiles: params.removedExtraFiles } : {}),
          supportsNativeRollback: params.supportsNativeRollback,
        },
        now,
      );
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    if (enqueuedControlCancel) {
      this.ctx.notifyOutboxEnqueued("control");
    }

    return this.deps.getSession(resolvedSessionId)!;
  }

  public cancelSessionTree(
    sessionId: string,
    reason = "user_cancelled",
  ): {
    cancelledSessionIds: string[];
    affectedBatchParents: AffectedBatchParent[];
    cancelledExternalDelegationIds: string[];
  } {
    const target = this.deps.getSession(sessionId);
    if (!target) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);

    const now = Date.now();
    const cancelledSessionIds: string[] = [];
    const cancelledExternalDelegationIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    const published: DurableEventBroadcast[] = [];

    this.ctx.coreDb.transaction(() => {
      // Collect target + all delegation/rollover descendants in the same root tree,
      // stopping at independent sidechat and fork boundaries.
      const allInRoot = this.ctx.coreDb.db
        .prepare("SELECT id, parent_session_id, edge_kind, node_id, generation, turn_count FROM sessions WHERE root_session_id = ?")
        .all(target.rootSessionId) as Array<{
        id: string;
        parent_session_id: string | null;
        edge_kind: string;
        node_id: string;
        generation: number;
        turn_count: number;
      }>;

      const toCancel = new Set<string>([sessionId]);
      let added = true;
      while (added) {
        added = false;
        for (const s of allInRoot) {
          if (s.edge_kind === "sidechat" || s.edge_kind === "fork") continue;
          if (s.parent_session_id && toCancel.has(s.parent_session_id) && !toCancel.has(s.id)) {
            toCancel.add(s.id);
            added = true;
          }
        }
      }

      for (const s of allInRoot) {
        if (!toCancel.has(s.id)) continue;
        const nextGen = s.generation + 1;
        cancelledSessionIds.push(s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions
             SET generation = ?,
                 status = CASE
                            WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                            ELSE 'idle'
                          END,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(nextGen, now, s.id);
        this.ctx.clearLiveStepState(s.id);
        this.ctx.clearMutatingToolCallsForSessionInTx(s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE jobs SET state = 'cancelled', error_text = ?, finished_at = ?
             WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'stalled', 'checkpointing')`,
          )
          .run(reason, now, s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE outbox_effects SET status = 'retired', last_error = ?, updated_at = ?
             WHERE session_id = ? AND effect_type IN ('node.run_turn', 'git.checkpoint') AND status IN ('pending', 'inflight')`,
          )
          .run(reason, now, s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE delegation_batches SET status = 'cancelled', updated_at = ?
             WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
          )
          .run(now, s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE approval_requests
             SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
             WHERE session_id = ? AND status = 'pending'`,
          )
          .run(now, s.id);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE pending_steer_recoveries
             SET status = 'cancelled'
             WHERE session_id = ? AND status IN ('pending', 'claiming')`,
          )
          .run(s.id);

        // Cancel any active cross-Hub external delegations owned by this cancelled session
        // and enqueue best-effort remote cancellation outbox effects on the control lane.
        const activeExternalDelegations = this.ctx.coreDb.db
          .prepare(
            `SELECT id, remote_session_id, remote_hub_url, target_hub_label, target_profile
             FROM external_delegations
             WHERE parent_session_id = ? AND status IN ('pending', 'running')
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(s.id) as Array<{
          id: string;
          remote_session_id: string;
          remote_hub_url: string | null;
          target_hub_label: string;
          target_profile: string | null;
        }>;
        if (activeExternalDelegations.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE external_delegations
               SET status = 'cancelled',
                   summary = COALESCE(summary, ?),
                   updated_at = ?,
                   completed_at = COALESCE(completed_at, ?)
               WHERE parent_session_id = ? AND status IN ('pending', 'running')`,
            )
            .run(`Parent session cancelled (${reason})`, now, now, s.id);
          const insCancelRemote = this.ctx.coreDb.db.prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'federation.cancel_remote', ?, ?, 'pending', ?, ?)`,
          );
          for (const ext of activeExternalDelegations) {
            cancelledExternalDelegationIds.push(ext.id);
            const cancelRemoteEffId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            insCancelRemote.run(
              cancelRemoteEffId,
              s.id,
              nextGen,
              ext.remote_hub_url ?? ext.target_hub_label,
              JSON.stringify({
                externalDelegationId: ext.id,
                parentSessionId: s.id,
                remoteSessionId: ext.remote_session_id,
                remoteHubUrl: ext.remote_hub_url,
                targetHubLabel: ext.target_hub_label,
                targetProfile: ext.target_profile,
                reason,
              }),
              now,
              now,
            );
          }
        }

        const openTakeovers = this.ctx.coreDb.db
          .prepare(
            `SELECT id, node_id, profile_id, lease_id, turn_index
             FROM browser_takeovers
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(s.id) as Array<{
          id: string;
          node_id: string;
          profile_id: string;
          lease_id: string | null;
          turn_index: number | null;
        }>;
        if (openTakeovers.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE browser_takeovers
               SET status = 'cancelled',
                   resolved_by = 'system:session_cancel',
                   resolution_note = COALESCE(resolution_note, ?),
                   updated_at = ?
               WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
            )
            .run(reason, now, s.id);
          for (const tk of openTakeovers) {
            published.push(
              this.ctx.appendEventInTx(
                s.id,
                tk.turn_index ?? s.turn_count,
                nextGen,
                "browser_takeover_res",
                {
                  takeoverId: tk.id,
                  nodeId: tk.node_id,
                  profileId: tk.profile_id,
                  ...(tk.lease_id ? { leaseId: tk.lease_id } : {}),
                  status: "cancelled",
                  resolvedBy: "system:session_cancel",
                  resolutionNote: reason,
                },
                now,
              ),
            );
          }
        }

        const pendingDecisions = this.ctx.coreDb.db
          .prepare(
            `SELECT id, turn_index
             FROM decision_requests
             WHERE session_id = ? AND status = 'pending'
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(s.id) as Array<{ id: string; turn_index: number | null }>;
        if (pendingDecisions.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE decision_requests
               SET status = 'superseded',
                   answered_by = 'system:session_cancel',
                   answered_at = ?
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, s.id);
          for (const pd of pendingDecisions) {
            published.push(
              this.ctx.appendEventInTx(
                s.id,
                pd.turn_index ?? s.turn_count,
                nextGen,
                "decision_dismissed",
                {
                  decisionId: pd.id,
                  status: "superseded",
                  answeredBy: "system:session_cancel",
                  reason,
                },
                now,
              ),
            );
          }
        }

        // Emit high-priority 'control' lane cancel effect
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'node.cancel', ?, ?, 'pending', ?, ?)`,
          )
          .run(
            effId,
            s.id,
            nextGen,
            s.node_id,
            JSON.stringify({ sessionId: s.id, newGeneration: nextGen, reason }),
            now,
            now,
          );

        published.push(
          this.ctx.appendEventInTx(s.id, s.turn_count, nextGen, "job_state", { state: "cancelled", reason }, now),
        );
      }

      // Advance any surviving parent delegation batches awaiting one of the cancelled child sessions
      const disruptionReason = reason.toLowerCase().includes("cancel") ? reason : `cancelled: ${reason}`;
      for (const cancelledId of cancelledSessionIds) {
        rawAffectedParents.push(
          ...this.deps.advanceOpenBatchesForDisruptedChildInTx(cancelledId, disruptionReason, {
            excludeParentIds: toCancel,
          }),
        );
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    if (cancelledSessionIds.length > 0) {
      this.ctx.notifyOutboxEnqueued("control");
    }

    return {
      cancelledSessionIds,
      affectedBatchParents: this.deps.mergeAffectedBatchParents(rawAffectedParents),
      cancelledExternalDelegationIds,
    };
  }

  public detectStalledJobs(staleThresholdMs = 180_000, now = Date.now()): string[] {
    const cutoff = now - staleThresholdMs;
    const stalled = this.ctx.coreDb.db
      .prepare("SELECT id FROM jobs WHERE state = 'running' AND last_activity_at < ?")
      .all(cutoff) as Array<{ id: string }>;

    if (stalled.length === 0) return [];

    this.ctx.coreDb.transaction(() => {
      const upd = this.ctx.coreDb.db.prepare("UPDATE jobs SET state = 'stalled' WHERE id = ?");
      for (const row of stalled) {
        upd.run(row.id);
      }
    });
    return stalled.map((r) => r.id);
  }

  public getJob(jobId: string): JobRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation,
                permission_level, state, error_text, dismissed_at, created_at, finished_at
         FROM jobs WHERE id = ?`,
      )
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      sessionId: String(row.session_id),
      parentJobId: (row.parent_job_id as string | null) ?? null,
      cronJobId: (row.cron_job_id as string | null) ?? null,
      nodeId: String(row.node_id),
      generation: Number(row.generation),
      permissionLevel: String(row.permission_level) as PermissionLevel,
      state: String(row.state),
      errorText: (row.error_text as string | null) ?? null,
      dismissedAt:
        row.dismissed_at !== null && row.dismissed_at !== undefined ? Number(row.dismissed_at) : null,
      createdAt: Number(row.created_at),
      finishedAt:
        row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null,
    };
  }

  public listCronJobRuns(cronJobId: string, limit = 20): CronRunHistoryItem[] {
    const clampedLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(100, Math.trunc(limit)))
      : 20;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, run_id, session_id, state, created_at, finished_at, error_text
         FROM jobs
         WHERE cron_job_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(cronJobId, clampedLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const createdAt = Number(row.created_at);
      const finishedAt =
        row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null;
      const state = String(row.state);
      const startedAt = state === "queued" ? null : createdAt;
      const durationMs =
        finishedAt !== null ? Math.max(0, finishedAt - createdAt) : null;
      return {
        jobId: String(row.id),
        runId: String(row.run_id),
        sessionId: String(row.session_id),
        state,
        createdAt,
        startedAt,
        finishedAt,
        durationMs,
        errorText: (row.error_text as string | null) ?? null,
      };
    });
  }

  public dismissJob(jobId: string, now = Date.now()): boolean {
    const info = this.ctx.coreDb.db
      .prepare("UPDATE jobs SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ?")
      .run(now, jobId);
    return Number(info.changes) > 0;
  }

  public dismissFailedJobs(jobIds?: string[], now = Date.now()): number {
    if (jobIds !== undefined) {
      const uniqueIds = [...new Set(jobIds.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0) return 0;
      return this.ctx.coreDb.transaction(() => {
        const stmt = this.ctx.coreDb.db.prepare(
          `UPDATE jobs SET dismissed_at = ?
           WHERE id = ?
             AND state IN ('failed', 'stalled', 'interrupted_unknown')
             AND dismissed_at IS NULL`,
        );
        let dismissed = 0;
        for (const id of uniqueIds) {
          const info = stmt.run(now, id);
          dismissed += Number(info.changes);
        }
        return dismissed;
      });
    }
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE jobs SET dismissed_at = ?
         WHERE state IN ('failed', 'stalled', 'interrupted_unknown')
           AND dismissed_at IS NULL`,
      )
      .run(now);
    return Number(info.changes);
  }

  public listRecentFailedJobs(
    limit = 20,
    opts?: { includeDismissed?: boolean },
  ): FailedJobSummary[] {
    const dismissedFilter = opts?.includeDismissed ? "" : " AND j.dismissed_at IS NULL";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT j.id AS job_id, j.run_id, j.session_id, j.node_id, j.cron_job_id, j.error_text,
                j.dismissed_at, j.finished_at, j.created_at, s.bot_id, s.title
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         WHERE j.state IN ('failed', 'stalled', 'interrupted_unknown')${dismissedFilter}
         ORDER BY COALESCE(j.finished_at, j.created_at) DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      jobId: String(r.job_id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      botId: String(r.bot_id),
      nodeId: String(r.node_id),
      cronJobId: (r.cron_job_id as string | null) ?? null,
      sessionTitle: (r.title as string | null) ?? null,
      errorText: (r.error_text as string | null) ?? null,
      dismissedAt: r.dismissed_at !== null && r.dismissed_at !== undefined ? Number(r.dismissed_at) : null,
      finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
      createdAt: Number(r.created_at),
    }));
  }

  public listActiveFailedJobs(limit = 20): FailedJobSummary[] {
    return this.listRecentFailedJobs(limit, { includeDismissed: false });
  }
}
