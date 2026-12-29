import { CliError, printOut, type CliContext } from "../cli-helpers.js";

const HARD_L2_RULE_SET = new Set([
  "privilege_escalation",
  "git_push_dangerous",
  "git_reset_hard",
  "git_clean_force",
  "remote_script_pipe_shell",
  "remote_script_process_sub",
  "remote_script_eval",
  "system_destructive_cmd",
  "chmod_recursive_777",
  "sql_destructive_ddl",
  "ifs_obfuscated_high_risk_cmd",
  "rm_unquoted_expansion",
  "nous_channel_send",
  "hub_tool:nous_channel_send",
]);

function isHardL2RuleLocal(matchedRule: string | undefined | null): boolean {
  const norm = matchedRule?.trim();
  if (!norm) return false;
  if (HARD_L2_RULE_SET.has(norm)) return true;
  return (
    norm.startsWith("hub_tool:nous_channel_send:") ||
    norm.startsWith("hub_hook:") ||
    norm.startsWith("invariant_guard:")
  );
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

interface SecretPattern {
  regex: RegExp;
  replacement?: string;
}

const DISPLAY_SECRET_PATTERNS: SecretPattern[] = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,
  },
  {
    regex: /\bnous_(?:enroll_)?[a-f0-9]{16,}\b/gi,
  },
  {
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/g,
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    regex: /(?<![A-Za-z0-9_])(bot)?\d{7,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@"'`<>{}]*:)(?!\[REDACTED(?:_[A-Z0-9]+)?\]@)([^/@?#\s"'`<>{}]+)(@[^\s/"'`<>{}]+)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /([?&#](?:token|access_token|id_token|refresh_token|api_key|apikey|code|secret|password|passwd|session_id|sid|auth|sig|signature)=)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^&#\s"'`<>()[\]{};,]*\.\.\.)([^&#\s"'`<>()[\]{};,]+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /\b(Bearer[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])[A-Za-z0-9._~+/-]{12,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])(["']?(?:Proxy-)?Authorization["']?[ \t]*:[ \t]*["']?(?:Basic|Token)[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([A-Za-z0-9._~+/-]{4,}=*)(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])(["']?X-(?:API-Key|Auth-Token)["']?[ \t]*:[ \t]*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([^\s"'`,;}\]\r\n]{4,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])(["']?(?:Set-)?Cookie["']?[ \t]*:[ \t]*["'])(?!\[REDACTED(?:_[A-Z0-9]+)?\]["'])(?!<[^>"'\r\n]+>["'])(?!\$\{)(?!\$[A-Z_])([^"'\r\n]+)(["'])/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])((?:Set-)?Cookie[ \t]*:[ \t]*)(?=\S)(?!\[REDACTED(?:_[A-Z0-9]+)?\](?:[ \t]*(?:[\r\n"']|$)))(?!<[^>\r\n"']+>(?:[\r\n"']|$))(?!\$\{)(?!\$[A-Z_])([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex:
      /(?<!\b(?:const|let|var)\s+)\b((?:[A-Z0-9_]*_)?(?:app_secret|bot_token|api[_-]?key|auth_token|access_token|refresh_token|private_key|client_secret|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()([A-Za-z0-9_\-.+/@!$%^&*:=]{8,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

export function sanitizeDisplayText(raw: unknown, maxLen = 120): string {
  if (raw === null || raw === undefined) return "";
  let text = String(raw);
  text = text.replace(ANSI_ESCAPE_RE, "");
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ");
  for (const { regex, replacement } of DISPLAY_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    text = text.replace(regex, replacement ?? "[REDACTED_SECRET]");
  }
  text = text.replace(/\s+/g, " ").trim();
  if (maxLen > 3 && text.length > maxLen) {
    return `${text.slice(0, maxLen - 1)}…`;
  }
  return text;
}

export interface RawHealthPayload {
  ok?: boolean;
  version?: string;
  pid?: number;
  uptimeMs?: number;
  timestamp?: number;
  profile?: string;
  nodes?: {
    total?: number;
    online?: number;
    onlineIds?: string[];
  };
}

export interface RawNodePayload {
  id: string;
  name?: string;
  platform?: string;
  arch?: string;
  status?: string;
  capabilities?: {
    agentBrowser?: boolean;
    desktopCua?: {
      available?: boolean;
      provider?: string;
    };
  };
  lastHeartbeat?: number;
  cpuLoadPct?: number | null;
  memoryUsedMb?: number | null;
  agentVersion?: string | null;
}

export interface RawBotPayload {
  id: string;
  name?: string;
  slug?: string;
}

export interface RawSessionPayload {
  id: string;
  botId: string;
  nodeId: string;
  title?: string | null;
  branchName?: string | null;
  provider?: string;
  model?: string;
  status?: string;
  derivedState?: string;
  stepCount?: number;
  turnCount?: number;
  archived?: boolean;
  activeTurnStartedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface RawApprovalPayload {
  approvalId: string;
  sessionId?: string;
  nodeId?: string;
  sessionTitle?: string | null;
  toolName?: string;
  summary?: string;
  commandPreview?: string;
  matchedRule?: string;
  denyAllowSession?: boolean;
  riskTier?: "hard_l2" | "soft_l2" | string;
  createdAt?: number;
}

export interface RawDecisionPayload {
  id: string;
  sessionId?: string;
  botName?: string | null;
  title?: string;
  question?: string;
  createdAt?: number;
}

export interface RawFailedJobPayload {
  jobId: string;
  sessionId?: string;
  nodeId?: string;
  sessionTitle?: string | null;
  errorText?: string | null;
  finishedAt?: number | null;
  createdAt?: number;
}

export interface RawBrowserTakeoverPayload {
  id: string;
  sessionId?: string;
  nodeId?: string;
  profileId?: string;
  reason?: string;
  createdAt?: number;
}

export interface RawTerminalAttentionPayload {
  id: string;
  nodeId?: string;
  nodeName?: string;
  terminalName?: string | null;
  terminalAddress?: string;
  agentKind?: string | null;
  state?: string;
  snippet?: string | null;
  lastSeenAt?: number;
  firstSeenAt?: number;
}

export interface RawBootstrapPayload {
  networkBoundary?: string;
  nodes?: RawNodePayload[];
  bots?: RawBotPayload[];
  sessions?: RawSessionPayload[];
  inbox?: {
    generatedAt?: number;
    totalCount?: number;
    pendingApprovals?: RawApprovalPayload[];
    pendingDecisions?: RawDecisionPayload[];
    pendingDrafts?: Array<{ id?: string; title?: string; createdAt?: number }>;
    pendingTakeovers?: RawBrowserTakeoverPayload[];
    pendingTerminalAttention?: RawTerminalAttentionPayload[];
    offlineNodes?: Array<{ id: string; name?: string; lastHeartbeat?: number }>;
    failedJobs?: RawFailedJobPayload[];
  };
}

export type UrgentInboxKind =
  | "hard_l2_approval"
  | "soft_l2_approval"
  | "decision"
  | "browser_takeover"
  | "terminal_attention"
  | "failed_job"
  | "offline_node";

export interface ClusterStatusNodeSummary {
  id: string;
  name: string;
  platform: string;
  arch: string;
  status: string;
  cpuLoadPct: number | null;
  memoryUsedMb: number | null;
  desktopCua: boolean;
  browserCua: boolean;
  agentVersion: string | null;
  lastHeartbeat: number;
}

export interface ClusterStatusSessionSummary {
  id: string;
  title: string | null;
  botId: string;
  botName: string;
  nodeId: string;
  status: string;
  derivedState: string;
  bucket: "needs_you" | "running" | "waiting";
  provider: string;
  model: string;
  stepCount: number;
  turnCount: number;
  branchName: string | null;
  elapsedMs: number;
  updatedAt: number;
}

export interface ClusterStatusUrgentItem {
  kind: UrgentInboxKind;
  id: string;
  summary: string;
  sessionId?: string;
  nodeId?: string;
  createdAt: number;
}

export interface ClusterStatusSummary {
  ok: true;
  fetchedAt: number;
  hub: {
    url: string;
    profile: string;
    version: string;
    networkBoundary: string;
    pid: number | null;
    uptimeMs: number;
    nodesOnline: number;
    nodesTotal: number;
    activeSessionsCount: number;
    needsYouCount: number;
  };
  nodes: ClusterStatusNodeSummary[];
  botsCount: number;
  sessions: {
    total: number;
    activeCount: number;
    runningCount: number;
    needsYouCount: number;
    waitingCount: number;
    items: ClusterStatusSessionSummary[];
  };
  inbox: {
    totalCount: number;
    hardL2ApprovalsCount: number;
    softL2ApprovalsCount: number;
    approvalsCount: number;
    decisionsCount: number;
    failedJobsCount: number;
    browserTakeoversCount: number;
    terminalAttentionCount: number;
    draftsCount: number;
    offlineNodesCount: number;
    urgentItems: ClusterStatusUrgentItem[];
  };
}

export interface ClusterStatusErrorResult {
  ok: false;
  fetchedAt: number;
  hub: {
    url: string;
    reachable: boolean;
  };
  errorCode: "HUB_UNREACHABLE" | "HUB_UNAUTHORIZED" | "HUB_ERROR";
  error: string;
  diagnostics: string[];
}

export type ClusterStatusResult = ClusterStatusSummary | ClusterStatusErrorResult;

export function shouldUseAnsiColor(opts: {
  noColorFlag?: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.noColorFlag) return false;
  const env = opts.env ?? process.env;
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === "dumb") return false;
  return Boolean(opts.isTTY);
}

export function parseWatchIntervalSeconds(raw: unknown): number | null {
  if (raw === undefined || raw === false || raw === null) return null;
  if (raw === true) return 3;
  const trimmed = String(raw).trim();
  if (!trimmed) return 3;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid --watch interval "${raw}": must be an integer >= 1 second (e.g. --watch 3).`,
    );
  }
  const sec = Number(trimmed);
  if (!Number.isSafeInteger(sec) || sec < 1 || sec > 86_400) {
    throw new Error(
      `Invalid --watch interval "${raw}": must be an integer between 1 and 86400 seconds.`,
    );
  }
  return sec;
}

function classifyApprovalTier(approval: RawApprovalPayload): "hard_l2" | "soft_l2" {
  if (approval.riskTier === "hard_l2") return "hard_l2";
  if (approval.riskTier === "soft_l2") return "soft_l2";
  if (approval.denyAllowSession === true || isHardL2RuleLocal(approval.matchedRule)) {
    return "hard_l2";
  }
  return "soft_l2";
}

function classifySessionBucket(
  session: RawSessionPayload,
): "needs_you" | "running" | "waiting" | null {
  if (session.archived) return null;
  const status = session.status ?? "idle";
  const derived = session.derivedState;
  if (status === "closed" || derived === "closed") return null;
  if (
    derived === "needs_you" ||
    derived === "error" ||
    status === "awaiting_approval" ||
    status === "paused" ||
    status === "interrupted_unknown"
  ) {
    return "needs_you";
  }
  if (derived === "running" || status === "running" || status === "checkpointing") {
    return "running";
  }
  if (derived === "waiting_wakeup" || derived === "waiting_delegation") {
    return "waiting";
  }
  return null;
}

export function buildClusterStatusSummary(params: {
  hubUrl: string;
  health: RawHealthPayload;
  bootstrap: RawBootstrapPayload;
  now?: number;
}): ClusterStatusSummary {
  const now = params.now ?? Date.now();
  const { health, bootstrap } = params;

  const rawNodes = Array.isArray(bootstrap.nodes) ? bootstrap.nodes : [];
  const rawBots = Array.isArray(bootstrap.bots) ? bootstrap.bots : [];
  const rawSessions = Array.isArray(bootstrap.sessions) ? bootstrap.sessions : [];
  const botsById = new Map(
    rawBots.map((b) => [b.id, sanitizeDisplayText(b.name || b.slug || b.id, 48)]),
  );

  const statusOrder = (status: string): number =>
    status === "online" ? 0 : status === "draining" ? 1 : 2;

  const nodes: ClusterStatusNodeSummary[] = rawNodes
    .map((n) => ({
      id: sanitizeDisplayText(n.id, 64),
      name: sanitizeDisplayText(n.name || n.id, 48),
      platform: sanitizeDisplayText(n.platform || "unknown", 16),
      arch: sanitizeDisplayText(n.arch || "unknown", 16),
      status: sanitizeDisplayText(n.status || "offline", 16),
      cpuLoadPct:
        typeof n.cpuLoadPct === "number" && Number.isFinite(n.cpuLoadPct)
          ? Math.round(n.cpuLoadPct * 10) / 10
          : null,
      memoryUsedMb:
        typeof n.memoryUsedMb === "number" && Number.isFinite(n.memoryUsedMb)
          ? Math.round(n.memoryUsedMb)
          : null,
      desktopCua: Boolean(n.capabilities?.desktopCua?.available),
      browserCua: Boolean(n.capabilities?.agentBrowser),
      agentVersion: n.agentVersion ? sanitizeDisplayText(n.agentVersion, 32) : null,
      lastHeartbeat: typeof n.lastHeartbeat === "number" ? n.lastHeartbeat : 0,
    }))
    .sort((a, b) => statusOrder(a.status) - statusOrder(b.status) || a.name.localeCompare(b.name));

  const nonArchivedSessions = rawSessions.filter((s) => !s.archived && s.status !== "closed");
  const activeSessions: ClusterStatusSessionSummary[] = [];
  let runningCount = 0;
  let needsYouSessionCount = 0;
  let waitingCount = 0;

  for (const s of nonArchivedSessions) {
    const bucket = classifySessionBucket(s);
    if (!bucket) continue;
    if (bucket === "needs_you") needsYouSessionCount++;
    else if (bucket === "running") runningCount++;
    else waitingCount++;

    const referenceTs =
      bucket === "running"
        ? (s.activeTurnStartedAt ?? s.updatedAt ?? s.createdAt ?? now)
        : (s.updatedAt ?? s.createdAt ?? now);
    const elapsedMs = Math.max(0, now - referenceTs);

    activeSessions.push({
      id: sanitizeDisplayText(s.id, 64),
      title: s.title ? sanitizeDisplayText(s.title, 72) : null,
      botId: sanitizeDisplayText(s.botId, 64),
      botName: botsById.get(s.botId) ?? sanitizeDisplayText(s.botId, 48),
      nodeId: sanitizeDisplayText(s.nodeId, 64),
      status: sanitizeDisplayText(s.status || "idle", 32),
      derivedState: sanitizeDisplayText(s.derivedState || s.status || "idle", 32),
      bucket,
      provider: sanitizeDisplayText(s.provider || "-", 32),
      model: sanitizeDisplayText(s.model || "-", 48),
      stepCount: typeof s.stepCount === "number" ? s.stepCount : 0,
      turnCount: typeof s.turnCount === "number" ? s.turnCount : 0,
      branchName: s.branchName ? sanitizeDisplayText(s.branchName, 48) : null,
      elapsedMs,
      updatedAt: s.updatedAt ?? s.createdAt ?? now,
    });
  }

  const bucketRank = (b: ClusterStatusSessionSummary["bucket"]): number =>
    b === "needs_you" ? 0 : b === "running" ? 1 : 2;
  activeSessions.sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket) || b.updatedAt - a.updatedAt);

  const rawInbox = bootstrap.inbox ?? {};
  const pendingApprovals = Array.isArray(rawInbox.pendingApprovals)
    ? rawInbox.pendingApprovals
    : [];
  const pendingDecisions = Array.isArray(rawInbox.pendingDecisions)
    ? rawInbox.pendingDecisions
    : [];
  const failedJobs = Array.isArray(rawInbox.failedJobs) ? rawInbox.failedJobs : [];
  const pendingTakeovers = Array.isArray(rawInbox.pendingTakeovers)
    ? rawInbox.pendingTakeovers
    : [];
  const pendingTerminalAttention = Array.isArray(rawInbox.pendingTerminalAttention)
    ? rawInbox.pendingTerminalAttention
    : [];
  const pendingDrafts = Array.isArray(rawInbox.pendingDrafts) ? rawInbox.pendingDrafts : [];
  const offlineNodes = Array.isArray(rawInbox.offlineNodes) ? rawInbox.offlineNodes : [];

  const hardApprovals: RawApprovalPayload[] = [];
  const softApprovals: RawApprovalPayload[] = [];
  for (const appr of pendingApprovals) {
    if (classifyApprovalTier(appr) === "hard_l2") hardApprovals.push(appr);
    else softApprovals.push(appr);
  }

  const urgentItems: ClusterStatusUrgentItem[] = [];
  const pushUrgent = (item: ClusterStatusUrgentItem) => {
    if (urgentItems.length < 8) urgentItems.push(item);
  };

  for (const a of hardApprovals) {
    const label = sanitizeDisplayText(
      a.summary || a.commandPreview || a.toolName || a.approvalId,
      100,
    );
    pushUrgent({
      kind: "hard_l2_approval",
      id: sanitizeDisplayText(a.approvalId, 64),
      summary: `${sanitizeDisplayText(a.toolName || "tool", 32)}: ${label}`,
      ...(a.sessionId ? { sessionId: sanitizeDisplayText(a.sessionId, 64) } : {}),
      ...(a.nodeId ? { nodeId: sanitizeDisplayText(a.nodeId, 64) } : {}),
      createdAt: a.createdAt ?? now,
    });
  }
  for (const a of softApprovals) {
    const label = sanitizeDisplayText(
      a.summary || a.commandPreview || a.toolName || a.approvalId,
      100,
    );
    pushUrgent({
      kind: "soft_l2_approval",
      id: sanitizeDisplayText(a.approvalId, 64),
      summary: `${sanitizeDisplayText(a.toolName || "tool", 32)}: ${label}`,
      ...(a.sessionId ? { sessionId: sanitizeDisplayText(a.sessionId, 64) } : {}),
      ...(a.nodeId ? { nodeId: sanitizeDisplayText(a.nodeId, 64) } : {}),
      createdAt: a.createdAt ?? now,
    });
  }
  for (const d of pendingDecisions) {
    const label = sanitizeDisplayText(d.title || d.question || d.id, 100);
    pushUrgent({
      kind: "decision",
      id: sanitizeDisplayText(d.id, 64),
      summary: d.botName ? `[${sanitizeDisplayText(d.botName, 24)}] ${label}` : label,
      ...(d.sessionId ? { sessionId: sanitizeDisplayText(d.sessionId, 64) } : {}),
      createdAt: d.createdAt ?? now,
    });
  }
  for (const t of pendingTakeovers) {
    const label = sanitizeDisplayText(t.reason || `${t.profileId ?? "browser"} takeover`, 100);
    pushUrgent({
      kind: "browser_takeover",
      id: sanitizeDisplayText(t.id, 64),
      summary: `${sanitizeDisplayText(t.profileId || "browser", 24)}: ${label}`,
      ...(t.sessionId ? { sessionId: sanitizeDisplayText(t.sessionId, 64) } : {}),
      ...(t.nodeId ? { nodeId: sanitizeDisplayText(t.nodeId, 64) } : {}),
      createdAt: t.createdAt ?? now,
    });
  }
  for (const ta of pendingTerminalAttention) {
    const termLabel = sanitizeDisplayText(ta.terminalName || ta.terminalAddress || "pty", 32);
    const detail = sanitizeDisplayText(ta.snippet || ta.state || "attention required", 80);
    pushUrgent({
      kind: "terminal_attention",
      id: sanitizeDisplayText(ta.id, 64),
      summary: `${termLabel} (${sanitizeDisplayText(ta.state || "open", 20)}): ${detail}`,
      ...(ta.nodeId ? { nodeId: sanitizeDisplayText(ta.nodeId, 64) } : {}),
      createdAt: ta.lastSeenAt ?? ta.firstSeenAt ?? now,
    });
  }
  for (const j of failedJobs) {
    const errLabel = sanitizeDisplayText(j.errorText || j.sessionTitle || j.jobId, 100);
    pushUrgent({
      kind: "failed_job",
      id: sanitizeDisplayText(j.jobId, 64),
      summary: errLabel,
      ...(j.sessionId ? { sessionId: sanitizeDisplayText(j.sessionId, 64) } : {}),
      ...(j.nodeId ? { nodeId: sanitizeDisplayText(j.nodeId, 64) } : {}),
      createdAt: j.finishedAt ?? j.createdAt ?? now,
    });
  }
  for (const n of offlineNodes) {
    pushUrgent({
      kind: "offline_node",
      id: sanitizeDisplayText(n.id, 64),
      summary: `Node offline: ${sanitizeDisplayText(n.name || n.id, 48)}`,
      nodeId: sanitizeDisplayText(n.id, 64),
      createdAt: n.lastHeartbeat ?? now,
    });
  }

  const computedTotalInbox =
    pendingApprovals.length +
    pendingDecisions.length +
    pendingDrafts.length +
    pendingTakeovers.length +
    pendingTerminalAttention.length +
    offlineNodes.length +
    failedJobs.length;
  const totalInboxCount =
    typeof rawInbox.totalCount === "number" ? rawInbox.totalCount : computedTotalInbox;

  const nodesOnline =
    typeof health.nodes?.online === "number"
      ? health.nodes.online
      : nodes.filter((n) => n.status === "online").length;
  const nodesTotal = typeof health.nodes?.total === "number" ? health.nodes.total : nodes.length;

  return {
    ok: true,
    fetchedAt: now,
    hub: {
      url: sanitizeDisplayText(params.hubUrl, 160),
      profile: sanitizeDisplayText(health.profile || "default", 48),
      version: sanitizeDisplayText(health.version || "unknown", 32),
      networkBoundary: sanitizeDisplayText(bootstrap.networkBoundary || "local_only", 32),
      pid: typeof health.pid === "number" ? health.pid : null,
      uptimeMs: typeof health.uptimeMs === "number" ? Math.max(0, health.uptimeMs) : 0,
      nodesOnline,
      nodesTotal,
      activeSessionsCount: activeSessions.length,
      needsYouCount: totalInboxCount,
    },
    nodes,
    botsCount: rawBots.length,
    sessions: {
      total: nonArchivedSessions.length,
      activeCount: activeSessions.length,
      runningCount,
      needsYouCount: needsYouSessionCount,
      waitingCount,
      items: activeSessions,
    },
    inbox: {
      totalCount: totalInboxCount,
      hardL2ApprovalsCount: hardApprovals.length,
      softL2ApprovalsCount: softApprovals.length,
      approvalsCount: pendingApprovals.length,
      decisionsCount: pendingDecisions.length,
      failedJobsCount: failedJobs.length,
      browserTakeoversCount: pendingTakeovers.length,
      terminalAttentionCount: pendingTerminalAttention.length,
      draftsCount: pendingDrafts.length,
      offlineNodesCount: offlineNodes.length,
      urgentItems,
    },
  };
}

export function buildClusterStatusError(hubUrl: string, err: unknown, now = Date.now()): ClusterStatusErrorResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = sanitizeDisplayText(rawMessage, 240);
  const safeHubUrl = sanitizeDisplayText(hubUrl, 160);
  const lower = rawMessage.toLowerCase();

  const isAuth =
    (err instanceof CliError && (err.status === 401 || err.status === 403 || err.code === "HUB_UNAUTHORIZED")) ||
    /^http\s+(401|403)\b/i.test(rawMessage.trim()) ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden");

  if (isAuth) {
    return {
      ok: false,
      fetchedAt: now,
      hub: { url: safeHubUrl, reachable: true },
      errorCode: "HUB_UNAUTHORIZED",
      error: safeMessage,
      diagnostics: [
        `Pass a valid Bearer token: nous status --hub ${safeHubUrl} --token <token>`,
        "Or export NOUS_API_TOKEN / NOUS_PROFILE=<work|home> to load credentials.env automatically.",
      ],
    };
  }

  const isHttpError =
    (err instanceof CliError && typeof err.status === "number") ||
    /^http\s+\d{3}\b/i.test(rawMessage.trim());
  if (isHttpError) {
    return {
      ok: false,
      fetchedAt: now,
      hub: { url: safeHubUrl, reachable: true },
      errorCode: "HUB_ERROR",
      error: safeMessage,
      diagnostics: [
        `Verify Hub health logs and version compatibility at ${safeHubUrl}.`,
        "Inspect local lifecycle state: nous lifecycle status --local",
      ],
    };
  }

  return {
    ok: false,
    fetchedAt: now,
    hub: { url: safeHubUrl, reachable: false },
    errorCode: "HUB_UNREACHABLE",
    error: safeMessage || "Failed to connect to Nous Hub",
    diagnostics: [
      `Hub at ${safeHubUrl} did not respond.`,
      "Start the Hub locally: nous all-in-one --profile home (or nous hub start --profile work)",
      "Check a different endpoint: nous status --hub http://127.0.0.1:8787",
      "Check local diagnostics: nous doctor  |  nous lifecycle status --local",
    ],
  };
}

export async function fetchClusterStatus(params: {
  hubUrl: string;
  hubApi: CliContext["hubApi"];
  timeoutMs?: number;
}): Promise<ClusterStatusResult> {
  const timeoutMs = params.timeoutMs ?? 8_000;
  try {
    const [healthRaw, bootstrapRaw] = await Promise.all([
      params.hubApi("/api/v1/health", { signal: AbortSignal.timeout(timeoutMs) }, { timeoutMs }),
      params.hubApi("/api/v1/bootstrap", { signal: AbortSignal.timeout(timeoutMs) }, { timeoutMs }),
    ]);
    return buildClusterStatusSummary({
      hubUrl: params.hubUrl,
      health: (healthRaw ?? {}) as RawHealthPayload,
      bootstrap: (bootstrapRaw ?? {}) as RawBootstrapPayload,
    });
  } catch (err) {
    return buildClusterStatusError(params.hubUrl, err);
  }
}

interface AnsiStyler {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  magenta: (s: string) => string;
  gray: (s: string) => string;
}

function createAnsiStyler(enabled: boolean): AnsiStyler {
  if (!enabled) {
    const id = (s: string) => s;
    return {
      bold: id,
      dim: id,
      cyan: id,
      green: id,
      yellow: id,
      red: id,
      magenta: id,
      gray: id,
    };
  }
  const wrap = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    cyan: wrap("36"),
    green: wrap("32"),
    yellow: wrap("33"),
    red: wrap("31"),
    magenta: wrap("35"),
    gray: wrap("90"),
  };
}

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatMemoryMb(mb: number | null): string {
  if (mb === null || !Number.isFinite(mb)) return "-";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function visibleLength(str: string): number {
  return str.replace(ANSI_ESCAPE_RE, "").length;
}

function padRightVisible(str: string, width: number): string {
  const len = visibleLength(str);
  return len >= width ? str : `${str}${" ".repeat(width - len)}`;
}

function renderTable(headers: string[], rows: string[][], style: AnsiStyler): string[] {
  const widths = headers.map((h, idx) => {
    let max = visibleLength(h);
    for (const row of rows) {
      const cell = row[idx] ?? "";
      const len = visibleLength(cell);
      if (len > max) max = len;
    }
    return max;
  });
  const headerLine = headers
    .map((h, idx) => style.dim(padRightVisible(h, widths[idx]!)))
    .join("  ");
  const sepLine = style.gray(widths.map((w) => "─".repeat(w)).join("──"));
  const bodyLines = rows.map((row) =>
    row.map((cell, idx) => padRightVisible(cell, widths[idx]!)).join("  "),
  );
  return [headerLine, sepLine, ...bodyLines];
}

function formatUrgentBadge(kind: UrgentInboxKind, style: AnsiStyler): string {
  switch (kind) {
    case "hard_l2_approval":
      return style.red("[HARD L2]");
    case "soft_l2_approval":
      return style.yellow("[SOFT L2]");
    case "decision":
      return style.magenta("[DECISION]");
    case "browser_takeover":
      return style.yellow("[BROWSER]");
    case "terminal_attention":
      return style.cyan("[TERMINAL]");
    case "failed_job":
      return style.red("[FAILED JOB]");
    case "offline_node":
      return style.red("[OFFLINE NODE]");
  }
}

export function renderClusterStatusDashboard(
  result: ClusterStatusResult,
  opts?: { color?: boolean; watchIntervalSec?: number | null },
): string {
  const style = createAnsiStyler(Boolean(opts?.color));
  const lines: string[] = [];

  if (!result.ok) {
    const statusLabel =
      result.errorCode === "HUB_UNAUTHORIZED"
        ? style.yellow("● UNAUTHORIZED")
        : style.red("○ OFFLINE / UNREACHABLE");
    lines.push(`${style.bold("NOUS CLUSTER STATUS")}  ${statusLabel}`);
    lines.push(`${style.dim("Hub:")} ${result.hub.url}`);
    lines.push(`${style.red("Error:")} ${result.error}`);
    lines.push("");
    lines.push(style.bold("Diagnostics"));
    for (const tip of result.diagnostics) {
      lines.push(`  • ${tip}`);
    }
    if (opts?.watchIntervalSec) {
      lines.push("");
      lines.push(
        style.dim(
          `Watching every ${opts.watchIntervalSec}s · Updated ${new Date(result.fetchedAt).toISOString()} · Press Ctrl+C to exit`,
        ),
      );
    }
    return lines.join("\n");
  }

  const { hub, nodes, botsCount, sessions, inbox } = result;
  const nodesBadge =
    hub.nodesOnline > 0
      ? style.green(`${hub.nodesOnline}/${hub.nodesTotal} online`)
      : hub.nodesTotal === 0
        ? style.dim("0/0 online")
        : style.red(`0/${hub.nodesTotal} online`);
  const needsBadge =
    hub.needsYouCount > 0
      ? style.yellow(`${hub.needsYouCount} Needs You`)
      : style.green("0 Needs You");

  // 1. Hub Header
  lines.push(
    `${style.bold(style.cyan("NOUS CLUSTER STATUS"))}  ${style.green("● ONLINE")}  ${style.dim(`v${hub.version}`)}`,
  );
  lines.push(
    `  ${style.dim("Profile:")} ${style.bold(hub.profile)}  ` +
      `${style.dim("Boundary:")} ${hub.networkBoundary}  ` +
      `${style.dim("Uptime:")} ${formatDurationShort(hub.uptimeMs)}  ` +
      `${style.dim("Bots:")} ${botsCount}`,
  );
  lines.push(
    `  ${style.dim("Nodes:")} ${nodesBadge}  ` +
      `${style.dim("Active Sessions:")} ${style.bold(String(hub.activeSessionsCount))}  ` +
      `${style.dim("Attention:")} ${needsBadge}`,
  );
  lines.push(`  ${style.dim("Hub URL:")} ${hub.url}`);

  // 2. Execution Nodes Table
  lines.push("");
  lines.push(`${style.bold("Execution Nodes")} ${style.dim(`(${hub.nodesOnline}/${hub.nodesTotal} online)`)}`);
  if (nodes.length === 0) {
    lines.push(`  ${style.dim("No execution nodes registered.")}`);
  } else {
    const nodeRows = nodes.map((n) => {
      const dot =
        n.status === "online"
          ? style.green("● online")
          : n.status === "draining"
            ? style.yellow("◐ draining")
            : style.red("○ offline");
      const cpu = n.cpuLoadPct !== null ? `${n.cpuLoadPct.toFixed(1)}%` : "-";
      const ram = formatMemoryMb(n.memoryUsedMb);
      const badges: string[] = [];
      if (n.desktopCua) badges.push(style.cyan("[Desktop CUA]"));
      if (n.browserCua) badges.push(style.magenta("[Browser CUA]"));
      const capStr = badges.length > 0 ? badges.join(" ") : style.dim("-");
      const ver = n.agentVersion ?? "-";
      return [dot, n.name, n.id, `${n.platform}/${n.arch}`, cpu, ram, capStr, ver];
    });
    const tableLines = renderTable(
      ["STATUS", "NAME", "ID", "PLATFORM/ARCH", "CPU", "RAM", "CAPABILITIES", "AGENT"],
      nodeRows,
      style,
    );
    for (const l of tableLines) lines.push(`  ${l}`);
  }

  // 3. Active & Needs-You Sessions
  lines.push("");
  lines.push(
    `${style.bold("Active & Needs-You Sessions")} ` +
      style.dim(
        `(${sessions.runningCount} running · ${sessions.needsYouCount} needs you · ${sessions.waitingCount} waiting · ${sessions.total} total)`,
      ),
  );
  if (sessions.items.length === 0) {
    lines.push(`  ${style.dim("No running, waiting, or needs-you sessions.")}`);
  } else {
    const visibleSessions = sessions.items.slice(0, 15);
    const sessionRows = visibleSessions.map((s) => {
      const badge =
        s.bucket === "needs_you"
          ? style.yellow("NEEDS YOU")
          : s.bucket === "running"
            ? style.green("RUNNING")
            : style.cyan("WAITING");
      const title = s.title ?? s.id;
      const steps = String(s.stepCount);
      const branch = s.branchName ?? "-";
      const elapsed = formatDurationShort(s.elapsedMs);
      return [badge, title, s.botName, s.model, steps, branch, elapsed];
    });
    const tableLines = renderTable(
      ["STATE", "SESSION", "BOT", "MODEL", "STEPS", "BRANCH", "ELAPSED"],
      sessionRows,
      style,
    );
    for (const l of tableLines) lines.push(`  ${l}`);
    if (sessions.items.length > visibleSessions.length) {
      lines.push(`  ${style.dim(`+${sessions.items.length - visibleSessions.length} more active sessions`)}`);
    }
  }

  // 4. Needs You Attention Summary
  lines.push("");
  lines.push(`${style.bold("Needs You Attention")} ${style.dim(`(${inbox.totalCount} total)`)}`);
  const countParts = [
    `Hard L2: ${inbox.hardL2ApprovalsCount > 0 ? style.red(String(inbox.hardL2ApprovalsCount)) : "0"}`,
    `Soft L2: ${inbox.softL2ApprovalsCount > 0 ? style.yellow(String(inbox.softL2ApprovalsCount)) : "0"}`,
    `Decisions: ${inbox.decisionsCount > 0 ? style.magenta(String(inbox.decisionsCount)) : "0"}`,
    `Failed Jobs: ${inbox.failedJobsCount > 0 ? style.red(String(inbox.failedJobsCount)) : "0"}`,
    `Browser Takeovers: ${inbox.browserTakeoversCount > 0 ? style.yellow(String(inbox.browserTakeoversCount)) : "0"}`,
    `Terminal Attention: ${inbox.terminalAttentionCount > 0 ? style.cyan(String(inbox.terminalAttentionCount)) : "0"}`,
  ];
  if (inbox.draftsCount > 0) countParts.push(`Drafts: ${inbox.draftsCount}`);
  if (inbox.offlineNodesCount > 0) {
    countParts.push(`Offline Nodes: ${style.red(String(inbox.offlineNodesCount))}`);
  }
  lines.push(`  ${countParts.join("  |  ")}`);

  if (inbox.totalCount === 0) {
    lines.push(`  ${style.green("✓ All clear — nothing needs your attention.")}`);
  } else if (inbox.urgentItems.length > 0) {
    for (const item of inbox.urgentItems) {
      const ref = item.sessionId
        ? style.dim(` (${item.sessionId})`)
        : item.nodeId
          ? style.dim(` (${item.nodeId})`)
          : "";
      lines.push(`  ${formatUrgentBadge(item.kind, style)} ${item.summary}${ref}`);
    }
  }

  if (opts?.watchIntervalSec) {
    lines.push("");
    lines.push(
      style.dim(
        `Watching every ${opts.watchIntervalSec}s · Updated ${new Date(result.fetchedAt).toISOString()} · Press Ctrl+C to exit`,
      ),
    );
  }

  return lines.join("\n");
}

export async function runStatusWatchLoop(params: {
  intervalSec: number;
  pollOnce: () => Promise<ClusterStatusResult>;
  render: (res: ClusterStatusResult, tick: number) => void;
  signal?: AbortSignal;
}): Promise<void> {
  let tick = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveDone: (() => void) | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resolveDone?.();
  };

  if (params.signal) {
    if (params.signal.aborted) return;
    params.signal.addEventListener("abort", stop, { once: true });
  }

  const onSignal = () => {
    process.exitCode = 0;
    stop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await new Promise<void>((resolve) => {
      resolveDone = resolve;
      const runTick = async () => {
        if (stopped) {
          resolve();
          return;
        }
        const res = await params.pollOnce();
        if (stopped) {
          resolve();
          return;
        }
        params.render(res, tick++);
        if (stopped) {
          resolve();
          return;
        }
        timer = setTimeout(() => {
          void runTick();
        }, params.intervalSec * 1000);
      };
      void runTick();
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (params.signal) {
      params.signal.removeEventListener("abort", stop);
    }
    if (timer) clearTimeout(timer);
  }
}

export function registerStatusCommand(ctx: CliContext): void {
  const { program, hubApi, resolveHubUrl, resolveTimeoutMs } = ctx;

  program
    .command("status")
    .description("Live cluster dashboard showing Hub health, execution nodes, active sessions, and Needs You attention")
    .option("--watch [seconds]", "Refresh dashboard continuously (default: 3s, min: 1s)")
    .option("--no-color", "Disable ANSI colors and styling")
    .action(async (opts: { watch?: string | boolean; color?: boolean }) => {
      const asJson = ctx.json();
      const hubUrl = resolveHubUrl();
      const timeoutMs =
        program.getOptionValueSource("timeoutMs") === "cli" ? resolveTimeoutMs() : 8_000;
      const watchIntervalSec = parseWatchIntervalSeconds(opts.watch);
      const isTTY = Boolean(process.stdout.isTTY);
      const useColor = shouldUseAnsiColor({
        noColorFlag: opts.color === false,
        isTTY,
      });

      const emit = (result: ClusterStatusResult, clearScreen: boolean, ndjson: boolean) => {
        if (asJson) {
          if (ndjson) {
            console.log(JSON.stringify(result));
          } else {
            printOut(result, true);
          }
          return;
        }
        const rendered = renderClusterStatusDashboard(result, {
          color: useColor,
          watchIntervalSec,
        });
        if (clearScreen && isTTY) {
          process.stdout.write("\x1b[2J\x1b[H");
        }
        if (!result.ok && !watchIntervalSec) {
          console.error(rendered);
        } else {
          console.log(rendered);
        }
      };

      if (watchIntervalSec !== null) {
        await runStatusWatchLoop({
          intervalSec: watchIntervalSec,
          pollOnce: () => fetchClusterStatus({ hubUrl, hubApi, timeoutMs }),
          render: (result) => {
            process.exitCode = result.ok ? 0 : 1;
            emit(result, !asJson, true);
          },
        });
        return;
      }

      const result = await fetchClusterStatus({ hubUrl, hubApi, timeoutMs });
      emit(result, false, false);
      if (!result.ok) {
        process.exitCode = 1;
      }
    });
}
