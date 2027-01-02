import { createHash, randomUUID } from "node:crypto";
import {
  buildApprovalCard,
  buildDecisionCard,
  ChannelGateway,
  isAuthorizedOwner,
  resolveChannelRoute,
  type ResolvedApprovalOutcome,
} from "@nous/channel-sdk";
import {
  buildMemoryCardStatKey,
  CONTROL_OUTBOX_MAX_ATTEMPTS,
  GuardrailError,
  isPermanentCronTriggerError,
  isSilentNoReply,
  OUTBOX_MAX_BACKOFF_MS,
  type FederationCancelRemoteOutboxPayload,
  type FederationNotifyCallbackOutboxPayload,
} from "@nous/core-engine";
import {
  distillSkillDraftFromFriction,
  extractCanonicalEntities,
  extractFrictionEntries,
  findSimilarSkillOrDraft,
  hasExplicitFrictionHeading,
  isIntentionalCancellationError,
  isTaskKillOrCancelToolCall,
  redactSecrets,
  redactUnknownPayload,
  tokenizeBilingualText,
} from "@nous/knowledge";
import {
  compileSafeRegex,
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  isNousHubMcpServerName,
  isReservedMcpServerName,
  type ApprovalRequest,
  type ChannelRouteRule,
  type CronJob,
  type InvariantEntry,
  type McpServerConfig,
  type MemoryCardDetail,
  type OutboundResponse,
  type SessionQueueState,
} from "@nous/protocol";
import type {
  HubContext,
  LiveTextSnapshot,
  LiveThinkingSnapshot,
  OutboxAndEventsServiceFacade,
} from "../context.js";
import { NodeRpcError, sanitizeDesktopCuaToolInput } from "../desktop-cua-helpers.js";
import { sanitizeMobileCuaToolInput } from "../mobile-cua-helpers.js";
import { broadcastExternalDelegationUpdated } from "../routes/federation.js";
import { getAnomalyService } from "./anomaly-service.js";
import { ChannelStreamingBridge } from "./channel-streaming-bridge.js";
import {
  DEFAULT_DELTA_COALESCE_WINDOW_MS,
  EphemeralDeltaCoalescer,
} from "./delta-coalescer.js";
import { extractFirstSafePullRequestUrl } from "./federation.js";
import {
  isSyntheticOrAutomatedPrompt,
  matchesExplicitUserCorrectionCue,
} from "./memory-consolidator.js";
import {
  buildSidechatParentContext,
  buildSidechatSystemInstructions,
} from "./sidechat-context.js";
import { prepareTurnRuntimeOverridesForDispatch } from "./turn-lifecycle.js";
import {
  extractBindingChannelMeta,
  isWildcardBindHost,
  truncateToUtf8Bytes,
} from "../utils/http-helpers.js";
import { NodeDrainingForHandoverError, NodeNotConnectedError } from "../ws/node-bridge.js";

export const MAX_LIVE_THINKING_SNAPSHOT_BYTES = 16 * 1024;
export const MAX_LIVE_TEXT_SNAPSHOT_BYTES = 64 * 1024;
export const WAKEUP_BUSY_DEFER_MS = 15_000;

const JIT_CORROBORATION_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "when",
  "what",
  "where",
  "which",
  "should",
  "must",
  "never",
  "always",
  "using",
  "after",
  "before",
  "about",
  "error",
  "file",
  "files",
  "code",
  "test",
  "tests",
  "check",
  "build",
  "run",
  "use",
  "make",
  "need",
  "only",
  "also",
  "default",
  "config",
  "status",
  "update",
  "local",
  "remote",
  "value",
  "output",
  "input",
  "global",
  "project",
  "pack",
  "bot",
  "memory",
  "pitfall",
  "preference",
  "decision",
]);

function isJitMemoryCardCorroboratedInTurn(params: {
  cardKey: string;
  card?: MemoryCardDetail;
  turnEvidenceLower: string;
  turnEvidenceTokens: ReadonlySet<string>;
  actionableToolErrorOutputs: readonly string[];
}): boolean {
  const { cardKey, card, turnEvidenceLower, turnEvidenceTokens, actionableToolErrorOutputs } = params;

  // 1. Key or category/key appears directly in assistant finalText or tool call arguments
  const keySlug = (card?.key ?? cardKey.split(":").pop() ?? "").trim().toLowerCase();
  if (keySlug.length >= 4 && turnEvidenceLower.includes(keySlug)) {
    return true;
  }
  if (card) {
    const catKey = `${card.category}/${card.key}`.toLowerCase();
    if (turnEvidenceLower.includes(catKey)) {
      return true;
    }

    // 2. Error regex triggered in this turn while turn still completed cleanly (< 3 actionable errors)
    if (actionableToolErrorOutputs.length > 0 && card.triggers?.errorRegex?.length) {
      for (const pat of card.triggers.errorRegex) {
        const re = compileSafeRegex(pat, "i");
        if (re && actionableToolErrorOutputs.some((out) => re.test(out))) {
          return true;
        }
      }
    }

    // 3. >= 2 distinctive entities/tokens from the card appear in finalText or tool calls/arguments
    const distinctive = new Set<string>();
    const addCandidate = (raw: string) => {
      const clean = raw.trim().toLowerCase();
      if (!clean || JIT_CORROBORATION_STOPWORDS.has(clean)) return;
      const hasCjk = /[\u4e00-\u9fff]/.test(clean);
      if (hasCjk ? clean.length < 2 : clean.length < 3) return;
      if (/^\d+$/.test(clean)) return;
      distinctive.add(clean);
    };
    for (const ent of card.entities ?? []) addCandidate(ent);
    for (const kw of card.triggers?.keywords ?? []) addCandidate(kw);
    for (const cmd of card.triggers?.commands ?? []) addCandidate(cmd);
    for (const ent of extractCanonicalEntities(`${card.key} ${card.summary}`, 12)) {
      const hasCjk = /[\u4e00-\u9fff]/.test(ent);
      if (hasCjk || ent.length >= 4) {
        addCandidate(ent);
      }
    }

    let matchedCount = 0;
    for (const item of distinctive) {
      const matched =
        item.includes(" ") ||
        item.includes("-") ||
        item.includes("_") ||
        item.includes(".") ||
        item.includes("/") ||
        /[\u4e00-\u9fff]/.test(item)
          ? turnEvidenceLower.includes(item)
          : turnEvidenceTokens.has(item);
      if (matched) {
        matchedCount += 1;
        if (matchedCount >= 2) return true;
      }
    }
  }

  return false;
}

export function broadcastWorkstreamUpdate(
  broadcastUi: HubContext["broadcastUi"],
  workstreamId: string,
  action: string,
  extra?: Record<string, unknown>,
): void {
  broadcastUi({
    scope: "durable",
    event: {
      kind: "workstream_updated",
      workstreamId,
      payload: {
        workstreamId,
        action,
        ...(extra ?? {}),
      },
      createdAt: Date.now(),
    },
  });
}

export function broadcastNodeStatus(
  broadcastUi: HubContext["broadcastUi"],
  nodeId: string,
  status: "online" | "offline",
  extra?: {
    lastHeartbeat?: number;
    cpuLoadPct?: number | null;
    memoryUsedMb?: number | null;
    memoryTotalMb?: number | null;
    readOnlyRoots?: string[];
    agentVersion?: string | null;
    action?: string;
    offlineDismissedAt?: number | null;
  },
): void {
  broadcastUi({
    scope: "durable",
    event: {
      kind: "node_status",
      payload: {
        nodeId,
        status,
        ...(extra?.lastHeartbeat !== undefined ? { lastHeartbeat: extra.lastHeartbeat } : {}),
        ...(extra?.cpuLoadPct !== undefined ? { cpuLoadPct: extra.cpuLoadPct } : {}),
        ...(extra?.memoryUsedMb !== undefined ? { memoryUsedMb: extra.memoryUsedMb } : {}),
        ...(extra?.memoryTotalMb !== undefined ? { memoryTotalMb: extra.memoryTotalMb } : {}),
        ...(extra?.readOnlyRoots !== undefined ? { readOnlyRoots: extra.readOnlyRoots } : {}),
        ...(extra?.agentVersion !== undefined ? { agentVersion: extra.agentVersion } : {}),
        ...(extra?.action !== undefined ? { action: extra.action } : {}),
        ...(extra?.offlineDismissedAt !== undefined
          ? { offlineDismissedAt: extra.offlineDismissedAt }
          : {}),
      },
      createdAt: Date.now(),
    },
  });
}

/**
 * Wires CoreEventBus ephemeral/durable streams and auto-dismissed job notifications
 * to `/ws/ui` clients (direct WebSockets and virtual E2EE Relay channels), coalescing
 * rapid `text_delta` / `thinking_delta` chunks within a bounded window while strictly
 * flushing before any durable event so ordering and turn-completion latency are preserved.
 */
export function wireUiEventBridges(
  ctx: HubContext,
  opts?: { deltaCoalesceWindowMs?: number },
): () => void {
  const coalescer = new EphemeralDeltaCoalescer({
    windowMs:
      opts?.deltaCoalesceWindowMs ??
      ctx.deltaCoalesceWindowMs ??
      DEFAULT_DELTA_COALESCE_WINDOW_MS,
    emit: (coalescedEvt) => {
      ctx.broadcastUi({
        scope: "ephemeral",
        event: coalescedEvt,
      });
    },
  });

  const unsubEphemeral = ctx.eventBus.onDelta((evt) => {
    if (evt.delta.type === "thinking_delta" && evt.delta.text) {
      ctx.services.outboxAndEvents.appendLiveThinkingDelta({
        sessionId: evt.sessionId,
        runId: evt.runId,
        generation: evt.generation,
        text: evt.delta.text,
        timestamp: evt.timestamp,
      });
    } else if (evt.delta.type === "text_delta" && evt.delta.text) {
      ctx.services.outboxAndEvents.appendLiveTextDelta({
        sessionId: evt.sessionId,
        runId: evt.runId,
        generation: evt.generation,
        text: evt.delta.text,
        timestamp: evt.timestamp,
      });
    }
    const rootSessionId =
      evt.rootSessionId ?? ctx.orchestrator.getSession(evt.sessionId)?.rootSessionId;
    coalescer.push(rootSessionId ? { ...evt, rootSessionId } : evt);
  });

  const unsubDurable = ctx.eventBus.onDurable((evt) => {
    // Strictly flush any buffered ephemeral deltas for this session BEFORE broadcasting
    // any durable event (`assistant_final`, `tool_call`, `tool_result`, `approval_req`,
    // `error`, `cancelled`, `job_state`, etc.) to preserve causal ordering and zero completion lag.
    coalescer.flushSession(evt.sessionId);

    const jobStateValue =
      evt.kind === "job_state" &&
      typeof evt.payload === "object" &&
      evt.payload !== null &&
      !Array.isArray(evt.payload)
        ? (evt.payload as { state?: unknown }).state
        : undefined;
    const isTerminalJobState =
      jobStateValue === "cancelled" ||
      jobStateValue === "failed" ||
      jobStateValue === "interrupted_unknown";
    if (
      evt.kind === "user_msg" ||
      evt.kind === "child_report" ||
      evt.kind === "assistant_final" ||
      evt.kind === "error" ||
      evt.kind === "cancelled" ||
      evt.kind === "session_rolled_over" ||
      evt.kind === "rollback" ||
      evt.kind === "session_deleted" ||
      isTerminalJobState
    ) {
      ctx.services.outboxAndEvents.clearLiveThinkingSnapshot(evt.sessionId);
      ctx.services.outboxAndEvents.clearLiveTextSnapshot(evt.sessionId);
    }
    if (evt.kind === "browser_takeover_req") {
      ctx.broadcastUi({
        scope: "durable",
        event: {
          ...evt,
          payload: ctx.services.browser.enrichTakeoverEventPayload(evt.payload),
        },
      });
      return;
    }
    if (evt.kind === "session_rolled_over") {
      const enrichedPayload = ctx.services.turnLifecycle.enrichRolloverEventPayload(
        evt.sessionId,
        evt.payload,
      );
      const wsId =
        typeof enrichedPayload.workstreamId === "string" && enrichedPayload.workstreamId
          ? enrichedPayload.workstreamId
          : (ctx.orchestrator.getSession(evt.sessionId)?.workstreamId ?? undefined);
      ctx.broadcastUi({
        scope: "durable",
        event: {
          ...evt,
          ...(wsId ? { workstreamId: wsId } : {}),
          payload: wsId ? { ...enrichedPayload, workstreamId: wsId } : enrichedPayload,
        },
      });
      return;
    }
    const isWorkstreamRefreshKind =
      evt.kind === "assistant_final" ||
      evt.kind === "usage" ||
      evt.kind === "plan_update" ||
      evt.kind === "error" ||
      evt.kind === "cancelled" ||
      isTerminalJobState;
    const isSidechatLifecycleKind =
      evt.kind === "user_msg" ||
      evt.kind === "assistant_final" ||
      evt.kind === "error" ||
      evt.kind === "cancelled" ||
      evt.kind === "approval_req" ||
      evt.kind === "approval_res" ||
      evt.kind === "job_state";
    const eventSession =
      isWorkstreamRefreshKind || isSidechatLifecycleKind
        ? ctx.orchestrator.getSession(evt.sessionId)
        : null;
    let sidechatEnrichment: Record<string, unknown> | null = null;
    if (
      isSidechatLifecycleKind &&
      eventSession?.edgeKind === "sidechat" &&
      eventSession.parentSessionId
    ) {
      let activeParent = ctx.orchestrator.getSession(eventSession.parentSessionId);
      const visited = new Set<string>();
      while (activeParent && activeParent.rolledOverTo !== null && !visited.has(activeParent.id)) {
        visited.add(activeParent.id);
        const next = ctx.orchestrator.getSession(activeParent.rolledOverTo);
        if (!next) break;
        activeParent = next;
      }
      const parentId = activeParent?.id ?? eventSession.parentSessionId;
      const parentActiveSidechatsCount =
        ctx.orchestrator.computeSessionDerivedState(parentId)?.activeSidechatsCount ?? 0;
      sidechatEnrichment = {
        edgeKind: "sidechat",
        parentSessionId: parentId,
        parentActiveSidechatsCount,
      };
    }
    const wsId = isWorkstreamRefreshKind ? eventSession?.workstreamId : undefined;
    if (wsId || sidechatEnrichment) {
      const payloadWithExtras =
        evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
          ? {
              ...(evt.payload as Record<string, unknown>),
              ...(wsId ? { workstreamId: wsId } : {}),
              ...(sidechatEnrichment ?? {}),
            }
          : evt.payload;
      ctx.broadcastUi({
        scope: "durable",
        event: {
          ...evt,
          ...(wsId ? { workstreamId: wsId } : {}),
          payload: payloadWithExtras,
        },
      });
    } else {
      ctx.broadcastUi({ scope: "durable", event: evt });
    }
    if (
      evt.kind === "assistant_final" ||
      evt.kind === "error" ||
      evt.kind === "cancelled" ||
      evt.kind === "approval_req" ||
      evt.kind === "approval_res" ||
      evt.kind === "job_state" ||
      evt.kind === "tool_call" ||
      evt.kind === "checkpoint"
    ) {
      try {
        ctx.services.race.handleSessionEventForRace(evt.sessionId, evt.kind);
      } catch {
        // isolate race event observer errors
      }
    }
  });

  const unsubJobsAutoDismissed = ctx.orchestrator.onJobsAutoDismissed((info) => {
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "jobs_updated",
        sessionId: info.sessionId,
        payload: {
          action: "auto_dismiss",
          sessionId: info.sessionId,
          ...(info.cronJobId ? { cronJobId: info.cronJobId } : {}),
          dismissedCount: info.dismissedCount,
        },
        createdAt: info.timestamp,
      },
    });
  });

  const unsubSessionMetrics = ctx.orchestrator.onSessionMetricsUpdated((info) => {
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "session_metrics_updated",
        sessionId: info.sessionId,
        payload: info,
        createdAt: info.timestamp,
      },
    });
  });

  return () => {
    coalescer.dispose();
    unsubEphemeral();
    unsubDurable();
    unsubJobsAutoDismissed();
    unsubSessionMetrics();
  };
}

/**
 * Normalizes an inbound channel identifier into a `SessionSourceSchema`-compliant
 * (<= 32 chars) session source tag for both owner and guest channel sessions.
 */
export function normalizeChannelSessionSource(
  channelId: string,
  opts: { isOwner: boolean },
): string {
  const cleanId =
    channelId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "unknown";
  if (!opts.isOwner) {
    const maxIdLen = 32 - "channel:".length - ":guest".length;
    return `channel:${cleanId.slice(0, maxIdLen)}:guest`;
  }
  const maxIdLen = 32 - "channel:".length;
  return `channel:${cleanId.slice(0, maxIdLen)}`;
}

/**
 * Builds the `ChannelGatewayHost` bridge connecting inbound IM envelopes,
 * interactive approval/draft/takeover callbacks, and cancel commands to Hub services.
 */
export function createChannelGatewayHost(deps: {
  getCtx: () => HubContext;
  getChannelRoutes: () => ChannelRouteRule[];
  channelDefaultBots: Map<string, string>;
}): ConstructorParameters<typeof ChannelGateway>[0] {
  return {
    claimIdempotency: (channelId, key) =>
      deps.getCtx().orchestrator.claimChannelIdempotency(channelId, key),
    resolveOrCreateSession: async ({
      channelId,
      externalKey,
      conversationKey,
      threadKey,
      envelope,
    }) => {
      const ctx = deps.getCtx();
      const route = resolveChannelRoute({
        rules: deps.getChannelRoutes(),
        channelDefaultBots: Object.fromEntries(deps.channelDefaultBots),
        hubDefaultBotId: ctx.defaultBotId,
        channelId,
        conversationKey,
        text: envelope.text,
      });
      const routedBot = route ? ctx.orchestrator.getBotByNameOrId(route.botRef) : null;
      const bindingKey =
        route?.matchedMention && routedBot ? `${externalKey}::bot=${routedBot.id}` : externalKey;

      const existing = ctx.orchestrator.getChannelBinding(channelId, bindingKey);
      if (existing) {
        const sess = ctx.orchestrator.getSession(existing.sessionId);
        if (sess && sess.status !== "closed" && (!routedBot || sess.botId === routedBot.id)) {
          const hasNonOwnerTraffic =
            Boolean(existing.meta.hasNonOwnerTraffic) || !envelope.sender.isOwner;
          if (!envelope.sender.isOwner) {
            ctx.orchestrator.lockSessionNonOwnerReadonly(sess.id);
          }
          if (
            (envelope.channelMeta && Object.keys(envelope.channelMeta).length > 0) ||
            (!envelope.sender.isOwner && !existing.meta.hasNonOwnerTraffic)
          ) {
            const prevChannelMeta = extractBindingChannelMeta(existing.meta) ?? {};
            ctx.orchestrator.upsertChannelBinding(channelId, bindingKey, sess.id, {
              ...existing.meta,
              conversationKey,
              threadKey,
              ...(hasNonOwnerTraffic ? { hasNonOwnerTraffic: true } : {}),
              ...(envelope.channelMeta
                ? { channelMeta: { ...prevChannelMeta, ...envelope.channelMeta } }
                : {}),
            });
          }
          const bot = ctx.orchestrator.getBot(sess.botId);
          return { sessionId: sess.id, cwd: ctx.defaultCwd ?? bot?.homeDir ?? process.cwd() };
        }
      }

      const bot =
        routedBot ??
        (ctx.defaultBotId ? ctx.orchestrator.getBotByNameOrId(ctx.defaultBotId) : null) ??
        ctx.orchestrator.listBots()[0];
      if (!bot) {
        throw new Error("No Bot configured on Hub to handle inbound channel message");
      }
      const sessionSource = normalizeChannelSessionSource(channelId, {
        isOwner: Boolean(envelope.sender.isOwner),
      });
      const session = ctx.orchestrator.createSession({
        botId: bot.id,
        entityKey: `${channelId}:${bindingKey}`,
        source: sessionSource,
        ...(!envelope.sender.isOwner
          ? {
              permissionMode: "read_only" as const,
              ownerLockedReadonly: true,
            }
          : {}),
      });
      ctx.orchestrator.upsertChannelBinding(channelId, bindingKey, session.id, {
        conversationKey,
        threadKey,
        ...(!envelope.sender.isOwner ? { hasNonOwnerTraffic: true } : {}),
        ...(envelope.channelMeta ? { channelMeta: envelope.channelMeta } : {}),
      });
      return { sessionId: session.id, cwd: ctx.defaultCwd ?? bot.homeDir };
    },
    submitTurn: async ({
      callerId,
      requestId,
      sessionId,
      cwd,
      userPrompt,
      attachments,
      permissionLevel,
    }) => {
      const ctx = deps.getCtx();
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        attachments,
        undefined,
        { skipUnknown: true },
      );
      await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId,
        requestId,
        sessionId,
        cwd,
        userPrompt,
        artifacts: resolvedArtifacts,
        permissionLevel,
        useSandbox: ctx.defaultUseSandbox,
      });
    },
    resolveApproval: async ({ approvalId, sessionId, decision, resolvedBy }) => {
      const ctx = deps.getCtx();
      ctx.orchestrator.resolveApproval({
        approvalId,
        sessionId,
        decision,
        resolvedBy,
        dispatchToNode: !ctx.tools.isPendingHubApproval(approvalId),
      });
    },
    reviewSkillDraft: async ({ draftId, approve }) => {
      return deps.getCtx().services.knowledge.reviewAndApplySkillDraft({ draftId, approve });
    },
    resolveBrowserTakeover: async ({ takeoverId, decision, note, resolvedBy, envelope }) => {
      if (!isAuthorizedOwner(envelope)) {
        return {
          status: "forbidden",
          error: "FORBIDDEN: Only the owner can resolve browser takeovers.",
        };
      }
      try {
        const outcome = await deps
          .getCtx()
          .services.browser.completeOrCancelBrowserTakeover({
            takeoverId,
            decision,
            resolvedBy,
            ...(note ? { note } : {}),
            runSsoProbe: false,
          });
        if (outcome.supersededReason) {
          return {
            status: outcome.takeover.status,
            message: `Browser takeover \`${takeoverId}\` was already superseded (${outcome.supersededReason}).`,
          };
        }
        return {
          status: outcome.takeover.status,
          message:
            decision === "complete"
              ? `Browser takeover \`${takeoverId}\` completed.${outcome.resumed ? " Resuming Bot session." : ""}`
              : `Browser takeover \`${takeoverId}\` cancelled.`,
        };
      } catch (err) {
        if (err instanceof GuardrailError) {
          return { status: "error", error: `${err.code}: ${err.message}` };
        }
        throw err;
      }
    },
    resolveDecision: async ({
      decisionId,
      action,
      selectedOptionIds,
      customText,
      reason,
      resolvedBy,
      envelope,
    }) => {
      if (!isAuthorizedOwner(envelope)) {
        return {
          status: "forbidden",
          error: "FORBIDDEN: Only the owner can resolve decision requests.",
        };
      }
      const ctx = deps.getCtx();
      try {
        if (action === "dismiss") {
          const dismissed = ctx.orchestrator.dismissDecisionRequest(decisionId, {
            dismissedBy: resolvedBy,
            ...(reason ? { reason } : {}),
          });
          ctx.services.decisions.broadcastDecisionsUpdated("dismissed", dismissed);
          return { status: dismissed.status };
        }
        const resolved = ctx.services.decisions.answerDecisionWithGrantBundle(decisionId, {
          ...(selectedOptionIds && selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
          ...(customText ? { customText } : {}),
          answeredBy: resolvedBy,
        });
        if (resolved.supersededReason) {
          void ctx.channels
            .patchDecisionCardResolved({
              decisionId,
              status: "superseded",
              title: resolved.decision.title,
              question: resolved.decision.question,
              answeredBy: resolvedBy,
              reason: resolved.supersededReason,
            })
            .catch(() => undefined);
          return {
            status: resolved.decision.status,
            message: `Decision \`${decisionId}\` was already superseded (${resolved.supersededReason}).`,
          };
        }
        if (resolved.shouldResume) {
          await ctx.services.decisions.dispatchPendingDecisionResumes(
            resolved.decision.sessionId,
          );
        }
        return { status: resolved.decision.status };
      } catch (err) {
        if (err instanceof GuardrailError) {
          return { status: "error", error: `${err.code}: ${err.message}` };
        }
        throw err;
      }
    },
    cancelSession: async (sessionId, reason) => {
      const ctx = deps.getCtx();
      const openBefore = ctx.orchestrator.listPendingBrowserTakeovers({ sessionId });
      const res = ctx.orchestrator.cancelSessionTree(sessionId, reason);
      let takeoversChanged = openBefore.length > 0;
      for (const cancelledId of res.cancelledSessionIds) {
        ctx.services.outboxAndEvents.pauseSessionQueueOnAbnormalExit(
          cancelledId,
          reason || "turn_cancelled",
        );
        ctx.services.browser.reclaimSessionBrowserLeases(cancelledId);
        if (
          ctx.services.browser.cleanupSessionTakeoverRuntimeState(cancelledId, {
            unpauseOnNode: false,
          })
        ) {
          takeoversChanged = true;
        }
      }
      if (takeoversChanged) {
        ctx.services.browser.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
          reason: "session_cancel",
          sessionIds: res.cancelledSessionIds,
        });
      }
      for (const extId of res.cancelledExternalDelegationIds) {
        const rec = ctx.orchestrator.getExternalDelegation(extId);
        if (rec) {
          broadcastExternalDelegationUpdated(ctx, rec, "updated");
        }
      }
      ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
    },
  };
}

export function sanitizeApprovalRequestForPersistence(req: ApprovalRequest): ApprovalRequest {
  const sanitizedRawInput =
    req.rawInput !== undefined
      ? redactUnknownPayload(
          sanitizeMobileCuaToolInput(
            req.toolName,
            sanitizeDesktopCuaToolInput(req.toolName, req.rawInput),
          ),
        )
      : undefined;
  return {
    ...req,
    summary: redactSecrets(req.summary),
    ...(typeof req.commandPreview === "string"
      ? { commandPreview: redactSecrets(req.commandPreview) }
      : {}),
    ...(typeof req.matchedSnippet === "string"
      ? { matchedSnippet: redactSecrets(req.matchedSnippet) }
      : {}),
    ...(sanitizedRawInput !== undefined ? { rawInput: sanitizedRawInput } : {}),
  };
}

export function enrichApprovalCardMarkdown(
  card: OutboundResponse,
  req: ApprovalRequest,
): OutboundResponse {
  const safeBaseMarkdown = redactSecrets(card.markdown);
  const extraLines: string[] = [];
  if (typeof req.matchedRule === "string" && req.matchedRule.trim().length > 0) {
    extraLines.push(
      `- **Matched Rule**: \`${req.matchedRule.trim().replace(/`/g, "'").slice(0, 120)}\``,
    );
  }
  if (typeof req.matchedSnippet === "string" && req.matchedSnippet.trim().length > 0) {
    const cleanSnippet = redactSecrets(req.matchedSnippet)
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/`/g, "'")
      .trim()
      .slice(0, 200);
    if (cleanSnippet) {
      extraLines.push(`- **Trigger Line**: \`${cleanSnippet}\``);
    }
  }
  if (extraLines.length === 0) {
    return {
      ...card,
      markdown: safeBaseMarkdown,
    };
  }

  const extraBlock = extraLines.join("\n");
  const fenceIdx = safeBaseMarkdown.indexOf("\n```");
  const enrichedMarkdown =
    fenceIdx >= 0
      ? `${safeBaseMarkdown.slice(0, fenceIdx)}\n${extraBlock}${safeBaseMarkdown.slice(fenceIdx)}`
      : `${safeBaseMarkdown}\n${extraBlock}`;
  return {
    ...card,
    markdown: redactSecrets(enrichedMarkdown),
  };
}

export class OutboxAndEventsService implements OutboxAndEventsServiceFacade {
  private readonly liveThinkingSnapshots = new Map<string, LiveThinkingSnapshot>();
  private readonly liveTextSnapshots = new Map<string, LiveTextSnapshot>();
  private readonly deferredWakeupsBySession = new Map<string, Set<string>>();
  private readonly wakeupDrainInFlight = new Set<string>();
  private readonly queueDrainInFlight = new Set<string>();
  private readonly channelStreaming: ChannelStreamingBridge;

  constructor(
    private readonly ctx: HubContext,
    opts?: {
      channelStreamingInitialDelayMs?: number;
      channelStreamingThrottleMs?: number;
    },
  ) {
    this.channelStreaming = new ChannelStreamingBridge(ctx, {
      ...(opts?.channelStreamingInitialDelayMs !== undefined
        ? { initialDelayMs: opts.channelStreamingInitialDelayMs }
        : {}),
      ...(opts?.channelStreamingThrottleMs !== undefined
        ? { throttleMs: opts.channelStreamingThrottleMs }
        : {}),
    });
  }

  public getChannelStreamingBridge(): ChannelStreamingBridge {
    return this.channelStreaming;
  }

  public clearChannelStreamingState(sessionId: string): void {
    this.channelStreaming.clearSession(sessionId);
  }

  private trackDeferredWakeup(sessionId: string, wakeupId: string): void {
    let set = this.deferredWakeupsBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.deferredWakeupsBySession.set(sessionId, set);
    }
    set.add(wakeupId);
  }

  private transferDeferredWakeups(fromSessionId: string, toSessionId: string): void {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
    const existing = this.deferredWakeupsBySession.get(fromSessionId);
    if (!existing || existing.size === 0) return;
    this.deferredWakeupsBySession.delete(fromSessionId);
    let target = this.deferredWakeupsBySession.get(toSessionId);
    if (!target) {
      target = new Set<string>();
      this.deferredWakeupsBySession.set(toSessionId, target);
    }
    for (const id of existing) {
      target.add(id);
    }
  }

  private resolveWakeupTargetSession(job: CronJob) {
    if (!job.sessionId) return null;
    let target = this.ctx.orchestrator.getSession(job.sessionId);
    const visited = new Set<string>();
    while (target && target.rolledOverTo !== null && !visited.has(target.id)) {
      visited.add(target.id);
      const next = this.ctx.orchestrator.getSession(target.rolledOverTo);
      if (!next) break;
      target = next;
    }
    if (target && target.rolledOverTo !== null) {
      try {
        const chain = this.ctx.orchestrator.getSessionRolloverChain(target.id);
        const latestGen = chain.generations[chain.generations.length - 1];
        if (latestGen) {
          target = this.ctx.orchestrator.getSession(latestGen.sessionId);
        }
      } catch {
        // Fall back to resolved target
      }
    }
    if (target && target.status !== "closed" && target.rolledOverTo === null) {
      return target;
    }
    return null;
  }

  public shouldDeferOneShotWakeup(job: CronJob, nowMs: number): boolean {
    if (job.scheduleMode !== "once" || job.kind !== "turn" || !job.sessionId) {
      return false;
    }
    const target = this.resolveWakeupTargetSession(job);
    if (!target) return false;
    if (!this.ctx.orchestrator.isSessionBusy(target.id)) {
      return false;
    }
    const nextRunAt = nowMs + WAKEUP_BUSY_DEFER_MS;
    this.ctx.orchestrator.reschedulePendingOneShotWakeup(job.id, nextRunAt, {
      sessionId: target.id,
    });
    this.trackDeferredWakeup(target.id, job.id);
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "cron_updated",
        sessionId: target.id,
        payload: {
          action: "deferred",
          cronJobId: job.id,
          scheduleMode: job.scheduleMode,
          sessionId: target.id,
          nextRunAt,
        },
        createdAt: nowMs,
      },
    });
    return true;
  }

  public async drainDeferredWakeupsIfIdle(sessionId: string): Promise<void> {
    if (this.wakeupDrainInFlight.has(sessionId)) return;
    const pendingIds = this.deferredWakeupsBySession.get(sessionId);
    if (!pendingIds || pendingIds.size === 0) return;

    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess || sess.status !== "idle" || sess.rolledOverTo !== null) return;
    if (this.ctx.orchestrator.isSessionBusy(sess.id)) return;

    this.wakeupDrainInFlight.add(sessionId);
    try {
      while (pendingIds.size > 0) {
        const nextId = pendingIds.values().next().value as string | undefined;
        if (!nextId) break;
        pendingIds.delete(nextId);
        if (pendingIds.size === 0) {
          this.deferredWakeupsBySession.delete(sessionId);
        }

        const existing = this.ctx.orchestrator.getCronJob(nextId);
        if (
          !existing ||
          existing.scheduleMode !== "once" ||
          !existing.enabled ||
          (existing.firedAt !== null && existing.firedAt !== undefined)
        ) {
          continue;
        }

        const nowMs = Date.now();
        const claimed = this.ctx.orchestrator.claimManualOneShotCronJob(existing.id, nowMs);
        if (!claimed.claimed) {
          continue;
        }

        try {
          const result = await this.executeCronJob(existing, new Date(nowMs));
          if (result.sessionId && result.sessionId !== sessionId) {
            this.transferDeferredWakeups(sessionId, result.sessionId);
          }
        } catch (err) {
          if (!isPermanentCronTriggerError(err)) {
            // Restore claimed (including autoDelete-deleted) one-shot wakeup on transient failure
            const targetSessionId = existing.sessionId ?? sessionId;
            this.ctx.orchestrator.deferOneShotCronJob(existing, Date.now() + 15_000, {
              sessionId: targetSessionId,
            });
            this.trackDeferredWakeup(targetSessionId, existing.id);
          }
        }
        // Only dispatch one deferred wakeup per idle transition; subsequent wakeups run after this turn completes.
        break;
      }
    } catch {
      // Errors are surfaced via session/outbox state; never leak unhandled rejections from durable listeners
    } finally {
      this.wakeupDrainInFlight.delete(sessionId);
    }
  }

  private resolveSteerRecoveryTargetSession(sessionId: string) {
    let target = this.ctx.orchestrator.getSession(sessionId);
    const visited = new Set<string>();
    while (target && target.rolledOverTo !== null && !visited.has(target.id)) {
      visited.add(target.id);
      const next = this.ctx.orchestrator.getSession(target.rolledOverTo);
      if (!next) break;
      target = next;
    }
    if (!target || target.status === "closed" || target.rolledOverTo !== null) {
      return null;
    }
    return target;
  }

  /**
   * Drains any durably queued unconsumed `prompt_followup` steers for `sessionId` once the
   * session is idle (or `interrupted_unknown`), has no pending unconsumed lifecycle report,
   * and its target node is online. Re-signs all attached artifacts and guarantees exact-once
   * submission via deterministic `requestId` + atomic `pending -> claiming -> dispatched`.
   */
  public async drainPendingSteerRecoveriesIfIdle(sessionId: string): Promise<boolean> {
    const target = this.resolveSteerRecoveryTargetSession(sessionId);
    if (!target) return false;
    if (target.id !== sessionId) {
      this.ctx.orchestrator.transferPendingSteerRecoveries(sessionId, target.id);
    }
    if (this.ctx.orchestrator.hasUnconsumedLifecycleReportForSession(target.id)) {
      return false;
    }
    if (this.ctx.orchestrator.isSessionBusy(target.id)) {
      return false;
    }
    if (!this.ctx.nodeBridge.isNodeConnected(target.nodeId)) {
      return false;
    }

    const claimed = this.ctx.orchestrator.claimPendingSteerRecoveries(target.id);
    if (claimed.length === 0) return false;

    const rawArtifacts: unknown[] = [];
    const seenArtifactIds = new Set<string>();
    for (const item of claimed) {
      for (const art of item.artifacts) {
        if (art.artifactId && !seenArtifactIds.has(art.artifactId)) {
          seenArtifactIds.add(art.artifactId);
          rawArtifacts.push(art);
        }
      }
    }
    const resignedArtifacts = this.ctx.services.turnLifecycle.resolveTurnArtifacts(
      rawArtifacts,
      undefined,
      { skipUnknown: true },
    );

    const combinedText =
      claimed
        .map((item) => item.text.trim())
        .filter((t) => t.length > 0)
        .join("\n\n") || (resignedArtifacts.length > 0 ? "[Attached files]" : "");

    if (!combinedText) {
      this.ctx.orchestrator.markPendingSteerRecoveriesDispatched(claimed, {
        sessionId: target.id,
        runId: "",
      });
      return false;
    }

    const bot = this.ctx.orchestrator.getBot(target.botId);
    const cwd =
      this.ctx.sessionLastCwd.get(target.id) ??
      (target.worktreePath?.trim() || undefined) ??
      (bot?.homeDir?.trim() || undefined) ??
      this.ctx.defaultCwd ??
      process.cwd();
    const keyHash = createHash("sha256")
      .update(claimed.map((c) => c.steerEventId).join(","))
      .digest("hex")
      .slice(0, 24);

    try {
      const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: "hub:steer_recovery",
        requestId: `steer_recovery_${keyHash}`,
        sessionId: target.id,
        cwd,
        userPrompt: combinedText,
        ...(resignedArtifacts.length > 0 ? { artifacts: resignedArtifacts } : {}),
        useSandbox: this.ctx.defaultUseSandbox,
      });
      this.ctx.orchestrator.markPendingSteerRecoveriesDispatched(claimed, {
        sessionId: target.id,
        runId: receipt.runId,
        turnIndex: receipt.turnIndex,
        generation: receipt.generation,
      });
      return true;
    } catch (err) {
      this.ctx.orchestrator.releaseClaimedSteerRecoveries(claimed.map((c) => c.id));
      console.error(
        `[nous hub] Failed to dispatch recovered steer(s) for session ${target.id}:`,
        err,
      );
      return false;
    }
  }

  public broadcastSessionQueueUpdated(sessionId: string, queue?: SessionQueueState): void {
    let resolvedQueue = queue;
    if (!resolvedQueue) {
      try {
        resolvedQueue = this.ctx.orchestrator.listSessionQueue(sessionId);
      } catch {
        return;
      }
    }
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "session_queue_updated",
        type: "session_queue_updated",
        sessionId,
        queue: resolvedQueue,
        payload: {
          type: "session_queue_updated",
          sessionId,
          queue: resolvedQueue,
        },
        createdAt: Date.now(),
      },
    });
  }

  public pauseSessionQueueOnAbnormalExit(
    sessionId: string,
    reason: string,
  ): SessionQueueState | null {
    try {
      const paused = this.ctx.orchestrator.pauseSessionQueueIfNonEmpty(sessionId, reason);
      if (paused) {
        this.broadcastSessionQueueUpdated(sessionId, paused);
      }
      return paused;
    } catch {
      return null;
    }
  }

  public async drainSessionQueueIfIdle(
    sessionId: string,
    opts?: { cwd?: string; callerId?: string },
  ): Promise<{
    dispatched: boolean;
    receipt?: ReturnType<HubContext["orchestrator"]["submitTurn"]>;
    queue?: SessionQueueState;
  }> {
    const target = this.resolveSteerRecoveryTargetSession(sessionId);
    if (!target) return { dispatched: false };
    const targetId = target.id;
    if (this.queueDrainInFlight.has(targetId)) {
      return { dispatched: false };
    }
    if (target.status !== "idle" || target.rolledOverTo !== null) {
      return { dispatched: false };
    }
    if (this.ctx.orchestrator.isSessionBusy(targetId)) {
      return { dispatched: false };
    }
    if (this.ctx.orchestrator.hasUnconsumedLifecycleReportForSession(targetId)) {
      return { dispatched: false };
    }
    const hasPendingApproval = this.ctx.orchestrator
      .listPendingApprovals(200)
      .some((a) => a.sessionId === targetId);
    if (hasPendingApproval) {
      return { dispatched: false };
    }
    if (
      this.ctx.orchestrator.listDecisionRequests({
        sessionId: targetId,
        status: "pending",
        limit: 1,
      }).length > 0
    ) {
      return { dispatched: false };
    }
    if (this.ctx.orchestrator.listPendingBrowserTakeovers({ sessionId: targetId }).length > 0) {
      return { dispatched: false };
    }

    this.queueDrainInFlight.add(targetId);
    try {
      const currentQueue = this.ctx.orchestrator.listSessionQueue(targetId);
      if (currentQueue.paused || currentQueue.items.length === 0) {
        return { dispatched: false, queue: currentQueue };
      }

      const dequeued = this.ctx.orchestrator.dequeueNextTurnForDispatch(targetId);
      if (!dequeued) {
        return { dispatched: false };
      }
      this.broadcastSessionQueueUpdated(targetId, dequeued.queue);

      const { item } = dequeued;
      const resignedArtifacts = this.ctx.services.turnLifecycle.resolveTurnArtifacts(
        item.artifacts,
        undefined,
        { skipUnknown: true },
      );
      const bot = this.ctx.orchestrator.getBot(target.botId);
      const cwd =
        (opts?.cwd?.trim() || undefined) ??
        (item.cwd?.trim() || undefined) ??
        this.ctx.sessionLastCwd.get(targetId) ??
        (target.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        this.ctx.defaultCwd ??
        process.cwd();

      try {
        const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
          callerId: opts?.callerId ?? "hub:session_queue",
          requestId: `qturn_${item.id}`,
          sessionId: targetId,
          cwd,
          userPrompt: item.userPrompt,
          ...(resignedArtifacts.length > 0 ? { artifacts: resignedArtifacts } : {}),
          useSandbox: this.ctx.defaultUseSandbox,
        });
        if (receipt.rolledOverFrom && receipt.sessionId !== targetId) {
          this.broadcastSessionQueueUpdated(targetId);
          this.broadcastSessionQueueUpdated(receipt.sessionId);
        }
        const latestQueue = this.ctx.orchestrator.listSessionQueue(receipt.sessionId);
        return { dispatched: true, receipt, queue: latestQueue };
      } catch (err) {
        const isBusyRace = err instanceof GuardrailError && err.code === "SESSION_BUSY";
        const pauseReason = isBusyRace
          ? undefined
          : err instanceof GuardrailError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : "queue_dispatch_failed";
        const restored = this.ctx.orchestrator.requeueTurnAtFront(
          targetId,
          item.id,
          pauseReason ? { pauseReason } : undefined,
        );
        if (restored) {
          this.broadcastSessionQueueUpdated(targetId, restored);
        }
        return { dispatched: false, queue: restored ?? undefined };
      }
    } finally {
      this.queueDrainInFlight.delete(targetId);
    }
  }

  private drainIdleFollowups(
    sessionId: string,
    opts?: { allowSessionQueue?: boolean },
  ): void {
    const allowQueue = opts?.allowSessionQueue !== false;
    const continueAfterChildReports = () => {
      if (this.ctx.services.delegation.flushQueuedChildReportsIfIdle(sessionId)) {
        return;
      }
      if (allowQueue) {
        void this.drainSessionQueueIfIdle(sessionId)
          .then((res) => {
            if (!res.dispatched) {
              void this.drainDeferredWakeupsIfIdle(sessionId);
            }
          })
          .catch(() => undefined);
        return;
      }
      void this.drainDeferredWakeupsIfIdle(sessionId);
    };

    const hasPendingSteers =
      this.ctx.orchestrator.listPendingSteerRecoveries(sessionId).length > 0;
    if (hasPendingSteers) {
      void this.drainPendingSteerRecoveriesIfIdle(sessionId)
        .then((dispatched) => {
          if (!dispatched) {
            continueAfterChildReports();
          }
        })
        .catch(() => undefined);
      return;
    }
    continueAfterChildReports();
  }

  public appendLiveThinkingDelta(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    timestamp: number;
  }): LiveThinkingSnapshot | null {
    if (!params.text) return null;
    const existing = this.liveThinkingSnapshots.get(params.sessionId);
    const sameRun =
      existing &&
      existing.generation === params.generation &&
      (!params.runId || !existing.runId || existing.runId === params.runId);
    const prevText = sameRun ? existing.thinkingText : "";
    const prevBytes = Buffer.byteLength(prevText, "utf-8");
    let nextText = prevText;
    if (prevBytes < MAX_LIVE_THINKING_SNAPSHOT_BYTES) {
      const combined = prevText + params.text;
      nextText =
        Buffer.byteLength(combined, "utf-8") <= MAX_LIVE_THINKING_SNAPSHOT_BYTES
          ? combined
          : truncateToUtf8Bytes(combined, MAX_LIVE_THINKING_SNAPSHOT_BYTES);
    }
    const activeTurnStartedAt = sameRun
      ? existing.activeTurnStartedAt
      : (this.ctx.orchestrator.getActiveTurnStartedAt(params.sessionId) ?? params.timestamp);
    const snapshot: LiveThinkingSnapshot = {
      sessionId: params.sessionId,
      runId: params.runId || existing?.runId || "",
      generation: params.generation,
      thinkingText: nextText,
      activeTurnStartedAt,
      updatedAt: params.timestamp,
    };
    if (!this.liveThinkingSnapshots.has(params.sessionId) && this.liveThinkingSnapshots.size >= 256) {
      const oldest = this.liveThinkingSnapshots.keys().next().value;
      if (oldest !== undefined) this.liveThinkingSnapshots.delete(oldest);
    }
    this.liveThinkingSnapshots.set(params.sessionId, snapshot);
    return { ...snapshot };
  }

  public getLiveThinkingSnapshot(sessionId: string): LiveThinkingSnapshot | null {
    const snap = this.liveThinkingSnapshots.get(sessionId);
    return snap ? { ...snap } : null;
  }

  public listLiveThinkingSnapshots(): LiveThinkingSnapshot[] {
    return [...this.liveThinkingSnapshots.values()].map((s) => ({ ...s }));
  }

  public clearLiveThinkingSnapshot(sessionId: string): void {
    this.liveThinkingSnapshots.delete(sessionId);
  }

  public appendLiveTextDelta(params: {
    sessionId: string;
    runId: string;
    generation: number;
    text: string;
    timestamp: number;
  }): LiveTextSnapshot | null {
    if (!params.text) return null;
    const existing = this.liveTextSnapshots.get(params.sessionId);
    const sameRun =
      existing &&
      existing.generation === params.generation &&
      (!params.runId || !existing.runId || existing.runId === params.runId);
    const prevText = sameRun ? existing.text : "";
    const prevBytes = Buffer.byteLength(prevText, "utf-8");
    let nextText = prevText;
    if (prevBytes < MAX_LIVE_TEXT_SNAPSHOT_BYTES) {
      const combined = prevText + params.text;
      nextText =
        Buffer.byteLength(combined, "utf-8") <= MAX_LIVE_TEXT_SNAPSHOT_BYTES
          ? combined
          : truncateToUtf8Bytes(combined, MAX_LIVE_TEXT_SNAPSHOT_BYTES);
    }
    const activeTurnStartedAt = sameRun
      ? existing.activeTurnStartedAt
      : (this.ctx.orchestrator.getActiveTurnStartedAt(params.sessionId) ?? params.timestamp);
    const snapshot: LiveTextSnapshot = {
      sessionId: params.sessionId,
      runId: params.runId || existing?.runId || "",
      generation: params.generation,
      text: nextText,
      activeTurnStartedAt,
      updatedAt: params.timestamp,
    };
    if (!this.liveTextSnapshots.has(params.sessionId) && this.liveTextSnapshots.size >= 256) {
      const oldest = this.liveTextSnapshots.keys().next().value;
      if (oldest !== undefined) this.liveTextSnapshots.delete(oldest);
    }
    this.liveTextSnapshots.set(params.sessionId, snapshot);
    return { ...snapshot };
  }

  public getLiveTextSnapshot(sessionId: string): LiveTextSnapshot | null {
    const snap = this.liveTextSnapshots.get(sessionId);
    return snap ? { ...snap } : null;
  }

  public clearLiveTextSnapshot(sessionId: string): void {
    this.liveTextSnapshots.delete(sessionId);
  }

  public sanitizeApprovalRequestForPersistence(req: ApprovalRequest): ApprovalRequest {
    return sanitizeApprovalRequestForPersistence(req);
  }

  public enrichApprovalCardMarkdown(
    card: OutboundResponse,
    req: ApprovalRequest,
  ): OutboundResponse {
    return enrichApprovalCardMarkdown(card, req);
  }

  private resolveSessionBranchName(sessionId: string): string | undefined {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess) return undefined;
    if (sess.branchName && sess.branchName.trim().length > 0) {
      return sess.branchName.trim();
    }
    const worktrees = this.ctx.orchestrator.listSessionWorktrees(sessionId);
    const primary = worktrees.find((w) => w.isPrimary && w.branchName?.trim()) ??
      worktrees.find((w) => w.branchName?.trim());
    return primary?.branchName?.trim() || undefined;
  }

  private enqueueFederationProgressIfDue(sessionId: string, generation: number): void {
    try {
      const active = this.ctx.orchestrator.listSessionCompletionCallbacks(sessionId, {
        activeOnly: true,
      });
      if (active.length === 0) return;
      const sess = this.ctx.orchestrator.getSession(sessionId);
      if (!sess) return;
      const branchName = this.resolveSessionBranchName(sessionId);
      this.ctx.orchestrator.enqueueFederationProgressCallbacksIfDue({
        sessionId,
        generation,
        stepCount: sess.stepCount,
        ...(branchName ? { branchName } : {}),
        minIntervalMs: this.ctx.services.federation.progressCallbackIntervalMs,
      });
    } catch {
      // Progress callbacks are strictly best-effort and must never disrupt turn execution
    }
  }

  private enqueueFederationTerminalCallback(params: {
    sessionId: string;
    generation: number;
    status: "completed" | "failed" | "cancelled";
    rawSummary?: string;
    extractPrUrl?: boolean;
  }): void {
    try {
      const active = this.ctx.orchestrator.listSessionCompletionCallbacks(params.sessionId, {
        activeOnly: true,
      });
      if (active.length === 0) return;
      const sess = this.ctx.orchestrator.getSession(params.sessionId);
      const stepCount = sess?.stepCount ?? 0;
      const branchName = this.resolveSessionBranchName(params.sessionId);
      const rawText = params.rawSummary ?? "";
      const summary = rawText.trim()
        ? redactSecrets(rawText).trim().slice(0, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS)
        : undefined;
      const prUrl = params.extractPrUrl ? extractFirstSafePullRequestUrl(rawText) : undefined;

      // Defer terminal "completed" callbacks when the remote session ended an intermediate turn
      // to wait on active child delegations, pending wakeups, pending decisions/takeovers, or
      // chained external delegations. Failed / cancelled callbacks are NEVER deferred.
      if (params.status === "completed") {
        const continuation = this.ctx.orchestrator.hasPendingAsyncContinuation(params.sessionId);
        if (continuation.waiting) {
          this.ctx.orchestrator.enqueueFederationProgressCallbacksIfDue({
            sessionId: params.sessionId,
            generation: params.generation,
            stepCount,
            ...(summary ? { summary } : {}),
            ...(branchName ? { branchName } : {}),
            ...(prUrl ? { prUrl } : {}),
            minIntervalMs: 0,
            force: true,
          });
          return;
        }
      }

      this.ctx.orchestrator.enqueueFederationTerminalCallbacksForSession({
        sessionId: params.sessionId,
        generation: params.generation,
        status: params.status,
        stepCount,
        ...(summary ? { summary } : {}),
        ...(branchName ? { branchName } : {}),
        ...(prUrl ? { prUrl } : {}),
      });
    } catch {
      // Never throw inside EventBus durable listeners
    }
  }

  public wireDurableEventListeners(): () => void {
    const unsubDelta = this.ctx.eventBus.onDelta((evt) => {
      if (evt.delta.type === "text_delta" && evt.delta.text) {
        this.channelStreaming.onTextDelta(evt.sessionId, evt.generation, evt.delta.text);
      } else if (evt.delta.type === "thinking_delta" && evt.delta.text) {
        this.channelStreaming.onThinkingDelta(evt.sessionId, evt.generation);
      }
    });

    const unsubDurable = this.ctx.eventBus.onDurable((evt) => {
      if (evt.kind === "user_msg") {
        this.channelStreaming.onTurnStarted(evt.sessionId, evt.generation);
        return;
      }

      if (evt.kind === "tool_call") {
        const p =
          evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
            ? (evt.payload as Record<string, unknown>)
            : null;
        const toolName =
          typeof p?.name === "string"
            ? p.name
            : typeof p?.toolName === "string"
              ? p.toolName
              : "tool";
        this.channelStreaming.onToolCall(evt.sessionId, evt.generation, toolName);
        this.enqueueFederationProgressIfDue(evt.sessionId, evt.generation);
        return;
      }

      if (evt.kind === "tool_result") {
        const p =
          evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
            ? (evt.payload as Record<string, unknown>)
            : null;
        this.channelStreaming.onToolResult(evt.sessionId, evt.generation, p?.isError === true);
        if (p?.isError === true) {
          const rawOut =
            typeof p.output === "string"
              ? p.output
              : p.output !== undefined && p.output !== null
                ? JSON.stringify(p.output)
                : "";
          if (rawOut && !isIntentionalCancellationError(rawOut, p)) {
            const toolName =
              typeof p.name === "string"
                ? p.name
                : typeof p.toolName === "string"
                  ? p.toolName
                  : undefined;
            try {
              this.ctx.services.contextCompiler.interceptToolErrorPitfall(
                evt.sessionId,
                rawOut,
                toolName,
              );
            } catch {
              // Reactive pitfall interception is strictly best-effort
            }
          }
        }
        return;
      }

      if (evt.kind === "approval_req") {
        const req = evt.payload as ApprovalRequest;
        this.channelStreaming.onWaitingExternal(evt.sessionId, `Waiting for approval (${req.toolName})...`);
        const bindings = this.ctx.orchestrator.listChannelBindingsBySession(evt.sessionId);
        for (const b of bindings) {
          if (!this.ctx.channels.getAdapter(b.channelId)) continue;
          const convKey = String(
            b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey,
          );
          const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
          const channelMeta = extractBindingChannelMeta(b.meta);
          const card = enrichApprovalCardMarkdown(buildApprovalCard(convKey, req, threadKey), req);
          this.ctx.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
            ...card,
            channelMeta: {
              ...(channelMeta ?? {}),
              approvalCard: {
                approvalId: req.approvalId,
                toolName: req.toolName,
                summary: redactSecrets(req.summary),
              },
            },
          });
        }
        return;
      }

      if (evt.kind === "approval_res") {
        const payload = evt.payload as {
          approvalId?: string;
          decision?: ResolvedApprovalOutcome;
          resolvedBy?: string;
          reason?: string;
        };
        if (payload?.approvalId) {
          void this.ctx.channels
            .patchApprovalCardResolved({
              approvalId: payload.approvalId,
              decision: payload.decision ?? "reject",
              ...(payload.resolvedBy ? { resolvedBy: payload.resolvedBy } : {}),
              ...(payload.reason ? { reason: payload.reason } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }

      if (evt.kind === "decision_requested") {
        const payload = evt.payload as {
          decisionId?: string;
          title?: string;
          contextMd?: string;
          question?: string;
        };
        const decisionId = payload?.decisionId;
        const decision = decisionId ? this.ctx.orchestrator.getDecisionRequest(decisionId) : null;
        if (decision) {
          this.channelStreaming.onWaitingExternal(
            evt.sessionId,
            `Waiting for decision (${decision.title})...`,
          );
          const bindings = this.ctx.orchestrator.listChannelBindingsBySession(evt.sessionId);
          for (const b of bindings) {
            if (!this.ctx.channels.getAdapter(b.channelId)) continue;
            const convKey = String(
              b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey,
            );
            const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
            const channelMeta = extractBindingChannelMeta(b.meta);
            const safeDecision = {
              ...decision,
              title: redactSecrets(decision.title),
              question: redactSecrets(decision.question),
              contextMd: decision.contextMd ? redactSecrets(decision.contextMd) : null,
            };
            const card = buildDecisionCard(convKey, safeDecision, {
              ...(threadKey ? { threadKey } : {}),
              ...(channelMeta ? { channelMeta } : {}),
            });
            this.ctx.orchestrator.enqueueChannelOutbound(
              evt.sessionId,
              b.channelId,
              evt.generation,
              card,
            );
          }
        }
        return;
      }

      if (evt.kind === "decision_answered") {
        const payload = evt.payload as {
          decisionId?: string;
          selectedOptionIds?: string[];
          selectedLabels?: string[];
          customText?: string;
          answeredBy?: string;
        };
        if (payload?.decisionId) {
          const decision = this.ctx.orchestrator.getDecisionRequest(payload.decisionId);
          void this.ctx.channels
            .patchDecisionCardResolved({
              decisionId: payload.decisionId,
              status: "answered",
              ...(decision ? { title: decision.title, question: decision.question } : {}),
              selectedOptionIds: payload.selectedOptionIds ?? decision?.selectedOptionIds ?? null,
              ...(payload.selectedLabels ? { selectedLabels: payload.selectedLabels } : {}),
              customText: payload.customText ?? decision?.customText ?? null,
              answeredBy: payload.answeredBy ?? decision?.answeredBy ?? null,
            })
            .catch(() => undefined);
        }
        return;
      }

      if (evt.kind === "decision_dismissed") {
        const payload = evt.payload as {
          decisionId?: string;
          answeredBy?: string;
          reason?: string;
        };
        if (payload?.decisionId) {
          const decision = this.ctx.orchestrator.getDecisionRequest(payload.decisionId);
          void this.ctx.channels
            .patchDecisionCardResolved({
              decisionId: payload.decisionId,
              status: "dismissed",
              ...(decision ? { title: decision.title, question: decision.question } : {}),
              answeredBy: payload.answeredBy ?? decision?.answeredBy ?? null,
              reason: payload.reason ?? null,
            })
            .catch(() => undefined);
        }
        return;
      }

      // [BE-P0-3] Worktree-bound coordinator sessions transition checkpointing -> idle on `checkpoint`
      if (evt.kind === "checkpoint") {
        if (!this.ctx.services.decisions.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
          this.drainIdleFollowups(evt.sessionId);
        }
        return;
      }

      // [BE-P0-3] Also wake queued child reports if permanent checkpoint failure/recovery unlocked the session
      if (evt.kind === "job_state") {
        const payload = evt.payload as { reason?: string; state?: string };
        if (payload.state === "cancelled") {
          this.pauseSessionQueueOnAbnormalExit(evt.sessionId, payload.reason || "turn_cancelled");
          this.enqueueFederationTerminalCallback({
            sessionId: evt.sessionId,
            generation: evt.generation,
            status: "cancelled",
            rawSummary: payload.reason || "Session cancelled",
          });
        }
        if (payload.state === "interrupted_unknown") {
          this.pauseSessionQueueOnAbnormalExit(
            evt.sessionId,
            payload.reason || "interrupted_unknown",
          );
        }
        if (payload.reason === "checkpoint_failed_unlocked") {
          if (!this.ctx.services.decisions.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
            this.drainIdleFollowups(evt.sessionId);
          }
        }
        return;
      }

      if (evt.kind === "session_rolled_over") {
        const payload = evt.payload as {
          successorSessionId?: unknown;
          toSessionId?: unknown;
          continuityBrief?: unknown;
        };
        const successorId =
          typeof payload.successorSessionId === "string"
            ? payload.successorSessionId
            : typeof payload.toSessionId === "string"
              ? payload.toSessionId
              : null;
        if (successorId) {
          this.transferDeferredWakeups(evt.sessionId, successorId);
          this.ctx.orchestrator.transferPendingSteerRecoveries(evt.sessionId, successorId);
          try {
            const migratedQueue = this.ctx.orchestrator.listSessionQueue(successorId);
            if (migratedQueue.items.length > 0 || migratedQueue.paused) {
              this.broadcastSessionQueueUpdated(evt.sessionId);
              this.broadcastSessionQueueUpdated(successorId, migratedQueue);
            }
          } catch {
            // ignore if session already removed
          }
        }
        if (this.ctx.services.memoryConsolidator.isEnabled()) {
          const continuityBrief =
            typeof payload.continuityBrief === "string" ? payload.continuityBrief : undefined;
          this.ctx.services.memoryConsolidator.scheduleRolloverConsolidation({
            sessionId: evt.sessionId,
            continuityBrief,
          });
        }
        this.ctx.services.turnLifecycle.cleanupDeletedSessionMemory(evt.sessionId);
        return;
      }

      if (evt.kind === "cancelled") {
        const payload = evt.payload as { reason?: string } | undefined;
        this.channelStreaming.finalizeTurn({
          sessionId: evt.sessionId,
          generation: evt.generation,
          kind: "cancelled",
        });
        this.pauseSessionQueueOnAbnormalExit(evt.sessionId, payload?.reason || "turn_cancelled");
        this.enqueueFederationTerminalCallback({
          sessionId: evt.sessionId,
          generation: evt.generation,
          status: "cancelled",
          rawSummary: payload?.reason || "Session cancelled",
        });
        this.ctx.services.browser.reclaimSessionBrowserLeases(evt.sessionId);
        if (
          this.ctx.services.browser.cleanupSessionTakeoverRuntimeState(evt.sessionId, {
            unpauseOnNode: false,
          })
        ) {
          this.ctx.services.browser.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
            reason: "session_cancelled",
            sessionId: evt.sessionId,
          });
        }
        return;
      }

      if (evt.kind === "provider_failover") {
        getAnomalyService(this.ctx).scheduleTargetedScan(evt.sessionId);
        return;
      }

      if (evt.kind === "rollback") {
        const rbPayload = evt.payload as { targetTurnIndex?: number; turnIndex?: number } | undefined;
        const targetTurn =
          typeof rbPayload?.targetTurnIndex === "number"
            ? rbPayload.targetTurnIndex
            : evt.turnIndex;
        try {
          this.ctx.orchestrator.updateTurnAttributionOutcome({
            sessionId: evt.sessionId,
            turnIndex: targetTurn,
            userCorrected: true,
          });
          if (targetTurn > 0) {
            this.ctx.orchestrator.updateTurnAttributionOutcome({
              sessionId: evt.sessionId,
              turnIndex: targetTurn - 1,
              userCorrected: true,
            });
          }
        } catch {
          // Best-effort attribution update on rollback
        }
        return;
      }

      if (evt.kind === "assistant_final") {
        const payload = evt.payload as { finalText?: string };
        const finalText = payload.finalText ?? "";
        const completedSess = this.ctx.orchestrator.getSession(evt.sessionId);
        const isSidechatSession = completedSess?.edgeKind === "sidechat";
        const isRoomLaneSession = completedSess?.edgeKind === "room_lane";
        const isIsolatedAuxSession = isSidechatSession || isRoomLaneSession;
        const bindings = this.ctx.orchestrator.listChannelBindingsBySession(evt.sessionId);

        // 0. Closed-Loop Utility Attribution outcome update for completed turn (strict mode-aware semantics)
        try {
          const turnWindowEvents = this.ctx.orchestrator
            .listSessionEvents(evt.sessionId, { tail: 200 })
            .filter((e) => e.turnIndex === evt.turnIndex);
          let actionableToolErrors = 0;
          const actionableToolErrorOutputs: string[] = [];
          const toolCallEvidenceParts: string[] = [];
          let userPromptText = "";
          for (const te of turnWindowEvents) {
            const p =
              te.payload && typeof te.payload === "object" && !Array.isArray(te.payload)
                ? (te.payload as Record<string, unknown>)
                : {};
            if (te.kind === "user_msg") {
              if (typeof p.text === "string") userPromptText = p.text;
              else if (typeof p.userPrompt === "string") userPromptText = p.userPrompt;
            } else if (te.kind === "tool_call" || te.kind === "tool_start") {
              if (toolCallEvidenceParts.length < 25) {
                const toolName =
                  typeof p.name === "string"
                    ? p.name
                    : typeof p.toolName === "string"
                      ? p.toolName
                      : "";
                let argsText = "";
                if (typeof p.input === "string") {
                  argsText = p.input.slice(0, 1200);
                } else if (p.input !== undefined && p.input !== null) {
                  try {
                    argsText = JSON.stringify(p.input).slice(0, 1200);
                  } catch {
                    argsText = "";
                  }
                }
                const part = `${toolName} ${argsText}`.trim();
                if (part) toolCallEvidenceParts.push(part);
              }
            } else if (te.kind === "tool_result" || te.kind === "tool_end") {
              if (p.isError === true) {
                const rawOut = typeof p.output === "string" ? p.output : "";
                if (!isIntentionalCancellationError(rawOut, p)) {
                  actionableToolErrors += 1;
                  if (rawOut.trim() && actionableToolErrorOutputs.length < 20) {
                    actionableToolErrorOutputs.push(rawOut.slice(0, 1000));
                  }
                }
              }
            }
          }

          if (actionableToolErrors < 3) {
            // Explicit reads/loads (mcp_read, skill_load) earn helped=true on clean turns
            this.ctx.orchestrator.updateTurnAttributionOutcome({
              sessionId: evt.sessionId,
              turnIndex: evt.turnIndex,
              injectionModes: ["mcp_read", "skill_load"],
              helped: true,
            });

            // Passive injections (jit_recall, skill_route) require concrete corroborating evidence
            const turnAttrEvents = this.ctx.orchestrator.listKnowledgeAttributionEvents({
              sessionId: evt.sessionId,
              turnIndex: evt.turnIndex,
              limit: 100,
            });

            // Passive skill_route -> helped=true ONLY if this turn actually loaded that same skill
            const loadedSkillKeys = new Set(
              turnAttrEvents
                .filter((e) => e.itemKind === "skill" && e.injectionMode === "skill_load")
                .map((e) => e.itemKey),
            );
            const corroboratedSkillRouteKeys = [
              ...new Set(
                turnAttrEvents
                  .filter(
                    (e) =>
                      e.itemKind === "skill" &&
                      e.injectionMode === "skill_route" &&
                      loadedSkillKeys.has(e.itemKey),
                  )
                  .map((e) => e.itemKey),
              ),
            ];
            if (corroboratedSkillRouteKeys.length > 0) {
              this.ctx.orchestrator.updateTurnAttributionOutcome({
                sessionId: evt.sessionId,
                turnIndex: evt.turnIndex,
                itemKind: "skill",
                injectionModes: ["skill_route"],
                itemKeys: corroboratedSkillRouteKeys,
                helped: true,
              });
            }

            // Passive jit_recall -> helped=true ONLY with concrete corroboration in finalText, tool calls, or matched errorRegex
            const jitRecallKeys = [
              ...new Set(
                turnAttrEvents
                  .filter((e) => e.itemKind === "memory" && e.injectionMode === "jit_recall")
                  .map((e) => e.itemKey),
              ),
            ];
            if (jitRecallKeys.length > 0) {
              const turnEvidenceText = [finalText, ...toolCallEvidenceParts].join("\n");
              const turnEvidenceLower = turnEvidenceText.toLowerCase();
              const turnEvidenceTokens = new Set(tokenizeBilingualText(turnEvidenceText).tokens);
              const cardsByStatKey = new Map<string, MemoryCardDetail>();
              for (const card of this.ctx.knowledge.memory.listCards({
                scope: "all",
                includeExpired: true,
              })) {
                cardsByStatKey.set(
                  buildMemoryCardStatKey(card.scope, card.scopeId, card.category, card.key),
                  card,
                );
              }
              const corroboratedJitKeys = jitRecallKeys.filter((cardKey) =>
                isJitMemoryCardCorroboratedInTurn({
                  cardKey,
                  card: cardsByStatKey.get(cardKey),
                  turnEvidenceLower,
                  turnEvidenceTokens,
                  actionableToolErrorOutputs,
                }),
              );
              if (corroboratedJitKeys.length > 0) {
                this.ctx.orchestrator.updateTurnAttributionOutcome({
                  sessionId: evt.sessionId,
                  turnIndex: evt.turnIndex,
                  itemKind: "memory",
                  injectionModes: ["jit_recall"],
                  itemKeys: corroboratedJitKeys,
                  helped: true,
                });
              }
            }
          }

          if (actionableToolErrors === 0) {
            this.ctx.orchestrator.updateTurnAttributionOutcome({
              sessionId: evt.sessionId,
              turnIndex: evt.turnIndex,
              itemKind: "pitfall_hint",
              injectionModes: ["pitfall_hint"],
              errorPrevented: true,
              helped: true,
            });
          }

          if (
            evt.turnIndex > 1 &&
            !isIsolatedAuxSession &&
            !completedSess?.parentSessionId &&
            userPromptText &&
            !isSyntheticOrAutomatedPrompt(userPromptText) &&
            matchesExplicitUserCorrectionCue(userPromptText)
          ) {
            this.ctx.orchestrator.updateTurnAttributionOutcome({
              sessionId: evt.sessionId,
              turnIndex: evt.turnIndex - 1,
              userCorrected: true,
            });
          }
        } catch {
          // Best-effort utility attribution must never disrupt turn completion
        }

        // 1. Deliver final assistant reply back to bound IM channels (STRICT NO_REPLY sentinel filter!)
        const handledStreamingBindings = !isIsolatedAuxSession
          ? this.channelStreaming.finalizeTurn({
              sessionId: evt.sessionId,
              generation: evt.generation,
              kind: "assistant_final",
              finalText,
            })
          : new Set<string>();
        if (!isIsolatedAuxSession && finalText.trim() && !isSilentNoReply(finalText)) {
          for (const b of bindings) {
            if (!this.ctx.channels.getAdapter(b.channelId)) continue;
            if (handledStreamingBindings.has(`${b.channelId}::${b.externalKey}`)) continue;
            const convKey = String(
              b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey,
            );
            const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
            const channelMeta = extractBindingChannelMeta(b.meta);
            this.ctx.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
              conversationKey: convKey,
              threadKey,
              markdown: finalText,
              isFinal: true,
              ...(channelMeta ? { channelMeta } : {}),
            });
          }
        }

        // 1b. Native cross-Hub Target-Hub terminal completion callback via SQLite Outbox
        if (!isIsolatedAuxSession) {
          this.enqueueFederationTerminalCallback({
            sessionId: evt.sessionId,
            generation: evt.generation,
            status: "completed",
            rawSummary: finalText,
            extractPrUrl: true,
          });
        }

        // 2. Meta-Evolution Friction Distillation (strictly explicit `## Friction` H2 + dedup; blocked for L0 and L0 sidechats!)
        const effPerm = this.ctx.orchestrator.getSessionEffectivePermission(evt.sessionId);
        const isReadOnlyOrNonOwner = this.ctx.orchestrator.isReadOnlyOrNonOwnerSession(evt.sessionId);
        const memoryConsolidatorEnabled = this.ctx.services.memoryConsolidator.isEnabled();
        const sleepReflectionEnabled = Boolean(this.ctx.services.sleepReflection?.isEnabled());
        if (!isIsolatedAuxSession && effPerm !== "L0" && !isReadOnlyOrNonOwner && hasExplicitFrictionHeading(finalText)) {
          const frictions = extractFrictionEntries(finalText, evt.sessionId);
          const target = this.ctx.services.knowledge.resolveSessionBotTarget(evt.sessionId);
          const existingSkills = this.ctx.knowledge.listSkillIndex(target);
          const existingDrafts = this.ctx.orchestrator.listSkillDrafts();
          for (const entry of frictions) {
            const match = findSimilarSkillOrDraft(entry, existingSkills, existingDrafts);
            if (match?.kind === "pending_draft") {
              continue; // Avoid duplicate draft spam or resurrecting rejected drafts
            }
            const proposal = distillSkillDraftFromFriction(entry, {
              updateSkillName: match?.kind === "existing_skill" ? match.name : undefined,
            });
            const draft = this.ctx.orchestrator.createSkillDraft(proposal);
            existingDrafts.push(draft);
            this.ctx.services.knowledge.pushDraftCardToBoundChannels(evt.sessionId, draft);
          }
        } else if (
          !isIsolatedAuxSession &&
          !memoryConsolidatorEnabled &&
          !sleepReflectionEnabled &&
          effPerm !== "L0" &&
          !isReadOnlyOrNonOwner &&
          finalText.trim().length > 0 &&
          !isSilentNoReply(finalText)
        ) {
          // 2b. Self-Learning Post-Turn Trajectory Distillation (suppressed automatically when MemoryConsolidator is enabled;
          //     manual POST /api/v1/sessions/:id/distill-trajectory remains intact).
          // Guard: ignore intentional task cancellation/termination failures so killed background tasks do not trigger noisy runs.
          const recentEvents = this.ctx.orchestrator.listSessionEvents(evt.sessionId, { tail: 200 });
          const turnEvents = recentEvents.filter((e) => e.turnIndex === evt.turnIndex);
          let killCallSeenRecently = 0;
          let hadActionableToolError = false;
          for (const e of turnEvents) {
            const p =
              e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
                ? (e.payload as Record<string, unknown>)
                : {};
            if (e.kind === "tool_call" || e.kind === "tool_start") {
              const rawName = typeof p.name === "string" ? p.name : "";
              if (isTaskKillOrCancelToolCall(rawName, p.input)) {
                killCallSeenRecently = 3;
              }
            } else if (e.kind === "tool_result" || e.kind === "tool_end") {
              if (Boolean(p.isError === true)) {
                const rawOut = typeof p.output === "string" ? p.output : "";
                if (!isIntentionalCancellationError(rawOut, p) && killCallSeenRecently <= 0) {
                  hadActionableToolError = true;
                  break;
                }
              }
              if (killCallSeenRecently > 0) {
                killCallSeenRecently -= 1;
              }
            }
          }
          if (hadActionableToolError) {
            const sid = evt.sessionId;
            const targetTurnIndex = evt.turnIndex;
            setImmediate(() => {
              try {
                if (!this.ctx.orchestrator.getSession(sid)) return;
                getAnomalyService(this.ctx).distillSessionTrajectory(sid, {
                  maxDrafts: 1,
                  skipOnL0: true,
                  turnIndex: targetTurnIndex,
                });
              } catch {
                // Best-effort post-turn trajectory distillation must never disrupt Hub
              }
            });
          }
        }

        // 2c. Diff-First Background State Memory Consolidation (high-signal gated, read-only L0 ephemeral ACP)
        if (
          memoryConsolidatorEnabled &&
          !isRoomLaneSession &&
          !(isSidechatSession && effPerm === "L0")
        ) {
          this.ctx.services.memoryConsolidator.schedulePostTurnConsolidation({
            sessionId: evt.sessionId,
            turnIndex: evt.turnIndex,
            finalText,
          });
        }

        // 2d. Unified CollabRoom completion hook (handles BOTH private `room_lane` wakes AND dispatched task execution sessions)
        try {
          this.ctx.services.collabRooms.handleSessionTurnFinished(evt.sessionId, {
            kind: "assistant_final",
            finalText,
            turnIndex: evt.turnIndex,
            stepCount: completedSess?.stepCount,
          });
        } catch {
          // Isolate CollabRoom callback errors
        }

        // 3. Browser Takeover async handoff: flush any takeover resolved while turn was finishing,
        //    otherwise transition session cleanly into existing `paused` status if takeover is open.
        if (this.ctx.services.decisions.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
          return;
        }

        // 4. Parent-child async wakeup + drain any recovered steers / child reports / deferred one-shot wakeups queued while running
        if (!isIsolatedAuxSession) {
          this.ctx.services.delegation.handleChildSessionTerminalEvent(
            evt.sessionId,
            "succeeded",
            finalText,
            { runId: evt.runId },
          );
        }
        this.drainIdleFollowups(evt.sessionId);
        return;
      }

      if (evt.kind === "error") {
        const payload = evt.payload as { message?: string; code?: string; source?: string };
        const msg = payload.message ?? payload.code ?? "Turn failed";
        const erroredSess = this.ctx.orchestrator.getSession(evt.sessionId);
        const isSidechatErr = erroredSess?.edgeKind === "sidechat";
        const isRoomLaneErr = erroredSess?.edgeKind === "room_lane";
        const isIsolatedAuxErr = isSidechatErr || isRoomLaneErr;
        const bindings = this.ctx.orchestrator.listChannelBindingsBySession(evt.sessionId);
        const handledErrStreaming = !isIsolatedAuxErr
          ? this.channelStreaming.finalizeTurn({
              sessionId: evt.sessionId,
              generation: evt.generation,
              kind: "error",
              errorMessage: msg,
            })
          : new Set<string>();
        if (!isIsolatedAuxErr) {
          for (const b of bindings) {
            if (!this.ctx.channels.getAdapter(b.channelId)) continue;
            if (handledErrStreaming.has(`${b.channelId}::${b.externalKey}`)) continue;
            const convKey = String(
              b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey,
            );
            const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
            const channelMeta = extractBindingChannelMeta(b.meta);
            this.ctx.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
              conversationKey: convKey,
              threadKey,
              markdown: `⚠️ Turn failed: ${msg}`,
              isFinal: true,
              ...(channelMeta ? { channelMeta } : {}),
            });
          }
        }

        // Native cross-Hub Target-Hub terminal failure callback via SQLite Outbox
        if (!isIsolatedAuxErr && payload.source !== "child_wakeup") {
          this.enqueueFederationTerminalCallback({
            sessionId: evt.sessionId,
            generation: evt.generation,
            status: "failed",
            rawSummary: msg,
          });
        }

        // Unified CollabRoom error hook (handles BOTH private `room_lane` wakes AND dispatched task execution sessions)
        try {
          this.ctx.services.collabRooms.handleSessionTurnFinished(evt.sessionId, {
            kind: "error",
            errorMessage: msg,
            turnIndex: evt.turnIndex,
            stepCount: erroredSess?.stepCount,
          });
        } catch {
          // Isolate CollabRoom callback errors
        }

        // Safety Guardrail: NEVER blindly cascade queued follow-up turns after a failed/budget-exceeded turn
        this.pauseSessionQueueOnAbnormalExit(evt.sessionId, msg);

        // [BE-P0-1] CRITICAL RECURSION GUARD: never re-trigger child wakeup from a child_wakeup or budget error!
        if (!isIsolatedAuxErr && payload.source !== "child_wakeup") {
          this.ctx.services.delegation.handleChildSessionTerminalEvent(
            evt.sessionId,
            "failed",
            msg,
            { runId: evt.runId },
          );
        }
        if (payload.source !== "child_wakeup" && payload.code !== "ROOT_TOKEN_BUDGET_EXCEEDED") {
          this.drainIdleFollowups(evt.sessionId, { allowSessionQueue: false });
        }
        getAnomalyService(this.ctx).scheduleTargetedScan(evt.sessionId);
      }
    });

    return () => {
      unsubDelta();
      unsubDurable();
      void this.channelStreaming.stop();
    };
  }

  public async executeCronJob(
    job: CronJob,
    now: Date,
    opts?: { manual?: boolean },
  ): Promise<{ sessionId?: string; runId?: string; compacted?: number; deferred?: boolean }> {
    if (job.kind === "compaction") {
      const compacted = this.ctx.orchestrator.compactColdToolResults(
        30 * 24 * 60 * 60 * 1000,
        now.getTime(),
      );
      return { compacted };
    }
    if (job.kind === "turn" && job.prompt) {
      const isOnce = job.scheduleMode === "once";
      let sessionId: string | undefined;
      let cwd = job.cwd;

      const target = this.resolveWakeupTargetSession(job);
      if (target) {
        if (isOnce && this.ctx.orchestrator.isSessionBusy(target.id)) {
          const nextRunAt = now.getTime() + WAKEUP_BUSY_DEFER_MS;
          this.ctx.orchestrator.deferOneShotCronJob(job, nextRunAt, { sessionId: target.id });
          this.trackDeferredWakeup(target.id, job.id);
          this.ctx.broadcastUi({
            scope: "durable",
            event: {
              kind: "cron_updated",
              sessionId: target.id,
              payload: {
                action: "deferred",
                cronJobId: job.id,
                scheduleMode: job.scheduleMode,
                sessionId: target.id,
                nextRunAt,
              },
              createdAt: now.getTime(),
            },
          });
          return { sessionId: target.id, deferred: true };
        }
        sessionId = target.id;
        const bot = this.ctx.orchestrator.getBot(target.botId);
        cwd =
          cwd ??
          this.ctx.sessionLastCwd.get(target.id) ??
          target.worktreePath ??
          bot?.homeDir;
      }

      if (!sessionId) {
        // When a one-shot wakeup targeted a specific session that was deleted/closed,
        // do NOT spawn an orphan session on an unrelated listBots()[0] bot.
        if (isOnce && job.sessionId) {
          return {};
        }
        const bot =
          (job.botId ? this.ctx.orchestrator.getBot(job.botId) : null) ??
          this.ctx.orchestrator.listBots()[0];
        if (!bot) return {};
        const created = this.ctx.orchestrator.createSession({
          botId: bot.id,
          entityKey: `${isOnce ? "wakeup" : "cron"}:${job.id}`,
          title: isOnce ? `定时唤醒 · ${job.name}` : `定时任务 · ${job.name}`,
          source: "cron",
        });
        sessionId = created.id;
        cwd = cwd ?? bot.homeDir;
      }

      const userPrompt = isOnce
        ? `[SCHEDULED_WAKEUP id=${job.id} title=${JSON.stringify(job.name)} scheduledAt=${
            job.runAt ? new Date(job.runAt).toISOString() : now.toISOString()
          } firedAt=${now.toISOString()}]\n${job.prompt}`
        : job.prompt;

      let receipt;
      try {
        receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
          callerId: `cron:${job.id}`,
          cronJobId: job.id,
          requestId: opts?.manual
            ? `${job.id}_manual_${randomUUID().slice(0, 8)}`
            : isOnce
              ? `${job.id}_once_${job.runAt ?? now.getTime()}`
              : `${job.id}_${Math.floor(now.getTime() / 60_000)}`,
          sessionId,
          cwd: cwd ?? this.ctx.defaultCwd ?? process.cwd(),
          userPrompt,
          useSandbox: this.ctx.defaultUseSandbox,
        });
      } catch (err) {
        if (isOnce && err instanceof GuardrailError && err.code === "SESSION_BUSY") {
          const nextRunAt = now.getTime() + WAKEUP_BUSY_DEFER_MS;
          this.ctx.orchestrator.deferOneShotCronJob(job, nextRunAt, { sessionId });
          this.trackDeferredWakeup(sessionId, job.id);
          this.ctx.broadcastUi({
            scope: "durable",
            event: {
              kind: "cron_updated",
              sessionId,
              payload: {
                action: "deferred",
                cronJobId: job.id,
                scheduleMode: job.scheduleMode,
                sessionId,
                nextRunAt,
              },
              createdAt: now.getTime(),
            },
          });
          return { sessionId, deferred: true };
        }
        throw err;
      }
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "cron_updated",
          sessionId: receipt.sessionId,
          payload: {
            action: "fired",
            cronJobId: job.id,
            scheduleMode: job.scheduleMode,
            sessionId: receipt.sessionId,
          },
          createdAt: now.getTime(),
        },
      });
      return { sessionId: receipt.sessionId, runId: receipt.runId };
    }
    return {};
  }

  public registerOutboxHandlers(): void {
    this.ctx.outbox.register("node.run_turn", async (effect) => {
      const payload = { ...(effect.payload as Record<string, unknown>) };
      const sess = this.ctx.orchestrator.getSession(effect.sessionId);
      if (!sess) {
        throw new Error(`SESSION_NOT_READY: Session ${effect.sessionId} is not readable before dispatch`);
      }
      const bot = this.ctx.orchestrator.getBot(sess.botId);

      // Ensure session row & frozen effectiveToolGroups are committed and readable by ControlledToolGateway
      // BEFORE dispatching `session.run_turn` (prevents fresh/rollover MCP tools/list race).
      if (sess.effectiveToolGroups === null && bot) {
        const computedGroups = this.ctx.orchestrator.computeEffectiveToolGroups(bot);
        if (computedGroups.length > 0) {
          this.ctx.coreDb.db
            .prepare("UPDATE sessions SET effective_tool_groups_json = ? WHERE id = ? AND effective_tool_groups_json IS NULL")
            .run(JSON.stringify(computedGroups), sess.id);
        }
      }
      // Pre-verify tool catalog resolution for this session before launching ACP session/new
      this.ctx.tools.listToolsForSession(effect.sessionId);

      // Merge static MCP servers (Hub profile -> Bot -> Turn) and always inject Hub's protected session-scoped `nous-hub_*` MCP endpoint
      const byName = new Map<string, McpServerConfig>();
      const addStaticMcp = (list: McpServerConfig[]) => {
        for (const srv of list) {
          if (isNousHubMcpServerName(srv.name) || isReservedMcpServerName(srv.name)) continue;
          byName.set(srv.name, srv);
        }
      };
      addStaticMcp(this.ctx.staticMcpServers);
      if (bot?.mcpServers?.length) {
        addStaticMcp(bot.mcpServers);
      }
      const turnMcp = Array.isArray(payload.mcpServers)
        ? (payload.mcpServers as McpServerConfig[])
        : [];
      addStaticMcp(turnMcp);

      const mergedMcp = [...byName.values()];
      if (this.ctx.getBoundPort() > 0 || this.ctx.configuredPublicBaseUrl) {
        mergedMcp.push(this.ctx.services.turnLifecycle.buildSessionMcpConfig(effect.sessionId));
      }
      if (mergedMcp.length > 0) {
        payload.mcpServers = mergedMcp;
      }

      // Ensure Hub + any HTTP MCP server hostnames are present in allowedDomains
      const existingDomains = Array.isArray(payload.allowedDomains)
        ? [...(payload.allowedDomains as string[])]
        : [];
      const addAllowedHost = (urlStr: string) => {
        try {
          const hostname = new URL(urlStr).hostname;
          if (hostname && !isWildcardBindHost(hostname) && !existingDomains.includes(hostname)) {
            existingDomains.push(hostname);
          }
        } catch {
          // Ignore malformed URLs
        }
      };
      if (this.ctx.getBoundPort() > 0 || this.ctx.configuredPublicBaseUrl) {
        addAllowedHost(this.ctx.getBaseUrl());
      }
      for (const srv of mergedMcp) {
        if (srv.type === "http" || srv.type === "sse") {
          addAllowedHost(srv.url);
        }
      }
      if (existingDomains.length > 0) {
        payload.allowedDomains = existingDomains;
      }

      // Refresh signed downloadUrls on any stored artifacts that lacked a reachable URL at submission time
      if (Array.isArray(payload.artifacts) && payload.artifacts.length > 0) {
        payload.artifacts = this.ctx.services.turnLifecycle.resolveTurnArtifacts(
          payload.artifacts,
          undefined,
          { skipUnknown: true },
        );
      }

      const botTarget = sess
        ? this.ctx.services.knowledge.resolveSessionBotTarget(sess.id)
        : this.ctx.services.knowledge.botKnowledgeTarget(bot);
      let knowledgeSnapshot: {
        soulMd: string;
        invariantsMd: string;
        invariants: InvariantEntry[];
      };
      if (!payload.systemPrompt) {
        const compiled = this.ctx.knowledge.compileTurnContext(botTarget);
        if (compiled.warnings.length > 0) {
          console.warn(
            `[nous hub] Turn context warnings for session ${effect.sessionId}: ${compiled.warnings.join("; ")}`,
          );
        }
        const workstreamSection = sess
          ? this.ctx.services.workstream.buildActiveWorkstreamContext(sess)
          : "";
        payload.systemPrompt = workstreamSection
          ? `${compiled.systemPromptSection}\n\n${workstreamSection}`
          : compiled.systemPromptSection;
        knowledgeSnapshot = {
          soulMd: compiled.soulMd,
          invariantsMd: compiled.invariantsMd,
          invariants: compiled.invariants,
        };
      } else {
        const soulMd = this.ctx.knowledge.readSoul(botTarget);
        const inv = this.ctx.knowledge.readInvariants(botTarget);
        knowledgeSnapshot = {
          soulMd,
          invariantsMd: inv.markdown,
          invariants: inv.entries,
        };
      }
      const callerEphemeralContext =
        typeof payload.ephemeralContext === "string" && payload.ephemeralContext.trim()
          ? payload.ephemeralContext.trim()
          : null;
      let sidechatParentContextXml: string | null = null;
      if (sess.edgeKind === "sidechat" && sess.parentSessionId) {
        const sidechatSummary = this.ctx.orchestrator.toSidechatSummary(sess);
        const activeParentId = sidechatSummary.parentSessionId || sess.parentSessionId;
        const parentSnapshot = buildSidechatParentContext(this.ctx, activeParentId, {
          effectivePermissionMode: sidechatSummary.effectivePermissionMode,
          sharesParentWorkspace: sidechatSummary.sharesParentWorkspace,
          canRun: sidechatSummary.canRun,
        });
        sidechatParentContextXml = parentSnapshot.xml?.trim() || null;
        const sidechatRules = buildSidechatSystemInstructions({
          effectivePermissionMode: sidechatSummary.effectivePermissionMode,
          sharesParentWorkspace: sidechatSummary.sharesParentWorkspace,
          canRun: sidechatSummary.canRun,
          parentSessionId: activeParentId,
          parentStatus: parentSnapshot.parentStatus,
        });
        const baseSys = typeof payload.systemPrompt === "string" ? payload.systemPrompt.trim() : "";
        payload.systemPrompt = baseSys ? `${baseSys}\n\n${sidechatRules}` : sidechatRules;
      }

      // Per-Turn JIT Active Recall, Skill Auto-Router & Drained Reactive Pitfall Hints
      // Strictly wired into `payload.ephemeralContext` (NEVER mutates `payload.systemPrompt` so KV prefix cache stays intact)
      // and merged cleanly with any sidechat parent context and caller-supplied `ephemeralContext`.
      let drainedPitfallHints: string[] = [];
      const newlyInjectedMemoryEntries: Array<{ cardKey: string; prevUpdatedAt: string | undefined }> = [];
      const ephemeralParts: string[] = [];
      if (sidechatParentContextXml) {
        ephemeralParts.push(sidechatParentContextXml);
      }
      if (!sess.id.startsWith("ephem_")) {
        const dispatchTurnIndex =
          typeof payload.turnIndex === "number" && Number.isFinite(payload.turnIndex)
            ? Math.max(0, Math.trunc(payload.turnIndex))
            : Math.max(1, sess.turnCount);

        try {
          const drained = this.ctx.services.contextCompiler.drainPendingPitfallHintsXml(sess.id);
          drainedPitfallHints = drained.drainedHints;
          if (drained.xml) {
            ephemeralParts.push(drained.xml);
          }
          for (const cardKey of drained.drainedCardKeys ?? []) {
            try {
              this.ctx.orchestrator.recordKnowledgeAttributionEvent({
                sessionId: sess.id,
                turnIndex: dispatchTurnIndex,
                botId: sess.botId,
                itemKind: "pitfall_hint",
                itemKey: cardKey,
                injectionMode: "pitfall_hint",
              });
            } catch {
              // Best-effort attribution recording
            }
          }
        } catch {
          // Best-effort pitfall hint drain
        }

        try {
          const existingInjectedMap = this.ctx.injectedMemoryKeys.get(sess.id);
          const userPromptStr = typeof payload.userPrompt === "string" ? payload.userPrompt : "";
          const turnRecall = this.ctx.services.contextCompiler.compilePerTurnRecallContext(sess, {
            userPrompt: userPromptStr,
            alreadyInjectedMemoryKeys: existingInjectedMap,
            recordHits: true,
          });
          if (turnRecall.xml) {
            ephemeralParts.push(turnRecall.xml);
          }
          if (turnRecall.recalledMemories.length > 0) {
            let map = existingInjectedMap;
            if (!map) {
              map = new Map<string, string>();
              this.ctx.injectedMemoryKeys.set(sess.id, map);
            }
            for (const entry of turnRecall.recalledMemories) {
              newlyInjectedMemoryEntries.push({
                cardKey: entry.cardKey,
                prevUpdatedAt: map.get(entry.cardKey),
              });
              map.set(entry.cardKey, entry.updatedAt);
              try {
                this.ctx.orchestrator.recordKnowledgeAttributionEvent({
                  sessionId: sess.id,
                  turnIndex: dispatchTurnIndex,
                  botId: sess.botId,
                  itemKind: "memory",
                  itemKey: entry.cardKey,
                  injectionMode: "jit_recall",
                });
              } catch {
                // Best-effort attribution recording
              }
            }
          }
          for (const skill of turnRecall.recommendedSkills) {
            try {
              this.ctx.orchestrator.recordKnowledgeAttributionEvent({
                sessionId: sess.id,
                turnIndex: dispatchTurnIndex,
                botId: sess.botId,
                itemKind: "skill",
                itemKey: skill.name,
                injectionMode: "skill_route",
              });
            } catch {
              // Best-effort attribution recording
            }
          }
        } catch {
          // Best-effort per-turn JIT recall must never disrupt turn dispatch
        }
      }
      if (callerEphemeralContext) {
        ephemeralParts.push(callerEphemeralContext);
      }
      if (ephemeralParts.length > 0) {
        payload.ephemeralContext = ephemeralParts.join("\n\n");
      }

      const isWarmFollowup = Boolean(payload.nativeSessionRef) || sess.turnCount >= 2;
      // Track Workstream briefMd hash even if turn was submitted directly via orchestrator.submitTurn,
      // and attach incremental systemContextUpdate on Turn 2+ if briefMd changed since previous turn.
      if (sess?.workstreamId) {
        const existingUpdate =
          typeof payload.systemContextUpdate === "string" && payload.systemContextUpdate.trim()
            ? payload.systemContextUpdate
            : undefined;
        const refresh = this.ctx.services.turnLifecycle.computeWorkstreamBriefRefresh(
          sess,
          existingUpdate,
          { isWarmFollowup },
        );
        if (refresh.systemContextUpdate) {
          payload.systemContextUpdate = refresh.systemContextUpdate;
        }
        if (refresh.briefHash) {
          this.ctx.sessionBriefHashes.set(sess.id, refresh.briefHash);
        }
      }
      // Track per-session L1 SOUL + L2 INVARIANTS hash and inject hot-refresh / 10-turn reminder
      // into systemContextUpdate on Turn 2+ (combining cleanly with any Workstream briefMd refresh).
      const existingUpdateAfterBrief =
        typeof payload.systemContextUpdate === "string" && payload.systemContextUpdate.trim()
          ? payload.systemContextUpdate
          : undefined;
      const knowledgeRefresh = this.ctx.services.turnLifecycle.computeKnowledgeContextRefresh(
        sess,
        knowledgeSnapshot,
        existingUpdateAfterBrief,
        { isWarmFollowup, turnCount: sess.turnCount },
      );
      const prevKnowledgeHash = this.ctx.sessionKnowledgeHashes.get(sess.id);
      if (knowledgeRefresh.systemContextUpdate) {
        payload.systemContextUpdate = knowledgeRefresh.systemContextUpdate;
      }
      if (knowledgeRefresh.knowledgeHash) {
        this.ctx.sessionKnowledgeHashes.set(sess.id, knowledgeRefresh.knowledgeHash);
      }
      if (typeof payload.cwd === "string" && payload.cwd) {
        this.ctx.sessionLastCwd.set(effect.sessionId, payload.cwd);
      }

      // Sync logical lane / root tree / workstream identity onto `session.run_turn`.
      let turnOverrides: ReturnType<typeof prepareTurnRuntimeOverridesForDispatch> | null = null;
      if (sess) {
        payload.logicalLaneId = sess.logicalLaneId || sess.id;
        payload.rootSessionId = sess.rootSessionId;
        if (sess.workstreamId) {
          payload.workstreamId = sess.workstreamId;
        }
        if (sess.branchName) {
          payload.currentBranch = sess.branchName;
        }
        if (sess.currentModeId) {
          payload.modeId = sess.currentModeId;
        } else {
          delete payload.modeId;
        }
        const dispatchRunId =
          typeof effect.runId === "string" && effect.runId
            ? effect.runId
            : typeof payload.runId === "string"
              ? payload.runId
              : "";
        turnOverrides = prepareTurnRuntimeOverridesForDispatch(this.ctx, dispatchRunId, sess);
        if (turnOverrides.effort !== undefined) {
          payload.effort = turnOverrides.effort;
        }
        if (
          turnOverrides.extraConfigOptions &&
          Object.keys(turnOverrides.extraConfigOptions).length > 0
        ) {
          payload.extraConfigOptions = turnOverrides.extraConfigOptions;
        } else {
          delete payload.extraConfigOptions;
        }
        if (bot?.additionalReadDirs && bot.additionalReadDirs.length > 0) {
          const existingDirs = Array.isArray(payload.additionalReadDirs)
            ? (payload.additionalReadDirs as unknown[]).filter(
                (d): d is string => typeof d === "string" && d.trim().length > 0,
              )
            : [];
          const mergedDirs = [...new Set([...bot.additionalReadDirs, ...existingDirs].map((d) => d.trim()))];
          if (mergedDirs.length > 0) {
            payload.additionalReadDirs = mergedDirs;
          }
        }
      }

      try {
        await this.ctx.nodeBridge.callNodeRpc(effect.target, "session.run_turn", payload, {
          priority: "normal",
          timeoutMs: 15_000,
        });
        turnOverrides?.commit();
      } catch (err) {
        turnOverrides?.rollback();
        // Restore prior hash so outbox retry still emits any pending SOUL/INVARIANTS refresh
        if (prevKnowledgeHash === undefined) {
          this.ctx.sessionKnowledgeHashes.delete(sess.id);
        } else {
          this.ctx.sessionKnowledgeHashes.set(sess.id, prevKnowledgeHash);
        }
        // Restore drained pitfall hints & newly tracked memory keys on transient dispatch failure
        if (drainedPitfallHints.length > 0) {
          const currentPending = this.ctx.pendingPitfallHints.get(sess.id) ?? [];
          this.ctx.pendingPitfallHints.set(sess.id, [...drainedPitfallHints, ...currentPending]);
        }
        if (newlyInjectedMemoryEntries.length > 0) {
          const map = this.ctx.injectedMemoryKeys.get(sess.id);
          if (map) {
            for (const item of newlyInjectedMemoryEntries) {
              if (item.prevUpdatedAt === undefined) {
                map.delete(item.cardKey);
              } else {
                map.set(item.cardKey, item.prevUpdatedAt);
              }
            }
          }
        }
        if (
          err instanceof NodeRpcError &&
          err.rpcData?.errorCode === "NODE_DRAINING_FOR_HANDOVER"
        ) {
          throw new NodeDrainingForHandoverError(effect.target);
        }
        throw err;
      }
      // Long-running turn completes when Node sends `session.event` with `done`/`error`
      return { keepInflight: true };
    });

    this.ctx.outbox.register("node.cancel", async (effect) => {
      // [BE-P1-2 / BE-NEW-P1-4] Throw NodeNotConnectedError with >=300s control-lane retry budget
      const hasRoute =
        this.ctx.nodeBridge.hasControlRouteForNode?.(effect.target) ??
        this.ctx.nodeBridge.isNodeConnected(effect.target);
      if (!hasRoute) {
        throw new NodeNotConnectedError(
          effect.target,
          CONTROL_OUTBOX_MAX_ATTEMPTS,
          OUTBOX_MAX_BACKOFF_MS,
        );
      }
      try {
        await this.ctx.nodeBridge.callNodeRpc(effect.target, "session.cancel", effect.payload, {
          priority: "control",
          timeoutMs: 10_000,
        });
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          throw new NodeNotConnectedError(
            effect.target,
            CONTROL_OUTBOX_MAX_ATTEMPTS,
            OUTBOX_MAX_BACKOFF_MS,
          );
        }
        throw err;
      }
      return {};
    });

    this.ctx.outbox.register("policy.approval_resolve", async (effect) => {
      // [BE-P1-2 / BE-NEW-P1-4] Throw NodeNotConnectedError with >=300s control-lane retry budget
      const hasRoute =
        this.ctx.nodeBridge.hasControlRouteForNode?.(effect.target) ??
        this.ctx.nodeBridge.isNodeConnected(effect.target);
      if (!hasRoute) {
        throw new NodeNotConnectedError(
          effect.target,
          CONTROL_OUTBOX_MAX_ATTEMPTS,
          OUTBOX_MAX_BACKOFF_MS,
        );
      }
      try {
        await this.ctx.nodeBridge.callNodeRpc(
          effect.target,
          "policy.approval_resolve",
          effect.payload,
          {
            priority: "control",
            timeoutMs: 10_000,
          },
        );
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          throw new NodeNotConnectedError(
            effect.target,
            CONTROL_OUTBOX_MAX_ATTEMPTS,
            OUTBOX_MAX_BACKOFF_MS,
          );
        }
        throw err;
      }
      return {};
    });

    this.ctx.outbox.register("git.checkpoint", async (effect) => {
      const payload = effect.payload as {
        sessionId: string;
        runId: string;
        worktreePath: string;
        turnIndex: number;
      };
      const cp = await this.ctx.nodeBridge.callNodeRpc<{
        refName: string;
        commitOid: string;
        prevRefName?: string;
        filesChanged?: number;
        additions?: number;
        deletions?: number;
        skippedUnchanged?: boolean;
      }>(
        effect.target,
        "worktree.checkpoint",
        {
          sessionId: payload.sessionId,
          worktreePath: payload.worktreePath,
          turnIndex: payload.turnIndex,
        },
        { priority: "normal", timeoutMs: 30_000 },
      );

      this.ctx.orchestrator.ingestTurnEvent({
        sessionId: payload.sessionId,
        runId: payload.runId,
        generation: effect.generation,
        event: {
          type: "checkpoint",
          turnIndex: payload.turnIndex,
          refName: cp.refName,
          commitOid: cp.commitOid,
          ...(cp.prevRefName ? { prevRefName: cp.prevRefName } : {}),
          ...(typeof cp.filesChanged === "number" ? { filesChanged: cp.filesChanged } : {}),
          ...(typeof cp.additions === "number" ? { additions: cp.additions } : {}),
          ...(typeof cp.deletions === "number" ? { deletions: cp.deletions } : {}),
          ...(typeof cp.skippedUnchanged === "boolean"
            ? { skippedUnchanged: cp.skippedUnchanged }
            : {}),
        },
      });
      return {};
    });

    this.ctx.outbox.register("channel.send", async (effect) => {
      if (!this.ctx.channels.getAdapter(effect.target)) {
        return {};
      }
      await this.ctx.channels.send(effect.target, effect.payload as OutboundResponse);
      return {};
    });

    this.ctx.outbox.register("federation.notify_callback", async (effect) => {
      const payload = effect.payload as FederationNotifyCallbackOutboxPayload;
      await this.ctx.services.federation.deliverCompletionCallback(payload);
      return {};
    });

    this.ctx.outbox.register("federation.cancel_remote", async (effect) => {
      const payload = effect.payload as FederationCancelRemoteOutboxPayload;
      await this.ctx.services.federation.cancelRemoteDelegation(payload);
      return {};
    });
  }
}
