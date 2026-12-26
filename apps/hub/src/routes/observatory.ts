import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  AgentAnomalyKindSchema,
  AgentAnomalyScanInputSchema,
  AgentAnomalySeveritySchema,
  AgentAnomalyStatusSchema,
  AgentAnomalyStatusUpdateInputSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { getAnomalyService } from "../services/anomaly-service.js";
import { parseObservatoryQuery } from "../utils/http-helpers.js";

export function registerObservatoryRoutes(app: Hono, ctx: HubContext): void {
  // ---------- Phase 3 & v0.7.2: Native Observatory & Full-Tree Task Traces ----------

  app.get("/api/v1/traces/:rootSessionId", (c) => {
    try {
      const rootSessionId = c.req.param("rootSessionId");
      return c.json(
        ctx.services.turnLifecycle.redactTaskTraceContinuityBriefs(
          ctx.orchestrator.getTaskTrace(rootSessionId),
        ),
      );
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

  app.get("/api/v1/observatory", (c) => {
    try {
      const { range, rangeHours } = parseObservatoryQuery(
        c.req.query("range"),
        c.req.query("rangeHours"),
      );
      const rawBotId = c.req.query("botId")?.trim() || undefined;
      const botId = rawBotId
        ? (ctx.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
        : undefined;
      return c.json(
        ctx.orchestrator.getObservatoryOverview({
          ...(range ? { range } : {}),
          ...(rangeHours !== undefined ? { rangeHours } : {}),
          ...(botId ? { botId } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/observatory/compact", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { olderThanDays?: number };
    const days = typeof body.olderThanDays === "number" ? body.olderThanDays : 30;
    const compacted = ctx.orchestrator.compactColdToolResults(days * 24 * 60 * 60 * 1000);
    return c.json({ compacted, olderThanDays: days });
  });

  // ---------- v0.9.0 Wave 2C: Native AgentOps Anomaly Engine ----------

  app.get("/api/v1/observatory/anomalies", (c) => {
    try {
      const rawStatus = c.req.query("status")?.trim();
      let status: "open" | "acknowledged" | "resolved" | "dismissed" | "all" | undefined;
      if (rawStatus && rawStatus !== "all") {
        status = AgentAnomalyStatusSchema.parse(rawStatus);
      } else if (rawStatus === "all") {
        status = "all";
      }

      const rawSeverity = c.req.query("severity")?.trim();
      const severity = rawSeverity ? AgentAnomalySeveritySchema.parse(rawSeverity) : undefined;

      const rawKind = c.req.query("kind")?.trim();
      const kind = rawKind ? AgentAnomalyKindSchema.parse(rawKind) : undefined;

      const botId = c.req.query("botId")?.trim() || undefined;
      const sessionId = c.req.query("sessionId")?.trim() || undefined;

      const rawWindow = c.req.query("windowHours")?.trim();
      let windowHours: number | undefined;
      if (rawWindow) {
        const parsed = Number(rawWindow);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return c.json(
            { error: "VALIDATION_ERROR", message: "windowHours must be a positive number" },
            400,
          );
        }
        windowHours = parsed;
      }

      const rawLimit = c.req.query("limit")?.trim();
      let limit: number | undefined;
      if (rawLimit) {
        const parsed = Number(rawLimit);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: "limit must be a positive integer" },
            400,
          );
        }
        limit = Math.trunc(parsed);
      }

      return c.json(
        getAnomalyService(ctx).listAnomalies({
          ...(status ? { status } : {}),
          ...(severity ? { severity } : {}),
          ...(kind ? { kind } : {}),
          ...(botId ? { botId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(windowHours !== undefined ? { windowHours } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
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

  app.post("/api/v1/observatory/anomalies/scan", async (c) => {
    try {
      const rawBody = await c.req.json().catch(() => ({}));
      const input = AgentAnomalyScanInputSchema.parse(rawBody ?? {});
      const result = getAnomalyService(ctx).scanAnomalies(input);
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/observatory/anomalies/:id/status", async (c) => {
    try {
      const id = c.req.param("id");
      const rawBody = await c.req.json();
      const input = AgentAnomalyStatusUpdateInputSchema.parse(rawBody);
      const updated = getAnomalyService(ctx).updateStatus(id, input.status);
      if (!updated) {
        return c.json(
          { error: "ANOMALY_NOT_FOUND", message: `Unknown anomaly: ${id}` },
          404,
        );
      }
      return c.json({ ok: true, anomaly: updated });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
