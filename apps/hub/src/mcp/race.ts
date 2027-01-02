import type { HubContext } from "../context.js";
import { normalizeOptionalString } from "./input-normalize.js";

function normalizeRaceTargetEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const t = entry as Record<string, unknown>;
  const laneId = normalizeOptionalString(t.laneId);
  const label = normalizeOptionalString(t.label);
  const nodeId = normalizeOptionalString(t.nodeId);
  const provider = normalizeOptionalString(t.provider);
  const model = normalizeOptionalString(t.model);
  const effort = normalizeOptionalString(t.effort);
  const worktreeMode = normalizeOptionalString(t.worktreeMode);
  const baseRef = normalizeOptionalString(t.baseRef);
  return {
    ...t,
    botId: typeof t.botId === "string" ? t.botId.trim() : t.botId,
    ...(laneId !== undefined ? { laneId } : { laneId: undefined }),
    ...(label !== undefined ? { label } : { label: undefined }),
    ...(nodeId !== undefined ? { nodeId } : { nodeId: undefined }),
    ...(provider !== undefined ? { provider } : { provider: undefined }),
    ...(model !== undefined ? { model } : { model: undefined }),
    ...(effort !== undefined ? { effort } : { effort: undefined }),
    ...(worktreeMode !== undefined ? { worktreeMode } : { worktreeMode: undefined }),
    ...(baseRef !== undefined ? { baseRef } : { baseRef: undefined }),
  };
}

/**
 * Registers the 4 native Multi-Lane Race MCP tools under the `delegation` group:
 * - `nous_race_create`
 * - `nous_race_status`
 * - `nous_race_followup`
 * - `nous_race_winner`
 */
export function registerRaceMcpTools(ctx: HubContext): void {
  // L1: Launch a multi-lane race (same-Bot heterogeneous CLI/Model/Effort or mixed multi-Bot) with barrier wakeup
  ctx.tools.registerTool(
    {
      name: "nous_race_create",
      description:
        "Launch a Multi-Lane Race / Compare (2..6 parallel lanes) using the same Bot across different providers/models/efforts or a mixed multi-Bot lineup. Automatically provisions isolated Git worktrees per lane when a project is bound, inherits caller parentSessionId & workstreamId with monotonic permission narrowing, and wakes the caller automatically when lanes finish via barrier wakePolicy.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          targets: {
            type: "array",
            minItems: 2,
            maxItems: 6,
            description: "2..6 lane targets (duplicate botId is allowed for same-Bot model/CLI racing).",
            items: {
              type: "object",
              properties: {
                laneId: { type: "string" },
                label: { type: "string" },
                botId: { type: "string", description: "Target Bot ID, slug, or name" },
                nodeId: { type: "string" },
                provider: { type: "string" },
                model: { type: "string" },
                effort: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
                worktreeMode: {
                  type: "string",
                  enum: ["auto_isolated", "cow_clone", "new_worktree", "shared_readonly"],
                },
                baseRef: { type: "string" },
              },
              required: ["botId"],
            },
          },
          prompt: { type: "string", description: "Shared prompt dispatched concurrently to all lanes" },
          title: { type: "string", description: "Optional concise race title" },
          projectId: {
            type: "string",
            description: "Optional project ID/name (enables mandatory per-lane isolated Git worktrees by default)",
          },
          workstreamId: {
            type: "string",
            description: "Optional workstream ID override (defaults to caller session workstreamId)",
          },
          isolationMode: {
            type: "string",
            enum: ["auto_isolated", "cow_clone", "new_worktree", "shared_readonly"],
            default: "auto_isolated",
          },
          baseRef: { type: "string" },
          blindMode: {
            type: "boolean",
            description: "Hide lane model identities as randomized Candidate A..F until revealed",
          },
          wakePolicy: {
            type: "string",
            enum: ["wait_all_or_error", "wait_all", "immediate"],
            default: "wait_all_or_error",
          },
          useSandbox: { type: "boolean" },
        },
        required: ["targets", "prompt"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const title = normalizeOptionalString(args.title);
      const projectId = normalizeOptionalString(args.projectId);
      const workstreamId = normalizeOptionalString(args.workstreamId) ?? callerSess.workstreamId;
      const isolationMode = normalizeOptionalString(args.isolationMode);
      const baseRef = normalizeOptionalString(args.baseRef);
      const wakePolicy = normalizeOptionalString(args.wakePolicy);
      const targets = Array.isArray(args.targets)
        ? args.targets.map(normalizeRaceTargetEntry)
        : args.targets;
      const res = await ctx.services.race.createRace(
        {
          targets,
          prompt: args.prompt,
          ...(title !== undefined ? { title } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(isolationMode !== undefined ? { isolationMode } : {}),
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(typeof args.blindMode === "boolean" ? { blindMode: args.blindMode } : {}),
          ...(wakePolicy !== undefined ? { wakePolicy } : {}),
          ...(typeof args.useSandbox === "boolean" ? { useSandbox: args.useSandbox } : {}),
          parentSessionId: callerSess.id,
        },
        {
          callerId: `mcp_race:${callerSess.id}`,
          defaultPermissionLevel: toolCtx.permissionLevel,
          source: "race:mcp",
        },
      );

      return {
        toolCategory: "delegate" as const,
        raceId: res.raceId,
        broadcastId: res.broadcastId,
        ...(res.batchId ? { batchId: res.batchId } : {}),
        delegatedSessionIds: res.created.map((c) => c.sessionId),
        race: res.race,
        created: res.created,
        errors: res.errors,
      };
    },
  );

  // L0: Read current race status, lanes, metrics, and previews
  ctx.tools.registerTool(
    {
      name: "nous_race_status",
      description:
        "Inspect a Multi-Lane Race (or list races launched by the current session/workstream), returning live lane status, elapsed time, tokens, approvals, and response previews.",
      level: "L0",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          raceId: {
            type: "string",
            description: "Optional specific raceId to inspect; omit to list races for this session.",
          },
          includeDiffs: {
            type: "boolean",
            description: "When true and raceId is provided, also include per-lane live git diff summaries.",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const raceId = typeof args.raceId === "string" ? args.raceId.trim() : "";
      if (!raceId) {
        const races = ctx.services.race.listRaces({
          parentSessionId: callerSess.id,
          limit: 20,
        });
        return { races };
      }
      const race = ctx.services.race.getRace(raceId);
      if (!race) {
        throw new Error(`RACE_NOT_FOUND: Unknown race ${raceId}`);
      }
      const sameParent =
        race.parentSessionId === callerSess.id ||
        race.lanes.some((l) => l.sessionId === callerSess.id);
      const sameWorkstream =
        Boolean(callerSess.workstreamId) && race.workstreamId === callerSess.workstreamId;
      if (!sameParent && !sameWorkstream && race.parentSessionId) {
        const parent = ctx.orchestrator.getSession(race.parentSessionId);
        if (!parent || parent.rootSessionId !== callerSess.rootSessionId) {
          throw new Error(
            `FORBIDDEN_SESSION_SCOPE: Race "${raceId}" is outside the caller's session tree and workstream.`,
          );
        }
      }
      const diffs = args.includeDiffs === true ? await ctx.services.race.getRaceDiffs(raceId) : undefined;
      return {
        race,
        ...(diffs ? { diffs } : {}),
      };
    },
  );

  // L1: Broadcast a follow-up turn concurrently to active race lanes
  ctx.tools.registerTool(
    {
      name: "nous_race_followup",
      description:
        "Send a follow-up prompt concurrently to all active (non-eliminated) lanes of a Multi-Lane Race, or to a specified subset of laneIds.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          raceId: { type: "string", description: "Target race ID" },
          prompt: { type: "string", description: "Follow-up prompt text" },
          laneIds: {
            type: "array",
            items: { type: "string" },
            description: "Optional subset of lane IDs to target",
          },
          useSandbox: { type: "boolean" },
        },
        required: ["raceId", "prompt"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const raceId = String(args.raceId ?? "").trim();
      const race = ctx.services.race.getRace(raceId);
      if (!race) {
        throw new Error(`RACE_NOT_FOUND: Unknown race ${raceId}`);
      }
      const laneIds = Array.isArray(args.laneIds)
        ? args.laneIds
            .map((id) => (typeof id === "string" ? id.trim() : id))
            .filter((id) => id !== "")
        : undefined;
      const result = await ctx.services.race.followupRace(
        raceId,
        {
          prompt: String(args.prompt ?? ""),
          ...(laneIds && laneIds.length > 0 ? { laneIds } : {}),
          ...(typeof args.useSandbox === "boolean" ? { useSandbox: args.useSandbox } : {}),
        },
        {
          callerId: `mcp_race_followup:${callerSess.id}`,
          defaultPermissionLevel: toolCtx.permissionLevel,
        },
      );
      return {
        toolCategory: "delegate" as const,
        ...result,
      };
    },
  );

  // L1: Pick race winner and optionally archive losers + clean up loser worktrees
  ctx.tools.registerTool(
    {
      name: "nous_race_winner",
      description:
        "Select a winning lane for a Multi-Lane Race, auto-revealing Blind Mode and optionally archiving loser sessions and cleaning up loser worktrees.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          raceId: { type: "string", description: "Target race ID" },
          laneId: { type: "string", description: "Winning lane ID" },
          archiveLosers: { type: "boolean", default: true },
          cleanupLoserWorktrees: { type: "boolean", default: true },
          revealBlind: { type: "boolean", default: true },
        },
        required: ["raceId", "laneId"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const raceId = String(args.raceId ?? "").trim();
      return await ctx.services.race.selectWinner(raceId, {
        laneId: String(args.laneId ?? "").trim(),
        ...(typeof args.archiveLosers === "boolean" ? { archiveLosers: args.archiveLosers } : {}),
        ...(typeof args.cleanupLoserWorktrees === "boolean"
          ? { cleanupLoserWorktrees: args.cleanupLoserWorktrees }
          : {}),
        ...(typeof args.revealBlind === "boolean" ? { revealBlind: args.revealBlind } : {}),
      });
    },
  );
}
