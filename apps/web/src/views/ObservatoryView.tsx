import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Bot,
  Check,
  Clock,
  DollarSign,
  Download,
  Globe,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  createCostBudget,
  deleteCostBudget,
  distillSessionTrajectory,
  fetchCostBudgetsStatus,
  fetchMemoryConsolidations,
  fetchObservatory,
  fetchObservatoryAnomalies,
  formatDraftReviewFeedback,
  formatPlatformShort,
  hubFetch,
  runMemoryGc,
  scanObservatoryAnomalies,
  updateCostBudget,
  updateObservatoryAnomalyStatus,
  type AgentAnomalyKind,
  type AgentAnomalyRecord,
  type AgentAnomalySeverity,
  type AgentAnomalyStatus,
  type AgentAnomalySummary,
  type BotSummary,
  type CostBudgetAction,
  type CostBudgetScopeType,
  type CostBudgetStatusResponse,
  type CostBudgetWindow,
  type CronJobRecord,
  type DraftReviewResponse,
  type KnowledgeRevertResult,
  type MemoryConsolidationDetailStatus,
  type MemoryConsolidationRunRecord,
  type MemoryConsolidationSummary,
  type MemoryGcResponse,
  type ObservatoryBotUsage,
  type ObservatoryCategoryLatency,
  type ObservatoryDailyUsage,
  type ObservatoryLatencyCategory,
  type ObservatoryOverview,
  type ObservatoryRange,
  type ObservatoryRecentRun,
  type SessionSummary,
  type SkillDraftRecord,
} from "../lib/api.js";
import { computeCacheHitPercent } from "../lib/chat-stream.js";
import { macDragRegionProps } from "../lib/platform.js";
import {
  formatDurationHuman,
  formatLocalDateTimeCompact,
  formatRelativeTime,
  formatRolloverBadge,
  formatSessionFallbackTitle,
  formatTokenCompact,
  getSessionStatusMeta,
  sanitizeSessionTitle,
} from "../lib/rollover-chains.js";
import "../styles/views-v2.css";
import { useConfirm } from "../components/ConfirmDialog.js";
import { CronStudioPanel } from "../components/CronStudioPanel.js";
import { FederationDashboardPanel } from "../components/FederationDashboardPanel.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";
import { describeCronExpression } from "./BotHubView.js";

type ObservatorySubTab = "usage" | "anomalies" | "federation" | "cron" | "drafts";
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

function resolveWindowHoursForRange(range: ObservatoryWindowRange): number {
  if (range === "today") return 24;
  if (range === "30d") return 720;
  return 168;
}

function getAnomalySeverityMeta(severity: AgentAnomalySeverity): {
  label: string;
  badgeClass: string;
} {
  if (severity === "critical") return { label: "严重", badgeClass: "ui-badge-danger" };
  if (severity === "warning") return { label: "告警", badgeClass: "ui-badge-warn" };
  return { label: "提示", badgeClass: "ui-badge-accent" };
}

function getAnomalyStatusMeta(status: AgentAnomalyStatus): {
  label: string;
  badgeClass: string;
} {
  if (status === "open") return { label: "待处理", badgeClass: "ui-badge-danger" };
  if (status === "acknowledged") return { label: "已确认", badgeClass: "ui-badge-warn" };
  if (status === "resolved") return { label: "已解决", badgeClass: "ui-badge-ok" };
  return { label: "已忽略", badgeClass: "" };
}

function formatEvidenceValue(value: unknown): string {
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

function formatRatioPercent(ratio: number, totalInput?: number, totalCached?: number): number {
  if (!Number.isFinite(ratio) || ratio < 0) return 0;
  if (ratio > 1 && typeof totalInput === "number" && typeof totalCached === "number") {
    return computeCacheHitPercent(totalInput, totalCached);
  }
  return Math.max(0, Math.min(100, Number((ratio * 100).toFixed(1))));
}

function formatErrorRate(errorRate: number): string {
  if (!Number.isFinite(errorRate) || errorRate <= 0) return "0%";
  const pct = Math.min(100, errorRate * 100);
  if (pct < 0.1) return "<0.1%";
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function formatDayAxisLabel(dateStr: string): string {
  const match = /^\d{4}-(\d{2}-\d{2})$/.exec(dateStr.trim());
  return match?.[1] ?? dateStr;
}

function getRunStatusDisplay(run: ObservatoryRecentRun): {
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

function getConsolidationStatusMeta(run: MemoryConsolidationRunRecord): {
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

function formatConsolidationOpsSummary(run: MemoryConsolidationRunRecord): string {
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

export interface ObservatoryViewProps {
  hubUrl: string;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  bots: BotSummary[];
  /** Optional live sessions list for per-node running workload count. */
  sessions?: SessionSummary[];
  /** Optional active theme for MarkdownRenderer inside Knowledge Draft cards. */
  theme?: "light" | "dark";
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  /** Optional callback invoked when opening a session (e.g. Cron dry-run). */
  onOpenSession?: (sessionId: string) => void;
  /** Optional callback to open a session AND automatically reveal the RightInspector trace tab. */
  onOpenSessionWithTrace?: (sessionId: string) => void;
  /** Optional initial sub-tab (defaults to "usage"). */
  initialSubTab?: ObservatorySubTab;
  onRefresh: () => void;
}

export function ObservatoryView({
  hubUrl,
  overview,
  drafts,
  cronJobs,
  bots,
  sessions,
  theme = "light",
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenSession,
  onOpenSessionWithTrace,
  initialSubTab = "usage",
  onRefresh,
}: ObservatoryViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [subTab, setSubTab] = useState<ObservatorySubTab>(initialSubTab);
  const [range, setRange] = useState<ObservatoryWindowRange>("7d");
  const [dailyMode, setDailyMode] = useState<DailyChartMode>("net");
  const [hoveredDay, setHoveredDay] = useState<ObservatoryDailyUsage | null>(null);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [runFilter, setRunFilter] = useState<ObservatoryRecentRunFilter>("all");

  const [windowedOverviewState, setWindowedOverviewState] = useState<{
    range: ObservatoryWindowRange;
    data: ObservatoryOverview;
  } | null>(null);
  const [loadingWindow, setLoadingWindow] = useState(false);
  const [pricingRates, setPricingRates] = useState<ObservatoryPricingRates>(() =>
    loadObservatoryPricingRates(),
  );
  const [rateDraft, setRateDraft] = useState<ObservatoryPricingRates>(() =>
    loadObservatoryPricingRates(),
  );
  const [ratePopoverOpen, setRatePopoverOpen] = useState(false);
  const fetchedForHubRef = useRef<{ hubUrl: string; fetched: boolean }>({
    hubUrl,
    fetched: false,
  });
  const overviewHydratedRef = useRef<boolean>(overview !== null);
  overviewHydratedRef.current = overview !== null;
  const prevOverviewPropRef = useRef<ObservatoryOverview | null>(overview);

  const overviewAbortRef = useRef<AbortController | null>(null);
  const overviewSeqRef = useRef(0);
  const anomaliesAbortRef = useRef<AbortController | null>(null);
  const anomaliesSeqRef = useRef(0);
  const budgetsAbortRef = useRef<AbortController | null>(null);
  const budgetsSeqRef = useRef(0);
  const consolidationsAbortRef = useRef<AbortController | null>(null);
  const consolidationsSeqRef = useRef(0);

  const [compacting, setCompacting] = useState(false);
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null);

  // Memory Consolidation Telemetry & GC state
  const [consolidationRuns, setConsolidationRuns] = useState<MemoryConsolidationRunRecord[]>([]);
  const [consolidationSummary, setConsolidationSummary] =
    useState<MemoryConsolidationSummary | null>(null);
  const [consolidationUnsupported, setConsolidationUnsupported] = useState(false);
  const [loadingConsolidations, setLoadingConsolidations] = useState(false);
  const [consolidationsError, setConsolidationsError] = useState<string | null>(null);
  const [runningMemoryGc, setRunningMemoryGc] = useState(false);
  const [lastMemoryGcResult, setLastMemoryGcResult] = useState<MemoryGcResponse | null>(null);
  const [revertingCommitSha, setRevertingCommitSha] = useState<string | null>(null);
  const [confirmRevertSha, setConfirmRevertSha] = useState<string | null>(null);

  const loadConsolidations = useCallback(async () => {
    consolidationsAbortRef.current?.abort();
    const ac = new AbortController();
    consolidationsAbortRef.current = ac;
    const seq = ++consolidationsSeqRef.current;
    setLoadingConsolidations(true);
    setConsolidationsError(null);
    try {
      const res = await fetchMemoryConsolidations(hubUrl, { limit: 20, signal: ac.signal });
      if (ac.signal.aborted || seq !== consolidationsSeqRef.current) return;
      setConsolidationRuns(res.runs);
      setConsolidationSummary(res.summary);
      setConsolidationUnsupported(Boolean(res.unsupported));
    } catch (err) {
      if (
        ac.signal.aborted ||
        seq !== consolidationsSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : "加载记忆整合记录失败";
      if (!/\b404\b/.test(msg)) {
        setConsolidationsError(msg);
      }
    } finally {
      if (!ac.signal.aborted && seq === consolidationsSeqRef.current) {
        setLoadingConsolidations(false);
      }
    }
  }, [hubUrl]);

  useEffect(() => {
    void loadConsolidations();
    return () => {
      consolidationsAbortRef.current?.abort();
      consolidationsAbortRef.current = null;
      consolidationsSeqRef.current += 1;
    };
  }, [loadConsolidations]);

  const handleRunMemoryGc = async (dryRun = false) => {
    setRunningMemoryGc(true);
    try {
      const res = await runMemoryGc(hubUrl, { dryRun });
      setLastMemoryGcResult(res);
      const prefix = dryRun ? "记忆 GC 预检完成" : "记忆 GC 执行完成";
      toast.success(
        `${prefix}：过期清理 ${res.expiredRemoved.length} 条 · 陈旧标记 ${res.staleFlagged.length} 条 · 可晋升候选 ${res.promotionCandidates.length} 条`,
      );
      if (!dryRun) {
        onRefresh();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "执行记忆 GC 失败");
    } finally {
      setRunningMemoryGc(false);
    }
  };

  const handleRevertConsolidationCommit = async (commitOid: string) => {
    const shortSha = commitOid.slice(0, 7);
    setConfirmRevertSha(null);
    setRevertingCommitSha(commitOid);
    try {
      const res = await hubFetch<KnowledgeRevertResult>(hubUrl, "/api/v1/knowledge/revert", {
        method: "POST",
        body: JSON.stringify({ sha: commitOid }),
      });
      toast.success(`已回滚提交 ${shortSha} → 新提交 ${res.newCommitSha.slice(0, 7)}`);
      await loadConsolidations();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `回滚提交 ${shortSha} 失败`);
    } finally {
      setRevertingCommitSha((cur) => (cur === commitOid ? null : cur));
    }
  };

  const recurringCrons = useMemo(() => filterCronJobsByScope(cronJobs, "recurring"), [cronJobs]);
  const activeOnceWakeups = useMemo(() => filterCronJobsByScope(cronJobs, "once"), [cronJobs]);

  // AgentOps Anomalies state
  const [anomalies, setAnomalies] = useState<AgentAnomalyRecord[]>([]);
  const [anomalySummary, setAnomalySummary] = useState<AgentAnomalySummary | null>(null);
  const [loadingAnomalies, setLoadingAnomalies] = useState(false);
  const [scanningAnomalies, setScanningAnomalies] = useState(false);
  const [busyAnomalyId, setBusyAnomalyId] = useState<string | null>(null);
  const [distillingAnomalyId, setDistillingAnomalyId] = useState<string | null>(null);
  const [anomalyStatusFilter, setAnomalyStatusFilter] = useState<AgentAnomalyStatus | "all">("open");
  const [anomalySeverityFilter, setAnomalySeverityFilter] = useState<AgentAnomalySeverity | "all">("all");
  const [anomalyKindFilter, setAnomalyKindFilter] = useState<AgentAnomalyKind | "all">("all");

  // USD Cost Budgets state
  const [budgetStatus, setBudgetStatus] = useState<CostBudgetStatusResponse | null>(null);
  const [loadingBudgets, setLoadingBudgets] = useState(false);
  const [budgetsError, setBudgetsError] = useState<string | null>(null);
  const [showNewBudgetForm, setShowNewBudgetForm] = useState(false);
  const [newBudgetScope, setNewBudgetScope] = useState<CostBudgetScopeType>("global");
  const [newBudgetScopeId, setNewBudgetScopeId] = useState("");
  const [newBudgetWindow, setNewBudgetWindow] = useState<CostBudgetWindow>("daily");
  const [newBudgetSoftUsd, setNewBudgetSoftUsd] = useState("5");
  const [newBudgetHardUsd, setNewBudgetHardUsd] = useState("20");
  const [newBudgetAction, setNewBudgetAction] = useState<CostBudgetAction>("warn");
  const [savingBudget, setSavingBudget] = useState(false);
  const [busyBudgetIds, setBusyBudgetIds] = useState<Set<string>>(() => new Set());
  const busyBudgetIdsRef = useRef<Set<string>>(new Set());

  const loadBudgets = useCallback(async () => {
    budgetsAbortRef.current?.abort();
    const ac = new AbortController();
    budgetsAbortRef.current = ac;
    const seq = ++budgetsSeqRef.current;
    setLoadingBudgets(true);
    setBudgetsError(null);
    try {
      const res = await fetchCostBudgetsStatus(hubUrl, { signal: ac.signal });
      if (ac.signal.aborted || seq !== budgetsSeqRef.current) return;
      setBudgetStatus(res);
    } catch (err) {
      if (
        ac.signal.aborted ||
        seq !== budgetsSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : "加载费用预算状态失败";
      if (!/\b404\b/.test(msg)) {
        setBudgetsError(msg);
      }
    } finally {
      if (!ac.signal.aborted && seq === budgetsSeqRef.current) {
        setLoadingBudgets(false);
      }
    }
  }, [hubUrl]);

  useEffect(() => {
    void loadBudgets();
    return () => {
      budgetsAbortRef.current?.abort();
      budgetsAbortRef.current = null;
      budgetsSeqRef.current += 1;
    };
  }, [loadBudgets]);

  const handleCreateBudget = async () => {
    const validated = validateBudgetUsdInputs(newBudgetSoftUsd, newBudgetHardUsd);
    if (!validated.ok) {
      toast.error(validated.error);
      return;
    }
    if (newBudgetScope !== "global" && !newBudgetScopeId.trim()) {
      toast.error("请选择预算作用对象");
      return;
    }
    setSavingBudget(true);
    try {
      await createCostBudget(hubUrl, {
        scopeType: newBudgetScope,
        ...(newBudgetScope !== "global" ? { scopeId: newBudgetScopeId.trim() } : {}),
        window: newBudgetWindow,
        ...(validated.softWarnUsd !== null ? { softWarnUsd: validated.softWarnUsd } : {}),
        ...(validated.hardLimitUsd !== null ? { hardLimitUsd: validated.hardLimitUsd } : {}),
        action: newBudgetAction,
        enabled: true,
      });
      toast.success("已创建 USD 费用预算守卫");
      setShowNewBudgetForm(false);
      await loadBudgets();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建预算失败");
    } finally {
      setSavingBudget(false);
    }
  };

  const runWithBudgetLock = async (budgetId: string, fn: () => Promise<void>) => {
    if (busyBudgetIdsRef.current.has(budgetId)) return;
    busyBudgetIdsRef.current.add(budgetId);
    setBusyBudgetIds(new Set(busyBudgetIdsRef.current));
    try {
      await fn();
    } finally {
      busyBudgetIdsRef.current.delete(budgetId);
      setBusyBudgetIds(new Set(busyBudgetIdsRef.current));
    }
  };

  const handleToggleBudget = async (budgetId: string, enabled: boolean) => {
    await runWithBudgetLock(budgetId, async () => {
      try {
        await updateCostBudget(hubUrl, budgetId, { enabled });
        await loadBudgets();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新预算状态失败");
      }
    });
  };

  const handleDeleteBudget = async (budgetId: string, label?: string) => {
    await runWithBudgetLock(budgetId, async () => {
      const ok = await confirm({
        title: `删除费用预算规则${label ? `「${label}」` : ""}？`,
        description: "删除后将不再对该作用域执行软预警或硬上限拦截，此操作不可撤销。",
        confirmLabel: "确认删除",
        variant: "danger",
      });
      if (!ok) return;
      try {
        await deleteCostBudget(hubUrl, budgetId);
        toast.success("已删除预算规则");
        await loadBudgets();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除预算失败");
      }
    });
  };

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const loadAnomalies = useCallback(async () => {
    anomaliesAbortRef.current?.abort();
    const ac = new AbortController();
    anomaliesAbortRef.current = ac;
    const seq = ++anomaliesSeqRef.current;
    setLoadingAnomalies(true);
    try {
      const res = await fetchObservatoryAnomalies(hubUrl, {
        status: anomalyStatusFilter,
        ...(anomalySeverityFilter !== "all" ? { severity: anomalySeverityFilter } : {}),
        ...(anomalyKindFilter !== "all" ? { kind: anomalyKindFilter } : {}),
        ...(selectedBotId ? { botId: selectedBotId } : {}),
        windowHours: resolveWindowHoursForRange(range),
        limit: 100,
        signal: ac.signal,
      });
      if (ac.signal.aborted || seq !== anomaliesSeqRef.current) return;
      setAnomalies(res.anomalies);
      setAnomalySummary(res.summary);
    } catch (err) {
      if (ac.signal.aborted || seq !== anomaliesSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "加载 AgentOps 异常诊断失败");
    } finally {
      if (!ac.signal.aborted && seq === anomaliesSeqRef.current) {
        setLoadingAnomalies(false);
      }
    }
  }, [hubUrl, range, selectedBotId, anomalyStatusFilter, anomalySeverityFilter, anomalyKindFilter]);

  useEffect(() => {
    if (subTab !== "anomalies") return;
    void loadAnomalies();
    return () => {
      anomaliesAbortRef.current?.abort();
      anomaliesAbortRef.current = null;
      anomaliesSeqRef.current += 1;
    };
  }, [subTab, loadAnomalies]);

  const loadWindowedOverview = useCallback(async () => {
    overviewAbortRef.current?.abort();
    const ac = new AbortController();
    overviewAbortRef.current = ac;
    const seq = ++overviewSeqRef.current;
    const targetRange = range;
    fetchedForHubRef.current = { hubUrl, fetched: true };
    setLoadingWindow(true);
    try {
      const res = await fetchObservatory(hubUrl, { range: targetRange, signal: ac.signal });
      if (ac.signal.aborted || seq !== overviewSeqRef.current) return;
      setWindowedOverviewState({ range: targetRange, data: res });
    } catch (err) {
      if (ac.signal.aborted || seq !== overviewSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "加载观测遥测数据失败");
    } finally {
      if (!ac.signal.aborted && seq === overviewSeqRef.current) {
        setLoadingWindow(false);
      }
    }
  }, [hubUrl, range]);

  // Keep parent `7d` overview prop updates fresh instead of permanently shadowed by stale windowedOverview
  useEffect(() => {
    if (prevOverviewPropRef.current !== overview) {
      prevOverviewPropRef.current = overview;
      if (overview && range === "7d") {
        setWindowedOverviewState((cur) => (cur && cur.range === "7d" ? null : cur));
      }
    }
  }, [overview, range]);

  useEffect(() => {
    if (fetchedForHubRef.current.hubUrl !== hubUrl) {
      fetchedForHubRef.current = { hubUrl, fetched: false };
      setWindowedOverviewState(null);
    }
    setHoveredDay(null);
    if (
      shouldSkipInitialObservatoryFetch({
        range,
        hasHydratedOverview: overviewHydratedRef.current,
        hasFetchedForCurrentHub: fetchedForHubRef.current.fetched,
      })
    ) {
      return;
    }
    void loadWindowedOverview();
    return () => {
      overviewAbortRef.current?.abort();
      overviewAbortRef.current = null;
      overviewSeqRef.current += 1;
    };
  }, [hubUrl, range, loadWindowedOverview]);

  const activeOverview =
    windowedOverviewState && windowedOverviewState.range === range
      ? windowedOverviewState.data
      : range === "7d"
        ? overview
        : (windowedOverviewState?.data ?? overview);

  async function handleManualRefresh() {
    onRefresh();
    await Promise.all([
      loadWindowedOverview(),
      loadConsolidations(),
      ...(subTab === "anomalies" ? [loadAnomalies()] : []),
    ]);
  }

  async function handleScanAnomalies() {
    setScanningAnomalies(true);
    try {
      const res = await scanObservatoryAnomalies(hubUrl, {
        windowHours: resolveWindowHoursForRange(range),
        ...(selectedBotId ? { botId: selectedBotId } : {}),
      });
      toast.success(
        `扫描完成：检查 ${res.scannedSessions} 个会话，新增 ${res.created.length} 条、更新 ${res.updated.length} 条、自动恢复 ${res.autoResolved.length} 条`,
      );
      await loadAnomalies();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "执行异常扫描失败");
    } finally {
      setScanningAnomalies(false);
    }
  }

  async function handleAnomalyStatusChange(anomalyId: string, status: AgentAnomalyStatus) {
    setBusyAnomalyId(anomalyId);
    try {
      await updateObservatoryAnomalyStatus(hubUrl, anomalyId, status);
      const labels: Record<AgentAnomalyStatus, string> = {
        open: "已重新打开异常",
        acknowledged: "已确认该异常",
        resolved: "已标记为已解决",
        dismissed: "已忽略该异常",
      };
      toast.success(labels[status]);
      await loadAnomalies();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新异常状态失败");
    } finally {
      setBusyAnomalyId((cur) => (cur === anomalyId ? null : cur));
    }
  }

  async function handleDistillAnomalyTrajectory(anomaly: AgentAnomalyRecord) {
    setDistillingAnomalyId(anomaly.id);
    try {
      const res = await distillSessionTrajectory(hubUrl, anomaly.sessionId, {
        anomalyId: anomaly.id,
      });
      if (res.createdDrafts.length > 0) {
        toast.success(
          `已从会话轨迹提炼 ${res.createdDrafts.length} 条防坑 Skill 草案，待你审批后才会写入知识库`,
        );
        onRefresh();
      } else if (res.skipped.some((s) => s.reason === "duplicate_pending_draft")) {
        toast.info("检测到相似待审草案（Jaccard >= 0.45 去重），已跳过重复生成");
      } else {
        toast.info("该会话尚未形成完整的「报错 -> 修复恢复」轨迹闭环，暂未生成草案");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "轨迹蒸馏失败");
    } finally {
      setDistillingAnomalyId((cur) => (cur === anomaly.id ? null : cur));
    }
  }

  async function handleReviewDraft(
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) {
    setBusyDraftId(draftId);
    try {
      const res = await hubFetch<DraftReviewResponse>(
        hubUrl,
        `/api/v1/drafts/${encodeURIComponent(draftId)}/review`,
        {
          method: "POST",
          body: JSON.stringify({ approve, ...(scope ? { scope } : {}) }),
        },
      );
      const feedback = formatDraftReviewFeedback({ approve, requestedScope: scope, res });
      if (feedback.variant === "warning") {
        toast.warning(feedback.message);
      } else {
        toast.success(feedback.message);
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审核失败");
    } finally {
      setBusyDraftId((cur) => (cur === draftId ? null : cur));
    }
  }

  async function handleCompactCold() {
    setCompacting(true);
    try {
      const res = await hubFetch<{ compacted: number }>(hubUrl, "/api/v1/observatory/compact", {
        method: "POST",
        body: JSON.stringify({ olderThanDays: 30 }),
      });
      toast.success(`冷数据压实完成：压缩 ${res.compacted} 条历史 tool_result`);
      await handleManualRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "压实失败");
    } finally {
      setCompacting(false);
    }
  }

  // Objective telemetry derived data
  const totalInput = activeOverview?.tokens.totalInput ?? 0;
  const totalCached = activeOverview?.tokens.totalCached ?? 0;
  const totalOutput = activeOverview?.tokens.totalOutput ?? 0;
  const uncachedInput =
    typeof activeOverview?.tokens.uncachedInput === "number"
      ? activeOverview.tokens.uncachedInput
      : Math.max(0, totalInput - totalCached);
  const safeCacheHitPct = activeOverview
    ? formatRatioPercent(activeOverview.tokens.cacheHitRatio, totalInput, totalCached)
    : 0;
  const estimatedUsdSpend = useMemo(
    () =>
      estimateObservatoryUsdSpend(
        { uncachedInput, cachedInput: totalCached, output: totalOutput },
        pricingRates,
      ),
    [uncachedInput, totalCached, totalOutput, pricingRates],
  );

  const handleExportUsageCsv = useCallback(() => {
    const csv = buildObservatoryUsageCsv({
      range,
      dailyUsage: activeOverview?.dailyUsage ?? [],
      byBot: activeOverview?.byBot ?? [],
      rates: pricingRates,
    });
    const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = `nous-observatory-usage-${range}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast.success("已导出用量统计 CSV");
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 4_000);
    }
  }, [range, activeOverview?.dailyUsage, activeOverview?.byBot, pricingRates]);

  const dailyUsage: ObservatoryDailyUsage[] = activeOverview?.dailyUsage ?? [];
  const byBot: ObservatoryBotUsage[] = activeOverview?.byBot ?? [];
  const allRecentRuns: ObservatoryRecentRun[] = activeOverview?.recentRuns ?? [];
  const categoryLatencies: ObservatoryCategoryLatency[] =
    activeOverview?.toolLatencyByCategory ?? [];
  const nodeList = activeOverview?.nodes ?? [];

  const maxDayTotal = useMemo(() => {
    let maxVal = 0;
    for (const d of dailyUsage) {
      const uncached = safeNonNegFinite(d.uncachedInput);
      const cached = safeNonNegFinite(d.cachedInput);
      const output = safeNonNegFinite(d.output);
      const val = dailyMode === "net" ? uncached + output : cached + uncached + output;
      if (val > maxVal) maxVal = val;
    }
    return Math.max(1, maxVal);
  }, [dailyUsage, dailyMode]);

  const totalBotUncached = useMemo(
    () => byBot.reduce((acc, b) => acc + safeNonNegFinite(b.uncachedInput), 0),
    [byBot],
  );
  const maxBotUncached = useMemo(
    () => Math.max(1, ...byBot.map((b) => safeNonNegFinite(b.uncachedInput))),
    [byBot],
  );

  // Clear selectedBotId if it disappears across Hub switches (keep if present in bots or runs)
  const selectedBotName = useMemo(() => {
    if (!selectedBotId) return null;
    return (
      byBot.find((b) => b.botId === selectedBotId)?.name ??
      botById.get(selectedBotId)?.name ??
      selectedBotId
    );
  }, [selectedBotId, byBot, botById]);

  const filteredRecentRuns = useMemo(
    () => filterObservatoryRecentRuns(allRecentRuns, { filter: runFilter, botId: selectedBotId }),
    [allRecentRuns, runFilter, selectedBotId],
  );

  const totalCategoryCalls = useMemo(
    () => categoryLatencies.reduce((acc, c) => acc + c.calls, 0),
    [categoryLatencies],
  );

  const botsCountByNode = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of bots) {
      map.set(b.defaultNodeId, (map.get(b.defaultNodeId) ?? 0) + 1);
    }
    return map;
  }, [bots]);

  const runningCountByNode = useMemo(() => {
    const map = new Map<string, number>();
    if (sessions && sessions.length > 0) {
      for (const s of sessions) {
        if (
          s.status === "running" ||
          s.status === "checkpointing" ||
          s.status === "awaiting_approval"
        ) {
          map.set(s.nodeId, (map.get(s.nodeId) ?? 0) + 1);
        }
      }
    }
    return map;
  }, [sessions]);

  const onlineNodeCount = useMemo(
    () => nodeList.filter((n) => n.status === "online").length,
    [nodeList],
  );

  const activeJobsCount = useMemo(() => {
    const byState = activeOverview?.jobs.byState ?? {};
    return (
      (byState.running ?? 0) +
      (byState.queued ?? 0) +
      (byState.waiting_approval ?? 0) +
      (byState.checkpointing ?? 0)
    );
  }, [activeOverview?.jobs.byState]);

  const proposedDraftCount = useMemo(
    () => drafts.filter((d) => d.status === "proposed").length,
    [drafts],
  );

  const openAnomalyCount = anomalySummary?.open ?? 0;

  const openRunSession = useCallback(
    (run: ObservatoryRecentRun) => {
      const targetId = run.latestSessionId || run.rootSessionId;
      if (!targetId) return;
      if (onOpenSessionWithTrace) {
        onOpenSessionWithTrace(targetId);
      } else {
        onOpenSession?.(targetId);
      }
    },
    [onOpenSessionWithTrace, onOpenSession],
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar with Global Time-Window Selector (FE-P1-3) */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <Activity size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            运行观测
          </h1>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          <div
            className="nous-segmented"
            role="radiogroup"
            aria-label="全局时间窗筛选"
            data-testid="observatory-range-selector"
          >
            {OBSERVATORY_TIME_RANGES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={range === opt.id}
                className="nous-segmented-item"
                data-active={range === opt.id}
                onClick={() => setRange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="ui-btn ui-btn-sm"
            onClick={() => void handleManualRefresh()}
            disabled={loadingWindow}
            title="刷新观测遥测数据"
            aria-label="刷新观测遥测数据"
          >
            <RefreshCw size={13} className={loadingWindow ? "animate-spin" : ""} />
            <span className="nous-topbar-btn-label">刷新</span>
          </button>
        </div>
      </header>

      {/* 3 Sub-Tabs Strip: 用量与运行 | 定时任务 (N) | 知识提案 (N) */}
      <div
        style={{
          padding: "0 20px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <div className="v2-obs-tabs-inner">
        <Tabs.Root
          value={subTab}
          activationMode="manual"
          onValueChange={(v) => setSubTab(v as ObservatorySubTab)}
        >
          <div className="nous-scroll-tabs-wrap">
            <Tabs.List className="nous-scroll-tabs">
              {(
                [
                  { id: "usage", label: "用量与运行", icon: Activity, badge: null, badgeClass: "ui-badge-warn" },
                  {
                    id: "anomalies",
                    label: "AgentOps 异常诊断",
                    icon: AlertTriangle,
                    badge: openAnomalyCount > 0 ? `${openAnomalyCount} 待处理` : null,
                    badgeClass:
                      (anomalySummary?.openBySeverity?.critical ?? 0) > 0
                        ? "ui-badge-danger"
                        : "ui-badge-warn",
                  },
                  {
                    id: "federation",
                    label: "跨 Hub 联邦",
                    icon: Globe,
                    badge: null,
                    badgeClass: "ui-badge-info",
                  },
                  {
                    id: "cron",
                    label: `定时任务 (${recurringCrons.length})`,
                    icon: Clock,
                    badge: activeOnceWakeups.length > 0 ? `+${activeOnceWakeups.length} 唤醒` : null,
                    badgeClass: "ui-badge-info",
                  },
                  {
                    id: "drafts",
                    label: `知识提案 (${drafts.length})`,
                    icon: Sparkles,
                    badge: proposedDraftCount > 0 ? `${proposedDraftCount} 待审` : null,
                    badgeClass: "ui-badge-warn",
                  },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <Tabs.Trigger
                    key={item.id}
                    value={item.id}
                    data-testid={`observatory-tab-${item.id}`}
                    className="nous-touch-target"
                    style={{
                      border: "none",
                      borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                      background: "transparent",
                      padding: "8px 12px 9px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 13,
                      fontWeight: active ? 600 : 500,
                      color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    <Icon size={14} />
                    <span>{item.label}</span>
                    {item.badge && (
                      <span
                        className={`ui-badge ${item.badgeClass}`}
                        style={{ padding: "1px 6px", fontSize: 10.5 }}
                      >
                        {item.badge}
                      </span>
                    )}
                  </Tabs.Trigger>
                );
              })}
            </Tabs.List>
          </div>
        </Tabs.Root>
        </div>
      </div>

      {/* Sub-Tab Body */}
      <div className="v2-obs-scroll">
        <div className="v2-obs-container">
          {subTab === "usage" && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "var(--v2-section-gap)",
                opacity: loadingWindow ? 0.78 : 1,
                transition: "opacity 140ms ease",
              }}
            >
              {/* Module 1 — Row 1 (2-Column): Token 用量与缓存结构 (Left) + 按 Bot 用量分布 (Right) */}
              <div className="v2-obs-grid-2">
                {/* Left Card: Token Usage & Cache Structure + Daily Stacked Bar Chart */}
                <section className="v2-obs-card">
                  <div className="v2-obs-card-head">
                    <h2 className="v2-obs-card-title">Token 用量与缓存结构</h2>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        data-testid="observatory-export-csv-btn"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={handleExportUsageCsv}
                        disabled={dailyUsage.length === 0 && byBot.length === 0}
                        title="导出按日及按 Bot 用量明细（RFC 4180 CSV）"
                      >
                        <Download size={12} />
                        <span>导出 CSV</span>
                      </button>
                      <div
                        className="nous-segmented"
                        role="radiogroup"
                        aria-label="按天柱状图口径切换"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={dailyMode === "net"}
                          className="nous-segmented-item"
                          data-active={dailyMode === "net"}
                          onClick={() => setDailyMode("net")}
                        >
                          净新增 / 输出
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={dailyMode === "gross"}
                          className="nous-segmented-item"
                          data-active={dailyMode === "gross"}
                          onClick={() => setDailyMode("gross")}
                        >
                          含缓存总量
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Crisp Headline Metrics Row (Balanced 4-column KPI strip) */}
                  <div className="v2-obs-kpi-strip">
                    {[
                      {
                        label: "净新增输入",
                        value: formatTokenCompact(uncachedInput),
                        accent: "var(--accent-primary)",
                      },
                      {
                        label: "模型输出",
                        value: formatTokenCompact(totalOutput),
                        accent: "var(--accent-teal)",
                      },
                      {
                        label: "缓存命中率",
                        value: `${safeCacheHitPct}%`,
                        accent: "var(--text-primary)",
                      },
                    ].map((metric) => (
                      <div key={metric.label} style={{ minWidth: 0 }}>
                        <div className="v2-obs-kpi-label">{metric.label}</div>
                        <div className="v2-obs-kpi-value mono" style={{ color: metric.accent }}>
                          {metric.value}
                        </div>
                      </div>
                    ))}
                    <div style={{ minWidth: 0 }} data-testid="observatory-usd-kpi">
                      <div
                        className="v2-obs-kpi-label"
                        style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                      >
                        <span>
                          {typeof activeOverview?.tokens.estimatedCostUsd === "number" &&
                          Number.isFinite(activeOverview.tokens.estimatedCostUsd)
                            ? "预估费用 (USD)"
                            : "参考估算花费"}
                        </span>
                        <Popover.Root
                          open={ratePopoverOpen}
                          onOpenChange={(nextOpen) => {
                            setRatePopoverOpen(nextOpen);
                            if (nextOpen) setRateDraft(pricingRates);
                          }}
                        >
                          <Popover.Trigger asChild>
                            <button
                              type="button"
                              data-testid="observatory-pricing-config-btn"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              style={{ height: 18, width: 18, padding: 0 }}
                              title="配置前端参考估算单价 ($ / 1M Tokens)"
                              aria-label="配置参考估算单价"
                            >
                              <SlidersHorizontal size={11} />
                            </button>
                          </Popover.Trigger>
                          <Popover.Portal>
                            <Popover.Content
                              align="end"
                              sideOffset={6}
                              collisionPadding={{ top: 42, right: 12, bottom: 12, left: 12 }}
                              className="radix-menu nous-popover"
                              style={{
                                width: 256,
                                padding: 12,
                                display: "flex",
                                flexDirection: "column",
                                gap: 8,
                                fontSize: 12,
                              }}
                            >
                              <div style={{ fontWeight: 650 }}>参考估算单价 ($ / 1M Tokens)</div>
                              <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.45 }}>
                                仅用于前端按量估算，不代表实际账单结算金额。
                              </div>
                              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <span>净新增输入</span>
                                <input
                                  type="number"
                                  step="0.1"
                                  min="0"
                                  className="ui-input mono"
                                  style={{ width: 88, height: 24, fontSize: 11.5 }}
                                  value={rateDraft.uncachedInputPerMillionUsd}
                                  onChange={(e) =>
                                    setRateDraft((p) => ({
                                      ...p,
                                      uncachedInputPerMillionUsd: Number(e.target.value),
                                    }))
                                  }
                                />
                              </label>
                              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <span>缓存读取</span>
                                <input
                                  type="number"
                                  step="0.05"
                                  min="0"
                                  className="ui-input mono"
                                  style={{ width: 88, height: 24, fontSize: 11.5 }}
                                  value={rateDraft.cachedInputPerMillionUsd}
                                  onChange={(e) =>
                                    setRateDraft((p) => ({
                                      ...p,
                                      cachedInputPerMillionUsd: Number(e.target.value),
                                    }))
                                  }
                                />
                              </label>
                              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <span>模型输出</span>
                                <input
                                  type="number"
                                  step="0.5"
                                  min="0"
                                  className="ui-input mono"
                                  style={{ width: 88, height: 24, fontSize: 11.5 }}
                                  value={rateDraft.outputPerMillionUsd}
                                  onChange={(e) =>
                                    setRateDraft((p) => ({
                                      ...p,
                                      outputPerMillionUsd: Number(e.target.value),
                                    }))
                                  }
                                />
                              </label>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 4 }}>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-ghost ui-btn-xs"
                                  onClick={() => {
                                    const reset = saveObservatoryPricingRates({
                                      ...DEFAULT_OBSERVATORY_PRICING_RATES,
                                    });
                                    setPricingRates(reset);
                                    setRateDraft(reset);
                                    setRatePopoverOpen(false);
                                    toast.success("已恢复默认参考单价");
                                  }}
                                >
                                  重置默认
                                </button>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-primary ui-btn-xs"
                                  onClick={() => {
                                    const saved = saveObservatoryPricingRates(rateDraft);
                                    setPricingRates(saved);
                                    setRatePopoverOpen(false);
                                    toast.success("已保存估算单价");
                                  }}
                                >
                                  保存
                                </button>
                              </div>
                            </Popover.Content>
                          </Popover.Portal>
                        </Popover.Root>
                      </div>
                      <div
                        className="v2-obs-kpi-value mono"
                        style={{ color: "var(--text-primary)" }}
                        title={
                          typeof activeOverview?.tokens.estimatedCostUsd === "number" &&
                          Number.isFinite(activeOverview.tokens.estimatedCostUsd)
                            ? `Hub 预估 $${Math.max(0, activeOverview.tokens.estimatedCostUsd).toFixed(4)} · 前端参考估算 ${formatEstimatedUsd(estimatedUsdSpend)}（净增 $${pricingRates.uncachedInputPerMillionUsd}/1M · 缓存 $${pricingRates.cachedInputPerMillionUsd}/1M · 输出 $${pricingRates.outputPerMillionUsd}/1M）`
                            : `客户端参考估算：净增 $${pricingRates.uncachedInputPerMillionUsd}/1M · 缓存 $${pricingRates.cachedInputPerMillionUsd}/1M · 输出 $${pricingRates.outputPerMillionUsd}/1M`
                        }
                      >
                        {typeof activeOverview?.tokens.estimatedCostUsd === "number" &&
                        Number.isFinite(activeOverview.tokens.estimatedCostUsd)
                          ? `$${Math.max(0, activeOverview.tokens.estimatedCostUsd).toFixed(4)}`
                          : formatEstimatedUsd(estimatedUsdSpend)}
                      </div>
                    </div>
                  </div>

                  {/* Daily Stacked Bar Chart with Y-Axis Ticks, Dashed Gridlines & Rich Hover Tooltip */}
                  {dailyUsage.length === 0 ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 152,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: "var(--radius-md)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      所选时间窗内暂无按日 Token 用量记录
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div
                        className="v2-obs-chart-frame"
                        role="img"
                        aria-label="按日 Token 堆叠柱状图"
                        data-testid="observatory-daily-chart"
                      >
                        {/* Y-Axis Tick Labels */}
                        <div className="v2-obs-chart-yaxis" aria-hidden="true">
                          <span>{formatTokenCompact(maxDayTotal)}</span>
                          <span>{formatTokenCompact(Math.round(maxDayTotal / 2))}</span>
                          <span>0</span>
                        </div>

                        {/* Plot Area with Subtle Horizontal Dashed Gridlines */}
                        <div className="v2-obs-chart-plot">
                          <div className="v2-obs-chart-gridlines" aria-hidden="true">
                            <div className="v2-obs-chart-gridline" />
                            <div className="v2-obs-chart-gridline" />
                            <div className="v2-obs-chart-gridline" />
                          </div>

                          <div className="v2-obs-daily-bars">
                            {dailyUsage.map((d) => {
                              const uncached = safeNonNegFinite(d.uncachedInput);
                              const cached = safeNonNegFinite(d.cachedInput);
                              const output = safeNonNegFinite(d.output);
                              const dayCachePct = computeCacheHitPercent(uncached + cached, cached);
                              const dayTotal =
                                dailyMode === "net"
                                  ? uncached + output
                                  : cached + uncached + output;
                              const totalPct =
                                dayTotal > 0 ? Math.max(4, Math.min(100, Math.round((dayTotal / maxDayTotal) * 100))) : 0;
                              const outputFlex = output;
                              const uncachedFlex = uncached;
                              const cachedFlex = dailyMode === "gross" ? cached : 0;
                              const isHovered = hoveredDay?.date === d.date;
                              const tooltip = [
                                d.date,
                                `净新增输入: ${formatTokenCompact(uncached)}`,
                                `缓存读取: ${formatTokenCompact(cached)} (${dayCachePct}%)`,
                                `模型输出: ${formatTokenCompact(output)}`,
                                `步数: ${d.steps} · 会话: ${d.sessions}`,
                              ].join("\n");

                              return (
                                <div
                                  key={d.date}
                                  className="nous-obs-daily-col"
                                  tabIndex={0}
                                  role="button"
                                  aria-label={`${d.date}，净新增输入 ${formatTokenCompact(uncached)}，缓存读取 ${formatTokenCompact(cached)} (${dayCachePct}%)，模型输出 ${formatTokenCompact(output)}，共 ${d.steps} 步`}
                                  title={tooltip}
                                  onMouseEnter={() => setHoveredDay(d)}
                                  onMouseLeave={() => setHoveredDay((cur) => (cur?.date === d.date ? null : cur))}
                                  onFocus={() => setHoveredDay(d)}
                                  onBlur={() => setHoveredDay((cur) => (cur?.date === d.date ? null : cur))}
                                  style={{
                                    opacity: hoveredDay && !isHovered ? 0.58 : 1,
                                    transition: "opacity 120ms ease",
                                  }}
                                >
                                  <div className="nous-obs-daily-stack">
                                    {totalPct > 0 && (
                                      <div className="v2-obs-daily-bar-wrap" style={{ height: `${totalPct}%` }}>
                                        {outputFlex > 0 && (
                                          <div style={{ flex: outputFlex, minHeight: 2, background: "var(--accent-teal)" }} />
                                        )}
                                        {uncachedFlex > 0 && (
                                          <div style={{ flex: uncachedFlex, minHeight: 2, background: "var(--accent-primary)" }} />
                                        )}
                                        {cachedFlex > 0 && (
                                          <div
                                            style={{
                                              flex: cachedFlex,
                                              minHeight: 2,
                                              background: "color-mix(in srgb, var(--accent-primary) 30%, var(--border-strong))",
                                            }}
                                          />
                                        )}
                                      </div>
                                    )}
                                  </div>
                                  <span className="nous-obs-daily-label">
                                    {formatDayAxisLabel(d.date)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Rich Floating Hover Tooltip */}
                        {hoveredDay && (
                          <div className="v2-obs-chart-tooltip mono" data-testid="observatory-chart-tooltip">
                            <div style={{ fontWeight: 650, color: "var(--text-primary)" }}>
                              {hoveredDay.date} · {safeNonNegFinite(hoveredDay.steps)} 步
                            </div>
                            <div>净增输入：{formatTokenCompact(safeNonNegFinite(hoveredDay.uncachedInput))}</div>
                            <div>
                              缓存读取：{formatTokenCompact(safeNonNegFinite(hoveredDay.cachedInput))} (
                              {computeCacheHitPercent(
                                safeNonNegFinite(hoveredDay.uncachedInput) +
                                  safeNonNegFinite(hoveredDay.cachedInput),
                                safeNonNegFinite(hoveredDay.cachedInput),
                              )}
                              %)
                            </div>
                            <div>模型输出：{formatTokenCompact(safeNonNegFinite(hoveredDay.output))}</div>
                          </div>
                        )}
                      </div>

                      {/* Legend & Summary Strip */}
                      <div className="v2-obs-chart-legend">
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <span className="v2-obs-legend-item">
                            <span className="v2-obs-legend-swatch" style={{ background: "var(--accent-primary)" }} />
                            净新增
                          </span>
                          <span className="v2-obs-legend-item">
                            <span className="v2-obs-legend-swatch" style={{ background: "var(--accent-teal)" }} />
                            输出
                          </span>
                          {dailyMode === "gross" && (
                            <span className="v2-obs-legend-item">
                              <span
                                className="v2-obs-legend-swatch"
                                style={{ background: "color-mix(in srgb, var(--accent-primary) 30%, var(--border-strong))" }}
                              />
                              缓存读
                            </span>
                          )}
                        </div>

                        <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                          {hoveredDay
                            ? `${hoveredDay.date} · 净增 ${formatTokenCompact(hoveredDay.uncachedInput)} · 缓存 ${formatTokenCompact(hoveredDay.cachedInput)} (${computeCacheHitPercent(hoveredDay.uncachedInput + hoveredDay.cachedInput, hoveredDay.cachedInput)}%) · 输出 ${formatTokenCompact(hoveredDay.output)}`
                            : `共 ${dailyUsage.length} 天 · 缓存读 ${formatTokenCompact(totalCached)}`}
                        </span>
                      </div>
                    </div>
                  )}
                </section>

                {/* Right Card: Per-Bot Usage Distribution */}
                <section className="v2-obs-card">
                  <div className="v2-obs-card-head">
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <h2 className="v2-obs-card-title">按 Bot 用量分布</h2>
                      <span className="ui-badge mono">{byBot.length}</span>
                    </div>
                    {selectedBotId ? (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={() => setSelectedBotId("")}
                      >
                        <X size={11} />
                        <span>清除 Bot 筛选</span>
                      </button>
                    ) : (
                      <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        点击行筛选下方运行记录
                      </span>
                    )}
                  </div>

                  {byBot.length === 0 ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 148,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: 12.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      所选时间窗内暂无 Bot 用量记录
                    </div>
                  ) : (
                    <div style={{ overflowX: "auto" }}>
                      <table className="v2-obs-table">
                        <thead>
                          <tr>
                            <th>Bot</th>
                            <th style={{ textAlign: "right" }}>会话</th>
                            <th style={{ minWidth: 116 }}>净新增</th>
                            <th style={{ textAlign: "right" }}>输出</th>
                            <th style={{ textAlign: "right" }}>缓存率</th>
                          </tr>
                        </thead>
                        <tbody>
                          {byBot.map((b) => {
                            const isSelected = selectedBotId === b.botId;
                            const safeUncached = safeNonNegFinite(b.uncachedInput);
                            const safeOutput = safeNonNegFinite(b.output);
                            const safeCached = safeNonNegFinite(b.cachedInput);
                            const safeGross = safeNonNegFinite(b.grossInput);
                            const barPct = Math.min(
                              100,
                              Math.max(
                                safeUncached > 0 ? 4 : 0,
                                Math.round((safeUncached / maxBotUncached) * 100),
                              ),
                            );
                            const sharePct =
                              totalBotUncached > 0
                                ? Math.min(100, Math.round((safeUncached / totalBotUncached) * 100))
                                : 0;
                            const cachePct = formatRatioPercent(
                              b.cacheHitRatio,
                              safeGross,
                              safeCached,
                            );

                            return (
                              <tr
                                key={b.botId}
                                data-testid="observatory-bot-row"
                                data-selected={isSelected ? "true" : "false"}
                                className="v2-obs-table-row-interactive"
                                tabIndex={0}
                                role="button"
                                aria-pressed={isSelected}
                                onClick={() =>
                                  setSelectedBotId((cur) => (cur === b.botId ? "" : b.botId))
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    setSelectedBotId((cur) => (cur === b.botId ? "" : b.botId));
                                  }
                                }}
                                title={`点击${isSelected ? "取消" : ""}按 ${b.name} 筛选运行记录 · 占净新增 ${sharePct}%`}
                              >
                                <td
                                  style={{
                                    padding: "7px 6px 7px 4px",
                                    fontWeight: isSelected ? 650 : 500,
                                    color: isSelected
                                      ? "var(--accent-primary)"
                                      : "var(--text-primary)",
                                    maxWidth: 132,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {b.name}
                                </td>
                                <td className="mono" style={{ padding: "7px 6px", textAlign: "right", color: "var(--text-secondary)" }}>
                                  {b.sessionCount}
                                </td>
                                <td style={{ padding: "7px 8px" }}>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
                                      <span className="mono" style={{ fontWeight: 600 }}>
                                        {formatTokenCompact(safeUncached)}
                                      </span>
                                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                        {sharePct}%
                                      </span>
                                    </div>
                                    <div className="v2-progress-track">
                                      <div className="v2-progress-fill" style={{ width: `${barPct}%` }} />
                                    </div>
                                  </div>
                                </td>
                                <td className="mono" style={{ padding: "7px 6px", textAlign: "right", color: "var(--text-secondary)" }}>
                                  {formatTokenCompact(safeOutput)}
                                </td>
                                <td className="mono" style={{ padding: "7px 4px 7px 6px", textAlign: "right", color: "var(--text-secondary)" }}>
                                  {cachePct}%
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>

              {/* Cost Budgets Guardrail Card (USD Daily / Monthly Budgets) */}
              <section
                className="v2-obs-card"
                data-testid="observatory-budgets-panel"
                style={{ display: "flex", flexDirection: "column", gap: 10 }}
              >
                <div className="v2-obs-card-head" style={{ flexWrap: "wrap", gap: 8 }}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <DollarSign size={14} color="var(--accent-primary)" />
                    <h2 className="v2-obs-card-title">预算与费用守卫 (Cost Budgets)</h2>
                    {budgetStatus && (
                      <span className="ui-badge mono" style={{ fontSize: 11 }}>
                        今日 ${safeNonNegFinite(budgetStatus.totalDailySpendUsd).toFixed(4)} · 本月 ${safeNonNegFinite(budgetStatus.totalMonthlySpendUsd).toFixed(4)}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => void loadBudgets()}
                      disabled={loadingBudgets}
                      title="刷新费用预算状态"
                      aria-label="刷新费用预算状态"
                    >
                      <RefreshCw size={12} className={loadingBudgets ? "animate-spin" : undefined} />
                    </button>
                    <button
                      type="button"
                      data-testid="observatory-budget-create-toggle"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      onClick={() => setShowNewBudgetForm((v) => !v)}
                    >
                      <Plus size={12} />
                      <span>{showNewBudgetForm ? "收起" : "新增预算"}</span>
                    </button>
                  </div>
                </div>

                {budgetsError && (
                  <div
                    role="alert"
                    data-testid="observatory-budgets-error"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--status-danger-bg)",
                      color: "var(--status-danger)",
                      fontSize: 12,
                    }}
                  >
                    <span>加载费用预算状态失败：{budgetsError}</span>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => void loadBudgets()}
                    >
                      重试
                    </button>
                  </div>
                )}

                {showNewBudgetForm && (
                  <div
                    data-testid="observatory-budget-create-form"
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 130px), 1fr))",
                      gap: 8,
                      padding: 10,
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      alignItems: "end",
                    }}
                  >
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                      <span>作用范围</span>
                      <select
                        className="ui-select ui-select-sm"
                        value={newBudgetScope}
                        onChange={(e) => {
                          setNewBudgetScope(e.target.value as CostBudgetScopeType);
                          setNewBudgetScopeId("");
                        }}
                      >
                        <option value="global">全局 (Global)</option>
                        <option value="bot">指定 Bot</option>
                        <option value="workstream">指定 Workstream</option>
                      </select>
                    </label>
                    {newBudgetScope !== "global" && (
                      <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                        <span>{newBudgetScope === "bot" ? "目标 Bot" : "Workstream ID"}</span>
                        {newBudgetScope === "bot" ? (
                          <select
                            className="ui-select ui-select-sm"
                            value={newBudgetScopeId}
                            onChange={(e) => setNewBudgetScopeId(e.target.value)}
                          >
                            <option value="">选择 Bot...</option>
                            {bots.map((b) => (
                              <option key={b.id} value={b.id}>{b.name}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className="ui-input"
                            style={{ height: 28, fontSize: 12 }}
                            placeholder="ws_..."
                            value={newBudgetScopeId}
                            onChange={(e) => setNewBudgetScopeId(e.target.value)}
                          />
                        )}
                      </label>
                    )}
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                      <span>周期 (UTC)</span>
                      <select
                        className="ui-select ui-select-sm"
                        value={newBudgetWindow}
                        onChange={(e) => setNewBudgetWindow(e.target.value as CostBudgetWindow)}
                      >
                        <option value="daily">每日 (Daily)</option>
                        <option value="monthly">每月 (Monthly)</option>
                      </select>
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                      <span>软预警 (USD)</span>
                      <input
                        className="ui-input mono"
                        type="number"
                        step="0.01"
                        min="0"
                        style={{ height: 28, fontSize: 12 }}
                        value={newBudgetSoftUsd}
                        onChange={(e) => setNewBudgetSoftUsd(e.target.value)}
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                      <span>硬上限 (USD)</span>
                      <input
                        className="ui-input mono"
                        type="number"
                        step="0.01"
                        min="0"
                        style={{ height: 28, fontSize: 12 }}
                        value={newBudgetHardUsd}
                        onChange={(e) => setNewBudgetHardUsd(e.target.value)}
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                      <span>超限动作</span>
                      <select
                        className="ui-select ui-select-sm"
                        value={newBudgetAction}
                        onChange={(e) => setNewBudgetAction(e.target.value as CostBudgetAction)}
                      >
                        <option value="warn">仅告警 (warn)</option>
                        <option value="escalate_l2">升级 L2 审批</option>
                        <option value="block">硬拦截 429 (block)</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      data-testid="observatory-budget-submit-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      style={{ height: 28 }}
                      disabled={savingBudget}
                      onClick={() => void handleCreateBudget()}
                    >
                      {savingBudget ? "保存中..." : "保存规则"}
                    </button>
                  </div>
                )}

                {!budgetStatus || budgetStatus.budgets.length === 0 ? (
                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      fontSize: 12,
                      color: "var(--text-muted)",
                    }}
                  >
                    尚未配置 USD 费用预算守卫。点击「新增预算」为全局、单个 Bot 或需求设置日/月预算上限。
                  </div>
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))", gap: 8 }}>
                    {budgetStatus.budgets.map((b) => {
                      const safeSpend = safeNonNegFinite(b.currentSpendUsd);
                      const safeSoft =
                        b.softWarnUsd !== null && Number.isFinite(b.softWarnUsd) && b.softWarnUsd > 0
                          ? b.softWarnUsd
                          : null;
                      const safeHard =
                        b.hardLimitUsd !== null && Number.isFinite(b.hardLimitUsd) && b.hardLimitUsd > 0
                          ? b.hardLimitUsd
                          : null;
                      const cap = safeHard ?? safeSoft ?? 0;
                      const safeUtilPct =
                        b.utilizationPct !== null && Number.isFinite(b.utilizationPct)
                          ? safeNonNegFinite(b.utilizationPct)
                          : cap > 0
                            ? safeNonNegFinite((safeSpend / cap) * 100)
                            : null;
                      const pct = Math.min(100, safeNonNegFinite(safeUtilPct ?? 0));
                      const scopeDisplay =
                        b.scopeType === "global" ? "全局" : `${b.scopeType}: ${b.scopeLabel ?? b.scopeId}`;
                      const isBudgetBusy = busyBudgetIds.has(b.id);
                      const barColor = b.hardLimitReached
                        ? "var(--status-danger)"
                        : b.softWarnReached
                          ? "var(--status-warn)"
                          : "var(--accent-primary)";
                      const actionLabel =
                        b.action === "block" ? "硬拦截" : b.action === "escalate_l2" ? "升级审批" : "告警";
                      return (
                        <div
                          key={b.id}
                          data-testid="observatory-budget-item"
                          style={{
                            padding: "10px 12px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-subtle)",
                            opacity: b.enabled ? 1 : 0.6,
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                              {b.hardLimitReached && <ShieldAlert size={13} color="var(--status-danger)" />}
                              <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {scopeDisplay}
                              </span>
                              <span className="ui-badge" style={{ fontSize: 10 }}>
                                {b.window === "daily" ? "每日" : "每月"} · {actionLabel}
                              </span>
                            </div>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                              <button
                                type="button"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                disabled={isBudgetBusy}
                                onClick={() => void handleToggleBudget(b.id, !b.enabled)}
                                title={b.enabled ? "暂停该预算规则" : "启用该预算规则"}
                                aria-label={b.enabled ? "暂停该预算规则" : "启用该预算规则"}
                              >
                                {b.enabled ? <Pause size={11} /> : <Play size={11} />}
                              </button>
                              <button
                                type="button"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                disabled={isBudgetBusy}
                                onClick={() => void handleDeleteBudget(b.id, scopeDisplay)}
                                title="删除预算规则"
                                aria-label="删除预算规则"
                              >
                                <Trash2 size={11} />
                              </button>
                            </div>
                          </div>

                          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", fontSize: 11.5 }}>
                            <span className="mono" style={{ fontWeight: 650, color: barColor }}>
                              ${safeSpend.toFixed(4)}
                            </span>
                            <span className="mono" style={{ color: "var(--text-muted)" }}>
                              {safeSoft !== null ? `软 $${safeSoft}` : ""}
                              {safeSoft !== null && safeHard !== null ? " / " : ""}
                              {safeHard !== null ? `硬 $${safeHard}` : ""}
                              {safeUtilPct !== null ? ` (${safeUtilPct.toFixed(0)}%)` : ""}
                            </span>
                          </div>

                          <div
                            style={{
                              height: 5,
                              borderRadius: 999,
                              background: "var(--border-hairline)",
                              overflow: "hidden",
                            }}
                          >
                            <div
                              style={{
                                width: `${pct}%`,
                                height: "100%",
                                background: barColor,
                                transition: "width 200ms ease",
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Module 2 — Row 2 (Full Width): 最近任务运行记录 (Recent Runs) */}
              <section className="v2-obs-card">
                <div className="v2-obs-card-head">
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h2 className="v2-obs-card-title">最近任务运行记录</h2>
                    <span className="ui-badge mono">
                      {filteredRecentRuns.length}
                      {filteredRecentRuns.length !== allRecentRuns.length
                        ? ` / ${allRecentRuns.length}`
                        : ""}
                    </span>
                    {selectedBotId && selectedBotName && (
                      <button
                        type="button"
                        className="ui-badge ui-badge-accent"
                        onClick={() => setSelectedBotId("")}
                        style={{
                          cursor: "pointer",
                          border: "none",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                        title="点击清除 Bot 筛选"
                      >
                        <Bot size={11} />
                        <span>{selectedBotName}</span>
                        <X size={10} />
                      </button>
                    )}
                  </div>

                  <div
                    className="nous-segmented"
                    role="radiogroup"
                    aria-label="运行记录客观筛选"
                    data-testid="observatory-run-filters"
                  >
                    {OBSERVATORY_RECENT_RUN_FILTERS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={runFilter === opt.id}
                        className="nous-segmented-item"
                        data-active={runFilter === opt.id}
                        onClick={() => setRunFilter(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {filteredRecentRuns.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "12px 2px" }}>
                    当前筛选条件下暂无任务运行记录。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {filteredRecentRuns.map((run) => {
                      const statusInfo = getRunStatusDisplay(run);
                      const cleanTitle =
                        sanitizeSessionTitle(run.title ?? "", 96, run.rootSessionId) ||
                        formatSessionFallbackTitle(run.rootSessionId);
                      const rolloverBadge = formatRolloverBadge(run.rolloverCount);
                      const cachePct = formatRatioPercent(
                        run.cacheHitRatio,
                        run.uncachedInput + run.cachedInput,
                        run.cachedInput,
                      );
                      const botNamesTooltip = run.bots.map((b) => b.name).join(" · ");

                      return (
                        <button
                          key={run.rootSessionId}
                          type="button"
                          data-testid="observatory-recent-run-row"
                          className="v2-obs-run-row"
                          onClick={() => openRunSession(run)}
                          title={`打开会话并展开「委派协作」追踪 · ${botNamesTooltip}`}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              minWidth: 0,
                              flex: "1 1 260px",
                            }}
                          >
                            <span
                              className={`status-dot ${statusInfo.dotClass}`}
                              style={{ flexShrink: 0 }}
                              title={statusInfo.label}
                            />
                            <span
                              style={{
                                fontSize: 13,
                                fontWeight: 550,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                minWidth: 0,
                              }}
                            >
                              {cleanTitle}
                            </span>
                            {statusInfo.abnormalPill && (
                              <span
                                className={`ui-badge mono ${statusInfo.abnormalBadgeClass}`}
                                style={{ padding: "0 5px", fontSize: 10.5, flexShrink: 0 }}
                              >
                                {statusInfo.abnormalPill}
                              </span>
                            )}
                          </div>

                          <div
                            className="mono"
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 12,
                              flexWrap: "wrap",
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                              fontVariantNumeric: "tabular-nums",
                              flexShrink: 0,
                            }}
                          >
                            <span title={botNamesTooltip}>
                              {run.bots.length} Bot · {run.sessionCount} 会话
                            </span>
                            <span>{run.stepCount} 步</span>
                            <span title={`净新增 ${formatTokenCompact(run.uncachedInput)} · 缓存命中 ${cachePct}% · 输出 ${formatTokenCompact(run.output)}`}>
                              {formatTokenCompact(run.uncachedInput)}
                              <span style={{ color: "var(--text-muted)" }}> ({cachePct}%)</span>
                            </span>
                            <span
                              style={{
                                minWidth: 32,
                                textAlign: "center",
                                color: rolloverBadge ? "var(--text-primary)" : "var(--text-faint)",
                              }}
                              title={
                                run.rolloverCount > 0
                                  ? `任务树内共发生 ${run.rolloverCount} 次滚新`
                                  : "无滚新"
                              }
                            >
                              {rolloverBadge ? (
                                <span
                                  className="ui-badge mono"
                                  style={{ padding: "0 5px", fontSize: 10.5 }}
                                >
                                  {rolloverBadge}
                                </span>
                              ) : (
                                "—"
                              )}
                            </span>
                            <span
                              style={{
                                minWidth: 58,
                                textAlign: "right",
                                color: "var(--text-muted)",
                              }}
                              title={new Date(run.startedAt).toLocaleString()}
                            >
                              {formatRelativeTime(run.startedAt)}
                            </span>
                            <ArrowUpRight size={13} color="var(--text-faint)" />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Module 3 — Row 3 (2-Column): 协议层通用工具类别延迟 (Left) + 节点与存储状态 (Right) */}
              <div className="v2-obs-grid-2">
                {/* Left Card: Generic Protocol-Layer Tool Category Latency */}
                <section className="v2-obs-card">
                  <div className="v2-obs-card-head">
                    <h2 className="v2-obs-card-title">协议层通用工具类别延迟</h2>
                    <span className="ui-badge mono">{totalCategoryCalls} 次</span>
                  </div>

                  {categoryLatencies.length === 0 ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 120,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: 12.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      所选时间窗内暂无工具类别延迟记录
                    </div>
                  ) : (
                    <div style={{ overflowX: "auto" }}>
                      <table className="v2-obs-table">
                        <thead>
                          <tr>
                            <th>类别</th>
                            <th style={{ textAlign: "right" }}>调用数</th>
                            <th style={{ textAlign: "right" }}>P50</th>
                            <th style={{ textAlign: "right" }}>P95</th>
                            <th style={{ textAlign: "right" }}>错误率</th>
                          </tr>
                        </thead>
                        <tbody>
                          {categoryLatencies.map((item) => {
                            const meta =
                              OBSERVATORY_CATEGORY_META[item.category] ??
                              OBSERVATORY_CATEGORY_META.other;
                            const hasErrors = item.errorRate > 0;
                            return (
                              <tr
                                key={item.category}
                                data-testid="observatory-category-row"
                                style={{ borderBottom: "1px solid var(--border-hairline)" }}
                              >
                                <td style={{ padding: "7px 6px 7px 4px" }}>
                                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                    <span
                                      className={`ui-badge mono ${meta.isWait ? "ui-badge-warn" : ""}`}
                                      style={{ padding: "0 5px", fontSize: 10.5 }}
                                    >
                                      {meta.code}
                                    </span>
                                    <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                                      {meta.label}
                                    </span>
                                  </div>
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: "7px 6px",
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {item.calls}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: "7px 6px",
                                    textAlign: "right",
                                    color: "var(--text-primary)",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {formatDurationHuman(item.p50Ms)}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: "7px 6px",
                                    textAlign: "right",
                                    color: "var(--text-secondary)",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {formatDurationHuman(item.p95Ms)}
                                </td>
                                <td
                                  className="mono"
                                  style={{
                                    padding: "7px 4px 7px 6px",
                                    textAlign: "right",
                                    color: hasErrors
                                      ? "var(--status-danger)"
                                      : "var(--text-muted)",
                                    fontWeight: hasErrors ? 600 : 400,
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {formatErrorRate(item.errorRate)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {/* Right Card: Node Health, Workload & SQLite Storage Compaction */}
                <section
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    padding: 16,
                    background: "var(--bg-surface)",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 14,
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>节点与存储状态</h2>
                      <span
                        className={`ui-badge mono ${onlineNodeCount > 0 ? "ui-badge-ok" : ""}`}
                      >
                        {onlineNodeCount}/{nodeList.length} 在线
                      </span>
                    </div>

                    {nodeList.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 0" }}>
                        暂无已注册节点。
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {nodeList.map((n) => {
                          const isOnline = n.status === "online";
                          const mountedBots = botsCountByNode.get(n.id) ?? 0;
                          const runningHere = runningCountByNode.get(n.id) ?? 0;
                          return (
                            <div
                              key={n.id}
                              data-testid="observatory-node-row"
                              style={{
                                border: "1px solid var(--border-hairline)",
                                borderRadius: "var(--radius-sm)",
                                padding: "8px 10px",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                flexWrap: "wrap",
                              }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 8,
                                  minWidth: 0,
                                }}
                              >
                                <span
                                  className={`status-dot ${isOnline ? "online" : "offline"}`}
                                  title={isOnline ? "在线" : "离线"}
                                />
                                <Server size={13} color="var(--text-muted)" />
                                <div style={{ minWidth: 0 }}>
                                  <div
                                    style={{
                                      fontSize: 12.5,
                                      fontWeight: 600,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {n.name}
                                  </div>
                                  <div
                                    className="mono"
                                    style={{ fontSize: 11, color: "var(--text-muted)" }}
                                  >
                                    {formatPlatformShort(n.platform)} · {n.arch} · 心跳{" "}
                                    {n.lastHeartbeat ? formatRelativeTime(n.lastHeartbeat) : "未知"}
                                  </div>
                                </div>
                              </div>

                              <div
                                className="mono"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                  fontSize: 11,
                                  flexShrink: 0,
                                }}
                              >
                                <span className="ui-badge">{mountedBots} Bot</span>
                                <span
                                  className={`ui-badge ${runningHere > 0 ? "ui-badge-accent" : ""}`}
                                >
                                  {runningHere} 运行中
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Bottom SQLite Summary + Cold Data Compaction */}
                  <div
                    style={{
                      borderTop: "1px solid var(--border-hairline)",
                      paddingTop: 12,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                        Hub SQLite 存储汇总
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {activeOverview?.sessions.total ?? 0} 会话 · {activeOverview?.jobs.total ?? 0} 任务 ·{" "}
                        {activeJobsCount} 运行中 · {proposedDraftCount} 待审提案
                      </div>
                    </div>

                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => void handleCompactCold()}
                      disabled={compacting}
                    >
                      <Archive size={13} />
                      <span>{compacting ? "压实中..." : "压实 30 天冷数据"}</span>
                    </button>
                  </div>
                </section>
              </div>

              {/* Module 4 — Row 4 (Full Width): 现态记忆整合 (Memory Consolidation) Telemetry & GC */}
              {!consolidationUnsupported && (() => {
                const summary = consolidationSummary;
                const noopMeta = getMemoryNoopRateBadgeMeta(
                  summary?.noopRate ?? 0,
                  summary?.totalRuns ?? 0,
                );
                const ops = summary?.opsByType ?? {
                  upsert: 0,
                  update: 0,
                  delete: 0,
                  propose_promote: 0,
                };
                return (
                  <section
                    className="v2-obs-card"
                    data-testid="observatory-memory-consolidation-card"
                  >
                    <div className="v2-obs-card-head">
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <h2 className="v2-obs-card-title">现态记忆整合 (Memory Consolidation)</h2>
                        <span className="ui-badge mono">7d</span>
                        {noopMeta.warningText && (
                          <span
                            className="ui-badge ui-badge-warn"
                            data-testid="observatory-memory-drift-warning"
                            title={noopMeta.warningText}
                          >
                            {noopMeta.warningText}
                          </span>
                        )}
                      </div>

                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid="observatory-memory-gc-dry-run-btn"
                          onClick={() => void handleRunMemoryGc(true)}
                          disabled={runningMemoryGc}
                          title="只读预检过期卡片、陈旧未命中卡片与可晋升 Pitfall 候选"
                        >
                          <span>预检 GC</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-sm"
                          data-testid="observatory-memory-gc-btn"
                          onClick={() => void handleRunMemoryGc(false)}
                          disabled={runningMemoryGc}
                        >
                          <Trash2 size={12} />
                          <span>{runningMemoryGc ? "执行中..." : "执行记忆 GC (Run Memory GC)"}</span>
                        </button>
                      </div>
                    </div>

                    {/* 7d KPI Strip */}
                    <div className="v2-obs-kpi-strip" data-testid="observatory-memory-kpi-strip">
                      <div style={{ minWidth: 0 }}>
                        <div className="v2-obs-kpi-label">Total Runs</div>
                        <div className="v2-obs-kpi-value mono">{summary?.totalRuns ?? 0}</div>
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="v2-obs-kpi-label">NOOP 率</div>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                          <span
                            className={`ui-badge mono ${noopMeta.badgeClass}`}
                            data-testid="observatory-memory-noop-badge"
                            style={{ fontSize: 13, fontWeight: 650, padding: "2px 8px" }}
                          >
                            {noopMeta.label}
                          </span>
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {summary?.noopRuns ?? 0}/{summary?.totalRuns ?? 0}
                          </span>
                        </div>
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="v2-obs-kpi-label">Updates / Upserts</div>
                        <div className="v2-obs-kpi-value mono" style={{ color: "var(--accent-primary)" }}>
                          {ops.update} / {ops.upsert}
                        </div>
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="v2-obs-kpi-label">Deletes / Promotes</div>
                        <div className="v2-obs-kpi-value mono" style={{ color: "var(--accent-teal)" }}>
                          {ops.delete} / {ops.propose_promote}
                        </div>
                      </div>
                    </div>

                    {/* Optional Last GC Result Banner */}
                    {lastMemoryGcResult && (
                      <div
                        data-testid="observatory-memory-gc-summary"
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          background: "var(--bg-subtle)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          flexWrap: "wrap",
                          fontSize: 12,
                        }}
                      >
                        <div className="mono" style={{ color: "var(--text-secondary)" }}>
                          {lastMemoryGcResult.dryRun ? "[Dry-Run] " : "[Applied] "}
                          过期清理 {lastMemoryGcResult.expiredRemoved.length} · 陈旧标记{" "}
                          {lastMemoryGcResult.staleFlagged.length} · 可晋升 Pitfall 候选{" "}
                          {lastMemoryGcResult.promotionCandidates.length}
                          {lastMemoryGcResult.commitOids.length > 0
                            ? ` · ${lastMemoryGcResult.commitOids.length} 次 Git 提交`
                            : ""}
                        </div>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => setLastMemoryGcResult(null)}
                          aria-label="关闭 GC 摘要"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    )}

                    {/* Recent Consolidation Runs Table */}
                    {consolidationsError && (
                      <div
                        role="alert"
                        data-testid="observatory-consolidations-error"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--status-danger-bg)",
                          color: "var(--status-danger)",
                          fontSize: 12,
                        }}
                      >
                        <span>加载记忆整合记录失败：{consolidationsError}</span>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void loadConsolidations()}
                        >
                          重试
                        </button>
                      </div>
                    )}
                    {loadingConsolidations && consolidationRuns.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 2px" }}>
                        正在加载记忆整合记录...
                      </div>
                    ) : consolidationRuns.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 2px" }}>
                        暂无后台记忆整合记录（启用 `knowledge.memory.consolidator.enabled` 或触发高信号轮次后自动展示）。
                      </div>
                    ) : (
                      <div style={{ overflowX: "auto" }}>
                        <table className="v2-obs-table" data-testid="observatory-memory-runs-table">
                          <thead>
                            <tr>
                              <th>时间</th>
                              <th>触发信号</th>
                              <th>状态</th>
                              <th>操作摘要</th>
                              <th style={{ textAlign: "right" }}>提交 / 回滚</th>
                            </tr>
                          </thead>
                          <tbody>
                            {consolidationRuns.map((run) => {
                              const stMeta = getConsolidationStatusMeta(run);
                              const opsText = formatConsolidationOpsSummary(run);
                              const shortSha = run.commitOid ? run.commitOid.slice(0, 7) : null;
                              const isReverting = revertingCommitSha === run.commitOid;
                              return (
                                <tr
                                  key={run.id}
                                  data-testid="observatory-memory-run-row"
                                  style={{ borderBottom: "1px solid var(--border-hairline)" }}
                                >
                                  <td
                                    className="mono"
                                    style={{ padding: "7px 6px 7px 4px", whiteSpace: "nowrap", color: "var(--text-muted)" }}
                                    title={new Date(run.createdAt).toLocaleString()}
                                  >
                                    {formatRelativeTime(run.createdAt)}
                                  </td>
                                  <td style={{ padding: "7px 6px" }}>
                                    <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                                      {run.triggerReason}
                                    </span>
                                  </td>
                                  <td style={{ padding: "7px 6px" }}>
                                    <span className={`ui-badge ${stMeta.badgeClass}`} style={{ fontSize: 10.5 }}>
                                      {stMeta.label}
                                    </span>
                                  </td>
                                  <td
                                    className="mono"
                                    style={{
                                      padding: "7px 6px",
                                      fontSize: 11.5,
                                      color: "var(--text-secondary)",
                                      maxWidth: 320,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                    title={run.errorMessage ?? opsText}
                                  >
                                    {opsText}
                                  </td>
                                  <td style={{ padding: "7px 4px 7px 6px", textAlign: "right", whiteSpace: "nowrap" }}>
                                    {shortSha && run.commitOid ? (
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                        <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                                          {shortSha}
                                        </span>
                                        {confirmRevertSha === run.commitOid ? (
                                          <>
                                            <button
                                              type="button"
                                              className="ui-btn ui-btn-danger ui-btn-xs"
                                              data-testid="observatory-memory-revert-confirm-btn"
                                              disabled={isReverting}
                                              onClick={() => void handleRevertConsolidationCommit(run.commitOid!)}
                                            >
                                              <span>{isReverting ? "回滚中..." : "确认回滚"}</span>
                                            </button>
                                            <button
                                              type="button"
                                              className="ui-btn ui-btn-ghost ui-btn-xs"
                                              disabled={isReverting}
                                              onClick={() => setConfirmRevertSha(null)}
                                            >
                                              <span>取消</span>
                                            </button>
                                          </>
                                        ) : (
                                          <button
                                            type="button"
                                            className="ui-btn ui-btn-ghost ui-btn-xs"
                                            data-testid="observatory-memory-revert-btn"
                                            disabled={isReverting}
                                            onClick={() => setConfirmRevertSha(run.commitOid!)}
                                            title={`回滚提交 ${shortSha}`}
                                          >
                                            <RotateCcw size={11} />
                                            <span>{isReverting ? "回滚中..." : "回滚 (Revert)"}</span>
                                          </button>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="mono" style={{ color: "var(--text-faint)" }}>
                                        —
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                );
              })()}
            </div>
          )}

          {subTab === "anomalies" && (
            <section
              data-testid="observatory-anomalies-section"
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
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
                  <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>
                    AgentOps 异常诊断 (Anomalies)
                  </h2>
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
                  onClick={() => void handleScanAnomalies()}
                >
                  <Search size={13} />
                  <span>{scanningAnomalies ? "扫描中..." : "立即扫描 (Scan)"}</span>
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
                          onClick={() => setAnomalyStatusFilter(st.id)}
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
                      setAnomalySeverityFilter(e.target.value as AgentAnomalySeverity | "all")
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
                      setAnomalyKindFilter(e.target.value as AgentAnomalyKind | "all")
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
                  当前筛选条件下暂无异常记录。可点击右上角「立即扫描 (Scan)」基于 Hub SQLite 运行态遥测实时检测 9 类通用反模式。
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
                              className="ui-btn ui-btn-xs"
                              disabled={isBusy}
                              onClick={() => void handleAnomalyStatusChange(item.id, "acknowledged")}
                            >
                              确认
                            </button>
                          )}
                          {(item.status === "open" || item.status === "acknowledged") && (
                            <>
                              <button
                                type="button"
                                className="ui-btn ui-btn-xs"
                                disabled={isBusy}
                                onClick={() => void handleAnomalyStatusChange(item.id, "resolved")}
                              >
                                <Check size={11} /> 解决
                              </button>
                              <button
                                type="button"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                disabled={isBusy}
                                onClick={() => void handleAnomalyStatusChange(item.id, "dismissed")}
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
                              onClick={() => void handleAnomalyStatusChange(item.id, "open")}
                            >
                              重新打开
                            </button>
                          )}

                          <button
                            type="button"
                            className="ui-btn ui-btn-primary ui-btn-xs"
                            data-testid="observatory-anomaly-distill-btn"
                            disabled={isDistilling}
                            onClick={() => void handleDistillAnomalyTrajectory(item)}
                            title="从关联会话的报错-修复轨迹自动提炼 Skill 草案（需你审批后生效）"
                          >
                            <Wand2 size={11} />
                            <span>
                              {isDistilling ? "提炼中..." : "提炼防坑 Skill 草案 (Distill)"}
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {subTab === "cron" && (
            <CronStudioPanel
              hubUrl={hubUrl}
              cronJobs={cronJobs}
              bots={bots}
              sessions={sessions}
              onOpenSession={onOpenSession}
              onRefresh={onRefresh}
            />
          )}

          {subTab === "federation" && (
            <FederationDashboardPanel
              hubUrl={hubUrl}
              onOpenSession={onOpenSession}
              variant="observatory"
            />
          )}

          {subTab === "drafts" && (
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <Sparkles size={15} color="var(--accent-primary)" />
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>
                  知识提案 ({drafts.length})
                </h2>
              </div>
              {drafts.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  暂无提案。Agent 解决复杂问题输出{" "}
                  <code className="mono" style={{ fontSize: 12 }}>
                    ## Friction
                  </code>{" "}
                  后将自动蒸馏至此。
                </div>
              ) : (
                drafts.map((d) => {
                  const sourceBotLabel =
                    d.sourceBotName ||
                    (d.sourceBotId ? botById.get(d.sourceBotId)?.name : undefined) ||
                    d.sourceBotSlug ||
                    null;
                  const isScopedKnowledgeDraft = d.kind === "skill" || d.kind === "invariant";
                  const isThisDraftBusy = busyDraftId === d.id;

                  return (
                    <div
                      key={d.id}
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        padding: 13,
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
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
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <strong style={{ fontSize: 13.5 }}>{d.title}</strong>
                          <span className="ui-badge">{d.kind}</span>
                          {d.sourceKind === "trajectory_distill" && (
                            <span
                              className="ui-badge ui-badge-accent"
                              data-testid="obs-draft-source-trajectory-badge"
                            >
                              轨迹自动蒸馏
                            </span>
                          )}
                          {d.anomalyId && (
                            <span
                              className="ui-badge mono"
                              data-testid="obs-draft-linked-anomaly-badge"
                              title={`关联 AgentOps 异常：${d.anomalyId}`}
                            >
                              异常 {d.anomalyId}
                            </span>
                          )}
                          {sourceBotLabel && (
                            <span className="ui-badge">
                              <Bot size={10} /> {sourceBotLabel}
                            </span>
                          )}
                          <span
                            className={`ui-badge ${
                              d.status === "applied"
                                ? "ui-badge-ok"
                                : d.status === "proposed"
                                  ? "ui-badge-warn"
                                  : ""
                            }`}
                          >
                            {d.status}
                          </span>
                          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                            {formatRelativeTime(d.createdAt)}
                          </span>
                        </div>
                        {d.status === "proposed" && (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {isScopedKnowledgeDraft ? (
                              <>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-primary ui-btn-xs"
                                  disabled={isThisDraftBusy}
                                  onClick={() => void handleReviewDraft(d.id, true, "bot")}
                                >
                                  <Check size={12} /> 批准归入该 Bot 私有库
                                </button>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-xs"
                                  disabled={isThisDraftBusy}
                                  onClick={() => void handleReviewDraft(d.id, true, "global")}
                                >
                                  <Globe size={12} /> 提升为全局
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="ui-btn ui-btn-primary ui-btn-xs"
                                disabled={isThisDraftBusy}
                                onClick={() => void handleReviewDraft(d.id, true)}
                              >
                                <Check size={12} /> 批准提交
                              </button>
                            )}
                            <button
                              type="button"
                              className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                              disabled={isThisDraftBusy}
                              onClick={() => void handleReviewDraft(d.id, false)}
                            >
                              <X size={12} /> 驳回
                            </button>
                          </div>
                        )}
                      </div>

                      <div
                        style={{
                          maxHeight: 240,
                          overflowY: "auto",
                          padding: 12,
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-subtle)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <MarkdownRenderer
                          content={d.contentMd}
                          eventId={`obs_draft_${d.id}`}
                          theme={theme}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
