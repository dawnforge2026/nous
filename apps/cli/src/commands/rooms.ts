import { Command } from "commander";
import {
  CollabBoardPostKindSchema,
  CollabChannelNameSchema,
  CollabFloorPolicySchema,
  CollabHandleSchema,
  CollabMemberRoleSchema,
  CollabMemberRuntimeSchema,
  CollabRoomKindSchema,
  CollabRoomStatusSchema,
  CollabTaskStatusSchema,
  CollabWorkspaceModeSchema,
  EffortLevelSchema,
  type CollabBoardPost,
  type CollabBoardPostKind,
  type CollabCouncilStage,
  type CollabFloorPolicy,
  type CollabGoalBlackboard,
  type CollabMemberRecord,
  type CollabMemberRole,
  type CollabMemberRuntime,
  type CollabRoomKind,
  type CollabRoomRecord,
  type CollabRoomStatus,
  type CollabTaskNode,
  type CollabTaskStatus,
  type CollabWorkspaceMode,
  type EffortLevel,
} from "@nous/protocol";
import {
  CliError,
  parseBoundedIntOption,
  parseNonNegativeIntOption,
  printOut,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";
import { collectRepeatableOption } from "./races.js";

const VALID_COUNCIL_ACTIONS = [
  "start_blind",
  "reveal",
  "start_synthesis",
  "decide",
  "reset",
] as const;
type CouncilAdvanceAction = (typeof VALID_COUNCIL_ACTIONS)[number];

const VALID_LIST_STATUSES = [
  "active",
  "paused",
  "review",
  "done",
  "archived",
  "all",
] as const;

export interface ParsedRoomMemberSpec {
  handle: string;
  botId: string;
  runtimeKind: CollabMemberRuntime;
  role?: CollabMemberRole;
  model?: string;
}

function validateHandle(raw: string, flagName: string): string {
  const trimmed = String(raw).trim();
  const parsed = CollabHandleSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid ${flagName} "${raw}": must match ^[a-z0-9][a-z0-9_-]{0,31}$`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateChannel(raw: string, flagName: string): string {
  const trimmed = String(raw).trim();
  const parsed = CollabChannelNameSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid ${flagName} "${raw}": must match ^[a-z0-9][a-z0-9_-]{0,31}$`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateRoomKind(raw: string): CollabRoomKind {
  const trimmed = String(raw).trim();
  const parsed = CollabRoomKindSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --kind "${raw}". Expected one of: ${CollabRoomKindSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateFloorPolicy(raw: string): CollabFloorPolicy {
  const trimmed = String(raw).trim();
  const parsed = CollabFloorPolicySchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --floor-policy "${raw}". Expected one of: ${CollabFloorPolicySchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateRoomStatus(raw: string): CollabRoomStatus {
  const trimmed = String(raw).trim();
  const parsed = CollabRoomStatusSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --status "${raw}". Expected one of: ${CollabRoomStatusSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateMemberRole(raw: string, flagName = "--role"): CollabMemberRole {
  const trimmed = String(raw).trim();
  const parsed = CollabMemberRoleSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid ${flagName} "${raw}". Expected one of: ${CollabMemberRoleSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateMemberRuntime(raw: string): CollabMemberRuntime {
  const trimmed = String(raw).trim();
  const parsed = CollabMemberRuntimeSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --runtime "${raw}". Expected one of: ${CollabMemberRuntimeSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateWorkspaceMode(raw: string): CollabWorkspaceMode {
  const trimmed = String(raw).trim();
  const parsed = CollabWorkspaceModeSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --workspace-mode "${raw}". Expected one of: ${CollabWorkspaceModeSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validatePostKind(raw: string): CollabBoardPostKind {
  const trimmed = String(raw).trim();
  const parsed = CollabBoardPostKindSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --kind "${raw}". Expected one of: ${CollabBoardPostKindSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateTaskStatus(raw: string): CollabTaskStatus {
  const trimmed = String(raw).trim();
  const parsed = CollabTaskStatusSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --status "${raw}". Expected one of: ${CollabTaskStatusSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function validateEffort(raw: string): EffortLevel {
  const trimmed = String(raw).trim();
  const parsed = EffortLevelSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --effort "${raw}". Expected one of: ${EffortLevelSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

/**
 * Parses repeatable `--member <handle>:<botId>[:<role>[:<model>]]` CLI specs
 * into structured initial member objects while preserving colon-containing model IDs
 * (e.g. `ollama/qwen2.5:32b`).
 */
export function parseRoomMemberSpec(raw: string, index = 0): ParsedRoomMemberSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError(
      `Invalid --member at position ${index + 1}: expected <handle>:<botId>[:<role>[:<model>]]`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    throw new CliError(
      `Invalid --member "${raw}": expected <handle>:<botId>[:<role>[:<model>]]`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }

  const handle = validateHandle(trimmed.slice(0, firstColon), "--member handle");
  const afterHandle = trimmed.slice(firstColon + 1);
  const secondColon = afterHandle.indexOf(":");
  if (secondColon === -1) {
    const botId = afterHandle.trim();
    if (!botId) {
      throw new CliError(
        `Invalid --member "${raw}": botId segment is required`,
        { code: "CLI_USAGE_ERROR", exitCode: 2 },
      );
    }
    return { handle, botId, runtimeKind: "nous_bot" };
  }

  const botId = afterHandle.slice(0, secondColon).trim();
  if (!botId) {
    throw new CliError(
      `Invalid --member "${raw}": botId segment is required`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }

  const afterBot = afterHandle.slice(secondColon + 1);
  const thirdColon = afterBot.indexOf(":");
  if (thirdColon === -1) {
    const roleRaw = afterBot.trim();
    const role = roleRaw ? validateMemberRole(roleRaw, "--member role") : undefined;
    return {
      handle,
      botId,
      runtimeKind: "nous_bot",
      ...(role ? { role } : {}),
    };
  }

  const roleRaw = afterBot.slice(0, thirdColon).trim();
  const role = roleRaw ? validateMemberRole(roleRaw, "--member role") : undefined;
  const model = afterBot.slice(thirdColon + 1).trim() || undefined;
  return {
    handle,
    botId,
    runtimeKind: "nous_bot",
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
  };
}

export function deriveHandleFromBotId(botId: string, index = 0): string {
  const cleaned = botId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
  if (cleaned && CollabHandleSchema.safeParse(cleaned).success) {
    return cleaned;
  }
  return `bot-${index + 1}`;
}

export function formatRoomSummaryHuman(room: CollabRoomRecord): string {
  const meta = [
    `kind=${room.kind}`,
    `status=${room.status}`,
    `floor=${room.floorPolicy}`,
    ...(room.kind === "council" || room.councilStage !== "idle"
      ? [`council=${room.councilStage}`]
      : []),
    `seq=${Math.max(0, (room.nextSeq ?? 1) - 1)}`,
  ];
  return `Room ${room.id}: ${room.title} [${meta.join(", ")}]`;
}

function formatMemberLine(member: CollabMemberRecord): string {
  const model = member.model ? ` · model=${member.model}` : "";
  const bot = member.botId ? ` · bot=${member.botId}` : "";
  return `  @${member.handle} (${member.displayName}) [${member.role}/${member.runtimeKind}] · state=${member.state}${bot}${model} · id=${member.memberId}`;
}

function formatPostLine(post: CollabBoardPost): string {
  const hidden = post.revealed === false ? " [blind]" : "";
  const preview = post.content.replace(/\s+/g, " ").trim();
  const clipped = preview.length > 140 ? `${preview.slice(0, 137)}...` : preview;
  return `  #${post.seq} [${post.channel}/${post.kind}]${hidden} @${post.authorHandle}: ${clipped}`;
}

function formatTaskLine(task: CollabTaskNode): string {
  const assignee = task.assigneeHandle ? ` -> @${task.assigneeHandle}` : "";
  const deps = task.dependsOn?.length ? ` (deps: ${task.dependsOn.join(",")})` : "";
  const verify =
    task.verifyPassed !== undefined
      ? ` [verify=${task.verifyPassed ? "pass" : "fail"}]`
      : "";
  return `  [${task.status}] ${task.taskId}: ${task.title}${assignee}${deps}${verify}`;
}

function formatRoomDetailHuman(detail: {
  room: CollabRoomRecord;
  members?: CollabMemberRecord[];
  posts?: CollabBoardPost[];
  tasks?: CollabTaskNode[];
  usageTotals?: {
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  };
}): string {
  const lines = [formatRoomSummaryHuman(detail.room)];
  if (detail.room.goal?.objective) {
    lines.push(`  Objective: ${detail.room.goal.objective}`);
  }
  if (detail.members && detail.members.length > 0) {
    lines.push(`Members (${detail.members.length}):`);
    for (const m of detail.members) {
      lines.push(formatMemberLine(m));
    }
  }
  const tasks = detail.tasks ?? detail.room.goal?.tasks ?? [];
  if (tasks.length > 0) {
    lines.push(`Tasks (${tasks.length}):`);
    for (const t of tasks) {
      lines.push(formatTaskLine(t));
    }
  }
  if (detail.posts && detail.posts.length > 0) {
    lines.push(`Posts (${detail.posts.length}):`);
    for (const p of detail.posts.slice(-10)) {
      lines.push(formatPostLine(p));
    }
  }
  if (detail.usageTotals) {
    const u = detail.usageTotals;
    const totalTokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    const cost = typeof u.costUsd === "number" ? `$${u.costUsd.toFixed(4)}` : "$0.0000";
    lines.push(`Usage: ${totalTokens} tok (cached=${u.cachedTokens ?? 0}), cost=${cost}`);
  }
  return lines.join("\n");
}

export function registerRoomsCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const roomsCmd = program
    .command("rooms")
    .alias("room")
    .description("Manage Multi-Bot Collaboration Rooms (swarm, group, and council)");

  roomsCmd
    .command("list")
    .description("List collaboration rooms with optional status, kind, and scope filters")
    .option("--status <status>", "Filter by status: active|paused|review|done|archived|all")
    .option("--kind <kind>", "Filter by room kind: swarm|group|council")
    .option("--workstream <id>", "Filter by workstream ID")
    .option("--project <id>", "Filter by project ID")
    .option("--parent-session <id>", "Filter by parent session ID")
    .option("--limit <n>", "Max rooms to return")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status !== undefined) {
        const status = String(opts.status).trim();
        if (!VALID_LIST_STATUSES.includes(status as (typeof VALID_LIST_STATUSES)[number])) {
          throw new CliError(
            `Invalid --status "${status}". Expected one of: ${VALID_LIST_STATUSES.join(", ")}.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        qs.set("status", status);
      }
      if (opts.kind !== undefined) {
        qs.set("kind", validateRoomKind(String(opts.kind)));
      }
      if (opts.workstream) qs.set("workstreamId", String(opts.workstream).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.parentSession) qs.set("parentSessionId", String(opts.parentSession).trim());
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(String(opts.limit), "--limit", 1, 500)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(`/api/v1/rooms${suffix}`)) as { rooms: CollabRoomRecord[] };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.rooms || res.rooms.length === 0) {
        printOut("No collaboration rooms found.", false);
        return;
      }
      printOut(res.rooms.map(formatRoomSummaryHuman).join("\n"), false);
    });

  roomsCmd
    .command("create")
    .description("Create a new collaboration room (group, council, or swarm)")
    .requiredOption("--title <title>", "Room title")
    .option("--kind <kind>", "Room kind: group|council|swarm", "group")
    .option("--floor-policy <policy>", "Floor policy: directed|council|open")
    .option("--workstream <id>", "Optional Workstream ID")
    .option("--project <id>", "Optional Project ID")
    .option("--parent-session <id>", "Optional parent session ID")
    .option("--objective <text>", "Optional initial goal objective")
    .option(
      "--member <spec>",
      "Repeatable initial member spec: <handle>:<botId>[:<role>[:<model>]]",
      collectRepeatableOption,
      [],
    )
    .option(
      "--bot <botId>",
      "Repeatable Bot ID shorthand to add as an initial room member",
      collectRepeatableOption,
      [],
    )
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const title = String(opts.title).trim();
      if (!title) {
        throw new CliError("--title must be a non-empty string.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const kind = validateRoomKind(String(opts.kind ?? "group"));
      const floorPolicy =
        opts.floorPolicy !== undefined ? validateFloorPolicy(String(opts.floorPolicy)) : undefined;

      const rawMembers: string[] = Array.isArray(opts.member) ? opts.member : [];
      const rawBots: string[] = Array.isArray(opts.bot) ? opts.bot : [];
      const members: ParsedRoomMemberSpec[] = [
        ...rawMembers.map((spec, idx) => parseRoomMemberSpec(spec, idx)),
        ...rawBots.map((botId, idx) => {
          const trimmedBotId = String(botId).trim();
          if (!trimmedBotId) {
            throw new CliError(`Invalid --bot at position ${idx + 1}: must be non-empty`, {
              code: "CLI_USAGE_ERROR",
              exitCode: 2,
            });
          }
          return {
            handle: deriveHandleFromBotId(trimmedBotId, idx),
            botId: trimmedBotId,
            runtimeKind: "nous_bot" as const,
          };
        }),
      ];

      const body: Record<string, unknown> = {
        kind,
        title,
        ...(floorPolicy ? { floorPolicy } : {}),
        ...(opts.workstream ? { workstreamId: String(opts.workstream).trim() } : {}),
        ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
        ...(opts.parentSession ? { parentSessionId: String(opts.parentSession).trim() } : {}),
        ...(opts.objective ? { goal: { objective: String(opts.objective).trim() } } : {}),
        ...(members.length > 0 ? { members } : {}),
      };

      const res = (await hubApi("/api/v1/rooms", {
        method: "POST",
        body: JSON.stringify(body),
      })) as { room: CollabRoomRecord; members: CollabMemberRecord[] };

      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomDetailHuman({ room: res.room, members: res.members }), false);
    });

  roomsCmd
    .command("get <roomId>")
    .description("Inspect a collaboration room, its members, posts, tasks, and usage totals")
    .option("--include-unrevealed", "Include unrevealed blind council posts", false)
    .action(async (roomId: string, opts: { includeUnrevealed?: boolean }) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.includeUnrevealed) qs.set("includeUnrevealed", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}${suffix}`)) as {
        room: CollabRoomRecord;
        members: CollabMemberRecord[];
        posts: CollabBoardPost[];
        tasks: CollabTaskNode[];
        usageTotals?: {
          inputTokens?: number;
          cachedTokens?: number;
          outputTokens?: number;
          costUsd?: number;
        };
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomDetailHuman(res), false);
    });

  roomsCmd
    .command("update <roomId>")
    .description("Update metadata, floor policy, or lifecycle status of a collaboration room")
    .option("--title <title>", "Updated room title")
    .option("--floor-policy <policy>", "Updated floor policy: directed|council|open")
    .option("--status <status>", "Updated status: active|paused|review|done|archived")
    .option("--workstream <id>", "Updated Workstream ID")
    .option("--project <id>", "Updated Project ID")
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = String(opts.title).trim();
      if (opts.floorPolicy !== undefined) {
        patch.floorPolicy = validateFloorPolicy(String(opts.floorPolicy));
      }
      if (opts.status !== undefined) {
        patch.status = validateRoomStatus(String(opts.status));
      }
      if (opts.workstream !== undefined) patch.workstreamId = String(opts.workstream).trim();
      if (opts.project !== undefined) patch.projectId = String(opts.project).trim();
      if (Object.keys(patch).length === 0) {
        throw new CliError(
          "At least one update flag (--title, --floor-policy, --status, --workstream, --project) is required.",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      })) as { room: CollabRoomRecord };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomSummaryHuman(res.room), false);
    });

  roomsCmd
    .command("post <roomId>")
    .description("Post a message to a collaboration room board and optionally wake mentioned members")
    .option("--content <text>", "Post content text")
    .option("--message <text>", "Alias for --content")
    .option("--channel <name>", "Target board channel name (default: main)")
    .option(
      "--kind <kind>",
      "Post kind: chat|brief|finding|critique|decision|handoff|synthesis|task_report|system",
    )
    .option("--author <memberId>", "Optional author member ID")
    .option("--mentions <csv>", "Optional comma-separated explicit @mention handles")
    .option("--no-wake", "Do not wake mentioned or target room members")
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const rawContent = opts.content !== undefined ? String(opts.content) : undefined;
      const rawMessage = opts.message !== undefined ? String(opts.message) : undefined;
      if (rawContent !== undefined && rawMessage !== undefined && rawContent !== rawMessage) {
        throw new CliError(
          "Pass either --content <text> or --message <text>, not conflicting values for both.",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const content = (rawContent ?? rawMessage ?? "").trim();
      if (!content) {
        throw new CliError("Either --content <text> or --message <text> is required.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const channel =
        opts.channel !== undefined ? validateChannel(String(opts.channel), "--channel") : undefined;
      const kind = opts.kind !== undefined ? validatePostKind(String(opts.kind)) : undefined;
      const mentions =
        opts.mentions !== undefined
          ? (splitCsv(String(opts.mentions)) ?? []).map((h) => validateHandle(h, "--mentions"))
          : undefined;

      const body: Record<string, unknown> = {
        content,
        ...(channel ? { channel } : {}),
        ...(opts.author ? { authorId: String(opts.author).trim() } : {}),
        ...(kind ? { kind } : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(opts.wake === false ? { wake: false } : {}),
      };

      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/posts`, {
        method: "POST",
        body: JSON.stringify(body),
      })) as {
        accepted: boolean;
        post?: CollabBoardPost;
        wakeTargetHandles: string[];
        blockedByCircuitBreaker?: boolean;
        room: CollabRoomRecord;
      };

      if (g.json) {
        printOut(res, true);
        return;
      }
      if (res.post) {
        const wakeTag =
          res.wakeTargetHandles && res.wakeTargetHandles.length > 0
            ? ` · woke=${res.wakeTargetHandles.map((h) => `@${h}`).join(",")}`
            : "";
        printOut(`${formatPostLine(res.post)}${wakeTag}`, false);
      } else {
        printOut(
          `Post ${res.accepted ? "accepted" : "not accepted"} on ${roomId}${
            res.blockedByCircuitBreaker ? " (blocked by circuit breaker)" : ""
          }`,
          false,
        );
      }
    });

  roomsCmd
    .command("posts <roomId>")
    .description("List board posts in a collaboration room")
    .option("--channel <name>", "Filter by board channel name")
    .option("--after-seq <n>", "Return posts strictly after sequence number")
    .option("--limit <n>", "Max posts to return")
    .option("--include-unrevealed", "Include unrevealed blind council posts", false)
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.channel !== undefined) {
        qs.set("channel", validateChannel(String(opts.channel), "--channel"));
      }
      if (opts.afterSeq !== undefined) {
        qs.set("afterSeq", String(parseNonNegativeIntOption(String(opts.afterSeq), "--after-seq")));
      }
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(String(opts.limit), "--limit", 1, 1000)));
      }
      if (opts.includeUnrevealed) qs.set("includeUnrevealed", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(
        `/api/v1/rooms/${encodeURIComponent(roomId.trim())}/posts${suffix}`,
      )) as { posts: CollabBoardPost[] };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.posts || res.posts.length === 0) {
        printOut("No posts found.", false);
        return;
      }
      printOut(res.posts.map(formatPostLine).join("\n"), false);
    });

  const listRoomMembers = async (roomId: string): Promise<void> => {
    const g = program.opts<{ json: boolean }>();
    const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}`)) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
    };
    const payload = { roomId: res.room?.id ?? roomId.trim(), members: res.members ?? [] };
    if (g.json) {
      printOut(payload, true);
      return;
    }
    if (payload.members.length === 0) {
      printOut(`No members in room ${payload.roomId}.`, false);
      return;
    }
    printOut(
      [`Members of ${payload.roomId} (${payload.members.length}):`, ...payload.members.map(formatMemberLine)].join(
        "\n",
      ),
      false,
    );
  };

  const membersCmd = roomsCmd
    .command("members [roomId]")
    .alias("member")
    .description("List, add, or remove collaboration room members")
    .action(async (roomId: string | undefined) => {
      if (!roomId || !roomId.trim()) {
        throw new CliError(
          "roomId or subcommand is required (use `nous rooms members list|add|remove <roomId>` or `nous rooms members <roomId>`).",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      await listRoomMembers(roomId);
    });

  membersCmd
    .command("list <roomId>")
    .description("List members of a collaboration room")
    .action(async (roomId: string) => {
      await listRoomMembers(roomId);
    });

  membersCmd
    .command("add <roomId>")
    .description("Add a member to a collaboration room")
    .requiredOption("--handle <handle>", "Unique member handle (^[a-z0-9][a-z0-9_-]{0,31}$)")
    .option("--bot <botId>", "Nous Bot ID for nous_bot runtime")
    .option("--display-name <name>", "Human-readable display name")
    .option("--role <role>", "Member role: owner|coordinator|researcher|coder|reviewer|specialist|bot")
    .option("--runtime <kind>", "Runtime kind: pi_inproc|nous_bot|federation_peer|external_swarm|owner")
    .option("--node <id>", "Execution node ID")
    .option("--peer <id>", "Federation peer ID")
    .option("--provider <id>", "Optional ACP provider override")
    .option("--model <model>", "Optional model override")
    .option("--effort <level>", "Optional effort override")
    .option("--workspace-mode <mode>", "Workspace mode: inherit|readonly|worktree_cow")
    .option("--channels <csv>", "Comma-separated subscribed channels")
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const handle = validateHandle(String(opts.handle), "--handle");
      const role = opts.role !== undefined ? validateMemberRole(String(opts.role)) : undefined;
      const runtimeKind =
        opts.runtime !== undefined ? validateMemberRuntime(String(opts.runtime)) : undefined;
      const effort = opts.effort !== undefined ? validateEffort(String(opts.effort)) : undefined;
      const workspaceMode =
        opts.workspaceMode !== undefined
          ? validateWorkspaceMode(String(opts.workspaceMode))
          : undefined;
      const channels =
        opts.channels !== undefined
          ? (splitCsv(String(opts.channels)) ?? []).map((ch) => validateChannel(ch, "--channels"))
          : undefined;

      const body: Record<string, unknown> = {
        handle,
        ...(opts.displayName ? { displayName: String(opts.displayName).trim() } : {}),
        ...(role ? { role } : {}),
        ...(runtimeKind ? { runtimeKind } : {}),
        ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
        ...(opts.node ? { nodeId: String(opts.node).trim() } : {}),
        ...(opts.peer ? { peerId: String(opts.peer).trim() } : {}),
        ...(opts.provider ? { provider: String(opts.provider).trim() } : {}),
        ...(opts.model ? { model: String(opts.model).trim() } : {}),
        ...(effort ? { effort } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
        ...(channels && channels.length > 0 ? { channels } : {}),
      };

      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/members`, {
        method: "POST",
        body: JSON.stringify(body),
      })) as { member: CollabMemberRecord };

      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Added member to ${roomId}:\n${formatMemberLine(res.member)}`, false);
    });

  membersCmd
    .command("remove <roomId> <memberId>")
    .description("Remove a member from a collaboration room")
    .action(async (roomId: string, memberId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(
        `/api/v1/rooms/${encodeURIComponent(roomId.trim())}/members/${encodeURIComponent(memberId.trim())}`,
        { method: "DELETE" },
      )) as { ok: true; removed: CollabMemberRecord | boolean };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Removed member ${memberId} from room ${roomId}.`, false);
    });

  roomsCmd
    .command("council <roomId>")
    .description("Advance a Council room through blind, reveal, synthesis, decide, or reset stages")
    .requiredOption("--action <action>", "Council action: start_blind|reveal|start_synthesis|decide|reset")
    .option("--round-id <id>", "Blind round identifier")
    .option("--participants <csv>", "Comma-separated participant handles for start_blind")
    .option("--chair <handle>", "Chair handle for start_synthesis")
    .option("--summary <text>", "Decision summary for decide")
    .option("--decided-by <handle>", "Decision author handle for decide")
    .option("--prompt <text>", "Optional prompt/instruction for council members")
    .option("--no-wake", "Do not wake target council members")
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const action = String(opts.action).trim() as CouncilAdvanceAction;
      if (!VALID_COUNCIL_ACTIONS.includes(action)) {
        throw new CliError(
          `Invalid --action "${action}". Expected one of: ${VALID_COUNCIL_ACTIONS.join(", ")}.`,
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const participantHandles =
        opts.participants !== undefined
          ? (splitCsv(String(opts.participants)) ?? []).map((h) =>
              validateHandle(h, "--participants"),
            )
          : undefined;
      const chairHandle =
        opts.chair !== undefined ? validateHandle(String(opts.chair), "--chair") : undefined;
      const decidedBy =
        opts.decidedBy !== undefined
          ? validateHandle(String(opts.decidedBy), "--decided-by")
          : undefined;

      const body: Record<string, unknown> = {
        action,
        ...(opts.roundId ? { roundId: String(opts.roundId).trim() } : {}),
        ...(participantHandles && participantHandles.length > 0 ? { participantHandles } : {}),
        ...(chairHandle ? { chairHandle } : {}),
        ...(opts.summary ? { summary: String(opts.summary).trim() } : {}),
        ...(decidedBy ? { decidedBy } : {}),
        ...(opts.prompt ? { prompt: String(opts.prompt).trim() } : {}),
        ...(opts.wake === false ? { wake: false } : {}),
      };

      const res = (await hubApi(
        `/api/v1/rooms/${encodeURIComponent(roomId.trim())}/council/advance`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )) as {
        room: CollabRoomRecord;
        councilStage: CollabCouncilStage;
        wakeTargetHandles: string[];
        revealedSeqs?: number[];
        instruction?: string;
      };

      if (g.json) {
        printOut(res, true);
        return;
      }
      const extra = [
        `stage=${res.councilStage}`,
        ...(res.revealedSeqs?.length ? [`revealed=${res.revealedSeqs.join(",")}`] : []),
        ...(res.wakeTargetHandles?.length
          ? [`woke=${res.wakeTargetHandles.map((h) => `@${h}`).join(",")}`]
          : []),
      ];
      printOut(`Council ${res.room?.id ?? roomId} advanced (${action}): ${extra.join(", ")}`, false);
    });

  roomsCmd
    .command("goal <roomId>")
    .description("Update the shared Goal Blackboard of a collaboration room")
    .option("--title <title>", "Goal title")
    .option("--objective <text>", "Goal objective")
    .option("--acceptance <csv>", "Comma-separated acceptance criteria")
    .option("--decision <summary>", "Append a decision summary to the blackboard")
    .option("--decided-by <handle>", "Author handle for --decision (defaults to owner)")
    .option("--resolve-question <id>", "Mark an open question ID as resolved")
    .option("--expected-revision <n>", "Optimistic concurrency revision guard")
    .action(async (roomId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.title !== undefined) body.title = String(opts.title).trim();
      if (opts.objective !== undefined) body.objective = String(opts.objective).trim();
      if (opts.acceptance !== undefined) {
        body.acceptanceCriteria = splitCsv(String(opts.acceptance)) ?? [];
      }
      if (opts.decision !== undefined) {
        const summary = String(opts.decision).trim();
        if (!summary) {
          throw new CliError("--decision must be a non-empty summary.", {
            code: "CLI_USAGE_ERROR",
            exitCode: 2,
          });
        }
        const decidedBy =
          opts.decidedBy !== undefined
            ? validateHandle(String(opts.decidedBy), "--decided-by")
            : "owner";
        body.appendDecision = { summary, decidedBy };
      }
      if (opts.resolveQuestion !== undefined) {
        body.resolveOpenQuestionId = String(opts.resolveQuestion).trim();
      }
      if (opts.expectedRevision !== undefined) {
        body.expectedRevision = parseNonNegativeIntOption(
          String(opts.expectedRevision),
          "--expected-revision",
        );
      }
      if (
        body.title === undefined &&
        body.objective === undefined &&
        body.acceptanceCriteria === undefined &&
        body.appendDecision === undefined &&
        body.resolveOpenQuestionId === undefined
      ) {
        throw new CliError(
          "At least one goal update flag (--title, --objective, --acceptance, --decision, --resolve-question) is required.",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }

      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/goal`, {
        method: "PATCH",
        body: JSON.stringify(body),
      })) as { room: CollabRoomRecord; goal: CollabGoalBlackboard };

      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Updated goal for ${res.room?.id ?? roomId} (rev=${res.goal?.revision ?? 0}): ${res.goal?.title ?? res.goal?.objective ?? "ok"}`,
        false,
      );
    });

  roomsCmd
    .command("task <roomId>")
    .description("Upsert a DAG task node on a collaboration room blackboard")
    .requiredOption("--task-id <id>", "Task identifier")
    .requiredOption("--title <title>", "Task title")
    .option("--assignee <handle>", "Assignee member handle")
    .option("--depends-on <csv>", "Comma-separated prerequisite task IDs")
    .option("--status <status>", "Task status: todo|running|review|done|failed|cancelled")
    .option("--verify-command <cmd>", "Optional verification command")
    .option("--verify-passed", "Mark task verification as passed")
    .option("--summary <text>", "Optional task summary or result")
    .action(async (roomId: string, opts, cmd: Command) => {
      const g = program.opts<{ json: boolean }>();
      const taskId = String(opts.taskId).trim();
      const title = String(opts.title).trim();
      if (!taskId || !title) {
        throw new CliError("--task-id and --title must be non-empty.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const assigneeHandle =
        opts.assignee !== undefined
          ? validateHandle(String(opts.assignee), "--assignee")
          : undefined;
      const dependsOn =
        opts.dependsOn !== undefined ? (splitCsv(String(opts.dependsOn)) ?? []) : undefined;
      const status = opts.status !== undefined ? validateTaskStatus(String(opts.status)) : undefined;
      const explicitVerifyPassed =
        cmd.getOptionValueSource("verifyPassed") === "cli"
          ? Boolean(opts.verifyPassed)
          : undefined;

      const body: Record<string, unknown> = {
        taskId,
        title,
        ...(assigneeHandle ? { assigneeHandle } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(status ? { status } : {}),
        ...(opts.verifyCommand ? { verifyCommand: String(opts.verifyCommand).trim() } : {}),
        ...(explicitVerifyPassed !== undefined ? { verifyPassed: explicitVerifyPassed } : {}),
        ...(opts.summary !== undefined ? { summary: String(opts.summary).trim() } : {}),
      };

      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/tasks`, {
        method: "POST",
        body: JSON.stringify(body),
      })) as {
        room: CollabRoomRecord;
        task: CollabTaskNode;
        readyTasks: CollabTaskNode[];
        transitionedToReview: boolean;
      };

      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Upserted task on ${res.room?.id ?? roomId}: ${formatTaskLine(res.task).trim()} (ready=${res.readyTasks?.length ?? 0}${res.transitionedToReview ? ", transitionedToReview=true" : ""})`,
        false,
      );
    });

  roomsCmd
    .command("dispatch <roomId>")
    .description("Dispatch ready DAG tasks in a collaboration room to assigned members")
    .option("--tasks <csv>", "Optional comma-separated subset of task IDs to dispatch")
    .option("--cwd <dir>", "Optional working directory override")
    .option("--sandbox", "Enable OS sandbox for dispatched turns")
    .option("--no-sandbox", "Disable OS sandbox for dispatched turns")
    .action(async (roomId: string, opts, cmd: Command) => {
      const g = program.opts<{ json: boolean }>();
      const taskIds = opts.tasks !== undefined ? (splitCsv(String(opts.tasks)) ?? []) : undefined;
      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      const body: Record<string, unknown> = {
        ...(taskIds && taskIds.length > 0 ? { taskIds } : {}),
        ...(opts.cwd ? { cwd: normalizeRemotePathInput(String(opts.cwd)) } : {}),
        ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
      };
      const res = (await hubApi(
        `/api/v1/rooms/${encodeURIComponent(roomId.trim())}/tasks/dispatch`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )) as {
        room: CollabRoomRecord;
        dispatched: unknown[];
        skipped: unknown[];
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Dispatched tasks on ${res.room?.id ?? roomId}: dispatched=${res.dispatched?.length ?? 0}, skipped=${res.skipped?.length ?? 0}`,
        false,
      );
    });

  roomsCmd
    .command("pause <roomId>")
    .description("Pause a collaboration room and halt automated wakes")
    .action(async (roomId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/pause`, {
        method: "POST",
      })) as { room: CollabRoomRecord };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomSummaryHuman(res.room), false);
    });

  roomsCmd
    .command("resume <roomId>")
    .description("Resume a paused collaboration room")
    .action(async (roomId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/resume`, {
        method: "POST",
      })) as { room: CollabRoomRecord };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomSummaryHuman(res.room), false);
    });

  roomsCmd
    .command("archive <roomId>")
    .description("Archive a collaboration room")
    .action(async (roomId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/rooms/${encodeURIComponent(roomId.trim())}/archive`, {
        method: "POST",
      })) as { room: CollabRoomRecord };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRoomSummaryHuman(res.room), false);
    });
}
