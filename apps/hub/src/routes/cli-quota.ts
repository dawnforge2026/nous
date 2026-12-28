import type { Hono } from "hono";
import { redactSecrets } from "@nous/knowledge";
import {
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  ProviderQuotaPolicyPatchSchema,
  ProviderQuotaRefreshRequestSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { CliQuotaHttpError } from "../services/cli-quota-service.js";

/**
 * Registers Multi-Node Agent CLI Version Audit, Owner-Only Safe CLI Update,
 * and Account-Safe Provider Plan Quota Monitor REST APIs:
 * - `GET  /api/v1/fleet/cli-versions` (`?refresh=1&nodeId=...`)
 * - `POST /api/v1/nodes/:nodeId/cli-versions/check`
 * - `POST /api/v1/nodes/:nodeId/cli-versions/update` (owner control plane ONLY — never registered in MCP)
 * - `GET  /api/v1/providers/quota` (`?nodeId=...&provider=...`)
 * - `POST /api/v1/providers/quota/refresh`
 * - `GET  /api/v1/settings/provider-quota`
 * - `PATCH /api/v1/settings/provider-quota`
 */
export function registerCliQuotaRoutes(app: Hono, ctx: HubContext): void {
  const parseOptionalJsonBody = async (req: { text: () => Promise<string> }) => {
    const raw = await req.text();
    if (!raw.trim()) return {};
    return JSON.parse(raw) as unknown;
  };

  app.get("/api/v1/fleet/cli-versions", async (c) => {
    const refreshRaw = c.req.query("refresh")?.trim().toLowerCase();
    const refresh = refreshRaw === "1" || refreshRaw === "true";
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const res = await ctx.services.cliQuota.getFleetCliVersions({ refresh, nodeId });
    return c.json(res);
  });

  app.post("/api/v1/nodes/:nodeId/cli-versions/check", async (c) => {
    const nodeId = c.req.param("nodeId");
    let rawBody: unknown = {};
    try {
      rawBody = await parseOptionalJsonBody(c.req);
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }
    const parsed = NodeCliVersionsParamsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
        },
        400,
      );
    }
    try {
      const report = await ctx.services.cliQuota.checkNodeCliVersions(nodeId, {
        force: parsed.data.force,
      });
      return c.json(report);
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });

  // Owner-only control plane REST API (NEVER registered in ControlledToolGateway / MCP!)
  app.post("/api/v1/nodes/:nodeId/cli-versions/update", async (c) => {
    const nodeId = c.req.param("nodeId");
    let rawBody: unknown = {};
    try {
      rawBody = await parseOptionalJsonBody(c.req);
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }
    const parsed = NodeCliUpdateParamsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
        },
        400,
      );
    }
    try {
      const result = await ctx.services.cliQuota.updateNodeCli(nodeId, parsed.data);
      return c.json(result, result.ok ? 200 : 422);
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });

  app.get("/api/v1/providers/quota", async (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const provider = c.req.query("provider")?.trim() || undefined;
    const res = await ctx.services.cliQuota.getProviderQuota({ nodeId, provider });
    return c.json(res);
  });

  app.post("/api/v1/providers/quota/refresh", async (c) => {
    let rawBody: unknown = {};
    try {
      rawBody = await parseOptionalJsonBody(c.req);
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }
    const parsed = ProviderQuotaRefreshRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
        },
        400,
      );
    }
    try {
      const res = await ctx.services.cliQuota.refreshProviderQuota(parsed.data);
      return c.json(res);
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });

  app.get("/api/v1/settings/provider-quota", (c) => {
    return c.json({ policy: ctx.services.cliQuota.getPolicy() });
  });

  app.patch("/api/v1/settings/provider-quota", async (c) => {
    let rawBody: unknown = {};
    try {
      rawBody = await parseOptionalJsonBody(c.req);
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }
    const parsed = ProviderQuotaPolicyPatchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
        },
        400,
      );
    }
    const policy = ctx.services.cliQuota.updatePolicy(parsed.data);
    return c.json({ ok: true, policy });
  });
}
