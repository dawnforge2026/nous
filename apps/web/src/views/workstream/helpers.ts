import {
  classifyWorktreeHealth,
  utf8ByteLength,
  type BotSummary,
  type PendingApprovalRecord,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamPhase,
  type WorkstreamRecord,
  type WorkstreamSummary,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../../lib/api.js";
import {
  foldRolloverChains,
  getSessionStatusMeta,
  type FoldedSessionChain,
  type SessionStatusMeta,
} from "../../lib/rollover-chains.js";
import {
  summarizeSessionPlan,
  type SessionPlanSummary,
} from "../../components/SessionPlanBar.js";

export type WorkstreamSubTab = "brief" | "sessions" | "recipes" | "trace" | "worktrees" | "archive";
export type WorkstreamListFilterStatus = "active" | "archived" | "all";

export const OPEN_WORKSTREAMS_RECIPES_EVENT = "nous:open-workstreams-recipes";
let pendingOpenWorkstreamsRecipes = false;

export function dispatchOpenWorkstreamsRecipes(): void {
  pendingOpenWorkstreamsRecipes = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAMS_RECIPES_EVENT));
  }
}

export function consumePendingOpenWorkstreamsRecipes(): boolean {
  const wasPending = pendingOpenWorkstreamsRecipes;
  pendingOpenWorkstreamsRecipes = false;
  return wasPending;
}

/**
 * Returns true when a workstream is an automated Recipe run tracking container
 * (`auto-recipe` tag or legacy `Recipe:` title + `recipe` tag) that should stay
 * isolated from active business workstreams by default.
 */
export function isAutomatedRecipeWorkstream(
  ws: Pick<WorkstreamSummary, "title" | "tags">,
): boolean {
  const tags = Array.isArray(ws.tags) ? ws.tags : [];
  if (tags.includes("auto-recipe")) return true;
  const trimmedTitle = (ws.title ?? "").trim();
  if (trimmedTitle.startsWith("Recipe:") && tags.includes("recipe")) {
    return true;
  }
  return false;
}

/**
 * Strips leading Markdown heading lines (`# Title`, `## Subtitle`) from brief preview excerpts
 * when they duplicate the card title (or are an H1 title heading followed by body text),
 * so Workstream card subtitles display meaningful summary content rather than repeating the title.
 */
export function stripLeadingDuplicateHeading(md: string, title: string): string {
  if (!md) return "";
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const norm = (s: string) =>
    s
      .replace(/^#+\s*/, "")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const normTitle = norm(title);

  let idx = 0;
  while (idx < lines.length && lines[idx]!.trim() === "") {
    idx += 1;
  }
  while (idx < lines.length) {
    const trimmed = lines[idx]!.trim();
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (!headingMatch) break;
    const level = headingMatch[1]!.length;
    const headingNorm = norm(headingMatch[2]!);
    const hasFollowingBody = lines.slice(idx + 1).some((l) => l.trim().length > 0);
    const isDuplicate =
      normTitle.length > 0 &&
      (headingNorm === normTitle ||
        headingNorm.includes(normTitle) ||
        normTitle.includes(headingNorm));
    if (hasFollowingBody && (isDuplicate || level === 1)) {
      idx += 1;
      while (idx < lines.length && lines[idx]!.trim() === "") {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return lines.slice(idx).join("\n");
}

export const WORKSTREAM_PHASE_ORDER: readonly WorkstreamPhase[] = [
  "planning",
  "in_progress",
  "verifying",
  "ready_to_archive",
];

export interface LiveProjectWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

export interface WorkstreamReuseWorktreeIntent {
  nonce: number;
  worktree: WorktreeRecord;
  projectId: string;
  botId: string;
}

export interface BriefDraftFields {
  title: string;
  coordinatorBotId: string;
  tagsText: string;
  briefMd: string;
}

export function briefFieldsFromWorkstream(
  ws: Pick<WorkstreamRecord, "title" | "coordinatorBotId" | "tags" | "briefMd">,
): BriefDraftFields {
  return {
    title: ws.title,
    coordinatorBotId: ws.coordinatorBotId ?? "",
    tagsText: (ws.tags ?? []).join(", "),
    briefMd: ws.briefMd ?? "",
  };
}

export function isBriefDraftDirty(baseline: BriefDraftFields, draft: BriefDraftFields): boolean {
  return (
    draft.title !== baseline.title ||
    draft.coordinatorBotId !== baseline.coordinatorBotId ||
    draft.tagsText !== baseline.tagsText ||
    draft.briefMd !== baseline.briefMd
  );
}

/**
 * Decides whether an incoming server workstream snapshot should replace the
 * local Brief editor fields or preserve the user's in-progress unsaved draft.
 */
export function resolveBriefSyncAction(params: {
  prevWorkstreamId: string | null;
  nextWorkstreamId: string;
  briefDirty: boolean;
  preserveBriefDraft: boolean;
}): "replace" | "preserve" {
  if (params.prevWorkstreamId !== params.nextWorkstreamId) {
    return "replace";
  }
  if (!params.preserveBriefDraft) {
    return "replace";
  }
  return params.briefDirty ? "preserve" : "replace";
}

/**
 * Guards auto-loading archive preview on tab entry so a failed request
 * (`previewError !== null`) never re-triggers an infinite fetch loop.
 */
export function shouldAutoLoadArchivePreview(params: {
  subTab: WorkstreamSubTab;
  isArchived: boolean;
  hasArchivePreview: boolean;
  loadingPreview: boolean;
  previewError: string | null;
  worktreeCount: number;
}): boolean {
  if (params.hasArchivePreview || params.loadingPreview || params.previewError) {
    return false;
  }
  if (params.subTab === "archive" && !params.isArchived) {
    return true;
  }
  if (params.subTab === "worktrees" && params.worktreeCount > 0) {
    return true;
  }
  return false;
}

/**
 * Selects the most appropriate Bot for "复用开聊" (reusing an existing worktree):
 * 1. Project's `defaultBotId` if that Bot lives on `worktree.nodeId`.
 * 2. Any Bot whose `defaultNodeId === worktree.nodeId` (preferring one bound to the
 *    matched project, then the workstream coordinator, then the currently selected Bot).
 * 3. Fallback when no Bot targets `worktree.nodeId`: project's `defaultBotId`,
 *    current Bot, coordinator Bot, or the first available Bot.
 */
export function selectBotForWorktreeReuse(params: {
  worktree: Pick<WorktreeRecord, "nodeId" | "projectId" | "repoPath">;
  matchedProject: Pick<ProjectSummary, "id" | "nodeId" | "defaultBotId"> | null;
  bots: ReadonlyArray<Pick<BotSummary, "id" | "defaultNodeId" | "defaultProjectId">>;
  coordinatorBotId?: string | null;
  currentBotId?: string;
}): string {
  const { worktree, matchedProject, bots, coordinatorBotId, currentBotId } = params;
  if (bots.length === 0) return "";

  const botById = new Map(bots.map((b) => [b.id, b]));

  // 1. Prefer project's defaultBotId if it runs on the worktree's node
  if (matchedProject?.defaultBotId) {
    const projectDefaultBot = botById.get(matchedProject.defaultBotId);
    if (projectDefaultBot && projectDefaultBot.defaultNodeId === worktree.nodeId) {
      return projectDefaultBot.id;
    }
  }

  // 2. Else pick a Bot whose defaultNodeId matches worktree.nodeId
  const nodeBots = bots.filter((b) => b.defaultNodeId === worktree.nodeId);
  if (nodeBots.length > 0) {
    if (matchedProject) {
      const boundToProject = nodeBots.find((b) => b.defaultProjectId === matchedProject.id);
      if (boundToProject) return boundToProject.id;
    }
    if (coordinatorBotId) {
      const coordOnNode = nodeBots.find((b) => b.id === coordinatorBotId);
      if (coordOnNode) return coordOnNode.id;
    }
    if (currentBotId) {
      const currentOnNode = nodeBots.find((b) => b.id === currentBotId);
      if (currentOnNode) return currentOnNode.id;
    }
    return nodeBots[0]!.id;
  }

  // 3. Fallback when no Bot is configured on worktree.nodeId
  if (matchedProject?.defaultBotId && botById.has(matchedProject.defaultBotId)) {
    return matchedProject.defaultBotId;
  }
  if (currentBotId && botById.has(currentBotId)) {
    return currentBotId;
  }
  if (coordinatorBotId && botById.has(coordinatorBotId)) {
    return coordinatorBotId;
  }
  return bots[0]!.id;
}

export interface ReconcileWorktreeSelectionResult {
  selectedRemoveIds: Set<string>;
  confirmedForceIds: Set<string>;
  deselectedIds: string[];
}

/**
 * Reconciles archive worktree cleanup selections after refreshing live Git health:
 * - Drops worktrees no longer present or no longer removable (e.g. offline/cleaned).
 * - Auto-deselects any worktree whose refreshed health is no longer `safeToRemove`
 *   (or requires force) UNLESS the user already explicitly force-confirmed it.
 * - Clears obsolete force-confirm flags if a previously risky worktree is now clean.
 */
export function reconcileSelectedRemoveIds(
  prevSelected: ReadonlySet<string>,
  prevConfirmedForce: ReadonlySet<string>,
  refreshedWorktrees: ReadonlyArray<WorkstreamWorktreeHealth>,
): ReconcileWorktreeSelectionResult {
  const byId = new Map(refreshedWorktrees.map((item) => [item.worktree.id, item]));
  const selectedRemoveIds = new Set<string>();
  const confirmedForceIds = new Set<string>();
  const deselectedIds: string[] = [];

  for (const id of prevSelected) {
    const item = byId.get(id);
    if (!item) {
      deselectedIds.push(id);
      continue;
    }
    const health = classifyWorktreeHealth(item);
    if (!health.canRemove) {
      deselectedIds.push(id);
      continue;
    }
    const isSafe = item.safeToRemove && !health.requiresForce;
    if (isSafe) {
      selectedRemoveIds.add(id);
    } else if (prevConfirmedForce.has(id)) {
      selectedRemoveIds.add(id);
      confirmedForceIds.add(id);
    } else {
      deselectedIds.push(id);
    }
  }

  return { selectedRemoveIds, confirmedForceIds, deselectedIds };
}

/**
 * Updates `detail.docs` locally after saving/creating an on-demand document so the
 * left Brief draft is never clobbered by a full detail reload.
 */
export function upsertWorkstreamDocSummary(
  docs: ReadonlyArray<WorkstreamDocSummary>,
  doc: WorkstreamDoc,
): WorkstreamDocSummary[] {
  const summary: WorkstreamDocSummary = {
    id: doc.id,
    workstreamId: doc.workstreamId,
    slug: doc.slug,
    title: doc.title,
    authorBotId: doc.authorBotId ?? null,
    byteSize: typeof doc.byteSize === "number" ? doc.byteSize : utf8ByteLength(doc.contentMd),
    updatedAt: doc.updatedAt,
  };
  const filtered = docs.filter((d) => d.slug !== doc.slug && d.id !== doc.id);
  return [summary, ...filtered].sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));
}

export function removeWorkstreamDocSummary(
  docs: ReadonlyArray<WorkstreamDocSummary>,
  slug: string,
): WorkstreamDocSummary[] {
  return docs.filter((d) => d.slug !== slug);
}

/**
 * Strictly aligned with `@nous/protocol` `SessionStatusSchema` via `getSessionStatusMeta`:
 * `closed` is ALWAYS neutral gray (`dotClass: "offline"`, NEVER green!),
 * and `interrupted_unknown` is danger (`dotClass: "danger"`).
 */
export function sessionStatusMeta(status: string): SessionStatusMeta {
  return getSessionStatusMeta(status);
}

export function byteMeterColor(used: number, max: number): string {
  if (used > max) return "var(--status-danger)";
  if (used >= max * 0.85) return "var(--status-warn)";
  return "var(--accent-primary)";
}

export function workstreamPhaseBadgeClass(phase?: WorkstreamPhase | null): string {
  if (phase === "ready_to_archive") return "ui-badge-ok";
  if (phase === "verifying") return "ui-badge-warn";
  if (phase === "in_progress") return "ui-badge-accent";
  return "";
}

/**
 * Groups pending L2 approvals by `sessionId` for O(1) lookup across workstreams and folded chains.
 */
export function buildPendingApprovalsBySession(
  pendingApprovals?: ReadonlyArray<PendingApprovalRecord>,
): Map<string, PendingApprovalRecord[]> {
  const map = new Map<string, PendingApprovalRecord[]>();
  if (!pendingApprovals || pendingApprovals.length === 0) return map;
  for (const item of pendingApprovals) {
    const bucket = map.get(item.sessionId);
    if (bucket) {
      bucket.push(item);
    } else {
      map.set(item.sessionId, [item]);
    }
  }
  return map;
}

/**
 * Returns all pending L2 approvals whose `sessionId` belongs to any session in `sessions`.
 */
export function collectWorkstreamPendingApprovals(
  sessions: ReadonlyArray<Pick<SessionSummary, "id">>,
  pendingApprovals?: ReadonlyArray<PendingApprovalRecord>,
): PendingApprovalRecord[] {
  if (!pendingApprovals || pendingApprovals.length === 0 || sessions.length === 0) {
    return [];
  }
  const sessionIds = new Set(sessions.map((s) => s.id));
  return pendingApprovals.filter((item) => sessionIds.has(item.sessionId));
}

export interface WorkstreamLogicalTask {
  chain: FoldedSessionChain<SessionSummary>;
  latest: SessionSummary;
  segmentCount: number;
  stageTag: string | null;
  branchName: string | null;
  totalTurns: number;
  totalTokens: number;
  pendingApprovals: PendingApprovalRecord[];
  planSummary: SessionPlanSummary | null;
  statusMeta: SessionStatusMeta;
}

/**
 * Folds workstream sessions along `rolledOverTo` chains into logical multi-end task entries,
 * aggregating segment count, total turns/tokens, micro Plan Bar summary, and pending L2 approvals
 * across every segment in each rollover chain.
 */
export function buildWorkstreamLogicalTasks(
  sessions: ReadonlyArray<SessionSummary>,
  pendingApprovals?: ReadonlyArray<PendingApprovalRecord>,
): WorkstreamLogicalTask[] {
  if (sessions.length === 0) return [];
  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const chains = foldRolloverChains(sorted);
  const approvalsBySession = buildPendingApprovalsBySession(pendingApprovals);

  return chains.map((chain) => {
    const latest = chain.latest;
    let stageTag: string | null = latest.stageTag?.trim() || null;
    let branchName: string | null = latest.branchName?.trim() || null;
    let totalTurns = 0;
    let totalTokens = 0;
    const chainApprovals: PendingApprovalRecord[] = [];

    for (const seg of chain.segments) {
      totalTurns += seg.turnCount;
      totalTokens += seg.totalInputTokens + seg.totalOutputTokens;
      const segApprovals = approvalsBySession.get(seg.id);
      if (segApprovals) {
        chainApprovals.push(...segApprovals);
      }
    }

    if (!stageTag) {
      for (let i = chain.segments.length - 1; i >= 0; i -= 1) {
        const candidate = chain.segments[i]?.stageTag?.trim();
        if (candidate) {
          stageTag = candidate;
          break;
        }
      }
    }
    if (!branchName) {
      for (let i = chain.segments.length - 1; i >= 0; i -= 1) {
        const candidate = chain.segments[i]?.branchName?.trim();
        if (candidate) {
          branchName = candidate;
          break;
        }
      }
    }

    return {
      chain,
      latest,
      segmentCount: chain.segmentCount,
      stageTag,
      branchName,
      totalTurns,
      totalTokens,
      pendingApprovals: chainApprovals,
      planSummary: summarizeSessionPlan(latest.latestPlan, latest.status),
      statusMeta: getSessionStatusMeta(latest.status),
    };
  });
}

export interface DocAuthorAttribution {
  label: string;
  isBot: boolean;
  botId: string | null;
}

export function resolveDocAuthorLabel(
  authorBotId: string | null | undefined,
  botById: ReadonlyMap<string, Pick<BotSummary, "id" | "name">>,
): DocAuthorAttribution {
  const cleanId = authorBotId?.trim();
  if (!cleanId) {
    return { label: "人工维护", isBot: false, botId: null };
  }
  const botName = botById.get(cleanId)?.name ?? cleanId;
  return { label: `由 ${botName} 维护`, isBot: true, botId: cleanId };
}

export function filterWorkstreamList(params: {
  workstreams: ReadonlyArray<WorkstreamSummary>;
  statusFilter: WorkstreamListFilterStatus;
  query: string;
  botById: ReadonlyMap<string, Pick<BotSummary, "id" | "name">>;
  includeAutomatedRecipes?: boolean;
}): WorkstreamSummary[] {
  const q = params.query.trim().toLowerCase();
  const includeAuto = Boolean(params.includeAutomatedRecipes);
  const filtered = params.workstreams.filter((ws) => {
    if (!includeAuto && isAutomatedRecipeWorkstream(ws)) return false;
    if (params.statusFilter === "active" && ws.status !== "active") return false;
    if (params.statusFilter === "archived" && ws.status !== "archived") return false;
    if (!q) return true;
    const coordName = ws.coordinatorBotId
      ? params.botById.get(ws.coordinatorBotId)?.name ?? ws.coordinatorBotId
      : "";
    const haystack = [
      ws.title,
      ws.id,
      ...(ws.tags ?? []),
      ws.briefMd ?? "",
      ws.closureSummary ?? "",
      coordName,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(q);
  });

  return filtered.sort((a, b) => {
    if (params.statusFilter === "all" && a.status !== b.status) {
      return a.status === "active" ? -1 : 1;
    }
    return b.updatedAt - a.updatedAt;
  });
}

export interface WorkstreamListCardMetrics {
  logicalSessionCount: number;
  activeLogicalCount: number;
  runningCount: number;
  pendingApprovalCount: number;
}

export function summarizeWorkstreamListMetrics(params: {
  workstream: WorkstreamSummary;
  sessions?: ReadonlyArray<SessionSummary>;
  pendingApprovals?: ReadonlyArray<PendingApprovalRecord>;
}): WorkstreamListCardMetrics {
  const wsSessions = (params.sessions ?? []).filter((s) => s.workstreamId === params.workstream.id);
  const pendingApprovalCount = collectWorkstreamPendingApprovals(wsSessions, params.pendingApprovals).length;

  if (wsSessions.length > 0) {
    const chains = foldRolloverChains(wsSessions);
    let activeLogicalCount = 0;
    let runningCount = 0;
    for (const chain of chains) {
      const st = chain.latest.status;
      if (!chain.latest.archived && st !== "closed") {
        activeLogicalCount += 1;
      }
      if (st === "running" || st === "checkpointing") {
        runningCount += 1;
      }
    }
    return {
      logicalSessionCount: chains.length,
      activeLogicalCount,
      runningCount,
      pendingApprovalCount,
    };
  }

  return {
    logicalSessionCount: params.workstream.totalSessionCount,
    activeLogicalCount: params.workstream.activeSessionCount,
    runningCount: 0,
    pendingApprovalCount,
  };
}

