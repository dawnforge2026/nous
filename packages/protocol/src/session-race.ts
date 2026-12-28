import { z } from "zod";
import {
  ArtifactRefSchema,
  EffortLevelSchema,
  SessionDerivedStateSchema,
  SessionStatusSchema,
} from "./common.js";
import { AcpPermissionPolicySchema, PermissionLevelSchema } from "./policy.js";
import { DelegationWakePolicySchema } from "./workstream.js";

export const SESSION_RACE_MIN_LANES = 2;
export const SESSION_RACE_MAX_LANES = 6;

export const SessionRaceIsolationModeSchema = z.enum([
  "auto_isolated",
  "cow_clone",
  "new_worktree",
  "shared_readonly",
]);
export type SessionRaceIsolationMode = z.infer<typeof SessionRaceIsolationModeSchema>;

export const SessionRaceStatusSchema = z.enum([
  "running",
  "completed",
  "decided",
  "archived",
]);
export type SessionRaceStatus = z.infer<typeof SessionRaceStatusSchema>;

export const SessionRaceLaneStatusSchema = z.enum([
  "active",
  "eliminated",
  "winner",
  "failed",
]);
export type SessionRaceLaneStatus = z.infer<typeof SessionRaceLaneStatusSchema>;

export const SessionRaceArtifactInputSchema = z.union([
  ArtifactRefSchema,
  z.object({
    artifactId: z.string().trim().min(1),
    filename: z.string().optional(),
    downloadUrl: z.string().url().optional(),
  }),
]);
export type SessionRaceArtifactInput = z.infer<typeof SessionRaceArtifactInputSchema>;

/**
 * Single lane target specification for Multi-Lane Race / Compare.
 * Duplicate `botId` values are explicitly allowed so one Bot can race across
 * heterogeneous CLI/Provider/Model/Effort configurations or Best-of-N slots.
 */
export const SessionRaceTargetSchema = z.object({
  laneId: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  botId: z.string().trim().min(1, "botId must be non-empty"),
  nodeId: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  worktreeMode: SessionRaceIsolationModeSchema.optional(),
  baseRef: z.string().trim().min(1).max(120).optional(),
});
export type SessionRaceTarget = z.infer<typeof SessionRaceTargetSchema>;

export const SessionRaceLaneRecordSchema = z.object({
  raceId: z.string().min(1),
  laneId: z.string().min(1),
  laneIndex: z.number().int().nonnegative(),
  label: z.string().min(1),
  blindAlias: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().min(1).optional(),
  nodeId: z.string().min(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema,
  worktreeId: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  status: SessionRaceLaneStatusSchema,
  eliminatedAt: z.number().int().positive().nullable(),
  eliminatedReason: z.string().nullable(),
  createdAt: z.number().int().positive(),
  // Enriched live / derived telemetry (populated by Hub/Core queries)
  sessionStatus: SessionStatusSchema.optional(),
  derivedState: SessionDerivedStateSchema.optional(),
  turnCount: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
  totalInputTokens: z.number().int().nonnegative().optional(),
  totalCachedTokens: z.number().int().nonnegative().optional(),
  totalOutputTokens: z.number().int().nonnegative().optional(),
  weightedCostUnits: z.number().int().nonnegative().optional(),
  pendingApprovalsCount: z.number().int().nonnegative().optional(),
  errorCount: z.number().int().nonnegative().optional(),
  filesChanged: z.number().int().nonnegative().nullable().optional(),
  additions: z.number().int().nonnegative().nullable().optional(),
  deletions: z.number().int().nonnegative().nullable().optional(),
  latestStepPreview: z.string().nullable().optional(),
  finalResponsePreview: z.string().nullable().optional(),
  lastMessagePreview: z.string().nullable().optional(),
});
export type SessionRaceLaneRecord = z.infer<typeof SessionRaceLaneRecordSchema>;

export const SessionRaceRecordSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  initialPrompt: z.string(),
  sourceSessionId: z.string().nullable(),
  sourceTurnIndex: z.number().int().nonnegative().nullable(),
  parentSessionId: z.string().nullable(),
  workstreamId: z.string().nullable(),
  projectId: z.string().nullable(),
  isolationMode: SessionRaceIsolationModeSchema,
  blindMode: z.boolean(),
  blindRevealedAt: z.number().int().positive().nullable(),
  status: SessionRaceStatusSchema,
  winnerLaneId: z.string().nullable(),
  winnerSessionId: z.string().nullable(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  lanes: z.array(SessionRaceLaneRecordSchema).default([]),
  pendingApprovalsCount: z.number().int().nonnegative().optional(),
});
export type SessionRaceRecord = z.infer<typeof SessionRaceRecordSchema>;

export const SessionRaceForkRequestSchema = z.object({
  atTurn: z.number().int().nonnegative().optional(),
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).optional(),
  targets: z
    .array(SessionRaceTargetSchema)
    .min(
      SESSION_RACE_MIN_LANES,
      `At least ${SESSION_RACE_MIN_LANES} lanes are required for a race`,
    )
    .max(
      SESSION_RACE_MAX_LANES,
      `At most ${SESSION_RACE_MAX_LANES} lanes are allowed per race`,
    ),
  isolationMode: SessionRaceIsolationModeSchema.optional(),
  baseRef: z.string().trim().min(1).max(120).optional(),
  blindMode: z.boolean().optional(),
  includeUncommitted: z.boolean().default(true),
  parentSessionId: z.string().trim().min(1).optional(),
  wakePolicy: DelegationWakePolicySchema.optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  useSandbox: z.boolean().optional(),
});
export type SessionRaceForkRequest = z.infer<typeof SessionRaceForkRequestSchema>;

export const SessionRaceFollowupRequestSchema = z.object({
  prompt: z.string().trim().min(1, "prompt must be a non-empty string"),
  laneIds: z.array(z.string().trim().min(1)).optional(),
  artifacts: z.array(SessionRaceArtifactInputSchema).optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  useSandbox: z.boolean().optional(),
});
export type SessionRaceFollowupRequest = z.infer<typeof SessionRaceFollowupRequestSchema>;

export const SessionRaceFollowupItemSchema = z.object({
  laneId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  jobId: z.string().min(1).optional(),
  status: z.string().min(1),
  error: z.string().optional(),
});
export type SessionRaceFollowupItem = z.infer<typeof SessionRaceFollowupItemSchema>;

export const SessionRaceFollowupResponseSchema = z.object({
  raceId: z.string().min(1),
  dispatched: z.array(SessionRaceFollowupItemSchema),
  skipped: z.array(
    z.object({
      laneId: z.string().min(1),
      sessionId: z.string().min(1),
      reason: z.string().min(1),
    }),
  ),
  errors: z.array(
    z.object({
      laneId: z.string().min(1),
      sessionId: z.string().min(1),
      error: z.string().min(1),
    }),
  ),
});
export type SessionRaceFollowupResponse = z.infer<typeof SessionRaceFollowupResponseSchema>;

export const SessionRaceEliminateRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  cleanupWorktree: z.boolean().optional().default(false),
});
export type SessionRaceEliminateRequest = z.infer<typeof SessionRaceEliminateRequestSchema>;

export const SessionRaceWinnerRequestSchema = z.object({
  laneId: z.string().trim().min(1, "laneId is required"),
  archiveLosers: z.boolean().optional().default(true),
  cleanupLoserWorktrees: z.boolean().optional().default(true),
  revealBlind: z.boolean().optional().default(true),
});
export type SessionRaceWinnerRequest = z.infer<typeof SessionRaceWinnerRequestSchema>;

export const SessionRaceWinnerResponseSchema = z.object({
  ok: z.literal(true),
  race: SessionRaceRecordSchema,
  archivedSessionIds: z.array(z.string()),
  cleanedWorktreeIds: z.array(z.string()),
  cleanupWarnings: z.array(z.string()).optional(),
});
export type SessionRaceWinnerResponse = z.infer<typeof SessionRaceWinnerResponseSchema>;

export const SessionRaceLaneDiffFileSchema = z.object({
  path: z.string().min(1),
  status: z.string().optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  diff: z.string().optional(),
});
export type SessionRaceLaneDiffFile = z.infer<typeof SessionRaceLaneDiffFileSchema>;

export const SessionRaceLaneDiffSchema = z.object({
  laneId: z.string().min(1),
  laneIndex: z.number().int().nonnegative(),
  label: z.string().min(1),
  blindAlias: z.string().min(1),
  sessionId: z.string().min(1),
  status: SessionRaceLaneStatusSchema,
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  baseRef: z.string().nullable(),
  filesChanged: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  truncated: z.boolean(),
  diff: z.string(),
  files: z.array(SessionRaceLaneDiffFileSchema),
  error: z.string().nullable().optional(),
});
export type SessionRaceLaneDiff = z.infer<typeof SessionRaceLaneDiffSchema>;

export const SessionRaceDiffsResponseSchema = z.object({
  raceId: z.string().min(1),
  baseRef: z.string().nullable().optional(),
  generatedAt: z.number().int().positive(),
  lanes: z.array(SessionRaceLaneDiffSchema),
});
export type SessionRaceDiffsResponse = z.infer<typeof SessionRaceDiffsResponseSchema>;

export const RaceUpdatedActionSchema = z.enum([
  "created",
  "updated",
  "lane_updated",
  "followup",
  "eliminated",
  "revealed",
  "winner_selected",
  "archived",
]);
export type RaceUpdatedAction = z.infer<typeof RaceUpdatedActionSchema>;

export const RaceUpdatedEventPayloadSchema = z.object({
  action: RaceUpdatedActionSchema,
  raceId: z.string().min(1),
  parentSessionId: z.string().nullable().optional(),
  workstreamId: z.string().nullable().optional(),
  laneId: z.string().nullable().optional(),
  race: SessionRaceRecordSchema.optional(),
});
export type RaceUpdatedEventPayload = z.infer<typeof RaceUpdatedEventPayloadSchema>;
