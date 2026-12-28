import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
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
  Stethoscope,
  X,
} from "lucide-react";
import {
  hubFetch,
  HubApiError,
  type KnowledgeCommitDiff,
  type KnowledgeDiagnosticsResult,
  type KnowledgeHistoryEntry,
  type KnowledgeHistoryResponse,
  type KnowledgeRevertResult,
  type KnowledgeStaleInvariantDiagnostic,
  type KnowledgeVerifyInvariantResult,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";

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
  /** Invoked when the user closes the panel and returns to the editor. */
  onClose?: () => void;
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
  return diag.invalidSkills.length + diag.shadowedSkills.length + diag.staleInvariants.length;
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
  if (scope.startsWith("bot:")) return `Bot · ${scope.slice("bot:".length)}`;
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
  onClose,
}: KnowledgeHistoryAndDoctorPanelProps) {
  const confirm = useConfirm();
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

  const effectiveFilterPath =
    filterByActiveFile && activeFilePath && !activeFilePath.startsWith("external/")
      ? activeFilePath
      : undefined;

  const loadHistory = useCallback(
    async (opts?: { selectSha?: string }) => {
      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const params = new URLSearchParams({ limit: "30" });
        if (effectiveFilterPath) params.set("path", effectiveFilterPath);
        const res = await hubFetch<KnowledgeHistoryResponse>(
          hubUrl,
          `/api/v1/knowledge/history?${params.toString()}`,
        );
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
        setHistoryError(
          err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "加载提交历史失败",
        );
      } finally {
        setHistoryLoading(false);
      }
    },
    [hubUrl, effectiveFilterPath],
  );

  const loadDiagnostics = useCallback(async () => {
    setDoctorLoading(true);
    setDoctorError(null);
    try {
      const res = await hubFetch<KnowledgeDiagnosticsResult>(
        hubUrl,
        "/api/v1/knowledge/diagnostics?staleDays=90",
      );
      setDiagnostics(res);
    } catch (err) {
      setDoctorError(
        err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "加载知识体检失败",
      );
    } finally {
      setDoctorLoading(false);
    }
  }, [hubUrl]);

  const loadCommitDiff = useCallback(
    async (sha: string) => {
      if (!sha) {
        setCommitDiff(null);
        setDiffError(null);
        return;
      }
      const seq = ++diffSeqRef.current;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const res = await hubFetch<KnowledgeCommitDiff>(
          hubUrl,
          `/api/v1/knowledge/commits/${encodeURIComponent(sha)}`,
        );
        if (seq !== diffSeqRef.current) return;
        setCommitDiff(res);
      } catch (err) {
        if (seq !== diffSeqRef.current) return;
        setCommitDiff(null);
        setDiffError(
          err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "读取提交差异失败",
        );
      } finally {
        if (seq === diffSeqRef.current) {
          setDiffLoading(false);
        }
      }
    },
    [hubUrl],
  );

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

  const totalIssues = countDiagnosticsIssues(diagnostics);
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
                  className={`ui-badge ${diagnostics.healthy ? "ui-badge-ok" : "ui-badge-warn"}`}
                  style={{ padding: "0 5px", fontSize: 10, lineHeight: "16px" }}
                >
                  {diagnostics.healthy ? "健康" : totalIssues}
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
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            overflow: "hidden",
          }}
        >
          {/* Left Commit Timeline */}
          <div
            data-testid="knowledge-history-list"
            style={{
              width: 310,
              maxWidth: "42%",
              flexShrink: 0,
              borderRight: "1px solid var(--border-hairline)",
              overflowY: "auto",
              padding: 10,
              display: "flex",
              flexDirection: "column",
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
                const visibleFiles = entry.filesChanged.slice(0, 3);
                const extraFiles = Math.max(0, entry.filesChanged.length - visibleFiles.length);
                return (
                  <button
                    key={entry.sha}
                    type="button"
                    data-testid="knowledge-commit-item"
                    data-commit-sha={entry.sha}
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
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          fontSize: 11,
                          color: "var(--text-faint)",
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
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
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
                    {diagnostics.healthy ? (
                      <ShieldCheck size={20} color="var(--status-ok)" />
                    ) : (
                      <AlertTriangle size={20} color="var(--status-warn)" />
                    )}
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>知识库新鲜度与格式体检</strong>
                        <span
                          data-testid="knowledge-doctor-health-badge"
                          className={`ui-badge ${diagnostics.healthy ? "ui-badge-ok" : "ui-badge-warn"}`}
                        >
                          {diagnostics.healthy ? "健康" : `发现 ${totalIssues} 项待处理`}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>
                        已扫描全局与全部 Bot 的 SOUL.md、INVARIANTS.md 及 skills/*/SKILL.md
                      </div>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span className="ui-badge mono">Skills: {diagnostics.totalSkills}</span>
                    <span className="ui-badge mono">硬约束: {diagnostics.totalInvariants}</span>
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
                  </div>
                </section>

                {diagnostics.healthy && (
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
                      {diagnostics.staleInvariantDays ?? 90} 天内完成复核。
                    </span>
                  </div>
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
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
