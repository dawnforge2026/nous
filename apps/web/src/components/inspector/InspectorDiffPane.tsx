import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  Check,
  ChevronDown,
  FolderGit2,
  GitBranch,
  GitCompare,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  checkoutWorktreeBranchApi,
  discardWorktreeFilesApi,
  dispatchWorktreeGitChanged,
  hubFetch,
  type ProjectSummary,
  type SessionSummary,
  type SessionWorkspaceOrigin,
  type SessionWorkspaceSummary,
  type SessionWorkspacesResponse,
  type WorktreeCheckpointDiffResponse,
  type WorktreeCommitDiffResponse,
  type WorktreeCommitEntry,
  type WorktreeCommitLogResponse,
  type WorktreeDiffStats,
  type WorktreeLiveDiffResponse,
  type WorktreeStageAction,
  type WorktreeStatus,
} from "../../lib/api.js";
import { resolveCheckpointDiffRefs } from "../../lib/chat-stream.js";
import type { DiffReviewDispatchMode } from "../../lib/diff-review.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { isSessionTurnActive } from "../../lib/rollback-ux.js";
import {
  buildDiffBaseRefRepoBranchKey,
  getInspectorPaneState,
  normalizeDiffBaseRefWorkspaceKey,
  patchInspectorPaneState,
  readSavedDiffBaseRefOverrides,
  removeDiffBaseRefOverride,
  saveDiffBaseRefOverride,
} from "../../lib/ui-prefs.js";
import { DiffViewerPanel } from "../DiffViewerPanel.js";
import { Tooltip } from "../ui/Tooltip.js";
import {
  DiffCommitLogDrawer,
  formatRelativeCommitTime,
} from "./DiffCommitLogDrawer.js";
import {
  extractLocalBranchCandidates,
  InspectorGitShipBar,
} from "./InspectorGitShipBar.js";
import { getPathBasename, type CheckpointItem, type InspectorDiffMode } from "./helpers.js";

const CUSTOM_REF_SENTINEL = "__nous_custom_ref__";

export function workspaceSelectionKey(nodeId: string, worktreePath: string): string {
  return `${nodeId.trim()}::${worktreePath.trim()}`;
}

/**
 * Resolves the appropriate Stage / Unstage button action for a file shown in `InspectorDiffPane`.
 * - `"staged"` mode always offers `"unstage"`.
 * - `"working_tree"` mode offers `"unstage"` if the file is exclusively staged (no unstaged/untracked changes),
 *   and `"stage"` otherwise.
 * - All other modes (`vs_base`, `commits`, `checkpoint`) return `null`.
 */
export function resolveFileStageAction(
  diffMode: InspectorDiffMode,
  filePath: string,
  status: WorktreeStatus | null,
): WorktreeStageAction | null {
  if (diffMode === "staged") return "unstage";
  if (diffMode !== "working_tree") return null;
  const entry = status?.files.find((f) => f.path === filePath);
  if (entry && !entry.untracked && entry.unstagedStatus.trim() === "" && entry.stagedStatus.trim() !== "") {
    return "unstage";
  }
  return "stage";
}

export function formatWorkspaceOriginBadge(
  origin: SessionWorkspaceOrigin,
  isPrimary: boolean,
): { label: string; className: string } {
  if (origin === "child") {
    return { label: "子会话", className: "ui-badge ui-badge-accent" };
  }
  if (origin === "workstream") {
    return { label: "同事项", className: "ui-badge" };
  }
  if (isPrimary) {
    return { label: "主工作区", className: "ui-badge ui-badge-ok" };
  }
  return { label: "会话关联", className: "ui-badge" };
}

export function buildSyntheticWorkspaceSummary(params: {
  session: SessionSummary | null;
  nodeId: string;
  worktreePath: string;
  baseRef: string;
}): SessionWorkspaceSummary {
  const { session, nodeId, worktreePath, baseRef } = params;
  const now = Date.now();
  return {
    sessionId: session?.id ?? "standalone",
    sessionTitle: session?.title ?? null,
    botId: session?.botId ?? null,
    origin: "session",
    nodeId,
    repoPath: worktreePath,
    repoName: getPathBasename(worktreePath),
    worktreePath,
    projectId: session?.projectId ?? null,
    worktreeId: session?.worktreeId ?? null,
    branchName: session?.branchName ?? null,
    baseRef: baseRef || "HEAD",
    isPrimary: Boolean(session && session.worktreePath === worktreePath),
    source: "session_init",
    firstSeenAt: session?.createdAt ?? now,
    lastSeenAt: session?.updatedAt ?? now,
    currentBranch: session?.branchName ?? null,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    availableBaseRefs: baseRef && baseRef !== "HEAD" ? [baseRef, "HEAD"] : ["HEAD"],
    liveGit: null,
  };
}

export function resolveActiveDiffWorkspace(params: {
  workspaces: readonly SessionWorkspaceSummary[];
  selectedKey: string | null;
  initialWorktreePath: string | null;
  effectiveNodeId: string | null;
  effectiveWorktreePath: string | null;
  effectiveBaseRef: string;
  session: SessionSummary | null;
}): SessionWorkspaceSummary | null {
  const {
    workspaces,
    selectedKey,
    initialWorktreePath,
    effectiveNodeId,
    effectiveWorktreePath,
    effectiveBaseRef,
    session,
  } = params;

  if (selectedKey) {
    const matchedSelected = workspaces.find(
      (w) => workspaceSelectionKey(w.nodeId, w.worktreePath) === selectedKey,
    );
    if (matchedSelected) return matchedSelected;
  }

  if (initialWorktreePath) {
    const matchedInitial = workspaces.find(
      (w) =>
        w.worktreePath === initialWorktreePath &&
        (!effectiveNodeId || w.nodeId === effectiveNodeId),
    );
    if (matchedInitial) return matchedInitial;
    if (effectiveNodeId) {
      return buildSyntheticWorkspaceSummary({
        session,
        nodeId: effectiveNodeId,
        worktreePath: initialWorktreePath,
        baseRef: effectiveBaseRef,
      });
    }
  }

  if (workspaces.length > 0) {
    return workspaces[0]!;
  }

  if (effectiveWorktreePath && effectiveNodeId) {
    return buildSyntheticWorkspaceSummary({
      session,
      nodeId: effectiveNodeId,
      worktreePath: effectiveWorktreePath,
      baseRef: effectiveBaseRef,
    });
  }

  return null;
}

const INVALID_GIT_BASE_REF_ERROR_RE =
  /invalid\s+(?:baseRef|git\s+ref|refName|branch|reference)|unknown\s+revision|bad\s+revision|ambiguous\s+argument|not\s+a\s+valid\s+object\s+name|not\s+a\s+tree\s+object/i;

export function isInvalidGitBaseRefError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return Boolean(message && INVALID_GIT_BASE_REF_ERROR_RE.test(message));
}

export function resolveDefaultBaseRefForWorkspace(params: {
  workspace: SessionWorkspaceSummary | null;
  worktreeStatus?: WorktreeStatus | null;
  fallbackBaseRef: string;
}): string {
  const { workspace, worktreeStatus, fallbackBaseRef } = params;
  const liveDefault =
    workspace?.defaultBaseRef?.trim() ||
    workspace?.liveGit?.defaultBaseRef?.trim() ||
    worktreeStatus?.defaultBaseRef?.trim();
  if (liveDefault) return liveDefault;
  const wtBase = workspace?.baseRef?.trim();
  if (wtBase) return wtBase;
  const fb = fallbackBaseRef?.trim();
  return fb || "HEAD";
}

export function findBaseRefOverrideForWorkspace(params: {
  workspace: SessionWorkspaceSummary | null;
  baseRefOverrides: Readonly<Record<string, string>>;
  branchName?: string | null;
}): string | null {
  const { workspace, baseRefOverrides, branchName } = params;
  if (!workspace) return null;
  const rawKey = workspaceSelectionKey(workspace.nodeId, workspace.worktreePath);
  const direct = baseRefOverrides[rawKey]?.trim();
  if (direct) return direct;

  const normKey = normalizeDiffBaseRefWorkspaceKey(workspace.nodeId, workspace.worktreePath);
  if (normKey !== rawKey) {
    const normalized = baseRefOverrides[normKey]?.trim();
    if (normalized) return normalized;
  }

  const resolvedBranch =
    branchName?.trim() ||
    workspace.currentBranch?.trim() ||
    workspace.liveGit?.currentBranch?.trim() ||
    workspace.branchName?.trim() ||
    "";
  const resolvedRepoPath = workspace.repoPath?.trim() || workspace.worktreePath.trim();
  if (resolvedBranch && resolvedRepoPath) {
    const repoBranchKey = buildDiffBaseRefRepoBranchKey(
      workspace.nodeId,
      resolvedRepoPath,
      resolvedBranch,
    );
    const byRepoBranch = baseRefOverrides[repoBranchKey]?.trim();
    if (byRepoBranch) return byRepoBranch;
  }
  return null;
}

export function resolveEffectiveBaseRefForWorkspace(params: {
  workspace: SessionWorkspaceSummary | null;
  baseRefOverrides: Readonly<Record<string, string>>;
  fallbackBaseRef: string;
  worktreeStatus?: WorktreeStatus | null;
  branchName?: string | null;
}): string {
  const { workspace, baseRefOverrides, fallbackBaseRef, worktreeStatus, branchName } = params;
  const override = findBaseRefOverrideForWorkspace({
    workspace,
    baseRefOverrides,
    branchName,
  });
  if (override) return override;
  return resolveDefaultBaseRefForWorkspace({
    workspace,
    worktreeStatus,
    fallbackBaseRef,
  });
}

export function buildBaseRefOptions(params: {
  workspace: SessionWorkspaceSummary | null;
  worktreeStatus?: WorktreeStatus | null;
  fallbackBaseRef: string;
  activeBaseRef: string;
}): Array<{ value: string; label: string }> {
  const { workspace, worktreeStatus, fallbackBaseRef, activeBaseRef } = params;
  const defaultRef = resolveDefaultBaseRefForWorkspace({
    workspace,
    worktreeStatus,
    fallbackBaseRef,
  });
  const options: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();

  const pushRef = (ref: string | null | undefined, isDefault = false) => {
    const clean = typeof ref === "string" ? ref.trim() : "";
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({
      value: clean,
      label: isDefault && clean !== "HEAD" ? `${clean} (默认)` : clean,
    });
  };

  pushRef(defaultRef, true);
  pushRef(activeBaseRef, false);
  pushRef("HEAD", false);

  const liveRefs: string[] = [];
  if (workspace?.availableBaseRefs && workspace.availableBaseRefs.length > 0) {
    liveRefs.push(...workspace.availableBaseRefs);
  }
  if (workspace?.liveGit?.availableBaseRefs && workspace.liveGit.availableBaseRefs.length > 0) {
    liveRefs.push(...workspace.liveGit.availableBaseRefs);
  }
  if (worktreeStatus?.availableBaseRefs && worktreeStatus.availableBaseRefs.length > 0) {
    liveRefs.push(...worktreeStatus.availableBaseRefs);
  }

  if (liveRefs.length > 0) {
    for (const ref of liveRefs) {
      pushRef(ref, false);
    }
  } else {
    pushRef(fallbackBaseRef, false);
    pushRef("main", false);
    pushRef("dev", false);
  }

  return options;
}

export interface InspectorDiffPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  effectiveNodeId: string | null;
  effectiveWorktreePath: string | null;
  effectiveBaseRef: string;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  initialWorktreePath?: string | null;
  initialDiffMode?: InspectorDiffMode;
  sessionCheckpointTick: number;
  onSendReviewComments?: (payload: {
    markdown: string;
    commentCount: number;
    mode: DiffReviewDispatchMode;
  }) => Promise<boolean>;
  onRefresh: () => void;
}

export function InspectorDiffPane({
  active,
  hubUrl,
  theme,
  session,
  effectiveNodeId,
  effectiveWorktreePath,
  effectiveBaseRef,
  initialDiffRange,
  initialWorktreePath = null,
  initialDiffMode,
  sessionCheckpointTick,
  onSendReviewComments,
  onRefresh,
}: InspectorDiffPaneProps) {
  const savedDiffState = getInspectorPaneState(session?.id);
  const [workspaces, setWorkspaces] = useState<SessionWorkspaceSummary[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [selectedWorkspaceKey, setSelectedWorkspaceKey] = useState<string | null>(() =>
    initialWorktreePath ? null : (savedDiffState?.diffSelectedWorkspaceKey ?? null),
  );
  const [baseRefOverrides, setBaseRefOverrides] = useState<Record<string, string>>(() =>
    readSavedDiffBaseRefOverrides(session?.id),
  );
  const [worktreeStatus, setWorktreeStatus] = useState<WorktreeStatus | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [bindPanelOpen, setBindPanelOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [bindPathDraft, setBindPathDraft] = useState("");
  const [bindBaseRefDraft, setBindBaseRefDraft] = useState("");
  const [bindingWorkspace, setBindingWorkspace] = useState(false);
  const [customRefOpen, setCustomRefOpen] = useState(false);
  const [customRefDraft, setCustomRefDraft] = useState("");
  const [newBranchDraft, setNewBranchDraft] = useState("");
  const [switchingBranch, setSwitchingBranch] = useState(false);

  const bindPathIme = useImeCompositionGuard();
  const bindBaseIme = useImeCompositionGuard();
  const customRefIme = useImeCompositionGuard();
  const newBranchIme = useImeCompositionGuard();

  const activeWorkspace = useMemo(
    () =>
      resolveActiveDiffWorkspace({
        workspaces,
        selectedKey: selectedWorkspaceKey,
        initialWorktreePath,
        effectiveNodeId,
        effectiveWorktreePath,
        effectiveBaseRef,
        session,
      }),
    [
      workspaces,
      selectedWorkspaceKey,
      initialWorktreePath,
      effectiveNodeId,
      effectiveWorktreePath,
      effectiveBaseRef,
      session,
    ],
  );

  const targetNodeId = activeWorkspace?.nodeId ?? effectiveNodeId;
  const targetWorktreePath = activeWorkspace?.worktreePath ?? effectiveWorktreePath;
  const targetWorkspaceKey =
    targetNodeId && targetWorktreePath
      ? workspaceSelectionKey(targetNodeId, targetWorktreePath)
      : null;
  const normalizedTargetWorkspaceKey =
    targetNodeId && targetWorktreePath
      ? normalizeDiffBaseRefWorkspaceKey(targetNodeId, targetWorktreePath)
      : null;

  const liveBranchName =
    activeWorkspace?.currentBranch ??
    activeWorkspace?.liveGit?.currentBranch ??
    worktreeStatus?.branch ??
    activeWorkspace?.branchName ??
    session?.branchName ??
    null;

  const targetRepoBranchKey =
    targetNodeId && liveBranchName
      ? buildDiffBaseRefRepoBranchKey(
          targetNodeId,
          activeWorkspace?.repoPath || worktreeStatus?.repoPath || targetWorktreePath || "",
          liveBranchName,
        )
      : null;

  const activeBaseRefOverride = useMemo(
    () =>
      findBaseRefOverrideForWorkspace({
        workspace: activeWorkspace,
        baseRefOverrides,
        branchName: liveBranchName,
      }),
    [activeWorkspace, baseRefOverrides, liveBranchName],
  );
  const hasManualBaseRefOverride = Boolean(activeBaseRefOverride);

  const activeBaseRef = useMemo(
    () =>
      resolveEffectiveBaseRefForWorkspace({
        workspace: activeWorkspace,
        baseRefOverrides,
        fallbackBaseRef: effectiveBaseRef,
        worktreeStatus,
        branchName: liveBranchName,
      }),
    [activeWorkspace, baseRefOverrides, effectiveBaseRef, worktreeStatus, liveBranchName],
  );

  const baseRefOptions = useMemo(
    () =>
      buildBaseRefOptions({
        workspace: activeWorkspace,
        worktreeStatus,
        fallbackBaseRef: effectiveBaseRef,
        activeBaseRef,
      }),
    [activeWorkspace, worktreeStatus, effectiveBaseRef, activeBaseRef],
  );

  const liveAhead = activeWorkspace?.liveGit?.ahead ?? activeWorkspace?.ahead ?? 0;
  const liveBehind = activeWorkspace?.liveGit?.behind ?? activeWorkspace?.behind ?? 0;
  const liveDirtyCount = activeWorkspace?.liveGit?.dirtyCount ?? activeWorkspace?.dirtyCount ?? 0;

  const isPrimarySessionWorktree = Boolean(
    session &&
      session.worktreePath &&
      targetWorktreePath === session.worktreePath &&
      targetNodeId === session.nodeId,
  );
  const hasSessionCheckpointsSupport = Boolean(
    isPrimarySessionWorktree && (!initialWorktreePath || initialWorktreePath === session?.worktreePath),
  );

  const [diffMode, setDiffMode] = useState<InspectorDiffMode>(() => {
    if (initialDiffMode && (hasSessionCheckpointsSupport || initialDiffMode !== "checkpoint")) {
      return initialDiffMode;
    }
    if (initialDiffRange?.toRef && hasSessionCheckpointsSupport) {
      return "checkpoint";
    }
    if (
      savedDiffState?.diffMode &&
      (hasSessionCheckpointsSupport || savedDiffState.diffMode !== "checkpoint")
    ) {
      return savedDiffState.diffMode;
    }
    return "working_tree";
  });
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState<string>("HEAD");
  const [toRef, setToRef] = useState<string>("");
  const [rawDiff, setRawDiff] = useState<string>("");
  const [liveDiffMergeBaseOid, setLiveDiffMergeBaseOid] = useState<string | null>(null);
  const [resolvedLiveDiffBaseRef, setResolvedLiveDiffBaseRef] = useState<string | null>(null);
  const [checkpointDiffStats, setCheckpointDiffStats] = useState<WorktreeDiffStats | null>(null);
  const [diffTruncated, setDiffTruncated] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffRefreshing, setDiffRefreshing] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [stagingPaths, setStagingPaths] = useState<Set<string>>(() => new Set());
  const [discardingPaths, setDiscardingPaths] = useState<Set<string>>(() => new Set());
  const [commits, setCommits] = useState<WorktreeCommitEntry[]>([]);
  const [commitsTotalAhead, setCommitsTotalAhead] = useState(0);
  const [commitsBaseRef, setCommitsBaseRef] = useState<string | undefined>(undefined);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(
    () => savedDiffState?.diffSelectedCommitSha ?? null,
  );
  const [selectedCommitMeta, setSelectedCommitMeta] = useState<{
    commitSha: string;
    subject: string;
    authorName: string;
    authoredAtMs: number;
    truncated: boolean;
  } | null>(null);
  const diffReqSeqRef = useRef(0);
  const commitLogReqSeqRef = useRef(0);
  const statusReqSeqRef = useRef(0);
  const selectedCommitShaRef = useRef<string | null>(selectedCommitSha);
  selectedCommitShaRef.current = selectedCommitSha;
  const workspacesReqSeqRef = useRef(0);
  const loadedDiffTargetRef = useRef<string>("");
  const fromRefRef = useRef(fromRef);
  fromRefRef.current = fromRef;
  const toRefRef = useRef(toRef);
  toRefRef.current = toRef;
  const prevInitialDiffRangeRef = useRef(initialDiffRange);
  const activeBaseRefRef = useRef(activeBaseRef);
  activeBaseRefRef.current = activeBaseRef;
  const hasManualBaseRefOverrideRef = useRef(hasManualBaseRefOverride);
  hasManualBaseRefOverrideRef.current = hasManualBaseRefOverride;
  const normalizedTargetWorkspaceKeyRef = useRef(normalizedTargetWorkspaceKey);
  normalizedTargetWorkspaceKeyRef.current = normalizedTargetWorkspaceKey;
  const targetRepoBranchKeyRef = useRef(targetRepoBranchKey);
  targetRepoBranchKeyRef.current = targetRepoBranchKey;

  // Sync per-session workspace switcher & persisted baseRef overrides when switching sessions
  const currentDiffSessionId = session?.id ?? null;
  const currentDiffSessionIdRef = useRef<string | null>(currentDiffSessionId);
  currentDiffSessionIdRef.current = currentDiffSessionId;
  const [hydratedDiffSessionId, setHydratedDiffSessionId] = useState<string | null>(
    currentDiffSessionId,
  );
  const prevDiffSessionIdRef = useRef<string | null>(currentDiffSessionId);
  useEffect(() => {
    if (prevDiffSessionIdRef.current === currentDiffSessionId) return;
    prevDiffSessionIdRef.current = currentDiffSessionId;
    const saved = getInspectorPaneState(currentDiffSessionId);
    setWorkspaces([]);
    setSelectedWorkspaceKey(initialWorktreePath ? null : (saved?.diffSelectedWorkspaceKey ?? null));
    setSelectedCommitSha(saved?.diffSelectedCommitSha ?? null);
    if (!initialDiffMode && !initialDiffRange?.toRef) {
      setDiffMode(saved?.diffMode ?? "working_tree");
    }
    setBaseRefOverrides(readSavedDiffBaseRefOverrides(currentDiffSessionId));
    setBindPanelOpen(false);
    setSwitcherOpen(false);
    setCustomRefOpen(false);
    setCustomRefDraft("");
    setHydratedDiffSessionId(currentDiffSessionId);
  }, [currentDiffSessionId, initialWorktreePath, initialDiffMode, initialDiffRange?.toRef]);

  // Persist diff mode / workspace / commit / baseRef selections across toggles & reloads
  useEffect(() => {
    if (hydratedDiffSessionId !== currentDiffSessionId) return;
    patchInspectorPaneState(currentDiffSessionId, {
      diffMode,
      diffSelectedWorkspaceKey: selectedWorkspaceKey,
      diffSelectedCommitSha: selectedCommitSha,
      diffBaseRefOverrides: baseRefOverrides,
    });
  }, [
    currentDiffSessionId,
    hydratedDiffSessionId,
    diffMode,
    selectedWorkspaceKey,
    selectedCommitSha,
    baseRefOverrides,
  ]);

  // Reset selectedWorkspaceKey if caller opens a specific initialWorktreePath
  useEffect(() => {
    if (initialWorktreePath) {
      setSelectedWorkspaceKey(null);
    }
  }, [initialWorktreePath]);

  const loadSessionWorkspaces = useCallback(
    async (sessionId: string) => {
      const seq = ++workspacesReqSeqRef.current;
      setWorkspacesLoading(true);
      try {
        const res = await hubFetch<SessionWorkspacesResponse>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/workspaces?includeRelated=true`,
        );
        if (seq !== workspacesReqSeqRef.current) return;
        setWorkspaces(Array.isArray(res.workspaces) ? res.workspaces : []);
      } catch {
        if (seq !== workspacesReqSeqRef.current) return;
        // Graceful degradation: InspectorDiffPane still falls back to session/project props
      } finally {
        if (seq === workspacesReqSeqRef.current) {
          setWorkspacesLoading(false);
        }
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    if (!active || !session?.id) return;
    void loadSessionWorkspaces(session.id);
  }, [
    active,
    session?.id,
    session?.worktreePath,
    session?.branchName,
    session?.workstreamId,
    session?.turnCount,
    sessionCheckpointTick,
    loadSessionWorkspaces,
  ]);

  // Load registered projects when opening Bind panel OR when Diff is active without a bound worktree
  const needsUnboundProjects = Boolean(active && session && (!targetWorktreePath || !targetNodeId));
  useEffect(() => {
    if ((!bindPanelOpen && !needsUnboundProjects) || !session) return;
    let cancelled = false;
    setProjectsLoading(true);
    void hubFetch<{ projects: ProjectSummary[] }>(hubUrl, "/api/v1/projects")
      .then((res) => {
        if (!cancelled) {
          const all = Array.isArray(res.projects) ? res.projects : [];
          // Prefer projects on the session's node
          setProjects(all.filter((p) => p.nodeId === session.nodeId));
        }
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      })
      .finally(() => {
        if (!cancelled) setProjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bindPanelOpen, needsUnboundProjects, hubUrl, session?.id, session?.nodeId]);

  // Sync diff mode cleanly when caller updates initialDiffMode / initialDiffRange / worktree target
  useEffect(() => {
    if (!hasSessionCheckpointsSupport) {
      if (initialDiffMode && initialDiffMode !== "checkpoint") {
        setDiffMode(initialDiffMode);
      } else {
        setDiffMode((prev) => (prev === "checkpoint" ? "working_tree" : prev));
      }
      return;
    }
    if (initialDiffMode) {
      setDiffMode(initialDiffMode);
    } else if (initialDiffRange?.toRef) {
      setDiffMode("checkpoint");
    }
  }, [initialDiffMode, initialDiffRange?.toRef, hasSessionCheckpointsSupport]);

  // Clear stale diff, mergeBaseOid, commits, status, & checkpoints immediately whenever active session or worktree changes
  useEffect(() => {
    loadedDiffTargetRef.current = "";
    setRawDiff("");
    setLiveDiffMergeBaseOid(null);
    setResolvedLiveDiffBaseRef(null);
    setCheckpointDiffStats(null);
    setDiffTruncated(false);
    setCheckpoints([]);
    setWorktreeStatus(null);
    setCommits([]);
    setCommitsTotalAhead(0);
    setCommitsBaseRef(undefined);
    setCommitsError(null);
    setSelectedCommitSha(null);
    setSelectedCommitMeta(null);
    setDiffError(null);
    setFromRef("HEAD");
    setToRef("");
  }, [session?.id, targetNodeId, targetWorktreePath]);

  // Clear cached mergeBaseOid when leaving vs_base mode & commit meta when leaving commits mode
  useEffect(() => {
    if (diffMode !== "vs_base") {
      setLiveDiffMergeBaseOid(null);
      setResolvedLiveDiffBaseRef(null);
    }
    if (diffMode !== "commits") {
      setSelectedCommitMeta(null);
    }
    if (diffMode !== "checkpoint") {
      setCheckpointDiffStats(null);
    }
  }, [diffMode]);

  const fallbackInvalidatedBaseRefOverride = useCallback((staleRef: string) => {
    const normKey = normalizedTargetWorkspaceKeyRef.current;
    if (!normKey || !hasManualBaseRefOverrideRef.current) return;
    if (activeBaseRefRef.current !== staleRef) return;
    // Flip refs synchronously so concurrent status + live-diff failures are idempotent
    hasManualBaseRefOverrideRef.current = false;
    activeBaseRefRef.current = "";
    const nextOverrides = removeDiffBaseRefOverride(currentDiffSessionIdRef.current, normKey, {
      repoBranchKey: targetRepoBranchKeyRef.current,
    });
    setBaseRefOverrides(nextOverrides);
    toast.info(`对比基线 "${staleRef}" 已失效，已自动回退默认基线`);
  }, []);

  const loadCheckpointDiff = useCallback(
    async (
      sessionId: string,
      from: string,
      to: string,
      worktreePath?: string | null,
      opts?: { silent?: boolean },
    ) => {
      if (!from || !to) return;
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      setLiveDiffMergeBaseOid(null);
      try {
        const wtParam = worktreePath ? `&worktreePath=${encodeURIComponent(worktreePath)}` : "";
        const res = await hubFetch<WorktreeCheckpointDiffResponse>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${wtParam}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
        setCheckpointDiffStats(res.stats ?? null);
        setDiffTruncated(Boolean(res.truncated));
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
          setCheckpointDiffStats(null);
          setDiffTruncated(false);
        }
        setDiffError(err instanceof Error ? err.message : "读取 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  const loadLiveWorktreeDiff = useCallback(
    async (
      nodeIdArg: string,
      worktreePathArg: string,
      mode: "working_tree" | "staged" | "vs_base",
      baseRef?: string,
      opts?: {
        silent?: boolean;
        sessionId?: string | null;
        preferRemoteBase?: boolean;
        isExplicitOverride?: boolean;
      },
    ) => {
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      setCheckpointDiffStats(null);
      try {
        const qs = new URLSearchParams({ worktreePath: worktreePathArg, mode });
        if (mode === "vs_base") {
          if (baseRef) qs.set("baseRef", baseRef);
          if (opts?.preferRemoteBase) qs.set("preferRemoteBase", "1");
        }
        let endpoint: string;
        if (opts?.sessionId) {
          qs.set("nodeId", nodeIdArg);
          endpoint = `/api/v1/sessions/${encodeURIComponent(opts.sessionId)}/diff?${qs.toString()}`;
        } else {
          if (mode === "vs_base" && baseRef) {
            qs.set("base", baseRef);
          }
          endpoint = `/api/v1/nodes/${encodeURIComponent(nodeIdArg)}/worktrees/live-diff?${qs.toString()}`;
        }
        const res = await hubFetch<WorktreeLiveDiffResponse>(hubUrl, endpoint);
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
        setDiffTruncated(Boolean(res.truncated));
        setLiveDiffMergeBaseOid(mode === "vs_base" ? (res.mergeBaseOid ?? null) : null);
        setResolvedLiveDiffBaseRef(mode === "vs_base" ? (res.baseRef ?? baseRef ?? null) : null);
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (
          mode === "vs_base" &&
          opts?.isExplicitOverride &&
          baseRef &&
          isInvalidGitBaseRefError(err)
        ) {
          fallbackInvalidatedBaseRefOverride(baseRef);
          return;
        }
        if (!silent) {
          setRawDiff("");
          setDiffTruncated(false);
          setLiveDiffMergeBaseOid(null);
          setResolvedLiveDiffBaseRef(null);
        }
        setDiffError(err instanceof Error ? err.message : "读取工作区实时 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl, fallbackInvalidatedBaseRefOverride],
  );

  const loadWorktreeStatus = useCallback(
    async (
      nodeIdArg: string,
      worktreePathArg: string,
      baseRef?: string,
      opts?: { preferRemoteBase?: boolean; isExplicitOverride?: boolean },
    ) => {
      const seq = ++statusReqSeqRef.current;
      try {
        const qs = new URLSearchParams({ worktreePath: worktreePathArg, includeRefs: "1" });
        if (baseRef && baseRef !== "HEAD") qs.set("baseRef", baseRef);
        if (opts?.preferRemoteBase) qs.set("preferRemoteBase", "1");
        const res = await hubFetch<WorktreeStatus>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(nodeIdArg)}/worktrees/status?${qs.toString()}`,
        );
        if (seq !== statusReqSeqRef.current) return;
        setWorktreeStatus(res);
        if (
          opts?.isExplicitOverride &&
          baseRef &&
          res.exists !== false &&
          res.baseRefValid === false &&
          (Boolean(res.headOid) || baseRef !== "HEAD")
        ) {
          fallbackInvalidatedBaseRefOverride(baseRef);
        }
      } catch {
        // Non-fatal: stage buttons gracefully default to stage/unstage based on diffMode
      }
    },
    [hubUrl, fallbackInvalidatedBaseRefOverride],
  );

  const loadCommitDiff = useCallback(
    async (
      nodeIdArg: string,
      worktreePathArg: string,
      commitSha: string,
      opts?: { silent?: boolean },
    ) => {
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      setLiveDiffMergeBaseOid(null);
      try {
        const res = await hubFetch<WorktreeCommitDiffResponse>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(nodeIdArg)}/worktrees/commit-diff`,
          {
            method: "POST",
            body: JSON.stringify({ worktreePath: worktreePathArg, commitSha }),
          },
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
        setCheckpointDiffStats(null);
        setDiffTruncated(Boolean(res.truncated));
        setSelectedCommitMeta({
          commitSha: res.commitSha,
          subject: res.subject,
          authorName: res.authorName,
          authoredAtMs: res.authoredAtMs,
          truncated: Boolean(res.truncated),
        });
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
          setSelectedCommitMeta(null);
        }
        setDiffError(err instanceof Error ? err.message : "读取提交 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  const loadCommitLog = useCallback(
    async (
      nodeIdArg: string,
      worktreePathArg: string,
      baseRef?: string,
      opts?: { silent?: boolean },
    ) => {
      const seq = ++commitLogReqSeqRef.current;
      setCommitsLoading(true);
      setCommitsError(null);
      try {
        const res = await hubFetch<WorktreeCommitLogResponse>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(nodeIdArg)}/worktrees/commit-log`,
          {
            method: "POST",
            body: JSON.stringify({
              worktreePath: worktreePathArg,
              ...(baseRef && baseRef !== "HEAD" ? { baseRef } : {}),
              limit: 30,
            }),
          },
        );
        if (seq !== commitLogReqSeqRef.current) return;
        const nextCommits = Array.isArray(res.commits) ? res.commits : [];
        setCommits(nextCommits);
        setCommitsTotalAhead(res.totalAhead ?? nextCommits.length);
        setCommitsBaseRef(res.baseRef);
        const currentSelected = selectedCommitShaRef.current;
        const chosenSha =
          currentSelected && nextCommits.some((c) => c.sha === currentSelected)
            ? currentSelected
            : (nextCommits[0]?.sha ?? null);
        setSelectedCommitSha(chosenSha);
        if (chosenSha) {
          void loadCommitDiff(nodeIdArg, worktreePathArg, chosenSha, {
            silent: Boolean(opts?.silent && chosenSha === currentSelected),
          });
        } else {
          setRawDiff("");
          setSelectedCommitMeta(null);
        }
      } catch (err) {
        if (seq !== commitLogReqSeqRef.current) return;
        setCommitsError(err instanceof Error ? err.message : "读取提交记录失败");
        if (!opts?.silent) {
          setCommits([]);
          setRawDiff("");
          setSelectedCommitMeta(null);
        }
      } finally {
        if (seq === commitLogReqSeqRef.current) {
          setCommitsLoading(false);
        }
      }
    },
    [hubUrl, loadCommitDiff],
  );

  // Auto-load & silent background refresh ONLY when active session/worktree/mode/baseRef/turnCount/checkpoint changes
  // (NEVER subscribes to global eventTick so activity on other bots/sessions cannot flicker this Diff drawer)
  useEffect(() => {
    if (!active) return;
    if (!targetWorktreePath || !targetNodeId) {
      loadedDiffTargetRef.current = "";
      setRawDiff("");
      setLiveDiffMergeBaseOid(null);
      setCheckpoints([]);
      setDiffError(null);
      return;
    }

    let cancelled = false;
    const effectiveMode: InspectorDiffMode =
      diffMode === "checkpoint" && !hasSessionCheckpointsSupport ? "working_tree" : diffMode;
    const targetKey = `${session?.id ?? ""}|${targetNodeId}|${targetWorktreePath}|${effectiveMode}|${effectiveMode === "vs_base" || effectiveMode === "commits" ? `${activeBaseRef}|${hasManualBaseRefOverride ? "1" : "0"}` : ""}`;
    const silent = loadedDiffTargetRef.current === targetKey;
    loadedDiffTargetRef.current = targetKey;

    void loadWorktreeStatus(targetNodeId, targetWorktreePath, activeBaseRef, {
      preferRemoteBase: !hasManualBaseRefOverride,
      isExplicitOverride: hasManualBaseRefOverride,
    });

    if (effectiveMode === "commits") {
      void loadCommitLog(targetNodeId, targetWorktreePath, activeBaseRef, { silent });
      return () => {
        cancelled = true;
      };
    }

    if (effectiveMode !== "checkpoint") {
      void loadLiveWorktreeDiff(targetNodeId, targetWorktreePath, effectiveMode, activeBaseRef, {
        silent,
        sessionId: session?.id ?? null,
        preferRemoteBase: effectiveMode === "vs_base" && !hasManualBaseRefOverride,
        isExplicitOverride: effectiveMode === "vs_base" && hasManualBaseRefOverride,
      });
      if (hasSessionCheckpointsSupport && session) {
        void hubFetch<{ checkpoints: CheckpointItem[] }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
        )
          .then((res) => {
            if (!cancelled) {
              setCheckpoints((res.checkpoints ?? []).filter((c) => Boolean(c.refName)));
            }
          })
          .catch(() => undefined);
      }
      return () => {
        cancelled = true;
      };
    }

    if (!session) {
      setDiffMode("working_tree");
      return;
    }

    const initialRangeChanged = prevInitialDiffRangeRef.current !== initialDiffRange;
    prevInitialDiffRangeRef.current = initialDiffRange;

    void hubFetch<{ checkpoints: CheckpointItem[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
    )
      .then((res) => {
        if (cancelled) return;
        const list = (res.checkpoints ?? []).filter((c) => Boolean(c.refName));
        setCheckpoints(list);
        const { fromRef: targetFrom, toRef: targetTo } = resolveCheckpointDiffRefs({
          checkpoints: list,
          silent,
          currentFromRef: fromRefRef.current,
          currentToRef: toRefRef.current,
          initialDiffRange,
          initialRangeChanged,
        });
        setFromRef((prev) => (prev === targetFrom ? prev : targetFrom));
        setToRef((prev) => (prev === targetTo ? prev : targetTo));
        if (targetFrom && targetTo && session.worktreePath) {
          void loadCheckpointDiff(session.id, targetFrom, targetTo, session.worktreePath, { silent });
        } else {
          setRawDiff("");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (!silent) setRawDiff("");
          setDiffError(err instanceof Error ? err.message : "读取 Checkpoint 列表失败");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    active,
    diffMode,
    session?.id,
    session?.worktreePath,
    session?.turnCount,
    sessionCheckpointTick,
    targetNodeId,
    targetWorktreePath,
    activeBaseRef,
    hasManualBaseRefOverride,
    hasSessionCheckpointsSupport,
    hubUrl,
    initialDiffRange,
    loadCheckpointDiff,
    loadCommitLog,
    loadLiveWorktreeDiff,
    loadWorktreeStatus,
  ]);

  async function handleBindWorkspace(payload: {
    projectId?: string;
    worktreePath?: string;
    baseRef?: string;
  }) {
    if (!session) return;
    setBindingWorkspace(true);
    try {
      const res = await hubFetch<{ session: SessionSummary }>(
        hubUrl,
        `/api/v1/sessions/${encodeURIComponent(session.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(payload),
        },
      );
      toast.success("工作区已绑定到当前会话");
      setBindPanelOpen(false);
      setSwitcherOpen(false);
      setBindPathDraft("");
      setBindBaseRefDraft("");
      if (res.session?.worktreePath) {
        setSelectedWorkspaceKey(
          workspaceSelectionKey(res.session.nodeId, res.session.worktreePath),
        );
      }
      await loadSessionWorkspaces(session.id);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "绑定工作区失败");
    } finally {
      setBindingWorkspace(false);
    }
  }

  function persistBaseRefSelection(cleanRef: string) {
    if (!cleanRef || !normalizedTargetWorkspaceKey) return;
    const nextOverrides = saveDiffBaseRefOverride(
      currentDiffSessionId,
      normalizedTargetWorkspaceKey,
      cleanRef,
      { repoBranchKey: targetRepoBranchKey },
    );
    setBaseRefOverrides(nextOverrides);
    if (diffMode !== "vs_base") {
      setDiffMode("vs_base");
    }
  }

  function handleSelectBaseRef(nextRef: string) {
    if (nextRef === CUSTOM_REF_SENTINEL) {
      setCustomRefDraft(activeBaseRef);
      setCustomRefOpen(true);
      return;
    }
    const clean = nextRef.trim();
    if (!clean || !normalizedTargetWorkspaceKey) return;
    setCustomRefOpen(false);
    persistBaseRefSelection(clean);
  }

  function handleApplyCustomRef() {
    const clean = customRefDraft.trim();
    if (!clean || !normalizedTargetWorkspaceKey) return;
    setCustomRefOpen(false);
    persistBaseRefSelection(clean);
  }

  async function handleRollbackToRef() {
    if (!session || !toRef || toRef === "WORKING_TREE") return;
    const isHead = toRef === "HEAD";
    const cp = checkpoints.find((c) => c.refName === toRef);
    const turnIdx = isHead ? 0 : cp?.turnIndex ?? initialDiffRange?.turnIndex ?? session.turnCount;
    setRollingBack(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex: turnIdx,
          refName: toRef,
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        }),
      });
      toast.success(turnIdx === 0 ? "工作区已回滚到初始 HEAD 基线" : `工作区已回滚到第 ${turnIdx} 轮快照`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBack(false);
    }
  }

  function handleManualRefreshDiff() {
    if (session?.id) {
      void loadSessionWorkspaces(session.id);
    }
    if (!targetWorktreePath || !targetNodeId) return;
    void loadWorktreeStatus(targetNodeId, targetWorktreePath, activeBaseRef, {
      preferRemoteBase: !hasManualBaseRefOverride,
      isExplicitOverride: hasManualBaseRefOverride,
    });
    const silent = loadedDiffTargetRef.current !== "";
    if (diffMode === "commits") {
      void loadCommitLog(targetNodeId, targetWorktreePath, activeBaseRef, { silent });
    } else if (diffMode === "checkpoint" && hasSessionCheckpointsSupport) {
      if (session && fromRef && toRef) {
        void loadCheckpointDiff(session.id, fromRef, toRef, session.worktreePath, { silent });
      }
    } else {
      const liveMode = diffMode === "checkpoint" ? "working_tree" : diffMode;
      void loadLiveWorktreeDiff(targetNodeId, targetWorktreePath, liveMode, activeBaseRef, {
        silent,
        sessionId: session?.id ?? null,
        preferRemoteBase: liveMode === "vs_base" && !hasManualBaseRefOverride,
        isExplicitOverride: liveMode === "vs_base" && hasManualBaseRefOverride,
      });
    }
  }

  const handleToggleStageFile = useCallback(
    async (filePath: string, action: WorktreeStageAction) => {
      if (!targetNodeId || !targetWorktreePath) return;
      setStagingPaths((prev) => {
        const next = new Set(prev);
        next.add(filePath);
        return next;
      });
      try {
        const updatedStatus = await hubFetch<WorktreeStatus>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(targetNodeId)}/worktrees/stage`,
          {
            method: "POST",
            body: JSON.stringify({
              worktreePath: targetWorktreePath,
              paths: [filePath],
              action,
            }),
          },
        );
        setWorktreeStatus(updatedStatus);
        toast.success(action === "stage" ? `已暂存 ${filePath}` : `已取消暂存 ${filePath}`);
        if (diffMode === "working_tree" || diffMode === "staged") {
          void loadLiveWorktreeDiff(targetNodeId, targetWorktreePath, diffMode, activeBaseRef, {
            silent: true,
            sessionId: session?.id ?? null,
          });
        }
        if (session?.id) {
          void loadSessionWorkspaces(session.id);
        }
        dispatchWorktreeGitChanged({ nodeId: targetNodeId, worktreePath: targetWorktreePath });
      } catch (err) {
        toast.error(
          err instanceof Error
            ? err.message
            : action === "stage"
              ? `暂存 ${filePath} 失败`
              : `取消暂存 ${filePath} 失败`,
        );
      } finally {
        setStagingPaths((prev) => {
          if (!prev.has(filePath)) return prev;
          const next = new Set(prev);
          next.delete(filePath);
          return next;
        });
      }
    },
    [
      activeBaseRef,
      diffMode,
      hubUrl,
      loadLiveWorktreeDiff,
      loadSessionWorkspaces,
      session?.id,
      targetNodeId,
      targetWorktreePath,
    ],
  );

  const fileStageAction = useMemo(() => {
    if ((diffMode !== "working_tree" && diffMode !== "staged") || !targetNodeId || !targetWorktreePath) {
      return null;
    }
    return {
      resolveActionForFile: (filePath: string) =>
        resolveFileStageAction(diffMode, filePath, worktreeStatus),
      busyPaths: stagingPaths,
      onToggleFile: handleToggleStageFile,
    };
  }, [diffMode, handleToggleStageFile, stagingPaths, targetNodeId, targetWorktreePath, worktreeStatus]);

  const handleDiscardFile = useCallback(
    async (filePath: string, opts: { isUntracked: boolean }) => {
      if (!targetNodeId || !targetWorktreePath) return;
      setDiscardingPaths((prev) => {
        const next = new Set(prev);
        next.add(filePath);
        return next;
      });
      try {
        const res = await discardWorktreeFilesApi(hubUrl, targetNodeId, {
          worktreePath: targetWorktreePath,
          paths: [filePath],
          includeUntracked: opts.isUntracked,
        });
        toast.success(`已放弃 ${filePath}（安全快照已保存：${res.safetyCheckpointRef}）`);
        void loadWorktreeStatus(targetNodeId, targetWorktreePath, activeBaseRef);
        if (diffMode === "working_tree" || diffMode === "staged") {
          void loadLiveWorktreeDiff(targetNodeId, targetWorktreePath, diffMode, activeBaseRef, {
            silent: true,
            sessionId: session?.id ?? null,
          });
        }
        if (session?.id) {
          void loadSessionWorkspaces(session.id);
        }
        dispatchWorktreeGitChanged({ nodeId: targetNodeId, worktreePath: targetWorktreePath });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `放弃 ${filePath} 修改失败`);
      } finally {
        setDiscardingPaths((prev) => {
          if (!prev.has(filePath)) return prev;
          const next = new Set(prev);
          next.delete(filePath);
          return next;
        });
      }
    },
    [
      activeBaseRef,
      diffMode,
      hubUrl,
      loadLiveWorktreeDiff,
      loadSessionWorkspaces,
      loadWorktreeStatus,
      session?.id,
      targetNodeId,
      targetWorktreePath,
    ],
  );

  const fileDiscardAction = useMemo(() => {
    if ((diffMode !== "working_tree" && diffMode !== "staged") || !targetNodeId || !targetWorktreePath) {
      return null;
    }
    return {
      canDiscardFile: () => true,
      isUntrackedFile: (filePath: string) =>
        Boolean(worktreeStatus?.files.find((f) => f.path === filePath)?.untracked),
      busyPaths: discardingPaths,
      onDiscardFile: handleDiscardFile,
    };
  }, [diffMode, discardingPaths, handleDiscardFile, targetNodeId, targetWorktreePath, worktreeStatus]);

  const prepFileLists = useMemo(() => {
    const stagedFiles: string[] = [];
    const unstagedFiles: string[] = [];
    const untrackedFiles: string[] = [];
    for (const f of worktreeStatus?.files ?? []) {
      if (f.untracked) {
        untrackedFiles.push(f.path);
      } else {
        if (f.stagedStatus.trim().length > 0) stagedFiles.push(f.path);
        if (f.unstagedStatus.trim().length > 0) unstagedFiles.push(f.path);
      }
    }
    return { stagedFiles, unstagedFiles, untrackedFiles };
  }, [worktreeStatus]);

  if (!active) return null;

  const canRollbackCurrent =
    diffMode === "checkpoint" &&
    hasSessionCheckpointsSupport &&
    Boolean(session && toRef && toRef !== "WORKING_TREE");
  const rollbackTargetTurnIndex =
    toRef === "HEAD"
      ? 0
      : checkpoints.find((c) => c.refName === toRef)?.turnIndex ?? initialDiffRange?.turnIndex ?? null;

  const emptyDiffMessage =
    diffMode === "working_tree"
      ? "工作区干净，暂无未提交改动。"
      : diffMode === "staged"
        ? "暂存区 (Staged) 暂无已暂存改动。"
        : diffMode === "vs_base"
          ? `当前分支相对 ${activeBaseRef} 暂无差异。`
          : diffMode === "commits"
            ? selectedCommitSha
              ? "该提交无文件变更。"
              : "请选择上方提交记录以查看具体变更。"
            : "当前两个快照之间无文件变更。";

  const reviewSessionId =
    session && session.status !== "closed" && !session.rolledOverTo ? session.id : null;
  const reviewSessionRunning = Boolean(reviewSessionId && session && isSessionTurnActive(session.status));
  const reviewContextLabel =
    diffMode === "working_tree"
      ? "工作区实时"
      : diffMode === "staged"
        ? "已暂存 (Staged)"
        : diffMode === "vs_base"
          ? `相对 ${activeBaseRef}`
          : diffMode === "commits"
            ? selectedCommitSha
              ? `提交 ${selectedCommitSha.slice(0, 7)}`
              : "提交记录"
            : fromRef && toRef
              ? `快照 ${fromRef} → ${toRef}`
              : "快照对比";

  const activeOriginBadge = activeWorkspace
    ? formatWorkspaceOriginBadge(activeWorkspace.origin, activeWorkspace.isPrimary)
    : null;

  const bindWorkspaceForm = session ? (
    <div
      data-testid="diff-bind-workspace-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: 10,
        borderRadius: "var(--radius-md)",
        border: "1px solid var(--border-hairline)",
        background: "var(--bg-surface)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
          绑定 Git 工作区到当前会话
        </span>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          onClick={() => setBindPanelOpen(false)}
        >
          收起
        </button>
      </div>

      {projectsLoading ? (
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6 }}>
          <Loader2 size={12} className="animate-spin" />
          <span>加载节点项目…</span>
        </div>
      ) : projects.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>快速选择已注册项目</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {projects.map((proj) => (
              <button
                key={proj.id}
                type="button"
                className="ui-btn ui-btn-xs"
                disabled={bindingWorkspace}
                title={proj.repoPath}
                onClick={() => void handleBindWorkspace({ projectId: proj.id })}
              >
                <FolderGit2 size={11} />
                <span>{proj.name}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>或输入节点上的 Git 工作目录路径</span>
        <input
          type="text"
          className="ui-input mono"
          style={{ fontSize: 11.5, padding: "5px 8px" }}
          placeholder="/path/to/repo-or-worktree"
          value={bindPathDraft}
          onChange={(e) => setBindPathDraft(e.target.value)}
          {...bindPathIme.compositionProps}
          onKeyDown={(e) => {
            if (bindPathIme.isImeEnterOrComposing(e)) return;
            if (e.key === "Enter" && bindPathDraft.trim()) {
              e.preventDefault();
              void handleBindWorkspace({
                worktreePath: bindPathDraft.trim(),
                ...(bindBaseRefDraft.trim() ? { baseRef: bindBaseRefDraft.trim() } : {}),
              });
            }
          }}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="text"
            className="ui-input mono"
            style={{ fontSize: 11.5, padding: "5px 8px", flex: 1 }}
            placeholder="可选基线 Ref（如 main / origin/release/...）"
            value={bindBaseRefDraft}
            onChange={(e) => setBindBaseRefDraft(e.target.value)}
            {...bindBaseIme.compositionProps}
            onKeyDown={(e) => {
              if (bindBaseIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Enter" && bindPathDraft.trim()) {
                e.preventDefault();
                void handleBindWorkspace({
                  worktreePath: bindPathDraft.trim(),
                  ...(bindBaseRefDraft.trim() ? { baseRef: bindBaseRefDraft.trim() } : {}),
                });
              }
            }}
          />
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-xs"
            disabled={!bindPathDraft.trim() || bindingWorkspace}
            onClick={() =>
              void handleBindWorkspace({
                worktreePath: bindPathDraft.trim(),
                ...(bindBaseRefDraft.trim() ? { baseRef: bindBaseRefDraft.trim() } : {}),
              })
            }
          >
            {bindingWorkspace ? <Loader2 size={11} className="animate-spin" /> : <Link2 size={11} />}
            <span>绑定</span>
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const localBranches = useMemo(
    () =>
      extractLocalBranchCandidates(
        activeWorkspace?.availableBaseRefs ?? worktreeStatus?.availableBaseRefs,
        liveBranchName,
      ),
    [activeWorkspace?.availableBaseRefs, worktreeStatus?.availableBaseRefs, liveBranchName],
  );

  const handleCheckoutBranch = async (targetBranch: string, create: boolean) => {
    const clean = targetBranch.trim();
    if (!clean || switchingBranch || !targetNodeId || !targetWorktreePath) return;
    if (!create && clean === liveBranchName) {
      setSwitcherOpen(false);
      return;
    }
    setSwitchingBranch(true);
    try {
      const res = await checkoutWorktreeBranchApi(hubUrl, targetNodeId, {
        worktreePath: targetWorktreePath,
        branch: clean,
        create,
      });
      toast.success(
        res.created ? `已创建并切换到新分支 ${res.branch}` : `已切换到分支 ${res.branch}`,
      );
      setNewBranchDraft("");
      setSwitcherOpen(false);
      dispatchWorktreeGitChanged({ nodeId: targetNodeId, worktreePath: targetWorktreePath });
      handleManualRefreshDiff();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换分支失败");
    } finally {
      setSwitchingBranch(false);
    }
  };

  void prepFileLists;
  void activeOriginBadge;

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      {/* Unified Row A (38px): [Repo · Branch ▾] + Mode Segmented Control + [↻] */}
      {(session || targetWorktreePath) && (
        <div
          data-testid="inspector-diff-workspace-bar"
          style={{
            minHeight: "var(--inspector-diff-row-a-height, 38px)",
            padding: "4px var(--inspector-bar-pad-x, 10px)",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              flexWrap: "nowrap",
              minWidth: 0,
            }}
          >
            {/* Unified [Repo · Branch ▾] Switcher Popover */}
            <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0, flex: "0 1 auto" }}>
              {activeWorkspace ? (
                <Popover.Root open={switcherOpen} onOpenChange={setSwitcherOpen}>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      data-testid="diff-workspace-switcher"
                      className={`ui-btn ui-btn-xs ${switcherOpen ? "ui-btn-selected" : ""}`}
                      title={`${activeWorkspace.worktreePath} · 分支 ${liveBranchName ?? "HEAD"} · 基线 ${activeBaseRef}`}
                      style={{
                        maxWidth: 205,
                        gap: 4,
                        padding: "0 7px",
                        height: 26,
                        minWidth: 0,
                      }}
                    >
                      <FolderGit2 size={12} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                      <span
                        style={{
                          fontWeight: 600,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {activeWorkspace.repoName}
                      </span>
                      <span style={{ color: "var(--text-faint)", flexShrink: 0 }}>·</span>
                      <span
                        data-testid="diff-live-branch-pill"
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          color: "var(--text-secondary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          maxWidth: 82,
                        }}
                      >
                        {liveBranchName || "HEAD"}
                      </span>
                      {liveAhead > 0 && (
                        <span className="mono" style={{ fontSize: 10, color: "var(--status-ok)", fontWeight: 600, flexShrink: 0 }}>
                          ↑{liveAhead}
                        </span>
                      )}
                      {liveBehind > 0 && (
                        <span className="mono" style={{ fontSize: 10, color: "var(--status-warn)", fontWeight: 600, flexShrink: 0 }}>
                          ↓{liveBehind}
                        </span>
                      )}
                      {liveDirtyCount > 0 && (
                        <span
                          className="mono"
                          title={`${liveDirtyCount} 个未提交变更`}
                          style={{ fontSize: 10, color: "var(--accent-primary)", fontWeight: 600, flexShrink: 0 }}
                        >
                          •{liveDirtyCount}
                        </span>
                      )}
                      <ChevronDown size={10.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      className="radix-menu"
                      sideOffset={6}
                      align="start"
                      style={{
                        width: 340,
                        maxWidth: "calc(100vw - 24px)",
                        padding: 8,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        zIndex: 85,
                      }}
                    >
                      {/* Section 1: Worktrees / Repos */}
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <div
                          style={{
                            padding: "0 4px 4px",
                            fontSize: 11,
                            fontWeight: 600,
                            color: "var(--text-muted)",
                            borderBottom: "1px solid var(--border-hairline)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                          }}
                        >
                          <span>关联仓库与 Worktree ({Math.max(workspaces.length, 1)})</span>
                          {workspacesLoading && <Loader2 size={11} className="animate-spin" />}
                        </div>

                        <div style={{ maxHeight: 160, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                          {(workspaces.length > 0 ? workspaces : [activeWorkspace]).map((ws) => {
                            const key = workspaceSelectionKey(ws.nodeId, ws.worktreePath);
                            const isSelected = key === targetWorkspaceKey;
                            const badge = formatWorkspaceOriginBadge(ws.origin, ws.isPrimary);
                            const branchLabel =
                              ws.currentBranch ?? ws.liveGit?.currentBranch ?? ws.branchName ?? "HEAD";
                            const dirty = ws.liveGit?.dirtyCount ?? ws.dirtyCount ?? 0;
                            return (
                              <button
                                key={key}
                                type="button"
                                data-testid="diff-workspace-option"
                                title={ws.worktreePath}
                                onClick={() => {
                                  setSelectedWorkspaceKey(key);
                                  setSwitcherOpen(false);
                                }}
                                style={{
                                  border: "none",
                                  borderRadius: "var(--radius-sm)",
                                  padding: "5px 7px",
                                  textAlign: "left",
                                  cursor: "pointer",
                                  background: isSelected ? "var(--accent-soft)" : "transparent",
                                  color: "var(--text-primary)",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 2,
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                    {isSelected ? (
                                      <Check size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                                    ) : (
                                      <FolderGit2 size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                                    )}
                                    <span style={{ fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                      {ws.repoName}
                                    </span>
                                    <span className={badge.className} style={{ fontSize: 10, flexShrink: 0 }}>
                                      {badge.label}
                                    </span>
                                  </div>
                                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                      {branchLabel}
                                    </span>
                                    {dirty > 0 && (
                                      <span className="ui-badge ui-badge-warn mono" style={{ fontSize: 10 }}>
                                        {dirty}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="mono" style={{ fontSize: 10, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {ws.worktreePath}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Section 2: Branch Switch / Create */}
                      {targetNodeId && targetWorktreePath && (
                        <div
                          style={{
                            borderTop: "1px solid var(--border-hairline)",
                            paddingTop: 6,
                            display: "flex",
                            flexDirection: "column",
                            gap: 5,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", padding: "0 4px" }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <GitBranch size={11} color="var(--accent-primary)" />
                              <span>切换或新建分支</span>
                            </span>
                            {switchingBranch && <Loader2 size={11} className="animate-spin" />}
                          </div>
                          {localBranches.length > 0 && (
                            <div style={{ maxHeight: 112, overflowY: "auto", display: "flex", flexDirection: "column", gap: 1 }}>
                              {localBranches.map((br) => {
                                const isCurrent = br === liveBranchName;
                                return (
                                  <button
                                    key={br}
                                    type="button"
                                    data-testid="git-ship-branch-option"
                                    data-branch-name={br}
                                    disabled={switchingBranch}
                                    onClick={() => void handleCheckoutBranch(br, false)}
                                    className="mono"
                                    style={{
                                      border: "none",
                                      borderRadius: "var(--radius-sm)",
                                      padding: "4px 7px",
                                      fontSize: 11.5,
                                      textAlign: "left",
                                      cursor: "pointer",
                                      background: isCurrent ? "var(--accent-soft)" : "transparent",
                                      color: isCurrent ? "var(--accent-primary)" : "var(--text-primary)",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      gap: 6,
                                    }}
                                  >
                                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{br}</span>
                                    {isCurrent && <Check size={11.5} style={{ flexShrink: 0 }} />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                            <input
                              type="text"
                              data-testid="git-ship-new-branch-input"
                              className="ui-input mono"
                              style={{ fontSize: 11.5, padding: "4px 7px", height: 26, flex: 1 }}
                              placeholder="新建分支名 (如 feat/foo)"
                              value={newBranchDraft}
                              onChange={(e) => setNewBranchDraft(e.target.value)}
                              {...newBranchIme.compositionProps}
                              onKeyDown={(e) => {
                                if (newBranchIme.isImeEnterOrComposing(e)) return;
                                if (e.key === "Enter" && newBranchDraft.trim()) {
                                  e.preventDefault();
                                  void handleCheckoutBranch(newBranchDraft, true);
                                }
                              }}
                            />
                            <button
                              type="button"
                              data-testid="git-ship-create-branch-btn"
                              className="ui-btn ui-btn-primary ui-btn-xs"
                              disabled={!newBranchDraft.trim() || switchingBranch}
                              onClick={() => void handleCheckoutBranch(newBranchDraft, true)}
                            >
                              <Plus size={11} />
                              <span>新建</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Section 3: Compare Base Ref Selector */}
                      <div
                        style={{
                          borderTop: "1px solid var(--border-hairline)",
                          paddingTop: 6,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 600, color: "var(--text-muted)", flexShrink: 0 }}>
                          <GitCompare size={11} />
                          <span>对比基线</span>
                        </span>
                        <select
                          aria-label="对比基线 Ref"
                          data-testid="diff-base-ref-selector"
                          className="ui-select mono"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            padding: "2px 24px 2px 7px",
                            fontSize: 11,
                            height: 24,
                          }}
                          value={activeBaseRef}
                          onChange={(e) => handleSelectBaseRef(e.target.value)}
                        >
                          {baseRefOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                          <option value={CUSTOM_REF_SENTINEL}>自定义 Ref…</option>
                        </select>
                      </div>

                      {session && (
                        <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 5 }}>
                          <button
                            type="button"
                            data-testid="diff-bind-workspace-btn"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ width: "100%", justifyContent: "flex-start" }}
                            onClick={() => {
                              setSwitcherOpen(false);
                              setBindPanelOpen((v) => !v);
                            }}
                          >
                            <Link2 size={12} />
                            <span>绑定或切换主工作区…</span>
                          </button>
                        </div>
                      )}
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              ) : (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>未绑定工作区</span>
                  {session && (
                    <button
                      type="button"
                      data-testid="diff-bind-workspace-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      onClick={() => setBindPanelOpen((v) => !v)}
                    >
                      <Link2 size={11} />
                      <span>绑定工作区</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Compact Mode Segmented Control + Refresh */}
            {targetWorktreePath && targetNodeId && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <div
                  className="nous-segmented"
                  style={{ display: "inline-flex", flexWrap: "nowrap", gap: 1, padding: 2 }}
                >
                  {(
                    [
                      { id: "working_tree", label: "工作区", title: "工作区实时改动" },
                      {
                        id: "staged",
                        label:
                          (worktreeStatus?.stagedCount ?? 0) > 0
                            ? `暂存(${worktreeStatus?.stagedCount})`
                            : "暂存",
                        title: "已暂存变更 (Staged)",
                      },
                      { id: "vs_base", label: "对比", title: `相对 ${activeBaseRef} 对比` },
                      { id: "commits", label: "提交", title: "分支提交记录" },
                      ...(hasSessionCheckpointsSupport
                        ? [{ id: "checkpoint" as const, label: "快照", title: `每轮快照 (${checkpoints.length})` }]
                        : []),
                    ] as Array<{ id: InspectorDiffMode; label: string; title: string }>
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`diff-mode-${m.id}`}
                      className="nous-segmented-item"
                      data-active={diffMode === m.id ? "true" : "false"}
                      title={m.title}
                      style={{ height: 22, fontSize: 11, padding: "0 6px" }}
                      onClick={() => setDiffMode(m.id)}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                <Tooltip content="刷新 Diff 与工作区状态">
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={handleManualRefreshDiff}
                    aria-label="刷新 Diff"
                    style={{ width: 24, padding: 0 }}
                  >
                    <RefreshCw
                      size={12}
                      className={
                        diffLoading || diffRefreshing || workspacesLoading || commitsLoading
                          ? "animate-spin"
                          : ""
                      }
                    />
                  </button>
                </Tooltip>
              </div>
            )}
          </div>

          {customRefOpen && (
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="text"
                data-testid="diff-custom-ref-input"
                className="ui-input mono"
                style={{ fontSize: 11.5, padding: "4px 8px", flex: 1 }}
                placeholder="输入任意分支、Tag 或 Commit SHA（如 origin/release/v1.0）"
                value={customRefDraft}
                onChange={(e) => setCustomRefDraft(e.target.value)}
                {...customRefIme.compositionProps}
                onKeyDown={(e) => {
                  if (customRefIme.isImeEnterOrComposing(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleApplyCustomRef();
                  } else if (e.key === "Escape") {
                    setCustomRefOpen(false);
                  }
                }}
                autoFocus
              />
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={!customRefDraft.trim()}
                onClick={handleApplyCustomRef}
              >
                应用
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setCustomRefOpen(false)}
              >
                取消
              </button>
            </div>
          )}

          {bindPanelOpen && bindWorkspaceForm}

          {/* Checkpoint range pickers only when actively in checkpoint mode */}
          {targetWorktreePath && targetNodeId && diffMode === "checkpoint" && hasSessionCheckpointsSupport && session && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                fontSize: 11.5,
              }}
            >
              <select
                className="ui-select mono"
                style={{ width: "auto", flex: 1, minWidth: 110, padding: "2px 24px 2px 7px", fontSize: 11, height: 24 }}
                value={fromRef}
                onChange={(e) => {
                  const nextFrom = e.target.value;
                  setFromRef(nextFrom);
                  if (toRef) void loadCheckpointDiff(session.id, nextFrom, toRef, session.worktreePath);
                }}
              >
                <option value="HEAD">HEAD (初始基线)</option>
                {checkpoints.map((cp) => (
                  <option key={cp.refName} value={cp.refName}>
                    Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                  </option>
                ))}
              </select>
              <span style={{ color: "var(--text-faint)" }}>→</span>
              <select
                className="ui-select mono"
                style={{ width: "auto", flex: 1, minWidth: 110, padding: "2px 24px 2px 7px", fontSize: 11, height: 24 }}
                value={toRef}
                onChange={(e) => {
                  const nextTo = e.target.value;
                  setToRef(nextTo);
                  if (fromRef && nextTo) {
                    void loadCheckpointDiff(session.id, fromRef, nextTo, session.worktreePath);
                  }
                }}
              >
                <option value="WORKING_TREE">工作区实时改动</option>
                <option value="HEAD">HEAD (初始基线)</option>
                {checkpoints.map((cp) => (
                  <option key={cp.refName} value={cp.refName}>
                    Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {!targetWorktreePath || !targetNodeId ? (
        <div className="v2-diff-empty-card" data-testid="diff-unbound-empty-state">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <FolderGit2 size={16} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            <strong style={{ fontSize: 13.5, color: "var(--text-primary)" }}>
              尚未绑定 Git 工作区
            </strong>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
            一键选择当前节点已登记的代码仓库即可查看实时 Diff 与每轮快照，或在对话中由 Agent 调用 <code>nous_worktree_create</code> 自动绑定。
          </div>

          {session && (
            <>
              {projectsLoading ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6 }}>
                  <Loader2 size={13} className="animate-spin" />
                  <span>加载节点已登记项目…</span>
                </div>
              ) : projects.length > 0 ? (
                <div className="v2-diff-quick-projects" data-testid="diff-quick-bind-projects">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                    一键绑定当前节点项目 ({projects.length})
                  </div>
                  {projects.slice(0, 6).map((proj) => (
                    <button
                      key={proj.id}
                      type="button"
                      className="v2-diff-project-row"
                      disabled={bindingWorkspace}
                      title={proj.repoPath}
                      onClick={() => void handleBindWorkspace({ projectId: proj.id })}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                        <FolderGit2 size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                        <span style={{ fontSize: 12.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {proj.name}
                        </span>
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                        {proj.defaultBranch || "main"} · 绑定
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => setBindPanelOpen((v) => !v)}
                >
                  <Link2 size={12} />
                  <span>{bindPanelOpen ? "收起手动绑定" : "输入自定义工作目录路径…"}</span>
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          {diffMode === "commits" && (
            <>
              <DiffCommitLogDrawer
                commits={commits}
                totalAhead={commitsTotalAhead}
                baseRef={commitsBaseRef ?? activeBaseRef}
                selectedCommitSha={selectedCommitSha}
                loading={commitsLoading}
                error={commitsError}
                onSelectCommit={(sha) => {
                  setSelectedCommitSha(sha);
                  if (targetNodeId && targetWorktreePath) {
                    void loadCommitDiff(targetNodeId, targetWorktreePath, sha);
                  }
                }}
              />
              {selectedCommitMeta && (
                <div
                  data-testid="diff-selected-commit-banner"
                  style={{
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 11.5,
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <span className="ui-badge ui-badge-accent mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                      {selectedCommitMeta.commitSha.slice(0, 7)}
                    </span>
                    <span
                      style={{
                        fontWeight: 600,
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={selectedCommitMeta.subject}
                    >
                      {selectedCommitMeta.subject}
                    </span>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0, color: "var(--text-muted)" }}>
                    {selectedCommitMeta.authorName && <span>{selectedCommitMeta.authorName}</span>}
                    {selectedCommitMeta.authoredAtMs > 0 && (
                      <span>{formatRelativeCommitTime(selectedCommitMeta.authoredAtMs)}</span>
                    )}
                    {selectedCommitMeta.truncated && (
                      <span className="ui-badge ui-badge-warn" style={{ fontSize: 10 }}>
                        已截断
                      </span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
            <DiffViewerPanel
              rawDiff={rawDiff}
              theme={theme}
              loading={diffLoading}
              refreshing={diffRefreshing}
              error={diffError}
              emptyMessage={emptyDiffMessage}
              mergeBaseOid={diffMode === "vs_base" ? liveDiffMergeBaseOid : null}
              baseRefLabel={
                diffMode === "vs_base"
                  ? (hasManualBaseRefOverride ? activeBaseRef : (resolvedLiveDiffBaseRef || activeBaseRef))
                  : null
              }
              authoritativeStats={diffMode === "checkpoint" ? checkpointDiffStats : null}
              truncated={diffTruncated}
              targetTurnIndex={canRollbackCurrent ? rollbackTargetTurnIndex : null}
              targetRefName={canRollbackCurrent ? toRef : null}
              onRollback={canRollbackCurrent ? handleRollbackToRef : undefined}
              rollingBack={rollingBack}
              reviewSessionId={reviewSessionId}
              reviewHubUrl={hubUrl}
              reviewSessionRunning={reviewSessionRunning}
              reviewContextLabel={reviewContextLabel}
              reviewBranchName={liveBranchName}
              fileStageAction={fileStageAction}
              fileDiscardAction={fileDiscardAction}
              onSendReviewComments={reviewSessionId ? onSendReviewComments : undefined}
            />
          </div>

          {/* Sticky Collapsible Bottom Git Ship Dock (collapsed by default) */}
          <InspectorGitShipBar
            hubUrl={hubUrl}
            nodeId={targetNodeId}
            worktreePath={targetWorktreePath}
            sessionId={reviewSessionId}
            repoName={activeWorkspace?.repoName}
            branchName={liveBranchName}
            baseRef={activeBaseRef}
            worktreeStatus={worktreeStatus}
            availableBranches={activeWorkspace?.availableBaseRefs ?? worktreeStatus?.availableBaseRefs}
            recentCommits={commits}
            onGitMutated={handleManualRefreshDiff}
          />
        </>
      )}
    </div>
  );
}
