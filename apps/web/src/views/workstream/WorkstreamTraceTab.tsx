import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Clock,
  ExternalLink,
  Globe,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import {
  fetchWorkstreamTrace,
  formatRelativeTime,
  type TaskTraceAnomaly,
  type TaskTraceResponse,
  type TaskTraceSession,
} from "../../lib/api.js";
import { computeCacheHitPercent } from "../../lib/chat-stream.js";
import {
  formatDurationHuman,
  formatRolloverBadge,
  formatTokenCompact,
  getSessionStatusMeta,
  getTokenMetricValue,
  sanitizeSessionTitle,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../../lib/rollover-chains.js";
import {
  extractAggregatedFederatedTopology,
  formatExternalPrChipLabel,
  getExternalDelegationStatusMeta,
  isSafeExternalHttpUrl,
  makeFederatedGroupKey,
  resolveRemoteSessionOpenUrl,
  TaskCollaborationGraph,
  type FederatedBotGroup,
} from "../../components/TaskCollaborationGraph.js";
import {
  computeTokenSankeyFlowTotal,
  getBotVizColor,
  TokenFinOpsSankey,
} from "../../components/TokenFinOpsSankey.js";

export interface WorkstreamTraceTabProps {
  hubUrl: string;
  workstreamId: string;
  eventTick?: number;
  workstreamEventTick?: number;
  lastEventWorkstreamId?: string | null;
  reconnectTick?: number;
  onOpenSession: (sessionId: string) => void;
}

const METRIC_ORDER: readonly TokenMetricMode[] = ["gross", "uncached", "weighted"];
const TRACE_TICK_THROTTLE_MS = 1600;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function formatAnomalyBadge(anomaly: TaskTraceAnomaly): {
  label: string;
  badgeClass: string;
  title: string;
} {
  switch (anomaly.code) {
    case "L2_APPROVAL_WAIT":
      return {
        label: `L2 审批等待 ${formatDurationHuman(anomaly.waitMs ?? 0)}`,
        badgeClass: "ui-badge-warn",
        title: `会话 ${anomaly.sessionId} 累计 L2 人工审批等待 ${formatDurationHuman(anomaly.waitMs ?? 0)}`,
      };
    case "HIGH_ROLLOVER":
      return {
        label: `滚新 ${anomaly.rolloverCount ?? 0} 次`,
        badgeClass: "ui-badge-warn",
        title: `同一逻辑泳道累计滚新 ${anomaly.rolloverCount ?? 0} 次`,
      };
    case "LONG_TOOL_RUN":
      return {
        label: `长工具运行${anomaly.toolCategory ? ` (${anomaly.toolCategory})` : ""}${
          anomaly.durationMs ? ` · ${formatDurationHuman(anomaly.durationMs)}` : ""
        }`,
        badgeClass: "ui-badge-warn",
        title: anomaly.message || "工具单次调用耗时较长",
      };
    case "SESSION_ERROR":
    default:
      return {
        label: "会话异常",
        badgeClass: "ui-badge-danger",
        title: anomaly.message || `会话 ${anomaly.sessionId} 出现异常`,
      };
  }
}

function formatSessionTitle(sess: TaskTraceSession): string {
  const cleaned = sanitizeSessionTitle(sess.title ?? "", 44);
  if (cleaned) return cleaned;
  if (sess.stageTag?.trim()) return sess.stageTag.trim();
  return sess.sessionId.slice(0, 12);
}

export function WorkstreamTraceTab({
  hubUrl,
  workstreamId,
  eventTick,
  workstreamEventTick,
  lastEventWorkstreamId,
  reconnectTick,
  onOpenSession,
}: WorkstreamTraceTabProps) {
  const [trace, setTrace] = useState<TaskTraceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<TokenMetricMode>("gross");
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedFederatedGroupKey, setSelectedFederatedGroupKey] = useState<string | null>(null);
  const [selectedExternalDelegationId, setSelectedExternalDelegationId] = useState<string | null>(
    null,
  );

  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const lastSyncAtRef = useRef(0);
  const lastEventTickRef = useRef<number | undefined>(eventTick);
  const lastWorkstreamTickRef = useRef<number | undefined>(workstreamEventTick);
  const lastReconnectTickRef = useRef<number | undefined>(reconnectTick);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadTrace = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const seq = ++reqSeqRef.current;
      lastSyncAtRef.current = Date.now();

      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const res = await fetchWorkstreamTrace(hubUrl, workstreamId, { signal: ac.signal });
        if (ac.signal.aborted || seq !== reqSeqRef.current) return;
        setTrace(res);
        setError(null);
      } catch (err) {
        if (isAbortError(err) || ac.signal.aborted || seq !== reqSeqRef.current) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : "加载需求协作与成本分析失败");
        }
      } finally {
        if (!ac.signal.aborted && seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [hubUrl, workstreamId],
  );

  // Initial load & reset on workstream switch
  useEffect(() => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    lastEventTickRef.current = eventTick;
    lastWorkstreamTickRef.current = workstreamEventTick;
    lastReconnectTickRef.current = reconnectTick;
    setTrace(null);
    setSelectedBotId(null);
    setSelectedFederatedGroupKey(null);
    setSelectedExternalDelegationId(null);
    void loadTrace({ silent: false });

    return () => {
      if (throttleTimerRef.current !== null) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workstreamId, loadTrace]);

  // Throttled silent refresh scoped to matching workstreamEventTick / reconnectTick (FE-P1-1)
  useEffect(() => {
    let shouldRefresh = false;

    if (reconnectTick !== undefined && lastReconnectTickRef.current !== reconnectTick) {
      lastReconnectTickRef.current = reconnectTick;
      shouldRefresh = true;
    }

    if (workstreamEventTick !== undefined) {
      if (lastWorkstreamTickRef.current !== workstreamEventTick) {
        lastWorkstreamTickRef.current = workstreamEventTick;
        if (lastEventWorkstreamId == null || lastEventWorkstreamId === workstreamId) {
          shouldRefresh = true;
        }
      }
      lastEventTickRef.current = eventTick;
    } else if (eventTick !== undefined && lastEventTickRef.current !== eventTick) {
      lastEventTickRef.current = eventTick;
      shouldRefresh = true;
    }

    if (!shouldRefresh) return;
    if (throttleTimerRef.current !== null) return;
    const elapsed = Date.now() - lastSyncAtRef.current;
    const delay = elapsed >= TRACE_TICK_THROTTLE_MS ? 180 : TRACE_TICK_THROTTLE_MS - elapsed;
    throttleTimerRef.current = setTimeout(() => {
      throttleTimerRef.current = null;
      void loadTrace({ silent: true });
    }, delay);
  }, [workstreamEventTick, lastEventWorkstreamId, reconnectTick, eventTick, workstreamId, loadTrace]);

  const selectedBotIndex = useMemo(() => {
    if (!trace || trace.bots.length === 0) return -1;
    if (selectedBotId) {
      const idx = trace.bots.findIndex((b) => b.botId === selectedBotId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [trace, selectedBotId]);

  const selectedBot =
    trace && selectedBotIndex >= 0 ? (trace.bots[selectedBotIndex] ?? null) : null;

  const selectedBotSessionsNewestFirst = useMemo(
    () =>
      selectedBot
        ? [...selectedBot.sessions].sort(
            (a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt),
          )
        : [],
    [selectedBot],
  );

  const federatedTopology = useMemo(
    () => (trace ? extractAggregatedFederatedTopology(trace) : null),
    [trace],
  );

  const selectedFederatedGroup: FederatedBotGroup | null = useMemo(() => {
    if (!trace || !federatedTopology) return null;
    if (selectedFederatedGroupKey) {
      const matched = federatedTopology.groups.find((g) => g.groupKey === selectedFederatedGroupKey);
      if (matched) return matched;
    }
    if (selectedExternalDelegationId) {
      const ext = (trace.externalDelegations ?? []).find(
        (d) => d.id === selectedExternalDelegationId,
      );
      if (ext) {
        const key = makeFederatedGroupKey(ext.targetHubLabel, ext.targetBotName);
        return federatedTopology.groups.find((g) => g.groupKey === key) ?? null;
      }
    }
    return null;
  }, [trace, federatedTopology, selectedFederatedGroupKey, selectedExternalDelegationId]);

  const selectedBotAnomalies = useMemo(() => {
    if (!trace || !selectedBot) return [];
    return trace.anomalies.filter((a) => a.botId === selectedBot.botId);
  }, [trace, selectedBot]);

  if (loading && !trace) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="nous-skeleton" style={{ height: 48, borderRadius: 10 }} />
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 400px), 1fr))",
            gap: 14,
          }}
        >
          <div className="nous-skeleton" style={{ height: 260, borderRadius: 12 }} />
          <div className="nous-skeleton" style={{ height: 260, borderRadius: 12 }} />
        </div>
        <div className="nous-skeleton" style={{ height: 180, borderRadius: 12 }} />
      </div>
    );
  }

  if (error && !trace) {
    return (
      <div
        className="nous-card"
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 10,
          textAlign: "center",
        }}
      >
        <AlertTriangle size={22} color="var(--status-danger)" />
        <div style={{ fontWeight: 600, fontSize: 14 }}>加载需求协作与成本分析失败</div>
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{error}</div>
        <button type="button" className="ui-btn ui-btn-sm" onClick={() => void loadTrace({ silent: false })}>
          <RefreshCw size={13} />
          <span>重试</span>
        </button>
      </div>
    );
  }

  if (!trace || trace.bots.length === 0) {
    return (
      <div
        className="nous-card"
        style={{
          padding: "36px 20px",
          textAlign: "center",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 10,
          color: "var(--text-muted)",
        }}
      >
        <Sparkles size={24} style={{ color: "var(--accent-primary)", opacity: 0.8 }} />
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-primary)" }}>
          尚无协作拓扑与 Token 消耗记录
        </div>
        <div style={{ fontSize: 12.5, maxWidth: 440, lineHeight: 1.65 }}>
          当本需求下创建阶段会话并产生执行或跨 Bot 委派后，这里将自动聚合全部任务树的跨机拓扑、Token 四象限桑基图与各 Bot 耗时明细。
        </div>
      </div>
    );
  }

  const totalCacheHitPct = computeCacheHitPercent(
    trace.summary.tokens.grossInput,
    trace.summary.tokens.cachedInput,
  );
  const selectedBotColor = getBotVizColor(selectedBotIndex >= 0 ? selectedBotIndex : 0);
  const selectedBotCachePct = selectedBot
    ? computeCacheHitPercent(selectedBot.tokens.grossInput, selectedBot.tokens.cachedInput)
    : 0;
  const rolloverTotalBadge = formatRolloverBadge(trace.summary.rolloverCount);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Top Objective Summary Bar + 3-Metric FinOps Switcher */}
      <div
        className="nous-card"
        style={{
          padding: "12px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span className="ui-badge ui-badge-accent mono">
            {trace.summary.botCount} Bot · {trace.summary.sessionCount} 会话
          </span>
          <span className="ui-badge mono">委派 {trace.summary.delegationCount} 轮</span>
          {rolloverTotalBadge && (
            <span className="ui-badge mono" title={`累计滚新 ${trace.summary.rolloverCount} 次`}>
              滚新 {rolloverTotalBadge}
            </span>
          )}
          <span className="ui-badge mono">{trace.summary.stepCount} 步</span>
          <span style={{ fontSize: 12, color: "var(--text-secondary)" }} className="mono">
            净新增 <strong>{formatTokenCompact(trace.summary.tokens.uncachedInput)}</strong> · 缓存命中{" "}
            <strong>{totalCacheHitPct}%</strong> · 输出{" "}
            <strong>{formatTokenCompact(trace.summary.tokens.output)}</strong>
          </span>
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <div
            className="nous-segmented"
            role="group"
            aria-label="需求 Token 统计口径"
            style={{ display: "inline-flex", gap: 2 }}
          >
            {METRIC_ORDER.map((m) => (
              <button
                key={m}
                type="button"
                className="nous-segmented-item"
                data-active={metric === m ? "true" : "false"}
                style={{ fontSize: 11.5, padding: "3px 9px" }}
                onClick={() => setMetric(m)}
              >
                {TOKEN_METRIC_LABELS[m]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={() => void loadTrace({ silent: true })}
            title="刷新需求协作拓扑与 Token 统计"
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Upper 2-Column Linked Visualizations: Cross-Host Topology + 3-Layer FinOps Sankey */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))",
          gap: 16,
          alignItems: "start",
        }}
      >
        <section
          className="nous-card"
          style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>跨机协作拓扑</strong>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              点击任意 Bot 节点联动高亮下方明细
            </span>
          </div>
          <TaskCollaborationGraph
            trace={trace}
            selectedBotId={selectedBot?.botId ?? null}
            selectedExternalDelegationId={selectedExternalDelegationId}
            selectedFederatedGroupKey={selectedFederatedGroupKey}
            metric={metric}
            mode="expanded"
            onSelectBot={(botId) => {
              setSelectedFederatedGroupKey(null);
              setSelectedExternalDelegationId(null);
              setSelectedBotId(botId);
            }}
            onSelectFederatedGroup={(groupKey) => {
              setSelectedExternalDelegationId(null);
              setSelectedFederatedGroupKey((prev) => (prev === groupKey ? null : groupKey));
            }}
            onSelectExternalDelegation={(delegationId) => {
              setSelectedFederatedGroupKey(null);
              setSelectedExternalDelegationId((prev) =>
                prev === delegationId ? null : delegationId,
              );
            }}
          />
          {selectedFederatedGroup && (
            <div
              data-testid="workstream-federated-group-detail"
              style={{
                border: "1px dashed color-mix(in srgb, #d97706 60%, var(--border-strong))",
                borderRadius: "var(--radius-sm)",
                background: "color-mix(in srgb, #f59e0b 6%, var(--bg-subtle))",
                padding: "10px 12px",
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
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Globe size={13} color="#d97706" />
                  <strong style={{ fontSize: 13 }}>{selectedFederatedGroup.targetBotName}</strong>
                  <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                    {selectedFederatedGroup.targetHubLabel}
                  </span>
                  <span
                    className={`ui-badge ${getExternalDelegationStatusMeta(selectedFederatedGroup.effectiveStatus).badgeClass}`.trim()}
                  >
                    {getExternalDelegationStatusMeta(selectedFederatedGroup.effectiveStatus).label}
                  </span>
                  <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                    {selectedFederatedGroup.delegationCount} 轮 · {selectedFederatedGroup.totalStepCount} 步
                  </span>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  aria-label="关闭跨 Hub 委派详情"
                  onClick={() => {
                    setSelectedFederatedGroupKey(null);
                    setSelectedExternalDelegationId(null);
                  }}
                >
                  <X size={12} />
                </button>
              </div>
              {selectedFederatedGroup.tokens && (
                <div
                  className="mono"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                    flexWrap: "wrap",
                  }}
                >
                  <span>毛输入 {formatTokenCompact(selectedFederatedGroup.tokens.grossInput)}</span>
                  <span>
                    缓存 {formatTokenCompact(selectedFederatedGroup.tokens.cachedInput)} (
                    {computeCacheHitPercent(
                      selectedFederatedGroup.tokens.grossInput,
                      selectedFederatedGroup.tokens.cachedInput,
                    )}
                    %)
                  </span>
                  <span>净新增 {formatTokenCompact(selectedFederatedGroup.tokens.uncachedInput)}</span>
                  <span>输出 {formatTokenCompact(selectedFederatedGroup.tokens.output)}</span>
                </div>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {selectedFederatedGroup.delegations.map((d) => {
                  const st = getExternalDelegationStatusMeta(d.status);
                  const safePr = d.prUrl && isSafeExternalHttpUrl(d.prUrl) ? d.prUrl : null;
                  const remoteUrl = resolveRemoteSessionOpenUrl(d);
                  return (
                    <div
                      key={d.id}
                      data-testid="workstream-federated-delegation-row"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        background: "var(--bg-surface)",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                        <span className={`ui-badge ${st.badgeClass}`.trim()} style={{ flexShrink: 0 }}>
                          {st.label}
                        </span>
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            color: "var(--text-primary)",
                            fontWeight: 550,
                          }}
                        >
                          {sanitizeSessionTitle(d.title, 54) || d.remoteSessionId.slice(0, 12)}
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                          {d.stepCount} 步
                        </span>
                      </div>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {safePr && (
                          <a
                            href={safePr}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ui-badge ui-badge-accent mono"
                            style={{ textDecoration: "none" }}
                          >
                            {formatExternalPrChipLabel(safePr)}
                          </a>
                        )}
                        {remoteUrl && (
                          <a
                            href={remoteUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            title="打开远端会话"
                          >
                            <ExternalLink size={11} />
                            <span>远端会话</span>
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        <section
          className="nous-card"
          style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>
              Token 成本流向 · {TOKEN_METRIC_LABELS[metric]}
              <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)", marginLeft: 5 }}>
                (含模型输出)
              </span>
            </strong>
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              总计 {formatTokenCompact(computeTokenSankeyFlowTotal(trace, metric))}
            </span>
          </div>
          <TokenFinOpsSankey
            trace={trace}
            metric={metric}
            mode="expanded"
            selectedBotId={selectedBot?.botId ?? null}
            onSelectBot={setSelectedBotId}
          />
        </section>
      </div>

      {/* Lower Selected Bot Drill-Down Card: 4-Quadrant Tokens, Duration Breakdown, Anomalies & Sessions */}
      {selectedBot && (
        <section
          className="nous-card"
          style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}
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
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span
                style={{
                  width: 11,
                  height: 11,
                  borderRadius: 999,
                  background: selectedBotColor,
                  flexShrink: 0,
                }}
              />
              <strong style={{ fontSize: 14 }}>{selectedBot.name}</strong>
              <span className="ui-badge mono" style={{ fontSize: 11 }}>
                {selectedBot.nodeName || selectedBot.nodeId}
              </span>
              <span className={`ui-badge ${getSessionStatusMeta(selectedBot.status).badgeClass}`}>
                <span className={`status-dot ${getSessionStatusMeta(selectedBot.status).dotClass}`} />
                <span>{getSessionStatusMeta(selectedBot.status).shortLabel}</span>
              </span>
              {selectedBot.rolloverCount > 0 && (
                <span className="ui-badge mono">
                  {formatRolloverBadge(selectedBot.rolloverCount)}
                </span>
              )}
            </div>

            <div
              className="mono"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 12,
                fontSize: 11.5,
                color: "var(--text-secondary)",
                flexWrap: "wrap",
              }}
            >
              <span>毛输入 {formatTokenCompact(selectedBot.tokens.grossInput)}</span>
              <span>
                缓存 {formatTokenCompact(selectedBot.tokens.cachedInput)} ({selectedBotCachePct}%)
              </span>
              <span>净新增 {formatTokenCompact(selectedBot.tokens.uncachedInput)}</span>
              <span>输出 {formatTokenCompact(selectedBot.tokens.output)}</span>
              <span>等效成本 {formatTokenCompact(selectedBot.tokens.weightedCostUnits)}</span>
            </div>
          </div>

          {/* Duration Breakdown + Objective Anomalies */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="ui-badge mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Clock size={11} />
              LLM {formatDurationHuman(selectedBot.llmMs)}
            </span>
            <span className="ui-badge mono">工具 {formatDurationHuman(selectedBot.toolMs)}</span>
            <span
              className={`ui-badge mono ${selectedBot.approvalWaitMs >= 1000 ? "ui-badge-warn" : ""}`}
            >
              L2 审批 {formatDurationHuman(selectedBot.approvalWaitMs)}
            </span>
            {selectedBotAnomalies.map((anomaly, idx) => {
              const disp = formatAnomalyBadge(anomaly);
              return (
                <span
                  key={`${anomaly.code}:${anomaly.sessionId}:${idx}`}
                  className={`ui-badge ${disp.badgeClass}`}
                  title={disp.title}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  {anomaly.code === "L2_APPROVAL_WAIT" ? (
                    <ShieldAlert size={11} />
                  ) : anomaly.code === "HIGH_ROLLOVER" ? (
                    <Zap size={11} />
                  ) : (
                    <AlertTriangle size={11} />
                  )}
                  <span>{disp.label}</span>
                </span>
              );
            })}
          </div>

          {/* Selected Bot Sessions List */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }}>
              关联会话明细 ({selectedBotSessionsNewestFirst.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {selectedBotSessionsNewestFirst.map((sess) => {
                const sMeta = getSessionStatusMeta(sess.status);
                const metricVal = getTokenMetricValue(sess.tokens, metric);
                const sCachePct = computeCacheHitPercent(
                  sess.tokens.grossInput,
                  sess.tokens.cachedInput,
                );
                return (
                  <div
                    key={sess.sessionId}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                      padding: "9px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 3 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className={`status-dot ${sMeta.dotClass}`} style={{ flexShrink: 0 }} />
                        <span className="mono" style={{ fontSize: 11.5, fontWeight: 650 }}>
                          Gen#{sess.generationIndex}
                        </span>
                        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                          {formatSessionTitle(sess)}
                        </span>
                        {sess.stageTag && (
                          <span className="ui-badge ui-badge-accent">{sess.stageTag}</span>
                        )}
                        <span className={`ui-badge ${sMeta.badgeClass}`}>{sMeta.shortLabel}</span>
                      </div>
                      <div
                        className="mono"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          flexWrap: "wrap",
                        }}
                      >
                        <span>{sess.sessionId.slice(0, 12)}</span>
                        <span>
                          {sess.turnCount} 轮 · {sess.stepCount} 步
                        </span>
                        <span>
                          {TOKEN_METRIC_LABELS[metric]} {formatTokenCompact(metricVal)}
                        </span>
                        <span>缓存 {sCachePct}%</span>
                        <span>更新于 {formatRelativeTime(sess.updatedAt)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => onOpenSession(sess.sessionId)}
                      style={{ flexShrink: 0 }}
                    >
                      <span>↗ 在中间打开</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
