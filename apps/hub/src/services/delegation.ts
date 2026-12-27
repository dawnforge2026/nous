import {
  GuardrailError,
  isSilentNoReply,
  type AffectedBatchParent,
  type SessionRecord,
} from "@nous/core-engine";
import { SessionContextModeSchema, type SessionContextMode } from "@nous/protocol";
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

export class DelegationService implements DelegationServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public validateDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
    batchNewWorktreeKeys?: Set<string>,
  ): void {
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
    if (
      task.worktreeMode !== undefined &&
      task.worktreeMode !== "new_worktree" &&
      task.worktreeMode !== "existing_worktree" &&
      task.worktreeMode !== "main_checkout"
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

    if (task.entityKey) {
      let cursor: SessionRecord | null = callerSess;
      while (cursor) {
        if (cursor.botId === targetBot.id && cursor.entityKey === task.entityKey) {
          throw new GuardrailError(
            "DELEGATION_CYCLE_DETECTED",
            `Cycle detected: bot=${targetBot.id} entity=${task.entityKey} already active in ancestor chain`,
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

    const explicitProjectRef = typeof task.projectId === "string" ? task.projectId.trim() : "";
    const effectiveProjectRef =
      explicitProjectRef ||
      ((task.createWorktree || task.worktreeMode) && targetBot.defaultProjectId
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
        task.worktreeMode ??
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
      const explicitProjectRef = typeof task.projectId === "string" ? task.projectId.trim() : "";
      const effectiveProjectRef =
        explicitProjectRef ||
        ((task.createWorktree || task.worktreeMode) && targetBot.defaultProjectId
          ? targetBot.defaultProjectId
          : "");

      if (effectiveProjectRef) {
        const project = this.ctx.services.workstream.resolveProjectByIdOrName(effectiveProjectRef);
        if (!project) {
          throw new Error(`PROJECT_NOT_FOUND: Unknown project ${effectiveProjectRef}`);
        }
        const requestedNodeId = typeof task.nodeId === "string" ? task.nodeId.trim() : "";
        if (requestedNodeId && requestedNodeId !== project.nodeId) {
          throw new Error(
            `NODE_MISMATCH: Project "${project.name}" (${project.id}) lives on node "${project.nodeId}", not "${requestedNodeId}".`,
          );
        }
        const wtMode: "new_worktree" | "existing_worktree" | "main_checkout" =
          task.worktreeMode ??
          (task.createWorktree
            ? "new_worktree"
            : task.worktreePath?.trim()
              ? "existing_worktree"
              : "new_worktree");

        const provisioned = await this.ctx.services.workstream.provisionProjectWorktree({
          project,
          mode: wtMode,
          workstreamId: effectiveWorkstreamId,
          branch: task.branch,
          baseRef: task.baseRef,
          worktreePath: task.worktreePath,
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

        try {
          childSess = this.ctx.orchestrator.createSession({
            botId: targetBot.id,
            nodeId: project.nodeId,
            parentSessionId: callerSess.id,
            entityKey: typeof task.entityKey === "string" ? task.entityKey : undefined,
            projectId: project.id,
            workstreamId: effectiveWorkstreamId,
            stageTag,
            contextMode,
            worktreeId: provisioned.worktreeId,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
          });
          createdNewSession = true;
        } catch (err) {
          if (createdNewWorktree) {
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
          throw err;
        }
        resolvedCwd = resolvedCwd ?? provisioned.worktreePath;
      } else {
        childSess = this.ctx.orchestrator.createSession({
          botId: targetBot.id,
          nodeId:
            typeof task.nodeId === "string" && task.nodeId.trim()
              ? task.nodeId.trim()
              : targetBot.defaultNodeId,
          parentSessionId: callerSess.id,
          entityKey: typeof task.entityKey === "string" ? task.entityKey : undefined,
          workstreamId: effectiveWorkstreamId,
          stageTag,
          contextMode,
          worktreeId: typeof task.worktreeId === "string" ? task.worktreeId : undefined,
          worktreePath: typeof task.worktreePath === "string" ? task.worktreePath : undefined,
          branchName: typeof task.branch === "string" ? task.branch : undefined,
        });
        createdNewSession = true;
        resolvedCwd =
          resolvedCwd ??
          (typeof task.worktreePath === "string" && task.worktreePath.trim()
            ? task.worktreePath.trim()
            : undefined);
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

    // Strictly intersection-checked Soft L2 grant inheritance (never self-mints unapproved or Hard L2 grants)
    let inheritedSoftGrants: string[] | undefined;
    if (Array.isArray(task.inheritedSoftGrants) && task.inheritedSoftGrants.length > 0) {
      const copied = this.ctx.orchestrator.copyInheritedSoftGrants({
        fromSessionId: callerSess.id,
        toSessionId: childSess.id,
        requestedRules: task.inheritedSoftGrants,
        grantedBy: `delegate:${callerSess.id}`,
      });
      if (copied.length > 0) {
        inheritedSoftGrants = copied.map((g) =>
          g.targetScope === "*" ? g.matchedRule : `${g.matchedRule}:${g.targetScope}`,
        );
      }
    }

    return {
      targetBot,
      childSess,
      prompt,
      cwd,
      useSandbox,
      createdNewSession,
      ...(inheritedSoftGrants ? { inheritedSoftGrants } : {}),
      ...(createdNewWorktree ? { createdNewWorktree } : {}),
    };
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

  public handleChildSessionTerminalEvent(
    childSessionId: string,
    status: "succeeded" | "failed",
    summaryText: string,
  ): void {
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

    // Filter silent NO_REPLY sentinel so silent child turns never trigger noisy parent wakeups
    // (if part of a batch, still advance batch completion so peer reports are not deadlocked)
    if (status === "succeeded" && isSilentNoReply(summaryText)) {
      if (batch) {
        const { shouldWakeParent } = this.ctx.orchestrator.recordBatchChildCompletion(
          batch.id,
          childSessionId,
          status,
        );
        if (shouldWakeParent) {
          const parent = resolveParent();
          if (parent) {
            this.flushQueuedChildReportsIfIdle(parent.id);
          }
        }
      }
      return;
    }

    const parent = resolveParent();
    if (!parent) return;

    const child = this.ctx.orchestrator.getSession(childSessionId);
    const childBot = child ? this.ctx.orchestrator.getBot(child.botId) : null;
    const botName = childBot?.name ?? child?.botId ?? "child-bot";

    this.ctx.orchestrator.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId,
      botName,
      status,
      summaryText: summaryText.trim().slice(0, 4000) || `(${status})`,
      batchId: batch?.id ?? null,
    });

    if (batch) {
      const { shouldWakeParent } = this.ctx.orchestrator.recordBatchChildCompletion(
        batch.id,
        childSessionId,
        status,
      );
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

  public flushQueuedChildReportsIfIdle(parentSessionId: string): void {
    if (this.ctx.childReportFlushInFlight.has(parentSessionId)) return;
    const parent = this.ctx.orchestrator.getSession(parentSessionId);
    if (!parent || parent.status !== "idle") return;

    // [BE-P0-1] Non-destructive peek BEFORE submitTurn so budget/session failures NEVER lose child reports
    const reports = this.ctx.orchestrator.peekPendingChildReports(parent.id, { readyOnly: true });
    if (reports.length === 0) return;

    const parentBot = this.ctx.orchestrator.getBot(parent.botId);
    const blocks = reports.map(
      (r) =>
        `[CHILD_REPORT from ${r.botName} (session=${r.childSessionId}, status=${r.status})]\n${r.summaryText}`,
    );
    const combinedPrompt = blocks.join("\n\n");
    // Never check remote parentBot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
    const cwd =
      this.ctx.sessionLastCwd.get(parent.id) ??
      (parent.worktreePath?.trim() || undefined) ??
      (parentBot?.homeDir?.trim() || undefined) ??
      this.ctx.defaultCwd ??
      process.cwd();
    const reportIds = reports.map((r) => r.id);

    const submitParams = {
      callerId: "hub:child_wakeup",
      requestId: `wake_${parent.id}_${reports[0]!.id}_${reports[reports.length - 1]!.id}_${reports.length}`,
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
        })),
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
      return;
    }

    try {
      this.ctx.services.turnLifecycle.submitTurnWithBriefRefresh(submitParams);
      // Mark reports consumed ONLY AFTER submitTurn succeeds
      this.ctx.orchestrator.markPendingChildReportsConsumed(reportIds);
    } catch (err) {
      // Leave pending_child_reports UNCONSUMED and record a visible error event + channel notification
      this.recordChildWakeupError(parent.id, reports, err);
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
