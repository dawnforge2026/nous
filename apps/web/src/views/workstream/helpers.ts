import {
  classifyWorktreeHealth,
  utf8ByteLength,
  type BotSummary,
  type ProjectSummary,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../../lib/api.js";

export type WorkstreamSubTab = "brief" | "sessions" | "worktrees" | "archive";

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

export function sessionStatusMeta(status: string): { dotClass: string; label?: string; badgeClass?: string } {
  if (status === "running" || status === "checkpointing") {
    return { dotClass: "running", label: "执行中", badgeClass: "ui-badge-accent" };
  }
  if (status === "awaiting_approval") {
    return { dotClass: "warn", label: "待审批", badgeClass: "ui-badge-warn" };
  }
  if (status === "failed" || status === "error") {
    return { dotClass: "danger", label: "失败", badgeClass: "ui-badge-danger" };
  }
  if (status === "cancelled") {
    return { dotClass: "offline", label: "已中止" };
  }
  return { dotClass: "offline" };
}

export function byteMeterColor(used: number, max: number): string {
  if (used > max) return "var(--status-danger)";
  if (used >= max * 0.85) return "var(--status-warn)";
  return "var(--accent-primary)";
}
