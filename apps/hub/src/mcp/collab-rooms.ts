import type { CollabMemberRecord } from "@nous/protocol";
import type { SessionRecord } from "@nous/core-engine";
import type { HubContext } from "../context.js";
import { normalizeOptionalString } from "./input-normalize.js";

function requireRoomMemberAccess(
  ctx: HubContext,
  roomId: string,
  callerSess: SessionRecord,
  opts: { requireWrite: boolean },
): CollabMemberRecord {
  const cleanRoomId = roomId.trim();
  if (!cleanRoomId) {
    throw new Error("VALIDATION_ERROR: roomId is required");
  }
  const room = ctx.orchestrator.getCollabRoom(cleanRoomId);
  if (!room) {
    throw new Error(`COLLAB_ROOM_NOT_FOUND: Unknown room "${cleanRoomId}"`);
  }
  const member = ctx.services.collabRooms.resolveCallerMemberForRoom(
    cleanRoomId,
    callerSess,
  );
  if (!member || member.state === "killed") {
    throw new Error(
      `FORBIDDEN_ROOM_SCOPE: Session "${callerSess.id}" is not an active member of room "${cleanRoomId}".`,
    );
  }
  if (opts.requireWrite) {
    if (
      callerSess.ownerLockedReadonly ||
      ctx.orchestrator.isReadOnlyOrNonOwnerSession(callerSess.id)
    ) {
      throw new Error(
        `FORBIDDEN_ROOM_SCOPE: Read-only or non-owner guest session "${callerSess.id}" cannot mutate room "${cleanRoomId}".`,
      );
    }
  }
  return member;
}

/**
 * Registers the 4 CollabRoom MCP tools under the existing `delegation` group
 * (preserving frozen `McpToolGroupSchema` and deterministic KV-cache tool ordering):
 * - `nous_room_read` (L0)
 * - `nous_room_post` (L1)
 * - `nous_room_goal_update` (L1)
 * - `nous_room_task_upsert` (L1)
 */
export function registerCollabRoomMcpTools(ctx: HubContext): void {
  // L0: Read room summary, members, goal, tasks, and visible posts
  ctx.tools.registerTool(
    {
      name: "nous_room_read",
      description:
        "Read a CollabRoom's summary, active members, Goal Blackboard, Task DAG, and visible Board posts (strictly hiding unrevealed peer blind posts). Caller must be an active member of the target room.",
      level: "L0",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          roomId: { type: "string", description: "Target CollabRoom ID" },
          channel: { type: "string", description: "Optional channel filter (default all visible)" },
          afterSeq: { type: "number", description: "Optional sequence cursor; return posts with seq > afterSeq" },
          limit: { type: "number", description: "Max posts to return (default 100)" },
        },
        required: ["roomId"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const roomId = String(args.roomId ?? "").trim();
      const member = requireRoomMemberAccess(ctx, roomId, callerSess, {
        requireWrite: false,
      });

      const detail = ctx.services.collabRooms.getRoomDetail(roomId, {
        viewerMemberId: member.memberId,
        includeUnrevealed: false,
      });
      if (!detail) {
        throw new Error(`COLLAB_ROOM_NOT_FOUND: Unknown room "${roomId}"`);
      }

      const channel = normalizeOptionalString(args.channel);
      const afterSeq =
        typeof args.afterSeq === "number" && Number.isFinite(args.afterSeq)
          ? Math.trunc(args.afterSeq)
          : undefined;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(500, Math.trunc(args.limit)))
          : 100;

      const posts = ctx.services.collabRooms.listPosts(roomId, {
        ...(channel ? { channel } : {}),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        limit,
        viewerMemberId: member.memberId,
        includeUnrevealed: false,
      });

      return {
        room: detail.room,
        viewerMemberId: member.memberId,
        viewerHandle: member.handle,
        members: detail.members,
        goal: detail.room.goal,
        tasks: detail.tasks,
        posts,
        usageTotals: detail.usageTotals,
      };
    },
  );

  // L1: Post explicitly to the room Board on behalf of the caller's member record
  ctx.tools.registerTool(
    {
      name: "nous_room_post",
      description:
        "Publish a message to a CollabRoom Board on behalf of your member handle. When called during an active room turn, prevents duplicate auto-posting of your final turn text.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          roomId: { type: "string", description: "Target CollabRoom ID" },
          content: { type: "string", description: "Post content (supports @handle mentions)" },
          channel: { type: "string", description: "Target channel name (default 'main')" },
          kind: {
            type: "string",
            enum: [
              "chat",
              "brief",
              "finding",
              "critique",
              "decision",
              "handoff",
              "synthesis",
              "task_report",
            ],
            description: "Board post kind (default 'chat')",
          },
          mentions: {
            type: "array",
            items: { type: "string" },
            description: "Optional explicit @handle mentions override",
          },
          seenSeq: {
            type: "number",
            description: "Optional optimistic Commit Gate seenSeq (for open-floor rooms)",
          },
        },
        required: ["roomId", "content"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const roomId = String(args.roomId ?? "").trim();
      const member = requireRoomMemberAccess(ctx, roomId, callerSess, {
        requireWrite: true,
      });

      const content = String(args.content ?? "").trim();
      const channel = normalizeOptionalString(args.channel);
      const kind = normalizeOptionalString(args.kind);
      const mentions = Array.isArray(args.mentions)
        ? args.mentions.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : undefined;
      const seenSeq =
        typeof args.seenSeq === "number" && Number.isFinite(args.seenSeq)
          ? Math.trunc(args.seenSeq)
          : undefined;

      const result = await ctx.services.collabRooms.postToBoard(roomId, {
        authorId: member.memberId,
        content,
        ...(channel ? { channel } : {}),
        ...(kind ? { kind: kind as Parameters<typeof ctx.services.collabRooms.postToBoard>[1]["kind"] } : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(seenSeq !== undefined ? { seenSeq } : {}),
        privateTraceRef: {
          sessionId: callerSess.id,
          turnIndex: callerSess.turnCount,
          stepCount: callerSess.stepCount,
        },
      });

      // Mark in-flight room wake as already posted explicitly so handleSessionTurnFinished won't double-post
      ctx.services.collabRooms.markInFlightWakePostedExplicitly(callerSess.id);

      return result;
    },
  );

  // L1: Update Goal Blackboard metadata, decisions, or open questions
  ctx.tools.registerTool(
    {
      name: "nous_room_goal_update",
      description:
        "Update a CollabRoom's shared Goal Blackboard (title, objective, acceptanceCriteria, decisions, or openQuestions). Caller must be an active write-capable member.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          roomId: { type: "string", description: "Target CollabRoom ID" },
          title: { type: "string" },
          objective: { type: "string" },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
          appendDecision: {
            type: "object",
            properties: {
              id: { type: "string" },
              summary: { type: "string" },
              decidedBy: { type: "string" },
              atSeq: { type: "number" },
            },
            required: ["summary"],
          },
          upsertOpenQuestion: {
            type: "object",
            properties: {
              id: { type: "string" },
              question: { type: "string" },
              raisedBy: { type: "string" },
              resolved: { type: "boolean" },
              resolvedAtSeq: { type: "number" },
            },
            required: ["id", "question"],
          },
          resolveOpenQuestionId: { type: "string" },
          expectedRevision: { type: "number" },
        },
        required: ["roomId"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const roomId = String(args.roomId ?? "").trim();
      const member = requireRoomMemberAccess(ctx, roomId, callerSess, {
        requireWrite: true,
      });

      const title = normalizeOptionalString(args.title);
      const objective = typeof args.objective === "string" ? args.objective : undefined;
      const acceptanceCriteria = Array.isArray(args.acceptanceCriteria)
        ? args.acceptanceCriteria.filter((v): v is string => typeof v === "string")
        : undefined;
      const rawDecision =
        args.appendDecision && typeof args.appendDecision === "object" && !Array.isArray(args.appendDecision)
          ? (args.appendDecision as Record<string, unknown>)
          : undefined;
      const appendDecision = rawDecision
        ? {
            ...(typeof rawDecision.id === "string" && rawDecision.id.trim()
              ? { id: rawDecision.id.trim() }
              : {}),
            summary: String(rawDecision.summary ?? "").trim(),
            decidedBy:
              typeof rawDecision.decidedBy === "string" && rawDecision.decidedBy.trim()
                ? rawDecision.decidedBy.trim()
                : member.handle,
            ...(typeof rawDecision.atSeq === "number" && Number.isFinite(rawDecision.atSeq)
              ? { atSeq: Math.trunc(rawDecision.atSeq) }
              : {}),
          }
        : undefined;
      const rawQuestion =
        args.upsertOpenQuestion &&
        typeof args.upsertOpenQuestion === "object" &&
        !Array.isArray(args.upsertOpenQuestion)
          ? (args.upsertOpenQuestion as Record<string, unknown>)
          : undefined;
      const upsertOpenQuestion = rawQuestion
        ? {
            id: String(rawQuestion.id ?? "").trim(),
            question: String(rawQuestion.question ?? "").trim(),
            raisedBy:
              typeof rawQuestion.raisedBy === "string" && rawQuestion.raisedBy.trim()
                ? rawQuestion.raisedBy.trim()
                : member.handle,
            resolved: Boolean(rawQuestion.resolved),
            ...(typeof rawQuestion.resolvedAtSeq === "number" &&
            Number.isFinite(rawQuestion.resolvedAtSeq)
              ? { resolvedAtSeq: Math.trunc(rawQuestion.resolvedAtSeq) }
              : {}),
          }
        : undefined;
      const resolveOpenQuestionId = normalizeOptionalString(args.resolveOpenQuestionId);
      const expectedRevision =
        typeof args.expectedRevision === "number" && Number.isFinite(args.expectedRevision)
          ? Math.trunc(args.expectedRevision)
          : undefined;

      return ctx.services.collabRooms.updateRoomGoal(roomId, {
        ...(title !== undefined ? { title } : {}),
        ...(objective !== undefined ? { objective } : {}),
        ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
        ...(appendDecision ? { appendDecision } : {}),
        ...(upsertOpenQuestion ? { upsertOpenQuestion } : {}),
        ...(resolveOpenQuestionId ? { resolveOpenQuestionId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      });
    },
  );

  // L1: Upsert DAG task node (fail-closed cycle rejection)
  ctx.tools.registerTool(
    {
      name: "nous_room_task_upsert",
      description:
        "Create or update a task node in a CollabRoom's Goal Task DAG (strictly rejects dependency cycles fail-closed). Caller must be an active write-capable member.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          roomId: { type: "string", description: "Target CollabRoom ID" },
          taskId: { type: "string" },
          title: { type: "string" },
          assigneeHandle: { type: "string" },
          dependsOn: { type: "array", items: { type: "string" } },
          status: {
            type: "string",
            enum: ["todo", "running", "review", "done", "failed", "cancelled"],
          },
          verifyCommand: { type: "string" },
          verifyPassed: { type: "boolean" },
          summary: { type: "string" },
        },
        required: ["roomId", "taskId", "title"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const roomId = String(args.roomId ?? "").trim();
      requireRoomMemberAccess(ctx, roomId, callerSess, {
        requireWrite: true,
      });

      const taskId = String(args.taskId ?? "").trim();
      const title = String(args.title ?? "").trim();
      const assigneeHandle = normalizeOptionalString(args.assigneeHandle);
      const dependsOn = Array.isArray(args.dependsOn)
        ? args.dependsOn.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : [];
      const status = normalizeOptionalString(args.status);
      const verifyCommand = normalizeOptionalString(args.verifyCommand);
      const verifyPassed =
        typeof args.verifyPassed === "boolean" ? args.verifyPassed : undefined;
      const summary = typeof args.summary === "string" ? args.summary : undefined;

      return ctx.services.collabRooms.upsertRoomTaskById(roomId, {
        taskId,
        title,
        dependsOn,
        ...(assigneeHandle ? { assigneeHandle } : {}),
        ...(status
          ? {
              status: status as Parameters<
                typeof ctx.services.collabRooms.upsertRoomTaskById
              >[1]["status"],
            }
          : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(verifyPassed !== undefined ? { verifyPassed } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    },
  );
}
