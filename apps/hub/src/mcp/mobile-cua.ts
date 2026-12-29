import {
  MobileCuaActionNameSchema,
  MobileCuaActionParamsSchema,
  MobileCuaActionResultSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaDevicesResultSchema,
  MobileCuaPlatformSchema,
  MobileCuaPointSpaceSchema,
  MobileCuaPreflightParamsSchema,
  MobileCuaPreflightResultSchema,
  MobileCuaScreenshotParamsSchema,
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
import type { ControlledToolLevelDecision } from "../controlled-tools.js";
import {
  buildMobileCuaApprovalSummary,
  extractMobileCuaErrorCode,
  formatRedactedMobileCuaScript,
  formatRedactedMobileCuaText,
  materializeMobileCuaScreenshot,
  MobileCuaHubError,
  scrubRawMobileTextFromErrorMessage,
} from "../mobile-cua-helpers.js";
import type { MobileCuaRpcMethod } from "../ws/node-bridge.js";

/**
 * Registers the 6 `mobile` (Mobile CUA) MCP tools with shared L0 zero-RPC ceiling,
 * short-TTL `allow_l1`-only preflight cache, per-device L2 scoping, and 15m TTL
 * `ArtifactStore` screenshots (zero raw `base64`).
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
        "Inspect Mobile CUA capabilities on a Node (Android ADB wire protocol, iOS simctl/devicectl/idb, and loopback hot drivers). Defaults to disabled (`MOBILE_CUA_DISABLED`) until opted in.",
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
        "List connected Android/iOS emulators, simulators, and devices on a Node with platform, kind, state, screenSize, foregroundApp, and active driver.",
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
        "Capture a unified password-redacted Mobile Accessibility tree snapshot (@mN refs, optional delta treeDiff & compact filter) for an Android or iOS device.",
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
        "Capture a screenshot of an Android or iOS device. Persists image bytes in Hub ArtifactStore with a 15-minute TTL and returns compact metadata + ArtifactRef (never raw base64).",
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
        },
        required: ["deviceId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const params = MobileCuaScreenshotParamsSchema.parse({
        deviceId: args.deviceId,
        ...(args.format !== undefined ? { format: args.format } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
      });
      const raw = await callMobileCuaRpcChecked<unknown>(
        targetNodeId,
        "mobile.screenshot",
        params,
        { timeoutMs: 30_000, deviceId: params.deviceId },
      );
      return materializeMobileCuaScreenshot(ctx.artifacts, ctx.getBaseUrl(), raw, {
        nodeId: targetNodeId,
        sessionId: toolCtx.sessionId,
      });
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
        "Execute a structured Mobile CUA action (tap, double_tap, long_press, swipe, type_text, press_key, back, home, launch_app, stop_app, open_url) on an Android or iOS device. Password fields are blocked and raw text is never persisted.",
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
          key: { type: "string", description: "Key name or Android keycode for press_key" },
          appId: { type: "string", description: "Android package name or iOS bundle ID for launch_app/stop_app" },
          url: { type: "string", description: "URL to open for open_url (rejects file:/javascript:/data:)" },
          finalObserve: { type: "string", enum: ["delta_snapshot", "snapshot", "screenshot", "none"] },
        },
        required: ["deviceId", "action"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const params = MobileCuaActionParamsSchema.parse({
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
      });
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
          const materializedShot = materializeMobileCuaScreenshot(
            ctx.artifacts,
            ctx.getBaseUrl(),
            parsed.finalScreenshot,
            { nodeId: targetNodeId, sessionId: toolCtx.sessionId },
          );
          const { finalScreenshot: _rawShot, ...rest } = parsed;
          return { nodeId: targetNodeId, ...rest, finalScreenshot: materializedShot };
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
        },
        required: ["deviceId", "script"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveMobileNodeId(args, toolCtx.sessionId);
      const params = MobileCuaScriptParamsSchema.parse({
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
      });
      const rpcTimeoutMs = Math.min(Math.max(params.timeoutMs + 10_000, 35_000), 75_000);
      const raw = await callMobileCuaRpcChecked<unknown>(
        targetNodeId,
        "mobile.script",
        params,
        { timeoutMs: rpcTimeoutMs, deviceId: params.deviceId },
      );
      const parsed = MobileCuaScriptResultSchema.parse(raw);
      if (parsed.finalScreenshot) {
        const materializedShot = materializeMobileCuaScreenshot(
          ctx.artifacts,
          ctx.getBaseUrl(),
          parsed.finalScreenshot,
          { nodeId: targetNodeId, sessionId: toolCtx.sessionId },
        );
        const { finalScreenshot: _rawShot, ...rest } = parsed;
        return { nodeId: targetNodeId, ...rest, finalScreenshot: materializedShot };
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
}
