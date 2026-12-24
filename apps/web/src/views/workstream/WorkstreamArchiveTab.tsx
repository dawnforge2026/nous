import { memo, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  GitBranch,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  classifyWorktreeHealth,
  formatNodeDisplay,
  formatRelativeTime,
  hubFetch,
  utf8ByteLength,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  type NodeSummary,
  type WorkstreamArchivePreview,
  type WorkstreamArchiveResult,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../../lib/api.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.js";
import { byteMeterColor } from "./helpers.js";

export interface WorkstreamArchiveTabProps {
  hubUrl: string;
  workstream: WorkstreamRecord;
  worktrees: WorktreeRecord[];
  nodes: NodeSummary[];
  theme: "light" | "dark";
  archivePreview: WorkstreamArchivePreview | null;
  loadingPreview: boolean;
  previewError: string | null;
  selectedRemoveIds: ReadonlySet<string>;
  confirmedForceIds: ReadonlySet<string>;
  reopening: boolean;
  onToggleRemoveWorktree: (item: WorkstreamWorktreeHealth) => void | Promise<void>;
  onSelectAllSafeWorktrees: () => void;
  onRefreshPreview: () => void;
  onReopen: (restoreSessions: boolean) => void | Promise<void>;
  onArchived: () => Promise<void>;
  onDeleted: () => void;
  onRefresh: () => void;
}

export const WorkstreamArchiveTab = memo(function WorkstreamArchiveTab({
  hubUrl,
  workstream,
  worktrees,
  nodes,
  theme,
  archivePreview,
  loadingPreview,
  previewError,
  selectedRemoveIds,
  confirmedForceIds,
  reopening,
  onToggleRemoveWorktree,
  onSelectAllSafeWorktrees,
  onRefreshPreview,
  onReopen,
  onArchived,
  onDeleted,
  onRefresh,
}: WorkstreamArchiveTabProps) {
  const confirm = useConfirm();
  const isArchived = workstream.status === "archived";

  const [closureSummaryDraft, setClosureSummaryDraft] = useState(
    () => archivePreview?.suggestedClosureSummary ?? "",
  );
  const [closureEdited, setClosureEdited] = useState(false);
  const [closeSessions, setCloseSessions] = useState(true);
  const [cancelRunningSessions, setCancelRunningSessions] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [reopenRestoreSessions, setReopenRestoreSessions] = useState(true);
  const [deletingWorkstream, setDeletingWorkstream] = useState(false);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const closureBytes = useMemo(() => utf8ByteLength(closureSummaryDraft), [closureSummaryDraft]);

  // Populate auto-generated closure summary when preview arrives and user hasn't typed yet
  useEffect(() => {
    if (!archivePreview) return;
    setClosureSummaryDraft((prev) =>
      !closureEdited && !prev.trim() ? archivePreview.suggestedClosureSummary : prev,
    );
  }, [archivePreview, closureEdited]);

  async function handleArchiveSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isArchived) return;
    if (closureBytes > WORKSTREAM_CLOSURE_MAX_BYTES) {
      toast.error(`结项快照超过 ${WORKSTREAM_CLOSURE_MAX_BYTES} B 上限`);
      return;
    }

    const removeWorktreeIds = [...selectedRemoveIds];
    const forceWorktreeIds = [...confirmedForceIds].filter((id) => selectedRemoveIds.has(id));

    const warningParts: string[] = [];
    if (closeSessions) warningParts.push("归档本事项下所有活跃会话（可在归档记录中冷检索）");
    if (cancelRunningSessions && (archivePreview?.runningSessionCount ?? 0) > 0) {
      warningParts.push(`中止 ${archivePreview?.runningSessionCount} 个仍在运行的会话`);
    }
    if (removeWorktreeIds.length > 0) {
      warningParts.push(
        `清理 ${removeWorktreeIds.length} 个 Worktree 目录${forceWorktreeIds.length > 0 ? `（含 ${forceWorktreeIds.length} 个强制清理）` : ""}`,
      );
    }

    const ok = await confirm({
      title: `确认结项并归档「${workstream.title}」？`,
      description:
        warningParts.length > 0
          ? `归档后事项将进入冷归档状态（新事项零污染），并执行：\n• ${warningParts.join("\n• ")}`
          : "归档后事项将冻结共享契约并写入冷检索索引，可随时重新激活。",
      confirmLabel: forceWorktreeIds.length > 0 ? "确认归档并强制清理" : "确认归档",
      variant: forceWorktreeIds.length > 0 ? "danger" : "default",
    });
    if (!ok) return;

    setArchiving(true);
    try {
      const res = await hubFetch<WorkstreamArchiveResult>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstream.id)}/archive`,
        {
          method: "POST",
          body: JSON.stringify({
            closureSummary: closureSummaryDraft.trim() || undefined,
            closeSessions,
            cancelRunningSessions,
            removeWorktreeIds,
            forceWorktreeIds,
          }),
        },
      );
      if (res.failedWorktrees && res.failedWorktrees.length > 0) {
        toast.warning(
          `事项已归档（回收 ${res.removedWorktreeIds.length} 个 Worktree，${res.failedWorktrees.length} 个清理失败）`,
          {
            description: res.failedWorktrees.map((f) => `${f.worktreePath ?? f.worktreeId}: ${f.error}`).join("; "),
          },
        );
      } else {
        toast.success(
          `事项「${res.workstream.title}」已归档（归档 ${res.archivedSessionIds.length} 条会话，回收 ${res.removedWorktreeIds.length} 个 Worktree）`,
        );
      }
      await onArchived();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档事项失败");
    } finally {
      setArchiving(false);
    }
  }

  async function handleDeleteWorkstream() {
    const ok = await confirm({
      title: `永久删除事项记录「${workstream.title}」？`,
      description:
        "将从 Hub 数据库删除该事项及其按需文档，并解除关联会话与 Worktree 台账挂载（不会删除任何磁盘代码仓库或历史会话消息）。此操作不可撤销。",
      detail: `${workstream.title} (${workstream.id})`,
      confirmLabel: "永久删除事项",
      variant: "danger",
    });
    if (!ok) return;

    setDeletingWorkstream(true);
    try {
      await hubFetch<{ deleted: boolean }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstream.id)}`,
        { method: "DELETE" },
      );
      toast.success(`已删除事项记录「${workstream.title}」`);
      onRefresh();
      onDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除事项失败");
    } finally {
      setDeletingWorkstream(false);
    }
  }

  if (isArchived) {
    return (
      <div style={{ maxWidth: 840, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 16,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <Archive size={16} color="var(--text-muted)" />
              <strong style={{ fontSize: 14.5 }}>已冻结结项快照 (Closure Summary)</strong>
            </div>
            {workstream.archivedAt && (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                归档于 {formatRelativeTime(workstream.archivedAt)}
              </span>
            )}
          </div>

          <div
            style={{
              padding: 14,
              borderRadius: 10,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
            }}
          >
            {workstream.closureSummary?.trim() ? (
              <MarkdownRenderer
                content={workstream.closureSummary}
                eventId={`ws_closure_${workstream.id}`}
                theme={theme}
              />
            ) : (
              <div style={{ fontSize: 13, color: "var(--text-muted)" }}>未填写结项摘要。</div>
            )}
          </div>
        </section>

        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 16,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <strong style={{ fontSize: 14 }}>恢复或清理事项</strong>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={reopenRestoreSessions}
              onChange={(e) => setReopenRestoreSessions(e.target.checked)}
            />
            <span>重新激活时同时恢复关联的已归档会话</span>
          </label>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={reopening}
              onClick={() => void onReopen(reopenRestoreSessions)}
            >
              <ArchiveRestore size={14} />
              <span>{reopening ? "激活中..." : "重新激活事项"}</span>
            </button>

            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-sm"
              disabled={deletingWorkstream}
              onClick={() => void handleDeleteWorkstream()}
            >
              <Trash2 size={13} />
              <span>{deletingWorkstream ? "删除中..." : "删除事项记录"}</span>
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleArchiveSubmit(e)}
      style={{ maxWidth: 860, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 15 }}>事项结项与安全归档</strong>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
            冻结短暂记忆并写入冷检索索引，安全核验全部跨仓 Worktree 后按勾选回收。
          </div>
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-sm"
          disabled={loadingPreview}
          onClick={onRefreshPreview}
        >
          <RefreshCw size={13} className={loadingPreview ? "animate-spin" : ""} />
          <span>{loadingPreview ? "检测中..." : "重新检测 Git 状态"}</span>
        </button>
      </div>

      {previewError && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 10,
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 12.5,
          }}
        >
          归档预览加载失败：{previewError}
        </div>
      )}

      {loadingPreview && !archivePreview ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="nous-skeleton" style={{ height: 68 }} />
          <div className="nous-skeleton" style={{ height: 180 }} />
        </div>
      ) : (
        <>
          {/* Metrics & Running Sessions Warning */}
          {archivePreview && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 150px), 1fr))",
                gap: 10,
              }}
            >
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 12px",
                  background: "var(--bg-surface)",
                }}
              >
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>活跃 / 总会话</div>
                <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                  {archivePreview.activeSessionCount} / {archivePreview.totalSessionCount}
                </div>
              </div>
              <div
                style={{
                  border: `1px solid ${archivePreview.runningSessionCount > 0 ? "var(--status-warn)" : "var(--border-hairline)"}`,
                  borderRadius: 10,
                  padding: "10px 12px",
                  background: archivePreview.runningSessionCount > 0 ? "var(--status-warn-bg)" : "var(--bg-surface)",
                }}
              >
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>运行中会话</div>
                <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                  {archivePreview.runningSessionCount}
                </div>
              </div>
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 12px",
                  background: "var(--bg-surface)",
                }}
              >
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>关联 Worktrees</div>
                <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                  {archivePreview.worktrees.length}
                </div>
              </div>
            </div>
          )}

          {/* Closure Summary Editor */}
          <section
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: 12,
              padding: 16,
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13.5 }}>结项快照 (Closure Summary · 写入冷检索索引)</strong>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {archivePreview && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => {
                      setClosureSummaryDraft(archivePreview.suggestedClosureSummary);
                      setClosureEdited(false);
                    }}
                  >
                    重置为自动摘要
                  </button>
                )}
                <span
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 600,
                    color: byteMeterColor(closureBytes, WORKSTREAM_CLOSURE_MAX_BYTES),
                  }}
                >
                  {closureBytes} / {WORKSTREAM_CLOSURE_MAX_BYTES} B
                </span>
              </div>
            </div>

            <textarea
              className="ui-textarea mono"
              rows={9}
              value={closureSummaryDraft}
              onChange={(e) => {
                setClosureSummaryDraft(e.target.value);
                setClosureEdited(true);
              }}
              placeholder="汇总本事项最终方案、关键变更分支与后续遗留项（严禁包含密钥/Token）..."
              style={{ fontSize: 12.5, lineHeight: 1.55 }}
            />

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={closeSessions}
                  onChange={(e) => setCloseSessions(e.target.checked)}
                />
                <span>归档事项下的活跃会话（保留完整历史用于冷检索，不再占侧栏焦点）</span>
              </label>

              {(archivePreview?.runningSessionCount ?? 0) > 0 && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    fontSize: 12.5,
                    cursor: "pointer",
                    color: "var(--status-warn)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={cancelRunningSessions}
                    onChange={(e) => setCancelRunningSessions(e.target.checked)}
                  />
                  <span>
                    强制中止当前正在运行的 {archivePreview?.runningSessionCount} 个会话后再归档
                  </span>
                </label>
              )}
            </div>
          </section>

          {/* Linked Worktrees Safety Checklist */}
          <section
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: 12,
              padding: 16,
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13.5 }}>
                跨仓 Worktree 安全清理清单 ({archivePreview?.worktrees.length ?? worktrees.length})
              </strong>
              {archivePreview &&
                archivePreview.worktrees.some((w) => {
                  const h = classifyWorktreeHealth(w);
                  return h.canRemove && !h.requiresForce && w.safeToRemove;
                }) && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={onSelectAllSafeWorktrees}
                  >
                    <CheckCircle2 size={12} /> 勾选全部安全可回收项
                  </button>
                )}
            </div>

            {!archivePreview || archivePreview.worktrees.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                本事项无关联 Worktree，可直接归档。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {archivePreview.worktrees.map((item) => {
                  const health = classifyWorktreeHealth(item);
                  const checked = selectedRemoveIds.has(item.worktree.id);
                  const isForceConfirmed = confirmedForceIds.has(item.worktree.id);
                  const node = nodeById.get(item.worktree.nodeId);

                  return (
                    <div
                      key={item.worktree.id}
                      style={{
                        border: `1px solid ${health.requiresForce ? "var(--status-danger)" : "var(--border-hairline)"}`,
                        borderRadius: 10,
                        padding: "10px 12px",
                        background: health.requiresForce ? "var(--status-danger-bg)" : "var(--bg-subtle)",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 10,
                      }}
                    >
                      <input
                        type="checkbox"
                        style={{ marginTop: 3 }}
                        disabled={!health.canRemove}
                        checked={checked}
                        onChange={() => void onToggleRemoveWorktree(item)}
                        aria-label={`选择清理 Worktree ${item.worktree.branch}`}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="ui-badge mono">
                            <GitBranch size={10} /> {item.worktree.branch}
                          </span>
                          <span className="ui-badge">
                            {node ? formatNodeDisplay(node) : item.worktree.nodeId}
                          </span>
                          <span className={`ui-badge ${health.badgeClass}`}>{health.label}</span>
                          {checked && isForceConfirmed && (
                            <span className="ui-badge ui-badge-danger">已确认强制清理</span>
                          )}
                        </div>
                        <div
                          className="mono"
                          style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, wordBreak: "break-all" }}
                        >
                          {item.worktree.worktreePath}
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            marginTop: 4,
                            color: health.requiresForce
                              ? "var(--status-danger)"
                              : health.kind === "offline"
                                ? "var(--status-warn)"
                                : "var(--text-secondary)",
                            display: "flex",
                            alignItems: "center",
                            gap: 5,
                          }}
                        >
                          {health.requiresForce && <ShieldAlert size={13} style={{ flexShrink: 0 }} />}
                          <span>{health.detail}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-sm"
              disabled={deletingWorkstream}
              onClick={() => void handleDeleteWorkstream()}
            >
              <Trash2 size={13} />
              <span>{deletingWorkstream ? "删除中..." : "删除事项记录"}</span>
            </button>

            <button
              type="submit"
              className="ui-btn ui-btn-primary"
              disabled={archiving || closureBytes > WORKSTREAM_CLOSURE_MAX_BYTES}
            >
              {archiving ? <Loader2 size={14} className="animate-spin" /> : <Archive size={14} />}
              <span>{archiving ? "归档执行中..." : "确认结项并归档"}</span>
            </button>
          </div>
        </>
      )}
    </form>
  );
});
