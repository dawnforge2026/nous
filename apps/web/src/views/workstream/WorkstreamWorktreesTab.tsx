import { memo, useMemo } from "react";
import {
  AlertTriangle,
  FolderGit2,
  GitBranch,
  GitCompare,
  MessageSquarePlus,
  RefreshCw,
  Terminal,
} from "lucide-react";
import {
  classifyWorktreeHealth,
  formatNodeDisplay,
  type NodeSummary,
  type ProjectSummary,
  type WorkstreamArchivePreview,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../../lib/api.js";
import type { InspectorOpenContext } from "../../components/ConversationStage.js";
import type { InspectorTab } from "../../components/RightInspector.js";

export interface WorkstreamWorktreesTabProps {
  worktrees: WorktreeRecord[];
  projects: ProjectSummary[];
  nodes: NodeSummary[];
  isArchived: boolean;
  archivePreview: WorkstreamArchivePreview | null;
  loadingPreview: boolean;
  previewError: string | null;
  onRefreshHealth: () => void;
  onReuseWorktree: (wt: WorktreeRecord) => void;
  onOpenProject: (projectId: string) => void;
  onOpenInspector?: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
}

export const WorkstreamWorktreesTab = memo(function WorkstreamWorktreesTab({
  worktrees,
  projects,
  nodes,
  isArchived,
  archivePreview,
  loadingPreview,
  previewError,
  onRefreshHealth,
  onReuseWorktree,
  onOpenProject,
  onOpenInspector,
}: WorkstreamWorktreesTabProps) {
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const healthByWorktreeId = useMemo(() => {
    const map = new Map<string, WorkstreamWorktreeHealth>();
    for (const item of archivePreview?.worktrees ?? []) {
      map.set(item.worktree.id, item);
    }
    return map;
  }, [archivePreview]);

  return (
    <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 14 }}>跨节点 / 跨仓 Worktrees 台账 ({worktrees.length})</strong>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            自动登记本事项下各端新建或挂载的 Git Worktree，支持一键实时健康探测与复用。
          </div>
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-sm"
          disabled={loadingPreview}
          onClick={onRefreshHealth}
        >
          <RefreshCw size={13} className={loadingPreview ? "animate-spin" : ""} />
          <span>{loadingPreview ? "探测中..." : "刷新实时状态"}</span>
        </button>
      </div>

      {previewError && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 9,
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 12.5,
          }}
        >
          实时状态探测失败：{previewError}
        </div>
      )}

      {worktrees.length === 0 ? (
        <div
          style={{
            padding: "40px 20px",
            borderRadius: 12,
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: 13,
          }}
        >
          本事项尚未登记跨仓 Worktree。在「阶段会话」中选择代码仓库并创建 Worktree 后将自动汇总至此。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {worktrees.map((wt) => {
            const proj = wt.projectId ? projectById.get(wt.projectId) ?? null : null;
            const node = nodeById.get(wt.nodeId) ?? null;
            const healthItem = healthByWorktreeId.get(wt.id);
            const healthDisplay = healthItem ? classifyWorktreeHealth(healthItem) : null;
            const nodeOnline = healthItem ? healthItem.nodeOnline : node?.status === "online";

            return (
              <div
                key={wt.id}
                style={{
                  border: `1px solid ${healthDisplay?.requiresForce ? "var(--status-danger)" : "var(--border-hairline)"}`,
                  borderRadius: 11,
                  padding: "12px 14px",
                  background: "var(--bg-surface)",
                  opacity: wt.status === "cleaned" ? 0.65 : 1,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0, flex: "1 1 280px", display: "flex", flexDirection: "column", gap: 5 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {proj ? (
                        <button
                          type="button"
                          className="ui-badge"
                          style={{ border: "none", cursor: "pointer" }}
                          onClick={() => onOpenProject(proj.id)}
                        >
                          <FolderGit2 size={10} color="var(--accent-teal)" />
                          <span>{proj.name}</span>
                        </button>
                      ) : (
                        <span className="ui-badge mono">
                          <FolderGit2 size={10} /> {wt.repoPath.split(/[\\/]/).pop() || wt.repoPath}
                        </span>
                      )}

                      <span className={`ui-badge ${nodeOnline ? "ui-badge-ok" : "ui-badge-warn"}`}>
                        <span className={`status-dot ${nodeOnline ? "online" : "offline"}`} />
                        {node ? formatNodeDisplay(node) : wt.nodeId}
                      </span>

                      <span className="ui-badge mono">
                        <GitBranch size={10} /> {wt.branch}
                        {wt.baseRef ? ` ← ${wt.baseRef}` : ""}
                      </span>

                      {healthDisplay ? (
                        <span className={`ui-badge ${healthDisplay.badgeClass}`}>{healthDisplay.label}</span>
                      ) : (
                        <span className="ui-badge">
                          {wt.status === "cleaned" ? "已清理" : wt.status === "archived" ? "已归档" : "活跃"}
                        </span>
                      )}
                    </div>

                    <div
                      className="mono"
                      style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}
                    >
                      {wt.worktreePath}
                    </div>

                    {healthDisplay && (healthDisplay.requiresForce || healthDisplay.kind === "offline") && (
                      <div
                        style={{
                          fontSize: 12,
                          color:
                            healthDisplay.kind === "offline"
                              ? "var(--status-warn)"
                              : "var(--status-danger)",
                          display: "flex",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                        <span>{healthDisplay.detail}</span>
                      </div>
                    )}
                  </div>

                  {wt.status !== "cleaned" && (
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                      {!isArchived && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-xs"
                          onClick={() => onReuseWorktree(wt)}
                          title="复用该 Worktree 发起新阶段会话（如修 Bug / 补充提交）"
                        >
                          <MessageSquarePlus size={12} />
                          <span>复用开聊</span>
                        </button>
                      )}
                      {onOpenInspector && nodeOnline && (
                        <>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            onClick={() =>
                              onOpenInspector("diff", {
                                nodeId: wt.nodeId,
                                worktreePath: wt.worktreePath,
                                diffMode: "working_tree",
                              })
                            }
                          >
                            <GitCompare size={12} /> Diff
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            onClick={() =>
                              onOpenInspector("terminal", {
                                nodeId: wt.nodeId,
                                worktreePath: wt.worktreePath,
                              })
                            }
                          >
                            <Terminal size={12} /> 终端
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
