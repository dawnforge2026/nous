import { KnowledgeGuardError } from "@nous/knowledge";
import {
  MOBILE_CUA_FLOW_SLUG_REGEX,
  MobileCuaActionNameSchema,
  MobileCuaActionParamsSchema,
  MobileCuaActionResultSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaDevicesResultSchema,
  MobileCuaFinalObserveSchema,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowHealParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaFlowRunResultSchema,
  MobileCuaFlowSchema,
  MobileCuaPlatformSchema,
  MobileCuaPointSpaceSchema,
  MobileCuaPreflightParamsSchema,
  MobileCuaPreflightResultSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaScreenshotResultSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaScriptResultSchema,
  MobileCuaSnapshotFilterSchema,
  MobileCuaSnapshotParamsSchema,
  MobileCuaSnapshotResultSchema,
  MobileCuaSwipeDirectionSchema,
  type MobileCuaActionResult,
  type MobileCuaCapabilities,
  type MobileCuaDevicesResult,
  type MobileCuaErrorCode,
  type MobileCuaOperation,
  type MobileCuaPreflightResult,
  type MobileCuaSnapshotResult,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  buildMcpImageToolResult,
  type ControlledToolLevelDecision,
} from "../controlled-tools.js";
import {
  applyMobileCuaFlowHealPatch,
  buildMobileCuaApprovalSummary,
  extractMobileCuaErrorCode,
  formatRedactedMobileCuaScript,
  formatRedactedMobileCuaText,
  materializeMobileCuaScreenshot,
  MobileCuaHubError,
  scrubMobileFlowInputsFromErrorMessage,
  scrubRawMobileTextFromErrorMessage,
  summarizeMobileCuaFlow,
} from "../mobile-cua-helpers.js";
import type { MobileCuaRpcMethod } from "../ws/node-bridge.js";

/**
 * Registers the 7 `mobile` (Mobile CUA) MCP tools with shared L0 zero-RPC ceiling,
 * short-TTL `allow_l1`-only preflight cache, per-device L2 scoping, 15m TTL
 * `ArtifactStore` screenshots (zero raw `base64`), and 0-LLM compiled mobile flows.
 */
export function registerMobileCuaMcpTools(ctx: HubContext): void {
  const resolveMobileNodeId = (args: Record<string, unknown>, sessionId: string): string => {
    const sess = ctx.orchestrator.getSession(sessionId);
    const explicit =
      typeof args.nodeId === "string" && args.nodeId.trim().length > 0 ? args.nodeId.trim() : "";
    const targetNodeId = explicit || sess?.nodeId || "";
    if (!targetNodeId) {
      throw new Error("NODE_REQUIRED: Unable to determine target nodeId for mobile tool");
    }
    return targetNodeId;
  };

  const callMobileCuaRpcChecked = async <T = unknown>(
    nodeId: string,
    method: MobileCuaRpcMethod,
    params: unknown,
    opts?: { timeoutMs?: number; deviceId?: string },
  ): Promise<T> => {
    try {
      return await ctx.nodeBridge.callMobileCuaRpc<T>(nodeId, method, params, {
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
    } catch (err) {
      ctx.mobileCuaPreflightCache.invalidateOnError(err, nodeId, opts?.deviceId);
      throw err;
    }
  };

  const mobilePointInputSchema = {
    type: "object",
    properties: {
      x: { type: "number" },
      y: { type: "number" },
      space: { type: "string", enum: [...MobileCuaPointSpaceSchema.options] },
      screenshotId: { type: "string" },
    },
    required: ["x", "y", "space"],
  };

  const resolveMobileCuaLevel = async (
    args: Record<string, unknown>,
    toolCtx: { sessionId: string; isReadOnlyL0: boolean },
    operation: MobileCuaOperation,
    opts?: { detail?: string; validateArgs?: () => void },
  ): Promise<ControlledToolLevelDecision> => {
    // Hard L0 ceiling must never trigger node preflight RPCs; ControlledToolGateway blocks L1/L2 for L0.
    if (toolCtx.isReadOnlyL0) {
      return { level: "L1" };
    }
    opts?.validateArgs?.();
    const deviceId = typeof args.deviceId === "string" ? args.deviceId.trim() : "";
    if (!deviceId) {
      throw new Error("INVALID_ARGUMENT: `deviceId` must be a non-empty string");
    }
    const appId =
      typeof args.appId === "string" && args.appId.trim().length > 0 ? args.appId.trim() : undefined;
    const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
    const connectionGen = ctx.nodeBridge.getNodeConnectionGeneration?.(targetNodeId);

    // Short-TTL `allow_l1`-only cache (NEVER caches appId-scoped launch/stop, require_l2, deny, or sensitive categories)
    let preflight: MobileCuaPreflightResult | undefined;
    if (!appId && connectionGen !== undefined) {
      const cached = ctx.mobileCuaPreflightCache.get(
        targetNodeId,
        connectionGen,
        deviceId,
        operation,
      );
      if (cached) {
        ctx.nodeBridge.assertMobileCuaTransportAllowed(targetNodeId);
        preflight = cached;
      }
    }

    if (!preflight) {
      const preflightParams = MobileCuaPreflightParamsSchema.parse({
        deviceId,
        operation,
        ...(appId ? { appId } : {}),
      });
      const rawPreflight = await callMobileCuaRpcChecked<unknown>(
        targetNodeId,
        "mobile.preflight",
        preflightParams,
        { timeoutMs: 20_000, deviceId },
      );
      preflight = MobileCuaPreflightResultSchema.parse(rawPreflight);

      if (!appId && connectionGen !== undefined) {
        const currentGen = ctx.nodeBridge.getNodeConnectionGeneration?.(targetNodeId);
        if (currentGen === connectionGen) {
          ctx.mobileCuaPreflightCache.set(
            targetNodeId,
            connectionGen,
            deviceId,
            operation,
            preflight,
          );
        }
      }
    }

    if (preflight.policyDecision === "deny" || !preflight.allowed) {
      ctx.mobileCuaPreflightCache.invalidateDevice(targetNodeId, deviceId);
      const reason: MobileCuaErrorCode = preflight.reason ?? "DEVICE_NOT_ALLOWLISTED";
      throw new MobileCuaHubError(
        reason,
        `Mobile CUA ${operation} blocked for device "${deviceId}"`,
        { deviceId, ...(appId ? { appId } : {}) },
      );
    }

    if (preflight.policyDecision === "allow_l1") {
      return { level: "L1" };
    }

    const scopeDevice = preflight.device?.deviceId ?? deviceId;
    return {
      level: "L2",
      approvalScopeKey: `mobile:${scopeDevice}`,
      denyAllowSession: preflight.denyAllowSession || preflight.device?.kind === "real",
      summary: buildMobileCuaApprovalSummary({
        operation,
        deviceId: scopeDevice,
        platform: preflight.device?.platform,
        kind: preflight.device?.kind,
        foregroundApp: preflight.foregroundApp ?? preflight.device?.foregroundApp,
        ...(opts?.detail ? { detail: opts.detail } : {}),
      }),
    };
  };

  // 1. L1: Probe Mobile CUA capabilities (ADB wire / simctl / devicectl / idb / hot drivers)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_capabilities",
      description:
        "Inspect Mobile CUA capabilities on a Node (Android ADB wire protocol, iOS simctl/devicectl/idb, HarmonyOS hdc, and loopback hot drivers). Defaults to disabled (`MOBILE_CUA_DISABLED`) until opted in.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          refresh: { type: "boolean", description: "Re-probe live Mobile CUA capabilities" },
        },
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const params = MobileCuaCapabilitiesParamsSchema.parse({
        ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
      });
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaCapabilities>(
        targetNodeId,
        "mobile.capabilities",
        params,
        { timeoutMs: 15_000 },
      );
      const caps = MobileCuaCapabilitiesSchema.parse(raw);
      return { nodeId: targetNodeId, ...caps };
    },
  );

  // 2. L1: List connected Android/iOS emulators, simulators, and devices
  ctx.tools.registerTool(
    {
      name: "nous_mobile_devices",
      description:
        "List connected Android/iOS/HarmonyOS emulators, simulators, and devices on a Node with platform, kind, state, screenSize, foregroundApp, and active driver.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          platform: { type: "string", enum: [...MobileCuaPlatformSchema.options] },
          includeOffline: {
            type: "boolean",
            description: "Include offline/shutdown devices (default false)",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const params = MobileCuaDevicesParamsSchema.parse({
        ...(args.platform !== undefined ? { platform: args.platform } : {}),
        ...(args.includeOffline !== undefined ? { includeOffline: args.includeOffline } : {}),
      });
      const raw = await ctx.nodeBridge.callMobileCuaRpc<MobileCuaDevicesResult>(
        targetNodeId,
        "mobile.devices",
        params,
        { timeoutMs: 20_000 },
      );
      const parsed = MobileCuaDevicesResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
  );

  // 3. L1 / per-device L2: Unified password-redacted Accessibility tree snapshot (@mN refs + delta treeDiff)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_snapshot",
      description:
        "Capture a unified password-redacted Mobile Accessibility tree snapshot (@mN refs, optional delta treeDiff & compact filter) for an Android, iOS, or HarmonyOS device.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          deviceId: { type: "string", description: "Target deviceId from nous_mobile_devices" },
          maxDepth: { type: "integer", minimum: 1, maximum: 24 },
          interactiveOnly: { type: "boolean" },
          delta: { type: "boolean" },
          baseSnapshotId: { type: "string" },
          filter: {
            type: "object",
            properties: {
              role: { type: "string" },
              textContains: { type: "string" },
              resourceId: { type: "string" },
              accessibilityId: { type: "string" },
              maxNodes: { type: "integer", minimum: 1, maximum: 500 },
            },
          },
        },
        required: ["deviceId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const filter =
        args.filter !== undefined ? MobileCuaSnapshotFilterSchema.parse(args.filter) : undefined;
      const params = MobileCuaSnapshotParamsSchema.parse({
        deviceId: args.deviceId,
        ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
        ...(args.interactiveOnly !== undefined ? { interactiveOnly: args.interactiveOnly } : {}),
        ...(args.delta !== undefined ? { delta: args.delta } : {}),
        ...(typeof args.baseSnapshotId === "string" && args.baseSnapshotId.trim().length > 0
          ? { baseSnapshotId: args.baseSnapshotId.trim() }
          : {}),
        ...(filter ? { filter } : {}),
      });
      const raw = await callMobileCuaRpcChecked<MobileCuaSnapshotResult>(
        targetNodeId,
        "mobile.snapshot",
        params,
        { timeoutMs: 30_000, deviceId: params.deviceId },
      );
      const parsed = MobileCuaSnapshotResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => ({
      summary: `Capture Mobile CUA accessibility snapshot of device "${String(args.deviceId ?? "")}"`,
      commandPreview: `nous_mobile_snapshot(deviceId=${String(args.deviceId ?? "")}, interactiveOnly=${String(args.interactiveOnly ?? true)}, delta=${String(args.delta ?? false)})`,
      matchedSnippet: `deviceId=${String(args.deviceId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) => resolveMobileCuaLevel(args, toolCtx, "read"),
    },
  );

  // 4. L1 / per-device L2: Mobile screenshot persisted in ArtifactStore (15m TTL, zero raw base64)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_screenshot",
      description:
        "Capture a screenshot of an Android, iOS, or HarmonyOS device. Persists image bytes in Hub ArtifactStore with a 15-minute TTL and returns compact metadata + ArtifactRef (never raw base64 in JSON), plus an inline MCP image content block by default when <= 512 KiB.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          deviceId: { type: "string", description: "Target deviceId from nous_mobile_devices" },
          format: { type: "string", enum: ["jpeg", "png"] },
          quality: { type: "integer", minimum: 30, maximum: 95 },
          maxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when screenshot bytes <= 512 KiB (default true; ArtifactRef metadata is always returned)",
          },
        },
        required: ["deviceId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const parsedArgs = MobileCuaScreenshotParamsSchema.parse({
        deviceId: args.deviceId,
        ...(args.format !== undefined ? { format: args.format } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...rpcParams } = parsedArgs;
      const raw = await callMobileCuaRpcChecked<unknown>(
        targetNodeId,
        "mobile.screenshot",
        rpcParams,
        { timeoutMs: 30_000, deviceId: rpcParams.deviceId },
      );
      const rawShot = MobileCuaScreenshotResultSchema.parse(raw);
      const materialized = materializeMobileCuaScreenshot(ctx.artifacts, ctx.getBaseUrl(), rawShot, {
        nodeId: targetNodeId,
        sessionId: toolCtx.sessionId,
      });
      return buildMcpImageToolResult(
        materialized as unknown as Record<string, unknown>,
        {
          base64: rawShot.base64,
          mimeType: rawShot.mimeType,
          byteSize: materialized.byteSize,
        },
        { inlineImage },
      );
    },
    (args) => ({
      summary: `Capture Mobile CUA screenshot of device "${String(args.deviceId ?? "")}"`,
      commandPreview: `nous_mobile_screenshot(deviceId=${String(args.deviceId ?? "")}, format=${String(args.format ?? "png")})`,
      matchedSnippet: `deviceId=${String(args.deviceId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) => resolveMobileCuaLevel(args, toolCtx, "screenshot"),
    },
  );

  // 5. L1 / per-device L2: Unified structured Mobile CUA action (all 11 actions + optional finalObserve)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_act",
      description:
        "Execute a structured Mobile CUA action (tap, double_tap, long_press, swipe, type_text, press_key, back, home, launch_app, stop_app, open_url) on an Android, iOS, or HarmonyOS device. Password fields are blocked and raw text is never persisted.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          deviceId: { type: "string", description: "Target deviceId" },
          action: { type: "string", enum: [...MobileCuaActionNameSchema.options] },
          target: { type: "string", description: "Element ref (e.g. '@m1') from nous_mobile_snapshot" },
          snapshotId: { type: "string", description: "Optional snapshotId for freshness validation" },
          point: mobilePointInputSchema,
          endPoint: mobilePointInputSchema,
          direction: { type: "string", enum: [...MobileCuaSwipeDirectionSchema.options] },
          durationMs: { type: "integer", minimum: 50, maximum: 5000 },
          text: { type: "string", description: "Text to type (redacted in summaries & logs)" },
          key: { type: "string", description: "Key name or platform keycode for press_key" },
          appId: { type: "string", description: "Android package name, iOS bundle ID, or HarmonyOS bundleName[/AbilityName] for launch_app/stop_app" },
          url: { type: "string", description: "URL to open for open_url (rejects file:/javascript:/data:)" },
          finalObserve: { type: "string", enum: ["delta_snapshot", "snapshot", "screenshot", "none"] },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when finalObserve is 'screenshot' and bytes <= 512 KiB (default true)",
          },
        },
        required: ["deviceId", "action"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const parsedParams = MobileCuaActionParamsSchema.parse({
        deviceId: args.deviceId,
        action: args.action,
        ...(typeof args.target === "string" && args.target.trim() ? { target: args.target.trim() } : {}),
        ...(typeof args.snapshotId === "string" && args.snapshotId.trim()
          ? { snapshotId: args.snapshotId.trim() }
          : {}),
        ...(args.point !== undefined ? { point: args.point } : {}),
        ...(args.endPoint !== undefined ? { endPoint: args.endPoint } : {}),
        ...(args.direction !== undefined ? { direction: args.direction } : {}),
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(typeof args.key === "string" && args.key.trim() ? { key: args.key.trim() } : {}),
        ...(typeof args.appId === "string" && args.appId.trim() ? { appId: args.appId.trim() } : {}),
        ...(typeof args.url === "string" && args.url.trim() ? { url: args.url.trim() } : {}),
        ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...params } = parsedParams;
      const sensitiveText =
        params.action === "type_text" && typeof params.text === "string" ? params.text : undefined;
      try {
        const raw = await callMobileCuaRpcChecked<MobileCuaActionResult>(
          targetNodeId,
          "mobile.action",
          params,
          { timeoutMs: 30_000, deviceId: params.deviceId },
        );
        const parsed = MobileCuaActionResultSchema.parse(raw);
        if (parsed.finalScreenshot) {
          const rawShot = parsed.finalScreenshot;
          const materializedShot = materializeMobileCuaScreenshot(
            ctx.artifacts,
            ctx.getBaseUrl(),
            rawShot,
            { nodeId: targetNodeId, sessionId: toolCtx.sessionId },
          );
          const { finalScreenshot: _rawShot, ...rest } = parsed;
          return buildMcpImageToolResult(
            { nodeId: targetNodeId, ...rest, finalScreenshot: materializedShot },
            {
              base64: rawShot.base64,
              mimeType: rawShot.mimeType,
              byteSize: materializedShot.byteSize,
            },
            { inlineImage },
          );
        }
        return { nodeId: targetNodeId, ...parsed };
      } catch (err) {
        if (sensitiveText) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = scrubRawMobileTextFromErrorMessage(rawMsg, sensitiveText);
          if (safeMsg !== rawMsg) {
            const cuaCode = extractMobileCuaErrorCode(err);
            if (cuaCode) throw new MobileCuaHubError(cuaCode, safeMsg);
            throw new Error(safeMsg);
          }
        }
        throw err;
      }
    },
    (args) => {
      const action = String(args.action ?? "act");
      const deviceId = String(args.deviceId ?? "");
      const redactedText =
        typeof args.text === "string" ? ` text=${formatRedactedMobileCuaText(args.text.length)}` : "";
      const appPart = typeof args.appId === "string" && args.appId.trim() ? ` appId=${args.appId.trim()}` : "";
      return {
        summary: `Mobile CUA ${action} on device "${deviceId}"${appPart}${redactedText}`,
        commandPreview: `nous_mobile_act(deviceId=${deviceId}, action=${action}${appPart}${redactedText})`,
        matchedSnippet: `${action}:${deviceId}`,
      };
    },
    {
      resolveLevel: (args, toolCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "";
        const redactedDetail =
          action === "type_text" && typeof args.text === "string"
            ? `type_text ${formatRedactedMobileCuaText(args.text.length)}`
            : action || "act";
        return resolveMobileCuaLevel(args, toolCtx, "write", {
          detail: redactedDetail,
          validateArgs: () => {
            const parsedAct = MobileCuaActionNameSchema.safeParse(args.action);
            if (!parsedAct.success) {
              throw new Error(
                `INVALID_ARGUMENT: \`action\` must be one of ${MobileCuaActionNameSchema.options.join(", ")}`,
              );
            }
          },
        });
      },
    },
  );

  // 6. L1 / per-device L2: Sandboxed Code-Mode multi-step mobile script (1 LLM turn, 1 RPC, up to 80 ops)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_script",
      description:
        "Execute a multi-step single-device Mobile CUA JavaScript script inside an isolated Worker + vm.Context sandbox (up to 80 ops in 1 LLM turn + 1 RPC) with frozen dev.* helpers (snapshot, find, exists, waitFor, tap, doubleTap, longPress, tapMatch, swipe, typeText, pressKey, back, home, foregroundApp, sleep). Raw script & typed inputs are redacted and finalScreenshot is stored as a 15m TTL ArtifactRef.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          deviceId: { type: "string", description: "Target deviceId" },
          script: {
            type: "string",
            minLength: 1,
            maxLength: 16384,
            description: "Async JS function body receiving frozen `dev` and `log`",
          },
          maxOps: { type: "integer", minimum: 1, maximum: 80 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
          finalObserve: { type: "string", enum: ["delta_snapshot", "snapshot", "screenshot", "none"] },
          snapshotMaxDepth: { type: "integer", minimum: 1, maximum: 24 },
          snapshotInteractiveOnly: { type: "boolean" },
          screenshotFormat: { type: "string", enum: ["jpeg", "png"] },
          screenshotMaxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when finalObserve is 'screenshot' and bytes <= 512 KiB (default true)",
          },
        },
        required: ["deviceId", "script"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const parsedParams = MobileCuaScriptParamsSchema.parse({
        deviceId: args.deviceId,
        script: args.script,
        ...(args.maxOps !== undefined ? { maxOps: args.maxOps } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
        ...(args.snapshotMaxDepth !== undefined ? { snapshotMaxDepth: args.snapshotMaxDepth } : {}),
        ...(args.snapshotInteractiveOnly !== undefined
          ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
          : {}),
        ...(args.screenshotFormat !== undefined ? { screenshotFormat: args.screenshotFormat } : {}),
        ...(args.screenshotMaxWidth !== undefined
          ? { screenshotMaxWidth: args.screenshotMaxWidth }
          : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...params } = parsedParams;
      const rpcTimeoutMs = Math.min(Math.max(params.timeoutMs + 10_000, 35_000), 75_000);
      const raw = await callMobileCuaRpcChecked<unknown>(
        targetNodeId,
        "mobile.script",
        params,
        { timeoutMs: rpcTimeoutMs, deviceId: params.deviceId },
      );
      const parsed = MobileCuaScriptResultSchema.parse(raw);
      if (parsed.finalScreenshot) {
        const rawShot = parsed.finalScreenshot;
        const materializedShot = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          rawShot,
          { nodeId: targetNodeId, sessionId: toolCtx.sessionId },
        );
        const { finalScreenshot: _rawShot, ...rest } = parsed;
        return buildMcpImageToolResult(
          { nodeId: targetNodeId, ...rest, finalScreenshot: materializedShot },
          {
            base64: rawShot.base64,
            mimeType: rawShot.mimeType,
            byteSize: materializedShot.byteSize,
          },
          { inlineImage },
        );
      }
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => {
      const deviceId = String(args.deviceId ?? "");
      const scriptLen = typeof args.script === "string" ? args.script.length : 0;
      const redacted = formatRedactedMobileCuaScript(scriptLen);
      return {
        summary: `Mobile CUA script on device "${deviceId}": ${redacted}`,
        commandPreview: `nous_mobile_script(deviceId=${deviceId}, script=${redacted})`,
        matchedSnippet: redacted,
      };
    },
    {
      resolveLevel: (args, toolCtx) => {
        const scriptLen = typeof args.script === "string" ? args.script.length : 0;
        return resolveMobileCuaLevel(args, toolCtx, "write", {
          detail: `script ${formatRedactedMobileCuaScript(scriptLen)}`,
          validateArgs: () => {
            if (typeof args.script !== "string" || args.script.trim().length === 0) {
              throw new Error("INVALID_ARGUMENT: `script` must be a non-empty string");
            }
            if (args.script.length > 16_384) {
              throw new Error("INVALID_ARGUMENT: `script` exceeds 16384 character limit");
            }
          },
        });
      },
    },
  );

  // 7. L1 / per-device L2: 0-LLM Compiled Mobile Flows (`list|get|save|delete|compile|run|heal`)
  ctx.tools.registerTool(
    {
      name: "nous_mobile_flow",
      description:
        "Manage, compile, execute (0-LLM, 0-Worker, 1-RPC), and single-point self-heal parameterized Mobile CUA flows stored in private Knowledge Git (`mobile-flows/<slug>.json`). Supports actions: `list`, `get`, `save`, `delete`, `compile`, `run`, `heal`. Enforces secret guards, `@mN` rejection, input redaction, deterministic assertions, and 15m TTL `ArtifactRef` screenshots.",
      level: "L1",
      group: "mobile",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get", "save", "delete", "compile", "run", "heal"],
            description: "Mobile flow operation to perform",
          },
          nodeId: {
            type: "string",
            description:
              "Optional target Node ID for compile/run/heal+replay (defaults to caller session's Node)",
          },
          deviceId: {
            type: "string",
            description:
              "Target mobile deviceId (required for compile, run, and heal with replayRemaining=true)",
          },
          slug: {
            type: "string",
            description: "Flow slug matching ^[a-z0-9][a-z0-9_-]{0,63}$",
          },
          flow: {
            type: "object",
            description: "Full MobileCuaFlow JSON object for `save`",
          },
          save: {
            type: "boolean",
            description: "For `compile`: persist compiled flow immediately into KnowledgeRepo",
          },
          title: { type: "string", description: "Optional flow title for `compile`" },
          description: { type: "string", description: "Optional flow description for `compile`" },
          appId: { type: "string", description: "Optional foreground appId pin for `compile`" },
          inputs: {
            type: "object",
            description:
              "Runtime input key/value map for `run` or `heal` (values are redacted in summaries and logs)",
          },
          inputFields: {
            type: "array",
            description: "Optional declared MobileCuaFlowInputField[] for `compile`",
          },
          assertions: {
            type: "array",
            description: "Optional MobileCuaFlowAssertion[] for `compile`",
          },
          maxTrajectoryEntries: {
            type: "integer",
            minimum: 1,
            maximum: 64,
            description: "For `compile`: maximum recent recorded actions to include (1..64)",
          },
          startStepIndex: {
            type: "integer",
            minimum: 0,
            description: "For `run`: 0-based step index to resume from",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1_000,
            maximum: 60_000,
            description: "For `run`: hard wall-clock flow timeout in ms (1000..60000)",
          },
          finalObserve: {
            type: "string",
            enum: [...MobileCuaFinalObserveSchema.unwrap().options],
          },
          snapshotMaxDepth: { type: "integer", minimum: 1, maximum: 24 },
          snapshotInteractiveOnly: { type: "boolean" },
          screenshotFormat: { type: "string", enum: ["jpeg", "png"] },
          screenshotQuality: { type: "integer", minimum: 30, maximum: 95 },
          screenshotMaxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when finalObserve is 'screenshot' and bytes <= 512 KiB (default true)",
          },
          stepId: { type: "string", description: "For `heal`: target step id to patch" },
          stepIndex: {
            type: "integer",
            minimum: 0,
            description: "For `heal`: 0-based step index to patch",
          },
          locators: {
            type: "array",
            description:
              "For `heal`: replacement ranked stable MobileCuaFlowLocator[] (1..6 items, zero @mN refs)",
          },
          expectedVersion: {
            type: "integer",
            minimum: 1,
            description: "Optional optimistic concurrency version check for `save` or `heal`",
          },
          replayRemaining: {
            type: "boolean",
            description:
              "For `heal`: immediately resume remaining steps from healed step on `deviceId`",
          },
        },
        required: ["action"],
      },
    },
    async (args, toolCtx) => {
      const action = typeof args.action === "string" ? args.action.trim() : "";

      const materializeRunResult = (
        rawResult: unknown,
        nodeId: string,
      ): {
        data: Record<string, unknown>;
        inlineImage?: { base64: string; mimeType: string; byteSize: number };
      } => {
        const parsed = MobileCuaFlowRunResultSchema.parse(rawResult);
        if (parsed.finalScreenshot) {
          const rawShot = parsed.finalScreenshot;
          const materializedScreenshot = materializeMobileCuaScreenshot(
            ctx.artifacts,
            ctx.getBaseUrl(),
            rawShot,
            {
              nodeId,
              sessionId: toolCtx.sessionId,
            },
          );
          const { finalScreenshot: _rawShot, ...rest } = parsed;
          return {
            data: {
              nodeId,
              ...rest,
              finalScreenshot: materializedScreenshot,
            },
            inlineImage: {
              base64: rawShot.base64,
              mimeType: rawShot.mimeType,
              byteSize: materializedScreenshot.byteSize,
            },
          };
        }
        return { data: { nodeId, ...parsed } };
      };

      switch (action) {
        case "list": {
          const flows = ctx.knowledge.listMobileFlows();
          return {
            flows: flows.map(summarizeMobileCuaFlow),
          };
        }

        case "get": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error('INVALID_ARGUMENT: `slug` is required for action "get"');
          }
          const flow = ctx.knowledge.getMobileFlow(slug);
          if (!flow) {
            throw new KnowledgeGuardError(
              "MOBILE_FLOW_NOT_FOUND",
              `Mobile flow "${slug}" not found.`,
            );
          }
          return { flow };
        }

        case "save": {
          if (!args.flow || typeof args.flow !== "object" || Array.isArray(args.flow)) {
            throw new Error('INVALID_ARGUMENT: `flow` object is required for action "save"');
          }
          const candidate = {
            ...(args.flow as Record<string, unknown>),
            ...(typeof args.slug === "string" && args.slug.trim().length > 0
              ? { slug: args.slug.trim() }
              : {}),
          };
          const validated = MobileCuaFlowSchema.parse(candidate);
          const expectedVersion =
            typeof args.expectedVersion === "number" && Number.isInteger(args.expectedVersion)
              ? args.expectedVersion
              : undefined;
          return await ctx.knowledge.saveMobileFlow(validated, {
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
        }

        case "delete": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error('INVALID_ARGUMENT: `slug` is required for action "delete"');
          }
          return await ctx.knowledge.deleteMobileFlow(slug);
        }

        case "compile": {
          const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
          const compileParams = MobileCuaFlowCompileParamsSchema.parse({
            deviceId: args.deviceId,
            slug: args.slug,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(typeof args.appId === "string" && args.appId.trim().length > 0
              ? { appId: args.appId.trim() }
              : {}),
            ...(Array.isArray(args.inputFields)
              ? { inputs: args.inputFields }
              : Array.isArray(args.inputs)
                ? { inputs: args.inputs }
                : {}),
            ...(args.maxTrajectoryEntries !== undefined
              ? { maxTrajectoryEntries: args.maxTrajectoryEntries }
              : {}),
            ...(args.assertions !== undefined ? { assertions: args.assertions } : {}),
          });
          const rawCompiled = await callMobileCuaRpcChecked<unknown>(
            targetNodeId,
            "mobile.flow_compile",
            compileParams,
            { timeoutMs: 25_000, deviceId: compileParams.deviceId },
          );
          const compiled = MobileCuaFlowSchema.parse(rawCompiled);
          if (args.save === true) {
            const saved = await ctx.knowledge.saveMobileFlow(compiled);
            return {
              nodeId: targetNodeId,
              flow: saved.flow,
              saved: true,
              path: saved.path,
              commitOid: saved.commitOid,
            };
          }
          return {
            nodeId: targetNodeId,
            flow: compiled,
            saved: false,
          };
        }

        case "run": {
          const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error('INVALID_ARGUMENT: `slug` is required for action "run"');
          }
          const storedFlow = ctx.knowledge.getMobileFlow(slug);
          if (!storedFlow) {
            throw new KnowledgeGuardError(
              "MOBILE_FLOW_NOT_FOUND",
              `Mobile flow "${slug}" not found.`,
            );
          }
          const rawInputs =
            args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
              ? (args.inputs as Record<string, unknown>)
              : undefined;
          const runParams = MobileCuaFlowRunParamsSchema.parse({
            deviceId: args.deviceId,
            flow: storedFlow,
            ...(rawInputs ? { inputs: rawInputs } : {}),
            ...(args.startStepIndex !== undefined ? { startStepIndex: args.startStepIndex } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
            ...(args.snapshotMaxDepth !== undefined
              ? { snapshotMaxDepth: args.snapshotMaxDepth }
              : {}),
            ...(args.snapshotInteractiveOnly !== undefined
              ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
              : {}),
            ...(args.screenshotFormat !== undefined
              ? { screenshotFormat: args.screenshotFormat }
              : {}),
            ...(args.screenshotQuality !== undefined
              ? { screenshotQuality: args.screenshotQuality }
              : {}),
            ...(args.screenshotMaxWidth !== undefined
              ? { screenshotMaxWidth: args.screenshotMaxWidth }
              : {}),
            ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
          });
          const { inlineImage, ...rpcRunParams } = runParams;
          const rpcTimeoutMs = Math.min(
            Math.max((rpcRunParams.timeoutMs ?? 45_000) + 10_000, 35_000),
            75_000,
          );
          try {
            const raw = await callMobileCuaRpcChecked<unknown>(
              targetNodeId,
              "mobile.flow_run",
              rpcRunParams,
              { timeoutMs: rpcTimeoutMs, deviceId: rpcRunParams.deviceId },
            );
            const materialized = materializeRunResult(raw, targetNodeId);
            if (materialized.inlineImage) {
              return buildMcpImageToolResult(materialized.data, materialized.inlineImage, {
                inlineImage,
              });
            }
            return materialized.data;
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const safeMsg = scrubMobileFlowInputsFromErrorMessage(rawMsg, rawInputs);
            if (safeMsg !== rawMsg) {
              const cuaCode = extractMobileCuaErrorCode(err);
              if (cuaCode) throw new MobileCuaHubError(cuaCode, safeMsg);
              throw new Error(safeMsg);
            }
            throw err;
          }
        }

        case "heal": {
          const healParams = MobileCuaFlowHealParamsSchema.parse({
            slug: args.slug,
            ...(args.stepId !== undefined ? { stepId: args.stepId } : {}),
            ...(args.stepIndex !== undefined ? { stepIndex: args.stepIndex } : {}),
            locators: args.locators,
            ...(args.expectedVersion !== undefined
              ? { expectedVersion: args.expectedVersion }
              : {}),
            ...(args.replayRemaining !== undefined
              ? { replayRemaining: args.replayRemaining }
              : {}),
            ...(args.deviceId !== undefined ? { deviceId: args.deviceId } : {}),
            ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
            ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
            ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
          });
          if (healParams.replayRemaining && !healParams.deviceId) {
            throw new Error(
              "INVALID_ARGUMENT: `deviceId` is required when `replayRemaining` is true",
            );
          }

          const existing = ctx.knowledge.getMobileFlow(healParams.slug);
          if (!existing) {
            throw new KnowledgeGuardError(
              "MOBILE_FLOW_NOT_FOUND",
              `Mobile flow "${healParams.slug}" not found.`,
            );
          }
          if (
            healParams.expectedVersion !== undefined &&
            existing.version !== healParams.expectedVersion
          ) {
            throw new KnowledgeGuardError(
              "MOBILE_FLOW_VERSION_CONFLICT",
              `Mobile flow "${healParams.slug}" version conflict: expected v${healParams.expectedVersion}, found v${existing.version}.`,
            );
          }

          const { updatedFlow, healedStepIndex, healedStepId } = applyMobileCuaFlowHealPatch(
            existing,
            {
              stepId: healParams.stepId,
              stepIndex: healParams.stepIndex,
              locators: healParams.locators,
            },
          );

          const saved = await ctx.knowledge.saveMobileFlow(updatedFlow, {
            expectedVersion: existing.version,
            commitMessage: `knowledge(mobile-flow): heal ${existing.slug} step ${healedStepId} (v${existing.version} -> v${updatedFlow.version})`,
          });

          if (!healParams.replayRemaining) {
            return {
              flow: saved.flow,
              healedStepIndex,
              healedStepId,
              path: saved.path,
              commitOid: saved.commitOid,
              replayed: false,
            };
          }

          const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
          const rawInputs = healParams.inputs as Record<string, unknown> | undefined;
          const runParams = MobileCuaFlowRunParamsSchema.parse({
            deviceId: healParams.deviceId!,
            flow: saved.flow,
            startStepIndex: healedStepIndex,
            ...(rawInputs ? { inputs: rawInputs } : {}),
            ...(healParams.finalObserve !== undefined
              ? { finalObserve: healParams.finalObserve }
              : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.snapshotMaxDepth !== undefined
              ? { snapshotMaxDepth: args.snapshotMaxDepth }
              : {}),
            ...(args.snapshotInteractiveOnly !== undefined
              ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
              : {}),
            ...(args.screenshotFormat !== undefined
              ? { screenshotFormat: args.screenshotFormat }
              : {}),
            ...(args.screenshotQuality !== undefined
              ? { screenshotQuality: args.screenshotQuality }
              : {}),
            ...(args.screenshotMaxWidth !== undefined
              ? { screenshotMaxWidth: args.screenshotMaxWidth }
              : {}),
          });
          const rpcTimeoutMs = Math.min(
            Math.max((runParams.timeoutMs ?? 45_000) + 10_000, 35_000),
            75_000,
          );
          try {
            const raw = await callMobileCuaRpcChecked<unknown>(
              targetNodeId,
              "mobile.flow_run",
              runParams,
              { timeoutMs: rpcTimeoutMs, deviceId: runParams.deviceId },
            );
            const materialized = materializeRunResult(raw, targetNodeId);
            const payload = {
              nodeId: targetNodeId,
              flow: saved.flow,
              healedStepIndex,
              healedStepId,
              path: saved.path,
              commitOid: saved.commitOid,
              replayed: true,
              runResult: materialized.data,
            };
            if (materialized.inlineImage) {
              return buildMcpImageToolResult(payload, materialized.inlineImage, {
                inlineImage: healParams.inlineImage,
              });
            }
            return payload;
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const safeMsg = scrubMobileFlowInputsFromErrorMessage(rawMsg, rawInputs);
            if (safeMsg !== rawMsg) {
              const cuaCode = extractMobileCuaErrorCode(err);
              if (cuaCode) throw new MobileCuaHubError(cuaCode, safeMsg);
              throw new Error(safeMsg);
            }
            throw err;
          }
        }

        default:
          throw new Error(
            `INVALID_ARGUMENT: \`action\` must be one of list|get|save|delete|compile|run|heal (got "${action}")`,
          );
      }
    },
    (args) => {
      const action = typeof args.action === "string" ? args.action.trim() : "unknown";
      const slug = typeof args.slug === "string" ? args.slug.trim() : "";
      const inputKeys =
        args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
          ? Object.keys(args.inputs as Record<string, unknown>)
          : [];
      const inputsSummary =
        inputKeys.length > 0 ? `, inputs=[${inputKeys.join(",")} (redacted)]` : "";
      return {
        summary: `Mobile CUA flow ${action}${slug ? ` "${slug}"` : ""}${args.deviceId ? ` on device "${String(args.deviceId)}"` : ""}`,
        commandPreview: `nous_mobile_flow(action=${action}${slug ? `, slug=${slug}` : ""}${args.deviceId ? `, deviceId=${String(args.deviceId)}` : ""}${inputsSummary})`,
        matchedSnippet: `flow:${action}${slug ? `:${slug}` : ""}`,
      };
    },
    {
      resolveLevel: async (args, toolCtx) => {
        // Hard L0 ceiling must never trigger node preflight RPCs
        if (toolCtx.isReadOnlyL0) {
          return { level: "L1" };
        }
        const action = typeof args.action === "string" ? args.action.trim() : "";
        if (action === "list" || action === "get" || action === "save" || action === "delete") {
          return { level: "L1" };
        }
        if (action === "compile") {
          return resolveMobileCuaLevel(args, toolCtx, "read", {
            detail: `flow compile "${typeof args.slug === "string" ? args.slug.trim() : ""}"`,
            validateArgs: () => {
              const slug = typeof args.slug === "string" ? args.slug.trim() : "";
              if (!MOBILE_CUA_FLOW_SLUG_REGEX.test(slug)) {
                throw new Error(
                  `INVALID_ARGUMENT: \`slug\` must match ${MOBILE_CUA_FLOW_SLUG_REGEX.source}`,
                );
              }
            },
          });
        }
        if (action === "run") {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          const inputCount =
            args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
              ? Object.keys(args.inputs as Record<string, unknown>).length
              : 0;
          return resolveMobileCuaLevel(args, toolCtx, "write", {
            detail: `flow run "${slug}" (${inputCount} redacted input${inputCount === 1 ? "" : "s"})`,
            validateArgs: () => {
              if (!MOBILE_CUA_FLOW_SLUG_REGEX.test(slug)) {
                throw new Error(
                  `INVALID_ARGUMENT: \`slug\` must match ${MOBILE_CUA_FLOW_SLUG_REGEX.source}`,
                );
              }
            },
          });
        }
        if (action === "heal") {
          if (args.replayRemaining === true) {
            const slug = typeof args.slug === "string" ? args.slug.trim() : "";
            return resolveMobileCuaLevel(args, toolCtx, "write", {
              detail: `flow heal+replay "${slug}"`,
              validateArgs: () => {
                if (!MOBILE_CUA_FLOW_SLUG_REGEX.test(slug)) {
                  throw new Error(
                    `INVALID_ARGUMENT: \`slug\` must match ${MOBILE_CUA_FLOW_SLUG_REGEX.source}`,
                  );
                }
              },
            });
          }
          return { level: "L1" };
        }
        throw new Error(
          `INVALID_ARGUMENT: \`action\` must be one of list|get|save|delete|compile|run|heal (got "${action}")`,
        );
      },
    },
  );
}
