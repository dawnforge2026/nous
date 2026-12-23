import { useMemo, useState } from "react";
import { DiffModeEnum, DiffView } from "@git-diff-view/react";
import { Columns2, FileCode2, RotateCcw, Rows2 } from "lucide-react";
import { splitUnifiedDiffByFile } from "../lib/chat-stream.js";

interface DiffViewerPanelProps {
  rawDiff: string;
  theme: "light" | "dark";
  loading?: boolean;
  error?: string | null;
  targetTurnIndex?: number | null;
  targetRefName?: string | null;
  onRollback?: () => Promise<void>;
  rollingBack?: boolean;
}

export function DiffViewerPanel({
  rawDiff,
  theme,
  loading = false,
  error = null,
  targetTurnIndex = null,
  targetRefName = null,
  onRollback,
  rollingBack = false,
}: DiffViewerPanelProps) {
  const [splitMode, setSplitMode] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);

  const files = useMemo(() => splitUnifiedDiffByFile(rawDiff), [rawDiff]);
  const totals = useMemo(
    () =>
      files.reduce(
        (acc, f) => ({ additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
        { additions: 0, deletions: 0 },
      ),
    [files],
  );

  if (loading) {
    return (
      <div style={{ padding: 20, color: "var(--text-muted)", fontSize: 13 }}>
        正在从节点读取 Git Checkpoint Diff...
      </div>
    );
  }

  if (error) {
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
        当前两个 Checkpoint 之间无文件变更。
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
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
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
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
            confirmRollback ? (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-danger ui-btn-xs"
                  disabled={rollingBack}
                  onClick={() => {
                    void onRollback().finally(() => setConfirmRollback(false));
                  }}
                >
                  确认回滚到第 {targetTurnIndex} 轮
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setConfirmRollback(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                onClick={() => setConfirmRollback(true)}
                title="原子恢复工作区到此轮快照 (Edit from Here)"
              >
                <RotateCcw size={12} />
                <span>从此轮回滚</span>
              </button>
            )
          )}
        </div>
      </div>

      {/* File patches */}
      <div style={{ flex: 1, overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>
        {files.map((file, idx) => (
          <div
            key={`${file.fileName}_${idx}`}
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: 10,
              overflow: "hidden",
              background: "var(--bg-surface)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "7px 11px",
                background: "var(--bg-subtle)",
                borderBottom: "1px solid var(--border-hairline)",
                fontSize: 12,
              }}
            >
              <span
                className="mono"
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
                <FileCode2 size={13} color="var(--text-muted)" />
                {file.fileName}
              </span>
              <span className="mono" style={{ fontSize: 11.5, flexShrink: 0 }}>
                <span style={{ color: "var(--status-ok)", marginRight: 6 }}>+{file.additions}</span>
                <span style={{ color: "var(--status-danger)" }}>-{file.deletions}</span>
              </span>
            </div>

            {file.hunks.length > 0 ? (
              <div style={{ overflowX: "auto" }}>
                <DiffView
                  data={{
                    oldFile: { fileName: file.fileName, fileLang: file.fileLang },
                    newFile: { fileName: file.fileName, fileLang: file.fileLang },
                    hunks: file.hunks,
                  }}
                  diffViewTheme={theme}
                  diffViewMode={splitMode ? DiffModeEnum.Split : DiffModeEnum.Unified}
                  diffViewHighlight={true}
                  diffViewFontSize={12}
                  diffViewWrap={false}
                />
              </div>
            ) : (
              <div style={{ padding: "8px 12px", fontSize: 12, color: "var(--text-muted)" }}>
                二进制或模式变更文件（无文本 hunk）。
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
