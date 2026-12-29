import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  Filter,
  FolderGit2,
  Globe,
  Layers,
  Loader2,
  OctagonX,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  fetchSubagentEvents,
  type DurableEventRecord,
  type SubagentSummaryRecord,
} from "../../lib/api.js";
import {
  buildSubagentConversationStream,
  clusterRepeatedToolErrors,
  formatDurationHuman,
  formatToolPayload,
  isHighErrorRate,
  subagentSummaryToLane,
  type NativeSubagentLane,
  type SubagentStreamItem,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { cleanToolDisplayPath } from "./helpers.js";

export type SubagentDrawerSectionTab = "all" | "report" | "trace" | "prompt" | "meta";

export interface SubagentDetailDrawerProps {
  lane: NativeSubagentLane;
  cleanRole: string;
  sessionId?: string;
  hubUrl?: string;
  theme?: "light" | "dark";
  onClose: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
  /** Optional custom loader override for unit/component tests. */
  fetchEventsOverride?: typeof fetchSubagentEvents;
  /** Optional initial durable events (useful for SSR / component tests). */
  initialEvents?: readonly DurableEventRecord[];
}

function StepCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
    case "edit":
      return <FileText size={12} style={{ flexShrink: 0 }} />;
    case "exec":
      return <Terminal size={12} style={{ flexShrink: 0 }} />;
    case "subagent":
      return <Layers size={12} style={{ flexShrink: 0 }} />;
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

function formatClockTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "—";
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "—";
  }
}

function mergeLaneWithRemoteSummary(
  lane: NativeSubagentLane,
  summary: SubagentSummaryRecord | null,
): NativeSubagentLane {
  if (!summary) return lane;
  const fromSummary = subagentSummaryToLane(summary);
  return {
    ...lane,
    ...fromSummary,
    role: lane.role && !/^subagent\b/i.test(lane.role) ? lane.role : fromSummary.role,
    prompt: fromSummary.prompt || lane.prompt,
    promptPreview: fromSummary.promptPreview || lane.promptPreview,
    finalReport: fromSummary.finalReport || lane.finalReport,
    summaryPreview: fromSummary.summaryPreview || lane.summaryPreview,
    workspaceUris:
      fromSummary.workspaceUris && fromSummary.workspaceUris.length > 0
        ? fromSummary.workspaceUris
        : lane.workspaceUris,
    errorGroups:
      fromSummary.errorGroups && fromSummary.errorGroups.length > 0
        ? fromSummary.errorGroups
        : lane.errorGroups,
    usage: fromSummary.usage ?? lane.usage,
    tools: lane.tools,
  };
}

function getDrawerStatusMeta(
  status: NativeSubagentLane["status"],
  highErrorRate: boolean,
): { label: string; badgeClass: string } {
  if (status === "running") {
    return { label: "运行中", badgeClass: "ui-badge-accent" };
  }
  if (status === "error") {
    return { label: "执行失败", badgeClass: "ui-badge-danger" };
  }
  if (status === "cancelled") {
    return { label: "已中止", badgeClass: "" };
  }
  if (highErrorRate) {
    return { label: "高错完成", badgeClass: "ui-badge-warn" };
  }
  return { label: "已完成", badgeClass: "ui-badge-ok" };
}

export function SubagentDetailDrawer({
  lane,
  cleanRole,
  sessionId,
  hubUrl,
  theme = "light",
  onClose,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
  fetchEventsOverride,
  initialEvents,
}: SubagentDetailDrawerProps) {
  const [activeTab, setActiveTab] = useState<SubagentDrawerSectionTab>("all");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedClusters, setExpandedClusters] = useState<Record<string, boolean>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({});
  const [copiedField, setCopiedField] = useState<"prompt" | "report" | null>(null);

  const [remoteSummary, setRemoteSummary] = useState<SubagentSummaryRecord | null>(null);
  const [remoteEvents, setRemoteEvents] = useState<DurableEventRecord[]>(() =>
    initialEvents ? [...initialEvents] : [],
  );
  const [remoteHasMore, setRemoteHasMore] = useState(false);
  const [remoteTotalCount, setRemoteTotalCount] = useState<number | null>(null);
  const [remoteErrorCount, setRemoteErrorCount] = useState<number | null>(null);
  const [remoteLoaded, setRemoteLoaded] = useState(() => Boolean(initialEvents && initialEvents.length > 0));
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [remoteFallbackNotice, setRemoteFallbackNotice] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const loaderFn = fetchEventsOverride ?? fetchSubagentEvents;
  const canFetchRemote = Boolean(hubUrl && sessionId);

  const loadRemoteEvents = useCallback(
    async (opts: { onlyErrors: boolean; beforeSeq?: number; appendOlder?: boolean; silent?: boolean }) => {
      if (!canFetchRemote || !hubUrl || !sessionId) return;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      if (opts.appendOlder) {
        setLoadingEarlier(true);
      } else if (!opts.silent) {
        setLoading(true);
      }

      try {
        const res = await loaderFn(hubUrl, sessionId, lane.subagentId, {
          onlyErrors: opts.onlyErrors,
          ...(opts.beforeSeq !== undefined
            ? { limit: 120, beforeSeq: opts.beforeSeq }
            : { tail: 120 }),
          signal: ac.signal,
        });
        if (ac.signal.aborted) return;
        if (res.summary) {
          setRemoteSummary(res.summary);
        }
        setRemoteTotalCount(typeof res.totalCount === "number" ? res.totalCount : null);
        setRemoteErrorCount(typeof res.errorCount === "number" ? res.errorCount : null);
        setRemoteHasMore(Boolean(res.hasMore));
        setRemoteLoaded(true);
        setRemoteFallbackNotice(false);
        setRemoteEvents((prev) => {
          const incoming = res.events ?? [];
          if (!opts.appendOlder) return incoming;
          const bySeq = new Map<number, DurableEventRecord>();
          for (const e of incoming) bySeq.set(e.seq, e);
          for (const e of prev) bySeq.set(e.seq, e);
          return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        });
      } catch (err) {
        if (ac.signal.aborted) return;
        // Graceful fallback to in-memory `lane.tools` on legacy Hub (404) or offline error
        if (!opts.silent) {
          setRemoteLoaded(false);
          setRemoteFallbackNotice(true);
        }
      } finally {
        if (!ac.signal.aborted) {
          setLoading(false);
          setLoadingEarlier(false);
        }
      }
    },
    [canFetchRemote, hubUrl, sessionId, lane.subagentId, loaderFn],
  );

  // Lazy-load on open and whenever `onlyErrors` filter changes
  useEffect(() => {
    if (!canFetchRemote) return;
    void loadRemoteEvents({ onlyErrors, appendOlder: false });
    return () => {
      abortRef.current?.abort();
    };
  }, [canFetchRemote, onlyErrors, loadRemoteEvents]);

  // Escape key closes drawer (capture phase + stopPropagation so underlying RightInspector stays open)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const effectiveLane = useMemo(
    () => mergeLaneWithRemoteSummary(lane, remoteSummary),
    [lane, remoteSummary],
  );

  // Live refresh while drawer is open and the subagent is still running
  useEffect(() => {
    if (!canFetchRemote || effectiveLane.status !== "running" || typeof window === "undefined") {
      return;
    }
    const timer = window.setInterval(() => {
      void loadRemoteEvents({ onlyErrors, appendOlder: false, silent: true });
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [canFetchRemote, effectiveLane.status, onlyErrors, loadRemoteEvents]);

  const remoteStream = useMemo(
    () => buildSubagentConversationStream(remoteEvents, { onlyErrors, searchQuery }),
    [remoteEvents, onlyErrors, searchQuery],
  );

  const fallbackLocalItems = useMemo<SubagentStreamItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = lane.tools.filter((step) => {
      const isErr = step.status === "error" || Boolean(step.isError);
      if (onlyErrors && !isErr) return false;
      if (!q) return true;
      const haystack = `${step.name} ${step.label} ${step.detail} ${formatToolPayload(step.input)} ${step.output ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });
    return clusterRepeatedToolErrors(filtered, { collapseNonAdjacent: onlyErrors }).map((c, idx) =>
      c.kind === "step"
        ? { kind: "step", key: c.key, seq: idx, step: c.step }
        : {
            kind: "error_cluster",
            key: c.key,
            seq: idx,
            signature: c.signature,
            toolName: c.toolName,
            sampleMessage: c.sampleMessage,
            count: c.count,
            steps: c.steps,
          },
    );
  }, [lane.tools, onlyErrors, searchQuery]);

  const streamItems = useMemo<SubagentStreamItem[]>(() => {
    if (remoteLoaded && (remoteStream.items.length > 0 || remoteEvents.length > 0 || lane.tools.length === 0)) {
      return remoteStream.items;
    }
    return fallbackLocalItems;
  }, [remoteLoaded, remoteStream.items, remoteEvents.length, lane.tools.length, fallbackLocalItems]);

  const effectiveStepCount = Math.max(
    effectiveLane.stepCount ?? 0,
    onlyErrors ? 0 : remoteStream.toolStepCount,
    lane.tools.length,
  );
  // Note: `remoteTotalCount` is raw DB event count (`tool_call` + `tool_result` + legacy `thinking`) and
  // MUST NOT be mixed into `effectiveStepCount`, which counts tool steps (never thinking/prose rows).
  void remoteTotalCount;
  const localErrorCount = lane.tools.filter((t) => t.status === "error" || Boolean(t.isError)).length;
  const effectiveErrorCount = Math.max(
    effectiveLane.errorCount ?? 0,
    remoteErrorCount ?? 0,
    localErrorCount,
  );
  const effectiveSuccessCount =
    effectiveLane.successCount !== undefined
      ? effectiveLane.successCount
      : Math.max(0, effectiveStepCount - effectiveErrorCount);
  const errorRate = effectiveStepCount > 0 ? effectiveErrorCount / effectiveStepCount : 0;
  const effectiveHighErrorRate = Boolean(
    effectiveLane.highErrorRate || isHighErrorRate(effectiveStepCount, effectiveErrorCount),
  );
  const statusMeta = getDrawerStatusMeta(effectiveLane.status, effectiveHighErrorRate);

  const fullPrompt = (effectiveLane.prompt || effectiveLane.promptPreview || "").trim();
  const fullReport = (effectiveLane.finalReport || effectiveLane.summaryPreview || "").trim();
  const workspaceUris = effectiveLane.workspaceUris ?? [];

  const totalTokens =
    (effectiveLane.usage?.inputTokens ?? 0) + (effectiveLane.usage?.outputTokens ?? 0);

  const handleCopy = async (kind: "prompt" | "report", content: string) => {
    if (!content) return;
    const ok = await copyTextToClipboard(content);
    if (ok) {
      setCopiedField(kind);
      toast.success(kind === "prompt" ? "已复制任务指令" : "已复制最终汇报");
      window.setTimeout(() => setCopiedField(null), 1500);
    }
  };

  const handleLoadEarlier = () => {
    if (loadingEarlier || !remoteHasMore || remoteEvents.length === 0) return;
    const earliestSeq = remoteEvents[0]!.seq;
    void loadRemoteEvents({ onlyErrors, beforeSeq: earliestSeq, appendOlder: true });
  };

  const renderStepRow = (step: ToolExecutionStep, keyPrefix = "") => {
    const stepKey = `${keyPrefix}${step.id}`;
    const stepOpen = Boolean(expandedSteps[stepKey]);
    const isStepError = step.status === "error" || Boolean(step.isError);
    const cleanDetail = step.detail ? cleanToolDisplayPath(step.detail) : "";
    const formattedInput = step.input !== undefined ? formatToolPayload(step.input) : "";
    const formattedOutput = step.output !== undefined ? formatToolPayload(step.output) : "";

    return (
      <div
        key={stepKey}
        data-testid="subagent-trace-step"
        data-step-error={isStepError ? "true" : "false"}
        style={{
          borderBottom: "1px solid var(--border-hairline)",
          background: isStepError
            ? "color-mix(in srgb, var(--status-danger) 4%, var(--bg-surface))"
            : "var(--bg-surface)",
        }}
      >
        <button
          type="button"
          onClick={() => setExpandedSteps((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))}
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
            fontSize: 12,
            color: step.status === "cancelled" ? "var(--text-muted)" : "var(--text-primary)",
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
            <StepCategoryIcon category={step.category} />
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
            {isStepError && <span className="ui-badge ui-badge-danger">error</span>}
            {stepOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        </button>

        {stepOpen && (
          <div
            style={{
              padding: "0 11px 9px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {formattedInput && (
              <div>
                <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 3 }}>入参</div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 7,
                    borderRadius: 6,
                    background: "var(--bg-code)",
                    fontSize: 11,
                    overflowX: "auto",
                    maxHeight: 180,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {formattedInput.length > 3500
                    ? `${formattedInput.slice(0, 3500)}\n…(已截断)`
                    : formattedInput}
                </pre>
              </div>
            )}
            {formattedOutput && (
              <div>
                <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 3 }}>
                  {isStepError ? "报错输出" : "输出"}
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 7,
                    borderRadius: 6,
                    background: isStepError ? "var(--status-danger-bg)" : "var(--bg-code)",
                    color: isStepError ? "var(--status-danger)" : "var(--text-primary)",
                    fontSize: 11,
                    overflowX: "auto",
                    maxHeight: 220,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {formattedOutput.length > 3500
                    ? `${formattedOutput.slice(0, 3500)}\n…(已截断)`
                    : formattedOutput}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const drawerContent = (
    <div
      className="nous-subagent-drawer-backdrop"
      data-testid="subagent-detail-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="nous-subagent-drawer"
        data-testid="subagent-detail-drawer"
        data-subagent-id={effectiveLane.subagentId}
        data-state="open"
        role="dialog"
        aria-modal="true"
        aria-label={`子代理详情：${cleanRole}`}
      >
        {/* Sticky Drawer Header */}
        <div className="nous-subagent-drawer-header">
          <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span
                className="ui-badge"
                data-testid="subagent-scope-badge"
                style={{
                  fontSize: 10,
                  background: "color-mix(in srgb, var(--accent-primary) 12%, var(--bg-subtle))",
                  color: "var(--accent-primary)",
                  border: "1px solid color-mix(in srgb, var(--accent-primary) 26%, transparent)",
                }}
              >
                <Layers size={10} />
                <span>同会话并发子代理</span>
              </span>
              {effectiveLane.agentType && (
                <span className="ui-badge mono" style={{ fontSize: 10 }}>
                  {effectiveLane.agentType}
                </span>
              )}
              {effectiveLane.model && (
                <span className="ui-badge mono" style={{ fontSize: 10 }}>
                  {effectiveLane.model}
                </span>
              )}
              <span className={`ui-badge ${statusMeta.badgeClass}`} style={{ fontSize: 10 }}>
                {statusMeta.label}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <Bot size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              <h3
                style={{
                  margin: 0,
                  fontSize: 15,
                  fontWeight: 650,
                  color: "var(--text-primary)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={cleanRole}
              >
                {cleanRole}
              </h3>
              {effectiveLane.durationMs !== undefined && effectiveLane.durationMs > 0 && (
                <span
                  className="mono"
                  style={{ fontSize: 11.5, color: "var(--text-muted)", flexShrink: 0 }}
                >
                  {formatDurationHuman(effectiveLane.durationMs)}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid="subagent-drawer-close"
            onClick={onClose}
            aria-label="关闭子代理详情"
            title="关闭 (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="nous-subagent-drawer-tabs" role="tablist" aria-label="子代理检视视图">
          {(
            [
              { id: "all", label: "全景" },
              { id: "report", label: "最终汇报" },
              { id: "trace", label: `对话与轨迹 (${effectiveStepCount})` },
              { id: "prompt", label: "任务指令" },
              { id: "meta", label: "运行元数据" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`subagent-drawer-tab-${tab.id}`}
              className="nous-segmented-item"
              data-active={activeTab === tab.id ? "true" : "false"}
              style={{ fontSize: 11.5, padding: "4px 9px", whiteSpace: "nowrap" }}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Scrollable Body */}
        <div className="nous-subagent-drawer-body">
          {/* High Error Alert Callout */}
          {effectiveHighErrorRate && effectiveErrorCount > 0 && (
            <div
              data-testid="subagent-drawer-error-banner"
              style={{
                padding: "9px 11px",
                borderRadius: 9,
                border: "1px solid color-mix(in srgb, var(--status-danger) 35%, transparent)",
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>
                  高错误率告警：{effectiveErrorCount} / {effectiveStepCount} 步失败 (
                  {Math.round(errorRate * 100)}%)
                </strong>
                {effectiveLane.errorGroups && effectiveLane.errorGroups.length > 0 && (
                  <div style={{ marginTop: 3, fontSize: 11.5, opacity: 0.92 }}>
                    主要报错：
                    {effectiveLane.errorGroups
                      .slice(0, 2)
                      .map((g) => `${g.toolName || g.key} × ${g.count}${g.sampleMessage ? ` (${g.sampleMessage})` : ""}`)
                      .join("；")}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 1. 任务指令 Section */}
          {(activeTab === "all" || activeTab === "prompt") && (
            <section className="nous-subagent-drawer-section" data-testid="subagent-prompt-section">
              <div className="nous-subagent-drawer-section-header">
                <span style={{ fontWeight: 600, fontSize: 12.5, color: "var(--text-primary)" }}>
                  任务指令
                </span>
                {fullPrompt && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => void handleCopy("prompt", fullPrompt)}
                    title="复制任务指令"
                  >
                    {copiedField === "prompt" ? <Check size={11} /> : <Copy size={11} />}
                    <span>{copiedField === "prompt" ? "已复制" : "复制"}</span>
                  </button>
                )}
              </div>
              {workspaceUris.length > 0 && (
                <div
                  data-testid="subagent-workspace-mounts"
                  style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 6 }}
                >
                  {workspaceUris.map((uri) => (
                    <span
                      key={uri}
                      className="ui-badge mono"
                      style={{
                        fontSize: 10.5,
                        maxWidth: "100%",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                      title={`工作区挂载：${uri}`}
                    >
                      <FolderGit2 size={10} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                        {cleanToolDisplayPath(uri)}
                      </span>
                    </span>
                  ))}
                </div>
              )}
              <div
                style={{
                  fontSize: 12.5,
                  lineHeight: 1.6,
                  color: fullPrompt ? "var(--text-primary)" : "var(--text-muted)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  maxHeight: activeTab === "prompt" ? 420 : 160,
                  overflowY: "auto",
                }}
              >
                {fullPrompt || "无持久化任务指令记录"}
              </div>
            </section>
          )}

          {/* 2. 最终汇报 Section */}
          {(activeTab === "all" || activeTab === "report") && (
            <section className="nous-subagent-drawer-section" data-testid="subagent-final-report-section">
              <div className="nous-subagent-drawer-section-header">
                <span style={{ fontWeight: 600, fontSize: 12.5, color: "var(--text-primary)" }}>
                  最终汇报
                </span>
                {fullReport && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => void handleCopy("report", fullReport)}
                    title="复制最终汇报"
                  >
                    {copiedField === "report" ? <Check size={11} /> : <Copy size={11} />}
                    <span>{copiedField === "report" ? "已复制" : "复制"}</span>
                  </button>
                )}
              </div>
              {fullReport ? (
                <div
                  className="nous-assistant-body"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "var(--bg-surface)",
                    border: "1px solid var(--border-hairline)",
                    fontSize: 13,
                  }}
                >
                  <MarkdownRenderer
                    content={fullReport}
                    eventId={`subagent_report_${effectiveLane.subagentId}`}
                    theme={theme}
                    onFileClick={onOpenFile}
                    onWebPreviewClick={onOpenWebPreview}
                    linkContext={linkContext}
                  />
                </div>
              ) : (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-muted)",
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  {effectiveLane.status === "running"
                    ? effectiveLane.thinkingPreview || "子代理仍在执行中，完成后将在此展示最终汇报…"
                    : effectiveLane.errorMessage || "该子代理未返回独立 Markdown 汇报正文。"}
                </div>
              )}
            </section>
          )}

          {/* 3. 对话与轨迹 Section */}
          {(activeTab === "all" || activeTab === "trace") && (
            <section className="nous-subagent-drawer-section" data-testid="subagent-trace-section">
              <div className="nous-subagent-drawer-section-header" style={{ flexWrap: "wrap", gap: 6 }}>
                <span style={{ fontWeight: 600, fontSize: 12.5, color: "var(--text-primary)" }}>
                  对话与轨迹
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <div className="nous-segmented" role="group" aria-label="轨迹筛选">
                    <button
                      type="button"
                      className="nous-segmented-item"
                      data-active={!onlyErrors ? "true" : "false"}
                      style={{ fontSize: 11, padding: "2px 8px" }}
                      onClick={() => setOnlyErrors(false)}
                    >
                      全部 ({effectiveStepCount})
                    </button>
                    <button
                      type="button"
                      data-testid="subagent-trace-only-errors-toggle"
                      aria-pressed={onlyErrors}
                      className="nous-segmented-item"
                      data-active={onlyErrors ? "true" : "false"}
                      style={{
                        fontSize: 11,
                        padding: "2px 8px",
                        color: effectiveErrorCount > 0 ? "var(--status-danger)" : undefined,
                      }}
                      onClick={() => setOnlyErrors((v) => !v)}
                    >
                      <Filter size={10} />
                      <span>仅看报错 ({effectiveErrorCount})</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Keyword Filter */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "5px 9px",
                  borderRadius: 8,
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-subtle)",
                }}
              >
                <Search size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="按工具名、路径或报错信息过滤…"
                  aria-label="过滤子代理执行步骤"
                  style={{
                    border: "none",
                    outline: "none",
                    background: "transparent",
                    width: "100%",
                    fontSize: 12,
                    color: "var(--text-primary)",
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => setSearchQuery("")}
                    aria-label="清空搜索"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              {/* Trace List */}
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 8,
                  overflow: "hidden",
                  background: "var(--bg-surface)",
                }}
              >
                {remoteHasMore && (
                  <div
                    style={{
                      padding: "6px 10px",
                      borderBottom: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      display: "flex",
                      justifyContent: "center",
                    }}
                  >
                    <button
                      type="button"
                      data-testid="subagent-load-earlier-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={loadingEarlier}
                      onClick={handleLoadEarlier}
                    >
                      {loadingEarlier ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <Clock size={11} />
                      )}
                      <span>加载更早步骤</span>
                    </button>
                  </div>
                )}

                {loading && streamItems.length === 0 ? (
                  <div
                    style={{
                      padding: "16px 12px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 8,
                      fontSize: 12,
                      color: "var(--text-muted)",
                    }}
                  >
                    <Loader2 size={13} className="animate-spin" />
                    <span>正在按需加载子代理对话与轨迹…</span>
                  </div>
                ) : streamItems.length === 0 ? (
                  <div style={{ padding: "12px", fontSize: 12, color: "var(--text-muted)" }}>
                    {onlyErrors
                      ? "当前筛选条件下无报错步骤。"
                      : effectiveLane.errorGroups && effectiveLane.errorGroups.length > 0
                        ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              <div>
                                {remoteFallbackNotice
                                  ? "当前 Hub 未提供独立子代理轨迹端点，展示摘要错误聚类："
                                  : "暂无详细步骤，错误摘要聚类如下："}
                              </div>
                              {effectiveLane.errorGroups.map((g) => (
                                <div
                                  key={g.key}
                                  data-testid="subagent-error-cluster"
                                  style={{
                                    padding: "6px 9px",
                                    borderRadius: 6,
                                    background: "var(--status-danger-bg)",
                                    color: "var(--status-danger)",
                                    fontSize: 11.5,
                                    fontWeight: 500,
                                  }}
                                >
                                  {g.toolName || g.key} 失败 × {g.count}
                                  {g.sampleMessage ? ` · ${g.sampleMessage}` : ""}
                                </div>
                              ))}
                            </div>
                          )
                        : "暂无可展示的对话或工具轨迹。"}
                  </div>
                ) : (
                  streamItems.map((item) => {
                    if (item.kind === "thought") {
                      const thoughtOpen = Boolean(expandedThoughts[item.key]);
                      const preview = item.text.replace(/\s+/g, " ").trim();
                      return (
                        <div
                          key={item.key}
                          data-testid="subagent-thought-block"
                          style={{
                            borderBottom: "1px solid var(--border-hairline)",
                            background: "var(--bg-subtle)",
                          }}
                        >
                          <button
                            type="button"
                            aria-expanded={thoughtOpen}
                            onClick={() =>
                              setExpandedThoughts((prev) => ({
                                ...prev,
                                [item.key]: !prev[item.key],
                              }))
                            }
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
                              fontSize: 11.5,
                              color: "var(--text-muted)",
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
                              <Brain size={12} style={{ flexShrink: 0 }} />
                              <span style={{ fontWeight: 600, flexShrink: 0 }}>思考过程</span>
                              {!thoughtOpen && (
                                <span
                                  style={{
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                    minWidth: 0,
                                    flex: 1,
                                    opacity: 0.85,
                                  }}
                                >
                                  {preview}
                                </span>
                              )}
                            </span>
                            {thoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </button>
                          {thoughtOpen && (
                            <div
                              style={{
                                padding: "0 11px 9px 29px",
                                fontSize: 11.5,
                                lineHeight: 1.55,
                                color: "var(--text-secondary)",
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-word",
                                maxHeight: 280,
                                overflowY: "auto",
                              }}
                            >
                              {item.text}
                            </div>
                          )}
                        </div>
                      );
                    }
                    if (item.kind === "message") {
                      return (
                        <div
                          key={item.key}
                          data-testid="subagent-message-block"
                          data-final-report={item.isFinalReport ? "true" : "false"}
                          style={{
                            borderBottom: "1px solid var(--border-hairline)",
                            padding: "10px 12px",
                            background: item.isFinalReport
                              ? "color-mix(in srgb, var(--accent-primary) 5%, var(--bg-surface))"
                              : "var(--bg-surface)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <span
                              className={`ui-badge ${item.isFinalReport ? "ui-badge-accent" : ""}`}
                              style={{ fontSize: 10 }}
                            >
                              <Sparkles size={10} />
                              <span>{item.isFinalReport ? "最终汇报" : "阶段输出"}</span>
                            </span>
                            {item.createdAt > 0 && (
                              <span className="mono" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                                {formatClockTimestamp(item.createdAt)}
                              </span>
                            )}
                          </div>
                          <div className="nous-assistant-body" style={{ fontSize: 12.5 }}>
                            <MarkdownRenderer
                              content={item.text}
                              eventId={`subagent_msg_${item.key}`}
                              theme={theme}
                              onFileClick={onOpenFile}
                              onWebPreviewClick={onOpenWebPreview}
                              linkContext={linkContext}
                            />
                          </div>
                        </div>
                      );
                    }
                    if (item.kind === "step") {
                      return renderStepRow(item.step);
                    }
                    const clusterOpen = Boolean(expandedClusters[item.key]);
                    return (
                      <div
                        key={item.key}
                        data-testid="subagent-error-cluster"
                        data-cluster-count={item.count}
                        style={{
                          borderBottom: "1px solid var(--border-hairline)",
                          background: "color-mix(in srgb, var(--status-danger) 7%, var(--bg-surface))",
                        }}
                      >
                        <button
                          type="button"
                          aria-expanded={clusterOpen}
                          onClick={() =>
                            setExpandedClusters((prev) => ({
                              ...prev,
                              [item.key]: !prev[item.key],
                            }))
                          }
                          style={{
                            width: "100%",
                            border: "none",
                            background: "transparent",
                            padding: "8px 11px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: 12,
                            color: "var(--status-danger)",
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
                            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                            <span
                              style={{
                                fontWeight: 600,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={`${item.toolName} 失败 × ${item.count} · ${item.sampleMessage}`}
                            >
                              {item.toolName} 失败 × {item.count}
                              {item.sampleMessage ? ` · ${item.sampleMessage}` : ""}
                            </span>
                          </span>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              flexShrink: 0,
                              fontSize: 11,
                            }}
                          >
                            <span>{clusterOpen ? "收起明细" : "展开明细"}</span>
                            {clusterOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </span>
                        </button>
                        {clusterOpen && (
                          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingLeft: 10 }}>
                            {item.steps.map((s) => renderStepRow(s, `${item.key}:`))}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          )}

          {/* 4. 运行元数据 Section */}
          {(activeTab === "all" || activeTab === "meta") && (
            <section className="nous-subagent-drawer-section" data-testid="subagent-metadata-section">
              <div className="nous-subagent-drawer-section-header">
                <span style={{ fontWeight: 600, fontSize: 12.5, color: "var(--text-primary)" }}>
                  运行元数据
                </span>
              </div>
              <div className="nous-subagent-meta-grid">
                <div className="nous-subagent-meta-cell">
                  <div className="nous-subagent-meta-label">类型 / 模型</div>
                  <div className="nous-subagent-meta-val mono">
                    {effectiveLane.agentType || "default"}
                    {effectiveLane.model ? ` · ${effectiveLane.model}` : ""}
                  </div>
                </div>
                <div className="nous-subagent-meta-cell">
                  <div className="nous-subagent-meta-label">执行时间</div>
                  <div className="nous-subagent-meta-val mono">
                    {formatClockTimestamp(effectiveLane.startedAt)} →{" "}
                    {formatClockTimestamp(effectiveLane.completedAt ?? effectiveLane.finishedAt)}
                    {effectiveLane.durationMs !== undefined && effectiveLane.durationMs > 0
                      ? ` (${formatDurationHuman(effectiveLane.durationMs)})`
                      : ""}
                  </div>
                </div>
                <div className="nous-subagent-meta-cell">
                  <div className="nous-subagent-meta-label">步数与错误率</div>
                  <div className="nous-subagent-meta-val mono">
                    {effectiveStepCount} 步 · 成功 {effectiveSuccessCount} · 失败{" "}
                    {effectiveErrorCount}
                    {effectiveStepCount > 0 ? ` (${Math.round(errorRate * 100)}%)` : ""}
                  </div>
                </div>
                <div className="nous-subagent-meta-cell">
                  <div className="nous-subagent-meta-label">Token 用量</div>
                  <div className="nous-subagent-meta-val mono">
                    {totalTokens > 0
                      ? `${formatTokenCompact(totalTokens)} (入 ${formatTokenCompact(effectiveLane.usage?.inputTokens ?? 0)} / 出 ${formatTokenCompact(effectiveLane.usage?.outputTokens ?? 0)}${effectiveLane.usage?.cachedTokens ? ` / 缓存 ${formatTokenCompact(effectiveLane.usage.cachedTokens)}` : ""})`
                      : "未上报"}
                  </div>
                </div>
              </div>
              {effectiveLane.status === "cancelled" && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--text-muted)" }}>
                  <OctagonX size={12} />
                  <span>该子代理已中止执行</span>
                </div>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(drawerContent, document.body);
  }
  return drawerContent;
}
