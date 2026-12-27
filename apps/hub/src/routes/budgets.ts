import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  CostBudgetCreateInputSchema,
  CostBudgetScopeTypeSchema,
  CostBudgetUpdateInputSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function mapBudgetError(err: unknown) {
  if (err instanceof GuardrailError) {
    const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

export function registerBudgetRoutes(app: Hono, ctx: HubContext): void {
  // MUST register /status BEFORE /:id
  app.get("/api/v1/budgets/status", (c) => {
    return c.json(ctx.orchestrator.getCostBudgetsStatus());
  });

  app.get("/api/v1/budgets", (c) => {
    try {
      const rawScopeType = c.req.query("scopeType")?.trim();
      const scopeType = rawScopeType ? CostBudgetScopeTypeSchema.parse(rawScopeType) : undefined;
      const scopeId = c.req.query("scopeId")?.trim() || undefined;
      const enabledOnly = c.req.query("enabledOnly") === "true" || c.req.query("enabledOnly") === "1";
      const budgets = ctx.orchestrator.listCostBudgets({
        ...(scopeType ? { scopeType } : {}),
        ...(scopeId ? { scopeId } : {}),
        ...(enabledOnly ? { enabledOnly: true } : {}),
      });
      return c.json({ budgets });
    } catch (err) {
      const mapped = mapBudgetError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/budgets", async (c) => {
    try {
      const raw = await c.req.json();
      const input = CostBudgetCreateInputSchema.parse(raw);
      const budget = ctx.orchestrator.createCostBudget(input);
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "budgets_updated",
          payload: { action: "created", budgetId: budget.id },
          createdAt: Date.now(),
        },
      });
      return c.json({ budget }, 201);
    } catch (err) {
      const mapped = mapBudgetError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.patch("/api/v1/budgets/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const raw = await c.req.json();
      const patch = CostBudgetUpdateInputSchema.parse(raw);
      const budget = ctx.orchestrator.updateCostBudget(id, patch);
      if (!budget) {
        return c.json({ error: "BUDGET_NOT_FOUND", message: `Unknown budget: ${id}` }, 404);
      }
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "budgets_updated",
          payload: { action: "updated", budgetId: budget.id },
          createdAt: Date.now(),
        },
      });
      return c.json({ budget });
    } catch (err) {
      const mapped = mapBudgetError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/budgets/:id", (c) => {
    const id = c.req.param("id");
    const deleted = ctx.orchestrator.deleteCostBudget(id);
    if (!deleted) {
      return c.json({ error: "BUDGET_NOT_FOUND", message: `Unknown budget: ${id}` }, 404);
    }
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "budgets_updated",
        payload: { action: "deleted", budgetId: id },
        createdAt: Date.now(),
      },
    });
    return c.json({ deleted: true });
  });
}
