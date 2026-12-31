import { classifyHubNetwork } from "./platform.js";
import { formatRelativeTime as formatRelativeTimeCore, sanitizeSessionTitle } from "./rollover-chains.js";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export type DesktopCuaPermissionState = "granted" | "denied" | "unknown";

export interface DesktopCuaCapabilitiesSummary {
  available: boolean;
  provider: "macos-ax" | "windows-uia" | "linux-atspi" | "none";
  backgroundInput: boolean;
  helperVersion?: string;
  helperPath?: string;
  responsibleProcess?: string;
  sessionState?: "active" | "locked" | "disconnected" | "session0" | "unknown";
  permissions?: {
    accessibility?: DesktopCuaPermissionState;
    screenRecording?: DesktopCuaPermissionState;
  };
  unavailableReason?: string;
}

export interface NodeSummary {
  id: string;
  name: string;
  platform: "linux" | "darwin" | "win32";
  arch: string;
  status: string;
  lastHeartbeat: number;
  offlineDismissedAt?: number | null;
  allowedRoots?: string[];
  readOnlyRoots?: string[];
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  memoryTotalMb?: number | null;
  agentVersion?: string | null;
  capabilities: {
    acpProviders: string[];
    herdrCore: boolean;
    agentBrowser: boolean;
    chromiumAvailable?: boolean;
    agentBrowserVersion?: string;
    osSandbox: string;
    cow: string;
    desktopCua?: DesktopCuaCapabilitiesSummary;
    mobileCua?: {
      available: boolean;
      androidAvailable: boolean;
      iosAvailable: boolean;
      harmonyAvailable?: boolean;
      adbWireAvailable: boolean;
      simctlAvailable: boolean;
      devicectlAvailable: boolean;
      idbAvailable: boolean;
      hdcAvailable?: boolean;
      unavailableReason?: string;
    };
  };
}

export type NodeRecord = NodeSummary;

export type McpToolGroup =
  | "core"
  | "delegation"
  | "workstream"
  | "git"
  | "browser"
  | "computer"
  | "mobile"
  | "channel"
  | "scheduling"
  | "decisions"
  | "lifecycle";

export const MCP_TOOL_GROUPS: readonly McpToolGroup[] = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "mobile",
  "channel",
  "scheduling",
  "decisions",
  "lifecycle",
];

export const DEFAULT_MCP_TOOL_GROUPS: readonly McpToolGroup[] = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "mobile",
  "channel",
  "scheduling",
  "decisions",
];

export const MCP_TOOL_GROUP_META: Record<McpToolGroup, { label: string; description: string }> = {
  core: { label: "Core", description: "知识检索、Skill 加载、草案提案、Bot/会话状态（始终包含）" },
  delegation: { label: "Delegation", description: "多 Bot 委派与会话消息发送" },
  workstream: { label: "Workstream", description: "事项容器、Brief 与按需文档读写" },
  git: { label: "Git", description: "Worktree 列表、创建与清理" },
  browser: { label: "Browser", description: "远端浏览器操控与人工接管" },
  computer: { label: "Computer", description: "原生桌面 CUA 操控（需集群节点可用）" },
  mobile: { label: "Mobile", description: "移动设备 CUA 操控（Android / iOS / HarmonyOS 模拟器与真机）" },
  channel: { label: "Channel", description: "IM 外部通道消息外发（L2 审批）" },
  scheduling: { label: "Scheduling", description: "一次性延迟自唤醒定时器" },
  decisions: { label: "Decisions", description: "结构化人工决策卡片 (nous_ask_decision)" },
  lifecycle: {
    label: "Lifecycle (Opt-In)",
    description: "特权自升级/自重启 (nous_lifecycle_manage，默认关闭，默认 Soft L2 审批)",
  },
};

export const MCP_TOOL_GROUP_PRESETS: Record<
  "all" | "coordinator" | "coder" | "ops-cua" | "readonly",
  { label: string; groups: readonly McpToolGroup[] }
> = {
  all: { label: "全部 (All)", groups: DEFAULT_MCP_TOOL_GROUPS },
  coordinator: {
    label: "Coordinator",
    groups: ["core", "delegation", "workstream", "channel", "scheduling", "decisions"],
  },
  coder: {
    label: "Coder",
    groups: ["core", "workstream", "git", "scheduling", "decisions"],
  },
  "ops-cua": {
    label: "Ops / CUA",
    groups: ["core", "browser", "computer", "mobile", "channel", "scheduling", "decisions"],
  },
  readonly: { label: "Read-only", groups: ["core"] },
};

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_tree" | "reject";
export type ApprovalRiskTier = "hard_l2" | "soft_l2";
export type ApprovalRuleOverrideMode =
  | "allow_l1"
  | "ask_once"
  | "ask_session"
  | "ask_tree"
  | "hard_l2";
export type ApprovalGrantScopeKind = "lane" | "tree" | "bot";

export const DEFAULT_PROTECTED_BRANCH_PATTERNS: readonly string[] = [
  "main",
  "master",
  "dev",
  "develop",
  "release/*",
  "online*",
];

export interface ApprovalRulesConfig {
  safeCleanRoots: string[];
  protectedBranchPatterns: string[];
  ruleOverrides: Record<string, ApprovalRuleOverrideMode>;
}

export interface ApprovalGrantRecord {
  id: string;
  scopeKind: ApprovalGrantScopeKind;
  scopeId: string;
  botId?: string | null;
  matchedRule: string;
  targetScope: string;
  grantedBy: string;
  createdAt: number;
  expiresAt?: number | null;
}

export interface McpKeyValueEntry {
  name: string;
  value: string;
}

export type McpServerConfigItem =
  | {
      type: "http";
      name: string;
      url: string;
      headers?: McpKeyValueEntry[];
      maskedHeaderKeys?: string[];
    }
  | {
      type: "sse";
      name: string;
      url: string;
      headers?: McpKeyValueEntry[];
      maskedHeaderKeys?: string[];
    }
  | {
      type: "stdio";
      name: string;
      command: string;
      args?: string[];
      env?: McpKeyValueEntry[];
      maskedEnvKeys?: string[];
    };

export interface McpServerProbeResult {
  ok: boolean;
  type: "http" | "sse" | "stdio";
  name: string;
  latencyMs: number;
  statusCode?: number;
  resolvedPath?: string;
  message: string;
}

export interface CronSchedulePreview {
  valid: boolean;
  error?: string;
  timezone: string;
  nextRunAtMs: number[];
  nextRunIso: string[];
}

export interface CronRunHistoryItem {
  jobId: string;
  runId: string;
  sessionId: string;
  state: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  errorText: string | null;
}

export interface CronRunsResponse {
  cronJobId: string;
  runs: CronRunHistoryItem[];
}

export type SessionPermissionMode = "full_access" | "auto_edit" | "ask" | "read_only";

export const SESSION_PERMISSION_MODE_RANK: Readonly<Record<SessionPermissionMode, number>> = {
  read_only: 0,
  ask: 1,
  auto_edit: 2,
  full_access: 3,
};

export interface BotSummary {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  defaultProjectId?: string | null;
  defaultNodeId: string;
  defaultProvider: string;
  defaultModel: string;
  defaultEffort: string;
  permissionPolicy: string;
  permissionMode?: SessionPermissionMode;
  acpPermissionPolicy?: "auto_l1" | "strict_ask" | "bypass";
  approvalRules?: ApprovalRulesConfig;
  maxDelegationDepth?: number;
  tokenBudgetPerRoot?: number;
  homeDir: string;
  additionalReadDirs?: string[];
  enabledSkills?: string[];
  skillPacks?: string[];
  toolGroups?: McpToolGroup[];
  allowLifecycleTools?: boolean;
  mcpServers?: McpServerConfigItem[];
  fallbackProviders?: FallbackProviderTarget[];
  failoverPolicy?: FailoverPolicy;
  updatedAt?: number;
}

export type SessionContextMode = "standard" | "minimal";

export type PlanEntryStatus = "pending" | "in_progress" | "completed";
export type PlanEntryPriority = "high" | "medium" | "low";

export interface PlanEntry {
  content: string;
  status: PlanEntryStatus;
  priority?: PlanEntryPriority;
  activeForm?: string;
}

export type SessionPlanSource = "acp" | "tool" | "system";

export interface SessionPlanSnapshot {
  planId?: string;
  entries: PlanEntry[];
  markdown?: string;
  source?: SessionPlanSource;
  turnIndex: number;
  updatedAt: number;
  priorCompletedCount?: number;
  priorCompletedSummaries?: string[];
}

export type SessionDerivedState =
  | "running"
  | "needs_you"
  | "waiting_wakeup"
  | "waiting_delegation"
  | "idle"
  | "error"
  | "closed";

export interface SessionArchivePreview {
  sessionId: string;
  chainSessionIds: string[];
  running: boolean;
  pendingWakeupsCount: number;
  pendingDecisionsCount: number;
  pendingApprovalsCount: number;
  pendingTakeoversCount: number;
  activeDelegationsCount: number;
  hasRisks: boolean;
}

export type SessionEdgeKind = "root" | "delegation" | "rollover" | "fork" | "sidechat";

export interface SidechatSummary {
  id: string;
  parentSessionId: string;
  botId: string;
  nodeId: string;
  title: string | null;
  provider: string;
  model: string;
  effort: string;
  canRun: boolean;
  permissionMode?: SessionPermissionMode | null;
  effectivePermissionMode?: SessionPermissionMode;
  sharesParentWorkspace?: boolean;
  closed: boolean;
  status: string;
  turnCount: number;
  firstUserPreview?: string | null;
  lastMessagePreview?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type SessionForkStrategy = "native_acp" | "continuity_brief";

export interface SessionForkRequest {
  atTurn?: number;
  title?: string;
  cloneWorktree?: boolean;
  newBranch?: string;
  targetWorktreePath?: string;
  includeUncommitted?: boolean;
  provider?: string;
  model?: string;
}

export interface WorktreeCloneCowRequest {
  repoPath?: string;
  sourceWorktreePath: string;
  targetWorktreePath?: string;
  branch: string;
  baseRef?: string;
  checkpointRef?: string;
  includeUncommitted?: boolean;
  includePaths?: string[];
}

export interface WorktreeCloneCowInfo {
  repoPath: string;
  sourceWorktreePath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  headOid: string;
  cowStrategy: "apfs" | "reflink" | "none" | string;
  copiedIncludes: string[];
  materializedMode: "checkpoint" | "working_tree" | "clean_head";
  copiedCheckpoints: number;
}

export interface SessionForkResponse {
  session: SessionSummary;
  worktree?: WorktreeRecord;
  worktreeInfo?: WorktreeCloneCowInfo;
  strategy: SessionForkStrategy;
  copiedTurns: number;
  copiedCheckpoints: number;
}

export interface SessionSummary {
  id: string;
  botId: string;
  nodeId: string;
  parentSessionId?: string | null;
  rootSessionId?: string;
  edgeKind?: SessionEdgeKind;
  logicalLaneId?: string | null;
  delegationDepth?: number;
  forkedFromSessionId?: string | null;
  forkedAtTurn?: number | null;
  raceId?: string | null;
  raceLaneId?: string | null;
  title?: string | null;
  archived?: boolean;
  pinned?: boolean;
  tags?: string[];
  sidechatCanRun?: boolean;
  sidechatClosed?: boolean;
  permissionMode?: SessionPermissionMode | null;
  ownerLockedReadonly?: boolean;
  firstUserPreview?: string | null;
  lastMessagePreview?: string | null;
  source?: string | null;
  projectId?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  workstreamId?: string | null;
  stageTag?: string | null;
  contextMode?: SessionContextMode;
  provider: string;
  model: string;
  effort: string;
  currentModeId?: string | null;
  extraConfigOptions?: Record<string, string>;
  contextWindowTokens?: number;
  lastTurnInputTokens?: number;
  lastTurnContextTokens?: number | null;
  peakContextTokens?: number;
  rolledOverTo?: string | null;
  latestPlan?: SessionPlanSnapshot | null;
  effectiveToolGroups?: McpToolGroup[] | null;
  generation: number;
  status: string;
  derivedState?: SessionDerivedState;
  pendingWakeupsCount?: number;
  nextWakeupAt?: number | null;
  activeDelegationsCount?: number;
  activeDelegationTargets?: string[];
  pendingAttentionCount?: number;
  turnCount: number;
  stepCount?: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  activeTurnStartedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  nodeId: string;
  repoPath: string;
  defaultBranch: string;
  defaultBotId?: string | null;
  nodeName?: string;
  nodePlatform?: "linux" | "darwin" | "win32";
  nodeOnline?: boolean;
  activeSessionCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorktreeStatusFile {
  path: string;
  origPath?: string;
  stagedStatus: string;
  unstagedStatus: string;
  untracked: boolean;
}

export interface WorktreeStatus {
  worktreePath: string;
  branch: string;
  headOid?: string;
  upstream?: string;
  detached?: boolean;
  exists?: boolean;
  ahead: number;
  behind: number;
  aheadOfBase?: number;
  mergedIntoBase?: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  clean: boolean;
  files: WorktreeStatusFile[];
  availableBaseRefs?: string[];
  repoPath?: string;
}

export type WorkstreamStatus = "active" | "archived";
export type WorkstreamPhase = "planning" | "in_progress" | "verifying" | "ready_to_archive";
export type WorkstreamSearchMatchSource = "title" | "brief" | "doc" | "closure";
export type WorktreeRecordStatus = "active" | "archived" | "cleaned";

export const WORKSTREAM_PHASE_LABELS: Record<WorkstreamPhase, string> = {
  planning: "规划中",
  in_progress: "进行中",
  verifying: "联调验收中",
  ready_to_archive: "待归档",
};

export interface WorkstreamRecord {
  id: string;
  title: string;
  status: WorkstreamStatus;
  phase?: WorkstreamPhase;
  coordinatorBotId?: string | null;
  briefMd: string;
  closureSummary?: string | null;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
}

export interface WorkstreamSummary extends WorkstreamRecord {
  activeSessionCount: number;
  totalSessionCount: number;
  activeWorktreeCount: number;
  docCount: number;
}

export interface WorkstreamDocSummary {
  id: string;
  workstreamId: string;
  slug: string;
  title: string;
  authorBotId?: string | null;
  byteSize: number;
  updatedAt: number;
}

export interface WorkstreamDoc extends WorkstreamDocSummary {
  contentMd: string;
}

export interface WorkstreamBlueprintStarterDoc {
  slug: string;
  title: string;
  contentMd: string;
}

export interface WorkstreamBlueprint {
  id: string;
  name: string;
  title: string;
  description: string;
  category: string;
  defaultPhase: WorkstreamPhase;
  briefTemplate: string;
  starterDocs: WorkstreamBlueprintStarterDoc[];
  tags: string[];
}

export interface WorkstreamCreateResponse {
  workstream: WorkstreamRecord;
  seededDocs?: string[];
  blueprintId?: string;
}

export interface WorktreeRecord {
  id: string;
  nodeId: string;
  projectId?: string | null;
  workstreamId?: string | null;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  cowStrategy: "apfs" | "reflink" | "none" | string;
  clonedFromWorktreeId?: string | null;
  status: WorktreeRecordStatus;
  lastUsedAt: number;
  createdAt: number;
}

export interface WorkstreamWorktreeHealth {
  worktree: WorktreeRecord;
  nodeOnline: boolean;
  status?: WorktreeStatus;
  safeToRemove: boolean;
  warning?: string;
  error?: string;
}

export interface WorkstreamArchivePreview {
  workstream: WorkstreamRecord;
  activeSessionCount: number;
  runningSessionCount: number;
  totalSessionCount: number;
  pendingWakeupsCount?: number;
  pendingDecisionsCount?: number;
  activeDelegationsCount?: number;
  worktrees: WorkstreamWorktreeHealth[];
  suggestedClosureSummary: string;
}

export interface WorkstreamArchiveResult {
  workstream: WorkstreamRecord;
  archivedSessionIds: string[];
  cancelledWakeupsCount?: number;
  removedWorktreeIds: string[];
  failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }>;
}

export interface WorkstreamDetailResponse {
  workstream: WorkstreamRecord;
  docs: WorkstreamDocSummary[];
  sessions: SessionSummary[];
  worktrees: WorktreeRecord[];
}

export interface WorkstreamSearchHit {
  workstreamId: string;
  title: string;
  status: WorkstreamStatus;
  phase?: WorkstreamPhase;
  briefMd: string;
  closureSummary?: string | null;
  snippet?: string;
  matchSource?: WorkstreamSearchMatchSource;
  matchDocSlug?: string;
  matchDocTitle?: string;
  archivedAt?: number | null;
  updatedAt: number;
}

export interface WorkstreamClosureDraftCandidate {
  title: string;
  summary?: string;
  contentMd: string;
  targetScope?: "bot" | "global";
  kind?: "skill" | "invariant";
}

export interface GenerateWorkstreamClosureSummaryResponse {
  workstreamId?: string;
  closureSummary: string;
  suggestedDrafts?: WorkstreamClosureDraftCandidate[];
  mode?: "deterministic" | "bot" | string;
  usedBotCoordinator?: boolean;
  fallbackReason?: string | null;
  note?: string | null;
  generatedAt?: number;
}

export interface BindSessionToWorkstreamResponse {
  ok?: boolean;
  workstreamId?: string;
  updatedSessionIds: string[];
}

export interface WorktreeLiveDiffResponse {
  diff: string;
  mode: "working_tree" | "staged" | "vs_base";
  baseRef?: string;
  mergeBaseOid?: string;
  truncated?: boolean;
  worktreePath?: string;
  nodeId?: string;
}

export type WorktreeLiveDiffResult = WorktreeLiveDiffResponse;

export interface WorktreeCommitEntry {
  sha: string;
  shortSha: string;
  subject: string;
  authorName: string;
  authoredAtMs: number;
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface WorktreeCommitLogResponse {
  commits: WorktreeCommitEntry[];
  baseRef?: string;
  totalAhead: number;
}

export interface WorktreeCommitDiffResponse {
  commitSha: string;
  subject: string;
  authorName: string;
  authoredAtMs: number;
  diff: string;
  truncated: boolean;
  byteSize: number;
}

export type WorktreeStageAction = "stage" | "unstage";

export type SessionWorkspaceOrigin = "session" | "child" | "workstream";

export interface SessionWorkspaceLiveGit {
  exists: boolean;
  currentBranch: string | null;
  headOid?: string | null;
  upstream?: string | null;
  ahead: number;
  behind: number;
  aheadOfBase?: number | null;
  behindOfBase?: number | null;
  mergedIntoBase?: boolean | null;
  baseRef: string | null;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  clean: boolean;
  availableBaseRefs: string[];
}

export interface SessionWorkspaceSummary {
  sessionId: string;
  sessionTitle?: string | null;
  botId?: string | null;
  botName?: string | null;
  origin: SessionWorkspaceOrigin;
  nodeId: string;
  nodeName?: string | null;
  nodeOnline?: boolean;
  repoPath: string;
  repoName: string;
  worktreePath: string;
  projectId: string | null;
  projectName?: string | null;
  worktreeId: string | null;
  branchName: string | null;
  baseRef: string | null;
  isPrimary: boolean;
  source: string;
  firstSeenAt: number;
  lastSeenAt: number;
  currentBranch: string | null;
  ahead: number;
  behind: number;
  aheadOfBase?: number | null;
  behindOfBase?: number | null;
  dirtyCount: number;
  availableBaseRefs: string[];
  liveGit?: SessionWorkspaceLiveGit | null;
}

export interface SessionWorkspacesResponse {
  sessionId: string;
  primaryWorktreePath: string | null;
  workspaces: SessionWorkspaceSummary[];
  generatedAt: number;
}

export interface RepoFileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size?: number;
}

export interface RepoDirListing {
  relPath: string;
  entries: RepoFileEntry[];
  truncated: boolean;
}

export interface RepoFileContent {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string;
}

export interface GitRepoCandidate {
  name: string;
  repoPath: string;
  defaultBranch: string;
}

export interface ProviderModelEntry {
  id: string;
  label: string;
  contextWindowTokens?: number;
  supportedEfforts?: string[];
  supportsEffort?: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  label: string;
  defaultModel: string;
  models: ProviderModelEntry[];
  availableOnNodes: string[];
  availableEfforts?: string[];
  supportsEffort?: boolean;
}

export interface LatestUpdateFeedResponse {
  version?: string;
  available?: boolean;
  checkFailed?: boolean;
  reason?: string;
  currentVersion?: string;
  latestVersion?: string | null;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, unknown>;
  releaseUrl?: string;
  cached?: boolean;
  fetchedAt?: number;
}

export type TerminalAgentState =
  | "running"
  | "waiting_input"
  | "needs_approval"
  | "idle"
  | "errored"
  | "exited"
  | "unknown";

export type TerminalAttentionStatus = "open" | "replied" | "dismissed" | "resolved";

export interface TerminalAttentionRecord {
  id: string;
  nodeId: string;
  nodeName?: string;
  terminalAddress: string;
  terminalName?: string | null;
  agentKind?: string | null;
  state: TerminalAgentState;
  turn?: number | null;
  cwd?: string | null;
  snippet?: string | null;
  fingerprint: string;
  status: TerminalAttentionStatus;
  firstSeenAt: number;
  lastSeenAt: number;
  resolvedAt?: number | null;
}

export interface PtyTerminalSummary {
  name: string;
  address?: string;
  cwd?: string;
  command?: string;
  pid?: number;
  agent?: string;
  state?: TerminalAgentState;
  turn?: number;
  status: string;
  backend?: "herdr" | "builtin";
}

export interface PtyListResponse {
  available: boolean;
  backend: "herdr" | "builtin";
  herdrAvailable: boolean;
  defaultShell: string[];
  defaultCwd: string;
  terminals: PtyTerminalSummary[];
}

export interface SessionSearchHit {
  sessionId: string;
  botId?: string;
  sessionTitle?: string | null;
  turnIndex?: number;
  role: string;
  content: string;
  snippet?: string;
}

export interface DurableEventRecord {
  seq: number;
  eventId: string;
  sessionId: string;
  turnIndex: number;
  generation: number;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface SubagentErrorGroup {
  key: string;
  toolName?: string;
  count: number;
  sampleMessage?: string;
}

export interface SubagentUsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export interface SubagentSummaryRecord {
  subagentId: string;
  turnIndex: number;
  parentCallId?: string;
  role?: string;
  agentType?: string;
  model?: string;
  status: "running" | "completed" | "error" | "cancelled";
  promptPreview?: string;
  prompt?: string;
  summaryPreview?: string;
  finalReport?: string;
  workspaceUris?: string[];
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  stepCount: number;
  successCount: number;
  errorCount: number;
  highErrorRate: boolean;
  errorGroups: SubagentErrorGroup[];
  currentAction?: string;
  thinkingPreview?: string;
  usage?: SubagentUsageMetrics;
}

export interface SessionSubagentsResponse {
  sessionId: string;
  subagents: SubagentSummaryRecord[];
}

export interface SubagentEventsResponse {
  sessionId: string;
  subagentId: string;
  summary: SubagentSummaryRecord | null;
  events: DurableEventRecord[];
  hasMore: boolean;
  totalCount: number;
  errorCount: number;
}

export interface SessionEventsResponse {
  session?: SessionSummary | null;
  events: DurableEventRecord[];
  subagentSummaries?: SubagentSummaryRecord[];
  hasMore?: boolean;
  liveThinking?: string;
  activeTurnStartedAt?: number | null;
}

export type UiWsEphemeralMode = "all" | "active_only" | "none";

export interface UiWsSubscribeMessage {
  type: "subscribe";
  activeSessionId?: string | null;
  ephemeralMode?: UiWsEphemeralMode;
}

export type SyncEntityType =
  | "bot"
  | "node"
  | "session"
  | "workstream"
  | "approval"
  | "decision"
  | "takeover"
  | "anomaly";

export type SyncDeltaResponse =
  | {
      reset: true;
      latestSyncSeq: number;
    }
  | {
      reset: false;
      latestSyncSeq: number;
      hasMore: boolean;
      upserts: {
        bots: BotSummary[];
        nodes: NodeSummary[];
        sessions: SessionSummary[];
        workstreams: WorkstreamSummary[];
      };
      deletes: Array<{ entityType: SyncEntityType; entityId: string }>;
      inbox: InboxPayload | null;
    };

export interface SessionHydrateResponse {
  generatedAt: number;
  session: SessionSummary;
  contextMeter: {
    usedTokens: number;
    windowTokens: number;
    pct: number;
    level: "normal" | "warn" | "critical";
    unknown: boolean;
  } | null;
  liveText?: string;
  liveThinking?: string;
  activeTurnStartedAt?: number | null;
  events: DurableEventRecord[];
  subagentSummaries?: SubagentSummaryRecord[];
  hasMoreBefore: boolean;
  earliestSeq: number | null;
  latestSeq: number | null;
  rolloverChain: RolloverChainResponse;
  queuedTurns: SessionQueueState;
  nativeCapabilities: ProviderNativeCapabilitiesSnapshot | null;
  activeWakeups: CronJobRecord[];
  races: SessionRaceRecord[];
  pendingApprovals?: PendingApprovalRecord[];
  pendingDecisions?: DecisionRequestRecord[];
  pendingTakeovers?: BrowserTakeoverRecord[];
}

export type SkillDraftMode = "new" | "patch";

export interface SkillDraftQualityReport {
  passed: boolean;
  hygienePassed: boolean;
  budgetPassed: boolean;
  dedupPassed: boolean;
  criticScores?: {
    generalizability: number;
    actionability: number;
    nonRedundancy: number;
  };
  shadowReplay?: {
    sourceMatches: number;
    sourceTotal: number;
    tpRecall: number;
    unrelatedChecked: number;
    fpCount: number;
    fpRate: number;
  };
  sourceSessions: string[];
  unifiedDiff?: string;
  rejectionReasons: string[];
}

export interface SkillDraftRecord {
  id: string;
  kind: "skill" | "invariant" | "bot_blueprint";
  sourceSession: string;
  sourceBotId?: string | null;
  sourceBotName?: string | null;
  sourceBotSlug?: string | null;
  title: string;
  contentMd: string;
  status: "proposed" | "approved" | "rejected" | "applied";
  sourceKind?: SkillDraftSourceKind;
  anomalyId?: string | null;
  draftMode?: SkillDraftMode;
  targetSkillName?: string | null;
  qualityReport?: SkillDraftQualityReport | null;
  createdAt: number;
  reviewedAt?: number | null;
}

export interface PendingApprovalRecord {
  approvalId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  sessionTitle: string | null;
  edgeKind?: SessionEdgeKind;
  parentSessionId?: string | null;
  toolName: string;
  summary: string;
  commandPreview?: string;
  matchedRule?: string;
  matchedSnippet?: string;
  denyAllowSession?: boolean;
  riskTier?: ApprovalRiskTier;
  grantScopeHint?: string;
  level: string;
  source?: string;
  rawInput?: unknown;
  createdAt: number;
}

export type ApprovalRecord = PendingApprovalRecord;

export interface FailedJobRecord {
  jobId: string;
  runId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  cronJobId?: string | null;
  sessionTitle: string | null;
  errorText: string | null;
  finishedAt: number | null;
  createdAt: number;
}

export type BrowserTabOwner = "bot" | "human" | "unmanaged";
export type BrowserSsoStatus = "healthy" | "expired" | "error";
export type BrowserTakeoverStatus =
  | "waiting_human"
  | "in_progress"
  | "completed"
  | "cancelled"
  | "expired"
  | "superseded";
export type BrowserTakeoverOrigin = "bot_request" | "human_interrupt";
export type BrowserStreamMode = "spectate" | "interactive";

export interface BrowserTabLease {
  leaseId: string;
  profileId: string;
  sessionId: string;
  tabIndex: number;
  url?: string;
  createdAt: number;
  targetId?: string;
  lastUsedAt?: number;
  owner?: BrowserTabOwner;
  paused?: boolean;
  takeoverId?: string | null;
}

export interface BrowserSsoHealth {
  profileId: string;
  status: BrowserSsoStatus;
  currentUrl?: string;
  checkedAt: number;
  detail?: string;
}

export interface BrowserProfileMeta {
  nodeId: string;
  profileId: string;
  checkUrl?: string | null;
  loginUrlPattern?: string | null;
  lastSsoStatus?: BrowserSsoStatus | null;
  lastSsoUrl?: string | null;
  lastSsoDetail?: string | null;
  lastCheckedAt?: number | null;
  updatedAt?: number;
}

export interface BrowserProfileMetaUpsert {
  checkUrl?: string | null;
  loginUrlPattern?: string | null;
  lastSsoStatus?: BrowserSsoStatus | null;
  lastSsoUrl?: string | null;
  lastSsoDetail?: string | null;
  lastCheckedAt?: number | null;
}

export interface BrowserProfileSummary {
  profileId: string;
  activeLeaseCount: number;
  streamActive: boolean;
  daemonRunning?: boolean;
  sizeBytes?: number | null;
  lastUsedAt?: number | null;
  lastSsoHealth?: BrowserSsoHealth | null;
  meta?: BrowserProfileMeta | null;
  leases?: BrowserTabLease[];
}

export interface BrowserTabInfo {
  tabId: string;
  targetId?: string;
  label?: string | null;
  title?: string;
  url: string;
  active: boolean;
  leaseId?: string | null;
  sessionId?: string | null;
  owner?: BrowserTabOwner;
  paused?: boolean;
}

export interface BrowserTakeoverRecord {
  id: string;
  sessionId: string;
  botId?: string | null;
  botName?: string | null;
  sessionTitle?: string | null;
  nodeId: string;
  nodeName?: string | null;
  profileId: string;
  leaseId?: string | null;
  tabLabel?: string | null;
  origin: BrowserTakeoverOrigin;
  status: BrowserTakeoverStatus;
  reason: string;
  hintUrl?: string | null;
  checkUrl?: string | null;
  loginUrlPattern?: string | null;
  screenshotArtifactId?: string | null;
  screenshotUrl?: string | null;
  requestedGeneration: number;
  turnIndex?: number | null;
  resolvedBy?: string | null;
  resolutionNote?: string | null;
  resolvedUrl?: string | null;
  ssoStatus?: BrowserSsoStatus | null;
  resumeDispatchedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number | null;
}

export type BrowserStreamEvent =
  | {
      type: "frame";
      profileId: string;
      viewerId?: string;
      seq: number;
      data: string;
      mimeType?: string;
      captureTimestampMs?: number;
      metadata: {
        deviceWidth: number;
        deviceHeight: number;
        offsetTop?: number;
        pageScaleFactor?: number;
        scrollOffsetX?: number;
        scrollOffsetY?: number;
        timestampMs?: number;
        captureTimestampMs?: number;
      };
    }
  | {
      type: "frame_clear";
      profileId?: string;
      viewerId?: string;
    }
  | {
      type: "status";
      profileId?: string;
      viewerId?: string;
      connected: boolean;
      screencasting: boolean;
      recording?: boolean;
      viewportWidth?: number;
      viewportHeight?: number;
      engine?: string;
      mode?: BrowserStreamMode;
      interactiveLockedByOther?: boolean;
      pausedBotCount?: number;
    }
  | {
      type: "tabs";
      profileId?: string;
      viewerId?: string;
      tabs: BrowserTabInfo[];
      timestamp?: number;
    }
  | {
      type: "url";
      profileId?: string;
      viewerId?: string;
      url: string;
      timestamp?: number;
    }
  | {
      type: "pointer";
      profileId?: string;
      viewerId?: string;
      x: number;
      y: number;
      action?: "move" | "click" | "dblclick" | "hover" | "scroll" | "down" | "up";
      label?: string;
      timestamp?: number;
    }
  | {
      type: "stream_ready";
      profileId: string;
      viewerId?: string;
      streamPort?: number;
      mode?: BrowserStreamMode;
      nodePlatform?: "linux" | "darwin" | "win32";
      pausedBotCount?: number;
    }
  | {
      type: "stream_closed";
      profileId: string;
      viewerId?: string;
      reason?: string;
    }
  | {
      type: "error";
      profileId?: string;
      viewerId?: string;
      code?: string;
      message: string;
    };

export interface NodeDoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "missing" | "error";
  expectedVersion?: string;
  detectedVersion?: string;
  path?: string | null;
  note?: string;
}

export interface NodeDoctorReport {
  platform: string;
  arch: string;
  nodeVersion: string;
  osSandbox: string;
  checks: NodeDoctorCheckItem[];
  capabilities?: NodeSummary["capabilities"];
  healthy: boolean;
}

export interface NodeDoctorSyncAction {
  name: string;
  kind: "standalone_binary" | "npm_package";
  version: string;
  status: "up_to_date" | "planned" | "installed" | "skipped" | "failed";
  installedPath?: string;
  command?: string;
  note?: string;
}

export interface NodeDoctorSyncResult {
  scope?: "browser" | "all";
  platform: string;
  arch: string;
  targetKey: string;
  dryRun: boolean;
  actions: NodeDoctorSyncAction[];
  allSynced: boolean;
  doctor?: Partial<NodeDoctorReport> & {
    healthy: boolean;
    capabilities?: NodeSummary["capabilities"];
  };
  capabilities?: NodeSummary["capabilities"];
  durationMs?: number;
}

export type DecisionStatus = "pending" | "answered" | "dismissed" | "superseded";

export interface DecisionGrantBundleItem {
  matchedRule: string;
  targetScope?: string;
  ttlMs?: number;
  label?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  grantBundle?: DecisionGrantBundleItem[];
}

export interface DecisionRequestRecord {
  id: string;
  sessionId: string;
  botId: string;
  botName?: string | null;
  sessionTitle?: string | null;
  edgeKind?: SessionEdgeKind;
  parentSessionId?: string | null;
  title: string;
  contextMd?: string | null;
  question: string;
  options: DecisionOption[];
  multiSelect: boolean;
  allowCustomText: boolean;
  status: DecisionStatus;
  selectedOptionIds?: string[] | null;
  customText?: string | null;
  answeredBy?: string | null;
  requestedGeneration: number;
  turnIndex?: number | null;
  resumeDispatchedAt?: number | null;
  createdAt: number;
  answeredAt?: number | null;
}

export interface InboxPayload {
  generatedAt: number;
  pendingApprovals: PendingApprovalRecord[];
  pendingDecisions?: DecisionRequestRecord[];
  pendingTakeovers?: BrowserTakeoverRecord[];
  pendingTerminalAttention?: TerminalAttentionRecord[];
  pendingDrafts: SkillDraftRecord[];
  offlineNodes: NodeSummary[];
  failedJobs: FailedJobRecord[];
  totalCount: number;
}

export interface CronJobRecord {
  id: string;
  name: string;
  scheduleMode?: "recurring" | "once";
  cronExpr: string;
  timezone?: string;
  runAt?: number | null;
  autoDelete?: boolean;
  firedAt?: number | null;
  cancelledAt?: number | null;
  cancelledBySessionId?: string | null;
  cancelReason?: string | null;
  kind: "turn" | "compaction" | "webhook_ping";
  botId?: string;
  sessionId?: string;
  cwd?: string;
  prompt?: string;
  enabled: boolean;
  lastRunAt?: number | null;
  createdAt: number;
}

export interface KnowledgeFileNode {
  path: string;
  name: string;
  kind: "soul" | "invariants" | "skill" | "reference";
  scope: "bot" | "global" | "external";
  exists: boolean;
  editable: boolean;
  deletable: boolean;
  byteSize?: number;
  description?: string;
}

export interface ExternalSkillNode extends KnowledgeFileNode {
  scope: "external";
  editable: false;
  deletable: false;
}

export interface InvariantsBudget {
  lineCount: number;
  maxLines: number;
  byteSize: number;
  maxBytes: number;
}

export interface KnowledgeCommitSummary {
  oid: string;
  shortOid: string;
  subject: string;
  authoredAt?: string;
}

export interface KnowledgeTreeResponse {
  botSlug?: string;
  files: KnowledgeFileNode[];
  globalFiles: KnowledgeFileNode[];
  externalSkills?: ExternalSkillNode[];
  invariantsBudget?: InvariantsBudget;
  globalInvariantsBudget?: InvariantsBudget;
}

export interface KnowledgeFileReadResult {
  path: string;
  content: string;
  exists: boolean;
  scope: "bot" | "global" | "external";
  kind: "soul" | "invariants" | "skill" | "reference";
  editable: boolean;
  deletable: boolean;
  commits: KnowledgeCommitSummary[];
}

export interface KnowledgeFileWriteResult {
  path: string;
  commitOid: string;
  byteSize: number;
  changed: boolean;
}

export interface KnowledgeHistoryEntry {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authoredAtMs: number;
  filesChanged: string[];
}

export interface KnowledgeHistoryResponse {
  commits: KnowledgeHistoryEntry[];
}

export interface KnowledgeCommitDiff {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authoredAtMs: number;
  diff: string;
  filesChanged: string[];
  truncated?: boolean;
}

export interface KnowledgeRevertResult {
  ok: true;
  revertedSha: string;
  newCommitSha: string;
  commitOid: string;
  message: string;
}

export interface KnowledgeInvalidSkillDiagnostic {
  scope: string;
  path: string;
  errorCode: string;
  message: string;
}

export interface KnowledgeShadowedSkillDiagnostic {
  name: string;
  winnerScope: string;
  shadowedScope: string;
}

export interface KnowledgeStaleInvariantDiagnostic {
  scope: string;
  id: string;
  verifiedAt: string;
  ageDays: number;
  text: string;
}

export interface KnowledgeMemoryExpiredDiagnostic {
  scope: string;
  scopeId: string | null;
  category: string;
  key: string;
  expiresAt: string;
}

export interface KnowledgeMemoryStaleDiagnostic {
  scope: string;
  scopeId: string | null;
  category: string;
  key: string;
  verifiedAt: string;
  ageDays: number;
  hitCount: number;
}

export interface KnowledgeMemoryQuotaWarning {
  scope: string;
  scopeId: string | null;
  used: number;
  limit: number;
}

export interface KnowledgeMemoryDiagnostics {
  totalCards: number;
  expiredCards: KnowledgeMemoryExpiredDiagnostic[];
  staleCards: KnowledgeMemoryStaleDiagnostic[];
  quotaWarnings: KnowledgeMemoryQuotaWarning[];
}

export interface KnowledgeCombinedInvariantsWarning {
  scope: string;
  byteSize: number;
  maxBytes: number;
  count: number;
  maxCount: number;
}

export type KnowledgeHealthGrade = "A" | "B" | "C" | "D" | "F";

export interface KnowledgeHealthKpis {
  draftApprovalYield: number | null;
  memoryActiveUtilizationRate: number;
  skillTriggerCoverageRate: number;
  consolidatorSignalRate: number | null;
  l4TruncationBots: number;
  bloatedSkills: number;
  openSkillSeeds: number;
  activeStateBoards: number;
}

export interface KnowledgeDiagnosticsResult {
  invalidSkills: KnowledgeInvalidSkillDiagnostic[];
  shadowedSkills: KnowledgeShadowedSkillDiagnostic[];
  staleInvariants: KnowledgeStaleInvariantDiagnostic[];
  totalSkills: number;
  totalInvariants: number;
  healthy: boolean;
  staleInvariantDays?: number;
  memoryDiagnostics?: KnowledgeMemoryDiagnostics;
  combinedInvariantsWarnings?: KnowledgeCombinedInvariantsWarning[];
  healthScore?: number;
  healthGrade?: KnowledgeHealthGrade;
  healthKpis?: KnowledgeHealthKpis;
  healthWarnings?: string[];
}

export interface LiveStateBoardRecord {
  id: string;
  scope: MemoryCardScope;
  scopeId: string;
  key: string;
  summary: string;
  content: string;
  ttlDays: number;
  expiresAt: number;
  sourceSession?: string | null;
  updatedAt: number;
}

export interface KnowledgeReflectionRunRecord {
  id: string;
  triggerReason: string;
  windowStart: number;
  windowEnd: number;
  status: "succeeded" | "noop" | "failed" | "skipped";
  clustersFound: number;
  draftsProposed: number;
  draftsRejectedByGate: number;
  patchesAutoApplied: number;
  memoryPruned: number;
  summary: Record<string, unknown>;
  errorMessage?: string | null;
  durationMs: number;
  createdAt: number;
}

export interface KnowledgeReflectionRunsResponse {
  config?: {
    enabled: boolean;
    cron: string;
    lookbackDays: number;
    minClusterSessions: number;
    maxDraftsPerRun: number;
    autoApplySafeSkillPatches: boolean;
  };
  runs: KnowledgeReflectionRunRecord[];
}

export interface KnowledgeReflectionTriggerResponse {
  run: KnowledgeReflectionRunRecord;
  dryRun: boolean;
  clusters: Array<{ id: string; kind: string; title: string; summary: string; sessionIds: string[] }>;
  createdDrafts: SkillDraftRecord[];
  autoAppliedPatches: Array<{
    clusterId: string;
    targetSkillName: string;
    relativePath: string;
    commitOid: string;
    undoHint: string;
  }>;
  rejectedCandidates: Array<{
    clusterId: string;
    title: string;
    rejectionReasons: string[];
  }>;
}

export async function fetchLiveStateBoards(
  hubUrl: string,
  opts?: { signal?: AbortSignal },
): Promise<LiveStateBoardRecord[]> {
  const res = await hubFetch<{ boards: LiveStateBoardRecord[] }>(
    hubUrl,
    "/api/v1/knowledge/state-boards",
    { signal: opts?.signal },
  );
  return res.boards ?? [];
}

export async function fetchKnowledgeReflectionRuns(
  hubUrl: string,
  opts?: { limit?: number; signal?: AbortSignal },
): Promise<KnowledgeReflectionRunsResponse> {
  const limit = opts?.limit ?? 15;
  return hubFetch<KnowledgeReflectionRunsResponse>(
    hubUrl,
    `/api/v1/knowledge/reflection/runs?limit=${encodeURIComponent(String(limit))}`,
    { signal: opts?.signal },
  );
}

export async function triggerKnowledgeReflectionRun(
  hubUrl: string,
  opts?: { dryRun?: boolean; lookbackDays?: number },
): Promise<KnowledgeReflectionTriggerResponse> {
  return hubFetch<KnowledgeReflectionTriggerResponse>(
    hubUrl,
    "/api/v1/knowledge/reflection/run",
    {
      method: "POST",
      body: JSON.stringify({
        ...(opts?.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
        ...(opts?.lookbackDays !== undefined ? { lookbackDays: opts.lookbackDays } : {}),
      }),
    },
  );
}

export type MemoryCardScope = "global" | "project" | "pack" | "bot";
export type MemoryCardCategory = "preference" | "env" | "map" | "pitfall" | "decision";

export interface MemoryCardRecord {
  scope: MemoryCardScope;
  scopeId: string | null;
  scopeLabel: string;
  category: MemoryCardCategory;
  key: string;
  relativePath: string;
  summary: string;
  updatedAt: string;
  verifiedAt: string;
  ttlDays: number | null;
  expiresAt: string | null;
  isExpired: boolean;
  isStale: boolean;
  sourceSession: string | null;
  byteSize: number;
  hitCount: number;
  lastHitAt: number | null;
}

export interface MemoryCardDetail extends MemoryCardRecord {
  content: string;
}

export interface MemoryScopeQuota {
  label?: string;
  used: number;
  limit: number;
  pitfallUsed: number;
  pitfallLimit: number;
}

export interface MemoryListResponse {
  cards: MemoryCardRecord[];
  quotas: {
    global: MemoryScopeQuota;
    projects: Record<string, MemoryScopeQuota>;
    bots: Record<string, MemoryScopeQuota>;
  };
}

export interface MemoryListResult extends MemoryListResponse {
  /** True when connected to an older Hub that returns HTTP 404 for `/api/v1/knowledge/memory`. */
  unsupported?: boolean;
}

export interface MemoryCardListQuery {
  scope?: "all" | MemoryCardScope;
  projectId?: string | null;
  botId?: string | null;
  category?: MemoryCardCategory | null;
  includeExpired?: boolean;
}

export interface MemoryCardRefParams {
  scope: MemoryCardScope;
  category: MemoryCardCategory;
  key: string;
  projectId?: string | null;
  botId?: string | null;
}

export interface MemoryCardUpsertRequest {
  scope: MemoryCardScope;
  projectId?: string | null;
  botId?: string | null;
  category: MemoryCardCategory;
  key: string;
  summary: string;
  content: string;
  ttlDays?: number | null;
  commitMessage?: string;
}

export interface MemoryCardUpsertResponse {
  card: MemoryCardDetail;
  commitOid: string;
}

export interface MemoryCardDeleteRequest extends MemoryCardRefParams {
  reason?: string;
}

export interface MemoryCardDeleteResponse {
  ok: true;
  commitOid: string;
  relativePath: string;
}

export interface MemoryCardPromoteRequest extends MemoryCardRefParams {
  targetKind: "skill" | "invariant";
  title?: string;
}

export interface MemoryCardPromoteResponse {
  draft: SkillDraftRecord;
}

export type MemoryConsolidationRunStatus = "succeeded" | "failed" | "skipped" | "noop";
export type MemoryConsolidationDetailStatus =
  | "noop"
  | "applied"
  | "partial"
  | "skipped_offline"
  | "timeout"
  | "error";

export interface MemoryConsolidationOpRecord {
  op: "upsert" | "delete" | "promote";
  scope: MemoryCardScope;
  category: MemoryCardCategory;
  key: string;
  summary?: string;
  content?: string;
  ttlDays?: number | null;
  targetKind?: "skill" | "invariant";
  title?: string;
  reason?: string;
}

export interface MemoryConsolidationRunRecord {
  id: string;
  sessionId: string | null;
  botId: string | null;
  projectId: string | null;
  triggerReason: string;
  status: MemoryConsolidationRunStatus;
  detailStatus?: MemoryConsolidationDetailStatus;
  ops: MemoryConsolidationOpRecord[];
  opCount: number;
  commitOid: string | null;
  errorMessage: string | null;
  durationMs: number;
  createdAt: number;
}

export interface MemoryConsolidationSummary {
  totalRuns: number;
  noopRuns: number;
  appliedRuns: number;
  errorRuns: number;
  noopRate: number;
  totalOps: number;
  opsByType: {
    upsert: number;
    update: number;
    delete: number;
    propose_promote: number;
  };
}

export interface MemoryConsolidationsResponse {
  runs: MemoryConsolidationRunRecord[];
  summary: MemoryConsolidationSummary;
  /** True when connected to an older Hub that returns HTTP 404. */
  unsupported?: boolean;
}

export interface MemoryGcExpiredItem {
  scope: MemoryCardScope;
  scopeId: string | null;
  category: MemoryCardCategory;
  key: string;
  relativePath: string;
  expiresAt: string | null;
}

export interface MemoryGcStaleItem {
  scope: MemoryCardScope;
  scopeId: string | null;
  category: MemoryCardCategory;
  key: string;
  verifiedAt: string;
  ageDays: number;
  alreadyFlagged: boolean;
}

export interface MemoryGcPromotionCandidate {
  scope: MemoryCardScope;
  scopeId: string | null;
  scopeLabel: string;
  category: MemoryCardCategory;
  key: string;
  summary: string;
  hitCount: number;
}

export interface MemoryGcResponse {
  dryRun: boolean;
  expiredRemoved: MemoryGcExpiredItem[];
  staleFlagged: MemoryGcStaleItem[];
  promotionCandidates: MemoryGcPromotionCandidate[];
  commitOids: string[];
}

export interface KnowledgeVerifyInvariantResult {
  ok: true;
  scope: string;
  invariantId: string;
  verifiedAt: string;
  path: string;
  commitOid: string;
  changed: boolean;
}

export interface UploadedArtifactRef {
  artifactId: string;
  mime: string;
  byteSize: number;
  sha256: string;
  filename?: string;
  downloadUrl?: string;
}

export type ToolCategory =
  | "shell"
  | "file_read"
  | "file_edit"
  | "mcp"
  | "delegate"
  | "subagent"
  | "browser"
  | "computer"
  | "mobile"
  | "other";

export type ObservatoryLatencyCategory = ToolCategory | "approval_wait";

export type ObservatoryRange = "today" | "24h" | "7d" | "30d" | "all";
export type ObservatoryRangePreset = ObservatoryRange;

export interface TokenQuadrant {
  grossInput: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  weightedCostUnits: number;
}

export interface LiveStepUsage {
  sessionId: string;
  rootSessionId?: string;
  inputTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  currentContextTokens: number;
  turnIndex?: number;
  stepIndex?: number;
  updatedAt: number;
}

export interface TaskTraceSession {
  sessionId: string;
  botId: string;
  nodeId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  logicalLaneId: string;
  edgeKind: SessionEdgeKind;
  generationIndex: number;
  title: string | null;
  stageTag?: string | null;
  status: string;
  provider: string;
  model: string;
  turnCount: number;
  stepCount: number;
  peakContextTokens: number;
  contextWindowTokens: number;
  rolledOverTo: string | null;
  forkedFromSessionId?: string | null;
  forkedAtTurn?: number | null;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  tokens: TokenQuadrant;
  persistedTokens?: TokenQuadrant;
  liveTokens?: TokenQuadrant;
  llmMs: number;
  toolMs: number;
  approvalWaitMs: number;
  hasLiveUsage?: boolean;
  createdAt: number;
  updatedAt: number;
  closedAt?: number | null;
}

export interface TaskTraceBot {
  botId: string;
  name: string;
  slug?: string;
  nodeId: string;
  nodeName?: string;
  status: string;
  sessionCount: number;
  rolloverCount: number;
  stepCount: number;
  llmMs: number;
  toolMs: number;
  approvalWaitMs: number;
  peakContextTokens: number;
  contextWindowTokens: number;
  tokens: TokenQuadrant;
  sessions: TaskTraceSession[];
}

export interface TaskTraceEdgeRound {
  roundIndex: number;
  sessionId: string;
  fromSessionId: string;
  title: string | null;
  isContinuation: boolean;
  forkedAtTurn?: number | null;
  createdAt: number;
  status: string;
}

export interface TaskTraceEdge {
  fromBotId: string;
  toBotId: string;
  kind: "delegation" | "fork";
  roundCount: number;
  reportCount: number;
  rounds: TaskTraceEdgeRound[];
}

export type TaskTraceAnomalyCode =
  | "L2_APPROVAL_WAIT"
  | "HIGH_ROLLOVER"
  | "LONG_TOOL_RUN"
  | "SESSION_ERROR";

export interface TaskTraceAnomaly {
  code: TaskTraceAnomalyCode;
  sessionId: string;
  botId: string;
  waitMs?: number;
  durationMs?: number;
  rolloverCount?: number;
  toolCategory?: ToolCategory;
  message?: string;
  timestamp?: number;
}

export interface TaskTraceSummary {
  botCount: number;
  sessionCount: number;
  delegationCount: number;
  rolloverCount: number;
  stepCount: number;
  llmMs: number;
  toolMs: number;
  approvalWaitMs: number;
  tokens: TokenQuadrant;
}

export type ExternalDelegationStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type ExternalDelegationWakePolicy = "immediate" | "wait_all";

export interface ExternalDelegationRecord {
  id: string;
  parentSessionId: string;
  rootSessionId: string;
  workstreamId?: string | null;
  batchKey?: string | null;
  wakePolicy?: ExternalDelegationWakePolicy;
  targetHubLabel: string;
  targetProfile?: string | null;
  targetBotName: string;
  remoteSessionId: string;
  remoteHubUrl?: string | null;
  title: string;
  branchName?: string | null;
  status: ExternalDelegationStatus;
  stepCount: number;
  summary?: string | null;
  prUrl?: string | null;
  wakeParentOnComplete: boolean;
  wakeDispatchedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
}

export interface FederationPeerSummary {
  id: string;
  label: string;
  targetProfile?: string | null;
  transport?: "http" | "relay";
  hubUrl?: string | null;
  relayUrl?: string | null;
  allowedBots: string[];
  allowedCallerBots: string[];
  dlpEnabled: boolean;
}

export interface SanitizedExternalDelegation {
  id: string;
  parentSessionId: string;
  rootSessionId: string;
  workstreamId?: string | null;
  batchKey?: string | null;
  targetHubLabel: string;
  targetProfile?: string | null;
  targetBotName: string;
  remoteSessionId: string;
  remoteHubUrl?: string | null;
  title: string;
  branchName?: string | null;
  status: ExternalDelegationStatus;
  stepCount: number;
  summary?: string | null;
  prUrl?: string | null;
  wakePolicy?: ExternalDelegationWakePolicy;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
}

export interface FederationDelegationsSummary {
  activeCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  totalCount: number;
}

export interface FederationDelegationsResponse {
  delegations: SanitizedExternalDelegation[];
  summary: FederationDelegationsSummary;
}

export interface FederationOverviewResponse {
  peers: FederationPeerSummary[];
  summary: FederationDelegationsSummary;
  delegations: SanitizedExternalDelegation[];
}

export interface ExternalDelegationCreateInput {
  workstreamId?: string | null;
  batchKey?: string | null;
  wakePolicy?: ExternalDelegationWakePolicy;
  targetHubLabel: string;
  targetProfile?: string | null;
  targetBotName: string;
  remoteSessionId: string;
  remoteHubUrl?: string | null;
  title: string;
  branchName?: string | null;
  status?: ExternalDelegationStatus;
  stepCount?: number;
  summary?: string | null;
  prUrl?: string | null;
  wakeParentOnComplete?: boolean;
}

export interface ExternalDelegationUpdateInput {
  title?: string;
  status?: ExternalDelegationStatus;
  stepCount?: number;
  summary?: string | null;
  branchName?: string | null;
  prUrl?: string | null;
  remoteHubUrl?: string | null;
  wakeParentOnComplete?: boolean;
}

export interface ExternalDelegationCreateResponse {
  delegation: ExternalDelegationRecord;
  externalDelegationId: string;
  callbackUrl: string;
  callbackToken: string;
}

export interface TaskTraceResponse {
  rootSessionId: string;
  workstreamId?: string;
  rootSessionIds?: string[];
  generatedAt: number;
  summary: TaskTraceSummary;
  bots: TaskTraceBot[];
  edges: TaskTraceEdge[];
  anomalies: TaskTraceAnomaly[];
  externalDelegations?: ExternalDelegationRecord[];
}

export interface RolloverChainGeneration {
  generationIndex: number;
  sessionId: string;
  botId: string;
  nodeId: string;
  edgeKind: SessionEdgeKind;
  title: string | null;
  status: string;
  provider: string;
  model: string;
  turnCount: number;
  stepCount: number;
  tokens: TokenQuadrant;
  peakContextTokens: number;
  contextWindowTokens: number;
  rolledOverTo: string | null;
  rolloverReason: string | null;
  continuityBrief: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface RolloverChainResponse {
  logicalLaneId: string;
  currentSessionId: string;
  latestSessionId: string;
  rolloverCount: number;
  generations: RolloverChainGeneration[];
}

export interface ObservatoryUnpricedTokens {
  uncachedInput: number;
  cachedInput: number;
  output: number;
}

export interface ObservatoryDailyUsage {
  date: string;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  grossInput: number;
  steps: number;
  sessions: number;
  estimatedCostUsd?: number | null;
  knownCostUsd?: number | null;
  costCoverageRatio?: number;
  unpricedTokens?: ObservatoryUnpricedTokens;
}

export interface ObservatoryBotUsage {
  botId: string;
  name: string;
  slug: string;
  sessionCount: number;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  grossInput: number;
  cacheHitRatio: number;
  weightedCostUnits: number;
  estimatedCostUsd?: number | null;
  knownCostUsd?: number | null;
  costCoverageRatio?: number;
  unpricedTokens?: ObservatoryUnpricedTokens;
}

export interface ObservatoryRecentRunBot {
  botId: string;
  name: string;
}

export interface ObservatoryRecentRun {
  rootSessionId: string;
  latestSessionId: string;
  title: string | null;
  status: string;
  bots: ObservatoryRecentRunBot[];
  sessionCount: number;
  delegationCount: number;
  rolloverCount: number;
  stepCount: number;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  cacheHitRatio: number;
  hasDelegation: boolean;
  hasRollover: boolean;
  isAbnormal: boolean;
  startedAt: number;
  updatedAt: number;
}

export interface ObservatoryCategoryLatency {
  category: ObservatoryLatencyCategory;
  calls: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  errorRate: number;
}

export interface ObservatoryQueryFilter {
  range?: ObservatoryRange;
  rangeHours?: number;
  botId?: string;
}

export interface ObservatoryOverview {
  generatedAt: number;
  filters?: {
    range?: ObservatoryRange;
    rangeHours?: number;
    botId?: string;
  };
  tokens: {
    totalInput: number;
    totalCached: number;
    totalOutput: number;
    cacheHitRatio: number;
    uncachedInput?: number;
    weightedCostUnits?: number;
    estimatedCostUsd?: number | null;
    knownCostUsd?: number | null;
    costCoverageRatio?: number;
    unpricedTokens?: ObservatoryUnpricedTokens;
    unpricedModels?: string[];
  };
  sessions: { total: number; byStatus: Record<string, number> };
  jobs: { total: number; byState: Record<string, number> };
  drafts: { proposed: number; applied: number; rejected: number };
  toolStats: Array<{
    toolName: string;
    category?: string;
    calls: number;
    errors: number;
    avgDurationMs: number;
    maxDurationMs: number;
  }>;
  nodes: NodeSummary[];
  dailyUsage?: ObservatoryDailyUsage[];
  byBot?: ObservatoryBotUsage[];
  recentRuns?: ObservatoryRecentRun[];
  toolLatencyByCategory?: ObservatoryCategoryLatency[];
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk" | "meta";
  lineNo: string;
  text: string;
}

export interface SavedHubBookmark {
  id: string;
  name: string;
  hubUrl: string;
  profile?: string;
  lastConnectedAt?: number;
}

export interface PanelSizePrefs {
  sidebarPx?: number;
  inspectorPx?: number;
}

/**
 * Coalesces rapid burst triggers (e.g. durable WS events during multi-tool turns)
 * into a single invocation after `delayMs` of quiet, preventing HTTP refresh storms.
 */
export function createDebouncedScheduler(
  fn: () => void,
  delayMs = 250,
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule() {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

const HUB_URL_STORAGE_KEY = "nous_hub_base_url";
const SAVED_HUBS_STORAGE_KEY = "nous_saved_hubs_v1";
const THEME_STORAGE_KEY = "nous_cockpit_theme";
const TOKEN_STORAGE_KEY = "nous_hub_api_token";
const PANEL_SIZE_STORAGE_KEY = "nous_panel_sizes_v1";

export function loadPersistedHubUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = window.localStorage.getItem(HUB_URL_STORAGE_KEY)?.trim();
    if (val && (val.startsWith("http://") || val.startsWith("https://"))) {
      return val.replace(/\/$/, "");
    }
  } catch {
    // localStorage may be unavailable
  }
  return null;
}

export function savePersistedHubUrl(url: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url?.trim().replace(/\/$/, "");
    if (clean) {
      window.localStorage.setItem(HUB_URL_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(HUB_URL_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export function loadSavedHubs(): SavedHubBookmark[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SAVED_HUBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SavedHubBookmark =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as SavedHubBookmark).hubUrl === "string" &&
          typeof (item as SavedHubBookmark).name === "string",
      )
      .map((item) => ({
        ...item,
        hubUrl: item.hubUrl.trim().replace(/\/$/, ""),
      }));
  } catch {
    return [];
  }
}

export function saveSavedHub(
  bookmark: Omit<SavedHubBookmark, "id"> & { id?: string },
): SavedHubBookmark[] {
  const cleanUrl = bookmark.hubUrl.trim().replace(/\/$/, "");
  if (!cleanUrl) return loadSavedHubs();
  const existing = loadSavedHubs();
  const idx = existing.findIndex(
    (h) => (bookmark.id && h.id === bookmark.id) || h.hubUrl === cleanUrl,
  );
  const entry: SavedHubBookmark = {
    id: bookmark.id || (idx >= 0 ? existing[idx]!.id : `hub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
    name: bookmark.name.trim() || deriveHubDisplayName(cleanUrl),
    hubUrl: cleanUrl,
    ...(bookmark.profile ? { profile: bookmark.profile } : {}),
    lastConnectedAt: bookmark.lastConnectedAt ?? Date.now(),
  };
  const next =
    idx >= 0
      ? existing.map((item, i) => (i === idx ? { ...item, ...entry } : item))
      : [entry, ...existing].slice(0, 12);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SAVED_HUBS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}

export function removeSavedHub(idOrUrl: string): SavedHubBookmark[] {
  const clean = idOrUrl.trim().replace(/\/$/, "");
  const next = loadSavedHubs().filter((h) => h.id !== idOrUrl && h.hubUrl !== clean);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SAVED_HUBS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}

export function deriveHubDisplayName(hubUrl: string): string {
  try {
    const u = new URL(hubUrl);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      return `本机 Hub (${u.port || "8787"})`;
    }
    return u.host;
  } catch {
    return hubUrl;
  }
}

export function loadPanelSizePrefs(): PanelSizePrefs {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PANEL_SIZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PanelSizePrefs;
    return {
      ...(typeof parsed.sidebarPx === "number" && parsed.sidebarPx >= 200 && parsed.sidebarPx <= 400
        ? { sidebarPx: parsed.sidebarPx }
        : {}),
      ...(typeof parsed.inspectorPx === "number" && parsed.inspectorPx >= 320 && parsed.inspectorPx <= 900
        ? { inspectorPx: parsed.inspectorPx }
        : {}),
    };
  } catch {
    return {};
  }
}

export function savePanelSizePrefs(prefs: PanelSizePrefs): void {
  if (typeof window === "undefined") return;
  try {
    const current = loadPanelSizePrefs();
    window.localStorage.setItem(
      PANEL_SIZE_STORAGE_KEY,
      JSON.stringify({ ...current, ...prefs }),
    );
  } catch {
    // ignore
  }
}

export function resolveEffectiveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function loadPersistedThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "light";
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark" || stored === "light" || stored === "system") return stored;
  } catch {
    // ignore
  }
  return "light";
}

export function savePersistedThemePreference(pref: ThemePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // ignore
  }
}

export function loadPersistedTheme(): ResolvedTheme {
  return resolveEffectiveTheme(loadPersistedThemePreference());
}

export function savePersistedTheme(theme: ThemePreference): void {
  savePersistedThemePreference(theme);
}

export function defaultHubBaseUrl(): string {
  const saved = loadPersistedHubUrl();
  if (saved) return saved;
  if (
    typeof window !== "undefined" &&
    window.location.protocol.startsWith("http") &&
    window.location.hostname !== "tauri.localhost" &&
    window.location.hostname !== "nous-app.localhost"
  ) {
    return window.location.origin;
  }
  return "http://127.0.0.1:8787";
}

/**
 * Returns true only for plaintext HTTP over a public/non-private network.
 * Loopback (`127.0.0.1`/`localhost`), RFC1918 LAN (`10/8`, `172.16/12`, `192.168/16`),
 * Tailscale CGNAT (`100.64/10`), and HTTPS return false.
 */
export function isInsecureRemoteHttp(baseUrl: string): boolean {
  return classifyHubNetwork(baseUrl) === "public_http";
}

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HubApiError";
  }
}

let inMemoryHubToken: string | null = null;

export function getHubApiToken(): string | null {
  if (inMemoryHubToken) return inMemoryHubToken;
  if (typeof window !== "undefined") {
    try {
      const stored = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
      if (stored) {
        inMemoryHubToken = stored;
        return stored;
      }
    } catch {
      // sessionStorage may be unavailable
    }
  }
  return null;
}

export function setHubApiToken(token: string | null): void {
  const clean = token?.trim() || null;
  inMemoryHubToken = clean;
  if (typeof window !== "undefined") {
    try {
      if (clean) {
        window.sessionStorage.setItem(TOKEN_STORAGE_KEY, clean);
      } else {
        window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }
}

export function isCrossOriginHub(baseUrl: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URL(baseUrl).origin !== window.location.origin;
  } catch {
    return true;
  }
}

export function toWsUrl(baseUrl: string, path: string, token?: string | null): string {
  const clean = baseUrl.replace(/\/$/, "");
  const wsBase = clean.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  const fullPath = path.startsWith("/") ? path : `/${path}`;
  if (token?.trim()) {
    const sep = fullPath.includes("?") ? "&" : "?";
    return `${wsBase}${fullPath}${sep}token=${encodeURIComponent(token.trim())}`;
  }
  return `${wsBase}${fullPath}`;
}

/**
 * Scales browser `<canvas>` client pointer coordinates into exact remote Chrome
 * device pixels using the JPEG frame's `metadata.deviceWidth` & `deviceHeight`.
 */
export function scaleCanvasPoint(params: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  deviceWidth: number;
  deviceHeight: number;
}): { x: number; y: number } {
  if (params.rectWidth <= 0 || params.rectHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const rx = Math.max(0, Math.min(1, (params.clientX - params.rectLeft) / params.rectWidth));
  const ry = Math.max(0, Math.min(1, (params.clientY - params.rectTop) / params.rectHeight));
  return {
    x: Math.round(rx * params.deviceWidth),
    y: Math.round(ry * params.deviceHeight),
  };
}

export function parseUnifiedDiff(rawDiff: string): DiffLine[] {
  if (!rawDiff.trim()) return [];
  const lines = rawDiff.split(/\r?\n/);
  const result: DiffLine[] = [];
  let lineNum = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      const m = /\+(\d+)/.exec(line);
      lineNum = m ? Number(m[1]) - 1 : 0;
      result.push({ kind: "hunk", lineNo: "@@", text: line });
    } else if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      result.push({ kind: "meta", lineNo: "", text: line });
    } else if (line.startsWith("+")) {
      lineNum += 1;
      result.push({ kind: "add", lineNo: String(lineNum), text: line });
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", lineNo: "-", text: line });
    } else {
      lineNum += 1;
      result.push({ kind: "context", lineNo: String(lineNum), text: line });
    }
  }
  return result;
}

export interface AuthenticateHubSessionOptions {
  /**
   * Whether to persist the verified token into global in-memory/sessionStorage state.
   * Defaults to `true`. Pass `false` when probing a candidate Hub so the active Hub's
   * token is never overwritten before the switch succeeds.
   */
  persistToken?: boolean;
}

/**
 * Exchanges a Hub API token for an HttpOnly SameSite=Strict session cookie.
 * Keeps token in session memory only when talking cross-origin (e.g. Tauri desktop / dev server).
 * Returns the resolved cross-origin Bearer token (or `null` for same-origin cookie sessions).
 */
export async function authenticateHubSession(
  baseUrl: string,
  token: string,
  opts?: AuthenticateHubSessionOptions,
): Promise<string | null> {
  const clean = token.trim();
  const persistToken = opts?.persistToken ?? true;
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/auth/session`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: clean }),
  });
  if (!res.ok) {
    throw new HubApiError(
      res.status,
      res.status === 401 ? "API Token 无效，请核对后重试" : `认证失败 (HTTP ${res.status})`,
    );
  }
  const resolvedToken = isCrossOriginHub(baseUrl) ? clean : null;
  if (persistToken) {
    setHubApiToken(resolvedToken);
  }
  return resolvedToken;
}

export async function logoutHubSession(baseUrl: string): Promise<void> {
  setHubApiToken(null);
  try {
    await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/auth/session`, {
      method: "DELETE",
      credentials: "include",
    });
  } catch {
    // ignore network error on disconnect
  }
}

export interface UploadArtifactProgress {
  loaded: number;
  total: number;
  percent: number;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: string }).name === "AbortError";
}

function createAbortError(message = "Upload aborted"): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException(message, "AbortError");
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function inferClientUploadMimeType(file: Blob, filename?: string): string {
  if (file.type && file.type.trim()) return file.type.trim();
  const ext = (filename ?? "").trim().toLowerCase().split(".").pop();
  switch (ext) {
    case "mp4":
    case "m4v":
      return "video/mp4";
    case "mov":
      return "video/quicktime";
    case "webm":
      return "video/webm";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

export function formatUploadArtifactError(status: number, rawBody?: string): string {
  let parsed: { message?: string; maxBytes?: number } | null = null;
  if (rawBody) {
    try {
      parsed = JSON.parse(rawBody) as { message?: string; maxBytes?: number };
    } catch {
      parsed = null;
    }
  }
  if (status === 413) {
    const maxBytes = typeof parsed?.maxBytes === "number" && parsed.maxBytes > 0 ? parsed.maxBytes : 50 * 1024 * 1024;
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(maxBytes % (1024 * 1024) === 0 ? 0 : 1);
    return `文件超出 Hub 最大上传限制（最大 ${maxMb} MB）`;
  }
  if (parsed?.message && parsed.message.trim()) {
    return parsed.message.trim();
  }
  return `附件上传失败 (HTTP ${status})`;
}

function mapUploadArtifactResponse(
  data: {
    artifact: { id: string; mimeType: string; byteSize: number; sha256: string };
    downloadUrl?: string;
  },
  filename?: string,
): UploadedArtifactRef {
  return {
    artifactId: data.artifact.id,
    mime: data.artifact.mimeType,
    byteSize: data.artifact.byteSize,
    sha256: data.artifact.sha256,
    ...(filename ? { filename } : {}),
    ...(data.downloadUrl ? { downloadUrl: data.downloadUrl } : {}),
  };
}

export async function refreshArtifactDownloadUrl(
  baseUrl: string,
  artifactId: string,
): Promise<string | null> {
  const cleanId = artifactId.trim();
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  if (!cleanId || !cleanBase) return null;
  try {
    const data = await hubFetch<{ downloadUrl?: string }>(
      cleanBase,
      `/api/v1/artifacts/${encodeURIComponent(cleanId)}/sign`,
      { method: "GET" },
    );
    return typeof data.downloadUrl === "string" && data.downloadUrl.trim()
      ? data.downloadUrl.trim()
      : null;
  } catch {
    return null;
  }
}

export async function uploadArtifact(
  baseUrl: string,
  file: Blob,
  opts?: {
    filename?: string;
    sessionId?: string;
    onProgress?: (progress: UploadArtifactProgress) => void;
    signal?: AbortSignal;
  },
): Promise<UploadedArtifactRef> {
  if (opts?.signal?.aborted) {
    throw createAbortError();
  }
  const token = getHubApiToken();
  const url = `${baseUrl.replace(/\/$/, "")}/api/v1/artifacts`;
  const contentType = inferClientUploadMimeType(file, opts?.filename);

  if (opts?.onProgress && typeof XMLHttpRequest !== "undefined") {
    return await new Promise<UploadedArtifactRef>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const cleanup = () => {
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (!settled) {
          xhr.abort();
        }
      };

      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("content-type", contentType);
      if (opts.sessionId) {
        xhr.setRequestHeader("x-session-id", opts.sessionId);
      }
      if (token) {
        xhr.setRequestHeader("authorization", `Bearer ${token}`);
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size;
          const loaded = total > 0 ? Math.min(ev.loaded, total) : ev.loaded;
          const percent =
            total > 0 ? Math.min(100, Math.max(0, Math.round((loaded / total) * 100))) : 0;
          opts.onProgress?.({ loaded, total, percent });
        };
      }

      xhr.onabort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };

      xhr.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new HubApiError(0, "附件上传失败（网络连接中断，请重试）"));
      };

      xhr.onload = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new HubApiError(xhr.status, formatUploadArtifactError(xhr.status, xhr.responseText)));
          return;
        }
        try {
          const data = JSON.parse(xhr.responseText) as {
            artifact: { id: string; mimeType: string; byteSize: number; sha256: string };
            downloadUrl?: string;
          };
          opts.onProgress?.({ loaded: file.size, total: file.size, percent: 100 });
          resolve(mapUploadArtifactResponse(data, opts.filename));
        } catch {
          reject(new HubApiError(xhr.status, "附件上传响应解析失败"));
        }
      };

      opts.signal?.addEventListener("abort", onAbort, { once: true });
      xhr.send(file);
    });
  }

  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    signal: opts?.signal,
    headers: {
      "content-type": contentType,
      ...(opts?.sessionId ? { "x-session-id": opts.sessionId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: file,
  });
  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    throw new HubApiError(res.status, formatUploadArtifactError(res.status, rawBody));
  }
  const data = (await res.json()) as {
    artifact: { id: string; mimeType: string; byteSize: number; sha256: string };
    downloadUrl?: string;
  };
  opts?.onProgress?.({ loaded: file.size, total: file.size, percent: 100 });
  return mapUploadArtifactResponse(data, opts?.filename);
}

export interface HubFetchInit extends RequestInit {
  /**
   * Explicit Bearer token override for isolated cross-Hub probing.
   * - `undefined`: uses the active global `getHubApiToken()`.
   * - `null`: explicitly omits the `Authorization` header (never leaks global token).
   * - `string`: sends this exact token verbatim without mutating global token state.
   */
  explicitToken?: string | null;
}

export async function hubFetch<T>(
  baseUrl: string,
  path: string,
  init?: HubFetchInit,
): Promise<T> {
  const { explicitToken, ...fetchInit } = init ?? {};
  const token =
    explicitToken !== undefined ? explicitToken?.trim() || null : getHubApiToken();
  const hasBody = fetchInit.body !== undefined && fetchInit.body !== null;
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    ...fetchInit,
    credentials: "include",
    headers: {
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(fetchInit.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errObj = (json && typeof json === "object" && !Array.isArray(json)
      ? json
      : {}) as Record<string, unknown> & { message?: string; error?: string };
    throw new HubApiError(
      res.status,
      typeof errObj.message === "string"
        ? errObj.message
        : typeof errObj.error === "string"
          ? errObj.error
          : `HTTP ${res.status}`,
      typeof errObj.error === "string" ? errObj.error : undefined,
      errObj,
    );
  }
  return json as T;
}

export function formatPlatformShort(platform: string): string {
  if (platform === "darwin") return "Mac";
  if (platform === "win32") return "Win";
  return "Linux";
}

export function formatPlatformFull(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  return "Linux";
}

/**
 * Formats a node label cleanly without redundant nested parentheses (P2-9):
 * e.g. `"MacBook Pro (dev_mac)"` on `darwin` -> `"MacBook Pro · macOS"`.
 */
export function formatNodeDisplay(
  node: Pick<NodeSummary, "name" | "platform"> & { id?: string },
): string {
  let cleanName = node.name.trim();
  if (node.id) {
    const idSuffix = `(${node.id})`;
    if (cleanName.endsWith(idSuffix) && cleanName.length > idSuffix.length + 1) {
      cleanName = cleanName.slice(0, -idSuffix.length).trim();
    }
  }
  // Strip redundant trailing platform tag or slug parenthetical like "(host_mac)" / "(Mac)"
  cleanName =
    cleanName
      .replace(/\s*\((?:Mac|macOS|Win|Windows|Linux|[a-z0-9][a-z0-9._-]{1,32})\)\s*$/i, "")
      .trim() || node.name.trim();
  return `${cleanName} · ${formatPlatformFull(node.platform)}`;
}

/**
 * Produces a clean human-readable display title for a session (P0-10),
 * never falling back to a misleading "新对话" when turns already exist.
 */
export function getSessionDisplayTitle(
  session: Pick<SessionSummary, "id" | "title" | "firstUserPreview" | "branchName" | "turnCount">,
  botName?: string,
): string {
  const rawTitle = session.title?.trim();
  if (rawTitle) {
    const cleaned = sanitizeSessionTitle(rawTitle);
    if (cleaned) return cleaned;
  }
  const rawPreview = session.firstUserPreview?.trim();
  if (rawPreview) {
    const cleaned = sanitizeSessionTitle(rawPreview);
    if (cleaned) {
      return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned;
    }
  }
  if (session.branchName?.trim()) return session.branchName.trim();
  if (session.turnCount === 0) return botName ? `${botName} · 新对话` : "新对话";
  return botName ? `${botName} · ${session.id.slice(0, 8)}` : session.id.slice(0, 12);
}

export function formatRelativeTime(ts: number, now?: number): string {
  return formatRelativeTimeCore(ts, now);
}

export function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

// =========================================================================
// Workstream & Plan B 2-State Permission Helpers
// =========================================================================

export const WORKSTREAM_BRIEF_MAX_BYTES = 8 * 1024;
export const WORKSTREAM_DOC_MAX_BYTES = 64 * 1024;
export const WORKSTREAM_CLOSURE_MAX_BYTES = 8 * 1024;
export const WORKSTREAM_DOC_SLUG_RE = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/;

export const WORKSTREAM_STAGE_PRESETS = ["调研", "方案", "开发", "修Bug", "Review", "测试"] as const;

const utf8TextEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8TextEncoder.encode(text).byteLength;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export type PermissionCapability = "L0" | "L1";

/**
 * Plan B 2-state permission capability normalization:
 * - `"L0"` stays read-only (`"L0"`).
 * - `"L1"` and legacy `"L2"` both converge to `"L1"` (read/write, L2 high-risk always requires approval).
 */
export function normalizePermissionCapability(policy?: string | null): PermissionCapability {
  return policy?.trim().toUpperCase() === "L0" ? "L0" : "L1";
}

export function formatPermissionBadge(policy?: string | null): {
  level: PermissionCapability;
  shortLabel: string;
  fullLabel: string;
  isLegacyL2: boolean;
} {
  const raw = policy?.trim().toUpperCase() ?? "L1";
  if (raw === "L0") {
    return {
      level: "L0",
      shortLabel: "L0 只读",
      fullLabel: "L0 · 只读（禁止写文件/执行命令）",
      isLegacyL2: false,
    };
  }
  return {
    level: "L1",
    shortLabel: "L1 可读写",
    fullLabel: "L1 · 可读写（高危操作强制审批）",
    isLegacyL2: raw === "L2",
  };
}

export function parseWorkstreamTags(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const clean = part.trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    tags.push(clean);
    if (tags.length >= 32) break;
  }
  return tags;
}

export function suggestDocSlug(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/-$/, "")
    .slice(0, 64);
  if (normalized && WORKSTREAM_DOC_SLUG_RE.test(normalized)) {
    return normalized;
  }
  return `doc-${Date.now().toString(36).slice(-4)}`;
}

export type WorktreeHealthKind = "clean" | "dirty" | "unmerged" | "offline" | "missing" | "cleaned";

export interface WorktreeHealthDisplay {
  kind: WorktreeHealthKind;
  label: string;
  badgeClass: string;
  requiresForce: boolean;
  canRemove: boolean;
  detail: string;
}

export function classifyWorktreeHealth(item: WorkstreamWorktreeHealth): WorktreeHealthDisplay {
  if (item.worktree.status === "cleaned") {
    return {
      kind: "cleaned",
      label: "已清理",
      badgeClass: "",
      requiresForce: false,
      canRemove: false,
      detail: "该 Worktree 已从磁盘清理",
    };
  }
  if (!item.nodeOnline) {
    return {
      kind: "offline",
      label: "节点离线",
      badgeClass: "ui-badge-warn",
      requiresForce: false,
      canRemove: false,
      detail: item.warning || item.error || "目标节点当前离线，无法探测 Git 状态或清理目录",
    };
  }
  if (item.error) {
    return {
      kind: "offline",
      label: "状态异常",
      badgeClass: "ui-badge-danger",
      requiresForce: true,
      canRemove: true,
      detail: item.error,
    };
  }
  const st = item.status;
  if (st?.exists === false) {
    return {
      kind: "missing",
      label: "目录已不存在",
      badgeClass: "",
      requiresForce: false,
      canRemove: true,
      detail: "磁盘目录已移除，归档可同步清理台账记录",
    };
  }
  if (st && !st.clean) {
    const dirtyTotal = st.stagedCount + st.unstagedCount + st.untrackedCount;
    return {
      kind: "dirty",
      label: `未提交改动 (${dirtyTotal})`,
      badgeClass: "ui-badge-danger",
      requiresForce: true,
      canRemove: true,
      detail:
        item.warning ||
        `存在 ${dirtyTotal} 处未提交改动（已暂存 ${st.stagedCount} · 未暂存 ${st.unstagedCount} · 未跟踪 ${st.untrackedCount}），强制删除将永久丢弃！`,
    };
  }
  if (
    st &&
    (st.mergedIntoBase === false ||
      (typeof st.aheadOfBase === "number" && st.aheadOfBase > 0))
  ) {
    const aheadCount = st.aheadOfBase ?? st.ahead;
    return {
      kind: "unmerged",
      label: aheadCount > 0 ? `未合入 (${aheadCount} 提交)` : "未合入基线",
      badgeClass: "ui-badge-danger",
      requiresForce: true,
      canRemove: true,
      detail:
        item.warning ||
        `当前分支相对 ${item.worktree.baseRef || "基线"} 仍有未合入提交，删除目录前请确认代码已合入或推送。`,
    };
  }
  if (!item.safeToRemove) {
    return {
      kind: "unmerged",
      label: "需强制确认",
      badgeClass: "ui-badge-danger",
      requiresForce: true,
      canRemove: true,
      detail: item.warning || "该 Worktree 未通过安全检查，删除需显式确认。",
    };
  }
  return {
    kind: "clean",
    label: "干净可回收",
    badgeClass: "ui-badge-ok",
    requiresForce: false,
    canRemove: true,
    detail: "工作区干净且无未合入风险，可安全回收。",
  };
}

export interface DraftReviewResponse {
  status?: string;
  commitOid?: string;
  appliedScope?: "bot" | "global";
  targetBotSlug?: string | null;
  error?: string;
}

export function formatDraftReviewFeedback(params: {
  approve: boolean;
  requestedScope?: "bot" | "global";
  res?: DraftReviewResponse;
}): { variant: "success" | "warning"; message: string } {
  if (!params.approve) {
    return { variant: "success", message: "已驳回知识提案" };
  }
  const oidSuffix = params.res?.commitOid ? ` (${params.res.commitOid.slice(0, 7)})` : "";
  const effectiveScope = params.res?.appliedScope ?? params.requestedScope;
  if (params.requestedScope === "bot" && params.res?.appliedScope === "global") {
    return {
      variant: "warning",
      message: `来源 Bot 或会话已不存在，提案已自动回退归入全局知识库${oidSuffix}`,
    };
  }
  if (effectiveScope === "global") {
    return {
      variant: "success",
      message: `提案已批准并提升至全局知识库${oidSuffix}`,
    };
  }
  if (effectiveScope === "bot") {
    const botHint = params.res?.targetBotSlug ? ` (${params.res.targetBotSlug})` : "";
    return {
      variant: "success",
      message: `提案已批准并归入该 Bot 私有库${botHint}${oidSuffix}`,
    };
  }
  if (params.res?.commitOid) {
    return {
      variant: "success",
      message: `提案已批准并提交知识仓 Git${oidSuffix}`,
    };
  }
  if (params.res?.status) {
    return {
      variant: "success",
      message: `提案状态：${params.res.status}`,
    };
  }
  return {
    variant: "success",
    message: "提案已批准并提交知识仓 Git",
  };
}

// =========================================================================
// v0.7.2 Typed Hub REST Client Helpers
// =========================================================================

export async function fetchSessionEvents(
  hubUrl: string,
  sessionId: string,
  opts?: {
    tail?: number;
    beforeSeq?: number;
    turnsLimit?: number;
    maxEvents?: number;
    signal?: AbortSignal;
  },
): Promise<SessionEventsResponse> {
  const qs = new URLSearchParams();
  if (typeof opts?.tail === "number" && Number.isFinite(opts.tail) && opts.tail > 0) {
    qs.set("tail", String(Math.floor(opts.tail)));
  }
  if (typeof opts?.beforeSeq === "number" && Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0) {
    qs.set("beforeSeq", String(Math.floor(opts.beforeSeq)));
  }
  if (typeof opts?.turnsLimit === "number" && Number.isFinite(opts.turnsLimit) && opts.turnsLimit > 0) {
    qs.set("turnsLimit", String(Math.floor(opts.turnsLimit)));
  }
  if (typeof opts?.maxEvents === "number" && Number.isFinite(opts.maxEvents) && opts.maxEvents > 0) {
    qs.set("maxEvents", String(Math.floor(opts.maxEvents)));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<SessionEventsResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/events${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

/**
 * Single-RTT session hydration (`GET /api/v1/sessions/:id/hydrate`).
 * Falls back cleanly in callers on HTTP 404 when talking to an older Hub.
 */
export async function fetchSessionHydrate(
  hubUrl: string,
  sessionId: string,
  opts?: { tail?: number; turnsLimit?: number; maxEvents?: number; signal?: AbortSignal },
): Promise<SessionHydrateResponse> {
  const qs = new URLSearchParams();
  if (typeof opts?.tail === "number" && Number.isFinite(opts.tail) && opts.tail > 0) {
    qs.set("tail", String(Math.floor(opts.tail)));
  }
  if (typeof opts?.turnsLimit === "number" && Number.isFinite(opts.turnsLimit) && opts.turnsLimit > 0) {
    qs.set("turnsLimit", String(Math.floor(opts.turnsLimit)));
  }
  if (typeof opts?.maxEvents === "number" && Number.isFinite(opts.maxEvents) && opts.maxEvents > 0) {
    qs.set("maxEvents", String(Math.floor(opts.maxEvents)));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<SessionHydrateResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/hydrate${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

/**
 * Monotonic incremental delta sync (`GET /api/v1/sync/delta?afterSyncSeq=...`).
 */
export async function fetchSyncDelta(
  hubUrl: string,
  afterSyncSeq: number,
  opts?: { limit?: number; signal?: AbortSignal },
): Promise<SyncDeltaResponse> {
  const qs = new URLSearchParams();
  qs.set("afterSyncSeq", String(Math.max(0, Math.floor(afterSyncSeq))));
  if (typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
    qs.set("limit", String(Math.min(500, Math.max(1, Math.floor(opts.limit)))));
  }
  return await hubFetch<SyncDeltaResponse>(
    hubUrl,
    `/api/v1/sync/delta?${qs.toString()}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchSessionSubagents(
  hubUrl: string,
  sessionId: string,
  opts?: { turnIndex?: number; signal?: AbortSignal },
): Promise<SessionSubagentsResponse> {
  const qs = new URLSearchParams();
  if (typeof opts?.turnIndex === "number" && Number.isFinite(opts.turnIndex) && opts.turnIndex >= 0) {
    qs.set("turnIndex", String(Math.floor(opts.turnIndex)));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<SessionSubagentsResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchSubagentEvents(
  hubUrl: string,
  sessionId: string,
  subagentId: string,
  opts?: {
    onlyErrors?: boolean;
    limit?: number;
    beforeSeq?: number;
    afterSeq?: number;
    tail?: number;
    signal?: AbortSignal;
  },
): Promise<SubagentEventsResponse> {
  const qs = new URLSearchParams();
  if (opts?.onlyErrors !== undefined) {
    qs.set("onlyErrors", opts.onlyErrors ? "1" : "0");
  }
  if (typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
    qs.set("limit", String(Math.floor(opts.limit)));
  }
  if (typeof opts?.beforeSeq === "number" && Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0) {
    qs.set("beforeSeq", String(Math.floor(opts.beforeSeq)));
  }
  if (typeof opts?.afterSeq === "number" && Number.isFinite(opts.afterSeq) && opts.afterSeq > 0) {
    qs.set("afterSeq", String(Math.floor(opts.afterSeq)));
  }
  if (typeof opts?.tail === "number" && Number.isFinite(opts.tail) && opts.tail > 0) {
    qs.set("tail", String(Math.floor(opts.tail)));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<SubagentEventsResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}/events${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchRepoTree(
  hubUrl: string,
  nodeId: string,
  cwd: string,
  path?: string,
  opts?: { maxEntries?: number; signal?: AbortSignal },
): Promise<RepoDirListing> {
  const qs = new URLSearchParams();
  qs.set("cwd", cwd);
  if (path && path.trim()) {
    qs.set("path", path.trim());
  }
  if (typeof opts?.maxEntries === "number" && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0) {
    qs.set("maxEntries", String(Math.floor(opts.maxEntries)));
  }
  return await hubFetch<RepoDirListing>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/files/tree?${qs.toString()}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchRepoFile(
  hubUrl: string,
  nodeId: string,
  cwd: string,
  path: string,
  opts?: { maxBytes?: number; signal?: AbortSignal },
): Promise<RepoFileContent> {
  const qs = new URLSearchParams();
  qs.set("cwd", cwd);
  qs.set("path", path);
  if (typeof opts?.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0) {
    qs.set("maxBytes", String(Math.floor(opts.maxBytes)));
  }
  return await hubFetch<RepoFileContent>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/files/content?${qs.toString()}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

// ============================================================================
// Wave B1: Universal Node-Wide / Session-Scoped File Preview & External Open
// ============================================================================

export type FilePreviewKind = "markdown" | "text" | "image" | "pdf" | "binary";

export interface FilePreviewResponse {
  nodeId?: string;
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  mimeType: string;
  language?: string;
  size: number;
  mtimeMs?: number;
  truncated: boolean;
  tooLarge: boolean;
  maxBytes: number;
  lineCount?: number;
  content?: string;
  rawUrl?: string;
}

export interface FileOpenExternalResult {
  ok: boolean;
  opened: boolean;
  path: string;
  app: "vscode" | "default";
  command?: string;
  reason?: string;
  message?: string;
}

export interface FilePreviewTarget {
  nodeId?: string | null;
  sessionId?: string | null;
}

function buildFilePreviewEndpointPath(
  target: FilePreviewTarget,
  action: "preview" | "raw" | "open",
): string {
  if (target.sessionId?.trim()) {
    return `/api/v1/sessions/${encodeURIComponent(target.sessionId.trim())}/files/${action}`;
  }
  if (target.nodeId?.trim()) {
    return `/api/v1/nodes/${encodeURIComponent(target.nodeId.trim())}/files/${action}`;
  }
  throw new HubApiError(400, "缺少目标节点或会话 ID，无法预览文件", "MISSING_TARGET");
}

export async function fetchFilePreview(
  hubUrl: string,
  target: FilePreviewTarget,
  path: string,
  opts?: { cwd?: string | null; signal?: AbortSignal },
): Promise<FilePreviewResponse> {
  const qs = new URLSearchParams();
  qs.set("path", path);
  if (opts?.cwd?.trim()) {
    qs.set("cwd", opts.cwd.trim());
  }
  const endpoint = buildFilePreviewEndpointPath(target, "preview");
  return await hubFetch<FilePreviewResponse>(
    hubUrl,
    `${endpoint}?${qs.toString()}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchFilePreviewRawBlob(
  hubUrl: string,
  target: FilePreviewTarget,
  path: string,
  opts?: { cwd?: string | null; download?: boolean; signal?: AbortSignal },
): Promise<{ blob: Blob; contentType: string }> {
  const qs = new URLSearchParams();
  qs.set("path", path);
  if (opts?.cwd?.trim()) {
    qs.set("cwd", opts.cwd.trim());
  }
  if (opts?.download) {
    qs.set("download", "1");
  }
  const endpoint = buildFilePreviewEndpointPath(target, "raw");
  const token = getHubApiToken();
  const res = await fetch(`${hubUrl.replace(/\/$/, "")}${endpoint}?${qs.toString()}`, {
    method: "GET",
    credentials: "include",
    signal: opts?.signal,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    let errMsg = `读取文件失败 (HTTP ${res.status})`;
    let errCode: string | undefined;
    try {
      const payload = (await res.json()) as { error?: string; message?: string };
      if (payload.message) errMsg = payload.message;
      if (payload.error) errCode = payload.error;
    } catch {
      // ignore non-json error body
    }
    throw new HubApiError(res.status, errMsg, errCode);
  }
  const blob = await res.blob();
  const contentType = res.headers.get("content-type") ?? blob.type ?? "application/octet-stream";
  return { blob, contentType };
}

export async function openFileInExternalApp(
  hubUrl: string,
  target: FilePreviewTarget,
  body: {
    path: string;
    cwd?: string | null;
    app: "vscode" | "default";
    line?: number;
    column?: number;
  },
): Promise<FileOpenExternalResult> {
  const endpoint = buildFilePreviewEndpointPath(target, "open");
  return await hubFetch<FileOpenExternalResult>(hubUrl, endpoint, {
    method: "POST",
    body: JSON.stringify({
      path: body.path,
      ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
      app: body.app,
      ...(body.line !== undefined ? { line: body.line } : {}),
      ...(body.column !== undefined ? { column: body.column } : {}),
    }),
  });
}

export async function deleteNode(
  hubUrl: string,
  nodeId: string,
  force?: boolean,
): Promise<{ ok?: boolean; deleted?: boolean; nodeId?: string }> {
  const suffix = force ? "?force=true" : "";
  return await hubFetch<{ ok?: boolean; deleted?: boolean; nodeId?: string }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}${suffix}`,
    { method: "DELETE" },
  );
}

export interface HubBootstrapPayload {
  authenticated: boolean;
  webBundleId?: string | null;
  latestSyncSeq?: number;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload;
}

/**
 * Fetches core Hub cockpit state in a single HTTP round-trip (`GET /api/v1/bootstrap`).
 * Falls back cleanly to legacy parallel endpoints when talking to older Hub servers (< v0.7.4)
 * returning HTTP 404.
 */
export async function fetchHubBootstrap(
  baseUrl: string,
  init?: HubFetchInit,
): Promise<HubBootstrapPayload> {
  try {
    return await hubFetch<HubBootstrapPayload>(baseUrl, "/api/v1/bootstrap", init);
  } catch (err) {
    if (err instanceof HubApiError && err.status === 404) {
      const [nRes, bRes, sRes, pRes, wRes, iRes] = await Promise.all([
        hubFetch<{ nodes: NodeSummary[] }>(baseUrl, "/api/v1/nodes", init),
        hubFetch<{ bots: BotSummary[] }>(baseUrl, "/api/v1/bots", init),
        hubFetch<{ sessions: SessionSummary[] }>(baseUrl, "/api/v1/sessions", init),
        hubFetch<{ projects: ProjectSummary[] }>(baseUrl, "/api/v1/projects", init),
        hubFetch<{ workstreams: WorkstreamSummary[] }>(
          baseUrl,
          "/api/v1/workstreams?status=all",
          init,
        ).catch(() => ({ workstreams: [] as WorkstreamSummary[] })),
        hubFetch<InboxPayload>(baseUrl, "/api/v1/inbox", init),
      ]);
      return {
        authenticated: true,
        nodes: nRes.nodes,
        bots: bRes.bots,
        sessions: sRes.sessions,
        projects: pRes.projects,
        workstreams: wRes.workstreams ?? [],
        inbox: iRes,
      };
    }
    throw err;
  }
}

export async function dismissFailedJob(
  hubUrl: string,
  jobId: string,
): Promise<{ ok?: boolean; dismissed?: boolean; jobId?: string }> {
  return await hubFetch<{ ok?: boolean; dismissed?: boolean; jobId?: string }>(
    hubUrl,
    `/api/v1/jobs/${encodeURIComponent(jobId)}/dismiss`,
    { method: "POST" },
  );
}

export async function retryFailedJob(
  hubUrl: string,
  jobId: string,
): Promise<{ ok: boolean; jobId: string; sessionId: string; runId?: string; retriedVia?: string }> {
  return await hubFetch<{
    ok: boolean;
    jobId: string;
    sessionId: string;
    runId?: string;
    retriedVia?: string;
  }>(hubUrl, `/api/v1/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: "POST",
  });
}

export async function dismissFailedJobs(
  hubUrl: string,
  jobIds?: string[],
): Promise<{ ok?: boolean; dismissedCount?: number }> {
  return await hubFetch<{ ok?: boolean; dismissedCount?: number }>(
    hubUrl,
    "/api/v1/jobs/dismiss-failed",
    {
      method: "POST",
      body: JSON.stringify(Array.isArray(jobIds) ? { jobIds } : {}),
    },
  );
}

export async function dismissOfflineNode(
  hubUrl: string,
  nodeId: string,
): Promise<{ ok?: boolean; nodeId?: string; dismissedAt?: number }> {
  return await hubFetch<{ ok?: boolean; nodeId?: string; dismissedAt?: number }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/dismiss-offline`,
    { method: "POST" },
  );
}

export async function generateWorkstreamClosureSummary(
  hubUrl: string,
  workstreamId: string,
  opts?: { mode?: "auto" | "bot" | "deterministic" },
): Promise<GenerateWorkstreamClosureSummaryResponse> {
  return await hubFetch<GenerateWorkstreamClosureSummaryResponse>(
    hubUrl,
    `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/generate-closure-summary`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export async function bindSessionToWorkstream(
  hubUrl: string,
  workstreamId: string,
  sessionId: string,
  includeSubtree?: boolean,
): Promise<BindSessionToWorkstreamResponse> {
  return await hubFetch<BindSessionToWorkstreamResponse>(
    hubUrl,
    `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions/bind`,
    {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        ...(includeSubtree !== undefined ? { includeSubtree } : {}),
      }),
    },
  );
}

export async function fetchTaskTrace(
  hubUrl: string,
  rootSessionId: string,
  opts?: { signal?: AbortSignal },
): Promise<TaskTraceResponse> {
  return await hubFetch<TaskTraceResponse>(
    hubUrl,
    `/api/v1/traces/${encodeURIComponent(rootSessionId)}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchWorkstreamTrace(
  hubUrl: string,
  workstreamId: string,
  opts?: { signal?: AbortSignal },
): Promise<TaskTraceResponse> {
  return await hubFetch<TaskTraceResponse>(
    hubUrl,
    `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/trace`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchSessionRolloverChain(
  hubUrl: string,
  sessionId: string,
  opts?: { signal?: AbortSignal },
): Promise<RolloverChainResponse> {
  return await hubFetch<RolloverChainResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/rollover-chain`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchSessionExternalDelegations(
  hubUrl: string,
  sessionId: string,
  opts?: { scope?: "session" | "root"; signal?: AbortSignal },
): Promise<{ externalDelegations: ExternalDelegationRecord[] }> {
  const qs = opts?.scope ? `?scope=${encodeURIComponent(opts.scope)}` : "";
  return await hubFetch<{ externalDelegations: ExternalDelegationRecord[] }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/external-delegations${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function createSessionExternalDelegation(
  hubUrl: string,
  sessionId: string,
  input: ExternalDelegationCreateInput,
): Promise<ExternalDelegationCreateResponse> {
  return await hubFetch<ExternalDelegationCreateResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/external-delegations`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function updateExternalDelegation(
  hubUrl: string,
  id: string,
  patch: ExternalDelegationUpdateInput,
): Promise<{ delegation: ExternalDelegationRecord; wokeParent?: boolean; wokeSessionId?: string }> {
  return await hubFetch<{
    delegation: ExternalDelegationRecord;
    wokeParent?: boolean;
    wokeSessionId?: string;
  }>(hubUrl, `/api/v1/external-delegations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function fetchObservatory(
  hubUrl: string,
  opts?: {
    range?: ObservatoryRange;
    rangeHours?: number;
    botId?: string;
    signal?: AbortSignal;
  },
): Promise<ObservatoryOverview> {
  const qs = new URLSearchParams();
  if (opts?.range && opts.range !== "all") {
    qs.set("range", opts.range);
  }
  if (typeof opts?.rangeHours === "number" && Number.isFinite(opts.rangeHours) && opts.rangeHours > 0) {
    qs.set("rangeHours", String(opts.rangeHours));
  }
  if (opts?.botId && opts.botId.trim()) {
    qs.set("botId", opts.botId.trim());
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<ObservatoryOverview>(
    hubUrl,
    `/api/v1/observatory${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchLatestUpdate(
  hubUrl: string,
  endpoint?: string | null,
  opts?: { force?: boolean; signal?: AbortSignal },
): Promise<LatestUpdateFeedResponse> {
  const qs = new URLSearchParams();
  if (opts?.force) {
    qs.set("force", "1");
  }
  if (endpoint && endpoint.trim()) {
    qs.set("endpoint", endpoint.trim());
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<LatestUpdateFeedResponse>(
    hubUrl,
    `/api/v1/updates/latest${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

// =========================================================================
// v0.7.3 PR-2: Browser Takeover Center, Profile Meta, Tabs & Doctor Sync APIs
// =========================================================================

export async function fetchBrowserTakeovers(
  hubUrl: string,
  filter?: {
    status?: "open" | "all" | BrowserTakeoverStatus;
    sessionId?: string;
    nodeId?: string;
    profileId?: string;
    signal?: AbortSignal;
  },
): Promise<{ takeovers: BrowserTakeoverRecord[] }> {
  const qs = new URLSearchParams();
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
  if (filter?.nodeId) qs.set("nodeId", filter.nodeId);
  if (filter?.profileId) qs.set("profileId", filter.profileId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ takeovers: BrowserTakeoverRecord[] }>(
    hubUrl,
    `/api/v1/browser/takeovers${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function createBrowserTakeover(
  hubUrl: string,
  body: {
    sessionId: string;
    nodeId?: string;
    profileId: string;
    leaseId?: string;
    reason?: string;
    hintUrl?: string;
    origin?: BrowserTakeoverOrigin;
  },
): Promise<{ takeover: BrowserTakeoverRecord }> {
  return await hubFetch<{ takeover: BrowserTakeoverRecord }>(
    hubUrl,
    "/api/v1/browser/takeovers",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function claimBrowserTakeover(
  hubUrl: string,
  takeoverId: string,
): Promise<{ takeover: BrowserTakeoverRecord }> {
  return await hubFetch<{ takeover: BrowserTakeoverRecord }>(
    hubUrl,
    `/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/claim`,
    { method: "POST" },
  );
}

export async function completeBrowserTakeover(
  hubUrl: string,
  takeoverId: string,
  body?: {
    runSsoProbe?: boolean;
    checkUrl?: string;
    loginUrlPattern?: string;
    note?: string;
  },
): Promise<{
  ok: boolean;
  takeover: BrowserTakeoverRecord;
  resumed?: boolean;
  sso?: BrowserSsoHealth;
}> {
  return await hubFetch<{
    ok: boolean;
    takeover: BrowserTakeoverRecord;
    resumed?: boolean;
    sso?: BrowserSsoHealth;
  }>(
    hubUrl,
    `/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/complete`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

export async function cancelBrowserTakeover(
  hubUrl: string,
  takeoverId: string,
  body?: { reason?: string },
): Promise<{
  ok: boolean;
  takeover: BrowserTakeoverRecord;
  resumed?: boolean;
}> {
  return await hubFetch<{
    ok: boolean;
    takeover: BrowserTakeoverRecord;
    resumed?: boolean;
  }>(
    hubUrl,
    `/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/cancel`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

export async function fetchDecisions(
  hubUrl: string,
  filter?: {
    status?: DecisionStatus | "all";
    sessionId?: string;
    botId?: string;
    signal?: AbortSignal;
  },
): Promise<{ decisions: DecisionRequestRecord[] }> {
  const qs = new URLSearchParams();
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
  if (filter?.botId) qs.set("botId", filter.botId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ decisions: DecisionRequestRecord[] }>(
    hubUrl,
    `/api/v1/decisions${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function answerDecision(
  hubUrl: string,
  decisionId: string,
  body: {
    selectedOptionIds?: string[];
    customText?: string;
    answeredBy?: string;
    skipGrantBundle?: boolean;
  },
): Promise<{
  ok: boolean;
  decision: DecisionRequestRecord;
  resumed: boolean;
  mintedGrants?: ApprovalGrantRecord[];
  supersededReason?: string;
}> {
  return await hubFetch<{
    ok: boolean;
    decision: DecisionRequestRecord;
    resumed: boolean;
    mintedGrants?: ApprovalGrantRecord[];
    supersededReason?: string;
  }>(hubUrl, `/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function dismissDecision(
  hubUrl: string,
  decisionId: string,
  body?: { reason?: string; dismissedBy?: string },
): Promise<{
  ok: boolean;
  decision: DecisionRequestRecord;
  resumed: boolean;
}> {
  return await hubFetch<{
    ok: boolean;
    decision: DecisionRequestRecord;
    resumed: boolean;
  }>(hubUrl, `/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  });
}

export async function fetchNodeBrowserProfiles(
  hubUrl: string,
  nodeId: string,
  opts?: { signal?: AbortSignal },
): Promise<{ profiles: BrowserProfileSummary[] }> {
  return await hubFetch<{ profiles: BrowserProfileSummary[] }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchNodeBrowserTabs(
  hubUrl: string,
  nodeId: string,
  profileId: string,
  opts?: { signal?: AbortSignal },
): Promise<{ profileId: string; daemonRunning: boolean; tabs: BrowserTabInfo[] }> {
  return await hubFetch<{ profileId: string; daemonRunning: boolean; tabs: BrowserTabInfo[] }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(profileId)}/tabs`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function focusNodeBrowserTab(
  hubUrl: string,
  nodeId: string,
  params: { profileId: string; target: string },
): Promise<{ profileId: string; target: string; focused?: boolean }> {
  return await hubFetch<{ profileId: string; target: string; focused?: boolean }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/focus`,
    {
      method: "POST",
      body: JSON.stringify(params),
    },
  );
}

export async function closeNodeBrowserTab(
  hubUrl: string,
  nodeId: string,
  params: { profileId: string; target: string },
): Promise<{ profileId: string; target: string; closed?: boolean; releasedLeaseId?: string }> {
  return await hubFetch<{ profileId: string; target: string; closed?: boolean; releasedLeaseId?: string }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/close`,
    {
      method: "POST",
      body: JSON.stringify(params),
    },
  );
}

export async function navigateNodeBrowser(
  hubUrl: string,
  nodeId: string,
  params: {
    profileId: string;
    leaseId?: string;
    action: "open" | "back" | "forward" | "reload";
    url?: string;
  },
): Promise<{ profileId: string; action: string; url?: string; output?: string }> {
  return await hubFetch<{ profileId: string; action: string; url?: string; output?: string }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/navigate`,
    {
      method: "POST",
      body: JSON.stringify(params),
    },
  );
}

export async function upsertNodeBrowserProfileMeta(
  hubUrl: string,
  nodeId: string,
  profileId: string,
  meta: BrowserProfileMetaUpsert,
): Promise<{ meta: BrowserProfileMeta }> {
  return await hubFetch<{ meta: BrowserProfileMeta }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(profileId)}/meta`,
    {
      method: "PUT",
      body: JSON.stringify(meta),
    },
  );
}

export async function runNodeDoctor(
  hubUrl: string,
  nodeId: string,
): Promise<{
  ok: boolean;
  report: NodeDoctorReport;
  capabilities?: NodeSummary["capabilities"];
}> {
  return await hubFetch<{
    ok: boolean;
    report: NodeDoctorReport;
    capabilities?: NodeSummary["capabilities"];
  }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/doctor`,
    {
      method: "POST",
    },
  );
}

export async function syncNodeDoctor(
  hubUrl: string,
  nodeId: string,
  params: { scope: "browser" | "all"; dryRun?: boolean } = { scope: "browser", dryRun: false },
): Promise<{
  ok: boolean;
  report: NodeDoctorSyncResult;
  capabilities?: NodeSummary["capabilities"];
}> {
  return await hubFetch<{
    ok: boolean;
    report: NodeDoctorSyncResult;
    capabilities?: NodeSummary["capabilities"];
  }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/doctor/sync`,
    {
      method: "POST",
      body: JSON.stringify(params),
    },
  );
}

// ---------- Wave 2A: Provider Auto-Failover & ACP Extension Types / Helpers ----------

export type FailoverErrorClass =
  | "rate_limit"
  | "quota_exhausted"
  | "auth_expired"
  | "service_unavailable"
  | "provider_timeout"
  | "process_crash"
  | "user_abort"
  | "permission_denied"
  | "policy_blocked"
  | "invalid_request"
  | "unknown";

export interface FallbackProviderTarget {
  provider: string;
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  priority?: number;
}

export interface FailoverPolicy {
  enabled: boolean;
  maxFailoversPerTurn: number;
  cooldownMs: number;
  failureThreshold: number;
  retryableClasses: FailoverErrorClass[];
}

export type CircuitBreakerState = "closed" | "open" | "half_open";

export interface ProviderHealthEntry {
  nodeId: string;
  provider: string;
  model: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  lastErrorClass?: FailoverErrorClass | null;
  lastErrorMessage?: string | null;
  lastFailureAt?: number | null;
  lastSuccessAt?: number | null;
  openedAt?: number | null;
  nextRetryAt?: number | null;
}

export interface ProviderHealthResponse {
  providers: ProviderHealthEntry[];
  generatedAt: number;
}

export type AcpExtensionKind = "compaction_update" | "quota_status" | "auth_status" | "vendor_ext";
export type AcpAuthStatusState = "valid" | "expiring" | "expired" | "reauth_required" | "unknown";

export interface AcpExtensionEventPayload {
  kind: AcpExtensionKind;
  method: string;
  provider?: string;
  status?: string;
  summary?: string;
  ephemeral?: boolean;
  compactionId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  quotaRemaining?: number;
  quotaLimit?: number;
  quotaResetAt?: string | number;
  quotaExhausted?: boolean;
  authState?: AcpAuthStatusState;
  data?: unknown;
  truncated?: boolean;
  timestamp: number;
}

export type ProviderFailoverMode = "same_turn_retry" | "next_turn_handoff";

export interface ProviderFailoverEventPayload {
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  toEffort?: "low" | "medium" | "high" | "xhigh";
  errorClass: FailoverErrorClass;
  reason: string;
  mode: ProviderFailoverMode;
  mutatingToolCalls: number;
  attempt: number;
  maxAttempts: number;
  timestamp: number;
}

export async function fetchProviderHealth(
  hubUrl: string,
  filter?: { nodeId?: string; provider?: string; model?: string },
): Promise<ProviderHealthResponse> {
  const qs = new URLSearchParams();
  if (filter?.nodeId) qs.set("nodeId", filter.nodeId);
  if (filter?.provider) qs.set("provider", filter.provider);
  if (filter?.model) qs.set("model", filter.model);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<ProviderHealthResponse>(hubUrl, `/api/v1/providers/health${suffix}`);
}

export async function resetProviderCircuit(
  hubUrl: string,
  filter?: { nodeId?: string; provider?: string; model?: string },
): Promise<{
  ok: true;
  resetCount: number;
  clearedKeys: string[];
  providers: ProviderHealthEntry[];
}> {
  return await hubFetch<{
    ok: true;
    resetCount: number;
    clearedKeys: string[];
    providers: ProviderHealthEntry[];
  }>(hubUrl, "/api/v1/providers/health/reset", {
    method: "POST",
    body: JSON.stringify(filter ?? {}),
  });
}

export interface SessionBroadcastModelOverride {
  provider?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
}

export type SessionRaceIsolationMode =
  | "auto_isolated"
  | "cow_clone"
  | "new_worktree"
  | "shared_readonly";

export type SessionRaceStatus = "running" | "completed" | "decided" | "archived";
export type SessionRaceLaneStatus = "active" | "eliminated" | "winner" | "failed";

export interface SessionRaceTargetPayload {
  laneId?: string;
  label?: string;
  botId: string;
  nodeId?: string;
  provider?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  worktreeMode?: SessionRaceIsolationMode;
  baseRef?: string;
}

export interface SessionRaceLaneRecord {
  raceId: string;
  laneId: string;
  laneIndex: number;
  label: string;
  blindAlias: string;
  botId: string;
  botName?: string;
  nodeId: string;
  sessionId: string;
  provider: string;
  model: string;
  effort: string;
  worktreeId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  status: SessionRaceLaneStatus;
  eliminatedAt: number | null;
  eliminatedReason: string | null;
  createdAt: number;
  sessionStatus?: string;
  derivedState?: SessionDerivedState;
  turnCount?: number;
  stepCount?: number;
  elapsedMs?: number;
  totalInputTokens?: number;
  totalCachedTokens?: number;
  totalOutputTokens?: number;
  weightedCostUnits?: number;
  pendingApprovalsCount?: number;
  errorCount?: number;
  filesChanged?: number | null;
  additions?: number | null;
  deletions?: number | null;
  latestStepPreview?: string | null;
  finalResponsePreview?: string | null;
  lastMessagePreview?: string | null;
}

export interface SessionRaceRecord {
  id: string;
  title: string;
  initialPrompt: string;
  sourceSessionId: string | null;
  sourceTurnIndex: number | null;
  parentSessionId: string | null;
  workstreamId: string | null;
  projectId: string | null;
  isolationMode: SessionRaceIsolationMode;
  blindMode: boolean;
  blindRevealedAt: number | null;
  status: SessionRaceStatus;
  winnerLaneId: string | null;
  winnerSessionId: string | null;
  createdAt: number;
  updatedAt: number;
  lanes: SessionRaceLaneRecord[];
  pendingApprovalsCount?: number;
}

export interface SessionBroadcastRequestPayload {
  botIds?: string[];
  targets?: SessionRaceTargetPayload[];
  prompt: string;
  title?: string;
  workstreamId?: string;
  projectId?: string;
  isolationMode?: SessionRaceIsolationMode;
  baseRef?: string;
  blindMode?: boolean;
  parentSessionId?: string;
  wakePolicy?: "immediate" | "wait_all" | "wait_all_or_error";
  artifacts?: Array<UploadedArtifactRef | { artifactId: string; filename?: string }>;
  modelOverrides?: Record<string, SessionBroadcastModelOverride>;
  permissionLevel?: "L0" | "L1" | "L2";
}

export interface SessionBroadcastCreatedItem {
  laneId?: string;
  label?: string;
  blindAlias?: string;
  botId: string;
  botName: string;
  sessionId: string;
  runId: string;
  jobId: string;
  status: string;
  title?: string;
  provider?: string;
  model?: string;
  effort?: string;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
}

export interface SessionBroadcastErrorItem {
  laneId?: string;
  botId: string;
  botName?: string;
  sessionId?: string;
  error: string;
  code?: string;
}

export interface SessionBroadcastResponse {
  broadcastId: string;
  raceId?: string;
  race?: SessionRaceRecord;
  batchId?: string;
  created: SessionBroadcastCreatedItem[];
  errors: SessionBroadcastErrorItem[];
}

export interface SessionRaceForkRequestPayload {
  atTurn?: number;
  title?: string;
  prompt?: string;
  targets: SessionRaceTargetPayload[];
  isolationMode?: SessionRaceIsolationMode;
  baseRef?: string;
  blindMode?: boolean;
  includeUncommitted?: boolean;
  parentSessionId?: string;
  wakePolicy?: "immediate" | "wait_all" | "wait_all_or_error";
  permissionLevel?: "L0" | "L1" | "L2";
}

export interface SessionRaceFollowupResponse {
  raceId: string;
  dispatched: Array<{
    laneId: string;
    sessionId: string;
    runId?: string;
    jobId?: string;
    status: string;
    error?: string;
  }>;
  skipped: Array<{ laneId: string; sessionId: string; reason: string }>;
  errors: Array<{ laneId: string; sessionId: string; error: string }>;
}

export interface SessionRaceLaneDiffFile {
  path: string;
  status?: string;
  additions: number;
  deletions: number;
  diff?: string;
}

export interface SessionRaceLaneDiff {
  laneId: string;
  laneIndex: number;
  label: string;
  blindAlias: string;
  sessionId: string;
  status: SessionRaceLaneStatus;
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  filesChanged: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  diff: string;
  files: SessionRaceLaneDiffFile[];
  error?: string | null;
}

export interface SessionRaceDiffsResponse {
  raceId: string;
  baseRef?: string | null;
  generatedAt: number;
  lanes: SessionRaceLaneDiff[];
}

export interface SessionRaceWinnerResponse {
  ok: true;
  race: SessionRaceRecord;
  archivedSessionIds: string[];
  cleanedWorktreeIds: string[];
  cleanupWarnings?: string[];
}

export async function broadcastSessions(
  hubUrl: string,
  payload: SessionBroadcastRequestPayload,
  opts?: { idempotencyKey?: string },
): Promise<SessionBroadcastResponse> {
  return await hubFetch<SessionBroadcastResponse>(hubUrl, "/api/v1/sessions/broadcast", {
    method: "POST",
    headers: {
      "x-caller-id": "web",
      ...(opts?.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
  });
}

export async function createRace(
  hubUrl: string,
  payload: SessionBroadcastRequestPayload,
  opts?: { idempotencyKey?: string },
): Promise<SessionBroadcastResponse> {
  return await hubFetch<SessionBroadcastResponse>(hubUrl, "/api/v1/races", {
    method: "POST",
    headers: {
      "x-caller-id": "web",
      ...(opts?.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
  });
}

export async function forkSessionToRace(
  hubUrl: string,
  sessionId: string,
  payload: SessionRaceForkRequestPayload,
): Promise<SessionBroadcastResponse> {
  return await hubFetch<SessionBroadcastResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/fork-race`,
    {
      method: "POST",
      headers: { "x-caller-id": "web" },
      body: JSON.stringify(payload),
    },
  );
}

export async function fetchRaces(
  hubUrl: string,
  opts?: {
    parentSessionId?: string;
    workstreamId?: string;
    status?: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<SessionRaceRecord[]> {
  const qs = new URLSearchParams();
  if (opts?.parentSessionId) qs.set("parentSessionId", opts.parentSessionId);
  if (opts?.workstreamId) qs.set("workstreamId", opts.workstreamId);
  if (opts?.status) qs.set("status", opts.status);
  if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await hubFetch<{ races: SessionRaceRecord[] }>(
    hubUrl,
    `/api/v1/races${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
  return Array.isArray(res.races) ? res.races : [];
}

export async function fetchRace(
  hubUrl: string,
  raceId: string,
  signal?: AbortSignal,
): Promise<SessionRaceRecord> {
  const res = await hubFetch<{ race: SessionRaceRecord }>(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}`,
    signal ? { signal } : undefined,
  );
  return res.race;
}

export async function followupRace(
  hubUrl: string,
  raceId: string,
  payload: { prompt: string; laneIds?: string[] },
): Promise<SessionRaceFollowupResponse> {
  return await hubFetch<SessionRaceFollowupResponse>(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}/followup`,
    {
      method: "POST",
      headers: { "x-caller-id": "web" },
      body: JSON.stringify(payload),
    },
  );
}

export async function eliminateRaceLane(
  hubUrl: string,
  raceId: string,
  laneId: string,
  opts?: { reason?: string; cleanupWorktree?: boolean },
): Promise<{ ok: true; race: SessionRaceRecord; cancelledActiveRun: boolean; cleanedWorktree: boolean }> {
  return await hubFetch(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}/lanes/${encodeURIComponent(laneId)}/eliminate`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export async function revealRaceBlindMode(
  hubUrl: string,
  raceId: string,
): Promise<{ ok: true; race: SessionRaceRecord }> {
  return await hubFetch(hubUrl, `/api/v1/races/${encodeURIComponent(raceId)}/reveal`, {
    method: "POST",
  });
}

export async function fetchRaceDiffs(
  hubUrl: string,
  raceId: string,
  opts?: { baseRef?: string; mode?: "working_tree" | "staged" | "vs_base"; signal?: AbortSignal },
): Promise<SessionRaceDiffsResponse> {
  const qs = new URLSearchParams();
  if (opts?.baseRef) qs.set("baseRef", opts.baseRef);
  if (opts?.mode) qs.set("mode", opts.mode);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<SessionRaceDiffsResponse>(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}/diffs${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function selectRaceWinner(
  hubUrl: string,
  raceId: string,
  payload: {
    laneId: string;
    archiveLosers?: boolean;
    cleanupLoserWorktrees?: boolean;
    revealBlind?: boolean;
  },
): Promise<SessionRaceWinnerResponse> {
  return await hubFetch<SessionRaceWinnerResponse>(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}/winner`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function fetchProviderCatalog(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<ProviderCatalogEntry[]> {
  const res = await hubFetch<{ providers?: ProviderCatalogEntry[] }>(
    hubUrl,
    "/api/v1/providers/models",
    signal ? { signal } : undefined,
  );
  return Array.isArray(res.providers) ? res.providers : [];
}

export async function fetchSidechats(
  hubUrl: string,
  parentSessionId: string,
): Promise<SidechatSummary[]> {
  const res = await hubFetch<{ sidechats: SidechatSummary[] }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(parentSessionId)}/sidechats`,
  );
  return Array.isArray(res.sidechats) ? res.sidechats : [];
}

export async function createSidechat(
  hubUrl: string,
  parentSessionId: string,
  input: {
    title?: string;
    firstQuestion?: string;
    provider?: string;
    model?: string;
    effort?: string;
    permissionMode?: SessionPermissionMode | null;
    canRun?: boolean;
  } = {},
): Promise<{ sidechat: SidechatSummary; session: SessionSummary }> {
  return hubFetch<{ sidechat: SidechatSummary; session: SessionSummary }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(parentSessionId)}/sidechats`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function updateSidechat(
  hubUrl: string,
  sidechatId: string,
  patch: {
    title?: string | null;
    permissionMode?: SessionPermissionMode | null;
    canRun?: boolean;
    closed?: boolean;
  },
): Promise<{ sidechat: SidechatSummary; session: SessionSummary }> {
  return hubFetch<{ sidechat: SidechatSummary; session: SessionSummary }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sidechatId)}/sidechat`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteSidechat(
  hubUrl: string,
  sidechatId: string,
): Promise<{ deleted: boolean; deletedSessionIds?: string[] }> {
  return hubFetch<{ deleted: boolean; deletedSessionIds?: string[] }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sidechatId)}`,
    { method: "DELETE" },
  );
}

export async function forkSession(
  hubUrl: string,
  sessionId: string,
  payload: SessionForkRequest = {},
): Promise<SessionForkResponse> {
  return await hubFetch<SessionForkResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/fork`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function cloneWorktreeCow(
  hubUrl: string,
  nodeId: string,
  payload: WorktreeCloneCowRequest,
): Promise<{ worktree: WorktreeRecord; clone: WorktreeCloneCowInfo }> {
  return await hubFetch<{ worktree: WorktreeRecord; clone: WorktreeCloneCowInfo }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/clone-cow`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

// ============================================================================
// Git Ship Studio & Live Header Git/PR Status API Wrappers
// ============================================================================

export interface WorktreeCommitResult {
  commitSha: string;
  shortSha: string;
  branch: string;
  summary: string;
}

export interface WorktreeDiscardResult {
  discardedPaths: string[];
  safetyCheckpointRef: string;
  safetyCommitSha: string;
}

export interface WorktreeCheckoutResult {
  branch: string;
  headSha: string;
  created: boolean;
}

export interface WorktreePushResult {
  remote: string;
  branch: string;
  summary: string;
}

export interface WorktreePrStatusCheckSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  conclusion: "passing" | "failing" | "pending" | "none";
}

export interface WorktreePrStatusResult {
  available: boolean;
  reason?: string;
  number?: number;
  url?: string;
  state?: "OPEN" | "CLOSED" | "MERGED";
  title?: string;
  isDraft?: boolean;
  checks?: WorktreePrStatusCheckSummary;
}

export const WORKTREE_GIT_CHANGED_EVENT = "nous:worktree-git-changed";

export interface WorktreeGitChangedDetail {
  nodeId: string;
  worktreePath: string;
}

export function dispatchWorktreeGitChanged(detail: WorktreeGitChangedDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<WorktreeGitChangedDetail>(WORKTREE_GIT_CHANGED_EVENT, { detail }));
}

export async function fetchWorktreeStatusApi(
  hubUrl: string,
  nodeId: string,
  worktreePath: string,
  opts?: { repoPath?: string; baseRef?: string },
): Promise<WorktreeStatus> {
  const qs = new URLSearchParams({ worktreePath });
  if (opts?.repoPath) qs.set("repoPath", opts.repoPath);
  if (opts?.baseRef && opts.baseRef !== "HEAD") qs.set("baseRef", opts.baseRef);
  return await hubFetch<WorktreeStatus>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/status?${qs.toString()}`,
  );
}

export async function commitWorktreeApi(
  hubUrl: string,
  nodeId: string,
  payload: { worktreePath: string; message: string; stageAll?: boolean },
): Promise<WorktreeCommitResult> {
  return await hubFetch<WorktreeCommitResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/commit`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function discardWorktreeFilesApi(
  hubUrl: string,
  nodeId: string,
  payload: { worktreePath: string; paths: string[]; includeUntracked?: boolean },
): Promise<WorktreeDiscardResult> {
  return await hubFetch<WorktreeDiscardResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/discard`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function checkoutWorktreeBranchApi(
  hubUrl: string,
  nodeId: string,
  payload: { worktreePath: string; branch: string; create?: boolean; baseRef?: string },
): Promise<WorktreeCheckoutResult> {
  return await hubFetch<WorktreeCheckoutResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/checkout`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function pushWorktreeApi(
  hubUrl: string,
  nodeId: string,
  payload: { worktreePath: string; remote?: string; branch?: string; setUpstream?: boolean },
): Promise<WorktreePushResult> {
  return await hubFetch<WorktreePushResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/push`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function fetchWorktreePrStatusApi(
  hubUrl: string,
  nodeId: string,
  worktreePath: string,
): Promise<WorktreePrStatusResult> {
  const qs = new URLSearchParams({ worktreePath });
  return await hubFetch<WorktreePrStatusResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/pr-status?${qs.toString()}`,
  );
}

// ============================================================================
// v0.9.0 Wave 2C: Native AgentOps Anomalies & Trajectory Friction Distillation
// ============================================================================

export type SkillDraftSourceKind =
  | "manual"
  | "explicit_friction"
  | "trajectory_distill"
  | "memory_promote"
  | "sleep_reflection";

export type AgentAnomalyKind =
  | "TOOL_ERROR_LOOP"
  | "TOOL_THRASHING"
  | "CACHE_COLLAPSE"
  | "TOKEN_BURN_SPIKE"
  | "FAILOVER_STORM"
  | "HIGH_ROLLOVER"
  | "LONG_TOOL_RUN"
  | "L2_APPROVAL_WAIT"
  | "STALLED_RUN";

export type AgentAnomalySeverity = "info" | "warning" | "critical";
export type AgentAnomalyStatus = "open" | "acknowledged" | "resolved" | "dismissed";

export interface AgentAnomalyRecord {
  id: string;
  kind: AgentAnomalyKind;
  severity: AgentAnomalySeverity;
  status: AgentAnomalyStatus;
  sessionId: string;
  botId: string;
  botName?: string | null;
  botSlug?: string | null;
  sessionTitle?: string | null;
  rootSessionId?: string | null;
  fingerprint: string;
  title: string;
  summary: string;
  evidence: Record<string, unknown>;
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  resolvedAt?: number | null;
}

export interface AgentAnomalySummary {
  windowHours?: number;
  total: number;
  open: number;
  byStatus: Record<string, number>;
  bySeverity: Record<string, number>;
  byKind: Record<string, number>;
  openBySeverity?: Record<string, number>;
  openByKind?: Record<string, number>;
}

export interface AgentAnomalyListResponse {
  generatedAt: number;
  anomalies: AgentAnomalyRecord[];
  summary: AgentAnomalySummary;
}

export interface TrajectoryDistillSkippedItem {
  reason: "duplicate_pending_draft" | "forbidden_l0" | "no_recovery_arc";
  matchedName?: string;
  similarity?: number;
  detail?: string;
}

export interface TrajectoryDistillResponse {
  sessionId: string;
  anomalyId?: string | null;
  arcsDetected: number;
  createdDrafts: SkillDraftRecord[];
  proposals?: Array<{
    kind: "skill_new" | "skill_update";
    title: string;
    sourceKind: "trajectory_distill";
    anomalyId: string | null;
    updateTargetSkill?: string;
    dedupSimilarity?: number;
  }>;
  skipped: TrajectoryDistillSkippedItem[];
}

export interface AgentAnomalyScanResponse {
  scannedSessions: number;
  detectedCount: number;
  created: AgentAnomalyRecord[];
  updated: AgentAnomalyRecord[];
  autoResolved: AgentAnomalyRecord[];
  anomalies: AgentAnomalyRecord[];
  summary: AgentAnomalySummary;
  distilled?: {
    createdDrafts: SkillDraftRecord[];
    skipped: Array<TrajectoryDistillSkippedItem & { sessionId: string; anomalyId?: string | null }>;
  };
}

export async function fetchObservatoryAnomalies(
  hubUrl: string,
  filter?: {
    status?: AgentAnomalyStatus | "all";
    severity?: AgentAnomalySeverity;
    kind?: AgentAnomalyKind;
    botId?: string;
    sessionId?: string;
    windowHours?: number;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<AgentAnomalyListResponse> {
  const qs = new URLSearchParams();
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.severity) qs.set("severity", filter.severity);
  if (filter?.kind) qs.set("kind", filter.kind);
  if (filter?.botId) qs.set("botId", filter.botId);
  if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
  if (filter?.windowHours !== undefined) qs.set("windowHours", String(filter.windowHours));
  if (filter?.limit !== undefined) qs.set("limit", String(filter.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<AgentAnomalyListResponse>(
    hubUrl,
    `/api/v1/observatory/anomalies${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function scanObservatoryAnomalies(
  hubUrl: string,
  body?: {
    sessionId?: string;
    botId?: string;
    windowHours?: number;
    limitSessions?: number;
    autoDistill?: boolean;
  },
): Promise<AgentAnomalyScanResponse> {
  return await hubFetch<AgentAnomalyScanResponse>(
    hubUrl,
    "/api/v1/observatory/anomalies/scan",
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

export async function updateObservatoryAnomalyStatus(
  hubUrl: string,
  anomalyId: string,
  status: AgentAnomalyStatus,
): Promise<{ ok: boolean; anomaly: AgentAnomalyRecord }> {
  return await hubFetch<{ ok: boolean; anomaly: AgentAnomalyRecord }>(
    hubUrl,
    `/api/v1/observatory/anomalies/${encodeURIComponent(anomalyId)}/status`,
    {
      method: "POST",
      body: JSON.stringify({ status }),
    },
  );
}

export async function distillSessionTrajectory(
  hubUrl: string,
  sessionId: string,
  body?: {
    anomalyId?: string;
    maxDrafts?: number;
    dedupThreshold?: number;
  },
): Promise<TrajectoryDistillResponse> {
  return await hubFetch<TrajectoryDistillResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/distill-trajectory`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

// ============================================================================
// v0.9.0 Wave 3A: herdr-core Terminal Agent Attention Inbox APIs
// ============================================================================

export async function fetchTerminalAttention(
  hubUrl: string,
  filter?: {
    status?: TerminalAttentionStatus | "all";
    nodeId?: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<{ items: TerminalAttentionRecord[]; generatedAt: number }> {
  const qs = new URLSearchParams();
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.nodeId) qs.set("nodeId", filter.nodeId);
  if (filter?.limit !== undefined) qs.set("limit", String(filter.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ items: TerminalAttentionRecord[]; generatedAt: number }>(
    hubUrl,
    `/api/v1/terminal-attention${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function replyTerminalAttention(
  hubUrl: string,
  id: string,
  body: { text: string; appendNewline?: boolean },
): Promise<{ ok: boolean; item: TerminalAttentionRecord }> {
  return await hubFetch<{ ok: boolean; item: TerminalAttentionRecord }>(
    hubUrl,
    `/api/v1/terminal-attention/${encodeURIComponent(id)}/reply`,
    {
      method: "POST",
      body: JSON.stringify({
        text: body.text,
        appendNewline: body.appendNewline ?? true,
      }),
    },
  );
}

export async function dismissTerminalAttention(
  hubUrl: string,
  id: string,
): Promise<{ ok: boolean; item: TerminalAttentionRecord }> {
  return await hubFetch<{ ok: boolean; item: TerminalAttentionRecord }>(
    hubUrl,
    `/api/v1/terminal-attention/${encodeURIComponent(id)}/dismiss`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

// ---------- Wave 3B: Hub Lifecycle Hooks & Optional Self-Hosted E2EE Relay ----------

export type HubHookKind = "guard" | "observer";
export type HubHookEventName =
  | "before_tool_call"
  | "after_tool_call"
  | "before_turn"
  | "after_turn"
  | "session_created"
  | "session_closed"
  | "approval_requested"
  | "approval_decided"
  | "anomaly_detected"
  | "budget_threshold_reached";
export type GuardHookDecision = "allow" | "deny" | "escalate_l2";
export type HookRunOutcome = "allow" | "deny" | "escalate_l2" | "observed" | "timeout" | "error";

export interface HookRunRecipeConfig {
  recipeSlug: string;
  inputs?: Record<string, string | number | boolean>;
  cooldownMs?: number;
}

export interface HubHookSummaryStats {
  totalRuns: number;
  allowCount: number;
  denyCount: number;
  escalateL2Count: number;
  observedCount: number;
  timeoutCount: number;
  errorCount: number;
  lastRunAt: number | null;
}

export interface HubHookRecord {
  id: string;
  name?: string;
  description?: string;
  kind: HubHookKind;
  events: HubHookEventName[];
  handlerType: "declarative" | "webhook" | "local" | "run_recipe";
  decision?: GuardHookDecision;
  reason?: string;
  webhookUrl?: string;
  webhookHeaders?: Record<string, string>;
  recipeConfig?: HookRunRecipeConfig;
  toolPattern?: string;
  botId?: string;
  inputPattern?: string;
  timeoutMs: number;
  failPolicy: "fail_closed" | "fail_open";
  enabled: boolean;
  priority: number;
  stats?: HubHookSummaryStats;
}

export interface HubHookCreateInput {
  id: string;
  name?: string;
  description?: string;
  kind: HubHookKind;
  events: HubHookEventName[];
  handlerType: "declarative" | "webhook" | "run_recipe";
  decision?: GuardHookDecision;
  reason?: string;
  webhookUrl?: string;
  webhookHeaders?: Record<string, string>;
  recipeConfig?: HookRunRecipeConfig;
  toolPattern?: string;
  botId?: string;
  inputPattern?: string;
  timeoutMs?: number;
  failPolicy?: "fail_closed" | "fail_open";
  enabled?: boolean;
  priority?: number;
}

export interface HubHookUpdateInput {
  name?: string | null;
  description?: string | null;
  events?: HubHookEventName[];
  decision?: GuardHookDecision;
  reason?: string | null;
  webhookUrl?: string | null;
  webhookHeaders?: Record<string, string> | null;
  recipeConfig?: HookRunRecipeConfig | null;
  toolPattern?: string | null;
  botId?: string | null;
  inputPattern?: string | null;
  timeoutMs?: number;
  failPolicy?: "fail_closed" | "fail_open";
  enabled?: boolean;
  priority?: number;
}

export type HookDryRunEffectiveDecision = "allow" | "deny" | "require_l2" | "mutate";
export type HookDryRunMatchAction =
  | "allow"
  | "deny"
  | "require_l2"
  | "mutate"
  | "observe"
  | "webhook_skipped"
  | "local_skipped";

export interface HubHookDryRunRequest {
  event: HubHookEventName;
  toolName?: string;
  userPrompt?: string;
  args?: Record<string, unknown>;
  botId?: string;
  sessionId?: string;
  hookId?: string;
  hook?: HubHookCreateInput;
}

export interface HubHookDryRunMatchedHook {
  id: string;
  name: string;
  kind: HubHookKind;
  action: HookDryRunMatchAction;
  reason?: string;
  matchedPattern?: string;
  durationMs: number;
}

export interface HubHookDryRunResponse {
  event: HubHookEventName;
  matchedHooks: HubHookDryRunMatchedHook[];
  effectiveDecision: HookDryRunEffectiveDecision;
  dryRun: true;
}

export interface HubHookListResponse {
  hooks: HubHookRecord[];
  summary: {
    total: number;
    enabled: number;
    guardCount: number;
    observerCount: number;
    runStats: HubHookSummaryStats;
  };
}

export interface HubHookRunRecord {
  id: string;
  hookId: string;
  hookKind: HubHookKind;
  eventName: HubHookEventName;
  sessionId: string | null;
  botId: string | null;
  toolName: string | null;
  outcome: HookRunOutcome;
  reason: string | null;
  durationMs: number;
  createdAt: number;
}

export interface HubHookRunsResponse {
  runs: HubHookRunRecord[];
  total: number;
}

export interface RelayPeerRecord {
  peerId: string;
  label: string;
  publicKeyPem: string;
  fingerprint: string;
  status: "active" | "revoked";
  pairedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export interface RelayStatusResponse {
  allowed: boolean;
  enabled: boolean;
  portKind: "null" | "e2ee_relay";
  state: "disabled" | "disconnected" | "connecting" | "connected" | "error";
  reason?: string;
  profile?: string;
  networkBoundary?: string;
  relayUrl?: string | null;
  hubFingerprint?: string | null;
  hubPublicKeyPem?: string | null;
  connectedPeerIds: string[];
  activePeerCount: number;
  totalPeerCount: number;
  lastError?: string | null;
}

export interface RelayPeersResponse {
  peers: RelayPeerRecord[];
}

export async function fetchHubHooks(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<HubHookListResponse> {
  return await hubFetch<HubHookListResponse>(
    hubUrl,
    "/api/v1/hooks",
    signal ? { signal } : undefined,
  );
}

export async function fetchHubHookRuns(
  hubUrl: string,
  filter?: {
    eventName?: HubHookEventName;
    hookId?: string;
    sessionId?: string;
    outcome?: HookRunOutcome;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  },
): Promise<HubHookRunsResponse> {
  const qs = new URLSearchParams();
  if (filter?.eventName) qs.set("event", filter.eventName);
  if (filter?.hookId) qs.set("hookId", filter.hookId);
  if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
  if (filter?.outcome) qs.set("outcome", filter.outcome);
  if (filter?.limit !== undefined) qs.set("limit", String(filter.limit));
  if (filter?.offset !== undefined) qs.set("offset", String(filter.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<HubHookRunsResponse>(
    hubUrl,
    `/api/v1/hooks/runs${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function createHubHook(
  hubUrl: string,
  input: HubHookCreateInput,
): Promise<{ hook: HubHookRecord }> {
  return await hubFetch<{ hook: HubHookRecord }>(hubUrl, "/api/v1/hooks", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateHubHook(
  hubUrl: string,
  id: string,
  patch: HubHookUpdateInput,
): Promise<{ hook: HubHookRecord }> {
  return await hubFetch<{ hook: HubHookRecord }>(
    hubUrl,
    `/api/v1/hooks/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteHubHook(
  hubUrl: string,
  id: string,
): Promise<{ ok: boolean; id: string }> {
  return await hubFetch<{ ok: boolean; id: string }>(
    hubUrl,
    `/api/v1/hooks/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
    },
  );
}

export async function dryRunHubHooks(
  hubUrl: string,
  input: HubHookDryRunRequest,
): Promise<HubHookDryRunResponse> {
  return await hubFetch<HubHookDryRunResponse>(hubUrl, "/api/v1/hooks/dry-run", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchRelayStatus(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<RelayStatusResponse> {
  return await hubFetch<RelayStatusResponse>(
    hubUrl,
    "/api/v1/relay/status",
    signal ? { signal } : undefined,
  );
}

export async function fetchRelayPeers(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<RelayPeersResponse> {
  return await hubFetch<RelayPeersResponse>(
    hubUrl,
    "/api/v1/relay/peers",
    signal ? { signal } : undefined,
  );
}

export async function pairRelayPeer(
  hubUrl: string,
  input: { peerId?: string; label: string; publicKeyPem: string },
): Promise<{ peer: RelayPeerRecord; fingerprint: string }> {
  return await hubFetch<{ peer: RelayPeerRecord; fingerprint: string }>(
    hubUrl,
    "/api/v1/relay/peers",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function revokeRelayPeer(
  hubUrl: string,
  peerId: string,
): Promise<{ ok: boolean; peer: RelayPeerRecord }> {
  return await hubFetch<{ ok: boolean; peer: RelayPeerRecord }>(
    hubUrl,
    `/api/v1/relay/peers/${encodeURIComponent(peerId)}/revoke`,
    {
      method: "POST",
    },
  );
}

// ---------- Mobile Client Foundation: Per-Device QR Pairing & Device Management ----------

export type ClientDevicePlatform = "ios" | "android" | "desktop" | "web";
export type ClientDeviceStatus = "active" | "revoked";

export interface DevicePushChannelSummary {
  deviceId: string;
  provider: "bark" | "webhook" | "apns";
  endpointUrl: string | null;
  hasDeviceKeyOrToken: boolean;
  deviceKeyHint: string | null;
  hasEncryptionKey: boolean;
  events: string[];
  deepLinkScheme: string;
  enabled: boolean;
  updatedAt: number;
}

export interface ClientDeviceRecord {
  deviceId: string;
  label: string;
  platform: ClientDevicePlatform;
  publicKeyPem: string;
  fingerprint: string;
  scopes: string[];
  status: ClientDeviceStatus;
  pairedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  push?: DevicePushChannelSummary | null;
}

export interface PairingQrRelayInfo {
  url: string;
  roomId: string;
  hubFingerprint: string;
  hubPublicKeyPem: string;
}

export interface PairingQrPayload {
  v: 1;
  hubName: string;
  profile: string;
  networkBoundary: "intranet_only" | "local_only" | "lan" | "lan_with_relay";
  directUrls: string[];
  relay: PairingQrRelayInfo | null;
  ticket: string;
  exp: number;
}

export interface PairingTicketResponse {
  ticket: string;
  expiresAt: number;
  qrPayload: PairingQrPayload;
}

export function encodePairingUri(qrPayload: PairingQrPayload): string {
  const json = JSON.stringify(qrPayload);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  const b64url = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `nous://pair?v=1&data=${b64url}`;
}

export async function fetchClientDevices(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ devices: ClientDeviceRecord[] }> {
  return await hubFetch<{ devices: ClientDeviceRecord[] }>(
    hubUrl,
    "/api/v1/devices",
    signal ? { signal } : undefined,
  );
}

export async function createDevicePairingTicket(
  hubUrl: string,
  opts?: { ttlSec?: number; hubName?: string; scopes?: string[] },
): Promise<PairingTicketResponse> {
  return await hubFetch<PairingTicketResponse>(hubUrl, "/api/v1/devices/pairing-tickets", {
    method: "POST",
    body: JSON.stringify(opts ?? {}),
  });
}

export async function revokeClientDevice(
  hubUrl: string,
  deviceId: string,
): Promise<{ ok: boolean; device: ClientDeviceRecord; closedUiSockets: number }> {
  return await hubFetch<{ ok: boolean; device: ClientDeviceRecord; closedUiSockets: number }>(
    hubUrl,
    `/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`,
    {
      method: "POST",
    },
  );
}

// ---------- Wave A1: Approval Engine Grants & Fine-Grained Rules ----------

export async function fetchApprovalGrants(
  hubUrl: string,
  filter?: {
    sessionId?: string;
    botId?: string;
    scopeKind?: ApprovalGrantScopeKind;
    scopeId?: string;
    includeExpired?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ grants: ApprovalGrantRecord[] }> {
  const qs = new URLSearchParams();
  if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
  if (filter?.botId) qs.set("botId", filter.botId);
  if (filter?.scopeKind) qs.set("scopeKind", filter.scopeKind);
  if (filter?.scopeId) qs.set("scopeId", filter.scopeId);
  if (filter?.includeExpired) qs.set("includeExpired", "true");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ grants: ApprovalGrantRecord[] }>(
    hubUrl,
    `/api/v1/approval-grants${suffix}`,
    filter?.signal ? { signal: filter.signal } : undefined,
  );
}

export async function revokeApprovalGrant(
  hubUrl: string,
  grantId: string,
): Promise<{ ok: boolean; id: string; revoked: boolean }> {
  return await hubFetch<{ ok: boolean; id: string; revoked: boolean }>(
    hubUrl,
    `/api/v1/approval-grants/${encodeURIComponent(grantId)}`,
    { method: "DELETE" },
  );
}

export async function updateBotApprovalRules(
  hubUrl: string,
  botId: string,
  approvalRules: ApprovalRulesConfig | null,
): Promise<{ ok: boolean; botId: string; approvalRules: ApprovalRulesConfig; bot: BotSummary }> {
  return await hubFetch<{
    ok: boolean;
    botId: string;
    approvalRules: ApprovalRulesConfig;
    bot: BotSummary;
  }>(hubUrl, `/api/v1/bots/${encodeURIComponent(botId)}/approval-rules`, {
    method: "POST",
    body: JSON.stringify({ approvalRules }),
  });
}

// ---------- L2 Policy Simulator & Hub Maintenance / Drain Lifecycle ----------

export interface PolicySimulationRequest {
  toolName: string;
  input?: Record<string, unknown>;
  command?: string;
  filePath?: string;
  sessionId?: string;
  permissionLevel?: "L0" | "L1" | "L2";
}

export interface PolicySimulationMatchedRule {
  layer:
    | "permission_policy"
    | "tool_group"
    | "invariant_guard"
    | "lifecycle_hook"
    | "approval_grant"
    | "approval_rules"
    | "acp_policy"
    | "hub_controlled_tool";
  ruleId: string;
  action: "allow" | "ask_l2" | "deny" | "observe";
  detail: string;
  riskTier?: ApprovalRiskTier;
}

export interface PolicySimulationResult {
  ok: true;
  botId: string;
  botName: string;
  toolName: string;
  verdict: "allow" | "ask_l2" | "deny";
  effectiveLevel: "L0" | "L1" | "L2";
  winningLayer: PolicySimulationMatchedRule["layer"];
  reason: string;
  matchedGrant?: ApprovalGrantRecord;
  matchedRules: PolicySimulationMatchedRule[];
}

export async function simulateBotPolicy(
  hubUrl: string,
  botId: string,
  req: PolicySimulationRequest,
  signal?: AbortSignal,
): Promise<PolicySimulationResult> {
  return await hubFetch<PolicySimulationResult>(
    hubUrl,
    `/api/v1/bots/${encodeURIComponent(botId)}/policy/simulate`,
    {
      method: "POST",
      body: JSON.stringify(req),
      ...(signal ? { signal } : {}),
    },
  );
}

export interface LifecycleDrainActiveJob {
  jobId: string;
  runId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  state: string;
  sessionTitle: string | null;
}

export interface LifecycleDrainStatusResponse {
  ok: true;
  draining: boolean;
  drained: boolean;
  reason: string | null;
  startedAt: number | null;
  autoUndrainAt: number | null;
  activeJobs: LifecycleDrainActiveJob[];
  queuedTurns: number;
  waitedMs?: number;
}

export interface LifecycleUndrainResponse {
  ok: true;
  draining: false;
  resumedQueuedTurns: number;
}

export interface LifecyclePendingReport {
  id: string;
  action: "restart" | "upgrade";
  profile: string;
  sourceKind: "release" | "local_dist" | "restart_only";
  fromVersion: string;
  targetRef: string;
  originSessionId: string | null;
  originBotId: string | null;
  status: "pending" | "succeeded" | "rolled_back" | "failed" | "consumed";
  summaryMd: string | null;
  logPath: string | null;
  createdAt: number;
  completedAt: number | null;
  consumedAt: number | null;
}

export interface LifecycleStatusFileSnapshot {
  operationId: string;
  action: "restart" | "upgrade";
  profile: string;
  target: "hub" | "node" | "all";
  sourceKind: "release" | "local_dist" | "restart_only";
  fromVersion: string;
  targetRef: string;
  currentVersion?: string;
  phase:
    | "preparing"
    | "backing_up"
    | "installing"
    | "restarting"
    | "verifying"
    | "succeeded"
    | "rolled_back"
    | "failed";
  runnerPid?: number;
  detached: boolean;
  strategy?: string;
  rolledBack?: boolean;
  rollbackReason?: string;
  summaryMd?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface LifecycleOperationEntry {
  operationId: string;
  report: LifecyclePendingReport | null;
  statusFile: LifecycleStatusFileSnapshot | null;
}

export interface LifecycleStatusResponse {
  ok: true;
  profile: string;
  currentVersion: string;
  nodes: { total: number; online: number; onlineIds: string[] };
  operation?: LifecyclePendingReport | null;
  statusFile?: LifecycleStatusFileSnapshot | null;
  operations?: LifecycleOperationEntry[];
}

export interface LifecycleActionReceipt {
  ok: true;
  operationId: string;
  action: "restart" | "upgrade";
  profile: string;
  target: "hub" | "node" | "all";
  detached: boolean;
  phase?: string;
  status?: string;
  message?: string;
}

export interface ActiveBlockingSessionInfo {
  id: string;
  botId: string;
  title: string | null;
  status: string;
}

export function extractActiveSessionsConflict(
  err: unknown,
): { message: string; activeSessions: ActiveBlockingSessionInfo[] } | null {
  if (!(err instanceof HubApiError)) return null;
  if (err.status !== 409 && err.code !== "ACTIVE_SESSIONS_RUNNING") return null;
  if (err.code !== "ACTIVE_SESSIONS_RUNNING") return null;
  const rawList = Array.isArray(err.body?.activeSessions) ? err.body.activeSessions : [];
  const activeSessions: ActiveBlockingSessionInfo[] = rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      id: String(item.id ?? ""),
      botId: String(item.botId ?? ""),
      title: typeof item.title === "string" ? item.title : null,
      status: String(item.status ?? "running"),
    }))
    .filter((item) => item.id.length > 0);
  return {
    message: err.message,
    activeSessions,
  };
}

export async function fetchLifecycleStatus(
  hubUrl: string,
  opts?: { operationId?: string; limit?: number; signal?: AbortSignal },
): Promise<LifecycleStatusResponse> {
  const qs = new URLSearchParams();
  if (opts?.operationId) qs.set("operationId", opts.operationId);
  if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<LifecycleStatusResponse>(
    hubUrl,
    `/api/v1/lifecycle/status${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchHubDrainStatus(
  hubUrl: string,
  opts?: { excludeSessionId?: string; signal?: AbortSignal },
): Promise<LifecycleDrainStatusResponse> {
  const qs = new URLSearchParams();
  if (opts?.excludeSessionId) qs.set("excludeSessionId", opts.excludeSessionId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<LifecycleDrainStatusResponse>(
    hubUrl,
    `/api/v1/lifecycle/drain${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function enterHubDrainMode(
  hubUrl: string,
  opts?: {
    reason?: string;
    waitMs?: number;
    autoUndrainMs?: number;
    excludeSessionId?: string;
  },
): Promise<LifecycleDrainStatusResponse> {
  return await hubFetch<LifecycleDrainStatusResponse>(hubUrl, "/api/v1/lifecycle/drain", {
    method: "POST",
    body: JSON.stringify(opts ?? {}),
  });
}

export async function exitHubDrainMode(hubUrl: string): Promise<LifecycleUndrainResponse> {
  return await hubFetch<LifecycleUndrainResponse>(hubUrl, "/api/v1/lifecycle/undrain", {
    method: "POST",
  });
}

export async function triggerHubRestart(
  hubUrl: string,
  opts?: {
    target?: "hub" | "node" | "all";
    detached?: boolean;
    force?: boolean;
    drainWaitMs?: number;
    healthTimeoutSec?: number;
  },
): Promise<LifecycleActionReceipt> {
  return await hubFetch<LifecycleActionReceipt>(hubUrl, "/api/v1/lifecycle/restart", {
    method: "POST",
    body: JSON.stringify({
      target: opts?.target ?? "all",
      detached: opts?.detached ?? true,
      force: Boolean(opts?.force),
      ...(opts?.drainWaitMs !== undefined ? { drainWaitMs: opts.drainWaitMs } : {}),
      ...(opts?.healthTimeoutSec !== undefined ? { healthTimeoutSec: opts.healthTimeoutSec } : {}),
    }),
  });
}

export async function triggerHubUpgrade(
  hubUrl: string,
  opts: {
    fromRelease?: string;
    fromLocal?: string;
    target?: "hub" | "node" | "all";
    detached?: boolean;
    noRollback?: boolean;
    force?: boolean;
    drainWaitMs?: number;
    healthTimeoutSec?: number;
  },
): Promise<LifecycleActionReceipt> {
  return await hubFetch<LifecycleActionReceipt>(hubUrl, "/api/v1/lifecycle/upgrade", {
    method: "POST",
    body: JSON.stringify({
      ...(opts.fromRelease ? { fromRelease: opts.fromRelease } : {}),
      ...(opts.fromLocal ? { fromLocal: opts.fromLocal } : {}),
      target: opts.target ?? "all",
      detached: opts.detached ?? true,
      noRollback: Boolean(opts.noRollback),
      force: Boolean(opts.force),
      ...(opts.drainWaitMs !== undefined ? { drainWaitMs: opts.drainWaitMs } : {}),
      ...(opts.healthTimeoutSec !== undefined ? { healthTimeoutSec: opts.healthTimeoutSec } : {}),
    }),
  });
}

// ---------- Wave A3: Session Archive Preview, Auto-Title, Scoped Wakeups & Workstream Upgrade ----------

export async function fetchSessionArchivePreview(
  hubUrl: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionArchivePreview> {
  return await hubFetch<SessionArchivePreview>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/archive-preview`,
    signal ? { signal } : undefined,
  );
}

export async function refreshSessionTitleFromGoal(
  hubUrl: string,
  sessionId: string,
): Promise<{ ok: boolean; updated: boolean; title: string | null; session: SessionSummary }> {
  return await hubFetch<{ ok: boolean; updated: boolean; title: string | null; session: SessionSummary }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/refresh-title`,
    {
      method: "POST",
    },
  );
}

export async function fetchSessionWakeups(
  hubUrl: string,
  sessionId: string,
  opts?: { includeRolloverChain?: boolean; includeCompleted?: boolean; signal?: AbortSignal },
): Promise<{ jobs: CronJobRecord[] }> {
  const qs = new URLSearchParams();
  qs.set("sessionId", sessionId);
  if (opts?.includeRolloverChain !== false) qs.set("includeRolloverChain", "true");
  if (opts?.includeCompleted) qs.set("includeCompleted", "true");
  return await hubFetch<{ jobs: CronJobRecord[] }>(
    hubUrl,
    `/api/v1/cron?${qs.toString()}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function triggerCronJobNow(
  hubUrl: string,
  cronJobId: string,
): Promise<{ ok: boolean; job?: CronJobRecord | null; deleted?: boolean; sessionId?: string; runId?: string }> {
  return await hubFetch<{
    ok: boolean;
    job?: CronJobRecord | null;
    deleted?: boolean;
    sessionId?: string;
    runId?: string;
  }>(hubUrl, `/api/v1/cron/${encodeURIComponent(cronJobId)}/run`, {
    method: "POST",
  });
}

export async function deleteCronJob(
  hubUrl: string,
  cronJobId: string,
): Promise<{ deleted: boolean }> {
  return await hubFetch<{ deleted: boolean }>(
    hubUrl,
    `/api/v1/cron/${encodeURIComponent(cronJobId)}`,
    { method: "DELETE" },
  );
}

export async function probeBotMcpServer(
  hubUrl: string,
  botId: string,
  payload: { serverName: string } | { server: McpServerConfigItem },
): Promise<McpServerProbeResult> {
  return await hubFetch<McpServerProbeResult>(
    hubUrl,
    `/api/v1/bots/${encodeURIComponent(botId)}/mcp-servers/probe`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function previewCronScheduleApi(
  hubUrl: string,
  params: { expr: string; timezone?: string; count?: number; signal?: AbortSignal },
): Promise<CronSchedulePreview> {
  const qs = new URLSearchParams();
  qs.set("expr", params.expr);
  if (params.timezone?.trim()) qs.set("timezone", params.timezone.trim());
  if (params.count !== undefined) qs.set("count", String(params.count));
  return await hubFetch<CronSchedulePreview>(
    hubUrl,
    `/api/v1/cron/preview?${qs.toString()}`,
    params.signal ? { signal: params.signal } : undefined,
  );
}

export async function fetchCronJobRuns(
  hubUrl: string,
  cronJobId: string,
  opts?: { limit?: number; signal?: AbortSignal },
): Promise<CronRunsResponse> {
  const qs = new URLSearchParams();
  if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<CronRunsResponse>(
    hubUrl,
    `/api/v1/cron/${encodeURIComponent(cronJobId)}/runs${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function retryJobRun(
  hubUrl: string,
  jobId: string,
): Promise<{ ok: boolean; jobId: string; sessionId?: string; runId?: string; retriedVia?: string }> {
  return await hubFetch<{
    ok: boolean;
    jobId: string;
    sessionId?: string;
    runId?: string;
    retriedVia?: string;
  }>(hubUrl, `/api/v1/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: "POST",
  });
}

/**
 * Builds pre-filled Workstream creation fields from an existing session (title, summary/plan/brief,
 * and associated worktree/branch metadata) for 1-click Session -> Workstream promotion.
 */
export function buildWorkstreamPrefillFromSession(
  session: SessionSummary & { continuityBrief?: string | null },
  botName?: string,
): { title: string; briefMd: string; coordinatorBotId: string } {
  const title = getSessionDisplayTitle(session, botName);
  const sections: string[] = [];

  if (session.continuityBrief?.trim()) {
    sections.push(session.continuityBrief.trim().slice(0, 2400));
  } else if (session.latestPlan && session.latestPlan.entries.length > 0) {
    const planLines = session.latestPlan.entries.slice(0, 12).map((e) => {
      const box = e.status === "completed" ? "[x]" : e.status === "in_progress" ? "[-]" : "[ ]";
      return `- ${box} ${e.content}`;
    });
    sections.push(`## 当前目标与步骤\n${planLines.join("\n")}`);
  } else if (session.firstUserPreview?.trim()) {
    sections.push(`## 初始背景\n${session.firstUserPreview.trim()}`);
  }

  const metaLines: string[] = [];
  if (session.branchName) metaLines.push(`- 关联分支：\`${session.branchName}\``);
  if (session.worktreePath) metaLines.push(`- 关联 Worktree：\`${session.worktreePath}\``);
  if (metaLines.length > 0) {
    sections.push(`## 代码工作区\n${metaLines.join("\n")}`);
  }

  return {
    title,
    briefMd: sections.join("\n\n").slice(0, WORKSTREAM_BRIEF_MAX_BYTES),
    coordinatorBotId: session.botId,
  };
}

export async function fetchWorkstreamBlueprints(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ blueprints: WorkstreamBlueprint[] }> {
  return await hubFetch<{ blueprints: WorkstreamBlueprint[] }>(
    hubUrl,
    "/api/v1/workstreams/blueprints",
    signal ? { signal } : undefined,
  );
}

export async function fetchFederationOverview(
  hubUrl: string,
  opts?: { limit?: number; signal?: AbortSignal },
): Promise<FederationOverviewResponse> {
  const params = new URLSearchParams();
  if (typeof opts?.limit === "number") params.set("limit", String(opts.limit));
  const qs = params.toString() ? `?${params.toString()}` : "";
  return await hubFetch<FederationOverviewResponse>(
    hubUrl,
    `/api/v1/federation/overview${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchFederationDelegations(
  hubUrl: string,
  opts?: {
    status?: ExternalDelegationStatus | "active" | "all";
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<FederationDelegationsResponse> {
  const params = new URLSearchParams();
  if (opts?.status && opts.status !== "all") params.set("status", opts.status);
  if (typeof opts?.limit === "number") params.set("limit", String(opts.limit));
  const qs = params.toString() ? `?${params.toString()}` : "";
  return await hubFetch<FederationDelegationsResponse>(
    hubUrl,
    `/api/v1/federation/delegations${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

// =========================================================================
// Proactive AgentOps: USD Cost Budgets, Session Export & Delegation Batches
// =========================================================================

export type CostBudgetScopeType = "global" | "bot" | "workstream";
export type CostBudgetWindow = "daily" | "monthly";
export type CostBudgetAction = "warn" | "escalate_l2" | "block";

export interface CostBudgetRecord {
  id: string;
  scopeType: CostBudgetScopeType;
  scopeId: string | null;
  window: CostBudgetWindow;
  softWarnUsd: number | null;
  hardLimitUsd: number | null;
  action: CostBudgetAction;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CostBudgetStatusItem extends CostBudgetRecord {
  scopeLabel?: string | null;
  currentSpendUsd: number;
  windowStartAt: number;
  windowEndAt: number;
  softWarnReached: boolean;
  hardLimitReached: boolean;
  utilizationPct: number | null;
}

export interface CostBudgetStatusResponse {
  generatedAt: number;
  totalDailySpendUsd: number;
  totalMonthlySpendUsd: number;
  budgets: CostBudgetStatusItem[];
}

export async function fetchCostBudgetsStatus(
  hubUrl: string,
  opts?: { signal?: AbortSignal },
): Promise<CostBudgetStatusResponse> {
  return await hubFetch<CostBudgetStatusResponse>(
    hubUrl,
    "/api/v1/budgets/status",
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function createCostBudget(
  hubUrl: string,
  input: {
    scopeType: CostBudgetScopeType;
    scopeId?: string | null;
    window: CostBudgetWindow;
    softWarnUsd?: number | null;
    hardLimitUsd?: number | null;
    action?: CostBudgetAction;
    enabled?: boolean;
  },
): Promise<{ budget: CostBudgetRecord }> {
  return await hubFetch<{ budget: CostBudgetRecord }>(hubUrl, "/api/v1/budgets", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateCostBudget(
  hubUrl: string,
  budgetId: string,
  patch: {
    window?: CostBudgetWindow;
    softWarnUsd?: number | null;
    hardLimitUsd?: number | null;
    action?: CostBudgetAction;
    enabled?: boolean;
  },
): Promise<{ budget: CostBudgetRecord }> {
  return await hubFetch<{ budget: CostBudgetRecord }>(
    hubUrl,
    `/api/v1/budgets/${encodeURIComponent(budgetId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteCostBudget(
  hubUrl: string,
  budgetId: string,
): Promise<{ deleted: boolean }> {
  return await hubFetch<{ deleted: boolean }>(
    hubUrl,
    `/api/v1/budgets/${encodeURIComponent(budgetId)}`,
    { method: "DELETE" },
  );
}

export type SessionExportFormat = "markdown" | "jsonl" | "trace_bundle" | "html_report";

export function buildSessionExportUrl(
  hubUrl: string,
  sessionId: string,
  format: SessionExportFormat,
  includeRolloverChain = true,
): string {
  const qs = new URLSearchParams({
    format,
    includeRolloverChain: includeRolloverChain ? "true" : "false",
  });
  return `${hubUrl.replace(/\/+$/, "")}/api/v1/sessions/${encodeURIComponent(sessionId)}/export?${qs.toString()}`;
}

export async function exportSessionToDownload(
  hubUrl: string,
  sessionId: string,
  format: SessionExportFormat,
  includeRolloverChain = true,
): Promise<{ filename: string; bytes: number }> {
  const url = buildSessionExportUrl(hubUrl, sessionId, format, includeRolloverChain);
  const token = getHubApiToken();
  const res = await fetch(url, {
    credentials: "include",
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `导出会话失败 (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const ext =
    format === "jsonl"
      ? "jsonl"
      : format === "trace_bundle"
        ? "json"
        : format === "html_report"
          ? "html"
          : "md";
  const disp = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/i.exec(disp);
  const filename = match?.[1] ?? `nous-session-${sessionId}.${ext}`;
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objUrl;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5_000);
  }
  return { filename, bytes: blob.size };
}

export interface ChildReportMeta {
  branchName?: string | null;
  checkpointOid?: string | null;
  filesChangedCount?: number | null;
  artifactIds?: string[];
  docSlugsWritten?: string[];
  tokensUsed?: number | null;
  durationMs?: number | null;
}

export interface DelegationBatchChildStatus {
  sessionId: string;
  botId: string | null;
  botName: string;
  status: string;
  derivedState: string;
  completed: boolean;
  stepCount: number;
  totalTokens: number;
  branchName: string | null;
  lastActivityAt: number | null;
  reportStatus?: string | null;
  meta?: ChildReportMeta | null;
}

export interface DelegationBatchView {
  id: string;
  parentSessionId: string;
  workstreamId: string | null;
  wakePolicy: "immediate" | "wait_all" | "wait_all_or_error";
  status: "open" | "flushed" | "cancelled";
  expectedCount: number;
  completedCount: number;
  expectedSessions: string[];
  completedSessions: string[];
  children: DelegationBatchChildStatus[];
  createdAt: number;
  updatedAt: number;
}

export async function fetchSessionDelegationBatches(
  hubUrl: string,
  sessionId: string,
  opts?: { includeTree?: boolean; status?: "open" | "flushed" | "cancelled" | "all"; signal?: AbortSignal },
): Promise<{ batches: DelegationBatchView[] }> {
  const qs = new URLSearchParams();
  if (opts?.includeTree) qs.set("includeTree", "true");
  if (opts?.status) qs.set("status", opts.status);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ batches: DelegationBatchView[] }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/delegation-batches${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchWorkstreamDelegationBatches(
  hubUrl: string,
  workstreamId: string,
  opts?: { status?: "open" | "flushed" | "cancelled" | "all"; signal?: AbortSignal },
): Promise<{ batches: DelegationBatchView[] }> {
  const qs = new URLSearchParams();
  if (opts?.status) qs.set("status", opts.status);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ batches: DelegationBatchView[] }>(
    hubUrl,
    `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/delegation-batches${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function flushDelegationBatch(
  hubUrl: string,
  batchId: string,
): Promise<{ ok: true; batch: DelegationBatchView; woken: boolean; remainingSessions: string[] }> {
  return await hubFetch<{
    ok: true;
    batch: DelegationBatchView;
    woken: boolean;
    remainingSessions: string[];
  }>(hubUrl, `/api/v1/delegation-batches/${encodeURIComponent(batchId)}/flush`, {
    method: "POST",
  });
}

export async function cancelDelegationBatch(
  hubUrl: string,
  batchId: string,
  reason?: string,
): Promise<{ ok: true; batch: DelegationBatchView; cancelledSessionIds: string[] }> {
  return await hubFetch<{
    ok: true;
    batch: DelegationBatchView;
    cancelledSessionIds: string[];
  }>(hubUrl, `/api/v1/delegation-batches/${encodeURIComponent(batchId)}/cancel`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export const EMPTY_MEMORY_SCOPE_QUOTA: MemoryScopeQuota = {
  used: 0,
  limit: 20,
  pitfallUsed: 0,
  pitfallLimit: 5,
};

export function buildMemoryListPath(query?: MemoryCardListQuery): string {
  const qs = new URLSearchParams();
  qs.set("scope", query?.scope ?? "all");
  if (query?.projectId) qs.set("projectId", query.projectId);
  if (query?.botId) qs.set("botId", query.botId);
  if (query?.category) qs.set("category", query.category);
  qs.set("includeExpired", query?.includeExpired ? "true" : "false");
  return `/api/v1/knowledge/memory?${qs.toString()}`;
}

export function buildMemoryCardPath(
  params: MemoryCardRefParams,
  extra?: { reason?: string },
): string {
  const qs = new URLSearchParams();
  qs.set("scope", params.scope);
  qs.set("category", params.category);
  qs.set("key", params.key);
  if (params.projectId) qs.set("projectId", params.projectId);
  if (params.botId) qs.set("botId", params.botId);
  if (extra?.reason?.trim()) qs.set("reason", extra.reason.trim());
  return `/api/v1/knowledge/memory/card?${qs.toString()}`;
}

export async function fetchMemoryCards(
  hubUrl: string,
  query?: MemoryCardListQuery,
  init?: HubFetchInit,
): Promise<MemoryListResult> {
  try {
    return await hubFetch<MemoryListResponse>(hubUrl, buildMemoryListPath(query), init);
  } catch (err) {
    if (err instanceof HubApiError && err.status === 404) {
      return {
        cards: [],
        quotas: {
          global: { ...EMPTY_MEMORY_SCOPE_QUOTA },
          projects: {},
          bots: {},
        },
        unsupported: true,
      };
    }
    throw err;
  }
}

export async function fetchMemoryCard(
  hubUrl: string,
  params: MemoryCardRefParams,
  init?: HubFetchInit,
): Promise<{ card: MemoryCardDetail }> {
  return await hubFetch<{ card: MemoryCardDetail }>(
    hubUrl,
    buildMemoryCardPath(params),
    init,
  );
}

export async function upsertMemoryCard(
  hubUrl: string,
  body: MemoryCardUpsertRequest,
  init?: HubFetchInit,
): Promise<MemoryCardUpsertResponse> {
  const payload: Record<string, unknown> = {
    scope: body.scope,
    category: body.category,
    key: body.key,
    summary: body.summary,
    content: body.content,
  };
  if (body.scope === "project" && body.projectId) {
    payload.projectId = body.projectId;
  }
  if (body.scope === "bot" && body.botId) {
    payload.botId = body.botId;
  }
  if (body.ttlDays !== undefined) {
    payload.ttlDays = body.ttlDays;
  }
  if (body.commitMessage?.trim()) {
    payload.commitMessage = body.commitMessage.trim();
  }
  return await hubFetch<MemoryCardUpsertResponse>(hubUrl, "/api/v1/knowledge/memory/card", {
    ...init,
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function deleteMemoryCard(
  hubUrl: string,
  params: MemoryCardDeleteRequest,
  init?: HubFetchInit,
): Promise<MemoryCardDeleteResponse> {
  return await hubFetch<MemoryCardDeleteResponse>(
    hubUrl,
    buildMemoryCardPath(params, { reason: params.reason }),
    {
      ...init,
      method: "DELETE",
    },
  );
}

export async function promoteMemoryCard(
  hubUrl: string,
  body: MemoryCardPromoteRequest,
  init?: HubFetchInit,
): Promise<MemoryCardPromoteResponse> {
  const payload: Record<string, unknown> = {
    scope: body.scope,
    category: body.category,
    key: body.key,
    targetKind: body.targetKind,
  };
  if (body.scope === "project" && body.projectId) {
    payload.projectId = body.projectId;
  }
  if (body.scope === "bot" && body.botId) {
    payload.botId = body.botId;
  }
  if (body.title?.trim()) {
    payload.title = body.title.trim();
  }
  return await hubFetch<MemoryCardPromoteResponse>(hubUrl, "/api/v1/knowledge/memory/promote", {
    ...init,
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export const EMPTY_MEMORY_CONSOLIDATION_SUMMARY: MemoryConsolidationSummary = {
  totalRuns: 0,
  noopRuns: 0,
  appliedRuns: 0,
  errorRuns: 0,
  noopRate: 0,
  totalOps: 0,
  opsByType: {
    upsert: 0,
    update: 0,
    delete: 0,
    propose_promote: 0,
  },
};

export async function fetchMemoryConsolidations(
  hubUrl: string,
  opts?: { limit?: number; sessionId?: string; signal?: AbortSignal },
): Promise<MemoryConsolidationsResponse> {
  const qs = new URLSearchParams();
  if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
  if (opts?.sessionId?.trim()) qs.set("sessionId", opts.sessionId.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  try {
    return await hubFetch<MemoryConsolidationsResponse>(
      hubUrl,
      `/api/v1/knowledge/memory/consolidations${suffix}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
  } catch (err) {
    if (err instanceof HubApiError && err.status === 404) {
      return {
        runs: [],
        summary: {
          ...EMPTY_MEMORY_CONSOLIDATION_SUMMARY,
          opsByType: { ...EMPTY_MEMORY_CONSOLIDATION_SUMMARY.opsByType },
        },
        unsupported: true,
      };
    }
    throw err;
  }
}

export async function triggerMemoryConsolidation(
  hubUrl: string,
  body: { sessionId: string; reason?: string },
): Promise<{ run: MemoryConsolidationRunRecord }> {
  return await hubFetch<{ run: MemoryConsolidationRunRecord }>(
    hubUrl,
    "/api/v1/knowledge/memory/consolidate",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function runMemoryGc(
  hubUrl: string,
  opts?: { dryRun?: boolean },
): Promise<MemoryGcResponse> {
  return await hubFetch<MemoryGcResponse>(hubUrl, "/api/v1/knowledge/memory/gc", {
    method: "POST",
    body: JSON.stringify({ dryRun: Boolean(opts?.dryRun) }),
  });
}

// ============================================================================
// Multi-Node Agent CLI Version Audit & Account-Safe Provider Quota Monitor
// ============================================================================

export type CliInstallSource =
  | "native"
  | "homebrew_cask"
  | "homebrew_formula"
  | "npm_global"
  | "winget"
  | "acp_package"
  | "unknown";

export type CliUpdateStatus = "up_to_date" | "outdated" | "unknown" | "not_installed" | "error";

export interface CliUpdatePlan {
  runnable: boolean;
  command: string;
  execCommand?: string;
  execArgs?: string[];
  note?: string;
}

export interface CliVersionEntry {
  id: string;
  displayName: string;
  category: "agent_cli" | "acp_adapter";
  providerId?: string;
  installed: boolean;
  installedVersion: string | null;
  rawVersionOutput?: string | null;
  latestVersion: string | null;
  status: CliUpdateStatus;
  installSource: CliInstallSource;
  caskName?: string;
  npmPackage?: string;
  binaryPath?: string | null;
  realPath?: string | null;
  writable: boolean;
  updatePlan: CliUpdatePlan | null;
  checkedAt: number;
  lookupError?: string | null;
  probeError?: string | null;
}

export interface NodeCliVersionsReport {
  nodeId?: string;
  nodeName?: string;
  platform: "linux" | "darwin" | "win32";
  arch: "x64" | "arm64";
  libc?: "glibc" | "musl";
  status: "ok" | "offline" | "unsupported_by_node" | "error";
  checkedAt: number;
  cached: boolean;
  entries: CliVersionEntry[];
  outdatedCount: number;
  error?: string | null;
}

export interface FleetCliVersionsResponse {
  generatedAt: number;
  totalOutdated: number;
  nodes: NodeCliVersionsReport[];
}

export interface CliUpdateResult {
  ok: boolean;
  nodeId?: string;
  cli: string;
  previousVersion: string | null;
  newVersion: string | null;
  verified: boolean;
  command?: string;
  stdout: string;
  stderr: string;
  exitCode?: number | null;
  error?: string | null;
  updatedAt: number;
}

export type QuotaDataSource =
  | "official_cli"
  | "official_rpc"
  | "passive_session"
  | "manual_oauth"
  | "official_api"
  | "custom_api"
  | "custom_command";

export type CustomQuotaScope = "hub" | "node";

export type QuotaStatus =
  | "ok"
  | "passive_waiting"
  | "unavailable"
  | "rate_limited"
  | "auth_error"
  | "unsupported_by_node"
  | "offline"
  | "error";

export interface QuotaWindow {
  id: string;
  label: string;
  windowMinutes?: number | null;
  usedPercent?: number | null;
  remainingPercent?: number | null;
  remainingAmount?: number | null;
  limitAmount?: number | null;
  unit?: string;
  resetsAt?: string | null;
  resetsAtMs?: number | null;
  exhausted: boolean;
}

export interface QuotaBucket {
  id: string;
  name: string;
  groupName?: string;
  window?: string;
  remainingPercent?: number | null;
  usedPercent?: number | null;
  resetsAt?: string | null;
  resetsAtMs?: number | null;
  exhausted: boolean;
}

export interface QuotaExtraUsage {
  available: boolean;
  balance?: number | null;
  limit?: number | null;
  used?: number | null;
  currency?: string;
  unlimited?: boolean;
}

export interface ProviderQuotaReading {
  nodeId: string;
  nodeName?: string;
  scope?: CustomQuotaScope;
  provider: string;
  displayName: string;
  status: QuotaStatus;
  source: QuotaDataSource;
  planType?: string | null;
  reason?: string | null;
  windows: QuotaWindow[];
  buckets: QuotaBucket[];
  extraUsage?: QuotaExtraUsage | null;
  fetchedAt: number;
  stale: boolean;
  staleReason?: string | null;
  lastError?: string | null;
  cooldownUntilMs?: number | null;
  accountFingerprint?: string | null;
  sharedNodeIds?: string[];
}

export interface CustomQuotaFieldMap {
  windowLabel?: string;
  windowsPath?: string;
  usedAmount?: string;
  remainingAmount?: string;
  limitAmount?: string;
  usedPercent?: string;
  remainingPercent?: string;
  resetsAt?: string;
  currency?: string;
  defaultCurrency?: string;
  unit?: string;
  planType?: string;
  extraUsageBalance?: string;
  extraUsageLimit?: string;
  extraUsageUsed?: string;
  extraUsageCurrency?: string;
}

export interface CustomQuotaHttpAuthView {
  type: "none" | "bearer_file" | "header_file";
  headerName?: string;
  hasTokenFile: boolean;
  tokenFilePathMasked?: string;
}

export interface CustomQuotaHttpAuthUpsert {
  type: "none" | "bearer_file" | "header_file";
  headerName?: string;
  tokenFilePath?: string;
}

export type CustomQuotaProviderView =
  | {
      id: string;
      displayName: string;
      enabled: boolean;
      scope: CustomQuotaScope;
      nodeId?: string;
      kind: "http_json";
      url: string;
      method: "GET" | "POST";
      headers?: Record<string, string>;
      redactedHeaderNames: string[];
      body?: string;
      auth?: CustomQuotaHttpAuthView;
      timeoutMs: number;
      responseFormat: "nous_v1" | "mapped";
      fieldMap?: CustomQuotaFieldMap;
    }
  | {
      id: string;
      displayName: string;
      enabled: boolean;
      scope: CustomQuotaScope;
      nodeId?: string;
      kind: "command";
      command: string;
      args: string[];
      timeoutMs: number;
    };

export type CustomQuotaProviderUpsertInput =
  | {
      id: string;
      displayName: string;
      enabled: boolean;
      scope: CustomQuotaScope;
      nodeId?: string;
      kind: "http_json";
      url: string;
      method: "GET" | "POST";
      headers?: Record<string, string>;
      body?: string;
      auth?: CustomQuotaHttpAuthUpsert;
      timeoutMs: number;
      responseFormat: "nous_v1" | "mapped";
      fieldMap?: CustomQuotaFieldMap;
    }
  | {
      id: string;
      displayName: string;
      enabled: boolean;
      scope: CustomQuotaScope;
      nodeId?: string;
      kind: "command";
      command: string;
      args: string[];
      timeoutMs: number;
    };

export interface CustomQuotaProviderTestResponse {
  ok: boolean;
  reading: ProviderQuotaReading;
}

export interface ProviderQuotaPolicy {
  claudeOAuthManualCheckEnabled: boolean;
  backgroundRefreshMinIntervalMs: number;
  freshnessTtlMs: number;
}

export interface ProviderQuotaNodeStatus {
  nodeId: string;
  nodeName?: string;
  status: "ok" | "offline" | "unsupported_by_node" | "error";
  error?: string | null;
}

export interface ProviderQuotaResponse {
  generatedAt: number;
  policy: ProviderQuotaPolicy;
  readings: ProviderQuotaReading[];
  nodeStatuses: ProviderQuotaNodeStatus[];
  refreshing?: boolean;
  stale?: boolean;
}

export async function fetchFleetCliVersions(
  hubUrl: string,
  opts?: { refresh?: boolean; nodeId?: string; signal?: AbortSignal },
): Promise<FleetCliVersionsResponse> {
  const qs = new URLSearchParams();
  if (opts?.refresh) qs.set("refresh", "1");
  if (opts?.nodeId) qs.set("nodeId", opts.nodeId);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<FleetCliVersionsResponse>(
    hubUrl,
    `/api/v1/fleet/cli-versions${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function checkNodeCliVersions(
  hubUrl: string,
  nodeId: string,
  opts?: { force?: boolean },
): Promise<NodeCliVersionsReport> {
  return await hubFetch<NodeCliVersionsReport>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/cli-versions/check`,
    {
      method: "POST",
      body: JSON.stringify({ force: Boolean(opts?.force) }),
    },
  );
}

export async function updateNodeCli(
  hubUrl: string,
  nodeId: string,
  opts: { cli: string; forceIfBusy?: boolean },
): Promise<CliUpdateResult> {
  return await hubFetch<CliUpdateResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/cli-versions/update`,
    {
      method: "POST",
      body: JSON.stringify({
        cli: opts.cli,
        forceIfBusy: Boolean(opts.forceIfBusy),
      }),
    },
  );
}

export async function fetchProviderQuota(
  hubUrl: string,
  opts?: { nodeId?: string; provider?: string; force?: boolean; signal?: AbortSignal },
): Promise<ProviderQuotaResponse> {
  const qs = new URLSearchParams();
  if (opts?.nodeId) qs.set("nodeId", opts.nodeId);
  if (opts?.provider) qs.set("provider", opts.provider);
  if (opts?.force) qs.set("force", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<ProviderQuotaResponse>(
    hubUrl,
    `/api/v1/providers/quota${suffix}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function refreshProviderQuota(
  hubUrl: string,
  opts?: { nodeId?: string; provider?: string; force?: boolean },
): Promise<ProviderQuotaResponse> {
  return await hubFetch<ProviderQuotaResponse>(hubUrl, "/api/v1/providers/quota/refresh", {
    method: "POST",
    body: JSON.stringify({
      ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
      ...(opts?.provider ? { provider: opts.provider } : {}),
      force: opts?.force ?? true,
    }),
  });
}

export async function fetchProviderQuotaPolicy(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ policy: ProviderQuotaPolicy }> {
  return await hubFetch<{ policy: ProviderQuotaPolicy }>(
    hubUrl,
    "/api/v1/settings/provider-quota",
    signal ? { signal } : undefined,
  );
}

export async function updateProviderQuotaPolicy(
  hubUrl: string,
  patch: { claudeOAuthManualCheckEnabled: boolean },
): Promise<{ ok: true; policy: ProviderQuotaPolicy }> {
  return await hubFetch<{ ok: true; policy: ProviderQuotaPolicy }>(
    hubUrl,
    "/api/v1/settings/provider-quota",
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function fetchCustomQuotaProviders(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ providers: CustomQuotaProviderView[] }> {
  return await hubFetch<{ providers: CustomQuotaProviderView[] }>(
    hubUrl,
    "/api/v1/cli-quota/custom-providers",
    signal ? { signal } : undefined,
  );
}

export async function upsertCustomQuotaProvider(
  hubUrl: string,
  payload: CustomQuotaProviderUpsertInput,
): Promise<{ ok: true; provider: CustomQuotaProviderView }> {
  return await hubFetch<{ ok: true; provider: CustomQuotaProviderView }>(
    hubUrl,
    "/api/v1/cli-quota/custom-providers",
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function deleteCustomQuotaProvider(
  hubUrl: string,
  id: string,
): Promise<{ ok: true; id: string; deleted: true }> {
  return await hubFetch<{ ok: true; id: string; deleted: true }>(
    hubUrl,
    `/api/v1/cli-quota/custom-providers/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
    },
  );
}

export async function testCustomQuotaProvider(
  hubUrl: string,
  id: string,
): Promise<CustomQuotaProviderTestResponse> {
  return await hubFetch<CustomQuotaProviderTestResponse>(
    hubUrl,
    `/api/v1/cli-quota/custom-providers/${encodeURIComponent(id)}/test`,
    {
      method: "POST",
    },
  );
}

// ─── ACP Provider-Native Slash Commands, Modes, Extra ConfigOptions & Compact ───────────────

export type NativeSlashCommandTier = "workflow" | "info" | "skill" | "blocked";

export type NativeSlashCommandAction =
  | "mode_toggle"
  | "immediate"
  | "prompt_prefix"
  | "nous_remap"
  | "blocked";

export interface ProviderSlashCommand {
  name: string;
  description: string;
  inputHint?: string | null;
  tier: NativeSlashCommandTier;
  action: NativeSlashCommandAction;
  semanticTags: string[];
  remapTarget?: string | null;
  targetModeId?: string | null;
}

export type ProviderModeSemantic =
  | "default"
  | "plan"
  | "accept_edits"
  | "auto"
  | "bypass"
  | "custom";

export interface ProviderMode {
  id: string;
  name: string;
  description?: string | null;
  semantic: ProviderModeSemantic;
  requiresWritePermission: boolean;
}

export interface ProviderExtraConfigOptionItem {
  value: string;
  name: string;
  description?: string | null;
}

export interface ProviderExtraConfigOption {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select";
  currentValue: string;
  options: ProviderExtraConfigOptionItem[];
}

export interface SessionNativeGoalState {
  objective: string;
  status: string;
  tokenBudget?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  updatedAt?: number;
}

export type ProviderNativeCapabilitiesSource = "live" | "fallback";

export interface ProviderCapabilityModelOption {
  id: string;
  label: string;
  description?: string | null;
  contextWindowTokens?: number;
  supportedEfforts?: string[];
  supportsEffort?: boolean;
}

export interface ProviderNativeCapabilitiesSnapshot {
  provider: string;
  source?: ProviderNativeCapabilitiesSource;
  availableCommands: ProviderSlashCommand[];
  availableModes: ProviderMode[];
  currentModeId?: string | null;
  extraConfigOptions: ProviderExtraConfigOption[];
  availableModels?: ProviderCapabilityModelOption[];
  availableEfforts?: string[];
  supportsEffort?: boolean;
  supportsSteer?: boolean;
  supportsCompact: boolean;
  goalState?: SessionNativeGoalState | null;
  updatedAt: number;
}

export interface SessionSetModeResponse {
  ok: true;
  session: SessionSummary;
  currentModeId: string;
  appliedLive: boolean;
  reason?: string;
  snapshot: ProviderNativeCapabilitiesSnapshot;
}

export interface SessionSetConfigOptionResponse {
  ok: true;
  session: SessionSummary;
  configId: string;
  value: string;
  appliedLive: boolean;
  reason?: string;
  snapshot: ProviderNativeCapabilitiesSnapshot;
}

export interface SessionCompactResponse {
  sessionId?: string;
  turnIndex?: number;
  runId?: string;
  rolledOverFrom?: string;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
}

export async function fetchSessionNativeCapabilities(
  hubUrl: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ProviderNativeCapabilitiesSnapshot> {
  return await hubFetch<ProviderNativeCapabilitiesSnapshot>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/native-capabilities`,
    signal ? { signal } : undefined,
  );
}

export async function setSessionNativeMode(
  hubUrl: string,
  sessionId: string,
  modeId: string,
): Promise<SessionSetModeResponse> {
  return await hubFetch<SessionSetModeResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/mode`,
    {
      method: "POST",
      body: JSON.stringify({ modeId }),
    },
  );
}

export async function setSessionNativeConfigOption(
  hubUrl: string,
  sessionId: string,
  configId: string,
  value: string,
): Promise<SessionSetConfigOptionResponse> {
  return await hubFetch<SessionSetConfigOptionResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/config-option`,
    {
      method: "POST",
      body: JSON.stringify({ configId, value }),
    },
  );
}

export type GlobalSearchEntityType =
  | "sessions"
  | "messages"
  | "workstreams"
  | "docs"
  | "knowledge"
  | "memory"
  | "bookmarks";

export type GlobalSearchHitType =
  | "session"
  | "message"
  | "workstream"
  | "doc"
  | "knowledge"
  | "memory"
  | "bookmark";

export interface GlobalSearchHitUnified {
  type: GlobalSearchHitType;
  id: string;
  title: string;
  snippet: string;
  score: number;
  updatedAt: number;
  sessionId?: string;
  workstreamId?: string;
  slug?: string;
  botId?: string;
  turnIndex?: number;
  role?: string;
  tags?: string[];
  knowledgeKind?: "skill" | "invariant" | "soul";
  path?: string;
  source?: string;
  category?: string;
  memoryKey?: string;
  scope?: string;
  note?: string;
}

export interface TurnBookmarkDto {
  id: string;
  sessionId: string;
  turnIndex: number;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export type BulkSessionsAction = "archive" | "unarchive" | "delete" | "add_tag" | "remove_tag";

export type BulkSessionSkipReason = "ACTIVE_RUN" | "PENDING_APPROVAL" | "NOT_FOUND";

export interface BulkSessionsRequestDto {
  sessionIds: string[];
  action: BulkSessionsAction;
  tag?: string;
  cancelPendingWakeups?: boolean;
}

export interface BulkSessionsResultDto {
  action: BulkSessionsAction;
  succeededIds: string[];
  skipped: Array<{
    sessionId: string;
    reason: BulkSessionSkipReason;
  }>;
}

export interface UpdateSessionPatchDto {
  title?: string | null;
  archived?: boolean;
  pinned?: boolean;
  tags?: string[];
  workstreamId?: string | null;
  stageTag?: string | null;
  contextMode?: SessionContextMode;
  cancelPendingWakeups?: boolean;
  includeSubtree?: boolean;
}

export async function fetchGlobalSearchUnified(
  hubUrl: string,
  params: {
    q: string;
    types?: readonly GlobalSearchEntityType[];
    limit?: number;
    botId?: string;
    workstreamId?: string;
    tag?: string;
    includeArchived?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ hits: GlobalSearchHitUnified[] }> {
  const qs = new URLSearchParams();
  qs.set("q", params.q);
  if (params.types && params.types.length > 0) qs.set("types", params.types.join(","));
  if (typeof params.limit === "number") qs.set("limit", String(params.limit));
  if (params.botId) qs.set("botId", params.botId);
  if (params.workstreamId) qs.set("workstreamId", params.workstreamId);
  if (params.tag) qs.set("tag", params.tag);
  if (params.includeArchived !== undefined) qs.set("includeArchived", String(params.includeArchived));
  return await hubFetch<{ hits: GlobalSearchHitUnified[] }>(
    hubUrl,
    `/api/v1/search/global?${qs.toString()}`,
    params.signal ? { signal: params.signal } : undefined,
  );
}

export async function fetchBookmarks(
  hubUrl: string,
  opts?: { sessionId?: string; q?: string; limit?: number; signal?: AbortSignal },
): Promise<{ bookmarks: TurnBookmarkDto[] }> {
  const qs = new URLSearchParams();
  if (opts?.sessionId) qs.set("sessionId", opts.sessionId);
  if (opts?.q) qs.set("q", opts.q);
  if (typeof opts?.limit === "number") qs.set("limit", String(opts.limit));
  const queryStr = qs.toString();
  return await hubFetch<{ bookmarks: TurnBookmarkDto[] }>(
    hubUrl,
    `/api/v1/bookmarks${queryStr ? `?${queryStr}` : ""}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function upsertBookmarkApi(
  hubUrl: string,
  sessionId: string,
  turnIndex: number,
  note?: string,
): Promise<{ bookmark: TurnBookmarkDto }> {
  return await hubFetch<{ bookmark: TurnBookmarkDto }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
    {
      method: "POST",
      body: JSON.stringify({
        turnIndex,
        ...(note !== undefined ? { note } : {}),
      }),
    },
  );
}

export async function deleteBookmarkApi(
  hubUrl: string,
  sessionId: string,
  turnIndex: number,
): Promise<{ ok: true; deleted: boolean }> {
  return await hubFetch<{ ok: true; deleted: boolean }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(String(turnIndex))}`,
    {
      method: "DELETE",
    },
  );
}

export async function bulkSessionsApi(
  hubUrl: string,
  req: BulkSessionsRequestDto,
): Promise<BulkSessionsResultDto> {
  return await hubFetch<BulkSessionsResultDto>(hubUrl, "/api/v1/sessions/bulk", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export async function updateSessionApi(
  hubUrl: string,
  sessionId: string,
  patch: UpdateSessionPatchDto,
): Promise<{ session: SessionSummary }> {
  return await hubFetch<{ session: SessionSummary }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function clearSessionPlan(
  hubUrl: string,
  sessionId: string,
): Promise<{ ok: true; sessionId: string; cleared: boolean; session: SessionSummary }> {
  return await hubFetch<{
    ok: true;
    sessionId: string;
    cleared: boolean;
    session: SessionSummary;
  }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}/plan`, {
    method: "DELETE",
  });
}

export async function triggerSessionCompact(
  hubUrl: string,
  sessionId: string,
  opts?: { cwd?: string; useSandbox?: boolean },
): Promise<SessionCompactResponse> {
  return await hubFetch<SessionCompactResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
    {
      method: "POST",
      headers: {
        "x-caller-id": "nous-cockpit",
        "idempotency-key": `compact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      },
      body: JSON.stringify({
        ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        ...(opts?.useSandbox !== undefined ? { useSandbox: opts.useSandbox } : {}),
      }),
    },
  );
}

// ---------- Executable Multi-Step Workflow Recipes & Runs ----------

export type RecipeInputFieldType = "string" | "number" | "boolean" | "select";

export interface RecipeInputField {
  key: string;
  label: string;
  type: RecipeInputFieldType;
  required?: boolean;
  defaultValue?: string;
  options?: string[];
  description?: string;
}

export interface RecipeStage {
  id: string;
  name: string;
  botId?: string;
  botSlug?: string;
  promptTemplate: string;
  contextMode?: "standard" | "minimal";
  approvalGate?: boolean;
  approvalPrompt?: string;
  dependsOn?: string[];
  maxRetries?: number;
}

export interface WorkflowRecipeRecord {
  slug: string;
  name: string;
  description: string;
  version?: number;
  inputs: RecipeInputField[];
  stages: RecipeStage[];
  tags?: string[];
  builtin?: boolean;
  overridesBuiltin?: boolean;
  path?: string;
}

export type WorkflowRunStatus =
  | "running"
  | "waiting_gate"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkflowStageRunStatus =
  | "pending"
  | "running"
  | "waiting_gate"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkflowStageRunRecord {
  stageId: string;
  stageName: string;
  stageIndex: number;
  status: WorkflowStageRunStatus;
  sessionId: string | null;
  botId: string | null;
  decisionId: string | null;
  approvalGate: boolean;
  dependsOn: string[];
  retryCount: number;
  maxRetries: number;
  summaryText: string | null;
  errorText: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface WorkflowRunRecord {
  id: string;
  recipeSlug: string;
  recipeName: string;
  workstreamId: string;
  status: WorkflowRunStatus;
  origin: "manual" | "hook_recipe" | "cli";
  triggerHookId?: string | null;
  inputs: Record<string, unknown>;
  currentStageId: string | null;
  stages: WorkflowStageRunRecord[];
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  errorText: string | null;
}

export async function fetchRecipes(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ recipes: WorkflowRecipeRecord[] }> {
  return await hubFetch<{ recipes: WorkflowRecipeRecord[] }>(
    hubUrl,
    "/api/v1/recipes",
    signal ? { signal } : undefined,
  );
}

export async function fetchRecipe(
  hubUrl: string,
  slug: string,
  signal?: AbortSignal,
): Promise<{ recipe: WorkflowRecipeRecord }> {
  return await hubFetch<{ recipe: WorkflowRecipeRecord }>(
    hubUrl,
    `/api/v1/recipes/${encodeURIComponent(slug)}`,
    signal ? { signal } : undefined,
  );
}

export async function saveRecipe(
  hubUrl: string,
  slug: string,
  recipe: Omit<WorkflowRecipeRecord, "builtin" | "overridesBuiltin" | "path"> & {
    commitMessage?: string;
  },
): Promise<{ recipe: WorkflowRecipeRecord; path: string; commitOid: string; changed: boolean }> {
  return await hubFetch<{
    recipe: WorkflowRecipeRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }>(hubUrl, `/api/v1/recipes/${encodeURIComponent(slug)}`, {
    method: "PUT",
    body: JSON.stringify(recipe),
  });
}

export async function deleteRecipe(
  hubUrl: string,
  slug: string,
): Promise<{ ok: true; slug: string; path: string; commitOid: string; deleted: true }> {
  return await hubFetch<{ ok: true; slug: string; path: string; commitOid: string; deleted: true }>(
    hubUrl,
    `/api/v1/recipes/${encodeURIComponent(slug)}`,
    { method: "DELETE" },
  );
}

export async function runRecipe(
  hubUrl: string,
  slug: string,
  input?: {
    inputs?: Record<string, unknown>;
    workstreamId?: string;
    title?: string;
  },
): Promise<{ run: WorkflowRunRecord }> {
  return await hubFetch<{ run: WorkflowRunRecord }>(
    hubUrl,
    `/api/v1/recipes/${encodeURIComponent(slug)}/run`,
    {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    },
  );
}

export async function fetchRecipeRuns(
  hubUrl: string,
  filter?: {
    recipe?: string;
    workstreamId?: string;
    status?: WorkflowRunStatus | "all";
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<{ runs: WorkflowRunRecord[] }> {
  const qs = new URLSearchParams();
  if (filter?.recipe) qs.set("recipe", filter.recipe);
  if (filter?.workstreamId) qs.set("workstreamId", filter.workstreamId);
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.limit) qs.set("limit", String(filter.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return await hubFetch<{ runs: WorkflowRunRecord[] }>(
    hubUrl,
    `/api/v1/recipe-runs${suffix}`,
    signal ? { signal } : undefined,
  );
}

export async function fetchRecipeRun(
  hubUrl: string,
  runId: string,
  signal?: AbortSignal,
): Promise<{ run: WorkflowRunRecord }> {
  return await hubFetch<{ run: WorkflowRunRecord }>(
    hubUrl,
    `/api/v1/recipe-runs/${encodeURIComponent(runId)}`,
    signal ? { signal } : undefined,
  );
}

export async function approveRecipeGate(
  hubUrl: string,
  runId: string,
  input?: { stageId?: string; note?: string },
): Promise<{ run: WorkflowRunRecord }> {
  return await hubFetch<{ run: WorkflowRunRecord }>(
    hubUrl,
    `/api/v1/recipe-runs/${encodeURIComponent(runId)}/approve-gate`,
    {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    },
  );
}

export async function cancelRecipeRun(
  hubUrl: string,
  runId: string,
  reason?: string,
): Promise<{ run: WorkflowRunRecord }> {
  return await hubFetch<{ run: WorkflowRunRecord }>(
    hubUrl,
    `/api/v1/recipe-runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    },
  );
}

// ---------- Desktop CUA Control Deck APIs ----------

export type DesktopCuaSensitiveCategory =
  | "password_manager"
  | "security_agent"
  | "terminal"
  | "browser"
  | "im_mail"
  | "system_settings"
  | "none";

export interface DesktopCuaVerifiedAppIdentity {
  appId: string;
  pid: number;
  processStartTimeMs?: number;
  bundleId?: string;
  executablePath?: string;
  packageFamilyName?: string;
  signingTeamId?: string;
  codeSignValid?: boolean;
  elevated?: boolean;
  sensitiveCategory?: DesktopCuaSensitiveCategory;
}

export interface DesktopCuaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopCuaAppInfo {
  app: DesktopCuaVerifiedAppIdentity;
  name: string;
  active: boolean;
  windowCount: number;
}

export interface DesktopCuaAppsResult {
  apps: DesktopCuaAppInfo[];
}

export interface DesktopCuaWindowInfo {
  windowId: string;
  pid: number;
  processStartTimeMs?: number;
  title: string;
  app: DesktopCuaVerifiedAppIdentity;
  bounds: DesktopCuaRect;
  dpiScale: number;
  minimized: boolean;
  focused: boolean;
  elevated: boolean;
}

export interface DesktopCuaWindowsResult {
  windows: DesktopCuaWindowInfo[];
}

export interface DesktopCuaA11yNode {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  bounds?: DesktopCuaRect;
  enabled?: boolean;
  focused?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children?: DesktopCuaA11yNode[];
}

export interface DesktopCuaSnapshotRequest {
  windowId: string;
  maxDepth?: number;
  interactiveOnly?: boolean;
  delta?: boolean;
  baseSnapshotId?: string;
}

export interface DesktopCuaSnapshotResult {
  snapshotId: string;
  windowId: string;
  app: DesktopCuaVerifiedAppIdentity;
  bounds: DesktopCuaRect;
  dpiScale: number;
  tree: DesktopCuaA11yNode[];
  redactedPasswordCount: number;
  nodeCount: number;
}

export interface DesktopCuaScreenshotRequest {
  windowId: string;
  annotated?: boolean;
  format?: "jpeg" | "png";
  quality?: number;
  maxWidth?: number;
}

export interface DesktopCuaMaterializedScreenshot {
  nodeId: string;
  screenshotId: string;
  windowId: string;
  app: DesktopCuaVerifiedAppIdentity;
  artifactId: string;
  mime: string;
  mimeType: "image/jpeg" | "image/png";
  byteSize: number;
  sha256: string;
  filename: string;
  downloadUrl: string;
  expiresAt: number | null;
  imageSizePx: { width: number; height: number };
  windowBoundsLogical: DesktopCuaRect;
  dpiScale: number;
  redactedRegionsCount: number;
  borderShown?: boolean;
  captureBackend?: string;
}

export type DesktopCuaActionName =
  | "click"
  | "double_click"
  | "right_click"
  | "set_value"
  | "type_text"
  | "press_key"
  | "scroll"
  | "focus"
  | "move_resize"
  | "launch_app";

export type DesktopCuaScrollDirection = "up" | "down" | "left" | "right";
export type DesktopCuaFocusPolicy = "background_only" | "allow_focus";

export interface DesktopCuaActionRequest {
  windowId?: string;
  action: DesktopCuaActionName;
  target?: string;
  snapshotId?: string;
  point?: {
    x: number;
    y: number;
    space: "image_px" | "window_norm";
    screenshotId?: string;
  };
  text?: string;
  keys?: string[];
  direction?: DesktopCuaScrollDirection;
  amount?: number;
  bounds?: DesktopCuaRect;
  appId?: string;
  focusPolicy?: DesktopCuaFocusPolicy;
}

export interface DesktopCuaActionResult {
  ok: boolean;
  action: DesktopCuaActionName;
  windowId?: string;
  tierUsed?: "a11y_semantic" | "background_event" | "foreground_input" | "window_api";
  focusChanged?: boolean;
  detail?: string;
}

export async function fetchNodeComputerCapabilities(
  hubUrl: string,
  nodeId: string,
  opts?: { refresh?: boolean; signal?: AbortSignal },
): Promise<DesktopCuaCapabilitiesSummary> {
  const qs = opts?.refresh ? "?refresh=true" : "";
  return await hubFetch<DesktopCuaCapabilitiesSummary>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/capabilities${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchNodeComputerApps(
  hubUrl: string,
  nodeId: string,
  opts?: { includeBackground?: boolean; signal?: AbortSignal },
): Promise<DesktopCuaAppsResult> {
  const qs =
    opts?.includeBackground !== undefined
      ? `?includeBackground=${opts.includeBackground ? "true" : "false"}`
      : "";
  return await hubFetch<DesktopCuaAppsResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/apps${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function fetchNodeComputerWindows(
  hubUrl: string,
  nodeId: string,
  opts?: { appId?: string; includeMinimized?: boolean; signal?: AbortSignal },
): Promise<DesktopCuaWindowsResult> {
  const params = new URLSearchParams();
  if (opts?.appId?.trim()) params.set("appId", opts.appId.trim());
  if (opts?.includeMinimized !== undefined) {
    params.set("includeMinimized", opts.includeMinimized ? "true" : "false");
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  return await hubFetch<DesktopCuaWindowsResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/windows${qs}`,
    opts?.signal ? { signal: opts.signal } : undefined,
  );
}

export async function captureNodeComputerSnapshot(
  hubUrl: string,
  nodeId: string,
  body: DesktopCuaSnapshotRequest,
): Promise<DesktopCuaSnapshotResult> {
  return await hubFetch<DesktopCuaSnapshotResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/snapshot`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function captureNodeComputerScreenshot(
  hubUrl: string,
  nodeId: string,
  body: DesktopCuaScreenshotRequest,
): Promise<DesktopCuaMaterializedScreenshot> {
  return await hubFetch<DesktopCuaMaterializedScreenshot>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/screenshot`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function runNodeComputerAction(
  hubUrl: string,
  nodeId: string,
  body: DesktopCuaActionRequest,
): Promise<DesktopCuaActionResult> {
  return await hubFetch<DesktopCuaActionResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/action`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

// ---------- IM Channel Bridge Management Console APIs ----------

export type ChannelNonOwnerMode = "read_only_l0" | "ignore";

export interface ChannelAdapterStatusSummary {
  id: string;
  platform: string;
  connected: boolean;
  lastInboundAt: number | null;
  lastOutboundAt: number | null;
  lastError: string | null;
  bindingCount: number;
  configuredAuth: boolean;
}

export interface ChannelBindingSummary {
  channelId: string;
  conversationKey: string;
  sessionId: string;
  botId: string | null;
  updatedAt: number;
  metaSummary: Record<string, string | number | boolean | null>;
}

export interface ChannelConfigState {
  nonOwnerMode: ChannelNonOwnerMode;
  defaultBotId: string | null;
}

export interface ChannelListResponse {
  channels: ChannelAdapterStatusSummary[];
  config: ChannelConfigState;
  totalBindings: number;
}

export interface ChannelBindingsListResponse {
  channelId: string;
  bindings: ChannelBindingSummary[];
}

export interface SessionChannelBindingsResponse {
  sessionId: string;
  bindings: ChannelBindingSummary[];
}

export interface ChannelTestPingResponse {
  ok: boolean;
  channelId: string;
  externalMessageId?: string;
  targetChatId?: string;
  message?: string;
}

export async function fetchChannels(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<ChannelListResponse> {
  return await hubFetch<ChannelListResponse>(
    hubUrl,
    "/api/v1/channels",
    signal ? { signal } : undefined,
  );
}

export async function fetchChannelBindings(
  hubUrl: string,
  channelId: string,
  signal?: AbortSignal,
): Promise<ChannelBindingsListResponse> {
  return await hubFetch<ChannelBindingsListResponse>(
    hubUrl,
    `/api/v1/channels/${encodeURIComponent(channelId)}/bindings`,
    signal ? { signal } : undefined,
  );
}

export async function fetchSessionChannelBindings(
  hubUrl: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionChannelBindingsResponse> {
  return await hubFetch<SessionChannelBindingsResponse>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/channel-bindings`,
    signal ? { signal } : undefined,
  );
}

export async function rebindChannelConversation(
  hubUrl: string,
  channelId: string,
  body: { conversationKey: string; sessionId: string },
): Promise<{ ok: true; binding: ChannelBindingSummary }> {
  return await hubFetch<{ ok: true; binding: ChannelBindingSummary }>(
    hubUrl,
    `/api/v1/channels/${encodeURIComponent(channelId)}/bindings`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
}

export async function unbindChannelConversation(
  hubUrl: string,
  channelId: string,
  conversationKey: string,
): Promise<{ ok: true; deleted: boolean; channelId: string; conversationKey: string }> {
  return await hubFetch<{ ok: true; deleted: boolean; channelId: string; conversationKey: string }>(
    hubUrl,
    `/api/v1/channels/${encodeURIComponent(channelId)}/bindings/${encodeURIComponent(conversationKey)}`,
    {
      method: "DELETE",
    },
  );
}

export async function sendChannelTestPing(
  hubUrl: string,
  channelId: string,
  body?: { targetChatId?: string; text?: string },
): Promise<ChannelTestPingResponse> {
  return await hubFetch<ChannelTestPingResponse>(
    hubUrl,
    `/api/v1/channels/${encodeURIComponent(channelId)}/test`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}

export async function updateChannelsConfig(
  hubUrl: string,
  patch: { nonOwnerMode?: ChannelNonOwnerMode; defaultBotId?: string | null },
): Promise<{ ok: true; config: ChannelConfigState }> {
  return await hubFetch<{ ok: true; config: ChannelConfigState }>(
    hubUrl,
    "/api/v1/channels/config",
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

// ---------- Session Follow-Up Prompt Queue ----------

export type QueuedTurnStatus = "queued" | "dispatched" | "cancelled";

export interface QueuedTurnItem {
  id: string;
  sessionId: string;
  position: number;
  userPrompt: string;
  artifacts: UploadedArtifactRef[];
  cwd?: string | null;
  status: QueuedTurnStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SessionQueueState {
  sessionId: string;
  paused: boolean;
  pauseReason: string | null;
  items: QueuedTurnItem[];
}

export async function fetchSessionQueue(
  hubUrl: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ queue: SessionQueueState }> {
  return await hubFetch<{ queue: SessionQueueState }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue`,
    signal ? { signal } : undefined,
  );
}

export async function enqueueSessionTurn(
  hubUrl: string,
  sessionId: string,
  payload: {
    userPrompt: string;
    artifacts?: UploadedArtifactRef[];
    cwd?: string;
    dispatchIfIdle?: boolean;
  },
): Promise<{ item: QueuedTurnItem; queue: SessionQueueState; dispatched?: boolean }> {
  return await hubFetch<{ item: QueuedTurnItem; queue: SessionQueueState; dispatched?: boolean }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue`,
    {
      method: "POST",
      headers: { "x-caller-id": "nous-cockpit" },
      body: JSON.stringify(payload),
    },
  );
}

export async function updateQueuedTurn(
  hubUrl: string,
  sessionId: string,
  itemId: string,
  payload: { userPrompt?: string; position?: number },
): Promise<{ item: QueuedTurnItem; queue: SessionQueueState }> {
  return await hubFetch<{ item: QueuedTurnItem; queue: SessionQueueState }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );
}

export async function deleteQueuedTurn(
  hubUrl: string,
  sessionId: string,
  itemId: string,
): Promise<{ ok: true; removed: boolean; queue: SessionQueueState }> {
  return await hubFetch<{ ok: true; removed: boolean; queue: SessionQueueState }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`,
    { method: "DELETE" },
  );
}

export async function clearSessionQueue(
  hubUrl: string,
  sessionId: string,
): Promise<{ ok: true; clearedCount: number; queue: SessionQueueState }> {
  return await hubFetch<{ ok: true; clearedCount: number; queue: SessionQueueState }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue`,
    { method: "DELETE" },
  );
}

export async function resumeSessionQueue(
  hubUrl: string,
  sessionId: string,
  payload?: { cwd?: string },
): Promise<{ ok: true; dispatched: boolean; queue: SessionQueueState }> {
  return await hubFetch<{ ok: true; dispatched: boolean; queue: SessionQueueState }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/resume`,
    {
      method: "POST",
      headers: { "x-caller-id": "nous-cockpit" },
      body: JSON.stringify(payload ?? {}),
    },
  );
}

export type SteerStrategy = "auto" | "interrupt" | "followup";

export async function promoteQueuedTurnToSteer(
  hubUrl: string,
  sessionId: string,
  itemId: string,
  opts?: { strategy?: SteerStrategy },
): Promise<{
  ok: boolean;
  delivered: boolean;
  runId?: string;
  steerId?: string;
  mode?: string;
  queue: SessionQueueState;
}> {
  return await hubFetch<{
    ok: boolean;
    delivered: boolean;
    runId?: string;
    steerId?: string;
    mode?: string;
    queue: SessionQueueState;
  }>(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}/promote-steer`,
    {
      method: "POST",
      ...(opts?.strategy ? { body: JSON.stringify({ strategy: opts.strategy }) } : {}),
    },
  );
}


