import { useMemo } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Gauge,
  Loader2,
  RefreshCw,
  RotateCcw,
  Server,
  Settings,
  Users,
} from "lucide-react";
import type {
  CliVersionEntry,
  FleetCliVersionsResponse,
  NodeCliVersionsReport,
  ProviderQuotaReading,
  ProviderQuotaResponse,
  QuotaBucket,
} from "../lib/api.js";
import {
  collectOutdatedCliItems,
  extractQuotaNodes,
  formatQuotaBucketLabel,
  formatQuotaExtraUsage,
  formatQuotaMonetaryRange,
  formatQuotaSourcePill,
  formatResetCountdown,
  groupQuotaBuckets,
  isHubScopedQuotaReading,
  normalizeQuotaWindowLabel,
  resolveQuotaBarLevel,
  resolveSelectedQuotaNodeId,
  type QuotaPopoverTab,
} from "../lib/provider-quota-helpers.js";
import {
  formatInstallSourceBadge,
  isCopyableCliUpdateCommand,
} from "./NodeCliVersionsSection.js";

export interface ProviderQuotaPopoverPanelProps {
  activeTab: QuotaPopoverTab;
  onChangeTab: (tab: QuotaPopoverTab) => void;
  quota: ProviderQuotaResponse | null;
  fleetCli: FleetCliVersionsResponse | null;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  loading: boolean;
  cliLoading?: boolean;
  refreshing: boolean;
  backgroundRefreshing?: boolean;
  loadError: string | null;
  checkingClaudeNodeId: string | null;
  updatingKeys: ReadonlySet<string>;
  updatingAll: boolean;
  busyPrompts: Readonly<Record<string, string>>;
  updateErrors: Readonly<Record<string, string>>;
  copiedKey: string | null;
  upToDateExpanded: boolean;
  onToggleUpToDate: () => void;
  onRefresh: () => void;
  onManualClaudeCheck: (nodeId: string) => void;
  onUpdateCli: (nodeId: string, entry: CliVersionEntry, forceIfBusy?: boolean) => void;
  onDismissBusyPrompt: (key: string) => void;
  onUpdateAllClis: () => void;
  onCopyCommand: (key: string, command: string) => void;
  onNavigateNodes?: () => void;
  onNavigateSettings?: () => void;
}

export function ProviderQuotaPopoverPanel({
  activeTab,
  onChangeTab,
  quota,
  fleetCli,
  selectedNodeId,
  onSelectNode,
  loading,
  cliLoading,
  refreshing,
  backgroundRefreshing,
  loadError,
  checkingClaudeNodeId,
  updatingKeys,
  updatingAll,
  busyPrompts,
  updateErrors,
  copiedKey,
  upToDateExpanded,
  onToggleUpToDate,
  onRefresh,
  onManualClaudeCheck,
  onUpdateCli,
  onDismissBusyPrompt,
  onUpdateAllClis,
  onCopyCommand,
  onNavigateNodes,
  onNavigateSettings,
}: ProviderQuotaPopoverPanelProps) {
  const nodes = useMemo(() => extractQuotaNodes(quota), [quota]);
  const nodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      map.set(node.nodeId, node.nodeName);
    }
    return map;
  }, [nodes]);
  const effectiveCliLoading = cliLoading ?? loading;
  const isSwrBackgroundRefreshing = Boolean(backgroundRefreshing ?? quota?.refreshing);
  const effectiveNodeId = useMemo(
    () => resolveSelectedQuotaNodeId(nodes, selectedNodeId),
    [nodes, selectedNodeId],
  );
  const hubReadings = useMemo(
    () => (quota?.readings ?? []).filter((r) => isHubScopedQuotaReading(r)),
    [quota],
  );
  const selectedNodeReadings = useMemo(() => {
    const nodeScoped = (quota?.readings ?? []).filter((r) => !isHubScopedQuotaReading(r));
    if (!effectiveNodeId) return nodeScoped;
    return nodeScoped.filter((r) => r.nodeId === effectiveNodeId);
  }, [quota, effectiveNodeId]);

  const outdatedItems = useMemo(() => collectOutdatedCliItems(fleetCli), [fleetCli]);
  const runnableOutdatedItems = useMemo(
    () => outdatedItems.filter((item) => item.entry.updatePlan?.runnable === true && item.entry.writable),
    [outdatedItems],
  );
  const outdatedCliCount = fleetCli ? fleetCli.totalOutdated : outdatedItems.length;
  const claudeManualEnabled = Boolean(quota?.policy.claudeOAuthManualCheckEnabled);

  const upToDateByNode = useMemo(() => {
    const groups: Array<{
      nodeId: string;
      nodeName: string;
      status: NodeCliVersionsReport["status"];
      error?: string | null;
      entries: CliVersionEntry[];
    }> = [];
    for (const node of fleetCli?.nodes ?? []) {
      const nodeId = node.nodeId ?? "";
      if (!nodeId) continue;
      const entries = (node.entries ?? []).filter((e) => e.installed && e.status !== "outdated");
      if (entries.length > 0 || node.status !== "ok") {
        groups.push({
          nodeId,
          nodeName: node.nodeName?.trim() || nodeId,
          status: node.status,
          error: node.error,
          entries,
        });
      }
    }
    return groups;
  }, [fleetCli]);

  const totalUpToDateCount = useMemo(
    () => upToDateByNode.reduce((acc, g) => acc + g.entries.length, 0),
    [upToDateByNode],
  );

  const renderMetricRow = (
    key: string,
    label: string,
    remainingPercent: number | null | undefined,
    resetsAtMs: number | null | undefined,
    resetsAtIso: string | null | undefined,
    barColor: string,
    monetary?: {
      remainingAmount?: number | null;
      limitAmount?: number | null;
      unit?: string | null;
    },
  ) => {
    const rem = typeof remainingPercent === "number" ? remainingPercent : null;
    const monetaryText = monetary
      ? formatQuotaMonetaryRange(monetary.remainingAmount, monetary.limitAmount, monetary.unit)
      : null;
    const resetText = formatResetCountdown(resetsAtMs, resetsAtIso);
    const level = resolveQuotaBarLevel(rem);
    return (
      <div key={key} data-testid="quota-metric-row" style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            fontSize: 11.5,
            lineHeight: 1.35,
          }}
        >
          <span
            data-testid="quota-metric-label"
            title={label}
            style={{
              color: "var(--text-secondary)",
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {label}
          </span>
          <span
            data-testid="quota-metric-values"
            className="mono"
            title={monetaryText && rem !== null ? `${monetaryText} (${rem}%)` : undefined}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              whiteSpace: "nowrap",
              flexShrink: 0,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {monetaryText ? (
              <strong style={{ whiteSpace: "nowrap", color: "var(--text-primary)" }}>
                {monetaryText}
              </strong>
            ) : (
              rem !== null && (
                <strong style={{ whiteSpace: "nowrap", color: "var(--text-primary)" }}>
                  剩余 {rem}%
                </strong>
              )
            )}
            {resetText && (
              <span style={{ color: "var(--text-muted)", fontSize: 10.5, whiteSpace: "nowrap" }}>
                · {resetText}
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
                ...(level === "normal" ? { background: barColor } : {}),
              }}
            />
          </div>
        )}
      </div>
    );
  };

  const renderReadingCard = (reading: ProviderQuotaReading) => {
    const sourceMeta = formatQuotaSourcePill(reading.source);
    const hasBuckets = reading.buckets.length > 0;
    const hasWindows = reading.windows.length > 0;
    const hasExtra = Boolean(reading.extraUsage?.available);
    const hasBars = hasBuckets || hasWindows || hasExtra;
    const bucketGroups = hasBuckets ? groupQuotaBuckets(reading.buckets) : [];
    const otherSharedNodeIds = (reading.sharedNodeIds ?? []).filter(
      (id) => id !== reading.nodeId,
    );
    const sharedNodeNames = otherSharedNodeIds.map((id) => nodeNameById.get(id) ?? id);
    const cooldownText =
      reading.cooldownUntilMs && reading.cooldownUntilMs > Date.now()
        ? formatResetCountdown(reading.cooldownUntilMs, null)
        : null;

    const isCompactEmpty =
      !hasBars &&
      !cooldownText &&
      (reading.status === "passive_waiting" ||
        reading.status === "unavailable" ||
        reading.status === "offline" ||
        reading.status === "unsupported_by_node");

    const unavailableText =
      reading.reason === "cli_not_found"
        ? "未检测到本地 CLI"
        : reading.reason === "command_not_found"
          ? "未找到配置的自定义命令"
          : reading.reason === "api_key_billing"
            ? "API Key 按量计费（无订阅窗口）"
            : reading.reason === "not_signed_in"
              ? "本地 CLI 未登录订阅账号"
              : reading.reason === "token_file_error"
                ? "无法读取认证 Token 文件"
                : reading.reason === "http_auth_error"
                  ? "自定义接口认证失败（HTTP 401/403）"
                  : reading.reason === "timeout"
                    ? "自定义配额探测超时"
                    : reading.reason === "invalid_response_format"
                      ? "自定义接口返回的 JSON 不符合 nous_v1 格式"
                      : reading.reason === "mapped_fields_empty"
                        ? "未从响应中提取到映射字段"
                        : reading.reason === "not_yet_probed"
                          ? "等待首次探测"
                          : reading.reason === "circuit_open_auth"
                            ? "认证失败已熔断，请重新登录"
                            : reading.lastError || "暂无配额数据";

    return (
      <div
        key={`${reading.nodeId}-${reading.provider}`}
        data-testid={`quota-reading-${reading.nodeId}-${reading.provider}`}
        style={{
          padding: isCompactEmpty ? "7px 10px" : "9px 10px",
          borderRadius: "var(--radius-sm)",
          background: "var(--bg-subtle)",
          border: "1px solid var(--border-hairline)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          gap: isCompactEmpty ? 4 : 7,
        }}
      >
        {/* Clean single-line card header (no redundant node name) */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "nowrap",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <strong
              style={{
                fontSize: 12.5,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {reading.displayName}
            </strong>
            {reading.planType && (
              <span
                className="ui-badge mono"
                style={{ fontSize: 9.5, flexShrink: 0, whiteSpace: "nowrap" }}
              >
                {reading.planType}
              </span>
            )}
          </div>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            <span
              className={`ui-badge ${sourceMeta.badgeClass}`}
              style={{ fontSize: 9.5, whiteSpace: "nowrap" }}
            >
              {sourceMeta.label}
            </span>
            {reading.stale && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ fontSize: 9.5, whiteSpace: "nowrap" }}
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
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            <span
              title="运行 Claude 会话时自动更新（默认零额外请求）"
              style={{
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              运行会话时自动更新（零额外请求）
            </span>
            {reading.provider === "claude" && claudeManualEnabled && (
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
                data-testid={`quota-claude-manual-btn-${reading.nodeId}`}
                disabled={checkingClaudeNodeId === reading.nodeId}
                onClick={() => onManualClaudeCheck(reading.nodeId)}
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
          <div style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            节点 Agent 版本较旧，暂不支持配额查询
          </div>
        ) : reading.status === "offline" ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>节点离线</div>
        ) : !hasBars ? (
          <div
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
            title={reading.lastError ?? unavailableText}
          >
            {unavailableText}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            {/* Deduplicate: when buckets exist (e.g. Antigravity), render grouped buckets ONLY */}
            {hasBuckets
              ? bucketGroups.map((group, gIdx) => (
                  <div
                    key={group.groupName ?? `group-${gIdx}`}
                    data-testid={`quota-bucket-group-${reading.provider}-${gIdx}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      ...(gIdx > 0
                        ? {
                            paddingTop: 6,
                            borderTop: "1px dashed var(--border-hairline)",
                          }
                        : {}),
                    }}
                  >
                    {group.groupName && (
                      <div
                        data-testid={`quota-bucket-group-title-${reading.provider}-${gIdx}`}
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          color: "var(--text-primary)",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        title={group.groupName}
                      >
                        {group.groupName}
                      </div>
                    )}
                    {group.buckets.map((bucket) =>
                      renderMetricRow(
                        bucket.id,
                        formatQuotaBucketLabel(bucket),
                        bucket.remainingPercent,
                        bucket.resetsAtMs,
                        bucket.resetsAt,
                        "var(--accent-primary)",
                      ),
                    )}
                  </div>
                ))
              : reading.windows.map((win) =>
                  renderMetricRow(
                    win.id,
                    normalizeQuotaWindowLabel(win.label),
                    win.remainingPercent,
                    win.resetsAtMs,
                    win.resetsAt,
                    "var(--accent-teal)",
                    {
                      remainingAmount: win.remainingAmount,
                      limitAmount: win.limitAmount,
                      unit: win.unit,
                    },
                  ),
                )}

            {reading.extraUsage?.available && (
              <div
                data-testid={`quota-extra-usage-${reading.nodeId}-${reading.provider}`}
                className="mono"
                style={{ fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}
              >
                额外额度：{formatQuotaExtraUsage(reading.extraUsage)}
              </div>
            )}

            {reading.provider === "claude" && claudeManualEnabled && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  data-testid={`quota-claude-manual-btn-${reading.nodeId}`}
                  disabled={checkingClaudeNodeId === reading.nodeId}
                  onClick={() => onManualClaudeCheck(reading.nodeId)}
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

        {(reading.lastError && hasBars) || cooldownText ? (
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
        ) : null}

        {otherSharedNodeIds.length > 0 && (
          <div
            data-testid={`quota-shared-account-${reading.nodeId}-${reading.provider}`}
            title={`共享节点：${sharedNodeNames.join("、")}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 10.5,
              color: "var(--text-muted)",
              lineHeight: 1.3,
              minWidth: 0,
            }}
          >
            <Users size={10} style={{ flexShrink: 0, opacity: 0.85 }} />
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              与 {otherSharedNodeIds.length} 个节点共享账号
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: 0,
        maxHeight: "min(76vh, 600px)",
      }}
    >
      {/* Top Mode Switcher Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "9px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          flexShrink: 0,
        }}
      >
        <div
          className="nous-segmented"
          data-testid="quota-popover-mode-tabs"
          role="tablist"
          aria-label="配额与 CLI 模式切换"
          style={{ padding: 2, borderRadius: 8 }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "quota"}
            data-active={activeTab === "quota"}
            data-testid="quota-popover-tab-quota"
            className="nous-segmented-item"
            style={{ height: 26, padding: "0 10px", fontSize: 12 }}
            onClick={() => onChangeTab("quota")}
          >
            套餐配额
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "cli"}
            data-active={activeTab === "cli"}
            data-testid="quota-popover-tab-cli"
            className="nous-segmented-item"
            style={{ height: 26, padding: "0 10px", fontSize: 12 }}
            onClick={() => onChangeTab("cli")}
          >
            <span>CLI 更新</span>
            {outdatedCliCount > 0 && (
              <span
                data-testid="quota-popover-cli-badge"
                className="ui-badge ui-badge-warn mono"
                style={{
                  fontSize: 10,
                  padding: "0 5px",
                  lineHeight: "15px",
                  minWidth: 16,
                  justifyContent: "center",
                }}
              >
                {outdatedCliCount}
              </span>
            )}
          </button>
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {activeTab === "quota" && isSwrBackgroundRefreshing && !refreshing && Boolean(quota) && (
            <span
              data-testid="quota-swr-refreshing-indicator"
              title="后台正在刷新最新配额..."
              aria-label="后台正在刷新最新配额"
              style={{
                display: "inline-flex",
                alignItems: "center",
                color: "var(--text-muted)",
                flexShrink: 0,
              }}
            >
              <Loader2 size={11} className="nous-spin" />
            </span>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            style={{ flexShrink: 0, whiteSpace: "nowrap" }}
            data-testid="quota-popover-refresh-btn"
            disabled={refreshing || (activeTab === "quota" ? loading && !quota : effectiveCliLoading && !fleetCli)}
            onClick={onRefresh}
          >
            <RefreshCw
              size={11}
              className={
                refreshing || (activeTab === "quota" ? loading && !quota : effectiveCliLoading && !fleetCli)
                  ? "nous-spin"
                  : undefined
              }
            />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div
        data-testid="quota-popover-scroll-body"
        style={{
          padding: "10px 12px",
          overflowY: "auto",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        {activeTab === "quota" ? (
          <>
            {outdatedCliCount > 0 && (
              <button
                type="button"
                data-testid="quota-outdated-cli-banner"
                className="ui-btn ui-btn-xs"
                style={{
                  justifyContent: "space-between",
                  background: "var(--accent-soft)",
                  borderColor: "var(--status-warn)",
                  padding: "5px 9px",
                  width: "100%",
                  minHeight: 28,
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                }}
                onClick={() => onChangeTab("cli")}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                  <ArrowUpCircle size={12} style={{ flexShrink: 0 }} />
                  <span>{outdatedCliCount} 项 Agent CLI 有新版本</span>
                </span>
                <span style={{ flexShrink: 0, fontWeight: 600 }}>去更新 →</span>
              </button>
            )}

            {nodes.length > 0 && (
              <div
                data-testid="quota-node-switcher"
                role="tablist"
                aria-label="选择节点"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  minHeight: 28,
                  flexShrink: 0,
                  overflowX: "auto",
                  overflowY: "hidden",
                  paddingBottom: 2,
                  scrollbarWidth: "none",
                }}
              >
                {nodes.map((node) => {
                  const active = node.nodeId === effectiveNodeId;
                  return (
                    <button
                      key={node.nodeId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-active={active}
                      data-testid={`quota-node-tab-${node.nodeId}`}
                      title={node.nodeName}
                      onClick={() => onSelectNode(node.nodeId)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        height: 26,
                        padding: "0 9px",
                        borderRadius: 999,
                        fontSize: 11.5,
                        fontWeight: active ? 600 : 500,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                        cursor: "pointer",
                        border: active
                          ? "1px solid var(--accent-primary)"
                          : "1px solid var(--border-hairline)",
                        background: active ? "var(--accent-soft)" : "var(--bg-subtle)",
                        color: active ? "var(--text-primary)" : "var(--text-secondary)",
                      }}
                    >
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          flexShrink: 0,
                          background: node.online ? "var(--status-ok)" : "var(--text-muted)",
                        }}
                      />
                      <span
                        style={{
                          maxWidth: 130,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {node.nodeName}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {loadError ? (
              <div style={{ fontSize: 12, color: "var(--status-danger)", flexShrink: 0 }}>{loadError}</div>
            ) : loading && !quota ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  color: "var(--text-muted)",
                  padding: "8px 0",
                  flexShrink: 0,
                }}
              >
                <Loader2 size={13} className="nous-spin" />
                <span>正在读取账号安全配额快照...</span>
              </div>
            ) : hubReadings.length === 0 && selectedNodeReadings.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 0", flexShrink: 0 }}>
                暂无该节点配额数据，连接在线节点后自动显示。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, flexShrink: 0 }}>
                {hubReadings.length > 0 && (
                  <div
                    data-testid="quota-hub-shared-section"
                    style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--text-secondary)",
                      }}
                    >
                      <span>Hub 共享配额</span>
                      <span className="mono" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                        跨节点共享
                      </span>
                    </div>
                    {hubReadings.map(renderReadingCard)}
                  </div>
                )}

                {selectedNodeReadings.length > 0 && (
                  <div
                    data-testid="quota-readings-list"
                    style={{ display: "flex", flexDirection: "column", gap: 7, flexShrink: 0 }}
                  >
                    {selectedNodeReadings.map(renderReadingCard)}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div
            data-testid="quota-cli-tab-panel"
            style={{ display: "flex", flexDirection: "column", gap: 10, flexShrink: 0 }}
          >
            {effectiveCliLoading && !fleetCli ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  color: "var(--text-muted)",
                  padding: "8px 0",
                  flexShrink: 0,
                }}
              >
                <Loader2 size={13} className="nous-spin" />
                <span>正在巡检各节点 Agent CLI 版本...</span>
              </div>
            ) : (
              <>
                {/* Outdated CLIs Section */}
                <div
                  data-testid="quota-cli-outdated-section"
                  style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-primary)" }}>
                      可更新 ({outdatedItems.length})
                    </span>
                    {runnableOutdatedItems.length >= 2 && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        data-testid="quota-cli-update-all-btn"
                        disabled={updatingAll || updatingKeys.size > 0}
                        onClick={onUpdateAllClis}
                        style={{ whiteSpace: "nowrap" }}
                      >
                        {updatingAll ? (
                          <Loader2 size={11} className="nous-spin" />
                        ) : (
                          <ArrowUpCircle size={11} />
                        )}
                        <span>{updatingAll ? "正在更新..." : "全部更新"}</span>
                      </button>
                    )}
                  </div>

                  {outdatedItems.length === 0 ? (
                    <div
                      data-testid="quota-cli-all-uptodate"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12,
                        color: "var(--status-ok)",
                        flexShrink: 0,
                      }}
                    >
                      <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                      <span>所有在线节点的 Agent CLI 均为最新版本</span>
                    </div>
                  ) : (
                    outdatedItems.map((item) => {
                      const itemKey = `${item.nodeId}::${item.entry.id}`;
                      const canRun =
                        item.entry.updatePlan?.runnable === true && item.entry.writable;
                      const isUpdating = updatingKeys.has(itemKey);
                      const busyMsg = busyPrompts[itemKey];
                      const errMsg = updateErrors[itemKey];
                      const cmd = item.entry.updatePlan?.command ?? "";
                      const hasCopyableCmd = isCopyableCliUpdateCommand(item.entry.updatePlan);

                      return (
                        <div
                          key={itemKey}
                          data-testid={`quota-cli-outdated-row-${item.nodeId}-${item.entry.id}`}
                          style={{
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: "var(--bg-subtle)",
                            border: "1px solid var(--border-hairline)",
                            display: "flex",
                            flexDirection: "column",
                            flexShrink: 0,
                            gap: 6,
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                              flexWrap: "nowrap",
                            }}
                          >
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                              <strong
                                style={{
                                  fontSize: 12.5,
                                  whiteSpace: "nowrap",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                }}
                              >
                                {item.entry.displayName}
                              </strong>
                              <span
                                className="ui-badge mono"
                                style={{ fontSize: 9.5, flexShrink: 0, whiteSpace: "nowrap" }}
                              >
                                {formatInstallSourceBadge(item.entry.installSource)}
                              </span>
                            </div>
                            <span
                              className="mono"
                              title={item.nodeName}
                              style={{
                                fontSize: 10.5,
                                color: "var(--text-muted)",
                                maxWidth: 120,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                flexShrink: 0,
                              }}
                            >
                              {item.nodeName}
                            </span>
                          </div>

                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                            }}
                          >
                            <span
                              className="mono"
                              style={{
                                fontSize: 11.5,
                                color: "var(--text-secondary)",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {item.entry.installedVersion ?? "?"} →{" "}
                              <strong style={{ color: "var(--text-primary)" }}>
                                {item.entry.latestVersion ?? "latest"}
                              </strong>
                            </span>

                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                              {canRun ? (
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-primary ui-btn-xs"
                                  data-testid={`quota-cli-update-btn-${item.nodeId}-${item.entry.id}`}
                                  disabled={isUpdating || updatingAll}
                                  onClick={() => onUpdateCli(item.nodeId, item.entry, false)}
                                  style={{ whiteSpace: "nowrap" }}
                                >
                                  {isUpdating ? (
                                    <Loader2 size={11} className="nous-spin" />
                                  ) : (
                                    <ArrowUpCircle size={11} />
                                  )}
                                  <span>{isUpdating ? "更新中..." : "更新"}</span>
                                </button>
                              ) : hasCopyableCmd ? (
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-xs"
                                  data-testid={`quota-cli-copy-btn-${item.nodeId}-${item.entry.id}`}
                                  title={item.entry.updatePlan?.note || `复制命令：${cmd}`}
                                  onClick={() => onCopyCommand(itemKey, cmd)}
                                  style={{ whiteSpace: "nowrap" }}
                                >
                                  {copiedKey === itemKey ? <Check size={11} /> : <Copy size={11} />}
                                  <span>{copiedKey === itemKey ? "已复制" : "复制命令"}</span>
                                </button>
                              ) : null}
                            </div>
                          </div>

                          {!canRun && item.entry.updatePlan?.note && (
                            <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              {item.entry.updatePlan.note}
                            </div>
                          )}

                          {busyMsg && (
                            <div
                              data-testid={`quota-cli-busy-prompt-${item.nodeId}-${item.entry.id}`}
                              style={{
                                padding: "6px 8px",
                                borderRadius: "var(--radius-sm)",
                                background: "var(--status-warn-bg)",
                                border: "1px solid var(--status-warn)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 5,
                                fontSize: 11,
                              }}
                            >
                              <div style={{ color: "var(--text-primary)" }}>
                                该 Provider 有活跃会话正在运行，是否仍要强制更新？
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-xs"
                                  data-testid={`quota-cli-busy-dismiss-btn-${item.nodeId}-${item.entry.id}`}
                                  onClick={() => onDismissBusyPrompt(itemKey)}
                                >
                                  稍后
                                </button>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-primary ui-btn-xs"
                                  data-testid={`quota-cli-force-update-btn-${item.nodeId}-${item.entry.id}`}
                                  disabled={isUpdating}
                                  onClick={() => onUpdateCli(item.nodeId, item.entry, true)}
                                >
                                  强制更新
                                </button>
                              </div>
                            </div>
                          )}

                          {errMsg && (
                            <div
                              data-testid={`quota-cli-error-${item.nodeId}-${item.entry.id}`}
                              style={{
                                padding: "6px 8px",
                                borderRadius: "var(--radius-sm)",
                                background: "var(--status-danger-bg)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 5,
                                fontSize: 11,
                              }}
                            >
                              <div
                                style={{
                                  color: "var(--status-danger)",
                                  wordBreak: "break-word",
                                }}
                              >
                                {errMsg}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
                                {cmd && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-xs"
                                    onClick={() => onCopyCommand(itemKey, cmd)}
                                  >
                                    {copiedKey === itemKey ? <Check size={10} /> : <Copy size={10} />}
                                    <span>{copiedKey === itemKey ? "已复制" : "复制命令"}</span>
                                  </button>
                                )}
                                {canRun && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-xs"
                                    disabled={isUpdating}
                                    onClick={() => onUpdateCli(item.nodeId, item.entry, false)}
                                  >
                                    <RotateCcw size={10} />
                                    <span>重试</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Collapsible Up-to-date CLIs Grouped by Node */}
                {upToDateByNode.length > 0 && (
                  <div
                    data-testid="quota-cli-uptodate-section"
                    style={{
                      borderTop: "1px solid var(--border-hairline)",
                      paddingTop: 8,
                      display: "flex",
                      flexDirection: "column",
                      flexShrink: 0,
                      gap: 6,
                    }}
                  >
                    <button
                      type="button"
                      data-testid="quota-cli-uptodate-toggle"
                      aria-expanded={upToDateExpanded}
                      onClick={onToggleUpToDate}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        background: "transparent",
                        border: "none",
                        padding: 0,
                        cursor: "pointer",
                        fontSize: 11.5,
                        color: "var(--text-secondary)",
                        fontWeight: 500,
                        flexShrink: 0,
                      }}
                    >
                      <span>已最新 / 节点详情 ({totalUpToDateCount})</span>
                      {upToDateExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>

                    {upToDateExpanded && (
                      <div
                        data-testid="quota-cli-uptodate-list"
                        style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
                      >
                        {upToDateByNode.map((group) => (
                          <div
                            key={group.nodeId}
                            style={{
                              padding: "6px 8px",
                              borderRadius: "var(--radius-sm)",
                              background: "var(--bg-subtle)",
                              border: "1px solid var(--border-hairline)",
                              display: "flex",
                              flexDirection: "column",
                              flexShrink: 0,
                              gap: 4,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                fontSize: 11,
                                fontWeight: 600,
                                color: "var(--text-primary)",
                              }}
                            >
                              <span>{group.nodeName}</span>
                              {group.status !== "ok" && (
                                <span className="ui-badge" style={{ fontSize: 9.5 }}>
                                  {group.status === "offline"
                                    ? "离线"
                                    : group.status === "unsupported_by_node"
                                      ? "需升级节点"
                                      : "探测异常"}
                                </span>
                              )}
                            </div>
                            {group.entries.map((entry) => (
                              <div
                                key={`${group.nodeId}-${entry.id}`}
                                data-testid={`quota-cli-uptodate-row-${group.nodeId}-${entry.id}`}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 8,
                                  fontSize: 11,
                                }}
                              >
                                <span
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 5,
                                    minWidth: 0,
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {entry.displayName}
                                  </span>
                                  <span className="ui-badge mono" style={{ fontSize: 9 }}>
                                    {formatInstallSourceBadge(entry.installSource)}
                                  </span>
                                </span>
                                <span
                                  className="mono"
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 5,
                                    whiteSpace: "nowrap",
                                    flexShrink: 0,
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  <span style={{ color: "var(--text-muted)" }}>
                                    {entry.installedVersion ?? "unknown"}
                                  </span>
                                  <span
                                    className={`ui-badge ${
                                      entry.status === "up_to_date"
                                        ? "ui-badge-ok"
                                        : entry.status === "error"
                                          ? "ui-badge-danger"
                                          : ""
                                    }`}
                                    style={{ fontSize: 9.5 }}
                                  >
                                    {entry.status === "up_to_date"
                                      ? "最新"
                                      : entry.status === "error"
                                        ? "失败"
                                        : "已安装"}
                                  </span>
                                </span>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Subtle Footer Links */}
      <div
        style={{
          borderTop: "1px solid var(--border-hairline)",
          padding: "7px 12px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          fontSize: 11,
          color: "var(--text-muted)",
          flexShrink: 0,
        }}
      >
        {onNavigateNodes ? (
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid="quota-footer-nodes-btn"
            onClick={onNavigateNodes}
            style={{ whiteSpace: "nowrap" }}
          >
            <Server size={11} />
            <span>节点详情</span>
          </button>
        ) : (
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            官方 CLI / RPC / 被动读数
          </span>
        )}
        {onNavigateSettings && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid="quota-footer-settings-btn"
            onClick={onNavigateSettings}
            style={{ whiteSpace: "nowrap" }}
          >
            <Settings size={11} />
            <span>配额策略</span>
          </button>
        )}
      </div>
    </div>
  );
}
