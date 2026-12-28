import { useCallback, useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  AlertTriangle,
  Clock,
  Gauge,
  Loader2,
  RefreshCw,
  Server,
  Settings,
  ShieldCheck,
} from "lucide-react";
import {
  fetchFleetCliVersions,
  fetchProviderQuota,
  HubApiError,
  refreshProviderQuota,
  type ProviderQuotaReading,
  type ProviderQuotaResponse,
  type QuotaDataSource,
} from "../lib/api.js";

export function formatQuotaSourcePill(source: QuotaDataSource): {
  label: string;
  badgeClass: string;
} {
  switch (source) {
    case "official_cli":
      return { label: "Official CLI", badgeClass: "ui-badge-ok" };
    case "official_rpc":
      return { label: "Official RPC", badgeClass: "ui-badge-ok" };
    case "passive_session":
      return { label: "Passive Session", badgeClass: "" };
    case "manual_oauth":
      return { label: "Manual OAuth", badgeClass: "ui-badge-warn" };
    case "official_api":
      return { label: "Official API", badgeClass: "ui-badge-ok" };
  }
}

export function formatResetCountdown(
  resetsAtMs: number | null | undefined,
  resetsAtIso: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  let targetMs = typeof resetsAtMs === "number" && Number.isFinite(resetsAtMs) ? resetsAtMs : null;
  if (targetMs === null && resetsAtIso) {
    const parsed = Date.parse(resetsAtIso);
    if (Number.isFinite(parsed)) {
      targetMs = parsed;
    }
  }
  if (targetMs === null) return null;
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return "即将重置";
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h 后重置`;
  if (hours > 0) return `${hours}h ${mins}m 后重置`;
  return `${Math.max(1, mins)}m 后重置`;
}

export function resolveQuotaBarLevel(remainingPercent: number | null | undefined): "normal" | "warn" | "danger" {
  if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent)) return "normal";
  if (remainingPercent <= 10) return "danger";
  if (remainingPercent <= 25) return "warn";
  return "normal";
}

export function summarizeQuotaTriggerStatus(
  quota: ProviderQuotaResponse | null,
  outdatedCliCount: number,
): {
  level: "normal" | "warn" | "danger";
  badgeText: string | null;
  tooltip: string;
} {
  const readings = quota?.readings ?? [];
  const hasExhausted = readings.some(
    (r) =>
      r.status === "rate_limited" ||
      r.windows.some((w) => w.exhausted) ||
      r.buckets.some((b) => b.exhausted),
  );
  const hasLow = readings.some(
    (r) =>
      r.windows.some((w) => typeof w.remainingPercent === "number" && w.remainingPercent <= 20) ||
      r.buckets.some((b) => typeof b.remainingPercent === "number" && b.remainingPercent <= 20),
  );

  if (hasExhausted) {
    return {
      level: "danger",
      badgeText: "限流",
      tooltip: "部分 Provider 配额已触达限流，点击查看详情",
    };
  }
  if (outdatedCliCount > 0) {
    return {
      level: "warn",
      badgeText: String(outdatedCliCount),
      tooltip: `检测到 ${outdatedCliCount} 项 Agent CLI 可更新 · 点击查看配额与版本摘要`,
    };
  }
  if (hasLow) {
    return {
      level: "warn",
      badgeText: "低配额",
      tooltip: "部分 Provider 剩余配额偏低，点击查看详情",
    };
  }
  return {
    level: "normal",
    badgeText: null,
    tooltip: "Provider 套餐配额与 CLI 状态",
  };
}

export interface ProviderQuotaPopoverProps {
  hubUrl: string;
  compact?: boolean;
  onNavigateNodes?: () => void;
  onNavigateSettings?: () => void;
}

export function ProviderQuotaPopover({
  hubUrl,
  compact = false,
  onNavigateNodes,
  onNavigateSettings,
}: ProviderQuotaPopoverProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingClaudeNodeId, setCheckingClaudeNodeId] = useState<string | null>(null);
  const [quota, setQuota] = useState<ProviderQuotaResponse | null>(null);
  const [outdatedCliCount, setOutdatedCliCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    if (!hubUrl) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [quotaRes, cliRes] = await Promise.all([
        fetchProviderQuota(hubUrl),
        fetchFleetCliVersions(hubUrl).catch(() => null),
      ]);
      setQuota(quotaRes);
      if (cliRes) {
        setOutdatedCliCount(cliRes.totalOutdated);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载配额失败");
    } finally {
      setLoading(false);
    }
  }, [hubUrl]);

  useEffect(() => {
    if (open) {
      void loadSnapshot();
    }
  }, [open, loadSnapshot]);

  async function handleRefreshSafe() {
    setRefreshing(true);
    try {
      const res = await refreshProviderQuota(hubUrl, { force: true });
      setQuota(res);
      toast.success("已刷新安全原生 CLI 配额快照");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新配额失败");
    } finally {
      setRefreshing(false);
    }
  }

  async function handleManualClaudeCheck(nodeId: string) {
    setCheckingClaudeNodeId(nodeId);
    try {
      const res = await refreshProviderQuota(hubUrl, {
        nodeId,
        provider: "claude",
        force: true,
      });
      setQuota((prev) => {
        if (!prev) return res;
        const nextReadings = [...prev.readings];
        for (const incoming of res.readings) {
          const idx = nextReadings.findIndex(
            (r) => r.nodeId === incoming.nodeId && r.provider === incoming.provider,
          );
          if (idx >= 0) nextReadings[idx] = incoming;
          else nextReadings.push(incoming);
        }
        return { ...prev, generatedAt: res.generatedAt, policy: res.policy, readings: nextReadings };
      });
      toast.success("已完成 Claude 手动配额查询");
    } catch (err) {
      if (err instanceof HubApiError && err.status === 403) {
        toast.warning("请先在「系统设置 → 高级」中开启 Claude 手动 OAuth 配额查询。");
      } else {
        toast.error(err instanceof Error ? err.message : "Claude 配额查询失败");
      }
    } finally {
      setCheckingClaudeNodeId(null);
    }
  }

  const triggerSummary = summarizeQuotaTriggerStatus(quota, outdatedCliCount);
  const readings = quota?.readings ?? [];
  const claudeManualEnabled = Boolean(quota?.policy.claudeOAuthManualCheckEnabled);

  const renderReadingCard = (reading: ProviderQuotaReading) => {
    const sourceMeta = formatQuotaSourcePill(reading.source);
    const hasBars = reading.windows.length > 0 || reading.buckets.length > 0;
    const cooldownText =
      reading.cooldownUntilMs && reading.cooldownUntilMs > Date.now()
        ? formatResetCountdown(reading.cooldownUntilMs, null)
        : null;

    return (
      <div
        key={`${reading.nodeId}-${reading.provider}`}
        data-testid={`quota-reading-${reading.nodeId}-${reading.provider}`}
        style={{
          padding: "8px 10px",
          borderRadius: "var(--radius-sm)",
          background: "var(--bg-subtle)",
          border: "1px solid var(--border-hairline)",
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <strong style={{ fontSize: 12.5 }}>{reading.displayName}</strong>
            {reading.planType && (
              <span className="ui-badge mono" style={{ fontSize: 9.5 }}>
                {reading.planType}
              </span>
            )}
            <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
              {reading.nodeName || reading.nodeId}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span className={`ui-badge ${sourceMeta.badgeClass}`} style={{ fontSize: 9.5 }}>
              {sourceMeta.label}
            </span>
            {reading.stale && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ fontSize: 9.5 }}
                title={reading.lastError || reading.staleReason || "显示上次有效缓存快照"}
              >
                缓存
              </span>
            )}
          </div>
        </div>

        {reading.status === "passive_waiting" ? (
          <div
            data-testid={`quota-passive-waiting-${reading.nodeId}-${reading.provider}`}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              fontSize: 11.5,
              color: "var(--text-muted)",
            }}
          >
            <span>运行 Claude 会话时自动更新（默认零额外请求）</span>
            {reading.provider === "claude" && claudeManualEnabled && (
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                data-testid={`quota-claude-manual-btn-${reading.nodeId}`}
                disabled={checkingClaudeNodeId === reading.nodeId}
                onClick={() => void handleManualClaudeCheck(reading.nodeId)}
              >
                {checkingClaudeNodeId === reading.nodeId ? (
                  <Loader2 size={10} className="nous-spin" />
                ) : (
                  <RefreshCw size={10} />
                )}
                <span>手动检查</span>
              </button>
            )}
          </div>
        ) : reading.status === "unsupported_by_node" ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            节点 Agent 版本较旧，暂不支持配额查询。
          </div>
        ) : reading.status === "offline" ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>节点离线</div>
        ) : !hasBars ? (
          <div
            style={{ fontSize: 11.5, color: "var(--text-muted)" }}
            title={reading.lastError ?? undefined}
          >
            {reading.reason === "cli_not_found"
              ? "未检测到本地 CLI"
              : reading.reason === "api_key_billing"
                ? "当前使用 API Key 按量计费（无订阅窗口）"
                : reading.reason === "not_signed_in"
                  ? "本地 CLI 未登录订阅账号"
                  : reading.reason === "circuit_open_auth"
                    ? "认证失败已熔断，请在节点重新登录后重试"
                    : reading.lastError || "暂无配额数据"}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {reading.windows.map((win) => {
              const rem = typeof win.remainingPercent === "number" ? win.remainingPercent : null;
              const resetText = formatResetCountdown(win.resetsAtMs, win.resetsAt);
              const level = resolveQuotaBarLevel(rem);
              return (
                <div key={win.id} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 11,
                      gap: 6,
                    }}
                  >
                    <span style={{ color: "var(--text-secondary)" }}>{win.label}</span>
                    <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {rem !== null ? <strong>剩余 {rem}%</strong> : null}
                      {resetText && (
                        <span style={{ color: "var(--text-muted)", fontSize: 10.5 }}>
                          <Clock size={9} style={{ display: "inline", verticalAlign: "-1px" }} /> {resetText}
                        </span>
                      )}
                    </span>
                  </div>
                  {rem !== null && (
                    <div className="v2-progress-track">
                      <div
                        className="v2-progress-fill"
                        data-level={level}
                        style={{
                          width: `${Math.max(0, Math.min(100, rem))}%`,
                          ...(level === "normal" ? { background: "var(--accent-teal)" } : {}),
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {reading.buckets.map((bucket) => {
              const rem = typeof bucket.remainingPercent === "number" ? bucket.remainingPercent : null;
              const resetText = formatResetCountdown(bucket.resetsAtMs, bucket.resetsAt);
              const level = resolveQuotaBarLevel(rem);
              return (
                <div key={bucket.id} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 11,
                      gap: 6,
                    }}
                  >
                    <span style={{ color: "var(--text-secondary)" }}>
                      {bucket.name}
                      {bucket.window ? ` (${bucket.window})` : ""}
                    </span>
                    <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {rem !== null ? <strong>剩余 {rem}%</strong> : null}
                      {resetText && (
                        <span style={{ color: "var(--text-muted)", fontSize: 10.5 }}>{resetText}</span>
                      )}
                    </span>
                  </div>
                  {rem !== null && (
                    <div className="v2-progress-track">
                      <div
                        className="v2-progress-fill"
                        data-level={level}
                        style={{
                          width: `${Math.max(0, Math.min(100, rem))}%`,
                          ...(level === "normal" ? { background: "var(--accent-primary)" } : {}),
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {reading.extraUsage?.available && (
              <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                额外额度：
                {reading.extraUsage.unlimited
                  ? "无上限"
                  : reading.extraUsage.balance !== null && reading.extraUsage.balance !== undefined
                    ? `${reading.extraUsage.balance} ${reading.extraUsage.currency ?? ""}`
                    : "已启用"}
              </div>
            )}

            {reading.provider === "claude" && claudeManualEnabled && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  data-testid={`quota-claude-manual-btn-${reading.nodeId}`}
                  disabled={checkingClaudeNodeId === reading.nodeId}
                  onClick={() => void handleManualClaudeCheck(reading.nodeId)}
                >
                  {checkingClaudeNodeId === reading.nodeId ? (
                    <Loader2 size={10} className="nous-spin" />
                  ) : (
                    <RefreshCw size={10} />
                  )}
                  <span>手动检查 Claude</span>
                </button>
              </div>
            )}
          </div>
        )}

        {(reading.lastError || cooldownText) && (
          <div
            style={{
              fontSize: 10.5,
              color: "var(--status-warn)",
              display: "flex",
              alignItems: "center",
              gap: 4,
            }}
            title={reading.lastError ?? undefined}
          >
            <AlertTriangle size={11} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {cooldownText ? `退避冷却中（${cooldownText}）` : reading.lastError}
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        {compact ? (
          <button
            type="button"
            className="nous-icon-btn"
            data-testid="quota-popover-trigger"
            style={{ width: 30, height: 30, position: "relative" }}
            title={triggerSummary.tooltip}
            aria-label="Provider 配额与 CLI 状态"
          >
            <Gauge size={14} />
            {triggerSummary.level !== "normal" && (
              <span
                style={{
                  position: "absolute",
                  top: 4,
                  right: 4,
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background:
                    triggerSummary.level === "danger"
                      ? "var(--status-danger)"
                      : "var(--status-warn)",
                }}
              />
            )}
          </button>
        ) : (
          <button
            type="button"
            className="nous-icon-btn"
            data-testid="quota-popover-trigger"
            style={{ position: "relative" }}
            title={triggerSummary.tooltip}
            aria-label="Provider 配额与 CLI 状态"
          >
            <Gauge size={14} />
            {triggerSummary.level !== "normal" && (
              <span
                style={{
                  position: "absolute",
                  top: 3,
                  right: 3,
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background:
                    triggerSummary.level === "danger"
                      ? "var(--status-danger)"
                      : "var(--status-warn)",
                }}
              />
            )}
          </button>
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-testid="quota-popover-content"
          className="radix-menu nous-popover"
          side="top"
          sideOffset={8}
          align="start"
          style={{
            width: 348,
            maxWidth: "calc(100vw - 24px)",
            maxHeight: "70vh",
            overflowY: "auto",
            padding: 10,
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
              borderBottom: "1px solid var(--border-hairline)",
              paddingBottom: 6,
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={14} color="var(--accent-primary)" />
              <strong style={{ fontSize: 13 }}>Provider 套餐配额</strong>
            </div>
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              data-testid="quota-popover-refresh-btn"
              disabled={refreshing || loading}
              onClick={() => void handleRefreshSafe()}
            >
              <RefreshCw size={11} className={refreshing || loading ? "nous-spin" : undefined} />
              <span>刷新</span>
            </button>
          </div>

          {outdatedCliCount > 0 && (
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              style={{
                justifyContent: "space-between",
                background: "var(--accent-soft)",
                borderColor: "var(--status-warn)",
              }}
              onClick={() => {
                setOpen(false);
                onNavigateNodes?.();
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Server size={11} />
                <span>{outdatedCliCount} 项 Agent CLI 有新版本</span>
              </span>
              <span>前往节点页 →</span>
            </button>
          )}

          {loadError ? (
            <div style={{ fontSize: 12, color: "var(--status-danger)" }}>{loadError}</div>
          ) : loading && !quota ? (
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted)", padding: "8px 0" }}>
              <Loader2 size={13} className="nous-spin" />
              <span>正在读取账号安全配额快照...</span>
            </div>
          ) : readings.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 0" }}>
              暂无节点配额数据，连接在线节点后自动显示。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {readings.map(renderReadingCard)}
            </div>
          )}

          <div
            style={{
              borderTop: "1px solid var(--border-hairline)",
              paddingTop: 6,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            <span>仅使用官方 CLI / RPC / 被动会话读数</span>
            {onNavigateSettings && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => {
                  setOpen(false);
                  onNavigateSettings();
                }}
              >
                <Settings size={11} />
                <span>配额策略</span>
              </button>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
