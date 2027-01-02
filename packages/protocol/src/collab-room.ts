import { z } from "zod";
import { EffortLevelSchema } from "./common.js";

/**
 * Canonical handle pattern for CollabRoom participants and channels:
 * lowercase alphanumeric start, up to 32 chars total of `[a-z0-9_-]`.
 */
export const COLLAB_HANDLE_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const COLLAB_DEFAULT_CHANNEL = "main" as const;
export const COLLAB_MAX_ACCEPTANCE_CRITERIA = 20;
export const COLLAB_MAX_DECISIONS = 50;
export const COLLAB_MAX_OPEN_QUESTIONS = 30;
export const COLLAB_MAX_TASKS = 100;

export const CollabHandleSchema = z
  .string()
  .regex(COLLAB_HANDLE_REGEX, "Handle must match ^[a-z0-9][a-z0-9_-]{0,31}$");
export type CollabHandle = z.infer<typeof CollabHandleSchema>;

export const CollabChannelNameSchema = z
  .string()
  .regex(COLLAB_HANDLE_REGEX, "Channel name must match ^[a-z0-9][a-z0-9_-]{0,31}$");
export type CollabChannelName = z.infer<typeof CollabChannelNameSchema>;

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const CollabRoomKindSchema = z.enum(["swarm", "group", "council"]);
export type CollabRoomKind = z.infer<typeof CollabRoomKindSchema>;

export const CollabFloorPolicySchema = z.enum(["directed", "council", "open"]);
export type CollabFloorPolicy = z.infer<typeof CollabFloorPolicySchema>;

export const CollabRoomStatusSchema = z.enum([
  "active",
  "paused",
  "review",
  "done",
  "archived",
]);
export type CollabRoomStatus = z.infer<typeof CollabRoomStatusSchema>;

export const CollabMemberRuntimeSchema = z.enum([
  "pi_inproc",
  "nous_bot",
  "federation_peer",
  "external_swarm",
  "owner",
]);
export type CollabMemberRuntime = z.infer<typeof CollabMemberRuntimeSchema>;

export const CollabMemberRoleSchema = z.enum([
  "owner",
  "coordinator",
  "researcher",
  "coder",
  "reviewer",
  "specialist",
  "bot",
]);
export type CollabMemberRole = z.infer<typeof CollabMemberRoleSchema>;

export const CollabMemberStateSchema = z.enum([
  "working",
  "waiting",
  "idle",
  "blocked",
  "done",
  "error",
  "killed",
]);
export type CollabMemberState = z.infer<typeof CollabMemberStateSchema>;

export const CollabWorkspaceModeSchema = z.enum([
  "inherit",
  "readonly",
  "worktree_cow",
]);
export type CollabWorkspaceMode = z.infer<typeof CollabWorkspaceModeSchema>;

export const CollabBoardPostKindSchema = z.enum([
  "chat",
  "brief",
  "finding",
  "critique",
  "decision",
  "handoff",
  "synthesis",
  "task_report",
  "stall_nudge",
  "system",
]);
export type CollabBoardPostKind = z.infer<typeof CollabBoardPostKindSchema>;

export const CollabTaskStatusSchema = z.enum([
  "todo",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
]);
export type CollabTaskStatus = z.infer<typeof CollabTaskStatusSchema>;

export const CollabCouncilStageSchema = z.enum([
  "idle",
  "blind",
  "critique",
  "synthesis",
  "decided",
]);
export type CollabCouncilStage = z.infer<typeof CollabCouncilStageSchema>;

export const CollabStallCauseSchema = z.enum([
  "unanswered_mention",
  "orphaned_result",
  "circular_wait",
  "silent_worker_timeout",
  "owner_attention",
]);
export type CollabStallCause = z.infer<typeof CollabStallCauseSchema>;

// ---------------------------------------------------------------------------
// Core Records
// ---------------------------------------------------------------------------

export const CollabMemberUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  cachedTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type CollabMemberUsage = z.infer<typeof CollabMemberUsageSchema>;

export const CollabMemberRecordSchema = z.object({
  memberId: z.string().min(1),
  roomId: z.string().min(1),
  handle: CollabHandleSchema,
  displayName: z.string().min(1).max(120),
  role: CollabMemberRoleSchema,
  runtimeKind: CollabMemberRuntimeSchema,
  botId: z.string().min(1).optional(),
  nodeId: z.string().min(1).optional(),
  peerId: z.string().min(1).optional(),
  privateSessionId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  workspaceMode: CollabWorkspaceModeSchema.default("inherit"),
  worktreeBranch: z.string().min(1).optional(),
  channels: z.array(CollabChannelNameSchema).min(1).default([COLLAB_DEFAULT_CHANNEL]),
  state: CollabMemberStateSchema.default("idle"),
  lastReadSeq: z.number().int().nonnegative().default(0),
  lastPostSeq: z.number().int().nonnegative().default(0),
  lastActivityAt: z.number().int().nonnegative(),
  usage: CollabMemberUsageSchema.optional(),
});
export type CollabMemberRecord = z.infer<typeof CollabMemberRecordSchema>;

export const CollabPrivateTraceRefSchema = z.object({
  sessionId: z.string().min(1).optional(),
  subagentId: z.string().min(1).optional(),
  turnIndex: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type CollabPrivateTraceRef = z.infer<typeof CollabPrivateTraceRefSchema>;

export const CollabBoardPostSchema = z.object({
  seq: z.number().int().positive(),
  roomId: z.string().min(1),
  channel: CollabChannelNameSchema.default(COLLAB_DEFAULT_CHANNEL),
  authorId: z.string().min(1),
  authorHandle: CollabHandleSchema,
  authorDisplayName: z.string().min(1).max(120),
  authorModelBadge: z.string().min(1).max(128).optional(),
  kind: CollabBoardPostKindSchema.default("chat"),
  mentions: z.array(CollabHandleSchema).default([]),
  blindRoundId: z.string().min(1).optional(),
  revealed: z.boolean().default(true),
  content: z.string(),
  privateTraceRef: CollabPrivateTraceRefSchema.optional(),
  createdAt: z.number().int().nonnegative(),
});
export type CollabBoardPost = z.infer<typeof CollabBoardPostSchema>;

export const CollabDecisionRecordSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1).max(1000),
  decidedBy: CollabHandleSchema,
  atSeq: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type CollabDecisionRecord = z.infer<typeof CollabDecisionRecordSchema>;

export const CollabOpenQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1).max(1000),
  raisedBy: CollabHandleSchema,
  resolved: z.boolean().default(false),
  resolvedAtSeq: z.number().int().nonnegative().optional(),
});
export type CollabOpenQuestion = z.infer<typeof CollabOpenQuestionSchema>;

export const CollabTaskExecutionRefSchema = z.object({
  sessionId: z.string().min(1).optional(),
  subagentId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  worktreeBranch: z.string().min(1).optional(),
  commitSha: z.string().min(4).max(64).optional(),
});
export type CollabTaskExecutionRef = z.infer<typeof CollabTaskExecutionRefSchema>;

export const CollabTaskNodeSchema = z.object({
  taskId: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  assigneeHandle: CollabHandleSchema.optional(),
  dependsOn: z.array(z.string().min(1).max(128)).default([]),
  status: CollabTaskStatusSchema.default("todo"),
  executionRef: CollabTaskExecutionRefSchema.optional(),
  verifyCommand: z.string().min(1).max(1000).optional(),
  verifyPassed: z.boolean().optional(),
  summary: z.string().max(4000).optional(),
});
export type CollabTaskNode = z.infer<typeof CollabTaskNodeSchema>;

export const CollabGoalBlackboardSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  objective: z.string().max(4000).optional(),
  acceptanceCriteria: z
    .array(z.string().min(1).max(500))
    .max(COLLAB_MAX_ACCEPTANCE_CRITERIA)
    .default([]),
  decisions: z
    .array(CollabDecisionRecordSchema)
    .max(COLLAB_MAX_DECISIONS)
    .default([]),
  openQuestions: z
    .array(CollabOpenQuestionSchema)
    .max(COLLAB_MAX_OPEN_QUESTIONS)
    .default([]),
  tasks: z.array(CollabTaskNodeSchema).max(COLLAB_MAX_TASKS).default([]),
  revision: z.number().int().nonnegative().default(0),
});
export type CollabGoalBlackboard = z.infer<typeof CollabGoalBlackboardSchema>;
export type CollabGoalBlackboardInput = z.input<typeof CollabGoalBlackboardSchema>;

const CollabRoomConfigBaseSchema = z.object({
  maxAutoHops: z.number().int().nonnegative().default(5),
  maxBotTurnsSinceOwner: z.number().int().nonnegative().default(12),
  stallThresholdMs: z.number().int().positive().default(180_000),
  maxStallNudges: z.number().int().positive().default(3),
  maxHeldRetries: z.number().int().nonnegative().default(4),
  dedupLcsRatio: z.number().min(0).max(1).default(0.6),
  dedupMinChars: z.number().int().positive().default(6),
  spokenYieldMinMs: z.number().int().nonnegative().default(1000),
  spokenYieldMaxMs: z.number().int().nonnegative().default(4000),
  tokenBudget: z.number().int().positive().optional(),
  costBudgetUsd: z.number().positive().optional(),
});

export const CollabRoomConfigSchema = CollabRoomConfigBaseSchema.refine(
  (cfg) => cfg.spokenYieldMaxMs >= cfg.spokenYieldMinMs,
  {
    message: "spokenYieldMaxMs must be greater than or equal to spokenYieldMinMs",
    path: ["spokenYieldMaxMs"],
  },
);
export type CollabRoomConfig = z.infer<typeof CollabRoomConfigSchema>;
export type CollabRoomConfigInput = z.input<typeof CollabRoomConfigSchema>;

export const CollabRoomRecordSchema = z.object({
  id: z.string().min(1),
  kind: CollabRoomKindSchema,
  title: z.string().min(1).max(240),
  floorPolicy: CollabFloorPolicySchema,
  status: CollabRoomStatusSchema.default("active"),
  councilStage: CollabCouncilStageSchema.default("idle"),
  activeBlindRoundId: z.string().min(1).optional(),
  workstreamId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  parentSessionId: z.string().min(1).optional(),
  goal: CollabGoalBlackboardSchema,
  config: CollabRoomConfigSchema,
  nextSeq: z.number().int().positive().default(1),
  botTurnsSinceOwner: z.number().int().nonnegative().default(0),
  autoHopsSinceOwner: z.number().int().nonnegative().default(0),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type CollabRoomRecord = z.infer<typeof CollabRoomRecordSchema>;

// ---------------------------------------------------------------------------
// Streaming Events & ACP Wire Envelope
// ---------------------------------------------------------------------------

export const CollabRoomEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("room_state"),
    room: CollabRoomRecordSchema,
    members: z.array(CollabMemberRecordSchema).optional(),
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("member_upsert"),
    member: CollabMemberRecordSchema,
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("member_removed"),
    roomId: z.string().min(1),
    memberId: z.string().min(1),
    handle: CollabHandleSchema.optional(),
    reason: z.string().max(500).optional(),
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("board_post"),
    post: CollabBoardPostSchema,
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("council_revealed"),
    roomId: z.string().min(1),
    blindRoundId: z.string().min(1),
    revealedSeqs: z.array(z.number().int().positive()),
    councilStage: CollabCouncilStageSchema,
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("goal_updated"),
    roomId: z.string().min(1),
    goal: CollabGoalBlackboardSchema,
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("task_updated"),
    roomId: z.string().min(1),
    task: CollabTaskNodeSchema,
    revision: z.number().int().nonnegative(),
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("stall_nudge"),
    roomId: z.string().min(1),
    targetHandle: CollabHandleSchema,
    cause: CollabStallCauseSchema,
    citedSeqs: z.array(z.number().int().positive()).default([]),
    message: z.string().min(1).max(2000),
    nudgeCount: z.number().int().positive(),
    escalatedToOwner: z.boolean().default(false),
    timestamp: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("room_closed"),
    roomId: z.string().min(1),
    status: z.enum(["done", "archived"]),
    reason: z.string().max(500).optional(),
    timestamp: z.number().int().nonnegative().optional(),
  }),
]);
export type CollabRoomEvent = z.infer<typeof CollabRoomEventSchema>;

/**
 * Standardized `_meta.nousCollab` wire envelope for ACP notification transport.
 */
export const CollabAcpWireEnvelopeSchema = z.object({
  version: z.literal(1),
  roomId: z.string().min(1),
  event: CollabRoomEventSchema,
});
export type CollabAcpWireEnvelope = z.infer<typeof CollabAcpWireEnvelopeSchema>;

/**
 * Canonical turn event wrapper embedding a `CollabRoomEvent` into session timelines.
 */
export const CollabRoomTurnEventSchema = z.object({
  type: z.literal("collab_room_event"),
  roomId: z.string().min(1),
  event: CollabRoomEventSchema,
});
export type CollabRoomTurnEvent = z.infer<typeof CollabRoomTurnEventSchema>;

// ---------------------------------------------------------------------------
// API / CLI / MCP Request Schemas
// ---------------------------------------------------------------------------

export const CreateCollabRoomInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  kind: CollabRoomKindSchema,
  title: z.string().trim().min(1).max(240),
  floorPolicy: CollabFloorPolicySchema.optional(),
  workstreamId: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  parentSessionId: z.string().trim().min(1).optional(),
  goal: CollabGoalBlackboardSchema.partial().optional(),
  config: CollabRoomConfigBaseSchema.partial().optional(),
});
export type CreateCollabRoomInput = z.input<typeof CreateCollabRoomInputSchema>;
export type CreateCollabRoomParsed = z.infer<typeof CreateCollabRoomInputSchema>;

export const AddCollabMemberInputSchema = z.object({
  memberId: z.string().trim().min(1).optional(),
  handle: CollabHandleSchema,
  displayName: z.string().trim().min(1).max(120),
  role: CollabMemberRoleSchema,
  runtimeKind: CollabMemberRuntimeSchema,
  botId: z.string().trim().min(1).optional(),
  nodeId: z.string().trim().min(1).optional(),
  peerId: z.string().trim().min(1).optional(),
  privateSessionId: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  workspaceMode: CollabWorkspaceModeSchema.default("inherit"),
  worktreeBranch: z.string().trim().min(1).optional(),
  channels: z.array(CollabChannelNameSchema).min(1).default([COLLAB_DEFAULT_CHANNEL]),
  state: CollabMemberStateSchema.default("idle"),
});
export type AddCollabMemberInput = z.input<typeof AddCollabMemberInputSchema>;
export type AddCollabMemberParsed = z.infer<typeof AddCollabMemberInputSchema>;

export const PostCollabBoardInputSchema = z.object({
  channel: CollabChannelNameSchema.default(COLLAB_DEFAULT_CHANNEL),
  authorId: z.string().trim().min(1),
  kind: CollabBoardPostKindSchema.default("chat"),
  content: z.string().trim().min(1),
  mentions: z.array(CollabHandleSchema).optional(),
  blindRoundId: z.string().trim().min(1).optional(),
  seenSeq: z.number().int().nonnegative().optional(),
  heldRetryCount: z.number().int().nonnegative().optional(),
  privateTraceRef: CollabPrivateTraceRefSchema.optional(),
});
export type PostCollabBoardInput = z.input<typeof PostCollabBoardInputSchema>;
export type PostCollabBoardParsed = z.infer<typeof PostCollabBoardInputSchema>;

export const AdvanceCouncilInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start_blind"),
    roundId: z.string().trim().min(1),
    participantHandles: z.array(CollabHandleSchema).min(1),
  }),
  z.object({
    action: z.literal("reveal"),
    roundId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal("start_synthesis"),
    chairHandle: CollabHandleSchema,
  }),
  z.object({
    action: z.literal("decide"),
    summary: z.string().trim().min(1).max(1000).optional(),
    decidedBy: CollabHandleSchema.optional(),
  }),
  z.object({
    action: z.literal("reset"),
  }),
]);
export type AdvanceCouncilInput = z.input<typeof AdvanceCouncilInputSchema>;
export type AdvanceCouncilParsed = z.infer<typeof AdvanceCouncilInputSchema>;

export const UpdateCollabGoalInputSchema = z.object({
  title: z.string().trim().min(1).max(240).optional(),
  objective: z.string().max(4000).optional(),
  acceptanceCriteria: z
    .array(z.string().trim().min(1).max(500))
    .max(COLLAB_MAX_ACCEPTANCE_CRITERIA)
    .optional(),
  appendDecision: z
    .object({
      id: z.string().trim().min(1).optional(),
      summary: z.string().trim().min(1).max(1000),
      decidedBy: CollabHandleSchema,
      atSeq: z.number().int().nonnegative().optional(),
    })
    .optional(),
  upsertOpenQuestion: z
    .object({
      id: z.string().trim().min(1),
      question: z.string().trim().min(1).max(1000),
      raisedBy: CollabHandleSchema,
      resolved: z.boolean().default(false),
      resolvedAtSeq: z.number().int().nonnegative().optional(),
    })
    .optional(),
  resolveOpenQuestionId: z.string().trim().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
});
export type UpdateCollabGoalInput = z.input<typeof UpdateCollabGoalInputSchema>;
export type UpdateCollabGoalParsed = z.infer<typeof UpdateCollabGoalInputSchema>;

export const UpsertCollabTaskInputSchema = z.object({
  taskId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(240),
  assigneeHandle: CollabHandleSchema.optional(),
  dependsOn: z.array(z.string().trim().min(1).max(128)).default([]),
  status: CollabTaskStatusSchema.default("todo"),
  executionRef: CollabTaskExecutionRefSchema.optional(),
  verifyCommand: z.string().trim().min(1).max(1000).optional(),
  verifyPassed: z.boolean().optional(),
  summary: z.string().max(4000).optional(),
});
export type UpsertCollabTaskInput = z.input<typeof UpsertCollabTaskInputSchema>;
export type UpsertCollabTaskParsed = z.infer<typeof UpsertCollabTaskInputSchema>;
