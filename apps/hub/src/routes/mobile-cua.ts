import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import {
  MobileCuaActionParamsSchema,
  MobileCuaActionResultSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaDevicesResultSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaScriptResultSchema,
  MobileCuaSnapshotParamsSchema,
  MobileCuaSnapshotResultSchema,
  type MobileCuaActionResult,
  type MobileCuaCapabilities,
  type MobileCuaDevicesResult,
  type MobileCuaSnapshotResult,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { parseOptionalBooleanQuery } from "../desktop-cua-helpers.js";
import {
  classifyMobileCuaError,
  materializeMobileCuaScreenshot,
  scrubRawMobileTextFromErrorMessage,
} from "../mobile-cua-helpers.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

function mapMobileCuaRestError(err: unknown, rawSensitiveText?: string) {
  return classifyMobileCuaError(err, {
    isNodeNotConnected: (e) => e instanceof NodeNotConnectedError,
    asGuardrailError: (e) =>
      e instanceof GuardrailError ? { code: e.code, message: e.message } : null,
    rawSensitiveText,
  });
}

export function registerMobileCuaRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/nodes/:nodeId/mobile/capabilities", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const refreshParsed = parseOptionalBooleanQuery(c.req.query("refresh"), "refresh");
      if (!refreshParsed.ok) {
        return c.json({ error: "INVALID_REQUEST", message: refreshParsed.message }, 400);
      }
      const params = MobileCuaCapabilitiesParamsSchema.parse({
        ...(refreshParsed.value !== undefined ? { refresh: refreshParsed.value } : {}),
      });
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaCapabilities>(
        nodeId,
        "mobile.capabilities",
        params,
        { timeoutMs: 15_000 },
      );
      return c.json(MobileCuaCapabilitiesSchema.parse(raw));
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/mobile/devices", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const includeOfflineParsed = parseOptionalBooleanQuery(
        c.req.query("includeOffline"),
        "includeOffline",
      );
      if (!includeOfflineParsed.ok) {
        return c.json({ error: "INVALID_REQUEST", message: includeOfflineParsed.message }, 400);
      }
      const platformRaw = c.req.query("platform")?.trim();
      const paramsParsed = MobileCuaDevicesParamsSchema.safeParse({
        ...(platformRaw ? { platform: platformRaw } : {}),
        ...(includeOfflineParsed.value !== undefined
          ? { includeOffline: includeOfflineParsed.value }
          : {}),
      });
      if (!paramsParsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: paramsParsed.error.issues
              .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaDevicesResult>(
        nodeId,
        "mobile.devices",
        paramsParsed.data,
        { timeoutMs: 20_000 },
      );
      return c.json(MobileCuaDevicesResultSchema.parse(raw));
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/snapshot", async (c) => {
    const nodeId = c.req.param("nodeId");
    let deviceIdForInvalidation: string | undefined;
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
      const parsed = MobileCuaSnapshotParamsSchema.safeParse(rawBody);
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
      deviceIdForInvalidation = parsed.data.deviceId;
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaSnapshotResult>(
        nodeId,
        "mobile.snapshot",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      return c.json(MobileCuaSnapshotResultSchema.parse(raw));
    } catch (err) {
      ctx.mobileCuaPreflightCache.invalidateOnError(err, nodeId, deviceIdForInvalidation);
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/screenshot", async (c) => {
    const nodeId = c.req.param("nodeId");
    let deviceIdForInvalidation: string | undefined;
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
      const parsed = MobileCuaScreenshotParamsSchema.safeParse(rawBody);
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
      deviceIdForInvalidation = parsed.data.deviceId;
      const raw = await ctx.nodeBridge.callMobileCuaRpc<unknown>(
        nodeId,
        "mobile.screenshot",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const materialized = materializeMobileCuaScreenshot(ctx.artifacts, ctx.getBaseUrl(), raw, {
        nodeId,
        baseUrl: reqBaseUrl,
      });
      return c.json(materialized);
    } catch (err) {
      ctx.mobileCuaPreflightCache.invalidateOnError(err, nodeId, deviceIdForInvalidation);
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/action", async (c) => {
    const nodeId = c.req.param("nodeId");
    let deviceIdForInvalidation: string | undefined;
    let sensitiveText: string | undefined;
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
      const parsed = MobileCuaActionParamsSchema.safeParse(rawBody);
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
      deviceIdForInvalidation = parsed.data.deviceId;
      if (parsed.data.action === "type_text" && typeof parsed.data.text === "string") {
        sensitiveText = parsed.data.text;
      }
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaActionResult>(
        nodeId,
        "mobile.action",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      const result = MobileCuaActionResultSchema.parse(raw);
      if (result.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materialized = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          result.finalScreenshot,
          { nodeId, baseUrl: reqBaseUrl },
        );
        const { finalScreenshot: _rawShot, ...rest } = result;
        return c.json({ ...rest, finalScreenshot: materialized });
      }
      return c.json(result);
    } catch (err) {
      ctx.mobileCuaPreflightCache.invalidateOnError(err, nodeId, deviceIdForInvalidation);
      const mapped = mapMobileCuaRestError(err, sensitiveText);
      if (mapped) return c.json(mapped.body, mapped.status);
      if (sensitiveText && err instanceof Error) {
        throw new Error(scrubRawMobileTextFromErrorMessage(err.message, sensitiveText));
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/script", async (c) => {
    const nodeId = c.req.param("nodeId");
    let deviceIdForInvalidation: string | undefined;
    let rawScriptForScrub: string | undefined;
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
      if (
        rawBody &&
        typeof rawBody === "object" &&
        !Array.isArray(rawBody) &&
        typeof (rawBody as { script?: unknown }).script === "string"
      ) {
        rawScriptForScrub = (rawBody as { script: string }).script;
      }
      const parsed = MobileCuaScriptParamsSchema.safeParse(rawBody);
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
      deviceIdForInvalidation = parsed.data.deviceId;
      const rpcTimeoutMs = Math.min(
        Math.max((parsed.data.timeoutMs ?? 25_000) + 10_000, 35_000),
        75_000,
      );
      const raw = await ctx.nodeBridge.callMobileCuaRpc<unknown>(
        nodeId,
        "mobile.script",
        parsed.data,
        { timeoutMs: rpcTimeoutMs },
      );
      const result = MobileCuaScriptResultSchema.parse(raw);
      if (result.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materialized = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          result.finalScreenshot,
          { nodeId, baseUrl: reqBaseUrl },
        );
        const { finalScreenshot: _rawShot, ...rest } = result;
        return c.json({ ...rest, finalScreenshot: materialized });
      }
      return c.json(result);
    } catch (err) {
      ctx.mobileCuaPreflightCache.invalidateOnError(err, nodeId, deviceIdForInvalidation);
      const mapped = mapMobileCuaRestError(err, rawScriptForScrub);
      if (mapped) return c.json(mapped.body, mapped.status);
      if (rawScriptForScrub && err instanceof Error) {
        throw new Error(scrubRawMobileTextFromErrorMessage(err.message, rawScriptForScrub));
      }
      throw err;
    }
  });
}
