import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Layers,
  OctagonX,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  formatDurationHuman,
  formatToolPayload,
  type NativeSubagentLane,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import { cleanToolDisplayPath } from "./helpers.js";
import {
  classifyToolTimelineErrors,
  formatHumanToolSummary,
} from "./ToolTimelineGroup.js";

const RAW_INTERNAL_ID_RE =
  /\b(?:ws|sess|bot|node|run|turn|chk)_[a-f0-9-]{6,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Strips raw internal IDs (`ws_98b7...`, `sess_...`, UUIDs) from displayed titles & labels
 * so delegation/subagent cards emphasize Bot/Role names and concise human task descriptions.
 */
export function sanitizeInternalIds(text: string): string {
  if (!text) return "";
  return text
    .replace(RAW_INTERNAL_ID_RE, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/\s*[·•|-]\s*(?=[·•|-]|$)/g, "")
    .replace(/^\s*[·•|-]\s*/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function resolveCleanSubagentRole(lane: NativeSubagentLane, idx: number): string {
  const cleaned = sanitizeInternalIds(lane.role || "");
  if (!cleaned || /^subagent$/i.test(cleaned)) {
    return `子代理 #${idx + 1}`;
  }
  return cleaned;
}

function SubagentStepIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
    case "edit":
      return <FileText size={12} style={{ flexShrink: 0 }} />;
    case "exec":
      return <Terminal size={12} style={{ flexShrink: 0 }} />;
    case "delegate":
      return <Sparkles size={12} style={{ flexShrink: 0 }} />;
    case "browser":
      return <Globe size={12} style={{ flexShrink: 0 }} />;
    case "knowledge":
      return <Brain size={12} style={{ flexShrink: 0 }} />;
    default:
      return <Wrench size={12} style={{ flexShrink: 0 }} />;
  }
}

function getLaneStatusDisplay(status: NativeSubagentLane["status"]): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case "running":
      return { label: "运行中", badgeClass: "ui-badge-accent" };
    case "error":
      return { label: "报错", badgeClass: "ui-badge-danger" };
    case "cancelled":
      return { label: "已中止", badgeClass: "" };
    case "done":
    default:
      return { label: "已完成", badgeClass: "ui-badge-ok" };
  }
}

export interface SubagentSwimlanesProps {
  lanes: NativeSubagentLane[];
  compact?: boolean;
}

export function SubagentSwimlanes({ lanes, compact = false }: SubagentSwimlanesProps) {
  const [expandedLanes, setExpandedLanes] = useState<Record<string, boolean>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasRunningLane = lanes.some((lane) => lane.status === "running");

  useEffect(() => {
    if (!hasRunningLane) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningLane]);

  if (lanes.length === 0) return null;

  const runningCount = lanes.filter((l) => l.status === "running").length;
  const totalIsolatedSteps = lanes.reduce((acc, l) => acc + l.tools.length, 0);

  return (
    <div
      data-testid="subagent-swimlanes"
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 10,
        background: "color-mix(in srgb, var(--bg-subtle) 65%, var(--bg-surface))",
        padding: compact ? "8px 9px" : "9px 11px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {/* Header Summary Strip */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          fontSize: 12,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontWeight: 600,
            color: "var(--text-primary)",
          }}
        >
          <Layers size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span>并发子代理 · {lanes.length} 路</span>
          {runningCount > 0 && (
            <span className="ui-badge ui-badge-accent" style={{ fontSize: 10.5 }}>
              <span className="status-dot running" />
              <span>{runningCount} 运行中</span>
            </span>
          )}
        </span>
        <span
          className="mono"
          style={{ fontSize: 11, color: "var(--text-muted)" }}
          title="子代理内部工具调用与主会话步数隔离，不计入主会话滚新阈值"
        >
          {totalIsolatedSteps} 步隔离调用
        </span>
      </div>

      {/* Responsive 2-column desktop (>= 680px) / 1-column narrow grid */}
      <div
        className="nous-subagent-grid"
        data-compact={compact ? "true" : "false"}
      >
        {lanes.map((lane, laneIdx) => {
          const laneOpen = Boolean(expandedLanes[lane.subagentId]);
          const statusMeta = getLaneStatusDisplay(lane.status);
          const errorInfo = classifyToolTimelineErrors(lane.tools);
          const runningStep = lane.tools.find((t) => t.status === "running");
          const elapsedMs =
            lane.status === "running" && lane.startedAt > 0
              ? Math.max(0, nowMs - lane.startedAt)
              : (lane.durationMs ??
                (lane.startedAt > 0 && lane.finishedAt && lane.finishedAt >= lane.startedAt
                  ? lane.finishedAt - lane.startedAt
                  : lane.tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0)));
          const humanSummary = lane.tools.length > 0 ? formatHumanToolSummary(lane.tools) : "";
          const cleanRole = resolveCleanSubagentRole(lane, laneIdx);
          const cleanPromptPreview = lane.promptPreview
            ? sanitizeInternalIds(lane.promptPreview)
            : "";

          return (
            <div
              key={lane.subagentId}
              data-testid="subagent-swimlane-card"
              data-subagent-id={lane.subagentId}
              data-status={lane.status}
              style={{
                border:
                  lane.status === "running"
                    ? "1px solid color-mix(in srgb, var(--accent-primary) 38%, var(--border-hairline))"
                    : "1px solid var(--border-hairline)",
                borderRadius: 9,
                background: "var(--bg-surface)",
                overflow: "hidden",
                display: "flex",
                flexDirection: "column",
                minWidth: 0,
              }}
            >
              <button
                type="button"
                data-testid="subagent-lane-toggle"
                onClick={() =>
                  setExpandedLanes((prev) => ({ ...prev, [lane.subagentId]: !prev[lane.subagentId] }))
                }
                style={{
                  width: "100%",
                  border: "none",
                  background: "transparent",
                  padding: compact ? "7px 9px" : "8px 10px",
                  cursor: "pointer",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  textAlign: "left",
                }}
              >
                <div
                  style={{
                    width: "100%",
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
                      gap: 6,
                      minWidth: 0,
                      flex: 1,
                    }}
                  >
                    {lane.status === "running" ? (
                      <span className="status-dot running" style={{ flexShrink: 0 }} />
                    ) : lane.status === "error" ? (
                      <AlertTriangle size={12} color="var(--status-danger)" style={{ flexShrink: 0 }} />
                    ) : lane.status === "cancelled" ? (
                      <OctagonX size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                    ) : (
                      <Check size={12} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                    )}
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={cleanRole}
                    >
                      {cleanRole}
                    </span>
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                    <span className={`ui-badge ${statusMeta.badgeClass}`} style={{ fontSize: 10 }}>
                      {statusMeta.label}
                    </span>
                    {laneOpen ? (
                      <ChevronDown size={13} color="var(--text-muted)" />
                    ) : (
                      <ChevronRight size={13} color="var(--text-muted)" />
                    )}
                  </span>
                </div>

                {cleanPromptPreview && (
                  <div
                    style={{
                      width: "100%",
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={cleanPromptPreview}
                  >
                    {cleanPromptPreview}
                  </div>
                )}

                {/* Isolated Step Count, Human Activity Summary & Elapsed Time */}
                <div
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11,
                    color: "var(--text-muted)",
                  }}
                >
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                      flex: 1,
                    }}
                    title={runningStep ? `${runningStep.label} · ${runningStep.detail}` : humanSummary}
                  >
                    {lane.tools.length} 步
                    {runningStep
                      ? ` · ${cleanToolDisplayPath(runningStep.label)}`
                      : humanSummary
                        ? ` · ${humanSummary}`
                        : ""}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                    {errorInfo.severity === "recovered" && (
                      <span className="nous-tool-recovered-note" style={{ fontSize: 10 }}>
                        {errorInfo.recoveredCount} 恢复
                      </span>
                    )}
                    {errorInfo.severity === "fatal" && (
                      <span className="ui-badge ui-badge-danger" style={{ fontSize: 10 }}>
                        {errorInfo.errorCount} 错
                      </span>
                    )}
                    {elapsedMs > 0 && (
                      <span
                        className="mono"
                        style={{ fontSize: 10.5, fontVariantNumeric: "tabular-nums" }}
                      >
                        {formatDurationHuman(elapsedMs)}
                      </span>
                    )}
                  </span>
                </div>
              </button>

              {/* Expandable Per-Subagent Tool Trace */}
              {laneOpen && (
                <div
                  data-testid="subagent-lane-trace"
                  style={{
                    borderTop: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {lane.tools.length === 0 ? (
                    <div
                      style={{
                        padding: "7px 10px",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      {lane.summaryPreview ||
                        (lane.status === "running" ? "子代理正在启动或思考中…" : "无内部工具调用")}
                    </div>
                  ) : (
                    lane.tools.map((step, stepIdx) => {
                      const stepKey = `${lane.subagentId}:${step.id}`;
                      const stepOpen = Boolean(expandedSteps[stepKey]);
                      const isStepError = step.status === "error" || Boolean(step.isError);
                      const isRecoveredStepError =
                        isStepError &&
                        errorInfo.severity === "recovered" &&
                        stepIdx < lane.tools.length - 1;
                      const cleanDetail = step.detail ? cleanToolDisplayPath(step.detail) : "";
                      const formattedInput = step.input !== undefined ? formatToolPayload(step.input) : "";
                      const formattedOutput = step.output !== undefined ? formatToolPayload(step.output) : "";
                      return (
                        <div
                          key={step.id}
                          style={{ borderBottom: "1px solid var(--border-hairline)" }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSteps((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))
                            }
                            style={{
                              width: "100%",
                              border: "none",
                              background: "transparent",
                              padding: "6px 10px",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                              cursor: "pointer",
                              fontSize: 11.5,
                              color:
                                step.status === "cancelled"
                                  ? "var(--text-muted)"
                                  : "var(--text-primary)",
                              textAlign: "left",
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                minWidth: 0,
                                flex: 1,
                                overflow: "hidden",
                              }}
                            >
                              <SubagentStepIcon category={step.category} />
                              <span style={{ fontWeight: 500, flexShrink: 0, whiteSpace: "nowrap" }}>
                                {cleanToolDisplayPath(step.label)}
                              </span>
                              {cleanDetail && (
                                <span
                                  className="mono"
                                  title={step.detail}
                                  style={{
                                    fontSize: 10.5,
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
                                gap: 5,
                                flexShrink: 0,
                                whiteSpace: "nowrap",
                              }}
                            >
                              {step.durationMs !== undefined && step.durationMs > 0 && (
                                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                  {formatDurationHuman(step.durationMs)}
                                </span>
                              )}
                              {step.status === "running" && <span className="status-dot running" />}
                              {isRecoveredStepError ? (
                                <span className="ui-badge ui-badge-warn">已恢复</span>
                              ) : isStepError ? (
                                <span className="ui-badge ui-badge-danger">error</span>
                              ) : null}
                              {stepOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            </span>
                          </button>
                          {stepOpen && (
                            <div
                              style={{
                                padding: "0 10px 8px",
                                display: "flex",
                                flexDirection: "column",
                                gap: 6,
                              }}
                            >
                              {formattedInput && (
                                <pre
                                  className="mono"
                                  style={{
                                    margin: 0,
                                    padding: 6,
                                    borderRadius: 6,
                                    background: "var(--bg-code)",
                                    fontSize: 11,
                                    overflowX: "auto",
                                    maxHeight: 160,
                                    whiteSpace: "pre-wrap",
                                    wordBreak: "break-word",
                                  }}
                                >
                                  {formattedInput.length > 2500
                                    ? `${formattedInput.slice(0, 2500)}\n…(已截断)`
                                    : formattedInput}
                                </pre>
                              )}
                              {formattedOutput && (
                                <pre
                                  className="mono"
                                  style={{
                                    margin: 0,
                                    padding: 6,
                                    borderRadius: 6,
                                    background: isRecoveredStepError
                                      ? "var(--status-warn-bg)"
                                      : isStepError
                                        ? "var(--status-danger-bg)"
                                        : "var(--bg-code)",
                                    color: isRecoveredStepError
                                      ? "var(--status-warn)"
                                      : isStepError
                                        ? "var(--status-danger)"
                                        : "var(--text-primary)",
                                    fontSize: 11,
                                    overflowX: "auto",
                                    maxHeight: 180,
                                    whiteSpace: "pre-wrap",
                                    wordBreak: "break-word",
                                  }}
                                >
                                  {formattedOutput.length > 2500
                                    ? `${formattedOutput.slice(0, 2500)}\n…(已截断)`
                                    : formattedOutput}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
