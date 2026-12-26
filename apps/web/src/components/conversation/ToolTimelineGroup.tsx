import { useEffect, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  OctagonX,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  formatDurationHuman,
  formatToolPayload,
  groupSubagentToolSteps,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import { cleanToolDisplayPath, summarizeToolsByCategory } from "./helpers.js";
import { SubagentSwimlanes } from "./SubagentSwimlanes.js";
export { SubagentSwimlanes } from "./SubagentSwimlanes.js";
export {
  AcpExtensionChipList,
  ProviderFailoverBanner,
  formatAcpExtensionChipMeta,
  formatFailoverBannerMeta,
  formatFailoverErrorClassLabel,
} from "./FailoverExtensionBadge.js";

export function ToolCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
    case "edit":
      return <FileText size={13} style={{ flexShrink: 0 }} />;
    case "exec":
      return <Terminal size={13} style={{ flexShrink: 0 }} />;
    case "delegate":
      return <Sparkles size={13} style={{ flexShrink: 0 }} />;
    case "browser":
      return <Globe size={13} style={{ flexShrink: 0 }} />;
    case "knowledge":
      return <Brain size={13} style={{ flexShrink: 0 }} />;
    default:
      return <Wrench size={13} style={{ flexShrink: 0 }} />;
  }
}

export function ToolTimelineGroup({ tools }: { tools: ToolExecutionStep[] }) {
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  if (tools.length === 0) return null;

  const { parentTools, lanes: subagentLanes } = groupSubagentToolSteps(tools);
  if (parentTools.length === 0 && subagentLanes.length === 0) return null;

  const totalMs = parentTools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
  const runningStep = parentTools.find((t) => t.status === "running");
  const cancelledCount = parentTools.filter((t) => t.status === "cancelled").length;
  const errorCount = parentTools.filter((t) => t.status === "error").length;
  const categorySummary = summarizeToolsByCategory(parentTools);

  const parentGroupEl = parentTools.length > 0 ? (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 10,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        data-testid="tool-group-toggle"
        onClick={() => setGroupOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "7px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: "pointer",
          color: "var(--text-secondary)",
          fontSize: 12.5,
          textAlign: "left",
        }}
      >
        <span
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minWidth: 0,
            flex: 1,
            overflow: "hidden",
          }}
        >
          {runningStep ? (
            <span className="status-dot running" style={{ flexShrink: 0 }} />
          ) : cancelledCount > 0 ? (
            <OctagonX size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Check
              size={13}
              color={errorCount > 0 ? "var(--status-warn)" : "var(--status-ok)"}
              style={{ flexShrink: 0 }}
            />
          )}
          <span
            style={{
              fontWeight: 500,
              color: cancelledCount > 0 && !runningStep ? "var(--text-muted)" : "var(--text-primary)",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {runningStep
              ? `执行中 · ${cleanToolDisplayPath(runningStep.label)}`
              : cancelledCount > 0
                ? `已中止 (${parentTools.length} 步)`
                : `${parentTools.length} 步工具${totalMs > 0 ? ` · ${formatDurationHuman(totalMs)}` : ""}`}
          </span>
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={categorySummary}
          >
            {categorySummary}
          </span>
          {errorCount > 0 && (
            <span className="ui-badge ui-badge-danger" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
              {errorCount} 报错
            </span>
          )}
          {cancelledCount > 0 && !runningStep && (
            <span className="ui-badge" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
              已中止
            </span>
          )}
        </span>
        {groupOpen ? (
          <ChevronDown size={14} style={{ flexShrink: 0 }} />
        ) : (
          <ChevronRight size={14} style={{ flexShrink: 0 }} />
        )}
      </button>

      {groupOpen && (
        <div
          style={{
            borderTop: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {parentTools.map((step) => {
            const open = Boolean(expandedSteps[step.id]);
            const isCancelled = step.status === "cancelled";
            const formattedInput = step.input !== undefined ? formatToolPayload(step.input) : "";
            const formattedOutput = step.output !== undefined ? formatToolPayload(step.output) : "";
            const cleanDetail = step.detail ? cleanToolDisplayPath(step.detail) : "";
            return (
              <div
                key={step.id}
                style={{
                  borderBottom: "1px solid var(--border-hairline)",
                  opacity: isCancelled ? 0.72 : 1,
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedSteps((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                  }
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    padding: "7px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    cursor: "pointer",
                    fontSize: 12,
                    color: isCancelled ? "var(--text-muted)" : "var(--text-primary)",
                    textAlign: "left",
                  }}
                >
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      minWidth: 0,
                      flex: 1,
                      overflow: "hidden",
                    }}
                  >
                    <ToolCategoryIcon category={step.category} />
                    <span style={{ fontWeight: 500, flexShrink: 0, whiteSpace: "nowrap" }}>
                      {cleanToolDisplayPath(step.label)}
                    </span>
                    {cleanDetail && (
                      <span
                        className="mono"
                        title={step.detail}
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          flex: 1,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {cleanDetail}
                      </span>
                    )}
                  </span>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {step.durationMs !== undefined && step.durationMs > 0 && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {formatDurationHuman(step.durationMs)}
                      </span>
                    )}
                    {step.status === "running" && <span className="status-dot running" />}
                    {isCancelled && <span className="ui-badge">已中止</span>}
                    {step.isError && <span className="ui-badge ui-badge-danger">error</span>}
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                </button>
                {open && (
                  <div style={{ padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
                    {formattedInput && (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>入参</div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: 8,
                            borderRadius: 7,
                            background: "var(--bg-code)",
                            fontSize: 11.5,
                            overflowX: "auto",
                            maxHeight: 220,
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {formattedInput.length > 4000
                            ? `${formattedInput.slice(0, 4000)}\n…(已截断)`
                            : formattedInput}
                        </pre>
                      </div>
                    )}
                    {formattedOutput && (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>输出</div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: 8,
                            borderRadius: 7,
                            background: step.isError ? "var(--status-danger-bg)" : "var(--bg-code)",
                            color: step.isError ? "var(--status-danger)" : "var(--text-primary)",
                            fontSize: 11.5,
                            overflowX: "auto",
                            maxHeight: 260,
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {formattedOutput.length > 4000
                            ? `${formattedOutput.slice(0, 4000)}\n…(已截断)`
                            : formattedOutput}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  ) : null;

  if (subagentLanes.length === 0) {
    return parentGroupEl;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {parentGroupEl}
      <SubagentSwimlanes lanes={subagentLanes} />
    </div>
  );
}

export function ThinkingBlock({
  text,
  durationMs,
  live = false,
}: {
  text: string;
  durationMs?: number;
  live?: boolean;
}) {
  const [open, setOpen] = useState(live);
  useEffect(() => {
    if (live) setOpen(true);
  }, [live]);

  // Single stopwatch lives in the Assistant Turn Shell header; avoid duplicate live timers here (PR-B-3 #1)
  const label = live
    ? "正在深度思考…"
    : `思考过程${durationMs && durationMs > 0 ? ` · ${formatDurationHuman(durationMs)}` : ""}`;

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 10,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        data-testid="thinking-toggle"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "6px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: "pointer",
          fontSize: 12,
          color: "var(--text-muted)",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
          <Brain size={13} color={live ? "var(--accent-primary)" : "var(--text-muted)"} style={{ flexShrink: 0 }} />
          <span style={{ fontWeight: 500 }}>{label}</span>
        </span>
        {open ? <ChevronDown size={13} style={{ flexShrink: 0 }} /> : <ChevronRight size={13} style={{ flexShrink: 0 }} />}
      </button>
      {open && (
        <div
          style={{
            padding: "8px 12px 10px",
            borderTop: "1px solid var(--border-hairline)",
            fontSize: 12.5,
            lineHeight: 1.6,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 280,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
}
