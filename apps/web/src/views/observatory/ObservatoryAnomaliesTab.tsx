import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  Search,
  Wand2,
  X,
} from "lucide-react";
import type {
  AgentAnomalyKind,
  AgentAnomalyRecord,
  AgentAnomalySeverity,
  AgentAnomalyStatus,
  AgentAnomalySummary,
  BotSummary,
} from "../../lib/api.js";
import {
  formatRelativeTime,
  sanitizeSessionTitle,
} from "../../lib/rollover-chains.js";
import {
  AGENT_ANOMALY_KIND_META,
  formatEvidenceValue,
  getAnomalySeverityMeta,
  getAnomalyStatusMeta,
} from "./helpers.js";

export interface ObservatoryAnomaliesTabProps {
  title?: string;
  scanLabel?: string;
  distillLabel?: string;
  anomalies: AgentAnomalyRecord[];
  anomalySummary: AgentAnomalySummary | null;
  loadingAnomalies: boolean;
  scanningAnomalies: boolean;
  busyAnomalyId: string | null;
  distillingAnomalyId: string | null;
  anomalyStatusFilter: AgentAnomalyStatus | "all";
  anomalySeverityFilter: AgentAnomalySeverity | "all";
  anomalyKindFilter: AgentAnomalyKind | "all";
  botById: ReadonlyMap<string, BotSummary>;
  onChangeStatusFilter: (status: AgentAnomalyStatus | "all") => void;
  onChangeSeverityFilter: (severity: AgentAnomalySeverity | "all") => void;
  onChangeKindFilter: (kind: AgentAnomalyKind | "all") => void;
  onScanAnomalies: () => void;
  onAnomalyStatusChange: (anomalyId: string, status: AgentAnomalyStatus) => void;
  onDistillAnomalyTrajectory: (anomaly: AgentAnomalyRecord) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenSessionWithTrace?: (sessionId: string) => void;
}

export function ObservatoryAnomaliesTab({
  title = "AgentOps 异常诊断 (Anomalies)",
  scanLabel = "立即扫描 (Scan)",
  distillLabel = "提炼防坑 Skill 草案 (Distill)",
  anomalies,
  anomalySummary,
  loadingAnomalies,
  scanningAnomalies,
  busyAnomalyId,
  distillingAnomalyId,
  anomalyStatusFilter,
  anomalySeverityFilter,
  anomalyKindFilter,
  botById,
  onChangeStatusFilter,
  onChangeSeverityFilter,
  onChangeKindFilter,
  onScanAnomalies,
  onAnomalyStatusChange,
  onDistillAnomalyTrajectory,
  onOpenSession,
  onOpenSessionWithTrace,
}: ObservatoryAnomaliesTabProps) {
  return (
    <section
      data-testid="observatory-anomalies-section"
      className="v2-obs-card"
      style={{ gap: 14 }}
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
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <AlertTriangle size={16} color="var(--status-warn)" />
          <h2 className="v2-obs-card-title">{title}</h2>
          <span className="ui-badge mono">
            待处理 {anomalySummary?.open ?? 0}
          </span>
          {(anomalySummary?.openBySeverity?.critical ?? 0) > 0 && (
            <span className="ui-badge ui-badge-danger mono">
              严重 {anomalySummary?.openBySeverity?.critical ?? 0}
            </span>
          )}
          {(anomalySummary?.openBySeverity?.warning ?? 0) > 0 && (
            <span className="ui-badge ui-badge-warn mono">
              告警 {anomalySummary?.openBySeverity?.warning ?? 0}
            </span>
          )}
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-sm"
          data-testid="observatory-anomalies-scan-btn"
          disabled={scanningAnomalies}
          onClick={onScanAnomalies}
        >
          <Search size={13} />
          <span>{scanningAnomalies ? "扫描中..." : scanLabel}</span>
        </button>
      </div>

      {/* Filters Row: Status + Severity + Kind */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div className="nous-scroll-tabs-wrap" style={{ maxWidth: "100%" }}>
          <div className="nous-scroll-tabs">
            <div className="nous-segmented" role="tablist" aria-label="异常状态筛选">
              {(
                [
                  { id: "open", label: `待处理 (${anomalySummary?.byStatus?.open ?? 0})` },
                  {
                    id: "acknowledged",
                    label: `已确认 (${anomalySummary?.byStatus?.acknowledged ?? 0})`,
                  },
                  { id: "resolved", label: `已解决 (${anomalySummary?.byStatus?.resolved ?? 0})` },
                  { id: "dismissed", label: `已忽略 (${anomalySummary?.byStatus?.dismissed ?? 0})` },
                  { id: "all", label: `全部 (${anomalySummary?.total ?? 0})` },
                ] as const
              ).map((st) => (
                <button
                  key={st.id}
                  type="button"
                  role="tab"
                  aria-selected={anomalyStatusFilter === st.id}
                  className="nous-segmented-item"
                  data-active={anomalyStatusFilter === st.id}
                  onClick={() => onChangeStatusFilter(st.id)}
                >
                  {st.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <select
            aria-label="严重级别筛选"
            className="ui-select ui-select-sm"
            style={{ height: 30, minHeight: 30, width: "auto" }}
            value={anomalySeverityFilter}
            onChange={(e) =>
              onChangeSeverityFilter(e.target.value as AgentAnomalySeverity | "all")
            }
          >
            <option value="all">全部级别</option>
            <option value="critical">严重 (critical)</option>
            <option value="warning">告警 (warning)</option>
            <option value="info">提示 (info)</option>
          </select>

          <select
            aria-label="异常类型筛选"
            className="ui-select ui-select-sm"
            style={{ height: 30, minHeight: 30, width: "auto" }}
            value={anomalyKindFilter}
            onChange={(e) =>
              onChangeKindFilter(e.target.value as AgentAnomalyKind | "all")
            }
          >
            <option value="all">全部 9 类反模式</option>
            {(Object.keys(AGENT_ANOMALY_KIND_META) as AgentAnomalyKind[]).map((k) => (
              <option key={k} value={k}>
                {AGENT_ANOMALY_KIND_META[k].label} ({k})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Anomaly List */}
      {loadingAnomalies && anomalies.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--text-muted)", padding: "16px 0" }}>
          正在加载 AgentOps 异常诊断记录...
        </div>
      ) : anomalies.length === 0 ? (
        <div
          style={{
            padding: "24px 16px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
            textAlign: "center",
            fontSize: 13,
            color: "var(--text-muted)",
          }}
        >
          当前筛选条件下暂无异常记录。可点击右上角「{scanLabel}」基于 Hub SQLite 运行态遥测实时检测 9 类通用反模式。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {anomalies.map((item) => {
            const kindMeta = AGENT_ANOMALY_KIND_META[item.kind];
            const sevMeta = getAnomalySeverityMeta(item.severity);
            const stMeta = getAnomalyStatusMeta(item.status);
            const botLabel =
              item.botName || botById.get(item.botId)?.name || item.botId;
            const evidenceEntries = Object.entries(item.evidence ?? {}).slice(0, 6);
            const isBusy = busyAnomalyId === item.id;
            const isDistilling = distillingAnomalyId === item.id;

            return (
              <div
                key={item.id}
                data-testid="observatory-anomaly-card"
                style={{
                  border: `1px solid ${
                    item.severity === "critical" && item.status === "open"
                      ? "var(--status-danger)"
                      : "var(--border-hairline)"
                  }`,
                  borderRadius: "var(--radius-md)",
                  padding: 13,
                  background: "var(--bg-canvas)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 9,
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
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <span className={`ui-badge ${sevMeta.badgeClass}`}>
                      {sevMeta.label}
                    </span>
                    <span className="ui-badge mono" title={kindMeta?.description}>
                      {kindMeta?.label ?? item.kind} · {item.kind}
                    </span>
                    <span className={`ui-badge ${stMeta.badgeClass}`}>
                      {stMeta.label}
                    </span>
                    <span className="ui-badge mono" title="累计命中次数">
                      ×{item.occurrenceCount}
                    </span>
                    <span className="ui-badge">
                      <Bot size={10} /> {botLabel}
                    </span>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      最近 {formatRelativeTime(item.lastSeenAt)}
                    </span>
                  </div>

                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => {
                      if (onOpenSessionWithTrace) {
                        onOpenSessionWithTrace(item.sessionId);
                      } else {
                        onOpenSession?.(item.sessionId);
                      }
                    }}
                  >
                    <span>
                      {item.sessionTitle
                        ? sanitizeSessionTitle(item.sessionTitle)
                        : item.sessionId}
                    </span>
                    <ArrowUpRight size={12} />
                  </button>
                </div>

                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>{item.title}</div>
                  <div
                    style={{
                      fontSize: 12.5,
                      color: "var(--text-secondary)",
                      marginTop: 2,
                      lineHeight: 1.5,
                    }}
                  >
                    {item.summary}
                  </div>
                </div>

                {evidenceEntries.length > 0 && (
                  <div
                    data-testid="observatory-anomaly-evidence"
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 6,
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      fontSize: 11.5,
                    }}
                  >
                    {evidenceEntries.map(([k, v]) => (
                      <span key={k} className="ui-badge mono">
                        {k}: {formatEvidenceValue(v)}
                      </span>
                    ))}
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {item.status === "open" && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      disabled={isBusy}
                      onClick={() => onAnomalyStatusChange(item.id, "acknowledged")}
                    >
                      确认
                    </button>
                  )}
                  {(item.status === "open" || item.status === "acknowledged") && (
                    <>
                      <button
                        type="button"
                        className="ui-btn ui-btn-subtle ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => onAnomalyStatusChange(item.id, "resolved")}
                      >
                        <Check size={11} /> 解决
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => onAnomalyStatusChange(item.id, "dismissed")}
                      >
                        <X size={11} /> 忽略
                      </button>
                    </>
                  )}
                  {(item.status === "resolved" || item.status === "dismissed") && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={isBusy}
                      onClick={() => onAnomalyStatusChange(item.id, "open")}
                    >
                      重新打开
                    </button>
                  )}

                  <button
                    type="button"
                    className="ui-btn ui-btn-selected ui-btn-xs"
                    data-testid="observatory-anomaly-distill-btn"
                    disabled={isDistilling}
                    onClick={() => onDistillAnomalyTrajectory(item)}
                    title="从关联会话的报错-修复轨迹自动提炼 Skill 草案（需你审批后生效）"
                  >
                    <Wand2 size={11} />
                    <span>
                      {isDistilling ? "提炼中..." : distillLabel}
                    </span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
