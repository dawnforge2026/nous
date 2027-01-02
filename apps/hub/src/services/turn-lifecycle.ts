import { randomUUID } from "node:crypto";
import {
  CoreOrchestrator,
  GuardrailError,
  redactContinuitySecrets,
  sanitizeAcpExtensionForPersistence,
  type RolloverAssessment,
  type SessionRecord,
} from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload, type CompiledKnowledgeContext } from "@nous/knowledge";
import {
  ArtifactRefSchema,
  buildNousHubMcpServerName,
  classifyToolCategory,
  EffortLevelSchema,
  isGenuineDelegationToolName,
  parseSubagentCallId,
  reconcileEffortAgainstChoices,
  type ArtifactRef,
  type CanonicalTurnEvent,
  type CollabRoomEvent,
  type CollabRoomTurnEvent,
  type EffortLevel,
  type McpServerConfig,
  type ProviderCatalogEntry,
  type RolloverChainResponse,
  type TaskTraceResponse,
  type ToolCategory,
} from "@nous/protocol";
import type { HubContext, HubSubmitTurnParams, TurnLifecycleServiceFacade } from "../context.js";
import { sanitizeDesktopCuaToolInput } from "../desktop-cua-helpers.js";
import { sanitizeMobileCuaToolInput } from "../mobile-cua-helpers.js";
import {
  extractDelegationLinkageFromRaw,
  extractMinimalBriefExcerpt,
  sha256Utf8,
  truncateToUtf8Bytes,
} from "../utils/http-helpers.js";

const MAX_INVARIANT_REMINDER_BYTES = 2048;
const DATA_IMAGE_URI_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/g;

interface PendingTurnRuntimeOverride {
  sessionId: string;
  effort?: EffortLevel;
  fast?: boolean;
}

interface TurnRuntimeOverrideStore {
  pendingByRunId: Map<string, PendingTurnRuntimeOverride>;
  sessionFastOverrideActive: Set<string>;
}

const TURN_RUNTIME_OVERRIDES_BY_CTX = new WeakMap<HubContext, TurnRuntimeOverrideStore>();

function getTurnRuntimeOverrideStore(ctx: HubContext): TurnRuntimeOverrideStore {
  let store = TURN_RUNTIME_OVERRIDES_BY_CTX.get(ctx);
  if (!store) {
    store = {
      pendingByRunId: new Map(),
      sessionFastOverrideActive: new Set(),
    };
    TURN_RUNTIME_OVERRIDES_BY_CTX.set(ctx, store);
  }
  return store;
}

function recordPendingTurnRuntimeOverride(
  ctx: HubContext,
  runId: string,
  override: PendingTurnRuntimeOverride,
): void {
  if (!runId || (override.effort === undefined && override.fast === undefined)) return;
  const store = getTurnRuntimeOverrideStore(ctx);
  // Bounded safety cap in case abandoned runs never dispatch
  if (store.pendingByRunId.size >= 512) {
    const oldestKey = store.pendingByRunId.keys().next().value;
    if (oldestKey !== undefined) store.pendingByRunId.delete(oldestKey);
  }
  store.pendingByRunId.set(runId, override);
}

/**
 * Resolves transient per-turn `effort` (model-clamped) and `fast` overrides for `session.run_turn`
 * dispatch WITHOUT mutating sticky SQLite session defaults (`sess.effort` / `sess.extraConfigOptions`).
 * Also emits an explicit baseline `fast` reset on the first subsequent turn after a transient `fast`
 * override so warm ACP processes automatically restore the session's configured baseline.
 */
export function prepareTurnRuntimeOverridesForDispatch(
  ctx: HubContext,
  runId: string,
  sess: SessionRecord,
): {
  effort?: EffortLevel;
  extraConfigOptions?: Record<string, string>;
  commit: () => void;
  rollback: () => void;
} {
  const store = getTurnRuntimeOverrideStore(ctx);
  const pending = runId ? store.pendingByRunId.get(runId) : undefined;
  const prevFastActive = store.sessionFastOverrideActive.has(sess.id);

  let effort: EffortLevel | undefined;
  if (pending?.effort !== undefined) {
    effort = ctx.services.turnLifecycle.clampEffortForModel({
      nodeId: sess.nodeId,
      provider: sess.provider,
      model: sess.model,
      effort: pending.effort,
    });
  }

  const baseExtra: Record<string, string> =
    sess.extraConfigOptions && Object.keys(sess.extraConfigOptions).length > 0
      ? { ...sess.extraConfigOptions }
      : {};

  let nextExtra: Record<string, string> | undefined;
  let nextFastActive = prevFastActive;

  if (pending?.fast !== undefined) {
    const desiredFast = pending.fast ? "on" : "off";
    nextExtra = { ...baseExtra, fast: desiredFast };
    const baselineFast = baseExtra.fast ?? "off";
    nextFastActive = desiredFast !== baselineFast;
  } else if (prevFastActive) {
    const baselineFast = baseExtra.fast ?? "off";
    nextExtra = { ...baseExtra, fast: baselineFast };
    nextFastActive = false;
  } else if (Object.keys(baseExtra).length > 0) {
    nextExtra = baseExtra;
  }

  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(nextExtra && Object.keys(nextExtra).length > 0 ? { extraConfigOptions: nextExtra } : {}),
    commit: () => {
      if (pending && runId) {
        store.pendingByRunId.delete(runId);
      }
      if (nextFastActive) {
        store.sessionFastOverrideActive.add(sess.id);
      } else {
        store.sessionFastOverrideActive.delete(sess.id);
      }
    },
    rollback: () => {
      if (pending && runId) {
        store.pendingByRunId.set(runId, pending);
      }
      if (prevFastActive) {
        store.sessionFastOverrideActive.add(sess.id);
      } else {
        store.sessionFastOverrideActive.delete(sess.id);
      }
    },
  };
}

function clearSessionTurnRuntimeOverrides(ctx: HubContext, sessionId: string): void {
  const store = TURN_RUNTIME_OVERRIDES_BY_CTX.get(ctx);
  if (!store) return;
  store.sessionFastOverrideActive.delete(sessionId);
  for (const [runId, entry] of store.pendingByRunId.entries()) {
    if (entry.sessionId === sessionId) {
      store.pendingByRunId.delete(runId);
    }
  }
}

function estimateBase64ByteLength(b64: string): number {
  const compact = b64.replace(/\s+/g, "");
  if (!compact) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function formatImageSummary(block: Record<string, unknown>): string {
  const mime =
    typeof block.mimeType === "string" && block.mimeType.trim()
      ? block.mimeType.trim()
      : typeof block.mime === "string" && block.mime.trim()
        ? block.mime.trim()
        : typeof block.media_type === "string" && block.media_type.trim()
          ? block.media_type.trim()
          : "image/unknown";
  const data = typeof block.data === "string" ? block.data : "";
  return `[image: ${mime}, ${estimateBase64ByteLength(data)}B]`;
}

function scrubDataImageUris(text: string): string {
  if (!text.includes("data:image/") || !text.includes(";base64,")) return text;
  return text.replace(DATA_IMAGE_URI_RE, (_m, mime: string, b64: string) => {
    return `[image: ${mime}, ${estimateBase64ByteLength(b64)}B]`;
  });
}

function stripInlineImageBlocks(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return scrubDataImageUris(value);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = stripInlineImageBlocks(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (rec.type === "image" && typeof rec.data === "string") {
      return formatImageSummary(rec);
    }
    if (
      rec.type === "image" &&
      rec.source &&
      typeof rec.source === "object" &&
      !Array.isArray(rec.source) &&
      typeof (rec.source as Record<string, unknown>).data === "string"
    ) {
      return formatImageSummary(rec.source as Record<string, unknown>);
    }
    if (
      rec.type === "resource" &&
      rec.resource &&
      typeof rec.resource === "object" &&
      !Array.isArray(rec.resource) &&
      typeof (rec.resource as Record<string, unknown>).blob === "string"
    ) {
      const res = rec.resource as Record<string, unknown>;
      const mime =
        typeof res.mimeType === "string" && res.mimeType.trim()
          ? res.mimeType.trim()
          : "application/octet-stream";
      return `[resource: ${mime}, ${estimateBase64ByteLength(res.blob as string)}B]`;
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const next = stripInlineImageBlocks(v, depth + 1);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

export class TurnLifecycleService implements TurnLifecycleServiceFacade {
  private readonly toolCallNamesBySession = new Map<string, Map<string, string>>();

  constructor(private readonly ctx: HubContext) {}

  /**
   * Builds the session-scoped MCP-over-ACP HTTP server config pointing back to this Hub.
   * Grants access ONLY to this session's controlled MCP endpoint — zero IM/GitHub secrets leave Hub.
   */
  public buildSessionMcpConfig(sessionId: string): McpServerConfig {
    const token = this.ctx.tools.signSessionToken(sessionId);
    return {
      type: "http",
      name: buildNousHubMcpServerName(sessionId),
      url: `${this.ctx.getBaseUrl()}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`,
      headers: [{ name: "authorization", value: `Bearer ${token}` }],
    };
  }

  public enrichRolloverEventPayload(
    sessionId: string,
    rawPayload: unknown,
  ): Record<string, unknown> {
    const raw =
      rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const fromSessionId =
      typeof raw.fromSessionId === "string" && raw.fromSessionId.trim().length > 0
        ? raw.fromSessionId.trim()
        : sessionId;
    const toSessionId =
      typeof raw.toSessionId === "string" && raw.toSessionId.trim().length > 0
        ? raw.toSessionId.trim()
        : typeof raw.successorSessionId === "string" && raw.successorSessionId.trim().length > 0
          ? raw.successorSessionId.trim()
          : undefined;
    const fromSess = this.ctx.orchestrator.getSession(fromSessionId);
    const successorSess = toSessionId ? this.ctx.orchestrator.getSession(toSessionId) : null;
    let chain: ReturnType<CoreOrchestrator["getSessionRolloverChain"]> | null = null;
    try {
      chain = this.ctx.orchestrator.getSessionRolloverChain(toSessionId ?? fromSessionId);
    } catch {
      chain = null;
    }
    const logicalLaneId =
      chain?.logicalLaneId ??
      (typeof raw.logicalLaneId === "string" && raw.logicalLaneId.trim().length > 0
        ? raw.logicalLaneId.trim()
        : undefined) ??
      successorSess?.logicalLaneId ??
      fromSess?.logicalLaneId ??
      fromSessionId;
    const generationIndex =
      (toSessionId
        ? chain?.generations.find((g) => g.sessionId === toSessionId)?.generationIndex
        : undefined) ??
      (chain ? Math.max(1, chain.generations.length) : 2);
    const rolloverCount = chain?.rolloverCount ?? Math.max(1, generationIndex - 1);
    const rootSessionId =
      successorSess?.rootSessionId ??
      (typeof raw.newRootSessionId === "string" && raw.newRootSessionId.trim().length > 0
        ? raw.newRootSessionId.trim()
        : undefined) ??
      fromSess?.rootSessionId ??
      fromSessionId;
    const rolloverReason =
      typeof raw.rolloverReason === "string" && raw.rolloverReason.trim().length > 0
        ? raw.rolloverReason.trim()
        : typeof raw.reason === "string" && raw.reason.trim().length > 0
          ? raw.reason.trim()
          : "hard_rollover";
    const rawContinuityBrief =
      typeof raw.continuityBrief === "string"
        ? raw.continuityBrief
        : (successorSess?.continuityBrief ?? fromSess?.continuityBrief ?? "");
    const continuityBrief = rawContinuityBrief ? redactSecrets(rawContinuityBrief) : "";
    const workstreamId =
      (typeof raw.workstreamId === "string" && raw.workstreamId.trim().length > 0
        ? raw.workstreamId.trim()
        : undefined) ??
      successorSess?.workstreamId ??
      fromSess?.workstreamId ??
      undefined;

    return {
      ...raw,
      fromSessionId,
      ...(toSessionId ? { toSessionId, successorSessionId: toSessionId } : {}),
      logicalLaneId,
      generationIndex,
      rolloverReason,
      continuityBrief,
      rolloverCount,
      rootSessionId,
      ...(workstreamId ? { workstreamId } : {}),
    };
  }

  public redactBriefText(text: string): string {
    return redactContinuitySecrets(redactSecrets(text));
  }

  public redactSessionContinuityBrief(session: SessionRecord): SessionRecord {
    if (!session.continuityBrief) return session;
    const redacted = this.redactBriefText(session.continuityBrief);
    if (redacted === session.continuityBrief) return session;
    return { ...session, continuityBrief: redacted };
  }

  public redactRolloverChainContinuityBriefs(
    chain: RolloverChainResponse,
  ): RolloverChainResponse {
    return {
      ...chain,
      generations: chain.generations.map((g) =>
        g.continuityBrief
          ? { ...g, continuityBrief: this.redactBriefText(g.continuityBrief) }
          : g,
      ),
    };
  }

  public redactTaskTraceContinuityBriefs(trace: TaskTraceResponse): TaskTraceResponse {
    return {
      ...trace,
      bots: trace.bots.map((bot) => ({
        ...bot,
        sessions: bot.sessions.map((sess) =>
          sess.continuityBrief
            ? { ...sess, continuityBrief: this.redactBriefText(sess.continuityBrief) }
            : sess,
        ),
      })),
    };
  }

  public mergeLiveSessionUsage(session: SessionRecord): SessionRecord {
    const redacted = this.redactSessionContinuityBrief(session);
    const safeSession =
      redacted.derivedState !== undefined
        ? redacted
        : this.ctx.orchestrator.attachSessionDerivedStates([redacted])[0]!;
    const live = this.ctx.orchestrator.getLiveStepUsage(safeSession.id);
    if (!live) return safeSession;
    const unflushedInput = Math.max(0, live.inputTokens - (live.flushedInputTokens ?? 0));
    const unflushedCached = Math.max(0, live.cachedTokens - (live.flushedCachedTokens ?? 0));
    const unflushedOutput = Math.max(0, live.outputTokens - (live.flushedOutputTokens ?? 0));
    const basePeak =
      safeSession.peakContextTokens > 0
        ? safeSession.peakContextTokens
        : Math.max(0, safeSession.lastTurnContextTokens ?? 0);
    const mergedPeak = Math.max(
      basePeak,
      live.currentContextTokens,
      live.peakContextTokens ?? 0,
    );
    return {
      ...safeSession,
      totalInputTokens: safeSession.totalInputTokens + unflushedInput,
      totalCachedTokens: safeSession.totalCachedTokens + unflushedCached,
      totalOutputTokens: safeSession.totalOutputTokens + unflushedOutput,
      lastTurnInputTokens: live.inputTokens > 0 ? live.inputTokens : safeSession.lastTurnInputTokens,
      lastTurnContextTokens:
        live.currentContextTokens > 0 ? live.currentContextTokens : safeSession.lastTurnContextTokens,
      peakContextTokens: mergedPeak,
    };
  }

  public redactToolOutputString(raw: string): string {
    const trimmed = raw.trim();
    const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
    if (
      looksJson &&
      (/"type"\s*:\s*"(?:image|resource)"/i.test(trimmed) ||
        /"(?:set-)?cookie"|"(?:proxy-)?authorization"|"x-(?:api-key|auth-token)"/i.test(trimmed) ||
        trimmed.includes("data:image/"))
    ) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        const stripped = stripInlineImageBlocks(parsed);
        return redactSecrets(JSON.stringify(redactUnknownPayload(stripped)));
      } catch {
        // Fall through to text-level redaction if malformed JSON
      }
    }
    return redactSecrets(scrubDataImageUris(raw));
  }

  public enrichIncomingTurnEvent(
    sessionId: string,
    event: CanonicalTurnEvent,
  ): CanonicalTurnEvent {
    if (event.type === "tool_start") {
      const toolCategory: ToolCategory = event.toolCategory ?? classifyToolCategory(event.name);
      const parsedSubagent = parseSubagentCallId(event.callId);
      const isSubagentTool = Boolean(event.isSubagentTool || parsedSubagent);
      const subagentId = event.subagentId ?? parsedSubagent?.subagentId;
      let callMap = this.ctx.toolCallCategoriesBySession.get(sessionId);
      if (!callMap) {
        callMap = new Map<string, ToolCategory>();
        this.ctx.toolCallCategoriesBySession.set(sessionId, callMap);
      }
      if (callMap.size > 256) {
        const oldestKey = callMap.keys().next().value;
        if (oldestKey !== undefined) callMap.delete(oldestKey);
      }
      callMap.set(event.callId, toolCategory);

      let nameMap = this.toolCallNamesBySession.get(sessionId);
      if (!nameMap) {
        nameMap = new Map<string, string>();
        this.toolCallNamesBySession.set(sessionId, nameMap);
      }
      if (nameMap.size > 256) {
        const oldestNameKey = nameMap.keys().next().value;
        if (oldestNameKey !== undefined) nameMap.delete(oldestNameKey);
      }
      nameMap.set(event.callId, event.name);

      const isGenuineDelegate = !isSubagentTool && isGenuineDelegationToolName(event.name);
      const inputLinkage = isGenuineDelegate
        ? extractDelegationLinkageFromRaw(event.input, {
            allowTargetSessionId: true,
            excludeSessionId: sessionId,
          })
        : {};
      const rawDelegated = event.delegatedSessionId ?? inputLinkage.delegatedSessionId;
      const delegatedSessionId =
        isGenuineDelegate && rawDelegated && rawDelegated !== sessionId ? rawDelegated : undefined;
      const batchId = isGenuineDelegate ? (event.batchId ?? inputLinkage.batchId) : undefined;
      const {
        delegatedSessionId: _origDelegated,
        batchId: _origBatch,
        ...restStartEvent
      } = event;
      return {
        ...restStartEvent,
        name: redactSecrets(event.name),
        input: redactUnknownPayload(
          sanitizeMobileCuaToolInput(event.name, sanitizeDesktopCuaToolInput(event.name, event.input)),
        ),
        toolCategory,
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
        ...(isSubagentTool ? { isSubagentTool: true } : {}),
        ...(subagentId ? { subagentId } : {}),
        ...(event.subagentPromptPreview
          ? { subagentPromptPreview: redactSecrets(event.subagentPromptPreview) }
          : {}),
      };
    }

    if (event.type === "tool_end") {
      const callMap = this.ctx.toolCallCategoriesBySession.get(sessionId);
      const cachedCategory = callMap?.get(event.callId);
      callMap?.delete(event.callId);

      const nameMap = this.toolCallNamesBySession.get(sessionId);
      const cachedToolName = nameMap?.get(event.callId);
      nameMap?.delete(event.callId);

      const parsedSubagent = parseSubagentCallId(event.callId);
      const isSubagentTool = Boolean(event.isSubagentTool || parsedSubagent);
      const subagentId = event.subagentId ?? parsedSubagent?.subagentId;
      const isGenuineDelegateTool =
        !isSubagentTool &&
        (isGenuineDelegationToolName(cachedToolName) ||
          (!cachedToolName &&
            (event.toolCategory === "delegate" || cachedCategory === "delegate")));

      // NEVER extract `targetSessionId` from tool outputs (prevents `nous_schedule_wakeup` self-delegation!)
      // and NEVER extract delegation linkage from non-delegation tools unless the result explicitly carries
      // `toolCategory === "delegate"` or `delegatedSessionId` / `childSessionId`.
      const rawOutputLinkage = !isSubagentTool
        ? extractDelegationLinkageFromRaw(event.output, {
            allowTargetSessionId: false,
            excludeSessionId: sessionId,
          })
        : {};
      const allowOutputLinkage =
        !isSubagentTool &&
        (isGenuineDelegateTool ||
          Boolean(rawOutputLinkage.explicitDelegateCategory) ||
          (!cachedToolName && Boolean(rawOutputLinkage.delegatedSessionId || rawOutputLinkage.batchId)));
      const outputLinkage = allowOutputLinkage ? rawOutputLinkage : {};

      const rawDelegated =
        (isGenuineDelegateTool || allowOutputLinkage ? event.delegatedSessionId : undefined) ??
        outputLinkage.delegatedSessionId;
      const delegatedSessionId =
        rawDelegated && rawDelegated !== sessionId ? rawDelegated : undefined;
      const batchId =
        (isGenuineDelegateTool || allowOutputLinkage ? event.batchId : undefined) ??
        outputLinkage.batchId;
      const hasDelegationLinkage = Boolean(delegatedSessionId || batchId);
      const toolCategory: ToolCategory | undefined =
        event.toolCategory ?? cachedCategory ?? (hasDelegationLinkage ? "delegate" : undefined);
      const redactedOutput =
        typeof event.output === "string"
          ? this.redactToolOutputString(event.output)
          : JSON.stringify(redactUnknownPayload(stripInlineImageBlocks(event.output)));
      const {
        delegatedSessionId: _origEndDelegated,
        batchId: _origEndBatch,
        ...restEndEvent
      } = event;
      return {
        ...restEndEvent,
        output: redactedOutput,
        ...(toolCategory ? { toolCategory } : {}),
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
        ...(isSubagentTool ? { isSubagentTool: true } : {}),
        ...(subagentId ? { subagentId } : {}),
      };
    }

    if (event.type === "subagent_spawn") {
      return {
        ...event,
        ...(event.promptPreview ? { promptPreview: redactSecrets(event.promptPreview) } : {}),
        ...(event.prompt ? { prompt: redactSecrets(event.prompt) } : {}),
      };
    }

    if (event.type === "subagent_progress") {
      return {
        ...event,
        ...(event.currentAction ? { currentAction: redactSecrets(event.currentAction) } : {}),
        ...(event.thinkingPreview ? { thinkingPreview: redactSecrets(event.thinkingPreview) } : {}),
        ...(event.errorGroups
          ? {
              errorGroups: event.errorGroups.map((g) => ({
                ...g,
                key: redactSecrets(g.key),
                ...(g.sampleMessage ? { sampleMessage: redactSecrets(g.sampleMessage) } : {}),
              })),
            }
          : {}),
      };
    }

    if (event.type === "subagent_done") {
      return {
        ...event,
        ...(event.summaryPreview ? { summaryPreview: redactSecrets(event.summaryPreview) } : {}),
        ...(event.finalReport ? { finalReport: redactSecrets(event.finalReport) } : {}),
        ...(event.errorMessage ? { errorMessage: redactSecrets(event.errorMessage) } : {}),
        ...(event.errorGroups
          ? {
              errorGroups: event.errorGroups.map((g) => ({
                ...g,
                key: redactSecrets(g.key),
                ...(g.sampleMessage ? { sampleMessage: redactSecrets(g.sampleMessage) } : {}),
              })),
            }
          : {}),
      };
    }

    if (event.type === "subagent_thought" || event.type === "subagent_message") {
      return {
        ...event,
        text: redactSecrets(event.text),
      };
    }

    if (event.type === "acp_extension") {
      const { type: _t, ...payload } = event;
      const safe = sanitizeAcpExtensionForPersistence(
        {
          ...payload,
          ...(payload.data !== undefined ? { data: redactUnknownPayload(payload.data) } : {}),
        },
        { redactSecrets },
      );
      return {
        type: "acp_extension",
        ...safe,
      };
    }

    if (event.type === "collab_room_event") {
      return {
        type: "collab_room_event",
        roomId: event.roomId,
        event: redactUnknownPayload(event.event) as CollabRoomEvent,
      };
    }

    if (event.type === "done" || event.type === "error") {
      this.ctx.toolCallCategoriesBySession.delete(sessionId);
      this.toolCallNamesBySession.delete(sessionId);
    }
    if (event.type === "error") {
      const redactedMessage = redactSecrets(event.message);
      if (redactedMessage !== event.message) {
        return {
          ...event,
          message: redactedMessage,
        };
      }
    }
    return event;
  }

  public projectExternalCollabRoomEvent(
    sessionId: string,
    event: CollabRoomTurnEvent,
  ): { roomId: string; event: CollabRoomEvent } | null {
    try {
      const safeEvent = redactUnknownPayload(event.event) as CollabRoomEvent;
      return this.ctx.services.collabRooms.ingestExternalRoomEvent(sessionId, {
        version: 1,
        roomId: event.roomId,
        event: safeEvent,
      });
    } catch {
      return null;
    }
  }

  public computeWorkstreamBriefRefresh(
    sess: SessionRecord | null | undefined,
    explicitUpdate?: string,
    opts?: { isWarmFollowup?: boolean },
  ): { systemContextUpdate?: string; briefHash?: string } {
    const cleanExplicit = explicitUpdate?.trim() || undefined;
    if (!sess?.workstreamId) {
      return { systemContextUpdate: cleanExplicit };
    }
    const ws = this.ctx.orchestrator.getWorkstream(sess.workstreamId);
    if (!ws || ws.status !== "active") {
      return { systemContextUpdate: cleanExplicit };
    }
    const currentHash = sha256Utf8(ws.briefMd);
    const prevHash = this.ctx.sessionBriefHashes.get(sess.id);
    const isWarm = opts?.isWarmFollowup ?? sess.turnCount >= 1;
    if (isWarm && prevHash !== undefined && prevHash !== currentHash) {
      const briefBody =
        sess.contextMode === "minimal"
          ? extractMinimalBriefExcerpt(ws.briefMd, 600) || "_(empty)_"
          : ws.briefMd.trim() || "_(empty)_";
      const briefDelta = [
        `Workstream "${ws.title}" (${ws.id}) briefMd was updated since your previous turn:`,
        "",
        briefBody,
      ].join("\n");
      return {
        systemContextUpdate: cleanExplicit ? `${cleanExplicit}\n\n${briefDelta}` : briefDelta,
        briefHash: currentHash,
      };
    }
    return { systemContextUpdate: cleanExplicit, briefHash: currentHash };
  }

  public computeKnowledgeContextRefresh(
    sess: SessionRecord | null | undefined,
    knowledge: Pick<CompiledKnowledgeContext, "soulMd" | "invariantsMd" | "invariants">,
    explicitUpdate?: string,
    opts?: { isWarmFollowup?: boolean; turnCount?: number },
  ): {
    systemContextUpdate?: string;
    knowledgeHash?: string;
    refreshed: boolean;
    reminded: boolean;
  } {
    const cleanExplicit = explicitUpdate?.trim() || undefined;
    if (!sess) {
      return { systemContextUpdate: cleanExplicit, refreshed: false, reminded: false };
    }

    const knowledgeHash = sha256Utf8(`${knowledge.soulMd}\n---\n${knowledge.invariantsMd}`).slice(
      0,
      16,
    );
    const prevHash = this.ctx.sessionKnowledgeHashes.get(sess.id);
    const turnCount = opts?.turnCount ?? sess.turnCount;
    const isWarm = opts?.isWarmFollowup ?? turnCount >= 2;

    if (isWarm && prevHash !== undefined && prevHash !== knowledgeHash) {
      const knowledgeDelta = redactSecrets(
        [
          "## Updated Soul / Invariants",
          "The Bot's SOUL.md or INVARIANTS.md was updated since your previous turn:",
          "",
          "### L1 · Soul",
          knowledge.soulMd.trim(),
          "",
          "### L2 · Hard Invariants",
          knowledge.invariantsMd.trim(),
        ].join("\n"),
      );
      return {
        systemContextUpdate: cleanExplicit
          ? `${cleanExplicit}\n\n${knowledgeDelta}`
          : knowledgeDelta,
        knowledgeHash,
        refreshed: true,
        reminded: false,
      };
    }

    if (
      isWarm &&
      turnCount > 0 &&
      turnCount % 10 === 0 &&
      knowledge.invariants.length > 0
    ) {
      const header = "## L2 Hard Invariants Reminder\n";
      let reminder = header;
      let included = 0;
      for (const inv of knowledge.invariants) {
        const line = redactSecrets(
          `- [${inv.id}] (verified_at: ${inv.verifiedAt}) ${inv.rule.trim()}\n`,
        );
        if (Buffer.byteLength(reminder + line, "utf-8") <= MAX_INVARIANT_REMINDER_BYTES) {
          reminder += line;
          included += 1;
        } else {
          break;
        }
      }
      if (included === 0) {
        const first = knowledge.invariants[0]!;
        const fallbackLine = redactSecrets(
          `- [${first.id}] (verified_at: ${first.verifiedAt}) ${first.rule.trim()}`,
        );
        reminder = truncateToUtf8Bytes(`${header}${fallbackLine}`, MAX_INVARIANT_REMINDER_BYTES);
      }
      const compactReminder = reminder.trimEnd();
      return {
        systemContextUpdate: cleanExplicit
          ? `${cleanExplicit}\n\n${compactReminder}`
          : compactReminder,
        knowledgeHash,
        refreshed: false,
        reminded: true,
      };
    }

    return {
      systemContextUpdate: cleanExplicit,
      knowledgeHash,
      refreshed: false,
      reminded: false,
    };
  }

  public getBotSoftRolloverSteps(botId: string): number | null {
    const trimmed = botId.trim();
    if (!trimmed) return null;
    try {
      const bot = this.ctx.orchestrator.getBot(trimmed);
      return bot?.softRolloverSteps ?? null;
    } catch {
      return null;
    }
  }

  public setBotSoftRolloverSteps(botId: string, softRolloverSteps: number | null): number | null {
    const bot = this.ctx.orchestrator.getBotByNameOrId(botId);
    if (!bot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${botId}`);
    }
    const updated = this.ctx.orchestrator.updateBot(bot.id, { softRolloverSteps });
    if (!updated) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${botId}`);
    }
    return updated.softRolloverSteps ?? null;
  }

  public assessEffectiveRollover(
    sessionId: string,
  ): RolloverAssessment & { softRolloverSteps?: number } {
    const base = this.ctx.orchestrator.assessRollover(sessionId);
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess) return base;
    const customSoftSteps = this.getBotSoftRolloverSteps(sess.botId);
    if (customSoftSteps === null) return base;
    if (base.level === "ok" && sess.stepCount >= customSoftSteps) {
      return {
        level: "soft_warn",
        windowRatio: base.windowRatio,
        stepCount: sess.stepCount,
        reason: `Step count ${sess.stepCount} >= bot softRolloverSteps (${customSoftSteps})`,
        softRolloverSteps: customSoftSteps,
      };
    }
    return {
      ...base,
      softRolloverSteps: customSoftSteps,
    };
  }

  private evaluateBotSoftRolloverWarning(
    sess: SessionRecord | null | undefined,
    userPrompt: string,
    existingUpdate?: string,
  ): {
    systemContextUpdate?: string;
    warnEvent?: {
      sessionId: string;
      turnIndex: number;
      generation: number;
      payload: {
        windowRatio: number;
        stepCount: number;
        softRolloverSteps: number;
        reason: string;
      };
    };
  } {
    const cleanExisting = existingUpdate?.trim() || undefined;
    if (
      !sess ||
      sess.status === "closed" ||
      sess.rolledOverTo !== null ||
      sess.edgeKind === "sidechat" ||
      sess.edgeKind === "room_lane" ||
      this.ctx.orchestrator.isSessionBusy(sess.id) ||
      /^\/compact(?:\s|$)/i.test(userPrompt.trimStart())
    ) {
      return { systemContextUpdate: cleanExisting };
    }
    const customSoftSteps = this.getBotSoftRolloverSteps(sess.botId);
    if (customSoftSteps === null || sess.stepCount < customSoftSteps) {
      return { systemContextUpdate: cleanExisting };
    }
    let base: RolloverAssessment;
    try {
      base = this.ctx.orchestrator.assessRollover(sess.id);
    } catch {
      return { systemContextUpdate: cleanExisting };
    }
    // Only trigger early soft warning when core rollover has not already reached soft_warn / hard_rollover
    if (base.level !== "ok") {
      return { systemContextUpdate: cleanExisting };
    }
    const reason = `Step count ${sess.stepCount} >= bot softRolloverSteps (${customSoftSteps})`;
    const softWarnNotice = [
      "## Soft Rollover Warning",
      `Session step count (${sess.stepCount}) reached configured bot softRolloverSteps=${customSoftSteps}.`,
      "Refresh your continuity brief / workstream summary soon or run `/compact` to avoid context bloat.",
    ].join("\n");
    return {
      systemContextUpdate: cleanExisting
        ? `${cleanExisting}\n\n${softWarnNotice}`
        : softWarnNotice,
      warnEvent: {
        sessionId: sess.id,
        turnIndex: sess.turnCount,
        generation: sess.generation,
        payload: {
          windowRatio: base.windowRatio,
          stepCount: sess.stepCount,
          softRolloverSteps: customSoftSteps,
          reason,
        },
      },
    };
  }

  private emitSoftRolloverWarnEvent(warnEvent: {
    sessionId: string;
    turnIndex: number;
    generation: number;
    payload: {
      windowRatio: number;
      stepCount: number;
      softRolloverSteps: number;
      reason: string;
    };
  }): void {
    const now = Date.now();
    const eventId = `evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const info = this.ctx.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at, run_id, node_seq, subagent_id)
         VALUES (?, ?, ?, ?, 'rollover_warn', ?, NULL, ?, NULL, NULL, NULL)`,
      )
      .run(
        eventId,
        warnEvent.sessionId,
        warnEvent.turnIndex,
        warnEvent.generation,
        JSON.stringify(warnEvent.payload),
        now,
      );
    this.ctx.eventBus.emitDurable({
      seq: Number(info.lastInsertRowid),
      eventId,
      sessionId: warnEvent.sessionId,
      turnIndex: warnEvent.turnIndex,
      generation: warnEvent.generation,
      kind: "rollover_warn",
      payload: warnEvent.payload,
      createdAt: now,
    });
  }

  private shouldInjectPreRunContextPack(
    sess: SessionRecord | null | undefined,
    params: HubSubmitTurnParams,
  ): boolean {
    if (!sess || params.skipContextPack === true) return false;
    if (sess.turnCount !== 0) return false;
    if (sess.status === "closed" || sess.rolledOverTo !== null) return false;
    if (sess.edgeKind === "sidechat" || sess.edgeKind === "room_lane") return false;
    return (
      sess.edgeKind === "delegation" ||
      params.callerId.startsWith("delegate:") ||
      params.callerId.startsWith("delegate_batch:") ||
      params.callerId.startsWith("hub:recipe:")
    );
  }

  public submitTurnWithBriefRefresh(
    params: HubSubmitTurnParams,
  ): ReturnType<CoreOrchestrator["submitTurn"]> {
    const {
      skipContextPack: _skip,
      targetPaths: _targetPaths,
      effort: rawTurnEffort,
      fast: rawTurnFast,
      ...coreParams
    } = params;
    const turnEffort =
      rawTurnEffort !== undefined ? EffortLevelSchema.parse(rawTurnEffort) : undefined;
    const turnFast = typeof rawTurnFast === "boolean" ? rawTurnFast : undefined;
    const sess = this.ctx.orchestrator.getSession(coreParams.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, coreParams.systemContextUpdate);
    const softWarn = this.evaluateBotSoftRolloverWarning(
      sess,
      coreParams.userPrompt,
      refresh.systemContextUpdate,
    );
    const receipt = this.ctx.orchestrator.submitTurn({
      ...coreParams,
      ...(softWarn.systemContextUpdate
        ? { systemContextUpdate: softWarn.systemContextUpdate }
        : {}),
    });
    if (!receipt.deduplicated && (turnEffort !== undefined || turnFast !== undefined)) {
      recordPendingTurnRuntimeOverride(this.ctx, receipt.runId, {
        sessionId: receipt.sessionId,
        ...(turnEffort !== undefined ? { effort: turnEffort } : {}),
        ...(turnFast !== undefined ? { fast: turnFast } : {}),
      });
    }
    if (refresh.briefHash) {
      this.ctx.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
    }
    if (softWarn.warnEvent && !receipt.deduplicated && !receipt.rolledOverFrom) {
      try {
        this.emitSoftRolloverWarnEvent(softWarn.warnEvent);
      } catch {
        // Non-fatal soft rollover warning emission
      }
    }
    return receipt;
  }

  public async submitTurnWithBriefRefreshAsync(
    params: HubSubmitTurnParams,
  ): Promise<ReturnType<CoreOrchestrator["submitTurn"]>> {
    const {
      skipContextPack,
      targetPaths,
      effort: rawTurnEffort,
      fast: rawTurnFast,
      ...coreParams
    } = params;
    const turnEffort =
      rawTurnEffort !== undefined ? EffortLevelSchema.parse(rawTurnEffort) : undefined;
    const turnFast = typeof rawTurnFast === "boolean" ? rawTurnFast : undefined;
    const sess = this.ctx.orchestrator.getSession(coreParams.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, coreParams.systemContextUpdate);
    const softWarn = this.evaluateBotSoftRolloverWarning(
      sess,
      coreParams.userPrompt,
      refresh.systemContextUpdate,
    );

    let effectiveSystemPrompt = coreParams.systemPrompt;
    if (this.shouldInjectPreRunContextPack(sess, { ...coreParams, skipContextPack, targetPaths })) {
      try {
        const compilerOpts = {
          prompt: coreParams.userPrompt,
          targetPaths,
        };
        const pack = this.ctx.services.contextCompiler.needsLiveWorktreeRpc(sess!, compilerOpts)
          ? await this.ctx.services.contextCompiler.compilePreRunContextPack(sess!, compilerOpts)
          : this.ctx.services.contextCompiler.compilePreRunContextPackSync(sess!, compilerOpts);
        if (pack.xml) {
          if (effectiveSystemPrompt?.trim()) {
            effectiveSystemPrompt = `${effectiveSystemPrompt.trim()}\n\n${pack.xml}`;
          } else {
            const botTarget = this.ctx.services.knowledge.resolveSessionBotTarget(sess!.id);
            const compiledKnowledge = this.ctx.knowledge.compileTurnContext(botTarget);
            const workstreamSection = this.ctx.services.workstream.buildActiveWorkstreamContext(
              sess!,
            );
            const baseSystemPrompt = workstreamSection
              ? `${compiledKnowledge.systemPromptSection}\n\n${workstreamSection}`
              : compiledKnowledge.systemPromptSection;
            effectiveSystemPrompt = baseSystemPrompt
              ? `${baseSystemPrompt}\n\n${pack.xml}`
              : pack.xml;
          }
        }
      } catch {
        // Pre-run context compilation is strictly best-effort and must never block turn submission
      }
    }

    const receipt = await this.ctx.orchestrator.submitTurnAsync({
      ...coreParams,
      ...(effectiveSystemPrompt ? { systemPrompt: effectiveSystemPrompt } : {}),
      ...(softWarn.systemContextUpdate
        ? { systemContextUpdate: softWarn.systemContextUpdate }
        : {}),
    });
    if (!receipt.deduplicated && (turnEffort !== undefined || turnFast !== undefined)) {
      recordPendingTurnRuntimeOverride(this.ctx, receipt.runId, {
        sessionId: receipt.sessionId,
        ...(turnEffort !== undefined ? { effort: turnEffort } : {}),
        ...(turnFast !== undefined ? { fast: turnFast } : {}),
      });
    }
    if (refresh.briefHash) {
      this.ctx.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
    }
    if (softWarn.warnEvent && !receipt.deduplicated && !receipt.rolledOverFrom) {
      try {
        this.emitSoftRolloverWarnEvent(softWarn.warnEvent);
      } catch {
        // Non-fatal soft rollover warning emission
      }
    }
    return receipt;
  }

  public resolveTurnArtifacts(
    rawArtifacts: unknown[] | undefined,
    reqBaseUrl?: string,
    opts: { skipUnknown?: boolean } = {},
  ): ArtifactRef[] {
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
    const baseUrl =
      reqBaseUrl ??
      (this.ctx.getBoundPort() > 0 || this.ctx.configuredPublicBaseUrl
        ? this.ctx.getBaseUrl()
        : undefined);
    const resolved: ArtifactRef[] = [];

    for (const item of rawArtifacts) {
      let artifactId = "";
      let filename: string | undefined;
      let providedUrl: string | undefined;
      let rawObj: Record<string, unknown> | null = null;

      if (typeof item === "string") {
        artifactId = item.trim();
      } else if (item && typeof item === "object") {
        rawObj = item as Record<string, unknown>;
        artifactId = typeof rawObj.artifactId === "string" ? rawObj.artifactId.trim() : "";
        filename = typeof rawObj.filename === "string" ? rawObj.filename : undefined;
        providedUrl = typeof rawObj.downloadUrl === "string" ? rawObj.downloadUrl : undefined;
      }

      if (!artifactId) {
        if (opts.skipUnknown) continue;
        throw new GuardrailError(
          "INVALID_ARTIFACT",
          "Each artifact entry must include a non-empty artifactId",
        );
      }

      const stored = this.ctx.artifacts.getMeta(artifactId);
      if (stored) {
        const downloadUrl = baseUrl
          ? `${baseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(this.ctx.artifacts.signToken(stored.id))}`
          : providedUrl;
        resolved.push(
          ArtifactRefSchema.parse({
            artifactId: stored.id,
            mime: stored.mimeType,
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            ...(filename ? { filename } : {}),
            ...(downloadUrl ? { downloadUrl } : {}),
          }),
        );
        continue;
      }

      // Allow pre-validated external ArtifactRef objects even if not backed by local ArtifactStore
      if (rawObj) {
        const parsedExternal = ArtifactRefSchema.safeParse(rawObj);
        if (parsedExternal.success) {
          resolved.push(parsedExternal.data);
          continue;
        }
      }

      if (opts.skipUnknown) continue;
      throw new GuardrailError(
        "INVALID_ARTIFACT",
        `Unknown or incomplete artifact reference: ${artifactId}`,
      );
    }

    return resolved;
  }

  public cleanupDeletedSessionMemory(sessionId: string): void {
    this.ctx.sessionLastCwd.delete(sessionId);
    this.ctx.sessionBriefHashes.delete(sessionId);
    this.ctx.sessionKnowledgeHashes.delete(sessionId);
    this.ctx.injectedMemoryKeys.delete(sessionId);
    this.ctx.pendingPitfallHints.delete(sessionId);
    this.ctx.hintedPitfallKeysBySession.delete(sessionId);
    this.ctx.toolCallCategoriesBySession.delete(sessionId);
    this.toolCallNamesBySession.delete(sessionId);
    this.ctx.services.outboxAndEvents.clearLiveThinkingSnapshot(sessionId);
    this.ctx.services.failover.clearSessionFailoverState(sessionId);
    this.ctx.tools.clearSessionState(sessionId);
    this.ctx.services.browser.reclaimSessionBrowserLeases(sessionId);
    this.ctx.services.browser.cleanupSessionTakeoverRuntimeState(sessionId, {
      unpauseOnNode: false,
    });
    this.ctx.decisionResumeInFlight.delete(sessionId);
    clearSessionTurnRuntimeOverrides(this.ctx, sessionId);
  }

  public buildProviderModelCatalog(): ProviderCatalogEntry[] {
    const normalizeCatalogProviderId = (rawId: string): string => {
      const trimmed = rawId.trim();
      if (trimmed === "claude-code-acp") return "claude-acp";
      return trimmed;
    };

    const builtin: ProviderCatalogEntry[] = [
      {
        id: "codex-acp",
        label: "OpenAI Codex (ACP)",
        defaultModel: "gpt-5.4",
        models: [
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
          { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", contextWindowTokens: 272_000 },
          { id: "gpt-5-codex", label: "GPT-5 Codex", contextWindowTokens: 200_000 },
          { id: "o3", label: "o3", contextWindowTokens: 200_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "claude-acp",
        label: "Claude Code (ACP)",
        defaultModel: "claude-sonnet-4-6",
        models: [
          { id: "claude-opus-4-6", label: "Claude Opus 4.6", contextWindowTokens: 200_000 },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindowTokens: 200_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "agy-acp",
        label: "Antigravity (ACP)",
        defaultModel: "gemini-2.5-pro",
        models: [
          { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindowTokens: 1_000_000 },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "pi-acp",
        label: "Pi (ACP)",
        defaultModel: "default",
        models: [],
        availableOnNodes: [],
      },
    ];

    const byId = new Map<string, ProviderCatalogEntry>(
      builtin.map((p) => [p.id, { ...p, models: [...p.models], availableOnNodes: [] }]),
    );
    const replacedPlaceholderModels = new Set<string>();

    const ensureEntry = (rawProviderId: string): ProviderCatalogEntry => {
      const providerId = normalizeCatalogProviderId(rawProviderId);
      const existing = byId.get(providerId);
      if (existing) return existing;
      const created: ProviderCatalogEntry = {
        id: providerId,
        label: providerId,
        defaultModel: "default",
        models: [],
        availableOnNodes: [],
      };
      byId.set(providerId, created);
      return created;
    };

    const CANONICAL_EFFORT_ORDER: readonly EffortLevel[] = [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    const normalizeCatalogEfforts = (raw?: readonly string[] | null): EffortLevel[] => {
      if (!Array.isArray(raw) || raw.length === 0) return [];
      const seen = new Set<EffortLevel>();
      for (const item of raw) {
        const lower = String(item ?? "").trim().toLowerCase();
        const mapped = lower === "none" ? "off" : lower;
        const parsed = EffortLevelSchema.safeParse(mapped);
        if (parsed.success) seen.add(parsed.data);
      }
      return CANONICAL_EFFORT_ORDER.filter((lvl) => seen.has(lvl));
    };

    const mergeLiveModelOption = (
      entry: ProviderCatalogEntry,
      modelOpt: {
        id: string;
        label: string;
        contextWindowTokens?: number;
        supportedEfforts?: readonly string[];
        supportsEffort?: boolean;
      },
    ) => {
      const normalizedEfforts =
        modelOpt.supportedEfforts !== undefined
          ? normalizeCatalogEfforts(modelOpt.supportedEfforts)
          : undefined;
      const existingIdx = entry.models.findIndex((m) => m.id === modelOpt.id);
      if (existingIdx === -1) {
        entry.models.push({
          id: modelOpt.id,
          label: modelOpt.label,
          ...(modelOpt.contextWindowTokens !== undefined
            ? { contextWindowTokens: modelOpt.contextWindowTokens }
            : {}),
          ...(normalizedEfforts !== undefined ? { supportedEfforts: normalizedEfforts } : {}),
          ...(modelOpt.supportsEffort !== undefined
            ? { supportsEffort: modelOpt.supportsEffort }
            : normalizedEfforts !== undefined
              ? { supportsEffort: normalizedEfforts.length > 0 }
              : {}),
        });
      } else {
        const prev = entry.models[existingIdx]!;
        const nextSupportedEfforts =
          normalizedEfforts !== undefined ? normalizedEfforts : prev.supportedEfforts;
        const nextSupportsEffort =
          modelOpt.supportsEffort !== undefined
            ? modelOpt.supportsEffort
            : normalizedEfforts !== undefined
              ? normalizedEfforts.length > 0
              : prev.supportsEffort;
        entry.models[existingIdx] = {
          ...prev,
          ...(modelOpt.label ? { label: modelOpt.label } : {}),
          ...(prev.contextWindowTokens === undefined && modelOpt.contextWindowTokens !== undefined
            ? { contextWindowTokens: modelOpt.contextWindowTokens }
            : {}),
          ...(nextSupportedEfforts !== undefined ? { supportedEfforts: nextSupportedEfforts } : {}),
          ...(nextSupportsEffort !== undefined ? { supportsEffort: nextSupportsEffort } : {}),
        };
      }
    };

    const nodes = this.ctx.orchestrator.listNodes();
    const onlineNodeIds = new Set(nodes.filter((n) => n.status === "online").map((n) => n.id));

    for (const node of nodes) {
      for (const providerId of node.capabilities.acpProviders ?? []) {
        const entry = ensureEntry(providerId);
        if (!entry.availableOnNodes.includes(node.id)) {
          entry.availableOnNodes.push(node.id);
        }
      }
      if (node.status === "online" && node.capabilities.providerModels) {
        for (const [providerId, discoveredModels] of Object.entries(
          node.capabilities.providerModels,
        )) {
          const entry = ensureEntry(providerId);
          for (const modelOpt of discoveredModels) {
            mergeLiveModelOption(entry, modelOpt);
          }
          if (entry.defaultModel === "default" && entry.models.length > 0) {
            entry.defaultModel = entry.models[0]!.id;
          }
        }
      }
    }

    // Merge live ACP `configOptions` discovered models & efforts (e.g. from agy-acp / claude-acp / codex-acp / pi-acp)
    // replacing stale hardcoded fallback placeholders whenever live models are reported.
    const liveSnapshots = this.ctx.services.nativeCapabilities?.listLiveProviderSnapshots?.() ?? [];
    for (const item of liveSnapshots) {
      if (onlineNodeIds.size > 0 && !onlineNodeIds.has(item.nodeId)) continue;
      const entry = ensureEntry(item.provider);

      // Propagate provider-level live `availableEfforts` and `supportsEffort`
      const liveEfforts = normalizeCatalogEfforts(item.snapshot.availableEfforts);
      if (liveEfforts.length > 0) {
        const mergedEfforts = normalizeCatalogEfforts([
          ...(entry.availableEfforts ?? []),
          ...liveEfforts,
        ]);
        entry.availableEfforts = mergedEfforts;
        entry.supportsEffort = true;
      } else if (item.snapshot.supportsEffort === false && entry.supportsEffort !== true) {
        entry.supportsEffort = false;
      }

      const liveModels = item.snapshot.availableModels;
      if (!liveModels || liveModels.length === 0) continue;

      if (!replacedPlaceholderModels.has(entry.id)) {
        // Preserve any contextWindowTokens & per-model effort metadata known from node.capabilities.providerModels or builtin
        const knownMetaById = new Map<
          string,
          {
            contextWindowTokens?: number;
            supportedEfforts?: EffortLevel[];
            supportsEffort?: boolean;
          }
        >();
        for (const m of entry.models) {
          knownMetaById.set(m.id, {
            ...(m.contextWindowTokens !== undefined
              ? { contextWindowTokens: m.contextWindowTokens }
              : {}),
            ...(m.supportedEfforts !== undefined ? { supportedEfforts: m.supportedEfforts } : {}),
            ...(m.supportsEffort !== undefined ? { supportsEffort: m.supportsEffort } : {}),
          });
        }
        // Only replace hardcoded defaults (keep pi-acp's rich node.capabilities.providerModels intact)
        if (entry.id !== "pi-acp" || entry.models.length === 0) {
          entry.models = [];
          replacedPlaceholderModels.add(entry.id);
        }
        for (const lm of liveModels) {
          const prevMeta = knownMetaById.get(lm.id);
          const ctxWin = lm.contextWindowTokens ?? prevMeta?.contextWindowTokens;
          const supEfforts =
            lm.supportedEfforts !== undefined ? lm.supportedEfforts : prevMeta?.supportedEfforts;
          const supFlag =
            lm.supportsEffort !== undefined ? lm.supportsEffort : prevMeta?.supportsEffort;
          mergeLiveModelOption(entry, {
            id: lm.id,
            label: lm.label,
            ...(ctxWin !== undefined ? { contextWindowTokens: ctxWin } : {}),
            ...(supEfforts !== undefined ? { supportedEfforts: supEfforts } : {}),
            ...(supFlag !== undefined ? { supportsEffort: supFlag } : {}),
          });
        }
      } else {
        for (const lm of liveModels) {
          mergeLiveModelOption(entry, {
            id: lm.id,
            label: lm.label,
            ...(lm.contextWindowTokens !== undefined
              ? { contextWindowTokens: lm.contextWindowTokens }
              : {}),
            ...(lm.supportedEfforts !== undefined ? { supportedEfforts: lm.supportedEfforts } : {}),
            ...(lm.supportsEffort !== undefined ? { supportsEffort: lm.supportsEffort } : {}),
          });
        }
      }
      if (
        entry.models.length > 0 &&
        (entry.defaultModel === "default" || !entry.models.some((m) => m.id === entry.defaultModel))
      ) {
        entry.defaultModel = entry.models[0]!.id;
      }
    }

    for (const bot of this.ctx.orchestrator.listBots()) {
      const entry = ensureEntry(bot.defaultProvider);
      if (bot.defaultModel && !entry.models.some((m) => m.id === bot.defaultModel)) {
        entry.models.unshift({ id: bot.defaultModel, label: bot.defaultModel });
      }
      if (entry.defaultModel === "default" && bot.defaultModel) {
        entry.defaultModel = bot.defaultModel;
      }
    }

    for (const sess of this.ctx.orchestrator.listSessions()) {
      const entry = ensureEntry(sess.provider);
      if (sess.model && !entry.models.some((m) => m.id === sess.model)) {
        entry.models.push({ id: sess.model, label: sess.model });
      }
    }

    return [...byId.values()].sort(
      (a, b) => b.availableOnNodes.length - a.availableOnNodes.length || a.id.localeCompare(b.id),
    );
  }

  /**
   * Clamps an incoming effort level against the Hub's live discovered effort choices for the
   * target `(nodeId, provider, model)`. Preserves the incoming effort untouched when the model
   * has `supportsEffort: false` (`supportedEfforts: []`) or when no live effort data is known yet.
   */
  public clampEffortForModel(params: {
    nodeId?: string | null;
    provider: string;
    model: string;
    effort: EffortLevel;
  }): EffortLevel {
    const normProv = (id: string) => {
      const t = id.trim();
      return t === "claude-code-acp" ? "claude-acp" : t;
    };
    const CANONICAL_ORDER: readonly EffortLevel[] = [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    const normalizeList = (raw?: readonly string[] | null): EffortLevel[] => {
      if (!Array.isArray(raw) || raw.length === 0) return [];
      const seen = new Set<EffortLevel>();
      for (const item of raw) {
        const lower = String(item ?? "").trim().toLowerCase();
        const mapped = lower === "none" ? "off" : lower;
        const parsed = EffortLevelSchema.safeParse(mapped);
        if (parsed.success) seen.add(parsed.data);
      }
      return CANONICAL_ORDER.filter((lvl) => seen.has(lvl));
    };

    const targetProv = normProv(params.provider);
    const targetModel = params.model.trim();
    const targetNodeId = params.nodeId?.trim() || null;

    // 1. Prefer live snapshot scoped to the exact `(nodeId, provider)` when available
    const liveSnapshots = this.ctx.services.nativeCapabilities?.listLiveProviderSnapshots?.() ?? [];
    const nodeSnap = targetNodeId
      ? liveSnapshots.find(
          (item) => item.nodeId === targetNodeId && normProv(item.provider) === targetProv,
        )?.snapshot
      : undefined;
    if (nodeSnap) {
      const snapModel = nodeSnap.availableModels?.find((m) => m.id === targetModel);
      if (snapModel) {
        if (
          snapModel.supportsEffort === false ||
          (Array.isArray(snapModel.supportedEfforts) && snapModel.supportedEfforts.length === 0)
        ) {
          return params.effort;
        }
        const modelEfforts = normalizeList(snapModel.supportedEfforts);
        if (modelEfforts.length > 0) {
          return reconcileEffortAgainstChoices(params.effort, modelEfforts);
        }
      }
      if (nodeSnap.supportsEffort === false) {
        return params.effort;
      }
      const provEfforts = normalizeList(nodeSnap.availableEfforts);
      if (provEfforts.length > 0) {
        return reconcileEffortAgainstChoices(params.effort, provEfforts);
      }
    }

    // 2. Fallback to aggregated Hub catalog (covers node.capabilities.providerModels metadata)
    const catalog = this.buildProviderModelCatalog();
    const entry = catalog.find(
      (p) =>
        normProv(p.id) === targetProv &&
        (!targetNodeId ||
          p.availableOnNodes.length === 0 ||
          p.availableOnNodes.includes(targetNodeId)),
    );
    if (!entry) return params.effort;

    const modelEntry = entry.models.find((m) => m.id === targetModel);
    if (modelEntry) {
      if (
        modelEntry.supportsEffort === false ||
        (Array.isArray(modelEntry.supportedEfforts) && modelEntry.supportedEfforts.length === 0)
      ) {
        return params.effort;
      }
      if (modelEntry.supportedEfforts && modelEntry.supportedEfforts.length > 0) {
        return reconcileEffortAgainstChoices(params.effort, modelEntry.supportedEfforts);
      }
    }
    if (entry.supportsEffort === false) {
      return params.effort;
    }
    if (entry.availableEfforts && entry.availableEfforts.length > 0) {
      return reconcileEffortAgainstChoices(params.effort, entry.availableEfforts);
    }
    return params.effort;
  }
}
