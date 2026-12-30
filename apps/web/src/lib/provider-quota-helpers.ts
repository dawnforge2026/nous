import type {
  CliVersionEntry,
  FleetCliVersionsResponse,
  NodeCliVersionsReport,
  ProviderQuotaReading,
  ProviderQuotaResponse,
  QuotaBucket,
  QuotaDataSource,
  QuotaExtraUsage,
} from "./api.js";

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

export function readPersistedNodeId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(QUOTA_POPOVER_NODE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function persistSelectedNodeId(nodeId: string): void {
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
