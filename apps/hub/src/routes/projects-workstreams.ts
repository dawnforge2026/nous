import type { Hono } from "hono";
import { z } from "zod";
import { GuardrailError, type AffectedBatchParent } from "@nous/core-engine";
import { assertNoSecrets, KnowledgeGuardError } from "@nous/knowledge";
import {
  ProjectCreateInputSchema,
  ProjectSessionCreateInputSchema,
  ProjectUpdateInputSchema,
  WorkstreamArchiveInputSchema,
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamSessionCreateInputSchema,
  WorkstreamUpdateInputSchema,
  type ProjectRecord,
  type WorkstreamArchivePreview,
} from "@nous/protocol";
import type { ControlAuthResult, HubContext } from "../context.js";
import {
  getWorkstreamBlueprint,
  listWorkstreamBlueprints,
} from "../services/workstream-blueprints.js";
import {
  parseJsonObjectBody,
  parseWorkstreamStatusFilter,
  WorkstreamBindSessionBodySchema,
} from "../utils/http-helpers.js";
import {
  isAbsoluteRemotePath,
  isFilesystemRootPath,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
} from "../utils/path-git.js";
import { enrichTaskTraceWithRemoteSubTraces } from "./observatory.js";

const WorkstreamClosureSummaryBodySchema = z.object({
  mode: z.enum(["deterministic", "bot"]).optional(),
});

const WorkstreamReopenBodySchema = z.object({
  restoreSessions: z.boolean().optional(),
});

function mapWorkstreamRouteError(err: unknown) {
  if (err instanceof KnowledgeGuardError) {
    return { status: 400, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof GuardrailError) {
    const status =
      err.code === "NODE_OFFLINE"
        ? 503
        : err.code === "NODE_NOT_FOUND"
          ? 404
          : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

export function registerProjectsAndWorkstreamsRoutes(app: Hono, ctx: HubContext): void {
  const buildProjectsPayload = () => {
    const nodesById = new Map(ctx.orchestrator.listNodes().map((n) => [n.id, n]));
    const sessions = ctx.orchestrator.listSessions();
    return ctx.orchestrator.listProjects().map((proj) => {
      const node = nodesById.get(proj.nodeId);
      const projSessions = sessions.filter((s) => s.projectId === proj.id && s.status !== "closed");
      return {
        ...proj,
        nodeName: node?.name ?? proj.nodeId,
        nodePlatform: node?.platform ?? "linux",
        nodeOnline: node?.status === "online",
        activeSessionCount: projSessions.length,
      };
    });
  };

  // ---------- Projects / Git Repositories Registry ----------

  app.get("/api/v1/projects", (c) => {
    return c.json({ projects: buildProjectsPayload() });
  });

  app.post("/api/v1/projects", async (c) => {
    try {
      const parsed = ProjectCreateInputSchema.parse(await c.req.json());
      const node = ctx.orchestrator.getNode(parsed.nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${parsed.nodeId}` }, 404);
      }
      if (
        parsed.repoPath.includes("\0") ||
        !isPathPlatformCompatible(node.platform, parsed.repoPath) ||
        !isAbsoluteRemotePath(node.platform, parsed.repoPath) ||
        isFilesystemRootPath(node.platform, parsed.repoPath)
      ) {
        return c.json(
          {
            error: "INVALID_PATH",
            message: `Repository path "${parsed.repoPath}" must be a non-root absolute path for platform "${node.platform}".`,
          },
          400,
        );
      }
      if (node.allowedRoots.length > 0) {
        if (!isUnderRemoteRoot(node.platform, parsed.repoPath, node.allowedRoots)) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Repository path "${parsed.repoPath}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
      } else if (!ctx.nodeBridge.isNodeConnected(node.id)) {
        const controlAuth = c.get("controlAuth" as never) as ControlAuthResult | undefined;
        const isAdmin =
          Boolean(controlAuth?.authorized) &&
          (controlAuth?.kind === "admin" || controlAuth?.scopes.includes("admin"));
        if (!isAdmin) {
          return c.json(
            {
              error: "FORBIDDEN_SCOPE",
              message: `Admin scope is required to register a project on offline node "${node.id}" with no configured allowedRoots.`,
            },
            403,
          );
        }
      }
      if (ctx.nodeBridge.isNodeConnected(node.id)) {
        try {
          await ctx.nodeBridge.callNodeRpc(
            node.id,
            "worktree.list",
            { repoPath: parsed.repoPath },
            { priority: "normal", timeoutMs: 10_000 },
          );
        } catch (err) {
          return c.json(
            {
              error: "INVALID_GIT_REPO",
              message: `Failed to verify Git repository on node "${node.id}": ${err instanceof Error ? err.message : String(err)}`,
            },
            400,
          );
        }
      }
      const project = ctx.orchestrator.createProject(parsed);
      return c.json({ project }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/projects/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const patch = ProjectUpdateInputSchema.parse(await c.req.json());
      const project = ctx.orchestrator.updateProject(id, patch);
      if (!project) {
        return c.json({ error: "PROJECT_NOT_FOUND", message: `Unknown project: ${id}` }, 404);
      }
      return c.json({ project });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/projects/:id", (c) => {
    const deleted = ctx.orchestrator.deleteProject(c.req.param("id"));
    if (!deleted) return c.json({ error: "PROJECT_NOT_FOUND" }, 404);
    return c.json({ deleted: true });
  });

  app.post("/api/v1/projects/:id/sessions", async (c) => {
    try {
      const projectId = c.req.param("id");
      const project = ctx.orchestrator.getProject(projectId);
      if (!project) {
        return c.json({ error: "PROJECT_NOT_FOUND", message: `Unknown project: ${projectId}` }, 404);
      }
      const node = ctx.orchestrator.getNode(project.nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${project.nodeId}` }, 404);
      }
      const parsed = ProjectSessionCreateInputSchema.parse(await c.req.json().catch(() => ({})));
      if (parsed.workstreamId) {
        const ws = ctx.orchestrator.getWorkstream(parsed.workstreamId);
        if (!ws) {
          return c.json(
            {
              error: "WORKSTREAM_NOT_FOUND",
              message: `Unknown workstream: ${parsed.workstreamId}`,
            },
            404,
          );
        }
        if (ws.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
            400,
          );
        }
      }
      const resolvedBot = parsed.botId
        ? ctx.orchestrator.getBotByNameOrId(parsed.botId)
        : (project.defaultBotId ? ctx.orchestrator.getBot(project.defaultBotId) : null) ??
          ctx.orchestrator.listBots().find((b) => b.defaultNodeId === project.nodeId) ??
          ctx.orchestrator.listBots()[0] ??
          null;
      if (!resolvedBot) {
        return c.json(
          {
            error: "BOT_NOT_FOUND",
            message: parsed.botId
              ? `Unknown bot: ${parsed.botId}`
              : "No bot configured for project session",
          },
          parsed.botId ? 404 : 400,
        );
      }

      const provisioned = await ctx.services.workstream.provisionProjectWorktree({
        project,
        mode: parsed.mode,
        workstreamId: parsed.workstreamId ?? null,
        branch: parsed.branch,
        baseRef: parsed.baseRef,
        worktreePath: parsed.worktreePath,
        titleHint: parsed.title ?? parsed.stageTag ?? "thread",
      });

      const session = ctx.orchestrator.createSession({
        botId: resolvedBot.id,
        nodeId: project.nodeId,
        projectId: project.id,
        workstreamId: parsed.workstreamId ?? null,
        stageTag: parsed.stageTag,
        contextMode: parsed.contextMode,
        worktreeId: provisioned.worktreeId,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        title: parsed.title ?? `${project.name} · ${provisioned.branchName}`,
        source: parsed.source ?? "desktop",
      });

      return c.json(
        {
          session,
          project,
          ...(provisioned.worktreeInfo ? { worktree: provisioned.worktreeInfo } : {}),
        },
        201,
      );
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // ---------- Workstreams (Lifecycle Containers, On-Demand Docs, Archive & Cold Search) ----------

  app.get("/api/v1/workstreams", (c) => {
    const status = parseWorkstreamStatusFilter(c.req.query("status"));
    if (!status) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: `Invalid status query parameter: ${c.req.query("status")}`,
        },
        400,
      );
    }
    return c.json({ workstreams: ctx.orchestrator.listWorkstreams({ status }) });
  });

  app.get("/api/v1/workstreams/blueprints", (c) => {
    return c.json({ blueprints: listWorkstreamBlueprints() });
  });

  app.post("/api/v1/workstreams", async (c) => {
    try {
      const parsed = WorkstreamCreateInputSchema.parse(await c.req.json());
      assertNoSecrets(parsed.title);
      if (parsed.briefMd) assertNoSecrets(parsed.briefMd);
      for (const tag of parsed.tags ?? []) {
        assertNoSecrets(tag);
      }

      if (parsed.blueprintId) {
        const blueprint = getWorkstreamBlueprint(parsed.blueprintId);
        if (!blueprint) {
          return c.json(
            {
              error: "WORKSTREAM_BLUEPRINT_NOT_FOUND",
              message: `Unknown workstream blueprint: ${parsed.blueprintId}`,
            },
            400,
          );
        }

        const effectiveBriefMd =
          parsed.briefMd !== undefined && parsed.briefMd.trim().length > 0
            ? parsed.briefMd
            : blueprint.briefTemplate;
        const effectivePhase = parsed.phase ?? blueprint.defaultPhase;
        const effectiveTags =
          parsed.tags && parsed.tags.length > 0 ? parsed.tags : blueprint.tags;

        assertNoSecrets(effectiveBriefMd);
        for (const doc of blueprint.starterDocs) {
          assertNoSecrets(doc.title);
          assertNoSecrets(doc.contentMd);
        }

        const workstream = ctx.orchestrator.createWorkstream(
          {
            ...parsed,
            phase: effectivePhase,
            briefMd: effectiveBriefMd,
            tags: effectiveTags,
          },
          { starterDocs: blueprint.starterDocs },
        );
        const seededDocs = blueprint.starterDocs.map((d) => d.slug);
        ctx.broadcastWorkstreamUpdate(workstream.id, "created", {
          blueprintId: blueprint.id,
          seededDocs,
        });
        return c.json({ workstream, seededDocs, blueprintId: blueprint.id }, 201);
      }

      const workstream = ctx.orchestrator.createWorkstream(parsed);
      ctx.broadcastWorkstreamUpdate(workstream.id, "created");
      return c.json({ workstream, seededDocs: [] }, 201);
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // MUST be registered BEFORE /api/v1/workstreams/:id
  app.get("/api/v1/workstreams/search", (c) => {
    const q = c.req.query("q") ?? "";
    const limit = Number(c.req.query("limit") ?? 20);
    const status = parseWorkstreamStatusFilter(c.req.query("status"));
    if (!status) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: `Invalid status query parameter: ${c.req.query("status")}`,
        },
        400,
      );
    }
    return c.json({ hits: ctx.orchestrator.searchWorkstreams(q, { limit, status }) });
  });

  app.get("/api/v1/workstreams/:id", (c) => {
    const id = c.req.param("id");
    const workstream = ctx.orchestrator.getWorkstream(id);
    if (!workstream) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    return c.json({
      workstream,
      docs: ctx.orchestrator.listWorkstreamDocs(id),
      sessions: ctx.orchestrator
        .listSessionsByWorkstream(id)
        .map((s) => ctx.services.turnLifecycle.mergeLiveSessionUsage(s)),
      worktrees: ctx.orchestrator.listWorktrees({ workstreamId: id }),
    });
  });

  app.get("/api/v1/workstreams/:id/trace", async (c) => {
    try {
      const id = c.req.param("id");
      const redacted = ctx.services.turnLifecycle.redactTaskTraceContinuityBriefs(
        ctx.orchestrator.getWorkstreamTrace(id),
      );
      const enriched = await enrichTaskTraceWithRemoteSubTraces(ctx, redacted);
      return c.json(enriched);
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/workstreams/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const existing = ctx.orchestrator.getWorkstream(id);
      if (!existing) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      const wasAlreadyArchived = existing.status === "archived";
      if (existing.status === "archived") {
        return c.json(
          { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${existing.title}" is archived` },
          400,
        );
      }
      const parsed = WorkstreamUpdateInputSchema.parse(await c.req.json());
      if (parsed.title !== undefined) assertNoSecrets(parsed.title);
      if (parsed.briefMd !== undefined) assertNoSecrets(parsed.briefMd);
      for (const tag of parsed.tags ?? []) {
        assertNoSecrets(tag);
      }
      const workstream = ctx.orchestrator.updateWorkstream(id, parsed);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      ctx.broadcastWorkstreamUpdate(id, "updated");
      return c.json({ workstream });
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/workstreams/:id", (c) => {
    const id = c.req.param("id");
    const deleted = ctx.orchestrator.deleteWorkstream(id);
    if (!deleted) {
      return c.json(
        { error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}`, deleted: false },
        404,
      );
    }
    ctx.broadcastWorkstreamUpdate(id, "deleted");
    return c.json({ deleted: true });
  });

  app.get("/api/v1/workstreams/:id/docs", (c) => {
    const id = c.req.param("id");
    if (!ctx.orchestrator.getWorkstream(id)) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    return c.json({ docs: ctx.orchestrator.listWorkstreamDocs(id) });
  });

  app.get("/api/v1/workstreams/:id/docs/:slug", (c) => {
    const id = c.req.param("id");
    const slug = c.req.param("slug");
    if (!ctx.orchestrator.getWorkstream(id)) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    const doc = ctx.orchestrator.getWorkstreamDoc(id, slug);
    if (!doc) {
      return c.json(
        { error: "WORKSTREAM_DOC_NOT_FOUND", message: `Unknown workstream doc: ${slug}` },
        404,
      );
    }
    return c.json({ doc });
  });

  app.put("/api/v1/workstreams/:id/docs/:slug", async (c) => {
    try {
      const id = c.req.param("id");
      const ws = ctx.orchestrator.getWorkstream(id);
      if (!ws) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      if (ws.status === "archived") {
        return c.json(
          { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
          400,
        );
      }
      const slug = WorkstreamDocSlugSchema.parse(c.req.param("slug"));
      const body = WorkstreamDocUpsertInputSchema.parse(await c.req.json());
      assertNoSecrets(body.title);
      assertNoSecrets(body.contentMd);
      const existingDoc = ctx.orchestrator.getWorkstreamDoc(id, slug);
      const doc = ctx.orchestrator.upsertWorkstreamDoc(id, slug, {
        ...body,
        authorBotId:
          body.authorBotId !== undefined ? body.authorBotId : (existingDoc?.authorBotId ?? null),
      });
      ctx.broadcastWorkstreamUpdate(id, "doc_written", { slug });
      return c.json({ doc });
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/workstreams/:id/docs/:slug", (c) => {
    try {
      const id = c.req.param("id");
      const slug = c.req.param("slug");
      const ws = ctx.orchestrator.getWorkstream(id);
      if (!ws) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      if (ws.status === "archived") {
        return c.json(
          { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
          400,
        );
      }
      const deleted = ctx.orchestrator.deleteWorkstreamDoc(id, slug);
      if (!deleted) {
        return c.json(
          {
            error: "WORKSTREAM_DOC_NOT_FOUND",
            message: `Unknown workstream doc: ${slug}`,
            deleted: false,
          },
          404,
        );
      }
      ctx.broadcastWorkstreamUpdate(id, "doc_deleted", { slug });
      return c.json({ deleted: true });
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/workstreams/:id/sessions/bind", async (c) => {
    try {
      const id = c.req.param("id");
      const workstream = ctx.orchestrator.getWorkstream(id);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      if (workstream.status === "archived") {
        return c.json(
          { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${workstream.title}" is archived` },
          400,
        );
      }
      const parsed = WorkstreamBindSessionBodySchema.parse(await c.req.json());
      const bindRes = ctx.orchestrator.bindSessionToWorkstream(parsed.sessionId, id, {
        includeSubtree: Boolean(parsed.includeSubtree),
      });
      ctx.broadcastWorkstreamUpdate(id, "sessions_bound", {
        updatedSessionIds: bindRes.updatedSessionIds,
      });
      return c.json({
        workstreamId: id,
        updatedSessionIds: bindRes.updatedSessionIds,
        session: ctx.orchestrator.getSession(parsed.sessionId),
      });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/workstreams/:id/sessions", async (c) => {
    try {
      const id = c.req.param("id");
      const workstream = ctx.orchestrator.getWorkstream(id);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      if (workstream.status === "archived") {
        return c.json(
          { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${workstream.title}" is archived` },
          400,
        );
      }

      const parsed = WorkstreamSessionCreateInputSchema.parse(await c.req.json().catch(() => ({})));
      let project: ProjectRecord | undefined;
      if (parsed.projectId) {
        const foundProj = ctx.services.workstream.resolveProjectByIdOrName(parsed.projectId);
        if (!foundProj) {
          return c.json(
            { error: "PROJECT_NOT_FOUND", message: `Unknown project: ${parsed.projectId}` },
            404,
          );
        }
        project = foundProj;
      }

      const resolvedBot = parsed.botId
        ? ctx.orchestrator.getBotByNameOrId(parsed.botId)
        : (project?.defaultBotId ? ctx.orchestrator.getBot(project.defaultBotId) : null) ??
          (workstream.coordinatorBotId
            ? ctx.orchestrator.getBot(workstream.coordinatorBotId)
            : null) ??
          (project
            ? ctx.orchestrator.listBots().find((b) => b.defaultNodeId === project.nodeId)
            : null) ??
          ctx.orchestrator.listBots()[0] ??
          null;
      if (!resolvedBot) {
        return c.json(
          {
            error: "BOT_NOT_FOUND",
            message: parsed.botId
              ? `Unknown bot: ${parsed.botId}`
              : "No bot configured for workstream session",
          },
          parsed.botId ? 404 : 400,
        );
      }

      if (project) {
        const mode = parsed.mode ?? (parsed.worktreePath ? "existing_worktree" : "new_worktree");
        const provisioned = await ctx.services.workstream.provisionProjectWorktree({
          project,
          mode,
          workstreamId: workstream.id,
          branch: parsed.branch,
          baseRef: parsed.baseRef,
          worktreePath: parsed.worktreePath,
          titleHint: parsed.title ?? parsed.stageTag ?? workstream.title,
        });
        const session = ctx.orchestrator.createSession({
          botId: resolvedBot.id,
          nodeId: project.nodeId,
          projectId: project.id,
          workstreamId: workstream.id,
          stageTag: parsed.stageTag,
          contextMode: parsed.contextMode ?? "standard",
          worktreeId: provisioned.worktreeId,
          worktreePath: provisioned.worktreePath,
          branchName: provisioned.branchName,
          title:
            parsed.title ??
            (parsed.stageTag
              ? `${workstream.title} · ${parsed.stageTag}`
              : `${project.name} · ${provisioned.branchName}`),
          source: parsed.source ?? "desktop",
        });
        ctx.broadcastWorkstreamUpdate(workstream.id, "session_created", {
          sessionId: session.id,
        });
        return c.json(
          {
            session,
            workstream,
            project,
            ...(provisioned.worktreeInfo ? { worktree: provisioned.worktreeInfo } : {}),
          },
          201,
        );
      }

      const session = ctx.orchestrator.createSession({
        botId: resolvedBot.id,
        nodeId: resolvedBot.defaultNodeId,
        workstreamId: workstream.id,
        stageTag: parsed.stageTag,
        contextMode: parsed.contextMode ?? "standard",
        ...(parsed.worktreePath ? { worktreePath: parsed.worktreePath } : {}),
        ...(parsed.branch ? { branchName: parsed.branch } : {}),
        title:
          parsed.title ??
          (parsed.stageTag
            ? `${workstream.title} · ${parsed.stageTag}`
            : `${workstream.title} · ${resolvedBot.name}`),
        source: parsed.source ?? "desktop",
      });
      ctx.broadcastWorkstreamUpdate(workstream.id, "session_created", {
        sessionId: session.id,
      });
      return c.json({ session, workstream }, 201);
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/workstreams/:id/generate-closure-summary", async (c) => {
    const id = c.req.param("id");
    const workstream = ctx.orchestrator.getWorkstream(id);
    if (!workstream) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    const parsedObj = await parseJsonObjectBody(c, { allowEmpty: true });
    if (!parsedObj.ok) return parsedObj.response;
    const validated = WorkstreamClosureSummaryBodySchema.safeParse(parsedObj.value);
    if (!validated.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    const mode = validated.data.mode ?? "deterministic";
    const report = ctx.services.workstream.buildWorkstreamClosureReport(workstream);
    if (mode === "deterministic") {
      return c.json({
        workstreamId: workstream.id,
        mode: "deterministic",
        usedBotCoordinator: false,
        fallbackReason: null,
        closureSummary: report.closureSummary,
        suggestedDrafts: report.suggestedDrafts,
        sources: report.sources,
        generatedAt: Date.now(),
      });
    }
    const synthesized = await ctx.services.workstream.runCoordinatorClosureSynthesis(
      workstream,
      report,
    );
    return c.json({
      workstreamId: workstream.id,
      mode: "bot",
      usedBotCoordinator: synthesized.usedBotCoordinator,
      fallbackReason: synthesized.fallbackReason,
      ...(synthesized.note ? { note: synthesized.note } : {}),
      closureSummary: synthesized.closureSummary,
      suggestedDrafts: report.suggestedDrafts,
      sources: report.sources,
      generatedAt: Date.now(),
    });
  });

  app.get("/api/v1/workstreams/:id/archive-preview", async (c) => {
    const id = c.req.param("id");
    const workstream = ctx.orchestrator.getWorkstream(id);
    if (!workstream) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    const sessions = ctx.orchestrator.listSessionsByWorkstream(id);
    const docs = ctx.orchestrator.listWorkstreamDocs(id);
    const worktrees = ctx.orchestrator.listWorktrees({ workstreamId: id });
    const worktreeHealths = await Promise.all(
      worktrees.map((wt) => ctx.services.workstream.probeWorktreeHealth(wt)),
    );

    const activeSessionCount = sessions.filter((s) => !s.archived && s.status !== "closed").length;
    const runningSessionCount = sessions.filter(
      (s) =>
        s.status === "running" ||
        s.status === "awaiting_approval" ||
        s.status === "checkpointing",
    ).length;

    const leakGuard =
      sessions.length > 0
        ? ctx.orchestrator.computeArchiveLeakGuardSummary(
            sessions[0]!.id,
            sessions.map((s) => s.id),
          )
        : null;

    const suggestedClosureSummary = ctx.services.workstream.buildSuggestedClosureSummary(
      workstream,
      docs,
      sessions,
      worktreeHealths,
    );

    const preview: WorkstreamArchivePreview = {
      workstream,
      activeSessionCount,
      runningSessionCount,
      totalSessionCount: sessions.length,
      pendingWakeupsCount: leakGuard?.pendingWakeupsCount ?? 0,
      pendingDecisionsCount: leakGuard?.pendingDecisionsCount ?? 0,
      activeDelegationsCount: leakGuard?.activeDelegationsCount ?? 0,
      worktrees: worktreeHealths,
      suggestedClosureSummary,
    };
    return c.json(preview);
  });

  app.post("/api/v1/workstreams/:id/archive", async (c) => {
    try {
      const id = c.req.param("id");
      const existing = ctx.orchestrator.getWorkstream(id);
      if (!existing) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      const wasAlreadyArchived = existing.status === "archived";
      const parsed = WorkstreamArchiveInputSchema.parse(await c.req.json().catch(() => ({})));
      if (parsed.closureSummary !== undefined) {
        assertNoSecrets(parsed.closureSummary);
      }

      const archiveAffectedBatchParents: AffectedBatchParent[] = [];
      if (parsed.cancelRunningSessions) {
        const sessions = ctx.orchestrator.listSessionsByWorkstream(id);
        for (const s of sessions) {
          if (
            s.status === "running" ||
            s.status === "awaiting_approval" ||
            s.status === "checkpointing"
          ) {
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
      }

      const worktrees = ctx.orchestrator.listWorktrees({ workstreamId: id });
      const wtById = new Map(worktrees.map((w) => [w.id, w]));
      const removeIds = [...new Set(parsed.removeWorktreeIds ?? [])];
      const forceIds = new Set(parsed.forceWorktreeIds ?? []);
      const removedWorktreeIds: string[] = [];
      const failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }> =
        [];

      for (const wtId of removeIds) {
        const wt = wtById.get(wtId);
        if (!wt) {
          failedWorktrees.push({
            worktreeId: wtId,
            error: `Worktree ${wtId} is not linked to workstream ${id}`,
          });
          continue;
        }
        if (wt.status === "cleaned") {
          removedWorktreeIds.push(wt.id);
          continue;
        }

        const health = await ctx.services.workstream.probeWorktreeHealth(wt);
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

        if (health.status?.exists === false) {
          await ctx.nodeBridge
            .callNodeRpc(
              wt.nodeId,
              "worktree.remove",
              { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: true },
              { priority: "normal", timeoutMs: 30_000 },
            )
            .catch(() => undefined);
          ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
          removedWorktreeIds.push(wt.id);
          continue;
        }

        try {
          await ctx.nodeBridge.callNodeRpc(
            wt.nodeId,
            "worktree.remove",
            { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force },
            { priority: "normal", timeoutMs: 30_000 },
          );
          ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
          removedWorktreeIds.push(wt.id);
        } catch (err) {
          failedWorktrees.push({
            worktreeId: wt.id,
            worktreePath: wt.worktreePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const removedSet = new Set(removedWorktreeIds);
      for (const wt of worktrees) {
        if (!removedSet.has(wt.id) && wt.status === "active") {
          ctx.orchestrator.markWorktreeStatus(wt.id, "archived");
        }
      }

      let cancelledWakeupsCount = 0;
      if (parsed.cancelPendingWakeups) {
        const wsSessions = ctx.orchestrator.listSessionsByWorkstream(id);
        if (wsSessions.length > 0) {
          const summary = ctx.orchestrator.computeArchiveLeakGuardSummary(
            wsSessions[0]!.id,
            wsSessions.map((s) => s.id),
          );
          cancelledWakeupsCount = ctx.orchestrator.cancelPendingWakeupsForSessions(
            summary.chainSessionIds,
          );
          if (cancelledWakeupsCount > 0) {
            ctx.broadcastUi({
              scope: "durable",
              event: {
                kind: "cron_updated",
                workstreamId: id,
                payload: {
                  action: "cancelled",
                  reason: "workstream_archived",
                  workstreamId: id,
                  cancelledWakeupsCount,
                },
                createdAt: Date.now(),
              },
            });
          }
        }
      }

      const archived = ctx.orchestrator.archiveWorkstream(id, {
        closureSummary: parsed.closureSummary,
        closeSessions: parsed.closeSessions,
      });
      if (!archived) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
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
          workstreamId: id,
          sessionIds: archived.archivedSessionIds,
        });
      }

      ctx.services.delegation.wakeAffectedBatchParents(archiveAffectedBatchParents);
      ctx.broadcastWorkstreamUpdate(id, "archived", {
        archivedSessionIds: archived.archivedSessionIds,
      });
      if (!wasAlreadyArchived) {
        ctx.services.workstream.emitWorkstreamArchivedHook({
          workstream: archived.workstream,
        });
      }

      return c.json({
        workstream: archived.workstream,
        archivedSessionIds: archived.archivedSessionIds,
        cancelledWakeupsCount,
        removedWorktreeIds,
        failedWorktrees,
      });
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/workstreams/:id/reopen", async (c) => {
    try {
      const id = c.req.param("id");
      const parsedObj = await parseJsonObjectBody(c, { allowEmpty: true });
      if (!parsedObj.ok) return parsedObj.response;
      const validated = WorkstreamReopenBodySchema.safeParse(parsedObj.value);
      if (!validated.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: validated.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          },
          400,
        );
      }
      const reopened = ctx.orchestrator.reopenWorkstream(id, {
        restoreSessions: validated.data.restoreSessions ?? false,
      });
      if (!reopened) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      // Re-activate preserved (non-cleaned) worktrees so follow-up bugfix sessions can reuse them
      for (const wt of ctx.orchestrator.listWorktrees({ workstreamId: id, status: "archived" })) {
        ctx.orchestrator.markWorktreeStatus(wt.id, "active");
      }
      ctx.broadcastWorkstreamUpdate(id, "reopened", {
        restoredSessionIds: reopened.restoredSessionIds,
      });
      return c.json(reopened);
    } catch (err) {
      const mapped = mapWorkstreamRouteError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/workstreams/:id/delegation-batches", (c) => {
    const id = c.req.param("id");
    const ws = ctx.orchestrator.getWorkstream(id);
    if (!ws) {
      return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
    }
    const rawStatus = c.req.query("status")?.trim();
    const status =
      rawStatus === "open" || rawStatus === "flushed" || rawStatus === "cancelled" || rawStatus === "all"
        ? rawStatus
        : undefined;
    const batches = ctx.services.delegation.listDelegationBatchViews({
      workstreamId: id,
      ...(status ? { status } : {}),
    });
    return c.json({ batches });
  });
}
