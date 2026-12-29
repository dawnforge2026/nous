import { useCallback, useEffect, useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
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
} from "lucide-react";
import {
  fetchFleetCliVersions,
  fetchProviderQuota,
  HubApiError,
  refreshProviderQuota,
  updateNodeCli,
  type CliVersionEntry,
  type FleetCliVersionsResponse,
  type NodeCliVersionsReport,
  type ProviderQuotaReading,
  type ProviderQuotaResponse,
  type QuotaBucket,
  type QuotaDataSource,
  type QuotaExtraUsage,
} from "../lib/api.js";
import { copyTextToClipboard } from "../lib/platform.js";
import {
  formatInstallSourceBadge,
  isCopyableCliUpdateCommand,
} from "./NodeCliVersionsSection.js";

export const QUOTA_POPOVER_NODE_STORAGE_KEY = "nous.quotaPopover.selectedNodeId";

export type QuotaPopoverTab = "quota" | "cli";

export interface QuotaNodeOption {
  nodeId: string;
  nodeName: string;
  online: boolean;
  hasReadings: boolean;
}

export interface OutdatedCliItem {
  nodeId: string;
  nodeName: string;
  entry: CliVersionEntry;
}

export interface GroupedQuotaBuckets {
  groupName: string | null;
  buckets: QuotaBucket[];
}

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
    case "custom_api":
      return { label: "Custom API", badgeClass: "ui-badge-ok" };
    case "custom_command":
      return { label: "Custom CLI", badgeClass: "ui-badge-ok" };
  }
}

const CURRENCY_SYMBOL_MAP: Record<string, { symbol: string; code: string }> = {
  USD: { symbol: "$", code: "USD" },
  $: { symbol: "$", code: "USD" },
  EUR: { symbol: "€", code: "EUR" },
  "€": { symbol: "€", code: "EUR" },
  GBP: { symbol: "£", code: "GBP" },
  "£": { symbol: "£", code: "GBP" },
  CNY: { symbol: "¥", code: "CNY" },
  RMB: { symbol: "¥", code: "CNY" },
  JPY: { symbol: "¥", code: "JPY" },
  "¥": { symbol: "¥", code: "CNY" },
};

function formatNumericAmount(amount: number, isCurrency: boolean): string {
  if (!Number.isFinite(amount)) return "0";
  if (isCurrency) {
    if (amount > 0 && amount < 0.01) {
      return amount.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    }
    return amount.toFixed(2);
  }
  if (Number.isInteger(amount)) return String(amount);
  return Number(amount.toFixed(2)).toString();
}

export function formatQuotaMonetaryRange(
  remainingAmount: number | null | undefined,
  limitAmount: number | null | undefined,
  unit: string | null | undefined,
): string | null {
  const hasRem = typeof remainingAmount === "number" && Number.isFinite(remainingAmount);
  const hasLim = typeof limitAmount === "number" && Number.isFinite(limitAmount);
  if (!hasRem && !hasLim) return null;

  const trimmedUnit = unit?.trim() ?? "";
  const currencyMeta = trimmedUnit ? CURRENCY_SYMBOL_MAP[trimmedUnit.toUpperCase()] : undefined;
  const isCurrency = Boolean(currencyMeta);
  const prefix = currencyMeta?.symbol ?? "";
  const suffix = currencyMeta ? ` ${currencyMeta.code}` : trimmedUnit ? ` ${trimmedUnit}` : "";

  if (hasRem && hasLim) {
    return `${prefix}${formatNumericAmount(remainingAmount!, isCurrency)} / ${prefix}${formatNumericAmount(limitAmount!, isCurrency)}${suffix}`;
  }
  if (hasRem) {
    return `${prefix}${formatNumericAmount(remainingAmount!, isCurrency)}${suffix}`;
  }
  return `上限 ${prefix}${formatNumericAmount(limitAmount!, isCurrency)}${suffix}`;
}

export function formatQuotaExtraUsage(extra: QuotaExtraUsage): string {
  if (extra.unlimited) return "无上限";
  const range = formatQuotaMonetaryRange(extra.balance, extra.limit, extra.currency);
  if (range) return range;
  if (typeof extra.used === "number" && Number.isFinite(extra.used)) {
    const usedRange = formatQuotaMonetaryRange(extra.used, extra.limit, extra.currency);
    if (usedRange) return `已用 ${usedRange}`;
  }
  return "已启用";
}

export function isHubScopedQuotaReading(
  reading: Pick<ProviderQuotaReading, "nodeId" | "scope">,
): boolean {
  return reading.scope === "hub" || reading.nodeId === "hub";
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

/**
 * Normalizes verbose CLI/RPC quota window labels into concise Chinese labels so rows never wrap.
 */
export function normalizeQuotaWindowLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^(?:five[\s-]*hour(?:\s+limit(?:\s+remaining)?)?|5\s*h(?:\s+(?:session|window|limit(?:\s+remaining)?))?)$/i.test(trimmed)) {
    return "5 小时";
  }
  if (/^(?:weekly(?:\s+limit(?:\s+remaining)?)?|seven[\s-]*day(?:\s+limit(?:\s+remaining)?)?|7\s*d(?:\s+(?:weekly|window|limit(?:\s+remaining)?))?)$/i.test(trimmed)) {
    return "7 天";
  }
  if (/^(?:monthly(?:\s+limit(?:\s+remaining)?)?|30\s*d(?:\s+(?:monthly|window|limit(?:\s+remaining)?))?)$/i.test(trimmed)) {
    return "30 天";
  }
  return trimmed;
}

export function formatQuotaBucketLabel(bucket: Pick<QuotaBucket, "name" | "window">): string {
  const normName = normalizeQuotaWindowLabel(bucket.name);
  if (!bucket.window) return normName;
  const normWindow = normalizeQuotaWindowLabel(bucket.window);
  if (normName === normWindow || normName.includes(normWindow)) {
    return normName;
  }
  return `${normName} · ${normWindow}`;
}

export function groupQuotaBuckets(buckets: readonly QuotaBucket[]): GroupedQuotaBuckets[] {
  const groups: GroupedQuotaBuckets[] = [];
  const byKey = new Map<string, GroupedQuotaBuckets>();
  for (const bucket of buckets) {
    const gName = bucket.groupName?.trim() || null;
    const key = gName ?? "__default__";
    let group = byKey.get(key);
    if (!group) {
      group = { groupName: gName, buckets: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.buckets.push(bucket);
  }
  return groups;
}

export function extractQuotaNodes(quota: ProviderQuotaResponse | null): QuotaNodeOption[] {
  if (!quota) return [];
  const byId = new Map<string, QuotaNodeOption>();

  for (const st of quota.nodeStatuses ?? []) {
    if (st.nodeId === "hub") continue;
    byId.set(st.nodeId, {
      nodeId: st.nodeId,
      nodeName: st.nodeName?.trim() || st.nodeId,
      online: st.status !== "offline",
      hasReadings: false,
    });
  }

  for (const reading of quota.readings ?? []) {
    if (isHubScopedQuotaReading(reading)) continue;
    const existing = byId.get(reading.nodeId);
    if (existing) {
      if (reading.nodeName?.trim() && existing.nodeName === existing.nodeId) {
        existing.nodeName = reading.nodeName.trim();
      }
      if (reading.status !== "offline") {
        existing.online = true;
      }
      existing.hasReadings = true;
    } else {
      byId.set(reading.nodeId, {
        nodeId: reading.nodeId,
        nodeName: reading.nodeName?.trim() || reading.nodeId,
        online: reading.status !== "offline",
        hasReadings: true,
      });
    }
  }

  return [...byId.values()];
}

export function resolveSelectedQuotaNodeId(
  nodes: readonly QuotaNodeOption[],
  preferredNodeId: string | null | undefined,
): string | null {
  if (nodes.length === 0) return null;
  if (preferredNodeId && nodes.some((n) => n.nodeId === preferredNodeId)) {
    return preferredNodeId;
  }
  const firstOnlineWithReadings = nodes.find((n) => n.online && n.hasReadings);
  if (firstOnlineWithReadings) return firstOnlineWithReadings.nodeId;
  const firstOnline = nodes.find((n) => n.online);
  if (firstOnline) return firstOnline.nodeId;
  return nodes[0]!.nodeId;
}

export function collectOutdatedCliItems(fleetCli: FleetCliVersionsResponse | null): OutdatedCliItem[] {
  if (!fleetCli) return [];
  const items: OutdatedCliItem[] = [];
  for (const node of fleetCli.nodes ?? []) {
    if (node.status !== "ok") continue;
    const nodeId = node.nodeId ?? "";
    if (!nodeId) continue;
    const nodeName = node.nodeName?.trim() || nodeId;
    for (const entry of node.entries ?? []) {
      if (entry.installed && entry.status === "outdated") {
        items.push({ nodeId, nodeName, entry });
      }
    }
  }
  return items;
}

function parseSemverTuple(raw: string | null | undefined): [number, number, number, string] | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^rust-v/i, "").replace(/^v(?=\d)/i, "");
  const m = /\b(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?\b/.exec(cleaned);
  if (!m) return null;
  return [
    Number.parseInt(m[1]!, 10),
    Number.parseInt(m[2]!, 10),
    Number.parseInt(m[3]!, 10),
    m[4] ?? "",
  ];
}

function compareSemverClient(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return (pa[i] as number) < (pb[i] as number) ? -1 : 1;
  }
  const preA = pa[3];
  const preB = pb[3];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  return preA < preB ? -1 : preA > preB ? 1 : 0;
}

export function applyCliUpdateSuccessToFleet(
  fleet: FleetCliVersionsResponse | null,
  nodeId: string,
  cliId: string,
  newVersion: string | null | undefined,
): FleetCliVersionsResponse | null {
  if (!fleet) return null;
  let totalOutdated = 0;
  const nextNodes: NodeCliVersionsReport[] = fleet.nodes.map((node) => {
    if (node.nodeId !== nodeId) {
      totalOutdated += node.outdatedCount;
      return node;
    }
    let nodeOutdated = 0;
    const nextEntries = node.entries.map((entry) => {
      if (entry.id !== cliId) {
        if (entry.status === "outdated") nodeOutdated += 1;
        return entry;
      }
      const resolvedVersion = newVersion ?? entry.latestVersion ?? entry.installedVersion;
      const semverCmp =
        newVersion && entry.latestVersion
          ? compareSemverClient(newVersion, entry.latestVersion)
          : null;
      const meetsLatest = semverCmp === null ? true : semverCmp >= 0;
      const nextStatus = meetsLatest ? ("up_to_date" as const) : ("outdated" as const);
      if (nextStatus === "outdated") nodeOutdated += 1;
      return {
        ...entry,
        installedVersion: resolvedVersion,
        status: nextStatus,
      };
    });
    totalOutdated += nodeOutdated;
    return {
      ...node,
      entries: nextEntries,
      outdatedCount: nodeOutdated,
    };
  });
  return {
    ...fleet,
    totalOutdated,
    nodes: nextNodes,
  };
}

function readPersistedNodeId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(QUOTA_POPOVER_NODE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistSelectedNodeId(nodeId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(QUOTA_POPOVER_NODE_STORAGE_KEY, nodeId);
  } catch {
    // ignore storage failures (private browsing, SSR)
  }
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

export interface ProviderQuotaPopoverPanelProps {
  activeTab: QuotaPopoverTab;
  onChangeTab: (tab: QuotaPopoverTab) => void;
  quota: ProviderQuotaResponse | null;
  fleetCli: FleetCliVersionsResponse | null;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  loading: boolean;
  refreshing: boolean;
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
  refreshing,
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

        <button
          type="button"
          className="ui-btn ui-btn-xs"
          style={{ flexShrink: 0, whiteSpace: "nowrap" }}
          data-testid="quota-popover-refresh-btn"
          disabled={refreshing || loading}
          onClick={onRefresh}
        >
          <RefreshCw size={11} className={refreshing || loading ? "nous-spin" : undefined} />
          <span>刷新</span>
        </button>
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
            {loading && !fleetCli ? (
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
  const [activeTab, setActiveTab] = useState<QuotaPopoverTab>("quota");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(() => readPersistedNodeId());
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingClaudeNodeId, setCheckingClaudeNodeId] = useState<string | null>(null);
  const [quota, setQuota] = useState<ProviderQuotaResponse | null>(null);
  const [fleetCli, setFleetCli] = useState<FleetCliVersionsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updatingKeys, setUpdatingKeys] = useState<Set<string>>(() => new Set());
  const [updatingAll, setUpdatingAll] = useState(false);
  const [busyPrompts, setBusyPrompts] = useState<Record<string, string>>({});
  const [updateErrors, setUpdateErrors] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [upToDateExpanded, setUpToDateExpanded] = useState(false);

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
        setFleetCli(cliRes);
        if (cliRes.totalOutdated === 0) {
          setUpToDateExpanded(true);
        }
      }
      const nodes = extractQuotaNodes(quotaRes);
      setSelectedNodeId((prev) => resolveSelectedQuotaNodeId(nodes, prev));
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

  const handleSelectNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    persistSelectedNodeId(nodeId);
  };

  async function handleRefresh() {
    setRefreshing(true);
    try {
      if (activeTab === "cli") {
        const cliRes = await fetchFleetCliVersions(hubUrl, { refresh: true });
        setFleetCli(cliRes);
        toast.success("已刷新各节点 CLI 版本状态");
      } else {
        const res = await refreshProviderQuota(hubUrl, { force: true });
        setQuota(res);
        const nodes = extractQuotaNodes(res);
        setSelectedNodeId((prev) => resolveSelectedQuotaNodeId(nodes, prev));
        toast.success("已刷新安全原生 CLI 配额快照");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新失败");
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

  async function handleUpdateCli(
    nodeId: string,
    entry: CliVersionEntry,
    forceIfBusy = false,
  ): Promise<boolean> {
    const key = `${nodeId}::${entry.id}`;
    setUpdatingKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setBusyPrompts((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });
    setUpdateErrors((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });

    try {
      const res = await updateNodeCli(hubUrl, nodeId, { cli: entry.id, forceIfBusy });
      if (res.ok) {
        setFleetCli((prev) => applyCliUpdateSuccessToFleet(prev, nodeId, entry.id, res.newVersion));
        toast.success(
          `${entry.displayName} 更新完成：${res.previousVersion ?? "?"} → ${res.newVersion ?? entry.latestVersion ?? "最新"}`,
        );
        // Authoritative refresh from Hub after update (bypasses stale caches)
        void fetchFleetCliVersions(hubUrl, { refresh: true })
          .then((fresh) => setFleetCli(fresh))
          .catch(() => undefined);
        return true;
      }
      const errMsg = res.error || `${entry.displayName} 更新失败`;
      setUpdateErrors((prev) => ({ ...prev, [key]: errMsg }));
      toast.error(errMsg);
      void fetchFleetCliVersions(hubUrl, { refresh: true })
        .then((fresh) => setFleetCli(fresh))
        .catch(() => undefined);
      return false;
    } catch (err) {
      if (err instanceof HubApiError && err.status === 409 && err.code === "PROVIDER_BUSY") {
        setBusyPrompts((prev) => ({ ...prev, [key]: err.message }));
        return false;
      }
      const errMsg = err instanceof Error ? err.message : "CLI 更新失败";
      setUpdateErrors((prev) => ({ ...prev, [key]: errMsg }));
      toast.error(errMsg);
      void fetchFleetCliVersions(hubUrl, { refresh: true })
        .then((fresh) => setFleetCli(fresh))
        .catch(() => undefined);
      return false;
    } finally {
      setUpdatingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  async function handleUpdateAllClis() {
    const runnable = collectOutdatedCliItems(fleetCli).filter(
      (item) => item.entry.updatePlan?.runnable === true && item.entry.writable,
    );
    if (runnable.length === 0) return;

    setUpdatingAll(true);
    try {
      // Group by nodeId so updates on different nodes run in parallel while same-node package
      // managers (e.g. Homebrew) run sequentially without lock contention.
      const byNode = new Map<string, OutdatedCliItem[]>();
      for (const item of runnable) {
        const list = byNode.get(item.nodeId) ?? [];
        list.push(item);
        byNode.set(item.nodeId, list);
      }
      await Promise.all(
        [...byNode.values()].map(async (nodeItems) => {
          for (const item of nodeItems) {
            await handleUpdateCli(item.nodeId, item.entry, false);
          }
        }),
      );
    } finally {
      setUpdatingAll(false);
    }
  }

  async function handleCopyCommand(key: string, command: string) {
    const ok = await copyTextToClipboard(command);
    if (ok) {
      setCopiedKey(key);
      toast.success(`已复制更新命令：${command}`);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
    } else {
      toast.error("复制失败，请手动复制");
    }
  }

  const outdatedCliCount = fleetCli?.totalOutdated ?? 0;
  const triggerSummary = summarizeQuotaTriggerStatus(quota, outdatedCliCount);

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
          collisionPadding={{ top: 42, right: 12, bottom: 12, left: 12 }}
          style={{
            width: "min(400px, calc(100vw - 24px))",
            maxHeight: "min(var(--radix-popover-content-available-height, 560px), calc(100vh - 54px))",
            display: "flex",
            flexDirection: "column",
            padding: 0,
            overflow: "hidden",
          }}
        >
          <ProviderQuotaPopoverPanel
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            quota={quota}
            fleetCli={fleetCli}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            loading={loading}
            refreshing={refreshing}
            loadError={loadError}
            checkingClaudeNodeId={checkingClaudeNodeId}
            updatingKeys={updatingKeys}
            updatingAll={updatingAll}
            busyPrompts={busyPrompts}
            updateErrors={updateErrors}
            copiedKey={copiedKey}
            upToDateExpanded={upToDateExpanded}
            onToggleUpToDate={() => setUpToDateExpanded((prev) => !prev)}
            onRefresh={() => void handleRefresh()}
            onManualClaudeCheck={(nodeId) => void handleManualClaudeCheck(nodeId)}
            onUpdateCli={(nodeId, entry, forceIfBusy) =>
              void handleUpdateCli(nodeId, entry, Boolean(forceIfBusy))
            }
            onDismissBusyPrompt={(key) =>
              setBusyPrompts((prev) => {
                const { [key]: _, ...rest } = prev;
                return rest;
              })
            }
            onUpdateAllClis={() => void handleUpdateAllClis()}
            onCopyCommand={(key, command) => void handleCopyCommand(key, command)}
            onNavigateNodes={
              onNavigateNodes
                ? () => {
                    setOpen(false);
                    onNavigateNodes();
                  }
                : undefined
            }
            onNavigateSettings={
              onNavigateSettings
                ? () => {
                    setOpen(false);
                    onNavigateSettings();
                  }
                : undefined
            }
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
