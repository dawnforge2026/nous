import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  GitBranch,
  Globe,
  Loader2,
  OctagonX,
  RefreshCw,
  ShieldAlert,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  DelegationBatchView,
  ExternalDelegationRecord,
  TaskTraceAnomaly,
  TaskTraceBot,
  TaskTraceResponse,
  TaskTraceSession,
} from "../../lib/api.js";
import {
  computeCacheHitPercent,
  extractNativeSubagentLanesFromTurns,
  formatToolPayload,
  groupSubagentToolSteps,
  parseChannelMessage,
  type ConversationTurn,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import { SubagentSwimlanes } from "../conversation/SubagentSwimlanes.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import {
  extractQuickReplyOptions,
  formatDurationHuman,
  formatRolloverBadge,
  formatTokenCompact,
  getSessionStatusMeta,
  getTokenMetricValue,
  sanitizeSessionTitle,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../../lib/rollover-chains.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  extractAggregatedFederatedTopology,
  formatExternalPrChipLabel,
  getExternalDelegationStatusMeta,
  isSafeExternalHttpUrl,
  makeFederatedGroupKey,
  resolveRemoteSessionOpenUrl,
  TaskCollaborationGraph,
  type FederatedBotGroup,
} from "../TaskCollaborationGraph.js";
import {
  computeTokenSankeyFlowTotal,
  getBotVizColor,
  TokenFinOpsSankey,
} from "../TokenFinOpsSankey.js";

export const TRACE_METRIC_ORDER: readonly TokenMetricMode[] = ["gross", "uncached", "weighted"];
export const TRACE_REFRESH_THROTTLE_MS = 1800;
export type CollabStatusFilter = "all" | "running" | "abnormal";
export type CollabNarrowSubTab = "stream" | "topology" | "cost";

function isSessionRunningStatus(status: string): boolean {
  return status === "running" || status === "checkpointing" || status === "pending";
}

function isSessionAbnormalStatus(status: string): boolean {
  return (
    status === "interrupted_unknown" ||
    status === "awaiting_approval" ||
    status === "failed" ||
    status === "cancelled"
  );
}

export function ChildTurnToolsCompact({
  tools,
  sessionId,
  hubUrl,
  theme,
}: {
  tools: ToolExecutionStep[];
  sessionId?: string;
  hubUrl?: string;
  theme?: "light" | "dark";
}) {
  const [open, setOpen] = useState(false);
  const [stepOpen, setStepOpen] = useState<Record<string, boolean>>({});
  if (tools.length === 0) return null;

  const { parentTools, lanes: subagentLanes } = groupSubagentToolSteps(tools);
  if (parentTools.length === 0 && subagentLanes.length === 0) return null;

  const running = parentTools.find((t) => t.status === "running");
  const cancelled = !running && parentTools.some((t) => t.status === "cancelled");
  const errCount = parentTools.filter((t) => t.status === "error").length;
  const totalMs = parentTools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);

  const parentEl = parentTools.length > 0 ? (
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
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-secondary)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {running ? (
            <Loader2 size={12} className="animate-spin" color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          ) : cancelled ? (
            <OctagonX size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Check size={12} color={errCount > 0 ? "var(--status-warn)" : "var(--status-ok)"} style={{ flexShrink: 0 }} />
          )}
          <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>
            {running
              ? `执行中 · ${running.label}`
              : cancelled
                ? `已中止 (${parentTools.length} 步工具)`
                : `工具调用 ${parentTools.length} 步${totalMs > 0 ? ` · ${formatDurationHuman(totalMs)}` : ""}`}
          </span>
          {errCount > 0 && (
            <span className="ui-badge ui-badge-danger" style={{ flexShrink: 0 }}>
              {errCount} 错
            </span>
          )}
        </span>
        {open ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
      </button>

      {open && (
        <div style={{ borderTop: "1px solid var(--border-hairline)", background: "var(--bg-surface)" }}>
          {parentTools.map((step) => {
            const expanded = Boolean(stepOpen[step.id]);
            return (
              <div key={step.id} style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                <button
                  type="button"
                  onClick={() => setStepOpen((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    padding: "5px 9px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11.5,
                    color: step.status === "cancelled" ? "var(--text-muted)" : "var(--text-primary)",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                    <Wrench size={11} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>{step.label}</span>
                    {step.detail && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {step.detail}
                      </span>
                    )}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    {step.status === "cancelled" && <span className="ui-badge">已中止</span>}
                    {step.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                        {formatDurationHuman(step.durationMs)}
                      </span>
                    )}
                    {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </span>
                </button>
                {expanded && (
                  <div style={{ padding: "0 9px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
                    {step.input !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: "var(--bg-code)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 140,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.input).slice(0, 1500)}
                      </pre>
                    )}
                    {step.output !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: step.isError ? "var(--status-danger-bg)" : "var(--bg-code)",
                          color: step.isError ? "var(--status-danger)" : "var(--text-primary)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 160,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.output).slice(0, 2000)}
                      </pre>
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

  if (subagentLanes.length === 0) return parentEl;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {parentEl}
      <SubagentSwimlanes
        lanes={subagentLanes}
        compact={true}
        sessionId={sessionId}
        hubUrl={hubUrl}
        theme={theme}
      />
    </div>
  );
}

export function ChildThinkingCompact({ text, durationMs }: { text: string; durationMs?: number }) {
  const [open, setOpen] = useState(false);
  return (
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
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-muted)",
          cursor: "pointer",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <Brain size={12} />
          <span>思考过程{durationMs ? ` · ${formatDurationHuman(durationMs)}` : ""}</span>
        </span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && (
        <div
          style={{
            padding: "6px 9px 8px",
            borderTop: "1px solid var(--border-hairline)",
            fontSize: 11.5,
            lineHeight: 1.55,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 180,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

function formatTraceAnomalyDisplay(anomaly: TaskTraceAnomaly): {
  label: string;
  badgeClass: string;
  title: string;
} {
  switch (anomaly.code) {
    case "L2_APPROVAL_WAIT": {
      const waitMs = anomaly.waitMs ?? 0;
      return {
        label: `L2 审批等待 ${formatDurationHuman(waitMs)}`,
        badgeClass: "ui-badge-warn",
        title: `会话 ${anomaly.sessionId} 存在累计 ${formatDurationHuman(waitMs)} 的 L2 人工审批等待`,
      };
    }
    case "HIGH_ROLLOVER": {
      const count = anomaly.rolloverCount ?? 0;
      return {
        label: count > 0 ? `滚新 ${count} 次` : "高频滚新",
        badgeClass: "ui-badge-warn",
        title: `同一逻辑泳道发生 ${count} 次上下文滚新`,
      };
    }
    case "LONG_TOOL_RUN": {
      const dur = anomaly.durationMs ? ` · ${formatDurationHuman(anomaly.durationMs)}` : "";
      const cat = anomaly.toolCategory ? ` (${anomaly.toolCategory})` : "";
      return {
        label: `长工具运行${cat}${dur}`,
        badgeClass: "ui-badge-warn",
        title: anomaly.message || `工具执行耗时较长${dur}`,
      };
    }
    case "SESSION_ERROR":
    default: {
      return {
        label: "会话异常",
        badgeClass: "ui-badge-danger",
        title: anomaly.message || `会话 ${anomaly.sessionId} 出现执行异常`,
      };
    }
  }
}

function formatTraceSessionPillTitle(sess: TaskTraceSession): string {
  const cleaned = sanitizeSessionTitle(sess.title ?? "", 18);
  if (cleaned) return cleaned;
  if (sess.stageTag?.trim()) return sess.stageTag.trim();
  return sess.sessionId.slice(0, 10);
}

export function InspectorChildSessionStream({
  sessionId,
  hubUrl,
  turns,
  loading,
  theme,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: {
  sessionId: string | null;
  hubUrl?: string;
  turns: ConversationTurn[];
  loading: boolean;
  theme: "light" | "dark";
  onOpenFile: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
  /** Optional initial narrow-mode sub-tab (defaults to `"stream"`). */
  defaultNarrowSubTab?: CollabNarrowSubTab;
}) {
  if (loading && turns.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="nous-skeleton" style={{ height: 32, width: "80%" }} />
        <div className="nous-skeleton" style={{ height: 22, width: "60%" }} />
        <div className="nous-skeleton" style={{ height: 60, width: "100%" }} />
      </div>
    );
  }
  if (turns.length === 0) {
    return (
      <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 0" }}>
        该会话尚无持久化事件记录。
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {turns.map((t) => {
        const parsedUser = t.userEvent ? parseChannelMessage(t.userEvent.text) : null;
        const cleanedAssistantMarkdown = t.assistantFinal
          ? extractQuickReplyOptions(t.assistantFinal.finalText).cleanedMarkdown
          : "";
        return (
          <div
            key={`${sessionId ?? "none"}:${t.turnIndex}`}
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            {parsedUser && (
              <div
                style={{
                  padding: "8px 11px",
                  borderRadius: 9,
                  background: "var(--bg-subtle)",
                  fontSize: 12.5,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {parsedUser.body}
              </div>
            )}
            {t.thinkingText && (
              <ChildThinkingCompact text={t.thinkingText} durationMs={t.thinkingDurationMs} />
            )}
            <ChildTurnToolsCompact
              tools={t.tools}
              sessionId={sessionId ?? undefined}
              hubUrl={hubUrl}
              theme={theme}
            />
            {t.assistantFinal && cleanedAssistantMarkdown && (
              <MarkdownRenderer
                content={cleanedAssistantMarkdown}
                eventId={`child_${t.assistantFinal.eventId}`}
                theme={theme}
                onFileClick={onOpenFile}
                onWebPreviewClick={onOpenWebPreview}
                linkContext={linkContext}
              />
            )}
            {t.error && (
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: 8,
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                }}
              >
                <strong>{t.error.code}：</strong>
                {t.error.message}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface InspectorCollaborationPanelProps {
  hubUrl?: string;
  trace: TaskTraceResponse;
  maximized: boolean;
  theme: "light" | "dark";
  activeSessionId: string | null;
  metric: TokenMetricMode;
  onChangeMetric: (m: TokenMetricMode) => void;
  selectedBot: TaskTraceBot | null;
  selectedBotIndex: number;
  selectedSession: TaskTraceSession | null;
  onSelectBot: (botId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionInMain: (sessionId: string) => void;
  onRefreshTrace: () => void;
  traceRefreshing: boolean;
  delegationBatches?: DelegationBatchView[];
  busyBatchId?: string | null;
  onFlushDelegationBatch?: (batchId: string) => void | Promise<void>;
  onCancelDelegationBatch?: (batchId: string) => void | Promise<void>;
  childTurns: ConversationTurn[];
  childLoading: boolean;
  onRefreshChildEvents: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
  /** Optional initial narrow-mode sub-tab (defaults to `"stream"`). */
  defaultNarrowSubTab?: CollabNarrowSubTab;
}

export function InspectorCollaborationPanel({
  hubUrl,
  trace,
  maximized,
  theme,
  activeSessionId,
  metric,
  onChangeMetric,
  selectedBot,
  selectedBotIndex,
  selectedSession,
  onSelectBot,
  onSelectSession,
  onOpenSessionInMain,
  onRefreshTrace,
  traceRefreshing,
  delegationBatches = [],
  busyBatchId = null,
  onFlushDelegationBatch,
  onCancelDelegationBatch,
  childTurns,
  childLoading,
  onRefreshChildEvents,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
  defaultNarrowSubTab = "stream",
}: InspectorCollaborationPanelProps) {
  const [copiedRoot, setCopiedRoot] = useState(false);
  const [selectedExternalId, setSelectedExternalId] = useState<string | null>(null);
  const [selectedFederatedGroupKey, setSelectedFederatedGroupKey] = useState<string | null>(null);
  const [groupStatusFilter, setGroupStatusFilter] = useState<"all" | "running" | "completed" | "failed">("all");
  const [groupCompletedExpanded, setGroupCompletedExpanded] = useState(false);
  const [statusFilter, setStatusFilter] = useState<CollabStatusFilter>("all");
  const [narrowSubTab, setNarrowSubTab] = useState<CollabNarrowSubTab>(defaultNarrowSubTab);

  const externalDelegations = trace.externalDelegations ?? [];
  const runningExternalCount = useMemo(
    () => externalDelegations.filter((d) => d.status === "running" || d.status === "pending").length,
    [externalDelegations],
  );
  const abnormalExternalCount = useMemo(
    () => externalDelegations.filter((d) => d.status === "failed" || d.status === "cancelled").length,
    [externalDelegations],
  );
  const filteredExternalDelegations = useMemo(() => {
    if (statusFilter === "running") {
      return externalDelegations.filter((d) => d.status === "running" || d.status === "pending");
    }
    if (statusFilter === "abnormal") {
      return externalDelegations.filter((d) => d.status === "failed" || d.status === "cancelled");
    }
    // NEVER strip completed cross-Hub delegations from the topology graph — TaskCollaborationGraph
    // aggregates them cleanly by (targetHubLabel, targetBotName) with a ×N edge!
    return externalDelegations;
  }, [externalDelegations, statusFilter]);

  const filteredTrace = useMemo<TaskTraceResponse>(() => {
    if (
      statusFilter === "all" &&
      filteredExternalDelegations.length === externalDelegations.length
    ) {
      return trace;
    }
    return {
      ...trace,
      externalDelegations: filteredExternalDelegations,
    };
  }, [trace, statusFilter, filteredExternalDelegations, externalDelegations.length]);

  const federatedTopology = useMemo(
    () => extractAggregatedFederatedTopology(trace),
    [trace],
  );

  const selectedFederatedGroup: FederatedBotGroup | null = useMemo(() => {
    if (selectedFederatedGroupKey) {
      const matched = federatedTopology.groups.find((g) => g.groupKey === selectedFederatedGroupKey);
      if (matched) return matched;
    }
    if (selectedExternalId) {
      const ext = externalDelegations.find((d) => d.id === selectedExternalId);
      if (ext) {
        const key = makeFederatedGroupKey(ext.targetHubLabel, ext.targetBotName);
        return federatedTopology.groups.find((g) => g.groupKey === key) ?? null;
      }
    }
    return null;
  }, [selectedFederatedGroupKey, selectedExternalId, federatedTopology.groups, externalDelegations]);

  const totalDelegationSummaryText = useMemo(() => {
    const localCount = trace.summary.delegationCount;
    const extCount = externalDelegations.length;
    const remoteSteps =
      federatedTopology.groups.reduce((sum, g) => sum + g.totalStepCount, 0) +
      federatedTopology.remoteHops.reduce((sum, h) => sum + h.stepCount, 0);
    const totalSteps = trace.summary.stepCount + remoteSteps;
    if (localCount > 0 && extCount > 0) {
      return `本地委派 ${localCount} 轮 · 跨 Hub ${extCount} 轮 · ${totalSteps} 步`;
    }
    if (extCount > 0) {
      return `跨 Hub 委派 ${extCount} 轮 · ${totalSteps} 步`;
    }
    return `委派 ${localCount} 轮 · ${totalSteps} 步`;
  }, [
    trace.summary.delegationCount,
    trace.summary.stepCount,
    externalDelegations.length,
    federatedTopology.groups,
    federatedTopology.remoteHops,
  ]);

  const selectedBotColor = getBotVizColor(selectedBotIndex >= 0 ? selectedBotIndex : 0);
  const botSessionsNewestFirst = useMemo(() => {
    const all = selectedBot ? [...selectedBot.sessions].reverse() : [];
    if (statusFilter === "running") {
      return all.filter((s) => isSessionRunningStatus(s.status));
    }
    if (statusFilter === "abnormal") {
      return all.filter((s) => isSessionAbnormalStatus(s.status));
    }
    return all;
  }, [selectedBot, statusFilter]);

  const totalRunningCount = useMemo(() => {
    let count = runningExternalCount;
    for (const b of trace.bots) {
      for (const s of b.sessions) {
        if (isSessionRunningStatus(s.status)) count += 1;
      }
    }
    return count;
  }, [trace.bots, runningExternalCount]);

  const totalAbnormalCount = useMemo(() => {
    let count = abnormalExternalCount;
    for (const b of trace.bots) {
      for (const s of b.sessions) {
        if (isSessionAbnormalStatus(s.status)) count += 1;
      }
    }
    return count;
  }, [trace.bots, abnormalExternalCount]);
  const nativeSubagentLanes = useMemo(
    () => extractNativeSubagentLanesFromTurns(childTurns),
    [childTurns],
  );

  const botAnomalies = useMemo(() => {
    if (!selectedBot) return trace.anomalies;
    const matched = trace.anomalies.filter((a) => a.botId === selectedBot.botId);
    return matched.length > 0 ? matched : [];
  }, [trace.anomalies, selectedBot]);

  const sankeyFlowTotal = useMemo(
    () => computeTokenSankeyFlowTotal(trace, metric),
    [trace, metric],
  );

  const activeTokens = selectedSession?.tokens ?? selectedBot?.tokens ?? trace.summary.tokens;
  const activeCacheHitPct = computeCacheHitPercent(activeTokens.grossInput, activeTokens.cachedInput);
  const botCacheHitPct = selectedBot
    ? computeCacheHitPercent(selectedBot.tokens.grossInput, selectedBot.tokens.cachedInput)
    : activeCacheHitPct;
  const selectedSessionMeta = selectedSession
    ? getSessionStatusMeta(selectedSession.status)
    : selectedBot
      ? getSessionStatusMeta(selectedBot.status)
      : null;

  const isViewingSelectedInMain = Boolean(
    selectedSession && activeSessionId && selectedSession.sessionId === activeSessionId,
  );
  const rolloverBadgeText = formatRolloverBadge(trace.summary.rolloverCount);

  const rootSessionTitle = useMemo(() => {
    for (const bot of trace.bots) {
      const matched = bot.sessions.find((s) => s.sessionId === trace.rootSessionId);
      if (matched) {
        const cleaned = sanitizeSessionTitle(matched.title ?? "", 20);
        if (cleaned) return cleaned;
      }
    }
    return "主任务";
  }, [trace.bots, trace.rootSessionId]);

  const handleCopyRootId = async () => {
    const ok = await copyTextToClipboard(trace.rootSessionId);
    if (ok) {
      setCopiedRoot(true);
      toast.success("已复制根会话 ID");
      window.setTimeout(() => setCopiedRoot(false), 1500);
    }
  };

  // Shared sticky header strip: concise root task title pill + 3-metric switcher + refresh
  const headerStrip = (
    <div
      style={{
        padding: "6px var(--inspector-bar-pad-x, 10px)",
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-surface)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 6,
        flexWrap: "wrap",
        flexShrink: 0,
      }}
    >
      <div style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0, flexWrap: "wrap" }}>
        <button
          type="button"
          className="ui-badge"
          onClick={() => void handleCopyRootId()}
          title={`根会话：${trace.rootSessionId}（点击复制 ID）`}
          style={{
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            maxWidth: 165,
            border: "1px solid var(--border-hairline)",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>
            {rootSessionTitle}
          </span>
          {copiedRoot ? <Check size={10} color="var(--status-ok)" style={{ flexShrink: 0 }} /> : <Copy size={10} style={{ flexShrink: 0, opacity: 0.7 }} />}
        </button>
        <span className="ui-badge mono" title="参与协作的 Bot 数 · 会话总数">
          {trace.summary.botCount} Bot · {trace.summary.sessionCount} 会话
        </span>
        {rolloverBadgeText && (
          <span className="ui-badge mono" title={`整棵任务树累计滚新 ${trace.summary.rolloverCount} 次`}>
            {rolloverBadgeText}
          </span>
        )}
        {externalDelegations.length > 0 && (
          <span
            className="ui-badge mono"
            title={`跨 Hub 联邦外派任务共 ${externalDelegations.length} 项${runningExternalCount > 0 ? `（${runningExternalCount} 项进行中）` : ""}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              border: "1px dashed var(--status-warn)",
              color: "var(--status-warn)",
            }}
          >
            <Globe size={10} />
            <span>
              {`联邦 ${externalDelegations.length}${runningExternalCount > 0 ? ` · ${runningExternalCount} 运行中` : ""}`}
            </span>
          </span>
        )}
      </div>

      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <div
          className="nous-segmented"
          role="group"
          aria-label="Token 统计口径"
          style={{ display: "inline-flex", gap: 2 }}
        >
          {TRACE_METRIC_ORDER.map((mode) => (
            <button
              key={mode}
              type="button"
              className="nous-segmented-item"
              data-active={metric === mode ? "true" : "false"}
              style={{ fontSize: 11, padding: "2px 7px" }}
              onClick={() => onChangeMetric(mode)}
            >
              {TOKEN_METRIC_LABELS[mode]}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-xs"
          onClick={() => {
            onRefreshTrace();
            onRefreshChildEvents();
          }}
          title="刷新任务拓扑与会话流"
        >
          <RefreshCw size={12} className={traceRefreshing || childLoading ? "animate-spin" : ""} />
        </button>
      </div>
    </div>
  );

  const delegationBatchesSection = delegationBatches.length > 0 && (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {delegationBatches.map((batch) => {
        const isOpen = batch.status === "open";
        const isBusy = busyBatchId === batch.id;
        const pct =
          batch.expectedCount > 0
            ? Math.min(100, Math.round((batch.completedCount / batch.expectedCount) * 100))
            : 100;
        const statusBadge =
          batch.status === "open"
            ? { label: "进行中", cls: "ui-badge-info" }
            : batch.status === "flushed"
              ? { label: "已汇总", cls: "ui-badge-ok" }
              : { label: "已取消", cls: "ui-badge-warn" };
        return (
          <div
            key={batch.id}
            data-testid="delegation-batch-card"
            data-batch-id={batch.id}
            data-batch-status={batch.status}
            style={{
              padding: "9px 10px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-canvas)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text-primary)" }}>
                  批量委派 · 完成 {batch.completedCount}/{batch.expectedCount}
                </span>
                <span className={`ui-badge ${statusBadge.cls}`} style={{ fontSize: 10 }}>
                  {statusBadge.label}
                </span>
                <span className="ui-badge mono" style={{ fontSize: 10 }}>
                  {batch.wakePolicy}
                </span>
              </div>
              {isOpen && (onFlushDelegationBatch || onCancelDelegationBatch) && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  {onFlushDelegationBatch && (
                    <button
                      type="button"
                      data-testid="delegation-batch-flush-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={isBusy}
                      onClick={() => void onFlushDelegationBatch(batch.id)}
                      title="立即将已完成的子报告汇总并唤醒父会话"
                    >
                      <Zap size={11} />
                      <span>立即汇总唤醒 (Flush)</span>
                    </button>
                  )}
                  {onCancelDelegationBatch && (
                    <button
                      type="button"
                      data-testid="delegation-batch-cancel-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={isBusy}
                      onClick={() => void onCancelDelegationBatch(batch.id)}
                      title="仅取消该批次中尚未完成的子任务"
                    >
                      <OctagonX size={11} />
                      <span>取消未完成子任务</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <div style={{ height: 4, borderRadius: 999, background: "var(--border-hairline)", overflow: "hidden" }}>
              <div
                style={{
                  width: `${pct}%`,
                  height: "100%",
                  background: batch.status === "cancelled" ? "var(--status-warn)" : "var(--accent-primary)",
                  transition: "width 200ms ease",
                }}
              />
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {batch.children.map((ch) => (
                <button
                  key={ch.sessionId}
                  type="button"
                  className="ui-badge"
                  onClick={() => onOpenSessionInMain(ch.sessionId)}
                  style={{
                    cursor: "pointer",
                    fontSize: 10.5,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  title={`${ch.botName} (${ch.sessionId}) · ${ch.status}${ch.branchName ? ` · ${ch.branchName}` : ""}`}
                >
                  <span
                    className={`status-dot ${ch.completed ? "online" : ch.status === "running" ? "running" : "offline"}`}
                    style={{ width: 6, height: 6 }}
                  />
                  <span>{ch.botName}</span>
                  {ch.branchName && <span className="mono" style={{ opacity: 0.75 }}>{ch.branchName}</span>}
                  <span className="mono" style={{ opacity: 0.7 }}>{ch.completed ? "✓" : ch.status}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );

  const openInMainButton = selectedSession ? (
    <button
      type="button"
      className="ui-btn ui-btn-xs"
      disabled={isViewingSelectedInMain}
      onClick={() => onOpenSessionInMain(selectedSession.sessionId)}
      title={
        isViewingSelectedInMain
          ? "当前已在中间主对话区查看该会话"
          : "在中间主对话区打开该会话（右侧保留完整任务树拓扑）"
      }
      style={{ flexShrink: 0 }}
    >
      <span>{isViewingSelectedInMain ? "当前查看中" : "↗ 在中间打开"}</span>
    </button>
  ) : null;

  const anomalyBadgesRow = botAnomalies.length > 0 && (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
      {botAnomalies.map((anomaly, idx) => {
        const display = formatTraceAnomalyDisplay(anomaly);
        return (
          <span
            key={`${anomaly.code}:${anomaly.sessionId}:${idx}`}
            className={`ui-badge ${display.badgeClass}`}
            title={display.title}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}
          >
            {anomaly.code === "L2_APPROVAL_WAIT" ? (
              <ShieldAlert size={10} />
            ) : anomaly.code === "HIGH_ROLLOVER" ? (
              <Zap size={10} />
            ) : (
              <AlertTriangle size={10} />
            )}
            <span>{display.label}</span>
          </span>
        );
      })}
    </div>
  );

  const selectedExternalDetailCard = selectedFederatedGroup ? (() => {
    const group = selectedFederatedGroup;
    const stMeta = getExternalDelegationStatusMeta(group.effectiveStatus);
    const orderedRounds = [...group.delegations].sort((a, b) => b.createdAt - a.createdAt);
    const filteredRounds = orderedRounds.filter((d) => {
      if (groupStatusFilter === "running") return d.status === "running" || d.status === "pending";
      if (groupStatusFilter === "completed") return d.status === "completed";
      if (groupStatusFilter === "failed") return d.status === "failed" || d.status === "cancelled";
      return true;
    });
    const activeRounds = filteredRounds.filter((d) => d.status !== "completed");
    const completedRounds = filteredRounds.filter((d) => d.status === "completed");
    const collapseCompleted = groupStatusFilter === "all" && completedRounds.length > 2;
    const visibleRounds =
      collapseCompleted && !groupCompletedExpanded
        ? [...activeRounds, ...completedRounds.slice(0, 2)]
        : filteredRounds;
    const hiddenCompletedCount =
      collapseCompleted && !groupCompletedExpanded ? completedRounds.length - 2 : 0;
    const groupHops = federatedTopology.remoteHops.filter((h) => h.groupKey === group.groupKey);
    const groupMetricVal = group.tokens ? getTokenMetricValue(group.tokens, metric) : null;

    return (
      <div
        data-testid="federated-group-detail-card"
        data-federated-detail-key={group.groupKey}
        style={{
          border: "1px dashed #d97706",
          borderRadius: "var(--radius-md)",
          background: "color-mix(in srgb, #f59e0b 5%, var(--bg-surface))",
          padding: "10px 12px",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
            <Globe size={12} color="var(--status-warn)" />
            <span style={{ fontSize: 12.5, fontWeight: 650, color: "var(--text-primary)" }}>
              {`${group.targetHubLabel} / ${group.targetBotName}`}
            </span>
            <span className={`ui-badge ${stMeta.badgeClass}`.trim()} style={{ fontSize: 10.5 }}>
              {stMeta.label}
            </span>
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {`${group.delegationCount} 轮 · ${group.totalStepCount} 步`}
            </span>
            {groupMetricVal !== null && (
              <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                {`${TOKEN_METRIC_LABELS[metric]} ${formatTokenCompact(groupMetricVal)}`}
              </span>
            )}
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => {
              setSelectedFederatedGroupKey(null);
              setSelectedExternalId(null);
            }}
          >
            收起
          </button>
        </div>

        {/* Remote sub-trace downstream hops summary or unavailable notice */}
        {groupHops.length > 0 ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11, color: "var(--text-secondary)" }}>
            <span style={{ color: "var(--text-muted)" }}>远端下游子跳：</span>
            {groupHops.map((hop) => (
              <span
                key={hop.nodeId}
                className="ui-badge mono"
                style={{
                  fontSize: 10.5,
                  border: "1px dashed color-mix(in srgb, #d97706 50%, var(--border-hairline))",
                }}
              >
                {`${hop.name} · ${formatTokenCompact(getTokenMetricValue(hop.tokens, metric))} · ${hop.stepCount} 步`}
              </span>
            ))}
          </div>
        ) : group.remoteTraceUnavailable ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            远端 Hub 子拓扑暂不可达或未配置凭据，以下展示已回传的跨 Hub 委派轮次记录。
          </div>
        ) : null}

        {/* Per-group status filter strip */}
        {group.delegationCount > 1 && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
            <div className="nous-segmented" role="radiogroup" aria-label="该远端 Bot 委派状态筛选">
              {(
                [
                  { id: "all" as const, label: `全部 (${group.delegationCount})` },
                  { id: "running" as const, label: `运行中 (${group.runningCount})` },
                  { id: "completed" as const, label: `已完成 (${group.completedCount})` },
                  { id: "failed" as const, label: `异常 (${group.failedCount})` },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={groupStatusFilter === opt.id}
                  className="nous-segmented-item"
                  data-active={groupStatusFilter === opt.id ? "true" : "false"}
                  style={{ fontSize: 10.5, padding: "2px 7px" }}
                  onClick={() => setGroupStatusFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Grouped delegation rounds list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto" }}>
          {visibleRounds.length === 0 ? (
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "4px 2px" }}>
              当前筛选条件下暂无委派轮次。
            </div>
          ) : (
            visibleRounds.map((ext) => {
              const rMeta = getExternalDelegationStatusMeta(ext.status);
              const remoteUrl = resolveRemoteSessionOpenUrl(ext);
              const safePr = ext.prUrl && isSafeExternalHttpUrl(ext.prUrl) ? ext.prUrl : null;
              return (
                <div
                  key={ext.id}
                  data-external-detail-id={ext.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-surface)",
                    padding: "7px 9px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                      <span className={`ui-badge ${rMeta.badgeClass}`.trim()} style={{ fontSize: 10, flexShrink: 0 }}>
                        {rMeta.label}
                      </span>
                      <span
                        style={{
                          fontSize: 12,
                          fontWeight: 550,
                          color: "var(--text-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={ext.title}
                      >
                        {ext.title}
                      </span>
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {`${ext.stepCount} 步`}
                      </span>
                      {remoteUrl && (
                        <a
                          href={remoteUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ui-btn ui-btn-xs"
                          style={{ display: "inline-flex", alignItems: "center", gap: 3, textDecoration: "none", fontSize: 10.5 }}
                        >
                          <span>打开远端会话</span>
                          <ExternalLink size={10} />
                        </a>
                      )}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5, color: "var(--text-muted)" }}>
                    <span className="mono">{`remote:${ext.remoteSessionId}`}</span>
                    {ext.branchName && (
                      <span className="ui-badge mono" style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 10 }}>
                        <GitBranch size={9} />
                        <span>{ext.branchName}</span>
                      </span>
                    )}
                    {safePr && (
                      <a
                        href={safePr}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ui-badge ui-badge-accent mono"
                        style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 10, textDecoration: "none" }}
                      >
                        <span>{formatExternalPrChipLabel(safePr)}</span>
                        <ExternalLink size={9} />
                      </a>
                    )}
                  </div>
                  {ext.summary && (
                    <div
                      style={{
                        fontSize: 11.5,
                        lineHeight: 1.45,
                        color: "var(--text-secondary)",
                        background: "var(--bg-subtle)",
                        borderRadius: "var(--radius-sm)",
                        padding: "5px 7px",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {ext.summary}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Collapsible toggle for > 2 completed rounds inside selected federated group */}
        {collapseCompleted && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            aria-expanded={groupCompletedExpanded}
            onClick={() => setGroupCompletedExpanded((v) => !v)}
            style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}
          >
            {groupCompletedExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>
              {groupCompletedExpanded
                ? "收起已完成历史轮次"
                : `展开其余 ${hiddenCompletedCount} 项已完成轮次`}
            </span>
          </button>
        )}
      </div>
    );
  })() : null;

  const collabStatusFilterStrip = (
    <div className="v2-collab-filter-bar" data-testid="collab-status-filter-bar">
      <div className="nous-segmented" role="radiogroup" aria-label="协作任务状态筛选">
        {(
          [
            { id: "all" as const, label: "全部" },
            {
              id: "running" as const,
              label: totalRunningCount > 0 ? `运行中 (${totalRunningCount})` : "运行中",
            },
            {
              id: "abnormal" as const,
              label: totalAbnormalCount > 0 ? `异常 (${totalAbnormalCount})` : "异常",
            },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={statusFilter === item.id}
            className="nous-segmented-item"
            data-active={statusFilter === item.id ? "true" : "false"}
            style={{ fontSize: 11, padding: "2px 8px" }}
            onClick={() => setStatusFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {externalDelegations.length > 0 && (
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
          {`跨 Hub ${federatedTopology.groups.length} 节点 · ${externalDelegations.length} 轮（点击远端节点查看详情）`}
        </span>
      )}
    </div>
  );

  // =========================================================================
  // Maximized Mode (Full-Screen 2x2 Linked Layout)
  // =========================================================================
  if (maximized) {
    const durLlm = selectedSession?.llmMs ?? selectedBot?.llmMs ?? 0;
    const durTool = selectedSession?.toolMs ?? selectedBot?.toolMs ?? 0;
    const durApproval = selectedSession?.approvalWaitMs ?? selectedBot?.approvalWaitMs ?? 0;

    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {headerStrip}
        {collabStatusFilterStrip}

        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {/* Upper 2-Column Split: Left Expanded Topology + Right 3-Layer Token Sankey */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))",
              gap: 14,
              alignItems: "start",
            }}
          >
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-sidebar)",
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  多跳协作拓扑
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {totalDelegationSummaryText}
                </span>
              </div>
              <TaskCollaborationGraph
                trace={filteredTrace}
                activeSessionId={activeSessionId}
                selectedBotId={selectedBot?.botId ?? null}
                selectedExternalDelegationId={selectedExternalId}
                selectedFederatedGroupKey={selectedFederatedGroupKey}
                metric={metric}
                mode="expanded"
                onSelectBot={(botId) => {
                  setSelectedFederatedGroupKey(null);
                  setSelectedExternalId(null);
                  onSelectBot(botId);
                }}
                onSelectExternalDelegation={(id) =>
                  setSelectedExternalId((prev) => (prev === id ? null : id))
                }
                onSelectFederatedGroup={(groupKey) => {
                  setSelectedExternalId(null);
                  setGroupStatusFilter("all");
                  setGroupCompletedExpanded(false);
                  setSelectedFederatedGroupKey((prev) => (prev === groupKey ? null : groupKey));
                }}
              />
              {selectedExternalDetailCard}
              {delegationBatchesSection}
            </section>

            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-sidebar)",
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  Token 成本流向 · {TOKEN_METRIC_LABELS[metric]}
                  <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)", marginLeft: 5 }}>
                    (含模型输出)
                  </span>
                </span>
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  总计 {formatTokenCompact(sankeyFlowTotal)}
                </span>
              </div>
              <TokenFinOpsSankey
                trace={trace}
                metric={metric}
                mode="expanded"
                selectedBotId={selectedBot?.botId ?? null}
                onSelectBot={onSelectBot}
              />
            </section>
          </div>

          {/* Lower 2-Column Split: Left Bot Sessions + 4-Quadrant Breakdown + Anomalies | Right Full Stream */}
          {selectedBot && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))",
                gap: 14,
                alignItems: "start",
                flex: 1,
                minHeight: 360,
              }}
            >
              {/* Lower Left: Sessions list + 4-Quadrant Token & Duration Breakdown + Anomalies */}
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  background: "var(--bg-surface)",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  minWidth: 0,
                }}
              >
                {/* Selected Bot Header */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 999,
                        background: selectedBotColor,
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ fontSize: 13.5, fontWeight: 650, color: "var(--text-primary)" }}>
                      {selectedBot.name}
                    </span>
                    <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                      {selectedBot.nodeName || selectedBot.nodeId}
                    </span>
                    {selectedBot.rolloverCount > 0 && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                        {formatRolloverBadge(selectedBot.rolloverCount)}
                      </span>
                    )}
                  </div>
                  {openInMainButton}
                </div>

                {anomalyBadgesRow}

                {/* Native Provider Subagents surfaced alongside cross-bot delegations */}
                {nativeSubagentLanes.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        fontSize: 11,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span style={{ fontWeight: 600 }}>同会话并发子代理</span>
                      <span>点击卡片查看完整轨迹与汇报</span>
                    </div>
                    <SubagentSwimlanes
                      lanes={nativeSubagentLanes}
                      compact={false}
                      sessionId={selectedSession?.sessionId ?? activeSessionId ?? undefined}
                      hubUrl={hubUrl}
                      theme={theme}
                      onOpenFile={onOpenFile}
                      onOpenWebPreview={onOpenWebPreview}
                      linkContext={linkContext}
                    />
                  </div>
                )}

                {/* Selected Bot Generation / Session List */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                    历代会话 / 子任务 ({botSessionsNewestFirst.length})
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 220, overflowY: "auto" }}>
                    {botSessionsNewestFirst.map((s) => {
                      const isSel = selectedSession?.sessionId === s.sessionId;
                      const isMain = activeSessionId === s.sessionId;
                      const meta = getSessionStatusMeta(s.status);
                      const metricVal = getTokenMetricValue(s.tokens, metric);
                      return (
                        <button
                          key={s.sessionId}
                          type="button"
                          onClick={() => onSelectSession(s.sessionId)}
                          style={{
                            width: "100%",
                            textAlign: "left",
                            padding: "7px 9px",
                            borderRadius: "var(--radius-sm)",
                            border: isSel
                              ? `1px solid ${selectedBotColor}`
                              : "1px solid var(--border-hairline)",
                            background: isSel
                              ? `color-mix(in srgb, ${selectedBotColor} 11%, var(--bg-surface))`
                              : "var(--bg-subtle)",
                            cursor: "pointer",
                            display: "flex",
                            flexDirection: "column",
                            gap: 3,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                              <span className={`status-dot ${meta.dotClass}`} style={{ flexShrink: 0 }} />
                              <span className="mono" style={{ fontSize: 11, fontWeight: 650, color: "var(--text-primary)", flexShrink: 0 }}>
                                Gen#{s.generationIndex}
                              </span>
                              <span
                                style={{
                                  fontSize: 12,
                                  color: "var(--text-primary)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatTraceSessionPillTitle(s)}
                              </span>
                              {isMain && (
                                <span className="ui-badge ui-badge-accent" style={{ fontSize: 10, padding: "0 4px" }}>
                                  当前
                                </span>
                              )}
                            </span>
                            <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-secondary)", flexShrink: 0 }}>
                              {formatTokenCompact(metricVal)}
                            </span>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 11, color: "var(--text-muted)" }}>
                            <span>
                              {meta.shortLabel} · {s.turnCount} 轮 · {s.stepCount} 步
                            </span>
                            <span className="mono">{s.sessionId.slice(0, 12)}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 4-Quadrant Token Breakdown Table */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                    Token 四象限明细{selectedSession ? `（Gen#${selectedSession.generationIndex}）` : ""}
                  </div>
                  <table
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: 12,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <thead>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)", color: "var(--text-muted)", fontSize: 11 }}>
                        <th style={{ textAlign: "left", padding: "4px 6px", fontWeight: 500 }}>指标</th>
                        <th style={{ textAlign: "right", padding: "4px 6px", fontWeight: 500 }}>当前会话</th>
                        {selectedBot.sessions.length > 1 && (
                          <th style={{ textAlign: "right", padding: "4px 6px", fontWeight: 500 }}>Bot 累计</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="mono">
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>毛输入</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>{formatTokenCompact(activeTokens.grossInput)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.grossInput)}</td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>缓存读 · 命中率</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>
                          {formatTokenCompact(activeTokens.cachedInput)} ({activeCacheHitPct}%)
                        </td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>
                            {formatTokenCompact(selectedBot.tokens.cachedInput)} ({botCacheHitPct}%)
                          </td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>净新增</td>
                        <td style={{ textAlign: "right", padding: "5px 6px", fontWeight: 600 }}>{formatTokenCompact(activeTokens.uncachedInput)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.uncachedInput)}</td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>输出</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>{formatTokenCompact(activeTokens.output)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.output)}</td>
                        )}
                      </tr>
                      <tr>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>等效成本</td>
                        <td style={{ textAlign: "right", padding: "5px 6px", fontWeight: 600 }}>{formatTokenCompact(activeTokens.weightedCostUnits)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.weightedCostUnits)}</td>
                        )}
                      </tr>
                    </tbody>
                  </table>

                  {/* Duration Breakdown: LLM / Tool / L2 Approval */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                      gap: 6,
                      paddingTop: 4,
                    }}
                  >
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>LLM 耗时</div>
                      <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
                        {formatDurationHuman(durLlm)}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>工具耗时</div>
                      <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
                        {formatDurationHuman(durTool)}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: durApproval >= 1000 ? "var(--status-warn-bg)" : "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: durApproval >= 1000 ? "var(--status-warn)" : "var(--text-muted)" }}>
                        L2 审批
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          fontWeight: 600,
                          marginTop: 2,
                          color: durApproval >= 1000 ? "var(--status-warn)" : "var(--text-primary)",
                        }}
                      >
                        {formatDurationHuman(durApproval)}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Lower Right: Full Conversation & Tool Execution Stream */}
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  background: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  minWidth: 0,
                  minHeight: 360,
                  maxHeight: "62vh",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-sidebar)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {selectedSessionMeta && (
                      <span className={`ui-badge ${selectedSessionMeta.badgeClass}`}>
                        <span className={`status-dot ${selectedSessionMeta.dotClass}`} />
                        <span>{selectedSessionMeta.shortLabel}</span>
                      </span>
                    )}
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {selectedSession
                        ? `Gen#${selectedSession.generationIndex} · ${formatTraceSessionPillTitle(selectedSession)}`
                        : selectedBot.name}
                    </span>
                    {selectedSession && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                        {selectedSession.sessionId.slice(0, 12)}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={onRefreshChildEvents}
                      title="刷新当前会话事件流"
                    >
                      <RefreshCw size={12} className={childLoading ? "animate-spin" : ""} />
                    </button>
                    {openInMainButton}
                  </div>
                </div>
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 14 }}>
                  <InspectorChildSessionStream
                    sessionId={selectedSession?.sessionId ?? null}
                    turns={childTurns}
                    loading={childLoading}
                    theme={theme}
                    onOpenFile={onOpenFile}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // Narrow Mode (~320-480px Right Drawer Split View):
  // Clean 3-subtab view (`执行流 | 拓扑 | 成本`) defaulting to readable Execution Stream!
  // =========================================================================
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      {headerStrip}

      {/* Compact Narrow Sub-Tabs (Execution Stream | Topology | Cost) */}
      <div
        data-testid="collab-narrow-subtabs"
        style={{
          padding: "5px var(--inspector-bar-pad-x, 10px)",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-subtle)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          className="nous-segmented"
          role="tablist"
          aria-label="协作检视子视图"
          style={{ display: "inline-flex", gap: 2, padding: 2 }}
        >
          {(
            [
              { id: "stream", label: "执行流" },
              { id: "topology", label: "拓扑" },
              { id: "cost", label: "成本" },
            ] as Array<{ id: CollabNarrowSubTab; label: string }>
          ).map((sub) => (
            <button
              key={sub.id}
              type="button"
              role="tab"
              aria-selected={narrowSubTab === sub.id}
              data-testid={`collab-subtab-${sub.id}`}
              data-active={narrowSubTab === sub.id ? "true" : "false"}
              className="nous-segmented-item"
              style={{ height: 22, fontSize: 11.5, padding: "0 9px" }}
              onClick={() => setNarrowSubTab(sub.id)}
            >
              {sub.label}
            </button>
          ))}
        </div>

        {selectedBot && narrowSubTab === "stream" && (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
            {trace.bots.length > 1 && (
              <select
                aria-label="切换协作 Bot"
                className="ui-select"
                value={selectedBot.botId}
                onChange={(e) => onSelectBot(e.target.value)}
                style={{ height: 24, minHeight: 24, fontSize: 11, padding: "0 22px 0 7px", width: "auto", maxWidth: 130 }}
              >
                {trace.bots.map((b) => (
                  <option key={b.botId} value={b.botId}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      {narrowSubTab === "topology" && collabStatusFilterStrip}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {narrowSubTab === "topology" && (
          <div
            data-testid="collab-panel-topology"
            style={{
              padding: "10px 12px 14px",
              display: "flex",
              flexDirection: "column",
              gap: 10,
              flexShrink: 0,
            }}
          >
            <TaskCollaborationGraph
              trace={filteredTrace}
              activeSessionId={activeSessionId}
              selectedBotId={selectedBot?.botId ?? null}
              selectedExternalDelegationId={selectedExternalId}
              selectedFederatedGroupKey={selectedFederatedGroupKey}
              metric={metric}
              mode="compact"
              onSelectBot={(botId) => {
                setSelectedFederatedGroupKey(null);
                setSelectedExternalId(null);
                onSelectBot(botId);
              }}
              onSelectExternalDelegation={(id) =>
                setSelectedExternalId((prev) => (prev === id ? null : id))
              }
              onSelectFederatedGroup={(groupKey) => {
                setSelectedExternalId(null);
                setGroupStatusFilter("all");
                setGroupCompletedExpanded(false);
                setSelectedFederatedGroupKey((prev) => (prev === groupKey ? null : groupKey));
              }}
            />
            {selectedExternalDetailCard}
            {delegationBatchesSection}
          </div>
        )}

        {narrowSubTab === "cost" && (
          <div
            data-testid="collab-panel-cost"
            style={{
              padding: "10px 12px 14px",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <TokenFinOpsSankey
              trace={trace}
              metric={metric}
              mode="compact"
              selectedBotId={selectedBot?.botId ?? null}
              onSelectBot={onSelectBot}
            />

            {selectedBot && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 }}>
                  <div
                    style={{
                      padding: "7px 8px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>毛输入</div>
                    <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                      {formatTokenCompact(activeTokens.grossInput)}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                      缓存 {formatTokenCompact(activeTokens.cachedInput)}
                    </div>
                  </div>

                  <div
                    style={{
                      padding: "7px 8px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>净新增 · 缓存率</div>
                    <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                      {formatTokenCompact(activeTokens.uncachedInput)}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                      命中 {activeCacheHitPct}%
                    </div>
                  </div>

                  <div
                    style={{
                      padding: "7px 8px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>输出 · 步数</div>
                    <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                      {formatTokenCompact(activeTokens.output)}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                      {(selectedSession?.stepCount ?? selectedBot.stepCount)} 步 · {(selectedSession?.turnCount ?? 0)} 轮
                    </div>
                  </div>
                </div>
                {anomalyBadgesRow}
              </>
            )}
          </div>
        )}

        {narrowSubTab === "stream" && selectedBot && (
          <div data-testid="collab-panel-stream" style={{ padding: "10px 12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
            {/* Selected Bot Header + 「↗ 在中间打开」 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 999,
                    background: selectedBotColor,
                    flexShrink: 0,
                  }}
                />
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 650,
                    color: "var(--text-primary)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {selectedBot.name}
                </span>
                {selectedSessionMeta && (
                  <span className={`ui-badge ${selectedSessionMeta.badgeClass}`}>
                    <span className={`status-dot ${selectedSessionMeta.dotClass}`} />
                    <span>{selectedSessionMeta.shortLabel}</span>
                  </span>
                )}
              </div>
              {openInMainButton}
            </div>

            {/* Generation / Subtask Switcher Pills */}
            {botSessionsNewestFirst.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }} role="tablist" aria-label="会话代际切换">
                {botSessionsNewestFirst.map((s) => {
                  const isSel = selectedSession?.sessionId === s.sessionId;
                  const isMain = activeSessionId === s.sessionId;
                  const sMeta = getSessionStatusMeta(s.status);
                  return (
                    <button
                      key={s.sessionId}
                      type="button"
                      role="tab"
                      aria-selected={isSel}
                      onClick={() => onSelectSession(s.sessionId)}
                      title={`${s.sessionId} · ${s.turnCount} 轮 · ${s.stepCount} 步`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 8px",
                        borderRadius: 999,
                        border: isSel
                          ? `1px solid ${selectedBotColor}`
                          : "1px solid var(--border-hairline)",
                        background: isSel
                          ? `color-mix(in srgb, ${selectedBotColor} 14%, var(--bg-surface))`
                          : "var(--bg-subtle)",
                        color: "var(--text-primary)",
                        fontSize: 11.5,
                        fontWeight: isSel ? 600 : 500,
                        cursor: "pointer",
                        maxWidth: "100%",
                      }}
                    >
                      <span className={`status-dot ${sMeta.dotClass}`} style={{ width: 6, height: 6, flexShrink: 0 }} />
                      <span className="mono" style={{ flexShrink: 0 }}>#{s.generationIndex}</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 130 }}>
                        {formatTraceSessionPillTitle(s)}
                      </span>
                      {isMain && (
                        <span className="ui-badge ui-badge-accent" style={{ fontSize: 9.5, padding: "0 4px" }}>
                          当前
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {delegationBatchesSection}
            {anomalyBadgesRow}

            {/* Native Provider Subagents surfaced alongside cross-bot delegations */}
            {nativeSubagentLanes.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11,
                    color: "var(--text-muted)",
                  }}
                >
                  <span style={{ fontWeight: 600 }}>同会话并发子代理</span>
                  <span>点击查看轨迹</span>
                </div>
                <SubagentSwimlanes
                  lanes={nativeSubagentLanes}
                  compact={true}
                  sessionId={selectedSession?.sessionId ?? activeSessionId ?? undefined}
                  hubUrl={hubUrl}
                  theme={theme}
                  onOpenFile={onOpenFile}
                  onOpenWebPreview={onOpenWebPreview}
                  linkContext={linkContext}
                />
              </div>
            )}

            {/* Selected Session Full Event / Conversation Stream */}
            <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <Clock size={11} />
                  <span>会话执行流</span>
                </span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={onRefreshChildEvents}
                  title="刷新当前会话事件流"
                >
                  <RefreshCw size={11} className={childLoading ? "animate-spin" : ""} />
                </button>
              </div>
              <InspectorChildSessionStream
                sessionId={selectedSession?.sessionId ?? null}
                hubUrl={hubUrl}
                turns={childTurns}
                loading={childLoading}
                theme={theme}
                onOpenFile={onOpenFile}
                onOpenWebPreview={onOpenWebPreview}
                linkContext={linkContext}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
