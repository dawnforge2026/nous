import { z } from "zod";

export const PlatformSchema = z.enum(["linux", "darwin", "win32"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const ArchSchema = z.enum(["x64", "arm64"]);
export type Arch = z.infer<typeof ArchSchema>;

export const OsSandboxKindSchema = z.enum(["seatbelt", "bwrap", "windows-alpha", "none"]);
export type OsSandboxKind = z.infer<typeof OsSandboxKindSchema>;

export const CowStrategySchema = z.enum(["apfs", "reflink", "none"]);
export type CowStrategy = z.infer<typeof CowStrategySchema>;

export const NodeCapabilitiesSchema = z.object({
  acpProviders: z.array(z.string()).default([]),
  herdrCore: z.boolean().default(false),
  agentBrowser: z.boolean().default(false),
  osSandbox: OsSandboxKindSchema.default("none"),
  cow: CowStrategySchema.default("none"),
});
export type NodeCapabilities = z.infer<typeof NodeCapabilitiesSchema>;

export const ProviderCapabilitiesSchema = z.object({
  supportsSteer: z.boolean(),
  supportsEffort: z.boolean(),
  supportsNativeResume: z.boolean(),
  supportsToolInterception: z.boolean(),
  supportsNativeRollback: z.boolean(),
  supportsMcpOverAcp: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const EffortLevelSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "awaiting_approval",
  "checkpointing",
  "paused",
  "interrupted_unknown",
  "closed",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const OutboxLaneSchema = z.enum(["control", "turn", "checkpoint", "channel"]);
export type OutboxLane = z.infer<typeof OutboxLaneSchema>;

export const JobStateSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "checkpointing",
  "succeeded",
  "failed",
  "cancelled",
  "stalled",
  "interrupted_unknown",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const ArtifactRefSchema = z.object({
  artifactId: z.string().min(1),
  mime: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  filename: z.string().optional(),
  downloadUrl: z.string().url().optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const SessionSourceSchema = z.string().min(1).max(32);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const ProjectRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  nodeId: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1).default("main"),
  defaultBotId: z.string().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const ProjectCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  nodeId: z.string().trim().min(1),
  repoPath: z.string().trim().min(1),
  defaultBranch: z.string().trim().min(1).max(120).default("main"),
  defaultBotId: z.string().trim().min(1).nullable().optional(),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;

export const ProjectUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  defaultBranch: z.string().trim().min(1).max(120).optional(),
  defaultBotId: z.string().trim().min(1).nullable().optional(),
});
export type ProjectUpdateInput = z.infer<typeof ProjectUpdateInputSchema>;

export const SessionContextModeSchema = z.enum(["standard", "minimal"]);
export type SessionContextMode = z.infer<typeof SessionContextModeSchema>;

export const ProjectSessionCreateInputSchema = z.object({
  mode: z.enum(["main_checkout", "new_worktree", "existing_worktree"]).default("new_worktree"),
  botId: z.string().trim().min(1).optional(),
  branch: z.string().trim().min(1).max(120).optional(),
  baseRef: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  source: SessionSourceSchema.optional(),
  worktreePath: z.string().trim().min(1).optional(),
  workstreamId: z.string().trim().min(1).optional(),
  stageTag: z.string().trim().min(1).max(64).optional(),
  contextMode: SessionContextModeSchema.default("standard"),
});
export type ProjectSessionCreateInput = z.infer<typeof ProjectSessionCreateInputSchema>;

export const SessionUpdateInputSchema = z.object({
  title: z.string().max(200).nullable().optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  workstreamId: z.string().trim().min(1).nullable().optional(),
  stageTag: z.string().max(64).nullable().optional(),
  contextMode: SessionContextModeSchema.optional(),
});
export type SessionUpdateInput = z.infer<typeof SessionUpdateInputSchema>;

export const WorktreeStatusFileSchema = z.object({
  path: z.string().min(1),
  origPath: z.string().min(1).optional(),
  stagedStatus: z.string(),
  unstagedStatus: z.string(),
  untracked: z.boolean(),
});
export type WorktreeStatusFile = z.infer<typeof WorktreeStatusFileSchema>;

export const WorktreeStatusSchema = z.object({
  worktreePath: z.string().min(1),
  branch: z.string(),
  exists: z.boolean().optional(),
  headOid: z.string().optional(),
  upstream: z.string().optional(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  aheadOfBase: z.number().int().nonnegative().optional(),
  mergedIntoBase: z.boolean().optional(),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  clean: z.boolean(),
  files: z.array(WorktreeStatusFileSchema),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

export const WorktreeLiveDiffModeSchema = z.enum(["working_tree", "staged", "vs_base"]);
export type WorktreeLiveDiffMode = z.infer<typeof WorktreeLiveDiffModeSchema>;

export const WorktreeLiveDiffResultSchema = z.object({
  diff: z.string(),
  mode: WorktreeLiveDiffModeSchema,
  baseRef: z.string().optional(),
  mergeBaseOid: z.string().min(7).optional(),
  truncated: z.boolean().optional(),
});
export type WorktreeLiveDiffResult = z.infer<typeof WorktreeLiveDiffResultSchema>;

export const RepoFileEntrySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  kind: z.enum(["dir", "file"]),
  size: z.number().int().nonnegative().optional(),
});
export type RepoFileEntry = z.infer<typeof RepoFileEntrySchema>;

export const RepoListFilesResultSchema = z.object({
  relPath: z.string(),
  entries: z.array(RepoFileEntrySchema),
  truncated: z.boolean(),
});
export type RepoListFilesResult = z.infer<typeof RepoListFilesResultSchema>;

export const RepoReadFileResultSchema = z.object({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  binary: z.boolean(),
  truncated: z.boolean(),
  content: z.string(),
});
export type RepoReadFileResult = z.infer<typeof RepoReadFileResultSchema>;

export const PlanEntryStatusSchema = z.enum(["pending", "in_progress", "completed"]);
export type PlanEntryStatus = z.infer<typeof PlanEntryStatusSchema>;

export const PlanEntryPrioritySchema = z.enum(["high", "medium", "low"]);
export type PlanEntryPriority = z.infer<typeof PlanEntryPrioritySchema>;

export const PlanEntrySchema = z.object({
  content: z.string().min(1),
  status: PlanEntryStatusSchema,
  priority: PlanEntryPrioritySchema.default("medium"),
  activeForm: z.string().optional(),
});
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const SessionPlanSourceSchema = z.enum(["acp", "tool"]);
export type SessionPlanSource = z.infer<typeof SessionPlanSourceSchema>;

export const SessionPlanSnapshotSchema = z.object({
  planId: z.string().optional(),
  entries: z.array(PlanEntrySchema).max(64),
  markdown: z.string().max(16_384).optional(),
  source: SessionPlanSourceSchema.default("acp"),
  turnIndex: z.number().int().nonnegative(),
  updatedAt: z.number().int().positive(),
});
export type SessionPlanSnapshot = z.infer<typeof SessionPlanSnapshotSchema>;

export const NodeStatusSchema = z.enum(["online", "offline", "draining"]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const NodeRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  platform: PlatformSchema,
  arch: ArchSchema,
  publicKey: z.string(),
  status: NodeStatusSchema,
  capabilities: NodeCapabilitiesSchema,
  allowedRoots: z.array(z.string()).default([]),
  lastHeartbeat: z.number().int().nonnegative(),
  cpuLoadPct: z.number().min(0).max(100).nullable().optional(),
  memoryUsedMb: z.number().nonnegative().nullable().optional(),
  agentVersion: z.string().nullable().optional(),
});
export type NodeRecordDto = z.infer<typeof NodeRecordSchema>;

export const SessionRecordSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  parentSessionId: z.string().nullable(),
  rootSessionId: z.string().min(1),
  delegationDepth: z.number().int().nonnegative(),
  entityKey: z.string().nullable(),
  title: z.string().nullable(),
  source: z.string().nullable(),
  projectId: z.string().nullable(),
  workstreamId: z.string().nullable(),
  stageTag: z.string().nullable(),
  contextMode: SessionContextModeSchema,
  worktreeId: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema,
  contextWindowTokens: z.number().int().positive(),
  lastTurnInputTokens: z.number().int().nonnegative(),
  lastTurnContextTokens: z.number().int().nonnegative().nullable().optional(),
  nativeSessionRef: z.string().nullable(),
  generation: z.number().int().positive(),
  status: SessionStatusSchema,
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalCachedTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  continuityBrief: z.string().nullable(),
  rolledOverTo: z.string().nullable().optional(),
  latestPlan: SessionPlanSnapshotSchema.nullable().optional(),
  archived: z.boolean(),
  pinned: z.boolean(),
  firstUserPreview: z.string().nullable(),
  lastMessagePreview: z.string().nullable(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export const SessionSummarySchema = SessionRecordSchema;
export type SessionSummaryDto = z.infer<typeof SessionSummarySchema>;

export const GitRepoCandidateSchema = z.object({
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1),
});
export type GitRepoCandidate = z.infer<typeof GitRepoCandidateSchema>;

export const ProviderModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  contextWindowTokens: z.number().int().positive().optional(),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;

export const ProviderCatalogEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  defaultModel: z.string().min(1),
  models: z.array(ProviderModelOptionSchema),
  availableOnNodes: z.array(z.string()).default([]),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;
