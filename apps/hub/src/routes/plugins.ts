import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  PluginActionInvokeRequestSchema,
  PluginApproveRequestSchema,
  PluginKvPutRequestSchema,
  PluginSourceTestRequestSchema,
  PluginStatePatchRequestSchema,
} from "@nous/protocol";
import type { ControlAuthResult, HubContext } from "../context.js";

function mapPluginErrorStatus(err: GuardrailError): 400 | 403 | 404 | 409 | 503 {
  if (err.code === "NODE_OFFLINE") return 503;
  if (
    err.code === "PLUGIN_NOT_FOUND" ||
    err.code === "PLUGIN_SOURCE_NOT_FOUND" ||
    err.code === "PLUGIN_SURFACE_NOT_FOUND" ||
    err.code === "PLUGIN_ACTION_NOT_FOUND" ||
    err.code === "PLUGIN_APPROVAL_NOT_FOUND" ||
    err.code === "APPROVAL_NOT_FOUND"
  ) {
    return 404;
  }
  if (
    err.code === "PLUGIN_PERMISSIONS_HASH_MISMATCH" ||
    err.code === "PLUGIN_APPROVAL_ALREADY_USED" ||
    err.code === "PLUGIN_APPROVAL_EXPIRED" ||
    err.code === "APPROVAL_ALREADY_RESOLVED"
  ) {
    return 409;
  }
  if (
    err.code === "PLUGIN_NOT_APPROVED" ||
    err.code === "PLUGIN_DISABLED" ||
    err.code === "PLUGIN_PERMISSION_DENIED" ||
    err.code === "PLUGIN_APPROVAL_MISMATCH" ||
    err.code === "PLUGIN_APPROVAL_REJECTED" ||
    err.code === "SSRF_URL_BLOCKED" ||
    err.code === "INVALID_TOKEN_FILE_PATH"
  ) {
    return 403;
  }
  return 400;
}

/**
 * Generic Plugin System REST API routes:
 * - `GET /api/v1/plugins`
 * - `POST /api/v1/plugins/reload`
 * - `POST /api/v1/plugins/:id/approve`
 * - `PATCH /api/v1/plugins/:id/state`
 * - `GET /api/v1/plugins/:id/sources/:sourceId`
 * - `POST /api/v1/plugins/:id/sources/:sourceId/test`
 * - `POST /api/v1/plugins/:id/actions/:actionId`
 * - `GET /api/v1/plugins/:id/surfaces/:surfaceId/bundle`
 * - `GET/PUT/DELETE /api/v1/plugins/:id/kv/:key`
 */
export function registerPluginRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/plugins", (c) => {
    return c.json(ctx.services.plugins.listPlugins());
  });

  app.post("/api/v1/plugins/reload", (c) => {
    return c.json(ctx.services.plugins.reload({ broadcast: true }));
  });

  app.post("/api/v1/plugins/:id/approve", async (c) => {
    try {
      const id = c.req.param("id");
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const body = PluginApproveRequestSchema.parse(raw ?? {});
      const plugin = ctx.services.plugins.approvePlugin(id, body);
      return c.json({ ok: true, plugin });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/plugins/:id/state", async (c) => {
    try {
      const id = c.req.param("id");
      const raw = (await c.req.json()) as unknown;
      const body = PluginStatePatchRequestSchema.parse(raw);
      const plugin = ctx.services.plugins.updatePluginState(id, body);
      return c.json({ ok: true, plugin });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/plugins/:id/sources/:sourceId", async (c) => {
    try {
      const id = c.req.param("id");
      const sourceId = c.req.param("sourceId");
      const rawRefresh = c.req.query("refresh");
      const refresh = rawRefresh === "1" || rawRefresh === "true";
      const scopeKey = c.req.query("scopeKey") ?? "";
      const snapshot = await ctx.services.plugins.getSnapshot(id, sourceId, {
        refresh,
        scopeKey,
      });
      return c.json(snapshot);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      throw err;
    }
  });

  app.post("/api/v1/plugins/:id/sources/:sourceId/test", async (c) => {
    try {
      const id = c.req.param("id");
      const sourceId = c.req.param("sourceId");
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const body = PluginSourceTestRequestSchema.parse(raw ?? {});
      const controlAuth = c.get("controlAuth" as never) as ControlAuthResult | undefined;
      const isAdmin = Boolean(
        controlAuth &&
          (controlAuth.kind === "admin" || controlAuth.scopes.includes("admin")),
      );
      const result = await ctx.services.plugins.testSource(id, sourceId, {
        scopeKey: body.scopeKey,
        allowUnapprovedByAdmin: isAdmin,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/plugins/:id/actions/:actionId", async (c) => {
    try {
      const id = c.req.param("id");
      const actionId = c.req.param("actionId");
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const body = PluginActionInvokeRequestSchema.parse(raw ?? {});
      const result = await ctx.services.plugins.invokeAction(id, actionId, body);
      return c.json(result, result.status === "pending_approval" ? 202 : 200);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/plugins/:id/surfaces/:surfaceId/bundle", (c) => {
    try {
      const id = c.req.param("id");
      const surfaceId = c.req.param("surfaceId");
      const bundle = ctx.services.plugins.getSurfaceBundle(id, surfaceId);
      c.header("Cache-Control", "no-store");
      return c.json(bundle);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      throw err;
    }
  });

  app.get("/api/v1/plugins/:id/kv/:key", (c) => {
    try {
      const id = c.req.param("id");
      const key = c.req.param("key");
      return c.json(ctx.services.plugins.getKv(id, key));
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      throw err;
    }
  });

  app.put("/api/v1/plugins/:id/kv/:key", async (c) => {
    try {
      const id = c.req.param("id");
      const key = c.req.param("key");
      const raw = (await c.req.json()) as unknown;
      const body = PluginKvPutRequestSchema.parse(raw);
      return c.json(ctx.services.plugins.setKv(id, key, body.value));
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/plugins/:id/kv/:key", (c) => {
    try {
      const id = c.req.param("id");
      const key = c.req.param("key");
      return c.json(ctx.services.plugins.deleteKv(id, key));
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, mapPluginErrorStatus(err));
      }
      throw err;
    }
  });
}
