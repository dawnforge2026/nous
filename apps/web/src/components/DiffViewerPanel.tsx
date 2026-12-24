import { useEffect, useMemo, useRef, useState } from "react";
import { DiffModeEnum, DiffView } from "@git-diff-view/react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  ListTree,
  Loader2,
  RotateCcw,
  Rows2,
  WrapText,
} from "lucide-react";
import { splitUnifiedDiffByFile, type UnifiedDiffFile } from "../lib/chat-stream.js";
import { useConfirm } from "./ConfirmDialog.js";

const AUTO_COLLAPSE_LINE_THRESHOLD = 400;
const LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|Podfile\.lock|go\.sum)$|\.(?:min\.js|min\.css|map)$/i;

export function shouldAutoCollapseDiffFile(file: UnifiedDiffFile): boolean {
  if (file.isBinary) return false;
  if (LOCKFILE_RE.test(file.fileName)) return true;
  const lines = file.lineCount ?? file.additions + file.deletions;
  return lines > AUTO_COLLAPSE_LINE_THRESHOLD;
}

interface DiffViewerPanelProps {
  rawDiff: string;
  theme: "light" | "dark";
  loading?: boolean;
  /** True during silent background refreshes: keeps current diff & scroll intact and shows a subtle inline spinner. */
  refreshing?: boolean;
  error?: string | null;
  emptyMessage?: string;
  targetTurnIndex?: number | null;
  targetRefName?: string | null;
  onRollback?: () => Promise<void>;
  rollingBack?: boolean;
}

export function DiffViewerPanel({
  rawDiff,
  theme,
  loading = false,
  refreshing = false,
  error = null,
  emptyMessage,
  targetTurnIndex = null,
  targetRefName = null,
  onRollback,
  rollingBack = false,
}: DiffViewerPanelProps) {
  const confirm = useConfirm();
  const [splitMode, setSplitMode] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);
  const [fileListOpen, setFileListOpen] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const files = useMemo(() => splitUnifiedDiffByFile(rawDiff), [rawDiff]);
  const totals = useMemo(
    () =>
      files.reduce(
        (acc, f) => ({ additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
        { additions: 0, deletions: 0 },
      ),
    [files],
  );

  // Prune stale collapse overrides only when files are removed/cleared, preserving user collapse state across silent updates
  useEffect(() => {
    if (files.length === 0) {
      setExpandedOverrides((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const validKeys = new Set(files.map((f, idx) => `${f.fileName}_${idx}`));
    setExpandedOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => validKeys.has(k))) return prev;
      const next: Record<string, boolean> = {};
      for (const k of keys) {
        if (validKeys.has(k)) next[k] = prev[k]!;
      }
      return next;
    });
  }, [files]);

  const isFileExpanded = (file: UnifiedDiffFile, key: string): boolean => {
    if (key in expandedOverrides) return Boolean(expandedOverrides[key]);
    return !shouldAutoCollapseDiffFile(file);
  };

  const toggleFile = (file: UnifiedDiffFile, key: string) => {
    setExpandedOverrides((prev) => ({
      ...prev,
      [key]: !isFileExpanded(file, key),
    }));
  };

  const handleExpandAll = (expand: boolean) => {
    const next: Record<string, boolean> = {};
    files.forEach((f, idx) => {
      next[`${f.fileName}_${idx}`] = expand;
    });
    setExpandedOverrides(next);
  };

  const scrollToFile = (file: UnifiedDiffFile, key: string) => {
    setExpandedOverrides((prev) => ({ ...prev, [key]: true }));
    window.requestAnimationFrame(() => {
      cardRefs.current[key]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  async function handleConfirmRollback() {
    if (!onRollback || targetTurnIndex === null || !targetRefName) return;
    const targetLabel = targetTurnIndex === 0 ? "初始 HEAD 基线" : `第 ${targetTurnIndex} 轮快照`;
    const ok = await confirm({
      title: `回滚工作区到${targetLabel}？`,
      description: `该操作将原子恢复工作区文件（当前 Diff 涉及 ${files.length} 个文件，+${totals.additions} / -${totals.deletions}），并移除该轮之后新增的未跟踪文件。`,
      detail: `${targetLabel} · ${targetRefName}`,
      confirmLabel: "确认回滚",
      variant: "danger",
    });
    if (!ok) return;
    await onRollback();
  }

  // Only show full skeleton on initial load when no diff content is currently displayed
  if (loading && !rawDiff) {
    return (
      <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="nous-skeleton" style={{ height: 22, width: "45%" }} />
        <div className="nous-skeleton" style={{ height: 110, width: "100%" }} />
        <div className="nous-skeleton" style={{ height: 90, width: "100%" }} />
      </div>
    );
  }

  if (error && files.length === 0) {
    return (
      <div
        style={{
          margin: 14,
          padding: 12,
          borderRadius: 10,
          background: "var(--status-danger-bg)",
          color: "var(--status-danger)",
          fontSize: 12.5,
        }}
      >
        {error}
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
        {emptyMessage ?? "当前对比区间内无文件变更。"}
      </div>
    );
  }

  const allExpanded = files.every((f, idx) => isFileExpanded(f, `${f.fileName}_${idx}`));
  const showInlineRefreshSpinner = refreshing || (loading && Boolean(rawDiff));

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      {/* Subtle inline warning when a silent background refresh fails while existing Diff stays rendered */}
      {error && (
        <div
          role="status"
          style={{
            padding: "6px 12px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--status-warn-bg)",
            color: "var(--status-warn)",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            后台刷新失败（已保留上次 Diff）：{error}
          </span>
        </div>
      )}

      {/* Toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "8px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
          <span style={{ fontWeight: 600 }}>{files.length} 个文件</span>
          <span className="mono" style={{ color: "var(--status-ok)", fontWeight: 600 }}>
            +{totals.additions}
          </span>
          <span className="mono" style={{ color: "var(--status-danger)", fontWeight: 600 }}>
            -{totals.deletions}
          </span>
          {showInlineRefreshSpinner && (
            <Loader2
              size={12}
              className="animate-spin"
              style={{ color: "var(--text-muted)" }}
              aria-label="后台刷新 Diff 中"
            />
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {files.length > 1 && (
            <>
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${fileListOpen ? "ui-btn-primary" : ""}`}
                onClick={() => setFileListOpen((v) => !v)}
                title="展开或收起变更文件目录"
              >
                <ListTree size={12} />
                <span>文件列表</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => handleExpandAll(!allExpanded)}
              >
                {allExpanded ? "全部折叠" : "全部展开"}
              </button>
            </>
          )}

          <button
            type="button"
            className={`ui-btn ui-btn-xs ${wrapLines ? "ui-btn-ok" : ""}`}
            onClick={() => setWrapLines((v) => !v)}
            title={wrapLines ? "关闭 Diff 自动换行" : "开启 Diff 自动换行"}
          >
            <WrapText size={12} />
            <span>换行</span>
          </button>

          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={() => setSplitMode((v) => !v)}
            title="切换并排 / 统一视图"
          >
            {splitMode ? <Rows2 size={13} /> : <Columns2 size={13} />}
            <span>{splitMode ? "统一视图" : "并排视图"}</span>
          </button>

          {onRollback && targetTurnIndex !== null && targetRefName && (
            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-xs"
              disabled={rollingBack}
              onClick={() => void handleConfirmRollback()}
              title="原子恢复工作区到此快照 (Edit from Here)"
            >
              <RotateCcw size={12} />
              <span>
                {rollingBack
                  ? "回滚中..."
                  : targetTurnIndex === 0
                    ? "回滚到 HEAD"
                    : "从此轮回滚"}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Collapsible File Jump List */}
      {fileListOpen && files.length > 1 && (
        <div
          style={{
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-sidebar)",
            padding: "8px 12px",
            maxHeight: 168,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 3,
            flexShrink: 0,
          }}
        >
          {files.map((file, idx) => {
            const key = `${file.fileName}_${idx}`;
            return (
              <button
                key={key}
                type="button"
                onClick={() => scrollToFile(file, key)}
                className="sidebar-nav-item"
                style={{
                  width: "100%",
                  border: "none",
                  background: "transparent",
                  padding: "4px 8px",
                  borderRadius: 6,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  cursor: "pointer",
                  fontSize: 12,
                  color: "var(--text-primary)",
                  textAlign: "left",
                }}
              >
                <span
                  className="mono"
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    minWidth: 0,
                  }}
                >
                  {file.fileName}
                </span>
                <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                  {file.isBinary ? (
                    <span className="ui-badge">Binary</span>
                  ) : (
                    <>
                      <span style={{ color: "var(--status-ok)", marginRight: 5 }}>+{file.additions}</span>
                      <span style={{ color: "var(--status-danger)" }}>-{file.deletions}</span>
                    </>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* File patches — EVERY patch card MUST keep flexShrink: 0 to prevent flex compression clipping (P0-08) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 12,
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {files.map((file, idx) => {
          const key = `${file.fileName}_${idx}`;
          const expanded = isFileExpanded(file, key);
          const autoCollapsed = shouldAutoCollapseDiffFile(file);
          const totalLines = file.lineCount ?? file.additions + file.deletions;

          return (
            <div
              key={key}
              ref={(el) => {
                cardRefs.current[key] = el;
              }}
              data-testid="diff-file-card"
              style={{
                flexShrink: 0,
                border: "1px solid var(--border-hairline)",
                borderRadius: 10,
                overflow: "hidden",
                background: "var(--bg-surface)",
              }}
            >
              <button
                type="button"
                onClick={() => toggleFile(file, key)}
                style={{
                  width: "100%",
                  border: "none",
                  borderBottom: expanded ? "1px solid var(--border-hairline)" : "none",
                  background: "var(--bg-subtle)",
                  padding: "7px 11px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 12,
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span
                  className="mono"
                  title={file.isRenamed && file.oldFileName ? `${file.oldFileName} → ${file.fileName}` : file.fileName}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontWeight: 500,
                  }}
                >
                  {expanded ? (
                    <ChevronDown size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  ) : (
                    <ChevronRight size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  )}
                  <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {file.isRenamed && file.oldFileName
                      ? `${file.oldFileName} → ${file.fileName}`
                      : file.fileName}
                  </span>
                  {file.isRenamed && (
                    <span className="ui-badge ui-badge-accent" style={{ flexShrink: 0 }}>
                      重命名
                    </span>
                  )}
                </span>

                <span className="mono" style={{ fontSize: 11.5, flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {file.isBinary ? (
                    <span className="ui-badge">Binary</span>
                  ) : (
                    <>
                      <span style={{ color: "var(--status-ok)" }}>+{file.additions}</span>
                      <span style={{ color: "var(--status-danger)" }}>-{file.deletions}</span>
                    </>
                  )}
                </span>
              </button>

              {expanded ? (
                file.isBinary || file.hunks.length === 0 ? (
                  <div style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-muted)" }}>
                    {file.isBinary
                      ? "二进制文件变更（不支持文本行级 Diff 渲染）。"
                      : "模式变更或空文件变更（无文本 hunk）。"}
                  </div>
                ) : (
                  <div style={{ overflowX: "auto" }}>
                    <DiffView
                      data={{
                        oldFile: {
                          fileName: file.oldFileName || file.fileName,
                          fileLang: file.fileLang,
                        },
                        newFile: { fileName: file.fileName, fileLang: file.fileLang },
                        hunks: file.hunks,
                      }}
                      diffViewTheme={theme}
                      diffViewMode={splitMode ? DiffModeEnum.Split : DiffModeEnum.Unified}
                      diffViewHighlight={true}
                      diffViewFontSize={12}
                      diffViewWrap={wrapLines}
                    />
                  </div>
                )
              ) : (
                autoCollapsed && (
                  <div
                    style={{
                      padding: "8px 12px",
                      fontSize: 12,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span>
                      {LOCKFILE_RE.test(file.fileName)
                        ? `锁文件 / 构建产物已自动折叠（约 ${totalLines} 行）`
                        : `大文件补丁已自动折叠（共 ${totalLines} 行）`}
                    </span>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => toggleFile(file, key)}
                    >
                      展开查看
                    </button>
                  </div>
                )
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
