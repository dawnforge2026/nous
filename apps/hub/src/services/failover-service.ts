import type { CircuitResetFilter } from "@nous/core-engine";
import type {
  CanonicalTurnEvent,
  ProviderFailoverMode,
  ProviderHealthEntry,
} from "@nous/protocol";
import type { FailoverServiceFacade, HubContext } from "../context.js";

interface TurnFailoverTrackingState {
  turnIndex: number;
  attempts: number;
  triedTargets: Array<{ provider: string; model: string }>;
}

/**
 * Hub-side Provider Auto-Failover & Circuit Health service:
 * - Intercepts incoming `session.event` frames inside Hub turn lifecycle.
 * - Enforces Zero-Mutation Gate (`mutatingToolCalls === 0` for `same_turn_retry`;
 *   `mutatingToolCalls > 0` transitions cleanly via `next_turn_handoff` without replaying).
 * - Exposes provider circuit breaker snapshots and manual reset helpers.
 */
export class HubFailoverService implements FailoverServiceFacade {
  private readonly turnFailoverBySession = new Map<string, TurnFailoverTrackingState>();

  constructor(private readonly ctx: HubContext) {}

  public clearSessionFailoverState(sessionId: string): void {
    this.turnFailoverBySession.delete(sessionId);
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

      let tracking = this.turnFailoverBySession.get(sess.id);
      if (!tracking || tracking.turnIndex !== sess.turnCount) {
        tracking = {
          turnIndex: sess.turnCount,
          attempts: 0,
          triedTargets: [],
        };
      }

      const decision = this.ctx.orchestrator.evaluateTurnFailover({
        sessionId: sess.id,
        runId: params.runId,
        errorClass: enrichedEvent.errorClass,
        retryableForFailover: enrichedEvent.retryableForFailover,
        errorCode: enrichedEvent.code,
        errorMessage: enrichedEvent.message,
        mutatingToolCalls: enrichedEvent.mutatingToolCalls,
        failoverAttemptInTurn: tracking.attempts,
        triedTargets: tracking.triedTargets,
        retryAfterMs: enrichedEvent.retryAfterMs,
      });

      if (decision.action === "same_turn_retry") {
        tracking.attempts += 1;
        tracking.triedTargets.push(
          { provider: sess.provider, model: sess.model },
          { provider: decision.target.provider, model: decision.target.model },
        );
        this.turnFailoverBySession.set(sess.id, tracking);

        this.ctx.orchestrator.applyFailoverTransition({
          sessionId: sess.id,
          failedRunId: params.runId,
          decision,
        });
        this.broadcastProviderHealthUpdated("failover_retry", {
          nodeId: sess.nodeId,
          fromProvider: sess.provider,
          toProvider: decision.target.provider,
        });

        // Kick turn outbox immediately so fallback retry starts with minimal latency
        void this.ctx.outbox.drainLane("turn");
        return {
          accepted: true,
          failoverTriggered: true,
          mode: "same_turn_retry",
        };
      }

      if (decision.action === "next_turn_handoff") {
        this.turnFailoverBySession.delete(sess.id);
        // Record the failed turn error cleanly first, then switch session provider/model for the next turn (NO replay!)
        this.ctx.orchestrator.ingestTurnEvent({
          ...params,
          event: enrichedEvent,
        });
        this.ctx.orchestrator.applyFailoverTransition({
          sessionId: sess.id,
          failedRunId: params.runId,
          decision,
        });
        this.broadcastProviderHealthUpdated("failover_handoff", {
          nodeId: sess.nodeId,
          fromProvider: sess.provider,
          toProvider: decision.target.provider,
        });
        return {
          accepted: true,
          failoverTriggered: true,
          mode: "next_turn_handoff",
        };
      }

      this.turnFailoverBySession.delete(sess.id);
      const res = this.ctx.orchestrator.ingestTurnEvent({
        ...params,
        event: enrichedEvent,
      });
      if (decision.action === "no_failover" && decision.reason !== "non_retryable_error") {
        this.broadcastProviderHealthUpdated("failure_recorded", {
          nodeId: sess.nodeId,
          provider: sess.provider,
          model: sess.model,
        });
      }
      return { ...res, failoverTriggered: false };
    }

    return this.ctx.orchestrator.ingestTurnEvent({
      ...params,
      event: enrichedEvent,
    });
  }
}
