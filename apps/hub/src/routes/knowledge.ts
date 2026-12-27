import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { assertNoSecrets, KnowledgeGuardError, TrajectoryDistillError } from "@nous/knowledge";
import {
  DraftApprovalScopeSchema,
  KnowledgeFileWriteInputSchema,
  SkillDraftSourceKindSchema,
  TrajectoryDistillInputSchema,
  type DraftApprovalScope,
  type SkillDraft,
  type SkillDraftSourceKind,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { getAnomalyService } from "../services/anomaly-service.js";

function handleKnowledgeError(err: unknown) {
  if (err instanceof KnowledgeGuardError) {
    const status = err.code === "KNOWLEDGE_FILE_NOT_FOUND" ? 404 : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof Error && err.name === "ZodError") {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

export function registerKnowledgeRoutes(app: Hono, ctx: HubContext): void {
  // Knowledge & Skill Drafts API
  app.get("/api/v1/knowledge/context", (c) => {
    const botRef = c.req.query("botId");
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef))
      : undefined;
    return c.json(ctx.knowledge.compileTurnContext(target));
  });

  app.get("/api/v1/knowledge/diagnostics", (c) => {
    const botRef = c.req.query("botId")?.trim();
    const target = botRef
      ? ctx.services.knowledge.botKnowledgeTarget(ctx.orchestrator.getBotByNameOrId(botRef))
      : undefined;
    const rawStale = c.req.query("staleDays")?.trim();
    let staleDays: number | undefined;
    if (rawStale) {
      const parsed = Number(rawStale);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "staleDays must be a positive integer" },
          400,
        );
      }
      staleDays = Math.trunc(parsed);
    }
    return c.json(ctx.knowledge.diagnoseKnowledge(target, { staleDays }));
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
      return c.json(res);
    } catch (err) {
      const mapped = handleKnowledgeError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/knowledge/revert", async (c) => {
    try {
      const body = (await c.req.json()) as { commitOid?: string };
      const commitOid = await ctx.knowledge.revertCommit(String(body.commitOid ?? ""));
      return c.json({ ok: true, commitOid });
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
        const raw = (await c.req.json()) as Record<string, unknown>;
        const draft = createDraftFromBody(raw);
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
    let body: {
      approve: boolean;
      scope?: unknown;
      removeInvariantIds?: string[];
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch (err) {
      if (err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
    let scope: DraftApprovalScope | undefined;
    if (body.scope !== undefined) {
      const parsedScope = DraftApprovalScopeSchema.safeParse(body.scope);
      if (!parsedScope.success) {
        return c.json({ error: "VALIDATION_ERROR", message: parsedScope.error.message }, 400);
      }
      scope = parsedScope.data;
    }
    const res = await ctx.services.knowledge.reviewAndApplySkillDraft({
      draftId,
      approve: Boolean(body.approve),
      scope,
      removeInvariantIds: body.removeInvariantIds,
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
