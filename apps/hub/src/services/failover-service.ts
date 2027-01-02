import type { CircuitResetFilter } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import type {
  CanonicalTurnEvent,
  FailoverErrorClass,
  ProviderFailoverMode,
  ProviderHealthEntry,
} from "@nous/protocol";
import type { FailoverServiceFacade, HubContext } from "../context.js";

export type SetupTimeoutOperation =
  | "initialize"
  | "session/new"
  | "session/resume"
  | "session/load"
  | "session/setConfigOption"
  | "session/set_mode";

export interface SetupTimeoutClassification {
  isSetupTimeout: boolean;
  operation?: SetupTimeoutOperation;
  timeoutMs?: number;
  providerId?: string;
  errorClass?: FailoverErrorClass;
  retryableForFailover?: boolean;
  reason: string;
}

export interface FailoverDiagnosticRecord {
  timestamp: number;
  sessionId: string;
  runId: string;
  nodeId: string;
  providerId: string;
  model: string;
  targetProviderId?: string;
  targetModel?: string;
  errorClass: FailoverErrorClass;
  reason: string;
  outcome: "same_turn_retry" | "next_turn_handoff" | "no_failover";
  noFailoverReason?: string;
  isSetupTimeout: boolean;
  setupOperation?: SetupTimeoutOperation;
  mutatingToolCalls: number;
  retryableForFailover: boolean;
  elapsedMs: number;
  timeoutMs?: number;
}

interface TurnFailoverTrackingState {
  turnIndex: number;
  attempts: number;
  triedTargets: Array<{ provider: string; model: string }>;
}

const MAX_RECENT_DIAGNOSTICS = 200;

const SETUP_TIMEOUT_OP_RE =
  /(?:acp\s+)?(session\/new|session\/resume|session\/load|session\/setConfigOption|session\/set_mode|initialize)\s+(?:rpc\s+)?(?:timed?\s*out|timeout)/i;

const SETUP_TIMEOUT_MS_RE = /\((\d+)\s*ms\)|\b(\d+)\s*ms\b/i;
const SETUP_TIMEOUT_PROVIDER_RE = /\bfor\s+([a-z0-9][a-z0-9._-]{0,63})/i;

function normalizeSetupOperation(raw: string | undefined): SetupTimeoutOperation | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "initialize") return "initialize";
  if (lower === "session/new") return "session/new";
  if (lower === "session/resume") return "session/resume";
  if (lower === "session/load") return "session/load";
  if (lower === "session/setconfigoption") return "session/setConfigOption";
  if (lower === "session/set_mode") return "session/set_mode";
  return undefined;
}

/**
 * Deterministically classifies ACP setup RPC timeouts (`session/new`, `session/resume`,
 * `session/load`, `initialize`, `session/setConfigOption`, `session/set_mode`) while
 * strictly enforcing the Zero-Mutation Gate:
 * - When `mutatingToolCalls === 0`: classified as `provider_timeout` with `retryableForFailover = true`.
 * - When `mutatingToolCalls > 0`: `retryableForFailover = false` so failover NEVER retries or switches
 *   after side-effecting tool mutations occurred.
 */
export function classifySetupTimeoutForFailover(input: {
  code?: string;
  message: string;
  errorClass?: FailoverErrorClass;
  retryableForFailover?: boolean;
  mutatingToolCalls: number;
  fallbackProviderId?: string;
}): SetupTimeoutClassification {
  const safeMessage = redactSecrets(input.message ?? "");
  const codeUpper = (input.code ?? "").trim().toUpperCase();
  const opMatch = SETUP_TIMEOUT_OP_RE.exec(safeMessage);
  const explicitSetupCode = codeUpper === "ACP_SETUP_TIMEOUT";
  const isSetupTimeout = Boolean(opMatch || explicitSetupCode);

  if (!isSetupTimeout) {
    return {
      isSetupTimeout: false,
      ...(input.errorClass ? { errorClass: input.errorClass } : {}),
      ...(input.retryableForFailover !== undefined
        ? { retryableForFailover: input.retryableForFailover }
        : {}),
      ...(input.fallbackProviderId ? { providerId: input.fallbackProviderId } : {}),
      reason: input.errorClass ?? "provider_error",
    };
  }

  const operation = normalizeSetupOperation(opMatch?.[1]);
  const msMatch = SETUP_TIMEOUT_MS_RE.exec(safeMessage);
  const parsedMsRaw = msMatch?.[1] ?? msMatch?.[2];
  const parsedMs = parsedMsRaw ? Number.parseInt(parsedMsRaw, 10) : undefined;
  const timeoutMs =
    parsedMs !== undefined && Number.isFinite(parsedMs) && parsedMs >= 0 ? parsedMs : undefined;
  const providerMatch = SETUP_TIMEOUT_PROVIDER_RE.exec(safeMessage);
  const providerId = providerMatch?.[1] ?? input.fallbackProviderId;

  const mutating = Math.max(0, Math.trunc(input.mutatingToolCalls));
  if (mutating > 0) {
    return {
      isSetupTimeout: true,
      ...(operation ? { operation } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(providerId ? { providerId } : {}),
      errorClass: "provider_timeout",
      retryableForFailover: false,
      reason: operation
        ? `acp_setup_timeout_blocked_by_mutation:${operation}`
        : "acp_setup_timeout_blocked_by_mutation",
    };
  }

  return {
    isSetupTimeout: true,
    ...(operation ? { operation } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(providerId ? { providerId } : {}),
    errorClass: "provider_timeout",
    retryableForFailover: true,
    reason: operation ? `acp_setup_timeout:${operation}` : "acp_setup_timeout",
  };
}

/**
 * Hub-side Provider Auto-Failover & Circuit Health service:
 * - Intercepts incoming `session.event` frames inside Hub turn lifecycle.
 * - Classifies `session/new` & `session/resume` setup timeouts (`30000ms`) as retryable
 *   failover triggers ONLY when `mutatingToolCalls === 0` (Zero-Mutation Gate preserved),
 *   never downgrading to unconfigured providers.
 * - Enforces Zero-Mutation Gate (`mutatingToolCalls === 0` for `same_turn_retry`;
 *   `mutatingToolCalls > 0` transitions cleanly via `next_turn_handoff` for non-setup runtime
 *   errors without replaying, and blocks switching on setup timeouts with mutations).
 * - Records structured diagnostics (`reason`, `elapsedMs`, `providerId`) in a bounded ring buffer.
 * - Exposes provider circuit breaker snapshots and manual reset helpers.
 */
export class HubFailoverService implements FailoverServiceFacade {
  private readonly turnFailoverBySession = new Map<string, TurnFailoverTrackingState>();
  private readonly recentDiagnostics: FailoverDiagnosticRecord[] = [];

  constructor(private readonly ctx: HubContext) {}

  public clearSessionFailoverState(sessionId: string): void {
    this.turnFailoverBySession.delete(sessionId);
  }

  public getRecentDiagnostics(filter?: {
    sessionId?: string;
    providerId?: string;
    limit?: number;
  }): FailoverDiagnosticRecord[] {
    let items = this.recentDiagnostics;
    if (filter?.sessionId) {
      items = items.filter((d) => d.sessionId === filter.sessionId);
    }
    if (filter?.providerId) {
      items = items.filter((d) => d.providerId === filter.providerId);
    }
    const limit =
      typeof filter?.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.trunc(filter.limit)
        : items.length;
    return items.slice(-limit).map((d) => ({ ...d }));
  }

  public getProviderHealth(
    filter?: CircuitResetFilter,
  ): { providers: ProviderHealthEntry[]; generatedAt: number } {
    return {
      providers: this.ctx.orchestrator.getProviderHealth(filter),
      generatedAt: Date.now(),
    };
  }

  public resetProviderCircuit(
    filter?: CircuitResetFilter,
  ): {
    ok: true;
    resetCount: number;
    clearedKeys: string[];
    providers: ProviderHealthEntry[];
  } {
    const res = this.ctx.orchestrator.resetProviderCircuit(filter);
    const providers = this.ctx.orchestrator.getProviderHealth(filter);
    this.broadcastProviderHealthUpdated("reset", filter ? { ...filter } : undefined);
    return {
      ok: true,
      resetCount: res.resetCount,
      clearedKeys: res.clearedKeys,
      providers,
    };
  }

  private recordDiagnostic(record: FailoverDiagnosticRecord): void {
    this.recentDiagnostics.push(record);
    if (this.recentDiagnostics.length > MAX_RECENT_DIAGNOSTICS) {
      this.recentDiagnostics.splice(0, this.recentDiagnostics.length - MAX_RECENT_DIAGNOSTICS);
    }
  }

  private resolveTurnElapsedMs(
    runId: string,
    fallbackStartedAt: number | undefined,
    timeoutMs: number | undefined,
    now: number,
  ): number {
    let startedAt: number | undefined;
    try {
      const row = this.ctx.coreDb?.db
        ?.prepare(
          `SELECT created_at FROM outbox_effects
           WHERE run_id = ? AND effect_type = 'node.run_turn'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(runId) as { created_at?: number } | undefined;
      if (typeof row?.created_at === "number" && Number.isFinite(row.created_at)) {
        startedAt = row.created_at;
      }
    } catch {
      // Fall back to session updatedAt / parsed timeoutMs if DB lookup is unavailable
    }
    const baseStart = startedAt ?? fallbackStartedAt;
    const measured = baseStart !== undefined ? Math.max(0, now - baseStart) : 0;
    return Math.max(measured, timeoutMs ?? 0);
  }

  private broadcastProviderHealthUpdated(
    action: string,
    extra?: Record<string, unknown>,
  ): void {
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "provider_health_updated",
        payload: {
          action,
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  public handleIncomingTurnEvent(params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
    nodeSeq?: number;
  }): {
    accepted: boolean;
    reason?: string;
    failoverTriggered?: boolean;
    mode?: ProviderFailoverMode;
    diagnostic?: FailoverDiagnosticRecord;
  } {
    const enrichedEvent = this.ctx.services.turnLifecycle.enrichIncomingTurnEvent(
      params.sessionId,
      params.event,
    );

    if (enrichedEvent.type === "native_meta") {
      const sess = this.ctx.orchestrator.getSession(params.sessionId);
      if (sess) {
        this.ctx.services.nativeCapabilities.recordFromTurnEvent(sess, enrichedEvent);
      }
      return { accepted: true };
    }

    if (enrichedEvent.type === "collab_room_event") {
      const sess = this.ctx.orchestrator.getSession(params.sessionId);
      if (!sess) return { accepted: false, reason: "session_not_found" };
      if (params.generation < sess.generation) {
        return { accepted: false, reason: "stale_generation" };
      }
      this.ctx.services.turnLifecycle.projectExternalCollabRoomEvent(
        params.sessionId,
        enrichedEvent,
      );
      return { accepted: true };
    }

    if (enrichedEvent.type === "acp_extension" && enrichedEvent.kind === "quota_status") {
      const sess = this.ctx.orchestrator.getSession(params.sessionId);
      if (sess) {
        this.ctx.services.cliQuota.recordPassiveAcpQuotaEvent(
          sess.nodeId,
          enrichedEvent.provider ?? sess.provider,
          enrichedEvent,
        );
      }
    }

    if (enrichedEvent.type === "done") {
      this.turnFailoverBySession.delete(params.sessionId);
      const res = this.ctx.orchestrator.ingestTurnEvent({
        ...params,
        event: enrichedEvent,
      });
      return res;
    }

    if (enrichedEvent.type === "error") {
      const sess = this.ctx.orchestrator.getSession(params.sessionId);
      if (!sess) return { accepted: false, reason: "session_not_found" };
      if (params.generation < sess.generation) {
        return { accepted: false, reason: "stale_generation" };
      }

      const now = Date.now();
      let tracking = this.turnFailoverBySession.get(sess.id);
      if (!tracking || tracking.turnIndex !== sess.turnCount) {
        tracking = {
          turnIndex: sess.turnCount,
          attempts: 0,
          triedTargets: [],
        };
      }

      const effectiveMutatingToolCalls = this.ctx.orchestrator.getRunMutatingToolCallCount(
        params.runId,
        enrichedEvent.mutatingToolCalls,
      );
      const setupClassification = classifySetupTimeoutForFailover({
        code: enrichedEvent.code,
        message: enrichedEvent.message,
        errorClass: enrichedEvent.errorClass,
        retryableForFailover: enrichedEvent.retryableForFailover,
        mutatingToolCalls: effectiveMutatingToolCalls,
        fallbackProviderId: sess.provider,
      });
      const elapsedMs = this.resolveTurnElapsedMs(
        params.runId,
        sess.updatedAt,
        setupClassification.timeoutMs,
        now,
      );

      const evaluatedErrorClass = setupClassification.errorClass ?? enrichedEvent.errorClass;
      const evaluatedRetryable =
        setupClassification.retryableForFailover ?? enrichedEvent.retryableForFailover;

      const decision = this.ctx.orchestrator.evaluateTurnFailover({
        sessionId: sess.id,
        runId: params.runId,
        errorClass: evaluatedErrorClass,
        retryableForFailover: evaluatedRetryable,
        errorCode: enrichedEvent.code,
        errorMessage: enrichedEvent.message,
        mutatingToolCalls: effectiveMutatingToolCalls,
        failoverAttemptInTurn: tracking.attempts,
        triedTargets: tracking.triedTargets,
        retryAfterMs: enrichedEvent.retryAfterMs,
        now,
      });

      // Defensive configured-fallback invariant: NEVER downgrade to an unconfigured provider/model
      const bot = this.ctx.orchestrator.getBot(sess.botId);
      const targetIsConfigured =
        decision.action === "no_failover" ||
        Boolean(
          bot?.fallbackProviders?.some(
            (fb) => fb.provider === decision.target.provider && fb.model === decision.target.model,
          ),
        );

      if (decision.action === "same_turn_retry" && targetIsConfigured) {
        const diagnostic: FailoverDiagnosticRecord = {
          timestamp: now,
          sessionId: sess.id,
          runId: params.runId,
          nodeId: sess.nodeId,
          providerId: sess.provider,
          model: sess.model,
          targetProviderId: decision.target.provider,
          targetModel: decision.target.model,
          errorClass: decision.payload.errorClass,
          reason: setupClassification.isSetupTimeout
            ? setupClassification.reason
            : decision.payload.errorClass,
          outcome: "same_turn_retry",
          isSetupTimeout: setupClassification.isSetupTimeout,
          ...(setupClassification.operation ? { setupOperation: setupClassification.operation } : {}),
          mutatingToolCalls: effectiveMutatingToolCalls,
          retryableForFailover: true,
          elapsedMs,
          ...(setupClassification.timeoutMs !== undefined
            ? { timeoutMs: setupClassification.timeoutMs }
            : {}),
        };
        this.recordDiagnostic(diagnostic);

        tracking.attempts += 1;
        tracking.triedTargets.push(
          { provider: sess.provider, model: sess.model },
          { provider: decision.target.provider, model: decision.target.model },
        );
        this.turnFailoverBySession.set(sess.id, tracking);

        const rawTargetEffort = decision.target.effort ?? sess.effort;
        const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
          nodeId: sess.nodeId,
          provider: decision.target.provider,
          model: decision.target.model,
          effort: rawTargetEffort,
        });
        const effectiveDecision =
          clampedEffort !== rawTargetEffort
            ? {
                ...decision,
                target: { ...decision.target, effort: clampedEffort },
                payload: { ...decision.payload, toEffort: clampedEffort },
              }
            : decision;

        this.ctx.orchestrator.applyFailoverTransition({
          sessionId: sess.id,
          failedRunId: params.runId,
          decision: effectiveDecision,
        });
        if (decision.target.provider !== sess.provider) {
          this.ctx.services.nativeCapabilities.clearSessionSnapshot(sess.id);
        }
        this.broadcastProviderHealthUpdated("failover_retry", {
          nodeId: sess.nodeId,
          providerId: sess.provider,
          fromProvider: sess.provider,
          toProvider: decision.target.provider,
          reason: diagnostic.reason,
          elapsedMs: diagnostic.elapsedMs,
          isSetupTimeout: diagnostic.isSetupTimeout,
          ...(diagnostic.setupOperation ? { setupOperation: diagnostic.setupOperation } : {}),
        });

        // Kick turn outbox immediately so fallback retry starts with minimal latency
        void this.ctx.outbox.drainLane("turn");
        return {
          accepted: true,
          failoverTriggered: true,
          mode: "same_turn_retry",
          diagnostic,
        };
      }

      if (decision.action === "next_turn_handoff" && targetIsConfigured) {
        const diagnostic: FailoverDiagnosticRecord = {
          timestamp: now,
          sessionId: sess.id,
          runId: params.runId,
          nodeId: sess.nodeId,
          providerId: sess.provider,
          model: sess.model,
          targetProviderId: decision.target.provider,
          targetModel: decision.target.model,
          errorClass: decision.payload.errorClass,
          reason: setupClassification.isSetupTimeout
            ? setupClassification.reason
            : decision.payload.errorClass,
          outcome: "next_turn_handoff",
          isSetupTimeout: setupClassification.isSetupTimeout,
          ...(setupClassification.operation ? { setupOperation: setupClassification.operation } : {}),
          mutatingToolCalls: effectiveMutatingToolCalls,
          retryableForFailover: true,
          elapsedMs,
          ...(setupClassification.timeoutMs !== undefined
            ? { timeoutMs: setupClassification.timeoutMs }
            : {}),
        };
        this.recordDiagnostic(diagnostic);

        this.turnFailoverBySession.delete(sess.id);
        // Record the failed turn error cleanly first, then switch session provider/model for the next turn (NO replay!)
        this.ctx.orchestrator.ingestTurnEvent({
          ...params,
          event: enrichedEvent,
        });
        const rawTargetEffort = decision.target.effort ?? sess.effort;
        const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
          nodeId: sess.nodeId,
          provider: decision.target.provider,
          model: decision.target.model,
          effort: rawTargetEffort,
        });
        const effectiveDecision =
          clampedEffort !== rawTargetEffort
            ? {
                ...decision,
                target: { ...decision.target, effort: clampedEffort },
                payload: { ...decision.payload, toEffort: clampedEffort },
              }
            : decision;

        this.ctx.orchestrator.applyFailoverTransition({
          sessionId: sess.id,
          failedRunId: params.runId,
          decision: effectiveDecision,
        });
        if (decision.target.provider !== sess.provider) {
          this.ctx.services.nativeCapabilities.clearSessionSnapshot(sess.id);
        }
        this.broadcastProviderHealthUpdated("failover_handoff", {
          nodeId: sess.nodeId,
          providerId: sess.provider,
          fromProvider: sess.provider,
          toProvider: decision.target.provider,
          reason: diagnostic.reason,
          elapsedMs: diagnostic.elapsedMs,
          isSetupTimeout: diagnostic.isSetupTimeout,
          ...(diagnostic.setupOperation ? { setupOperation: diagnostic.setupOperation } : {}),
        });
        return {
          accepted: true,
          failoverTriggered: true,
          mode: "next_turn_handoff",
          diagnostic,
        };
      }

      const noFailoverReason =
        decision.action === "no_failover" ? decision.reason : "unconfigured_fallback_blocked";
      const diagnosticErrorClass: FailoverErrorClass =
        decision.action === "no_failover" ? decision.errorClass : decision.payload.errorClass;
      const diagnostic: FailoverDiagnosticRecord = {
        timestamp: now,
        sessionId: sess.id,
        runId: params.runId,
        nodeId: sess.nodeId,
        providerId: sess.provider,
        model: sess.model,
        errorClass: diagnosticErrorClass,
        reason: setupClassification.isSetupTimeout
          ? setupClassification.reason
          : noFailoverReason,
        outcome: "no_failover",
        noFailoverReason,
        isSetupTimeout: setupClassification.isSetupTimeout,
        ...(setupClassification.operation ? { setupOperation: setupClassification.operation } : {}),
        mutatingToolCalls: effectiveMutatingToolCalls,
        retryableForFailover: Boolean(evaluatedRetryable),
        elapsedMs,
        ...(setupClassification.timeoutMs !== undefined
          ? { timeoutMs: setupClassification.timeoutMs }
          : {}),
      };
      this.recordDiagnostic(diagnostic);

      this.turnFailoverBySession.delete(sess.id);
      const res = this.ctx.orchestrator.ingestTurnEvent({
        ...params,
        event: enrichedEvent,
      });
      if (decision.action === "no_failover" && decision.reason !== "non_retryable_error") {
        this.broadcastProviderHealthUpdated("failure_recorded", {
          nodeId: sess.nodeId,
          providerId: sess.provider,
          provider: sess.provider,
          model: sess.model,
          reason: diagnostic.reason,
          elapsedMs: diagnostic.elapsedMs,
          isSetupTimeout: diagnostic.isSetupTimeout,
          ...(diagnostic.setupOperation ? { setupOperation: diagnostic.setupOperation } : {}),
        });
      }
      return { ...res, failoverTriggered: false, diagnostic };
    }

    return this.ctx.orchestrator.ingestTurnEvent({
      ...params,
      event: enrichedEvent,
    });
  }
}
