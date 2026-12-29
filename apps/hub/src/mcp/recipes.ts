import { WorkflowRunStatusSchema, type WorkflowRunStatus } from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Registers the 4 Workflow Engine v2 MCP tools under the `delegation` group:
 * - `nous_recipe_list` (L0)
 * - `nous_recipe_run` (L1)
 * - `nous_recipe_status` (L0)
 * - `nous_recipe_cancel` (L1)
 */
export function registerRecipeMcpTools(ctx: HubContext): void {
  // L0: List available built-in & custom Git-backed workflow recipes
  ctx.tools.registerTool(
    {
      name: "nous_recipe_list",
      description:
        "List available built-in and Knowledge Git-backed executable Workflow Recipes (including polymorphic stage kinds: bot, shell, cua_flow, federation, race; typed inputs; and bounded loopBack metadata).",
      level: "L0",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          tag: {
            type: "string",
            description: "Optional tag filter to narrow returned workflow recipes.",
          },
        },
      },
    },
    async (args) => {
      const tag = typeof args.tag === "string" ? args.tag.trim().toLowerCase() : "";
      const all = ctx.knowledge.listRecipes();
      const filtered = tag
        ? all.filter((r) => (r.tags ?? []).some((t) => t.toLowerCase() === tag))
        : all;
      return {
        recipes: filtered.map((r) => ({
          slug: r.slug,
          name: r.name,
          description: r.description,
          builtin: Boolean(r.builtin),
          overridesBuiltin: Boolean(r.overridesBuiltin),
          tags: r.tags ?? [],
          inputs: r.inputs,
          stages: r.stages.map((st) => ({
            id: st.id,
            name: st.name,
            kind: st.kind ?? "bot",
            dependsOn: st.dependsOn ?? [],
            approvalGate: Boolean(st.approvalGate),
            ...(st.loopBack ? { loopBack: st.loopBack } : {}),
          })),
        })),
      };
    },
  );

  // L1: Launch a Workflow Recipe run with automatic parentSessionId & shared worktree/workstream inheritance
  ctx.tools.registerTool(
    {
      name: "nous_recipe_run",
      description:
        "Launch an executable multi-step Workflow Recipe run. Automatically captures the caller session as parentSessionId (waking the caller on terminal completion when wakeParentOnComplete is enabled), inherits the caller workstreamId, and optionally shares the caller session's Git worktree across stages when sharedWorktree is true.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Workflow recipe slug to execute.",
          },
          inputs: {
            type: "object",
            description: "Typed key-value inputs matching the recipe's input schema.",
          },
          workstreamId: {
            type: "string",
            description: "Optional workstream ID override (defaults to caller session workstreamId).",
          },
          title: {
            type: "string",
            description: "Optional title when auto-creating a new workstream.",
          },
          sharedWorktree: {
            type: "boolean",
            description:
              "When true, inherit the caller session's worktreeId and worktreePath as the run's shared worktree (unless explicitly overridden).",
            default: true,
          },
          sharedWorktreeId: {
            type: "string",
            description: "Optional explicit shared worktree ID.",
          },
          sharedWorktreePath: {
            type: "string",
            description: "Optional explicit shared worktree path.",
          },
          wakeParentOnComplete: {
            type: "boolean",
            description:
              "When true (default), automatically wake the caller session with a redacted summary and stage outputs when the workflow run reaches a terminal status.",
            default: true,
          },
        },
        required: ["slug"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const slug = typeof args.slug === "string" ? args.slug.trim() : "";
      if (!slug) {
        throw new Error("INVALID_ARGUMENT: `slug` is required");
      }

      const inheritSharedWorktree = args.sharedWorktree !== false;
      const explicitWorktreeId =
        typeof args.sharedWorktreeId === "string" && args.sharedWorktreeId.trim()
          ? args.sharedWorktreeId.trim()
          : undefined;
      const explicitWorktreePath =
        typeof args.sharedWorktreePath === "string" && args.sharedWorktreePath.trim()
          ? args.sharedWorktreePath.trim()
          : undefined;

      const sharedWorktreeId =
        explicitWorktreeId ?? (inheritSharedWorktree ? callerSess.worktreeId ?? undefined : undefined);
      const sharedWorktreePath =
        explicitWorktreePath ??
        (inheritSharedWorktree ? callerSess.worktreePath ?? undefined : undefined);

      const workstreamId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : callerSess.workstreamId ?? undefined;

      const inputs =
        args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
          ? (args.inputs as Record<string, unknown>)
          : undefined;

      const wakeParentOnComplete = args.wakeParentOnComplete !== false;

      const run = await ctx.services.recipeRunner.startRecipeRun({
        slug,
        ...(inputs ? { inputs } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
        origin: "manual",
        ...(sharedWorktreeId ? { sharedWorktreeId } : {}),
        ...(sharedWorktreePath ? { sharedWorktreePath } : {}),
        parentSessionId: callerSess.id,
        wakeParentOnComplete,
      });

      return { run };
    },
  );

  // L0: Inspect a specific workflow run or list recent runs
  ctx.tools.registerTool(
    {
      name: "nous_recipe_status",
      description:
        "Inspect a specific Workflow Recipe run by runId (including per-stage kind, status, iterationCount, and structured JSON outputs) or list recent workflow runs filtered by recipeSlug, workstreamId, or status.",
      level: "L0",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          runId: {
            type: "string",
            description: "Specific workflow run ID to inspect. Omit to list recent runs.",
          },
          recipeSlug: {
            type: "string",
            description: "Optional filter by recipe slug when listing runs.",
          },
          workstreamId: {
            type: "string",
            description: "Optional filter by workstream ID when listing runs.",
          },
          status: {
            type: "string",
            enum: ["running", "waiting_gate", "completed", "failed", "cancelled", "all"],
            description: "Optional status filter when listing runs.",
          },
          limit: {
            type: "number",
            description: "Max number of runs to return (1..50, default 20).",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (runId) {
        const run = ctx.orchestrator.getWorkflowRun(runId);
        if (!run) {
          throw new Error(`WORKFLOW_RUN_NOT_FOUND: Unknown workflow run ${runId}`);
        }
        return { run };
      }

      const recipeSlug =
        typeof args.recipeSlug === "string" && args.recipeSlug.trim()
          ? args.recipeSlug.trim()
          : undefined;
      const workstreamId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : !recipeSlug && callerSess.workstreamId
            ? callerSess.workstreamId
            : undefined;
      let status: WorkflowRunStatus | "all" | undefined;
      if (typeof args.status === "string" && args.status.trim()) {
        status =
          args.status.trim() === "all"
            ? "all"
            : WorkflowRunStatusSchema.parse(args.status.trim());
      }
      const rawLimit = typeof args.limit === "number" ? args.limit : 20;
      const limit = Math.min(50, Math.max(1, Math.trunc(Number.isFinite(rawLimit) ? rawLimit : 20)));

      const runs = ctx.orchestrator.listWorkflowRuns({
        ...(recipeSlug ? { recipeSlug } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(status ? { status } : {}),
        limit,
      });
      return { runs };
    },
  );

  // L1: Cancel an active workflow recipe run
  ctx.tools.registerTool(
    {
      name: "nous_recipe_cancel",
      description:
        "Cancel an active Workflow Recipe run, cancelling any running stage sessions and dismissing pending approval gate decisions.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          runId: {
            type: "string",
            description: "Workflow run ID to cancel.",
          },
          reason: {
            type: "string",
            description: "Optional human-readable cancellation reason.",
          },
        },
        required: ["runId"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) {
        throw new Error("INVALID_ARGUMENT: `runId` is required");
      }
      const reason =
        typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
      const run = await ctx.services.recipeRunner.cancelRun(runId, { reason });
      return { run };
    },
  );
}
