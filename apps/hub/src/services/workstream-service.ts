import { randomUUID } from "node:crypto";
import {
  GuardrailError,
  isSilentNoReply,
  type NodeRecord,
  type SessionRecord,
} from "@nous/core-engine";
import {
  distillSkillDraftFromFriction,
  extractFrictionEntries,
  hasExplicitFrictionHeading,
  parseAndValidateSkillMarkdown,
  redactSecrets,
  redactUnknownPayload,
  toBotSlug,
} from "@nous/knowledge";
import {
  WORKSTREAM_CLOSURE_MAX_BYTES,
  type CowStrategy,
  type ProjectRecord,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
  type WorktreePoolAcquireResult,
  type WorktreeRecord,
  type WorktreeStatus,
} from "@nous/protocol";
import type {
  HubContext,
  SuggestedWorkstreamDraft,
  WorkstreamClosureReport,
  WorkstreamServiceFacade,
} from "../context.js";
import {
  extractFirstNonHeadingParagraph,
  extractMinimalBriefExcerpt,
  sanitizeTextForClosure,
  truncateToUtf8Bytes,
} from "../utils/http-helpers.js";
import {
  dirnameRemotePath,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
  joinRemotePath,
  normalizeRemotePath,
  slugifyBranchSegment,
} from "../utils/path-git.js";

export class WorkstreamService implements WorkstreamServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public resolveProjectByIdOrName(ref: string): ProjectRecord | null {
    const trimmed = ref.trim();
    if (!trimmed) return null;
    return (
      this.ctx.orchestrator.getProject(trimmed) ??
      this.ctx.orchestrator.listProjects().find((p) => p.name === trimmed) ??
      null
    );
  }

  /**
   * Shared Project/Worktree provisioning helper used by:
   * - `POST /api/v1/projects/:id/sessions`
   * - `POST /api/v1/workstreams/:id/sessions`
   * - `nous_bot_delegate` and `nous_bot_delegate_batch`
   */
  public async provisionProjectWorktree(params: {
    project: ProjectRecord;
    mode: "new_worktree" | "existing_worktree" | "main_checkout";
    workstreamId?: string | null;
    branch?: string;
    baseRef?: string;
    worktreePath?: string;
    titleHint?: string;
  }): Promise<{
    worktreeId: string;
    worktreePath: string;
    branchName: string;
    worktreeRecord?: WorktreeRecord;
    worktreeInfo?: Record<string, unknown>;
  }> {
    const { project, mode } = params;
    const node = this.ctx.orchestrator.getNode(project.nodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${project.nodeId}`);
    }

    if (mode === "new_worktree") {
      if (!this.ctx.nodeBridge.isNodeConnected(project.nodeId)) {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${project.nodeId}" is offline; cannot create worktree.`,
        );
      }
      const branch =
        params.branch?.trim() ||
        `nous/${slugifyBranchSegment(params.titleHint ?? "thread")}-${randomUUID().slice(0, 6)}`;
      const baseRef = params.baseRef?.trim() || project.defaultBranch;
      let targetWorktreePath = params.worktreePath?.trim();

      // Fast path: when project has a pre-warmed worktreePoolRoot and caller did not request a
      // specific custom worktreePath, acquire an idle slot in < 1s with preserved node_modules.
      // Any pool error/exhaustion logs a warning and falls back transparently to worktree.create.
      const poolRoot = project.worktreePoolRoot?.trim() || "";
      if (poolRoot && !targetWorktreePath) {
        const poolAllowed =
          node.allowedRoots.length === 0 ||
          isUnderRemoteRoot(node.platform, poolRoot, node.allowedRoots);
        if (!poolAllowed) {
          console.warn(
            `[workstream] project "${project.id}" worktreePoolRoot is outside allowedRoots on node "${node.id}"; falling back to worktree.create`,
          );
        } else {
          try {
            const ownerLabel = params.titleHint?.trim().slice(0, 160);
            const acquired = await this.ctx.nodeBridge.callNodeRpc<WorktreePoolAcquireResult>(
              project.nodeId,
              "worktree.pool.acquire",
              {
                repoPath: project.repoPath,
                poolRoot,
                branch,
                baseRef,
                ...(ownerLabel ? { ownerLabel } : {}),
                ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
                autoExpandMax: 6,
              },
              { priority: "normal", timeoutMs: 10_000 },
            );

            const cowStrategy: CowStrategy =
              acquired.slot?.cowStrategy === "apfs" || acquired.slot?.cowStrategy === "reflink"
                ? acquired.slot.cowStrategy
                : "none";
            const slotId = acquired.slot?.slotId?.trim() || null;

            const record = this.ctx.orchestrator.recordWorktree({
              nodeId: project.nodeId,
              projectId: project.id,
              workstreamId: params.workstreamId ?? null,
              repoPath: project.repoPath,
              worktreePath: acquired.worktreePath,
              branch: acquired.branch,
              baseRef: acquired.baseRef || baseRef,
              cowStrategy,
              worktreePoolSlot: slotId,
              status: "active",
            });

            return {
              worktreeId: record.id,
              worktreePath: acquired.worktreePath,
              branchName: acquired.branch,
              worktreeRecord: record,
              worktreeInfo: {
                ...acquired,
                id: record.id,
                worktreePoolSlot: slotId,
                fromPool: true,
              },
            };
          } catch (err) {
            const reason = redactSecrets(err instanceof Error ? err.message : String(err));
            console.warn(
              `[workstream] worktree.pool.acquire failed for project "${project.id}" on node "${project.nodeId}"; falling back to worktree.create: ${reason}`,
            );
          }
        }
      }

      if (!targetWorktreePath) {
        const parentDir = dirnameRemotePath(node.platform, project.repoPath);
        const wtFolder = `${slugifyBranchSegment(project.name)}-${slugifyBranchSegment(branch)}`;
        if (isUnderRemoteRoot(node.platform, parentDir, node.allowedRoots)) {
          targetWorktreePath = joinRemotePath(node.platform, parentDir, ".nous-worktrees", wtFolder);
        } else {
          targetWorktreePath = joinRemotePath(
            node.platform,
            project.repoPath,
            ".nous-worktrees",
            wtFolder,
          );
        }
      } else if (!isUnderRemoteRoot(node.platform, targetWorktreePath, node.allowedRoots)) {
        throw new GuardrailError(
          "PATH_OUTSIDE_ALLOWED_ROOTS",
          `Worktree path "${targetWorktreePath}" is outside allowedRoots for node "${node.id}".`,
        );
      }

      const created = await this.ctx.nodeBridge.callNodeRpc<{
        worktreePath: string;
        branch: string;
        headOid: string;
        cowStrategy: string;
        copiedIncludes: string[];
      }>(
        project.nodeId,
        "worktree.create",
        {
          repoPath: project.repoPath,
          worktreePath: targetWorktreePath,
          branch,
          baseRef,
        },
        { priority: "normal", timeoutMs: 120_000 },
      );

      const cowStrategy: CowStrategy =
        created.cowStrategy === "apfs" || created.cowStrategy === "reflink"
          ? created.cowStrategy
          : "none";

      const record = this.ctx.orchestrator.recordWorktree({
        nodeId: project.nodeId,
        projectId: project.id,
        workstreamId: params.workstreamId ?? null,
        repoPath: project.repoPath,
        worktreePath: created.worktreePath,
        branch: created.branch,
        baseRef,
        cowStrategy,
        status: "active",
      });

      return {
        worktreeId: record.id,
        worktreePath: created.worktreePath,
        branchName: created.branch,
        worktreeRecord: record,
        worktreeInfo: { ...created, id: record.id },
      };
    }

    if (mode === "existing_worktree") {
      let targetPath = params.worktreePath?.trim();
      let matchedLedger: WorktreeRecord | undefined;

      if (!targetPath && params.workstreamId) {
        const activeLedger = this.ctx.orchestrator.listWorktrees({
          workstreamId: params.workstreamId,
          projectId: project.id,
          status: "active",
        });
        const requestedBranch = params.branch?.trim();
        matchedLedger =
          (requestedBranch ? activeLedger.find((w) => w.branch === requestedBranch) : undefined) ??
          activeLedger[0];
        if (matchedLedger) {
          targetPath = matchedLedger.worktreePath;
        }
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

      let branchName = params.branch?.trim() || matchedLedger?.branch || project.defaultBranch;
      const baseRef = params.baseRef?.trim() || matchedLedger?.baseRef || project.defaultBranch;

      if (this.ctx.nodeBridge.isNodeConnected(project.nodeId)) {
        const liveStatus = await this.ctx.nodeBridge
          .callNodeRpc<{ branch?: string; headOid?: string }>(
            project.nodeId,
            "worktree.status",
            { worktreePath: targetPath, repoPath: project.repoPath, baseRef },
            { priority: "normal", timeoutMs: 10_000 },
          )
          .catch(() => null);
        if (liveStatus?.branch) {
          branchName = liveStatus.branch;
        }
      }

      const isMainCheckoutPath =
        normalizeRemotePath(node.platform, targetPath) ===
        normalizeRemotePath(node.platform, project.repoPath);

      if (!isMainCheckoutPath) {
        const record = this.ctx.orchestrator.recordWorktree({
          ...(matchedLedger ? { id: matchedLedger.id } : {}),
          nodeId: project.nodeId,
          projectId: project.id,
          workstreamId: params.workstreamId ?? matchedLedger?.workstreamId ?? null,
          repoPath: project.repoPath,
          worktreePath: targetPath,
          branch: branchName,
          baseRef,
          cowStrategy: matchedLedger?.cowStrategy ?? "none",
          status: "active",
        });
        return {
          worktreeId: record.id,
          worktreePath: targetPath,
          branchName,
          worktreeRecord: record,
          worktreeInfo: { ...record },
        };
      }

      return {
        worktreeId: `wt_main_${project.id}`,
        worktreePath: targetPath,
        branchName,
      };
    }

    // mode === "main_checkout"
    let branchName = params.branch?.trim() || project.defaultBranch;
    if (this.ctx.nodeBridge.isNodeConnected(project.nodeId)) {
      const liveStatus = await this.ctx.nodeBridge
        .callNodeRpc<{ branch?: string }>(
          project.nodeId,
          "worktree.status",
          { worktreePath: project.repoPath },
          { priority: "normal", timeoutMs: 10_000 },
        )
        .catch(() => null);
      if (liveStatus?.branch) {
        branchName = liveStatus.branch;
      }
    }
    return {
      worktreeId: `wt_main_${project.id}`,
      worktreePath: project.repoPath,
      branchName,
    };
  }

  /**
   * Builds dynamic `## Active Workstream Context` appended to the turn system prompt
   * ONLY when the session is bound to an `active` workstream. Returns `""` (0 bytes)
   * for unbound sessions or `archived` workstreams.
   */
  public buildActiveWorkstreamContext(sess: SessionRecord): string {
    if (!sess.workstreamId) return "";
    const ws = this.ctx.orchestrator.getWorkstream(sess.workstreamId);
    if (!ws || ws.status !== "active") return "";

    const coordBot = ws.coordinatorBotId ? this.ctx.orchestrator.getBot(ws.coordinatorBotId) : null;
    const botsById = new Map(this.ctx.orchestrator.listBots().map((b) => [b.id, b]));
    const projectsById = new Map(this.ctx.orchestrator.listProjects().map((p) => [p.id, p]));

    const activeWorktrees = this.ctx.orchestrator.listWorktrees({
      workstreamId: ws.id,
      status: "active",
    });
    const wsSessions = this.ctx.orchestrator
      .listSessionsByWorkstream(ws.id)
      .filter((s) => !s.archived && s.status !== "closed")
      .slice(0, 20);
    const docs = this.ctx.orchestrator.listWorkstreamDocs(ws.id);

    const lines: string[] = [
      "## Active Workstream Context",
      `- Workstream: ${ws.title} (id: \`${ws.id}\`)`,
      ws.coordinatorBotId
        ? `- Coordinator Bot: ${coordBot ? `${coordBot.name} (\`${coordBot.id}\`)` : `\`${ws.coordinatorBotId}\``} — single-writer for brief & docs via MCP`
        : "- Coordinator Bot: _(unassigned; any L1 Bot may update brief & docs)_",
      ...(ws.tags.length > 0 ? [`- Tags: ${ws.tags.join(", ")}`] : []),
      `- Current Session Mode: \`${sess.contextMode}\`${sess.stageTag ? ` | Stage: \`${sess.stageTag}\`` : ""}`,
      "",
      "### Active Worktrees",
    ];

    if (activeWorktrees.length === 0) {
      lines.push("- _(none)_");
    } else {
      lines.push("| Node | Project | Branch | Base | Worktree Path |");
      lines.push("| --- | --- | --- | --- | --- |");
      for (const wt of activeWorktrees) {
        const projLabel = wt.projectId
          ? (projectsById.get(wt.projectId)?.name ?? wt.projectId)
          : "-";
        lines.push(
          `| ${wt.nodeId} | ${projLabel} | \`${wt.branch}\` | \`${wt.baseRef || "-"}\` | \`${wt.worktreePath}\` |`,
        );
      }
    }

    lines.push("", "### Active Sessions");
    if (wsSessions.length === 0) {
      lines.push("- _(none)_");
    } else {
      for (const s of wsSessions) {
        const bName = botsById.get(s.botId)?.name ?? s.botId;
        const selfMarker = s.id === sess.id ? " _(current)_" : "";
        lines.push(
          `- \`${s.id}\`${selfMarker} | bot=${bName} | stage=${s.stageTag ?? "-"} | status=${s.status} | branch=${s.branchName ?? "-"}`,
        );
      }
    }

    lines.push("", "### On-Demand Docs (call `nous_workstream_read_doc` with `slug`)");
    if (docs.length === 0) {
      lines.push("- _(none)_");
    } else {
      for (const d of docs) {
        lines.push(`- \`${d.slug}\` — ${d.title} (${d.byteSize} bytes)`);
      }
    }

    lines.push("", "### Shared Brief");
    if (sess.contextMode === "minimal") {
      const excerpt = extractMinimalBriefExcerpt(ws.briefMd, 600);
      lines.push(excerpt || "_(empty)_");
      lines.push(
        "",
        "_(Minimal context mode active for independent perspective. Call `nous_workstream_get` for the full brief or `nous_workstream_read_doc` for specific documents on demand.)_",
      );
    } else {
      lines.push(ws.briefMd.trim() || "_(empty)_");
    }

    return lines.join("\n");
  }

  /**
   * Enforces workstream existence, active (non-archived) status, and the strict single-writer rule
   * for `briefMd` updates (`nous_workstream_update_brief`).
   */
  public resolveWritableWorkstreamForMcp(
    callerSessionId: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord } {
    const callerSess = this.ctx.orchestrator.getSession(callerSessionId);
    if (!callerSess) {
      throw new Error(`SESSION_NOT_FOUND: ${callerSessionId}`);
    }
    const wsId = requestedWorkstreamId?.trim() || callerSess.workstreamId;
    if (!wsId) {
      throw new Error(
        "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
      );
    }
    const ws = this.ctx.orchestrator.getWorkstream(wsId);
    if (!ws) {
      throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
    }
    if (ws.status === "archived") {
      throw new Error(
        `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived and read-only. Reopen it first before editing.`,
      );
    }
    if (ws.coordinatorBotId && callerSess.botId !== ws.coordinatorBotId) {
      const coordBot = this.ctx.orchestrator.getBot(ws.coordinatorBotId);
      const coordLabel = coordBot ? `${coordBot.name} (${coordBot.id})` : ws.coordinatorBotId;
      throw new Error(
        `WORKSTREAM_SINGLE_WRITER_VIOLATION: Workstream "${ws.title}" (${ws.id}) is coordinated by Bot ${coordLabel}. Only the coordinator Bot (or human via REST/UI) can modify briefMd. Report your proposed brief updates back to the coordinator Bot instead.`,
      );
    }
    if (!ws.coordinatorBotId && callerSess.workstreamId !== ws.id) {
      throw new Error(
        `WORKSTREAM_NOT_BOUND: Session ${callerSess.id} is not bound to workstream ${ws.id}.`,
      );
    }
    return { callerSess, ws };
  }

  /**
   * Multi-bot workstream document write guard (`nous_workstream_write_doc`):
   * - Allows ANY L1+ bot bound to the active workstream (or its coordinatorBotId) to create/update docs.
   * - Prevents participating bots from clobbering another bot's doc (`DOC_OWNED_BY_ANOTHER_BOT`),
   *   while the coordinator Bot can still manage all docs in the workstream.
   */
  public resolveWorkstreamForDocWriteMcp(
    callerSessionId: string,
    slug: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord; existingDoc: WorkstreamDoc | null } {
    const callerSess = this.ctx.orchestrator.getSession(callerSessionId);
    if (!callerSess) {
      throw new Error(`SESSION_NOT_FOUND: ${callerSessionId}`);
    }
    const wsId = requestedWorkstreamId?.trim() || callerSess.workstreamId;
    if (!wsId) {
      throw new Error(
        "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
      );
    }
    const ws = this.ctx.orchestrator.getWorkstream(wsId);
    if (!ws) {
      throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
    }
    if (ws.status === "archived") {
      throw new Error(
        `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived and read-only. Reopen it first before editing.`,
      );
    }
    const isCoordinator = Boolean(ws.coordinatorBotId && callerSess.botId === ws.coordinatorBotId);
    const isBoundParticipant = callerSess.workstreamId === ws.id;
    if (!isCoordinator && !isBoundParticipant) {
      throw new Error(
        `WORKSTREAM_NOT_BOUND: Session "${callerSess.id}" is not bound to workstream "${ws.title}" (${ws.id}). Only bound participating L1+ Bots or the coordinator Bot can write workstream_docs.`,
      );
    }
    const existingDoc = this.ctx.orchestrator.getWorkstreamDoc(ws.id, slug);
    if (existingDoc && !isCoordinator && existingDoc.authorBotId !== callerSess.botId) {
      const ownerLabel = existingDoc.authorBotId
        ? (() => {
            const ownerBot = this.ctx.orchestrator.getBot(existingDoc.authorBotId);
            return ownerBot
              ? `Bot ${ownerBot.name} (${ownerBot.id})`
              : `Bot ${existingDoc.authorBotId}`;
          })()
        : "Human Owner";
      throw new Error(
        `DOC_OWNED_BY_ANOTHER_BOT: Document "${slug}" in workstream "${ws.title}" is owned by ${ownerLabel}. Choose a distinct slug for your document or ask the author/coordinator Bot to update it.`,
      );
    }
    return { callerSess, ws, existingDoc };
  }

  public isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    return this.ctx.orchestrator.isReadOnlyOrNonOwnerSession(sessionId);
  }

  public isSessionSelfOrDescendant(ancestorId: string, target: SessionRecord): boolean {
    if (target.id === ancestorId) return true;
    const visited = new Set<string>([target.id]);
    let currentParentId = target.parentSessionId;
    while (currentParentId) {
      if (currentParentId === ancestorId) return true;
      if (visited.has(currentParentId)) break;
      visited.add(currentParentId);
      const parent = this.ctx.orchestrator.getSession(currentParentId);
      if (!parent) break;
      currentParentId = parent.parentSessionId;
    }
    return false;
  }

  public resolveAllowedRepoFilesRoots(
    node: NodeRecord,
    cwd: string,
  ): { allowed: boolean; baseRoots?: string[] } {
    if (!isPathPlatformCompatible(node.platform, cwd)) {
      return { allowed: false };
    }
    if (node.allowedRoots.length > 0) {
      return { allowed: isUnderRemoteRoot(node.platform, cwd, node.allowedRoots) };
    }
    // Fail-closed when allowedRoots is empty: never allow arbitrary filesystem reads.
    // Permit only paths under a registered project repoPath, registered non-cleaned worktree,
    // or active session worktreePath/cwd on this node — and return the matched base roots so
    // NodeAgent / repo-files enforces canonical realpathSync containment against symlink escapes.
    const knownRoots: string[] = [];
    for (const project of this.ctx.orchestrator.listProjects()) {
      if (project.nodeId === node.id && project.repoPath.trim()) {
        knownRoots.push(project.repoPath);
      }
    }
    for (const wt of this.ctx.orchestrator.listWorktrees()) {
      if (wt.nodeId === node.id && wt.status !== "cleaned" && wt.worktreePath.trim()) {
        knownRoots.push(wt.worktreePath);
      }
    }
    for (const sess of this.ctx.orchestrator.listSessions()) {
      if (sess.nodeId !== node.id || sess.archived || sess.status === "closed") continue;
      if (sess.worktreePath?.trim()) {
        knownRoots.push(sess.worktreePath);
      }
      const lastCwd = this.ctx.sessionLastCwd.get(sess.id);
      if (lastCwd?.trim()) {
        knownRoots.push(lastCwd);
      }
    }
    if (knownRoots.length === 0) {
      return { allowed: false };
    }
    const matchedRoots: string[] = [];
    const seen = new Set<string>();
    for (const root of knownRoots) {
      if (!isUnderRemoteRoot(node.platform, cwd, [root])) continue;
      const norm = normalizeRemotePath(node.platform, root);
      const dedupeKey = node.platform === "win32" ? norm.toLowerCase() : norm;
      if (norm && !seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        matchedRoots.push(norm);
      }
    }
    if (matchedRoots.length === 0) {
      return { allowed: false };
    }
    return { allowed: true, baseRoots: matchedRoots };
  }

  public async probeWorktreeHealth(wt: WorktreeRecord): Promise<WorkstreamWorktreeHealth> {
    const nodeOnline = this.ctx.nodeBridge.isNodeConnected(wt.nodeId);
    if (wt.status === "cleaned") {
      return {
        worktree: wt,
        nodeOnline,
        safeToRemove: true,
      };
    }
    if (!nodeOnline) {
      return {
        worktree: wt,
        nodeOnline: false,
        safeToRemove: false,
        warning: `Node "${wt.nodeId}" is offline; cannot verify Git working tree or merge status.`,
      };
    }

    try {
      const status = await this.ctx.nodeBridge.callNodeRpc<WorktreeStatus>(
        wt.nodeId,
        "worktree.status",
        {
          worktreePath: wt.worktreePath,
          repoPath: wt.repoPath,
          ...(wt.baseRef ? { baseRef: wt.baseRef } : {}),
        },
        { priority: "normal", timeoutMs: 15_000 },
      );

      if (status.exists === false) {
        return {
          worktree: wt,
          nodeOnline: true,
          status,
          safeToRemove: true,
          warning: "Worktree directory no longer exists on disk (safe to clean up ledger entry).",
        };
      }

      const warnings: string[] = [];
      const branchLabel = status.branch || wt.branch || "HEAD";
      const isDirty =
        !status.clean ||
        status.stagedCount > 0 ||
        status.unstagedCount > 0 ||
        status.untrackedCount > 0;
      if (isDirty) {
        warnings.push(
          `Uncommitted changes (${status.stagedCount} staged, ${status.unstagedCount} unstaged, ${status.untrackedCount} untracked)`,
        );
      }

      // Fail-closed merge verification: missing or unresolvable baseRef MUST require force confirmation
      const baseRefTrimmed = wt.baseRef?.trim() ?? "";
      if (!baseRefTrimmed) {
        warnings.push(
          `Base ref is missing for branch "${branchLabel}"; cannot verify merge status (requires force confirmation)`,
        );
      } else if (status.mergedIntoBase === undefined) {
        warnings.push(
          `Base ref "${baseRefTrimmed}" could not be resolved to verify merge status for branch "${branchLabel}" (requires force confirmation)`,
        );
      } else if (status.mergedIntoBase === false || (status.aheadOfBase ?? 0) > 0) {
        const aheadOfBase = typeof status.aheadOfBase === "number" ? status.aheadOfBase : 0;
        warnings.push(
          aheadOfBase > 0
            ? `Unmerged commits on branch "${branchLabel}" (${aheadOfBase} commit(s) ahead of ${baseRefTrimmed})`
            : `Branch "${branchLabel}" is not merged into ${baseRefTrimmed}`,
        );
      }

      if (typeof status.ahead === "number" && status.ahead > 0) {
        warnings.push(
          `Unpushed commits on branch "${branchLabel}" (${status.ahead} commit(s) ahead of upstream)`,
        );
      }

      const safeToRemove =
        warnings.length === 0 &&
        Boolean(baseRefTrimmed) &&
        status.mergedIntoBase === true &&
        status.clean &&
        (status.aheadOfBase ?? 0) === 0 &&
        (status.ahead ?? 0) === 0;

      return {
        worktree: wt,
        nodeOnline: true,
        status,
        safeToRemove,
        ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        worktree: wt,
        nodeOnline: true,
        safeToRemove: false,
        error,
        warning: `Failed to inspect worktree status on node "${wt.nodeId}": ${error}`,
      };
    }
  }

  /**
   * Releases a pooled worktree slot back to `idle` via `worktree.pool.release` (preserving
   * `node_modules` and CoW dependencies), or destroys a non-pooled worktree via `worktree.remove`.
   */
  public async releaseOrRemoveWorktree(
    wt: WorktreeRecord,
    opts?: { force?: boolean; exists?: boolean; deleteBranch?: boolean },
  ): Promise<{ mode: "pool_release" | "remove"; slotId?: string }> {
    const slotId = wt.worktreePoolSlot?.trim() || "";
    if (slotId) {
      const project = wt.projectId ? this.ctx.orchestrator.getProject(wt.projectId) : null;
      const node = this.ctx.orchestrator.getNode(wt.nodeId);
      const poolRoot =
        project?.worktreePoolRoot?.trim() ||
        dirnameRemotePath(node?.platform ?? "linux", wt.worktreePath);
      await this.ctx.nodeBridge.callNodeRpc(
        wt.nodeId,
        "worktree.pool.release",
        {
          repoPath: wt.repoPath,
          poolRoot,
          slotIdOrPath: slotId,
          ...(wt.baseRef?.trim() ? { baseRef: wt.baseRef.trim() } : {}),
          deleteBranch: Boolean(opts?.deleteBranch),
        },
        { priority: "normal", timeoutMs: 30_000 },
      );
      this.ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
      return { mode: "pool_release", slotId };
    }

    if (opts?.exists === false) {
      await this.ctx.nodeBridge
        .callNodeRpc(
          wt.nodeId,
          "worktree.remove",
          { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: true },
          { priority: "normal", timeoutMs: 30_000 },
        )
        .catch(() => undefined);
      this.ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
      return { mode: "remove" };
    }

    await this.ctx.nodeBridge.callNodeRpc(
      wt.nodeId,
      "worktree.remove",
      { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: Boolean(opts?.force) },
      { priority: "normal", timeoutMs: 30_000 },
    );
    this.ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
    return { mode: "remove" };
  }

  /**
   * Cleans up selected worktrees on Workstream archive (releasing pooled slots via
   * `worktree.pool.release` instead of destructive `worktree.remove`), and when
   * `removeWorktreeIds` is omitted automatically releases any clean/merged pooled slots
   * back to `idle` without risking uncommitted/unmerged work.
   */
  public async cleanupWorkstreamWorktreesForArchive(params: {
    workstreamId: string;
    removeWorktreeIds?: string[];
    forceWorktreeIds?: string[];
  }): Promise<{
    removedWorktreeIds: string[];
    releasedPoolSlotIds: string[];
    failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }>;
  }> {
    const worktrees = this.ctx.orchestrator.listWorktrees({ workstreamId: params.workstreamId });
    const wtById = new Map(worktrees.map((w) => [w.id, w]));
    const explicitRemoveIds =
      params.removeWorktreeIds !== undefined ? [...new Set(params.removeWorktreeIds)] : null;
    const forceIds = new Set(params.forceWorktreeIds ?? []);
    const removedWorktreeIds: string[] = [];
    const releasedPoolSlotIds: string[] = [];
    const failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }> = [];

    if (explicitRemoveIds !== null) {
      for (const wtId of explicitRemoveIds) {
        const wt = wtById.get(wtId);
        if (!wt) {
          failedWorktrees.push({
            worktreeId: wtId,
            error: `Worktree ${wtId} is not linked to workstream ${params.workstreamId}`,
          });
          continue;
        }
        if (wt.status === "cleaned") {
          removedWorktreeIds.push(wt.id);
          continue;
        }

        const health = await this.probeWorktreeHealth(wt);
        const force = forceIds.has(wt.id);

        if (!health.nodeOnline) {
          failedWorktrees.push({
            worktreeId: wt.id,
            worktreePath: wt.worktreePath,
            error: `Node "${wt.nodeId}" is offline; cannot safely remove worktree.`,
          });
          continue;
        }

        if (!health.safeToRemove && !force) {
          failedWorktrees.push({
            worktreeId: wt.id,
            worktreePath: wt.worktreePath,
            error: `Refusing to remove unsafe worktree without forceWorktreeIds confirmation: ${health.warning ?? health.error ?? "dirty or unmerged"}`,
          });
          continue;
        }

        try {
          const outcome = await this.releaseOrRemoveWorktree(wt, {
            force,
            exists: health.status?.exists,
          });
          removedWorktreeIds.push(wt.id);
          if (outcome.mode === "pool_release" && outcome.slotId) {
            releasedPoolSlotIds.push(outcome.slotId);
          }
        } catch (err) {
          failedWorktrees.push({
            worktreeId: wt.id,
            worktreePath: wt.worktreePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else {
      // Automatic pooled slot reclamation when archive omits explicit removeWorktreeIds:
      // only release clean & merged slots (or slots explicitly listed in forceWorktreeIds) so
      // dirty/unmerged work is never lost.
      for (const wt of worktrees) {
        if (wt.status === "cleaned" || !wt.worktreePoolSlot?.trim()) continue;
        const force = forceIds.has(wt.id);
        const health = await this.probeWorktreeHealth(wt);
        if (!health.nodeOnline || (!health.safeToRemove && !force)) {
          continue;
        }
        try {
          const outcome = await this.releaseOrRemoveWorktree(wt, {
            force,
            exists: health.status?.exists,
          });
          removedWorktreeIds.push(wt.id);
          if (outcome.mode === "pool_release" && outcome.slotId) {
            releasedPoolSlotIds.push(outcome.slotId);
          }
        } catch (err) {
          const reason = redactSecrets(err instanceof Error ? err.message : String(err));
          console.warn(
            `[workstream] automatic worktree.pool.release failed for worktree "${wt.id}" (slot "${wt.worktreePoolSlot}"): ${reason}`,
          );
        }
      }
    }

    const removedSet = new Set(removedWorktreeIds);
    for (const wt of worktrees) {
      if (!removedSet.has(wt.id) && wt.status === "active") {
        this.ctx.orchestrator.markWorktreeStatus(wt.id, "archived");
      }
    }

    return { removedWorktreeIds, releasedPoolSlotIds, failedWorktrees };
  }

  public buildSuggestedClosureSummary(
    ws: WorkstreamRecord,
    docs: WorkstreamDocSummary[],
    sessions: SessionRecord[],
    worktreeHealths: WorkstreamWorktreeHealth[],
  ): string {
    const botsById = new Map(this.ctx.orchestrator.listBots().map((b) => [b.id, b]));
    const sections: string[] = [`# ${ws.title}`];

    if (ws.tags.length > 0) {
      sections.push(`Tags: ${ws.tags.join(", ")}`);
    }

    const briefTrimmed = ws.briefMd.trim();
    if (briefTrimmed) {
      const briefSnippet =
        briefTrimmed.length > 3200 ? `${briefTrimmed.slice(0, 3200).trimEnd()}\n…` : briefTrimmed;
      sections.push(`## Brief\n${briefSnippet}`);
    }

    if (docs.length > 0) {
      sections.push(
        `## Documents (${docs.length})\n` +
          docs.map((d) => `- \`${d.slug}\`: ${d.title} (${d.byteSize} bytes)`).join("\n"),
      );
    }

    if (sessions.length > 0) {
      sections.push(
        `## Sessions (${sessions.length})\n` +
          sessions
            .slice(0, 30)
            .map((s) => {
              const botName = botsById.get(s.botId)?.name ?? s.botId;
              const label = s.title ?? s.id;
              const stage = s.stageTag ? ` [${s.stageTag}]` : "";
              const branch = s.branchName ? `, branch=${s.branchName}` : "";
              return `- ${label}${stage} — bot=${botName}, status=${s.status}, turns=${s.turnCount}${branch}`;
            })
            .join("\n"),
      );
    }

    if (worktreeHealths.length > 0) {
      sections.push(
        `## Worktrees (${worktreeHealths.length})\n` +
          worktreeHealths
            .map((h) => {
              const wt = h.worktree;
              const state =
                wt.status === "cleaned"
                  ? "cleaned"
                  : h.safeToRemove
                    ? "clean/merged"
                    : (h.warning ?? h.error ?? "needs review");
              return `- \`${wt.branch}\` @ ${wt.nodeId} (\`${wt.worktreePath}\`) — ${state}`;
            })
            .join("\n"),
      );
    }

    return truncateToUtf8Bytes(
      sanitizeTextForClosure(sections.join("\n\n")),
      WORKSTREAM_CLOSURE_MAX_BYTES,
    );
  }

  public buildWorkstreamClosureReport(ws: WorkstreamRecord): WorkstreamClosureReport {
    const botsById = new Map(this.ctx.orchestrator.listBots().map((b) => [b.id, b]));
    const docSummaries = this.ctx.orchestrator.listWorkstreamDocs(ws.id);
    const fullDocs: WorkstreamDoc[] = [];
    for (const ds of docSummaries.slice(0, 20)) {
      const full = this.ctx.orchestrator.getWorkstreamDoc(ws.id, ds.slug);
      if (full) fullDocs.push(full);
    }
    const sessions = this.ctx.orchestrator.listSessionsByWorkstream(ws.id);
    const worktrees = this.ctx.orchestrator.listWorktrees({ workstreamId: ws.id });

    // Extract latest assistant_final conclusions and explicit `## Friction` entries per session
    const sessionConclusions: Array<{
      session: SessionRecord;
      botName: string;
      conclusion: string;
    }> = [];
    const extractedPitfalls: string[] = [];
    const suggestedDrafts: SuggestedWorkstreamDraft[] = [];
    const seenDraftTitles = new Set<string>();

    const buildClosureSkillMarkdown = (params: {
      slugHint: string;
      title: string;
      description: string;
      bodyMd: string;
    }): string => {
      const safeName = toBotSlug(params.slugHint || params.title).replace(/^bot_/, "ws-");
      const safeDesc = sanitizeTextForClosure(params.description || params.title)
        .replace(/[\r\n]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 220) || "Distilled workstream practice";
      const safeBody = sanitizeTextForClosure(params.bodyMd).trim();
      const markdown = [
        "---",
        `name: ${safeName}`,
        `description: ${JSON.stringify(safeDesc)}`,
        "---",
        "",
        safeBody,
      ].join("\n");
      // Validate strictly via parseAndValidateSkillMarkdown so owner approval never hits INVALID_SKILL_FRONTMATTER
      parseAndValidateSkillMarkdown(markdown);
      return markdown;
    };

    const pushDraftCandidate = (candidate: SuggestedWorkstreamDraft) => {
      const key = candidate.title.trim().toLowerCase();
      if (!key || seenDraftTitles.has(key) || suggestedDrafts.length >= 6) return;
      seenDraftTitles.add(key);
      const safeTitle = sanitizeTextForClosure(candidate.title).slice(0, 140);
      const safeSummary = sanitizeTextForClosure(candidate.summary).slice(0, 300);
      let safeContent = sanitizeTextForClosure(candidate.contentMd).slice(0, 6000);
      if (candidate.kind === "skill") {
        try {
          parseAndValidateSkillMarkdown(safeContent);
        } catch {
          safeContent = buildClosureSkillMarkdown({
            slugHint: safeTitle,
            title: safeTitle,
            description: safeSummary || safeTitle,
            bodyMd: safeContent,
          });
        }
      }
      suggestedDrafts.push({
        ...candidate,
        title: safeTitle,
        summary: safeSummary,
        contentMd: safeContent,
      });
    };

    for (const s of sessions.slice(0, 30)) {
      const botName = botsById.get(s.botId)?.name ?? s.botId;
      const evs = this.ctx.orchestrator.listSessionEvents(s.id, { tail: 40 });
      let latestFinal = "";
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i]!;
        if (ev.kind === "assistant_final") {
          const text = String((ev.payload as { finalText?: unknown } | undefined)?.finalText ?? "").trim();
          if (text && !isSilentNoReply(text)) {
            if (!latestFinal) latestFinal = text;
            if (hasExplicitFrictionHeading(text)) {
              const entries = extractFrictionEntries(text, s.id);
              for (const entry of entries) {
                const distilled = distillSkillDraftFromFriction(entry);
                const summaryParts = [
                  entry.symptom ? `症状: ${entry.symptom}` : "",
                  entry.rootCause ? `根因: ${entry.rootCause}` : "",
                  entry.fix ? `解法: ${entry.fix}` : "",
                ].filter(Boolean);
                const cleanLine = sanitizeTextForClosure(
                  summaryParts.join("；").replace(/\s+/g, " ").trim(),
                ).slice(0, 260);
                if (cleanLine) {
                  extractedPitfalls.push(
                    `- [${botName}] **${sanitizeTextForClosure(distilled.title)}**: ${cleanLine}`,
                  );
                }
                pushDraftCandidate({
                  title: distilled.title,
                  summary: cleanLine || distilled.title,
                  contentMd: distilled.contentMd,
                  targetScope: "bot",
                  kind: distilled.kind === "invariant" ? "invariant" : "skill",
                  sourceSessionId: entry.sourceSessionId,
                });
              }
            }
          }
        }
      }

      if (latestFinal) {
        const excerpt = extractFirstNonHeadingParagraph(latestFinal, 280) ?? latestFinal.slice(0, 280);
        sessionConclusions.push({
          session: s,
          botName,
          conclusion: sanitizeTextForClosure(excerpt),
        });
      }
    }

    // 1. ## 最终方案
    const finalPlanLines: string[] = [];
    const briefTrimmed = sanitizeTextForClosure(ws.briefMd.trim());
    if (briefTrimmed) {
      const briefOverview = extractFirstNonHeadingParagraph(briefTrimmed, 400);
      if (briefOverview) {
        finalPlanLines.push(`- **需求背景与目标**：${briefOverview}`);
      }
    }
    if (sessionConclusions.length > 0) {
      for (const item of sessionConclusions.slice(0, 10)) {
        const stage = item.session.stageTag ? ` [${item.session.stageTag}]` : "";
        const branch = item.session.branchName ? ` (\`${item.session.branchName}\`)` : "";
        finalPlanLines.push(`- **${item.botName}**${stage}${branch}：${item.conclusion}`);
      }
    } else if (sessions.length > 0) {
      for (const s of sessions.slice(0, 8)) {
        const botName = botsById.get(s.botId)?.name ?? s.botId;
        const stage = s.stageTag ? ` [${s.stageTag}]` : "";
        finalPlanLines.push(
          `- **${botName}**${stage}：${sanitizeTextForClosure(s.title ?? s.id)}（${s.status}, ${s.turnCount} turns）`,
        );
      }
    }
    if (worktrees.length > 0) {
      finalPlanLines.push(
        `- **关联代码分支**：${worktrees
          .slice(0, 10)
          .map((wt) => `\`${wt.branch}\` @ ${wt.nodeId}`)
          .join("、")}`,
      );
    }
    if (finalPlanLines.length === 0) {
      finalPlanLines.push(`- 需求「${sanitizeTextForClosure(ws.title)}」已完成收口，待归档沉淀。`);
    }

    // 2. ## 关键拍板
    const decisionLines: string[] = [];
    if (briefTrimmed) {
      const briefBullets = briefTrimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^[-*+]\s+/.test(l) || /^\d+\.\s+/.test(l))
        .slice(0, 8);
      for (const bullet of briefBullets) {
        decisionLines.push(
          bullet.startsWith("-") ? bullet : `- ${bullet.replace(/^(?:[*+]|\d+\.)\s+/, "")}`,
        );
      }
    }
    for (const doc of fullDocs.slice(0, 10)) {
      const authorName = doc.authorBotId
        ? (botsById.get(doc.authorBotId)?.name ?? doc.authorBotId)
        : null;
      const authorSuffix = authorName ? ` (by ${authorName})` : "";
      const summary = extractFirstNonHeadingParagraph(sanitizeTextForClosure(doc.contentMd), 180);
      decisionLines.push(
        `- **文档 \`${doc.slug}\` · ${sanitizeTextForClosure(doc.title)}**${authorSuffix}${summary ? `：${summary}` : ""}`,
      );

      // Extract pitfall/gotcha lines from docs too
      const docPitfalls = doc.contentMd
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) =>
            /^[-*+]\s+/.test(l) &&
            /(?:踩坑|注意|教训|避坑|坑|gotcha|pitfall|workaround|caveat|invariant|坑点)/i.test(l),
        )
        .slice(0, 3);
      for (const pf of docPitfalls) {
        extractedPitfalls.push(
          `- [doc:${doc.slug}] ${sanitizeTextForClosure(pf.replace(/^[-*+]\s+/, ""))}`,
        );
      }

      // Suggest reusable doc as a candidate Skill draft if substantial
      if (doc.contentMd.trim().length >= 40) {
        const docSummary = summary ?? doc.title;
        pushDraftCandidate({
          title: `${ws.title}: ${doc.title}`,
          summary: docSummary,
          contentMd: buildClosureSkillMarkdown({
            slugHint: `${ws.title}-${doc.slug}`,
            title: `${ws.title}: ${doc.title}`,
            description: docSummary,
            bodyMd: [
              `# ${doc.title}`,
              "",
              `> Distilled from workstream \`${ws.id}\` document \`${doc.slug}\`.`,
              "",
              doc.contentMd.trim().slice(0, 4000),
            ].join("\n"),
          }),
          targetScope: "bot",
          kind: "skill",
        });
      }
    }
    if (decisionLines.length === 0) {
      decisionLines.push("- 需求共享契约与阶段文档无额外待决变更，按终版方案收口。");
    }

    // 3. ## 踩坑与可复用结论
    const pitfallLines = extractedPitfalls.slice(0, 12);
    if (pitfallLines.length === 0) {
      pitfallLines.push(
        "- 本次需求未记录显式 `## Friction` 异常项；可按需将关键契约与文档沉淀为团队 Skill。",
      );
    }

    // If no draft candidates were extracted from friction or docs, synthesize 1 summary candidate when brief/conclusions exist
    if (suggestedDrafts.length === 0 && (briefTrimmed.length > 0 || sessionConclusions.length > 0)) {
      const summaryDesc = finalPlanLines[0]?.replace(/^-\s*/, "") ?? ws.title;
      pushDraftCandidate({
        title: `${ws.title} 实践总结`,
        summary: summaryDesc,
        contentMd: buildClosureSkillMarkdown({
          slugHint: `${ws.title}-practice`,
          title: `${ws.title} 实践总结`,
          description: summaryDesc,
          bodyMd: [
            `# ${ws.title} 实践总结`,
            "",
            "## 最终方案",
            ...finalPlanLines,
            "",
            "## 关键拍板",
            ...decisionLines,
          ].join("\n"),
        }),
        targetScope: "bot",
        kind: "skill",
      });
    }

    const rawSummary = [
      `# ${sanitizeTextForClosure(ws.title)} — 结项总结`,
      ws.tags.length > 0 ? `Tags: ${ws.tags.map((t) => sanitizeTextForClosure(t)).join(", ")}` : "",
      `## 最终方案\n${finalPlanLines.join("\n")}`,
      `## 关键拍板\n${decisionLines.join("\n")}`,
      `## 踩坑与可复用结论\n${pitfallLines.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const closureSummary = truncateToUtf8Bytes(
      sanitizeTextForClosure(rawSummary),
      WORKSTREAM_CLOSURE_MAX_BYTES,
    );

    return {
      closureSummary,
      suggestedDrafts,
      sources: {
        docCount: docSummaries.length,
        sessionCount: sessions.length,
        worktreeCount: worktrees.length,
      },
    };
  }

  public async runCoordinatorClosureSynthesis(
    workstream: WorkstreamRecord,
    deterministicReport: WorkstreamClosureReport,
  ): Promise<{
    closureSummary: string;
    usedBotCoordinator: boolean;
    fallbackReason: string | null;
    note?: string;
  }> {
    const coordBot = workstream.coordinatorBotId
      ? this.ctx.orchestrator.getBot(workstream.coordinatorBotId)
      : null;
    if (!coordBot) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: "Workstream has no coordinator Bot assigned.",
      };
    }

    const prompt = [
      `请基于以下需求「${sanitizeTextForClosure(workstream.title)}」的本地汇总信息，提炼一份精炼、准确、可直接写入冷检索索引的结项总结（Markdown）。`,
      "要求：",
      "1. 严格保留三个二级标题：`## 最终方案`、`## 关键拍板`、`## 踩坑与可复用结论`；",
      "2. 不要编造未出现的事实，不要执行任何写操作，不要包含任何密钥/Token/凭据；",
      "3. 直接输出结项总结正文。",
      "",
      "--- 本地结构化草稿 ---",
      deterministicReport.closureSummary,
    ].join("\n");

    if (this.ctx.generateWorkstreamClosureSummary) {
      try {
        const synthesized = await this.ctx.generateWorkstreamClosureSummary({
          workstream,
          coordinatorBot: coordBot,
          deterministicSummary: deterministicReport.closureSummary,
          prompt,
        });
        const trimmed = typeof synthesized === "string" ? synthesized.trim() : "";
        if (trimmed && !isSilentNoReply(trimmed)) {
          return {
            closureSummary: truncateToUtf8Bytes(
              sanitizeTextForClosure(trimmed),
              WORKSTREAM_CLOSURE_MAX_BYTES,
            ),
            usedBotCoordinator: true,
            fallbackReason: null,
          };
        }
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_empty_output",
          note: "Coordinator Bot returned empty closure synthesis output.",
        };
      } catch (err) {
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_synthesis_failed",
          note: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const node = this.ctx.orchestrator.getNode(coordBot.defaultNodeId);
    if (!node || !this.ctx.nodeBridge.isNodeConnected(coordBot.defaultNodeId)) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Coordinator Bot "${coordBot.name}" node "${coordBot.defaultNodeId}" is offline.`,
      };
    }
    if (
      node.capabilities.acpProviders.length > 0 &&
      !node.capabilities.acpProviders.includes(coordBot.defaultProvider)
    ) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Provider "${coordBot.defaultProvider}" is unavailable on node "${node.id}".`,
      };
    }

    let cwd = coordBot.homeDir || this.ctx.defaultCwd || node.allowedRoots[0] || "";
    if (
      node.allowedRoots.length > 0 &&
      (!cwd || !isUnderRemoteRoot(node.platform, cwd, node.allowedRoots))
    ) {
      cwd = node.allowedRoots[0]!;
    }
    if (!cwd) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Coordinator Bot "${coordBot.name}" has no valid working directory on node "${node.id}".`,
      };
    }

    const runId = `ephem_closure_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const ephemeralSessionId = `ephem_ws_${workstream.id}_${runId.slice(-6)}`;
    const completion = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ctx.ephemeralRunResolvers.delete(runId);
        if (this.ctx.nodeBridge.isNodeConnected(node.id)) {
          this.ctx.nodeBridge.sendNodeNotification(
            node.id,
            "session.cancel",
            {
              sessionId: ephemeralSessionId,
              runId,
              newGeneration: 2,
              reason: "closure_synthesis_timeout",
            },
            "control",
          );
        }
        reject(
          new Error(`Coordinator synthesis timed out after ${this.ctx.closureSynthesisTimeoutMs}ms`),
        );
      }, this.ctx.closureSynthesisTimeoutMs);
      timer.unref?.();
      this.ctx.ephemeralRunResolvers.set(runId, { resolve, reject, timer });
    });
    completion.catch(() => undefined);

    try {
      await this.ctx.nodeBridge.callNodeRpc(
        node.id,
        "session.run_turn",
        {
          runId,
          sessionId: ephemeralSessionId,
          generation: 1,
          provider: coordBot.defaultProvider,
          model: coordBot.defaultModel,
          effort: "low",
          cwd,
          systemPrompt:
            "You are a read-only Nous Workstream closure synthesizer. Output concise Markdown with sections `## 最终方案`, `## 关键拍板`, `## 踩坑与可复用结论`. Do NOT run tools, edit files, or include any secrets.",
          userPrompt: prompt,
          artifacts: [],
          permissionLevel: "L0",
          acpPermissionPolicy: "strict_ask",
          useSandbox: this.ctx.defaultUseSandbox,
          allowedDomains: [],
          mcpServers: [],
        },
        { priority: "normal", timeoutMs: Math.min(10_000, this.ctx.closureSynthesisTimeoutMs) },
      );
      const rawText = await completion;
      const trimmed = rawText.trim();
      if (!trimmed || isSilentNoReply(trimmed)) {
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_empty_output",
          note: "Coordinator Bot returned empty closure synthesis output.",
        };
      }
      return {
        closureSummary: truncateToUtf8Bytes(
          sanitizeTextForClosure(trimmed),
          WORKSTREAM_CLOSURE_MAX_BYTES,
        ),
        usedBotCoordinator: true,
        fallbackReason: null,
      };
    } catch (err) {
      const pending = this.ctx.ephemeralRunResolvers.get(runId);
      if (pending) {
        clearTimeout(pending.timer);
        this.ctx.ephemeralRunResolvers.delete(runId);
      }
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = /timed out/i.test(message);
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: isTimeout ? "coordinator_synthesis_timeout" : "coordinator_synthesis_failed",
        note: message,
      };
    }
  }

  /**
   * Emits the `"workstream_archived"` observer lifecycle hook with redacted metadata so
   * `run_recipe` / `webhook` hooks can run deterministic post-archive automation (e.g. cleanup).
   */
  public emitWorkstreamArchivedHook(params: {
    workstream: WorkstreamRecord;
    sessionId?: string;
    botId?: string;
    activeWorktreeCount?: number;
  }): void {
    const { workstream } = params;
    // Guard against recursive archive-hook cascades: automated recipe tracking workstreams
    // (`auto-recipe` tag or `origin === "hook_recipe"`) must never re-emit `workstream_archived`.
    if (
      (workstream.tags ?? []).includes("auto-recipe") ||
      this.ctx.orchestrator.isHookRecipeOrigin({ workstreamId: workstream.id })
    ) {
      return;
    }
    const activeWorktreeCount =
      typeof params.activeWorktreeCount === "number"
        ? Math.max(0, Math.trunc(params.activeWorktreeCount))
        : this.ctx.orchestrator
            .listWorktrees({ workstreamId: workstream.id })
            .filter((wt) => wt.status !== "cleaned").length;
    const payload = redactUnknownPayload({
      workstreamId: workstream.id,
      title: redactSecrets(workstream.title),
      closureSummary:
        typeof workstream.closureSummary === "string"
          ? redactSecrets(workstream.closureSummary)
          : null,
      archivedAt: workstream.archivedAt ?? Date.now(),
      activeWorktreeCount,
    }) as Record<string, unknown>;

    this.ctx.hooks.emitObserverEvent("workstream_archived", {
      sessionId: params.sessionId,
      botId: params.botId ?? workstream.coordinatorBotId ?? undefined,
      payload,
    });
  }
}
