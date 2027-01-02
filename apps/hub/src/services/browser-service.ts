import { createHash } from "node:crypto";
import { ChannelGateway, sanitizeTakeoverUrl } from "@nous/channel-sdk";
import { GuardrailError, type NodeRecord } from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  BROWSER_DOWNLOAD_TRANSFER_CHUNK_BYTES,
  detectBrowserChallenge,
  sanitizeBrowserDownloadFilename,
} from "@nous/node-runtimes";
import {
  BrowserActionParamsSchema,
  BrowserDownloadReadChunkResultSchema,
  BrowserEscalateModeParamsSchema,
  BrowserEscalateModeResultSchema,
  BrowserFocusWindowParamsSchema,
  BrowserFocusWindowResultSchema,
  BrowserLeaseRequestSchema,
  BrowserListTabsParamsSchema,
  BrowserSsoHealthSchema,
  BrowserSsoProbeParamsSchema,
  DesktopCuaScreenshotResultSchema,
  type ArtifactRef,
  type BrowserDownloadResult,
  type BrowserEscalateModeParams,
  type BrowserEscalateModeResult,
  type BrowserFocusWindowParams,
  type BrowserFocusWindowResult,
  type BrowserListTabsResult,
  type BrowserSsoHealth,
  type BrowserSsoStatus,
  type BrowserTabLease,
  type BrowserTakeoverRecord,
  type NodeCapabilities,
} from "@nous/protocol";
import {
  buildTakeoverDeepLinkUrl,
  buildTakeoverResumePrompt,
  DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_MAX_TTL_MS,
  DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_POLL_MS,
  type EnrichedBrowserTakeover,
  type InteractiveProfileLock,
} from "../browser-takeover-helpers.js";
import type { BrowserServiceFacade, HubContext } from "../context.js";
import { MCP_INLINE_IMAGE_MAX_BYTES } from "../controlled-tools.js";
import {
  DESKTOP_CUA_MAX_SCREENSHOT_BYTES,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  type DesktopCuaMaterializedScreenshot,
} from "../desktop-cua-helpers.js";
import {
  BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
  STALE_BROWSER_LEASE_RE,
  unwrapAcquiredBrowserLease,
} from "../utils/browser-lease-registry.js";
import { extractBindingChannelMeta } from "../utils/http-helpers.js";

const AUTO_CLEAR_CHALLENGE_URL_RE =
  /__cf_chl_|challenges\.cloudflare\.com|cdn-cgi\/challenge-platform|captcha-delivery\.com|\/captcha(?:[/?#]|$)/i;

const AUTO_CLEAR_CHALLENGE_TITLE_RE =
  /just a moment|attention required|verify you are human|access denied|checking your browser|one more step|human verification|security check|bot verification|人机验证|安全验证/i;

interface AutoClearPollerEntry {
  takeoverId: string;
  nodeId: string;
  profileId: string;
  leaseId?: string;
  initialHintUrl?: string;
  initialChallengeUrl?: string;
  initialChallengeTitle?: string;
  startedAt: number;
  deadlineAt: number;
  timer: NodeJS.Timeout | null;
  inFlight: boolean;
  stopped: boolean;
}

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    const pathname =
      parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
        ? parsed.pathname.slice(0, -1)
        : parsed.pathname;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export interface BrowserServiceOptions {
  autoClearPollIntervalMs?: number;
  autoClearMaxTtlMs?: number;
}

export class BrowserService implements BrowserServiceFacade {
  private readonly autoClearPollIntervalMs: number;
  private readonly autoClearMaxTtlMs: number;
  private readonly autoClearPollers = new Map<string, AutoClearPollerEntry>();

  constructor(
    private readonly ctx: HubContext,
    opts?: BrowserServiceOptions,
  ) {
    this.autoClearPollIntervalMs = Math.max(
      20,
      Math.trunc(opts?.autoClearPollIntervalMs ?? DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_POLL_MS),
    );
    this.autoClearMaxTtlMs = Math.max(
      100,
      Math.trunc(opts?.autoClearMaxTtlMs ?? DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_MAX_TTL_MS),
    );
  }

  public getActiveInteractiveProfileLock(
    nodeId: string,
    profileId: string,
    now = Date.now(),
  ): InteractiveProfileLock | undefined {
    const key = `${nodeId}::${profileId}`;
    const lock = this.ctx.interactiveProfileLocks.get(key);
    if (!lock) return undefined;
    if (now - lock.lastActiveAt > this.ctx.interactiveProfileLockTtlMs) {
      this.ctx.interactiveProfileLocks.delete(key);
      return undefined;
    }
    return lock;
  }

  public acquireInteractiveProfileLock(
    params: Omit<InteractiveProfileLock, "lastActiveAt"> & { now?: number },
  ): InteractiveProfileLock {
    const key = `${params.nodeId}::${params.profileId}`;
    const resolvedSessionId =
      params.sessionId ??
      (params.takeoverId
        ? this.ctx.orchestrator.getBrowserTakeover(params.takeoverId)?.sessionId
        : undefined) ??
      (params.leaseId ? this.ctx.browserLeases.get(params.leaseId)?.sessionId : undefined);
    const lock: InteractiveProfileLock = {
      viewerId: params.viewerId,
      nodeId: params.nodeId,
      profileId: params.profileId,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(params.takeoverId ? { takeoverId: params.takeoverId } : {}),
      ...(params.leaseId ? { leaseId: params.leaseId } : {}),
      ...(params.tabLabel ? { tabLabel: params.tabLabel } : {}),
      lastActiveAt: params.now ?? Date.now(),
    };
    this.ctx.interactiveProfileLocks.set(key, lock);
    return lock;
  }

  public releaseInteractiveProfileLockByViewer(
    viewerId: string,
    nodeId: string,
    profileId: string,
  ): void {
    const key = `${nodeId}::${profileId}`;
    const lock = this.ctx.interactiveProfileLocks.get(key);
    if (!lock || lock.viewerId !== viewerId) return;

    // Transfer lock smoothly if another connected viewer on this profile is still in interactive mode
    const other = this.ctx.browserStream.findOtherInteractiveViewer(viewerId, nodeId, profileId);
    if (other) {
      this.acquireInteractiveProfileLock({
        viewerId: other.viewerId,
        nodeId: other.nodeId,
        profileId: other.profileId,
        ...(other.leaseId ? { leaseId: other.leaseId } : {}),
        ...(other.takeoverId ? { takeoverId: other.takeoverId } : {}),
      });
      return;
    }
    this.ctx.interactiveProfileLocks.delete(key);
  }

  public releaseInteractiveProfileLockForTakeover(
    takeover: Pick<BrowserTakeoverRecord, "id" | "nodeId" | "profileId" | "leaseId">,
  ): void {
    const key = `${takeover.nodeId}::${takeover.profileId}`;
    const lock = this.ctx.interactiveProfileLocks.get(key);
    if (
      lock &&
      (!lock.takeoverId ||
        lock.takeoverId === takeover.id ||
        (takeover.leaseId && lock.leaseId === takeover.leaseId))
    ) {
      this.ctx.interactiveProfileLocks.delete(key);
    }

    // Downgrade any connected viewer bound to this resolved takeover back to spectate mode
    this.ctx.browserStream.downgradeViewersForTakeover(takeover);
  }

  public clearInteractiveProfileLocksForNode(nodeId: string): void {
    for (const [key, lock] of [...this.ctx.interactiveProfileLocks.entries()]) {
      if (lock.nodeId === nodeId) {
        this.ctx.interactiveProfileLocks.delete(key);
      }
    }
  }

  public sweepStaleInteractiveProfileLocks(now = Date.now()): number {
    let released = 0;
    for (const [key, lock] of [...this.ctx.interactiveProfileLocks.entries()]) {
      if (now - lock.lastActiveAt > this.ctx.interactiveProfileLockTtlMs) {
        this.ctx.interactiveProfileLocks.delete(key);
        released += 1;
      }
    }
    return released;
  }

  public isInteractiveLockedByOther(nodeId: string, profileId: string, viewerId: string): boolean {
    const lock = this.getActiveInteractiveProfileLock(nodeId, profileId);
    return Boolean(lock && lock.viewerId !== viewerId);
  }

  public countFrozenSiblingBots(nodeId: string, profileId: string): number {
    const sessions = new Set<string>();
    for (const lease of this.ctx.browserLeases.listByNode(nodeId)) {
      if (lease.profileId !== profileId) continue;
      if (lease.source !== "mcp") continue;
      if (this.ctx.pausedLeases.has(lease.leaseId)) continue;
      sessions.add(lease.sessionId);
    }
    return sessions.size;
  }

  public hydratePausedLeasesFromOpenTakeovers(): void {
    for (const takeover of this.ctx.orchestrator.listPendingBrowserTakeovers()) {
      if (!takeover.leaseId) continue;
      this.ctx.pausedLeases.set(takeover.leaseId, {
        takeoverId: takeover.id,
        sessionId: takeover.sessionId,
        nodeId: takeover.nodeId,
        profileId: takeover.profileId,
        pausedAt: takeover.createdAt,
      });
    }
  }

  public unpauseLease(
    leaseId: string | null | undefined,
    takeoverId?: string,
    opts: { notifyNode?: boolean } = {},
  ): boolean {
    if (!leaseId) return false;
    const existing = this.ctx.pausedLeases.get(leaseId);
    if (existing && takeoverId && existing.takeoverId !== takeoverId) {
      return false;
    }
    const deleted = this.ctx.pausedLeases.delete(leaseId);
    const targetNodeId = existing?.nodeId ?? this.ctx.browserLeases.get(leaseId)?.nodeId;
    if (opts.notifyNode !== false && targetNodeId && this.ctx.nodeBridge.isNodeConnected(targetNodeId)) {
      void this.ctx.nodeBridge
        .callNodeRpc(
          targetNodeId,
          "browser.resume_lease",
          {
            leaseId,
            ...(takeoverId ? { takeoverId } : {}),
          },
          { priority: "control", timeoutMs: 10_000 },
        )
        .catch(() => undefined);
    }
    return deleted;
  }

  public cleanupSessionTakeoverRuntimeState(
    sessionId: string,
    opts: { unpauseOnNode?: boolean } = {},
  ): boolean {
    const remainingOpenIds = new Set(
      this.ctx.orchestrator.listPendingBrowserTakeovers({ sessionId }).map((t) => t.id),
    );
    let changed = false;

    for (const [leaseId, entry] of [...this.ctx.pausedLeases.entries()]) {
      if (entry.sessionId !== sessionId) continue;
      if (remainingOpenIds.has(entry.takeoverId)) continue;
      this.ctx.pausedLeases.delete(leaseId);
      changed = true;
      if (opts.unpauseOnNode !== false && this.ctx.nodeBridge.isNodeConnected(entry.nodeId)) {
        void this.ctx.nodeBridge
          .callNodeRpc(
            entry.nodeId,
            "browser.resume_lease",
            { leaseId, takeoverId: entry.takeoverId },
            { priority: "control", timeoutMs: 10_000 },
          )
          .catch(() => undefined);
      }
    }

    for (const [key, lock] of [...this.ctx.interactiveProfileLocks.entries()]) {
      if (lock.sessionId !== sessionId) continue;
      if (lock.takeoverId && remainingOpenIds.has(lock.takeoverId)) continue;
      this.ctx.interactiveProfileLocks.delete(key);
      changed = true;
    }

    for (const [takeoverId, entry] of [...this.autoClearPollers.entries()]) {
      const tk = this.ctx.orchestrator.getBrowserTakeover(takeoverId);
      if (tk && tk.sessionId === sessionId && !remainingOpenIds.has(takeoverId)) {
        this.stopTakeoverAutoClearPoller(entry.takeoverId);
        changed = true;
      }
    }

    return changed;
  }

  public signTakeoverScreenshotUrl(artifactId?: string | null): string | undefined {
    const id = typeof artifactId === "string" ? artifactId.trim() : "";
    if (!id) return undefined;
    const token = this.ctx.artifacts.signToken(id);
    return `/api/v1/artifacts/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`;
  }

  public enrichTakeoverEventPayload(rawPayload: unknown): unknown {
    if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
      return rawPayload;
    }
    const payload = rawPayload as Record<string, unknown>;
    const artifactId =
      typeof payload.screenshotArtifactId === "string" ? payload.screenshotArtifactId.trim() : "";
    const screenshotUrl = this.signTakeoverScreenshotUrl(artifactId);
    if (!screenshotUrl) {
      return rawPayload;
    }
    return {
      ...payload,
      screenshotUrl,
    };
  }

  public enrichBrowserTakeover(rec: BrowserTakeoverRecord): EnrichedBrowserTakeover {
    const bot = rec.botId ? this.ctx.orchestrator.getBot(rec.botId) : null;
    const sess = this.ctx.orchestrator.getSession(rec.sessionId);
    const parentSess = sess?.parentSessionId
      ? this.ctx.orchestrator.getSession(sess.parentSessionId)
      : null;
    const parentBot = parentSess?.botId ? this.ctx.orchestrator.getBot(parentSess.botId) : null;
    const node = this.ctx.orchestrator.getNode(rec.nodeId);
    const screenshotUrl = this.signTakeoverScreenshotUrl(rec.screenshotArtifactId);
    return {
      ...rec,
      ...(bot?.name ? { botName: bot.name } : {}),
      ...(sess?.title ? { sessionTitle: sess.title } : {}),
      ...(node?.name ? { nodeName: node.name } : {}),
      ...(screenshotUrl ? { screenshotUrl } : {}),
      ...(sess ? { parentSessionId: sess.parentSessionId } : {}),
      ...(sess?.rootSessionId ? { rootSessionId: sess.rootSessionId } : {}),
      ...(sess ? { workstreamId: sess.workstreamId } : {}),
      ...(parentBot?.name ? { delegatedFromBotName: parentBot.name } : {}),
    };
  }

  public broadcastBrowserTakeoversUpdated(
    action: string,
    takeover?: BrowserTakeoverRecord,
    extra?: Record<string, unknown>,
  ): void {
    const enriched = takeover ? this.enrichBrowserTakeover(takeover) : undefined;
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "browser_takeovers_updated",
        ...(enriched ? { sessionId: enriched.sessionId } : {}),
        payload: {
          action,
          ...(enriched
            ? {
                takeover: enriched,
                takeoverId: enriched.id,
                sessionId: enriched.sessionId,
                nodeId: enriched.nodeId,
                profileId: enriched.profileId,
                status: enriched.status,
              }
            : {}),
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  public applyNodeCapabilitiesUpdate(
    nodeId: string,
    capabilities: NodeCapabilities,
    timestamp?: number,
  ): NodeRecord | null {
    const existing = this.ctx.orchestrator.getNode(nodeId);
    if (!existing) return null;
    const updated = this.ctx.orchestrator.upsertNode({
      id: existing.id,
      name: existing.name,
      platform: existing.platform,
      arch: existing.arch,
      publicKey: existing.publicKey,
      capabilities,
      allowedRoots: existing.allowedRoots,
      readOnlyRoots: existing.readOnlyRoots,
      status: this.ctx.nodeBridge.isNodeConnected(nodeId) ? "online" : existing.status,
      cpuLoadPct: existing.cpuLoadPct,
      memoryUsedMb: existing.memoryUsedMb,
      memoryTotalMb: existing.memoryTotalMb,
      agentVersion: existing.agentVersion,
    });
    const ts = timestamp ?? Date.now();
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "nodes_updated",
        payload: {
          nodeId,
          capabilities: updated.capabilities,
          timestamp: ts,
        },
        createdAt: Date.now(),
      },
    });
    return updated;
  }

  public persistSsoProbeMeta(
    nodeId: string,
    profileId: string,
    rawResult: unknown,
    opts?: { checkUrl?: string; loginUrlPattern?: string },
  ): BrowserSsoHealth | null {
    const candidate =
      rawResult && typeof rawResult === "object" && !Array.isArray(rawResult) && "health" in rawResult
        ? (rawResult as { health?: unknown }).health
        : rawResult;
    const parsed = BrowserSsoHealthSchema.safeParse(candidate);
    if (!parsed.success) return null;
    const health = parsed.data;
    try {
      this.ctx.orchestrator.upsertBrowserProfileMeta(nodeId, profileId, {
        ...(opts?.checkUrl ? { checkUrl: opts.checkUrl } : {}),
        ...(opts?.loginUrlPattern ? { loginUrlPattern: opts.loginUrlPattern } : {}),
        lastSsoStatus: health.status,
        lastSsoUrl: health.currentUrl
          ? (sanitizeTakeoverUrl(health.currentUrl) ?? redactSecrets(health.currentUrl))
          : null,
        lastSsoDetail: health.detail ? redactSecrets(health.detail).slice(0, 2000) : null,
        lastCheckedAt: health.checkedAt,
      });
    } catch {
      // Best-effort metadata persistence; never fail probe RPC response
    }
    return health;
  }

  public pushBrowserTakeoverCardToBoundChannels(takeover: BrowserTakeoverRecord): void {
    const sess = this.ctx.orchestrator.getSession(takeover.sessionId);
    const botName = takeover.botId ? this.ctx.orchestrator.getBot(takeover.botId)?.name : undefined;
    const takeoverUrl = buildTakeoverDeepLinkUrl(this.ctx.getBaseUrl(), takeover);

    let targetSessionId = takeover.sessionId;
    let generation = sess?.generation ?? takeover.requestedGeneration;
    let bindings = this.ctx.orchestrator.listChannelBindingsBySession(takeover.sessionId);
    let isSubagentPassthrough = false;

    // Subagent takeover passthrough: when a delegated browser subagent has no direct IM channel
    // bindings, walk up `parentSessionId` (with cycle guard + max depth 8, falling back to
    // `rootSessionId`) to deliver the takeover card to the nearest bound ancestor channel.
    if (bindings.length === 0 && sess) {
      const MAX_ANCESTOR_DEPTH = 8;
      const visited = new Set<string>([takeover.sessionId]);
      let cursorParentId = sess.parentSessionId;
      let depth = 0;

      while (cursorParentId && depth < MAX_ANCESTOR_DEPTH) {
        if (visited.has(cursorParentId)) break;
        visited.add(cursorParentId);
        depth += 1;
        const ancestor = this.ctx.orchestrator.getSession(cursorParentId);
        if (!ancestor) break;
        const ancestorBindings = this.ctx.orchestrator.listChannelBindingsBySession(ancestor.id);
        if (ancestorBindings.length > 0) {
          bindings = ancestorBindings;
          targetSessionId = ancestor.id;
          generation = ancestor.generation;
          isSubagentPassthrough = true;
          break;
        }
        cursorParentId = ancestor.parentSessionId;
      }

      if (bindings.length === 0 && sess.rootSessionId && !visited.has(sess.rootSessionId)) {
        visited.add(sess.rootSessionId);
        const rootSess = this.ctx.orchestrator.getSession(sess.rootSessionId);
        if (rootSess) {
          const rootBindings = this.ctx.orchestrator.listChannelBindingsBySession(rootSess.id);
          if (rootBindings.length > 0) {
            bindings = rootBindings;
            targetSessionId = rootSess.id;
            generation = rootSess.generation;
            isSubagentPassthrough = true;
          }
        }
      }
    }

    const cardBotName = isSubagentPassthrough
      ? botName
        ? `${botName} (subagent)`
        : "Browser (subagent)"
      : botName;
    const safeReason = redactSecrets(takeover.reason);
    const cardReason = isSubagentPassthrough
      ? `[Subagent ${takeover.sessionId}] ${safeReason}`
      : safeReason;

    for (const b of bindings) {
      if (!this.ctx.channels.getAdapter(b.channelId)) continue;
      const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
      const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
      const channelMeta = extractBindingChannelMeta(b.meta);
      const card = ChannelGateway.buildBrowserTakeoverCard(
        convKey,
        {
          id: takeover.id,
          reason: cardReason,
          nodeId: takeover.nodeId,
          profileId: takeover.profileId,
          ...(cardBotName ? { botName: cardBotName } : {}),
          ...(takeover.hintUrl ? { hintUrl: takeover.hintUrl } : {}),
        },
        {
          ...(takeoverUrl ? { takeoverUrl } : {}),
          ...(threadKey ? { threadKey } : {}),
          ...(takeover.screenshotArtifactId ? { artifactIds: [takeover.screenshotArtifactId] } : {}),
          ...(channelMeta ? { channelMeta } : {}),
        },
      );
      this.ctx.orchestrator.enqueueChannelOutbound(targetSessionId, b.channelId, generation, card);
    }
  }

  public async dispatchPendingTakeoverResumes(sessionId: string): Promise<boolean> {
    if (this.ctx.takeoverResumeInFlight.has(sessionId)) return false;
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess || (sess.status !== "idle" && sess.status !== "paused") || sess.rolledOverTo !== null) {
      return false;
    }

    const pending = this.ctx.orchestrator.peekUndispatchedTakeoverResumes(sessionId);
    if (pending.length === 0) return false;

    const rec = pending[0]!;
    this.ctx.takeoverResumeInFlight.add(sessionId);
    try {
      let effectiveLeaseId = rec.leaseId ?? undefined;
      let reacquiredLease = false;

      if (rec.status === "completed") {
        const liveLease = effectiveLeaseId ? this.ctx.browserLeases.get(effectiveLeaseId) : undefined;
        const leaseStillLive = Boolean(
          liveLease && liveLease.nodeId === rec.nodeId && liveLease.sessionId === sess.id,
        );
        if (leaseStillLive && effectiveLeaseId) {
          this.ctx.browserLeases.touch(
            effectiveLeaseId,
            rec.resolvedUrl ? { url: rec.resolvedUrl } : undefined,
          );
        } else if (this.ctx.nodeBridge.isNodeConnected(rec.nodeId)) {
          // NodeAgent restarted or original lease was lost: best-effort re-acquire lease reusing persistent Chrome cookies
          try {
            const targetUrl =
              sanitizeTakeoverUrl(rec.resolvedUrl) ??
              sanitizeTakeoverUrl(rec.hintUrl) ??
              sanitizeTakeoverUrl(rec.checkUrl);
            const acquireReq = BrowserLeaseRequestSchema.parse({
              profileId: rec.profileId,
              sessionId: sess.id,
              ...(targetUrl ? { initialUrl: targetUrl } : {}),
              ...(rec.launchMode ? { launchMode: rec.launchMode } : {}),
              allowedDomains: [],
            });
            const acquiredRaw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
              rec.nodeId,
              "browser.acquire",
              acquireReq,
              { timeoutMs: 45_000 },
            );
            const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
            if (acquired) {
              this.ctx.browserLeases.register({
                leaseId: acquired.leaseId,
                nodeId: rec.nodeId,
                profileId: acquired.profileId ?? rec.profileId,
                sessionId: sess.id,
                allowedDomains: [],
                ephemeral: false,
                lastUsedAt: acquired.lastUsedAt ?? acquired.createdAt ?? Date.now(),
                source: "mcp",
                tabIndex: acquired.tabIndex,
                targetId: acquired.targetId,
                url: acquired.url ?? targetUrl,
                ...(acquired.launchMode ?? rec.launchMode
                  ? { launchMode: acquired.launchMode ?? rec.launchMode ?? undefined }
                  : {}),
                ...(acquired.inputMode ? { inputMode: acquired.inputMode } : {}),
                ...(acquired.challenge ? { challenge: acquired.challenge } : {}),
              });
              effectiveLeaseId = acquired.leaseId;
              reacquiredLease = true;
            } else {
              effectiveLeaseId = undefined;
            }
          } catch {
            // Non-fatal: continuation turn still informs Bot to open a tab if needed
            effectiveLeaseId = undefined;
          }
        }
      }

      const bot = this.ctx.orchestrator.getBot(sess.botId);
      const cwd =
        this.ctx.sessionLastCwd.get(sess.id) ??
        (sess.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        this.ctx.defaultCwd ??
        process.cwd();
      const userPrompt = buildTakeoverResumePrompt({
        takeover: rec,
        effectiveLeaseId,
        reacquiredLease,
      });

      await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: "hub:browser_takeover",
        requestId: `takeover_resume_${rec.id}`,
        sessionId: sess.id,
        cwd,
        userPrompt,
        useSandbox: this.ctx.defaultUseSandbox,
      });

      // Mark dispatched ONLY AFTER continuation turn submission succeeds
      this.ctx.orchestrator.markTakeoverResumeDispatched(rec.id);
      return true;
    } catch {
      // Leave resume_dispatched_at NULL so a subsequent idle transition or retry can still resume
      return false;
    } finally {
      this.ctx.takeoverResumeInFlight.delete(sessionId);
    }
  }

  public async completeOrCancelBrowserTakeover(params: {
    takeoverId: string;
    decision: "complete" | "cancel";
    resolvedBy: string;
    note?: string;
    runSsoProbe?: boolean;
    checkUrl?: string;
    loginUrlPattern?: string;
    prefetchedResolvedUrl?: string;
    prefetchedSso?: BrowserSsoHealth;
  }): Promise<{
    ok: true;
    takeover: EnrichedBrowserTakeover;
    resumed: boolean;
    supersededReason?: string;
    sso?: BrowserSsoHealth;
  }> {
    this.stopTakeoverAutoClearPoller(params.takeoverId);
    const existing = this.ctx.orchestrator.getBrowserTakeover(params.takeoverId);
    if (!existing) {
      throw new GuardrailError("TAKEOVER_NOT_FOUND", `Unknown browser takeover: ${params.takeoverId}`);
    }
    if (existing.status !== "waiting_human" && existing.status !== "in_progress") {
      throw new GuardrailError(
        "TAKEOVER_ALREADY_RESOLVED",
        `Browser takeover ${params.takeoverId} is already resolved (${existing.status})`,
      );
    }

    let resolvedUrl: string | undefined = params.prefetchedResolvedUrl;
    let ssoStatus: BrowserSsoStatus | undefined = params.prefetchedSso?.status;
    let ssoResult: BrowserSsoHealth | undefined = params.prefetchedSso;
    if (!resolvedUrl && params.prefetchedSso?.currentUrl) {
      resolvedUrl =
        sanitizeTakeoverUrl(params.prefetchedSso.currentUrl) ??
        redactSecrets(params.prefetchedSso.currentUrl);
    }

    if (params.decision === "complete" && this.ctx.nodeBridge.isNodeConnected(existing.nodeId)) {
      const profileMeta = this.ctx.orchestrator.getBrowserProfileMeta(
        existing.nodeId,
        existing.profileId,
      );
      const effectiveCheckUrl =
        params.checkUrl ?? existing.checkUrl ?? profileMeta?.checkUrl ?? undefined;
      const effectiveLoginPattern =
        params.loginUrlPattern ?? existing.loginUrlPattern ?? profileMeta?.loginUrlPattern ?? undefined;
      const liveLeaseId =
        existing.leaseId && this.ctx.browserLeases.get(existing.leaseId)?.nodeId === existing.nodeId
          ? existing.leaseId
          : undefined;
      const shouldProbe =
        params.runSsoProbe !== false &&
        Boolean(effectiveCheckUrl) &&
        (params.runSsoProbe === true || Boolean(params.checkUrl || existing.checkUrl));

      if (shouldProbe && effectiveCheckUrl) {
        try {
          const probeParams = BrowserSsoProbeParamsSchema.parse({
            profileId: existing.profileId,
            checkUrl: effectiveCheckUrl,
            ...(effectiveLoginPattern ? { loginUrlPattern: effectiveLoginPattern } : {}),
            ...(liveLeaseId ? { leaseId: liveLeaseId } : {}),
          });
          const rawProbe = await this.ctx.nodeBridge.callNodeRpc<unknown>(
            existing.nodeId,
            "browser.sso_probe",
            probeParams,
            { timeoutMs: 25_000 },
          );
          const health = this.persistSsoProbeMeta(existing.nodeId, existing.profileId, rawProbe, {
            checkUrl: effectiveCheckUrl,
            loginUrlPattern: effectiveLoginPattern,
          });
          if (health) {
            ssoResult = health;
            ssoStatus = health.status;
            if (health.currentUrl) {
              resolvedUrl = sanitizeTakeoverUrl(health.currentUrl) ?? redactSecrets(health.currentUrl);
            }
          }
        } catch {
          // Best-effort pre-complete live check; fall back to get_url if available
        }
      }

      if (!resolvedUrl && liveLeaseId) {
        try {
          const urlRes = await this.ctx.nodeBridge.callNodeRpc<{ output?: unknown; url?: unknown }>(
            existing.nodeId,
            "browser.action",
            BrowserActionParamsSchema.parse({
              leaseId: liveLeaseId,
              action: "get_url",
              observe: false,
            }),
            { timeoutMs: 10_000 },
          );
          const rawUrl =
            typeof urlRes?.url === "string"
              ? urlRes.url.trim()
              : typeof urlRes?.output === "string"
                ? urlRes.output.trim()
                : "";
          if (rawUrl) {
            resolvedUrl = sanitizeTakeoverUrl(rawUrl) ?? undefined;
          }
        } catch {
          // Non-fatal
        }
      }
    }

    const resolved = this.ctx.orchestrator.resolveBrowserTakeover(params.takeoverId, {
      status: params.decision === "complete" ? "completed" : "cancelled",
      resolvedBy: params.resolvedBy,
      ...(params.note !== undefined && params.note.trim().length > 0
        ? { resolutionNote: redactSecrets(params.note.trim()) }
        : {}),
      ...(resolvedUrl ? { resolvedUrl } : {}),
      ...(ssoStatus ? { ssoStatus } : {}),
    });

    this.releaseInteractiveProfileLockForTakeover(resolved.takeover);
    this.unpauseLease(resolved.takeover.leaseId, resolved.takeover.id, { notifyNode: true });
    this.broadcastBrowserTakeoversUpdated(resolved.takeover.status, resolved.takeover, {
      ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
    });

    let resumed = false;
    if (resolved.shouldResume) {
      resumed = await this.dispatchPendingTakeoverResumes(resolved.takeover.sessionId);
    }

    return {
      ok: true,
      takeover: this.enrichBrowserTakeover(resolved.takeover),
      resumed,
      ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
      ...(ssoResult ? { sso: ssoResult } : {}),
    };
  }

  public async sweepBrowserTakeoversAndLocks(
    now = Date.now(),
  ): Promise<{ expiredTakeoverIds: string[]; releasedLocks: number }> {
    const releasedLocks = this.sweepStaleInteractiveProfileLocks(now);
    const expired = this.ctx.orchestrator.expireStaleBrowserTakeovers(now);
    for (const rec of expired) {
      this.stopTakeoverAutoClearPoller(rec.id);
      this.unpauseLease(rec.leaseId, rec.id, { notifyNode: true });
      this.releaseInteractiveProfileLockForTakeover(rec);
    }
    if (expired.length > 0) {
      this.broadcastBrowserTakeoversUpdated("expired", undefined, {
        expiredIds: expired.map((r) => r.id),
      });
    }
    return {
      expiredTakeoverIds: expired.map((r) => r.id),
      releasedLocks,
    };
  }

  public async escalateBrowserProfileMode(
    nodeId: string,
    params: BrowserEscalateModeParams,
  ): Promise<BrowserEscalateModeResult> {
    const parsedParams = BrowserEscalateModeParamsSchema.parse(params);
    const rawRes = await this.ctx.nodeBridge.callNodeRpc<unknown>(
      nodeId,
      "browser.escalate_mode",
      parsedParams,
      { priority: "control", timeoutMs: 45_000 },
    );
    const res = BrowserEscalateModeResultSchema.parse(rawRes);

    this.ctx.browserLeases.updateProfileMode(nodeId, parsedParams.profileId, {
      launchMode: res.launchMode,
      ...(res.inputMode !== undefined ? { inputMode: res.inputMode } : {}),
      leaseIds: res.leaseIds,
      ...(res.leases ? { leases: res.leases } : {}),
    });

    const openTakeovers = this.ctx.orchestrator.listPendingBrowserTakeovers({
      nodeId,
      profileId: parsedParams.profileId,
    });
    const escalatedLeaseIdSet = new Set(res.leaseIds);
    for (const tk of openTakeovers) {
      if (
        parsedParams.leaseId &&
        tk.leaseId &&
        tk.leaseId !== parsedParams.leaseId &&
        !escalatedLeaseIdSet.has(tk.leaseId)
      ) {
        continue;
      }
      const updated = this.ctx.orchestrator.updateBrowserTakeoverHandoff(tk.id, {
        launchMode: res.launchMode,
        handoffKind: "native_window",
      });
      if (updated) {
        this.broadcastBrowserTakeoversUpdated("updated", updated);
        if (updated.autoResumeOnClear) {
          this.startTakeoverAutoClearPoller(updated);
        }
      }
    }

    return res;
  }

  public async focusBrowserWindow(
    nodeId: string,
    params: BrowserFocusWindowParams,
  ): Promise<BrowserFocusWindowResult> {
    const parsedParams = BrowserFocusWindowParamsSchema.parse(params);
    const rawRes = await this.ctx.nodeBridge.callNodeRpc<unknown>(
      nodeId,
      "browser.focus_window",
      parsedParams,
      { priority: "control", timeoutMs: 20_000 },
    );
    return BrowserFocusWindowResultSchema.parse(rawRes);
  }

  public startTakeoverAutoClearPoller(takeover: BrowserTakeoverRecord): void {
    if (!takeover.autoResumeOnClear) return;
    if (takeover.status !== "waiting_human" && takeover.status !== "in_progress") return;
    if (this.autoClearPollers.has(takeover.id)) return;
    if (!takeover.checkUrl && !takeover.leaseId) return;

    const now = Date.now();
    const maxDeadline = now + this.autoClearMaxTtlMs;
    const deadlineAt =
      takeover.expiresAt !== null && takeover.expiresAt !== undefined
        ? Math.min(maxDeadline, takeover.expiresAt)
        : maxDeadline;
    if (deadlineAt <= now) return;

    const trackedLease = takeover.leaseId ? this.ctx.browserLeases.get(takeover.leaseId) : undefined;
    const entry: AutoClearPollerEntry = {
      takeoverId: takeover.id,
      nodeId: takeover.nodeId,
      profileId: takeover.profileId,
      ...(takeover.leaseId ? { leaseId: takeover.leaseId } : {}),
      ...(takeover.hintUrl
        ? { initialHintUrl: takeover.hintUrl }
        : trackedLease?.url
          ? { initialHintUrl: trackedLease.url }
          : {}),
      ...(trackedLease?.challenge?.url ? { initialChallengeUrl: trackedLease.challenge.url } : {}),
      ...(trackedLease?.challenge?.title
        ? { initialChallengeTitle: trackedLease.challenge.title }
        : {}),
      startedAt: now,
      deadlineAt,
      timer: null,
      inFlight: false,
      stopped: false,
    };

    this.autoClearPollers.set(takeover.id, entry);
    this.scheduleNextAutoClearPoll(entry);
  }

  public stopTakeoverAutoClearPoller(takeoverId: string): void {
    const entry = this.autoClearPollers.get(takeoverId);
    if (!entry) return;
    entry.stopped = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.autoClearPollers.delete(takeoverId);
  }

  public stopAutoClearPollersForNode(nodeId: string): void {
    for (const [id, entry] of [...this.autoClearPollers.entries()]) {
      if (entry.nodeId === nodeId) {
        this.stopTakeoverAutoClearPoller(id);
      }
    }
  }

  public stopAutoClearPollersForLease(leaseId: string): void {
    for (const [id, entry] of [...this.autoClearPollers.entries()]) {
      if (entry.leaseId === leaseId) {
        this.stopTakeoverAutoClearPoller(id);
      }
    }
  }

  public stopAllAutoClearPollers(): void {
    for (const id of [...this.autoClearPollers.keys()]) {
      this.stopTakeoverAutoClearPoller(id);
    }
  }

  private scheduleNextAutoClearPoll(entry: AutoClearPollerEntry): void {
    if (entry.stopped) return;
    const remainingMs = entry.deadlineAt - Date.now();
    if (remainingMs <= 0) {
      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      return;
    }
    const delayMs = Math.min(this.autoClearPollIntervalMs, remainingMs);
    const timer = setTimeout(() => {
      entry.timer = null;
      void this.runAutoClearPollTick(entry);
    }, delayMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private async runAutoClearPollTick(entry: AutoClearPollerEntry): Promise<void> {
    if (entry.stopped || entry.inFlight) return;
    if (Date.now() >= entry.deadlineAt) {
      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      return;
    }

    const current = this.ctx.orchestrator.getBrowserTakeover(entry.takeoverId);
    if (!current || (current.status !== "waiting_human" && current.status !== "in_progress")) {
      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      return;
    }
    if (!this.ctx.nodeBridge.isNodeConnected(current.nodeId)) {
      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      return;
    }
    if (current.leaseId && !this.ctx.browserLeases.get(current.leaseId)) {
      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      return;
    }

    entry.inFlight = true;
    try {
      // Branch A: Explicit `checkUrl` configured -> strictly rely on `browser.sso_probe` returning `healthy`
      if (current.checkUrl) {
        const probeParams = BrowserSsoProbeParamsSchema.parse({
          profileId: current.profileId,
          checkUrl: current.checkUrl,
          ...(current.loginUrlPattern ? { loginUrlPattern: current.loginUrlPattern } : {}),
          ...(current.leaseId ? { leaseId: current.leaseId } : {}),
        });
        try {
          const rawProbe = await this.ctx.nodeBridge.callNodeRpc<unknown>(
            current.nodeId,
            "browser.sso_probe",
            probeParams,
            { timeoutMs: 15_000 },
          );
          if (entry.stopped) return;
          const health = this.persistSsoProbeMeta(current.nodeId, current.profileId, rawProbe, {
            checkUrl: current.checkUrl,
            ...(current.loginUrlPattern ? { loginUrlPattern: current.loginUrlPattern } : {}),
          });
          if (health?.status === "healthy") {
            this.stopTakeoverAutoClearPoller(entry.takeoverId);
            await this.completeOrCancelBrowserTakeover({
              takeoverId: entry.takeoverId,
              decision: "complete",
              resolvedBy: "system:auto_clear",
              note: "Browser challenge/login cleared automatically (SSO probe healthy)",
              runSsoProbe: false,
              prefetchedSso: health,
            }).catch(() => undefined);
            return;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (STALE_BROWSER_LEASE_RE.test(msg)) {
            this.stopTakeoverAutoClearPoller(entry.takeoverId);
            return;
          }
        }
        return;
      }

      // Branch B: No `checkUrl`, but `leaseId` present -> strict live tab + URL + title + transition checks
      if (!current.leaseId) {
        this.stopTakeoverAutoClearPoller(entry.takeoverId);
        return;
      }

      const trackedLease = this.ctx.browserLeases.get(current.leaseId);
      let liveUrl = "";
      let liveTitle = "";
      let tabVerified = false;

      try {
        const tabsRes = await this.ctx.nodeBridge.callNodeRpc<BrowserListTabsResult>(
          current.nodeId,
          "browser.list_tabs",
          BrowserListTabsParamsSchema.parse({ profileId: current.profileId }),
          { timeoutMs: 10_000 },
        );
        if (entry.stopped) return;
        if (tabsRes && typeof tabsRes === "object" && Array.isArray(tabsRes.tabs)) {
          if (tabsRes.daemonRunning === false) {
            return;
          }
          const matchedTab =
            tabsRes.tabs.find((t) => t.leaseId === current.leaseId) ??
            (trackedLease?.targetId
              ? tabsRes.tabs.find((t) => t.targetId === trackedLease.targetId)
              : undefined);
          if (!matchedTab) {
            // Tab no longer exists; never auto-complete
            return;
          }
          tabVerified = true;
          liveUrl = typeof matchedTab.url === "string" ? matchedTab.url.trim() : "";
          liveTitle = typeof matchedTab.title === "string" ? matchedTab.title.trim() : "";
        }
      } catch {
        // Fallback to get_url below when list_tabs is unavailable
      }

      if (!tabVerified) {
        try {
          const urlRes = await this.ctx.nodeBridge.callNodeRpc<{
            output?: unknown;
            url?: unknown;
            title?: unknown;
            stateSummary?: { currentUrl?: unknown; title?: unknown };
          }>(
            current.nodeId,
            "browser.action",
            BrowserActionParamsSchema.parse({
              leaseId: current.leaseId,
              action: "get_url",
              observe: false,
            }),
            { timeoutMs: 10_000 },
          );
          if (entry.stopped) return;
          const rawUrl =
            typeof urlRes?.url === "string"
              ? urlRes.url
              : typeof urlRes?.stateSummary?.currentUrl === "string"
                ? urlRes.stateSummary.currentUrl
                : typeof urlRes?.output === "string"
                  ? urlRes.output
                  : "";
          liveUrl = rawUrl.trim();
          liveTitle =
            typeof urlRes?.title === "string"
              ? urlRes.title.trim()
              : typeof urlRes?.stateSummary?.title === "string"
                ? urlRes.stateSummary.title.trim()
                : "";
          if (!liveUrl) return;
          tabVerified = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (STALE_BROWSER_LEASE_RE.test(msg)) {
            this.stopTakeoverAutoClearPoller(entry.takeoverId);
          }
          return;
        }
      }

      if (!tabVerified || !liveUrl) return;

      // Guard (b): Must be a valid http(s) URL
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(liveUrl);
      } catch {
        return;
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return;
      }

      // Guard (b) & (c): Must NOT match challenge URL markers, loginUrlPattern, challenge titles, or challenge detector
      const hasChallengeUrl = AUTO_CLEAR_CHALLENGE_URL_RE.test(liveUrl);
      const hasLoginPattern = Boolean(
        current.loginUrlPattern &&
          liveUrl.toLowerCase().includes(current.loginUrlPattern.toLowerCase()),
      );
      const hasChallengeTitle = Boolean(liveTitle && AUTO_CLEAR_CHALLENGE_TITLE_RE.test(liveTitle));
      const detectedChallenge = detectBrowserChallenge({
        url: liveUrl,
        ...(liveTitle ? { title: liveTitle } : {}),
      });

      if (hasChallengeUrl || hasLoginPattern || hasChallengeTitle || detectedChallenge?.detected) {
        if (!entry.initialChallengeUrl) {
          entry.initialChallengeUrl = liveUrl;
        }
        if (liveTitle) {
          entry.initialChallengeTitle = liveTitle;
        }
        return;
      }

      // Guard (d): Require observable transition (URL changed from original challenge/hintUrl OR title cleared from challenge title)
      const baselineUrl = entry.initialChallengeUrl ?? entry.initialHintUrl;
      const urlChanged = Boolean(
        baselineUrl && normalizeUrlForCompare(liveUrl) !== normalizeUrlForCompare(baselineUrl),
      );
      const titleChangedFromChallenge = Boolean(
        entry.initialChallengeTitle &&
          liveTitle &&
          liveTitle.toLowerCase() !== entry.initialChallengeTitle.trim().toLowerCase(),
      );

      if (!urlChanged && !titleChangedFromChallenge) {
        if (!entry.initialHintUrl) {
          entry.initialHintUrl = liveUrl;
        }
        return;
      }

      this.stopTakeoverAutoClearPoller(entry.takeoverId);
      const safeResolvedUrl = sanitizeTakeoverUrl(liveUrl) ?? undefined;
      await this.completeOrCancelBrowserTakeover({
        takeoverId: entry.takeoverId,
        decision: "complete",
        resolvedBy: "system:auto_clear",
        note: "Browser challenge cleared automatically",
        runSsoProbe: false,
        ...(safeResolvedUrl ? { prefetchedResolvedUrl: safeResolvedUrl } : {}),
      }).catch(() => undefined);
    } finally {
      entry.inFlight = false;
      if (!entry.stopped && this.autoClearPollers.has(entry.takeoverId)) {
        this.scheduleNextAutoClearPoll(entry);
      }
    }
  }

  public reclaimSessionBrowserLeases(sessionId: string): void {
    const removed = this.ctx.browserLeases.deleteBySession(sessionId);
    for (const lease of removed) {
      this.stopAutoClearPollersForLease(lease.leaseId);
      this.ctx.pausedLeases.delete(lease.leaseId);
      if (this.ctx.nodeBridge.isNodeConnected(lease.nodeId)) {
        void this.ctx.nodeBridge
          .callNodeRpc(
            lease.nodeId,
            "browser.release",
            { leaseId: lease.leaseId },
            { priority: "control", timeoutMs: 10_000 },
          )
          .catch(() => undefined);
      }
    }
  }

  public async reapIdleBrowserLeases(
    now = Date.now(),
    maxIdleMs = this.ctx.browserLeaseIdleTtlMs,
  ): Promise<string[]> {
    const openTakeovers = this.ctx.orchestrator.listPendingBrowserTakeovers();
    const openTakeoverLeaseIds = new Set<string>();
    const openTakeoverSessionProfiles = new Set<string>();
    for (const t of openTakeovers) {
      if (t.leaseId) openTakeoverLeaseIds.add(t.leaseId);
      openTakeoverSessionProfiles.add(`${t.sessionId}::${t.nodeId}::${t.profileId}`);
    }

    const expired = this.ctx.browserLeases.findIdleLeases(
      maxIdleMs,
      now,
      (nodeId, profileId) => this.ctx.browserStream.hasActiveBrowserStream(nodeId, profileId),
      (lease) =>
        this.ctx.pausedLeases.has(lease.leaseId) ||
        openTakeoverLeaseIds.has(lease.leaseId) ||
        openTakeoverSessionProfiles.has(`${lease.sessionId}::${lease.nodeId}::${lease.profileId}`) ||
        Boolean(this.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId, now)),
    );
    const reapedIds: string[] = [];
    for (const lease of expired) {
      this.stopAutoClearPollersForLease(lease.leaseId);
      this.ctx.browserLeases.delete(lease.leaseId);
      this.ctx.pausedLeases.delete(lease.leaseId);
      reapedIds.push(lease.leaseId);
      if (this.ctx.nodeBridge.isNodeConnected(lease.nodeId)) {
        await this.ctx.nodeBridge
          .callNodeRpc(
            lease.nodeId,
            "browser.release",
            { leaseId: lease.leaseId },
            { priority: "control", timeoutMs: 10_000 },
          )
          .catch(() => undefined);
      }
    }
    return reapedIds;
  }

  public reconcileNodeBrowserLeases(
    nodeId: string,
    activeBrowserLeases: BrowserTabLease[],
  ): void {
    const reportedIds = new Set(activeBrowserLeases.map((l) => l.leaseId));
    const openTakeoversByLease = new Map<string, BrowserTakeoverRecord>();
    for (const t of this.ctx.orchestrator.listPendingBrowserTakeovers({ nodeId })) {
      if (t.leaseId) openTakeoversByLease.set(t.leaseId, t);
    }

    // 1. Drop Hub-side leases for this node that are no longer reported by the node
    for (const hubLease of this.ctx.browserLeases.listByNode(nodeId)) {
      if (!reportedIds.has(hubLease.leaseId)) {
        this.stopAutoClearPollersForLease(hubLease.leaseId);
        this.ctx.browserLeases.delete(hubLease.leaseId);
        this.ctx.pausedLeases.delete(hubLease.leaseId);
      }
    }

    // 2. Reconcile each lease reported by the reconnecting node
    const now = Date.now();
    for (const reported of activeBrowserLeases) {
      const existing = this.ctx.browserLeases.get(reported.leaseId);
      const isApiOrTakeover =
        existing?.source === "api" ||
        reported.sessionId === "web-takeover" ||
        reported.owner === "human";

      if (isApiOrTakeover) {
        this.ctx.browserLeases.register({
          leaseId: reported.leaseId,
          nodeId,
          profileId: reported.profileId,
          sessionId: reported.sessionId,
          allowedDomains: existing?.allowedDomains ?? [],
          ephemeral: existing?.ephemeral ?? false,
          lastUsedAt: Math.max(
            existing?.lastUsedAt ?? 0,
            reported.lastUsedAt ?? reported.createdAt ?? now,
          ),
          source: "api",
          tabIndex: reported.tabIndex,
          targetId: reported.targetId,
          url: reported.url ?? existing?.url,
          ...(reported.launchMode ?? existing?.launchMode
            ? { launchMode: reported.launchMode ?? existing?.launchMode }
            : {}),
          ...(reported.inputMode ?? existing?.inputMode
            ? { inputMode: reported.inputMode ?? existing?.inputMode }
            : {}),
          ...(reported.challenge ?? existing?.challenge
            ? { challenge: reported.challenge ?? existing?.challenge }
            : {}),
        });
        continue;
      }

      const sess = this.ctx.orchestrator.getSession(reported.sessionId);
      if (!sess || sess.status === "closed" || sess.archived) {
        this.stopAutoClearPollersForLease(reported.leaseId);
        this.ctx.browserLeases.delete(reported.leaseId);
        this.ctx.pausedLeases.delete(reported.leaseId);
        void this.ctx.nodeBridge
          .callNodeRpc(
            nodeId,
            "browser.release",
            { leaseId: reported.leaseId },
            { priority: "control", timeoutMs: 10_000 },
          )
          .catch(() => undefined);
        continue;
      }

      // Live active session: adopt/refresh lease in Hub registry
      this.ctx.browserLeases.register({
        leaseId: reported.leaseId,
        nodeId,
        profileId: reported.profileId,
        sessionId: reported.sessionId,
        allowedDomains: existing?.allowedDomains ?? [],
        ephemeral: existing?.ephemeral ?? false,
        lastUsedAt: Math.max(
          existing?.lastUsedAt ?? 0,
          reported.lastUsedAt ?? reported.createdAt ?? now,
        ),
        source: existing?.source ?? "mcp",
        tabIndex: reported.tabIndex,
        targetId: reported.targetId,
        url: reported.url ?? existing?.url,
        ...(reported.launchMode ?? existing?.launchMode
          ? { launchMode: reported.launchMode ?? existing?.launchMode }
          : {}),
        ...(reported.inputMode ?? existing?.inputMode
          ? { inputMode: reported.inputMode ?? existing?.inputMode }
          : {}),
        ...(reported.challenge ?? existing?.challenge
          ? { challenge: reported.challenge ?? existing?.challenge }
          : {}),
      });

      const openTakeover = openTakeoversByLease.get(reported.leaseId);
      if (openTakeover) {
        this.ctx.pausedLeases.set(reported.leaseId, {
          takeoverId: openTakeover.id,
          sessionId: openTakeover.sessionId,
          nodeId,
          profileId: reported.profileId,
          pausedAt: openTakeover.createdAt,
        });
        if (!reported.paused) {
          void this.ctx.nodeBridge
            .callNodeRpc(
              nodeId,
              "browser.pause_lease",
              { leaseId: reported.leaseId, takeoverId: openTakeover.id },
              { priority: "control", timeoutMs: 10_000 },
            )
            .catch(() => undefined);
        }
        if (openTakeover.autoResumeOnClear) {
          this.startTakeoverAutoClearPoller(openTakeover);
        }
      } else if (reported.paused) {
        this.ctx.pausedLeases.delete(reported.leaseId);
        void this.ctx.nodeBridge
          .callNodeRpc(
            nodeId,
            "browser.resume_lease",
            { leaseId: reported.leaseId },
            { priority: "control", timeoutMs: 10_000 },
          )
          .catch(() => undefined);
      }
    }
  }

  public materializeBrowserActionResult(
    result: unknown,
    opts: { sessionId?: string; baseUrl?: string } = {},
  ): Record<string, unknown> {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return { output: typeof result === "string" ? redactSecrets(result) : String(result ?? "") };
    }
    const raw = result as Record<string, unknown>;
    const safeBase: Record<string, unknown> = { ...raw };
    const redactDeep = (value: unknown, depth = 0): unknown => {
      if (depth > 12) return value;
      if (typeof value === "string") return redactSecrets(value);
      if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
      if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          out[k] = redactDeep(v, depth + 1);
        }
        return out;
      }
      return value;
    };
    if (typeof safeBase.output === "string") {
      safeBase.output = redactSecrets(safeBase.output);
    }
    if (Array.isArray(safeBase.logs)) {
      safeBase.logs = safeBase.logs.map((entry) =>
        typeof entry === "string" ? redactSecrets(entry) : redactSecrets(String(entry ?? "")),
      );
    }
    if (Array.isArray(safeBase.extracted)) {
      safeBase.extracted = redactDeep(safeBase.extracted);
    }
    if (safeBase.result !== undefined) {
      safeBase.result = redactDeep(safeBase.result);
    }
    if (safeBase.stateSummary && typeof safeBase.stateSummary === "object") {
      safeBase.stateSummary = redactDeep(safeBase.stateSummary);
    }
    const shotRaw = raw.screenshot;
    if (
      shotRaw &&
      typeof shotRaw === "object" &&
      !Array.isArray(shotRaw) &&
      typeof (shotRaw as { base64?: unknown }).base64 === "string" &&
      (shotRaw as { base64: string }).base64.length > 0
    ) {
      const shot = shotRaw as {
        mimeType?: unknown;
        base64: string;
        byteSize?: unknown;
        annotations?: unknown;
      };
      const mimeType =
        typeof shot.mimeType === "string" && shot.mimeType.trim().length > 0
          ? shot.mimeType.trim()
          : "image/jpeg";
      const data = Buffer.from(shot.base64, "base64");
      const stored = this.ctx.artifacts.put({
        data,
        mimeType,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
      });
      const token = this.ctx.artifacts.signToken(stored.id, BROWSER_SCREENSHOT_ARTIFACT_TTL_MS);
      const effectiveBaseUrl = opts.baseUrl ?? this.ctx.getBaseUrl();
      const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
      const artifactRef: ArtifactRef = {
        artifactId: stored.id,
        mime: stored.mimeType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        filename: `browser-screenshot-${stored.id.slice(-8)}.${ext}`,
        downloadUrl: `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`,
      };
      delete safeBase.screenshot;
      return {
        ...safeBase,
        artifact: artifactRef,
        screenshot: artifactRef,
        ...(Array.isArray(shot.annotations) ? { annotations: shot.annotations } : {}),
      };
    }
    return safeBase;
  }

  private async materializeBrowserDownloadPayload(
    rawDownload: Record<string, unknown>,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string },
  ): Promise<{
    download: BrowserDownloadResult;
    artifact?: ArtifactRef;
    inlineImage?: { base64: string; mimeType: string; byteSize: number };
  }> {
    const suggestedFilename = sanitizeBrowserDownloadFilename(
      typeof rawDownload.suggestedFilename === "string" ? rawDownload.suggestedFilename : undefined,
      "download.bin",
    );
    const mimeType =
      typeof rawDownload.mimeType === "string" && rawDownload.mimeType.trim().length > 0
        ? rawDownload.mimeType.trim()
        : "application/octet-stream";
    const reportedByteSize =
      typeof rawDownload.byteSize === "number" && Number.isFinite(rawDownload.byteSize)
        ? Math.max(0, Math.trunc(rawDownload.byteSize))
        : 0;
    const reportedSha256 =
      typeof rawDownload.sha256 === "string" && /^[a-f0-9]{64}$/i.test(rawDownload.sha256)
        ? rawDownload.sha256.toLowerCase()
        : "";
    const localPath =
      typeof rawDownload.localPath === "string" && rawDownload.localPath.trim().length > 0
        ? rawDownload.localPath
        : undefined;
    const inlineBase64 =
      typeof rawDownload.inlineBase64 === "string" ? rawDownload.inlineBase64 : undefined;
    const transferId =
      typeof rawDownload.transferId === "string" && rawDownload.transferId.trim().length > 0
        ? rawDownload.transferId.trim()
        : undefined;

    const cleanupTransferBestEffort = async (id: string) => {
      await this.ctx.nodeBridge
        .callNodeRpc(opts.nodeId, "browser.download_cleanup", { transferId: id }, {
          priority: "control",
          timeoutMs: 10_000,
        })
        .catch(() => undefined);
    };

    let fileBytes: Buffer | null = null;
    if (inlineBase64 !== undefined) {
      fileBytes = Buffer.from(inlineBase64, "base64");
      if (fileBytes.byteLength > this.ctx.maxArtifactUploadBytes) {
        throw new Error(
          `DOWNLOAD_FILE_TOO_LARGE: Downloaded file (${fileBytes.byteLength} bytes) exceeds Hub maxArtifactUploadBytes (${this.ctx.maxArtifactUploadBytes} bytes)`,
        );
      }
    } else if (transferId) {
      if (reportedByteSize > this.ctx.maxArtifactUploadBytes) {
        await cleanupTransferBestEffort(transferId);
        throw new Error(
          `DOWNLOAD_FILE_TOO_LARGE: Downloaded file (${reportedByteSize} bytes) exceeds Hub maxArtifactUploadBytes (${this.ctx.maxArtifactUploadBytes} bytes)`,
        );
      }
      const chunks: Buffer[] = [];
      let offset = 0;
      let totalReceived = 0;
      let completedEof = false;
      try {
        while (true) {
          const rawChunk = await this.ctx.nodeBridge.callNodeRpc<unknown>(
            opts.nodeId,
            "browser.download_read_chunk",
            {
              transferId,
              offset,
              length: BROWSER_DOWNLOAD_TRANSFER_CHUNK_BYTES,
            },
            { priority: "normal", timeoutMs: 30_000 },
          );
          const chunk = BrowserDownloadReadChunkResultSchema.parse(rawChunk);
          const buf = Buffer.from(chunk.chunkBase64, "base64");
          totalReceived += buf.byteLength;
          if (totalReceived > this.ctx.maxArtifactUploadBytes) {
            throw new Error(
              `DOWNLOAD_FILE_TOO_LARGE: Downloaded file exceeds Hub maxArtifactUploadBytes (${this.ctx.maxArtifactUploadBytes} bytes)`,
            );
          }
          if (buf.byteLength > 0) {
            chunks.push(buf);
          }
          offset += buf.byteLength;
          if (chunk.eof || buf.byteLength === 0) {
            completedEof = chunk.eof;
            break;
          }
        }
      } finally {
        if (!completedEof) {
          await cleanupTransferBestEffort(transferId);
        }
      }
      fileBytes = chunks.length > 0 ? Buffer.concat(chunks, totalReceived) : Buffer.alloc(0);
    }

    if (fileBytes === null) {
      // materializeArtifact === false: return metadata-only download summary without storing blob
      const download: BrowserDownloadResult = {
        suggestedFilename,
        mimeType,
        byteSize: reportedByteSize,
        sha256: reportedSha256 || createHash("sha256").update(Buffer.alloc(0)).digest("hex"),
        ...(localPath ? { localPath } : {}),
      };
      return { download };
    }

    const actualSha256 = createHash("sha256").update(fileBytes).digest("hex");
    if (reportedSha256 && actualSha256 !== reportedSha256) {
      throw new Error(
        `DOWNLOAD_INTEGRITY_ERROR: SHA-256 mismatch during browser download transfer (expected ${reportedSha256}, got ${actualSha256})`,
      );
    }

    const stored = this.ctx.artifacts.put({
      data: fileBytes,
      mimeType,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
    });
    const token = this.ctx.artifacts.signToken(stored.id, BROWSER_SCREENSHOT_ARTIFACT_TTL_MS);
    const effectiveBaseUrl = opts.baseUrl ?? this.ctx.getBaseUrl();
    const downloadUrl = `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
    const artifactRef: ArtifactRef = {
      artifactId: stored.id,
      mime: stored.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      filename: suggestedFilename,
      downloadUrl,
    };
    const download: BrowserDownloadResult = {
      suggestedFilename,
      mimeType: stored.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      ...(localPath ? { localPath } : {}),
      artifact: artifactRef,
      downloadUrl,
    };

    const inlineImage =
      stored.mimeType.toLowerCase().startsWith("image/") &&
      stored.byteSize > 0 &&
      stored.byteSize <= MCP_INLINE_IMAGE_MAX_BYTES
        ? {
            base64: fileBytes.toString("base64"),
            mimeType: stored.mimeType,
            byteSize: stored.byteSize,
          }
        : undefined;

    return { download, artifact: artifactRef, ...(inlineImage ? { inlineImage } : {}) };
  }

  public async materializeBrowserActionResultAsync(
    result: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string },
  ): Promise<{
    payload: Record<string, unknown>;
    inlineImage?: { base64: string; mimeType: string; byteSize: number };
  }> {
    const raw =
      result && typeof result === "object" && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : null;
    const rawDownload =
      raw && raw.download && typeof raw.download === "object" && !Array.isArray(raw.download)
        ? (raw.download as Record<string, unknown>)
        : null;

    if (!rawDownload) {
      return {
        payload: this.materializeBrowserActionResult(result, {
          sessionId: opts.sessionId,
          baseUrl: opts.baseUrl,
        }),
      };
    }

    // Materialize download payload FIRST (stripping raw inlineBase64 / transferId before any redaction)
    const { download, artifact, inlineImage } = await this.materializeBrowserDownloadPayload(
      rawDownload,
      opts,
    );
    const cleanedRaw: Record<string, unknown> = { ...raw };
    delete cleanedRaw.download;
    const base = this.materializeBrowserActionResult(cleanedRaw, {
      sessionId: opts.sessionId,
      baseUrl: opts.baseUrl,
    });
    const payload: Record<string, unknown> = {
      ...base,
      ok: true,
      download,
      ...(artifact
        ? {
            artifact,
            artifactId: artifact.artifactId,
            downloadUrl: artifact.downloadUrl,
            mime: artifact.mime,
          }
        : { mime: download.mimeType }),
      byteSize: download.byteSize,
      suggestedFilename: download.suggestedFilename,
    };
    return { payload, ...(inlineImage ? { inlineImage } : {}) };
  }

  public async materializeBrowserFlowResultAsync(
    result: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string },
  ): Promise<Record<string, unknown>> {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return redactUnknownPayload(result) as Record<string, unknown>;
    }
    const raw = { ...(result as Record<string, unknown>) };
    const rawOutputs =
      raw.outputs && typeof raw.outputs === "object" && !Array.isArray(raw.outputs)
        ? { ...(raw.outputs as Record<string, unknown>) }
        : null;

    // Materialize download payloads BEFORE redaction so we strip inlineBase64/transferId first,
    // then attach the signed ArtifactRef downloadUrl AFTER redactUnknownPayload so `?token=...`
    // is never clobbered by secret redaction.
    const materializedDownloads = new Map<string, BrowserDownloadResult>();
    if (rawOutputs) {
      for (const [key, val] of Object.entries(rawOutputs)) {
        if (
          val &&
          typeof val === "object" &&
          !Array.isArray(val) &&
          ((val as Record<string, unknown>).__nousDownloadPayload === true ||
            (typeof (val as Record<string, unknown>).suggestedFilename === "string" &&
              (typeof (val as Record<string, unknown>).inlineBase64 === "string" ||
                typeof (val as Record<string, unknown>).transferId === "string")))
        ) {
          const { download } = await this.materializeBrowserDownloadPayload(
            val as Record<string, unknown>,
            opts,
          );
          materializedDownloads.set(key, download);
          delete rawOutputs[key];
        }
      }
      raw.outputs = rawOutputs;
    }

    const redacted = redactUnknownPayload(raw) as Record<string, unknown>;
    if (materializedDownloads.size > 0) {
      const redactedOutputs =
        redacted.outputs && typeof redacted.outputs === "object" && !Array.isArray(redacted.outputs)
          ? { ...(redacted.outputs as Record<string, unknown>) }
          : {};
      for (const [key, download] of materializedDownloads) {
        redactedOutputs[key] = download;
      }
      redacted.outputs = redactedOutputs;
    }

    return redacted;
  }

  public materializeDesktopCuaScreenshot(
    rawResult: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string; ttlMs?: number },
  ): DesktopCuaMaterializedScreenshot {
    const parsed = DesktopCuaScreenshotResultSchema.parse(rawResult);
    const data = Buffer.from(parsed.base64, "base64");
    if (data.byteLength > DESKTOP_CUA_MAX_SCREENSHOT_BYTES) {
      throw new Error(
        `INVALID_ARGUMENT: Desktop CUA screenshot payload (${data.byteLength} bytes) exceeds ${DESKTOP_CUA_MAX_SCREENSHOT_BYTES} byte limit`,
      );
    }
    const ttlMs = opts.ttlMs ?? DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS;
    const stored = this.ctx.artifacts.put({
      data,
      mimeType: parsed.mimeType,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ttlMs,
    });
    const token = this.ctx.artifacts.signToken(stored.id, ttlMs);
    const effectiveBaseUrl = opts.baseUrl ?? this.ctx.getBaseUrl();
    const ext = parsed.mimeType === "image/png" ? "png" : "jpg";
    const filename = `desktop-cua-${stored.id.slice(-8)}.${ext}`;
    const downloadUrl = `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
    const artifactRef: ArtifactRef = {
      artifactId: stored.id,
      mime: stored.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      filename,
      downloadUrl,
    };
    return {
      nodeId: opts.nodeId,
      screenshotId: parsed.screenshotId,
      windowId: parsed.windowId,
      app: parsed.app,
      artifact: artifactRef,
      artifactId: artifactRef.artifactId,
      mime: artifactRef.mime,
      mimeType: parsed.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      filename,
      downloadUrl,
      expiresAt: stored.expiresAt,
      imageSizePx: parsed.imageSizePx,
      windowBoundsLogical: parsed.windowBoundsLogical,
      dpiScale: parsed.dpiScale,
      redactedRegionsCount: parsed.redactedRegionsCount,
      ...(parsed.borderShown !== undefined ? { borderShown: parsed.borderShown } : {}),
      ...(parsed.captureBackend !== undefined ? { captureBackend: parsed.captureBackend } : {}),
    };
  }
}
