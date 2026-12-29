import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaScriptResultSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaSnapshotResultSchema,
  DesktopCuaWindowsParamsSchema,
  DesktopCuaWindowsResultSchema,
  type DesktopCuaActionResult,
  type DesktopCuaAppsResult,
  type DesktopCuaCapabilities,
  type DesktopCuaSnapshotResult,
  type DesktopCuaWindowsResult,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  classifyDesktopCuaError,
  parseOptionalBooleanQuery,
  scrubRawTextFromErrorMessage,
} from "../desktop-cua-helpers.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

function mapDesktopCuaRestError(err: unknown, rawSensitiveText?: string) {
  return classifyDesktopCuaError(err, {
    isNodeNotConnected: (e) => e instanceof NodeNotConnectedError,
    asGuardrailError: (e) =>
      e instanceof GuardrailError ? { code: e.code, message: e.message } : null,
    rawSensitiveText,
  });
}

export function registerDesktopCuaRoutes(app: Hono, ctx: HubContext): void {
  // ---------- Part D (v0.7.4): Native Desktop CUA REST APIs ----------

  app.get("/api/v1/nodes/:nodeId/computer/capabilities", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const refreshParsed = parseOptionalBooleanQuery(c.req.query("refresh"), "refresh");
      if (!refreshParsed.ok) {
        return c.json({ error: "INVALID_REQUEST", message: refreshParsed.message }, 400);
      }
      const params = DesktopCuaCapabilitiesParamsSchema.parse({
        ...(refreshParsed.value !== undefined ? { refresh: refreshParsed.value } : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaCapabilities>(
        nodeId,
        "computer.capabilities",
        params,
        { timeoutMs: 15_000 },
      );
      return c.json(DesktopCuaCapabilitiesSchema.parse(raw));
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/computer/apps", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const includeBgParsed = parseOptionalBooleanQuery(
        c.req.query("includeBackground"),
        "includeBackground",
      );
      if (!includeBgParsed.ok) {
        return c.json({ error: "INVALID_REQUEST", message: includeBgParsed.message }, 400);
      }
      const params = DesktopCuaAppsParamsSchema.parse({
        ...(includeBgParsed.value !== undefined ? { includeBackground: includeBgParsed.value } : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaAppsResult>(
        nodeId,
        "computer.apps",
        params,
        { timeoutMs: 20_000 },
      );
      return c.json(DesktopCuaAppsResultSchema.parse(raw));
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/computer/windows", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const includeMinParsed = parseOptionalBooleanQuery(
        c.req.query("includeMinimized"),
        "includeMinimized",
      );
      if (!includeMinParsed.ok) {
        return c.json({ error: "INVALID_REQUEST", message: includeMinParsed.message }, 400);
      }
      const appIdRaw = c.req.query("appId")?.trim();
      const params = DesktopCuaWindowsParamsSchema.parse({
        ...(appIdRaw ? { appId: appIdRaw } : {}),
        ...(includeMinParsed.value !== undefined ? { includeMinimized: includeMinParsed.value } : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaWindowsResult>(
        nodeId,
        "computer.windows",
        params,
        { timeoutMs: 20_000 },
      );
      const parsed = DesktopCuaWindowsResultSchema.parse(raw);
      return c.json({
        windows: parsed.windows.map((w) => ({
          ...w,
          title: redactSecrets(w.title),
        })),
      });
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/snapshot", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = DesktopCuaSnapshotParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaSnapshotResult>(
        nodeId,
        "computer.snapshot",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      return c.json(DesktopCuaSnapshotResultSchema.parse(raw));
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, c.req.param("nodeId"));
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/screenshot", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = DesktopCuaScreenshotParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<unknown>(
        nodeId,
        "computer.screenshot",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const materialized = ctx.services.browser.materializeDesktopCuaScreenshot(raw, {
        nodeId,
        baseUrl: reqBaseUrl,
      });
      return c.json(materialized);
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, c.req.param("nodeId"));
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/action", async (c) => {
    let sensitiveText: string | undefined;
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = DesktopCuaActionParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      if (
        (parsed.data.action === "type_text" || parsed.data.action === "set_value") &&
        typeof parsed.data.text === "string"
      ) {
        sensitiveText = parsed.data.text;
      }
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaActionResult>(
        nodeId,
        "computer.action",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      return c.json(DesktopCuaActionResultSchema.parse(raw));
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, c.req.param("nodeId"));
      const mapped = mapDesktopCuaRestError(err, sensitiveText);
      if (mapped) return c.json(mapped.body, mapped.status);
      if (sensitiveText && err instanceof Error) {
        throw new Error(scrubRawTextFromErrorMessage(err.message, sensitiveText));
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/script", async (c) => {
    const nodeId = c.req.param("nodeId");
    let windowIdForInvalidation: string | undefined;
    try {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = DesktopCuaScriptParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      windowIdForInvalidation = parsed.data.windowId;
      const rpcTimeoutMs = Math.min(Math.max((parsed.data.timeoutMs ?? 25_000) + 10_000, 35_000), 75_000);
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<unknown>(
        nodeId,
        "computer.script",
        parsed.data,
        { timeoutMs: rpcTimeoutMs },
      );
      const result = DesktopCuaScriptResultSchema.parse(raw);
      if (result.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materializedScreenshot = ctx.services.browser.materializeDesktopCuaScreenshot(
          result.finalScreenshot,
          {
            nodeId,
            baseUrl: reqBaseUrl,
          },
        );
        const { finalScreenshot: _rawShot, ...rest } = result;
        return c.json({
          ...rest,
          finalScreenshot: materializedScreenshot,
        });
      }
      return c.json(result);
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, nodeId, windowIdForInvalidation);
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });
}
