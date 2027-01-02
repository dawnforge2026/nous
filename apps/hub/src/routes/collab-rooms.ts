import type { Hono } from "hono";
import { CollabBlackboardCapError, CollabCycleError } from "@nous/collab-core";
import { GuardrailError } from "@nous/core-engine";
import {
  CollabRoomKindSchema,
  CollabRoomStatusSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function mapCollabRoomErrorStatus(err: GuardrailError): 400 | 403 | 404 | 409 | 503 {
  if (
    err.code === "COLLAB_ROOM_NOT_FOUND" ||
    err.code === "COLLAB_MEMBER_NOT_FOUND" ||
    err.code === "SESSION_NOT_FOUND" ||
    err.code === "RACE_NOT_FOUND" ||
    err.code === "BOT_NOT_FOUND"
  ) {
    return 404;
  }
  if (
    err.code === "COLLAB_ROOM_EXISTS" ||
    err.code === "COLLAB_MEMBER_CONFLICT" ||
    err.code === "COLLAB_MEMBER_HANDLE_CONFLICT"
  ) {
    return 409;
  }
  if (err.code === "FORBIDDEN_ROOM_SCOPE") {
    return 403;
  }
  if (err.code === "NODE_OFFLINE") {
    return 503;
  }
  return 400;
}

function handleCollabRoomError(
  c: import("hono").Context,
  err: unknown,
): Response {
  if (err instanceof CollabCycleError) {
    return c.json(
      {
        error: err.code,
        message: err.message,
        taskId: err.taskId,
        cyclePath: err.cyclePath,
      },
      400,
    );
  }
  if (err instanceof CollabBlackboardCapError) {
    return c.json(
      {
        error: err.code,
        message: err.message,
        field: err.field,
        cap: err.cap,
      },
      400,
    );
  }
  if (err instanceof GuardrailError) {
    return c.json(
      { error: err.code, message: err.message },
      mapCollabRoomErrorStatus(err),
    );
  }
  if (
    (err instanceof Error && err.name === "ZodError") ||
    err instanceof SyntaxError
  ) {
    return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
  }
  if (
    err instanceof Error &&
    err.message.includes("Goal blackboard revision conflict")
  ) {
    return c.json({ error: "COLLAB_GOAL_REVISION_CONFLICT", message: err.message }, 409);
  }
  throw err;
}

async function parseOptionalJsonBody(
  c: import("hono").Context,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const text = await c.req.text();
    if (!text.trim()) {
      return { ok: true, value: {} };
    }
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: c.json(
          { error: "VALIDATION_ERROR", message: "Request body must be a JSON object" },
          400,
        ),
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      response: c.json(
        {
          error: "VALIDATION_ERROR",
          message: err instanceof Error ? err.message : "Invalid JSON request body",
        },
        400,
      ),
    };
  }
}

export function registerCollabRoomRoutes(app: Hono, ctx: HubContext): void {
  // List CollabRooms
  app.get("/api/v1/rooms", (c) => {
    try {
      const statusRaw = c.req.query("status")?.trim();
      const status =
        statusRaw === "all"
          ? "all"
          : statusRaw
            ? CollabRoomStatusSchema.parse(statusRaw)
            : undefined;
      const kindRaw = c.req.query("kind")?.trim();
      const kind = kindRaw ? CollabRoomKindSchema.parse(kindRaw) : undefined;
      const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const parentSessionId = c.req.query("parentSessionId")?.trim() || undefined;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;

      const rooms = ctx.services.collabRooms.listRooms({
        ...(status ? { status } : {}),
        ...(kind ? { kind } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      });
      return c.json({ rooms }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Create CollabRoom
  app.post("/api/v1/rooms", async (c) => {
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = ctx.services.collabRooms.createRoom(
        body.value as unknown as Parameters<typeof ctx.services.collabRooms.createRoom>[0],
      );
      return c.json(result, 201);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Get CollabRoom details (room, members, posts, tasks, usageTotals)
  app.get("/api/v1/rooms/:id", (c) => {
    const id = c.req.param("id");
    const viewerMemberId = c.req.query("viewerMemberId")?.trim() || undefined;
    const includeUnrevealedParam = c.req.query("includeUnrevealed")?.trim();
    const includeUnrevealed =
      includeUnrevealedParam === "1" || includeUnrevealedParam === "true"
        ? true
        : includeUnrevealedParam === "0" || includeUnrevealedParam === "false"
          ? false
          : undefined;
    const detail = ctx.services.collabRooms.getRoomDetail(id, {
      ...(viewerMemberId ? { viewerMemberId } : {}),
      ...(includeUnrevealed !== undefined ? { includeUnrevealed } : {}),
    });
    if (!detail) {
      return c.json(
        { error: "COLLAB_ROOM_NOT_FOUND", message: `Unknown collab room: ${id}` },
        404,
      );
    }
    return c.json(detail, 200);
  });

  // Update CollabRoom metadata/config
  app.patch("/api/v1/rooms/:id", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const room = ctx.services.collabRooms.updateRoom(
        id,
        body.value as Parameters<typeof ctx.services.collabRooms.updateRoom>[1],
      );
      return c.json({ room }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Add member to room
  app.post("/api/v1/rooms/:id/members", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const member = ctx.services.collabRooms.addMemberToRoom(
        id,
        body.value as unknown as Parameters<typeof ctx.services.collabRooms.addMemberToRoom>[1],
      );
      return c.json({ member }, 201);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Remove member from room
  app.delete("/api/v1/rooms/:id/members/:memberId", (c) => {
    const id = c.req.param("id");
    const memberId = c.req.param("memberId");
    const reason = c.req.query("reason")?.trim() || undefined;
    try {
      const removed = ctx.services.collabRooms.removeMemberFromRoom(id, memberId, reason);
      return c.json({ ok: true, removed }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // List room posts
  app.get("/api/v1/rooms/:id/posts", (c) => {
    const id = c.req.param("id");
    try {
      const channel = c.req.query("channel")?.trim() || undefined;
      const afterSeqRaw = c.req.query("afterSeq");
      const afterSeq =
        afterSeqRaw !== undefined && afterSeqRaw !== ""
          ? Number.parseInt(afterSeqRaw, 10)
          : undefined;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
      const includeUnrevealedParam = c.req.query("includeUnrevealed")?.trim();
      const includeUnrevealed =
        includeUnrevealedParam === "1" || includeUnrevealedParam === "true"
          ? true
          : undefined;
      const viewerMemberId = c.req.query("viewerMemberId")?.trim() || undefined;

      const posts = ctx.services.collabRooms.listPosts(id, {
        ...(channel ? { channel } : {}),
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(includeUnrevealed !== undefined ? { includeUnrevealed } : {}),
        ...(viewerMemberId ? { viewerMemberId } : {}),
      });
      return c.json({ posts }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Post to room board
  app.post("/api/v1/rooms/:id/posts", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const duplicateOutcome =
        body.value.duplicateOutcome === "held" || body.value.duplicateOutcome === "suppressed"
          ? body.value.duplicateOutcome
          : undefined;
      const skipWakes = body.value.wake === false;
      const result = await ctx.services.collabRooms.postToBoard(
        id,
        body.value as unknown as Parameters<typeof ctx.services.collabRooms.postToBoard>[1],
        {
          ...(duplicateOutcome ? { duplicateOutcome } : {}),
          ...(skipWakes ? { skipWakes: true } : {}),
        },
      );
      return c.json(result, result.accepted ? 201 : 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Advance council stage
  app.post("/api/v1/rooms/:id/council/advance", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = await ctx.services.collabRooms.advanceCouncil(
        id,
        body.value as unknown as Parameters<typeof ctx.services.collabRooms.advanceCouncil>[1],
      );
      return c.json(result, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Update room goal blackboard
  app.patch("/api/v1/rooms/:id/goal", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = ctx.services.collabRooms.updateRoomGoal(
        id,
        body.value as Parameters<typeof ctx.services.collabRooms.updateRoomGoal>[1],
      );
      return c.json(result, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Upsert room DAG task
  app.post("/api/v1/rooms/:id/tasks", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = ctx.services.collabRooms.upsertRoomTaskById(
        id,
        body.value as unknown as Parameters<typeof ctx.services.collabRooms.upsertRoomTaskById>[1],
      );
      return c.json(result, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Dispatch ready DAG frontier tasks
  app.post("/api/v1/rooms/:id/tasks/dispatch", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const taskIds = Array.isArray(body.value.taskIds)
        ? body.value.taskIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const result = await ctx.services.collabRooms.dispatchReadyTasks(
        id,
        taskIds ? { taskIds } : undefined,
      );
      return c.json(result, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Pause / Resume / Archive
  app.post("/api/v1/rooms/:id/pause", (c) => {
    const id = c.req.param("id");
    try {
      const room = ctx.services.collabRooms.pauseRoom(id);
      return c.json({ room }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  app.post("/api/v1/rooms/:id/resume", (c) => {
    const id = c.req.param("id");
    try {
      const room = ctx.services.collabRooms.resumeRoom(id);
      return c.json({ room }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  app.post("/api/v1/rooms/:id/archive", async (c) => {
    const id = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const reason =
        typeof body.value.reason === "string" ? body.value.reason.trim() : undefined;
      const room = ctx.services.collabRooms.archiveRoom(id, reason);
      return c.json({ room }, 200);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Promote existing 1:1 session into a multi-agent CollabRoom
  app.post("/api/v1/sessions/:id/promote-to-room", async (c) => {
    const sessionId = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = ctx.services.collabRooms.promoteSessionToRoom(
        sessionId,
        body.value as Parameters<typeof ctx.services.collabRooms.promoteSessionToRoom>[1],
      );
      return c.json(result, 201);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });

  // Promote existing Multi-Lane Race into a Council CollabRoom
  app.post("/api/v1/races/:id/promote-to-council", async (c) => {
    const raceId = c.req.param("id");
    const body = await parseOptionalJsonBody(c);
    if (!body.ok) return body.response;
    try {
      const result = await ctx.services.collabRooms.promoteRaceToCouncil(
        raceId,
        body.value as Parameters<typeof ctx.services.collabRooms.promoteRaceToCouncil>[1],
      );
      return c.json(result, 201);
    } catch (err) {
      return handleCollabRoomError(c, err);
    }
  });
}
