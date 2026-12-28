import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { WorktreeLiveDiffModeSchema } from "@nous/protocol";
import type { HubContext } from "../context.js";

function mapRaceErrorStatus(err: GuardrailError): 400 | 404 | 409 | 503 {
  if (err.code === "IDEMPOTENCY_CONFLICT") return 409;
  if (
    err.code === "RACE_NOT_FOUND" ||
    err.code === "RACE_LANE_NOT_FOUND" ||
    err.code === "SESSION_NOT_FOUND"
  ) {
    return 404;
  }
  if (err.code === "NODE_OFFLINE") return 503;
  return 400;
}

export function registerRaceRoutes(app: Hono, ctx: HubContext): void {
  // Canonical Race creation endpoint (shares unified engine with POST /api/v1/sessions/broadcast)
  app.post("/api/v1/races", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }
    try {
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const result = await ctx.services.race.createRace(rawBody, {
        callerId: c.req.header("x-caller-id")?.trim() || "http",
        idempotencyKey: c.req.header("idempotency-key")?.trim() || undefined,
        reqBaseUrl,
        source: "race",
      });
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/races", (c) => {
    const parentSessionId = c.req.query("parentSessionId")?.trim() || undefined;
    const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
    const statusRaw = c.req.query("status")?.trim();
    const status =
      statusRaw === "running" ||
      statusRaw === "completed" ||
      statusRaw === "decided" ||
      statusRaw === "archived" ||
      statusRaw === "all"
        ? statusRaw
        : undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const races = ctx.services.race.listRaces({
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(workstreamId ? { workstreamId } : {}),
      ...(status ? { status } : {}),
      ...(limit && Number.isFinite(limit) ? { limit } : {}),
    });
    return c.json({ races });
  });

  app.get("/api/v1/races/:id", (c) => {
    const id = c.req.param("id");
    const race = ctx.services.race.getRace(id);
    if (!race) {
      return c.json({ error: "RACE_NOT_FOUND", message: `Unknown race: ${id}` }, 404);
    }
    return c.json({ race });
  });

  app.post("/api/v1/races/:id/followup", async (c) => {
    const id = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }
    try {
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const result = await ctx.services.race.followupRace(id, rawBody, {
        callerId: c.req.header("x-caller-id")?.trim() || "http",
        reqBaseUrl,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/races/:id/lanes/:laneId/eliminate", async (c) => {
    const id = c.req.param("id");
    const laneId = c.req.param("laneId");
    let rawBody: unknown = {};
    try {
      const text = await c.req.text();
      if (text.trim()) rawBody = JSON.parse(text);
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }
    try {
      const result = await ctx.services.race.eliminateLane(id, laneId, rawBody);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/races/:id/reveal", (c) => {
    const id = c.req.param("id");
    try {
      const race = ctx.services.race.revealBlindMode(id);
      return c.json({ ok: true, race }, 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      throw err;
    }
  });

  app.get("/api/v1/races/:id/diffs", async (c) => {
    const id = c.req.param("id");
    try {
      const baseRef = c.req.query("baseRef")?.trim() || c.req.query("base")?.trim() || undefined;
      const modeRaw = c.req.query("mode")?.trim();
      const mode = modeRaw ? WorktreeLiveDiffModeSchema.parse(modeRaw) : undefined;
      const result = await ctx.services.race.getRaceDiffs(id, { baseRef, mode });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/races/:id/winner", async (c) => {
    const id = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }
    try {
      const result = await ctx.services.race.selectWinner(id, rawBody);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  // Fork-to-Race from any historical turn of an existing session
  app.post("/api/v1/sessions/:id/fork-race", async (c) => {
    const sessionId = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }
    try {
      const result = await ctx.services.race.forkRace(sessionId, rawBody, {
        callerId: c.req.header("x-caller-id")?.trim() || "http",
      });
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapRaceErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
