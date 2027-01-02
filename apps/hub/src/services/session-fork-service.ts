import { randomUUID } from "node:crypto";
import { GuardrailError, type SessionRecord } from "@nous/core-engine";
import {
  isNousHubMcpServerName,
  isReservedMcpServerName,
  SessionForkRequestSchema,
  WorktreeCloneCowParamsSchema,
  type CowStrategy,
  type SessionForkResponse,
  type SessionForkRpcResult,
  type SessionForkStrategy,
  type WorktreeCloneCowResult,
  type WorktreeRecord,
} from "@nous/protocol";
import type { HubContext, SessionForkServiceFacade } from "../context.js";
import {
  assertSafeGitRef,
  dirnameRemotePath,
  hasGitPathSegment,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
  joinRemotePath,
  normalizeRemotePath,
  slugifyBranchSegment,
} from "../utils/path-git.js";

function deriveDefaultCloneTargetPath(params: {
  platform: string;
  allowedRoots: string[];
  repoOrSourcePath: string;
  labelHint: string;
  branch: string;
}): string {
  const { platform, allowedRoots, repoOrSourcePath, labelHint, branch } = params;
  const parentDir = dirnameRemotePath(platform, repoOrSourcePath);
  const folder = `${slugifyBranchSegment(labelHint)}-${slugifyBranchSegment(branch)}`;
  if (isUnderRemoteRoot(platform, parentDir, allowedRoots)) {
    return joinRemotePath(platform, parentDir, ".nous-worktrees", folder);
  }
  return joinRemotePath(platform, repoOrSourcePath, ".nous-worktrees", folder);
}

export class SessionForkService implements SessionForkServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public async cloneWorktreeCow(
    nodeId: string,
    rawBody: unknown,
  ): Promise<{ worktree: WorktreeRecord; clone: WorktreeCloneCowResult }> {
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${nodeId}`);
    }
    if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
      throw new GuardrailError(
        "NODE_OFFLINE",
        `Target node "${nodeId}" is offline; cannot clone worktree.`,
      );
    }

    const parsed = WorktreeCloneCowParamsSchema.parse(rawBody);
    const safeBranch = assertSafeGitRef(parsed.branch, "branch");
    const safeBaseRef = parsed.baseRef ? assertSafeGitRef(parsed.baseRef, "baseRef") : undefined;
    const safeCheckpointRef = parsed.checkpointRef
      ? assertSafeGitRef(parsed.checkpointRef, "checkpointRef")
      : undefined;

    const assertNodePathSafe = (p: string, label: string): void => {
      if (hasGitPathSegment(p) || hasGitPathSegment(normalizeRemotePath(node.platform, p))) {
        throw new GuardrailError(
          "INVALID_PATH",
          `${label} "${p}" contains a disallowed .git path segment.`,
        );
      }
      if (
        !isPathPlatformCompatible(node.platform, p) ||
        (node.allowedRoots.length > 0 && !isUnderRemoteRoot(node.platform, p, node.allowedRoots))
      ) {
        throw new GuardrailError(
          "PATH_OUTSIDE_ALLOWED_ROOTS",
          `${label} "${p}" is outside allowedRoots for node "${node.id}".`,
        );
      }
    };

    assertNodePathSafe(parsed.sourceWorktreePath, "sourceWorktreePath");
    if (parsed.repoPath) {
      assertNodePathSafe(parsed.repoPath, "repoPath");
    }

    const sourceBaseName =
      normalizeRemotePath(node.platform, parsed.sourceWorktreePath)
        .split(/[\\/]+/)
        .filter(Boolean)
        .pop() ?? "worktree";

    const targetWorktreePath = parsed.targetWorktreePath?.trim()
      ? parsed.targetWorktreePath.trim()
      : deriveDefaultCloneTargetPath({
          platform: node.platform,
          allowedRoots: node.allowedRoots,
          repoOrSourcePath: parsed.repoPath?.trim() || parsed.sourceWorktreePath,
          labelHint: sourceBaseName,
          branch: safeBranch,
        });

    assertNodePathSafe(targetWorktreePath, "targetWorktreePath");

    const cloned = await this.ctx.nodeBridge.callNodeRpc<WorktreeCloneCowResult>(
      nodeId,
      "worktree.clone_cow",
      {
        ...(parsed.repoPath ? { repoPath: parsed.repoPath } : {}),
        sourceWorktreePath: parsed.sourceWorktreePath,
        targetWorktreePath,
        branch: safeBranch,
        ...(safeBaseRef ? { baseRef: safeBaseRef } : {}),
        ...(safeCheckpointRef ? { checkpointRef: safeCheckpointRef } : {}),
        includeUncommitted: parsed.includeUncommitted,
        ...(parsed.includePaths ? { includePaths: parsed.includePaths } : {}),
        ...(parsed.copyCheckpointsFromSessionId
          ? { copyCheckpointsFromSessionId: parsed.copyCheckpointsFromSessionId }
          : {}),
        ...(parsed.copyCheckpointsToSessionId
          ? { copyCheckpointsToSessionId: parsed.copyCheckpointsToSessionId }
          : {}),
        ...(parsed.copyCheckpointsUpToTurn !== undefined
          ? { copyCheckpointsUpToTurn: parsed.copyCheckpointsUpToTurn }
          : {}),
      },
      { priority: "normal", timeoutMs: 120_000 },
    );

    const normSource = normalizeRemotePath(node.platform, parsed.sourceWorktreePath);
    const matchedSource = this.ctx.orchestrator
      .listWorktrees({ nodeId, status: "active" })
      .find((w) => normalizeRemotePath(node.platform, w.worktreePath) === normSource);

    const cowStrategy: CowStrategy =
      cloned.cowStrategy === "apfs" || cloned.cowStrategy === "reflink"
        ? cloned.cowStrategy
        : "none";

    const worktree = this.ctx.orchestrator.recordWorktree({
      nodeId,
      projectId: matchedSource?.projectId ?? null,
      workstreamId: matchedSource?.workstreamId ?? null,
      repoPath: cloned.repoPath,
      worktreePath: cloned.worktreePath,
      branch: cloned.branch,
      baseRef: cloned.baseRef,
      cowStrategy,
      clonedFromWorktreeId: matchedSource?.id ?? null,
      status: "active",
    });

    return { worktree, clone: cloned };
  }

  public async forkSession(
    sessionId: string,
    rawBody: unknown,
  ): Promise<SessionForkResponse & { session: SessionRecord }> {
    const body = SessionForkRequestSchema.parse(rawBody ?? {});
    const { source, bot, effectiveTurn } = this.ctx.orchestrator.assertCanForkSession(
      sessionId,
      body.atTurn,
    );

    const newSessionId = `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const project = source.projectId ? this.ctx.orchestrator.getProject(source.projectId) : null;
    const targetProvider = body.provider?.trim() || source.provider;
    const targetModel = body.model?.trim() || source.model;
    const providerChanged = targetProvider !== source.provider;

    let worktreeRecord: WorktreeRecord | undefined;
    let worktreeInfo: WorktreeCloneCowResult | undefined;
    let targetWorktreeId: string | null = source.worktreeId;
    let targetWorktreePath: string | null = source.worktreePath;
    let targetBranchName: string | null = source.branchName;
    let copiedCheckpoints = 0;

    // Step 1: Optional CoW worktree cloning & zero-copy checkpoint reuse
    if (body.cloneWorktree) {
      const sourceWorktreePath = (source.worktreePath ?? project?.repoPath ?? "").trim();
      if (!sourceWorktreePath) {
        throw new GuardrailError(
          "MISSING_WORKTREE_PATH",
          `Session "${source.id}" has no bound worktree or project repository to clone.`,
        );
      }
      const node = this.ctx.orchestrator.getNode(source.nodeId);
      if (!node) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${source.nodeId}`);
      }
      if (!this.ctx.nodeBridge.isNodeConnected(source.nodeId)) {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${source.nodeId}" is offline; cannot clone worktree for fork.`,
        );
      }

      const newBranch = assertSafeGitRef(
        body.newBranch?.trim() ||
          `fork/${slugifyBranchSegment(source.title ?? source.id)}-t${effectiveTurn}-${newSessionId.slice(-6)}`,
        "newBranch",
      );

      let checkpointRef: string | undefined;
      if (effectiveTurn < source.turnCount) {
        if (effectiveTurn === 0) {
          checkpointRef = "HEAD";
        } else {
          const cp = this.ctx.orchestrator.getLatestCheckpointForTurn(source.id, effectiveTurn);
          if (cp?.refName) {
            checkpointRef = assertSafeGitRef(cp.refName, "checkpointRef");
          }
        }
      }

      const assertPathOk = (p: string, label: string): void => {
        if (hasGitPathSegment(p) || hasGitPathSegment(normalizeRemotePath(node.platform, p))) {
          throw new GuardrailError(
            "INVALID_PATH",
            `${label} "${p}" contains a disallowed .git path segment.`,
          );
        }
        if (
          !isPathPlatformCompatible(node.platform, p) ||
          (node.allowedRoots.length > 0 && !isUnderRemoteRoot(node.platform, p, node.allowedRoots))
        ) {
          throw new GuardrailError(
            "PATH_OUTSIDE_ALLOWED_ROOTS",
            `${label} "${p}" is outside allowedRoots for node "${node.id}".`,
          );
        }
      };

      assertPathOk(sourceWorktreePath, "sourceWorktreePath");
      if (project?.repoPath) {
        assertPathOk(project.repoPath, "repoPath");
      }

      const resolvedTargetPath = body.targetWorktreePath?.trim()
        ? body.targetWorktreePath.trim()
        : deriveDefaultCloneTargetPath({
            platform: node.platform,
            allowedRoots: node.allowedRoots,
            repoOrSourcePath: project?.repoPath ?? sourceWorktreePath,
            labelHint: project?.name ?? source.title ?? source.id,
            branch: newBranch,
          });
      assertPathOk(resolvedTargetPath, "targetWorktreePath");

      const cloned = await this.ctx.nodeBridge.callNodeRpc<WorktreeCloneCowResult>(
        source.nodeId,
        "worktree.clone_cow",
        {
          ...(project?.repoPath ? { repoPath: project.repoPath } : {}),
          sourceWorktreePath,
          targetWorktreePath: resolvedTargetPath,
          branch: newBranch,
          ...(checkpointRef ? { checkpointRef } : {}),
          includeUncommitted: body.includeUncommitted,
          copyCheckpointsFromSessionId: source.id,
          copyCheckpointsToSessionId: newSessionId,
          copyCheckpointsUpToTurn: effectiveTurn,
        },
        { priority: "normal", timeoutMs: 120_000 },
      );

      let activeWorkstreamId: string | null = null;
      if (source.workstreamId) {
        const ws = this.ctx.orchestrator.getWorkstream(source.workstreamId);
        if (ws && ws.status !== "archived") {
          activeWorkstreamId = ws.id;
        }
      }

      const cowStrategy: CowStrategy =
        cloned.cowStrategy === "apfs" || cloned.cowStrategy === "reflink"
          ? cloned.cowStrategy
          : "none";

      worktreeRecord = this.ctx.orchestrator.recordWorktree({
        nodeId: source.nodeId,
        projectId: source.projectId ?? null,
        workstreamId: activeWorkstreamId,
        repoPath: cloned.repoPath,
        worktreePath: cloned.worktreePath,
        branch: cloned.branch,
        baseRef: cloned.baseRef,
        cowStrategy,
        clonedFromWorktreeId: source.worktreeId ?? null,
        status: "active",
      });

      worktreeInfo = cloned;
      targetWorktreeId = worktreeRecord.id;
      targetWorktreePath = cloned.worktreePath;
      targetBranchName = cloned.branch;
      copiedCheckpoints = cloned.copiedCheckpoints ?? 0;
    } else if (
      source.worktreePath &&
      effectiveTurn > 0 &&
      this.ctx.nodeBridge.isNodeConnected(source.nodeId)
    ) {
      const cpRes = await this.ctx.nodeBridge
        .callNodeRpc<{ copiedCount?: number }>(
          source.nodeId,
          "worktree.copy_checkpoints",
          {
            repoPath: source.worktreePath,
            fromSessionId: source.id,
            toSessionId: newSessionId,
            upToTurn: effectiveTurn,
          },
          { priority: "normal", timeoutMs: 20_000 },
        )
        .catch(() => ({ copiedCount: 0 }));
      copiedCheckpoints = Math.max(0, Math.trunc(cpRes?.copiedCount ?? 0));
    }

    // Step 2: Native ACP `session/fork` when eligible (same provider, live nativeSessionRef, latest turn, node online)
    let strategy: SessionForkStrategy = "continuity_brief";
    let forkedNativeSessionRef: string | null = null;

    const canAttemptNativeFork =
      !providerChanged &&
      Boolean(source.nativeSessionRef?.trim()) &&
      effectiveTurn === source.turnCount &&
      this.ctx.nodeBridge.isNodeConnected(source.nodeId);

    if (canAttemptNativeFork) {
      const sourceCwd = (source.worktreePath ?? project?.repoPath ?? bot.homeDir).trim();
      const targetCwd = (targetWorktreePath ?? sourceCwd).trim();
      const effectivePermission = this.ctx.orchestrator.getSessionEffectivePermission(source.id);
      const mcpServers = [
        ...this.ctx.staticMcpServers.filter(
          (srv) => !isNousHubMcpServerName(srv.name) && !isReservedMcpServerName(srv.name),
        ),
        ...bot.mcpServers.filter(
          (srv) => !isNousHubMcpServerName(srv.name) && !isReservedMcpServerName(srv.name),
        ),
        this.ctx.services.turnLifecycle.buildSessionMcpConfig(newSessionId),
      ];
      let compiledSystemPrompt: string | undefined;
      try {
        const botTarget = this.ctx.services.knowledge.resolveSessionBotTarget(source.id);
        const compiled = this.ctx.knowledge.compileTurnContext(botTarget);
        const workstreamSection = this.ctx.services.workstream.buildActiveWorkstreamContext(source);
        const combined = workstreamSection
          ? `${compiled.systemPromptSection}\n\n${workstreamSection}`
          : compiled.systemPromptSection;
        if (combined.trim()) {
          compiledSystemPrompt = combined;
        }
      } catch {
        // Best-effort compilation; proceed without systemPrompt if unavailable
      }
      try {
        const rpcRes = await this.ctx.nodeBridge.callNodeRpc<SessionForkRpcResult>(
          source.nodeId,
          "session.fork",
          {
            provider: targetProvider,
            cwd: sourceCwd,
            targetCwd,
            nativeSessionRef: source.nativeSessionRef!,
            atTurn: effectiveTurn,
            currentTurn: source.turnCount,
            ...(compiledSystemPrompt ? { systemPrompt: compiledSystemPrompt } : {}),
            permissionLevel: effectivePermission,
            permissionMode: this.ctx.orchestrator.getSessionEffectivePermissionMode(source.id),
            ...(bot.acpPermissionPolicy ? { acpPermissionPolicy: bot.acpPermissionPolicy } : {}),
            useSandbox: this.ctx.defaultUseSandbox,
            mcpServers,
          },
          { priority: "normal", timeoutMs: 30_000 },
        );
        if (rpcRes?.strategy === "native_acp" && rpcRes.nativeSessionRef?.trim()) {
          strategy = "native_acp";
          forkedNativeSessionRef = rpcRes.nativeSessionRef.trim();
        }
      } catch {
        // Graceful fallback to deterministic continuity_brief
        strategy = "continuity_brief";
        forkedNativeSessionRef = null;
      }
    }

    const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
      nodeId: source.nodeId,
      provider: targetProvider,
      model: targetModel,
      effort: body.effort ?? source.effort,
    });

    // Step 3: Commit transactional CoreOrchestrator fork (rolling back cloned worktree on failure)
    try {
      const forkResult = this.ctx.orchestrator.forkSession({
        id: newSessionId,
        sourceSessionId: source.id,
        atTurn: effectiveTurn,
        title: body.title,
        provider: targetProvider,
        model: targetModel,
        effort: clampedEffort,
        strategy,
        nativeSessionRef: forkedNativeSessionRef,
        worktreeId: targetWorktreeId,
        worktreePath: targetWorktreePath,
        branchName: targetBranchName,
        clonedWorktree: Boolean(body.cloneWorktree),
        copiedCheckpoints,
      });

      const safeSession = this.ctx.services.turnLifecycle.redactSessionContinuityBrief(
        forkResult.session,
      );

      if (safeSession.workstreamId) {
        this.ctx.broadcastWorkstreamUpdate(safeSession.workstreamId, "session_created", {
          sessionId: safeSession.id,
          forkedFromSessionId: source.id,
          forkedAtTurn: effectiveTurn,
        });
      }

      return {
        session: {
          ...safeSession,
          edgeKind: safeSession.edgeKind === "room_lane" ? "fork" : safeSession.edgeKind,
        },
        ...(worktreeRecord ? { worktree: worktreeRecord } : {}),
        ...(worktreeInfo ? { worktreeInfo } : {}),
        strategy: forkResult.strategy,
        copiedTurns: forkResult.copiedTurns,
        copiedCheckpoints: forkResult.copiedCheckpoints,
      };
    } catch (err) {
      if (worktreeRecord && worktreeInfo) {
        await this.ctx.nodeBridge
          .callNodeRpc(
            source.nodeId,
            "worktree.remove",
            {
              repoPath: worktreeInfo.repoPath,
              worktreePath: worktreeInfo.worktreePath,
              force: true,
            },
            { priority: "normal", timeoutMs: 30_000 },
          )
          .catch(() => undefined);
        this.ctx.orchestrator.markWorktreeStatus(worktreeRecord.id, "cleaned");
      }
      throw err;
    }
  }
}
