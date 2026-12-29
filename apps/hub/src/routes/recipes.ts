import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { KnowledgeGuardError } from "@nous/knowledge";
import {
  WorkflowRecipeApproveGateRequestSchema,
  WorkflowRecipeCancelRequestSchema,
  WorkflowRecipeRunRequestSchema,
  WorkflowRecipeSchema,
  WorkflowRunStatusSchema,
  type WorkflowRunStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Workflow Recipes & Runs REST API routes:
 * - `GET /api/v1/recipes`
 * - `GET /api/v1/recipes/:slug`
 * - `PUT /api/v1/recipes/:slug`
 * - `DELETE /api/v1/recipes/:slug`
 * - `POST /api/v1/recipes/:slug/run`
 * - `GET /api/v1/recipe-runs`
 * - `GET /api/v1/recipe-runs/:runId`
 * - `POST /api/v1/recipe-runs/:runId/approve-gate`
 * - `POST /api/v1/recipe-runs/:runId/cancel`
 */
export function registerRecipeRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/recipes", (c) => {
    return c.json({ recipes: ctx.knowledge.listRecipes() });
  });

  app.get("/api/v1/recipes/:slug", (c) => {
    try {
      const slug = c.req.param("slug");
      const recipe = ctx.knowledge.getRecipe(slug);
      if (!recipe) {
        return c.json({ error: "RECIPE_NOT_FOUND", message: `Unknown workflow recipe: ${slug}` }, 404);
      }
      return c.json({ recipe });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.put("/api/v1/recipes/:slug", async (c) => {
    try {
      const slug = c.req.param("slug").trim();
      const raw = (await c.req.json()) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return c.json({ error: "VALIDATION_ERROR", message: "Request body must be a JSON object" }, 400);
      }
      const commitMessage =
        typeof raw.commitMessage === "string" ? raw.commitMessage : undefined;
      const candidate = {
        ...raw,
        slug: typeof raw.slug === "string" && raw.slug.trim() ? raw.slug.trim() : slug,
      };
      if (candidate.slug !== slug) {
        return c.json(
          {
            error: "RECIPE_SLUG_MISMATCH",
            message: `Body slug "${candidate.slug}" does not match URL slug "${slug}"`,
          },
          400,
        );
      }
      const validated = WorkflowRecipeSchema.parse(candidate);
      const saved = await ctx.knowledge.saveRecipe(validated, {
        ...(commitMessage ? { commitMessage } : {}),
      });
      return c.json(saved);
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/recipes/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
      const res = await ctx.knowledge.deleteRecipe(slug);
      return c.json({ ok: true, ...res });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        const status = err.code === "RECIPE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/recipes/:slug/run", async (c) => {
    try {
      const slug = c.req.param("slug");
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const parsed = WorkflowRecipeRunRequestSchema.parse(raw ?? {});
      const run = await ctx.services.recipeRunner.startRecipeRun({
        slug,
        inputs: parsed.inputs,
        workstreamId: parsed.workstreamId,
        title: parsed.title,
        origin: parsed.origin ?? "manual",
        ...(parsed.sharedWorktreeId ? { sharedWorktreeId: parsed.sharedWorktreeId } : {}),
        ...(parsed.sharedWorktreePath ? { sharedWorktreePath: parsed.sharedWorktreePath } : {}),
        ...(parsed.parentSessionId ? { parentSessionId: parsed.parentSessionId } : {}),
        ...(parsed.wakeParentOnComplete !== undefined
          ? { wakeParentOnComplete: parsed.wakeParentOnComplete }
          : {}),
      });
      return c.json({ run }, 201);
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof GuardrailError) {
        const status =
          err.code === "RECIPE_NOT_FOUND" || err.code === "WORKSTREAM_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/recipe-runs", (c) => {
    try {
      const recipeSlug = c.req.query("recipe")?.trim() || c.req.query("recipeSlug")?.trim() || undefined;
      const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
      const rawStatus = c.req.query("status")?.trim();
      const rawLimit = c.req.query("limit");

      let status: WorkflowRunStatus | "all" | undefined;
      if (rawStatus) {
        status = rawStatus === "all" ? "all" : WorkflowRunStatusSchema.parse(rawStatus);
      }
      const limit =
        rawLimit !== undefined && rawLimit !== ""
          ? Math.min(200, Math.max(1, Math.trunc(Number(rawLimit))))
          : 50;
      if (!Number.isFinite(limit)) {
        return c.json({ error: "VALIDATION_ERROR", message: "limit must be an integer" }, 400);
      }

      const runs = ctx.orchestrator.listWorkflowRuns({
        recipeSlug,
        workstreamId,
        status,
        limit,
      });
      return c.json({ runs });
    } catch (err) {
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/recipe-runs/:runId", (c) => {
    const runId = c.req.param("runId");
    const run = ctx.orchestrator.getWorkflowRun(runId);
    if (!run) {
      return c.json({ error: "WORKFLOW_RUN_NOT_FOUND", message: `Unknown workflow run: ${runId}` }, 404);
    }
    return c.json({ run });
  });

  app.post("/api/v1/recipe-runs/:runId/approve-gate", async (c) => {
    try {
      const runId = c.req.param("runId");
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const parsed = WorkflowRecipeApproveGateRequestSchema.parse(raw ?? {});
      const run = await ctx.services.recipeRunner.approveGate(runId, parsed);
      return c.json({ run });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "WORKFLOW_RUN_NOT_FOUND"
            ? 404
            : err.code === "NO_WAITING_GATE" || err.code === "INVALID_WORKFLOW_RUN_STATE"
              ? 409
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/recipe-runs/:runId/cancel", async (c) => {
    try {
      const runId = c.req.param("runId");
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const parsed = WorkflowRecipeCancelRequestSchema.parse(raw ?? {});
      const run = await ctx.services.recipeRunner.cancelRun(runId, parsed);
      return c.json({ run });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "WORKFLOW_RUN_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
