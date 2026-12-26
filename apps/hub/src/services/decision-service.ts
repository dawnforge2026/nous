import type { DecisionRequestRecord } from "@nous/protocol";
import type { DecisionServiceFacade, HubContext } from "../context.js";

export class DecisionService implements DecisionServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public enrichDecisionRequest(decision: DecisionRequestRecord): DecisionRequestRecord {
    const bot = decision.botId ? this.ctx.orchestrator.getBot(decision.botId) : null;
    const sess = this.ctx.orchestrator.getSession(decision.sessionId);
    return {
      ...decision,
      botName: bot?.name ?? decision.botName ?? null,
      sessionTitle: sess?.title ?? decision.sessionTitle ?? null,
    };
  }

  public broadcastDecisionsUpdated(
    action: string,
    decision?: DecisionRequestRecord,
    extra?: Record<string, unknown>,
  ): void {
    const enriched = decision ? this.enrichDecisionRequest(decision) : undefined;
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "decisions_updated",
        ...(enriched ? { sessionId: enriched.sessionId } : {}),
        payload: {
          action,
          ...(enriched
            ? {
                decision: enriched,
                decisionId: enriched.id,
                sessionId: enriched.sessionId,
                status: enriched.status,
              }
            : {}),
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  public buildDecisionResumePrompt(decision: DecisionRequestRecord): string {
    const optionMap = new Map(decision.options.map((o) => [o.id, o]));
    const selectedIds = decision.selectedOptionIds ?? [];
    const lines: string[] = [
      `[DECISION_ANSWERED decisionId=${decision.id}]`,
      `Title: ${decision.title}`,
      `Question: ${decision.question}`,
    ];
    if (selectedIds.length > 0) {
      lines.push("Selected option(s):");
      for (const id of selectedIds) {
        const opt = optionMap.get(id);
        lines.push(opt ? `- ${opt.label} (${opt.id})` : `- ${id}`);
      }
    }
    if (decision.customText?.trim()) {
      lines.push(`Custom answer: ${decision.customText.trim()}`);
    }
    if (decision.answeredBy) {
      lines.push(`Answered by: ${decision.answeredBy}`);
    }
    lines.push("", "Continue execution using the owner's decision above.");
    return lines.join("\n");
  }

  public async dispatchPendingDecisionResumes(sessionId: string): Promise<boolean> {
    if (this.ctx.decisionResumeInFlight.has(sessionId)) return false;
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess || (sess.status !== "idle" && sess.status !== "paused") || sess.rolledOverTo !== null) {
      return false;
    }

    const pending = this.ctx.orchestrator.peekUndispatchedDecisionResumes(sessionId);
    if (pending.length === 0) return false;

    const dec = pending[0]!;
    this.ctx.decisionResumeInFlight.add(sessionId);
    try {
      const bot = this.ctx.orchestrator.getBot(sess.botId);
      const cwd =
        this.ctx.sessionLastCwd.get(sess.id) ??
        (sess.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        this.ctx.defaultCwd ??
        process.cwd();
      const userPrompt = this.buildDecisionResumePrompt(dec);

      await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: "hub:decision_resume",
        requestId: `decision_resume_${dec.id}`,
        sessionId: sess.id,
        cwd,
        userPrompt,
        useSandbox: this.ctx.defaultUseSandbox,
      });

      this.ctx.orchestrator.markDecisionResumeDispatched(dec.id);
      return true;
    } catch {
      return false;
    } finally {
      this.ctx.decisionResumeInFlight.delete(sessionId);
    }
  }

  public handleSessionBecameIdleForTakeovers(sessionId: string): boolean {
    const undispatchedTakeovers = this.ctx.orchestrator.peekUndispatchedTakeoverResumes(sessionId);
    if (undispatchedTakeovers.length > 0) {
      void this.ctx.services.browser.dispatchPendingTakeoverResumes(sessionId);
      return true;
    }
    const undispatchedDecisions = this.ctx.orchestrator.peekUndispatchedDecisionResumes(sessionId);
    if (undispatchedDecisions.length > 0) {
      void this.dispatchPendingDecisionResumes(sessionId);
      return true;
    }
    const pausedTakeover = this.ctx.orchestrator.transitionSessionToPausedIfTakeoverOpen(sessionId);
    if (pausedTakeover) {
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_status",
          sessionId,
          payload: {
            sessionId,
            status: "paused",
            reason: "browser_takeover",
          },
          createdAt: Date.now(),
        },
      });
      this.ctx.services.browser.broadcastBrowserTakeoversUpdated("session_paused", undefined, {
        sessionId,
        status: "paused",
      });
      return true;
    }
    const pausedDecision =
      this.ctx.orchestrator.transitionSessionToPausedIfDecisionPending(sessionId);
    if (pausedDecision) {
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_status",
          sessionId,
          payload: {
            sessionId,
            status: "paused",
            reason: "decision_pending",
          },
          createdAt: Date.now(),
        },
      });
      this.broadcastDecisionsUpdated("session_paused", undefined, {
        sessionId,
        status: "paused",
      });
      return true;
    }
    return false;
  }
}
