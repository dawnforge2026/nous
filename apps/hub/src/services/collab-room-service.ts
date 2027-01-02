import { randomUUID } from "node:crypto";
import {
  addMember,
  advanceCouncilStage,
  buildMemberContextDelta,
  CollabBlackboardCapError,
  CollabCycleError,
  computeRoomUsageTotals,
  COUNCIL_CRITIQUE_INSTRUCTION,
  createCollabRoomState,
  evaluateStall,
  extractMentions,
  GoalDagEngine,
  isOwnerMember,
  shouldTransitionToReview,
  submitBoardPost,
  updateGoal,
  updateMemberState,
  upsertRoomTask,
  type CollabRoomState,
  type OpenCommitGateResult,
  type RoomUsageTotals,
  type SubmitBoardPostResult,
} from "@nous/collab-core";
import {
  GuardrailError,
  isSilentNoReply,
  type BotRecord,
  type CollabRoomSummary,
  type ListCollabPostsFilter,
  type ListCollabRoomsFilter,
  type SessionRecord,
} from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  AddCollabMemberInputSchema,
  clampPermissionMode,
  COLLAB_DEFAULT_CHANNEL,
  COLLAB_HANDLE_REGEX,
  CollabAcpWireEnvelopeSchema,
  CollabBoardPostSchema,
  CollabCouncilStageSchema,
  CollabFloorPolicySchema,
  CollabMemberRecordSchema,
  CollabRoomConfigSchema,
  CollabRoomKindSchema,
  CollabRoomStatusSchema,
  CreateCollabRoomInputSchema,
  permissionModeToLegacyLevel,
  PostCollabBoardInputSchema,
  resolveLegacyPermissionMode,
  type AddCollabMemberInput,
  type AdvanceCouncilInput,
  type CollabAcpWireEnvelope,
  type CollabBoardPost,
  type CollabBoardPostKind,
  type CollabCouncilStage,
  type CollabFloorPolicy,
  type CollabGoalBlackboard,
  type CollabMemberRecord,
  type CollabPrivateTraceRef,
  type CollabRoomConfig,
  type CollabRoomEvent,
  type CollabRoomKind,
  type CollabRoomRecord,
  type CollabRoomStatus,
  type CollabTaskNode,
  type CreateCollabRoomInput,
  type PostCollabBoardInput,
  type SessionPermissionMode,
  type UpdateCollabGoalInput,
  type UpsertCollabTaskInput,
} from "@nous/protocol";
import type { CollabRoomServiceFacade, HubContext } from "../context.js";

export const DEFAULT_COLLAB_ROOM_WATCHDOG_INTERVAL_MS = 60_000;

const MAX_PROMOTE_BRIEF_CHARS = 3_200;
const MAX_TASK_REPORT_SUMMARY_CHARS = 3_600;
const MAX_RACE_SEED_OUTPUT_CHARS = 2_400;
const MAX_RACE_SEED_DIFF_CHARS = 1_200;

interface InFlightRoomWake {
  roomId: string;
  memberId: string;
  memberHandle: string;
  sessionId: string;
  channel: string;
  seenSeq: number;
  heldRetryCount: number;
  postKind: CollabBoardPostKind;
  blindRoundId?: string;
  startedAtMs: number;
  prevInputTokens: number;
  prevCachedTokens: number;
  prevOutputTokens: number;
  postedExplicitlyViaMcp: boolean;
}

export type AddCollabMemberRequest = Omit<
  AddCollabMemberInput,
  "displayName" | "role" | "runtimeKind"
> & {
  displayName?: string;
  role?: AddCollabMemberInput["role"];
  runtimeKind?: AddCollabMemberInput["runtimeKind"];
};

export type PostCollabBoardRequest = Omit<PostCollabBoardInput, "authorId"> & {
  authorId?: string;
  wake?: boolean;
};

export interface CreateCollabRoomRequest extends CreateCollabRoomInput {
  members?: AddCollabMemberRequest[];
}

export interface UpdateCollabRoomRequest {
  title?: string;
  floorPolicy?: CollabFloorPolicy;
  status?: CollabRoomStatus;
  workstreamId?: string | null;
  projectId?: string | null;
  config?: Partial<CollabRoomConfig>;
}

export interface AdvanceCouncilRequest {
  action: "start_blind" | "reveal" | "start_synthesis" | "decide" | "reset";
  roundId?: string;
  participantHandles?: string[];
  prompt?: string;
  chairHandle?: string;
  summary?: string;
  decidedBy?: string;
  wake?: boolean;
}

export interface PromoteSessionToRoomRequest {
  kind?: CollabRoomKind;
  title?: string;
  floorPolicy?: CollabFloorPolicy;
  workstreamId?: string;
  projectId?: string;
  bots?: string[];
  memberBots?: string[];
  members?: AddCollabMemberRequest[];
  briefNote?: string;
  objective?: string;
  goal?: CreateCollabRoomInput["goal"];
  config?: CreateCollabRoomInput["config"];
}

export interface PromoteRaceToCouncilRequest {
  title?: string;
  chairHandle?: string;
  includeDiffs?: boolean;
  autoWakeCritique?: boolean;
  config?: CreateCollabRoomInput["config"];
}

export interface DispatchedRoomTaskSummary {
  taskId: string;
  title: string;
  assigneeHandle: string;
  sessionId: string;
  runId: string;
  worktreeBranch?: string;
}

export interface SkippedRoomTaskSummary {
  taskId: string;
  reason: string;
}

export interface CollabRoomWatchdogNudgeSummary {
  roomId: string;
  targetHandle: string;
  cause: string;
  nudgeCount: number;
  escalatedToOwner: boolean;
  postSeq: number;
}

export interface CollabRoomWatchdogSweepResult {
  checkedRooms: number;
  nudges: CollabRoomWatchdogNudgeSummary[];
}

function sanitizeHandle(raw: string, fallback: string): string {
  const lowered = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 32);
  if (lowered && COLLAB_HANDLE_REGEX.test(lowered)) {
    return lowered;
  }
  return fallback;
}

function allocateUniqueHandle(base: string, used: Set<string>): string {
  const cleanBase = sanitizeHandle(base, "member");
  if (!used.has(cleanBase)) {
    used.add(cleanBase);
    return cleanBase;
  }
  for (let i = 2; i < 1000; i++) {
    const suffix = `_${i}`;
    const candidate = `${cleanBase.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const rand = `m_${randomUUID().slice(0, 8)}`;
  used.add(rand);
  return rand;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatGoalBlackboardXml(goal: CollabGoalBlackboard): string {
  const lines: string[] = [];
  if (goal.title) lines.push(`Title: ${goal.title}`);
  if (goal.objective) lines.push(`Objective: ${goal.objective}`);
  if (goal.acceptanceCriteria.length > 0) {
    lines.push("Acceptance Criteria:");
    for (const c of goal.acceptanceCriteria) {
      lines.push(`- ${c}`);
    }
  }
  if (goal.decisions.length > 0) {
    lines.push("Decisions:");
    for (const d of goal.decisions.slice(-10)) {
      lines.push(`- [${d.id}] (${d.decidedBy} @#${d.atSeq}): ${d.summary}`);
    }
  }
  if (goal.openQuestions.length > 0) {
    lines.push("Open Questions:");
    for (const q of goal.openQuestions.slice(-10)) {
      lines.push(`- [${q.id}] ${q.resolved ? "(resolved)" : "(open)"} ${q.question}`);
    }
  }
  if (goal.tasks.length > 0) {
    lines.push("Tasks:");
    for (const t of goal.tasks) {
      const deps = t.dependsOn.length > 0 ? ` deps=[${t.dependsOn.join(",")}]` : "";
      const assignee = t.assigneeHandle ? ` @${t.assigneeHandle}` : "";
      lines.push(`- [${t.taskId}] (${t.status}${assignee}${deps}): ${t.title}`);
    }
  }
  const body = lines.length > 0 ? lines.join("\n") : "(empty blackboard)";
  return `<room_blackboard_diff revision="${goal.revision}">\n${body}\n</room_blackboard_diff>`;
}

function formatBoardPostsXml(posts: readonly CollabBoardPost[], fromSeq: number): string {
  if (posts.length === 0) {
    return "";
  }
  const lines = posts.map((p) => {
    const badge = p.authorModelBadge ? ` | ${p.authorModelBadge}` : "";
    const ch = p.channel !== COLLAB_DEFAULT_CHANNEL ? ` | #${p.channel}` : "";
    return `#${p.seq} [@${p.authorHandle} (${p.authorDisplayName})${badge} | ${p.kind}${ch}]:\n${p.content}`;
  });
  return `<room_posts from_seq="${fromSeq}">\n${lines.join("\n\n")}\n</room_posts>`;
}

function formatStaticRoomContextHeader(
  room: CollabRoomRecord,
  member: CollabMemberRecord,
  members: readonly CollabMemberRecord[],
): string {
  const roster = members
    .filter((m) => m.state !== "killed")
    .map((m) => `@${m.handle} (${m.role}, ${m.displayName})`)
    .join(", ");
  return [
    `<room_context room_id="${escapeXmlAttr(room.id)}" kind="${escapeXmlAttr(room.kind)}" floor_policy="${escapeXmlAttr(room.floorPolicy)}" handle="@${escapeXmlAttr(member.handle)}" role="${escapeXmlAttr(member.role)}" title="${escapeXmlAttr(room.title)}">`,
    `You are participating as @${member.handle} (${member.role}) in CollabRoom "${room.title}".`,
    `Active participants: ${roster || `@${member.handle}`}.`,
    "Guidelines:",
    "- Respond directly and concisely; your final message is published to the shared Room Board.",
    "- Private tool calls and reasoning stay in your private lane (never leaked raw to the Board).",
    "- Use @handle to direct follow-up questions or handoffs to specific peers; reply NO_REPLY if you have nothing new to add.",
    "</room_context>",
  ].join("\n");
}

function extractEventPreviewText(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "";
  }
  const p = payload as Record<string, unknown>;
  if (typeof p.finalText === "string" && p.finalText.trim()) return p.finalText.trim();
  if (typeof p.text === "string" && p.text.trim()) return p.text.trim();
  if (typeof p.userPrompt === "string" && p.userPrompt.trim()) return p.userPrompt.trim();
  return "";
}

export class CollabRoomService implements CollabRoomServiceFacade {
  private readonly inFlightRoomWakes = new Map<string, InFlightRoomWake>();
  private readonly spokenYieldTimers = new Map<string, NodeJS.Timeout>();
  private readonly sentRoomContextHeaderSessions = new Set<string>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private readonly watchdogIntervalMs: number;

  constructor(
    private readonly ctx: HubContext,
    opts?: { watchdogIntervalMs?: number },
  ) {
    this.watchdogIntervalMs =
      opts?.watchdogIntervalMs !== undefined
        ? Math.max(0, Math.trunc(opts.watchdogIntervalMs))
        : DEFAULT_COLLAB_ROOM_WATCHDOG_INTERVAL_MS;
  }

  // ---------- Lifecycle ----------

  public startWatchdog(): void {
    if (this.watchdogTimer || this.watchdogIntervalMs <= 0) return;
    this.watchdogTimer = setInterval(() => {
      void this.runStallWatchdogSweep().catch(() => undefined);
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  public stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  public dispose(): void {
    this.stopWatchdog();
    for (const timer of this.spokenYieldTimers.values()) {
      clearTimeout(timer);
    }
    this.spokenYieldTimers.clear();
    this.inFlightRoomWakes.clear();
    this.sentRoomContextHeaderSessions.clear();
  }

  private cancelSpokenYieldTimersForRoom(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const [key, timer] of [...this.spokenYieldTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.spokenYieldTimers.delete(key);
      }
    }
  }

  private cancelSpokenYieldTimerForMember(roomId: string, memberId: string): void {
    const key = `${roomId}:${memberId}`;
    const timer = this.spokenYieldTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.spokenYieldTimers.delete(key);
    }
  }

  // ---------- Event Broadcast ----------

  private broadcastRoomEvent(roomId: string, event: CollabRoomEvent): void {
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "collab_room_event",
        roomId,
        event,
        createdAt: event.timestamp ?? Date.now(),
      },
    });
  }

  private broadcastRoomEvents(roomId: string, events: readonly CollabRoomEvent[]): void {
    for (const event of events) {
      this.broadcastRoomEvent(roomId, event);
    }
  }

  // ---------- Helpers ----------

  private requireRoomState(roomId: string): CollabRoomState {
    const state = this.ctx.orchestrator.getCollabRoomState(roomId);
    if (!state) {
      throw new GuardrailError("COLLAB_ROOM_NOT_FOUND", `Unknown collab room: ${roomId}`);
    }
    return state;
  }

  private resolveBotForMemberInput(raw: AddCollabMemberRequest): AddCollabMemberInput {
    const rawObj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const rawHandle =
      typeof rawObj.handle === "string" ? rawObj.handle.trim().toLowerCase() : undefined;
    const rawBotId =
      typeof rawObj.botId === "string" && rawObj.botId.trim() ? rawObj.botId.trim() : undefined;
    const rawPeerId =
      typeof rawObj.peerId === "string" && rawObj.peerId.trim() ? rawObj.peerId.trim() : undefined;
    const rawRole =
      typeof rawObj.role === "string" && rawObj.role.trim() ? rawObj.role.trim() : undefined;
    const rawRuntimeKind =
      typeof rawObj.runtimeKind === "string" && rawObj.runtimeKind.trim()
        ? rawObj.runtimeKind.trim()
        : undefined;
    const rawDisplayName =
      typeof rawObj.displayName === "string" && rawObj.displayName.trim()
        ? rawObj.displayName.trim()
        : undefined;

    const inferredRuntimeKind =
      rawRuntimeKind ??
      (rawRole === "owner" ? "owner" : rawPeerId ? "federation_peer" : "nous_bot");

    const bot =
      inferredRuntimeKind === "nous_bot"
        ? ((rawBotId ? this.ctx.orchestrator.getBotByNameOrId(rawBotId) : null) ??
          (rawHandle ? this.ctx.orchestrator.getBotByNameOrId(rawHandle) : null))
        : null;

    if (inferredRuntimeKind === "nous_bot" && rawBotId && !bot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${rawBotId}`);
    }

    const inferredRole = rawRole ?? (inferredRuntimeKind === "owner" ? "owner" : "bot");
    const inferredDisplayName = rawDisplayName ?? bot?.name ?? rawHandle;

    const normalized = {
      ...rawObj,
      ...(rawHandle !== undefined ? { handle: rawHandle } : {}),
      runtimeKind: inferredRuntimeKind,
      role: inferredRole,
      ...(inferredDisplayName !== undefined ? { displayName: inferredDisplayName } : {}),
      ...(bot
        ? {
            botId: bot.id,
            nodeId:
              typeof rawObj.nodeId === "string" && rawObj.nodeId.trim()
                ? rawObj.nodeId.trim()
                : bot.defaultNodeId,
            provider:
              typeof rawObj.provider === "string" && rawObj.provider.trim()
                ? rawObj.provider.trim()
                : bot.defaultProvider,
            model:
              typeof rawObj.model === "string" && rawObj.model.trim()
                ? rawObj.model.trim()
                : bot.defaultModel,
            effort:
              typeof rawObj.effort === "string" && rawObj.effort.trim()
                ? rawObj.effort.trim()
                : bot.defaultEffort,
          }
        : {}),
    };

    return AddCollabMemberInputSchema.parse(normalized);
  }

  private resolveEffectiveRoomLanePermission(
    bot: BotRecord,
    member: Pick<CollabMemberRecord, "workspaceMode">,
  ): {
    permissionMode: SessionPermissionMode;
    permissionLevel: "L0" | "L1" | "L2";
  } {
    const botMode = resolveLegacyPermissionMode({
      permissionMode: bot.permissionMode,
      permissionPolicy: bot.permissionPolicy,
      acpPermissionPolicy: bot.acpPermissionPolicy,
    });
    const effectiveMode: SessionPermissionMode =
      member.workspaceMode === "worktree_cow"
        ? clampPermissionMode("full_access", botMode)
        : "read_only";
    return {
      permissionMode: effectiveMode,
      permissionLevel: permissionModeToLegacyLevel(effectiveMode),
    };
  }

  private resolveAuthorMember(
    members: readonly CollabMemberRecord[],
    authorRef: string,
  ): CollabMemberRecord | undefined {
    const norm = authorRef.trim();
    if (!norm) return undefined;
    const exact = members.find((m) => m.memberId === norm);
    if (exact) return exact;
    const lower = norm.toLowerCase();
    const byHandle = members.find((m) => m.handle.toLowerCase() === lower);
    if (byHandle) return byHandle;
    if (lower === "owner") {
      return members.find((m) => isOwnerMember(m) && m.state !== "killed");
    }
    return undefined;
  }

  // ---------- Room CRUD & Lifecycle ----------

  public listRooms(filter?: ListCollabRoomsFilter): CollabRoomSummary[] {
    return this.ctx.orchestrator.listCollabRooms(filter);
  }

  public getRoomDetail(
    roomId: string,
    opts?: { viewerMemberId?: string; includeUnrevealed?: boolean },
  ): {
    room: CollabRoomRecord;
    members: CollabMemberRecord[];
    posts: CollabBoardPost[];
    tasks: CollabTaskNode[];
    usageTotals: RoomUsageTotals;
  } | null {
    const room = this.ctx.orchestrator.getCollabRoom(roomId);
    if (!room) return null;
    const members = this.ctx.orchestrator.listCollabRoomMembers(roomId);
    const posts = this.ctx.orchestrator.listCollabRoomPosts(roomId, {
      ...(opts?.viewerMemberId ? { viewerMemberId: opts.viewerMemberId } : {}),
      ...(opts?.includeUnrevealed !== undefined
        ? { includeUnrevealed: opts.includeUnrevealed }
        : {}),
    });
    const tasks = this.ctx.orchestrator.listCollabRoomTasks(roomId);
    const usageTotals = computeRoomUsageTotals(members);
    return { room, members, posts, tasks, usageTotals };
  }

  public createRoom(rawInput: CreateCollabRoomRequest): {
    room: CollabRoomRecord;
    members: CollabMemberRecord[];
  } {
    const { members: rawMembers, ...roomInput } = rawInput;
    const validatedRoomInput = CreateCollabRoomInputSchema.parse(roomInput);
    const nowMs = Date.now();

    let { state, events } = createCollabRoomState(validatedRoomInput, {
      nowMs,
      idGenerator: () => `room_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    });

    const allEvents: CollabRoomEvent[] = [...events];
    if (Array.isArray(rawMembers) && rawMembers.length > 0) {
      for (const rawMember of rawMembers) {
        const enriched = this.resolveBotForMemberInput(rawMember);
        const added = addMember(state, enriched, {
          nowMs,
          idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        });
        state = added.state;
        allEvents.push(...added.events);
      }
      // Refresh initial room_state event with final members list
      if (allEvents[0]?.type === "room_state") {
        allEvents[0] = {
          type: "room_state",
          room: state.room,
          members: state.members,
          timestamp: nowMs,
        };
      }
    }

    this.ctx.orchestrator.saveCollabRoomState(state);
    this.broadcastRoomEvents(state.room.id, allEvents);

    return {
      room: state.room,
      members: state.members,
    };
  }

  public updateRoom(roomId: string, patch: UpdateCollabRoomRequest): CollabRoomRecord {
    const current = this.requireRoomState(roomId).room;
    const nowMs = Date.now();
    const nextConfig = patch.config
      ? CollabRoomConfigSchema.parse({ ...current.config, ...patch.config })
      : undefined;
    const nextFloorPolicy =
      patch.floorPolicy !== undefined
        ? CollabFloorPolicySchema.parse(patch.floorPolicy)
        : undefined;
    const nextStatus =
      patch.status !== undefined ? CollabRoomStatusSchema.parse(patch.status) : undefined;

    if (nextStatus === "paused" || nextStatus === "archived") {
      this.cancelSpokenYieldTimersForRoom(roomId);
    }

    const updated = this.ctx.orchestrator.updateCollabRoom(roomId, {
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(nextFloorPolicy !== undefined ? { floorPolicy: nextFloorPolicy } : {}),
      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
      ...(patch.workstreamId !== undefined ? { workstreamId: patch.workstreamId } : {}),
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(nextConfig !== undefined ? { config: nextConfig } : {}),
      updatedAt: nowMs,
    });

    this.broadcastRoomEvent(roomId, {
      type: "room_state",
      room: updated,
      timestamp: nowMs,
    });
    return updated;
  }

  public pauseRoom(roomId: string): CollabRoomRecord {
    this.requireRoomState(roomId);
    this.cancelSpokenYieldTimersForRoom(roomId);
    const nowMs = Date.now();
    const updated = this.ctx.orchestrator.updateCollabRoom(roomId, {
      status: "paused",
      updatedAt: nowMs,
    });
    this.broadcastRoomEvent(roomId, {
      type: "room_state",
      room: updated,
      timestamp: nowMs,
    });
    return updated;
  }

  public resumeRoom(roomId: string): CollabRoomRecord {
    const current = this.requireRoomState(roomId).room;
    if (current.status === "archived") {
      throw new GuardrailError(
        "COLLAB_ROOM_ARCHIVED",
        `Cannot resume archived room "${roomId}"`,
      );
    }
    const nowMs = Date.now();
    const updated = this.ctx.orchestrator.updateCollabRoom(roomId, {
      status: "active",
      updatedAt: nowMs,
    });
    this.broadcastRoomEvent(roomId, {
      type: "room_state",
      room: updated,
      timestamp: nowMs,
    });
    return updated;
  }

  public archiveRoom(roomId: string, reason?: string): CollabRoomRecord {
    this.requireRoomState(roomId);
    this.cancelSpokenYieldTimersForRoom(roomId);
    const nowMs = Date.now();
    const updated = this.ctx.orchestrator.updateCollabRoom(roomId, {
      status: "archived",
      updatedAt: nowMs,
    });
    this.broadcastRoomEvent(roomId, {
      type: "room_closed",
      roomId,
      status: "archived",
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
      timestamp: nowMs,
    });
    this.broadcastRoomEvent(roomId, {
      type: "room_state",
      room: updated,
      timestamp: nowMs,
    });
    return updated;
  }

  // ---------- Members ----------

  public addMemberToRoom(
    roomId: string,
    rawInput: AddCollabMemberRequest,
  ): CollabMemberRecord {
    const state = this.requireRoomState(roomId);
    const enriched = this.resolveBotForMemberInput(rawInput);
    const nowMs = Date.now();
    let added: ReturnType<typeof addMember>;
    try {
      added = addMember(state, enriched, {
        nowMs,
        idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already exists")) {
        throw new GuardrailError("COLLAB_MEMBER_CONFLICT", msg);
      }
      throw err;
    }

    this.ctx.orchestrator.upsertCollabRoomMember(added.member, nowMs);
    this.broadcastRoomEvents(roomId, added.events);
    return added.member;
  }

  public removeMemberFromRoom(
    roomId: string,
    memberIdOrHandle: string,
    reason?: string,
  ): CollabMemberRecord {
    this.requireRoomState(roomId);
    const nowMs = Date.now();
    const removed = this.ctx.orchestrator.removeCollabRoomMember(
      roomId,
      memberIdOrHandle,
      nowMs,
    );
    if (!removed) {
      throw new GuardrailError(
        "COLLAB_MEMBER_NOT_FOUND",
        `Member "${memberIdOrHandle}" not found in room "${roomId}"`,
      );
    }
    this.cancelSpokenYieldTimerForMember(roomId, removed.memberId);
    if (removed.privateSessionId) {
      this.inFlightRoomWakes.delete(removed.privateSessionId);
    }
    this.broadcastRoomEvent(roomId, {
      type: "member_removed",
      roomId,
      memberId: removed.memberId,
      handle: removed.handle,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
      timestamp: nowMs,
    });
    return removed;
  }

  // ---------- Posts & Floor Orchestration ----------

  public listPosts(roomId: string, filter?: ListCollabPostsFilter): CollabBoardPost[] {
    this.requireRoomState(roomId);
    return this.ctx.orchestrator.listCollabRoomPosts(roomId, filter);
  }

  public async postToBoard(
    roomId: string,
    rawInput: PostCollabBoardRequest,
    opts?: {
      duplicateOutcome?: "suppressed" | "held";
      skipWakes?: boolean;
      jitter01?: number;
    },
  ): Promise<{
    accepted: boolean;
    post?: CollabBoardPost;
    wakeTargetHandles: string[];
    commitGate?: OpenCommitGateResult;
    blockedByCircuitBreaker?: SubmitBoardPostResult["blockedByCircuitBreaker"];
    room: CollabRoomRecord;
  }> {
    const res = await this.postToBoardInternal(roomId, rawInput, opts);
    return {
      accepted: res.accepted,
      ...(res.post ? { post: res.post } : {}),
      wakeTargetHandles: res.wakeTargetHandles,
      ...(res.commitGate ? { commitGate: res.commitGate } : {}),
      ...(res.blockedByCircuitBreaker
        ? { blockedByCircuitBreaker: res.blockedByCircuitBreaker }
        : {}),
      room: res.state.room,
    };
  }

  private async postToBoardInternal(
    roomId: string,
    rawInput: PostCollabBoardRequest,
    opts?: {
      duplicateOutcome?: "suppressed" | "held";
      skipWakes?: boolean;
      jitter01?: number;
      fromRoomWake?: InFlightRoomWake;
    },
  ): Promise<SubmitBoardPostResult> {
    let state = this.requireRoomState(roomId);
    const rawAuthorId =
      typeof rawInput.authorId === "string" && rawInput.authorId.trim()
        ? rawInput.authorId.trim()
        : undefined;

    let resolvedAuthorId = rawAuthorId;
    if (!resolvedAuthorId) {
      let ownerMember = state.members.find(
        (m) => isOwnerMember(m) && m.state !== "killed",
      );
      if (!ownerMember) {
        const nowOwnerMs = Date.now();
        const usedHandles = new Set(state.members.map((m) => m.handle.toLowerCase()));
        const ownerAdded = addMember(
          state,
          {
            memberId: `mem_owner_${randomUUID().slice(0, 6)}`,
            handle: allocateUniqueHandle("owner", usedHandles),
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          { nowMs: nowOwnerMs },
        );
        state = ownerAdded.state;
        ownerMember = ownerAdded.member;
        this.ctx.orchestrator.upsertCollabRoomMember(ownerMember, nowOwnerMs);
        this.broadcastRoomEvents(roomId, ownerAdded.events);
      }
      resolvedAuthorId = ownerMember.memberId;
    }

    const parsedInput = PostCollabBoardInputSchema.parse({
      ...rawInput,
      authorId: resolvedAuthorId,
    });

    const author = this.resolveAuthorMember(state.members, parsedInput.authorId);
    if (!author) {
      throw new GuardrailError(
        "COLLAB_MEMBER_NOT_FOUND",
        `Author "${parsedInput.authorId}" is not a member of room "${roomId}"`,
      );
    }

    if (state.room.status === "archived") {
      throw new GuardrailError(
        "COLLAB_ROOM_ARCHIVED",
        `Cannot post to archived room "${roomId}"`,
      );
    }
    if (state.room.status === "paused" && !isOwnerMember(author)) {
      throw new GuardrailError(
        "COLLAB_ROOM_PAUSED",
        `Room "${roomId}" is paused; only the owner can post while paused`,
      );
    }

    const nowMs = Date.now();
    const res = submitBoardPost(
      state,
      {
        ...parsedInput,
        authorId: author.memberId,
      },
      {
        nowMs,
        ...(opts?.duplicateOutcome ? { duplicateOutcome: opts.duplicateOutcome } : {}),
        ...(opts?.jitter01 !== undefined ? { jitter01: opts.jitter01 } : {}),
      },
    );

    if (!res.accepted) {
      // Open-mode Commit Gate held retry for an automated room_lane wake
      if (
        res.commitGate?.outcome === "held" &&
        opts?.fromRoomWake &&
        state.room.status === "active"
      ) {
        const wake = opts.fromRoomWake;
        const missed = res.commitGate.missedPosts;
        const reasonText =
          res.commitGate.reason === "stale_seq"
            ? "New peer post(s) were committed to the Board while you were composing."
            : "Your draft substantially duplicated a recent peer post.";
        const retryInstruction = [
          `[Commit Gate Held — Retry ${res.commitGate.retryCount}] ${reasonText}`,
          "Review the missed post(s) below. Respond ONLY if you have a genuinely new perspective, refinement, or answer; otherwise reply NO_REPLY.",
        ].join("\n");

        void this.wakeMember(roomId, wake.memberId, {
          channel: wake.channel,
          postKind: wake.postKind,
          stageInstruction: retryInstruction,
          heldMissedPosts: missed,
          heldRetryCount: res.commitGate.retryCount,
        }).catch(() => undefined);
      }
      return res;
    }

    this.ctx.orchestrator.saveCollabRoomState(res.state);
    this.broadcastRoomEvents(roomId, res.events);

    if (!opts?.skipWakes && res.state.room.status === "active" && res.wakeTargets.length > 0) {
      this.scheduleMemberWakes(roomId, res.wakeTargets, {
        channel: parsedInput.channel,
        spokenYieldByHandle: res.spokenYieldByHandle,
      });
    }

    return res;
  }

  private scheduleMemberWakes(
    roomId: string,
    targets: readonly CollabMemberRecord[],
    opts: {
      channel?: string;
      postKind?: CollabBoardPostKind;
      blindRoundId?: string;
      stageInstruction?: string;
      spokenYieldByHandle?: Record<string, number>;
      allowWhenReview?: boolean;
    },
  ): void {
    for (const target of targets) {
      if (target.state === "killed" || isOwnerMember(target)) continue;
      const delayMs = opts.spokenYieldByHandle?.[target.handle] ?? 0;
      this.cancelSpokenYieldTimerForMember(roomId, target.memberId);

      if (delayMs > 0) {
        const key = `${roomId}:${target.memberId}`;
        const timer = setTimeout(() => {
          this.spokenYieldTimers.delete(key);
          void this.wakeMember(roomId, target.memberId, {
            channel: opts.channel,
            postKind: opts.postKind,
            blindRoundId: opts.blindRoundId,
            stageInstruction: opts.stageInstruction,
            allowWhenReview: opts.allowWhenReview,
          }).catch(() => undefined);
        }, delayMs);
        timer.unref?.();
        this.spokenYieldTimers.set(key, timer);
      } else {
        void this.wakeMember(roomId, target.memberId, {
          channel: opts.channel,
          postKind: opts.postKind,
          blindRoundId: opts.blindRoundId,
          stageInstruction: opts.stageInstruction,
          allowWhenReview: opts.allowWhenReview,
        }).catch(() => undefined);
      }
    }
  }

  // ---------- Append-Only Private Lane Execution (KV-Cache Safe) ----------

  public async wakeMember(
    roomId: string,
    memberIdOrHandle: string,
    opts?: {
      channel?: string;
      postKind?: CollabBoardPostKind;
      blindRoundId?: string;
      stageInstruction?: string;
      heldMissedPosts?: CollabBoardPost[];
      heldRetryCount?: number;
      allowWhenReview?: boolean;
    },
  ): Promise<{ sessionId?: string; runId?: string; delegated?: boolean } | null> {
    const state = this.ctx.orchestrator.getCollabRoomState(roomId);
    if (!state) return null;
    if (
      state.room.status !== "active" &&
      !(opts?.allowWhenReview === true && state.room.status === "review")
    ) {
      return null;
    }

    const member =
      state.members.find((m) => m.memberId === memberIdOrHandle) ??
      state.members.find(
        (m) => m.handle.toLowerCase() === memberIdOrHandle.trim().toLowerCase(),
      );
    if (!member || member.state === "killed" || isOwnerMember(member)) {
      return null;
    }

    const nowMs = Date.now();
    const channel = opts?.channel ?? COLLAB_DEFAULT_CHANNEL;

    // Federation Peer runtime: delegate across Hub boundary
    if (member.runtimeKind === "federation_peer") {
      if (!member.peerId) {
        this.setMemberStateAndBroadcast(roomId, member.memberId, "blocked", nowMs);
        return null;
      }
      const delta = buildMemberContextDelta(state, member.memberId, { markRead: true });
      this.ctx.orchestrator.updateCollabRoomMemberReadCursor(
        roomId,
        member.memberId,
        delta.nextReadSeq,
        delta.goalRevision,
        nowMs,
      );
      const prompt = this.buildIncrementalWakePrompt({
        state,
        member,
        delta,
        isTurnZero: delta.fromSeq === 0,
        stageInstruction: opts?.stageInstruction,
        heldMissedPosts: opts?.heldMissedPosts,
        heldRetryCount: opts?.heldRetryCount,
      });

      let callerSessionId = state.room.parentSessionId ?? member.privateSessionId;
      if (!callerSessionId) {
        const anchorBot = this.ctx.orchestrator.listBots()[0];
        if (anchorBot) {
          const anchor = this.ctx.orchestrator.createSession({
            botId: anchorBot.id,
            edgeKind: "room_lane",
            parentWakeupMode: "muted",
            title: `Room Federation Anchor: ${state.room.title} (@${member.handle})`,
            source: "collab_room",
            workstreamId: state.room.workstreamId ?? null,
            projectId: state.room.projectId,
            permissionMode: "read_only",
          });
          callerSessionId = anchor.id;
          this.ctx.orchestrator.updateCollabRoomMemberRecord(
            roomId,
            member.memberId,
            { privateSessionId: anchor.id },
            nowMs,
          );
        }
      }
      if (!callerSessionId) {
        this.setMemberStateAndBroadcast(roomId, member.memberId, "blocked", nowMs);
        return null;
      }

      this.setMemberStateAndBroadcast(roomId, member.memberId, "working", nowMs);
      try {
        await this.ctx.services.federation.delegateToPeer({
          callerSessionId,
          input: {
            peerId: member.peerId,
            targetBot: member.botId ?? member.handle,
            prompt,
            title: `Room: ${state.room.title} (@${member.handle})`,
          },
        });
        return { delegated: true, sessionId: callerSessionId };
      } catch {
        this.setMemberStateAndBroadcast(roomId, member.memberId, "error", Date.now());
        return null;
      }
    }

    // Local Nous Bot runtime: append-only private `room_lane` session
    if (member.runtimeKind !== "nous_bot") {
      return null;
    }

    const botRef = member.botId ?? member.handle;
    const bot = botRef ? this.ctx.orchestrator.getBotByNameOrId(botRef) : null;
    if (!bot) {
      this.setMemberStateAndBroadcast(roomId, member.memberId, "error", nowMs);
      return null;
    }

    const { permissionMode: effectiveMode, permissionLevel: effectivePerm } =
      this.resolveEffectiveRoomLanePermission(bot, member);

    // Lazily create or reuse unlisted `edgeKind: "room_lane"` session
    let laneSession = member.privateSessionId
      ? this.ctx.orchestrator.getSession(member.privateSessionId)
      : null;
    if (!laneSession || laneSession.status === "closed") {
      laneSession = this.ctx.orchestrator.createSession({
        botId: bot.id,
        nodeId: member.nodeId ?? bot.defaultNodeId,
        ...(state.room.parentSessionId ? { parentSessionId: state.room.parentSessionId } : {}),
        edgeKind: "room_lane",
        parentWakeupMode: "muted",
        title: `Room: ${state.room.title} (@${member.handle})`,
        source: "collab_room",
        workstreamId: state.room.workstreamId ?? null,
        ...(state.room.projectId ? { projectId: state.room.projectId } : {}),
        provider: member.provider ?? bot.defaultProvider,
        model: member.model ?? bot.defaultModel,
        effort: member.effort ?? bot.defaultEffort,
        permissionMode: effectiveMode,
      });
      this.ctx.orchestrator.updateCollabRoomMemberRecord(
        roomId,
        member.memberId,
        { privateSessionId: laneSession.id },
        nowMs,
      );
    }

    // Never clobber an active in-flight turn's read cursor or Commit Gate tracking when a peer
    // commits while this member is mid-turn (Commit Gate will hold & re-wake with missed delta on finish).
    if (
      this.inFlightRoomWakes.has(laneSession.id) ||
      this.ctx.orchestrator.isSessionBusy(laneSession.id)
    ) {
      return null;
    }

    const isTurnZero =
      laneSession.turnCount === 0 && !this.sentRoomContextHeaderSessions.has(laneSession.id);

    // Re-read fresh state and advance read cursor atomically before submitting turn
    const freshState = this.ctx.orchestrator.getCollabRoomState(roomId) ?? state;
    const delta = buildMemberContextDelta(freshState, member.memberId, { markRead: true });
    this.ctx.orchestrator.updateCollabRoomMemberReadCursor(
      roomId,
      member.memberId,
      delta.nextReadSeq,
      delta.goalRevision,
      nowMs,
    );

    const userPrompt = this.buildIncrementalWakePrompt({
      state: freshState,
      member,
      delta,
      isTurnZero,
      stageInstruction: opts?.stageInstruction,
      heldMissedPosts: opts?.heldMissedPosts,
      heldRetryCount: opts?.heldRetryCount,
    });

    const postKind: CollabBoardPostKind =
      opts?.postKind ??
      (freshState.room.floorPolicy === "council"
        ? freshState.room.councilStage === "blind"
          ? "finding"
          : freshState.room.councilStage === "critique"
            ? "critique"
            : freshState.room.councilStage === "synthesis"
              ? "synthesis"
              : "chat"
        : "chat");

    const seenSeq = delta.hasUnrevealedBlindPosts
      ? delta.nextReadSeq
      : Math.max(delta.nextReadSeq, freshState.room.nextSeq - 1);

    const mergedSession = this.ctx.services.turnLifecycle.mergeLiveSessionUsage(laneSession);
    this.inFlightRoomWakes.set(laneSession.id, {
      roomId,
      memberId: member.memberId,
      memberHandle: member.handle,
      sessionId: laneSession.id,
      channel,
      seenSeq,
      heldRetryCount: opts?.heldRetryCount ?? 0,
      postKind,
      ...(opts?.blindRoundId
        ? { blindRoundId: opts.blindRoundId }
        : freshState.room.councilStage === "blind" && freshState.room.activeBlindRoundId
          ? { blindRoundId: freshState.room.activeBlindRoundId }
          : {}),
      startedAtMs: nowMs,
      prevInputTokens: mergedSession.totalInputTokens,
      prevCachedTokens: mergedSession.totalCachedTokens,
      prevOutputTokens: mergedSession.totalOutputTokens,
      postedExplicitlyViaMcp: false,
    });

    this.setMemberStateAndBroadcast(roomId, member.memberId, "working", nowMs);

    const cwd =
      laneSession.worktreePath?.trim() ||
      bot.homeDir.trim() ||
      this.ctx.defaultCwd ||
      process.cwd();

    try {
      const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: `collab_room:${roomId}:${member.memberId}`,
        requestId: `room_${roomId}_${member.memberId}_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        sessionId: laneSession.id,
        userPrompt,
        cwd,
        useSandbox: this.ctx.defaultUseSandbox,
        permissionLevel: effectivePerm,
        permissionMode: effectiveMode,
        skipContextPack: true,
      });
      this.sentRoomContextHeaderSessions.add(laneSession.id);
      return { sessionId: laneSession.id, runId: receipt.runId };
    } catch {
      this.inFlightRoomWakes.delete(laneSession.id);
      this.setMemberStateAndBroadcast(roomId, member.memberId, "error", Date.now());
      return null;
    }
  }

  private buildIncrementalWakePrompt(params: {
    state: CollabRoomState;
    member: CollabMemberRecord;
    delta: ReturnType<typeof buildMemberContextDelta>;
    isTurnZero: boolean;
    stageInstruction?: string;
    heldMissedPosts?: CollabBoardPost[];
    heldRetryCount?: number;
  }): string {
    const parts: string[] = [];

    // Turn 0 ONLY: compact static header (never re-sent on subsequent turns -> KV-cache safe!)
    if (params.isTurnZero) {
      parts.push(
        formatStaticRoomContextHeader(
          params.state.room,
          params.member,
          params.state.members,
        ),
      );
    }

    // Blackboard diff ONLY when goal revision changed since member last saw it
    if (params.delta.goalChanged && params.delta.goalDelta) {
      parts.push(formatGoalBlackboardXml(params.delta.goalDelta));
    }

    // Strictly incremental new posts (seq > fromSeq, unrevealed peer blind posts filtered out)
    const deliveredSeqs = new Set<number>();
    if (params.delta.posts.length > 0) {
      for (const p of params.delta.posts) deliveredSeqs.add(p.seq);
      parts.push(formatBoardPostsXml(params.delta.posts, params.delta.fromSeq));
    }

    // Held-retry missed posts (if any weren't already included in delta.posts)
    if (params.heldMissedPosts && params.heldMissedPosts.length > 0) {
      const extraMissed = params.heldMissedPosts.filter((p) => !deliveredSeqs.has(p.seq));
      if (extraMissed.length > 0) {
        const missedLines = extraMissed.map(
          (p) => `#${p.seq} [@${p.authorHandle} | ${p.kind}]:\n${p.content}`,
        );
        parts.push(
          `<room_held_missed_posts retry_count="${params.heldRetryCount ?? 1}">\n${missedLines.join("\n\n")}\n</room_held_missed_posts>`,
        );
      }
    }

    if (params.stageInstruction?.trim()) {
      parts.push(
        `<room_stage_instruction>\n${params.stageInstruction.trim()}\n</room_stage_instruction>`,
      );
    }

    if (parts.length === 0) {
      parts.push(
        `<room_stage_instruction>\nPlease provide your concise contribution to room "${params.state.room.title}", or reply NO_REPLY if no action is needed.\n</room_stage_instruction>`,
      );
    }

    return parts.join("\n\n");
  }

  private setMemberStateAndBroadcast(
    roomId: string,
    memberId: string,
    nextState: CollabMemberRecord["state"],
    nowMs = Date.now(),
  ): CollabMemberRecord | null {
    try {
      const updated = this.ctx.orchestrator.updateCollabRoomMemberRecord(
        roomId,
        memberId,
        { state: nextState, lastActivityAt: nowMs },
        nowMs,
      );
      this.broadcastRoomEvent(roomId, {
        type: "member_upsert",
        member: updated,
        timestamp: nowMs,
      });
      return updated;
    } catch {
      return null;
    }
  }

  public markInFlightWakePostedExplicitly(sessionId: string): void {
    const wake = this.inFlightRoomWakes.get(sessionId);
    if (wake) {
      wake.postedExplicitlyViaMcp = true;
    }
  }

  // ---------- Turn Completion Handler (Case A: room_lane, Case B: task exec) ----------

  public handleSessionTurnFinished(
    sessionId: string,
    info: {
      kind: "assistant_final" | "error";
      finalText?: string;
      errorMessage?: string;
      turnIndex?: number;
      stepCount?: number;
    },
  ): void {
    const nowMs = Date.now();

    // Case A: Private `room_lane` member wake finished
    const inFlight = this.inFlightRoomWakes.get(sessionId);
    const memberLookup = inFlight
      ? { roomId: inFlight.roomId, memberId: inFlight.memberId }
      : (() => {
          const found = this.ctx.orchestrator.findCollabRoomMemberByPrivateSessionId(sessionId);
          return found ? { roomId: found.roomId, memberId: found.member.memberId } : null;
        })();

    if (memberLookup) {
      this.inFlightRoomWakes.delete(sessionId);
      const state = this.ctx.orchestrator.getCollabRoomState(memberLookup.roomId);
      if (!state) return;
      const existingMember = state.members.find(
        (m) => m.memberId === memberLookup.memberId,
      );
      if (!existingMember) return;

      const rawSess = this.ctx.orchestrator.getSession(sessionId);
      const sess = rawSess
        ? this.ctx.services.turnLifecycle.mergeLiveSessionUsage(rawSess)
        : null;
      const usageDelta =
        sess && inFlight
          ? {
              inputTokens: Math.max(0, sess.totalInputTokens - inFlight.prevInputTokens),
              cachedTokens: Math.max(0, sess.totalCachedTokens - inFlight.prevCachedTokens),
              outputTokens: Math.max(0, sess.totalOutputTokens - inFlight.prevOutputTokens),
              costUsd: 0,
            }
          : undefined;

      const nextMemberState: CollabMemberRecord["state"] =
        info.kind === "error" ? "error" : "idle";
      const updatedRes = updateMemberState(
        state,
        existingMember.memberId,
        {
          state: nextMemberState,
          lastActivityAt: nowMs,
          ...(usageDelta ? { usageDelta } : {}),
        },
        { nowMs },
      );

      this.ctx.orchestrator.updateCollabRoomMemberRecord(
        memberLookup.roomId,
        existingMember.memberId,
        {
          state: updatedRes.member.state,
          lastActivityAt: updatedRes.member.lastActivityAt,
          ...(updatedRes.member.usage ? { usage: updatedRes.member.usage } : {}),
        },
        nowMs,
      );
      this.broadcastRoomEvents(memberLookup.roomId, updatedRes.events);

      if (info.kind === "error") {
        return;
      }

      // Clean Board Invariant: avoid double-posting if Bot already called `nous_room_post`
      if (inFlight?.postedExplicitlyViaMcp) {
        return;
      }

      const trimmed = (info.finalText ?? "").trim();
      if (!trimmed || isSilentNoReply(trimmed)) {
        return;
      }

      const privateTraceRef: CollabPrivateTraceRef = {
        sessionId,
        ...(info.turnIndex !== undefined ? { turnIndex: info.turnIndex } : {}),
        ...(info.stepCount !== undefined
          ? { stepCount: info.stepCount }
          : sess
            ? { stepCount: sess.stepCount }
            : {}),
        ...(inFlight ? { durationMs: Math.max(0, nowMs - inFlight.startedAtMs) } : {}),
      };

      const postKind: CollabBoardPostKind =
        inFlight?.postKind ??
        (state.room.floorPolicy === "council" && state.room.councilStage === "blind"
          ? "finding"
          : "chat");

      void this.postToBoardInternal(
        memberLookup.roomId,
        {
          channel: inFlight?.channel ?? COLLAB_DEFAULT_CHANNEL,
          authorId: existingMember.memberId,
          kind: postKind,
          content: redactSecrets(trimmed),
          ...(inFlight?.blindRoundId ? { blindRoundId: inFlight.blindRoundId } : {}),
          ...(inFlight ? { seenSeq: inFlight.seenSeq } : {}),
          ...(inFlight ? { heldRetryCount: inFlight.heldRetryCount } : {}),
          privateTraceRef,
        },
        {
          fromRoomWake: inFlight,
        },
      ).catch(() => undefined);
      return;
    }

    // Case B: Dispatched task execution session finished
    const taskLookup =
      this.ctx.orchestrator.findCollabRoomTaskByExecutionSessionId(sessionId);
    if (!taskLookup) return;

    const { roomId, task } = taskLookup;
    if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
      return;
    }

    const state = this.ctx.orchestrator.getCollabRoomState(roomId);
    if (!state) return;

    const succeeded = info.kind === "assistant_final";
    const rawSummary = succeeded
      ? (info.finalText?.trim() || "Task completed successfully.")
      : (info.errorMessage?.trim() || "Task execution failed.");
    const summary = redactSecrets(rawSummary).slice(0, MAX_TASK_REPORT_SUMMARY_CHARS);

    const taskRes = upsertRoomTask(
      state,
      {
        ...task,
        status: succeeded ? "done" : "failed",
        verifyPassed: succeeded,
        summary,
      },
      { nowMs },
    );

    this.ctx.orchestrator.saveCollabRoomState(taskRes.state);
    this.broadcastRoomEvents(roomId, taskRes.events);

    // Post concise `task_report` back to room Board with privateTraceRef
    const authorMember =
      (task.assigneeHandle
        ? taskRes.state.members.find(
            (m) =>
              m.handle.toLowerCase() === task.assigneeHandle!.toLowerCase() &&
              m.state !== "killed",
          )
        : undefined) ??
      taskRes.state.members.find(
        (m) => m.role === "coordinator" && m.state !== "killed",
      ) ??
      taskRes.state.members.find((m) => !isOwnerMember(m) && m.state !== "killed") ??
      taskRes.state.members.find((m) => m.state !== "killed");

    if (authorMember) {
      const reportContent = `[Task ${task.taskId}: ${task.title}] ${succeeded ? "DONE" : "FAILED"}\n\n${summary}`;
      const privateTraceRef: CollabPrivateTraceRef = {
        sessionId,
        ...(info.turnIndex !== undefined ? { turnIndex: info.turnIndex } : {}),
        ...(info.stepCount !== undefined ? { stepCount: info.stepCount } : {}),
      };
      const postRes = submitBoardPost(
        taskRes.state,
        {
          channel: COLLAB_DEFAULT_CHANNEL,
          authorId: authorMember.memberId,
          kind: "task_report",
          content: reportContent,
          privateTraceRef,
        },
        { nowMs },
      );
      if (postRes.accepted) {
        this.ctx.orchestrator.saveCollabRoomState(postRes.state);
        this.broadcastRoomEvents(roomId, postRes.events);
      }
    }

    // Cascade newly ready downstream DAG tasks when room is still active
    if (taskRes.state.room.status === "active" && taskRes.readyTasks.length > 0) {
      void this.dispatchReadyTasks(roomId).catch(() => undefined);
    }

    // When all tasks finished & room transitioned to `review`, wake `@reviewer` if present
    if (taskRes.transitionedToReview) {
      this.wakeReviewerForReviewStage(roomId, taskRes.state.members);
    }
  }

  private wakeReviewerForReviewStage(
    roomId: string,
    members: readonly CollabMemberRecord[],
  ): void {
    const reviewer = members.find(
      (m) =>
        m.state !== "killed" &&
        !isOwnerMember(m) &&
        (m.role === "reviewer" || m.handle.toLowerCase() === "reviewer"),
    );
    if (!reviewer) return;

    const instruction =
      "All scheduled room tasks have reached terminal status and the room has transitioned to REVIEW. Please review the task reports and acceptance criteria, highlight any gaps or regressions, and provide your verdict.";
    void this.wakeMember(roomId, reviewer.memberId, {
      postKind: "critique",
      stageInstruction: instruction,
      allowWhenReview: true,
    }).catch(() => undefined);
  }

  // ---------- Council Stage Transitions ----------

  public async advanceCouncil(
    roomId: string,
    input: AdvanceCouncilRequest,
  ): Promise<{
    room: CollabRoomRecord;
    councilStage: CollabCouncilStage;
    wakeTargetHandles: string[];
    revealedSeqs?: number[];
    instruction?: string;
  }> {
    let state = this.requireRoomState(roomId);
    const nowMs = Date.now();

    let normalized: AdvanceCouncilInput;

    if (input.action === "start_blind") {
      const roundId =
        input.roundId?.trim() || `round_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
      const participantHandles =
        input.participantHandles && input.participantHandles.length > 0
          ? input.participantHandles
          : state.members
              .filter((m) => !isOwnerMember(m) && m.state !== "killed")
              .map((m) => m.handle);

      // Post optional prompt brief BEFORE waking blind participants so it appears in their delta
      if (input.prompt?.trim()) {
        const briefAuthor =
          state.members.find((m) => isOwnerMember(m) && m.state !== "killed") ??
          state.members.find((m) => m.state !== "killed");
        if (briefAuthor) {
          const briefRes = submitBoardPost(
            state,
            {
              channel: COLLAB_DEFAULT_CHANNEL,
              authorId: briefAuthor.memberId,
              kind: "brief",
              content: input.prompt.trim(),
            },
            { nowMs },
          );
          if (briefRes.accepted) {
            state = briefRes.state;
            this.ctx.orchestrator.saveCollabRoomState(state);
            this.broadcastRoomEvents(roomId, briefRes.events);
          }
        }
      }

      normalized = {
        action: "start_blind",
        roundId,
        participantHandles,
      };
    } else if (input.action === "reveal") {
      normalized = {
        action: "reveal",
        ...(input.roundId?.trim() ? { roundId: input.roundId.trim() } : {}),
      };
    } else if (input.action === "start_synthesis") {
      const chair =
        input.chairHandle?.trim() ||
        state.members.find((m) => m.role === "coordinator" && m.state !== "killed")?.handle ||
        state.members.find((m) => !isOwnerMember(m) && m.state !== "killed")?.handle;
      if (!chair) {
        throw new GuardrailError(
          "COLLAB_COUNCIL_INVALID",
          "No active synthesis chair handle found in room",
        );
      }
      normalized = {
        action: "start_synthesis",
        chairHandle: chair,
      };
    } else if (input.action === "decide") {
      normalized = {
        action: "decide",
        ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
        ...(input.decidedBy?.trim() ? { decidedBy: input.decidedBy.trim() } : {}),
      };
    } else {
      normalized = { action: "reset" };
    }

    let res: ReturnType<typeof advanceCouncilStage>;
    try {
      res = advanceCouncilStage(state, normalized, {
        nowMs,
        idGenerator: () => `dec_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "ZodError") {
        throw err;
      }
      throw new GuardrailError(
        "COLLAB_COUNCIL_INVALID",
        err instanceof Error ? err.message : String(err),
      );
    }

    this.ctx.orchestrator.saveCollabRoomState(res.state);
    this.broadcastRoomEvents(roomId, res.events);

    if (
      input.wake !== false &&
      res.state.room.status === "active" &&
      res.wakeTargets.length > 0
    ) {
      const postKind: CollabBoardPostKind =
        input.action === "start_blind"
          ? "finding"
          : input.action === "reveal"
            ? "critique"
            : input.action === "start_synthesis"
              ? "synthesis"
              : "chat";
      await Promise.all(
        res.wakeTargets.map((target) =>
          this.wakeMember(roomId, target.memberId, {
            postKind,
            ...(input.action === "start_blind" && res.state.room.activeBlindRoundId
              ? { blindRoundId: res.state.room.activeBlindRoundId }
              : {}),
            stageInstruction: res.instruction,
          }).catch(() => null),
        ),
      );
    }

    return {
      room: res.state.room,
      councilStage: res.state.room.councilStage,
      wakeTargetHandles: res.wakeTargetHandles,
      ...(res.revealedSeqs !== undefined ? { revealedSeqs: res.revealedSeqs } : {}),
      ...(res.instruction !== undefined ? { instruction: res.instruction } : {}),
    };
  }

  // ---------- Goal Blackboard & Task DAG ----------

  public updateRoomGoal(
    roomId: string,
    rawInput: UpdateCollabGoalInput,
  ): { room: CollabRoomRecord; goal: CollabGoalBlackboard } {
    const state = this.requireRoomState(roomId);
    const nowMs = Date.now();
    const res = updateGoal(state, rawInput, {
      nowMs,
      idGenerator: () => `dec_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    });
    this.ctx.orchestrator.saveCollabRoomState(res.state);
    this.broadcastRoomEvents(roomId, res.events);
    return {
      room: res.state.room,
      goal: res.goal,
    };
  }

  public upsertRoomTaskById(
    roomId: string,
    rawInput: UpsertCollabTaskInput,
  ): {
    room: CollabRoomRecord;
    task: CollabTaskNode;
    readyTasks: CollabTaskNode[];
    transitionedToReview: boolean;
  } {
    const state = this.requireRoomState(roomId);
    const nowMs = Date.now();
    const res = upsertRoomTask(state, rawInput, { nowMs });
    this.ctx.orchestrator.saveCollabRoomState(res.state);
    this.broadcastRoomEvents(roomId, res.events);

    if (res.transitionedToReview) {
      this.wakeReviewerForReviewStage(roomId, res.state.members);
    }

    return {
      room: res.state.room,
      task: res.task,
      readyTasks: res.readyTasks,
      transitionedToReview: res.transitionedToReview,
    };
  }

  public async dispatchReadyTasks(
    roomId: string,
    opts?: { taskIds?: string[] },
  ): Promise<{
    room: CollabRoomRecord;
    dispatched: DispatchedRoomTaskSummary[];
    skipped: SkippedRoomTaskSummary[];
  }> {
    let state = this.requireRoomState(roomId);
    if (state.room.status !== "active") {
      throw new GuardrailError(
        "COLLAB_ROOM_NOT_ACTIVE",
        `Cannot dispatch tasks while room "${roomId}" is "${state.room.status}"`,
      );
    }

    const filterIds =
      opts?.taskIds && opts.taskIds.length > 0 ? new Set(opts.taskIds) : null;
    const readyTasks = GoalDagEngine.computeReadyTasks(state.room.goal).filter(
      (t) => !filterIds || filterIds.has(t.taskId),
    );

    const dispatched: DispatchedRoomTaskSummary[] = [];
    const skipped: SkippedRoomTaskSummary[] = [];

    const parentSess = state.room.parentSessionId
      ? this.ctx.orchestrator.getSession(state.room.parentSessionId)
      : null;
    const canUseDelegationParent =
      Boolean(parentSess) &&
      parentSess!.status !== "closed" &&
      parentSess!.edgeKind !== "sidechat" &&
      parentSess!.edgeKind !== "room_lane";

    for (const task of readyTasks) {
      const assignee =
        (task.assigneeHandle
          ? state.members.find(
              (m) =>
                m.handle.toLowerCase() === task.assigneeHandle!.toLowerCase() &&
                m.state !== "killed" &&
                !isOwnerMember(m),
            )
          : undefined) ??
        state.members.find(
          (m) =>
            m.state !== "killed" &&
            !isOwnerMember(m) &&
            (m.role === "coder" || m.role === "specialist" || m.role === "bot"),
        ) ??
        state.members.find((m) => m.state !== "killed" && !isOwnerMember(m));

      if (!assignee || assignee.runtimeKind !== "nous_bot") {
        skipped.push({ taskId: task.taskId, reason: "no_eligible_bot_assignee" });
        continue;
      }

      const botRef = assignee.botId ?? assignee.handle;
      const bot = botRef ? this.ctx.orchestrator.getBotByNameOrId(botRef) : null;
      if (!bot) {
        skipped.push({ taskId: task.taskId, reason: `bot_not_found:${botRef}` });
        continue;
      }

      const taskPrompt = this.buildTaskExecutionPrompt(state.room, task, assignee);
      const botMode = resolveLegacyPermissionMode({
        permissionMode: bot.permissionMode,
        permissionPolicy: bot.permissionPolicy,
        acpPermissionPolicy: bot.acpPermissionPolicy,
      });
      const execPermLevel = permissionModeToLegacyLevel(botMode);

      try {
        let execSession: SessionRecord;
        let cwd: string;
        let worktreeBranch: string | undefined;

        if (canUseDelegationParent && parentSess) {
          try {
            const prepared = await this.ctx.services.delegation.prepareDelegatedTask(
              parentSess,
              {
                targetBot: bot.id,
                prompt: taskPrompt,
                nodeId: assignee.nodeId ?? bot.defaultNodeId,
                workstreamId: state.room.workstreamId,
                ...(state.room.projectId
                  ? {
                      projectId: state.room.projectId,
                      worktreeMode: "new_worktree" as const,
                      createWorktree: true,
                    }
                  : {}),
                ...(assignee.provider ? { provider: assignee.provider } : {}),
                ...(assignee.model ? { model: assignee.model } : {}),
                ...(assignee.effort ? { effort: assignee.effort } : {}),
                wakeParentOnComplete: false,
                skipContextPack: true,
              },
            );
            execSession = prepared.childSess;
            cwd = prepared.cwd;
            worktreeBranch = prepared.childSess.branchName ?? undefined;
          } catch {
            // Fallback to dedicated standalone execution session if delegation parent constraints/worktree RPC unavailable
            const standalone = await this.createStandaloneTaskSession(state.room, task, assignee, bot, botMode);
            execSession = standalone.session;
            cwd = standalone.cwd;
            worktreeBranch = standalone.worktreeBranch;
          }
        } else {
          const standalone = await this.createStandaloneTaskSession(state.room, task, assignee, bot, botMode);
          execSession = standalone.session;
          cwd = standalone.cwd;
          worktreeBranch = standalone.worktreeBranch;
        }

        const receipt = await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
          callerId: `collab_room_task:${roomId}:${task.taskId}`,
          requestId: `room_task_${roomId}_${task.taskId}_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
          sessionId: execSession.id,
          userPrompt: taskPrompt,
          cwd,
          useSandbox: this.ctx.defaultUseSandbox,
          permissionLevel: execPermLevel,
          permissionMode: botMode,
          wakeParent: false,
        });

        const nowMs = Date.now();
        const fresh = this.ctx.orchestrator.getCollabRoomState(roomId) ?? state;
        const updated = upsertRoomTask(
          fresh,
          {
            ...task,
            assigneeHandle: assignee.handle,
            status: "running",
            executionRef: {
              sessionId: execSession.id,
              runId: receipt.runId,
              ...(worktreeBranch ? { worktreeBranch } : {}),
            },
          },
          { nowMs },
        );
        state = updated.state;
        this.ctx.orchestrator.saveCollabRoomState(state);
        this.broadcastRoomEvents(roomId, updated.events);

        dispatched.push({
          taskId: task.taskId,
          title: task.title,
          assigneeHandle: assignee.handle,
          sessionId: execSession.id,
          runId: receipt.runId,
          ...(worktreeBranch ? { worktreeBranch } : {}),
        });
      } catch (err) {
        skipped.push({
          taskId: task.taskId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const latestRoom = this.ctx.orchestrator.getCollabRoom(roomId) ?? state.room;
    return { room: latestRoom, dispatched, skipped };
  }

  private async createStandaloneTaskSession(
    room: CollabRoomRecord,
    task: CollabTaskNode,
    assignee: CollabMemberRecord,
    bot: BotRecord,
    botMode: SessionPermissionMode,
  ): Promise<{ session: SessionRecord; cwd: string; worktreeBranch?: string }> {
    let worktreeId: string | undefined;
    let worktreePath: string | undefined;
    let branchName: string | undefined;

    if (room.projectId) {
      const project = this.ctx.services.workstream.resolveProjectByIdOrName(room.projectId);
      if (project && this.ctx.nodeBridge.isNodeConnected(project.nodeId)) {
        try {
          const wt = await this.ctx.services.workstream.provisionProjectWorktree({
            project,
            mode: "new_worktree",
            workstreamId: room.workstreamId ?? null,
            titleHint: `${room.id}-${task.taskId}`,
          });
          worktreeId = wt.worktreeId;
          worktreePath = wt.worktreePath;
          branchName = wt.branchName;
        } catch {
          // Best-effort fallback to Bot homeDir when worktree provisioning is unavailable
        }
      }
    }

    const session = this.ctx.orchestrator.createSession({
      botId: bot.id,
      nodeId: assignee.nodeId ?? bot.defaultNodeId,
      ...(room.parentSessionId ? { parentSessionId: room.parentSessionId } : {}),
      parentWakeupMode: "muted",
      title: `[${room.title}] ${task.title}`,
      source: "collab_room_task",
      workstreamId: room.workstreamId ?? null,
      ...(room.projectId ? { projectId: room.projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branchName ? { branchName } : {}),
      provider: assignee.provider ?? bot.defaultProvider,
      model: assignee.model ?? bot.defaultModel,
      effort: assignee.effort ?? bot.defaultEffort,
      permissionMode: botMode,
    });

    const cwd = worktreePath || bot.homeDir.trim() || this.ctx.defaultCwd || process.cwd();
    return { session, cwd, worktreeBranch: branchName };
  }

  private buildTaskExecutionPrompt(
    room: CollabRoomRecord,
    task: CollabTaskNode,
    assignee: CollabMemberRecord,
  ): string {
    const lines: string[] = [
      `You are executing task "${task.taskId}" (${task.title}) as @${assignee.handle} for CollabRoom "${room.title}" (${room.id}).`,
    ];
    if (room.goal.title) lines.push(`Room Goal: ${room.goal.title}`);
    if (room.goal.objective) lines.push(`Objective: ${room.goal.objective}`);
    if (room.goal.acceptanceCriteria.length > 0) {
      lines.push("Acceptance Criteria:");
      for (const ac of room.goal.acceptanceCriteria) {
        lines.push(`- ${ac}`);
      }
    }
    if (room.goal.decisions.length > 0) {
      lines.push("Key Room Decisions:");
      for (const d of room.goal.decisions.slice(-5)) {
        lines.push(`- ${d.summary} (${d.decidedBy})`);
      }
    }
    if (task.dependsOn.length > 0) {
      lines.push(`Completed prerequisite tasks: ${task.dependsOn.join(", ")}`);
    }
    if (task.verifyCommand) {
      lines.push(`Verification command: \`${task.verifyCommand}\``);
    }
    lines.push(
      "Complete the task cleanly and summarize what you changed and verified in your final reply (it will be posted back to the Room Board as a task_report).",
    );
    return lines.join("\n");
  }

  // ---------- 0-LLM Stall Watchdog ----------

  public async runStallWatchdogSweep(
    nowMs = Date.now(),
  ): Promise<CollabRoomWatchdogSweepResult> {
    const activeRooms = this.ctx.orchestrator.listCollabRooms({
      status: "active",
      limit: 200,
    });
    const nudges: CollabRoomWatchdogNudgeSummary[] = [];

    for (const summary of activeRooms) {
      const state = this.ctx.orchestrator.getCollabRoomState(summary.id);
      if (!state) continue;

      const evalRes = evaluateStall(state, nowMs);
      if (!evalRes.nudge) continue;

      const nudge = evalRes.nudge;
      const post = this.ctx.orchestrator.appendCollabRoomPost(
        summary.id,
        {
          channel: COLLAB_DEFAULT_CHANNEL,
          authorId: "system_watchdog",
          authorHandle: "watchdog",
          authorDisplayName: "Stall Watchdog",
          kind: "stall_nudge",
          mentions: [nudge.targetHandle],
          revealed: true,
          content: nudge.message,
          createdAt: nowMs,
        },
        {
          watchdog: evalRes.state.watchdog,
          memberLastSeenGoalRevision: evalRes.state.memberLastSeenGoalRevision,
          nowMs,
        },
      );

      this.broadcastRoomEvent(summary.id, {
        type: "board_post",
        post,
        timestamp: nowMs,
      });
      this.broadcastRoomEvents(summary.id, evalRes.events);

      // Wake responsible member ONLY when not escalated to owner!
      if (!nudge.escalatedToOwner) {
        const target = state.members.find(
          (m) =>
            m.handle.toLowerCase() === nudge.targetHandle.toLowerCase() &&
            m.state !== "killed" &&
            !isOwnerMember(m),
        );
        if (target) {
          void this.wakeMember(summary.id, target.memberId, {
            stageInstruction: nudge.message,
          }).catch(() => undefined);
        }
      }

      nudges.push({
        roomId: summary.id,
        targetHandle: nudge.targetHandle,
        cause: nudge.cause,
        nudgeCount: nudge.nudgeCount,
        escalatedToOwner: nudge.escalatedToOwner,
        postSeq: post.seq,
      });
    }

    return {
      checkedRooms: activeRooms.length,
      nudges,
    };
  }

  // ---------- Session Promotion & Race -> Council Unification ----------

  public promoteSessionToRoom(
    sessionId: string,
    rawInput: PromoteSessionToRoomRequest = {},
  ): {
    room: CollabRoomRecord;
    members: CollabMemberRecord[];
    sourceSessionId: string;
    briefPost: CollabBoardPost;
  } {
    const sourceSession = this.ctx.orchestrator.getSession(sessionId);
    if (!sourceSession) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    const sourceBot = this.ctx.orchestrator.getBot(sourceSession.botId);
    const nowMs = Date.now();

    const kind: CollabRoomKind = rawInput.kind
      ? CollabRoomKindSchema.parse(rawInput.kind)
      : "group";
    const title =
      rawInput.title?.trim() ||
      `Room: ${sourceSession.title?.trim() || sourceSession.id}`.slice(0, 240);

    const mergedGoal =
      rawInput.goal || rawInput.objective?.trim()
        ? {
            ...(rawInput.goal ?? {}),
            ...(rawInput.objective?.trim() && !rawInput.goal?.objective
              ? { objective: rawInput.objective.trim() }
              : {}),
          }
        : undefined;

    let { state, events } = createCollabRoomState(
      {
        kind,
        title,
        ...(rawInput.floorPolicy ? { floorPolicy: rawInput.floorPolicy } : {}),
        workstreamId: rawInput.workstreamId ?? sourceSession.workstreamId ?? undefined,
        projectId: rawInput.projectId ?? sourceSession.projectId ?? undefined,
        parentSessionId: sourceSession.id,
        ...(mergedGoal ? { goal: mergedGoal } : {}),
        ...(rawInput.config ? { config: rawInput.config } : {}),
      },
      {
        nowMs,
        idGenerator: () => `room_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      },
    );

    const allEvents: CollabRoomEvent[] = [...events];
    const usedHandles = new Set<string>();

    // 1. Add @owner
    const ownerAdded = addMember(
      state,
      {
        memberId: `mem_owner_${randomUUID().slice(0, 6)}`,
        handle: allocateUniqueHandle("owner", usedHandles),
        displayName: "Owner",
        role: "owner",
        runtimeKind: "owner",
      },
      { nowMs },
    );
    state = ownerAdded.state;
    allEvents.push(...ownerAdded.events);

    // 2. Add source Bot
    const addedBotIds = new Set<string>();
    if (sourceBot) {
      const sourceHandle = allocateUniqueHandle(
        sourceBot.slug || sourceBot.name,
        usedHandles,
      );
      const botAdded = addMember(
        state,
        {
          handle: sourceHandle,
          displayName: sourceBot.name,
          role: "coordinator",
          runtimeKind: "nous_bot",
          botId: sourceBot.id,
          nodeId: sourceSession.nodeId || sourceBot.defaultNodeId,
          provider: sourceSession.provider || sourceBot.defaultProvider,
          model: sourceSession.model || sourceBot.defaultModel,
          effort: sourceSession.effort || sourceBot.defaultEffort,
        },
        {
          nowMs,
          idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        },
      );
      state = botAdded.state;
      allEvents.push(...botAdded.events);
      addedBotIds.add(sourceBot.id);
    }

    // 3. Add requested extra bots (by ID, slug, or name; accepts both `bots` and `memberBots`)
    const extraBotRefs = [...(rawInput.bots ?? []), ...(rawInput.memberBots ?? [])];
    for (const botRef of extraBotRefs) {
      const bot = this.ctx.orchestrator.getBotByNameOrId(botRef);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${botRef}`);
      }
      if (addedBotIds.has(bot.id)) continue;
      addedBotIds.add(bot.id);
      const handle = allocateUniqueHandle(bot.slug || bot.name, usedHandles);
      const extraAdded = addMember(
        state,
        {
          handle,
          displayName: bot.name,
          role: "specialist",
          runtimeKind: "nous_bot",
          botId: bot.id,
          nodeId: bot.defaultNodeId,
          provider: bot.defaultProvider,
          model: bot.defaultModel,
          effort: bot.defaultEffort,
        },
        {
          nowMs,
          idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        },
      );
      state = extraAdded.state;
      allEvents.push(...extraAdded.events);
    }

    // 4. Add any explicit extra members
    for (const rawMem of rawInput.members ?? []) {
      const enriched = this.resolveBotForMemberInput(rawMem);
      const uniqueHandle = allocateUniqueHandle(enriched.handle, usedHandles);
      const memAdded = addMember(
        state,
        { ...enriched, handle: uniqueHandle },
        {
          nowMs,
          idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        },
      );
      state = memAdded.state;
      allEvents.push(...memAdded.events);
    }

    // Build concise secret-redacted continuity brief without mutating sourceSession
    const briefLines: string[] = [
      `Promoted from session "${sourceSession.title || sourceSession.id}" (${sourceSession.id}).`,
    ];
    if (rawInput.briefNote?.trim()) {
      briefLines.push(`Note: ${redactSecrets(rawInput.briefNote.trim())}`);
    }
    if (sourceSession.continuityBrief?.trim()) {
      briefLines.push(
        `Continuity Brief:\n${redactSecrets(sourceSession.continuityBrief.trim()).slice(0, 1400)}`,
      );
    }
    const recentEvents = this.ctx.orchestrator
      .listSessionEvents(sourceSession.id, { tail: 20 })
      .filter((e) => e.kind === "user_msg" || e.kind === "assistant_final")
      .slice(-6);
    if (recentEvents.length > 0) {
      briefLines.push("Recent Session Context:");
      for (const ev of recentEvents) {
        const text = redactSecrets(extractEventPreviewText(ev.payload)).slice(0, 320);
        if (!text) continue;
        const speaker = ev.kind === "user_msg" ? "User" : "Assistant";
        briefLines.push(`- ${speaker}: ${text}`);
      }
    }
    const briefContent = briefLines.join("\n\n").slice(0, MAX_PROMOTE_BRIEF_CHARS);

    const postRes = submitBoardPost(
      state,
      {
        channel: COLLAB_DEFAULT_CHANNEL,
        authorId: ownerAdded.member.memberId,
        kind: "brief",
        content: briefContent,
      },
      { nowMs },
    );
    state = postRes.state;
    const briefPost = postRes.post!;

    if (allEvents[0]?.type === "room_state") {
      allEvents[0] = {
        type: "room_state",
        room: state.room,
        members: state.members,
        timestamp: nowMs,
      };
    }
    allEvents.push(...postRes.events);

    this.ctx.orchestrator.saveCollabRoomState(state);
    this.broadcastRoomEvents(state.room.id, allEvents);

    return {
      room: state.room,
      members: state.members,
      sourceSessionId: sourceSession.id,
      briefPost,
    };
  }

  public async promoteRaceToCouncil(
    raceId: string,
    rawInput: PromoteRaceToCouncilRequest = {},
  ): Promise<{
    room: CollabRoomRecord;
    members: CollabMemberRecord[];
    seededPosts: CollabBoardPost[];
    raceId: string;
  }> {
    const race = this.ctx.services.race.getRace(raceId);
    if (!race) {
      throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
    }

    const nowMs = Date.now();
    const diffsRes =
      rawInput.includeDiffs !== false
        ? await this.ctx.services.race.getRaceDiffs(raceId).catch(() => null)
        : null;
    const diffByLaneId = new Map(
      (diffsRes?.lanes ?? []).map((laneDiff) => [laneDiff.laneId, laneDiff]),
    );

    const title =
      rawInput.title?.trim() ||
      `Council: ${race.title?.trim() || race.id}`.slice(0, 240);

    let { state, events } = createCollabRoomState(
      {
        kind: "council",
        title,
        floorPolicy: "council",
        ...(race.workstreamId ? { workstreamId: race.workstreamId } : {}),
        ...(race.projectId ? { projectId: race.projectId } : {}),
        ...(race.parentSessionId ? { parentSessionId: race.parentSessionId } : {}),
        goal: {
          title,
          objective: redactSecrets(race.initialPrompt).slice(0, 3500),
        },
        ...(rawInput.config ? { config: rawInput.config } : {}),
      },
      {
        nowMs,
        idGenerator: () => `room_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      },
    );

    const allEvents: CollabRoomEvent[] = [...events];
    const usedHandles = new Set<string>();

    // Add @owner
    const ownerAdded = addMember(
      state,
      {
        memberId: `mem_owner_${randomUUID().slice(0, 6)}`,
        handle: allocateUniqueHandle("owner", usedHandles),
        displayName: "Owner",
        role: "owner",
        runtimeKind: "owner",
      },
      { nowMs },
    );
    state = ownerAdded.state;
    allEvents.push(...ownerAdded.events);

    const activeLanes = race.lanes.filter((l) => l.status !== "eliminated");
    const laneMembers: Array<{ lane: (typeof activeLanes)[number]; member: CollabMemberRecord }> = [];

    for (let i = 0; i < activeLanes.length; i++) {
      const lane = activeLanes[i]!;
      const handle = allocateUniqueHandle(
        lane.laneId || `lane_${i + 1}`,
        usedHandles,
      );
      const displayName = lane.label || `${lane.provider}/${lane.model}`;
      const added = addMember(
        state,
        {
          handle,
          displayName,
          role: i === 0 ? "coordinator" : "specialist",
          runtimeKind: "nous_bot",
          botId: lane.botId,
          nodeId: lane.nodeId,
          provider: lane.provider,
          model: lane.model,
          effort: lane.effort,
          ...(lane.branchName ? { worktreeBranch: lane.branchName } : {}),
        },
        {
          nowMs,
          idGenerator: () => `mem_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        },
      );
      state = added.state;
      allEvents.push(...added.events);
      laneMembers.push({ lane, member: added.member });
    }

    // Seed each active lane's latest output + live diff summary as revealed `finding` posts
    const seededPosts: CollabBoardPost[] = [];
    for (const { lane, member } of laneMembers) {
      const laneEvents = this.ctx.orchestrator
        .listSessionEvents(lane.sessionId, { tail: 30 })
        .filter((e) => e.kind === "assistant_final");
      const lastFinal = laneEvents[laneEvents.length - 1];
      const outputText = lastFinal
        ? redactSecrets(extractEventPreviewText(lastFinal.payload)).slice(
            0,
            MAX_RACE_SEED_OUTPUT_CHARS,
          )
        : "";
      const laneDiff = diffByLaneId.get(lane.laneId);
      const contentParts: string[] = [
        `Race Lane "${lane.label}" (${lane.provider}/${lane.model}, effort=${lane.effort}):`,
      ];
      if (outputText) {
        contentParts.push(outputText);
      } else {
        contentParts.push("(No final assistant output recorded yet for this lane.)");
      }
      if (laneDiff && laneDiff.files.length > 0) {
        const fileList = laneDiff.files
          .slice(0, 10)
          .map((f) => `- ${f.path} (+${f.additions}/-${f.deletions})`)
          .join("\n");
        const diffExcerpt = laneDiff.files
          .map((f) => f.diff)
          .join("\n")
          .slice(0, MAX_RACE_SEED_DIFF_CHARS);
        contentParts.push(
          `Diff Summary (${laneDiff.files.length} file(s), +${laneDiff.additions}/-${laneDiff.deletions}):\n${fileList}`,
        );
        if (diffExcerpt.trim()) {
          contentParts.push(`\`\`\`diff\n${redactSecrets(diffExcerpt)}\n\`\`\``);
        }
      }

      const postRes = submitBoardPost(
        state,
        {
          channel: COLLAB_DEFAULT_CHANNEL,
          authorId: member.memberId,
          kind: "finding",
          content: contentParts.join("\n\n"),
          privateTraceRef: { sessionId: lane.sessionId },
        },
        { nowMs },
      );
      if (postRes.accepted && postRes.post) {
        state = postRes.state;
        seededPosts.push(postRes.post);
        allEvents.push(...postRes.events);
      }
    }

    // Transition council directly to `critique` stage so peers can cross-critique seeded lane findings
    state = {
      ...state,
      room: {
        ...state.room,
        councilStage: "critique",
        updatedAt: nowMs,
      },
    };

    if (allEvents[0]?.type === "room_state") {
      allEvents[0] = {
        type: "room_state",
        room: state.room,
        members: state.members,
        timestamp: nowMs,
      };
    }

    this.ctx.orchestrator.saveCollabRoomState(state);
    this.broadcastRoomEvents(state.room.id, allEvents);

    if (rawInput.autoWakeCritique === true && laneMembers.length > 0) {
      await Promise.all(
        laneMembers.map(({ member }) =>
          this.wakeMember(state.room.id, member.memberId, {
            postKind: "critique",
            stageInstruction: COUNCIL_CRITIQUE_INSTRUCTION,
          }).catch(() => null),
        ),
      );
    }

    return {
      room: state.room,
      members: state.members,
      seededPosts,
      raceId: race.id,
    };
  }

  // ---------- External Swarm Event Projection (`_meta.nousCollab`) ----------

  public ingestExternalRoomEvent(
    sessionId: string,
    rawEnvelope: unknown,
  ): { roomId: string; event: CollabRoomEvent } {
    const envelope: CollabAcpWireEnvelope =
      CollabAcpWireEnvelopeSchema.parse(rawEnvelope);
    const { roomId, event } = envelope;
    const nowMs = event.timestamp ?? Date.now();

    const ensureRoomExists = (): CollabRoomRecord => {
      const existing = this.ctx.orchestrator.getCollabRoom(roomId);
      if (existing) return existing;
      const shell = createCollabRoomState(
        {
          id: roomId,
          kind: "swarm",
          title: `External Swarm ${roomId}`,
          floorPolicy: "directed",
          parentSessionId: sessionId,
        },
        { nowMs },
      );
      return this.ctx.orchestrator.createCollabRoom(shell.state.room);
    };

    switch (event.type) {
      case "room_state": {
        const existing = this.ctx.orchestrator.getCollabRoom(roomId);
        const roomPayload: CollabRoomRecord = {
          ...event.room,
          id: roomId,
          parentSessionId: event.room.parentSessionId ?? sessionId,
        };
        if (!existing) {
          this.ctx.orchestrator.createCollabRoom(roomPayload, {
            members: event.members,
          });
        } else {
          this.ctx.orchestrator.updateCollabRoom(roomId, {
            title: roomPayload.title,
            floorPolicy: roomPayload.floorPolicy,
            status: roomPayload.status,
            councilStage: roomPayload.councilStage,
            activeBlindRoundId: roomPayload.activeBlindRoundId ?? null,
            workstreamId: roomPayload.workstreamId ?? null,
            projectId: roomPayload.projectId ?? null,
            parentSessionId: roomPayload.parentSessionId ?? null,
            goal: roomPayload.goal,
            config: roomPayload.config,
            nextSeq: roomPayload.nextSeq,
            botTurnsSinceOwner: roomPayload.botTurnsSinceOwner,
            autoHopsSinceOwner: roomPayload.autoHopsSinceOwner,
            updatedAt: nowMs,
          });
          if (event.members) {
            for (const m of event.members) {
              this.ctx.orchestrator.upsertCollabRoomMember(
                CollabMemberRecordSchema.parse({ ...m, roomId }),
                nowMs,
              );
            }
          }
        }
        break;
      }

      case "member_upsert": {
        ensureRoomExists();
        this.ctx.orchestrator.upsertCollabRoomMember(
          CollabMemberRecordSchema.parse({ ...event.member, roomId }),
          nowMs,
        );
        break;
      }

      case "member_removed": {
        ensureRoomExists();
        this.ctx.orchestrator.removeCollabRoomMember(roomId, event.memberId, nowMs);
        break;
      }

      case "board_post": {
        ensureRoomExists();
        const post = CollabBoardPostSchema.parse({ ...event.post, roomId });
        this.ctx.orchestrator.appendCollabRoomPost(roomId, post, { nowMs });
        break;
      }

      case "council_revealed": {
        ensureRoomExists();
        this.ctx.orchestrator.revealCollabRoomBlindPosts(
          roomId,
          event.blindRoundId,
          CollabCouncilStageSchema.parse(event.councilStage),
          nowMs,
        );
        break;
      }

      case "goal_updated": {
        ensureRoomExists();
        this.ctx.orchestrator.saveCollabRoomGoalAndTasks(roomId, event.goal, {
          nowMs,
        });
        break;
      }

      case "task_updated": {
        const room = ensureRoomExists();
        const existingIdx = room.goal.tasks.findIndex(
          (t) => t.taskId === event.task.taskId,
        );
        const nextTasks =
          existingIdx === -1
            ? [...room.goal.tasks, event.task]
            : room.goal.tasks.map((t, i) => (i === existingIdx ? event.task : t));
        const nextGoal: CollabGoalBlackboard = {
          ...room.goal,
          tasks: nextTasks,
          revision: Math.max(room.goal.revision, event.revision),
        };
        const nextStatus: CollabRoomStatus =
          room.status === "active" && shouldTransitionToReview(nextGoal)
            ? "review"
            : room.status;
        this.ctx.orchestrator.saveCollabRoomGoalAndTasks(roomId, nextGoal, {
          status: nextStatus,
          nowMs,
        });
        break;
      }

      case "stall_nudge": {
        ensureRoomExists();
        this.ctx.orchestrator.updateCollabRoom(roomId, { updatedAt: nowMs });
        break;
      }

      case "room_closed": {
        ensureRoomExists();
        this.cancelSpokenYieldTimersForRoom(roomId);
        this.ctx.orchestrator.updateCollabRoom(roomId, {
          status: event.status,
          updatedAt: nowMs,
        });
        break;
      }
    }

    this.broadcastRoomEvent(roomId, event);
    return { roomId, event };
  }

  // ---------- Fail-Closed MCP Room ACL ----------

  public resolveCallerMemberForRoom(
    roomId: string,
    callerSess: SessionRecord,
  ): CollabMemberRecord | null {
    const room = this.ctx.orchestrator.getCollabRoom(roomId);
    if (!room) return null;
    const members = this.ctx.orchestrator
      .listCollabRoomMembers(roomId)
      .filter((m) => m.state !== "killed");

    // Private room_lane session MUST match its exact bound member in this room
    if (callerSess.edgeKind === "room_lane") {
      return members.find((m) => m.privateSessionId === callerSess.id) ?? null;
    }

    // 1. Direct privateSessionId match
    const direct = members.find((m) => m.privateSessionId === callerSess.id);
    if (direct) return direct;

    // 2. Task execution session belonging to this room
    const taskLookup = this.ctx.orchestrator.findCollabRoomTaskByExecutionSessionId(
      callerSess.id,
    );
    if (taskLookup && taskLookup.roomId === roomId) {
      if (taskLookup.task.assigneeHandle) {
        const assignee = members.find(
          (m) =>
            m.handle.toLowerCase() === taskLookup.task.assigneeHandle!.toLowerCase(),
        );
        if (assignee) return assignee;
      }
      const byBot = members.find((m) => m.botId === callerSess.botId);
      if (byBot) return byBot;
    }

    // 3. Parent session of the room or active Bot member explicitly registered in the room
    const botMember = members.find((m) => m.botId === callerSess.botId);
    if (botMember) {
      return botMember;
    }

    return null;
  }
}

export { CollabBlackboardCapError, CollabCycleError, extractMentions };
