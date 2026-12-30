import {
  type AgentAnomalyKind,
  type AgentAnomalySeverity,
  type AgentAnomalyStatus,
  type CronJobRecord,
  type MemoryConsolidationDetailStatus,
  type MemoryConsolidationRunRecord,
  type ObservatoryBotUsage,
  type ObservatoryDailyUsage,
  type ObservatoryLatencyCategory,
  type ObservatoryRange,
  type ObservatoryRecentRun,
} from "../../lib/api.js";
import { computeCacheHitPercent } from "../../lib/chat-stream.js";
import {
  formatLocalDateTimeCompact,
  getSessionStatusMeta,
} from "../../lib/rollover-chains.js";
import { describeCronExpression } from "../BotHubView.js";

export type ObservatorySubTab = "usage" | "anomalies" | "federation" | "cron" | "drafts";
export type ObservatoryWindowRange = Extract<ObservatoryRange, "today" | "7d" | "30d">;
export type DailyChartMode = "net" | "gross";
export type ObservatoryRecentRunFilter = "all" | "delegation" | "rollover" | "abnormal";
export type CronScopeFilter = "recurring" | "once" | "all";

export interface ObservatoryPricingRates {
  uncachedInputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export const OBSERVATORY_PRICING_RATES_STORAGE_KEY = "nous.observatory.pricingRates.v1";

export const DEFAULT_OBSERVATORY_PRICING_RATES: Readonly<ObservatoryPricingRates> = Object.freeze({
  uncachedInputPerMillionUsd: 3.0,
  cachedInputPerMillionUsd: 0.3,
  outputPerMillionUsd: 15.0,
});

function sanitizeRateValue(val: unknown, fallback: number): number {
  const num = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Number(num.toFixed(4));
}

export function loadObservatoryPricingRates(): ObservatoryPricingRates {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_OBSERVATORY_PRICING_RATES };
  }
  try {
    const raw = localStorage.getItem(OBSERVATORY_PRICING_RATES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_OBSERVATORY_PRICING_RATES };
    const parsed = JSON.parse(raw) as Partial<ObservatoryPricingRates>;
    return {
      uncachedInputPerMillionUsd: sanitizeRateValue(
        parsed.uncachedInputPerMillionUsd,
        DEFAULT_OBSERVATORY_PRICING_RATES.uncachedInputPerMillionUsd,
      ),
      cachedInputPerMillionUsd: sanitizeRateValue(
        parsed.cachedInputPerMillionUsd,
        DEFAULT_OBSERVATORY_PRICING_RATES.cachedInputPerMillionUsd,
      ),
      outputPerMillionUsd: sanitizeRateValue(
        parsed.outputPerMillionUsd,
        DEFAULT_OBSERVATORY_PRICING_RATES.outputPerMillionUsd,
      ),
    };
  } catch {
    return { ...DEFAULT_OBSERVATORY_PRICING_RATES };
  }
}

export function saveObservatoryPricingRates(rates: ObservatoryPricingRates): ObservatoryPricingRates {
  const normalized: ObservatoryPricingRates = {
    uncachedInputPerMillionUsd: sanitizeRateValue(
      rates.uncachedInputPerMillionUsd,
      DEFAULT_OBSERVATORY_PRICING_RATES.uncachedInputPerMillionUsd,
    ),
    cachedInputPerMillionUsd: sanitizeRateValue(
      rates.cachedInputPerMillionUsd,
      DEFAULT_OBSERVATORY_PRICING_RATES.cachedInputPerMillionUsd,
    ),
    outputPerMillionUsd: sanitizeRateValue(
      rates.outputPerMillionUsd,
      DEFAULT_OBSERVATORY_PRICING_RATES.outputPerMillionUsd,
    ),
  };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(OBSERVATORY_PRICING_RATES_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore restricted storage
    }
  }
  return normalized;
}

/**
 * Computes a client-side estimated USD spend from token counters and configurable $/1M token rates.
 */
export function estimateObservatoryUsdSpend(
  tokens: { uncachedInput: number; cachedInput: number; output: number },
  rates: ObservatoryPricingRates = DEFAULT_OBSERVATORY_PRICING_RATES,
): number {
  const uncached = Math.max(0, Number.isFinite(tokens.uncachedInput) ? tokens.uncachedInput : 0);
  const cached = Math.max(0, Number.isFinite(tokens.cachedInput) ? tokens.cachedInput : 0);
  const output = Math.max(0, Number.isFinite(tokens.output) ? tokens.output : 0);
  const usd =
    (uncached / 1_000_000) * Math.max(0, rates.uncachedInputPerMillionUsd) +
    (cached / 1_000_000) * Math.max(0, rates.cachedInputPerMillionUsd) +
    (output / 1_000_000) * Math.max(0, rates.outputPerMillionUsd);
  return Number.isFinite(usd) ? usd : 0;
}

export function formatEstimatedUsd(usd: number): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  if (safe > 0 && safe < 0.01) {
    return `~$${safe.toFixed(4)}`;
  }
  return `~$${safe.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Returns `n` when finite and `> 0`, otherwise `0`. Prevents `NaN`/`Infinity` from
 * poisoning charts, progress bars, or currency readouts.
 */
export function safeNonNegFinite(n: unknown): number {
  const num = typeof n === "number" ? n : Number(n);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * Validates optional soft/hard USD budget inputs:
 * - At least one input must be provided.
 * - Any provided input must be a finite number strictly `> 0`.
 * - When both are provided, `softWarnUsd <= hardLimitUsd`.
 */
export function validateBudgetUsdInputs(
  softRaw: string,
  hardRaw: string,
):
  | { ok: true; softWarnUsd: number | null; hardLimitUsd: number | null }
  | { ok: false; error: string } {
  const softTrimmed = softRaw.trim();
  const hardTrimmed = hardRaw.trim();
  if (!softTrimmed && !hardTrimmed) {
    return { ok: false, error: "请至少填写一个有效的软预警或硬上限金额（USD）" };
  }
  let soft: number | null = null;
  if (softTrimmed !== "") {
    const parsed = Number(softTrimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: "软预警金额必须为大于 0 的有效数字（USD）" };
    }
    soft = parsed;
  }
  let hard: number | null = null;
  if (hardTrimmed !== "") {
    const parsed = Number(hardTrimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: "硬上限金额必须为大于 0 的有效数字（USD）" };
    }
    hard = parsed;
  }
  if (soft !== null && hard !== null && soft > hard) {
    return { ok: false, error: "软预警金额不能大于硬上限金额（USD）" };
  }
  return { ok: true, softWarnUsd: soft, hardLimitUsd: hard };
}

/**
 * Pure RFC 4180 CSV field escaper with spreadsheet formula-injection neutralization
 * (`=`, `+`, `-`, `@`, `\t`, `\r`, including leading whitespace/control-char bypasses).
 */
export function escapeCsvField(raw: string | number | null | undefined): string {
  const str = raw === null || raw === undefined ? "" : String(raw);
  const neutralized = /^[\s\x00-\x1f]*[=+\-@]|^[\t\r]/.test(str) ? `'${str}` : str;
  if (/[,"\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/**
 * Builds an RFC 4180 CSV export covering daily token usage & per-Bot breakdown with estimated USD spend.
 */
export function buildObservatoryUsageCsv(params: {
  range: ObservatoryWindowRange;
  dailyUsage: readonly ObservatoryDailyUsage[];
  byBot: readonly ObservatoryBotUsage[];
  rates?: ObservatoryPricingRates;
}): string {
  const rates = params.rates ?? DEFAULT_OBSERVATORY_PRICING_RATES;
  const rows: string[] = [];
  rows.push(
    [
      "section",
      "range",
      "date_or_bot",
      "sessions",
      "steps",
      "uncached_input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "cache_hit_pct",
      "estimated_usd",
    ]
      .map(escapeCsvField)
      .join(","),
  );

  for (const d of params.dailyUsage) {
    const uncached = safeNonNegFinite(d.uncachedInput);
    const cached = safeNonNegFinite(d.cachedInput);
    const output = safeNonNegFinite(d.output);
    const cachePct = computeCacheHitPercent(uncached + cached, cached);
    const estUsd = estimateObservatoryUsdSpend({ uncachedInput: uncached, cachedInput: cached, output }, rates);
    rows.push(
      [
        "daily",
        params.range,
        d.date,
        safeNonNegFinite(d.sessions),
        safeNonNegFinite(d.steps),
        uncached,
        cached,
        output,
        `${cachePct}%`,
        estUsd.toFixed(4),
      ]
        .map(escapeCsvField)
        .join(","),
    );
  }

  for (const b of params.byBot) {
    const uncached = safeNonNegFinite(b.uncachedInput);
    const cached = safeNonNegFinite(b.cachedInput);
    const output = safeNonNegFinite(b.output);
    const cachePct = formatRatioPercent(b.cacheHitRatio, safeNonNegFinite(b.grossInput), cached);
    const estUsd = estimateObservatoryUsdSpend({ uncachedInput: uncached, cachedInput: cached, output }, rates);
    rows.push(
      [
        "bot",
        params.range,
        b.name,
        safeNonNegFinite(b.sessionCount),
        "",
        uncached,
        cached,
        output,
        `${cachePct}%`,
        estUsd.toFixed(4),
      ]
        .map(escapeCsvField)
        .join(","),
    );
  }

  return rows.join("\r\n");
}

/**
 * Pure guard avoiding redundant `range="7d"` fetch on initial mount when `overview` prop is already hydrated.
 */
export function shouldSkipInitialObservatoryFetch(params: {
  range: ObservatoryWindowRange;
  hasHydratedOverview: boolean;
  hasFetchedForCurrentHub: boolean;
}): boolean {
  return params.range === "7d" && params.hasHydratedOverview && !params.hasFetchedForCurrentHub;
}

export function filterCronJobsByScope(
  jobs: readonly CronJobRecord[],
  scope: CronScopeFilter = "recurring",
): CronJobRecord[] {
  if (scope === "recurring") {
    return jobs.filter((j) => j.scheduleMode !== "once");
  }
  if (scope === "once") {
    return jobs.filter((j) => j.scheduleMode === "once" && j.enabled && !j.firedAt);
  }
  return jobs.filter(
    (j) => j.scheduleMode !== "once" || (j.enabled && !j.firedAt),
  );
}

export interface ObservatoryCronDisplayMeta {
  isOnce: boolean;
  scheduleBadge: string;
  specBadge: string | null;
  statusLabel: string;
  statusBadgeClass: string;
}

export function formatObservatoryCronDisplay(job: CronJobRecord): ObservatoryCronDisplayMeta {
  const isOnce = job.scheduleMode === "once";
  if (isOnce) {
    const scheduleBadge = job.runAt
      ? `一次性唤醒 · ${formatLocalDateTimeCompact(job.runAt)}`
      : "一次性唤醒";
    const statusLabel = job.firedAt ? "已触发" : job.enabled ? "待触发" : "已取消";
    const statusBadgeClass = job.firedAt ? "" : job.enabled ? "ui-badge-info" : "";
    return {
      isOnce: true,
      scheduleBadge,
      specBadge: null,
      statusLabel,
      statusBadgeClass,
    };
  }
  return {
    isOnce: false,
    scheduleBadge: describeCronExpression(job.cronExpr),
    specBadge: `${job.cronExpr} · ${job.timezone || "UTC"}`,
    statusLabel: job.enabled ? "已启用" : "已暂停",
    statusBadgeClass: job.enabled ? "ui-badge-ok" : "",
  };
}

/**
 * Strictly generic open-source AgentOps anomaly metadata (all 9 platform anti-pattern kinds).
 */
export const AGENT_ANOMALY_KIND_META: Record<
  AgentAnomalyKind,
  { code: AgentAnomalyKind; label: string; description: string }
> = {
  TOOL_ERROR_LOOP: {
    code: "TOOL_ERROR_LOOP",
    label: "工具连续报错循环",
    description: "同一工具在连续调用或滑动窗口内反复失败",
  },
  TOOL_THRASHING: {
    code: "TOOL_THRASHING",
    label: "高频工具抖动",
    description: "单轮高频往返调用重复目标但缺乏有效推进",
  },
  CACHE_COLLAPSE: {
    code: "CACHE_COLLAPSE",
    label: "提示词缓存命中塌陷",
    description: "大上下文场景下 KV 缓存命中率持续偏低或骤降",
  },
  TOKEN_BURN_SPIKE: {
    code: "TOKEN_BURN_SPIKE",
    label: "Token 消耗突刺",
    description: "单轮非缓存等效消耗显著超过基线中位数或阈值",
  },
  FAILOVER_STORM: {
    code: "FAILOVER_STORM",
    label: "模型切流 / 重试风暴",
    description: "15 分钟内频繁触发模型切换或可重试错误",
  },
  HIGH_ROLLOVER: {
    code: "HIGH_ROLLOVER",
    label: "高频上下文滚新",
    description: "同一逻辑通道 24 小时内发生多次会话滚新",
  },
  LONG_TOOL_RUN: {
    code: "LONG_TOOL_RUN",
    label: "长耗时工具调用",
    description: "单次工具调用执行时长超过安全阈值",
  },
  L2_APPROVAL_WAIT: {
    code: "L2_APPROVAL_WAIT",
    label: "L2 审批 / 决策阻塞",
    description: "高危审批或结构化人工决策等待时长超限",
  },
  STALLED_RUN: {
    code: "STALLED_RUN",
    label: "运行态静默卡死",
    description: "会话长期停留于 running/checkpointing 且无新事件",
  },
};

export function resolveWindowHoursForRange(range: ObservatoryWindowRange): number {
  if (range === "today") return 24;
  if (range === "30d") return 720;
  return 168;
}

export function getAnomalySeverityMeta(severity: AgentAnomalySeverity): {
  label: string;
  badgeClass: string;
} {
  if (severity === "critical") return { label: "严重", badgeClass: "ui-badge-danger" };
  if (severity === "warning") return { label: "告警", badgeClass: "ui-badge-warn" };
  return { label: "提示", badgeClass: "ui-badge-accent" };
}

export function getAnomalyStatusMeta(status: AgentAnomalyStatus): {
  label: string;
  badgeClass: string;
} {
  if (status === "open") return { label: "待处理", badgeClass: "ui-badge-danger" };
  if (status === "acknowledged") return { label: "已确认", badgeClass: "ui-badge-warn" };
  if (status === "resolved") return { label: "已解决", badgeClass: "ui-badge-ok" };
  return { label: "已忽略", badgeClass: "" };
}

export function formatEvidenceValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value.length > 96 ? `${value.slice(0, 95)}…` : value;
  if (Array.isArray(value)) {
    const joined = value.map((v) => String(v)).join(", ");
    return joined.length > 96 ? `${joined.slice(0, 95)}…` : joined;
  }
  try {
    const raw = JSON.stringify(value);
    return raw.length > 96 ? `${raw.slice(0, 95)}…` : raw;
  } catch {
    return String(value);
  }
}

export const OBSERVATORY_TIME_RANGES: ReadonlyArray<{
  id: ObservatoryWindowRange;
  label: string;
}> = [
  { id: "today", label: "今天" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
];

export const OBSERVATORY_RECENT_RUN_FILTERS: ReadonlyArray<{
  id: ObservatoryRecentRunFilter;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "delegation", label: "多 Bot 委派" },
  { id: "rollover", label: "发生滚新" },
  { id: "abnormal", label: "异常 / 取消" },
];

/**
 * Strictly generic protocol-layer tool latency categories (zero business keywords).
 */
export const OBSERVATORY_CATEGORY_META: Record<
  ObservatoryLatencyCategory,
  { code: string; label: string; isWait?: boolean }
> = {
  shell: { code: "shell", label: "Shell 命令" },
  file_read: { code: "file_read", label: "文件读取与检索" },
  file_edit: { code: "file_edit", label: "文件编辑与写入" },
  mcp: { code: "mcp", label: "MCP 工具调用" },
  delegate: { code: "delegate", label: "跨 Bot 委派" },
  subagent: { code: "subagent", label: "原生子代理" },
  browser: { code: "browser", label: "浏览器操控" },
  computer: { code: "computer", label: "桌面操控" },
  mobile: { code: "mobile", label: "移动设备操控" },
  approval_wait: { code: "approval_wait", label: "L2 审批等待", isWait: true },
  other: { code: "other", label: "其他协议工具" },
};

export function filterObservatoryRecentRuns(
  runs: readonly ObservatoryRecentRun[],
  opts: { filter: ObservatoryRecentRunFilter; botId?: string },
): ObservatoryRecentRun[] {
  const targetBotId = opts.botId?.trim() || "";
  return runs.filter((run) => {
    if (targetBotId && !run.bots.some((b) => b.botId === targetBotId)) {
      return false;
    }
    if (opts.filter === "delegation") {
      return run.hasDelegation || run.delegationCount > 0 || run.bots.length > 1;
    }
    if (opts.filter === "rollover") {
      return run.hasRollover || run.rolloverCount > 0;
    }
    if (opts.filter === "abnormal") {
      return (
        run.isAbnormal ||
        run.status === "failed" ||
        run.status === "cancelled" ||
        run.status === "interrupted_unknown"
      );
    }
    return true;
  });
}

export function formatRatioPercent(ratio: number, totalInput?: number, totalCached?: number): number {
  if (!Number.isFinite(ratio) || ratio < 0) return 0;
  if (ratio > 1 && typeof totalInput === "number" && typeof totalCached === "number") {
    return computeCacheHitPercent(totalInput, totalCached);
  }
  return Math.max(0, Math.min(100, Number((ratio * 100).toFixed(1))));
}

export function formatErrorRate(errorRate: number): string {
  if (!Number.isFinite(errorRate) || errorRate <= 0) return "0%";
  const pct = Math.min(100, errorRate * 100);
  if (pct < 0.1) return "<0.1%";
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function formatDayAxisLabel(dateStr: string): string {
  const match = /^\d{4}-(\d{2}-\d{2})$/.exec(dateStr.trim());
  return match?.[1] ?? dateStr;
}

export function getRunStatusDisplay(run: ObservatoryRecentRun): {
  dotClass: "online" | "running" | "warn" | "offline" | "danger";
  label: string;
  abnormalPill: string | null;
  abnormalBadgeClass: string;
} {
  if (run.status === "failed") {
    return {
      dotClass: "danger",
      label: "失败",
      abnormalPill: "failed",
      abnormalBadgeClass: "ui-badge-danger",
    };
  }
  if (run.status === "cancelled") {
    return {
      dotClass: "warn",
      label: "已取消",
      abnormalPill: "cancelled",
      abnormalBadgeClass: "ui-badge-warn",
    };
  }
  if (run.status === "interrupted_unknown") {
    return {
      dotClass: "danger",
      label: "异常中断",
      abnormalPill: "interrupted",
      abnormalBadgeClass: "ui-badge-danger",
    };
  }
  const meta = getSessionStatusMeta(run.status);
  return {
    dotClass: meta.dotClass,
    label: meta.label,
    abnormalPill: run.isAbnormal ? meta.shortLabel : null,
    abnormalBadgeClass: run.isAbnormal ? "ui-badge-warn" : meta.badgeClass,
  };
}

export function getMemoryNoopRateBadgeMeta(
  noopRate: number,
  totalRuns: number,
): { label: string; badgeClass: string; warningText: string | null } {
  const safeRate = Number.isFinite(noopRate) ? Math.max(0, Math.min(1, noopRate)) : 0;
  const pct = Math.round(safeRate * 100);
  if (totalRuns <= 0) {
    return { label: "—", badgeClass: "", warningText: null };
  }
  if (safeRate >= 0.7) {
    return { label: `${pct}%`, badgeClass: "ui-badge-ok", warningText: null };
  }
  if (safeRate < 0.5) {
    return {
      label: `${pct}%`,
      badgeClass: "ui-badge-warn",
      warningText: "NOOP 率偏低（<50%），注意防范日记化漂移",
    };
  }
  return { label: `${pct}%`, badgeClass: "", warningText: null };
}

export function getConsolidationStatusMeta(run: MemoryConsolidationRunRecord): {
  label: string;
  badgeClass: string;
} {
  const detail: MemoryConsolidationDetailStatus =
    run.detailStatus ??
    (run.status === "noop"
      ? "noop"
      : run.status === "skipped"
        ? "skipped_offline"
        : run.status === "succeeded"
          ? run.errorMessage?.startsWith("partial:")
            ? "partial"
            : "applied"
          : run.errorMessage?.startsWith("timeout:")
            ? "timeout"
            : "error");
  switch (detail) {
    case "noop":
      return { label: "NOOP", badgeClass: "" };
    case "applied":
      return { label: "已应用", badgeClass: "ui-badge-ok" };
    case "partial":
      return { label: "部分应用", badgeClass: "ui-badge-warn" };
    case "skipped_offline":
      return { label: "节点离线跳过", badgeClass: "" };
    case "timeout":
      return { label: "超时熔断", badgeClass: "ui-badge-warn" };
    default:
      return { label: "失败", badgeClass: "ui-badge-danger" };
  }
}

export function formatConsolidationOpsSummary(run: MemoryConsolidationRunRecord): string {
  if (!run.ops || run.ops.length === 0) {
    return run.errorMessage ? run.errorMessage.slice(0, 80) : "0 ops";
  }
  const counts = { upsert: 0, update: 0, delete: 0, promote: 0 };
  for (const op of run.ops) {
    if (op.op === "upsert") {
      if (op.reason?.startsWith("[update]")) counts.update += 1;
      else counts.upsert += 1;
    } else if (op.op === "delete") {
      counts.delete += 1;
    } else if (op.op === "promote") {
      counts.promote += 1;
    }
  }
  const parts: string[] = [];
  if (counts.upsert > 0) parts.push(`${counts.upsert} upsert`);
  if (counts.update > 0) parts.push(`${counts.update} update`);
  if (counts.delete > 0) parts.push(`${counts.delete} delete`);
  if (counts.promote > 0) parts.push(`${counts.promote} promote`);
  return parts.join(" · ") || `${run.opCount} ops`;
}
