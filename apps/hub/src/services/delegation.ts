import {
  GuardrailError,
  isSilentNoReply,
  type AffectedBatchParent,
  type DelegationBatchRecord,
  type PendingChildReport,
  type SessionRecord,
} from "@nous/core-engine";
import {
  SessionContextModeSchema,
  type ChildReportMeta,
  type DelegationBatchChildStatus,
  type DelegationBatchView,
  type SessionContextMode,
} from "@nous/protocol";
import type {
  DelegatedTaskInput,
  DelegationServiceFacade,
  HubContext,
  PreparedDelegatedTask,
} from "../context.js";
import {
  assertSafeGitRef,
  isUnderRemoteRoot,
  normalizeRemotePath,
} from "../utils/path-git.js";
import { normalizeOptionalString } from "../mcp/input-normalize.js";

export class DelegationService implements DelegationServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public validateDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
    batchNewWorktreeKeys?: Set<string>,
  ): void {
    if (callerSess.edgeKind === "sidechat") {
      throw new GuardrailError(
        "SIDECHAT_DELEGATION_NOT_SUPPORTED",
        "SIDECHAT_DELEGATION_NOT_SUPPORTED: Hidden SideChat sessions cannot spawn delegated sub-sessions. Please delegate from the main parent session or fork this SideChat into an independent session first.",
      );
    }
    const targetBotRef = String(task.targetBot ?? "").trim();
    const prompt = String(task.prompt ?? "").trim();
    if (!targetBotRef || !prompt) {
      throw new GuardrailError("INVALID_DELEGATION", "targetBot and prompt are required");
    }
    const targetBot = this.ctx.orchestrator.getBotByNameOrId(targetBotRef);
    if (!targetBot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown targetBot: ${targetBotRef}`);
    }

    if (task.contextMode !== undefined) {
      SessionContextModeSchema.parse(task.contextMode);
    }
    const normalizedWorktreeMode = normalizeOptionalString(task.worktreeMode);
    if (
      normalizedWorktreeMode !== undefined &&
      normalizedWorktreeMode !== "new_worktree" &&
      normalizedWorktreeMode !== "existing_worktree" &&
      normalizedWorktreeMode !== "main_checkout"
    ) {
      throw new GuardrailError(
        "INVALID_WORKTREE_MODE",
        `Invalid worktreeMode: ${String(task.worktreeMode)}`,
      );
    }

    const effectiveWorkstreamId =
      task.workstreamId !== undefined
        ? task.workstreamId.trim() || null
        : (callerSess.workstreamId ?? null);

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
          `Workstream ${effectiveWorkstreamId} is archived; reopen it before delegating`,
        );
      }
    }

    const requestedTargetSessionId =
      typeof task.targetSessionId === "string" ? task.targetSessionId.trim() : "";
    if (requestedTargetSessionId) {
      const existingTarget = this.ctx.orchestrator.getSession(requestedTargetSessionId);
      if (!existingTarget) {
        throw new GuardrailError(
          "SESSION_NOT_FOUND",
          `SESSION_NOT_FOUND: Unknown targetSessionId ${requestedTargetSessionId}`,
        );
      }
      if (existingTarget.status === "closed") {
        throw new GuardrailError("SESSION_CLOSED", `Session ${existingTarget.id} is closed`);
      }
      if (existingTarget.botId !== targetBot.id) {
        throw new GuardrailError(
          "FORBIDDEN_SESSION_SCOPE",
          `targetSessionId ${existingTarget.id} does not belong to bot ${targetBot.name}`,
        );
      }
      const sameRootTree = callerSess.rootSessionId === existingTarget.rootSessionId;
      const sameWorkstream =
        Boolean(callerSess.workstreamId) && callerSess.workstreamId === existingTarget.workstreamId;
      if (!sameRootTree && !sameWorkstream) {
        throw new GuardrailError(
          "FORBIDDEN_SESSION_SCOPE",
          `FORBIDDEN_SESSION_SCOPE: targetSessionId "${existingTarget.id}" is outside the caller's session tree (root=${callerSess.rootSessionId}) and workstream (${callerSess.workstreamId ?? "none"}).`,
        );
      }
      const targetNode = this.ctx.orchestrator.getNode(existingTarget.nodeId);
      if (!targetNode) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${existingTarget.nodeId}`);
      }
      if (!this.ctx.nodeBridge.isNodeConnected(existingTarget.nodeId) && targetNode.status !== "online") {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${existingTarget.nodeId}" is offline; cannot delegate to session ${existingTarget.id}.`,
        );
      }
      if (targetBot.tokenBudgetPerRoot > 0) {
        const rootTokens = this.ctx.orchestrator.getRootTreeTokenUsage(existingTarget.rootSessionId);
        if (rootTokens >= targetBot.tokenBudgetPerRoot) {
          throw new GuardrailError(
            "ROOT_TOKEN_BUDGET_EXCEEDED",
            `Root session ${existingTarget.rootSessionId} exceeded token budget (${rootTokens}/${targetBot.tokenBudgetPerRoot})`,
          );
        }
      }
      return;
    }

    // Creating a new child session: pre-validate depth, cycle, root token budget, node, and worktree args
    const nextDepth = callerSess.delegationDepth + 1;
    if (nextDepth > targetBot.maxDelegationDepth) {
      throw new GuardrailError(
        "MAX_DELEGATION_DEPTH_EXCEEDED",
        `Delegation depth ${nextDepth} exceeds bot limit ${targetBot.maxDelegationDepth}`,
      );
    }

    const cleanEntityKey = normalizeOptionalString(task.entityKey);
    if (cleanEntityKey) {
      let cursor: SessionRecord | null = callerSess;
      while (cursor) {
        if (cursor.botId === targetBot.id && cursor.entityKey === cleanEntityKey) {
          throw new GuardrailError(
            "DELEGATION_CYCLE_DETECTED",
            `Cycle detected: bot=${targetBot.id} entity=${cleanEntityKey} already active in ancestor chain`,
          );
        }
        cursor = cursor.parentSessionId
          ? this.ctx.orchestrator.getSession(cursor.parentSessionId)
          : null;
      }
    }

    if (targetBot.tokenBudgetPerRoot > 0) {
      const rootTokens = this.ctx.orchestrator.getRootTreeTokenUsage(callerSess.rootSessionId);
      if (rootTokens >= targetBot.tokenBudgetPerRoot) {
        throw new GuardrailError(
          "ROOT_TOKEN_BUDGET_EXCEEDED",
          `Root session ${callerSess.rootSessionId} used ${rootTokens} effective tokens >= budget ${targetBot.tokenBudgetPerRoot}`,
        );
      }
    }

    if (typeof task.branch === "string" && task.branch.trim()) {
      assertSafeGitRef(task.branch.trim(), "branch");
    }
    if (typeof task.baseRef === "string" && task.baseRef.trim()) {
      assertSafeGitRef(task.baseRef.trim(), "baseRef");
    }

    const explicitProjectRef = normalizeOptionalString(task.projectId) ?? "";
    const effectiveProjectRef =
      explicitProjectRef ||
      ((task.createWorktree || normalizedWorktreeMode) && targetBot.defaultProjectId
        ? targetBot.defaultProjectId
        : "");

    if (effectiveProjectRef) {
      const project = this.ctx.services.workstream.resolveProjectByIdOrName(effectiveProjectRef);
      if (!project) {
        throw new GuardrailError(
          "PROJECT_NOT_FOUND",
          `PROJECT_NOT_FOUND: Unknown project ${effectiveProjectRef}`,
        );
      }
      const requestedNodeId = typeof task.nodeId === "string" ? task.nodeId.trim() : "";
      if (requestedNodeId && requestedNodeId !== project.nodeId) {
        throw new GuardrailError(
          "NODE_MISMATCH",
          `NODE_MISMATCH: Project "${project.name}" (${project.id}) lives on node "${project.nodeId}", not "${requestedNodeId}".`,
        );
      }
      const node = this.ctx.orchestrator.getNode(project.nodeId);
      if (!node) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${project.nodeId}`);
      }
      const wtMode: "new_worktree" | "existing_worktree" | "main_checkout" =
        (normalizedWorktreeMode as "new_worktree" | "existing_worktree" | "main_checkout" | undefined) ??
        (task.createWorktree
          ? "new_worktree"
          : task.worktreePath?.trim()
            ? "existing_worktree"
            : "new_worktree");

      if (wtMode === "new_worktree") {
        if (!this.ctx.nodeBridge.isNodeConnected(project.nodeId)) {
          throw new GuardrailError(
            "NODE_OFFLINE",
            `Target node "${project.nodeId}" is offline; cannot create worktree.`,
          );
        }
        const effectiveBaseRef = task.baseRef?.trim() || project.defaultBranch;
        assertSafeGitRef(effectiveBaseRef, "baseRef");
        if (task.worktreePath?.trim()) {
          if (!isUnderRemoteRoot(node.platform, task.worktreePath.trim(), node.allowedRoots)) {
            throw new GuardrailError(
              "PATH_OUTSIDE_ALLOWED_ROOTS",
              `Worktree path "${task.worktreePath.trim()}" is outside allowedRoots for node "${node.id}".`,
            );
          }
          if (batchNewWorktreeKeys) {
            const pathKey = `path::${node.id}::${normalizeRemotePath(node.platform, task.worktreePath.trim())}`;
            if (batchNewWorktreeKeys.has(pathKey)) {
              throw new GuardrailError(
                "DUPLICATE_WORKTREE_TARGET",
                `Duplicate worktreePath "${task.worktreePath.trim()}" in delegation batch`,
              );
            }
            batchNewWorktreeKeys.add(pathKey);
          }
        }
        if (batchNewWorktreeKeys && task.branch?.trim()) {
          const branchKey = `branch::${node.id}::${normalizeRemotePath(node.platform, project.repoPath)}::${task.branch.trim()}`;
          if (batchNewWorktreeKeys.has(branchKey)) {
            throw new GuardrailError(
              "DUPLICATE_WORKTREE_BRANCH",
              `Duplicate branch "${task.branch.trim()}" in delegation batch`,
            );
          }
          batchNewWorktreeKeys.add(branchKey);
        }
      } else if (wtMode === "existing_worktree") {
        if (!this.ctx.nodeBridge.isNodeConnected(project.nodeId) && node.status !== "online") {
          throw new GuardrailError(
            "NODE_OFFLINE",
            `Target node "${project.nodeId}" is offline; cannot delegate.`,
          );
        }
        let targetPath = task.worktreePath?.trim();
        if (!targetPath && effectiveWorkstreamId) {
          const activeLedger = this.ctx.orchestrator.listWorktrees({
            workstreamId: effectiveWorkstreamId,
            projectId: project.id,
            status: "active",
          });
          const requestedBranch = task.branch?.trim();
          const matchedLedger =
            (requestedBranch ? activeLedger.find((w) => w.branch === requestedBranch) : undefined) ??
            activeLedger[0];
          if (matchedLedger) targetPath = matchedLedger.worktreePath;
        }
        if (!targetPath) {
          throw new GuardrailError(
            "MISSING_WORKTREE_PATH",
            "worktreePath is required for existing_worktree mode",
          );
        }
        if (!isUnderRemoteRoot(node.platform, targetPath, node.allowedRoots)) {
          throw new GuardrailError(
            "PATH_OUTSIDE_ALLOWED_ROOTS",
            `Worktree path "${targetPath}" is outside allowedRoots for node "${node.id}".`,
          );
        }
      } else if (!this.ctx.nodeBridge.isNodeConnected(project.nodeId) && node.status !== "online") {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${project.nodeId}" is offline; cannot delegate.`,
        );
      }
      return;
    }

    const targetNodeId =
      typeof task.nodeId === "string" && task.nodeId.trim()
        ? task.nodeId.trim()
        : targetBot.defaultNodeId;
    const node = this.ctx.orchestrator.getNode(targetNodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${targetNodeId}`);
    }
    if (!this.ctx.nodeBridge.isNodeConnected(targetNodeId) && node.status !== "online") {
      throw new GuardrailError(
        "NODE_OFFLINE",
        `Target node "${targetNodeId}" is offline; cannot delegate to bot "${targetBot.name}".`,
      );
    }
  }

  public async prepareDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
  ): Promise<PreparedDelegatedTask> {
    const targetBotRef = String(task.targetBot ?? "").trim();
    const prompt = String(task.prompt ?? "").trim();
    if (!targetBotRef || !prompt) {
      throw new Error("targetBot and prompt are required");
    }
    const targetBot = this.ctx.orchestrator.getBotByNameOrId(targetBotRef);
    if (!targetBot) {
      throw new Error(`Unknown targetBot: ${targetBotRef}`);
    }

    const effectiveWorkstreamId =
      task.workstreamId !== undefined
        ? task.workstreamId.trim() || null
        : (callerSess.workstreamId ?? null);
    const contextMode: SessionContextMode | undefined =
      task.contextMode !== undefined ? SessionContextModeSchema.parse(task.contextMode) : undefined;
    const stageTag =
      typeof task.stageTag === "string" && task.stageTag.trim() ? task.stageTag.trim() : undefined;
    const wakeParentOnComplete =
      typeof task.wakeParentOnComplete === "boolean" ? task.wakeParentOnComplete : undefined;
    const initialParentWakeupMode =
      wakeParentOnComplete === false ? ("muted" as const) : undefined;

    let childSess: SessionRecord | null = null;
    let createdNewSession = false;
    let createdNewWorktree:
      | { nodeId: string; repoPath: string; worktreePath: string; worktreeId: string }
      | undefined;
    const requestedTargetSessionId =
      typeof task.targetSessionId === "string" ? task.targetSessionId.trim() : "";
    if (requestedTargetSessionId) {
      const existingTarget = this.ctx.orchestrator.getSession(requestedTargetSessionId);
      if (!existingTarget) {
        throw new Error(`SESSION_NOT_FOUND: Unknown targetSessionId ${requestedTargetSessionId}`);
      }
      if (existingTarget.botId !== targetBot.id) {
        throw new Error(
          `targetSessionId ${existingTarget.id} does not belong to bot ${targetBot.name}`,
        );
      }
      const sameRootTree = callerSess.rootSessionId === existingTarget.rootSessionId;
      const sameWorkstream =
        Boolean(callerSess.workstreamId) && callerSess.workstreamId === existingTarget.workstreamId;
      if (!sameRootTree && !sameWorkstream) {
        throw new Error(
          `FORBIDDEN_SESSION_SCOPE: targetSessionId "${existingTarget.id}" is outside the caller's session tree (root=${callerSess.rootSessionId}) and workstream (${callerSess.workstreamId ?? "none"}).`,
        );
      }
      childSess = existingTarget;
    }

    let resolvedCwd: string | undefined =
      typeof task.cwd === "string" && task.cwd.trim() ? task.cwd.trim() : undefined;

    if (!childSess) {
      const normalizedWorktreeMode = normalizeOptionalString(task.worktreeMode);
      const validWorktreeMode =
        normalizedWorktreeMode === "new_worktree" ||
        normalizedWorktreeMode === "existing_worktree" ||
        normalizedWorktreeMode === "main_checkout"
          ? normalizedWorktreeMode
          : undefined;
      const cleanEntityKey = normalizeOptionalString(task.entityKey);
      const cleanWorktreeId = normalizeOptionalString(task.worktreeId);
      const cleanWorktreePath = normalizeOptionalString(task.worktreePath);
      const cleanBranch = normalizeOptionalString(task.branch);
      const cleanBaseRef = normalizeOptionalString(task.baseRef);
      const explicitProjectRef = normalizeOptionalString(task.projectId) ?? "";
      const effectiveProjectRef =
        explicitProjectRef ||
        ((task.createWorktree || validWorktreeMode) && targetBot.defaultProjectId
          ? targetBot.defaultProjectId
          : "");

      if (effectiveProjectRef) {
        const project = this.ctx.services.workstream.resolveProjectByIdOrName(effectiveProjectRef);
        if (!project) {
          throw new Error(`PROJECT_NOT_FOUND: Unknown project ${effectiveProjectRef}`);
        }
        const requestedNodeId = normalizeOptionalString(task.nodeId) ?? "";
        if (requestedNodeId && requestedNodeId !== project.nodeId) {
          throw new Error(
            `NODE_MISMATCH: Project "${project.name}" (${project.id}) lives on node "${project.nodeId}", not "${requestedNodeId}".`,
          );
        }
        const wtMode: "new_worktree" | "existing_worktree" | "main_checkout" =
          validWorktreeMode ??
          (task.createWorktree
            ? "new_worktree"
            : cleanWorktreePath
              ? "existing_worktree"
              : "new_worktree");

        const provisioned = await this.ctx.services.workstream.provisionProjectWorktree({
          project,
          mode: wtMode,
          workstreamId: effectiveWorkstreamId,
          branch: cleanBranch,
          baseRef: cleanBaseRef,
          worktreePath: cleanWorktreePath,
          titleHint: stageTag ?? targetBot.name,
        });

        if (wtMode === "new_worktree") {
          createdNewWorktree = {
            nodeId: project.nodeId,
            repoPath: project.repoPath,
            worktreePath: provisioned.worktreePath,
            worktreeId: provisioned.worktreeId,
          };
        }

        const targetProvider = task.provider?.trim() || targetBot.defaultProvider;
        const targetModel = task.model?.trim() || targetBot.defaultModel;
        const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
          nodeId: project.nodeId,
          provider: targetProvider,
          model: targetModel,
          effort: task.effort ?? targetBot.defaultEffort,
        });

        try {
          childSess = this.ctx.orchestrator.createSession({
            botId: targetBot.id,
            nodeId: project.nodeId,
            parentSessionId: callerSess.id,
            entityKey: cleanEntityKey,
            projectId: project.id,
            workstreamId: effectiveWorkstreamId,
            stageTag,
            contextMode,
            ...(initialParentWakeupMode ? { parentWakeupMode: initialParentWakeupMode } : {}),
            worktreeId: provisioned.worktreeId,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
            ...(task.provider?.trim() ? { provider: task.provider.trim() } : {}),
            ...(task.model?.trim() ? { model: task.model.trim() } : {}),
            effort: clampedEffort,
          });
          createdNewSession = true;
        } catch (err) {
          if (createdNewWorktree) {
            const wtRecord = this.ctx.orchestrator.getWorktree(createdNewWorktree.worktreeId);
            if (wtRecord?.worktreePoolSlot) {
              await this.ctx.services.workstream
                .releaseOrRemoveWorktree(wtRecord, { force: true })
                .catch(() => undefined);
            } else {
              await this.ctx.nodeBridge
                .callNodeRpc(
                  createdNewWorktree.nodeId,
                  "worktree.remove",
                  {
                    repoPath: createdNewWorktree.repoPath,
                    worktreePath: createdNewWorktree.worktreePath,
                    force: true,
                  },
                  { priority: "normal", timeoutMs: 15_000 },
                )
                .catch(() => undefined);
              this.ctx.orchestrator.markWorktreeStatus(createdNewWorktree.worktreeId, "cleaned");
            }
          }
          throw err;
        }
        resolvedCwd = resolvedCwd ?? provisioned.worktreePath;
      } else {
        const resolvedNodeId = normalizeOptionalString(task.nodeId) ?? targetBot.defaultNodeId;
        const targetProvider = task.provider?.trim() || targetBot.defaultProvider;
        const targetModel = task.model?.trim() || targetBot.defaultModel;
        const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
          nodeId: resolvedNodeId,
          provider: targetProvider,
          model: targetModel,
          effort: task.effort ?? targetBot.defaultEffort,
        });
        childSess = this.ctx.orchestrator.createSession({
          botId: targetBot.id,
          nodeId: resolvedNodeId,
          parentSessionId: callerSess.id,
          entityKey: cleanEntityKey,
          workstreamId: effectiveWorkstreamId,
          stageTag,
          contextMode,
          ...(initialParentWakeupMode ? { parentWakeupMode: initialParentWakeupMode } : {}),
          worktreeId: cleanWorktreeId,
          worktreePath: cleanWorktreePath,
          branchName: cleanBranch,
          ...(task.provider?.trim() ? { provider: task.provider.trim() } : {}),
          ...(task.model?.trim() ? { model: task.model.trim() } : {}),
          effort: clampedEffort,
        });
        createdNewSession = true;
        resolvedCwd = resolvedCwd ?? cleanWorktreePath;
      }
    } else if (!resolvedCwd && childSess.worktreePath?.trim()) {
      resolvedCwd = childSess.worktreePath.trim();
    }

    // Never check remote bot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
    const cwd =
      resolvedCwd ||
      targetBot.homeDir.trim() ||
      this.ctx.sessionLastCwd.get(callerSess.id) ||
      this.ctx.defaultCwd ||
      process.cwd();
    const useSandbox =
      typeof task.useSandbox === "boolean" ? task.useSandbox : this.ctx.defaultUseSandbox;

    const targetPaths = Array.isArray(task.targetPaths)
      ? task.targetPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : undefined;
    const skipContextPack = task.skipContextPack === true ? true : undefined;
    const turnEffortOverride = !createdNewSession && task.effort !== undefined ? task.effort : undefined;
    const turnFastOverride = typeof task.fast === "boolean" ? task.fast : undefined;

    return {
      targetBot,
      childSess,
      prompt,
      cwd,
      useSandbox,
      createdNewSession,
      ...(turnEffortOverride !== undefined ? { turnEffortOverride } : {}),
      ...(turnFastOverride !== undefined ? { turnFastOverride } : {}),
      ...(createdNewWorktree ? { createdNewWorktree } : {}),
      ...(targetPaths && targetPaths.length > 0 ? { targetPaths } : {}),
      ...(skipContextPack ? { skipContextPack } : {}),
      ...(wakeParentOnComplete !== undefined ? { wakeParentOnComplete } : {}),
    };
  }

  /**
   * Compiles a pre-run `<context_pack>` for a prepared delegated child session (opt-out safe).
   */
  public async compilePreRunContextForChild(
    prepared: Pick<PreparedDelegatedTask, "childSess" | "prompt" | "targetPaths" | "skipContextPack">,
  ) {
    return this.ctx.services.contextCompiler.compilePreRunContextPack(prepared.childSess, {
      prompt: prepared.prompt,
      targetPaths: prepared.targetPaths,
      disabled: prepared.skipContextPack === true,
    });
  }

  /**
   * [BE-NEW-P1-6] Best-effort cleanup for a prepared delegated task whose turn submission
   * or sibling preparation failed: removes any newly created remote worktree (and marks its
   * SQLite ledger row cleaned) and deletes any newly created orphan child session.
   */
  public async rollbackPreparedTask(
    prepared: Pick<PreparedDelegatedTask, "childSess" | "createdNewSession" | "createdNewWorktree">,
  ): Promise<void> {
    if (prepared.createdNewWorktree) {
      const wtRecord = this.ctx.orchestrator.getWorktree(prepared.createdNewWorktree.worktreeId);
      if (wtRecord?.worktreePoolSlot) {
        await this.ctx.services.workstream
          .releaseOrRemoveWorktree(wtRecord, { force: true })
          .catch(() => undefined);
      } else {
        await this.ctx.nodeBridge
          .callNodeRpc(
            prepared.createdNewWorktree.nodeId,
            "worktree.remove",
            {
              repoPath: prepared.createdNewWorktree.repoPath,
              worktreePath: prepared.createdNewWorktree.worktreePath,
              force: true,
            },
            { priority: "normal", timeoutMs: 15_000 },
          )
          .catch(() => undefined);
        try {
          this.ctx.orchestrator.markWorktreeStatus(prepared.createdNewWorktree.worktreeId, "cleaned");
        } catch {
          // Ignore secondary worktree ledger cleanup error during rollback
        }
      }
    }
    if (prepared.createdNewSession) {
      try {
        this.ctx.orchestrator.deleteSession(prepared.childSess.id);
      } catch {
        // Ignore secondary session cleanup error during rollback
      }
      this.ctx.services.turnLifecycle.cleanupDeletedSessionMemory(prepared.childSess.id);
    }
  }

  public resolveActiveParentSession(childSessionId: string): SessionRecord | null {
    const child = this.ctx.orchestrator.getSession(childSessionId);
    if (!child) return null;

    // 1. Walk up unconditionally through rollover predecessors in the same logical lane
    //    (regardless of predecessor status) until reaching the lane's originating session.
    const visited = new Set<string>([child.id]);
    let laneOrigin: SessionRecord = child;
    const childLaneId = child.logicalLaneId || null;

    while (laneOrigin.parentSessionId) {
      const parent = this.ctx.orchestrator.getSession(laneOrigin.parentSessionId);
      if (!parent || visited.has(parent.id)) break;
      const isRolloverPredecessor =
        laneOrigin.edgeKind === "rollover" ||
        (childLaneId !== null && (parent.logicalLaneId === childLaneId || parent.id === childLaneId)) ||
        (parent.status === "closed" &&
          parent.botId === laneOrigin.botId &&
          parent.delegationDepth === laneOrigin.delegationDepth &&
          parent.rolledOverTo === laneOrigin.id);
      if (!isRolloverPredecessor) {
        break;
      }
      visited.add(parent.id);
      laneOrigin = parent;
    }

    // Only genuine delegation lanes report back to a delegating parent.
    // A root/fork session or its rollover successors MUST NEVER send [CHILD_REPORT] to a rollover predecessor.
    if (
      laneOrigin.edgeKind !== "delegation" ||
      !laneOrigin.parentSessionId ||
      laneOrigin.delegationDepth <= 0
    ) {
      return null;
    }

    let cursor: SessionRecord | null = this.ctx.orchestrator.getSession(laneOrigin.parentSessionId);
    if (!cursor || visited.has(cursor.id)) return null;

    // 2. If the delegating parent itself rolled over while children were running, follow its rollover successor
    //    (handles both same-root rollovers via rolledOverTo/parent_session_id and budget_new_root rollovers via session_rolled_over event)
    while (
      cursor &&
      (cursor.status === "closed" || cursor.rolledOverTo !== null) &&
      !visited.has(cursor.id)
    ) {
      visited.add(cursor.id);
      const current: SessionRecord = cursor;
      let successor: SessionRecord | undefined =
        current.rolledOverTo && !visited.has(current.rolledOverTo)
          ? (this.ctx.orchestrator.getSession(current.rolledOverTo) ?? undefined)
          : undefined;
      if (!successor) {
        successor = this.ctx.orchestrator
          .listChildSessions(current.id)
          .find(
            (s) =>
              s.id !== childSessionId &&
              !visited.has(s.id) &&
              (s.edgeKind === "rollover" ||
                (s.botId === current.botId && s.delegationDepth === current.delegationDepth)),
          );
      }
      if (!successor) {
        const rolloverEvt = [...this.ctx.orchestrator.listSessionEvents(current.id, { tail: 20 })]
          .reverse()
          .find((e) => e.kind === "session_rolled_over");
        const successorId =
          rolloverEvt &&
          typeof (rolloverEvt.payload as { successorSessionId?: unknown }).successorSessionId ===
            "string"
            ? (rolloverEvt.payload as { successorSessionId: string }).successorSessionId
            : null;
        if (successorId && !visited.has(successorId)) {
          successor = this.ctx.orchestrator.getSession(successorId) ?? undefined;
        }
      }
      if (!successor) break;
      cursor = successor;
    }
    if (
      !cursor ||
      cursor.status === "closed" ||
      cursor.rolledOverTo !== null ||
      cursor.id === childSessionId
    ) {
      return null;
    }
    return cursor;
  }

  private collectChildReportMeta(childSessionId: string): ChildReportMeta {
    const child = this.ctx.orchestrator.getSession(childSessionId);
    if (!child) return {};

    // 1. Branch name (session or primary session_worktree)
    let branchName: string | null = child.branchName?.trim() || null;
    if (!branchName) {
      const swts = this.ctx.orchestrator.listSessionWorktrees(childSessionId);
      const primary = swts.find((w) => w.isPrimary && w.branchName?.trim()) ?? swts.find((w) => w.branchName?.trim());
      if (primary?.branchName?.trim()) {
        branchName = primary.branchName.trim();
      }
    }

    // 2. Latest checkpoint OID & filesChangedCount + artifacts + docs written from session events
    const events = this.ctx.orchestrator.listSessionEvents(childSessionId, { tail: 400 });
    let checkpointOid: string | null = null;
    let filesChangedCount: number | null = null;
    const artifactIdSet = new Set<string>();
    const docSlugSet = new Set<string>();

    for (const ev of events) {
      const p =
        ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      if (ev.kind === "checkpoint") {
        if (typeof p.commitOid === "string" && p.commitOid.trim()) {
          checkpointOid = p.commitOid.trim();
        }
        if (typeof p.filesChanged === "number" && Number.isFinite(p.filesChanged)) {
          filesChangedCount = Math.max(0, Math.trunc(p.filesChanged));
        }
      } else if (ev.kind === "assistant_final" && Array.isArray(p.artifacts)) {
        for (const a of p.artifacts) {
          if (a && typeof a === "object" && typeof (a as { artifactId?: unknown }).artifactId === "string") {
            const aid = (a as { artifactId: string }).artifactId.trim();
            if (aid) artifactIdSet.add(aid);
          }
        }
      } else if (ev.kind === "tool_call") {
        const name = typeof p.name === "string" ? p.name : "";
        if (name === "nous_workstream_write_doc" || name.endsWith("workstream_write_doc")) {
          const inp =
            p.input && typeof p.input === "object" && !Array.isArray(p.input)
              ? (p.input as Record<string, unknown>)
              : {};
          if (typeof inp.slug === "string" && inp.slug.trim()) {
            docSlugSet.add(inp.slug.trim());
          }
        }
      }
    }

    // Also inspect persisted artifacts table for this child session
    const artifactRows = this.ctx.coreDb.db
      .prepare("SELECT id FROM artifacts WHERE session_id = ? ORDER BY created_at ASC LIMIT 20")
      .all(childSessionId) as Array<{ id: string }>;
    for (const ar of artifactRows) {
      if (ar.id) artifactIdSet.add(ar.id);
    }

    // Also inspect workstream_docs authored by this bot inside the child's workstream since child creation
    if (child.workstreamId) {
      const docRows = this.ctx.coreDb.db
        .prepare(
          `SELECT slug FROM workstream_docs
           WHERE workstream_id = ? AND author_bot_id = ? AND updated_at >= ?
           ORDER BY updated_at ASC LIMIT 20`,
        )
        .all(child.workstreamId, child.botId, child.createdAt) as Array<{ slug: string }>;
      for (const dr of docRows) {
        if (dr.slug) docSlugSet.add(dr.slug);
      }
    }

    // 3. Tokens & duration
    const tokensUsed = Math.max(
      0,
      Math.trunc((child.totalInputTokens ?? 0) + (child.totalOutputTokens ?? 0)),
    );
    const latestJob = this.ctx.coreDb.db
      .prepare(
        `SELECT created_at, finished_at, last_activity_at
         FROM jobs
         WHERE session_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(childSessionId) as
      | { created_at: number; finished_at: number | null; last_activity_at: number }
      | undefined;
    const endTs = latestJob?.finished_at ?? Date.now();
    const startTs = latestJob?.created_at ?? child.createdAt;
    const durationMs = Math.max(0, Math.round(endTs - startTs));

    return {
      ...(branchName ? { branchName } : {}),
      ...(checkpointOid ? { checkpointOid } : {}),
      ...(filesChangedCount !== null ? { filesChangedCount } : {}),
      ...(artifactIdSet.size > 0 ? { artifactIds: [...artifactIdSet] } : {}),
      ...(docSlugSet.size > 0 ? { docSlugsWritten: [...docSlugSet] } : {}),
      ...(tokensUsed > 0 ? { tokensUsed } : {}),
      durationMs,
    };
  }

  private formatChildReportMetaHeader(meta: ChildReportMeta | null | undefined): string {
    if (!meta) return "";
    const parts: string[] = [];
    if (meta.branchName) parts.push(`branch=${meta.branchName}`);
    if (meta.checkpointOid) {
      const shortOid = meta.checkpointOid.slice(0, 12);
      const filesSuffix =
        typeof meta.filesChangedCount === "number" ? ` (${meta.filesChangedCount} files)` : "";
      parts.push(`checkpoint=${shortOid}${filesSuffix}`);
    } else if (typeof meta.filesChangedCount === "number") {
      parts.push(`filesChanged=${meta.filesChangedCount}`);
    }
    if (meta.artifactIds && meta.artifactIds.length > 0) {
      parts.push(`artifacts=${meta.artifactIds.join(",")}`);
    }
    if (meta.docSlugsWritten && meta.docSlugsWritten.length > 0) {
      parts.push(`docs=${meta.docSlugsWritten.join(",")}`);
    }
    if (typeof meta.tokensUsed === "number" && meta.tokensUsed > 0) {
      parts.push(`tokens=${meta.tokensUsed}`);
    }
    if (typeof meta.durationMs === "number" && meta.durationMs >= 0) {
      parts.push(`duration=${(meta.durationMs / 1000).toFixed(1)}s`);
    }
    return parts.length > 0 ? `Meta: ${parts.join(" | ")}` : "";
  }

  public buildDelegationBatchView(batch: DelegationBatchRecord): DelegationBatchView {
    const reportsByChild = new Map<string, PendingChildReport>();
    for (const r of this.ctx.orchestrator.listChildReportsByBatch(batch.id)) {
      reportsByChild.set(r.childSessionId, r);
    }

    const completedSet = new Set(batch.completedSessions);
    const rawSessions = batch.expectedSessions
      .map((sid) => this.ctx.orchestrator.getSession(sid))
      .filter((s): s is SessionRecord => s !== null);
    const enrichedSessions =
      rawSessions.length > 0
        ? this.ctx.orchestrator.attachSessionDerivedStates(rawSessions)
        : [];
    const sessById = new Map(enrichedSessions.map((s) => [s.id, s]));

    const children: DelegationBatchChildStatus[] = batch.expectedSessions.map((sid) => {
      const sess = sessById.get(sid);
      const bot = sess ? this.ctx.orchestrator.getBot(sess.botId) : null;
      const report = reportsByChild.get(sid);
      const latestJob = this.ctx.coreDb.db
        .prepare(
          "SELECT last_activity_at FROM jobs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(sid) as { last_activity_at: number } | undefined;

      return {
        sessionId: sid,
        botId: sess?.botId ?? null,
        botName: bot?.name ?? report?.botName ?? sess?.botId ?? sid,
        status: sess?.status ?? "unknown",
        derivedState: sess?.derivedState ?? "unknown",
        completed: completedSet.has(sid),
        stepCount: sess?.stepCount ?? 0,
        totalTokens: sess ? (sess.totalInputTokens ?? 0) + (sess.totalOutputTokens ?? 0) : 0,
        branchName: sess?.branchName ?? report?.meta?.branchName ?? null,
        lastActivityAt: latestJob?.last_activity_at ?? sess?.updatedAt ?? null,
        reportStatus: report?.status ?? null,
        meta: report?.meta ?? null,
      };
    });

    return {
      id: batch.id,
      parentSessionId: batch.parentSessionId,
      workstreamId: batch.workstreamId,
      wakePolicy: batch.wakePolicy,
      status: batch.status,
      expectedCount: batch.expectedSessions.length,
      completedCount: batch.completedSessions.length,
      expectedSessions: batch.expectedSessions,
      completedSessions: batch.completedSessions,
      children,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
    };
  }

  public broadcastDelegationBatchUpdated(
    batchId: string,
    action: "created" | "child_completed" | "flushed" | "cancelled",
    extra?: Record<string, unknown>,
  ): void {
    const batch = this.ctx.orchestrator.getDelegationBatch(batchId);
    if (!batch) return;
    const view = this.buildDelegationBatchView(batch);
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "delegation_batch_updated",
        sessionId: batch.parentSessionId,
        ...(batch.workstreamId ? { workstreamId: batch.workstreamId } : {}),
        payload: {
          action,
          batch: view,
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  public listDelegationBatchViews(filter: {
    sessionId?: string;
    workstreamId?: string;
    includeTree?: boolean;
    status?: "open" | "flushed" | "cancelled" | "all";
  }): DelegationBatchView[] {
    let parentSessionIds: string[] | undefined;
    if (filter.sessionId) {
      const sess = this.ctx.orchestrator.getSession(filter.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${filter.sessionId}`);
      }
      if (filter.includeTree) {
        const treeSessions = this.ctx.orchestrator.listSessionsByRoot(sess.rootSessionId);
        parentSessionIds = treeSessions.map((s) => s.id);
      } else {
        // Include rollover chain predecessors/successors in the same lane
        try {
          const chain = this.ctx.orchestrator.getSessionRolloverChain(sess.id);
          parentSessionIds = chain.generations.map((g) => g.sessionId);
        } catch {
          parentSessionIds = [sess.id];
        }
      }
    }
    const batches = this.ctx.orchestrator.listDelegationBatches({
      ...(parentSessionIds ? { parentSessionIds } : {}),
      ...(filter.workstreamId ? { workstreamId: filter.workstreamId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    });
    return batches.map((b) => this.buildDelegationBatchView(b));
  }

  public flushDelegationBatchByOwner(batchId: string): {
    batch: DelegationBatchView;
    woken: boolean;
    remainingSessions: string[];
  } {
    const { batch, remainingSessions } = this.ctx.orchestrator.flushDelegationBatch(batchId);
    const view = this.buildDelegationBatchView(batch);
    this.broadcastDelegationBatchUpdated(batch.id, "flushed", {
      remainingSessions,
      ownerOverride: true,
    });

    const parent =
      this.ctx.orchestrator.getSession(batch.parentSessionId) ??
      this.resolveActiveParentSession(batch.expectedSessions[0] ?? "");
    let woken = false;
    if (parent && parent.status !== "closed") {
      const remainingDetails = remainingSessions.map((sid) => {
        const child = view.children.find((c) => c.sessionId === sid);
        return `${sid}(${child?.botName ?? "child"}:${child?.status ?? "running"})`;
      });
      const overrideNote =
        remainingSessions.length > 0
          ? `[BATCH_OVERRIDE batch=${batch.id} completed=${batch.completedSessions.length}/${batch.expectedSessions.length} remaining_uncompleted=${remainingDetails.join(", ")}]\nOwner manually flushed this delegation batch before all children finished. Synthesize the completed reports below; remaining children are still running or skipped.`
          : undefined;
      woken = this.flushQueuedChildReportsIfIdle(parent.id, {
        forceBatchId: batch.id,
        batchOverrideNote: overrideNote,
      });
    }

    return {
      batch: view,
      woken,
      remainingSessions,
    };
  }

  public cancelDelegationBatchByOwner(
    batchId: string,
    reason = "owner_batch_cancelled",
  ): {
    batch: DelegationBatchView;
    cancelledSessionIds: string[];
  } {
    const { batch, pendingSessions } = this.ctx.orchestrator.cancelDelegationBatch(batchId);
    const cancelledSet = new Set<string>();
    let takeoversChanged = false;

    for (const sid of pendingSessions) {
      const sess = this.ctx.orchestrator.getSession(sid);
      if (!sess) continue;
      const openTakeovers = this.ctx.orchestrator.listPendingBrowserTakeovers({ sessionId: sid });
      const res = this.ctx.orchestrator.cancelSessionTree(sid, reason);
      if (openTakeovers.length > 0) takeoversChanged = true;
      for (const cid of res.cancelledSessionIds) {
        cancelledSet.add(cid);
        this.ctx.services.browser.reclaimSessionBrowserLeases(cid);
        if (
          this.ctx.services.browser.cleanupSessionTakeoverRuntimeState(cid, {
            unpauseOnNode: false,
          })
        ) {
          takeoversChanged = true;
        }
      }
    }

    if (takeoversChanged) {
      this.ctx.services.browser.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
        reason,
        sessionIds: [...cancelledSet],
      });
    }

    const view = this.buildDelegationBatchView(batch);
    this.broadcastDelegationBatchUpdated(batch.id, "cancelled", {
      cancelledSessionIds: [...cancelledSet],
      ownerOverride: true,
    });

    return {
      batch: view,
      cancelledSessionIds: [...cancelledSet],
    };
  }

  public handleChildSessionTerminalEvent(
    childSessionId: string,
    status: "succeeded" | "failed",
    summaryText: string,
    opts?: { runId?: string },
  ): void {
    const childCheck = this.ctx.orchestrator.getSession(childSessionId);
    if (!childCheck || childCheck.edgeKind === "sidechat" || childCheck.edgeKind === "room_lane") {
      return;
    }
    // [BE-P1-1] Match both 'open' and already-'flushed' batches so post-error wait_all_or_error
    // siblings still record into completed_sessions and coalesce into one final completion wakeup.
    const batch = this.ctx.orchestrator.findBatchForChild(childSessionId);

    const resolveParent = (): SessionRecord | null => {
      const direct = this.resolveActiveParentSession(childSessionId);
      if (direct) return direct;
      if (batch) {
        const batchParent = this.ctx.orchestrator.getSession(batch.parentSessionId);
        if (batchParent && batchParent.status !== "closed" && batchParent.id !== childSessionId) {
          return batchParent;
        }
      }
      return null;
    };

    const advanceBatchSilentlyIfNeeded = (): void => {
      if (!batch) return;
      const { shouldWakeParent } = this.ctx.orchestrator.recordBatchChildCompletion(
        batch.id,
        childSessionId,
        status,
      );
      this.broadcastDelegationBatchUpdated(batch.id, "child_completed", {
        childSessionId,
        childStatus: status,
      });
      if (shouldWakeParent) {
        const parent = resolveParent();
        if (parent) {
          this.flushQueuedChildReportsIfIdle(parent.id);
        }
      }
    };

    // Gate parent wakeup based on session parentWakeupMode & turn-origin jobs.wake_parent
    const parentWakeupMode = childCheck.parentWakeupMode ?? "delegated_only";
    const isUncompletedOpenBatch = Boolean(batch && batch.status === "open");
    if (parentWakeupMode === "muted") {
      // Muted child lanes never wake their parent, but still advance any open batch barrier
      // cleanly so peer reports are never deadlocked.
      advanceBatchSilentlyIfNeeded();
      return;
    }
    const jobWakeInfo = this.ctx.orchestrator.getJobWakeupInfo(childSessionId, opts?.runId);
    if (
      parentWakeupMode === "delegated_only" &&
      jobWakeInfo?.wakeParent === 0 &&
      !isUncompletedOpenBatch
    ) {
      advanceBatchSilentlyIfNeeded();
      return;
    }
    if (
      parentWakeupMode === "always" &&
      jobWakeInfo?.wakeParent === 0 &&
      jobWakeInfo.callerId?.startsWith("delegate:") &&
      !isUncompletedOpenBatch
    ) {
      advanceBatchSilentlyIfNeeded();
      return;
    }

    // Filter silent NO_REPLY sentinel so silent child turns never trigger noisy parent wakeups
    // (if part of a batch, still advance batch completion so peer reports are not deadlocked)
    if (status === "succeeded" && isSilentNoReply(summaryText)) {
      advanceBatchSilentlyIfNeeded();
      return;
    }

    const parent = resolveParent();
    if (!parent) return;

    const child = this.ctx.orchestrator.getSession(childSessionId);
    const childBot = child ? this.ctx.orchestrator.getBot(child.botId) : null;
    const botName = childBot?.name ?? child?.botId ?? "child-bot";
    const meta = this.collectChildReportMeta(childSessionId);

    this.ctx.orchestrator.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId,
      botName,
      status,
      summaryText: summaryText.trim().slice(0, 4000) || `(${status})`,
      batchId: batch?.id ?? null,
      meta,
    });

    if (batch) {
      const { shouldWakeParent } = this.ctx.orchestrator.recordBatchChildCompletion(
        batch.id,
        childSessionId,
        status,
      );
      this.broadcastDelegationBatchUpdated(batch.id, "child_completed", {
        childSessionId,
        childStatus: status,
      });
      if (!shouldWakeParent) {
        return;
      }
    }

    this.flushQueuedChildReportsIfIdle(parent.id);
  }

  public recordChildWakeupError(
    parentSessionId: string,
    reports: Array<{ id: string }>,
    err: unknown,
  ): void {
    const reportIds = reports.map((r) => r.id);
    const code =
      err instanceof GuardrailError
        ? err.code
        : err instanceof Error && err.name
          ? err.name
          : "CHILD_WAKEUP_FAILED";
    const errMsg = err instanceof Error ? err.message : String(err);
    const message = `Failed to wake session with ${reports.length} queued child report(s): ${errMsg}`;

    // Suppress back-to-back duplicate error records for the exact same failure (e.g. dual checkpoint unlock hooks)
    const latestEvt = this.ctx.orchestrator.listSessionEvents(parentSessionId, { tail: 1 })[0];
    const latestPayload = latestEvt?.payload as
      | { source?: string; code?: string; reportIds?: unknown }
      | undefined;
    const isRecentDuplicate =
      latestEvt?.kind === "error" &&
      Date.now() - latestEvt.createdAt < 1_000 &&
      latestPayload?.source === "child_wakeup" &&
      latestPayload?.code === code &&
      Array.isArray(latestPayload.reportIds) &&
      latestPayload.reportIds.length === reportIds.length &&
      latestPayload.reportIds.every((id, idx) => id === reportIds[idx]);

    if (!isRecentDuplicate) {
      this.ctx.orchestrator.recordSessionErrorEvent(parentSessionId, {
        code,
        message,
        retryable: code === "ROOT_TOKEN_BUDGET_EXCEEDED",
        meta: {
          source: "child_wakeup",
          pendingReportCount: reports.length,
          reportIds,
        },
      });
    }
  }

  public flushQueuedChildReportsIfIdle(
    parentSessionId: string,
    opts?: { forceBatchId?: string; batchOverrideNote?: string },
  ): boolean {
    if (this.ctx.childReportFlushInFlight.has(parentSessionId)) return false;
    const parent = this.ctx.orchestrator.getSession(parentSessionId);
    if (!parent || parent.status !== "idle") return false;

    // [BE-P0-1] Non-destructive peek BEFORE submitTurn so budget/session failures NEVER lose child reports
    const reports = this.ctx.orchestrator.peekPendingChildReports(parent.id, {
      readyOnly: true,
      ...(opts?.forceBatchId ? { forceBatchId: opts.forceBatchId } : {}),
    });
    if (reports.length === 0 && !opts?.batchOverrideNote) return false;

    const parentBot = this.ctx.orchestrator.getBot(parent.botId);
    const blocks = reports.map((r) => {
      const metaHeader = this.formatChildReportMetaHeader(r.meta);
      return metaHeader
        ? `[CHILD_REPORT from ${r.botName} (session=${r.childSessionId}, status=${r.status})]\n${metaHeader}\n${r.summaryText}`
        : `[CHILD_REPORT from ${r.botName} (session=${r.childSessionId}, status=${r.status})]\n${r.summaryText}`;
    });
    if (opts?.batchOverrideNote) {
      blocks.unshift(opts.batchOverrideNote);
    }
    const combinedPrompt = blocks.join("\n\n");
    // Never check remote parentBot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
    const cwd =
      this.ctx.sessionLastCwd.get(parent.id) ??
      (parent.worktreePath?.trim() || undefined) ??
      (parentBot?.homeDir?.trim() || undefined) ??
      this.ctx.defaultCwd ??
      process.cwd();
    const reportIds = reports.map((r) => r.id);

    const requestId =
      reports.length > 0
        ? `wake_${parent.id}_${reports[0]!.id}_${reports[reports.length - 1]!.id}_${reports.length}${opts?.forceBatchId ? `_flush_${opts.forceBatchId}` : ""}`
        : `wake_${parent.id}_flush_${opts?.forceBatchId ?? "manual"}_${Date.now()}`;

    const submitParams = {
      callerId: "hub:child_wakeup",
      requestId,
      sessionId: parent.id,
      userPrompt: combinedPrompt,
      cwd,
      useSandbox: this.ctx.defaultUseSandbox,
      eventKind: "child_report" as const,
      eventMeta: {
        reports: reports.map((r) => ({
          childSessionId: r.childSessionId,
          botName: r.botName,
          status: r.status,
          summaryText: r.summaryText,
          ...(r.batchId ? { batchId: r.batchId } : {}),
          ...(r.meta ? { meta: r.meta } : {}),
        })),
        ...(opts?.forceBatchId ? { flushedBatchId: opts.forceBatchId } : {}),
      },
    };

    const needsAsyncBrief =
      this.ctx.hasContinuityBriefGenerator &&
      this.ctx.orchestrator.assessRollover(parent.id).level === "hard_rollover";
    if (needsAsyncBrief) {
      this.ctx.childReportFlushInFlight.add(parent.id);
      void this.ctx.services.turnLifecycle
        .submitTurnWithBriefRefreshAsync(submitParams)
        .then(() => {
          this.ctx.orchestrator.markPendingChildReportsConsumed(reportIds);
        })
        .catch((err) => {
          this.recordChildWakeupError(parent.id, reports, err);
        })
        .finally(() => {
          this.ctx.childReportFlushInFlight.delete(parent.id);
        });
      return true;
    }

    try {
      this.ctx.services.turnLifecycle.submitTurnWithBriefRefresh(submitParams);
      // Mark reports consumed ONLY AFTER submitTurn succeeds
      this.ctx.orchestrator.markPendingChildReportsConsumed(reportIds);
      return true;
    } catch (err) {
      // Leave pending_child_reports UNCONSUMED and record a visible error event + channel notification
      this.recordChildWakeupError(parent.id, reports, err);
      return false;
    }
  }

  public wakeAffectedBatchParents(affected: AffectedBatchParent[] | undefined): void {
    if (!affected || affected.length === 0) return;
    const seen = new Set<string>();
    for (const entry of affected) {
      if (!entry.shouldWakeParent || seen.has(entry.parentSessionId)) continue;
      seen.add(entry.parentSessionId);
      this.flushQueuedChildReportsIfIdle(entry.parentSessionId);
    }
  }
}
