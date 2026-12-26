import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  HookEventNameSchema,
  HookKindSchema,
  HookRunOutcomeSchema,
  HubHookDefinitionSchema,
  HubHookUpdateInputSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Hub Lifecycle Hooks management and audit routes:
 * - `GET /api/v1/hooks` (list registered hooks + summary stats)
 * - `GET /api/v1/hooks/runs` (query `hub_hook_runs` audit log)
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

  // Register static `/runs` BEFORE parameterized `/:id`!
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

  app.post("/api/v1/hooks", async (c) => {
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      if (raw?.handlerType === "local") {
        return c.json(
          {
            error: "INVALID_HOOK_HANDLER_TYPE",
            message: 'HTTP API only supports "declarative" or "webhook" hooks',
          },
          400,
        );
      }
      const parsed = HubHookDefinitionSchema.parse(raw);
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
      const patch = HubHookUpdateInputSchema.parse(raw);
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
