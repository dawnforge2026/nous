import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  FolderGit2,
  GitBranch,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import {
  formatCompactNumber,
  formatPlatformShort,
  formatRelativeTime,
  hubFetch,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
} from "../lib/api.js";

interface LiveWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

interface ProjectViewProps {
  hubUrl: string;
  project: ProjectSummary;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  onOpenSession: (sessionId: string) => void;
  onProjectDeleted: () => void;
  onRefresh: () => void;
}

export function ProjectView({
  hubUrl,
  project,
  nodes,
  bots,
  sessions,
  onOpenSession,
  onProjectDeleted,
  onRefresh,
}: ProjectViewProps) {
  const [mode, setMode] = useState<"new_worktree" | "main_checkout">("new_worktree");
  const [botId, setBotId] = useState<string>(
    project.defaultBotId || bots.find((b) => b.defaultNodeId === project.nodeId)?.id || bots[0]?.id || "",
  );
  const [branch, setBranch] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);

  const [liveWorktrees, setLiveWorktrees] = useState<LiveWorktreeEntry[]>([]);
  const [loadingWt, setLoadingWt] = useState(false);

  // Edit project metadata
  const [editBranch, setEditBranch] = useState(project.defaultBranch);
  const [editDefaultBot, setEditDefaultBot] = useState(project.defaultBotId ?? "");
  const [savingProject, setSavingProject] = useState(false);

  const node = nodes.find((n) => n.id === project.nodeId) ?? null;
  const botById = new Map(bots.map((b) => [b.id, b]));
  const projectSessions = sessions.filter((s) => s.projectId === project.id);

  useEffect(() => {
    setEditBranch(project.defaultBranch);
    setEditDefaultBot(project.defaultBotId ?? "");
    setBotId(
      project.defaultBotId || bots.find((b) => b.defaultNodeId === project.nodeId)?.id || bots[0]?.id || "",
    );
  }, [project, bots]);

  async function refreshWorktrees() {
    if (!node || node.status !== "online") {
      setLiveWorktrees([]);
      return;
    }
    setLoadingWt(true);
    try {
      const res = await hubFetch<{ worktrees: LiveWorktreeEntry[] }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(project.nodeId)}/worktrees?repoPath=${encodeURIComponent(project.repoPath)}`,
      );
      setLiveWorktrees(res.worktrees ?? []);
    } catch {
      setLiveWorktrees([]);
    } finally {
      setLoadingWt(false);
    }
  }

  useEffect(() => {
    void refreshWorktrees();
  }, [hubUrl, project.id, project.nodeId, project.repoPath, node?.status]);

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
            source: "desktop",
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
    if (!window.confirm(`确定从项目列表移除 "${project.name}"？（不会删除磁盘上的代码目录）`)) return;
    try {
      await hubFetch(hubUrl, `/api/v1/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
      toast.success("已移除项目注册（本地代码未受影响）");
      onProjectDeleted();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除失败");
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "22px 26px" }}>
      <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
        {/* Project Header */}
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <FolderGit2 size={22} color="var(--accent-teal)" />
              <h1 style={{ margin: 0, fontSize: 20, fontWeight: 650 }}>{project.name}</h1>
              <span className={`ui-badge ${node?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"}`}>
                <span className={`status-dot ${node?.status === "online" ? "online" : "offline"}`} />
                {node ? `${node.name} · ${formatPlatformShort(node.platform)}` : project.nodeId}
              </span>
              <span className="ui-badge mono">
                <GitBranch size={11} /> {project.defaultBranch}
              </span>
            </div>
            <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 5 }}>
              {project.repoPath}
            </div>
          </div>

          <button
            type="button"
            className="ui-btn ui-btn-danger ui-btn-sm"
            onClick={() => void handleRemoveProject()}
            title="仅移除数据库注册，不删除磁盘代码"
          >
            <Trash2 size={13} />
            <span>移除注册</span>
          </button>
        </div>

        {/* One-Click New Worktree Session Card */}
        <form
          onSubmit={(e) => void handleCreateProjectSession(e)}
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
            <strong style={{ fontSize: 14 }}>一键新建项目会话（自动绑定工作目录与每轮 Diff 快照）</strong>
            <div style={{ display: "inline-flex", gap: 4 }}>
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${mode === "new_worktree" ? "ui-btn-primary" : ""}`}
                onClick={() => setMode("new_worktree")}
              >
                新建隔离 Worktree
              </button>
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${mode === "main_checkout" ? "ui-btn-primary" : ""}`}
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
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.defaultModel})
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
                ? `将在 ${project.nodeId} 上自动执行 git worktree add，并启用隔离隐藏 Ref 时光机。`
                : `直接绑定 ${project.repoPath}，无需手填 cwd。`}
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

        {/* Active Worktree Sessions */}
        <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 13.5, fontWeight: 650 }}>项目会话 ({projectSessions.length})</div>
          {projectSessions.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              尚无绑定此项目的会话，点击上方“创建并开聊”立即开始。
            </div>
          ) : (
            projectSessions.map((sess) => (
              <button
                key={sess.id}
                type="button"
                onClick={() => onOpenSession(sess.id)}
                style={{
                  width: "100%",
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 11,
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
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`status-dot ${sess.status === "running" ? "running" : "online"}`} />
                    <strong style={{ fontSize: 13.5 }}>{sess.title || sess.id}</strong>
                    {sess.branchName && (
                      <span className="ui-badge mono">
                        <GitBranch size={10} /> {sess.branchName}
                      </span>
                    )}
                    <span className="ui-badge">{botById.get(sess.botId)?.name ?? sess.botId}</span>
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                    {sess.turnCount} 轮 · {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens
                    {sess.worktreePath ? ` · ${sess.worktreePath}` : ""}
                  </div>
                </div>
                <span style={{ fontSize: 12, color: "var(--text-faint)", flexShrink: 0 }}>
                  {formatRelativeTime(sess.updatedAt)}
                </span>
              </button>
            ))
          )}
        </section>

        {/* Live Git Worktrees on Node */}
        <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 13.5, fontWeight: 650 }}>节点实时 Git Worktrees ({liveWorktrees.length})</span>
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
          {liveWorktrees.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
              {node?.status === "online" ? "暂无检测到额外 Worktree" : "目标节点当前离线，无法实时枚举 Worktree"}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {liveWorktrees.map((wt) => (
                <div
                  key={wt.path}
                  style={{
                    padding: "8px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    fontSize: 12,
                  }}
                >
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {wt.path}
                  </span>
                  <span className="mono" style={{ color: "var(--text-muted)", flexShrink: 0 }}>
                    {wt.branch?.replace("refs/heads/", "") || "detached"} {wt.head ? `· ${wt.head.slice(0, 7)}` : ""}
                  </span>
                </div>
              ))}
            </div>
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
  );
}
