import { GuardrailError } from "@nous/core-engine";
import {
  isNonCacheableHubRedline,
  isSafeGrantBundleRule,
  type ApprovalGrantRecord,
  type DecisionOptionInput,
  type DecisionRequestRecord,
} from "@nous/protocol";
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

  /**
   * Hard security guard for decision option `grantBundle` declarations.
   * Unconditionally rejects any Hard L2 rule (`HARD_L2_CANNOT_BE_BUNDLED`) and any
   * wildcard/malformed rule identifier (`INVALID_GRANT_BUNDLE_RULE`).
   */
  public validateOptionGrantBundles(
    options: ReadonlyArray<Pick<DecisionOptionInput, "label" | "grantBundle">>,
  ): void {
    for (const opt of options) {
      if (!opt.grantBundle || opt.grantBundle.length === 0) continue;
      for (const item of opt.grantBundle) {
        const rule = typeof item.matchedRule === "string" ? item.matchedRule.trim() : "";
        if (!rule) {
          throw new GuardrailError(
            "INVALID_GRANT_BUNDLE_RULE",
            `Decision option "${opt.label}" contains an empty grantBundle matchedRule`,
          );
        }
        if (isNonCacheableHubRedline(rule)) {
          throw new GuardrailError(
            "HARD_L2_CANNOT_BE_BUNDLED",
            `Non-cacheable redline rule "${rule}" cannot be bundled into decision option "${opt.label}"`,
          );
        }
        if (!isSafeGrantBundleRule(rule)) {
          throw new GuardrailError(
            "INVALID_GRANT_BUNDLE_RULE",
            `Invalid grantBundle matchedRule "${rule}" on option "${opt.label}": wildcards and whitespace are not allowed`,
          );
        }
      }
    }
  }

  /**
   * Persistent approval grants are deprecated and removed; returns an empty array
   * after running validation for backward-compatible callers.
   */
  public mintDecisionGrantBundle(
    decision: DecisionRequestRecord,
    opts?: { skipGrantBundle?: boolean; now?: number },
  ): ApprovalGrantRecord[] {
    if (decision.status !== "answered" || opts?.skipGrantBundle) {
      return [];
    }
    const selectedIds = decision.selectedOptionIds ?? [];
    if (selectedIds.length === 0) return [];
    const optionById = new Map(decision.options.map((o) => [o.id, o]));
    const selectedOptions = selectedIds
      .map((id) => optionById.get(id))
      .filter((o): o is NonNullable<typeof o> => Boolean(o));
    this.validateOptionGrantBundles(selectedOptions);
    return [];
  }

  public answerDecisionWithGrantBundle(
    decisionId: string,
    input: {
      selectedOptionIds?: string[];
      customText?: string;
      answeredBy?: string;
      skipGrantBundle?: boolean;
    },
  ): {
    decision: DecisionRequestRecord;
    shouldResume: boolean;
    supersededReason?: string;
    mintedGrants: ApprovalGrantRecord[];
  } {
    // Pre-validate selected option grant bundles BEFORE mutating decision status so any
    // tampered or newly-hardened Hard L2 rule fails cleanly without transitioning state.
    const existing = this.ctx.orchestrator.getDecisionRequest(decisionId);
    if (existing && existing.status === "pending" && input.selectedOptionIds?.length) {
      const optionById = new Map(existing.options.map((o) => [o.id, o]));
      const selectedOptions = input.selectedOptionIds
        .map((id) => optionById.get(id.trim()))
        .filter((o): o is NonNullable<typeof o> => Boolean(o));
      this.validateOptionGrantBundles(selectedOptions);
    }

    const resolved = this.ctx.orchestrator.answerDecisionRequest(decisionId, {
      selectedOptionIds: input.selectedOptionIds,
      customText: input.customText,
      answeredBy: input.answeredBy ?? "owner",
    });

    const mintedGrants = this.mintDecisionGrantBundle(resolved.decision, {
      skipGrantBundle: input.skipGrantBundle,
    });

    this.broadcastDecisionsUpdated(
      "answered",
      resolved.decision,
      mintedGrants.length > 0 ? { mintedGrants } : undefined,
    );

    return {
      decision: resolved.decision,
      shouldResume: resolved.shouldResume,
      ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
      mintedGrants,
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
