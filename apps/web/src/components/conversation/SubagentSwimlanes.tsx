import { lazy, memo, Suspense, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Clock,
  Layers,
  OctagonX,
  Sparkles,
} from "lucide-react";
import {
  formatDurationHuman,
  isHighErrorRate,
  type NativeSubagentLane,
} from "../../lib/chat-stream.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import { cleanToolDisplayPath } from "./helpers.js";
const SubagentDetailDrawer = lazy(() =>
  import("./SubagentDetailDrawer.js").then((m) => ({ default: m.SubagentDetailDrawer })),
);
import {
  classifyToolTimelineErrors,
  formatHumanToolSummary,
} from "./ToolTimelineGroup.js";

const RAW_INTERNAL_ID_RE =
  /\b(?:ws|sess|bot|node|run|turn|chk)_[a-f0-9-]{6,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32}\b|\b(?:subagent|agent|worker|swarm)[-_][0-9a-f]{6,32}\b/gi;
const TRUNCATED_AGENT_HEX_RE =
  /\b(subagent|agent|worker)\s*[:#_-]?\s*(?=[0-9a-f]{6,16}\b)(?:[0-9a-f]*\d[0-9a-f]*|[0-9a-f]{8,16})\b/gi;

/**
 * Strips raw internal IDs (`ws_98b7...`, `sess_...`, UUIDs, 32-char hex, and truncated
 * 8-hex fallback labels like `Subagent 2c1f07ac` / `Agent a1b2c3d4`) from displayed titles & labels
 * so delegation/subagent cards emphasize Bot/Role names and concise human task descriptions.
 */
export function sanitizeInternalIds(text: string): string {
  if (!text) return "";
  return text
    .replace(RAW_INTERNAL_ID_RE, "")
    .replace(TRUNCATED_AGENT_HEX_RE, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/\s*[·•|-]\s*(?=[·•|-]|$)/g, "")
    .replace(/^\s*[·•|-]\s*/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function resolveCleanSubagentRole(lane: NativeSubagentLane, idx: number): string {
  const cleaned = sanitizeInternalIds(lane.role || "");
  if (!cleaned || /^(?:subagent|agent|worker)$/i.test(cleaned)) {
    return `子代理 #${idx + 1}`;
  }
  return cleaned;
}

function getShortModelName(model?: string): string {
  if (!model) return "";
  const trimmed = model.trim();
  if (trimmed.length <= 24) return trimmed;
  return `${trimmed.slice(0, 22)}…`;
}

function getLaneStatusDisplay(
  status: NativeSubagentLane["status"],
  highErrorRate: boolean,
): {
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
      return highErrorRate
        ? { label: "高错完成", badgeClass: "ui-badge-warn" }
        : { label: "已完成", badgeClass: "ui-badge-ok" };
  }
}

export interface SubagentSwimlanesProps {
  lanes: NativeSubagentLane[];
  compact?: boolean;
  sessionId?: string;
  hubUrl?: string;
  theme?: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
  /** Optional hook if parent wants to handle drill-down instead of built-in drawer. */
  onSelectLane?: (lane: NativeSubagentLane) => void;
}

export const SubagentSwimlanes = memo(function SubagentSwimlanes({
  lanes,
  compact = false,
  sessionId,
  hubUrl,
  theme = "light",
  onOpenFile,
  onOpenWebPreview,
  linkContext,
  onSelectLane,
}: SubagentSwimlanesProps) {
  const [selectedLaneId, setSelectedLaneId] = useState<string | null>(null);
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

  const laneMetrics = useMemo(() => {
    return lanes.map((lane, idx) => {
      const cleanRole = resolveCleanSubagentRole(lane, idx);
      const localErrorInfo = classifyToolTimelineErrors(lane.tools);
      const stepCount = Math.max(lane.stepCount ?? 0, lane.tools.length);
      const errorCount = Math.max(lane.errorCount ?? 0, localErrorInfo.errorCount);
      const successCount =
        lane.successCount !== undefined
          ? lane.successCount
          : Math.max(0, stepCount - errorCount);
      const highError = Boolean(
        lane.highErrorRate ||
          localErrorInfo.severity === "warning" ||
          (localErrorInfo.severity === "fatal" && errorCount > 0) ||
          isHighErrorRate(stepCount, errorCount, localErrorInfo.maxConsecutiveErrors),
      );
      const endTs =
        lane.status === "running"
          ? nowMs
          : (lane.completedAt ??
            lane.finishedAt ??
            (lane.startedAt > 0 && lane.durationMs !== undefined
              ? lane.startedAt + lane.durationMs
              : 0));
      const elapsedMs =
        lane.status === "running" && lane.startedAt > 0
          ? Math.max(0, nowMs - lane.startedAt)
          : (lane.durationMs ??
            (lane.startedAt > 0 && endTs >= lane.startedAt
              ? endTs - lane.startedAt
              : lane.tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0)));
      const laneTokens =
        (lane.usage?.inputTokens ?? 0) + (lane.usage?.outputTokens ?? 0);
      return {
        lane,
        idx,
        cleanRole,
        localErrorInfo,
        stepCount,
        successCount,
        errorCount,
        highError,
        elapsedMs,
        startTs: lane.startedAt,
        endTs,
        laneTokens,
      };
    });
  }, [lanes, nowMs]);

  if (lanes.length === 0) return null;

  const runningCount = laneMetrics.filter((m) => m.lane.status === "running").length;
  const completedCount = laneMetrics.filter(
    (m) => m.lane.status === "done" && !m.highError,
  ).length;
  const warningOrFailedCount = laneMetrics.filter(
    (m) => m.lane.status === "error" || m.highError,
  ).length;

  // Wall-clock elapsed & parallel time saved when >= 2 lanes have independent durations
  const timedLanes = laneMetrics.filter((m) => m.elapsedMs > 0);
  const sumDurationMs = timedLanes.reduce((acc, m) => acc + m.elapsedMs, 0);
  const validStarts = laneMetrics.map((m) => m.startTs).filter((ts) => ts > 0);
  const validEnds = laneMetrics.map((m) => m.endTs).filter((ts) => ts > 0);
  const wallClockMs =
    validStarts.length > 0 && validEnds.length > 0
      ? Math.max(0, Math.max(...validEnds) - Math.min(...validStarts))
      : timedLanes.length > 0
        ? Math.max(...timedLanes.map((m) => m.elapsedMs))
        : 0;
  const parallelSavedMs =
    timedLanes.length >= 2 && wallClockMs > 0 && sumDurationMs > wallClockMs
      ? sumDurationMs - wallClockMs
      : 0;
  const totalTokens = laneMetrics.reduce((acc, m) => acc + m.laneTokens, 0);

  const selectedMetric = selectedLaneId
    ? (laneMetrics.find((m) => m.lane.subagentId === selectedLaneId) ?? null)
    : null;

  const handleOpenLane = (lane: NativeSubagentLane) => {
    if (onSelectLane) {
      onSelectLane(lane);
      return;
    }
    setSelectedLaneId(lane.subagentId);
  };

  return (
    <>
      <div
        data-testid="subagent-overview-card"
        className="nous-subagent-overview"
        style={{
          padding: compact ? "8px 9px" : "10px 12px",
        }}
      >
        {/* Compact Overview Header Strip */}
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
              flexWrap: "wrap",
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
            {completedCount > 0 && (
              <span className="ui-badge ui-badge-ok" style={{ fontSize: 10.5 }}>
                <Check size={10} />
                <span>{completedCount} 完成</span>
              </span>
            )}
            {warningOrFailedCount > 0 && (
              <span className="ui-badge ui-badge-warn" style={{ fontSize: 10.5 }}>
                <AlertTriangle size={10} />
                <span>{warningOrFailedCount} 告警</span>
              </span>
            )}
          </span>

          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            {wallClockMs > 0 && (
              <span
                className="mono"
                data-testid="subagent-timing-summary"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <Clock size={11} style={{ flexShrink: 0 }} />
                <span>
                  墙钟 {formatDurationHuman(wallClockMs)}
                  {parallelSavedMs >= 1000
                    ? ` · 并行节省 ${formatDurationHuman(parallelSavedMs)}`
                    : ""}
                </span>
              </span>
            )}
            {totalTokens > 0 && (
              <span className="ui-badge mono" data-testid="subagent-token-pill" style={{ fontSize: 10.5 }}>
                <Sparkles size={10} />
                <span>{formatTokenCompact(totalTokens)} tokens</span>
              </span>
            )}
          </span>
        </div>

        {/* Responsive Per-Subagent Card Matrix */}
        <div
          className="nous-subagent-grid"
          data-compact={compact ? "true" : "false"}
        >
          {laneMetrics.map((m) => {
            const {
              lane,
              cleanRole,
              localErrorInfo,
              stepCount,
              successCount,
              errorCount,
              highError,
              elapsedMs,
            } = m;
            const statusMeta = getLaneStatusDisplay(lane.status, highError);
            const runningStep = lane.tools.find((t) => t.status === "running");
            const cleanPromptPreview = lane.promptPreview
              ? sanitizeInternalIds(lane.promptPreview)
              : lane.prompt
                ? sanitizeInternalIds(lane.prompt).slice(0, 140)
                : "";
            const liveActivityText =
              lane.currentAction ||
              (runningStep ? cleanToolDisplayPath(runningStep.label) : "");
            const conclusionPreview = (lane.summaryPreview || lane.finalReport || "")
              .replace(/\s+/g, " ")
              .trim();
            const topErrorGroup = lane.errorGroups?.[0];
            const topErrorSample = topErrorGroup?.sampleMessage || topErrorGroup?.key || "";
            const humanSummary =
              lane.tools.length > 0 ? formatHumanToolSummary(lane.tools) : "";
            const shortModel = getShortModelName(lane.model);

            return (
              <button
                key={lane.subagentId}
                type="button"
                data-testid="subagent-lane-card"
                data-subagent-id={lane.subagentId}
                data-status={lane.status}
                data-high-error-rate={highError ? "true" : "false"}
                className="nous-subagent-lane-card"
                onClick={() => handleOpenLane(lane)}
                style={{
                  padding: compact ? "8px 9px" : "10px 11px",
                  borderColor:
                    lane.status === "error" || highError
                      ? "color-mix(in srgb, var(--status-danger) 36%, var(--border-hairline))"
                      : lane.status === "running"
                        ? "color-mix(in srgb, var(--accent-primary) 40%, var(--border-hairline))"
                        : undefined,
                }}
              >
                {/* 1. Identity & Status Row */}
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
                      gap: 5,
                      minWidth: 0,
                      flex: 1,
                    }}
                  >
                    {lane.status === "running" ? (
                      <span className="status-dot running" style={{ flexShrink: 0 }} />
                    ) : lane.status === "error" || highError ? (
                      <AlertTriangle
                        size={12.5}
                        color={lane.status === "error" ? "var(--status-danger)" : "var(--status-warn)"}
                        style={{ flexShrink: 0 }}
                      />
                    ) : lane.status === "cancelled" ? (
                      <OctagonX size={12.5} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                    ) : (
                      <Check size={12.5} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                    )}
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 650,
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={cleanRole}
                    >
                      {cleanRole}
                    </span>
                    {lane.agentType && (
                      <span
                        className="ui-badge mono"
                        style={{ fontSize: 9.5, padding: "0 5px", flexShrink: 0 }}
                      >
                        {lane.agentType}
                      </span>
                    )}
                    {shortModel && (
                      <span
                        className="ui-badge mono"
                        style={{ fontSize: 9.5, padding: "0 5px", flexShrink: 0 }}
                        title={lane.model}
                      >
                        {shortModel}
                      </span>
                    )}
                  </span>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    {m.laneTokens > 0 && (
                      <span
                        className="mono"
                        data-testid="subagent-lane-tokens"
                        style={{
                          fontSize: 10,
                          color: "var(--text-muted)",
                          fontVariantNumeric: "tabular-nums",
                        }}
                        title={`Token 用量：${formatTokenCompact(m.laneTokens)}`}
                      >
                        {formatTokenCompact(m.laneTokens)} tok
                      </span>
                    )}
                    {elapsedMs > 0 && (
                      <span
                        className="mono"
                        data-testid="subagent-lane-duration"
                        style={{
                          fontSize: 10.5,
                          color: "var(--text-muted)",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {formatDurationHuman(elapsedMs)}
                      </span>
                    )}
                    <span className={`ui-badge ${statusMeta.badgeClass}`} style={{ fontSize: 10 }}>
                      {statusMeta.label}
                    </span>
                  </span>
                </div>

                {/* 2. Goal / Live Activity Line */}
                {lane.status === "running" ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, width: "100%" }}>
                    {(liveActivityText || cleanPromptPreview) && (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-secondary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={liveActivityText || cleanPromptPreview}
                      >
                        {liveActivityText || cleanPromptPreview}
                      </div>
                    )}
                    {lane.thinkingPreview && (
                      <div
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          fontStyle: "italic",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={lane.thinkingPreview}
                      >
                        {lane.thinkingPreview}
                      </div>
                    )}
                  </div>
                ) : cleanPromptPreview ? (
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
                ) : null}

                {/* 3. Health & Progress Strip */}
                <div
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    flexWrap: "wrap",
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
                    title={humanSummary || `${stepCount} 步 · 成功 ${successCount}`}
                  >
                    {stepCount} 步
                    {humanSummary
                      ? ` · ${humanSummary}`
                      : successCount > 0 || errorCount > 0
                        ? ` · 成功 ${successCount}${errorCount > 0 ? ` · ${errorCount} 次失败` : ""}`
                        : ""}
                  </span>

                  {(highError || lane.status === "error") && errorCount > 0 ? (
                    <span
                      data-testid="subagent-error-alert-badge"
                      className={`ui-badge ${lane.status === "error" || (stepCount > 0 && errorCount / stepCount >= 0.5) ? "ui-badge-danger" : "ui-badge-warn"}`}
                      style={{
                        fontSize: 10,
                        maxWidth: "100%",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={`${errorCount} 次失败${topErrorSample ? ` · ${topErrorSample}` : ""}`}
                    >
                      <AlertTriangle size={10} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                        ⚠ {errorCount} 次失败{topErrorSample ? ` · ${topErrorSample}` : ""}
                      </span>
                    </span>
                  ) : !highError && localErrorInfo.severity === "recovered" && errorCount > 0 ? (
                    <span className="nous-tool-recovered-note" style={{ fontSize: 10 }}>
                      {localErrorInfo.recoveredCount} 恢复
                    </span>
                  ) : null}
                </div>

                {/* 4. Conclusion Preview (2-line clamp) */}
                {conclusionPreview && lane.status !== "running" && (
                  <div
                    data-testid="subagent-conclusion-preview"
                    className="nous-subagent-conclusion-preview"
                    title={conclusionPreview}
                  >
                    {conclusionPreview}
                  </div>
                )}

                {/* 5. Drill-Down Affordance */}
                <div
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    paddingTop: 4,
                    borderTop: "1px dashed var(--border-hairline)",
                    fontSize: 11,
                    color: "var(--accent-primary)",
                    fontWeight: 500,
                  }}
                >
                  <span>查看轨迹与汇报</span>
                  <ArrowUpRight size={12} style={{ flexShrink: 0 }} />
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {selectedMetric && (
        <Suspense fallback={null}>
          <SubagentDetailDrawer
            lane={selectedMetric.lane}
            cleanRole={selectedMetric.cleanRole}
            sessionId={sessionId}
            hubUrl={hubUrl}
            theme={theme}
            onClose={() => setSelectedLaneId(null)}
            onOpenFile={onOpenFile}
            onOpenWebPreview={onOpenWebPreview}
            linkContext={linkContext}
          />
        </Suspense>
      )}
    </>
  );
});
