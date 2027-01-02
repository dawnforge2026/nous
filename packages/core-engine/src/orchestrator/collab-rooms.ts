import {
  createInitialStallWatchdogState,
  type CollabRoomState,
  type StallWatchdogState,
} from "@nous/collab-core";
import {
  COLLAB_DEFAULT_CHANNEL,
  CollabBoardPostSchema,
  CollabGoalBlackboardSchema,
  CollabMemberRecordSchema,
  CollabRoomConfigSchema,
  CollabRoomRecordSchema,
  CollabTaskNodeSchema,
  type CollabBoardPost,
  type CollabCouncilStage,
  type CollabFloorPolicy,
  type CollabGoalBlackboard,
  type CollabMemberRecord,
  type CollabMemberState,
  type CollabMemberUsage,
  type CollabRoomConfig,
  type CollabRoomKind,
  type CollabRoomRecord,
  type CollabRoomStatus,
  type CollabTaskNode,
  type EffortLevel,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError } from "./types.js";

export interface CollabRoomSummary extends CollabRoomRecord {
  memberCount: number;
  postCount: number;
  openTaskCount: number;
}

export interface ListCollabRoomsFilter {
  status?: CollabRoomStatus | "all";
  kind?: CollabRoomKind;
  workstreamId?: string;
  projectId?: string;
  parentSessionId?: string;
  limit?: number;
}

export interface ListCollabPostsFilter {
  channel?: string;
  afterSeq?: number;
  limit?: number;
  includeUnrevealed?: boolean;
  viewerMemberId?: string;
}

export interface UpdateCollabRoomPatch {
  title?: string;
  floorPolicy?: CollabFloorPolicy;
  status?: CollabRoomStatus;
  councilStage?: CollabCouncilStage;
  activeBlindRoundId?: string | null;
  workstreamId?: string | null;
  projectId?: string | null;
  parentSessionId?: string | null;
  goal?: CollabGoalBlackboard;
  config?: CollabRoomConfig;
  nextSeq?: number;
  botTurnsSinceOwner?: number;
  autoHopsSinceOwner?: number;
  watchdog?: StallWatchdogState;
  memberLastSeenGoalRevision?: Record<string, number>;
  updatedAt?: number;
}

export interface CollabRoomMemberLookup {
  roomId: string;
  member: CollabMemberRecord;
}

export interface CollabRoomTaskExecutionLookup {
  roomId: string;
  task: CollabTaskNode;
}

interface StoredWatchdogPayload {
  watchdog: StallWatchdogState;
  memberLastSeenGoalRevision: Record<string, number>;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseWatchdogPayload(raw: unknown): StoredWatchdogPayload {
  const fallback: StoredWatchdogPayload = {
    watchdog: createInitialStallWatchdogState(),
    memberLastSeenGoalRevision: {},
  };
  const parsed = parseJsonSafe<Record<string, unknown>>(raw, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fallback;
  }
  const source =
    parsed.watchdog && typeof parsed.watchdog === "object" && !Array.isArray(parsed.watchdog)
      ? (parsed.watchdog as Record<string, unknown>)
      : parsed;

  const watchdog: StallWatchdogState = {
    nudgeCount:
      typeof source.nudgeCount === "number" && Number.isFinite(source.nudgeCount)
        ? Math.max(0, Math.trunc(source.nudgeCount))
        : 0,
    lastNudgeAtMs:
      typeof source.lastNudgeAtMs === "number" && Number.isFinite(source.lastNudgeAtMs)
        ? Math.trunc(source.lastNudgeAtMs)
        : null,
    lastFingerprint:
      typeof source.lastFingerprint === "string" && source.lastFingerprint.length > 0
        ? source.lastFingerprint
        : null,
    cooldownMs:
      typeof source.cooldownMs === "number" && Number.isFinite(source.cooldownMs)
        ? Math.max(0, Math.trunc(source.cooldownMs))
        : 0,
    escalatedToOwner: Boolean(source.escalatedToOwner),
  };

  const memberLastSeenGoalRevision: Record<string, number> = {};
  const rawRevMap = parsed.memberLastSeenGoalRevision;
  if (rawRevMap && typeof rawRevMap === "object" && !Array.isArray(rawRevMap)) {
    for (const [k, v] of Object.entries(rawRevMap as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        memberLastSeenGoalRevision[k] = Math.trunc(v);
      }
    }
  }

  return { watchdog, memberLastSeenGoalRevision };
}

function serializeWatchdogPayload(
  watchdog: StallWatchdogState,
  memberLastSeenGoalRevision: Record<string, number>,
): string {
  return JSON.stringify({
    watchdog,
    memberLastSeenGoalRevision,
  });
}

function rowToRoom(
  row: Record<string, unknown>,
  tasksOverride?: CollabTaskNode[],
): CollabRoomRecord {
  const rawGoal = parseJsonSafe<Record<string, unknown>>(row.goal_json, {});
  const goal = CollabGoalBlackboardSchema.parse({
    ...rawGoal,
    ...(tasksOverride !== undefined ? { tasks: tasksOverride } : {}),
  });
  const config = CollabRoomConfigSchema.parse(
    parseJsonSafe<Record<string, unknown>>(row.config_json, {}),
  );

  return CollabRoomRecordSchema.parse({
    id: String(row.id),
    kind: row.kind,
    title: String(row.title),
    floorPolicy: row.floor_policy,
    status: row.status,
    councilStage: row.council_stage ?? "idle",
    ...(typeof row.active_blind_round_id === "string" && row.active_blind_round_id.trim()
      ? { activeBlindRoundId: row.active_blind_round_id.trim() }
      : {}),
    ...(typeof row.workstream_id === "string" && row.workstream_id.trim()
      ? { workstreamId: row.workstream_id.trim() }
      : {}),
    ...(typeof row.project_id === "string" && row.project_id.trim()
      ? { projectId: row.project_id.trim() }
      : {}),
    ...(typeof row.parent_session_id === "string" && row.parent_session_id.trim()
      ? { parentSessionId: row.parent_session_id.trim() }
      : {}),
    goal,
    config,
    nextSeq: Number(row.next_seq ?? 1),
    botTurnsSinceOwner: Number(row.bot_turns_since_owner ?? 0),
    autoHopsSinceOwner: Number(row.auto_hops_since_owner ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  });
}

function rowToMember(row: Record<string, unknown>): CollabMemberRecord {
  const channelsRaw = parseJsonSafe<unknown>(row.channels_json, [COLLAB_DEFAULT_CHANNEL]);
  const channels =
    Array.isArray(channelsRaw) && channelsRaw.length > 0
      ? channelsRaw.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : [COLLAB_DEFAULT_CHANNEL];
  const usage =
    typeof row.usage_json === "string" && row.usage_json.trim()
      ? parseJsonSafe<CollabMemberUsage | undefined>(row.usage_json, undefined)
      : undefined;

  return CollabMemberRecordSchema.parse({
    memberId: String(row.member_id),
    roomId: String(row.room_id),
    handle: String(row.handle),
    displayName: String(row.display_name),
    role: row.role,
    runtimeKind: row.runtime_kind,
    ...(typeof row.bot_id === "string" && row.bot_id.trim() ? { botId: row.bot_id.trim() } : {}),
    ...(typeof row.node_id === "string" && row.node_id.trim() ? { nodeId: row.node_id.trim() } : {}),
    ...(typeof row.peer_id === "string" && row.peer_id.trim() ? { peerId: row.peer_id.trim() } : {}),
    ...(typeof row.private_session_id === "string" && row.private_session_id.trim()
      ? { privateSessionId: row.private_session_id.trim() }
      : {}),
    ...(typeof row.provider === "string" && row.provider.trim()
      ? { provider: row.provider.trim() }
      : {}),
    ...(typeof row.model === "string" && row.model.trim() ? { model: row.model.trim() } : {}),
    ...(typeof row.effort === "string" && row.effort.trim()
      ? { effort: row.effort.trim() as EffortLevel }
      : {}),
    workspaceMode: row.workspace_mode ?? "inherit",
    ...(typeof row.worktree_branch === "string" && row.worktree_branch.trim()
      ? { worktreeBranch: row.worktree_branch.trim() }
      : {}),
    channels,
    state: row.state ?? "idle",
    lastReadSeq: Number(row.last_read_seq ?? 0),
    lastPostSeq: Number(row.last_post_seq ?? 0),
    lastActivityAt: Number(row.last_activity_at ?? row.updated_at ?? 0),
    ...(usage ? { usage } : {}),
  });
}

function rowToPost(row: Record<string, unknown>): CollabBoardPost {
  const mentionsRaw = parseJsonSafe<unknown>(row.mentions_json, []);
  const mentions = Array.isArray(mentionsRaw)
    ? mentionsRaw.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : [];
  const privateTraceRef =
    typeof row.private_trace_json === "string" && row.private_trace_json.trim()
      ? parseJsonSafe<Record<string, unknown> | undefined>(row.private_trace_json, undefined)
      : undefined;

  return CollabBoardPostSchema.parse({
    seq: Number(row.seq),
    roomId: String(row.room_id),
    channel: String(row.channel || COLLAB_DEFAULT_CHANNEL),
    authorId: String(row.author_id),
    authorHandle: String(row.author_handle),
    authorDisplayName: String(row.author_display_name),
    ...(typeof row.author_model_badge === "string" && row.author_model_badge.trim()
      ? { authorModelBadge: row.author_model_badge.trim() }
      : {}),
    kind: row.kind ?? "chat",
    mentions,
    ...(typeof row.blind_round_id === "string" && row.blind_round_id.trim()
      ? { blindRoundId: row.blind_round_id.trim() }
      : {}),
    revealed: Number(row.revealed ?? 1) === 1,
    content: String(row.content ?? ""),
    ...(privateTraceRef ? { privateTraceRef } : {}),
    createdAt: Number(row.created_at),
  });
}

function rowToTask(row: Record<string, unknown>): CollabTaskNode {
  const dependsOnRaw = parseJsonSafe<unknown>(row.depends_on_json, []);
  const dependsOn = Array.isArray(dependsOnRaw)
    ? dependsOnRaw.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    : [];
  const executionRef =
    typeof row.execution_ref_json === "string" && row.execution_ref_json.trim()
      ? parseJsonSafe<Record<string, unknown> | undefined>(row.execution_ref_json, undefined)
      : undefined;

  return CollabTaskNodeSchema.parse({
    taskId: String(row.task_id),
    title: String(row.title),
    ...(typeof row.assignee_handle === "string" && row.assignee_handle.trim()
      ? { assigneeHandle: row.assignee_handle.trim() }
      : {}),
    dependsOn,
    status: row.status ?? "todo",
    ...(executionRef ? { executionRef } : {}),
    ...(typeof row.verify_command === "string" && row.verify_command.trim()
      ? { verifyCommand: row.verify_command.trim() }
      : {}),
    ...(row.verify_passed !== null && row.verify_passed !== undefined
      ? { verifyPassed: Number(row.verify_passed) === 1 }
      : {}),
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
  });
}

/**
 * Layer 1 SQLite persistence store for unified `CollabRoom` state (v52).
 * Zero OS/IM conditionals; stores only committed board posts, member records,
 * goal/task DAG snapshots, and watchdog metadata (deltas remain strictly in-memory).
 */
export class CollabRoomStoreService {
  constructor(private readonly ctx: OrchestratorContext) {}

  private syncTasksInTx(roomId: string, tasks: readonly CollabTaskNode[], nowMs: number): void {
    const existingRows = this.ctx.coreDb.db
      .prepare("SELECT task_id FROM collab_room_tasks WHERE room_id = ?")
      .all(roomId) as Array<{ task_id: string }>;
    const keepIds = new Set(tasks.map((t) => t.taskId));
    for (const row of existingRows) {
      if (!keepIds.has(row.task_id)) {
        this.ctx.coreDb.db
          .prepare("DELETE FROM collab_room_tasks WHERE room_id = ? AND task_id = ?")
          .run(roomId, row.task_id);
      }
    }

    const upsertStmt = this.ctx.coreDb.db.prepare(
      `INSERT INTO collab_room_tasks (
         room_id, task_id, title, assignee_handle, depends_on_json, status,
         execution_ref_json, verify_command, verify_passed, summary, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(room_id, task_id) DO UPDATE SET
         title = excluded.title,
         assignee_handle = excluded.assignee_handle,
         depends_on_json = excluded.depends_on_json,
         status = excluded.status,
         execution_ref_json = excluded.execution_ref_json,
         verify_command = excluded.verify_command,
         verify_passed = excluded.verify_passed,
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
    );

    for (const task of tasks) {
      upsertStmt.run(
        roomId,
        task.taskId,
        task.title,
        task.assigneeHandle ?? null,
        JSON.stringify(task.dependsOn),
        task.status,
        task.executionRef ? JSON.stringify(task.executionRef) : null,
        task.verifyCommand ?? null,
        task.verifyPassed === undefined ? null : task.verifyPassed ? 1 : 0,
        task.summary ?? null,
        nowMs,
      );
    }
  }

  private upsertMemberInTx(member: CollabMemberRecord, nowMs: number): void {
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO collab_room_members (
           room_id, member_id, handle, display_name, role, runtime_kind,
           bot_id, node_id, peer_id, private_session_id,
           provider, model, effort, workspace_mode, worktree_branch,
           channels_json, state, last_read_seq, last_post_seq,
           last_activity_at, usage_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, member_id) DO UPDATE SET
           handle = excluded.handle,
           display_name = excluded.display_name,
           role = excluded.role,
           runtime_kind = excluded.runtime_kind,
           bot_id = excluded.bot_id,
           node_id = excluded.node_id,
           peer_id = excluded.peer_id,
           private_session_id = excluded.private_session_id,
           provider = excluded.provider,
           model = excluded.model,
           effort = excluded.effort,
           workspace_mode = excluded.workspace_mode,
           worktree_branch = excluded.worktree_branch,
           channels_json = excluded.channels_json,
           state = excluded.state,
           last_read_seq = excluded.last_read_seq,
           last_post_seq = excluded.last_post_seq,
           last_activity_at = excluded.last_activity_at,
           usage_json = excluded.usage_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        member.roomId,
        member.memberId,
        member.handle,
        member.displayName,
        member.role,
        member.runtimeKind,
        member.botId ?? null,
        member.nodeId ?? null,
        member.peerId ?? null,
        member.privateSessionId ?? null,
        member.provider ?? null,
        member.model ?? null,
        member.effort ?? null,
        member.workspaceMode,
        member.worktreeBranch ?? null,
        JSON.stringify(member.channels),
        member.state,
        member.lastReadSeq,
        member.lastPostSeq,
        member.lastActivityAt,
        member.usage ? JSON.stringify(member.usage) : null,
        nowMs,
      );
  }

  public createRoom(
    room: CollabRoomRecord,
    opts?: {
      members?: readonly CollabMemberRecord[];
      watchdog?: StallWatchdogState;
      memberLastSeenGoalRevision?: Record<string, number>;
    },
  ): CollabRoomRecord {
    const parsedRoom = CollabRoomRecordSchema.parse(room);
    const watchdog = opts?.watchdog ?? createInitialStallWatchdogState();
    const revMap = opts?.memberLastSeenGoalRevision ?? {};

    return this.ctx.coreDb.transaction(() => {
      const existing = this.ctx.coreDb.db
        .prepare("SELECT id FROM collab_rooms WHERE id = ?")
        .get(parsedRoom.id);
      if (existing) {
        throw new GuardrailError(
          "COLLAB_ROOM_EXISTS",
          `Collab room "${parsedRoom.id}" already exists`,
        );
      }

      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO collab_rooms (
             id, kind, title, floor_policy, status, council_stage, active_blind_round_id,
             workstream_id, project_id, parent_session_id,
             goal_json, config_json, next_seq, bot_turns_since_owner, auto_hops_since_owner,
             watchdog_state_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsedRoom.id,
          parsedRoom.kind,
          parsedRoom.title,
          parsedRoom.floorPolicy,
          parsedRoom.status,
          parsedRoom.councilStage,
          parsedRoom.activeBlindRoundId ?? null,
          parsedRoom.workstreamId ?? null,
          parsedRoom.projectId ?? null,
          parsedRoom.parentSessionId ?? null,
          JSON.stringify(parsedRoom.goal),
          JSON.stringify(parsedRoom.config),
          parsedRoom.nextSeq,
          parsedRoom.botTurnsSinceOwner,
          parsedRoom.autoHopsSinceOwner,
          serializeWatchdogPayload(watchdog, revMap),
          parsedRoom.createdAt,
          parsedRoom.updatedAt,
        );

      this.syncTasksInTx(parsedRoom.id, parsedRoom.goal.tasks, parsedRoom.updatedAt);

      if (opts?.members) {
        for (const m of opts.members) {
          this.upsertMemberInTx(CollabMemberRecordSchema.parse(m), parsedRoom.updatedAt);
        }
      }

      return parsedRoom;
    });
  }

  public getRoom(roomId: string): CollabRoomRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM collab_rooms WHERE id = ?")
      .get(roomId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const tasks = this.listTasks(roomId);
    return rowToRoom(row, tasks);
  }

  public findRoomByParentSessionId(
    parentSessionId: string,
    kind?: CollabRoomKind,
  ): CollabRoomRecord | null {
    const row = (
      kind
        ? this.ctx.coreDb.db
            .prepare(
              `SELECT * FROM collab_rooms
               WHERE parent_session_id = ? AND kind = ?
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(parentSessionId, kind)
        : this.ctx.coreDb.db
            .prepare(
              `SELECT * FROM collab_rooms
               WHERE parent_session_id = ?
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(parentSessionId)
    ) as Record<string, unknown> | undefined;
    if (!row) return null;
    return rowToRoom(row, this.listTasks(String(row.id)));
  }

  public getRoomState(roomId: string): CollabRoomState | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM collab_rooms WHERE id = ?")
      .get(roomId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const tasks = this.listTasks(roomId);
    const room = rowToRoom(row, tasks);
    const members = this.listMembers(roomId);
    const posts = this.listPosts(roomId, { includeUnrevealed: true });
    const { watchdog, memberLastSeenGoalRevision } = parseWatchdogPayload(
      row.watchdog_state_json,
    );
    return {
      room,
      members,
      posts,
      watchdog,
      memberLastSeenGoalRevision,
    };
  }

  public listRooms(filter?: ListCollabRoomsFilter): CollabRoomSummary[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.status && filter.status !== "all") {
      conditions.push("r.status = ?");
      args.push(filter.status);
    }
    if (filter?.kind) {
      conditions.push("r.kind = ?");
      args.push(filter.kind);
    }
    if (filter?.workstreamId) {
      conditions.push("r.workstream_id = ?");
      args.push(filter.workstreamId);
    }
    if (filter?.projectId) {
      conditions.push("r.project_id = ?");
      args.push(filter.projectId);
    }
    if (filter?.parentSessionId) {
      conditions.push("r.parent_session_id = ?");
      args.push(filter.parentSessionId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit =
      typeof filter?.limit === "number" && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(500, Math.trunc(filter.limit)))
        : 100;

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM collab_room_members m WHERE m.room_id = r.id) AS member_count,
                (SELECT COUNT(*) FROM collab_room_posts p WHERE p.room_id = r.id) AS post_count,
                (SELECT COUNT(*) FROM collab_room_tasks t WHERE t.room_id = r.id AND t.status IN ('todo', 'running')) AS open_task_count
         FROM collab_rooms r
         ${whereClause}
         ORDER BY r.updated_at DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const roomId = String(row.id);
      const room = rowToRoom(row, this.listTasks(roomId));
      return {
        ...room,
        memberCount: Number(row.member_count ?? 0),
        postCount: Number(row.post_count ?? 0),
        openTaskCount: Number(row.open_task_count ?? 0),
      };
    });
  }

  public updateRoom(roomId: string, patch: UpdateCollabRoomPatch): CollabRoomRecord {
    return this.ctx.coreDb.transaction(() => {
      const row = this.ctx.coreDb.db
        .prepare("SELECT * FROM collab_rooms WHERE id = ?")
        .get(roomId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new GuardrailError("COLLAB_ROOM_NOT_FOUND", `Unknown collab room: ${roomId}`);
      }
      const currentTasks = this.listTasks(roomId);
      const current = rowToRoom(row, currentTasks);
      const currentWatchdogPayload = parseWatchdogPayload(row.watchdog_state_json);
      const nowMs = patch.updatedAt ?? Date.now();

      const nextGoal = patch.goal ? CollabGoalBlackboardSchema.parse(patch.goal) : current.goal;
      const nextConfig = patch.config
        ? CollabRoomConfigSchema.parse(patch.config)
        : current.config;
      const nextActiveBlindRoundId =
        patch.activeBlindRoundId === undefined
          ? current.activeBlindRoundId
          : patch.activeBlindRoundId === null
            ? undefined
            : patch.activeBlindRoundId;
      const nextWorkstreamId =
        patch.workstreamId === undefined
          ? current.workstreamId
          : patch.workstreamId === null
            ? undefined
            : patch.workstreamId;
      const nextProjectId =
        patch.projectId === undefined
          ? current.projectId
          : patch.projectId === null
            ? undefined
            : patch.projectId;
      const nextParentSessionId =
        patch.parentSessionId === undefined
          ? current.parentSessionId
          : patch.parentSessionId === null
            ? undefined
            : patch.parentSessionId;

      const updated = CollabRoomRecordSchema.parse({
        ...current,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.floorPolicy !== undefined ? { floorPolicy: patch.floorPolicy } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.councilStage !== undefined ? { councilStage: patch.councilStage } : {}),
        activeBlindRoundId: nextActiveBlindRoundId,
        workstreamId: nextWorkstreamId,
        projectId: nextProjectId,
        parentSessionId: nextParentSessionId,
        goal: nextGoal,
        config: nextConfig,
        nextSeq: patch.nextSeq ?? current.nextSeq,
        botTurnsSinceOwner: patch.botTurnsSinceOwner ?? current.botTurnsSinceOwner,
        autoHopsSinceOwner: patch.autoHopsSinceOwner ?? current.autoHopsSinceOwner,
        updatedAt: nowMs,
      });

      const nextWatchdog = patch.watchdog ?? currentWatchdogPayload.watchdog;
      const nextRevMap =
        patch.memberLastSeenGoalRevision ?? currentWatchdogPayload.memberLastSeenGoalRevision;

      this.ctx.coreDb.db
        .prepare(
          `UPDATE collab_rooms
           SET title = ?, floor_policy = ?, status = ?, council_stage = ?,
               active_blind_round_id = ?, workstream_id = ?, project_id = ?, parent_session_id = ?,
               goal_json = ?, config_json = ?, next_seq = ?,
               bot_turns_since_owner = ?, auto_hops_since_owner = ?,
               watchdog_state_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          updated.title,
          updated.floorPolicy,
          updated.status,
          updated.councilStage,
          updated.activeBlindRoundId ?? null,
          updated.workstreamId ?? null,
          updated.projectId ?? null,
          updated.parentSessionId ?? null,
          JSON.stringify(updated.goal),
          JSON.stringify(updated.config),
          updated.nextSeq,
          updated.botTurnsSinceOwner,
          updated.autoHopsSinceOwner,
          serializeWatchdogPayload(nextWatchdog, nextRevMap),
          updated.updatedAt,
          roomId,
        );

      if (patch.goal) {
        this.syncTasksInTx(roomId, updated.goal.tasks, nowMs);
      }

      return updated;
    });
  }

  public listMembers(roomId: string): CollabMemberRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_members
         WHERE room_id = ?
         ORDER BY rowid ASC`,
      )
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map(rowToMember);
  }

  public getMember(roomId: string, memberIdOrHandle: string): CollabMemberRecord | null {
    const normalized = memberIdOrHandle.trim();
    if (!normalized) return null;
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_members
         WHERE room_id = ? AND (member_id = ? OR LOWER(handle) = LOWER(?))
         LIMIT 1`,
      )
      .get(roomId, normalized, normalized) as Record<string, unknown> | undefined;
    return row ? rowToMember(row) : null;
  }

  public findMemberByPrivateSessionId(sessionId: string): CollabRoomMemberLookup | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_members
         WHERE private_session_id = ?
         LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const member = rowToMember(row);
    return { roomId: member.roomId, member };
  }

  public upsertMember(member: CollabMemberRecord, nowMs = Date.now()): CollabMemberRecord {
    const parsed = CollabMemberRecordSchema.parse(member);
    return this.ctx.coreDb.transaction(() => {
      const roomRow = this.ctx.coreDb.db
        .prepare("SELECT id FROM collab_rooms WHERE id = ?")
        .get(parsed.roomId);
      if (!roomRow) {
        throw new GuardrailError("COLLAB_ROOM_NOT_FOUND", `Unknown collab room: ${parsed.roomId}`);
      }
      // Enforce unique handle among members in the room
      const clash = this.ctx.coreDb.db
        .prepare(
          `SELECT member_id FROM collab_room_members
           WHERE room_id = ? AND LOWER(handle) = LOWER(?) AND member_id != ?`,
        )
        .get(parsed.roomId, parsed.handle, parsed.memberId) as { member_id: string } | undefined;
      if (clash) {
        throw new GuardrailError(
          "COLLAB_MEMBER_HANDLE_CONFLICT",
          `Member handle "@${parsed.handle}" already exists in room "${parsed.roomId}"`,
        );
      }

      this.upsertMemberInTx(parsed, nowMs);
      this.ctx.coreDb.db
        .prepare("UPDATE collab_rooms SET updated_at = ? WHERE id = ?")
        .run(nowMs, parsed.roomId);
      return parsed;
    });
  }

  public removeMember(roomId: string, memberIdOrHandle: string, nowMs = Date.now()): CollabMemberRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const member = this.getMember(roomId, memberIdOrHandle);
      if (!member) return null;
      this.ctx.coreDb.db
        .prepare("DELETE FROM collab_room_members WHERE room_id = ? AND member_id = ?")
        .run(roomId, member.memberId);
      this.ctx.coreDb.db
        .prepare("UPDATE collab_rooms SET updated_at = ? WHERE id = ?")
        .run(nowMs, roomId);
      return member;
    });
  }

  public updateMemberReadCursor(
    roomId: string,
    memberId: string,
    lastReadSeq: number,
    lastSeenGoalRevision?: number,
    nowMs = Date.now(),
  ): CollabMemberRecord {
    return this.ctx.coreDb.transaction(() => {
      const member = this.getMember(roomId, memberId);
      if (!member) {
        throw new GuardrailError(
          "COLLAB_MEMBER_NOT_FOUND",
          `Member "${memberId}" not found in room "${roomId}"`,
        );
      }
      const nextReadSeq = Math.max(member.lastReadSeq, Math.trunc(lastReadSeq));
      this.ctx.coreDb.db
        .prepare(
          `UPDATE collab_room_members
           SET last_read_seq = ?, updated_at = ?
           WHERE room_id = ? AND member_id = ?`,
        )
        .run(nextReadSeq, nowMs, roomId, member.memberId);

      if (lastSeenGoalRevision !== undefined) {
        const roomRow = this.ctx.coreDb.db
          .prepare("SELECT watchdog_state_json FROM collab_rooms WHERE id = ?")
          .get(roomId) as { watchdog_state_json?: string } | undefined;
        if (roomRow) {
          const payload = parseWatchdogPayload(roomRow.watchdog_state_json);
          payload.memberLastSeenGoalRevision[member.memberId] = Math.trunc(lastSeenGoalRevision);
          this.ctx.coreDb.db
            .prepare("UPDATE collab_rooms SET watchdog_state_json = ? WHERE id = ?")
            .run(
              serializeWatchdogPayload(payload.watchdog, payload.memberLastSeenGoalRevision),
              roomId,
            );
        }
      }

      return { ...member, lastReadSeq: nextReadSeq };
    });
  }

  public updateMemberRecord(
    roomId: string,
    memberIdOrHandle: string,
    patch: {
      state?: CollabMemberState;
      privateSessionId?: string;
      lastReadSeq?: number;
      lastPostSeq?: number;
      lastActivityAt?: number;
      provider?: string;
      model?: string;
      effort?: EffortLevel;
      worktreeBranch?: string;
      channels?: string[];
      usage?: CollabMemberUsage;
    },
    nowMs = Date.now(),
  ): CollabMemberRecord {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getMember(roomId, memberIdOrHandle);
      if (!existing) {
        throw new GuardrailError(
          "COLLAB_MEMBER_NOT_FOUND",
          `Member "${memberIdOrHandle}" not found in room "${roomId}"`,
        );
      }
      const next = CollabMemberRecordSchema.parse({
        ...existing,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.privateSessionId !== undefined
          ? { privateSessionId: patch.privateSessionId }
          : {}),
        ...(patch.lastReadSeq !== undefined ? { lastReadSeq: patch.lastReadSeq } : {}),
        ...(patch.lastPostSeq !== undefined ? { lastPostSeq: patch.lastPostSeq } : {}),
        ...(patch.lastActivityAt !== undefined ? { lastActivityAt: patch.lastActivityAt } : {}),
        ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.worktreeBranch !== undefined ? { worktreeBranch: patch.worktreeBranch } : {}),
        ...(patch.channels !== undefined ? { channels: patch.channels } : {}),
        ...(patch.usage !== undefined ? { usage: patch.usage } : {}),
      });
      this.upsertMemberInTx(next, nowMs);
      this.ctx.coreDb.db
        .prepare("UPDATE collab_rooms SET updated_at = ? WHERE id = ?")
        .run(nowMs, roomId);
      return next;
    });
  }

  /**
   * Transactionally allocates the next monotonic `#seq` (or inserts an explicit `#seq`
   * for external swarm event projection) and persists a committed `CollabBoardPost`,
   * updating room counters and author activity pointers atomically.
   */
  public appendPostTransactional(
    roomId: string,
    postInput: Omit<CollabBoardPost, "seq" | "roomId"> & { seq?: number },
    roomCounters?: {
      botTurnsSinceOwner?: number;
      autoHopsSinceOwner?: number;
      watchdog?: StallWatchdogState;
      memberLastSeenGoalRevision?: Record<string, number>;
      authorLastReadSeq?: number;
      nowMs?: number;
    },
  ): CollabBoardPost {
    return this.ctx.coreDb.transaction(() => {
      const row = this.ctx.coreDb.db
        .prepare("SELECT * FROM collab_rooms WHERE id = ?")
        .get(roomId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new GuardrailError("COLLAB_ROOM_NOT_FOUND", `Unknown collab room: ${roomId}`);
      }
      const currentNextSeq = Number(row.next_seq ?? 1);
      const seq = postInput.seq ?? currentNextSeq;
      const nextSeq = Math.max(currentNextSeq, seq + 1);
      const nowMs = roomCounters?.nowMs ?? postInput.createdAt ?? Date.now();

      const post = CollabBoardPostSchema.parse({
        ...postInput,
        roomId,
        seq,
      });

      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO collab_room_posts (
             room_id, seq, channel, author_id, author_handle, author_display_name,
             author_model_badge, kind, mentions_json, blind_round_id, revealed,
             content, private_trace_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(room_id, seq) DO UPDATE SET
             revealed = excluded.revealed,
             content = excluded.content,
             mentions_json = excluded.mentions_json,
             private_trace_json = excluded.private_trace_json`,
        )
        .run(
          post.roomId,
          post.seq,
          post.channel,
          post.authorId,
          post.authorHandle,
          post.authorDisplayName,
          post.authorModelBadge ?? null,
          post.kind,
          JSON.stringify(post.mentions),
          post.blindRoundId ?? null,
          post.revealed ? 1 : 0,
          post.content,
          post.privateTraceRef ? JSON.stringify(post.privateTraceRef) : null,
          post.createdAt,
        );

      const currentWatchdog = parseWatchdogPayload(row.watchdog_state_json);
      const nextWatchdogJson = serializeWatchdogPayload(
        roomCounters?.watchdog ?? currentWatchdog.watchdog,
        roomCounters?.memberLastSeenGoalRevision ?? currentWatchdog.memberLastSeenGoalRevision,
      );

      this.ctx.coreDb.db
        .prepare(
          `UPDATE collab_rooms
           SET next_seq = ?,
               bot_turns_since_owner = ?,
               auto_hops_since_owner = ?,
               watchdog_state_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextSeq,
          roomCounters?.botTurnsSinceOwner ?? Number(row.bot_turns_since_owner ?? 0),
          roomCounters?.autoHopsSinceOwner ?? Number(row.auto_hops_since_owner ?? 0),
          nextWatchdogJson,
          nowMs,
          roomId,
        );

      // Update author member row if present
      const authorRow = this.ctx.coreDb.db
        .prepare(
          "SELECT last_read_seq, last_post_seq FROM collab_room_members WHERE room_id = ? AND member_id = ?",
        )
        .get(roomId, post.authorId) as { last_read_seq: number; last_post_seq: number } | undefined;
      if (authorRow) {
        const nextAuthorPostSeq = Math.max(Number(authorRow.last_post_seq ?? 0), post.seq);
        const nextAuthorReadSeq =
          roomCounters?.authorLastReadSeq !== undefined
            ? roomCounters.authorLastReadSeq
            : Number(authorRow.last_read_seq ?? 0);
        this.ctx.coreDb.db
          .prepare(
            `UPDATE collab_room_members
             SET last_post_seq = ?, last_read_seq = ?, last_activity_at = ?, updated_at = ?
             WHERE room_id = ? AND member_id = ?`,
          )
          .run(nextAuthorPostSeq, nextAuthorReadSeq, nowMs, nowMs, roomId, post.authorId);
      }

      return post;
    });
  }

  public listPosts(roomId: string, filter?: ListCollabPostsFilter): CollabBoardPost[] {
    const conditions: string[] = ["room_id = ?"];
    const args: Array<string | number> = [roomId];

    if (filter?.channel) {
      conditions.push("channel = ?");
      args.push(filter.channel);
    }
    if (filter?.afterSeq !== undefined && Number.isFinite(filter.afterSeq)) {
      conditions.push("seq > ?");
      args.push(Math.trunc(filter.afterSeq));
    }
    if (filter?.includeUnrevealed !== true) {
      if (filter?.viewerMemberId) {
        conditions.push("(revealed = 1 OR author_id = ?)");
        args.push(filter.viewerMemberId);
      } else {
        conditions.push("revealed = 1");
      }
    }

    const limit =
      typeof filter?.limit === "number" && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(2000, Math.trunc(filter.limit)))
        : 500;

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_posts
         WHERE ${conditions.join(" AND ")}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map(rowToPost);
  }

  public revealBlindPostsTransactional(
    roomId: string,
    blindRoundId: string,
    nextStage: CollabCouncilStage = "critique",
    nowMs = Date.now(),
  ): { revealedSeqs: number[]; room: CollabRoomRecord } {
    return this.ctx.coreDb.transaction(() => {
      const hiddenRows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq FROM collab_room_posts
           WHERE room_id = ? AND blind_round_id = ? AND revealed = 0
           ORDER BY seq ASC`,
        )
        .all(roomId, blindRoundId) as Array<{ seq: number }>;

      const revealedSeqs = hiddenRows.map((r) => Number(r.seq));
      if (revealedSeqs.length > 0) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE collab_room_posts
             SET revealed = 1
             WHERE room_id = ? AND blind_round_id = ? AND revealed = 0`,
          )
          .run(roomId, blindRoundId);
      }

      const room = this.updateRoom(roomId, {
        councilStage: nextStage,
        activeBlindRoundId: blindRoundId,
        updatedAt: nowMs,
      });

      return { revealedSeqs, room };
    });
  }

  public saveGoalAndTasksTransactional(
    roomId: string,
    goal: CollabGoalBlackboard,
    opts?: { status?: CollabRoomStatus; nowMs?: number },
  ): CollabRoomRecord {
    const parsedGoal = CollabGoalBlackboardSchema.parse(goal);
    return this.updateRoom(roomId, {
      goal: parsedGoal,
      ...(opts?.status !== undefined ? { status: opts.status } : {}),
      updatedAt: opts?.nowMs ?? Date.now(),
    });
  }

  public listTasks(roomId: string): CollabTaskNode[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_tasks
         WHERE room_id = ?
         ORDER BY rowid ASC`,
      )
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  public getTask(roomId: string, taskId: string): CollabTaskNode | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM collab_room_tasks WHERE room_id = ? AND task_id = ?")
      .get(roomId, taskId) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : null;
  }

  public findTaskByExecutionSessionId(sessionId: string): CollabRoomTaskExecutionLookup | null {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM collab_room_tasks
         WHERE execution_ref_json IS NOT NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const task = rowToTask(row);
      if (task.executionRef?.sessionId === sessionId) {
        return { roomId: String(row.room_id), task };
      }
    }
    return null;
  }

  /**
   * Transactionally persists a complete `CollabRoomState` snapshot (room metadata,
   * watchdog & per-member goal revisions, members, goal & tasks, and any new/updated posts).
   */
  public saveRoomStateTransactional(state: CollabRoomState): CollabRoomState {
    return this.ctx.coreDb.transaction(() => {
      const nowMs = state.room.updatedAt;
      const existing = this.ctx.coreDb.db
        .prepare("SELECT id FROM collab_rooms WHERE id = ?")
        .get(state.room.id);

      if (!existing) {
        this.createRoom(state.room, {
          members: state.members,
          watchdog: state.watchdog,
          memberLastSeenGoalRevision: state.memberLastSeenGoalRevision,
        });
      } else {
        this.updateRoom(state.room.id, {
          title: state.room.title,
          floorPolicy: state.room.floorPolicy,
          status: state.room.status,
          councilStage: state.room.councilStage,
          activeBlindRoundId: state.room.activeBlindRoundId ?? null,
          workstreamId: state.room.workstreamId ?? null,
          projectId: state.room.projectId ?? null,
          parentSessionId: state.room.parentSessionId ?? null,
          goal: state.room.goal,
          config: state.room.config,
          nextSeq: state.room.nextSeq,
          botTurnsSinceOwner: state.room.botTurnsSinceOwner,
          autoHopsSinceOwner: state.room.autoHopsSinceOwner,
          watchdog: state.watchdog,
          memberLastSeenGoalRevision: state.memberLastSeenGoalRevision,
          updatedAt: nowMs,
        });
        for (const m of state.members) {
          this.upsertMemberInTx(CollabMemberRecordSchema.parse(m), nowMs);
        }
      }

      const upsertPost = this.ctx.coreDb.db.prepare(
        `INSERT INTO collab_room_posts (
           room_id, seq, channel, author_id, author_handle, author_display_name,
           author_model_badge, kind, mentions_json, blind_round_id, revealed,
           content, private_trace_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, seq) DO UPDATE SET
           revealed = excluded.revealed,
           content = excluded.content,
           mentions_json = excluded.mentions_json,
           private_trace_json = excluded.private_trace_json`,
      );
      for (const post of state.posts) {
        upsertPost.run(
          post.roomId,
          post.seq,
          post.channel,
          post.authorId,
          post.authorHandle,
          post.authorDisplayName,
          post.authorModelBadge ?? null,
          post.kind,
          JSON.stringify(post.mentions),
          post.blindRoundId ?? null,
          post.revealed ? 1 : 0,
          post.content,
          post.privateTraceRef ? JSON.stringify(post.privateTraceRef) : null,
          post.createdAt,
        );
      }

      return state;
    });
  }
}
