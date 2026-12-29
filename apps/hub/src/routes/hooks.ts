import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  HookDryRunRequestSchema,
  HookEventNameSchema,
  HookKindSchema,
  HookRunOutcomeSchema,
  HubHookDefinitionSchema,
  HubHookUpdateInputSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function normalizeHookDecisionAlias(raw: Record<string, unknown>): Record<string, unknown> {
  const next = { ...raw };
  const candidateDecision = next.decision ?? next.action;
  if (candidateDecision === "require_l2") {
    next.decision = "escalate_l2";
  } else if (next.decision === undefined && typeof next.action === "string") {
    if (next.action === "allow" || next.action === "deny" || next.action === "escalate_l2") {
      next.decision = next.action;
    }
  }
  if (
    next.recipeConfig === undefined &&
    next.config &&
    typeof next.config === "object" &&
    !Array.isArray(next.config)
  ) {
    next.recipeConfig = next.config;
  }
  return next;
}

/**
 * Hub Lifecycle Hooks management, dry-run evaluation, and audit routes:
 * - `GET /api/v1/hooks` (list registered hooks + summary stats)
 * - `GET /api/v1/hooks/runs` (query `hub_hook_runs` audit log)
 * - `POST /api/v1/hooks/dry-run` (read-only dry-run evaluation with zero side effects)
 * - `POST /api/v1/hooks` (register runtime declarative/webhook hook)
 * - `PATCH /api/v1/hooks/:id` (update runtime hook definition/enabled flag)
 * - `DELETE /api/v1/hooks/:id` (remove runtime hook)
 */
export function registerHookRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/hooks", (c) => {
    return c.json({
      hooks: ctx.hooks.listHooks(),
      summary: ctx.hooks.getSummary(),
    });
  });

  // Register static `/runs` and `/dry-run` BEFORE parameterized `/:id`!
  app.get("/api/v1/hooks/runs", (c) => {
    try {
      const rawEvent = c.req.query("event")?.trim() || c.req.query("eventName")?.trim();
      const rawKind = c.req.query("kind")?.trim() || c.req.query("hookKind")?.trim();
      const rawOutcome = c.req.query("outcome")?.trim();
      const hookId = c.req.query("hookId")?.trim() || undefined;
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const toolName = c.req.query("toolName")?.trim() || undefined;
      const rawLimit = c.req.query("limit");
      const rawOffset = c.req.query("offset");

      const eventName = rawEvent ? HookEventNameSchema.parse(rawEvent) : undefined;
      const hookKind = rawKind ? HookKindSchema.parse(rawKind) : undefined;
      const outcome = rawOutcome ? HookRunOutcomeSchema.parse(rawOutcome) : undefined;
      const limit =
        rawLimit !== undefined && rawLimit !== ""
          ? Math.min(500, Math.max(1, Math.trunc(Number(rawLimit))))
          : 50;
      const offset =
        rawOffset !== undefined && rawOffset !== ""
          ? Math.max(0, Math.trunc(Number(rawOffset)))
          : 0;

      if (!Number.isFinite(limit) || !Number.isFinite(offset)) {
        return c.json({ error: "VALIDATION_ERROR", message: "limit and offset must be integers" }, 400);
      }

      const result = ctx.orchestrator.listHookRuns({
        eventName,
        hookId,
        hookKind,
        sessionId,
        botId,
        toolName,
        outcome,
        limit,
        offset,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/hooks/dry-run", async (c) => {
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      const normalized: Record<string, unknown> = {
        ...raw,
        ...(raw.event === undefined && raw.eventName !== undefined ? { event: raw.eventName } : {}),
      };
      if (normalized.hook && typeof normalized.hook === "object" && !Array.isArray(normalized.hook)) {
        const candidateHook = normalized.hook as Record<string, unknown>;
        if (candidateHook.handlerType === "local") {
          return c.json(
            {
              error: "INVALID_HOOK_HANDLER_TYPE",
              message:
                'Dry-run candidate hook only supports "declarative", "webhook", or "run_recipe" handlerType',
            },
            400,
          );
        }
        normalized.hook = normalizeHookDecisionAlias(candidateHook);
      }
      const parsed = HookDryRunRequestSchema.parse(normalized);
      const result = ctx.hooks.dryRun(parsed);
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "HOOK_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/hooks", async (c) => {
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      if (raw?.handlerType === "local") {
        return c.json(
          {
            error: "INVALID_HOOK_HANDLER_TYPE",
            message: 'HTTP API only supports "declarative", "webhook", or "run_recipe" hooks',
          },
          400,
        );
      }
      const parsed = HubHookDefinitionSchema.parse(normalizeHookDecisionAlias(raw));
      const created = ctx.hooks.registerHook(parsed);
      return c.json({ hook: created }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "HOOK_ALREADY_EXISTS" ? 409 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/hooks/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const patch = HubHookUpdateInputSchema.parse(normalizeHookDecisionAlias(raw));
      const updated = ctx.hooks.updateHook(id, patch);
      if (!updated) {
        return c.json({ error: "HOOK_NOT_FOUND", message: `Unknown hook: ${id}` }, 404);
      }
      return c.json({ hook: updated });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/hooks/:id", (c) => {
    const id = c.req.param("id");
    const removed = ctx.hooks.removeHook(id);
    if (!removed) {
      return c.json({ error: "HOOK_NOT_FOUND", message: `Unknown hook: ${id}` }, 404);
    }
    return c.json({ ok: true, id });
  });
}
