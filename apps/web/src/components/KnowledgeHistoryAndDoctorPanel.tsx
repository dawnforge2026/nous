import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpRight,
  Brain,
  CheckCircle2,
  Clock,
  FileWarning,
  GitCommitHorizontal,
  History,
  Layers,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Stethoscope,
  Trash2,
  X,
} from "lucide-react";
import {
  deleteMemoryCard,
  fetchKnowledgeReflectionRuns,
  fetchLiveStateBoards,
  hubFetch,
  HubApiError,
  triggerKnowledgeReflectionRun,
  type KnowledgeCommitDiff,
  type KnowledgeDiagnosticsResult,
  type KnowledgeHistoryEntry,
  type KnowledgeHistoryResponse,
  type KnowledgeMemoryExpiredDiagnostic,
  type KnowledgeMemoryStaleDiagnostic,
  type KnowledgeReflectionRunRecord,
  type KnowledgeRevertResult,
  type KnowledgeStaleInvariantDiagnostic,
  type KnowledgeVerifyInvariantResult,
  type LiveStateBoardRecord,
  type MemoryCardCategory,
  type MemoryCardScope,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";
import type { MemoryCardFocusTarget } from "./MemoryCardsPanel.js";

export type KnowledgePanelTab = "history" | "doctor";

export interface KnowledgeHistoryAndDoctorPanelProps {
  hubUrl: string;
  theme: "light" | "dark";
  /** Optional currently open knowledge file path (enables quick current-file filter toggle). */
  activeFilePath?: string;
  /** Initial tab when opened (defaults to "history"). */
  initialTab?: KnowledgePanelTab;
  /** Optional initial history entries (useful for SSR/testing). */
  initialHistory?: KnowledgeHistoryEntry[];
  /** Optional initial commit diff (useful for SSR/testing). */
  initialDiff?: KnowledgeCommitDiff | null;
  /** Optional initial diagnostics snapshot (useful for SSR/testing). */
  initialDiagnostics?: KnowledgeDiagnosticsResult | null;
  /** Invoked after a revert or invariant verification mutates the Knowledge Git repo. */
  onMutated?: () => void;
  /** Optional navigation callback when user clicks a Memory diagnostic card to inspect/edit it. */
  onNavigateToMemoryCard?: (target: MemoryCardFocusTarget) => void;
  /** Optional navigation callback when user clicks a Memory quota warning to open Memory panel. */
  onNavigateToMemory?: () => void;
  /** Invoked when the user closes the panel and returns to the editor. */
  onClose?: () => void;
}

export type KnowledgeCommitKind = "memory_consolidate" | "memory" | "revert" | "normal";

export function classifyKnowledgeCommit(message: string): {
  kind: KnowledgeCommitKind;
  badgeLabel: string | null;
} {
  const trimmed = message.trim();
  if (/^memory\(\s*consolidate\s*\)\s*:/i.test(trimmed)) {
    return { kind: "memory_consolidate", badgeLabel: "记忆整合" };
  }
  if (/^memory(?:\([^)]*\))?\s*:/i.test(trimmed)) {
    return { kind: "memory", badgeLabel: "现态记忆" };
  }
  if (/^revert\b/i.test(trimmed)) {
    return { kind: "revert", badgeLabel: "回滚" };
  }
  return { kind: "normal", badgeLabel: null };
}

function normalizeDiagnosticMemoryScope(scope: string): MemoryCardScope {
  if (scope === "project" || scope.startsWith("project:")) return "project";
  if (scope === "bot" || scope.startsWith("bot:")) return "bot";
  return "global";
}

function normalizeDiagnosticMemoryCategory(category: string): MemoryCardCategory {
  if (
    category === "preference" ||
    category === "env" ||
    category === "map" ||
    category === "pitfall" ||
    category === "decision"
  ) {
    return category;
  }
  return "preference";
}

export type UnifiedDiffLineKind = "meta" | "hunk" | "add" | "del" | "context";

export function classifyDiffLine(line: string): UnifiedDiffLineKind {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

export function countDiagnosticsIssues(diag: KnowledgeDiagnosticsResult | null): number {
  if (!diag) return 0;
  const memIssues = diag.memoryDiagnostics
    ? diag.memoryDiagnostics.expiredCards.length +
      diag.memoryDiagnostics.staleCards.length +
      diag.memoryDiagnostics.quotaWarnings.length
    : 0;
  const combinedIssues = diag.combinedInvariantsWarnings?.length ?? 0;
  return (
    diag.invalidSkills.length +
    diag.shadowedSkills.length +
    diag.staleInvariants.length +
    memIssues +
    combinedIssues
  );
}

export function formatRelativeCommitTime(authoredAtMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(authoredAtMs) || authoredAtMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - authoredAtMs) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}天前`;
  const dt = new Date(authoredAtMs);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatScopeLabel(scope: string): string {
  if (scope === "global") return "全局";
  if (scope === "external") return "外部只读";
  if (scope === "project") return "项目";
  if (scope === "bot") return "Bot";
  if (scope.startsWith("bot:")) return `Bot · ${scope.slice("bot:".length)}`;
  if (scope.startsWith("project:")) return `项目 · ${scope.slice("project:".length)}`;
  return scope;
}

export function KnowledgeHistoryAndDoctorPanel({
  hubUrl,
  theme,
  activeFilePath,
  initialTab = "history",
  initialHistory,
  initialDiff = null,
  initialDiagnostics = null,
  onMutated,
  onNavigateToMemoryCard,
  onNavigateToMemory,
  onClose,
}: KnowledgeHistoryAndDoctorPanelProps) {
  const confirm = useConfirm();
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const historyCtrlRef = useRef<AbortController | null>(null);
  const historySeqRef = useRef(0);
  const doctorCtrlRef = useRef<AbortController | null>(null);
  const doctorSeqRef = useRef(0);
  const diffCtrlRef = useRef<AbortController | null>(null);
  const diffSeqRef = useRef(0);
  const [tab, setTab] = useState<KnowledgePanelTab>(initialTab);
  const [filterByActiveFile, setFilterByActiveFile] = useState(false);

  const [history, setHistory] = useState<KnowledgeHistoryEntry[]>(initialHistory ?? []);
  const [historyLoading, setHistoryLoading] = useState(!initialHistory);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [selectedSha, setSelectedSha] = useState<string>(
    initialDiff?.sha ?? initialHistory?.[0]?.sha ?? "",
  );
  const [commitDiff, setCommitDiff] = useState<KnowledgeCommitDiff | null>(initialDiff);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);

  const [diagnostics, setDiagnostics] = useState<KnowledgeDiagnosticsResult | null>(
    initialDiagnostics,
  );
  const [doctorLoading, setDoctorLoading] = useState(!initialDiagnostics);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [verifyingKey, setVerifyingKey] = useState<string | null>(null);
  const [deletingMemoryKey, setDeletingMemoryKey] = useState<string | null>(null);
  const [stateBoards, setStateBoards] = useState<LiveStateBoardRecord[]>([]);
  const [reflectionRuns, setReflectionRuns] = useState<KnowledgeReflectionRunRecord[]>([]);
  const [reflectionRunning, setReflectionRunning] = useState<boolean>(false);

  const effectiveFilterPath =
    filterByActiveFile && activeFilePath && !activeFilePath.startsWith("external/")
      ? activeFilePath
      : undefined;

  const loadHistory = useCallback(
    async (opts?: { selectSha?: string }) => {
      const targetHubUrl = hubUrl;
      historyCtrlRef.current?.abort();
      const ctrl = new AbortController();
      historyCtrlRef.current = ctrl;
      const seq = ++historySeqRef.current;
      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const params = new URLSearchParams({ limit: "30" });
        if (effectiveFilterPath) params.set("path", effectiveFilterPath);
        const res = await hubFetch<KnowledgeHistoryResponse>(
          targetHubUrl,
          `/api/v1/knowledge/history?${params.toString()}`,
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted || seq !== historySeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        const list = res.commits ?? [];
        setHistory(list);
        setSelectedSha((prev) => {
          if (opts?.selectSha && list.some((c) => c.sha === opts.selectSha)) {
            return opts.selectSha;
          }
          if (prev && list.some((c) => c.sha === prev)) {
            return prev;
          }
          return list[0]?.sha ?? "";
        });
      } catch (err) {
        if (ctrl.signal.aborted || seq !== historySeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        setHistoryError(
          err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "加载提交历史失败",
        );
      } finally {
        if (!ctrl.signal.aborted && seq === historySeqRef.current && hubUrlRef.current === targetHubUrl) {
          setHistoryLoading(false);
        }
      }
    },
    [hubUrl, effectiveFilterPath],
  );

  const loadDiagnostics = useCallback(async () => {
    const targetHubUrl = hubUrl;
    doctorCtrlRef.current?.abort();
    const ctrl = new AbortController();
    doctorCtrlRef.current = ctrl;
    const seq = ++doctorSeqRef.current;
    setDoctorLoading(true);
    setDoctorError(null);
    try {
      const [res, boardsRes, runsRes] = await Promise.all([
        hubFetch<KnowledgeDiagnosticsResult>(
          targetHubUrl,
          "/api/v1/knowledge/diagnostics?staleDays=90",
          { signal: ctrl.signal },
        ),
        fetchLiveStateBoards(targetHubUrl, { signal: ctrl.signal }).catch(() => [] as LiveStateBoardRecord[]),
        fetchKnowledgeReflectionRuns(targetHubUrl, { limit: 10, signal: ctrl.signal }).catch(
          () => ({ runs: [] as KnowledgeReflectionRunRecord[] }),
        ),
      ]);
      if (ctrl.signal.aborted || seq !== doctorSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setDiagnostics(res);
      setStateBoards(boardsRes);
      setReflectionRuns(runsRes.runs ?? []);
    } catch (err) {
      if (ctrl.signal.aborted || seq !== doctorSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setDoctorError(
        err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "加载知识体检失败",
      );
    } finally {
      if (!ctrl.signal.aborted && seq === doctorSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setDoctorLoading(false);
      }
    }
  }, [hubUrl]);

  const loadCommitDiff = useCallback(
    async (sha: string) => {
      if (!sha) {
        diffCtrlRef.current?.abort();
        diffCtrlRef.current = null;
        diffSeqRef.current += 1;
        setCommitDiff(null);
        setDiffError(null);
        return;
      }
      const targetHubUrl = hubUrl;
      diffCtrlRef.current?.abort();
      const ctrl = new AbortController();
      diffCtrlRef.current = ctrl;
      const seq = ++diffSeqRef.current;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const res = await hubFetch<KnowledgeCommitDiff>(
          targetHubUrl,
          `/api/v1/knowledge/commits/${encodeURIComponent(sha)}`,
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted || seq !== diffSeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        setCommitDiff(res);
      } catch (err) {
        if (ctrl.signal.aborted || seq !== diffSeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        setCommitDiff(null);
        setDiffError(
          err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "读取提交差异失败",
        );
      } finally {
        if (!ctrl.signal.aborted && seq === diffSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setDiffLoading(false);
        }
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    return () => {
      historyCtrlRef.current?.abort();
      doctorCtrlRef.current?.abort();
      diffCtrlRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!initialHistory) {
      void loadHistory();
    }
  }, [loadHistory, initialHistory]);

  useEffect(() => {
    if (!initialDiagnostics) {
      void loadDiagnostics();
    }
  }, [loadDiagnostics, initialDiagnostics]);

  useEffect(() => {
    if (!selectedSha) {
      setCommitDiff(null);
      return;
    }
    if (initialDiff && initialDiff.sha === selectedSha && commitDiff?.sha === selectedSha) {
      return;
    }
    void loadCommitDiff(selectedSha);
  }, [selectedSha, loadCommitDiff, initialDiff]);

  const handleRevert = useCallback(async () => {
    if (!commitDiff || reverting) return;
    const ok = await confirm({
      title: "安全回滚此提交 (Git Revert)",
      description: `确定对提交 ${commitDiff.shortSha} 执行非破坏性 git revert？系统将生成一条新的回滚提交以保留完整历史，下一轮对话立即生效。`,
      detail: `${commitDiff.shortSha} · ${commitDiff.message}`,
      confirmLabel: "确认回滚",
      cancelLabel: "取消",
      variant: "danger",
    });
    if (!ok) return;

    setReverting(true);
    setDiffError(null);
    try {
      const res = await hubFetch<KnowledgeRevertResult>(hubUrl, "/api/v1/knowledge/revert", {
        method: "POST",
        body: JSON.stringify({ sha: commitDiff.sha, commitOid: commitDiff.sha }),
      });
      toast.success(`已安全回滚 ${commitDiff.shortSha}，生成新提交 ${res.newCommitSha.slice(0, 7)}`);
      onMutated?.();
      await Promise.all([loadHistory({ selectSha: res.newCommitSha }), loadDiagnostics()]);
    } catch (err) {
      const msg =
        err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "回滚提交失败";
      setDiffError(msg);
      toast.error(msg);
    } finally {
      setReverting(false);
    }
  }, [commitDiff, reverting, confirm, hubUrl, onMutated, loadHistory, loadDiagnostics]);

  const handleVerifyInvariant = useCallback(
    async (item: KnowledgeStaleInvariantDiagnostic) => {
      const key = `${item.scope}::${item.id}`;
      if (verifyingKey) return;
      setVerifyingKey(key);
      setDoctorError(null);
      try {
        const res = await hubFetch<KnowledgeVerifyInvariantResult>(
          hubUrl,
          "/api/v1/knowledge/invariants/verify",
          {
            method: "POST",
            body: JSON.stringify({ scope: item.scope, invariantId: item.id }),
          },
        );
        toast.success(`已将 [${item.id}] 复核日期更新至 ${res.verifiedAt}`);
        onMutated?.();
        await Promise.all([loadDiagnostics(), loadHistory()]);
      } catch (err) {
        const msg =
          err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "更新复核日期失败";
        setDoctorError(msg);
        toast.error(msg);
      } finally {
        setVerifyingKey(null);
      }
    },
    [hubUrl, verifyingKey, onMutated, loadDiagnostics, loadHistory],
  );

  const handleDeleteDiagnosticMemoryCard = useCallback(
    async (
      item: Pick<
        KnowledgeMemoryExpiredDiagnostic | KnowledgeMemoryStaleDiagnostic,
        "scope" | "scopeId" | "category" | "key"
      >,
      reason: string,
    ) => {
      const rowKey = `${item.scope}:${item.scopeId ?? ""}:${item.category}:${item.key}`;
      if (deletingMemoryKey) return;
      const ok = await confirm({
        title: "删除诊断项中的现态记忆卡",
        description: `确定删除现态记忆卡 ${item.key}？系统会生成一条可回滚的 Git 提交。`,
        detail: `${formatScopeLabel(item.scope)}${item.scopeId ? ` (${item.scopeId})` : ""} · ${item.category}/${item.key}`,
        confirmLabel: "确认删除",
        cancelLabel: "取消",
        variant: "danger",
      });
      if (!ok) return;

      setDeletingMemoryKey(rowKey);
      setDoctorError(null);
      try {
        const scope = normalizeDiagnosticMemoryScope(item.scope);
        const category = normalizeDiagnosticMemoryCategory(item.category);
        await deleteMemoryCard(hubUrl, {
          scope,
          category,
          key: item.key,
          projectId: scope === "project" ? item.scopeId : undefined,
          botId: scope === "bot" ? item.scopeId : undefined,
          reason,
        });
        toast.success(`已清理现态记忆卡 ${item.key}`);
        onMutated?.();
        await Promise.all([loadDiagnostics(), loadHistory()]);
      } catch (err) {
        const msg =
          err instanceof HubApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "删除现态记忆卡失败";
        setDoctorError(msg);
        toast.error(msg);
      } finally {
        setDeletingMemoryKey(null);
      }
    },
    [hubUrl, deletingMemoryKey, confirm, onMutated, loadDiagnostics, loadHistory],
  );

  const handleTriggerReflection = useCallback(
    async (dryRun: boolean) => {
      if (reflectionRunning) return;
      setReflectionRunning(true);
      setDoctorError(null);
      try {
        const res = await triggerKnowledgeReflectionRun(hubUrl, { dryRun });
        toast.success(
          dryRun
            ? `睡眠反思 Dry-Run 完成：发现 ${res.run.clustersFound} 个聚类`
            : `睡眠反思完成：提案 ${res.run.draftsProposed} · 自动补丁 ${res.run.patchesAutoApplied} · 门禁拦截 ${res.run.draftsRejectedByGate}`,
        );
        onMutated?.();
        await Promise.all([loadDiagnostics(), loadHistory()]);
      } catch (err) {
        const msg =
          err instanceof HubApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "触发睡眠反思失败";
        setDoctorError(msg);
        toast.error(msg);
      } finally {
        setReflectionRunning(false);
      }
    },
    [hubUrl, reflectionRunning, onMutated, loadDiagnostics, loadHistory],
  );

  const totalIssues = countDiagnosticsIssues(diagnostics);
  const isHealthyOverall = Boolean(diagnostics && diagnostics.healthy && totalIssues === 0);
  const diffLines = useMemo(() => {
    if (!commitDiff?.diff) return [];
    return commitDiff.diff.split(/\r?\n/);
  }, [commitDiff?.diff]);

  const isDark = theme === "dark";
  const diffPalette = useMemo(
    () => ({
      addBg: isDark ? "rgba(34, 197, 94, 0.14)" : "rgba(22, 163, 74, 0.11)",
      addFg: isDark ? "#86efac" : "#166534",
      delBg: isDark ? "rgba(239, 68, 68, 0.15)" : "rgba(220, 38, 38, 0.1)",
      delFg: isDark ? "#fca5a5" : "#991b1b",
      hunkBg: isDark ? "rgba(59, 130, 246, 0.14)" : "rgba(37, 99, 235, 0.08)",
      hunkFg: isDark ? "#93c5fd" : "#1d4ed8",
      metaBg: isDark ? "rgba(148, 163, 184, 0.09)" : "rgba(15, 23, 42, 0.04)",
      metaFg: "var(--text-muted)",
    }),
    [isDark],
  );

  return (
    <div
      data-testid="knowledge-history-doctor-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        height: "100%",
        background: "var(--bg-surface)",
        overflow: "hidden",
      }}
    >
      {/* Header Bar */}
      <div
        style={{
          padding: "8px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="nous-segmented" role="tablist" aria-label="版本历史与体检切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              data-active={tab === "history"}
              data-testid="knowledge-tab-history"
              className="nous-segmented-item"
              onClick={() => setTab("history")}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <History size={12} />
              <span>版本历史</span>
              <span className="mono" style={{ fontSize: 10.5, opacity: 0.8 }}>
                ({history.length})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "doctor"}
              data-active={tab === "doctor"}
              data-testid="knowledge-tab-doctor"
              className="nous-segmented-item"
              onClick={() => setTab("doctor")}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <Stethoscope size={12} />
              <span>知识体检</span>
              {diagnostics && (
                <span
                  className={`ui-badge ${isHealthyOverall ? "ui-badge-ok" : "ui-badge-warn"}`}
                  style={{ padding: "0 5px", fontSize: 10, lineHeight: "16px" }}
                >
                  {isHealthyOverall ? "健康" : totalIssues}
                </span>
              )}
            </button>
          </div>

          {tab === "history" && activeFilePath && !activeFilePath.startsWith("external/") && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                data-testid="knowledge-filter-active-file"
                checked={filterByActiveFile}
                onChange={(e) => setFilterByActiveFile(e.target.checked)}
              />
              <span>仅看当前文件</span>
            </label>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid="knowledge-panel-refresh"
            onClick={() => {
              void loadHistory();
              void loadDiagnostics();
            }}
            title="刷新版本历史与知识体检"
          >
            <RefreshCw size={12} />
            <span>刷新</span>
          </button>
          {onClose && (
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              data-testid="knowledge-history-doctor-close"
              onClick={onClose}
            >
              <X size={12} />
              <span>返回编辑器</span>
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {tab === "history" ? (
        <div
          data-testid="knowledge-history-view"
          className="nous-split-pane"
        >
          {/* Left Commit Timeline */}
          <div
            data-testid="knowledge-history-list"
            className="nous-split-pane-sidebar nous-split-pane-sidebar--wide"
            style={{
              overflowY: "auto",
              padding: 10,
              gap: 6,
              background: "var(--bg-canvas)",
            }}
          >
            {historyError && (
              <div
                role="alert"
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                }}
              >
                {historyError}
              </div>
            )}

            {historyLoading && history.length === 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 54, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 54, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 54, width: "100%" }} />
              </div>
            ) : history.length === 0 ? (
              <div
                style={{
                  padding: "28px 14px",
                  textAlign: "center",
                  color: "var(--text-muted)",
                  fontSize: 12.5,
                }}
              >
                暂无知识库 Git 提交记录
              </div>
            ) : (
              history.map((entry) => {
                const selected = entry.sha === selectedSha;
                const commitMeta = classifyKnowledgeCommit(entry.message);
                const isMemoryCommit =
                  commitMeta.kind === "memory" || commitMeta.kind === "memory_consolidate";
                const visibleFiles = entry.filesChanged.slice(0, 3);
                const extraFiles = Math.max(0, entry.filesChanged.length - visibleFiles.length);
                return (
                  <button
                    key={entry.sha}
                    type="button"
                    data-testid="knowledge-commit-item"
                    data-commit-sha={entry.sha}
                    data-commit-kind={commitMeta.kind}
                    data-selected={selected ? "true" : "false"}
                    onClick={() => setSelectedSha(entry.sha)}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      padding: "9px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: `1px solid ${selected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                      background: selected ? "var(--accent-soft)" : "var(--bg-surface)",
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      color: "var(--text-primary)",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          minWidth: 0,
                        }}
                      >
                        <span
                          className="mono"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 11.5,
                            fontWeight: 650,
                            color: "var(--accent-primary)",
                          }}
                        >
                          <GitCommitHorizontal size={12} />
                          {entry.shortSha}
                        </span>
                        {commitMeta.badgeLabel && (
                          <span
                            data-testid={
                              isMemoryCommit ? "knowledge-commit-memory-badge" : undefined
                            }
                            className={`ui-badge ${
                              commitMeta.kind === "memory_consolidate"
                                ? "ui-badge-warn"
                                : commitMeta.kind === "memory"
                                  ? "ui-badge-ok"
                                  : ""
                            }`}
                            style={{
                              fontSize: 10,
                              padding: "0 5px",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 3,
                            }}
                          >
                            {isMemoryCommit && <Brain size={10} />}
                            <span>{commitMeta.badgeLabel}</span>
                          </span>
                        )}
                      </span>
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          fontSize: 11,
                          color: "var(--text-faint)",
                          flexShrink: 0,
                        }}
                      >
                        <Clock size={10} />
                        {formatRelativeCommitTime(entry.authoredAtMs)}
                      </span>
                    </div>

                    <div
                      title={entry.message}
                      style={{
                        fontSize: 12.5,
                        fontWeight: selected ? 600 : 500,
                        lineHeight: 1.4,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                      }}
                    >
                      {entry.message || "(无提交说明)"}
                    </div>

                    {entry.filesChanged.length > 0 && (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                        {visibleFiles.map((file) => (
                          <span
                            key={file}
                            className="ui-badge mono"
                            title={file}
                            style={{
                              fontSize: 10.5,
                              maxWidth: "100%",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {file}
                          </span>
                        ))}
                        {extraFiles > 0 && (
                          <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                            +{extraFiles}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Right Commit Diff Viewer */}
          <div
            data-testid="knowledge-commit-diff-pane"
            className="nous-split-pane-main"
            style={{
              background: "var(--bg-surface)",
            }}
          >
            {diffError && (
              <div
                role="alert"
                style={{
                  padding: "9px 12px",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12.5,
                  borderBottom: "1px solid var(--border-hairline)",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <ShieldAlert size={14} style={{ flexShrink: 0 }} />
                <span>{diffError}</span>
              </div>
            )}

            {diffLoading ? (
              <div style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="nous-skeleton" style={{ height: 20, width: "55%" }} />
                <div className="nous-skeleton" style={{ height: 14, width: "90%" }} />
                <div className="nous-skeleton" style={{ height: 14, width: "84%" }} />
                <div className="nous-skeleton" style={{ height: 14, width: "78%" }} />
              </div>
            ) : !commitDiff ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--text-muted)",
                  fontSize: 13,
                  padding: 20,
                }}
              >
                选择左侧任意提交即可预览变更 Diff 并安全回滚
              </div>
            ) : (
              <>
                <div
                  style={{
                    padding: "10px 14px",
                    borderBottom: "1px solid var(--border-hairline)",
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 12,
                    flexWrap: "wrap",
                    flexShrink: 0,
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span
                        className="ui-badge mono"
                        style={{ color: "var(--accent-primary)", fontWeight: 650 }}
                      >
                        {commitDiff.shortSha}
                      </span>
                      {(() => {
                        const diffMeta = classifyKnowledgeCommit(commitDiff.message);
                        if (!diffMeta.badgeLabel) return null;
                        const isMem =
                          diffMeta.kind === "memory" || diffMeta.kind === "memory_consolidate";
                        return (
                          <span
                            data-testid={
                              isMem ? "knowledge-diff-memory-badge" : undefined
                            }
                            className={`ui-badge ${
                              diffMeta.kind === "memory_consolidate"
                                ? "ui-badge-warn"
                                : diffMeta.kind === "memory"
                                  ? "ui-badge-ok"
                                  : ""
                            }`}
                            style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                          >
                            {isMem && <Brain size={11} />}
                            <span>{diffMeta.badgeLabel}</span>
                          </span>
                        );
                      })()}
                      <span style={{ fontSize: 13.5, fontWeight: 650, wordBreak: "break-word" }}>
                        {commitDiff.message}
                      </span>
                    </div>
                    <div
                      style={{
                        marginTop: 5,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span>{commitDiff.authorName}</span>
                      <span>·</span>
                      <span>{formatRelativeCommitTime(commitDiff.authoredAtMs)}</span>
                      {commitDiff.filesChanged.length > 0 && (
                        <>
                          <span>·</span>
                          <span>{commitDiff.filesChanged.length} 个文件变更</span>
                        </>
                      )}
                      {commitDiff.truncated && (
                        <span className="ui-badge ui-badge-warn">已截断至 1 MiB</span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    data-testid="knowledge-revert-btn"
                    disabled={reverting}
                    onClick={() => void handleRevert()}
                    style={{ flexShrink: 0 }}
                  >
                    <RotateCcw size={12} />
                    <span>{reverting ? "回滚中..." : "安全回滚此提交 (Git Revert)"}</span>
                  </button>
                </div>

                <div
                  data-testid="knowledge-commit-diff-content"
                  className="mono"
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflow: "auto",
                    padding: "10px 0",
                    fontSize: 12,
                    lineHeight: 1.55,
                    background: "var(--bg-canvas)",
                  }}
                >
                  {diffLines.length === 0 || (diffLines.length === 1 && diffLines[0] === "") ? (
                    <div style={{ padding: "12px 16px", color: "var(--text-muted)" }}>
                      该提交无文本变更。
                    </div>
                  ) : (
                    diffLines.map((line, idx) => {
                      const kind = classifyDiffLine(line);
                      const styleByKind: React.CSSProperties =
                        kind === "add"
                          ? { background: diffPalette.addBg, color: diffPalette.addFg }
                          : kind === "del"
                            ? { background: diffPalette.delBg, color: diffPalette.delFg }
                            : kind === "hunk"
                              ? {
                                  background: diffPalette.hunkBg,
                                  color: diffPalette.hunkFg,
                                  fontWeight: 600,
                                }
                              : kind === "meta"
                                ? {
                                    background: diffPalette.metaBg,
                                    color: diffPalette.metaFg,
                                    fontWeight: 600,
                                  }
                                : { color: "var(--text-primary)" };
                      return (
                        <div
                          key={idx}
                          data-diff-kind={kind}
                          style={{
                            ...styleByKind,
                            padding: "0 14px",
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {line || " "}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        /* Doctor Tab */
        <div
          data-testid="knowledge-doctor-view"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: 16,
            background: "var(--bg-canvas)",
          }}
        >
          <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {doctorError && (
              <div
                role="alert"
                style={{
                  padding: "9px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12.5,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <ShieldAlert size={14} style={{ flexShrink: 0 }} />
                <span>{doctorError}</span>
              </div>
            )}

            {doctorLoading && !diagnostics ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="nous-skeleton" style={{ height: 72, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 96, width: "100%" }} />
              </div>
            ) : diagnostics ? (
              <>
                {/* Health Summary Card */}
                <section
                  data-testid="knowledge-doctor-summary"
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-surface)",
                    padding: "14px 16px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 14,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    {isHealthyOverall ? (
                      <ShieldCheck size={20} color="var(--status-ok)" />
                    ) : (
                      <AlertTriangle size={20} color="var(--status-warn)" />
                    )}
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>知识库新鲜度与格式体检</strong>
                        <span
                          data-testid="knowledge-doctor-health-badge"
                          className={`ui-badge ${isHealthyOverall ? "ui-badge-ok" : "ui-badge-warn"}`}
                        >
                          {isHealthyOverall ? "健康" : `发现 ${totalIssues} 项待处理`}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>
                        已扫描全局与全部 Bot 的 SOUL.md、INVARIANTS.md、skills/*/SKILL.md
                        {diagnostics.memoryDiagnostics ? " 及现态记忆卡" : ""}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span className="ui-badge mono">Skills: {diagnostics.totalSkills}</span>
                    <span className="ui-badge mono">硬约束: {diagnostics.totalInvariants}</span>
                    {diagnostics.memoryDiagnostics && (
                      <span
                        data-testid="knowledge-doctor-memory-total"
                        className="ui-badge mono"
                      >
                        现态记忆: {diagnostics.memoryDiagnostics.totalCards}
                      </span>
                    )}
                    {diagnostics.invalidSkills.length > 0 && (
                      <span className="ui-badge ui-badge-danger mono">
                        异常 Skill: {diagnostics.invalidSkills.length}
                      </span>
                    )}
                    {diagnostics.shadowedSkills.length > 0 && (
                      <span className="ui-badge ui-badge-warn mono">
                        遮蔽: {diagnostics.shadowedSkills.length}
                      </span>
                    )}
                    {diagnostics.staleInvariants.length > 0 && (
                      <span className="ui-badge ui-badge-warn mono">
                        过期约束: {diagnostics.staleInvariants.length}
                      </span>
                    )}
                    {(diagnostics.combinedInvariantsWarnings?.length ?? 0) > 0 && (
                      <span className="ui-badge ui-badge-danger mono">
                        合并约束超限: {diagnostics.combinedInvariantsWarnings!.length}
                      </span>
                    )}
                  </div>
                </section>

                {/* Honest 0-100 Knowledge Health Score & 6-KPI Strip */}
                <section
                  data-testid="knowledge-health-score"
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-surface)",
                    padding: "13px 15px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <Sliders size={15} color="var(--accent-primary)" />
                      <strong style={{ fontSize: 13.5 }}>知识健康度评分 (Health Score)</strong>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span
                        data-testid="knowledge-health-score-value"
                        className={`ui-badge mono ${
                          (diagnostics.healthScore ?? 100) >= 75
                            ? "ui-badge-ok"
                            : (diagnostics.healthScore ?? 100) >= 60
                              ? "ui-badge-warn"
                              : "ui-badge-danger"
                        }`}
                        style={{ fontSize: 12, fontWeight: 700 }}
                      >
                        {diagnostics.healthScore ?? (diagnostics.healthy ? 100 : 50)} / 100 · Grade{" "}
                        {diagnostics.healthGrade ?? (diagnostics.healthy ? "A" : "D")}
                      </span>
                    </div>
                  </div>

                  {diagnostics.healthKpis && (
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>提案采纳率</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {diagnostics.healthKpis.draftApprovalYield === null
                            ? "N/A"
                            : `${Math.round(diagnostics.healthKpis.draftApprovalYield * 100)}%`}
                        </div>
                      </div>
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>14d 记忆活跃率</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {Math.round(diagnostics.healthKpis.memoryActiveUtilizationRate * 100)}%
                        </div>
                      </div>
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>14d Skill 命中率</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {Math.round(diagnostics.healthKpis.skillTriggerCoverageRate * 100)}%
                        </div>
                      </div>
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>整合有效信号率</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {diagnostics.healthKpis.consolidatorSignalRate === null
                            ? "N/A"
                            : `${Math.round(diagnostics.healthKpis.consolidatorSignalRate * 100)}%`}
                        </div>
                      </div>
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>L4 截断 Bot</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {diagnostics.healthKpis.l4TruncationBots}
                        </div>
                      </div>
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>臃肿 Skill (&gt;6KB)</div>
                        <div className="mono" style={{ fontSize: 13, fontWeight: 650, marginTop: 2 }}>
                          {diagnostics.healthKpis.bloatedSkills}
                        </div>
                      </div>
                    </div>
                  )}

                  {diagnostics.healthWarnings && diagnostics.healthWarnings.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {diagnostics.healthWarnings.map((w, idx) => (
                        <div
                          key={idx}
                          style={{
                            fontSize: 12,
                            color: "var(--status-warn)",
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Live State Boards (Volatile SQLite TTL Boards) */}
                <section
                  data-testid="knowledge-state-boards"
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-surface)",
                    padding: "13px 15px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                      <Layers size={15} color="var(--accent-primary)" />
                      <span>活跃状态看板 (Live State Boards · {stateBoards.length})</span>
                    </div>
                    {diagnostics.healthKpis && (
                      <span className="ui-badge mono">
                        Open Seeds: {diagnostics.healthKpis.openSkillSeeds}
                      </span>
                    )}
                  </div>
                  {stateBoards.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      暂无活跃 TTL 状态看板（易变任务进度不会污染 Git 记忆库）。
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {stateBoards.map((board) => (
                        <div
                          key={board.id}
                          data-testid="knowledge-state-board-item"
                          style={{
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-canvas)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className="ui-badge">
                              {formatScopeLabel(board.scope)}
                              {board.scopeId ? ` · ${board.scopeId}` : ""}
                            </span>
                            <code className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                              {board.key}
                            </code>
                            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                              {board.summary}
                            </span>
                          </div>
                          <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                            TTL {board.ttlDays}d
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Nightly Sleep Reflection & Skill Crystallizer */}
                <section
                  data-testid="knowledge-reflection-panel"
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-surface)",
                    padding: "13px 15px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                      <Brain size={15} color="var(--accent-primary)" />
                      <span>夜间睡眠反思与技能结晶 (Sleep Reflection)</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        data-testid="knowledge-reflection-dryrun-btn"
                        disabled={reflectionRunning}
                        onClick={() => void handleTriggerReflection(true)}
                      >
                        <span>{reflectionRunning ? "运行中..." : "Dry-Run 预览"}</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        data-testid="knowledge-reflection-run-btn"
                        disabled={reflectionRunning}
                        onClick={() => void handleTriggerReflection(false)}
                      >
                        <span>{reflectionRunning ? "运行中..." : "立即反思"}</span>
                      </button>
                    </div>
                  </div>
                  {reflectionRuns.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      暂无反思运行记录。点击「Dry-Run 预览」或「立即反思」执行跨会话模式聚类与 6 道质量门禁验证。
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {reflectionRuns.slice(0, 8).map((run) => (
                        <div
                          key={run.id}
                          data-testid="knowledge-reflection-run-item"
                          style={{
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-canvas)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            flexWrap: "wrap",
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span
                              className={`ui-badge ${
                                run.status === "succeeded"
                                  ? "ui-badge-ok"
                                  : run.status === "failed"
                                    ? "ui-badge-danger"
                                    : ""
                              }`}
                            >
                              {run.status}
                            </span>
                            <span className="mono">{run.triggerReason}</span>
                            <span className="ui-badge mono">聚类 {run.clustersFound}</span>
                            <span className="ui-badge mono">提案 {run.draftsProposed}</span>
                            <span className="ui-badge mono">补丁 {run.patchesAutoApplied}</span>
                            <span className="ui-badge mono">门禁拦截 {run.draftsRejectedByGate}</span>
                          </div>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {run.durationMs}ms · {formatRelativeCommitTime(run.createdAt)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {isHealthyOverall && (
                  <div
                    style={{
                      padding: "24px 18px",
                      borderRadius: "var(--radius-md)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      color: "var(--status-ok)",
                      fontSize: 13,
                      fontWeight: 500,
                    }}
                  >
                    <CheckCircle2 size={16} />
                    <span>
                      所有 Skill YAML 格式合规、无跨层同名遮蔽，且全部硬约束均在{" "}
                      {diagnostics.staleInvariantDays ?? 90} 天内完成复核
                      {diagnostics.memoryDiagnostics ? "，现态记忆卡无过期/超配额告警" : ""}。
                    </span>
                  </div>
                )}

                {/* Combined Invariants Budget Warnings (optional backend field) */}
                {diagnostics.combinedInvariantsWarnings &&
                  diagnostics.combinedInvariantsWarnings.length > 0 && (
                    <section
                      data-testid="knowledge-doctor-combined-invariants"
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        background: "var(--bg-surface)",
                        padding: "13px 15px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                        <ShieldAlert size={15} color="var(--status-danger)" />
                        <span>
                          合并硬约束预算告警 ({diagnostics.combinedInvariantsWarnings.length})
                        </span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {diagnostics.combinedInvariantsWarnings.map((warn) => (
                          <div
                            key={warn.scope}
                            data-testid="knowledge-combined-invariant-warning-item"
                            style={{
                              padding: "9px 11px",
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--border-hairline)",
                              background: "var(--bg-canvas)",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 10,
                              flexWrap: "wrap",
                              fontSize: 12.5,
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <span className="ui-badge">{formatScopeLabel(warn.scope)}</span>
                              <span style={{ color: "var(--text-secondary)" }}>
                                全局 + 作用域合并硬约束接近或超出系统提示词预算上限
                              </span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <span
                                className={`ui-badge mono ${
                                  warn.count > warn.maxCount ? "ui-badge-danger" : "ui-badge-warn"
                                }`}
                              >
                                {warn.count} / {warn.maxCount} 条
                              </span>
                              <span
                                className={`ui-badge mono ${
                                  warn.byteSize > warn.maxBytes ? "ui-badge-danger" : "ui-badge-warn"
                                }`}
                              >
                                {warn.byteSize} / {warn.maxBytes} B
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                {/* Invalid Skills */}
                {diagnostics.invalidSkills.length > 0 && (
                  <section
                    data-testid="knowledge-doctor-invalid-skills"
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      background: "var(--bg-surface)",
                      padding: "13px 15px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                      <FileWarning size={15} color="var(--status-danger)" />
                      <span>格式异常的 Skill ({diagnostics.invalidSkills.length})</span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {diagnostics.invalidSkills.map((item) => (
                        <div
                          key={`${item.scope}:${item.path}`}
                          data-testid="knowledge-invalid-skill-item"
                          style={{
                            padding: "9px 11px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-canvas)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className="ui-badge">{formatScopeLabel(item.scope)}</span>
                            <code className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                              {item.path}
                            </code>
                            <span className="ui-badge ui-badge-danger mono">{item.errorCode}</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--status-danger)", wordBreak: "break-word" }}>
                            {item.message}
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Shadowed Skills */}
                {diagnostics.shadowedSkills.length > 0 && (
                  <section
                    data-testid="knowledge-doctor-shadowed-skills"
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      background: "var(--bg-surface)",
                      padding: "13px 15px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                      <Layers size={15} color="var(--status-warn)" />
                      <span>跨层同名遮蔽的 Skill ({diagnostics.shadowedSkills.length})</span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {diagnostics.shadowedSkills.map((item) => (
                        <div
                          key={`${item.name}:${item.winnerScope}:${item.shadowedScope}`}
                          data-testid="knowledge-shadowed-skill-item"
                          style={{
                            padding: "9px 11px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-canvas)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            flexWrap: "wrap",
                            fontSize: 12.5,
                          }}
                        >
                          <code className="mono" style={{ fontWeight: 650 }}>
                            {item.name}
                          </code>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className="ui-badge ui-badge-ok">
                              生效：{formatScopeLabel(item.winnerScope)}
                            </span>
                            <span style={{ color: "var(--text-faint)" }}>覆盖</span>
                            <span className="ui-badge">
                              被遮蔽：{formatScopeLabel(item.shadowedScope)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Stale Invariants */}
                {diagnostics.staleInvariants.length > 0 && (
                  <section
                    data-testid="knowledge-doctor-stale-invariants"
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      background: "var(--bg-surface)",
                      padding: "13px 15px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                      <Clock size={15} color="var(--status-warn)" />
                      <span>
                        超期未复核的硬约束 ({diagnostics.staleInvariants.length} · &gt;
                        {diagnostics.staleInvariantDays ?? 90} 天未复核)
                      </span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {diagnostics.staleInvariants.map((item) => {
                        const rowKey = `${item.scope}::${item.id}`;
                        const busy = verifyingKey === rowKey;
                        return (
                          <div
                            key={rowKey}
                            data-testid="knowledge-stale-invariant-item"
                            data-invariant-id={item.id}
                            style={{
                              padding: "10px 12px",
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--border-hairline)",
                              background: "var(--bg-canvas)",
                              display: "flex",
                              alignItems: "flex-start",
                              justifyContent: "space-between",
                              gap: 12,
                              flexWrap: "wrap",
                            }}
                          >
                            <div style={{ minWidth: 0, flex: "1 1 320px", display: "flex", flexDirection: "column", gap: 4 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="ui-badge">{formatScopeLabel(item.scope)}</span>
                                <code className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                                  [{item.id}]
                                </code>
                                <span className="ui-badge ui-badge-warn mono">
                                  {item.verifiedAt} · {item.ageDays} 天前
                                </span>
                              </div>
                              <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.45 }}>
                                {item.text}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="ui-btn ui-btn-primary ui-btn-xs"
                              data-testid="knowledge-verify-invariant-btn"
                              disabled={Boolean(verifyingKey)}
                              onClick={() => void handleVerifyInvariant(item)}
                              style={{ flexShrink: 0 }}
                            >
                              <CheckCircle2 size={12} />
                              <span>{busy ? "更新中..." : "标记今天已复核"}</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* Memory Diagnostics: Quota Warnings */}
                {diagnostics.memoryDiagnostics &&
                  diagnostics.memoryDiagnostics.quotaWarnings.length > 0 && (
                    <section
                      data-testid="knowledge-doctor-memory-quotas"
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        background: "var(--bg-surface)",
                        padding: "13px 15px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                          <Sliders size={15} color="var(--status-warn)" />
                          <span>
                            现态记忆配额告警 ({diagnostics.memoryDiagnostics.quotaWarnings.length})
                          </span>
                        </div>
                        {onNavigateToMemory && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            data-testid="knowledge-doctor-open-memory-btn"
                            onClick={onNavigateToMemory}
                          >
                            <span>管理现态记忆</span>
                            <ArrowUpRight size={12} />
                          </button>
                        )}
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {diagnostics.memoryDiagnostics.quotaWarnings.map((item) => {
                          const full = item.limit > 0 && item.used >= item.limit;
                          return (
                            <div
                              key={`${item.scope}:${item.scopeId ?? ""}`}
                              data-testid="knowledge-memory-quota-warning-item"
                              style={{
                                padding: "9px 11px",
                                borderRadius: "var(--radius-sm)",
                                border: "1px solid var(--border-hairline)",
                                background: "var(--bg-canvas)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                flexWrap: "wrap",
                                fontSize: 12.5,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="ui-badge">
                                  {formatScopeLabel(item.scope)}
                                  {item.scopeId ? ` · ${item.scopeId}` : ""}
                                </span>
                                <span style={{ color: "var(--text-secondary)" }}>
                                  {full
                                    ? "现态记忆卡数量已满，建议清理陈旧项或升级为正式 Skill"
                                    : "现态记忆卡数量已接近上限"}
                                </span>
                              </div>
                              <span
                                className={`ui-badge mono ${full ? "ui-badge-danger" : "ui-badge-warn"}`}
                              >
                                {item.used} / {item.limit}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                {/* Memory Diagnostics: Expired Cards */}
                {diagnostics.memoryDiagnostics &&
                  diagnostics.memoryDiagnostics.expiredCards.length > 0 && (
                    <section
                      data-testid="knowledge-doctor-memory-expired"
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        background: "var(--bg-surface)",
                        padding: "13px 15px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                        <Brain size={15} color="var(--status-danger)" />
                        <span>
                          已过期的现态记忆卡 ({diagnostics.memoryDiagnostics.expiredCards.length})
                        </span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {diagnostics.memoryDiagnostics.expiredCards.map((item) => {
                          const rowKey = `${item.scope}:${item.scopeId ?? ""}:${item.category}:${item.key}`;
                          const busy = deletingMemoryKey === rowKey;
                          return (
                            <div
                              key={rowKey}
                              data-testid="knowledge-memory-expired-item"
                              style={{
                                padding: "9px 11px",
                                borderRadius: "var(--radius-sm)",
                                border: "1px solid var(--border-hairline)",
                                background: "var(--bg-canvas)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="ui-badge">
                                  {formatScopeLabel(item.scope)}
                                  {item.scopeId ? ` · ${item.scopeId}` : ""}
                                </span>
                                <span className="ui-badge mono">{item.category}</span>
                                <code className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                                  {item.key}
                                </code>
                                <span className="ui-badge ui-badge-danger mono">
                                  过期于 {item.expiresAt.slice(0, 10)}
                                </span>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                {onNavigateToMemoryCard && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-xs"
                                    data-testid="knowledge-memory-inspect-btn"
                                    onClick={() =>
                                      onNavigateToMemoryCard({
                                        scope: normalizeDiagnosticMemoryScope(item.scope),
                                        scopeId: item.scopeId,
                                        category: normalizeDiagnosticMemoryCategory(item.category),
                                        key: item.key,
                                      })
                                    }
                                  >
                                    <span>查看</span>
                                    <ArrowUpRight size={11} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                                  data-testid="knowledge-memory-delete-expired-btn"
                                  disabled={Boolean(deletingMemoryKey)}
                                  onClick={() =>
                                    void handleDeleteDiagnosticMemoryCard(item, "expired_cleanup")
                                  }
                                >
                                  <Trash2 size={11} />
                                  <span>{busy ? "清理中..." : "清理"}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                {/* Memory Diagnostics: Stale / Zero-Hit Cards */}
                {diagnostics.memoryDiagnostics &&
                  diagnostics.memoryDiagnostics.staleCards.length > 0 && (
                    <section
                      data-testid="knowledge-doctor-memory-stale"
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        background: "var(--bg-surface)",
                        padding: "13px 15px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 650, fontSize: 13.5 }}>
                        <Clock size={15} color="var(--status-warn)" />
                        <span>
                          待复核 / 低命中现态记忆卡 (
                          {diagnostics.memoryDiagnostics.staleCards.length})
                        </span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {diagnostics.memoryDiagnostics.staleCards.map((item) => {
                          const rowKey = `${item.scope}:${item.scopeId ?? ""}:${item.category}:${item.key}`;
                          const busy = deletingMemoryKey === rowKey;
                          return (
                            <div
                              key={rowKey}
                              data-testid="knowledge-memory-stale-item"
                              style={{
                                padding: "9px 11px",
                                borderRadius: "var(--radius-sm)",
                                border: "1px solid var(--border-hairline)",
                                background: "var(--bg-canvas)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="ui-badge">
                                  {formatScopeLabel(item.scope)}
                                  {item.scopeId ? ` · ${item.scopeId}` : ""}
                                </span>
                                <span className="ui-badge mono">{item.category}</span>
                                <code className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                                  {item.key}
                                </code>
                                <span className="ui-badge ui-badge-warn mono">
                                  {item.verifiedAt.slice(0, 10)} · {item.ageDays} 天未复核
                                </span>
                                <span
                                  className={`ui-badge mono ${
                                    item.hitCount === 0 ? "ui-badge-warn" : ""
                                  }`}
                                >
                                  命中 {item.hitCount} 次
                                </span>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                {onNavigateToMemoryCard && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-xs"
                                    data-testid="knowledge-memory-inspect-btn"
                                    onClick={() =>
                                      onNavigateToMemoryCard({
                                        scope: normalizeDiagnosticMemoryScope(item.scope),
                                        scopeId: item.scopeId,
                                        category: normalizeDiagnosticMemoryCategory(item.category),
                                        key: item.key,
                                      })
                                    }
                                  >
                                    <span>查看/复核</span>
                                    <ArrowUpRight size={11} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                                  data-testid="knowledge-memory-delete-stale-btn"
                                  disabled={Boolean(deletingMemoryKey)}
                                  onClick={() =>
                                    void handleDeleteDiagnosticMemoryCard(item, "stale_cleanup")
                                  }
                                >
                                  <Trash2 size={11} />
                                  <span>{busy ? "删除中..." : "删除"}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
