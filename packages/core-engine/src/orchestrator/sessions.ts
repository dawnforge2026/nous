import { randomUUID } from "node:crypto";
import {
  clampPermissionMode,
  deriveSidechatTitle,
  normalizeSessionTags,
  ParentWakeupModeSchema,
  permissionModeRank,
  SessionContextModeSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type McpToolGroup,
  type ParentWakeupMode,
  type PermissionLevel,
  type ProjectRecord,
  type SessionContextMode,
  type SessionEdgeKind,
  type SessionPermissionMode,
  type SidechatSummary,
  type WorkstreamRecord,
  type WorktreeRecord,
} from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  deriveAutoSessionTitle,
  normalizeComparableWorkspacePath,
  resolveNodeModelContextWindowTokens,
} from "./helpers.js";
import type { UpsertSessionWorktreeParams } from "./session-worktrees.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type BotRecord,
  type ChannelBindingRecord,
  type CoreSessionEdgeKind,
  type NodeRecord,
  type SessionRecord,
} from "./types.js";

export interface SessionServiceDeps {
  advanceOpenBatchesForDisruptedChildInTx(childSessionId: string, reason: string, opts?: { excludeParentIds?: Set<string>; botNameHint?: string }): AffectedBatchParent[];
  attachDerivedStates?(sessions: SessionRecord[]): SessionRecord[];
  clearPrimarySessionWorktreeInTx(sessionId: string): void;
  computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[];
  getBot(botId: string): BotRecord | null;
  getNode?(nodeId: string): NodeRecord | null;
  getProject(id: string): ProjectRecord | null;
  getSessionEffectivePermission(sessionId: string): PermissionLevel;
  getSessionEffectivePermissionMode(sessionId: string): SessionPermissionMode;
  getWorkstream(id: string): WorkstreamRecord | null;
  getWorktree(id: string): WorktreeRecord | null;
  listChannelBindingsBySession(sessionId: string): ChannelBindingRecord[];
  mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[];
  recordInitialTitleUpdateInTx?(
    session: SessionRecord,
    title: string | null,
    locked: boolean,
    now: number,
  ): DurableEventBroadcast;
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
    edgeKind?: "room_lane";
    entityKey?: string;
    title?: string;
    titleLocked?: boolean;
    source?: string;
    projectId?: string;
    workstreamId?: string | null;
    stageTag?: string | null;
    contextMode?: SessionContextMode;
    parentWakeupMode?: ParentWakeupMode;
    worktreeId?: string;
    worktreePath?: string;
    branchName?: string;
    raceId?: string;
    raceLaneId?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    contextWindowTokens?: number;
    continuityBrief?: string;
    permissionMode?: SessionPermissionMode | null;
    ownerLockedReadonly?: boolean;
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
    const parentWakeupMode: ParentWakeupMode =
      params.parentWakeupMode !== undefined
        ? ParentWakeupModeSchema.parse(params.parentWakeupMode)
        : "delegated_only";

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
    const cleanSource =
      params.source?.trim() ||
      (params.edgeKind === "room_lane"
        ? "room_lane"
        : params.parentSessionId
          ? "delegation"
          : null);
    const edgeKind: CoreSessionEdgeKind =
      params.edgeKind === "room_lane"
        ? "room_lane"
        : params.parentSessionId
          ? "delegation"
          : "root";
    const logicalLaneId = id;
    const resolvedNodeId = params.nodeId ?? bot.defaultNodeId;
    const resolvedProvider = params.provider ?? bot.defaultProvider;
    const resolvedModel = params.model ?? bot.defaultModel;
    const resolvedContextWindowTokens =
      typeof params.contextWindowTokens === "number" &&
      Number.isFinite(params.contextWindowTokens) &&
      params.contextWindowTokens > 0
        ? Math.trunc(params.contextWindowTokens)
        : resolveNodeModelContextWindowTokens(
            this.ctx.coreDb,
            resolvedNodeId,
            resolvedProvider,
            resolvedModel,
          );

    const effectiveToolGroups = this.deps.computeEffectiveToolGroups(bot);
    const parentLocked = params.parentSessionId
      ? this.isNonOwnerLockedSession(params.parentSessionId)
      : false;
    const sourceLooksNonOwner =
      typeof cleanSource === "string" &&
      /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(cleanSource);
    const ownerLockedReadonly = Boolean(params.ownerLockedReadonly) || parentLocked || sourceLooksNonOwner;
    const resolvedPermissionMode: SessionPermissionMode | null = ownerLockedReadonly
      ? "read_only"
      : params.permissionMode !== undefined && params.permissionMode !== null
        ? SessionPermissionModeSchema.parse(params.permissionMode)
        : null;

    const cleanEntityKey = params.entityKey?.trim() || null;
    const cleanProjectId = params.projectId?.trim() || null;
    const cleanWorktreeId = params.worktreeId?.trim() || null;
    const cleanWorktreePath = params.worktreePath?.trim() || null;
    const cleanBranchName = params.branchName?.trim() || null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode, parent_wakeup_mode,
          worktree_id, worktree_path, branch_name, race_id, race_lane_id,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, effective_tool_groups_json, permission_mode, owner_locked_readonly, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        cleanEntityKey,
        cleanTitle,
        cleanSource,
        cleanProjectId,
        cleanWorkstreamId,
        cleanStageTag,
        contextMode,
        parentWakeupMode,
        cleanWorktreeId,
        cleanWorktreePath,
        cleanBranchName,
        params.raceId ?? null,
        params.raceLaneId ?? null,
        resolvedProvider,
        resolvedModel,
        params.effort ?? bot.defaultEffort,
        resolvedContextWindowTokens,
        0,
        params.continuityBrief ?? null,
        JSON.stringify(effectiveToolGroups),
        resolvedPermissionMode,
        ownerLockedReadonly ? 1 : 0,
        now,
        now,
      );

    if (cleanWorktreePath) {
      const wtRec = cleanWorktreeId ? this.deps.getWorktree(cleanWorktreeId) : null;
      const projRec = cleanProjectId ? this.deps.getProject(cleanProjectId) : null;
      this.deps.upsertSessionWorktreeInTx({
        sessionId: id,
        nodeId: params.nodeId ?? bot.defaultNodeId,
        repoPath: wtRec?.repoPath ?? projRec?.repoPath ?? cleanWorktreePath,
        worktreePath: cleanWorktreePath,
        projectId: cleanProjectId ?? wtRec?.projectId ?? null,
        worktreeId: cleanWorktreeId ?? wtRec?.id ?? null,
        branchName: cleanBranchName ?? wtRec?.branch ?? null,
        baseRef: wtRec?.baseRef?.trim() || projRec?.defaultBranch || null,
        isPrimary: true,
        source: params.projectId ? "project_session" : "session_init",
        now,
      });
    }

    const created = this.getSession(id)!;
    if (typeof params.titleLocked === "boolean" && this.deps.recordInitialTitleUpdateInTx) {
      this.deps.recordInitialTitleUpdateInTx(created, cleanTitle, params.titleLocked, now);
    }

    return created;
  }

  public resolveActiveParentSession(parentSessionId: string): SessionRecord | null {
    let cursor = this.getSession(parentSessionId);
    const visited = new Set<string>();
    while (cursor?.rolledOverTo && !visited.has(cursor.id) && visited.size < 64) {
      visited.add(cursor.id);
      const next = this.getSession(cursor.rolledOverTo);
      if (!next) break;
      cursor = next;
    }
    return cursor;
  }

  public doesSidechatShareParentWorkspace(
    sidechat: SessionRecord,
    parent: SessionRecord | null,
  ): boolean {
    if (!parent) return false;
    if (sidechat.worktreeId && parent.worktreeId && sidechat.worktreeId === parent.worktreeId) {
      return true;
    }
    if (sidechat.worktreePath && parent.worktreePath) {
      const nodePlatform =
        this.deps.getNode?.(sidechat.nodeId)?.platform ??
        this.deps.getNode?.(parent.nodeId)?.platform;
      if (
        normalizeComparableWorkspacePath(sidechat.worktreePath, nodePlatform) ===
        normalizeComparableWorkspacePath(parent.worktreePath, nodePlatform)
      ) {
        return true;
      }
      return false;
    }
    // No independent worktree configured -> executes inside parent / bot default workspace
    return !sidechat.worktreeId && !sidechat.worktreePath;
  }

  public toSidechatSummary(sess: SessionRecord): SidechatSummary {
    const parent = sess.parentSessionId
      ? this.resolveActiveParentSession(sess.parentSessionId)
      : null;
    const effectivePermissionMode = this.deps.getSessionEffectivePermissionMode(sess.id);
    const sharesParentWorkspace = this.doesSidechatShareParentWorkspace(sess, parent);
    return {
      id: sess.id,
      parentSessionId: parent?.id ?? sess.parentSessionId ?? "",
      botId: sess.botId,
      nodeId: sess.nodeId,
      title: sess.title,
      provider: sess.provider,
      model: sess.model,
      effort: sess.effort,
      canRun: effectivePermissionMode !== "read_only",
      permissionMode: sess.permissionMode,
      effectivePermissionMode,
      sharesParentWorkspace,
      closed: Boolean(sess.sidechatClosed),
      status: sess.status,
      turnCount: sess.turnCount,
      firstUserPreview: sess.firstUserPreview,
      lastMessagePreview: sess.lastMessagePreview,
      createdAt: sess.createdAt,
      updatedAt: sess.updatedAt,
    };
  }

  public createSidechatSession(params: {
    parentSessionId: string;
    title?: string;
    firstQuestion?: string;
    provider?: string;
    model?: string;
    effort?: EffortLevel;
    permissionMode?: SessionPermissionMode | null;
    canRun?: boolean;
  }): SessionRecord {
    const rawParent = this.getSession(params.parentSessionId);
    if (!rawParent) {
      throw new GuardrailError(
        "SESSION_NOT_FOUND",
        `Parent session not found: ${params.parentSessionId}`,
      );
    }
    const parent = this.resolveActiveParentSession(rawParent.id) ?? rawParent;
    if (parent.edgeKind === "sidechat") {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        "Cannot create a sidechat nested inside another sidechat",
      );
    }
    const bot = this.deps.getBot(parent.botId);
    if (!bot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${parent.botId}`);
    }

    const parentNonOwnerLocked = this.isNonOwnerLockedSession(parent.id);
    const parentEffectiveMode = this.deps.getSessionEffectivePermissionMode(parent.id);

    // Resolve requested permissionMode:
    // - Explicit `permissionMode` (`null` = dynamically inherit parent; or concrete mode)
    // - Legacy `canRun`: `false -> "read_only"`, `true -> null (inherit)`
    // - Default (both omitted): `null` (dynamically inherit parent session's effectivePermissionMode)
    let requestedPermissionMode: SessionPermissionMode | null = null;
    if (params.permissionMode !== undefined) {
      requestedPermissionMode =
        params.permissionMode === null
          ? null
          : SessionPermissionModeSchema.parse(params.permissionMode);
    } else if (params.canRun !== undefined) {
      requestedPermissionMode = params.canRun ? null : "read_only";
    }

    if (parentNonOwnerLocked) {
      if (
        (requestedPermissionMode !== null && requestedPermissionMode !== "read_only") ||
        params.canRun === true
      ) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          "Parent session is locked read-only for non-owner traffic; sidechat cannot escalate permission mode",
        );
      }
    } else {
      if (
        requestedPermissionMode !== null &&
        permissionModeRank(requestedPermissionMode) > permissionModeRank(parentEffectiveMode)
      ) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          `Sidechat permissionMode "${requestedPermissionMode}" cannot exceed parent session effectivePermissionMode "${parentEffectiveMode}"`,
        );
      }
      if (
        params.canRun === true &&
        params.permissionMode === undefined &&
        parentEffectiveMode === "read_only"
      ) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          "Parent session is read-only (L0); sidechat cannot enable command execution",
        );
      }
    }

    const storedPermissionMode: SessionPermissionMode | null = parentNonOwnerLocked
      ? "read_only"
      : requestedPermissionMode;
    const effectiveMode = clampPermissionMode(storedPermissionMode, parentEffectiveMode);
    const sidechatCanRun = effectiveMode !== "read_only";

    const id = `side_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    const resolvedProvider = params.provider?.trim() || parent.provider || bot.defaultProvider;
    const resolvedModel = params.model?.trim() || parent.model || bot.defaultModel;
    const resolvedEffort = params.effort ?? parent.effort ?? bot.defaultEffort;
    const resolvedContextWindowTokens = resolveNodeModelContextWindowTokens(
      this.ctx.coreDb,
      parent.nodeId,
      resolvedProvider,
      resolvedModel,
    );
    const cleanTitle =
      params.title?.trim() ||
      (params.firstQuestion?.trim() ? deriveSidechatTitle(params.firstQuestion) : null);
    const effectiveToolGroups = this.deps.computeEffectiveToolGroups(bot);

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO sessions (
          id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
          entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
          worktree_id, worktree_path, branch_name,
          provider, model, effort, context_window_tokens, peak_context_tokens,
          continuity_brief, effective_tool_groups_json, permission_mode, owner_locked_readonly, sidechat_can_run, sidechat_closed, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'sidechat', ?, ?, NULL, ?, 'sidechat', ?, NULL, NULL, 'standard', ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        parent.botId,
        parent.nodeId,
        parent.id,
        parent.rootSessionId,
        id,
        parent.delegationDepth,
        cleanTitle,
        parent.projectId,
        parent.worktreeId,
        parent.worktreePath,
        parent.branchName,
        resolvedProvider,
        resolvedModel,
        resolvedEffort,
        resolvedContextWindowTokens,
        JSON.stringify(effectiveToolGroups),
        storedPermissionMode,
        parentNonOwnerLocked ? 1 : 0,
        sidechatCanRun ? 1 : 0,
        now,
        now,
      );

    return this.getSession(id)!;
  }

  public listSidechats(parentSessionId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM sessions
         WHERE parent_session_id = ? AND edge_kind = 'sidechat'
         ORDER BY updated_at DESC, created_at DESC`,
      )
      .all(parentSessionId) as Array<Record<string, unknown>>;
    const mapped = rows.map((r) => this.ctx.mapSessionRow(r));
    return this.deps.attachDerivedStates ? this.deps.attachDerivedStates(mapped) : mapped;
  }

  public updateSidechat(
    sessionId: string,
    patch: {
      title?: string | null;
      permissionMode?: SessionPermissionMode | null;
      canRun?: boolean;
      closed?: boolean;
    },
  ): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    if (existing.edgeKind !== "sidechat") {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        `Session "${sessionId}" is not a sidechat session`,
      );
    }

    const parent = existing.parentSessionId
      ? this.resolveActiveParentSession(existing.parentSessionId)
      : null;
    const parentNonOwnerLocked =
      existing.ownerLockedReadonly ||
      (parent ? this.isNonOwnerLockedSession(parent.id) : false);
    const parentEffectiveMode: SessionPermissionMode = parent
      ? this.deps.getSessionEffectivePermissionMode(parent.id)
      : "read_only";

    const hasPermMutation = patch.permissionMode !== undefined || patch.canRun !== undefined;
    let nextPermissionMode: SessionPermissionMode | null = existing.permissionMode;

    if (hasPermMutation) {
      if (parentNonOwnerLocked) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          "Parent session is locked read-only for non-owner traffic; sidechat permission mode cannot be mutated",
        );
      }
      if (patch.permissionMode !== undefined) {
        nextPermissionMode =
          patch.permissionMode === null
            ? null
            : SessionPermissionModeSchema.parse(patch.permissionMode);
      } else if (patch.canRun !== undefined) {
        nextPermissionMode = patch.canRun ? null : "read_only";
      }

      if (
        nextPermissionMode !== null &&
        permissionModeRank(nextPermissionMode) > permissionModeRank(parentEffectiveMode)
      ) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          `Sidechat permissionMode "${nextPermissionMode}" cannot exceed parent session effectivePermissionMode "${parentEffectiveMode}"`,
        );
      }
      if (
        patch.canRun === true &&
        patch.permissionMode === undefined &&
        parentEffectiveMode === "read_only"
      ) {
        throw new GuardrailError(
          "FORBIDDEN_PERMISSION_ESCALATION",
          "Parent session is read-only (L0); sidechat cannot enable command execution",
        );
      }
    }

    const effectiveMode = clampPermissionMode(nextPermissionMode, parentEffectiveMode);
    const nextCanRun = effectiveMode !== "read_only";
    const nextClosed =
      patch.closed === undefined ? existing.sidechatClosed : Boolean(patch.closed);
    const nextTitle =
      patch.title === undefined
        ? existing.title
        : patch.title === null
          ? null
          : patch.title.trim() || null;

    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `UPDATE sessions
         SET title = ?, permission_mode = ?, sidechat_can_run = ?, sidechat_closed = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextTitle, nextPermissionMode, nextCanRun ? 1 : 0, nextClosed ? 1 : 0, now, sessionId);

    const updated = this.getSession(sessionId);
    if (!updated) return null;
    return this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates([updated])[0]!
      : updated;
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
      parentWakeupMode?: ParentWakeupMode;
      projectId?: string | null;
      worktreeId?: string | null;
      worktreePath?: string | null;
      branchName?: string | null;
      repoPath?: string | null;
      baseRef?: string | null;
      currentModeId?: string | null;
      extraConfigOptions?: Record<string, string> | null;
      permissionMode?: SessionPermissionMode | null;
      ownerLockedReadonly?: boolean;
      tags?: string[];
    },
  ): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    const currentlyNonOwnerLocked = existing.ownerLockedReadonly || this.isNonOwnerLockedSession(sessionId);
    const nextOwnerLockedReadonly = currentlyNonOwnerLocked || Boolean(patch.ownerLockedReadonly);
    let nextPermissionMode: SessionPermissionMode | null = existing.permissionMode;
    let nextSidechatCanRun: boolean = existing.sidechatCanRun;
    if (patch.permissionMode !== undefined) {
      if (existing.edgeKind === "sidechat") {
        const parent = existing.parentSessionId
          ? this.resolveActiveParentSession(existing.parentSessionId)
          : null;
        const parentNonOwnerLocked =
          nextOwnerLockedReadonly || (parent ? this.isNonOwnerLockedSession(parent.id) : false);
        if (parentNonOwnerLocked) {
          throw new GuardrailError(
            "FORBIDDEN_PERMISSION_ESCALATION",
            `Sidechat "${sessionId}" belongs to a non-owner read-only session and cannot mutate permissionMode`,
          );
        }
        const parentEffectiveMode: SessionPermissionMode = parent
          ? this.deps.getSessionEffectivePermissionMode(parent.id)
          : "read_only";
        if (patch.permissionMode !== null) {
          const parsedMode = SessionPermissionModeSchema.safeParse(patch.permissionMode);
          if (!parsedMode.success) {
            throw new GuardrailError(
              "INVALID_PERMISSION_MODE",
              `Invalid permissionMode: ${String(patch.permissionMode)}`,
            );
          }
          if (permissionModeRank(parsedMode.data) > permissionModeRank(parentEffectiveMode)) {
            throw new GuardrailError(
              "FORBIDDEN_PERMISSION_ESCALATION",
              `Sidechat permissionMode "${parsedMode.data}" cannot exceed parent session effectivePermissionMode "${parentEffectiveMode}"`,
            );
          }
          nextPermissionMode = parsedMode.data;
        } else {
          nextPermissionMode = null;
        }
        nextSidechatCanRun = clampPermissionMode(nextPermissionMode, parentEffectiveMode) !== "read_only";
      } else if (patch.permissionMode !== null) {
        const parsedMode = SessionPermissionModeSchema.safeParse(patch.permissionMode);
        if (!parsedMode.success) {
          throw new GuardrailError(
            "INVALID_PERMISSION_MODE",
            `Invalid permissionMode: ${String(patch.permissionMode)}`,
          );
        }
        if (nextOwnerLockedReadonly && parsedMode.data !== "read_only") {
          throw new GuardrailError(
            "FORBIDDEN_PERMISSION_ESCALATION",
            `Session "${sessionId}" is irreversibly locked to read_only for non-owner guest traffic and cannot switch to "${parsedMode.data}"`,
          );
        }
        nextPermissionMode = parsedMode.data;
      } else {
        if (nextOwnerLockedReadonly) {
          throw new GuardrailError(
            "FORBIDDEN_PERMISSION_ESCALATION",
            `Session "${sessionId}" is irreversibly locked to read_only for non-owner guest traffic`,
          );
        }
        nextPermissionMode = null;
      }
    }
    if (nextOwnerLockedReadonly) {
      nextPermissionMode = "read_only";
      nextSidechatCanRun = false;
    }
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
    const nextParentWakeupMode: ParentWakeupMode =
      patch.parentWakeupMode === undefined
        ? existing.parentWakeupMode
        : ParentWakeupModeSchema.parse(patch.parentWakeupMode);
    const nextCurrentModeId: string | null =
      patch.currentModeId === undefined
        ? existing.currentModeId
        : patch.currentModeId === null
          ? null
          : patch.currentModeId.trim() || null;
    const nextExtraConfigOptions: Record<string, string> =
      patch.extraConfigOptions === undefined
        ? existing.extraConfigOptions
        : patch.extraConfigOptions === null
          ? {}
          : Object.fromEntries(
              Object.entries(patch.extraConfigOptions)
                .filter(([k, v]) => typeof k === "string" && k.trim().length > 0 && typeof v === "string")
                .map(([k, v]) => [k.trim(), v]),
            );
    const nextExtraConfigOptionsJson =
      Object.keys(nextExtraConfigOptions).length > 0
        ? JSON.stringify(nextExtraConfigOptions)
        : null;
    const nextTags =
      patch.tags === undefined ? existing.tags : normalizeSessionTags(patch.tags);
    const nextTagsJson = JSON.stringify(nextTags);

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
           SET title = ?, archived = ?, pinned = ?, workstream_id = ?, stage_tag = ?, context_mode = ?, parent_wakeup_mode = ?,
               project_id = ?, worktree_id = ?, worktree_path = ?, branch_name = ?,
               current_mode_id = ?, extra_config_options_json = ?, permission_mode = ?, owner_locked_readonly = ?, sidechat_can_run = ?, tags_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextArchived ? 1 : 0,
          nextPinned ? 1 : 0,
          nextWorkstreamId,
          nextStageTag,
          nextContextMode,
          nextParentWakeupMode,
          nextProjectId,
          nextWorktreeId,
          nextWorktreePath,
          nextBranchName,
          nextCurrentModeId,
          nextExtraConfigOptionsJson,
          nextPermissionMode,
          nextOwnerLockedReadonly ? 1 : 0,
          nextSidechatCanRun ? 1 : 0,
          nextTagsJson,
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
    });
    if (titleEvent) {
      this.ctx.eventBus.emitDurable(titleEvent);
    }
    const updated = this.getSession(sessionId);
    if (!updated) return null;
    const withDerived = this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates([updated])
      : [updated];
    return withDerived[0]!;
  }

  public updateSessionTitle(sessionId: string, title: string | null): SessionRecord | null {
    return this.updateSession(sessionId, { title });
  }

  public lockSessionNonOwnerReadonly(sessionId: string): SessionRecord | null {
    return this.updateSession(sessionId, {
      ownerLockedReadonly: true,
      permissionMode: "read_only",
    });
  }

  public clearSessionPlan(
    sessionId: string,
  ): { cleared: boolean; session: SessionRecord; event?: DurableEventBroadcast } | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;

    if (!existing.latestPlan) {
      const withDerived = this.deps.attachDerivedStates
        ? this.deps.attachDerivedStates([existing])[0]!
        : existing;
      return { cleared: false, session: withDerived };
    }

    const now = Date.now();
    let published: DurableEventBroadcast | undefined;
    let cleared = false;

    this.ctx.coreDb.transaction(() => {
      const locked = this.getSession(sessionId);
      if (!locked || !locked.latestPlan) {
        return;
      }
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET latest_plan_json = NULL, updated_at = ? WHERE id = ?")
        .run(now, locked.id);
      published = this.ctx.appendEventInTx(
        locked.id,
        locked.turnCount,
        locked.generation,
        "plan_update",
        {
          type: "plan_update",
          entries: [],
          removed: true,
          source: "system",
          snapshot: null,
        },
        now,
      );
      cleared = true;
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    const updated = this.getSession(sessionId);
    if (!updated) return null;
    const withDerived = this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates([updated])[0]!
      : updated;
    return {
      cleared,
      session: withDerived,
      ...(published ? { event: published } : {}),
    };
  }

  public setSessionMode(sessionId: string, modeId: string | null): SessionRecord | null {
    return this.updateSession(sessionId, { currentModeId: modeId });
  }

  public setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    const cleanKey = configId.trim();
    if (!cleanKey) {
      throw new GuardrailError("INVALID_CONFIG_OPTION", "configId must be non-empty");
    }
    return this.updateSession(sessionId, {
      extraConfigOptions: {
        ...existing.extraConfigOptions,
        [cleanKey]: value,
      },
    });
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
   * Irreversible physical guest lock predicate: returns `true` ONLY when a session (or any
   * segment in its rollover chain) is permanently locked for non-owner guest traffic via
   * `sessions.owner_locked_readonly === 1`, non-owner source metadata, or `channel_bindings`
   * `hasNonOwnerTraffic`.
   *
   * Intentionally NEVER inspects historical `jobs.permission_level = 'L0'` rows so an Owner
   * temporarily switching a session to `read_only` for one turn can cleanly switch back to
   * `full_access` without permanent 403 lockout.
   */
  public isNonOwnerLockedSession(sessionId: string): boolean {
    const sess = this.getSession(sessionId);
    if (!sess) return false;
    if (sess.ownerLockedReadonly) return true;
    if (sess.edgeKind === "sidechat" && sess.parentSessionId) {
      const parent = this.resolveActiveParentSession(sess.parentSessionId);
      if (parent && this.isNonOwnerLockedSession(parent.id)) {
        return true;
      }
    }

    // Collect the rollover chain (self + rolledOverTo successors + rollover predecessors) so
    // channel_bindings migrated on rollover never strip non-owner security flags from S1 or S2.
    const chainSessionIds: string[] = [sess.id];
    const visited = new Set<string>([sess.id]);

    let cursor: SessionRecord | null = sess;
    while (cursor?.rolledOverTo && !visited.has(cursor.rolledOverTo) && visited.size < 64) {
      visited.add(cursor.rolledOverTo);
      chainSessionIds.push(cursor.rolledOverTo);
      cursor = this.getSession(cursor.rolledOverTo);
    }
    cursor = sess;
    while (
      cursor?.edgeKind === "rollover" &&
      cursor.parentSessionId &&
      !visited.has(cursor.parentSessionId) &&
      visited.size < 64
    ) {
      visited.add(cursor.parentSessionId);
      chainSessionIds.push(cursor.parentSessionId);
      cursor = this.getSession(cursor.parentSessionId);
    }

    for (const cid of chainSessionIds) {
      const s = cid === sess.id ? sess : this.getSession(cid);
      if (s?.ownerLockedReadonly) {
        return true;
      }
      if (
        s &&
        typeof s.source === "string" &&
        /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(s.source)
      ) {
        return true;
      }
      const bindings = this.deps.listChannelBindingsBySession(cid);
      if (bindings.some((b) => Boolean(b.meta.hasNonOwnerTraffic))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Reversible read-only check: returns `true` when the session's current effective permission
   * mode is `"read_only"` (either via Bot default, explicit session override, or active L0 turn).
   */
  public isCurrentlyReadOnly(sessionId: string): boolean {
    return this.deps.getSessionEffectivePermissionMode(sessionId) === "read_only";
  }

  /**
   * Combined read-only/non-owner execution guard (`isNonOwnerLockedSession || isCurrentlyReadOnly`).
   * Used by active turn & MCP tool execution guards.
   */
  public isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    return this.isNonOwnerLockedSession(sessionId) || this.isCurrentlyReadOnly(sessionId);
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
    const delApprovals = this.ctx.coreDb.db.prepare("DELETE FROM approval_requests WHERE session_id = ?");
    const delSessionWorktrees = this.ctx.coreDb.db.prepare("DELETE FROM session_worktrees WHERE session_id = ?");
    const delCompletionCallbacks = this.ctx.coreDb.db.prepare(
      "DELETE FROM session_completion_callbacks WHERE session_id = ?",
    );
    const delQueuedTurns = this.ctx.coreDb.db.prepare(
      "DELETE FROM session_queued_turns WHERE session_id = ?",
    );
    const clearArtifacts = this.ctx.coreDb.db.prepare("UPDATE artifacts SET session_id = NULL WHERE session_id = ?");
    const clearCron = this.ctx.coreDb.db.prepare("UPDATE cron_jobs SET session_id = NULL WHERE session_id = ?");
    const clearRolledOverTo = this.ctx.coreDb.db.prepare(
      "UPDATE sessions SET rolled_over_to = NULL WHERE rolled_over_to = ?",
    );
    const clearForkedFrom = this.ctx.coreDb.db.prepare(
      "UPDATE sessions SET forked_from_session_id = NULL WHERE forked_from_session_id = ?",
    );
    const delRaceLanes = this.ctx.coreDb.db.prepare(
      "DELETE FROM session_race_lanes WHERE session_id = ?",
    );
    const delBookmarks = this.ctx.coreDb.db.prepare(
      "DELETE FROM turn_bookmarks WHERE session_id = ?",
    );
    const clearRaceWinner = this.ctx.coreDb.db.prepare(
      "UPDATE session_races SET winner_session_id = NULL WHERE winner_session_id = ?",
    );
    const delSession = this.ctx.coreDb.db.prepare("DELETE FROM sessions WHERE id = ?");

    for (const id of sessionIds) {
      this.ctx.clearMutatingToolCallsForSessionInTx(id);
      delEvents.run(id);
      delJobs.run(id);
      delBindings.run(id);
      delOutbox.run(id);
      delFts.run(id);
      delReports.run(id, id);
      delBatches.run(id);
      delTakeovers.run(id);
      delDecisions.run(id);
      delApprovals.run(id);
      delSessionWorktrees.run(id);
      delCompletionCallbacks.run(id);
      delQueuedTurns.run(id);
      clearArtifacts.run(id);
      clearCron.run(id);
      clearRolledOverTo.run(id);
      clearForkedFrom.run(id);
      delRaceLanes.run(id);
      delBookmarks.run(id);
      clearRaceWinner.run(id);
    }
    for (const id of sessionIds) {
      delSession.run(id);
      this.ctx.clearLiveStepState(id);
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
      if (existing.edgeKind === "sidechat" && existing.parentSessionId) {
        const activeParent = this.resolveActiveParentSession(existing.parentSessionId);
        if (activeParent && !deletedSet.has(activeParent.id)) {
          this.ctx.recordSyncChangeInTx("session", activeParent.id, "upsert");
        }
      }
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
    includeSidechats?: boolean;
    includeRoomLanes?: boolean;
  }): SessionRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.includeSidechats !== true) {
      conditions.push("edge_kind != 'sidechat'");
    }
    if (opts?.includeRoomLanes !== true) {
      conditions.push("edge_kind != 'room_lane'");
    }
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
    const mapped = rows.map((r) => this.ctx.mapSessionRow(r));
    return this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates(mapped)
      : mapped;
  }

  public listSessionsByWorkstream(workstreamId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE workstream_id = ? AND edge_kind NOT IN ('sidechat', 'room_lane') ORDER BY pinned DESC, updated_at DESC")
      .all(workstreamId) as Array<Record<string, unknown>>;
    const mapped = rows.map((r) => this.ctx.mapSessionRow(r));
    return this.deps.attachDerivedStates
      ? this.deps.attachDerivedStates(mapped)
      : mapped;
  }

  public listChildSessions(parentSessionId: string): SessionRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM sessions WHERE parent_session_id = ? AND edge_kind NOT IN ('sidechat', 'room_lane') ORDER BY created_at ASC")
      .all(parentSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.ctx.mapSessionRow(r));
  }

  public listSessionsByRoot(
    rootSessionId: string,
    opts?: { includeSidechats?: boolean; includeRoomLanes?: boolean },
  ): SessionRecord[] {
    const exclusions: string[] = [];
    if (opts?.includeSidechats !== true) exclusions.push("'sidechat'");
    if (opts?.includeRoomLanes !== true) exclusions.push("'room_lane'");
    const sql =
      exclusions.length === 0
        ? "SELECT * FROM sessions WHERE root_session_id = ? ORDER BY created_at ASC"
        : `SELECT * FROM sessions WHERE root_session_id = ? AND edge_kind NOT IN (${exclusions.join(", ")}) ORDER BY created_at ASC`;
    const rows = this.ctx.coreDb.db
      .prepare(sql)
      .all(rootSessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.ctx.mapSessionRow(r));
  }

  public getRootTreeTokenUsage(rootSessionId: string): number {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, total_input_tokens - total_cached_tokens) + CAST(total_cached_tokens * 0.1 AS INTEGER) + total_output_tokens), 0) AS total
         FROM sessions WHERE root_session_id = ? AND edge_kind NOT IN ('sidechat', 'room_lane')`,
      )
      .get(rootSessionId) as { total: number };
    return row.total;
  }
}
