import { KnowledgeGuardError, redactSecrets } from "@nous/knowledge";
import {
  DESKTOP_CUA_FLOW_SLUG_REGEX,
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaFinalObserveSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowHealParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaFlowRunResultSchema,
  DesktopCuaFlowSchema,
  DesktopCuaFocusPolicySchema,
  DesktopCuaPointSpaceSchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaPreflightResultSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaScriptResultSchema,
  DesktopCuaScrollDirectionSchema,
  DesktopCuaSnapshotFilterSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaSnapshotResultSchema,
  DesktopCuaWindowsParamsSchema,
  DesktopCuaWindowsResultSchema,
  type DesktopCuaActionResult,
  type DesktopCuaAppsResult,
  type DesktopCuaCapabilities,
  type DesktopCuaErrorCode,
  type DesktopCuaOperation,
  type DesktopCuaPreflightResult,
  type DesktopCuaSnapshotResult,
  type DesktopCuaWindowsResult,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  buildMcpImageToolResult,
  createMcpRichToolResult,
  MCP_INLINE_IMAGE_MAX_BYTES,
  type ControlledToolLevelDecision,
  type McpToolContentBlock,
} from "../controlled-tools.js";
import {
  applyDesktopCuaFlowHealPatch,
  buildDesktopCuaApprovalSummary,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  formatRedactedDesktopCuaScript,
  formatRedactedDesktopCuaText,
  scrubFlowInputsFromErrorMessage,
  scrubRawTextFromErrorMessage,
  summarizeDesktopCuaFlow,
} from "../desktop-cua-helpers.js";
import type { DesktopCuaRpcMethod } from "../ws/node-bridge.js";

/**
 * Registers the 14 `computer` (Native Desktop CUA) MCP tools with shared
 * L0 zero-RPC ceiling, short-TTL `allow_l1`-only preflight cache, monotonic
 * `resolveDesktopCuaLevel`, and per-app L2 scoping.
 */
export function registerDesktopCuaMcpTools(ctx: HubContext): void {
  const resolveComputerNodeId = (args: Record<string, unknown>, sessionId: string): string => {
    const sess = ctx.orchestrator.getSession(sessionId);
    const explicit =
      typeof args.nodeId === "string" && args.nodeId.trim().length > 0 ? args.nodeId.trim() : "";
    const targetNodeId = explicit || sess?.nodeId || "";
    if (!targetNodeId) {
      throw new Error("NODE_REQUIRED: Unable to determine target nodeId for computer tool");
    }
    return targetNodeId;
  };

  const callDesktopCuaRpcChecked = async <T = unknown>(
    nodeId: string,
    method: DesktopCuaRpcMethod,
    params: unknown,
    opts?: { timeoutMs?: number; windowId?: string },
  ): Promise<T> => {
    try {
      return await ctx.nodeBridge.callDesktopCuaRpc<T>(nodeId, method, params, {
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
    } catch (err) {
      ctx.desktopCuaPreflightCache.invalidateOnError(err, nodeId, opts?.windowId);
      throw err;
    }
  };

  const desktopCuaPointInputSchema = {
    type: "object",
    properties: {
      x: { type: "number" },
      y: { type: "number" },
      space: { type: "string", enum: [...DesktopCuaPointSpaceSchema.options] },
      screenshotId: { type: "string" },
    },
    required: ["x", "y", "space"],
  };

  const desktopCuaCropInputSchema = {
    type: "object",
    description:
      "Optional sub-region zoom crop applied AFTER password bitmap redaction and BEFORE JPEG/PNG encoding; returns cropBoundsLogical for accurate follow-up image_px clicks.",
    properties: {
      x: { type: "number" },
      y: { type: "number" },
      width: { type: "number", exclusiveMinimum: 0 },
      height: { type: "number", exclusiveMinimum: 0 },
      space: { type: "string", enum: [...DesktopCuaPointSpaceSchema.options] },
      screenshotId: { type: "string" },
    },
    required: ["x", "y", "width", "height", "space"],
  };

  const resolveDesktopCuaLevel = async (
    args: Record<string, unknown>,
    toolCtx: { sessionId: string; isReadOnlyL0: boolean },
    operation: DesktopCuaOperation,
    opts?: { detail?: string; validateArgs?: () => void; targetKind?: "window" | "app" },
  ): Promise<ControlledToolLevelDecision> => {
    // Hard L0 ceiling must never trigger node preflight RPCs; ControlledToolGateway blocks L1/L2 for L0.
    if (toolCtx.isReadOnlyL0) {
      return { level: "L1" };
    }
    opts?.validateArgs?.();
    const targetKind = opts?.targetKind ?? "window";
    const windowId =
      targetKind === "window" && typeof args.windowId === "string" ? args.windowId.trim() : "";
    const appId =
      typeof args.appId === "string" && args.appId.trim().length > 0 ? args.appId.trim() : undefined;
    if (targetKind === "app") {
      if (!appId) {
        throw new Error("INVALID_ARGUMENT: `appId` must be a non-empty string");
      }
    } else if (!windowId) {
      throw new Error("INVALID_ARGUMENT: `windowId` must be a non-empty string");
    }
    const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
    const connectionGen = ctx.nodeBridge.getNodeConnectionGeneration?.(targetNodeId);

    // Strictly fail-closed `allow_l1`-only window preflight cache (NEVER caches `launch_app`,
    // `require_l2`, `deny`, or sensitive app categories; auto-invalidates on reconnect/TTL/error).
    let preflight: DesktopCuaPreflightResult | undefined;
    if (targetKind === "window" && connectionGen !== undefined) {
      const cached = ctx.desktopCuaPreflightCache.get(
        targetNodeId,
        connectionGen,
        windowId,
        operation,
      );
      if (cached) {
        ctx.nodeBridge.assertDesktopCuaTransportAllowed(targetNodeId);
        preflight = cached;
      }
    }

    if (!preflight) {
      const preflightParams = DesktopCuaPreflightParamsSchema.parse(
        targetKind === "app"
          ? { appId, operation }
          : {
              windowId,
              ...(appId ? { appId } : {}),
              operation,
            },
      );
      const rawPreflight = await callDesktopCuaRpcChecked<unknown>(
        targetNodeId,
        "computer.preflight",
        preflightParams,
        { timeoutMs: 20_000, ...(windowId ? { windowId } : {}) },
      );
      preflight = DesktopCuaPreflightResultSchema.parse(rawPreflight);

      if (targetKind === "window" && connectionGen !== undefined) {
        const currentGen = ctx.nodeBridge.getNodeConnectionGeneration?.(targetNodeId);
        if (currentGen === connectionGen) {
          ctx.desktopCuaPreflightCache.set(
            targetNodeId,
            connectionGen,
            windowId,
            operation,
            preflight,
          );
        }
      }
    }

    if (preflight.policyDecision === "deny" || !preflight.allowed) {
      if (windowId) {
        ctx.desktopCuaPreflightCache.invalidateWindow(targetNodeId, windowId);
      }
      const reason: DesktopCuaErrorCode = preflight.reason ?? "APP_NOT_ALLOWLISTED";
      const targetLabel = preflight.app?.appId ?? (targetKind === "app" ? appId! : windowId);
      throw new DesktopCuaHubError(reason, `Desktop CUA ${operation} blocked for "${targetLabel}"`, {
        ...(windowId ? { windowId } : {}),
        ...(preflight.app?.appId ? { appId: preflight.app.appId } : appId ? { appId } : {}),
      });
    }

    if (preflight.policyDecision === "allow_l1") {
      return { level: "L1" };
    }

    const verifiedAppId = preflight.app?.appId?.trim() || "unknown";
    const sensitiveCategory = preflight.app?.sensitiveCategory ?? "none";
    const isBenignLaunchApp =
      targetKind === "app" &&
      verifiedAppId !== "unknown" &&
      sensitiveCategory === "none";
    return {
      level: "L2",
      approvalScopeKey: verifiedAppId,
      // For `nous_computer_launch_app` targeting non-sensitive, non-denylisted apps,
      // escalate as Soft L2 (`denyAllowSession: false`) so `allow_session`/`allow_tree`
      // and Bot/Node `ruleOverrides["hub_tool:nous_computer_launch_app"]` work cleanly;
      // sensitive categories (terminal, system_settings, etc.) remain strictly Hard L2.
      denyAllowSession: isBenignLaunchApp
        ? false
        : preflight.denyAllowSession || verifiedAppId === "unknown",
      summary: buildDesktopCuaApprovalSummary({
        operation,
        appId: verifiedAppId,
        windowTitle: preflight.windowTitle,
        ...(opts?.detail ? { detail: opts.detail } : {}),
      }),
    };
  };

  // 1. L1: Query Desktop CUA capabilities & permission state on a Node
  ctx.tools.registerTool(
    {
      name: "nous_computer_capabilities",
      description:
        "Inspect Native Desktop CUA capabilities, OS helper availability, session lock state, and Accessibility/Screen Recording permissions on a Node (defaults to caller session's Node).",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          refresh: { type: "boolean", description: "Re-probe live Desktop CUA capabilities" },
        },
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const params = DesktopCuaCapabilitiesParamsSchema.parse({
        ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaCapabilities>(
        targetNodeId,
        "computer.capabilities",
        params,
        { timeoutMs: 15_000 },
      );
      const caps = DesktopCuaCapabilitiesSchema.parse(raw);
      return { nodeId: targetNodeId, ...caps };
    },
  );

  // 2. L1: List running desktop applications with verified OS identities
  ctx.tools.registerTool(
    {
      name: "nous_computer_apps",
      description:
        "List running desktop applications with OS-verified identities (bundleId / canonical executablePath / PID) on a Node.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          includeBackground: {
            type: "boolean",
            description: "Include background apps without visible windows",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const params = DesktopCuaAppsParamsSchema.parse({
        ...(args.includeBackground !== undefined
          ? { includeBackground: args.includeBackground }
          : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaAppsResult>(
        targetNodeId,
        "computer.apps",
        params,
        { timeoutMs: 20_000 },
      );
      const parsed = DesktopCuaAppsResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
  );

  // 3. L1: List desktop windows (optionally filtered by appId)
  ctx.tools.registerTool(
    {
      name: "nous_computer_windows",
      description:
        "List open desktop windows with OS-verified app identities, logical bounds, DPI scale, and focus/elevation state.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          appId: { type: "string", description: "Optional verified appId / bundleId filter" },
          includeMinimized: {
            type: "boolean",
            description: "Include minimized windows (default true)",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const params = DesktopCuaWindowsParamsSchema.parse({
        ...(typeof args.appId === "string" && args.appId.trim().length > 0
          ? { appId: args.appId.trim() }
          : {}),
        ...(args.includeMinimized !== undefined ? { includeMinimized: args.includeMinimized } : {}),
      });
      const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaWindowsResult>(
        targetNodeId,
        "computer.windows",
        params,
        { timeoutMs: 20_000 },
      );
      const parsed = DesktopCuaWindowsResultSchema.parse(raw);
      return {
        nodeId: targetNodeId,
        windows: parsed.windows.map((w) => ({
          ...w,
          title: redactSecrets(w.title),
        })),
      };
    },
  );

  // 4. L1 / per-app L2: Capture redacted Accessibility tree snapshot (optional delta treeDiff)
  ctx.tools.registerTool(
    {
      name: "nous_computer_snapshot",
      description:
        "Read a password-redacted Accessibility tree snapshot (with @uN element refs and optional delta treeDiff) for a desktop window. Allowlisted apps run at L1; unlisted apps escalate to per-app L2 approval or are denied.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId from nous_computer_windows" },
          maxDepth: { type: "integer", minimum: 1, maximum: 16 },
          interactiveOnly: { type: "boolean" },
          delta: { type: "boolean" },
          baseSnapshotId: { type: "string" },
          filter: {
            type: "object",
            properties: {
              role: { type: "string" },
              nameContains: { type: "string" },
              maxNodes: { type: "integer", minimum: 1, maximum: 500 },
            },
          },
        },
        required: ["windowId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const filter =
        args.filter !== undefined ? DesktopCuaSnapshotFilterSchema.parse(args.filter) : undefined;
      const params = DesktopCuaSnapshotParamsSchema.parse({
        windowId: args.windowId,
        ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
        ...(args.interactiveOnly !== undefined ? { interactiveOnly: args.interactiveOnly } : {}),
        ...(args.delta !== undefined ? { delta: args.delta } : {}),
        ...(typeof args.baseSnapshotId === "string" && args.baseSnapshotId.trim().length > 0
          ? { baseSnapshotId: args.baseSnapshotId.trim() }
          : {}),
        ...(filter ? { filter } : {}),
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaSnapshotResult>(
        targetNodeId,
        "computer.snapshot",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaSnapshotResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => ({
      summary: `Capture Desktop CUA accessibility snapshot of window "${String(args.windowId ?? "")}"`,
      commandPreview: `nous_computer_snapshot(windowId=${String(args.windowId ?? "")}, interactiveOnly=${String(args.interactiveOnly ?? true)}, delta=${String(args.delta ?? false)})`,
      matchedSnippet: `windowId=${String(args.windowId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) => resolveDesktopCuaLevel(args, toolCtx, "read"),
    },
  );

  // 5. L1 / per-app L2: Capture password-masked window screenshot stored in ArtifactStore (15m TTL, zero raw base64)
  ctx.tools.registerTool(
    {
      name: "nous_computer_screenshot",
      description:
        "Capture a password-masked screenshot of a desktop window (with optional `crop` region zoom). Stores image bytes in Hub ArtifactStore with a 15-minute TTL and returns compact metadata + ArtifactRef (never raw base64 in JSON), plus an inline MCP image content block compacted to <= 512 KiB by default (`inlineImage !== false`).",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId from nous_computer_windows" },
          annotated: {
            type: "boolean",
            description: "Overlay @uN element labels after password redaction",
          },
          format: { type: "string", enum: ["jpeg", "png"] },
          quality: { type: "integer", minimum: 30, maximum: 95 },
          maxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          crop: desktopCuaCropInputSchema,
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block compacted to <= 512 KiB (default true; pass false to allow full-size ArtifactRef up to 4 MiB)",
          },
        },
        required: ["windowId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const parsedArgs = DesktopCuaScreenshotParamsSchema.parse({
        windowId: args.windowId,
        ...(args.annotated !== undefined ? { annotated: args.annotated } : {}),
        ...(args.format !== undefined ? { format: args.format } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
        ...(args.crop !== undefined ? { crop: args.crop } : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...rpcBase } = parsedArgs;
      const rpcParams = inlineImage === false ? { ...rpcBase, inlineImage: false } : rpcBase;
      const raw = await callDesktopCuaRpcChecked<unknown>(
        targetNodeId,
        "computer.screenshot",
        rpcParams,
        { timeoutMs: 30_000, windowId: rpcParams.windowId },
      );
      const rawShot = DesktopCuaScreenshotResultSchema.parse(raw);
      const materialized = {
        ...ctx.services.browser.materializeDesktopCuaScreenshot(rawShot, {
          nodeId: targetNodeId,
          sessionId: toolCtx.sessionId,
        }),
        ...(rawShot.cropBoundsLogical ? { cropBoundsLogical: rawShot.cropBoundsLogical } : {}),
      };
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
      summary: `Capture Desktop CUA screenshot of window "${String(args.windowId ?? "")}"`,
      commandPreview: `nous_computer_screenshot(windowId=${String(args.windowId ?? "")}, annotated=${String(args.annotated ?? false)}, format=${String(args.format ?? "jpeg")})`,
      matchedSnippet: `windowId=${String(args.windowId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) => resolveDesktopCuaLevel(args, toolCtx, "screenshot"),
    },
  );

  // 6. L1 / per-app L2: Click (left / double / right) on an element ref or image/normalized point
  ctx.tools.registerTool(
    {
      name: "nous_computer_click",
      description:
        "Click (left, double, or right) a desktop UI element by @uN target ref or screenshot/window coordinates. Prefer `nous_computer_script` to batch 2+ sequential UI steps on the same window in 1 RPC.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
          target: {
            type: "string",
            description: "Element ref (e.g. '@u1') from nous_computer_snapshot",
          },
          snapshotId: {
            type: "string",
            description: "Snapshot ID used for element freshness validation",
          },
          point: desktopCuaPointInputSchema,
          button: { type: "string", enum: ["left", "double", "right"] },
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
        },
        required: ["windowId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const rawButton = typeof args.button === "string" ? args.button.trim() : "left";
      let action: "click" | "double_click" | "right_click";
      if (rawButton === "left" || rawButton === "") {
        action = "click";
      } else if (rawButton === "double") {
        action = "double_click";
      } else if (rawButton === "right") {
        action = "right_click";
      } else {
        throw new Error(
          `INVALID_ARGUMENT: \`button\` must be "left", "double", or "right" (got "${rawButton}")`,
        );
      }
      const target =
        typeof args.target === "string" && args.target.trim().length > 0
          ? args.target.trim()
          : undefined;
      if (!target && args.point === undefined) {
        throw new Error("INVALID_ARGUMENT: `nous_computer_click` requires either `target` or `point`");
      }
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action,
        ...(target ? { target } : {}),
        ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
          ? { snapshotId: args.snapshotId.trim() }
          : {}),
        ...(args.point !== undefined ? { point: args.point } : {}),
        ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => {
      const btn =
        typeof args.button === "string" && args.button.trim() ? args.button.trim() : "left";
      const target =
        typeof args.target === "string" && args.target.trim() ? args.target.trim() : "point";
      return {
        summary: `Desktop CUA click (${btn}) on window "${String(args.windowId ?? "")}" (${target})`,
        commandPreview: `nous_computer_click(windowId=${String(args.windowId ?? "")}, button=${btn}, target=${target})`,
        matchedSnippet: `click:${btn}:${target}`,
      };
    },
    {
      resolveLevel: (args, toolCtx) =>
        resolveDesktopCuaLevel(args, toolCtx, "write", {
          validateArgs: () => {
            const rawButton = typeof args.button === "string" ? args.button.trim() : "left";
            if (
              rawButton !== "" &&
              rawButton !== "left" &&
              rawButton !== "double" &&
              rawButton !== "right"
            ) {
              throw new Error(
                `INVALID_ARGUMENT: \`button\` must be "left", "double", or "right" (got "${rawButton}")`,
              );
            }
            const hasTarget = typeof args.target === "string" && args.target.trim().length > 0;
            if (!hasTarget && args.point === undefined) {
              throw new Error(
                "INVALID_ARGUMENT: `nous_computer_click` requires either `target` or `point`",
              );
            }
          },
        }),
    },
  );

  // 7. L1 / per-app L2: Type or set text into a non-password UI field (raw text redacted everywhere)
  ctx.tools.registerTool(
    {
      name: "nous_computer_type_text",
      description:
        "Type or set text in a non-password desktop UI control (`type_text` or `set_value`). Password fields are blocked (`PASSWORD_FIELD_BLOCKED`) and raw text is never written to approval summaries or SQLite logs. Prefer `nous_computer_script` when chaining click + type + submit on one window.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
          target: { type: "string", description: "Optional @uN target element ref" },
          snapshotId: {
            type: "string",
            description: "Optional snapshotId for element freshness validation",
          },
          text: {
            type: "string",
            description: "Text to type or set (redacted in summaries and logs)",
          },
          mode: { type: "string", enum: ["type_text", "set_value"] },
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
        },
        required: ["windowId", "text"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      if (typeof args.text !== "string") {
        throw new Error("INVALID_ARGUMENT: `text` must be a string");
      }
      const rawMode = typeof args.mode === "string" ? args.mode.trim() : "type_text";
      let action: "type_text" | "set_value";
      if (rawMode === "type_text" || rawMode === "") {
        action = "type_text";
      } else if (rawMode === "set_value") {
        action = "set_value";
      } else {
        throw new Error(
          `INVALID_ARGUMENT: \`mode\` must be "type_text" or "set_value" (got "${rawMode}")`,
        );
      }
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action,
        ...(typeof args.target === "string" && args.target.trim().length > 0
          ? { target: args.target.trim() }
          : {}),
        ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
          ? { snapshotId: args.snapshotId.trim() }
          : {}),
        text: args.text,
        ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
      });
      try {
        const raw = await ctx.nodeBridge.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = scrubRawTextFromErrorMessage(rawMsg, args.text);
        if (safeMsg !== rawMsg) {
          const cuaCode = extractDesktopCuaErrorCode(err);
          if (cuaCode) {
            throw new DesktopCuaHubError(cuaCode, safeMsg);
          }
          throw new Error(safeMsg);
        }
        throw err;
      }
    },
    (args) => {
      const mode = args.mode === "set_value" ? "set_value" : "type_text";
      const textLen = typeof args.text === "string" ? args.text.length : 0;
      const redactedText = formatRedactedDesktopCuaText(textLen);
      const target =
        typeof args.target === "string" && args.target.trim().length > 0 ? args.target.trim() : "";
      return {
        summary: `Desktop CUA ${mode} on window "${String(args.windowId ?? "")}": ${redactedText}`,
        commandPreview: `nous_computer_type_text(windowId=${String(args.windowId ?? "")}${target ? `, target=${target}` : ""}, mode=${mode}, text=${redactedText})`,
        matchedSnippet: redactedText,
      };
    },
    {
      resolveLevel: (args, toolCtx) => {
        const mode = args.mode === "set_value" ? "set_value" : "type_text";
        const textLen = typeof args.text === "string" ? args.text.length : 0;
        return resolveDesktopCuaLevel(args, toolCtx, "write", {
          detail: `${mode} ${formatRedactedDesktopCuaText(textLen)}`,
          validateArgs: () => {
            if (typeof args.text !== "string") {
              throw new Error("INVALID_ARGUMENT: `text` must be a string");
            }
            const rawMode = typeof args.mode === "string" ? args.mode.trim() : "type_text";
            if (rawMode !== "" && rawMode !== "type_text" && rawMode !== "set_value") {
              throw new Error(
                `INVALID_ARGUMENT: \`mode\` must be "type_text" or "set_value" (got "${rawMode}")`,
              );
            }
          },
        });
      },
    },
  );

  // 8. L1 / per-app L2: Press a key or key chord in a desktop window
  ctx.tools.registerTool(
    {
      name: "nous_computer_press_key",
      description:
        "Send a keyboard key or shortcut chord (e.g. ['Enter'] or ['Meta', 's']) to a desktop window. Prefer `nous_computer_script` to batch key chords with click/wait/verify steps in 1 RPC.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
          keys: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 8,
            description: "Key names / modifiers (1..8 items)",
          },
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
        },
        required: ["windowId", "keys"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      if (
        !Array.isArray(args.keys) ||
        args.keys.length === 0 ||
        args.keys.length > 8 ||
        args.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
      ) {
        throw new Error("INVALID_ARGUMENT: `keys` must be a non-empty array of 1..8 key strings");
      }
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action: "press_key",
        keys: args.keys,
        ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => {
      const keysPreview = Array.isArray(args.keys)
        ? args.keys.map((k) => String(k)).slice(0, 8).join("+")
        : "";
      return {
        summary: `Desktop CUA press_key (${keysPreview}) on window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_press_key(windowId=${String(args.windowId ?? "")}, keys=[${keysPreview}])`,
        matchedSnippet: keysPreview || "press_key",
      };
    },
    {
      resolveLevel: (args, toolCtx) =>
        resolveDesktopCuaLevel(args, toolCtx, "write", {
          validateArgs: () => {
            if (
              !Array.isArray(args.keys) ||
              args.keys.length === 0 ||
              args.keys.length > 8 ||
              args.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
            ) {
              throw new Error(
                "INVALID_ARGUMENT: `keys` must be a non-empty array of 1..8 key strings",
              );
            }
          },
        }),
    },
  );

  // 9. L1 / per-app L2: Scroll within a desktop window or element
  ctx.tools.registerTool(
    {
      name: "nous_computer_scroll",
      description:
        "Scroll a desktop window or target element in a given direction. Prefer `nous_computer_script` when combining scroll + inspect/click steps in 1 RPC.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
          target: { type: "string", description: "Optional @uN target element ref" },
          snapshotId: { type: "string" },
          point: desktopCuaPointInputSchema,
          direction: { type: "string", enum: [...DesktopCuaScrollDirectionSchema.options] },
          amount: { type: "integer", minimum: 1, maximum: 20_000 },
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
        },
        required: ["windowId", "direction"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const dirParsed = DesktopCuaScrollDirectionSchema.safeParse(args.direction);
      if (!dirParsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: \`direction\` must be one of ${DesktopCuaScrollDirectionSchema.options.join(", ")}`,
        );
      }
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action: "scroll",
        ...(typeof args.target === "string" && args.target.trim().length > 0
          ? { target: args.target.trim() }
          : {}),
        ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
          ? { snapshotId: args.snapshotId.trim() }
          : {}),
        ...(args.point !== undefined ? { point: args.point } : {}),
        direction: dirParsed.data,
        ...(args.amount !== undefined ? { amount: args.amount } : {}),
        ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => ({
      summary: `Desktop CUA scroll (${String(args.direction ?? "")}) on window "${String(args.windowId ?? "")}"`,
      commandPreview: `nous_computer_scroll(windowId=${String(args.windowId ?? "")}, direction=${String(args.direction ?? "")}, amount=${String(args.amount ?? "default")})`,
      matchedSnippet: `scroll:${String(args.direction ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) =>
        resolveDesktopCuaLevel(args, toolCtx, "write", {
          validateArgs: () => {
            if (!DesktopCuaScrollDirectionSchema.safeParse(args.direction).success) {
              throw new Error(
                `INVALID_ARGUMENT: \`direction\` must be one of ${DesktopCuaScrollDirectionSchema.options.join(", ")}`,
              );
            }
          },
        }),
    },
  );

  // 10. L1 / per-app L2: Bring a desktop window to the foreground
  ctx.tools.registerTool(
    {
      name: "nous_computer_focus",
      description: "Focus / bring a desktop window to the foreground.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
        },
        required: ["windowId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action: "focus",
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 20_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => ({
      summary: `Desktop CUA focus window "${String(args.windowId ?? "")}"`,
      commandPreview: `nous_computer_focus(windowId=${String(args.windowId ?? "")})`,
      matchedSnippet: `focus:${String(args.windowId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) => resolveDesktopCuaLevel(args, toolCtx, "write"),
    },
  );

  // 11. L1 / per-app L2: Move and/or resize a desktop window
  ctx.tools.registerTool(
    {
      name: "nous_computer_move_resize",
      description: "Move and/or resize a desktop window to the specified logical bounds.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target windowId" },
          bounds: {
            type: "object",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number", minimum: 0 },
              height: { type: "number", minimum: 0 },
            },
            required: ["x", "y", "width", "height"],
          },
        },
        required: ["windowId", "bounds"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      if (!args.bounds || typeof args.bounds !== "object" || Array.isArray(args.bounds)) {
        throw new Error(
          "INVALID_ARGUMENT: `bounds` must be an object with { x, y, width, height }",
        );
      }
      const params = DesktopCuaActionParamsSchema.parse({
        windowId: args.windowId,
        action: "move_resize",
        bounds: args.bounds,
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 20_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => ({
      summary: `Desktop CUA move_resize window "${String(args.windowId ?? "")}"`,
      commandPreview: `nous_computer_move_resize(windowId=${String(args.windowId ?? "")}, bounds=${JSON.stringify(args.bounds ?? {})})`,
      matchedSnippet: `move_resize:${String(args.windowId ?? "")}`,
    }),
    {
      resolveLevel: (args, toolCtx) =>
        resolveDesktopCuaLevel(args, toolCtx, "write", {
          validateArgs: () => {
            if (!args.bounds || typeof args.bounds !== "object" || Array.isArray(args.bounds)) {
              throw new Error(
                "INVALID_ARGUMENT: `bounds` must be an object with { x, y, width, height }",
              );
            }
          },
        }),
    },
  );

  // 12. L1 / per-app L2: Launch a desktop application by appId (app name / Bundle ID / .desktop ID / executable path)
  ctx.tools.registerTool(
    {
      name: "nous_computer_launch_app",
      description:
        "Launch a desktop application by appId (app name, macOS Bundle ID, Linux .desktop ID, or executable path). Allowlisted apps with allowWrite=true run at L1; unlisted or read-only allowlisted apps escalate to per-app L2 approval or are denied; hard-denylisted apps are unconditionally blocked.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          appId: {
            type: "string",
            description:
              "Target application identifier to launch (app name, macOS Bundle ID, Linux .desktop ID, or executable path)",
          },
        },
        required: ["appId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const appId = typeof args.appId === "string" ? args.appId.trim() : "";
      if (!appId) {
        throw new Error("INVALID_ARGUMENT: `appId` must be a non-empty string");
      }
      const params = DesktopCuaActionParamsSchema.parse({
        action: "launch_app",
        appId,
      });
      const raw = await callDesktopCuaRpcChecked<DesktopCuaActionResult>(
        targetNodeId,
        "computer.action",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      const parsed = DesktopCuaActionResultSchema.parse(raw);
      return { nodeId: targetNodeId, ...parsed };
    },
    (args) => {
      const safeAppId = typeof args.appId === "string" ? args.appId.trim() : "";
      return {
        summary: `Desktop CUA launch_app "${safeAppId}"`,
        commandPreview: `nous_computer_launch_app(appId=${safeAppId})`,
        matchedSnippet: `launch_app:${safeAppId}`,
      };
    },
    {
      resolveLevel: (args, toolCtx) =>
        resolveDesktopCuaLevel(args, toolCtx, "write", {
          targetKind: "app",
          detail: "launch_app",
        }),
    },
  );

  // 13. L1 / per-app L2: Sandboxed single-window Code-Mode Desktop CUA script runner
  ctx.tools.registerTool(
    {
      name: "nous_computer_script",
      description: [
        "Execute a multi-step single-window Native Desktop CUA JS async script in 1 RPC (isolated Worker+VM sandbox, physical human-input preemption -> HUMAN_INPUT_PREEMPTED, structured partial-failure logs + recoverySnapshot).",
        "win.* API cheat sheet (positional or object args; typos raise hints):",
        "- win.snapshot({ maxDepth?, interactiveOnly?, delta?, filter? }) | win.find(q) | win.exists(q)",
        "- win.waitFor({ role?, name?, nameContains?, gone?, timeoutMs?, pollMs? })",
        "- win.click('@u3' | { target?, point?, focusPolicy? }) | win.doubleClick(...) | win.rightClick(...) | win.clickMatch(q)",
        "- win.typeText('@u2', 'hi') | win.typeText({ target?, text, focusPolicy? }) | win.setValue('@u2', 'hi')",
        "- win.pressKey('Enter' | ['Meta','s'] | { keys }) | win.scroll('down', 400) | win.focus() | win.moveResize({ x, y, width, height })",
        "- win.screenshot({ crop?, label?, maxWidth?, quality? }) (max 3 keyframes/script, <=512 KiB inline) | win.assert(condOrQuery, msg?) | win.sleep(ms)",
        "Example: await win.clickMatch({ role: 'button', nameContains: 'Search' }); await win.typeText('hello'); await win.pressKey('Enter'); await win.assert({ nameContains: 'Results', timeoutMs: 2000 }); await win.screenshot({ label: 'after-search' });",
        "Raw script & typed inputs are redacted everywhere; screenshots materialize as 15m TTL ArtifactRefs + inline MCP images (zero raw base64).",
      ].join("\n"),
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: { type: "string", description: "Target single windowId from nous_computer_windows" },
          script: {
            type: "string",
            minLength: 1,
            maxLength: 16_384,
            description:
              "Async JS function body receiving `win` (Proxy with typo hints + positional/object args) and `log(...)` (redacted from summaries/logs)",
          },
          maxOps: { type: "integer", minimum: 1, maximum: 80 },
          timeoutMs: { type: "integer", minimum: 1_000, maximum: 60_000 },
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          finalObserve: { type: "string", enum: [...DesktopCuaFinalObserveSchema.unwrap().options] },
          screenshotFormat: { type: "string", enum: ["jpeg", "png"] },
          screenshotQuality: { type: "integer", minimum: 30, maximum: 95 },
          screenshotMaxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          snapshotMaxDepth: { type: "integer", minimum: 1, maximum: 16 },
          snapshotInteractiveOnly: { type: "boolean" },
          inlineImage: {
            type: "boolean",
            description:
              "Emit native MCP image content blocks for win.screenshot() keyframes and finalObserve='screenshot' when <= 512 KiB (default true)",
          },
        },
        required: ["windowId", "script"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      if (typeof args.script !== "string" || args.script.trim().length === 0) {
        throw new Error("INVALID_ARGUMENT: `script` must be a non-empty string");
      }
      const parsedParams = DesktopCuaScriptParamsSchema.parse({
        windowId: args.windowId,
        script: args.script,
        ...(args.maxOps !== undefined ? { maxOps: args.maxOps } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
        ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
        ...(args.screenshotFormat !== undefined ? { screenshotFormat: args.screenshotFormat } : {}),
        ...(args.screenshotQuality !== undefined
          ? { screenshotQuality: args.screenshotQuality }
          : {}),
        ...(args.screenshotMaxWidth !== undefined
          ? { screenshotMaxWidth: args.screenshotMaxWidth }
          : {}),
        ...(args.snapshotMaxDepth !== undefined ? { snapshotMaxDepth: args.snapshotMaxDepth } : {}),
        ...(args.snapshotInteractiveOnly !== undefined
          ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
          : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...params } = parsedParams;
      const rpcTimeoutMs = Math.min(Math.max((params.timeoutMs ?? 25_000) + 10_000, 35_000), 75_000);
      const raw = await callDesktopCuaRpcChecked<unknown>(
        targetNodeId,
        "computer.script",
        params,
        { timeoutMs: rpcTimeoutMs, windowId: params.windowId },
      );
      const parsed = DesktopCuaScriptResultSchema.parse(raw);

      const extraImages: McpToolContentBlock[] = [];
      const inlineNotes: string[] = [];

      const materializeShotAndCollectInline = (
        rawShot: NonNullable<typeof parsed.finalScreenshot>,
        label?: string,
      ) => {
        const materialized = {
          ...ctx.services.browser.materializeDesktopCuaScreenshot(rawShot, {
            nodeId: targetNodeId,
            sessionId: toolCtx.sessionId,
          }),
          ...(rawShot.cropBoundsLogical ? { cropBoundsLogical: rawShot.cropBoundsLogical } : {}),
        };
        if (inlineImage !== false) {
          if (materialized.byteSize <= MCP_INLINE_IMAGE_MAX_BYTES) {
            extraImages.push({
              type: "image",
              data: rawShot.base64,
              mimeType: rawShot.mimeType || "image/jpeg",
            });
          } else {
            inlineNotes.push(
              `${label ? `Keyframe "${label}"` : "Screenshot"} omitted from inline image (${materialized.byteSize} bytes exceeds ${MCP_INLINE_IMAGE_MAX_BYTES} byte inline limit); fetch via artifact.downloadUrl.`,
            );
          }
        }
        return materialized;
      };

      const {
        finalScreenshot: rawFinalShot,
        keyframes: rawKeyframes,
        ...rest
      } = parsed;

      const materializedKeyframes = rawKeyframes?.map((kf) => ({
        ...(kf.label ? { label: kf.label } : {}),
        screenshot: materializeShotAndCollectInline(kf.screenshot, kf.label),
      }));

      const materializedFinalScreenshot = rawFinalShot
        ? materializeShotAndCollectInline(rawFinalShot)
        : undefined;

      const responseData: Record<string, unknown> = {
        nodeId: targetNodeId,
        ...rest,
        ...(materializedKeyframes && materializedKeyframes.length > 0
          ? { keyframes: materializedKeyframes }
          : {}),
        ...(materializedFinalScreenshot ? { finalScreenshot: materializedFinalScreenshot } : {}),
        ...(inlineNotes.length > 0 ? { inlineImageNote: inlineNotes.join(" ") } : {}),
      };

      if (extraImages.length > 0) {
        return createMcpRichToolResult(responseData, extraImages);
      }
      return responseData;
    },
    (args) => {
      const scriptLen = typeof args.script === "string" ? args.script.length : 0;
      const redactedScript = formatRedactedDesktopCuaScript(scriptLen);
      const finalObserve =
        typeof args.finalObserve === "string" && args.finalObserve.trim().length > 0
          ? args.finalObserve.trim()
          : "delta_snapshot";
      return {
        summary: `Desktop CUA script on window "${String(args.windowId ?? "")}": ${redactedScript}`,
        commandPreview: `nous_computer_script(windowId=${String(args.windowId ?? "")}, script=${redactedScript}, finalObserve=${finalObserve})`,
        matchedSnippet: redactedScript,
      };
    },
    {
      resolveLevel: (args, toolCtx) => {
        const scriptLen = typeof args.script === "string" ? args.script.length : 0;
        return resolveDesktopCuaLevel(args, toolCtx, "write", {
          detail: `script ${formatRedactedDesktopCuaScript(scriptLen)}`,
          validateArgs: () => {
            if (typeof args.script !== "string" || args.script.trim().length === 0) {
              throw new Error("INVALID_ARGUMENT: `script` must be a non-empty string");
            }
            if (args.script.length > 16_384) {
              throw new Error("INVALID_ARGUMENT: `script` must not exceed 16384 characters");
            }
          },
        });
      },
    },
  );

  // 14. L1 / per-app L2: 0-LLM Compiled Desktop Flows (`list|get|save|delete|compile|run|heal`)
  ctx.tools.registerTool(
    {
      name: "nous_computer_flow",
      description:
        "Manage, compile, execute (0-LLM, 0-Worker, 1-RPC), and single-point self-heal parameterized Native Desktop CUA flows stored in private Knowledge Git (`desktop-flows/<slug>.json`). Supports actions: `list`, `get`, `save`, `delete`, `compile`, `run`, `heal`. Enforces strict OS app-identity pinning, secret guards, input redaction, deterministic assertions, and 15m TTL `ArtifactRef` screenshots.",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get", "save", "delete", "compile", "run", "heal"],
            description: "Desktop flow operation to perform",
          },
          nodeId: {
            type: "string",
            description: "Optional target Node ID for compile/run/heal+replay (defaults to caller session's Node)",
          },
          windowId: {
            type: "string",
            description: "Target desktop windowId (required for compile, run, and heal with replayRemaining=true)",
          },
          slug: {
            type: "string",
            description: "Flow slug matching ^[a-z0-9][a-z0-9_-]{0,63}$",
          },
          flow: {
            type: "object",
            description: "Full DesktopCuaFlow JSON object for `save`",
          },
          save: {
            type: "boolean",
            description: "For `compile`: persist compiled flow immediately into KnowledgeRepo (default false)",
          },
          title: { type: "string", description: "Optional flow title for `compile`" },
          description: { type: "string", description: "Optional flow description for `compile`" },
          inputs: {
            type: "object",
            description: "Runtime input key/value map for `run` or `heal` (values are redacted in summaries and logs)",
          },
          inputFields: {
            type: "array",
            description: "Optional declared DesktopCuaFlowInputField[] for `compile`",
          },
          assertions: {
            type: "array",
            description: "Optional DesktopCuaFlowAssertion[] for `compile`",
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
          focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          finalObserve: { type: "string", enum: [...DesktopCuaFinalObserveSchema.unwrap().options] },
          screenshotFormat: { type: "string", enum: ["jpeg", "png"] },
          screenshotQuality: { type: "integer", minimum: 30, maximum: 95 },
          screenshotMaxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          snapshotMaxDepth: { type: "integer", minimum: 1, maximum: 16 },
          snapshotInteractiveOnly: { type: "boolean" },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when finalObserve is 'screenshot' and bytes <= 512 KiB (default true)",
          },
          stepId: { type: "string", description: "For `heal`: target step id to patch" },
          stepIndex: { type: "integer", minimum: 0, description: "For `heal`: 0-based step index to patch" },
          locators: {
            type: "array",
            description: "For `heal`: replacement ranked stable DesktopCuaFlowLocator[] (1..6 items, zero @uN refs)",
          },
          expectedVersion: {
            type: "integer",
            minimum: 1,
            description: "Optional optimistic concurrency version check for `save` or `heal`",
          },
          replayRemaining: {
            type: "boolean",
            description: "For `heal`: immediately resume remaining steps from healed step on `windowId`",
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
        const parsed = DesktopCuaFlowRunResultSchema.parse(rawResult);
        if (parsed.finalScreenshot) {
          const rawShot = parsed.finalScreenshot;
          const materializedScreenshot = ctx.services.browser.materializeDesktopCuaScreenshot(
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
          const flows = ctx.knowledge.listDesktopFlows();
          return {
            flows: flows.map(summarizeDesktopCuaFlow),
          };
        }

        case "get": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error("INVALID_ARGUMENT: `slug` is required for action \"get\"");
          }
          const flow = ctx.knowledge.getDesktopFlow(slug);
          if (!flow) {
            throw new KnowledgeGuardError(
              "DESKTOP_FLOW_NOT_FOUND",
              `Desktop flow "${slug}" not found.`,
            );
          }
          return { flow };
        }

        case "save": {
          if (!args.flow || typeof args.flow !== "object" || Array.isArray(args.flow)) {
            throw new Error("INVALID_ARGUMENT: `flow` object is required for action \"save\"");
          }
          const candidate = {
            ...(args.flow as Record<string, unknown>),
            ...(typeof args.slug === "string" && args.slug.trim().length > 0
              ? { slug: args.slug.trim() }
              : {}),
          };
          const validated = DesktopCuaFlowSchema.parse(candidate);
          const expectedVersion =
            typeof args.expectedVersion === "number" && Number.isInteger(args.expectedVersion)
              ? args.expectedVersion
              : undefined;
          const saved = await ctx.knowledge.saveDesktopFlow(validated, {
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
          return saved;
        }

        case "delete": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error("INVALID_ARGUMENT: `slug` is required for action \"delete\"");
          }
          return await ctx.knowledge.deleteDesktopFlow(slug);
        }

        case "compile": {
          const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
          const compileParams = DesktopCuaFlowCompileParamsSchema.parse({
            windowId: args.windowId,
            slug: args.slug,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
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
          const rawCompiled = await callDesktopCuaRpcChecked<unknown>(
            targetNodeId,
            "computer.flow_compile",
            compileParams,
            { timeoutMs: 25_000, windowId: compileParams.windowId },
          );
          const compiled = DesktopCuaFlowSchema.parse(rawCompiled);
          if (args.save === true) {
            const saved = await ctx.knowledge.saveDesktopFlow(compiled);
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
          const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) {
            throw new Error("INVALID_ARGUMENT: `slug` is required for action \"run\"");
          }
          const storedFlow = ctx.knowledge.getDesktopFlow(slug);
          if (!storedFlow) {
            throw new KnowledgeGuardError(
              "DESKTOP_FLOW_NOT_FOUND",
              `Desktop flow "${slug}" not found.`,
            );
          }
          const rawInputs =
            args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
              ? (args.inputs as Record<string, unknown>)
              : undefined;
          const runParams = DesktopCuaFlowRunParamsSchema.parse({
            windowId: args.windowId,
            flow: storedFlow,
            ...(rawInputs ? { inputs: rawInputs } : {}),
            ...(args.startStepIndex !== undefined ? { startStepIndex: args.startStepIndex } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
            ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
            ...(args.screenshotFormat !== undefined ? { screenshotFormat: args.screenshotFormat } : {}),
            ...(args.screenshotQuality !== undefined ? { screenshotQuality: args.screenshotQuality } : {}),
            ...(args.screenshotMaxWidth !== undefined
              ? { screenshotMaxWidth: args.screenshotMaxWidth }
              : {}),
            ...(args.snapshotMaxDepth !== undefined ? { snapshotMaxDepth: args.snapshotMaxDepth } : {}),
            ...(args.snapshotInteractiveOnly !== undefined
              ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
              : {}),
            ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
          });
          const { inlineImage, ...rpcRunParams } = runParams;
          const rpcTimeoutMs = Math.min(
            Math.max((rpcRunParams.timeoutMs ?? 45_000) + 10_000, 35_000),
            75_000,
          );
          try {
            const raw = await callDesktopCuaRpcChecked<unknown>(
              targetNodeId,
              "computer.flow_run",
              rpcRunParams,
              { timeoutMs: rpcTimeoutMs, windowId: rpcRunParams.windowId },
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
            const safeMsg = scrubFlowInputsFromErrorMessage(rawMsg, rawInputs);
            if (safeMsg !== rawMsg) {
              const cuaCode = extractDesktopCuaErrorCode(err);
              if (cuaCode) {
                throw new DesktopCuaHubError(cuaCode, safeMsg);
              }
              throw new Error(safeMsg);
            }
            throw err;
          }
        }

        case "heal": {
          const healParams = DesktopCuaFlowHealParamsSchema.parse({
            slug: args.slug,
            ...(args.stepId !== undefined ? { stepId: args.stepId } : {}),
            ...(args.stepIndex !== undefined ? { stepIndex: args.stepIndex } : {}),
            locators: args.locators,
            ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
            ...(args.replayRemaining !== undefined ? { replayRemaining: args.replayRemaining } : {}),
            ...(args.windowId !== undefined ? { windowId: args.windowId } : {}),
            ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
            ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
            ...(args.finalObserve !== undefined ? { finalObserve: args.finalObserve } : {}),
            ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
          });
          if (healParams.replayRemaining && !healParams.windowId) {
            throw new Error(
              "INVALID_ARGUMENT: `windowId` is required when `replayRemaining` is true",
            );
          }

          const existing = ctx.knowledge.getDesktopFlow(healParams.slug);
          if (!existing) {
            throw new KnowledgeGuardError(
              "DESKTOP_FLOW_NOT_FOUND",
              `Desktop flow "${healParams.slug}" not found.`,
            );
          }
          if (
            healParams.expectedVersion !== undefined &&
            existing.version !== healParams.expectedVersion
          ) {
            throw new KnowledgeGuardError(
              "DESKTOP_FLOW_VERSION_CONFLICT",
              `Desktop flow "${healParams.slug}" version conflict: expected v${healParams.expectedVersion}, found v${existing.version}.`,
            );
          }

          const { updatedFlow, healedStepIndex, healedStepId } = applyDesktopCuaFlowHealPatch(
            existing,
            {
              stepId: healParams.stepId,
              stepIndex: healParams.stepIndex,
              locators: healParams.locators,
            },
          );

          const saved = await ctx.knowledge.saveDesktopFlow(updatedFlow, {
            expectedVersion: existing.version,
            commitMessage: `knowledge(desktop-flow): heal ${existing.slug} step ${healedStepId} (v${existing.version} -> v${updatedFlow.version})`,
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

          const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
          const rawInputs = healParams.inputs as Record<string, unknown> | undefined;
          const runParams = DesktopCuaFlowRunParamsSchema.parse({
            windowId: healParams.windowId!,
            flow: saved.flow,
            startStepIndex: healedStepIndex,
            ...(rawInputs ? { inputs: rawInputs } : {}),
            ...(healParams.focusPolicy !== undefined ? { focusPolicy: healParams.focusPolicy } : {}),
            ...(healParams.finalObserve !== undefined
              ? { finalObserve: healParams.finalObserve }
              : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.screenshotFormat !== undefined ? { screenshotFormat: args.screenshotFormat } : {}),
            ...(args.screenshotQuality !== undefined ? { screenshotQuality: args.screenshotQuality } : {}),
            ...(args.screenshotMaxWidth !== undefined
              ? { screenshotMaxWidth: args.screenshotMaxWidth }
              : {}),
            ...(args.snapshotMaxDepth !== undefined ? { snapshotMaxDepth: args.snapshotMaxDepth } : {}),
            ...(args.snapshotInteractiveOnly !== undefined
              ? { snapshotInteractiveOnly: args.snapshotInteractiveOnly }
              : {}),
          });
          const rpcTimeoutMs = Math.min(
            Math.max((runParams.timeoutMs ?? 45_000) + 10_000, 35_000),
            75_000,
          );
          try {
            const raw = await callDesktopCuaRpcChecked<unknown>(
              targetNodeId,
              "computer.flow_run",
              runParams,
              { timeoutMs: rpcTimeoutMs, windowId: runParams.windowId },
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
            const safeMsg = scrubFlowInputsFromErrorMessage(rawMsg, rawInputs);
            if (safeMsg !== rawMsg) {
              const cuaCode = extractDesktopCuaErrorCode(err);
              if (cuaCode) {
                throw new DesktopCuaHubError(cuaCode, safeMsg);
              }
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
        summary: `Desktop CUA flow ${action}${slug ? ` "${slug}"` : ""}${args.windowId ? ` on window "${String(args.windowId)}"` : ""}`,
        commandPreview: `nous_computer_flow(action=${action}${slug ? `, slug=${slug}` : ""}${args.windowId ? `, windowId=${String(args.windowId)}` : ""}${inputsSummary})`,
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
          return resolveDesktopCuaLevel(args, toolCtx, "read", {
            detail: `flow compile "${typeof args.slug === "string" ? args.slug.trim() : ""}"`,
            validateArgs: () => {
              const slug = typeof args.slug === "string" ? args.slug.trim() : "";
              if (!DESKTOP_CUA_FLOW_SLUG_REGEX.test(slug)) {
                throw new Error(
                  `INVALID_ARGUMENT: \`slug\` must match ${DESKTOP_CUA_FLOW_SLUG_REGEX.source}`,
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
          return resolveDesktopCuaLevel(args, toolCtx, "write", {
            detail: `flow run "${slug}" (${inputCount} redacted input${inputCount === 1 ? "" : "s"})`,
            validateArgs: () => {
              if (!DESKTOP_CUA_FLOW_SLUG_REGEX.test(slug)) {
                throw new Error(
                  `INVALID_ARGUMENT: \`slug\` must match ${DESKTOP_CUA_FLOW_SLUG_REGEX.source}`,
                );
              }
            },
          });
        }
        if (action === "heal") {
          if (args.replayRemaining === true) {
            const slug = typeof args.slug === "string" ? args.slug.trim() : "";
            return resolveDesktopCuaLevel(args, toolCtx, "write", {
              detail: `flow heal+replay "${slug}"`,
              validateArgs: () => {
                if (!DESKTOP_CUA_FLOW_SLUG_REGEX.test(slug)) {
                  throw new Error(
                    `INVALID_ARGUMENT: \`slug\` must match ${DESKTOP_CUA_FLOW_SLUG_REGEX.source}`,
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
