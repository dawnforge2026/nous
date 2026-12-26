import { randomUUID } from "node:crypto";
import {
  classifyToolCategory,
  isToolCallMutating,
  type AcpExtensionEventPayload,
  type ApprovalDecision,
  type ApprovalRequest,
  type CanonicalTurnEvent,
  type PermissionLevel,
  type SessionPlanSnapshot,
  type SessionStatus,
  type ToolCategory,
} from "@nous/protocol";
import { buildCoreHandoffPrompt, type HandoffTurnSummary } from "../continuity.js";
import { CoreEventBus, type DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { deriveAutoSessionTitle, narrowPermissionLevel, sha256Json } from "./helpers.js";
import {
  GuardrailError,
  IdempotencyConflictError,
  type BotRecord,
  type JobsAutoDismissedNotification,
  type LiveStepUsage,
  type PendingApprovalSummary,
  type RolloverAssessment,
  type SessionRecord,
  type SubmitTurnParams,
  type SubmitTurnResult,
} from "./types.js";

export interface TurnServiceDeps {
  assessRollover(sessionId: string): RolloverAssessment;
  getBot(botId: string): BotRecord | null;
  getRootTreeTokenUsage(rootSessionId: string): number;
  getSession(sessionId: string): SessionRecord | null;
  prepareContinuityBrief(sessionId: string, opts?: { reason?: string; maxChars?: number }): Promise<string>;
  recordAcpExtensionEvent?(params: {
    sessionId: string;
    runId: string;
    generation: number;
    payload: AcpExtensionEventPayload;
    now?: number;
  }): { accepted: boolean; reason?: string };
  recordProviderSuccess?(target: { nodeId: string; provider: string; model: string }, now?: number): void;
  rolloverSessionInTx(params: {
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
    newRootSessionId?: string;
  };
  submitTurn(params: SubmitTurnParams): SubmitTurnResult;
}

export class TurnService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: TurnServiceDeps,
  ) {}

  /**
   * Async wrapper around `submitTurn` that invokes the optional Fast-Tier `generateContinuityBrief`
   * hook outside the SQLite transaction whenever a rollover is about to occur.
   */
  public async submitTurnAsync(params: SubmitTurnParams): Promise<SubmitTurnResult> {
    let precomputedContinuityBrief = params.precomputedContinuityBrief;
    if (!precomputedContinuityBrief && this.ctx.options.generateContinuityBrief) {
      const initialSess = this.deps.getSession(params.sessionId);
      if (initialSess && initialSess.status !== "closed") {
        const bot = this.deps.getBot(initialSess.botId);
        const rootTokens =
          bot && bot.tokenBudgetPerRoot > 0 ? this.deps.getRootTreeTokenUsage(initialSess.rootSessionId) : 0;
        const budgetExceeded = Boolean(bot && bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot);
        if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
          precomputedContinuityBrief = await this.deps.prepareContinuityBrief(initialSess.id, {
            reason: "budget_new_root",
          });
        } else if (!budgetExceeded) {
          const rollover = this.deps.assessRollover(initialSess.id);
          if (rollover.level === "hard_rollover") {
            precomputedContinuityBrief = await this.deps.prepareContinuityBrief(initialSess.id, {
              reason: rollover.reason ?? "hard_rollover",
            });
          }
        }
      }
    }
    return this.deps.submitTurn({
      ...params,
      ...(precomputedContinuityBrief ? { precomputedContinuityBrief } : {}),
    });
  }

  public submitTurn(params: SubmitTurnParams): SubmitTurnResult {
    const payloadHash = sha256Json({
      sessionId: params.sessionId,
      userPrompt: params.userPrompt,
      cwd: params.cwd ?? "",
    });

    const published: DurableEventBroadcast[] = [];

    const result = this.ctx.coreDb.transaction(() => {
      // 1. Check mutation_receipts idempotency
      const existing = this.ctx.coreDb.db
        .prepare("SELECT payload_hash, receipt_json FROM mutation_receipts WHERE caller_id = ? AND request_id = ?")
        .get(params.callerId, params.requestId) as
        | { payload_hash: string; receipt_json: string | null }
        | undefined;

      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new IdempotencyConflictError(params.callerId, params.requestId);
        }
        const saved = JSON.parse(existing.receipt_json ?? "{}") as {
          sessionId?: string;
          rolledOverFrom?: string;
          rolloverReason?: string;
          continuityBrief?: string;
          newRootSessionId?: string;
          handoffInjected?: boolean;
          runId: string;
          jobId: string;
          turnIndex: number;
          generation: number;
        };
        return {
          deduplicated: true,
          sessionId: saved.sessionId ?? params.sessionId,
          ...(saved.rolledOverFrom ? { rolledOverFrom: saved.rolledOverFrom } : {}),
          ...(saved.rolloverReason ? { rolloverReason: saved.rolloverReason } : {}),
          ...(saved.continuityBrief ? { continuityBrief: saved.continuityBrief } : {}),
          ...(saved.newRootSessionId ? { newRootSessionId: saved.newRootSessionId } : {}),
          ...(saved.handoffInjected ? { handoffInjected: saved.handoffInjected } : {}),
          runId: saved.runId,
          jobId: saved.jobId,
          turnIndex: saved.turnIndex,
          generation: saved.generation,
        };
      }

      const initialSess = this.deps.getSession(params.sessionId);
      if (!initialSess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      if (initialSess.status === "closed") {
        throw new GuardrailError("SESSION_CLOSED", `Session ${initialSess.id} is closed`);
      }

      const bot = this.deps.getBot(initialSess.botId)!;
      const effectivePermission = narrowPermissionLevel(params.permissionLevel, bot.permissionPolicy);
      const effectiveAcpPermissionPolicy = params.acpPermissionPolicy ?? bot.acpPermissionPolicy;

      const rootTokens = bot.tokenBudgetPerRoot > 0 ? this.deps.getRootTreeTokenUsage(initialSess.rootSessionId) : 0;
      const budgetExceeded = bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot;
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded !== true) {
        throw new GuardrailError(
          "ROOT_TOKEN_BUDGET_EXCEEDED",
          `Root session ${initialSess.rootSessionId} exceeded token budget (${rootTokens}/${bot.tokenBudgetPerRoot})`,
        );
      }

      const now = Date.now();
      let activeSess = initialSess;
      let rolledOverFrom: string | undefined;
      let rolloverReason: string | undefined;
      let continuityBrief: string | undefined;
      let newRootSessionId: string | undefined;
      let handoffInjected = false;
      let dispatchedUserPrompt = params.userPrompt;

      // 2. Budget-triggered fresh-root rollover (when explicitly allowed) OR normal Auto-Rollover
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
        const reason = "budget_new_root";
        const rolled = this.deps.rolloverSessionInTx({
          initialSess,
          reason,
          newRoot: true,
          now,
          precomputedBrief: params.precomputedContinuityBrief,
        });
        published.push(rolled.event);
        if (rolled.carriedPlanEvent) published.push(rolled.carriedPlanEvent);
        activeSess = rolled.successor;
        rolledOverFrom = initialSess.id;
        rolloverReason = reason;
        continuityBrief = rolled.brief;
        newRootSessionId = rolled.newRootSessionId;
        dispatchedUserPrompt = buildCoreHandoffPrompt({
          continuityBrief: rolled.brief,
          recentTurns: [],
          nextUserPrompt: params.userPrompt,
        });
        handoffInjected = true;
      } else {
        const rollover = this.deps.assessRollover(initialSess.id);
        if (rollover.level === "soft_warn") {
          published.push(
            this.ctx.appendEventInTx(
              initialSess.id,
              initialSess.turnCount,
              initialSess.generation,
              "rollover_warn",
              {
                windowRatio: rollover.windowRatio,
                stepCount: rollover.stepCount,
                reason: rollover.reason,
              },
              now,
            ),
          );
        } else if (rollover.level === "hard_rollover") {
          const reason = rollover.reason ?? "hard_rollover";
          const rolled = this.deps.rolloverSessionInTx({
            initialSess,
            reason,
            newRoot: false,
            now,
            precomputedBrief: params.precomputedContinuityBrief,
          });
          published.push(rolled.event);
          if (rolled.carriedPlanEvent) published.push(rolled.carriedPlanEvent);
          activeSess = rolled.successor;
          rolledOverFrom = initialSess.id;
          rolloverReason = reason;
          continuityBrief = rolled.brief;
          dispatchedUserPrompt = buildCoreHandoffPrompt({
            continuityBrief: rolled.brief,
            recentTurns: [],
            nextUserPrompt: params.userPrompt,
          });
          handoffInjected = true;
        }
      }

      // 3. Cross-Provider / Non-Native-Rollback Handoff: when !nativeSessionRef and either
      //    turnCount > 0 or a carried continuityBrief exists (e.g. rollover successor Turn-1 retry).
      if (
        !rolledOverFrom &&
        !activeSess.nativeSessionRef &&
        (activeSess.turnCount > 0 || Boolean(activeSess.continuityBrief?.trim()))
      ) {
        const recentRows = this.ctx.coreDb.db
          .prepare(
            `SELECT turn_index, kind, payload_json
             FROM session_events
             WHERE session_id = ?
               AND superseded = 0
               AND kind IN ('user_msg', 'child_report', 'assistant_final')
             ORDER BY seq DESC
             LIMIT 16`,
          )
          .all(activeSess.id) as Array<{
          turn_index: number;
          kind: string;
          payload_json: string;
        }>;
        recentRows.reverse();

        const recentTurns: HandoffTurnSummary[] = [];
        for (const row of recentRows) {
          let p: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(row.payload_json) as unknown;
            if (parsed && typeof parsed === "object") {
              p = parsed as Record<string, unknown>;
            }
          } catch {
            continue;
          }
          const turnIndex = Number(row.turn_index);
          if ((row.kind === "user_msg" || row.kind === "child_report") && typeof p.text === "string") {
            recentTurns.push({ turnIndex, role: "user", text: p.text });
          } else if (row.kind === "assistant_final" && typeof p.finalText === "string") {
            recentTurns.push({ turnIndex, role: "assistant", text: p.finalText });
          }
        }
        dispatchedUserPrompt = buildCoreHandoffPrompt({
          continuityBrief: activeSess.continuityBrief,
          recentTurns,
          nextUserPrompt: params.userPrompt,
        });
        handoffInjected = true;
        published.push(
          this.ctx.appendEventInTx(
            activeSess.id,
            activeSess.turnCount,
            activeSess.generation,
            "cross_provider_handoff",
            {
              provider: activeSess.provider,
              model: activeSess.model,
              includedTurns: recentTurns.slice(-8).length,
            },
            now,
          ),
        );
      }

      const nextTurn = activeSess.turnCount + 1;
      const runId = `run_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const jobId = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const effectId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const effectiveCwd = params.cwd?.trim() || activeSess.worktreePath || bot.homeDir;
      const eventKind = params.eventKind ?? "user_msg";
      const autoTitle =
        !activeSess.title && eventKind !== "child_report"
          ? deriveAutoSessionTitle(params.userPrompt)
          : null;

      // Update session projection (auto-fill readable title on first human turn when unset)
      this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions SET status = 'running', turn_count = ?, title = COALESCE(title, ?), updated_at = ? WHERE id = ?`,
        )
        .run(nextTurn, autoTitle, now, activeSess.id);

      const resolvedCronJobId =
        params.cronJobId?.trim() ||
        (params.callerId.startsWith("cron:") ? params.callerId.slice("cron:".length).trim() : "") ||
        (activeSess.entityKey?.startsWith("cron:")
          ? activeSess.entityKey.slice("cron:".length).trim()
          : "") ||
        null;

      // Insert job projection (bound to its own turn permission_level so queued turns cannot escalate in-flight turns)
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO jobs (id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          jobId,
          runId,
          activeSess.id,
          params.parentJobId ?? null,
          resolvedCronJobId,
          activeSess.nodeId,
          activeSess.generation,
          effectivePermission,
          now,
          now,
        );

      // Auto-supersede any pending decision cards if the owner replies directly in the session chat
      const isDirectOwnerReply =
        eventKind === "user_msg" &&
        !params.callerId.startsWith("hub:decision_resume") &&
        !params.callerId.startsWith("hub:browser_takeover") &&
        !params.callerId.startsWith("cron:");
      if (isDirectOwnerReply) {
        const pendingDecisions = this.ctx.coreDb.db
          .prepare(
            `SELECT id, turn_index FROM decision_requests
             WHERE session_id = ? AND status = 'pending'
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(activeSess.id) as Array<{ id: string; turn_index: number | null }>;
        if (pendingDecisions.length > 0) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE decision_requests
               SET status = 'superseded',
                   answered_by = 'owner:direct_reply',
                   answered_at = ?
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, activeSess.id);
          for (const pd of pendingDecisions) {
            published.push(
              this.ctx.appendEventInTx(
                activeSess.id,
                pd.turn_index ?? activeSess.turnCount,
                activeSess.generation,
                "decision_dismissed",
                {
                  decisionId: pd.id,
                  status: "superseded",
                  answeredBy: "owner:direct_reply",
                  reason: "owner_direct_reply",
                },
                now,
              ),
            );
          }
        }
      }

      // Append durable prompt event (`user_msg` or `child_report`) + index in FTS5
      published.push(
        this.ctx.appendEventInTx(
          activeSess.id,
          nextTurn,
          activeSess.generation,
          eventKind,
          {
            ...(params.eventMeta ?? {}),
            text: params.userPrompt,
            permissionLevel: effectivePermission,
            ...(params.artifacts && params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
          },
          now,
        ),
      );
      this.ctx.indexFtsInTx(
        activeSess.id,
        activeSess.botId,
        nextTurn,
        eventKind === "child_report" ? "child_report" : "user",
        params.userPrompt,
      );

      // Enqueue outbox effect in 'turn' lane
      const cleanContextUpdate =
        typeof params.systemContextUpdate === "string" && params.systemContextUpdate.trim().length > 0
          ? params.systemContextUpdate
          : undefined;
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
           VALUES (?, 'turn', ?, ?, ?, 'node.run_turn', ?, ?, 'pending', ?, ?)`,
        )
        .run(
          effectId,
          activeSess.id,
          runId,
          activeSess.generation,
          activeSess.nodeId,
          JSON.stringify({
            runId,
            jobId,
            sessionId: activeSess.id,
            generation: activeSess.generation,
            provider: activeSess.provider,
            model: activeSess.model,
            effort: activeSess.effort,
            nativeSessionRef: activeSess.nativeSessionRef ?? undefined,
            cwd: effectiveCwd,
            worktreeId: activeSess.worktreeId ?? undefined,
            systemPrompt: params.systemPrompt,
            ...(cleanContextUpdate ? { systemContextUpdate: cleanContextUpdate } : {}),
            userPrompt: dispatchedUserPrompt,
            artifacts: params.artifacts ?? [],
            permissionLevel: effectivePermission,
            ...(effectiveAcpPermissionPolicy ? { acpPermissionPolicy: effectiveAcpPermissionPolicy } : {}),
            mcpServers: params.mcpServers ?? [],
            useSandbox: params.useSandbox ?? false,
          }),
          now,
          now,
        );

      const receipt = {
        sessionId: activeSess.id,
        ...(rolledOverFrom ? { rolledOverFrom } : {}),
        ...(rolloverReason ? { rolloverReason } : {}),
        ...(continuityBrief ? { continuityBrief } : {}),
        ...(newRootSessionId ? { newRootSessionId } : {}),
        ...(handoffInjected ? { handoffInjected } : {}),
        runId,
        jobId,
        turnIndex: nextTurn,
        generation: activeSess.generation,
      };
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO mutation_receipts (caller_id, request_id, method, payload_hash, state, receipt_json, created_at)
           VALUES (?, ?, 'session.submit_turn', ?, 'completed', ?, ?)`,
        )
        .run(params.callerId, params.requestId, payloadHash, JSON.stringify(receipt), now);

      return { deduplicated: false, ...receipt };
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }

    return result;
  }

  /**
   * Records in-memory mid-turn `step_usage` for a running session and emits it over the ephemeral
   * EventBus hot path (NEVER writes a row to SQLite `session_events`).
   */
  public recordLiveStepUsage(
    sessionId: string,
    usage: Omit<LiveStepUsage, "sessionId"> & { sessionId?: string },
  ): LiveStepUsage | null {
    const sess = this.deps.getSession(sessionId);
    if (!sess) return null;
    if (usage.generation !== undefined && usage.generation < sess.generation) {
      return null;
    }

    const now = usage.updatedAt ?? Date.now();
    const rawIn = Math.max(0, Math.trunc(Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0));
    const cachedTokens = Math.max(0, Math.trunc(Number.isFinite(usage.cachedTokens) ? usage.cachedTokens : 0));
    const inputTokens = cachedTokens > rawIn ? rawIn + cachedTokens : rawIn;
    const uncachedInputTokens = Math.max(
      0,
      Number.isFinite(usage.uncachedInputTokens)
        ? Math.trunc(usage.uncachedInputTokens)
        : inputTokens - cachedTokens,
    );
    const outputTokens = Math.max(0, Math.trunc(Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0));
    const currentContextTokens = Math.max(
      0,
      Math.trunc(Number.isFinite(usage.currentContextTokens) ? usage.currentContextTokens : 0),
    );

    const prev = this.ctx.liveStepUsageBySession.get(sessionId);
    const sameRun = prev && (!usage.runId || !prev.runId || prev.runId === usage.runId);
    const peakContextTokens = Math.max(
      sameRun ? prev.peakContextTokens : 0,
      usage.peakContextTokens !== undefined && Number.isFinite(usage.peakContextTokens)
        ? Math.max(0, Math.trunc(usage.peakContextTokens))
        : 0,
      currentContextTokens,
    );

    const entry: LiveStepUsage & { peakContextTokens: number; updatedAt: number } = {
      sessionId,
      rootSessionId: usage.rootSessionId ?? sess.rootSessionId,
      runId: usage.runId ?? prev?.runId ?? "",
      generation: usage.generation ?? sess.generation,
      inputTokens,
      cachedTokens,
      uncachedInputTokens,
      outputTokens,
      currentContextTokens,
      peakContextTokens,
      ...(usage.turnIndex !== undefined ? { turnIndex: usage.turnIndex } : {}),
      ...(usage.stepIndex !== undefined ? { stepIndex: usage.stepIndex } : {}),
      updatedAt: now,
    };
    this.ctx.liveStepUsageBySession.set(sessionId, entry);

    this.ctx.eventBus.emitDelta({
      sessionId,
      rootSessionId: sess.rootSessionId,
      runId: entry.runId ?? "",
      generation: entry.generation ?? sess.generation,
      delta: {
        type: "step_usage",
        inputTokens,
        cachedTokens,
        uncachedInputTokens,
        outputTokens,
        currentContextTokens,
        ...(entry.turnIndex !== undefined ? { turnIndex: entry.turnIndex } : {}),
        ...(entry.stepIndex !== undefined ? { stepIndex: entry.stepIndex } : {}),
      },
      timestamp: now,
    });

    return { ...entry };
  }

  public getLiveStepUsage(sessionId: string): LiveStepUsage | null {
    const entry = this.ctx.liveStepUsageBySession.get(sessionId);
    return entry ? { ...entry } : null;
  }

  public clearLiveStepUsage(sessionId: string): void {
    this.ctx.liveStepUsageBySession.delete(sessionId);
  }

  public ingestTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
  }): { accepted: boolean; reason?: string } {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) return { accepted: false, reason: "session_not_found" };

    // Strict Generation Fencing: drop stale events from superseded/cancelled runs
    if (params.generation < sess.generation) {
      return { accepted: false, reason: "stale_generation" };
    }

    const now = Date.now();

    // ACP extension events: routed through FailoverService for redaction, 8 KiB cap, hot/cold split & dedup
    if (params.event.type === "acp_extension" && this.deps.recordAcpExtensionEvent) {
      this.ctx.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);
      const { type: _t, ...payload } = params.event;
      const extRes = this.deps.recordAcpExtensionEvent({
        sessionId: params.sessionId,
        runId: params.runId,
        generation: params.generation,
        payload,
        now,
      });
      return { accepted: extRes.accepted, ...(extRes.reason ? { reason: extRes.reason } : {}) };
    }

    // Hot path: ephemeral deltas & live step_usage NEVER write to SQLite session_events!
    if (CoreEventBus.isEphemeralDelta(params.event)) {
      this.ctx.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);
      if (params.event.type === "step_usage") {
        this.recordLiveStepUsage(params.sessionId, {
          rootSessionId: sess.rootSessionId,
          runId: params.runId,
          generation: params.generation,
          inputTokens: params.event.inputTokens,
          cachedTokens: params.event.cachedTokens,
          uncachedInputTokens: params.event.uncachedInputTokens,
          outputTokens: params.event.outputTokens,
          currentContextTokens: params.event.currentContextTokens,
          turnIndex: params.event.turnIndex ?? sess.turnCount,
          stepIndex: params.event.stepIndex,
          updatedAt: now,
        });
      } else {
        this.ctx.eventBus.emitDelta({
          sessionId: params.sessionId,
          rootSessionId: sess.rootSessionId,
          runId: params.runId,
          generation: params.generation,
          delta: params.event,
          timestamp: now,
        });
      }
      return { accepted: true };
    }

    const published: DurableEventBroadcast[] = [];
    const autoDismissed: JobsAutoDismissedNotification[] = [];
    this.ctx.coreDb.transaction(() => {
      // Re-verify generation inside write lock
      const locked = this.deps.getSession(params.sessionId);
      if (!locked || params.generation < locked.generation) return;

      this.ctx.coreDb.db
        .prepare("UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?")
        .run(now, params.runId);

      const ev = params.event;
      switch (ev.type) {
        case "tool_start": {
          const toolCategory: ToolCategory = ev.toolCategory ?? classifyToolCategory(ev.name);
          if (isToolCallMutating({ name: ev.name, toolCategory })) {
            let mutSet = this.ctx.mutatingToolCallsByRun.get(params.runId);
            if (!mutSet) {
              mutSet = new Set<string>();
              this.ctx.mutatingToolCallsByRun.set(params.runId, mutSet);
            }
            mutSet.add(ev.callId);
          }
          this.ctx.coreDb.db
            .prepare("UPDATE sessions SET step_count = step_count + 1, updated_at = ? WHERE id = ?")
            .run(now, locked.id);
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_call",
              { ...ev, toolCategory },
              now,
            ),
          );
          break;
        }

        case "tool_end":
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_result",
              ev,
              now,
              ev.durationMs,
            ),
          );
          break;

        case "usage": {
          // Ensure canonical total-input semantics even if a legacy/custom emitter sends uncached inputTokens < cachedTokens
          const effectiveInputTokens =
            ev.cachedTokens > ev.inputTokens ? ev.inputTokens + ev.cachedTokens : ev.inputTokens;
          const liveSnapshot = this.ctx.liveStepUsageBySession.get(locked.id);
          const livePeak =
            liveSnapshot && (!liveSnapshot.runId || liveSnapshot.runId === params.runId) && liveSnapshot.peakContextTokens > 0
              ? liveSnapshot.peakContextTokens
              : undefined;
          // Single-call context occupancy for rollover assessment (never divide cumulative cached gross input by window)
          const contextOccupancyTokens =
            typeof ev.peakContextTokens === "number" && Number.isFinite(ev.peakContextTokens) && ev.peakContextTokens > 0
              ? Math.trunc(ev.peakContextTokens)
              : livePeak !== undefined
                ? livePeak
                : Math.max(0, effectiveInputTokens - ev.cachedTokens) + ev.outputTokens;
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 last_turn_input_tokens = ?,
                 last_turn_context_tokens = ?,
                 peak_context_tokens = ?,
                 total_input_tokens = total_input_tokens + ?,
                 total_cached_tokens = total_cached_tokens + ?,
                 total_output_tokens = total_output_tokens + ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              effectiveInputTokens,
              contextOccupancyTokens,
              contextOccupancyTokens,
              effectiveInputTokens,
              ev.cachedTokens,
              ev.outputTokens,
              now,
              locked.id,
            );
          // Clear in-memory live step usage now that durable turn usage is committed (prevents double-counting)
          this.ctx.liveStepUsageBySession.delete(locked.id);
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "usage",
              { ...ev, inputTokens: effectiveInputTokens, peakContextTokens: contextOccupancyTokens },
              now,
            ),
          );
          break;
        }

        case "plan_update": {
          const trimmedMarkdown =
            typeof ev.markdown === "string" && ev.markdown.trim().length > 0
              ? ev.markdown.slice(0, 16_384)
              : undefined;
          const normalizedPlanId =
            typeof ev.planId === "string" && ev.planId.trim().length > 0
              ? ev.planId.trim().slice(0, 128)
              : undefined;
          const normalizedEntries = ev.entries.slice(0, 64).map((entry) => ({
            content: entry.content.slice(0, 512),
            status: entry.status,
            priority: entry.priority ?? "medium",
            ...(entry.activeForm ? { activeForm: entry.activeForm.slice(0, 256) } : {}),
          }));
          const source = ev.source ?? "acp";
          const shouldClear = ev.removed === true || (normalizedEntries.length === 0 && !trimmedMarkdown);
          const snapshot: SessionPlanSnapshot | null = shouldClear
            ? null
            : {
                ...(normalizedPlanId ? { planId: normalizedPlanId } : {}),
                entries: normalizedEntries,
                ...(trimmedMarkdown ? { markdown: trimmedMarkdown } : {}),
                source,
                turnIndex: locked.turnCount,
                updatedAt: now,
              };
          this.ctx.coreDb.db
            .prepare("UPDATE sessions SET latest_plan_json = ?, updated_at = ? WHERE id = ?")
            .run(snapshot ? JSON.stringify(snapshot) : null, now, locked.id);
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "plan_update",
              {
                ...ev,
                ...(normalizedPlanId ? { planId: normalizedPlanId } : {}),
                entries: normalizedEntries,
                ...(trimmedMarkdown ? { markdown: trimmedMarkdown } : {}),
                source,
                snapshot,
              },
              now,
            ),
          );
          break;
        }

        case "done": {
          const checkpointWorktreePath = params.worktreePath ?? locked.worktreePath ?? undefined;
          const needsCheckpoint = Boolean(checkpointWorktreePath);
          const nextStatus: SessionStatus = needsCheckpoint
            ? "checkpointing"
            : locked.archived
              ? "closed"
              : "idle";
          const nextJobState = needsCheckpoint ? "checkpointing" : "succeeded";

          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 status = ?,
                 native_session_ref = COALESCE(?, native_session_ref),
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStatus, ev.nativeSessionRef ?? null, now, locked.id);
          this.ctx.liveStepUsageBySession.delete(locked.id);

          this.ctx.coreDb.db
            .prepare(
              `UPDATE jobs SET state = ?, finished_at = CASE WHEN ? = 'succeeded' THEN ? ELSE finished_at END
               WHERE run_id = ?`,
            )
            .run(nextJobState, nextJobState, now, params.runId);
          if (nextJobState === "succeeded") {
            const cleared = this.ctx.autoDismissPriorFailedJobsInTx({
              sessionId: locked.id,
              runId: params.runId,
              now,
            });
            if (cleared.dismissedCount > 0) {
              autoDismissed.push(cleared);
            }
          }

          this.ctx.coreDb.db
            .prepare("UPDATE outbox_effects SET status = 'done', updated_at = ? WHERE run_id = ? AND effect_type = 'node.run_turn'")
            .run(now, params.runId);
          this.ctx.mutatingToolCallsByRun.delete(params.runId);
          this.deps.recordProviderSuccess?.(
            { nodeId: locked.nodeId, provider: locked.provider, model: locked.model },
            now,
          );

          published.push(
            this.ctx.appendEventInTx(locked.id, locked.turnCount, params.generation, "assistant_final", ev, now),
          );
          if (ev.finalText.trim().length > 0) {
            this.ctx.indexFtsInTx(locked.id, locked.botId, locked.turnCount, "assistant", ev.finalText);
          }

          if (needsCheckpoint && checkpointWorktreePath) {
            const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            this.ctx.coreDb.db
              .prepare(
                `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
                 VALUES (?, 'checkpoint', ?, ?, ?, 'git.checkpoint', ?, ?, 'pending', ?, ?)`,
              )
              .run(
                effId,
                locked.id,
                params.runId,
                params.generation,
                locked.nodeId,
                JSON.stringify({
                  sessionId: locked.id,
                  runId: params.runId,
                  worktreePath: checkpointWorktreePath,
                  turnIndex: locked.turnCount,
                }),
                now,
                now,
              );
          }
          break;
        }

        case "checkpoint":
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ? AND status = 'checkpointing'`,
            )
            .run(now, locked.id);
          const cpJobInfo = this.ctx.coreDb.db
            .prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE run_id = ? AND state = 'checkpointing'")
            .run(now, params.runId);
          if (Number(cpJobInfo.changes) > 0) {
            const cleared = this.ctx.autoDismissPriorFailedJobsInTx({
              sessionId: locked.id,
              runId: params.runId,
              now,
            });
            if (cleared.dismissedCount > 0) {
              autoDismissed.push(cleared);
            }
          }
          published.push(
            this.ctx.appendEventInTx(locked.id, ev.turnIndex, params.generation, "checkpoint", ev, now),
          );
          break;

        case "error":
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(now, locked.id);
          this.ctx.liveStepUsageBySession.delete(locked.id);
          this.ctx.mutatingToolCallsByRun.delete(params.runId);
          this.ctx.coreDb.db
            .prepare("UPDATE jobs SET state = 'failed', error_text = ?, finished_at = ? WHERE run_id = ?")
            .run(ev.message, now, params.runId);
          this.ctx.coreDb.db
            .prepare("UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE run_id = ? AND effect_type = 'node.run_turn'")
            .run(ev.message, now, params.runId);
          published.push(
            this.ctx.appendEventInTx(locked.id, locked.turnCount, params.generation, "error", ev, now),
          );
          break;

        default:
          published.push(
            this.ctx.appendEventInTx(locked.id, locked.turnCount, params.generation, ev.type, ev, now),
          );
          break;
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.ctx.emitJobsAutoDismissed(item);
    }

    return { accepted: true };
  }

  public recordApprovalRequest(req: ApprovalRequest): boolean {
    const sess = this.deps.getSession(req.sessionId);
    if (!sess || req.generation < sess.generation) return false;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET status = 'awaiting_approval', updated_at = ? WHERE id = ?")
        .run(now, sess.id);
      this.ctx.coreDb.db
        .prepare("UPDATE jobs SET state = 'waiting_approval', last_activity_at = ? WHERE run_id = ?")
        .run(now, req.runId);
      published = this.ctx.appendEventInTx(
        sess.id,
        sess.turnCount,
        req.generation,
        "approval_req",
        req,
        now,
      );
    });
    if (published) this.ctx.eventBus.emitDurable(published);
    return true;
  }

  public resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
    reason?: string;
    dispatchToNode?: boolean;
  }): { generation: number; nodeId: string } {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'awaiting_approval'")
        .run(now, sess.id);
      this.ctx.coreDb.db
        .prepare("UPDATE jobs SET state = 'running', last_activity_at = ? WHERE session_id = ? AND state = 'waiting_approval'")
        .run(now, sess.id);

      const resolution = {
        approvalId: params.approvalId,
        sessionId: sess.id,
        generation: sess.generation,
        decision: params.decision,
        resolvedBy: params.resolvedBy,
        reason: params.reason,
        resolvedAt: now,
      };
      published = this.ctx.appendEventInTx(
        sess.id,
        sess.turnCount,
        sess.generation,
        "approval_res",
        resolution,
        now,
      );

      if (params.dispatchToNode !== false) {
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'control', ?, ?, 'policy.approval_resolve', ?, ?, 'pending', ?, ?)`,
          )
          .run(effId, sess.id, sess.generation, sess.nodeId, JSON.stringify(resolution), now, now);
      }
    });

    if (published) this.ctx.eventBus.emitDurable(published);
    return { generation: sess.generation, nodeId: sess.nodeId };
  }

  /**
   * Lists unresolved L2 approval requests across all non-closed sessions for the Needs You inbox.
   */
  public listPendingApprovals(limit = 50): PendingApprovalSummary[] {
    const reqRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.created_at, s.bot_id, s.node_id, s.title, s.status, s.generation, e.generation AS ev_generation
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.kind = 'approval_req' AND e.superseded = 0 AND s.status != 'closed'
         ORDER BY e.seq DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 3, 100)) as Array<Record<string, unknown>>;

    if (reqRows.length === 0) return [];

    const resRows = this.ctx.coreDb.db
      .prepare("SELECT payload_json FROM session_events WHERE kind = 'approval_res'")
      .all() as Array<{ payload_json: string }>;
    const resolvedIds = new Set<string>();
    for (const r of resRows) {
      try {
        const p = JSON.parse(r.payload_json) as { approvalId?: string };
        if (p.approvalId) resolvedIds.add(p.approvalId);
      } catch {
        // ignore malformed json
      }
    }

    const out: PendingApprovalSummary[] = [];
    const seen = new Set<string>();
    for (const row of reqRows) {
      // Ignore approvals superseded by a newer generation (e.g. cancelled/rolled back)
      if (Number(row.ev_generation) < Number(row.generation)) continue;
      try {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const approvalId = String(p.approvalId ?? "");
        if (!approvalId || resolvedIds.has(approvalId) || seen.has(approvalId)) continue;
        seen.add(approvalId);
        out.push({
          approvalId,
          sessionId: String(row.session_id),
          botId: String(row.bot_id),
          nodeId: String(row.node_id),
          sessionTitle: (row.title as string | null) ?? null,
          toolName: String(p.toolName ?? "tool"),
          summary: String(p.summary ?? ""),
          ...(typeof p.commandPreview === "string" ? { commandPreview: p.commandPreview } : {}),
          ...(typeof p.matchedRule === "string" && p.matchedRule.trim().length > 0
            ? { matchedRule: p.matchedRule }
            : {}),
          ...(typeof p.matchedSnippet === "string" && p.matchedSnippet.trim().length > 0
            ? { matchedSnippet: p.matchedSnippet }
            : {}),
          level: String(p.level ?? "L2"),
          ...(typeof p.source === "string" ? { source: p.source } : {}),
          ...(p.rawInput !== undefined ? { rawInput: p.rawInput } : {}),
          createdAt: Number(row.created_at),
        });
        if (out.length >= limit) break;
      } catch {
        // ignore malformed json
      }
    }
    return out;
  }

  public getActiveRun(sessionId: string): {
    runId: string;
    jobId: string;
    nodeId: string;
    generation: number;
    state: string;
  } | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, run_id, node_id, generation, state FROM jobs
         WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | { id: string; run_id: string; node_id: string; generation: number; state: string }
      | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      jobId: row.id,
      nodeId: row.node_id,
      generation: row.generation,
      state: row.state,
    };
  }

  public recordSteerEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    mode: string;
    artifacts?: unknown[];
  }): DurableEventBroadcast | null {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) return null;
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      published = this.ctx.appendEventInTx(
        sess.id,
        sess.turnCount,
        params.generation,
        "user_steer",
        {
          runId: params.runId,
          text: params.text,
          mode: params.mode,
          ...(params.artifacts && params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
        },
        now,
      );
    });
    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    return published;
  }

  /**
   * Appends a durable `error` event to a session inside a transaction and emits it on `eventBus`
   * so Hub-side orchestration failures (such as budget-blocked child wakeups) remain visible.
   */
  public recordSessionErrorEvent(
    sessionId: string,
    params: {
      code: string;
      message: string;
      turnIndex?: number;
      retryable?: boolean;
      meta?: Record<string, unknown>;
    },
  ): DurableEventBroadcast | null {
    const sess = this.deps.getSession(sessionId);
    if (!sess) return null;
    const now = Date.now();
    const turnIndex =
      typeof params.turnIndex === "number" && Number.isFinite(params.turnIndex) && params.turnIndex >= 0
        ? Math.trunc(params.turnIndex)
        : sess.turnCount;
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      const locked = this.deps.getSession(sessionId);
      if (!locked) return;
      published = this.ctx.appendEventInTx(
        locked.id,
        turnIndex,
        locked.generation,
        "error",
        {
          ...(params.meta ?? {}),
          type: "error",
          code: params.code,
          message: params.message,
          retryable: params.retryable ?? false,
        },
        now,
      );
    });
    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    return published;
  }

  /**
   * Returns the active turn's effective permission level (bound to the currently executing job
   * so a later queued owner `L1` message can NEVER escalate an in-flight non-owner `L0` turn),
   * falling back to the oldest queued job, latest `user_msg`, or the session's Bot policy.
   */
  public getSessionEffectivePermission(sessionId: string): PermissionLevel {
    const activeJob = this.ctx.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state IN ('running', 'waiting_approval')
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (
      activeJob?.permission_level === "L0" ||
      activeJob?.permission_level === "L1" ||
      activeJob?.permission_level === "L2"
    ) {
      return activeJob.permission_level;
    }

    const queuedJob = this.ctx.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state = 'queued'
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (
      queuedJob?.permission_level === "L0" ||
      queuedJob?.permission_level === "L1" ||
      queuedJob?.permission_level === "L2"
    ) {
      return queuedJob.permission_level;
    }

    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind = 'user_msg'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { payload_json: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.payload_json) as { permissionLevel?: PermissionLevel };
      if (parsed.permissionLevel === "L0" || parsed.permissionLevel === "L1" || parsed.permissionLevel === "L2") {
        return parsed.permissionLevel;
      }
    }
    const sess = this.deps.getSession(sessionId);
    const bot = sess ? this.deps.getBot(sess.botId) : null;
    return bot?.permissionPolicy ?? "L0";
  }
}
