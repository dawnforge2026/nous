import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCompare,
  Layers,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamSummary,
  type WorktreeLiveDiffResponse,
  type WorktreeStatus,
} from "../lib/api.js";
import { macDragRegionProps } from "../lib/platform.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  getSessionStatusMeta,
} from "../lib/rollover-chains.js";
import { isTauriDesktop } from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import { DiffViewerPanel } from "../components/DiffViewerPanel.js";
import type { InspectorTab } from "../components/RightInspector.js";

interface LiveWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

export interface ProjectViewProps {
  hubUrl: string;
  theme?: "light" | "dark";
  project: ProjectSummary;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  /** Optional list of Workstreams for binding new Project sessions directly to an active Workstream. */
  workstreams?: WorkstreamSummary[];
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onOpenSession: (sessionId: string) => void;
  onOpenInspector?: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onProjectDeleted: () => void;
  onRefresh: () => void;
}

type LiveDiffMode = "working_tree" | "staged" | "vs_base";

function normalizePathTail(p: string): string {
  return p.replace(/[\\/]+$/, "");
}

/**
 * Resolves the active Bot selection for a Project without clobbering a valid
 * user-selected Bot when `bots` refreshes or project defaults are updated.
 */
export function resolveProjectFallbackBotId(
  currentBotId: string,
  defaultBotId: string | null | undefined,
  nodeId: string,
  bots: readonly Pick<BotSummary, "id" | "defaultNodeId">[],
): string {
  if (currentBotId && bots.some((b) => b.id === currentBotId)) {
    return currentBotId;
  }
  if (defaultBotId && (bots.length === 0 || bots.some((b) => b.id === defaultBotId))) {
    return defaultBotId;
  }
  return bots.find((b) => b.defaultNodeId === nodeId)?.id || bots[0]?.id || "";
}

/**
 * Computes the deduplicated dirty file count (matching `working_tree` live diff which
 * includes tracked edits + untracked non-ignored files without double-counting `MM` files).
 */
function getUnifiedWorktreeDirtyCount(st?: WorktreeStatus): number {
  if (!st || st.clean) return 0;
  if (Array.isArray(st.files) && st.files.length > 0) {
    return st.files.length;
  }
  return st.stagedCount + st.unstagedCount + st.untrackedCount;
}

export function ProjectView({
  hubUrl,
  theme = "light",
  project,
  nodes,
  bots,
  sessions,
  workstreams = [],
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenSession,
  onOpenInspector,
  onProjectDeleted,
  onRefresh,
}: ProjectViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [mode, setMode] = useState<"new_worktree" | "main_checkout">("new_worktree");
  const [botId, setBotId] = useState<string>(
    project.defaultBotId || bots.find((b) => b.defaultNodeId === project.nodeId)?.id || bots[0]?.id || "",
  );
  const [workstreamId, setWorkstreamId] = useState<string>("");
  const [branch, setBranch] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);

  const [liveWorktrees, setLiveWorktrees] = useState<LiveWorktreeEntry[]>([]);
  const [worktreeStatuses, setWorktreeStatuses] = useState<Record<string, WorktreeStatus>>({});
  const [loadingWt, setLoadingWt] = useState(true);
  const [worktreesError, setWorktreesError] = useState<string | null>(null);
  const [attachingWtPath, setAttachingWtPath] = useState<string | null>(null);
  const [removingWtPath, setRemovingWtPath] = useState<string | null>(null);

  // Embedded live Diff section defaults to collapsed (bounded 320px when expanded) so sessions remain visible above the fold (PR-C-6)
  const [diffPanelOpen, setDiffPanelOpen] = useState(false);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string>(project.repoPath);
  const [liveDiffMode, setLiveDiffMode] = useState<LiveDiffMode>("working_tree");
  const [liveDiffText, setLiveDiffText] = useState<string>("");
  const [liveDiffMergeBaseOid, setLiveDiffMergeBaseOid] = useState<string | null>(null);
  const [liveDiffLoading, setLiveDiffLoading] = useState(false);
  const [liveDiffError, setLiveDiffError] = useState<string | null>(null);

  // Edit project metadata
  const [editBranch, setEditBranch] = useState(project.defaultBranch);
  const [editDefaultBot, setEditDefaultBot] = useState(project.defaultBotId ?? "");
  const [savingProject, setSavingProject] = useState(false);

  const wtReqSeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);
  const diffSectionRef = useRef<HTMLElement | null>(null);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const defaultBotIdRef = useRef(project.defaultBotId);
  defaultBotIdRef.current = project.defaultBotId;
  const prevProjectIdentityRef = useRef<string>(`${project.id}\0${project.repoPath}\0${project.nodeId}`);

  const node = nodes.find((n) => n.id === project.nodeId) ?? null;
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeWorkstreams = useMemo(
    () => workstreams.filter((w) => w.status === "active"),
    [workstreams],
  );
  const projectSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.projectId === project.id && !s.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [sessions, project.id],
  );
  const foldedProjectSessions = useMemo(
    () => filterActiveFoldedChains(foldRolloverChains(projectSessions)),
    [projectSessions],
  );

  // Group bots: matching project node first, other nodes second
  const sameNodeBots = useMemo(
    () => bots.filter((b) => b.defaultNodeId === project.nodeId),
    [bots, project.nodeId],
  );
  const otherNodeBots = useMemo(
    () => bots.filter((b) => b.defaultNodeId !== project.nodeId),
    [bots, project.nodeId],
  );

  // 1. Project identity reset: only wipe worktrees, open diff, and workstream when switching project identity
  useEffect(() => {
    const nextIdentity = `${project.id}\0${project.repoPath}\0${project.nodeId}`;
    if (prevProjectIdentityRef.current === nextIdentity) return;
    prevProjectIdentityRef.current = nextIdentity;
    wtReqSeqRef.current += 1;
    diffReqSeqRef.current += 1;
    setWorkstreamId("");
    setLiveWorktrees([]);
    setWorktreeStatuses({});
    setSelectedDiffPath(project.repoPath);
    setLiveDiffText("");
    setLiveDiffMergeBaseOid(null);
    setLiveDiffError(null);
    setDiffPanelOpen(false);
    setBotId(resolveProjectFallbackBotId("", defaultBotIdRef.current, project.nodeId, botsRef.current));
  }, [project.id, project.repoPath, project.nodeId]);

  // 2. Project metadata sync: update editable default fields without wiping loaded worktrees or open Diff
  useEffect(() => {
    setEditBranch(project.defaultBranch);
    setEditDefaultBot(project.defaultBotId ?? "");
  }, [project.id, project.defaultBranch, project.defaultBotId]);

  // 3. Fallback botId sync: only re-pick default botId when current selection is empty or missing from bots
  useEffect(() => {
    setBotId((prev) => resolveProjectFallbackBotId(prev, project.defaultBotId, project.nodeId, bots));
  }, [project.id, project.defaultBotId, project.nodeId, bots]);

  const loadWorktreeLiveDiff = useCallback(
    async (targetPath: string, diffMode: LiveDiffMode) => {
      if (!node || node.status !== "online" || !targetPath) {
        setLiveDiffText("");
        setLiveDiffMergeBaseOid(null);
        setLiveDiffError(null);
        return;
      }
      const seq = ++diffReqSeqRef.current;
      setLiveDiffLoading(true);
      setLiveDiffError(null);
      try {
        const qs = new URLSearchParams({
          worktreePath: targetPath,
          mode: diffMode,
        });
        if (diffMode === "vs_base" && project.defaultBranch) {
          qs.set("base", project.defaultBranch);
        }
        const res = await hubFetch<WorktreeLiveDiffResponse>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(project.nodeId)}/worktrees/live-diff?${qs.toString()}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        setLiveDiffText(res.diff ?? "");
        setLiveDiffMergeBaseOid(res.mergeBaseOid ?? null);
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        setLiveDiffText("");
        setLiveDiffMergeBaseOid(null);
        setLiveDiffError(err instanceof Error ? err.message : "读取工作区 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setLiveDiffLoading(false);
        }
      }
    },
    [hubUrl, project.nodeId, project.defaultBranch, node?.status],
  );

  const refreshWorktrees = useCallback(async () => {
    const seq = ++wtReqSeqRef.current;
    if (!node || node.status !== "online") {
      setLiveWorktrees([]);
      setWorktreeStatuses({});
      setWorktreesError(null);
      setLoadingWt(false);
      return;
    }
    setLoadingWt(true);
    setWorktreesError(null);
    try {
      const res = await hubFetch<{ worktrees: LiveWorktreeEntry[] }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(project.nodeId)}/worktrees?repoPath=${encodeURIComponent(project.repoPath)}`,
      );
      if (seq !== wtReqSeqRef.current) return;
      const list = res.worktrees ?? [];
      setLiveWorktrees(list);
      setLoadingWt(false);

      // Fetch live status badges for each worktree in parallel batches (max 6 concurrent)
      const batchSize = 6;
      for (let i = 0; i < Math.min(list.length, 30); i += batchSize) {
        const slice = list.slice(i, i + batchSize);
        const results = await Promise.all(
          slice.map(async (wt) => {
            try {
              const st = await hubFetch<WorktreeStatus>(
                hubUrl,
                `/api/v1/nodes/${encodeURIComponent(project.nodeId)}/worktrees/status?worktreePath=${encodeURIComponent(wt.path)}`,
              );
              return [wt.path, st] as const;
            } catch {
              return null;
            }
          }),
        );
        if (seq !== wtReqSeqRef.current) return;
        setWorktreeStatuses((prev) => {
          const next = { ...prev };
          for (const item of results) {
            if (item) next[item[0]] = item[1];
          }
          return next;
        });
      }
    } catch (err) {
      if (seq !== wtReqSeqRef.current) return;
      setLiveWorktrees([]);
      setWorktreesError(err instanceof Error ? err.message : "加载节点 Git Worktree 列表失败");
      setLoadingWt(false);
    }
  }, [hubUrl, project.nodeId, project.repoPath, node?.status]);

  useEffect(() => {
    void refreshWorktrees();
  }, [refreshWorktrees]);

  useEffect(() => {
    if (diffPanelOpen && selectedDiffPath) {
      void loadWorktreeLiveDiff(selectedDiffPath, liveDiffMode);
    }
  }, [diffPanelOpen, selectedDiffPath, liveDiffMode, loadWorktreeLiveDiff]);

  const clientSource = isTauriDesktop() ? "desktop" : "web";

  async function handleCreateProjectSession(e: React.FormEvent) {
    e.preventDefault();
    if (!botId) {
      toast.error("请先选择一个负责此项目的 Bot");
      return;
    }
    setCreating(true);
    try {
      const res = await hubFetch<{ session: SessionSummary }>(
        hubUrl,
        `/api/v1/projects/${encodeURIComponent(project.id)}/sessions`,
        {
          method: "POST",
          body: JSON.stringify({
            mode,
            botId,
            branch: branch.trim() || undefined,
            baseRef: project.defaultBranch,
            title: title.trim() || undefined,
            workstreamId: workstreamId || undefined,
            source: clientSource,
          }),
        },
      );
      setBranch("");
      setTitle("");
      toast.success(mode === "new_worktree" ? "已创建隔离 Git Worktree 会话" : "已创建主检出目录会话");
      onRefresh();
      onOpenSession(res.session.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建项目会话失败");
    } finally {
      setCreating(false);
    }
  }

  // Attach an existing worktree directly to a new chat session (P0-09)
  async function handleAttachExistingWorktree(wt: LiveWorktreeEntry) {
    if (!botId) {
      toast.error("请先在上方选择一个负责此项目的 Bot");
      return;
    }
    setAttachingWtPath(wt.path);
    try {
      const res = await hubFetch<{ session: SessionSummary }>(
        hubUrl,
        `/api/v1/projects/${encodeURIComponent(project.id)}/sessions`,
        {
          method: "POST",
          body: JSON.stringify({
            mode: "existing_worktree",
            worktreePath: wt.path,
            botId,
            workstreamId: workstreamId || undefined,
            source: clientSource,
          }),
        },
      );
      toast.success(`已在 Worktree (${wt.branch?.replace("refs/heads/", "") || "detached"}) 创建会话`);
      onRefresh();
      onOpenSession(res.session.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "接管 Worktree 开聊失败");
    } finally {
      setAttachingWtPath(null);
    }
  }

  // Safely clean up a non-main worktree with dirty status warning (P0-09, P0-01)
  async function handleRemoveWorktree(wt: LiveWorktreeEntry) {
    const st = worktreeStatuses[wt.path];
    const dirtyCount = getUnifiedWorktreeDirtyCount(st);
    const isDirty = Boolean(st && !st.clean);
    const branchLabel = st?.branch || wt.branch?.replace("refs/heads/", "") || "detached";

    const ok = await confirm({
      title: `清理 Worktree (${branchLabel})？`,
      description: isDirty
        ? `警告：该 Worktree 包含 ${dirtyCount} 个未提交/未跟踪文件（已暂存 ${st!.stagedCount} · 未暂存 ${st!.unstagedCount} · 未跟踪 ${st!.untrackedCount}）。确认清理将执行强制删除并永久丢弃这些未提交更改！`
        : "将调用 git worktree remove 移除该工作目录（不会删除 Git 仓库主体及已提交分支）。",
      detail: wt.path,
      confirmLabel: isDirty ? "强制清理 Worktree" : "确认清理",
      variant: "danger",
    });
    if (!ok) return;

    setRemovingWtPath(wt.path);
    try {
      await hubFetch(hubUrl, `/api/v1/nodes/${encodeURIComponent(project.nodeId)}/worktrees`, {
        method: "DELETE",
        body: JSON.stringify({
          repoPath: project.repoPath,
          worktreePath: wt.path,
          force: isDirty,
        }),
      });
      toast.success(`已清理 Worktree：${branchLabel}`);
      if (normalizePathTail(selectedDiffPath) === normalizePathTail(wt.path)) {
        setSelectedDiffPath(project.repoPath);
      }
      await refreshWorktrees();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清理 Worktree 失败");
    } finally {
      setRemovingWtPath(null);
    }
  }

  async function handleSaveProject(e: React.FormEvent) {
    e.preventDefault();
    setSavingProject(true);
    try {
      await hubFetch(hubUrl, `/api/v1/projects/${encodeURIComponent(project.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          defaultBranch: editBranch.trim() || "main",
          defaultBotId: editDefaultBot || null,
        }),
      });
      toast.success("已更新项目默认设置");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存项目失败");
    } finally {
      setSavingProject(false);
    }
  }

  async function handleRemoveProject() {
    const ok = await confirm({
      title: `移除项目 "${project.name}"？`,
      description: "仅从 Nous 项目列表中移除注册记录，不会删除磁盘上的本地代码目录或 Git 仓库。",
      detail: project.repoPath,
      confirmLabel: "确认移除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await hubFetch(hubUrl, `/api/v1/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
      toast.success("已移除项目注册（本地代码未受影响）");
      // onProjectDeleted already routes away and refreshes projects (no duplicate refreshProjects() call)
      onProjectDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除失败");
    }
  }

  const normalizedRepoPath = normalizePathTail(project.repoPath);
  const mainStatus = worktreeStatuses[project.repoPath];
  const selectedDiffStatus = worktreeStatuses[selectedDiffPath];
  const selectedDiffDirtyCount = getUnifiedWorktreeDirtyCount(selectedDiffStatus);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar divider (PR-C-1, PR-A-P0-6, FE-P1-3) */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <FolderGit2 size={17} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            title={project.name}
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            {project.name}
          </h1>
          <span
            className={`ui-badge ${node?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            <span className={`status-dot ${node?.status === "online" ? "online" : "offline"}`} />
            {node ? formatNodeDisplay(node) : project.nodeId}
          </span>
          <span className="ui-badge mono nous-topbar-secondary-badge" style={{ flexShrink: 0 }}>
            <GitBranch size={11} /> {mainStatus?.branch || project.defaultBranch}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {onOpenInspector && (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              title="在右侧抽屉打开 Diff"
              aria-label="抽屉 Diff"
              onClick={() =>
                onOpenInspector("diff", {
                  nodeId: project.nodeId,
                  worktreePath: selectedDiffPath,
                  diffMode: liveDiffMode,
                })
              }
              disabled={node?.status !== "online"}
            >
              <GitCompare size={13} />
              <span className="nous-topbar-btn-label">抽屉 Diff</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-sm"
            onClick={() => void handleRemoveProject()}
            title="仅移除数据库注册，不删除磁盘代码"
            aria-label="移除注册"
          >
            <Trash2 size={13} />
            <span className="nous-topbar-btn-label">移除注册</span>
          </button>
        </div>
      </header>

      {/* Mobile-only compact meta strip for node & branch badges (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${node?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"}`}>
          <span className={`status-dot ${node?.status === "online" ? "online" : "offline"}`} />
          {node ? formatNodeDisplay(node) : project.nodeId}
        </span>
        <span className="ui-badge mono">
          <GitBranch size={11} /> {mainStatus?.branch || project.defaultBranch}
        </span>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 24px 28px" }}>
        <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
          {/* Repo Path Subtitle */}
          <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)", wordBreak: "break-all" }}>
            {project.repoPath}
          </div>

          {/* One-Click New Worktree Session Card */}
          <form
            onSubmit={(e) => void handleCreateProjectSession(e)}
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md)",
              padding: 16,
              background: "var(--bg-sidebar)",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 14 }}>一键新建项目会话（自动绑定工作目录与每轮 Diff 快照）</strong>
              <div className="nous-segmented" style={{ display: "inline-flex", gap: 2 }}>
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={mode === "new_worktree" ? "true" : "false"}
                  onClick={() => setMode("new_worktree")}
                >
                  新建隔离 Worktree
                </button>
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={mode === "main_checkout" ? "true" : "false"}
                  onClick={() => setMode("main_checkout")}
                >
                  主检出目录
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
              <div>
                <label style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)", marginBottom: 4 }}>
                  指派 Bot
                </label>
                <select className="ui-select" value={botId} onChange={(e) => setBotId(e.target.value)}>
                  {sameNodeBots.length > 0 && (
                    <optgroup label="同节点 Bot (推荐)">
                      {sameNodeBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.defaultModel})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {otherNodeBots.length > 0 && (
                    <optgroup label="其他节点 Bot">
                      {otherNodeBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.defaultModel})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)", marginBottom: 4 }}>
                  归属需求（可选）
                </label>
                <select
                  aria-label="归属需求（可选）"
                  className="ui-select"
                  value={workstreamId}
                  onChange={(e) => setWorkstreamId(e.target.value)}
                >
                  <option value="">不归属需求（独立会话）</option>
                  {activeWorkstreams.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)", marginBottom: 4 }}>
                  任务标题（可选）
                </label>
                <input
                  className="ui-input"
                  placeholder="如：修复快照上传回归"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              {mode === "new_worktree" && (
                <div>
                  <label style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)", marginBottom: 4 }}>
                    新分支名（留空自动生成）
                  </label>
                  <input
                    className="ui-input mono"
                    placeholder={`feat/xxx (基于 ${project.defaultBranch})`}
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </div>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {mode === "new_worktree"
                  ? `将在 ${node?.name ?? project.nodeId} 上自动执行 git worktree add，并启用隔离隐藏 Ref 时光机。`
                  : `直接绑定 ${project.repoPath} 当前检出分支，无需手填 cwd。`}
              </span>
              <button
                id="create-worktree-session-btn"
                type="submit"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={creating || (mode === "new_worktree" && node?.status !== "online")}
              >
                <Plus size={14} />
                <span>{creating ? "准备 Worktree 中..." : "创建并开聊"}</span>
              </button>
            </div>
          </form>

          {/* Live Git Worktrees on Node — Unified Dirty Count, Secondary Chat CTA & Ghost Cleanup */}
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 13.5, fontWeight: 650 }}>
                节点实时 Git Worktrees ({liveWorktrees.length})
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void refreshWorktrees()}
                disabled={loadingWt}
              >
                <RefreshCw size={12} className={loadingWt ? "animate-spin" : ""} />
                <span>刷新</span>
              </button>
            </div>

            {loadingWt ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="nous-skeleton" style={{ height: 48, borderRadius: "var(--radius-md)" }} />
                <div className="nous-skeleton" style={{ height: 48, borderRadius: "var(--radius-md)" }} />
              </div>
            ) : worktreesError ? (
              <div
                role="alert"
                data-testid="project-worktrees-error"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                }}
              >
                <span>加载节点 Worktree 失败：{worktreesError}</span>
                <button
                  type="button"
                  data-testid="project-worktrees-retry-btn"
                  className="ui-btn ui-btn-xs"
                  onClick={() => void refreshWorktrees()}
                >
                  重试
                </button>
              </div>
            ) : liveWorktrees.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                {node?.status === "online" ? "暂无检测到 Worktree" : "目标节点当前离线，无法实时枚举 Worktree"}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {liveWorktrees.map((wt) => {
                  const isMain = normalizePathTail(wt.path) === normalizedRepoPath;
                  const st = worktreeStatuses[wt.path];
                  const branchName = st?.branch || wt.branch?.replace("refs/heads/", "") || "detached";
                  const dirtyCount = getUnifiedWorktreeDirtyCount(st);
                  const isSelectedForDiff = normalizePathTail(selectedDiffPath) === normalizePathTail(wt.path);

                  return (
                    <div
                      key={wt.path}
                      style={{
                        padding: "9px 12px",
                        borderRadius: "var(--radius-md)",
                        border: `1px solid ${isSelectedForDiff && diffPanelOpen ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                        background: "var(--bg-surface)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        flexWrap: "wrap",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 280px", display: "flex", flexDirection: "column", gap: 4 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="ui-badge mono">
                            <GitBranch size={10} /> {branchName}
                          </span>
                          {isMain && <span className="ui-badge ui-badge-accent">主目录</span>}
                          {wt.head && (
                            <span className="mono" style={{ fontSize: 11, color: "var(--text-faint)" }}>
                              {wt.head.slice(0, 7)}
                            </span>
                          )}
                          {st && (
                            <>
                              {st.clean || dirtyCount === 0 ? (
                                <span className="ui-badge ui-badge-ok">干净</span>
                              ) : (
                                <span
                                  className="ui-badge ui-badge-warn mono"
                                  title={`总计 ${dirtyCount} 个变更文件（已暂存 ${st.stagedCount} · 未暂存 ${st.unstagedCount} · 未跟踪 ${st.untrackedCount}），与「未提交改动」实时 Diff 口径一致`}
                                >
                                  {dirtyCount} 改动
                                  {st.untrackedCount > 0 ? ` (含 ${st.untrackedCount} 未跟踪)` : ""}
                                </span>
                              )}
                              {(st.ahead > 0 || st.behind > 0) && (
                                <span className="ui-badge mono">
                                  {st.ahead > 0 ? `↑${st.ahead}` : ""}
                                  {st.ahead > 0 && st.behind > 0 ? " " : ""}
                                  {st.behind > 0 ? `↓${st.behind}` : ""}
                                </span>
                              )}
                            </>
                          )}
                        </div>
                        <span
                          className="mono"
                          title={wt.path}
                          style={{
                            fontSize: 11.5,
                            color: "var(--text-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            display: "block",
                          }}
                        >
                          {wt.path}
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", flexShrink: 0 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          disabled={attachingWtPath === wt.path || !botId}
                          onClick={() => void handleAttachExistingWorktree(wt)}
                          title="直接接管此 Worktree 开启新对话"
                        >
                          <MessageSquarePlus size={12} />
                          <span>{attachingWtPath === wt.path ? "创建中..." : "在此开聊"}</span>
                        </button>

                        <button
                          type="button"
                          className={`ui-btn ui-btn-xs ${isSelectedForDiff && diffPanelOpen ? "ui-btn-ok" : ""}`}
                          onClick={() => {
                            setSelectedDiffPath(wt.path);
                            setDiffPanelOpen(true);
                            window.requestAnimationFrame(() => {
                              diffSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                            });
                          }}
                          title="查看此 Worktree 实时未提交变更（含未跟踪文件）"
                        >
                          <GitCompare size={12} />
                          <span>实时 Diff</span>
                        </button>

                        {!isMain && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                            disabled={removingWtPath === wt.path}
                            onClick={() => void handleRemoveWorktree(wt)}
                            title="清理此 Worktree"
                          >
                            <Trash2 size={12} />
                            <span>{removingWtPath === wt.path ? "清理中..." : "清理"}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Embedded Toggleable Live Diff Panel — Default Collapsed + Bounded 320px Height (PR-C-6) */}
          <section
            ref={diffSectionRef}
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md)",
              background: "var(--bg-surface)",
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div
              style={{
                padding: "9px 14px",
                borderBottom: diffPanelOpen ? "1px solid var(--border-hairline)" : "none",
                background: "var(--bg-sidebar)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                <GitCompare size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <strong style={{ fontSize: 13.5 }}>工作区实时 Diff</strong>
                {selectedDiffStatus && selectedDiffDirtyCount > 0 && (
                  <span className="ui-badge ui-badge-warn mono">
                    {selectedDiffDirtyCount} 改动
                    {selectedDiffStatus.untrackedCount > 0
                      ? ` · ${selectedDiffStatus.untrackedCount} 未跟踪`
                      : ""}
                  </span>
                )}
                <span
                  className="mono"
                  title={selectedDiffPath}
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    maxWidth: 300,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {selectedDiffPath}
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <div className="nous-segmented" style={{ display: "inline-flex", gap: 2 }}>
                  {(
                    [
                      { id: "working_tree", label: "未提交改动" },
                      { id: "staged", label: "已暂存" },
                      { id: "vs_base", label: `相对 ${project.defaultBranch}` },
                    ] as Array<{ id: LiveDiffMode; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="nous-segmented-item"
                      data-active={liveDiffMode === item.id ? "true" : "false"}
                      style={{ fontSize: 11.5, padding: "3px 8px" }}
                      onClick={() => {
                        setLiveDiffMode(item.id);
                        setDiffPanelOpen(true);
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {diffPanelOpen && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={() => void loadWorktreeLiveDiff(selectedDiffPath, liveDiffMode)}
                    disabled={liveDiffLoading || node?.status !== "online"}
                    title="刷新实时 Diff"
                    aria-label="刷新实时 Diff"
                  >
                    <RefreshCw size={12} className={liveDiffLoading ? "animate-spin" : ""} />
                  </button>
                )}

                {onOpenInspector && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() =>
                      onOpenInspector("diff", {
                        nodeId: project.nodeId,
                        worktreePath: selectedDiffPath,
                        diffMode: liveDiffMode,
                      })
                    }
                    title="在右侧抽屉打开 Diff"
                    aria-label="在右侧抽屉打开 Diff"
                  >
                    <ExternalLink size={12} />
                  </button>
                )}

                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setDiffPanelOpen((v) => !v)}
                >
                  {diffPanelOpen ? "收起" : "展开 Diff"}
                </button>
              </div>
            </div>

            {diffPanelOpen && (
              <div style={{ height: 320, overflow: "hidden", display: "flex", flexDirection: "column", minHeight: 0 }}>
                {node?.status !== "online" ? (
                  <div style={{ padding: 18, fontSize: 12.5, color: "var(--text-muted)" }}>
                    目标节点当前离线，无法读取实时 Diff。
                  </div>
                ) : (
                  <DiffViewerPanel
                    rawDiff={liveDiffText}
                    mergeBaseOid={liveDiffMode === "vs_base" ? liveDiffMergeBaseOid : null}
                    theme={theme}
                    loading={liveDiffLoading}
                    error={liveDiffError}
                    emptyMessage={
                      liveDiffMode === "working_tree"
                        ? "当前 Worktree 干净，暂无未提交改动或未跟踪文件。"
                        : liveDiffMode === "staged"
                          ? "暂存区暂无已暂存变更。"
                          : `相对基线分支 ${project.defaultBranch} 暂无差异。`
                    }
                  />
                )}
              </div>
            )}
          </section>

          {/* Folded Project Sessions — Protocol-aligned status dots (NEVER green for closed!) */}
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 13.5, fontWeight: 650 }}>
              项目会话 ({foldedProjectSessions.length})
            </div>
            {foldedProjectSessions.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                尚无绑定此项目的会话，点击上方“创建并开聊”或任意 Worktree 的「在此开聊」立即开始。
              </div>
            ) : (
              foldedProjectSessions.map((chain) => {
                const sess = chain.latest;
                const statusMeta = getSessionStatusMeta(sess.status);
                const sessBot = botById.get(sess.botId);
                return (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => onOpenSession(sess.id)}
                    style={{
                      width: "100%",
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      padding: "11px 14px",
                      background: "var(--bg-surface)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      cursor: "pointer",
                      textAlign: "left",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className={`status-dot ${statusMeta.dotClass}`} title={statusMeta.label} />
                        <strong
                          style={{
                            fontSize: 13.5,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {getSessionDisplayTitle(sess, sessBot?.name)}
                        </strong>
                        {statusMeta.status !== "idle" && (
                          <span className={`ui-badge ${statusMeta.badgeClass}`}>
                            {statusMeta.label}
                          </span>
                        )}
                        {chain.segmentCount > 1 && (
                          <span
                            className="ui-badge mono"
                            title={`已自动折叠 ${chain.segmentCount} 段滚新会话`}
                          >
                            <Layers size={10} />
                            <span>{chain.segmentCount} 段</span>
                          </span>
                        )}
                        {sess.branchName && (
                          <span className="ui-badge mono">
                            <GitBranch size={10} /> {sess.branchName}
                          </span>
                        )}
                        <span className="ui-badge">{sessBot?.name ?? sess.botId}</span>
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          marginTop: 3,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {sess.turnCount} 轮 · {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens
                        {sess.worktreePath ? ` · ${sess.worktreePath}` : ""}
                      </div>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--text-faint)", flexShrink: 0 }}>
                      {formatRelativeTime(sess.updatedAt)}
                    </span>
                  </button>
                );
              })
            )}
          </section>

          {/* Default Project Settings */}
          <form
            onSubmit={(e) => void handleSaveProject(e)}
            style={{
              borderTop: "1px solid var(--border-hairline)",
              paddingTop: 16,
              display: "flex",
              alignItems: "flex-end",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <div style={{ flex: 1, minWidth: 160 }}>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认基线分支</label>
              <input className="ui-input mono" value={editBranch} onChange={(e) => setEditBranch(e.target.value)} />
            </div>
            <div style={{ flex: 1, minWidth: 180 }}>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认负责 Bot</label>
              <select className="ui-select" value={editDefaultBot} onChange={(e) => setEditDefaultBot(e.target.value)}>
                <option value="">自动匹配节点 Bot</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="ui-btn ui-btn-sm" disabled={savingProject}>
              <Save size={13} />
              <span>保存项目默认项</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
