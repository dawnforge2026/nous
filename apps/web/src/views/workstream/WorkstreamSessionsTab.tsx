import { memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Bot,
  CheckCircle2,
  GitBranch,
  Layers,
  LayoutGrid,
  List,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Plus,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  getSessionDisplayTitle,
  hubFetch,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type NodeSummary,
  type PendingApprovalRecord,
  type ProjectSummary,
  type SessionContextMode,
  type SessionSummary,
  type WorktreeRecord,
} from "../../lib/api.js";
import { formatRelativeTime } from "../../lib/rollover-chains.js";
import { isTauriDesktop } from "../../lib/tauri-bridge.js";
import {
  buildWorkstreamLogicalTasks,
  type LiveProjectWorktreeEntry,
  type WorkstreamLogicalTask,
  type WorkstreamReuseWorktreeIntent,
} from "./helpers.js";

export interface WorkstreamSessionsTabProps {
  hubUrl: string;
  workstreamId: string;
  coordinatorBotId?: string | null;
  isArchived: boolean;
  sessions: SessionSummary[];
  worktrees: WorktreeRecord[];
  bots: BotSummary[];
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  /** Optional global pending approvals list for chain-level L2 jump badges (PR-B-2). */
  pendingApprovals?: PendingApprovalRecord[];
  /** Optional jump handler to NeedsYou inbox when clicking an approval badge. */
  onNavigateNeedsYou?: () => void;
  pendingOpenComposer?: boolean;
  onConsumeOpenComposer?: () => void;
  pendingReuseIntent?: WorkstreamReuseWorktreeIntent | null;
  onConsumeReuseIntent?: () => void;
  onOpenSession: (sessionId: string) => void;
  onRefresh: () => void;
}

function botAvatarInitial(name: string): string {
  const clean = name.trim();
  if (!clean) return "B";
  return [...clean][0]!.toUpperCase();
}

export const WorkstreamSessionsTab = memo(function WorkstreamSessionsTab({
  hubUrl,
  workstreamId,
  coordinatorBotId,
  isArchived,
  sessions,
  worktrees,
  bots,
  nodes,
  projects,
  pendingApprovals,
  onNavigateNeedsYou,
  pendingOpenComposer,
  onConsumeOpenComposer,
  pendingReuseIntent,
  onConsumeReuseIntent,
  onOpenSession,
  onRefresh,
}: WorkstreamSessionsTabProps) {
  const [stageFilter, setStageFilter] = useState<string>("__all__");
  const [viewMode, setViewMode] = useState<"cards" | "list">("cards");
  const [newSessionFormOpen, setNewSessionFormOpen] = useState<boolean>(
    () => Boolean(pendingOpenComposer || pendingReuseIntent),
  );
  const [sessBotId, setSessBotId] = useState<string>(
    () => pendingReuseIntent?.botId || coordinatorBotId || bots[0]?.id || "",
  );
  const [sessTitle, setSessTitle] = useState("");
  const [sessStageTag, setSessStageTag] = useState<string>(() => (pendingReuseIntent ? "修Bug" : ""));
  const [sessContextMode, setSessContextMode] = useState<SessionContextMode>("standard");
  const [sessProjectId, setSessProjectId] = useState<string>(() => pendingReuseIntent?.projectId || "");
  const [sessWorktreeMode, setSessWorktreeMode] = useState<
    "new_worktree" | "existing_worktree" | "main_checkout"
  >(() => (pendingReuseIntent ? "existing_worktree" : "new_worktree"));
  const [sessBranch, setSessBranch] = useState("");
  const [sessBaseRef, setSessBaseRef] = useState("");
  const [sessWorktreePath, setSessWorktreePath] = useState<string>(
    () => pendingReuseIntent?.worktree.worktreePath ?? "",
  );
  const [liveProjectWorktrees, setLiveProjectWorktrees] = useState<LiveProjectWorktreeEntry[]>([]);
  const [creatingSession, setCreatingSession] = useState(false);

  const projectManuallyPickedRef = useRef<boolean>(Boolean(pendingReuseIntent?.projectId));
  const consumedReuseNonceRef = useRef<number | null>(null);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  // Fill default Bot when coordinatorBotId / bots finish loading
  useEffect(() => {
    setSessBotId((prev) => prev || coordinatorBotId || bots[0]?.id || "");
  }, [coordinatorBotId, bots]);

  // Consume topbar "新建阶段会话" open-composer request
  useEffect(() => {
    if (!pendingOpenComposer) return;
    setNewSessionFormOpen(true);
    onConsumeOpenComposer?.();
  }, [pendingOpenComposer, onConsumeOpenComposer]);

  // Consume "复用开聊" worktree reuse intent (including auto-matched Bot on target nodeId)
  useEffect(() => {
    if (!pendingReuseIntent) return;
    if (consumedReuseNonceRef.current === pendingReuseIntent.nonce) return;
    consumedReuseNonceRef.current = pendingReuseIntent.nonce;

    setNewSessionFormOpen(true);
    if (pendingReuseIntent.botId) {
      setSessBotId(pendingReuseIntent.botId);
    }
    if (pendingReuseIntent.projectId) {
      projectManuallyPickedRef.current = true;
      setSessProjectId(pendingReuseIntent.projectId);
    }
    setSessWorktreeMode("existing_worktree");
    setSessWorktreePath(pendingReuseIntent.worktree.worktreePath);
    setSessStageTag((prev) => prev || "修Bug");
    onConsumeReuseIntent?.();
  }, [pendingReuseIntent, onConsumeReuseIntent]);

  const selectedSessionProject = useMemo(
    () => (sessProjectId ? projectById.get(sessProjectId) ?? null : null),
    [sessProjectId, projectById],
  );

  useEffect(() => {
    if (selectedSessionProject) {
      setSessBaseRef(selectedSessionProject.defaultBranch || "main");
    } else {
      setSessBaseRef("");
    }
  }, [selectedSessionProject?.id, selectedSessionProject?.defaultBranch]);

  // Load live project worktrees when user picks `existing_worktree` mode
  useEffect(() => {
    if (!newSessionFormOpen || !selectedSessionProject || sessWorktreeMode !== "existing_worktree") {
      setLiveProjectWorktrees([]);
      return;
    }
    const pNode = nodeById.get(selectedSessionProject.nodeId);
    if (!pNode || pNode.status !== "online") {
      setLiveProjectWorktrees([]);
      return;
    }
    let cancelled = false;
    void hubFetch<{ worktrees: LiveProjectWorktreeEntry[] }>(
      hubUrl,
      `/api/v1/nodes/${encodeURIComponent(selectedSessionProject.nodeId)}/worktrees?repoPath=${encodeURIComponent(selectedSessionProject.repoPath)}`,
    )
      .then((res) => {
        if (!cancelled) setLiveProjectWorktrees(res.worktrees ?? []);
      })
      .catch(() => {
        if (!cancelled) setLiveProjectWorktrees([]);
      });
    return () => {
      cancelled = true;
    };
  }, [hubUrl, newSessionFormOpen, selectedSessionProject, sessWorktreeMode, nodeById]);

  // Fold rollover chains `[S1 -> S2 -> ... -> Sk]` into 1 logical task entry each (PR-A-P0-3 & PR-B-2)
  const logicalTasks = useMemo<WorkstreamLogicalTask[]>(
    () => buildWorkstreamLogicalTasks(sessions, pendingApprovals),
    [sessions, pendingApprovals],
  );

  const overviewSummary = useMemo(() => {
    let running = 0;
    let awaitingApprovals = 0;
    let activePlanCount = 0;
    for (const task of logicalTasks) {
      if (task.latest.status === "running" || task.latest.status === "checkpointing") {
        running += 1;
      }
      awaitingApprovals += task.pendingApprovals.length;
      if (task.planSummary && !task.planSummary.allCompleted) {
        activePlanCount += 1;
      }
    }
    return { running, awaitingApprovals, activePlanCount };
  }, [logicalTasks]);

  const stageStats = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    for (const task of logicalTasks) {
      const tag = task.stageTag?.trim();
      if (tag) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      } else {
        untagged += 1;
      }
    }
    return { tags: [...counts.entries()], untagged };
  }, [logicalTasks]);

  const filteredTasks = useMemo(() => {
    if (stageFilter === "__all__") return logicalTasks;
    if (stageFilter === "__untagged__") return logicalTasks.filter((t) => !t.stageTag?.trim());
    return logicalTasks.filter((t) => t.stageTag?.trim() === stageFilter);
  }, [logicalTasks, stageFilter]);

  const existingWorktreeChoices = useMemo(() => {
    if (!selectedSessionProject) return [] as Array<{ path: string; label: string; fromWorkstream: boolean }>;
    const seen = new Set<string>();
    const out: Array<{ path: string; label: string; fromWorkstream: boolean }> = [];
    for (const wt of worktrees) {
      if (wt.status === "cleaned") continue;
      if (
        wt.projectId === selectedSessionProject.id ||
        (wt.nodeId === selectedSessionProject.nodeId && wt.repoPath === selectedSessionProject.repoPath)
      ) {
        if (!seen.has(wt.worktreePath)) {
          seen.add(wt.worktreePath);
          out.push({
            path: wt.worktreePath,
            label: `${wt.branch} · 本需求记录 (${wt.worktreePath})`,
            fromWorkstream: true,
          });
        }
      }
    }
    for (const live of liveProjectWorktrees) {
      if (!seen.has(live.path)) {
        seen.add(live.path);
        const br = live.branch?.replace(/^refs\/heads\//, "") || "detached";
        out.push({
          path: live.path,
          label: `${br} · 节点实时 (${live.path})`,
          fromWorkstream: false,
        });
      }
    }
    return out;
  }, [selectedSessionProject, worktrees, liveProjectWorktrees]);

  function handleSelectSessionBot(nextBotId: string) {
    setSessBotId(nextBotId);
    if (!projectManuallyPickedRef.current) {
      const chosenBot = botById.get(nextBotId);
      if (chosenBot?.defaultProjectId && projectById.has(chosenBot.defaultProjectId)) {
        if (chosenBot.defaultProjectId !== sessProjectId) {
          setSessWorktreePath("");
        }
        setSessProjectId(chosenBot.defaultProjectId);
      }
    }
  }

  function handleJumpApproval(task: WorkstreamLogicalTask, e: React.MouseEvent) {
    e.stopPropagation();
    if (onNavigateNeedsYou) {
      onNavigateNeedsYou();
    } else if (task.pendingApprovals[0]) {
      onOpenSession(task.pendingApprovals[0].sessionId);
    } else {
      onOpenSession(task.latest.id);
    }
  }

  async function handleCreateStagedSession(e: React.FormEvent) {
    e.preventDefault();
    if (isArchived) return;
    const targetBotId = sessBotId || coordinatorBotId || bots[0]?.id || "";
    if (!targetBotId) {
      toast.error("请先创建一个 Bot 再发起阶段会话");
      return;
    }
    if (sessProjectId && sessWorktreeMode === "existing_worktree" && !sessWorktreePath.trim()) {
      toast.error("请选择或填写要复用的 Worktree 路径");
      return;
    }
    setCreatingSession(true);
    try {
      const body: Record<string, unknown> = {
        botId: targetBotId,
        contextMode: sessContextMode,
        source: isTauriDesktop() ? "desktop" : "web",
      };
      if (sessTitle.trim()) body.title = sessTitle.trim();
      if (sessStageTag.trim()) body.stageTag = sessStageTag.trim();
      if (sessProjectId) {
        body.projectId = sessProjectId;
        body.mode = sessWorktreeMode;
        if (sessWorktreeMode === "new_worktree") {
          if (sessBranch.trim()) body.branch = sessBranch.trim();
          if (sessBaseRef.trim()) body.baseRef = sessBaseRef.trim();
        } else if (sessWorktreeMode === "existing_worktree") {
          body.worktreePath = sessWorktreePath.trim();
        }
      }

      const res = await hubFetch<{ session: SessionSummary }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      );
      toast.success("已创建需求阶段会话");
      setSessTitle("");
      setSessBranch("");
      setNewSessionFormOpen(false);
      onRefresh();
      onOpenSession(res.session.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建阶段会话失败");
    } finally {
      setCreatingSession(false);
    }
  }

  return (
    <div
      data-testid="workstream-sessions-view"
      style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}
    >
      {/* Inline New Staged Session Composer */}
      {!isArchived && (newSessionFormOpen || sessions.length === 0) && (
        <form
          onSubmit={(e) => void handleCreateStagedSession(e)}
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 16,
            background: "var(--bg-sidebar)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 14 }}>新建阶段会话</strong>
            {sessions.length > 0 && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setNewSessionFormOpen(false)}
              >
                <X size={13} /> 收起
              </button>
            )}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 190px), 1fr))", gap: 10 }}>
            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>指派 Bot</label>
              <select
                className="ui-select"
                value={sessBotId}
                onChange={(e) => handleSelectSessionBot(e.target.value)}
              >
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.defaultModel})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                阶段标签（可选）
              </label>
              <input
                className="ui-input"
                placeholder="如：调研 / 方案 / 开发 / 修Bug / Review"
                value={sessStageTag}
                onChange={(e) => setSessStageTag(e.target.value)}
              />
            </div>

            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                会话标题（可选）
              </label>
              <input
                className="ui-input"
                placeholder="留空自动按首条消息命名"
                value={sessTitle}
                onChange={(e) => setSessTitle(e.target.value)}
              />
            </div>
          </div>

          {/* Quick Stage Chips + Context Mode */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>快捷阶段：</span>
              {WORKSTREAM_STAGE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`ui-btn ui-btn-xs ${sessStageTag === preset ? "ui-btn-primary" : ""}`}
                  onClick={() => {
                    setSessStageTag(preset);
                    if (preset === "Review") {
                      setSessContextMode("minimal");
                    }
                  }}
                >
                  {preset}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>上下文模式：</span>
              <div className="nous-segmented">
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={sessContextMode === "standard"}
                  style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
                  onClick={() => setSessContextMode("standard")}
                >
                  standard 标准
                </button>
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={sessContextMode === "minimal"}
                  style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
                  onClick={() => setSessContextMode("minimal")}
                  title="仅注入目标首段与按需文档目录，减少确认偏误（适合独立 Review）"
                >
                  minimal 极简视角
                </button>
              </div>
            </div>
          </div>

          {/* Optional Project & Worktree Mode */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 10 }}>
            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                绑定代码仓库（可选）
              </label>
              <select
                className="ui-select"
                value={sessProjectId}
                onChange={(e) => {
                  const nextProjectId = e.target.value;
                  projectManuallyPickedRef.current = true;
                  if (nextProjectId !== sessProjectId) {
                    setSessWorktreePath("");
                  }
                  setSessProjectId(nextProjectId);
                }}
              >
                <option value="">不绑定仓库（纯对话 / 协调）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.defaultBranch} · {p.nodeId})
                  </option>
                ))}
              </select>
            </div>

            {sessProjectId && (
              <div>
                <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>工作目录模式</label>
                <select
                  className="ui-select"
                  value={sessWorktreeMode}
                  onChange={(e) =>
                    setSessWorktreeMode(
                      e.target.value as "new_worktree" | "existing_worktree" | "main_checkout",
                    )
                  }
                >
                  <option value="new_worktree">新建隔离 Worktree</option>
                  <option value="existing_worktree">复用已有 Worktree（适合修 Bug / 续作）</option>
                  <option value="main_checkout">直接使用主检出目录</option>
                </select>
              </div>
            )}

            {sessProjectId && sessWorktreeMode === "new_worktree" && (
              <div>
                <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                  新分支名（留空自动生成）
                </label>
                <input
                  className="ui-input mono"
                  placeholder={`基于 ${sessBaseRef || selectedSessionProject?.defaultBranch || "main"}`}
                  value={sessBranch}
                  onChange={(e) => setSessBranch(e.target.value)}
                />
              </div>
            )}

            {sessProjectId && sessWorktreeMode === "existing_worktree" && (
              <div>
                <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                  选择或输入 Worktree 路径
                </label>
                {existingWorktreeChoices.length > 0 && (
                  <select
                    className="ui-select mono"
                    style={{ marginBottom: 6 }}
                    value={
                      existingWorktreeChoices.some((c) => c.path === sessWorktreePath) ? sessWorktreePath : ""
                    }
                    onChange={(e) => {
                      if (e.target.value) setSessWorktreePath(e.target.value);
                    }}
                  >
                    <option value="">-- 从已有 Worktree 选择 --</option>
                    {existingWorktreeChoices.map((c) => (
                      <option key={c.path} value={c.path}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  className="ui-input mono"
                  placeholder="/path/to/.nous-worktrees/..."
                  value={sessWorktreePath}
                  onChange={(e) => setSessWorktreePath(e.target.value)}
                />
              </div>
            )}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="submit"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={creatingSession || bots.length === 0}
            >
              <MessageSquarePlus size={14} />
              <span>{creatingSession ? "创建中..." : "创建并进入会话"}</span>
            </button>
          </div>
        </form>
      )}

      {/* Unified Logical Session Summary, Stage Filter & View Toggle Bar */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {logicalTasks.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
              <Layers size={15} color="var(--accent-primary)" />
              <strong style={{ fontSize: 13.5 }}>逻辑任务会话 ({logicalTasks.length})</strong>
              {overviewSummary.running > 0 && (
                <span className="ui-badge ui-badge-accent" style={{ fontVariantNumeric: "tabular-nums" }}>
                  执行中 {overviewSummary.running}
                </span>
              )}
              {overviewSummary.awaitingApprovals > 0 && (
                <button
                  type="button"
                  className="ui-badge ui-badge-warn"
                  style={{ border: "none", cursor: "pointer", fontVariantNumeric: "tabular-nums" }}
                  onClick={() => {
                    if (onNavigateNeedsYou) {
                      onNavigateNeedsYou();
                    } else {
                      const first = logicalTasks.find((t) => t.pendingApprovals.length > 0);
                      if (first) onOpenSession(first.pendingApprovals[0]?.sessionId ?? first.latest.id);
                    }
                  }}
                >
                  <ShieldAlert size={11} />
                  <span>待你审批 ({overviewSummary.awaitingApprovals})</span>
                </button>
              )}
            </div>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              已按滚新链自动折叠 · 点击直达最新对话段
            </span>
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${stageFilter === "__all__" ? "ui-btn-primary" : ""}`}
              onClick={() => setStageFilter("__all__")}
            >
              全部 ({logicalTasks.length})
            </button>
            {stageStats.tags.map(([tag, count]) => (
              <button
                key={tag}
                type="button"
                className={`ui-btn ui-btn-xs ${stageFilter === tag ? "ui-btn-primary" : ""}`}
                onClick={() => setStageFilter(tag)}
              >
                {tag} ({count})
              </button>
            ))}
            {stageStats.untagged > 0 && stageStats.tags.length > 0 && (
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${stageFilter === "__untagged__" ? "ui-btn-primary" : ""}`}
                onClick={() => setStageFilter("__untagged__")}
              >
                未标记 ({stageStats.untagged})
              </button>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {logicalTasks.length > 0 && (
              <div className="nous-segmented" role="group" aria-label="会话视图切换">
                <button
                  type="button"
                  data-testid="workstream-sessions-view-cards"
                  className="nous-segmented-item"
                  data-active={viewMode === "cards" ? "true" : "false"}
                  aria-pressed={viewMode === "cards"}
                  style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                  onClick={() => setViewMode("cards")}
                  title="卡片视图"
                >
                  <LayoutGrid size={12} />
                  <span>卡片</span>
                </button>
                <button
                  type="button"
                  data-testid="workstream-sessions-view-list"
                  className="nous-segmented-item"
                  data-active={viewMode === "list" ? "true" : "false"}
                  aria-pressed={viewMode === "list"}
                  style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                  onClick={() => setViewMode("list")}
                  title="列表视图"
                >
                  <List size={12} />
                  <span>列表</span>
                </button>
              </div>
            )}

            {!isArchived && !newSessionFormOpen && sessions.length > 0 && (
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-xs"
                onClick={() => setNewSessionFormOpen(true)}
              >
                <Plus size={12} /> 新建阶段会话
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Unified Folded Logical Sessions (each logical task rendered once) */}
      {filteredTasks.length === 0 ? (
        <div
          style={{
            padding: "36px 20px",
            borderRadius: "var(--radius-md, 10px)",
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: 13,
          }}
        >
          当前筛选下暂无关联会话。
        </div>
      ) : viewMode === "cards" ? (
        <div
          data-testid="workstream-sessions-grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))",
            gap: 10,
          }}
        >
          {filteredTasks.map((task) => {
            const sess = task.latest;
            const sBot = botById.get(sess.botId);
            const botName = sBot?.name ?? sess.botId;
            const statusInfo = task.statusMeta;
            const titleText = getSessionDisplayTitle(sess, sBot?.name);
            const plan = task.planSummary;
            const activeStep = plan?.currentEntry
              ? plan.currentEntry.activeForm?.trim() || plan.currentEntry.content
              : "";

            return (
              <div
                key={task.chain.rootId}
                data-testid={`workstream-logical-session-${task.chain.rootId}`}
                style={{
                  border: `1px solid ${task.pendingApprovals.length > 0 ? "var(--status-warn)" : "var(--border-hairline)"}`,
                  borderRadius: "var(--radius-md, 10px)",
                  padding: "11px 13px",
                  background: task.pendingApprovals.length > 0 ? "var(--status-warn-bg)" : "var(--bg-surface)",
                  opacity: sess.archived || statusInfo.isTerminal ? 0.78 : 1,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  minWidth: 0,
                }}
              >
                <button
                  type="button"
                  onClick={() => onOpenSession(sess.id)}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    margin: 0,
                    width: "100%",
                    minWidth: 0,
                    cursor: "pointer",
                    textAlign: "left",
                    color: "inherit",
                    fontFamily: "inherit",
                    display: "flex",
                    flexDirection: "column",
                    gap: 7,
                  }}
                >
                  {/* Top row: Bot avatar + name + stage + latest status */}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span
                        aria-hidden="true"
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 999,
                          background: "var(--accent-soft)",
                          color: "var(--accent-primary)",
                          fontSize: 11,
                          fontWeight: 700,
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                        }}
                      >
                        {botAvatarInitial(botName)}
                      </span>
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          color: "var(--text-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={botName}
                      >
                        {botName}
                      </span>
                      {task.stageTag && (
                        <span className="ui-badge ui-badge-accent" style={{ flexShrink: 0 }}>
                          {task.stageTag}
                        </span>
                      )}
                    </div>
                    <span className={`ui-badge ${statusInfo.badgeClass}`} style={{ flexShrink: 0 }}>
                      <span className={`status-dot ${statusInfo.dotClass}`} />
                      <span>{statusInfo.shortLabel}</span>
                    </span>
                  </div>

                  {/* Logical task title */}
                  <div
                    title={titleText}
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--text-primary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {titleText}
                  </div>

                  {/* Micro Plan Bar progress */}
                  {plan && (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11,
                          color: plan.allCompleted ? "var(--status-ok)" : "var(--text-secondary)",
                          minWidth: 0,
                        }}
                      >
                        {plan.allCompleted ? (
                          <CheckCircle2 size={11} style={{ flexShrink: 0 }} />
                        ) : sess.status === "running" || plan.inProgress > 0 ? (
                          <Loader2 size={11} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
                        ) : (
                          <ListChecks size={11} style={{ flexShrink: 0 }} />
                        )}
                        <span className="mono" style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                          {plan.badgeText}
                        </span>
                        {activeStep && !plan.allCompleted && (
                          <span
                            title={activeStep}
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              color: "var(--text-muted)",
                            }}
                          >
                            · {activeStep}
                          </span>
                        )}
                      </span>
                      <div className="nous-plan-progress-track" style={{ width: 52 }} aria-hidden="true">
                        <div
                          className="nous-plan-progress-fill"
                          style={{
                            width: `${plan.pct}%`,
                            background: plan.allCompleted ? "var(--status-ok)" : "var(--accent-primary)",
                          }}
                        />
                      </div>
                    </div>
                  )}

                  {/* Meta line: turns · tokens · model */}
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {task.totalTurns} 轮 · {formatCompactNumber(task.totalTokens)} tokens ·{" "}
                    <span className="mono">{sess.model}</span>
                  </div>
                </button>

                {/* Footer: branch + segment count + badges + approval jump pill + relative time */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap", marginTop: "auto" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flexWrap: "wrap" }}>
                    {task.branchName && (
                      <span
                        className="ui-badge mono"
                        title={task.branchName}
                        style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        <GitBranch size={10} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{task.branchName}</span>
                      </span>
                    )}
                    {task.segmentCount > 1 && (
                      <span
                        className="ui-badge"
                        title={`已折叠 ${task.segmentCount} 段滚新会话`}
                        style={{ fontVariantNumeric: "tabular-nums" }}
                      >
                        {task.segmentCount} 段
                      </span>
                    )}
                    {sess.contextMode === "minimal" && (
                      <span className="ui-badge ui-badge-warn">minimal</span>
                    )}
                    {sess.archived && <span className="ui-badge">已归档</span>}
                    {task.pendingApprovals.length > 0 && (
                      <button
                        type="button"
                        className="ui-badge ui-badge-warn"
                        style={{ border: "none", cursor: "pointer", fontVariantNumeric: "tabular-nums" }}
                        onClick={(e) => handleJumpApproval(task, e)}
                      >
                        <ShieldAlert size={10} />
                        <span>待你审批 ({task.pendingApprovals.length})</span>
                      </button>
                    )}
                  </div>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                    {formatRelativeTime(sess.updatedAt)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div
          data-testid="workstream-sessions-list"
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          {filteredTasks.map((task) => {
            const sess = task.latest;
            const sBot = botById.get(sess.botId);
            const statusInfo = task.statusMeta;
            const titleText = getSessionDisplayTitle(sess, sBot?.name);
            const plan = task.planSummary;

            return (
              <div
                key={task.chain.rootId}
                data-testid={`workstream-logical-session-${task.chain.rootId}`}
                style={{
                  border: `1px solid ${task.pendingApprovals.length > 0 ? "var(--status-warn)" : "var(--border-hairline)"}`,
                  borderRadius: "var(--radius-md, 10px)",
                  padding: "11px 14px",
                  background: "var(--bg-surface)",
                  opacity: sess.archived || statusInfo.isTerminal ? 0.72 : 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <button
                  type="button"
                  onClick={() => onOpenSession(sess.id)}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    margin: 0,
                    minWidth: 0,
                    flex: 1,
                    cursor: "pointer",
                    textAlign: "left",
                    color: "inherit",
                    fontFamily: "inherit",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <span className={`status-dot ${statusInfo.dotClass}`} />
                    <strong
                      style={{
                        fontSize: 13.5,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {titleText}
                    </strong>
                    <span className="ui-badge">
                      <Bot size={10} /> {sBot?.name ?? sess.botId}
                    </span>
                    {task.stageTag && (
                      <span className="ui-badge ui-badge-accent">{task.stageTag}</span>
                    )}
                    {task.segmentCount > 1 && (
                      <span
                        className="ui-badge"
                        title={`该逻辑任务包含 ${task.segmentCount} 段滚新会话，点击打开最新段`}
                        style={{ fontVariantNumeric: "tabular-nums" }}
                      >
                        {task.segmentCount} 段
                      </span>
                    )}
                    {plan && (
                      <span
                        className={`ui-badge mono ${plan.allCompleted ? "ui-badge-ok" : "ui-badge-accent"}`}
                        title={`微步骤进度：已完成 ${plan.completed}/${plan.total}`}
                        style={{ fontVariantNumeric: "tabular-nums" }}
                      >
                        <ListChecks size={10} /> {plan.badgeText}
                      </span>
                    )}
                    {sess.contextMode === "minimal" && (
                      <span className="ui-badge ui-badge-warn">minimal</span>
                    )}
                    {task.branchName && (
                      <span className="ui-badge mono">
                        <GitBranch size={10} /> {task.branchName}
                      </span>
                    )}
                    <span className={`ui-badge ${statusInfo.badgeClass}`}>{statusInfo.label}</span>
                    {sess.archived && <span className="ui-badge">已归档</span>}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                    {task.totalTurns} 轮 ·{" "}
                    {formatCompactNumber(task.totalTokens)} tokens ·{" "}
                    <span className="mono">{sess.model}</span> · {formatRelativeTime(sess.updatedAt)}
                  </div>
                </button>
                {task.pendingApprovals.length > 0 && (
                  <button
                    type="button"
                    className="ui-badge ui-badge-warn"
                    style={{ border: "none", cursor: "pointer", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}
                    onClick={(e) => handleJumpApproval(task, e)}
                  >
                    <ShieldAlert size={10} />
                    <span>待你审批 ({task.pendingApprovals.length})</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
