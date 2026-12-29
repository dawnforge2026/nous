import { memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  FileText,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  classifyWorktreeHealth,
  formatNodeDisplay,
  formatRelativeTime,
  generateWorkstreamClosureSummary,
  hubFetch,
  utf8ByteLength,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  type NodeSummary,
  type SessionSummary,
  type SkillDraftRecord,
  type WorkstreamArchivePreview,
  type WorkstreamArchiveResult,
  type WorkstreamClosureDraftCandidate,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../../lib/api.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.js";
import { byteMeterColor } from "./helpers.js";
import { WorkstreamMarkdownEditor } from "./WorkstreamMarkdownEditor.js";

export interface WorkstreamArchiveTabProps {
  hubUrl: string;
  workstream: WorkstreamRecord;
  worktrees: WorktreeRecord[];
  nodes: NodeSummary[];
  theme: "light" | "dark";
  /** Optional on-demand document count displayed in archive metrics (PR-B-2). */
  docCount?: number;
  /** Optional sessions list for attributing distilled knowledge drafts to a source session. */
  sessions?: SessionSummary[];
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
  onArchiveDirtyChange?: (dirty: boolean) => void;
}

export const WorkstreamArchiveTab = memo(function WorkstreamArchiveTab({
  hubUrl,
  workstream,
  worktrees,
  nodes,
  theme,
  docCount = 0,
  sessions = [],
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
  onArchiveDirtyChange,
}: WorkstreamArchiveTabProps) {
  const confirm = useConfirm();
  const isArchived = workstream.status === "archived";

  const [closureSummaryDraft, setClosureSummaryDraft] = useState(
    () => archivePreview?.suggestedClosureSummary ?? "",
  );
  const [closureEdited, setClosureEdited] = useState(false);
  const [generatingMode, setGeneratingMode] = useState<"deterministic" | "bot" | null>(null);
  const [closureGenNotice, setClosureGenNotice] = useState<{
    kind: "bot" | "deterministic" | "fallback";
    message: string;
  } | null>(null);
  const [suggestedDrafts, setSuggestedDrafts] = useState<WorkstreamClosureDraftCandidate[]>([]);
  const [selectedDraftIndices, setSelectedDraftIndices] = useState<Set<number>>(() => new Set());
  const [submittedDraftIndices, setSubmittedDraftIndices] = useState<Set<number>>(() => new Set());
  const [submittingDrafts, setSubmittingDrafts] = useState(false);
  const [closeSessions, setCloseSessions] = useState(true);
  const [cancelRunningSessions, setCancelRunningSessions] = useState(false);
  const [cancelPendingWakeups, setCancelPendingWakeups] = useState(true);
  const [archiving, setArchiving] = useState(false);
  const [reopenRestoreSessions, setReopenRestoreSessions] = useState(true);
  const [deletingWorkstream, setDeletingWorkstream] = useState(false);

  const generatingClosure = generatingMode !== null;
  const genSeqRef = useRef(0);
  const lastReportedDirtyRef = useRef(false);

  const hasUnsubmittedSuggestedDrafts = useMemo(
    () => suggestedDrafts.some((_, idx) => !submittedDraftIndices.has(idx)),
    [suggestedDrafts, submittedDraftIndices],
  );

  const archiveDirty = useMemo(() => {
    if (isArchived) return false;
    const baselineSummary = archivePreview?.suggestedClosureSummary ?? "";
    const summaryModified = closureEdited && closureSummaryDraft !== baselineSummary;
    return summaryModified || hasUnsubmittedSuggestedDrafts;
  }, [
    isArchived,
    archivePreview?.suggestedClosureSummary,
    closureEdited,
    closureSummaryDraft,
    hasUnsubmittedSuggestedDrafts,
  ]);

  useEffect(() => {
    if (lastReportedDirtyRef.current !== archiveDirty) {
      lastReportedDirtyRef.current = archiveDirty;
      onArchiveDirtyChange?.(archiveDirty);
    }
  }, [archiveDirty, onArchiveDirtyChange]);

  useEffect(() => {
    return () => {
      genSeqRef.current += 1;
      if (lastReportedDirtyRef.current) {
        lastReportedDirtyRef.current = false;
        onArchiveDirtyChange?.(false);
      }
    };
  }, [onArchiveDirtyChange]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const closureBytes = useMemo(() => utf8ByteLength(closureSummaryDraft), [closureSummaryDraft]);
  const fallbackSourceSession = useMemo(() => {
    if (sessions.length > 0) {
      const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
      return sorted[0]?.id ?? `workstream:${workstream.id}`;
    }
    return `workstream:${workstream.id}`;
  }, [sessions, workstream.id]);

  // Populate auto-generated closure summary when preview arrives and user hasn't typed yet
  useEffect(() => {
    if (!archivePreview) return;
    setClosureSummaryDraft((prev) =>
      !closureEdited && !prev.trim() ? archivePreview.suggestedClosureSummary : prev,
    );
  }, [archivePreview, closureEdited]);

  async function handleGenerateClosureSummary(requestedMode: "deterministic" | "bot") {
    if (isArchived || generatingMode !== null) return;
    const seq = ++genSeqRef.current;
    setGeneratingMode(requestedMode);
    try {
      const res = await generateWorkstreamClosureSummary(hubUrl, workstream.id, { mode: requestedMode });
      if (seq !== genSeqRef.current) return;
      setClosureSummaryDraft(res.closureSummary);
      setClosureEdited(true);
      const nextDrafts = res.suggestedDrafts ?? [];
      setSuggestedDrafts(nextDrafts);
      setSelectedDraftIndices(new Set(nextDrafts.map((_, idx) => idx)));
      setSubmittedDraftIndices(new Set());

      if (res.usedBotCoordinator === true) {
        setClosureGenNotice({
          kind: "bot",
          message: "本次结项总结已由主控 Bot 深度生成，请审阅并按需补充后再归档。",
        });
        toast.success(
          nextDrafts.length > 0
            ? `主控 Bot 已深度生成结项总结，并提炼出 ${nextDrafts.length} 条可沉淀知识提案`
            : "主控 Bot 已深度生成结项总结",
        );
      } else if (requestedMode === "bot") {
        const reason = res.fallbackReason?.trim() || res.note?.trim();
        setClosureGenNotice({
          kind: "fallback",
          message: reason
            ? `未能调用主控 Bot（${reason}），已自动回退为本地结构化草稿，请审阅补充。`
            : "未能调用主控 Bot（当前无在线主控节点或已降级），已回退为本地结构化草稿供参考与补充。",
        });
        toast.info(
          nextDrafts.length > 0
            ? `未调用主控 Bot，已回退生成本地草稿与 ${nextDrafts.length} 条候选提案`
            : "未调用主控 Bot，已回退生成本地结构化草稿",
        );
      } else {
        setClosureGenNotice({
          kind: "deterministic",
          message: "已由 Hub 本地即时汇总结构化草稿（未调用模型或主控 Bot），可直接编辑补充。",
        });
        toast.success(
          nextDrafts.length > 0
            ? `已本地生成结构化草稿，并整理出 ${nextDrafts.length} 条候选知识提案`
            : "已本地即时生成结构化结项草稿",
        );
      }
    } catch (err) {
      if (seq !== genSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "生成结项总结失败");
    } finally {
      if (seq === genSeqRef.current) {
        setGeneratingMode(null);
      }
    }
  }

  function toggleDraftIndex(index: number) {
    if (submittedDraftIndices.has(index)) return;
    setSelectedDraftIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }

  async function handleSubmitSelectedDrafts() {
    const indicesToSubmit = [...selectedDraftIndices]
      .filter((idx) => idx >= 0 && idx < suggestedDrafts.length && !submittedDraftIndices.has(idx))
      .sort((a, b) => a - b);
    if (indicesToSubmit.length === 0 || submittingDrafts) return;

    setSubmittingDrafts(true);
    const newlySubmitted = new Set<number>(submittedDraftIndices);
    let successCount = 0;
    const errors: string[] = [];

    try {
      for (const idx of indicesToSubmit) {
        const draft = suggestedDrafts[idx]!;
        const candidateSession = (draft as WorkstreamClosureDraftCandidate & { sourceSessionId?: string })
          .sourceSessionId;
        const sourceSession = candidateSession?.trim() || fallbackSourceSession;
        const kind = draft.kind === "invariant" ? "invariant" : "skill";
        try {
          await hubFetch<{ draft: SkillDraftRecord }>(hubUrl, "/api/v1/knowledge/drafts", {
            method: "POST",
            body: JSON.stringify({
              kind,
              title: draft.title,
              contentMd: draft.contentMd,
              sourceSession,
              ...(workstream.coordinatorBotId ? { sourceBotId: workstream.coordinatorBotId } : {}),
            }),
          });
          newlySubmitted.add(idx);
          successCount += 1;
        } catch (err) {
          errors.push(`${draft.title}: ${err instanceof Error ? err.message : "提交失败"}`);
        }
      }
      setSubmittedDraftIndices(newlySubmitted);
      if (successCount > 0) {
        onRefresh();
      }
      if (errors.length === 0) {
        toast.success(`已提交 ${successCount} 条提案至知识自进化队列`);
      } else if (successCount > 0) {
        toast.warning(`已提交 ${successCount} 条提案，${errors.length} 条失败`, {
          description: errors.join("; "),
        });
      } else {
        toast.error(`提案提交失败：${errors[0] ?? "未知错误"}`);
      }
    } finally {
      setSubmittingDrafts(false);
    }
  }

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
    if (closeSessions) warningParts.push("归档本需求下所有活跃会话（可在归档记录中冷检索）");
    if (cancelRunningSessions && (archivePreview?.runningSessionCount ?? 0) > 0) {
      warningParts.push(`中止 ${archivePreview?.runningSessionCount} 个仍在运行的会话`);
    }
    if ((archivePreview?.pendingWakeupsCount ?? 0) > 0) {
      warningParts.push(
        cancelPendingWakeups
          ? `取消 ${archivePreview?.pendingWakeupsCount} 个尚未触发的定时唤醒`
          : `注意：仍有 ${archivePreview?.pendingWakeupsCount} 个未触发定时唤醒将保持生效`,
      );
    }
    if ((archivePreview?.pendingDecisionsCount ?? 0) > 0) {
      warningParts.push(`自动关闭 ${archivePreview?.pendingDecisionsCount} 张未回答决策卡`);
    }
    if ((archivePreview?.activeDelegationsCount ?? 0) > 0) {
      warningParts.push(`注意：仍有 ${archivePreview?.activeDelegationsCount} 个活跃委派子会话`);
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
          ? `归档后需求将进入冷归档状态（新需求零污染），并执行：\n• ${warningParts.join("\n• ")}`
          : "归档后需求将冻结共享背景并写入冷检索索引，可随时重新激活。",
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
            cancelPendingWakeups:
              (archivePreview?.pendingWakeupsCount ?? 0) > 0 ? cancelPendingWakeups : false,
            removeWorktreeIds,
            forceWorktreeIds,
          }),
        },
      );
      if (res.failedWorktrees && res.failedWorktrees.length > 0) {
        toast.warning(
          `需求已归档（回收 ${res.removedWorktreeIds.length} 个 Worktree，${res.failedWorktrees.length} 个清理失败）`,
          {
            description: res.failedWorktrees.map((f) => `${f.worktreePath ?? f.worktreeId}: ${f.error}`).join("; "),
          },
        );
      } else {
        toast.success(
          `需求「${res.workstream.title}」已归档（归档 ${res.archivedSessionIds.length} 条会话，回收 ${res.removedWorktreeIds.length} 个 Worktree）`,
        );
      }
      await onArchived();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档需求失败");
    } finally {
      setArchiving(false);
    }
  }

  async function handleDeleteWorkstream() {
    const ok = await confirm({
      title: `永久删除需求记录「${workstream.title}」？`,
      description:
        "将从 Hub 数据库删除该需求及其按需文档，并解除关联会话与 Worktree 台账挂载（不会删除任何磁盘代码仓库或历史会话消息）。此操作不可撤销。",
      detail: `${workstream.title} (${workstream.id})`,
      confirmLabel: "永久删除需求",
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
      toast.success(`已删除需求记录「${workstream.title}」`);
      onRefresh();
      onDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除需求失败");
    } finally {
      setDeletingWorkstream(false);
    }
  }

  const pendingDraftSubmitCount = useMemo(
    () => [...selectedDraftIndices].filter((idx) => !submittedDraftIndices.has(idx)).length,
    [selectedDraftIndices, submittedDraftIndices],
  );

  if (isArchived) {
    return (
      <div style={{ maxWidth: 840, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Archived Summary Metrics (including Docs count) */}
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
              borderRadius: "var(--radius-md, 10px)",
              padding: "10px 12px",
              background: "var(--bg-surface)",
            }}
          >
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>历史会话</div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
              {sessions.length}
            </div>
          </div>
          <div
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md, 10px)",
              padding: "10px 12px",
              background: "var(--bg-surface)",
            }}
          >
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>按需文档数 (Docs)</div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
              {docCount}
            </div>
          </div>
          <div
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md, 10px)",
              padding: "10px 12px",
              background: "var(--bg-surface)",
            }}
          >
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>关联 Worktrees</div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
              {worktrees.length}
            </div>
          </div>
        </div>

        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-md, 10px)",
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
              borderRadius: "var(--radius-md, 10px)",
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
            borderRadius: "var(--radius-md, 10px)",
            padding: 16,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <strong style={{ fontSize: 14 }}>恢复或清理需求</strong>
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
              <span>{reopening ? "激活中..." : "重新激活需求"}</span>
            </button>

            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-sm"
              disabled={deletingWorkstream}
              onClick={() => void handleDeleteWorkstream()}
            >
              <Trash2 size={13} />
              <span>{deletingWorkstream ? "删除中..." : "删除需求记录"}</span>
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
          <strong style={{ fontSize: 15 }}>需求结项与安全归档</strong>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
            冻结阶段记忆并写入冷检索索引，安全核验全部跨仓 Worktree 后按勾选回收。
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
            borderRadius: "var(--radius-md, 10px)",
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
                  borderRadius: "var(--radius-md, 10px)",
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
                  borderRadius: "var(--radius-md, 10px)",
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
                  borderRadius: "var(--radius-md, 10px)",
                  padding: "10px 12px",
                  background: "var(--bg-surface)",
                }}
              >
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 4 }}>
                  <FileText size={11} />
                  <span>按需文档数 (Docs)</span>
                </div>
                <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                  {docCount}
                </div>
              </div>
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md, 10px)",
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

          {/* Archive Leak-Guard Banner: surface pending wakeups, decisions & active delegations before archiving */}
          {archivePreview &&
            ((archivePreview.pendingWakeupsCount ?? 0) > 0 ||
              (archivePreview.pendingDecisionsCount ?? 0) > 0 ||
              (archivePreview.activeDelegationsCount ?? 0) > 0) && (
              <div
                data-testid="workstream-archive-leak-guard"
                style={{
                  border: "1px solid var(--status-warn)",
                  borderRadius: "var(--radius-md, 10px)",
                  padding: "11px 14px",
                  background: "var(--status-warn-bg)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 12.5,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 650, color: "var(--status-warn)" }}>
                  <ShieldAlert size={15} />
                  <span>归档防遗漏提醒（检测到未结异步项）</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {(archivePreview.pendingWakeupsCount ?? 0) > 0 && (
                    <span className="ui-badge ui-badge-info mono">
                      未触发唤醒：{archivePreview.pendingWakeupsCount}
                    </span>
                  )}
                  {(archivePreview.pendingDecisionsCount ?? 0) > 0 && (
                    <span className="ui-badge ui-badge-warn mono">
                      待回答决策卡：{archivePreview.pendingDecisionsCount}
                    </span>
                  )}
                  {(archivePreview.activeDelegationsCount ?? 0) > 0 && (
                    <span className="ui-badge ui-badge-delegation mono">
                      活跃委派子会话：{archivePreview.activeDelegationsCount}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                  归档前请确认是否需要一并取消未触发的定时唤醒，避免归档后孤立唤醒或遗漏人工决策。
                </div>
              </div>
            )}

          {/* Closure Summary Editor & AI Distillation Trigger */}
          <section
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md, 10px)",
              padding: 16,
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13.5 }}>结项快照 (Closure Summary · 写入冷检索索引)</strong>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={generatingClosure}
                  onClick={() => void handleGenerateClosureSummary("deterministic")}
                  title="直接基于 Hub 本地数据（共享背景、按需文档与会话终版结论）即时生成结构化草稿，不调用模型"
                >
                  {generatingMode === "deterministic" ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <FileText size={12} />
                  )}
                  <span>
                    {generatingMode === "deterministic" ? "本地汇总中..." : "本地即时生成结构化草稿"}
                  </span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  disabled={generatingClosure}
                  onClick={() => void handleGenerateClosureSummary("bot")}
                  title="请求在线主控 Bot 深度总结结项快照与知识提案；若无在线主控 Bot 则诚实提示并回退本地草稿"
                >
                  {generatingMode === "bot" ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Sparkles size={12} />
                  )}
                  <span>{generatingMode === "bot" ? "主控 Bot 总结中..." : "✨ 让主控 Bot 深度总结"}</span>
                </button>
                {archivePreview && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    disabled={generatingClosure}
                    onClick={() => {
                      genSeqRef.current += 1;
                      setGeneratingMode(null);
                      setClosureSummaryDraft(archivePreview.suggestedClosureSummary);
                      setClosureEdited(false);
                      setClosureGenNotice(null);
                      setSuggestedDrafts([]);
                      setSelectedDraftIndices(new Set());
                      setSubmittedDraftIndices(new Set());
                    }}
                  >
                    重置为自动摘要
                  </button>
                )}
                {closureBytes >= Math.floor(WORKSTREAM_CLOSURE_MAX_BYTES * 0.8) && (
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
                )}
              </div>
            </div>

            {closureGenNotice && (
              <div
                role="status"
                data-testid="closure-summary-source-notice"
                style={{
                  padding: "7px 10px",
                  borderRadius: "var(--radius-sm, 6px)",
                  fontSize: 12,
                  lineHeight: 1.5,
                  border: `1px solid ${
                    closureGenNotice.kind === "bot"
                      ? "var(--status-ok)"
                      : closureGenNotice.kind === "fallback"
                        ? "var(--status-warn)"
                        : "var(--border-hairline)"
                  }`,
                  background:
                    closureGenNotice.kind === "bot"
                      ? "var(--status-ok-bg)"
                      : closureGenNotice.kind === "fallback"
                        ? "var(--status-warn-bg)"
                        : "var(--bg-subtle)",
                  color:
                    closureGenNotice.kind === "bot"
                      ? "var(--status-ok)"
                      : closureGenNotice.kind === "fallback"
                        ? "var(--status-warn)"
                        : "var(--text-secondary)",
                }}
              >
                {closureGenNotice.message}
              </div>
            )}

            <WorkstreamMarkdownEditor
              value={closureSummaryDraft}
              onChange={(val) => {
                setClosureSummaryDraft(val);
                setClosureEdited(true);
              }}
              theme={theme}
              showToolbar
              height={220}
              minPreviewHeight={180}
              maxPreviewHeight={360}
              previewEventId={`ws_closure_draft_${workstream.id}`}
              previewEmptyText="暂未填写结项快照，可点击上方按钮自动生成。"
              placeholder="汇总本需求最终方案、关键拍板、代码分支与踩坑结论（严禁包含密钥/Token）..."
            />

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={closeSessions}
                  onChange={(e) => setCloseSessions(e.target.checked)}
                />
                <span>归档需求下的活跃会话（保留完整历史用于冷检索，不再占侧栏焦点）</span>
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

              {(archivePreview?.pendingWakeupsCount ?? 0) > 0 && (
                <label
                  data-testid="workstream-archive-cancel-wakeups-checkbox"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    fontSize: 12.5,
                    cursor: "pointer",
                    color: "var(--accent-info)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={cancelPendingWakeups}
                    onChange={(e) => setCancelPendingWakeups(e.target.checked)}
                  />
                  <span>
                    归档时同时取消 {archivePreview?.pendingWakeupsCount} 个尚未触发的定时唤醒
                  </span>
                </label>
              )}
            </div>
          </section>

          {/* Distilled Knowledge Draft Candidates (PR-B-2) */}
          {suggestedDrafts.length > 0 && (
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md, 10px)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <Sparkles size={14} color="var(--accent-teal)" />
                  <strong style={{ fontSize: 13.5 }}>
                    可复用经验蒸馏提案 ({suggestedDrafts.length})
                  </strong>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  disabled={submittingDrafts || pendingDraftSubmitCount === 0}
                  onClick={() => void handleSubmitSelectedDrafts()}
                >
                  {submittingDrafts ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                  <span>
                    {submittingDrafts
                      ? "提交中..."
                      : `提交勾选提案至知识自进化 (${pendingDraftSubmitCount})`}
                  </span>
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {suggestedDrafts.map((draft, idx) => {
                  const isSubmitted = submittedDraftIndices.has(idx);
                  const isChecked = isSubmitted || selectedDraftIndices.has(idx);
                  const scopeLabel = draft.targetScope === "global" ? "global · 全局" : "bot · Bot 私有";
                  const kindLabel = draft.kind === "invariant" ? "invariant · 硬约束" : "skill · 技能";

                  return (
                    <div
                      key={`${idx}_${draft.title}`}
                      style={{
                        border: `1px solid ${isSubmitted ? "var(--status-ok)" : "var(--border-hairline)"}`,
                        borderRadius: "var(--radius-sm, 6px)",
                        padding: "10px 12px",
                        background: "var(--bg-subtle)",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 10,
                      }}
                    >
                      <input
                        type="checkbox"
                        style={{ marginTop: 3 }}
                        disabled={isSubmitted || submittingDrafts}
                        checked={isChecked}
                        onChange={() => toggleDraftIndex(idx)}
                        aria-label={`勾选知识提案 ${draft.title}`}
                      />
                      <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13 }}>{draft.title}</strong>
                          <span className={`ui-badge ${draft.kind === "invariant" ? "ui-badge-warn" : "ui-badge-accent"}`}>
                            {kindLabel}
                          </span>
                          <span className="ui-badge">{scopeLabel}</span>
                          {isSubmitted && (
                            <span className="ui-badge ui-badge-ok">
                              <CheckCircle2 size={10} /> 已提交
                            </span>
                          )}
                        </div>
                        {draft.summary && (
                          <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                            {draft.summary}
                          </div>
                        )}
                        <div
                          style={{
                            maxHeight: 180,
                            overflowY: "auto",
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm, 6px)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-surface)",
                            fontSize: 12,
                          }}
                        >
                          <MarkdownRenderer
                            content={draft.contentMd}
                            eventId={`ws_draft_${workstream.id}_${idx}`}
                            theme={theme}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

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
