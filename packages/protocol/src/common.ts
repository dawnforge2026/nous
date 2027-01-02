import { z } from "zod";
import { DesktopCuaCapabilitiesSchema } from "./desktop-cua.js";
import { McpToolGroupSchema } from "./knowledge.js";
import { MobileCuaCapabilitiesSchema } from "./mobile-cua.js";
import { SessionPermissionModeSchema } from "./policy.js";

export const PlatformSchema = z.enum(["linux", "darwin", "win32"]);
export type Platform = z.infer<typeof PlatformSchema>;

/**
 * Four-quadrant token accounting plus billing-equivalent weighted cost units:
 * `weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0)`.
 */
export const TokenQuadrantSchema = z.object({
  grossInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  uncachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  weightedCostUnits: z.number().int().nonnegative(),
});
export type TokenQuadrant = z.infer<typeof TokenQuadrantSchema>;

export function computeTokenQuadrant(input: {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}): TokenQuadrant {
  const rawIn = Math.max(0, Math.trunc(Number.isFinite(input.inputTokens) ? input.inputTokens : 0));
  const cachedInput = Math.max(
    0,
    Math.trunc(Number.isFinite(input.cachedTokens) ? input.cachedTokens : 0),
  );
  const output = Math.max(
    0,
    Math.trunc(Number.isFinite(input.outputTokens) ? input.outputTokens : 0),
  );
  // Preserve pre-v0.5.4 compatibility where cached > input meant input stored uncached tokens
  const grossInput = cachedInput > rawIn ? rawIn + cachedInput : rawIn;
  const uncachedInput = Math.max(0, grossInput - cachedInput);
  const weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0);
  return {
    grossInput,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits,
  };
}

export const ArchSchema = z.enum(["x64", "arm64"]);
export type Arch = z.infer<typeof ArchSchema>;

export const OsSandboxKindSchema = z.enum(["seatbelt", "bwrap", "windows-alpha", "none"]);
export type OsSandboxKind = z.infer<typeof OsSandboxKindSchema>;

export const CowStrategySchema = z.enum(["apfs", "reflink", "none"]);
export type CowStrategy = z.infer<typeof CowStrategySchema>;

export const EffortLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

/**
 * Clamps a canonical `EffortLevel` against a known non-empty list of allowed efforts.
 * When `allowedEfforts` is empty (e.g. non-effort model or no live data), returns `effort` unchanged.
 */
export function reconcileEffortAgainstChoices(
  effort: EffortLevel,
  allowedEfforts: readonly EffortLevel[],
): EffortLevel {
  if (!Array.isArray(allowedEfforts) || allowedEfforts.length === 0) {
    return effort;
  }
  if (allowedEfforts.includes(effort)) {
    return effort;
  }
  if (effort === "max") {
    if (allowedEfforts.includes("xhigh")) return "xhigh";
    if (allowedEfforts.includes("high")) return "high";
  }
  if (effort === "xhigh") {
    if (allowedEfforts.includes("high")) return "high";
    if (allowedEfforts.includes("max")) return "max";
  }
  if (effort === "off" || effort === "minimal") {
    if (allowedEfforts.includes("low")) return "low";
    if (allowedEfforts.includes("medium")) return "medium";
  }
  if (effort === "high") {
    if (allowedEfforts.includes("medium")) return "medium";
    if (allowedEfforts.includes("xhigh")) return "xhigh";
    if (allowedEfforts.includes("low")) return "low";
  }
  if (effort === "low") {
    if (allowedEfforts.includes("medium")) return "medium";
    if (allowedEfforts.includes("minimal")) return "minimal";
    if (allowedEfforts.includes("off")) return "off";
  }
  return allowedEfforts.includes("medium") ? "medium" : allowedEfforts[0]!;
}

export const ProviderModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  contextWindowTokens: z.number().int().positive().optional(),
  supportedEfforts: z.array(EffortLevelSchema).optional(),
  supportsEffort: z.boolean().optional(),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;

export const AcpWarmPoolDiagnosticsSchema = z.object({
  enabled: z.boolean(),
  hits: z.number().int().nonnegative(),
  misses: z.number().int().nonnegative(),
  idleSlots: z.number().int().nonnegative(),
  inFlightPrewarms: z.number().int().nonnegative().optional(),
  prewarmSuccesses: z.number().int().nonnegative().optional(),
  prewarmFailures: z.number().int().nonnegative().optional(),
});
export type AcpWarmPoolDiagnostics = z.infer<typeof AcpWarmPoolDiagnosticsSchema>;

export const NodeCapabilitiesSchema = z.object({
  acpProviders: z.array(z.string()).default([]),
  /** Optional sanitized model metadata discovered per provider (id/label/contextWindowTokens only — zero secrets/URLs). */
  providerModels: z.record(z.string(), z.array(ProviderModelOptionSchema)).optional(),
  /** Optional lightweight Warm ACP Process Pool health/diagnostics counters (zero env/secrets). */
  acpWarmPool: AcpWarmPoolDiagnosticsSchema.optional(),
  herdrCore: z.boolean().default(false),
  agentBrowser: z.boolean().default(false),
  chromiumAvailable: z.boolean().optional(),
  agentBrowserVersion: z.string().optional(),
  /** True when the host node has an active graphical desktop session capable of headed browser windows. */
  hasGraphicalDesktop: z.boolean().optional(),
  desktopCua: DesktopCuaCapabilitiesSchema.optional(),
  mobileCua: MobileCuaCapabilitiesSchema.optional(),
  /** True when this NodeAgent supports `node.provider_quota` RPC and safe background prewarm on connect. */
  providerQuota: z.boolean().optional(),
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
  supportsNativeFork: z.boolean().optional(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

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

export const SessionDerivedStateSchema = z.enum([
  "running",
  "needs_you",
  "waiting_wakeup",
  "waiting_delegation",
  "idle",
  "error",
  "closed",
]);
export type SessionDerivedState = z.infer<typeof SessionDerivedStateSchema>;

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
  worktreePoolRoot: z.string().min(1).nullable().optional(),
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
  worktreePoolRoot: z.string().trim().min(1).nullable().optional(),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;

export const ProjectUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  defaultBranch: z.string().trim().min(1).max(120).optional(),
  defaultBotId: z.string().trim().min(1).nullable().optional(),
  worktreePoolRoot: z.string().trim().min(1).nullable().optional(),
});
export type ProjectUpdateInput = z.infer<typeof ProjectUpdateInputSchema>;

export const SessionContextModeSchema = z.enum(["standard", "minimal"]);
export type SessionContextMode = z.infer<typeof SessionContextModeSchema>;

export const ParentWakeupModeSchema = z.enum(["delegated_only", "always", "muted"]);
export type ParentWakeupMode = z.infer<typeof ParentWakeupModeSchema>;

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
  parentWakeupMode: ParentWakeupModeSchema.optional(),
  cancelPendingWakeups: z.boolean().optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  worktreeId: z.string().trim().min(1).nullable().optional(),
  worktreePath: z.string().trim().min(1).nullable().optional(),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  repoPath: z.string().trim().min(1).nullable().optional(),
  baseRef: z.string().trim().min(1).max(200).nullable().optional(),
  canRun: z.boolean().optional(),
  closed: z.boolean().optional(),
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
  tags: z.array(z.string().max(64)).max(64).optional(),
});
export type SessionUpdateInput = z.infer<typeof SessionUpdateInputSchema>;

export const SessionArchivePreviewSchema = z.object({
  sessionId: z.string().min(1),
  chainSessionIds: z.array(z.string().min(1)),
  running: z.boolean(),
  pendingWakeupsCount: z.number().int().nonnegative(),
  pendingDecisionsCount: z.number().int().nonnegative(),
  pendingApprovalsCount: z.number().int().nonnegative(),
  pendingTakeoversCount: z.number().int().nonnegative(),
  activeDelegationsCount: z.number().int().nonnegative(),
  hasRisks: z.boolean(),
});
export type SessionArchivePreview = z.infer<typeof SessionArchivePreviewSchema>;

export const SessionWorktreeRecordSchema = z.object({
  sessionId: z.string().min(1),
  nodeId: z.string().min(1),
  repoPath: z.string().min(1),
  worktreePath: z.string().min(1),
  projectId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  branchName: z.string().nullable(),
  baseRef: z.string().nullable(),
  isPrimary: z.boolean(),
  source: z.string().min(1),
  firstSeenAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive(),
});
export type SessionWorktreeRecord = z.infer<typeof SessionWorktreeRecordSchema>;

export const SessionWorkspaceOriginSchema = z.enum(["session", "child", "workstream"]);
export type SessionWorkspaceOrigin = z.infer<typeof SessionWorkspaceOriginSchema>;

export const SessionWorkspaceLiveGitSchema = z.object({
  exists: z.boolean(),
  currentBranch: z.string().nullable(),
  headOid: z.string().nullable().optional(),
  upstream: z.string().nullable().optional(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  aheadOfBase: z.number().int().nonnegative().nullable().optional(),
  behindOfBase: z.number().int().nonnegative().nullable().optional(),
  mergedIntoBase: z.boolean().nullable().optional(),
  baseRef: z.string().nullable(),
  defaultBaseRef: z.string().nullable().optional(),
  dirtyCount: z.number().int().nonnegative(),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  clean: z.boolean(),
  availableBaseRefs: z.array(z.string()),
});
export type SessionWorkspaceLiveGit = z.infer<typeof SessionWorkspaceLiveGitSchema>;

export const SessionWorkspaceEntrySchema = z.object({
  sessionId: z.string().min(1),
  sessionTitle: z.string().nullable().optional(),
  botId: z.string().nullable().optional(),
  botName: z.string().nullable().optional(),
  origin: SessionWorkspaceOriginSchema,
  nodeId: z.string().min(1),
  nodeName: z.string().nullable().optional(),
  nodeOnline: z.boolean().optional(),
  repoPath: z.string().min(1),
  repoName: z.string().min(1),
  worktreePath: z.string().min(1),
  projectId: z.string().nullable(),
  projectName: z.string().nullable().optional(),
  worktreeId: z.string().nullable(),
  branchName: z.string().nullable(),
  baseRef: z.string().nullable(),
  defaultBaseRef: z.string().nullable().optional(),
  isPrimary: z.boolean(),
  source: z.string().min(1),
  firstSeenAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive(),
  currentBranch: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  aheadOfBase: z.number().int().nonnegative().nullable().optional(),
  behindOfBase: z.number().int().nonnegative().nullable().optional(),
  dirtyCount: z.number().int().nonnegative(),
  availableBaseRefs: z.array(z.string()),
  liveGit: SessionWorkspaceLiveGitSchema.nullable().optional(),
});
export type SessionWorkspaceEntry = z.infer<typeof SessionWorkspaceEntrySchema>;

export const SessionWorkspacesResponseSchema = z.object({
  sessionId: z.string().min(1),
  primaryWorktreePath: z.string().nullable(),
  workspaces: z.array(SessionWorkspaceEntrySchema),
  generatedAt: z.number().int().positive(),
});
export type SessionWorkspacesResponse = z.infer<typeof SessionWorkspacesResponseSchema>;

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
  behindOfBase: z.number().int().nonnegative().optional(),
  mergedIntoBase: z.boolean().optional(),
  defaultBaseRef: z.string().min(1).optional(),
  baseRefValid: z.boolean().optional(),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  clean: z.boolean(),
  files: z.array(WorktreeStatusFileSchema),
  availableBaseRefs: z.array(z.string()).optional(),
  repoPath: z.string().min(1).optional(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

export const WorktreeDiffStatsSchema = z.object({
  filesChanged: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type WorktreeDiffStats = z.infer<typeof WorktreeDiffStatsSchema>;

export const WorktreeDiffResultSchema = z.object({
  diff: z.string(),
  truncated: z.boolean().optional(),
  stats: WorktreeDiffStatsSchema.optional(),
});
export type WorktreeDiffResult = z.infer<typeof WorktreeDiffResultSchema>;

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

export const WorktreeCommitEntrySchema = z.object({
  sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
  shortSha: z.string().min(4).max(16),
  subject: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type WorktreeCommitEntry = z.infer<typeof WorktreeCommitEntrySchema>;

export const WorktreeCommitLogResultSchema = z.object({
  commits: z.array(WorktreeCommitEntrySchema),
  baseRef: z.string().optional(),
  totalAhead: z.number().int().nonnegative(),
});
export type WorktreeCommitLogResult = z.infer<typeof WorktreeCommitLogResultSchema>;

export const WorktreeCommitDiffResultSchema = z.object({
  commitSha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
  subject: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  diff: z.string(),
  truncated: z.boolean(),
  byteSize: z.number().int().nonnegative(),
});
export type WorktreeCommitDiffResult = z.infer<typeof WorktreeCommitDiffResultSchema>;

export const WorktreeStageActionSchema = z.enum(["stage", "unstage"]);
export type WorktreeStageAction = z.infer<typeof WorktreeStageActionSchema>;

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
  content: z.string().min(1).max(512),
  status: PlanEntryStatusSchema,
  priority: PlanEntryPrioritySchema.default("medium"),
  activeForm: z.string().max(256).optional(),
});
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const SessionPlanSourceSchema = z.enum(["acp", "tool", "system"]);
export type SessionPlanSource = z.infer<typeof SessionPlanSourceSchema>;

export const SessionPlanSnapshotSchema = z.object({
  planId: z.string().max(128).optional(),
  entries: z.array(PlanEntrySchema).max(64),
  markdown: z.string().max(16_384).optional(),
  source: SessionPlanSourceSchema.default("acp"),
  turnIndex: z.number().int().nonnegative(),
  updatedAt: z.number().int().positive(),
  priorCompletedCount: z.number().int().nonnegative().optional(),
  priorCompletedSummaries: z.array(z.string().max(256)).max(64).optional(),
});
export type SessionPlanSnapshot = z.infer<typeof SessionPlanSnapshotSchema>;

export const DEFAULT_STALE_PLAN_TURN_GAP = 2;

export interface SessionPlanStaleCheckInput {
  entries?: readonly { status: string }[] | null;
  turnIndex?: number | null;
}

/**
 * Determines whether a session's micro-plan is stale/abandoned:
 * returns `true` iff at least one entry is non-completed AND
 * `sessionTurnCount - plan.turnIndex >= staleTurnGap` (default 2).
 */
export function isSessionPlanStale(
  plan: SessionPlanStaleCheckInput | null | undefined,
  sessionTurnCount: number | null | undefined,
  staleTurnGap = DEFAULT_STALE_PLAN_TURN_GAP,
): boolean {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length === 0) {
    return false;
  }
  if (
    typeof sessionTurnCount !== "number" ||
    !Number.isFinite(sessionTurnCount) ||
    typeof plan.turnIndex !== "number" ||
    !Number.isFinite(plan.turnIndex)
  ) {
    return false;
  }
  const hasUnfinished = plan.entries.some((entry) => entry.status !== "completed");
  if (!hasUnfinished) {
    return false;
  }
  const gap =
    typeof staleTurnGap === "number" && Number.isFinite(staleTurnGap)
      ? Math.max(1, Math.trunc(staleTurnGap))
      : DEFAULT_STALE_PLAN_TURN_GAP;
  return sessionTurnCount - plan.turnIndex >= gap;
}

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
  readOnlyRoots: z.array(z.string()).optional(),
  lastHeartbeat: z.number().int().nonnegative(),
  cpuLoadPct: z.number().min(0).max(100).nullable().optional(),
  memoryUsedMb: z.number().nonnegative().nullable().optional(),
  memoryTotalMb: z.number().nonnegative().nullable().optional(),
  agentVersion: z.string().nullable().optional(),
  offlineDismissedAt: z.number().int().positive().nullable().optional(),
});
export type NodeRecordDto = z.infer<typeof NodeRecordSchema>;

export const SessionEdgeKindSchema = z.enum(["root", "delegation", "rollover", "fork", "sidechat"]);
export type SessionEdgeKind = z.infer<typeof SessionEdgeKindSchema>;

export const ToolCategorySchema = z.enum([
  "shell",
  "file_read",
  "file_edit",
  "mcp",
  "delegate",
  "subagent",
  "browser",
  "computer",
  "mobile",
  "other",
]);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const ObservatoryLatencyCategorySchema = z.enum([
  "shell",
  "file_read",
  "file_edit",
  "mcp",
  "delegate",
  "subagent",
  "browser",
  "computer",
  "mobile",
  "approval_wait",
  "other",
]);
export type ObservatoryLatencyCategory = z.infer<typeof ObservatoryLatencyCategorySchema>;

export const ObservatoryRangeSchema = z.enum(["today", "24h", "7d", "30d", "all"]);
export type ObservatoryRange = z.infer<typeof ObservatoryRangeSchema>;

export interface ParsedSubagentCallId {
  subagentId: string;
  innerCallId: string;
}

const SUBAGENT_UUID_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const SUBAGENT_HEX32_CALL_ID_RE = /^([0-9a-f]{32}):(.+)$/i;
const SUBAGENT_NAMED_CALL_ID_RE =
  /^((?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64}):(.+)$/i;

/**
 * Parses provider-native subagent prefixed tool call IDs such as
 * `<subagentConversationUuid>:<innerCallId>` or `subagent_<id>:<innerCallId>`.
 * Returns `null` for ordinary parent tool call IDs.
 */
export function parseSubagentCallId(callId: string | null | undefined): ParsedSubagentCallId | null {
  if (typeof callId !== "string") return null;
  const trimmed = callId.trim();
  if (!trimmed || !trimmed.includes(":")) return null;
  const m =
    SUBAGENT_UUID_CALL_ID_RE.exec(trimmed) ??
    SUBAGENT_HEX32_CALL_ID_RE.exec(trimmed) ??
    SUBAGENT_NAMED_CALL_ID_RE.exec(trimmed);
  if (!m) return null;
  const subagentId = m[1]!.trim();
  const innerCallId = m[2]!.trim();
  if (!subagentId || !innerCallId) return null;
  return { subagentId, innerCallId };
}

/**
 * Returns true ONLY for genuine cross-bot delegation tools (never for scheduling/wakeup,
 * session status/send, or native provider subagent spawn tools).
 */
export function isGenuineDelegationToolName(
  name?: string | null,
  title?: string | null,
): boolean {
  const candidates = [name, title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.replace(/\s+/g, " ").trim());
  for (const c of candidates) {
    if (
      /(?:^|[:/__])(?:nous_bot_delegate(?:_batch)?|nous_federation_delegate|bot_delegate|delegate_task|delegate_to_bot|delegate)$/i.test(
        c,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detects provider-native subagent spawn/orchestration tools (`invoke_subagent`, `spawn_subagent`,
 * `swarm`, Claude `Agent` / `Task`). Distinguishes them from cross-bot `nous_bot_delegate`.
 */
export function isNativeSubagentSpawnTool(
  name?: string | null,
  title?: string | null,
  rawInput?: unknown,
): boolean {
  const candidates = [name, title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.replace(/\s+/g, " ").trim());
  if (candidates.length === 0) return false;
  const inputObj =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : null;

  for (const c of candidates) {
    if (/(?:^|[:/__])(?:invoke_subagent|spawn_subagent|launch_subagent|subagent)$/i.test(c)) {
      return true;
    }
    if (/(?:^|[:/__])swarm$/i.test(c)) {
      const action = typeof inputObj?.action === "string" ? inputObj.action.trim().toLowerCase() : "";
      if (!action || action === "add" || action === "spawn") {
        return true;
      }
      return false;
    }
    if (/^(?:Agent|Task)$/.test(c) || /(?:^|[:/__])(?:claude_agent|agent_task)$/i.test(c)) {
      return true;
    }
    if (/^(?:agent|task)$/i.test(c) && inputObj) {
      if (
        typeof inputObj.subagent_type === "string" ||
        typeof inputObj.TypeName === "string" ||
        typeof inputObj.Role === "string" ||
        typeof inputObj.role === "string" ||
        typeof inputObj.prompt === "string" ||
        typeof inputObj.Prompt === "string"
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes verbose provider-formatted tool titles (e.g. AGY's `"File ../../../Foo.swift"`,
 * `"Edit src/bar.ts"`, `"Run bash ls -la"`) into concise canonical tool identifiers for
 * subagent error-group clustering across ACP, CoreEngine, Web, and iOS.
 */
export function normalizeSubagentErrorToolName(toolName: string | undefined): string | undefined {
  if (!toolName) return undefined;
  const trimmed = toolName.trim();
  if (!trimmed) return undefined;
  const hasNewline = /[\r\n]/.test(trimmed);
  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  const lower = singleLine.toLowerCase();

  if (
    /^(?:file|read)\s+\S+/i.test(singleLine) ||
    /^(?:read_file|view_file|view_file_outline|view_code_item|file_read|readfile)$/i.test(singleLine)
  ) {
    return "read_file";
  }

  if (
    /^(?:edit|write)\s+\S+/i.test(singleLine) ||
    /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|apply_patch|editfile|writefile)$/i.test(
      singleLine,
    )
  ) {
    return "write_file";
  }

  if (
    hasNewline ||
    /^run\s+(?:command|bash|shell)\b/i.test(singleLine) ||
    /^(?:run_command|run_shell_command|bash|shell|sh|zsh|exec|execute|terminal)$/i.test(singleLine) ||
    /^(?:cd|git|pnpm|npm|yarn|npx|python3?|node|cargo|ls|cat|rg|grep|find|curl|wget|mkdir|rm|cp|mv|sed|awk)\s+/i.test(
      singleLine,
    ) ||
    /(?:&&|\|\||;\s*\w|\|\s*\w)/.test(singleLine) ||
    (/^run\s+\S+\s+\S+/i.test(singleLine) && !lower.startsWith("run invoke_subagent") && !lower.startsWith("run manage_subagents"))
  ) {
    return "run_command";
  }

  return singleLine.slice(0, 64);
}

/**
 * Pure, zero-dependency generic protocol classifier mapping raw tool identifiers or command previews
 * into normalized protocol categories (`shell | file_read | file_edit | mcp | delegate | subagent | browser | computer | other`).
 * Strictly business-agnostic — never embeds application or domain-specific tool names.
 */
export function classifyToolCategory(toolName: string, rawInput?: unknown): ToolCategory {
  const trimmed = toolName.trim();
  if (!trimmed) return "other";

  const hasNewline = /[\r\n]/.test(trimmed);
  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  const lower = singleLine.toLowerCase();

  // 1. Cross-bot delegation tools (check before generic MCP so hub delegate tools map here;
  //    never match provider-native subagent tools here!)
  if (
    /(?:^|[:/__])(?:nous_bot_delegate(?:_batch)?|nous_federation_delegate|bot_delegate|delegate_task|delegate_to_bot|delegate)$/i.test(
      singleLine,
    ) ||
    /^mcp__(?:[^_]|_(?!_))+__(?:.*delegate.*)$/i.test(singleLine) ||
    /^mcp:(?:[^:]+):(?:.*delegate.*)$/i.test(singleLine)
  ) {
    return "delegate";
  }

  // 1b. Provider-native subagent orchestration tools (MUST check before `^run\s+` shell prefix
  //     so `Run manage_subagents` / `Run invoke_subagent` never misclassify as `shell` or `delegate`!)
  if (
    /^(?:run\s+)?(?:(?:[^\s:/]+[:/])*)?(?:invoke_subagent|spawn_subagent|launch_subagent|manage_subagents|define_subagent|subagent|swarm)(?:\s*\(.*\)|\s*[:：].*)?$/i.test(
      singleLine,
    ) ||
    /^mcp__(?:[^_]|_(?!_))+__(?:.*subagent.*)$/i.test(singleLine) ||
    /^mcp:(?:[^:]+):(?:.*subagent.*)$/i.test(singleLine) ||
    /^(?:run\s+)?(?:Agent|Task)$/.test(singleLine) ||
    /(?:^|[:/__])(?:claude_agent|agent_task)$/i.test(singleLine) ||
    (/^(?:run\s+)?(?:agent|task)$/i.test(singleLine) &&
      rawInput !== undefined &&
      isNativeSubagentSpawnTool(singleLine.replace(/^run\s+/i, ""), undefined, rawInput))
  ) {
    return "subagent";
  }

  // 2. Browser automation tools (check before generic MCP so hub browser tools map here)
  if (
    /(?:^|[:/__])(?:nous_browser_[a-z0-9_]+|browser_[a-z0-9_]+|agent_browser[a-z0-9_]*|playwright[a-z0-9_]*|puppeteer[a-z0-9_]*|cdp_[a-z0-9_]+|open_browser_url|read_browser_page|capture_browser_screenshot)$/i.test(
      singleLine,
    ) ||
    /^mcp__(?:[^_]|_(?!_))+__(?:.*browser.*|.*playwright.*|.*puppeteer.*)$/i.test(singleLine) ||
    /^mcp:(?:[^:]+):(?:.*browser.*|.*playwright.*|.*puppeteer.*)$/i.test(singleLine)
  ) {
    return "browser";
  }

  // 3. Native desktop computer-use (CUA) tools (check before generic MCP so hub computer tools map here)
  if (
    /(?:^|[:/__])(?:nous_computer_[a-z0-9_]+|desktop_cua_[a-z0-9_]+)$/i.test(singleLine) ||
    /^computer\.(?:capabilities|apps|windows|preflight|snapshot|screenshot|action|script|flow_run|flow_compile)$/i.test(
      singleLine,
    ) ||
    /^mcp__(?:[^_]|_(?!_))+__(?:.*nous_computer_.*|.*desktop_cua.*)$/i.test(singleLine) ||
    /^mcp:(?:[^:]+):(?:.*nous_computer_.*|.*desktop_cua.*)$/i.test(singleLine)
  ) {
    return "computer";
  }

  // 3b. Mobile CUA tools (Android / iOS automation; check before generic MCP)
  if (
    /(?:^|[:/__])(?:nous_mobile_[a-z0-9_]+|mobile_cua_[a-z0-9_]+)$/i.test(singleLine) ||
    /^mobile\.(?:capabilities|devices|preflight|snapshot|screenshot|action|script|flow_run|flow_compile|stream_start|stream_ack|stream_stop)$/i.test(
      singleLine,
    ) ||
    /^mcp__(?:[^_]|_(?!_))+__(?:.*nous_mobile_.*|.*mobile_cua.*)$/i.test(singleLine) ||
    /^mcp:(?:[^:]+):(?:.*nous_mobile_.*|.*mobile_cua.*)$/i.test(singleLine)
  ) {
    return "mobile";
  }

  // 4. Generic MCP & Hub controlled tools (including Pi codemode sandbox)
  if (
    /^codemode$/i.test(singleLine) ||
    /^mcp__((?:[^_]|_(?!_))+)__(.+)$/i.test(singleLine) ||
    /^mcp:([^:]+):(.+)$/i.test(singleLine) ||
    /^nous_[a-z0-9_]+$/i.test(singleLine) ||
    /^(?:nous[-_]hub(?:[-_][a-z0-9]{4,24})?|mcp)[/:](.+)$/i.test(singleLine)
  ) {
    return "mcp";
  }

  // 4b. Plan / checklist update tools (e.g. `update_steps`, `Run update_steps`, `todo_write`, `update_plan`)
  // must NOT match the generic `run ` shell prefix or `update ` file-edit prefix.
  if (
    /^(?:run\s+)?(?:update_steps|todo_write|todowrite|update_plan|set_plan|write_todos)$/i.test(
      singleLine,
    )
  ) {
    return "other";
  }

  // 5. Shell / terminal execution & multi-line command scripts
  if (
    hasNewline ||
    /^(?:bash|sh|zsh|shell|execute|exec|terminal|run_command|run_shell_command|command|command_status|send_command_input|pty)$/i.test(
      singleLine,
    ) ||
    /^(?:terminal|shell|run|exec|execute|command)\s*[:：]\s*\S+/i.test(singleLine) ||
    /^(?:\/bin\/(?:ba|z)?sh|sh|bash|zsh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?|terminal|shell|run|exec|execute)\s+/i.test(
      singleLine,
    ) ||
    /^(?:cd|git|pnpm|npm|yarn|npx|ls|cat|rg|grep|find|curl|wget|python3?|node|cargo|mkdir|rm|cp|mv|echo|export|set|chmod|chown|tar|ssh|scp|docker|kubectl|sed|awk|head|tail|wc|env|make|cmake|go|rustc|pytest|vitest|jest)\s+/i.test(
      singleLine,
    ) ||
    /^git_[a-z0-9_]+$/i.test(singleLine) ||
    /(?:&&|\|\||\$\(|<<|;\s*\w|\|\s*\w)/.test(singleLine)
  ) {
    return "shell";
  }

  // 5. File mutation / editing tools
  if (
    /^(?:edit_file|write_file|write|edit|replace_file_content|multi_replace_file_content|apply_patch|patch|writefile|editfile|write_to_file|create_file|delete_file|remove_file|rename_file|move_file|notebook_edit|str_replace(?:_editor)?|insert_text_file)$/i.test(
      singleLine,
    ) ||
    /^(?:edit|write|update|create|modify|patch|delete|remove)(?:\s*[:：]|\s+)\S+/i.test(singleLine)
  ) {
    return "file_edit";
  }

  // 6. File inspection, search, glob, directory listing, and raw file paths
  if (
    /^(?:read_file|read|view_file|readfile|file_read|view_file_outline|view_code_item|grep_search|grep|find_by_name|glob|list_dir|search_files|ripgrep|find_files|tool_search|search|file|fs|filesystem)$/i.test(
      singleLine,
    ) ||
    /^(?:read|view|open|inspect|file|grep|glob|find|search|ripgrep|list_dir|list)(?:\s*[:：]|\s+)\S+/i.test(
      singleLine,
    ) ||
    /^(?:\/|\.{1,2}\/|[a-zA-Z]:\\)\S+/.test(singleLine) ||
    /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?$/.test(singleLine) ||
    lower.startsWith("read file") ||
    lower.startsWith("search")
  ) {
    return "file_read";
  }

  return "other";
}

export const SessionRecordSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  parentSessionId: z.string().nullable(),
  rootSessionId: z.string().min(1),
  edgeKind: SessionEdgeKindSchema.default("root"),
  logicalLaneId: z.string().min(1).nullable().optional(),
  delegationDepth: z.number().int().nonnegative(),
  entityKey: z.string().nullable(),
  title: z.string().nullable(),
  source: z.string().nullable(),
  projectId: z.string().nullable(),
  workstreamId: z.string().nullable(),
  stageTag: z.string().nullable(),
  contextMode: SessionContextModeSchema,
  parentWakeupMode: ParentWakeupModeSchema.default("delegated_only"),
  worktreeId: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema,
  contextWindowTokens: z.number().int().positive(),
  lastTurnInputTokens: z.number().int().nonnegative(),
  lastTurnContextTokens: z.number().int().nonnegative().nullable().optional(),
  peakContextTokens: z.number().int().nonnegative().default(0),
  nativeSessionRef: z.string().nullable(),
  generation: z.number().int().positive(),
  status: SessionStatusSchema,
  derivedState: SessionDerivedStateSchema.optional(),
  pendingWakeupsCount: z.number().int().nonnegative().optional(),
  nextWakeupAt: z.number().int().positive().nullable().optional(),
  activeDelegationsCount: z.number().int().nonnegative().optional(),
  activeDelegationTargets: z.array(z.string().min(1)).optional(),
  activeSidechatsCount: z.number().int().nonnegative().optional(),
  pendingAttentionCount: z.number().int().nonnegative().optional(),
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalCachedTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  continuityBrief: z.string().nullable(),
  rolledOverTo: z.string().nullable().optional(),
  forkedFromSessionId: z.string().nullable().optional(),
  forkedAtTurn: z.number().int().nonnegative().nullable().optional(),
  raceId: z.string().nullable().optional(),
  raceLaneId: z.string().nullable().optional(),
  latestPlan: SessionPlanSnapshotSchema.nullable().optional(),
  effectiveToolGroups: z.array(McpToolGroupSchema).nullable().optional(),
  currentModeId: z.string().nullable().optional(),
  extraConfigOptions: z.record(z.string(), z.string()).optional(),
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
  ownerLockedReadonly: z.boolean().optional(),
  archived: z.boolean(),
  pinned: z.boolean(),
  tags: z.array(z.string()).default([]),
  sidechatCanRun: z.boolean().optional(),
  sidechatClosed: z.boolean().optional(),
  firstUserPreview: z.string().nullable(),
  lastMessagePreview: z.string().nullable(),
  activeTurnStartedAt: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export const SessionSummarySchema = SessionRecordSchema;
export type SessionSummaryDto = z.infer<typeof SessionSummarySchema>;

export const RollbackSkipReasonSchema = z.enum([
  "no_worktree",
  "chat_only",
  "no_checkpoint_for_turn",
]);
export type RollbackSkipReason = z.infer<typeof RollbackSkipReasonSchema>;

export const RollbackSessionRequestSchema = z.object({
  targetTurnIndex: z.number().int().nonnegative(),
  refName: z.string().trim().min(1).optional(),
  worktreePath: z.string().trim().min(1).optional(),
  chatOnly: z.boolean().optional(),
  supportsNativeRollback: z.boolean().optional(),
});
export type RollbackSessionRequest = z.infer<typeof RollbackSessionRequestSchema>;

export const RollbackRestoreSummarySchema = z.object({
  skipped: z.boolean().optional(),
  reason: RollbackSkipReasonSchema.optional(),
  restoredFiles: z.number().int().nonnegative().optional(),
  removedExtraFiles: z.array(z.string()).optional(),
  prunedCheckpoints: z.number().int().nonnegative().optional(),
});
export type RollbackRestoreSummary = z.infer<typeof RollbackRestoreSummarySchema>;

export const RollbackSessionResponseSchema = z.object({
  ok: z.literal(true),
  restored: RollbackRestoreSummarySchema,
  rollback: SessionRecordSchema,
});
export type RollbackSessionResponse = z.infer<typeof RollbackSessionResponseSchema>;

export const GitRepoCandidateSchema = z.object({
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1),
});
export type GitRepoCandidate = z.infer<typeof GitRepoCandidateSchema>;

export const ProviderCatalogEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  defaultModel: z.string().min(1),
  models: z.array(ProviderModelOptionSchema),
  availableOnNodes: z.array(z.string()).default([]),
  availableEfforts: z.array(EffortLevelSchema).optional(),
  supportsEffort: z.boolean().optional(),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

export const BOT_SOFT_ROLLOVER_STEPS_MIN = 50;
export const BOT_SOFT_ROLLOVER_STEPS_MAX = 500;

export const BotSoftRolloverStepsSchema = z
  .number()
  .int()
  .min(BOT_SOFT_ROLLOVER_STEPS_MIN)
  .max(BOT_SOFT_ROLLOVER_STEPS_MAX);

export const BotRolloverConfigSchema = z.object({
  softRolloverSteps: BotSoftRolloverStepsSchema.optional(),
});
export type BotRolloverConfig = z.infer<typeof BotRolloverConfigSchema>;

/**
 * Extracts and validates optional `softRolloverSteps` (50..500) from a Bot's `config_json`
 * string or parsed config object. Returns `null` when unset or out of bounds.
 */
export function parseBotSoftRolloverSteps(rawConfig: unknown): number | null {
  let obj: unknown = rawConfig;
  if (typeof rawConfig === "string") {
    const trimmed = rawConfig.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rawSteps = (obj as Record<string, unknown>).softRolloverSteps;
  if (rawSteps === undefined || rawSteps === null) return null;
  const parsed = BotSoftRolloverStepsSchema.safeParse(rawSteps);
  return parsed.success ? parsed.data : null;
}
