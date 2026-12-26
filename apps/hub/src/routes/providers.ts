import type { Hono } from "hono";
import type { CircuitResetFilter } from "@nous/core-engine";
import type { HubContext } from "../context.js";

/**
 * Registers provider health & circuit breaker control-plane routes:
 * - `GET /api/v1/providers/health`
 * - `POST /api/v1/providers/health/reset`
 */
export function registerProviderRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/providers/health", (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const provider = c.req.query("provider")?.trim() || undefined;
    const model = c.req.query("model")?.trim() || undefined;
    const filter: CircuitResetFilter = {
      ...(nodeId ? { nodeId } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    };
    return c.json(ctx.services.failover.getProviderHealth(filter));
  });

  app.post("/api/v1/providers/health/reset", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      const raw = await c.req.text();
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      }
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }

    const nodeId = typeof body.nodeId === "string" && body.nodeId.trim() ? body.nodeId.trim() : undefined;
    const provider =
      typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : undefined;
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;

    const filter: CircuitResetFilter = {
      ...(nodeId ? { nodeId } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    };
    return c.json(ctx.services.failover.resetProviderCircuit(filter));
  });
}
