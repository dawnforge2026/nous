import type { Hono } from "hono";
import { z } from "zod";
import { GuardrailError } from "@nous/core-engine";
import { assertNoSecrets, KnowledgeGuardError, TrajectoryDistillError } from "@nous/knowledge";
import {
  DraftApprovalScopeSchema,
  KnowledgeFileWriteInputSchema,
  KnowledgeRevertInputSchema,
  KnowledgeVerifyInvariantInputSchema,
  PromptTemplateScopeSchema,
  PromptTemplateUpsertInputSchema,
  SkillDraftSourceKindSchema,
  TrajectoryDistillInputSchema,
  type SkillDraft,
  type SkillDraftSourceKind,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { getAnomalyService } from "../services/anomaly-service.js";
import { parseJsonObjectBody } from "../utils/http-helpers.js";

const ReviewDraftBodySchema = z.object({
  approve: z.boolean(),
  scope: DraftApprovalScopeSchema.optional(),
  removeInvariantIds: z.array(z.string().min(1)).optional(),
});

const ReflectionRunBodySchema = z.object({
  dryRun: z.boolean().optional(),
  lookbackDays: z.number().int().min(1).max(30).optional(),
});

function handleKnowledgeError(err: unknown) {
  if (err instanceof KnowledgeGuardError) {
    const status =
      err.code === "KNOWLEDGE_FILE_NOT_FOUND" ||
      err.code === "TEMPLATE_NOT_FOUND" ||
      err.code === "COMMIT_NOT_FOUND" ||
      err.code === "INVARIANT_NOT_FOUND"
        ? 404
        : err.code === "REVERT_CONFLICT"
          ? 409
          : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  if (err instanceof SyntaxError) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

export function registerKnowledgeRoutes(app: Hono, ctx: HubContext): void {
  // Knowledge & Skill Drafts API
  app.get("/api/v1/knowledge/context", (c) => {
    const botRef = c.req.query("botId");
    const projectId = c.req.query("projectId")?.trim() || undefined;
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef), {
          projectId,
        })
      : projectId
        ? (() => {
            const resolved = ctx.services.memory.resolveProjectScope(projectId, {
              requireKnownProject: false,
            });
            return {
              projectId: resolved.projectId ?? undefined,
              projectSlug: resolved.slug,
              projectName: resolved.label,
            };
          })()
        : undefined;
    return c.json(ctx.knowledge.compileTurnContext(target));
  });

  app.get("/api/v1/knowledge/search", async (c) => {
    const query = (c.req.query("q") ?? "").trim();
    const botRef = c.req.query("botId")?.trim();
    const projectId = c.req.query("projectId")?.trim() || undefined;
    const rawLimit = c.req.query("limit");
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid limit: "${rawLimit}"` },
          400,
        );
      }
      limit = Math.min(100, Math.floor(parsed));
    }
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef), {
          projectId,
        })
      : projectId
        ? (() => {
            const resolved = ctx.services.memory.resolveProjectScope(projectId, {
              requireKnownProject: false,
            });
            return {
              projectId: resolved.projectId ?? undefined,
              projectSlug: resolved.slug,
              projectName: resolved.label,
            };
          })()
        : undefined;
    const hits = query
      ? await ctx.services.knowledgeIndex.hybridSearch(query, target, { limit })
      : [];
    return c.json({ query, hits });
  });

  app.get("/api/v1/knowledge/skills/:name", (c) => {
    const name = c.req.param("name");
    const botRef = c.req.query("botId");
    const refPath = c.req.query("reference");
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef))
      : undefined;
    if (refPath) {
      const ref = ctx.knowledge.loadSkillReference(name, refPath, target);
      if (!ref) return c.json({ error: "SKILL_REFERENCE_NOT_FOUND" }, 404);
      return c.json({ reference: ref });
    }
    const skill = ctx.knowledge.loadSkill(name, target);
    if (!skill) return c.json({ error: "SKILL_NOT_FOUND" }, 404);
    return c.json({ skill });
  });

  // Direct-edit Knowledge CRUD (Bot & Global)
  app.get("/api/v1/bots/:id/knowledge/tree", (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    const target = ctx.services.knowledge.botKnowledgeTarget(bot);
    return c.json(ctx.knowledge.listKnowledgeTree(target));
  });

  app.get("/api/v1/bots/:id/knowledge/file", async (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    const filePath = c.req.query("path") ?? "";
    try {
      const res = await ctx.knowledge.readKnowledgeFile(filePath, {
        target: ctx.services.knowledge.botKnowledgeTarget(bot),
      });
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.put("/api/v1/bots/:id/knowledge/file", async (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    try {
      const body = KnowledgeFileWriteInputSchema.parse(await c.req.json());
      const res = await ctx.knowledge.writeKnowledgeFile(body.path, body.content, {
        target: ctx.services.knowledge.botKnowledgeTarget(bot),
        commitMessage: body.commitMessage,
        confirmGlobal: body.confirmGlobal,
      });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/bots/:id/knowledge/file", async (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    const filePath = c.req.query("path") ?? "";
    const confirmGlobal = c.req.query("confirmGlobal") === "true";
    try {
      const res = await ctx.knowledge.deleteKnowledgeFile(filePath, {
        target: ctx.services.knowledge.botKnowledgeTarget(bot),
        confirmGlobal,
      });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/tree", (c) => {
    return c.json(ctx.knowledge.listKnowledgeTree());
  });

  app.get("/api/v1/knowledge/file", async (c) => {
    const filePath = c.req.query("path") ?? "";
    try {
      const res = await ctx.knowledge.readKnowledgeFile(filePath);
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.put("/api/v1/knowledge/file", async (c) => {
    try {
      const body = KnowledgeFileWriteInputSchema.parse(await c.req.json());
      const res = await ctx.knowledge.writeKnowledgeFile(body.path, body.content, {
        commitMessage: body.commitMessage,
        confirmGlobal: body.confirmGlobal,
      });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/knowledge/file", async (c) => {
    const filePath = c.req.query("path") ?? "";
    const confirmGlobal = c.req.query("confirmGlobal") === "true";
    try {
      const res = await ctx.knowledge.deleteKnowledgeFile(filePath, { confirmGlobal });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/history", async (c) => {
    try {
      const rawLimit = c.req.query("limit");
      let limit = 30;
      if (rawLimit !== undefined && rawLimit !== "") {
        const parsed = Number(rawLimit);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid limit: "${rawLimit}"` },
            400,
          );
        }
        limit = Math.min(200, Math.floor(parsed));
      }
      const targetPath = c.req.query("path") || undefined;
      const commits = await ctx.knowledge.listHistory({ limit, targetPath });
      return c.json({ commits });
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/commits/:sha", async (c) => {
    try {
      const sha = c.req.param("sha");
      const result = await ctx.knowledge.getCommitDiff(sha);
      return c.json(result);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/knowledge/revert", async (c) => {
    try {
      const body = KnowledgeRevertInputSchema.parse(await c.req.json());
      const targetSha = (body.sha ?? body.commitOid ?? "").trim();
      const result = await ctx.knowledge.revertCommit(targetSha, {
        authorName: body.authorName,
      });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(result);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/diagnostics", (c) => {
    try {
      const rawStaleDays = c.req.query("staleDays");
      let staleInvariantDays = 90;
      if (rawStaleDays !== undefined && rawStaleDays !== "") {
        const parsed = Number(rawStaleDays);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid staleDays: "${rawStaleDays}"` },
            400,
          );
        }
        staleInvariantDays = Math.floor(parsed);
      }
      const { baseDiagnostics, memoryDiagnostics, health } =
        ctx.services.sleepReflection.computeHealthReport({ staleInvariantDays });
      const honestHealthy =
        health.score >= 60 && baseDiagnostics.invalidSkills.length === 0;
      return c.json({
        ...baseDiagnostics,
        healthy: honestHealthy,
        ok: honestHealthy,
        memoryDiagnostics,
        healthScore: health.score,
        healthGrade: health.grade,
        healthKpis: health.kpis,
        healthWarnings: health.warnings,
      });
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/health", (c) => {
    try {
      const rawStaleDays = c.req.query("staleDays");
      let staleInvariantDays = 90;
      if (rawStaleDays !== undefined && rawStaleDays !== "") {
        const parsed = Number(rawStaleDays);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid staleDays: "${rawStaleDays}"` },
            400,
          );
        }
        staleInvariantDays = Math.floor(parsed);
      }
      const { baseDiagnostics, memoryDiagnostics, health } =
        ctx.services.sleepReflection.computeHealthReport({ staleInvariantDays });
      const healthy = health.score >= 60 && baseDiagnostics.invalidSkills.length === 0;
      return c.json({
        healthy,
        ...health,
        diagnostics: {
          ...baseDiagnostics,
          healthy,
          memoryDiagnostics,
        },
      });
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/knowledge/reflection/run", async (c) => {
    try {
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = ReflectionRunBodySchema.parse(rawBody ?? {});
      const result = await ctx.services.sleepReflection.runReflection({
        dryRun: parsed.dryRun,
        lookbackDays: parsed.lookbackDays,
        triggerReason: parsed.dryRun ? "manual_dry_run" : "manual",
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/knowledge/reflection/runs", (c) => {
    const rawLimit = c.req.query("limit");
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid limit: "${rawLimit}"` },
          400,
        );
      }
      limit = Math.min(200, Math.floor(parsed));
    }
    const runs = ctx.orchestrator.listKnowledgeReflectionRuns(limit);
    return c.json({
      config: ctx.services.sleepReflection.getConfig(),
      runs,
    });
  });

  app.post("/api/v1/knowledge/invariants/verify", async (c) => {
    try {
      const body = KnowledgeVerifyInvariantInputSchema.parse(await c.req.json());
      const result = await ctx.knowledge.refreshInvariantVerifiedAt({
        scope: body.scope,
        invariantId: body.invariantId,
        date: body.date,
      });
      try { ctx.services.knowledgeIndex.syncNow(); } catch { /* best-effort */ }
      return c.json(result);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // Git-Backed Prompt Templates CRUD (Built-in + Global + Per-Bot)
  app.get("/api/v1/knowledge/templates", (c) => {
    const botRef = c.req.query("botId")?.trim();
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef))
      : undefined;
    const category = c.req.query("category")?.trim().toLowerCase();
    let templates = ctx.knowledge.listPromptTemplates(target);
    if (category) {
      templates = templates.filter((t) => t.category === category);
    }
    return c.json({ templates });
  });

  app.get("/api/v1/knowledge/templates/:slug", (c) => {
    const slug = c.req.param("slug");
    const botRef = c.req.query("botId")?.trim();
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef))
      : undefined;
    try {
      const template = ctx.knowledge.getPromptTemplate(slug, target);
      if (!template) {
        return c.json(
          { error: "TEMPLATE_NOT_FOUND", message: `Unknown prompt template: ${slug}` },
          404,
        );
      }
      return c.json({ template });
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/knowledge/templates", async (c) => {
    try {
      const body = PromptTemplateUpsertInputSchema.parse(await c.req.json());
      let target: ReturnType<typeof ctx.services.knowledge.botKnowledgeTarget>;
      if (body.scope === "bot") {
        if (!body.botId?.trim()) {
          return c.json(
            {
              error: "VALIDATION_ERROR",
              message: "botId is required when saving a bot-scoped prompt template.",
            },
            400,
          );
        }
        const bot = ctx.orchestrator.getBotByNameOrId(body.botId.trim());
        if (!bot) {
          return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${body.botId}` }, 404);
        }
        target = ctx.services.knowledge.botKnowledgeTarget(bot);
      }
      const result = await ctx.knowledge.upsertPromptTemplate(body, { target });
      return c.json(result, 201);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/knowledge/templates/:slug", async (c) => {
    const slug = c.req.param("slug");
    const rawScope = c.req.query("scope")?.trim() || "global";
    const parsedScope = PromptTemplateScopeSchema.safeParse(rawScope);
    if (!parsedScope.success) {
      return c.json(
        { error: "VALIDATION_ERROR", message: `Invalid template scope: "${rawScope}"` },
        400,
      );
    }
    const scope = parsedScope.data;
    const botRef = c.req.query("botId")?.trim();
    let target: ReturnType<typeof ctx.services.knowledge.botKnowledgeTarget>;
    if (scope === "bot") {
      if (!botRef) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: "botId is required when deleting a bot-scoped prompt template.",
          },
          400,
        );
      }
      const bot = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      target = ctx.services.knowledge.botKnowledgeTarget(bot);
    }
    try {
      const result = await ctx.knowledge.deletePromptTemplate(slug, { scope, target });
      return c.json({ ok: true, ...result });
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  const listDraftsHandler = (status?: SkillDraft["status"]) => ({
    drafts: ctx.orchestrator
      .listSkillDrafts(status)
      .map((d) => ctx.services.knowledge.enrichDraftWithSourceBot(d)),
  });

  app.get("/api/v1/drafts", (c) => {
    const status = c.req.query("status") as SkillDraft["status"] | undefined;
    return c.json(listDraftsHandler(status));
  });
  app.get("/api/v1/knowledge/drafts", (c) => {
    const status = c.req.query("status") as SkillDraft["status"] | undefined;
    return c.json(listDraftsHandler(status));
  });

  const createDraftFromBody = (raw: Record<string, unknown>) => {
    const kind: SkillDraft["kind"] =
      raw.kind === "invariant" || raw.kind === "bot_blueprint" ? raw.kind : "skill";
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const contentMd = typeof raw.contentMd === "string" ? raw.contentMd : "";
    if (!title || !contentMd.trim()) {
      throw new GuardrailError("VALIDATION_ERROR", "title and contentMd are required");
    }
    assertNoSecrets(title);
    assertNoSecrets(contentMd);
    const sourceSession =
      typeof raw.sourceSession === "string" && raw.sourceSession.trim()
        ? raw.sourceSession.trim()
        : typeof raw.sourceSessionId === "string" && raw.sourceSessionId.trim()
          ? raw.sourceSessionId.trim()
          : "workstream";
    let sourceKind: SkillDraftSourceKind | undefined;
    if (typeof raw.sourceKind === "string" && raw.sourceKind.trim()) {
      const parsedKind = SkillDraftSourceKindSchema.safeParse(raw.sourceKind.trim());
      if (!parsedKind.success) {
        throw new GuardrailError("VALIDATION_ERROR", `Invalid sourceKind: ${raw.sourceKind}`);
      }
      sourceKind = parsedKind.data;
    }
    const anomalyId =
      typeof raw.anomalyId === "string" && raw.anomalyId.trim() ? raw.anomalyId.trim() : null;
    const draft = ctx.orchestrator.createSkillDraft({
      kind,
      sourceSession,
      title,
      contentMd,
      ...(sourceKind ? { sourceKind } : {}),
      ...(anomalyId ? { anomalyId } : {}),
    });
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "draft_proposed",
        payload: { draftId: draft.id, title: draft.title },
        createdAt: Date.now(),
      },
    });
    return ctx.services.knowledge.enrichDraftWithSourceBot(draft);
  };

  for (const draftPath of ["/api/v1/drafts", "/api/v1/knowledge/drafts"] as const) {
    app.post(draftPath, async (c) => {
      try {
        const parsedObj = await parseJsonObjectBody(c);
        if (!parsedObj.ok) return parsedObj.response;
        const draft = createDraftFromBody(parsedObj.value);
        return c.json({ draft }, 201);
      } catch (err) {
        if (err instanceof KnowledgeGuardError || err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });
  }

  app.post("/api/v1/drafts/:id/review", async (c) => {
    const draftId = c.req.param("id");
    const parsedObj = await parseJsonObjectBody(c);
    if (!parsedObj.ok) return parsedObj.response;
    const validated = ReviewDraftBodySchema.safeParse(parsedObj.value);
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
    const res = await ctx.services.knowledge.reviewAndApplySkillDraft({
      draftId,
      approve: validated.data.approve,
      scope: validated.data.scope,
      removeInvariantIds: validated.data.removeInvariantIds,
    });
    if (res.status === "not_found") return c.json(res, 404);
    if (res.status === "validation_failed") return c.json(res, 400);
    return c.json(res);
  });

  // v0.9.0 Wave 2C: On-demand Trajectory Friction Distillation (placed here to keep routes/sessions.ts isolated)
  app.post("/api/v1/sessions/:id/distill-trajectory", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const input = TrajectoryDistillInputSchema.parse(rawBody ?? {});
      const result = getAnomalyService(ctx).distillSessionTrajectory(sessionId, {
        anomalyId: input.anomalyId ?? null,
        maxDrafts: input.maxDrafts,
        dedupThreshold: input.dedupThreshold,
        ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof TrajectoryDistillError && err.code === "FORBIDDEN_L0_DISTILL") {
        return c.json({ error: err.code, message: err.message }, 403);
      }
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError || err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
