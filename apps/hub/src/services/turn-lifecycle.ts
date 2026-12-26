import {
  CoreOrchestrator,
  GuardrailError,
  redactContinuitySecrets,
  sanitizeAcpExtensionForPersistence,
  type SessionRecord,
} from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  ArtifactRefSchema,
  classifyToolCategory,
  type ArtifactRef,
  type CanonicalTurnEvent,
  type McpServerConfig,
  type ProviderCatalogEntry,
  type RolloverChainResponse,
  type TaskTraceResponse,
  type ToolCategory,
} from "@nous/protocol";
import type { HubContext, TurnLifecycleServiceFacade } from "../context.js";
import { sanitizeDesktopCuaToolInput } from "../desktop-cua-helpers.js";
import {
  extractDelegationLinkageFromRaw,
  extractMinimalBriefExcerpt,
  sha256Utf8,
} from "../utils/http-helpers.js";

export class TurnLifecycleService implements TurnLifecycleServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  /**
   * Builds the session-scoped MCP-over-ACP HTTP server config pointing back to this Hub.
   * Grants access ONLY to this session's controlled MCP endpoint — zero IM/GitHub secrets leave Hub.
   */
  public buildSessionMcpConfig(sessionId: string): McpServerConfig {
    const token = this.ctx.tools.signSessionToken(sessionId);
    return {
      type: "http",
      name: "nous-hub",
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
    const safeSession = this.redactSessionContinuityBrief(session);
    const live = this.ctx.orchestrator.getLiveStepUsage(safeSession.id);
    if (!live) return safeSession;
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
      totalInputTokens: safeSession.totalInputTokens + live.inputTokens,
      totalCachedTokens: safeSession.totalCachedTokens + live.cachedTokens,
      totalOutputTokens: safeSession.totalOutputTokens + live.outputTokens,
      lastTurnInputTokens: live.inputTokens > 0 ? live.inputTokens : safeSession.lastTurnInputTokens,
      lastTurnContextTokens:
        live.currentContextTokens > 0 ? live.currentContextTokens : safeSession.lastTurnContextTokens,
      peakContextTokens: mergedPeak,
    };
  }

  public redactToolOutputString(raw: string): string {
    const textRedacted = redactSecrets(raw);
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      /"(?:set-)?cookie"|"(?:proxy-)?authorization"|"x-(?:api-key|auth-token)"/i.test(textRedacted)
    ) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return JSON.stringify(redactUnknownPayload(parsed));
      } catch {
        // Fall through to text-level redaction if malformed JSON
      }
    }
    return textRedacted;
  }

  public enrichIncomingTurnEvent(
    sessionId: string,
    event: CanonicalTurnEvent,
  ): CanonicalTurnEvent {
    if (event.type === "tool_start") {
      const toolCategory: ToolCategory = event.toolCategory ?? classifyToolCategory(event.name);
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

      const inputLinkage =
        toolCategory === "delegate" ? extractDelegationLinkageFromRaw(event.input) : {};
      const delegatedSessionId = event.delegatedSessionId ?? inputLinkage.delegatedSessionId;
      const batchId = event.batchId ?? inputLinkage.batchId;
      return {
        ...event,
        name: redactSecrets(event.name),
        input: redactUnknownPayload(sanitizeDesktopCuaToolInput(event.name, event.input)),
        toolCategory,
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
      };
    }

    if (event.type === "tool_end") {
      const callMap = this.ctx.toolCallCategoriesBySession.get(sessionId);
      const cachedCategory = callMap?.get(event.callId);
      callMap?.delete(event.callId);

      const outputLinkage = extractDelegationLinkageFromRaw(event.output);
      const hasDelegationLinkage = Boolean(
        event.delegatedSessionId ||
          event.batchId ||
          outputLinkage.delegatedSessionId ||
          outputLinkage.batchId,
      );
      const toolCategory: ToolCategory | undefined =
        event.toolCategory ?? cachedCategory ?? (hasDelegationLinkage ? "delegate" : undefined);
      const delegatedSessionId = event.delegatedSessionId ?? outputLinkage.delegatedSessionId;
      const batchId = event.batchId ?? outputLinkage.batchId;
      const redactedOutput =
        typeof event.output === "string"
          ? this.redactToolOutputString(event.output)
          : JSON.stringify(redactUnknownPayload(event.output));
      return {
        ...event,
        output: redactedOutput,
        ...(toolCategory ? { toolCategory } : {}),
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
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

    if (event.type === "done" || event.type === "error") {
      this.ctx.toolCallCategoriesBySession.delete(sessionId);
    }
    return event;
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

  public submitTurnWithBriefRefresh(
    params: Parameters<CoreOrchestrator["submitTurn"]>[0],
  ): ReturnType<CoreOrchestrator["submitTurn"]> {
    const sess = this.ctx.orchestrator.getSession(params.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, params.systemContextUpdate);
    const receipt = this.ctx.orchestrator.submitTurn({
      ...params,
      ...(refresh.systemContextUpdate ? { systemContextUpdate: refresh.systemContextUpdate } : {}),
    });
    if (refresh.briefHash) {
      this.ctx.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
    }
    return receipt;
  }

  public async submitTurnWithBriefRefreshAsync(
    params: Parameters<CoreOrchestrator["submitTurn"]>[0],
  ): Promise<ReturnType<CoreOrchestrator["submitTurn"]>> {
    const sess = this.ctx.orchestrator.getSession(params.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, params.systemContextUpdate);
    const receipt = await this.ctx.orchestrator.submitTurnAsync({
      ...params,
      ...(refresh.systemContextUpdate ? { systemContextUpdate: refresh.systemContextUpdate } : {}),
    });
    if (refresh.briefHash) {
      this.ctx.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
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
        const downloadUrl =
          providedUrl ??
          (baseUrl
            ? `${baseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(this.ctx.artifacts.signToken(stored.id))}`
            : undefined);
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
    this.ctx.toolCallCategoriesBySession.delete(sessionId);
    this.ctx.services.failover.clearSessionFailoverState(sessionId);
    this.ctx.tools.clearSessionState(sessionId);
    this.ctx.services.browser.reclaimSessionBrowserLeases(sessionId);
    this.ctx.services.browser.cleanupSessionTakeoverRuntimeState(sessionId, {
      unpauseOnNode: false,
    });
    this.ctx.decisionResumeInFlight.delete(sessionId);
  }

  public buildProviderModelCatalog(): ProviderCatalogEntry[] {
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
        id: "claude-code-acp",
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
        id: "gemini-cli",
        label: "Gemini CLI (ACP)",
        defaultModel: "gemini-2.5-pro",
        models: [
          { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindowTokens: 1_000_000 },
          { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindowTokens: 1_000_000 },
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
        id: "opencode",
        label: "OpenCode (ACP)",
        defaultModel: "claude-sonnet-4-6",
        models: [
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
        ],
        availableOnNodes: [],
      },
    ];

    const byId = new Map<string, ProviderCatalogEntry>(
      builtin.map((p) => [p.id, { ...p, models: [...p.models], availableOnNodes: [] }]),
    );

    const ensureEntry = (providerId: string): ProviderCatalogEntry => {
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

    for (const node of this.ctx.orchestrator.listNodes()) {
      for (const providerId of node.capabilities.acpProviders ?? []) {
        const entry = ensureEntry(providerId);
        if (!entry.availableOnNodes.includes(node.id)) {
          entry.availableOnNodes.push(node.id);
        }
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
}
