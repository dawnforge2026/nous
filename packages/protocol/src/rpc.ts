import { z } from "zod";
import {
  AcpWarmPoolDiagnosticsSchema,
  ArchSchema,
  ArtifactRefSchema,
  EffortLevelSchema,
  NodeCapabilitiesSchema,
  PlatformSchema,
  WorktreeLiveDiffModeSchema,
  WorktreeStageActionSchema,
} from "./common.js";
import {
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserDownloadCleanupParamsSchema,
  BrowserDownloadReadChunkParamsSchema,
  BrowserEscalateModeParamsSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowRunParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserFocusWindowParamsSchema,
  BrowserInputEventSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListTabsParamsSchema,
  BrowserNavigateParamsSchema,
  BrowserPauseLeaseParamsSchema,
  BrowserResumeLeaseParamsSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamEventSchema,
  BrowserStreamStartParamsSchema,
  BrowserTabLeaseSchema,
  NodeCapabilitiesUpdateParamsSchema,
  NodeDoctorParamsSchema,
  NodeDoctorSyncParamsSchema,
} from "./browser.js";
import { CanonicalTurnEventSchema } from "./events.js";
import {
  DesktopCuaActionParamsSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaWindowsParamsSchema,
} from "./desktop-cua.js";
import {
  MobileCuaActionParamsSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaPreflightParamsSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaSnapshotParamsSchema,
  MobileCuaStreamAckParamsSchema,
  MobileCuaStreamStartParamsSchema,
  MobileCuaStreamStopParamsSchema,
} from "./mobile-cua.js";
import { McpServerConfigSchema } from "./knowledge.js";
import {
  AcpPermissionPolicySchema,
  ActiveApprovalGrantSchema,
  ApprovalRequestSchema,
  ApprovalResolutionSchema,
  ApprovalRulesConfigSchema,
  InvariantGuardRuleSchema,
  PermissionLevelSchema,
  resolveLegacyPermissionMode,
  SessionPermissionModeSchema,
  type SessionPermissionMode,
} from "./policy.js";
import {
  SessionForkRpcParamsSchema,
  WorktreeCloneCowParamsSchema,
  WorktreeCopyCheckpointsParamsSchema,
} from "./session-fork.js";
import { PtyStatusSnapshotParamsSchema } from "./terminal-attention.js";
import {
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  NodeProviderQuotaParamsSchema,
} from "./cli-quota.js";
import { ProviderNativeCapabilitiesSnapshotSchema } from "./native-capabilities.js";
import {
  WorktreePoolAcquireParamsSchema,
  WorktreePoolReleaseParamsSchema,
  WorktreePoolStatusParamsSchema,
  WorktreePoolWarmupParamsSchema,
} from "./workstream.js";

export const WirePrioritySchema = z.enum(["control", "normal", "stream"]);
export type WirePriority = z.infer<typeof WirePrioritySchema>;

export const ActiveRunReportSchema = z.object({
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  lastEventSeq: z.number().int().nonnegative(),
});
export type ActiveRunReport = z.infer<typeof ActiveRunReportSchema>;

export const SessionEventPushSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  event: CanonicalTurnEventSchema,
  worktreePath: z.string().min(1).optional(),
});
export type SessionEventPush = z.infer<typeof SessionEventPushSchema>;

export const NodeHandoverRoleSchema = z.enum(["primary", "draining"]);
export type NodeHandoverRole = z.infer<typeof NodeHandoverRoleSchema>;

export const NodeRegisterParamsSchema = z.object({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  platform: PlatformSchema,
  arch: ArchSchema,
  capabilities: NodeCapabilitiesSchema,
  allowedRoots: z.array(z.string()).default([]),
  readOnlyRoots: z.array(z.string()).default([]),
  /** Optional Node-level fine-grained approval rules synced to Hub for Soft L2 Hub-controlled tool evaluation. */
  approvalRules: ApprovalRulesConfigSchema.optional(),
  /** Reconnect reconciliation payload: Hub never blindly replays in-flight turns without checking this list. */
  activeRuns: z.array(ActiveRunReportSchema).default([]),
  /** Reconnect reconciliation payload: buffered durable `session.event` frames emitted while WS was offline, replayed before reconcile retires missing runs. */
  bufferedEvents: z.array(SessionEventPushSchema).default([]),
  /** Reconnect reconciliation payload: unresolved L2 approval requests still blocking active runs on this node. */
  pendingApprovals: z.array(ApprovalRequestSchema).default([]),
  /** Reconnect reconciliation payload: Hub reconciles live browser tab leases on node registration. */
  activeBrowserLeases: z.array(BrowserTabLeaseSchema).default([]),
  challengeSignature: z.string().min(1),
  /** Pairing/enrollment token required for unknown nodes enrolling against a non-loopback Hub. */
  enrollToken: z.string().min(1).optional(),
  /** Optional NodeAgent package version string (e.g. "0.7.2"). */
  agentVersion: z.string().min(1).max(64).optional(),
  /** Optional host total physical RAM in MiB reported on register (backward-compatible with older nodes). */
  memoryTotalMb: z.number().nonnegative().optional(),
  /** Indicates a newly spawned NodeAgent generation taking over as `primary` while preserving an existing draining connection with active runs. */
  handoverTakeover: z.boolean().default(false),
  /** Allows a draining old-generation NodeAgent to reconnect strictly in draining mode without displacing `primary`. */
  handoverRole: NodeHandoverRoleSchema.default("primary"),
});
export type NodeRegisterParams = z.infer<typeof NodeRegisterParamsSchema>;

export const NodeEnterDrainHandoverParamsSchema = z.object({
  reason: z.string().max(512).optional(),
  drainTimeoutMs: z.number().int().positive().max(86_400_000).optional(),
});
export type NodeEnterDrainHandoverParams = z.infer<typeof NodeEnterDrainHandoverParamsSchema>;

export const NodeEnterDrainHandoverResultSchema = z.object({
  ok: z.literal(true),
  draining: z.literal(true),
  activeRunCount: z.number().int().nonnegative(),
  activeRunIds: z.array(z.string().min(1)),
});
export type NodeEnterDrainHandoverResult = z.infer<typeof NodeEnterDrainHandoverResultSchema>;

export const NodeHandoverStatusSchema = z.object({
  nodeId: z.string().min(1),
  primaryConnected: z.boolean(),
  drainingConnections: z.number().int().nonnegative(),
  drainingActiveRunCount: z.number().int().nonnegative(),
  primaryActiveRunCount: z.number().int().nonnegative(),
});
export type NodeHandoverStatus = z.infer<typeof NodeHandoverStatusSchema>;

export const NodeHeartbeatParamsSchema = z.object({
  nodeId: z.string().min(1),
  timestamp: z.number().int().positive(),
  cpuLoadPct: z.number().min(0).max(100).optional(),
  memoryUsedMb: z.number().nonnegative().optional(),
  memoryTotalMb: z.number().nonnegative().optional(),
  agentVersion: z.string().min(1).max(64).optional(),
  acpWarmPool: AcpWarmPoolDiagnosticsSchema.optional(),
  activeRuns: z.array(ActiveRunReportSchema).default([]),
});
export type NodeHeartbeatParams = z.infer<typeof NodeHeartbeatParamsSchema>;

export const RunTurnParamsSchema = z.object({
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema.default("medium"),
  nativeSessionRef: z.string().optional(),
  cwd: z.string().min(1),
  /** Non-empty ONLY when this session is explicitly bound to a managed Git worktree. */
  worktreeId: z.string().min(1).optional(),
  /** Optional logical rollover lane ID (shared across Auto-Rollover segments for scoped `allow_session` grants). */
  logicalLaneId: z.string().min(1).optional(),
  /** Optional root session ID (shared across delegated task trees for scoped `allow_tree` grants). */
  rootSessionId: z.string().min(1).optional(),
  /** Optional workstream ID bound to this session. */
  workstreamId: z.string().min(1).optional(),
  /** Optional current Git branch name (used to classify bare `git push` safely when known). */
  currentBranch: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  /** Optional compact system context delta injected when resuming a warm native session (Turn 2+). */
  systemContextUpdate: z.string().optional(),
  /** Optional ephemeral per-turn context (e.g. live parent session snapshot for sidechats; never persisted). */
  ephemeralContext: z.string().optional(),
  userPrompt: z.string(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  permissionLevel: PermissionLevelSchema.default("L1"),
  /** Canonical harness-aligned session permission mode (`full_access` | `auto_edit` | `ask` | `read_only`). Derived from legacy `permissionLevel` + `acpPermissionPolicy` when omitted. */
  permissionMode: SessionPermissionModeSchema.optional(),
  /** Optional per-Bot/per-turn legacy ACP permission policy override (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  /** Optional Bot-level fine-grained approval rules merged with Node-level approval rules. */
  approvalRules: ApprovalRulesConfigSchema.optional(),
  /** Optional declarative L2 Invariant hard guardrails compiled from global + bot INVARIANTS.md. */
  invariantGuards: z.array(InvariantGuardRuleSchema).optional(),
  /** Active persisted Soft L2 approval grants synced from Hub SQLite for this session's lane/tree/bot. */
  activeApprovalGrants: z.array(ActiveApprovalGrantSchema).default([]),
  useSandbox: z.boolean().default(false),
  allowedDomains: z.array(z.string()).default([]),
  /** Optional extra read-only workspace directories mounted for ACP sandboxes (e.g. `agy acp --add-dir`). */
  additionalReadDirs: z.array(z.string().trim().min(1)).optional(),
  /** Optional persisted native ACP mode ID (e.g. `plan`, `default`, `accept-edits`). */
  modeId: z.string().min(1).optional(),
  /** Optional persisted provider-specific ACP config option overrides (e.g. `{ fast: "on" }`). */
  extraConfigOptions: z.record(z.string(), z.string()).optional(),
  mcpServers: z.array(McpServerConfigSchema).default([]),
});
export type RunTurnParams = z.infer<typeof RunTurnParamsSchema>;

/**
 * Resolves the effective `SessionPermissionMode` for a `RunTurnParams` / `SessionForkRpcParams` payload,
 * smoothly deriving it from legacy `permissionLevel` + `acpPermissionPolicy` when `permissionMode` is omitted.
 */
export function resolveRpcPermissionMode(params: {
  permissionMode?: SessionPermissionMode | null;
  permissionLevel?: "L0" | "L1" | "L2" | null;
  acpPermissionPolicy?: "auto_l1" | "strict_ask" | "bypass" | null;
}): SessionPermissionMode {
  return resolveLegacyPermissionMode({
    permissionMode: params.permissionMode,
    permissionLevel: params.permissionLevel,
    acpPermissionPolicy: params.acpPermissionPolicy,
  });
}

export const SessionNativeMetaPushSchema = z.object({
  nodeId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  nativeSessionRef: z.string().min(1).optional(),
  snapshot: ProviderNativeCapabilitiesSnapshotSchema,
});
export type SessionNativeMetaPush = z.infer<typeof SessionNativeMetaPushSchema>;

export const SessionSetModeParamsSchema = z.object({
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  nativeSessionRef: z.string().min(1),
  modeId: z.string().min(1),
  permissionLevel: PermissionLevelSchema.default("L1"),
  permissionMode: SessionPermissionModeSchema.optional(),
});
export type SessionSetModeParams = z.infer<typeof SessionSetModeParamsSchema>;

export const SessionSetModeResultSchema = z.object({
  applied: z.boolean(),
  warm: z.boolean(),
  currentModeId: z.string().nullable().optional(),
  snapshot: ProviderNativeCapabilitiesSnapshotSchema.optional(),
  reason: z.string().optional(),
});
export type SessionSetModeResult = z.infer<typeof SessionSetModeResultSchema>;

export const SessionSetConfigOptionParamsSchema = z.object({
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  nativeSessionRef: z.string().min(1),
  configId: z.string().min(1),
  value: z.string(),
  permissionLevel: PermissionLevelSchema.optional(),
  permissionMode: SessionPermissionModeSchema.optional(),
});
export type SessionSetConfigOptionParams = z.infer<typeof SessionSetConfigOptionParamsSchema>;

export const SessionSetConfigOptionResultSchema = z.object({
  applied: z.boolean(),
  warm: z.boolean(),
  configId: z.string(),
  value: z.string(),
  snapshot: ProviderNativeCapabilitiesSnapshotSchema.optional(),
  reason: z.string().optional(),
});
export type SessionSetConfigOptionResult = z.infer<typeof SessionSetConfigOptionResultSchema>;

export const SteerStrategySchema = z.enum(["auto", "interrupt", "followup"]);
export type SteerStrategy = z.infer<typeof SteerStrategySchema>;

export const SteerModeSchema = z.enum(["native_steer", "prompt_followup", "cancel_redirect"]);
export type SteerMode = z.infer<typeof SteerModeSchema>;

export const SessionSteerParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  steerId: z.string().min(1).optional(),
  text: z.string().min(1),
  artifacts: z.array(ArtifactRefSchema).optional(),
  strategy: SteerStrategySchema.default("auto"),
});
export type SessionSteerParams = z.infer<typeof SessionSteerParamsSchema>;

export const SessionSteerRequestSchema = z.object({
  text: z.string().optional(),
  artifacts: z.array(z.unknown()).optional(),
  strategy: SteerStrategySchema.optional(),
  steerId: z.string().trim().min(1).max(128).optional(),
});
export type SessionSteerRequest = z.infer<typeof SessionSteerRequestSchema>;

export const SessionCancelParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  newGeneration: z.number().int().positive(),
  reason: z.string().optional(),
});
export type SessionCancelParams = z.infer<typeof SessionCancelParamsSchema>;

export const HostExecParamsSchema = z.object({
  execId: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1),
  timeoutMs: z.number().int().positive().max(3_600_000).default(120_000),
  useSandbox: z.boolean().default(true),
});
export type HostExecParams = z.infer<typeof HostExecParamsSchema>;

export const WorktreeCreateParamsSchema = z.object({
  repoPath: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1).optional(),
  sparsePaths: z.array(z.string().min(1)).optional(),
  includePaths: z.array(z.string().min(1)).optional(),
});
export type WorktreeCreateParams = z.infer<typeof WorktreeCreateParamsSchema>;

export const WorktreeRemoveParamsSchema = z.object({
  repoPath: z.string().min(1),
  worktreePath: z.string().min(1),
  force: z.boolean().default(false),
});
export type WorktreeRemoveParams = z.infer<typeof WorktreeRemoveParamsSchema>;

export const WorktreeListParamsSchema = z.object({
  repoPath: z.string().min(1),
});
export type WorktreeListParams = z.infer<typeof WorktreeListParamsSchema>;

export const WorktreeCheckpointParamsSchema = z.object({
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  maxUntrackedFileBytes: z.number().int().positive().default(10 * 1024 * 1024),
});
export type WorktreeCheckpointParams = z.infer<typeof WorktreeCheckpointParamsSchema>;

export const BrowserStreamAckSchema = z.object({
  sessionId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  viewerId: z.string().min(1).optional(),
  seq: z.number().int().nonnegative(),
});
export type BrowserStreamAck = z.infer<typeof BrowserStreamAckSchema>;

export const BrowserStreamInputRpcSchema = z.object({
  profileId: z.string().min(1),
  viewerId: z.string().min(1).optional(),
  event: BrowserInputEventSchema,
});
export type BrowserStreamInputRpc = z.infer<typeof BrowserStreamInputRpcSchema>;

export const BrowserStreamEventRpcSchema = z.object({
  profileId: z.string().min(1),
  viewerId: z.string().min(1).optional(),
  event: BrowserStreamEventSchema,
});
export type BrowserStreamEventRpc = z.infer<typeof BrowserStreamEventRpcSchema>;

export const BrowserReleaseParamsSchema = z.object({
  leaseId: z.string().min(1),
});
export type BrowserReleaseParams = z.infer<typeof BrowserReleaseParamsSchema>;

export const BrowserStreamStopParamsSchema = z.object({
  profileId: z.string().min(1),
  viewerId: z.string().min(1).optional(),
});
export type BrowserStreamStopParams = z.infer<typeof BrowserStreamStopParamsSchema>;

export const WorktreeCheckpointsListParamsSchema = z.object({
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
});
export type WorktreeCheckpointsListParams = z.infer<typeof WorktreeCheckpointsListParamsSchema>;

export const WorktreeDiffParamsSchema = z.object({
  worktreePath: z.string().min(1),
  fromRef: z.string().min(1),
  toRef: z.string().min(1),
});
export type WorktreeDiffParams = z.infer<typeof WorktreeDiffParamsSchema>;

export const WorktreeRestoreParamsSchema = z.object({
  worktreePath: z.string().min(1),
  refName: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  pruneAfterTurn: z.number().int().nonnegative().optional(),
});
export type WorktreeRestoreParams = z.infer<typeof WorktreeRestoreParamsSchema>;

export const WorktreeStatusParamsSchema = z.object({
  worktreePath: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  baseRef: z.string().min(1).optional(),
  includeRefs: z.boolean().optional(),
  preferRemoteBase: z.boolean().optional(),
});
export type WorktreeStatusParams = z.infer<typeof WorktreeStatusParamsSchema>;

export const WorktreeLiveDiffParamsSchema = z.object({
  worktreePath: z.string().min(1),
  mode: WorktreeLiveDiffModeSchema.default("working_tree"),
  baseRef: z.string().min(1).optional(),
  preferRemoteBase: z.boolean().optional(),
});
export type WorktreeLiveDiffParams = z.infer<typeof WorktreeLiveDiffParamsSchema>;

export const WorktreeCommitLogParamsSchema = z.object({
  worktreePath: z.string().min(1),
  baseRef: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(30),
});
export type WorktreeCommitLogParams = z.infer<typeof WorktreeCommitLogParamsSchema>;

export const WorktreeCommitDiffParamsSchema = z.object({
  worktreePath: z.string().min(1),
  commitSha: z
    .string()
    .regex(/^[0-9a-fA-F]{7,40}$/, "commitSha must be a 7-40 character hexadecimal Git commit SHA"),
  maxDiffBytes: z.number().int().min(1024).max(16 * 1024 * 1024).optional(),
});
export type WorktreeCommitDiffParams = z.infer<typeof WorktreeCommitDiffParamsSchema>;

export const WorktreeStageParamsSchema = z.object({
  worktreePath: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1).max(200),
  action: WorktreeStageActionSchema,
});
export type WorktreeStageParams = z.infer<typeof WorktreeStageParamsSchema>;

export const WorktreeCommitParamsSchema = z
  .object({
    worktreePath: z.string().min(1),
    message: z.string().trim().min(1, "Commit message must not be empty").max(16_384),
    stageAll: z.boolean().optional(),
  })
  .strict();
export type WorktreeCommitParams = z.infer<typeof WorktreeCommitParamsSchema>;

export const WorktreeDiscardParamsSchema = z
  .object({
    worktreePath: z.string().min(1),
    paths: z.array(z.string().min(1)).min(1).max(200),
    includeUntracked: z.boolean().optional(),
  })
  .strict();
export type WorktreeDiscardParams = z.infer<typeof WorktreeDiscardParamsSchema>;

export const WorktreeCheckoutParamsSchema = z
  .object({
    worktreePath: z.string().min(1),
    branch: z.string().trim().min(1).max(256),
    create: z.boolean().optional(),
    baseRef: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type WorktreeCheckoutParams = z.infer<typeof WorktreeCheckoutParamsSchema>;

export const WorktreePushParamsSchema = z
  .object({
    worktreePath: z.string().min(1),
    remote: z.string().trim().min(1).max(128).default("origin"),
    branch: z.string().trim().min(1).max(256).optional(),
    setUpstream: z.boolean().optional(),
  })
  .strict();
export type WorktreePushParams = z.infer<typeof WorktreePushParamsSchema>;

export const WorktreePrStatusParamsSchema = z
  .object({
    worktreePath: z.string().min(1),
  })
  .strict();
export type WorktreePrStatusParams = z.infer<typeof WorktreePrStatusParamsSchema>;

export const WorktreeCommitResultSchema = z.object({
  commitSha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
  shortSha: z.string().min(4).max(16),
  branch: z.string(),
  summary: z.string(),
});
export type WorktreeCommitResult = z.infer<typeof WorktreeCommitResultSchema>;

export const WorktreeDiscardResultSchema = z.object({
  discardedPaths: z.array(z.string().min(1)),
  safetyCheckpointRef: z.string().min(1),
  safetyCommitSha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
});
export type WorktreeDiscardResult = z.infer<typeof WorktreeDiscardResultSchema>;

export const WorktreeCheckoutResultSchema = z.object({
  branch: z.string().min(1),
  headSha: z.string().regex(/^[0-9a-fA-F]{7,40}$/),
  created: z.boolean(),
});
export type WorktreeCheckoutResult = z.infer<typeof WorktreeCheckoutResultSchema>;

export const WorktreePushResultSchema = z.object({
  remote: z.string().min(1),
  branch: z.string().min(1),
  summary: z.string(),
});
export type WorktreePushResult = z.infer<typeof WorktreePushResultSchema>;

export const WorktreePrStatusCheckSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  conclusion: z.enum(["passing", "failing", "pending", "none"]),
});
export type WorktreePrStatusCheckSummary = z.infer<typeof WorktreePrStatusCheckSummarySchema>;

export const WorktreePrStatusResultSchema = z.object({
  available: z.boolean(),
  reason: z.string().optional(),
  number: z.number().int().positive().optional(),
  url: z.string().url().optional(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]).optional(),
  title: z.string().optional(),
  isDraft: z.boolean().optional(),
  checks: WorktreePrStatusCheckSummarySchema.optional(),
});
export type WorktreePrStatusResult = z.infer<typeof WorktreePrStatusResultSchema>;

export const GitDiscoverReposParamsSchema = z.object({
  maxDepth: z.number().int().min(0).max(4).default(2),
});
export type GitDiscoverReposParams = z.infer<typeof GitDiscoverReposParamsSchema>;

export const RepoListFilesParamsSchema = z.object({
  repoRoot: z.string().min(1),
  relPath: z.string().default(""),
  maxEntries: z.number().int().positive().max(2000).optional(),
  allowedBaseRoots: z.array(z.string().min(1)).max(128).optional(),
});
export type RepoListFilesParams = z.infer<typeof RepoListFilesParamsSchema>;

export const RepoReadFileParamsSchema = z.object({
  repoRoot: z.string().min(1),
  relPath: z.string().min(1),
  maxBytes: z.number().int().positive().max(2 * 1024 * 1024).optional(),
  allowedBaseRoots: z.array(z.string().min(1)).max(128).optional(),
});
export type RepoReadFileParams = z.infer<typeof RepoReadFileParamsSchema>;

export const PtyRunParamsSchema = z.object({
  name: z.string().min(1),
  cwd: z.string().optional(),
  command: z.array(z.string().min(1)).optional(),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(5).max(200).optional(),
  mode: z.enum(["auto", "interactive", "herdr"]).default("auto"),
});
export type PtyRunParams = z.infer<typeof PtyRunParamsSchema>;

export const PtyReadParamsSchema = z.object({
  name: z.string().min(1),
  lines: z.number().int().positive().max(2000).default(120),
});
export type PtyReadParams = z.infer<typeof PtyReadParamsSchema>;

export const PtyWriteParamsSchema = z.object({
  name: z.string().min(1),
  text: z.string(),
  enter: z.boolean().default(true),
});
export type PtyWriteParams = z.infer<typeof PtyWriteParamsSchema>;

export const PtyKillParamsSchema = z.object({
  name: z.string().min(1),
});
export type PtyKillParams = z.infer<typeof PtyKillParamsSchema>;

export const PtyAttachParamsSchema = z.object({
  name: z.string().min(1),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(5).max(200).optional(),
  cwd: z.string().optional(),
  autoStart: z.boolean().optional(),
});
export type PtyAttachParams = z.infer<typeof PtyAttachParamsSchema>;

export const PtyDetachParamsSchema = z.object({
  name: z.string().min(1),
});
export type PtyDetachParams = z.infer<typeof PtyDetachParamsSchema>;

export const PtyInputParamsSchema = z.object({
  name: z.string().min(1),
  data: z.string(),
});
export type PtyInputParams = z.infer<typeof PtyInputParamsSchema>;

export const PtyResizeParamsSchema = z.object({
  name: z.string().min(1),
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(5).max(200),
});
export type PtyResizeParams = z.infer<typeof PtyResizeParamsSchema>;

export const RpcFrameSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  priority: WirePrioritySchema.default("normal"),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcFrame = z.infer<typeof RpcFrameSchema>;

export const RpcMethodSchemas = {
  "node.register": NodeRegisterParamsSchema,
  "node.heartbeat": NodeHeartbeatParamsSchema,
  "node.enter_drain_handover": NodeEnterDrainHandoverParamsSchema,
  "node.doctor": NodeDoctorParamsSchema,
  "node.doctor_sync": NodeDoctorSyncParamsSchema,
  "node.cli_versions": NodeCliVersionsParamsSchema,
  "node.cli_update": NodeCliUpdateParamsSchema,
  "node.provider_quota": NodeProviderQuotaParamsSchema,
  "node.capabilities_update": NodeCapabilitiesUpdateParamsSchema,
  "session.run_turn": RunTurnParamsSchema,
  "session.steer": SessionSteerParamsSchema,
  "session.cancel": SessionCancelParamsSchema,
  "session.fork": SessionForkRpcParamsSchema,
  "session.event": SessionEventPushSchema,
  "session.native_meta": SessionNativeMetaPushSchema,
  "session.set_mode": SessionSetModeParamsSchema,
  "session.set_config_option": SessionSetConfigOptionParamsSchema,
  "policy.approval_request": ApprovalRequestSchema,
  "policy.approval_resolve": ApprovalResolutionSchema,
  "host.exec": HostExecParamsSchema,
  "worktree.create": WorktreeCreateParamsSchema,
  "worktree.clone_cow": WorktreeCloneCowParamsSchema,
  "worktree.copy_checkpoints": WorktreeCopyCheckpointsParamsSchema,
  "worktree.remove": WorktreeRemoveParamsSchema,
  "worktree.list": WorktreeListParamsSchema,
  "worktree.status": WorktreeStatusParamsSchema,
  "worktree.live_diff": WorktreeLiveDiffParamsSchema,
  "worktree.commit_log": WorktreeCommitLogParamsSchema,
  "worktree.commit_diff": WorktreeCommitDiffParamsSchema,
  "worktree.stage": WorktreeStageParamsSchema,
  "worktree.commit": WorktreeCommitParamsSchema,
  "worktree.discard": WorktreeDiscardParamsSchema,
  "worktree.checkout": WorktreeCheckoutParamsSchema,
  "worktree.push": WorktreePushParamsSchema,
  "worktree.pr_status": WorktreePrStatusParamsSchema,
  "worktree.checkpoint": WorktreeCheckpointParamsSchema,
  "worktree.checkpoints": WorktreeCheckpointsListParamsSchema,
  "worktree.diff": WorktreeDiffParamsSchema,
  "worktree.restore": WorktreeRestoreParamsSchema,
  "worktree.pool.warmup": WorktreePoolWarmupParamsSchema,
  "worktree.pool.acquire": WorktreePoolAcquireParamsSchema,
  "worktree.pool.release": WorktreePoolReleaseParamsSchema,
  "worktree.pool.status": WorktreePoolStatusParamsSchema,
  "git.discover_repos": GitDiscoverReposParamsSchema,
  "repo.list_files": RepoListFilesParamsSchema,
  "repo.read_file": RepoReadFileParamsSchema,
  "pty.run": PtyRunParamsSchema,
  "pty.read": PtyReadParamsSchema,
  "pty.write": PtyWriteParamsSchema,
  "pty.kill": PtyKillParamsSchema,
  "pty.attach": PtyAttachParamsSchema,
  "pty.detach": PtyDetachParamsSchema,
  "pty.input": PtyInputParamsSchema,
  "pty.resize": PtyResizeParamsSchema,
  "pty.status_snapshot": PtyStatusSnapshotParamsSchema,
  "browser.acquire": BrowserLeaseRequestSchema,
  "browser.action": BrowserActionParamsSchema,
  "browser.download_read_chunk": BrowserDownloadReadChunkParamsSchema,
  "browser.download_cleanup": BrowserDownloadCleanupParamsSchema,
  "browser.flow_run": BrowserFlowRunParamsSchema,
  "browser.flow_compile": BrowserFlowCompileParamsSchema,
  "browser.release": BrowserReleaseParamsSchema,
  "browser.pause_lease": BrowserPauseLeaseParamsSchema,
  "browser.resume_lease": BrowserResumeLeaseParamsSchema,
  "browser.focus_tab": BrowserFocusTabParamsSchema,
  "browser.close_tab": BrowserCloseTabParamsSchema,
  "browser.escalate_mode": BrowserEscalateModeParamsSchema,
  "browser.focus_window": BrowserFocusWindowParamsSchema,
  "browser.navigate": BrowserNavigateParamsSchema,
  "browser.sso_probe": BrowserSsoProbeParamsSchema,
  "browser.list_profiles": BrowserListProfilesParamsSchema,
  "browser.list_tabs": BrowserListTabsParamsSchema,
  "browser.stream_start": BrowserStreamStartParamsSchema,
  "browser.stream_stop": BrowserStreamStopParamsSchema,
  "browser.stream_ack": BrowserStreamAckSchema,
  "browser.stream_input": BrowserStreamInputRpcSchema,
  "browser.stream_event": BrowserStreamEventRpcSchema,
  "computer.capabilities": DesktopCuaCapabilitiesParamsSchema,
  "computer.apps": DesktopCuaAppsParamsSchema,
  "computer.windows": DesktopCuaWindowsParamsSchema,
  "computer.preflight": DesktopCuaPreflightParamsSchema,
  "computer.snapshot": DesktopCuaSnapshotParamsSchema,
  "computer.screenshot": DesktopCuaScreenshotParamsSchema,
  "computer.action": DesktopCuaActionParamsSchema,
  "computer.script": DesktopCuaScriptParamsSchema,
  "computer.flow_run": DesktopCuaFlowRunParamsSchema,
  "computer.flow_compile": DesktopCuaFlowCompileParamsSchema,
  "mobile.capabilities": MobileCuaCapabilitiesParamsSchema,
  "mobile.devices": MobileCuaDevicesParamsSchema,
  "mobile.preflight": MobileCuaPreflightParamsSchema,
  "mobile.snapshot": MobileCuaSnapshotParamsSchema,
  "mobile.screenshot": MobileCuaScreenshotParamsSchema,
  "mobile.action": MobileCuaActionParamsSchema,
  "mobile.script": MobileCuaScriptParamsSchema,
  "mobile.flow_run": MobileCuaFlowRunParamsSchema,
  "mobile.flow_compile": MobileCuaFlowCompileParamsSchema,
  "mobile.stream_start": MobileCuaStreamStartParamsSchema,
  "mobile.stream_ack": MobileCuaStreamAckParamsSchema,
  "mobile.stream_stop": MobileCuaStreamStopParamsSchema,
} as const;

export type RpcMethodName = keyof typeof RpcMethodSchemas;
