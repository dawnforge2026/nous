import type { Context, Hono } from "hono";
import { redactSecrets } from "@nous/knowledge";
import {
  CustomQuotaProviderUpsertSchema,
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  ProviderQuotaPolicyPatchSchema,
  ProviderQuotaRefreshRequestSchema,
} from "@nous/protocol";
import type { ControlAuthResult, HubContext } from "../context.js";
import { CliQuotaHttpError } from "../services/cli-quota-service.js";
import {
  INTERNAL_RELAY_DEVICE_HEADER,
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "../services/relay-tunnel.js";

/**
 * Registers Multi-Node Agent CLI Version Audit, Owner-Only Safe CLI Update,
 * Account-Safe Provider Plan Quota Monitor, and Generic Custom Quota Provider REST APIs:
 * - `GET    /api/v1/fleet/cli-versions` (`?refresh=1&nodeId=...`)
 * - `POST   /api/v1/nodes/:nodeId/cli-versions/check`
 * - `POST   /api/v1/nodes/:nodeId/cli-versions/update` (owner control plane ONLY — never registered in MCP)
 * - `GET    /api/v1/providers/quota` (`?nodeId=...&provider=...`)
 * - `POST   /api/v1/providers/quota/refresh`
 * - `GET    /api/v1/settings/provider-quota`
 * - `PATCH  /api/v1/settings/provider-quota`
 * - `GET    /api/v1/cli-quota/custom-providers`
 * - `PUT    /api/v1/cli-quota/custom-providers` (and `PUT /api/v1/cli-quota/custom-providers/:id`)
 * - `DELETE /api/v1/cli-quota/custom-providers/:id`
 * - `POST   /api/v1/cli-quota/custom-providers/:id/test`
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
    const forceRaw = c.req.query("force")?.trim().toLowerCase();
    const force = forceRaw === "1" || forceRaw === "true";
    const res = await ctx.services.cliQuota.getProviderQuota({ nodeId, provider, force });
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

  const ensureAdminScope = (c: Context): Response | null => {
    const existing = c.get("controlAuth" as never) as ControlAuthResult | undefined;
    const auth =
      existing ??
      ctx.resolveControlAuth({
        authorization: c.req.header("authorization"),
        cookie: c.req.header("cookie"),
        internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
        internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
        internalRelayDeviceId: c.req.header(INTERNAL_RELAY_DEVICE_HEADER),
      });
    if (!auth.authorized || (auth.kind !== "admin" && !auth.scopes.includes("admin"))) {
      return c.json(
        {
          error: "FORBIDDEN_SCOPE",
          message: `Admin scope is required for ${c.req.method.toUpperCase()} ${c.req.path}`,
        },
        403,
      );
    }
    return null;
  };

  // Generic Custom Quota Providers CRUD & Live Probe Test (redacted views only — zero plaintext secret exposure)
  app.get("/api/v1/cli-quota/custom-providers", (c) => {
    return c.json({ providers: ctx.services.cliQuota.listCustomProviders() });
  });

  const handleUpsertCustomProvider = async (c: Context, paramId?: string) => {
    const denied = ensureAdminScope(c);
    if (denied) return denied;
    let rawBody: unknown = {};
    try {
      rawBody = await parseOptionalJsonBody(c.req);
    } catch {
      return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON" }, 400);
    }
    const candidate =
      paramId && rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? { ...(rawBody as Record<string, unknown>), id: paramId }
        : rawBody;
    const parsed = CustomQuotaProviderUpsertSchema.safeParse(candidate);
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
      const provider = ctx.services.cliQuota.upsertCustomProvider(parsed.data);
      return c.json({ ok: true, provider });
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  };

  app.put("/api/v1/cli-quota/custom-providers", (c) => handleUpsertCustomProvider(c));
  app.put("/api/v1/cli-quota/custom-providers/:id", (c) =>
    handleUpsertCustomProvider(c, c.req.param("id")),
  );

  app.delete("/api/v1/cli-quota/custom-providers/:id", (c) => {
    const denied = ensureAdminScope(c);
    if (denied) return denied;
    const id = c.req.param("id");
    try {
      const result = ctx.services.cliQuota.deleteCustomProvider(id);
      return c.json(result);
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/v1/cli-quota/custom-providers/:id/test", async (c) => {
    const denied = ensureAdminScope(c);
    if (denied) return denied;
    const id = c.req.param("id");
    try {
      const result = await ctx.services.cliQuota.testCustomProvider(id);
      return c.json(result);
    } catch (err) {
      if (err instanceof CliQuotaHttpError) {
        return c.json({ error: err.code, message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });
}
