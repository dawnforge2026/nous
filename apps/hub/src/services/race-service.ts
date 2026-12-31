import { createHash, randomUUID } from "node:crypto";
import { GuardrailError, type BotRecord, type SessionRecord } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  isSafeFederationHttpUrl,
  SessionBroadcastRequestSchema,
  SessionRaceEliminateRequestSchema,
  SessionRaceFollowupRequestSchema,
  SessionRaceForkRequestSchema,
  SessionRaceWinnerRequestSchema,
  type EffortLevel,
  type PermissionLevel,
  type RaceUpdatedAction,
  type SessionBroadcastCreatedItem,
  type SessionBroadcastErrorItem,
  type SessionBroadcastResponse,
  type SessionCompletionCallbackInput,
  type SessionRaceDiffsResponse,
  type SessionRaceFollowupResponse,
  type SessionRaceIsolationMode,
  type SessionRaceLaneDiff,
  type SessionRaceLaneDiffFile,
  type SessionRaceRecord,
  type SessionRaceTarget,
  type SessionRaceWinnerResponse,
  type WorktreeLiveDiffMode,
  type WorktreeLiveDiffResult,
} from "@nous/protocol";
import type { HubContext, RaceServiceFacade } from "../context.js";
import { assertSafeGitRef, normalizeRemotePath, slugifyBranchSegment } from "../utils/path-git.js";
import { federationHttpRequest } from "./federation.js";

const MAX_RACE_IDEMPOTENCY_ENTRIES = 500;

const PERMISSION_RANK: Record<PermissionLevel, number> = {
  L0: 0,
  L1: 1,
  L2: 2,
};

function minPermissionLevel(
  a?: PermissionLevel,
  b?: PermissionLevel,
): PermissionLevel | undefined {
  if (!a) return b;
  if (!b) return a;
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

function sha256Utf8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Parses a standard unified git diff string into per-file summaries and hunks.
 */
export function parseUnifiedDiffFiles(rawDiff: string): {
  files: SessionRaceLaneDiffFile[];
  additions: number;
  deletions: number;
} {
  if (!rawDiff || !rawDiff.trim()) {
    return { files: [], additions: 0, deletions: 0 };
  }
  const lines = rawDiff.split(/\r?\n/);
  const files: SessionRaceLaneDiffFile[] = [];
  let currentPath: string | null = null;
  let currentStatus = "modified";
  let currentAdd = 0;
  let currentDel = 0;
  let currentLines: string[] = [];
  let inHunk = false;
  let totalAdd = 0;
  let totalDel = 0;

  const flush = () => {
    if (!currentPath) return;
    files.push({
      path: currentPath,
      status: currentStatus,
      additions: currentAdd,
      deletions: currentDel,
      diff: currentLines.join("\n"),
    });
    currentPath = null;
    currentStatus = "modified";
    currentAdd = 0;
    currentDel = 0;
    currentLines = [];
    inHunk = false;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentPath = match ? match[2]! : line.slice("diff --git ".length).trim();
      currentLines.push(line);
      continue;
    }
    if (!currentPath) continue;
    currentLines.push(line);
    if (!inHunk) {
      if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line) || line.startsWith("@@ ")) {
        inHunk = true;
      } else if (line.startsWith("new file mode")) {
        currentStatus = "added";
      } else if (line.startsWith("deleted file mode")) {
        currentStatus = "deleted";
      } else if (line.startsWith("rename to ")) {
        currentStatus = "renamed";
        const renamed = line.slice("rename to ".length).trim();
        if (renamed) currentPath = renamed;
      }
      continue;
    }
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line) || line.startsWith("@@ ")) {
      continue;
    }
    if (line.startsWith("+")) {
      currentAdd += 1;
      totalAdd += 1;
    } else if (line.startsWith("-")) {
      currentDel += 1;
      totalDel += 1;
    }
  }
  flush();

  return { files, additions: totalAdd, deletions: totalDel };
}

interface NormalizedTarget {
  laneId: string;
  laneIndex: number;
  label: string;
  bot: BotRecord;
  nodeId: string;
  provider: string;
  model: string;
  effort: EffortLevel;
  worktreeMode?: SessionRaceIsolationMode;
  baseRef?: string;
}

interface ProvisionedLaneResources {
  target: NormalizedTarget;
  session: SessionRecord;
  createdNewSession: boolean;
  worktreeId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  createdWorktree?: {
    nodeId: string;
    repoPath: string;
    worktreePath: string;
    worktreeId: string;
  };
}

interface RaceCompletionCallbackState {
  url: string;
  token: string;
  terminalDelivered: boolean;
}

export class RaceService implements RaceServiceFacade {
  private readonly idempotencyCache = new Map<
    string,
    { payloadHash: string; promise: Promise<SessionBroadcastResponse> }
  >();
  private readonly raceCompletionCallbacks = new Map<string, RaceCompletionCallbackState>();

  constructor(private readonly ctx: HubContext) {}

  public broadcastRaceUpdated(
    action: RaceUpdatedAction,
    race: SessionRaceRecord,
    extra?: { laneId?: string | null },
  ): void {
    const eventSessionId = race.parentSessionId ?? race.lanes[0]?.sessionId ?? race.id;
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "race_updated",
        sessionId: eventSessionId,
        ...(race.workstreamId ? { workstreamId: race.workstreamId } : {}),
        payload: {
          action,
          raceId: race.id,
          parentSessionId: race.parentSessionId,
          workstreamId: race.workstreamId,
          laneId: extra?.laneId ?? null,
          race,
        },
        createdAt: Date.now(),
      },
    });
  }

  private async rollbackProvisionedLanes(lanes: ProvisionedLaneResources[]): Promise<void> {
    for (const lane of [...lanes].reverse()) {
      if (lane.createdWorktree) {
        await this.ctx.nodeBridge
          .callNodeRpc(
            lane.createdWorktree.nodeId,
            "worktree.remove",
            {
              repoPath: lane.createdWorktree.repoPath,
              worktreePath: lane.createdWorktree.worktreePath,
              force: true,
            },
            { priority: "normal", timeoutMs: 20_000 },
          )
          .catch(() => undefined);
        try {
          this.ctx.orchestrator.markWorktreeStatus(lane.createdWorktree.worktreeId, "cleaned");
        } catch {
          // ignore secondary cleanup error
        }
      }
      if (lane.createdNewSession) {
        try {
          this.ctx.orchestrator.deleteSession(lane.session.id);
        } catch {
          // ignore secondary cleanup error
        }
        this.ctx.services.turnLifecycle.cleanupDeletedSessionMemory(lane.session.id);
      }
    }
  }

  private normalizeTargets(
    rawTargets: SessionRaceTarget[],
    opts?: {
      modelOverrides?: Record<string, { provider?: string; model?: string; effort?: EffortLevel }>;
      rawBotIds?: string[];
      baseRef?: string;
    },
  ): NormalizedTarget[] {
    // First pass: resolve bots and count occurrences per canonical botId
    const resolvedEntries = rawTargets.map((t, idx) => {
      const bot = this.ctx.orchestrator.getBotByNameOrId(t.botId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${t.botId}`);
      }
      const rawKey = opts?.rawBotIds?.[idx];
      const override =
        opts?.modelOverrides?.[bot.id] ??
        (rawKey ? opts?.modelOverrides?.[rawKey] : undefined) ??
        opts?.modelOverrides?.[t.botId];
      const provider = (t.provider ?? override?.provider ?? bot.defaultProvider).trim();
      const model = (t.model ?? override?.model ?? bot.defaultModel).trim();
      const rawEffort: EffortLevel = t.effort ?? override?.effort ?? bot.defaultEffort;
      const nodeId = (t.nodeId ?? bot.defaultNodeId).trim();
      const node = this.ctx.orchestrator.getNode(nodeId);
      if (!node) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${nodeId}`);
      }
      const effort = this.ctx.services.turnLifecycle.clampEffortForModel({
        nodeId,
        provider,
        model,
        effort: rawEffort,
      });
      const baseRef = t.baseRef?.trim() || opts?.baseRef?.trim() || undefined;
      if (baseRef) {
        assertSafeGitRef(baseRef, "baseRef");
      }
      return {
        raw: t,
        laneIndex: idx,
        bot,
        nodeId,
        provider,
        model,
        effort,
        baseRef,
      };
    });

    const botCounts = new Map<string, number>();
    const configCounts = new Map<string, number>();
    for (const entry of resolvedEntries) {
      botCounts.set(entry.bot.id, (botCounts.get(entry.bot.id) ?? 0) + 1);
      const cfgKey = `${entry.bot.id}|${entry.provider}|${entry.model}|${entry.effort}`;
      configCounts.set(cfgKey, (configCounts.get(cfgKey) ?? 0) + 1);
    }

    const configSeen = new Map<string, number>();
    const usedLaneIds = new Set<string>();

    return resolvedEntries.map((entry, idx) => {
      let laneId = entry.raw.laneId?.trim() || `lane_${idx + 1}`;
      if (usedLaneIds.has(laneId)) {
        laneId = `lane_${idx + 1}_${randomUUID().slice(0, 4)}`;
      }
      usedLaneIds.add(laneId);

      const cfgKey = `${entry.bot.id}|${entry.provider}|${entry.model}|${entry.effort}`;
      const occ = (configSeen.get(cfgKey) ?? 0) + 1;
      configSeen.set(cfgKey, occ);

      let label = entry.raw.label?.trim() || "";
      if (!label) {
        const duplicateBot = (botCounts.get(entry.bot.id) ?? 0) > 1;
        const duplicateConfig = (configCounts.get(cfgKey) ?? 0) > 1;
        if (duplicateBot) {
          const base = `${entry.bot.name} (${entry.provider}/${entry.model}${
            entry.effort !== "medium" ? ` · ${entry.effort}` : ""
          })`;
          label = duplicateConfig ? `${base} #${occ}` : base;
        } else {
          label = entry.bot.name;
        }
      }

      return {
        laneId,
        laneIndex: idx,
        label: label.slice(0, 120),
        bot: entry.bot,
        nodeId: entry.nodeId,
        provider: entry.provider,
        model: entry.model,
        effort: entry.effort,
        worktreeMode: entry.raw.worktreeMode,
        baseRef: entry.baseRef,
      };
    });
  }

  public async createRace(
    rawBody: unknown,
    opts?: {
      callerId?: string;
      idempotencyKey?: string;
      reqBaseUrl?: string;
      defaultPermissionLevel?: PermissionLevel;
      source?: string;
    },
  ): Promise<SessionBroadcastResponse> {
    const body = SessionBroadcastRequestSchema.parse(rawBody);
    const isLegacyBotIds = !body.targets || body.targets.length === 0;

    // Validate duplicate canonical botIds strictly for legacy `botIds` mode
    if (isLegacyBotIds && body.botIds) {
      const seenCanonical = new Set<string>();
      for (const rawId of body.botIds) {
        const bot = this.ctx.orchestrator.getBotByNameOrId(rawId);
        if (!bot) {
          throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${rawId}`);
        }
        if (seenCanonical.has(bot.id)) {
          throw new GuardrailError(
            "VALIDATION_ERROR",
            `Duplicate target bot after resolution: "${bot.id}"`,
          );
        }
        seenCanonical.add(bot.id);
      }
    }

    const rawTargets: SessionRaceTarget[] =
      body.targets && body.targets.length > 0
        ? body.targets
        : (body.botIds ?? []).map((botId) => ({ botId }));

    const normalizedTargets = this.normalizeTargets(rawTargets, {
      modelOverrides: body.modelOverrides,
      rawBotIds: isLegacyBotIds ? body.botIds : undefined,
      baseRef: body.baseRef,
    });

    // Validate optional Parent Session
    let parentSess: SessionRecord | null = null;
    if (body.parentSessionId) {
      parentSess = this.ctx.orchestrator.getSession(body.parentSessionId);
      if (!parentSess) {
        throw new GuardrailError(
          "SESSION_NOT_FOUND",
          `Unknown parentSessionId: ${body.parentSessionId}`,
        );
      }
    }

    // Validate optional Workstream (inherit from parentSessionId if omitted)
    const effectiveWorkstreamId =
      body.workstreamId?.trim() || parentSess?.workstreamId || undefined;
    if (effectiveWorkstreamId) {
      const ws = this.ctx.orchestrator.getWorkstream(effectiveWorkstreamId);
      if (!ws) {
        throw new GuardrailError(
          "WORKSTREAM_NOT_FOUND",
          `Unknown workstream: ${effectiveWorkstreamId}`,
        );
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream "${ws.title}" is archived`,
        );
      }
    }

    // Validate optional Project
    const boundProject = body.projectId
      ? this.ctx.services.workstream.resolveProjectByIdOrName(body.projectId)
      : null;
    if (body.projectId && !boundProject) {
      throw new GuardrailError("PROJECT_NOT_FOUND", `Unknown project: ${body.projectId}`);
    }

    const effectiveIsolationMode: SessionRaceIsolationMode =
      body.isolationMode ?? (boundProject ? "auto_isolated" : "auto_isolated");

    // Pre-check worktree isolation prerequisites before creating any state
    const requiresProjectIsolation =
      Boolean(boundProject) &&
      normalizedTargets.length >= 2 &&
      effectiveIsolationMode !== "shared_readonly";

    if (requiresProjectIsolation && boundProject) {
      const projNode = this.ctx.orchestrator.getNode(boundProject.nodeId);
      if (!projNode) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown project node: ${boundProject.nodeId}`);
      }
      if (!this.ctx.nodeBridge.isNodeConnected(boundProject.nodeId)) {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Project "${boundProject.name}" node "${boundProject.nodeId}" is offline; cannot provision isolated race worktrees.`,
        );
      }
    }

    const reqBaseUrl = opts?.reqBaseUrl ?? this.ctx.getBaseUrl();
    const resolvedArtifacts = this.ctx.services.turnLifecycle.resolveTurnArtifacts(
      body.artifacts,
      reqBaseUrl,
    );

    // Effective permission enforcement:
    // 1. `shared_readonly` strictly forces L0 across all lanes.
    // 2. When `parentSessionId` is provided, enforce monotonic permission narrowing against parent's effective permission.
    let effectivePermissionLevel = minPermissionLevel(
      opts?.defaultPermissionLevel,
      body.permissionLevel,
    );
    if (parentSess) {
      const parentPerm = this.ctx.orchestrator.getSessionEffectivePermission(parentSess.id);
      effectivePermissionLevel = minPermissionLevel(effectivePermissionLevel, parentPerm);
    }
    if (effectiveIsolationMode === "shared_readonly") {
      effectivePermissionLevel = "L0";
    }

    const callerId = opts?.callerId?.trim() || "http";
    const idempotencyKey = opts?.idempotencyKey?.trim() || "";
    const payloadHash = sha256Utf8(
      JSON.stringify({
        targets: normalizedTargets.map((t) => ({
          laneId: t.laneId,
          botId: t.bot.id,
          nodeId: t.nodeId,
          provider: t.provider,
          model: t.model,
          effort: t.effort,
          baseRef: t.baseRef ?? null,
        })),
        prompt: body.prompt,
        title: body.title ?? null,
        workstreamId: effectiveWorkstreamId ?? null,
        projectId: boundProject?.id ?? null,
        isolationMode: effectiveIsolationMode,
        blindMode: Boolean(body.blindMode),
        parentSessionId: parentSess?.id ?? null,
        artifacts: resolvedArtifacts.map((a) => a.artifactId),
        permissionLevel: effectivePermissionLevel ?? null,
        acpPermissionPolicy: body.acpPermissionPolicy ?? null,
        useSandbox: body.useSandbox ?? null,
      }),
    );

    const cacheKey = idempotencyKey ? `${callerId}:${idempotencyKey}` : "";
    if (cacheKey) {
      const existing = this.idempotencyCache.get(cacheKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new GuardrailError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency-Key "${idempotencyKey}" was already used with a different race/broadcast payload`,
          );
        }
        return await existing.promise;
      }
    }

    const executeRace = async (): Promise<SessionBroadcastResponse> => {
      const shortId = randomUUID().replaceAll("-", "").slice(0, 12);
      const raceId = `race_${shortId}`;
      const broadcastId = `bcast_${shortId}`;
      const baseTitle = (
        body.title?.trim() || body.prompt.trim().replace(/\s+/g, " ").slice(0, 64)
      ).trim();

      const provisioned: ProvisionedLaneResources[] = [];
      try {
        for (const target of normalizedTargets) {
          let worktreeId: string | null = null;
          let worktreePath: string | null = null;
          let branchName: string | null = null;
          let createdWorktree: ProvisionedLaneResources["createdWorktree"];
          let effectiveNodeId = target.nodeId;

          if (boundProject) {
            if (effectiveIsolationMode === "shared_readonly") {
              if (boundProject.nodeId === target.nodeId) {
                worktreePath = boundProject.repoPath;
                branchName = boundProject.defaultBranch;
              }
            } else {
              // Mandatory per-lane Git worktree isolation for >=2 lanes with bound project
              effectiveNodeId = boundProject.nodeId;
              const laneMode = target.worktreeMode ?? effectiveIsolationMode;
              const laneSlug = body.blindMode
                ? `lane-${target.laneIndex + 1}`
                : `lane-${target.laneIndex + 1}-${slugifyBranchSegment(`${target.provider}-${target.model}`, 28)}`;
              const branch = assertSafeGitRef(
                `race/${shortId.slice(0, 8)}/${laneSlug}`,
                "branch",
              );
              const baseRef = target.baseRef ?? boundProject.defaultBranch;

              let clonedOk = false;
              if (laneMode === "auto_isolated" || laneMode === "cow_clone") {
                try {
                  const res = await this.ctx.services.sessionFork.cloneWorktreeCow(
                    boundProject.nodeId,
                    {
                      repoPath: boundProject.repoPath,
                      sourceWorktreePath: boundProject.repoPath,
                      branch,
                      baseRef,
                      includeUncommitted: false,
                    },
                  );
                  worktreeId = res.worktree.id;
                  worktreePath = res.clone.worktreePath;
                  branchName = res.clone.branch;
                  createdWorktree = {
                    nodeId: boundProject.nodeId,
                    repoPath: res.clone.repoPath,
                    worktreePath: res.clone.worktreePath,
                    worktreeId: res.worktree.id,
                  };
                  clonedOk = true;
                } catch (err) {
                  if (laneMode === "cow_clone") {
                    // Explicit cow_clone still falls back to new_worktree per spec unless node offline
                    if (err instanceof GuardrailError && err.code === "NODE_OFFLINE") {
                      throw err;
                    }
                  }
                  clonedOk = false;
                }
              }

              if (!clonedOk) {
                const wt = await this.ctx.services.workstream.provisionProjectWorktree({
                  project: boundProject,
                  mode: "new_worktree",
                  workstreamId: effectiveWorkstreamId ?? null,
                  branch,
                  baseRef,
                  titleHint: `race-${shortId.slice(0, 6)}-l${target.laneIndex + 1}`,
                });
                worktreeId = wt.worktreeId;
                worktreePath = wt.worktreePath;
                branchName = wt.branchName;
                createdWorktree = {
                  nodeId: boundProject.nodeId,
                  repoPath: boundProject.repoPath,
                  worktreePath: wt.worktreePath,
                  worktreeId: wt.worktreeId,
                };
              }
            }
          }

          const sessionTitle = (
            isLegacyBotIds && !body.blindMode
              ? `${baseTitle} · ${target.bot.name}`
              : baseTitle
          ).slice(0, 200);
          const effectiveEffort =
            effectiveNodeId !== target.nodeId
              ? this.ctx.services.turnLifecycle.clampEffortForModel({
                  nodeId: effectiveNodeId,
                  provider: target.provider,
                  model: target.model,
                  effort: target.effort,
                })
              : target.effort;
          let session: SessionRecord;
          try {
            session = this.ctx.orchestrator.createSession({
              botId: target.bot.id,
              nodeId: effectiveNodeId,
              ...(parentSess ? { parentSessionId: parentSess.id } : {}),
              title: sessionTitle,
              source:
                effectiveIsolationMode === "shared_readonly"
                  ? "race:readonly_l0"
                  : (opts?.source ?? (parentSess ? "race:delegation" : "race")),
              ...(effectiveWorkstreamId ? { workstreamId: effectiveWorkstreamId } : {}),
              ...(boundProject ? { projectId: boundProject.id } : {}),
              ...(worktreeId ? { worktreeId } : {}),
              ...(worktreePath ? { worktreePath } : {}),
              ...(branchName ? { branchName } : {}),
              raceId,
              raceLaneId: target.laneId,
              provider: target.provider,
              model: target.model,
              effort: effectiveEffort,
            });
          } catch (err) {
            if (createdWorktree) {
              await this.ctx.nodeBridge
                .callNodeRpc(
                  createdWorktree.nodeId,
                  "worktree.remove",
                  {
                    repoPath: createdWorktree.repoPath,
                    worktreePath: createdWorktree.worktreePath,
                    force: true,
                  },
                  { priority: "normal", timeoutMs: 15_000 },
                )
                .catch(() => undefined);
              try {
                this.ctx.orchestrator.markWorktreeStatus(createdWorktree.worktreeId, "cleaned");
              } catch {
                // ignore
              }
            }
            throw err;
          }

          provisioned.push({
            target,
            session,
            createdNewSession: true,
            worktreeId,
            worktreePath,
            branchName,
            ...(createdWorktree ? { createdWorktree } : {}),
          });
        }
      } catch (err) {
        await this.rollbackProvisionedLanes(provisioned);
        throw err;
      }

      // Persist race & lanes atomically in SQLite
      let race = this.ctx.orchestrator.createRace({
        id: raceId,
        title: baseTitle,
        initialPrompt: body.prompt,
        parentSessionId: parentSess?.id ?? null,
        workstreamId: effectiveWorkstreamId ?? null,
        projectId: boundProject?.id ?? null,
        isolationMode: effectiveIsolationMode,
        blindMode: Boolean(body.blindMode),
        lanes: provisioned.map((p) => ({
          laneId: p.target.laneId,
          laneIndex: p.target.laneIndex,
          label: p.target.label,
          botId: p.target.bot.id,
          nodeId: p.session.nodeId,
          sessionId: p.session.id,
          provider: p.session.provider,
          model: p.session.model,
          effort: p.session.effort,
          worktreeId: p.worktreeId,
          worktreePath: p.worktreePath,
          branchName: p.branchName,
        })),
      });

      // Register federated race completion callback if provided
      if (body.completionCallback) {
        this.registerRaceCompletionCallback(race.id, body.completionCallback);
      }

      // Register barrier delegation batch if triggered from a parent Bot session
      let batchId: string | undefined;
      if (parentSess) {
        const batch = this.ctx.orchestrator.createDelegationBatch({
          parentSessionId: parentSess.id,
          workstreamId: effectiveWorkstreamId ?? null,
          wakePolicy: body.wakePolicy ?? "wait_all_or_error",
          expectedSessions: provisioned.map((p) => p.session.id),
        });
        batchId = batch.id;
        this.ctx.services.delegation.broadcastDelegationBatchUpdated(batch.id, "created");
      }

      for (const p of provisioned) {
        if (p.session.workstreamId) {
          this.ctx.broadcastWorkstreamUpdate(p.session.workstreamId, "session_created", {
            sessionId: p.session.id,
            raceId: race.id,
          });
        }
      }

      const laneById = new Map(race.lanes.map((l) => [l.laneId, l]));

      // Submit initial turns concurrently with idempotent `${raceId}:${laneId}` requestIds
      const perLaneResults = await Promise.all(
        provisioned.map(
          async (
            p,
          ): Promise<
            | { ok: true; item: SessionBroadcastCreatedItem }
            | { ok: false; item: SessionBroadcastErrorItem }
          > => {
            const laneRec = laneById.get(p.target.laneId);
            try {
              const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
                callerId,
                requestId: `${race.id}:${p.target.laneId}`,
                sessionId: p.session.id,
                userPrompt: body.prompt,
                cwd: (p.worktreePath || p.target.bot.homeDir) || undefined,
                artifacts: resolvedArtifacts,
                permissionLevel: effectivePermissionLevel,
                acpPermissionPolicy: body.acpPermissionPolicy,
                useSandbox: body.useSandbox ?? this.ctx.defaultUseSandbox,
              });
              const latestSession = this.ctx.orchestrator.getSession(receipt.sessionId);
              return {
                ok: true,
                item: {
                  laneId: p.target.laneId,
                  label: p.target.label,
                  blindAlias: laneRec?.blindAlias,
                  botId: p.target.bot.id,
                  botName: p.target.bot.name,
                  sessionId: receipt.sessionId,
                  runId: receipt.runId,
                  jobId: receipt.jobId,
                  status: latestSession?.status ?? "running",
                  title: latestSession?.title ?? p.session.title ?? undefined,
                  provider: latestSession?.provider ?? p.target.provider,
                  model: latestSession?.model ?? p.target.model,
                  effort: latestSession?.effort ?? p.target.effort,
                  worktreeId: p.worktreeId,
                  worktreePath: p.worktreePath,
                  branchName: p.branchName,
                },
              };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const code = err instanceof GuardrailError ? err.code : undefined;
              this.ctx.orchestrator.markRaceLaneFailed(race.id, p.target.laneId, message);
              if (batchId) {
                try {
                  this.ctx.orchestrator.recordBatchChildCompletion(batchId, p.session.id, "failed");
                } catch {
                  // ignore
                }
              }
              return {
                ok: false,
                item: {
                  laneId: p.target.laneId,
                  botId: p.target.bot.id,
                  botName: p.target.bot.name,
                  sessionId: p.session.id,
                  error: message,
                  ...(code ? { code } : {}),
                },
              };
            }
          },
        ),
      );

      const created: SessionBroadcastCreatedItem[] = [];
      const errors: SessionBroadcastErrorItem[] = [];
      for (const r of perLaneResults) {
        if (r.ok) created.push(r.item);
        else errors.push(r.item);
      }

      race = this.ctx.orchestrator.getRace(race.id) ?? race;
      this.broadcastRaceUpdated("created", race);

      return {
        broadcastId,
        raceId: race.id,
        race,
        ...(batchId ? { batchId } : {}),
        created,
        errors,
      };
    };

    const runPromise = executeRace();
    if (cacheKey) {
      if (this.idempotencyCache.size >= MAX_RACE_IDEMPOTENCY_ENTRIES) {
        const oldestKey = this.idempotencyCache.keys().next().value;
        if (oldestKey) this.idempotencyCache.delete(oldestKey);
      }
      this.idempotencyCache.set(cacheKey, { payloadHash, promise: runPromise });
    }

    try {
      return await runPromise;
    } catch (err) {
      if (cacheKey) this.idempotencyCache.delete(cacheKey);
      throw err;
    }
  }

  public async forkRace(
    sourceSessionId: string,
    rawBody: unknown,
    opts?: { callerId?: string },
  ): Promise<SessionBroadcastResponse> {
    const body = SessionRaceForkRequestSchema.parse(rawBody ?? {});
    const { source, effectiveTurn } = this.ctx.orchestrator.assertCanForkSession(
      sourceSessionId,
      body.atTurn,
    );

    const normalizedTargets = this.normalizeTargets(body.targets, {
      baseRef: body.baseRef,
    });

    const sourceProject = source.projectId
      ? this.ctx.orchestrator.getProject(source.projectId)
      : null;
    const hasGitSource = Boolean((source.worktreePath ?? sourceProject?.repoPath ?? "").trim());
    const effectiveIsolationMode: SessionRaceIsolationMode =
      body.isolationMode ?? (hasGitSource ? "auto_isolated" : "shared_readonly");

    const shouldCloneWorktree =
      hasGitSource && effectiveIsolationMode !== "shared_readonly";

    if (shouldCloneWorktree && !this.ctx.nodeBridge.isNodeConnected(source.nodeId)) {
      throw new GuardrailError(
        "NODE_OFFLINE",
        `Source session node "${source.nodeId}" is offline; cannot clone isolated worktrees for fork-race.`,
      );
    }

    let parentSess: SessionRecord | null = null;
    if (body.parentSessionId) {
      parentSess = this.ctx.orchestrator.getSession(body.parentSessionId);
      if (!parentSess) {
        throw new GuardrailError(
          "SESSION_NOT_FOUND",
          `Unknown parentSessionId: ${body.parentSessionId}`,
        );
      }
    }

    const sourcePerm = this.ctx.orchestrator.getSessionEffectivePermission(source.id);
    let effectivePermissionLevel = minPermissionLevel(sourcePerm, body.permissionLevel);
    if (effectiveIsolationMode === "shared_readonly") {
      effectivePermissionLevel = "L0";
    }

    const shortId = randomUUID().replaceAll("-", "").slice(0, 12);
    const raceId = `race_${shortId}`;
    const broadcastId = `bcast_${shortId}`;
    const baseTitle = (
      body.title?.trim() ||
      body.prompt?.trim().replace(/\s+/g, " ").slice(0, 56) ||
      `${source.title?.trim() || source.id} (Fork @ T${effectiveTurn})`
    ).trim();

    const provisioned: ProvisionedLaneResources[] = [];
    try {
      for (const target of normalizedTargets) {
        const laneSlug = body.blindMode
          ? `fork-l${target.laneIndex + 1}`
          : `fork-l${target.laneIndex + 1}-${slugifyBranchSegment(`${target.provider}-${target.model}`, 24)}`;
        const branch = assertSafeGitRef(
          `race/${shortId.slice(0, 8)}/${laneSlug}`,
          "branch",
        );

        let forkRes;
        try {
          forkRes = await this.ctx.services.sessionFork.forkSession(source.id, {
            atTurn: effectiveTurn,
            title: baseTitle.slice(0, 200),
            cloneWorktree: shouldCloneWorktree,
            ...(shouldCloneWorktree ? { newBranch: branch } : {}),
            includeUncommitted: body.includeUncommitted,
            provider: target.provider,
            model: target.model,
            effort: target.effort,
          });
        } catch (err) {
          // If CoW clone fails for a project repo in auto_isolated mode, fallback to standard worktree + continuity fork
          if (
            shouldCloneWorktree &&
            sourceProject &&
            effectiveIsolationMode !== "cow_clone" &&
            !(err instanceof GuardrailError && err.code === "NODE_OFFLINE")
          ) {
            const wt = await this.ctx.services.workstream.provisionProjectWorktree({
              project: sourceProject,
              mode: "new_worktree",
              workstreamId: source.workstreamId ?? null,
              branch,
              baseRef: target.baseRef ?? sourceProject.defaultBranch,
              titleHint: `race-fork-${shortId.slice(0, 6)}-l${target.laneIndex + 1}`,
            });
            try {
              const fallbackFork = await this.ctx.services.sessionFork.forkSession(source.id, {
                atTurn: effectiveTurn,
                title: baseTitle.slice(0, 200),
                cloneWorktree: false,
                includeUncommitted: false,
                provider: target.provider,
                model: target.model,
                effort: target.effort,
              });
              this.ctx.orchestrator.updateSession(fallbackFork.session.id, {
                projectId: sourceProject.id,
                worktreeId: wt.worktreeId,
                worktreePath: wt.worktreePath,
                branchName: wt.branchName,
                repoPath: sourceProject.repoPath,
              });
              const refreshed = this.ctx.orchestrator.getSession(fallbackFork.session.id)!;
              forkRes = {
                ...fallbackFork,
                session: refreshed,
                worktree: wt.worktreeRecord,
              };
            } catch (fallbackErr) {
              await this.ctx.nodeBridge
                .callNodeRpc(
                  sourceProject.nodeId,
                  "worktree.remove",
                  { repoPath: sourceProject.repoPath, worktreePath: wt.worktreePath, force: true },
                  { priority: "normal", timeoutMs: 15_000 },
                )
                .catch(() => undefined);
              this.ctx.orchestrator.markWorktreeStatus(wt.worktreeId, "cleaned");
              throw fallbackErr;
            }
          } else {
            throw err;
          }
        }

        const createdWorktree =
          shouldCloneWorktree && forkRes.worktree && forkRes.session.worktreePath
            ? {
                nodeId: forkRes.session.nodeId,
                repoPath: forkRes.worktree.repoPath,
                worktreePath: forkRes.session.worktreePath,
                worktreeId: forkRes.worktree.id,
              }
            : undefined;

        provisioned.push({
          target,
          session: forkRes.session,
          createdNewSession: true,
          worktreeId: forkRes.session.worktreeId,
          worktreePath: forkRes.session.worktreePath,
          branchName: forkRes.session.branchName,
          ...(createdWorktree ? { createdWorktree } : {}),
        });
      }
    } catch (err) {
      await this.rollbackProvisionedLanes(provisioned);
      throw err;
    }

    let race = this.ctx.orchestrator.createRace({
      id: raceId,
      title: baseTitle,
      initialPrompt: body.prompt?.trim() ?? "",
      sourceSessionId: source.id,
      sourceTurnIndex: effectiveTurn,
      parentSessionId: parentSess?.id ?? null,
      workstreamId: source.workstreamId ?? null,
      projectId: source.projectId ?? null,
      isolationMode: effectiveIsolationMode,
      blindMode: Boolean(body.blindMode),
      lanes: provisioned.map((p) => ({
        laneId: p.target.laneId,
        laneIndex: p.target.laneIndex,
        label: p.target.label,
        botId: p.session.botId,
        nodeId: p.session.nodeId,
        sessionId: p.session.id,
        provider: p.session.provider,
        model: p.session.model,
        effort: p.session.effort,
        worktreeId: p.worktreeId,
        worktreePath: p.worktreePath,
        branchName: p.branchName,
      })),
    });

    const created: SessionBroadcastCreatedItem[] = [];
    const errors: SessionBroadcastErrorItem[] = [];
    const laneById = new Map(race.lanes.map((l) => [l.laneId, l]));

    if (body.prompt?.trim()) {
      const callerId = opts?.callerId?.trim() || "fork_race";
      const results = await Promise.all(
        provisioned.map(async (p) => {
          const laneRec = laneById.get(p.target.laneId);
          try {
            const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
              callerId,
              requestId: `${race.id}:${p.target.laneId}`,
              sessionId: p.session.id,
              userPrompt: body.prompt!.trim(),
              cwd: (p.worktreePath || p.target.bot.homeDir) || undefined,
              permissionLevel: effectivePermissionLevel,
              acpPermissionPolicy: body.acpPermissionPolicy,
              useSandbox: body.useSandbox ?? this.ctx.defaultUseSandbox,
            });
            const latest = this.ctx.orchestrator.getSession(receipt.sessionId);
            return {
              ok: true as const,
              item: {
                laneId: p.target.laneId,
                label: p.target.label,
                blindAlias: laneRec?.blindAlias,
                botId: p.session.botId,
                botName: p.target.bot.name,
                sessionId: receipt.sessionId,
                runId: receipt.runId,
                jobId: receipt.jobId,
                status: latest?.status ?? "running",
                title: latest?.title ?? p.session.title ?? undefined,
                provider: latest?.provider ?? p.session.provider,
                model: latest?.model ?? p.session.model,
                effort: latest?.effort ?? p.session.effort,
                worktreeId: p.worktreeId,
                worktreePath: p.worktreePath,
                branchName: p.branchName,
              },
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.ctx.orchestrator.markRaceLaneFailed(race.id, p.target.laneId, message);
            return {
              ok: false as const,
              item: {
                laneId: p.target.laneId,
                botId: p.session.botId,
                botName: p.target.bot.name,
                sessionId: p.session.id,
                error: message,
                ...(err instanceof GuardrailError ? { code: err.code } : {}),
              },
            };
          }
        }),
      );
      for (const r of results) {
        if (r.ok) created.push(r.item);
        else errors.push(r.item);
      }
    } else {
      // Forked without immediate prompt: mark race completed (idle) and return forked lane items
      this.ctx.orchestrator.updateRaceStatus(race.id, "completed");
      for (const p of provisioned) {
        const laneRec = laneById.get(p.target.laneId);
        created.push({
          laneId: p.target.laneId,
          label: p.target.label,
          blindAlias: laneRec?.blindAlias,
          botId: p.session.botId,
          botName: p.target.bot.name,
          sessionId: p.session.id,
          runId: `fork_${p.session.id}`,
          jobId: `fork_${p.session.id}`,
          status: p.session.status,
          title: p.session.title ?? undefined,
          provider: p.session.provider,
          model: p.session.model,
          effort: p.session.effort,
          worktreeId: p.worktreeId,
          worktreePath: p.worktreePath,
          branchName: p.branchName,
        });
      }
    }

    race = this.ctx.orchestrator.getRace(race.id) ?? race;
    this.broadcastRaceUpdated("created", race);

    return {
      broadcastId,
      raceId: race.id,
      race,
      created,
      errors,
    };
  }

  public getRace(raceId: string): SessionRaceRecord | null {
    return this.ctx.orchestrator.getRace(raceId);
  }

  public listRaces(filter?: {
    parentSessionId?: string;
    workstreamId?: string;
    status?: "running" | "completed" | "decided" | "archived" | "all";
    limit?: number;
  }): SessionRaceRecord[] {
    return this.ctx.orchestrator.listRaces(filter);
  }

  public async followupRace(
    raceId: string,
    rawBody: unknown,
    opts?: { callerId?: string; reqBaseUrl?: string; defaultPermissionLevel?: PermissionLevel },
  ): Promise<SessionRaceFollowupResponse> {
    const race = this.ctx.orchestrator.getRace(raceId);
    if (!race) {
      throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
    }
    const body = SessionRaceFollowupRequestSchema.parse(rawBody ?? {});
    const reqBaseUrl = opts?.reqBaseUrl ?? this.ctx.getBaseUrl();
    const resolvedArtifacts = this.ctx.services.turnLifecycle.resolveTurnArtifacts(
      body.artifacts,
      reqBaseUrl,
    );

    const requestedLaneIds = body.laneIds && body.laneIds.length > 0 ? new Set(body.laneIds) : null;
    const dispatched: SessionRaceFollowupResponse["dispatched"] = [];
    const skipped: SessionRaceFollowupResponse["skipped"] = [];
    const errors: SessionRaceFollowupResponse["errors"] = [];

    const effectivePermissionLevel =
      race.isolationMode === "shared_readonly"
        ? "L0"
        : minPermissionLevel(opts?.defaultPermissionLevel, body.permissionLevel);

    const followupBatchNonce = randomUUID().slice(0, 8);
    const callerId = opts?.callerId?.trim() || "race_followup";

    await Promise.all(
      race.lanes.map(async (lane) => {
        if (requestedLaneIds && !requestedLaneIds.has(lane.laneId)) {
          return;
        }
        if (lane.status === "eliminated") {
          skipped.push({
            laneId: lane.laneId,
            sessionId: lane.sessionId,
            reason: "lane_eliminated",
          });
          return;
        }
        const sess = this.ctx.orchestrator.getSession(lane.sessionId);
        if (!sess || sess.archived || sess.status === "closed") {
          skipped.push({
            laneId: lane.laneId,
            sessionId: lane.sessionId,
            reason: !sess ? "session_missing" : sess.archived ? "session_archived" : "session_closed",
          });
          return;
        }
        const bot = this.ctx.orchestrator.getBot(lane.botId);
        const cwd =
          sess.worktreePath?.trim() ||
          bot?.homeDir?.trim() ||
          this.ctx.defaultCwd ||
          process.cwd();

        try {
          const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
            callerId,
            requestId: `${race.id}:fu:${followupBatchNonce}:${lane.laneId}`,
            sessionId: lane.sessionId,
            userPrompt: body.prompt,
            cwd,
            artifacts: resolvedArtifacts,
            permissionLevel: effectivePermissionLevel,
            acpPermissionPolicy: body.acpPermissionPolicy,
            useSandbox: body.useSandbox ?? this.ctx.defaultUseSandbox,
          });
          dispatched.push({
            laneId: lane.laneId,
            sessionId: receipt.sessionId,
            runId: receipt.runId,
            jobId: receipt.jobId,
            status: "running",
          });
        } catch (err) {
          errors.push({
            laneId: lane.laneId,
            sessionId: lane.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    if (dispatched.length > 0 && race.status !== "decided") {
      this.ctx.orchestrator.updateRaceStatus(race.id, "running");
    }
    const updatedRace = this.ctx.orchestrator.getRace(race.id) ?? race;
    this.broadcastRaceUpdated("followup", updatedRace);

    return {
      raceId: race.id,
      dispatched,
      skipped,
      errors,
    };
  }

  public async eliminateLane(
    raceId: string,
    laneId: string,
    rawBody?: unknown,
  ): Promise<{ ok: true; race: SessionRaceRecord; cancelledActiveRun: boolean; cleanedWorktree: boolean }> {
    const race = this.ctx.orchestrator.getRace(raceId);
    if (!race) {
      throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
    }
    const lane = race.lanes.find((l) => l.laneId === laneId);
    if (!lane) {
      throw new GuardrailError("RACE_LANE_NOT_FOUND", `Unknown lane "${laneId}" in race "${raceId}"`);
    }
    const body = SessionRaceEliminateRequestSchema.parse(rawBody ?? {});

    // 1. Cancel any active run on this lane immediately
    let cancelledActiveRun = false;
    const cancelRes = this.ctx.orchestrator.cancelSessionTree(
      lane.sessionId,
      body.reason?.trim() || "race_lane_eliminated",
    );
    if (cancelRes.cancelledSessionIds.length > 0) {
      cancelledActiveRun = true;
      await this.ctx.outbox.drainLane("control").catch(() => undefined);
    }

    // 2. Optionally clean up isolated lane worktree (never touch shared main project repoPath!)
    let cleanedWorktree = false;
    if (body.cleanupWorktree && lane.worktreeId && lane.worktreePath) {
      const wt = this.ctx.orchestrator.getWorktree(lane.worktreeId);
      const proj = race.projectId ? this.ctx.orchestrator.getProject(race.projectId) : null;
      const node = this.ctx.orchestrator.getNode(lane.nodeId);
      const isMainCheckout =
        Boolean(proj && node) &&
        normalizeRemotePath(node!.platform, lane.worktreePath) ===
          normalizeRemotePath(node!.platform, proj!.repoPath);
      if (wt && !isMainCheckout && this.ctx.nodeBridge.isNodeConnected(lane.nodeId)) {
        try {
          await this.ctx.nodeBridge.callNodeRpc(
            lane.nodeId,
            "worktree.remove",
            {
              repoPath: wt.repoPath,
              worktreePath: wt.worktreePath,
              force: true,
            },
            { priority: "normal", timeoutMs: 20_000 },
          );
          this.ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
          cleanedWorktree = true;
        } catch {
          // Best-effort cleanup
        }
      }
    }

    // 3. Persist lane elimination and broadcast live WS update
    const updatedRace = this.ctx.orchestrator.markRaceLaneEliminated(
      raceId,
      laneId,
      body.reason,
    );
    this.broadcastRaceUpdated("eliminated", updatedRace, { laneId });

    // Trigger any parent wakeup if this was the last running lane
    this.maybeDeliverRaceCompletionCallback(updatedRace);

    return {
      ok: true,
      race: updatedRace,
      cancelledActiveRun,
      cleanedWorktree,
    };
  }

  public revealBlindMode(raceId: string): SessionRaceRecord {
    const race = this.ctx.orchestrator.revealRaceBlindMode(raceId);
    this.broadcastRaceUpdated("revealed", race);
    return race;
  }

  public async getRaceDiffs(
    raceId: string,
    opts?: { baseRef?: string; mode?: WorktreeLiveDiffMode },
  ): Promise<SessionRaceDiffsResponse> {
    const race = this.ctx.orchestrator.getRace(raceId);
    if (!race) {
      throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
    }
    const project = race.projectId ? this.ctx.orchestrator.getProject(race.projectId) : null;
    const requestedBase = opts?.baseRef?.trim()
      ? assertSafeGitRef(opts.baseRef.trim(), "baseRef")
      : undefined;
    const mode: WorktreeLiveDiffMode = opts?.mode ?? "working_tree";

    const lanes: SessionRaceLaneDiff[] = await Promise.all(
      race.lanes.map(async (lane): Promise<SessionRaceLaneDiff> => {
        const wt = lane.worktreeId ? this.ctx.orchestrator.getWorktree(lane.worktreeId) : null;
        const effectiveBase = requestedBase ?? wt?.baseRef ?? project?.defaultBranch ?? null;
        if (!lane.worktreePath) {
          return {
            laneId: lane.laneId,
            laneIndex: lane.laneIndex,
            label: lane.label,
            blindAlias: lane.blindAlias,
            sessionId: lane.sessionId,
            status: lane.status,
            worktreePath: null,
            branchName: lane.branchName,
            baseRef: effectiveBase,
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            truncated: false,
            diff: "",
            files: [],
            error: null,
          };
        }
        if (!this.ctx.nodeBridge.isNodeConnected(lane.nodeId)) {
          return {
            laneId: lane.laneId,
            laneIndex: lane.laneIndex,
            label: lane.label,
            blindAlias: lane.blindAlias,
            sessionId: lane.sessionId,
            status: lane.status,
            worktreePath: lane.worktreePath,
            branchName: lane.branchName,
            baseRef: effectiveBase,
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            truncated: false,
            diff: "",
            files: [],
            error: `Node "${lane.nodeId}" is offline`,
          };
        }

        try {
          const effectiveMode: WorktreeLiveDiffMode =
            mode === "vs_base" && effectiveBase ? "vs_base" : mode;
          const live = await this.ctx.nodeBridge.callNodeRpc<WorktreeLiveDiffResult>(
            lane.nodeId,
            "worktree.live_diff",
            {
              worktreePath: lane.worktreePath,
              mode: effectiveMode,
              ...(effectiveBase ? { baseRef: effectiveBase } : {}),
            },
            { priority: "normal", timeoutMs: 20_000 },
          );
          const rawDiff = typeof live?.diff === "string" ? live.diff : "";
          const parsed = parseUnifiedDiffFiles(rawDiff);
          return {
            laneId: lane.laneId,
            laneIndex: lane.laneIndex,
            label: lane.label,
            blindAlias: lane.blindAlias,
            sessionId: lane.sessionId,
            status: lane.status,
            worktreePath: lane.worktreePath,
            branchName: lane.branchName,
            baseRef: live?.baseRef ?? effectiveBase,
            filesChanged: parsed.files.length,
            additions: parsed.additions,
            deletions: parsed.deletions,
            truncated: Boolean(live?.truncated),
            diff: rawDiff,
            files: parsed.files,
            error: null,
          };
        } catch (err) {
          return {
            laneId: lane.laneId,
            laneIndex: lane.laneIndex,
            label: lane.label,
            blindAlias: lane.blindAlias,
            sessionId: lane.sessionId,
            status: lane.status,
            worktreePath: lane.worktreePath,
            branchName: lane.branchName,
            baseRef: effectiveBase,
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            truncated: false,
            diff: "",
            files: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    return {
      raceId: race.id,
      baseRef: requestedBase ?? project?.defaultBranch ?? null,
      generatedAt: Date.now(),
      lanes,
    };
  }

  public async selectWinner(
    raceId: string,
    rawBody: unknown,
  ): Promise<SessionRaceWinnerResponse> {
    const body = SessionRaceWinnerRequestSchema.parse(rawBody ?? {});
    const decided = this.ctx.orchestrator.selectRaceWinner(raceId, body.laneId, {
      revealBlind: body.revealBlind,
    });

    const project = decided.projectId ? this.ctx.orchestrator.getProject(decided.projectId) : null;
    const archivedSessionIds: string[] = [];
    const cleanedWorktreeIds: string[] = [];
    const cleanupWarnings: string[] = [];

    for (const lane of decided.lanes) {
      if (lane.laneId === body.laneId) continue;

      // Cancel any in-flight loser turn
      try {
        const cancelRes = this.ctx.orchestrator.cancelSessionTree(
          lane.sessionId,
          `race_winner_selected:${body.laneId}`,
        );
        if (cancelRes.cancelledSessionIds.length > 0) {
          await this.ctx.outbox.drainLane("control").catch(() => undefined);
        }
      } catch {
        // ignore cancel errors on idle loser sessions
      }

      if (body.archiveLosers) {
        try {
          const updated = this.ctx.orchestrator.updateSession(lane.sessionId, { archived: true });
          if (updated) {
            archivedSessionIds.push(lane.sessionId);
          }
        } catch (err) {
          cleanupWarnings.push(
            `Failed to archive loser session ${lane.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (body.cleanupLoserWorktrees && lane.worktreeId && lane.worktreePath) {
        const wt = this.ctx.orchestrator.getWorktree(lane.worktreeId);
        const node = this.ctx.orchestrator.getNode(lane.nodeId);
        const isMainCheckout =
          Boolean(project && node) &&
          normalizeRemotePath(node!.platform, lane.worktreePath) ===
            normalizeRemotePath(node!.platform, project!.repoPath);

        if (wt && wt.status !== "cleaned" && !isMainCheckout) {
          if (!this.ctx.nodeBridge.isNodeConnected(lane.nodeId)) {
            cleanupWarnings.push(
              `Skipped worktree cleanup for lane ${lane.laneId}: node "${lane.nodeId}" offline`,
            );
          } else {
            try {
              await this.ctx.nodeBridge.callNodeRpc(
                lane.nodeId,
                "worktree.remove",
                {
                  repoPath: wt.repoPath,
                  worktreePath: wt.worktreePath,
                  force: true,
                },
                { priority: "normal", timeoutMs: 25_000 },
              );
              this.ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
              cleanedWorktreeIds.push(wt.id);
            } catch (err) {
              cleanupWarnings.push(
                `Failed to clean worktree ${wt.id} for lane ${lane.laneId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      }
    }

    const refreshed = this.ctx.orchestrator.getRace(decided.id) ?? decided;
    this.broadcastRaceUpdated("winner_selected", refreshed, { laneId: body.laneId });
    this.maybeDeliverRaceCompletionCallback(refreshed);

    return {
      ok: true,
      race: refreshed,
      archivedSessionIds,
      cleanedWorktreeIds,
      ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
    };
  }

  public registerRaceCompletionCallback(
    raceId: string,
    cb: SessionCompletionCallbackInput,
  ): void {
    if (!isSafeFederationHttpUrl(cb.url) || !cb.token.trim()) return;
    this.raceCompletionCallbacks.set(raceId, {
      url: cb.url.trim(),
      token: cb.token.trim(),
      terminalDelivered: false,
    });
  }

  public handleSessionEventForRace(sessionId: string, kind: string): void {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess?.raceId) return;
    const race = this.ctx.orchestrator.recomputeRaceStatus(sess.raceId);
    if (!race) return;

    this.broadcastRaceUpdated("lane_updated", race, { laneId: sess.raceLaneId ?? null });

    if (
      kind === "assistant_final" ||
      kind === "error" ||
      kind === "cancelled" ||
      kind === "job_state"
    ) {
      this.maybeDeliverRaceCompletionCallback(race);
    }
  }

  private maybeDeliverRaceCompletionCallback(race: SessionRaceRecord): void {
    const cb = this.raceCompletionCallbacks.get(race.id);
    if (!cb || cb.terminalDelivered || !cb.token) return;

    const totalSteps = race.lanes.reduce((acc, l) => acc + (l.stepCount ?? 0), 0);
    const isTerminal = race.status === "completed" || race.status === "decided";

    const lines = [
      `Race "${redactSecrets(race.title)}" (${race.lanes.length} lanes, status=${race.status}, isolation=${race.isolationMode}):`,
      ...race.lanes.map((l, idx) => {
        const name = race.blindMode && !race.blindRevealedAt ? l.blindAlias : l.label;
        const tok = (l.totalInputTokens ?? 0) + (l.totalOutputTokens ?? 0);
        const sec = Math.round((l.elapsedMs ?? 0) / 100) / 10;
        const filesPart =
          typeof l.filesChanged === "number" ? `, files=${l.filesChanged}` : "";
        const preview = l.finalResponsePreview
          ? ` — ${redactSecrets(l.finalResponsePreview).replace(/\s+/g, " ").slice(0, 120)}`
          : "";
        return `${idx + 1}. [${l.status}/${l.sessionStatus ?? "idle"}] ${redactSecrets(name)} (${sec}s, ${tok} tok${filesPart})${preview}`;
      }),
    ];

    const allFailed =
      isTerminal &&
      race.lanes.length > 0 &&
      race.lanes.every((l) => l.status === "failed" || (l.errorCount ?? 0) > 0);
    const status = isTerminal ? (allFailed ? "failed" : "completed") : "running";

    const tokenToUse = cb.token;
    if (isTerminal) {
      cb.terminalDelivered = true;
      cb.token = "";
      this.raceCompletionCallbacks.delete(race.id);
    }

    void federationHttpRequest(cb.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokenToUse}`,
      },
      body: JSON.stringify({
        status,
        stepCount: totalSteps,
        summary: lines.join("\n").slice(0, 2000),
      }),
    }).catch(() => undefined);
  }
}
