import type { AffectedBatchParent } from "@nous/core-engine";
import { assertNoSecrets } from "@nous/knowledge";
import {
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamPhaseSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { parseWorkstreamStatusFilter } from "../utils/http-helpers.js";

/**
 * Registers the 8 `workstream` MCP tools:
 * - `nous_workstream_get`
 * - `nous_workstream_read_doc`
 * - `nous_workstream_search`
 * - `nous_workstream_create`
 * - `nous_workstream_bind_session`
 * - `nous_workstream_update_brief`
 * - `nous_workstream_write_doc`
 * - `nous_workstream_archive`
 */
export function registerWorkstreamMcpTools(ctx: HubContext): void {
  // L0: Inspect current or specified Workstream (brief, docs index, sessions, worktrees)
  ctx.tools.registerTool(
    {
      name: "nous_workstream_get",
      description:
        "Read-only inspection of a Workstream (defaults to the caller session's workstreamId): returns briefMd, docs index, linked sessions, and cross-node worktrees.",
      level: "L0",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          workstreamId: {
            type: "string",
            description: "Optional workstream ID (defaults to current session workstreamId)",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      const requestedWsId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : undefined;
      // [BE-P0-5] Strict L0 isolation: restrict strictly to caller session's own bound workstream
      if (toolCtx.permissionLevel === "L0") {
        if (!caller?.workstreamId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot inspect workstreams.",
          );
        }
        if (requestedWsId && requestedWsId !== caller.workstreamId) {
          throw new Error(
            `FORBIDDEN_BY_L0_POLICY: L0 read-only session is restricted to its bound workstream (${caller.workstreamId}) and cannot inspect "${requestedWsId}".`,
          );
        }
      }
      const wsId = requestedWsId ?? caller?.workstreamId ?? "";
      if (!wsId) {
        return { found: false };
      }
      const workstream = ctx.orchestrator.getWorkstream(wsId);
      if (!workstream) {
        return { found: false };
      }
      return {
        found: true,
        workstream,
        docs: ctx.orchestrator.listWorkstreamDocs(workstream.id),
        sessions: ctx.orchestrator
          .listSessionsByWorkstream(workstream.id)
          .map((s) => ctx.services.turnLifecycle.redactSessionContinuityBrief(s)),
        worktrees: ctx.orchestrator.listWorktrees({ workstreamId: workstream.id }),
      };
    },
  );

  // L0: Read an on-demand Workstream document by slug
  ctx.tools.registerTool(
    {
      name: "nous_workstream_read_doc",
      description:
        "Read a specific on-demand Markdown document (`slug`) from a Workstream (defaults to caller session's workstreamId).",
      level: "L0",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string" },
          workstreamId: { type: "string" },
        },
        required: ["slug"],
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      const requestedWsId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : undefined;
      // [BE-P0-5] Strict L0 isolation: restrict strictly to caller session's own bound workstream
      if (toolCtx.permissionLevel === "L0") {
        if (!caller?.workstreamId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot read workstream documents.",
          );
        }
        if (requestedWsId && requestedWsId !== caller.workstreamId) {
          throw new Error(
            `FORBIDDEN_BY_L0_POLICY: L0 read-only session is restricted to its bound workstream (${caller.workstreamId}) and cannot read documents from "${requestedWsId}".`,
          );
        }
      }
      const wsId = requestedWsId ?? caller?.workstreamId ?? "";
      const slug = String(args.slug ?? "").trim();
      if (!wsId || !slug) {
        return { found: false };
      }
      const doc = ctx.orchestrator.getWorkstreamDoc(wsId, slug);
      return doc ? { found: true, doc } : { found: false };
    },
  );

  // L0: Search active and archived Workstreams via FTS5 (`closureSummary`, `title`, `briefMd`)
  ctx.tools.registerTool(
    {
      name: "nous_workstream_search",
      description:
        "Two-hop cold retrieval step 1: search active and archived Workstreams by title, briefMd, and closureSummary.",
      level: "L0",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          status: { type: "string", enum: ["active", "archived", "all"] },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
    async (args, toolCtx) => {
      // [BE-P0-5] Block global workstream search for L0 / non-owner sessions
      if (toolCtx.permissionLevel === "L0") {
        throw new Error(
          "FORBIDDEN_BY_L0_POLICY: Global nous_workstream_search is blocked in L0 read-only sessions.",
        );
      }
      const query = String(args.query ?? "");
      const status = parseWorkstreamStatusFilter(
        typeof args.status === "string" ? args.status : undefined,
      );
      if (!status) {
        throw new Error(`Invalid workstream status filter: ${String(args.status)}`);
      }
      const limit = typeof args.limit === "number" ? args.limit : 20;
      return {
        hits: ctx.orchestrator.searchWorkstreams(query, { status, limit }),
      };
    },
  );

  // L1: Create a new Workstream (optionally binding caller session + delegation subtree)
  ctx.tools.registerTool(
    {
      name: "nous_workstream_create",
      description:
        "Create an active Workstream container (zero secrets). Defaults `coordinatorBotId` to caller's Bot and optionally binds the current session (and its delegation subtree) to the new Workstream.",
      level: "L1",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          briefMd: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          phase: {
            type: "string",
            enum: ["planning", "in_progress", "verifying", "ready_to_archive"],
          },
          coordinatorBotId: { type: ["string", "null"] },
          bindCurrentSession: { type: "boolean" },
          bindCallerSession: { type: "boolean" },
          includeSubtree: { type: "boolean" },
        },
        required: ["title"],
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      let coordinatorBotId: string | null | undefined;
      if (args.coordinatorBotId === null) {
        coordinatorBotId = null;
      } else if (typeof args.coordinatorBotId === "string" && args.coordinatorBotId.trim()) {
        const trimmed = args.coordinatorBotId.trim();
        const bot = ctx.orchestrator.getBotByNameOrId(trimmed);
        coordinatorBotId = bot ? bot.id : trimmed;
      } else {
        coordinatorBotId = toolCtx.botId;
      }

      const parsed = WorkstreamCreateInputSchema.parse({
        title: args.title,
        ...(args.briefMd !== undefined ? { briefMd: args.briefMd } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        ...(args.phase !== undefined ? { phase: args.phase } : {}),
        coordinatorBotId,
      });
      assertNoSecrets(parsed.title);
      if (parsed.briefMd) assertNoSecrets(parsed.briefMd);
      for (const tag of parsed.tags ?? []) {
        assertNoSecrets(tag);
      }

      const bindCurrentSession =
        typeof args.bindCurrentSession === "boolean"
          ? args.bindCurrentSession
          : typeof args.bindCallerSession === "boolean"
            ? args.bindCallerSession
            : true;
      const includeSubtree = args.includeSubtree !== false;
      if (bindCurrentSession && ctx.services.workstream.isReadOnlyOrNonOwnerSession(caller.id)) {
        throw new Error(
          `FORBIDDEN_L0_REBIND: Session "${caller.id}" is an L0 / non-owner read-only session and cannot be bound to a workstream via MCP.`,
        );
      }

      const workstream = ctx.orchestrator.createWorkstream(parsed, {
        creatorSessionId: caller.id,
        creatorBotId: caller.botId,
      });
      let boundSessionIds: string[] = [];
      if (bindCurrentSession) {
        const bindRes = ctx.orchestrator.bindSessionToWorkstream(caller.id, workstream.id, {
          includeSubtree,
        });
        boundSessionIds = bindRes.updatedSessionIds;
      }
      ctx.broadcastWorkstreamUpdate(workstream.id, "created", { boundSessionIds });
      return { workstream, boundSessionIds };
    },
  );

  // L1: Bind a session (and optionally its delegation/rollover subtree) to an active Workstream
  ctx.tools.registerTool(
    {
      name: "nous_workstream_bind_session",
      description:
        "Bind a session (defaults to caller's session) and optionally its delegation/rollover subtree to an active Workstream. Enforces workstream authorization, subtree isolation, and L0/non-owner protection.",
      level: "L1",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          workstreamId: { type: "string" },
          sessionId: { type: "string" },
          includeSubtree: { type: "boolean" },
        },
        required: ["workstreamId"],
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const workstreamId = typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
      if (!workstreamId) {
        throw new Error("WORKSTREAM_REQUIRED: workstreamId is required");
      }
      const ws = ctx.orchestrator.getWorkstream(workstreamId);
      if (!ws) {
        throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${workstreamId}`);
      }
      if (ws.status === "archived") {
        throw new Error(
          `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived; reopen it before binding sessions.`,
        );
      }

      const targetSessionId =
        typeof args.sessionId === "string" && args.sessionId.trim()
          ? args.sessionId.trim()
          : caller.id;
      const target = ctx.orchestrator.getSession(targetSessionId);
      if (!target) {
        throw new Error(`SESSION_NOT_FOUND: Unknown session ${targetSessionId}`);
      }

      // 1. Target Workstream authorization:
      // Allow ONLY when caller is the coordinator Bot, caller is already bound to `ws`,
      // caller is the L1+ creator session of `ws`, or `ws.coordinatorBotId === null`
      // AND caller's active session tree is already bound to `ws`.
      const isCoordinator = Boolean(ws.coordinatorBotId && caller.botId === ws.coordinatorBotId);
      const isCallerBound = caller.workstreamId === ws.id;
      const isCreator = ctx.services.workstream.isWorkstreamCreatorSession(ws, caller);
      const isSameActiveTreeInUnassignedWs =
        ws.coordinatorBotId === null &&
        target.rootSessionId === caller.rootSessionId &&
        ctx.orchestrator
          .listSessionsByWorkstream(ws.id)
          .some(
            (s) =>
              s.rootSessionId === caller.rootSessionId && !s.archived && s.status !== "closed",
          );
      if (!isCoordinator && !isCallerBound && !isCreator && !isSameActiveTreeInUnassignedWs) {
        throw new Error(
          `FORBIDDEN_WORKSTREAM_ACCESS: Caller session "${caller.id}" is not authorized to bind sessions into workstream "${ws.title}" (${ws.id}).`,
        );
      }

      // 2. Strictly forbid rebinding any L0 / non-owner external channel session into a different workstream
      if (
        ctx.services.workstream.isReadOnlyOrNonOwnerSession(target.id) &&
        target.workstreamId !== ws.id
      ) {
        throw new Error(
          `FORBIDDEN_L0_REBIND: Session "${target.id}" is an L0 / non-owner read-only session and cannot be rebound into workstream "${ws.id}" via MCP.`,
        );
      }

      // 3. Session tree containment (cross-tree `isSameBot` is strictly disallowed):
      // Caller may only bind itself or descendants within its own root session tree
      // (or sweep a session already bound to `ws` when caller is the coordinator).
      const isSameTree = target.rootSessionId === caller.rootSessionId;
      const isTargetSelfOrDescendant = ctx.services.workstream.isSessionSelfOrDescendant(
        caller.id,
        target,
      );
      const isCoordSweepingOwnWorkstream = isCoordinator && target.workstreamId === ws.id;
      if ((!isSameTree || !isTargetSelfOrDescendant) && !isCoordSweepingOwnWorkstream) {
        throw new Error(
          `FORBIDDEN_SESSION_ACCESS: Caller session "${caller.id}" cannot bind session "${target.id}" outside its own session subtree.`,
        );
      }

      // 4. Full root-tree `includeSubtree: true` is permitted only when caller is the root session
      // or the workstream coordinator; non-root targets bind only their own descendants.
      const includeSubtree = args.includeSubtree !== false;
      if (
        includeSubtree &&
        target.id === target.rootSessionId &&
        caller.id !== target.rootSessionId &&
        !isCoordinator
      ) {
        throw new Error(
          `FORBIDDEN_SESSION_ACCESS: Only the root session or workstream coordinator can bind the full root session tree "${target.rootSessionId}".`,
        );
      }

      const bindRes = ctx.orchestrator.bindSessionToWorkstream(target.id, ws.id, {
        includeSubtree,
      });
      ctx.broadcastWorkstreamUpdate(ws.id, "sessions_bound", {
        updatedSessionIds: bindRes.updatedSessionIds,
      });
      return { workstreamId: ws.id, updatedSessionIds: bindRes.updatedSessionIds };
    },
  );

  // L1: Update a Workstream's shared briefMd (enforces active status, strict single-writer coordinator rule, and secret scanning)
  ctx.tools.registerTool(
    {
      name: "nous_workstream_update_brief",
      description:
        "Update an active Workstream's shared `briefMd` (<= 8 KiB, zero secrets) or `phase`. Enforces strict single-writer rule when `coordinatorBotId` is configured.",
      level: "L1",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          briefMd: { type: "string" },
          workstreamId: { type: "string" },
          title: { type: "string" },
          phase: {
            type: "string",
            enum: ["planning", "in_progress", "verifying", "ready_to_archive"],
          },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["briefMd"],
      },
    },
    async (args, toolCtx) => {
      const { ws } = ctx.services.workstream.resolveWritableWorkstreamForMcp(
        toolCtx.sessionId,
        typeof args.workstreamId === "string" ? args.workstreamId : undefined,
      );
      if (typeof args.briefMd !== "string") {
        throw new Error("briefMd must be a string");
      }
      const briefMd = args.briefMd;
      assertNoSecrets(briefMd);
      const title =
        typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
      if (title) assertNoSecrets(title);
      const phase =
        args.phase !== undefined ? WorkstreamPhaseSchema.parse(args.phase) : undefined;
      const tags = Array.isArray(args.tags)
        ? args.tags.filter((t): t is string => typeof t === "string")
        : undefined;
      if (tags) {
        for (const tag of tags) assertNoSecrets(tag);
      }

      const updated = ctx.orchestrator.updateWorkstream(ws.id, {
        briefMd,
        ...(title ? { title } : {}),
        ...(phase ? { phase } : {}),
        ...(tags !== undefined ? { tags } : {}),
      });
      ctx.broadcastWorkstreamUpdate(ws.id, "brief_updated");
      return { workstream: updated };
    },
  );

  // L1: Upsert an on-demand Workstream document (multi-bot collaborative writes with per-doc author ownership guard)
  ctx.tools.registerTool(
    {
      name: "nous_workstream_write_doc",
      description:
        "Create or update an on-demand Workstream Markdown document (`slug`, `title`, `contentMd` <= 64 KiB, zero secrets). Any L1+ Bot bound to the active Workstream can author its own docs; existing docs owned by another Bot or Human Owner cannot be overwritten except by their author or the coordinator Bot.",
      level: "L1",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string" },
          title: { type: "string" },
          contentMd: { type: "string" },
          workstreamId: { type: "string" },
        },
        required: ["slug", "title", "contentMd"],
      },
    },
    async (args, toolCtx) => {
      const slug = WorkstreamDocSlugSchema.parse(String(args.slug ?? "").trim());
      const { ws, existingDoc } = ctx.services.workstream.resolveWorkstreamForDocWriteMcp(
        toolCtx.sessionId,
        slug,
        typeof args.workstreamId === "string" ? args.workstreamId : undefined,
      );
      const title = String(args.title ?? "").trim();
      if (!title) {
        throw new Error("title must be a non-empty string");
      }
      if (typeof args.contentMd !== "string") {
        throw new Error("contentMd must be a string");
      }
      const contentMd = args.contentMd;
      assertNoSecrets(title);
      assertNoSecrets(contentMd);

      const preservedAuthorBotId = existingDoc ? existingDoc.authorBotId : toolCtx.botId;
      const doc = ctx.orchestrator.upsertWorkstreamDoc(ws.id, slug, {
        title,
        contentMd,
        authorBotId: preservedAuthorBotId,
      });
      ctx.broadcastWorkstreamUpdate(ws.id, "doc_written", {
        slug,
        authorBotId: preservedAuthorBotId,
      });
      return { doc };
    },
  );

  // L1 (escalates to L2 when `forceRunning` is truthy): Archive an active Workstream with closure summary
  ctx.tools.registerTool(
    {
      name: "nous_workstream_archive",
      description:
        "Archive an active Workstream with an optional `closureSummary` (<= 8 KiB, zero secrets). Rejects if other sessions in the Workstream are still running unless `forceRunning: true` is passed (which requires L2 Owner approval).",
      level: "L1",
      group: "workstream",
      inputSchema: {
        type: "object",
        properties: {
          workstreamId: { type: "string" },
          closureSummary: { type: "string" },
          forceRunning: { type: "boolean" },
        },
      },
    },
    async (args, toolCtx) => {
      if (args.forceRunning !== undefined && typeof args.forceRunning !== "boolean") {
        throw new Error("INVALID_ARGUMENT: forceRunning must be a boolean");
      }
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const wsId =
        (typeof args.workstreamId === "string" && args.workstreamId.trim()) ||
        caller.workstreamId ||
        "";
      if (!wsId) {
        throw new Error(
          "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
        );
      }
      const ws = ctx.orchestrator.getWorkstream(wsId);
      if (!ws) {
        throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
      }
      if (ws.status === "archived") {
        throw new Error(
          `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is already archived.`,
        );
      }

      const isCoordinator = Boolean(ws.coordinatorBotId && caller.botId === ws.coordinatorBotId);
      const isBound = caller.workstreamId === ws.id;
      if (ws.coordinatorBotId && !isCoordinator) {
        const coordBot = ctx.orchestrator.getBot(ws.coordinatorBotId);
        const coordLabel = coordBot ? `${coordBot.name} (${coordBot.id})` : ws.coordinatorBotId;
        throw new Error(
          `WORKSTREAM_COORDINATOR_REQUIRED: Only coordinator Bot ${coordLabel} (or Owner via REST/UI) can archive workstream "${ws.title}".`,
        );
      }
      if (!ws.coordinatorBotId && !isBound) {
        throw new Error(
          `WORKSTREAM_NOT_BOUND: Session "${caller.id}" must be bound to workstream "${ws.id}" to archive it.`,
        );
      }

      let closureSummary: string | undefined;
      if (args.closureSummary !== undefined) {
        if (typeof args.closureSummary !== "string") {
          throw new Error("closureSummary must be a string");
        }
        assertNoSecrets(args.closureSummary);
        closureSummary = args.closureSummary;
      }

      const sessions = ctx.orchestrator.listSessionsByWorkstream(ws.id);
      const otherRunning = sessions.filter(
        (s) =>
          s.id !== caller.id &&
          (s.status === "running" ||
            s.status === "awaiting_approval" ||
            s.status === "checkpointing"),
      );
      const forceRunning = args.forceRunning === true;
      if (otherRunning.length > 0 && !forceRunning) {
        throw new Error(
          `WORKSTREAM_HAS_RUNNING_SESSIONS: Cannot archive workstream "${ws.title}" while ${otherRunning.length} session(s) are still running (${otherRunning.map((s) => s.id).join(", ")}). Wait for completion or pass forceRunning: true.`,
        );
      }

      const archiveAffectedBatchParents: AffectedBatchParent[] = [];
      if (otherRunning.length > 0 && forceRunning) {
        for (const s of otherRunning) {
          const active = ctx.orchestrator.getActiveRun(s.id);
          if (active && ctx.nodeBridge.isNodeConnected(active.nodeId)) {
            ctx.nodeBridge.sendNodeNotification(
              active.nodeId,
              "session.cancel",
              {
                sessionId: s.id,
                runId: active.runId,
                newGeneration: active.generation + 1,
                reason: "workstream_archived",
              },
              "control",
            );
          }
          const cancelRes = ctx.orchestrator.cancelSessionTree(s.id, "workstream_archived");
          archiveAffectedBatchParents.push(...cancelRes.affectedBatchParents);
        }
      }

      // Automatically release clean & merged pooled worktree slots back to idle (preserving
      // node_modules), and preserve non-pooled or dirty/unmerged worktrees as archived.
      const worktreeCleanup =
        await ctx.services.workstream.cleanupWorkstreamWorktreesForArchive({
          workstreamId: ws.id,
        });

      const archived = ctx.orchestrator.archiveWorkstream(ws.id, {
        closureSummary,
        closeSessions: true,
      });
      if (!archived) {
        throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${ws.id}`);
      }
      let takeoversChanged = false;
      for (const archivedSid of archived.archivedSessionIds) {
        ctx.services.browser.reclaimSessionBrowserLeases(archivedSid);
        if (
          ctx.services.browser.cleanupSessionTakeoverRuntimeState(archivedSid, {
            unpauseOnNode: false,
          })
        ) {
          takeoversChanged = true;
        }
      }
      if (takeoversChanged) {
        ctx.services.browser.broadcastBrowserTakeoversUpdated("superseded", undefined, {
          reason: "workstream_archived",
          workstreamId: ws.id,
          sessionIds: archived.archivedSessionIds,
        });
      }
      ctx.services.delegation.wakeAffectedBatchParents(archiveAffectedBatchParents);
      ctx.broadcastWorkstreamUpdate(ws.id, "archived", {
        archivedSessionIds: archived.archivedSessionIds,
      });
      ctx.services.workstream.emitWorkstreamArchivedHook({
        workstream: archived.workstream,
        sessionId: caller.id,
        botId: caller.botId,
      });
      return {
        workstream: archived.workstream,
        archivedSessionIds: archived.archivedSessionIds,
        ...(worktreeCleanup.releasedPoolSlotIds.length > 0
          ? { releasedPoolSlotIds: worktreeCleanup.releasedPoolSlotIds }
          : {}),
      };
    },
    (args) => ({
      summary: `Force-archive workstream ${String(args.workstreamId ?? "(current)")} and cancel active sessions`,
      commandPreview: `nous_workstream_archive(workstreamId=${String(args.workstreamId ?? "current")}, forceRunning=${String(args.forceRunning)})`,
      matchedRule: "hub_tool:nous_workstream_archive:force_running",
      matchedSnippet: `forceRunning=${String(args.forceRunning)} workstreamId=${String(args.workstreamId ?? "current")}`,
    }),
    {
      resolveLevel: (args) => (Boolean(args.forceRunning) ? "L2" : "L1"),
    },
  );
}
