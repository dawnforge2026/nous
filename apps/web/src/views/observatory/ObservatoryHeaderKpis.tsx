import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Clock,
  Globe,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import type { AgentAnomalySummary, ObservatoryUnpricedTokens } from "../../lib/api.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import {
  DEFAULT_OBSERVATORY_PRICING_RATES,
  OBSERVATORY_TIME_RANGES,
  formatEstimatedUsd,
  resolveObservatoryCostDisplay,
  saveObservatoryPricingRates,
  type ObservatoryPricingRates,
  type ObservatorySubTab,
  type ObservatoryWindowRange,
} from "./helpers.js";

export interface ObservatoryTopBarProps {
  dragProps: Record<string, unknown>;
  topBarLeftInset: number;
  range: ObservatoryWindowRange;
  onChangeRange: (range: ObservatoryWindowRange) => void;
  loadingWindow: boolean;
  onManualRefresh: () => void;
}

export function ObservatoryTopBar({
  dragProps,
  topBarLeftInset,
  range,
  onChangeRange,
  loadingWindow,
  onManualRefresh,
}: ObservatoryTopBarProps) {
  return (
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
              onClick={() => onChangeRange(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-subtle ui-btn-sm"
          onClick={onManualRefresh}
          disabled={loadingWindow}
          title="刷新观测遥测数据"
          aria-label="刷新观测遥测数据"
        >
          <RefreshCw size={13} className={loadingWindow ? "nous-spin" : ""} />
          <span className="nous-topbar-btn-label">刷新</span>
        </button>
      </div>
    </header>
  );
}

export interface ObservatorySubTabsListProps {
  subTab: ObservatorySubTab;
  usageLabel: string;
  openAnomalyCount: number;
  anomalySummary: AgentAnomalySummary | null;
  recurringCronCount: number;
  activeOnceWakeupCount: number;
  totalDraftCount: number;
  proposedDraftCount: number;
}

export function ObservatorySubTabsList({
  subTab,
  usageLabel,
  openAnomalyCount,
  anomalySummary,
  recurringCronCount,
  activeOnceWakeupCount,
  totalDraftCount,
  proposedDraftCount,
}: ObservatorySubTabsListProps) {
  const items = [
    { id: "usage", label: usageLabel, icon: Activity, badge: null, badgeClass: "ui-badge-warn" },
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
      label: `定时任务 (${recurringCronCount})`,
      icon: Clock,
      badge: activeOnceWakeupCount > 0 ? `+${activeOnceWakeupCount} 唤醒` : null,
      badgeClass: "ui-badge-info",
    },
    {
      id: "drafts",
      label: `知识提案 (${totalDraftCount})`,
      icon: Sparkles,
      badge: proposedDraftCount > 0 ? `${proposedDraftCount} 待审` : null,
      badgeClass: "ui-badge-warn",
    },
  ] as const;

  return (
    <Tabs.List className="nous-scroll-tabs">
      {items.map((item) => {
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
  );
}

export interface ObservatoryTokenKpiStripProps {
  uncachedInput: number;
  totalCached?: number;
  totalOutput: number;
  safeCacheHitPct: number;
  hubEstimatedCostUsd: number | null | undefined;
  hubKnownCostUsd?: number | null | undefined;
  costCoverageRatio?: number | null | undefined;
  unpricedTokens?: ObservatoryUnpricedTokens | null | undefined;
  unpricedModels?: readonly string[] | null | undefined;
  estimatedUsdSpend: number;
  pricingRates: ObservatoryPricingRates;
  onPricingRatesSaved: (saved: ObservatoryPricingRates) => void;
  formatToken?: (n: number) => string;
}

export function ObservatoryTokenKpiStrip({
  uncachedInput,
  totalCached = 0,
  totalOutput,
  safeCacheHitPct,
  hubEstimatedCostUsd,
  hubKnownCostUsd,
  costCoverageRatio,
  unpricedTokens,
  unpricedModels,
  estimatedUsdSpend,
  pricingRates,
  onPricingRatesSaved,
  formatToken = formatTokenCompact,
}: ObservatoryTokenKpiStripProps) {
  const [rateDraft, setRateDraft] = useState<ObservatoryPricingRates>(() => pricingRates);
  const [ratePopoverOpen, setRatePopoverOpen] = useState(false);

  const costDisplay = resolveObservatoryCostDisplay({
    hubEstimatedCostUsd,
    hubKnownCostUsd,
    costCoverageRatio,
    unpricedTokens,
    unpricedModels,
    totalTokens: {
      uncachedInput,
      cachedInput: totalCached,
      output: totalOutput,
    },
    pricingRates,
  });

  const rateSpecText = `净增 $${pricingRates.uncachedInputPerMillionUsd}/1M · 缓存 $${pricingRates.cachedInputPerMillionUsd}/1M · 输出 $${pricingRates.outputPerMillionUsd}/1M`;
  const unpricedModelList =
    costDisplay.unpricedModels.length > 0
      ? ` · 未定价模型：${costDisplay.unpricedModels.join(", ")}`
      : "";
  const usdTitle =
    costDisplay.mode === "exact"
      ? `Hub 目录精确计价 $${costDisplay.amountUsd.toFixed(4)}（覆盖率 100%） · 前端参考估算 ${formatEstimatedUsd(estimatedUsdSpend)}（${rateSpecText}）`
      : costDisplay.mode === "hybrid" && costDisplay.knownCostUsd !== null
        ? `精确计价 $${costDisplay.knownCostUsd.toFixed(4)} (${costDisplay.coveragePct ?? 0}%) + 未定价模型按参考单价补齐 ${formatEstimatedUsd(costDisplay.fallbackCostUsd)}（${rateSpecText}）${unpricedModelList}`
        : costDisplay.overrideActive
          ? `已启用自定义参考单价覆盖全量（${rateSpecText}）`
          : `客户端参考估算（${rateSpecText}）${unpricedModelList}`;

  const popoverHint = costDisplay.overrideActive
    ? "已开启自定义单价覆盖：当前页面汇总、明细与 CSV 导出均按下方参考单价全量估算。"
    : costDisplay.mode === "exact"
      ? "当前时间窗 100% 由模型目录精确计价；下方单价用于未定价模型补齐，勾选覆盖开关可按自定义单价重算全量。"
      : costDisplay.mode === "hybrid" && costDisplay.knownCostUsd !== null
        ? `当前时间窗 ${costDisplay.coveragePct ?? 0}% 为精确计价（$${costDisplay.knownCostUsd.toFixed(4)}），其余未定价模型将实时按下方单价补齐${costDisplay.unpricedModels.length > 0 ? `（${costDisplay.unpricedModels.slice(0, 3).join(", ")}${costDisplay.unpricedModels.length > 3 ? " 等" : ""}）` : ""}。`
        : "当前时间窗暂无目录定价覆盖，实时按下方参考单价估算，不代表实际账单结算金额。";

  return (
    <div className="v2-obs-kpi-strip">
      {[
        {
          label: "净新增输入",
          value: formatToken(uncachedInput),
          accent: "var(--accent-primary)",
        },
        {
          label: "模型输出",
          value: formatToken(totalOutput),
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
          <span>{costDisplay.label}</span>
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
                  width: 276,
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  fontSize: 12,
                }}
              >
                <div style={{ fontWeight: 650 }}>参考估算单价 ($ / 1M Tokens)</div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.45 }}>
                  {popoverHint}
                </div>
                <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span>净新增输入</span>
                  <input
                    data-testid="observatory-pricing-uncached-input"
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
                    data-testid="observatory-pricing-cached-input"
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
                    data-testid="observatory-pricing-output-input"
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
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                    paddingTop: 4,
                    borderTop: "1px solid var(--border-hairline)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    data-testid="observatory-pricing-override-toggle"
                    type="checkbox"
                    checked={Boolean(rateDraft.overrideHubPricing)}
                    onChange={(e) =>
                      setRateDraft((p) => ({
                        ...p,
                        overrideHubPricing: e.target.checked,
                      }))
                    }
                  />
                  <span>强制使用自定义参考单价覆盖全量</span>
                </label>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 4 }}>
                  <button
                    type="button"
                    data-testid="observatory-pricing-reset-btn"
                    className="ui-btn ui-btn-subtle ui-btn-xs"
                    onClick={() => {
                      const reset = saveObservatoryPricingRates({
                        ...DEFAULT_OBSERVATORY_PRICING_RATES,
                        overrideHubPricing: false,
                      });
                      onPricingRatesSaved(reset);
                      setRateDraft(reset);
                      setRatePopoverOpen(false);
                      toast.success("已恢复默认参考单价");
                    }}
                  >
                    重置默认
                  </button>
                  <button
                    type="button"
                    data-testid="observatory-pricing-save-btn"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    onClick={() => {
                      const saved = saveObservatoryPricingRates(rateDraft);
                      onPricingRatesSaved(saved);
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
          data-testid="observatory-usd-kpi-value"
          style={{ color: "var(--text-primary)" }}
          title={usdTitle}
        >
          {costDisplay.formatted}
        </div>
        {costDisplay.mode === "hybrid" && costDisplay.knownCostUsd !== null && (
          <div
            data-testid="observatory-usd-coverage-note"
            className="mono"
            style={{
              fontSize: 10.5,
              color: "var(--text-muted)",
              marginTop: 2,
              lineHeight: 1.35,
            }}
            title={usdTitle}
          >
            精确 $
            {costDisplay.knownCostUsd > 0 && costDisplay.knownCostUsd < 0.01
              ? costDisplay.knownCostUsd.toFixed(4)
              : costDisplay.knownCostUsd.toFixed(2)}{" "}
            ({costDisplay.coveragePct ?? 0}%) + 未定价补齐
          </div>
        )}
      </div>
    </div>
  );
}
