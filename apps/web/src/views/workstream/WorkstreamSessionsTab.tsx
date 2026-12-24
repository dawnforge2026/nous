import { memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Bot, GitBranch, MessageSquarePlus, Plus, X } from "lucide-react";
import {
  formatCompactNumber,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionContextMode,
  type SessionSummary,
  type WorktreeRecord,
} from "../../lib/api.js";
import { isTauriDesktop } from "../../lib/tauri-bridge.js";
import {
  sessionStatusMeta,
  type LiveProjectWorktreeEntry,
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
  pendingOpenComposer?: boolean;
  onConsumeOpenComposer?: () => void;
  pendingReuseIntent?: WorkstreamReuseWorktreeIntent | null;
  onConsumeReuseIntent?: () => void;
  onOpenSession: (sessionId: string) => void;
  onRefresh: () => void;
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
  pendingOpenComposer,
  onConsumeOpenComposer,
  pendingReuseIntent,
  onConsumeReuseIntent,
  onOpenSession,
  onRefresh,
}: WorkstreamSessionsTabProps) {
  const [stageFilter, setStageFilter] = useState<string>("__all__");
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

  const stageStats = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    for (const s of sessions) {
      const tag = s.stageTag?.trim();
      if (tag) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      } else {
        untagged += 1;
      }
    }
    return { tags: [...counts.entries()], untagged };
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    if (stageFilter === "__all__") return sorted;
    if (stageFilter === "__untagged__") return sorted.filter((s) => !s.stageTag?.trim());
    return sorted.filter((s) => s.stageTag?.trim() === stageFilter);
  }, [sessions, stageFilter]);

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
            label: `${wt.branch} · 本事项记录 (${wt.worktreePath})`,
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
        setSessProjectId(chosenBot.defaultProjectId);
      }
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
      toast.success("已创建事项阶段会话");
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
    <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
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
                  projectManuallyPickedRef.current = true;
                  setSessProjectId(e.target.value);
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

      {/* Stage Filter Bar */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`ui-btn ui-btn-xs ${stageFilter === "__all__" ? "ui-btn-primary" : ""}`}
            onClick={() => setStageFilter("__all__")}
          >
            全部 ({sessions.length})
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

      {/* Session Cards */}
      {filteredSessions.length === 0 ? (
        <div
          style={{
            padding: "36px 20px",
            borderRadius: 12,
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: 13,
          }}
        >
          当前筛选下暂无关联会话。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {filteredSessions.map((sess) => {
            const sBot = botById.get(sess.botId);
            const statusInfo = sessionStatusMeta(sess.status);
            const titleText = getSessionDisplayTitle(sess, sBot?.name);
            return (
              <div
                key={sess.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpenSession(sess.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpenSession(sess.id);
                  }
                }}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 11,
                  padding: "11px 14px",
                  background: "var(--bg-surface)",
                  opacity: sess.archived ? 0.68 : 1,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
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
                    {sess.stageTag && (
                      <span className="ui-badge ui-badge-accent">{sess.stageTag}</span>
                    )}
                    {sess.contextMode === "minimal" && (
                      <span className="ui-badge ui-badge-warn">minimal</span>
                    )}
                    {sess.branchName && (
                      <span className="ui-badge mono">
                        <GitBranch size={10} /> {sess.branchName}
                      </span>
                    )}
                    {statusInfo.label && (
                      <span className={`ui-badge ${statusInfo.badgeClass ?? ""}`}>{statusInfo.label}</span>
                    )}
                    {sess.archived && <span className="ui-badge">已归档</span>}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                    {sess.turnCount} 轮 ·{" "}
                    {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens ·{" "}
                    <span className="mono">{sess.model}</span> · {formatRelativeTime(sess.updatedAt)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
