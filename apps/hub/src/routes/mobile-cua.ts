import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { KnowledgeGuardError } from "@nous/knowledge";
import {
  MobileCuaActionParamsSchema,
  MobileCuaActionResultSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaDevicesResultSchema,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowHealParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaFlowRunResultSchema,
  MobileCuaFlowSchema,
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
  applyMobileCuaFlowHealPatch,
  classifyMobileCuaError,
  discoverFleetMobileDevices,
  extractMobileCuaErrorCode,
  materializeMobileCuaScreenshot,
  scrubMobileFlowInputsFromErrorMessage,
  scrubRawMobileTextFromErrorMessage,
  summarizeMobileCuaFlow,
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
  // Fleet-wide Mobile CUA device discovery across all online mobile-capable nodes
  app.get("/api/v1/mobile/devices", async (c) => {
    try {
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
      const fleet = await discoverFleetMobileDevices(ctx, paramsParsed.data);
      return c.json(fleet);
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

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
      const parsed = MobileCuaDevicesResultSchema.parse(raw);
      const nodeRec = ctx.orchestrator.getNode(nodeId);
      ctx.mobileDeviceRouteTable.recordNodeDevices(nodeId, parsed.devices, {
        nodeName: nodeRec?.name,
        platformFilter: paramsParsed.data.platform,
      });
      return c.json(parsed);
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
      const code = extractMobileCuaErrorCode(err);
      if (code === "MOBILE_CUA_DISABLED") {
        ctx.mobileDeviceRouteTable.invalidateNode(nodeId);
      } else if ((code === "DEVICE_NOT_FOUND" || code === "DEVICE_OFFLINE") && deviceIdForInvalidation) {
        ctx.mobileDeviceRouteTable.invalidateDevice(nodeId, deviceIdForInvalidation);
      }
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
      const code = extractMobileCuaErrorCode(err);
      if (code === "MOBILE_CUA_DISABLED") {
        ctx.mobileDeviceRouteTable.invalidateNode(nodeId);
      } else if ((code === "DEVICE_NOT_FOUND" || code === "DEVICE_OFFLINE") && deviceIdForInvalidation) {
        ctx.mobileDeviceRouteTable.invalidateDevice(nodeId, deviceIdForInvalidation);
      }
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
      const mapped = mapMobileCuaRestError(err, rawScriptForScrub);
      if (mapped) return c.json(mapped.body, mapped.status);
      if (rawScriptForScrub && err instanceof Error) {
        throw new Error(scrubRawMobileTextFromErrorMessage(err.message, rawScriptForScrub));
      }
      throw err;
    }
  });

  // ---------- 0-LLM Compiled Mobile Flows REST Endpoints ----------

  app.get("/api/v1/mobile/flows", (c) => {
    const flows = ctx.knowledge.listMobileFlows();
    return c.json({ flows: flows.map(summarizeMobileCuaFlow) });
  });

  app.get("/api/v1/mobile/flows/:slug", (c) => {
    try {
      const slug = c.req.param("slug");
      const flow = ctx.knowledge.getMobileFlow(slug);
      if (!flow) {
        return c.json(
          { error: "MOBILE_FLOW_NOT_FOUND", message: `Mobile flow "${slug}" not found.` },
          404,
        );
      }
      return c.json({ flow });
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.put("/api/v1/mobile/flows/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
          400,
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      const rawFlow =
        bodyObj.flow && typeof bodyObj.flow === "object" && !Array.isArray(bodyObj.flow)
          ? (bodyObj.flow as Record<string, unknown>)
          : bodyObj;
      const expectedVersion =
        typeof bodyObj.expectedVersion === "number" && Number.isInteger(bodyObj.expectedVersion)
          ? bodyObj.expectedVersion
          : undefined;

      const parsedFlow = MobileCuaFlowSchema.safeParse({
        ...rawFlow,
        slug,
      });
      if (!parsedFlow.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsedFlow.error.issues
              .map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const saved = await ctx.knowledge.saveMobileFlow(parsedFlow.data, {
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return c.json(saved);
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/mobile/flows/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
      const deleted = await ctx.knowledge.deleteMobileFlow(slug);
      return c.json(deleted);
    } catch (err) {
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/flows/compile", async (c) => {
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
          400,
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      const saveFlag = bodyObj.save === true;
      const parsed = MobileCuaFlowCompileParamsSchema.safeParse(bodyObj);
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
      const rawCompiled = await ctx.nodeBridge.callMobileCuaRpc<unknown>(
        nodeId,
        "mobile.flow_compile",
        parsed.data,
        { timeoutMs: 25_000 },
      );
      const compiled = MobileCuaFlowSchema.parse(rawCompiled);
      if (saveFlag) {
        const saved = await ctx.knowledge.saveMobileFlow(compiled);
        return c.json({
          nodeId,
          flow: saved.flow,
          saved: true,
          path: saved.path,
          commitOid: saved.commitOid,
        });
      }
      return c.json({
        nodeId,
        flow: compiled,
        saved: false,
      });
    } catch (err) {
      const code = extractMobileCuaErrorCode(err);
      if (code === "MOBILE_CUA_DISABLED") {
        ctx.mobileDeviceRouteTable.invalidateNode(nodeId);
      } else if ((code === "DEVICE_NOT_FOUND" || code === "DEVICE_OFFLINE") && deviceIdForInvalidation) {
        ctx.mobileDeviceRouteTable.invalidateDevice(nodeId, deviceIdForInvalidation);
      }
      const mapped = mapMobileCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/flows/:slug/run", async (c) => {
    const nodeId = c.req.param("nodeId");
    const slug = c.req.param("slug");
    let deviceIdForInvalidation: string | undefined;
    let rawInputs: Record<string, unknown> | undefined;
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be an object" },
          400,
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      if (bodyObj.inputs && typeof bodyObj.inputs === "object" && !Array.isArray(bodyObj.inputs)) {
        rawInputs = bodyObj.inputs as Record<string, unknown>;
      }
      const storedFlow = ctx.knowledge.getMobileFlow(slug);
      if (!storedFlow) {
        return c.json(
          { error: "MOBILE_FLOW_NOT_FOUND", message: `Mobile flow "${slug}" not found.` },
          404,
        );
      }
      const parsed = MobileCuaFlowRunParamsSchema.safeParse({
        ...bodyObj,
        flow: storedFlow,
      });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: scrubMobileFlowInputsFromErrorMessage(
              parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
              rawInputs,
            ),
          },
          400,
        );
      }
      deviceIdForInvalidation = parsed.data.deviceId;
      const rpcTimeoutMs = Math.min(
        Math.max((parsed.data.timeoutMs ?? 45_000) + 10_000, 35_000),
        75_000,
      );
      const raw = await ctx.nodeBridge.callMobileCuaRpc<unknown>(
        nodeId,
        "mobile.flow_run",
        parsed.data,
        { timeoutMs: rpcTimeoutMs },
      );
      const result = MobileCuaFlowRunResultSchema.parse(raw);
      if (result.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materializedScreenshot = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          result.finalScreenshot,
          { nodeId, baseUrl: reqBaseUrl },
        );
        const { finalScreenshot: _rawShot, ...rest } = result;
        return c.json({
          ...rest,
          finalScreenshot: materializedScreenshot,
        });
      }
      return c.json(result);
    } catch (err) {
      const code = extractMobileCuaErrorCode(err);
      if (code === "MOBILE_CUA_DISABLED") {
        ctx.mobileDeviceRouteTable.invalidateNode(nodeId);
      } else if ((code === "DEVICE_NOT_FOUND" || code === "DEVICE_OFFLINE") && deviceIdForInvalidation) {
        ctx.mobileDeviceRouteTable.invalidateDevice(nodeId, deviceIdForInvalidation);
      }
      const mapped = mapMobileCuaRestError(err);
      if (mapped) {
        return c.json(
          {
            error: mapped.body.error,
            message: scrubMobileFlowInputsFromErrorMessage(mapped.body.message, rawInputs),
          },
          mapped.status,
        );
      }
      if (rawInputs && err instanceof Error) {
        throw new Error(scrubMobileFlowInputsFromErrorMessage(err.message, rawInputs));
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/mobile/flows/:slug/heal", async (c) => {
    const nodeId = c.req.param("nodeId");
    const slug = c.req.param("slug");
    let deviceIdForInvalidation: string | undefined;
    let rawInputs: Record<string, unknown> | undefined;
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be an object" },
          400,
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      if (bodyObj.inputs && typeof bodyObj.inputs === "object" && !Array.isArray(bodyObj.inputs)) {
        rawInputs = bodyObj.inputs as Record<string, unknown>;
      }
      const parsed = MobileCuaFlowHealParamsSchema.safeParse({
        ...bodyObj,
        slug,
      });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: scrubMobileFlowInputsFromErrorMessage(
              parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
              rawInputs,
            ),
          },
          400,
        );
      }
      if (parsed.data.replayRemaining && !parsed.data.deviceId) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: "deviceId is required when replayRemaining is true",
          },
          400,
        );
      }

      const existing = ctx.knowledge.getMobileFlow(parsed.data.slug);
      if (!existing) {
        throw new KnowledgeGuardError(
          "MOBILE_FLOW_NOT_FOUND",
          `Mobile flow "${parsed.data.slug}" not found.`,
        );
      }
      if (
        parsed.data.expectedVersion !== undefined &&
        existing.version !== parsed.data.expectedVersion
      ) {
        throw new KnowledgeGuardError(
          "MOBILE_FLOW_VERSION_CONFLICT",
          `Mobile flow "${parsed.data.slug}" version conflict: expected v${parsed.data.expectedVersion}, found v${existing.version}.`,
        );
      }

      const { updatedFlow, healedStepIndex, healedStepId } = applyMobileCuaFlowHealPatch(
        existing,
        {
          stepId: parsed.data.stepId,
          stepIndex: parsed.data.stepIndex,
          locators: parsed.data.locators,
        },
      );

      const saved = await ctx.knowledge.saveMobileFlow(updatedFlow, {
        expectedVersion: existing.version,
        commitMessage: `knowledge(mobile-flow): heal ${existing.slug} step ${healedStepId} (v${existing.version} -> v${updatedFlow.version})`,
      });

      if (!parsed.data.replayRemaining) {
        return c.json({
          flow: saved.flow,
          healedStepIndex,
          healedStepId,
          path: saved.path,
          commitOid: saved.commitOid,
          replayed: false,
        });
      }

      deviceIdForInvalidation = parsed.data.deviceId;
      const runParams = MobileCuaFlowRunParamsSchema.parse({
        deviceId: parsed.data.deviceId!,
        flow: saved.flow,
        startStepIndex: healedStepIndex,
        ...(parsed.data.inputs ? { inputs: parsed.data.inputs } : {}),
        ...(parsed.data.finalObserve !== undefined
          ? { finalObserve: parsed.data.finalObserve }
          : {}),
        ...(typeof bodyObj.timeoutMs === "number" ? { timeoutMs: bodyObj.timeoutMs } : {}),
        ...(bodyObj.snapshotMaxDepth !== undefined
          ? { snapshotMaxDepth: bodyObj.snapshotMaxDepth }
          : {}),
        ...(bodyObj.snapshotInteractiveOnly !== undefined
          ? { snapshotInteractiveOnly: bodyObj.snapshotInteractiveOnly }
          : {}),
        ...(bodyObj.screenshotFormat !== undefined
          ? { screenshotFormat: bodyObj.screenshotFormat }
          : {}),
        ...(bodyObj.screenshotQuality !== undefined
          ? { screenshotQuality: bodyObj.screenshotQuality }
          : {}),
        ...(bodyObj.screenshotMaxWidth !== undefined
          ? { screenshotMaxWidth: bodyObj.screenshotMaxWidth }
          : {}),
      });
      const rpcTimeoutMs = Math.min(
        Math.max((runParams.timeoutMs ?? 45_000) + 10_000, 35_000),
        75_000,
      );
      const raw = await ctx.nodeBridge.callMobileCuaRpc<unknown>(
        nodeId,
        "mobile.flow_run",
        runParams,
        { timeoutMs: rpcTimeoutMs },
      );
      const runParsed = MobileCuaFlowRunResultSchema.parse(raw);
      let runResult: Record<string, unknown> = runParsed as unknown as Record<string, unknown>;
      if (runParsed.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materializedScreenshot = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          runParsed.finalScreenshot,
          { nodeId, baseUrl: reqBaseUrl },
        );
        const { finalScreenshot: _rawShot, ...rest } = runParsed;
        runResult = {
          ...rest,
          finalScreenshot: materializedScreenshot,
        };
      }
      return c.json({
        nodeId,
        flow: saved.flow,
        healedStepIndex,
        healedStepId,
        path: saved.path,
        commitOid: saved.commitOid,
        replayed: true,
        runResult,
      });
    } catch (err) {
      const code = extractMobileCuaErrorCode(err);
      if (code === "MOBILE_CUA_DISABLED") {
        ctx.mobileDeviceRouteTable.invalidateNode(nodeId);
      } else if ((code === "DEVICE_NOT_FOUND" || code === "DEVICE_OFFLINE") && deviceIdForInvalidation) {
        ctx.mobileDeviceRouteTable.invalidateDevice(nodeId, deviceIdForInvalidation);
      }
      const mapped = mapMobileCuaRestError(err);
      if (mapped) {
        return c.json(
          {
            error: mapped.body.error,
            message: scrubMobileFlowInputsFromErrorMessage(mapped.body.message, rawInputs),
          },
          mapped.status,
        );
      }
      if (rawInputs && err instanceof Error) {
        throw new Error(scrubMobileFlowInputsFromErrorMessage(err.message, rawInputs));
      }
      throw err;
    }
  });
}
