import { redactSecrets } from "@nous/knowledge";
import {
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaFinalObserveSchema,
  DesktopCuaFocusPolicySchema,
  DesktopCuaPointSpaceSchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaPreflightResultSchema,
  DesktopCuaScreenshotParamsSchema,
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
import type { ControlledToolLevelDecision } from "../controlled-tools.js";
import {
  buildDesktopCuaApprovalSummary,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  formatRedactedDesktopCuaScript,
  formatRedactedDesktopCuaText,
  scrubRawTextFromErrorMessage,
} from "../desktop-cua-helpers.js";
import type { DesktopCuaRpcMethod } from "../ws/node-bridge.js";

/**
 * Registers the 13 `computer` (Native Desktop CUA) MCP tools with shared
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
        "Capture a password-masked screenshot of a desktop window. Stores image bytes in Hub ArtifactStore with a 15-minute TTL and returns compact metadata + ArtifactRef (never raw base64).",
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
        },
        required: ["windowId"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      const params = DesktopCuaScreenshotParamsSchema.parse({
        windowId: args.windowId,
        ...(args.annotated !== undefined ? { annotated: args.annotated } : {}),
        ...(args.format !== undefined ? { format: args.format } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
      });
      const raw = await callDesktopCuaRpcChecked<unknown>(
        targetNodeId,
        "computer.screenshot",
        params,
        { timeoutMs: 30_000, windowId: params.windowId },
      );
      return ctx.services.browser.materializeDesktopCuaScreenshot(raw, {
        nodeId: targetNodeId,
        sessionId: toolCtx.sessionId,
      });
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
        "Click (left, double, or right) a desktop UI element by @uN target ref or screenshot/window coordinates.",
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
        "Type or set text in a non-password desktop UI control (`type_text` or `set_value`). Password fields are blocked (`PASSWORD_FIELD_BLOCKED`) and raw text is never written to approval summaries or SQLite logs.",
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
        "Send a keyboard key or shortcut chord (e.g. ['Enter'] or ['Meta', 's']) to a desktop window.",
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
      description: "Scroll a desktop window or target element in a given direction.",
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
      description:
        "Execute a multi-step single-window Native Desktop CUA JavaScript async script inside an isolated Worker+VM sandbox with frozen `win.*` helpers (`snapshot`, `find`, `exists`, `waitFor`, `click`, `doubleClick`, `rightClick`, `clickMatch`, `typeText`, `setValue`, `pressKey`, `scroll`, `focus`, `sleep`) and compact `stateSummary` + `finalObserve` (`delta_snapshot`|`snapshot`|`screenshot`|`none`). Raw script text and typed inputs are redacted from summaries, logs, and SQLite; screenshots are materialized as 15m TTL ArtifactRefs (zero raw base64).",
      level: "L1",
      group: "computer",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          windowId: {
            type: "string",
            description: "Target single windowId from nous_computer_windows",
          },
          script: {
            type: "string",
            minLength: 1,
            maxLength: 16_384,
            description:
              "JavaScript async function body receiving frozen `win` and `log` (redacted from summaries/logs)",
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
        },
        required: ["windowId", "script"],
      },
    },
    async (args, toolCtx) => {
      const targetNodeId = resolveComputerNodeId(args, toolCtx.sessionId);
      if (typeof args.script !== "string" || args.script.trim().length === 0) {
        throw new Error("INVALID_ARGUMENT: `script` must be a non-empty string");
      }
      const params = DesktopCuaScriptParamsSchema.parse({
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
      });
      const rpcTimeoutMs = Math.min(Math.max((params.timeoutMs ?? 25_000) + 10_000, 35_000), 75_000);
      const raw = await callDesktopCuaRpcChecked<unknown>(
        targetNodeId,
        "computer.script",
        params,
        { timeoutMs: rpcTimeoutMs, windowId: params.windowId },
      );
      const parsed = DesktopCuaScriptResultSchema.parse(raw);
      if (parsed.finalScreenshot) {
        const materializedScreenshot = ctx.services.browser.materializeDesktopCuaScreenshot(
          parsed.finalScreenshot,
          {
            nodeId: targetNodeId,
            sessionId: toolCtx.sessionId,
          },
        );
        const { finalScreenshot: _rawShot, ...rest } = parsed;
        return {
          nodeId: targetNodeId,
          ...rest,
          finalScreenshot: materializedScreenshot,
        };
      }
      return { nodeId: targetNodeId, ...parsed };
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
}
