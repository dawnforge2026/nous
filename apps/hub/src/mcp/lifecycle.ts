import { LifecycleManageToolInputSchema } from "@nous/protocol";
import type { HubContext } from "../context.js";
import { normalizeOptionalString } from "./input-normalize.js";

function normalizeLifecycleManageArgs(args: Record<string, unknown>): Record<string, unknown> {
  return {
    ...args,
    operationId: normalizeOptionalString(args.operationId),
    target: normalizeOptionalString(args.target),
    fromRelease: normalizeOptionalString(args.fromRelease),
    fromLocal: normalizeOptionalString(args.fromLocal),
  };
}

/**
 * Registers the opt-in `lifecycle` MCP tool (`nous_lifecycle_manage`).
 * Hidden unless explicitly opted into via `allowLifecycleTools` / `toolGroups` (hard-blocked for read_only;
 * `restart` and `upgrade` require Owner confirmation with in-memory `allow_session` caching).
 */
export function registerLifecycleMcpTools(ctx: HubContext): void {
  ctx.tools.registerTool(
    {
      name: "nous_lifecycle_manage",
      description:
        "Manage Nous self-lifecycle operations (status, detached restart, or detached upgrade with anti-brick rollback and post-restart session resume). Gated behind explicit `allowLifecycleTools` opt-in; hard-blocked for read_only; restart and upgrade require Owner confirmation.",
      access: "write",
      group: "lifecycle",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "restart", "upgrade"],
            description: "Lifecycle action: status (read-only), restart (L2), or upgrade (L2).",
          },
          operationId: {
            type: "string",
            description: "Optional operation ID (lcr_...) for action='status'.",
          },
          target: {
            type: "string",
            enum: ["hub", "node", "all"],
            description: "Target service scope (default 'all').",
          },
          fromRelease: {
            type: "string",
            description:
              "Official release tag (e.g. 'v0.8.0') for action='upgrade'. Mutually exclusive with fromLocal.",
          },
          fromLocal: {
            type: "string",
            description:
              "Local built runtime directory or Git ref for action='upgrade'. Mutually exclusive with fromRelease.",
          },
          healthTimeoutSec: {
            type: "number",
            minimum: 1,
            maximum: 600,
            description: "Anti-brick health watchdog timeout in seconds (default 30).",
          },
          noRollback: {
            type: "boolean",
            description:
              "Disable automatic anti-brick rollback on upgrade health failure (default false).",
          },
          force: {
            type: "boolean",
            description:
              "Bypass the active sibling session guard and restart/upgrade immediately even if other sessions are running (default false).",
          },
        },
        required: ["action"],
      },
    },
    async (args, toolCtx) => {
      const parsed = LifecycleManageToolInputSchema.safeParse(normalizeLifecycleManageArgs(args));
      if (!parsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
        );
      }
      const input = parsed.data;
      if (input.action === "status") {
        const payload = ctx.services.lifecycle.buildLifecycleStatusPayload(input.operationId, 10);
        if (input.operationId && !payload) {
          throw new Error(`LIFECYCLE_OPERATION_NOT_FOUND: Unknown operation "${input.operationId}"`);
        }
        return payload;
      }

      const receipt = await ctx.services.lifecycle.launchLifecycleOperation({
        action: input.action,
        profile: ctx.profileName,
        target: input.target,
        fromRelease: input.fromRelease,
        fromLocal: input.fromLocal,
        healthTimeoutSec: input.healthTimeoutSec,
        noRollback: input.noRollback,
        detached: true,
        force: input.force,
        reportSessionId: toolCtx.sessionId,
        reportBotId: toolCtx.botId,
      });

      return {
        ...receipt,
        instruction:
          input.action === "upgrade"
            ? "Detached self-upgrade launched with anti-brick watchdog and rollback protection. Stop further tool calls and end your turn gracefully; Hub will automatically resume this session with the verified outcome (or rollback diagnostics) after restart."
            : "Detached self-restart launched. Stop further tool calls and end your turn gracefully; Hub will automatically resume this session once services come back healthy.",
      };
    },
    (args) => {
      const action = typeof args.action === "string" ? args.action.trim() : "unknown";
      const target = typeof args.target === "string" ? args.target.trim() : "all";
      const ref =
        typeof args.fromRelease === "string" && args.fromRelease.trim()
          ? `release:${args.fromRelease.trim()}`
          : typeof args.fromLocal === "string" && args.fromLocal.trim()
            ? `local:${args.fromLocal.trim()}`
            : "restart";
      return {
        summary:
          action === "upgrade"
            ? `Self-upgrade Nous (${ref}, target=${target}, rollback=${args.noRollback === true ? "disabled" : "enabled"})`
            : `Self-restart Nous (target=${target})`,
        commandPreview: `nous_lifecycle_manage(action=${action}, target=${target}, source=${ref})`,
        matchedRule: `hub_tool:nous_lifecycle_manage:${action}`,
        matchedSnippet: `${action}:${target}:${ref}`,
      };
    },
    {
      resolveLevel: (args) => {
        const parsed = LifecycleManageToolInputSchema.safeParse(normalizeLifecycleManageArgs(args));
        if (!parsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
          );
        }
        if (parsed.data.action === "status") {
          return "L1";
        }
        const ref = parsed.data.fromRelease ?? parsed.data.fromLocal ?? "restart";
        return {
          level: "L2",
          approvalScopeKey: parsed.data.action,
          denyAllowSession: false,
          summary:
            parsed.data.action === "upgrade"
              ? `Self-upgrade Nous (${ref}, target=${parsed.data.target})`
              : `Self-restart Nous (target=${parsed.data.target})`,
        };
      },
    },
  );
}
