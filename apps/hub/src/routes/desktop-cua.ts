import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { KnowledgeGuardError, redactSecrets } from "@nous/knowledge";
import {
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowHealParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaFlowRunResultSchema,
  DesktopCuaFlowSchema,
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
  applyDesktopCuaFlowHealPatch,
  classifyDesktopCuaError,
  parseOptionalBooleanQuery,
  scrubFlowInputsFromErrorMessage,
  scrubRawTextFromErrorMessage,
  summarizeDesktopCuaFlow,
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

  // ---------- Desktop CUA PR-2: 0-LLM Compiled Desktop Flows REST APIs ----------

  app.get("/api/v1/computer/flows", (c) => {
    const flows = ctx.knowledge.listDesktopFlows();
    return c.json({
      flows: flows.map(summarizeDesktopCuaFlow),
    });
  });

  app.get("/api/v1/computer/flows/:slug", (c) => {
    try {
      const slug = c.req.param("slug");
      const flow = ctx.knowledge.getDesktopFlow(slug);
      if (!flow) {
        return c.json(
          { error: "DESKTOP_FLOW_NOT_FOUND", message: `Desktop flow "${slug}" not found.` },
          404,
        );
      }
      return c.json({ flow });
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.put("/api/v1/computer/flows/:slug", async (c) => {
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
          { error: "INVALID_REQUEST", message: "Request body must be a desktop flow JSON object" },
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
      const parsed = DesktopCuaFlowSchema.safeParse({
        ...rawFlow,
        slug,
      });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const saved = await ctx.knowledge.saveDesktopFlow(parsed.data, {
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return c.json(saved);
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/computer/flows/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
      const deleted = await ctx.knowledge.deleteDesktopFlow(slug);
      return c.json(deleted);
    } catch (err) {
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/flows/compile", async (c) => {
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be an object" },
          400,
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      const saveFlag = bodyObj.save === true;
      const parsed = DesktopCuaFlowCompileParamsSchema.safeParse(bodyObj);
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
      const rawCompiled = await ctx.nodeBridge.callDesktopCuaRpc<unknown>(
        nodeId,
        "computer.flow_compile",
        parsed.data,
        { timeoutMs: 25_000 },
      );
      const compiled = DesktopCuaFlowSchema.parse(rawCompiled);
      if (saveFlag) {
        const saved = await ctx.knowledge.saveDesktopFlow(compiled);
        return c.json({
          nodeId,
          flow: saved.flow,
          saved: true,
          path: saved.path,
          commitOid: saved.commitOid,
        });
      }
      return c.json({ nodeId, flow: compiled, saved: false });
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, nodeId, windowIdForInvalidation);
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/flows/:slug/run", async (c) => {
    const nodeId = c.req.param("nodeId");
    const slug = c.req.param("slug");
    let windowIdForInvalidation: string | undefined;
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
      const storedFlow = ctx.knowledge.getDesktopFlow(slug);
      if (!storedFlow) {
        return c.json(
          { error: "DESKTOP_FLOW_NOT_FOUND", message: `Desktop flow "${slug}" not found.` },
          404,
        );
      }
      const parsed = DesktopCuaFlowRunParamsSchema.safeParse({
        ...bodyObj,
        flow: storedFlow,
      });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: scrubFlowInputsFromErrorMessage(
              parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
              rawInputs,
            ),
          },
          400,
        );
      }
      windowIdForInvalidation = parsed.data.windowId;
      const rpcTimeoutMs = Math.min(
        Math.max((parsed.data.timeoutMs ?? 45_000) + 10_000, 35_000),
        75_000,
      );
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<unknown>(
        nodeId,
        "computer.flow_run",
        parsed.data,
        { timeoutMs: rpcTimeoutMs },
      );
      const result = DesktopCuaFlowRunResultSchema.parse(raw);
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
      if (mapped) {
        return c.json(
          {
            error: mapped.body.error,
            message: scrubFlowInputsFromErrorMessage(mapped.body.message, rawInputs),
          },
          mapped.status,
        );
      }
      if (rawInputs && err instanceof Error) {
        throw new Error(scrubFlowInputsFromErrorMessage(err.message, rawInputs));
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/computer/flows/:slug/heal", async (c) => {
    const nodeId = c.req.param("nodeId");
    const slug = c.req.param("slug");
    let windowIdForInvalidation: string | undefined;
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
      const parsed = DesktopCuaFlowHealParamsSchema.safeParse({
        ...bodyObj,
        slug,
      });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: scrubFlowInputsFromErrorMessage(
              parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
              rawInputs,
            ),
          },
          400,
        );
      }
      if (parsed.data.replayRemaining && !parsed.data.windowId) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: "windowId is required when replayRemaining is true",
          },
          400,
        );
      }

      const existing = ctx.knowledge.getDesktopFlow(parsed.data.slug);
      if (!existing) {
        throw new KnowledgeGuardError(
          "DESKTOP_FLOW_NOT_FOUND",
          `Desktop flow "${parsed.data.slug}" not found.`,
        );
      }
      if (
        parsed.data.expectedVersion !== undefined &&
        existing.version !== parsed.data.expectedVersion
      ) {
        throw new KnowledgeGuardError(
          "DESKTOP_FLOW_VERSION_CONFLICT",
          `Desktop flow "${parsed.data.slug}" version conflict: expected v${parsed.data.expectedVersion}, found v${existing.version}.`,
        );
      }

      const { updatedFlow, healedStepIndex, healedStepId } = applyDesktopCuaFlowHealPatch(
        existing,
        {
          stepId: parsed.data.stepId,
          stepIndex: parsed.data.stepIndex,
          locators: parsed.data.locators,
        },
      );

      const saved = await ctx.knowledge.saveDesktopFlow(updatedFlow, {
        expectedVersion: existing.version,
        commitMessage: `knowledge(desktop-flow): heal ${existing.slug} step ${healedStepId} (v${existing.version} -> v${updatedFlow.version})`,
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

      windowIdForInvalidation = parsed.data.windowId;
      const runParams = DesktopCuaFlowRunParamsSchema.parse({
        windowId: parsed.data.windowId!,
        flow: saved.flow,
        startStepIndex: healedStepIndex,
        ...(parsed.data.inputs ? { inputs: parsed.data.inputs } : {}),
        ...(parsed.data.focusPolicy !== undefined ? { focusPolicy: parsed.data.focusPolicy } : {}),
        ...(parsed.data.finalObserve !== undefined
          ? { finalObserve: parsed.data.finalObserve }
          : {}),
        ...(typeof bodyObj.timeoutMs === "number" ? { timeoutMs: bodyObj.timeoutMs } : {}),
        ...(bodyObj.screenshotFormat !== undefined
          ? { screenshotFormat: bodyObj.screenshotFormat }
          : {}),
        ...(bodyObj.screenshotQuality !== undefined
          ? { screenshotQuality: bodyObj.screenshotQuality }
          : {}),
        ...(bodyObj.screenshotMaxWidth !== undefined
          ? { screenshotMaxWidth: bodyObj.screenshotMaxWidth }
          : {}),
        ...(bodyObj.snapshotMaxDepth !== undefined
          ? { snapshotMaxDepth: bodyObj.snapshotMaxDepth }
          : {}),
        ...(bodyObj.snapshotInteractiveOnly !== undefined
          ? { snapshotInteractiveOnly: bodyObj.snapshotInteractiveOnly }
          : {}),
      });
      const rpcTimeoutMs = Math.min(
        Math.max((runParams.timeoutMs ?? 45_000) + 10_000, 35_000),
        75_000,
      );
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<unknown>(
        nodeId,
        "computer.flow_run",
        runParams,
        { timeoutMs: rpcTimeoutMs },
      );
      const runParsed = DesktopCuaFlowRunResultSchema.parse(raw);
      let runResult: Record<string, unknown> = runParsed as unknown as Record<string, unknown>;
      if (runParsed.finalScreenshot) {
        const reqBaseUrl = ctx.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materializedScreenshot = ctx.services.browser.materializeDesktopCuaScreenshot(
          runParsed.finalScreenshot,
          {
            nodeId,
            baseUrl: reqBaseUrl,
          },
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
      ctx.desktopCuaPreflightCache.invalidateOnError(err, nodeId, windowIdForInvalidation);
      const mapped = mapDesktopCuaRestError(err);
      if (mapped) {
        return c.json(
          {
            error: mapped.body.error,
            message: scrubFlowInputsFromErrorMessage(mapped.body.message, rawInputs),
          },
          mapped.status,
        );
      }
      if (rawInputs && err instanceof Error) {
        throw new Error(scrubFlowInputsFromErrorMessage(err.message, rawInputs));
      }
      throw err;
    }
  });
}
