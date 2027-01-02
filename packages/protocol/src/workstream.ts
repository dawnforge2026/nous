import { z } from "zod";
import {
  CowStrategySchema,
  SessionContextModeSchema,
  SessionSourceSchema,
  WorktreeStatusSchema,
  type SessionContextMode,
} from "./common.js";

export { SessionContextModeSchema, type SessionContextMode };

export const WORKSTREAM_BRIEF_MAX_BYTES = 8 * 1024;
export const WORKSTREAM_DOC_MAX_BYTES = 64 * 1024;
export const WORKSTREAM_CLOSURE_MAX_BYTES = 8 * 1024;

export const WORKSTREAM_DOC_SLUG_REGEX = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export const WorkstreamStatusSchema = z.enum(["active", "archived"]);
export type WorkstreamStatus = z.infer<typeof WorkstreamStatusSchema>;

export const WorkstreamPhaseSchema = z.enum(["planning", "in_progress", "verifying", "ready_to_archive"]);
export type WorkstreamPhase = z.infer<typeof WorkstreamPhaseSchema>;

export const DelegationWakePolicySchema = z.enum(["immediate", "wait_all", "wait_all_or_error"]);
export type DelegationWakePolicy = z.infer<typeof DelegationWakePolicySchema>;

export const DraftApprovalScopeSchema = z.enum(["bot", "global"]);
export type DraftApprovalScope = z.infer<typeof DraftApprovalScopeSchema>;

export const WorkstreamDocSlugSchema = z
  .string()
  .regex(
    WORKSTREAM_DOC_SLUG_REGEX,
    "Workstream document slug must be lowercase alphanumeric (supporting '-', '_', and single '.') without path traversal",
  );
export type WorkstreamDocSlug = z.infer<typeof WorkstreamDocSlugSchema>;

export const WorkstreamBlueprintIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Workstream blueprint id must match ^[a-z0-9][a-z0-9_-]{0,63}$");
export type WorkstreamBlueprintId = z.infer<typeof WorkstreamBlueprintIdSchema>;

export const WorkstreamBlueprintStarterDocSchema = z.object({
  slug: WorkstreamDocSlugSchema,
  title: z.string().trim().min(1).max(200),
  contentMd: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_DOC_MAX_BYTES, {
      message: `contentMd must not exceed ${WORKSTREAM_DOC_MAX_BYTES} bytes`,
    }),
});
export type WorkstreamBlueprintStarterDoc = z.infer<typeof WorkstreamBlueprintStarterDocSchema>;

export const WorkstreamBlueprintSchema = z.object({
  id: WorkstreamBlueprintIdSchema,
  name: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(500),
  category: z.string().trim().min(1).max(64),
  defaultPhase: WorkstreamPhaseSchema,
  briefTemplate: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_BRIEF_MAX_BYTES, {
      message: `briefTemplate must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
    }),
  starterDocs: z.array(WorkstreamBlueprintStarterDocSchema).max(16),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
});
export type WorkstreamBlueprint = z.infer<typeof WorkstreamBlueprintSchema>;

export const WorkstreamRecordSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: WorkstreamStatusSchema,
  phase: WorkstreamPhaseSchema.default("in_progress"),
  coordinatorBotId: z.string().min(1).nullable().optional(),
  creatorSessionId: z.string().min(1).nullable().optional(),
  creatorBotId: z.string().min(1).nullable().optional(),
  briefMd: z.string(),
  closureSummary: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  archivedAt: z.number().int().positive().nullable().optional(),
});
export type WorkstreamRecord = z.infer<typeof WorkstreamRecordSchema>;

export const WorkstreamSummarySchema = WorkstreamRecordSchema.extend({
  activeSessionCount: z.number().int().nonnegative(),
  totalSessionCount: z.number().int().nonnegative(),
  activeWorktreeCount: z.number().int().nonnegative(),
  docCount: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  knownCostUsd: z.number().nonnegative().nullable().optional(),
  costCoverageRatio: z.number().min(0).max(1).optional(),
  pendingAttentionCount: z.number().int().nonnegative().optional(),
  openBatchCount: z.number().int().nonnegative().optional(),
});
export type WorkstreamSummary = z.infer<typeof WorkstreamSummarySchema>;

export const WorkstreamCreateInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  phase: WorkstreamPhaseSchema.optional(),
  coordinatorBotId: z.string().trim().min(1).nullable().optional(),
  briefMd: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_BRIEF_MAX_BYTES, {
      message: `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
    })
    .optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  blueprintId: WorkstreamBlueprintIdSchema.optional(),
});
export type WorkstreamCreateInput = z.infer<typeof WorkstreamCreateInputSchema>;

export const WorkstreamUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  phase: WorkstreamPhaseSchema.optional(),
  coordinatorBotId: z.string().trim().min(1).nullable().optional(),
  briefMd: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_BRIEF_MAX_BYTES, {
      message: `briefMd must not exceed ${WORKSTREAM_BRIEF_MAX_BYTES} bytes`,
    })
    .optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
});
export type WorkstreamUpdateInput = z.infer<typeof WorkstreamUpdateInputSchema>;

export const WorkstreamDocSummarySchema = z.object({
  id: z.string().min(1),
  workstreamId: z.string().min(1),
  slug: WorkstreamDocSlugSchema,
  title: z.string().min(1),
  authorBotId: z.string().min(1).nullable().optional(),
  byteSize: z.number().int().nonnegative(),
  updatedAt: z.number().int().positive(),
});
export type WorkstreamDocSummary = z.infer<typeof WorkstreamDocSummarySchema>;

export const WorkstreamDocSchema = WorkstreamDocSummarySchema.extend({
  contentMd: z.string(),
});
export type WorkstreamDoc = z.infer<typeof WorkstreamDocSchema>;

export const WorkstreamDocUpsertInputSchema = z.object({
  slug: WorkstreamDocSlugSchema.optional(),
  title: z.string().trim().min(1).max(200),
  contentMd: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_DOC_MAX_BYTES, {
      message: `contentMd must not exceed ${WORKSTREAM_DOC_MAX_BYTES} bytes`,
    }),
  authorBotId: z.string().trim().min(1).nullable().optional(),
});
export type WorkstreamDocUpsertInput = z.infer<typeof WorkstreamDocUpsertInputSchema>;

export const WorkstreamSessionCreateInputSchema = z.object({
  botId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  stageTag: z.string().trim().min(1).max(64).optional(),
  contextMode: SessionContextModeSchema.optional(),
  projectId: z.string().trim().min(1).optional(),
  mode: z.enum(["new_worktree", "existing_worktree", "main_checkout"]).optional(),
  branch: z.string().trim().min(1).max(120).optional(),
  baseRef: z.string().trim().min(1).max(120).optional(),
  worktreePath: z.string().trim().min(1).optional(),
  source: SessionSourceSchema.optional(),
});
export type WorkstreamSessionCreateInput = z.infer<typeof WorkstreamSessionCreateInputSchema>;

export const WorktreeRecordStatusSchema = z.enum(["active", "archived", "cleaned"]);
export type WorktreeRecordStatus = z.infer<typeof WorktreeRecordStatusSchema>;

export const WorktreeRecordSchema = z.object({
  id: z.string().min(1),
  nodeId: z.string().min(1),
  projectId: z.string().min(1).nullable().optional(),
  workstreamId: z.string().min(1).nullable().optional(),
  repoPath: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string(),
  cowStrategy: CowStrategySchema,
  clonedFromWorktreeId: z.string().min(1).nullable().optional(),
  worktreePoolSlot: z.string().min(1).nullable().optional(),
  status: WorktreeRecordStatusSchema,
  lastUsedAt: z.number().int().positive(),
  createdAt: z.number().int().positive(),
});
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;

export const WorkstreamWorktreeHealthSchema = z.object({
  worktree: WorktreeRecordSchema,
  nodeOnline: z.boolean(),
  status: WorktreeStatusSchema.optional(),
  safeToRemove: z.boolean(),
  warning: z.string().optional(),
  error: z.string().optional(),
});
export type WorkstreamWorktreeHealth = z.infer<typeof WorkstreamWorktreeHealthSchema>;

export const WorkstreamArchiveInputSchema = z.object({
  closureSummary: z
    .string()
    .refine((v) => utf8ByteLength(v) <= WORKSTREAM_CLOSURE_MAX_BYTES, {
      message: `closureSummary must not exceed ${WORKSTREAM_CLOSURE_MAX_BYTES} bytes`,
    })
    .optional(),
  closeSessions: z.boolean().default(true),
  cancelRunningSessions: z.boolean().default(false),
  cancelPendingWakeups: z.boolean().default(false),
  removeWorktreeIds: z.array(z.string().min(1)).optional(),
  forceWorktreeIds: z.array(z.string().min(1)).optional(),
});
export type WorkstreamArchiveInput = z.infer<typeof WorkstreamArchiveInputSchema>;

export const WorkstreamArchivePreviewSchema = z.object({
  workstream: WorkstreamRecordSchema,
  activeSessionCount: z.number().int().nonnegative(),
  runningSessionCount: z.number().int().nonnegative(),
  totalSessionCount: z.number().int().nonnegative(),
  pendingWakeupsCount: z.number().int().nonnegative().default(0),
  pendingDecisionsCount: z.number().int().nonnegative().default(0),
  activeDelegationsCount: z.number().int().nonnegative().default(0),
  worktrees: z.array(WorkstreamWorktreeHealthSchema),
  suggestedClosureSummary: z.string(),
});
export type WorkstreamArchivePreview = z.infer<typeof WorkstreamArchivePreviewSchema>;

export const WorkstreamSearchMatchSourceSchema = z.enum(["title", "brief", "doc", "closure"]);
export type WorkstreamSearchMatchSource = z.infer<typeof WorkstreamSearchMatchSourceSchema>;

export const WorkstreamSearchHitSchema = z.object({
  workstreamId: z.string().min(1),
  title: z.string().min(1),
  status: WorkstreamStatusSchema,
  phase: WorkstreamPhaseSchema.optional(),
  briefMd: z.string(),
  closureSummary: z.string().nullable().optional(),
  archivedAt: z.number().int().positive().nullable().optional(),
  updatedAt: z.number().int().positive(),
  snippet: z.string().optional(),
  matchSource: WorkstreamSearchMatchSourceSchema.optional(),
  matchDocSlug: z.string().min(1).optional(),
  matchDocTitle: z.string().min(1).optional(),
});
export type WorkstreamSearchHit = z.infer<typeof WorkstreamSearchHitSchema>;

// ---------- Pre-Warmed Git Worktree Pool ----------

export const WORKTREE_POOL_MIN_SLOTS = 1;
export const WORKTREE_POOL_MAX_SLOTS = 8;

/**
 * Validates that a Git ref/branch name cannot inject CLI flags or path/range traversal.
 */
export function isSafeGitRef(ref: string): boolean {
  if (typeof ref !== "string") return false;
  const trimmed = ref.trim();
  if (!trimmed || ref !== trimmed) return false;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.startsWith("-")) return false;
  const segments = trimmed.split("/");
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    segments.some((seg) => seg.startsWith(".") || seg.endsWith(".") || seg.endsWith(".lock"))
  ) {
    return false;
  }
  return true;
}

export const SafeGitRefSchema = z
  .string()
  .min(1, "Git ref must not be empty")
  .max(256, "Git ref must not exceed 256 characters")
  .refine(isSafeGitRef, {
    message:
      "Invalid git ref: must not start with '-', contain whitespace/control chars, or use disallowed ref syntax",
  });

export const WorktreePoolSlotStateSchema = z.enum(["idle", "busy", "broken"]);
export type WorktreePoolSlotState = z.infer<typeof WorktreePoolSlotStateSchema>;

export const WorktreePoolSlotSchema = z.object({
  slotId: z.string().min(1),
  worktreePath: z.string().min(1),
  state: WorktreePoolSlotStateSchema,
  branch: z.string().nullable().default(null),
  headOid: z.string().nullable().default(null),
  baseRef: z.string().nullable().default(null),
  ownerLabel: z.string().nullable().default(null),
  workstreamId: z.string().nullable().default(null),
  lockfileHash: z.string().nullable().default(null),
  cowStrategy: CowStrategySchema.optional(),
  hasNodeModules: z.boolean().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  acquiredAt: z.number().int().positive().nullable().optional(),
  releasedAt: z.number().int().positive().nullable().optional(),
  lastDurationMs: z.number().nonnegative().optional(),
  preservedNodeModules: z.boolean().optional(),
});
export type WorktreePoolSlot = z.infer<typeof WorktreePoolSlotSchema>;

export const WorktreePoolStatusSchema = z.object({
  repoPath: z.string().min(1),
  poolRoot: z.string().min(1),
  maxSlots: z.number().int().min(WORKTREE_POOL_MIN_SLOTS).max(WORKTREE_POOL_MAX_SLOTS),
  totalSlots: z.number().int().nonnegative(),
  idleSlots: z.number().int().nonnegative(),
  busySlots: z.number().int().nonnegative(),
  brokenSlots: z.number().int().nonnegative().default(0),
  cowStrategy: CowStrategySchema.optional(),
  slots: z.array(WorktreePoolSlotSchema),
  updatedAt: z.number().int().positive(),
});
export type WorktreePoolStatus = z.infer<typeof WorktreePoolStatusSchema>;

export const WorktreePoolStatusParamsSchema = z.object({
  repoPath: z.string().min(1),
  poolRoot: z.string().min(1),
});
export type WorktreePoolStatusParams = z.infer<typeof WorktreePoolStatusParamsSchema>;

export const WorktreePoolWarmupParamsSchema = z
  .object({
    repoPath: z.string().min(1),
    poolRoot: z.string().min(1),
    slots: z.number().int().min(WORKTREE_POOL_MIN_SLOTS).max(WORKTREE_POOL_MAX_SLOTS).default(2),
    maxSlots: z.number().int().min(WORKTREE_POOL_MIN_SLOTS).max(WORKTREE_POOL_MAX_SLOTS).optional(),
    baseRef: SafeGitRefSchema.optional(),
    cowStrategy: CowStrategySchema.optional(),
    includePaths: z.array(z.string().min(1)).max(64).optional(),
    hydrateInstall: z.boolean().optional(),
  })
  .refine((v) => v.maxSlots === undefined || v.slots <= v.maxSlots, {
    message: "slots must not exceed maxSlots",
    path: ["slots"],
  });
export type WorktreePoolWarmupParams = z.infer<typeof WorktreePoolWarmupParamsSchema>;

export const WorktreePoolAcquireParamsSchema = z.object({
  repoPath: z.string().min(1),
  poolRoot: z.string().min(1),
  branch: SafeGitRefSchema,
  baseRef: SafeGitRefSchema.optional(),
  ownerLabel: z.string().trim().min(1).max(160).optional(),
  workstreamId: z.string().trim().min(1).max(160).optional(),
  autoExpandMax: z
    .number()
    .int()
    .min(WORKTREE_POOL_MIN_SLOTS)
    .max(WORKTREE_POOL_MAX_SLOTS)
    .optional(),
  cowStrategy: CowStrategySchema.optional(),
  includePaths: z.array(z.string().min(1)).max(64).optional(),
});
export type WorktreePoolAcquireParams = z.infer<typeof WorktreePoolAcquireParamsSchema>;

export const WorktreePoolReleaseParamsSchema = z.object({
  repoPath: z.string().min(1),
  poolRoot: z.string().min(1),
  slotIdOrPath: z.string().min(1),
  baseRef: SafeGitRefSchema.optional(),
  deleteBranch: z.boolean().default(false),
});
export type WorktreePoolReleaseParams = z.infer<typeof WorktreePoolReleaseParamsSchema>;

export const WorktreePoolWarmupResultSchema = WorktreePoolStatusSchema.extend({
  createdSlotIds: z.array(z.string()),
  repairedSlotIds: z.array(z.string()),
  preservedBusySlotIds: z.array(z.string()),
  durationMs: z.number().nonnegative(),
});
export type WorktreePoolWarmupResult = z.infer<typeof WorktreePoolWarmupResultSchema>;

export const WorktreePoolAcquireResultSchema = z.object({
  slot: WorktreePoolSlotSchema,
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  headOid: z.string().min(1),
  baseRef: z.string().min(1),
  expanded: z.boolean(),
  preservedNodeModules: z.boolean(),
  lockfileMatched: z.boolean(),
  durationMs: z.number().nonnegative(),
});
export type WorktreePoolAcquireResult = z.infer<typeof WorktreePoolAcquireResultSchema>;

export const WorktreePoolReleaseResultSchema = z.object({
  slot: WorktreePoolSlotSchema,
  released: z.boolean(),
  deletedBranch: z.string().nullable(),
  preservedNodeModules: z.boolean(),
  durationMs: z.number().nonnegative(),
});
export type WorktreePoolReleaseResult = z.infer<typeof WorktreePoolReleaseResultSchema>;
