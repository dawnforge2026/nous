import { randomUUID } from "node:crypto";
import {
  SessionContextModeSchema,
  type EffortLevel,
  type McpToolGroup,
  type PermissionLevel,
  type ProjectRecord,
  type SessionContextMode,
  type SessionEdgeKind,
  type WorkstreamRecord,
  type WorktreeRecord,
} from "@nous/protocol";
import { resolveDefaultContextWindowTokens } from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { cleanSessionPreviewText, deriveAutoSessionTitle } from "./helpers.js";
import type { UpsertSessionWorktreeParams } from "./session-worktrees.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type BotRecord,
  type ChannelBindingRecord,
  type SessionRecord,
} from "./types.js";

export interface SessionServiceDeps {
  advanceOpenBatchesForDisruptedChildInTx(childSessionId: string, reason: string, opts?: { excludeParentIds?: Set<string>; botNameHint?: string }): AffectedBatchParent[];
  attachDerivedStates?(sessions: SessionRecord[]): SessionRecord[];
  clearPrimarySessionWorktreeInTx(sessionId: string): void;
  computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[];
  getBot(botId: string): BotRecord | null;
  getProject(id: string): ProjectRecord | null;
  getSessionEffectivePermission(sessionId: string): PermissionLevel;
  getWorkstream(id: string): WorkstreamRecord | null;
  getWorktree(id: string): WorktreeRecord | null;
  listChannelBindingsBySession(sessionId: string): ChannelBindingRecord[];
  mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[];
  recordManualTitleUpdateInTx?(session: SessionRecord, nextTitle: string | null, now: number): DurableEventBroadcast;
  upsertSessionWorktreeInTx(params: UpsertSessionWorktreeParams): {
    promotedPrimary: boolean;
  };
}

export class SessionService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionServiceDeps,
  ) {}

  public createSession(params: {
    id?: string;
    botId: string;
    nodeId?: string;
    parentSessionId?: string;
    entityKey?: string;
    title?: string;
    source?: string;
    projectId?: string;
    workstreamId?: string | null;
    stageTag?: string | null;
    contextMode?: SessionContextMode;
    worktreeId?: string;
    worktreePath?: string;
    branchName?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
    continuityBrief?: string;
  }): SessionRecord {
    const bot = this.deps.getBot(params.botId);
    if (!bot) throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${params.botId}`);

    const cleanWorkstreamId = params.workstreamId?.trim() || null;
    if (cleanWorkstreamId) {
      const ws = this.deps.getWorkstream(cleanWorkstreamId);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${cleanWorkstreamId}`);
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream ${cleanWorkstreamId} is archived; reopen it before creating sessions`,
        );
      }
    }
    const cleanStageTag = params.stageTag?.trim() || null;
    const contextMode: SessionContextMode =
      params.contextMode !== undefined ? SessionContextModeSchema.parse(params.contextMode) : "standard";

    const id = params.id ?? `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    let rootSessionId = id;
    let delegationDepth = 0;

    if (params.parentSessionId) {
      const parent = this.getSession(params.parentSessionId);
      if (!parent) {
        throw new GuardrailError("PARENT_NOT_FOUND", `Parent session not found: ${params.parentSessionId}`);
      }
      rootSessionId = parent.rootSessionId;
      delegationDepth = parent.delegationDepth + 1;

      if (delegationDepth > bot.maxDelegationDepth) {
        throw new GuardrailError(
          "MAX_DELEGATION_DEPTH_EXCEEDED",
          `Delegation depth ${delegationDepth} exceeds bot limit ${bot.maxDelegationDepth}`,
        );
      }

      // Cycle detection on ancestor chain for same (botId, entityKey)
      if (params.entityKey) {
        let cursor: SessionRecord | null = parent;
        while (cursor) {
          if (cursor.botId === params.botId && cursor.entityKey === params.entityKey) {
            throw new GuardrailError(
              "DELEGATION_CYCLE_DETECTED",
              `Cycle detected: bot=${params.botId} entity=${params.entityKey} already active in ancestor chain`,
            );
          }
          cursor = cursor.parentSessionId ? this.getSession(cursor.parentSessionId) : null;
        }
      }

      // Root token budget circuit breaker (0 = unlimited)
      if (bot.tokenBudgetPerRoot > 0) {
        const rootTokens = this.getRootTreeTokenUsage(rootSessionId);
        if (rootTokens >= bot.tokenBudgetPerRoot) {
          throw new GuardrailError(
            "ROOT_TOKEN_BUDGET_EXCEEDED",
            `Root session ${rootSessionId} used ${rootTokens} effective tokens >= budget ${bot.tokenBudgetPerRoot}`,
          );
        }
      }
    }

    const cleanTitle = params.title?.trim() || null;
    const cleanSource = params.source?.trim() || (params.parentSessionId ? "delegation" : null);
    const edgeKind: SessionEdgeKind = params.parentSessionId ? "delegation" : "root";
    const logicalLaneId = id;
    const resolvedProvider = params.provider ?? bot.defaultProvider;
    const resolvedModel = params.model ?? bot.defaultModel;
    const resolvedContextWindowTokens =
      typeof params.contextWindowTokens === "number" &&
      Number.isFinite(params.contextWindowTokens) &&
      params.contextWindowTokens > 0
        ? Math.trunc(params.contextWindowTokens)
        : resolveDefaultContextWindowTokens(resolvedProvider, resolvedModel);

    const effectiveToolGroups = this.deps.computeEffectiveToolGroups(bot);

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, effective_tool_groups_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        bot.id,
        params.nodeId ?? bot.defaultNodeId,
        params.parentSessionId ?? null,
        rootSessionId,
        edgeKind,
        logicalLaneId,
        delegationDepth,
        params.entityKey ?? null,
        cleanTitle,
        cleanSource,
        params.projectId ?? null,
        cleanWorkstreamId,
        cleanStageTag,
        contextMode,
        params.worktreeId ?? null,
        params.worktreePath ?? null,
        params.branchName ?? null,
        resolvedProvider,
        resolvedModel,
        params.effort ?? bot.defaultEffort,
        resolvedContextWindowTokens,
        0,
        params.continuityBrief ?? null,
        JSON.stringify(effectiveToolGroups),
        now,
        now,
      );

    const createdWorktreePath = params.worktreePath?.trim() || null;
    if (createdWorktreePath) {
      const wtRec = params.worktreeId ? this.deps.getWorktree(params.worktreeId) : null;
      const projRec = params.projectId ? this.deps.getProject(params.projectId) : null;
      this.deps.upsertSessionWorktreeInTx({
        sessionId: id,
        nodeId: params.nodeId ?? bot.defaultNodeId,
        repoPath: wtRec?.repoPath ?? projRec?.repoPath ?? createdWorktreePath,
        worktreePath: createdWorktreePath,
        projectId: params.projectId ?? wtRec?.projectId ?? null,
        worktreeId: params.worktreeId ?? wtRec?.id ?? null,
        branchName: params.branchName ?? wtRec?.branch ?? null,
        baseRef: wtRec?.baseRef?.trim() || projRec?.defaultBranch || null,
        isPrimary: true,
        source: params.projectId ? "project_session" : "session_init",
        now,
      });
    }

    this.ctx.recordSyncChangeInTx("session", id, "upsert", now);
    return this.getSession(id)!;
  }

  public updateSession(
    sessionId: string,
    patch: {
      title?: string | null;
      archived?: boolean;
      pinned?: boolean;
      workstreamId?: string | null;
      stageTag?: string | null;
      contextMode?: SessionContextMode;
      projectId?: string | null;
      worktreeId?: string | null;
      worktreePath?: string | null;
      branchName?: string | null;
      repoPath?: string | null;
      baseRef?: string | null;
    },
  ): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    const nextTitle =
      patch.title === undefined ? existing.title : patch.title === null ? null : patch.title.trim() || null;
    const nextArchived = patch.archived === undefined ? existing.archived : Boolean(patch.archived);
    const nextPinned = patch.pinned === undefined ? existing.pinned : Boolean(patch.pinned);

    let nextWorkstreamId: string | null = existing.workstreamId;
    if (patch.workstreamId === null) {
      nextWorkstreamId = null;
    } else if (patch.workstreamId !== undefined) {
      const trimmed = patch.workstreamId.trim();
      if (!trimmed) {
        nextWorkstreamId = null;
      } else {
        const ws = this.deps.getWorkstream(trimmed);
        if (!ws) {
          throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${trimmed}`);
        }
        if (ws.status === "archived" && existing.workstreamId !== ws.id) {
          throw new GuardrailError(
            "WORKSTREAM_ARCHIVED",
            `Workstream ${ws.id} is archived; reopen it before attaching sessions`,
          );
        }
        nextWorkstreamId = ws.id;
      }
    }

    const nextStageTag =
      patch.stageTag === undefined
        ? existing.stageTag
        : patch.stageTag === null
          ? null
          : patch.stageTag.trim() || null;
    const nextContextMode: SessionContextMode =
      patch.contextMode === undefined
        ? existing.contextMode
        : SessionContextModeSchema.parse(patch.contextMode);

    const hasWorkspacePatch =
      patch.projectId !== undefined ||
      patch.worktreeId !== undefined ||
      patch.worktreePath !== undefined ||
      patch.branchName !== undefined ||
      patch.repoPath !== undefined ||
      patch.baseRef !== undefined;

    let nextProjectId: string | null = existing.projectId;
    let nextWorktreeId: string | null = existing.worktreeId;
    let nextWorktreePath: string | null = existing.worktreePath;
    let nextBranchName: string | null = existing.branchName;
    let resolvedRepoPath: string | null = patch.repoPath?.trim() || null;
    let resolvedBaseRef: string | null | undefined =
      patch.baseRef === undefined ? undefined : patch.baseRef === null ? null : patch.baseRef.trim() || null;

    if (hasWorkspacePatch) {
      let matchedProj: ProjectRecord | null = null;
      if (patch.projectId === null) {
        nextProjectId = null;
      } else if (patch.projectId !== undefined) {
        const cleanProjId = patch.projectId.trim();
        if (!cleanProjId) {
          nextProjectId = null;
        } else {
          matchedProj = this.deps.getProject(cleanProjId);
          if (!matchedProj) {
            throw new GuardrailError("PROJECT_NOT_FOUND", `Unknown project: ${cleanProjId}`);
          }
          if (matchedProj.nodeId !== existing.nodeId) {
            throw new GuardrailError(
              "NODE_MISMATCH",
              `Project "${matchedProj.id}" belongs to node "${matchedProj.nodeId}", not session node "${existing.nodeId}"`,
            );
          }
          nextProjectId = matchedProj.id;
        }
      }

      let matchedWt: WorktreeRecord | null = null;
      if (patch.worktreeId === null) {
        nextWorktreeId = null;
      } else if (patch.worktreeId !== undefined) {
        const cleanWtId = patch.worktreeId.trim();
        if (!cleanWtId) {
          nextWorktreeId = null;
        } else {
          matchedWt = this.deps.getWorktree(cleanWtId);
          if (!matchedWt) {
            throw new GuardrailError("WORKTREE_NOT_FOUND", `Unknown worktree: ${cleanWtId}`);
          }
          if (matchedWt.nodeId !== existing.nodeId) {
            throw new GuardrailError(
              "NODE_MISMATCH",
              `Worktree "${matchedWt.id}" belongs to node "${matchedWt.nodeId}", not session node "${existing.nodeId}"`,
            );
          }
          nextWorktreeId = matchedWt.id;
        }
      }

      if (patch.worktreePath === null) {
        nextWorktreePath = null;
        if (patch.worktreeId === undefined) nextWorktreeId = null;
        if (patch.branchName === undefined) nextBranchName = null;
      } else if (patch.worktreePath !== undefined) {
        const cleanWtPath = patch.worktreePath.trim() || null;
        nextWorktreePath = cleanWtPath;
        if (cleanWtPath !== existing.worktreePath && patch.worktreeId === undefined) {
          nextWorktreeId = matchedWt?.id ?? null;
        }
        if (cleanWtPath !== existing.worktreePath && patch.projectId === undefined && !matchedWt?.projectId) {
          nextProjectId = null;
        }
      } else if (matchedWt) {
        nextWorktreePath = matchedWt.worktreePath;
      } else if (matchedProj) {
        nextWorktreePath = matchedProj.repoPath;
        if (patch.worktreeId === undefined) nextWorktreeId = null;
      }

      if (matchedWt) {
        if (patch.projectId === undefined && matchedWt.projectId) {
          nextProjectId = matchedWt.projectId;
        }
        if (!resolvedRepoPath) resolvedRepoPath = matchedWt.repoPath;
        if (resolvedBaseRef === undefined && matchedWt.baseRef.trim()) {
          resolvedBaseRef = matchedWt.baseRef.trim();
        }
      }

      if (matchedProj) {
        if (!resolvedRepoPath) resolvedRepoPath = matchedProj.repoPath;
        if (resolvedBaseRef === undefined && matchedProj.defaultBranch.trim()) {
          resolvedBaseRef = matchedProj.defaultBranch.trim();
        }
      }

      if (patch.branchName === null) {
        nextBranchName = null;
      } else if (patch.branchName !== undefined) {
        nextBranchName = patch.branchName.trim() || null;
      } else if (matchedWt) {
        nextBranchName = matchedWt.branch;
      } else if (matchedProj) {
        nextBranchName = matchedProj.defaultBranch;
      } else if (nextWorktreePath && nextWorktreePath !== existing.worktreePath) {
        nextBranchName = null;
      }
    }

    const now = Date.now();
    let titleEvent: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions
           SET title = ?, archived = ?, pinned = ?, workstream_id = ?, stage_tag = ?, context_mode = ?,
               project_id = ?, worktree_id = ?, worktree_path = ?, branch_name = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextArchived ? 1 : 0,
          nextPinned ? 1 : 0,
          nextWorkstreamId,
          nextStageTag,
          nextContextMode,
          nextProjectId,
          nextWorktreeId,
          nextWorktreePath,
          nextBranchName,
          now,
          sessionId,
        );
      if (patch.title !== undefined && nextTitle !== existing.title && this.deps.recordManualTitleUpdateInTx) {
        titleEvent = this.deps.recordManualTitleUpdateInTx(existing, nextTitle, now);
      }
      if (hasWorkspacePatch) {
        if (nextWorktreePath) {
          this.deps.upsertSessionWorktreeInTx({
            sessionId,
            nodeId: existing.nodeId,
            repoPath: resolvedRepoPath ?? nextWorktreePath,
            worktreePath: nextWorktreePath,
            projectId: patch.projectId !== undefined ? nextProjectId : undefined,
            worktreeId: patch.worktreeId !== undefined ? nextWorktreeId : undefined,
            branchName: nextBranchName,
            ...(resolvedBaseRef !== undefined ? { baseRef: resolvedBaseRef } : {}),
            isPrimary: true,
            replaceSessionFields: true,
            source: "manual",
            now,
          });
        } else {
          this.deps.clearPrimarySessionWorktreeInTx(sessionId);
        }
      }
      if (nextArchived && !existing.archived) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE browser_takeovers
             SET status = 'superseded',
                 resolved_by = COALESCE(resolved_by, 'system:session_archived'),
                 resolution_note = COALESCE(resolution_note, 'Session archived'),
                 updated_at = ?
             WHERE session_id = ? AND status IN ('waiting_human', 'in_progress')`,
          )
          .run(now, sessionId);
        this.ctx.coreDb.db
          .prepare(
            `UPDATE decision_requests
             SET status = 'superseded',
                 answered_by = COALESCE(answered_by, 'system:session_archived'),
                 answered_at = COALESCE(answered_at, ?)
             WHERE session_id = ? AND status = 'pending'`,
          )
          .run(now, sessionId);
      }
      this.ctx.recordSyncChangeInTx("session", sessionId, "upsert", now);
    });
    if (titleEvent) {
      this.ctx.eventBus.emitDurable(titleEvent);
    }
    const updated = this.getSession(sessionId);
    if (!updated) return null;
    const withPreviews = this.attachSessionPreviews([updated]);
    const withDerived = this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates(withPreviews)
      : withPreviews;
    return withDerived[0]!;
  }

  public updateSessionTitle(sessionId: string, title: string | null): SessionRecord | null {
    return this.updateSession(sessionId, { title });
  }

  /**
   * Binds a session (or its subtree when `includeSubtree: true`) to a workstream
   * (or unbinds when `workstreamId === null`).
   * - When `sessionId === existing.rootSessionId`, `includeSubtree: true` covers the entire `root_session_id` tree.
   * - When `sessionId !== existing.rootSessionId` (non-root), `includeSubtree: true` covers ONLY `sessionId`
   *   and its descendants (`collectDescendantSessionIds([sessionId])`), never touching parent or sibling sessions.
   */
  public bindSessionToWorkstream(
    sessionId: string,
    workstreamId: string | null,
    opts?: { includeSubtree?: boolean },
  ): { updatedSessionIds: string[] } {
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    let targetWorkstreamId: string | null = null;
    if (workstreamId !== null && workstreamId.trim().length > 0) {
      const trimmed = workstreamId.trim();
      const ws = this.deps.getWorkstream(trimmed);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${trimmed}`);
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream ${ws.id} is archived; reopen it before attaching sessions`,
        );
      }
      targetWorkstreamId = ws.id;
    }

    const updatedSessionIds: string[] = [];
    const now = Date.now();
    this.ctx.coreDb.transaction(() => {
      let targetRows: Array<{ id: string; worktree_id: string | null }>;
      if (opts?.includeSubtree) {
        if (existing.id === existing.rootSessionId) {
          targetRows = this.ctx.coreDb.db
            .prepare(
              `SELECT id, worktree_id FROM sessions
               WHERE root_session_id = ?
               ORDER BY created_at ASC`,
            )
            .all(existing.rootSessionId) as Array<{ id: string; worktree_id: string | null }>;
        } else {
          const descendantIds = this.collectDescendantSessionIds([existing.id]);
          const placeholders = descendantIds.map(() => "?").join(", ");
          targetRows =
            descendantIds.length > 0
              ? (this.ctx.coreDb.db
                  .prepare(
                    `SELECT id, worktree_id FROM sessions
                     WHERE id IN (${placeholders})
                     ORDER BY created_at ASC`,
                  )
                  .all(...descendantIds) as Array<{ id: string; worktree_id: string | null }>)
              : [{ id: existing.id, worktree_id: existing.worktreeId }];
        }
        if (targetWorkstreamId !== null) {
          targetRows = targetRows.filter(
            (row) => row.id === existing.id || !this.isReadOnlyOrNonOwnerSession(row.id),
          );
        }
      } else {
        targetRows = [{ id: existing.id, worktree_id: existing.worktreeId }];
      }

      const updExplicitSession = this.ctx.coreDb.db.prepare(
        "UPDATE sessions SET workstream_id = ?, updated_at = ? WHERE id = ?",
      );
      const updDescendantSession = this.ctx.coreDb.db.prepare(
        "UPDATE sessions SET workstream_id = ?, updated_at = ? WHERE id = ? AND (workstream_id IS NULL OR workstream_id = ? OR workstream_id = ?)",
      );
      const updBatch = this.ctx.coreDb.db.prepare(
        `UPDATE delegation_batches SET workstream_id = ?, updated_at = ?
         WHERE parent_session_id = ? AND status IN ('open', 'flushed')`,
      );
      const updWorktree = this.ctx.coreDb.db.prepare(
        "UPDATE worktrees SET workstream_id = ?, last_used_at = ? WHERE id = ? AND workstream_id IS NULL",
      );

      for (const row of targetRows) {
        if (row.id === existing.id) {
          updExplicitSession.run(targetWorkstreamId, now, row.id);
        } else {
          const res = updDescendantSession.run(
            targetWorkstreamId,
            now,
            row.id,
            existing.workstreamId,
            targetWorkstreamId,
          );
          if (res.changes === 0) {
            continue;
          }
        }
        updBatch.run(targetWorkstreamId, now, row.id);
        if (targetWorkstreamId && row.worktree_id) {
          updWorktree.run(targetWorkstreamId, now, row.worktree_id);
        }
        updatedSessionIds.push(row.id);
      }

      if (targetWorkstreamId) {
        this.ctx.coreDb.db
          .prepare("UPDATE workstreams SET updated_at = ? WHERE id = ?")
          .run(now, targetWorkstreamId);
      }
    });

    return { updatedSessionIds };
  }

  /**
   * Unified platform-agnostic check for read-only L0 or non-owner/guest sessions.
   * Reused by both `bindSessionToWorkstream(includeSubtree: true)` and Hub MCP guards.
   */
  public isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    if (this.deps.getSessionEffectivePermission(sessionId) === "L0") {
      return true;
    }
    const latestJob = this.ctx.coreDb.db
      .prepare(
        `SELECT permission_level FROM jobs
         WHERE session_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { permission_level?: PermissionLevel } | undefined;
    if (latestJob?.permission_level === "L0") {
      return true;
    }
    const sess = this.getSession(sessionId);
    if (!sess) return false;
    if (
      typeof sess.source === "string" &&
      /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(sess.source)
    ) {
      return true;
    }
    const bindings = this.deps.listChannelBindingsBySession(sessionId);
    if (bindings.some((b) => Boolean(b.meta.hasNonOwnerTraffic))) {
      return true;
    }
    return false;
  }

  public collectDescendantSessionIds(seedIds: string[]): string[] {
    const visited = new Set<string>();
    const queue = [...seedIds];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const children = this.ctx.coreDb.db
        .prepare("SELECT id FROM sessions WHERE parent_session_id = ?")
        .all(id) as Array<{ id: string }>;
      for (const ch of children) {
        if (!visited.has(ch.id)) queue.push(ch.id);
      }
    }
    return [...visited];
  }

  public deleteSessionIdsInTx(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    const delEvents = this.ctx.coreDb.db.prepare("DELETE FROM session_events WHERE session_id = ?");
    const delJobs = this.ctx.coreDb.db.prepare("DELETE FROM jobs WHERE session_id = ?");
    const delBindings = this.ctx.coreDb.db.prepare("DELETE FROM channel_bindings WHERE session_id = ?");
    const delOutbox = this.ctx.coreDb.db.prepare("DELETE FROM outbox_effects WHERE session_id = ?");
    const delFts = this.ctx.coreDb.db.prepare("DELETE FROM session_fts WHERE session_id = ?");
    const delReports = this.ctx.coreDb.db.prepare(
      "DELETE FROM pending_child_reports WHERE parent_session_id = ? OR child_session_id = ?",
    );
    const delBatches = this.ctx.coreDb.db.prepare("DELETE FROM delegation_batches WHERE parent_session_id = ?");
    const delTakeovers = this.ctx.coreDb.db.prepare("DELETE FROM browser_takeovers WHERE session_id = ?");
    const delDecisions = this.ctx.coreDb.db.prepare("DELETE FROM decision_requests WHERE session_id = ?");
    const delSessionWorktrees = this.ctx.coreDb.db.prepare("DELETE FROM session_worktrees WHERE session_id = ?");
    const delCompletionCallbacks = this.ctx.coreDb.db.prepare(
      "DELETE FROM session_completion_callbacks WHERE session_id = ?",
    );
    const clearArtifacts = this.ctx.coreDb.db.prepare("UPDATE artifacts SET session_id = NULL WHERE session_id = ?");
    const clearCron = this.ctx.coreDb.db.prepare("UPDATE cron_jobs SET session_id = NULL WHERE session_id = ?");
    const clearRolledOverTo = this.ctx.coreDb.db.prepare(
      "UPDATE sessions SET rolled_over_to = NULL WHERE rolled_over_to = ?",
    );
    const clearForkedFrom = this.ctx.coreDb.db.prepare(
      "UPDATE sessions SET forked_from_session_id = NULL WHERE forked_from_session_id = ?",
    );
    const delSession = this.ctx.coreDb.db.prepare("DELETE FROM sessions WHERE id = ?");

    for (const id of sessionIds) {
      delEvents.run(id);
      delJobs.run(id);
      delBindings.run(id);
      delOutbox.run(id);
      delFts.run(id);
      delReports.run(id, id);
      delBatches.run(id);
      delTakeovers.run(id);
      delDecisions.run(id);
      delSessionWorktrees.run(id);
      delCompletionCallbacks.run(id);
      clearArtifacts.run(id);
      clearCron.run(id);
      clearRolledOverTo.run(id);
      clearForkedFrom.run(id);
    }
    for (const id of sessionIds) {
      delSession.run(id);
      this.ctx.clearLiveStepState(id);
      this.ctx.recordSyncChangeInTx("session", id, "delete");
    }
    // Prune orphaned lane/tree approval grants whose owning sessions no longer exist
    this.ctx.coreDb.db.exec(`
      DELETE FROM approval_grants
      WHERE (scope_kind = 'lane'
             AND NOT EXISTS (SELECT 1 FROM sessions WHERE logical_lane_id = approval_grants.scope_id OR id = approval_grants.scope_id))
         OR (scope_kind = 'tree'
             AND scope_id NOT LIKE 'ws:%'
             AND NOT EXISTS (SELECT 1 FROM sessions WHERE root_session_id = approval_grants.scope_id));
    `);
  }

  public deleteSession(
    sessionId: string,
  ): { deleted: boolean; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const existing = this.getSession(sessionId);
    if (!existing) return { deleted: false, deletedSessionIds: [], affectedBatchParents: [] };
    let deletedSessionIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    this.ctx.coreDb.transaction(() => {
      deletedSessionIds = this.collectDescendantSessionIds([sessionId]);
      const deletedSet = new Set(deletedSessionIds);
      const botNameBySessionId = new Map<string, string>();
      for (const id of deletedSessionIds) {
        const s = this.getSession(id);
        const b = s ? this.deps.getBot(s.botId) : null;
        botNameBySessionId.set(id, b?.name ?? s?.botId ?? "child-bot");
      }
      this.deleteSessionIdsInTx(deletedSessionIds);
      for (const id of deletedSessionIds) {
        rawAffectedParents.push(
          ...this.deps.advanceOpenBatchesForDisruptedChildInTx(id, "deleted", {
            excludeParentIds: deletedSet,
            botNameHint: botNameBySessionId.get(id),
          }),
        );
      }
    });
    for (const id of deletedSessionIds) {
      this.ctx.clearLiveStepState(id);
    }
    return {
      deleted: true,
      deletedSessionIds,
      affectedBatchParents: this.deps.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  /**
   * Idempotent startup migration: backfills `sessions.title` for historical sessions
   * where `title IS NULL` using their earliest cleaned `user_msg` event.
   */
  public backfillAutoSessionTitles(): number {
    const untitled = this.ctx.coreDb.db
      .prepare("SELECT id FROM sessions WHERE title IS NULL")
      .all() as Array<{ id: string }>;
    if (untitled.length === 0) return 0;

    let updated = 0;
    const findUserMsgs = this.ctx.coreDb.db.prepare(
      `SELECT payload_json FROM session_events
       WHERE session_id = ? AND kind = 'user_msg' AND superseded = 0
       ORDER BY seq ASC LIMIT 5`,
    );
    const setTitle = this.ctx.coreDb.db.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL");

    this.ctx.coreDb.transaction(() => {
      for (const row of untitled) {
        const events = findUserMsgs.all(row.id) as Array<{ payload_json: string }>;
        for (const ev of events) {
          try {
            const payload = JSON.parse(ev.payload_json) as { text?: unknown };
            if (typeof payload.text !== "string") continue;
            const derived = deriveAutoSessionTitle(payload.text);
            if (derived) {
              setTitle.run(derived, row.id);
              updated += 1;
              break;
            }
          } catch {
            // skip malformed payload
          }
        }
      }
    });

    return updated;
  }

  private extractCleanPreviewFromEvent(kind: string, payloadJson: string, maxChars = 120): string | null {
    try {
      const payload = JSON.parse(payloadJson) as Record<string, unknown>;
      const raw =
        kind === "assistant_final"
          ? typeof payload.finalText === "string"
            ? payload.finalText
            : ""
          : typeof payload.text === "string"
            ? payload.text
            : "";
      if (!raw) return null;
      const cleaned = cleanSessionPreviewText(raw).replace(/\s+/g, " ").trim();
      if (!cleaned) return null;
      return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
    } catch {
      return null;
    }
  }

  private attachSessionPreviews(sessions: SessionRecord[]): SessionRecord[] {
    if (sessions.length === 0) return sessions;

    const firstBySession = new Map<string, string>();
    const firstRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.kind, e.payload_json
         FROM session_events e
         JOIN (
           SELECT session_id, MIN(seq) AS min_seq
           FROM session_events
           WHERE kind = 'user_msg' AND superseded = 0
           GROUP BY session_id
         ) m ON e.session_id = m.session_id AND e.seq = m.min_seq`,
      )
      .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
    for (const r of firstRows) {
      const preview = this.extractCleanPreviewFromEvent(r.kind, r.payload_json, 120);
      if (preview) firstBySession.set(r.session_id, preview);
    }

    const lastBySession = new Map<string, string>();
    const lastRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.kind, e.payload_json
         FROM session_events e
         JOIN (
           SELECT session_id, MAX(seq) AS max_seq
           FROM session_events
           WHERE kind IN ('user_msg', 'assistant_final', 'child_report') AND superseded = 0
           GROUP BY session_id
         ) m ON e.session_id = m.session_id AND e.seq = m.max_seq`,
      )
      .all() as Array<{ session_id: string; kind: string; payload_json: string }>;
    for (const r of lastRows) {
      const preview = this.extractCleanPreviewFromEvent(r.kind, r.payload_json, 120);
      if (preview) lastBySession.set(r.session_id, preview);
    }

    return sessions.map((s) => ({
      ...s,
      firstUserPreview: firstBySession.get(s.id) ?? null,
      lastMessagePreview: lastBySession.get(s.id) ?? firstBySession.get(s.id) ?? null,
    }));
  }

  public getSession(sessionId: string): SessionRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.ctx.mapSessionRow(row);
  }

  public listSessions(opts?: {
    archived?: boolean;
    workstreamId?: string;
    botId?: string;
  }): SessionRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.archived !== undefined) {
      conditions.push("archived = ?");
      args.push(opts.archived ? 1 : 0);
    }
    if (opts?.workstreamId !== undefined) {
      conditions.push("workstream_id = ?");
      args.push(opts.workstreamId);
    }
    if (opts?.botId !== undefined) {
      conditions.push("bot_id = ?");
      args.push(opts.botId);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM sessions ${whereClause} ORDER BY pinned DESC, updated_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    const withPreviews = this.attachSessionPreviews(rows.map((r) => this.ctx.mapSessionRow(r)));
    return this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates(withPreviews)
      : withPreviews;
  }

  public listSessionsByWorkstream(workstreamId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE workstream_id = ? ORDER BY pinned DESC, updated_at DESC")
      .all(workstreamId) as Array<Record<string, unknown>>;
    const withPreviews = this.attachSessionPreviews(rows.map((r) => this.ctx.mapSessionRow(r)));
    return this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates(withPreviews)
      : withPreviews;
  }

  public listChildSessions(parentSessionId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC")
      .all(parentSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.ctx.mapSessionRow(r));
  }

  public listSessionsByRoot(rootSessionId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE root_session_id = ? ORDER BY created_at ASC")
      .all(rootSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.ctx.mapSessionRow(r));
  }

  public getRootTreeTokenUsage(rootSessionId: string): number {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, total_input_tokens - total_cached_tokens) + CAST(total_cached_tokens * 0.1 AS INTEGER) + total_output_tokens), 0) AS total
         FROM sessions WHERE root_session_id = ?`,
      )
      .get(rootSessionId) as { total: number };
    return row.total;
  }
}
