import { randomUUID } from "node:crypto";
import {
  ArtifactRefSchema,
  clampPermissionMode,
  classifyToolCategory,
  CLIENT_MESSAGE_ID_MAX_CHARS,
  deriveSidechatTitle,
  isToolCallMutating,
  MAX_ERROR_PARTIAL_TEXT_CHARS,
  parseSubagentCallId,
  permissionModeToLegacyAcpPolicy,
  permissionModeToLegacyLevel,
  resolveLegacyPermissionMode,
  type AcpExtensionEventPayload,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalRiskTier,
  type ArtifactRef,
  type CanonicalTurnEvent,
  type PermissionLevel,
  type SessionEdgeKind,
  type SessionPermissionMode,
  type SessionPlanSnapshot,
  type SessionStatus,
  type ToolCategory,
} from "@nous/protocol";
import {
  buildCoreHandoffPrompt,
  redactContinuitySecrets,
  type HandoffTurnSummary,
} from "../continuity.js";
import { CoreEventBus, type DurableEventBroadcast } from "../event-bus.js";
import type { TurnBudgetEvaluation } from "./cost-budgets.js";
import type { LiveStepFlushState, OrchestratorContext } from "./context.js";
import {
  deriveAutoSessionTitle,
  formatSessionPreviewText,
  narrowPermissionLevel,
  normalizeComparableWorkspacePath,
  sha256Json,
} from "./helpers.js";
import {
  DEFAULT_LIVE_USAGE_FLUSH_INTERVAL_MS,
  DEFAULT_LIVE_USAGE_FLUSH_STEP_THRESHOLD,
  GuardrailError,
  IdempotencyConflictError,
  type BotRecord,
  type CoreSessionEdgeKind,
  type JobWakeupInfo,
  type JobsAutoDismissedNotification,
  type LiveStepUsage,
  type NodeRecord,
  type PendingApprovalSummary,
  type PendingSteerRecoveryRecord,
  type PendingSteerRecoveryStatus,
  type RolloverAssessment,
  type SessionMetricsUpdatedNotification,
  type SessionRecord,
  type SubmitTurnParams,
  type SubmitTurnResult,
  type UnconsumedSteerRecord,
} from "./types.js";

export interface TurnServiceDeps {
  assessRollover(sessionId: string): RolloverAssessment;
  getBot(botId: string): BotRecord | null;
  getNode?(nodeId: string): NodeRecord | null;
  getRootTreeTokenUsage(rootSessionId: string): number;
  getSession(sessionId: string): SessionRecord | null;
  isNonOwnerLockedSession?(sessionId: string): boolean;
  prepareContinuityBrief(sessionId: string, opts?: { reason?: string; maxChars?: number }): Promise<string>;
  maybeAutoEvolveTitleInTx?(params: {
    session: SessionRecord;
    trigger: "plan_update";
    plan?: SessionPlanSnapshot | null;
    now: number;
  }): { updated: boolean; title: string | null; event?: DurableEventBroadcast };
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
    titleUpdatedEvent?: DurableEventBroadcast;
    newRootSessionId?: string;
  };
  submitTurn(params: SubmitTurnParams): SubmitTurnResult;
  registerSessionCompletionCallbackInTx?(params: {
    sessionId: string;
    url: string;
    token: string;
    now?: number;
  }): void;
  evaluateTurnBudgets?(params: {
    sessionId: string;
    botId: string;
    workstreamId?: string | null;
    now?: number;
  }): TurnBudgetEvaluation;
}

const JOB_ACTIVITY_THROTTLE_MS = 5_000;

export function classifyTurnWakeParentCaller(
  callerId: string,
): "delegated" | "inherit" | "direct" {
  const cid = String(callerId ?? "").trim();
  if (
    cid === "delegate" ||
    cid.startsWith("delegate:") ||
    cid.startsWith("delegate_batch:") ||
    cid.startsWith("session_send:") ||
    cid.startsWith("hub:recipe:") ||
    cid === "hub:recipe_wakeup"
  ) {
    return "delegated";
  }
  if (
    cid === "hub:decision_resume" ||
    cid.startsWith("hub:decision_resume:") ||
    cid === "hub:browser_takeover" ||
    cid.startsWith("hub:browser_takeover:") ||
    cid === "hub:child_wakeup" ||
    cid.startsWith("hub:child_wakeup:") ||
    cid === "hub:external_delegation_wakeup" ||
    cid.startsWith("hub:external_delegation_wakeup:") ||
    cid.startsWith("cron:") ||
    cid === "hub:lifecycle_resume" ||
    cid.startsWith("hub:lifecycle_resume:") ||
    cid === "hub:steer_recovery" ||
    cid.startsWith("hub:steer_recovery:") ||
    cid === "hub:session_queue" ||
    cid.startsWith("hub:session_queue:") ||
    cid === "http:retry" ||
    cid === "needs-you-retry" ||
    cid === "http:compact"
  ) {
    return "inherit";
  }
  return "direct";
}

export class TurnService {
  private readonly jobActivityTracker = new Map<
    string,
    { running: boolean; lastDbWriteAt: number }
  >();
  private readonly inFlightContinuityBriefs = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: TurnServiceDeps,
  ) {}

  private isDelegationLaneInTx(sess: SessionRecord): boolean {
    if (
      sess.edgeKind === "sidechat" ||
      sess.edgeKind === "room_lane" ||
      sess.edgeKind === "fork" ||
      sess.edgeKind === "root"
    ) {
      return false;
    }
    const visited = new Set<string>([sess.id]);
    let cursor: SessionRecord = sess;
    const laneId = sess.logicalLaneId || null;

    while (cursor.parentSessionId) {
      const parent = this.deps.getSession(cursor.parentSessionId);
      if (!parent || visited.has(parent.id)) break;
      const isRolloverPredecessor =
        cursor.edgeKind === "rollover" ||
        (laneId !== null && (parent.logicalLaneId === laneId || parent.id === laneId)) ||
        (parent.status === "closed" &&
          parent.botId === cursor.botId &&
          parent.delegationDepth === cursor.delegationDepth &&
          parent.rolledOverTo === cursor.id);
      if (!isRolloverPredecessor) {
        break;
      }
      visited.add(parent.id);
      cursor = parent;
    }

    return cursor.edgeKind === "delegation" && Boolean(cursor.parentSessionId) && cursor.delegationDepth > 0;
  }

  private isUncompletedOpenBatchChildInTx(sessionId: string): boolean {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT expected_sessions, completed_sessions FROM delegation_batches WHERE status = 'open'")
      .all() as Array<{ expected_sessions: string; completed_sessions: string }>;
    for (const row of rows) {
      let expected: string[] = [];
      let completed: string[] = [];
      try {
        const parsedExp = JSON.parse(row.expected_sessions);
        if (Array.isArray(parsedExp)) {
          expected = parsedExp.filter((x): x is string => typeof x === "string");
        }
      } catch {
        expected = [];
      }
      if (!expected.includes(sessionId)) continue;
      try {
        const parsedComp = JSON.parse(row.completed_sessions);
        if (Array.isArray(parsedComp)) {
          completed = parsedComp.filter((x): x is string => typeof x === "string");
        }
      } catch {
        completed = [];
      }
      if (!completed.includes(sessionId)) {
        return true;
      }
    }
    return false;
  }

  private getLatestLaneJobWakeParentInTx(sess: SessionRecord): number | null {
    const laneId = sess.logicalLaneId || sess.id;
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT j.wake_parent
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         WHERE j.session_id = ?
            OR (s.logical_lane_id = ? AND s.edge_kind NOT IN ('fork', 'sidechat', 'room_lane'))
         ORDER BY j.created_at DESC, j.rowid DESC
         LIMIT 1`,
      )
      .get(sess.id, laneId) as { wake_parent: number | null } | undefined;
    if (!row) return null;
    if (row.wake_parent === 0) return 0;
    if (row.wake_parent === 1) return 1;
    return null;
  }

  private computeJobWakeParentInTx(sess: SessionRecord, params: SubmitTurnParams): 0 | 1 {
    if (!this.isDelegationLaneInTx(sess)) {
      return 0;
    }
    if (params.wakeParent === false) {
      return 0;
    }
    if (sess.parentWakeupMode === "muted") {
      return 0;
    }
    if (sess.parentWakeupMode === "always") {
      return 1;
    }
    if (params.wakeParent === true) {
      return 1;
    }
    const callerClass =
      params.wakeParent === "inherit"
        ? "inherit"
        : classifyTurnWakeParentCaller(params.callerId);
    if (callerClass === "delegated") {
      return 1;
    }
    if (callerClass === "inherit") {
      const prevWake = this.getLatestLaneJobWakeParentInTx(sess);
      if (prevWake === 0) {
        return this.isUncompletedOpenBatchChildInTx(sess.id) ? 1 : 0;
      }
      return 1;
    }
    // Direct human interactive turn on a delegated_only lane:
    // Keep wake_parent = 1 ONLY if this child is still an uncompleted member of an open delegation batch
    // so the batch barrier never deadlocks if the owner intervenes mid-batch.
    return this.isUncompletedOpenBatchChildInTx(sess.id) ? 1 : 0;
  }

  public getJobWakeupInfo(sessionId: string, runId?: string | null): JobWakeupInfo | null {
    type JobRow = {
      run_id: string;
      caller_id: string | null;
      wake_parent: number | null;
      state: string;
    };
    let row: JobRow | undefined;
    if (typeof runId === "string" && runId.trim().length > 0) {
      row = this.ctx.coreDb.db
        .prepare("SELECT run_id, caller_id, wake_parent, state FROM jobs WHERE run_id = ? LIMIT 1")
        .get(runId.trim()) as JobRow | undefined;
    }
    if (!row) {
      row = this.ctx.coreDb.db
        .prepare(
          `SELECT run_id, caller_id, wake_parent, state
           FROM jobs
           WHERE session_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(sessionId) as JobRow | undefined;
    }
    if (!row) return null;
    return {
      runId: String(row.run_id),
      callerId: typeof row.caller_id === "string" ? row.caller_id : null,
      wakeParent:
        row.wake_parent === 0 ? 0 : row.wake_parent === 1 ? 1 : null,
      state: String(row.state),
    };
  }

  private touchJobActivity(runId: string, now: number): void {
    if (!runId) return;
    const tracked = this.jobActivityTracker.get(runId);
    if (tracked?.running && now - tracked.lastDbWriteAt < JOB_ACTIVITY_THROTTLE_MS) {
      return;
    }
    this.ctx.coreDb.db
      .prepare(
        "UPDATE jobs SET last_activity_at = ?, state = CASE WHEN state = 'queued' THEN 'running' ELSE state END WHERE run_id = ?",
      )
      .run(now, runId);
    if (!tracked && this.jobActivityTracker.size >= 1024) {
      const oldest = this.jobActivityTracker.keys().next().value;
      if (oldest !== undefined) this.jobActivityTracker.delete(oldest);
    }
    this.jobActivityTracker.set(runId, { running: true, lastDbWriteAt: now });
  }

  private isSessionRecordBusy(sess: SessionRecord): boolean {
    return (
      sess.status === "running" ||
      sess.status === "awaiting_approval" ||
      sess.status === "checkpointing" ||
      this.getActiveRun(sess.id) !== null
    );
  }

  public isSessionBusy(sessionId: string): boolean {
    const sess = this.deps.getSession(sessionId);
    if (!sess) return false;
    return this.isSessionRecordBusy(sess);
  }

  private prepareContinuityBriefDeduped(
    sessionId: string,
    opts: { reason?: string },
  ): Promise<string | undefined> {
    const existing = this.inFlightContinuityBriefs.get(sessionId);
    if (existing) {
      return existing;
    }
    const promise = this.deps.prepareContinuityBrief(sessionId, opts).finally(() => {
      if (this.inFlightContinuityBriefs.get(sessionId) === promise) {
        this.inFlightContinuityBriefs.delete(sessionId);
      }
    });
    this.inFlightContinuityBriefs.set(sessionId, promise);
    return promise;
  }

  /**
   * Async wrapper around `submitTurn` that invokes the optional Fast-Tier `generateContinuityBrief`
   * hook outside the SQLite transaction whenever a rollover is about to occur.
   */
  public async submitTurnAsync(params: SubmitTurnParams): Promise<SubmitTurnResult> {
    const isNativeCompactTurn = /^\/compact(?:\s|$)/i.test(params.userPrompt.trimStart());
    let precomputedContinuityBrief = params.precomputedContinuityBrief;
    if (!precomputedContinuityBrief && this.ctx.options.generateContinuityBrief) {
      const initialSess = this.deps.getSession(params.sessionId);
      if (
        initialSess &&
        initialSess.status !== "closed" &&
        initialSess.rolledOverTo === null &&
        !this.isSessionRecordBusy(initialSess)
      ) {
        const bot = this.deps.getBot(initialSess.botId);
        const rootTokens =
          bot && bot.tokenBudgetPerRoot > 0 ? this.deps.getRootTreeTokenUsage(initialSess.rootSessionId) : 0;
        const budgetExceeded = Boolean(bot && bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot);
        if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
          precomputedContinuityBrief = await this.prepareContinuityBriefDeduped(initialSess.id, {
            reason: "budget_new_root",
          });
        } else if (!budgetExceeded && !isNativeCompactTurn) {
          const rollover = this.deps.assessRollover(initialSess.id);
          if (rollover.level === "hard_rollover") {
            precomputedContinuityBrief = await this.prepareContinuityBriefDeduped(initialSess.id, {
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
    const normalizedClientMessageId =
      typeof params.clientMessageId === "string" && params.clientMessageId.trim().length > 0
        ? params.clientMessageId.trim().slice(0, CLIENT_MESSAGE_ID_MAX_CHARS)
        : undefined;
    const payloadHash = sha256Json({
      sessionId: params.sessionId,
      userPrompt: params.userPrompt,
      cwd: params.cwd ?? "",
    });

    const published: DurableEventBroadcast[] = [];
    const budgetAlertsToEmit: DurableEventBroadcast[] = [];

    let result: SubmitTurnResult;
    try {
      result = this.ctx.coreDb.transaction(() => {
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
          clientMessageId?: string;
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
          ...(saved.clientMessageId ? { clientMessageId: saved.clientMessageId } : {}),
        };
      }

      const initialSess = this.deps.getSession(params.sessionId);
      if (!initialSess) throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      if (initialSess.status === "closed" || initialSess.rolledOverTo !== null) {
        throw new GuardrailError("SESSION_CLOSED", `Session ${initialSess.id} is closed`);
      }

      const hasActiveRun = this.isSessionRecordBusy(initialSess);

      const bot = this.deps.getBot(initialSess.botId)!;
      const isSidechat = initialSess.edgeKind === "sidechat";
      const isNonOwnerLocked = Boolean(this.deps.isNonOwnerLockedSession?.(initialSess.id));

      // Resolve canonical SessionPermissionMode (two-layer: Bot default -> Session override,
      // clamped fail-closed to read_only on irreversible non-owner guest sessions or L0 turns).
      let effectivePermissionMode: SessionPermissionMode;
      if (isNonOwnerLocked) {
        effectivePermissionMode = "read_only";
      } else if (params.permissionLevel === "L0" || params.permissionMode === "read_only") {
        effectivePermissionMode = "read_only";
      } else if (params.permissionMode !== undefined) {
        effectivePermissionMode = params.permissionMode;
      } else if (params.acpPermissionPolicy !== undefined) {
        effectivePermissionMode = resolveLegacyPermissionMode({
          permissionLevel: params.permissionLevel ?? (initialSess.permissionMode ? permissionModeToLegacyLevel(initialSess.permissionMode) : bot.permissionPolicy),
          acpPermissionPolicy: params.acpPermissionPolicy,
        });
      } else if (initialSess.permissionMode !== null) {
        effectivePermissionMode = initialSess.permissionMode;
      } else {
        effectivePermissionMode = bot.permissionMode;
      }

      const baselineBotPerm: PermissionLevel =
        initialSess.permissionMode !== null
          ? permissionModeToLegacyLevel(initialSess.permissionMode)
          : bot.permissionPolicy;
      let effectivePermission: PermissionLevel =
        effectivePermissionMode === "read_only"
          ? "L0"
          : narrowPermissionLevel(params.permissionLevel, baselineBotPerm);
      if (isSidechat) {
        const activeParentId = initialSess.parentSessionId
          ? this.resolveActiveParentSessionId(initialSess.parentSessionId)
          : null;
        const parentMode = activeParentId
          ? this.getSessionEffectivePermissionMode(activeParentId)
          : "read_only";
        const requestedSidechatMode: SessionPermissionMode | null =
          isNonOwnerLocked || params.permissionLevel === "L0" || params.permissionMode === "read_only"
            ? "read_only"
            : (params.permissionMode ?? initialSess.permissionMode);
        effectivePermissionMode = clampPermissionMode(requestedSidechatMode, parentMode);
        effectivePermission = permissionModeToLegacyLevel(effectivePermissionMode);
      }
      if (effectivePermission === "L0") {
        effectivePermissionMode = "read_only";
      }
      let effectiveAcpPermissionPolicy =
        params.acpPermissionPolicy ??
        (effectivePermissionMode === bot.permissionMode && bot.acpPermissionPolicy
          ? bot.acpPermissionPolicy
          : permissionModeToLegacyAcpPolicy(effectivePermissionMode));

      const rootTokens =
        !isSidechat && bot.tokenBudgetPerRoot > 0
          ? this.deps.getRootTreeTokenUsage(initialSess.rootSessionId)
          : 0;
      const budgetExceeded = !isSidechat && bot.tokenBudgetPerRoot > 0 && rootTokens >= bot.tokenBudgetPerRoot;
      if (budgetExceeded && params.allowNewRootOnBudgetExceeded !== true) {
        throw new GuardrailError(
          "ROOT_TOKEN_BUDGET_EXCEEDED",
          `Root session ${initialSess.rootSessionId} exceeded token budget (${rootTokens}/${bot.tokenBudgetPerRoot})`,
        );
      }

      const now = Date.now();
      const budgetEval = this.deps.evaluateTurnBudgets?.({
        sessionId: initialSess.id,
        botId: initialSess.botId,
        workstreamId: initialSess.workstreamId,
        now,
      });
      if (budgetEval && budgetEval.triggeredAlerts.length > 0) {
        for (const alert of budgetEval.triggeredAlerts) {
          budgetAlertsToEmit.push({
            seq: 0,
            eventId: `bdg_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
            sessionId: initialSess.id,
            turnIndex: initialSess.turnCount,
            generation: initialSess.generation,
            kind: "budget_threshold_reached",
            payload: {
              budgetId: alert.budget.id,
              scopeType: alert.budget.scopeType,
              scopeId: alert.budget.scopeId,
              scopeLabel: alert.budget.scopeLabel ?? null,
              window: alert.budget.window,
              level: alert.level,
              action: alert.budget.action,
              currentSpendUsd: alert.budget.currentSpendUsd,
              softWarnUsd: alert.budget.softWarnUsd,
              hardLimitUsd: alert.budget.hardLimitUsd,
              utilizationPct: alert.budget.utilizationPct,
              botId: initialSess.botId,
              workstreamId: initialSess.workstreamId ?? null,
            },
            createdAt: now,
          });
        }
      }
      if (budgetEval?.blockedBy) {
        const b = budgetEval.blockedBy;
        throw new GuardrailError(
          "BUDGET_LIMIT_EXCEEDED",
          `USD cost budget (${b.scopeType}${b.scopeLabel ? `:${b.scopeLabel}` : ""}, ${b.window}) exceeded: $${b.currentSpendUsd.toFixed(4)} / $${(b.hardLimitUsd ?? 0).toFixed(4)}`,
          { budget: b },
        );
      }
      if (budgetEval?.escalateL2By) {
        effectiveAcpPermissionPolicy = "strict_ask";
      }
      let activeSess = initialSess;
      let rolledOverFrom: string | undefined;
      let rolloverReason: string | undefined;
      let continuityBrief: string | undefined;
      let newRootSessionId: string | undefined;
      let handoffInjected = false;
      let dispatchedUserPrompt = params.userPrompt;

      // 2. Budget-triggered fresh-root rollover (when explicitly allowed) OR normal Auto-Rollover.
      //    NEVER roll over or close a session while it still has an active run in flight, and NEVER roll over sidechats!
      if (isSidechat) {
        // Sidechats stay on their own stable session ID and logical lane.
      } else if (budgetExceeded && params.allowNewRootOnBudgetExceeded === true) {
        if (hasActiveRun) {
          throw new GuardrailError(
            "SESSION_BUSY",
            `Session ${initialSess.id} currently has an active run (${initialSess.status}); defer rollover until idle`,
          );
        }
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
        if (rolled.titleUpdatedEvent) published.push(rolled.titleUpdatedEvent);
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
      } else if (!/^\/compact(?:\s|$)/i.test(params.userPrompt.trimStart())) {
        const rollover = this.deps.assessRollover(initialSess.id);
        if (rollover.level === "soft_warn" && !hasActiveRun) {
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
          if (hasActiveRun) {
            throw new GuardrailError(
              "SESSION_BUSY",
              `Session ${initialSess.id} currently has an active run (${initialSess.status}); defer rollover until idle`,
            );
          }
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
          if (rolled.titleUpdatedEvent) published.push(rolled.titleUpdatedEvent);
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
      let projectRepoPath: string | undefined;
      if (!params.cwd?.trim() && !activeSess.worktreePath && activeSess.projectId) {
        const projRow = this.ctx.coreDb.db
          .prepare("SELECT repo_path FROM projects WHERE id = ?")
          .get(activeSess.projectId) as { repo_path?: string | null } | undefined;
        if (typeof projRow?.repo_path === "string" && projRow.repo_path.trim().length > 0) {
          projectRepoPath = projRow.repo_path.trim();
        }
      }
      const effectiveCwd = params.cwd?.trim() || activeSess.worktreePath || projectRepoPath || bot.homeDir;
      const mergedAdditionalReadDirs = [
        ...new Set(
          [...(bot.additionalReadDirs ?? []), ...(params.additionalReadDirs ?? [])]
            .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            .map((d) => d.trim()),
        ),
      ];
      const eventKind = params.eventKind ?? "user_msg";
      const autoTitle =
        !activeSess.title && eventKind !== "child_report"
          ? isSidechat
            ? deriveSidechatTitle(params.userPrompt)
            : deriveAutoSessionTitle(params.userPrompt)
          : null;
      const cleanDisplayPreview =
        typeof params.displayPreview === "string" && params.displayPreview.trim().length > 0
          ? params.displayPreview.trim()
          : undefined;
      const turnPreview = formatSessionPreviewText(cleanDisplayPreview ?? params.userPrompt, 120);

      // Update session projection (auto-fill readable title & inline previews on first/latest human turn;
      // never clobber an active awaiting_approval/checkpointing status when queueing a follow-up turn)
      this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions
           SET status = CASE WHEN status IN ('awaiting_approval', 'checkpointing') THEN status ELSE 'running' END,
               turn_count = ?,
               title = COALESCE(title, ?),
               first_user_preview = CASE WHEN ? = 'user_msg' THEN COALESCE(first_user_preview, ?) ELSE first_user_preview END,
               last_message_preview = COALESCE(?, last_message_preview),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTurn, autoTitle, eventKind, turnPreview, turnPreview, now, activeSess.id);

      const resolvedCronJobId =
        params.cronJobId?.trim() ||
        (params.callerId.startsWith("cron:") ? params.callerId.slice("cron:".length).trim() : "") ||
        (activeSess.entityKey?.startsWith("cron:")
          ? activeSess.entityKey.slice("cron:".length).trim()
          : "") ||
        null;
      const wakeParent = this.computeJobWakeParentInTx(activeSess, params);

      // Insert job projection (bound to its own turn permission_level & wake_parent so queued/owner turns cannot escalate or spuriously wake parents)
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO jobs (id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation, permission_level, caller_id, wake_parent, state, last_activity_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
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
          params.callerId,
          wakeParent,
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
            permissionMode: effectivePermissionMode,
            ...(normalizedClientMessageId ? { clientMessageId: normalizedClientMessageId } : {}),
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

      if (params.completionCallback && this.deps.registerSessionCompletionCallbackInTx) {
        this.deps.registerSessionCompletionCallbackInTx({
          sessionId: activeSess.id,
          url: params.completionCallback.url,
          token: params.completionCallback.token,
          now,
        });
      }

      // Enqueue outbox effect in 'turn' lane
      const cleanContextUpdate =
        typeof params.systemContextUpdate === "string" && params.systemContextUpdate.trim().length > 0
          ? params.systemContextUpdate
          : undefined;
      const cleanEphemeralContext =
        typeof params.ephemeralContext === "string" && params.ephemeralContext.trim().length > 0
          ? params.ephemeralContext.trim()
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
            worktreeId: activeSess.worktreeId?.trim() || undefined,
            systemPrompt: params.systemPrompt,
            ...(cleanContextUpdate ? { systemContextUpdate: cleanContextUpdate } : {}),
            ...(cleanEphemeralContext ? { ephemeralContext: cleanEphemeralContext } : {}),
            userPrompt: dispatchedUserPrompt,
            artifacts: params.artifacts ?? [],
            permissionLevel: effectivePermission,
            permissionMode: effectivePermissionMode,
            ...(effectiveAcpPermissionPolicy ? { acpPermissionPolicy: effectiveAcpPermissionPolicy } : {}),
            ...(mergedAdditionalReadDirs.length > 0 ? { additionalReadDirs: mergedAdditionalReadDirs } : {}),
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
        ...(normalizedClientMessageId ? { clientMessageId: normalizedClientMessageId } : {}),
      };
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO mutation_receipts (caller_id, request_id, method, payload_hash, state, receipt_json, created_at)
           VALUES (?, ?, 'session.submit_turn', ?, 'completed', ?, ?)`,
        )
        .run(params.callerId, params.requestId, payloadHash, JSON.stringify(receipt), now);

      return { deduplicated: false, ...receipt };
    });
    } catch (err) {
      for (const evt of budgetAlertsToEmit) {
        this.ctx.eventBus.emitDurable(evt);
      }
      throw err;
    }

    for (const evt of budgetAlertsToEmit) {
      this.ctx.eventBus.emitDurable(evt);
    }
    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    if (!result.deduplicated) {
      this.ctx.notifyOutboxEnqueued("turn");
    }

    return result;
  }

  private get liveUsageFlushIntervalMs(): number {
    const raw = this.ctx.options.liveUsageFlushIntervalMs;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.trunc(raw)
      : DEFAULT_LIVE_USAGE_FLUSH_INTERVAL_MS;
  }

  private get liveUsageFlushStepThreshold(): number {
    const raw = this.ctx.options.liveUsageFlushStepThreshold;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.trunc(raw)
      : DEFAULT_LIVE_USAGE_FLUSH_STEP_THRESHOLD;
  }

  private ensureLiveStepFlushState(
    sessionId: string,
    runId: string,
    now: number,
  ): LiveStepFlushState {
    const existing = this.ctx.liveStepFlushBySession.get(sessionId);
    if (existing && (!runId || !existing.runId || existing.runId === runId)) {
      if (runId && !existing.runId) {
        existing.runId = runId;
      }
      return existing;
    }
    // Anchor initial flush window to the active job's created_at when available so a slow first
    // step_usage arriving >12s after turn launch flushes promptly without waiting another 12s.
    let startedAt = now;
    if (runId) {
      const jobRow = this.ctx.coreDb.db
        .prepare("SELECT created_at FROM jobs WHERE run_id = ?")
        .get(runId) as { created_at?: number } | undefined;
      if (typeof jobRow?.created_at === "number" && Number.isFinite(jobRow.created_at) && jobRow.created_at <= now) {
        startedAt = jobRow.created_at;
      }
    }
    const created: LiveStepFlushState = {
      runId,
      flushedInputTokens: 0,
      flushedCachedTokens: 0,
      flushedOutputTokens: 0,
      flushedPeakContextTokens: 0,
      startedAt,
      lastFlushedAt: 0,
      toolStepsSinceFlush: 0,
      usageStepsSinceFlush: 0,
      subagentStepCount: 0,
    };
    this.ctx.liveStepFlushBySession.set(sessionId, created);
    return created;
  }

  private flushLiveStepUsageInDb(
    sessionId: string,
    now: number,
  ): SessionMetricsUpdatedNotification | null {
    const live = this.ctx.liveStepUsageBySession.get(sessionId);
    const flush = this.ctx.liveStepFlushBySession.get(sessionId);
    if (!live || !flush) return null;

    const deltaIn = Math.max(0, live.inputTokens - flush.flushedInputTokens);
    const deltaCached = Math.max(0, live.cachedTokens - flush.flushedCachedTokens);
    const deltaOut = Math.max(0, live.outputTokens - flush.flushedOutputTokens);
    const peakCandidate = Math.max(live.currentContextTokens, live.peakContextTokens ?? 0);
    const contextCandidate = live.currentContextTokens;

    if (
      deltaIn === 0 &&
      deltaCached === 0 &&
      deltaOut === 0 &&
      peakCandidate <= flush.flushedPeakContextTokens
    ) {
      flush.lastFlushedAt = now;
      flush.toolStepsSinceFlush = 0;
      flush.usageStepsSinceFlush = 0;
      return null;
    }

    this.ctx.coreDb.db
      .prepare(
        `UPDATE sessions SET
           total_input_tokens = total_input_tokens + ?,
           total_cached_tokens = total_cached_tokens + ?,
           total_output_tokens = total_output_tokens + ?,
           last_turn_input_tokens = CASE WHEN ? > 0 THEN ? ELSE last_turn_input_tokens END,
           last_turn_context_tokens = CASE WHEN ? > 0 THEN ? ELSE last_turn_context_tokens END,
           peak_context_tokens = MAX(peak_context_tokens, ?),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        deltaIn,
        deltaCached,
        deltaOut,
        live.inputTokens,
        live.inputTokens,
        contextCandidate,
        contextCandidate,
        peakCandidate,
        now,
        sessionId,
      );

    flush.flushedInputTokens += deltaIn;
    flush.flushedCachedTokens += deltaCached;
    flush.flushedOutputTokens += deltaOut;
    flush.flushedPeakContextTokens = Math.max(flush.flushedPeakContextTokens, peakCandidate);
    flush.lastFlushedAt = now;
    flush.toolStepsSinceFlush = 0;
    flush.usageStepsSinceFlush = 0;

    live.flushedInputTokens = flush.flushedInputTokens;
    live.flushedCachedTokens = flush.flushedCachedTokens;
    live.flushedOutputTokens = flush.flushedOutputTokens;

    const updated = this.deps.getSession(sessionId);
    if (!updated) return null;
    return {
      sessionId: updated.id,
      rootSessionId: updated.rootSessionId,
      ...(flush.runId ? { runId: flush.runId } : {}),
      totalInputTokens: updated.totalInputTokens,
      totalCachedTokens: updated.totalCachedTokens,
      totalOutputTokens: updated.totalOutputTokens,
      lastTurnInputTokens: updated.lastTurnInputTokens,
      lastTurnContextTokens: updated.lastTurnContextTokens,
      peakContextTokens: updated.peakContextTokens,
      stepCount: updated.stepCount,
      ...(flush.subagentStepCount > 0 ? { subagentStepCount: flush.subagentStepCount } : {}),
      timestamp: now,
    };
  }

  /**
   * Forces a flush of any unflushed live `step_usage` metrics for `sessionId` to SQLite `sessions`.
   * Returns the emitted metrics snapshot or `null` if nothing needed flushing.
   */
  public flushLiveStepUsage(
    sessionId: string,
    now = Date.now(),
  ): SessionMetricsUpdatedNotification | null {
    const notification = this.flushLiveStepUsageInDb(sessionId, now);
    if (notification) {
      this.ctx.emitSessionMetricsUpdated(notification);
    }
    return notification;
  }

  /**
   * Records in-memory mid-turn `step_usage` for a running session, emits it over the ephemeral
   * EventBus hot path (NEVER writes a row to SQLite `session_events`), and performs throttled
   * flushing to SQLite `sessions` columns (~12s or 5 steps) without ever double-counting on final `usage`.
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
    const resolvedRunId = usage.runId ?? prev?.runId ?? "";
    const sameRun = Boolean(prev && (!resolvedRunId || !prev.runId || prev.runId === resolvedRunId));
    const flushState = this.ensureLiveStepFlushState(sessionId, resolvedRunId, now);
    flushState.usageStepsSinceFlush += 1;

    const peakContextTokens = Math.max(
      sameRun ? prev!.peakContextTokens : 0,
      usage.peakContextTokens !== undefined && Number.isFinite(usage.peakContextTokens)
        ? Math.max(0, Math.trunc(usage.peakContextTokens))
        : 0,
      currentContextTokens,
    );

    const entry = {
      sessionId,
      rootSessionId: usage.rootSessionId ?? sess.rootSessionId,
      runId: resolvedRunId,
      generation: usage.generation ?? sess.generation,
      inputTokens,
      cachedTokens,
      uncachedInputTokens,
      outputTokens,
      currentContextTokens,
      peakContextTokens,
      flushedInputTokens: flushState.flushedInputTokens,
      flushedCachedTokens: flushState.flushedCachedTokens,
      flushedOutputTokens: flushState.flushedOutputTokens,
      subagentStepCount: flushState.subagentStepCount,
      ...(usage.turnIndex !== undefined ? { turnIndex: usage.turnIndex } : {}),
      ...(usage.stepIndex !== undefined ? { stepIndex: usage.stepIndex } : {}),
      updatedAt: now,
    };
    this.ctx.liveStepUsageBySession.set(sessionId, entry);

    const elapsedSinceFlush =
      flushState.lastFlushedAt > 0 ? now - flushState.lastFlushedAt : now - flushState.startedAt;
    const shouldFlush =
      elapsedSinceFlush >= this.liveUsageFlushIntervalMs ||
      flushState.toolStepsSinceFlush >= this.liveUsageFlushStepThreshold ||
      flushState.usageStepsSinceFlush >= this.liveUsageFlushStepThreshold;
    if (shouldFlush) {
      const metricsNotice = this.flushLiveStepUsageInDb(sessionId, now);
      if (metricsNotice) {
        this.ctx.emitSessionMetricsUpdated(metricsNotice);
      }
    }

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
    this.ctx.clearLiveStepState(sessionId);
  }

  public ingestTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
    nodeSeq?: number;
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
      this.touchJobActivity(params.runId, now);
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
      this.touchJobActivity(params.runId, now);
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
    let metricsNotification: SessionMetricsUpdatedNotification | null = null;
    let skippedReason: string | null = null;
    let enqueuedCheckpoint = false;
    const dedupKey =
      params.runId && typeof params.nodeSeq === "number" && params.nodeSeq > 0
        ? { runId: params.runId, nodeSeq: Math.trunc(params.nodeSeq) }
        : undefined;
    const eventRunMeta = params.runId
      ? {
          runId: params.runId,
          ...(dedupKey ? { nodeSeq: dedupKey.nodeSeq } : {}),
        }
      : dedupKey;

    this.ctx.coreDb.transaction(() => {
      // Re-verify generation inside write lock
      const locked = this.deps.getSession(params.sessionId);
      if (!locked || params.generation < locked.generation) {
        skippedReason = !locked ? "session_not_found" : "stale_generation";
        return;
      }

      if (dedupKey) {
        const dup = this.ctx.coreDb.db
          .prepare("SELECT 1 FROM session_events WHERE run_id = ? AND node_seq = ? LIMIT 1")
          .get(dedupKey.runId, dedupKey.nodeSeq);
        if (dup) {
          skippedReason = "duplicate_node_seq";
          return;
        }
      }

      const ev = params.event;
      if (ev.type === "done" || ev.type === "error") {
        const jobRow = this.ctx.coreDb.db
          .prepare("SELECT state FROM jobs WHERE run_id = ?")
          .get(params.runId) as { state?: string } | undefined;
        const jobState = jobRow?.state;
        const alreadyTerminal =
          jobState === "succeeded" ||
          jobState === "failed" ||
          jobState === "cancelled" ||
          jobState === "interrupted_unknown" ||
          (ev.type === "done" && jobState === "checkpointing");
        if (alreadyTerminal) {
          skippedReason = "run_already_terminal";
          return;
        }
      }

      if (ev.type !== "done" && ev.type !== "error") {
        this.touchJobActivity(params.runId, now);
      }
      switch (ev.type) {
        case "tool_start": {
          const toolCategory: ToolCategory = ev.toolCategory ?? classifyToolCategory(ev.name);
          const parsedSubagent = parseSubagentCallId(ev.callId);
          const isSubagentTool = Boolean(ev.isSubagentTool || parsedSubagent);
          const subagentId = ev.subagentId ?? parsedSubagent?.subagentId;
          if (isToolCallMutating({ name: ev.name, toolCategory })) {
            let mutSet = this.ctx.mutatingToolCallsByRun.get(params.runId);
            if (!mutSet) {
              mutSet = new Set<string>();
              this.ctx.mutatingToolCallsByRun.set(params.runId, mutSet);
            }
            mutSet.add(ev.callId);
          }
          const flushState = this.ensureLiveStepFlushState(locked.id, params.runId, now);
          if (isSubagentTool) {
            flushState.subagentStepCount += 1;
            const live = this.ctx.liveStepUsageBySession.get(locked.id);
            if (live) {
              live.subagentStepCount = flushState.subagentStepCount;
            }
            // Isolated subagent tool calls NEVER increment parent session `step_count`!
            this.ctx.coreDb.db
              .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
              .run(now, locked.id);
          } else {
            this.ctx.coreDb.db
              .prepare("UPDATE sessions SET step_count = step_count + 1, updated_at = ? WHERE id = ?")
              .run(now, locked.id);
          }
          flushState.toolStepsSinceFlush += 1;
          if (
            this.ctx.liveStepUsageBySession.has(locked.id) &&
            (flushState.toolStepsSinceFlush >= this.liveUsageFlushStepThreshold ||
              (flushState.lastFlushedAt > 0
                ? now - flushState.lastFlushedAt
                : now - flushState.startedAt) >= this.liveUsageFlushIntervalMs)
          ) {
            metricsNotification = this.flushLiveStepUsageInDb(locked.id, now);
          }
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_call",
              {
                ...ev,
                toolCategory,
                ...(isSubagentTool ? { isSubagentTool: true } : {}),
                ...(subagentId ? { subagentId } : {}),
                ...(isSubagentTool ? { subagentStepCount: flushState.subagentStepCount } : {}),
              },
              now,
              undefined,
              dedupKey,
              isSubagentTool && subagentId ? subagentId : null,
            ),
          );
          break;
        }

        case "tool_end": {
          const parsedSubagent = parseSubagentCallId(ev.callId);
          const isSubagentTool = Boolean(ev.isSubagentTool || parsedSubagent);
          const subagentId = ev.subagentId ?? parsedSubagent?.subagentId;
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "tool_result",
              {
                ...ev,
                ...(isSubagentTool ? { isSubagentTool: true } : {}),
                ...(subagentId ? { subagentId } : {}),
              },
              now,
              ev.durationMs,
              dedupKey,
              isSubagentTool && subagentId ? subagentId : null,
            ),
          );
          break;
        }

        case "subagent_spawn":
        case "subagent_progress":
        case "subagent_done": {
          // Lifecycle summary events ALWAYS keep `subagent_id = NULL` so they appear on the main session timeline.
          // Apply optional orchestrator-level secret redactor before persisting so secrets never enter `session_events`.
          const redact = this.ctx.options.redactSecrets;
          let safeEv: CanonicalTurnEvent = ev;
          if (redact) {
            if (ev.type === "subagent_spawn") {
              safeEv = {
                ...ev,
                ...(ev.promptPreview ? { promptPreview: redact(ev.promptPreview) } : {}),
                ...(ev.prompt ? { prompt: redact(ev.prompt) } : {}),
              };
            } else if (ev.type === "subagent_progress") {
              safeEv = {
                ...ev,
                ...(ev.currentAction ? { currentAction: redact(ev.currentAction) } : {}),
                ...(ev.thinkingPreview ? { thinkingPreview: redact(ev.thinkingPreview) } : {}),
                ...(ev.errorGroups
                  ? {
                      errorGroups: ev.errorGroups.map((g) => ({
                        ...g,
                        key: redact(g.key),
                        ...(g.sampleMessage ? { sampleMessage: redact(g.sampleMessage) } : {}),
                      })),
                    }
                  : {}),
              };
            } else {
              safeEv = {
                ...ev,
                ...(ev.summaryPreview ? { summaryPreview: redact(ev.summaryPreview) } : {}),
                ...(ev.finalReport ? { finalReport: redact(ev.finalReport) } : {}),
                ...(ev.errorMessage ? { errorMessage: redact(ev.errorMessage) } : {}),
                ...(ev.errorGroups
                  ? {
                      errorGroups: ev.errorGroups.map((g) => ({
                        ...g,
                        key: redact(g.key),
                        ...(g.sampleMessage ? { sampleMessage: redact(g.sampleMessage) } : {}),
                      })),
                    }
                  : {}),
              };
            }
          }
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              safeEv.type,
              safeEv,
              now,
              safeEv.type === "subagent_done" ? safeEv.durationMs : undefined,
              dedupKey,
              null,
            ),
          );
          break;
        }

        case "subagent_thought":
        case "subagent_message": {
          // Persist subagent reasoning & conversational prose scoped to `subagent_id` so the
          // main session timeline stays clean while `/subagents/:subagentId/events` renders a
          // complete interleaved conversation + tool stream.
          const redact = this.ctx.options.redactSecrets;
          const safeText = redact ? redact(ev.text) : ev.text;
          const safeEv =
            ev.type === "subagent_message"
              ? { ...ev, role: ev.role ?? ("assistant" as const), text: safeText }
              : { ...ev, text: safeText };
          const eventTs =
            typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) && ev.createdAt > 0
              ? Math.trunc(ev.createdAt)
              : now;
          this.ctx.coreDb.db
            .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
            .run(now, locked.id);
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              safeEv.type,
              safeEv,
              eventTs,
              undefined,
              dedupKey,
              safeEv.subagentId,
            ),
          );
          break;
        }

        case "steer_consumed":
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "steer_consumed",
              {
                ...ev,
                runId: params.runId,
                consumedAt:
                  typeof ev.consumedAt === "number" && Number.isFinite(ev.consumedAt) && ev.consumedAt > 0
                    ? Math.trunc(ev.consumedAt)
                    : now,
              },
              now,
              undefined,
              dedupKey,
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
          const usageKey = params.runId
            ? `${locked.id}:${params.runId}:${locked.turnCount}:${effectiveInputTokens}:${ev.cachedTokens}:${ev.outputTokens}:${contextOccupancyTokens}`
            : null;
          if (usageKey && this.ctx.reconciledUsageRunIds.has(usageKey)) {
            break;
          }

          const flushState = this.ctx.liveStepFlushBySession.get(locked.id);
          const matchesFlushRun = Boolean(
            flushState && (!flushState.runId || !params.runId || flushState.runId === params.runId),
          );
          const alreadyFlushedIn = matchesFlushRun ? flushState!.flushedInputTokens : 0;
          const alreadyFlushedCached = matchesFlushRun ? flushState!.flushedCachedTokens : 0;
          const alreadyFlushedOut = matchesFlushRun ? flushState!.flushedOutputTokens : 0;
          const reconcileIn = effectiveInputTokens - alreadyFlushedIn;
          const reconcileCached = ev.cachedTokens - alreadyFlushedCached;
          const reconcileOut = ev.outputTokens - alreadyFlushedOut;

          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 last_turn_input_tokens = ?,
                 last_turn_context_tokens = ?,
                 peak_context_tokens = ?,
                 total_input_tokens = MAX(0, total_input_tokens + ?),
                 total_cached_tokens = MAX(0, total_cached_tokens + ?),
                 total_output_tokens = MAX(0, total_output_tokens + ?),
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              effectiveInputTokens,
              contextOccupancyTokens,
              contextOccupancyTokens,
              reconcileIn,
              reconcileCached,
              reconcileOut,
              now,
              locked.id,
            );
          if (usageKey) {
            this.ctx.reconciledUsageRunIds.add(usageKey);
            if (this.ctx.reconciledUsageRunIds.size > 512) {
              const oldest = this.ctx.reconciledUsageRunIds.values().next().value;
              if (oldest !== undefined) this.ctx.reconciledUsageRunIds.delete(oldest);
            }
          }
          // Clear in-memory live step usage & flush tracker now that durable turn usage is reconciled
          this.ctx.clearLiveStepState(locked.id);
          const generationMs =
            typeof ev.generationMs === "number" && Number.isFinite(ev.generationMs) && ev.generationMs >= 0
              ? Math.trunc(ev.generationMs)
              : undefined;
          const ttftMs =
            typeof ev.ttftMs === "number" && Number.isFinite(ev.ttftMs) && ev.ttftMs >= 0
              ? Math.trunc(ev.ttftMs)
              : undefined;
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "usage",
              {
                ...ev,
                inputTokens: effectiveInputTokens,
                peakContextTokens: contextOccupancyTokens,
                ...(generationMs !== undefined ? { generationMs } : {}),
                ...(ttftMs !== undefined ? { ttftMs } : {}),
              },
              now,
              undefined,
              dedupKey,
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
          // Preserve rollover predecessor completed counts unless the plan was cleared or replaced by a different planId
          let inheritedPriorCount = 0;
          let inheritedPriorSummaries: string[] = [];
          if (!shouldClear && locked.latestPlan?.priorCompletedCount && locked.latestPlan.priorCompletedCount > 0) {
            const samePlanId =
              !normalizedPlanId ||
              !locked.latestPlan.planId ||
              normalizedPlanId === locked.latestPlan.planId;
            if (samePlanId) {
              const entryNormSet = new Set(
                normalizedEntries.map((e) => e.content.trim().toLowerCase()),
              );
              const prevSummaries = locked.latestPlan.priorCompletedSummaries ?? [];
              const remainingSummaries = prevSummaries.filter(
                (s) => !entryNormSet.has(s.trim().toLowerCase()),
              );
              const dupCount = Math.max(0, prevSummaries.length - remainingSummaries.length);
              inheritedPriorCount = Math.max(0, locked.latestPlan.priorCompletedCount - dupCount);
              inheritedPriorSummaries = remainingSummaries;
            }
          }
          const snapshot: SessionPlanSnapshot | null = shouldClear
            ? null
            : {
                ...(normalizedPlanId ? { planId: normalizedPlanId } : {}),
                entries: normalizedEntries,
                ...(trimmedMarkdown ? { markdown: trimmedMarkdown } : {}),
                source,
                turnIndex: locked.turnCount,
                updatedAt: now,
                ...(inheritedPriorCount > 0 ? { priorCompletedCount: inheritedPriorCount } : {}),
                ...(inheritedPriorCount > 0 && inheritedPriorSummaries.length > 0
                  ? { priorCompletedSummaries: inheritedPriorSummaries }
                  : {}),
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
              undefined,
              dedupKey,
            ),
          );
          if (snapshot && snapshot.entries.length >= 2 && this.deps.maybeAutoEvolveTitleInTx) {
            const evolved = this.deps.maybeAutoEvolveTitleInTx({
              session: locked,
              trigger: "plan_update",
              plan: snapshot,
              now,
            });
            if (evolved.event) {
              published.push(evolved.event);
            }
          }
          break;
        }

        case "done": {
          const checkpointWorktreePath = params.worktreePath ?? locked.worktreePath ?? undefined;
          const alreadyClosed = locked.status === "closed" || locked.rolledOverTo !== null;
          const preserveClosed = locked.archived || alreadyClosed;
          let skipSidechatSharedCheckpoint = false;
          if (locked.edgeKind === "sidechat") {
            const activeParentId = locked.parentSessionId
              ? this.resolveActiveParentSessionId(locked.parentSessionId)
              : null;
            const parent = activeParentId ? this.deps.getSession(activeParentId) : null;
            const nodePlatform =
              this.deps.getNode?.(locked.nodeId)?.platform ??
              (parent ? this.deps.getNode?.(parent.nodeId)?.platform : undefined);
            const normSidechatPath = checkpointWorktreePath
              ? normalizeComparableWorkspacePath(checkpointWorktreePath, nodePlatform)
              : null;
            const normParentPath = parent?.worktreePath
              ? normalizeComparableWorkspacePath(parent.worktreePath, nodePlatform)
              : null;
            const sharesPath = Boolean(
              normSidechatPath && normParentPath && normSidechatPath === normParentPath,
            );
            const sharesWorktreeId = Boolean(
              locked.worktreeId && parent?.worktreeId && locked.worktreeId === parent.worktreeId,
            );
            const hasNoIndependentWorktree =
              !locked.worktreeId && (!locked.worktreePath || sharesPath);
            skipSidechatSharedCheckpoint =
              sharesPath || sharesWorktreeId || hasNoIndependentWorktree;
          }
          const needsCheckpoint =
            Boolean(checkpointWorktreePath) && !alreadyClosed && !skipSidechatSharedCheckpoint;
          const nextStatus: SessionStatus = needsCheckpoint
            ? "checkpointing"
            : preserveClosed
              ? "closed"
              : "idle";
          const nextJobState = needsCheckpoint ? "checkpointing" : "succeeded";
          const finalPreview = formatSessionPreviewText(ev.finalText, 120);

          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET
                 status = ?,
                 native_session_ref = COALESCE(?, native_session_ref),
                 last_message_preview = COALESCE(?, last_message_preview),
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStatus, ev.nativeSessionRef ?? null, finalPreview, now, locked.id);
          this.ctx.clearLiveStepState(locked.id);
          this.jobActivityTracker.delete(params.runId);

          this.ctx.coreDb.db
            .prepare(
              `UPDATE jobs SET state = ?, last_activity_at = ?, finished_at = CASE WHEN ? = 'succeeded' THEN ? ELSE finished_at END
               WHERE run_id = ?`,
            )
            .run(nextJobState, now, nextJobState, now, params.runId);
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
          this.ctx.coreDb.db
            .prepare(
              `UPDATE approval_requests
               SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, locked.id);
          this.ctx.mutatingToolCallsByRun.delete(params.runId);
          this.deps.recordProviderSuccess?.(
            { nodeId: locked.nodeId, provider: locked.provider, model: locked.model },
            now,
          );

          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "assistant_final",
              ev,
              now,
              undefined,
              eventRunMeta,
            ),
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
            enqueuedCheckpoint = true;
          }
          break;
        }

        case "checkpoint":
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE
                              WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                              ELSE 'idle'
                            END,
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
            this.ctx.appendEventInTx(
              locked.id,
              ev.turnIndex,
              params.generation,
              "checkpoint",
              ev,
              now,
              undefined,
              dedupKey,
            ),
          );
          break;

        case "error": {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE
                              WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                              ELSE 'idle'
                            END,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(now, locked.id);
          this.ctx.clearLiveStepState(locked.id);
          this.ctx.mutatingToolCallsByRun.delete(params.runId);
          this.jobActivityTracker.delete(params.runId);
          this.ctx.coreDb.db
            .prepare("UPDATE jobs SET state = 'failed', last_activity_at = ?, error_text = ?, finished_at = ? WHERE run_id = ?")
            .run(now, ev.message, now, params.runId);
          this.ctx.coreDb.db
            .prepare("UPDATE outbox_effects SET status = 'dead', last_error = ?, updated_at = ? WHERE run_id = ? AND effect_type = 'node.run_turn'")
            .run(ev.message, now, params.runId);
          this.ctx.coreDb.db
            .prepare(
              `UPDATE approval_requests
               SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, locked.id);
          let persistedErrorEvent = ev;
          if (typeof ev.partialText === "string") {
            let safePartial = redactContinuitySecrets(ev.partialText);
            if (this.ctx.options.redactSecrets) {
              safePartial = this.ctx.options.redactSecrets(safePartial);
            }
            if (safePartial.trim().length > 0) {
              if (safePartial.length > MAX_ERROR_PARTIAL_TEXT_CHARS) {
                const suffix = "\n\n…[truncated]";
                safePartial = `${safePartial.slice(0, MAX_ERROR_PARTIAL_TEXT_CHARS - suffix.length)}${suffix}`;
              }
              persistedErrorEvent = { ...ev, partialText: safePartial };
            } else {
              const { partialText: _omitted, ...rest } = ev;
              persistedErrorEvent = rest;
            }
          }
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              "error",
              persistedErrorEvent,
              now,
              undefined,
              eventRunMeta,
            ),
          );
          break;
        }

        default:
          published.push(
            this.ctx.appendEventInTx(
              locked.id,
              locked.turnCount,
              params.generation,
              ev.type,
              ev,
              now,
              undefined,
              dedupKey,
            ),
          );
          break;
      }
    });

    if (skippedReason) {
      return { accepted: false, reason: skippedReason };
    }

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }
    for (const item of autoDismissed) {
      this.ctx.emitJobsAutoDismissed(item);
    }
    if (metricsNotification) {
      this.ctx.emitSessionMetricsUpdated(metricsNotification);
    }
    if (enqueuedCheckpoint) {
      this.ctx.notifyOutboxEnqueued("checkpoint");
    }

    return { accepted: true };
  }

  private hasApprovalEventInTx(
    sessionId: string,
    approvalId: string,
  ): { hasReq: boolean; hasRes: boolean } {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT kind, payload_json FROM session_events
         WHERE session_id = ? AND kind IN ('approval_req', 'approval_res')
         ORDER BY seq DESC`,
      )
      .all(sessionId) as Array<{ kind: string; payload_json: string }>;
    let hasReq = false;
    let hasRes = false;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload_json) as { approvalId?: unknown };
        if (p.approvalId === approvalId) {
          if (row.kind === "approval_req") hasReq = true;
          else if (row.kind === "approval_res") hasRes = true;
          if (hasReq && hasRes) break;
        }
      } catch {
        // ignore malformed json
      }
    }
    return { hasReq, hasRes };
  }

  public getActiveJobRunId(sessionId: string): string | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT run_id FROM jobs
         WHERE session_id = ? AND state IN ('running', 'waiting_approval', 'stalled', 'queued')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(sessionId) as { run_id: string } | undefined;
    return row ? String(row.run_id) : null;
  }

  public recordApprovalRequest(req: ApprovalRequest): boolean {
    const sess = this.deps.getSession(req.sessionId);
    if (!sess || req.generation < sess.generation || sess.status === "closed" || sess.rolledOverTo !== null) {
      return false;
    }
    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    let recorded = false;
    this.ctx.coreDb.transaction(() => {
      const locked = this.deps.getSession(req.sessionId);
      if (
        !locked ||
        req.generation < locked.generation ||
        locked.status === "closed" ||
        locked.rolledOverTo !== null
      ) {
        return;
      }
      // Strict idempotency by approvalId: never duplicate approval_req events, UI alerts,
      // or IM/push cards on reconnect replay, and never reopen already-resolved approvals.
      const existing = this.hasApprovalEventInTx(locked.id, req.approvalId);
      if (existing.hasReq || existing.hasRes) {
        return;
      }
      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET status = 'awaiting_approval', updated_at = ? WHERE id = ? AND status != 'closed' AND rolled_over_to IS NULL",
        )
        .run(now, locked.id);
      const jobUpd = this.ctx.coreDb.db
        .prepare("UPDATE jobs SET state = 'waiting_approval', last_activity_at = ? WHERE run_id = ?")
        .run(now, req.runId);
      if (Number(jobUpd.changes) === 0) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE jobs SET state = 'waiting_approval', last_activity_at = ?
             WHERE id = (
               SELECT id FROM jobs
               WHERE session_id = ? AND state IN ('running', 'stalled', 'queued')
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1
             )`,
          )
          .run(now, locked.id);
      }
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO approval_requests (approval_id, session_id, run_id, generation, status, payload_json, resolved_at, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?)
           ON CONFLICT(approval_id) DO UPDATE SET
             session_id = excluded.session_id,
             run_id = excluded.run_id,
             generation = excluded.generation,
             status = 'pending',
             payload_json = excluded.payload_json,
             resolved_at = NULL`,
        )
        .run(req.approvalId, sess.id, req.runId, req.generation, JSON.stringify(req), now);
      published = this.ctx.appendEventInTx(
        locked.id,
        locked.turnCount,
        req.generation,
        "approval_req",
        req,
        now,
      );
      recorded = true;
    });
    if (published) this.ctx.eventBus.emitDurable(published);
    return recorded;
  }

  private findApprovalRequestPayloadInTx(
    sessionId: string,
    approvalId: string,
  ): ApprovalRequest | null {
    const indexedRow = this.ctx.coreDb.db
      .prepare("SELECT payload_json FROM approval_requests WHERE approval_id = ?")
      .get(approvalId) as { payload_json: string } | undefined;
    if (indexedRow) {
      try {
        return JSON.parse(indexedRow.payload_json) as ApprovalRequest;
      } catch {
        // fall through to session_events scan
      }
    }
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind = 'approval_req'
         ORDER BY seq DESC LIMIT 100`,
      )
      .all(sessionId) as Array<{ payload_json: string }>;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload_json) as ApprovalRequest;
        if (p.approvalId === approvalId) return p;
      } catch {
        // ignore malformed json
      }
    }
    return null;
  }

  public resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
    reason?: string;
    dispatchToNode?: boolean;
  }): { generation: number; nodeId: string } {
    const now = Date.now();
    const canonicalDecision: ApprovalDecision =
      params.decision === "allow_tree" ? "allow_session" : params.decision;
    let published: DurableEventBroadcast | null = null;
    let resolvedGeneration = 0;
    let resolvedNodeId = "";

    this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }

      const upd = this.ctx.coreDb.db
        .prepare(
          `UPDATE approval_requests
           SET status = 'resolved', resolved_at = ?
           WHERE approval_id = ? AND session_id = ? AND status = 'pending' AND generation >= ?`,
        )
        .run(now, params.approvalId, sess.id, sess.generation);

      if (Number(upd.changes) === 0) {
        const existing = this.ctx.coreDb.db
          .prepare("SELECT session_id, status, generation FROM approval_requests WHERE approval_id = ?")
          .get(params.approvalId) as
          | { session_id: string; status: string; generation: number }
          | undefined;
        if (!existing) {
          throw new GuardrailError(
            "APPROVAL_NOT_FOUND",
            `Unknown approval request: ${params.approvalId}`,
          );
        }
        if (existing.session_id !== sess.id) {
          throw new GuardrailError(
            "APPROVAL_SESSION_MISMATCH",
            `Approval request ${params.approvalId} does not belong to session ${sess.id}`,
          );
        }
        if (existing.status !== "pending") {
          throw new GuardrailError(
            "APPROVAL_ALREADY_RESOLVED",
            `Approval request ${params.approvalId} is not pending (status: ${existing.status})`,
          );
        }
        throw new GuardrailError(
          "APPROVAL_STALE_GENERATION",
          `Approval request ${params.approvalId} belongs to stale generation ${existing.generation} (current: ${sess.generation})`,
        );
      }

      this.ctx.coreDb.db
        .prepare(
          "UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'awaiting_approval'",
        )
        .run(now, sess.id);
      this.ctx.coreDb.db
        .prepare(
          "UPDATE jobs SET state = 'running', last_activity_at = ? WHERE session_id = ? AND state = 'waiting_approval'",
        )
        .run(now, sess.id);

      const resolution = {
        approvalId: params.approvalId,
        sessionId: sess.id,
        generation: sess.generation,
        decision: canonicalDecision,
        resolvedBy: params.resolvedBy,
        reason: params.reason,
        resolvedAt: now,
        logicalLaneId: sess.logicalLaneId || sess.id,
        rootSessionId: sess.rootSessionId,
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

      resolvedGeneration = sess.generation;
      resolvedNodeId = sess.nodeId;
    });

    if (published) this.ctx.eventBus.emitDurable(published);
    if (params.dispatchToNode !== false) {
      this.ctx.notifyOutboxEnqueued("control");
    }
    return {
      generation: resolvedGeneration,
      nodeId: resolvedNodeId,
    };
  }

  /**
   * Lists unresolved L2 approval requests across all non-closed sessions for the Needs You inbox
   * via the indexed `approval_requests` table (O(limit), immune to historical LIMIT starvation).
   */
  public listPendingApprovals(limit = 50): PendingApprovalSummary[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 50));
    const reqRows = this.ctx.coreDb.db
      .prepare(
        `SELECT a.approval_id, a.session_id, a.payload_json, a.created_at,
                s.bot_id, s.node_id, s.title, s.edge_kind, s.parent_session_id
         FROM approval_requests a
         JOIN sessions s ON s.id = a.session_id
         WHERE a.status = 'pending' AND s.status != 'closed' AND a.generation >= s.generation
         ORDER BY a.created_at DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;

    if (reqRows.length === 0) return [];

    const out: PendingApprovalSummary[] = [];
    for (const row of reqRows) {
      try {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const approvalId = String(row.approval_id ?? p.approvalId ?? "");
        if (!approvalId) continue;
        const edgeKind: CoreSessionEdgeKind =
          row.edge_kind === "delegation" ||
          row.edge_kind === "rollover" ||
          row.edge_kind === "fork" ||
          row.edge_kind === "sidechat" ||
          row.edge_kind === "room_lane"
            ? row.edge_kind
            : "root";
        out.push({
          approvalId,
          sessionId: String(row.session_id),
          botId: String(row.bot_id),
          nodeId: String(row.node_id),
          sessionTitle: (row.title as string | null) ?? null,
          edgeKind,
          parentSessionId: (row.parent_session_id as string | null) ?? null,
          toolName: String(p.toolName ?? "tool"),
          summary: String(p.summary ?? ""),
          ...(typeof p.commandPreview === "string" ? { commandPreview: p.commandPreview } : {}),
          ...(typeof p.matchedRule === "string" && p.matchedRule.trim().length > 0
            ? { matchedRule: p.matchedRule }
            : {}),
          ...(typeof p.matchedSnippet === "string" && p.matchedSnippet.trim().length > 0
            ? { matchedSnippet: p.matchedSnippet }
            : {}),
          ...(typeof p.denyAllowSession === "boolean"
            ? { denyAllowSession: p.denyAllowSession }
            : {}),
          ...(p.riskTier === "hard_l2" || p.riskTier === "soft_l2"
            ? { riskTier: p.riskTier as ApprovalRiskTier }
            : {}),
          ...(typeof p.grantScopeHint === "string" && p.grantScopeHint.trim().length > 0
            ? { grantScopeHint: p.grantScopeHint }
            : {}),
          level: String(p.level ?? "L2"),
          ...(typeof p.source === "string" ? { source: p.source } : {}),
          ...(p.rawInput !== undefined ? { rawInput: p.rawInput } : {}),
          createdAt: Number(row.created_at),
          ...(typeof p.expiresAt === "number" && Number.isFinite(p.expiresAt) && p.expiresAt > 0
            ? { expiresAt: Math.trunc(p.expiresAt) }
            : {}),
        });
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
    createdAt: number;
  } | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, run_id, node_id, generation, state, created_at FROM jobs
         WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | { id: string; run_id: string; node_id: string; generation: number; state: string; created_at: number }
      | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      jobId: row.id,
      nodeId: row.node_id,
      generation: row.generation,
      state: row.state,
      createdAt: Number(row.created_at),
    };
  }

  /**
   * Resolves the authoritative start timestamp (epoch ms) of the active running turn for `sessionId`
   * by reading the active job's `created_at` (matching the persisted `user_msg`/`child_report` event timestamp).
   */
  public getActiveTurnStartedAt(sessionId: string): number | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT created_at FROM jobs
         WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval', 'checkpointing')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as { created_at?: number } | undefined;
    return typeof row?.created_at === "number" && Number.isFinite(row.created_at) && row.created_at > 0
      ? Number(row.created_at)
      : null;
  }

  /**
   * Batched lookup of active turn start timestamps for a set of running session IDs.
   */
  public getActiveTurnStartedAtMap(sessionIds: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (sessionIds.length === 0) return out;
    const placeholders = sessionIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, MAX(created_at) AS started_at
         FROM jobs
         WHERE session_id IN (${placeholders})
           AND state IN ('queued', 'running', 'waiting_approval', 'checkpointing')
         GROUP BY session_id`,
      )
      .all(...sessionIds) as Array<{ session_id: string; started_at: number }>;
    for (const r of rows) {
      if (typeof r.started_at === "number" && Number.isFinite(r.started_at) && r.started_at > 0) {
        out.set(String(r.session_id), Number(r.started_at));
      }
    }
    return out;
  }

  public recordSteerEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    steerId?: string;
    text: string;
    mode: string;
    artifacts?: unknown[];
  }): DurableEventBroadcast | null {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) return null;
    const now = Date.now();
    const steerId =
      params.steerId?.trim() || `str_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      published = this.ctx.appendEventInTx(
        sess.id,
        sess.turnCount,
        params.generation,
        "user_steer",
        {
          steerId,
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

  private parseStoredArtifacts(raw: unknown): ArtifactRef[] {
    if (!Array.isArray(raw)) return [];
    const out: ArtifactRef[] = [];
    for (const item of raw) {
      const parsed = ArtifactRefSchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  }

  private mapPendingSteerRecoveryRow(row: Record<string, unknown>): PendingSteerRecoveryRecord {
    let artifacts: ArtifactRef[] = [];
    try {
      const parsed = JSON.parse(String(row.artifacts_json ?? "[]"));
      artifacts = this.parseStoredArtifacts(parsed);
    } catch {
      artifacts = [];
    }
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      steerEventId: String(row.steer_event_id),
      steerId: String(row.steer_id),
      originRunId: String(row.origin_run_id),
      originTurn: Number(row.origin_turn),
      originGen: Number(row.origin_gen),
      text: String(row.text),
      artifacts,
      status: String(row.status) as PendingSteerRecoveryStatus,
      dispatchedRunId: row.dispatched_run_id ? String(row.dispatched_run_id) : null,
      createdAt: Number(row.created_at),
      dispatchedAt: row.dispatched_at !== null && row.dispatched_at !== undefined ? Number(row.dispatched_at) : null,
    };
  }

  public findSteerEventById(
    sessionId: string,
    steerId: string,
  ): {
    eventId: string;
    steerId: string;
    runId: string;
    turnIndex: number;
    generation: number;
    text: string;
    mode: string;
    artifacts: ArtifactRef[];
    consumed: boolean;
  } | null {
    const cleanSteerId = steerId.trim();
    if (!cleanSteerId) return null;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT seq, event_id, turn_index, generation, kind, payload_json
         FROM session_events
         WHERE session_id = ?
           AND superseded = 0
           AND kind IN ('user_steer', 'steer', 'steer_consumed', 'assistant_final')
         ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{
      seq: number;
      event_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
    }>;

    let found: {
      seq: number;
      eventId: string;
      steerId: string;
      runId: string;
      turnIndex: number;
      generation: number;
      text: string;
      mode: string;
      artifacts: ArtifactRef[];
      consumed: boolean;
    } | null = null;

    for (const row of rows) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }

      if ((row.kind === "user_steer" || row.kind === "steer") && !found) {
        const rowSteerId =
          typeof payload.steerId === "string" && payload.steerId.trim()
            ? payload.steerId.trim()
            : row.event_id;
        if (rowSteerId === cleanSteerId || row.event_id === cleanSteerId) {
          const mode = typeof payload.mode === "string" ? payload.mode : "prompt_followup";
          found = {
            seq: Number(row.seq),
            eventId: row.event_id,
            steerId: rowSteerId,
            runId: typeof payload.runId === "string" ? payload.runId : "",
            turnIndex: Number(row.turn_index),
            generation: Number(row.generation),
            text: typeof payload.text === "string" ? payload.text : "",
            mode,
            artifacts: this.parseStoredArtifacts(payload.artifacts),
            consumed: mode === "native_steer",
          };
        }
        continue;
      }

      if (!found || Number(row.seq) <= found.seq) continue;

      if (row.kind === "steer_consumed") {
        const consumedSteerId =
          typeof payload.steerId === "string" && payload.steerId.trim()
            ? payload.steerId.trim()
            : null;
        const consumedRunId = typeof payload.runId === "string" ? payload.runId : null;
        if (
          (consumedSteerId && consumedSteerId === found.steerId) ||
          (!consumedSteerId &&
            (consumedRunId ? consumedRunId === found.runId : Number(row.turn_index) === found.turnIndex))
        ) {
          found.consumed = true;
        }
      } else if (
        row.kind === "assistant_final" &&
        Number(row.turn_index) === found.turnIndex &&
        Number(row.generation) === found.generation
      ) {
        found.consumed = true;
      }
    }

    if (!found) return null;
    const { seq: _seq, ...result } = found;
    return result;
  }

  /**
   * Inspects durable `session_events` for `sessionId` and returns all unconsumed `prompt_followup`
   * and `cancel_redirect` `user_steer` events (optionally filtered to `runId`) that have neither a matching
   * `steer_consumed` event nor a subsequent `assistant_final` on the same `(turn_index, generation)`
   * nor an existing recovery entry.
   */
  public findUnconsumedSteersForSession(
    sessionId: string,
    opts?: { runId?: string; includeAlreadyQueued?: boolean },
  ): UnconsumedSteerRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT seq, event_id, turn_index, generation, kind, payload_json, created_at
         FROM session_events
         WHERE session_id = ?
           AND superseded = 0
           AND kind IN ('user_steer', 'steer', 'steer_consumed', 'steer_recovered', 'assistant_final')
         ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{
      seq: number;
      event_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
      created_at: number;
    }>;

    const alreadyTrackedEventIds = new Set<string>();
    if (!opts?.includeAlreadyQueued) {
      const existing = this.ctx.coreDb.db
        .prepare("SELECT steer_event_id FROM pending_steer_recoveries WHERE session_id = ?")
        .all(sessionId) as Array<{ steer_event_id: string }>;
      for (const r of existing) {
        alreadyTrackedEventIds.add(String(r.steer_event_id));
      }
    }

    type TrackedSteer = UnconsumedSteerRecord & { consumed: boolean; recovered: boolean };
    const steers: TrackedSteer[] = [];

    for (const row of rows) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }

      if (row.kind === "user_steer" || row.kind === "steer") {
        const mode = typeof payload.mode === "string" ? payload.mode : "prompt_followup";
        if (mode !== "prompt_followup" && mode !== "cancel_redirect") continue;
        const runId = typeof payload.runId === "string" ? payload.runId : "";
        if (opts?.runId && runId && runId !== opts.runId) continue;
        const steerId =
          typeof payload.steerId === "string" && payload.steerId.trim()
            ? payload.steerId.trim()
            : row.event_id;
        const text = typeof payload.text === "string" ? payload.text : "";
        const artifacts = this.parseStoredArtifacts(payload.artifacts);
        if (!text.trim() && artifacts.length === 0) continue;
        steers.push({
          eventId: row.event_id,
          steerId,
          sessionId,
          runId,
          turnIndex: Number(row.turn_index),
          generation: Number(row.generation),
          text,
          artifacts,
          createdAt: Number(row.created_at),
          consumed: false,
          recovered: alreadyTrackedEventIds.has(row.event_id),
        });
        continue;
      }

      if (row.kind === "steer_consumed") {
        const consumedSteerId =
          typeof payload.steerId === "string" && payload.steerId.trim()
            ? payload.steerId.trim()
            : null;
        const consumedRunId = typeof payload.runId === "string" ? payload.runId : null;
        if (consumedSteerId) {
          const match = steers.find((s) => !s.consumed && s.steerId === consumedSteerId);
          if (match) match.consumed = true;
        } else {
          const match = steers.find(
            (s) =>
              !s.consumed &&
              (consumedRunId ? s.runId === consumedRunId : s.turnIndex === Number(row.turn_index)),
          );
          if (match) match.consumed = true;
        }
        continue;
      }

      if (row.kind === "steer_recovered") {
        const eventIds = Array.isArray(payload.steerEventIds)
          ? payload.steerEventIds.filter((v): v is string => typeof v === "string")
          : [];
        const steerIds = Array.isArray(payload.steerIds)
          ? payload.steerIds.filter((v): v is string => typeof v === "string")
          : [];
        for (const s of steers) {
          if (eventIds.includes(s.eventId) || steerIds.includes(s.steerId)) {
            s.recovered = true;
          }
        }
        continue;
      }

      if (row.kind === "assistant_final") {
        const turnIdx = Number(row.turn_index);
        const gen = Number(row.generation);
        for (const s of steers) {
          if (!s.consumed && !s.recovered && s.turnIndex === turnIdx && s.generation === gen) {
            s.consumed = true;
          }
        }
      }
    }

    return steers
      .filter((s) => !s.consumed && !s.recovered)
      .map(({ consumed: _c, recovered: _r, ...rest }) => rest);
  }

  /**
   * Idempotently enqueues any unconsumed `prompt_followup` steers for `sessionId` into
   * `pending_steer_recoveries` inside an existing transaction.
   */
  public enqueueUnconsumedSteersForRecoveryInTx(
    sessionId: string,
    opts?: { runId?: string; now?: number },
  ): PendingSteerRecoveryRecord[] {
    const unconsumed = this.findUnconsumedSteersForSession(sessionId, {
      ...(opts?.runId ? { runId: opts.runId } : {}),
    });
    if (unconsumed.length === 0) return [];
    const now = opts?.now ?? Date.now();
    const insertStmt = this.ctx.coreDb.db.prepare(
      `INSERT OR IGNORE INTO pending_steer_recoveries (
         id, session_id, steer_event_id, steer_id, origin_run_id,
         origin_turn, origin_gen, text, artifacts_json, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    );
    const insertedIds: string[] = [];
    for (const s of unconsumed) {
      const id = `rec_${s.eventId}`;
      const info = insertStmt.run(
        id,
        sessionId,
        s.eventId,
        s.steerId,
        s.runId,
        s.turnIndex,
        s.generation,
        s.text,
        JSON.stringify(s.artifacts),
        s.createdAt || now,
      );
      if (Number(info.changes) > 0) {
        insertedIds.push(id);
      }
    }
    if (insertedIds.length === 0) return [];
    const placeholders = insertedIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM pending_steer_recoveries
         WHERE id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...insertedIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPendingSteerRecoveryRow(r));
  }

  public enqueueUnconsumedSteersForRecovery(
    sessionId: string,
    opts?: { runId?: string; now?: number },
  ): PendingSteerRecoveryRecord[] {
    return this.ctx.coreDb.transaction(() =>
      this.enqueueUnconsumedSteersForRecoveryInTx(sessionId, opts),
    );
  }

  public listPendingSteerRecoveries(sessionId: string): PendingSteerRecoveryRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM pending_steer_recoveries
         WHERE session_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPendingSteerRecoveryRow(r));
  }

  public listSessionsWithPendingSteerRecoveries(): string[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT DISTINCT session_id FROM pending_steer_recoveries
         WHERE status = 'pending'
         ORDER BY created_at ASC`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => String(r.session_id));
  }

  /**
   * Resets any rows stuck in `claiming` from a prior process crash back to `pending` on startup.
   */
  public recoverStuckClaimingSteerRecoveries(): number {
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_steer_recoveries
         SET status = 'pending'
         WHERE status = 'claiming' AND dispatched_run_id IS NULL`,
      )
      .run();
    return Number(info.changes ?? 0);
  }

  /**
   * Atomically transitions all `pending` steer recoveries for `sessionId` to `claiming` so
   * concurrent triggers (node reconcile + lifecycle completion) can never double-dispatch.
   */
  public claimPendingSteerRecoveries(sessionId: string): PendingSteerRecoveryRecord[] {
    return this.ctx.coreDb.transaction(() => {
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM pending_steer_recoveries
           WHERE session_id = ? AND status = 'pending'
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(sessionId) as Array<Record<string, unknown>>;
      if (rows.length === 0) return [];
      const ids = rows.map((r) => String(r.id));
      const placeholders = ids.map(() => "?").join(", ");
      this.ctx.coreDb.db
        .prepare(
          `UPDATE pending_steer_recoveries SET status = 'claiming' WHERE id IN (${placeholders})`,
        )
        .run(...ids);
      return rows.map((r) => ({ ...this.mapPendingSteerRecoveryRow(r), status: "claiming" as const }));
    });
  }

  public releaseClaimedSteerRecoveries(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_steer_recoveries
         SET status = 'pending'
         WHERE id IN (${placeholders}) AND status = 'claiming'`,
      )
      .run(...ids);
  }

  public markPendingSteerRecoveriesDispatched(
    items: readonly PendingSteerRecoveryRecord[],
    params: {
      sessionId: string;
      runId: string;
      turnIndex?: number;
      generation?: number;
      now?: number;
    },
  ): DurableEventBroadcast | null {
    if (items.length === 0) return null;
    const now = params.now ?? Date.now();
    const ids = items.map((i) => i.id);
    const placeholders = ids.map(() => "?").join(", ");
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE pending_steer_recoveries
           SET status = 'dispatched', dispatched_run_id = ?, dispatched_at = ?
           WHERE id IN (${placeholders})`,
        )
        .run(params.runId, now, ...ids);
      const sess = this.deps.getSession(params.sessionId);
      if (sess) {
        published = this.ctx.appendEventInTx(
          sess.id,
          params.turnIndex ?? sess.turnCount,
          params.generation ?? sess.generation,
          "steer_recovered",
          {
            steerEventIds: items.map((i) => i.steerEventId),
            steerIds: items.map((i) => i.steerId),
            recoveredRunId: params.runId,
            recoveredTurnIndex: params.turnIndex ?? sess.turnCount,
            count: items.length,
          },
          now,
        );
      }
    });
    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    return published;
  }

  public transferPendingSteerRecoveries(fromSessionId: string, toSessionId: string): number {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return 0;
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE pending_steer_recoveries
         SET session_id = ?
         WHERE session_id = ? AND status = 'pending'`,
      )
      .run(toSessionId, fromSessionId);
    return Number(info.changes ?? 0);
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

  private resolveActiveParentSessionId(parentSessionId: string): string {
    let cursor = this.deps.getSession(parentSessionId);
    const visited = new Set<string>();
    while (cursor?.rolledOverTo && !visited.has(cursor.id) && visited.size < 64) {
      visited.add(cursor.id);
      const next = this.deps.getSession(cursor.rolledOverTo);
      if (!next) break;
      cursor = next;
    }
    return cursor?.id ?? parentSessionId;
  }

  /**
   * Returns the session's current effective canonical `SessionPermissionMode`:
   * 1. Irreversible non-owner guest lock -> `"read_only"`
   * 2. Active (`running`/`waiting_approval`) or oldest queued job at `L0` -> `"read_only"`
   * 3. Sidechat dynamic inheritance + monotonic clamping (`rank(effective) <= rank(parent)`, following `rolledOverTo`)
   * 4. Explicit session-level override (`sessions.permission_mode`)
   * 5. Bot default (`bot.permissionMode`)
   */
  public getSessionEffectivePermissionMode(sessionId: string): SessionPermissionMode {
    if (this.deps.isNonOwnerLockedSession?.(sessionId)) {
      return "read_only";
    }

    const activeJob = this.ctx.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state IN ('running', 'waiting_approval')
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (activeJob?.permission_level === "L0") {
      return "read_only";
    }

    const queuedJob = this.ctx.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ? AND state = 'queued'
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (!activeJob && queuedJob?.permission_level === "L0") {
      return "read_only";
    }

    const sess = this.deps.getSession(sessionId);
    if (!sess) return "read_only";

    if (sess.edgeKind === "sidechat") {
      const activeParentId = sess.parentSessionId
        ? this.resolveActiveParentSessionId(sess.parentSessionId)
        : null;
      const parentMode = activeParentId
        ? this.getSessionEffectivePermissionMode(activeParentId)
        : "read_only";
      return clampPermissionMode(sess.permissionMode, parentMode);
    }

    if (sess.permissionMode !== null) {
      return sess.permissionMode;
    }

    const bot = this.deps.getBot(sess.botId);
    return bot?.permissionMode ?? "read_only";
  }

  /**
   * Returns the active turn's effective permission level (bound to the currently executing job
   * so a later queued owner `L1` message can NEVER escalate an in-flight non-owner `L0` turn),
   * falling back to the oldest queued job, explicit session `permissionMode`, or Bot policy.
   */
  public getSessionEffectivePermission(sessionId: string): PermissionLevel {
    if (this.deps.isNonOwnerLockedSession?.(sessionId)) {
      return "L0";
    }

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

    const sess = this.deps.getSession(sessionId);
    if (sess?.edgeKind === "sidechat") {
      return permissionModeToLegacyLevel(this.getSessionEffectivePermissionMode(sess.id));
    }

    if (sess?.permissionMode !== null && sess?.permissionMode !== undefined) {
      return permissionModeToLegacyLevel(sess.permissionMode);
    }

    const bot = sess ? this.deps.getBot(sess.botId) : null;
    return bot?.permissionPolicy ?? "L0";
  }
}
