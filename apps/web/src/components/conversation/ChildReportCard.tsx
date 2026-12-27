import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Clock, Columns2, MessageSquareShare } from "lucide-react";
import { dispatchOpenSplitSession } from "../../hooks/useCockpitNavigation.js";
import type { SessionSummary } from "../../lib/api.js";
import { formatDurationHuman } from "../../lib/chat-stream.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import "../../styles/split-view-v2.css";
import {
  HEARTBEAT_STATUS_RE,
  truncateMarkdownSafely,
  type GroupedChildReport,
} from "./helpers.js";

export function getChildReportStatusDisplay(status?: string): { label: string; badgeClass: string } | null {
  const raw = status?.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "succeeded" || lower === "completed" || lower === "ok" || lower === "success" || lower === "done") {
    return { label: "已完成", badgeClass: "ui-badge-ok" };
  }
  if (lower === "failed" || lower === "error" || lower === "timeout") {
    return { label: "执行失败", badgeClass: "ui-badge-danger" };
  }
  if (lower === "cancelled" || lower === "canceled") {
    return { label: "已中止", badgeClass: "" };
  }
  if (HEARTBEAT_STATUS_RE.test(lower)) {
    return { label: "执行中", badgeClass: "ui-badge-accent" };
  }
  return { label: raw, badgeClass: "" };
}

export function ChildReportCard({
  report,
  childSession,
  theme,
  onOpenChildSession,
  onOpenSplitSession,
  onOpenFile,
}: {
  report: GroupedChildReport;
  childSession?: SessionSummary;
  theme: "light" | "dark";
  onOpenChildSession?: (childSessionId: string) => void;
  onOpenSplitSession?: (childSessionId: string) => void;
  onOpenFile?: (filePath: string) => void;
}) {
  const [heartbeatsOpen, setHeartbeatsOpen] = useState(false);
  const [expandedInline, setExpandedInline] = useState(false);

  const statusDisplay = getChildReportStatusDisplay(report.status);
  const durationMs = useMemo(() => {
    if (!childSession) return 0;
    const endTs = Math.max(childSession.updatedAt || 0, report.createdAt || 0);
    return endTs > childSession.createdAt ? endTs - childSession.createdAt : 0;
  }, [childSession, report.createdAt]);

  const { preview, truncated } = useMemo(
    () => truncateMarkdownSafely(report.finalBody || "_（无正文内容）_"),
    [report.finalBody],
  );

  const renderedMarkdown = expandedInline ? report.finalBody || "_（无正文内容）_" : preview;
  const showFade = truncated && !expandedInline;

  return (
    <div
      className="nous-child-report-card"
      data-testid="child-report-card"
      data-status={report.status ?? ""}
      style={{
        border: "1px solid var(--border-hairline)",
        borderLeft: "3px solid var(--accent-teal)",
        borderRadius: 10,
        padding: "10px 14px",
        background: "var(--bg-surface)",
        boxShadow: "var(--shadow-xs)",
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
          flexWrap: "wrap",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, flexWrap: "wrap" }}>
          <MessageSquareShare size={14} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
          <span>子 Bot 协作回报 · {report.botName}</span>
          {statusDisplay && (
            <span className={`ui-badge ${statusDisplay.badgeClass}`} title={report.status}>
              {statusDisplay.label}
            </span>
          )}
          {durationMs > 0 && (
            <span className="mono" style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
              · {formatDurationHuman(durationMs)}
            </span>
          )}
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {report.childSessionId && (
            <button
              type="button"
              data-testid="child-report-split-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs nous-child-split-btn"
              title="在右侧分屏对比查看该子会话"
              onClick={() => {
                if (onOpenSplitSession) {
                  onOpenSplitSession(report.childSessionId!);
                } else {
                  dispatchOpenSplitSession(report.childSessionId!);
                }
              }}
            >
              <Columns2 size={12} style={{ flexShrink: 0 }} />
              <span>分屏查看</span>
            </button>
          )}
          {report.childSessionId && onOpenChildSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => onOpenChildSession(report.childSessionId!)}
            >
              查看子会话全文
            </button>
          )}
        </div>
      </div>

      {report.heartbeats.length > 0 && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 8,
            background: "var(--bg-subtle)",
            overflow: "hidden",
          }}
        >
          <button
            type="button"
            data-testid="child-report-heartbeats-toggle"
            onClick={() => setHeartbeatsOpen((v) => !v)}
            style={{
              width: "100%",
              border: "none",
              background: "transparent",
              padding: "5px 10px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--text-muted)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Clock size={11} />
              <span>过程心跳日志 ({report.heartbeats.length} 条)</span>
            </span>
            {heartbeatsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {heartbeatsOpen && (
            <div
              style={{
                borderTop: "1px solid var(--border-hairline)",
                padding: "7px 10px",
                maxHeight: 200,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 4,
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              {report.heartbeats.map((hb, idx) => (
                <div key={idx} className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {hb}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="nous-child-report-body" style={{ position: "relative", fontSize: 13 }}>
        <MarkdownRenderer
          content={renderedMarkdown}
          eventId={`cr_${report.eventId}_${report.botName}`}
          theme={theme}
          onFileClick={onOpenFile}
        />
        {showFade && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 44,
              background: "linear-gradient(to top, var(--bg-surface) 18%, transparent)",
              pointerEvents: "none",
            }}
          />
        )}
      </div>

      {truncated && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {report.childSessionId && onOpenChildSession && (
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              onClick={() => onOpenChildSession(report.childSessionId!)}
            >
              查看子会话全文
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setExpandedInline((v) => !v)}
          >
            {expandedInline ? "收起摘要" : "在此展开完整回报"}
          </button>
        </div>
      )}
    </div>
  );
}
