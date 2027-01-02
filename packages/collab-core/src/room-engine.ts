import {
  AddCollabMemberInputSchema,
  AdvanceCouncilInputSchema,
  COLLAB_DEFAULT_CHANNEL,
  CollabGoalBlackboardSchema,
  CollabMemberRecordSchema,
  CollabRoomConfigSchema,
  CollabRoomRecordSchema,
  CreateCollabRoomInputSchema,
  PostCollabBoardInputSchema,
  UpdateCollabGoalInputSchema,
  UpsertCollabTaskInputSchema,
  type AddCollabMemberInput,
  type AdvanceCouncilInput,
  type CollabBoardPost,
  type CollabFloorPolicy,
  type CollabGoalBlackboard,
  type CollabMemberRecord,
  type CollabMemberState,
  type CollabMemberUsage,
  type CollabRoomEvent,
  type CollabRoomKind,
  type CollabRoomRecord,
  type CollabTaskNode,
  type CreateCollabRoomInput,
  type EffortLevel,
  type PostCollabBoardInput,
  type UpdateCollabGoalInput,
  type UpsertCollabTaskInput,
} from "@nous/protocol";
import {
  evaluateDirectedFloor,
  evaluateOpenCommitGate,
  evaluateOpenFloor,
  markCouncilDecided,
  revealBlindRound,
  startBlindRound,
  startSynthesis,
  submitBlindPost,
  type CircuitBreakerKind,
  type DirectedFloorResult,
  type OpenCommitGateResult,
  type OpenFloorWakeResult,
} from "./floor-controller.js";
import {
  appendDecision,
  computeReadyTasks,
  resolveOpenQuestion,
  shouldTransitionToReview,
  updateGoalMetadata,
  upsertOpenQuestion,
  upsertTask as dagUpsertTask,
} from "./goal-dag.js";
import {
  canMemberSeeChannel,
  extractMentions,
  isOwnerMember,
  routePostTargets,
  type RoutePostTargetsResult,
} from "./mention-router.js";
import {
  createInitialStallWatchdogState,
  evaluateRoomStall,
  type StallNudgeResult,
  type StallWatchdogState,
} from "./stall-watchdog.js";

export interface CollabRoomState {
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  posts: CollabBoardPost[];
  watchdog: StallWatchdogState;
  /** Last blackboard revision delivered to each `memberId` via `buildMemberContextDelta`. */
  memberLastSeenGoalRevision: Record<string, number>;
}

let deterministicFallbackSeq = 0;

function defaultFloorPolicyForKind(kind: CollabRoomKind): CollabFloorPolicy {
  switch (kind) {
    case "swarm":
      return "directed";
    case "council":
      return "council";
    case "group":
      return "open";
  }
}

function nextGeneratedId(prefix: string, idGenerator?: () => string): string {
  if (idGenerator) return idGenerator();
  deterministicFallbackSeq += 1;
  return `${prefix}_${deterministicFallbackSeq}`;
}

// ---------------------------------------------------------------------------
// 1. Room Creation & Member Lifecycle
// ---------------------------------------------------------------------------

export interface CreateCollabRoomOptions {
  nowMs?: number;
  idGenerator?: () => string;
}

export interface CreateCollabRoomResult {
  state: CollabRoomState;
  events: CollabRoomEvent[];
}

export function createCollabRoomState(
  rawInput: CreateCollabRoomInput,
  options?: CreateCollabRoomOptions,
): CreateCollabRoomResult {
  const input = CreateCollabRoomInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();
  const roomId = input.id ?? nextGeneratedId("room", options?.idGenerator);
  const floorPolicy =
    input.floorPolicy ?? defaultFloorPolicyForKind(input.kind);

  const goal = CollabGoalBlackboardSchema.parse(input.goal ?? {});
  const config = CollabRoomConfigSchema.parse(input.config ?? {});

  const room = CollabRoomRecordSchema.parse({
    id: roomId,
    kind: input.kind,
    title: input.title,
    floorPolicy,
    status: "active",
    councilStage: "idle",
    workstreamId: input.workstreamId,
    projectId: input.projectId,
    parentSessionId: input.parentSessionId,
    goal,
    config,
    nextSeq: 1,
    botTurnsSinceOwner: 0,
    autoHopsSinceOwner: 0,
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const state: CollabRoomState = {
    room,
    members: [],
    posts: [],
    watchdog: createInitialStallWatchdogState(),
    memberLastSeenGoalRevision: {},
  };

  const events: CollabRoomEvent[] = [
    {
      type: "room_state",
      room,
      members: [],
      timestamp: nowMs,
    },
  ];

  return { state, events };
}

export interface AddMemberOptions {
  nowMs?: number;
  idGenerator?: () => string;
}

export interface AddMemberResult {
  state: CollabRoomState;
  member: CollabMemberRecord;
  events: CollabRoomEvent[];
}

export function addMember(
  state: CollabRoomState,
  rawInput: AddCollabMemberInput,
  options?: AddMemberOptions,
): AddMemberResult {
  const input = AddCollabMemberInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();
  const memberId =
    input.memberId ?? nextGeneratedId("member", options?.idGenerator);

  if (state.members.some((m) => m.memberId === memberId)) {
    throw new Error(`Member with memberId "${memberId}" already exists in room "${state.room.id}"`);
  }
  if (
    state.members.some(
      (m) => m.handle === input.handle && m.state !== "killed",
    )
  ) {
    throw new Error(`Active member with handle "@${input.handle}" already exists in room "${state.room.id}"`);
  }

  const channels = input.channels.includes(COLLAB_DEFAULT_CHANNEL)
    ? Array.from(new Set(input.channels))
    : [COLLAB_DEFAULT_CHANNEL, ...Array.from(new Set(input.channels))];

  const member = CollabMemberRecordSchema.parse({
    memberId,
    roomId: state.room.id,
    handle: input.handle,
    displayName: input.displayName,
    role: input.role,
    runtimeKind: input.runtimeKind,
    botId: input.botId,
    nodeId: input.nodeId,
    peerId: input.peerId,
    privateSessionId: input.privateSessionId,
    provider: input.provider,
    model: input.model,
    effort: input.effort,
    workspaceMode: input.workspaceMode,
    worktreeBranch: input.worktreeBranch,
    channels,
    state: input.state,
    lastReadSeq: 0,
    lastPostSeq: 0,
    lastActivityAt: nowMs,
  });

  const nextState: CollabRoomState = {
    ...state,
    room: {
      ...state.room,
      updatedAt: nowMs,
    },
    members: [...state.members, member],
  };

  const events: CollabRoomEvent[] = [
    {
      type: "member_upsert",
      member,
      timestamp: nowMs,
    },
  ];

  return { state: nextState, member, events };
}

export interface UpdateMemberStatePatch {
  state?: CollabMemberState;
  lastReadSeq?: number;
  lastActivityAt?: number;
  channels?: string[];
  provider?: string;
  model?: string;
  effort?: EffortLevel;
  usageDelta?: Partial<CollabMemberUsage>;
}

export interface UpdateMemberStateResult {
  state: CollabRoomState;
  member: CollabMemberRecord;
  events: CollabRoomEvent[];
}

export function updateMemberState(
  state: CollabRoomState,
  memberIdOrHandle: string,
  patch: UpdateMemberStatePatch,
  options?: { nowMs?: number },
): UpdateMemberStateResult {
  const nowMs = options?.nowMs ?? Date.now();
  const idx = state.members.findIndex(
    (m) => m.memberId === memberIdOrHandle || m.handle === memberIdOrHandle,
  );
  if (idx === -1) {
    throw new Error(
      `Member "${memberIdOrHandle}" not found in room "${state.room.id}"`,
    );
  }

  const prev = state.members[idx]!;
  let nextUsage = prev.usage;
  if (patch.usageDelta) {
    const base: CollabMemberUsage = prev.usage ?? {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    nextUsage = {
      inputTokens: base.inputTokens + (patch.usageDelta.inputTokens ?? 0),
      cachedTokens: base.cachedTokens + (patch.usageDelta.cachedTokens ?? 0),
      outputTokens: base.outputTokens + (patch.usageDelta.outputTokens ?? 0),
      costUsd: base.costUsd + (patch.usageDelta.costUsd ?? 0),
    };
  }

  const updated = CollabMemberRecordSchema.parse({
    ...prev,
    ...(patch.state !== undefined ? { state: patch.state } : {}),
    ...(patch.lastReadSeq !== undefined ? { lastReadSeq: patch.lastReadSeq } : {}),
    ...(patch.channels !== undefined ? { channels: patch.channels } : {}),
    ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    ...(nextUsage !== undefined ? { usage: nextUsage } : {}),
    lastActivityAt: patch.lastActivityAt ?? nowMs,
  });

  const nextState: CollabRoomState = {
    ...state,
    room: {
      ...state.room,
      updatedAt: nowMs,
    },
    members: state.members.map((m, i) => (i === idx ? updated : m)),
  };

  const events: CollabRoomEvent[] = [
    {
      type: "member_upsert",
      member: updated,
      timestamp: nowMs,
    },
  ];

  return { state: nextState, member: updated, events };
}

// ---------------------------------------------------------------------------
// 2. Board Posting & Floor Orchestration
// ---------------------------------------------------------------------------

export interface SubmitBoardPostOptions {
  nowMs?: number;
  jitter01?: number;
  defaultWakeHandle?: string;
  wakeCoordinatorOnReport?: boolean;
  allowAll?: boolean;
  duplicateOutcome?: "suppressed" | "held";
}

export interface SubmitBoardPostResult {
  accepted: boolean;
  state: CollabRoomState;
  post?: CollabBoardPost;
  wakeTargets: CollabMemberRecord[];
  wakeTargetHandles: string[];
  commitGate?: OpenCommitGateResult;
  directedResult?: DirectedFloorResult;
  openResult?: OpenFloorWakeResult;
  routeResult?: RoutePostTargetsResult;
  spokenYieldByHandle?: Record<string, number>;
  blockedByCircuitBreaker?: CircuitBreakerKind;
  events: CollabRoomEvent[];
}

export function submitBoardPost(
  state: CollabRoomState,
  rawInput: PostCollabBoardInput,
  options?: SubmitBoardPostOptions,
): SubmitBoardPostResult {
  const input = PostCollabBoardInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();

  const authorIdx = state.members.findIndex(
    (m) => m.memberId === input.authorId,
  );
  if (authorIdx === -1) {
    throw new Error(
      `Author "${input.authorId}" is not a member of room "${state.room.id}"`,
    );
  }
  const author = state.members[authorIdx]!;
  if (author.state === "killed") {
    throw new Error(
      `Killed member "@${author.handle}" cannot post to room "${state.room.id}"`,
    );
  }

  const authorIsOwner = isOwnerMember(author);

  // Open mode: evaluate optimistic Commit Gate before admitting
  if (state.room.floorPolicy === "open") {
    const commitGate = evaluateOpenCommitGate({
      room: state.room,
      members: state.members,
      posts: state.posts,
      authorId: author.memberId,
      channel: input.channel,
      content: input.content,
      seenSeq: input.seenSeq,
      heldRetryCount: input.heldRetryCount,
      duplicateOutcome: options?.duplicateOutcome,
    });

    if (commitGate.outcome !== "admitted") {
      return {
        accepted: false,
        state,
        wakeTargets: [],
        wakeTargetHandles: [],
        commitGate,
        blockedByCircuitBreaker:
          commitGate.outcome === "blocked" ? commitGate.breaker : undefined,
        events: [],
      };
    }

    const seq = state.room.nextSeq;
    const mentions =
      input.mentions && input.mentions.length > 0
        ? Array.from(new Set(input.mentions.map((m) => m.toLowerCase())))
        : extractMentions(input.content);

    const post: CollabBoardPost = {
      seq,
      roomId: state.room.id,
      channel: input.channel,
      authorId: author.memberId,
      authorHandle: author.handle,
      authorDisplayName: author.displayName,
      authorModelBadge: author.model,
      kind: input.kind,
      mentions,
      revealed: true,
      content: input.content,
      privateTraceRef: input.privateTraceRef,
      createdAt: nowMs,
    };

    const openResult = evaluateOpenFloor({
      room: state.room,
      members: state.members,
      post,
      jitter01: options?.jitter01,
    });

    const nextRoom: CollabRoomRecord = {
      ...state.room,
      nextSeq: seq + 1,
      botTurnsSinceOwner: authorIsOwner
        ? 0
        : state.room.botTurnsSinceOwner + 1,
      autoHopsSinceOwner: authorIsOwner
        ? 0
        : openResult.wakeTargets.length > 0
          ? state.room.autoHopsSinceOwner + 1
          : state.room.autoHopsSinceOwner,
      updatedAt: nowMs,
    };

    const hasEarlierUnrevealedPeerPost = state.posts.some(
      (p) =>
        p.seq > author.lastReadSeq &&
        !p.revealed &&
        p.authorId !== author.memberId,
    );

    const updatedMembers = state.members.map((m, idx) =>
      idx === authorIdx
        ? {
            ...m,
            lastPostSeq: seq,
            lastReadSeq: hasEarlierUnrevealedPeerPost
              ? m.lastReadSeq
              : Math.max(m.lastReadSeq, seq),
            lastActivityAt: nowMs,
          }
        : m,
    );

    const nextState: CollabRoomState = {
      ...state,
      room: nextRoom,
      members: updatedMembers,
      posts: [...state.posts, post],
      watchdog: createInitialStallWatchdogState(),
    };

    return {
      accepted: true,
      state: nextState,
      post,
      wakeTargets: openResult.wakeTargets,
      wakeTargetHandles: openResult.wakeTargetHandles,
      commitGate,
      openResult,
      routeResult: openResult.routeResult,
      spokenYieldByHandle: openResult.spokenYieldByHandle,
      blockedByCircuitBreaker: openResult.blockedByCircuitBreaker,
      events: [
        {
          type: "board_post",
          post,
          timestamp: nowMs,
        },
      ],
    };
  }

  // Council mode during active blind round: hide non-owner submissions until reveal
  if (
    state.room.floorPolicy === "council" &&
    state.room.councilStage === "blind" &&
    state.room.activeBlindRoundId &&
    !authorIsOwner
  ) {
    const blindRes = submitBlindPost({
      room: state.room,
      author,
      channel: input.channel,
      kind: input.kind,
      content: input.content,
      mentions: input.mentions,
      privateTraceRef: input.privateTraceRef,
      nowMs,
    });

    const hasEarlierUnrevealedPeerPost = state.posts.some(
      (p) =>
        p.seq > author.lastReadSeq &&
        !p.revealed &&
        p.authorId !== author.memberId,
    );

    const updatedMembers = state.members.map((m, idx) =>
      idx === authorIdx
        ? {
            ...m,
            lastPostSeq: blindRes.post.seq,
            lastReadSeq: hasEarlierUnrevealedPeerPost
              ? m.lastReadSeq
              : Math.max(m.lastReadSeq, blindRes.post.seq),
            lastActivityAt: nowMs,
          }
        : m,
    );

    const nextState: CollabRoomState = {
      ...state,
      room: blindRes.room,
      members: updatedMembers,
      posts: [...state.posts, blindRes.post],
      watchdog: createInitialStallWatchdogState(),
    };

    return {
      accepted: true,
      state: nextState,
      post: blindRes.post,
      wakeTargets: [],
      wakeTargetHandles: [],
      events: [
        {
          type: "board_post",
          post: blindRes.post,
          timestamp: nowMs,
        },
      ],
    };
  }

  // Directed mode (and non-blind council posts)
  const seq = state.room.nextSeq;
  const mentions =
    input.mentions && input.mentions.length > 0
      ? Array.from(new Set(input.mentions.map((m) => m.toLowerCase())))
      : extractMentions(input.content);

  const post: CollabBoardPost = {
    seq,
    roomId: state.room.id,
    channel: input.channel,
    authorId: author.memberId,
    authorHandle: author.handle,
    authorDisplayName: author.displayName,
    authorModelBadge: author.model,
    kind: input.kind,
    mentions,
    ...(input.blindRoundId ? { blindRoundId: input.blindRoundId } : {}),
    revealed: true,
    content: input.content,
    privateTraceRef: input.privateTraceRef,
    createdAt: nowMs,
  };

  let wakeTargets: CollabMemberRecord[] = [];
  let routeResult: RoutePostTargetsResult;
  let directedResult: DirectedFloorResult | undefined;
  let blockedByCircuitBreaker: CircuitBreakerKind | undefined;

  if (state.room.floorPolicy === "directed") {
    directedResult = evaluateDirectedFloor({
      room: state.room,
      members: state.members,
      post,
      defaultWakeHandle: options?.defaultWakeHandle,
      wakeCoordinatorOnReport: options?.wakeCoordinatorOnReport,
      allowAll: options?.allowAll,
    });
    wakeTargets = directedResult.wakeTargets;
    routeResult = directedResult.routeResult;
    blockedByCircuitBreaker = directedResult.blockedByCircuitBreaker;
  } else {
    // Non-blind council post (critique / synthesis / owner guidance): route explicit mentions only
    routeResult = routePostTargets({
      room: state.room,
      members: state.members,
      post,
      allowAll: options?.allowAll,
    });
    wakeTargets = routeResult.targets.filter((m) => !isOwnerMember(m));
  }

  const nextRoom: CollabRoomRecord = {
    ...state.room,
    nextSeq: seq + 1,
    botTurnsSinceOwner: authorIsOwner ? 0 : state.room.botTurnsSinceOwner + 1,
    autoHopsSinceOwner: authorIsOwner
      ? 0
      : wakeTargets.length > 0
        ? state.room.autoHopsSinceOwner + 1
        : state.room.autoHopsSinceOwner,
    updatedAt: nowMs,
  };

  const hasEarlierUnrevealedPeerPost = state.posts.some(
    (p) =>
      p.seq > author.lastReadSeq &&
      !p.revealed &&
      p.authorId !== author.memberId,
  );

  const updatedMembers = state.members.map((m, idx) =>
    idx === authorIdx
      ? {
          ...m,
          lastPostSeq: seq,
          lastReadSeq: hasEarlierUnrevealedPeerPost
            ? m.lastReadSeq
            : Math.max(m.lastReadSeq, seq),
          lastActivityAt: nowMs,
        }
      : m,
  );

  const nextState: CollabRoomState = {
    ...state,
    room: nextRoom,
    members: updatedMembers,
    posts: [...state.posts, post],
    watchdog: createInitialStallWatchdogState(),
  };

  return {
    accepted: true,
    state: nextState,
    post,
    wakeTargets,
    wakeTargetHandles: wakeTargets.map((m) => m.handle),
    directedResult,
    routeResult,
    blockedByCircuitBreaker,
    events: [
      {
        type: "board_post",
        post,
        timestamp: nowMs,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 3. Council Stage Transitions
// ---------------------------------------------------------------------------

export interface AdvanceCouncilStageResult {
  state: CollabRoomState;
  wakeTargets: CollabMemberRecord[];
  wakeTargetHandles: string[];
  revealedSeqs?: number[];
  instruction?: string;
  events: CollabRoomEvent[];
}

export function advanceCouncilStage(
  state: CollabRoomState,
  rawInput: AdvanceCouncilInput,
  options?: { nowMs?: number; idGenerator?: () => string },
): AdvanceCouncilStageResult {
  const input = AdvanceCouncilInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();

  switch (input.action) {
    case "start_blind": {
      const res = startBlindRound(state.room, state.members, {
        roundId: input.roundId,
        participantHandles: input.participantHandles,
        nowMs,
      });
      const nextState: CollabRoomState = {
        ...state,
        room: res.room,
        watchdog: createInitialStallWatchdogState(),
      };
      return {
        state: nextState,
        wakeTargets: res.wakeTargets,
        wakeTargetHandles: res.participantHandles,
        instruction: res.instruction,
        events: [
          {
            type: "room_state",
            room: res.room,
            timestamp: nowMs,
          },
        ],
      };
    }

    case "reveal": {
      const res = revealBlindRound(state.room, state.members, state.posts, {
        roundId: input.roundId,
        nowMs,
      });
      const nextState: CollabRoomState = {
        ...state,
        room: res.room,
        posts: res.posts,
        watchdog: createInitialStallWatchdogState(),
      };
      return {
        state: nextState,
        wakeTargets: res.wakeTargets,
        wakeTargetHandles: res.wakeTargets.map((m) => m.handle),
        revealedSeqs: res.revealedSeqs,
        instruction: res.critiqueInstruction,
        events: [
          {
            type: "council_revealed",
            roomId: state.room.id,
            blindRoundId: res.blindRoundId,
            revealedSeqs: res.revealedSeqs,
            councilStage: res.room.councilStage,
            timestamp: nowMs,
          },
        ],
      };
    }

    case "start_synthesis": {
      const res = startSynthesis(state.room, state.members, {
        chairHandle: input.chairHandle,
        nowMs,
      });
      const nextState: CollabRoomState = {
        ...state,
        room: res.room,
        watchdog: createInitialStallWatchdogState(),
      };
      return {
        state: nextState,
        wakeTargets: res.wakeTargets,
        wakeTargetHandles: res.wakeTargets.map((m) => m.handle),
        instruction: res.synthesisInstruction,
        events: [
          {
            type: "room_state",
            room: res.room,
            timestamp: nowMs,
          },
        ],
      };
    }

    case "decide": {
      let nextRoom = markCouncilDecided(state.room, nowMs);
      const events: CollabRoomEvent[] = [];

      if (input.summary) {
        const decidedBy =
          input.decidedBy ??
          state.members.find((m) => isOwnerMember(m))?.handle ??
          "owner";
        const nextGoal = appendDecision(nextRoom.goal, {
          id: nextGeneratedId("dec", options?.idGenerator),
          summary: input.summary,
          decidedBy,
          atSeq: Math.max(0, nextRoom.nextSeq - 1),
          createdAt: nowMs,
        });
        nextRoom = { ...nextRoom, goal: nextGoal };
        events.push({
          type: "goal_updated",
          roomId: nextRoom.id,
          goal: nextGoal,
          timestamp: nowMs,
        });
      }

      events.push({
        type: "room_state",
        room: nextRoom,
        timestamp: nowMs,
      });

      return {
        state: {
          ...state,
          room: nextRoom,
          watchdog: createInitialStallWatchdogState(),
        },
        wakeTargets: [],
        wakeTargetHandles: [],
        events,
      };
    }

    case "reset": {
      const nextRoom: CollabRoomRecord = {
        ...state.room,
        councilStage: "idle",
        updatedAt: nowMs,
      };
      delete nextRoom.activeBlindRoundId;
      return {
        state: {
          ...state,
          room: nextRoom,
          watchdog: createInitialStallWatchdogState(),
        },
        wakeTargets: [],
        wakeTargetHandles: [],
        events: [
          {
            type: "room_state",
            room: nextRoom,
            timestamp: nowMs,
          },
        ],
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Goal Blackboard & Task DAG Mutations
// ---------------------------------------------------------------------------

export interface UpdateGoalResult {
  state: CollabRoomState;
  goal: CollabGoalBlackboard;
  events: CollabRoomEvent[];
}

export function updateGoal(
  state: CollabRoomState,
  rawInput: UpdateCollabGoalInput,
  options?: { nowMs?: number; idGenerator?: () => string },
): UpdateGoalResult {
  const input = UpdateCollabGoalInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();

  if (
    input.expectedRevision !== undefined &&
    input.expectedRevision !== state.room.goal.revision
  ) {
    throw new Error(
      `Goal blackboard revision conflict: expected ${input.expectedRevision}, actual ${state.room.goal.revision}`,
    );
  }

  let goal = state.room.goal;

  if (
    input.title !== undefined ||
    input.objective !== undefined ||
    input.acceptanceCriteria !== undefined
  ) {
    goal = updateGoalMetadata(goal, {
      title: input.title,
      objective: input.objective,
      acceptanceCriteria: input.acceptanceCriteria,
    });
  }

  if (input.appendDecision) {
    goal = appendDecision(goal, {
      id:
        input.appendDecision.id ??
        nextGeneratedId("dec", options?.idGenerator),
      summary: input.appendDecision.summary,
      decidedBy: input.appendDecision.decidedBy,
      atSeq:
        input.appendDecision.atSeq ?? Math.max(0, state.room.nextSeq - 1),
      createdAt: nowMs,
    });
  }

  if (input.upsertOpenQuestion) {
    goal = upsertOpenQuestion(goal, input.upsertOpenQuestion);
  }

  if (input.resolveOpenQuestionId) {
    goal = resolveOpenQuestion(
      goal,
      input.resolveOpenQuestionId,
      Math.max(0, state.room.nextSeq - 1),
    );
  }

  const nextRoom: CollabRoomRecord = {
    ...state.room,
    goal,
    updatedAt: nowMs,
  };

  return {
    state: {
      ...state,
      room: nextRoom,
    },
    goal,
    events: [
      {
        type: "goal_updated",
        roomId: nextRoom.id,
        goal,
        timestamp: nowMs,
      },
    ],
  };
}

export interface UpsertTaskResult {
  state: CollabRoomState;
  task: CollabTaskNode;
  readyTasks: CollabTaskNode[];
  transitionedToReview: boolean;
  events: CollabRoomEvent[];
}

export function upsertRoomTask(
  state: CollabRoomState,
  rawInput: UpsertCollabTaskInput,
  options?: { nowMs?: number },
): UpsertTaskResult {
  const input = UpsertCollabTaskInputSchema.parse(rawInput);
  const nowMs = options?.nowMs ?? Date.now();

  const nextGoal = dagUpsertTask(state.room.goal, input);
  const task = nextGoal.tasks.find((t) => t.taskId === input.taskId)!;
  const readyTasks = computeReadyTasks(nextGoal);

  const shouldReview =
    state.room.status === "active" && shouldTransitionToReview(nextGoal);

  const nextRoom: CollabRoomRecord = {
    ...state.room,
    status: shouldReview ? "review" : state.room.status,
    goal: nextGoal,
    updatedAt: nowMs,
  };

  const events: CollabRoomEvent[] = [
    {
      type: "task_updated",
      roomId: nextRoom.id,
      task,
      revision: nextGoal.revision,
      timestamp: nowMs,
    },
  ];

  if (shouldReview) {
    events.push({
      type: "room_state",
      room: nextRoom,
      timestamp: nowMs,
    });
  }

  return {
    state: {
      ...state,
      room: nextRoom,
    },
    task,
    readyTasks,
    transitionedToReview: shouldReview,
    events,
  };
}

// ---------------------------------------------------------------------------
// 5. Stall Watchdog Integration
// ---------------------------------------------------------------------------

export interface EvaluateStallResult {
  state: CollabRoomState;
  nudge: StallNudgeResult | null;
  events: CollabRoomEvent[];
}

export function evaluateStall(
  state: CollabRoomState,
  nowMs: number,
): EvaluateStallResult {
  const nudge = evaluateRoomStall({
    room: state.room,
    members: state.members,
    posts: state.posts,
    nowMs,
    state: state.watchdog,
  });

  if (!nudge) {
    return {
      state,
      nudge: null,
      events: [],
    };
  }

  const nextState: CollabRoomState = {
    ...state,
    watchdog: nudge.state,
  };

  const events: CollabRoomEvent[] = [
    {
      type: "stall_nudge",
      roomId: state.room.id,
      targetHandle: nudge.targetHandle,
      cause: nudge.cause,
      citedSeqs: nudge.citedSeqs,
      message: nudge.message,
      nudgeCount: nudge.nudgeCount,
      escalatedToOwner: nudge.escalatedToOwner,
      timestamp: nowMs,
    },
  ];

  return {
    state: nextState,
    nudge,
    events,
  };
}

// ---------------------------------------------------------------------------
// 6. Append-Only KV-Cache-Safe Incremental Context Delta
// ---------------------------------------------------------------------------

export interface BuildMemberContextDeltaOptions {
  /**
   * When true, returns an updated `state` advancing `member.lastReadSeq` (safely bounded
   * before any unrevealed peer blind posts) and `memberLastSeenGoalRevision`.
   */
  markRead?: boolean;
}

export interface MemberContextDeltaResult {
  memberId: string;
  memberHandle: string;
  fromSeq: number;
  nextReadSeq: number;
  posts: CollabBoardPost[];
  goalChanged: boolean;
  goalDelta: CollabGoalBlackboard | null;
  goalRevision: number;
  hasUnrevealedBlindPosts: boolean;
  state: CollabRoomState;
}

/**
 * Builds the strictly incremental, append-only visible board delta since `member.lastReadSeq`
 * plus a Goal Blackboard snapshot ONLY when `room.goal.revision` changed since the member
 * last saw it. Unrevealed peer blind posts are strictly filtered out, and `nextReadSeq` never
 * skips past an unrevealed peer blind post so newly revealed posts are never lost.
 */
export function buildMemberContextDelta(
  state: CollabRoomState,
  memberId: string,
  options?: BuildMemberContextDeltaOptions,
): MemberContextDeltaResult {
  const memberIdx = state.members.findIndex((m) => m.memberId === memberId);
  if (memberIdx === -1) {
    throw new Error(
      `Member "${memberId}" not found in room "${state.room.id}"`,
    );
  }
  const member = state.members[memberIdx]!;
  const fromSeq = member.lastReadSeq;

  // Find earliest unrevealed peer post after `fromSeq` to act as a read-cursor barrier.
  let earliestUnrevealedPeerSeq: number | null = null;
  for (const post of state.posts) {
    if (post.seq <= fromSeq) continue;
    if (!post.revealed && post.authorId !== member.memberId) {
      if (
        earliestUnrevealedPeerSeq === null ||
        post.seq < earliestUnrevealedPeerSeq
      ) {
        earliestUnrevealedPeerSeq = post.seq;
      }
    }
  }

  const visiblePosts = state.posts
    .filter((post) => {
      if (post.seq <= fromSeq) return false;
      // Strict blind privacy: never expose unrevealed peer posts
      if (!post.revealed && post.authorId !== member.memberId) return false;
      // Skip author's own already-committed posts to avoid redundant echoes after blind reveals
      if (post.authorId === member.memberId && post.seq <= member.lastPostSeq) {
        return false;
      }
      // Channel visibility OR explicit @handle ping override
      const visibleByChannel = canMemberSeeChannel(member, post.channel);
      const directlyMentioned = post.mentions.includes(member.handle);
      return visibleByChannel || directlyMentioned;
    })
    .sort((a, b) => a.seq - b.seq);

  const maxVisibleSeq =
    visiblePosts.length > 0
      ? visiblePosts[visiblePosts.length - 1]!.seq
      : fromSeq;

  const candidateReadSeq =
    earliestUnrevealedPeerSeq === null
      ? Math.max(maxVisibleSeq, member.lastPostSeq)
      : maxVisibleSeq;

  // Never advance read cursor past an unrevealed peer blind post so it is delivered upon reveal
  const nextReadSeq =
    earliestUnrevealedPeerSeq !== null &&
    candidateReadSeq >= earliestUnrevealedPeerSeq
      ? Math.max(fromSeq, earliestUnrevealedPeerSeq - 1)
      : candidateReadSeq;

  const lastSeenRev = state.memberLastSeenGoalRevision[member.memberId] ?? -1;
  const currentRev = state.room.goal.revision;
  const goalChanged = lastSeenRev !== currentRev;

  let nextState = state;
  if (options?.markRead) {
    nextState = {
      ...state,
      members: state.members.map((m, i) =>
        i === memberIdx ? { ...m, lastReadSeq: nextReadSeq } : m,
      ),
      memberLastSeenGoalRevision: {
        ...state.memberLastSeenGoalRevision,
        [member.memberId]: currentRev,
      },
    };
  }

  return {
    memberId: member.memberId,
    memberHandle: member.handle,
    fromSeq,
    nextReadSeq,
    posts: visiblePosts,
    goalChanged,
    goalDelta: goalChanged ? state.room.goal : null,
    goalRevision: currentRev,
    hasUnrevealedBlindPosts: earliestUnrevealedPeerSeq !== null,
    state: nextState,
  };
}

/** Alias for `upsertRoomTask` for direct `./room-engine.js` imports. */
export const upsertTask = upsertRoomTask;

/**
 * Store-agnostic facade composing mention routing, floor control, stall watchdog,
 * goal DAG, and incremental member context deltas.
 */
export class CollabRoomEngine {
  static createCollabRoomState = createCollabRoomState;
  static addMember = addMember;
  static updateMemberState = updateMemberState;
  static submitBoardPost = submitBoardPost;
  static advanceCouncilStage = advanceCouncilStage;
  static updateGoal = updateGoal;
  static upsertTask = upsertRoomTask;
  static evaluateStall = evaluateStall;
  static buildMemberContextDelta = buildMemberContextDelta;
}
