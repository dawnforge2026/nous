import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  Archive,
  ArrowUpRight,
  Bot,
  DollarSign,
  Download,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import {
  createCostBudget,
  formatPlatformShort,
  type BotSummary,
  type CostBudgetAction,
  type CostBudgetScopeType,
  type CostBudgetStatusResponse,
  type CostBudgetWindow,
  type ObservatoryBotUsage,
  type ObservatoryCategoryLatency,
  type ObservatoryDailyUsage,
  type ObservatoryOverview,
  type ObservatoryRecentRun,
  type SessionSummary,
} from "../../lib/api.js";
import { computeCacheHitPercent } from "../../lib/chat-stream.js";
import {
  formatDurationHuman,
  formatRelativeTime,
  formatRolloverBadge,
  formatSessionFallbackTitle,
  formatTokenCompact,
  sanitizeSessionTitle,
} from "../../lib/rollover-chains.js";
import {
  OBSERVATORY_CATEGORY_META,
  OBSERVATORY_RECENT_RUN_FILTERS,
  filterObservatoryRecentRuns,
  formatDayAxisLabel,
  formatErrorRate,
  formatRatioPercent,
  getRunStatusDisplay,
  resolveObservatoryCostDisplay,
  safeNonNegFinite,
  validateBudgetUsdInputs,
  type DailyChartMode,
  type ObservatoryPricingRates,
  type ObservatoryRecentRunFilter,
} from "./helpers.js";
import { ObservatoryTokenKpiStrip } from "./ObservatoryHeaderKpis.js";

export interface ObservatoryUsageFormatters {
  formatRolloverBadge: (count: number) => string | null;
  formatTokenCompact: (n: number) => string;
  formatDurationHuman: (ms: number) => string;
}

export interface ObservatoryUsageTabProps {
  hubUrl: string;
  loadingWindow: boolean;
  activeOverview: ObservatoryOverview | null;
  // KPI & Pricing
  uncachedInput: number;
  totalCached: number;
  totalOutput: number;
  safeCacheHitPct: number;
  estimatedUsdSpend: number;
  pricingRates: ObservatoryPricingRates;
  onPricingRatesSaved: (saved: ObservatoryPricingRates) => void;
  onExportUsageCsv: () => void;
  // Bot selection (shared with Anomalies tab)
  bots: BotSummary[];
  sessions?: SessionSummary[];
  selectedBotId: string;
  selectedBotName: string | null;
  onSelectBotId: (updater: string | ((cur: string) => string)) => void;
  // Cost Budgets
  budgetStatus: CostBudgetStatusResponse | null;
  loadingBudgets: boolean;
  budgetsErrorSlot: ReactNode;
  busyBudgetIds: ReadonlySet<string>;
  onReloadBudgets: () => Promise<void> | void;
  onToggleBudget: (budgetId: string, enabled: boolean) => void;
  onDeleteBudget: (budgetId: string, label?: string) => void;
  // Recent Runs & Category Latency
  recentRunsTitle?: string;
  onOpenRunSession: (run: ObservatoryRecentRun) => void;
  categoryLatencyTitle?: string;
  // Storage Compaction
  activeJobsCount: number;
  proposedDraftCount: number;
  compacting: boolean;
  onCompactCold: () => void;
  // Optional Row 4 Memory Consolidation slot
  memoryConsolidationSlot?: ReactNode;
  formatters?: ObservatoryUsageFormatters;
}

export function ObservatoryUsageTab({
  hubUrl,
  loadingWindow,
  activeOverview,
  uncachedInput,
  totalCached,
  totalOutput,
  safeCacheHitPct,
  estimatedUsdSpend,
  pricingRates,
  onPricingRatesSaved,
  onExportUsageCsv,
  bots,
  sessions,
  selectedBotId,
  selectedBotName,
  onSelectBotId,
  budgetStatus,
  loadingBudgets,
  budgetsErrorSlot,
  busyBudgetIds,
  onReloadBudgets,
  onToggleBudget,
  onDeleteBudget,
  recentRunsTitle = "最近任务运行记录",
  onOpenRunSession,
  categoryLatencyTitle = "协议层通用工具类别延迟",
  activeJobsCount,
  proposedDraftCount,
  compacting,
  onCompactCold,
  memoryConsolidationSlot,
  formatters,
}: ObservatoryUsageTabProps) {
  const fmtToken = formatters?.formatTokenCompact ?? formatTokenCompact;
  const fmtDuration = formatters?.formatDurationHuman ?? formatDurationHuman;
  const fmtRollover = formatters?.formatRolloverBadge ?? formatRolloverBadge;

  const [dailyMode, setDailyMode] = useState<DailyChartMode>("net");
  const [hoveredDay, setHoveredDay] = useState<ObservatoryDailyUsage | null>(null);
  const [runFilter, setRunFilter] = useState<ObservatoryRecentRunFilter>("all");

  // Local Cost Budget creation form state
  const [showNewBudgetForm, setShowNewBudgetForm] = useState(false);
  const [newBudgetScope, setNewBudgetScope] = useState<CostBudgetScopeType>("global");
  const [newBudgetScopeId, setNewBudgetScopeId] = useState("");
  const [newBudgetWindow, setNewBudgetWindow] = useState<CostBudgetWindow>("daily");
  const [newBudgetSoftUsd, setNewBudgetSoftUsd] = useState("5");
  const [newBudgetHardUsd, setNewBudgetHardUsd] = useState("20");
  const [newBudgetAction, setNewBudgetAction] = useState<CostBudgetAction>("warn");
  const [savingBudget, setSavingBudget] = useState(false);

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
      await onReloadBudgets();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建预算失败");
    } finally {
      setSavingBudget(false);
    }
  };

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

  return (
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
                className="ui-btn ui-btn-subtle ui-btn-xs"
                onClick={onExportUsageCsv}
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

          {/* Crisp Headline Metrics Row (Balanced 4-column Craft 3.0 KPI strip) */}
          <ObservatoryTokenKpiStrip
            uncachedInput={uncachedInput}
            totalCached={totalCached}
            totalOutput={totalOutput}
            safeCacheHitPct={safeCacheHitPct}
            hubEstimatedCostUsd={activeOverview?.tokens.estimatedCostUsd}
            hubKnownCostUsd={activeOverview?.tokens.knownCostUsd}
            costCoverageRatio={activeOverview?.tokens.costCoverageRatio}
            unpricedTokens={activeOverview?.tokens.unpricedTokens}
            unpricedModels={activeOverview?.tokens.unpricedModels}
            estimatedUsdSpend={estimatedUsdSpend}
            pricingRates={pricingRates}
            onPricingRatesSaved={onPricingRatesSaved}
            formatToken={fmtToken}
          />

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
                  <span>{fmtToken(maxDayTotal)}</span>
                  <span>{fmtToken(Math.round(maxDayTotal / 2))}</span>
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
                      const dayCost = resolveObservatoryCostDisplay({
                        hubEstimatedCostUsd: d.estimatedCostUsd,
                        hubKnownCostUsd: d.knownCostUsd,
                        costCoverageRatio: d.costCoverageRatio,
                        unpricedTokens: d.unpricedTokens,
                        totalTokens: { uncachedInput: uncached, cachedInput: cached, output },
                        pricingRates,
                      });
                      const tooltip = [
                        d.date,
                        `净新增输入: ${fmtToken(uncached)}`,
                        `缓存读取: ${fmtToken(cached)} (${dayCachePct}%)`,
                        `模型输出: ${fmtToken(output)}`,
                        `费用: ${dayCost.formatted}`,
                        `步数: ${d.steps} · 会话: ${d.sessions}`,
                      ].join("\n");

                      return (
                        <div
                          key={d.date}
                          className="nous-obs-daily-col"
                          tabIndex={0}
                          role="button"
                          aria-label={`${d.date}，净新增输入 ${fmtToken(uncached)}，缓存读取 ${fmtToken(cached)} (${dayCachePct}%)，模型输出 ${fmtToken(output)}，共 ${d.steps} 步`}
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
                {hoveredDay && (() => {
                  const hoveredCost = resolveObservatoryCostDisplay({
                    hubEstimatedCostUsd: hoveredDay.estimatedCostUsd,
                    hubKnownCostUsd: hoveredDay.knownCostUsd,
                    costCoverageRatio: hoveredDay.costCoverageRatio,
                    unpricedTokens: hoveredDay.unpricedTokens,
                    totalTokens: {
                      uncachedInput: safeNonNegFinite(hoveredDay.uncachedInput),
                      cachedInput: safeNonNegFinite(hoveredDay.cachedInput),
                      output: safeNonNegFinite(hoveredDay.output),
                    },
                    pricingRates,
                  });
                  return (
                    <div className="v2-obs-chart-tooltip mono" data-testid="observatory-chart-tooltip">
                      <div style={{ fontWeight: 650, color: "var(--text-primary)" }}>
                        {hoveredDay.date} · {safeNonNegFinite(hoveredDay.steps)} 步
                      </div>
                      <div>净增输入：{fmtToken(safeNonNegFinite(hoveredDay.uncachedInput))}</div>
                      <div>
                        缓存读取：{fmtToken(safeNonNegFinite(hoveredDay.cachedInput))} (
                        {computeCacheHitPercent(
                          safeNonNegFinite(hoveredDay.uncachedInput) +
                            safeNonNegFinite(hoveredDay.cachedInput),
                          safeNonNegFinite(hoveredDay.cachedInput),
                        )}
                        %)
                      </div>
                      <div>模型输出：{fmtToken(safeNonNegFinite(hoveredDay.output))}</div>
                      <div>费用估算：{hoveredCost.formatted}</div>
                    </div>
                  );
                })()}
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
                    ? `${hoveredDay.date} · 净增 ${fmtToken(hoveredDay.uncachedInput)} · 缓存 ${fmtToken(hoveredDay.cachedInput)} (${computeCacheHitPercent(hoveredDay.uncachedInput + hoveredDay.cachedInput, hoveredDay.cachedInput)}%) · 输出 ${fmtToken(hoveredDay.output)}`
                    : `共 ${dailyUsage.length} 天 · 缓存读 ${fmtToken(totalCached)}`}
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
                className="ui-btn ui-btn-subtle ui-btn-xs"
                onClick={() => onSelectBotId("")}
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
                    const botCost = resolveObservatoryCostDisplay({
                      hubEstimatedCostUsd: b.estimatedCostUsd,
                      hubKnownCostUsd: b.knownCostUsd,
                      costCoverageRatio: b.costCoverageRatio,
                      unpricedTokens: b.unpricedTokens,
                      totalTokens: {
                        uncachedInput: safeUncached,
                        cachedInput: safeCached,
                        output: safeOutput,
                      },
                      pricingRates,
                    });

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
                          onSelectBotId((cur) => (cur === b.botId ? "" : b.botId))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelectBotId((cur) => (cur === b.botId ? "" : b.botId));
                          }
                        }}
                        title={`点击${isSelected ? "取消" : ""}按 ${b.name} 筛选运行记录 · 占净新增 ${sharePct}% · 费用 ${botCost.formatted}`}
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
                                {fmtToken(safeUncached)}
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
                          {fmtToken(safeOutput)}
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
              onClick={() => void onReloadBudgets()}
              disabled={loadingBudgets}
              title="刷新费用预算状态"
              aria-label="刷新费用预算状态"
            >
              <RefreshCw size={12} className={loadingBudgets ? "nous-spin" : undefined} />
            </button>
            <button
              type="button"
              data-testid="observatory-budget-create-toggle"
              className={`ui-btn ${showNewBudgetForm ? "ui-btn-selected" : "ui-btn-subtle"} ui-btn-xs`}
              onClick={() => setShowNewBudgetForm((v) => !v)}
            >
              <Plus size={12} />
              <span>{showNewBudgetForm ? "收起" : "新增预算"}</span>
            </button>
          </div>
        </div>

        {budgetsErrorSlot}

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
                        onClick={() => onToggleBudget(b.id, !b.enabled)}
                        title={b.enabled ? "暂停该预算规则" : "启用该预算规则"}
                        aria-label={b.enabled ? "暂停该预算规则" : "启用该预算规则"}
                      >
                        {b.enabled ? <Pause size={11} /> : <Play size={11} />}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={isBudgetBusy}
                        onClick={() => onDeleteBudget(b.id, scopeDisplay)}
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
            <h2 className="v2-obs-card-title">{recentRunsTitle}</h2>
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
                onClick={() => onSelectBotId("")}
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
              const rolloverBadge = fmtRollover(run.rolloverCount);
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
                  onClick={() => onOpenRunSession(run)}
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
                    <span title={`净新增 ${fmtToken(run.uncachedInput)} · 缓存命中 ${cachePct}% · 输出 ${fmtToken(run.output)}`}>
                      {fmtToken(run.uncachedInput)}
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
            <h2 className="v2-obs-card-title">{categoryLatencyTitle}</h2>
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
                          {fmtDuration(item.p50Ms)}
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
                          {fmtDuration(item.p95Ms)}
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
        <section className="v2-obs-card" style={{ justifyContent: "space-between", gap: 14 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="v2-obs-card-head">
              <h2 className="v2-obs-card-title">节点与存储状态</h2>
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
                        background: "var(--bg-subtle)",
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
              className="ui-btn ui-btn-subtle ui-btn-sm"
              onClick={onCompactCold}
              disabled={compacting}
            >
              <Archive size={13} />
              <span>{compacting ? "压实中..." : "压实 30 天冷数据"}</span>
            </button>
          </div>
        </section>
      </div>

      {/* Module 4 — Row 4 (Full Width): Memory Consolidation Slot */}
      {memoryConsolidationSlot}
    </div>
  );
}
